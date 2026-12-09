// SevynOS M6 — Tokrah entry for the SevynOS host.
// Installs the environment glue and loads Tokrah's root through
// expo-router, which registers it with AppRegistry. The login screen
// is the mount target: with no stored session the app lands on auth.
require("./shim/env.js");
const { AppRegistry } = require("react-native");
require("expo-router/entry");
// Fabric mode: the native side owns runApplication — the host's
// startSurface invokes it for rootTag 1 after the bundle evaluates
// (AppRegistryBinding::startSurface; see rn-fabric-hello, whose entry
// only registers). The vendored AppRegistry installs the RN$AppRegistry
// global; the shim's (reconciler mode) does not, so its presence is
// the mode signal. Calling runApplication here in Fabric mode throws
// (no rootTag in {}) before the host ever starts the surface.
// Reconciler mode has no native startSurface, so the entry runs the
// app itself.
if (!global.RN$AppRegistry) {
  AppRegistry.runApplication("main", {});
}
