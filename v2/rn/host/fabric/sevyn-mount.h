// SevynOS v2 B1c — mount application: ShadowViewMutation → DrawOps.
//
// The platform side of Fabric's mount. The SchedulerDelegate pulls one
// transaction per commit and hands its mutation list here; this class
// keeps a retained "mounted view" tree (a plain C++ struct per mounted
// node: tag, parent, props, layout rect, children), applies each
// transaction to it, then walks it in paint order per commit and emits
// the SAME DrawOp list the reconciler produces — through the host's
// present path (GenesisPresenter::present + the painter). Only the
// tree→ops translation is new; the pixels, fonts, images, surface
// commit, and hit-test shape are the existing, proven code.
//
// Design rules (DESIGN.md §1.3), binding on this file:
//   1. Component-agnostic. The mount does NOT special-case components.
//      It reads each mounted view's props + layout and emits ops: a
//      View is a rect (backgroundColor + border radius); a Paragraph
//      is a text run per measured line; an Image is an image rect
//      (bundle-local decode is B1d — B1c emits the rect only, so an
//      Image renders its background, the reconciler's placeholder
//      parity, not pixels). ScrollView / Modal "work" structurally
//      once their descriptors are registered — their BEHAVIOR is W3,
//      not B1c. TextInput is the one exception to the rule: it IS
//      special-cased (W6) — its text comes from the host editing
//      session, not the shadow state, and it renders a caret +
//      selection, which no generic rule covers.
//   2. Present per commit. The delegate applies the transaction and
//      presents immediately, the same cadence as the reconciler.
//   3. Overflow clips: a view whose props clip content to bounds
//      (overflow:"hidden" — BaseViewProps::getClipsContentToBounds)
//      wraps its children in PushClip/PopClip carrying the view's
//      border radius, so a photo inside a rounded card is cut to
//      the card's corners instead of bleeding square over them.
//      The view's own background/image paint outside the clip
//      (they carry the radius themselves). ScrollView clips the
//      same way (plus the scroll shift); a TextInput clips its
//      own content to its frame.
//   4. Text alignment is not honored yet (left only). The hello
//      bundle is left-aligned; alignment is owed with the next
//      component that needs it.
//   5. Per-line font metrics come from the AttributedString fragments,
//      NOT from LineMeasurement: wrapLines() never assigns
//      Line.fontSize (a latent bug, separate PR), so the line's
//      ascender / descender / capHeight are zero — but its text + frame
//      are correct, and those are what the mount uses.
//
// Paragraph text (B1c fix, host-compile CI run 46877451391): the
// text does NOT come from mounted Text/RawText children — those
// nodes never appear in ShadowViewMutations (they are not views;
// the first CI probe presented 3 rects and 0 text ops, and the
// transaction's 11 mutations contain no Text/RawText at all). It
// comes from the Paragraph view's own state: ShadowView carries
// State::Shared, whose dynamic type is the public
// ConcreteState<ParagraphState> — dynamic_cast to it and read
// attributedString + paragraphAttributes (the same state
// ParagraphShadowNode measured with). State::getDataPointer() is
// protected, but the ConcreteState cast is the public read path.
//
// TextInput text (W6): the same state read gives the JS-side text
// (props.text at layout), but the HOST editing session is the source
// of truth once the field has been focused/edited — an uncontrolled
// input's props never change, so its state text is forever the
// defaultValue. The mount renders the session text when a session
// exists for the tag, and syncs the session from props on every
// Create/Update (controlled inputs: props win when their event count
// is at least the session's — the Android updateStateIfNeeded guard).
//
// Frames (same fix): a ShadowView's frame origin is relative to
// its MOUNTED parent (the Insert's parentTag) — Meta's Differentiator
// flattens non-stacking-context views (a plain View with only a
// background does not form one), re-parenting their children to the
// nearest mounted ancestor and accumulating the flattened
// ancestors' origins into the frame. The walk below therefore
// accumulates ancestor offsets to absolute coordinates: the hello
// bundle's counter Paragraph sits at 79,12 relative to its button
// (16,107) — absolute 95,119 — while the hello Paragraph sits at
// 28,28 under the root — absolute 28,28.
#pragma once

#include <chrono>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include <react/renderer/attributedstring/AttributedString.h>
#include <react/renderer/graphics/Point.h>
#include <react/renderer/graphics/Size.h>
#include <react/renderer/imagemanager/ImageResponseObserverCoordinator.h>
#include <react/renderer/mounting/ShadowViewMutation.h>

#include "common.h"
#include "sevyn-controls.h"
#include "sevyn-map-view.h"
#include "sevyn-web-view.h"
#include "sevyn-text-input.h"
#include "sevyn-text-layout-manager.h"

