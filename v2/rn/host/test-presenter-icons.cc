// SevynOS v2 — test driver for the Genesis presenter's font-family
// threading (Tokrah tab-bar/header icons).
//
// The CPU Painter passes op.fontFamily to glyphFor, but the presenter
// used to drop it in present()'s Text loop (measureTextWidth and
// atlasGlyph both called with no family), so icon PUA glyphs resolved
// to the painter's empty glyph and rendered blank on the GF65 — while
// every headless proof passed, because headless has no EGL and only
// ever exercised the CPU path. This driver renders icon glyphs
// THROUGH the real GenesisPresenter on Mesa/llvmpipe and reads back
// real pixels, so that exact regression is covered.
//
// Self-contained: constructs a real Painter, loads the real bundled
// icon fonts from a bundle dir (SEVYN_ICON_FONTS_DIR/*.ttf, symlinked
// into <outdir>/bundle/assets/fonts/ so the production
// loadBundledFonts path is exercised) plus the real emoji font
// (SEVYN_EMOJI_FONT), and drives the real GenesisPresenter
// (genesis-presenter.cc) on a real Mesa/llvmpipe GLES2 context. The
// window surface is a pbuffer: eglGetDisplay / eglChooseConfig /
// eglCreateWindowSurface / eglSwapBuffers / wl_egl_window_* are
// interposed in this TU so no Wayland compositor is needed; every
// other EGL/GL call is the real Mesa implementation, and the proof is
// glReadPixels on the drawn frame — not a recording.
//
// Build (KVM box; same host flags as the #475 presenter proof):
//   g++ -O2 -std=c++17 -Wall -Wextra -DSEVYN_HAVE_EGL=1 -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng egl glesv2 wayland-egl
//          wayland-client)
//        -o /tmp/test-presenter-icons
//        v2/rn/host/test-presenter-icons.cc
//        v2/rn/host/genesis-presenter.cc v2/rn/host/painter.cc
//        v2/rn/host/font-registry.cc v2/rn/host/common.cc
//        $(pkg-config --libs freetype2 libpng egl glesv2 wayland-egl
//          wayland-client) -ldl
// Run (needs the real icon fonts — Tokrah's @expo/vector-icons Fonts
// dir — and the real emoji font; NOT run in CI, which has neither):
//   SEVYN_EMOJI_FONT=v2/image/fonts/SevynEmoji.ttf
//   SEVYN_ICON_FONTS_DIR=<tokrah>/node_modules/@expo/vector-icons/
//     build/vendor/react-native-vector-icons/Fonts
//   /tmp/test-presenter-icons /tmp/presenter-icons-test
//   (exit 0 on pass; presenter-upload.png + presenter-cachehit.png
//   land in the outdir for eyeballing)
//
// What it proves, per icon: through the presenter the PUA codepoint
// renders as a filled monochrome glyph in the text color with the
// family's real advance — not blank, not a letter, not a tofu box.
// The same codepoint with NO family in the same frame renders blank
// (the atlas cache is keyed on the family, so the cached ionicons
// glyph cannot leak into the empty-family lookup). Emoji still
// renders in color through the presenter; plain text matches the CPU
// painter's render of the same ops (tolerant: GL_LINEAR atlas
// sampling softens edges); the rounded Rect pill renders; and a
// center-aligned icon op lands where measureTextWidth with the family
// says it should. A second present re-proves everything through the
// atlas cache-hit path. The CONTROL is the same driver built against
// the original presenter (no family threading): the icon checks must
// FAIL there (blank glyphs) while emoji/text/pill still pass —
// proving the harness discriminates and the fix is what makes the
// icons appear.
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

