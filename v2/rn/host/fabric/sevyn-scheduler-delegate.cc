// SevynOS v2 B1b — SchedulerDelegate implementation (see the header
// for the pull discipline: only schedulerShouldRenderTransactions pulls).
#include "sevyn-scheduler-delegate.h"

#include <react/renderer/mounting/MountingCoordinator.h>
#include <react/renderer/mounting/MountingTransaction.h>
#include <react/renderer/mounting/ShadowViewMutation.h>

#include "common.h"

namespace sevyn::fabric {

namespace {

// The Fabric-only log marker (DESIGN.md §8 open question, chosen by
// the build). The m9 Fabric check (B1c) asserts this marker — it is
// the proof the mount went through Fabric, not just that pixels
// appeared (the m9 false-green lesson: a green check only proves what
// it asserts, so the marker must be Fabric-only).
constexpr const char* kMarker = "SEVYN_FABRIC_MOUNT";

const char* mutationTypeName(facebook::react::ShadowViewMutation::Type type) {
  using Type = facebook::react::ShadowViewMutation::Type;
  switch (type) {
    case Type::Create:
      return "Create";
    case Type::Delete:
      return "Delete";
    case Type::Insert:
      return "Insert";
    case Type::Remove:
      return "Remove";
    case Type::Update:
      return "Update";
  }
  return "?";
}

// The view a mutation is about: the new child for Create/Insert/
// Update, the old child for Delete/Remove.
const facebook::react::ShadowView& mutationView(
    const facebook::react::ShadowViewMutation& mutation) {
  using Type = facebook::react::ShadowViewMutation::Type;
  if (mutation.type == Type::Delete || mutation.type == Type::Remove)
    return mutation.oldChildShadowView;
  return mutation.newChildShadowView;
}

} // namespace

void SevynSchedulerDelegate::schedulerDidFinishTransaction(
    const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) {
  // Observation only — never pull here (see the header). The surface
  // id is the only stable fact at this point; the mutations are logged
  // by schedulerShouldRenderTransactions when the transaction is pulled.
  logLine("%s surface=%d txn-finished", kMarker, mountingCoordinator->getSurfaceId());
}

void SevynSchedulerDelegate::schedulerShouldRenderTransactions(
    const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) {
  // The single pull point (see the header). B1b logs the mutations and
  // discards them — there is no mounted tree and no present yet. B1c
  // adds the mount-apply step here (same pull, same transaction).
  auto transaction = mountingCoordinator->pullTransaction();
  if (!transaction.has_value()) {
    logLine("%s surface=%d txn-empty", kMarker, mountingCoordinator->getSurfaceId());
    return;
  }
  const auto& mutations = transaction->getMutations();
  logLine("%s surface=%d txn=%lld mutations=%zu", kMarker, transaction->getSurfaceId(),
          (long long)transaction->getNumber(), mutations.size());
  for (const auto& mutation : mutations) {
    const auto& view = mutationView(mutation);
    const auto& frame = view.layoutMetrics.frame;
    logLine("%s %s %s tag=%d parent=%d frame=%.0f,%.0f %.0fx%.0f", kMarker,
            mutationTypeName(mutation.type), view.componentName, view.tag,
            mutation.parentTag, (double)frame.origin.x, (double)frame.origin.y,
            (double)frame.size.width, (double)frame.size.height);
  }
}

void SevynSchedulerDelegate::schedulerShouldMergeReactRevision(
    facebook::react::SurfaceId /*surfaceId*/) {
  // W3 (per-component commands / event merge): the reconciler merges
  // revisions on its own path; Fabric's merge hook is not needed until
  // a component needs it. No-op.
}

void SevynSchedulerDelegate::schedulerDidRequestPreliminaryViewAllocation(
    const facebook::react::ShadowNode& /*shadowNode*/) {
  // W3 (per-component): preliminary view allocation (pre-creating a
  // native view before its props arrive). No native views exist in B1b
  // (no present yet), so there is nothing to pre-allocate. No-op.
}

void SevynSchedulerDelegate::schedulerDidDispatchCommand(
    const facebook::react::ShadowView& /*shadowView*/,
    const std::string& /*commandName*/,
    const folly::dynamic& /*args*/) {
  // W3 (per-component commands): a JS dispatchCommand (e.g. TextInput
  // focus, ScrollView scrollTo) reaches the mounting layer here. No
  // mounting layer exists in B1b. No-op.
}

void SevynSchedulerDelegate::schedulerDidSendAccessibilityEvent(
    const facebook::react::ShadowView& /*shadowView*/,
    const std::string& /*eventType*/) {
  // W3 (accessibility): the accessibility tree is a W3 workstream.
  // No-op.
}

void SevynSchedulerDelegate::schedulerDidSetIsJSResponder(
    const facebook::react::ShadowView& /*shadowView*/,
    bool /*isJSResponder*/,
    bool /*blockNativeResponder*/) {
  // W3 (events): the JS responder (the view that owns the gesture)
  // is tracked by the event system in B1c. No-op.
}

void SevynSchedulerDelegate::schedulerShouldSynchronouslyUpdateViewOnUIThread(
    facebook::react::Tag /*tag*/,
    const folly::dynamic& /*props*/) {
  // W3 (per-component): a synchronous native-props update on the UI
  // thread (setNativeProps fast path). No mounting layer in B1b. No-op.
}

void SevynSchedulerDelegate::schedulerDidUpdateShadowTree(
    const std::unordered_map<facebook::react::Tag, folly::dynamic>& /*tagToProps*/) {
  // B1c (mount): the shadow-tree update notification the mounting
  // layer uses to refresh its retained tree. The retained tree itself
  // is built from the pulled transactions in B1c. No-op.
}

void SevynSchedulerDelegate::schedulerDidCaptureViewSnapshot(
    facebook::react::Tag /*tag*/,
    facebook::react::SurfaceId /*surfaceId*/) {
  // Not in scope (view transitions / snapshots). No-op.
}

void SevynSchedulerDelegate::schedulerDidSetViewSnapshot(
    facebook::react::Tag /*sourceTag*/,
    facebook::react::Tag /*targetTag*/,
    facebook::react::SurfaceId /*surfaceId*/) {
  // Not in scope (view transitions / snapshots). No-op.
}

void SevynSchedulerDelegate::schedulerDidClearPendingSnapshots() {
  // Not in scope (view transitions / snapshots). No-op.
}

} // namespace sevyn::fabric
