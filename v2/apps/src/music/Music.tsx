// SevynOS Music — rebuilt on React Native (Fabric), Kevon
// 2026-12-11 ("Rebuild the music app with react native").
//
// The same app the reconciler version was — sidebar library,
// album grid, grouped search, now-playing bar over audiod through
// the SevynAudio adapter — ported to the real RN runtime following
// the Messages Fabric template (self-contained dir, local copies
// pinned by the sync test, renderer:"fabric" manifest), and
// finished to the flagship bar the old app named as follow-ups:
//
//   new here   — shuffle, repeat (off / all / one), auto-advance
//                on track end, a scrubbable progress bar
//                (tap-to-seek segments — the host Pressable carries
//                no locationX, so the bar is 24 tap targets, not a
//                drag), real playlists + Favorites persisted to
//                /data/.music-state.json, play-from-here queues
//                from every view, an expanded now-playing screen,
//                and the mini-player toggle with the status.read
//                permission the old manifest lacked (the toggle
//                label could go stale without it).
//   kept       — scan /data + rescan, the daemon-down files-list
//                fallback (unknown durations, screen says so),
//                open-file from Files, Recently Added / Artists /
//                Albums grid / Songs / Up Next / grouped Search,
//                light + dark with the user accent, generated
//                artwork tiles, paused-wins transport logic,
//                1 s status poll, error boundary (index.tsx).
//   follow-ups — embedded tags (title/artist/album from ID3 etc.),
//                MiniPlayer on Fabric (it stays
//                reconciler this PR; it shares audiod + the
//                music.miniplayer status key with this app).
//
// Playback decisions (queue order, shuffle, repeat, end-of-track)
// live in ./music-lib.ts — pure, unit-tested without a daemon.
// This file is wiring + layout: every adapter call goes through
// callAudio, which never throws, so a daemon failure lands as an
// on-screen error line, never a blank window.

import * as React from "react";
import {
  Image,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import MultiSlider from "@ptomasroos/react-native-multi-slider";
import Svg, { Path, Rect } from "react-native-svg";
import { CastPicker } from "./cast-picker";
import { runCli } from "./cli";
import { symbolDarkPath, symbolPath } from "./icons";
import {
  MUSIC_DIR,
  STATE_FILE,
  addToPlaylist,
  advanceTarget,
  albumsOf,
  applyShuffle,
  clampVolume,
  createPlaylist,
  cycleRepeat,
  deletePlaylist,
  emptyMusicState,
  formatTime,
  groupTracks,
  isAudioName,
  isFavorite,
  isTrackEnded,
  nextInQueue,
  parseMusicState,
  parseRadioStations,
  prevInQueue,
  progressFraction,
  quoteArg,
  radioStationsCommand,
  radioStreamUrl,
  removeFromPlaylist,
  searchGroups,
  seekTargetForFraction,
  serializeMusicState,
  toggleFavorite,
  trackFromPath,
  tracksForPaths,
  unshuffle,
} from "./music-lib";
import type { Album, MusicState, RadioStation, RepeatMode, Track } from "./music-lib";
import { getOpenFile, subscribeOpenFile } from "./open-file";
import { AudiodError, SevynAudio } from "./sevyn-audio";
import type { AudiodStatus } from "./sevyn-audio";
import { resolveAccent, selectionTint, tokens, typeStyle, useTheme } from "./theme";
import { action, declareActions, param, ActionError } from "@sevynos/agent";

const STATUS_POLL_MS = 1000;
const SEEK_STEP = 10;
const SCRUB_SEGMENTS = 24;

const SIDEBAR_WIDTH = 208;
const SIDEBAR_COMPACT_WIDTH = 64;
const SIDEBAR_COMPACT_BREAKPOINT = 760;
const CONTROL_BAR_WRAP_BREAKPOINT = 980;
const CONTROL_BAR_COMPACT_BREAKPOINT = 640;
const SIDEBAR_ROW_HEIGHT = 32;
const NOW_PLAYING_ART = 56;
const ROW_HEIGHT = 44;
const ART_SIZE = 36;
const GRID_PAD = 20;
const GRID_GAP = 16;

type LibraryView =
  | "recent"
  | "artists"
  | "albums"
  | "songs"
  | "upnext"
  | "favorites"
  | "playlist"
  | "radio";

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
  source: "scan" | "files";
  error: string;
};

const IDLE_STATUS: PlaybackStatus = {
  playing: false,
  paused: false,
  positionSec: 0,
  durationSec: 0,
  volume: 100,
  trackPath: null,
};

const EMPTY_LIBRARY: LibraryResult = { tracks: [], source: "files", error: "" };

// Typed actions (A3): the component registers its own transport
// functions here on every render, so an agent invoke runs the
// exact code the on-screen controls run (togglePlay's halves,
// playNext/playPrevious, the grouped search). Before the first
// render (or after unmount) the bridge is null and handlers fail
// honestly instead of faking playback.
interface MusicAgentBridge {
  play(query?: string): Promise<Record<string, unknown>>;
  pause(): Promise<Record<string, unknown>>;
  next(): Promise<Record<string, unknown>>;
  previous(): Promise<Record<string, unknown>>;
  search(query: string): Record<string, unknown>;
  state(): Record<string, unknown>;
}
let musicAgentBridge: MusicAgentBridge | null = null;

function musicBridge(): MusicAgentBridge {
  if (musicAgentBridge === null) {
    throw new ActionError("not_ready", "Music is still starting up.");
  }
  return musicAgentBridge;
}

declareActions({
  description: "Music — play, pause and search your music library.",
  state: () =>
    musicAgentBridge !== null ? musicAgentBridge.state() : { playing: false, track: null },
  actions: [
    action("play", {
      description: "Play music, optionally the first match for a search",
      risk: "routine",
      params: {
        query: param.string({ maxLength: 200, describe: "Song, artist or album to play" }),
      },
      run: ({ query }) =>
        musicBridge().play(typeof query === "string" && query !== "" ? query : undefined),
    }),
    action("pause", {
      description: "Pause playback",
      risk: "routine",
      run: () => musicBridge().pause(),
    }),
    action("next_track", {
      description: "Skip to the next track",
      risk: "routine",
      run: () => musicBridge().next(),
    }),
    action("previous_track", {
      description: "Go back to the previous track",
      risk: "routine",
      run: () => musicBridge().previous(),
    }),
    action("search_music", {
      description: "Search the music library by song, artist or album",
      risk: "routine",
      params: {
        query: param.string({ required: true, maxLength: 200, describe: "What to search for" }),
      },
      run: ({ query }) => musicBridge().search(String(query)),
    }),
  ],
});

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

/** Library from the daemon scan, falling back to a files listing
 * (daemon down): those tracks list with unknown durations and the
 * screen says so. The fallback is the one `sevyn` CLI read left. */
async function loadLibrary(): Promise<LibraryResult> {
  try {
    const tracks = await SevynAudio.scan(MUSIC_DIR);
    return { tracks, source: "scan", error: "" };
  } catch {
    // Scan failed (daemon down): fall through to the files list.
  }
  const listed = runCli("sevyn files list " + quoteArg(MUSIC_DIR));
  if (listed.code === 0) {
    const tracks: Track[] = [];
    for (const line of listed.out.split("\n")) {
      if (!line.startsWith("f ")) continue;
      const name = line.slice(2);
      if (!isAudioName(name)) continue;
      tracks.push(trackFromPath(MUSIC_DIR + "/" + name));
    }
    return { tracks, source: "files", error: "" };
  }
  return { tracks: [], source: "files", error: "Could not reach the audio service." };
}

function loadMusicState(): MusicState {
  try {
    const { code, out } = runCli("sevyn files cat " + quoteArg(STATE_FILE));
    if (code !== 0) return emptyMusicState();
    return parseMusicState(out);
  } catch (e) {
    Sevyn.log("MUSIC state read failed: " + (e instanceof Error ? e.message : String(e)));
    return emptyMusicState();
  }
}

function persistMusicState(state: MusicState): void {
  try {
    runCli(
      "sevyn files write " +
        quoteArg(STATE_FILE) +
        " " +
        quoteArg(serializeMusicState(state)),
    );
  } catch (e) {
    Sevyn.log(
      "MUSIC state write failed: " + (e instanceof Error ? e.message : String(e)),
    );
  }
}

// Album art: the file's embedded cover when the audiod scan found
// one (artworkPath, cached by the daemon — Kevon, 2026-12-16),
// otherwise generated art — a vivid base with translucent blobs,
// hashed from the album so an album always gets the same tile.
function hashOf(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h;
}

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

