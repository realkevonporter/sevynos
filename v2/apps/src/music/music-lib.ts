// SevynOS Music (Fabric) — the pure library: queue order, shuffle /
// repeat decisions, grouped search, playlist state, and the small
// formatters. No React, no Sevyn host, no audio adapter: every
// function here is data in, data out, so
// v2/apps/test/music-lib-test.mjs unit-tests the playback decisions
// (auto-advance included) without a daemon, and the headless Fabric
// probe only has to prove the wiring. Erasable TypeScript only
// (node 24 type-stripping runs the test — no enums, no namespaces).

import type { AudiodTrack } from "./sevyn-audio";

export type Track = AudiodTrack;

export type RepeatMode = "off" | "all" | "one";

export interface Playlist {
  id: string;
  name: string;
  /** Track paths, in playlist order. */
  tracks: string[];
}

export interface MusicState {
  favorites: string[];
  playlists: Playlist[];
  shuffle: boolean;
  repeat: RepeatMode;
}

/** Where favorites / playlists / shuffle / repeat persist. A hidden
 * file at the /data root (the Video resume store lives the same way
 * under /data/videos/): the scan skips it (not audio), Files hides
 * dotfiles, and no new folder appears in the user's library. */
export const STATE_FILE = "/data/.music-state.json";

export const MUSIC_DIR = "/data";

const AUDIO_EXTENSIONS = [".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac"];

export function isAudioName(name: string): boolean {
  const lower = name.toLowerCase();
  return AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function formatOf(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot >= 0 ? path.slice(dot + 1).toLowerCase() : "wav";
}

export function titleOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  return base.replace(/\.[^.]+$/, "");
}

/** A track built from a bare path (open-file, files-list fallback):
 * filename title, unknown artist, the scan's album name, unknown
 * duration (0) until the daemon reports the real one on play. */
export function trackFromPath(path: string): Track {
  return {
    id: path,
    title: titleOf(path),
    artist: "Unknown Artist",
    album: "Local Library",
    durationSec: 0,
    path,
    format: formatOf(path),
    artworkPath: "",
  };
}

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "–:––";
  const total = Math.floor(sec);
  return String(Math.floor(total / 60)) + ":" + String(total % 60).padStart(2, "0");
}

/** Quote one CLI argument (the photos-lib / video-lib quoteArg rule:
 * the sevyn CLI splits on whitespace, so a value with spaces rides in
 * double quotes with backslashes and embedded quotes escaped). */
