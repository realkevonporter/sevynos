// SevynOS v2 — test driver for linear-gradient rect fills on the
// Genesis presenter (the GPU path the GF65 actually uses).
//
// Kevon's report (2026-12-11): "gradients aren't working on tokrah".
// The CPU painter twin is test-painter-gradient.cc; this driver
// renders the same gradient DrawOps THROUGH the real
// GenesisPresenter on Mesa/llvmpipe and reads back real pixels —
// headless CPU proof alone missed the Tokrah icons bug, because the
// presenter is a separate implementation of every op. It also
// cross-checks GPU pixels against the CPU painter's render of the
// same ops, so the two paths cannot drift apart on gradient
// geometry or interpolation.
//
// Self-contained: the window surface is a pbuffer (eglGetDisplay /
// eglChooseConfig / eglCreateWindowSurface / eglSwapBuffers /
// wl_egl_window_* interposed in this TU, same shape as
// test-presenter-icons.cc); every other EGL/GL call is real Mesa.
//
// Build (KVM box / CI rn-video job):
//   g++ -O2 -std=c++17 -Wall -Wextra -DSEVYN_HAVE_EGL=1 -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng egl glesv2 wayland-egl
//          wayland-client)
//        -o /tmp/test-presenter-gradient
//        v2/rn/host/test-presenter-gradient.cc
//        v2/rn/host/genesis-presenter.cc v2/rn/host/painter.cc
//        v2/rn/host/font-registry.cc v2/rn/host/common.cc
//        $(pkg-config --libs freetype2 libpng egl glesv2 wayland-egl
//          wayland-client) -ldl -lpthread
// Run: /tmp/test-presenter-gradient   (exit 0 on pass)
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <string>
#include <vector>

#include <dlfcn.h>

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES2/gl2.h>
#include <wayland-client.h>
#include <wayland-egl.h>

#include "common.h"
#include "genesis-presenter.h"
#include "painter.h"

using namespace sevyn;

// ---- EGL/Wayland interposition (this TU only) -----------------------
namespace {
int g_pbW = 320;
int g_pbH = 320;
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

bool near(int v, int expected, int tol) {
  return v >= expected - tol && v <= expected + tol;
}

constexpr int W = 320;
constexpr int H = 400;
const float kNaN = std::numeric_limits<float>::quiet_NaN();
constexpr uint32_t kRed = 0xff0000ff;
constexpr uint32_t kGreen = 0x00ff00ff;
constexpr uint32_t kBlue = 0x0000ffff;
constexpr uint32_t kWhite = 0xffffffff;

DrawOp gradientRect(float x, float y, float w, float h, float angleDeg,
                    std::vector<DrawOp::GradientStop> stops,
                    float radius = 0) {
  DrawOp op;
  op.kind = DrawOp::Kind::Rect;
  op.x = x;
  op.y = y;
  op.w = w;
  op.h = h;
  op.radius = radius;
  op.gradientAngleDeg = angleDeg;
  op.gradientStops = resolveGradientStops(std::move(stops));
  op.color = op.gradientStops.front().color;
  return op;
}

void pxAt(const std::vector<uint8_t>& fb, int x, int y, int& r, int& g,
          int& b) {
  size_t i = ((size_t)y * W + x) * 4;
  r = fb[i];
  g = fb[i + 1];
  b = fb[i + 2];
}

void cpuPxAt(Painter& painter, int x, int y, int& r, int& g, int& b) {
  const uint32_t* row = reinterpret_cast<const uint32_t*>(
      painter.pixels() + (size_t)y * painter.stride());
  uint32_t v = row[x];
  r = (int)((v >> 16) & 0xff);
  g = (int)((v >> 8) & 0xff);
  b = (int)(v & 0xff);
}

} // namespace

