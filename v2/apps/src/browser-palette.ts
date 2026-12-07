// SevynOS v2 — Browser chrome palette (macOS Safari look).
//
// One palette per mode: the manifest's rule is every color token a
// light/dark pair, so the Safari chrome (toolbar, tab strip, start
// page) is specified in both. The mode comes from `sevyn settings
// get mode` (sevyn.c SETTINGS_KEYS; "dark" is the system default),
// read once on mount — the readAccent pattern Files.tsx uses.
// There is no live mode subscription for apps yet: changing the
// mode in Settings applies to the Browser on its next launch.
//
// The title bar is NOT in this palette: it stays Sevyn.appColor
// (#0ea5e9) in both modes — m5/m9/m13 find the Browser window by
// scanning for that colour (see Browser.tsx).

import { runCli, parseField } from "./cli";
import { tokens } from "../../rn/renderer/tokens";
import { resolveAccent, selectionTint } from "./theme";

export type BrowserMode = "light" | "dark";

export interface BrowserPalette {
  // Chrome surfaces.
  toolbar: string; // tab strip + toolbar row
  field: string; // address field + active tab
  page: string; // content-area backdrop (the start page scrolls on it)
  card: string; // start page card
  panel: string; // suggestion cards + privacy card, on the card
  statusBg: string;
  // 3-tier elevation (redesign, 2026-12-07): page → toolbar
  // surface → field, separated by explicit 1px borders — the tiers
  // are the mockup's --m-page → --m-toolbar → --m-field, and the
  // border is its --m-border. `hover` is the control/tab hover
  // fill (tokens.color[mode].hover — the same fill pressed uses:
  // there is no separate pressed token).
  border: string;
  hover: string;
  // Text.
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  statusText: string;
  // Signal (accent is signal-only — never chrome).
  accentText: string;
  editBg: string;
  danger: string;
  // Skeleton preview thumbnails (Suggestions).
  skeleton: string;
  skeletonLine: string;
}

const c = tokens.color;

export const lightPalette: BrowserPalette = {
  toolbar: c.light.sunken,
  field: c.light.elevated,
  page: c.light.sunken,
  card: c.light.elevated,
  panel: c.light.sunken,
  statusBg: c.light.border,
  border: c.light.border,
  hover: c.light.hover,
  textPrimary: c.light.textPrimary,
  textSecondary: c.light.textSecondary,
  textMuted: c.light.textMuted,
  statusText: c.light.textSecondary,
  accentText: tokens.accent.accents.violet.light,
  editBg: "#5B5BD61F",
  danger: c.danger.light,
  skeleton: c.light.sunken,
  skeletonLine: c.light.border,
};

export const darkPalette: BrowserPalette = {
  toolbar: c.dark.sunken,
  field: c.dark.elevated,
  page: c.dark.appBody,
  card: c.dark.surface,
  panel: c.dark.sunken,
  statusBg: c.dark.surface,
  border: c.dark.border,
  hover: c.dark.hover,
  textPrimary: c.dark.textPrimary,
  textSecondary: c.dark.textSecondary,
  textMuted: c.dark.textMuted,
  statusText: c.dark.textSecondary,
  accentText: tokens.accent.accents.violet.dark,
  editBg: "#8B8BFF33",
  danger: c.danger.dark,
  skeleton: c.dark.hover,
  skeletonLine: c.dark.border,
};

export function readBrowserMode(): BrowserMode {
  const { code, out } = runCli("sevyn settings get mode");
  if (code !== 0) return "dark";
  return parseField(out, "mode") === "light" ? "light" : "dark";
}

/**
 * The palette for the mode + the user's accent (violet default).
 * The accent is signal only here (Edit pill, Privacy Report marks);
 * the chrome itself is the neutral pair.
 */
export function paletteFor(
  mode: BrowserMode,
  accentName: string | null = "violet",
): BrowserPalette {
  const base = mode === "light" ? lightPalette : darkPalette;
  return {
    ...base,
    accentText: resolveAccent(accentName, mode).fill,
    editBg: selectionTint(accentName, mode, mode === "light" ? 0.12 : 0.2),
  };
}
