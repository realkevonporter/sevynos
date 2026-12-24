// SevynOS v2 — file-type associations (extension -> app).
//
// One table, one place: Files resolves a file to its app here, so
// adding a type later is a one-line change. Extensions are lowercase
// without the dot; the lookup lowercases, so "Photo.JPG" and
// "photo.jpg" resolve the same way.
//
// The mapping follows what each app can actually do today:
//   - text goes to Notes, the v2 notepad (it edits plain text);
//   - audio goes to Music, for the formats audiod decodes
//     (.mp3/.wav/.flac/.ogg/.m4a/.aac — AAC via libavcodec, M4);
//   - .png/.jpg/.jpeg/.webp go to Photos: the shared image-decode.h
//     (B1d #392 + M2) decodes PNG (libpng), JPEG (vendored
//     stb_image) and WebP (vendored webpdec.h) in the host Image.
//     .gif goes to the Browser instead — Chromium renders it, and
//     the host has no GIF decoder yet; when it lands, the line moves
//     to "photos" here and nothing else changes;
//   - video (.mp4/.webm/.mov) goes to Video (M5 media program:
//     the native player over videod — h264/vp8/vp9; an HEVC .mov
//     opens there as a clean unsupported-codec explanation, not
//     a Browser detour);
//   - .html/.htm and .pdf go to the Browser: Chromium renders
//     pages and its built-in PDF viewer opens PDFs.
// A type with no entry here has no app: Files says so on screen
// instead of guessing.

/** Extension (lowercase, no dot) -> app id. One line per type. */
export const ASSOCIATIONS: Readonly<Record<string, string>> = {
  // Text -> Notes.
  txt: "notes",
  md: "notes",
  log: "notes",
  csv: "notes",
  json: "notes",
  // Audio -> Music (the formats audiod decodes).
  mp3: "music",
  wav: "music",
  flac: "music",
  ogg: "music",
  m4a: "music",
  aac: "music",
  // Images: PNG/JPEG/WebP -> Photos (the host Image decodes all three,
  // B1d #392 + M2); GIF -> Browser (Chromium renders it; the host has no
  // decoder for it yet).
  png: "photos",
  jpg: "photos",
  jpeg: "photos",
  webp: "photos",
  gif: "browser",
  // Video -> Video (M5: the native player over videod).
  mp4: "video",
  webm: "video",
  mov: "video",
  // Web pages and PDF -> Browser (Chromium renders them).
  html: "browser",
  htm: "browser",
  pdf: "browser",
};

/** The extension of a path, lowercase without the dot ("" when none). */
export function extensionOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  // No dot, a leading dot (a dotfile, not an extension), or a
  // trailing dot: no extension.
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

/** The app id for an extension (with or without the dot), or null. */
export function appForExtension(ext: string): string | null {
  const key = ext.startsWith(".") ? ext.slice(1) : ext;
  const app = ASSOCIATIONS[key.toLowerCase()];
  return app !== undefined ? app : null;
}

/** The app id for a file path, or null when no app handles its type. */
export function appForPath(path: string): string | null {
  return appForExtension(extensionOf(path));
}
