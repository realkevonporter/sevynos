// SevynOS — presenter image-texture revalidation test.
//
// Regression (GF65, 2026-12-25): the emulator worked but its
// paint never advanced live — Kevon had to restart the app for
// each new frame. GenesisPresenter::imageTexture cached GL
// textures keyed by path ONLY, so once the emulator's 4 rotating
// frame paths (frame-{0..3}.png) were all cached (~8 s of 2 s
// polls) every present served one of the first 4 frames forever.
// The CPU painter already revalidated its decoded-image cache by
// mtime+size (Painter::loadImage, for remote re-fetches); the GPU
// presenter never got the mirror. This driver renders through
// the real GenesisPresenter on Mesa/llvmpipe (the path the GF65
// uses), rewrites the SAME image path with different pixels, and
// asserts the new pixels paint. On the pre-fix presenter the
// rewrite checks FAIL (stale first texture) while the first
// paint and the unchanged-file cache hit pass. The driver
// rotates 4 frame paths exactly like the Emulator app: the
// changing asset is what marks the image rect damaged each
// present (an identical op list is damage-skipped by design,
// before any texture lookup).
//
// Build (same host flags as test-presenter-radius.cc):
//   g++ -O2 -std=c++17 -Wall -Wextra -DSEVYN_HAVE_EGL=1 -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng egl glesv2 wayland-egl
//          wayland-client)
//        -o /tmp/test-presenter-image-refresh
//        v2/rn/host/test-presenter-image-refresh.cc
//        v2/rn/host/genesis-presenter.cc v2/rn/host/painter.cc
//        v2/rn/host/font-registry.cc v2/rn/host/common.cc
//        $(pkg-config --libs freetype2 libpng egl glesv2 wayland-egl
//          wayland-client) -ldl -lpthread
// Run: LIBGL_ALWAYS_SOFTWARE=1 /tmp/test-presenter-image-refresh [outdir]
//   (exit 0 iff every check passes)
#include <csetjmp>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

#include <dlfcn.h>
#include <fcntl.h>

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
// test-presenter-radius.cc: Mesa surfaceless pbuffer, no
// compositor) ----
namespace {
int g_pbW = 200;
int g_pbH = 200;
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

// Solid-color PNG written by the test itself (no fixture file).
bool writeSolidPng(const std::string& path, int w, int h, uint8_t r,
                   uint8_t g, uint8_t b) {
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
  png_set_IHDR(png, info, w, h, 8, PNG_COLOR_TYPE_RGBA,
               PNG_INTERLACE_NONE, PNG_COMPRESSION_TYPE_DEFAULT,
               PNG_FILTER_TYPE_DEFAULT);
  png_write_info(png, info);
  std::vector<uint8_t> row((size_t)w * 4);
  for (int x = 0; x < w; x++) {
    row[x * 4 + 0] = r;
    row[x * 4 + 1] = g;
    row[x * 4 + 2] = b;
    row[x * 4 + 3] = 255;
  }
  for (int y = 0; y < h; y++)
    png_write_row(png, row.data());
  png_write_end(png, info);
  png_destroy_write_struct(&png, &info);
  fclose(f);
  return true;
}

// Stamp an explicit mtime so a same-size rewrite is a
// deterministic mtime change, not a race against filesystem
// timestamp granularity (the emulator rewrites seconds apart;
// the test rewrites back to back).
bool stampMtime(const std::string& path, long long sec) {
  struct timespec ts[2];
  ts[0].tv_sec = (time_t)sec;
  ts[0].tv_nsec = 0;
  ts[1] = ts[0];
  return utimensat(AT_FDCWD, path.c_str(), ts, 0) == 0;
}

DrawOp imageOp(const std::string& asset) {
  DrawOp op;
  op.kind = DrawOp::Kind::Image;
  op.x = 50;
  op.y = 50;
  op.w = 100;
  op.h = 100;
  op.radius = 0;
  op.asset = asset;
  return op;
}

constexpr uint32_t kWhite = 0xffffffff;
const int W = 200;
const int H = 200;

} // namespace

