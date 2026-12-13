// SevynOS v2 — tap/touch input translation (wl_touch -> pointer).
//
// Genesis routes touch to the leaf surface (touch down raises +
// click-to-focuses the touched window, then Smithay delivers
// wl_touch down/motion/up/frame), but the host never subscribed to
// wl_touch, so a tap on a touchscreen did nothing in apps. This is
// the client half: the Wayland layer subscribes when the seat
// advertises WL_SEAT_CAPABILITY_TOUCH and feeds every touch event
// through this translator, which re-emits it on the host's existing
// pointer path (Wayland::PointerHandler -> RnHost::dispatchPointer
// -> the reconciler's handlePointer, or Fabric's dispatchPointer).
// A tap therefore presses everywhere a click presses — buttons,
// tiles, dock, menus, Files/Settings rows, shell chrome, the OSK —
// with no JS-side touch handling to keep in sync.
//
// Translation, for the one primary touch point (multi-touch
// gestures are out of scope for tap support v1):
//   down   -> "enter" at the touch point, then "button" pressed
//             (left, 0x110). The enter carries the position to the
//             renderer's move listeners the way a pointer enter
//             does; the press itself is immediate, so press
//             feedback and the reconciler's onPress-on-down land on
//             finger-down, exactly like a click.
//   motion -> "motion", but only once the touch has moved past
//             the tap-vs-drag threshold (below). Sub-threshold
//             motion is finger jitter: delivering it would turn
//             taps into drags and scrolls. Past the threshold the
//             gesture IS a drag/scroll and every motion is
//             delivered, so the existing pointer-drag behaviour
//             (file/text drag, marquee, Fabric drag-scroll) runs
//             unchanged under a finger.
//   up     -> "button" released. wl_touch.up carries no
//             coordinates, so the release lands at the down point
//             for a tap (jitter cannot push the release off a
//             small target and cancel the press) and at the last
//             motion point for a drag (the drop lands where the
//             finger lifted). No "leave" follows: the renderer's
//             pointer-up listeners must fire exactly once, and a
//             leave after the release would fire them again.
//   cancel -> "leave" at the last known point. The compositor
//             took the gesture away; that is the pointer path's
//             grab-broken signal (drag-select ends, a file drag
//             hands off to the compositor) and it must not commit
//             as a release on whatever sits under the finger.
//
// Tap vs drag mirrors the pointer-drag rule: DRAG_THRESHOLD_PX in
// v2/rn/renderer/drag.ts (and TEXT_DRAG_THRESHOLD_PX in
// sevyn-renderer.js) — a press stays a click while both axes are
// within 4px of the press point, and becomes a drag the moment
// either axis crosses it. Same value, same per-axis shape here.
//
// A second finger down while the primary is active is ignored
// entirely (no second press, no steal); its motion/up are ignored
// too, and it does not become primary when the first finger lifts
// — the next tap starts from a fresh down. A down with the
// primary's own id (a compositor re-send) is likewise ignored.
//
// No Wayland, no Hermes: a plain value type, unit-tested by
// test-touch-input.cc. The Wayland wiring (the seat-capability
// subscription, motion coalescing at the touch frame, the
// top-edge reveal) is proven by the host-compile job; the tap
// itself is on-device only — nested mode never delivers touch
// events, so no CI check can prove a real tap.
#pragma once

#include <cmath>
#include <cstdint>

namespace sevyn {

class TouchTranslator {
 public:
  // Mirrors DRAG_THRESHOLD_PX (v2/rn/renderer/drag.ts): within
  // this many px on BOTH axes the gesture is still a tap.
  static constexpr double kDragThresholdPx = 4;
  // Linux BTN_LEFT — the button code a pointer press carries, so
  // every isLeftButton check downstream sees a tap as a click.
  static constexpr uint32_t kLeftButton = 0x110;

  // One translated pointer event, in Wayland::PointerHandler
  // terms: type is "enter" | "leave" | "motion" | "button".
  struct Event {
    const char* type;
    double x;
    double y;
    uint32_t button;
    bool pressed;
  };

  bool active() const { return active_; }
  bool dragging() const { return active_ && dragging_; }

  // A touch point appeared. Only the first concurrent point is
  // the primary; later points are ignored until it ends.
  template <typename Emit>
  void down(int32_t id, double x, double y, Emit&& emit) {
    if (active_)
      return;
    active_ = true;
    dragging_ = false;
    id_ = id;
    downX_ = lastX_ = x;
    downY_ = lastY_ = y;
    emit(Event{"enter", x, y, 0, false});
    emit(Event{"button", x, y, kLeftButton, true});
  }

  // The primary point moved. Sub-threshold motion is suppressed
  // (tap jitter); the motion that crosses the threshold — and
  // every motion after it — is delivered as a drag/scroll.
  template <typename Emit>
  void motion(int32_t id, double x, double y, Emit&& emit) {
    if (!active_ || id != id_)
      return;
    lastX_ = x;
    lastY_ = y;
    if (!dragging_) {
      if (std::abs(x - downX_) <= kDragThresholdPx &&
          std::abs(y - downY_) <= kDragThresholdPx)
        return;
      dragging_ = true;
    }
    emit(Event{"motion", x, y, 0, false});
  }

  // The primary point lifted: release the button. A tap releases
  // at its down point; a drag releases where the finger lifted
  // (the last motion point — wl_touch.up has no coordinates).
  template <typename Emit>
  void up(int32_t id, Emit&& emit) {
    if (!active_ || id != id_)
      return;
    const double x = dragging_ ? lastX_ : downX_;
    const double y = dragging_ ? lastY_ : downY_;
    active_ = false;
    dragging_ = false;
    emit(Event{"button", x, y, kLeftButton, false});
  }

  // The compositor cancelled the touch sequence (all points).
  // Ends the gesture as a leave, never as a release — see above.
  // A cancel with nothing active emits nothing.
  template <typename Emit>
  void cancel(Emit&& emit) {
    if (!active_)
      return;
    active_ = false;
    dragging_ = false;
    emit(Event{"leave", lastX_, lastY_, 0, false});
  }

 private:
  bool active_ = false;
  bool dragging_ = false;
  int32_t id_ = 0;
  double downX_ = 0, downY_ = 0;
  double lastX_ = 0, lastY_ = 0;
};

} // namespace sevyn
