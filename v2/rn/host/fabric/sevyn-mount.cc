// SevynOS v2 B1c — mount application (see sevyn-mount.h).
#include "sevyn-mount.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <utility>
#include <variant>

#include <react/renderer/attributedstring/AttributedStringBox.h>
#include <react/renderer/components/FBReactNativeSpec/EventEmitters.h>
#include <react/renderer/components/FBReactNativeSpec/Props.h>
#include <react/renderer/components/image/ImageEventEmitter.h>
#include <react/renderer/components/image/ImageProps.h>
#include <react/renderer/components/image/ImageState.h>
#include <react/renderer/components/scrollview/ScrollViewEventEmitter.h>
#include <react/renderer/components/scrollview/ScrollViewProps.h>
#include <react/renderer/components/text/ParagraphState.h>
#include <react/renderer/components/textinput/TextInputEventEmitter.h>
#include <react/renderer/components/textinput/TextInputState.h>
#include <react/renderer/components/view/BaseViewEventEmitter.h>
#include <react/renderer/components/view/BaseViewProps.h>
#include <react/renderer/components/view/primitives.h>
#include <react/renderer/core/ConcreteState.h>

#include "common.h"
#include "sevyn-image-manager.h"
#include "sevyn-blur-view.h"
#include "sevyn-controls.h"
#include "sevyn-dynamic-color.h"
#include "sevyn-game-view.h"
#include "sevyn-map-view.h"
#include "sevyn-modal.h"
#include "sevyn-view-props.h"
#include "sevyn-web-view.h"
#include "sevyn-multiline-text.h"
#include "sevyn-text-input.h"

namespace sevyn::fabric {

namespace {

// The host default present background (the reconciler's Sevyn.present
// default, sevyn-rn-host.cc) — used when the root View names none.
constexpr uint32_t kDefaultBg = 0x0b0b0fff;
// SevynOS system default font size (points) when a fragment names
// none — the same 13pt default the TextLayoutManager measures with.
// Paint must never floor at a larger size than layout measured.
constexpr float kDefaultFontSize = 13.0f;

// Meta's Color is an int32 ARGB value (hostPlatformColorFromRGBA:
// (a << 24) | (r << 16) | (g << 8) | b). DrawOp colors are 0xRRGGBBAA.
// Dynamic/platform colours arrive as sentinels (sevyn-dynamic-
// color.h) and resolve against the current scheme HERE, at paint
// time — a light/dark flip recolours on the next present with no
// JS re-render.
uint32_t colorToRgba(facebook::react::Color color) {
  uint32_t argb =
      resolveDynamicColor(static_cast<uint32_t>(color));
  uint32_t a = (argb >> 24) & 0xff;
  uint32_t r = (argb >> 16) & 0xff;
  uint32_t g = (argb >> 8) & 0xff;
  uint32_t b = argb & 0xff;
  return (r << 24) | (g << 16) | (b << 8) | a;
}

bool isBold(const facebook::react::TextAttributes& attrs) {
  return attrs.fontWeight.has_value() &&
      static_cast<int>(attrs.fontWeight.value()) >=
      static_cast<int>(facebook::react::FontWeight::Weight600);
}

float fontSizeOf(const facebook::react::TextAttributes& attrs) {
  float size = attrs.fontSize;
  if (std::isnan(size) || size <= 0)
    size = kDefaultFontSize;
  return size;
}

// ComponentName is `const char*` — never compare it with == (that
// compares pointers, not the name). All component-name checks go
// through here.
bool nameIs(facebook::react::ComponentName name, const char* expected) {
  return name != nullptr && std::strcmp(name, expected) == 0;
}

// Pagination fix (2026-12-17): dispatch onLayout for a mounted
// view. The host never did, so vendored ScrollView never
// synthesized onContentSizeChange (it derives it from the inner
// content View's onLayout) and VirtualizedList's content/visible
// lengths stayed 0 — onEndReached could never fire, in any list,
// in any app. The emitter dedupes identical frames, so calling
// this on every Create and frame-changing Update is safe.
void dispatchLayout(const facebook::react::ShadowView& view) {
  auto* emitter = dynamic_cast<const facebook::react::BaseViewEventEmitter*>(
      view.eventEmitter.get());
  if (emitter != nullptr)
    emitter->onLayout(view.layoutMetrics);
}

bool framesEqual(const facebook::react::Rect& a, const facebook::react::Rect& b) {
  return a.origin.x == b.origin.x && a.origin.y == b.origin.y &&
      a.size.width == b.size.width && a.size.height == b.size.height;
}

// Scroll metrics in the shape a platform sends (shared by onScroll
// and the drag/momentum events).
facebook::react::ScrollEvent scrollMetrics(
    const facebook::react::Point& offset,
    const facebook::react::Size& content,
    const facebook::react::Rect& frame) {
  facebook::react::ScrollEvent metrics;
  metrics.contentSize = content;
  metrics.contentOffset = offset;
  metrics.containerSize =
      facebook::react::Size{(float)frame.size.width, (float)frame.size.height};
  metrics.zoomScale = 1;
  metrics.timestamp = (float)std::chrono::duration<double>(
      std::chrono::steady_clock::now().time_since_epoch()).count();
  return metrics;
}


// --- Core controls + image load events --------------------------
// Spinner paint: 8 dots on a circle with a fading trail (the
// shim renderer's spinner shape), phase 0..7. Dots are rounded
// rects (radius = half the side), so both painters draw them
// with the existing Rect op — no new DrawOp kind.
void emitSpinnerDots(
    std::vector<sevyn::DrawOp>& ops,
    float cx,
    float cy,
    float diameter,
    uint32_t color,
    int phase,
    float alphaScale) {
  if (diameter <= 0 || alphaScale <= 0)
    return;
  const float dot = std::max(2.0f, diameter * 0.16f);
  const float orbit = diameter / 2 - dot / 2;
  for (int i = 0; i < 8; i++) {
    const double angle = (i / 8.0) * 6.283185307179586 - 1.570796326794897;
    // Trail: the dot at the phase is brightest, fading behind it.
    int behind = (phase - i + 8) % 8;
    float alpha = alphaScale * (1.0f - behind * 0.11f);
    uint32_t a = (uint32_t)std::lround((float)(color & 0xff) * alpha);
    if (a == 0)
      continue;
    sevyn::DrawOp op;
    op.kind = sevyn::DrawOp::Kind::Rect;
    op.x = cx + (float)(std::cos(angle) * orbit) - dot / 2;
    op.y = cy + (float)(std::sin(angle) * orbit) - dot / 2;
    op.w = dot;
    op.h = dot;
    op.radius = dot / 2;
    op.color = (color & 0xffffff00u) | a;
    op.nodeId = -1;
    ops.push_back(op);
  }
}

int spinnerPhaseNow() {
  auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now().time_since_epoch())
                .count();
  return (int)((ms / 100) % 8);
}

uint32_t pickColor(
    const facebook::react::SharedColor& first,
    const facebook::react::SharedColor& second,
    uint32_t fallback) {
  if (first)
    return colorToRgba(*first);
  if (second)
    return colorToRgba(*second);
  return fallback;
}

// The Image load-event observer: attached by the mount (the
// platform layer) to the request coordinator the vendored
// ImageShadowNode created. Local/cached requests complete before
// the mount sees them, so addObserver calls back immediately on
// the JS thread; a remote fetch completes on the manager's
// worker thread, where dispatchEvent is mutex-guarded and the
// payload factory runs later on the JS thread (the emitter and
// source are captured by value/shared_ptr, never by reference).
// Exactly one of onLoad/onError fires, then onLoadEnd — the
// coordinator completes once, and the atomic guard keeps a
// duplicate completion from double-firing.
class SevynImageLoadObserver final
    : public facebook::react::ImageResponseObserver {
 public:
  SevynImageLoadObserver(
      std::shared_ptr<const facebook::react::ImageEventEmitter> emitter,
      facebook::react::ImageSource source,
      facebook::react::Tag tag)
      : emitter_(std::move(emitter)), source_(std::move(source)), tag_(tag) {}

  void didReceiveProgress(float, int64_t, int64_t) const override {}

  void didReceiveImage(
      const facebook::react::ImageResponse& response) const override {
    if (done_.exchange(true))
      return;
    facebook::react::ImageSource loaded = source_;
    if (auto metadata = std::static_pointer_cast<SevynImageMetadata>(
            response.getMetadata())) {
      // Natural size, scale 1: onLoad's source.width/height are
      // the decoded pixels (the vendored emitter multiplies size
      // by scale; the layout size the shadow node stamped on the
      // source is NOT the image's size).
      loaded.size = facebook::react::Size{
          (facebook::react::Float)metadata->width,
          (facebook::react::Float)metadata->height};
      loaded.scale = 1;
    }
    logLine(
        "FABRIC image load tag=%d uri=%s %.0fx%.0f", (int)tag_,
        loaded.uri.c_str(), (double)loaded.size.width,
        (double)loaded.size.height);
    emitter_->onLoad(loaded);
    emitter_->onLoadEnd();
  }

  void didReceiveFailure(
      const facebook::react::ImageLoadError& error) const override {
    if (done_.exchange(true))
      return;
    std::string message = "image failed to load";
    if (auto text =
            std::static_pointer_cast<std::string>(error.getError()))
      message = *text;
    logLine(
        "FABRIC image error tag=%d uri=%s (%s)", (int)tag_,
        source_.uri.c_str(), message.c_str());
    facebook::react::ImageErrorInfo info;
    info.error = message;
    emitter_->onError(info);
    emitter_->onLoadEnd();
  }

 private:
  std::shared_ptr<const facebook::react::ImageEventEmitter> emitter_;
  facebook::react::ImageSource source_;
  facebook::react::Tag tag_;
  mutable std::atomic<bool> done_{false};
};

} // namespace

SevynMount::SevynMount(
    std::shared_ptr<SevynTextLayoutManager> textLayoutManager,
    std::shared_ptr<SevynTextInputSessions> textInputSessions,
    std::shared_ptr<SevynMapSessions> mapSessions,
    std::shared_ptr<SevynWebSessions> webSessions)
    : textLayoutManager_(std::move(textLayoutManager)),
      textInputSessions_(std::move(textInputSessions)),
      mapSessions_(std::move(mapSessions)),
      webSessions_(std::move(webSessions)) {
  // Probe/headless inset override; the host publishes real
  // insets via setSafeAreaInsets on window-mode changes.
  if (const char* env = std::getenv("SEVYN_SAFE_AREA_INSETS")) {
    float t = 0, r = 0, b = 0, l = 0;
    if (std::sscanf(env, "%f,%f,%f,%f", &t, &r, &b, &l) == 4) {
      safeAreaTop_ = t;
      safeAreaRight_ = r;
      safeAreaBottom_ = b;
      safeAreaLeft_ = l;
    }
  }
}

namespace {

// Sync a MapView's session from a Create/Update mutation (Sevyn
// Maps S3): props + laid-out frame size in, backend started /
// camera moved / frame rendered inside the session. The emitter
// rides the ShadowView, so onMapLoaded / onRegionChange fire on
// the node's own emitter.
void syncMapSession(
    SevynMapSessions& sessions, const facebook::react::ShadowView& view) {
  auto* props = dynamic_cast<const SevynMapProps*>(view.props.get());
  if (props == nullptr)
    return;
  auto emitter =
      std::dynamic_pointer_cast<const SevynMapEventEmitter>(view.eventEmitter);
  sessions.syncFromProps(
      view.tag, *props, (int)std::lround(view.layoutMetrics.frame.size.width),
      (int)std::lround(view.layoutMetrics.frame.size.height), emitter);
}

// Sync a SevynWebView's session from a Create/Update mutation
// (Sevyn Browser): props + laid-out frame size in, connection
// thread started / tab switched / resize sent inside the session.
void syncWebSession(
    SevynWebSessions& sessions, const facebook::react::ShadowView& view) {
  auto* props = dynamic_cast<const SevynWebProps*>(view.props.get());
  if (props == nullptr)
    return;
  sessions.syncFromProps(
      view.tag, *props, (int)std::lround(view.layoutMetrics.frame.size.width),
      (int)std::lround(view.layoutMetrics.frame.size.height));
}

} // namespace

void SevynMount::setAnimatedOverride(
    facebook::react::Tag tag, const AnimatedOverride& override) {
  // Merge per-prop: parallel animations on one view (fade + slide
  // as separate values, or Reanimated updating opacity and
  // transform in separate sync updates) must not clobber each
  // other. A present prop replaces; an absent one keeps its last
  // animated value until Update/Delete clears the whole override.
  AnimatedOverride& slot = animatedOverrides_[tag];
  if (override.hasBackgroundColor) {
    slot.hasBackgroundColor = true;
    slot.backgroundColor = override.backgroundColor;
  }
  if (override.hasBorderRadius) {
    slot.hasBorderRadius = true;
    slot.borderRadius = override.borderRadius;
  }
  if (override.hasOpacity) {
    slot.hasOpacity = true;
    slot.opacity = override.opacity;
  }
  if (override.hasTransform) {
    slot.hasTransform = true;
    slot.transformOps = override.transformOps;
  }
  if (override.hasTransformOrigin) {
    slot.hasTransformOrigin = true;
    slot.originX = override.originX;
    slot.originY = override.originY;
    slot.originXPercent = override.originXPercent;
    slot.originYPercent = override.originYPercent;
  }
}

void SevynMount::clearAnimatedOverride(facebook::react::Tag tag) {
  animatedOverrides_.erase(tag);
}

void SevynMount::apply(const facebook::react::ShadowViewMutation::List& mutations) {
  using Type = facebook::react::ShadowViewMutation::Type;
  // MVCP anchoring snapshot BEFORE the transaction moves content.
  const auto scrollAnchors = snapshotScrollAnchors();
  for (const auto& mutation : mutations) {
    switch (mutation.type) {
      case Type::Create: {
        const auto& view = mutation.newChildShadowView;
        views_[view.tag] = MountedView{view, {}};
        if (nameIs(view.componentName, "Root"))
          rootTag_ = view.tag;
        // W6: a TextInput Create also syncs its editing session from
        // the new props (controlled inputs: a JS value that arrived
        // before the field was ever focused).
        if (isTextInputComponentName(view.componentName) &&
            textInputSessions_ != nullptr) {
          auto* props = dynamic_cast<const facebook::react::BaseTextInputProps*>(
              view.props.get());
          if (props != nullptr)
            textInputSessions_->syncFromProps(
                view.tag, props->text, props->mostRecentEventCount);
        }
        // Sevyn Maps S3: a MapView Create starts its map session
        // (backend + first frame) when it arrives sized + styled.
        if (isMapViewComponentName(view.componentName) &&
            mapSessions_ != nullptr)
          syncMapSession(*mapSessions_, view);
        // Sevyn Browser: a SevynWebView Create starts its web
        // session (connection thread + SHM segment) when it
        // arrives sized with a tab id.
        if (isWebViewComponentName(view.componentName) &&
            webSessions_ != nullptr)
          syncWebSession(*webSessions_, view);
        if (isModalComponentName(view.componentName))
          syncModal(view);
        if (isSafeAreaViewComponentName(view.componentName))
          logLine(
              "FABRIC mount safeArea tag=%d insets=%.0f,%.0f,%.0f,%.0f",
              (int)view.tag, (double)safeAreaTop_, (double)safeAreaRight_,
              (double)safeAreaBottom_, (double)safeAreaLeft_);
        syncControlProps(view);
        syncImageLoad(view);
        if (nameIs(view.componentName, "ScrollView")) {
          auto* props = dynamic_cast<const facebook::react::BaseScrollViewProps*>(
              view.props.get());
          if (props != nullptr) {
            lastContentOffsetProp_[view.tag] = props->contentOffset;
            if (props->contentOffset.x != 0 || props->contentOffset.y != 0)
              pendingContentOffset_[view.tag] = props->contentOffset;
          }
        }
        dispatchLayout(view);
        break;
      }
      case Type::Delete: {
        // W6: drop the field's editing session (and clear focus when
        // the dropped field was focused). No-op for other components.
        if (textInputSessions_ != nullptr)
          textInputSessions_->eraseSession(mutation.oldChildShadowView.tag);
        // Sevyn Maps S3: drop the map session (backend destroyed,
        // SHM unlinked, frame id freed). No-op for other components.
        if (mapSessions_ != nullptr)
          mapSessions_->eraseSession(mutation.oldChildShadowView.tag);
        // Sevyn Browser: drop the web session (connection thread
        // stopped, SHM unlinked, frame id freed). No-op for other
        // components.
        if (webSessions_ != nullptr)
          webSessions_->eraseSession(mutation.oldChildShadowView.tag);
        views_.erase(mutation.oldChildShadowView.tag);
        // Fix 1: a deleted view's scroll offset dies with it (a
        // remounted ScrollView starts at the top).
        scrollOffsets_.erase(mutation.oldChildShadowView.tag);
        textInputScrollOffsets_.erase(mutation.oldChildShadowView.tag);
        textInputMaxScroll_.erase(mutation.oldChildShadowView.tag);
        textInputCaretMarks_.erase(mutation.oldChildShadowView.tag);
        textInputWrappedLinesCp_.erase(mutation.oldChildShadowView.tag);
        scrollBursts_.erase(mutation.oldChildShadowView.tag);
        scrollPhysics_.erase(mutation.oldChildShadowView.tag);
        lastContentOffsetProp_.erase(mutation.oldChildShadowView.tag);
        pendingContentOffset_.erase(mutation.oldChildShadowView.tag);
        // W5: a deleted view's animated override dies with it.
        animatedOverrides_.erase(mutation.oldChildShadowView.tag);
        modalStates_.erase(mutation.oldChildShadowView.tag);
        switchStates_.erase(mutation.oldChildShadowView.tag);
        refreshStates_.erase(mutation.oldChildShadowView.tag);
        refreshPull_.erase(mutation.oldChildShadowView.tag);
        imageLoadCoordinators_.erase(mutation.oldChildShadowView.tag);
        liveImageLoadUri_.erase(mutation.oldChildShadowView.tag);
        activityLogged_.erase(mutation.oldChildShadowView.tag);
        drawerStates_.erase(mutation.oldChildShadowView.tag);
        overlayHighlights_.erase(mutation.oldChildShadowView.tag);
        virtualViewModes_.erase(mutation.oldChildShadowView.tag);
        break;
      }
      case Type::Insert: {
        auto parent = views_.find(mutation.parentTag);
        if (parent == views_.end())
          parent = views_.emplace(mutation.parentTag, MountedView{}).first;
        auto& children = parent->second.children;
        int index = std::clamp(mutation.index, 0, (int)children.size());
        children.insert(children.begin() + index, mutation.newChildShadowView.tag);
        break;
      }
      case Type::Remove: {
        auto parent = views_.find(mutation.parentTag);
        if (parent != views_.end()) {
          auto& children = parent->second.children;
          children.erase(
              std::remove(children.begin(), children.end(), mutation.oldChildShadowView.tag),
              children.end());
        }
        break;
      }
      case Type::Update: {
        const auto& view = mutation.newChildShadowView;
        auto it = views_.find(view.tag);
        bool frameChanged = it == views_.end() ||
            !framesEqual(it->second.view.layoutMetrics.frame,
                         view.layoutMetrics.frame);
        if (it != views_.end())
          it->second.view = view;
        else
          views_[view.tag] = MountedView{view, {}};
        // W5: the new props win over any animated override (the
        // commit hook re-applies animated values on React commits).
        animatedOverrides_.erase(view.tag);
        // W6: a TextInput Update syncs its editing session from the
        // new props (controlled inputs: a JS clear / reset / set
        // lands; a stale props update never clobbers newer native
        // text — the guard lives in syncFromProps).
        if (isTextInputComponentName(view.componentName) &&
            textInputSessions_ != nullptr) {
          auto* props = dynamic_cast<const facebook::react::BaseTextInputProps*>(
              view.props.get());
          if (props != nullptr)
            textInputSessions_->syncFromProps(
                view.tag, props->text, props->mostRecentEventCount);
        }
        // Sevyn Maps S3: a MapView Update syncs its session (first
        // sized layout starts the backend; a camera/style/size
        // change re-renders).
        if (isMapViewComponentName(view.componentName) &&
            mapSessions_ != nullptr)
          syncMapSession(*mapSessions_, view);
        // Sevyn Browser: a SevynWebView Update syncs its session
        // (first sized layout starts the connection; a tab change
        // reconnects, a size change sends resize).
        if (isWebViewComponentName(view.componentName) &&
            webSessions_ != nullptr)
          syncWebSession(*webSessions_, view);
        if (isModalComponentName(view.componentName))
          syncModal(view);
        syncControlProps(view);
        syncImageLoad(view);
        if (nameIs(view.componentName, "ScrollView")) {
          auto* props = dynamic_cast<const facebook::react::BaseScrollViewProps*>(
              view.props.get());
          if (props != nullptr) {
            auto last = lastContentOffsetProp_.find(view.tag);
            if (last == lastContentOffsetProp_.end() ||
                last->second.x != props->contentOffset.x ||
                last->second.y != props->contentOffset.y) {
              lastContentOffsetProp_[view.tag] = props->contentOffset;
              pendingContentOffset_[view.tag] = props->contentOffset;
            }
          }
        }
        if (frameChanged)
          dispatchLayout(view);
        break;
      }
    }
  }
  // Content is mounted/laid out now: MVCP anchoring first (it
  // preserves/pins against the new content), then any changed
  // contentOffset prop wins as the explicit JS position.
  contentSizeCache_.clear();
  applyScrollAnchors(scrollAnchors);
  if (!pendingContentOffset_.empty()) {
    auto pending = pendingContentOffset_;
    pendingContentOffset_.clear();
    for (const auto& [tag, offset] : pending)
      scrollToTag(tag, (float)offset.x, (float)offset.y, false);
  }
  // VirtualView visibility against the new layout (fires
  // onModeChange on change; JS then commits renderState).
  evaluateVirtualViews();
}

