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
#include <queue>
#include <unordered_map>

#include <jsi/jsi.h>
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
#include <react/renderer/components/view/PointerEvent.h>
#include <react/renderer/components/view/Touch.h>
#include <react/renderer/components/view/TouchEvent.h>
#include <react/renderer/components/view/TouchEventEmitter.h>
#include <react/renderer/components/view/ViewComponentDescriptor.h>
#include <react/renderer/core/EventDispatcher.h>
#include <react/renderer/core/ReactEventPriority.h>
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

#include "common.h"
#include "sevyn-event-beat.h"
#include "sevyn-frame-clock.h"
#include "sevyn-image-manager.h"
#include "sevyn-scheduler-delegate.h"
#include "sevyn-text-layout-manager.h"

namespace sevyn::fabric {

namespace {

// The component registry factory: Meta's ConcreteComponentDescriptors,
// as-is (DESIGN.md §1.4). TextInput is DELIBERATELY absent: RN 0.88.1
// has no cross-platform TextInput descriptor (only AndroidTextInput
// and iOS TextInput exist) — a SevynOS TextInput descriptor (or a
// platform-variant decision) is owed. The hello-world bundle does not
// use TextInput, so the gate is unaffected. Recorded in the PR.
facebook::react::ComponentDescriptorRegistry::Shared makeRegistry(
    const facebook::react::EventDispatcher::Weak& eventDispatcher,
    const std::shared_ptr<const facebook::react::ContextContainer>& contextContainer) {
  using namespace facebook::react;
  ComponentDescriptorProviderRegistry providerRegistry;
  providerRegistry.add(concreteComponentDescriptorProvider<RootComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<ViewComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<ScrollViewComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<ParagraphComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<TextComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<RawTextComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<ImageComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<ModalHostViewComponentDescriptor>());
  providerRegistry.add(concreteComponentDescriptorProvider<SafeAreaViewComponentDescriptor>());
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
  std::unique_ptr<SevynSchedulerDelegate> delegate;
  std::unique_ptr<facebook::react::Scheduler> scheduler;
  std::unique_ptr<facebook::react::SurfaceHandler> surfaceHandler;
  // Meta's pointer-event processor (B1c): hover + pointer-event
  // bookkeeping for the raw pointer feed. It keeps its own active-
  // pointer state across down/move/up, so it lives here, not on the
  // stack of one dispatch call.
  facebook::react::PointerEventsProcessor pointerEvents_;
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

FabricRuntime::FabricRuntime(
    facebook::jsi::Runtime& runtime, int width, int height, const std::string& moduleName)
    : impl_(std::make_unique<Impl>()) {
  using namespace facebook::react;
  impl_->width = width;
  impl_->height = height;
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
  impl_->delegate =
      std::make_unique<SevynSchedulerDelegate>(impl_->textLayoutManager);
  impl_->scheduler = std::make_unique<Scheduler>(toolbox, nullptr, impl_->delegate.get());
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
  constraints.layoutDirection = LayoutDirection::LeftToRight;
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
  if (impl_ && impl_->eventBeat != nullptr)
    impl_->eventBeat->induceBeat();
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

void FabricRuntime::setPresentCallback(PresentCallback callback) {
  if (impl_ && impl_->delegate)
    impl_->delegate->setPresentCallback(std::move(callback));
}

void FabricRuntime::dispatchPointer(
    const std::string& type, double x, double y, uint32_t button, bool pressed) {
  if (!impl_ || !impl_->scheduler)
    return;
  bool down = (type == "button" && pressed) || type == "down";
  bool up = (type == "button" && !pressed) || type == "up";
  bool move = type == "motion" || type == "move";
  if (!down && !up && !move)
    return; // "enter" / "leave": press-only scope (B1c).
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
  // Meta's own hit-testing: the deepest touch target at the point.
  // (The §8 open question, answered by the build: there is NO
  // raw-position entry point into PointerEventsProcessor — its public
  // feed takes a pre-resolved target. So the host resolves the target
  // with Meta's findNodeAtPoint and the processor does the rest. The
  // fallback — host hit-test + direct EventDispatcher dispatch — was
  // NOT needed; the processor path below is the straight feed with
  // the target resolved first.)
  auto target = uiManager->findNodeAtPoint(
      root, facebook::react::Point{(facebook::react::Float)x, (facebook::react::Float)y});
  if (!target)
    return;

  // Resolve the hit to the nearest View: findNodeAtPoint returns the
  // deepest node, which for a tap on a button label is the Paragraph
  // inside the Pressable — and the responder system negotiates from
  // the target, so a text leaf never claims the press and onPress
  // never fires (the m9 tap ran: down/up dispatched to tag 12, no
  // commit followed). A real platform hit-tests to the View, not the
  // text leaf, so walk up to the nearest non-text ancestor (the
  // Pressable) before dispatching.
  {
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

  facebook::react::PointerEvent pointerEvent;
  pointerEvent.pointerId = 1;
  pointerEvent.pointerType = "mouse";
  pointerEvent.pressure = down ? 1.0f : 0.0f;
  pointerEvent.clientPoint =
      facebook::react::Point{(facebook::react::Float)x, (facebook::react::Float)y};
  pointerEvent.screenPoint = pointerEvent.clientPoint;
  pointerEvent.offsetPoint = facebook::react::Point{0, 0};
  pointerEvent.width = 1;
  pointerEvent.height = 1;
  pointerEvent.tiltX = 0;
  pointerEvent.tiltY = 0;
  pointerEvent.detail = down ? 1 : 0;
  pointerEvent.buttons = down ? 1 : 0;
  pointerEvent.tangentialPressure = 0;
  pointerEvent.twist = 0;
  pointerEvent.ctrlKey = false;
  pointerEvent.shiftKey = false;
  pointerEvent.altKey = false;
  pointerEvent.metaKey = false;
  pointerEvent.isPrimary = true;
  pointerEvent.button = (int)button;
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
  auto touchEmitter = std::dynamic_pointer_cast<const facebook::react::TouchEventEmitter>(
      target->getEventEmitter());
  if (touchEmitter) {
    facebook::react::Touch touch;
    touch.pagePoint =
        facebook::react::Point{(facebook::react::Float)x, (facebook::react::Float)y};
    touch.offsetPoint = touch.pagePoint;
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
    if (down)
      touchEmitter->onTouchStart(touchEvent);
    else if (up)
      touchEmitter->onTouchEnd(touchEvent);
    else
      touchEmitter->onTouchMove(touchEvent);
  }
  if (down || up)
    logLine("FABRIC pointer %s (%.0f,%.0f) -> tag %d", down ? "down" : "up", x, y,
            target->getTag());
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
