// SevynOS v2 — staged app-icon paths (direction C, App-icon style).
//
// Same paths as the shell's v2/shell/src/icons.ts — the apps bundle
// separately, so the constant lives here too. Icons are drawn by
// v2/shell/icons/build_icons.py and staged by v2/image/build-m9-image.sh
// under /usr/share/sevyn/shell/icons/. A missing file simply doesn't
// paint, and the monogram glyph rendered underneath shows through.

export const ICON_DIR = "/usr/share/sevyn/shell/icons";

export type AppIconMode = "dark" | "light";

// Theme-aware app icons (2026-12-18 realistic light/dark set):
// staged under icons/light/ and icons/dark/; the bare icons/<id>.png
// is the dark variant for mode-unaware callers.
export function appIconPath(appId: string, mode: AppIconMode = "dark"): string {
  return ICON_DIR + "/" + mode + "/" + appId + ".png";
}

// 96x96 variant for the fallback screen tile (App.tsx).
export function appIconHeroPath(appId: string, mode: AppIconMode = "dark"): string {
  return ICON_DIR + "/" + mode + "/hero/" + appId + ".png";
}

// 72x72 variant for the EmptyState tile (App.tsx).
export function appIconLargePath(appId: string, mode: AppIconMode = "dark"): string {
  return ICON_DIR + "/" + mode + "/large/" + appId + ".png";
}

// 40x40 variant for the Store list row (App.tsx).
export function appIconSmallPath(appId: string, mode: AppIconMode = "dark"): string {
  return ICON_DIR + "/" + mode + "/small/" + appId + ".png";
}

// 20x20 glyph-only variant for window title bars.
export function appIconTitlePath(appId: string, mode: AppIconMode = "dark"): string {
  return ICON_DIR + "/" + mode + "/title/" + appId + ".png";
}

export function symbolPath(name: string): string {
  return ICON_DIR + "/symbols/" + name + ".png";
}

// Dark symbol variant (symbols-dark/, #14141A) for glyphs drawn on
// light app surfaces — the white symbols would be invisible there.
// Mirrors the shell's traySymbolPath(), which picks the dark variant
// for the light top bar; the apps copy needs it for the Music
// transport / volume glyphs on the light toolbar and Now Playing bar.
export function symbolDarkPath(name: string): string {
  return ICON_DIR + "/symbols-dark/" + name + ".png";
}

// Real app icons (P2 facelift foundation).
//
// The 15 stock apps each have a staged direction-C icon: a flat
// glyph drawn on the app's flat colour, with rounded corners baked
// into the PNG (v2/shell/icons/build_icons.py, g_* glyphs +
// appicon()). One 80x80 master plus the hero (96), large (72),
// small (40), and title (20) variants, staged by
// v2/image/build-genesis-image.sh under /usr/share/sevyn/shell/
// icons/ — the image build FAILS if any of the 15 is missing, so a
// broken asset can never silently fall back to the monogram. The
// host painter scales the one master to every display size
// (36/48/64 desktop sizes, 40–64 dock tiles), so no per-size
// artwork exists. App icons follow the same flat language as the
// Yaru file/folder icons below; per the manifest the accent NEVER
// colours app icons — each icon keeps its own flat colour in both
// modes (the PNGs are mode-independent).
//
// The registry's colour + glyph survive as the fallback: a missing
// staged file draws nothing and the monogram tile shows through
// (the Dock's contract — third-party apps keep working with no
// icon).

export const APP_ICON_IDS: readonly string[] = [
  "browser",
  "calculator",
  "calendar",
  "calls",
  "camera",
  "code",
  "files",
  "installer",
  "maps",
  "messages",
  "music",
  "notes",
  "photos",
  "radio",
  "settings",
  "solitaire",
  "store",
  "studio",
  "terminal",
  "tokrah",
  "video",
];

/** Whether a stock direction-C icon is staged for this app id. */
export function isStockAppIcon(appId: string): boolean {
  return APP_ICON_IDS.includes(appId);
}

export type AppIconVariant = "hero" | "large" | "small" | "title";