bool SevynMount::isPressable(const facebook::react::ShadowView& view) {
  auto* props = dynamic_cast<const facebook::react::BaseViewProps*>(view.props.get());
  if (props == nullptr)
    return false;
  using Offset = facebook::react::ViewEvents::Offset;
  const auto& events = props->events;
  return events[Offset::TouchStart] || events[Offset::TouchEnd] ||
      events[Offset::StartShouldSetResponder] || events[Offset::ResponderGrant] ||
      events[Offset::ResponderRelease] || events[Offset::PointerDown] ||
      events[Offset::Click];
}


// --- Native Modal -------------------------------------------------
// ModalHostView is an overlay root, not an in-flow view: buildOps
// paints the app tree with modal subtrees skipped, then each
// presenting modal in mount order (stacked modals: later on top).
// Layout size comes from SevynModalComponentDescriptor (surface /
// presentation frame); paint origin is the presentation frame, not
// the Yoga origin inside the parent (Tokrah mounts the identity
// sheet inside its header).
void SevynMount::syncModal(const facebook::react::ShadowView& view) {
  auto* props =
      dynamic_cast<const facebook::react::ModalHostViewProps*>(view.props.get());
  if (props == nullptr)
    return;
  ModalState& state = modalStates_[view.tag];
  const bool none =
      props->animationType ==
      facebook::react::ModalHostViewAnimationType::None;
  if (props->visible && !state.presenting) {
    state.presenting = true;
    state.entering = !none;
    state.exiting = false;
    state.showFired = false;
    state.from = 0;
    state.progress = none ? 1 : 0;
    state.started = std::chrono::steady_clock::now();
    logLine("SEVYN_MODAL show tag=%d animation=%d presentation=%d transparent=%d",
            (int)view.tag, (int)props->animationType,
            (int)props->presentationStyle, props->transparent ? 1 : 0);
    if (none) {
      state.showFired = true;
      if (auto* emitter = dynamic_cast<
              const facebook::react::ModalHostViewEventEmitter*>(
              view.eventEmitter.get()))
        emitter->onShow({});
    }
  } else if (!props->visible && state.presenting && !state.exiting) {
    state.exiting = true;
    state.entering = false;
    state.from = state.progress;
    state.started = std::chrono::steady_clock::now();
    logLine("SEVYN_MODAL dismiss tag=%d", (int)view.tag);
    if (none) {
      state.presenting = false;
      state.exiting = false;
      state.progress = 0;
      if (auto* emitter = dynamic_cast<
              const facebook::react::ModalHostViewEventEmitter*>(
              view.eventEmitter.get()))
        emitter->onDismiss({});
    }
  }
}

bool SevynMount::tickModals() {
  bool dirty = false;
  const auto now = std::chrono::steady_clock::now();
  for (auto& [tag, state] : modalStates_) {
    if (!state.presenting || (!state.entering && !state.exiting))
      continue;
    const float durationMs = state.entering ? 260.0f : 220.0f;
    const float elapsed =
        std::chrono::duration<float, std::milli>(now - state.started).count();
    const float t = std::clamp(elapsed / durationMs, 0.0f, 1.0f);
    // Ease-out enter, ease-in exit.
    const float eased = state.entering
        ? 1 - (1 - t) * (1 - t) * (1 - t)
        : t * t;
    state.progress = state.entering
        ? state.from + (1 - state.from) * eased
        : state.from * (1 - eased);
    dirty = true;
    if (t < 1)
      continue;
    auto it = views_.find(tag);
    const auto* emitter = it == views_.end()
        ? nullptr
        : dynamic_cast<const facebook::react::ModalHostViewEventEmitter*>(
              it->second.view.eventEmitter.get());
    if (state.entering) {
      state.entering = false;
      state.progress = 1;
      if (!state.showFired) {
        state.showFired = true;
        if (emitter != nullptr)
          emitter->onShow({});
      }
    } else {
      state.exiting = false;
      state.presenting = false;
      state.progress = 0;
      if (emitter != nullptr)
        emitter->onDismiss({});
    }
  }
  return dirty;
}

void SevynMount::collectModals(
    facebook::react::Tag tag, std::vector<facebook::react::Tag>& out) const {
  auto it = views_.find(tag);
  if (it == views_.end())
    return;
  if (isModalComponentName(it->second.view.componentName))
    out.push_back(tag);
  for (auto child : it->second.children)
    collectModals(child, out);
}

bool SevynMount::hasPresentingModal() const {
  std::vector<facebook::react::Tag> modals;
  collectModals(rootTag_, modals);
  for (auto tag : modals) {
    auto it = modalStates_.find(tag);
    if (it != modalStates_.end() && it->second.presenting)
      return true;
  }
  return false;
}

bool SevynMount::requestCloseTopModal() {
  std::vector<facebook::react::Tag> modals;
  collectModals(rootTag_, modals);
  for (auto tagIt = modals.rbegin(); tagIt != modals.rend(); ++tagIt) {
    auto state = modalStates_.find(*tagIt);
    if (state == modalStates_.end() || !state->second.presenting ||
        state->second.exiting)
      continue;
    auto view = views_.find(*tagIt);
    if (view == views_.end())
      continue;
    if (auto* emitter = dynamic_cast<
            const facebook::react::ModalHostViewEventEmitter*>(
            view->second.view.eventEmitter.get())) {
      logLine("SEVYN_MODAL requestClose tag=%d", (int)*tagIt);
      emitter->onRequestClose({});
      return true;
    }
  }
  return false;
}

void SevynMount::emitModal(
    facebook::react::Tag tag, std::vector<sevyn::DrawOp>& ops) const {
  auto it = views_.find(tag);
  auto stateIt = modalStates_.find(tag);
  if (it == views_.end() || stateIt == modalStates_.end() ||
      !stateIt->second.presenting)
    return;
  const auto& view = it->second.view;
  auto* props =
      dynamic_cast<const facebook::react::ModalHostViewProps*>(view.props.get());
  using Style = facebook::react::ModalHostViewPresentationStyle;
  using Anim = facebook::react::ModalHostViewAnimationType;
  const Style style = props != nullptr ? props->presentationStyle : Style::FullScreen;
  const Anim anim = props != nullptr ? props->animationType : Anim::None;
  const bool transparent = props != nullptr && props->transparent;
  const auto surface = modalSurfaceSize();
  const auto frame = modalPresentationFrame(style, surface);
  const float progress = std::clamp(stateIt->second.progress, 0.0f, 1.0f);
  const float opacity = anim == Anim::Fade ? progress : 1.0f;
  sevyn::Affine transform;
  if (anim == Anim::Slide)
    transform = sevyn::Affine::translate(0, (1 - progress) * (float)frame.size.height);

  const bool sheet = style == Style::PageSheet || style == Style::FormSheet;
  if (sheet) {
    // System dim outside the sheet, fading with the presentation.
    sevyn::DrawOp dim;
    dim.kind = sevyn::DrawOp::Kind::Rect;
    dim.x = 0;
    dim.y = 0;
    dim.w = (float)surface.width;
    dim.h = (float)surface.height;
    dim.color = 0x00000066;
    dim.opacity = progress;
    dim.nodeId = (int)tag; // blocks touches to the app beneath
    ops.push_back(dim);
  } else if (!transparent) {
    // Opaque presentation: the JS container paints white /
    // backdropColor, but guarantee coverage under it.
    sevyn::DrawOp fill;
    fill.kind = sevyn::DrawOp::Kind::Rect;
    fill.x = (float)frame.origin.x;
    fill.y = (float)frame.origin.y;
    fill.w = (float)frame.size.width;
    fill.h = (float)frame.size.height;
    fill.color = 0xffffffff;
    fill.opacity = opacity;
    fill.transform = transform;
    fill.nodeId = (int)tag;
    ops.push_back(fill);
  }
  // Clip to the presentation frame (sheet corners round).
  sevyn::DrawOp clip;
  clip.kind = sevyn::DrawOp::Kind::PushClip;
  clip.x = (float)frame.origin.x;
  clip.y = (float)frame.origin.y;
  clip.w = (float)frame.size.width;
  clip.h = (float)frame.size.height;
  clip.radius = sheet ? 12 : 0;
  clip.opacity = opacity;
  clip.transform = transform;
  ops.push_back(clip);
  for (auto child : it->second.children)
    emitNode(child, ops, (float)frame.origin.x, (float)frame.origin.y,
             opacity, transform, true);
  sevyn::DrawOp pop;
  pop.kind = sevyn::DrawOp::Kind::PopClip;
  pop.opacity = opacity;
  pop.transform = transform;
  ops.push_back(pop);
}

std::vector<sevyn::DrawOp> SevynMount::buildOps(uint32_t& bg) const {
  std::vector<sevyn::DrawOp> ops;
  bg = kDefaultBg;
  auto root = views_.find(rootTag_);
  if (root == views_.end())
    return ops;
  // The present background is the app root View's backgroundColor
  // (the hello bundle's #f9fafb) — the surface's clear color, the
  // same role bg plays in the reconciler's Sevyn.present(ops, bg).
  if (!root->second.children.empty()) {
    auto first = views_.find(root->second.children[0]);
    if (first != views_.end()) {
      auto* props =
          dynamic_cast<const facebook::react::BaseViewProps*>(first->second.view.props.get());
      if (props != nullptr && props->backgroundColor) {
        uint32_t rgba = colorToRgba(*props->backgroundColor);
        if (((rgba >> 0) & 0xff) != 0)
          bg = rgba;
      }
    }
  }
  for (auto child : root->second.children)
    emitNode(child, ops, 0, 0, 1, sevyn::Affine{}, true);
  std::vector<facebook::react::Tag> modals;
  collectModals(rootTag_, modals);
  for (auto tag : modals)
    emitModal(tag, ops);
  return ops;
}

float SevynMount::measureTextWidth(const std::string& text, float fontSize,
                                   bool bold,
                                   const std::string& family) const {
  if (textLayoutManager_ == nullptr || text.empty())
    return 0;
  return textLayoutManager_->measureTextWidth(text, fontSize, bold, family);
}

// --- Scroll physics helpers (Track A, reconciler parity) ---
// RefreshControl rubber-band: displayed pull past 64 resists.
float refreshDisplayedPull(float rawPull) {
  float raw = std::max(0.0f, rawPull);
  if (raw <= 64.0f)
    return raw;
  return std::min(110.0f, 64.0f + (raw - 64.0f) * 0.35f);
}
// Snap resting offset: snapToOffsets > snapToInterval >
// pagingEnabled, alignment for interval, free edges when
// snapToStart/End are false, and the advance-one-point rule
// for a gesture that would snap back to its start.
float snapScrollTarget(
    const facebook::react::BaseScrollViewProps* props,
    float offset,
    float viewport,
    float maxOffset,
    float fromOffset,
    float delta) {
  auto clampOffset = [&](float v) {
    return std::max(0.0f, std::min(maxOffset, v));
  };
  float clamped = clampOffset(offset);
  if (props == nullptr || maxOffset <= 0)
    return clamped;
  std::vector<float> points;
  if (!props->snapToOffsets.empty()) {
    std::vector<float> provided;
    for (float v : props->snapToOffsets)
      provided.push_back(clampOffset(v));
    std::sort(provided.begin(), provided.end());
    if (!props->snapToStart && clamped < provided.front())
      return clamped;
    if (!props->snapToEnd && clamped > provided.back())
      return clamped;
    points = provided;
    if (props->snapToStart)
      points.push_back(0);
    if (props->snapToEnd)
      points.push_back(maxOffset);
  } else {
    float interval = props->snapToInterval > 0
        ? (float)props->snapToInterval
        : (props->pagingEnabled && viewport > 0 ? viewport : 0);
    if (interval <= 0)
      return clamped;
    float base = 0;
    if (interval == (float)props->snapToInterval) {
      using Align = facebook::react::ScrollViewSnapToAlignment;
      if (props->snapToAlignment == Align::Center)
        base = -(viewport - interval) / 2;
      else if (props->snapToAlignment == Align::End)
        base = -(viewport - interval);
    }
    points = {0, maxOffset};
    for (float anchor : {clamped, clampOffset(fromOffset)}) {
      int k0 = (int)std::lround((anchor - base) / interval);
      for (int k = k0 - 2; k <= k0 + 2; k++)
        if (k >= 0)
          points.push_back(clampOffset(k * interval + base));
    }
  }
  std::sort(points.begin(), points.end());
  points.erase(std::unique(points.begin(), points.end()), points.end());
  float nearest = points.front();
  for (float point : points)
    if (std::abs(point - clamped) < std::abs(nearest - clamped))
      nearest = point;
  float from = clampOffset(fromOffset);
  if (delta > 0 && clamped > from && nearest <= from) {
    for (float point : points)
      if (point > from)
        return point;
  }
  if (delta < 0 && clamped < from && nearest >= from) {
    float prev = nearest;
    for (float point : points)
      if (point < from)
        prev = point;
    return prev;
  }
  return nearest;
}

// Fix 1 — ScrollView in Fabric (see sevyn-mount.h). The offset lives
// host-side in scrollOffsets_; emitNode reads it when it paints a
// ScrollView's children, scrollAt/scrollByTag write it on a gesture.
facebook::react::Point SevynMount::scrollOffsetFor(facebook::react::Tag tag) const {
  auto it = scrollOffsets_.find(tag);
  if (it == scrollOffsets_.end())
    return facebook::react::Point{0, 0};
  return it->second;
}

void SevynMount::accumulateContentSize(
    facebook::react::Tag tag,
    float originX,
    float originY,
    float& maxX,
    float& maxY) const {
  auto it = views_.find(tag);
  if (it == views_.end())
    return;
  for (auto childTag : it->second.children) {
    auto child = views_.find(childTag);
    if (child == views_.end())
      continue;
    const auto& frame = child->second.view.layoutMetrics.frame;
    float childX = originX + (float)frame.origin.x;
    float childY = originY + (float)frame.origin.y;
    maxX = std::max(maxX, childX + (float)frame.size.width);
    maxY = std::max(maxY, childY + (float)frame.size.height);
    // A nested ScrollView bounds its own content (see the header),
    // so its subtree does not extend the outer content size.
    if (!nameIs(child->second.view.componentName, "ScrollView"))
      accumulateContentSize(childTag, childX, childY, maxX, maxY);
  }
}

facebook::react::Size SevynMount::contentSizeFor(facebook::react::Tag tag) const {
  auto cached = contentSizeCache_.find(tag);
  if (cached != contentSizeCache_.end())
    return cached->second;
  float maxX = 0, maxY = 0;
  accumulateContentSize(tag, 0, 0, maxX, maxY);
  facebook::react::Size size{maxX, maxY};
  contentSizeCache_[tag] = size;
  return size;
}

bool SevynMount::scrollByTag(facebook::react::Tag tag, float dx, float dy) {
  auto it = views_.find(tag);
  if (it == views_.end())
    return false;
  const auto& view = it->second.view;
  if (!nameIs(view.componentName, "ScrollView"))
    return false;
  const auto& frame = view.layoutMetrics.frame;
  // The horizontal prop decides the axis (see the header): a
  // vertical ScrollView ignores dx, a horizontal one ignores dy —
  // so a wheel gesture over a vertical list never scrolls it
  // sideways, and scrollAt can fall through to an outer scroller.
  auto* props =
      dynamic_cast<const facebook::react::BaseScrollViewProps*>(view.props.get());
  bool horizontal = props != nullptr && props->horizontal;
  float dX = horizontal ? dx : 0;
  float dY = horizontal ? 0 : dy;
  if (dX == 0 && dY == 0)
    return false;
  auto content = contentSizeFor(tag);
  float maxX = std::max(0.0f, (float)content.width - (float)frame.size.width);
  float maxY = std::max(0.0f, (float)content.height - (float)frame.size.height);
  auto offset = scrollOffsetFor(tag);
  float rawX = offset.x + dX;
  float rawY = offset.y + dY;
  float newX = std::clamp(rawX, 0.0f, maxX);
  float newY = std::clamp(rawY, 0.0f, maxY);
  // Edge bounce: overscroll past an edge displays damped
  // (momentum springs it back) when bounces is not false.
  bool bounces = props == nullptr || props->bounces;
  if (bounces && (rawX != newX || rawY != newY)) {
    auto damp = [](float raw, float edge) {
      float over = raw - edge;
      return edge + (over > 0 ? 1.0f : -1.0f) *
          std::min(60.0f, std::abs(over) * 0.35f);
    };
    if (rawX != newX)
      newX = damp(rawX, rawX < 0 ? 0.0f : maxX);
    // Top overscroll belongs to RefreshControl when one is
    // mounted (pull accumulation below), not to bounce.
    if (rawY != newY &&
        !(rawY < 0 && refreshControlForScroll(tag) != 0))
      newY = damp(rawY, rawY < 0 ? 0.0f : maxY);
  }
  if (newX == offset.x && newY == offset.y) {
    // Pull-to-refresh: overscroll past the top of a vertical
    // ScrollView with a RefreshControl accumulates instead of
    // scrolling (the reconciler's pull-past-64 rule). At 64px
    // the native refreshing flag sets and onRefresh fires once;
    // JS keeps it refreshing through the controlled prop (or
    // rejects it via setNativeRefreshing). The burst bookkeeping
    // runs so the header resets when the gesture goes idle.
    if (!horizontal && dY < 0 && offset.y == 0) {
      facebook::react::Tag controlTag = refreshControlForScroll(tag);
      auto controlIt = views_.find(controlTag);
      if (controlTag != 0 && controlIt != views_.end()) {
        auto* controlProps = dynamic_cast<const SevynControlProps*>(
            controlIt->second.view.props.get());
        if (controlProps != nullptr && controlProps->enabled &&
            !refreshEffective(controlTag, *controlProps)) {
          float pull = refreshPull_[tag] + (-dY);
          auto now = std::chrono::steady_clock::now();
          auto burst = scrollBursts_.find(tag);
          if (burst != scrollBursts_.end() &&
              now - burst->second > std::chrono::milliseconds(120))
            endScrollBurst(tag);
          scrollBursts_[tag] = now;
          if (pull >= 64.0f) {
            refreshPull_[tag] = pull;
            RefreshState& state = refreshStates_[controlTag];
            state.nativeRefreshing = true;
            state.hasNative = true;
            logLine(
                "FABRIC refresh tag=%d scrollTag=%d pull=%.0f",
                (int)controlTag, (int)tag, (double)pull);
            if (auto* emitter =
                    dynamic_cast<const SevynControlEventEmitter*>(
                        controlIt->second.view.eventEmitter.get()))
              emitter->onRefresh();
          } else {
            refreshPull_[tag] = pull;
          }
          return true; // header paint changed: caller re-presents
        }
      }
    }
    return false;
  }
  if (dY > 0 && refreshPull_[tag] > 0 && offset.y <= 0)
    refreshPull_[tag] = std::max(0.0f, refreshPull_[tag] - dY);
  scrollOffsets_[tag] = facebook::react::Point{newX, newY};
  // onScroll, with the same metrics a platform sends:
  // contentOffset + contentSize + layoutMeasurement (containerSize)
  // + zoomScale. The emitter is the mounted view's own — dispatching
  // it puts the event on the EventQueue the host's beat flushes into
  // JS, the same path the TextInput emitters use from dispatchPointer.
  auto* emitter = dynamic_cast<const facebook::react::ScrollViewEventEmitter*>(
      view.eventEmitter.get());
  if (emitter != nullptr) {
    auto metrics =
        scrollMetrics(facebook::react::Point{newX, newY}, content, frame);
    // Burst bookkeeping: a delta after >120ms idle closes the
    // previous burst first (the tick may not have run), then this
    // delta opens a new one with onScrollBeginDrag.
    auto now = std::chrono::steady_clock::now();
    auto burst = scrollBursts_.find(tag);
    if (burst != scrollBursts_.end() &&
        now - burst->second > std::chrono::milliseconds(120))
      endScrollBurst(tag);
    float axisDelta = horizontal ? dX : dY;
    float axisStart = horizontal ? offset.x : offset.y;
    auto physIt = scrollPhysics_.find(tag);
    if (physIt == scrollPhysics_.end() || physIt->second.phase != 0) {
      ScrollPhysics phys;
      phys.phase = 0;
      phys.startOffset = axisStart;
      phys.lastT = now;
      scrollPhysics_[tag] = phys;
      physIt = scrollPhysics_.find(tag);
      emitter->onScrollBeginDrag(metrics);
    } else {
      double dt = std::chrono::duration<double, std::milli>(
                      now - physIt->second.lastT)
                      .count();
      float sample = axisDelta / (float)std::max(16.0, dt);
      physIt->second.velocity =
          physIt->second.velocity * 0.6f + sample * 0.4f;
      physIt->second.lastT = now;
    }
    physIt->second.totalDelta += axisDelta;
    scrollBursts_[tag] = now;
    // Honor scrollEventThrottle: coalesce JS onScroll events
    // (the offset + present above already landed). A throttle
    // of 0 keeps RN's fire-per-delta behaviour; the final
    // position is always delivered by endDrag/momentumEnd.
    float throttleMs = props != nullptr ? (float)props->scrollEventThrottle : 0;
    auto lastEvent = lastScrollEvent_.find(tag);
    if (throttleMs <= 0 || lastEvent == lastScrollEvent_.end() ||
        now - lastEvent->second >=
            std::chrono::milliseconds((long long)throttleMs)) {
      lastScrollEvent_[tag] = now;
      emitter->onScroll(metrics);
    }
  }
  logLine("FABRIC scroll tag=%d offset=%.0f,%.0f content=%.0fx%.0f", (int)tag,
          (double)newX, (double)newY, (double)content.width, (double)content.height);
  return true;
}