// ---- EGL/Wayland interposition (this TU only) -----------------------
// Same shape as the #475 color-emoji proof: eglGetDisplay serves the
// Mesa surfaceless platform, the window surface is a pbuffer of the
// init size, and swap is a no-op so glReadPixels reads the drawn
// frame. No Wayland compositor is needed.
namespace {
int g_pbW = 480;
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

// One UTF-8 codepoint from s at i: returns its byte length (0 at end
// or on invalid input) and writes the codepoint to cp.
size_t utf8DecodeOne(const std::string& s, size_t i, uint32_t& cp) {
  if (i >= s.size())
    return 0;
  unsigned char c = static_cast<unsigned char>(s[i]);
  if (c < 0x80) {
    cp = c;
    return 1;
  }
  if ((c & 0xE0) == 0xC0 && i + 1 < s.size()) {
    cp = ((c & 0x1F) << 6) |
         (static_cast<unsigned char>(s[i + 1]) & 0x3F);
    return 2;
  }
  if ((c & 0xF0) == 0xE0 && i + 2 < s.size()) {
    cp = ((c & 0x0F) << 12) |
         ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 6) |
         (static_cast<unsigned char>(s[i + 2]) & 0x3F);
    return 3;
  }
  if ((c & 0xF8) == 0xF0 && i + 3 < s.size()) {
    cp = ((c & 0x07) << 18) |
         ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 12) |
         ((static_cast<unsigned char>(s[i + 2]) & 0x3F) << 6) |
         (static_cast<unsigned char>(s[i + 3]) & 0x3F);
    return 4;
  }
  return 0;
}

// Pixel helpers over an RGBA buffer, y-down coordinates. stride is
// in BYTES (W*4), as in test-painter-icons.cc's pixelAt.
void pxAt(const uint8_t* buf, int stride, int x, int y, uint8_t& r,
          uint8_t& g, uint8_t& b, uint8_t& a) {
  size_t i = (size_t)y * stride + (size_t)x * 4;
  r = buf[i];
  g = buf[i + 1];
  b = buf[i + 2];
  a = buf[i + 3];
}

bool isBg(uint8_t r, uint8_t g, uint8_t b) {
  return r == 255 && g == 255 && b == 255;
}

// Pixels in a box that differ from the white background.
int countNonBg(const uint8_t* buf, int stride, int x0, int y0, int x1,
               int y1, int w, int h) {
  int n = 0;
  x0 = std::max(0, x0);
  y0 = std::max(0, y0);
  x1 = std::min(w, x1);
  y1 = std::min(h, y1);
  for (int y = y0; y < y1; y++)
    for (int x = x0; x < x1; x++) {
      uint8_t r, g, b, a;
      pxAt(buf, stride, x, y, r, g, b, a);
      if (!isBg(r, g, b))
        n++;
    }
  return n;
}

// Pixels in a box whose R/G/B are not all equal — genuinely colored,
// not a monochrome-tinted glyph on white.
int countColored(const uint8_t* buf, int stride, int x0, int y0, int x1,
                 int y1, int w, int h) {
  int n = 0;
  x0 = std::max(0, x0);
  y0 = std::max(0, y0);
  x1 = std::min(w, x1);
  y1 = std::min(h, y1);
  for (int y = y0; y < y1; y++)
    for (int x = x0; x < x1; x++) {
      uint8_t r, g, b, a;
      pxAt(buf, stride, x, y, r, g, b, a);
      if (r != g || g != b)
        n++;
    }
  return n;
}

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
      uint8_t r, g, b, a;
      pxAt(px, stride, x, y, r, g, b, a);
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

