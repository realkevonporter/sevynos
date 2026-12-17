"use strict";
// Node test for the Appearance shim (header-dark fix, 2026-12-17
// GF65): Tokrah's header painted dark/transparent over the light
// feed because the vendored real Appearance read
// NativeAppearance.getColorScheme() off the generic TurboModule
// Proxy and got undefined (header: anything !== "light" is dark;
// feed: undefined is light). Run:
//   node v2/tokrah/shim/test-stub-appearance.js
const assert = require("node:assert/strict");

const appearance = require("./appearance.js");
const turboRegistry = require("./stub-turbo-module-registry.js");
const nativeModule = require("./stub-native-module.js");

// Default: light, never undefined — the header case.
assert.equal(appearance.getColorScheme(), "light");
const nativeAppearance = turboRegistry.get("Appearance");
assert.equal(nativeAppearance.getColorScheme(), "light");
assert.notEqual(nativeAppearance.getColorScheme(), undefined);
assert.equal(nativeAppearance.getConstants().colorScheme, "light");
assert.equal(turboRegistry.getEnforcing("Appearance").getColorScheme(), "light");

// NativeModules path agrees.
assert.equal(nativeModule.default.Appearance.getColorScheme(), "light");
assert.equal(nativeModule.get("Appearance").getColorScheme(), "light");
assert.equal(nativeModule.getEnforcing("Appearance").getColorScheme(), "light");

// RCTEventEmitter surface exists and never throws.
nativeAppearance.addListener("appearanceChanged");
nativeAppearance.removeListeners(1);

// Dark override is honoured everywhere and notifies listeners.
const seen = [];
const subscription = appearance.addChangeListener((preferences) =>
  seen.push(preferences.colorScheme),
);
nativeAppearance.setColorScheme("dark");
assert.equal(appearance.getColorScheme(), "dark");
assert.equal(turboRegistry.get("Appearance").getColorScheme(), "dark");
assert.equal(nativeModule.default.Appearance.getColorScheme(), "dark");
assert.deepEqual(seen, ["dark"]);

// Light override, then "auto" / "unspecified" reset to system light.
appearance.setColorScheme("light");
assert.equal(appearance.getColorScheme(), "light");
appearance.setColorScheme("dark");
appearance.setColorScheme("auto");
assert.equal(appearance.getColorScheme(), "light");
appearance.setColorScheme("dark");
appearance.setColorScheme("unspecified");
assert.equal(appearance.getColorScheme(), "light");

// Unknown values never produce an undefined/garbage scheme.
appearance.setColorScheme("sepia");
assert.equal(appearance.getColorScheme(), "light");
appearance.setColorScheme(undefined);
assert.equal(appearance.getColorScheme(), "light");

// Removed listeners stop firing; a throwing listener is contained.
subscription.remove();
appearance.addChangeListener(() => {
  throw new Error("listener boom");
});
const before = seen.length;
appearance.setColorScheme("dark");
assert.equal(seen.length, before);
appearance.setColorScheme("auto");
assert.equal(appearance.getColorScheme(), "light");

// Other modules still resolve through the generic stubs.
assert.equal(typeof turboRegistry.get("Whatever").anything, "function");
assert.equal(typeof nativeModule.default.Whatever.anything, "function");

console.log("test-stub-appearance: all checks passed");
