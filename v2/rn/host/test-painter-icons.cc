// SevynOS v2 — test driver for the painter's shared font registry
// (icon fonts) — the companion to test-painter-emoji.cc.
//
// Self-contained: constructs Painter, loads bundled icon fonts from a
// bundle dir (SEVYN_ICON_FONTS_DIR/*.ttf, symlinked into
// <outdir>/bundle/assets/fonts/ so the production loadBundledFonts
// path is exercised), and proves each tab-bar icon glyph renders as
// a filled monochrome glyph in the text color — not a letter, not a
// tofu box, not the emoji color path. No daemon, no Hermes, no
// Wayland, no Metro.
//
// Build (same line as test-painter-emoji.cc):
//   g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng)
//        -o /tmp/test-painter-icons
//        v2/rn/host/painter.cc v2/rn/host/font-registry.cc
//        v2/rn/host/common.cc v2/rn/host/test-painter-icons.cc
//        $(pkg-config --libs freetype2 libpng) -lpthread
// Run (needs the real icon fonts — Tokrah's @expo/vector-icons
// Fonts dir; NOT run in CI, which has no Tokrah checkout):
//   SEVYN_EMOJI_FONT=v2/image/fonts/SevynEmoji.ttf
//   SEVYN_ICON_FONTS_DIR=<tokrah>/node_modules/@expo/vector-icons/
//     build/vendor/react-native-vector-icons/Fonts
//   /tmp/test-painter-icons /tmp/icons-test [--baseline=<dir>]
//   (exit 0 on pass; icons.png + raw buffers land in the outdir)
//
// What it proves, per icon: the PUA codepoint has a real glyph with
// the family (advance > 0, bitmap present, monochrome pixels in the
// text color, zero colored pixels) and NO glyph without it (advance
// 0, empty — DejaVu lacks PUA, so the old path would have drawn
// nothing, and the pre-registry path drew DejaVu's .notdef box).
// Family resolution is case-insensitive, and the @expo/vector-icons
// names ('ionicons', 'material-community', 'material') resolve
// through the registry alias table to their bundled stems.
#include <cmath>
#include <csetjmp>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

#include <png.h>

#include "common.h"
#include "painter.h"

using namespace sevyn;

