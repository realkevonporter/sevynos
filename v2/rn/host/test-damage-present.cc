// SevynOS v2 — damage-limited present test (dock-drag choppiness,
// 2026-12-14).
//
// Drives the header-only damage math (genesis-presenter.h) with no
// GL, no Wayland compositor and no Hermes:
//   1. dirty-rect union/clipping/expansion primitives;
//   2. a moved op damages old+new bounds, expanded — and only that;
//   3. an identical frame is empty damage (present may skip);
//   4. live-frame ops damage their bounds even when unchanged;
//   5. full-damage fallback triggers: no previous frame, forced,
//      background change, clip change, invalid op, area threshold;
//   6. partial-present replay selection: ops intersecting the
//      damage (plus clip ops) replay, distant ops do not.
//
// The GL replay/scissor/blit wiring itself is proven by the
// host-compile job and the GF65/Mac device proof, not here — the
// same split as test-resize-coalescer.cc.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        $(pkg-config --cflags freetype2)
//        -o /tmp/test-damage-present v2/rn/host/test-damage-present.cc
//        && /tmp/test-damage-present
#include <cmath>
#include <cstdio>
#include <string>
#include <vector>

#include "genesis-presenter.h"

using namespace sevyn;

namespace {

int failures = 0;

void check(bool ok, const std::string& name,
           const std::string& detail = "") {
  if (ok) {
    printf("ok - %s%s\n", name.c_str(),
           detail.empty() ? "" : (" (" + detail + ")").c_str());
  } else {
    printf("FAIL - %s%s\n", name.c_str(),
           detail.empty() ? "" : (" (" + detail + ")").c_str());
    failures++;
  }
}

DrawOp rect(float x, float y, float w, float h, uint32_t color) {
  DrawOp op;
  op.kind = DrawOp::Kind::Rect;
  op.x = x;
  op.y = y;
  op.w = w;
  op.h = h;
  op.color = color;
  return op;
}

constexpr int kW = 1920, kH = 1080;
constexpr uint32_t kBg = 0x0b0b0fff;

damage::Result diff(const std::vector<DrawOp>& prev,
                    const std::vector<DrawOp>& next,
                    uint32_t prevBg = kBg, uint32_t bg = kBg,
                    bool hasPrev = true, bool force = false) {
  return damage::compute(prev, hasPrev, prevBg, next, bg, kW, kH, force);
}

} // namespace

