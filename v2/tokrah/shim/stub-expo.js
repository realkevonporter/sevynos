// SevynOS M6 — `expo` package stub. Only registerRootComponent is
// used by the entry path; it forwards to react-native's AppRegistry —
// the same instance entry-tokrah.js runs ("main" on it) — so
// registration and runApplication agree in both modes: the vendored
// real 0.88.1 in Fabric mode, the shim in reconciler mode (the
// resolver maps bare "react-native" per mode). Requiring the shim's
// react-native.js directly here registered "main" on the shim's
// AppRegistry while the entry ran the vendored one, and the launch
// died with "main has not been registered".
// expo-router's splash flow also imports requireOptionalNativeModule
// from 'expo': on the SevynOS host there are no native modules, so it
// returns null (its documented "not found" answer). requireNativeModule
// returns a no-op module Proxy instead of throwing — the shim's
// standing pattern for missing native surface (a throw at load time
// would kill the mount for modules that call it at module scope).
"use strict";
const React = require("react");
const { AppRegistry, View } = require("react-native");
// Fabric (Tokrah launch, throw #10): requireNativeView renders the
// vendored View, not a raw host string — the Fabric view-config
// registry only knows RCTView (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".

function makeModule() {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "getConstants") return () => ({});
        if (prop === "then") return undefined;
        return () => undefined;
      },
    },
  );
}

module.exports = {
  registerRootComponent: (component) => {
    AppRegistry.registerComponent("main", () => component);
    // The Fabric host starts the surface by the manifest id
    // (AppRegistryBinding::startSurface, moduleName = appId), not
    // "main" — so register the same component under Sevyn.appId too,
    // or the host's startSurface fails with "<id> has not been
    // registered". Harmless in reconciler mode (the entry runs "main").
    if (typeof Sevyn !== "undefined" && Sevyn.appId) {
      AppRegistry.registerComponent(Sevyn.appId, () => component);
    }
    return component;
  },
  requireOptionalNativeModule: () => null,
  requireNativeModule: () => makeModule(),
  // requireNativeView(name) returns a native view component. On the
  // host there are no native views: return a component that renders
  // its children in a plain View.
  requireNativeView: () => {
    return function SevynNativeView(props) {
      return React.createElement(View, props);
    };
  },
  requireNativeViewManager: () => {
    return function SevynNativeView(props) {
      return React.createElement(View, props);
    };
  },
  // Event hooks (expo-modules-core surface TokrahVideo uses for the
  // expo-video player). Missing exports crashed every VIDEO reel
  // with "undefined is not a function" (finish-line, 2026-12-10).
  // Real subscription semantics: subscribe via the emitter's
  // addListener when it has one (the W7 expo-video player will),
  // remove on unmount; an inert stub player simply never emits.
  useEventListener: (emitter, eventName, listener) => {
    React.useEffect(() => {
      if (!emitter || typeof emitter.addListener !== "function") return undefined;
      const subscription = emitter.addListener(eventName, listener);
      return () => {
        if (subscription && typeof subscription.remove === "function") {
          subscription.remove();
        } else if (typeof emitter.removeListener === "function") {
          emitter.removeListener(eventName, listener);
        }
      };
    }, [emitter, eventName, listener]);
  },
  useEvent: (emitter, eventName, initialValue) => {
    const [value, setValue] = React.useState(initialValue);
    React.useEffect(() => {
      if (!emitter || typeof emitter.addListener !== "function") return undefined;
      const subscription = emitter.addListener(eventName, (event) => {
        setValue(event);
      });
      return () => {
        if (subscription && typeof subscription.remove === "function") {
          subscription.remove();
        }
      };
    }, [emitter, eventName]);
    return value;
  },
};
