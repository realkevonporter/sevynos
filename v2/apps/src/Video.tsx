// SevynOS v2 — the Video system app (M5, media program).
//
// Thin UI over videod, the native video daemon (v2/video), through
// the RN video module (SevynVideo — v2/rn/renderer/sevyn-video.js),
// NOT a CLI: the adapter speaks the daemon's protocol directly, off
// the JS thread, so the daemon is the source of truth for position,
// duration, dimensions, and state. No Chromium anywhere in this
// path: demux + decode live in videod (ffmpeg), frames paint from
// the /sevyn-video-<id> shared-memory segment through the
// live-video image source, and sound goes videod -> the
// /sevyn-video-audio ring -> audiod. The CLI survives in exactly
// two places — the library scan and the resume-position store,
// both `sevyn files` (the cli.exec permission).
//
//   library    — /data/videos + /data/photos (recursive, bounded)
//                and /data top-level files, filtered to the video
//                containers (mp4/mov/webm — the file-associations
//                set). Search is client-side over the scan. A file
//                opened from Files or Photos lands straight in the
//                player (getOpenFile / subscribeOpenFile), whether
//                or not it is in the library.
//   player     — the live picture contain-fit on a black stage,
//                transport (previous / -10 s / play-pause / +10 s /
//                next), a tappable progress bar, loop, restart, and
//                the system volume (the hardware Master level —
//                videod has no volume verb of its own; its audio
//                ring plays through audiod under the same mixer
//                Music and Chromium share). Space toggles play,
//                Left/Right seek, Esc returns to the library.
//   position   — polled from SevynVideo.status() twice a second
//                while a video is open (the shell has no push
//                channel for playback state, so the app polls; the
//                interval is created in useEffect and cleared on
//                unmount — the Music/Camera pattern).
//   resume     — leaving a video mid-way (pause is not required:
//                Back, Next, opening another file, unmount) records
//                the position in /data/videos/.video-state.json;
//                reopening resumes there with a note and a Restart
//                button. A finished video clears its entry, so it
//                never resumes into its own credits.
//
// Every adapter call goes through a catch: a rejected promise
// carrying a VideodError lands as plain-words copy on screen
// (video-lib errorCopy — an HEVC .mov says why, not just a code).
// Nothing in this file throws into the renderer, and no handler
// awaits without a catch. The adapter needs no manifest permission
// — the host's Sevyn.video* functions are ungated; cli.exec stays
// in the manifest only for the scan + resume store.
//
// Deliberately out of v1 (follow-ups, stated in the PR): thumbnails
// (videod has no frame-extraction verb yet — rows carry a film tile
// with the container name instead of a fake poster), subtitles,
// playback rate, picture-in-picture, and fullscreen entry (the
// compositor owns fullscreen — the frame button enters it; the app
// cannot request it today). AV1/HEVC/DRM are videod v1 limits, not
// app choices.

import * as React from "react";
import { View, Text, TextInput, Image, Pressable, ScrollView } from "./host";
import { runCli } from "./cli";
import { getOpenFile, subscribeOpenFile } from "./open-file";
import { symbolDarkPath, symbolPath } from "./icons";
import { resolveAccent, typeStyle, useTheme } from "./theme";
import { SevynAudio } from "../../rn/renderer/sevyn-audio";
import { SevynVideo, VideodError } from "../../rn/renderer/sevyn-video";
import type { VideodStatus } from "../../rn/renderer/sevyn-video";
import {
  getSurfaceSizeSnapshot,
  setAppKeyHandler,
  subscribeSurfaceSize,
} from "../../rn/renderer/sevyn-renderer";
import type { PressEvent } from "../../rn/renderer/sevyn-renderer";
import {
  DATA_DIR,
  PHOTOS_DIR,
  SCAN_MAX_DEPTH,
  SCAN_MAX_FILES,
  SCAN_MAX_LIST_CALLS,
  SEEK_STEP_SEC,
  STATE_FILE,
  VIDEOS_DIR,
  baseOf,
  clampSeek,
  dirOf,
  emptyVideoState,
  errorCopy,
  extensionOf,
  formatTime,
  isVideoName,
  parseVideoState,
  progressFraction,
  quoteArg,
  recordPosition,
  resumePosition,
  searchVideos,
  serializeVideoState,
  sortVideos,
  stepVideo,
  titleOf,
} from "./video-lib";
import type { VideoFile, VideoState } from "./video-lib";

