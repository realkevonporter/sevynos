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

#include <react/renderer/core/EventBeat.h>

namespace sevyn::fabric {

class SevynEventBeat final : public facebook::react::EventBeat {
 public:
  SevynEventBeat(
      std::shared_ptr<facebook::react::EventBeat::OwnerBox> ownerBox,
      facebook::react::RuntimeScheduler& runtimeScheduler);
  ~SevynEventBeat() override = default;

  SevynEventBeat(const SevynEventBeat&) = delete;
  SevynEventBeat& operator=(const SevynEventBeat&) = delete;

  // Induce one beat (flush any queued Fabric events). Called by the
  // host's main loop each tick. Safe to call when no beat was
  // requested (induce() is then a no-op).
  void induceBeat() const;
};

} // namespace sevyn::fabric
