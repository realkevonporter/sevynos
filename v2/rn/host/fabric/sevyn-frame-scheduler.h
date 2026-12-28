// SevynOS — animation frame scheduling math (header-only, unit-tested
// by v2/rn/host/test-frame-scheduler.cc; SevynFrameClock wraps this
// with Meta's AnimationChoreographer interface).
//
// The bug this fixes (Tokrah feed header lag, GF65 2026-12-28): the
// clock used to queue EVERY present's timestamp FIFO and deliver ONE
// oldest timestamp per main-loop tick. Presents are not vsyncs —
// every commit presents (scroll, list recycling, post updates), so
// during a feed scroll presents outnumber ticks and the queue grows
// without bound. When the header's 180ms native-driver timing then
// started, the backend was fed timestamps seconds in the past:
// progress clamped at the start value while the backlog drained one
// tick at a time, and each animation frame's own present re-fed the
// queue, so the backlog barely shrank. Simulated at 3 presents/tick
// for a 2s scroll, the 180ms header animation took ~4.2s of wall
// time. That is the lag Kevon saw.
//
// The fix is coalescing, the same discipline the Wayland layer
// already applies to pointer motion and axis events: an animation
// frame only ever needs the LATEST present timestamp. Presents
// recorded while no animation is running are dropped outright (they
// are stale by definition when an animation later starts), a burst
// of presents between ticks collapses to the newest one, and
// resume()/pause() clear anything pending so a new animation's first
// frame is a fresh seed, never a leftover. Delivered timestamps
// therefore lag real time by at most one tick, however busy the app
// was before the animation started.
//
// Pacing: timeoutMs() is the host loop's poll/sleep budget while an
// animation runs — time until the next 60Hz frame deadline, not a
// flat 16ms stacked on top of whatever the tick already spent
// (dispatch wait + work + vsync-blocking swap used to add up to a
// ~32ms period, halving the animation rate). It never goes negative
// and never exceeds one frame, so the loop neither busy-spins nor
// sleeps past a deadline.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>

namespace sevyn::fabric {

class FrameScheduler {
 public:
  // One 60Hz frame. The compositor's real refresh is not known to
  // the host; 60Hz is the cadence RN's Animated timing is authored
  // against, and the present path (vsync-blocking swap on the GPU
  // path) still bounds the true rate on faster panels.
  static constexpr double kFrameIntervalMs = 1000.0 / 60.0;

  void resume() {
    resumed_ = true;
    // Anything recorded before this animation existed is stale.
    hasPending_ = false;
    // First frame is due immediately (seed), not one interval out.
    lastDeliveredMs_ = -1e18;
  }

  void pause() {
    resumed_ = false;
    hasPending_ = false;
  }

  bool resumed() const {
    return resumed_;
  }

  // One presented frame at timestampMs (steady-clock ms). Only the
  // latest is kept, and only while an animation is running.
  void onPresent(double timestampMs) {
    lastPresentMs_ = timestampMs;
    frameCount_++;
    if (!resumed_)
      return;
    if (hasPending_)
      coalescedCount_++;
    pendingMs_ = timestampMs;
    hasPending_ = true;
  }

  // Deliver one animation frame for a host tick at nowMs. Returns
  // the timestamp to hand the backend, or nullopt when paused. With
  // a pending present, that (latest) timestamp; without one, a fresh
  // seed at nowMs — the cold-start kick for an animation that
  // started while the app was static, and the steady state whenever
  // presents arrive slower than ticks.
  std::optional<double> drain(double nowMs) {
    if (!resumed_) {
      hasPending_ = false;
      return std::nullopt;
    }
    lastDeliveredMs_ = nowMs;
    deliveredCount_++;
    if (hasPending_) {
      hasPending_ = false;
      return pendingMs_;
    }
    return nowMs;
  }

  // Host-loop poll/sleep budget in ms while animating; -1 when
  // paused (caller keeps its idle cadence). 0 = a frame is due now.
  int timeoutMs(double nowMs) const {
    if (!resumed_)
      return -1;
    double dueIn = lastDeliveredMs_ + kFrameIntervalMs - nowMs;
    if (dueIn <= 0)
      return 0;
    return (int)std::min(16.0, std::ceil(dueIn));
  }

  uint64_t frameCount() const {
    return frameCount_;
  }
  uint64_t coalescedCount() const {
    return coalescedCount_;
  }
  uint64_t deliveredCount() const {
    return deliveredCount_;
  }
  double lastPresentMs() const {
    return lastPresentMs_;
  }
  bool hasPending() const {
    return hasPending_;
  }

 private:
  bool resumed_ = false;
  bool hasPending_ = false;
  double pendingMs_ = 0;
  double lastPresentMs_ = 0;
  double lastDeliveredMs_ = -1e18;
  uint64_t frameCount_ = 0;
  uint64_t coalescedCount_ = 0;
  uint64_t deliveredCount_ = 0;
};

} // namespace sevyn::fabric
