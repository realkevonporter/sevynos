// SevynOS — expo-font (S1, 2026-12-18). The host font registry
// auto-loads the fonts bundled in the .sevyn at assets/fonts/*.ttf —
// for Tokrah that is exactly the three @expo/vector-icons families
// packed by make-tokrah-bundle.py (Ionicons, MaterialCommunityIcons,
// MaterialIcons). Those families truthfully report loaded. Any other
// family is NOT loaded: isLoaded returns false and loadAsync rejects
// instead of the old isLoaded(anything)=true. @expo/vector-icons
// createIconSet awaits loadAsync and gates on isLoaded for its own
// bundled family, which stays true.
"use strict";
const { rejectUnsupported, unsupportedError } = require("./unsupported.js");
const BUNDLED = new Set(["Ionicons", "MaterialCommunityIcons", "MaterialIcons"]);
const loaded = new Set(BUNDLED);

function familyNames(fontMapOrFamily) {
  if (typeof fontMapOrFamily === "string") return [fontMapOrFamily];
  if (fontMapOrFamily && typeof fontMapOrFamily === "object")
    return Object.keys(fontMapOrFamily);
  return [];
}
function sourceIsBundled(source) {
  const text =
    typeof source === "string"
      ? source
      : source && typeof source === "object"
        ? String(source.uri || source.name || "")
        : "";
  return Array.from(BUNDLED).some((name) => text.includes(name));
}

module.exports = {
  loadAsync: (fontMapOrFamily, source) => {
    const names = familyNames(fontMapOrFamily);
    if (typeof fontMapOrFamily === "string" && source !== undefined) {
      if (BUNDLED.has(fontMapOrFamily) || sourceIsBundled(source)) {
        loaded.add(fontMapOrFamily);
        return Promise.resolve();
      }
      return rejectUnsupported(
        "expo-font.loadAsync(" +
          fontMapOrFamily +
          ") (font is not bundled in assets/fonts)",
      );
    }
    const unknown = names.filter(
      (name) =>
        !BUNDLED.has(name) && !sourceIsBundled(fontMapOrFamily && fontMapOrFamily[name]),
    );
    if (unknown.length) {
      return rejectUnsupported(
        "expo-font.loadAsync(" +
          unknown.join(", ") +
          ") (font is not bundled in assets/fonts)",
      );
    }
    names.forEach((name) => loaded.add(name));
    return Promise.resolve();
  },
  isLoaded: (family) => typeof family === "string" && loaded.has(family),
  isLoading: () => false,
  useFonts: (fontMap) => {
    const names = familyNames(fontMap);
    const unknown = names.filter((name) => !loaded.has(name));
    if (!unknown.length) return [true, null];
    return [
      false,
      unsupportedError(
        "expo-font.useFonts(" + unknown.join(", ") + ") (font is not bundled)",
      ),
    ];
  },
  FontDisplay: { AUTO: 0, BLOCK: 1, SWAP: 2, FALLBACK: 3, OPTIONAL: 4 },
};