namespace sevyn::fabric {

class SevynMount {
 public:
  SevynMount(
      std::shared_ptr<SevynTextLayoutManager> textLayoutManager,
      std::shared_ptr<SevynTextInputSessions> textInputSessions,
      std::shared_ptr<SevynMapSessions> mapSessions,
      std::shared_ptr<SevynWebSessions> webSessions);
  ~SevynMount() = default;

  SevynMount(const SevynMount&) = delete;
  SevynMount& operator=(const SevynMount&) = delete;

  // Apply one pulled transaction's mutation list to the retained
  // mounted-view tree. Create stores the view, Delete drops it,
  // Insert/Remove maintain the parent's child order, Update replaces
  // the stored view (keeping its children). A TextInput Create/Update
  // also syncs its editing session from the new props (controlled
  // inputs); a Delete drops the session. A MapView Create/Update
  // likewise syncs its map session from the new props + frame
  // (Sevyn Maps S3); a Delete drops it (backend destroyed, SHM
  // unlinked, frame id freed). A SevynWebView Create/Update
  // likewise syncs its web session from the new props + frame
  // (Sevyn Browser); a Delete drops it (connection thread
  // stopped, SHM unlinked, frame id freed).
  void apply(const facebook::react::ShadowViewMutation::List& mutations);

  // W5 + opacity/transform: an animated override for one mounted view — the values the
  // native Animated backend delivers through the sync-update path
  // (schedulerShouldSynchronouslyUpdateViewOnUIThread), which the
  // shadow tree never sees. backgroundColor is the packed int32 ARGB
  // from packAnimatedProps (Meta's Color); borderRadius is the packed
  // double. Either may be absent (only the animated props are
  // overridden). emitNode applies the override on top of the stored
  // props when it emits the background rect — so an animation can
  // also add a backgroundColor to a view that had none in style.
  // Update/Delete in apply() clear the override for that tag (the new
  // props win; the commit hook re-applies animated values on React
  // commits).
  // One packed transform operation (translate/scale/rotate/skew),
  // unresolved: percent translates need the frame size, which only
  // emitNode knows. Angles are radians (the packed form).
  struct AnimatedTransformOp {
    enum class Kind { Translate, Scale, Rotate, Skew, Matrix } kind =
        Kind::Translate;
    float x = 0, y = 0; // translate px / scale factors / skew radians
    bool xPercent = false, yPercent = false;
    float angle = 0; // rotateZ radians
    sevyn::Affine matrix; // Kind::Matrix (already resolved)
  };
  struct AnimatedOverride {
    bool hasBackgroundColor = false;
    uint32_t backgroundColor = 0; // 0xRRGGBBAA (DrawOp colour)
    bool hasBorderRadius = false;
    float borderRadius = 0;
    bool hasOpacity = false;
    float opacity = 1;
    bool hasTransform = false;
    std::vector<AnimatedTransformOp> transformOps;
    // transformOrigin packed alongside (percent of frame or px,
    // per axis); unset = RN default (centre).
    bool hasTransformOrigin = false;
    float originX = 50, originY = 50;
    bool originXPercent = true, originYPercent = true;
  };
  void setAnimatedOverride(
      facebook::react::Tag tag, const AnimatedOverride& override);
  void clearAnimatedOverride(facebook::react::Tag tag);

  // Walk the mounted tree in paint order and emit the DrawOp list.
  // `bg` is set to the present background: the root View's
  // backgroundColor when it names one, else the host default.
  std::vector<sevyn::DrawOp> buildOps(uint32_t& bg) const;

  // Fix 1 — ScrollView in Fabric. Scroll the ScrollView under (x, y)
  // by (dx, dy) — the Fabric equivalent of the reconciler's scrollAt
  // (v2/rn/renderer/sevyn-renderer.js:3577), same semantics: the
  // innermost ScrollView containing the point that can scroll in the
  // requested direction wins; one that cannot move in that direction
  // (at its edge, or the wrong axis) is skipped and the next outer
  // one is tried. (dx, dy) are content-offset deltas: dy > 0 scrolls
  // down, dx > 0 scrolls right (a horizontal ScrollView only).
  // Returns true when an offset changed — the caller re-presents.
  // The offset is clamped to the content (see contentSizeFor); a
  // ScrollView whose content fits its frame never scrolls. Fires the
  // ScrollView's onScroll with the new metrics, like a platform.
  bool scrollAt(float x, float y, float dx, float dy);

