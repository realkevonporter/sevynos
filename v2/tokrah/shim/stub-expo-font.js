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
// @expo/vector-icons createIconSet registers its families under the
// RN font names 'ionicons' / 'material-community' / 'material'
// (the same aliases the host font registry maps to the bundled
// stems) and gates rendering on Font.isLoaded(fontName) after
// loadAsync({ [fontName]: <ttf asset> }). Accept those names too:
// rejecting them (S1, 2026-12-18) left every Tokrah vector icon
// gated blank on the GF65 while the fonts sat in the bundle.
const ALIASES = {
  ionicons: "Ionicons",
  "material-community": "MaterialCommunityIcons",
  material: "MaterialIcons",
  materialcommunityicons: "MaterialCommunityIcons",
  materialicons: "MaterialIcons",
};
function canonical(name) {
  if (typeof name !== "string") return name;
  if (BUNDLED.has(name)) return name;
  return ALIASES[name.toLowerCase()] || name;
}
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
  const lower = text.toLowerCase();
  return Array.from(BUNDLED).some((name) => lower.includes(name.toLowerCase()));
}

module.exports = {
  loadAsync: (fontMapOrFamily, source) => {
    const names = familyNames(fontMapOrFamily);
    if (typeof fontMapOrFamily === "string" && source !== undefined) {
      if (BUNDLED.has(canonical(fontMapOrFamily)) || sourceIsBundled(source)) {
        loaded.add(canonical(fontMapOrFamily));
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
        !BUNDLED.has(canonical(name)) &&
        !sourceIsBundled(fontMapOrFamily && fontMapOrFamily[name]),
    );
    if (unknown.length) {
      return rejectUnsupported(
        "expo-font.loadAsync(" +
          unknown.join(", ") +
          ") (font is not bundled in assets/fonts)",
      );
    }
    names.forEach((name) => loaded.add(canonical(name)));
    return Promise.resolve();
  },
  isLoaded: (family) => typeof family === "string" && loaded.has(canonical(family)),
  isLoading: () => false,
  useFonts: (fontMap) => {
    const names = familyNames(fontMap);
    const unknown = names.filter((name) => !loaded.has(canonical(name)));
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
