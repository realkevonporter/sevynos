// SevynOS v2 — the Video app's pure library (M5, media program).
//
// Everything here is data shaping with no Sevyn host, no React, and
// no I/O, so the unit test (test/video-lib-test.mjs) covers it
// without a host — the photos-lib.ts pattern. Video.tsx owns the
// scanning, the adapter calls, and the rendering; this file owns
// what counts as a video file, how titles/times/progress read, what
// an error code means in plain words, and the resume-position
// store's shape.

/** One video file in the library. */
export interface VideoFile {
  name: string;
  path: string;
}

/** Library roots: the videos store + Camera's store (recursive),
 * plus /data top-level files. Every other /data subdir is another
 * app's store, not the video library (the Photos rule). */
export const VIDEOS_DIR = "/data/videos";
export const PHOTOS_DIR = "/data/photos";
export const DATA_DIR = "/data";

/** The resume-position store, next to the videos. */
export const STATE_FILE = "/data/videos/.video-state.json";

/** Bounds for the recursive scan (sync `sevyn files list` calls). */
export const SCAN_MAX_DEPTH = 3;
export const SCAN_MAX_LIST_CALLS = 64;
export const SCAN_MAX_FILES = 2000;

/** Transport seek step, seconds (Music's ±10 s, same muscle). */
export const SEEK_STEP_SEC = 10;

/**
 * The containers the library lists — the file-associations video
 * set. Listing is by extension; whether the file actually plays is
 * videod's call (an HEVC .mov lists, then opens as a clean
 * unsupported-codec error the player explains).
 */
const VIDEO_EXTS = ["mp4", "mov", "webm"];

/** The extension of a name/path, lowercase without the dot. */
export function extensionOf(name: string): string {
  const slash = name.lastIndexOf("/");
  const base = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isVideoName(name: string): boolean {
  return VIDEO_EXTS.indexOf(extensionOf(name)) >= 0;
}

/** The directory a path lives in ("/" for a root file). */
export function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "/";
}

/** The file name a path ends with. */
export function baseOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * A display title from a file name: the extension drops, separators
 * become spaces ("2026-12-11_birthday-clip.mp4" reads as
 * "2026 12 11 birthday clip"). A name that is only separators keeps
 * its base so the row never renders blank.
 */
export function titleOf(name: string): string {
  const base = baseOf(name);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const title = stem.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return title.length > 0 ? title : base;
}

