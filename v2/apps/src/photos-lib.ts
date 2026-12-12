// SevynOS Photos — pure library helpers (no Sevyn imports).
//
// Everything here is deterministic over plain data, so the unit
// test drives it with node directly (test/photos-lib-test.js).
// The component (Photos.tsx) owns all CLI / host calls and only
// calls these helpers to shape what it already read.
//
// Conventions (mirroring the apps that already exist):
//   - image extensions: Camera's isImageName set (png/jpg/jpeg/
//     webp) plus gif — a gif IS an image file on disk, it just has
//     no decoder yet (see the tile note in Photos.tsx).
//   - video extensions: the file-associations video set
//     (mp4/webm/mov).
//   - dates come from FILE NAMES, not mtimes: `sevyn files list`
//     prints "<type> <name>" only — no mtime, no size, no
//     recursion (v2/update/sevyn.c cmd_files_list). Camera names
//     (camera-<epoch-ms>) sort newest-first by reverse name, so
//     the same reverse-name order is the recency order here.
//   - grid geometry mirrors files-grid.ts (96x108 cells, 12px
//     pitch) for the comfortable density; compact is the same
//     math with smaller numbers.

export interface PhotoFile {
  name: string;
  path: string;
}

export interface PhotoDate {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

export interface PhotoGroup {
  key: string; // "YYYY-MM-DD" or "undated"
  label: string; // "December 7, 2026" or "Undated"
  sublabel: string; // "N photos"
  photos: PhotoFile[];
}

export interface Album {
  id: string;
  name: string;
  photos: string[]; // absolute paths, in album order
  cover: string | null; // absolute path, or null (first photo)
  created: string; // ISO date string
}

export interface LibraryState {
  favourites: string[]; // absolute paths
  albums: Album[];
}

export interface Memory {
  id: string; // "memory-YYYY-MM"
  title: string; // "December 2026"
  subtitle: string; // "December 3 – 9, 2026 · 12 photos"
  cover: string | null;
  photos: PhotoFile[];
}

export interface SmartAlbum {
  id: "favourites" | "recents" | "screenshots" | "videos";
  name: string;
  photos: PhotoFile[];
  cover: string | null;
}

/** The Photos library store: one JSON file next to the photos. */
export const LIBRARY_FILE = "/data/photos/.photos-library.json";

/**
 * Photo roots: Camera's store (recursive), the Pictures folder
 * (recursive — the Files sidebar's Pictures, where `sevyn
 * screenshot` saves, gap unit 23), + /data top-level files.
 */
export const PHOTOS_DIR = "/data/photos";
export const PICTURES_DIR = "/data/Pictures";
export const DATA_DIR = "/data";

/** Bounds for the recursive scan (sync `sevyn files list` calls). */
export const SCAN_MAX_DEPTH = 3;
export const SCAN_MAX_LIST_CALLS = 64;
export const SCAN_MAX_FILES = 2000;

/** Recents keeps the newest N photos by the library order. */
export const RECENTS_LIMIT = 50;

const IMAGE_EXTS = ["png", "jpg", "jpeg", "webp", "gif"];
const VIDEO_EXTS = ["mp4", "mov", "webm"];

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/** Camera's isImageName set, plus gif (an image file, no decoder yet). */
export function isImageName(name: string): boolean {
  return IMAGE_EXTS.indexOf(extensionOf(name)) >= 0;
}

export function isVideoName(name: string): boolean {
  return VIDEO_EXTS.indexOf(extensionOf(name)) >= 0;
}

/** PNG + JPEG + WebP decode via the shared image-decode.h (B1d #392: PNG via libpng, JPEG via vendored stb_image; M2: WebP via vendored webpdec.h — still images plus the first frame of an animated WebP). GIF still has no decoder (M3). */
export function isDecodableName(name: string): boolean {
  const ext = extensionOf(name);
  return ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp";
}

function validDate(year: number, month: number, day: number): PhotoDate | null {
  if (year < 1900 || year > 2100) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  return { year, month, day };
}

/**
 * The capture date parsed out of a file name, or null.
 * Patterns, in order:
 *   - camera-<epoch-ms> (Camera's own names)
 *   - YYYY-MM-DD / YYYY_MM_DD (screenshots, dated exports)
 *   - an 8-digit YYYYMMDD run (IMG_20261207, PXL_20261207, ...)
 * A name with no date parses to null — the photo lands in the
 * "Undated" group, it is never dropped and never faked.
 */
export function parsePhotoDate(name: string): PhotoDate | null {
  const camera = name.match(/^camera-(\d{10,13})/);
  if (camera) {
    const ms = Number(camera[1]);
    if (Number.isFinite(ms)) {
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) {
        return validDate(d.getFullYear(), d.getMonth() + 1, d.getDate());
      }
    }
  }
  const dashed = name.match(/(\d{4})[-_](\d{2})[-_](\d{2})/);
  if (dashed) {
    const dated = validDate(Number(dashed[1]), Number(dashed[2]), Number(dashed[3]));
    if (dated) return dated;
  }
  const run = name.match(/(\d{4})(\d{2})(\d{2})/);
  if (run) {
    const dated = validDate(Number(run[1]), Number(run[2]), Number(run[3]));
    if (dated) return dated;
  }
  return null;
}