export function quoteArg(value: string): string {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// --- Library grouping -------------------------------------------------

export interface Album {
  key: string;
  title: string;
  artist: string;
  rows: Track[];
  /** First embedded cover among the album's tracks ("" = none,
   * the tile stays generated art). */
  artworkPath: string;
}

/** Group the tracks by artist or album, first-seen order. */
export function groupTracks(
  list: Track[],
  by: "artist" | "album",
): { key: string; rows: Track[] }[] {
  const groups: { key: string; rows: Track[] }[] = [];
  for (const t of list) {
    const key = by === "artist" ? t.artist : t.album;
    const found = groups.find((g) => g.key === key);
    if (found !== undefined) found.rows.push(t);
    else groups.push({ key, rows: [t] });
  }
  return groups;
}

/** Albums from the tracks: one tile per album + artist pair. */
export function albumsOf(list: Track[]): Album[] {
  const albums: Album[] = [];
  for (const t of list) {
    const key = t.album + "\n" + t.artist;
    const found = albums.find((a) => a.key === key);
    if (found !== undefined) {
      found.rows.push(t);
      if (found.artworkPath === "" && t.artworkPath !== "")
        found.artworkPath = t.artworkPath;
    } else
      albums.push({
        key,
        title: t.album,
        artist: t.artist,
        rows: [t],
        artworkPath: t.artworkPath,
      });
  }
  return albums;
}

export function matchesQuery(track: Track, q: string): boolean {
  return (
    track.title.toLowerCase().includes(q) ||
    track.artist.toLowerCase().includes(q) ||
    track.album.toLowerCase().includes(q)
  );
}

export interface SearchGroups {
  tracks: Track[];
  albums: Album[];
  artists: { key: string; rows: Track[] }[];
}

/** Grouped search over the whole library (not the active view):
 * matching songs, albums whose title or artist matches, and artists
 * whose name matches. An empty query matches nothing — the caller
 * shows the active view instead. */
export function searchGroups(list: Track[], query: string): SearchGroups {
  const q = query.trim().toLowerCase();
  if (q === "") return { tracks: [], albums: [], artists: [] };
  return {
    tracks: list.filter((t) => matchesQuery(t, q)),
    albums: albumsOf(list).filter(
      (a) => a.title.toLowerCase().includes(q) || a.artist.toLowerCase().includes(q),
    ),
    artists: groupTracks(list, "artist").filter((g) => g.key.toLowerCase().includes(q)),
  };
}

// --- Queue --------------------------------------------------------------

/** The queue in play order: the current track first, then the tracks
 * after it in list order, wrapping to the top. Nothing playing, or
 * the playing file outside the list: the list in order. (The old
 * app's queueOf, kept — Up Next and Next/Previous step this order.) */
export function queueOf(list: Track[], currentPath: string | null): Track[] {
  if (list.length === 0) return [];
  const idx = list.findIndex((t) => t.path === currentPath);
  if (idx < 0) return [...list];
  return [...list.slice(idx), ...list.slice(0, idx)];
}

/** Fisher–Yates with an injectable random source (tests pin it). */
export function shuffled<T>(list: T[], rand: () => number): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

/** Turn shuffle on: the current track stays at the head of the
 * queue (it is already playing — shuffling must not restart it) and
 * everything after it is shuffled. With nothing current the whole
 * queue shuffles. */
export function applyShuffle(
  queue: string[],
  currentPath: string | null,
  rand: () => number,
): string[] {
  const idx = currentPath === null ? -1 : queue.indexOf(currentPath);
  if (idx < 0) return shuffled(queue, rand);
  const head = queue.slice(0, idx + 1);
  return [...head, ...shuffled(queue.slice(idx + 1), rand)];
}

/** Turn shuffle off: restore the base order (the list the queue was
 * built from), keeping any queue entries the base does not know
 * (an open-file track) at the end, in queue order. */
export function unshuffle(queue: string[], base: string[]): string[] {
  const inQueue = new Set(queue);
  const restored = base.filter((p) => inQueue.has(p));
  const seen = new Set(restored);
  for (const p of queue) {
    if (!seen.has(p)) restored.push(p);
  }
  return restored;
}

/** The next path after `currentPath` in the queue.
 * - `wrap: true` (the Next button, repeat-all auto-advance): past
 *   the end wraps to the top; a current outside the queue starts at
 *   the top.
 * - `wrap: false` (repeat-off auto-advance): past the end is null —
 *   playback stops, finished.
 * A one-track queue wraps to itself. Empty queue is null. */
export function nextInQueue(
  queue: string[],
  currentPath: string | null,
  wrap: boolean,
): string | null {
  if (queue.length === 0) return null;
  const idx = currentPath === null ? -1 : queue.indexOf(currentPath);
  if (idx < 0) return queue[0] ?? null;
  if (idx + 1 < queue.length) return queue[idx + 1] ?? null;
  return wrap ? (queue[0] ?? null) : null;
}

/** The previous path (the Previous button always wraps). A current
 * outside the queue goes to the last track. */
export function prevInQueue(queue: string[], currentPath: string | null): string | null {
  if (queue.length === 0) return null;
  const idx = currentPath === null ? -1 : queue.indexOf(currentPath);
  if (idx < 0) return queue[queue.length - 1] ?? null;
  return queue[(idx - 1 + queue.length) % queue.length] ?? null;
}

/** Did the track just end? audiod reports end-of-track as
 * playing:false (and paused:false) with the position AT the
 * duration — that exact shape is the auto-advance signal. A user
 * Stop reports position 0, a pause reports paused:true (paused
 * always wins), and an unknown duration (0) can never prove an end,
 * so none of those advance. The small epsilon covers a daemon that
 * reports the last frame a hair under the rounded duration. */
export function isTrackEnded(status: {
  playing: boolean;
  paused: boolean;
  positionSec: number;
  durationSec: number;
}): boolean {
  if (status.playing || status.paused) return false;
  if (!(status.durationSec > 0)) return false;
  return status.positionSec >= status.durationSec - 0.25;
}

/** What auto-advance does when a track ends:
 * - repeat one: replay the same track;
 * - repeat all: next in queue, wrapping;
 * - repeat off: next in queue, or null at the end (stop, Finished).
 * Shuffle needs no branch here — it already shaped the queue. */
export function advanceTarget(
  queue: string[],
  currentPath: string | null,
  repeat: RepeatMode,
): string | null {
  if (currentPath === null) return null;
  if (repeat === "one") return currentPath;
  return nextInQueue(queue, currentPath, repeat === "all");
}

export function cycleRepeat(repeat: RepeatMode): RepeatMode {
  return repeat === "off" ? "all" : repeat === "all" ? "one" : "off";
}

// --- Progress / volume --------------------------------------------------

export function progressFraction(positionSec: number, durationSec: number): number {
  if (!(durationSec > 0) || !Number.isFinite(positionSec)) return 0;
  return Math.min(1, Math.max(0, positionSec / durationSec));
}

/** The seek target for a scrub-bar tap at `fraction` (0..1) of the
 * track. Null when the duration is unknown — the caller says so
 * instead of seeking blind. */
export function seekTargetForFraction(
  fraction: number,
  durationSec: number,
): number | null {
  if (!(durationSec > 0) || !Number.isFinite(fraction)) return null;
  const clamped = Math.min(1, Math.max(0, fraction));
  return Math.floor(clamped * durationSec);
}

export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 100;
  return Math.min(100, Math.max(0, Math.round(volume)));
}

