// SevynOS v2 — the Music mini player (P6, macOS style).
//
// The Music app's compact, always-on-top floating window: the
// now-playing art + title, the transport (Previous / Play-Pause /
// Next), the volume cluster, and a progress bar — the same playback
// surface as the full window, in a window small enough to sit in a
// corner while the main window is closed or behind other windows.
//
// It is a real appd app of its own (`music-mini-player`, single
// instance, no permissions): the shell launches it from the Music
// app's toggle, the dock never shows it (Shell filters it out of
// the dock list), and it closes itself through the Genesis frame
// X or by expanding back to the full window.
//
//   state      — shared with the full window through audiod, not
//                through any cross-window channel: both read
//                SevynAudio.status() once a second, and both drive
//                the same verbs (play / pause / resume / seek /
//                volume). A track started in the full window shows
//                here on the next poll, and a pause here lands
//                there the same way. No new audiod verb exists.
//   window     — on mount it asks the host for the C8
//                always-on-top flag (Sevyn.setWindowAlwaysOnTop)
//                and for its compact size (Sevyn.setWindowSize).
//                Both are best-effort: without a compositor (the
//                Weston CI guests) the host returns false and the
//                window simply renders at the default size, on
//                top like any new window. The failure is logged,
//                never thrown.
//   way back   — tapping the art + title row re-opens the full
//                Music window (launchApp focuses it when it is
//                running, launches it when it is closed) and closes
//                this window. The transport buttons are siblings
//                of that row, never nested in it, so a tap on them
//                never expands by accident.
//
// NO-SQUISH (Kevon, 2026-12-05 — "Don't allow the components to
// be squished"): every row has a fixed height, the art is the full
// 56px now-playing tile, and every button is at least the
// manifest's 28px minimum — only the title column and the progress
// bar flex. The window is 420x172 of content because that is what
// those fixed sizes add up to; if a row ever needs more room, the
// window grows — the components never shrink. At the pre-resize
// 800x500 the same rows render with wider gaps, never compressed.

