// SevynOS v2 — configure-resize coalescing (window-resize lag fix,
// Option A).
//
// A resize drag sends one xdg_toplevel.configure per pointer motion
// (~125 Hz), and the host used to answer every one inline with a
// full re-layout + a vsync-blocking present, so the dispatch fell
// behind by the configure queue depth and the window trailed the
// pointer for the whole drag. The configure handlers record only
// the latest target size here; the host main-loop tick takes it
// once (Wayland::flushPendingResize) with the freshest size, then
// presents it. Same shape as the motion coalescing in wayland.cc
// (motionPending_ / flushPendingMotion).
//
// No Wayland, no Hermes: a plain value type, unit-tested by
// test-resize-coalescer.cc. The Wayland wiring (which handlers
// record, the size-change gate while a resize is pending, the
// tick drain) is proven by the host-compile job and by the
// genesis/m9 checks' maximize + resize-drag verdicts — the same
// split as test-file-drag.cc.
#pragma once

namespace sevyn {

class ResizeCoalescer {
 public:
  // Record a new target size. The latest wins — intermediate
  // sizes are never applied, so a burst of configures costs one
  // resize at the freshest size.
  void record(int width, int height) {
    width_ = width;
    height_ = height;
    pending_ = true;
  }
  bool pending() const { return pending_; }
  // Take the pending size. False when nothing is pending; the
  // slot is empty after a take, so a burst yields exactly one
  // resize and a one-off configure is never held past the tick
  // that takes it.
  bool take(int& width, int& height) {
    if (!pending_)
      return false;
    pending_ = false;
    width = width_;
    height = height_;
    return true;
  }

 private:
  bool pending_ = false;
  int width_ = 0;
  int height_ = 0;
};

} // namespace sevyn
