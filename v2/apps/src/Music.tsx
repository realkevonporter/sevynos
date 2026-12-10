// SevynOS v2 — the Music system app.
//
// Thin UI over audiod, the native audio daemon, through the RN
// audio module (SevynAudio — v2/rn/renderer/sevyn-audio.js), NOT
// the `sevyn music` CLI: the adapter speaks the daemon's protocol
// directly, off the JS thread, so the daemon is the source of truth
// for position, duration, and volume. No Chromium anywhere in this
// path: decode and ALSA output both live in audiod. The CLI survives
// in exactly one place — the library fallback below, which lists
// /data with `sevyn files` when the scan fails (daemon down).
//
//   library    — SevynAudio.scan("/data") on mount (real durations
//                from the daemon). When the scan fails (daemon down)
//                the library falls back to `sevyn files list /data`
//                filtered to audio files — those tracks list with an
//                unknown duration, and the screen says so.
//   transport  — play / pause / resume / stop, seek ±10 s, volume
//                ±10, next / previous (wraps around the library).
//                NOTE: the daemon reports playing:true AND paused:true
//                while paused (playing means "a track is loaded"),
//                so paused always wins over playing here — in the
//                state label, the Play/Pause button, and togglePlay.
//                Checking playing first would leave the button stuck
//                on "Pause" after pausing.
//   position   — polled from SevynAudio.status() once a second
//                while a track is playing or paused (the shell has
//                no push channel for playback state, so the app
//                polls; the interval is created in useEffect and
//                cleared on unmount — the same pattern as the
//                camera preview poll).
//
// The old volume-up bug is impossible by construction here: EVERY
// control goes through `callAudio`, which never throws — a bad call
// (daemon down, undecodable file, seek past the end) is a rejected
// promise carrying an AudiodError with a stable code, and it lands
// as an error line on screen. Nothing in this file throws into
// Genesis, and no handler awaits without a catch.
//
// Layout — the macOS Music look, built to Kevon's mockup
// (2026-12-02, item 2 of the macOS-look program). The window title
// bar and traffic lights are the Genesis frame item — another
// builder owns those; this file builds the sidebar, the main area,
// and the Now Playing bar. The title bar here is unchanged
// (controls stay RIGHT per the locked layout-manifest Decision 1 —
// macOS puts its traffic lights left, SevynOS does not).
//
//   sidebar    — Library: Recently Added (default), Artists,
//                Albums, Songs; divider; Playlists: Favorites,
//                Chill, Workout. The selected row is a violet pill
//                (the accent at 15% with an accent label).
//   main area  — a pill search bar ("Search albums, artists, or
//                songs"). A query opens grouped results — matching
//                Songs, Albums, and Artists in their own sections —
//                instead of filtering the active view; clearing it
//                returns to the view. Then the album grid: large
//                rounded-square covers with a bold title + artist
//                beneath each, 3 across. Recently Added is the grid
//                in reverse scan order; Albums is the same grid
//                alphabetically. Artists is the track list grouped
//                by artist; Songs is the flat track list with Title
//                / Artist / Album / Time columns. Up Next is the
//                queue in play order (current track first, then the
//                rest, wrapping to the top). Tapping an album tile
//                plays its first track; tapping a track row plays it.
//   album art  — generated blobs, NOT embedded art. The scan
//                carries no artwork and there is no channel that
//                could carry it: audiod reads no metadata tags
//                (title/artist come from the filename, album is
//                always "Local Library"), the adapter exposes no
//                art field, the app has no binary file-read channel
//                (`sevyn files cat` is text, capped at 64 KiB), and
//                the host painter decodes PNG only, from a
//                filesystem path — embedded JPEG art (the common
//                case) could not be shown even if extracted.
//                Embedded art therefore needs a scan field (audiod
//                work) or an extract-to-PNG channel plus JPEG
//                decode in the painter; both are follow-ups outside
//                this piece (audiod is reuse-only here). Every tile
//                stays deterministic generated art: a vivid base
//                colour with translucent abstract blobs, hashed from
//                the album so an album always gets the same tile.
//   now playing — the bottom bar: album thumbnail + track title /
//                artist · album · state on the left (the position
//                lives only in the progress row, not twice); the transport
//                centred (Previous / Play-Pause / Next as icons, the
//                Play-Pause button a violet circle); seek ±10 s,
//                Stop, and the volume cluster on the right with the
//                AirPlay glyph (look only — AirPlay is not
//                implemented), plus the Mini player button (P6): it
//                opens the floating companion window
//                (MiniPlayer.tsx), and reads "Hide mini player" while
//                that window is open. The progress bar is the bar's
//                bottom strip, with elapsed / total at its ends. It is a
//                display, not a scrubber: the host has no
//                slider/drag for it, so seek stays the ±10 s
//                buttons. Up Next is reached from the sidebar, not
//                from a button in this bar: the centre cluster has
//                no room for one at 800px without squishing the
//                track title (Kevon's "don't squish" rule), and the
//                right-hand cluster is the mini-player toggle's.
//
// "Recently Added" has no date to sort by — the scan carries no
// added date — so it shows the albums in reverse scan order (most
// recently discovered first). True date-added ordering waits on
// scan metadata.
//
// Playlists have no store yet: there is no like mechanism and no
// playlist editor, so Favorites / Chill / Workout show empty
// states. Playlist creation is a follow-up.
//
// Deliberately out of v1 (follow-ups, see the PR): playlists,
// shuffle/repeat, metadata tags / embedded artwork (needs scan
// support — see the album-art note above), a search backend
// (search here is client-side, over the scanned library), and
// auto-advance (when a track ends the app stops at "Finished", as
// before — advancing into the queue changes playback behaviour
// and needs Kevon's word; Next / Previous already step through
// the queue order).
//
// The adapter needs no manifest permission — the host's Sevyn.audio*
// functions are ungated — so there is no permission gate here.
// cli.exec stays in the manifest only for the files-list fallback.

