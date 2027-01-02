// SevynOS v2 — test driver for linear-gradient rect fills
// (backgroundImage / expo-linear-gradient) on the CPU painter.
//
// Kevon's report (2026-12-11): "gradients aren't working on tokrah"
// — the expo-linear-gradient shim rendered colors[0] as a solid
// fill and no paint path had a gradient fill at all. This driver
// paints gradient DrawOps through the real Painter and asserts real
// pixels: vertical/horizontal/diagonal geometry, multi-stop
// locations, premultiplied alpha fade, corner-radius masking, and
// the resolveGradientStops/sampleGradient contract both producers
// (Fabric mount, reconciler op parser) rely on. A solid fill fails
// every midpoint check by construction.
//
// The GPU presenter twin is test-presenter-gradient.cc (same ops,
// real Mesa/llvmpipe, glReadPixels) — headless CPU proof alone
// missed the Tokrah icons bug, so both paths are proven.
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        $(pkg-config --cflags freetype2 libpng)
//        -o /tmp/test-painter-gradient
//        v2/rn/host/painter.cc v2/rn/host/font-registry.cc
//        v2/rn/host/common.cc v2/rn/host/test-painter-gradient.cc
//        $(pkg-config --libs freetype2 libpng) -lpthread
//      /tmp/test-painter-gradient   (exit 0 on pass)
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <limits>
#include <vector>

#include "common.h"
#include "painter.h"

using namespace sevyn;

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

// Painter pixels are XRGB8888 words: r<<16 | g<<8 | b.
void pxAt(Painter& painter, int x, int y, int& r, int& g, int& b) {
  const uint32_t* row = reinterpret_cast<const uint32_t*>(
      painter.pixels() + (size_t)y * painter.stride());
  uint32_t v = row[x];
  r = (int)((v >> 16) & 0xff);
  g = (int)((v >> 8) & 0xff);
  b = (int)(v & 0xff);
}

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

const float kNaN = std::numeric_limits<float>::quiet_NaN();
constexpr uint32_t kRed = 0xff0000ff;
constexpr uint32_t kGreen = 0x00ff00ff;
constexpr uint32_t kBlue = 0x0000ffff;
constexpr uint32_t kWhite = 0xffffffff;

void testResolveAndSample() {
  // Unspecified positions distribute evenly, ends anchor 0/1.
  auto stops = resolveGradientStops(
      {{kRed, kNaN}, {kGreen, kNaN}, {kBlue, kNaN}});
  check(stops.size() == 3 && stops[0].position == 0 &&
            near((int)(stops[1].position * 100), 50, 1) &&
            stops[2].position == 1,
        "resolve: unspecified stops distribute 0 / 0.5 / 1");
  // Monotonic clamp makes hard stops.
  auto hard = resolveGradientStops(
      {{kRed, 0.8f}, {kBlue, 0.2f}});
  check(hard[1].position == hard[0].position,
        "resolve: positions clamp non-decreasing (hard stop)");
  // More than the shader array resamples to exactly the cap.
  std::vector<DrawOp::GradientStop> many;
  for (int i = 0; i < 20; i++)
    many.push_back({kRed, kNaN});
  check(resolveGradientStops(many).size() == DrawOp::kMaxGradientStops,
        "resolve: >8 stops resample to kMaxGradientStops");
  // Sampling: endpoints, midpoint, hard-stop side, alpha fade hue.
  auto rb = resolveGradientStops({{kRed, kNaN}, {kBlue, kNaN}});
  check(sampleGradient(rb, 0) == kRed && sampleGradient(rb, 1) == kBlue,
        "sample: endpoints are the stop colours");
  uint32_t mid = sampleGradient(rb, 0.5f);
  check(near((int)((mid >> 24) & 0xff), 128, 1) &&
            near((int)((mid >> 8) & 0xff), 128, 1),
        "sample: red->blue midpoint is purple, not solid red");
  auto fade = resolveGradientStops(
      {{kRed, kNaN}, {0x0000ff00, kNaN}}); // to transparent blue
  uint32_t fadeMid = sampleGradient(fade, 0.5f);
  check(((fadeMid >> 24) & 0xff) == 255 && ((fadeMid >> 8) & 0xff) == 0 &&
            (fadeMid & 0xff) == 128,
        "sample: fade to transparent keeps hue (premultiplied)");
}

