// SevynOS v2 — test driver for emoji on the Genesis presenter
// (the GPU path the GF65 actually uses).
//
// Kevon's report (2026-12-14): "ALL emojis blank on GF65". The CPU
// painter emoji test (test-painter-emoji.cc) already ran in CI,
// but no presenter test covered emoji at all — the presenter emoji
// path (colour atlas upload, mode-1 untinted draw) shipped
// unproven, because the only presenter text test
// (test-presenter-icons.cc) needs Tokrah's icon fonts, which this
// repo cannot see, so it cannot run in CI. This driver is
// emoji-only: it needs just the packaged emoji font
// (v2/image/fonts/SevynEmoji.ttf, via SEVYN_EMOJI_FONT) and
// DejaVu, both available in the CI rn-video job, so the presenter
// emoji path is gated on every PR.
//
// It renders emoji DrawOp::Text rows THROUGH the real
// GenesisPresenter on Mesa/llvmpipe and reads back real pixels:
// colour emoji, the ❤️ / flag / skin-tone / ZWJ / keycap
// sequences (non-blank is the bar — sequence shaping renders the
// base glyph(s), flags as country-code letters), an emoji
// codepoint no face covers (.notdef box, never blank), and a
// mixed text+emoji line. It also cross-checks GPU pixels against
// the CPU painter's render of the same ops, so the two paths
// cannot drift apart on emoji geometry — with one documented
// exception: ❤️ is the colour heart on the CPU path (VS16
// lookahead in painter.cc) and the monochrome DejaVu heart on
// the presenter path (which walks codepoints itself and does not
// peek for VS16 yet), so that row is checked non-blank on both
// paths but excluded from the pixel-agreement sample.
//
// Self-contained: the window surface is a pbuffer (eglGetDisplay /
// eglChooseConfig / eglCreateWindowSurface / eglSwapBuffers /
// wl_egl_window_* interposed in this TU, same shape as
// test-presenter-gradient.cc); every other EGL/GL call is real
// Mesa.
//
// Build (CI rn-video job):
//   g++ -O2 -std=c++17 -Wall -Wextra -DSEVYN_HAVE_EGL=1 -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng egl glesv2 wayland-egl
//          wayland-client)
//        -o /tmp/test-presenter-emoji
//        v2/rn/host/test-presenter-emoji.cc
//        v2/rn/host/genesis-presenter.cc v2/rn/host/painter.cc
//        v2/rn/host/font-registry.cc v2/rn/host/common.cc
//        $(pkg-config --libs freetype2 libpng egl glesv2 wayland-egl
//          wayland-client) -ldl -lpthread
// Run: SEVYN_EMOJI_FONT=v2/image/fonts/SevynEmoji.ttf
//        LIBGL_ALWAYS_SOFTWARE=1 /tmp/test-presenter-emoji
//      (exit 0 on pass)
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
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
int g_pbW = 640;
int g_pbH = 400;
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

constexpr int W = 640;
constexpr int H = 400;
constexpr uint32_t kBlack = 0x000000ff;
constexpr uint32_t kWhite = 0xffffffff;
constexpr float kSize = 32;

DrawOp textOp(const std::string& text, float x, float y) {
  DrawOp op;
  op.kind = DrawOp::Kind::Text;
  op.text = text;
  op.x = x;
  op.y = y;
  op.fontSize = kSize;
  op.color = kBlack;
  return op;
}

void pxAt(const std::vector<uint8_t>& fb, int x, int y, int& r, int& g,
          int& b) {
  size_t i = ((size_t)y * W + x) * 4;
  r = fb[i];
  g = fb[i + 1];
  b = fb[i + 2];
}

// Pixels in a box that are not the white background.
int countNonWhite(const std::vector<uint8_t>& fb, int x0, int y0, int x1,
                  int y1) {
  int n = 0;
  for (int y = y0; y < y1 && y < H; y++)
    for (int x = x0; x < x1 && x < W; x++) {
      int r, g, b;
      pxAt(fb, x, y, r, g, b);
      if (r != 255 || g != 255 || b != 255)
        n++;
    }
  return n;
}