import * as React from "react";
import { View, Text, TextInput, Image, Pressable, ScrollView } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { subscribeStatus, getStatusSnapshot } from "../../rn/renderer/sevyn-renderer";
import { runCli } from "./cli";
import { getOpenFile, subscribeOpenFile } from "./open-file";
import { symbolDarkPath, symbolPath } from "./icons";
import { resolveAccent, selectionTint, typeStyle, useTheme } from "./theme";
import { AudiodError, SevynAudio } from "../../rn/renderer/sevyn-audio";
import type { AudiodStatus, AudiodTrack } from "../../rn/renderer/sevyn-audio";

const MUSIC_DIR = "/data";
const STATUS_POLL_MS = 1000;
const VOLUME_STEP = 10;
const SEEK_STEP = 10;

const AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac"]);

// Mockup geometry, on the manifest's 4pt scale. The sidebar is
// 200px (the mockup's ~21% of the window); the grid is 3 across
// with 20px outer padding and 16px gaps; rows are the manifest
// 36px list row grown to 40 so the 32px art tile breathes.
const SIDEBAR_WIDTH = 200;
const SIDEBAR_ROW_HEIGHT = 32;
const NOW_PLAYING_ART = 56;
const ROW_HEIGHT = 40;
const ART_SIZE = 32;
const GRID_PAD = 20;
const GRID_GAP = 16;
const GRID_COLS_WIDE = 3;
const GRID_COLS_NARROW = 2;
const ARTIST_COL_WIDTH = 140;
const ALBUM_COL_WIDTH = 140;
const TIME_COL_WIDTH = 48;

// P2 facelift: the palette + the user's accent come from the theme
// module (useTheme, below). Accent is the signal: selection tint,
// progress fill, primary button, state label, the sidebar's
// selected pill — the app's registry colour is not the accent.

type Track = AudiodTrack;

type PlaybackStatus = {
  playing: boolean;
  paused: boolean;
  positionSec: number;
  durationSec: number;
  volume: number;
  trackPath: string | null;
};

type LibraryResult = {
  tracks: Track[];
  /** "scan" = daemon scan (real durations); "files" = files-list fallback. */
  source: "scan" | "files";
  error: string;
};

/** The sidebar's view: library views over the real tracks, plus
 * the three playlist rows (empty states — no playlist store yet). */
type LibraryView =
  | "recent"
  | "artists"
  | "albums"
  | "songs"
  | "upnext"
  | "favorites"
  | "chill"
  | "workout";

type Album = {
  key: string;
  title: string;
  artist: string;
  rows: Track[];
};

function isAudioName(name: string): boolean {
  const lower = name.toLowerCase();
  for (const ext of AUDIO_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

function formatOf(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot >= 0 ? path.slice(dot + 1).toLowerCase() : "wav";
}

function titleOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const base = (slash >= 0 ? path.slice(slash + 1) : path).replace(/\.[^.]+$/, "");
  return base;
}

/** The adapter's status shape, mapped to the app's PlaybackStatus. */
function statusFromAdapter(st: AudiodStatus): PlaybackStatus {
  return {
    playing: st.playing,
    paused: st.paused,
    positionSec: st.currentPositionSec,
    durationSec: st.durationSec,
    volume: st.volume,
    trackPath: st.track !== null ? st.track.path : null,
  };
}

/**
 * Library from the daemon scan, falling back to a files listing.
 * The scan is async (the adapter never blocks the JS thread); the
 * fallback is the one `sevyn` CLI call left in this file.
 */
async function loadLibrary(): Promise<LibraryResult> {
  try {
    const tracks = await SevynAudio.scan(MUSIC_DIR);
    return { tracks, source: "scan", error: "" };
  } catch {
    // The scan failed (daemon down): list the files directly so the
    // library still shows. Durations are unknown here — the screen
    // says so.
  }
  const listed = runCli("sevyn files list " + MUSIC_DIR);
  if (listed.code === 0) {
    const tracks: Track[] = [];
    for (const line of listed.out.split("\n")) {
      if (!line.startsWith("f ")) continue;
      const name = line.slice(2);
      if (!isAudioName(name)) continue;
      const path = MUSIC_DIR + "/" + name;
      tracks.push({
        id: path,
        title: titleOf(path),
        artist: "Unknown Artist",
        album: "Local Library",
        durationSec: 0,
        path,
        format: formatOf(path),
      });
    }
    return { tracks, source: "files", error: "" };
  }
  return { tracks: [], source: "files", error: "Could not reach the audio service." };
}

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "–:––";
  const total = Math.floor(sec);
  return String(Math.floor(total / 60)) + ":" + String(total % 60).padStart(2, "0");
}

const IDLE_STATUS: PlaybackStatus = {
  playing: false,
  paused: false,
  positionSec: 0,
  durationSec: 0,
  volume: 100,
  trackPath: null,
};

const EMPTY_LIBRARY: LibraryResult = { tracks: [], source: "files", error: "" };

