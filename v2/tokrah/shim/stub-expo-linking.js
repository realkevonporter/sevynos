// SevynOS M6 — `expo-linking` stub. The real package calls
// requireNativeModule('ExpoLinking') at load and there is no such
// module on the SevynOS host, so the real JS cannot load. The stub
// keeps the JS API shape: no initial URL (the host has no deep-link
// delivery in M6), openURL/canOpenURL resolve without doing anything.
// getLinkingURL is the SYNC getter expo-router's linking.js calls on
// the iOS path at startup (ContextNavigator -> getInitialURL) —
// without it the root render throws "Linking.getLinkingURL is not a
// function" and the app never commits (Tokrah launch, throw #7).
// createURL mirrors the real shape for a bare app with a custom
// scheme (Tokrah's app.json scheme is "tokrah", no hostUri, not
// Expo-hosted): `<scheme>://<path>`. It must carry a scheme — the
// first version returned the bare `tokrah.app/<path>`, which the
// router parsed as a relative path and doubled into the unmatched
// route `tokrah.app//tokrah.app//` (Tokrah launch, throw #9).
"use strict";
// W7 Wave E: openURL is real — http(s) opens in the Sevyn Browser
// app via `sevyn browser open`; other schemes have no handler
// registry yet and reject honestly instead of silently no-oping.

function hostExec(cmd) {
  if (typeof Sevyn !== "undefined" && Sevyn && typeof Sevyn.execAsync === "function")
    return Sevyn.execAsync(cmd);
  if (typeof Sevyn !== "undefined" && Sevyn && typeof Sevyn.exec === "function")
    return Promise.resolve(Sevyn.exec(cmd));
  return Promise.resolve(null);
}
function quote(s) {
  return (
    '"' +
    String(s)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\$/g, "\\$")
      .replace(/`/g, "\\`") +
    '"'
  );
}
function execOk(raw) {
  return typeof raw === "string" && !/^ERR/.test(raw) && !/^[1-9][0-9]*\n/.test(raw);
}

module.exports = {
  getInitialURL: () => Promise.resolve(null),
  getLinkingURL: () => null,
  clearInitialURL: () => {},
  openURL: async (url) => {
    if (!/^https?:\/\//i.test(String(url)))
      throw new Error("No SevynOS handler for URL scheme: " + String(url).split(":")[0]);
    const raw = await hostExec("sevyn browser open " + quote(url));
    if (raw === null) throw new Error("SevynOS host unavailable");
    if (!execOk(raw)) throw new Error("sevyn browser open failed: " + raw);
  },
  canOpenURL: (url) => Promise.resolve(/^https?:\/\//i.test(String(url))),
  openSettings: async () => {
    // Deep-link to Privacy & Security (per-app camera/mic toggles):
    // Settings consumes the settings.section status key on mount /
    // focus, same as the launcher search.
    try {
      if (typeof Sevyn !== "undefined" && Sevyn && typeof Sevyn.setStatus === "function")
        Sevyn.setStatus("settings.section", "privacy");
    } catch {
      /* Settings still opens on its default pane */
    }
    await hostExec("sevyn app open settings");
  },
  addEventListener: () => ({ remove() {} }),
  removeEventListener: () => {},
  createURL: (path = "", { scheme = "tokrah", isTripleSlashed = false } = {}) =>
    `${scheme}:${isTripleSlashed ? "/" : ""}/${path ? String(path) : ""}`,
  parse: (url) => {
    try {
      const parsed = new URL(url);
      const queryParams = {};
      parsed.searchParams.forEach((value, key) => {
        queryParams[key] = decodeURIComponent(value);
      });
      return {
        hostname: parsed.hostname || "",
        path: (parsed.pathname || "").replace(/^\//, ""),
        queryParams,
        scheme: (parsed.protocol || "").replace(/:$/, ""),
        url,
      };
    } catch {
      return { path: "", queryParams: {}, hostname: "", scheme: "", url };
    }
  },
  useURL: () => null,
};
