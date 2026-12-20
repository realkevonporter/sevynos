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
//      damage (plus clip ops) replay, distant ops do not;
//   7. text bounds cover wrapped lines;
//   8. removed/added ops damage their bounds;
//   9. accumulated-damage ring (buffer-age blit plans): age 1
//      blits current damage only, age 2/3 union the previous
//      frames' damage, unknown/age-0/older-than-ring/oversized
//      plans fall back to a fullscreen blit, ring wrap-around
//      and clear (resize/invalidate) behave.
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

  // 9. Accumulated-damage ring: the buffer-age blit plan. This is
  // the Mac trail fix — a back buffer holding frame N-age must
  // be repainted over the union of the last `age` damage rects,
  // and anything the ring cannot prove plans fullscreen.
  {
    Rect surface{0, 0, kW, kH};
    Rect d1{100, 100, 50, 50}; // frame N-2 damage
    Rect d2{300, 100, 50, 50}; // frame N-1 damage
    Rect d3{500, 100, 50, 50}; // frame N (current) damage
    damage::History hist;
    // Empty ring: only age 1 (back buffer = previous frame) may
    // blit partial, and only the current rect.
    damage::BlitPlan plan = hist.plan(d3, 1, kW, kH);
    check(plan.partial && plan.rect == d3,
          "ring: age 1 blits current damage only");
    plan = hist.plan(d3, 2, kW, kH);
    check(!plan.partial && plan.rect == surface,
          "ring: age 2 with empty ring is fullscreen");
    // Unknown age (-1: no extension / query failed) and age 0
    // (contents undefined) never blit partial — swap-with-damage
    // being present changes nothing here; it is not an input.
    plan = hist.plan(d3, -1, kW, kH);
    check(!plan.partial && plan.rect == surface,
          "ring: unknown age is fullscreen");
    plan = hist.plan(d3, 0, kW, kH);
    check(!plan.partial && plan.rect == surface,
          "ring: age 0 is fullscreen");
    // Record two swapped frames, then plan the third.
    hist.record(d1);
    hist.record(d2);
    check(hist.size() == 2, "ring: records swapped frames");
    plan = hist.plan(d3, 1, kW, kH);
    check(plan.partial && plan.rect == d3,
          "ring: age 1 ignores older history");
    plan = hist.plan(d3, 2, kW, kH);
    check(plan.partial &&
              plan.rect == damage::unionRect(d2, d3),
          "ring: age 2 unions current + previous damage");
    plan = hist.plan(d3, 3, kW, kH);
    check(plan.partial &&
              plan.rect ==
                  damage::unionRect(damage::unionRect(d1, d2), d3),
          "ring: age 3 unions current + two previous damages");
    plan = hist.plan(d3, 4, kW, kH);
    check(!plan.partial && plan.rect == surface,
          "ring: age older than recorded history is fullscreen");
    // A recorded full frame poisons any plan that reaches it:
    // the union is the surface, so the blit is fullscreen.
    damage::History afterFull;
    afterFull.record(surface);
    afterFull.record(d2);
    plan = afterFull.plan(d3, 3, kW, kH);
    check(!plan.partial && plan.rect == surface,
          "ring: union reaching a full frame is fullscreen");
    plan = afterFull.plan(d3, 2, kW, kH);
    check(plan.partial && plan.rect == damage::unionRect(d2, d3),
          "ring: plan not reaching the full frame stays partial");
    // Accumulated rect past the area threshold: fullscreen is
    // cheaper and just as correct.
    damage::History big;
    big.record(Rect{0, 0, kW, kH / 2});
    plan = big.plan(Rect{0, kH / 2, kW, kH / 2}, 2, kW, kH);
    check(!plan.partial && plan.rect == surface,
          "ring: accumulated area past threshold is fullscreen");
    // Ring wrap-around: capacity is bounded, the oldest rects
    // fall out, and ages needing them go fullscreen while ages
    // the ring still covers keep planning exact unions.
    damage::History ring;
    for (int i = 0; i < damage::kDamageHistoryCapacity + 2; i++)
      ring.record(Rect{i * 10, 0, 10, 10});
    check(ring.size() == damage::kDamageHistoryCapacity,
          "ring: size caps at capacity");
    Rect cur{1000, 500, 20, 20};
    int newestX = (damage::kDamageHistoryCapacity + 1) * 10;
    plan = ring.plan(cur, 2, kW, kH);
    check(plan.partial &&
              plan.rect ==
                  damage::unionRect(Rect{newestX, 0, 10, 10}, cur),
          "ring: wrap keeps the newest rect for age 2");
    plan = ring.plan(cur, damage::kDamageHistoryCapacity + 1, kW, kH);
    check(plan.partial, "ring: max covered age stays partial");
    plan = ring.plan(cur, damage::kDamageHistoryCapacity + 2, kW, kH);
    check(!plan.partial && plan.rect == surface,
          "ring: age beyond capacity is fullscreen");
    // Clear (resize / remap / invalidate): history from another
    // size or swapchain must not seed a plan.
    ring.clear();
    check(ring.size() == 0, "ring: clear empties the history");
    plan = ring.plan(cur, 2, kW, kH);
    check(!plan.partial && plan.rect == surface,
          "ring: after clear, age 2 is fullscreen again");
    // Degenerate inputs never plan partial.
    plan = hist.plan(Rect{}, 1, kW, kH);
    check(!plan.partial, "ring: empty current damage is not partial");
    plan = hist.plan(d3, 1, 0, 0);
    check(!plan.partial, "ring: zero surface is not partial");
  }

  // 10. BackdropBlur readback: damage touching a blur op grows to
  // the blur rect expanded by kernel reach, so partial replay
  // never samples retained foreground pixels (dock-hover ghost
  // band). A blur the damage does not touch does not grow it.
  {
    DrawOp blur;
    blur.kind = DrawOp::Kind::BackdropBlur;
    blur.x = 465;
    blur.y = 980;
    blur.w = 990;
    blur.h = 88;
    blur.blurRadius = 21.2f;
    std::vector<DrawOp> prev = {rect(0, 0, kW, kH, 0x111111ff), blur,
                                rect(900, 990, 56, 56, 0xff0000ff)};
    std::vector<DrawOp> next = prev;
    next[2].w = 68; // one dock face magnifies
    damage::Result d = diff(prev, next);
    int reach = (int)std::ceil(3.0f * 21.2f) + 2;
    // Clipped to the surface at the bottom edge.
    Rect want{465 - reach, 980 - reach, 990 + 2 * reach,
              kH - (980 - reach)};
    check(!d.full && d.rect == want,
          "blur: damage grows to blur rect + kernel reach",
          "got " + std::to_string(d.rect.x) + "," +
              std::to_string(d.rect.y) + " " +
              std::to_string(d.rect.w) + "x" +
              std::to_string(d.rect.h));
    // Damage far from the blur: no growth.
    next = prev;
    next[0].color = 0x111111ff;
    std::vector<DrawOp> prev2 = prev;
    prev2.push_back(rect(100, 40, 50, 50, 0x00ff00ff));
    std::vector<DrawOp> next2 = prev2;
    next2[3].x = 120;
    d = diff(prev2, next2);
    int pad = damage::kEffectPadPx;
    check(!d.full &&
              d.rect == Rect{100 - pad, 40 - pad, 70 + 2 * pad,
                             50 + 2 * pad},
          "blur: untouched blur does not grow damage");
  }

  if (failures) {
    printf("\n%d damage-present checks FAILED\n", failures);
    return 1;
  }
  printf("\nall damage-present checks passed\n");
  return 0;
}
