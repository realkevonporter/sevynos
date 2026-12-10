/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Yaru file/folder icons for File Explorer. The icon is the staged
 * PNG from v2/shell/icons/file-icons/ (coloured by the user's
 * accent); the tile color and glyph below survive as the fallback
 * for a missing file, the Dock's contract.
 *
 * (Ported from the #122 File Explorer: same extension mapping,
 * same function names. v2 has no icon font, so the fallback glyph
 * is a white text character on the type's brand color.)
 */

import type { SpecialFolder } from "./icons";
import { specialFolderFor } from "./icons";

export type FileIconName =
  "folder" | "image" | "music-note" | "film" | "gear" | "file-text" | "hard-drive";

/** The tile kind for a file or folder entry — a drive is not an entry. */
export type FileTileKind =
  "folder" | "image" | "video" | "audio" | "code" | "document" | "archive" | "file";

export interface FileTile {
  readonly icon: FileIconName;
  /** Tile background: the type's brand color (the fallback glyph). */
  readonly tileColor: string;
  readonly kind: FileTileKind;
  /** Standard-folder emblem, for directories named like one. */
  readonly special: SpecialFolder | null;
}

const TILE_COLORS: Readonly<Record<FileTileKind, string>> = {
  folder: "#F5A623",
  image: "#E0448C",
  video: "#8B5CF6",
  audio: "#10B981",
  code: "#0EA5C9",
  document: "#3B82F6",
  archive: "#E8930C",
  file: "#64748B",
};

/** The drive tile color used for sidebar device rows. */
export const DRIVE_TILE_COLOR = "#1D9BF0";

/** White text glyph drawn on the tile for each icon name. */
const GLYPHS: Readonly<Record<FileIconName, string>> = {
  folder: "▣",
  image: "▧",
  "music-note": "♪",
  film: "▶",
  gear: "⚙",
  "file-text": "▤",
  "hard-drive": "▦",
};

/** The glyph character for an icon name (for the tile's white text). */
export function glyphForIcon(icon: FileIconName): string {
  return GLYPHS[icon];
}

export function getFileIcon(name: string, kind: "file" | "directory"): FileIconName {
  if (kind === "directory") return "folder";
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "svg", "bmp", "webp"].includes(ext)) return "image";
  if (["mp3", "wav", "flac", "ogg", "m4a", "aac"].includes(ext)) return "music-note";
  if (["mp4", "mkv", "webm", "mov"].includes(ext)) return "film";
  if (["ts", "tsx", "js", "json", "py", "rs", "cpp", "c", "sh"].includes(ext))
    return "gear";
  if (["txt", "md", "log"].includes(ext)) return "file-text";
  return "file-text";
}

function tileKindFor(name: string, kind: "file" | "directory"): FileTileKind {
  if (kind === "directory") return "folder";
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "svg", "bmp", "webp", "gif"].includes(ext)) return "image";
  if (["mp3", "wav", "flac", "ogg", "m4a", "aac"].includes(ext)) return "audio";
  if (["mp4", "mkv", "webm", "mov"].includes(ext)) return "video";
  if (["ts", "tsx", "js", "jsx", "json", "py", "rs", "cpp", "c", "h", "sh"].includes(ext))
    return "code";
  if (["zip", "tar", "gz", "tgz", "sevyn"].includes(ext)) return "archive";
  if (["txt", "md", "log", "pdf", "doc", "docx"].includes(ext)) return "document";
  return "file";
}

/** Yaru icon (icon + kind + emblem) for a file or folder entry. */
export function fileTileForEntry(name: string, kind: "file" | "directory"): FileTile {
  const tileKind = tileKindFor(name, kind);
  return {
    icon: getFileIcon(name, kind),
    tileColor: TILE_COLORS[tileKind],
    kind: tileKind,
    special: kind === "directory" ? specialFolderFor(name) : null,
  };
}

/** Direction-C tile for a drive / device row — not an entry, so it
 * has no icon kind (drives keep the old hard-drive tile). */
export function driveTile() {
  return {
    icon: "hard-drive" as const,
    tileColor: DRIVE_TILE_COLOR,
    kind: "drive" as const,
    special: null,
  };
}
