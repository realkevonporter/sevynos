// SevynOS v2 B1b — Fabric runtime bootstrap (see sevyn-fabric.h).
//
// One app = one FabricRuntime = one sevyn-rn-host process. The
// bootstrap, in order:
//   1. ContextContainer + the SevynOS TextLayoutManager (registered
//      under "TextLayoutManager"; the Paragraph descriptor reads it
//      from the container — if it is absent the Paragraph falls back
//      to a stub that measures 0) + the SevynOS ImageManager (B1d,
//      registered under ImageManagerKey; the Image descriptor reads
//      it from the container — if it is absent the descriptor falls
//      back to the vendored cxx stub, which never loads anything).
//   2. RuntimeExecutor (immediate-invoke: all Fabric work happens on
//      the host's JS thread) + RuntimeScheduler + its JS binding
//      (UIManagerBinding's completeRoot calls
//      RuntimeSchedulerBinding::getBinding, so it must be installed
//      before the bundle runs; the Scheduler reads the scheduler
//      from the ContextContainer under RuntimeSchedulerKey, so it
//      goes in before the Scheduler is created).
//   3. SchedulerToolbox (component registry factory, runtime
//      executor, event-beat factory) + Scheduler + UIManagerBinding
//      (installs global.nativeFabricUIManager, which the JS Fabric
//      renderer calls through) + the callable-module registry
//      (installs global.RN$registerCallableModule, which the bundle's
//      registerCallableModule calls when RN$Bridgeless is true).
//   4. The single root surface (SurfaceId 1, one surface, one root),
//      constrained to the surface size, LTR, then registered +
//      started (start() calls UIManager::startSurface, which creates
//      the root ShadowTree; the bundle's runApplication renders into
//      it).
#include "sevyn-fabric.h"

#include <atomic>
#include <cstdlib>
#include <filesystem>
#include <mutex>
#include <cmath>
#include <queue>
#include <unordered_map>

#include <folly/dynamic.h>
#include <jsi/jsi.h>
#include <react/featureflags/ReactNativeFeatureFlags.h>
#include <react/featureflags/ReactNativeFeatureFlagsDefaults.h>
#include <react/nativemodule/dom/NativeDOM.h>
#include <react/nativemodule/idlecallbacks/NativeIdleCallbacks.h>
#include <react/nativemodule/microtasks/NativeMicrotasks.h>
#include <react/renderer/animated/AnimatedModule.h>
#include <react/renderer/animated/NativeAnimatedNodesManagerProvider.h>
#include <react/renderer/componentregistry/ComponentDescriptorProvider.h>
#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>
#include <react/renderer/componentregistry/ComponentDescriptorRegistry.h>
#include <react/renderer/components/image/ImageComponentDescriptor.h>
#include <react/renderer/components/modal/ModalHostViewComponentDescriptor.h>
#include <react/renderer/components/root/RootComponentDescriptor.h>
#include <react/renderer/components/safeareaview/SafeAreaViewComponentDescriptor.h>
#include <react/renderer/components/scrollview/ScrollViewComponentDescriptor.h>
#include <react/renderer/components/text/ParagraphComponentDescriptor.h>
#include <react/renderer/components/text/RawTextComponentDescriptor.h>
#include <react/renderer/components/text/TextComponentDescriptor.h>
#include <react/renderer/components/view/AccessibilityPrimitives.h>
#include <react/renderer/components/view/PointerEvent.h>
#include <react/renderer/components/view/Touch.h>
#include <react/renderer/components/view/TouchEvent.h>
#include <react/renderer/components/view/TouchEventEmitter.h>
#include <react/renderer/components/view/ViewComponentDescriptor.h>
#include <react/renderer/components/view/ViewProps.h>
#include <react/renderer/core/EventDispatcher.h>
#include <react/renderer/core/ReactEventPriority.h>
#include <react/renderer/imagemanager/ImageResponseObserver.h>
#include <react/renderer/mounting/ShadowTree.h>
#include <react/renderer/mounting/ShadowTreeRegistry.h>
#include <react/renderer/runtimescheduler/RuntimeScheduler.h>
#include <react/renderer/runtimescheduler/RuntimeSchedulerBinding.h>
#include <react/renderer/scheduler/Scheduler.h>
#include <react/renderer/scheduler/SchedulerToolbox.h>
#include <react/renderer/scheduler/SurfaceHandler.h>
#include <react/renderer/uimanager/PointerEventsProcessor.h>
#include <react/renderer/uimanager/UIManager.h>
#include <react/renderer/uimanager/UIManagerBinding.h>
#include <react/utils/ContextContainer.h>
#include <ReactCommon/CallInvoker.h>
#include <ReactCommon/TurboModuleWithJSIBindings.h>

#include "common.h"
#include "sevyn-event-beat.h"
#include "sevyn-frame-clock.h"
#include "sevyn-image-manager.h"
#include "sevyn-blur-view.h"
#include "sevyn-controls.h"
#include "sevyn-game-view.h"
#include "sevyn-map-view.h"
#include "sevyn-modal.h"
#include "sevyn-view-props.h"
#include "sevyn-scheduler-delegate.h"
#include "sevyn-text-input.h"
#include "sevyn-text-layout-manager.h"
#include "sevyn-web-view.h"

namespace sevyn::fabric {

namespace {

// The component registry factory: Meta's ConcreteComponentDescriptors,
// as-is (DESIGN.md §1.4) — plus the SevynOS TextInput descriptor
// (W6). RN 0.88.1 has no cross-platform TextInput descriptor (only
// AndroidTextInput and iOS TextInput exist, and neither ports
// cleanly — see sevyn-text-input.h), so SevynOS registers its own
// under the unified name "TextInput" — the name
// ComponentDescriptorRegistry::at() looks up after
// componentNameByReactViewName() maps both JS uiViewClassNames
// (RCTSinglelineTextInputView / RCTMultilineTextInputView, because
// Metro builds Fabric bundles with platform "ios") to it, exactly
// like Meta's iOS TextInputComponentName.
facebook::react::ComponentDescriptorRegistry::Shared makeRegistry(
    const facebook::react::EventDispatcher::Weak& eventDispatcher,
    const std::shared_ptr<const facebook::react::ContextContainer>& contextContainer) {
  using namespace facebook::react;
  // The provider registry MUST outlive this factory call: the
  // ComponentDescriptorRegistry it creates holds providerRegistry_ as
  // a reference to this object, and any later at() miss calls
  // request() on it. A stack local is destroyed at return, so the
  // first miss segfaulted inside request() (the #418 crash — the
  // lookup missed on the TextInput name, and request() ran on the
  // destroyed local). A function-local static lives for the process;
  // add() is idempotent (it early-returns for an already-registered
  // handle), so a second factory call re-adding the same providers
  // is a no-op.
  static ComponentDescriptorProviderRegistry providerRegistry;
  providerRegistry.add(concreteComponentDescriptorProvider<RootComponentDescriptor>());
  // SevynView: vendored View + elevation (sevyn-view-props.h).
  providerRegistry.add(concreteComponentDescriptorProvider<SevynViewComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<ScrollViewComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<ParagraphComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<TextComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<RawTextComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<ImageComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynModalComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SafeAreaViewComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynTextInputComponentDescriptor>());
  // Sevyn Maps S3: the native MapView descriptor (name
  // "SevynMapView" — JS uiViewClassName == registry name).
  providerRegistry.add(concreteComponentDescriptorProvider<SevynMapComponentDescriptor>());
  // expo-blur: the native BlurView descriptor (name
  // "SevynBlurView" — JS uiViewClassName == registry name).
  providerRegistry.add(concreteComponentDescriptorProvider<SevynBlurComponentDescriptor>());
  // Sevyn Browser: the native WebView descriptor (name
  // "SevynWebView" — JS uiViewClassName == registry name).
  providerRegistry.add(concreteComponentDescriptorProvider<SevynWebComponentDescriptor>());
  // Engine slice 2: the native game surface descriptor (name
  // "SevynGameView" — JS uiViewClassName == registry name).
  providerRegistry.add(concreteComponentDescriptorProvider<SevynGameComponentDescriptor>());
  // Core controls (Switch / ActivityIndicator / RefreshControl):
  // the vendored JS specs are interfaceOnly, so SevynOS owns these
  // descriptors (sevyn-controls.h). iOS names are what Metro's
  // ios-platform bundles render; the Android aliases resolve the
  // same paint/interaction for an android-platform bundle.
  providerRegistry.add(concreteComponentDescriptorProvider<SevynSwitchComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynAndroidSwitchComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynActivityIndicatorComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynPullToRefreshComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynAndroidSwipeRefreshComponentDescriptor>());
  // Track F: the remaining vendored core components with no
  // Fabric descriptor (Drawer/Progress/InputAccessory/
  // DebuggingOverlay/VirtualView) — same SevynOS-owned pattern.
  providerRegistry.add(concreteComponentDescriptorProvider<SevynDrawerLayoutComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynProgressBarComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynInputAccessoryComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynDebuggingOverlayComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynVirtualViewComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SevynVirtualViewExperimentalComponentDescriptor>());
  ComponentDescriptorParameters parameters{
      .eventDispatcher = eventDispatcher,
      .contextContainer = contextContainer,
      .flavor = nullptr,
  };
  return providerRegistry.createComponentDescriptorRegistry(parameters);
}

// A text leaf (a Paragraph, or a raw-text node if one ever appears
// as a hit target): layout-only, never a press target. The responder
// system negotiates from the target, and a text leaf is not the
// element that owns the press — its View ancestor is.
bool isTextLeaf(const facebook::react::ShadowNode& node) {
  auto name = node.getComponentName();
  if (name == nullptr)
    return false;
  std::string componentName(name);
  return componentName == "Paragraph" || componentName == "RCTRawText";
}

// W5: the feature-flag override that turns the native Animated backend
// on. Extends the defaults and flips exactly three flags —
// cxxNativeAnimatedEnabled (the JS Animated implementation takes the
// native path), useSharedAnimatedBackend (the Scheduler builds the
// AnimationBackend and hands it the B1e frame clock), and
// enableBridgelessArchitecture (SevynOS is a bridgeless/Fabric host;
// the RuntimeScheduler reads it in its constructor to pick the Modern
// implementation). Installed via ReactNativeFeatureFlags::override as
// the FIRST statement of the FabricRuntime constructor — it MUST run
// before the RuntimeScheduler is constructed, because the Scheduler's
// constructor reads enableBridgelessArchitecture and any flag read
// before override() makes override() throw ("Feature flags were
// accessed before being overridden"). Process-global; one runtime per
// process, so no reset.
class SevynFeatureFlagsProvider final
    : public facebook::react::ReactNativeFeatureFlagsDefaults {
 public:
  bool cxxNativeAnimatedEnabled() override {
    return true;
  }
  bool useSharedAnimatedBackend() override {
    return true;
  }
  bool enableBridgelessArchitecture() override {
    return true;
  }
};

// W5: the CallInvoker the AnimatedModule needs. RuntimeScheduler is
// NOT a CallInvoker in 0.88, and RuntimeSchedulerCallInvoker is
// deprecated in favour of ReactInstance::createJSCallInvoker() —
// which needs a ReactInstance the host does not use (it builds the
// Scheduler directly). This tiny adapter posts through the same
// RuntimeScheduler that drives all other JS work, so async calls are
// ordered against the host's JS execution. The backend uses the
// invoker only in requestAsyncFlushForSurfaces (an empty commit on
// the JS thread, to push updated shadow nodes to React).
class SevynCallInvoker final : public facebook::react::CallInvoker {
 public:
  explicit SevynCallInvoker(
      std::weak_ptr<facebook::react::RuntimeScheduler> runtimeScheduler)
      : runtimeScheduler_(std::move(runtimeScheduler)) {}

  void invokeAsync(facebook::react::CallFunc&& func) noexcept override {
    if (auto runtimeScheduler = runtimeScheduler_.lock()) {
      runtimeScheduler->scheduleWork(
          [func = std::move(func)](facebook::jsi::Runtime& rt) mutable {
            func(rt);
          });
    }
  }

  void invokeSync(facebook::react::CallFunc&& func) override {
    if (auto runtimeScheduler = runtimeScheduler_.lock()) {
      runtimeScheduler->executeNowOnTheSameThread(
          [func = std::move(func)](facebook::jsi::Runtime& rt) mutable {
            func(rt);
          });
    }
  }

  void invokeAsync(
      facebook::react::SchedulerPriority priority,
      facebook::react::CallFunc&& func) noexcept override {
    if (auto runtimeScheduler = runtimeScheduler_.lock()) {
      runtimeScheduler->scheduleTask(
          priority,
          [func = std::move(func)](facebook::jsi::Runtime& rt) mutable {
            func(rt);
          });
    }
  }