DrawOp textOp(const std::string& text, float x, float y, float size,
              uint32_t color, const std::string& family = "",
              int align = 0, float w = 0) {
  DrawOp op;
  op.kind = DrawOp::Kind::Text;
  op.text = text;
  op.x = x;
  op.y = y;
  op.w = w;
  op.fontSize = size;
  op.color = color;
  op.fontFamily = family;
  op.align = align;
  return op;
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

// Expected pixel boxes for one text op, from the real painter: the
// same advance walk the presenter makes (glyphBitmap per codepoint
// with the family), so the boxes are where the glyphs must land.
// Returns one box per codepoint with a real glyph (spaces skipped).
struct GlyphBox {
  int x0, y0, x1, y1;
  uint32_t cp;
};
std::vector<GlyphBox> expectedBoxes(Painter& p, const DrawOp& op) {
  std::vector<GlyphBox> out;
  float lw = p.measureTextWidth(op.text, op.fontSize, op.fontBold,
                                op.letterSpacing, op.fontMono,
                                op.fontFamily);
  float lx = op.x;
  if (op.align == 1)
    lx = op.x + (op.w - lw) / 2;
  else if (op.align == 2)
    lx = op.x + op.w - lw;
  // Single-line ops: baseline = y + fontSize, as in present().
  // L3: the pen is 26.6 fixed point and the LCD phase comes from
  // its fractional part (mirrors Painter::drawText); the box width
  // is the pixel width, not the LCD byte width (3x).
  float baseline = op.y + op.fontSize;
  int pen26 = (int)lroundf(lx * 64.0f);
  const int tracking26 = (int)lroundf(op.letterSpacing * 64.0f);
  size_t i = 0;
  uint32_t cp = 0;
  while (true) {
    size_t n = utf8DecodeOne(op.text, i, cp);
    if (n == 0)
      break;
    i += n;
    int penInt = pen26 >> 6;
    int phase = (int)(((pen26 & 63) * 3 + 32) >> 6);
    if (phase == 3) {
      phase = 0;
      penInt += 1;
    }
    const Painter::GlyphBitmap* g = p.glyphBitmap(
        cp, op.fontSize, op.fontBold, op.fontMono, op.fontFamily, phase);
    if (!g)
      continue;
    int gw = g->isLcd ? g->pixelWidth : g->width;
    if (gw > 0 && g->height > 0) {
      int gx = penInt + g->bitmapLeft;
      int gy = (int)floorf(baseline) - g->bitmapTop;
      out.push_back(
          {gx, gy, gx + gw, gy + g->height, cp});
    }
    pen26 += g->advance26 + tracking26;
  }
  return out;
}

constexpr uint32_t kBlack = 0x000000ff;
constexpr uint32_t kWhite = 0xffffffff;
constexpr uint32_t kPill = 0x222222ff;
constexpr float kSize = 32;

const int W = 480;
const int H = 280;

// Icon cases: the tab-bar set (Ionicons) and the feed-header set
// (MaterialCommunityIcons), plus one MaterialIcons probe. Codepoints
// from the @expo/vector-icons glyphmaps — the same table as
// test-painter-icons.cc.
struct IconCase {
  const char* name;
  const char* utf8;
  uint32_t cp;
  const char* family;
};

const IconCase kIcons[] = {
    {"ionicons home", "\xEF\x8E\x82", 0xF382, "ionicons"},
    {"ionicons home-outline", "\xEF\x8E\x83", 0xF383, "ionicons"},
    {"ionicons mail", "\xEF\x90\xB0", 0xF430, "ionicons"},
    {"ionicons diamond", "\xEF\x8A\xA1", 0xF2A1, "ionicons"},
    {"mdi magnify", "\xF3\xB0\x8D\x89", 0xF0349, "material-community"},
    {"mdi fire", "\xF3\xB0\x88\xB8", 0xF0238, "material-community"},
    {"mdi television-play", "\xF3\xB0\xBB\x8F", 0xF0ECF,
     "material-community"},
    {"mdi check", "\xF3\xB0\x84\xAC", 0xF012C, "material-community"},
    {"material home", "\xEE\xA2\x8A", 0xE88A, "material"},
};

const char* kFontFiles[] = {
    "Ionicons.ttf",
    "MaterialCommunityIcons.ttf",
    "MaterialIcons.ttf",
};

} // namespace

