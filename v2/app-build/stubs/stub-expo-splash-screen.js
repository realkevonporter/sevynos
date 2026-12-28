// SevynOS — expo-splash-screen honest state (S1, 2026-12-18). No
// splash screen exists on the host. preventAutoHide/hide resolve
// FALSE (never true) so callers checking the result learn no splash
// was held or hidden, without an unhandled rejection at startup.
"use strict";
const { warnUnsupported } = require("./unsupported.js");
module.exports = {
  preventAutoHideAsync: () => {
    warnUnsupported("expo-splash-screen.preventAutoHideAsync() (no splash)");
    return Promise.resolve(false);
  },
  hideAsync: () => {
    warnUnsupported("expo-splash-screen.hideAsync() (no splash)");
    return Promise.resolve(false);
  },
  hide: () => {
    warnUnsupported("expo-splash-screen.hide() (no splash)");
  },
};
