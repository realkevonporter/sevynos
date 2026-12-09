// SevynOS v2 B1e — the present-driven frame clock (see the header).
#include "sevyn-frame-clock.h"

#include <chrono>

#include "common.h"

namespace sevyn::fabric {

void SevynFrameClock::resume() {
  if (!resumed_) {
    resumed_ = true;
    logLine("SEVYN_FRAME_CLOCK resumed");
  }
}

void SevynFrameClock::pause() {
  if (resumed_) {
    resumed_ = false;
    logLine("SEVYN_FRAME_CLOCK paused");
  }
}

facebook::react::AnimationTimestamp SevynFrameClock::now() const {
  if (frameCount_ == 0) {
    // No frame presented yet: the live clock, so a backend that asks
    // before the first present still gets a sane timestamp (Meta's
    // default now() is exactly this).
    return std::chrono::steady_clock::now().time_since_epoch();
  }
  return lastTimestamp_;
}

void SevynFrameClock::onFramePresented(
    facebook::react::AnimationTimestamp timestamp) {
  lastTimestamp_ = timestamp;
  frameCount_++;
  if (frameCount_ == 1) {
    // Once per process: proves in the log that the present path ticks
    // the clock (the m9 headless log is what the check asserts on).
    logLine("SEVYN_FRAME_CLOCK first frame ts=%.3f", timestamp.count());
  }
  // W5: RECORD only. Forwarding to the backend here would fire the
  // next frame's commit synchronously inside the outer present (the
  // backend's layout path commits with mountSynchronously=true, so
  // the Scheduler calls the delegate synchronously, the delegate
  // pulls, mounts, and presents — and this tick is the last thing in
  // doPresent). That recurses one nested present per frame at burst
  // speed instead of frame cadence. The drain below delivers the
  // recorded frames outside any present.
  pendingFrames_.push_back(timestamp);
}

void SevynFrameClock::drainPendingFrames() {
  if (!pendingFrames_.empty()) {
    auto timestamp = pendingFrames_.front();
    pendingFrames_.pop_front();
    if (resumed_) {
      onAnimationFrame(timestamp);
    }
    return;
  }
  if (!resumed_) {
    return;
  }
  // Cold-start seed: the choreographer is resumed (an animation
  // registered a frame callback) but no present has been recorded
  // since the last drain — a static app whose animation just started.
  // Deliver one frame with a FRESH timestamp (not now(), which would
  // return the last present's timestamp once frames exist): the seed
  // kicks the backend, whose commit presents, which records a frame
  // for the next drain — steady state from here on. The duration
  // converts (steady_clock ticks → milliseconds) through the
  // AnimationTimestamp constructor — never pass live.count(), which
  // is the raw nanosecond count and would read as milliseconds.
  auto live = std::chrono::steady_clock::now().time_since_epoch();
  onAnimationFrame(facebook::react::AnimationTimestamp{live});
}

} // namespace sevyn::fabric
