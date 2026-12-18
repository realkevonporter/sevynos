"use strict";
// SevynOS — expo-audio shim over audiod (the native audio daemon),
// via the RN adapter in v2/rn/renderer/sevyn-audio.js. This file
// keeps the stub-expo-audio.js name because metro.config.js maps
// "expo-audio" to it; it is no longer a stub (2026-12-12 no-audio
// fix: the inert stub silenced Tokrah music, reel/post soundtracks,
// voice notes, and Live gift sounds even with a healthy daemon).
//
// Relative require: same shape stub-expo-video.js uses for
// sevyn-video.js — Metro watches all of v2/, so it resolves in both
// renderer modes.
//
// How it maps onto expo-audio's surface (the parts Tokrah uses —
// GlobalAudioController, InlineAudioController, PostSoundtrackPlayer,
// PostMusicAttachment, ComposerMusicAttachment, MusicClipEditor,
// StudioPreviewBar, LiveAnchoredGiftLayer):
//   * useAudioPlayer(source, {updateInterval}) /
//     createAudioPlayer(source): source is a URI string, {uri}, or
//     null (idle). Remote http(s) URLs and absolute local paths both
//     go to audiod; a finite remote body downloads daemon-side and
//     plays through the file decoders (real duration/seek/pause).
//   * isLoaded flips true asynchronously once a source is accepted
//     (expo load semantics — Tokrah's controllers gate play() on
//     status.isLoaded, so it must arrive as a status change, not be
//     true from the first render or the effect never re-runs). A
//     daemon failure on play() flips it back to false and lands in
//     status.error — never a throw into render/effects.
//   * audiod plays ONE track at a time. The last player to play()
//     owns the daemon; the previous owner reports playing:false and
//     keeps its position, so a later play() on it restarts its
//     source and seeks back. Simultaneous mixes (StudioPreviewBar
//     layers) collapse to the last-started track — a daemon limit,
//     not a shim choice.
//   * play()/pause() are fire-and-forget like expo's; seekTo(sec)
//     returns a Promise. A seek before the daemon owns the track
//     (PostSoundtrackPlayer seeks to startMs, then plays) is stored
//     and applied right after PLAY lands. Pause of the owner is the
//     daemon PAUSE (position freezes); resume is RESUME.
//   * Status is polled from the daemon at updateInterval (default
//     500 ms, expo's default; Tokrah passes 50-200) while this
//     player owns the daemon, which drives currentTime/duration/
//     playing/didJustFinish. didJustFinish latches until the next
//     play/seek/replace so clip-loop effects can observe it.
//     player.loop restarts the track at finish instead.
//   * volume (0..1) / muted map to audiod's software VOLUME level
//     while this player owns the daemon, and are applied on play()
//     otherwise. playbackRate has NO daemon verb (checked
//     sevyn-audio.js, S1 2026-12-18): setting a rate other than 1
//     logs loudly and the reported rate stays 1 — the actual rate —
//     instead of storing/reporting a rate that is not playing.
//     Recording permissions read the manifest `microphone`
//     grant (Sevyn.hasPermission), same as VisionCamera.
//
// Hermes-safe: plain functions and Object.defineProperties, no
// class syntax at all (let alone class extends).
const React = require("react");
const { SevynAudio } = require("../../rn/renderer/sevyn-audio.js");

const DEFAULT_UPDATE_INTERVAL_MS = 500;

function recordingPermission() {
  let granted = false;
  try {
    const host = globalThis.Sevyn;
    granted =
      !!host &&
      typeof host.hasPermission === "function" &&
      host.hasPermission("microphone") === true;
  } catch {
    granted = false;
  }
  return granted
    ? { status: "granted", granted: true, canAskAgain: true }
    : { status: "denied", granted: false, canAskAgain: true };
}

// The player that currently owns audiod's single playback slot.
let activePlayer = null;

function normalizeSource(source) {
  if (source === null || source === undefined || source === "") return { uri: null };
  if (typeof source === "string") return { uri: source };
  if (typeof source === "object" && typeof source.uri === "string" && source.uri)
    return { uri: source.uri };
  return {
    error: "Audio source is not supported on SevynOS (expected a URI string or {uri}).",
  };
}

function sourceKey(source) {
  const normalized = normalizeSource(source);
  if (normalized.error) return "error:" + normalized.error;
  return normalized.uri === null ? "idle" : "uri:" + normalized.uri;
}