void SevynMount::emitScrollEvent(facebook::react::Tag tag) {
  auto it = views_.find(tag);
  if (it == views_.end())
    return;
  const auto& view = it->second.view;
  auto* emitter = dynamic_cast<const facebook::react::ScrollViewEventEmitter*>(
      view.eventEmitter.get());
  if (emitter == nullptr)
    return;
  emitter->onScroll(scrollMetrics(
      scrollOffsetFor(tag), contentSizeFor(tag), view.layoutMetrics.frame));
}

bool SevynMount::scrollToTag(
    facebook::react::Tag tag, float x, float y, bool animated) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !nameIs(it->second.view.componentName, "ScrollView"))
    return false;
  const auto& frame = it->second.view.layoutMetrics.frame;
  auto content = contentSizeFor(tag);
  float maxX = std::max(0.0f, (float)content.width - (float)frame.size.width);
  float maxY = std::max(0.0f, (float)content.height - (float)frame.size.height);
  scrollPhysics_.erase(tag);
  scrollBursts_.erase(tag);
  auto before = scrollOffsetFor(tag);
  facebook::react::Point target{
      std::clamp(x, 0.0f, maxX), std::clamp(y, 0.0f, maxY)};
  scrollOffsets_[tag] = target;
  // Fire even when unchanged: JS pin confirmation (initialPin)
  // waits for a host onScroll at the pinned offset.
  emitScrollEvent(tag);
  logLine(
      "FABRIC scrollTo tag=%d offset=%.0f,%.0f content=%.0fx%.0f animated=%d",
      (int)tag, (double)target.x, (double)target.y, (double)content.width,
      (double)content.height, animated ? 1 : 0);
  return target.x != before.x || target.y != before.y;
}

bool SevynMount::scrollToEndTag(facebook::react::Tag tag, bool animated) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !nameIs(it->second.view.componentName, "ScrollView"))
    return false;
  auto* props = dynamic_cast<const facebook::react::BaseScrollViewProps*>(
      it->second.view.props.get());
  bool horizontal = props != nullptr && props->horizontal;
  auto content = contentSizeFor(tag);
  // scrollToTag clamps, so the raw content extent is the end.
  return scrollToTag(
      tag, horizontal ? (float)content.width : scrollOffsetFor(tag).x,
      horizontal ? scrollOffsetFor(tag).y : (float)content.height, animated);
}

void SevynMount::collectDescendantOrigins(
    facebook::react::Tag tag,
    float originX,
    float originY,
    int depth,
    std::vector<std::pair<facebook::react::Tag, facebook::react::Point>>& out,
    std::vector<int>& depths) const {
  auto it = views_.find(tag);
  if (it == views_.end())
    return;
  for (auto childTag : it->second.children) {
    auto child = views_.find(childTag);
    if (child == views_.end())
      continue;
    const auto& frame = child->second.view.layoutMetrics.frame;
    float childX = originX + (float)frame.origin.x;
    float childY = originY + (float)frame.origin.y;
    out.emplace_back(childTag, facebook::react::Point{childX, childY});
    depths.push_back(depth);
    if (!nameIs(child->second.view.componentName, "ScrollView"))
      collectDescendantOrigins(childTag, childX, childY, depth + 1, out, depths);
  }
}

std::vector<SevynMount::ScrollAnchor> SevynMount::snapshotScrollAnchors() const {
  std::vector<ScrollAnchor> anchors;
  for (const auto& [tag, mounted] : views_) {
    if (!nameIs(mounted.view.componentName, "ScrollView"))
      continue;
    auto* props = dynamic_cast<const facebook::react::BaseScrollViewProps*>(
        mounted.view.props.get());
    if (props == nullptr || !props->maintainVisibleContentPosition.has_value())
      continue;
    const bool horizontal = props->horizontal;
    const auto& frame = mounted.view.layoutMetrics.frame;
    auto content = contentSizeFor(tag);
    float contentAxis = horizontal ? (float)content.width : (float)content.height;
    float frameAxis =
        horizontal ? (float)frame.size.width : (float)frame.size.height;
    auto offsetPoint = scrollOffsetFor(tag);
    float offset = horizontal ? offsetPoint.x : offsetPoint.y;
    float threshold = 64.0f;
    const auto& mvcp = props->maintainVisibleContentPosition.value();
    if (mvcp.autoscrollToTopThreshold.has_value())
      threshold = std::max(threshold, (float)mvcp.autoscrollToTopThreshold.value());
    ScrollAnchor anchor;
    anchor.tag = tag;
    anchor.offset = offset;
    anchor.content = contentAxis;
    anchor.horizontal = horizontal;
    // Near-bottom only once real content exists: an empty mount
    // (async history) is JS's initial pin to make, not a host yank
    // of a list that merely starts short.
    anchor.nearBottom =
        contentAxis > 0 && contentAxis - (offset + frameAxis) <= threshold;
    std::vector<std::pair<facebook::react::Tag, facebook::react::Point>> origins;
    std::vector<int> depths;
    collectDescendantOrigins(tag, 0, 0, 0, origins, depths);
    // Anchor cell: first descendant deeper than the content
    // container at/after the viewport top (the container itself
    // and spacer Views at origin 0 would report no shift on
    // prepend); fall back to any descendant, then none.
    for (int pass = 0; pass < 2 && anchor.anchorTag == 0; pass++) {
      float best = std::numeric_limits<float>::max();
      for (size_t i = 0; i < origins.size(); i++) {
        if (pass == 0 && depths[i] < 1)
          continue;
        float origin = horizontal ? origins[i].second.x : origins[i].second.y;
        if (origin >= offset - 0.5f && origin < best) {
          best = origin;
          anchor.anchorTag = origins[i].first;
          anchor.anchorOrigin = origin;
        }
      }
    }
    anchors.push_back(anchor);
  }
  return anchors;
}

void SevynMount::applyScrollAnchors(const std::vector<ScrollAnchor>& anchors) {
  for (const auto& anchor : anchors) {
    auto it = views_.find(anchor.tag);
    if (it == views_.end() ||
        !nameIs(it->second.view.componentName, "ScrollView"))
      continue;
    const auto& frame = it->second.view.layoutMetrics.frame;
    auto content = contentSizeFor(anchor.tag);
    float contentAxis =
        anchor.horizontal ? (float)content.width : (float)content.height;
    float frameAxis = anchor.horizontal ? (float)frame.size.width
                                        : (float)frame.size.height;
    if (std::abs(contentAxis - anchor.content) < 0.5f)
      continue; // content did not move; nothing to anchor
    auto current = scrollOffsetFor(anchor.tag);
    float targetAxis;
    if (anchor.nearBottom) {
      targetAxis = std::max(0.0f, contentAxis - frameAxis);
    } else if (anchor.anchorTag != 0) {
      std::vector<std::pair<facebook::react::Tag, facebook::react::Point>> origins;
      std::vector<int> depths;
      collectDescendantOrigins(anchor.tag, 0, 0, 0, origins, depths);
      float newOrigin = anchor.anchorOrigin;
      bool found = false;
      for (const auto& [childTag, origin] : origins) {
        if (childTag == anchor.anchorTag) {
          newOrigin = anchor.horizontal ? origin.x : origin.y;
          found = true;
          break;
        }
      }
      if (!found)
        continue; // anchor unmounted (window moved): JS absolute scroll covers it
      targetAxis = anchor.offset + (newOrigin - anchor.anchorOrigin);
    } else {
      continue;
    }
    float maxAxis = std::max(0.0f, contentAxis - frameAxis);
    targetAxis = std::clamp(targetAxis, 0.0f, maxAxis);
    float currentAxis = anchor.horizontal ? current.x : current.y;
    if (std::abs(targetAxis - currentAxis) < 0.5f)
      continue;
    if (anchor.horizontal)
      current.x = targetAxis;
    else
      current.y = targetAxis;
    scrollOffsets_[anchor.tag] = current;
    emitScrollEvent(anchor.tag);
    logLine(
        "FABRIC scroll-anchor tag=%d offset=%.0f content=%.0f nearBottom=%d",
        (int)anchor.tag, (double)targetAxis, (double)contentAxis,
        anchor.nearBottom ? 1 : 0);
  }
}

void SevynMount::endScrollBurst(facebook::react::Tag tag) {
  if (scrollBursts_.erase(tag) == 0)
    return;
  auto it = views_.find(tag);
  if (it == views_.end()) {
    scrollPhysics_.erase(tag);
    return;
  }
  const auto& view = it->second.view;
  auto* emitter = dynamic_cast<const facebook::react::ScrollViewEventEmitter*>(
      view.eventEmitter.get());
  auto physIt = scrollPhysics_.find(tag);
  ScrollPhysics phys = physIt != scrollPhysics_.end() ? physIt->second
                                                       : ScrollPhysics{};
  auto* props =
      dynamic_cast<const facebook::react::BaseScrollViewProps*>(view.props.get());
  bool horizontal = props != nullptr && props->horizontal;
  const auto& frame = view.layoutMetrics.frame;
  auto content = contentSizeFor(tag);
  float viewport = horizontal ? (float)frame.size.width
                              : (float)frame.size.height;
  float maxOffset = std::max(
      0.0f,
      (horizontal ? (float)content.width : (float)content.height) - viewport);
  auto offset = scrollOffsetFor(tag);
  float axisOffset = horizontal ? offset.x : offset.y;
  // Projected resting offset through decelerationRate
  // (per-ms retention; RN normal 0.998 / fast 0.99 arrive as
  // the numeric prop), travel capped at one viewport.
  float rate = props != nullptr ? (float)props->decelerationRate : 0.998f;
  rate = std::max(0.9f, std::min(0.9999f, rate));
  float lambda = -std::log(rate);
  float projected = axisOffset + phys.velocity / lambda;
  projected = std::max(
      axisOffset - viewport, std::min(axisOffset + viewport, projected));
  float target = snapScrollTarget(
      props, projected, viewport, maxOffset, phys.startOffset,
      phys.totalDelta);
  target = std::max(0.0f, std::min(maxOffset, target));
  bool hasSnap = props != nullptr &&
      (props->pagingEnabled || props->snapToInterval > 0 ||
       !props->snapToOffsets.empty());
  bool overscrolled = axisOffset < 0 || axisOffset > maxOffset;
  if (!hasSnap && std::abs(phys.velocity) < 0.05f && !overscrolled)
    target = std::max(0.0f, std::min(maxOffset, axisOffset));
  if (emitter != nullptr) {
    auto metrics = scrollMetrics(offset, content, frame);
    facebook::react::ScrollEndDragEvent endDrag(metrics);
    endDrag.targetContentOffset = horizontal
        ? facebook::react::Point{target, offset.y}
        : facebook::react::Point{offset.x, target};
    endDrag.velocity = horizontal
        ? facebook::react::Point{phys.velocity * 1000.0f, 0}
        : facebook::react::Point{0, phys.velocity * 1000.0f};
    emitter->onScrollEndDrag(endDrag);
    emitter->onMomentumScrollBegin(metrics);
  }
  if (std::abs(target - axisOffset) < 0.5f) {
    if (horizontal)
      scrollOffsets_[tag] = facebook::react::Point{target, offset.y};
    else
      scrollOffsets_[tag] = facebook::react::Point{offset.x, target};
    scrollPhysics_.erase(tag);
    if (emitter != nullptr)
      emitter->onMomentumScrollEnd(
          scrollMetrics(scrollOffsetFor(tag), content, frame));
    return;
  }
  phys.phase = 1;
  phys.target = target;
  phys.lastStepT = std::chrono::steady_clock::now();
  scrollPhysics_[tag] = phys;
  logLine(
      "FABRIC momentum tag=%d from=%.0f target=%.0f velocity=%.2f",
      (int)tag, (double)axisOffset, (double)target,
      (double)phys.velocity);
}

bool SevynMount::tickScrollEvents() {
  bool changed = false;
  auto now = std::chrono::steady_clock::now();
  std::vector<facebook::react::Tag> idle;
  for (const auto& [tag, last] : scrollBursts_) {
    if (now - last > std::chrono::milliseconds(120))
      idle.push_back(tag);
  }
  for (auto tag : idle) {
    endScrollBurst(tag);
    changed = true;
  }
  // Momentum glide steps.
  std::vector<facebook::react::Tag> finished;
  for (auto& [tag, phys] : scrollPhysics_) {
    if (phys.phase != 1)
      continue;
    auto it = views_.find(tag);
    if (it == views_.end()) {
      finished.push_back(tag);
      continue;
    }
    const auto& view = it->second.view;
    auto* props = dynamic_cast<const facebook::react::BaseScrollViewProps*>(
        view.props.get());
    bool horizontal = props != nullptr && props->horizontal;
    float rate = props != nullptr ? (float)props->decelerationRate : 0.998f;
    rate = std::max(0.9f, std::min(0.9999f, rate));
    float tau = std::max(40.0f, std::min(400.0f, 0.024f / -std::log(rate)));
    double dt = std::chrono::duration<double, std::milli>(now - phys.lastStepT)
                    .count();
    phys.lastStepT = now;
    dt = std::max(1.0, std::min(50.0, dt));
    auto offset = scrollOffsetFor(tag);
    float axisOffset = horizontal ? offset.x : offset.y;
    float remaining = phys.target - axisOffset;
    float next = std::abs(remaining) < 0.5f
        ? phys.target
        : axisOffset + remaining * (1.0f - std::exp(-(float)dt / tau));
    if (horizontal)
      scrollOffsets_[tag] = facebook::react::Point{next, offset.y};
    else
      scrollOffsets_[tag] = facebook::react::Point{offset.x, next};
    changed = true;
    auto* emitter =
        dynamic_cast<const facebook::react::ScrollViewEventEmitter*>(
            view.eventEmitter.get());
    if (emitter != nullptr) {
      auto metrics = scrollMetrics(
          scrollOffsetFor(tag), contentSizeFor(tag),
          view.layoutMetrics.frame);
      emitter->onScroll(metrics);
      if (next == phys.target)
        emitter->onMomentumScrollEnd(metrics);
    }
    if (next == phys.target)
      finished.push_back(tag);
  }
  for (auto tag : finished)
    scrollPhysics_.erase(tag);
  // Refresh spring: pull decays closed when the gesture is idle
  // and refreshing has ended (held while refreshing).
  std::vector<facebook::react::Tag> springDone;
  for (auto& [tag, pull] : refreshPull_) {
    if (pull <= 0)
      continue;
    if (scrollBursts_.find(tag) != scrollBursts_.end())
      continue; // gesture still active
    facebook::react::Tag controlTag = refreshControlForScroll(tag);
    auto controlIt = views_.find(controlTag);
    bool refreshing = false;
    if (controlTag != 0 && controlIt != views_.end()) {
      auto* controlProps = dynamic_cast<const SevynControlProps*>(
          controlIt->second.view.props.get());
      refreshing =
          controlProps != nullptr && refreshEffective(controlTag, *controlProps);
    }
    if (refreshing)
      continue;
    pull *= 0.65f;
    if (pull <= 0.5f) {
      pull = 0;
      springDone.push_back(tag);
    }
    changed = true;
  }
  for (auto tag : springDone)
    refreshPull_.erase(tag);
  return changed;
}


// --- Core controls (sevyn-controls.h) ---------------------------

void SevynMount::syncControlProps(const facebook::react::ShadowView& view) {
  auto* props = dynamic_cast<const SevynControlProps*>(view.props.get());
  if (props == nullptr)
    return;
  if (isSwitchComponentName(view.componentName)) {
    // AndroidSwitch spells the controlled value `on`.
    bool propsValue = nameIs(view.componentName, "AndroidSwitch")
        ? props->on
        : props->switchValue;
    SwitchState& state = switchStates_[view.tag];
    if (!state.hasProps)
      logLine(
          "FABRIC mount switch tag=%d value=%d disabled=%d", (int)view.tag,
          propsValue ? 1 : 0, props->disabled ? 1 : 0);
    if (!state.hasProps || state.lastPropsValue != propsValue) {
      // A real props change is JS taking the value back (or
      // setting it programmatically): the native override dies.
      state.hasNative = false;
      state.lastPropsValue = propsValue;
      state.hasProps = true;
    }
  } else if (isActivityIndicatorComponentName(view.componentName)) {
    if (activityLogged_.insert(view.tag).second)
      logLine(
          "FABRIC mount activity tag=%d animating=%d size=%s",
          (int)view.tag, props->animating ? 1 : 0, props->size.c_str());
  } else if (isRefreshControlComponentName(view.componentName)) {
    RefreshState& state = refreshStates_[view.tag];
    if (!state.hasProps ||
        state.lastPropsRefreshing != props->refreshing) {
      state.hasNative = false;
      state.lastPropsRefreshing = props->refreshing;
      state.hasProps = true;
    }
  } else if (isDrawerLayoutComponentName(view.componentName)) {
    bool first = drawerStates_.find(view.tag) == drawerStates_.end();
    DrawerState& state = drawerStates_[view.tag];
    if (first) {
      // locked-open starts open; everything else closed.
      if (props->drawerLockMode == "locked-open") {
        state.fraction = 1;
        state.target = 1;
        state.opened = true;
      }
      logLine(
          "FABRIC mount drawer tag=%d position=%s lock=%s width=%.0f",
          (int)view.tag, props->drawerPosition.c_str(),
          props->drawerLockMode.c_str(), props->drawerWidth);
    }
    if (!state.hasLockMode || state.lastLockMode != props->drawerLockMode) {
      bool transition = state.hasLockMode;
      state.hasLockMode = true;
      state.lastLockMode = props->drawerLockMode;
      // A lock-mode change forces the drawer to the locked state
      // (animated, events on settle); unlocking leaves it where
      // it is. The initial mount above already applied it.
      if (transition && !state.dragging &&
          (props->drawerLockMode == "locked-open" ||
           props->drawerLockMode == "locked-closed")) {
        state.target =
            props->drawerLockMode == "locked-open" ? 1.0f : 0.0f;
        state.animating = true;
        state.lastTick = std::chrono::steady_clock::now();
        logLine(
            "FABRIC drawer tag=%d lock=%s target=%.0f", (int)view.tag,
            props->drawerLockMode.c_str(), (double)state.target);
      }
    }
  } else if (isProgressBarComponentName(view.componentName)) {
    if (activityLogged_.insert(view.tag).second)
      logLine(
          "FABRIC mount progress tag=%d style=%s indeterminate=%d "
          "progress=%.2f animating=%d",
          (int)view.tag, props->styleAttr.c_str(),
          props->indeterminate ? 1 : 0, props->progress,
          props->animating ? 1 : 0);
  } else if (isInputAccessoryComponentName(view.componentName)) {
    if (activityLogged_.insert(view.tag).second)
      logLine("FABRIC mount inputAccessory tag=%d", (int)view.tag);
  } else if (isDebuggingOverlayComponentName(view.componentName)) {
    if (activityLogged_.insert(view.tag).second)
      logLine("FABRIC mount debuggingOverlay tag=%d", (int)view.tag);
  } else if (isVirtualViewComponentName(view.componentName)) {
    if (virtualViewModes_.find(view.tag) == virtualViewModes_.end()) {
      virtualViewModes_[view.tag] = props->initialHidden ? 2 : -1;
      logLine(
          "FABRIC mount virtualView tag=%d initialHidden=%d renderState=%d",
          (int)view.tag, props->initialHidden ? 1 : 0, props->renderState);
    }
  }
}

bool SevynMount::switchEffectiveValue(
    facebook::react::Tag tag, const SevynControlProps& props) const {
  auto it = switchStates_.find(tag);
  if (it != switchStates_.end() && it->second.hasNative)
    return it->second.nativeValue;
  return props.switchValue || props.on;
}

bool SevynMount::refreshEffective(
    facebook::react::Tag tag, const SevynControlProps& props) const {
  auto it = refreshStates_.find(tag);
  if (it != refreshStates_.end() && it->second.hasNative)
    return it->second.nativeRefreshing;
  return props.refreshing;
}

bool SevynMount::switchTap(facebook::react::Tag tag) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !isSwitchComponentName(it->second.view.componentName))
    return false;
  auto* props =
      dynamic_cast<const SevynControlProps*>(it->second.view.props.get());
  if (props == nullptr || props->disabled || !props->enabled)
    return false;
  bool next = !switchEffectiveValue(tag, *props);
  SwitchState& state = switchStates_[tag];
  state.nativeValue = next;
  state.hasNative = true;
  logLine("FABRIC switch tag=%d value=%d", (int)tag, next ? 1 : 0);
  if (auto* emitter = dynamic_cast<const SevynControlEventEmitter*>(
          it->second.view.eventEmitter.get()))
    emitter->onSwitchChange(next, (int)tag);
  return true;
}