int main() {
  using damage::Rect;

  // 1. Primitives: union, clipping, expansion, intersection.
  {
    Rect u = damage::unionRect(Rect{10, 10, 20, 20}, Rect{25, 5, 20, 20});
    check(u == Rect{10, 5, 35, 25}, "union of overlapping rects");
    check(damage::unionRect(Rect{}, Rect{1, 2, 3, 4}) == Rect{1, 2, 3, 4},
          "union with empty is identity");
    check(damage::clipRect(Rect{-10, -5, 100, 50}, kW, kH) ==
              Rect{0, 0, 90, 45},
          "clip to surface (top-left)");
    check(damage::clipRect(Rect{kW - 10, kH - 10, 100, 100}, kW, kH) ==
              Rect{kW - 10, kH - 10, 10, 10},
          "clip to surface (bottom-right)");
    check(damage::clipRect(Rect{-100, 0, 50, 50}, kW, kH).empty(),
          "fully offscreen clips to empty");
    check(damage::expandRect(Rect{100, 100, 50, 50}, 16) ==
              Rect{84, 84, 82, 82},
          "expansion pads every side");
    check(damage::intersects(Rect{0, 0, 10, 10}, Rect{9, 9, 10, 10}),
          "intersects: overlap");
    check(!damage::intersects(Rect{0, 0, 10, 10}, Rect{10, 0, 10, 10}),
          "intersects: touching edges do not overlap");
  }

  // 2. A moved dock tile damages old+new bounds, expanded, only.
  {
    std::vector<DrawOp> prev = {rect(0, 0, kW, kH, 0x111111ff),
                                rect(900, 980, 56, 56, 0xff0000ff),
                                rect(100, 40, 200, 30, 0x00ff00ff)};
    std::vector<DrawOp> next = prev;
    next[1].x = 940; // dragged 40px right
    damage::Result d = diff(prev, next);
    int pad = damage::kEffectPadPx;
    Rect want{900 - pad, 980 - pad, (940 + 56 + pad) - (900 - pad),
              56 + 2 * pad};
    check(!d.full && d.rect == want, "moved op: old+new expanded union",
          "got " + std::to_string(d.rect.x) + "," +
              std::to_string(d.rect.y) + " " +
              std::to_string(d.rect.w) + "x" +
              std::to_string(d.rect.h));
    check(d.changedOps == 1, "moved op: one changed op");
    check(d.rect.area() * 20 < (long long)kW * kH,
          "moved op: damage is a small share of the surface");
  }

  // 3. Identical frame: empty damage, present may skip. A nodeId
  // re-tag alone paints identically and is also empty.
  {
    std::vector<DrawOp> ops = {rect(0, 0, kW, kH, 0x111111ff),
                               rect(900, 980, 56, 56, 0xff0000ff)};
    damage::Result d = diff(ops, ops);
    check(d.empty() && !d.full && d.changedOps == 0,
          "identical frame: empty damage");
    std::vector<DrawOp> retagged = ops;
    retagged[1].nodeId = 42;
    check(diff(ops, retagged).empty(),
          "nodeId-only change: empty damage");
  }

  // 4. Live-frame op: unchanged op, new content — its bounds (only)
  // are damaged every present.
  {
    DrawOp live;
    live.kind = DrawOp::Kind::LiveVideoImage;
    live.x = 400;
    live.y = 200;
    live.w = 640;
    live.h = 360;
    live.asset = "/sevyn-video-1";
    std::vector<DrawOp> ops = {rect(0, 0, kW, kH, 0x111111ff), live};
    damage::Result d = diff(ops, ops);
    int pad = damage::kEffectPadPx;
    check(!d.full &&
              d.rect == Rect{400 - pad, 200 - pad, 640 + 2 * pad,
                             360 + 2 * pad},
          "live op: bounds damaged when unchanged");
  }

  // 5. Full-damage fallback triggers.
  {
    std::vector<DrawOp> ops = {rect(0, 0, kW, kH, 0x111111ff)};
    damage::Result d = diff(ops, ops, kBg, kBg, /*hasPrev=*/false);
    check(d.full && d.reason == damage::FullReason::NoPrevious &&
              d.rect == Rect{0, 0, kW, kH},
          "fallback: no previous frame is full");
    d = diff(ops, ops, kBg, kBg, true, /*force=*/true);
    check(d.full && d.reason == damage::FullReason::Forced,
          "fallback: forced is full");
    d = diff(ops, ops, kBg, 0xffffffff);
    check(d.full && d.reason == damage::FullReason::Background,
          "fallback: background change is full");
    // Clip change: a moved ScrollView clip.
    DrawOp clip;
    clip.kind = DrawOp::Kind::PushClip;
    clip.x = 100;
    clip.y = 100;
    clip.w = 400;
    clip.h = 300;
    DrawOp pop;
    pop.kind = DrawOp::Kind::PopClip;
    std::vector<DrawOp> prev = {clip, rect(100, 100, 50, 50, 1), pop};
    std::vector<DrawOp> next = prev;
    next[0].y = 120;
    d = diff(prev, next);
    check(d.full && d.reason == damage::FullReason::ClipChange,
          "fallback: clip change is full");
    // Invalid op: NaN position / negative size.
    next = prev;
    next[1].x = std::nan("");
    d = diff(prev, next);
    check(d.full && d.reason == damage::FullReason::InvalidOp,
          "fallback: NaN op is full");
    next = prev;
    next[1].w = -5;
    d = diff(prev, next);
    check(d.full && d.reason == damage::FullReason::InvalidOp,
          "fallback: negative-size op is full");
    // Area threshold: a wallpaper-sized change.
    std::vector<DrawOp> wallPrev = {rect(0, 0, kW, kH, 0x111111ff)};
    std::vector<DrawOp> wallNext = {rect(0, 0, kW, kH, 0x222222ff)};
    d = diff(wallPrev, wallNext);
    check(d.full && d.reason == damage::FullReason::AreaThreshold,
          "fallback: wallpaper-sized damage is full");
    // Insertion shifting the list: index diff sees many changes;
    // if they cover most of the surface it must fall back, and in
    // no case may it miss the inserted op's bounds.
    std::vector<DrawOp> many;
    for (int i = 0; i < 10; i++)
      many.push_back(rect(0, i * 100, kW, 90, 0x111111ff));
    std::vector<DrawOp> shifted = many;
    shifted.insert(shifted.begin(), rect(0, 0, kW, 90, 0x333333ff));
    d = diff(many, shifted);
    check(d.full, "fallback: list-shift damage past threshold is full");
  }

  // 6. Partial-present replay selection.
  {
    Rect dirty{884, 964, 128, 88}; // the moved tile's damage above
    check(damage::opIntersectsDamage(rect(900, 980, 56, 56, 1), dirty),
          "replay: op inside damage replays");
    check(!damage::opIntersectsDamage(rect(100, 40, 200, 30, 1), dirty),
          "replay: distant op does not replay");
    // An op whose box misses the damage but whose expanded fringe
    // reaches it still replays (AA/glow spill repaint).
    check(damage::opIntersectsDamage(
              rect(dirty.x1() + 4, 980, 56, 56, 1), dirty),
          "replay: fringe-reaching op replays");
    DrawOp clip;
    clip.kind = DrawOp::Kind::PushClip;
    clip.x = 0;
    clip.y = 0;
    clip.w = 100;
    clip.h = 100;
    check(damage::opIntersectsDamage(clip, dirty),
          "replay: clip ops always replay (stack reconstruction)");
    DrawOp pop;
    pop.kind = DrawOp::Kind::PopClip;
    check(damage::opIntersectsDamage(pop, dirty),
          "replay: pop-clip always replays");
    // The fullscreen background rect intersects any damage and
    // replays under the damage scissor — that is what repaints
    // the tile's old position away.
    check(damage::opIntersectsDamage(rect(0, 0, kW, kH, 1), dirty),
          "replay: background replays into damage");
  }

  // 7. Text bounds cover wrapped lines past the box height.
  {
    DrawOp text;
    text.kind = DrawOp::Kind::Text;
    text.x = 100;
    text.y = 100;
    text.w = 200;
    text.h = 16;
    text.text = "one\ntwo\nthree";
    text.fontSize = 13;
    text.lineHeight = 16;
    Rect b = damage::opBounds(text, 0);
    check(b.h >= 48, "text bounds: wrapped height covered",
          "h=" + std::to_string(b.h));
  }

  // 8. Removed / added ops damage their bounds.
  {
    std::vector<DrawOp> prev = {rect(0, 0, kW, kH, 0x111111ff),
                                rect(500, 400, 100, 80, 0xff0000ff)};
    std::vector<DrawOp> next = {rect(0, 0, kW, kH, 0x111111ff)};
    damage::Result d = diff(prev, next);
    int pad = damage::kEffectPadPx;
    check(!d.full &&
              d.rect == Rect{500 - pad, 400 - pad, 100 + 2 * pad,
                             80 + 2 * pad},
          "removed op: old bounds damaged");
    d = diff(next, prev);
    check(!d.full &&
              d.rect == Rect{500 - pad, 400 - pad, 100 + 2 * pad,
                             80 + 2 * pad},
          "added op: new bounds damaged");
  }

  if (failures) {
    printf("\n%d damage-present checks FAILED\n", failures);
    return 1;
  }
  printf("\nall damage-present checks passed\n");
  return 0;
}