// Pixels in a box whose channels differ strongly — genuinely
// coloured emoji pixels, not LCD subpixel fringes on black text
// (those differ too, but weakly at the edges; a colour emoji
// fills hundreds of pixels with saturated colour).
int countSaturated(const std::vector<uint8_t>& fb, int x0, int y0, int x1,
                   int y1) {
  int n = 0;
  for (int y = y0; y < y1 && y < H; y++)
    for (int x = x0; x < x1 && x < W; x++) {
      int r, g, b;
      pxAt(fb, x, y, r, g, b);
      int hi = std::max(r, std::max(g, b));
      int lo = std::min(r, std::min(g, b));
      if (hi - lo > 60)
        n++;
    }
  return n;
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
  check(painter.fontReady(), "fontReady");
  GenesisPresenter presenter;
  if (!presenter.init((wl_display*)0x1, (wl_surface*)0x2, W, H)) {
    printf("FAIL - presenter init (no EGL)\n");
    return 1;
  }
  printf("presenter renderer: %s\n", presenter.renderer().c_str());

  // Rows (y = text top, size 32, each row 60 px tall):
  //  10: 😀🔥🚀            colour emoji
  //  70: ❤️ 🇺🇸 👍🏽       VS16 heart, flag, skin tone
  // 130: 👨‍👩‍👧 1️⃣ U+1FAEF  ZWJ family, keycap, uncovered emoji
  // 190: Hello 😀 fire 🔥  mixed text + emoji
  const std::vector<DrawOp> ops = {
      textOp("\xF0\x9F\x98\x80\xF0\x9F\x94\xA5\xF0\x9F\x9A\x80", 10, 10),
      textOp("\xE2\x9D\xA4\xEF\xB8\x8F \xF0\x9F\x87\xBA\xF0\x9F\x87\xB8 "
             "\xF0\x9F\x91\x8D\xF0\x9F\x8F\xBD",
             10, 70),
      textOp("\xF0\x9F\x91\xA8\xE2\x80\x8D\xF0\x9F\x91\xA9\xE2\x80\x8D"
             "\xF0\x9F\x91\xA7 1\xEF\xB8\x8F\xE2\x83\xA3 "
             "\xF0\x9F\xAB\xAF",
             10, 130),
      textOp("Hello \xF0\x9F\x98\x80 fire \xF0\x9F\x94\xA5", 10, 190),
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

  // Row 1: three colour emoji — saturated pixels prove the colour
  // atlas path, not a tinted silhouette or a blank.
  const int row1Sat = countSaturated(fb, 10, 10, 200, 60);
  printf("  row1 saturated pixels: %d\n", row1Sat);
  check(row1Sat > 300, "presenter 😀🔥🚀 saturated colour pixels");
  check(countNonWhite(fb, 10, 10, 200, 60) > 600,
        "presenter 😀🔥🚀 non-blank");

  // Row 2: sequences are non-blank (heart mono on this path, flag
  // as letters, thumbs-up colour).
  check(countNonWhite(fb, 10, 70, 300, 120) > 300,
        "presenter ❤️ flag skin-tone row non-blank");
  check(countSaturated(fb, 10, 70, 300, 120) > 100,
        "presenter skin-tone row has colour (thumbs-up)");

  // Row 3: ZWJ components colour, keycap digit, uncovered emoji
  // .notdef box — all non-blank.
  check(countNonWhite(fb, 10, 130, 400, 180) > 600,
        "presenter ZWJ keycap uncovered row non-blank");
  check(countSaturated(fb, 10, 130, 400, 180) > 300,
        "presenter ZWJ family saturated colour pixels");

  // Row 4: mixed line.
  check(countSaturated(fb, 10, 190, 400, 240) > 200,
        "presenter mixed text+emoji saturated colour pixels");
  check(countNonWhite(fb, 10, 190, 400, 240) > 600,
        "presenter mixed text+emoji non-blank");

  // CPU/GPU agreement: same ops through the CPU painter, sampled
  // across every row except the ❤️ row (documented divergence:
  // colour heart on CPU, monochrome heart on the presenter).
  Painter cpu(W, H);
  cpu.beginFrame(kWhite);
  cpu.paint(ops);
  int worst = 0;
  int sampled = 0;
  for (int y = 12; y < 240; y += 7) {
    if (y >= 70 && y < 130)
      continue; // ❤️ row: known CPU/presenter divergence
    for (int x = 12; x < 400; x += 7) {
      int gr, gg, gb, cr, cg, cb;
      pxAt(fb, x, y, gr, gg, gb);
      cpuPxAt(cpu, x, y, cr, cg, cb);
      worst = std::max(worst, std::abs(gr - cr));
      worst = std::max(worst, std::abs(gg - cg));
      worst = std::max(worst, std::abs(gb - cb));
      sampled++;
    }
  }
  printf("cpu/gpu worst channel delta: %d over %d samples\n", worst,
         sampled);
  check(worst <= 8, "presenter emoji pixels agree with CPU painter");

  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