  // Multiline keyboard caret move by visual lines (Up/Down/Page):
  // the code-point offset deltaLines from the caret's wrapped line,
  // same column clamped to the target line. Nullopt when the field
  // never painted multiline (caller falls back to no move).
  std::optional<size_t> textInputLineMove(
      facebook::react::Tag tag, size_t cursorCp, int deltaLines) const;

  // Mouse caret/selection: byte offset in the session text nearest
  // surface point (x,y), from the last paint's geometry. Nullopt
  // when the field never painted. Before this a click only focused
  // (caret stayed wherever typing left it) and drag-select did not
  // exist, so there was nothing to copy.
  std::optional<size_t> textInputOffsetAtPoint(
      facebook::react::Tag tag, float x, float y) const;

  // Scroll one ScrollView (by tag) by (dx, dy), clamped to its
  // content. Returns true when the offset changed. The horizontal
  // prop decides the axis: a horizontal ScrollView takes dx only,
  // a vertical one dy only.
  bool scrollByTag(facebook::react::Tag tag, float dx, float dy);

  // Real host scroll anchoring (2026-12-21, Tokrah chat pin):
  // programmatic scroll commands from JS. The vendored ScrollView
  // ref scrollTo/scrollToEnd dispatch native commands
  // (scrollTo [x, y, animated], scrollToEnd [animated]); the host
  // command handler used to route only Map/TextInput commands and
  // silently drop these, so every JS pin (LegendList initial pin,
  // Tokrah's onContentSizeChange scrollToEnd, append-follow,
  // prepend-preserve) was a no-op on Fabric while wheel scrolling
  // worked — chat opened on old messages through #668/#682/#714.
  // scrollToTag clamps to the content, writes scrollOffsets_,
  // fires onScroll with platform metrics (even when unchanged, so
  // JS can confirm the pin landed), and returns true when the
  // offset changed (caller re-presents). `animated` is honoured
  // as an immediate jump: there is no scroll animation engine yet,
  // and landing at the right offset now beats a fake animation.
  bool scrollToTag(facebook::react::Tag tag, float x, float y, bool animated);
  bool scrollToEndTag(facebook::react::Tag tag, bool animated);

  // Pagination events (2026-12-17): a wheel/drag burst fires
  // onScrollBeginDrag on its first delta; when the burst goes idle
  // (>120ms with no delta) the host tick calls this to fire
  // onScrollEndDrag + onMomentumScrollEnd with the final metrics.
  // Without these, handlers that paginate/snap on momentum-end
  // (Reels paging) never run. Called from FabricRuntime::induceBeat
  // on the JS thread, before the beat flushes queued events.
  // True when momentum/refresh-spring paint changed.
  bool tickScrollEvents();

  // Pressables hit-test fix — resolve a screen point to the mounted
  // view under it, in the SAME coordinate space emitNode paints in:
  // walk the retained views_ tree topmost-first (reverse paint
  // order), subtracting each enclosing ScrollView's host-side scroll
  // offset (scrollOffsets_) and honouring its clip frame, plus
  // pointerEvents and hitSlop from props. This is the tap-path twin
  // of collectScrollViewsAtPoint (which already subtracts the offset
  // for drag targeting). It exists because the shadow tree cannot
  // answer this: a gesture scroll never commits contentOffset into
  // the shadow ScrollViewState (see scrollOffsets_ below), so Meta's
  // findNodeAtPoint hit-tests against the UNSCROLLED layout and a
  // tap on a pressable that scrolled into view lands on whatever
  // sits at that screen position unscrolled. Returns the hit tag,
  // or 0 when nothing is hit (the caller falls back to
  // findNodeAtPoint).
  facebook::react::Tag hitTest(float x, float y) const;

  // Sevyn Maps S5 — the painted frame rect of one mounted view in
  // surface coordinates (the same accumulation hitTest/emitNode
  // walk: ancestor origins plus enclosing ScrollViews' host-side
  // offsets). The map gesture owner converts a surface point to
  // map-local pixels with it. False when the tag is not mounted.
  bool frameRectFor(
      facebook::react::Tag tag, float* x, float* y, float* width,
      float* height) const;

  // Native Modal (sevyn-modal.h): advance enter/exit animations;
  // true when a frame changed and the caller should re-present.
  // Fires onShow/onDismiss as animations complete.
  bool tickModals();
  // Escape/back: fire onRequestClose on the topmost presenting
  // modal. True when a modal consumed the key.
  bool requestCloseTopModal();
  bool hasPresentingModal() const;