int main() {
  Painter painter(W, H);
  GenesisPresenter presenter;
  if (!presenter.init((wl_display*)0x1, (wl_surface*)0x2, W, H)) {
    printf("FAIL - presenter init (no EGL)\n");
    return 1;
  }
  printf("presenter renderer: %s\n", presenter.renderer().c_str());

  // Four gradient cards + one solid control, on white:
  //  A (10,10)   vertical red->blue
  //  B (170,10)  horizontal red->blue
  //  C (10,170)  diagonal 135deg, rounded corners
  //  D (170,170) locations red/green/blue + alpha fade strip below
  const std::vector<DrawOp> ops = {
      gradientRect(10, 10, 140, 140, 180, {{kRed, kNaN}, {kBlue, kNaN}}),
      gradientRect(170, 10, 140, 140, 90, {{kRed, kNaN}, {kBlue, kNaN}}),
      gradientRect(10, 170, 140, 140, 135, {{kRed, kNaN}, {kBlue, kNaN}},
                   28),
      gradientRect(170, 170, 140, 90, 180,
                   {{kRed, 0}, {kGreen, 0.25f}, {kBlue, 1}}),
      gradientRect(170, 270, 140, 40, 90, {{kRed, kNaN}, {0x0000ff00, kNaN}}),
      // E (10,320) transparent-black scrim (Tokrah event card):
      // transparent -> rgba(0,0,0,0.84) must ramp, not paint solid.
      gradientRect(10, 320, 300, 70, 180, {{0x00000000, 0}, {0x000000d6, 1}}),
  };

  if (!presenter.present(ops, kWhite, painter)) {
    printf("FAIL - presenter present\n");
    return 1;
  }
  std::vector<uint8_t> buf((size_t)W * H * 4);
  glReadPixels(0, 0, W, H, GL_RGBA, GL_UNSIGNED_BYTE, buf.data());
  std::vector<uint8_t> fb((size_t)W * H * 4);
  for (int y = 0; y < H; y++)
    memcpy(fb.data() + (size_t)y * W * 4,
           buf.data() + (size_t)(H - 1 - y) * W * 4, (size_t)W * 4);

  int r, g, b;
  pxAt(fb, 80, 14, r, g, b);
  check(r > 235 && b < 20, "presenter vertical: top is red");
  pxAt(fb, 80, 80, r, g, b);
  check(near(r, 128, 4) && g < 4 && near(b, 128, 4),
        "presenter vertical: middle is purple (gradient, not solid)");
  pxAt(fb, 80, 146, r, g, b);
  check(b > 235 && r < 20, "presenter vertical: bottom is blue");
  pxAt(fb, 174, 80, r, g, b);
  check(r > 235 && b < 20, "presenter horizontal: left is red");
  pxAt(fb, 306, 80, r, g, b);
  check(b > 235 && r < 20, "presenter horizontal: right is blue");
  pxAt(fb, 30, 190, r, g, b);
  check(r > 200 && b < 55, "presenter diagonal: top-left is red");
  pxAt(fb, 130, 290, r, g, b);
  check(b > 200 && r < 55, "presenter diagonal: bottom-right is blue");
  pxAt(fb, 11, 171, r, g, b);
  check(r == 255 && g == 255 && b == 255,
        "presenter radius: corner outside the arc stays background");
  pxAt(fb, 240, 192, r, g, b);
  check(g > 235 && r < 20 && b < 20,
        "presenter locations: 25% row is green");
  pxAt(fb, 306, 290, r, g, b);
  check(r == 255 && g > 240 && b > 240,
        "presenter alpha fade: transparent end shows background");
  pxAt(fb, 240, 290, r, g, b);
  check(r == 255 && near(g, b, 3) && g > 150 && g < 230,
        "presenter alpha fade: midpoint is pale red");

  pxAt(fb, 160, 323, r, g, b);
  check(r > 245 && g > 245 && b > 245,
        "presenter scrim: top is background (transparent stop kept)");
  int scrimTop = r;
  pxAt(fb, 160, 355, r, g, b);
  check(near(r, g, 3) && near(g, b, 3) && r > 160 && r < 230,
        "presenter scrim: midpoint is mid-grey, not solid");
  int scrimMid = r;
  pxAt(fb, 160, 387, r, g, b);
  check(near(r, g, 3) && near(g, b, 3) && r > 70 && r < 150,
        "presenter scrim: bottom is dark (84% black over white)");
  check(scrimTop > scrimMid && scrimMid > r,
        "presenter scrim: monotonic ramp, not solid");

  // CPU/GPU agreement: same ops through the CPU painter, sampled
  // across every card — the paths must not drift.
  Painter cpu(W, H);
  cpu.beginFrame(kWhite);
  cpu.paint(ops);
  int worst = 0;
  for (int y = 12; y < H - 2; y += 17) {
    for (int x = 12; x < W - 2; x += 17) {
      int gr, gg, gb, cr, cg, cb;
      pxAt(fb, x, y, gr, gg, gb);
      cpuPxAt(cpu, x, y, cr, cg, cb);
      worst = std::max(worst, std::abs(gr - cr));
      worst = std::max(worst, std::abs(gg - cg));
      worst = std::max(worst, std::abs(gb - cb));
    }
  }
  printf("cpu/gpu worst channel delta: %d\n", worst);
  check(worst <= 3, "presenter pixels agree with CPU painter");

  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