bool SevynMount::switchDrag(facebook::react::Tag tag, int phase, float x) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !isSwitchComponentName(it->second.view.componentName))
    return false;
  auto* props =
      dynamic_cast<const SevynControlProps*>(it->second.view.props.get());
  if (props == nullptr || props->disabled || !props->enabled)
    return false;
  float rectX = 0, rectY = 0, rectW = 0, rectH = 0;
  if (!frameRectFor(tag, &rectX, &rectY, &rectW, &rectH) || rectW <= 0)
    return false;
  SwitchState& state = switchStates_[tag];
  auto fractionAt = [&](float surfaceX) {
    float thumbD = std::max(0.0f, rectH - 4);
    float travel = std::max(1.0f, rectW - thumbD - 4);
    float f = (surfaceX - rectX - 2 - thumbD / 2) / travel;
    return std::max(0.0f, std::min(1.0f, f));
  };
  auto now = std::chrono::steady_clock::now();
  if (phase == 0) {
    state.dragging = true;
    state.dragMoved = false;
    state.dragFraction = switchEffectiveValue(tag, *props) ? 1.0f : 0.0f;
    state.dragStartX = state.dragLastX = x;
    state.dragVx = 0;
    state.dragLastT = now;
    return true;
  }
  if (!state.dragging)
    return false;
  if (phase == 1) {
    double dt = std::chrono::duration<double, std::milli>(now - state.dragLastT).count();
    if (dt > 0)
      state.dragVx = (x - state.dragLastX) / (float)dt;
    state.dragLastX = x;
    state.dragLastT = now;
    if (std::abs(x - state.dragStartX) > 4)
      state.dragMoved = true;
    if (state.dragMoved)
      state.dragFraction = fractionAt(x);
    return true;
  }
  bool moved = state.dragMoved;
  float vx = state.dragVx;
  float fraction = fractionAt(x);
  state.dragging = false;
  state.dragMoved = false;
  if (phase == 3)
    return true; // cancel: thumb returns, nothing fires
  bool current = switchEffectiveValue(tag, *props);
  bool settled = !moved ? !current
      : (std::abs(vx) > 0.3f ? vx > 0 : fraction >= 0.5f);
  if (settled == current) {
    logLine("FABRIC switch drag tag=%d settled=%d (no change)", (int)tag,
            settled ? 1 : 0);
    return true;
  }
  state.nativeValue = settled;
  state.hasNative = true;
  logLine("FABRIC switch drag tag=%d value=%d", (int)tag, settled ? 1 : 0);
  if (auto* emitter = dynamic_cast<const SevynControlEventEmitter*>(
          it->second.view.eventEmitter.get()))
    emitter->onSwitchChange(settled, (int)tag);
  return true;
}

bool SevynMount::setSwitchNativeValue(facebook::react::Tag tag, bool value) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !isSwitchComponentName(it->second.view.componentName))
    return false;
  SwitchState& state = switchStates_[tag];
  state.nativeValue = value;
  state.hasNative = true;
  logLine(
      "FABRIC switch setValue tag=%d value=%d", (int)tag, value ? 1 : 0);
  return true;
}

bool SevynMount::setNativeRefreshing(
    facebook::react::Tag tag, bool refreshing) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !isRefreshControlComponentName(it->second.view.componentName))
    return false;
  RefreshState& state = refreshStates_[tag];
  state.nativeRefreshing = refreshing;
  state.hasNative = true;
  logLine(
      "FABRIC refresh setNativeRefreshing tag=%d refreshing=%d", (int)tag,
      refreshing ? 1 : 0);
  return true;
}

bool SevynMount::setDrawerOpen(facebook::react::Tag tag, bool open) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !isDrawerLayoutComponentName(it->second.view.componentName))
    return false;
  DrawerState& state = drawerStates_[tag];
  state.target = open ? 1.0f : 0.0f;
  state.animating = state.fraction != state.target;
  state.lastTick = std::chrono::steady_clock::now();
  logLine(
      "FABRIC drawer tag=%d %s fraction=%.2f", (int)tag,
      open ? "openDrawer" : "closeDrawer", (double)state.fraction);
  if (auto* emitter = dynamic_cast<const SevynControlEventEmitter*>(
          it->second.view.eventEmitter.get()))
    emitter->onDrawerStateChanged(state.animating ? 2 : 0);
  return true;
}

namespace {
// Nav width the paint walk uses: the nav child's laid-out width,
// else the drawerWidth prop, else 280 — clamped to the frame.
float drawerNavWidth(
    const SevynControlProps& props, float frameW, float navChildW) {
  float navW = props.drawerWidth > 0 ? (float)props.drawerWidth : 280.0f;
  if (navChildW > 0)
    navW = navChildW;
  return std::max(1.0f, std::min(navW, frameW > 0 ? frameW : navW));
}
} // namespace

facebook::react::Tag SevynMount::drawerGestureTagAt(float x, float y) const {
  facebook::react::Tag best = 0;
  float bestArea = 0;
  for (const auto& [tag, mounted] : views_) {
    if (!isDrawerLayoutComponentName(mounted.view.componentName))
      continue;
    auto* props =
        dynamic_cast<const SevynControlProps*>(mounted.view.props.get());
    if (props == nullptr || props->drawerLockMode == "locked-open" ||
        props->drawerLockMode == "locked-closed")
      continue;
    float rectX = 0, rectY = 0, rectW = 0, rectH = 0;
    if (!frameRectFor(tag, &rectX, &rectY, &rectW, &rectH) || rectW <= 0 ||
        rectH <= 0)
      continue;
    if (x < rectX || x >= rectX + rectW || y < rectY || y >= rectY + rectH)
      continue;
    auto stateIt = drawerStates_.find(tag);
    float fraction = stateIt == drawerStates_.end()
        ? 0
        : stateIt->second.fraction;
    bool right = props->drawerPosition == "right";
    bool claim = false;
    if (fraction <= 0.01f) {
      // Closed: only the edge strip claims, so content presses
      // away from the edge keep their stream.
      claim = right ? x >= rectX + rectW - 24 : x <= rectX + 24;
    } else {
      // Open: the scrim claims (tap closes, drag follows); the
      // nav itself keeps its children's presses.
      float navChildW = 0;
      if (mounted.children.size() > 1) {
        auto navIt = views_.find(mounted.children[1]);
        if (navIt != views_.end())
          navChildW =
              (float)navIt->second.view.layoutMetrics.frame.size.width;
      }
      float navW = drawerNavWidth(*props, rectW, navChildW);
      float navVisible = navW * fraction;
      claim = right ? x < rectX + rectW - navVisible
                    : x > rectX + navVisible;
    }
    // Nested drawers: the smallest claiming frame wins.
    float area = rectW * rectH;
    if (claim && (best == 0 || area < bestArea)) {
      best = tag;
      bestArea = area;
    }
  }
  return best;
}

bool SevynMount::drawerDrag(
    facebook::react::Tag tag, int phase, float x, float y) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !isDrawerLayoutComponentName(it->second.view.componentName))
    return false;
  auto* props =
      dynamic_cast<const SevynControlProps*>(it->second.view.props.get());
  if (props == nullptr || props->drawerLockMode == "locked-open" ||
      props->drawerLockMode == "locked-closed")
    return false;
  float rectX = 0, rectY = 0, rectW = 0, rectH = 0;
  if (!frameRectFor(tag, &rectX, &rectY, &rectW, &rectH) || rectW <= 0)
    return false;
  float navChildW = 0;
  if (it->second.children.size() > 1) {
    auto navIt = views_.find(it->second.children[1]);
    if (navIt != views_.end())
      navChildW =
          (float)navIt->second.view.layoutMetrics.frame.size.width;
  }
  float navW = drawerNavWidth(*props, rectW, navChildW);
  bool right = props->drawerPosition == "right";
  DrawerState& state = drawerStates_[tag];
  const auto* emitter = dynamic_cast<const SevynControlEventEmitter*>(
      it->second.view.eventEmitter.get());
  auto now = std::chrono::steady_clock::now();
  if (phase == 0) {
    if (drawerGestureTagAt(x, y) != tag)
      return false;
    state.dragging = true;
    state.dragMoved = false;
    state.animating = false; // the finger owns the fraction now
    state.dragStartX = state.dragLastX = x;
    state.dragStartFraction = state.fraction;
    state.dragVx = 0;
    state.dragLastT = now;
    logLine(
        "FABRIC drawer gesture tag=%d begin x=%.0f fraction=%.2f",
        (int)tag, (double)x, (double)state.fraction);
    if (emitter != nullptr)
      emitter->onDrawerStateChanged(1); // Dragging
    return true;
  }
  if (!state.dragging)
    return false;
  if (phase == 1) {
    double dtMs =
        std::chrono::duration<double, std::milli>(now - state.dragLastT)
            .count();
    if (dtMs > 0)
      state.dragVx = (x - state.dragLastX) / (float)dtMs;
    state.dragLastX = x;
    state.dragLastT = now;
    if (std::abs(x - state.dragStartX) > 2)
      state.dragMoved = true;
    float delta = (right ? state.dragStartX - x : x - state.dragStartX) /
        navW;
    float next = std::max(
        0.0f, std::min(1.0f, state.dragStartFraction + delta));
    if (next != state.fraction) {
      state.fraction = next;
      if (emitter != nullptr)
        emitter->onDrawerSlide(state.fraction);
    }
    return true;
  }
  // End / cancel: settle. A scrim tap (open, no move) closes; an
  // edge tap (closed, no move) stays closed; a drag settles by
  // flick direction, else the midpoint. tickControls animates
  // the remainder and fires state/open/close on settle.
  bool moved = state.dragMoved;
  float vx = state.dragVx;
  state.dragging = false;
  state.dragMoved = false;
  float openVelocity = right ? -vx : vx; // px/ms toward open
  if (phase == 3)
    state.target = state.fraction >= 0.5f ? 1.0f : 0.0f;
  else if (!moved)
    state.target = state.dragStartFraction > 0.01f ? 0.0f : 0.0f;
  else if (std::abs(openVelocity) > 0.3f)
    state.target = openVelocity > 0 ? 1.0f : 0.0f;
  else
    state.target = state.fraction >= 0.5f ? 1.0f : 0.0f;
  state.animating = true;
  state.lastTick = now;
  logLine(
      "FABRIC drawer gesture tag=%d %s fraction=%.2f target=%.0f",
      (int)tag, phase == 3 ? "cancel" : "end", (double)state.fraction,
      (double)state.target);
  if (emitter != nullptr)
    emitter->onDrawerStateChanged(2); // Settling
  return true;
}

bool SevynMount::setOverlayHighlights(
    facebook::react::Tag tag, std::vector<OverlayRect> rects) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !isDebuggingOverlayComponentName(it->second.view.componentName))
    return false;
  logLine(
      "FABRIC overlay tag=%d highlights=%zu", (int)tag, rects.size());
  overlayHighlights_[tag] = std::move(rects);
  return true;
}

bool SevynMount::clearOverlayHighlights(facebook::react::Tag tag) {
  auto it = views_.find(tag);
  if (it == views_.end() ||
      !isDebuggingOverlayComponentName(it->second.view.componentName))
    return false;
  overlayHighlights_.erase(tag);
  logLine("FABRIC overlay tag=%d cleared", (int)tag);
  return true;
}

void SevynMount::setSafeAreaInsets(
    float top, float right, float bottom, float left) {
  if (std::getenv("SEVYN_SAFE_AREA_INSETS") != nullptr)
    return; // probe override wins
  safeAreaTop_ = top;
  safeAreaRight_ = right;
  safeAreaBottom_ = bottom;
  safeAreaLeft_ = left;
}

bool SevynMount::tickColorScheme() {
  bool dark = dynamicColorDarkScheme();
  if (!schemeKnown_) {
    schemeKnown_ = true;
    lastDarkScheme_ = dark;
    return false;
  }
  if (dark == lastDarkScheme_)
    return false;
  lastDarkScheme_ = dark;
  if (!hasDynamicColors())
    return false;
  logLine("FABRIC colorScheme flip dark=%d (paint-time recolour)",
          dark ? 1 : 0);
  return true;
}

void SevynMount::evaluateVirtualViews() {
  auto rootIt = views_.find(rootTag_);
  if (rootIt == views_.end())
    return;
  float surfaceW = (float)rootIt->second.view.layoutMetrics.frame.size.width;
  float surfaceH =
      (float)rootIt->second.view.layoutMetrics.frame.size.height;
  if (surfaceW <= 0 || surfaceH <= 0)
    return;
  // Collect first: firing an event can queue JS work, never mutate
  // views_ synchronously, but iterating a snapshot is safer.
  std::vector<facebook::react::Tag> tags;
  for (const auto& [tag, mounted] : views_)
    if (isVirtualViewComponentName(mounted.view.componentName))
      tags.push_back(tag);
  for (auto tag : tags) {
    float x = 0, y = 0, w = 0, h = 0;
    if (!frameRectFor(tag, &x, &y, &w, &h))
      continue;
    auto intersects = [&](float ex, float ey, float ew, float eh) {
      return x < ex + ew && x + w > ex && y < ey + eh && y + h > ey;
    };
    int mode = intersects(0, 0, surfaceW, surfaceH)
        ? 0
        : (intersects(-surfaceW, -surfaceH, surfaceW * 3, surfaceH * 3)
               ? 1
               : 2);
    auto modeIt = virtualViewModes_.find(tag);
    int last = modeIt == virtualViewModes_.end() ? -1 : modeIt->second;
    if (mode == last)
      continue;
    virtualViewModes_[tag] = mode;
    auto it = views_.find(tag);
    if (it == views_.end())
      continue;
    logLine(
        "FABRIC virtualView tag=%d mode=%d rect=%.0f,%.0f %.0fx%.0f",
        (int)tag, mode, (double)x, (double)y, (double)w, (double)h);
    if (auto* emitter = dynamic_cast<const SevynControlEventEmitter*>(
            it->second.view.eventEmitter.get()))
      emitter->onVirtualViewModeChange(
          mode, x, y, w, h, 0, 0, surfaceW, surfaceH);
  }
}

bool SevynMount::tickControls() {
  // Drawer animation advances on the tick (events fire here, on
  // the JS thread, before the beat flushes them).
  bool drawerMoved = false;
  auto now = std::chrono::steady_clock::now();
  for (auto& [tag, state] : drawerStates_) {
    if (!state.animating)
      continue;
    double dtMs =
        std::chrono::duration<double, std::milli>(now - state.lastTick)
            .count();
    state.lastTick = now;
    float step = (float)(dtMs / 250.0); // full travel ~250ms
    if (state.target > state.fraction)
      state.fraction = std::min(state.target, state.fraction + step);
    else
      state.fraction = std::max(state.target, state.fraction - step);
    drawerMoved = true;
    auto it = views_.find(tag);
    const auto* emitter = it == views_.end()
        ? nullptr
        : dynamic_cast<const SevynControlEventEmitter*>(
              it->second.view.eventEmitter.get());
    if (emitter != nullptr)
      emitter->onDrawerSlide(state.fraction);
    if (state.fraction == state.target) {
      state.animating = false;
      if (emitter != nullptr) {
        emitter->onDrawerStateChanged(0);
        if (state.target == 1 && !state.opened) {
          state.opened = true;
          emitter->onDrawerOpen();
        } else if (state.target == 0 && state.opened) {
          state.opened = false;
          emitter->onDrawerClose();
        }
      }
      logLine(
          "FABRIC drawer tag=%d settled fraction=%.2f", (int)tag,
          (double)state.fraction);
    }
  }
  // Scroll offsets move VirtualView frames without a commit.
  evaluateVirtualViews();
  bool spinning = drawerMoved;
  for (const auto& [tag, mounted] : views_) {
    if (spinning)
      break;
    auto* props =
        dynamic_cast<const SevynControlProps*>(mounted.view.props.get());
    if (props == nullptr)
      continue;
    if (isActivityIndicatorComponentName(mounted.view.componentName) &&
        props->animating)
      spinning = true;
    else if (
        isProgressBarComponentName(mounted.view.componentName) &&
        props->animating && props->indeterminate)
      spinning = true;
    else if (
        isRefreshControlComponentName(mounted.view.componentName) &&
        refreshEffective(tag, *props))
      spinning = true;
  }
  if (!spinning)
    return false;
  if (now - lastControlTick_ < std::chrono::milliseconds(80))
    return drawerMoved;
  lastControlTick_ = now;
  return true;
}

facebook::react::Tag SevynMount::parentTagOf(
    facebook::react::Tag tag) const {
  for (const auto& [parent, mounted] : views_) {
    for (auto child : mounted.children) {
      if (child == tag)
        return parent;
    }
  }
  return 0;
}

facebook::react::Tag SevynMount::refreshControlForScroll(
    facebook::react::Tag scrollTag) const {
  auto it = views_.find(scrollTag);
  if (it == views_.end())
    return 0;
  // iOS shape: PullToRefreshView is a ScrollView child.
  for (auto child : it->second.children) {
    auto childIt = views_.find(child);
    if (childIt != views_.end() &&
        isRefreshControlComponentName(childIt->second.view.componentName))
      return child;
  }
  // Android shape: AndroidSwipeRefreshLayout wraps the ScrollView.
  facebook::react::Tag parent = parentTagOf(scrollTag);
  auto parentIt = views_.find(parent);
  if (parentIt != views_.end() &&
      isRefreshControlComponentName(parentIt->second.view.componentName))
    return parent;
  return 0;
}

void SevynMount::emitRefreshHeader(
    facebook::react::Tag scrollTag,
    float absX,
    float absY,
    float width,
    std::vector<sevyn::DrawOp>& ops) const {
  facebook::react::Tag controlTag = refreshControlForScroll(scrollTag);
  if (controlTag == 0)
    return;
  auto it = views_.find(controlTag);
  if (it == views_.end())
    return;
  auto* props =
      dynamic_cast<const SevynControlProps*>(it->second.view.props.get());
  if (props == nullptr)
    return;
  bool refreshing = refreshEffective(controlTag, *props);
  float pull = 0;
  auto pullIt = refreshPull_.find(scrollTag);
  if (pullIt != refreshPull_.end())
    pull = pullIt->second;
  if (!refreshing && pull <= 0)
    return;
  float progress =
      refreshing ? 1.0f : std::min(1.0f, refreshDisplayedPull(pull) / 64.0f);
  uint32_t tint = pickColor(
      props->tintColor,
      props->colors.empty() ? facebook::react::SharedColor{}
                            : props->colors.front(),
      0x8e8e93ff);
  float cy = absY + (float)props->progressViewOffset + 18;
  int phase = refreshing ? spinnerPhaseNow()
                         : (int)(progress * 7.99f);
  emitSpinnerDots(
      ops, absX + width / 2, cy, 24, tint, phase, progress);
  if (!props->title.empty()) {
    sevyn::DrawOp op;
    op.kind = sevyn::DrawOp::Kind::Text;
    op.x = absX;
    op.y = cy + 16;
    op.w = width;
    op.h = 18;
    op.text = props->title;
    op.fontSize = 13;
    op.align = 1;
    uint32_t titleColor =
        pickColor(props->titleColor, facebook::react::SharedColor{},
                  0x8e8e93ff);
    uint32_t a =
        (uint32_t)std::lround((float)(titleColor & 0xff) * progress);
    op.color = (titleColor & 0xffffff00u) | a;
    op.nodeId = -1;
    ops.push_back(op);
  }
}

// Image load events: attach the observer when an Image mounts
// with a new request. Live sources paint from SHM and never
// complete a request — no load cycle fires for them (named
// limit); an empty/invalid source fires nothing either, as on
// iOS a sourceless ImageView stays silent.
void SevynMount::syncImageLoad(const facebook::react::ShadowView& view) {
  if (!nameIs(view.componentName, "Image"))
    return;
  auto* concreteState = dynamic_cast<
      const facebook::react::ConcreteState<facebook::react::ImageState>*>(
      view.state.get());
  if (concreteState == nullptr)
    return;
  const auto& imageState = concreteState->getData();
  facebook::react::ImageSource source = imageState.getImageSource();
  if (source.uri.empty() ||
      source.type == facebook::react::ImageSource::Type::Invalid) {
    imageLoadCoordinators_.erase(view.tag);
    liveImageLoadUri_.erase(view.tag);
    return;
  }
  if (SevynImageManager::isLiveSource(source.uri)) {
    // Live SHM source: frames paint from shared memory; the load
    // cycle fires once per source change (start -> load -> end),
    // matching a decoded image's cycle.
    auto it = liveImageLoadUri_.find(view.tag);
    if (it != liveImageLoadUri_.end() && it->second == source.uri)
      return;
    liveImageLoadUri_[view.tag] = source.uri;
    imageLoadCoordinators_.erase(view.tag);
    auto emitter =
        std::dynamic_pointer_cast<const facebook::react::ImageEventEmitter>(
            view.eventEmitter);
    if (emitter == nullptr)
      return;
    logLine("FABRIC image loadStart tag=%d uri=%s (live)", (int)view.tag,
            source.uri.c_str());
    emitter->onLoadStart();
    emitter->onLoad(source);
    emitter->onLoadEnd();
    return;
  }
  liveImageLoadUri_.erase(view.tag);
  auto coordinator =
      imageState.getImageRequest().getSharedObserverCoordinator();
  auto it = imageLoadCoordinators_.find(view.tag);
  if (it != imageLoadCoordinators_.end() && it->second == coordinator)
    return; // same request already observed: no second load cycle
  imageLoadCoordinators_[view.tag] = coordinator;
  auto emitter =
      std::dynamic_pointer_cast<const facebook::react::ImageEventEmitter>(
          view.eventEmitter);
  if (emitter == nullptr)
    return;
  logLine(
      "FABRIC image loadStart tag=%d uri=%s", (int)view.tag,
      source.uri.c_str());
  emitter->onLoadStart();
  coordinator->addObserver(
      std::make_shared<SevynImageLoadObserver>(emitter, source, view.tag));
}