import * as React from "react";
import { View, Text, Image, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { symbolDarkPath, symbolPath } from "./icons";
import { resolveAccent, typeStyle, useTheme } from "./theme";
import { AudiodError, SevynAudio } from "../../rn/renderer/sevyn-audio";
import type { AudiodStatus, AudiodTrack } from "../../rn/renderer/sevyn-audio";
import { albumArt, formatTime } from "./music-art";

const MUSIC_DIR = "/data";
const STATUS_POLL_MS = 1000;
const VOLUME_STEP = 10;

// The compact window's content size (the Genesis frame sits above
// it): 420 wide so the transport + volume row fits with room, 172
// tall because the fixed rows add up to it (12 pad + 56 art row +
// 12 gap + 40 transport row + 8 gap + 32 progress row + 12 pad).
export const MINI_PLAYER_WIDTH = 420;
export const MINI_PLAYER_HEIGHT = 172;

const ART_SIZE = 56;
const ROW_GAP = 12;
const TRANSPORT_ROW_HEIGHT = 40;
const PROGRESS_ROW_HEIGHT = 32;

type Track = AudiodTrack;

type PlaybackStatus = {
  playing: boolean;
  paused: boolean;
  positionSec: number;
  durationSec: number;
  volume: number;
  track: Track | null;
};

/** The adapter's status shape, mapped to the mini player's status. */
function statusFromAdapter(st: AudiodStatus): PlaybackStatus {
  return {
    playing: st.playing,
    paused: st.paused,
    positionSec: st.currentPositionSec,
    durationSec: st.durationSec,
    volume: st.volume,
    track: st.track,
  };
}

const IDLE_STATUS: PlaybackStatus = {
  playing: false,
  paused: false,
  positionSec: 0,
  durationSec: 0,
  volume: 100,
  track: null,
};

/** The library, for next / previous only — the now-playing track
 * itself comes from STATUS (the adapter derives title / artist /
 * album from the path when the daemon carries none), so display
 * never waits on the scan. A failed scan leaves the list empty:
 * next / previous do nothing, and the current track still shows. */
async function loadLibrary(): Promise<Track[]> {
  try {
    return await SevynAudio.scan(MUSIC_DIR);
  } catch {
    return [];
  }
}

export function MiniPlayer(): React.ReactElement {
  const { mode, colors, accent, accentFill } = useTheme();
  // Transport / volume glyphs: dark on light surfaces, white on
  // dark ones (the existing symbolDarkPath pattern, mode-aware).
  const glyph = (icon: string): string =>
    mode === "light" ? symbolDarkPath(icon) : symbolPath(icon);
  const [tracks, setTracks] = React.useState<Track[]>([]);
  const [status, setStatus] = React.useState<PlaybackStatus>(IDLE_STATUS);
  const [currentPath, setCurrentPath] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string>("");
  const pollRef = React.useRef<boolean>(false);

  const currentIndex = tracks.findIndex((t) => t.path === currentPath);
  // The track in the library, when the playing track is one of
  // its rows; otherwise the STATUS track itself (played from
  // Files, or the scan failed) — the adapter derives its display
  // fields from the path, so display never depends on the scan.
  const current = currentIndex >= 0 ? tracks[currentIndex] : status.track;
  const durationSec =
    current !== null && current.durationSec > 0
      ? current.durationSec
      : status.durationSec;
  const stateLabel = status.paused
    ? "Paused"
    : status.playing
      ? "Playing"
      : current !== null && status.positionSec >= durationSec && durationSec > 0
        ? "Finished"
        : "Stopped";
  const positionText =
    formatTime(status.positionSec) +
    " / " +
    (durationSec > 0 ? formatTime(durationSec) : "–:––");

  // Always-on-top + compact size, once on mount (the C8 bridge op
  // + the C5 resize op, through the host — best-effort: without a
  // compositor the host returns false and the window renders at
  // the default size instead. Never throws: the guards are the
  // same shape as the audio calls below.
  React.useEffect(() => {
    if (typeof Sevyn.setWindowAlwaysOnTop === "function") {
      if (!Sevyn.setWindowAlwaysOnTop(true)) {
        Sevyn.log("MINIPLAYER always-on-top unavailable (no compositor?)");
      }
    }
    if (typeof Sevyn.setWindowSize === "function") {
      if (!Sevyn.setWindowSize(MINI_PLAYER_WIDTH, MINI_PLAYER_HEIGHT)) {
        Sevyn.log("MINIPLAYER compact size unavailable (no compositor?)");
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Library + playback state load once on mount. The status read
  // picks up a track already playing from the full window (or an
  // earlier session).
  React.useEffect(() => {
    let cancelled = false;
    void loadLibrary().then((next) => {
      if (!cancelled) setTracks(next);
    });
    void SevynAudio.status().then(
      (found) => {
        if (cancelled) return;
        setStatus(statusFromAdapter(found));
        setCurrentPath(found.track !== null ? found.track.path : null);
      },
      () => {
        // Daemon down on mount: stay idle; the error line says so
        // on the next poll attempt.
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
   * AudiodError with a stable code, and it lands as an error line
   * on screen. A success clears the error. (The Music app's
   * callAudio, same shape.)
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
      if (next !== null) {
        setStatus(next);
        setCurrentPath(next.track !== null ? next.track.path : null);
      }
    } finally {
      pollRef.current = false;
    }
  }

  // The position poll runs while this window is open — always, not
  // only while playing: the full window (or another client) can
  // start a track while this window is idle, and the mini player
  // must notice. A self-rescheduling setTimeout, not setInterval:
  // the host installs setTimeout / clearTimeout only. The timer is
  // unref'd where the runtime offers it (Node, in the e2e harness)
  // so a pending tick never keeps a test process alive — the same
  // guarded-unref shape as the shell's hourly timer. The timeout
  // is cleared on unmount.
  //
  // The harness gap (Files precedent): unmount does not flush the
  // passive-effect cleanup in the e2e harness (each bundle carries
  // its own renderer copy), so a poll started by one load can
  // outlive it. Capture the app id at mount and stop when it
  // changes — a later load is a different app, which starts its
  // own poll. (A later load of this same id leaves the old loop
  // ticking once more against its detached tree; the update is
  // dropped, and the loop is unref'd, so the process still exits.)
  const appIdAtMount = React.useRef(Sevyn.appId);
  React.useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unref = (t: ReturnType<typeof setTimeout> | undefined): void => {
      if (typeof t === "object" && t !== null && "unref" in t) {
        (t as { unref: () => void }).unref();
      }
    };
    const tick = (): void => {
      if (stopped || Sevyn.appId !== appIdAtMount.current) return;
      void pollStatus();
      if (!stopped && Sevyn.appId === appIdAtMount.current) {
        timer = setTimeout(tick, STATUS_POLL_MS);
        unref(timer);
      }
    };
    timer = setTimeout(tick, STATUS_POLL_MS);
    unref(timer);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
    // pollStatus is stable by construction (no deps).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function playTrack(track: Track): Promise<void> {
    const next = await callAudio(() => SevynAudio.play({ path: track.path, track }));
    if (next === null) return;
    setCurrentPath(track.path);
    setStatus(next);
    Sevyn.log("MINIPLAYER play " + track.path);
  }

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

  async function changeVolume(delta: number): Promise<void> {
    const target = Math.min(100, Math.max(0, status.volume + delta));
    if (!Number.isFinite(target)) {
      setError("Volume needs a finite level.");
      return;
    }
    const next = await callAudio(() => SevynAudio.setVolume(target));
    if (next !== null) setStatus(next);
  }

  // The way back: re-open the full Music window (launchApp focuses
  // it when it is running, launches it when it is closed) and close
  // this window. The shell publishes the `music.miniplayer` key
  // when this window stops, so the full window's toggle flips back.
  function expandToFull(): void {
    Sevyn.launchApp("music");
    Sevyn.closeApp();
  }

  /**
   * One secondary control: a 28px button (the manifest's minimum
   * control size) with its label — the Music app's controlButton,
   * same shape. The labels stay: the app e2e checks tap by them.
   */
  function controlButton(label: string, onPress: () => void): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          backgroundColor: colors.hover,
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
            color: colors.textPrimary,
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

  const playIcon = status.paused || !status.playing ? "play" : "pause";
  const progress = durationSec > 0 ? status.positionSec : 0;
  const remainder = Math.max(durationSec - status.positionSec, 0);
  const subtitle =
    error !== ""
      ? error
      : current !== null
        ? current.artist + " · " + positionText + " · " + stateLabel
        : "Tap to open Music";

  return (
    <View style={{ flex: 1, backgroundColor: colors.appBody, padding: 12 }}>
      {/* Now playing: the art + title row is the way back — tapping
          it re-opens the full window. The transport row below is a
          sibling, never nested in this Pressable, so a tap on a
          transport button never expands by accident. */}
      <Pressable
        onPress={expandToFull}
        style={{ height: ART_SIZE, flexDirection: "row", alignItems: "center" }}
      >
        {current !== null ? (
          albumArt(current.album + "\n" + current.artist, ART_SIZE, current.artworkPath)
        ) : (
          <View
            style={{
              width: ART_SIZE,
              height: ART_SIZE,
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
              color: error !== "" ? tokens.color.danger[mode] : colors.textSecondary,
              marginTop: 2,
            }}
          >
            {subtitle}
          </Text>
        </View>
      </Pressable>
      {/* Transport + volume: fixed-size controls at full size, the
          space between them flexes. Nothing here shrinks: the row
          is 40px tall and its buttons are 36 / 40 / 36 / 28px. */}
      <View
        style={{
          height: TRANSPORT_ROW_HEIGHT,
          flexDirection: "row",
          alignItems: "center",
          marginTop: ROW_GAP,
        }}
      >
        {iconButton("previous", playPrevious)}
        <View style={{ marginLeft: 8, marginRight: 8 }}>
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
        {iconButton("next", playNext)}
        <View style={{ flex: 1 }} />
        <View style={{ marginRight: 8 }}>
          {controlButton("Vol −", () => {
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
        {controlButton("Vol +", () => {
          void changeVolume(VOLUME_STEP);
        })}
      </View>
      {/* Progress: the bar's own row, elapsed / total at its ends.
          A display, not a scrubber — the host has no slider/drag
          for it, so seek stays in the full window's ±10 s buttons. */}
      <View
        style={{
          height: PROGRESS_ROW_HEIGHT,
          flexDirection: "row",
          alignItems: "center",
          marginTop: 8,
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