export function dateKey(d: PhotoDate): string {
  const m = String(d.month).padStart(2, "0");
  const day = String(d.day).padStart(2, "0");
  return d.year + "-" + m + "-" + day;
}

export function monthKey(d: PhotoDate): string {
  return d.year + "-" + String(d.month).padStart(2, "0");
}

export function dayLabel(d: PhotoDate): string {
  return MONTH_NAMES[d.month - 1] + " " + d.day + ", " + d.year;
}

export function monthLabel(year: number, month: number): string {
  return MONTH_NAMES[month - 1] + " " + year;
}

function compareDates(a: PhotoDate, b: PhotoDate): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

/**
 * Newest-first library order: dated photos by date desc, then by
 * name desc (Camera's reverse-name order — camera-<ms> names sort
 * chronologically); undated photos last, also by name desc.
 */
export function sortPhotosNewestFirst(photos: PhotoFile[]): PhotoFile[] {
  const dated = new Map<string, PhotoDate | null>();
  const dateOf = (p: PhotoFile): PhotoDate | null => {
    if (!dated.has(p.path)) dated.set(p.path, parsePhotoDate(p.name));
    return dated.get(p.path) ?? null;
  };
  return photos.slice().sort((a, b) => {
    const da = dateOf(a);
    const db = dateOf(b);
    if (da && db) {
      const byDate = compareDates(db, da);
      if (byDate !== 0) return byDate;
    } else if (da && !db) {
      return -1;
    } else if (!da && db) {
      return 1;
    }
    if (a.name < b.name) return 1;
    if (a.name > b.name) return -1;
    return 0;
  });
}

/**
 * Chronological day groups, newest day first, "Undated" last.
 * Each group keeps the newest-first order inside.
 */
export function groupPhotosByDay(photos: PhotoFile[]): PhotoGroup[] {
  const ordered = sortPhotosNewestFirst(photos);
  const groups: PhotoGroup[] = [];
  const byKey = new Map<string, PhotoGroup>();
  for (const photo of ordered) {
    const date = parsePhotoDate(photo.name);
    const key = date ? dateKey(date) : "undated";
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        label: date ? dayLabel(date) : "Undated",
        sublabel: "",
        photos: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.photos.push(photo);
  }
  for (const group of groups) {
    const n = group.photos.length;
    group.sublabel = n + (n === 1 ? " photo" : " photos");
  }
  return groups;
}

/**
 * One cinematic memory per month that has dated photos, newest
 * month first. The subtitle is the day range inside the month
 * plus the count — never a generated title, only the real dates.
 */
