// SevynOS v2 B1b — Fabric runtime bootstrap (public API for sevyn-rn-host.cc).
//
// This header is the ONLY Fabric-facing header the host includes. It is a
// pimpl: it declares no Fabric type, includes no Fabric header, and uses
// only standard types — so sevyn-rn-host.cc compiles without any Fabric
// include dir and without C++20 (the Fabric headers need both; the
// fabric/*.cc sources are built by the Fabric CMake target, which has
// them). The implementation lives in sevyn-fabric.cc.
//
// WEAK LINK (read before changing): the bootstrap + the runtime's
// methods are declared __attribute__((weak)). The strong definitions
// live in libfabric.a (the `sevyn_fabric` CMake target, merged into
// libfabric.a by build-fabric.sh). build-host.sh links libfabric.a, so
// a host built by it gets the strong definitions. The 12 inline
// host-compile blocks in v2/image/ do NOT link libfabric.a (and do not
// build fabric) — for those builds the weak symbols resolve to null and
// the host fails loudly if a fabric bundle is requested ("fabric runtime
// not linked into this host build"). B1c wires the m9 inline block to
// link libfabric.a when the m9 Fabric check lands. Do NOT call a
// FabricRuntime method without first proving createFabricRuntime is
// non-null: a FabricRuntime only ever exists when the library was
// linked, so its methods are only ever invoked on a real object.
// Destroying a null unique_ptr<FabricRuntime> is safe (delete nullptr
// short-circuits before the weak destructor is invoked).
#pragma once

#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "common.h"

// Forward-declare the Hermes JSI runtime. This MUST live in
// `facebook::jsi`, not a top-level `jsi`: the real type is
// `facebook::jsi::Runtime`, and sevyn-rn-host.cc has `using namespace
// facebook;` — a top-level `namespace jsi` makes unqualified
// `jsi::...` ambiguous between `::jsi` and `facebook::jsi`, and the
// header would then declare createFabricRuntime taking a different
// type than the host passes (host-compile error: "reference to 'jsi'
// is ambiguous", sevyn-rn-host.cc:70).
namespace facebook::jsi {
class Runtime;
} // namespace facebook::jsi

namespace sevyn::fabric {

// The host's present path, called per commit with the DrawOp list the
// mount produced and the present background: the host rebuilds its
// hit-test list from the ops, dumps/logs them headless, or presents
// them on the Wayland surface — the same path the reconciler's
// Sevyn.present uses.
using PresentCallback = std::function<void(const std::vector<sevyn::DrawOp>&, uint32_t)>;

// Owns one Fabric runtime: the Scheduler (+ its UIManager), the
// SurfaceHandler for the single root surface, the RuntimeScheduler, the
// ContextContainer (with the SevynOS TextLayoutManager registered), the
// SchedulerDelegate (with the SevynMount), and the EventBeat. One app =
// one FabricRuntime = one sevyn-rn-host process. Lives for the app's
// lifetime; destroy it before the Hermes runtime (the Scheduler holds
// a RuntimeExecutor that calls into the runtime).
class FabricRuntime {
 public:
  // Constructs the runtime (ContextContainer, RuntimeScheduler,
  // Scheduler, UIManagerBinding, the single root surface, registered
  // but NOT started). Must be called on the JS thread, before the bundle
  // is evaluated; call startSurface() after the bundle evaluates. The
  // constructor is NOT weak — the host never calls it directly, only
  // via createFabricRuntime (which is weak and null-checked).
  FabricRuntime(facebook::jsi::Runtime& runtime, int width, int height, const std::string& moduleName);
  __attribute__((weak)) ~FabricRuntime();

  FabricRuntime(const FabricRuntime&) = delete;
  FabricRuntime& operator=(const FabricRuntime&) = delete;
  FabricRuntime(FabricRuntime&&) = delete;
  FabricRuntime& operator=(FabricRuntime&&) = delete;

  // Start the single root surface (SurfaceHandler::start ->
  // UIManager::startSurface -> AppRegistryBinding::startSurface ->
  // the bundle's runApplication). Must be called on the JS thread
  // AFTER the bundle is evaluated: startSurface reads the
  // RN$AppRegistry JS global, which only the bundle installs
  // (AppRegistry.js: `global.RN$AppRegistry = AppRegistry`). Calling
  // it before the bundle runs aborts the process — the throw crosses
  // Meta's noexcept functions (SurfaceHandler::start,
  // UIManager::startSurface), so it terminates instead of reaching
  // the host's catch. Safe to call once; a second call is a no-op.
  __attribute__((weak)) void startSurface(facebook::jsi::Runtime& runtime);

  // Induce one event beat (flush any queued Fabric events). Called by
  // the host's main loop each tick; a no-op when no beat was requested.
  __attribute__((weak)) void induceBeat();

