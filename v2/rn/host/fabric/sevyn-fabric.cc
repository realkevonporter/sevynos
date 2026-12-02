// SevynOS v2 B1b — Fabric runtime bootstrap (see sevyn-fabric.h).
//
// One app = one FabricRuntime = one sevyn-rn-host process. The
// bootstrap, in order:
//   1. ContextContainer + the SevynOS TextLayoutManager (registered
//      under "TextLayoutManager"; the Paragraph descriptor reads it
//      from the container — if it is absent the Paragraph falls back
//      to a stub that measures 0).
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
#include <react/renderer/components/view/ViewComponentDescriptor.h>
#include <react/renderer/core/EventDispatcher.h>
#include <react/renderer/runtimescheduler/RuntimeScheduler.h>
#include <react/renderer/runtimescheduler/RuntimeSchedulerBinding.h>
#include <react/renderer/scheduler/Scheduler.h>
#include <react/renderer/scheduler/SchedulerToolbox.h>
#include <react/renderer/scheduler/SurfaceHandler.h>
#include <react/renderer/uimanager/UIManagerBinding.h>
#include <react/utils/ContextContainer.h>

#include "common.h"
#include "sevyn-event-beat.h"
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
  std::unique_ptr<SevynSchedulerDelegate> delegate;
  std::unique_ptr<facebook::react::Scheduler> scheduler;
  std::unique_ptr<facebook::react::SurfaceHandler> surfaceHandler;
  // The beat the Scheduler created via the toolbox factory (owned by
  // the Scheduler; a non-owning pointer, valid while the Scheduler
  // lives).
  SevynEventBeat* eventBeat = nullptr;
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
  // A callFunctionOnModule accessor is B1c/B2 work, if event dispatch
  // needs native -> JS calls.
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

  // 2. RuntimeExecutor + RuntimeScheduler + its JS binding. The
  // executor is immediate-invoke: all Fabric work happens on the
  // host's JS thread (the host runs JS on its own thread), so there
  // is no queue and no cross-thread hop.
  RuntimeExecutor runtimeExecutor = [&runtime](std::function<void(facebook::jsi::Runtime&)>&& callback) {
    callback(runtime);
  };
  impl_->runtimeScheduler = std::make_shared<RuntimeScheduler>(runtimeExecutor);
  impl_->contextContainer->insert(
      RuntimeSchedulerKey, std::weak_ptr<RuntimeScheduler>(impl_->runtimeScheduler));
  impl_->runtimeSchedulerBinding =
      RuntimeSchedulerBinding::createAndInstallIfNeeded(runtime, impl_->runtimeScheduler);

  // 3. SchedulerToolbox + Scheduler + UIManagerBinding.
  SchedulerToolbox toolbox;
  toolbox.contextContainer = impl_->contextContainer;
  toolbox.componentRegistryFactory = &makeRegistry;
  toolbox.runtimeExecutor = runtimeExecutor;
  toolbox.eventBeatFactory = [impl = impl_.get()](std::shared_ptr<EventBeat::OwnerBox> ownerBox) {
    auto beat = std::make_unique<SevynEventBeat>(std::move(ownerBox), *impl->runtimeScheduler);
    impl->eventBeat = beat.get();
    return beat;
  };
  // commitHooks: empty. animationChoreographer: null
  // (useSharedAnimatedBackend() defaults false, so it is never used).
  impl_->delegate = std::make_unique<SevynSchedulerDelegate>();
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
  constraints.minimumSize = Size{.width = 0, .height = 0};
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
