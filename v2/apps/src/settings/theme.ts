// FABRIC SETTINGS COPY of v2/apps/src/theme.ts — kept in sync by
// v2/apps/test/messages-fabric-sync-test.js. Metro watchFolders are
// [SRC_DIR, TOOLCHAIN, VENDOR], so a Fabric app source dir cannot
// import ../../rn/renderer/tokens from the repo tree; the tokens
// live next to this file (./tokens.js + ./tokens.d.ts, verbatim
// copies of v2/rn/renderer/tokens.*). Only the two import lines
// below differ from the canonical file — do NOT edit this copy
// logic; edit v2/apps/src/theme.ts and re-sync.

// SevynOS v2 — P2 facelift foundation: the shared app theme module.
//
// The manifest's tokens as the app-side source of truth
// (layout-manifest/tokens.json + MANIFEST.md). No app invents its
// own gaps or colours after this — every app imports this module.
//
// How the tokens get here: TS cannot import the manifest JSON
// directly (the apps/shell tsconfigs use moduleResolution
// "bundler" with allowJs false, noEmit, and NO resolveJsonModule,
// and their include is ["src"] only), so the runnable copy is
// v2/rn/renderer/tokens.js — a transcription of tokens.json,
// pinned to it by v2/rn/renderer/test/tokens-test.js. This module
// re-exports that object and adds the app-side API on top: the
// mode, the accent resolver, the type scale as RN styles, the
// state styles, and the icon-size buckets. Do NOT copy token
// values into this file — read them from `tokens`.
//
// Mode: the single source of truth is the `mode` setting (sevyn.c
// SETTINGS_KEYS, dark default) — the same setting the shell reads
// and the Control Center + Settings → Appearance write. There is
// no live mode subscription for apps yet: an app reads the mode
// once on mount (useTheme), so a mode change in Settings applies
// to the app on its next launch — the same read-on-mount rule the
// Browser palette already uses (browser-palette.ts). The switch
// itself is instant: motion.modeSwitch (200ms) is the transition
// budget, not a fade.
//
// Accent: the user's accent is signal only — selection, focus
// rings, active controls, toggles, progress, links, the AI
// button. It NEVER colours window chrome, body text, app icon
// colours, or the wallpaper (tokens.accent.neverAppliesTo).
// Resolve it through resolveAccent(): the host painter only
// accepts #hex / rgb() / rgba() / white / black / transparent
// (v2/rn/host/common.cc parseColor) — passing the accent NAME
// ("violet") as a colour paints nothing. That was the Control
// Center volume-fill bug this module fixes.

import * as React from "react";
import { tokens } from "./tokens";
import type { ModeColors, Tokens, TypeStyle } from "./tokens";
import { runCli, runCliAsync, parseField } from "./cli";
import { normalizeAccent, type FileIconAccent } from "./icons";

export { tokens };
export type { ModeColors, Tokens, TypeStyle };
export type { FileIconAccent };

export type ThemeMode = "light" | "dark";

export const DEFAULT_THEME_MODE: ThemeMode = "dark";

/** The mode, repaired to dark when the stored value is unknown. */
export function normalizeThemeMode(value: string | null | undefined): ThemeMode {
  return value === "light" ? "light" : "dark";
}

/** The mode in effect, read from the `mode` setting (dark default). */
export function readThemeMode(): ThemeMode {
  try {
    const { code, out } = runCli("sevyn settings get mode");
    if (code !== 0) return DEFAULT_THEME_MODE;
    return normalizeThemeMode(parseField(out, "mode"));
  } catch (e) {
    // A throw here used to blank the whole window: the reconciler
    // swallows a first-render throw and mounts an empty tree (the same
    // GF65 blank-Camera class — the Camera's own reads were protected
    // but useTheme runs first, so this is the read that threw). Dark is
    // the safe degradation, and the throw is logged.
    Sevyn.log("THEME mode read failed: " + (e instanceof Error ? e.message : String(e)));
    return DEFAULT_THEME_MODE;
  }
}

/** The user's accent name, read from the `accent` setting. */
export function readAccentSetting(): string | null {
  try {
    const { out } = runCli("sevyn settings get accent");
    return parseField(out, "accent");
  } catch (e) {
    // See readThemeMode: a throw at mount used to blank the window.
    // Null is the safe degradation — normalizeAccent(null) is violet.
    Sevyn.log(
      "THEME accent read failed: " + (e instanceof Error ? e.message : String(e)),
    );
    return null;
  }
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

export interface AppTheme {
  mode: ThemeMode;
  colors: ModeColors;
  accent: FileIconAccent;
  accentFill: string;
}

/**
 * The app theme: mode + accent from the settings store, read on
 * mount and re-read on every status push — Settings publishes
 * `settings.changed` after each write, so changes apply
 * instantly OS-wide (S2). App bodies pick their pair
 * from `colors` (colors.appBody, colors.surface, colors.
 * textPrimary, …) and never hardcode a light fill.
 *
 * First frame first (black stock apps round 2): the reads are
 * ASYNC (runCliAsync, off the JS thread) and the first render
 * uses the cached/default theme, so a slow or hung
 * `sevyn settings get` can never block the first present behind
 * a black window — the sync read in the useState initializer
 * did exactly that (up to the host's 10 s exec deadline, twice,
 * before any commit). The stored theme applies a tick later;
 * later mounts in the same process start from the cache.
 */
let cachedMode: ThemeMode | null = null;
let cachedAccent: FileIconAccent | null = null;

async function readThemeAsync(): Promise<{
  mode: ThemeMode;
  accent: FileIconAccent;
}> {
  try {
    const modeRes = await runCliAsync("sevyn settings get mode");
    const accentRes = await runCliAsync("sevyn settings get accent");
    return {
      mode:
        modeRes.code === 0
          ? normalizeThemeMode(parseField(modeRes.out, "mode"))
          : DEFAULT_THEME_MODE,
      accent: normalizeAccent(parseField(accentRes.out, "accent")),
    };
  } catch (e) {
    Sevyn.log("THEME async read failed: " + (e instanceof Error ? e.message : String(e)));
    return { mode: DEFAULT_THEME_MODE, accent: normalizeAccent(null) };
  }
}

export function useTheme(): AppTheme {
  const [mode, setMode] = React.useState<ThemeMode>(
    () => cachedMode ?? DEFAULT_THEME_MODE,
  );
  const [accent, setAccent] = React.useState<FileIconAccent>(
    () => cachedAccent ?? normalizeAccent(null),
  );
  React.useEffect(() => {
    let live = true;
    const refresh = (): void => {
      void readThemeAsync().then((t) => {
        cachedMode = t.mode;
        cachedAccent = t.accent;
        if (!live) return;
        setMode(t.mode);
        setAccent(t.accent);
      });
    };
    refresh();
    // Instant live-apply (Settings RN rebuild S2): Settings publishes
    // `settings.changed` after every settings write; re-read mode +
    // accent on any status push so a theme/accent change repaints
    // this app immediately, Settings still open — no relaunch.
    if (typeof Sevyn.onStatus === "function") Sevyn.onStatus(refresh);
    return () => {
      live = false;
    };
  }, []);
  return {
    mode,
    colors: tokens.color[mode],
    accent,
    accentFill: resolveAccent(accent, mode).fill,
  };
}