int main(int argc, char** argv) {
  std::string outdir =
      argc > 1 ? argv[1] : "/tmp/presenter-image-refresh-test";
  mkdir(outdir.c_str(), 0755);
  std::string frame[4];
  for (int i = 0; i < 4; i++)
    frame[i] = outdir + "/frame-" + std::to_string(i) + ".png";

  Painter textSource(W, H);
  GenesisPresenter presenter;
  if (!presenter.init((wl_display*)0x1, (wl_surface*)0x2, W, H)) {
    printf("FAIL - presenter init (no EGL)\n");
    return 2;
  }
  printf("presenter renderer: %s\n", presenter.renderer().c_str());
  check(strstr(presenter.renderer().c_str(), "llvmpipe") != nullptr,
        "renderer is Mesa llvmpipe");

  // Present one rotating frame path and read back the centre
  // pixel (100,100) plus a background pixel outside the image
  // (10,10). Consecutive presents always name a different path,
  // as the Emulator app's poll does, so the image rect is
  // damaged and replayed each time.
  auto presentCentre = [&](const std::string& path, uint8_t& r,
                           uint8_t& g, uint8_t& b, uint8_t& br,
                           uint8_t& bg, uint8_t& bb) {
    const std::vector<DrawOp> ops = {imageOp(path)};
    if (!presenter.present(ops, kWhite, textSource)) {
      printf("FAIL - presenter present\n");
      exit(2);
    }
    std::vector<uint8_t> buf((size_t)W * H * 4);
    glReadPixels(0, 0, W, H, GL_RGBA, GL_UNSIGNED_BYTE, buf.data());
    // glReadPixels is bottom-up; centre is symmetric, the
    // background sample flips to (10, H-1-10).
    size_t ci = ((size_t)(H - 1 - 100) * W + 100) * 4;
    r = buf[ci];
    g = buf[ci + 1];
    b = buf[ci + 2];
    size_t bi = ((size_t)(H - 1 - 10) * W + 10) * 4;
    br = buf[bi];
    bg = buf[bi + 1];
    bb = buf[bi + 2];
  };

  uint8_t r, g, b, br, bg, bb;
  auto isRed = [&]() { return r == 255 && g == 0 && b == 0; };
  auto isBlue = [&]() { return r == 0 && g == 0 && b == 255; };
  auto isWhite = [&]() { return r == 255 && g == 255 && b == 255; };

  // 1. First rotation: red frames upload, one texture per path.
  bool wrote = true;
  for (int i = 0; i < 4; i++)
    wrote &= writeSolidPng(frame[i], 100, 100, 255, 0, 0) &&
             stampMtime(frame[i], 1700000000);
  check(wrote, "write red frames");
  for (int i = 0; i < 4; i++) {
    presentCentre(frame[i], r, g, b, br, bg, bb);
    printf("  first rotation frame-%d centre: rgb %d %d %d\n", i, r, g,
           b);
    char name[64];
    snprintf(name, sizeof(name), "first paint frame-%d is red", i);
    check(isRed(), name);
  }
  check(br == 255 && bg == 255 && bb == 255, "background stays white");

  // 2. Unchanged files: cache hits still paint red.
  for (int i = 0; i < 4; i++) {
    presentCentre(frame[i], r, g, b, br, bg, bb);
    char name[64];
    snprintf(name, sizeof(name),
             "unchanged frame-%d cache hit is still red", i);
    check(isRed(), name);
  }

  // 3. Every path rewritten with different pixels (same size,
  // newer mtime — the emulator frame case): the next rotation
  // must paint the new pixels, not cycle the first 4 frames.
  // These are the checks the pre-fix presenter fails.
  wrote = true;
  for (int i = 0; i < 4; i++)
    wrote &= writeSolidPng(frame[i], 100, 100, 0, 0, 255) &&
             stampMtime(frame[i], 1700000010);
  check(wrote, "rewrite all paths blue");
  for (int i = 0; i < 4; i++) {
    presentCentre(frame[i], r, g, b, br, bg, bb);
    printf("  after rewrite frame-%d centre: rgb %d %d %d\n", i, r, g,
           b);
    char name[80];
    snprintf(name, sizeof(name),
             "same-path rewrite frame-%d paints new pixels (blue)", i);
    check(isBlue(), name);
  }

  // 4. Rewrite one path again, different dimensions + size:
  // still new pixels, stretched into the same op box.
  check(writeSolidPng(frame[2], 50, 50, 0, 200, 0) &&
            stampMtime(frame[2], 1700000020),
        "rewrite frame-2 green 50x50");
  presentCentre(frame[0], r, g, b, br, bg, bb);
  check(isBlue(), "frame-0 still blue before resize check");
  presentCentre(frame[2], r, g, b, br, bg, bb);
  printf("  after resize rewrite centre: rgb %d %d %d\n", r, g, b);
  check(g > 150 && r < 60 && b < 60,
        "same-path resize rewrite paints new pixels (green)");

  // 5. Deleted file: entry drops, image draws nothing (honest
  // miss, no stale texture).
  check(unlink(frame[1].c_str()) == 0, "delete frame-1 file");
  presentCentre(frame[0], r, g, b, br, bg, bb);
  presentCentre(frame[1], r, g, b, br, bg, bb);
  printf("  after delete centre: rgb %d %d %d\n", r, g, b);
  check(isWhite(), "deleted file draws nothing (white)");

  // 6. File lands again under the same path: picked up on the
  // next present (a miss is never cached).
  check(writeSolidPng(frame[1], 100, 100, 255, 0, 0) &&
            stampMtime(frame[1], 1700000030),
        "recreate red frame-1");
  presentCentre(frame[0], r, g, b, br, bg, bb);
  presentCentre(frame[1], r, g, b, br, bg, bb);
  printf("  after recreate centre: rgb %d %d %d\n", r, g, b);
  check(isRed(), "recreated file paints red again");

  printf("passed %d, failed %d\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