export function memoriesFor(photos: PhotoFile[]): Memory[] {
  const ordered = sortPhotosNewestFirst(photos);
  const byMonth = new Map<string, PhotoFile[]>();
  for (const photo of ordered) {
    const date = parsePhotoDate(photo.name);
    if (!date) continue;
    const key = monthKey(date);
    const list = byMonth.get(key);
    if (list) list.push(photo);
    else byMonth.set(key, [photo]);
  }
  const memories: Memory[] = [];
  for (const [key, list] of byMonth) {
    const [year, month] = key.split("-").map(Number);
    const days = list
      .map((p) => parsePhotoDate(p.name) as PhotoDate)
      .map((d) => d.day)
      .sort((a, b) => a - b);
    const first = days[0];
    const last = days[days.length - 1];
    const range =
      first === last
        ? MONTH_NAMES[month - 1] + " " + first + ", " + year
        : MONTH_NAMES[month - 1] + " " + first + " – " + last + ", " + year;
    const n = list.length;
    memories.push({
      id: "memory-" + key,
      title: monthLabel(year, month),
      subtitle: range + " · " + n + (n === 1 ? " photo" : " photos"),
      cover: list.length > 0 ? list[0].path : null,
      photos: list,
    });
  }
  return memories;
}

/**
 * The four smart albums. Favourites is the persisted set
 * intersected with the photos actually on disk; Recents is the
 * newest RECENTS_LIMIT by library order; Screenshots match the
 * name; Videos match the extension.
 */
export function smartAlbums(photos: PhotoFile[], favourites: string[]): SmartAlbum[] {
  const ordered = sortPhotosNewestFirst(photos);
  const favSet = new Set(favourites);
  const favs = ordered.filter((p) => favSet.has(p.path));
  const shots = ordered.filter((p) => p.name.toLowerCase().indexOf("screenshot") >= 0);
  const videos = ordered.filter((p) => isVideoName(p.name));
  const cover = (list: PhotoFile[]): string | null =>
    list.length > 0 ? list[0].path : null;
  return [
    { id: "favourites", name: "Favourites", photos: favs, cover: cover(favs) },
    {
      id: "recents",
      name: "Recents",
      photos: ordered.slice(0, RECENTS_LIMIT),
      cover: cover(ordered),
    },
    {
      id: "screenshots",
      name: "Screenshots",
      photos: shots,
      cover: cover(shots),
    },
    { id: "videos", name: "Videos", photos: videos, cover: cover(videos) },
  ];
}

/**
 * Search matching over what Photos actually knows: the file name
 * (case-insensitive substring) plus media-type keywords. People
 * and Places have no tagging backend, so they match nothing here
 * — the search view says so instead of faking results.
 */
export function matchesQuery(photo: PhotoFile, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  if (photo.name.toLowerCase().indexOf(q) >= 0) return true;
  if (q === "screenshot") {
    return photo.name.toLowerCase().indexOf("screenshot") >= 0;
  }
  if (q === "video" || q === "videos") return isVideoName(photo.name);
  if (q === "photo" || q === "photos" || q === "image" || q === "images") {
    return isImageName(photo.name);
  }
  if (["png", "jpg", "jpeg", "webp", "gif"].indexOf(q) >= 0) {
    return extensionOf(photo.name) === q;
  }
  return false;
}

export function searchPhotos(photos: PhotoFile[], query: string): PhotoFile[] {
  return sortPhotosNewestFirst(photos).filter((p) => matchesQuery(p, query));
}

// --- grid geometry (files-grid.ts math, parameterized for density) ---

export interface GridGeometry {
  cellWidth: number;
  cellHeight: number;
  pitch: number;
  /** The thumbnail box inside the cell (full cell width). */
  thumbHeight: number;
  padX: number;
  padY: number;
}

export type Density = "comfortable" | "compact";

