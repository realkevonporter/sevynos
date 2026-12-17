// Stand-in for real react-native's BatchedBridge NativeModules (and
// BatchedBridge / MessageQueue). On the SevynOS host there is no
// native bridge: any native module is a Proxy whose methods are no-ops
// returning undefined (getConstants returns {}). The real
// NativeModules file exports a `default` object, so this stub does
// too — unlike TurboModuleRegistry, which has no default export (see
// stub-turbo-module-registry.js).
"use strict";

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
        const fn = () => undefined;
        Object.defineProperty(fn, "exportedMethods", { value: {}, enumerable: false });
        Object.defineProperty(fn, "modulesConstants", { value: {}, enumerable: false });
        return fn;
      },
    },
  );
}

// Appearance (header-dark fix): NativeModules.Appearance must be
// the real shared module, not the no-op Proxy — its
// getColorScheme() returning undefined is what painted Tokrah's
// header dark over the light feed. See shim/appearance.js.
function nativeModules() {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "Appearance")
          return require("./appearance.js").nativeAppearanceModule();
        if (prop === "then") return undefined;
        return makeModule();
      },
    },
  );
}

module.exports = {
  get: (name) =>
    name === "Appearance"
      ? require("./appearance.js").nativeAppearanceModule()
      : makeModule(),
  getEnforcing: (name) =>
    name === "Appearance"
      ? require("./appearance.js").nativeAppearanceModule()
      : makeModule(),
  // BatchedBridge NativeModules shape.
  default: nativeModules(),
};

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
