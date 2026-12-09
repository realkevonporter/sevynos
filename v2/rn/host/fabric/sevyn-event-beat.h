// SevynOS v2 B1b — minimal EventBeat.
//
// Fabric's event pipeline is beat-driven: the EventQueue requests a
// beat when an event is queued, and the platform induces the beat when
// the frame ticks. B1b's beat is the simplest possible one: the host's
// main loop induces a beat every tick (16ms), on the same thread as
// the JS runtime, so the beat callback runs synchronously through the
// RuntimeScheduler's executeNowOnTheSameThread path. No frame clock
// (that is B1e's job — a real Choreographer-driven beat); B1b only
// needs the beat to exist so the Scheduler's event pipeline is
// complete and events (B1c) can flow.
#pragma once

#include <atomic>
#include <memory>

#include <react/renderer/core/EventBeat.h>

namespace sevyn::fabric {

class SevynEventBeat final : public facebook::react::EventBeat {
 public:
  SevynEventBeat(
      std::shared_ptr<facebook::react::EventBeat::OwnerBox> ownerBox,
      facebook::react::RuntimeScheduler& runtimeScheduler,
      std::shared_ptr<std::atomic<int>> executorSyncDepth);
  ~SevynEventBeat() override = default;

  SevynEventBeat(const SevynEventBeat&) = delete;
  SevynEventBeat& operator=(const SevynEventBeat&) = delete;

  // Induce one beat (flush any queued Fabric events). Called by the
  // host's main loop each tick. Safe to call when no beat was
  // requested (induce() is then a no-op).
  void induceBeat() const;

  // A consumer asked for a synchronous beat (EventQueue does this
  // for discrete events). Record it so induceBeat() can raise the
  // executor's sync guard while inducing the beat — the guard makes
  // the executor run inline, which executeNowOnTheSameThread needs
  // (it blocks until the executor invokes its capture block).
  void requestSynchronous() const override;

 private:
  // True once requestSynchronous() has been called and the beat has
  // not been induced yet. Cleared by induceBeat().
  mutable bool synchronousRequested_ = false;
  // Shared with the RuntimeExecutor (see sevyn-fabric.cc): raised
  // while a synchronous beat is being induced.
  std::shared_ptr<std::atomic<int>> executorSyncDepth_;
};

} // namespace sevyn::fabric
