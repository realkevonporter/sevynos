// SevynOS v2 B1e — the present-driven frame clock (see the header).
#include "sevyn-frame-clock.h"

#include <chrono>

#include "common.h"

namespace sevyn::fabric {

namespace {
// Steady-clock milliseconds, same epoch as the host's nowMs()
// (CLOCK_MONOTONIC) and as AnimationTimestamp values.
double steadyNowMs() {
  return std::chrono::duration<double, std::milli>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}
} // namespace

void SevynFrameClock::resume() {
  if (!scheduler_.resumed()) {
    scheduler_.resume();
    logLine("SEVYN_FRAME_CLOCK resumed");
  }
}

void SevynFrameClock::pause() {
  if (scheduler_.resumed()) {
    scheduler_.pause();
    logLine(
        "SEVYN_FRAME_CLOCK paused delivered=%llu coalesced=%llu",
        (unsigned long long)scheduler_.deliveredCount(),
        (unsigned long long)scheduler_.coalescedCount());
  }
}

facebook::react::AnimationTimestamp SevynFrameClock::now() const {
  if (scheduler_.frameCount() == 0) {
    // No frame presented yet: the live clock, so a backend that asks
    // before the first present still gets a sane timestamp (Meta's
    // default now() is exactly this).
    return std::chrono::steady_clock::now().time_since_epoch();
  }
  return facebook::react::AnimationTimestamp{scheduler_.lastPresentMs()};
}

void SevynFrameClock::onFramePresented(
    facebook::react::AnimationTimestamp timestamp) {
  bool first = scheduler_.frameCount() == 0;
  // RECORD only, coalesced to the latest (see the header): forwarding
  // to the backend here would fire the next frame's commit
  // synchronously inside the outer present, and queueing every
  // present FIFO is what made post-scroll animations crawl on stale
  // timestamps.
  scheduler_.onPresent(timestamp.count());
  if (first) {
    // Once per process: proves in the log that the present path ticks
    // the clock (the m9 headless log is what the check asserts on).
    logLine("SEVYN_FRAME_CLOCK first frame ts=%.3f", timestamp.count());
  }
}

void SevynFrameClock::drainPendingFrames() {
  auto timestampMs = scheduler_.drain(steadyNowMs());
  if (timestampMs.has_value())
    onAnimationFrame(facebook::react::AnimationTimestamp{*timestampMs});
}

int SevynFrameClock::frameTimeoutMs() const {
  return scheduler_.timeoutMs(steadyNowMs());
}

} // namespace sevyn::fabric