void SevynMount::collectScrollViewsAtPoint(
    facebook::react::Tag tag,
    float x,
    float y,
    float offsetX,
    float offsetY,
    std::vector<ScrollTarget>& chain) const {
  auto it = views_.find(tag);
  if (it == views_.end())
    return;
  const auto& view = it->second.view;
  // Modal subtrees are collected only via scrollAt's modal path
  // (presentation-frame origin), never at their in-parent origin.
  if (isModalComponentName(view.componentName))
    return;
  const auto& frame = view.layoutMetrics.frame;
  float absX = offsetX + (float)frame.origin.x;
  float absY = offsetY + (float)frame.origin.y;
  const bool inside = x >= absX && y >= absY &&
      x < absX + (float)frame.size.width &&
      y < absY + (float)frame.size.height;
  if (nameIs(view.componentName, "ScrollView")) {
    // Outside the frame the clipped children cannot be hit, so this
    // subtree is skipped.
    if (!inside)
      return;
    chain.push_back(ScrollTarget{tag, false});
    auto offset = scrollOffsetFor(tag);
    for (auto child : it->second.children)
      collectScrollViewsAtPoint(child, x, y, absX - offset.x, absY - offset.y, chain);
    return;
  }
  // A multiline TextInput is its own scroll container (Notes
  // scroll fix): collect it when the point is inside its frame.
  // It is a leaf, so no children to walk either way.
  if (isTextInputComponentName(view.componentName)) {
    auto* props = dynamic_cast<const facebook::react::BaseTextInputProps*>(
        view.props.get());
    if (inside && props != nullptr && props->multiline)
      chain.push_back(ScrollTarget{tag, true});
    return;
  }
  for (auto child : it->second.children)
    collectScrollViewsAtPoint(child, x, y, absX, absY, chain);
}

bool SevynMount::scrollTextInputByTag(facebook::react::Tag tag, float dy) {
  if (dy == 0)
    return false;
  auto maxIt = textInputMaxScroll_.find(tag);
  float maxOffset = maxIt == textInputMaxScroll_.end() ? 0 : maxIt->second;
  float before = 0;
  auto offIt = textInputScrollOffsets_.find(tag);
  if (offIt != textInputScrollOffsets_.end())
    before = offIt->second;
  float after = applyScrollDelta(before, dy, maxOffset);
  if (after == before)
    return false; // at the edge: enclosing ScrollView gets it
  textInputScrollOffsets_[tag] = after;
  // onScroll with platform metrics, like a ScrollView's.
  auto viewIt = views_.find(tag);
  if (viewIt != views_.end()) {
    auto* emitter =
        dynamic_cast<const facebook::react::TextInputEventEmitter*>(
            viewIt->second.view.eventEmitter.get());
    if (emitter != nullptr) {
      const auto& frame = viewIt->second.view.layoutMetrics.frame;
      facebook::react::TextInputEventEmitter::Metrics metrics;
      metrics.contentOffset = facebook::react::Point{0, after};
      metrics.contentSize = facebook::react::Size{
          (facebook::react::Float)frame.size.width,
          (facebook::react::Float)(frame.size.height + maxOffset)};
      metrics.containerSize = frame.size;
      metrics.layoutMeasurement = frame.size;
      metrics.zoomScale = 1;
      metrics.target = tag;
      emitter->onScroll(metrics);
    }
  }
  logLine("FABRIC textinput scroll tag=%d offset=%.0f max=%.0f", (int)tag,
          (double)after, (double)maxOffset);
  return true;
}

std::optional<size_t> SevynMount::textInputLineMove(
    facebook::react::Tag tag, size_t cursorCp, int deltaLines) const {
  auto it = textInputWrappedLinesCp_.find(tag);
  if (it == textInputWrappedLinesCp_.end() || it->second.empty())
    return std::nullopt;
  const auto& lines = it->second;
  size_t current = 0;
  for (size_t i = 0; i < lines.size(); i++) {
    if (lines[i].first <= cursorCp) current = i;
    else break;
  }
  long target = (long)current + deltaLines;
  target = std::clamp(target, 0L, (long)lines.size() - 1);
  size_t column = cursorCp - lines[current].first;
  size_t lineLen = lines[(size_t)target].second - lines[(size_t)target].first;
  return lines[(size_t)target].first + std::min(column, lineLen);
}

std::optional<size_t> SevynMount::textInputOffsetAtPoint(
    facebook::react::Tag tag, float x, float y) const {
  auto it = textInputPaintGeom_.find(tag);
  if (it == textInputPaintGeom_.end() || it->second.lines.empty() ||
      it->second.lineHeight <= 0)
    return std::nullopt;
  const auto& g = it->second;
  long li = (long)std::floor((y - g.topY + g.offset) / g.lineHeight);
  li = std::clamp(li, 0L, (long)g.lines.size() - 1);
  size_t start = g.lines[(size_t)li].first;
  size_t end = g.lines[(size_t)li].second;
  float relX = x - g.textX;
  if (relX <= 0)
    return start;
  // Nearest code-point boundary by measured prefix width.
  size_t best = start;
  float bestDist = relX;
  size_t pos = start;
  while (pos < end) {
    size_t next = utf8NextCodePoint(g.shownText, pos);
    if (next > end) next = end;
    float w = measureTextWidth(
        g.shownText.substr(start, next - start), g.fontSize, g.bold, g.family);
    float d = std::fabs(w - relX);
    if (d < bestDist) { bestDist = d; best = next; }
    if (w > relX) break;
    pos = next;
  }
  return best;
}

bool SevynMount::scrollAt(float x, float y, float dx, float dy) {
  std::vector<ScrollTarget> chain;
  // A presenting modal blocks scrolling the app beneath: collect
  // only inside the topmost modal, at its presentation origin.
  std::vector<facebook::react::Tag> modals;
  collectModals(rootTag_, modals);
  bool modalPresenting = false;
  for (auto tagIt = modals.rbegin(); tagIt != modals.rend(); ++tagIt) {
    auto state = modalStates_.find(*tagIt);
    if (state == modalStates_.end() || !state->second.presenting)
      continue;
    modalPresenting = true;
    auto view = views_.find(*tagIt);
    if (view != views_.end()) {
      auto* props = dynamic_cast<const facebook::react::ModalHostViewProps*>(
          view->second.view.props.get());
      const auto frame = modalPresentationFrame(
          props != nullptr ? props->presentationStyle
                           : facebook::react::ModalHostViewPresentationStyle::FullScreen,
          modalSurfaceSize());
      for (auto child : view->second.children)
        collectScrollViewsAtPoint(child, x, y, (float)frame.origin.x,
                                  (float)frame.origin.y, chain);
    }
    break;
  }
  if (!modalPresenting)
    collectScrollViewsAtPoint(rootTag_, x, y, 0, 0, chain);
  // Innermost first (see the header): a multiline field under the
  // point scrolls its own text before any enclosing ScrollView,
  // and falls through at its edge.
  for (auto it = chain.rbegin(); it != chain.rend(); ++it) {
    bool moved = it->isTextInput ? scrollTextInputByTag(it->tag, dy)
                                 : scrollByTag(it->tag, dx, dy);
    if (moved)
      return true;
  }
  return false;
}

// Pressables hit-test fix (see sevyn-mount.h). The walk mirrors
// emitNode's paint accumulation exactly — same absolute origins, same
// ScrollView clip + offset subtraction — so the view a tap resolves
// to is the view painted under the point. The pointerEvents /
// overflow rules mirror the vendored LayoutableShadowNode::
// findNodeAtPoint (canBeTouchTarget / canChildrenBeTouchTarget and
// the overflow-frame recursion), and the self rect is expanded by
// hitSlop, which the vendored walk leaves to the platform.
facebook::react::Tag SevynMount::hitTest(float x, float y) const {
  // A presenting modal blocks the app beneath: only the topmost
  // modal subtree is hit-testable. Its paint origin is the
  // presentation frame, so offset by (frame - layout origin).
  std::vector<facebook::react::Tag> modals;
  collectModals(rootTag_, modals);
  for (auto tagIt = modals.rbegin(); tagIt != modals.rend(); ++tagIt) {
    auto state = modalStates_.find(*tagIt);
    if (state == modalStates_.end() || !state->second.presenting)
      continue;
    auto view = views_.find(*tagIt);
    if (view == views_.end())
      continue;
    auto* props = dynamic_cast<const facebook::react::ModalHostViewProps*>(
        view->second.view.props.get());
    const auto frame = modalPresentationFrame(
        props != nullptr ? props->presentationStyle
                         : facebook::react::ModalHostViewPresentationStyle::FullScreen,
        modalSurfaceSize());
    const auto& layout = view->second.view.layoutMetrics.frame;
    facebook::react::Tag hit = hitTestNode(
        *tagIt, x, y, (float)frame.origin.x - (float)layout.origin.x,
        (float)frame.origin.y - (float)layout.origin.y);
    // Inside the surface but outside every modal child: the modal
    // itself is the target (touch blocking), never the app beneath.
    return hit != 0 ? hit : *tagIt;
  }
  return hitTestNode(rootTag_, x, y, 0, 0);
}

bool SevynMount::frameRectFor(
    facebook::react::Tag tag, float* x, float* y, float* width,
    float* height) const {
  return frameRectNode(tag, rootTag_, 0, 0, x, y, width, height);
}

bool SevynMount::frameRectNode(
    facebook::react::Tag wanted,
    facebook::react::Tag tag,
    float offsetX,
    float offsetY,
    float* x,
    float* y,
    float* width,
    float* height) const {
  auto it = views_.find(tag);
  if (it == views_.end())
    return false;
  const auto& view = it->second.view;
  const auto& frame = view.layoutMetrics.frame;
  const float absX = offsetX + (float)frame.origin.x;
  const float absY = offsetY + (float)frame.origin.y;
  if (tag == wanted) {
    if (x) *x = absX;
    if (y) *y = absY;
    if (width) *width = (float)frame.size.width;
    if (height) *height = (float)frame.size.height;
    return true;
  }
  float childOffsetX = absX;
  float childOffsetY = absY;
  if (nameIs(view.componentName, "ScrollView")) {
    auto offset = scrollOffsetFor(tag);
    childOffsetX -= offset.x;
    childOffsetY -= offset.y;
  }
  for (auto child : it->second.children) {
    if (frameRectNode(wanted, child, childOffsetX, childOffsetY, x, y, width,
                      height))
      return true;
  }
  return false;
}

facebook::react::Tag SevynMount::hitTestNode(
    facebook::react::Tag tag,
    float x,
    float y,
    float offsetX,
    float offsetY,
    sevyn::Affine inheritedTransform) const {
  auto it = views_.find(tag);
  if (it == views_.end())
    return 0;
  const auto& view = it->second.view;
  if (view.layoutMetrics.displayType == facebook::react::DisplayType::None)
    return 0;
  const auto& frame = view.layoutMetrics.frame;
  const float absX = offsetX + (float)frame.origin.x;
  const float absY = offsetY + (float)frame.origin.y;
  const float width = (float)frame.size.width;
  const float height = (float)frame.size.height;
  const bool isRoot = nameIs(view.componentName, "Root");
  const bool isScrollView = nameIs(view.componentName, "ScrollView");
  // Opacity/transform: (x, y) arrives in SCREEN space; the frame
  // tests below run in layout space, so inverse-map the point
  // through this node's effective transform (the same composition
  // emitNode stamps on ops). Children get the original screen
  // point + this transform as inherited. A singular transform
  // (scale 0) hits nothing.
  float nodeOpacity = 1;
  sevyn::Affine nodeTransform = inheritedTransform;
  nodeOpacityTransform(view, absX, absY, 1, inheritedTransform,
                       nodeOpacity, nodeTransform);
  float lx = x, ly = y;
  if (!nodeTransform.isIdentity()) {
    sevyn::Affine inv;
    if (!nodeTransform.inverse(inv))
      return 0;
    inv.apply(x, y, lx, ly);
  }

  auto* props =
      dynamic_cast<const facebook::react::BaseViewProps*>(view.props.get());
  using PointerEventsMode = facebook::react::PointerEventsMode;
  const PointerEventsMode pointerEvents =
      props != nullptr ? props->pointerEvents : PointerEventsMode::Auto;
  if (!isRoot && pointerEvents == PointerEventsMode::None)
    return 0;
  const facebook::react::EdgeInsets hitSlop =
      props != nullptr ? props->hitSlop : facebook::react::EdgeInsets{0};
  const bool insideFrame =
      lx >= absX && lx < absX + width && ly >= absY && ly < absY + height;
  const bool insideSelf = lx >= absX - (float)hitSlop.left &&
      lx < absX + width + (float)hitSlop.right &&
      ly >= absY - (float)hitSlop.top &&
      ly < absY + height + (float)hitSlop.bottom;
  // The overflow frame: the frame expanded by however far children
  // overflow it (overflowInset is negative on an overflowing side —
  // LayoutMetrics::getOverflowFrame's arithmetic). Outside both the
  // self rect and the overflow frame, nothing in this subtree can
  // be under the point.
  const auto& overflow = view.layoutMetrics.overflowInset;
  const bool insideOverflow =
      lx >= absX + std::min(0.0f, (float)overflow.left) &&
      lx < absX + width - std::min(0.0f, (float)overflow.right) &&
      ly >= absY + std::min(0.0f, (float)overflow.top) &&
      ly < absY + height - std::min(0.0f, (float)overflow.bottom);
  if (!isRoot && !insideSelf && !insideOverflow)
    return 0;

  const bool canChildrenBeTarget = isRoot ||
      pointerEvents == PointerEventsMode::Auto ||
      pointerEvents == PointerEventsMode::BoxNone;
  // A ScrollView clips its children to its frame in paint, so a
  // point outside the frame cannot hit them even though the
  // overflow frame (the full scrolled content) contains it.
  if (canChildrenBeTarget && (!isScrollView || insideFrame)) {
    float childOffsetX = absX;
    float childOffsetY = absY;
    if (isScrollView) {
      auto offset = scrollOffsetFor(tag);
      childOffsetX -= offset.x;
      childOffsetY -= offset.y;
    }
    const auto& children = it->second.children;
    for (auto child = children.rbegin(); child != children.rend(); ++child) {
      facebook::react::Tag hit =
          hitTestNode(*child, x, y, childOffsetX, childOffsetY,
                      nodeTransform);
      if (hit != 0)
        return hit;
    }
  }

  // The Root and text leaves are never the target themselves (the
  // caller resolves a Paragraph hit up to its nearest View ancestor,
  // as it did for findNodeAtPoint hits).
  const bool canBeTarget = !isRoot &&
      !nameIs(view.componentName, "Text") &&
      !nameIs(view.componentName, "RawText") &&
      (pointerEvents == PointerEventsMode::Auto ||
       pointerEvents == PointerEventsMode::BoxOnly);
  return canBeTarget && insideSelf ? tag : 0;
}

void SevynMount::nodeOpacityTransform(
    const facebook::react::ShadowView& view,
    float absX,
    float absY,
    float inheritedOpacity,
    const sevyn::Affine& inheritedTransform,
    float& opacityOut,
    sevyn::Affine& transformOut) const {
  opacityOut = inheritedOpacity;
  transformOut = inheritedTransform;
  if (nameIs(view.componentName, "Root") ||
      nameIs(view.componentName, "Text") ||
      nameIs(view.componentName, "RawText"))
    return;
  auto* props =
      dynamic_cast<const facebook::react::BaseViewProps*>(view.props.get());
  auto overrideIt = animatedOverrides_.find(view.tag);
  const AnimatedOverride* override =
      overrideIt == animatedOverrides_.end() ? nullptr : &overrideIt->second;

  float ownOpacity = 1;
  if (override != nullptr && override->hasOpacity)
    ownOpacity = override->opacity;
  else if (props != nullptr)
    ownOpacity = (float)props->opacity;
  if (std::isnan(ownOpacity))
    ownOpacity = 1;
  opacityOut = inheritedOpacity * std::clamp(ownOpacity, 0.0f, 1.0f);

  const auto& frame = view.layoutMetrics.frame;
  const float fw = (float)frame.size.width;
  const float fh = (float)frame.size.height;
  sevyn::Affine local; // view-local transform, about-centre applied below
  bool haveLocal = false;
  if (override != nullptr && override->hasTransform) {
    haveLocal = true;
    for (const auto& op : override->transformOps) {
      sevyn::Affine step;
      switch (op.kind) {
        case AnimatedTransformOp::Kind::Translate:
          step = sevyn::Affine::translate(
              op.xPercent ? op.x * fw / 100.0f : op.x,
              op.yPercent ? op.y * fh / 100.0f : op.y);
          break;
        case AnimatedTransformOp::Kind::Scale:
          step = sevyn::Affine::scaleXY(op.x, op.y);
          break;
        case AnimatedTransformOp::Kind::Rotate:
          step = sevyn::Affine::rotate(op.angle);
          break;
        case AnimatedTransformOp::Kind::Skew:
          step.c = std::tan(op.x);
          step.b = std::tan(op.y);
          break;
        case AnimatedTransformOp::Kind::Matrix:
          step = op.matrix;
          break;
      }
      // RN list order: first entry is outermost ([{translate},
      // {scale}] translates the scaled view) — same accumulation
      // as BaseViewProps::resolveTransform.
      local = local.compose(step);
    }
    if (override->hasTransformOrigin) {
      float ox = override->originXPercent
          ? override->originX * fw / 100.0f
          : override->originX;
      float oy = override->originYPercent
          ? override->originY * fh / 100.0f
          : override->originY;
      float offX = ox - fw / 2, offY = oy - fh / 2;
      local = sevyn::Affine::translate(offX, offY)
                  .compose(local)
                  .compose(sevyn::Affine::translate(-offX, -offY));
    }
  } else if (props != nullptr && !props->transform.operations.empty()) {
    // Static transform (incl. Reanimated styles committed through
    // the shadow tree): resolveTransform folds operations +
    // transformOrigin into one matrix designed to act about the
    // frame centre. Column-major 4x4: a=m[0] b=m[1] c=m[4] d=m[5]
    // tx=m[12] ty=m[13]; the 2D affine drops z/perspective.
    auto resolved = props->resolveTransform(view.layoutMetrics);
    local.a = (float)resolved.matrix[0];
    local.b = (float)resolved.matrix[1];
    local.c = (float)resolved.matrix[4];
    local.d = (float)resolved.matrix[5];
    local.tx = (float)resolved.matrix[12];
    local.ty = (float)resolved.matrix[13];
    haveLocal = !local.isIdentity();
  }
  if (haveLocal && !local.isIdentity()) {
    const float cx = absX + fw / 2, cy = absY + fh / 2;
    sevyn::Affine aboutCentre = sevyn::Affine::translate(cx, cy)
                                    .compose(local)
                                    .compose(sevyn::Affine::translate(-cx, -cy));
    transformOut = inheritedTransform.compose(aboutCentre);
  }
}

