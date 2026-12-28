// SevynOS — expo-clipboard (S1, 2026-12-18). With a host Clipboard
// module (Sevyn.getTurboModule("Clipboard") — the same TextClipboard /
// Wayland selection as TextInput copy/paste) text round-trips for
// real. Without a host, get/set REJECT with ERR_SEVYNOS_UNSUPPORTED
// instead of the old inert ""/void fake success. Image/URL clipboard
// has no host verb: set resolves false, getImage null, getUrl rejects.
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");
function clipboardModule() {
  try {
    const sevyn = globalThis.Sevyn;
    if (!sevyn || typeof sevyn.getTurboModule !== "function") return null;
    const mod = sevyn.getTurboModule("Clipboard");
    if (
      !mod ||
      typeof mod.getString !== "function" ||
      typeof mod.setString !== "function"
    )
      return null;
    return mod;
  } catch {
    return null;
  }
}

function getStringAsync() {
  const mod = clipboardModule();
  if (!mod)
    return rejectUnsupported("expo-clipboard.getStringAsync() (no host clipboard)");
  try {
    return Promise.resolve(mod.getString()).then((v) => (v == null ? "" : String(v)));
  } catch (e) {
    return Promise.reject(e);
  }
}

function setStringAsync(content) {
  const mod = clipboardModule();
  if (!mod)
    return rejectUnsupported("expo-clipboard.setStringAsync() (no host clipboard)");
  try {
    return Promise.resolve(mod.setString(content));
  } catch (e) {
    return Promise.reject(e);
  }
}

module.exports = {
  getStringAsync,
  setStringAsync,
  hasStringAsync: () => getStringAsync().then((s) => s.length > 0),
  getImageAsync: () => Promise.resolve(null),
  setImageAsync: () => Promise.resolve(false),
  setUrlAsync: () => Promise.resolve(false),
  getUrlAsync: () => rejectUnsupported("expo-clipboard.getUrlAsync() (no URL clipboard)"),
  addClipboardListener: () => {
    warnUnsupported("expo-clipboard.addClipboardListener() (never fires)");
    return { remove() {} };
  },
  removeClipboardListener: () => {},
};
