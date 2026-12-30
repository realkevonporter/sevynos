// SevynOS expo-tracking-transparency: there is no App Tracking
// Transparency framework (and no cross-app tracking prompt) on
// SevynOS. The permission shape is complete and truthful: before a
// request the status is undetermined and canAskAgain; requesting
// resolves denied with a loud warning that no prompt was shown —
// tracking is never granted by silence. The decision is remembered
// (persisted per-app when the host app-file verbs exist), so a later
// getTrackingPermissionsAsync reports denied, not undetermined.
"use strict";
const { warnUnsupported } = require("./unsupported.js");

let decided = null; // null = not requested yet, "denied" after request
function loadDecision() {
  if (decided !== null) return decided;
  try {
    const S = typeof Sevyn !== "undefined" ? Sevyn : null;
    if (S && typeof S.appFileRead === "function") {
      const raw = S.appFileRead("expo-tracking-transparency.json");
      if (raw && JSON.parse(raw).status === "denied") decided = "denied";
    }
  } catch {}
  return decided;
}
function shape(status) {
  return {
    status,
    granted: status === "granted",
    canAskAgain: status === "undetermined",
    expires: "never",
  };
}

module.exports = {
  isAvailableAsync: async () => false,
  getTrackingPermissionsAsync: async () =>
    shape(loadDecision() === "denied" ? "denied" : "undetermined"),
  requestTrackingPermissionsAsync: async () => {
    warnUnsupported(
      "expo-tracking-transparency.requestTrackingPermissionsAsync() (no tracking prompt exists on SevynOS; permission is denied, tracking is not granted)",
    );
    decided = "denied";
    try {
      const S = typeof Sevyn !== "undefined" ? Sevyn : null;
      if (S && typeof S.appFileWrite === "function")
        S.appFileWrite(
          "expo-tracking-transparency.json",
          JSON.stringify({ status: "denied" }),
        );
    } catch {}
    return shape("denied");
  },
  PermissionStatus: {
    UNDETERMINED: "undetermined",
    DENIED: "denied",
    GRANTED: "granted",
    RESTRICTED: "restricted",
  },
};