 private:
  std::weak_ptr<facebook::react::RuntimeScheduler> runtimeScheduler_;
};

// The path from `node` down to the node with `tag`, as a stack from
// the root to the target (inclusive). False when the tag is not under
// `node` — the caller then keeps the hit node as-is.
bool findPathToTag(
    const std::shared_ptr<const facebook::react::ShadowNode>& node,
    facebook::react::Tag tag,
    std::vector<std::shared_ptr<const facebook::react::ShadowNode>>& path) {
  path.push_back(node);
  if (node->getTag() == tag)
    return true;
  for (const auto& child : node->getChildren()) {
    if (findPathToTag(child, tag, path))
      return true;
  }
  path.pop_back();
  return false;
}

} // namespace

// ImageLoader probe state (getSize/prefetch): one in-flight
// requestImage whose observer records the verdict here. The JS
// stub registry polls it on the JS thread (pollImageProbe) and
// settles the spec Promise there — a JS function is never called
// from the manager's fetch thread, and no jsi value crosses
// threads. The coordinator is retained so the request lives
// until the poll collects it.
struct ImageProbeState {
  std::mutex mutex;
  int state = 0; // 0 pending, 1 ok, 2 error
  int width = 0;
  int height = 0;
  std::string error;
  std::shared_ptr<
      const facebook::react::ImageResponseObserverCoordinator>
      coordinator;
};

class ImageProbeObserver final
    : public facebook::react::ImageResponseObserver {
 public:
  explicit ImageProbeObserver(std::shared_ptr<ImageProbeState> probe)
      : probe_(std::move(probe)) {}
  void didReceiveProgress(float, int64_t, int64_t) const override {}
  void didReceiveImage(
      const facebook::react::ImageResponse& response) const override {
    std::lock_guard<std::mutex> lock(probe_->mutex);
    if (probe_->state != 0)
      return;
    probe_->state = 1;
    if (auto metadata = std::static_pointer_cast<SevynImageMetadata>(
            response.getMetadata())) {
      probe_->width = metadata->width;
      probe_->height = metadata->height;
    }
  }
  void didReceiveFailure(
      const facebook::react::ImageLoadError& error) const override {
    std::lock_guard<std::mutex> lock(probe_->mutex);
    if (probe_->state != 0)
      return;
    probe_->state = 2;
    probe_->error = "image failed to load";
    if (auto text =
            std::static_pointer_cast<std::string>(error.getError()))
      probe_->error = *text;
  }

 private:
  std::shared_ptr<ImageProbeState> probe_;
};

struct FabricRuntime::Impl {
  // Destruction order is reverse declaration. The Scheduler must die
  // before the RuntimeScheduler (the EventBeat holds a reference to
  // it), and the SurfaceHandler must die before the Scheduler (it
  // holds the UIManager link). The jsi runtime outlives all of these
  // — the host destroys the FabricRuntime before the runtime.
  std::shared_ptr<const facebook::react::ContextContainer> contextContainer;
  std::shared_ptr<facebook::react::RuntimeScheduler> runtimeScheduler;
  std::shared_ptr<facebook::react::RuntimeSchedulerBinding> runtimeSchedulerBinding;
  std::shared_ptr<SevynTextLayoutManager> textLayoutManager;
  // B1d: the platform ImageManager (owned here so it lives as long as
  // the runtime; the ContextContainer holds a second shared_ptr to
  // it under ImageManagerKey).
  std::shared_ptr<SevynImageManager> imageManager;
  // ImageLoader probes (getSize/prefetch), by id; JS-thread only
  // bookkeeping (the verdict inside each probe is mutex-guarded).
  std::unordered_map<int, std::shared_ptr<ImageProbeState>> imageProbes;
  int nextImageProbeId = 1;
  bool layoutRtl = false;
  // W6: the TextInput editing sessions (owned here; the delegate's
  // mount holds a second shared_ptr so it can render from them, and
  // the delegate's command handler routes JS commands back here).
  std::shared_ptr<SevynTextInputSessions> textInputSessions;
  // Sevyn Maps S3: the map sessions (owned here; the delegate's
  // mount holds a second shared_ptr so it can sync/render from
  // them, and the delegate's command handler routes setCamera
  // back here). Backends live and die on this JS thread (S2).
  std::shared_ptr<SevynMapSessions> mapSessions;
  // Sevyn Browser: the web sessions (owned here; the delegate's
  // mount holds a second shared_ptr so it can sync from props
  // and emit the WebFrame op, and pointer/scroll/key forwarding
  // below routes into them). Each session's connection thread
  // lives inside the session; bookkeeping is JS-thread only.
  std::shared_ptr<SevynWebSessions> webSessions;
  // Gap unit 18: the host's text-input-active report, wired to the
  // sessions' focus-change hook by setTextInputActiveCallback.
  TextInputActiveCallback textInputActiveCallback;
  ClipboardReadCallback clipboardRead;
  ClipboardWriteCallback clipboardWrite;
  TextMenuCallback textMenu;
  // Tag of the field whose context menu is open (0 = none).
  facebook::react::Tag textMenuTag = 0;
  std::unique_ptr<SevynSchedulerDelegate> delegate;
  std::unique_ptr<facebook::react::Scheduler> scheduler;
  std::unique_ptr<facebook::react::SurfaceHandler> surfaceHandler;
  // Meta's pointer-event processor (B1c): hover + pointer-event
  // bookkeeping for the raw pointer feed. It keeps its own active-
  // pointer state across down/move/up, so it lives here, not on the
  // stack of one dispatch call.
  facebook::react::PointerEventsProcessor pointerEvents_;
  // Fix 1 — drag-scroll state: a pointer drag that moves past the
  // threshold scrolls the ScrollView under the pointer (content
  // follows the finger); below the threshold it is a tap. The
  // processor above keeps its own state; this is the host's gesture
  // bookkeeping for the same drag.
  bool dragActive = false;
  bool dragScrolling = false;
  double dragAnchorX = 0, dragAnchorY = 0;
  double dragLastX = 0, dragLastY = 0;
  // Slider-drag fix — pointer capture + drag-scroll suppression.
  // pointerCaptureTag is the left-down target: move/up dispatch to
  // it (not to whatever is under the pointer now), so a drag that
  // leaves the thumb/track keeps feeding the control that claimed
  // the press, matching platform capture. Set on a left down that
  // reaches the drag bookkeeping (web/map downs return earlier and
  // own their stream instead); cleared after the left up dispatch.
  // Hover moves (no button held) never use it — they hit-test
  // fresh. dragScrollSuppressed is set at down (pointer or first
  // touch finger) when the down target or an ancestor is
  // adjustable/slider: Fix 1 drag-scroll must not steal that drag
  // and scroll the enclosing ScrollView out from under the thumb.
  // Cleared when the drag ends (left up / last finger up).
  facebook::react::Tag pointerCaptureTag = 0;
  bool dragScrollSuppressed = false;
  facebook::react::Tag textSelectTag = 0;
  // Mouse buttons currently held (W3C bitmask: 1 left, 2 right,
  // 4 middle). Touch synthesis is left-button only: a right/middle
  // press is a pointer event, never a tap/pan for JS recognisers,
  // and a hover move (no button) is pointer-only too.
  int mouseButtonsHeld = 0;
  // Multi-touch state (nav slice): active wl_touch points by id,
  // the target the first finger resolved, and whether the stream
  // was routed into the pointer path (map/web ownership).
  std::unordered_map<int, std::pair<double, double>> touchPoints;
  facebook::react::Tag touchTargetTag = 0;
  int touchPrimaryId = -1;
  bool touchRoutedToPointer = false;
  // Sevyn Maps S5 — host-side map gesture ownership: a pointer
  // down whose hit target IS a SevynMapView starts a map gesture
  // (chrome children over the map hit first and keep their own
  // presses). Mode is chosen by the modifier snapshot at the
  // down: plain drag pans, Ctrl/Cmd-drag rotates, Alt-drag tilts;
  // the wheel zooms around the pointer (dispatchScroll). A down/up
  // within the tap threshold is a press (onPress with the tapped
  // coordinate). Touch pinch/rotate needs wl_touch, which SevynOS
  // does not subscribe to yet — the session transforms below are
  // the same ones a two-finger stream will drive.
  bool mapGestureActive = false;
  facebook::react::Tag mapGestureTag = 0;
  int mapGestureMode = 0; // 0 pan, 1 rotate, 2 pitch
  double mapGestureAnchorX = 0, mapGestureAnchorY = 0;
  double mapGestureLastX = 0, mapGestureLastY = 0;
  // The map's painted frame origin at gesture start, for
  // surface->map-local conversion.
  double mapGestureOriginX = 0, mapGestureOriginY = 0;
  // Sevyn Browser — host-side web pointer ownership, the map
  // gesture shape: a pointer down whose hit target IS a
  // SevynWebView focuses its tab and the whole stream (down /
  // move / up, plus hover moves over the view) forwards to
  // sevyn-webd as input packets; app chrome over the page
  // resolves to its own tag first and keeps its presses. The
  // focused tag also owns the keyboard (dispatchKey forwards
  // key-down/up to the page) until a down elsewhere blurs it.
  bool webGestureActive = false;
  facebook::react::Tag webGestureTag = 0;
  int webGestureButton = 1;
  double webGestureOriginX = 0, webGestureOriginY = 0;
  facebook::react::Tag webFocusedTag = 0;
  // DrawerLayoutAndroid edge-swipe / scrim gesture ownership
  // (Track 4): a left down the mount's drawerGestureTagAt claims
  // (closed edge strip / open scrim) owns the whole stream; the
  // mount tracks the fraction and settles on release.
  bool drawerGestureActive = false;
  facebook::react::Tag drawerGestureTag = 0;
  // Click-count tracking for the daemon's pressCount (WPE needs
  // the real count on down for double-click selection): a down
  // within 500 ms and 4 px of the previous one increments it.
  long long webLastDownMs = 0;
  double webLastDownX = 0, webLastDownY = 0;
  int webClickCount = 0;
  // Last modifier snapshot from pointer/key events: the scroll
  // feed carries no modifiers, so a Ctrl-wheel reads the state
  // the Ctrl key-down already reported here.
  bool lastShift = false, lastCtrl = false, lastAlt = false,
       lastMeta = false;
  // The beat the Scheduler created via the toolbox factory (owned by
  // the Scheduler; a non-owning pointer, valid while the Scheduler
  // lives).
  SevynEventBeat* eventBeat = nullptr;
  // B1e: the present-driven frame clock (owned here; handed to the
  // Scheduler through the toolbox — see the constructor). The
  // Scheduler only uses it when useSharedAnimatedBackend() is true,
  // and the AnimationBackend (when W5 wires one) holds its own
  // shared_ptr, so the clock outlives this Impl whenever a backend
  // is attached.
  std::shared_ptr<SevynFrameClock> frameClock;
  // Deferred RuntimeExecutor queue (Fabric async-commit fix): the
  // executor posts event-loop callbacks here instead of invoking
  // them immediately; the host drains them on its tick (see the
  // executor below). Deferring is what keeps the reconciler's
  // scheduling ordering correct.
  std::queue<std::function<void(facebook::jsi::Runtime&)>> deferredExecutorQueue;
  // Guard shared with SevynEventBeat: > 0 while a synchronous
  // beat is being induced. executeNowOnTheSameThread blocks
  // until the executor invokes its capture block, so during a
  // sync beat the executor must run inline, not deferred
  // (see SevynEventBeat::induceBeat).
  std::shared_ptr<std::atomic<int>> executorSyncDepth =
      std::make_shared<std::atomic<int>>(0);
  // W5: the real AnimatedModule (created lazily on the first
  // Sevyn.getTurboModule("NativeAnimatedModule"); one per runtime).
  // The module owns its nodes manager (shared-backend path) through
  // the provider; the backend holds the clock + a weak UIManager, so
  // the module is safe to destroy with the runtime.
  std::shared_ptr<facebook::react::AnimatedModule> animatedModule;
  // Fix 2: Meta's real NativeDOM TurboModule (created lazily on the
  // first Sevyn.getTurboModule("NativeDOMCxx"); one per runtime).
  // The new event pipeline's responder negotiation walks the tap
  // target's ancestors through NativeDOM.getParentNode — without
  // this module the stub registry answered with a no-op Proxy and a
  // Pressable tapped on a child View never fired onPress.
  std::shared_ptr<facebook::react::NativeDOM> nativeDOM;
  // Meta's real NativeIdleCallbacks / NativeMicrotasks TurboModules
  // (created lazily on first Sevyn.getTurboModule; one per runtime).
  // Idle callbacks schedule on the RuntimeScheduler idle queue
  // (RuntimeSchedulerBinding is installed in the constructor);
  // microtasks enqueue on the Hermes job queue via
  // runtime.queueMicrotask, drained by the Modern RuntimeScheduler
  // after each task. Without these the JS fallback ran idle
  // callbacks on the next macrotask and demoted microtasks to
  // setTimeout(0) ordering.
  std::shared_ptr<facebook::react::NativeIdleCallbacks> nativeIdleCallbacks;
  std::shared_ptr<facebook::react::NativeMicrotasks> nativeMicrotasks;
  bool surfaceRegistered = false;
  bool surfaceStarted = false;
  int width = 0;
  int height = 0;
  std::string moduleName;
  // Callable modules registered by the bundle through
  // global.RN$registerCallableModule (Meta's ReactInstance keeps the
  // same map; its callFunctionOnModule reads it back). Nothing on
  // SevynOS reads it back yet — AppRegistryBinding::startSurface reads
  // global.RN$AppRegistry directly — so the map is write-only in B1b.
  // Event dispatch (B1c) does NOT need a callFunctionOnModule accessor:
  // Fabric events flow through the EventDispatcher → EventQueue → the
  // host-induced beat into JS, not through callable modules.
  std::unordered_map<std::string, facebook::jsi::Function> callableModules;
};

// --- W6 TextInput: host-side editing ------------------------------------
// All of these run on the JS thread, synchronously inside a dispatch
// (pointer / key / command). The sessions own the edited text; the
// shadow tree is read-only here — a keystroke's onChange round-trips
// through JS and comes back as a commit, which is what updates the
// props/state. The mount re-presents from the sessions immediately,
// so the field shows the typed character before the JS round-trip
// lands (the same reason a platform shows the keystroke at once).
namespace {

// The current root of the app's single surface (SurfaceId 1), or
// nullptr when nothing is mounted yet.
std::shared_ptr<const facebook::react::ShadowNode> currentRoot(
    facebook::react::UIManager* uiManager) {
  if (!uiManager)
    return nullptr;
  std::shared_ptr<const facebook::react::ShadowNode> root;
  uiManager->getShadowTreeRegistry().visit(
      1, [&root](const facebook::react::ShadowTree& shadowTree) {
        root = shadowTree.getCurrentRevision().rootShadowNode;
      });
  return root;
}

// The node with `tag` under `node` (depth-first), or nullptr.
std::shared_ptr<const facebook::react::ShadowNode> findNodeByTag(
    const std::shared_ptr<const facebook::react::ShadowNode>& node,
    facebook::react::Tag tag) {
  if (!node)
    return nullptr;
  if (node->getTag() == tag)
    return node;
  for (const auto& child : node->getChildren()) {
    if (auto found = findNodeByTag(child, tag))
      return found;
  }
  return nullptr;
}

// Slider-drag fix — is this node a slider-like control? JS sets
// accessibilityRole="adjustable" (MultiSlider's container) or
// role="slider"; the vendored AccessibilityProps keeps both
// spellings (accessibilityRole string, role enum) and derives
// accessibilityTraits from only one of them (role wins, and
// "slider" derives no Adjustable trait), so check all three.
// ViewProps is BaseViewProps, which carries AccessibilityProps;
// non-view props (Paragraph etc.) cast to nullptr and never match.
bool nodeIsAdjustable(const facebook::react::ShadowNode& node) {
  const auto* props =
      dynamic_cast<const facebook::react::ViewProps*>(node.getProps().get());
  if (props == nullptr)
    return false;
  return props->accessibilityRole == "adjustable" ||
         props->accessibilityRole == "slider" ||
         props->role == facebook::react::Role::Slider ||
         (props->accessibilityTraits &
          facebook::react::AccessibilityTraits::Adjustable) !=
             facebook::react::AccessibilityTraits::None;
}

// True when the node with `tag`, or any ancestor of it, is
// adjustable/slider (the hit may land on a child of the control).
bool pathHasAdjustable(
    const std::shared_ptr<const facebook::react::ShadowNode>& root,
    facebook::react::Tag tag) {
  std::vector<std::shared_ptr<const facebook::react::ShadowNode>> path;
  if (!root || !findPathToTag(root, tag, path))
    return false;
  for (const auto& node : path) {
    if (nodeIsAdjustable(*node))
      return true;
  }
  return false;
}

// Slider-drag fix — the event offsetPoint for a target: (x, y)
// relative to the target's painted frame origin (the mount's
// frameRectFor, the same conversion the web/map gesture owners
// use; scroll offsets of enclosing ScrollViews are already in
// it). JS reads this as locationX/locationY, which RN defines as
// target-relative — sending the absolute page point made every
// slider compute its value from window coordinates and jump to
// the end. Falls back to the page point when the target is not
// mounted (frameRectFor false), the pre-fix behaviour. Note
// frameRectFor does not apply ancestor transforms, so offsets
// under a transformed ancestor are approximate, as they already
// were for web/map.
facebook::react::Point offsetPointFor(
    SevynSchedulerDelegate* delegate, facebook::react::Tag tag, double x,
    double y) {
  float rectX = 0, rectY = 0, rectW = 0, rectH = 0;
  if (delegate != nullptr &&
      delegate->frameRectFor(tag, &rectX, &rectY, &rectW, &rectH)) {
    return facebook::react::Point{(facebook::react::Float)(x - rectX),
                                  (facebook::react::Float)(y - rectY)};
  }
  return facebook::react::Point{(facebook::react::Float)x,
                                (facebook::react::Float)y};
}

std::shared_ptr<const facebook::react::TextInputEventEmitter> textInputEmitterOf(
    const facebook::react::ShadowNode& node) {
  return std::dynamic_pointer_cast<const facebook::react::TextInputEventEmitter>(
      node.getEventEmitter());
}

// Fire one TextInput event on `node`'s own emitter, with the JS
// contract's metrics (text, selection in UTF-16 units, eventCount,
// target). layoutMeasurement / contentSize stay 0: a ShadowNode
// carries no layout metrics (only a ShadowView does), and the JS
// payloads for these events do not use them — the scroll payload
// does, and this runtime never fires onScroll.
void fireTextInputEvent(
    const facebook::react::ShadowNode& node,
    const TextInputSession& session,
    const std::string& text,
    void (facebook::react::TextInputEventEmitter::*method)(
        const facebook::react::TextInputEventEmitter::Metrics&) const) {
  auto emitter = textInputEmitterOf(node);
  if (!emitter)
    return;
  facebook::react::TextInputEventEmitter::Metrics metrics;
  metrics.text = text;
  size_t lo = std::min(session.anchor, session.cursor);
  size_t hi = std::max(session.anchor, session.cursor);
  metrics.selectionRange.location = (int)utf8Utf16IndexForByteOffset(text, lo);
  metrics.selectionRange.length =
      (int)(utf8Utf16IndexForByteOffset(text, hi) - utf8Utf16IndexForByteOffset(text, lo));
  metrics.eventCount = session.eventCount;
  metrics.target = node.getTag();
  metrics.containerSize = metrics.layoutMeasurement;
  metrics.zoomScale = 1;
  (emitter.get()->*method)(metrics);
}

// Fire onKeyPress. `text` is the pressed key as a string: the JS
// payload maps "" to "Backspace" and "\n" to "Enter" (see
// keyPressMetricsPayload in TextInputEventEmitter.cpp).
void fireKeyPress(
    const facebook::react::ShadowNode& node,
    const std::string& text,
    int eventCount) {
  auto emitter = textInputEmitterOf(node);
  if (!emitter)
    return;
  facebook::react::TextInputEventEmitter::KeyPressMetrics metrics;
  metrics.text = text;
  metrics.eventCount = eventCount;
  emitter->onKeyPress(metrics);
}

// The props of a TextInput node, or nullptr when the node is not a
// TextInput at all (its props are some other type).
const SevynTextInputProps* textInputPropsOf(
    const facebook::react::ShadowNode& node) {
  if (!isTextInputComponentName(node.getComponentName()))
    return nullptr;
  return dynamic_cast<const SevynTextInputProps*>(node.getProps().get());
}

void focusTextInput(FabricRuntime::Impl& impl, facebook::react::Tag tag) {
  auto root = currentRoot(impl.scheduler->getUIManager().get());
  auto node = findNodeByTag(root, tag);
  const SevynTextInputProps* props = node ? textInputPropsOf(*node) : nullptr;
  // Read-only fields still focus: selection + copy work there,
  // editing stays gated in the key/menu handlers.
  if (props == nullptr)
    return;
  auto sessions = impl.textInputSessions;
  if (sessions->isFocused(tag))
    return;
  // Blur the previously focused field first (onBlur + onEndEditing,
  // in that order — the JS blur path runs both).
  if (auto prev = sessions->focusedTag()) {
    if (auto prevNode = findNodeByTag(root, *prev)) {
      if (auto* prevSession = sessions->sessionFor(*prev)) {
        fireTextInputEvent(
            *prevNode, *prevSession, prevSession->text,
            &facebook::react::TextInputEventEmitter::onBlur);
        fireTextInputEvent(
            *prevNode, *prevSession, prevSession->text,
            &facebook::react::TextInputEventEmitter::onEndEditing);
      }
    }
    sessions->clearFocus();
  }
  auto& session =
      sessions->ensureSession(tag, props->text, props->mostRecentEventCount);
  sessions->setFocusedTag(tag);
  fireTextInputEvent(
      *node, session, session.text,
      &facebook::react::TextInputEventEmitter::onFocus);
  logLine("SEVYN_TEXTINPUT focus tag=%d", (int)tag);
  if (impl.delegate)
    impl.delegate->represent();
}

void blurTextInput(FabricRuntime::Impl& impl, facebook::react::Tag tag) {
  auto sessions = impl.textInputSessions;
  if (!sessions->isFocused(tag))
    return;
  if (auto node = findNodeByTag(currentRoot(impl.scheduler->getUIManager().get()), tag)) {
    if (auto* session = sessions->sessionFor(tag)) {
      fireTextInputEvent(
          *node, *session, session->text,
          &facebook::react::TextInputEventEmitter::onBlur);
      fireTextInputEvent(
          *node, *session, session->text,
          &facebook::react::TextInputEventEmitter::onEndEditing);
    }
  }
  sessions->clearFocus();
  logLine("SEVYN_TEXTINPUT blur tag=%d", (int)tag);
  if (impl.delegate)
    impl.delegate->represent();
}

void blurFocusedTextInput(FabricRuntime::Impl& impl) {
  if (auto tag = impl.textInputSessions->focusedTag())
    blurTextInput(impl, *tag);
}

// --- TextInput clipboard / selection (shared by keys + menu) --------
// Selection text: the selected range, or the WHOLE value when the
// caret is collapsed (the legacy renderer's selectionTextFor rule —
// Ctrl+C with no selection copies the field, never nothing).
std::string selectionTextOf(const TextInputSession& session) {
  size_t lo = std::min(session.anchor, session.cursor);
  size_t hi = std::max(session.anchor, session.cursor);
  if (lo == hi)
    return session.text;
  return session.text.substr(lo, hi - lo);
}

bool copySelection(FabricRuntime::Impl& impl, const TextInputSession& session) {
  if (!impl.clipboardWrite)
    return false;
  std::string text = selectionTextOf(session);
  if (text.empty())
    return false;
  bool ok = impl.clipboardWrite(text);
  // Length only — clipboard contents are never logged.
  logLine("SEVYN_TEXTINPUT copy len=%zu ok=%d", text.size(), ok ? 1 : 0);
  return ok;
}

// Delete the selection (or whole value when collapsed, matching
// copy's whole-value rule). Caller fires onChange.
bool deleteSelectionOrAll(TextInputSession& session) {
  size_t lo = std::min(session.anchor, session.cursor);
  size_t hi = std::max(session.anchor, session.cursor);
  if (lo == hi) {
    if (session.text.empty())
      return false;
    lo = 0;
    hi = session.text.size();
  }
  session.text.erase(lo, hi - lo);
  session.cursor = lo;
  session.anchor = lo;
  return true;
}

// Paste clipboard text replacing the selection. Single-line strips
// CR/LF runs (legacy rule); maxLength truncates by code point.
bool pasteInto(
    FabricRuntime::Impl& impl, const SevynTextInputProps& props,
    TextInputSession& session) {
  if (!impl.clipboardRead)
    return false;
  std::string text = impl.clipboardRead();
  if (text.empty()) {
    logLine("SEVYN_TEXTINPUT paste: clipboard empty");
    return false;
  }
  if (!props.multiline) {
    std::string stripped;
    stripped.reserve(text.size());
    for (char c : text)
      if (c != '\r' && c != '\n')
        stripped += c;
    text = std::move(stripped);
    if (text.empty())
      return false;
  }
  size_t lo = std::min(session.anchor, session.cursor);
  size_t hi = std::max(session.anchor, session.cursor);
  size_t kept = utf8CodePointCount(session.text) -
      utf8CodePointCount(session.text.substr(lo, hi - lo));
  if ((int)kept >= props.maxLength)
    return false;
  size_t room = (size_t)props.maxLength - kept;
  if (utf8CodePointCount(text) > room)
    text = text.substr(0, utf8ByteOffsetForCodePoint(text, room));
  session.text.erase(lo, hi - lo);
  session.text.insert(lo, text);
  session.cursor = lo + text.size();
  session.anchor = session.cursor;
  logLine("SEVYN_TEXTINPUT paste len=%zu", text.size());
  return true;
}

bool isWordByte(unsigned char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
      (c >= '0' && c <= '9') || c == '_' || c >= 0x80;
}
size_t wordStartBefore(const std::string& text, size_t pos) {
  while (pos > 0 && !isWordByte((unsigned char)text[pos - 1]))
    pos = utf8PrevCodePoint(text, pos);
  while (pos > 0 && isWordByte((unsigned char)text[pos - 1]))
    pos = utf8PrevCodePoint(text, pos);
  return pos;
}
size_t wordEndAfter(const std::string& text, size_t pos) {
  while (pos < text.size() && !isWordByte((unsigned char)text[pos]))
    pos = utf8NextCodePoint(text, pos);
  while (pos < text.size() && isWordByte((unsigned char)text[pos]))
    pos = utf8NextCodePoint(text, pos);
  return pos;
}

// Fire onChange + represent after a clipboard edit.
void commitTextEdit(
    FabricRuntime::Impl& impl,
    const facebook::react::ShadowNode& node, TextInputSession& session) {
  session.eventCount++;
  fireTextInputEvent(
      node, session, session.text,
      &facebook::react::TextInputEventEmitter::onChange);
  if (impl.delegate)
    impl.delegate->represent();
}
void commitSelection(
    FabricRuntime::Impl& impl,
    const facebook::react::ShadowNode& node, TextInputSession& session) {
  fireTextInputEvent(
      node, session, session.text,
      &facebook::react::TextInputEventEmitter::onSelectionChange);
  if (impl.delegate)
    impl.delegate->represent();
}

// A folly::dynamic number as an int: JS numbers arrive as int64 or
// double depending on the conversion path, and asInt() throws on a
// double — accept both.
int dynamicAsInt(const folly::dynamic& value, int fallback) {
  if (value.isInt())
    return (int)value.asInt();
  if (value.isDouble())
    return (int)value.asDouble();
  return fallback;
}

// A folly::dynamic number as a double (same int64/double split).
double dynamicAsDouble(const folly::dynamic& value, double fallback) {
  if (value.isDouble())
    return value.asDouble();
  if (value.isInt())
    return (double)value.asInt();
  return fallback;
}

bool dynamicAsBool(const folly::dynamic& value, bool fallback) {
  if (value.isBool())
    return value.asBool();
  if (value.isInt())
    return value.asInt() != 0;
  if (value.isDouble())
    return value.asDouble() != 0;
  return fallback;
}

// Sevyn Maps S5: parse a JS marker array ([{id, latitude,
// longitude, title?, color?}], color 0xRRGGBBAA as a number) from
// a folly::dynamic command arg or a JSI array (converted by the
// TurboModule below into the same shape). Malformed entries are
// skipped, never fatal — a bad marker must not take the map down.
std::vector<SevynMapMarker> parseMarkers(const folly::dynamic& value) {
  std::vector<SevynMapMarker> markers;
  if (!value.isArray())
    return markers;
  for (const auto& entry : value) {
    if (!entry.isObject())
      continue;
    SevynMapMarker marker;
    if (entry.count("id") && entry["id"].isString())
      marker.id = entry["id"].asString();
    marker.latitude =
        entry.count("latitude") ? dynamicAsDouble(entry["latitude"], 0) : 0;
    marker.longitude =
        entry.count("longitude") ? dynamicAsDouble(entry["longitude"], 0) : 0;
    if (entry.count("title") && entry["title"].isString())
      marker.title = entry["title"].asString();
    if (entry.count("color"))
      marker.color =
          (uint32_t)dynamicAsDouble(entry["color"], 0);
    markers.push_back(std::move(marker));
  }
  return markers;
}

// Sevyn Maps S6: parse a JS route ([{latitude, longitude}...],
// the wrapper's setRoute shape). Malformed points are skipped.
std::vector<SevynMapRoutePoint> parseRoutePoints(
    const folly::dynamic& value) {
  std::vector<SevynMapRoutePoint> points;
  if (!value.isArray())
    return points;
  for (const auto& entry : value) {
    if (!entry.isObject())
      continue;
    SevynMapRoutePoint point;
    point.latitude =
        entry.count("latitude") ? dynamicAsDouble(entry["latitude"], 0) : 0;
    point.longitude =
        entry.count("longitude") ? dynamicAsDouble(entry["longitude"], 0) : 0;
    points.push_back(point);
  }
  return points;
}

// Sevyn Browser: the host pointer button (evdev BTN_LEFT 272 /
// BTN_RIGHT 273 / BTN_MIDDLE 274 from Wayland, 1 from a headless
// input file) in the daemon's numbering (1 primary, 2 middle, 3
// secondary — tab_wpe.c maps those to WPE_BUTTON_*).
int webButton(uint32_t button) {
  if (button == 273 || button == 3)
    return 3;
  if (button == 274 || button == 2)
    return 2;
  return 1;
}

// Sevyn Browser: evdev keycode -> X keysym for the daemon's
// key-down/key-up packets (keycode itself goes as evdev + 8, the
// XKB hardware code WPE expects). Printable keys reuse the
// TextInput US-layout table (evdevKeyToChar — the keysym for a
// printable ASCII character is the character); the named keys
// are the X keysym constants. 0 = untranslated (the daemon still
// gets the keycode, so the page sees the physical key).
uint32_t keysymForEvdev(uint32_t key, bool shift) {
  char c = 0;
  if (evdevKeyToChar(key, shift, c))
    return (uint32_t)(unsigned char)c;
  switch (key) {
    case 1: return 0xff1b;   // Escape
    case 14: return 0xff08;  // BackSpace
    case 15: return 0xff09;  // Tab
    case 28: return 0xff0d;  // Return
    case 29: return 0xffe3;  // Control_L
    case 42: return 0xffe1;  // Shift_L
    case 54: return 0xffe2;  // Shift_R
    case 56: return 0xffe9;  // Alt_L
    case 57: return 0x0020;  // space (evdevKeyToChar covers it too)
    case 58: return 0xffe5;  // Caps_Lock
    case 97: return 0xffe4;  // Control_R
    case 100: return 0xffea; // Alt_R
    case 102: return 0xff50; // Home
    case 103: return 0xff52; // Up
    case 104: return 0xff55; // Prior (PageUp)
    case 105: return 0xff51; // Left
    case 106: return 0xff53; // Right
    case 107: return 0xff57; // End
    case 108: return 0xff54; // Down
    case 109: return 0xff56; // Next (PageDown)
    case 110: return 0xff63; // Insert
    case 111: return 0xffff; // Delete
    case 125: return 0xffeb; // Super_L
    case 126: return 0xffec; // Super_R
    default: break;
  }
  if (key >= 59 && key <= 68)
    return 0xffbe + (key - 59); // F1..F10
  if (key == 87)
    return 0xffc8; // F11
  if (key == 88)
    return 0xffc9; // F12
  return 0;
}

// Sevyn Browser: blur the focused web view (a pointer down
// elsewhere). The daemon gets the focus packet; the keyboard
// stops routing to the page.
void blurWebFocus(FabricRuntime::Impl& impl) {
  if (impl.webFocusedTag == 0)
    return;
  if (impl.webSessions != nullptr)
    impl.webSessions->setFocused(impl.webFocusedTag, false);
  logLine("FABRIC web blur tag=%d", (int)impl.webFocusedTag);
  impl.webFocusedTag = 0;
}

// Sevyn Maps S3/S5/S6: the MapView commands. setCamera args are
// [latitude, longitude, zoom, bearing, pitch]; setMarkers args
// are [markers]; setRoute args are [points, color, width] (the JS
// wrapper's Commands). The session moves
// the native camera / replaces the pins, re-renders
// synchronously, and fires onRegionChange for a camera move; the
// mount re-presents so the MapFrame op and pixels follow without
// waiting for a JS commit.
void handleMapCommand(
    FabricRuntime::Impl& impl,
    facebook::react::Tag tag,
    const std::string& command,
    const folly::dynamic& args) {
  if (!args.isArray() || args.empty())
    return;
  auto node = findNodeByTag(currentRoot(impl.scheduler->getUIManager().get()), tag);
  if (node == nullptr || !isMapViewComponentName(node->getComponentName()))
    return; // not a MapView (or gone) — nothing to command
  auto emitter =
      std::dynamic_pointer_cast<const SevynMapEventEmitter>(node->getEventEmitter());
  if (impl.mapSessions == nullptr)
    return;
  bool handled = false;
  if (command == "setCamera" && args.size() >= 5) {
    SevynMapCamera camera;
    camera.latitude = dynamicAsDouble(args[0], camera.latitude);
    camera.longitude = dynamicAsDouble(args[1], camera.longitude);
    camera.zoom = dynamicAsDouble(args[2], camera.zoom);
    camera.bearing = dynamicAsDouble(args[3], camera.bearing);
    camera.pitch = dynamicAsDouble(args[4], camera.pitch);
    handled = impl.mapSessions->setCamera(tag, camera, emitter);
  } else if (command == "setMarkers") {
    handled =
        impl.mapSessions->setMarkers(tag, parseMarkers(args[0]), emitter);
  } else if (command == "setRoute") {
    const uint32_t color =
        args.size() >= 2 ? (uint32_t)dynamicAsDouble(args[1], 0) : 0;
    const float width =
        args.size() >= 3 ? (float)dynamicAsDouble(args[2], 6) : 6.0f;
    handled = impl.mapSessions->setRoute(
        tag, parseRoutePoints(args[0]), color, width, emitter);
  }
  if (handled && impl.delegate)
    impl.delegate->represent();
}

void handleTextInputKey(
    FabricRuntime::Impl& impl,
    uint32_t key,
    bool pressed,
    bool shift,
    bool ctrl,
    bool alt,
    bool meta) {
  if (!pressed)
    return; // key-up carries no text
  auto sessions = impl.textInputSessions;
  auto focused = sessions->focusedTag();
  if (!focused)
    return;
  auto node = findNodeByTag(currentRoot(impl.scheduler->getUIManager().get()), *focused);
  const SevynTextInputProps* props = node ? textInputPropsOf(*node) : nullptr;
  if (props == nullptr) {
    // The focused node is gone (unmounted without a blur) — drop the
    // focus rather than typing into a stale tag.
    sessions->clearFocus();
    return;
  }
  auto* session = sessions->sessionFor(*focused);
  if (session == nullptr)
    return;
  const bool canEdit = props->editable && !props->readOnly;
  // Clipboard chords (Ctrl or Cmd): A select-all, C copy, X cut,
  // V paste; Ctrl+Insert copy, Shift+Insert paste. Copy/select-all
  // work read-only; cut/paste need an editable field. This was the
  // reported break: every Ctrl chord fell into the gap return below.
  if ((ctrl || meta) && !alt) {
    if (key == 30) { // A
      session->anchor = 0;
      session->cursor = session->text.size();
      commitSelection(impl, *node, *session);
      return;
    }
    if (key == 46 || key == 110) { // C / Insert
      copySelection(impl, *session);
      return;
    }
    if (key == 45) { // X
      if (canEdit && copySelection(impl, *session) &&
          deleteSelectionOrAll(*session))
        commitTextEdit(impl, *node, *session);
      return;
    }
    if (key == 47) { // V
      if (canEdit && pasteInto(impl, *props, *session))
        commitTextEdit(impl, *node, *session);
      return;
    }
    if (key != 105 && key != 106 && key != 102 && key != 107)
      return; // other Ctrl/Cmd chords: never typed
    // Ctrl+arrows/Home/End fall through to caret movement below.
  }
  if (shift && key == 110) { // Shift+Insert paste
    if (canEdit && pasteInto(impl, *props, *session))
      commitTextEdit(impl, *node, *session);
    return;
  }
  if (shift && key == 111) { // Shift+Delete cut
    if (canEdit && copySelection(impl, *session) &&
        deleteSelectionOrAll(*session))
      commitTextEdit(impl, *node, *session);
    return;
  }
  // evdev codes (linux/input-event-codes.h): Enter 28, Backspace 14,
  // Delete 111, Left 105, Right 106, Home 102, End 107. Tab (15) is
  // not a text key and falls through to the no-op below (focus
  // traversal is a gap — see sevyn-text-input.h).
  if (key == 28) {
    // Enter: the submit behavior comes from the props (the same
    // getNonDefaultSubmitBehavior the JS submitBehavior prop
    // feeds): blurAndSubmit blurs after the event, submit keeps
    // the focus, newline (the multiline default) inserts a line
    // break at the caret replacing the selection (Notes scroll
    // fix — it used to submit, so a note could not gain lines).
    if (props->getNonDefaultSubmitBehavior() ==
        facebook::react::SubmitBehavior::Newline) {
      if (!canEdit)
        return;
      size_t lo = std::min(session->anchor, session->cursor);
      size_t hi = std::max(session->anchor, session->cursor);
      session->text.erase(lo, hi - lo);
      if ((int)utf8CodePointCount(session->text) >= props->maxLength) {
        session->cursor = lo;
        session->anchor = lo;
        commitTextEdit(impl, *node, *session);
        return;
      }
      session->text.insert(lo, 1, '\n');
      session->cursor = lo + 1;
      session->anchor = session->cursor;
      fireKeyPress(*node, "\n", session->eventCount + 1);
      commitTextEdit(impl, *node, *session);
      return;
    }
    fireTextInputEvent(
        *node, *session, session->text,
        &facebook::react::TextInputEventEmitter::onSubmitEditing);
    logLine("SEVYN_TEXTINPUT submit tag=%d len=%zu", (int)*focused, session->text.size());
    if (props->getNonDefaultSubmitBehavior() ==
        facebook::react::SubmitBehavior::BlurAndSubmit) {
      blurTextInput(impl, *focused);
    } else if (impl.delegate) {
      impl.delegate->represent();
    }
    return;
  }
  if (alt)
    return; // Alt chords are never typed
  bool modified = false;
  bool caretMoved = false;
  if (key == 14 && canEdit) { // Backspace
    size_t lo = std::min(session->anchor, session->cursor);
    size_t hi = std::max(session->anchor, session->cursor);
    if (lo != hi) {
      session->text.erase(lo, hi - lo);
      session->cursor = lo;
      session->anchor = lo;
    } else if (session->cursor > 0) {
      size_t prev = utf8PrevCodePoint(session->text, session->cursor);
      session->text.erase(prev, session->cursor - prev);
      session->cursor = prev;
      session->anchor = prev;
    } else {
      return; // nothing to delete
    }
    session->eventCount++;
    fireKeyPress(*node, "", session->eventCount);
    fireTextInputEvent(
        *node, *session, session->text,
        &facebook::react::TextInputEventEmitter::onChange);
    modified = true;
  } else if (key == 111 && canEdit) { // Delete (forward)
    size_t lo = std::min(session->anchor, session->cursor);
    size_t hi = std::max(session->anchor, session->cursor);
    if (lo != hi) {
      session->text.erase(lo, hi - lo);
      session->cursor = lo;
      session->anchor = lo;
    } else if (session->cursor < session->text.size()) {
      size_t next = utf8NextCodePoint(session->text, session->cursor);
      session->text.erase(session->cursor, next - session->cursor);
    } else {
      return; // nothing to delete
    }
    session->eventCount++;
    // No onKeyPress: the JS key-name mapping has no forward-delete
    // ("" maps to "Backspace"), so a Delete that reported Backspace
    // would lie.
    fireTextInputEvent(
        *node, *session, session->text,
        &facebook::react::TextInputEventEmitter::onChange);
    modified = true;
  } else if (key == 105 || key == 106 || key == 102 || key == 107 ||
             key == 103 || key == 108 || key == 104 || key == 109) {
    // Caret movement: Shift extends the selection from the anchor,
    // Ctrl jumps by word (Home/End: value start/end), plain arrows
    // collapse a selection to its edge before moving. Multiline
    // Up/Down (103/108) and PageUp/PageDown (104/109) move by
    // visual wrapped lines via the mount's last paint (Notes
    // scroll fix — they were unhandled, so the caret could not
    // leave the first screenful by keyboard); multiline Home/End
    // are line start/end, Ctrl+Home/End the document's. The
    // mount's caret-follow scrolls the field to the new caret.
    size_t target = session->cursor;
    if (key == 103 || key == 108 || key == 104 || key == 109) {
      if (!props->multiline || !impl.delegate)
        return;
      int delta = key == 103 ? -1 : key == 108 ? 1 : key == 104 ? -10 : 10;
      size_t cursorCp =
          utf8CodePointIndexForByteOffset(session->text, session->cursor);
      auto moved = impl.delegate->textInputLineMove(*focused, cursorCp, delta);
      if (!moved)
        return;
      target = utf8ByteOffsetForCodePoint(session->text, *moved);
    } else if (key == 102 && props->multiline && !ctrl && !meta) {
      target = session->text.rfind('\n', session->cursor == 0
                                            ? std::string::npos
                                            : session->cursor - 1);
      target = target == std::string::npos ? 0 : target + 1;
    } else if (key == 107 && props->multiline && !ctrl && !meta) {
      target = session->text.find('\n', session->cursor);
      if (target == std::string::npos)
        target = session->text.size();
    } else if (key == 102)
      target = 0;
    else if (key == 107)
      target = session->text.size();
    else if (key == 105) {
      if (!shift && session->anchor != session->cursor)
        target = std::min(session->anchor, session->cursor);
      else if (ctrl || meta)
        target = wordStartBefore(session->text, session->cursor);
      else if (session->cursor > 0)
        target = utf8PrevCodePoint(session->text, session->cursor);
    } else {
      if (!shift && session->anchor != session->cursor)
        target = std::max(session->anchor, session->cursor);
      else if (ctrl || meta)
        target = wordEndAfter(session->text, session->cursor);
      else if (session->cursor < session->text.size())
        target = utf8NextCodePoint(session->text, session->cursor);
    }
    if (target != session->cursor || (!shift && session->anchor != target)) {
      session->cursor = target;
      if (!shift)
        session->anchor = target;
      caretMoved = true;
    }
  } else if (canEdit && !ctrl && !meta) {
    char c = 0;
    if (!evdevKeyToChar(key, shift, c))
      return; // not a text key (Tab, Esc, F-keys, ...)
    // Replace the selection first, then insert at the caret.
    if (session->anchor != session->cursor) {
      size_t lo = std::min(session->anchor, session->cursor);
      size_t hi = std::max(session->anchor, session->cursor);
      session->text.erase(lo, hi - lo);
      session->cursor = lo;
      session->anchor = lo;
    }
    // maxLength counts UTF-16 units in JS and UTF-8 code points
    // here — identical for BMP text, one apart per astral character
    // (documented in sevyn-text-input.h).
    if ((int)utf8CodePointCount(session->text) >= props->maxLength)
      return;
    session->text.insert(session->cursor, 1, c);
    session->cursor += 1;
    session->anchor = session->cursor;
    session->eventCount++;
    fireKeyPress(*node, std::string(1, c), session->eventCount);
    fireTextInputEvent(
        *node, *session, session->text,
        &facebook::react::TextInputEventEmitter::onChange);
    modified = true;
  }
  if (modified) {
    logLine(
        "SEVYN_TEXTINPUT change tag=%d len=%zu eventCount=%d", (int)*focused,
        session->text.size(), session->eventCount);
    if (impl.delegate)
      impl.delegate->represent();
  } else if (caretMoved) {
    fireTextInputEvent(
        *node, *session, session->text,
        &facebook::react::TextInputEventEmitter::onSelectionChange);
    if (impl.delegate)
      impl.delegate->represent();
  }
}

// Real host scroll anchoring (2026-12-21): the vendored ScrollView
// commands. scrollTo args are [x, y, animated], scrollToEnd args
// are [animated] (Libraries/Components/ScrollView/ScrollView.js
// Commands). These used to fall through to the TextInput handler,
// which ignored them — every JS scrollTo/scrollToEnd (Tokrah chat
// pin included) was a silent no-op on Fabric.
void handleScrollCommand(
    FabricRuntime::Impl& impl,
    facebook::react::Tag tag,
    const std::string& command,
    const folly::dynamic& args) {
  if (!impl.delegate)
    return;
  if (command == "scrollTo") {
    if (!args.isArray() || args.size() < 2)
      return;
    impl.delegate->scrollToTag(
        tag, (float)dynamicAsDouble(args[0], 0),
        (float)dynamicAsDouble(args[1], 0),
        args.size() >= 3 ? dynamicAsBool(args[2], true) : true);
  } else if (command == "scrollToEnd") {
    impl.delegate->scrollToEndTag(
        tag,
        args.isArray() && !args.empty() ? dynamicAsBool(args[0], true) : true);
  }
  // flashScrollIndicators: no indicator UI yet — honest no-op.
}

void handleTextInputCommand(
    FabricRuntime::Impl& impl,
    facebook::react::Tag tag,
    const std::string& command,
    const folly::dynamic& args) {
  auto node = findNodeByTag(currentRoot(impl.scheduler->getUIManager().get()), tag);
  const SevynTextInputProps* props = node ? textInputPropsOf(*node) : nullptr;
  if (props == nullptr)
    return; // not a TextInput (or gone) — nothing to command
  if (command == "focus") {
    focusTextInput(impl, tag);
    return;
  }
  if (command == "blur") {
    blurTextInput(impl, tag);
    return;
  }
  if (command == "setTextAndSelection") {
    // args: [mostRecentEventCount, value (?string), start, end].
    // start/end are UTF-16 indices; -1 means "keep the selection"
    // (the JS only sends it when the value is null — see
    // useTextInputStateSynchronization).
    if (!args.isArray() || args.size() < 4)
      return;
    int eventCount = dynamicAsInt(args[0], -1);
    if (eventCount < 0)
      return;
    auto sessions = impl.textInputSessions;
    auto* session = sessions->sessionFor(tag);
    if (session == nullptr) {
      // No session yet (never focused): seed one from the props so
      // the command's value has somewhere to land.
      session = &sessions->ensureSession(tag, props->text, props->mostRecentEventCount);
    }
    // The Android guard: a command older than the last native event
    // is stale — ignore it.
    if (eventCount < session->eventCount)
      return;
    if (!args[1].isNull() && args[1].isString()) {
      session->text = args[1].asString();
      session->eventCount = eventCount;
    }
    int start = dynamicAsInt(args[2], -1);
    int end = dynamicAsInt(args[3], -1);
    if (start >= 0 && end >= 0) {
      session->cursor =
          utf8ByteOffsetForUtf16Index(session->text, (size_t)end);
      session->anchor =
          utf8ByteOffsetForUtf16Index(session->text, (size_t)start);
    } else {
      // No selection given: caret to the end (the iOS behaviour when
      // the text is replaced).
      session->cursor = session->text.size();
      session->anchor = session->text.size();
    }
    logLine(
        "SEVYN_TEXTINPUT setTextAndSelection tag=%d len=%zu eventCount=%d",
        (int)tag, session->text.size(), session->eventCount);
    if (impl.delegate)
      impl.delegate->represent();
    return;
  }
  // Unknown command (a future one): ignore, never throw.
}

} // namespace

FabricRuntime::FabricRuntime(
    facebook::jsi::Runtime& runtime, int width, int height, const std::string& moduleName)
    : impl_(std::make_unique<Impl>()) {
  using namespace facebook::react;
  // W5: install the feature-flag override FIRST, before anything
  // else in this constructor. The RuntimeScheduler (step 2) reads
  // enableBridgelessArchitecture() in its constructor, and the
  // feature-flags accessor throws from override() if ANY flag was
  // read before it ("Feature flags were accessed before being
  // overridden"). Installing here — before the ContextContainer,
  // ImageManager, and RuntimeScheduler are built — keeps the
  // override ahead of the first flag read. The override is
  // process-global and the host runs one runtime per process.
  facebook::react::ReactNativeFeatureFlags::override(
      std::make_unique<SevynFeatureFlagsProvider>());
  impl_->width = width;
  impl_->height = height;
  setModalSurfaceSize((float)width, (float)height);
  impl_->moduleName = moduleName;

  // 1. ContextContainer + TextLayoutManager.
  impl_->contextContainer = std::make_shared<const ContextContainer>();
  impl_->textLayoutManager = std::make_shared<SevynTextLayoutManager>(impl_->contextContainer);
  impl_->contextContainer->insert(
      "TextLayoutManager",
      std::shared_ptr<const TextLayoutManager>(impl_->textLayoutManager));

  // 1b. ImageManager (B1d): the platform image loader for RN 0.88.
  // Registered under ImageManagerKey so ImageComponentDescriptor::
  // adopt wires it into every ImageShadowNode. The stored type must
  // be shared_ptr<ImageManager> exactly: getManagerByName looks the
  // key up as shared_ptr<ImageManager>, and a const-qualified stored
  // type would be a different (wrong) type.
  impl_->imageManager = std::make_shared<SevynImageManager>(impl_->contextContainer);
  impl_->contextContainer->insert(
      facebook::react::ImageManagerKey,
      std::shared_ptr<facebook::react::ImageManager>(impl_->imageManager));

  // 1c. TextInput sessions (W6): created before the delegate, which
  // hands them to the mount (render + prop sync) and routes JS
  // TextInput commands back to the runtime through the handler set
  // below.
  impl_->textInputSessions = std::make_shared<SevynTextInputSessions>();
  // 1d. Map sessions (Sevyn Maps S3): same shape as 1c.
  impl_->mapSessions = std::make_shared<SevynMapSessions>();
  // 1e. Web sessions (Sevyn Browser): same shape as 1d.
  impl_->webSessions = std::make_shared<SevynWebSessions>();

  // 2. RuntimeExecutor + RuntimeScheduler + its JS binding. The
  // executor is DEFERRED: it posts the event-loop callback to a
  // queue the host drains on its tick, instead of invoking it
  // immediately. Immediate-invoke lets the scheduled task run
  // synchronously inside the scheduling call, which corrupts the
  // reconciler's callback tracking — the async branch's tail
  // re-sets callbackNode / callbackPriority after the commit
  // cleared them, so every later async setState (timer,
  // WebSocket drain, scheduler callback) hits the early return
  // in scheduleTaskForRootDuringMicrotask and never renders.
  // Deferring restores the order the reconciler expects:
  // schedule returns, the tail runs, then the task runs on
  // the host tick. (The one exception is a synchronous beat:
  // SevynEventBeat raises executorSyncDepth while inducing
  // one, so the capture block executeNowOnTheSameThread
  // waits on runs inline instead of deadlocking the tick.)
  RuntimeExecutor runtimeExecutor =
      [impl = impl_.get(), &runtime](std::function<void(facebook::jsi::Runtime&)>&& callback) {
        if (*impl->executorSyncDepth > 0) {
          callback(runtime);
          return;
        }
        impl->deferredExecutorQueue.push(std::move(callback));
      };
  impl_->runtimeScheduler = std::make_shared<RuntimeScheduler>(runtimeExecutor);
  impl_->contextContainer->insert(
      RuntimeSchedulerKey, std::weak_ptr<RuntimeScheduler>(impl_->runtimeScheduler));
  impl_->runtimeSchedulerBinding =
      RuntimeSchedulerBinding::createAndInstallIfNeeded(runtime, impl_->runtimeScheduler);

  // 3. SchedulerToolbox + Scheduler + UIManagerBinding.
  // (The W5 feature-flag override was installed at the top of this
  // constructor, before the RuntimeScheduler — the Scheduler reads
  // useSharedAnimatedBackend() in its constructor and builds the
  // AnimationBackend (driven by the B1e frame clock) only when it is
  // true.)
  // B1e: the present-driven frame clock (SevynFrameClock). The
  // Scheduler only USES it when useSharedAnimatedBackend() is true
  // (false by default in RN 0.88.1) — until W5 flips that flag and
  // wires the backend, the clock ticks into a null backend and
  // changes nothing.
  impl_->frameClock = std::make_shared<SevynFrameClock>();
  SchedulerToolbox toolbox;
  toolbox.contextContainer = impl_->contextContainer;
  toolbox.componentRegistryFactory = &makeRegistry;
  toolbox.runtimeExecutor = runtimeExecutor;
  toolbox.animationChoreographer = impl_->frameClock;
  toolbox.eventBeatFactory = [impl = impl_.get()](std::shared_ptr<EventBeat::OwnerBox> ownerBox) {
    auto beat = std::make_unique<SevynEventBeat>(
        std::move(ownerBox), *impl->runtimeScheduler, impl->executorSyncDepth);
    impl->eventBeat = beat.get();
    return beat;
  };
  // commitHooks: empty. (The animationChoreographer is set above —
  // B1e's frame clock; the Scheduler only uses it when
  // useSharedAnimatedBackend() is true.)
  impl_->delegate = std::make_unique<SevynSchedulerDelegate>(
      impl_->textLayoutManager, impl_->textInputSessions, impl_->mapSessions,
      impl_->webSessions);
  impl_->scheduler = std::make_unique<Scheduler>(toolbox, nullptr, impl_->delegate.get());
  // W6: JS TextInput commands (focus / blur / setTextAndSelection)
  // arrive at the delegate, which forwards them here. The lambda
  // captures the raw Impl pointer (the eventBeatFactory precedent):
  // the host destroys the FabricRuntime before the Hermes runtime
  // and never evaluates JS afterwards, so no command can arrive
  // with a dead Impl. The try/catch keeps a malformed command from
  // escaping into the Scheduler (whose dispatch path is noexcept).
  impl_->delegate->setCommandHandler(
      [impl = impl_.get()](
          facebook::react::Tag tag, const std::string& command,
          const folly::dynamic& args) {
        try {
          // Sevyn Maps S3/S5: setCamera/setMarkers are the
          // MapView's commands; everything else is TextInput's.
          // Routed by command name (the handlers themselves verify
          // the node's component).
          if (command == "setCamera" || command == "setMarkers" ||
              command == "setRoute")
            handleMapCommand(*impl, tag, command, args);
          else if (
              command == "scrollTo" || command == "scrollToEnd" ||
              command == "flashScrollIndicators")
            handleScrollCommand(*impl, tag, command, args);
          else if (
              command == "setValue" || command == "setNativeValue" ||
              command == "setNativeRefreshing") {
            // Core controls: JS's controlled-value correction
            // (Switch setValue after a rejected onChange,
            // RefreshControl setNativeRefreshing). Args[0] is the
            // boolean; anything else is dropped, never guessed.
            bool flag = args.isArray() && args.size() >= 1 &&
                dynamicAsBool(args[0], false);
            if (impl->delegate) {
              if (command == "setNativeRefreshing")
                impl->delegate->setNativeRefreshing(tag, flag);
              else
                impl->delegate->setSwitchNativeValue(tag, flag);
            }
          }
          else if (
              command == "openDrawer" || command == "closeDrawer") {
            if (impl->delegate)
              impl->delegate->setDrawerOpen(tag, command == "openDrawer");
          } else if (
              command == "highlightElements" ||
              command == "highlightTraceUpdates" ||
              command == "clearElementsHighlights") {
            // DebuggingOverlay commands (Track F).
            if (impl->delegate) {
              if (command == "clearElementsHighlights") {
                impl->delegate->clearOverlayHighlights(tag);
              } else {
                std::vector<SevynMount::OverlayRect> rects;
                auto num = [](const folly::dynamic& v, const char* key) {
                  auto it = v.find(key);
                  return it != v.items().end() && it->second.isNumber()
                      ? (float)it->second.asDouble()
                      : 0.0f;
                };
                if (args.isArray() && args.size() >= 1 &&
                    args[0].isArray()) {
                  for (const auto& item : args[0]) {
                    if (!item.isObject())
                      continue;
                    SevynMount::OverlayRect rect;
                    if (command == "highlightTraceUpdates") {
                      auto rectIt = item.find("rectangle");
                      if (rectIt == item.items().end() ||
                          !rectIt->second.isObject())
                        continue;
                      rect.x = num(rectIt->second, "x");
                      rect.y = num(rectIt->second, "y");
                      rect.w = num(rectIt->second, "width");
                      rect.h = num(rectIt->second, "height");
                      auto colorIt = item.find("color");
                      if (colorIt != item.items().end() &&
                          colorIt->second.isNumber()) {
                        uint32_t argb =
                            (uint32_t)(int64_t)colorIt->second.asDouble();
                        rect.color = ((argb >> 16 & 0xff) << 24) |
                            ((argb >> 8 & 0xff) << 16) |
                            ((argb & 0xff) << 8) | (argb >> 24 & 0xff);
                      }
                    } else {
                      rect.x = num(item, "x");
                      rect.y = num(item, "y");
                      rect.w = num(item, "width");
                      rect.h = num(item, "height");
                    }
                    rects.push_back(rect);
                  }
                }
                impl->delegate->setOverlayHighlights(
                    tag, std::move(rects));
              }
            }
          } else
            handleTextInputCommand(*impl, tag, command, args);
        } catch (const std::exception& e) {
          logLine("SEVYN_FABRIC command failed: %s", e.what());
        } catch (...) {
          logLine("SEVYN_FABRIC command failed: unknown error");
        }
      });
  UIManagerBinding::createAndInstallIfNeeded(runtime, impl_->scheduler->getUIManager());

  // 3.5. Callable-module registry (ReactInstance parity). Meta's
  // bridgeless runtime installs global.RN$registerCallableModule; the
  // vendored registerCallableModule.js calls it whenever
  // global.RN$Bridgeless is true (env.js sets it), and the bundle's
  // first registration is AppRegistry itself — without this global the
  // bundle throws "undefined is not a function" at load, before any
  // Fabric marker can print. The factories are stored in the Impl;
  // the host function validates its arguments exactly as Meta's does,
  // so a malformed call throws a catchable jsi::JSError (which the
  // host's bundle-eval catch logs as "HOST bundle failed") instead of
  // crashing. Capture follows the eventBeatFactory precedent below
  // (raw Impl pointer): the host destroys the FabricRuntime before
  // the Hermes runtime and never evaluates JS afterwards, so the
  // function is never called with a dead Impl.
  runtime.global().setProperty(
      runtime,
      "RN$registerCallableModule",
      facebook::jsi::Function::createFromHostFunction(
          runtime,
          facebook::jsi::PropNameID::forAscii(runtime, "registerCallableModule"),
          2,
          [impl = impl_.get()](
              facebook::jsi::Runtime& rt, const facebook::jsi::Value& /*unused*/,
              const facebook::jsi::Value* args, size_t count) {
            if (count != 2) {
              throw facebook::jsi::JSError(
                  rt, "registerCallableModule requires exactly 2 arguments");
            }
            if (!args[0].isString()) {
              throw facebook::jsi::JSError(
                  rt,
                  "The first argument to registerCallableModule must be a "
                  "string (the name of the JS module).");
            }
            if (!args[1].isObject() ||
                !args[1].getObject(rt).isFunction(rt)) {
              throw facebook::jsi::JSError(
                  rt,
                  "The second argument to registerCallableModule must be "
                  "a function that returns the JS module.");
            }
            auto name = args[0].asString(rt).utf8(rt);
            impl->callableModules.emplace(
                std::move(name),
                args[1].getObject(rt).getFunction(rt));
            return facebook::jsi::Value::undefined();
          }));

  // 4. The single root surface (SurfaceId 1), constrained to the
  // surface size, LTR, then registered + started.
  impl_->surfaceHandler = std::make_unique<SurfaceHandler>(moduleName, 1);
  LayoutConstraints constraints;
  // The root IS the surface: pin its minimum to the surface size so
  // Yoga measures it EXACTLY, not AT_MOST. With a zero minimum the
  // root shrank to its content width (252px on an 800px surface —
  // the card 220px + the root's 32px padding), so the flex:1
  // Pressable stretched to only 220px and the m9 windowed check
  // (button width > 300) failed even though the text rendered.
  constraints.minimumSize = Size{.width = (Float)width, .height = (Float)height};
  constraints.maximumSize = Size{.width = (Float)width, .height = (Float)height};
  constraints.layoutDirection = impl_->layoutRtl
      ? LayoutDirection::RightToLeft
      : LayoutDirection::LeftToRight;
  LayoutContext layoutContext;
  layoutContext.pointScaleFactor = 1.0;
  impl_->surfaceHandler->constraintLayout(constraints, layoutContext);
  impl_->scheduler->registerSurface(*impl_->surfaceHandler);
  impl_->surfaceRegistered = true;

  // NOTE: the surface is registered + constrained here but NOT
  // started. start() invokes the bundle's runApplication (via
  // UIManager::startSurface -> AppRegistryBinding::startSurface),
  // which reads the RN$AppRegistry global that only the bundle
  // installs — so the surface starts in startSurface(), after the
  // host evaluates the bundle.
}

FabricRuntime::~FabricRuntime() {
  if (!impl_)
    return;
  // The SurfaceHandler's destructor asserts Unregistered, so stop +
  // unregister before the members are destroyed (the bools guard a
  // constructor that threw partway — a surface that never started is
  // never stopped, one that never registered is never unregistered).
  if (impl_->surfaceStarted && impl_->surfaceHandler) {
    impl_->surfaceHandler->stop();
    impl_->surfaceStarted = false;
  }
  if (impl_->surfaceRegistered && impl_->scheduler && impl_->surfaceHandler) {
    impl_->scheduler->unregisterSurface(*impl_->surfaceHandler);
    impl_->surfaceRegistered = false;
  }
}

void FabricRuntime::induceBeat() {
  // Close idle scroll bursts first so endDrag/momentumEnd queue
  // into this same beat (pagination/snap handlers).
  if (impl_ && impl_->delegate) {
    impl_->delegate->tickScrollEvents();
    impl_->delegate->tickModals();
    impl_->delegate->tickControls();
  }
  if (impl_ && impl_->eventBeat != nullptr)
    impl_->eventBeat->induceBeat();
}

void FabricRuntime::setSafeAreaInsets(
    float top, float right, float bottom, float left) {
  if (impl_ && impl_->delegate)
    impl_->delegate->setSafeAreaInsets(top, right, bottom, left);
}

void FabricRuntime::drainExecutorQueue(facebook::jsi::Runtime& runtime) {
  // Bound the drain so a task that keeps scheduling work can't starve
  // the host tick; the remainder runs on the next tick.
  for (int i = 0; i < 100 && impl_ && !impl_->deferredExecutorQueue.empty(); ++i) {
    auto callback = std::move(impl_->deferredExecutorQueue.front());
    impl_->deferredExecutorQueue.pop();
    callback(runtime);
  }
}

void FabricRuntime::onFramePresented(double timestampMs) {
  if (impl_ && impl_->frameClock)
    impl_->frameClock->onFramePresented(
        facebook::react::AnimationTimestamp{timestampMs});
}

void FabricRuntime::drainAnimationFrames() {
  if (!impl_)
    return;
  // Finally-flush: if draining the frame clock throws (a JS
  // animation callback), the batched animated present must still
  // land — otherwise animatedPresentPending_ starves forever
  // behind a repeating throw and the window stays black/stale
  // even though commits happened (the #856 present flaw).
  try {
    if (impl_->frameClock)
      impl_->frameClock->drainPendingFrames();
  } catch (...) {
    if (impl_->delegate)
      impl_->delegate->flushAnimatedPresent();
    throw;
  }
  // One batched present for every sync update the frame produced
  // (plus any pushAnimationMutations since the last tick).
  if (impl_->delegate)
    impl_->delegate->flushAnimatedPresent();
}

int FabricRuntime::animationFrameTimeoutMs() const {
  if (impl_ && impl_->frameClock)
    return impl_->frameClock->frameTimeoutMs();
  return -1;
}

void FabricRuntime::loadBundledFonts(const std::string& bundleDir) {
  if (impl_ && impl_->textLayoutManager)
    impl_->textLayoutManager->loadBundledFonts(bundleDir);
}

bool FabricRuntime::loadFontAs(const std::string& path,
                               const std::string& family) {
  return impl_ && impl_->textLayoutManager &&
         impl_->textLayoutManager->loadFontAs(path, family);
}

bool FabricRuntime::hasFont(const std::string& family) {
  return impl_ && impl_->textLayoutManager &&
         impl_->textLayoutManager->hasFont(family);
}

facebook::jsi::Value FabricRuntime::getTurboModule(
    facebook::jsi::Runtime& runtime, const std::string& name) {
  using namespace facebook::react;
  if (!impl_)
    return facebook::jsi::Value::undefined();
  if (name == "NativeAnimatedModule") {
    // Meta's real AnimatedModule, created lazily on first use (the
    // JS Animated implementation asks for it only when an animation
    // runs with useNativeDriver). installJSIBindings creates the
    // nodes manager through the provider — the shared-backend path,
    // because the Scheduler already set the AnimationBackend on the
    // UIManager (the flag flip in the constructor). One module per
    // runtime: a second manager would split the animation state.
    if (!impl_->animatedModule) {
      auto jsInvoker = std::make_shared<SevynCallInvoker>(impl_->runtimeScheduler);
      impl_->animatedModule = std::make_shared<AnimatedModule>(
          jsInvoker,
          std::make_shared<NativeAnimatedNodesManagerProvider>());
      TurboModuleWithJSIBindings::installJSIBindings(impl_->animatedModule, runtime);
      logLine("SEVYN_FABRIC AnimatedModule created (shared backend)");
    }
    return facebook::jsi::Object::createFromHostObject(runtime, impl_->animatedModule);
  }
  if (name == "NativeDOMCxx") {
    // Fix 2: Meta's real NativeDOM TurboModule. The new event
    // pipeline (enableNativeEventTargetEventDispatching, on by
    // default) negotiates the touch responder by walking the tap
    // target's ancestors through NativeDOM.getParentNode — a native
    // call into the UIManagerBinding. Without a host module the stub
    // registry answered it with a no-op Proxy, so getParentNode
    // returned undefined, the ancestor path was [target] only, and a
    // Pressable was never consulted when the tap landed on a child
    // View or text — its onPress never fired (the Tokrah tab bar,
    // the Go Live button, the password eye toggle). Created lazily
    // on first use, like the AnimatedModule; installJSIBindings
    // installs the generated spec's methods. One module per runtime.
    if (!impl_->nativeDOM) {
      auto jsInvoker = std::make_shared<SevynCallInvoker>(impl_->runtimeScheduler);
      impl_->nativeDOM = std::make_shared<NativeDOM>(jsInvoker);
      TurboModuleWithJSIBindings::installJSIBindings(impl_->nativeDOM, runtime);
      logLine("SEVYN_FABRIC NativeDOM created");
    }
    return facebook::jsi::Object::createFromHostObject(runtime, impl_->nativeDOM);
  }
  if (name == "NativeIdleCallbacksCxx" ||
      name == "NativeMicrotasksCxx") {
    // Black-window A/B (GF65 2026-12-28): #860 moved queueMicrotask
    // from the JS fallback to Meta's Hermes job queue and
    // requestIdleCallback to the RuntimeScheduler idle queue; that
    // channel is the top suspect for alive-but-black Fabric apps.
    // SEVYN_FABRIC_JS_MICROTASKS=1 withholds both host modules so
    // the JS registry answers with its real rn-core fallbacks —
    // one env var on device settles (a) vs (b) without a rebuild
    // or a blind revert of the real modules.
    const char* jsMicro = std::getenv("SEVYN_FABRIC_JS_MICROTASKS");
    if (jsMicro && jsMicro[0] == '1') {
      logLine("SEVYN_FABRIC %s withheld (SEVYN_FABRIC_JS_MICROTASKS=1, "
              "JS fallback answers)", name.c_str());
      return facebook::jsi::Value::undefined();
    }
  }
  if (name == "NativeIdleCallbacksCxx") {
    // Meta's real NativeIdleCallbacks: requestIdleCallback
    // schedules on the RuntimeScheduler idle queue with the
    // vendored 50ms per-callback deadline and didTimeout from the
    // caller's timeout; cancelIdleCallback cancels the task.
    // Created lazily on first use, one per runtime.
    if (!impl_->nativeIdleCallbacks) {
      auto jsInvoker = std::make_shared<SevynCallInvoker>(impl_->runtimeScheduler);
      impl_->nativeIdleCallbacks =
          std::make_shared<NativeIdleCallbacks>(jsInvoker);
      TurboModuleWithJSIBindings::installJSIBindings(
          impl_->nativeIdleCallbacks, runtime);
      logLine("SEVYN_FABRIC NativeIdleCallbacks created");
    }
    return facebook::jsi::Object::createFromHostObject(
        runtime, impl_->nativeIdleCallbacks);
  }
  if (name == "NativeMicrotasksCxx") {
    // Meta's real NativeMicrotasks: queueMicrotask enqueues on the
    // Hermes job queue (runtime.queueMicrotask); the Modern
    // RuntimeScheduler drains microtasks after each task, so React
    // batching (RN$enableMicrotasksInReact) runs before timers —
    // not demoted to the JS fallback's macrotask. Created lazily
    // on first use, one per runtime.
    if (!impl_->nativeMicrotasks) {
      auto jsInvoker = std::make_shared<SevynCallInvoker>(impl_->runtimeScheduler);
      impl_->nativeMicrotasks = std::make_shared<NativeMicrotasks>(jsInvoker);
      TurboModuleWithJSIBindings::installJSIBindings(
          impl_->nativeMicrotasks, runtime);
      logLine("SEVYN_FABRIC NativeMicrotasks created");
    }
    return facebook::jsi::Object::createFromHostObject(
        runtime, impl_->nativeMicrotasks);
  }
  if (name == "NativeReactNativeFeatureFlagsCxx") {
    // A plain JSI object, not the generated spec class: every flag
    // with a C++ getter (87 of the 88 spec getters;
    // commonTestFlagWithoutNativeImplementation has no native
    // implementation by design and answers its JS default in the
    // rn-core merge) reads the live ReactNativeFeatureFlags value
    // — SevynFeatureFlagsProvider's flips included. The getter
    // list is generated from the vendored
    // ReactNativeFeatureFlags.h and conformance-checked against
    // the vendored JS defaults in test-rn-core.js.
    facebook::jsi::Object flags(runtime);
    auto setBoolFlag = [&](const char* flagName, bool (*getter)()) {
      flags.setProperty(
          runtime, flagName,
          facebook::jsi::Function::createFromHostFunction(
              runtime,
              facebook::jsi::PropNameID::forAscii(runtime, flagName), 0,
              [getter](facebook::jsi::Runtime&, const facebook::jsi::Value&,
                       const facebook::jsi::Value*, size_t) {
                return facebook::jsi::Value(getter());
              }));
    };
    auto setDoubleFlag = [&](const char* flagName, double (*getter)()) {
      flags.setProperty(
          runtime, flagName,
          facebook::jsi::Function::createFromHostFunction(
              runtime,
              facebook::jsi::PropNameID::forAscii(runtime, flagName), 0,
              [getter](facebook::jsi::Runtime&, const facebook::jsi::Value&,
                       const facebook::jsi::Value*, size_t) {
                return facebook::jsi::Value(getter());
              }));
    };
    setBoolFlag("commonTestFlag", &ReactNativeFeatureFlags::commonTestFlag);
    setBoolFlag("cdpInteractionMetricsEnabled", &ReactNativeFeatureFlags::cdpInteractionMetricsEnabled);
    setBoolFlag("cxxNativeAnimatedEnabled", &ReactNativeFeatureFlags::cxxNativeAnimatedEnabled);
    setBoolFlag("defaultTextToOverflowHidden", &ReactNativeFeatureFlags::defaultTextToOverflowHidden);
    setBoolFlag("disableEarlyViewCommandExecution", &ReactNativeFeatureFlags::disableEarlyViewCommandExecution);
    setBoolFlag("disableImageViewPreallocationAndroid", &ReactNativeFeatureFlags::disableImageViewPreallocationAndroid);
    setBoolFlag("disableMountItemReorderingAndroid", &ReactNativeFeatureFlags::disableMountItemReorderingAndroid);
    setBoolFlag("disableSubviewClippingAndroid", &ReactNativeFeatureFlags::disableSubviewClippingAndroid);
    setBoolFlag("disableTextLayoutManagerCacheAndroid", &ReactNativeFeatureFlags::disableTextLayoutManagerCacheAndroid);
    setBoolFlag("disableViewPreallocationAndroid", &ReactNativeFeatureFlags::disableViewPreallocationAndroid);
    setBoolFlag("enableAccessibilityOrder", &ReactNativeFeatureFlags::enableAccessibilityOrder);
    setBoolFlag("enableAccumulatedUpdatesInRawPropsAndroid", &ReactNativeFeatureFlags::enableAccumulatedUpdatesInRawPropsAndroid);
    setBoolFlag("enableAndroidTextMeasurementOptimizations", &ReactNativeFeatureFlags::enableAndroidTextMeasurementOptimizations);
    setBoolFlag("enableBridgelessArchitecture", &ReactNativeFeatureFlags::enableBridgelessArchitecture);
    setBoolFlag("enableBufferedCallInvoker", &ReactNativeFeatureFlags::enableBufferedCallInvoker);
    setBoolFlag("enableCppPropsIteratorSetter", &ReactNativeFeatureFlags::enableCppPropsIteratorSetter);
    setBoolFlag("enableCustomFocusSearchOnClippedElementsAndroid", &ReactNativeFeatureFlags::enableCustomFocusSearchOnClippedElementsAndroid);
    setBoolFlag("enableDestroyShadowTreeRevisionAsync", &ReactNativeFeatureFlags::enableDestroyShadowTreeRevisionAsync);
    setBoolFlag("enableDoubleMeasurementFixAndroid", &ReactNativeFeatureFlags::enableDoubleMeasurementFixAndroid);
    setBoolFlag("enableEagerRootViewAttachment", &ReactNativeFeatureFlags::enableEagerRootViewAttachment);
    setBoolFlag("enableExclusivePropsUpdateAndroid", &ReactNativeFeatureFlags::enableExclusivePropsUpdateAndroid);
    setBoolFlag("enableFabricCommitBranching", &ReactNativeFeatureFlags::enableFabricCommitBranching);
    setBoolFlag("enableFabricLogs", &ReactNativeFeatureFlags::enableFabricLogs);
    setBoolFlag("enableFlexboxAutoMinSizeInStrictMode", &ReactNativeFeatureFlags::enableFlexboxAutoMinSizeInStrictMode);
    setBoolFlag("enableFontScaleChangesUpdatingLayout", &ReactNativeFeatureFlags::enableFontScaleChangesUpdatingLayout);
    setBoolFlag("enableIOSCompressedTextFrameAdjustment", &ReactNativeFeatureFlags::enableIOSCompressedTextFrameAdjustment);
    setBoolFlag("enableIOSTextBaselineOffsetPerLine", &ReactNativeFeatureFlags::enableIOSTextBaselineOffsetPerLine);
    setBoolFlag("enableIOSViewClipToPaddingBox", &ReactNativeFeatureFlags::enableIOSViewClipToPaddingBox);
    setBoolFlag("enableImagePrefetchingAndroid", &ReactNativeFeatureFlags::enableImagePrefetchingAndroid);
    setBoolFlag("enableImageTransparentTintColor", &ReactNativeFeatureFlags::enableImageTransparentTintColor);
    setBoolFlag("enableImmediateUpdateModeForContentOffsetChanges", &ReactNativeFeatureFlags::enableImmediateUpdateModeForContentOffsetChanges);
    setBoolFlag("enableImperativeEvents", &ReactNativeFeatureFlags::enableImperativeEvents);
    setBoolFlag("enableImperativeFocus", &ReactNativeFeatureFlags::enableImperativeFocus);
    setBoolFlag("enableInteropViewManagerClassLookUpOptimizationIOS", &ReactNativeFeatureFlags::enableInteropViewManagerClassLookUpOptimizationIOS);
    setBoolFlag("enableIntersectionObserverByDefault", &ReactNativeFeatureFlags::enableIntersectionObserverByDefault);
    setBoolFlag("enableKeyEvents", &ReactNativeFeatureFlags::enableKeyEvents);
    setBoolFlag("enableLayoutAnimationsOnAndroid", &ReactNativeFeatureFlags::enableLayoutAnimationsOnAndroid);
    setBoolFlag("enableLayoutAnimationsOnIOS", &ReactNativeFeatureFlags::enableLayoutAnimationsOnIOS);
    setBoolFlag("enableModuleArgumentNSNullConversionIOS", &ReactNativeFeatureFlags::enableModuleArgumentNSNullConversionIOS);
    setBoolFlag("enableMountingCoordinatorPullModelAndroid", &ReactNativeFeatureFlags::enableMountingCoordinatorPullModelAndroid);
    setBoolFlag("enableMutationObserverByDefault", &ReactNativeFeatureFlags::enableMutationObserverByDefault);
    setBoolFlag("enableNativeCSSParsing", &ReactNativeFeatureFlags::enableNativeCSSParsing);
    setBoolFlag("enablePreparedTextLayout", &ReactNativeFeatureFlags::enablePreparedTextLayout);
    setBoolFlag("enablePropsUpdateReconciliationAndroid", &ReactNativeFeatureFlags::enablePropsUpdateReconciliationAndroid);
    setBoolFlag("enableResizeObserverByDefault", &ReactNativeFeatureFlags::enableResizeObserverByDefault);
    setBoolFlag("enableSwiftUIBasedFilters", &ReactNativeFeatureFlags::enableSwiftUIBasedFilters);
    setBoolFlag("enableViewCulling", &ReactNativeFeatureFlags::enableViewCulling);
    setBoolFlag("enableViewRecycling", &ReactNativeFeatureFlags::enableViewRecycling);
    setBoolFlag("enableViewRecyclingForImage", &ReactNativeFeatureFlags::enableViewRecyclingForImage);
    setBoolFlag("enableViewRecyclingForScrollView", &ReactNativeFeatureFlags::enableViewRecyclingForScrollView);
    setBoolFlag("enableViewRecyclingForText", &ReactNativeFeatureFlags::enableViewRecyclingForText);
    setBoolFlag("enableViewRecyclingForView", &ReactNativeFeatureFlags::enableViewRecyclingForView);
    setBoolFlag("enableVirtualViewContainerStateExperimental", &ReactNativeFeatureFlags::enableVirtualViewContainerStateExperimental);
    setBoolFlag("fixDifferentiatorParentTagForUnflattenCase", &ReactNativeFeatureFlags::fixDifferentiatorParentTagForUnflattenCase);
    setBoolFlag("fixMappingOfEventPrioritiesBetweenFabricAndReact", &ReactNativeFeatureFlags::fixMappingOfEventPrioritiesBetweenFabricAndReact);
    setBoolFlag("fixYogaFlexBasisFitContentInMainAxis", &ReactNativeFeatureFlags::fixYogaFlexBasisFitContentInMainAxis);
    setBoolFlag("fuseboxAssertSingleHostState", &ReactNativeFeatureFlags::fuseboxAssertSingleHostState);
    setBoolFlag("fuseboxEnabledRelease", &ReactNativeFeatureFlags::fuseboxEnabledRelease);
    setBoolFlag("fuseboxFrameRecordingEnabled", &ReactNativeFeatureFlags::fuseboxFrameRecordingEnabled);
    setBoolFlag("fuseboxScreenshotCaptureEnabled", &ReactNativeFeatureFlags::fuseboxScreenshotCaptureEnabled);
    setBoolFlag("fuseboxWebSocketEventsEnabled", &ReactNativeFeatureFlags::fuseboxWebSocketEventsEnabled);
    setBoolFlag("optimizedAnimatedPropUpdates", &ReactNativeFeatureFlags::optimizedAnimatedPropUpdates);
    setBoolFlag("overrideBySynchronousMountPropsAtMountingAndroid", &ReactNativeFeatureFlags::overrideBySynchronousMountPropsAtMountingAndroid);
    setBoolFlag("perfIssuesEnabled", &ReactNativeFeatureFlags::perfIssuesEnabled);
    setBoolFlag("perfMonitorV2Enabled", &ReactNativeFeatureFlags::perfMonitorV2Enabled);
    setDoubleFlag("preparedTextCacheSize", &ReactNativeFeatureFlags::preparedTextCacheSize);
    setBoolFlag("preventShadowTreeCommitExhaustion", &ReactNativeFeatureFlags::preventShadowTreeCommitExhaustion);
    setBoolFlag("redBoxV2Android", &ReactNativeFeatureFlags::redBoxV2Android);
    setBoolFlag("redBoxV2IOS", &ReactNativeFeatureFlags::redBoxV2IOS);
    setBoolFlag("shouldPressibilityUseW3CPointerEventsForHover", &ReactNativeFeatureFlags::shouldPressibilityUseW3CPointerEventsForHover);
    setBoolFlag("shouldTriggerResponderTransferOnScrollAndroid", &ReactNativeFeatureFlags::shouldTriggerResponderTransferOnScrollAndroid);
    setBoolFlag("skipActivityIdentityAssertionOnHostPause", &ReactNativeFeatureFlags::skipActivityIdentityAssertionOnHostPause);
    setBoolFlag("syncAndroidClipBoundsWithOverflow", &ReactNativeFeatureFlags::syncAndroidClipBoundsWithOverflow);
    setBoolFlag("traceTurboModulePromiseRejectionsOnAndroid", &ReactNativeFeatureFlags::traceTurboModulePromiseRejectionsOnAndroid);
    setBoolFlag("updateRuntimeShadowNodeReferencesOnCommit", &ReactNativeFeatureFlags::updateRuntimeShadowNodeReferencesOnCommit);
    setBoolFlag("updateRuntimeShadowNodeReferencesOnCommitThread", &ReactNativeFeatureFlags::updateRuntimeShadowNodeReferencesOnCommitThread);
    setBoolFlag("useAlwaysAvailableJSErrorHandling", &ReactNativeFeatureFlags::useAlwaysAvailableJSErrorHandling);
    setBoolFlag("useFabricInterop", &ReactNativeFeatureFlags::useFabricInterop);
    setBoolFlag("useNativeViewConfigsInBridgelessMode", &ReactNativeFeatureFlags::useNativeViewConfigsInBridgelessMode);
    setBoolFlag("useNestedScrollViewAndroid", &ReactNativeFeatureFlags::useNestedScrollViewAndroid);
    setBoolFlag("useSharedAnimatedBackend", &ReactNativeFeatureFlags::useSharedAnimatedBackend);
    setBoolFlag("useTraitHiddenOnAndroid", &ReactNativeFeatureFlags::useTraitHiddenOnAndroid);
    setBoolFlag("useTurboModuleInterop", &ReactNativeFeatureFlags::useTurboModuleInterop);
    setDoubleFlag("viewCullingOutsetRatio", &ReactNativeFeatureFlags::viewCullingOutsetRatio);
    setBoolFlag("viewTransitionEnabled", &ReactNativeFeatureFlags::viewTransitionEnabled);
    setBoolFlag("viewTransitionUseHardwareBitmapAndroid", &ReactNativeFeatureFlags::viewTransitionUseHardwareBitmapAndroid);
    setDoubleFlag("virtualViewPrerenderRatio", &ReactNativeFeatureFlags::virtualViewPrerenderRatio);
    return facebook::jsi::Value(runtime, std::move(flags));
  }
  if (name == "SevynMaps") {
    // Sevyn Maps S5: the commands TurboModule — the imperative
    // map surface for code that holds a tag rather than a ref
    // (the wrapper's ref API uses Fabric commands; both land in
    // the same sessions). A plain JSI object like the flags
    // module: synchronous methods, tag first. getCamera returns
    // the live camera or null; coordinateForPoint /
    // pointForCoordinate convert between map-local pixels and
    // geographic coordinates. The stub registry validates this
    // shape before handing it to JS.
    namespace jsi = facebook::jsi;
    auto numberArg = [](const jsi::Value* args, size_t count, size_t i,
                        double fallback) {
      return i < count && args[i].isNumber() ? args[i].asNumber() : fallback;
    };
    jsi::Object maps(runtime);
    auto setMethod = [&](const char* method, int arity,
                         jsi::HostFunctionType fn) {
      maps.setProperty(
          runtime, method,
          jsi::Function::createFromHostFunction(
              runtime, jsi::PropNameID::forAscii(runtime, method), arity,
              std::move(fn)));
    };
    setMethod(
        "setCamera", 6,
        [impl = impl_.get(), numberArg](
            jsi::Runtime&, const jsi::Value&, const jsi::Value* args,
            size_t count) {
          SevynMapCamera camera;
          camera.latitude = numberArg(args, count, 1, camera.latitude);
          camera.longitude = numberArg(args, count, 2, camera.longitude);
          camera.zoom = numberArg(args, count, 3, camera.zoom);
          camera.bearing = numberArg(args, count, 4, camera.bearing);
          camera.pitch = numberArg(args, count, 5, camera.pitch);
          const bool ok = impl->mapSessions != nullptr &&
              impl->mapSessions->setCamera(
                  (facebook::react::Tag)numberArg(args, count, 0, 0), camera,
                  nullptr);
          if (ok && impl->delegate)
            impl->delegate->represent();
          return jsi::Value(ok);
        });
    setMethod(
        "setMarkers", 2,
        [impl = impl_.get(), numberArg](
            jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
            size_t count) {
          std::vector<SevynMapMarker> markers;
          if (count >= 2 && args[1].isObject()) {
            jsi::Object object = args[1].getObject(rt);
            if (object.isArray(rt)) {
              jsi::Array array = object.getArray(rt);
              const size_t length = array.length(rt);
              for (size_t i = 0; i < length; ++i) {
                jsi::Value entry = array.getValueAtIndex(rt, i);
                if (!entry.isObject())
                  continue;
                jsi::Object obj = entry.getObject(rt);
                SevynMapMarker marker;
                jsi::Value id = obj.getProperty(rt, "id");
                if (id.isString())
                  marker.id = id.getString(rt).utf8(rt);
                jsi::Value lat = obj.getProperty(rt, "latitude");
                if (lat.isNumber())
                  marker.latitude = lat.asNumber();
                jsi::Value lng = obj.getProperty(rt, "longitude");
                if (lng.isNumber())
                  marker.longitude = lng.asNumber();
                jsi::Value title = obj.getProperty(rt, "title");
                if (title.isString())
                  marker.title = title.getString(rt).utf8(rt);
                jsi::Value color = obj.getProperty(rt, "color");
                if (color.isNumber())
                  marker.color = (uint32_t)color.asNumber();
                markers.push_back(std::move(marker));
              }
            }
          }
          const bool ok = impl->mapSessions != nullptr &&
              impl->mapSessions->setMarkers(
                  (facebook::react::Tag)numberArg(args, count, 0, 0),
                  std::move(markers), nullptr);
          if (ok && impl->delegate)
            impl->delegate->represent();
          return jsi::Value(ok);
        });
    setMethod(
        "setRoute", 4,
        [impl = impl_.get(), numberArg](
            jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
            size_t count) {
          std::vector<SevynMapRoutePoint> points;
          if (count >= 2 && args[1].isObject()) {
            jsi::Object object = args[1].getObject(rt);
            if (object.isArray(rt)) {
              jsi::Array array = object.getArray(rt);
              const size_t length = array.length(rt);
              for (size_t i = 0; i < length; ++i) {
                jsi::Value entry = array.getValueAtIndex(rt, i);
                if (!entry.isObject())
                  continue;
                jsi::Object obj = entry.getObject(rt);
                SevynMapRoutePoint point;
                jsi::Value lat = obj.getProperty(rt, "latitude");
                if (lat.isNumber())
                  point.latitude = lat.asNumber();
                jsi::Value lng = obj.getProperty(rt, "longitude");
                if (lng.isNumber())
                  point.longitude = lng.asNumber();
                points.push_back(point);
              }
            }
          }
          const uint32_t color =
              (uint32_t)numberArg(args, count, 2, 0);
          const float width = (float)numberArg(args, count, 3, 6);
          const bool ok = impl->mapSessions != nullptr &&
              impl->mapSessions->setRoute(
                  (facebook::react::Tag)numberArg(args, count, 0, 0),
                  std::move(points), color, width, nullptr);
          if (ok && impl->delegate)
            impl->delegate->represent();
          return jsi::Value(ok);
        });
    setMethod(
        "getCamera", 1,
        [impl = impl_.get(), numberArg](
            jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
            size_t count) {
          SevynMapCamera camera;
          if (impl->mapSessions == nullptr ||
              !impl->mapSessions->cameraFor(
                  (facebook::react::Tag)numberArg(args, count, 0, 0), &camera))
            return jsi::Value::null();
          jsi::Object out(rt);
          out.setProperty(rt, "latitude", camera.latitude);
          out.setProperty(rt, "longitude", camera.longitude);
          out.setProperty(rt, "zoom", camera.zoom);
          out.setProperty(rt, "bearing", camera.bearing);
          out.setProperty(rt, "pitch", camera.pitch);
          return jsi::Value(rt, std::move(out));
        });
    setMethod(
        "coordinateForPoint", 3,
        [impl = impl_.get(), numberArg](
            jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
            size_t count) {
          double latitude = 0, longitude = 0;
          if (impl->mapSessions == nullptr ||
              !impl->mapSessions->coordinateForPoint(
                  (facebook::react::Tag)numberArg(args, count, 0, 0),
                  numberArg(args, count, 1, 0), numberArg(args, count, 2, 0),
                  &latitude, &longitude))
            return jsi::Value::null();
          jsi::Object out(rt);
          out.setProperty(rt, "latitude", latitude);
          out.setProperty(rt, "longitude", longitude);
          return jsi::Value(rt, std::move(out));
        });
    setMethod(
        "pointForCoordinate", 3,
        [impl = impl_.get(), numberArg](
            jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
            size_t count) {
          double x = 0, y = 0;
          if (impl->mapSessions == nullptr ||
              !impl->mapSessions->pointForCoordinate(
                  (facebook::react::Tag)numberArg(args, count, 0, 0),
                  numberArg(args, count, 1, 0), numberArg(args, count, 2, 0),
                  &x, &y))
            return jsi::Value::null();
          jsi::Object out(rt);
          out.setProperty(rt, "x", x);
          out.setProperty(rt, "y", y);
          return jsi::Value(rt, std::move(out));
        });
    logLine("SEVYN_FABRIC SevynMaps TurboModule created");
    return facebook::jsi::Value(runtime, std::move(maps));
  }

  if (name == "ImageLoader") {
    // Image.getSize/prefetch/queryCache (NativeImageLoaderIOS
    // spec, TurboModuleRegistry.getEnforcing('ImageLoader')).
    // Synchronous primitives shaped into the spec's Promises by
    // the stub registry (the Clipboard pattern): startImageProbe
    // runs the real SevynImageManager request (local decode sync,
    // remote fetch + disk cache async — a prefetch warms the same
    // cache the mount paints from), pollImageProbe collects the
    // verdict on the JS thread, imageCacheState answers
    // queryCache from the memory/disk caches.
    namespace jsi = facebook::jsi;
    jsi::Object loader(runtime);
    auto setMethod = [&](const char* method, int arity,
                         jsi::HostFunctionType fn) {
      loader.setProperty(
          runtime, method,
          jsi::Function::createFromHostFunction(
              runtime, jsi::PropNameID::forAscii(runtime, method), arity,
              std::move(fn)));
    };
    setMethod(
        "startImageProbe", 2,
        [impl = impl_.get()](
            jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
            size_t count) {
          std::string uri = count >= 1 && args[0].isString()
              ? args[0].asString(rt).utf8(rt)
              : "";
          auto probe = std::make_shared<ImageProbeState>();
          int id = impl->nextImageProbeId++;
          impl->imageProbes[id] = probe;
          if (uri.empty() || impl->imageManager == nullptr) {
            std::lock_guard<std::mutex> lock(probe->mutex);
            probe->state = 2;
            probe->error = uri.empty() ? "no image source"
                                       : "image manager unavailable";
            return jsi::Value(id);
          }
          if (SevynImageManager::isLiveSource(uri)) {
            std::lock_guard<std::mutex> lock(probe->mutex);
            probe->state = 1; // live SHM source: available, 0x0
            return jsi::Value(id);
          }
          facebook::react::ImageSource source;
          source.type = SevynImageManager::isRemoteSource(uri)
              ? facebook::react::ImageSource::Type::Remote
              : facebook::react::ImageSource::Type::Local;
          source.uri = uri;
          if (count >= 2 && args[1].isObject()) {
            jsi::Object headers = args[1].asObject(rt);
            jsi::Array names = headers.getPropertyNames(rt);
            for (size_t i = 0; i < names.size(rt); i++) {
              std::string name =
                  names.getValueAtIndex(rt, i).asString(rt).utf8(rt);
              jsi::Value v = headers.getProperty(
                  rt, jsi::PropNameID::forUtf8(rt, name));
              if (v.isString())
                source.headers.emplace_back(name, v.asString(rt).utf8(rt));
            }
          }
          auto request = impl->imageManager->requestImage(source, 1);
          probe->coordinator = request.getSharedObserverCoordinator();
          probe->coordinator->addObserver(
              std::make_shared<ImageProbeObserver>(probe));
          logLine(
              "SEVYN_FABRIC ImageLoader probe id=%d uri=%s", id,
              uri.c_str());
          return jsi::Value(id);
        });
    setMethod(
        "pollImageProbe", 1,
        [impl = impl_.get()](
            jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
            size_t count) {
          int id = count >= 1 && args[0].isNumber()
              ? (int)args[0].asNumber()
              : 0;
          jsi::Object out(rt);
          auto it = impl->imageProbes.find(id);
          if (it == impl->imageProbes.end()) {
            out.setProperty(rt, "state", "error");
            out.setProperty(rt, "error", "unknown image probe");
            return jsi::Value(rt, std::move(out));
          }
          int state = 0, width = 0, height = 0;
          std::string error;
          {
            std::lock_guard<std::mutex> lock(it->second->mutex);
            state = it->second->state;
            width = it->second->width;
            height = it->second->height;
            error = it->second->error;
          }
          if (state != 0)
            impl->imageProbes.erase(it); // collected: free the request
          out.setProperty(
              rt, "state",
              state == 1 ? "ok" : state == 2 ? "error" : "pending");
          out.setProperty(rt, "width", (double)width);
          out.setProperty(rt, "height", (double)height);
          out.setProperty(rt, "error", error.c_str());
          return jsi::Value(rt, std::move(out));
        });
    setMethod(
        "imageCacheState", 1,
        [impl = impl_.get()](
            jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
            size_t count) {
          std::string uri = count >= 1 && args[0].isString()
              ? args[0].asString(rt).utf8(rt)
              : "";
          if (impl->imageManager != nullptr &&
              impl->imageManager->cachedImage(uri) != nullptr)
            return jsi::Value(rt, jsi::String::createFromUtf8(rt, "memory"));
          if (SevynImageManager::isRemoteSource(uri)) {
            std::string cachePath =
                SevynImageManager::remoteCachePath(uri);
            std::error_code ec;
            if (!cachePath.empty() &&
                std::filesystem::exists(cachePath, ec))
              return jsi::Value(rt, jsi::String::createFromUtf8(rt, "disk"));
          }
          return jsi::Value(rt, jsi::String::createFromUtf8(rt, ""));
        });
    logLine("SEVYN_FABRIC ImageLoader TurboModule created");
    return facebook::jsi::Value(runtime, std::move(loader));
  }
  return facebook::jsi::Value::undefined();
}

void FabricRuntime::setPresentCallback(PresentCallback callback) {
  if (impl_ && impl_->delegate)
    impl_->delegate->setPresentCallback(std::move(callback));
}

void FabricRuntime::setTextInputActiveCallback(TextInputActiveCallback callback) {
  if (!impl_)
    return;
  impl_->textInputActiveCallback = callback;
  // The sessions own the focus state: every path that changes it
  // (focus, blur, a stale node, an unmounted field) reports
  // through this hook, so the host's flag can never go stale.
  if (impl_->textInputSessions)
    impl_->textInputSessions->setFocusChangeCallback(callback);
}

void FabricRuntime::setClipboardCallbacks(
    ClipboardReadCallback read, ClipboardWriteCallback write) {
  if (!impl_)
    return;
  impl_->clipboardRead = std::move(read);
  impl_->clipboardWrite = std::move(write);
}

void FabricRuntime::setTextMenuCallback(TextMenuCallback callback) {
  if (impl_)
    impl_->textMenu = std::move(callback);
}

bool FabricRuntime::handleTextMenuDismiss(const std::string& menu) {
  if (!impl_ || impl_->textMenuTag == 0 || menu != "inline")
    return false;
  impl_->textMenuTag = 0;
  return true;
}

bool FabricRuntime::handleTextMenuPick(
    const std::string& menu, const std::string& item) {
  if (!impl_ || impl_->textMenuTag == 0 || menu != "inline")
    return false;
  facebook::react::Tag tag = impl_->textMenuTag;
  impl_->textMenuTag = 0;
  auto node = findNodeByTag(
      currentRoot(impl_->scheduler->getUIManager().get()), tag);
  const SevynTextInputProps* props = node ? textInputPropsOf(*node) : nullptr;
  auto* session = impl_->textInputSessions->sessionFor(tag);
  if (props == nullptr || session == nullptr)
    return true; // consumed: it was our menu, field just went away
  const bool canEdit = props->editable && !props->readOnly;
  if (item == "copy") {
    copySelection(*impl_, *session);
  } else if (item == "cut") {
    if (canEdit && copySelection(*impl_, *session) &&
        deleteSelectionOrAll(*session))
      commitTextEdit(*impl_, *node, *session);
  } else if (item == "paste") {
    if (canEdit && pasteInto(*impl_, *props, *session))
      commitTextEdit(*impl_, *node, *session);
  } else if (item == "select-all") {
    session->anchor = 0;
    session->cursor = session->text.size();
    commitSelection(*impl_, *node, *session);
  }
  return true;
}

void FabricRuntime::dispatchPointer(
    const std::string& type, double x, double y, uint32_t button, bool pressed,
    bool shift, bool ctrl, bool alt, bool meta) {
  if (!impl_ || !impl_->scheduler)
    return;
  bool down = (type == "button" && pressed) || type == "down";
  bool up = (type == "button" && !pressed) || type == "up";
  bool move = type == "motion" || type == "move";
  if (!down && !up && !move)
    return; // "enter" / "leave": press-only scope (B1c).
  // Button codes: Wayland sends evdev BTN_* (272 left, 273 right,
  // 274 middle); headless input sends 1 for left. Map to W3C
  // button numbers (0 left, 1 middle, 2 right) — the raw evdev
  // code used to leak into PointerEvent.button.
  const int w3cButton = (button == 272 || button == 1)   ? 0
                        : (button == 274 || button == 2) ? 1
                        : (button == 273 || button == 3) ? 2
                        : button > 272                   ? (int)button - 272
                                                         : 0;
  const int buttonBit = 1 << (w3cButton == 0 ? 0 : w3cButton == 2 ? 1 : 2);
  if (down)
    impl_->mouseButtonsHeld |= buttonBit;
  // Clear on up immediately: map/web gesture branches return
  // early, and a leaked held bit would turn every later hover
  // move into a touch move. W3C buttons on pointerup already
  // excludes the released button.
  if (up)
    impl_->mouseButtonsHeld &= ~buttonBit;
  const bool leftHeld = (impl_->mouseButtonsHeld & 1) != 0;
  const bool leftDown = down && w3cButton == 0;
  const bool leftUp = up && w3cButton == 0;
  impl_->lastShift = shift;
  impl_->lastCtrl = ctrl;
  impl_->lastAlt = alt;
  impl_->lastMeta = meta;
  auto uiManager = impl_->scheduler->getUIManager();
  if (!uiManager)
    return;
  // The root of the app's single surface (SurfaceId 1).
  std::shared_ptr<const facebook::react::ShadowNode> root;
  uiManager->getShadowTreeRegistry().visit(
      1, [&root](const facebook::react::ShadowTree& shadowTree) {
        root = shadowTree.getCurrentRevision().rootShadowNode;
      });
  if (!root)
    return;
  // Resolve the deepest touch target at the point. (The §8 open
  // question, answered by the build: there is NO raw-position entry
  // point into PointerEventsProcessor — its public feed takes a
  // pre-resolved target, so the host resolves the target and the
  // processor does the rest.)
  //
  // Pressables hit-test fix: the target is resolved by the mount's
  // own hit-test first, NOT Meta's findNodeAtPoint. The scroll
  // offset lives host-side (SevynMount::scrollOffsets_) and a
  // gesture scroll never commits it into the shadow ScrollViewState
  // (Fix 1's deliberate split), so findNodeAtPoint — which subtracts
  // the shadow state's contentOffset, still 0 — hit-tests against
  // the UNSCROLLED layout while paint subtracts the host offset.
  // After any scroll, a tap on a pressable that scrolled into view
  // landed on whatever sits at that screen position unscrolled
  // (the Tokrah feed's like/comment/share/author row hit the post
  // photo). The mount walk resolves in painted coordinates instead:
  // reverse paint order, each enclosing ScrollView's host-side
  // offset subtracted, its clip frame honoured. findNodeAtPoint
  // stays as the fallback for a point the mounted tree does not
  // cover (nothing mounted yet, or a node the Differentiator
  // flattened out of the mount).
  std::shared_ptr<const facebook::react::ShadowNode> target;
  if (impl_->delegate) {
    facebook::react::Tag hitTag = impl_->delegate->hitTest((float)x, (float)y);
    if (hitTag != 0)
      target = findNodeByTag(root, hitTag);
  }
  if (!target) {
    target = uiManager->findNodeAtPoint(
        root,
        facebook::react::Point{(facebook::react::Float)x, (facebook::react::Float)y});
  }
  // Slider-drag fix — pointer capture: while the left button is
  // held, move/up go to the down target, not to whatever is under
  // the pointer now. Re-hit-testing every move meant a slider
  // drag that slipped off the thumb/track (or over a sibling)
  // stopped feeding the slider mid-drag. Hover moves (no button)
  // and downs always resolve fresh above. If the captured node
  // unmounted mid-drag, fall back to the fresh hit for this
  // event; the up still clears the capture below.
  bool capturedStream = false;
  if (impl_->pointerCaptureTag != 0 && (leftUp || (move && leftHeld))) {
    if (auto captured = findNodeByTag(root, impl_->pointerCaptureTag)) {
      target = captured;
      capturedStream = true;
    }
  }
  if (!target) {
    if (leftUp || leftDown) {
      impl_->pointerCaptureTag = 0;
      impl_->dragScrollSuppressed = false;
      impl_->dragActive = false;
      impl_->dragScrolling = false;
    }
    return;
  }

  // Resolve the hit to the nearest View: findNodeAtPoint returns the
  // deepest node, which for a tap on a button label is the Paragraph
  // inside the Pressable — and the responder system negotiates from
  // the target, so a text leaf never claims the press and onPress
  // never fires (the m9 tap ran: down/up dispatched to tag 12, no
  // commit followed). A real platform hit-tests to the View, not the
  // text leaf, so walk up to the nearest non-text ancestor (the
  // Pressable) before dispatching.
  if (!capturedStream) {
    std::vector<std::shared_ptr<const facebook::react::ShadowNode>> path;
    if (findPathToTag(root, target->getTag(), path)) {
      for (auto it = path.rbegin(); it != path.rend(); ++it) {
        if (!isTextLeaf(**it)) {
          target = *it;
          break;
        }
      }
    }
  }

  // DrawerLayoutAndroid gesture ownership (Track 4), the map/web
  // shape: a claimed down (closed edge strip / open scrim, lock
  // modes excluded in the mount) owns the stream — content under
  // the edge/scrim never sees the press, exactly as Android's
  // DrawerLayout intercepts it. Touch streams route here through
  // dispatchTouch's routed-to-pointer path.
  if (impl_->drawerGestureActive) {
    const facebook::react::Tag tag = impl_->drawerGestureTag;
    if (move && leftHeld) {
      if (impl_->delegate)
        impl_->delegate->drawerDrag(tag, 1, (float)x, (float)y);
      return;
    }
    if (leftUp) {
      if (impl_->delegate)
        impl_->delegate->drawerDrag(tag, 2, (float)x, (float)y);
      impl_->drawerGestureActive = false;
      impl_->drawerGestureTag = 0;
      impl_->dragActive = false;
      impl_->dragScrolling = false;
      impl_->pointerCaptureTag = 0;
      impl_->dragScrollSuppressed = false;
      return;
    }
    if (down)
      return; // a second down mid-gesture: single-pointer host
  }
  if (leftDown && impl_->delegate) {
    facebook::react::Tag drawerTag =
        impl_->delegate->drawerGestureTagAt((float)x, (float)y);
    if (drawerTag != 0 &&
        impl_->delegate->drawerDrag(drawerTag, 0, (float)x, (float)y)) {
      blurFocusedTextInput(*impl_);
      blurWebFocus(*impl_);
      impl_->drawerGestureActive = true;
      impl_->drawerGestureTag = drawerTag;
      impl_->dragActive = false;
      impl_->dragScrolling = false;
      impl_->pointerCaptureTag = 0;
      impl_->dragScrollSuppressed = true;
      return;
    }
  }

  // W6 (TextInput focus): a tap on a TextInput focuses it; a tap
  // anywhere else blurs the focused field. The responder system
  // below still runs (so an onPress on the same tap fires), and the
  // focus/blur events fire before it — matching a platform, where
  // the field is focused when the touch lands, not when the press
  // is released. Only a down focuses (a move/up over the field does
  // not re-focus it).
  if (leftDown) {
    if (isTextInputComponentName(target->getComponentName())) {
      focusTextInput(*impl_, target->getTag());
      // Mouse caret placement + drag selection (was missing: click
      // only focused, so no selection existed to copy). Shift-click
      // extends from the anchor.
      if (impl_->delegate) {
        if (auto off = impl_->delegate->textInputOffsetAtPoint(
                target->getTag(), (float)x, (float)y)) {
          if (auto* session =
                  impl_->textInputSessions->sessionFor(target->getTag())) {
            size_t clamped = std::min(*off, session->text.size());
            session->cursor = clamped;
            if (!shift)
              session->anchor = clamped;
            impl_->textSelectTag = target->getTag();
            commitSelection(*impl_, *target, *session);
          }
        }
      }
    } else {
      blurFocusedTextInput(*impl_);
    }
  }
  if (move && leftHeld && impl_->textSelectTag != 0 && impl_->delegate) {
    if (auto off = impl_->delegate->textInputOffsetAtPoint(
            impl_->textSelectTag, (float)x, (float)y)) {
      if (auto* session =
              impl_->textInputSessions->sessionFor(impl_->textSelectTag)) {
        session->cursor = std::min(*off, session->text.size());
        if (auto node = findNodeByTag(root, impl_->textSelectTag))
          commitSelection(*impl_, *node, *session);
      }
    }
  }
  if (leftUp)
    impl_->textSelectTag = 0;
  // Right-click on a TextInput: focus it (keeping any selection)
  // and open the Cut/Copy/Paste/Select All menu through the host's
  // Genesis inline popup. Disabled states are honest: Paste needs
  // clipboard text, Cut/Paste need an editable field.
  if (down && w3cButton == 2 &&
      isTextInputComponentName(target->getComponentName()) && impl_->textMenu) {
    focusTextInput(*impl_, target->getTag());
    const SevynTextInputProps* props = textInputPropsOf(*target);
    const bool canEdit = props && props->editable && !props->readOnly;
    const bool hasClip =
        impl_->clipboardRead && !impl_->clipboardRead().empty();
    std::vector<TextMenuItem> items = {
        {"cut", "Cut", !canEdit},
        {"copy", "Copy", false},
        {"paste", "Paste", !canEdit || !hasClip},
        {"select-all", "Select All", false},
    };
    if (impl_->textMenu((int)x, (int)y, items))
      impl_->textMenuTag = target->getTag();
  }

  // Sevyn Browser — host-side web pointer ownership (the map
  // gesture shape): a down whose resolved target IS the
  // SevynWebView focuses its tab and starts a web gesture; the
  // whole stream forwards to sevyn-webd as input packets in
  // view-local coordinates, and hover moves over the view
  // forward as pointer-move (link hover/cursor states are the
  // page's). App chrome over the page resolves to its own tag
  // first and keeps its presses. A down anywhere else blurs the
  // focused web view (the TextInput focus block above already
  // blurred any focused field on this same down).
  if (impl_->webGestureActive) {
    const facebook::react::Tag tag = impl_->webGestureTag;
    if (move) {
      if (impl_->webSessions != nullptr)
        impl_->webSessions->pointerMove(
            tag, x - impl_->webGestureOriginX,
            y - impl_->webGestureOriginY, shift, ctrl, alt, meta);
      return;
    }
    if (up) {
      if (impl_->webSessions != nullptr)
        impl_->webSessions->pointerUp(
            tag, x - impl_->webGestureOriginX,
            y - impl_->webGestureOriginY, impl_->webGestureButton, shift,
            ctrl, alt, meta);
      logLine(
          "FABRIC web pointer up (%.0f,%.0f) -> tag %d", x, y, (int)tag);
      impl_->webGestureActive = false;
      impl_->dragActive = false;
      impl_->dragScrolling = false;
      impl_->pointerCaptureTag = 0;
      impl_->dragScrollSuppressed = false;
      return;
    }
    if (down)
      return; // a second down mid-gesture: single-pointer host
  }
  if (down && isWebViewComponentName(target->getComponentName()) &&
      impl_->webSessions != nullptr &&
      impl_->webSessions->sessionFor(target->getTag()) != nullptr) {
    float rectX = 0, rectY = 0, rectW = 0, rectH = 0;
    if (impl_->delegate != nullptr)
      impl_->delegate->frameRectFor(
          target->getTag(), &rectX, &rectY, &rectW, &rectH);
    if (impl_->webFocusedTag != target->getTag()) {
      blurWebFocus(*impl_);
      impl_->webFocusedTag = target->getTag();
      impl_->webSessions->setFocused(impl_->webFocusedTag, true);
    }
    const long long now = nowMs();
    const double dx = x - impl_->webLastDownX;
    const double dy = y - impl_->webLastDownY;
    if (now - impl_->webLastDownMs <= 500 && dx * dx + dy * dy <= 16.0)
      impl_->webClickCount += 1;
    else
      impl_->webClickCount = 1;
    impl_->webLastDownMs = now;
    impl_->webLastDownX = x;
    impl_->webLastDownY = y;
    impl_->webGestureActive = true;
    impl_->webGestureTag = target->getTag();
    impl_->webGestureButton = webButton(button);
    impl_->webGestureOriginX = rectX;
    impl_->webGestureOriginY = rectY;
    impl_->webSessions->pointerDown(
        target->getTag(), x - rectX, y - rectY, impl_->webGestureButton,
        impl_->webClickCount, shift, ctrl, alt, meta);
    logLine(
        "FABRIC web pointer down (%.0f,%.0f) -> tag %d button=%d "
        "pressCount=%d",
        x, y, (int)target->getTag(), impl_->webGestureButton,
        impl_->webClickCount);
    return;
  }
  if (leftDown)
    blurWebFocus(*impl_);
  if (move && !impl_->dragActive &&
      isWebViewComponentName(target->getComponentName()) &&
      impl_->webSessions != nullptr &&
      impl_->webSessions->sessionFor(target->getTag()) != nullptr) {
    float rectX = 0, rectY = 0, rectW = 0, rectH = 0;
    if (impl_->delegate != nullptr)
      impl_->delegate->frameRectFor(
          target->getTag(), &rectX, &rectY, &rectW, &rectH);
    impl_->webSessions->pointerMove(
        target->getTag(), x - rectX, y - rectY, shift, ctrl, alt, meta);
    return;
  }

  // Sevyn Maps S5 — host-side map gesture ownership. A down whose
  // resolved target IS the SevynMapView starts a map gesture and
  // the whole stream is consumed here (the map owns its pointer,
  // like a TextInput session owns editing); app chrome over the
  // map resolves to its own tag first and keeps its presses. The
  // modifier snapshot at the down picks the transform: plain drag
  // pans, Ctrl/Cmd-drag rotates around the centre, Alt-drag tilts.
  // A tap (down/up within 4px) fires onPress with the tapped
  // coordinate instead. Transforms land in the session immediately
  // and the tick renders the coalesced frame (tickMaps), firing
  // onRegionChange after it publishes.
  if (impl_->mapGestureActive) {
    const facebook::react::Tag tag = impl_->mapGestureTag;
    if (move) {
      const double stepX = x - impl_->mapGestureLastX;
      const double stepY = y - impl_->mapGestureLastY;
      if (impl_->mapSessions != nullptr) {
        if (impl_->mapGestureMode == 1) {
          impl_->mapSessions->gestureRotate(
              tag, impl_->mapGestureLastX - impl_->mapGestureOriginX,
              impl_->mapGestureLastY - impl_->mapGestureOriginY,
              x - impl_->mapGestureOriginX, y - impl_->mapGestureOriginY);
        } else if (impl_->mapGestureMode == 2) {
          // Drag up tilts toward the horizon (more pitch), drag
          // down flattens — the Google/Apple two-finger direction.
          impl_->mapSessions->gesturePitch(tag, -stepY * 0.25);
        } else {
          impl_->mapSessions->gesturePan(tag, stepX, stepY);
        }
      }
      impl_->mapGestureLastX = x;
      impl_->mapGestureLastY = y;
      return;
    }
    if (up) {
      const double movedX = x - impl_->mapGestureAnchorX;
      const double movedY = y - impl_->mapGestureAnchorY;
      const bool tap = movedX * movedX + movedY * movedY <= 16.0;
      logLine(
          "FABRIC map gesture %s (%.0f,%.0f) -> tag %d mode=%d",
          tap ? "press" : "end", x, y, (int)tag, impl_->mapGestureMode);
      if (tap && impl_->mapSessions != nullptr)
        impl_->mapSessions->pressAt(
            tag, x - impl_->mapGestureOriginX,
            y - impl_->mapGestureOriginY);
      impl_->mapGestureActive = false;
      impl_->dragActive = false;
      impl_->dragScrolling = false;
      impl_->pointerCaptureTag = 0;
      impl_->dragScrollSuppressed = false;
      return;
    }
    if (down)
      return; // a second down mid-gesture: single-pointer host
  }
  if (leftDown && isMapViewComponentName(target->getComponentName()) &&
      impl_->mapSessions != nullptr &&
      impl_->mapSessions->sessionFor(target->getTag()) != nullptr) {
    float rectX = 0, rectY = 0, rectW = 0, rectH = 0;
    if (impl_->delegate != nullptr)
      impl_->delegate->frameRectFor(
          target->getTag(), &rectX, &rectY, &rectW, &rectH);
    impl_->mapGestureActive = true;
    impl_->mapGestureTag = target->getTag();
    impl_->mapGestureMode = (ctrl || meta) ? 1 : alt ? 2 : 0;
    impl_->mapGestureAnchorX = impl_->mapGestureLastX = x;
    impl_->mapGestureAnchorY = impl_->mapGestureLastY = y;
    impl_->mapGestureOriginX = rectX;
    impl_->mapGestureOriginY = rectY;
    logLine(
        "FABRIC map gesture start (%.0f,%.0f) -> tag %d mode=%d", x, y,
        (int)target->getTag(), impl_->mapGestureMode);
    return;
  }

  // Fix 1 — pointer-drag scrolling: a drag past the threshold
  // scrolls the ScrollView under the pointer, content following
  // the finger (so the scroll delta is the negated pointer delta).
  // Below the threshold the gesture is a tap and nothing scrolls,
  // so a tap that wiggles a few pixels never jitters the list. The
  // touch events below still reach JS — Pressability deactivates
  // the press on a large move, so no spurious onPress fires.
  if (leftDown) {
    impl_->dragActive = true;
    impl_->dragScrolling = false;
    impl_->dragAnchorX = impl_->dragLastX = x;
    impl_->dragAnchorY = impl_->dragLastY = y;
    // Capture this target for the move/up stream (web/map downs
    // returned above and never reach here), and suppress
    // drag-scroll when the press landed on a slider-like control.
    impl_->pointerCaptureTag = target->getTag();
    impl_->dragScrollSuppressed =
        pathHasAdjustable(root, target->getTag()) ||
        isTextInputComponentName(target->getComponentName()) ||
        isSwitchComponentName(target->getComponentName());
    if (impl_->delegate &&
        isSwitchComponentName(target->getComponentName()))
      impl_->delegate->switchDrag(target->getTag(), 0, (float)x);
  } else if (move && impl_->dragActive && leftHeld) {
    if (impl_->delegate && impl_->pointerCaptureTag != 0)
      impl_->delegate->switchDrag(impl_->pointerCaptureTag, 1, (float)x);
    double stepX = x - impl_->dragLastX;
    double stepY = y - impl_->dragLastY;
    impl_->dragLastX = x;
    impl_->dragLastY = y;
    if (!impl_->dragScrolling && !impl_->dragScrollSuppressed) {
      double movedX = x - impl_->dragAnchorX;
      double movedY = y - impl_->dragAnchorY;
      if (movedX * movedX + movedY * movedY > 100.0) // 10px
        impl_->dragScrolling = true;
    }
    if (impl_->dragScrolling && !impl_->dragScrollSuppressed &&
        impl_->delegate)
      impl_->delegate->scrollAt(
          (float)x, (float)y, (float)-stepX, (float)-stepY);
  } else if (leftUp) {
    impl_->dragActive = false;
    impl_->dragScrolling = false;
    // pointerCaptureTag / dragScrollSuppressed clear after the
    // dispatch below, so the up itself still goes to the
    // captured target.
  }

  facebook::react::PointerEvent pointerEvent;
  pointerEvent.pointerId = 1;
  pointerEvent.pointerType = "mouse";
  pointerEvent.pressure = down ? 1.0f : 0.0f;
  pointerEvent.clientPoint =
      facebook::react::Point{(facebook::react::Float)x, (facebook::react::Float)y};
  pointerEvent.screenPoint = pointerEvent.clientPoint;
  // Target-relative (JS locationX/locationY), not {0,0} and not
  // the absolute page point.
  pointerEvent.offsetPoint =
      offsetPointFor(impl_->delegate.get(), target->getTag(), x, y);
  pointerEvent.width = 1;
  pointerEvent.height = 1;
  pointerEvent.tiltX = 0;
  pointerEvent.tiltY = 0;
  pointerEvent.detail = down ? 1 : 0;
  pointerEvent.buttons = impl_->mouseButtonsHeld;
  pointerEvent.tangentialPressure = 0;
  pointerEvent.twist = 0;
  pointerEvent.ctrlKey = ctrl;
  pointerEvent.shiftKey = shift;
  pointerEvent.altKey = alt;
  pointerEvent.metaKey = meta;
  pointerEvent.isPrimary = true;
  pointerEvent.button = move ? -1 : w3cButton;
  pointerEvent.timeStamp = facebook::react::HighResTimeStamp::now();

  // The processor's dispatch callback routes each pointer event type
  // to the target node's TouchEventEmitter, which is where the JS
  // event system receives it.
  auto dispatch = [](
                      const facebook::react::ShadowNode& targetNode,
                      const std::string& eventType,
                      facebook::react::ReactEventPriority /*priority*/,
                      const facebook::react::EventPayload& payload) {
    auto emitter = std::dynamic_pointer_cast<const facebook::react::TouchEventEmitter>(
        targetNode.getEventEmitter());
    if (!emitter)
      return;
    const auto& event = static_cast<const facebook::react::PointerEvent&>(payload);
    if (eventType == "topPointerDown")
      emitter->onPointerDown(event);
    else if (eventType == "topPointerUp")
      emitter->onPointerUp(event);
    else if (eventType == "topPointerMove")
      emitter->onPointerMove(event);
    else if (eventType == "topPointerEnter")
      emitter->onPointerEnter(event);
    else if (eventType == "topPointerLeave")
      emitter->onPointerLeave(event);
    else if (eventType == "topPointerOver")
      emitter->onPointerOver(event);
    else if (eventType == "topPointerOut")
      emitter->onPointerOut(event);
    else if (eventType == "topClick")
      emitter->onClick(event);
    else if (eventType == "topPointerCancel")
      emitter->onPointerCancel(event);
    // Unknown types are ignored: the processor only emits the types
    // above.
  };
  impl_->pointerEvents_.interceptPointerEvent(
      target, down ? "topPointerDown" : up ? "topPointerUp" : "topPointerMove",
      down || up ? facebook::react::ReactEventPriority::Discrete
                 : facebook::react::ReactEventPriority::Default,
      pointerEvent, dispatch, *uiManager);

  // Touch events: what the JS responder system runs on. A tap's
  // topTouchStart asks the target chain for a responder
  // (onStartShouldSetResponder — the Pressable claims it) and its
  // topTouchEnd releases it, which is what fires onPress → setState
  // → a new commit → a new mount → a new present. Pointer events
  // alone do not drive the responder system, and touch events alone
  // skip the processor's hover/responder bookkeeping — a real
  // platform sends both, so B1c sends both.
  // Touch synthesis is left-button only, and only while held: a
  // right/middle press or a hover move must not reach JS touch
  // recognisers as a tap/pan (it did — every right-click fired
  // onTouchStart, every hover move fired onTouchMove).
  auto touchEmitter = std::dynamic_pointer_cast<const facebook::react::TouchEventEmitter>(
      target->getEventEmitter());
  if (touchEmitter && (leftDown || leftUp || (move && leftHeld))) {
    facebook::react::Touch touch;
    touch.pagePoint =
        facebook::react::Point{(facebook::react::Float)x, (facebook::react::Float)y};
    touch.offsetPoint = pointerEvent.offsetPoint;
    touch.screenPoint = touch.pagePoint;
    touch.identifier = 1;
    touch.target = target->getTag();
    touch.timeStamp = facebook::react::HighResTimeStamp::now();
    facebook::react::TouchEvent touchEvent;
    // W3C Touch Events (and RN's own responder test): on touchend
    // the ended touch leaves `touches` and `targetTouches` — only
    // `changedTouches` carries it. The JS responder releases (and a
    // Pressable fires onPress) only when `noResponderTouches` sees an
    // empty `touches` list; sending the ended touch in `touches` made
    // the release never fire, so the tap dispatched (FABRIC pointer
    // down/up -> tag 14) but the counter never changed and no commit
    // followed. On down/move the touch is still active, so all three
    // lists carry it.
    if (up) {
      touchEvent.changedTouches = {touch};
    } else {
      touchEvent.touches = {touch};
      touchEvent.changedTouches = {touch};
      touchEvent.targetTouches = {touch};
    }
    if (leftDown)
      touchEmitter->onTouchStart(touchEvent);
    else if (leftUp)
      touchEmitter->onTouchEnd(touchEvent);
    else
      touchEmitter->onTouchMove(touchEvent);
  }
  // Core controls: Switch drag-to-toggle (Track A) — begin/move
  // above tracked the thumb; release settles by midpoint/flick
  // (a tap toggles) and fires onChange after the touch stream
  // so the JS responder settles first, as on iOS. A disabled
  // switch's switchDrag is a no-op.
  if (leftUp && impl_->delegate && impl_->pointerCaptureTag != 0 &&
      !impl_->dragScrolling)
    impl_->delegate->switchDrag(impl_->pointerCaptureTag, 2, (float)x);
  if (down || up)
    logLine("FABRIC pointer %s (%.0f,%.0f) -> tag %d", down ? "down" : "up", x, y,
            target->getTag());
  if (leftUp) {
    impl_->pointerCaptureTag = 0;
    impl_->dragScrollSuppressed = false;
  }
}

void FabricRuntime::dispatchTouch(const std::string& type, int id, double x,
                                  double y) {
  if (!impl_ || !impl_->scheduler)
    return;
  const bool down = type == "down";
  const bool up = type == "up";
  const bool cancel = type == "cancel";
  const bool move = type == "move";
  if (!down && !up && !cancel && !move)
    return;
  auto uiManager = impl_->scheduler->getUIManager();
  if (!uiManager)
    return;
  std::shared_ptr<const facebook::react::ShadowNode> root;
  uiManager->getShadowTreeRegistry().visit(
      1, [&root](const facebook::react::ShadowTree& shadowTree) {
        root = shadowTree.getCurrentRevision().rootShadowNode;
      });
  if (!root)
    return;

  const bool firstFinger = down && impl_->touchPoints.empty();
  if (firstFinger) {
    // Resolve the target exactly like dispatchPointer: mount
    // hit-test in painted coordinates, findNodeAtPoint fallback,
    // then up to the nearest non-text ancestor.
    std::shared_ptr<const facebook::react::ShadowNode> target;
    if (impl_->delegate) {
      facebook::react::Tag hitTag = impl_->delegate->hitTest((float)x, (float)y);
      if (hitTag != 0)
        target = findNodeByTag(root, hitTag);
    }
    if (!target) {
      target = uiManager->findNodeAtPoint(
          root,
          facebook::react::Point{(facebook::react::Float)x,
                                 (facebook::react::Float)y});
    }
    if (!target)
      return;
    std::vector<std::shared_ptr<const facebook::react::ShadowNode>> path;
    if (findPathToTag(root, target->getTag(), path)) {
      for (auto it = path.rbegin(); it != path.rend(); ++it) {
        if (!isTextLeaf(**it)) {
          target = *it;
          break;
        }
      }
    }
    // Slider-drag fix: a first finger on a slider-like control
    // suppresses drag-scroll for the whole touch stream (the
    // touch target is already captured in touchTargetTag below).
    impl_->dragScrollSuppressed =
        pathHasAdjustable(root, target->getTag());
    impl_->touchTargetTag = target->getTag();
    impl_->touchPrimaryId = id;
    impl_->touchRoutedToPointer = false;
    // Map/web surfaces own their pointer stream host-side; a
    // finger on one routes through dispatchPointer (single-finger
    // pan/tap exactly like the mouse) and later fingers are
    // ignored until the stream ends. Two-finger map pinch is a
    // follow-up on the session transforms, not faked here.
    if (isMapViewComponentName(target->getComponentName()) ||
        isWebViewComponentName(target->getComponentName()) ||
        (impl_->delegate &&
         impl_->delegate->drawerGestureTagAt((float)x, (float)y) != 0)) {
      // Drawer edge/scrim fingers route the same way (Track 4):
      // dispatchPointer's drawer claim owns the stream.
      impl_->touchRoutedToPointer = true;
    }
    if (isTextInputComponentName(target->getComponentName())) {
      focusTextInput(*impl_, target->getTag());
    } else {
      blurFocusedTextInput(*impl_);
    }
    impl_->dragActive = true;
    impl_->dragScrolling = false;
    impl_->dragAnchorX = impl_->dragLastX = x;
    impl_->dragAnchorY = impl_->dragLastY = y;
  }
  if (impl_->touchRoutedToPointer) {
    if (id == impl_->touchPrimaryId) {
      dispatchPointer(down ? "button" : up || cancel ? "button" : "motion", x,
                      y, /*button=*/272, down, false, false, false, false);
    }
    if (down)
      impl_->touchPoints[id] = {x, y};
    else if (up || cancel)
      impl_->touchPoints.erase(id);
    else
      impl_->touchPoints[id] = {x, y};
    if (impl_->touchPoints.empty()) {
      impl_->touchTargetTag = 0;
      impl_->touchPrimaryId = -1;
      impl_->touchRoutedToPointer = false;
      impl_->dragScrollSuppressed = false;
    }
    return;
  }
  if (!down && impl_->touchPoints.find(id) == impl_->touchPoints.end())
    return;  // stray move/up for a point we never saw go down

  // Apply the change, then build the event: touches/targetTouches
  // carry the active set AFTER the change (an ended finger leaves
  // both, per W3C/RN responder rules), changedTouches the point
  // that changed.
  if (down || move)
    impl_->touchPoints[id] = {x, y};
  else
    impl_->touchPoints.erase(id);

  // Single-finger drag-scroll, the mouse Fix 1 shape. A second
  // finger ends scroll ownership: that stream is a pinch.
  if (move && id == impl_->touchPrimaryId &&
      impl_->touchPoints.size() == 1 && impl_->dragActive) {
    double stepX = x - impl_->dragLastX;
    double stepY = y - impl_->dragLastY;
    impl_->dragLastX = x;
    impl_->dragLastY = y;
    if (!impl_->dragScrolling && !impl_->dragScrollSuppressed) {
      double movedX = x - impl_->dragAnchorX;
      double movedY = y - impl_->dragAnchorY;
      if (movedX * movedX + movedY * movedY > 100.0)
        impl_->dragScrolling = true;
    }
    if (impl_->dragScrolling && !impl_->dragScrollSuppressed &&
        impl_->delegate)
      impl_->delegate->scrollAt((float)x, (float)y, (float)-stepX,
                                (float)-stepY);
  }

  auto target = findNodeByTag(root, impl_->touchTargetTag);
  if (!target) {
    if (impl_->touchPoints.empty()) {
      impl_->touchTargetTag = 0;
      impl_->touchPrimaryId = -1;
      impl_->dragActive = false;
      impl_->dragScrolling = false;
      impl_->dragScrollSuppressed = false;
    }
    return;
  }
  // Every point in the stream reports locationX/locationY
  // relative to the captured touch target's frame (not the
  // absolute page point — see offsetPointFor).
  float touchRectX = 0, touchRectY = 0, touchRectW = 0, touchRectH = 0;
  const bool touchRectKnown =
      impl_->delegate != nullptr &&
      impl_->delegate->frameRectFor(impl_->touchTargetTag, &touchRectX,
                                    &touchRectY, &touchRectW, &touchRectH);
  auto makeTouch = [&](int touchId, double tx, double ty) {
    facebook::react::Touch touch;
    touch.pagePoint =
        facebook::react::Point{(facebook::react::Float)tx,
                               (facebook::react::Float)ty};
    touch.offsetPoint =
        touchRectKnown
            ? facebook::react::Point{
                  (facebook::react::Float)(tx - touchRectX),
                  (facebook::react::Float)(ty - touchRectY)}
            : touch.pagePoint;
    touch.screenPoint = touch.pagePoint;
    // Identifier space: mouse synthesis uses 1; fingers get id+2
    // so a simultaneous mouse press never collides with a finger.
    touch.identifier = touchId + 2;
    touch.target = impl_->touchTargetTag;
    touch.timeStamp = facebook::react::HighResTimeStamp::now();
    return touch;
  };
  facebook::react::TouchEvent touchEvent;
  for (const auto& [pointId, point] : impl_->touchPoints) {
    touchEvent.touches.insert(makeTouch(pointId, point.first, point.second));
  }
  touchEvent.targetTouches = touchEvent.touches;
  touchEvent.changedTouches = {makeTouch(id, x, y)};

  auto touchEmitter =
      std::dynamic_pointer_cast<const facebook::react::TouchEventEmitter>(
          target->getEventEmitter());
  if (touchEmitter) {
    if (down)
      touchEmitter->onTouchStart(touchEvent);
    else if (up)
      touchEmitter->onTouchEnd(touchEvent);
    else if (cancel)
      touchEmitter->onTouchCancel(touchEvent);
    else
      touchEmitter->onTouchMove(touchEvent);
  }
  if (down || up || cancel)
    logLine("FABRIC touch %s id=%d (%.0f,%.0f) -> tag %d active=%zu",
            type.c_str(), id, x, y, (int)impl_->touchTargetTag,
            impl_->touchPoints.size());
  if (impl_->touchPoints.empty()) {
    impl_->touchTargetTag = 0;
    impl_->touchPrimaryId = -1;
    impl_->dragActive = false;
    impl_->dragScrolling = false;
    impl_->dragScrollSuppressed = false;
  }
}

void FabricRuntime::dispatchScroll(double x, double y, double dx, double dy) {
  if (!impl_ || !impl_->delegate)
    return;
  // Sevyn Browser: the wheel over a web view scrolls the page
  // (the daemon's scroll input at view-local coordinates)
  // instead of scrolling an enclosing ScrollView — the page
  // owns the gesture under its frame, chrome over it resolves
  // to its own tag. The scroll feed carries no modifiers, so
  // the last pointer/key snapshot rides along (Ctrl-wheel).
  if (impl_->webSessions != nullptr && impl_->scheduler != nullptr) {
    const facebook::react::Tag hitTag =
        impl_->delegate->hitTest((float)x, (float)y);
    if (hitTag != 0) {
      std::shared_ptr<const facebook::react::ShadowNode> root;
      impl_->scheduler->getUIManager()->getShadowTreeRegistry().visit(
          1, [&root](const facebook::react::ShadowTree& shadowTree) {
            root = shadowTree.getCurrentRevision().rootShadowNode;
          });
      auto node = root != nullptr ? findNodeByTag(root, hitTag) : nullptr;
      if (node != nullptr &&
          isWebViewComponentName(node->getComponentName()) &&
          impl_->webSessions->sessionFor(hitTag) != nullptr) {
        float rectX = 0, rectY = 0, rectW = 0, rectH = 0;
        impl_->delegate->frameRectFor(hitTag, &rectX, &rectY, &rectW, &rectH);
        if (impl_->webSessions->scroll(
                hitTag, x - rectX, y - rectY, dx, dy, impl_->lastShift,
                impl_->lastCtrl, impl_->lastAlt, impl_->lastMeta))
          logLine(
              "FABRIC web scroll (%.0f,%.0f) d(%.0f,%.0f) -> tag %d", x, y,
              dx, dy, (int)hitTag);
        return;
      }
    }
  }
  // Sevyn Maps S5: the wheel over a map zooms around the pointer
  // (scroll up = in, the desktop map convention) instead of
  // scrolling an enclosing ScrollView — the map owns the gesture
  // under its frame, chrome over it resolves to its own tag.
  if (impl_->mapSessions != nullptr && impl_->scheduler != nullptr) {
    const facebook::react::Tag hitTag =
        impl_->delegate->hitTest((float)x, (float)y);
    if (hitTag != 0) {
      std::shared_ptr<const facebook::react::ShadowNode> root;
      impl_->scheduler->getUIManager()->getShadowTreeRegistry().visit(
          1, [&root](const facebook::react::ShadowTree& shadowTree) {
            root = shadowTree.getCurrentRevision().rootShadowNode;
          });
      auto node = root != nullptr ? findNodeByTag(root, hitTag) : nullptr;
      if (node != nullptr &&
          isMapViewComponentName(node->getComponentName()) &&
          impl_->mapSessions->sessionFor(hitTag) != nullptr) {
        float rectX = 0, rectY = 0, rectW = 0, rectH = 0;
        impl_->delegate->frameRectFor(hitTag, &rectX, &rectY, &rectW, &rectH);
        // dy is a content-offset delta (dy > 0 = scroll down =
        // zoom out). The scale is exponential so equal wheel
        // steps multiply the zoom equally at every level.
        const double scale = std::exp(-dy * 0.002);
        if (impl_->mapSessions->gestureZoom(
                hitTag, scale, x - rectX, y - rectY))
          logLine(
              "FABRIC map zoom (%.0f,%.0f) dy=%.0f scale=%.3f -> tag %d", x, y,
              dy, scale, (int)hitTag);
        return;
      }
    }
  }
  if (impl_->delegate->scrollAt((float)x, (float)y, (float)dx, (float)dy))
    logLine("FABRIC scroll (%.0f,%.0f) d(%.0f,%.0f)", x, y, dx, dy);
}

void FabricRuntime::tickMaps() {
  if (!impl_ || impl_->mapSessions == nullptr)
    return;
  // One coalesced frame per dirty map; re-present so the MapFrame
  // op's pixels follow headless too (on Wayland, S4's
  // seq-advance repaint would catch it either way).
  if (impl_->mapSessions->tick() && impl_->delegate)
    impl_->delegate->represent();
}

void FabricRuntime::resizeSurface(int width, int height) {
  using namespace facebook::react;
  if (!impl_ || !impl_->surfaceHandler)
    return;
  impl_->width = width;
  impl_->height = height;
  setModalSurfaceSize((float)width, (float)height);
  try {
    // Same constraints the constructor applies once: the root IS the
    // surface, so pin its minimum to the surface size so Yoga measures
    // it EXACTLY, not AT_MOST (a zero minimum shrank the root to its
    // content width). On a surface that is not Running yet this only
    // stores the constraints, which start() then uses; on a Running
    // surface it commits a cloned root and Yoga re-lays out.
    LayoutConstraints constraints;
    constraints.minimumSize = Size{.width = (Float)width, .height = (Float)height};
    constraints.maximumSize = Size{.width = (Float)width, .height = (Float)height};
    constraints.layoutDirection = impl_->layoutRtl
        ? LayoutDirection::RightToLeft
        : LayoutDirection::LeftToRight;
    LayoutContext layoutContext;
    layoutContext.pointScaleFactor = 1.0;
    impl_->surfaceHandler->constraintLayout(constraints, layoutContext);
  } catch (...) {
    // A failed re-layout must not take the host down: the old layout
    // stays painted (the pre-fix behaviour) and the failure is logged.
    logLine("HOST Fabric resizeSurface %dx%d failed", width, height);
  }
}

void FabricRuntime::setLayoutDirectionRtl(bool rtl) {
  if (!impl_ || impl_->layoutRtl == rtl)
    return;
  impl_->layoutRtl = rtl;
  if (impl_->width > 0 && impl_->height > 0)
    resizeSurface(impl_->width, impl_->height);
}

bool FabricRuntime::dispatchKey(
    uint32_t key, bool pressed, bool shift, bool ctrl, bool alt, bool meta) {
  if (!impl_ || !impl_->scheduler)
    return false;
  impl_->lastShift = shift;
  impl_->lastCtrl = ctrl;
  impl_->lastAlt = alt;
  impl_->lastMeta = meta;
  // Native Modal: Escape is the back button — topmost modal gets
  // onRequestClose and consumes the key.
  if (pressed && key == 1 && impl_->delegate &&
      impl_->delegate->requestCloseTopModal())
    return true;
  // Sevyn Browser: a focused web view owns the keyboard — both
  // key-down and key-up forward to the page (keycode = evdev + 8,
  // the XKB hardware code; keyval = the keysym). A focused
  // TextInput wins when both somehow hold focus (a JS focus
  // command can focus a field without a pointer down blurring
  // the page first): the field is the visible typing target.
  const bool textInputFocused =
      impl_->textInputSessions != nullptr &&
      impl_->textInputSessions->focusedTag().has_value();
  if (!textInputFocused && impl_->webFocusedTag != 0 &&
      impl_->webSessions != nullptr) {
    if (impl_->webSessions->sessionFor(impl_->webFocusedTag) == nullptr) {
      impl_->webFocusedTag = 0; // unmounted while focused
    } else {
      impl_->webSessions->key(
          impl_->webFocusedTag, pressed, key + 8,
          keysymForEvdev(key, shift), shift, ctrl, alt, meta);
      return true;
    }
  }
  handleTextInputKey(*impl_, key, pressed, shift, ctrl, alt, meta);
  // Consumed iff a TextInput holds focus (it owns arrows/typing;
  // key-up too, so releases never leak to the app mid-type).
  // Otherwise the host delivers to Sevyn.onKey (arrow keys).
  return textInputFocused;
}

void FabricRuntime::startSurface(facebook::jsi::Runtime& runtime) {
  if (!impl_ || impl_->surfaceStarted)
    return;
  // Pre-check, outside Meta's noexcept functions: if the bundle never
  // installed RN$AppRegistry (it never imported react-native), fail
  // with a catchable error instead of std::terminate inside
  // UIManager::startSurface.
  auto registry = runtime.global().getProperty(runtime, "RN$AppRegistry");
  if (!registry.isObject()) {
    throw std::runtime_error(
        "FabricRuntime::startSurface failed. RN$AppRegistry was not "
        "installed — the bundle never ran AppRegistry (it does not "
        "import react-native).");
  }
  impl_->surfaceHandler->start();
  impl_->surfaceStarted = true;
  logLine("SEVYN_FABRIC_BOOTSTRAP surface=1 module=%s size=%dx%d",
          impl_->moduleName.c_str(), impl_->width, impl_->height);
}

// Link anchor (see sevyn-fabric.h): a strong symbol in the same object
// as createFabricRuntime, so extracting it also defines the weak entry
// point. The call itself is the reference; the function does nothing.
void fabricLinkAnchor() {}

std::unique_ptr<FabricRuntime> createFabricRuntime(
    facebook::jsi::Runtime& runtime, int width, int height, const std::string& moduleName) {
  return std::make_unique<FabricRuntime>(runtime, width, height, moduleName);
}

} // namespace sevyn::fabric
