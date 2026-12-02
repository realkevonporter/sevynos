// SevynOS v2 B1b — minimal EventBeat (see the header).
#include "sevyn-event-beat.h"

namespace sevyn::fabric {

SevynEventBeat::SevynEventBeat(
    std::shared_ptr<facebook::react::EventBeat::OwnerBox> ownerBox,
    facebook::react::RuntimeScheduler& runtimeScheduler)
    : facebook::react::EventBeat(std::move(ownerBox), runtimeScheduler) {}

void SevynEventBeat::induceBeat() const {
  induce();
}

} // namespace sevyn::fabric