  // Core controls (sevyn-controls.h). A tap on a Switch: flips
  // the native value and fires onChange {value, target} through
  // the node's emitter (the controlled JS value wins back via
  // the setValue command when JS rejects the change, exactly as
  // on iOS). False when the tag is not a Switch or it is
  // disabled. Runs on the JS thread (pointer dispatch).
  bool switchTap(facebook::react::Tag tag);
  // Drag-to-toggle (Track A): phase 0 begin / 1 move / 2 end /
  // 3 cancel at surface x. The thumb follows the pointer;
  // release settles by midpoint (fast flick wins by direction)
  // and fires onChange once only when the settled value
  // changes; a tap (no drag) toggles. True when paint changed.
  bool switchDrag(facebook::react::Tag tag, int phase, float x);
  // setValue / setNativeValue command: set the native value
  // without firing onChange. True when the tag is a Switch.
  bool setSwitchNativeValue(facebook::react::Tag tag, bool value);
  // setNativeRefreshing command: set the native refreshing flag
  // without firing onRefresh. True when the tag is a
  // RefreshControl.
  bool setNativeRefreshing(facebook::react::Tag tag, bool refreshing);
  // Spinner cadence: true (throttled to ~12fps) while an
  // animating ActivityIndicator or a refreshing RefreshControl
  // is mounted, so the delegate re-presents and the dots advance.
  // Called from the host tick (induceBeat).
  bool tickControls();

  // Track F components (sevyn-controls.h).
  // DrawerLayoutAndroid openDrawer/closeDrawer commands: animate
  // the native fraction, firing onDrawerSlide/onDrawerStateChanged
  // and onDrawerOpen/onDrawerClose on settle (tickControls
  // advances). True when the tag is a drawer.
  bool setDrawerOpen(facebook::react::Tag tag, bool open);
  // Drawer edge-swipe / scrim gesture (Track 4): the drawer a
  // pointer down at (x, y) should claim, or 0. Closed + unlocked:
  // the 24px strip at the drawerPosition edge. Open: the scrim
  // (outside the nav rect). Locked drawers never claim — the lock
  // blocks the gesture, not the openDrawer/closeDrawer commands
  // (Android DrawerLayout semantics).
  facebook::react::Tag drawerGestureTagAt(float x, float y) const;
  // phase 0 begin / 1 move / 2 end / 3 cancel at surface (x, y),
  // the switchDrag shape. The fraction follows the pointer
  // (onDrawerSlide per move, onDrawerStateChanged 1 Dragging ->
  // 2 Settling -> 0 Idle); release settles by flick velocity,
  // else midpoint; a scrim tap closes. True when claimed.
  bool drawerDrag(
      facebook::react::Tag tag, int phase, float x, float y);
  // DebuggingOverlay commands: highlight rects (surface coords)
  // painted as outlines until cleared. Trace updates carry an
  // ARGB colour per rect (0 = default red).
  struct OverlayRect {
    float x = 0, y = 0, w = 0, h = 0;
    uint32_t color = 0;
  };
  bool setOverlayHighlights(
      facebook::react::Tag tag, std::vector<OverlayRect> rects);
  bool clearOverlayHighlights(facebook::react::Tag tag);
  // SafeAreaView insets (host window mode): the delegate/host
  // publishes them; emitNode pads SafeAreaView children by them.
  // Env SEVYN_SAFE_AREA_INSETS="t,r,b,l" overrides (probe).
  void setSafeAreaInsets(float top, float right, float bottom, float left);
  // Paint-time colour scheme flip: true once when the scheme
  // changed since the last check AND dynamic colours are
  // registered, so the delegate re-presents (no JS commit).
  bool tickColorScheme();

 private:
  struct MountedView {
    facebook::react::ShadowView view;
    std::vector<facebook::react::Tag> children;
  };