const STATUS_POLL_MS = 500;
const VOLUME_STEP = 10;
const HEADER_HEIGHT = 56;
const TRANSPORT_HEIGHT = 148;
const PROGRESS_PAD = 20;

/** Linux keycodes (evdev) — the renderer's handleKey map. */
const KEY_ESCAPE = 1;
const KEY_SPACE = 57;
const KEY_LEFT = 105;
const KEY_RIGHT = 106;

/**
 * The video library, scanned synchronously at mount (the Photos /
 * Camera pattern — runCli at mount, never a blank window on a
 * throw). Roots: /data/videos and /data/photos recursive to
 * SCAN_MAX_DEPTH, plus /data top-level files only. Bounded by call
 * + file caps so a huge /data cannot hang the mount.
 */
function scanVideos(): VideoFile[] {
  const found = new Map<string, VideoFile>();
  let calls = 0;
  const listDir = (dir: string, depth: number): void => {
    if (calls >= SCAN_MAX_LIST_CALLS || found.size >= SCAN_MAX_FILES) return;
    calls++;
    let code: number;
    let out: string;
    try {
      ({ code, out } = runCli("sevyn files list " + quoteArg(dir)));
    } catch {
      return;
    }
    if (code !== 0) return;
    for (const line of out.split("\n")) {
      if (line.startsWith("f ")) {
        const name = line.slice(2);
        if (!isVideoName(name)) continue;
        const path = dir + "/" + name;
        if (!found.has(path)) found.set(path, { name, path });
      } else if (line.startsWith("d ") && depth < SCAN_MAX_DEPTH) {
        const name = line.slice(2);
        if (name.startsWith(".")) continue;
        listDir(dir + "/" + name, depth + 1);
      }
    }
  };
  try {
    listDir(VIDEOS_DIR, 0);
    listDir(PHOTOS_DIR, 0);
    // Depth == max: lists /data's files, never recurses into it.
    listDir(DATA_DIR, SCAN_MAX_DEPTH);
  } catch (e) {
    Sevyn.log("VIDEO scan failed: " + (e instanceof Error ? e.message : String(e)));
    return [];
  }
  return sortVideos([...found.values()]);
}

/** The persisted resume positions (empty on any failure). */
function loadVideoState(): VideoState {
  try {
    const { code, out } = runCli("sevyn files cat " + quoteArg(STATE_FILE));
    if (code !== 0) return emptyVideoState();
    return parseVideoState(out);
  } catch (e) {
    Sevyn.log("VIDEO state read failed: " + (e instanceof Error ? e.message : String(e)));
    return emptyVideoState();
  }
}

/** Persist resume positions (the Photos library-store pattern). */
function persistVideoState(state: VideoState): void {
  try {
    runCli("sevyn files mkdir " + quoteArg(VIDEOS_DIR));
    runCli(
      "sevyn files write " +
        quoteArg(STATE_FILE) +
        " " +
        quoteArg(serializeVideoState(state)),
    );
  } catch (e) {
    Sevyn.log(
      "VIDEO state write failed: " + (e instanceof Error ? e.message : String(e)),
    );
  }
}

function describeError(e: unknown): string {
  if (e instanceof VideodError) return errorCopy(e.code, e.message);
  return e instanceof Error ? e.message : String(e);
}

