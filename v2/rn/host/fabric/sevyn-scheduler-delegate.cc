// SevynOS v2 B1b/B1c — SchedulerDelegate implementation (see the header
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

SevynSchedulerDelegate::SevynSchedulerDelegate(
    std::shared_ptr<SevynTextLayoutManager> textLayoutManager,
    std::shared_ptr<SevynTextInputSessions> textInputSessions)
    : mount_(std::make_unique<SevynMount>(
          std::move(textLayoutManager), std::move(textInputSessions))) {}

void SevynSchedulerDelegate::setPresentCallback(PresentCallback callback) {
  present_ = std::move(callback);
}

void SevynSchedulerDelegate::setCommandHandler(
    std::function<void(
        facebook::react::Tag, const std::string&, const folly::dynamic&)>
        handler) {
  commandHandler_ = std::move(handler);
}

void SevynSchedulerDelegate::represent() {
  if (!present_)
    return;
  uint32_t bg = 0x0b0b0fff;
  auto ops = mount_->buildOps(bg);
  if (ops.empty())
    return; // teardown guard, same as the commit path below
  present_(ops, bg);
  logLine("FABRIC mount represent ops=%zu", ops.size());
}

void SevynSchedulerDelegate::schedulerDidFinishTransaction(
    const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) {
  // Observation only — never pull here (see the header). The surface
  // id is the only stable fact at this point; the mutations are logged
  // by schedulerShouldRenderTransactions when the transaction is pulled.
  logLine("%s surface=%d txn-finished", kMarker, mountingCoordinator->getSurfaceId());
}

void SevynSchedulerDelegate::schedulerShouldRenderTransactions(
    const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) {
  // The single pull point (see the header). B1b logged the mutations
  // and discarded them; B1c applies them to the retained mounted-view
  // tree and presents the resulting DrawOp list through the host's
  // present callback — the same pull, the same transaction, never
  // double-pulled or eaten.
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
  // B1c: mount-apply + present. The mount marker below (not just the
  // per-mutation lines above) is what the m9 Fabric check asserts: it
  // is emitted only by this mount path, after the present — a green
  // check that can't distinguish Fabric from the reconciler proves
  // nothing (the #237 vacuous-pass lesson).
  mount_->apply(mutations);
  if (present_) {
    uint32_t bg = 0x0b0b0fff;
    auto ops = mount_->buildOps(bg);
    if (ops.empty()) {
      // The teardown: the unmount transaction empties the tree (the
      // root is deleted), so there is nothing to present — and
      // presenting it would log an empty ops line that overwrites the
      // real state. The host reads the LAST ops line, so the
      // teardown's empty line made the tap check read 0 texts even
      // though the mount (and the tap) had presented real ops. Skip
      // the present; the surface is being destroyed, so the screen
      // needs no re-present. The reconciler never presents a
      // teardown either, which is why its tap checks read the real
      // state.
      logLine("FABRIC mount teardown surface %d (no present)",
              transaction->getSurfaceId());
      return;
    }
    present_(ops, bg);
    logLine("FABRIC mount committed surface %d ops=%zu", transaction->getSurfaceId(),
            ops.size());
  } else {
    logLine("FABRIC mount applied surface %d (no present callback)",
            transaction->getSurfaceId());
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
  // native view before its props arrive). The mount keeps plain C++
  // structs, not native views, so there is nothing to pre-allocate.
  // No-op.
}

void SevynSchedulerDelegate::schedulerDidDispatchCommand(
    const facebook::react::ShadowView& shadowView,
    const std::string& commandName,
    const folly::dynamic& args) {
  // W6 (TextInput commands): a JS dispatchCommand (focus / blur /
  // setTextAndSelection) reaches the mounting layer here. The
  // delegate owns no input state — it forwards to the runtime's
  // command handler, which owns the editing sessions + the shadow
  // tree. Anything without a handler (or for a component the
  // runtime does not handle) is dropped, never queued.
  if (commandHandler_)
    commandHandler_(shadowView.tag, commandName, args);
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
  // thread (setNativeProps fast path). The mount applies props only
  // through pulled transactions. No-op.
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