  // Emit one node's own ops (background rect, text lines), then
  // recurse into its children in order. The Root node emits nothing
  // itself — only its children. `offsetX/Y` is the absolute origin
  // of this node's mounted parent: a ShadowView's frame origin is
  // relative to its mounted parent (see the header), so the walk
  // accumulates ancestors' origins to absolute coordinates.
  // Paint clip rect in absolute coordinates (scroll smoothness
  // 2026-12-30): emitNode culls subtrees far outside the clip a
  // ScrollView / overflow-hidden ancestor imposes, instead of
  // emitting draw ops for every mounted overscan cell on every
  // scroll delta. w/h <= 0 means unclipped.
  struct ClipRect {
    float x, y, w, h;
  };
  void emitNode(
      facebook::react::Tag tag,
      std::vector<sevyn::DrawOp>& ops,
      float offsetX,
      float offsetY,
      float inheritedOpacity = 1,
      sevyn::Affine inheritedTransform = sevyn::Affine{},
      bool skipModals = false,
      ClipRect cull = ClipRect{0, 0, -1, -1}) const;
  // Paint one ModalHostView as an overlay root: presentation
  // frame, dim/opaque backdrop, native fade/slide progress.
  void emitModal(facebook::react::Tag tag, std::vector<sevyn::DrawOp>& ops) const;
  // Modal tags in tree (mount) order — later is topmost.
  void collectModals(facebook::react::Tag tag, std::vector<facebook::react::Tag>& out) const;
  struct ModalState {
    bool presenting = false; // painted (enter, shown, or exiting)
    bool entering = false;
    bool exiting = false;
    bool showFired = false;
    float progress = 0; // 0 hidden .. 1 shown
    std::chrono::steady_clock::time_point started{};
    float from = 0;
  };
  // Sync animation state from a Create/Update's visible prop.
  void syncModal(const facebook::react::ShadowView& view);
  // This node's effective opacity / transform: static props
  // (BaseViewProps::opacity / resolveTransform) with the animated
  // override winning per-prop, composed under the inherited values.
  // absX/absY is the node's absolute layout origin (the transform
  // acts about the frame centre / transformOrigin there).
  void nodeOpacityTransform(
      const facebook::react::ShadowView& view,
      float absX,
      float absY,
      float inheritedOpacity,
      const sevyn::Affine& inheritedTransform,
      float& opacityOut,
      sevyn::Affine& transformOut) const;

  // Emit a TextInput's own ops (W6): the text (session text when a
  // session exists, else the shadow state's text), the placeholder
  // when empty, the selection highlight + the caret when focused —
  // all clipped to the field's frame. Single-line text is vertically
  // centred and scrolls horizontally so the caret stays visible;
  // multiline text wraps to the content width, paints top-aligned,
  // and scrolls vertically (Notes scroll fix — the field is its own
  // scroll container, sevyn-multiline-text.h).
  void emitTextInput(
      const facebook::react::ShadowView& view,
      float absX,
      float absY,
      float radius,
      std::vector<sevyn::DrawOp>& ops) const;

  // Exact width of one unwrapped string (the TextLayoutManager's
  // painter width — NOT measure(), whose word-wrap collapses runs of
  // spaces). Used for the caret / selection x positions. family names
  // a registered face ("" is the system faces).
  float measureTextWidth(const std::string& text, float fontSize, bool bold,
                         const std::string& family = "") const;

  // A view is pressable when its props carry any touch / responder /
  // pointer listener bit (Pressable sets onStartShouldSetResponder +
  // the responder bits on its View). Its rect op then carries
  // nodeId=tag, so the host rebuilds its hit-test list from the ops
  // exactly as the reconciler's presents do.
  static bool isPressable(const facebook::react::ShadowView& view);

  // Fix 1 — ScrollView state. The scroll offset for one ScrollView
  // tag (0,0 when never scrolled). It lives host-side, outside the
  // shadow tree: the shadow ScrollViewState's contentOffset comes
  // from props only (a JS scrollTo), and a gesture scroll never
  // commits — the same split the reconciler keeps (its scroll state
  // lives in the JS renderer). Programmatic scrollTo/scrollToEnd
  // commands and the contentOffset prop move the host offset
  // (2026-12-21; before that both were dropped and JS pinning was
  // a no-op). `mutable` because emitNode (const) reads it while
  // scrollAt/scrollByTag/scrollToTag (non-const) write it.
  mutable std::unordered_map<facebook::react::Tag, facebook::react::Point> scrollOffsets_;
  facebook::react::Point scrollOffsetFor(facebook::react::Tag tag) const;

