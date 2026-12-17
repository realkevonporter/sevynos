// Shared Appearance state for the Tokrah shims (header-dark fix,
// 2026-12-17 GF65). In Fabric mode Tokrah runs the vendored real
// react-native, whose Appearance reads the native module registered
// as "Appearance" (NativeAppearance spec: getColorScheme() /
// setColorScheme(override) / addListener / removeListeners). No host
// module exists, so the generic TurboModule/NativeModules proxies
// answered getColorScheme() with undefined. Tokrah's header treats
// anything !== "light" as dark while the feed treats undefined as
// light — black transparent header over a white feed.
//
// SevynOS has no system dark-mode signal reaching apps yet, so the
// system scheme is "light" (matching the reconciler shim's long-
// standing Appearance). An app override via setColorScheme("dark" |
// "light") is honoured and reachable; "auto" / "unspecified" clears
// it back to the system scheme. Both registry stubs and the
// reconciler react-native shim share this one state so every path
// agrees on the scheme.
"use strict";

const SYSTEM_COLOR_SCHEME = "light";
let override = null;
const listeners = new Set();

function getColorScheme() {
  return override || SYSTEM_COLOR_SCHEME;
}

function setColorScheme(colorScheme) {
  const next = colorScheme === "dark" || colorScheme === "light" ? colorScheme : null;
  if (next === override) return;
  override = next;
  const preferences = { colorScheme: getColorScheme() };
  for (const listener of [...listeners]) {
    try {
      listener(preferences);
    } catch {
      // A throwing app listener must not break setColorScheme.
    }
  }
}

// JS-side change subscription (reconciler shim's
// Appearance.addChangeListener). Returns an EventSubscription.
function addChangeListener(listener) {
  if (typeof listener === "function") listeners.add(listener);
  return {
    remove() {
      listeners.delete(listener);
    },
  };
}

// The native-module shape both registry stubs hand out for
// "Appearance": the vendored NativeAppearance spec exactly, plus
// getConstants for older callers that read the scheme from constants.
function nativeAppearanceModule() {
  const mod = {
    getColorScheme,
    setColorScheme,
    getConstants: () => ({ colorScheme: getColorScheme() }),
    // RCTEventEmitter surface: NativeEventEmitter calls
    // addListener("appearanceChanged") / removeListeners(count).
    // Change events reach JS listeners through addChangeListener
    // above (the vendored Appearance subscribes via
    // RCTDeviceEventEmitter, which has no host emitter here), and
    // setColorScheme already updates the vendored cache directly,
    // so these only need to exist and never throw.
    addListener: () => {},
    removeListeners: () => {},
  };
  Object.defineProperty(mod, "exportedMethods", { value: {}, enumerable: false });
  Object.defineProperty(mod, "modulesConstants", { value: {}, enumerable: false });
  return mod;
}

module.exports = {
  SYSTEM_COLOR_SCHEME,
  getColorScheme,
  setColorScheme,
  addChangeListener,
  nativeAppearanceModule,
};
