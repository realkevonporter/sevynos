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
// Layout — the macOS Music look (Kevon, 2026-12-02, item 2 of the
// macOS-look program). The window title bar is unchanged (controls
// stay RIGHT per the locked layout-manifest Decision 1 — macOS puts
// its traffic lights left, SevynOS does not). Under it:
//
//   toolbar    — transport cluster (Previous / Play-Pause / Next)
//                left, the LCD centre (track title + artist over a
//                progress bar with elapsed / total), macOS Music's
//                toolbar shape. The progress bar is a display, not
//                a scrubber: the host has no slider/drag for it,
//                so seek stays the ±10 s buttons in the Now Playing
//                bar below.
//   sidebar    — Library (Songs / Artists / Albums — the same
//                tracks, grouped; no new data) and Playlists, which
//                is a placeholder until playlists land: the list
//                shows "No playlists yet", never a fake playlist.
//   song list  — macOS Songs columns (Title / Artist / Album /
//                Time) with a 32px album-art tile per row. There is
//                no artwork metadata yet (out of v1), so the tile
//                is the audio type colour with the ♪ glyph — the
//                same tile Files uses for audio files.
//   now playing — the bottom bar: 48px art, title / artist ·
//                position / duration · state, seek ±10 s, Stop,
//                and the volume cluster.
//
// Deliberately out of v1 (follow-ups, see the PR): playlists,
// shuffle/repeat, metadata tags/artwork, search, auto-advance.
//
// The adapter needs no manifest permission — the host's Sevyn.audio*
// functions are ungated — so there is no permission gate here.
// cli.exec stays in the manifest only for the files-list fallback.

import * as React from "react";
import { View, Text, Image, Pressable, ScrollView } from "./host";
import { WindowButtons, useWindowActive } from "./window-buttons";
import { tokens } from "../../rn/renderer/tokens";
import { runCli } from "./cli";
import { getOpenFile, subscribeOpenFile } from "./open-file";
import { appIconTitlePath, symbolDarkPath, symbolPath } from "./icons";
import { glyphForIcon } from "./file-icons";
import { AudiodError, SevynAudio } from "../../rn/renderer/sevyn-audio";
import type { AudiodStatus, AudiodTrack } from "../../rn/renderer/sevyn-audio";

const MUSIC_DIR = "/data";
const STATUS_POLL_MS = 1000;
const VOLUME_STEP = 10;
const SEEK_STEP = 10;

const AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".flac", ".ogg"]);

// macOS Music geometry, on the manifest's 4pt scale. The sidebar
// matches Files' (168) widened for the longer section labels; the
// toolbar is the macOS Music toolbar height; rows are the manifest
// 36px list row grown to 40 so the 32px art tile breathes.
const SIDEBAR_WIDTH = 200;
const TOOLBAR_HEIGHT = 56;
const NOW_PLAYING_HEIGHT = 72;
const ROW_HEIGHT = 40;
const ART_SIZE = 32;
const NOW_PLAYING_ART = 48;
const ARTIST_COL_WIDTH = 140;
const ALBUM_COL_WIDTH = 140;
const TIME_COL_WIDTH = 48;

// Light-mode tokens (the app body is light-only today, per the
// manifest — dark app bodies are unbuilt). Accent is the signal:
// selection tint, progress fill, primary button, state label.
const L = tokens.color.light;
const SELECTION_ALPHA = tokens.files.selectionAlpha.light;

/** The user's accent as a translucent tint (selection, sidebar). */
function tintOf(hex: string, alpha: number): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (m === null) return hex;
  const n = parseInt(m[1], 16);
  return (
    "rgba(" +
    ((n >> 16) & 255) +
    "," +
    ((n >> 8) & 255) +
    "," +
    (n & 255) +
    "," +
    alpha +
    ")"
  );
}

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

/** The sidebar's library view: the same tracks, flat or grouped. */
type LibraryView = "songs" | "artists" | "albums";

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