  // maintainVisibleContentPosition anchoring (2026-12-21): before
  // each apply() transaction, snapshot every MVCP ScrollView's
  // content size, offset, and an anchor descendant (the first
  // mounted cell at/after the viewport top, by accumulated origin
  // relative to the ScrollView). After the mutations: a view that
  // was at/near the bottom (<=64px, or autoscrollToTopThreshold
  // when larger) re-pins to the new bottom (new message while
  // reading the latest); otherwise the offset shifts by the
  // anchor's origin delta (history prepend / measurement growth
  // above the viewport keeps the same items on screen; appends
  // below move nothing). JS list code also scrolls to absolute
  // targets after content changes, so the two layers agree
  // idempotently instead of double-shifting.
  struct ScrollAnchor {
    facebook::react::Tag tag = 0;
    facebook::react::Tag anchorTag = 0;
    float anchorOrigin = 0;
    float offset = 0;
    float content = 0;
    bool horizontal = false;
    bool nearBottom = false;
  };
  std::vector<ScrollAnchor> snapshotScrollAnchors() const;
  void applyScrollAnchors(const std::vector<ScrollAnchor>& anchors);
  // Accumulated origins (relative to `tag`) of its mounted
  // descendants, paint order; nested ScrollView subtrees are
  // recorded by frame only, never descended into.
  void collectDescendantOrigins(
      facebook::react::Tag tag,
      float originX,
      float originY,
      int depth,
      std::vector<std::pair<facebook::react::Tag, facebook::react::Point>>& out,
      std::vector<int>& depths) const;
  // Fire onScroll for one ScrollView with current metrics.
  void emitScrollEvent(facebook::react::Tag tag);
  // Last contentOffset prop seen per ScrollView (change-only
  // application, applied at the end of apply() once children are
  // mounted so clamping uses the real content size).
  std::unordered_map<facebook::react::Tag, facebook::react::Point>
      lastContentOffsetProp_;
  std::unordered_map<facebook::react::Tag, facebook::react::Point>
      pendingContentOffset_;

  // Active scroll bursts (see tickScrollEvents): last delta time
  // per ScrollView tag; presence means beginDrag fired and the
  // matching endDrag/momentumEnd are still owed.
  std::unordered_map<facebook::react::Tag, std::chrono::steady_clock::time_point>
      scrollBursts_;
  // Momentum physics (Track A): per-ScrollView burst velocity
  // and glide target. Phase 0 = burst (drag), 1 = momentum.
  struct ScrollPhysics {
    int phase = 0;
    float velocity = 0; // axis px/ms
    float startOffset = 0;
    float totalDelta = 0;
    float target = 0;
    std::chrono::steady_clock::time_point lastT{};
    std::chrono::steady_clock::time_point lastStepT{};
  };
  std::unordered_map<facebook::react::Tag, ScrollPhysics> scrollPhysics_;
  // Fire endDrag + momentumEnd for one burst with current metrics
  // and clear it. No-op when no burst is active for the tag.
  void endScrollBurst(facebook::react::Tag tag);

  // The scrollable content size of a ScrollView: the max extent of
  // its mounted descendants, relative to the ScrollView's own
  // origin. A nested ScrollView counts as its own frame only — its
  // overflow is clipped by its own frame, so it must not inflate
  // the outer content size.
  facebook::react::Size contentSizeFor(facebook::react::Tag tag) const;
  // Content-size cache: the descendant walk ran on every scroll
  // delta, momentum tick, and anchor snapshot. Cleared whenever
  // a mutation transaction lands (apply()).
  mutable std::unordered_map<facebook::react::Tag, facebook::react::Size>
      contentSizeCache_;
  // Last onScroll emission per ScrollView, for honoring
  // scrollEventThrottle (present still happens per delta; only
  // the JS event is coalesced, as on RN platforms).
  std::unordered_map<facebook::react::Tag,
                     std::chrono::steady_clock::time_point>
      lastScrollEvent_;
  void accumulateContentSize(
      facebook::react::Tag tag,
      float originX,
      float originY,
      float& maxX,
      float& maxY) const;

  // Collect the chain of scroll containers containing (x, y),
  // outermost first — for scrollAt: ScrollViews AND multiline
  // TextInputs (a multiline field scrolls its own wrapped text;
  // before the Notes fix scrollAt never saw it, so wheel/trackpad/
  // drag over a note did nothing). `offsetX/Y` is the absolute
  // origin of `tag`'s mounted parent, including ancestor
  // ScrollViews' offsets (the same accumulation emitNode does). A
  // point outside a ScrollView's frame cannot hit its children
  // (they are clipped), so that subtree is skipped; a plain View
  // does not clip, so its subtree is always walked.
  struct ScrollTarget {
    facebook::react::Tag tag = 0;
    bool isTextInput = false;
  };
  void collectScrollViewsAtPoint(
      facebook::react::Tag tag,
      float x,
      float y,
      float offsetX,
      float offsetY,
      std::vector<ScrollTarget>& chain) const;

