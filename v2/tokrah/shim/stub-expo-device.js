// SevynOS expo-device: live host form factor/version/uptime.
"use strict";
const started = Date.now();
function host() { return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : {}; }
function type() { const S=host(); if (S.isPad) return 2; const w=S.screenWidth||S.width||0; return w && w < 600 ? 1 : 3; }
module.exports = {
  isDevice: true, brand: "Sevyn", manufacturer: "SevynOS", modelName: "SevynOS", modelId: "sevynos",
  deviceName: "SevynOS", osName: "SevynOS",
  get osVersion() { return String(host().version || "1.0"); },
  get deviceType() { return type(); },
  DeviceType: { UNKNOWN:0, PHONE:1, TABLET:2, DESKTOP:3, TV:4 },
  getDeviceTypeAsync: async () => type(),
  getUptimeAsync: async () => Math.floor((Date.now()-started)/1000),
  getDeviceYearClassAsync: async () => new Date().getFullYear(),
  getMaxMemoryAsync: async () => { const S=host(); return S.maxMemory || null; },
  supportedCpuArchitectures: null, totalMemory: null, isRootedExperimentalAsync: async () => false,
};
