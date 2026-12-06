// SevynOS v2 — P2 facelift foundation: the shared shell theme module.
//
// The mirror of v2/apps/src/theme.ts for the shell bundle (the two
// bundles build separately, so the helper lives in both trees —
// the same mirror the icons.ts path helpers already use). The pure
// helpers here are identical to the apps module; what differs is
// the IO: the shell does NOT read the mode itself. Shell.tsx owns
// the one `sevyn settings get mode` read and passes `mode` down as
// a prop, so every shell surface below takes the mode as a prop
// and never re-reads the setting.
//
// Token source: v2/rn/renderer/tokens.js, the runnable
// transcription of layout-manifest/tokens.json (pinned by
// v2/rn/renderer/test/tokens-test.js). Do NOT copy token values
// into this file — read them from `tokens`.
//
// Accent is signal only (tokens.accent.neverAppliesTo: window
// chrome, body text, app icon colors, wallpaper). Resolve it
// through resolveAccent(): the host painter only accepts #hex /
// rgb() / rgba() / white / black / transparent (v2/rn/host/
// common.cc parseColor) — passing the accent NAME ("violet") as a
// colour paints nothing. That was the Control Center volume-fill
// bug this module fixes.

import { tokens } from "../../rn/renderer/tokens";
import type { ModeColors, Tokens, TypeStyle } from "../../rn/renderer/tokens";
import { normalizeAccent, type FileIconAccent } from "./icons";

export { tokens };
export type { ModeColors, Tokens, TypeStyle };
export type { FileIconAccent };

// The same "dark" | "light" as ControlCenter's ShellMode (kept
// separate so this module never imports a component file).
export type ThemeMode = "light" | "dark";

export const DEFAULT_THEME_MODE: ThemeMode = "dark";

/** The mode, repaired to dark when the stored value is unknown. */
export function normalizeThemeMode(value: string | null | undefined): ThemeMode {
  return value === "light" ? "light" : "dark";
}

/** The colour pair for a mode (light/dark are both first-class). */
export function colorsFor(mode: ThemeMode): ModeColors {
  return tokens.color[mode];
}

export interface ResolvedAccent {
  /** The accent name, repaired to violet when unknown. */
  name: FileIconAccent;
  /** The fill for the mode (selection, toggles, progress, AI button). */
  fill: string;
  /** The label colour on the fill. */
  onFill: string;
  /** The text colour for the accent (links, active labels). */
  text: string;
}

/**
 * The accent, resolved to real colours for the mode. `text` is the
 * light text variant in light mode; in dark mode it is the fill
 * itself — the lifted dark fill is what reads as accent text on a
 * dark surface (tokens.accent carries no separate dark text).
 */
export function resolveAccent(name: string | null, mode: ThemeMode): ResolvedAccent {
  const accentName = normalizeAccent(name);
  const accent = tokens.accent.accents[accentName];
  return {
    name: accentName,
    fill: accent[mode],
    onFill: accent.onFill[mode],
    text: mode === "light" ? accent.textLight : accent[mode],
  };
}

/** The accent fill for the mode — the one-line form (see the header). */
export function accentFill(name: string | null, mode: ThemeMode): string {
  return resolveAccent(name, mode).fill;
}

/**
 * The accent fill at an alpha, as #RRGGBBAA (the host accepts
 * 9-char hex) — the selection tint. `alpha` comes from the
 * surface's token (files.selectionAlpha, desktopIcons.
 * selectionAlpha), never an invented number.
 */
export function selectionTint(
  name: string | null,
  mode: ThemeMode,
  alpha: number,
): string {
  const fill = resolveAccent(name, mode).fill;
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();
  return fill + a;
}

/**
 * A token type style as an RN text style. lineHeight is the
 * style's ratio × size (RN semantics: absolute points);
 * letterSpacing is the style's tracking. Weight maps to the faces
 * the stack has (DejaVu regular + bold only — see tokens.js):
 * semibold renders on the bold face, medium on the regular face.
 */
export function typeStyleFor(style: TypeStyle): {
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  fontWeight: "normal" | "semibold" | "bold";
} {
  const weight =
    style.weight === "bold"
      ? "bold"
      : style.weight === "semibold"
        ? "semibold"
        : "normal";
  return {
    fontSize: style.size,
    lineHeight: Math.round(style.size * (style.lineHeight ?? 1.23)),
    letterSpacing: style.tracking ?? 0,
    fontWeight: weight,
  };
}

/** A named token type style (body, title1, dialogTitle, …) as an RN style. */
export function typeStyle(name: Exclude<keyof Tokens["type"], "minimum">): {
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  fontWeight: "normal" | "semibold" | "bold";
} {
  return typeStyleFor(tokens.type[name]);
}

export type ControlState =
  "default" | "active" | "hover" | "pressed" | "disabled" | "focused";

/**
 * The state styles (manifest §1 principle 4: states are part of
 * the layout). Where the manifest has no token, the rule is
 * written here and nowhere else:
 * - active (selected row/item): the accent tint at the surface's
 *   selection alpha — pass the surface's token alpha.
 * - hover: the mode's hover fill.
 * - pressed: the hover fill — no separate pressed token exists.
 * - disabled: opacity 0.5 (P2 convention — no disabled token
 *   exists in the manifest).
 * - focused: a 2px accent ring (the focus ring is accent signal).
 */
export function stateStyle(
  mode: ThemeMode,
  state: ControlState,
  accentName: string | null = "violet",
  selectionAlpha: number = tokens.files.selectionAlpha[mode],
): {
  backgroundColor?: string;
  borderColor?: string;
  borderWidth?: number;
  opacity?: number;
} {
  switch (state) {
    case "active":
      return { backgroundColor: selectionTint(accentName, mode, selectionAlpha) };
    case "hover":
    case "pressed":
      return { backgroundColor: tokens.color[mode].hover };
    case "disabled":
      return { opacity: 0.5 };
    case "focused":
      return { borderColor: accentFill(accentName, mode), borderWidth: 2 };
    case "default":
    default:
      return {};
  }
}

export type DesktopIconSizeName = "small" | "medium" | "large";

/**
 * The desktop-icon size bucket for a tile of `tileSize` px
 * (tokens.desktopIcons.sizes): the dock tiles (40–64px) and the
 * desktop grid (36/48/64) share these buckets, so a tile's corner
 * radius and label size come from here, never a fresh formula.
 * The icon PNG itself is one master per app (see icons.ts) — the
 * host painter scales it to every size.
 */
export function appIconSizeFor(tileSize: number): {
  size: DesktopIconSizeName;
  gapX: number;
  gapY: number;
  icon: number;
  iconRadius: number;
  labelSize: number;
  tileHeight: number;
  tileWidth: number;
} {
  const sizes = tokens.desktopIcons.sizes;
  if (tileSize <= 40) return { size: "small", ...sizes.small };
  if (tileSize <= 56) return { size: "medium", ...sizes.medium };
  return { size: "large", ...sizes.large };
}
