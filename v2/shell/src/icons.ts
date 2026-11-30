// SevynOS v2 — staged app-icon paths (direction C, App-icon style).
//
// Icons are drawn by v2/shell/icons/build_icons.py and staged into the
// image by v2/image/build-m9-image.sh under /usr/share/sevyn/shell/
// icons/. The Dock derives the path from the app id, so no manifest /
// loader / appd change is needed; a missing file simply doesn't
// paint, and the monogram glyph rendered underneath shows through
// (third-party apps keep working with no icon).

export const ICON_DIR = "/usr/share/sevyn/shell/icons";

export function appIconPath(appId: string): string {
  return ICON_DIR + "/" + appId + ".png";
}

export function symbolPath(name: string): string {
  return ICON_DIR + "/symbols/" + name + ".png";
}

// File/folder icons (Yaru style, accent-coloured).
//
// Drawn by v2/shell/icons/build_icons.py (section "file/folder
// icons") and staged by v2/image/build-m9-image.sh under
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
