// SevynOS — GPU presenter blur regression test.
//
// Kevon's report (2027-01-01): the Launcher's blue BlurView surface
// showed visible squares over the forest wallpaper. The presenter's
// backdrop kernel took 7x7 point samples spaced ~13px apart at
// Launcher intensity, so high-frequency detail aliased into a ghost
// grid instead of area-averaging. This driver renders a 1px
// checkerboard through the GPU presenter (llvmpipe, the path the
// GF65 uses), blurs it at Launcher radius, and asserts the result
// is smooth mid-grey with no adjacent-pixel contrast — including at
// the surface edges, where a padded blur texture must not darken.
// The same check covers RN Image blurRadius (mode 1) on both the
// presenter and the CPU painter, whose taps had the identical
// sparse-sampling flaw.
//
// Build (same host flags as test-presenter-radius.cc):
//   g++ -O2 -std=c++17 -Wall -Wextra -DSEVYN_HAVE_EGL=1 -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng egl glesv2 wayland-egl
//          wayland-client)
//        -o /tmp/test-presenter-blur
//        v2/rn/host/test-presenter-blur.cc
//        v2/rn/host/genesis-presenter.cc v2/rn/host/painter.cc
//        v2/rn/host/font-registry.cc v2/rn/host/common.cc
//        $(pkg-config --libs freetype2 libpng egl glesv2 wayland-egl
//          wayland-client) -ldl -lpthread
// Run: LIBGL_ALWAYS_SOFTWARE=1 /tmp/test-presenter-blur [outdir]
#include <csetjmp>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>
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

// ---- EGL/Wayland interposition (Mesa surfaceless pbuffer) ----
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

namespace {

int g_passed = 0;
int g_failed = 0;

void check(bool cond, const char* name) {
  printf("%s - %s\n", cond ? "ok" : "FAIL", name);
  if (cond)
    g_passed++;
  else
    g_failed++;
}

constexpr int W = 640;
constexpr int H = 280;

// 8px black/white checkerboard PNG: detail at the kernel-step
// scale (the forest wallpaper blobs that showed squares). A correct
// blur area-averages it to near-uniform grey; sparse point taps
// spaced ~13px alias it into a visible ghost grid.
bool writeCheckerPng(const std::string& path, int w, int h) {
  FILE* f = fopen(path.c_str(), "wb");
  if (!f)
    return false;
  png_structp png =
      png_create_write_struct(PNG_LIBPNG_VER_STRING, nullptr, nullptr, nullptr);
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
  png_set_IHDR(png, info, w, h, 8, PNG_COLOR_TYPE_RGBA, PNG_INTERLACE_NONE,
               PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
  png_write_info(png, info);
  std::vector<uint8_t> row((size_t)w * 4);
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      uint8_t v = (((x / 8) + (y / 8)) % 2 == 0) ? 255 : 0;
      row[(size_t)x * 4 + 0] = v;
      row[(size_t)x * 4 + 1] = v;
      row[(size_t)x * 4 + 2] = v;
      row[(size_t)x * 4 + 3] = 255;
    }
    png_write_row(png, row.data());
  }
  png_write_end(png, info);
  png_destroy_write_struct(&png, &info);
  fclose(f);
  return true;
}

DrawOp imageOp(float x, float y, float w, float h, const std::string& asset) {
  DrawOp op;
  op.kind = DrawOp::Kind::Image;
  op.x = x;
  op.y = y;
  op.w = w;
  op.h = h;
  op.asset = asset;
  return op;
}

std::vector<uint8_t> readback() {
  std::vector<uint8_t> buf((size_t)W * H * 4);
  glReadPixels(0, 0, W, H, GL_RGBA, GL_UNSIGNED_BYTE, buf.data());
  std::vector<uint8_t> fb((size_t)W * H * 4);
  for (int y = 0; y < H; y++)
    memcpy(fb.data() + (size_t)y * W * 4,
           buf.data() + (size_t)(H - 1 - y) * W * 4, (size_t)W * 4);
  return fb;
}

int redAt(const std::vector<uint8_t>& fb, int x, int y) {
  return fb[((size_t)y * W + x) * 4];
}

// Smoothness over a region: worst adjacent-pixel jump and the value
// range. Area-averaged checkerboard is flat; aliased taps are not.
void regionStats(const std::vector<uint8_t>& fb, int x0, int y0, int x1,
                 int y1, int& maxJump, int& lo, int& hi, double& mean) {
  maxJump = 0;
  lo = 255;
  hi = 0;
  double sum = 0;
  long long n = 0;
  for (int y = y0; y < y1; y++) {
    for (int x = x0; x < x1; x++) {
      int v = redAt(fb, x, y);
      lo = std::min(lo, v);
      hi = std::max(hi, v);
      sum += v;
      n++;
      if (x + 1 < x1)
        maxJump = std::max(maxJump, std::abs(v - redAt(fb, x + 1, y)));
      if (y + 1 < y1)
        maxJump = std::max(maxJump, std::abs(v - redAt(fb, x, y + 1)));
    }
  }
  mean = n ? sum / (double)n : 0;
}

} // namespace