void SevynMount::emitTextInput(
    const facebook::react::ShadowView& view,
    float absX,
    float absY,
    float radius,
    std::vector<sevyn::DrawOp>& ops) const {
  auto* textProps =
      dynamic_cast<const facebook::react::BaseTextInputProps*>(view.props.get());
  if (textProps == nullptr)
    return;
  const auto& frame = view.layoutMetrics.frame;
  if (frame.size.width <= 0 || frame.size.height <= 0)
    return;

  // Text + font: the shadow state's attributed string (built from
  // props.text at layout) is the JS-side text; fall back to the props
  // when the node was never laid out (no state yet).
  std::string stateText;
  float fontSize = 0;
  bool bold = false;
  std::string family;
  uint32_t color = 0x000000ff;
  auto* concreteState = dynamic_cast<
      const facebook::react::ConcreteState<facebook::react::TextInputState>*>(
      view.state.get());
  if (concreteState != nullptr &&
      concreteState->getData().attributedStringBox.getMode() ==
          facebook::react::AttributedStringBox::Mode::Value) {
    for (const auto& fragment :
         concreteState->getData().attributedStringBox.getValue().getFragments()) {
      stateText += fragment.string;
      fontSize = std::max(fontSize, fontSizeOf(fragment.textAttributes));
      bold = bold || isBold(fragment.textAttributes);
      if (family.empty())
        family = fragment.textAttributes.fontFamily;
      if (fragment.textAttributes.foregroundColor) {
        color = colorToRgba(*fragment.textAttributes.foregroundColor);
        break;
      }
    }
  }
  if (fontSize <= 0)
    fontSize = kDefaultFontSize;
  if (stateText.empty())
    stateText = textProps->text;

  // The session is the source of truth once the field has been
  // focused/edited (an uncontrolled input's props never change, so
  // its state text is forever the defaultValue).
  const TextInputSession* session = nullptr;
  if (textInputSessions_ != nullptr)
    session = textInputSessions_->sessionFor(view.tag);
  std::string realText = session != nullptr ? session->text : stateText;

  // Secure entry: bullets, one per code point (the caret math below
  // runs in code-point space, so bullet indices transfer directly).
  auto* sevynProps = dynamic_cast<const SevynTextInputProps*>(view.props.get());
  bool secure = sevynProps != nullptr && sevynProps->secureTextEntry;
  bool caretHidden = sevynProps != nullptr && sevynProps->caretHidden;
  std::string shownText = realText;
  if (secure) {
    shownText.clear();
    for (size_t i = 0, n = utf8CodePointCount(realText); i < n; ++i)
      shownText += "\xE2\x80\xA2"; // U+2022 BULLET
  }

  // Placeholder (no caret, no selection) when the field is empty.
  bool showingPlaceholder = false;
  if (shownText.empty() && !textProps->placeholder.empty()) {
    shownText = textProps->placeholder;
    color = textProps->placeholderTextColor
        ? colorToRgba(*textProps->placeholderTextColor)
        : 0x8e8e93ff; // iOS system gray
    showingPlaceholder = true;
  }

  // Geometry: single-line text is vertically centred in the content
  // frame (border + padding excluded).
  const auto contentFrame = view.layoutMetrics.getContentFrame();
  float lineHeight = fontSize * 1.25f;
  float textX = absX + (float)contentFrame.origin.x;
  float textY = absY + (float)contentFrame.origin.y +
      ((float)contentFrame.size.height - lineHeight) / 2;
  float contentW = (float)contentFrame.size.width;

  // Caret / selection in code-point space of the shown text. The
  // session stores byte offsets; the shown text is the same code
  // points (bullets for secure), so the indices transfer.
  bool focused = session != nullptr && textInputSessions_ != nullptr &&
      textInputSessions_->isFocused(view.tag) && !showingPlaceholder;
  size_t cursorCp = 0;
  size_t anchorCp = 0;
  if (focused) {
    cursorCp = utf8CodePointIndexForByteOffset(realText, session->cursor);
    anchorCp = utf8CodePointIndexForByteOffset(realText, session->anchor);
  }
  auto prefixWidth = [&](size_t cpCount) {
    if (cpCount == 0)
      return 0.0f;
    return measureTextWidth(
        shownText.substr(0, utf8ByteOffsetForCodePoint(shownText, cpCount)),
        fontSize, bold, family);
  };
  float cursorPrefixW = focused ? prefixWidth(cursorCp) : 0;
  // Horizontal scroll: the caret stays visible; the text shifts left
  // just far enough (recomputed per present — no stored scroll state).
  float scrollOffset = 0;
  if (focused && cursorPrefixW > contentW)
    scrollOffset = cursorPrefixW - contentW;

  // Clip the field's own content to its frame (a long line must not
  // paint outside the field), rounded by the field's border radius
  // so text never pokes past a pill-shaped input's corners.
  sevyn::DrawOp clip;
  clip.kind = sevyn::DrawOp::Kind::PushClip;
  clip.x = absX;
  clip.y = absY;
  clip.w = (float)frame.size.width;
  clip.h = (float)frame.size.height;
  clip.radius = radius;
  ops.push_back(clip);

  // Multiline (Notes scroll fix): wrap to the content width, paint
  // top-aligned, scroll vertically by the host-side offset
  // scrollAt writes (wheel/trackpad/drag/touch all land there).
  // Before this a multiline field rendered single-line, vertically
  // centred and clipped — content past the fold was unreachable.
  if (textProps->multiline) {
    const float viewH = (float)contentFrame.size.height;
    const float topY = absY + (float)contentFrame.origin.y;
    auto measure = [&](std::string_view s) {
      return measureTextWidth(std::string(s), fontSize, bold, family);
    };
    const auto lines = wrapMultilineText(shownText, contentW, measure);
    {
      auto& cpLines = textInputWrappedLinesCp_[view.tag];
      cpLines.clear();
      for (const auto& line : lines)
        cpLines.emplace_back(
            utf8CodePointIndexForByteOffset(shownText, line.start),
            utf8CodePointIndexForByteOffset(shownText, line.end));
    }
    const float maxOffset = maxScrollOffset(lines.size(), lineHeight, viewH);
    textInputMaxScroll_[view.tag] = maxOffset;
    float offset = clampScrollOffset(textInputScrollOffsets_[view.tag],
                                      maxOffset);
    // Caret-follow on typing/arrowing (caret or text changed since
    // the last paint), never on a wheel scroll — reading away from
    // the caret must stick. The mark updates every paint.
    if (focused && session != nullptr) {
      TextInputCaretMark mark;
      mark.cursor = session->cursor;
      mark.textSize = realText.size();
      mark.textHash = std::hash<std::string>{}(realText);
      auto markIt = textInputCaretMarks_.find(view.tag);
      bool caretMoved = markIt == textInputCaretMarks_.end() ||
          markIt->second.cursor != mark.cursor ||
          markIt->second.textSize != mark.textSize ||
          markIt->second.textHash != mark.textHash;
      textInputCaretMarks_[view.tag] = mark;
      if (caretMoved) {
        size_t caretByte = utf8ByteOffsetForCodePoint(shownText, cursorCp);
        offset = scrollOffsetToRevealCaret(
            offset, caretLineIndex(lines, caretByte), lineHeight, viewH,
            maxOffset);
      }
    }
    textInputScrollOffsets_[view.tag] = offset;
    {
      auto& g = textInputPaintGeom_[view.tag];
      g.textX = textX; g.topY = topY; g.lineHeight = lineHeight;
      g.offset = offset; g.fontSize = fontSize; g.bold = bold;
      g.family = family; g.multiline = true; g.shownText = shownText;
      g.lines.clear();
      for (const auto& line : lines) g.lines.emplace_back(line.start, line.end);
    }
    auto widthOf = [&](size_t from, size_t to) {
      if (to <= from) return 0.0f;
      return measureTextWidth(shownText.substr(from, to - from), fontSize,
                              bold, family);
    };
    // Selection highlight per wrapped line (behind the text).
    if (focused && anchorCp != cursorCp) {
      size_t lo = utf8ByteOffsetForCodePoint(
          shownText, std::min(anchorCp, cursorCp));
      size_t hi = utf8ByteOffsetForCodePoint(
          shownText, std::max(anchorCp, cursorCp));
      for (size_t li = 0; li < lines.size(); li++) {
        size_t selStart = std::max(lo, lines[li].start);
        size_t selEnd = std::min(hi, lines[li].end);
        if (selEnd <= selStart) continue;
        sevyn::DrawOp op;
        op.kind = sevyn::DrawOp::Kind::Rect;
        op.x = textX + widthOf(lines[li].start, selStart);
        op.y = topY + (float)li * lineHeight - offset;
        op.w = widthOf(selStart, selEnd);
        op.h = lineHeight;
        op.color = textProps->selectionColor
            ? colorToRgba(*textProps->selectionColor)
            : 0x007aff55;
        op.nodeId = -1;
        ops.push_back(op);
      }
    }
    // The wrapped lines (visible window only; the clip cuts the
    // partial lines at both edges).
    for (size_t li = 0; li < lines.size(); li++) {
      float y = topY + (float)li * lineHeight - offset;
      if (y + lineHeight < topY || y > topY + viewH) continue;
      size_t end = lines[li].end;
      while (end > lines[li].start && shownText[end - 1] == ' ') end--;
      if (end <= lines[li].start) continue;
      sevyn::DrawOp op;
      op.kind = sevyn::DrawOp::Kind::Text;
      op.x = textX;
      op.y = y;
      op.w = widthOf(lines[li].start, end);
      op.h = lineHeight;
      op.text = shownText.substr(lines[li].start, end - lines[li].start);
      op.fontSize = fontSize;
      op.fontBold = bold;
      op.fontFamily = family;
      op.color = color;
      op.align = 0;
      op.nodeId = -1;
      ops.push_back(op);
    }
    // Caret on its wrapped line.
    if (focused && !caretHidden) {
      size_t caretByte = utf8ByteOffsetForCodePoint(shownText, cursorCp);
      size_t li = caretLineIndex(lines, caretByte);
      size_t caretInLine = std::min(caretByte, lines[li].end);
      sevyn::DrawOp op;
      op.kind = sevyn::DrawOp::Kind::Rect;
      op.x = textX + widthOf(lines[li].start, caretInLine) - 1;
      op.y = topY + (float)li * lineHeight - offset;
      op.w = 2;
      op.h = lineHeight;
      op.color = textProps->cursorColor ? colorToRgba(*textProps->cursorColor)
                                        : 0x007affff;
      op.nodeId = -1;
      ops.push_back(op);
    }
    // Scrollbar thumb when content overflows: the affordance that
    // there is more below (and where you are in it).
    if (maxOffset > 0) {
      float contentH = (float)lines.size() * lineHeight;
      float thumbH = std::max(24.0f, viewH * viewH / contentH);
      float thumbY = topY + (viewH - thumbH) * (offset / maxOffset);
      sevyn::DrawOp op;
      op.kind = sevyn::DrawOp::Kind::Rect;
      op.x = absX + (float)frame.size.width - 6;
      op.y = thumbY;
      op.w = 4;
      op.h = thumbH;
      op.radius = 2;
      op.color = 0x8e8e9388;
      op.nodeId = -1;
      ops.push_back(op);
    }
    sevyn::DrawOp pop;
    pop.kind = sevyn::DrawOp::Kind::PopClip;
    ops.push_back(pop);
    return;
  }

  {
    auto& g = textInputPaintGeom_[view.tag];
    g.textX = textX - scrollOffset; g.topY = textY;
    g.lineHeight = lineHeight; g.offset = 0; g.fontSize = fontSize;
    g.bold = bold; g.family = family; g.multiline = false;
    g.shownText = shownText;
    g.lines = {{0, shownText.size()}};
  }
  // Selection highlight (behind the text).
  if (focused && anchorCp != cursorCp) {
    size_t lo = std::min(anchorCp, cursorCp);
    size_t hi = std::max(anchorCp, cursorCp);
    sevyn::DrawOp op;
    op.kind = sevyn::DrawOp::Kind::Rect;
    op.x = textX - scrollOffset + prefixWidth(lo);
    op.y = textY;
    op.w = prefixWidth(hi) - prefixWidth(lo);
    op.h = lineHeight;
    op.color = textProps->selectionColor
        ? colorToRgba(*textProps->selectionColor)
        : 0x007aff55; // iOS selection blue, translucent (the painter blends it)
    op.nodeId = -1;
    ops.push_back(op);
  }

  // The text itself.
  if (!shownText.empty()) {
    sevyn::DrawOp op;
    op.kind = sevyn::DrawOp::Kind::Text;
    op.x = textX - scrollOffset;
    op.y = textY;
    op.w = measureTextWidth(shownText, fontSize, bold, family);
    op.h = lineHeight;
    op.text = shownText;
    op.fontSize = fontSize;
    op.fontBold = bold;
    op.fontFamily = family;
    op.color = color;
    op.align = 0;
    op.nodeId = -1;
    ops.push_back(op);
  }

  // Caret (2px, full line height).
  if (focused && !caretHidden) {
    sevyn::DrawOp op;
    op.kind = sevyn::DrawOp::Kind::Rect;
    op.x = textX - scrollOffset + cursorPrefixW - 1;
    op.y = textY;
    op.w = 2;
    op.h = lineHeight;
    op.color = textProps->cursorColor ? colorToRgba(*textProps->cursorColor)
                                      : 0x007affff; // iOS caret blue
    op.nodeId = -1;
    ops.push_back(op);
  }

  sevyn::DrawOp pop;
  pop.kind = sevyn::DrawOp::Kind::PopClip;
  ops.push_back(pop);
}