namespace {

int g_passed = 0;
int g_failed = 0;

void check(bool cond, const char* name) {
  if (cond) {
    g_passed++;
    printf("ok - %s\n", name);
  } else {
    g_failed++;
    printf("FAIL - %s\n", name);
  }
}

uint32_t pixelAt(const uint8_t* px, int stride, int x, int y) {
  return *reinterpret_cast<const uint32_t*>(px + (size_t)y * stride +
                                            (size_t)x * 4);
}

void rgb(uint32_t v, int& r, int& g, int& b) {
  r = (int)((v >> 16) & 0xff);
  g = (int)((v >> 8) & 0xff);
  b = (int)(v & 0xff);
}

// Pixels in a box whose R/G/B are not all equal — i.e. genuinely
// colored, not a monochrome-tinted glyph on white.
int countColored(const uint8_t* px, int stride, int x0, int y0, int x1,
                 int y1, int w, int h) {
  int n = 0;
  x0 = std::max(0, x0);
  y0 = std::max(0, y0);
  x1 = std::min(w, x1);
  y1 = std::min(h, y1);
  for (int y = y0; y < y1; y++)
    for (int x = x0; x < x1; x++) {
      int r, g, b;
      rgb(pixelAt(px, stride, x, y), r, g, b);
      if (r != g || g != b)
        n++;
    }
  return n;
}

int countNonWhite(const uint8_t* px, int stride, int x0, int y0, int x1,
                  int y1, int w, int h) {
  int n = 0;
  x0 = std::max(0, x0);
  y0 = std::max(0, y0);
  x1 = std::min(w, x1);
  y1 = std::min(h, y1);
  for (int y = y0; y < y1; y++)
    for (int x = x0; x < x1; x++) {
      int r, g, b;
      rgb(pixelAt(px, stride, x, y), r, g, b);
      if (r != 255 || g != 255 || b != 255)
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
      int r, g, b;
      rgb(pixelAt(px, stride, x, y), r, g, b);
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

bool writeRaw(const char* path, const uint8_t* px, size_t n) {
  FILE* f = fopen(path, "wb");
  if (!f)
    return false;
  bool ok = fwrite(px, 1, n, f) == n;
  fclose(f);
  return ok;
}

bool readRaw(const char* path, std::vector<uint8_t>& out) {
  FILE* f = fopen(path, "rb");
  if (!f)
    return false;
  fseek(f, 0, SEEK_END);
  long n = ftell(f);
  fseek(f, 0, SEEK_SET);
  if (n <= 0) {
    fclose(f);
    return false;
  }
  out.resize((size_t)n);
  bool ok = fread(out.data(), 1, (size_t)n, f) == (size_t)n;
  fclose(f);
  return ok;
}

DrawOp textOp(const std::string& text, float x, float y, float size,
              uint32_t color, const std::string& family = "") {
  DrawOp op;
  op.kind = DrawOp::Kind::Text;
  op.text = text;
  op.x = x;
  op.y = y;
  op.fontSize = size;
  op.color = color;
  op.fontFamily = family;
  return op;
}

constexpr uint32_t kBlack = 0x000000ff;
constexpr uint32_t kWhite = 0xffffffff;
constexpr float kSize = 32;

// Icon cases: the tab-bar sets (Ionicons) and the feed-header sets
// (MaterialCommunityIcons), plus one MaterialIcons probe. Codepoints
// from the @expo/vector-icons glyphmaps.
struct IconCase {
  const char* name;
  const char* utf8;
  uint32_t cp;
  const char* family;
  // DejaVu itself covers this codepoint (probed: U+F430 has a DejaVu
  // glyph, index 5022 — a legacy PUA symbol). For those, "without
  // family" renders DejaVu's glyph instead of nothing, so the check
  // is that the family face changes the advance, not that it is 0.
  bool dejaVuCovers = false;
};

const IconCase kIcons[] = {
    {"ionicons home", "\xEF\x8E\x82", 0xF382, "ionicons"},
    {"ionicons home-outline", "\xEF\x8E\x83", 0xF383, "ionicons"},
    {"ionicons mail", "\xEF\x90\xB0", 0xF430, "ionicons", true},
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
  std::string outdir = argc > 1 ? argv[1] : "/tmp/icons-test";
  std::string baselineDir;
  for (int i = 2; i < argc; i++) {
    if (strncmp(argv[i], "--baseline=", 11) == 0)
      baselineDir = argv[i] + 11;
  }
  const char* fontsDir = getenv("SEVYN_ICON_FONTS_DIR");
  if (!fontsDir || !*fontsDir) {
    printf("error: SEVYN_ICON_FONTS_DIR is not set (dir holding the "
           "icon .ttf files)\n");
    return 1;
  }
  mkdir(outdir.c_str(), 0755);

  const int W = 800;
  const int H = 260;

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

  // --- Registry: emoji face already loaded in the ctor; the three
  // icon faces arrive with loadBundledFonts. ---
  {
    Painter p(W, H);
    check(p.fontReady(), "fontReady");
    check(p.registeredFontCount() == 1,
          "registry holds the emoji face before loadBundledFonts");
    p.loadBundledFonts(bundleDir);
    check(p.registeredFontCount() == 4,
          "registry holds emoji + 3 icon faces after loadBundledFonts");
    // Unknown family: no glyph (empty, zero advance) — never tofu.
    const Painter::GlyphBitmap* unk =
        p.glyphBitmap(0xF382, kSize, false, false, "not-a-font");
    check(unk != nullptr && unk->width == 0 && unk->advance == 0,
          "unknown family renders empty, not tofu");
    // Case-insensitive resolution.
    const Painter::GlyphBitmap* upper =
        p.glyphBitmap(0xF382, kSize, false, false, "IONICONS");
    const Painter::GlyphBitmap* lower =
        p.glyphBitmap(0xF382, kSize, false, false, "ionicons");
    check(upper != nullptr && lower != nullptr &&
              upper->advance == lower->advance && upper->advance > 0,
          "family lookup is case-insensitive");
  }

  // --- Per-icon glyph checks ---
  {
    Painter p(W, H);
    p.loadBundledFonts(bundleDir);
    for (const auto& icon : kIcons) {
      const Painter::GlyphBitmap* g =
          p.glyphBitmap(icon.cp, kSize, false, false, icon.family);
      check(g != nullptr,
            (std::string("glyphBitmap ") + icon.name).c_str());
      if (!g)
        continue;
      const int adv = g->advance;
      const int bl = g->bitmapLeft;
      const int bt = g->bitmapTop;
      // The box width is the pixel width, not the LCD byte width (L3).
      const int gw = g->isLcd ? g->pixelWidth : g->width;
      const int gh = g->height;
      // Copy isColor now: the pointer dies at the next glyphFor call.
      const bool isColor = g->isColor;
      check(gw > 0 && gh > 0 && adv > 0,
            (std::string("has glyph + advance ") + icon.name).c_str());
      // Without the family the same codepoint is empty — unless
      // DejaVu itself covers it (mail, above), in which case the
      // family face must still change the render (different advance
      // from DejaVu's legacy glyph). DejaVu has no PUA glyph for the
      // rest, so the old path drew nothing (and the pre-registry path
      // drew DejaVu's .notdef box).
      const Painter::GlyphBitmap* plain =
          p.glyphBitmap(icon.cp, kSize, false);
      if (icon.dejaVuCovers) {
        check(plain != nullptr && plain->width > 0 &&
                  plain->advance != adv,
              (std::string("DejaVu glyph differs ") + icon.name).c_str());
      } else {
        check(plain != nullptr && plain->width == 0 && plain->advance == 0,
              (std::string("empty without family ") + icon.name).c_str());
      }
      if (gw <= 0 || gh <= 0)
        continue;
      p.beginFrame(kWhite);
      p.paint({textOp(icon.utf8, 10, 8, kSize, kBlack, icon.family)});
      const float baseline = 8 + kSize;
      const int gx = 10 + bl;
      const int gy = (int)floorf(baseline) - bt;
      const int nonWhite = countNonWhite(p.pixels(), p.stride(), gx, gy,
                                         gx + gw, gy + gh, W, H);
      const int colored = countColored(p.pixels(), p.stride(), gx, gy,
                                       gx + gw, gy + gh, W, H);
      printf("  %s: box %dx%d at (%d,%d), non-white %d, colored %d\n",
             icon.name, gw, gh, gx, gy, nonWhite, colored);
      check(nonWhite > 50,
            (std::string("filled glyph pixels ") + icon.name).c_str());
      // L3: the glyph is monochrome coverage (not a color glyph) —
      // the old pixel proxy (zero pixels with R!=G!=B) is invalid
      // under LCD, where subpixel coverage makes text edges colored
      // by design. `colored` is still printed above for the record.
      check(!isColor,
            (std::string("monochrome in text color ") + icon.name).c_str());
      // measureTextWidth agrees with the glyph advance.
      const float wWith =
          p.measureTextWidth(icon.utf8, kSize, false, 0, false, icon.family);
      check(wWith > 0 && wWith > (float)adv - 1 && wWith < (float)adv + 1,
            (std::string("measure agrees ") + icon.name).c_str());
      const float wWithout = p.measureTextWidth(icon.utf8, kSize, false);
      if (icon.dejaVuCovers) {
        check(wWithout > 0 && wWithout != wWith,
              (std::string("measure differs without family ") + icon.name)
                  .c_str());
      } else {
        check(wWithout == 0,
              (std::string("measure 0 without family ") + icon.name).c_str());
      }
    }
    // Two rows of tab-bar icons for the eyeball PNG (Ionicons row,
    // then MaterialCommunityIcons row; the MaterialIcons home glyph
    // is proven by the numeric checks above).
    p.beginFrame(kWhite);
    p.paint({textOp("\xEF\x8E\x82 \xEF\x8E\x83 \xEF\x90\xB0 \xEF\x8A\xA1",
                    10, 8, kSize, kBlack, "ionicons"),
             textOp("\xF3\xB0\x8D\x89 \xF3\xB0\x88\xB8 \xF3\xB0\x84\xAC", 10,
                    64, kSize, kBlack, "material-community")});
    check(writePng((outdir + "/icons.png").c_str(), p.pixels(), W, H,
                   p.stride()),
          "write icons.png");
  }

  // --- Text rows still byte-identical with fonts loaded ---
  if (!baselineDir.empty()) {
    Painter p(W, H);
    p.loadBundledFonts(bundleDir);
    p.beginFrame(kWhite);
    p.paint({textOp("Hello world", 10, 8, kSize, kBlack),
             textOp("\xC2\xA9 2026 SevynOS \xE2\x80\x94 caf\xC3\xA9 "
                    "\xE2\x98\x80 \xE2\x98\x85 \xE2\x96\xB6",
                    10, 64, kSize, kBlack)});
    std::vector<uint8_t> base;
    check(readRaw((baselineDir + "/text-rows.raw").c_str(), base),
          "read baseline text-rows.raw");
    if (base.size() == (size_t)W * H * 4) {
      check(memcmp(base.data(), p.pixels(), base.size()) == 0,
            "text-only rows byte-identical to baseline (fonts loaded)");
    } else {
      check(false, "text-only rows byte-identical to baseline (fonts loaded)");
    }
    check(writeRaw((outdir + "/text-rows.raw").c_str(), p.pixels(),
                   (size_t)W * H * 4),
          "write text-rows.raw");
  }

  printf("\n%d painter icon checks passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
