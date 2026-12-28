// SevynOS — border-radius regression test.
//
// Renders the same DrawOp list through BOTH paint paths (CPU
// painter + GPU presenter on llvmpipe, the path the GF65 uses)
// and checks corner pixels. Born as the 2026-12-10 diagnosis
// probe (15 passed / 4 failed: image corners square on both
// paths); the fix flips B/D and adds the clip cases F–I:
//   A. Rect op, radius 20 (control — what a rounded View background
//      becomes after the Fabric mount).
//   B. Image op, radius 20 (what the mount WOULD emit if it passed
//      borderRadius through for images — the fixed behaviour).
//   C. Image op, radius 0 (what the mount emits TODAY for every
//      image: sevyn-mount.cc never sets op.radius on the Image branch).
//   D. Image op 40x40, radius 20 (a circular avatar: Tokrah's
//      borderRadius: 999 clamped by ensureNoOverlap to 20).
//   E. Rect op 120x60, per-corner radii TL/TR 28, BR/BL 0 (a
//      bottom sheet with ONLY top corners rounded — P1: top
//      corners cut, bottom corners square, both painters).
//   J. Rect op with a uniform border stroke (P1): edge pixels
//      are the stroke colour, centre is the fill.
//   F. Rounded PushClip (radius 20) over a square image — the
//      overflow:"hidden" rounded card: the photo must be cut to
//      the card's corners.
//   G. Square PushClip over a bigger rect — plain overflow clip
//      still hard-clips.
//   H. Nested clips: rounded outer + square inner over an image —
//      both shapes compose.
//   I. Image 40x40 radius 999 — oversized radius clamps to a
//      circle instead of inverting the SDF.
//
// A check passes when the radius/clip is HONOURED (corner = bg).
//
// Build (same host flags as test-presenter-icons.cc):
//   g++ -O2 -std=c++17 -Wall -Wextra -DSEVYN_HAVE_EGL=1 -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng egl glesv2 wayland-egl
//          wayland-client)
//        -o /tmp/test-presenter-radius
//        v2/rn/host/test-presenter-radius.cc
//        v2/rn/host/genesis-presenter.cc v2/rn/host/painter.cc
//        v2/rn/host/font-registry.cc v2/rn/host/common.cc
//        $(pkg-config --libs freetype2 libpng egl glesv2 wayland-egl
//          wayland-client) -ldl -lpthread
// Run: /tmp/test-presenter-radius [outdir]
//   (writes cpu-radius.png + presenter-radius.png to outdir;
//   exit 0 iff every radius/clip is honoured on both paths)
#include <csetjmp>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

#include <dlfcn.h>

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES2/gl2.h>
#include <wayland-client.h>
#include <wayland-egl.h>

#include <png.h>

#include "common.h"
#include "genesis-presenter.h"
#include "painter.h"

using namespace sevyn;

// ---- EGL/Wayland interposition (copied shape from
// test-presenter-icons.cc: Mesa surfaceless pbuffer, no compositor) ----
namespace {
int g_pbW = 640;
int g_pbH = 280;
} // namespace

extern "C" EGLDisplay eglGetDisplay(EGLNativeDisplayType display) {
  (void)display;
  return eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA,
                               EGL_DEFAULT_DISPLAY, nullptr);
}

extern "C" EGLBoolean eglChooseConfig(EGLDisplay dpy,
                                      const EGLint* attrib_list,
                                      EGLConfig* configs,
                                      EGLint config_size,
                                      EGLint* num_config) {
  using RealFn = EGLBoolean (*)(EGLDisplay, const EGLint*, EGLConfig*,
                                EGLint, EGLint*);
  static RealFn realFn = nullptr;
  if (!realFn)
    realFn = (RealFn)dlsym(RTLD_NEXT, "eglChooseConfig");
  EGLint attribs[64];
  int n = 0;
  if (attrib_list) {
    for (int i = 0; attrib_list[i] != EGL_NONE && n < 62; i += 2) {
      attribs[n++] = attrib_list[i];
      attribs[n++] = attrib_list[i + 1];
      if (attribs[n - 2] == EGL_SURFACE_TYPE)
        attribs[n - 1] = EGL_PBUFFER_BIT;
    }
  }
  attribs[n] = EGL_NONE;
  return realFn(dpy, attribs, configs, config_size, num_config);
}