  // Multiline TextInput scroll state (Notes scroll fix), host-side
  // like scrollOffsets_: the vertical offset per field tag, the
  // max offset the last paint computed (scrollAt clamps against
  // it — paint always precedes input), and the caret/text
  // signature the last paint followed, so caret-reveal runs on
  // typing/arrowing but never fights a wheel scroll away from the
  // caret. `mutable`: emitTextInput (const) maintains them.
  mutable std::unordered_map<facebook::react::Tag, float>
      textInputScrollOffsets_;
  mutable std::unordered_map<facebook::react::Tag, float>
      textInputMaxScroll_;
  struct TextInputCaretMark {
    size_t cursor = 0;
    size_t textSize = 0;
    size_t textHash = 0;
  };
  mutable std::unordered_map<facebook::react::Tag, TextInputCaretMark>
      textInputCaretMarks_;
  // Scroll one multiline TextInput by dy (clamped; false at the
  // edge so scrollAt falls through to an enclosing ScrollView).
  // Fires the field's onScroll with platform metrics.
  bool scrollTextInputByTag(facebook::react::Tag tag, float dy);
  // Wrapped lines of the last multiline paint, code-point ranges
  // (shown-text cp == session cp, bullets included) — the keyboard
  // Up/Down/PageUp/PageDown caret moves land on the same visual
  // lines the paint wrapped, not paragraph jumps.
  mutable std::unordered_map<
      facebook::react::Tag,
      std::vector<std::pair<size_t, size_t>>>
      textInputWrappedLinesCp_;
  // Last-paint geometry for mouse caret/selection mapping.
  struct TextInputPaintGeom {
    float textX = 0, topY = 0, lineHeight = 0, offset = 0;
    float fontSize = 0;
    bool bold = false, multiline = false;
    std::string family, shownText;
    std::vector<std::pair<size_t, size_t>> lines; // byte ranges
  };
  mutable std::unordered_map<facebook::react::Tag, TextInputPaintGeom>
      textInputPaintGeom_;

  // One node of the hitTest walk (see hitTest above). `offsetX/Y`
  // is the absolute origin of `tag`'s mounted parent, including
  // ancestor ScrollViews' offsets — the same accumulation emitNode
  // and collectScrollViewsAtPoint do. Children are tried in reverse
  // paint order (topmost first); a ScrollView's children are only
  // tried when the point is inside its frame (paint clips them
  // there), with the host-side offset subtracted. A plain View does
  // not clip, so its children are tried whenever the point is
  // inside its overflow frame (a child may overflow its parent —
  // the vendored findNodeAtPoint rule). Returns the hit tag or 0.
  bool frameRectNode(
      facebook::react::Tag wanted,
      facebook::react::Tag tag,
      float offsetX,
      float offsetY,
      float* x,
      float* y,
      float* width,
      float* height) const;
  facebook::react::Tag hitTestNode(
      facebook::react::Tag tag,
      float x,
      float y,
      float offsetX,
      float offsetY,
      sevyn::Affine inheritedTransform = sevyn::Affine{}) const;

