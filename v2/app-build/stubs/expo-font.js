// SevynOS — expo-font, the REAL module (2026-12-21, Kevon's shim
// rule: a shim with an immediate problem is replaced, not patched).
// Replaces stub-expo-font.js, which hardcoded three bundled families
// and guessed isLoaded in JS (and blanked every Tokrah vector icon
// when it rejected @expo/vector-icons' lowercase family aliases).
//
// Backing: the host font registry (FreeType, painter + Fabric
// measurement registries kept in agreement) via Sevyn.fontLoad /
// Sevyn.fontIsLoaded. loadAsync registers each family with the host
// and resolves only on host success; isLoaded is host-truthful;
// useFonts is a real hook over loadAsync. Font sources: a Metro
// asset id / {uri} naming a bundled font, or a bundle-relative
// .ttf/.otf path (host confines paths to the bundle dir). Remote
// URLs are not fetched — they reject honestly.
"use strict";
const React = require("react");

function host() {
  const sevyn = typeof globalThis !== "undefined" ? globalThis.Sevyn : undefined;
  return sevyn &&
    typeof sevyn.fontLoad === "function" &&
    typeof sevyn.fontIsLoaded === "function"
    ? sevyn
    : null;
}

function fontError(message) {
  const error = new Error("[SevynOS expo-font] " + message);
  error.code = "ERR_SEVYNOS_FONT";
  return error;
}

const inFlight = new Set();

function sourcePath(source) {
  // Returns a bundle-relative path, "" for a bundled-asset source
  // (asset id / object without a usable uri — the host resolves the
  // family against assets/fonts), or null for an unsupported source.
  if (typeof source === "number") return "";
  const uri =
    typeof source === "string"
      ? source
      : source && typeof source === "object"
        ? source.uri || source.name || ""
        : "";
  if (!uri) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(uri)) return null; // remote/data URL
  const clean = uri.replace(/^file:\/\//, "").replace(/^\.\//, "");
  // Absolute device paths into the bundle's assets are fine to reduce
  // to the bundle-relative tail; anything else absolute is refused
  // by the host confinement anyway — pass the tail only when it is
  // recognisably an assets/ path.
  const assetsAt = clean.indexOf("assets/");
  if (clean.startsWith("/") && assetsAt >= 0) return clean.slice(assetsAt);
  return clean;
}

async function loadOne(family, source) {
  const sevyn = host();
  if (!sevyn)
    throw fontError(
      "host font registry unavailable (Sevyn.fontLoad missing); " +
        family +
        " was not loaded",
    );
  if (sevyn.fontIsLoaded(family)) return;
  const path = sourcePath(source);
  if (path === null)
    throw fontError("remote font sources are not fetched on SevynOS: " + family);
  inFlight.add(family);
  try {
    // Host registration is synchronous FreeType work; yield once so
    // isLoading observers and the hook see the in-flight state.
    await Promise.resolve();
    if (!sevyn.fontLoad(family, path) || !sevyn.fontIsLoaded(family))
      throw fontError(
        "host could not load font " +
          family +
          (path ? " from " + path : " (not bundled in assets/fonts)"),
      );
  } finally {
    inFlight.delete(family);
  }
}

function entries(fontMapOrFamily, source) {
  if (typeof fontMapOrFamily === "string") return [[fontMapOrFamily, source]];
  if (fontMapOrFamily && typeof fontMapOrFamily === "object")
    return Object.entries(fontMapOrFamily);
  return [];
}

async function loadAsync(fontMapOrFamily, source) {
  const list = entries(fontMapOrFamily, source);
  if (!list.length) throw fontError("loadAsync called with no fonts");
  for (const [family, src] of list) await loadOne(family, src);
}

function isLoaded(family) {
  const sevyn = host();
  return !!sevyn && typeof family === "string" && !!sevyn.fontIsLoaded(family);
}

function isLoading(family) {
  return typeof family === "string" && inFlight.has(family);
}

function useFonts(fontMap) {
  const list = entries(fontMap);
  const key = list.map(([family]) => family).join(",");
  const initiallyLoaded = list.length > 0 && list.every(([family]) => isLoaded(family));
  const [state, setState] = React.useState({
    loaded: initiallyLoaded,
    error: null,
  });
  React.useEffect(() => {
    let alive = true;
    if (state.loaded) return undefined;
    loadAsync(fontMap).then(
      () => {
        if (alive) setState({ loaded: true, error: null });
      },
      (error) => {
        if (alive) setState({ loaded: false, error });
      },
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return [state.loaded, state.error];
}

module.exports = {
  loadAsync,
  isLoaded,
  isLoading,
  useFonts,
  FontDisplay: { AUTO: 0, BLOCK: 1, SWAP: 2, FALLBACK: 3, OPTIONAL: 4 },
};