extern "C" EGLSurface eglCreateWindowSurface(EGLDisplay dpy, EGLConfig config,
                                             EGLNativeWindowType win,
                                             const EGLint* attrib_list) {
  (void)win;
  (void)attrib_list;
  const EGLint pb[] = {EGL_WIDTH, g_pbW, EGL_HEIGHT, g_pbH, EGL_NONE};
  return eglCreatePbufferSurface(dpy, config, pb);
}

extern "C" EGLBoolean eglSwapBuffers(EGLDisplay dpy, EGLSurface surface) {
  (void)dpy;
  (void)surface;
  return EGL_TRUE;
}

extern "C" struct wl_egl_window* wl_egl_window_create(
    struct wl_surface* surface, int width, int height) {
  (void)surface;
  (void)width;
  (void)height;
  return (struct wl_egl_window*)0x1234;
}
extern "C" void wl_egl_window_resize(struct wl_egl_window* window, int width,
                                     int height, int dx, int dy) {
  (void)window;
  (void)width;
  (void)height;
  (void)dx;
  (void)dy;
}
extern "C" void wl_egl_window_destroy(struct wl_egl_window* window) {
  (void)window;
}

// ---- checks ----------------------------------------------------------
namespace {

int g_passed = 0;
int g_failed = 0;

void check(bool cond, const char* name) {
  printf("%s - %s\n", cond ? "ok" : "FAIL", name);
  if (cond) {
    g_passed++;
  } else {
    g_failed++;
  }
}

// GL readback: RGBA bytes, y-down.
void pxGl(const uint8_t* buf, int stride, int x, int y, uint8_t& r,
          uint8_t& g, uint8_t& b) {
  size_t i = (size_t)y * stride + (size_t)x * 4;
  r = buf[i];
  g = buf[i + 1];
  b = buf[i + 2];
}

// CPU painter buffer: one uint32 per pixel, 0x00RRGGBB.
void pxCpu(const uint8_t* px, int stride, int x, int y, int& r, int& g,
           int& b) {
  uint32_t v = *reinterpret_cast<const uint32_t*>(
      px + (size_t)y * stride + (size_t)x * 4);
  r = (int)((v >> 16) & 0xff);
  g = (int)((v >> 8) & 0xff);
  b = (int)(v & 0xff);
}

bool isWhite(int r, int g, int b) { return r == 255 && g == 255 && b == 255; }

bool writePng(const char* path, const uint8_t* px, int w, int h,
              int stride) {
  FILE* f = fopen(path, "wb");
  if (!f)
    return false;
  png_structp png =
      png_create_write_struct(PNG_LIBPNG_VER_STRING, nullptr, nullptr, nullptr);
  if (!png) {
    fclose(f);
    return false;
  }
  png_infop info = png_create_info_struct(png);
  if (!info) {
    png_destroy_write_struct(&png, nullptr);
    fclose(f);
    return false;
  }
  if (setjmp(png_jmpbuf(png))) {
    png_destroy_write_struct(&png, &info);
    fclose(f);
    return false;
  }
  png_init_io(png, f);
  png_set_IHDR(png, info, w, h, 8, PNG_COLOR_TYPE_RGB, PNG_INTERLACE_NONE,
               PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
  png_write_info(png, info);
  std::vector<uint8_t> row((size_t)w * 3);
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      uint8_t r, g, b;
      pxGl(px, stride, x, y, r, g, b);
      row[(size_t)x * 3] = r;
      row[(size_t)x * 3 + 1] = g;
      row[(size_t)x * 3 + 2] = b;
    }
    png_write_row(png, row.data());
  }
  png_write_end(png, info);
  png_destroy_write_struct(&png, &info);
  fclose(f);
  return true;
}

