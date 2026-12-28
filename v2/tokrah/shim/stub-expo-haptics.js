// SevynOS expo-haptics: real vibration via host motor/gamepad rumble.
"use strict";
const { rejectUnsupported } = require("./unsupported.js");
function buzz(ms, strong) {
  const S = typeof Sevyn !== "undefined" ? Sevyn : null;
  if (S && typeof S.vibrate === "function" && S.vibrate(ms) !== false) return true;
  if (S && typeof S.gamepadRumble === "function")
    return S.gamepadRumble(0, strong, strong / 2, ms) !== false;
  return false;
}
function fire(ms, strong, name) {
  return buzz(ms, strong) ? Promise.resolve() : rejectUnsupported("expo-haptics." + name + "() — no vibration motor or permitted gamepad");
}
module.exports = {
  impactAsync: (style) => fire({light:15,soft:15,medium:30,rigid:40,heavy:60}[style] || 30, {light:.3,soft:.3,medium:.6,rigid:.8,heavy:1}[style] || .6, "impactAsync"),
  notificationAsync: async (type) => { const n = type === "error" ? 3 : type === "warning" ? 2 : 1; for (let i=0;i<n;i++){ if(!buzz(40,.8)) return rejectUnsupported("expo-haptics.notificationAsync() — no motor"); await new Promise(r=>setTimeout(r,90)); } },
  selectionAsync: () => fire(10, .25, "selectionAsync"),
  ImpactFeedbackStyle: { Light:"light", Medium:"medium", Heavy:"heavy", Rigid:"rigid", Soft:"soft" },
  NotificationFeedbackType: { Success:"success", Warning:"warning", Error:"error" },
};