function errorInfo(err) {
  return {
    message: err && typeof err.message === "string" ? err.message : String(err),
    code: err && typeof err.code === "string" ? err.code : "audio-error",
  };
}

function clamp01(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

function createAudioPlayer(source, options) {
  const updateInterval =
    options && typeof options.updateInterval === "number" && options.updateInterval > 0
      ? options.updateInterval
      : DEFAULT_UPDATE_INTERVAL_MS;
  const s = {
    uri: null,
    generation: 0,
    released: false,
    isLoaded: false,
    isBuffering: false,
    playing: false,
    desiredPlaying: false,
    currentTime: 0,
    duration: 0,
    didJustFinish: false,
    error: null,
    loop: false,
    muted: false,
    volume: 1,
    playbackRate: 1,
    pendingSeek: null,
    pausedOnDaemon: false,
    listeners: [],
    pollTimer: null,
    pollInFlight: false,
    queue: Promise.resolve(),
  };

  function snapshot() {
    return {
      currentTime: s.currentTime,
      duration: s.duration,
      playing: s.playing,
      isLoaded: s.isLoaded,
      isBuffering: s.isBuffering,
      didJustFinish: s.didJustFinish,
      loop: s.loop,
      muted: s.muted,
      volume: s.volume,
      playbackRate: s.playbackRate,
      playbackRateSupported: false,
      isLive: s.isLoaded && s.duration === 0 && s.playing,
      playbackState: s.error
        ? "error"
        : s.playing
          ? "playing"
          : s.isLoaded
            ? "paused"
            : "idle",
      timeControlStatus: s.playing ? "playing" : "paused",
      reasonForWaitingToPlay: s.isBuffering ? "toMinimizeStalls" : "",
      error: s.error,
    };
  }

  function emit() {
    const status = snapshot();
    for (const listener of s.listeners.slice()) {
      try {
        listener(status);
      } catch {
        /* a listener bug must not break playback */
      }
    }
  }

  function isOwner() {
    return activePlayer === player;
  }

  function stopPolling() {
    if (s.pollTimer !== null) {
      clearInterval(s.pollTimer);
      s.pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    s.pollTimer = setInterval(poll, updateInterval);
    if (s.pollTimer && typeof s.pollTimer.unref === "function") s.pollTimer.unref();
  }

  function applyDaemonStatus(status) {
    const wasPlaying = s.playing;
    s.currentTime =
      typeof status.currentPositionSec === "number"
        ? status.currentPositionSec
        : s.currentTime;
    if (typeof status.durationSec === "number" && status.durationSec > 0)
      s.duration = status.durationSec;
    s.playing = status.playing === true && status.paused !== true;
    s.pausedOnDaemon = status.playing === true && status.paused === true;
    s.isBuffering = false;
    if (s.playing) s.isLoaded = true;
    if (wasPlaying && status.playing !== true && s.desiredPlaying && isOwner()) {
      if (s.loop && !s.released) {
        s.currentTime = 0;
        enqueue(() => startOnDaemon(0));
      } else {
        s.didJustFinish = true;
        s.desiredPlaying = false;
        if (s.duration > 0) s.currentTime = s.duration;
      }
    }
    emit();
  }

  function poll() {
    if (s.pollInFlight || s.released || !isOwner()) return;
    s.pollInFlight = true;
    SevynAudio.status().then(
      (status) => {
        s.pollInFlight = false;
        if (!s.released && isOwner()) applyDaemonStatus(status);
      },
      () => {
        s.pollInFlight = false;
      },
    );
  }

  function fail(err) {
    s.error = errorInfo(err);
    s.isLoaded = false;
    s.isBuffering = false;
    s.playing = false;
    s.desiredPlaying = false;
    s.pausedOnDaemon = false;
    stopPolling();
    if (isOwner()) activePlayer = null;
    emit();
  }

  function enqueue(fn) {
    const run = s.queue.then(fn, fn);
    s.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function applyVolume() {
    const level = s.muted ? 0 : Math.round(s.volume * 100);
    return SevynAudio.setVolume(level).catch(() => undefined);
  }

  function startOnDaemon(resumeAt) {
    const generation = s.generation;
    const previous = activePlayer;
    activePlayer = player;
    if (previous && previous !== player) previous._onOwnershipLost();
    s.isBuffering = true;
    s.error = null;
    emit();
    return SevynAudio.play(s.uri).then(
      (status) => {
        if (s.released || generation !== s.generation) return undefined;
        s.isLoaded = true;
        const seekTo =
          s.pendingSeek !== null ? s.pendingSeek : resumeAt > 0 ? resumeAt : null;
        s.pendingSeek = null;
        const after = () => {
          if (s.released || generation !== s.generation) return undefined;
          if (!s.desiredPlaying) {
            return SevynAudio.pause().then(applyDaemonStatus, () => undefined);
          }
          return applyVolume();
        };
        if (seekTo !== null && seekTo > 0) {
          return SevynAudio.seek(seekTo).then(
            (seekStatus) => {
              applyDaemonStatus(seekStatus);
              return after();
            },
            () => {
              applyDaemonStatus(status);
              return after();
            },
          );
        }
        applyDaemonStatus(status);
        return after();
      },
      (err) => {
        if (!s.released && generation === s.generation) fail(err);
        return undefined;
      },
    );
  }

  function play() {
    if (s.released || s.uri === null) return;
    s.desiredPlaying = true;
    s.didJustFinish = false;
    if (isOwner() && s.pausedOnDaemon) {
      enqueue(() => SevynAudio.resume().then(applyDaemonStatus, (err) => fail(err)));
      startPolling();
      return;
    }
    if (isOwner() && s.playing) return;
    const resumeAt = s.currentTime;
    enqueue(() => startOnDaemon(resumeAt));
    startPolling();
  }

  function pause() {
    s.desiredPlaying = false;
    if (s.released) return;
    if (isOwner()) {
      enqueue(() =>
        SevynAudio.pause().then(applyDaemonStatus, () => {
          s.playing = false;
          s.pausedOnDaemon = false;
          emit();
        }),
      );
    } else if (s.playing) {
      s.playing = false;
      emit();
    }
  }

  function seekTo(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0)
      return Promise.reject(new Error("seekTo requires seconds >= 0"));
    s.didJustFinish = false;
    if (s.released || s.uri === null) return Promise.resolve();
    if (!isOwner() || (!s.playing && !s.pausedOnDaemon)) {
      s.pendingSeek = seconds;
      s.currentTime = seconds;
      emit();
      return Promise.resolve();
    }
    return enqueue(() =>
      SevynAudio.seek(seconds).then(
        (status) => {
          applyDaemonStatus(status);
        },
        (err) => {
          if (!err || err.code !== "out-of-range") throw err;
        },
      ),
    );
  }

  function replace(nextSource) {
    const wasPlaying = s.desiredPlaying;
    load(nextSource);
    if (wasPlaying && s.uri !== null) play();
  }

  function load(nextSource) {
    s.generation++;
    const normalized = normalizeSource(nextSource);
    s.uri = normalized.uri || null;
    s.isLoaded = false;
    s.isBuffering = false;
    s.playing = false;
    s.currentTime = 0;
    s.duration = 0;
    s.didJustFinish = false;
    s.pendingSeek = null;
    s.pausedOnDaemon = false;
    s.error = normalized.error
      ? { message: normalized.error, code: "unsupported-source" }
      : null;
    if (isOwner()) {
      activePlayer = null;
      stopPolling();
      SevynAudio.stop().catch(() => undefined);
    }
    emit();
    if (s.uri !== null && !s.error) {
      const generation = s.generation;
      const timer = setTimeout(() => {
        if (!s.released && generation === s.generation && !s.error) {
          s.isLoaded = true;
          emit();
        }
      }, 0);
      if (timer && typeof timer.unref === "function") timer.unref();
    }
  }

  function remove() {
    if (s.released) return;
    s.released = true;
    s.generation++;
    s.desiredPlaying = false;
    s.playing = false;
    stopPolling();
    if (isOwner()) {
      activePlayer = null;
      SevynAudio.stop().catch(() => undefined);
    }
    emit();
    s.listeners = [];
  }

  const player = {
    play,
    pause,
    seekTo,
    replace,
    remove,
    _onOwnershipLost() {
      s.playing = false;
      s.pausedOnDaemon = false;
      s.isBuffering = false;
      stopPolling();
      emit();
    },
    _subscribe(listener) {
      s.listeners.push(listener);
      return () => {
        s.listeners = s.listeners.filter((l) => l !== listener);
      };
    },
    _snapshot: snapshot,
    addListener(event, listener) {
      if (event !== "playbackStatusUpdate" || typeof listener !== "function")
        return { remove: () => {} };
      const unsubscribe = player._subscribe(listener);
      return { remove: unsubscribe };
    },
  };

  Object.defineProperties(player, {
    currentTime: { enumerable: true, get: () => s.currentTime },
    duration: { enumerable: true, get: () => s.duration },
    playing: { enumerable: true, get: () => s.playing },
    isLoaded: { enumerable: true, get: () => s.isLoaded },
    isBuffering: { enumerable: true, get: () => s.isBuffering },
    loop: {
      enumerable: true,
      get: () => s.loop,
      set: (value) => {
        s.loop = value === true;
      },
    },
    muted: {
      enumerable: true,
      get: () => s.muted,
      set: (value) => {
        s.muted = value === true;
        if (isOwner()) enqueue(applyVolume);
        emit();
      },
    },
    volume: {
      enumerable: true,
      get: () => s.volume,
      set: (value) => {
        s.volume = clamp01(value);
        if (isOwner()) enqueue(applyVolume);
        emit();
      },
    },
    playbackRate: {
      enumerable: true,
      get: () => s.playbackRate,
      set: (value) => {
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return;
        if (value === 1) {
          s.playbackRate = 1;
          return;
        }
        // No audiod rate verb: keep reporting the real rate (1).
        require("./unsupported.js").warnUnsupported(
          "expo-audio playbackRate=" + value + " (no daemon rate verb; playing at 1x)",
        );
        s.playbackRate = 1;
        emit();
      },
    },
  });

  load(source);
  return player;
}

function useAudioPlayer(source, options) {
  const key = sourceKey(source);
  const ref = React.useRef(null);
  if (ref.current === null || ref.current.key !== key) {
    if (ref.current !== null) ref.current.player.remove();
    ref.current = { key, player: createAudioPlayer(source, options) };
  }
  const player = ref.current.player;
  React.useEffect(() => {
    return () => {
      player.remove();
      if (ref.current && ref.current.player === player) ref.current = null;
    };
  }, [player]);
  return player;
}

function useAudioPlayerStatus(player) {
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!player || typeof player._subscribe !== "function") return undefined;
    return player._subscribe(() => setTick((tick) => tick + 1));
  }, [player]);
  if (!player || typeof player._snapshot !== "function") {
    return {
      currentTime: 0,
      duration: 0,
      playing: false,
      isLoaded: false,
      isBuffering: false,
      didJustFinish: false,
      loop: false,
      muted: false,
      volume: 1,
      playbackRate: 1,
      isLive: false,
      playbackState: "idle",
      timeControlStatus: "paused",
      reasonForWaitingToPlay: "",
      error: null,
    };
  }
  return player._snapshot();
}