export function Video(): React.ReactElement {
  const { mode, colors, accent } = useTheme();
  const accentResolved = resolveAccent(accent, mode);
  // Transport glyphs: white symbols on the black stage always; the
  // library search/clear glyphs follow the surface mode.
  const glyph = (icon: string): string =>
    mode === "light" ? symbolDarkPath(icon) : symbolPath(icon);
  const surfaceSize = React.useSyncExternalStore(
    subscribeSurfaceSize,
    getSurfaceSizeSnapshot,
  );

  const [library, setLibrary] = React.useState<VideoFile[]>(() => scanVideos());
  const [query, setQuery] = React.useState<string>("");
  const [view, setView] = React.useState<"library" | "player">("library");
  const [currentPath, setCurrentPath] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<VideodStatus | null>(null);
  const [error, setError] = React.useState<string>("");
  const [note, setNote] = React.useState<string>("");
  const [opening, setOpening] = React.useState<boolean>(false);
  const [loop, setLoop] = React.useState<boolean>(false);
  const [volume, setVolume] = React.useState<number | null>(null);

  // Refs mirror the values async continuations and the unmount
  // cleanup need without stale closures.
  const videoIdRef = React.useRef<number | null>(null);
  const statusRef = React.useRef<VideodStatus | null>(null);
  const currentPathRef = React.useRef<string | null>(null);
  const loopRef = React.useRef<boolean>(false);
  const stateRef = React.useRef<VideoState>(loadVideoState());
  const generationRef = React.useRef<number>(0);
  const pollBusyRef = React.useRef<boolean>(false);

  const applyStatus = (next: VideodStatus): void => {
    statusRef.current = next;
    setStatus(next);
  };

  /** Record the open video's position into the resume store. */
  const recordCurrent = (): void => {
    const path = currentPathRef.current;
    const st = statusRef.current;
    if (path === null || st === null) return;
    const next = recordPosition(
      stateRef.current,
      path,
      st.currentTimeSec,
      st.durationSec,
    );
    stateRef.current = next;
    persistVideoState(next);
  };

  /** Stop the open video (if any) and forget its id. Never throws. */
  const stopCurrent = async (): Promise<void> => {
    const id = videoIdRef.current;
    videoIdRef.current = null;
    statusRef.current = null;
    if (id === null) return;
    try {
      await SevynVideo.stop(id);
    } catch {
      // Already gone (daemon restarted, ended + reaped): the id is
      // forgotten either way — nothing to show the user.
    }
  };

  const openPath = async (path: string): Promise<void> => {
    const generation = ++generationRef.current;
    recordCurrent();
    setView("player");
    setCurrentPath(path);
    currentPathRef.current = path;
    setError("");
    setNote("");
    setOpening(true);
    setStatus(null);
    statusRef.current = null;
    await stopCurrent();
    if (generation !== generationRef.current) return;
    let opened: VideodStatus;
    try {
      opened = await SevynVideo.open(path);
    } catch (e) {
      if (generation !== generationRef.current) return;
      setOpening(false);
      setError(describeError(e));
      Sevyn.log("VIDEO open failed " + path + ": " + describeError(e));
      return;
    }
    if (generation !== generationRef.current) {
      // A newer open won the race; do not leak this video's slot
      // (videod holds at most four).
      try {
        await SevynVideo.stop(opened.id);
      } catch {
        /* already gone */
      }
      return;
    }
    videoIdRef.current = opened.id;
    applyStatus(opened);
    Sevyn.log(
      "VIDEO open " +
        path +
        " id=" +
        opened.id +
        " " +
        opened.width +
        "x" +
        opened.height +
        " " +
        opened.codec +
        " duration=" +
        opened.durationSec,
    );
    // Resume where the last viewing left off, then play. A failed
    // resume seek never blocks playback from 0.
    const resumeAt = resumePosition(stateRef.current, path, opened.durationSec);
    if (resumeAt > 0) {
      try {
        applyStatus(await SevynVideo.seek(opened.id, resumeAt));
        setNote("Resumed at " + formatTime(resumeAt));
      } catch {
        /* play from the top */
      }
    }
    if (generation !== generationRef.current) return;
    try {
      applyStatus(await SevynVideo.play(opened.id));
    } catch (e) {
      if (generation === generationRef.current) setError(describeError(e));
    }
    if (generation === generationRef.current) setOpening(false);
  };

  const togglePlay = async (): Promise<void> => {
    const id = videoIdRef.current;
    const st = statusRef.current;
    if (id === null || st === null) return;
    try {
      // PLAY after ended restarts from 0 (daemon contract), so the
      // ended state's button is Replay with no extra seek.
      applyStatus(st.playing ? await SevynVideo.pause(id) : await SevynVideo.play(id));
      setError("");
      if (st.playing) recordCurrent();
    } catch (e) {
      setError(describeError(e));
    }
  };

  const seekTo = async (targetSec: number): Promise<void> => {
    const id = videoIdRef.current;
    const st = statusRef.current;
    if (id === null || st === null) return;
    try {
      applyStatus(await SevynVideo.seek(id, clampSeek(targetSec, st.durationSec)));
      setError("");
    } catch (e) {
      setError(describeError(e));
    }
  };

  const seekBy = (deltaSec: number): void => {
    const st = statusRef.current;
    if (st === null) return;
    void seekTo(st.currentTimeSec + deltaSec);
  };

  const restart = async (): Promise<void> => {
    const id = videoIdRef.current;
    if (id === null) return;
    try {
      applyStatus(await SevynVideo.seek(id, 0));
      applyStatus(await SevynVideo.play(id));
      setNote("");
      setError("");
    } catch (e) {
      setError(describeError(e));
    }
  };

  const backToLibrary = async (): Promise<void> => {
    generationRef.current++;
    recordCurrent();
    await stopCurrent();
    setStatus(null);
    setCurrentPath(null);
    currentPathRef.current = null;
    setError("");
    setNote("");
    setOpening(false);
    setView("library");
    setLibrary(scanVideos());
  };

  const step = (delta: number): void => {
    const next = stepVideo(library, currentPathRef.current, delta);
    if (next !== null) void openPath(next.path);
  };

  const adjustVolume = async (delta: number): Promise<void> => {
    const current = volume === null ? 100 : volume;
    const target = Math.max(0, Math.min(100, current + delta));
    try {
      const st = await SevynAudio.setHardwareVolume(target);
      setVolume(st.mixerVolume);
    } catch {
      // audiod down: the video still plays (silently); volume is
      // best-effort and never an error banner over the picture.
    }
  };

  // Launch file (fresh launch) + already-running deliveries. Both
  // feed openPath, so a file from Files/Photos plays immediately.
  React.useEffect(() => {
    const launchFile = getOpenFile();
    if (launchFile !== null) void openPath(launchFile);
    subscribeOpenFile((path) => {
      void openPath(path);
    });
    // System volume for the transport cluster (best-effort).
    SevynAudio.status()
      .then((st) => setVolume(st.mixerVolume))
      .catch(() => undefined);
    // Unmount: record the position and free the daemon slot, so a
    // closed window never leaves a video decoding (or its sound
    // playing) behind it.
    return () => {
      recordCurrent();
      const id = videoIdRef.current;
      videoIdRef.current = null;
      if (id !== null) {
        SevynVideo.stop(id).catch(() => undefined);
      }
    };
    // Mount-only: openPath/recordCurrent read refs, not state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Position/state poll while a video is open. The daemon is the
  // clock; this only mirrors it. Loop replays from the ended state
  // the poll observes. A self-rescheduling setTimeout, not
  // setInterval: the host installs setTimeout / clearTimeout only
  // — there is no setInterval in the app's runtime (bare
  // setInterval throws on-device; the Music/MiniPlayer pattern).
  // The timer is unref'd where the runtime offers it (Node, in the
  // e2e harness) so a pending tick never keeps a test process
  // alive, and the loop stops when the app id changes (the harness
  // gap: unmount does not flush passive-effect cleanup there).
  const openId = status === null ? null : status.id;
  const appIdAtMount = React.useRef(Sevyn.appId);
  React.useEffect(() => {
    if (view !== "player" || openId === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unref = (t: ReturnType<typeof setTimeout> | undefined): void => {
      if (typeof t === "object" && t !== null && "unref" in t) {
        (t as { unref: () => void }).unref();
      }
    };
    const tick = (): void => {
      if (stopped || Sevyn.appId !== appIdAtMount.current) return;
      const id = videoIdRef.current;
      if (id !== null && !pollBusyRef.current) {
        pollBusyRef.current = true;
        SevynVideo.status(id)
          .then(async (next) => {
            if (videoIdRef.current !== id) return;
            applyStatus(next);
            if (next.ended) {
              recordCurrent();
              if (loopRef.current) {
                try {
                  applyStatus(await SevynVideo.play(id));
                } catch {
                  /* the ended frame stays; Replay still works */
                }
              }
            }
          })
          .catch((e: unknown) => {
            if (videoIdRef.current !== id) return;
            // The daemon lost the video (restart): say so once and
            // stop polling a dead id.
            videoIdRef.current = null;
            setError(describeError(e));
          })
          .finally(() => {
            pollBusyRef.current = false;
          });
      }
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
    // applyStatus/recordCurrent read refs; openId/view gate the poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, openId]);

  // Keyboard transport in the player (the Photos key-slot pattern;
  // the library's search field keeps its keys).
  React.useEffect(() => {
    if (view !== "player") {
      setAppKeyHandler(null);
      return;
    }
    const handler = (ev: { key: number; pressed: boolean }): boolean => {
      if (!ev.pressed) return false;
      if (ev.key === KEY_SPACE) {
        void togglePlay();
        return true;
      }
      if (ev.key === KEY_LEFT) {
        seekBy(-SEEK_STEP_SEC);
        return true;
      }
      if (ev.key === KEY_RIGHT) {
        seekBy(SEEK_STEP_SEC);
        return true;
      }
      if (ev.key === KEY_ESCAPE) {
        void backToLibrary();
        return true;
      }
      return false;
    };
    setAppKeyHandler(handler);
    return () => setAppKeyHandler(null);
    // togglePlay/seekBy/backToLibrary read refs + setState only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  const toggleLoop = (): void => {
    loopRef.current = !loop;
    setLoop(!loop);
  };

  // --- shared bits ---------------------------------------------------

  const pillButton = (
    label: string,
    onPress: () => void,
    opts?: { primary?: boolean; active?: boolean },
  ): React.ReactElement => {
    const primary = opts?.primary === true;
    const active = opts?.active === true;
    return (
      <Pressable
        onPress={onPress}
        style={{
          height: 36,
          paddingLeft: 16,
          paddingRight: 16,
          borderRadius: 18,
          justifyContent: "center",
          backgroundColor: primary
            ? accentResolved.fill
            : active
              ? "#ffffff33"
              : colors.surface,
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            fontWeight: "600",
            color: primary
              ? accentResolved.onFill
              : view === "player"
                ? "#ffffff"
                : colors.textPrimary,
            textAlign: "center",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  };

  const iconButton = (
    icon: string,
    size: number,
    onPress: () => void,
  ): React.ReactElement => (
    <Pressable
      onPress={onPress}
      style={{
        width: 44,
        height: 44,
        borderRadius: 22,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Image source={symbolPath(icon)} style={{ width: size, height: size }} />
    </Pressable>
  );

  // --- library ---------------------------------------------------------

  const renderLibrary = (): React.ReactElement => {
    const visible = searchVideos(library, query);
    return (
      <View style={{ flex: 1, backgroundColor: colors.appBody }}>
        <View
          style={{
            height: HEADER_HEIGHT,
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 20,
            paddingRight: 20,
          }}
        >
          <Text
            style={{
              ...typeStyle("title1"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            Video
          </Text>
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textSecondary,
              marginLeft: 12,
              flex: 1,
            }}
          >
            {library.length === 1 ? "1 video" : library.length + " videos"}
          </Text>
          {pillButton("Refresh", () => setLibrary(scanVideos()))}
        </View>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            marginLeft: 20,
            marginRight: 20,
            marginBottom: 12,
            paddingLeft: 12,
            paddingRight: 12,
            height: 40,
            borderRadius: 10,
            backgroundColor: colors.surface,
          }}
        >
          <Image source={glyph("search")} style={{ width: 16, height: 16 }} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search videos"
            style={{
              flex: 1,
              height: 36,
              marginLeft: 8,
              ...typeStyle("body"),
              color: colors.textPrimary,
            }}
          />
          {query !== "" ? (
            <Pressable
              onPress={() => setQuery("")}
              style={{ height: 28, justifyContent: "center", paddingLeft: 8 }}
            >
              <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
                Clear
              </Text>
            </Pressable>
          ) : null}
        </View>
        {visible.length === 0 ? (
          <View
            style={{
              flex: 1,
              justifyContent: "center",
              alignItems: "center",
              paddingLeft: 32,
              paddingRight: 32,
            }}
          >
            <Text
              style={{
                ...typeStyle("title2"),
                fontWeight: "bold",
                color: colors.textPrimary,
                textAlign: "center",
              }}
            >
              {library.length === 0 ? "No videos yet" : "No matches"}
            </Text>
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textSecondary,
                textAlign: "center",
                marginTop: 8,
              }}
            >
              {library.length === 0
                ? "Videos in /data/videos, /data/photos, or /data show up here. " +
                  "You can also open an .mp4, .mov, or .webm from Files or Photos."
                : "Nothing in the library matches that search."}
            </Text>
          </View>
        ) : (
          <ScrollView style={{ flex: 1 }}>
            {visible.map((file) => (
              <Pressable
                key={file.path}
                onPress={() => void openPath(file.path)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingLeft: 20,
                  paddingRight: 20,
                  paddingTop: 8,
                  paddingBottom: 8,
                }}
              >
                <View
                  style={{
                    width: 72,
                    height: 44,
                    borderRadius: 8,
                    backgroundColor: "#111827",
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Image source={symbolPath("play")} style={{ width: 18, height: 18 }} />
                  <Text
                    style={{
                      ...typeStyle("caption1"),
                      color: "#9ca3af",
                      marginTop: 2,
                    }}
                  >
                    {extensionOf(file.name).toUpperCase()}
                  </Text>
                </View>
                <View style={{ flex: 1, marginLeft: 14 }}>
                  <Text
                    style={{
                      ...typeStyle("body"),
                      fontWeight: "600",
                      color: colors.textPrimary,
                    }}
                  >
                    {titleOf(file.name)}
                  </Text>
                  <Text
                    style={{
                      ...typeStyle("callout"),
                      color: colors.textSecondary,
                      marginTop: 2,
                    }}
                  >
                    {file.name + "  ·  " + dirOf(file.path)}
                  </Text>
                </View>
                <Image
                  source={glyph("chevron-right")}
                  style={{ width: 16, height: 16 }}
                />
              </Pressable>
            ))}
          </ScrollView>
        )}
      </View>
    );
  };

  // --- player ----------------------------------------------------------

  const renderPlayer = (): React.ReactElement => {
    const st = status;
    const stageWidth = Math.max(0, surfaceSize.width);
    const stageHeight = Math.max(
      0,
      surfaceSize.height - HEADER_HEIGHT - TRANSPORT_HEIGHT,
    );
    // Contain-fit the picture into the stage from the daemon's
    // real dimensions; resizeMode contain is the backstop.
    let pictureWidth = stageWidth;
    let pictureHeight = stageHeight;
    if (st !== null && st.width > 0 && st.height > 0 && stageWidth > 0) {
      const scale = Math.min(stageWidth / st.width, stageHeight / st.height);
      pictureWidth = Math.floor(st.width * scale);
      pictureHeight = Math.floor(st.height * scale);
    }
    const duration = st === null ? 0 : st.durationSec;
    const position = st === null ? 0 : st.currentTimeSec;
    const fraction = progressFraction(position, duration);
    const barWidth = Math.max(0, stageWidth - PROGRESS_PAD * 2);
    const stateLabel =
      st === null
        ? opening
          ? "Opening…"
          : ""
        : st.buffering
          ? "Buffering…"
          : st.ended
            ? "Ended"
            : st.playing
              ? "Playing"
              : "Paused";
    const meta =
      st === null
        ? ""
        : st.width +
          "×" +
          st.height +
          (st.codec !== "" ? "  ·  " + st.codec.toUpperCase() : "") +
          (st.hasAudio ? "  ·  Sound" : "  ·  No sound");

    return (
      <View style={{ flex: 1, backgroundColor: "#000000" }}>
        <View
          style={{
            height: HEADER_HEIGHT,
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            paddingRight: 16,
          }}
        >
          <Pressable
            onPress={() => void backToLibrary()}
            style={{ height: 36, justifyContent: "center", paddingRight: 12 }}
          >
            <Text style={{ ...typeStyle("body"), fontWeight: "600", color: "#ffffff" }}>
              ‹ Library
            </Text>
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text
              style={{
                ...typeStyle("headline"),
                fontWeight: "600",
                color: "#ffffff",
              }}
            >
              {currentPath === null ? "Video" : titleOf(baseOf(currentPath))}
            </Text>
            {meta !== "" ? (
              <Text style={{ ...typeStyle("callout"), color: "#9ca3af", marginTop: 1 }}>
                {meta}
              </Text>
            ) : null}
          </View>
          <Text style={{ ...typeStyle("body"), color: "#d1d5db" }}>{stateLabel}</Text>
        </View>

        <View
          style={{
            height: stageHeight,
            justifyContent: "center",
            alignItems: "center",
            backgroundColor: "#000000",
          }}
        >
          {st !== null ? (
            <Image
              source={st.liveSource}
              resizeMode="contain"
              style={{ width: pictureWidth, height: pictureHeight }}
            />
          ) : (
            <View
              style={{
                width: Math.min(stageWidth, 520),
                paddingLeft: 24,
                paddingRight: 24,
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: error !== "" ? "#f87171" : "#9ca3af",
                  textAlign: "center",
                }}
              >
                {error !== "" ? error : "Opening…"}
              </Text>
              {error !== "" && currentPath !== null ? (
                <View style={{ marginTop: 16 }}>
                  {pillButton("Try again", () => void openPath(currentPath), {
                    primary: true,
                  })}
                </View>
              ) : null}
            </View>
          )}
          {st !== null && (st.paused || st.ended) ? (
            <Pressable
              onPress={() => void togglePlay()}
              style={{
                position: "absolute",
                width: 76,
                height: 76,
                borderRadius: 38,
                backgroundColor: "#00000088",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Image source={symbolPath("play")} style={{ width: 34, height: 34 }} />
            </Pressable>
          ) : null}
          {st !== null && st.buffering ? (
            <View
              style={{
                position: "absolute",
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 8,
                paddingBottom: 8,
                borderRadius: 16,
                backgroundColor: "#00000088",
              }}
            >
              <Text style={{ ...typeStyle("body"), color: "#ffffff" }}>Buffering…</Text>
            </View>
          ) : null}
        </View>

        <View style={{ height: TRANSPORT_HEIGHT, paddingTop: 6 }}>
          {error !== "" && st !== null ? (
            <Text
              style={{
                ...typeStyle("callout"),
                color: "#f87171",
                textAlign: "center",
                paddingLeft: 20,
                paddingRight: 20,
              }}
            >
              {error}
            </Text>
          ) : note !== "" ? (
            <Text
              style={{
                ...typeStyle("callout"),
                color: "#9ca3af",
                textAlign: "center",
                paddingLeft: 20,
                paddingRight: 20,
              }}
            >
              {note}
            </Text>
          ) : null}
          <Pressable
            onPress={(ev: PressEvent) => {
              const x = ev.nativeEvent.x;
              if (typeof x !== "number" || barWidth <= 0 || duration <= 0) return;
              const f = Math.max(0, Math.min(1, (x - PROGRESS_PAD) / barWidth));
              void seekTo(f * duration);
            }}
            style={{
              height: 24,
              justifyContent: "center",
              paddingLeft: PROGRESS_PAD,
              paddingRight: PROGRESS_PAD,
            }}
          >
            <View
              style={{
                height: 6,
                borderRadius: 3,
                backgroundColor: "#ffffff33",
              }}
            >
              <View
                style={{
                  width: Math.floor(barWidth * fraction),
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: accentResolved.fill,
                }}
              />
            </View>
          </Pressable>
          <View
            style={{
              flexDirection: "row",
              paddingLeft: PROGRESS_PAD,
              paddingRight: PROGRESS_PAD,
            }}
          >
            <Text style={{ ...typeStyle("callout"), color: "#d1d5db", flex: 1 }}>
              {formatTime(position)}
            </Text>
            <Text style={{ ...typeStyle("callout"), color: "#9ca3af" }}>
              {duration > 0
                ? "-" + formatTime(Math.max(0, duration - position))
                : "--:--"}
            </Text>
          </View>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              marginTop: 2,
            }}
          >
            {iconButton("previous", 22, () => step(-1))}
            <Pressable
              onPress={() => seekBy(-SEEK_STEP_SEC)}
              style={{
                width: 52,
                height: 44,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ ...typeStyle("body"), fontWeight: "600", color: "#ffffff" }}>
                -10s
              </Text>
            </Pressable>
            <Pressable
              onPress={() => void togglePlay()}
              style={{
                width: 56,
                height: 56,
                borderRadius: 28,
                backgroundColor: accentResolved.fill,
                justifyContent: "center",
                alignItems: "center",
                marginLeft: 6,
                marginRight: 6,
              }}
            >
              <Image
                source={symbolPath(st !== null && st.playing ? "pause" : "play")}
                style={{ width: 24, height: 24 }}
              />
            </Pressable>
            <Pressable
              onPress={() => seekBy(SEEK_STEP_SEC)}
              style={{
                width: 52,
                height: 44,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ ...typeStyle("body"), fontWeight: "600", color: "#ffffff" }}>
                +10s
              </Text>
            </Pressable>
            {iconButton("next", 22, () => step(1))}
          </View>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              marginTop: 4,
            }}
          >
            <View style={{ marginRight: 10 }}>
              {pillButton("Restart", () => void restart())}
            </View>
            <View style={{ marginRight: 10 }}>
              {pillButton(loop ? "Loop on" : "Loop", toggleLoop, { active: loop })}
            </View>
            <Pressable
              onPress={() => void adjustVolume(-VOLUME_STEP)}
              style={{
                width: 40,
                height: 36,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{ ...typeStyle("title3"), fontWeight: "600", color: "#ffffff" }}
              >
                −
              </Text>
            </Pressable>
            <Image source={symbolPath("volume")} style={{ width: 18, height: 18 }} />
            <Text
              style={{
                ...typeStyle("body"),
                color: "#d1d5db",
                marginLeft: 6,
                width: 36,
              }}
            >
              {volume === null ? "—" : String(volume)}
            </Text>
            <Pressable
              onPress={() => void adjustVolume(VOLUME_STEP)}
              style={{
                width: 40,
                height: 36,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{ ...typeStyle("title3"), fontWeight: "600", color: "#ffffff" }}
              >
                +
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    );
  };

  return view === "player" ? renderPlayer() : renderLibrary();
}
