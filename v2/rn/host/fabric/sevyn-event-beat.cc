// SevynOS v2 B1b — minimal EventBeat (see the header).
#include "sevyn-event-beat.h"

namespace sevyn::fabric {

SevynEventBeat::SevynEventBeat(
    std::shared_ptr<facebook::react::EventBeat::OwnerBox> ownerBox,
    facebook::react::RuntimeScheduler& runtimeScheduler,
    std::shared_ptr<std::atomic<int>> executorSyncDepth)
    : facebook::react::EventBeat(std::move(ownerBox), runtimeScheduler),
      executorSyncDepth_(std::move(executorSyncDepth)) {}

void SevynEventBeat::requestSynchronous() const {
  synchronousRequested_ = true;
  facebook::react::EventBeat::requestSynchronous();
}

void SevynEventBeat::induceBeat() const {
  // A synchronous beat runs through executeNowOnTheSameThread, which
  // blocks until the RuntimeExecutor invokes its capture block — so
  // while inducing one, the executor must run inline, not deferred.
  // Async beats leave the guard down: the deferred executor stays in
  // effect, which is what keeps the reconciler's scheduling ordering
  // correct (see sevyn-fabric.cc).
  const bool synchronous = synchronousRequested_;
  if (synchronous && executorSyncDepth_) {
    ++(*executorSyncDepth_);
  }
  induce();
  if (synchronous) {
    if (executorSyncDepth_) {
      --(*executorSyncDepth_);
    }
    synchronousRequested_ = false;
  }
}

} // namespace sevyn::fabric
