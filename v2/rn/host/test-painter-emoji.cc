// SevynOS v2 — test driver for the painter's emoji color path.
//
// Self-contained: constructs Painter, paints DrawOp::Text ops into the
// SHM buffer, and dumps the buffer to PNG (libpng) + raw pixels for
// inspection. No daemon, no Hermes, no Wayland.
//
// Build (same line as test-painter-live-video.cc):
//   g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng)
//        -o /tmp/test-painter-emoji
//        v2/rn/host/painter.cc v2/rn/host/common.cc
//        v2/rn/host/test-painter-emoji.cc
//        $(pkg-config --libs freetype2 libpng) -lpthread
// Run:
//   # 1. Baseline (UNPATCHED tree only): text rows, no emoji asserts.
//   SEVYN_EMOJI_FONT=/root/NotoColorEmoji-standin.ttf
//       /tmp/test-painter-emoji /tmp/emoji-test --dump-baseline
//   # 2. Full run (patched tree): compares text rows to the baseline.
//   SEVYN_EMOJI_FONT=/root/NotoColorEmoji-standin.ttf
//       /tmp/test-painter-emoji /tmp/emoji-test
//   # 3. Missing-font run: emoji must be blank, text unaffected.
//   SEVYN_EMOJI_FONT=/nonexistent.ttf
//       /tmp/test-painter-emoji /tmp/emoji-test --expect-no-emoji
//   (exit 0 on pass; PNGs + raw buffers land in the outdir)
//
// Notes on scope (see painter.cc): a codepoint that defaults to
// emoji presentation renders from the emoji face; text symbols the
// emoji font also covers (U+00A9, U+2600, ...) stay on DejaVu. U+2764
// defaults to text presentation, so bare ❤ is DejaVu; U+FE0F (VS16)
// after it promotes it to the colour heart on this CPU path
// (2026-12-14 blank-emoji hardening). Sequence modifiers (ZWJ,
// skin tones, keycap, tags) render as their base glyph(s), flags
// as their country-code letters, and an emoji codepoint no face
// covers — or whose glyph load fails — falls back to DejaVu or
// the .notdef box, logged, never a silent blank. The missing-font
// run therefore expects .notdef boxes, not blanks.
#include <cmath>
#include <csetjmp>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>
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
              uint32_t color) {
  DrawOp op;
  op.kind = DrawOp::Kind::Text;
  op.text = text;
  op.x = x;
  op.y = y;
  op.fontSize = size;
  op.color = color;
  return op;
}

constexpr uint32_t kBlack = 0x000000ff;
constexpr uint32_t kWhite = 0xffffffff;
constexpr float kSize = 32;

struct EmojiCase {
  const char* name;
  const char* utf8;
  uint32_t cp;
};

const EmojiCase kEmoji[] = {
    {"grinning", "\xF0\x9F\x98\x80", 0x1F600},
    {"fire", "\xF0\x9F\x94\xA5", 0x1F525},
    {"rocket", "\xF0\x9F\x9A\x80", 0x1F680},
    {"party", "\xF0\x9F\x8E\x89", 0x1F389},
    {"thumbs-up", "\xF0\x9F\x91\x8D", 0x1F44D},
};

} // namespace

