"use strict";
// SevynOS — react-native-ar-effects catalogue data for Tokrah.
//
// The generic native-module stub returned a callable proxy for
// CATALOGUE_FILTERS, so Tokrah's camera Effects drawer called
// `.map` on a function and got undefined instead of filter chips.
// SevynOS does not run the package's MediaPipe/native compositors
// yet, but the catalogue itself is plain data: expose the real
// filter/gift ids and names so camera/live/call pickers render and
// selection state stays stable. Rendering an anchored AR effect is
// still not claimed here; Tokrah's own tint preview is what paints
// for the colour-grade filters on SevynOS.

function effect(id, name, kind, tags) {
  return {
    id,
    kind,
    name,
    formatVersion: 1,
    version: 1,
    tags,
    renderPath: kind === "gift" ? "viewer-overlay" : "pre-encode",
    animation: { mode: kind === "gift" ? "once" : "loop" },
    anchors: [],
    shapes: [],
    assets: [],
    trackingLostFallback: kind === "gift" ? "banner" : "hide",
  };
}

const GOLDEN_SHADES = effect("golden-shades", "Golden Shades", "filter", [
  "funny",
  "glasses",
]);
const WARM_SUNSET = effect("warm-sunset", "Warm Sunset", "filter", ["grade", "warm"]);
const CAT_EARS = effect("cat-ears", "Cat Ears", "filter", ["funny", "animal", "ears"]);
const BUNNY_EARS = effect("bunny-ears", "Bunny Ears", "filter", [
  "funny",
  "animal",
  "ears",
]);
const CROWN_ROYAL = effect("crown-royal", "Royal Crown", "filter", [
  "funny",
  "crown",
  "royal",
]);
const HALO_ANGEL = effect("halo-angel", "Angel Halo", "filter", [
  "funny",
  "angel",
  "halo",
]);
const NERD_GLASSES = effect("nerd-glasses", "Nerd Glasses", "filter", [
  "funny",
  "glasses",
]);
const CLOWN_NOSE = effect("clown-nose", "Clown Nose", "filter", [
  "funny",
  "clown",
  "nose",
]);
const KITTY_WHISKERS = effect("kitty-whiskers", "Kitty Whiskers", "filter", [
  "funny",
  "animal",
  "whiskers",
]);
const HANDLEBAR_MUSTACHE = effect("handlebar-mustache", "Handlebar Mustache", "filter", [
  "funny",
  "mustache",
]);
const COOL_MINT = effect("cool-mint", "Cool Mint", "filter", ["grade", "cool"]);
const NOIR = effect("noir", "Noir", "filter", ["grade", "mono"]);
const VIVID_POP = effect("vivid-pop", "Vivid Pop", "filter", ["grade", "vivid"]);

const GOLDEN_ORB_GIFT = effect("golden-orb", "Golden Orb", "gift", ["gift", "orb"]);
const LOVE_HEART_GIFT = effect("love-heart", "Love Heart", "gift", ["gift", "heart"]);
const SUPER_STAR_GIFT = effect("super-star", "Super Star", "gift", ["gift", "star"]);

const CATALOGUE_FILTERS = [
  GOLDEN_SHADES,
  WARM_SUNSET,
  CAT_EARS,
  BUNNY_EARS,
  CROWN_ROYAL,
  HALO_ANGEL,
  NERD_GLASSES,
  CLOWN_NOSE,
  KITTY_WHISKERS,
  HANDLEBAR_MUSTACHE,
  COOL_MINT,
  NOIR,
  VIVID_POP,
];
const CATALOGUE_GIFTS = [GOLDEN_ORB_GIFT, LOVE_HEART_GIFT, SUPER_STAR_GIFT];
const CATALOGUE = [...CATALOGUE_FILTERS, ...CATALOGUE_GIFTS];
const SAMPLE_FILTERS = [GOLDEN_SHADES, WARM_SUNSET];

function getEffectById(id) {
  const found = CATALOGUE.find((entry) => entry.id === id);
  if (!found) throw new Error('Unknown catalogue effect id "' + id + '"');
  return found;
}

function getEffectsByTag(tag) {
  return CATALOGUE.filter((entry) => entry.tags.includes(tag));
}

module.exports = {
  CATALOGUE,
  CATALOGUE_FILTERS,
  CATALOGUE_GIFTS,
  SAMPLE_FILTERS,
  GOLDEN_SHADES,
  WARM_SUNSET,
  CAT_EARS,
  BUNNY_EARS,
  CROWN_ROYAL,
  HALO_ANGEL,
  NERD_GLASSES,
  CLOWN_NOSE,
  KITTY_WHISKERS,
  HANDLEBAR_MUSTACHE,
  COOL_MINT,
  NOIR,
  VIVID_POP,
  GOLDEN_ORB_GIFT,
  LOVE_HEART_GIFT,
  SUPER_STAR_GIFT,
  getEffectById,
  getEffectsByTag,
};
Object.defineProperty(module.exports, "__esModule", { value: true });
