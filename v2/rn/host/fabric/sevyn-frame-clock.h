// SevynOS v2 B1e — the present-driven frame clock.
//
// Meta's frame-clock interface is AnimationChoreographer
// (vendored RN 0.88.1,
// ReactCommon/react/renderer/animationbackend/AnimationChoreographer.h):
// the platform resumes it when an animation registers a frame callback
// and pauses it when the last one unregisters; each vsync the platform
// calls onAnimationFrame(timestamp) and the backend computes the next
// animation values from that timestamp. SevynOS has no vsync callback
// of its own — the compositor frame IS the present — so the clock is
// driven from the host's present path: FabricRuntime::onFramePresented
// (called at the end of RnHost::doPresent, once per presented frame)
// forwards the present timestamp here, and this forwards it to the
// backend only while resumed.
//
// The Scheduler takes the clock through SchedulerToolbox::
// animationChoreographer (sevyn-fabric.cc). It is only USED when
// ReactNativeFeatureFlags::useSharedAnimatedBackend() is true (false
// by default in RN 0.88.1) — W5 flips that flag and wires the backend.
//
// This is NOT the EventBeat (sevyn-event-beat.h). The beat is event
// dispatch and stays on the host main loop's 16ms induction: an event
// must flow even when nothing presents — a tap that produces no commit
// would never reach JS if the beat only fired on present (no present
// without a commit, no commit without JS handling the event). The
// clock is the animation cadence; the beat is event dispatch; they
// are different concerns, driven from different paths.
//
// W5 — B1e's open point, RESOLVED (the commit path does NOT tolerate
// a commit fired synchronously from inside the present call): the
// backend's layout path commits with mountSynchronously=true, so the
// Scheduler calls the delegate synchronously, the delegate pulls,
// mounts, and presents — and onFramePresented is the LAST thing in
// doPresent. A synchronous tick from here would start the next
// frame's commit+present inside the outer present, recursing one
// nested present per frame at burst speed (each nested present
// captures a fresh nowMs() microseconds apart) instead of frame
// cadence. So onFramePresented RECORDS only, and
// FabricRuntime::drainAnimationFrames(), called from the host main
// loop next to induceBeat(), delivers one frame per tick — outside
// any present, on the main-loop tick.
//
// Header-lag fix (2026-12-28): the record is a COALESCED latest
// timestamp, not a FIFO queue. The queue version delivered the
// OLDEST queued present per tick; presents outnumber ticks during a
// scroll (every commit presents), so the backlog grew unboundedly
// and a native-driver animation starting after a scroll was fed
// timestamps seconds stale — Tokrah's 180ms feed-header timing
// crawled. FrameScheduler (sevyn-frame-scheduler.h, unit-tested)
// keeps only the newest present, drops presents recorded while
// paused, clears on resume/pause, seeds fresh when nothing is
// pending, and paces the host loop to the next 60Hz deadline
// (frameTimeoutMs) instead of a flat 16ms poll stacked on the tick's
// own work + vsync-blocking swap.
//
// Threading: everything runs on the host's single JS/main thread (the
// RuntimeExecutor is immediate-invoke; the main loop and the present
// path are the same thread), so no lock is needed — matching the
// rest of the fabric layer, which carries no locking either.
#pragma once

#include <cstdint>

#include <react/renderer/animationbackend/AnimationChoreographer.h>

#include "sevyn-frame-scheduler.h"

namespace sevyn::fabric {

class SevynFrameClock final : public facebook::react::AnimationChoreographer {
 public:
  SevynFrameClock() = default;
  ~SevynFrameClock() override = default;

  SevynFrameClock(const SevynFrameClock&) = delete;
  SevynFrameClock& operator=(const SevynFrameClock&) = delete;

  // AnimationChoreographer: start/stop the clock. The backend calls
  // resume() when its first frame callback registers and pause() when
  // the last one unregisters — the clock only forwards frames while
  // something is animating, exactly like Android's Choreographer
  // (which posts a frame callback only while animations are active).
  // Both clear any pending present: a frame recorded before this
  // animation existed must never be delivered to it.
  void resume() override;
  void pause() override;

  // AnimationChoreographer: the timestamp of the last presented frame
  // (steady-clock milliseconds, same epoch as the host's nowMs()).
  // Before the first present, the live clock — so a backend that asks
  // before any frame still gets a sane timestamp.
  facebook::react::AnimationTimestamp now() const override;

  // One presented frame. Called by FabricRuntime::onFramePresented on
  // the presenting thread, once per doPresent, with the present
  // timestamp. RECORDS only (coalesced to the latest — see the
  // header) — it does NOT forward to the backend here. Presents
  // while paused update now()/frameCount but are not queued.
  void onFramePresented(facebook::react::AnimationTimestamp timestamp);

  // Deliver one animation frame to the attached backend, outside any
  // present. Called by FabricRuntime::drainAnimationFrames from the
  // host main loop (one call per tick). Delivers the latest recorded
  // present timestamp, or a fresh seed when none is pending and the
  // clock is resumed (cold-start). No-op when paused.
  void drainPendingFrames();

  // Host-loop poll/sleep budget in ms while an animation runs (time
  // to the next 60Hz frame deadline, 0 = due now); -1 when paused,
  // so the caller keeps its idle cadence.
  int frameTimeoutMs() const;

  // Frames presented since construction (== presents for a fabric app;
  // the reconciler never touches this clock). For the host log / checks.
  uint64_t frameCount() const {
    return scheduler_.frameCount();
  }

 private:
  FrameScheduler scheduler_;
};

} // namespace sevyn::fabric