// --- Persisted state ----------------------------------------------------

/** The seeded playlists: the old sidebar's Chill / Workout rows,
 * now real (empty until the user adds tracks). Favorites is its own
 * list, not a playlist row the user can delete. */
export function emptyMusicState(): MusicState {
  return {
    favorites: [],
    playlists: [
      { id: "chill", name: "Chill", tracks: [] },
      { id: "workout", name: "Workout", tracks: [] },
    ],
    shuffle: false,
    repeat: "off",
  };
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item !== "" && !out.includes(item)) {
      out.push(item);
    }
  }
  return out;
}

/** Parse the state file. Anything malformed (missing file, torn
 * write, a future shape) falls back to the seeded state field by
 * field — a bad state file must never take the library down. */
export function parseMusicState(text: string): MusicState {
  const fallback = emptyMusicState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fallback;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return fallback;
  }
  const raw = parsed as Record<string, unknown>;
  const playlists: Playlist[] = [];
  if (Array.isArray(raw.playlists)) {
    for (const entry of raw.playlists) {
      if (typeof entry !== "object" || entry === null) continue;
      const p = entry as Record<string, unknown>;
      if (typeof p.id !== "string" || p.id === "") continue;
      if (typeof p.name !== "string" || p.name === "") continue;
      if (playlists.some((x) => x.id === p.id)) continue;
      playlists.push({ id: p.id, name: p.name, tracks: stringList(p.tracks) });
    }
  }
  return {
    favorites: stringList(raw.favorites),
    playlists,
    shuffle: raw.shuffle === true,
    repeat:
      raw.repeat === "all" || raw.repeat === "one" || raw.repeat === "off"
        ? raw.repeat
        : "off",
  };
}

export function serializeMusicState(state: MusicState): string {
  return JSON.stringify({
    version: 1,
    favorites: state.favorites,
    playlists: state.playlists,
    shuffle: state.shuffle,
    repeat: state.repeat,
  });
}

export function isFavorite(state: MusicState, path: string): boolean {
  return state.favorites.includes(path);
}

export function toggleFavorite(state: MusicState, path: string): MusicState {
  return {
    ...state,
    favorites: isFavorite(state, path)
      ? state.favorites.filter((p) => p !== path)
      : [...state.favorites, path],
  };
}

/** Create a playlist with a collision-free id derived from the name.
 * An empty name creates nothing (returns the state unchanged). */
export function createPlaylist(state: MusicState, name: string): MusicState {
  const trimmed = name.trim();
  if (trimmed === "") return state;
  const base =
    "pl-" +
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  let id = base === "pl-" ? "pl-playlist" : base;
  let n = 2;
  while (state.playlists.some((p) => p.id === id)) {
    id = base + "-" + String(n);
    n++;
  }
  return {
    ...state,
    playlists: [...state.playlists, { id, name: trimmed, tracks: [] }],
  };
}