/** Group the tracks by artist or album, first-seen order. */
function groupTracks(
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
function albumsOf(list: Track[]): Album[] {
  const albums: Album[] = [];
  for (const t of list) {
    const key = t.album + "\n" + t.artist;
    const found = albums.find((a) => a.key === key);
    if (found !== undefined) found.rows.push(t);
    else albums.push({ key, title: t.album, artist: t.artist, rows: [t] });
  }
  return albums;
}

/** One track matches a lower-cased query on title, artist, or album. */
function matchesQuery(track: Track, q: string): boolean {
  return (
    track.title.toLowerCase().includes(q) ||
    track.artist.toLowerCase().includes(q) ||
    track.album.toLowerCase().includes(q)
  );
}

/** The queue in play order: the current track first, then the
 * tracks after it in library order, wrapping to the top — the same
 * order Next / Previous step through. Nothing playing, or the
 * playing file outside the library: the library in order. */
export function queueOf(list: Track[], currentPath: string | null): Track[] {
  if (list.length === 0) return [];
  const idx = list.findIndex((t) => t.path === currentPath);
  if (idx < 0) return [...list];
  return [...list.slice(idx), ...list.slice(0, idx)];
}

export type SearchGroups = {
  tracks: Track[];
  albums: Album[];
  artists: { key: string; rows: Track[] }[];
};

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

/** Deterministic hash: an album always gets the same art. */
function hashOf(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h;
}

// Generated album art, in the mockup's colourful abstract style:
// a vivid base with translucent blobs. Six schemes; two blob
// arrangements (fractions of the tile, all inside it — the host
// has no overflow clip, so no blob may cross the tile's edge).
const ART_SCHEMES: { base: string; blobs: string[] }[] = [
  {
    base: "#7c3aed",
    blobs: ["rgba(167,139,250,0.85)", "rgba(109,40,217,0.7)", "rgba(196,181,253,0.6)"],
  },
  {
    base: "#0d9488",
    blobs: ["rgba(45,212,191,0.85)", "rgba(13,148,136,0.7)", "rgba(153,246,228,0.6)"],
  },
  {
    base: "#ea580c",
    blobs: ["rgba(249,115,22,0.85)", "rgba(154,52,18,0.7)", "rgba(253,186,116,0.6)"],
  },
  {
    base: "#db2777",
    blobs: ["rgba(244,114,182,0.85)", "rgba(190,24,93,0.7)", "rgba(251,207,232,0.6)"],
  },
  {
    base: "#059669",
    blobs: ["rgba(52,211,153,0.85)", "rgba(5,150,105,0.7)", "rgba(167,243,208,0.6)"],
  },
  {
    base: "#e11d48",
    blobs: ["rgba(251,113,133,0.85)", "rgba(225,29,72,0.7)", "rgba(254,205,211,0.6)"],
  },
];

const BLOB_LAYOUTS: { d: number; x: number; y: number }[][] = [
  [
    { d: 0.68, x: 0.3, y: 0.02 },
    { d: 0.64, x: 0.02, y: 0.36 },
    { d: 0.4, x: 0.38, y: 0.3 },
  ],
  [
    { d: 0.7, x: 0.02, y: 0.02 },
    { d: 0.64, x: 0.34, y: 0.36 },
    { d: 0.38, x: 0.32, y: 0.08 },
  ],
];

/** The generated art tile for an album (or any key). Shared with
 * the mini player (MiniPlayer.tsx) — one art language for both
 * windows. */
export function albumArt(key: string, size: number): React.ReactElement {
  const h = hashOf(key);
  const scheme = ART_SCHEMES[h % ART_SCHEMES.length] ?? ART_SCHEMES[0];
  const layout = BLOB_LAYOUTS[h % BLOB_LAYOUTS.length] ?? BLOB_LAYOUTS[0];
  const radius = Math.max(6, Math.round(size * 0.1));
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        backgroundColor: scheme.base,
      }}
    >
      {layout.map((b, i) => {
        const d = Math.round(size * b.d);
        return (
          <View
            key={i}
            style={{
              position: "absolute",
              left: Math.round(size * b.x),
              top: Math.round(size * b.y),
              width: d,
              height: d,
              borderRadius: Math.round(d / 2),
              backgroundColor: scheme.blobs[i] ?? scheme.blobs[0],
            }}
          />
        );
      })}
    </View>
  );
}

