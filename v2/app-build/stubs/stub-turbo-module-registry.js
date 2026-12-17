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
      // W5 flips must be functions; every other flag falls back to
      // its JS default when absent.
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
        return () => undefined;
      },
    },
  );
}

// Appearance (header-dark fix): the vendored real Appearance reads
// NativeAppearance.getColorScheme(); the generic Proxy answered
// undefined, so apps treating anything !== "light" as dark painted
// dark over light. Real module from the shared appearance state:
// light by default, app override honoured, "auto" resets. See
// stubs/appearance.js.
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
  if (name === "Appearance") return require("./appearance.js").nativeAppearanceModule();
  return null;
}

module.exports = {
  get: (name) => hostModule(name) || specialModule(name) || makeModule(),
  getEnforcing: (name) => hostModule(name) || specialModule(name) || makeModule(),
};