function formatTime(sec: number): string {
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

export function Music(): React.ReactElement {
  const color = Sevyn.appColor;
  // Polish surface (b): the title bar dims when the window loses
  // keyboard focus. header() below closes over this.
  const windowActive = useWindowActive();
  const [library, setLibrary] = React.useState<LibraryResult>(EMPTY_LIBRARY);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [status, setStatus] = React.useState<PlaybackStatus>(IDLE_STATUS);
  const [currentPath, setCurrentPath] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string>("");
  const [view, setView] = React.useState<LibraryView>("songs");
  const pollRef = React.useRef<boolean>(false);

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
  const selectionTint = tintOf(color, SELECTION_ALPHA);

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
  // state). The interval is cleared on unmount / state change.
  React.useEffect(() => {
    if (currentPath === null || (!status.playing && !status.paused)) return undefined;
    const timer = setInterval(() => {
      void pollStatus();
    }, STATUS_POLL_MS);
    return () => {
      clearInterval(timer);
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

  function header(title: string): React.ReactElement {
    return (
      <View
        style={{
          flexDirection: "row",
          height: tokens.window.titleBarHeight,
          backgroundColor: color,
          alignItems: "center",
          paddingLeft: 16,
          paddingRight: 12,
        }}
      >
        <Image
          source={appIconTitlePath("music")}
          style={{ width: 20, height: 20, marginRight: 8 }}
        />
        <Text
          style={{
            fontSize: 16,
            fontWeight: "bold",
            color: windowActive ? "#ffffff" : tokens.color.dark.textSecondary,
            flex: 1,
          }}
        >
          {title}
        </Text>
        <WindowButtons />
        <Pressable
          onPress={() => {
            Sevyn.closeApp();
          }}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Image source={symbolPath("close")} style={{ width: 16, height: 16 }} />
        </Pressable>
      </View>
    );
  }

  /**
   * One transport / secondary control: a 28px button (the manifest's
   * minimum control size) with a drawn glyph and its label. The
   * labels stay — the app e2e checks tap by them — so the buttons
   * read as a labeled macOS-style cluster rather than bare icons.
   * The glyphs are the dark symbol variants on neutral buttons
   * (the white ones would be invisible on the light fill) and the
   * white variants on the primary button.
   */
  function controlButton(
    label: string,
    onPress: () => void,
    opts?: { primary?: boolean; icon?: string },
  ): React.ReactElement {
    const primary = opts?.primary === true;
    const icon = opts?.icon;
    return (
      <Pressable
        onPress={onPress}
        style={{
          backgroundColor: primary ? color : "#e5e7eb",
          borderRadius: 6,
          height: 28,
          paddingLeft: icon !== undefined ? 10 : 12,
          paddingRight: 12,
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "row",
        }}
      >
        {icon !== undefined ? (
          <Image
            source={primary ? symbolPath(icon) : symbolDarkPath(icon)}
            style={{ width: 16, height: 16, marginRight: 6 }}
          />
        ) : null}
        <Text
          style={{
            color: primary ? "#ffffff" : "#111827",
            fontSize: 15,
            fontWeight: "600",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  // Album art: no artwork metadata yet, so the tile is the audio
  // type colour (file-icons.ts) with the ♪ glyph — the same tile
  // Files uses for audio files.
  function artTile(size: number): React.ReactElement {
    const glyphSize = size === NOW_PLAYING_ART ? 24 : 16;
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: 6,
          backgroundColor: "#10b981",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: glyphSize, color: "#ffffff", textAlign: "center" }}>
          {glyphForIcon("music-note")}
        </Text>
      </View>
    );
  }

  // The macOS Music toolbar: transport left, the LCD centre.
  function toolbar(): React.ReactElement {
    const playIcon = status.paused || !status.playing ? "play" : "pause";
    const playLabel = status.paused ? "Resume" : status.playing ? "Pause" : "Play";
    const progress = durationSec > 0 ? status.positionSec : 0;
    const remainder = Math.max(durationSec - status.positionSec, 0);
    return (
      <View>
        <View
          style={{
            height: TOOLBAR_HEIGHT,
            backgroundColor: L.surface,
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            paddingRight: 16,
          }}
        >
          <View style={{ flexDirection: "row" }}>
            <View style={{ marginRight: 8 }}>
              {controlButton(
                "Previous",
                () => {
                  void playPrevious();
                },
                { icon: "previous" },
              )}
            </View>
            <View style={{ marginRight: 8 }}>
              {controlButton(
                playLabel,
                () => {
                  void togglePlay();
                },
                { primary: true, icon: playIcon },
              )}
            </View>
            {controlButton(
              "Next",
              () => {
                void playNext();
              },
              { icon: "next" },
            )}
          </View>
          <View
            style={{
              flex: 1,
              marginLeft: 16,
              alignItems: "stretch",
            }}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: "600",
                color: L.textPrimary,
                textAlign: "center",
              }}
            >
              {current !== null ? current.title : "Nothing playing"}
            </Text>
            <Text
              style={{
                fontSize: 12,
                color: L.textSecondary,
                textAlign: "center",
                marginTop: 2,
              }}
            >
              {current !== null ? current.artist : "Tap a track to play it."}
            </Text>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                marginTop: 4,
              }}
            >
              <Text style={{ fontSize: 12, color: L.textSecondary }}>
                {formatTime(status.positionSec)}
              </Text>
              <View
                style={{
                  flex: 1,
                  height: 4,
                  backgroundColor: L.border,
                  borderRadius: 2,
                  flexDirection: "row",
                  marginLeft: 8,
                  marginRight: 8,
                }}
              >
                <View
                  style={{ flex: progress, backgroundColor: color, borderRadius: 2 }}
                />
                <View style={{ flex: remainder }} />
              </View>
              <Text style={{ fontSize: 12, color: L.textSecondary }}>
                {durationSec > 0 ? formatTime(durationSec) : "–:––"}
              </Text>
            </View>
          </View>
        </View>
        <View style={{ height: 1, backgroundColor: L.border }} />
      </View>
    );
  }

  function sidebarItem(label: string, next: LibraryView): React.ReactElement {
    const selected = view === next;
    return (
      <Pressable
        onPress={() => {
          setView(next);
        }}
        style={{
          height: 28,
          borderRadius: 6,
          justifyContent: "center",
          paddingLeft: 8,
          paddingRight: 8,
          marginTop: 4,
          backgroundColor: selected ? selectionTint : L.hover,
        }}
      >
        <Text
          style={{
            fontSize: 14,
            fontWeight: selected ? "600" : "normal",
            color: L.textPrimary,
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
          backgroundColor: L.hover,
          paddingLeft: 12,
          paddingRight: 8,
          paddingTop: 8,
        }}
      >
        <View style={{ height: 16, justifyContent: "center" }}>
          <Text style={{ fontSize: 13, fontWeight: "bold", color: "#374151" }}>
            Library
          </Text>
        </View>
        {sidebarItem("Songs", "songs")}
        {sidebarItem("Artists", "artists")}
        {sidebarItem("Albums", "albums")}
        <View style={{ height: 16, justifyContent: "center", marginTop: 20 }}>
          <Text style={{ fontSize: 13, fontWeight: "bold", color: "#374151" }}>
            Playlists
          </Text>
        </View>
        <Text style={{ fontSize: 13, color: L.textMuted, marginTop: 8, paddingLeft: 8 }}>
          No playlists yet
        </Text>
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
          backgroundColor: isCurrent ? selectionTint : L.appBody,
          borderRadius: 6,
          paddingLeft: 8,
          paddingRight: 8,
          marginLeft: 8,
          marginRight: 8,
        }}
      >
        {artTile(ART_SIZE)}
        <View style={{ flex: 1, marginLeft: 8, justifyContent: "center" }}>
          <Text style={{ fontSize: 15, color: L.textPrimary }}>{track.title}</Text>
          {isCurrent ? (
            <Text style={{ fontSize: 12, color, marginTop: 2 }}>{stateLabel}</Text>
          ) : null}
        </View>
        <Text style={{ fontSize: 13, color: L.textSecondary, width: ARTIST_COL_WIDTH }}>
          {track.artist}
        </Text>
        <Text style={{ fontSize: 13, color: L.textSecondary, width: ALBUM_COL_WIDTH }}>
          {track.album}
        </Text>
        <Text
          style={{
            fontSize: 13,
            color: L.textSecondary,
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
              fontSize: 12,
              color: L.textSecondary,
              marginLeft: ART_SIZE + 8,
            }}
          >
            Title
          </Text>
          <Text style={{ fontSize: 12, color: L.textSecondary, width: ARTIST_COL_WIDTH }}>
            Artist
          </Text>
          <Text style={{ fontSize: 12, color: L.textSecondary, width: ALBUM_COL_WIDTH }}>
            Album
          </Text>
          <Text
            style={{
              fontSize: 12,
              color: L.textSecondary,
              width: TIME_COL_WIDTH,
              textAlign: "right",
            }}
          >
            Time
          </Text>
        </View>
        <View style={{ height: 1, backgroundColor: L.border }} />
      </View>
    );
  }

  function songList(): React.ReactElement {
    const groups =
      view === "songs"
        ? null
        : groupTracks(tracks, view === "artists" ? "artist" : "album");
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
          <Text style={{ fontSize: 13, color: L.textSecondary }}>
            {String(tracks.length) + (tracks.length === 1 ? " track" : " tracks")}
          </Text>
          {library.source === "files" ? (
            <Text style={{ fontSize: 13, color: L.textSecondary, marginLeft: 8 }}>
              · durations unknown — audio service unreachable
            </Text>
          ) : null}
        </View>
        {columnHeaders()}
        <ScrollView style={{ flex: 1, paddingTop: 4, paddingBottom: 8 }}>
          {groups === null
            ? tracks.map((track) => trackRow(track))
            : groups.map((group) => (
                <View key={group.key}>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: "bold",
                      color: "#374151",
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
      </View>
    );
  }

  const positionText =
    formatTime(status.positionSec) +
    " / " +
    (durationSec > 0 ? formatTime(durationSec) : "–:––");

  function nowPlayingBar(): React.ReactElement {
    return (
      <View style={{ backgroundColor: L.surface }}>
        <View style={{ height: 1, backgroundColor: L.border }} />
        <View
          style={{
            height: NOW_PLAYING_HEIGHT,
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            paddingRight: 16,
          }}
        >
          {artTile(NOW_PLAYING_ART)}
          <View style={{ flex: 1, marginLeft: 12, justifyContent: "center" }}>
            <Text style={{ fontSize: 15, fontWeight: "bold", color: L.textPrimary }}>
              {current !== null ? current.title : "Nothing playing"}
            </Text>
            <Text style={{ fontSize: 12, color: L.textSecondary, marginTop: 2 }}>
              {current !== null
                ? current.artist + " · " + positionText + " · " + stateLabel
                : stateLabel}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <View style={{ marginRight: 8 }}>
              {controlButton("−10s", () => {
                void seekBy(-SEEK_STEP);
              })}
            </View>
            <View style={{ marginRight: 8 }}>
              {controlButton("+10s", () => {
                void seekBy(SEEK_STEP);
              })}
            </View>
            <View style={{ marginRight: 16 }}>
              {controlButton("Stop", () => {
                void stopPlayback();
              })}
            </View>
            <Image
              source={symbolDarkPath("volume")}
              style={{ width: 20, height: 16, marginRight: 8 }}
            />
            <View style={{ marginRight: 8 }}>
              {controlButton("Volume −", () => {
                void changeVolume(-VOLUME_STEP);
              })}
            </View>
            <Text
              style={{
                fontSize: 15,
                color: L.textPrimary,
                marginRight: 8,
              }}
            >
              {"Volume " + String(status.volume) + "%"}
            </Text>
            {controlButton("Volume +", () => {
              void changeVolume(VOLUME_STEP);
            })}
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: L.appBody }}>
      {header("Music")}
      {toolbar()}
      <View style={{ flex: 1, flexDirection: "row" }}>
        {sidebar()}
        <View style={{ flex: 1 }}>
          {library.error !== "" ? (
            <Text
              style={{
                fontSize: 14,
                color: tokens.color.danger.light,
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
              <Text style={{ fontSize: 18, fontWeight: "bold", color: L.textPrimary }}>
                Loading your music…
              </Text>
            </View>
          ) : tracks.length === 0 ? (
            <View style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 24 }}>
              <Text style={{ fontSize: 18, fontWeight: "bold", color: L.textPrimary }}>
                No music yet
              </Text>
              <Text style={{ fontSize: 14, color: L.textSecondary, marginTop: 8 }}>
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
            songList()
          )}
        </View>
      </View>
      {error !== "" ? (
        <Text
          style={{
            fontSize: 13,
            color: tokens.color.danger.textLight,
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
