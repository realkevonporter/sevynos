// Sevyn Browser — palette. Mockup target (sevyn-browser-mockup):
// dark violet glass, accent #5B5BD6 signal-only, Safari chrome
// tiers page → toolbar → field with 1px borders. Light pair for
// every token (manifest rule); mode read once on mount from
// `sevyn settings get mode`, dark default — same as the old Browser.

export interface Palette {
  page: string;
  toolbar: string;
  field: string;
  card: string;
  panel: string;
  border: string;
  hover: string;
  sidebar: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentText: string;
  onAccent: string;
  danger: string;
  success: string;
  privateBg: string;
  privateText: string;
}

export const darkPalette: Palette = {
  page: "#141126",
  toolbar: "#1c1a24",
  field: "#262626",
  card: "#1d1936",
  panel: "#17142a",
  border: "#3f3a5e",
  hover: "#2a2160",
  sidebar: "#100e1e",
  textPrimary: "#f5f5f7",
  textSecondary: "#c9c4ee",
  textMuted: "#8f89b8",
  accent: "#5B5BD6",
  accentText: "#a99bff",
  onAccent: "#ffffff",
  danger: "#f87171",
  success: "#34d399",
  privateBg: "#0b0918",
  privateText: "#c9c2ff",
};

export const lightPalette: Palette = {
  page: "#f2f2f7",
  toolbar: "#e8e8ee",
  field: "#ffffff",
  card: "#ffffff",
  panel: "#f2f2f7",
  border: "#d1d1d6",
  hover: "#e0e0ea",
  sidebar: "#ececf2",
  textPrimary: "#1c1c1e",
  textSecondary: "#48484a",
  textMuted: "#8e8e93",
  accent: "#5B5BD6",
  accentText: "#5B5BD6",
  onAccent: "#ffffff",
  danger: "#b91c1c",
  success: "#047857",
  privateBg: "#1c1c1e",
  privateText: "#c9c2ff",
};

export function paletteFor(mode: "light" | "dark"): Palette {
  return mode === "light" ? lightPalette : darkPalette;
}
