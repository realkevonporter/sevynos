// SevynOS — test driver for image minification AA on the CPU painter.
//
// Kevon's report (2026-12-18): dock icons look poor, details
// unreadable. A 256px icon drawn at 56px was point/bilinear
// sampled, so fine detail aliased instead of averaging. This
// driver writes a 256x256 2px checkerboard PNG (icon-scale detail),
// draws it at 56x56 (dock tile), and asserts the result converges
// to mid-grey with low neighbour variance (area average), while a
// 1:1 draw keeps full contrast. A half-black/half-white edge drawn
// downscaled must stay a clean edge (no ringing, correct sides).
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng)
//        -o /tmp/test-painter-downscale
//        v2/rn/host/painter.cc v2/rn/host/font-registry.cc
//        v2/rn/host/common.cc v2/rn/host/test-painter-downscale.cc
//        $(pkg-config --libs freetype2 libpng) -lpthread
//      /tmp/test-painter-downscale   (exit 0 on pass)
#include <cmath>
#include <csetjmp>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#include <png.h>

#include "common.h"
#include "painter.h"

using namespace sevyn;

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
int redAt(Painter& p, int x, int y) {
  const uint32_t* row =
      reinterpret_cast<const uint32_t*>(p.pixels() + (size_t)y * p.stride());
  return (int)((row[x] >> 16) & 0xff);
}
bool writePng(const std::string& path, int w, int h, int mode) {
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
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      uint8_t v;
      if (mode == 0) // 2px checkerboard
        v = (((x / 2) + (y / 2)) % 2 == 0) ? 0 : 255;
      else // half black / half white
        v = x < w / 2 ? 0 : 255;
      row[x * 4 + 0] = row[x * 4 + 1] = row[x * 4 + 2] = v;
      row[x * 4 + 3] = 255;
    }
    png_write_row(png, row.data());
  }
  png_write_end(png, info);
  png_destroy_write_struct(&png, &info);
  fclose(f);
  return true;
}
DrawOp imageOp(float x, float y, float w, float h,
               const std::string& asset) {
  DrawOp op;
  op.kind = DrawOp::Kind::Image;
  op.x = x;
  op.y = y;
  op.w = w;
  op.h = h;
  op.asset = asset;
  return op;
}
} // namespace

int main() {
  const std::string checker = "/tmp/sevyn-downscale-checker.png";
  const std::string edge = "/tmp/sevyn-downscale-edge.png";
  check(writePng(checker, 256, 256, 0), "checker png written");
  check(writePng(edge, 256, 256, 1), "edge png written");

  // Dock shape: 256 -> 56. Area average of a 2px checkerboard is
  // mid-grey everywhere; point sampling gives black/white speckle.
  Painter p(56, 56);
  p.beginFrame(0xffffffff);
  p.paint({imageOp(0, 0, 56, 56, checker)});
  int mn = 255, mx = 0;
  long sum = 0;
  for (int y = 4; y < 52; y++)
    for (int x = 4; x < 52; x++) {
      int v = redAt(p, x, y);
      mn = std::min(mn, v);
      mx = std::max(mx, v);
      sum += v;
    }
  double mean = (double)sum / (48.0 * 48.0);
  printf("downscale checker mean=%.1f min=%d max=%d\n", mean, mn, mx);
  check(mean > 110 && mean < 145, "downscaled checker averages mid-grey");
  check(mx - mn < 60, "downscaled checker has no speckle (AA)");

  // 1:1 draw keeps the detail (no blur when not minifying).
  Painter p1(64, 64);
  p1.beginFrame(0xffffffff);
  p1.paint({imageOp(0, 0, 256, 256, checker)});
  check(redAt(p1, 1, 1) < 30, "1:1 black cell intact");
  check(redAt(p1, 3, 1) > 225, "1:1 white cell intact");

  // Downscaled hard edge: sides correct, transition narrow.
  Painter p2(56, 56);
  p2.beginFrame(0xffffffff);
  p2.paint({imageOp(0.5f, 0, 56, 56, edge)});
  check(redAt(p2, 8, 28) < 30, "edge left side black");
  check(redAt(p2, 48, 28) > 225, "edge right side white");
  bool blend = false;
  for (int x = 24; x < 33; x++) {
    int v = redAt(p2, x, 28);
    if (v > 40 && v < 215)
      blend = true;
  }
  check(blend, "edge transition has AA blend pixel");

  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