void testVertical() {
  Painter painter(100, 100);
  painter.beginFrame(kWhite);
  painter.paint({gradientRect(0, 0, 100, 100, 180,
                               {{kRed, kNaN}, {kBlue, kNaN}})});
  int r, g, b;
  pxAt(painter, 50, 2, r, g, b);
  check(r > 240 && b < 15, "vertical: top is red");
  pxAt(painter, 50, 50, r, g, b);
  check(near(r, 128, 3) && g < 3 && near(b, 128, 3),
        "vertical: middle is purple (gradient, not solid)");
  pxAt(painter, 50, 97, r, g, b);
  check(b > 240 && r < 15, "vertical: bottom is blue");
  pxAt(painter, 2, 50, r, g, b);
  int r2, g2, b2;
  pxAt(painter, 97, 50, r2, g2, b2);
  check(r == r2 && b == b2, "vertical: constant across x");
}

void testHorizontalAndDiagonal() {
  Painter painter(100, 100);
  painter.beginFrame(kWhite);
  painter.paint({gradientRect(0, 0, 100, 100, 90,
                               {{kRed, kNaN}, {kBlue, kNaN}})});
  int r, g, b;
  pxAt(painter, 2, 50, r, g, b);
  check(r > 240 && b < 15, "horizontal (90deg): left is red");
  pxAt(painter, 97, 50, r, g, b);
  check(b > 240 && r < 15, "horizontal (90deg): right is blue");

  Painter diag(100, 100);
  diag.beginFrame(kWhite);
  diag.paint({gradientRect(0, 0, 100, 100, 135,
                            {{kRed, kNaN}, {kBlue, kNaN}})});
  pxAt(diag, 3, 3, r, g, b);
  check(r > 230 && b < 25, "diagonal (135deg): top-left is red");
  pxAt(diag, 96, 96, r, g, b);
  check(b > 230 && r < 25, "diagonal (135deg): bottom-right is blue");
  pxAt(diag, 96, 3, r, g, b);
  check(near(r, 128, 6) && near(b, 128, 6),
        "diagonal (135deg): top-right is midpoint purple");
}

void testLocationsAndRadius() {
  Painter painter(100, 100);
  painter.beginFrame(kWhite);
  // Red 0%, green 25%, blue 100%: the quarter row is green.
  painter.paint({gradientRect(0, 0, 100, 100, 180,
                               {{kRed, 0}, {kGreen, 0.25f}, {kBlue, 1}})});
  int r, g, b;
  pxAt(painter, 50, 25, r, g, b);
  check(g > 240 && r < 15 && b < 15, "locations: 25% row is green");
  pxAt(painter, 50, 62, r, g, b);
  check(near(g, 128, 4) && near(b, 128, 4),
        "locations: green->blue midpoint at 62.5%");

  // Rounded corners mask the gradient like a solid rect.
  Painter rounded(100, 100);
  rounded.beginFrame(kWhite);
  rounded.paint({gradientRect(0, 0, 100, 100, 180,
                               {{kRed, kNaN}, {kBlue, kNaN}}, 24)});
  pxAt(rounded, 1, 1, r, g, b);
  check(r == 255 && g == 255 && b == 255,
        "radius: corner outside the arc stays background");
  pxAt(rounded, 50, 50, r, g, b);
  check(near(r, 128, 3) && near(b, 128, 3),
        "radius: centre still paints the gradient");
}

void testAlphaFadeOverBackground() {
  Painter painter(100, 100);
  painter.beginFrame(kWhite);
  painter.paint({gradientRect(0, 0, 100, 100, 180,
                               {{kRed, kNaN}, {0x0000ff00, kNaN}})});
  int r, g, b;
  pxAt(painter, 50, 97, r, g, b);
  // t = 0.975 still carries 2.5% alpha: near-white, faintly pink.
  check(r == 255 && g == b && g > 240,
        "alpha fade: transparent end shows the background");
  pxAt(painter, 50, 50, r, g, b);
  // Half-alpha red over white, gamma-blended: hue stays red, the
  // green/blue channels lift together (no blue contamination).
  check(r == 255 && g == b && g > 150 && g < 230,
        "alpha fade: midpoint is pale red, not purple-grey");
}