function albumArt(key: string, size: number): React.ReactElement {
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
        overflow: "hidden",
      }}
    >
      {(layout ?? []).map((b, i) => {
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

/** A track/album tile: embedded cover when present, generated
 * tile only when the file carries no artwork. */
function coverArt(
  artworkPath: string,
  fallbackKey: string,
  size: number,
): React.ReactElement {
  if (artworkPath !== "") {
    return (
      <Image
        source={{ uri: "file://" + artworkPath }}
        resizeMode="cover"
        style={{
          width: size,
          height: size,
          borderRadius: Math.max(6, Math.round(size * 0.1)),
        }}
      />
    );
  }
  return albumArt(fallbackKey, size);
}

export function Music(): React.ReactElement {
  // Mockup-locked dark theme (Kevon 2026-12-12: app must look exactly
  // like the approved dark mockup) — NOT the OS light/dark mode. The
  // user accent still applies, resolved for dark.
  const theme = useTheme();
  const mode: "light" | "dark" = "dark";
  const colors = tokens.color.dark;
  const accent = theme.accent;
  const accentFill = resolveAccent(accent, mode).fill;
  const { width: winWidth } = useWindowDimensions();
  const glyph = (icon: string): string =>
    mode === "light" ? symbolDarkPath(icon) : symbolPath(icon);
  const accentResolved = resolveAccent(accent, mode);

  const [library, setLibrary] = React.useState<LibraryResult>(EMPTY_LIBRARY);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [status, setStatus] = React.useState<PlaybackStatus>(IDLE_STATUS);
  const [currentPath, setCurrentPath] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string>("");
  const [view, setView] = React.useState<LibraryView>("recent");
  const [playlistId, setPlaylistId] = React.useState<string>("");
  const [query, setQuery] = React.useState<string>("");
  const [musicState, setMusicState] = React.useState<MusicState>(() => loadMusicState());
  // The play queue: paths in play order + the base list it was built
  // from (unshuffle restores the base order). Empty until something
  // plays; Next/Previous then fall back to the library order.
  const [queue, setQueue] = React.useState<string[]>([]);
  const [queueBase, setQueueBase] = React.useState<string[]>([]);
  const [queueLabel, setQueueLabel] = React.useState<string>("");
  const [expanded, setExpanded] = React.useState<boolean>(false);
  const [addTarget, setAddTarget] = React.useState<Track | null>(null);
  const [namingPlaylist, setNamingPlaylist] = React.useState<boolean>(false);
  const [newPlaylistName, setNewPlaylistName] = React.useState<string>("");
  const [miniPlayerOpen, setMiniPlayerOpen] = React.useState<boolean>(false);
  const [castOpen, setCastOpen] = React.useState<boolean>(false);
  // Optimistic volume while the slider drags (null = follow the
  // daemon status). Commits are throttled during the drag and the
  // final value always commits on release.
  const [volumeDrag, setVolumeDrag] = React.useState<number | null>(null);
  const volumeCommitRef = React.useRef<{ at: number; value: number }>({
    at: 0,
    value: -1,
  });
  // Sevyn Radio stations (Kevon 2026-12-12: radios listenable
  // in Music). Directory from music.sevynos.org, stream through
  // audiod like a track; radioSlug is the station on air here.
  const [stations, setStations] = React.useState<RadioStation[]>([]);
  const [stationsLoading, setStationsLoading] = React.useState<boolean>(false);
  const [stationsError, setStationsError] = React.useState<string>("");
  const [radioSlug, setRadioSlug] = React.useState<string>("");
  const radioStation = stations.find((st) => st.slug === radioSlug) ?? null;

  const pollRef = React.useRef<boolean>(false);
  const advancingRef = React.useRef<boolean>(false);
  // The ended track we already advanced from — the poll can report
  // the same end twice before the next track's status lands, and
  // advancing twice would skip a track.
  const handledEndRef = React.useRef<string>("");

  const tracks = library.tracks;
  const current =
    tracks.find((t) => t.path === currentPath) ??
    (currentPath !== null ? trackFromPath(currentPath) : null);
  const durationSec =
    current !== null && current.durationSec > 0
      ? current.durationSec
      : status.durationSec;
  const stateLabel = status.paused
    ? "Paused"
    : status.playing
      ? "Playing"
      : currentPath !== null && durationSec > 0 && status.positionSec >= durationSec
        ? "Finished"
        : "Stopped";
  const rowSelectionTint = selectionTint(accent, mode, tokens.files.selectionAlpha[mode]);
  const sidebarSelectedTint = selectionTint(
    accent,
    mode,
    tokens.desktopIcons.selectionAlpha[mode],
  );

  // Refs for the poll's auto-advance: the interval closure must see
  // the latest queue / repeat / library, not the render it was
  // created in.
  const liveRef = React.useRef({ queue, tracks, repeat: musicState.repeat });
  liveRef.current = { queue, tracks, repeat: musicState.repeat };

  const effectiveWinWidth = winWidth > 0 ? winWidth : 1024;
  const compactSidebar = effectiveWinWidth < SIDEBAR_COMPACT_BREAKPOINT;
  const sidebarWidth = compactSidebar ? SIDEBAR_COMPACT_WIDTH : SIDEBAR_WIDTH;
  const wrapControlBar = effectiveWinWidth < CONTROL_BAR_WRAP_BREAKPOINT;
  const compactControlBar = effectiveWinWidth < CONTROL_BAR_COMPACT_BREAKPOINT;
  const contentWidth = Math.max(240, effectiveWinWidth - sidebarWidth);
  const gridCols = contentWidth < 560 ? 2 : 3;
  const tileSize = Math.floor(
    (contentWidth - GRID_PAD * 2 - GRID_GAP * (gridCols - 1)) / gridCols,
  );

  function updateMusicState(next: MusicState): void {
    setMusicState(next);
    persistMusicState(next);
  }

  // Mini player state: the shell publishes `music.miniplayer`
  // ("open" / "closed") on the status store; read it through the
  // host's own store (Sevyn.getStatus + Sevyn.onStatus, the
  // Messages pattern). status.read in the manifest is what lets
  // this arrive — the old manifest lacked it.
  React.useEffect(() => {
    const read = (): void => {
      try {
        const snap = typeof Sevyn.getStatus === "function" ? Sevyn.getStatus() : {};
        setMiniPlayerOpen(snap["music.miniplayer"] === "open");
      } catch {
        // No status store on this host: the toggle still launches /
        // closes, only the label may lag.
      }
    };
    read();
    if (typeof Sevyn.onStatus === "function") {
      Sevyn.onStatus(() => {
        read();
      });
    }
  }, []);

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

  /** One guarded adapter call. Never throws: a rejection lands as
   * an on-screen error (with the stable code) and a null status. */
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

  async function playTrack(track: Track): Promise<void> {
    const next = await callAudio(() => SevynAudio.play({ path: track.path, track }));
    if (next === null) return;
    handledEndRef.current = "";
    setRadioSlug("");
    setCurrentPath(track.path);
    setStatus(next);
    Sevyn.log("MUSIC play " + track.path);
  }

  /** Play from here: the queue becomes `list` (shuffled around the
   * chosen track when shuffle is on), so Next / auto-advance / Up
   * Next all follow the view the user tapped in. */
  async function playFromHere(list: Track[], track: Track, label: string): Promise<void> {
    const base = list.map((t) => t.path);
    setQueueBase(base);
    setQueue(musicState.shuffle ? applyShuffle(base, track.path, Math.random) : base);
    setQueueLabel(label);
    await playTrack(track);
  }

  async function playPath(path: string, label: string): Promise<void> {
    const inLibrary = tracks.find((t) => t.path === path);
    await playTrack(inLibrary ?? trackFromPath(path));
    Sevyn.log("MUSIC queue " + label + " " + path);
  }

  function loadStations(): void {
    setStationsLoading(true);
    try {
      const { out } = runCli(radioStationsCommand());
      const parsed = parseRadioStations(out);
      setStations(parsed.stations);
      setStationsError(parsed.error);
      Sevyn.log("MUSIC radio stations " + String(parsed.stations.length));
    } catch (e) {
      setStationsError(e instanceof Error ? e.message : "Radio directory failed");
    }
    setStationsLoading(false);
  }

  async function toggleStation(station: RadioStation): Promise<void> {
    if (radioSlug === station.slug && status.playing) {
      const next = await callAudio(() => SevynAudio.stop());
      if (next !== null) {
        setStatus(next);
        setRadioSlug("");
      }
      return;
    }
    const next = await callAudio(() => SevynAudio.play(radioStreamUrl(station.slug)));
    if (next === null) return;
    handledEndRef.current = "";
    setCurrentPath(null);
    setRadioSlug(station.slug);
    setStatus(next);
    Sevyn.log("MUSIC radio play " + station.slug);
  }

  // Library + playback state + open-file on mount.
  React.useEffect(() => {
    let cancelled = false;
    void loadLibrary().then((next) => {
      if (!cancelled) {
        setLibrary(next);
        setLoading(false);
        Sevyn.log("MUSIC library " + String(next.tracks.length) + " " + next.source);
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
    const initial = getOpenFile();
    if (initial !== null && isAudioName(initial)) {
      void playTrack(trackFromPath(initial));
    }
    subscribeOpenFile((p) => {
      if (isAudioName(p)) void playTrack(trackFromPath(p));
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleTrackEnd(endedPath: string): Promise<void> {
    if (advancingRef.current) return;
    if (handledEndRef.current === endedPath) return;
    handledEndRef.current = endedPath;
    const live = liveRef.current;
    const effectiveQueue =
      live.queue.length > 0 ? live.queue : live.tracks.map((t) => t.path);
    const target = advanceTarget(effectiveQueue, endedPath, live.repeat);
    Sevyn.log(
      "MUSIC ended " + endedPath + " repeat=" + live.repeat + " next=" + String(target),
    );
    if (target === null) return; // repeat off at the end: Finished.
    advancingRef.current = true;
    try {
      const track = live.tracks.find((t) => t.path === target) ?? trackFromPath(target);
      await playTrack(track);
    } finally {
      advancingRef.current = false;
    }
  }

  async function pollStatus(): Promise<void> {
    if (pollRef.current) return;
    pollRef.current = true;
    try {
      const next = await callAudio(() => SevynAudio.status());
      if (next !== null) {
        setStatus(next);
        if (
          next.trackPath !== null &&
          next.trackPath !== currentPath &&
          !/^https?:\/\//i.test(next.trackPath)
        ) {
          // The daemon is playing something this window did not
          // start (mini player, earlier session): adopt it. A stream
          // URL is radio, not a library path — never adopt it.
          setCurrentPath(next.trackPath);
        }
        const endedPath = next.trackPath ?? currentPath;
        const dur = durationSec > 0 ? durationSec : next.durationSec;
        if (endedPath !== null && isTrackEnded({ ...next, durationSec: dur })) {
          void handleTrackEnd(endedPath);
        }
      }
    } finally {
      pollRef.current = false;
    }
  }

  // Position poll while a track is loaded (playing or paused), plus
  // the end-of-track watch: the poll that sees playing:false at the
  // duration is the auto-advance trigger. Self-rescheduling
  // setTimeout — the runtime has no setInterval guarantee.
  React.useEffect(() => {
    if (
      (currentPath === null && radioSlug === "") ||
      (!status.playing && !status.paused)
    )
      return undefined;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPath, radioSlug, status.playing, status.paused]);

  async function resumePlayback(): Promise<void> {
    const next = await callAudio(() => SevynAudio.resume());
    if (next !== null) setStatus(next);
  }

  async function pausePlayback(): Promise<void> {
    const next = await callAudio(() => SevynAudio.pause());
    if (next !== null) setStatus(next);
  }

  async function togglePlay(): Promise<void> {
    if (status.paused) {
      await resumePlayback();
      return;
    }
    if (status.playing) {
      await pausePlayback();
      return;
    }
    const track = current ?? tracks[0];
    if (track !== undefined && track !== null) {
      if (queue.length === 0) {
        await playFromHere(tracks, track, "Library");
      } else {
        await playTrack(track);
      }
    }
  }

  function effectiveQueue(): string[] {
    return queue.length > 0 ? queue : tracks.map((t) => t.path);
  }

  async function playNext(): Promise<void> {
    const target = nextInQueue(effectiveQueue(), currentPath, true);
    if (target !== null) await playPath(target, "next");
  }

  async function playPrevious(): Promise<void> {
    // Past the first seconds, Previous restarts the track (the
    // flagship-player convention); at the start it steps back.
    if (status.positionSec > 3 && current !== null) {
      const next = await callAudio(() => SevynAudio.seek(0));
      if (next !== null) setStatus(next);
      return;
    }
    const target = prevInQueue(effectiveQueue(), currentPath);
    if (target !== null) await playPath(target, "previous");
  }

  // Typed-actions bridge (A3): registered fresh each render so
  // the handlers close over current state, exactly like the
  // on-screen controls do.
  musicAgentBridge = {
    state: () => ({
      playing: status.playing,
      paused: status.paused,
      track:
        current !== null
          ? { title: current.title, artist: current.artist, path: current.path }
          : null,
      positionSec: Math.floor(status.positionSec),
      durationSec: Math.floor(durationSec),
    }),
    play: async (query?: string) => {
      if (query !== undefined) {
        const found = searchGroups(tracks, query).tracks;
        if (found.length === 0) {
          throw new ActionError("not_found", "No music matches \"" + query + "\".");
        }
        await playFromHere(found, found[0], "Search");
        return { playing: found[0].title, artist: found[0].artist };
      }
      if (status.playing) {
        return { playing: current?.title ?? null, alreadyPlaying: true };
      }
      await togglePlay();
      return { playing: current?.title ?? tracks[0]?.title ?? null };
    },
    pause: async () => {
      if (!status.playing) return { paused: false, alreadyPaused: true };
      await pausePlayback();
      return { paused: true, track: current?.title ?? null };
    },
    next: async () => {
      await playNext();
      return { skipped: "next" };
    },
    previous: async () => {
      await playPrevious();
      return { skipped: "previous" };
    },
    search: (query: string) => {
      // Same grouped search the search field drives; setting the
      // query shows the results on screen too.
      setQuery(query);
      const groups = searchGroups(tracks, query);
      return {
        tracks: groups.tracks.slice(0, 20).map((t) => ({
          title: t.title,
          artist: t.artist,
          album: t.album,
        })),
        albums: groups.albums.slice(0, 10).map((a) => a.title),
        artists: groups.artists.slice(0, 10).map((g) => g.key),
      };
    },
  };

  async function stopPlayback(): Promise<void> {
    const next = await callAudio(() => SevynAudio.stop());
    if (next !== null) {
      setStatus(next);
      setRadioSlug("");
    }
  }

  async function seekTo(seconds: number): Promise<void> {
    if (durationSec <= 0) {
      setError("Seek needs a track with a known length.");
      return;
    }
    const target = Math.min(Math.max(0, Math.floor(seconds)), durationSec);
    const next = await callAudio(() => SevynAudio.seek(target));
    if (next !== null) setStatus(next);
  }

  async function seekBy(deltaSec: number): Promise<void> {
    await seekTo(status.positionSec + deltaSec);
  }

  async function setVolumeTo(volume: number): Promise<void> {
    const next = await callAudio(() => SevynAudio.setVolume(clampVolume(volume)));
    if (next !== null) setStatus(next);
  }

  const displayVolume =
    volumeDrag !== null ? clampVolume(volumeDrag) : clampVolume(status.volume);

  function onVolumeDrag(values: number[]): void {
    if (values.length === 0) return;
    const value = clampVolume(Math.round(values[0]));
    setVolumeDrag(value);
    const now = Date.now();
    const last = volumeCommitRef.current;
    if (now - last.at >= 150 && value !== last.value) {
      volumeCommitRef.current = { at: now, value };
      void setVolumeTo(value);
    }
  }

  function onVolumeDragFinish(values: number[]): void {
    if (values.length === 0) {
      setVolumeDrag(null);
      return;
    }
    const value = clampVolume(Math.round(values[0]));
    setVolumeDrag(value);
    volumeCommitRef.current = { at: Date.now(), value };
    void setVolumeTo(value).then(() => {
      setVolumeDrag((cur) => (cur === value ? null : cur));
    });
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

  function toggleShuffle(): void {
    const nextShuffle = !musicState.shuffle;
    updateMusicState({ ...musicState, shuffle: nextShuffle });
    const base = queueBase.length > 0 ? queueBase : tracks.map((t) => t.path);
    const currentQueue = queue.length > 0 ? queue : base;
    setQueue(
      nextShuffle
        ? applyShuffle(currentQueue, currentPath, Math.random)
        : unshuffle(currentQueue, base),
    );
    if (queue.length === 0) {
      setQueueBase(base);
      setQueueLabel("Library");
    }
    Sevyn.log("MUSIC shuffle " + (nextShuffle ? "on" : "off"));
  }

  function cycleRepeatMode(): void {
    const next = cycleRepeat(musicState.repeat);
    updateMusicState({ ...musicState, repeat: next });
    Sevyn.log("MUSIC repeat " + next);
  }

  // --- Controls ---------------------------------------------------------

  function controlButton(
    label: string,
    onPress: () => void,
    opts?: { primary?: boolean; active?: boolean },
  ): React.ReactElement {
    const primary = opts?.primary === true;
    const active = opts?.active === true;
    return (
      <Pressable
        onPress={onPress}
        style={{
          backgroundColor: primary
            ? accentFill
            : active
              ? sidebarSelectedTint
              : colors.hover,
          borderRadius: 8,
          height: 28,
          paddingLeft: 12,
          paddingRight: 12,
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "row",
          flexShrink: 0,
          minWidth: Math.max(44, label.length * 8 + 24),
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            color: primary
              ? accentResolved.onFill
              : active
                ? accentResolved.text
                : colors.textPrimary,
            ...typeStyle("title3"),
            fontWeight: "600",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function iconButton(
    icon: string,
    onPress: () => void,
    size?: number,
  ): React.ReactElement {
    const box = size ?? 36;
    return (
      <Pressable
        onPress={onPress}
        style={{
          width: box,
          height: box,
          borderRadius: box / 2,
          justifyContent: "center",
          alignItems: "center",
          flexShrink: 0,
        }}
      >
        <Image
          source={{ uri: "file://" + glyph(icon) }}
          style={{ width: 20, height: 20 }}
        />
      </Pressable>
    );
  }

  // Inline SVG action icons (Kevon 2026-12-22: Stop / Cast /
  // MiniPlayer as icons, not text). Inline so they ship in the
  // Store bundle — staged glyph PNGs only land with a nightly,
  // and no stop/mini glyph is staged. Theme/accent aware.
  function actionIcon(
    kind: "stop" | "cast" | "mini",
    color: string,
  ): React.ReactElement {
    if (kind === "stop") {
      return (
        <Svg width={22} height={22} viewBox="0 0 24 24">
          <Rect x={6} y={6} width={12} height={12} rx={2} fill={color} />
        </Svg>
      );
    }
    if (kind === "cast") {
      return (
        <Svg width={22} height={22} viewBox="0 0 24 24">
          <Rect
            x={3}
            y={4.5}
            width={18}
            height={12}
            rx={2}
            fill="none"
            stroke={color}
            strokeWidth={1.8}
          />
          <Path d="M12 13.5 L16 19.5 H8 Z" fill={color} />
        </Svg>
      );
    }
    return (
      <Svg width={22} height={22} viewBox="0 0 24 24">
        <Rect
          x={3}
          y={5}
          width={18}
          height={14}
          rx={2}
          fill="none"
          stroke={color}
          strokeWidth={1.8}
        />
        <Rect x={12.5} y={12} width={6} height={4.5} rx={1} fill={color} />
      </Svg>
    );
  }

  function actionIconButton(
    kind: "stop" | "cast" | "mini",
    label: string,
    onPress: () => void,
    opts?: { active?: boolean },
  ): React.ReactElement {
    const active = opts?.active === true;
    return (
      <Pressable
        accessibilityLabel={label}
        onPress={onPress}
        style={{
          width: 36,
          height: 36,
          borderRadius: 10,
          backgroundColor: active ? sidebarSelectedTint : colors.hover,
          justifyContent: "center",
          alignItems: "center",
          flexShrink: 0,
        }}
      >
        {actionIcon(kind, active ? accentResolved.text : colors.textPrimary)}
      </Pressable>
    );
  }

  function playPauseButton(size: number): React.ReactElement {
    const playIcon = status.paused || !status.playing ? "play" : "pause";
    return (
      <Pressable
        onPress={() => {
          void togglePlay();
        }}
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: accentFill,
          justifyContent: "center",
          alignItems: "center",
          flexShrink: 0,
        }}
      >
        <Image
          source={{ uri: "file://" + symbolPath(playIcon) }}
          style={{ width: Math.round(size / 2), height: Math.round(size / 2) }}
        />
      </Pressable>
    );
  }

  function shuffleButton(): React.ReactElement {
    return controlButton(musicState.shuffle ? "Shuffle On" : "Shuffle", toggleShuffle, {
      active: musicState.shuffle,
    });
  }

  function repeatButton(): React.ReactElement {
    const label =
      musicState.repeat === "one"
        ? "Repeat One"
        : musicState.repeat === "all"
          ? "Repeat All"
          : "Repeat";
    return controlButton(label, cycleRepeatMode, {
      active: musicState.repeat !== "off",
    });
  }

  /** The scrubbable progress bar: 24 tap segments over the track
   * (tap-to-seek — no drag location reaches a Fabric Pressable).
   * The fill + knob show the live position; elapsed / total flank
   * it. */
  function scrubBar(): React.ReactElement {
    const fraction = progressFraction(status.positionSec, durationSec);
    const filled = Math.round(fraction * SCRUB_SEGMENTS);
    return (
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Text style={{ ...typeStyle("callout"), color: colors.textSecondary, width: 40 }}>
          {formatTime(status.positionSec)}
        </Text>
        <View
          style={{
            flex: 1,
            height: 20,
            flexDirection: "row",
            alignItems: "center",
            marginLeft: 4,
            marginRight: 4,
          }}
        >
          {Array.from({ length: SCRUB_SEGMENTS }, (_, i) => (
            <Pressable
              key={i}
              onPress={() => {
                const target = seekTargetForFraction(
                  (i + 0.5) / SCRUB_SEGMENTS,
                  durationSec,
                );
                if (target === null) {
                  setError("Seek needs a track with a known length.");
                } else {
                  void seekTo(target);
                }
              }}
              style={{
                flex: 1,
                height: 20,
                justifyContent: "center",
              }}
            >
              <View
                style={{
                  height: i === filled - 1 ? 8 : 5,
                  borderRadius: 3,
                  backgroundColor: i < filled ? accentFill : colors.border,
                }}
              />
            </Pressable>
          ))}
        </View>
        <Text
          style={{
            ...typeStyle("callout"),
            color: colors.textSecondary,
            width: 40,
            textAlign: "right",
          }}
        >
          {durationSec > 0 ? formatTime(durationSec) : "–:––"}
        </Text>
      </View>
    );
  }

  /** Volume slider (Kevon 2026-12-22: a slider, not -/+ buttons):
   * @ptomasroos/react-native-multi-slider — the package he named,
   * SevynOS-side implementation, drag + tap-to-jump, responder
   * claim so drags win. Speaker glyph + slider; the value is
   * optimistic while dragging (displayVolume), commits throttled,
   * final value commits on release. */
  function volumeSlider(sliderWidth: number): React.ReactElement {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexShrink: 0,
          minWidth: sliderWidth + 28,
        }}
      >
        <Image
          source={{ uri: "file://" + glyph("volume") }}
          style={{ width: 20, height: 16, marginRight: 8 }}
        />
        <MultiSlider
          accessibilityLabel={"Volume " + String(displayVolume) + "%"}
          values={[displayVolume]}
          min={0}
          max={100}
          step={1}
          sliderLength={sliderWidth}
          onValuesChange={onVolumeDrag}
          onValuesChangeFinish={onVolumeDragFinish}
          containerStyle={{ height: 28 }}
          trackStyle={{ height: 5, borderRadius: 3 }}
          selectedStyle={{ backgroundColor: accentFill }}
          unselectedStyle={{ backgroundColor: colors.border }}
          markerStyle={{
            width: 18,
            height: 18,
            borderRadius: 9,
            backgroundColor: colors.textPrimary,
            borderWidth: 2,
            borderColor: accentFill,
          }}
          pressedMarkerStyle={{ transform: [{ scale: 1.25 }] }}
        />
      </View>
    );
  }

  // --- Sidebar ------------------------------------------------------------

  function sidebarItem(
    label: string,
    icon: string,
    selected: boolean,
    onPress: () => void,
    badge?: string,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          height: SIDEBAR_ROW_HEIGHT,
          borderRadius: 16,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: compactSidebar ? 0 : 12,
          paddingRight: compactSidebar ? 0 : 12,
          justifyContent: compactSidebar ? "center" : "flex-start",
          marginTop: 4,
          backgroundColor: selected ? sidebarSelectedTint : colors.hover,
        }}
      >
        <Image
          source={{ uri: "file://" + glyph(icon) }}
          style={{
            width: 20,
            height: 20,
            marginRight: compactSidebar ? 0 : 8,
            flexShrink: 0,
          }}
        />
        {compactSidebar ? null : (
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              minWidth: 0,
              ...typeStyle("title3"),
              fontWeight: selected ? "600" : "normal",
              color: selected ? accentResolved.text : colors.textPrimary,
            }}
          >
            {label}
          </Text>
        )}
        {!compactSidebar && badge !== undefined && badge !== "" ? (
          <Text style={{ ...typeStyle("callout"), color: colors.textSecondary }}>
            {badge}
          </Text>
        ) : null}
      </Pressable>
    );
  }

  function sidebar(): React.ReactElement {
    const favCount = tracksForPaths(musicState.favorites, tracks).length;
    return (
      <View
        style={{
          width: sidebarWidth,
          flexShrink: 0,
          minHeight: 0,
          backgroundColor: colors.hover,
          paddingLeft: compactSidebar ? 8 : 12,
          paddingRight: compactSidebar ? 8 : 8,
          paddingTop: 16,
          paddingBottom: 12,
        }}
      >
        <Text
          style={{
            ...typeStyle("title2"),
            fontWeight: "bold",
            color: colors.textPrimary,
            paddingLeft: compactSidebar ? 0 : 12,
            marginBottom: 12,
            textAlign: compactSidebar ? "center" : "left",
          }}
        >
          {compactSidebar ? "♪" : "Music"}
        </Text>
        <ScrollView
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{ paddingBottom: 12 }}
        >
          {compactSidebar ? null : (
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textSecondary,
                paddingLeft: 12,
              }}
            >
              Library
            </Text>
          )}
          {sidebarItem("Recently Added", "clock", view === "recent", () =>
            setView("recent"),
          )}
          {sidebarItem("Artists", "mic", view === "artists", () => setView("artists"))}
          {sidebarItem("Albums", "disc", view === "albums", () => setView("albums"))}
          {sidebarItem(
            "Songs",
            "note",
            view === "songs",
            () => setView("songs"),
            String(tracks.length),
          )}
          {sidebarItem("Up Next", "play", view === "upnext", () => setView("upnext"))}
          <View
            style={{
              height: 1,
              backgroundColor: colors.border,
              marginLeft: 12,
              marginRight: 8,
              marginTop: 14,
              marginBottom: 12,
            }}
          />
          {compactSidebar ? null : (
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textSecondary,
                paddingLeft: 12,
              }}
            >
              Radio
            </Text>
          )}
          {sidebarItem(
            "Stations",
            "play",
            view === "radio",
            () => {
              setView("radio");
              loadStations();
            },
            stations.length > 0 ? String(stations.length) : "",
          )}
          <View
            style={{
              height: 1,
              backgroundColor: colors.border,
              marginLeft: 12,
              marginRight: 8,
              marginTop: 14,
              marginBottom: 12,
            }}
          />
          {compactSidebar ? null : (
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textSecondary,
                paddingLeft: 12,
              }}
            >
              Playlists
            </Text>
          )}
          {sidebarItem(
            "Favorites",
            "heart",
            view === "favorites",
            () => setView("favorites"),
            favCount > 0 ? String(favCount) : "",
          )}
          {musicState.playlists.map((p) =>
            sidebarItem(
              p.name,
              "note",
              view === "playlist" && playlistId === p.id,
              () => {
                setPlaylistId(p.id);
                setView("playlist");
              },
              p.tracks.length > 0 ? String(p.tracks.length) : "",
            ),
          )}
          {namingPlaylist && !compactSidebar ? (
            <View style={{ marginTop: 12, paddingLeft: 4, paddingRight: 4 }}>
              <TextInput
                value={newPlaylistName}
                onChangeText={setNewPlaylistName}
                placeholder="Playlist name"
                autoCapitalize="words"
                returnKeyType="done"
                onSubmitEditing={() => {
                  updateMusicState(createPlaylist(musicState, newPlaylistName));
                  setNewPlaylistName("");
                  setNamingPlaylist(false);
                }}
                style={{
                  height: 32,
                  borderRadius: 8,
                  backgroundColor: colors.sunken,
                  paddingLeft: 10,
                  paddingRight: 10,
                  ...typeStyle("body"),
                  color: colors.textPrimary,
                }}
              />
              <View style={{ flexDirection: "row", marginTop: 8 }}>
                <View style={{ marginRight: 8 }}>
                  {controlButton(
                    "Create",
                    () => {
                      updateMusicState(createPlaylist(musicState, newPlaylistName));
                      setNewPlaylistName("");
                      setNamingPlaylist(false);
                    },
                    { primary: true },
                  )}
                </View>
                {controlButton("Cancel", () => {
                  setNewPlaylistName("");
                  setNamingPlaylist(false);
                })}
              </View>
            </View>
          ) : (
            <View
              style={{
                marginTop: 12,
                paddingLeft: compactSidebar ? 0 : 4,
                alignItems: compactSidebar ? "center" : "flex-start",
              }}
            >
              {controlButton(compactSidebar ? "+" : "New Playlist", () => {
                if (compactSidebar) {
                  updateMusicState(
                    createPlaylist(
                      musicState,
                      "Playlist " + String(musicState.playlists.length + 1),
                    ),
                  );
                } else {
                  setNamingPlaylist(true);
                }
              })}
            </View>
          )}
        </ScrollView>
        <View
          style={{
            paddingLeft: compactSidebar ? 0 : 4,
            paddingTop: 8,
            alignItems: compactSidebar ? "center" : "flex-start",
            flexShrink: 0,
          }}
        >
          {controlButton(compactSidebar ? "↻" : "Rescan Library", () => {
            void rescan();
          })}
        </View>
      </View>
    );
  }

  // --- Track rows -----------------------------------------------------------

  function trackRow(
    track: Track,
    list: Track[],
    label: string,
    opts?: { playlistId?: string },
  ): React.ReactElement {
    const isCurrent = track.path === currentPath;
    const favorite = isFavorite(musicState, track.path);
    return (
      <View
        key={track.path}
        style={{
          height: ROW_HEIGHT,
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: isCurrent ? rowSelectionTint : colors.appBody,
          borderRadius: 8,
          paddingLeft: 8,
          paddingRight: 8,
          marginLeft: 8,
          marginRight: 8,
        }}
      >
        <Pressable
          onPress={() => {
            void playFromHere(list, track, label);
          }}
          style={{ flex: 1, flexDirection: "row", alignItems: "center" }}
        >
          {coverArt(track.artworkPath, track.album + "\n" + track.artist, ART_SIZE)}
          <View style={{ flex: 1, marginLeft: 10, justifyContent: "center" }}>
            <Text
              numberOfLines={1}
              style={{
                ...typeStyle("title3"),
                fontWeight: isCurrent ? "600" : "normal",
                color: colors.textPrimary,
              }}
            >
              {track.title}
            </Text>
            <Text
              numberOfLines={1}
              style={{
                ...typeStyle("callout"),
                color: colors.textSecondary,
                marginTop: 1,
              }}
            >
              {isCurrent
                ? stateLabel + " · " + track.artist
                : track.artist + " · " + track.album}
            </Text>
          </View>
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textSecondary,
              width: 48,
              textAlign: "right",
              marginRight: 8,
            }}
          >
            {track.durationSec > 0 ? formatTime(track.durationSec) : "–:––"}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => {
            updateMusicState(toggleFavorite(musicState, track.path));
          }}
          style={{
            width: 32,
            height: 32,
            borderRadius: 16,
            justifyContent: "center",
            alignItems: "center",
            backgroundColor: favorite ? sidebarSelectedTint : colors.hover,
          }}
        >
          <Image
            source={{ uri: "file://" + glyph("heart") }}
            style={{ width: 16, height: 16 }}
          />
        </Pressable>
        {opts?.playlistId !== undefined ? (
          <View style={{ marginLeft: 6 }}>
            {controlButton("Remove", () => {
              updateMusicState(
                removeFromPlaylist(musicState, opts.playlistId as string, track.path),
              );
            })}
          </View>
        ) : (
          <Pressable
            onPress={() => setAddTarget(track)}
            style={{
              width: 32,
              height: 32,
              borderRadius: 16,
              justifyContent: "center",
              alignItems: "center",
              backgroundColor: colors.hover,
              marginLeft: 6,
            }}
          >
            <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>+</Text>
          </Pressable>
        )}
      </View>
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
              marginLeft: ART_SIZE + 10,
            }}
          >
            Title
          </Text>
          <Text
            style={{
              ...typeStyle("callout"),
              color: colors.textSecondary,
              width: 48,
              textAlign: "right",
              marginRight: 76,
            }}
          >
            Time
          </Text>
        </View>
        <View style={{ height: 1, backgroundColor: colors.border }} />
      </View>
    );
  }

  function viewHeader(
    title: string,
    subtitle: string,
    list: Track[],
    label: string,
  ): React.ReactElement {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: GRID_PAD,
          paddingRight: GRID_PAD,
          paddingTop: 4,
          paddingBottom: 10,
        }}
      >
        <View style={{ flex: 1 }}>
          <Text
            numberOfLines={1}
            style={{
              ...typeStyle("title1"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            {title}
          </Text>
          <Text
            numberOfLines={1}
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 2 }}
          >
            {subtitle}
          </Text>
        </View>
        {list.length > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <View style={{ marginRight: 8 }}>{shuffleButton()}</View>
            <View style={{ marginRight: 8 }}>{repeatButton()}</View>
            {controlButton(
              "Play",
              () => {
                const first = list[0];
                if (first !== undefined) void playFromHere(list, first, label);
              },
              { primary: true },
            )}
          </View>
        ) : null}
      </View>
    );
  }

  function emptyState(title: string, body: string): React.ReactElement {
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

  function trackListView(
    title: string,
    subtitle: string,
    list: Track[],
    label: string,
    opts?: { playlistId?: string; emptyTitle?: string; emptyBody?: string },
  ): React.ReactElement {
    if (list.length === 0) {
      return (
        <View style={{ flex: 1 }}>
          {viewHeader(title, subtitle, list, label)}
          {emptyState(
            opts?.emptyTitle ?? "Nothing here yet",
            opts?.emptyBody ?? "Tracks you add will appear here.",
          )}
        </View>
      );
    }
    return (
      <View style={{ flex: 1 }}>
        {viewHeader(title, subtitle, list, label)}
        {columnHeaders()}
        <ScrollView style={{ flex: 1, paddingTop: 4, paddingBottom: 8 }}>
          {list.map((track) => trackRow(track, list, label, opts))}
        </ScrollView>
      </View>
    );
  }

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
                  if (first !== undefined) {
                    void playFromHere(album.rows, first, album.title);
                  }
                }}
                style={{
                  width: tileSize,
                  marginRight: ci < row.length - 1 ? GRID_GAP : 0,
                }}
              >
                {coverArt(album.artworkPath, album.key, tileSize)}
                <Text
                  numberOfLines={1}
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
                  numberOfLines={1}
                  style={{
                    ...typeStyle("body"),
                    color: colors.textSecondary,
                    textAlign: "center",
                    marginTop: 2,
                  }}
                >
                  {album.artist +
                    " · " +
                    String(album.rows.length) +
                    (album.rows.length === 1 ? " track" : " tracks")}
                </Text>
              </Pressable>
            ))}
          </View>
        ))}
      </View>
    );
  }

  function albumGridView(
    title: string,
    subtitle: string,
    albums: Album[],
    list: Track[],
    label: string,
  ): React.ReactElement {
    return (
      <View style={{ flex: 1 }}>
        {viewHeader(title, subtitle, list, label)}
        <ScrollView style={{ flex: 1 }}>
          <View
            style={{
              paddingLeft: GRID_PAD,
              paddingRight: GRID_PAD,
              paddingTop: 4,
              paddingBottom: 20,
            }}
          >
            {albumTiles(albums)}
          </View>
        </ScrollView>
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
          source={{ uri: "file://" + glyph("search") }}
          style={{ width: 16, height: 16, marginRight: 8 }}
        />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search albums, artists, or songs"
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          style={{ flex: 1, height: 36, ...typeStyle("body"), color: colors.textPrimary }}
        />
        {query !== "" ? (
          <Pressable
            onPress={() => setQuery("")}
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
            <Text style={{ ...typeStyle("callout"), color: accentResolved.text }}>
              Clear
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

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

  function searchResults(): React.ReactElement {
    const groups = searchGroups(tracks, query);
    const total = groups.tracks.length + groups.albums.length + groups.artists.length;
    if (total === 0) {
      return emptyState("No results", 'No results for "' + query.trim() + '".');
    }
    return (
      <ScrollView style={{ flex: 1, paddingTop: 4, paddingBottom: 20 }}>
        <View style={{ paddingLeft: GRID_PAD, paddingRight: GRID_PAD }}>
          <Text
            style={{
              ...typeStyle("title1"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            {'Results for "' + query.trim() + '"'}
          </Text>
        </View>
        {groups.tracks.length > 0 ? (
          <View>
            {sectionHeader("Songs", groups.tracks.length)}
            {groups.tracks.map((track) => trackRow(track, groups.tracks, "Search"))}
          </View>
        ) : null}
        {groups.albums.length > 0 ? (
          <View>
            {sectionHeader("Albums", groups.albums.length)}
            <View
              style={{ paddingLeft: GRID_PAD, paddingRight: GRID_PAD, paddingTop: 8 }}
            >
              {albumTiles(groups.albums)}
            </View>
          </View>
        ) : null}
        {groups.artists.length > 0 ? (
          <View>
            {sectionHeader("Artists", groups.artists.length)}
            {groups.artists.map((group) => (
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
                  borderRadius: 8,
                  backgroundColor: colors.appBody,
                }}
              >
                <Image
                  source={{ uri: "file://" + glyph("mic") }}
                  style={{ width: 20, height: 20, marginRight: 8 }}
                />
                <Text
                  style={{ flex: 1, ...typeStyle("title3"), color: colors.textPrimary }}
                >
                  {group.key}
                </Text>
                <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
                  {String(group.rows.length) +
                    (group.rows.length === 1 ? " track" : " tracks")}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </ScrollView>
    );
  }

  function upNextList(): Track[] {
    const paths = effectiveQueue();
    const byPath = new Map(tracks.map((t) => [t.path, t]));
    const resolved = paths
      .map((p) => byPath.get(p) ?? trackFromPath(p))
      .filter((t) => t.path !== "");
    const idx = resolved.findIndex((t) => t.path === currentPath);
    if (idx < 0) return resolved;
    return [...resolved.slice(idx), ...resolved.slice(0, idx)];
  }

  function contentForView(): React.ReactElement {
    if (query.trim() !== "") return searchResults();
    const countLabel =
      String(tracks.length) + (tracks.length === 1 ? " track" : " tracks");
    const sourceNote =
      library.source === "files"
        ? " · durations unknown — audio service unreachable"
        : "";
    switch (view) {
      case "recent":
        return albumGridView(
          "Recently Added",
          countLabel + sourceNote,
          albumsOf(tracks).reverse(),
          tracks,
          "Recently Added",
        );
      case "albums":
        return albumGridView(
          "Albums",
          countLabel + sourceNote,
          albumsOf(tracks).sort((a, b) =>
            a.title < b.title ? -1 : a.title > b.title ? 1 : 0,
          ),
          tracks,
          "Albums",
        );
      case "artists": {
        const groups = groupTracks(tracks, "artist");
        return (
          <View style={{ flex: 1 }}>
            {viewHeader(
              "Artists",
              String(groups.length) +
                (groups.length === 1 ? " artist" : " artists") +
                " · " +
                countLabel,
              tracks,
              "Artists",
            )}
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
                      paddingTop: 10,
                      paddingBottom: 4,
                    }}
                  >
                    {group.key}
                  </Text>
                  {group.rows.map((track) => trackRow(track, group.rows, group.key))}
                </View>
              ))}
            </ScrollView>
          </View>
        );
      }
      case "songs":
        return trackListView("Songs", countLabel + sourceNote, tracks, "Songs");
      case "upnext": {
        const upNext = upNextList();
        const subtitle =
          String(upNext.length) +
          (upNext.length === 1 ? " track" : " tracks") +
          " in the queue" +
          (queueLabel !== "" ? " · " + queueLabel : "") +
          (musicState.shuffle ? " · shuffled" : "") +
          (currentPath === null ? " · nothing playing yet — tap a track to start" : "");
        return trackListView("Up Next", subtitle, upNext, queueLabel || "Up Next", {
          emptyTitle: "Queue is empty",
          emptyBody: "Play a track and the queue will appear here.",
        });
      }
      case "favorites": {
        const favs = tracksForPaths(musicState.favorites, tracks);
        return trackListView(
          "Favorites",
          String(favs.length) + (favs.length === 1 ? " track" : " tracks"),
          favs,
          "Favorites",
          {
            emptyTitle: "No favorites yet",
            emptyBody: "Tap the heart on any track and it will live here.",
          },
        );
      }
      case "radio": {
        return (
          <View style={{ flex: 1 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: GRID_PAD,
                paddingRight: GRID_PAD,
                paddingTop: 18,
                paddingBottom: 6,
              }}
            >
              <View style={{ flex: 1 }}>
                <Text
                  style={{
                    ...typeStyle("title1"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                  }}
                >
                  Radio
                </Text>
                <Text
                  style={{
                    ...typeStyle("callout"),
                    color: colors.textSecondary,
                    marginTop: 2,
                  }}
                >
                  Sevyn Radio stations · music.sevynos.org
                </Text>
              </View>
              {controlButton(stationsLoading ? "Loading…" : "Refresh", loadStations)}
            </View>
            {stationsError !== "" ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: "#f87171",
                  paddingLeft: GRID_PAD,
                  paddingRight: GRID_PAD,
                  paddingTop: 8,
                }}
              >
                {stationsError}
              </Text>
            ) : null}
            {stations.length === 0 && !stationsLoading && stationsError === "" ? (
              emptyState(
                "No stations yet",
                "Stations created in Sevyn Radio will appear here to listen.",
              )
            ) : (
              <ScrollView style={{ flex: 1, paddingTop: 8, paddingBottom: 12 }}>
                {stations.map((station) => {
                  const onAir = radioSlug === station.slug && status.playing;
                  return (
                    <View
                      key={station.slug}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        backgroundColor: onAir ? rowSelectionTint : colors.surface,
                        borderRadius: 14,
                        padding: 14,
                        marginLeft: GRID_PAD,
                        marginRight: GRID_PAD,
                        marginBottom: 10,
                      }}
                    >
                      {albumArt("radio:" + station.slug, 52)}
                      <View style={{ flex: 1, marginLeft: 14 }}>
                        <View style={{ flexDirection: "row", alignItems: "center" }}>
                          <Text
                            numberOfLines={1}
                            style={{
                              ...typeStyle("title3"),
                              fontWeight: "bold",
                              color: colors.textPrimary,
                            }}
                          >
                            {station.name}
                          </Text>
                          <Text
                            style={{
                              ...typeStyle("caption1"),
                              fontWeight: "bold",
                              color: station.live ? "#f87171" : "#a78bfa",
                              marginLeft: 8,
                            }}
                          >
                            {station.live ? "● ON AIR · LIVE" : "● ON AIR · AUTODJ"}
                          </Text>
                        </View>
                        <Text
                          numberOfLines={1}
                          style={{
                            ...typeStyle("callout"),
                            color: colors.textSecondary,
                            marginTop: 3,
                          }}
                        >
                          {(station.genre !== "" ? station.genre + " · " : "") +
                            String(station.listeners) +
                            (station.listeners === 1 ? " listener" : " listeners") +
                            " · " +
                            String(station.trackCount) +
                            " tracks"}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={{
                            ...typeStyle("callout"),
                            color: colors.textSecondary,
                            marginTop: 2,
                          }}
                        >
                          {station.nowTitle !== ""
                            ? "Now playing: " +
                              station.nowTitle +
                              (station.nowArtist !== "" ? " — " + station.nowArtist : "")
                            : "Now playing: —"}
                        </Text>
                      </View>
                      <Pressable
                        accessibilityLabel={
                          onAir ? "Stop " + station.name : "Listen to " + station.name
                        }
                        onPress={() => {
                          void toggleStation(station);
                        }}
                        style={{
                          width: 52,
                          height: 52,
                          borderRadius: 26,
                          backgroundColor: "#ec4899",
                          justifyContent: "center",
                          alignItems: "center",
                        }}
                      >
                        <Text
                          style={{ color: "#FFFFFF", fontSize: 18, fontWeight: "bold" }}
                        >
                          {onAir ? "❚❚" : "▶"}
                        </Text>
                      </Pressable>
                    </View>
                  );
                })}
              </ScrollView>
            )}
          </View>
        );
      }
      case "playlist": {
        const playlist = musicState.playlists.find((p) => p.id === playlistId);
        if (playlist === undefined) {
          return emptyState("Playlist not found", "This playlist no longer exists.");
        }
        const list = tracksForPaths(playlist.tracks, tracks);
        return (
          <View style={{ flex: 1 }}>
            <View style={{ flex: 1 }}>
              {trackListView(
                playlist.name,
                String(list.length) + (list.length === 1 ? " track" : " tracks"),
                list,
                playlist.name,
                {
                  playlistId: playlist.id,
                  emptyTitle: playlist.name + " is empty",
                  emptyBody: "Tap + on any track to add it to " + playlist.name + ".",
                },
              )}
            </View>
            <View
              style={{
                flexDirection: "row",
                paddingLeft: GRID_PAD,
                paddingRight: GRID_PAD,
                paddingBottom: 12,
              }}
            >
              {controlButton("Delete Playlist", () => {
                updateMusicState(deletePlaylist(musicState, playlist.id));
                setView("recent");
              })}
            </View>
          </View>
        );
      }
    }
  }

  // --- Now playing ----------------------------------------------------------

  function nowPlayingBar(): React.ReactElement {
    const trackInfo = (
      <Pressable
        onPress={() => {
          if (current !== null) setExpanded(true);
        }}
        style={{
          flex: wrapControlBar ? undefined : 1,
          flexShrink: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        {current !== null ? (
          coverArt(
            current.artworkPath,
            current.album + "\n" + current.artist,
            NOW_PLAYING_ART,
          )
        ) : (
          <View
            style={{
              width: NOW_PLAYING_ART,
              height: NOW_PLAYING_ART,
              flexShrink: 0,
              borderRadius: 8,
              backgroundColor: colors.hover,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Image
              source={{ uri: "file://" + glyph("note") }}
              style={{ width: 24, height: 24 }}
            />
          </View>
        )}
        <View style={{ flex: 1, minWidth: 0, marginLeft: 12, justifyContent: "center" }}>
          <Text
            numberOfLines={1}
            style={{
              ...typeStyle("title3"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            {radioStation !== null
              ? radioStation.name
              : current !== null
                ? current.title
                : "Nothing playing"}
          </Text>
          <Text
            numberOfLines={1}
            style={{
              ...typeStyle("callout"),
              color: colors.textSecondary,
              marginTop: 2,
            }}
          >
            {radioStation !== null
              ? "Sevyn Radio · " +
                (radioStation.nowTitle !== "" ? radioStation.nowTitle : stateLabel)
              : current !== null
                ? current.artist + " · " + current.album + " · " + stateLabel
                : "Tap a track to play it."}
          </Text>
        </View>
      </Pressable>
    );
    const transport = (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexShrink: 0,
          flexWrap: "wrap",
          justifyContent: "center",
        }}
      >
        <View style={{ marginRight: 6 }}>
          {controlButton("−10s", () => {
            void seekBy(-SEEK_STEP);
          })}
        </View>
        <View style={{ marginRight: 4 }}>
          {iconButton("previous", () => {
            void playPrevious();
          })}
        </View>
        <View style={{ marginRight: 4 }}>{playPauseButton(44)}</View>
        <View style={{ marginRight: 6 }}>
          {iconButton("next", () => {
            void playNext();
          })}
        </View>
        {controlButton("+10s", () => {
          void seekBy(SEEK_STEP);
        })}
      </View>
    );
    const actions = (
      <View
        style={{
          flex: wrapControlBar ? undefined : 1,
          flexShrink: 0,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: wrapControlBar ? "center" : "flex-end",
          flexWrap: "wrap",
        }}
      >
        <View style={{ marginRight: 8, marginBottom: wrapControlBar ? 6 : 0 }}>
          {actionIconButton("stop", "Stop", () => {
            void stopPlayback();
          })}
        </View>
        <View style={{ marginRight: 8, marginBottom: wrapControlBar ? 6 : 0 }}>
          {volumeSlider(compactControlBar ? 84 : 120)}
        </View>
        <View style={{ marginRight: 8, marginBottom: wrapControlBar ? 6 : 0 }}>
          {actionIconButton("cast", "Cast", () => setCastOpen(true), {
            active: castOpen,
          })}
        </View>
        <View style={{ marginBottom: wrapControlBar ? 6 : 0 }}>
          {actionIconButton(
            "mini",
            miniPlayerOpen ? "Hide mini player" : "Mini player",
            toggleMiniPlayer,
            { active: miniPlayerOpen },
          )}
        </View>
      </View>
    );
    return (
      <View style={{ backgroundColor: colors.surface, flexShrink: 0 }}>
        <View style={{ height: 1, backgroundColor: colors.border }} />
        <View style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}>
          {scrubBar()}
        </View>
        {wrapControlBar ? (
          <View
            style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
              }}
            >
              <View style={{ flex: 1, minWidth: 180, marginRight: 12 }}>{trackInfo}</View>
              {transport}
            </View>
            <View style={{ marginTop: 8 }}>{actions}</View>
          </View>
        ) : (
          <View
            style={{
              minHeight: 72,
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 16,
              paddingRight: 16,
            }}
          >
            {trackInfo}
            {transport}
            {actions}
          </View>
        )}
      </View>
    );
  }

  function expandedView(): React.ReactElement {
    const upNext = upNextList().slice(1, 6);
    const artSize = 220;
    return (
      <View style={{ flex: 1, backgroundColor: colors.appBody, padding: 24 }}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          {controlButton("Back", () => setExpanded(false))}
          <Text
            style={{
              flex: 1,
              textAlign: "center",
              ...typeStyle("body"),
              color: colors.textSecondary,
            }}
          >
            {"Now Playing" + (queueLabel !== "" ? " · " + queueLabel : "")}
          </Text>
          {actionIconButton(
            "mini",
            miniPlayerOpen ? "Hide mini player" : "Mini player",
            toggleMiniPlayer,
            { active: miniPlayerOpen },
          )}
        </View>
        <View style={{ flex: 1, flexDirection: "row", marginTop: 20 }}>
          <View style={{ alignItems: "center", justifyContent: "center" }}>
            {current !== null
              ? coverArt(
                  current.artworkPath,
                  current.album + "\n" + current.artist,
                  artSize,
                )
              : albumArt("nothing", artSize)}
          </View>
          <View style={{ flex: 1, marginLeft: 28, justifyContent: "center" }}>
            <Text
              numberOfLines={2}
              style={{
                ...typeStyle("title1"),
                fontWeight: "bold",
                color: colors.textPrimary,
              }}
            >
              {current !== null ? current.title : "Nothing playing"}
            </Text>
            <Text
              numberOfLines={1}
              style={{
                ...typeStyle("title3"),
                color: colors.textSecondary,
                marginTop: 6,
              }}
            >
              {current !== null
                ? current.artist + " · " + current.album + " · " + stateLabel
                : "Tap a track to play it."}
            </Text>
            <View style={{ marginTop: 20 }}>{scrubBar()}</View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                flexWrap: "wrap",
                marginTop: 16,
              }}
            >
              <View style={{ marginRight: 8 }}>{shuffleButton()}</View>
              <View style={{ marginRight: 8 }}>
                {controlButton("−10s", () => {
                  void seekBy(-SEEK_STEP);
                })}
              </View>
              <View style={{ marginRight: 6 }}>
                {iconButton(
                  "previous",
                  () => {
                    void playPrevious();
                  },
                  44,
                )}
              </View>
              <View style={{ marginRight: 6 }}>{playPauseButton(56)}</View>
              <View style={{ marginRight: 8 }}>
                {iconButton(
                  "next",
                  () => {
                    void playNext();
                  },
                  44,
                )}
              </View>
              <View style={{ marginRight: 8 }}>
                {controlButton("+10s", () => {
                  void seekBy(SEEK_STEP);
                })}
              </View>
              {repeatButton()}
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                flexWrap: "wrap",
                marginTop: 18,
              }}
            >
              {volumeSlider(180)}
              <View style={{ marginLeft: 16 }}>
                {actionIconButton("stop", "Stop", () => {
                  void stopPlayback();
                })}
              </View>
              {current !== null ? (
                <View style={{ marginLeft: 8 }}>
                  {controlButton(
                    isFavorite(musicState, current.path) ? "Favorited" : "Favorite",
                    () => {
                      updateMusicState(toggleFavorite(musicState, current.path));
                    },
                    { active: isFavorite(musicState, current.path) },
                  )}
                </View>
              ) : null}
            </View>
            {upNext.length > 0 ? (
              <View style={{ marginTop: 22 }}>
                <Text
                  style={{
                    ...typeStyle("title3"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                    marginBottom: 6,
                  }}
                >
                  Up Next
                </Text>
                {upNext.map((track) => (
                  <Pressable
                    key={track.path}
                    onPress={() => {
                      void playPath(track.path, "up next");
                    }}
                    style={{
                      height: 32,
                      flexDirection: "row",
                      alignItems: "center",
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        ...typeStyle("body"),
                        color: colors.textPrimary,
                      }}
                    >
                      {track.title}
                    </Text>
                    <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
                      {track.artist}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
        </View>
      </View>
    );
  }

  function addToPlaylistSheet(): React.ReactElement | null {
    if (addTarget === null) return null;
    const target = addTarget;
    return (
      <View
        style={{
          position: "absolute",
          right: 16,
          bottom: 120,
          width: 280,
          borderRadius: 14,
          backgroundColor: colors.surface,
          borderWidth: 1,
          borderColor: colors.border,
          padding: 16,
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            ...typeStyle("title3"),
            fontWeight: "bold",
            color: colors.textPrimary,
          }}
        >
          {"Add “" + target.title + "” to…"}
        </Text>
        <View style={{ marginTop: 12 }}>
          <Pressable
            onPress={() => {
              if (!isFavorite(musicState, target.path)) {
                updateMusicState(toggleFavorite(musicState, target.path));
              }
              setAddTarget(null);
            }}
            style={{
              height: 36,
              flexDirection: "row",
              alignItems: "center",
              borderRadius: 8,
              paddingLeft: 10,
              paddingRight: 10,
              backgroundColor: colors.hover,
              marginBottom: 6,
            }}
          >
            <Image
              source={{ uri: "file://" + glyph("heart") }}
              style={{ width: 18, height: 18, marginRight: 8 }}
            />
            <Text style={{ ...typeStyle("title3"), color: colors.textPrimary }}>
              Favorites
            </Text>
          </Pressable>
          {musicState.playlists.map((p) => (
            <Pressable
              key={p.id}
              onPress={() => {
                updateMusicState(addToPlaylist(musicState, p.id, target.path));
                setAddTarget(null);
              }}
              style={{
                height: 36,
                flexDirection: "row",
                alignItems: "center",
                borderRadius: 8,
                paddingLeft: 10,
                paddingRight: 10,
                backgroundColor: colors.hover,
                marginBottom: 6,
              }}
            >
              <Image
                source={{ uri: "file://" + glyph("note") }}
                style={{ width: 18, height: 18, marginRight: 8 }}
              />
              <Text
                numberOfLines={1}
                style={{ flex: 1, ...typeStyle("title3"), color: colors.textPrimary }}
              >
                {p.name}
              </Text>
              {p.tracks.includes(target.path) ? (
                <Text style={{ ...typeStyle("callout"), color: colors.textSecondary }}>
                  Added
                </Text>
              ) : null}
            </Pressable>
          ))}
        </View>
        <View style={{ flexDirection: "row", justifyContent: "flex-end", marginTop: 8 }}>
          {controlButton("Cancel", () => setAddTarget(null))}
        </View>
      </View>
    );
  }

  if (expanded) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.appBody }}>
        {expandedView()}
        {error !== "" ? (
          <Text
            style={{
              ...typeStyle("body"),
              color: tokens.color.danger[mode === "light" ? "textLight" : "textDark"],
              paddingLeft: 16,
              paddingRight: 16,
              paddingBottom: 10,
            }}
          >
            {error}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.appBody }}>
      <View style={{ flex: 1, flexDirection: "row" }}>
        {sidebar()}
        <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
          {searchBar()}
          {library.error !== "" ? (
            <Text
              style={{
                ...typeStyle("body"),
                color: tokens.color.danger[mode === "light" ? "textLight" : "textDark"],
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 4,
                paddingBottom: 4,
              }}
            >
              {library.error}
            </Text>
          ) : null}
          {loading ? (
            emptyState("Loading your music…", "Scanning your library.")
          ) : tracks.length === 0 ? (
            <View
              style={{ paddingLeft: GRID_PAD, paddingRight: GRID_PAD, paddingTop: 24 }}
            >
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
      {tracks.length > 0 || current !== null ? nowPlayingBar() : null}
      {addToPlaylistSheet()}
      {castOpen ? (
        <CastPicker
          colors={colors}
          accentFill={accentFill}
          currentSource={currentPath}
          currentTitle={current !== null ? current.title : ""}
          onClose={() => setCastOpen(false)}
        />
      ) : null}
    </View>
  );
}