/** Library order: title A–Z, then path (stable for same titles). */
export function sortVideos(videos: VideoFile[]): VideoFile[] {
  return [...videos].sort((a, b) => {
    const ta = titleOf(a.name).toLowerCase();
    const tb = titleOf(b.name).toLowerCase();
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

/** Client-side library search over title + file name + directory. */
export function searchVideos(videos: VideoFile[], query: string): VideoFile[] {
  const q = query.trim().toLowerCase();
  if (q.length === 0) return videos;
  return videos.filter(
    (v) =>
      titleOf(v.name).toLowerCase().indexOf(q) >= 0 ||
      v.name.toLowerCase().indexOf(q) >= 0 ||
      dirOf(v.path).toLowerCase().indexOf(q) >= 0,
  );
}

/**
 * The next/previous library entry from the playing path, wrapping
 * around the ends (Music's queue rule). A playing file outside the
 * library steps from the top; an empty library steps to null.
 */
export function stepVideo(
  videos: VideoFile[],
  currentPath: string | null,
  delta: number,
): VideoFile | null {
  if (videos.length === 0) return null;
  const at = currentPath === null ? -1 : videos.findIndex((v) => v.path === currentPath);
  if (at < 0) return delta >= 0 ? videos[0] : videos[videos.length - 1];
  const next = (at + delta) % videos.length;
  return videos[next < 0 ? next + videos.length : next];
}

/** "0:07", "12:34", "1:02:03" — never NaN, never negative. */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const ss = s < 10 ? "0" + s : String(s);
  if (h > 0) return h + ":" + (m < 10 ? "0" + m : String(m)) + ":" + ss;
  return m + ":" + ss;
}

/** Played fraction 0..1 for the progress bar (0 when unknown). */
export function progressFraction(positionSec: number, durationSec: number): number {
  if (!Number.isFinite(positionSec) || !Number.isFinite(durationSec)) return 0;
  if (durationSec <= 0 || positionSec <= 0) return 0;
  return positionSec >= durationSec ? 1 : positionSec / durationSec;
}

/** A seek target clamped into [0, duration] (duration 0 = no clamp
 * but the floor: a live/HLS stream may not declare a duration, and
 * the daemon answers bad-argument for a seek it cannot honour). */
export function clampSeek(targetSec: number, durationSec: number): number {
  if (!Number.isFinite(targetSec) || targetSec < 0) return 0;
  if (Number.isFinite(durationSec) && durationSec > 0 && targetSec > durationSec)
    return durationSec;
  return targetSec;
}

/**
 * Plain-words copy for a VideodError code. The daemon's codes are
 * stable; the screen shows what happened and what to do, never the
 * raw code alone. Unknown codes fall back to the daemon's message.
 */
export function errorCopy(code: string, message: string): string {
  switch (code) {
    case "unsupported-codec":
      return "This video uses a codec SevynOS can't play yet (H.264, VP8 and VP9 play today; HEVC and AV1 don't).";
    case "no-video-stream":
      return "This file has no video stream to play.";
    case "open-failed":
      return "This file couldn't be opened — it may be missing, moved, or not really a video.";
    case "too-many-videos":
      return "Four videos are already open. Close one and try again.";
    case "no-such-video":
      return "Playback stopped — the video service no longer has this video open.";
    case "video-unavailable":
      return "The video service isn't answering. It starts with the system; a restart brings it back if it died.";
    case "bad-argument":
      return message.length > 0 ? message : "That playback request wasn't valid.";
    default:
      return message.length > 0 ? message : "Playback failed.";
  }
}

// --- resume positions -------------------------------------------------
//
// One JSON store: { positions: { [path]: seconds } }. A position is
// worth resuming only when it is past the opening seconds and not
// effectively the end; anything else restarts from 0, so a finished
// video never resumes into its own credits. The store is capped —
// the oldest-inserted entries drop first (object key order).

export interface VideoState {
  positions: Record<string, number>;
}

export const RESUME_MIN_SEC = 5;
export const RESUME_END_MARGIN_SEC = 5;
export const STATE_MAX_ENTRIES = 100;

export function emptyVideoState(): VideoState {
  return { positions: {} };
}

/** Parse the store; any malformed shape reads as empty (never a throw). */
export function parseVideoState(text: string): VideoState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyVideoState();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return emptyVideoState();
  const raw = (parsed as Record<string, unknown>)["positions"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return emptyVideoState();
  const positions: Record<string, number> = {};
  for (const path of Object.keys(raw as Record<string, unknown>)) {
    const value = (raw as Record<string, unknown>)[path];
    if (typeof value === "number" && Number.isFinite(value) && value > 0)
      positions[path] = value;
  }
  return { positions };
}

export function serializeVideoState(state: VideoState): string {
  return JSON.stringify(state);
}

/**
 * The position to resume `path` at, or 0 for a fresh start: only a
 * saved position past RESUME_MIN_SEC and at least
 * RESUME_END_MARGIN_SEC before the end resumes.
 */
export function resumePosition(
  state: VideoState,
  path: string,
  durationSec: number,
): number {
  const saved = state.positions[path];
  if (typeof saved !== "number" || !Number.isFinite(saved)) return 0;
  if (saved < RESUME_MIN_SEC) return 0;
  if (
    Number.isFinite(durationSec) &&
    durationSec > 0 &&
    saved > durationSec - RESUME_END_MARGIN_SEC
  )
    return 0;
  return saved;
}

/**
 * Record (or clear) a position. A position under the resume floor
 * or within the end margin clears the entry instead of saving a
 * resume that would never be used. Returns a new state.
 */
export function recordPosition(
  state: VideoState,
  path: string,
  positionSec: number,
  durationSec: number,
): VideoState {
  const positions: Record<string, number> = { ...state.positions };
  const worthKeeping =
    Number.isFinite(positionSec) &&
    positionSec >= RESUME_MIN_SEC &&
    !(
      Number.isFinite(durationSec) &&
      durationSec > 0 &&
      positionSec > durationSec - RESUME_END_MARGIN_SEC
    );
  if (worthKeeping) {
    // Re-insert so the cap drops the least-recently-recorded first.
    delete positions[path];
    positions[path] = positionSec;
    const keys = Object.keys(positions);
    for (let i = 0; i < keys.length - STATE_MAX_ENTRIES; i++) delete positions[keys[i]];
  } else {
    delete positions[path];
  }
  return { positions };
}

/** Quote one CLI argument (the photos-lib quoteArg rule: the sevyn
 * CLI splits on whitespace, so a path with spaces must ride in
 * double quotes with backslashes and embedded quotes escaped). */
export function quoteArg(value: string): string {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}
