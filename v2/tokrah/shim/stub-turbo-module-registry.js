// Stand-in for real react-native's TurboModuleRegistry. The real file
// has ONLY named exports (get / getEnforcing) — no default export — so
// this stub must not define one either: Babel's _interopNamespace
// copies `default` as a getter and then assigns it, which throws.
// Host-provided and special-cased modules below are real and pass
// through shaped. Any OTHER module is unknown: property access is
// safe (load-time enumeration must not die), but calling a method
// logs loudly and rejects with ERR_SEVYNOS_UNSUPPORTED — money/auth
// names hard-throw (S1 fake-success purge, 2026-12-18; the old
// no-op Proxy resolved undefined for everything).
"use strict";

// Host-provided TurboModules (B2, clipboard fix 4c): the host installs
// Sevyn.getTurboModule(name) before the bundle evaluates
// (sevyn-rn-host.cc installSevyn). When it returns a module, shape it
// into the vendored spec exactly — the spec is the contract the app
// code was written against, and this stub is the only adapter between
// the host's synchronous primitives and that spec.
//
// Clipboard (NativeClipboard spec): getString() => Promise<string>,
// setString(content: string) => void, getConstants() => {}. The host
// module's getString/setString are the same TextClipboard / Wayland
// selection as Sevyn.clipboardRead/Write, so the standard RN Clipboard
// API round-trips with the renderer's TextInput copy/paste. When there
// is no host (node tests, a bundle run without Sevyn) or the host does
// not provide the module yet, fall through to the unknown-module proxy below —
// the old behaviour — instead of throwing at import time. The lookup
// happens on every get/getEnforcing call, not at module load, so the
// host only needs to exist by the time the app asks for the module.
//
// W5 — native Animated (NativeAnimatedModule + the feature-flags
// module): the host returns Meta's real AnimatedModule as a JSI
// HostObject (its methodMap_ IS the generated spec's method set, so
// no shaping is needed — the object passes through as-is), and a
// plain JSI object for NativeReactNativeFeatureFlagsCxx whose two
// methods read the live C++ flags (every other flag falls back to its
// JS default per createNativeFlagGetter). The AnimatedModule is
// created lazily by the host on first use, after the Fabric runtime
// exists; the flags module must exist by the time the bundle first
// reads a flag (the JS getters cache on first read), which the host
// guarantees because the Fabric runtime is created before the bundle
// evaluates.
function hostModule(name) {
  try {
    const sevyn = globalThis.Sevyn;
    if (!sevyn || typeof sevyn.getTurboModule !== "function") return null;
    const mod = sevyn.getTurboModule(name);
    if (!mod || typeof mod !== "object") return null;
    if (name === "Clipboard") {
      if (typeof mod.getString !== "function" || typeof mod.setString !== "function")
        return null;
      return {
        getConstants: () =>
          typeof mod.getConstants === "function" ? mod.getConstants() : {},
        getString: () => {
          try {
            return Promise.resolve(mod.getString());
          } catch (e) {
            return Promise.reject(e);
          }
        },
        setString: (content) => {
          mod.setString(content);
        },
      };
    }
    if (name === "NativeAnimatedModule") {
      // W5: Meta's real AnimatedModule, passed through as-is — its
      // JSI HostObject methods are the generated spec's method set.
      // Validate the shape (the spec's core entry points) so a
      // half-built host falls back to the unknown-module proxy instead of
      // throwing at animation start.
      if (
        typeof mod.createAnimatedNode !== "function" ||
        typeof mod.startAnimatingNode !== "function" ||
        typeof mod.finishOperationBatch !== "function"
      )
        return null;
      return mod;
    }
    if (name === "NativeDOMCxx") {
      // Fix 2: Meta's real NativeDOM TurboModule, passed through
      // as-is — its JSI HostObject methods are the generated spec's
      // method set (getParentNode, getChildNodes, ...), so no
      // shaping is needed. Validate the shape (the responder
      // negotiation's entry point) so a half-built host falls back
      // to the no-op Proxy instead of throwing at tap time.
      if (typeof mod.getParentNode !== "function") return null;
      return mod;
    }
    if (name === "SevynMaps") {
      // Sevyn Maps S5: the host's commands TurboModule (setCamera /
      // setMarkers / getCamera / coordinate conversion, tag-first,
      // synchronous — see sevyn-fabric.cc). Passed through as-is;
      // validate the full shape so a half-built host falls back to
      // the no-op Proxy instead of throwing at first map use. The
      // sevyn-map-view wrapper shape-checks again on its side.
      if (
        typeof mod.setCamera !== "function" ||
        typeof mod.setMarkers !== "function" ||
        typeof mod.setRoute !== "function" ||
        typeof mod.getCamera !== "function" ||
        typeof mod.coordinateForPoint !== "function" ||
        typeof mod.pointForCoordinate !== "function"
      )
        return null;
      return mod;
    }
    if (name === "NativeReactNativeFeatureFlagsCxx") {
      // W5: the flags object, passed through as-is — the two methods
      // W5 flips must be functions; every other flag falls back to its
      // JS default when absent.
      if (
        typeof mod.cxxNativeAnimatedEnabled !== "function" ||
        typeof mod.useSharedAnimatedBackend !== "function"
      )
        return null;
      return mod;
    }
    return null;
  } catch {
    return null;
  }
}

