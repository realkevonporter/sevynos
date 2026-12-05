// SevynOS v2 B1b/B1c — SchedulerDelegate implementation.
//
// The platform side of Fabric's commit pipeline. The Scheduler calls
// this delegate once per committed shadow-tree revision, on the JS
// thread. B1b's job was to OBSERVE and LOG the mount mutations (the
// gate: the host logs them headless); B1c adds the mount application:
// the delegate owns a SevynMount (the retained mounted-view tree),
// applies each pulled transaction to it, builds the DrawOp list, and
// presents it through the host's present callback (the same present
// path the reconciler's Sevyn.present uses — hits rebuild + headless
// dump/log + Wayland present).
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

#include <functional>
#include <memory>
#include <vector>

#include <react/renderer/scheduler/SchedulerDelegate.h>

#include "common.h"
#include "sevyn-fabric.h"
#include "sevyn-mount.h"
#include "sevyn-text-layout-manager.h"

namespace sevyn::fabric {

class SevynSchedulerDelegate final : public facebook::react::SchedulerDelegate {
 public:
  explicit SevynSchedulerDelegate(
      std::shared_ptr<SevynTextLayoutManager> textLayoutManager);
  ~SevynSchedulerDelegate() override = default;

  SevynSchedulerDelegate(const SevynSchedulerDelegate&) = delete;
  SevynSchedulerDelegate& operator=(const SevynSchedulerDelegate&) = delete;

  // The host sets this after creating the Fabric runtime. The
  // callback runs on the JS thread, synchronously inside
  // schedulerShouldRenderTransactions.
  void setPresentCallback(PresentCallback callback);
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

 private:
  // The retained mounted-view tree (B1c). The TextLayoutManager is
  // shared with the bootstrap (the Paragraph descriptor reads it from
  // the ContextContainer; the mount uses it to measure text lines).
  std::unique_ptr<SevynMount> mount_;
  PresentCallback present_;
};

} // namespace sevyn::fabric