  // Core-control native state (sevyn-controls.h): the platform
  // side of the controlled components. A tap flips the switch's
  // native value before JS round-trips; a props value CHANGE
  // clears the native override (JS is the source of truth when it
  // actually changes the prop), an unchanged re-render keeps it
  // (the setValue command is JS's rejection path). Same shape
  // for the refresh control's native refreshing flag, which a
  // pull sets before onRefresh round-trips.
  struct SwitchState {
    bool nativeValue = false;
    bool hasNative = false;
    bool lastPropsValue = false;
    bool hasProps = false;
    // Drag-to-toggle: fraction 0..1 while dragging.
    bool dragging = false;
    bool dragMoved = false;
    float dragFraction = 0;
    float dragStartX = 0;
    float dragLastX = 0;
    float dragVx = 0; // px/ms
    std::chrono::steady_clock::time_point dragLastT{};
  };
  std::unordered_map<facebook::react::Tag, SwitchState> switchStates_;
  struct RefreshState {
    bool nativeRefreshing = false;
    bool hasNative = false;
    bool lastPropsRefreshing = false;
    bool hasProps = false;
  };
  std::unordered_map<facebook::react::Tag, RefreshState> refreshStates_;
  // Track F native state: drawer fraction/animation, debugging
  // overlay highlights, VirtualView last reported mode (-1 =
  // never reported), SafeAreaView insets, colour-scheme tick.
  struct DrawerState {
    float fraction = 0; // 0 closed .. 1 open
    float target = 0;
    bool animating = false;
    bool opened = false; // onDrawerOpen fired for this opening
    std::chrono::steady_clock::time_point lastTick{};
    std::string lastLockMode; // lock-mode transitions force state
    bool hasLockMode = false;
    // Edge-swipe / scrim drag (drawerDrag).
    bool dragging = false;
    bool dragMoved = false;
    float dragStartX = 0;
    float dragStartFraction = 0;
    float dragLastX = 0;
    float dragVx = 0; // px/ms, signed surface velocity
    std::chrono::steady_clock::time_point dragLastT{};
  };
  std::unordered_map<facebook::react::Tag, DrawerState> drawerStates_;
  std::unordered_map<facebook::react::Tag, std::vector<OverlayRect>>
      overlayHighlights_;
  std::unordered_map<facebook::react::Tag, int> virtualViewModes_;
  float safeAreaTop_ = 0, safeAreaRight_ = 0, safeAreaBottom_ = 0,
        safeAreaLeft_ = 0;
  bool lastDarkScheme_ = false;
  bool schemeKnown_ = false;
  // Evaluate every mounted VirtualView against the surface and
  // fire onModeChange on change. Called after apply() and from
  // tickControls (scroll offsets move frames without a commit).
  void evaluateVirtualViews();
  // Pull-to-refresh accumulation per ScrollView tag: overscroll
  // distance past the top (px) in the current burst. At 64 the
  // refresh fires once and the accumulation resets.
  std::unordered_map<facebook::react::Tag, float> refreshPull_;
  // Image load events: the coordinator already observed per tag,
  // so a re-render with the same request never re-fires
  // onLoadStart; a new source (new coordinator) starts a new
  // load cycle. The observer itself is held by the coordinator.
  std::unordered_map<
      facebook::react::Tag,
      std::shared_ptr<const facebook::react::ImageResponseObserverCoordinator>>
      imageLoadCoordinators_;
  // Live SHM sources: last uri that fired a load cycle per tag, so
  // onLoadStart/onLoad/onLoadEnd fire once per source change.
  std::unordered_map<facebook::react::Tag, std::string> liveImageLoadUri_;
  std::chrono::steady_clock::time_point lastControlTick_{};
  // ActivityIndicator tags already logged at mount (paint runs
  // per tick while spinning; the mount line fires once).
  std::unordered_set<facebook::react::Tag> activityLogged_;
  // Sync control native state from a Create/Update's props, and
  // attach the image load observer for a new Image source.
  void syncControlProps(const facebook::react::ShadowView& view);
  void syncImageLoad(const facebook::react::ShadowView& view);
  bool switchEffectiveValue(
      facebook::react::Tag tag, const SevynControlProps& props) const;
  bool refreshEffective(
      facebook::react::Tag tag, const SevynControlProps& props) const;
  // The RefreshControl governing a ScrollView: a PullToRefreshView
  // child (iOS shape) or an AndroidSwipeRefreshLayout parent.
  // 0 when the ScrollView has none.
  facebook::react::Tag refreshControlForScroll(
      facebook::react::Tag scrollTag) const;
  facebook::react::Tag parentTagOf(facebook::react::Tag tag) const;
  // Paint the refresh header (spinner + title) over a
  // ScrollView's top edge when its control is refreshing or a
  // pull is in progress. Called inside the ScrollView clip,
  // after its children.
  void emitRefreshHeader(
      facebook::react::Tag scrollTag,
      float absX,
      float absY,
      float width,
      std::vector<sevyn::DrawOp>& ops) const;

  std::unordered_map<facebook::react::Tag, MountedView> views_;
  // W5: per-tag animated overrides (see setAnimatedOverride). Applied
  // in emitNode on top of the stored props; cleared by apply() on
  // Update/Delete for the tag.
  std::unordered_map<facebook::react::Tag, AnimatedOverride> animatedOverrides_;
  std::unordered_map<facebook::react::Tag, ModalState> modalStates_;
  facebook::react::Tag rootTag_ = 1;
  std::shared_ptr<SevynTextLayoutManager> textLayoutManager_;
  // The host editing sessions (W6): the mount reads them to render
  // a field's current text / caret / selection, and writes them in
  // apply() (props sync on Create/Update, drop on Delete). Shared
  // with the Fabric runtime, which mutates them on keys, taps and
  // commands; every access runs on the host's JS thread.
  std::shared_ptr<SevynTextInputSessions> textInputSessions_;
  // The host map sessions (Sevyn Maps S3): the mount syncs them
  // from props in apply() and reads the frame id in emitNode to
  // emit the MapFrame op. Shared with the Fabric runtime, which
  // routes the setCamera command into them; every access runs on
  // the host's JS thread (the backend RunLoop thread, per S2).
  std::shared_ptr<SevynMapSessions> mapSessions_;
  // The host web sessions (Sevyn Browser): the mount syncs them
  // from props in apply() and reads the frame id in emitNode to
  // emit the WebFrame op. Shared with the Fabric runtime, which
  // routes pointer/scroll/key input into them; session
  // bookkeeping runs on the host's JS thread (each session's
  // connection thread only touches its SHM segment + socket).
  std::shared_ptr<SevynWebSessions> webSessions_;
};

} // namespace sevyn::fabric
