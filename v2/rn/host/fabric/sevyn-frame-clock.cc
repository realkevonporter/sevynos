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
  if (resumed_) {
    // Forwards to the attached backend (a no-op while W5 has wired
    // none — the base holds it as a weak_ptr). Runs synchronously on
    // the presenting thread, after the mount is applied and the frame
    // is handed to the surface. A backend commit from here starts a
    // fresh transaction — W5 must confirm its commit path tolerates
    // firing from inside the present call (the outer mount has
    // applied, but schedulerShouldRenderTransactions has not yet
    // returned).
    onAnimationFrame(timestamp);
  }
}

} // namespace sevyn::fabric
