// Stand-in for real react-native's TurboModuleRegistry. The real file
// has ONLY named exports (get / getEnforcing) — no default export — so
// this stub must not define one either: Babel's _interopNamespace
// copies `default` as a getter and then assigns it, which throws.
// Any turbo module resolves to a no-op Proxy module — except the
// modules the host provides through Sevyn.getTurboModule (below).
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
// not provide the module yet, fall through to the no-op Proxy below —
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
      // half-built host falls back to the no-op Proxy instead of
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
//     no-op. The scheduler does not use them; this only stops a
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

function makeModule() {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        // Real RN's Dimensions module calls
        // NativeDeviceInfo.getConstants().Dimensions at load; the
        // host window is 800x500 by default, but an app may launch
        // at another size (a manifest "window" field) — read the
        // live size off the Sevyn host object when it is there.
        // The host installs Sevyn (with width/height) before the
        // bundle evaluates, so this is the true launch size.
        if (prop === "getConstants")
          return () => {
            const sevyn =
              typeof globalThis !== "undefined" ? globalThis.Sevyn : undefined;
            const w = sevyn && typeof sevyn.width === "number" ? sevyn.width : 800;
            const h = sevyn && typeof sevyn.height === "number" ? sevyn.height : 500;
            return {
              Dimensions: {
                window: { width: w, height: h, scale: 1, fontScale: 1 },
                screen: { width: w, height: h, scale: 1, fontScale: 1 },
              },
            };
          };
        if (prop === "then") return undefined;
        // expo-modules-core enumerates a native module's exportedMethods
        // (and modulesConstants) at load via Object.keys — e.g.
        // NativeModulesProxy.native.ts does
        // Object.keys(NativeUnimoduleProxy.exportedMethods). That access
        // lands on the function this trap returns for the module name,
        // not on this Proxy, so the function itself must carry the two
        // records (non-enumerable, so Object.keys() on the stub stays []
        // like the reconciler shim's marker). A bare function has
        // neither, so Object.keys(undefined) throws and the bundle dies
        // at load.
        if (prop === "exportedMethods" || prop === "modulesConstants") return {};
        // Promise contract (GF65 Home crash 2026-12-17:
        // "Cannot read property 'then' of undefined"): most native
        // methods Tokrah chains are async (promise) methods, so a
        // bare undefined return crashes the caller at .then. Resolve
        // undefined instead; a remove() rides along for the
        // addListener/subscription shape. getConstants above stays
        // synchronous, as its callers require.
        // Callable module: NativeModules.SomeModule.someMethod()
        // must work too — the property access above returns this,
        // and its own properties are the same promise-returning
        // methods (a bare function has no .someMethod).
        const fn = new Proxy(
          () => {
            const promise = Promise.resolve(undefined);
            promise.remove = () => {};
            return promise;
          },
          {
            get(_t, sub) {
              if (sub === "exportedMethods" || sub === "modulesConstants") return {};
              if (sub === "then" || sub === "catch" || sub === "finally")
                return undefined;
              if (sub === "getConstants")
                return () => ({
                  Dimensions: {
                    window: { width: 800, height: 500, scale: 1, fontScale: 1 },
                    screen: { width: 800, height: 500, scale: 1, fontScale: 1 },
                  },
                });
              return fn;
            },
          },
        );
        return fn;
      },
    },
  );
}

module.exports = {
  get: (name) => hostModule(name) || specialModule(name) || makeModule(),
  getEnforcing: (name) => hostModule(name) || specialModule(name) || makeModule(),
};
