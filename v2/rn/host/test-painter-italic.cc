// RN Text italic: synthetic-oblique glyph proof. The italic 'H'
// must lean (top rows shifted right vs bottom rows) and differ
// from the upright glyph, with the same advance.
// Compile like test-painter-emoji (painter + registry + common).
#include <cstdio>
#include <cstring>

#include "common.h"
#include "painter.h"

int main() {
  sevyn::Painter p(200, 80);
  if (!p.fontReady()) {
    std::fprintf(stderr, "FAIL: no font\n");
    return 1;
  }
  auto centroidX = [](const sevyn::Painter::GlyphBitmap* g, int row0,
                      int row1) {
    double sum = 0, wsum = 0;
    for (int r = row0; r < row1 && r < g->height; r++)
      for (int c = 0; c < g->width; c++) {
        double w = g->bitmap[(size_t)r * g->width + c];
        sum += w * c;
        wsum += w;
      }
    return wsum > 0 ? sum / wsum : -1;
  };
  const auto* up = p.glyphBitmap('H', 48, false, false, "", 0, false);
  if (!up || up->height < 10) {
    std::fprintf(stderr, "FAIL: upright glyph missing\n");
    return 1;
  }
  int upAdv = up->advance26, upH = up->height;
  double upTop = centroidX(up, 0, upH / 4);
  double upBot = centroidX(up, upH * 3 / 4, upH);
  const auto* it = p.glyphBitmap('H', 48, false, false, "", 0, true);
  if (!it || it->height < 10) {
    std::fprintf(stderr, "FAIL: italic glyph missing\n");
    return 1;
  }
  double itTop = centroidX(it, 0, it->height / 4);
  double itBot = centroidX(it, it->height * 3 / 4, it->height);
  std::printf("upright top %.2f bot %.2f | italic top %.2f bot %.2f\n",
              upTop, upBot, itTop, itBot);
  int fails = 0;
  if (it->advance26 != upAdv) fails++, std::fprintf(stderr, "FAIL: advance changed\n");
  if (!(itTop - itBot > (upTop - upBot) + 2.0))
    fails++, std::fprintf(stderr, "FAIL: italic does not lean right\n");
  // Full op path paints without crashing.
  sevyn::DrawOp op;
  op.kind = sevyn::DrawOp::Kind::Text;
  op.x = 10; op.y = 10; op.w = 180; op.h = 60;
  op.text = "Slant";
  op.fontSize = 32;
  op.fontItalic = true;
  op.color = 0xffffffff;
  p.paint({op});
  std::printf(fails ? "FAILURES %d\n" : "italic ok\n", fails);
  return fails ? 1 : 0;
}
