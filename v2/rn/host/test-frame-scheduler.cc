// SevynOS — animation frame scheduler unit test (header-lag fix).
// No Wayland, no Hermes: the coalescing/pacing math behind
// SevynFrameClock, driven with synthetic timestamps.
//
// The regression this locks: the old clock queued every present FIFO
// and delivered one OLDEST timestamp per tick. A 2s feed scroll at
// 3 presents/tick built a 240-frame backlog, and Tokrah's 180ms
// native-driver header timing then took ~4.2s of wall time (progress
// clamped at the start value while stale timestamps drained). These
// checks replay that scenario against FrameScheduler and assert the
// animation completes in ~180ms of ticks, plus the coalescing and
// pacing rules the host loop relies on.
#include <cmath>
#include <cstdio>

#include "fabric/sevyn-frame-scheduler.h"

using sevyn::fabric::FrameScheduler;

static int failures = 0;
#define CHECK(cond, msg)                                       \
  do {                                                         \
    if (!(cond)) {                                             \
      std::printf("FAIL: %s (line %d)\n", msg, __LINE__);      \
      failures++;                                              \
    }                                                          \
  } while (0)

int main() {
  const double kTick = FrameScheduler::kFrameIntervalMs;

  // --- The Tokrah header scenario ---------------------------------
  // 2s scroll, 3 presents per tick, no animation running; then a
  // 180ms timing starts and the user stops scrolling (the animation's
  // own commit presents once per tick).
  {
    FrameScheduler s;
    for (int tick = 0; tick < 120; tick++) {
      double t = tick * kTick;
      for (int k = 0; k < 3; k++)
        s.onPresent(t + k * 2);
      CHECK(!s.drain(t).has_value(), "paused drain delivers nothing");
    }
    CHECK(!s.hasPending(), "presents while paused are not queued");
    double start = 2000.0;
    s.resume();
    int finishTick = -1;
    double firstDelivered = -1;
    for (int tick = 0; tick < 60; tick++) {
      double t = start + tick * kTick;
      auto ts = s.drain(t);
      CHECK(ts.has_value(), "resumed drain delivers a frame");
      if (tick == 0)
        firstDelivered = *ts;
      double progress = std::min(1.0, std::max(0.0, (*ts - start) / 180.0));
      s.onPresent(t + 4); // the animation frame's own present
      if (progress >= 1.0) {
        finishTick = tick;
        break;
      }
    }
    CHECK(firstDelivered == start, "first frame is a fresh seed, not stale");
    // 180ms at 60Hz = 11 ticks; allow the seed tick + one of slack.
    CHECK(finishTick >= 10 && finishTick <= 13,
          "180ms animation finishes in ~11 ticks after a scroll");
    std::printf(
        "header scenario: finishTick=%d wallMs=%.0f (old FIFO: ~251 "
        "ticks / ~4183ms)\n",
        finishTick, finishTick * kTick);
  }

  // --- Burst coalescing while animating ---------------------------
  {
    FrameScheduler s;
    s.resume();
    for (int k = 0; k < 10; k++)
      s.onPresent(1000.0 + k);
    auto ts = s.drain(1016.0);
    CHECK(ts.has_value() && *ts == 1009.0,
          "burst collapses to the latest present");
    CHECK(s.coalescedCount() == 9, "coalesced presents are counted");
    auto seed = s.drain(1032.0);
    CHECK(seed.has_value() && *seed == 1032.0,
          "next drain seeds fresh, never replays the burst");
  }

  // --- Resume/pause clear pending ---------------------------------
  {
    FrameScheduler s;
    s.resume();
    s.onPresent(500.0);
    s.pause();
    CHECK(!s.hasPending(), "pause clears pending");
    s.resume();
    auto ts = s.drain(900.0);
    CHECK(ts.has_value() && *ts == 900.0,
          "resume seeds fresh, leftover present dropped");
  }

  // --- Pacing ------------------------------------------------------
  {
    FrameScheduler s;
    CHECK(s.timeoutMs(0) == -1, "paused: caller keeps idle cadence");
    s.resume();
    CHECK(s.timeoutMs(1000.0) == 0, "first frame due immediately");
    s.drain(1000.0);
    int t0 = s.timeoutMs(1000.0);
    CHECK(t0 >= 16 && t0 <= 17, "just delivered: ~one frame budget");
    int t1 = s.timeoutMs(1010.0);
    CHECK(t1 >= 6 && t1 <= 7, "10ms in: ~6ms to the deadline");
    CHECK(s.timeoutMs(1017.0) == 0, "past deadline: due now, no stack");
    CHECK(s.timeoutMs(5000.0) == 0, "long stall: due now, never negative");
    s.pause();
    CHECK(s.timeoutMs(5000.0) == -1, "paused again: idle cadence");
  }

  // --- Sustained animation with extra presents ---------------------
  // Every tick: animation present + 2 unrelated commits. Delivered
  // timestamps must track real time (lag <= one tick), not drift.
  {
    FrameScheduler s;
    s.resume();
    double maxLag = 0;
    for (int tick = 0; tick < 600; tick++) {
      double t = tick * kTick;
      auto ts = s.drain(t);
      if (ts.has_value())
        maxLag = std::max(maxLag, t - *ts);
      s.onPresent(t + 3);
      s.onPresent(t + 5);
      s.onPresent(t + 7);
    }
    CHECK(maxLag <= kTick, "delivered lag bounded by one tick");
    std::printf("sustained: maxLag=%.1fms delivered=%llu coalesced=%llu\n",
                maxLag, (unsigned long long)s.deliveredCount(),
                (unsigned long long)s.coalescedCount());
  }

  if (failures) {
    std::printf("FAIL: %d frame-scheduler checks failed\n", failures);
    return 1;
  }
  std::printf("PASS: frame scheduler coalesces, seeds fresh, paces\n");
  return 0;
}