// Microtask / idle-callback specs (Tokrah launch, throw #6): in
// bridgeless mode setUpTimers polyfills the globals from the native
// specs — `queueMicrotask` from NativeMicrotasksCxx.queueMicrotask
// and `setImmediate` from immediateShim, which itself delegates to
// global.queueMicrotask — and the scheduler captures that setImmediate
// at load. The SevynOS host provides NO native microtask queue, so the
// generic no-op Proxy below resolves queueMicrotask to a bare function
// that silently drops its callback: the scheduler's scheduled work
// never flushes, the reconciler never creates a host node, and the
// bundle loads clean but presents nothing (presents: 0, createNode: 0
// — proven by probe, 2026-12-09). These two modules therefore get a
// REAL implementation here, in JS, instead of the no-op Proxy:
//   - queueMicrotask is a setTimeout(0) fallback — NOT the vendored
//     promise-based polyfill. The bundle's global Promise is the
//     `promise/setimmediate` polyfill (vendored Libraries/Promise.js),
//     which schedules its own `.then` callbacks through the SHIMMED
//     setImmediate; a promise-based queueMicrotask therefore recurses
//     synchronously (queueMicrotask -> Promise.then -> setImmediate ->
//     queueMicrotask -> ...) to a stack overflow — proven by build6.
//     setTimeout is the one timer setUpTimers never replaces in
//     bridgeless mode, so it is the safe async boundary on both
//     Hermes and Node. A macrotask instead of a microtask demotes
//     React's microtask batching (RN$enableMicrotasksInReact) by one
//     tick — correct, just later. A throwing callback is re-reported
//     via a second setTimeout so it is never swallowed.
//   - requestIdleCallback/cancelIdleCallback (NativeIdleCallbacksCxx)
//     are the same class of silent drop — setUpTimers polyfills the
//     globals from this spec too — so they get a setTimeout-based
//     fallback with the spec's IdleDeadline shape instead of a bare
//     rejection. The scheduler does not use them; this only stops a
//     future caller from silently never firing.
function realQueueMicrotask(callback) {
  if (typeof callback !== "function") {
    throw new TypeError("The argument to queueMicrotask must be a function.");
  }
  setTimeout(() => {
    try {
      callback();
    } catch (error) {
      // Report the exception until the next tick.
      setTimeout(() => {
        throw error;
      }, 0);
    }
  }, 0);
}

function androidPermissionGranted(permission) {
  const map = {
    "android.permission.CAMERA": "camera",
    "android.permission.RECORD_AUDIO": "microphone",
  };
  const sevynName = map[String(permission)];
  if (!sevynName) return false;
  try {
    const host = globalThis.Sevyn;
    return (
      !!host &&
      typeof host.hasPermission === "function" &&
      host.hasPermission(sevynName) === true
    );
  } catch {
    return false;
  }
}