/** The staged path for an app icon variant (see the helpers above). */
export function appIconVariantPath(
  appId: string,
  variant: AppIconVariant,
  mode: AppIconMode = "dark",
): string {
  switch (variant) {
    case "hero":
      return appIconHeroPath(appId, mode);
    case "large":
      return appIconLargePath(appId, mode);
    case "small":
      return appIconSmallPath(appId, mode);
    case "title":
      return appIconTitlePath(appId, mode);
  }
}

// File/folder icons (Yaru style, accent-coloured).
//
// Same paths as the shell's v2/shell/src/icons.ts — the apps bundle
// separately, so the constant lives here too. Drawn by
// v2/shell/icons/build_icons.py (section "file/folder icons") and
// staged by v2/image/build-m9-image.sh under
// /usr/share/sevyn/shell/file-icons/. One 256px-tall master per
// icon: the PNG is 256 tall including a 16px baked shadow zone,
// so the visible icon is 240 tall and folders/files share the
// same height. The host painter draws images with bilinear
// sampling, so one master scales to every display size.
//
// The folder takes the user's accent (Settings → Appearance),
// violet default; the file glyphs take the same accent. Neutral
// is monochrome: its folders ship in two surface variants
// (ondark/onlight) because a single fill would be invisible on
// one of the two surfaces — every other accent ships one fill
// that reads on both. File documents are white on both surfaces,
// so file glyphs never need a surface variant.

export const FILE_ICON_DIR = "/usr/share/sevyn/shell/file-icons";

// PNG aspects (canvas incl. the baked-shadow side padding):
// folder 305x256, file 214x256 (build_icons.py FI_* constants).
export const FOLDER_ICON_ASPECT = 305 / 256;
export const FILE_ICON_ASPECT = 214 / 256;

export type FileIconAccent = "neutral" | "violet" | "coral" | "teal" | "rose" | "sky";
export type FileIconSurface = "dark" | "light";
export type FileIconKind =
  "folder" | "image" | "video" | "audio" | "code" | "document" | "archive" | "file";
export type SpecialFolder =
  | "desktop"
  | "documents"
  | "downloads"
  | "music"
  | "pictures"
  | "videos"
  | "public"
  | "templates";

const FILE_ICON_ACCENTS: readonly string[] = [
  "neutral",
  "violet",
  "coral",
  "teal",
  "rose",
  "sky",
];

/** The accent, repaired to violet when the stored value is unknown. */
export function normalizeAccent(value: string | null): FileIconAccent {
  return value !== null && FILE_ICON_ACCENTS.includes(value)
    ? (value as FileIconAccent)
    : "violet";
}

/** The standard-folder emblem for a directory name, if it has one. */
export function specialFolderFor(name: string): SpecialFolder | null {
  switch (name) {
    case "Desktop":
      return "desktop";
    case "Documents":
      return "documents";
    case "Downloads":
      return "downloads";
    case "Music":
      return "music";
    case "Pictures":
      return "pictures";
    case "Videos":
      return "videos";
    case "Public":
      return "public";
    case "Templates":
      return "templates";
    default:
      return null;
  }
}

/** Staged PNG path for a file/folder icon. */
export function fileIconPath(
  kind: FileIconKind,
  accent: FileIconAccent,
  surface: FileIconSurface = "light",
  special?: SpecialFolder | null,
): string {
  if (kind === "folder") {
    const base = "folder" + (special ? "-" + special : "");
    if (accent === "neutral")
      return FILE_ICON_DIR + "/" + base + "-neutral-on" + surface + ".png";
    return FILE_ICON_DIR + "/" + base + "-" + accent + ".png";
  }
  return FILE_ICON_DIR + "/" + kind + "-" + accent + ".png";
}

/** Width of an icon rendered at the given height (folders wider). */
export function fileIconWidth(kind: FileIconKind, height: number): number {
  const aspect = kind === "folder" ? FOLDER_ICON_ASPECT : FILE_ICON_ASPECT;
  return Math.round(height * aspect);
}