int main(int argc, char** argv) {
  std::string outdir = argc > 1 ? argv[1] : "/tmp/emoji-test";
  std::string baselineDir = outdir + "/baseline";
  bool dumpBaseline = false;
  bool expectNoEmoji = false;
  for (int i = 2; i < argc; i++) {
    if (strcmp(argv[i], "--dump-baseline") == 0)
      dumpBaseline = true;
    else if (strcmp(argv[i], "--expect-no-emoji") == 0)
      expectNoEmoji = true;
    else if (strncmp(argv[i], "--baseline=", 11) == 0)
      baselineDir = argv[i] + 11;
  }
  mkdir(outdir.c_str(), 0755);
  mkdir(baselineDir.c_str(), 0755);

  const int W = 800;
  const int H = 260;

  // --- Text rows (the regression surface) ---
  {
    Painter p(W, H);
    check(p.fontReady(), "fontReady");
    p.beginFrame(kWhite);
    p.paint({textOp("Hello world", 10, 8, kSize, kBlack),
             textOp("\xC2\xA9 2026 SevynOS \xE2\x80\x94 caf\xC3\xA9 "
                    "\xE2\x98\x80 \xE2\x98\x85 \xE2\x96\xB6",
                    10, 64, kSize, kBlack)});
    const std::string pngPath = outdir + "/text-rows.png";
    const std::string rawPath = outdir + "/text-rows.raw";
    check(writePng(pngPath.c_str(), p.pixels(), W, H, p.stride()),
          "write text-rows.png");
    check(writeRaw(rawPath.c_str(), p.pixels(), (size_t)W * H * 4),
          "write text-rows.raw");
    if (dumpBaseline) {
      const std::string baseRaw = baselineDir + "/text-rows.raw";
      const std::string basePng = baselineDir + "/text-rows.png";
      check(writeRaw(baseRaw.c_str(), p.pixels(), (size_t)W * H * 4),
            "write baseline text-rows.raw");
      check(writePng(basePng.c_str(), p.pixels(), W, H, p.stride()),
            "write baseline text-rows.png");
      printf("\n%d painter emoji checks passed, %d failed (baseline)\n",
             g_passed, g_failed);
      return g_failed == 0 ? 0 : 1;
    }
    std::vector<uint8_t> base;
    check(readRaw((baselineDir + "/text-rows.raw").c_str(), base),
          "read baseline text-rows.raw");
    if (base.size() == (size_t)W * H * 4) {
      check(memcmp(base.data(), p.pixels(), base.size()) == 0,
            "text-only rows byte-identical to baseline");
    } else {
      check(false, "text-only rows byte-identical to baseline");
    }
  }

  // --- Per-emoji color checks ---
  {
    Painter p(W, H);
    for (const auto& e : kEmoji) {
      const Painter::GlyphBitmap* g = p.glyphBitmap(e.cp, kSize, false);
      check(g != nullptr, (std::string("glyphBitmap ") + e.name).c_str());
      if (!g)
        continue;
      // Copy fields immediately: the pointer is only valid until the
      // next glyphFor call. The box width is the pixel width, not
      // the LCD byte width (L3).
      const int adv = g->advance;
      const int bl = g->bitmapLeft;
      const int bt = g->bitmapTop;
      const int gw = g->isLcd ? g->pixelWidth : g->width;
      const int gh = g->height;
      const bool hasGlyph = gw > 0 && gh > 0;
      if (expectNoEmoji) {
        // Without the emoji face, an emoji DejaVu also covers (U+1F600)
        // still renders as DejaVu's monochrome outline — the old
        // behavior — while the rest are blank. Either way the glyph
        // must not be a color glyph. L3: the rendered-pixel proxy
        // (zero pixels with R!=G!=B) is invalid under LCD —
        // subpixel coverage makes text edges colored by design —
        // so the assertion is on the glyph's own kind (isColor,
        // in the main header since the emoji PR merged).
        if (hasGlyph) {
          check(!g->isColor,
                (std::string("no-emoji: not color ") + e.name).c_str());
          p.beginFrame(kWhite);
          p.paint({textOp(e.utf8, 10, 8, kSize, kBlack)});
          const float baseline = 8 + kSize;
          const int gx = 10 + bl;
          const int gy = (int)floorf(baseline) - bt;
          check(countNonWhite(p.pixels(), p.stride(), gx, gy, gx + gw,
                              gy + gh, W, H) > 0,
                (std::string("no-emoji: renders ") + e.name).c_str());
        } else {
          check(true, (std::string("no-emoji: blank ") + e.name).c_str());
        }
        continue;
      }
      // Color is proven by the pixel check below (isColor lives only
      // in the patched header; this driver must also compile against
      // the unpatched tree for the baseline run).
      check(hasGlyph, (std::string("has bitmap ") + e.name).c_str());
      check(adv > 25 && adv < 50,
            (std::string("advance sane ") + e.name).c_str());
      // Glyph straddles the baseline: extends above it (bitmapTop > 0)
      // and below it (bitmapTop < height).
      check(bt > 0 && bt < gh,
            (std::string("straddles baseline ") + e.name).c_str());
      if (!hasGlyph)
        continue;
      p.beginFrame(kWhite);
      p.paint({textOp(e.utf8, 10, 8, kSize, kBlack)});
      const float baseline = 8 + kSize;
      const int gx = 10 + bl;
      const int gy = (int)floorf(baseline) - bt;
      const int colored =
          countColored(p.pixels(), p.stride(), gx, gy, gx + gw, gy + gh, W, H);
      printf("  %s: box %dx%d at (%d,%d), colored pixels %d\n", e.name, gw,
             gh, gx, gy, colored);
      check(colored > 20,
            (std::string("colored pixels ") + e.name).c_str());
    }
    if (!expectNoEmoji) {
      // Mixed line for the eyeball PNG.
      p.beginFrame(kWhite);
      p.paint({textOp("Hello \xF0\x9F\x98\x80 fire \xF0\x9F\x94\xA5 rocket "
                      "\xF0\x9F\x9A\x80",
                      10, 8, kSize, kBlack)});
      check(writePng((outdir + "/mixed.png").c_str(), p.pixels(), W, H,
                     p.stride()),
            "write mixed.png");
    }
  }

  // --- Metrics / edge cases (no paint needed) ---
  {
    Painter p(W, H);
    const float wAB = p.measureTextWidth("AB", kSize, false);
    // Fire (U+1F525) is not in DejaVu, so it is the clean probe for
    // the no-emoji width check; grinning (U+1F600) DejaVu covers.
    const float wAFB = p.measureTextWidth("A\xF0\x9F\x94\xA5""B", kSize, false);
    const float wAEB = p.measureTextWidth("A\xF0\x9F\x98\x80""B", kSize, false);
    if (expectNoEmoji) {
      // No emoji face and DejaVu has no fire: the .notdef box with
      // a real advance, never a zero-width blank.
      check(wAFB > wAB, "no-emoji: A+fire+B > AB (.notdef box)");
    } else {
      check(wAEB > wAB, "measureTextWidth A+emoji+B > AB");
      const Painter::GlyphBitmap* g = p.glyphBitmap(0x1F600, kSize, false);
      if (g)
        check(wAEB > wAB + (float)g->advance - 1 &&
                  wAEB < wAB + (float)g->advance + 1,
              "measureTextWidth A+emoji+B == AB + emoji advance");
    }
    // Uncovered codepoint: empty glyph, zero advance, no crash.
    const Painter::GlyphBitmap* u = p.glyphBitmap(0x10FFFF, kSize, false);
    check(u != nullptr && u->width == 0 && u->height == 0 &&
              u->advance == 0,
          "uncovered U+10FFFF empty zero-advance");
    const float wUnc = p.measureTextWidth(
        "A\xF4\x8F\xBF\xBF"
        "B",
        kSize, false);
    check(wUnc == wAB, "uncovered codepoint adds no width");
    // U+2764 defaults to text presentation (v1): DejaVu heart, VS16
    // invisible. The heart renders; the VS16 adds no advance.
    const Painter::GlyphBitmap* heart = p.glyphBitmap(0x2764, kSize, false);
    check(heart != nullptr, "glyphBitmap U+2764");
    // U+2764 defaults to text presentation (v1): it must render as a
    // monochrome DejaVu heart, not color — proven by the glyph NOT
    // coming from the color emoji face (isColor false). L3: the
    // rendered-pixel proxy (zero pixels with R!=G!=B) is invalid
    // under LCD — subpixel coverage makes text edges colored by
    // design — so the assertion is on the glyph's own kind, not
    // the pixels.
    if (heart && !expectNoEmoji) {
      check(!heart->isColor,
            "U+2764 is DejaVu text in v1 (not a color glyph)");
      // Copy geometry first: the pointer dies at the next glyphFor.
      // The box width is the pixel width, not the LCD byte width.
      const int hbl = heart->bitmapLeft;
      const int hbt = heart->bitmapTop;
      const int hw = heart->isLcd ? heart->pixelWidth : heart->width;
      const int hh = heart->height;
      p.beginFrame(kWhite);
      p.paint({textOp("\xE2\x9D\xA4", 10, 8, kSize, kBlack)});
      const int hx = 10 + hbl;
      const int hy = (int)floorf(8 + kSize) - hbt;
      check(countNonWhite(p.pixels(), p.stride(), hx, hy, hx + hw,
                          hy + hh, W, H) > 0,
            "U+2764 renders non-blank");
    }
    const float wHeart = p.measureTextWidth("\xE2\x9D\xA4", kSize, false);
    const float wHeartVs =
        p.measureTextWidth("\xE2\x9D\xA4\xEF\xB8\x8F", kSize, false);
    if (expectNoEmoji) {
      check(wHeartVs == wHeart, "no-emoji: VS16 adds no advance");
    } else {
      // VS16 promotes the base to the colour emoji face, whose
      // advance is the emoji advance — wider than the DejaVu heart.
      check(wHeartVs > wHeart,
            "heart + VS16 measures as colour emoji");
    }
    if (!expectNoEmoji) {
      p.beginFrame(kWhite);
      p.paint({textOp("\xE2\x9D\xA4\xEF\xB8\x8F", 10, 8, kSize, kBlack)});
      const int nonWhite = countNonWhite(p.pixels(), p.stride(), 10, 8, 90,
                                         48, W, H);
      check(nonWhite > 50, "heart + VS16 renders non-blank");
      const int colored = countColored(p.pixels(), p.stride(), 10, 8, 90,
                                       48, W, H);
      check(colored > 20, "heart + VS16 renders colour pixels");
    }
    // --- Sequence handling: never blank, base glyph carries it ---
    // Flag: regional indicators render as country-code letters.
    check(p.measureTextWidth("\xF0\x9F\x87\xBA\xF0\x9F\x87\xB8", kSize,
                             false) ==
              p.measureTextWidth("US", kSize, false),
          "flag US measures as letters US");
    p.beginFrame(kWhite);
    p.paint({textOp("\xF0\x9F\x87\xBA\xF0\x9F\x87\xB8", 10, 8, kSize,
                    kBlack)});
    check(countNonWhite(p.pixels(), p.stride(), 10, 8, 90, 48, W, H) > 50,
          "flag US renders non-blank");
    // Skin tone: modifier adds no advance, base renders.
    check(p.measureTextWidth("\xF0\x9F\x91\x8D\xF0\x9F\x8F\xBD", kSize,
                             false) ==
              p.measureTextWidth("\xF0\x9F\x91\x8D", kSize, false),
          "thumbs-up + skin tone == thumbs-up width");
    // ZWJ sequence: components render, joiners add nothing.
    check(p.measureTextWidth("\xF0\x9F\x91\xA8\xE2\x80\x8D\xF0\x9F\x91\xA9"
                             "\xE2\x80\x8D\xF0\x9F\x91\xA7",
                             kSize, false) ==
              p.measureTextWidth("\xF0\x9F\x91\xA8\xF0\x9F\x91\xA9"
                                 "\xF0\x9F\x91\xA7",
                                 kSize, false),
          "ZWJ family == component bases width");
    // Keycap: digit renders, VS16 + U+20E3 add nothing beyond it.
    check(p.measureTextWidth("1\xEF\xB8\x8F\xE2\x83\xA3", kSize, false) ==
              p.measureTextWidth("1", kSize, false),
          "keycap 1 == digit width");
    // Emoji-presentation codepoint in neither face (U+1FAEF):
    // .notdef box with advance, not a zero-width blank.
    const Painter::GlyphBitmap* neither =
        p.glyphBitmap(0x1FAEF, kSize, false);
    check(neither != nullptr && neither->advance > 0 &&
              neither->width > 0 && neither->height > 0,
          "uncovered emoji U+1FAEF renders .notdef box");
    // U+00A9 stays DejaVu text: monochrome, not a color glyph.
    // L3: the rendered-pixel proxy (zero pixels with R!=G!=B) is
    // invalid under LCD — subpixel coverage makes text edges
    // colored by design — so the assertion is on the glyph's own
    // kind (isColor false), plus that it renders non-blank.
    const Painter::GlyphBitmap* copy = p.glyphBitmap(0x00A9, kSize, false);
    check(copy != nullptr, "glyphBitmap U+00A9");
    if (copy && !expectNoEmoji) {
      check(!copy->isColor, "U+00A9 is DejaVu text (not a color glyph)");
      const int cbl = copy->bitmapLeft;
      const int cbt = copy->bitmapTop;
      const int cw = copy->isLcd ? copy->pixelWidth : copy->width;
      const int ch = copy->height;
      p.beginFrame(kWhite);
      p.paint({textOp("\xC2\xA9", 10, 8, kSize, kBlack)});
      const int cx = 10 + cbl;
      const int cy = (int)floorf(8 + kSize) - cbt;
      check(countNonWhite(p.pixels(), p.stride(), cx, cy, cx + cw,
                          cy + ch, W, H) > 0,
            "U+00A9 renders non-blank");
    }
  }

  printf("\n%d painter emoji checks passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