// KeyboardObserver (Settings crash, 2026-12-27): the vendored
// Keyboard module constructs `new NativeEventEmitter(
// Platform.OS !== 'ios' ? null : NativeKeyboardObserver)` at load
// (ScrollView imports Keyboard, Settings imports ScrollView), and
// Metro bundles with platform 'ios', so a null module throws
// "`new NativeEventEmitter()` requires a non-null argument" before
// Settings renders. P0 made get() return null for this spec because
// the inventory gate only enumerated getEnforcing specs and
// KeyboardObserver (a get spec) was unclassified. The real fix is a
// real module, not a proxy: the spec is only addListener(eventName)
// / removeListeners(count) — the RCTEventEmitter counting surface.
// Listener events are driven by polling the host keyboard signal
// (Sevyn.keyboardVisible / keyboardHeight / keyboardMetrics, the
// same signal the P2 reconciler Keyboard polls) and emitting on
// RCTDeviceEventEmitter, which is where vendored NativeEventEmitter
// subscribes. The host publishes no will-show/will-hide phase, so
// Will fires immediately before Did with the same metrics (labelled
// approximation, same as P2). Off-host: never visible, no events
// fabricated. Singleton: every get() returns the same module so
// listener counts agree across importers.
let keyboardObserverModule = null;
function makeKeyboardObserverModule() {
  let listenerCount = 0;
  let timer = null;
  let trackedVisible = false;
  let trackedHeight = 0;
  function host() {
    try {
      return globalThis.Sevyn || null;
    } catch {
      return null;
    }
  }
  function metrics() {
    const h = host();
    if (!h) return null;
    const width = typeof h.width === "number" && h.width > 0 ? h.width : 800;
    const height = typeof h.height === "number" && h.height > 0 ? h.height : 500;
    const raw = h.keyboardMetrics;
    if (raw && typeof raw === "object" && typeof raw.height === "number") {
      return {
        height: raw.height,
        width: typeof raw.width === "number" && raw.width > 0 ? raw.width : width,
        screenX: typeof raw.screenX === "number" ? raw.screenX : 0,
        screenY: typeof raw.screenY === "number" ? raw.screenY : height - raw.height,
      };
    }
    if (typeof h.keyboardHeight === "number" && h.keyboardHeight > 0) {
      return {
        height: h.keyboardHeight,
        width,
        screenX: 0,
        screenY: height - h.keyboardHeight,
      };
    }
    return null;
  }
  function visible() {
    const h = host();
    if (!h) return false;
    if (typeof h.keyboardVisible === "boolean") return h.keyboardVisible;
    return !!metrics();
  }
  function emit(type, coords) {
    const emitter = globalThis.__rctDeviceEventEmitter;
    if (!emitter || typeof emitter.emit !== "function") return;
    const end = coords || {
      height: 0,
      width: 800,
      screenX: 0,
      screenY: 500,
    };
    emitter.emit(type, {
      duration: 0,
      easing: "keyboard",
      startCoordinates: end,
      endCoordinates: end,
      isEventFromThisApp: true,
    });
  }
  function poll() {
    const nowVisible = visible();
    const nowMetrics = nowVisible ? metrics() : null;
    if (nowVisible !== trackedVisible) {
      trackedVisible = nowVisible;
      trackedHeight = nowVisible && nowMetrics ? nowMetrics.height : 0;
      if (nowVisible) {
        emit("keyboardWillShow", nowMetrics);
        emit("keyboardDidShow", nowMetrics);
      } else {
        emit("keyboardWillHide", null);
        emit("keyboardDidHide", null);
      }
    } else if (nowVisible && nowMetrics && nowMetrics.height !== trackedHeight) {
      trackedHeight = nowMetrics.height;
      emit("keyboardDidShow", nowMetrics);
    }
  }
  const mod = {
    addListener: () => {
      listenerCount++;
      if (listenerCount === 1 && typeof setInterval === "function") {
        trackedVisible = visible();
        const m = trackedVisible ? metrics() : null;
        trackedHeight = m ? m.height : 0;
        timer = setInterval(poll, 250);
        if (timer && typeof timer.unref === "function") timer.unref();
      }
    },
    removeListeners: (count) => {
      const n = typeof count === "number" && count > 0 ? count : 1;
      listenerCount = Math.max(0, listenerCount - n);
      if (listenerCount === 0 && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
    getConstants: () => ({}),
  };
  Object.defineProperty(mod, "exportedMethods", { value: {}, enumerable: false });
  Object.defineProperty(mod, "modulesConstants", { value: {}, enumerable: false });
  return mod;
}

function specialModule(name) {
  if (name === "PermissionsAndroid" || name === "NativePermissionsAndroid") {
    // PermissionsAndroid: Tokrah's Android permission calls map to
    // the manifest camera/microphone grants. check/request resolve
    // the host truth; unknown permissions are denied, never faked.
    const mod = {
      checkPermission: (permission) =>
        Promise.resolve(androidPermissionGranted(permission)),
      requestPermission: (permission) =>
        Promise.resolve(androidPermissionGranted(permission) ? "granted" : "denied"),
      requestMultiplePermissions: (permissions) => {
        const out = {};
        for (const permission of permissions || [])
          out[permission] = androidPermissionGranted(permission) ? "granted" : "denied";
        return Promise.resolve(out);
      },
      shouldShowRequestPermissionRationale: () => Promise.resolve(false),
      getConstants: () => ({}),
    };
    Object.defineProperty(mod, "exportedMethods", { value: {}, enumerable: false });
    Object.defineProperty(mod, "modulesConstants", { value: {}, enumerable: false });
    return mod;
  }
  if (name === "Appearance") {
    // Appearance (header-dark fix): the vendored real Appearance
    // reads NativeAppearance.getColorScheme(); the generic Proxy
    // answered undefined, so Tokrah's header (anything !== "light"
    // is dark) painted black over the light feed. Real module from
    // the shared appearance state: light by default, app override
    // honoured, "auto" resets. See shim/appearance.js.
    return require("./appearance.js").nativeAppearanceModule();
  }
  if (name === "KeyboardObserver") {
    if (!keyboardObserverModule) keyboardObserverModule = makeKeyboardObserverModule();
    return keyboardObserverModule;
  }
  if (name === "NativeMicrotasksCxx") {
    const mod = { queueMicrotask: realQueueMicrotask };
    Object.defineProperty(mod, "exportedMethods", { value: {}, enumerable: false });
    Object.defineProperty(mod, "modulesConstants", { value: {}, enumerable: false });
    return mod;
  }
  if (name === "AppState") {
    // AppState (Tokrah launch, throw #12): the app gates startup on
    // it — ads.init's waitForActiveApp awaits AppState.currentState
    // === "active" (or a "change" event to it) before finishStartup
    // sets isReady, and RootContent renders null until isReady. The
    // vendored AppState reads initialAppState from
    // getConstants() and refreshes it via getCurrentAppState, but
    // the generic no-op Proxy answers getConstants with the
    // Dimensions record (no initialAppState) and never calls the
    // getCurrentAppState callback, so currentState stays undefined
    // and no change event ever fires: the app commits an empty root
    // and waits forever. A SevynOS app runs in its own foreground
    // window from launch, so the state is "active" — no host event
    // stream exists in M6 to change it.
    const mod = {
      getConstants: () => ({ initialAppState: "active" }),
      getCurrentAppState: (success) => {
        if (typeof success === "function") success({ app_state: "active" });
      },
      addListener: () => {},
      removeListeners: () => {},
    };
    Object.defineProperty(mod, "exportedMethods", { value: {}, enumerable: false });
    Object.defineProperty(mod, "modulesConstants", { value: {}, enumerable: false });
    return mod;
  }
  if (name === "NativeIdleCallbacksCxx") {
    const mod = {
      requestIdleCallback: (callback, options) => {
        const timeout =
          options && typeof options.timeout === "number" ? options.timeout : 50;
        return setTimeout(
          () =>
            callback({ didTimeout: false, timeRemaining: () => Math.max(0, timeout) }),
          0,
        );
      },
      cancelIdleCallback: (handle) => clearTimeout(handle),
    };
    Object.defineProperty(mod, "exportedMethods", { value: {}, enumerable: false });
    Object.defineProperty(mod, "modulesConstants", { value: {}, enumerable: false });
    return mod;
  }
  return null;
}

const { unknownModule, unsupportedError } = require("./unsupported.js");
const { TURBO_SPECS } = require("./rn-inventory.js");

// P0 inventory gate at runtime: a turbo module nobody classified in
// rn-inventory.js must not silently resolve to a proxy. get() follows
// real RN semantics (null when absent); getEnforcing() throws, naming
// the module and the registry to update. Classified partial/loud
// modules keep the unknown-module proxy: property access is safe for
// load-time enumeration, method calls reject loudly (money/auth throw).
function classified(name) {
  return Object.prototype.hasOwnProperty.call(TURBO_SPECS, name);
}

module.exports = {
  // get() is RN's optional lookup: a spec the vendor only ever
  // get()s (inventory `optional: true`) is absent on SevynOS unless
  // the host or a special case above provides it, so it returns
  // null and the vendor's own null fallback runs — a proxy here
  // would flip `isAvailable` checks true and then reject calls the
  // vendor would never have made. getEnforcing specs keep the
  // loud unknown-module proxy. KeyboardObserver is the exception
  // that proved the rule: it is a get spec, but the vendored
  // Keyboard assumes it exists on 'ios' (our Metro platform), so
  // it is provided for real above instead of returning null.
  get: (name) => {
    const mod = hostModule(name) || specialModule(name);
    if (mod) return mod;
    if (!classified(name)) return null;
    return TURBO_SPECS[name].optional ? null : unknownModule(name);
  },
  getEnforcing: (name) => {
    const mod = hostModule(name) || specialModule(name);
    if (mod) return mod;
    if (classified(name)) return unknownModule(name);
    throw unsupportedError(
      "TurboModuleRegistry.getEnforcing('" +
        name +
        "') — unclassified turbo module; classify it in rn-inventory.js " +
        "(real / partial / loud-unsupported) before use",
    );
  },
};
