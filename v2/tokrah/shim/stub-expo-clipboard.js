// SevynOS — expo-clipboard stub (M6 inert; W6 delegates to the host).
//
// When the host provides a Clipboard TurboModule (B2 #397 —
// Sevyn.getTurboModule("Clipboard"), shaped by the
// TurboModuleRegistry stub into the NativeClipboard spec:
// getString() => Promise<string>, setString(content) => void), this
// stub delegates to it, so expo-clipboard round-trips with the
// renderer's TextInput copy/paste and the RN Clipboard API. When there
// is no host (Node harness, a bundle run without Sevyn) or the host
// does not provide the module, it falls back to the M6 inert behaviour
// (empty string / resolved void) instead of throwing at import time.
//
// The TurboModuleRegistry is required lazily, at call time — not at
// module load — so a circular import can never kill the mount, and so
// the host only needs to exist by the time the app asks for the
// clipboard. In Fabric mode the same stub file is used: the registry
// stub is still the adapter (the host provides Sevyn.getTurboModule,
// not a TurboModuleBinding), so the lazy require resolves to the stub
// in both renderers.
function clipboardModule() {
  try {
    const registry = require("react-native/Libraries/TurboModule/TurboModuleRegistry");
    if (!registry || typeof registry.get !== "function") return null;
    const mod = registry.get("Clipboard");
    // The registry stub returns a no-op Proxy when the host provides
    // nothing — its getString returns undefined, not a Promise. Treat
    // a module whose getString is not a function as absent.
    if (!mod || typeof mod.getString !== "function") return null;
    return mod;
  } catch {
    return null;
  }
}

function getStringAsync() {
  const mod = clipboardModule();
  if (!mod) return Promise.resolve("");
  try {
    return Promise.resolve(mod.getString()).then((v) => (v == null ? "" : String(v)));
  } catch (e) {
    return Promise.reject(e);
  }
}

function setStringAsync(content) {
  const mod = clipboardModule();
  if (!mod) return Promise.resolve();
  try {
    const r = mod.setString(content);
    return Promise.resolve(r);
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
  getUrlAsync: () => Promise.resolve(""),
  addClipboardListener: () => ({ remove() {} }),
  removeClipboardListener: () => {},
};
