// SevynOS v2 — test driver for DrawOp opacity + 2D affine transform
// on the CPU painter (Animated/Reanimated opacity/transform).
//
// Paints real DrawOps through the real Painter and asserts pixels:
// opacity 0 / 0.5 / 1, translate, scale about a point, rotate 90°,
// transformed clip, gradient+opacity, and damage bounds/equality
// (genesis-presenter.h) tracking opacity/transform changes.
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng)
//        -o /tmp/test-painter-transform
//        v2/rn/host/painter.cc v2/rn/host/font-registry.cc
//        v2/rn/host/common.cc v2/rn/host/test-painter-transform.cc
//        $(pkg-config --libs freetype2 libpng) -lpthread
//      /tmp/test-painter-transform   (exit 0 on pass)
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <vector>

#include "common.h"
#include "genesis-presenter.h"
#include "painter.h"

using namespace sevyn;

namespace {
int g_passed = 0, g_failed = 0;
void check(bool cond, const char* name) {
  printf("%s - %s\n", cond ? "ok" : "FAIL", name);
  cond ? g_passed++ : g_failed++;
}
void pxAt(Painter& p, int x, int y, int& r, int& g, int& b) {
  const uint32_t* row =
      reinterpret_cast<const uint32_t*>(p.pixels() + (size_t)y * p.stride());
  uint32_t v = row[x];
  r = (int)((v >> 16) & 0xff);
  g = (int)((v >> 8) & 0xff);
  b = (int)(v & 0xff);
}
DrawOp rect(float x, float y, float w, float h, uint32_t color) {
  DrawOp op;
  op.kind = DrawOp::Kind::Rect;
  op.x = x; op.y = y; op.w = w; op.h = h; op.color = color;
  return op;
}
} // namespace

int main() {
  Painter painter(200, 200);
  int r, g, b;

  // Opacity: black rect on white at 0 / 0.5 / 1.
  for (float opacity : {0.0f, 0.5f, 1.0f}) {
    painter.beginFrame(0xffffffff);
    DrawOp op = rect(10, 10, 50, 50, 0x000000ff);
    op.opacity = opacity;
    painter.paint({op});
    pxAt(painter, 35, 35, r, g, b);
    if (opacity == 0.0f)
      check(r == 255, "opacity 0 paints nothing");
    else if (opacity == 1.0f)
      check(r == 0, "opacity 1 paints solid");
    else
      check(r > 150 && r < 220, "opacity 0.5 blends gamma-correctly");
  }

  // Translate: rect lands shifted, origin stays background.
  painter.beginFrame(0xffffffff);
  {
    DrawOp op = rect(10, 10, 20, 20, 0xff0000ff);
    op.transform = Affine::translate(50, 30);
    painter.paint({op});
    pxAt(painter, 15, 15, r, g, b);
    check(r == 255 && g == 255, "translate: layout origin empty");
    pxAt(painter, 70, 50, r, g, b);
    check(r == 255 && g == 0, "translate: painted at +50,+30");
  }

  // Scale about centre (mount composition): 20x20 at (40,40),
  // scale 2 about (50,50) covers (30,30)-(70,70).
  painter.beginFrame(0xffffffff);
  {
    DrawOp op = rect(40, 40, 20, 20, 0x00ff00ff);
    op.transform = Affine::translate(50, 50)
                       .compose(Affine::scaleXY(2, 2))
                       .compose(Affine::translate(-50, -50));
    painter.paint({op});
    pxAt(painter, 35, 35, r, g, b);
    check(g == 255 && r == 0, "scale2 about centre covers 35,35");
    pxAt(painter, 75, 75, r, g, b);
    check(r == 255 && g == 255, "scale2 about centre stops at 70");
  }

  // Rotate 90° about centre: wide rect becomes tall.
  painter.beginFrame(0xffffffff);
  {
    DrawOp op = rect(30, 45, 40, 10, 0x0000ffff);
    op.transform = Affine::translate(50, 50)
                       .compose(Affine::rotate(3.14159265f / 2))
                       .compose(Affine::translate(-50, -50));
    painter.paint({op});
    pxAt(painter, 50, 35, r, g, b);
    check(b == 255 && r == 0, "rotate90: tall arm painted");
    pxAt(painter, 35, 50, r, g, b);
    check(r == 255 && b == 255, "rotate90: wide arm empty");
  }

  // Transformed clip: clip translated +50 clips child there only.
  painter.beginFrame(0xffffffff);
  {
    DrawOp clip;
    clip.kind = DrawOp::Kind::PushClip;
    clip.x = 0; clip.y = 0; clip.w = 20; clip.h = 20;
    clip.transform = Affine::translate(50, 0);
    DrawOp child = rect(0, 0, 100, 20, 0xff0000ff);
    child.transform = Affine::translate(50, 0);
    DrawOp pop;
    pop.kind = DrawOp::Kind::PopClip;
    painter.paint({clip, child, pop});
    pxAt(painter, 60, 10, r, g, b);
    check(r == 255 && g == 0, "transformed clip: inside painted");
    pxAt(painter, 90, 10, r, g, b);
    check(g == 255, "transformed clip: outside clipped");
  }

  // Gradient + opacity 0 paints nothing.
  painter.beginFrame(0xffffffff);
  {
    DrawOp op = rect(0, 0, 50, 50, 0x000000ff);
    op.gradientStops = {{0x000000ff, 0}, {0xffffffff, 1}};
    op.opacity = 0;
    painter.paint({op});
    pxAt(painter, 25, 25, r, g, b);
    check(r == 255, "gradient opacity 0 paints nothing");
  }

  // Damage: bounds follow transform; equality sees opacity/transform.
  {
    DrawOp op = rect(10, 10, 20, 20, 0xff0000ff);
    op.transform = Affine::translate(50, 30);
    damage::Rect bounds = damage::opBounds(op, 0);
    check(bounds.x == 60 && bounds.y == 40 && bounds.w == 20,
          "damage bounds transformed");
    DrawOp same = op;
    check(damage::opsEqual(op, same), "opsEqual identical");
    same.opacity = 0.5f;
    check(!damage::opsEqual(op, same), "opsEqual sees opacity change");
    same = op;
    same.transform.tx += 1;
    check(!damage::opsEqual(op, same), "opsEqual sees transform change");
  }

  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
