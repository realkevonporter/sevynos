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
// System scheme: Sevyn.colorScheme when host publishes it, else
// `sevyn settings get mode` (shell theme source), else "light".
// An app override via setColorScheme("dark" |
// "light") is honoured and reachable; "auto" / "unspecified" clears
// it back to the system scheme. Both registry stubs and the
// reconciler react-native shim share this one state so every path
// agrees on the scheme.
"use strict";

let systemScheme = "light";
let systemCheckedAt = 0;
let pollTimer = null;
function notifyListeners() {
  const preferences = { colorScheme: getColorScheme() };
  for (const listener of [...listeners]) {
    try {
      listener(preferences);
    } catch {}
  }
}
function refreshSystemScheme() {
  const before = systemScheme;
  const now = Date.now();
  if (!globalThis.Sevyn) {
    systemScheme = "light";
    return systemScheme;
  }
  if (now - systemCheckedAt < 2000) return systemScheme;
  systemCheckedAt = now;
  try {
    const h = globalThis.Sevyn;
    if (!h) systemScheme = "light";
    if (h && (h.colorScheme === "dark" || h.colorScheme === "light"))
      systemScheme = h.colorScheme;
    else if (h && typeof h.exec === "function") {
      const m = String(h.exec("sevyn settings get mode")).match(/mode=(dark|light)/);
      if (m) systemScheme = m[1];
    }
  } catch {}
  if (systemScheme !== before && !override) notifyListeners();
  return systemScheme;
}
const SYSTEM_COLOR_SCHEME = "light";
let override = null;
const listeners = new Set();

function getColorScheme() {
  return override || refreshSystemScheme();
}

function setColorScheme(colorScheme) {
  const next = colorScheme === "dark" || colorScheme === "light" ? colorScheme : null;
  if (next === override) return;
  override = next;
  notifyListeners();
}

// JS-side change subscription (reconciler shim's
// Appearance.addChangeListener). Returns an EventSubscription.
function addChangeListener(listener) {
  if (typeof listener === "function") listeners.add(listener);
  // Poll the system scheme while anyone listens so OS theme flips
  // reach apps (host publishes no appearance event yet).
  if (listeners.size > 0 && !pollTimer && typeof setInterval === "function") {
    pollTimer = setInterval(() => {
      systemCheckedAt = 0;
      refreshSystemScheme();
    }, 2000);
    if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();
  }
  return {
    remove() {
      listeners.delete(listener);
      if (listeners.size === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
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
    addListener: () => {
      // Fabric vendored Appearance listens on the device emitter
      // for appearanceChanged; forward real scheme changes there.
      if (!mod._sub) {
        mod._sub = addChangeListener((prefs) => {
          try {
            const emitter = globalThis.__rctDeviceEventEmitter;
            if (emitter && typeof emitter.emit === "function")
              emitter.emit("appearanceChanged", prefs);
          } catch {}
        });
      }
    },
    removeListeners: () => {
      if (mod._sub) {
        mod._sub.remove();
        mod._sub = null;
      }
    },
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
