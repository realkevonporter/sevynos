// Stand-in for real react-native's TurboModuleRegistry. The real file
// has ONLY named exports (get / getEnforcing) — no default export — so
// this stub must not define one either: Babel's _interopNamespace
// copies `default` as a getter and then assigns it, which throws.
// Any turbo module resolves to a no-op Proxy module — except the
// modules the host provides through Sevyn.getTurboModule (below).
"use strict";

// Host-provided TurboModules (B2, clipboard fix 4c): the host installs
// Sevyn.getTurboModule(name) before the bundle evaluates
// (sevyn-rn-host.cc installSevyn). When it returns a module, shape it
// into the vendored spec exactly — the spec is the contract the app
// code was written against, and this stub is the only adapter between
// the host's synchronous primitives and that spec.
//
// Clipboard (NativeClipboard spec): getString() => Promise<string>,
// setString(content: string) => void, getConstants() => {}. The host
// module's getString/setString are the same TextClipboard / Wayland
// selection as Sevyn.clipboardRead/Write, so the standard RN Clipboard
// API round-trips with the renderer's TextInput copy/paste. When there
// is no host (node tests, a bundle run without Sevyn) or the host does
// not provide the module yet, fall through to the no-op Proxy below —
// the old behaviour — instead of throwing at import time. The lookup
// happens on every get/getEnforcing call, not at module load, so the
// host only needs to exist by the time the app asks for the module.
function hostModule(name) {
  try {
    const sevyn = globalThis.Sevyn;
    if (!sevyn || typeof sevyn.getTurboModule !== "function") return null;
    const mod = sevyn.getTurboModule(name);
    if (!mod || typeof mod !== "object") return null;
    if (name === "Clipboard") {
      if (typeof mod.getString !== "function" || typeof mod.setString !== "function")
        return null;
      return {
        getConstants: () =>
          typeof mod.getConstants === "function" ? mod.getConstants() : {},
        getString: () => {
          try {
            return Promise.resolve(mod.getString());
          } catch (e) {
            return Promise.reject(e);
          }
        },
        setString: (content) => {
          mod.setString(content);
        },
      };
    }
    return null;
  } catch {
    return null;
  }
}

function makeModule() {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        // Real RN's Dimensions module calls
        // NativeDeviceInfo.getConstants().Dimensions at load; the
        // host window is 800x500, so answer with that.
        if (prop === "getConstants")
          return () => ({
            Dimensions: {
              window: { width: 800, height: 500, scale: 1, fontScale: 1 },
              screen: { width: 800, height: 500, scale: 1, fontScale: 1 },
            },
          });
        if (prop === "then") return undefined;
        return () => undefined;
      },
    },
  );
}

module.exports = {
  get: (name) => hostModule(name) || makeModule(),
  getEnforcing: (name) => hostModule(name) || makeModule(),
};