export function Music(): React.ReactElement {
  const { mode, colors, accent, accentFill } = useTheme();
  // Transport / sidebar glyphs: dark on light surfaces, white on
  // dark ones (the existing symbolDarkPath pattern, mode-aware).
  const glyph = (icon: string): string =>
    mode === "light" ? symbolDarkPath(icon) : symbolPath(icon);
  const [library, setLibrary] = React.useState<LibraryResult>(EMPTY_LIBRARY);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [status, setStatus] = React.useState<PlaybackStatus>(IDLE_STATUS);
  const [currentPath, setCurrentPath] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string>("");
  const [view, setView] = React.useState<LibraryView>("recent");
  const [query, setQuery] = React.useState<string>("");
  const pollRef = React.useRef<boolean>(false);

  // Mini player (P6): the floating companion window is a real appd
  // app (`music-mini-player`) — the shell publishes its state on
  // the `music.miniplayer` status key ("open" / "closed"), and this
  // toggle launches it or closes it (`sevyn app close`, through
  // the cli.exec this app already holds). The key flips when the
  // window stops — including when the user closes it from its own
  // frame — so the label never goes stale.
  const miniPlayerStatus = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as { "music.miniplayer"?: string };
  const miniPlayerOpen = miniPlayerStatus["music.miniplayer"] === "open";

  function toggleMiniPlayer(): void {
    if (miniPlayerOpen) {
      runCli("sevyn app close music-mini-player");
      Sevyn.log("MUSIC mini player close");
      return;
    }
    if (Sevyn.launchApp("music-mini-player")) {
      Sevyn.log("MUSIC mini player open");
    }
  }

  const tracks = library.tracks;
  const currentIndex = tracks.findIndex((t) => t.path === currentPath);
  const current = currentIndex >= 0 ? tracks[currentIndex] : null;
  const durationSec =
    current !== null && current.durationSec > 0
      ? current.durationSec
      : status.durationSec;
  const stateLabel = status.paused
    ? "Paused"
    : status.playing
      ? "Playing"
      : currentPath !== null && status.positionSec >= durationSec && durationSec > 0
        ? "Finished"
        : "Stopped";
  const rowSelectionTint = selectionTint(accent, mode, tokens.files.selectionAlpha[mode]);
  const sidebarSelectedTint = selectionTint(
    accent,
    mode,
    tokens.desktopIcons.selectionAlpha[mode],
  );

  // Client-side search: album, artist, or song, case-insensitive.
  const q = query.trim().toLowerCase();
  const filteredTracks = q === "" ? tracks : tracks.filter((t) => matchesQuery(t, q));

  // Grid geometry from the live window width (Sevyn.width updates
  // on resize and the renderer re-renders): 3 across, 2 when the
  // main area is too narrow for three.
  const winWidth = typeof Sevyn.width === "number" && Sevyn.width > 0 ? Sevyn.width : 800;
  const contentWidth = winWidth - SIDEBAR_WIDTH;
  const gridCols = contentWidth < 560 ? GRID_COLS_NARROW : GRID_COLS_WIDE;
  const tileSize = Math.floor(
    (contentWidth - GRID_PAD * 2 - GRID_GAP * (gridCols - 1)) / gridCols,
  );

  // Library + playback state load once on mount (the scan is
  // async — the adapter never blocks the JS thread). The status
  // read picks up a track already playing from an earlier session.
  React.useEffect(() => {
    let cancelled = false;
    void loadLibrary().then((next) => {
      if (!cancelled) {
        setLibrary(next);
        setLoading(false);
      }
    });
    void SevynAudio.status().then(
      (found) => {
        if (cancelled) return;
        setStatus(statusFromAdapter(found));
        setCurrentPath(found.track !== null ? found.track.path : null);
      },
      () => {
        // Daemon down on mount: stay idle; the library fallback
        // already says so on screen.
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * One guarded adapter call. Never throws: a rejected promise
   * (daemon down, undecodable file, seek past the end) carries an
   * AudiodError with a stable code, and it lands as an on-screen
   * error (with the code) and a null status. A success clears the
   * error. This is the guard the old volume-up bug needed — the
   * caller never sees a rejection.
   */
  async function callAudio(
    fn: () => Promise<AudiodStatus>,
  ): Promise<PlaybackStatus | null> {
    try {
      const next = statusFromAdapter(await fn());
      setError("");
      return next;
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : "Audio service failed.";
      const code = caught instanceof AudiodError ? caught.code : "";
      setError(code !== "" ? detail + " (" + code + ")" : detail);
      return null;
    }
  }

  async function pollStatus(): Promise<void> {
    if (pollRef.current) return;
    pollRef.current = true;
    try {
      const next = await callAudio(() => SevynAudio.status());
      if (next !== null) setStatus(next);
    } finally {
      pollRef.current = false;
    }
  }

  // Real playback position, polled from the daemon while a track is
  // playing or paused (the shell has no push channel for playback
  // state). A self-rescheduling setTimeout, not setInterval: the host
  // installs setTimeout / clearTimeout only — there is no setInterval
  // in the app's runtime (bare setInterval throws "Property
  // 'setInterval' doesn't exist" on-device). The timeout is cleared
  // on unmount / state change.
  React.useEffect(() => {
    if (currentPath === null || (!status.playing && !status.paused)) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      if (stopped) return;
      void pollStatus();
      if (!stopped) timer = setTimeout(tick, STATUS_POLL_MS);
    };
    timer = setTimeout(tick, STATUS_POLL_MS);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
    // pollStatus is stable by construction (no deps); the effect
    // re-runs only when the playing/paused state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPath, status.playing, status.paused]);

  async function playTrack(track: Track): Promise<void> {
    const next = await callAudio(() => SevynAudio.play({ path: track.path, track }));
    if (next === null) return;
    setCurrentPath(track.path);
    setStatus(next);
    Sevyn.log("MUSIC play " + track.path);
  }

  // Play a file opened from Files (not necessarily in the scanned
  // library): build the track the same way the files-list fallback
  // does and play it by path.
  async function playPath(path: string): Promise<void> {
    const track: Track = {
      id: path,
      title: titleOf(path),
      artist: "Unknown Artist",
      album: "Local Library",
      durationSec: 0,
      path,
      format: formatOf(path),
    };
    await playTrack(track);
  }

  // Open-with: a file launched from Files (Sevyn.openFile at launch,
  // or an EVENT OPEN while already running) plays here. Only audio
  // files arrive through the association; anything else is ignored.
  React.useEffect(() => {
    const initial = getOpenFile();
    if (initial !== null && isAudioName(initial)) void playPath(initial);
    subscribeOpenFile((p) => {
      if (isAudioName(p)) void playPath(p);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function togglePlay(): Promise<void> {
    if (status.paused) {
      const next = await callAudio(() => SevynAudio.resume());
      if (next !== null) setStatus(next);
      return;
    }
    if (status.playing) {
      const next = await callAudio(() => SevynAudio.pause());
      if (next !== null) setStatus(next);
      return;
    }
    const track = current ?? tracks[0];
    if (track !== undefined) await playTrack(track);
  }

  async function playNext(): Promise<void> {
    if (tracks.length === 0) return;
    const next = tracks[(currentIndex + 1) % tracks.length];
    if (next !== undefined) await playTrack(next);
  }

  async function playPrevious(): Promise<void> {
    if (tracks.length === 0) return;
    const prev = tracks[(currentIndex - 1 + tracks.length) % tracks.length];
    if (prev !== undefined) await playTrack(prev);
  }

  async function stopPlayback(): Promise<void> {
    const next = await callAudio(() => SevynAudio.stop());
    if (next !== null) setStatus(next);
  }

  async function seekBy(deltaSec: number): Promise<void> {
    if (durationSec <= 0) {
      setError("Seek needs a track with a known length.");
      return;
    }
    const target = Math.min(Math.max(0, status.positionSec + deltaSec), durationSec);
    if (!Number.isFinite(target)) {
      setError("Seek needs a finite position.");
      return;
    }
    const next = await callAudio(() => SevynAudio.seek(Math.floor(target)));
    if (next !== null) setStatus(next);
  }

  async function changeVolume(delta: number): Promise<void> {
    const target = Math.min(100, Math.max(0, status.volume + delta));
    if (!Number.isFinite(target)) {
      setError("Volume needs a finite level.");
      return;
    }
    const next = await callAudio(() => SevynAudio.setVolume(target));
    if (next !== null) setStatus(next);
  }

  async function rescan(): Promise<void> {
    setLoading(true);
    setError("");
    Sevyn.log("MUSIC rescan");
    const next = await loadLibrary();
    setLibrary(next);
    setLoading(false);
    try {
      const found = await SevynAudio.status();
      setStatus(statusFromAdapter(found));
      setCurrentPath(found.track !== null ? found.track.path : null);
    } catch {
      setStatus(IDLE_STATUS);
    }
  }

  /**
   * One secondary control: a 28px button (the manifest's minimum
   * control size) with its label. The labels stay — the app e2e
   * checks tap by them — so seek / stop / volume keep text buttons
   * while the transport itself is icon-only, per the mockup.
   */
  function controlButton(
    label: string,
    onPress: () => void,
    opts?: { primary?: boolean },
  ): React.ReactElement {
    const primary = opts?.primary === true;
    return (
      <Pressable
        onPress={onPress}
        style={{
          backgroundColor: primary ? accentFill : colors.hover,
          borderRadius: 6,
          height: 28,
          paddingLeft: 12,
          paddingRight: 12,
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "row",
        }}
      >
        <Text
          style={{
            color: primary ? resolveAccent(accent, mode).onFill : colors.textPrimary,
            ...typeStyle("title3"),
            fontWeight: "600",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  /** An icon-only transport button (Previous / Next): 36px, dark glyph. */
  function iconButton(icon: string, onPress: () => void): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          width: 36,
          height: 36,
          borderRadius: 18,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Image source={glyph(icon)} style={{ width: 20, height: 20 }} />
      </Pressable>
    );
  }

  function sidebarItem(
    label: string,
    icon: string,
    next: LibraryView,
  ): React.ReactElement {
    const selected = view === next;
    return (
      <Pressable
        onPress={() => {
          setView(next);
        }}
        style={{
          height: SIDEBAR_ROW_HEIGHT,
          borderRadius: 16,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 12,
          paddingRight: 12,
          marginTop: 4,
          backgroundColor: selected ? sidebarSelectedTint : colors.hover,
        }}
      >
        <Image source={glyph(icon)} style={{ width: 20, height: 20, marginRight: 8 }} />
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: selected ? "600" : "normal",
            color: selected ? resolveAccent(accent, mode).text : colors.textPrimary,
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function sidebar(): React.ReactElement {
    return (
      <View
        style={{
          width: SIDEBAR_WIDTH,
          backgroundColor: colors.hover,
          paddingLeft: 12,
          paddingRight: 8,
          paddingTop: 12,
        }}
      >
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, paddingLeft: 12 }}
        >
          Library
        </Text>
        {sidebarItem("Recently Added", "clock", "recent")}
        {sidebarItem("Artists", "mic", "artists")}
        {sidebarItem("Albums", "disc", "albums")}
        {sidebarItem("Songs", "note", "songs")}
        {sidebarItem("Up Next", "play", "upnext")}
        <View
          style={{
            height: 1,
            backgroundColor: colors.border,
            marginLeft: 12,
            marginRight: 8,
            marginTop: 12,
            marginBottom: 12,
          }}
        />
        <Text
          style={{ ...typeStyle("body"), color: colors.textSecondary, paddingLeft: 12 }}
        >
          Playlists
        </Text>
        {sidebarItem("Favorites", "heart", "favorites")}
        {sidebarItem("Chill", "note", "chill")}
        {sidebarItem("Workout", "bolt", "workout")}
      </View>
    );
  }

  function searchBar(): React.ReactElement {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: colors.sunken,
          borderRadius: 18,
          height: 36,
          paddingLeft: 12,
          paddingRight: 12,
          marginLeft: GRID_PAD,
          marginRight: GRID_PAD,
          marginTop: 16,
          marginBottom: 12,
        }}
      >
        <Image
          source={glyph("search")}
          style={{ width: 16, height: 16, marginRight: 8 }}
        />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search albums, artists, or songs"
          style={{ flex: 1, height: 36, ...typeStyle("body"), color: colors.textPrimary }}
        />
        {query !== "" ? (
          <Pressable
            onPress={() => {
              setQuery("");
            }}
            style={{
              marginLeft: 8,
              height: 28,
              paddingLeft: 8,
              paddingRight: 8,
              borderRadius: 6,
              backgroundColor: colors.hover,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                ...typeStyle("callout"),
                color: resolveAccent(accent, mode).text,
              }}
            >
              Clear
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  function trackRow(track: Track): React.ReactElement {
    const isCurrent = track.path === currentPath;
    return (
      <Pressable
        key={track.path}
        onPress={() => {
          void playTrack(track);
        }}
        style={{
          height: ROW_HEIGHT,
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: isCurrent ? selectionTint : colors.appBody,
          borderRadius: 6,
          paddingLeft: 8,
          paddingRight: 8,
          marginLeft: 8,
          marginRight: 8,
        }}
      >
        {albumArt(track.album + "\n" + track.artist, ART_SIZE)}
        <View style={{ flex: 1, marginLeft: 8, justifyContent: "center" }}>
          <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>
            {track.title}
          </Text>
          {isCurrent ? (
            <Text
              style={{
                ...typeStyle("callout"),
                color: resolveAccent(accent, mode).text,
                marginTop: 2,
              }}
            >
              {stateLabel}
            </Text>
          ) : null}
        </View>
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            width: ARTIST_COL_WIDTH,
          }}
        >
          {track.artist}
        </Text>
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            width: ALBUM_COL_WIDTH,
          }}
        >
          {track.album}
        </Text>
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            width: TIME_COL_WIDTH,
            textAlign: "right",
          }}
        >
          {track.durationSec > 0 ? formatTime(track.durationSec) : "–:––"}
        </Text>
      </Pressable>
    );
  }

  function columnHeaders(): React.ReactElement {
    return (
      <View>
        <View
          style={{
            height: 28,
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            paddingRight: 16,
          }}
        >
          <Text
            style={{
              flex: 1,
              ...typeStyle("callout"),
              color: colors.textSecondary,
              marginLeft: ART_SIZE + 8,
            }}
          >
            Title
          </Text>
          <Text
            style={{
              ...typeStyle("callout"),
              color: colors.textSecondary,
              width: ARTIST_COL_WIDTH,
            }}
          >
            Artist
          </Text>
          <Text
            style={{
              ...typeStyle("callout"),
              color: colors.textSecondary,
              width: ALBUM_COL_WIDTH,
            }}
          >
            Album
          </Text>
          <Text
            style={{
              ...typeStyle("callout"),
              color: colors.textSecondary,
              width: TIME_COL_WIDTH,
              textAlign: "right",
            }}
          >
            Time
          </Text>
        </View>
        <View style={{ height: 1, backgroundColor: colors.border }} />
      </View>
    );
  }

  function noResults(): React.ReactElement {
    return (
      <View style={{ paddingLeft: GRID_PAD, paddingRight: GRID_PAD, paddingTop: 24 }}>
        <Text
          style={{
            ...typeStyle("title2"),
            fontWeight: "bold",
            color: colors.textPrimary,
          }}
        >
          No results
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}>
          {'No results for "' + query + '".'}
        </Text>
      </View>
    );
  }

  // The album tiles, 3 across (2 when narrow): one tile per album.
  // Tapping a tile plays the album's first track. The rows only, no
  // scroll container — the grid wraps them in one, and the search
  // results reuse them inside their own.
  function albumTiles(albums: Album[]): React.ReactElement {
    const rows: Album[][] = [];
    for (let i = 0; i < albums.length; i += gridCols) {
      rows.push(albums.slice(i, i + gridCols));
    }
    return (
      <View>
        {rows.map((row, ri) => (
          <View key={ri} style={{ flexDirection: "row", marginBottom: 20 }}>
            {row.map((album, ci) => (
              <Pressable
                key={album.key}
                onPress={() => {
                  const first = album.rows[0];
                  if (first !== undefined) void playTrack(first);
                }}
                style={{
                  width: tileSize,
                  marginRight: ci < row.length - 1 ? GRID_GAP : 0,
                }}
              >
                {albumArt(album.key, tileSize)}
                <Text
                  style={{
                    ...typeStyle("title3"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                    textAlign: "center",
                    marginTop: 8,
                  }}
                >
                  {album.title}
                </Text>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textSecondary,
                    textAlign: "center",
                    marginTop: 2,
                  }}
                >
                  {album.artist}
                </Text>
              </Pressable>
            ))}
          </View>
        ))}
      </View>
    );
  }

  // The album grid: the tiles in a scroll view.
  function albumGrid(albums: Album[]): React.ReactElement {
    if (albums.length === 0) return noResults();
    return (
      <ScrollView style={{ flex: 1 }}>
        <View
          style={{
            paddingLeft: GRID_PAD,
            paddingRight: GRID_PAD,
            paddingTop: 8,
            paddingBottom: 20,
          }}
        >
          {albumTiles(albums)}
        </View>
      </ScrollView>
    );
  }

  function songList(): React.ReactElement {
    if (filteredTracks.length === 0) return noResults();
    return (
      <View style={{ flex: 1 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 8,
            paddingBottom: 4,
          }}
        >
          <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
            {String(filteredTracks.length) +
              (filteredTracks.length === 1 ? " track" : " tracks")}
          </Text>
          {library.source === "files" ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginLeft: 8 }}
            >
              · durations unknown — audio service unreachable
            </Text>
          ) : null}
        </View>
        {columnHeaders()}
        <ScrollView style={{ flex: 1, paddingTop: 4, paddingBottom: 8 }}>
          {filteredTracks.map((track) => trackRow(track))}
        </ScrollView>
      </View>
    );
  }

  function artistList(): React.ReactElement {
    const groups = groupTracks(filteredTracks, "artist");
    if (groups.length === 0) return noResults();
    return (
      <ScrollView style={{ flex: 1, paddingTop: 4, paddingBottom: 8 }}>
        {groups.map((group) => (
          <View key={group.key}>
            <Text
              style={{
                ...typeStyle("title3"),
                fontWeight: "bold",
                color: colors.textPrimary,
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 8,
                paddingBottom: 4,
              }}
            >
              {group.key}
            </Text>
            {group.rows.map((track) => trackRow(track))}
          </View>
        ))}
      </ScrollView>
    );
  }

  /** A section header inside the search results: "Songs · 3". */
  function sectionHeader(title: string, count: number): React.ReactElement {
    return (
      <Text
        style={{
          ...typeStyle("title3"),
          fontWeight: "bold",
          color: colors.textPrimary,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 12,
          paddingBottom: 4,
        }}
      >
        {title + " · " + String(count)}
      </Text>
    );
  }

  /** One matching artist in the search results. Tapping it opens
   * the Artists view (the query clears — a query would keep the
   * results view on screen instead of the Artists list). */
  function artistRow(group: { key: string; rows: Track[] }): React.ReactElement {
    return (
      <Pressable
        key={group.key}
        onPress={() => {
          setQuery("");
          setView("artists");
        }}
        style={{
          height: ROW_HEIGHT,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 16,
          paddingRight: 16,
          marginLeft: 8,
          marginRight: 8,
          borderRadius: 6,
          backgroundColor: colors.appBody,
        }}
      >
        <Image source={glyph("mic")} style={{ width: 20, height: 20, marginRight: 8 }} />
        <Text style={{ flex: 1, ...typeStyle("title3"), color: colors.textPrimary }}>
          {group.key}
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
          {String(group.rows.length) + (group.rows.length === 1 ? " track" : " tracks")}
        </Text>
      </Pressable>
    );
  }

  // Search results, grouped over the whole library: matching songs,
  // then matching albums, then matching artists. A section shows
  // only when it has matches; nothing matching anywhere is the
  // no-results state. Song rows and album tiles play on tap, like
  // their views; an artist row opens the Artists view.
  function searchResults(): React.ReactElement {
    const groups = searchGroups(tracks, query);
    const total = groups.tracks.length + groups.albums.length + groups.artists.length;
    if (total === 0) return noResults();
    const parts: string[] = [];
    if (groups.tracks.length > 0)
      parts.push(
        String(groups.tracks.length) + (groups.tracks.length === 1 ? " song" : " songs"),
      );
    if (groups.albums.length > 0)
      parts.push(
        String(groups.albums.length) +
          (groups.albums.length === 1 ? " album" : " albums"),
      );
    if (groups.artists.length > 0)
      parts.push(
        String(groups.artists.length) +
          (groups.artists.length === 1 ? " artist" : " artists"),
      );
    return (
      <ScrollView style={{ flex: 1, paddingTop: 8, paddingBottom: 20 }}>
        <View style={{ paddingLeft: GRID_PAD, paddingRight: GRID_PAD }}>
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            {'Results for "' + query.trim() + '"'}
          </Text>
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 4 }}
          >
            {parts.join(" · ")}
          </Text>
        </View>
        {groups.tracks.length > 0 ? (
          <View>
            {sectionHeader("Songs", groups.tracks.length)}
            {columnHeaders()}
            {groups.tracks.map((track) => trackRow(track))}
          </View>
        ) : null}
        {groups.albums.length > 0 ? (
          <View>
            {sectionHeader("Albums", groups.albums.length)}
            <View
              style={{
                paddingLeft: GRID_PAD,
                paddingRight: GRID_PAD,
                paddingTop: 8,
              }}
            >
              {albumTiles(groups.albums)}
            </View>
          </View>
        ) : null}
        {groups.artists.length > 0 ? (
          <View>
            {sectionHeader("Artists", groups.artists.length)}
            {groups.artists.map((group) => artistRow(group))}
          </View>
        ) : null}
      </ScrollView>
    );
  }

  // Up Next: the queue in play order — the current track first,
  // then the tracks after it, wrapping to the top. Tapping a row
  // plays that track (and the queue re-roots on it). Nothing
  // playing yet: the library in order, and the header says so; a
  // playing file outside the library queues the library instead.
  function upNextList(): React.ReactElement {
    const queue = queueOf(tracks, currentPath);
    if (queue.length === 0) return noResults();
    return (
      <View style={{ flex: 1 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 8,
            paddingBottom: 4,
          }}
        >
          <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
            {String(queue.length) +
              (queue.length === 1 ? " track" : " tracks") +
              " in the queue"}
          </Text>
          {current === null ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginLeft: 8 }}
            >
              · nothing playing yet — tap a track to start
            </Text>
          ) : currentIndex < 0 ? (
            <Text
              style={{ ...typeStyle("body"), color: colors.textSecondary, marginLeft: 8 }}
            >
              · the playing file is outside the library
            </Text>
          ) : null}
        </View>
        {columnHeaders()}
        <ScrollView style={{ flex: 1, paddingTop: 4, paddingBottom: 8 }}>
          {queue.map((track) => trackRow(track))}
        </ScrollView>
      </View>
    );
  }

  function playlistEmpty(title: string, body: string): React.ReactElement {
    return (
      <View style={{ paddingLeft: GRID_PAD, paddingRight: GRID_PAD, paddingTop: 24 }}>
        <Text
          style={{
            ...typeStyle("title2"),
            fontWeight: "bold",
            color: colors.textPrimary,
          }}
        >
          {title}
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}>
          {body}
        </Text>
      </View>
    );
  }

  function contentForView(): React.ReactElement {
    // A query replaces the active view with grouped results;
    // clearing it returns to the view.
    if (q !== "") return searchResults();
    switch (view) {
      case "recent":
        // No added date in the scan, so Recently Added is the
        // albums in reverse scan order (most recently discovered
        // first) — the albums reverse, the tracks inside each
        // album keep scan order. See the file header.
        return albumGrid(albumsOf(filteredTracks).reverse());
      case "albums":
        return albumGrid(
          albumsOf(filteredTracks).sort((a, b) =>
            a.title < b.title ? -1 : a.title > b.title ? 1 : 0,
          ),
        );
      case "artists":
        return artistList();
      case "songs":
        return songList();
      case "upnext":
        return upNextList();
      case "favorites":
        return playlistEmpty("Favorites", "No favorites yet.");
      case "chill":
        return playlistEmpty("Chill", "This playlist is empty.");
      case "workout":
        return playlistEmpty("Workout", "This playlist is empty.");
    }
  }

  function nowPlayingBar(): React.ReactElement {
    const playIcon = status.paused || !status.playing ? "play" : "pause";
    const progress = durationSec > 0 ? status.positionSec : 0;
    const remainder = Math.max(durationSec - status.positionSec, 0);
    return (
      <View style={{ backgroundColor: colors.surface }}>
        <View style={{ height: 1, backgroundColor: colors.border }} />
        <View
          style={{
            height: 56,
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            paddingRight: 16,
          }}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
            {current !== null ? (
              albumArt(current.album + "\n" + current.artist, NOW_PLAYING_ART)
            ) : (
              <View
                style={{
                  width: NOW_PLAYING_ART,
                  height: NOW_PLAYING_ART,
                  borderRadius: 8,
                  backgroundColor: colors.hover,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Image source={glyph("note")} style={{ width: 24, height: 24 }} />
              </View>
            )}
            <View style={{ flex: 1, marginLeft: 12, justifyContent: "center" }}>
              <Text
                style={{
                  ...typeStyle("title3"),
                  fontWeight: "bold",
                  color: colors.textPrimary,
                }}
              >
                {current !== null ? current.title : "Nothing playing"}
              </Text>
              <Text
                style={{
                  ...typeStyle("callout"),
                  color: colors.textSecondary,
                  marginTop: 2,
                }}
              >
                {current !== null
                  ? current.artist + " · " + current.album + " · " + stateLabel
                  : "Tap a track to play it."}
              </Text>
            </View>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <View style={{ marginRight: 8 }}>
              {controlButton("−10s", () => {
                void seekBy(-SEEK_STEP);
              })}
            </View>
            <View style={{ marginRight: 8 }}>{iconButton("previous", playPrevious)}</View>
            <View style={{ marginRight: 8 }}>
              <Pressable
                onPress={() => {
                  void togglePlay();
                }}
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 20,
                  backgroundColor: accentFill,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Image source={symbolPath(playIcon)} style={{ width: 20, height: 20 }} />
              </Pressable>
            </View>
            <View style={{ marginRight: 8 }}>{iconButton("next", playNext)}</View>
            {controlButton("+10s", () => {
              void seekBy(SEEK_STEP);
            })}
          </View>
          <View
            style={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "flex-end",
            }}
          >
            <View style={{ marginRight: 8 }}>
              {controlButton("Stop", () => {
                void stopPlayback();
              })}
            </View>
            <Image
              source={glyph("volume")}
              style={{ width: 20, height: 16, marginRight: 8 }}
            />
            <View style={{ marginRight: 8 }}>
              {controlButton("Volume −", () => {
                void changeVolume(-VOLUME_STEP);
              })}
            </View>
            <Text
              style={{
                ...typeStyle("title3"),
                color: colors.textPrimary,
                marginRight: 8,
              }}
            >
              {"Volume " + String(status.volume) + "%"}
            </Text>
            <View style={{ marginRight: 8 }}>
              {controlButton("Volume +", () => {
                void changeVolume(VOLUME_STEP);
              })}
            </View>
            <View style={{ marginRight: 8 }}>
              {controlButton(
                miniPlayerOpen ? "Hide mini player" : "Mini player",
                toggleMiniPlayer,
              )}
            </View>
            <Image source={glyph("airplay")} style={{ width: 20, height: 20 }} />
          </View>
        </View>
        <View
          style={{
            height: 32,
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16 + NOW_PLAYING_ART + 12,
            paddingRight: 16,
            paddingBottom: 8,
          }}
        >
          <Text style={{ ...typeStyle("callout"), color: colors.textSecondary }}>
            {formatTime(status.positionSec)}
          </Text>
          <View
            style={{
              flex: 1,
              height: 4,
              backgroundColor: colors.border,
              borderRadius: 2,
              flexDirection: "row",
              marginLeft: 8,
              marginRight: 8,
            }}
          >
            <View
              style={{ flex: progress, backgroundColor: accentFill, borderRadius: 2 }}
            />
            <View style={{ flex: remainder }} />
          </View>
          <Text style={{ ...typeStyle("callout"), color: colors.textSecondary }}>
            {durationSec > 0 ? formatTime(durationSec) : "–:––"}
          </Text>
        </View>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.appBody }}>
      <View style={{ flex: 1, flexDirection: "row" }}>
        {sidebar()}
        <View style={{ flex: 1 }}>
          {searchBar()}
          {library.error !== "" ? (
            <Text
              style={{
                ...typeStyle("body"),
                color: tokens.color.danger[mode],
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 8,
              }}
            >
              {library.error}
            </Text>
          ) : null}
          {loading ? (
            <View style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 24 }}>
              <Text
                style={{
                  ...typeStyle("title2"),
                  fontWeight: "bold",
                  color: colors.textPrimary,
                }}
              >
                Loading your music…
              </Text>
            </View>
          ) : tracks.length === 0 ? (
            <View style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 24 }}>
              <Text
                style={{
                  ...typeStyle("title2"),
                  fontWeight: "bold",
                  color: colors.textPrimary,
                }}
              >
                No music yet
              </Text>
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textSecondary,
                  marginTop: 8,
                }}
              >
                Audio files you add to this device will appear here.
              </Text>
              <View style={{ flexDirection: "row", marginTop: 20 }}>
                {controlButton(
                  "Retry",
                  () => {
                    void rescan();
                  },
                  { primary: true },
                )}
              </View>
            </View>
          ) : (
            contentForView()
          )}
        </View>
      </View>
      {error !== "" ? (
        <Text
          style={{
            ...typeStyle("body"),
            color: tokens.color.danger[mode === "light" ? "textLight" : "textDark"],
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          {error}
        </Text>
      ) : null}
      {tracks.length > 0 ? nowPlayingBar() : null}
    </View>
  );
}