void SevynMount::emitNode(
    facebook::react::Tag tag,
    std::vector<sevyn::DrawOp>& ops,
    float offsetX,
    float offsetY,
    float inheritedOpacity,
    sevyn::Affine inheritedTransform,
    bool skipModals,
    ClipRect cull) const {
  auto it = views_.find(tag);
  if (it == views_.end())
    return;
  const auto& view = it->second.view;
  if (skipModals && isModalComponentName(view.componentName))
    return;
  const auto& frame = view.layoutMetrics.frame;
  const std::string componentName =
      view.componentName == nullptr ? "" : view.componentName;
  // Absolute origin: the frame origin is relative to the mounted
  // parent (see the header), so add the accumulated offset. Every
  // op this node emits — and every child — is positioned from here.
  const float absX = offsetX + (float)frame.origin.x;
  const float absY = offsetY + (float)frame.origin.y;
  // Opacity/transform inheritance: this node's effective values
  // (static props, animated override winning) composed under the
  // ancestors'. Own ops are stamped below (stampOwn, before the
  // children recurse with these as their inherited values), so
  // every op in the subtree carries the full product/composition
  // and painters never walk a tree.
  float nodeOpacity = inheritedOpacity;
  sevyn::Affine nodeTransform = inheritedTransform;
  nodeOpacityTransform(view, absX, absY, inheritedOpacity,
                       inheritedTransform, nodeOpacity, nodeTransform);
  // Viewport culling: a subtree whose frame sits more than one
  // clip-size beyond the clip a ScrollView/overflow ancestor
  // imposes cannot paint anything visible (overflow children
  // that far out are not a real pattern), so skip emitting its
  // ops entirely. This is what makes a scroll delta cheap when
  // a list mounts several viewports of overscan, and what makes
  // ScrollView+map stock lists (Photos/Files) paint in viewport
  // time instead of content time. Transformed subtrees and
  // modals are never culled.
  if (cull.w > 0 && cull.h > 0 && nodeTransform.isIdentity() &&
      !isModalComponentName(view.componentName) &&
      componentName != "Root") {
    float margin = std::max(cull.w, cull.h);
    float fw = (float)frame.size.width;
    float fh = (float)frame.size.height;
    if (fw > 0 && fh > 0 &&
        (absX + fw < cull.x - margin || absX > cull.x + cull.w + margin ||
         absY + fh < cull.y - margin || absY > cull.y + cull.h + margin))
      return;
  }
  const size_t ownOpsStart = ops.size();
  auto stampOwn = [&]() {
    for (size_t i = ownOpsStart; i < ops.size(); i++) {
      ops[i].opacity = nodeOpacity;
      ops[i].transform = nodeTransform;
    }
  };

  // Text / RawText carry no ops of their own — they never appear in
  // mutations at all (see the header): their content lives in the
  // Paragraph view's state, read below. Still recurse (a Text can
  // nest a Text). The Root node emits nothing itself — only its
  // children.
  // The node's border radius + overflow behaviour, resolved once
  // for every op this node emits: the background rect, the image
  // mask, and the clip around its children all carry the SAME
  // radius. (Per-corner radii collapse to topLeft — DrawOp carries
  // one uniform radius; true per-corner is a follow-up.) The W5
  // animated override replaces the radius for all of them, so an
  // animated borderRadius rounds the image and the clip too, not
  // just the background.
  float radius = 0;
  float radii[4] = {0, 0, 0, 0}; // TL TR BR BL (P1 per-corner)
  bool clipsContent = false;
  if (componentName != "Text" && componentName != "RawText" &&
      componentName != "Root") {
    auto* props = dynamic_cast<const facebook::react::BaseViewProps*>(view.props.get());
    if (props != nullptr && frame.size.width > 0 && frame.size.height > 0) {
      auto borderMetrics =
          props->resolveBorderMetrics(view.layoutMetrics);
      radii[0] = borderMetrics.borderRadii.topLeft.horizontal;
      radii[1] = borderMetrics.borderRadii.topRight.horizontal;
      radii[2] = borderMetrics.borderRadii.bottomRight.horizontal;
      radii[3] = borderMetrics.borderRadii.bottomLeft.horizontal;
      radius = std::max(std::max(radii[0], radii[1]),
                        std::max(radii[2], radii[3]));
      clipsContent = props->getClipsContentToBounds();
      auto radiusOverrideIt = animatedOverrides_.find(view.tag);
      if (radiusOverrideIt != animatedOverrides_.end() &&
          radiusOverrideIt->second.hasBorderRadius) {
        radius = radiusOverrideIt->second.borderRadius;
        radii[0] = radii[1] = radii[2] = radii[3] = radius;
      }
      // Shadow (P1): shadow* props / boxShadow, layered alpha
      // rects under the background — same approximation as the
      // reconciler renderer. Inset shadows emit below, above bg.
      {
        struct ShadowSpec { float dx, dy, blur, spread; uint32_t color; float opacity; };
        std::vector<ShadowSpec> shadows;
        for (const auto& bs : props->boxShadow) {
          if (bs.inset)
            continue;
          shadows.push_back({(float)bs.offsetX, (float)bs.offsetY,
                             std::max(0.0f, (float)bs.blurRadius),
                             (float)bs.spreadDistance,
                             bs.color ? colorToRgba(*bs.color) : 0x0000004d,
                             1.0f});
        }
        if (shadows.empty() && props->shadowOpacity > 0) {
          shadows.push_back({(float)props->shadowOffset.width,
                             (float)props->shadowOffset.height,
                             std::max(0.0f, (float)props->shadowRadius), 0,
                             props->shadowColor
                                 ? colorToRgba(*props->shadowColor)
                                 : 0x000000ff,
                             (float)props->shadowOpacity});
        }
        // Android elevation (sevyn-view-props.h): when no shadow*/
        // boxShadow describes the shadow, elevation does — dy and
        // blur scale with depth, opacity is shadowOpacity when set
        // else the Material-ish 0.3 the reconciler renderer uses.
        // Tokrah's header overlay is elevation-only (20); without
        // this it painted flat against the feed.
        if (shadows.empty()) {
          auto* viewProps = dynamic_cast<const SevynViewProps*>(props);
          float elevation =
              viewProps != nullptr ? (float)viewProps->elevation : 0.0f;
          if (elevation > 0) {
            shadows.push_back({0.0f, elevation / 2.0f, elevation, 0,
                               props->shadowColor
                                   ? colorToRgba(*props->shadowColor)
                                   : 0x000000ff,
                               props->shadowOpacity > 0
                                   ? (float)props->shadowOpacity
                                   : 0.3f});
          }
        }
        for (const auto& sh : shadows) {
          int layers = sh.blur > 0 ? 8 : 1;
          for (int i = layers; i >= 1; i--) {
            float grow = sh.spread + sh.blur * i / layers;
            float alpha = sh.opacity / layers *
                          (1.0f - (float)(i - 1) / (layers + 1));
            sevyn::DrawOp op;
            op.kind = sevyn::DrawOp::Kind::Rect;
            op.x = absX + sh.dx - grow;
            op.y = absY + sh.dy - grow;
            op.w = (float)frame.size.width + grow * 2;
            op.h = (float)frame.size.height + grow * 2;
            uint32_t a = (uint32_t)std::lround(
                (float)(sh.color & 0xff) * std::max(0.0f, std::min(1.0f, alpha)));
            op.color = (sh.color & 0xffffff00u) | a;
            op.radius = radius + grow;
            for (int k = 0; k < 4; k++)
              op.radii[k] = radii[k] + grow;
            op.nodeId = -1;
            ops.push_back(op);
          }
        }
      }
      // Background rect (a View is a rect; an Image is an image rect
      // whose pixels the Image branch below emits — the rect is the
      // background behind the image, as in CSS). W5: an animated
      // override (backgroundColor / borderRadius from the native
      // Animated backend's sync-update path) wins over the stored
      // props — and an override can add a backgroundColor to a view
      // that had none in style, so the rect is emitted whenever an
      // effective colour exists.
      bool hasColor = false;
      uint32_t rgba = 0;
      auto overrideIt = animatedOverrides_.find(view.tag);
      if (overrideIt != animatedOverrides_.end() &&
          overrideIt->second.hasBackgroundColor) {
        hasColor = true;
        rgba = overrideIt->second.backgroundColor;
      }
      if (props->backgroundColor) {
        uint32_t propsRgba = colorToRgba(*props->backgroundColor);
        if (((propsRgba >> 0) & 0xff) != 0) {
          hasColor = true;
          // The stored props win only when no override set a colour:
          // the override above already set hasColor + rgba.
          if (overrideIt == animatedOverrides_.end() ||
              !overrideIt->second.hasBackgroundColor)
            rgba = propsRgba;
        }
      }
      // Border (P1): uniform solid -> stroke ring on the bg
      // rect (host SDF, follows per-corner radii); per-side /
      // dashed / dotted -> side rects after the gradient layers
      // below. A border with no background still paints.
      const auto& bw = borderMetrics.borderWidths;
      const auto& bc = borderMetrics.borderColors;
      const auto& bst = borderMetrics.borderStyles;
      using BorderStyle = facebook::react::BorderStyle;
      bool anyBorder = bw.left > 0 || bw.top > 0 || bw.right > 0 ||
                       bw.bottom > 0;
      bool uniformBorder =
          anyBorder && bw.isUniform() && bc.isUniform() &&
          bst.left == BorderStyle::Solid &&
          bst.top == BorderStyle::Solid &&
          bst.right == BorderStyle::Solid &&
          bst.bottom == BorderStyle::Solid;
      if ((hasColor && ((rgba >> 0) & 0xff) != 0) || uniformBorder) {
        sevyn::DrawOp op;
        op.kind = sevyn::DrawOp::Kind::Rect;
        op.x = absX;
        op.y = absY;
        op.w = (float)frame.size.width;
        op.h = (float)frame.size.height;
        op.color = hasColor ? rgba : 0x00000000;
        op.radius = radius;
        for (int k = 0; k < 4; k++)
          op.radii[k] = radii[k];
        if (uniformBorder) {
          op.strokeWidth = (float)bw.top;
          op.strokeColor = bc.top ? colorToRgba(*bc.top) : 0x000000ff;
        }
        op.nodeId = isPressable(view) ? (int)view.tag : -1;
        ops.push_back(op);
      }
      // Linear-gradient background layers (backgroundImage style /
      // expo-linear-gradient through the shim): one gradient rect
      // per layer over the background colour, CSS order — the
      // first listed layer paints on top, so emit in reverse. The
      // vendored props carry the parsed gradient (direction angle
      // in CSS degrees or a corner keyword, colour stops with
      // percent/point/unspecified positions); resolve to the
      // DrawOp form here. Radial layers paint too (S3).
      // Transparent-black stops must survive: the vendored
      // SharedColor bool is `color != UndefinedColor` and
      // UndefinedColor is 0, so a `transparent` stop (ARGB
      // 0x00000000) reads as "no colour" — dropping falsy stops
      // deleted exactly the scrim stops Tokrah emits
      // (expo-linear-gradient ["transparent", rgba(0,0,0,0.84)])
      // and collapsed the gradient to a solid fill (Kevon,
      // 2027-01-01, event post card). colorToRgba(0) is
      // 0x00000000, so keep every stop. Tradeoff: a genuine CSS
      // colour-hint stop (position, no colour) is
      // indistinguishable from transparent black in the vendored
      // props without a vendored edit, so it paints as a
      // transparent stop instead of bending the interpolation
      // curve — nothing in Tokrah or the expo stub emits hints.
      // Radial layers paint through the same
      // DrawOp gradient stops with gradientRadial set (centre /
      // radii resolved to fractions of the frame here, CSS
      // size-keyword geometry; length stops convert against the
      // mean radius — exact for circles, approximate for
      // ellipses).
      for (auto layerIt = props->backgroundImage.rbegin();
           layerIt != props->backgroundImage.rend(); ++layerIt) {
        if (const auto* radial =
                std::get_if<facebook::react::RadialGradient>(&*layerIt)) {
          const float fw = (float)frame.size.width;
          const float fh = (float)frame.size.height;
          if (fw <= 0 || fh <= 0)
            continue;
          float cx = fw / 2, cy = fh / 2;
          if (radial->position.left)
            cx = radial->position.left->resolve(fw);
          else if (radial->position.right)
            cx = fw - radial->position.right->resolve(fw);
          if (radial->position.top)
            cy = radial->position.top->resolve(fh);
          else if (radial->position.bottom)
            cy = fh - radial->position.bottom->resolve(fh);
          float rx = 0, ry = 0;
          bool circle =
              radial->shape == facebook::react::RadialGradientShape::Circle;
          if (const auto* dims = std::get_if<
                  facebook::react::RadialGradientSize::Dimensions>(
                  &radial->size.value)) {
            rx = dims->x.resolve(fw);
            ry = circle ? rx : dims->y.resolve(fh);
          } else {
            auto keyword = std::get<
                facebook::react::RadialGradientSize::SizeKeyword>(
                radial->size.value);
            using KW = facebook::react::RadialGradientSize::SizeKeyword;
            bool closest = keyword == KW::ClosestSide ||
                keyword == KW::ClosestCorner;
            float sideX = closest ? std::min(cx, fw - cx)
                                  : std::max(cx, fw - cx);
            float sideY = closest ? std::min(cy, fh - cy)
                                  : std::max(cy, fh - cy);
            if (circle) {
              if (keyword == KW::ClosestSide)
                rx = std::min(sideX, sideY);
              else if (keyword == KW::FarthestSide)
                rx = std::max(sideX, sideY);
              else {
                float dx = closest ? std::min(cx, fw - cx)
                                   : std::max(cx, fw - cx);
                float dy = closest ? std::min(cy, fh - cy)
                                   : std::max(cy, fh - cy);
                rx = sqrtf(dx * dx + dy * dy);
              }
              ry = rx;
            } else {
              rx = sideX;
              ry = sideY;
              if (keyword == KW::ClosestCorner ||
                  keyword == KW::FarthestCorner) {
                float dx = closest ? std::min(cx, fw - cx)
                                   : std::max(cx, fw - cx);
                float dy = closest ? std::min(cy, fh - cy)
                                   : std::max(cy, fh - cy);
                if (rx > 0 && ry > 0) {
                  float k = sqrtf((dx / rx) * (dx / rx) +
                                  (dy / ry) * (dy / ry));
                  rx *= k;
                  ry *= k;
                }
              }
            }
          }
          if (rx <= 0 || ry <= 0)
            continue;
          std::vector<sevyn::DrawOp::GradientStop> stops;
          for (const auto& stop : radial->colorStops) {
            // Keep transparent-black stops — see above.
            float position = std::numeric_limits<float>::quiet_NaN();
            if (stop.position.unit ==
                facebook::react::UnitType::Percent) {
              position = stop.position.value / 100.0f;
            } else if (stop.position.unit ==
                       facebook::react::UnitType::Point) {
              position = stop.position.value / ((rx + ry) / 2);
            }
            stops.push_back({colorToRgba(*stop.color), position});
          }
          if (stops.empty())
            continue;
          sevyn::DrawOp op;
          op.kind = sevyn::DrawOp::Kind::Rect;
          op.x = absX;
          op.y = absY;
          op.w = fw;
          op.h = fh;
          op.gradientStops = sevyn::resolveGradientStops(std::move(stops));
          op.color = op.gradientStops.front().color;
          op.gradientRadial = true;
          op.gradientCx = cx / fw;
          op.gradientCy = cy / fh;
          op.gradientRx = rx / fw;
          op.gradientRy = ry / fh;
          op.radius = radius;
          for (int k = 0; k < 4; k++) op.radii[k] = radii[k];
          op.nodeId = isPressable(view) ? (int)view.tag : -1;
          ops.push_back(std::move(op));
          continue;
        }
        const auto* gradient =
            std::get_if<facebook::react::LinearGradient>(&*layerIt);
        if (gradient == nullptr)
          continue;
        const float fw = (float)frame.size.width;
        const float fh = (float)frame.size.height;
        float angleDeg = 180;
        if (const auto* angle =
                std::get_if<facebook::react::Float>(&gradient->direction)) {
          angleDeg = (float)*angle;
        } else if (const auto* keyword =
                       std::get_if<facebook::react::GradientKeyword>(
                           &gradient->direction)) {
          // CSS corner keywords: the angle whose gradient line
          // points into the named corner, perpendicular to the
          // line joining the two neighbouring corners — aspect
          // dependent, 45 degrees on a square.
          const float corner =
              atan2f(fw, fh) * 180.0f / 3.14159265358979f;
          switch (*keyword) {
            case facebook::react::GradientKeyword::ToTopRight:
              angleDeg = corner;
              break;
            case facebook::react::GradientKeyword::ToBottomRight:
              angleDeg = 180 - corner;
              break;
            case facebook::react::GradientKeyword::ToBottomLeft:
              angleDeg = 180 + corner;
              break;
            case facebook::react::GradientKeyword::ToTopLeft:
              angleDeg = 360 - corner;
              break;
          }
        }
        const float rad = angleDeg * 3.14159265358979f / 180.0f;
        const float lineLen =
            fabsf(fw * sinf(rad)) + fabsf(fh * cosf(rad));
        std::vector<sevyn::DrawOp::GradientStop> stops;
        for (const auto& stop : gradient->colorStops) {
          // Keep transparent-black stops — see above.
          float position = std::numeric_limits<float>::quiet_NaN();
          if (stop.position.unit ==
              facebook::react::UnitType::Percent) {
            position = stop.position.value / 100.0f;
          } else if (stop.position.unit ==
                         facebook::react::UnitType::Point &&
                     lineLen > 0) {
            position = stop.position.value / lineLen;
          }
          stops.push_back(
              {colorToRgba(*stop.color), position});
        }
        if (stops.empty())
          continue;
        sevyn::DrawOp op;
        op.kind = sevyn::DrawOp::Kind::Rect;
        op.x = absX;
        op.y = absY;
        op.w = fw;
        op.h = fh;
        op.gradientStops = sevyn::resolveGradientStops(std::move(stops));
        op.color = op.gradientStops.front().color;
        op.gradientAngleDeg = angleDeg;
        op.radius = radius;
        for (int k = 0; k < 4; k++) op.radii[k] = radii[k];
        op.nodeId = isPressable(view) ? (int)view.tag : -1;
        ops.push_back(std::move(op));
      }
    }

    // Per-side / dashed / dotted border side rects (P1),
    // painted over background + gradients, under content.
    if (componentName != "Text" && componentName != "RawText" &&
        componentName != "Root" && frame.size.width > 0 &&
        frame.size.height > 0) {
      auto* props =
          dynamic_cast<const facebook::react::BaseViewProps*>(view.props.get());
      if (props != nullptr) {
        auto bm = props->resolveBorderMetrics(view.layoutMetrics);
        const auto& bw2 = bm.borderWidths;
        const auto& bc2 = bm.borderColors;
        const auto& bst2 = bm.borderStyles;
        using BorderStyle = facebook::react::BorderStyle;
        bool any = bw2.left > 0 || bw2.top > 0 || bw2.right > 0 ||
                   bw2.bottom > 0;
        bool uniform = any && bw2.isUniform() && bc2.isUniform() &&
                       bst2.left == BorderStyle::Solid &&
                       bst2.top == BorderStyle::Solid &&
                       bst2.right == BorderStyle::Solid &&
                       bst2.bottom == BorderStyle::Solid;
        if (any && !uniform) {
          float fw = (float)frame.size.width;
          float fh = (float)frame.size.height;
          bool clipped = radius > 0;
          if (clipped) {
            sevyn::DrawOp clip;
            clip.kind = sevyn::DrawOp::Kind::PushClip;
            clip.x = absX; clip.y = absY; clip.w = fw; clip.h = fh;
            clip.radius = radius;
            for (int k = 0; k < 4; k++) clip.radii[k] = radii[k];
            ops.push_back(clip);
          }
          auto side = [&](float sx, float sy, float sw, float sh,
                          const facebook::react::SharedColor& c,
                          BorderStyle style, bool horizontal) {
            if (sw <= 0 || sh <= 0)
              return;
            uint32_t color = c ? colorToRgba(*c) : 0x000000ff;
            if (style == BorderStyle::Solid) {
              sevyn::DrawOp op;
              op.kind = sevyn::DrawOp::Kind::Rect;
              op.x = sx; op.y = sy; op.w = sw; op.h = sh;
              op.color = color;
              op.nodeId = -1;
              ops.push_back(op);
              return;
            }
            float dash = style == BorderStyle::Dotted
                ? std::max(1.0f, horizontal ? sh : sw)
                : 6.0f;
            float gap = style == BorderStyle::Dotted ? dash : 4.0f;
            float len = horizontal ? sw : sh;
            for (float at = 0; at < len; at += dash + gap) {
              float take = std::min(dash, len - at);
              sevyn::DrawOp op;
              op.kind = sevyn::DrawOp::Kind::Rect;
              op.x = horizontal ? sx + at : sx;
              op.y = horizontal ? sy : sy + at;
              op.w = horizontal ? take : sw;
              op.h = horizontal ? sh : take;
              op.color = color;
              op.nodeId = -1;
              ops.push_back(op);
            }
          };
          side(absX, absY, fw, (float)bw2.top, bc2.top, bst2.top, true);
          side(absX, absY + fh - (float)bw2.bottom, fw,
               (float)bw2.bottom, bc2.bottom, bst2.bottom, true);
          side(absX, absY + (float)bw2.top, (float)bw2.left,
               std::max(0.0f, fh - (float)bw2.top - (float)bw2.bottom),
               bc2.left, bst2.left, false);
          side(absX + fw - (float)bw2.right, absY + (float)bw2.top,
               (float)bw2.right,
               std::max(0.0f, fh - (float)bw2.top - (float)bw2.bottom),
               bc2.right, bst2.right, false);
          if (clipped) {
            sevyn::DrawOp pop;
            pop.kind = sevyn::DrawOp::Kind::PopClip;
            ops.push_back(pop);
          }
        }
      }
    }

    if (componentName == "Image" && frame.size.width > 0 &&
        frame.size.height > 0) {
      // B1d: an Image is an image rect — its pixels come from the
      // ImageManager (file sources, decoded at layout) or the live
      // SHM frames (live sources). The source lives in the node's
      // ImageState (set at layout by
      // ImageShadowNode::updateStateIfNeeded through the
      // SevynImageManager); a node that was never laid out has no
      // state, so fall back to the props' first source. A node with
      // no source at all emits nothing (B1c's rect-only behaviour
      // for a sourceless Image). The mapping mirrors the
      // reconciler's (sevyn-renderer.js): camera:live /
      // video:remote / video:live:N become the live ops, anything
      // else that resolves to a local file becomes an image op, and
      // a remote URI becomes an image op on its disk cache path
      // (B2: the manager fetches the bytes there; the painter draws
      // nothing until the file lands, then paints it on the next
      // present — no re-mount is needed).
      facebook::react::ImageSource imageSource{};
      bool haveSource = false;
      auto* concreteState = dynamic_cast<
          const facebook::react::ConcreteState<facebook::react::ImageState>*>(
          view.state.get());
      if (concreteState != nullptr) {
        imageSource = concreteState->getData().getImageSource();
        haveSource = true;
      } else {
        auto* imageProps =
            dynamic_cast<const facebook::react::ImageProps*>(view.props.get());
        if (imageProps != nullptr && !imageProps->sources.empty()) {
          imageSource = imageProps->sources.front();
          haveSource = true;
        }
      }
      if (haveSource) {
        auto* imageProps =
            dynamic_cast<const facebook::react::ImageProps*>(view.props.get());
        // Image fit (RN resizeMode): cover crops, contain
        // letterboxes, center/none paint natural size, stretch is
        // the legacy full-box mapping. Repeat has no painter
        // tiling yet and falls back to stretch (named limit).
        int imageFit = 0;
        if (imageProps != nullptr) {
          switch (imageProps->resizeMode) {
            case facebook::react::ImageResizeMode::Cover:
              imageFit = 1;
              break;
            case facebook::react::ImageResizeMode::Contain:
              imageFit = 2;
              break;
            case facebook::react::ImageResizeMode::Center:
            case facebook::react::ImageResizeMode::None:
              imageFit = 3;
              break;
            case facebook::react::ImageResizeMode::Stretch:
            case facebook::react::ImageResizeMode::Repeat:
              imageFit = 0;
              break;
          }
        }
        bool cover = imageFit == 1;
        sevyn::DrawOp op;
        op.x = absX;
        op.y = absY;
        op.w = (float)frame.size.width;
        op.h = (float)frame.size.height;
        // borderRadius on the Image masks the pixels to the
        // rounded rect in both painters (avatar / post photo /
        // live preview) — dropping it here is what rendered
        // every Tokrah image square.
        op.radius = radius;
        for (int k = 0; k < 4; k++) op.radii[k] = radii[k];
        op.cover = cover;
        op.imageFit = imageFit;
        if (imageProps != nullptr) {
          op.imageBlurRadius = std::max(0.0f, (float)imageProps->blurRadius);
          if (imageProps->tintColor) {
            op.hasImageTint = true;
            op.imageTint = colorToRgba(*imageProps->tintColor);
          }
        }
        op.nodeId = isPressable(view) ? (int)view.tag : -1;
        const std::string& uri = imageSource.uri;
        const char* kindName = nullptr;
        if (SevynImageManager::isLiveSource(uri)) {
          // Live camera / video preview (Camera.tsx): the painter
          // reads the current frame from the SHM segment at paint
          // time and the host re-presents on every new frame.
          bool camera = uri == "camera:live";
          op.kind = camera ? sevyn::DrawOp::Kind::LiveImage
                           : sevyn::DrawOp::Kind::LiveVideoImage;
          op.asset = SevynImageManager::liveSourceAsset(uri);
          kindName = camera ? "liveImage" : "liveVideoImage";
        } else {
          std::string path =
              SevynImageManager::resolveLocalPath(imageSource);
          if (!path.empty()) {
            op.kind = sevyn::DrawOp::Kind::Image;
            op.asset = std::move(path);
            kindName = "image";
          } else if (uri.rfind("data:", 0) == 0) {
            std::string cachePath = SevynImageManager::remoteCachePath(
                uri, imageSource.headers);
            if (!cachePath.empty()) {
              op.kind = sevyn::DrawOp::Kind::Image;
              op.asset = std::move(cachePath);
              kindName = "image";
            }
          } else if (SevynImageManager::isRemoteSource(uri)) {
            // B2: the manager fetches the bytes to the disk cache
            // file; the op carries that path from the first mount
            // (the painter draws nothing until the file lands — its
            // loadImage never caches a miss — then paints it on the
            // next present). A failed fetch never lands a file, so
            // the op keeps drawing nothing.
            std::string cachePath = SevynImageManager::remoteCachePath(
                uri, imageSource.headers);
            if (!cachePath.empty()) {
              op.kind = sevyn::DrawOp::Kind::Image;
              op.asset = std::move(cachePath);
              kindName = "image";
            }
          }
        }
        if (kindName != nullptr) {
          logLine("FABRIC mount image tag=%d %s asset=%s %.0fx%.0f",
                  (int)view.tag, kindName, op.asset.c_str(), (double)op.w,
                  (double)op.h);
          ops.push_back(op);
        }
      }
    }

    if (componentName == "Paragraph" && textLayoutManager_ != nullptr) {
      // The Paragraph's text is NOT in its props and NOT in its
      // mounted children (Text/RawText never appear in mutations —
      // they are not views). It IS in the view's own state: the
      // ShadowView carries State::Shared, whose dynamic type is the
      // public ConcreteState<ParagraphState>; dynamic_cast to it and
      // read attributedString + paragraphAttributes — the same state
      // ParagraphShadowNode measured with. A null state (a Paragraph
      // that was created but never laid out) emits no text, it never
      // crashes.
      auto* concreteState = dynamic_cast<
          const facebook::react::ConcreteState<facebook::react::ParagraphState>*>(
          view.state.get());
      facebook::react::AttributedString attributedString;
      facebook::react::ParagraphAttributes paraAttrs;
      if (concreteState != nullptr) {
        const auto& paraState = concreteState->getData();
        attributedString = paraState.attributedString;
        paraAttrs = paraState.paragraphAttributes;
      }
      if (!attributedString.isEmpty()) {
        facebook::react::AttributedStringBox box(attributedString);
        auto lines = textLayoutManager_->paintLines(
            box, paraAttrs,
            facebook::react::Size{(float)frame.size.width, (float)frame.size.height});
        // Paint at the size layout measured (per line, from
        // measureLines) — never floored above it. Small metadata
        // (8-11pt) painted at a 14pt floor overflowed its frame and
        // overlapped neighbours (Tokrah build31 layout gaps).
        uint32_t color = 0x000000ff;
        for (const auto& fragment : attributedString.getFragments()) {
          if (fragment.textAttributes.foregroundColor) {
            color = colorToRgba(*fragment.textAttributes.foregroundColor);
            break;
          }
        }
        // Clip to the paragraph frame: truncated text can never
        // paint over neighbouring views.
        sevyn::DrawOp clip;
        clip.kind = sevyn::DrawOp::Kind::PushClip;
        clip.x = absX;
        clip.y = absY;
        clip.w = (float)frame.size.width;
        clip.h = (float)frame.size.height;
        ops.push_back(clip);
        for (const auto& line : lines) {
          if (line.text.empty())
            continue;
          if (line.segments.empty()) {
            sevyn::DrawOp op;
            op.kind = sevyn::DrawOp::Kind::Text;
            op.x = absX + line.x;
            op.y = absY + line.y;
            op.w = line.width;
            op.h = line.height;
            op.text = line.text;
            op.fontSize = line.fontSize > 0 ? line.fontSize : kDefaultFontSize;
            op.fontBold = line.bold;
            op.fontItalic = line.italic;
            op.fontFamily = line.family;
            op.letterSpacing = line.letterSpacing;
            op.color = color;
            op.align = 0;
            op.nodeId = -1;
            ops.push_back(op);
            continue;
          }
          // Per-run paint (nested Text): each segment its own
          // font/colour at its line offset (alignment already
          // folded into line.x / segment x by paintLines).
          for (const auto& seg : line.segments) {
            if (!seg.text.empty() &&
                seg.text.find_first_not_of(" ") != std::string::npos) {
              sevyn::DrawOp op;
              op.kind = sevyn::DrawOp::Kind::Text;
              op.x = absX + line.x + seg.x;
              op.y = absY + line.y;
              op.w = seg.width;
              op.h = line.height;
              op.text = seg.text;
              op.fontSize = seg.fontSize > 0 ? seg.fontSize : kDefaultFontSize;
              op.fontBold = seg.bold;
              op.fontItalic = seg.italic;
              op.fontFamily = seg.family;
              op.letterSpacing = seg.letterSpacing;
              op.color = seg.hasColor ? seg.color : color;
              op.align = 0;
              op.nodeId = -1;
              ops.push_back(op);
            }
            if (seg.underline || seg.strikethrough) {
              sevyn::DrawOp op;
              op.kind = sevyn::DrawOp::Kind::Rect;
              op.x = absX + line.x + seg.x;
              op.y = absY + line.y +
                     (seg.underline ? line.height - 2 : line.height / 2);
              op.w = seg.width;
              op.h = 1;
              op.color = seg.decorationColor;
              op.nodeId = -1;
              ops.push_back(op);
            }
          }
        }
        sevyn::DrawOp pop;
        pop.kind = sevyn::DrawOp::Kind::PopClip;
        ops.push_back(pop);
      }
    }

    // W6: a TextInput is a text field — background rect above (from
    // BaseViewProps, as for a View), text + caret + selection here.
    // A TextInput is a leaf Yoga node, so the recursion below is a
    // no-op for it.
    if (isTextInputComponentName(view.componentName))
      emitTextInput(view, absX, absY, radius, ops);

    // Sevyn Maps S3: a MapView emits one MapFrame op naming its
    // session's SHM segment — the live-video shape. The session
    // (synced in apply) owns the backend that publishes frames
    // there; the painter/presenter read the segment at paint time
    // (S4). No session frame (unsized, unstyled, or no free frame
    // id) emits nothing — the background rect above is the
    // placeholder, as for a sourceless Image. Children still
    // recurse below, so app chrome (attribution, pins) paints over
    // the map.
    if (isMapViewComponentName(view.componentName) &&
        mapSessions_ != nullptr && frame.size.width > 0 &&
        frame.size.height > 0) {
      const SevynMapSession* session = mapSessions_->sessionFor(view.tag);
      if (session != nullptr && session->backend != nullptr &&
          !session->shmName.empty()) {
        sevyn::DrawOp op;
        op.kind = sevyn::DrawOp::Kind::MapFrame;
        op.x = absX;
        op.y = absY;
        op.w = (float)frame.size.width;
        op.h = (float)frame.size.height;
        op.radius = radius;
        for (int k = 0; k < 4; k++) op.radii[k] = radii[k];
        op.asset = session->shmName;
        op.nodeId = isPressable(view) ? (int)view.tag : -1;
        logLine(
            "FABRIC mount map tag=%d mapFrame asset=%s %.0fx%.0f",
            (int)view.tag, op.asset.c_str(), (double)op.w, (double)op.h);
        ops.push_back(op);
      }
    }

    // Sevyn Browser: a SevynWebView emits one WebFrame op naming
    // its session's SHM segment — the MapFrame shape. The session
    // (synced in apply) owns the connection thread that copies
    // sevyn-webd tab frames there; the painter/presenter read the
    // segment at paint time and the Wayland live-image repaint
    // re-presents on sequence advance. No session segment
    // (unsized, no tab, or no free frame id) emits nothing — the
    // background rect above is the placeholder, as for a
    // sourceless Image. Children still recurse below, so app
    // chrome paints over the page.
    if (isWebViewComponentName(view.componentName) &&
        webSessions_ != nullptr && frame.size.width > 0 &&
        frame.size.height > 0) {
      const SevynWebSession* session = webSessions_->sessionFor(view.tag);
      if (session != nullptr && !session->shmName.empty()) {
        sevyn::DrawOp op;
        op.kind = sevyn::DrawOp::Kind::WebFrame;
        op.x = absX;
        op.y = absY;
        op.w = (float)frame.size.width;
        op.h = (float)frame.size.height;
        op.radius = radius;
        for (int k = 0; k < 4; k++) op.radii[k] = radii[k];
        op.asset = session->shmName;
        op.nodeId = isPressable(view) ? (int)view.tag : -1;
        logLine(
            "FABRIC mount web tag=%d webFrame asset=%s tab=%s %.0fx%.0f",
            (int)view.tag, op.asset.c_str(), session->tabId.c_str(),
            (double)op.w, (double)op.h);
        ops.push_back(op);
      }
    }
    // Engine slice 2: a SevynGameView emits one GameFrame op
    // naming its /sevyn-game-<id> SHM segment — the WebFrame
    // shape. sevyn-gamed publishes wgpu-rendered frames there
    // (fed by Sevyn.gameRender); the painter/presenter read the
    // segment at paint time and the Wayland live-image repaint
    // re-presents on sequence advance. No frame yet emits the
    // op anyway — the painters draw nothing for an empty segment
    // and the background rect above is the placeholder. Children
    // still recurse below, so HUD chrome paints over the game.
    if (isGameViewComponentName(view.componentName) &&
        frame.size.width > 0 && frame.size.height > 0) {
      auto* gameProps =
          dynamic_cast<const SevynGameProps*>(view.props.get());
      int surfaceId = gameProps != nullptr ? (int)gameProps->surfaceId : 1;
      if (surfaceId < 1)
        surfaceId = 1;
      if (surfaceId > 4)
        surfaceId = 4;
      sevyn::DrawOp op;
      op.kind = sevyn::DrawOp::Kind::GameFrame;
      op.x = absX;
      op.y = absY;
      op.w = (float)frame.size.width;
      op.h = (float)frame.size.height;
      op.radius = radius;
      for (int k = 0; k < 4; k++) op.radii[k] = radii[k];
      op.asset = "/sevyn-game-" + std::to_string(surfaceId);
      op.nodeId = isPressable(view) ? (int)view.tag : -1;
      ops.push_back(op);
    }
    // expo-blur BlurView: one BackdropBlur op over everything
    // painted so far under this rect; children recurse below and
    // stay sharp. Intensity 0..100 maps to radius + tint alpha;
    // tint light/dark/default picks the tint colour. The Crew
    // veil (intensity 55) lands ~19px radius + ~50% tint —
    // content unreadable, which is the privacy contract.
    if (isBlurViewComponentName(view.componentName) &&
        frame.size.width > 0 && frame.size.height > 0) {
      auto* blurProps =
          dynamic_cast<const SevynBlurProps*>(view.props.get());
      double intensity = blurProps != nullptr ? blurProps->intensity : 50.0;
      if (intensity < 0)
        intensity = 0;
      if (intensity > 100)
        intensity = 100;
      std::string tint =
          blurProps != nullptr ? blurProps->tint : std::string{"default"};
      bool dark = tint.find("dark") != std::string::npos;
      uint32_t alpha =
          (uint32_t)std::lround(255.0 * (0.20 + 0.50 * intensity / 100.0));
      sevyn::DrawOp op;
      op.kind = sevyn::DrawOp::Kind::BackdropBlur;
      op.x = absX;
      op.y = absY;
      op.w = (float)frame.size.width;
      op.h = (float)frame.size.height;
      op.radius = radius;
      for (int k = 0; k < 4; k++) op.radii[k] = radii[k];
      op.blurRadius = (float)(2.0 + intensity * 0.32);
      op.color = (dark ? 0x00000000u : 0xffffff00u) | alpha;
      op.nodeId = isPressable(view) ? (int)view.tag : -1;
      ops.push_back(op);
    }
    // Core controls (sevyn-controls.h): Switch track + thumb,
    // ActivityIndicator spinner dots. Both paint with Rect ops
    // (rounded), so both painters draw them unchanged.
    if (isSwitchComponentName(view.componentName) &&
        frame.size.width > 0 && frame.size.height > 0) {
      auto* controlProps =
          dynamic_cast<const SevynControlProps*>(view.props.get());
      if (controlProps != nullptr) {
        bool value = switchEffectiveValue(view.tag, *controlProps);
        auto switchIt = switchStates_.find(view.tag);
        float dragFraction =
            switchIt != switchStates_.end() && switchIt->second.dragging
                ? switchIt->second.dragFraction
                : (value ? 1.0f : 0.0f);
        value = dragFraction >= 0.5f;
        bool disabled = controlProps->disabled || !controlProps->enabled;
        float fw = (float)frame.size.width;
        float fh = (float)frame.size.height;
        uint32_t track = value
            ? pickColor(controlProps->trackColorForTrue,
                        controlProps->onTintColor, 0x34c759ff)
            : pickColor(controlProps->trackColorForFalse,
                        controlProps->tintColor, 0xe9e9eaff);
        if (controlProps->trackTintColor)
          track = colorToRgba(*controlProps->trackTintColor);
        uint32_t thumb = pickColor(
            controlProps->thumbColor, controlProps->thumbTintColor,
            0xffffffff);
        auto dim = [disabled](uint32_t color) {
          if (!disabled)
            return color;
          uint32_t a = (uint32_t)std::lround((float)(color & 0xff) * 0.5f);
          return (color & 0xffffff00u) | a;
        };
        sevyn::DrawOp trackOp;
        trackOp.kind = sevyn::DrawOp::Kind::Rect;
        trackOp.x = absX;
        trackOp.y = absY;
        trackOp.w = fw;
        trackOp.h = fh;
        trackOp.radius = fh / 2;
        trackOp.color = dim(track);
        trackOp.nodeId = (int)view.tag;
        ops.push_back(trackOp);
        float thumbD = std::max(0.0f, fh - 4);
        sevyn::DrawOp thumbOp;
        thumbOp.kind = sevyn::DrawOp::Kind::Rect;
        thumbOp.x = absX + 2 + dragFraction * std::max(0.0f, fw - thumbD - 4);
        thumbOp.y = absY + 2;
        thumbOp.w = thumbD;
        thumbOp.h = thumbD;
        thumbOp.radius = thumbD / 2;
        thumbOp.color = dim(thumb);
        thumbOp.nodeId = (int)view.tag;
        ops.push_back(thumbOp);
      }
    }
    if (isActivityIndicatorComponentName(view.componentName)) {
      auto* controlProps =
          dynamic_cast<const SevynControlProps*>(view.props.get());
      if (controlProps != nullptr &&
          (controlProps->animating || !controlProps->hidesWhenStopped)) {
        float fw = (float)frame.size.width;
        float fh = (float)frame.size.height;
        float diameter = std::min(fw, fh);
        if (diameter <= 0)
          diameter = controlProps->size == "large" ? 36.0f : 20.0f;
        uint32_t color = pickColor(
            controlProps->color, facebook::react::SharedColor{},
            0x999999ff);
        int phase = controlProps->animating ? spinnerPhaseNow() : 0;
        emitSpinnerDots(
            ops, absX + fw / 2, absY + fh / 2, diameter, color, phase,
            1.0f);
      }
    }
    // AndroidProgressBar: Horizontal styleAttr (or a wide frame)
    // paints a track + fill (determinate progress, or an
    // indeterminate sweeping segment); circular styles paint the
    // spinner dots (determinate: filled arc approximated by dot
    // count). animating=false freezes the phase.
    if (isProgressBarComponentName(view.componentName) &&
        frame.size.width > 0 && frame.size.height > 0) {
      auto* controlProps =
          dynamic_cast<const SevynControlProps*>(view.props.get());
      if (controlProps != nullptr) {
        float fw = (float)frame.size.width;
        float fh = (float)frame.size.height;
        uint32_t color = pickColor(
            controlProps->color, facebook::react::SharedColor{},
            0x007affff);
        bool horizontal =
            controlProps->styleAttr.find("Horizontal") !=
                std::string::npos ||
            fw > fh * 2;
        if (horizontal) {
          float barH = std::min(fh, 6.0f);
          float barY = absY + (fh - barH) / 2;
          sevyn::DrawOp track;
          track.kind = sevyn::DrawOp::Kind::Rect;
          track.x = absX;
          track.y = barY;
          track.w = fw;
          track.h = barH;
          track.radius = barH / 2;
          track.color = (color & 0xffffff00u) | 0x33;
          track.nodeId = -1;
          ops.push_back(track);
          float fillX = absX, fillW = 0;
          if (controlProps->indeterminate) {
            if (controlProps->animating) {
              double t = std::chrono::duration<double>(
                             std::chrono::steady_clock::now()
                                 .time_since_epoch())
                             .count();
              float cycle = (float)(t - (long long)t);
              fillW = fw * 0.35f;
              fillX = absX - fillW + cycle * (fw + fillW);
            } else {
              fillW = fw * 0.35f;
            }
          } else {
            fillW = fw * (float)std::max(
                               0.0, std::min(1.0, controlProps->progress));
          }
          if (fillW > 0) {
            sevyn::DrawOp fill;
            fill.kind = sevyn::DrawOp::Kind::Rect;
            fill.x = std::max(absX, fillX);
            fill.y = barY;
            fill.w = std::min(fillX + fillW, absX + fw) - fill.x;
            fill.h = barH;
            fill.radius = barH / 2;
            fill.color = color;
            fill.nodeId = -1;
            if (fill.w > 0)
              ops.push_back(fill);
          }
        } else {
          float diameter = std::min(fw, fh);
          if (controlProps->styleAttr.find("Small") != std::string::npos)
            diameter = std::min(diameter, 24.0f);
          else if (
              controlProps->styleAttr.find("Large") != std::string::npos)
            diameter = std::max(diameter, 48.0f);
          int phase = controlProps->animating &&
                  controlProps->indeterminate
              ? spinnerPhaseNow()
              : (int)(std::max(0.0, std::min(1.0, controlProps->progress)) *
                      7.99);
          emitSpinnerDots(
              ops, absX + fw / 2, absY + fh / 2, diameter, color, phase,
              1.0f);
        }
      }
    }
    // DebuggingOverlay: highlight rects from commands, painted as
    // outlines in surface coordinates (the overlay itself is
    // absolute; rects are already surface-space from JS).
    if (isDebuggingOverlayComponentName(view.componentName)) {
      auto highlightsIt = overlayHighlights_.find(view.tag);
      if (highlightsIt != overlayHighlights_.end()) {
        for (const auto& rect : highlightsIt->second) {
          sevyn::DrawOp op;
          op.kind = sevyn::DrawOp::Kind::Rect;
          op.x = rect.x;
          op.y = rect.y;
          op.w = rect.w;
          op.h = rect.h;
          op.color = 0x00000000;
          op.strokeWidth = 2;
          op.strokeColor =
              rect.color != 0 ? rect.color : 0xff0000ff;
          op.nodeId = -1;
          ops.push_back(op);
        }
      }
    }

  }

  // Inset boxShadow (paint track): layered inner stroke rings
  // clipped to the box, above background/image, below children.
  if (componentName != "Text" && componentName != "RawText" &&
      componentName != "Root" && frame.size.width > 0 &&
      frame.size.height > 0) {
    auto* props = dynamic_cast<const facebook::react::BaseViewProps*>(view.props.get());
    if (props != nullptr) {
      bool anyInset = false;
      for (const auto& bs : props->boxShadow) if (bs.inset) anyInset = true;
      if (anyInset) {
        sevyn::DrawOp clip; clip.kind = sevyn::DrawOp::Kind::PushClip;
        clip.x=absX; clip.y=absY; clip.w=(float)frame.size.width; clip.h=(float)frame.size.height;
        clip.radius=radius; for(int k=0;k<4;k++) clip.radii[k]=radii[k];
        ops.push_back(clip);
        for (const auto& bs : props->boxShadow) {
          if (!bs.inset) continue;
          float blur=std::max(0.0f,(float)bs.blurRadius);
          int layers=blur>0?5:1;
          uint32_t col=bs.color?colorToRgba(*bs.color):0x0000004d;
          for(int i=layers;i>=1;i--){
            float ring=std::max(1.0f,(float)bs.spreadDistance+blur*i/layers+(blur?0:1));
            float alpha=(1.0f/layers)*(1.0f-(float)(i-1)/(layers+1));
            sevyn::DrawOp op; op.kind=sevyn::DrawOp::Kind::Rect;
            op.x=absX+(float)bs.offsetX; op.y=absY+(float)bs.offsetY;
            op.w=(float)frame.size.width; op.h=(float)frame.size.height;
            op.color=0x00000000; op.radius=radius;
            for(int k=0;k<4;k++) op.radii[k]=radii[k];
            op.strokeWidth=ring;
            uint32_t a=(uint32_t)std::lround((float)(col&0xff)*alpha);
            op.strokeColor=(col&0xffffff00u)|a; op.nodeId=-1;
            ops.push_back(op);
          }
        }
        sevyn::DrawOp pop; pop.kind=sevyn::DrawOp::Kind::PopClip; ops.push_back(pop);
      }
    }
  }

  // AndroidDrawerLayout: content child paints in place, a scrim
  // dims it by the open fraction, and the navigation child slides
  // in from its edge (native fraction from drawerStates_; the
  // openDrawer/closeDrawer commands animate it in tickControls).
  // Clipped to the drawer frame so a closed nav never paints
  // outside. Edge-swipe / scrim drag drives the same fraction
  // (drawerDrag, Track 4) alongside the commands.
  if (isDrawerLayoutComponentName(view.componentName)) {
    auto* controlProps =
        dynamic_cast<const SevynControlProps*>(view.props.get());
    float fraction = 0;
    auto drawerIt = drawerStates_.find(view.tag);
    if (drawerIt != drawerStates_.end())
      fraction = drawerIt->second.fraction;
    bool right = controlProps != nullptr &&
        controlProps->drawerPosition == "right";
    sevyn::DrawOp clip;
    clip.kind = sevyn::DrawOp::Kind::PushClip;
    clip.x = absX;
    clip.y = absY;
    clip.w = (float)frame.size.width;
    clip.h = (float)frame.size.height;
    ops.push_back(clip);
    stampOwn();
    const auto& children = it->second.children;
    if (!children.empty())
      emitNode(
          children[0], ops, absX, absY, nodeOpacity, nodeTransform,
          skipModals, cull);
    if (fraction > 0 && children.size() > 1) {
      sevyn::DrawOp scrim;
      scrim.kind = sevyn::DrawOp::Kind::Rect;
      scrim.x = absX;
      scrim.y = absY;
      scrim.w = (float)frame.size.width;
      scrim.h = (float)frame.size.height;
      scrim.color =
          (uint32_t)std::lround(0.5f * fraction * 255.0f);
      scrim.nodeId = -1;
      scrim.opacity = nodeOpacity;
      scrim.transform = nodeTransform;
      ops.push_back(scrim);
    }
    if (children.size() > 1 && fraction > 0) {
      float navW = controlProps != nullptr &&
              controlProps->drawerWidth > 0
          ? (float)controlProps->drawerWidth
          : 280.0f;
      auto navIt = views_.find(children[1]);
      if (navIt != views_.end() &&
          navIt->second.view.layoutMetrics.frame.size.width > 0)
        navW = (float)navIt->second.view.layoutMetrics.frame.size.width;
      float shift = right ? (1.0f - fraction) * navW
                          : -(1.0f - fraction) * navW;
      // Right drawer: nav frame sits at the left edge in layout;
      // shift it to the right edge, then slide by fraction.
      float baseShift = right
          ? (float)frame.size.width - navW
          : 0.0f;
      emitNode(
          children[1], ops, absX + baseShift + shift, absY, nodeOpacity,
          nodeTransform, skipModals, cull);
    }
    sevyn::DrawOp pop;
    pop.kind = sevyn::DrawOp::Kind::PopClip;
    ops.push_back(pop);
    return;
  }

  // SafeAreaView: children pad by the host insets (window mode;
  // env override for the probe). The vendored descriptor mounts
  // it as a plain view — insets are the platform's job, here.
  if (isSafeAreaViewComponentName(view.componentName)) {
    float top = safeAreaTop_, right = safeAreaRight_;
    float bottom = safeAreaBottom_, left = safeAreaLeft_;
    stampOwn();
    for (auto child : it->second.children)
      emitNode(
          child, ops, absX + left, absY + top, nodeOpacity,
          nodeTransform, skipModals, cull);
    (void)right;
    (void)bottom;
    return;
  }

  // VirtualView renderState None (2): children are not rendered
  // (JS also unmounts them; this covers the commit in flight).
  if (isVirtualViewComponentName(view.componentName)) {
    auto* controlProps =
        dynamic_cast<const SevynControlProps*>(view.props.get());
    if (controlProps != nullptr && controlProps->renderState == 2) {
      stampOwn();
      return;
    }
  }

  // Fix 1 — a ScrollView clips its children to its frame and shifts
  // them by its content offset (see scrollOffsetFor): without this
  // the list paints at full height past the frame and past the tab
  // bar (the build16 Tokrah photo). PushClip nests — the painter
  // intersects with the current clip — so a ScrollView inside a
  // clipped parent composes.
  if (componentName == "ScrollView") {
    sevyn::DrawOp clip;
    clip.kind = sevyn::DrawOp::Kind::PushClip;
    clip.x = absX;
    clip.y = absY;
    clip.w = (float)frame.size.width;
    clip.h = (float)frame.size.height;
    clip.radius = radius;
    for (int k = 0; k < 4; k++) clip.radii[k] = radii[k];
    ops.push_back(clip);
    stampOwn();
    auto offset = scrollOffsetFor(view.tag);
    float refreshShift = 0;
    {
      facebook::react::Tag controlTag = refreshControlForScroll(view.tag);
      auto controlIt = views_.find(controlTag);
      if (controlTag != 0 && controlIt != views_.end()) {
        auto* controlProps = dynamic_cast<const SevynControlProps*>(
            controlIt->second.view.props.get());
        if (controlProps != nullptr) {
          if (refreshEffective(controlTag, *controlProps))
            refreshShift = 48.0f;
          else {
            auto pullIt = refreshPull_.find(view.tag);
            if (pullIt != refreshPull_.end())
              refreshShift = refreshDisplayedPull(pullIt->second) * 0.75f;
          }
        }
      }
    }
    ClipRect childClip{absX, absY, (float)frame.size.width,
                       (float)frame.size.height};
    if (cull.w > 0 && cull.h > 0) {
      float x0 = std::max(childClip.x, cull.x);
      float y0 = std::max(childClip.y, cull.y);
      float x1 = std::min(childClip.x + childClip.w, cull.x + cull.w);
      float y1 = std::min(childClip.y + childClip.h, cull.y + cull.h);
      childClip = ClipRect{x0, y0, std::max(0.0f, x1 - x0),
                           std::max(0.0f, y1 - y0)};
    }
    for (auto child : it->second.children)
      emitNode(
          child, ops, absX - offset.x, absY - offset.y + refreshShift,
          nodeOpacity, nodeTransform, skipModals, childClip);
    // RefreshControl header over the top edge (unscrolled, inside
    // the clip): spinner + title while refreshing or pulling.
    {
      size_t headerStart = ops.size();
      emitRefreshHeader(
          view.tag, absX, absY, (float)frame.size.width, ops);
      for (size_t i = headerStart; i < ops.size(); i++) {
        ops[i].opacity = nodeOpacity;
        ops[i].transform = nodeTransform;
      }
    }
    sevyn::DrawOp pop;
    pop.kind = sevyn::DrawOp::Kind::PopClip;
    ops.push_back(pop);
    return;
  }

  // overflow:"hidden" (getClipsContentToBounds): children clip to
  // this view's rounded bounds. Without it a square photo inside
  // a rounded card bleeds over the card's corners; with the
  // radius on the clip both painters cut the corners round. The
  // view's own background/image above already painted unclipped
  // (they carry the radius themselves).
  if (clipsContent && !it->second.children.empty()) {
    sevyn::DrawOp clip;
    clip.kind = sevyn::DrawOp::Kind::PushClip;
    clip.x = absX;
    clip.y = absY;
    clip.w = (float)frame.size.width;
    clip.h = (float)frame.size.height;
    clip.radius = radius;
    for (int k = 0; k < 4; k++) clip.radii[k] = radii[k];
    ops.push_back(clip);
    stampOwn();
    for (auto child : it->second.children)
      emitNode(child, ops, absX, absY, nodeOpacity, nodeTransform, skipModals, cull);
    sevyn::DrawOp pop;
    pop.kind = sevyn::DrawOp::Kind::PopClip;
    ops.push_back(pop);
    return;
  }

  stampOwn();
  for (auto child : it->second.children)
    emitNode(child, ops, absX, absY, nodeOpacity, nodeTransform, skipModals, cull);
}

} // namespace sevyn::fabric