void testTransparentBlackScrim() {
  // The Tokrah event-card scrim: transparent -> rgba(0,0,0,0.84)
  // over a light background. The Fabric mount used to delete the
  // transparent stop (SharedColor bool vs UndefinedColor == 0),
  // painting the whole card solid 84% black; the painter must
  // ramp from background at the top to dark at the bottom.
  Painter painter(100, 100);
  painter.beginFrame(kWhite);
  painter.paint({gradientRect(0, 0, 100, 100, 180,
                               {{0x00000000, 0}, {0x000000d6, 1}})});
  int r, g, b;
  pxAt(painter, 50, 2, r, g, b);
  check(r > 245 && g > 245 && b > 245,
        "scrim: top is background (transparent stop kept)");
  int top = r;
  pxAt(painter, 50, 50, r, g, b);
  check(r == g && g == b && r > 160 && r < 230,
        "scrim: midpoint is mid-grey, not solid");
  int mid = r;
  pxAt(painter, 50, 97, r, g, b);
  check(r == g && g == b && r > 70 && r < 150,
        "scrim: bottom is dark (84% black over white)");
  check(top > mid && mid > r, "scrim: monotonic ramp, not solid");
}

void testSolidRegression() {
  Painter painter(40, 40);
  painter.beginFrame(kWhite);
  DrawOp op;
  op.kind = DrawOp::Kind::Rect;
  op.x = 0;
  op.y = 0;
  op.w = 40;
  op.h = 40;
  op.color = kRed;
  painter.paint({op});
  int r, g, b;
  pxAt(painter, 20, 20, r, g, b);
  check(r == 255 && g == 0 && b == 0, "solid rect still paints solid");
}

void testRadial() {
  Painter painter(100, 100);
  painter.beginFrame(kWhite);
  DrawOp op = gradientRect(0, 0, 100, 100, 180,
                           {{kRed, kNaN}, {kBlue, kNaN}});
  op.gradientRadial = true;
  op.gradientCx = 0.5f;
  op.gradientCy = 0.5f;
  op.gradientRx = 0.5f;
  op.gradientRy = 0.5f;
  painter.paint({op});
  int r, g, b;
  pxAt(painter, 50, 50, r, g, b);
  check(r > 240 && b < 20, "radial: centre is the first stop");
  pxAt(painter, 98, 50, r, g, b);
  check(b > 240 && r < 20, "radial: rim is the last stop");
  pxAt(painter, 75, 50, r, g, b);
  check(near(r, 128, 6) && near(b, 128, 6),
        "radial: half-radius is the midpoint");
  // Off-centre ellipse: centre at 25% x, radii 25% x / 50% y.
  Painter p2(100, 100);
  p2.beginFrame(kWhite);
  DrawOp op2 = op;
  op2.gradientCx = 0.25f;
  op2.gradientRx = 0.25f;
  p2.paint({op2});
  pxAt(p2, 25, 50, r, g, b);
  check(r > 240 && b < 20, "radial: off-centre ellipse centre is red");
  pxAt(p2, 25, 98, r, g, b);
  check(b > 240 && r < 20, "radial: ellipse y-rim is blue");
}

void testImageFitGeometry() {
  // cover with position: 200x100 into 100x100, posX 0 crops right.
  auto cover = resolveImageFit(0, 0, 100, 100, 200, 100, 1, 0, 0.5f);
  check(cover.srcX == 0 && cover.srcW == 100 && cover.dstW == 100,
        "fit cover posX=0 keeps left crop");
  auto coverR = resolveImageFit(0, 0, 100, 100, 200, 100, 1, 1, 0.5f);
  check(coverR.srcX == 100, "fit cover posX=1 keeps right crop");
  // contain letterbox at bottom.
  auto contain = resolveImageFit(0, 0, 100, 100, 200, 100, 2, 0.5f, 1);
  check(contain.dstW == 100 && contain.dstH == 50 && contain.dstY == 50,
        "fit contain posY=1 letterboxes to bottom");
  // center natural size, scale-down never upscales.
  auto center = resolveImageFit(0, 0, 100, 100, 40, 20, 3, 0.5f, 0.5f);
  check(center.dstX == 30 && center.dstY == 40 && center.dstW == 40,
        "fit center paints natural size centred");
  auto sd = resolveImageFit(0, 0, 100, 100, 40, 20, 4, 0.5f, 0.5f);
  check(sd.dstW == 40 && sd.dstH == 20,
        "fit scale-down does not upscale");
  auto stretch = resolveImageFit(0, 0, 100, 100, 40, 20, 0, 0.5f, 0.5f);
  check(stretch.dstW == 100 && stretch.srcW == 40,
        "fit stretch is the legacy full-box mapping");
}

} // namespace

int main() {
  testResolveAndSample();
  testVertical();
  testHorizontalAndDiagonal();
  testLocationsAndRadius();
  testAlphaFadeOverBackground();
  testTransparentBlackScrim();
  testSolidRegression();
  testRadial();
  testImageFitGeometry();
  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
