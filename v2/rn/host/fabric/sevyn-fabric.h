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
// jsi.h is a Hermes header, not a Fabric header: getTurboModule
// returns jsi::Value by value, so the header needs the complete
// type. The host already includes jsi.h, so no new include dir.
#include <jsi/jsi.h>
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

  // SafeAreaView insets from the host window mode (Track F):
  // forwarded to the mount, which pads SafeAreaView children.
  __attribute__((weak)) void setSafeAreaInsets(
      float top, float right, float bottom, float left);

  // Drain the deferred RuntimeExecutor queue: run every event-loop
  // callback the executor posted since the last drain. Called by
  // the host's main loop each tick; a no-op when the queue is
  // empty. See the executor in sevyn-fabric.cc for why the
  // executor defers instead of invoking immediately.
  __attribute__((weak)) void drainExecutorQueue(facebook::jsi::Runtime& runtime);

  // Tick the frame clock with one presented frame (B1e). Called by the
  // host at the end of its present path (RnHost::doPresent), once per
  // presented frame, with the present timestamp in steady-clock
  // milliseconds (the host's nowMs()). W5: the clock RECORDS the frame
  // only — it forwards nothing synchronously (a commit fired from
  // inside the present call would recurse the commit path; see
  // sevyn-frame-clock.h). The recorded frames are delivered by
  // drainAnimationFrames below. A no-op when no backend is attached.
  __attribute__((weak)) void onFramePresented(double timestampMs);

  // Deliver one animation frame to the backend (W5). Called by the
  // host's main loop each tick, next to induceBeat(). Forwards the
  // LATEST present timestamp recorded since the last tick (coalesced
  // — a FIFO of presents made post-scroll animations crawl on stale
  // timestamps; see sevyn-frame-scheduler.h) — outside any present,
  // so a commit the frame causes runs on the main-loop tick, not
  // nested inside the outer present. When no present is pending and
  // the choreographer is resumed, delivers one seed frame with a
  // fresh timestamp (cold-start: an animation started while the app
  // is static records no present to drain). Also flushes the
  // delegate's batched animated present (one buildOps + present per
  // frame, not per animated node).
  __attribute__((weak)) void drainAnimationFrames();

  // Host-loop poll/sleep budget in ms while a native animation runs
  // (time to the next 60Hz frame deadline; 0 = due now), or -1 when
  // no animation is running and the caller keeps its idle cadence.
  // Pacing to the deadline stops the flat 16ms poll stacking on the
  // tick's own work + vsync-blocking swap (~32ms period, half rate).
  __attribute__((weak)) int animationFrameTimeoutMs() const;

  // Load the bundle's fonts into the TextLayoutManager's measurement
  // painter (see SevynTextLayoutManager::loadBundledFonts). Called by
  // the host once per bundle, before it evaluates, so measure and
  // paint agree on every family. A no-op when there is no runtime.
  __attribute__((weak)) void loadBundledFonts(const std::string& bundleDir);
  __attribute__((weak)) bool loadFontAs(const std::string& path,
                                        const std::string& family);
  __attribute__((weak)) bool hasFont(const std::string& family);

  // The host side of react-native's TurboModuleRegistry (W5). Returns
  // the JSI object for a TurboModule the host provides natively, or
  // undefined when the host provides no module by that name. Called by
  // Sevyn.getTurboModule (sevyn-rn-host.cc) when the name is not one
  // the C++17 host serves itself (Clipboard). "NativeAnimatedModule"
  // is Meta's real AnimatedModule (created lazily on first call, with
  // a RuntimeScheduler-backed CallInvoker; the nodes manager is
  // created through the provider — the shared-backend path, since the
  // Scheduler already set the backend on the UIManager).
  // "NativeReactNativeFeatureFlagsCxx" is a plain JSI object whose
  // cxxNativeAnimatedEnabled / useSharedAnimatedBackend methods
  // return the live C++ flag values (the JS flag getters fall back to
  // their defaults for every other flag). Must be called on the JS
  // thread; the returned object is owned by the runtime's JS heap
  // (the AnimatedModule itself is cached in the Impl and lives as
  // long as the runtime).
  __attribute__((weak)) facebook::jsi::Value getTurboModule(
      facebook::jsi::Runtime& runtime, const std::string& name);

  // Set the present callback the SchedulerDelegate calls per commit
  // with the mount's DrawOp list. Must be called after creation,
  // before the first commit presents (the host sets it right after
  // createFabricRuntime returns); until then the delegate applies the
  // mount but presents nothing.
  __attribute__((weak)) void setPresentCallback(PresentCallback callback);

  // Called when the focused TextInput changes (gap unit 18): the
  // host uses it to record whether this window has a focused text
  // field with the compositor (`text-input-active`), so Ctrl+arrows
  // word-jump instead of snapping the window. Set by the host
  // right after createFabricRuntime returns, next to
  // setPresentCallback; until then no notification fires. Must be
  // called on the JS thread (the focus paths run there).
  using TextInputActiveCallback = std::function<void(bool)>;
  __attribute__((weak)) void setTextInputActiveCallback(
      TextInputActiveCallback callback);

  // Host clipboard for Fabric TextInput copy/cut/paste: the SAME
  // Wayland selection (or headless string) Sevyn.clipboardRead/Write
  // and the Clipboard TurboModule use, so text copied in a Fabric
  // field pastes in legacy/Browser/other apps and vice versa.
  // Write returns whether the copy landed. Set by the host right
  // after createFabricRuntime; unset = copy/paste are honest no-ops.
  using ClipboardReadCallback = std::function<std::string()>;
  using ClipboardWriteCallback = std::function<bool(const std::string&)>;
  __attribute__((weak)) void setClipboardCallbacks(
      ClipboardReadCallback read, ClipboardWriteCallback write);

  // Right-click TextInput context menu: Fabric asks the host to open
  // a Genesis inline popup (items are id/label/disabled triples);
  // the host routes the pick back through handleTextMenuPick before
  // any JS onMenuPick handler sees it. Returns whether it opened.
  struct TextMenuItem {
    std::string id;
    std::string label;
    bool disabled = false;
  };
  using TextMenuCallback =
      std::function<bool(int x, int y, const std::vector<TextMenuItem>&)>;
  __attribute__((weak)) void setTextMenuCallback(TextMenuCallback callback);
  // Consume a Genesis menu pick/dismiss for a pending TextInput
  // menu. True = consumed (host must not forward to JS handlers).
  __attribute__((weak)) bool handleTextMenuPick(
      const std::string& menu, const std::string& item);
  __attribute__((weak)) bool handleTextMenuDismiss(const std::string& menu);

  // Feed one raw Genesis pointer event to Fabric (B1c, press only).
  // `type` is the host's pointer type ("button" / "motion" from
  // Wayland, "down" / "up" / "move" from a headless input file);
  // `button` is the button number, `pressed` whether it is held.
  // The target is resolved by the mount's hit-test in painted
  // coordinates (host-side scroll offsets subtracted — the shadow
  // tree's contentOffset never commits a gesture scroll, so Meta's
  // findNodeAtPoint, kept as the fallback, would hit-test the
  // unscrolled layout), then the
  // event goes through PointerEventsProcessor (hover + pointer
  // events) AND the target's TouchEventEmitter (topTouchStart/End —
  // what the JS responder system, and Pressable's onPress, run on).
  // "enter" / "leave" are ignored (press-only scope). Runs on the JS
  // thread; throws nothing the host does not catch.
  // Sevyn Maps S5: the modifier snapshot rides along — a map drag
  // is pan, Ctrl/Cmd-drag is rotate, Alt-drag is tilt (the desktop
  // gesture set; touch pinch arrives with wl_touch). The map tag
  // owns its pointer stream host-side (see sevyn-fabric.cc).
  __attribute__((weak)) void dispatchPointer(
      const std::string& type, double x, double y, uint32_t button, bool pressed,
      bool shift, bool ctrl, bool alt, bool meta);

  // Feed one raw multi-touch point change (nav slice): `type` is
  // "down" / "move" / "up" / "cancel", `id` the wl_touch point id.
  // All active points ride every TouchEvent (touches/targetTouches
  // = active set, changedTouches = the point that changed), so JS
  // pinch/rotation recognisers finally see two fingers. The first
  // finger resolves the target (same hit-test as dispatchPointer);
  // later fingers join that target's stream, as on a real platform
  // where the responder owns the gesture. Single-finger drag past
  // the threshold drag-scrolls like the mouse; two fingers never
  // scroll (that stream is a pinch). Runs on the JS thread.
  __attribute__((weak)) void dispatchTouch(
      const std::string& type, int id, double x, double y);

  // Sevyn Maps S5: render dirty map sessions (gesture frames) and
  // re-present when one published. Called by the host's main loop
  // each tick, next to drainAnimationFrames(). A no-op when no map
  // is dirty.
  __attribute__((weak)) void tickMaps();

  // Feed one scroll event to Fabric (Fix 1): a wheel/trackpad axis
  // event, or a headless `scroll` input line. Scrolls the ScrollView
  // under (x, y) by (dx, dy) — the Fabric equivalent of the
  // reconciler's scrollAt — and re-presents when an offset changed.
  // (dx, dy) are content-offset deltas: dy > 0 scrolls down, dx > 0
  // scrolls right. Runs on the JS thread; throws nothing the host
  // does not catch.
  __attribute__((weak)) void dispatchScroll(double x, double y, double dx, double dy);

  // Re-constrain the single root surface to a new size (resize fix):
  // rebuilds the LayoutConstraints with minimumSize == maximumSize ==
  // (width, height) and re-calls SurfaceHandler::constraintLayout —
  // the same call the constructor makes once. On a Running surface
  // the SurfaceHandler commits a cloned root with the new constraints,
  // so Yoga re-lays out and the next commit presents the new layout;
  // start/stop are NOT re-run (the surface stays started). Must be
  // called on the JS thread; throws nothing the host does not catch
  // (a failed re-layout is logged and the old layout stays).
  __attribute__((weak)) void resizeSurface(int width, int height);
  __attribute__((weak)) void setLayoutDirectionRtl(bool rtl);

  // Feed one raw Genesis keyboard event to Fabric (W6 TextInput).
  // `key` is the Linux evdev keycode (linux/input-event-codes.h);
  // `pressed` is key-down; the booleans are the modifier state at
  // the event. Returns true when Fabric consumed the key: a
  // focused TextInput (typing, Backspace/Delete, arrows/Home/End
  // caret movement, Enter, clipboard chords — key-up included,
  // so a held key never leaks mid-type), a focused web view, or
  // a modal taking Escape. Returns false when nothing consumed
  // it (no field/page/modal focused) — the host then delivers
  // the key to the app's Sevyn.onKey handler (engine slice 2:
  // arrow keys reach Fabric apps; before this they were dropped
  // and games used a WASD capture field). Alt suppresses typing.
  // Runs on the JS thread; throws nothing the host does not catch.
  __attribute__((weak)) bool dispatchKey(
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