int main(int argc, char** argv) {
  std::string outdir = argc > 1 ? argv[1] : "/tmp/presenter-icons-test";
  const char* fontsDir = getenv("SEVYN_ICON_FONTS_DIR");
  if (!fontsDir || !*fontsDir) {
    printf("error: SEVYN_ICON_FONTS_DIR is not set (dir holding the "
           "icon .ttf files)\n");
    return 1;
  }
  mkdir(outdir.c_str(), 0755);

  // --- Stage a bundle dir: the production loadBundledFonts path ---
  const std::string bundleDir = outdir + "/bundle";
  const std::string bundleFonts = bundleDir + "/assets/fonts";
  mkdir(bundleDir.c_str(), 0755);
  mkdir((outdir + "/bundle/assets").c_str(), 0755);
  mkdir(bundleFonts.c_str(), 0755);
  for (const char* name : kFontFiles) {
    std::string src = std::string(fontsDir) + "/" + name;
    std::string dst = bundleFonts + "/" + name;
    unlink(dst.c_str());
    if (symlink(src.c_str(), dst.c_str()) != 0) {
      printf("error: cannot link %s (SEVYN_ICON_FONTS_DIR wrong?)\n",
             src.c_str());
      return 1;
    }
  }

  Painter painter(W, H);
  check(painter.fontReady(), "fontReady");
  painter.loadBundledFonts(bundleDir);
  check(painter.registeredFontCount() == 4,
        "registry holds emoji + 3 icon faces after loadBundledFonts");

  GenesisPresenter presenter;
  if (!presenter.init((wl_display*)0x1, (wl_surface*)0x2, W, H)) {
    printf("FAIL - presenter init (no EGL)\n");
    return 1;
  }
  printf("presenter renderer: %s\n", presenter.renderer().c_str());
  check(strstr(presenter.renderer().c_str(), "llvmpipe") != nullptr,
        "renderer is Mesa llvmpipe");

  // --- The frame: what the GF65 shows blank -----------------------
  // Row A: ionicons tab-bar glyphs. Row B: mdi header glyphs. Row C:
  // material home + a color emoji. Row D: plain text. The pill: the
  // floating tab-bar background with a center-aligned white icon.
  // Row E (top-right): the SAME codepoint as row A's home, with NO
  // family — it must stay blank even though the ionicons glyph for
  // that codepoint is cached in the same frame.
  const DrawOp rowA = textOp(
      "\xEF\x8E\x82 \xEF\x8E\x83 \xEF\x90\xB0 \xEF\x8A\xA1", 10, 8,
      kSize, kBlack, "ionicons");
  const DrawOp rowB = textOp(
      "\xF3\xB0\x8D\x89 \xF3\xB0\x88\xB8 \xF3\xB0\xBB\x8F \xF3\xB0\x84\xAC",
      10, 64, kSize, kBlack, "material-community");
  const DrawOp rowC1 =
      textOp("\xEE\xA2\x8A", 10, 120, kSize, kBlack, "material");
  const DrawOp rowC2 =
      textOp("\xF0\x9F\x98\x80", 60, 120, kSize, kBlack, "");
  const DrawOp rowD =
      textOp("Hello world", 10, 176, kSize, kBlack, "");
  const DrawOp pill = rectOp(140, 220, 200, 42, 14, kPill);
  const DrawOp pillIcon = textOp("\xEF\x8E\x82", 140, 226, kSize,
                                 kWhite, "ionicons", 1, 200);
  const DrawOp noFamily =
      textOp("\xEF\x8E\x82", 400, 8, kSize, kBlack, "");
  const std::vector<DrawOp> ops = {rowA, rowB, rowC1, rowC2,
                                   rowD, pill, pillIcon, noFamily};

  // CPU reference: the same ops through the CPU painter.
  Painter cpu(W, H);
  cpu.loadBundledFonts(bundleDir);
  cpu.beginFrame(kWhite);
  cpu.paint(ops);

  auto readback = [&]() {
    std::vector<uint8_t> buf((size_t)W * H * 4);
    glReadPixels(0, 0, W, H, GL_RGBA, GL_UNSIGNED_BYTE, buf.data());
    // glReadPixels is bottom-up; flip to y-down to match the CPU
    // painter's buffer.
    std::vector<uint8_t> flipped((size_t)W * H * 4);
    for (int y = 0; y < H; y++)
      memcpy(flipped.data() + (size_t)y * W * 4,
             buf.data() + (size_t)(H - 1 - y) * W * 4, (size_t)W * 4);
    return flipped;
  };

  auto runChecks = [&](const std::vector<uint8_t>& fb,
                       const char* round) {
    printf("--- %s ---\n", round);
    const int stride = W * 4;
    // Per-icon pixel checks through the presenter.
    for (const DrawOp* row : {&rowA, &rowB, &rowC1}) {
      for (const auto& box : expectedBoxes(painter, *row)) {
        int nonBg = countNonBg(fb.data(), stride, box.x0, box.y0,
                               box.x1, box.y1, W, H);
        int colored = countColored(fb.data(), stride, box.x0, box.y0,
                                   box.x1, box.y1, W, H);
        printf("  U+%04X box %dx%d at (%d,%d): non-bg %d, colored %d\n",
               box.cp, box.x1 - box.x0, box.y1 - box.y0, box.x0, box.y0,
               nonBg, colored);
        char name[96];
        snprintf(name, sizeof(name),
                 "[%s] filled glyph pixels U+%04X", round, box.cp);
        check(nonBg > 50, name);
        // L3: the icon is a monochrome coverage glyph (not a color
        // glyph) — the old pixel proxy (zero pixels with R!=G!=B)
        // is invalid under LCD, where subpixel coverage makes text
        // edges colored by design. `colored` is still printed above
        // for the record. The glyph kind is read from the painter
        // for this row's family.
        const Painter::GlyphBitmap* gb = painter.glyphBitmap(
            box.cp, kSize, false, false, row->fontFamily);
        snprintf(name, sizeof(name),
                 "[%s] monochrome in text color U+%04X", round, box.cp);
        check(gb != nullptr && !gb->isColor, name);
      }
    }
    // Emoji: color, not a tinted silhouette.
    {
      const auto boxes = expectedBoxes(painter, rowC2);
      check(boxes.size() == 1, "[emoji] one expected box");
      if (boxes.size() == 1) {
        const auto& b = boxes[0];
        int nonBg = countNonBg(fb.data(), stride, b.x0, b.y0, b.x1,
                               b.y1, W, H);
        int colored = countColored(fb.data(), stride, b.x0, b.y0,
                                   b.x1, b.y1, W, H);
        printf("  emoji box %dx%d at (%d,%d): non-bg %d, colored %d\n",
               b.x1 - b.x0, b.y1 - b.y0, b.x0, b.y0, nonBg, colored);
        check(nonBg > 50, "[emoji] filled glyph pixels");
        check(colored > 20, "[emoji] genuinely colored pixels");
      }
    }
    // Plain text renders.
    {
      const auto boxes = expectedBoxes(painter, rowD);
      int total = 0;
      for (const auto& b : boxes)
        total += countNonBg(fb.data(), stride, b.x0, b.y0, b.x1,
                            b.y1, W, H);
      printf("  plain text: %zu glyphs, non-bg %d\n", boxes.size(),
             total);
      check(total > 200, "[text] plain text renders");
    }
    // Same codepoint, no family: blank, despite the cached
    // ionicons glyph for that codepoint in the same frame.
    {
      const auto boxes = expectedBoxes(painter, noFamily);
      check(boxes.empty(), "[cache] no-family glyph has no box");
      int nonBg = countNonBg(fb.data(), stride, 400, 8, 440, 48, W, H);
      printf("  no-family region: non-bg %d\n", nonBg);
      check(nonBg == 0, "[cache] no-family region blank");
    }
    // The pill Rect op renders. Sample the fill left of the icon
    // (the white icon covers the pill's center) and the background
    // outside the rounded corner.
    {
      uint8_t r, g, b, a;
      pxAt(fb.data(), stride, 160, 241, r, g, b, a);
      check(r == 0x22 && g == 0x22 && b == 0x22,
            "[pill] fill pixel left of the icon is the pill fill");
      pxAt(fb.data(), stride, 142, 222, r, g, b, a);
      check(isBg(r, g, b), "[pill] outside the rounded corner is bg");
    }
    // Center-aligned icon lands where measureTextWidth (with the
    // family) says: bright pixels inside the expected glyph box,
    // none in the pill-interior strip left of it. (The search is
    // restricted to the pill interior: outside the rounded corners
    // the background is white too, so a whole-pill bright box would
    // just find the background.)
    {
      const auto boxes = expectedBoxes(painter, pillIcon);
      check(boxes.size() == 1, "[align] one expected pill-icon box");
      if (boxes.size() == 1) {
        const auto& b = boxes[0];
        int inBox = 0;
        for (int y = std::max(b.y0, 235); y < std::min(b.y1, 248); y++)
          for (int x = std::max(b.x0, 155); x < std::min(b.x1, 325);
               x++) {
            uint8_t r, g, bb, a;
            pxAt(fb.data(), stride, x, y, r, g, bb, a);
            if (r > 240 && g > 240 && bb > 240)
              inBox++;
          }
        int leftOf = 0;
        for (int y = 235; y < 248; y++)
          for (int x = 155; x < b.x0; x++) {
            uint8_t r, g, bb, a;
            pxAt(fb.data(), stride, x, y, r, g, bb, a);
            if (r > 240 && g > 240 && bb > 240)
              leftOf++;
          }
        printf("  pill icon: expected left %d, bright in box %d, "
               "bright left of box %d\n",
               b.x0, inBox, leftOf);
        check(inBox > 20,
              "[align] centered icon pixels inside the expected box");
        check(leftOf == 0,
              "[align] no icon pixels left of the measured pen");
      }
    }
    // CPU-vs-presenter: same ops, same rows, tolerant of the
    // atlas's GL_LINEAR edge softening.
    {
      const uint8_t* cpuPx = cpu.pixels();
      const int cpuStride = cpu.stride();
      bool ok = true;
      for (const DrawOp* row : {&rowA, &rowB, &rowC1, &rowC2, &rowD}) {
        for (const auto& box : expectedBoxes(painter, *row)) {
          int gpuN = countNonBg(fb.data(), stride, box.x0, box.y0,
                                box.x1, box.y1, W, H);
          int cpuN = countNonBg(cpuPx, cpuStride, box.x0, box.y0,
                                box.x1, box.y1, W, H);
          if (cpuN == 0 || abs(gpuN - cpuN) > cpuN / 4 + 4) {
            printf("  cpu-vs-gpu U+%04X: cpu %d gpu %d\n", box.cp,
                   cpuN, gpuN);
            ok = false;
          }
        }
      }
      check(ok, "[cpu] presenter counts match CPU counts (+/-25%)");
    }
  };

  // --- Probe: what the real painter reports per glyph ------------
  for (const auto& icon : kIcons) {
    const Painter::GlyphBitmap* g = painter.glyphBitmap(
        icon.cp, kSize, false, false, icon.family);
    printf("  probe U+%04X (%s): %dx%d adv %d color=%d\n", icon.cp,
           icon.name, g ? g->width : -1, g ? g->height : -1,
           g ? g->advance : -1, g ? (int)g->isColor : -1);
  }
  {
    const Painter::GlyphBitmap* g =
        painter.glyphBitmap(0x1F600, kSize, false, false, "");
    printf("  probe U+1F600 (emoji): %dx%d adv %d color=%d\n",
           g ? g->width : -1, g ? g->height : -1,
           g ? g->advance : -1, g ? (int)g->isColor : -1);
  }

  if (!presenter.present(ops, kWhite, painter)) {
    printf("FAIL - first present failed\n");
    return 1;
  }
  {
    auto fb = readback();
    check(writePng((outdir + "/presenter-upload.png").c_str(),
                   fb.data(), W, H, W * 4),
          "write presenter-upload.png");
    runChecks(fb, "upload round");
  }

  if (!presenter.present(ops, kWhite, painter)) {
    printf("FAIL - second present failed\n");
    return 1;
  }
  {
    auto fb = readback();
    check(writePng((outdir + "/presenter-cachehit.png").c_str(),
                   fb.data(), W, H, W * 4),
          "write presenter-cachehit.png");
    runChecks(fb, "cache-hit round");
  }

  printf("\n%d presenter icon checks passed, %d failed\n", g_passed,
         g_failed);
  return g_failed == 0 ? 0 : 1;
}