  // Drain the deferred RuntimeExecutor queue: run every event-loop
  // callback the executor posted since the last drain. Called by
  // the host's main loop each tick; a no-op when the queue is
  // empty. See the executor in sevyn-fabric.cc for why the
  // executor defers instead of invoking immediately.
  __attribute__((weak)) void drainExecutorQueue(facebook::jsi::Runtime& runtime);

  // Tick the frame clock with one presented frame (B1e). Called by the
  // host at the end of its present path (RnHost::doPresent), once per
  // presented frame, with the present timestamp in steady-clock
  // milliseconds (the host's nowMs()). The clock forwards the tick to
  // the attached animation backend only while resumed, so a present
  // with no animation running is a cheap timestamp record. A no-op
  // when no backend is attached (until W5 wires one).
  __attribute__((weak)) void onFramePresented(double timestampMs);

  // Set the present callback the SchedulerDelegate calls per commit
  // with the mount's DrawOp list. Must be called after creation,
  // before the first commit presents (the host sets it right after
  // createFabricRuntime returns); until then the delegate applies the
  // mount but presents nothing.
  __attribute__((weak)) void setPresentCallback(PresentCallback callback);

  // Feed one raw Genesis pointer event to Fabric (B1c, press only).
  // `type` is the host's pointer type ("button" / "motion" from
  // Wayland, "down" / "up" / "move" from a headless input file);
  // `button` is the button number, `pressed` whether it is held.
  // The target is resolved with Meta's own hit-testing
  // (UIManager::findNodeAtPoint on the current shadow tree), then the
  // event goes through PointerEventsProcessor (hover + pointer
  // events) AND the target's TouchEventEmitter (topTouchStart/End —
  // what the JS responder system, and Pressable's onPress, run on).
  // "enter" / "leave" are ignored (press-only scope). Runs on the JS
  // thread; throws nothing the host does not catch.
  __attribute__((weak)) void dispatchPointer(
      const std::string& type, double x, double y, uint32_t button, bool pressed);

  // Feed one raw Genesis keyboard event to Fabric (W6 TextInput).
  // `key` is the Linux evdev keycode (linux/input-event-codes.h);
  // `pressed` is key-down (key-up carries no text and is ignored);
  // the booleans are the modifier state at the event. Only the
  // focused TextInput consumes the key (typing, Backspace/Delete,
  // arrows/Home/End, Enter to submit); with no field focused the
  // call is a no-op. Ctrl/Alt/Meta suppress typing (shortcuts are
  // a gap — see sevyn-text-input.h). Runs on the JS thread; throws
  // nothing the host does not catch.
  __attribute__((weak)) void dispatchKey(
      uint32_t key, bool pressed, bool shift, bool ctrl, bool alt, bool meta);

  // W6 TextInput: the anonymous-namespace helpers in sevyn-fabric.cc
  // take Impl& (focus/blur/key/command). The forward declaration must
  // be public for them to name the type. The pimpl is preserved:
  // impl_ stays private, and Impl is only ever defined in the .cc, so
  // no Fabric type leaks through this header.
  struct Impl;

 private:
  std::unique_ptr<Impl> impl_;
};

// Create + start the Fabric runtime for one surface, and install the
// UIManagerBinding + RuntimeSchedulerBinding and the callable-module
// registry (global.RN$registerCallableModule) into the Hermes runtime.
// Must be called on the JS thread, before the bundle is evaluated. The
// surface is started separately, after the bundle is evaluated, by
// startSurface() — starting it here would invoke the bundle's
// runApplication before the bundle has run.
// `moduleName` is the component name the entry registers with
// AppRegistry (the app's manifest id). `width`/`height` are the surface
// size in logical pixels. Returns nullptr only when the weak symbol is
// unresolved (the host was built without libfabric.a) — the caller
// logs and fails loudly in that case; it never proceeds as reconciler.
__attribute__((weak)) std::unique_ptr<FabricRuntime> createFabricRuntime(
    facebook::jsi::Runtime& runtime,
    int width,
    int height,
    const std::string& moduleName);

// Link anchor: a STRONG (non-weak) symbol defined in libfabric.a.
// GNU ld extracts members from a static archive only to satisfy strong
// undefined references — a weak reference to createFabricRuntime never
// pulls sevyn-fabric.cc.o out of the archive, so the weak symbol stays
// null even though libfabric.a is on the link line. The host calls this
// (under SEVYN_HAVE_FABRIC, defined by build-host.sh) before the null
// check, forcing the extraction. Inline image builds do not define
// SEVYN_HAVE_FABRIC and never reference it, so their weak symbols still
// resolve to null as designed.
void fabricLinkAnchor();

} // namespace sevyn::fabric
