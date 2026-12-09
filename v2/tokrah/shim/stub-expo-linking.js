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
module.exports = {
  getInitialURL: () => Promise.resolve(null),
  getLinkingURL: () => null,
  clearInitialURL: () => {},
  openURL: () => Promise.resolve(),
  canOpenURL: () => Promise.resolve(false),
  openSettings: () => Promise.resolve(),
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