export function deletePlaylist(state: MusicState, id: string): MusicState {
  return { ...state, playlists: state.playlists.filter((p) => p.id !== id) };
}

/** Add a track to a playlist (no duplicates — adding twice is a
 * no-op, so the UI never has to pre-check). */
export function addToPlaylist(state: MusicState, id: string, path: string): MusicState {
  return {
    ...state,
    playlists: state.playlists.map((p) =>
      p.id === id && !p.tracks.includes(path) ? { ...p, tracks: [...p.tracks, path] } : p,
    ),
  };
}

export function removeFromPlaylist(
  state: MusicState,
  id: string,
  path: string,
): MusicState {
  return {
    ...state,
    playlists: state.playlists.map((p) =>
      p.id === id ? { ...p, tracks: p.tracks.filter((t) => t !== path) } : p,
    ),
  };
}

/** Resolve playlist/favorite paths against the scanned library.
 * Paths whose file left the library drop out of the VIEW (the state
 * keeps them — the file may come back on the next scan). */
export function tracksForPaths(paths: string[], library: Track[]): Track[] {
  const byPath = new Map(library.map((t) => [t.path, t]));
  const out: Track[] = [];
  for (const p of paths) {
    const track = byPath.get(p);
    if (track !== undefined) out.push(track);
  }
  return out;
}

// --- SevynMusic Radio (stations in Music, Kevon 2026-12-12) ----------

export const RADIO_API_BASE = "https://music.sevynos.org";

export interface RadioStation {
  slug: string;
  name: string;
  genre: string;
  live: boolean;
  listeners: number;
  trackCount: number;
  nowTitle: string;
  nowArtist: string;
}

/** `sevyn net fetch` command for the public station directory.
 * Double-quoted args only (host bridge strips double quotes). */
export function radioStationsCommand(): string {
  return (
    "sevyn net fetch --method GET " +
    quoteArg(RADIO_API_BASE + "/api/stations") +
    " --header " +
    quoteArg("Accept:" + encodeURIComponent("application/json"))
  );
}

export function radioStreamUrl(slug: string): string {
  return RADIO_API_BASE + "/stream/" + slug;
}

function radioNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function radioStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Parse `sevyn net fetch` output for GET /api/stations
 * ("<status>\n<headers>\n<body>"). Sorted live first, then most
 * listeners, then most tracks — real stations lead the list. */
export function parseRadioStations(out: string): {
  stations: RadioStation[];
  error: string;
} {
  const firstNl = out.indexOf("\n");
  if (firstNl < 0) return { stations: [], error: "No reply from radio server" };
  const status = parseInt(out.slice(0, firstNl), 10);
  if (Number.isNaN(status))
    return {
      stations: [],
      error: out.slice(0, firstNl).trim() || "Bad reply from radio server",
    };
  const rest = out.slice(firstNl + 1);
  const secondNl = rest.indexOf("\n");
  const body = secondNl < 0 ? "" : rest.slice(secondNl + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { stations: [], error: "Bad reply from radio server" };
  }
  if (status < 200 || status >= 300)
    return { stations: [], error: "Radio directory failed (" + status + ")" };
  const rows =
    parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).stations)
      ? ((parsed as Record<string, unknown>).stations as unknown[])
      : [];
  const stations: RadioStation[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    if (typeof r.slug !== "string" || r.slug === "") continue;
    const np =
      r.nowPlaying && typeof r.nowPlaying === "object"
        ? (r.nowPlaying as Record<string, unknown>)
        : null;
    stations.push({
      slug: r.slug,
      name: radioStr(r.name) || r.slug,
      genre: radioStr(r.genre),
      live: r.live === true,
      listeners: radioNum(r.listeners),
      trackCount: radioNum(r.trackCount),
      nowTitle: np ? radioStr(np.title) : "",
      nowArtist: np ? radioStr(np.artist) : "",
    });
  }
  stations.sort(
    (a, b) =>
      Number(b.live) - Number(a.live) ||
      b.listeners - a.listeners ||
      b.trackCount - a.trackCount,
  );
  return { stations, error: "" };
}