// writePng for the CPU buffer (uint32 0x00RRGGBB pixels).
bool writePngCpu(const char* path, const uint8_t* px, int w, int h,
                 int stride) {
  FILE* f = fopen(path, "wb");
  if (!f)
    return false;
  png_structp png =
      png_create_write_struct(PNG_LIBPNG_VER_STRING, nullptr, nullptr, nullptr);
  if (!png) {
    fclose(f);
    return false;
  }
  png_infop info = png_create_info_struct(png);
  if (!info) {
    png_destroy_write_struct(&png, nullptr);
    fclose(f);
    return false;
  }
  if (setjmp(png_jmpbuf(png))) {
    png_destroy_write_struct(&png, &info);
    fclose(f);
    return false;
  }
  png_init_io(png, f);
  png_set_IHDR(png, info, w, h, 8, PNG_COLOR_TYPE_RGB, PNG_INTERLACE_NONE,
               PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
  png_write_info(png, info);
  std::vector<uint8_t> row((size_t)w * 3);
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      int r, g, b;
      pxCpu(px, stride, x, y, r, g, b);
      row[(size_t)x * 3] = (uint8_t)r;
      row[(size_t)x * 3 + 1] = (uint8_t)g;
      row[(size_t)x * 3 + 2] = (uint8_t)b;
    }
    png_write_row(png, row.data());
  }
  png_write_end(png, info);
  png_destroy_write_struct(&png, &info);
  fclose(f);
  return true;
}

DrawOp rectOp(float x, float y, float w, float h, float radius,
              uint32_t color) {
  DrawOp op;
  op.kind = DrawOp::Kind::Rect;
  op.x = x;
  op.y = y;
  op.w = w;
  op.h = h;
  op.radius = radius;
  op.color = color;
  return op;
}

DrawOp imageOp(float x, float y, float w, float h, float radius,
               const std::string& asset) {
  DrawOp op;
  op.kind = DrawOp::Kind::Image;
  op.x = x;
  op.y = y;
  op.w = w;
  op.h = h;
  op.radius = radius;
  op.asset = asset;
  return op;
}

DrawOp clipOp(float x, float y, float w, float h, float radius) {
  DrawOp op;
  op.kind = DrawOp::Kind::PushClip;
  op.x = x;
  op.y = y;
  op.w = w;
  op.h = h;
  op.radius = radius;
  return op;
}

DrawOp popOp() {
  DrawOp op;
  op.kind = DrawOp::Kind::PopClip;
  return op;
}

// Solid blue 100x100 PNG the image ops sample (written by the
// test itself so no fixture file is needed).
bool writeBluePng(const std::string& path) {
  FILE* f = fopen(path.c_str(), "wb");
  if (!f)
    return false;
  png_structp png =
      png_create_write_struct(PNG_LIBPNG_VER_STRING, nullptr, nullptr,
                              nullptr);
  if (!png) {
    fclose(f);
    return false;
  }
  png_infop info = png_create_info_struct(png);
  if (!info || setjmp(png_jmpbuf(png))) {
    png_destroy_write_struct(&png, &info);
    fclose(f);
    return false;
  }
  png_init_io(png, f);
  png_set_IHDR(png, info, 100, 100, 8, PNG_COLOR_TYPE_RGBA,
               PNG_INTERLACE_NONE, PNG_COMPRESSION_TYPE_DEFAULT,
               PNG_FILTER_TYPE_DEFAULT);
  png_write_info(png, info);
  std::vector<uint8_t> row(100 * 4);
  for (int x = 0; x < 100; x++) {
    row[x * 4 + 0] = 0;
    row[x * 4 + 1] = 0;
    row[x * 4 + 2] = 255;
    row[x * 4 + 3] = 255;
  }
  for (int y = 0; y < 100; y++)
    png_write_row(png, row.data());
  png_write_end(png, info);
  png_destroy_write_struct(&png, &info);
  fclose(f);
  return true;
}