int main(int argc, char** argv) {
  std::string outdir = argc > 1 ? argv[1] : "/tmp/blur-probe-out";
  mkdir(outdir.c_str(), 0755);
  std::string checker = outdir + "/checker.png";
  std::string checker256 = outdir + "/checker256.png";
  if (!writeCheckerPng(checker, W, H) || !writeCheckerPng(checker256, 256, 256)) {
    printf("FAIL - write checker png\n");
    return 2;
  }

  Painter textSource(W, H);
  GenesisPresenter presenter;
  if (!presenter.init((wl_display*)0x1, (wl_surface*)0x2, W, H)) {
    printf("FAIL - presenter init (no EGL)\n");
    return 2;
  }
  printf("presenter renderer: %s\n", presenter.renderer().c_str());

  // BackdropBlur at Launcher intensity 80 -> radius 27.6, no tint,
  // fullscreen (the exact shape that showed squares on the GF65).
  {
    DrawOp blur;
    blur.kind = DrawOp::Kind::BackdropBlur;
    blur.x = 0;
    blur.y = 0;
    blur.w = W;
    blur.h = H;
    blur.blurRadius = 27.6f;
    blur.color = 0xffffff00; // no tint
    std::vector<DrawOp> ops = {imageOp(0, 0, W, H, checker), blur};
    if (!presenter.present(ops, 0xffffffff, textSource)) {
      printf("FAIL - presenter present (backdrop blur)\n");
      return 2;
    }
    std::vector<uint8_t> fb = readback();
    int jump, lo, hi;
    double mean;
    regionStats(fb, 200, 80, 440, 200, jump, lo, hi, mean);
    printf("  backdrop centre: jump=%d range=%d..%d mean=%.1f\n", jump, lo, hi,
           mean);
    check(jump <= 4, "[gpu] backdrop blur has no square aliasing (centre)");
    check(hi - lo <= 12, "[gpu] backdrop blur centre is uniform");
    check(mean > 120 && mean < 230, "[gpu] backdrop blur centre is mid-grey");
    // Edges: a padded/mipmapped blur texture must not pull in
    // black/stale padding at the surface border.
    regionStats(fb, 0, 0, W, 6, jump, lo, hi, mean);
    printf("  backdrop top edge: jump=%d range=%d..%d mean=%.1f\n", jump, lo,
           hi, mean);
    check(mean > 120, "[gpu] backdrop blur top edge not darkened");
    regionStats(fb, W - 6, 0, W, H, jump, lo, hi, mean);
    printf("  backdrop right edge: jump=%d range=%d..%d mean=%.1f\n", jump, lo,
           hi, mean);
    check(mean > 120, "[gpu] backdrop blur right edge not darkened");
    regionStats(fb, 0, H - 6, W, H, jump, lo, hi, mean);
    check(mean > 120, "[gpu] backdrop blur bottom edge not darkened");
    regionStats(fb, 0, 0, 6, H, jump, lo, hi, mean);
    check(mean > 120, "[gpu] backdrop blur left edge not darkened");
  }

  // RN Image blurRadius: same sparse-tap flaw in mode 1.
  {
    DrawOp img = imageOp(0, 0, 256, 256, checker256);
    img.imageBlurRadius = 27.6f;
    std::vector<DrawOp> ops = {img};
    if (!presenter.present(ops, 0xffffffff, textSource)) {
      printf("FAIL - presenter present (image blur)\n");
      return 2;
    }
    std::vector<uint8_t> fb = readback();
    int jump, lo, hi;
    double mean;
    regionStats(fb, 80, 80, 176, 176, jump, lo, hi, mean);
    printf("  image centre: jump=%d range=%d..%d mean=%.1f\n", jump, lo, hi,
           mean);
    check(jump <= 4, "[gpu] image blur has no square aliasing (centre)");
    check(hi - lo <= 12, "[gpu] image blur centre is uniform");
    check(mean > 120 && mean < 230, "[gpu] image blur centre is mid-grey");
  }

  // CPU painter image blur: same area-averaging contract.
  {
    Painter cpu(W, H);
    cpu.beginFrame(0xffffffff);
    DrawOp img = imageOp(0, 0, 256, 256, checker256);
    img.imageBlurRadius = 27.6f;
    cpu.paint({img});
    int jump = 0, lo = 255, hi = 0;
    double sum = 0;
    long long n = 0;
    auto cpuRed = [&](int x, int y) {
      const uint32_t* row = reinterpret_cast<const uint32_t*>(
          cpu.pixels() + (size_t)y * cpu.stride());
      return (int)((row[x] >> 16) & 0xff);
    };
    for (int y = 80; y < 176; y++)
      for (int x = 80; x < 176; x++) {
        int v = cpuRed(x, y);
        lo = std::min(lo, v);
        hi = std::max(hi, v);
        sum += v;
        n++;
        jump = std::max(jump, std::abs(v - cpuRed(x + 1, y)));
        jump = std::max(jump, std::abs(v - cpuRed(x, y + 1)));
      }
    printf("  cpu image centre: jump=%d range=%d..%d mean=%.1f\n", jump, lo,
           hi, sum / (double)n);
    check(jump <= 4, "[cpu] image blur has no square aliasing (centre)");
    check(hi - lo <= 12, "[cpu] image blur centre is uniform");
  }

  printf("passed %d, failed %d\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
