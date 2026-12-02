// SevynOS v2 B1b — SchedulerDelegate implementation.
//
// The platform side of Fabric's commit pipeline. The Scheduler calls
// this delegate once per committed shadow-tree revision, on the JS
// thread. B1b's job is to OBSERVE and LOG the mount mutations (the
// gate: the host logs them headless); applying them to a retained
// mounted-view tree and presenting is B1c's job, and it lands in this
// same class (schedulerShouldRenderTransactions gains the mount-apply
// step there).
//
// Which method pulls the transaction (read before changing): the
// Scheduler calls schedulerDidFinishTransaction FIRST (observation)
// and schedulerShouldRenderTransactions SECOND (the render step), for
// every transaction. MountingCoordinator::pullTransaction COMPUTES the
// transaction from the revision diff — it CONSUMES it. Only ONE of the
// two methods may pull, or the second pull sees nothing. B1b pulls in
// schedulerShouldRenderTransactions (the render step, where B1c's mount
// will happen); schedulerDidFinishTransaction only logs a marker and
// never pulls. Do not add a pull to schedulerDidFinishTransaction.
//
// Signatures are copied verbatim from the vendored SchedulerDelegate.h
// (all 12 pure virtuals; the two real methods return void).
#pragma once

#include <react/renderer/scheduler/SchedulerDelegate.h>

namespace sevyn::fabric {

class SevynSchedulerDelegate final : public facebook::react::SchedulerDelegate {
 public:
  SevynSchedulerDelegate() = default;
  ~SevynSchedulerDelegate() override = default;

  SevynSchedulerDelegate(const SevynSchedulerDelegate&) = delete;
  SevynSchedulerDelegate& operator=(const SevynSchedulerDelegate&) = delete;

  // --- The two real methods (B1b) ---------------------------------------
  void schedulerDidFinishTransaction(
      const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) override;
  void schedulerShouldRenderTransactions(
      const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) override;

  // --- No-ops (each names the workstream that will fill it in) ---------
  void schedulerShouldMergeReactRevision(facebook::react::SurfaceId surfaceId) override;
  void schedulerDidRequestPreliminaryViewAllocation(
      const facebook::react::ShadowNode& shadowNode) override;
  void schedulerDidDispatchCommand(
      const facebook::react::ShadowView& shadowView,
      const std::string& commandName,
      const folly::dynamic& args) override;
  void schedulerDidSendAccessibilityEvent(
      const facebook::react::ShadowView& shadowView,
      const std::string& eventType) override;
  void schedulerDidSetIsJSResponder(
      const facebook::react::ShadowView& shadowView,
      bool isJSResponder,
      bool blockNativeResponder) override;
  void schedulerShouldSynchronouslyUpdateViewOnUIThread(
      facebook::react::Tag tag,
      const folly::dynamic& props) override;
  void schedulerDidUpdateShadowTree(
      const std::unordered_map<facebook::react::Tag, folly::dynamic>& tagToProps) override;
  void schedulerDidCaptureViewSnapshot(
      facebook::react::Tag tag,
      facebook::react::SurfaceId surfaceId) override;
  void schedulerDidSetViewSnapshot(
      facebook::react::Tag sourceTag,
      facebook::react::Tag targetTag,
      facebook::react::SurfaceId surfaceId) override;
  void schedulerDidClearPendingSnapshots() override;
};

} // namespace sevyn::fabric