// Recording: inert (no mic-capture-to-file path on SevynOS yet;
// permissions report denied so Tokrah takes its no-record path).
function useAudioRecorder() {
  const ref = React.useRef(null);
  if (ref.current === null) {
    ref.current = {
      uri: null,
      record: () => {},
      pause: () => {},
      stop: () => Promise.resolve(),
      prepareToRecordAsync: () =>
        Promise.reject(new Error("Recording is not available on SevynOS yet.")),
      getStatus: () => ({
        isRecording: false,
        durationMillis: 0,
        url: null,
        canRecord: false,
        mediaServicesDidReset: false,
      }),
    };
  }
  return ref.current;
}

function useAudioRecorderState() {
  return {
    isRecording: false,
    durationMillis: 0,
    url: null,
    canRecord: false,
    mediaServicesDidReset: false,
    metering: undefined,
  };
}

const RecordingPresets = {
  HIGH_QUALITY: {
    extension: ".m4a",
    sampleRate: 44100,
    numberOfChannels: 2,
    bitRate: 128000,
  },
  LOW_QUALITY: {
    extension: ".m4a",
    sampleRate: 22050,
    numberOfChannels: 1,
    bitRate: 64000,
  },
};

module.exports = {
  createAudioPlayer,
  useAudioPlayer,
  useAudioPlayerStatus,
  useAudioRecorder,
  useAudioRecorderState,
  RecordingPresets,
  setAudioModeAsync: () => Promise.resolve(),
  setIsAudioActiveAsync: () => Promise.resolve(),
  requestNotificationPermissionsAsync: () =>
    Promise.resolve({ status: "denied", granted: false, canAskAgain: false }),
  getNotificationPermissionsAsync: () =>
    Promise.resolve({ status: "denied", granted: false, canAskAgain: false }),
  requestRecordingPermissionsAsync: () => Promise.resolve(recordingPermission()),
  getRecordingPermissionsAsync: () => Promise.resolve(recordingPermission()),
  AudioModule: {},
};
