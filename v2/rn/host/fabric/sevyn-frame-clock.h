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
// cadence. So onFramePresented RECORDS only — it appends the
// timestamp to a pending queue. FabricRuntime::drainAnimationFrames(),
// called from the host main loop next to induceBeat(), pops ONE
// queued timestamp per tick and delivers it via onAnimationFrame —
// outside any present, on the main-loop tick. When the queue is empty
// and the choreographer is resumed, the drain delivers ONE seed frame
// with a fresh timestamp, which covers the cold-start stall (an
// animation started while the app is static records no present to
// drain). The clock's external behaviour — one backend frame per
// present, timestamps from presents — is preserved; only the delivery
// point moves.
//
// Threading: everything runs on the host's single JS/main thread (the
// RuntimeExecutor is immediate-invoke; the main loop and the present
// path are the same thread), so the resumed flag, the frame count and
// the last timestamp need no lock — matching the rest of the fabric
// layer, which carries no locking either.
#pragma once

#include <cstdint>
#include <deque>

#include <react/renderer/animationbackend/AnimationChoreographer.h>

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
  void resume() override;
  void pause() override;

  // AnimationChoreographer: the timestamp of the last presented frame
  // (steady-clock milliseconds, same epoch as the host's nowMs()).
  // Before the first present, the live clock — so a backend that asks
  // before any frame still gets a sane timestamp.
  facebook::react::AnimationTimestamp now() const override;

  // One presented frame. Called by FabricRuntime::onFramePresented on
  // the presenting thread, once per doPresent, with the present
  // timestamp. RECORDS the frame only (appends to the pending queue)
  // — it does NOT forward to the backend here (see the header: a
  // synchronous forward would recurse the commit path inside the
  // outer present). A no-op beyond the record when paused or when no
  // backend is attached.
  void onFramePresented(facebook::react::AnimationTimestamp timestamp);

  // Deliver one pending frame to the attached backend, outside any
  // present. Called by FabricRuntime::drainAnimationFrames from the
  // host main loop (one call per 16ms tick). Pops the oldest queued
  // timestamp and forwards it via onAnimationFrame; when the queue is
  // empty and the clock is resumed, delivers one seed frame with a
  // fresh timestamp (cold-start: an animation started while the app
  // is static records no present to drain). No-op when paused with
  // an empty queue, or when no backend is attached.
  void drainPendingFrames();

  // Frames presented since construction (== presents for a fabric app;
  // the reconciler never touches this clock). For the host log / checks.
  uint64_t frameCount() const {
    return frameCount_;
  }

 private:
  bool resumed_ = false;
  uint64_t frameCount_ = 0;
  // Last presented timestamp; the zero duration = no frame yet.
  facebook::react::AnimationTimestamp lastTimestamp_{};
  // Presented timestamps not yet delivered to the backend. Bounded in
  // practice: one present per commit, one drain per main-loop tick.
  std::deque<facebook::react::AnimationTimestamp> pendingFrames_;
};

} // namespace sevyn::fabric
