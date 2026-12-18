// SevynOS — expo-keep-awake honest reject (S1, 2026-12-18). Nothing
// keeps the display awake; activate rejects instead of resolving.
// deactivate is void fire-and-forget and stays void (nothing is
// active). useKeepAwake warns once instead of pretending.
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");
function useKeepAwake() {
  warnUnsupported("expo-keep-awake.useKeepAwake() (display may sleep)");
}
module.exports = {
  isAvailableAsync: () => Promise.resolve(false),
  activateKeepAwakeAsync: () =>
    rejectUnsupported("expo-keep-awake.activateKeepAwakeAsync()"),
  deactivateKeepAwake: () => {},
  deactivateKeepAwakeAsync: () => Promise.resolve(),
  useKeepAwake,
  default: useKeepAwake,
};
Object.defineProperty(module.exports, "__esModule", { value: true });