/** Comfortable IS the Files grid language (96x108, 12px pitch). */
export function gridGeometry(density: Density): GridGeometry {
  if (density === "compact") {
    return {
      cellWidth: 72,
      cellHeight: 84,
      pitch: 8,
      thumbHeight: 60,
      padX: 12,
      padY: 8,
    };
  }
  return {
    cellWidth: 96,
    cellHeight: 108,
    pitch: 12,
    thumbHeight: 84,
    padX: 12,
    padY: 8,
  };
}

export function gridColumns(contentWidth: number, g: GridGeometry): number {
  const inner = contentWidth - 2 * g.padX;
  return Math.max(1, Math.floor((inner + g.pitch) / (g.cellWidth + g.pitch)));
}

export function gridRows(count: number, columns: number): number {
  if (count <= 0) return 0;
  return Math.ceil(count / columns);
}

export function gridWrapperHeight(rows: number, g: GridGeometry): number {
  if (rows <= 0) return 0;
  return rows * (g.cellHeight + g.pitch) - g.pitch;
}

export function gridCellRect(
  slot: number,
  columns: number,
  g: GridGeometry,
): { x: number; y: number; width: number; height: number } {
  const row = Math.floor(slot / columns);
  const column = slot % columns;
  return {
    x: g.padX + column * (g.cellWidth + g.pitch),
    y: g.padY + row * (g.cellHeight + g.pitch),
    width: g.cellWidth,
    height: g.cellHeight,
  };
}

/** Search results are a fixed 4-column grid (report §7). */
export const SEARCH_COLUMNS = 4;

export function searchCellWidth(surfaceWidth: number): number {
  const padX = 16;
  const pitch = 12;
  return Math.max(
    96,
    Math.floor((surfaceWidth - 2 * padX - (SEARCH_COLUMNS - 1) * pitch) / SEARCH_COLUMNS),
  );
}

// --- favourites / albums ---

export function toggleFavourite(favourites: string[], path: string): string[] {
  const i = favourites.indexOf(path);
  if (i >= 0) {
    return favourites.slice(0, i).concat(favourites.slice(i + 1));
  }
  return favourites.concat([path]);
}

export function createAlbum(name: string, id: string, created: string): Album {
  return { id, name, photos: [], cover: null, created };
}

export function albumCover(album: Album): string | null {
  if (album.cover) return album.cover;
  return album.photos.length > 0 ? album.photos[0] : null;
}

/** The album's photos that are still on disk, in album order. */
export function albumPhotos(album: Album, byPath: Map<string, PhotoFile>): PhotoFile[] {
  const out: PhotoFile[] = [];
  for (const path of album.photos) {
    const photo = byPath.get(path);
    if (photo) out.push(photo);
  }
  return out;
}

export function emptyLibraryState(): LibraryState {
  return { favourites: [], albums: [] };
}

/**
 * Parse the library JSON file, repairing any bad shape to the
 * empty state — a corrupt store never blanks the app.
 */
export function parseLibraryState(text: string): LibraryState {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) {
      return emptyLibraryState();
    }
    const obj = parsed as Record<string, unknown>;
    const favourites = Array.isArray(obj.favourites)
      ? (obj.favourites as unknown[]).filter((v): v is string => typeof v === "string")
      : [];
    const albums = Array.isArray(obj.albums)
      ? (obj.albums as unknown[])
          .filter(
            (v): v is Record<string, unknown> => typeof v === "object" && v !== null,
          )
          .map((v) => ({
            id: typeof v.id === "string" ? v.id : "",
            name: typeof v.name === "string" ? v.name : "Untitled",
            photos: Array.isArray(v.photos)
              ? (v.photos as unknown[]).filter((p): p is string => typeof p === "string")
              : [],
            cover: typeof v.cover === "string" ? v.cover : null,
            created: typeof v.created === "string" ? v.created : "",
          }))
          .filter((a) => a.id !== "")
      : [];
    return { favourites, albums };
  } catch {
    return emptyLibraryState();
  }
}

export function serializeLibraryState(state: LibraryState): string {
  return JSON.stringify(state);
}

/** One CLI argument, quoted the way App.tsx quotePath does it. */
export function quoteArg(value: string): string {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}
