// SevynOS — expo-haptics honest reject (S1, 2026-12-18). No haptics
// hardware verb exists (desktop/QEMU), so impact/notification/
// selection reject with ERR_SEVYNOS_UNSUPPORTED instead of resolving
// as if the device buzzed. Callers that fire-and-forget get a loud
// log; callers that await get the truth.
"use strict";
const { rejectUnsupported } = require("./unsupported.js");
module.exports = {
  impactAsync: () => rejectUnsupported("expo-haptics.impactAsync()"),
  notificationAsync: () => rejectUnsupported("expo-haptics.notificationAsync()"),
  selectionAsync: () => rejectUnsupported("expo-haptics.selectionAsync()"),
  ImpactFeedbackStyle: {
    Light: "light",
    Medium: "medium",
    Heavy: "heavy",
    Rigid: "rigid",
    Soft: "soft",
  },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
};
