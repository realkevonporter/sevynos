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
// `sevyn settings get mode` (shell theme source), else null
// (Wave D: no fabricated "light" — RN getColorScheme may return
// null when the system scheme is unknown). On a SevynOS host the
// mode setting always answers, so null is the off-host truth.
// An app override via setColorScheme("dark" |
// "light") is honoured and reachable; "auto" / "unspecified" clears
// it back to the system scheme. Both registry stubs and the
// reconciler react-native shim share this one state so every path
// agrees on the scheme.
"use strict";

let systemScheme = null;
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
    systemScheme = null;
    systemCheckedAt = 0; // do not poison the cache for the next host
    return systemScheme;
  }
  if (now - systemCheckedAt < 2000) return systemScheme;
  systemCheckedAt = now;
  try {
    const h = globalThis.Sevyn;
    if (h && (h.colorScheme === "dark" || h.colorScheme === "light"))
      systemScheme = h.colorScheme;
    else if (h && typeof h.exec === "function") {
      const m = String(h.exec("sevyn settings get mode")).match(
        /(?:^|\s)mode[=:]\s?([^\s]+)/,
      );
      // Same rule as the shim/apps theme: light stays light,
      // anything else is the dark default.
      if (m) systemScheme = m[1] === "light" ? "light" : "dark";
    }
  } catch {}
  if (systemScheme !== before && !override) notifyListeners();
  return systemScheme;
}
const SYSTEM_COLOR_SCHEME = null;
let override = null;
const listeners = new Set();

// The reconciler shim refreshes the system scheme on its own
// cadence; it pushes what it learns here so registry readers and
// shim readers never disagree.
function setSystemColorScheme(scheme) {
  const next = scheme === "dark" || scheme === "light" ? scheme : null;
  if (next === systemScheme) return;
  systemScheme = next;
  systemCheckedAt = Date.now();
  if (!override) notifyListeners();
}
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
  setSystemColorScheme,
  addChangeListener,
  nativeAppearanceModule,
};
