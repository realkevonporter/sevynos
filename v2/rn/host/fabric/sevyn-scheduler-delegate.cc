// SevynOS v2 B1b/B1c — SchedulerDelegate implementation (see the header
// for the pull discipline: only schedulerShouldRenderTransactions pulls).
#include "sevyn-scheduler-delegate.h"

#include <cstdio>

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
    std::shared_ptr<SevynTextInputSessions> textInputSessions,
    std::shared_ptr<SevynMapSessions> mapSessions,
    std::shared_ptr<SevynWebSessions> webSessions)
    : mount_(std::make_unique<SevynMount>(
          std::move(textLayoutManager), std::move(textInputSessions),
          std::move(mapSessions), std::move(webSessions))) {}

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

bool SevynSchedulerDelegate::scrollAt(float x, float y, float dx, float dy) {
  if (!mount_ || !mount_->scrollAt(x, y, dx, dy))
    return false;
  represent();
  return true;
}

void SevynSchedulerDelegate::tickScrollEvents() {
  if (mount_)
    mount_->tickScrollEvents();
}

facebook::react::Tag SevynSchedulerDelegate::hitTest(float x, float y) const {
  if (!mount_)
    return 0;
  return mount_->hitTest(x, y);
}

bool SevynSchedulerDelegate::frameRectFor(
    facebook::react::Tag tag, float* x, float* y, float* width,
    float* height) const {
  if (!mount_)
    return false;
  return mount_->frameRectFor(tag, x, y, width, height);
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
    facebook::react::Tag tag,
    const folly::dynamic& props) {
  // W5: the native Animated backend's sync-update path. The backend
  // packs non-layout animated props (packAnimatedProps) and the
  // UIManager forwards them here via the Scheduler — the shadow tree
  // never sees them, so they land as per-tag overrides in the mount
  // and the mount re-presents immediately. Expressible in the current
  // DrawOp vocabulary: backgroundColor (packed int32 ARGB) and
  // borderRadius (packed double; per-corner keys fall back to the
  // top-left corner, the only radius the mount's rect op carries).
  // NOT expressible: opacity and transform — DrawOp has no opacity or
  // transform field, so those props are dropped here (a painter +
  // DrawOp follow-up) and the log line names them so a dropped prop
  // is visible, not silent.
  if (!mount_ || !present_)
    return;
  SevynMount::AnimatedOverride override;
  bool haveOverride = false;
  bool dropped = false;
  if (props.isObject()) {
    for (const auto& entry : props.items()) {
      const std::string key = entry.first.asString();
      const folly::dynamic& value = entry.second;
      if (key == "backgroundColor" && value.isInt()) {
        // Meta's Color is int32 ARGB (hostPlatformColorFromRGBA);
        // the mount stores DrawOp colours as 0xRRGGBBAA.
        uint32_t argb = static_cast<uint32_t>(value.asInt());
        uint32_t a = (argb >> 24) & 0xff;
        uint32_t r = (argb >> 16) & 0xff;
        uint32_t g = (argb >> 8) & 0xff;
        uint32_t b = argb & 0xff;
        override.hasBackgroundColor = true;
        override.backgroundColor = (r << 24) | (g << 16) | (b << 8) | a;
        haveOverride = true;
      } else if (
          (key == "borderRadius" || key == "borderTopLeftRadius") &&
          value.isNumber()) {
        // borderRadius wins when both are packed (it is the `all`
        // value); a lone corner key is the fallback.
        if (key == "borderRadius" || !override.hasBorderRadius) {
          override.hasBorderRadius = true;
          override.borderRadius = (float)value.asDouble();
          haveOverride = true;
        }
      } else if (key == "opacity" || key == "transform") {
        dropped = true;
      }
    }
  }
  if (!haveOverride)
    return;
  mount_->setAnimatedOverride(tag, override);
  uint32_t bg = 0x0b0b0fff;
  auto ops = mount_->buildOps(bg);
  if (ops.empty())
    return;
  present_(ops, bg);
  char colorBuf[16] = "";
  if (override.hasBackgroundColor) {
    snprintf(
        colorBuf, sizeof(colorBuf), "#%02x%02x%02x",
        (override.backgroundColor >> 24) & 0xff,
        (override.backgroundColor >> 16) & 0xff,
        (override.backgroundColor >> 8) & 0xff);
  }
  logLine(
      "SEVYN_FABRIC_SYNC_UPDATE tag=%d color=%s radius=%.1f%s", (int)tag,
      override.hasBackgroundColor ? colorBuf : "-",
      override.hasBorderRadius ? (double)override.borderRadius : -1.0,
      dropped ? " dropped=opacity/transform" : "");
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