constexpr uint32_t kWhite = 0xffffffff;
constexpr uint32_t kRed = 0xff0000ff;
constexpr uint32_t kGreen = 0x00aa00ff;

const int W = 640;
const int H = 280;

} // namespace

int main(int argc, char** argv) {
  std::string outdir = argc > 1 ? argv[1] : "/tmp/radius-probe-out";
  mkdir(outdir.c_str(), 0755);
  std::string bluePng = outdir + "/blue.png";
  if (!writeBluePng(bluePng)) {
    printf("FAIL - write blue png\n");
    return 2;
  }

  // A: rounded rect control. B: image with radius (fixed mount).
  // C: image radius 0 (today's mount). D: 40x40 circular avatar.
  // E: sheet, top-only design (uniform-radius collapse).
  std::vector<DrawOp> ops = {
      rectOp(20, 20, 100, 100, 20, kRed),          // A
      imageOp(160, 20, 100, 100, 20, bluePng),     // B
      imageOp(300, 20, 100, 100, 0, bluePng),      // C
      imageOp(20, 160, 40, 40, 20, bluePng),       // D
      rectOp(160, 160, 120, 60, 28, kGreen),       // E
      clipOp(300, 160, 100, 60, 20),               // F rounded clip
      imageOp(300, 160, 100, 60, 0, bluePng),
      popOp(),
      clipOp(440, 20, 80, 80, 0),                  // G square clip
      rectOp(430, 10, 100, 100, 0, kRed),
      popOp(),
      clipOp(440, 160, 100, 60, 20),               // H nested clips
      clipOp(440, 160, 50, 60, 0),
      imageOp(440, 160, 100, 60, 0, bluePng),
      popOp(),
      popOp(),
      imageOp(560, 20, 40, 40, 999, bluePng),      // I clamp
  };
  // E becomes per-corner (top-only sheet); J is the stroke case.
  ops[4].radii[0] = 28;
  ops[4].radii[1] = 28;
  ops[4].radii[2] = 0;
  ops[4].radii[3] = 0;
  {
    DrawOp j = rectOp(560, 160, 60, 60, 12, kGreen);
    j.strokeWidth = 6;
    j.strokeColor = kRed;
    ops.push_back(j);
  }

  // ---- CPU painter ----
  Painter cpu(W, H);
  cpu.beginFrame(kWhite);
  cpu.paint(ops);
  const uint8_t* cpuPx = cpu.pixels();
  const int cpuStride = cpu.stride();
  printf("--- CPU painter ---\n");
  {
    int r, g, b;
    pxCpu(cpuPx, cpuStride, 22, 22, r, g, b);
    printf("  A rect corner (22,22): rgb %d %d %d\n", r, g, b);
    check(isWhite(r, g, b), "[cpu] A rect corner cut (radius honoured)");
    pxCpu(cpuPx, cpuStride, 70, 70, r, g, b);
    check(r == 255 && g == 0 && b == 0, "[cpu] A rect centre red");
    pxCpu(cpuPx, cpuStride, 162, 22, r, g, b);
    printf("  B image r=20 corner (162,22): rgb %d %d %d\n", r, g, b);
    check(isWhite(r, g, b), "[cpu] B image corner cut (radius honoured)");
    pxCpu(cpuPx, cpuStride, 210, 70, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[cpu] B image centre blue");
    pxCpu(cpuPx, cpuStride, 302, 22, r, g, b);
    printf("  C image r=0 corner (302,22): rgb %d %d %d\n", r, g, b);
    check(r == 0 && g == 0 && b == 255, "[cpu] C image corner blue (square)");
    pxCpu(cpuPx, cpuStride, 21, 161, r, g, b);
    printf("  D avatar corner (21,161): rgb %d %d %d\n", r, g, b);
    check(isWhite(r, g, b), "[cpu] D avatar corner cut (radius honoured)");
    pxCpu(cpuPx, cpuStride, 40, 180, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[cpu] D avatar centre blue");
    pxCpu(cpuPx, cpuStride, 162, 218, r, g, b);
    printf("  E sheet bottom corner (162,218): rgb %d %d %d\n", r, g, b);
    check(r == 0 && g == 170 && b == 0,
          "[cpu] E sheet bottom corner square (per-corner)");
    pxCpu(cpuPx, cpuStride, 162, 162, r, g, b);
    check(isWhite(r, g, b), "[cpu] E sheet top corner cut (per-corner)");
    pxCpu(cpuPx, cpuStride, 302, 162, r, g, b);
    printf("  F rounded-clip corner (302,162): rgb %d %d %d\n", r, g, b);
    check(isWhite(r, g, b), "[cpu] F rounded clip cuts photo corner");
    pxCpu(cpuPx, cpuStride, 350, 190, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[cpu] F clip centre blue");
    pxCpu(cpuPx, cpuStride, 350, 161, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[cpu] F clip top edge blue");
    pxCpu(cpuPx, cpuStride, 435, 25, r, g, b);
    check(isWhite(r, g, b), "[cpu] G square clip hides outside");
    pxCpu(cpuPx, cpuStride, 450, 30, r, g, b);
    check(r == 255 && g == 0 && b == 0, "[cpu] G square clip inside red");
    pxCpu(cpuPx, cpuStride, 442, 162, r, g, b);
    check(isWhite(r, g, b), "[cpu] H nested rounded corner cut");
    pxCpu(cpuPx, cpuStride, 465, 190, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[cpu] H nested inside blue");
    pxCpu(cpuPx, cpuStride, 520, 190, r, g, b);
    check(isWhite(r, g, b), "[cpu] H inner square clip hides right half");
    pxCpu(cpuPx, cpuStride, 561, 21, r, g, b);
    check(isWhite(r, g, b), "[cpu] I radius 999 clamps to circle");
    pxCpu(cpuPx, cpuStride, 580, 40, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[cpu] I centre blue");
    pxCpu(cpuPx, cpuStride, 590, 163, r, g, b);
    check(r == 255 && g == 0 && b == 0, "[cpu] J border stroke edge red");
    pxCpu(cpuPx, cpuStride, 590, 190, r, g, b);
    check(r == 0 && g == 170 && b == 0, "[cpu] J fill centre green");
    pxCpu(cpuPx, cpuStride, 561, 161, r, g, b);
    check(isWhite(r, g, b), "[cpu] J rounded corner cut");
  }
  check(writePngCpu((outdir + "/cpu-radius.png").c_str(), cpuPx, W, H,
                    cpuStride),
        "cpu png written");

  // ---- GPU presenter (the path the GF65 uses) ----
  Painter textSource(W, H);
  GenesisPresenter presenter;
  if (!presenter.init((wl_display*)0x1, (wl_surface*)0x2, W, H)) {
    printf("FAIL - presenter init (no EGL)\n");
    return 2;
  }
  printf("presenter renderer: %s\n", presenter.renderer().c_str());
  check(strstr(presenter.renderer().c_str(), "llvmpipe") != nullptr,
        "renderer is Mesa llvmpipe");
  if (!presenter.present(ops, kWhite, textSource)) {
    printf("FAIL - presenter present\n");
    return 2;
  }
  std::vector<uint8_t> buf((size_t)W * H * 4);
  glReadPixels(0, 0, W, H, GL_RGBA, GL_UNSIGNED_BYTE, buf.data());
  std::vector<uint8_t> fb((size_t)W * H * 4);
  for (int y = 0; y < H; y++)
    memcpy(fb.data() + (size_t)y * W * 4,
           buf.data() + (size_t)(H - 1 - y) * W * 4, (size_t)W * 4);
  const int stride = W * 4;
  printf("--- GPU presenter ---\n");
  {
    uint8_t r, g, b;
    pxGl(fb.data(), stride, 22, 22, r, g, b);
    printf("  A rect corner (22,22): rgb %d %d %d\n", r, g, b);
    check(isWhite(r, g, b), "[gpu] A rect corner cut (radius honoured)");
    pxGl(fb.data(), stride, 70, 70, r, g, b);
    check(r == 255 && g == 0 && b == 0, "[gpu] A rect centre red");
    pxGl(fb.data(), stride, 162, 22, r, g, b);
    printf("  B image r=20 corner (162,22): rgb %d %d %d\n", r, g, b);
    check(isWhite(r, g, b), "[gpu] B image corner cut (radius honoured)");
    pxGl(fb.data(), stride, 210, 70, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[gpu] B image centre blue");
    pxGl(fb.data(), stride, 302, 22, r, g, b);
    printf("  C image r=0 corner (302,22): rgb %d %d %d\n", r, g, b);
    check(r == 0 && g == 0 && b == 255, "[gpu] C image corner blue (square)");
    pxGl(fb.data(), stride, 21, 161, r, g, b);
    printf("  D avatar corner (21,161): rgb %d %d %d\n", r, g, b);
    check(isWhite(r, g, b), "[gpu] D avatar corner cut (radius honoured)");
    pxGl(fb.data(), stride, 40, 180, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[gpu] D avatar centre blue");
    pxGl(fb.data(), stride, 162, 218, r, g, b);
    printf("  E sheet bottom corner (162,218): rgb %d %d %d\n", r, g, b);
    check(r == 0 && g == 170 && b == 0,
          "[gpu] E sheet bottom corner square (per-corner)");
    pxGl(fb.data(), stride, 162, 162, r, g, b);
    check(isWhite(r, g, b), "[gpu] E sheet top corner cut (per-corner)");
    pxGl(fb.data(), stride, 302, 162, r, g, b);
    printf("  F rounded-clip corner (302,162): rgb %d %d %d\n", r, g, b);
    check(isWhite(r, g, b), "[gpu] F rounded clip cuts photo corner");
    pxGl(fb.data(), stride, 350, 190, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[gpu] F clip centre blue");
    pxGl(fb.data(), stride, 350, 161, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[gpu] F clip top edge blue");
    pxGl(fb.data(), stride, 435, 25, r, g, b);
    check(isWhite(r, g, b), "[gpu] G square clip hides outside");
    pxGl(fb.data(), stride, 450, 30, r, g, b);
    check(r == 255 && g == 0 && b == 0, "[gpu] G square clip inside red");
    pxGl(fb.data(), stride, 442, 162, r, g, b);
    check(isWhite(r, g, b), "[gpu] H nested rounded corner cut");
    pxGl(fb.data(), stride, 465, 190, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[gpu] H nested inside blue");
    pxGl(fb.data(), stride, 520, 190, r, g, b);
    check(isWhite(r, g, b), "[gpu] H inner square clip hides right half");
    pxGl(fb.data(), stride, 561, 21, r, g, b);
    check(isWhite(r, g, b), "[gpu] I radius 999 clamps to circle");
    pxGl(fb.data(), stride, 580, 40, r, g, b);
    check(r == 0 && g == 0 && b == 255, "[gpu] I centre blue");
    pxGl(fb.data(), stride, 590, 163, r, g, b);
    check(r == 255 && g == 0 && b == 0, "[gpu] J border stroke edge red");
    pxGl(fb.data(), stride, 590, 190, r, g, b);
    check(r == 0 && g == 170 && b == 0, "[gpu] J fill centre green");
    pxGl(fb.data(), stride, 561, 161, r, g, b);
    check(isWhite(r, g, b), "[gpu] J rounded corner cut");
  }
  check(writePng((outdir + "/presenter-radius.png").c_str(), fb.data(), W, H,
                 stride),
        "presenter png written");

  printf("passed %d, failed %d\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
