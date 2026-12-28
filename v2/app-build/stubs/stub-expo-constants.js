// SevynOS expo-constants: live host identity.
"use strict";
function host() { return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : {}; }
const started = Date.now();
const Constants = {
  get expoConfig() { const S=host(); return { name: S.appId || "SevynOS app", slug: S.appId || "sevynos-app", version: S.version || null, platforms: ["sevyn"] }; },
  expoRuntimeVersion: null,
  deviceName: "SevynOS",
  deviceYearClass: new Date().getFullYear(),
  isDevice: true,
  platform: { sevyn: {} },
  systemFonts: [],
  manifest: {}, manifest2: null,
  sessionId: "sevynos-" + started.toString(36),
  appOwnership: "standalone", executionEnvironment: "standalone",
  get statusBarHeight() { return host().statusBarHeight || 0; },
  get installationId() { return host().appId || "sevynos"; },
};
module.exports = { default: Constants, Constants, ExecutionEnvironment: { Bare:"bare", Standalone:"standalone", StoreClient:"storeClient" }, AppOwnership: { Standalone:"standalone", Expo:"expo", Guest:"guest" } };
Object.defineProperty(module.exports, "__esModule", { value: true });
