// SevynOS — test driver for BackdropBlur (expo-blur BlurView) on
// the CPU painter.
//
// Kevon's report (2026-12-17): Tokrah's blurred Crew post stayed
// fully readable on SevynOS — BlurView was a transparent plain
// View. This driver paints a high-contrast checkerboard (text-
// like detail), blurs half of it, and asserts the blurred half's
// contrast collapses (unreadable) while the unblurred half keeps
// full contrast, plus tint mixing and corner-radius masking.
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng)
//        -o /tmp/test-painter-blur
//        v2/rn/host/painter.cc v2/rn/host/font-registry.cc
//        v2/rn/host/common.cc v2/rn/host/test-painter-blur.cc
//        $(pkg-config --libs freetype2 libpng) -lpthread
//      /tmp/test-painter-blur   (exit 0 on pass)
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <vector>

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
DrawOp rect(float x, float y, float w, float h, uint32_t color) {
  DrawOp op;
  op.kind = DrawOp::Kind::Rect;
  op.x = x; op.y = y; op.w = w; op.h = h; op.color = color;
  return op;
}
} // namespace

int main() {
  Painter painter(200, 100);
  painter.beginFrame(0xffffffff);
  std::vector<DrawOp> ops;
  // 4px checkerboard: text-scale detail.
  for (int y = 0; y < 100; y += 4)
    for (int x = 0; x < 200; x += 4)
      if (((x / 4) + (y / 4)) % 2 == 0)
        ops.push_back(rect(x, y, 4, 4, 0x000000ff));
  painter.paint(ops);
  check(redAt(painter, 10, 10) < 30, "checkerboard black cell");
  check(redAt(painter, 14, 10) > 225, "checkerboard white cell");

  // Crew veil shape: intensity 55 -> radius ~19.6, white tint ~48%.
  DrawOp blur;
  blur.kind = DrawOp::Kind::BackdropBlur;
  blur.x = 0; blur.y = 0; blur.w = 100; blur.h = 100;
  blur.blurRadius = 19.6f;
  blur.color = 0xffffff7a;
  painter.paint({blur});

  // Blurred half: neighbouring cells converge (contrast gone).
  int a = redAt(painter, 40, 50);
  int b = redAt(painter, 44, 50);
  check(std::abs(a - b) < 12, "blurred cells converge (unreadable)");
  check(a > 140 && a < 230, "blurred value is tinted mid-grey");
  // Unblurred half untouched.
  check(redAt(painter, 150, 50) != redAt(painter, 154, 50),
        "unblurred half keeps contrast");

  // Radius mask: rounded corner stays unblurred.
  Painter p2(100, 100);
  p2.beginFrame(0x000000ff);
  DrawOp blur2 = blur;
  blur2.w = 100; blur2.h = 100; blur2.radius = 40;
  blur2.color = 0xffffffff;
  p2.paint({blur2});
  check(redAt(p2, 2, 2) < 30, "rounded corner outside mask unblurred");
  check(redAt(p2, 50, 50) > 225, "centre tinted white");

  // Vibrancy: saturated colour under glass gets more saturated.
  Painter p3(100, 100);
  p3.beginFrame(0x804040ff); // muted red
  DrawOp blur3 = blur;
  blur3.w = 100; blur3.h = 100; blur3.radius = 0;
  blur3.color = 0xffffff00; // no tint
  p3.paint({blur3});
  check(redAt(p3, 50, 50) > 128, "vibrancy saturates backdrop");

  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
