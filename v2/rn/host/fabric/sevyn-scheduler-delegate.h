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
  SevynSchedulerDelegate(
      std::shared_ptr<SevynTextLayoutManager> textLayoutManager,
      std::shared_ptr<SevynTextInputSessions> textInputSessions,
      std::shared_ptr<SevynMapSessions> mapSessions,
      std::shared_ptr<SevynWebSessions> webSessions);
  ~SevynSchedulerDelegate() override = default;

  SevynSchedulerDelegate(const SevynSchedulerDelegate&) = delete;
  SevynSchedulerDelegate& operator=(const SevynSchedulerDelegate&) = delete;

  // The host sets this after creating the Fabric runtime. The
  // callback runs on the JS thread, synchronously inside
  // schedulerShouldRenderTransactions.
  void setPresentCallback(PresentCallback callback);

  // The host sets this after creating the Fabric runtime (W6
  // TextInput): a JS dispatchCommand (e.g. TextInput focus / blur /
  // setTextAndSelection) is forwarded here with the target tag, the
  // command name and its args. Runs on the JS thread, inside
  // schedulerDidDispatchCommand (which the Scheduler schedules as a
  // rendering update).
  void setCommandHandler(
      std::function<void(
          facebook::react::Tag, const std::string&, const folly::dynamic&)>
          handler);

  // Re-present the current mounted tree (W6 TextInput): after a
  // host-side text change that produces no commit (a keystroke's
  // onChange round-trips through JS and commits, but
  // setTextAndSelection and the cursor move do not), the mount's ops
  // are rebuilt from the retained tree + sessions and presented
  // again. A no-op until the present callback is set; an empty tree
  // presents nothing (same teardown guard as the commit path).
  void represent();

  // Header-lag fix: sync updates (native Animated) only store their
  // override and mark this pending; the present is batched here, once
  // per animation frame, instead of a full buildOps + present copy
  // per animated node per frame. Called by
  // FabricRuntime::drainAnimationFrames after the backend frame (and
  // every host tick, so a pushAnimationMutations outside a frame
  // still paints within a tick). represent() and the commit path
  // clear the flag — their presents already include the overrides.
  void flushAnimatedPresent();

  // Fix 1 — scroll the ScrollView under (x, y) by (dx, dy) (the
  // mount's scrollAt, the Fabric equivalent of the reconciler's
  // scrollAt) and re-present when an offset changed. Runs on the JS
  // thread, inside a pointer-drag or wheel dispatch. Returns true
  // when an offset changed.
  bool scrollAt(float x, float y, float dx, float dy);

  // Multiline Up/Down/Page caret move over the mount's wrapped
  // lines (code-point offsets; see SevynMount::textInputLineMove).
  std::optional<size_t> textInputLineMove(
      facebook::react::Tag tag, size_t cursorCp, int deltaLines) const;
  std::optional<size_t> textInputOffsetAtPoint(
      facebook::react::Tag tag, float x, float y) const;

  // Programmatic scroll commands (2026-12-21): JS ScrollView
  // scrollTo/scrollToEnd land here via the command handler; the
  // mount clamps + fires onScroll, we re-present when it moved.
  bool scrollToTag(facebook::react::Tag tag, float x, float y, bool animated);
  bool scrollToEndTag(facebook::react::Tag tag, bool animated);

  // Close idle scroll bursts (mount's tickScrollEvents): fires
  // onScrollEndDrag/onMomentumScrollEnd for bursts idle >120ms.
  // Called on the host tick before the event beat flushes.
  void tickScrollEvents();
  // Core controls: switch tap / native-value commands (mount
  // state + emitter), re-presenting when paint changed; spinner
  // cadence tick (ActivityIndicator / refreshing header).
  bool switchTap(facebook::react::Tag tag);
  bool switchDrag(facebook::react::Tag tag, int phase, float x);
  bool setSwitchNativeValue(facebook::react::Tag tag, bool value);
  bool setNativeRefreshing(facebook::react::Tag tag, bool refreshing);
  void tickControls();
  // Track F commands: drawer open/close, debugging-overlay
  // highlights. Re-present when paint changed.
  bool setDrawerOpen(facebook::react::Tag tag, bool open);
  facebook::react::Tag drawerGestureTagAt(float x, float y) const;
  bool drawerDrag(facebook::react::Tag tag, int phase, float x, float y);
  bool setOverlayHighlights(
      facebook::react::Tag tag,
      std::vector<SevynMount::OverlayRect> rects);
  bool clearOverlayHighlights(facebook::react::Tag tag);
  void setSafeAreaInsets(float top, float right, float bottom, float left);
  // Native Modal: advance animations, re-present on change.
  void tickModals();
  bool requestCloseTopModal();

  // Pressables hit-test fix — the mounted view under (x, y) in
  // painted coordinates (the mount's hitTest: host-side scroll
  // offsets subtracted, ScrollView clip honoured), or 0 when
  // nothing is hit. Runs on the JS thread, inside a pointer
  // dispatch.
  facebook::react::Tag hitTest(float x, float y) const;

  // Sevyn Maps S5 — the painted frame rect of one mounted view
  // (the mount's frameRectFor), for the map gesture owner's
  // surface->map-local conversion. False when not mounted.
  bool frameRectFor(
      facebook::react::Tag tag, float* x, float* y, float* width,
      float* height) const;

  // --- The two real methods (B1b) ---------------------------------------
  void schedulerDidFinishTransaction(
      const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) override;
  void schedulerShouldRenderTransactions(
      const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) override;

  // --- No-ops (each names the workstream that will fill it in) ---------
  // (schedulerDidDispatchCommand is real since W6 TextInput — it
  // forwards to the runtime's command handler, set above.)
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
  // The editing sessions are shared with the runtime (W6 TextInput):
  // the mount renders from them and syncs them from props, the
  // runtime mutates them on keys, taps and commands.
  std::unique_ptr<SevynMount> mount_;
  PresentCallback present_;
  bool animatedPresentPending_ = false;
  // The command handler (W6 TextInput, Sevyn Maps S3 setCamera),
  // set by the runtime; empty
  // until then (commands are dropped, not queued).
  std::function<void(
      facebook::react::Tag, const std::string&, const folly::dynamic&)>
      commandHandler_;
};

} // namespace sevyn::fabric
