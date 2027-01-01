"use strict";
// SevynOS — expo-video shim over videod (the native video daemon),
// via the RN adapter in v2/rn/renderer/sevyn-video.js. This file
// keeps the stub-expo-video.js name because metro.config.js maps
// "expo-video" to it; it is no longer a stub.
//
// Relative require: this shim lives in v2/tokrah/shim/, the adapter
// in v2/rn/renderer/ — "../../rn/renderer/sevyn-video.js", the same
// shape react-native.js uses for sevyn-renderer.js. Metro watches
// all of v2/ (watchFolders in metro.config.js), so the relative
// path resolves in both renderer modes; no alias is needed.
//
// How it maps onto expo-video's surface (the parts Tokrah uses —
// TokrahVideo, useSharedReelPlayers, LiveGiftStageScene,
// FullscreenMediaEditor, cover-frame):
//   * createVideoPlayer(source) / useVideoPlayer(source, setup):
//     opening starts immediately (expo semantics); setup runs
//     synchronously right after creation, so loop / muted /
//     currentTime set there are pending state the load applies.
//     useVideoPlayer releases on unmount and creates a NEW player
//     when the source changes (expo's hook keys on the source).
//   * VideoView: the Fabric Image painting "video:live:<id>" once
//     the daemon has the video open, a black placeholder before
//     that (and after release/error-with-no-frame). contentFit
//     maps to resizeMode (cover/contain/fill->stretch).
//   * Player verbs are serialized through one promise queue per
//     player: open -> (setMuted) -> seek/play/... in call order,
//     so a play() issued while the open is still in flight waits
//     for the id instead of failing, and never races a replace.
//   * Muted defaults false (expo default, daemon default). A muted
//     (or volume=0) setter that lands before the open completes —
//     TokrahVideo's play effect runs BEFORE its mute effect — is
//     applied with SETMUTE after open and before any queued play
//     executes, so a muted feed video never blasts a frame of
//     audio. If the mute cannot be applied/confirmed, the player
//     fails closed into status "error" instead of playing loud.
//   * Position/duration/playing come from the daemon: status is
//     polled every 500 ms while a video is open, which drives
//     timeUpdate (when timeUpdateEventInterval > 0, expo's rule),
//     playingChange, playToEnd, and loop restart (seek 0 + play).
//   * Daemon failures (open-failed, unsupported-codec,
//     too-many-videos at the 4-video max, no-such-video, host
//     unavailable) land in status "error" + a statusChange event
//     carrying {message, code} — never a throw into render/effects.
//     replace()/replaceAsync() is the retry path out of error.
//   * Slot manager: videod caps at 4 open videos, but a feed
//     mounts far more players than that. Players beyond the cap
//     queue in status "loading" instead of erroring, and promote
//     as slots free (release/remove/error) — a queued player that
//     wants to play (the visible card) promotes ahead of queued
//     preloads, and preempts the oldest idle holder (a paused
//     preload that never releases while its cell stays mounted:
//     Tokrah's preload set only grows, so without preemption the
//     first four preloads squat every slot and every later
//     visible video queues forever — GF65 2027-01-01). The
//     evicted player stops its daemon video, re-queues its load
//     (position preserved), and reopens when a slot frees or it
//     is played (preempting another idle holder in turn).
//     Transient
//     open failures (too-many-videos from a holder outside this
//     shim, open-failed, video-unavailable) retry with backoff;
//     play() on a transiently-errored player retries the load.
//     fail() always stops the daemon video and frees the slot —
//     an errored player never squats on one. A transient STATUS
//     poll failure likewise does not kill a playing video: polls
//     tolerate a few consecutive transient errors before failing.
//   * First frame: VideoView paints the live source (and fires
//     onFirstFrameRender) only once the daemon reports frames>0;
//     before that it paints the poster (props.poster, or the
//     source's poster/metadata.artwork) over the black placeholder,
//     so a thumbnail overlay never uncovers a black segment.
//   * No host verb exists for partial volume (except 0 == muted,
//     above), playbackRate, or thumbnails (checked sevyn-video.js,
//     S1 2026-12-18): a rate other than 1 logs loudly and the
//     reported rate stays 1 (the actual rate); a partial volume
//     logs loudly and snaps to the real gain state (0 muted / 1
//     full) instead of reporting a gain the daemon is not applying.
//     generateThumbnailsAsync rejects so callers take their
//     no-frame path instead of waiting forever.
//
// Hermes-safe: plain functions and Object.defineProperties, no
// class syntax at all (let alone class extends).
const React = require("react");
// Fabric (Tokrah launch, throw #10): render the vendored
// components, not raw host strings — the Fabric view-config
// registry only knows RCTView/RCTImage/... (registered by the
// vendored NativeComponents), so createElement("View") throws
// "View config getter callback for component `View` must be a
// function". Bare "react-native" resolves per-mode (vendored
// 0.88.1 in Fabric, the shim in reconciler mode), so this stays
// correct in both. The live picture paints in Fabric mode, where
// the host Image manager maps "video:live:<id>" to the videod
// frame segment; the reconciler shim's Image has no live-source
// path and keeps the placeholder.
const { View, Image } = require("react-native");
const { SevynVideo } = require("../../rn/renderer/sevyn-video.js");

const POLL_MS = 500;

// --- slot manager -------------------------------------------------
// videod's hard cap. Players that cannot get a slot wait FIFO;
// promotion is driven by releaseSlot() below.
const MAX_VIDEO_SLOTS = 4;
let videoSlotsInUse = 0;
const videoSlotWaiters = [];
// Slot holders, for idle preemption: a player that wants to play
// but cannot get a slot evicts the oldest holder that is neither
// playing nor wanting to play (see the slot-manager note above).
const videoSlotHolders = new Set();
let videoSlotGrantSeq = 0;
function evictIdleSlotHolder(except) {
  let victim = null;
  for (const holder of videoSlotHolders) {
    if (holder === except || !holder.canEvict()) continue;
    if (victim === null || holder.seq < victim.seq) victim = holder;
  }
  if (victim === null) return false;
  victim.evict();
  return true;
}
function promoteVideoSlotWaiters() {
  while (videoSlotsInUse < MAX_VIDEO_SLOTS && videoSlotWaiters.length > 0) {
    // A waiter that wants to play (the visible card) promotes
    // ahead of queued preloads; FIFO within each class.
    let index = videoSlotWaiters.findIndex((w) => !w.cancelled && w.urgent);
    if (index < 0) index = 0;
    const waiter = videoSlotWaiters.splice(index, 1)[0];
    if (waiter.cancelled) continue;
    videoSlotsInUse++;
    waiter.grant();
  }
}
const TRANSIENT_CODES = {
  "too-many-videos": true,
  "open-failed": true,
  "video-unavailable": true,
};
const OPEN_RETRY_DELAYS_MS = [400, 1200];
function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === "function") timer.unref();
  });
}

const CONTENT_FIT_TO_RESIZE_MODE = {
  cover: "cover",
  contain: "contain",
  fill: "stretch",
};

// expo-video source forms Tokrah passes: a URI string or null.
// {uri} objects are accepted too (headers/metadata/drm are dropped
// — videod takes a bare URI). A numeric asset id / {assetId} has no
// file videod could open, so it is an error source, not a silent
// black rectangle. Returns {uri} | {uri:null} (idle) | {error}.
function normalizeSource(source) {
  if (source === null || source === undefined || source === "") return { uri: null };
  if (typeof source === "string") return { uri: source, poster: null };
  if (typeof source === "object" && typeof source.uri === "string" && source.uri) {
    const metadata = source.metadata || {};
    const poster = source.poster || metadata.artwork || metadata.poster;
    return { uri: source.uri, poster: typeof poster === "string" ? poster : null };
  }
  return {
    error: "Video source is not supported on SevynOS (expected a URI string or {uri}).",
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
    code: err && typeof err.code === "string" ? err.code : "video-error",
  };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function createVideoPlayer(source) {
  const s = {
    source: null, // normalized {uri} currently loaded/loading
    id: null, // videod id while open
    generation: 0, // bumped by replace/remove/release; stale loads stop
    released: false,
    status: "idle", // idle | loading | readyToPlay | error
    error: null, // {message, code} while status === "error"
    desiredPlaying: false,
    playing: false, // daemon-confirmed
    playPending: false,
    seekSeq: 0, // only the latest queued seek executes
    currentTime: 0,
    duration: 0,
    width: 0,
    height: 0,
    hasAudio: false,
    codec: "",
    ended: false,
    loop: false,
    muted: false,
    volume: 1,
    playbackRate: 1,
    timeUpdateEventInterval: 0,
    frames: 0, // daemon-reported frames rendered for the current id
    firstFrameReady: false, // frames>0 seen; gates VideoView paint
    poster: null, // source poster/artwork URI, painted pre-first-frame
    slotHeld: false, // this player owns one of the 4 daemon slots
    slotWaiter: null, // pending FIFO slot request, if queued
    evicting: false, // an idle-preemption stop/requeue is in flight
    resumeSeek: 0, // position to restore after an eviction reload
    appliedMuted: false, // daemon-confirmed mute for the current id
    muteOpPending: false,
    listeners: {}, // event -> [listener]
    viewListeners: [], // VideoView re-render ticks
    pollTimer: null,
    pollInFlight: false,
    pollFailures: 0, // consecutive transient STATUS failures
    lastTimeUpdateAt: 0,
    queue: Promise.resolve(),
  };

  function effectiveMuted() {
    return s.muted || s.volume === 0;
  }

  // Acquire one of the 4 daemon slots, queueing FIFO when full.
  // Resolves true when granted (slotHeld set); a cancelled wait
  // (release while queued) resolves false. A player that already
  // holds a slot (replace) keeps it — no re-queue, no starvation
  // of its own next source.
  // This player's slot-holder record (idle preemption). evict()
  // runs on this player's own queue, so it serializes against its
  // load/play/pause ops; beginLoad/enqueue/setStatus/stopPolling
  // are hoisted function declarations in this scope.
  const holderRecord = {
    seq: 0,
    canEvict() {
      return (
        !s.released &&
        !s.evicting &&
        s.slotHeld &&
        s.id !== null &&
        s.status === "readyToPlay" &&
        !s.desiredPlaying &&
        !s.playing &&
        s.source !== null
      );
    },
    evict() {
      if (!holderRecord.canEvict()) return;
      s.evicting = true;
      const generation = s.generation;
      enqueue(async () => {
        s.evicting = false;
        if (s.generation !== generation || !holderRecord.canEvict()) {
          // Replaced, released, or play was requested meanwhile:
          // this holder keeps its slot; offer the urgent waiter
          // another idle holder instead of starving it.
          evictIdleSlotHolder(holderRecord);
          return;
        }
        const resumeAt = s.currentTime;
        const uri = s.source.uri;
        const poster = s.poster;
        const id = s.id;
        s.id = null;
        stopPolling();
        s.frames = 0;
        s.firstFrameReady = false;
        setStatus("loading");
        notifyViews();
        try {
          await SevynVideo.stop(id);
        } catch {
          // A dead daemon video still frees the slot below.
        }
        if (s.released) {
          releaseSlot();
          return;
        }
        // Free the slot BEFORE re-queueing this load, so the
        // urgent waiter promotes ahead of the evicted reload.
        releaseSlot();
        s.resumeSeek = resumeAt > 0 ? resumeAt : 0;
        beginLoad({ uri, poster }).catch(() => {});
      });
    },
  };

  function noteSlotGranted() {
    s.slotHeld = true;
    holderRecord.seq = ++videoSlotGrantSeq;
    videoSlotHolders.add(holderRecord);
  }

  function acquireSlot() {
    if (s.slotHeld) return Promise.resolve(true);
    if (videoSlotsInUse < MAX_VIDEO_SLOTS && videoSlotWaiters.length === 0) {
      videoSlotsInUse++;
      noteSlotGranted();
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const waiter = {
        cancelled: false,
        urgent: s.desiredPlaying,
        grant() {
          if (s.slotWaiter === waiter) s.slotWaiter = null;
          noteSlotGranted();
          resolve(true);
        },
        cancel() {
          waiter.cancelled = true;
          if (s.slotWaiter === waiter) s.slotWaiter = null;
          resolve(false);
        },
      };
      s.slotWaiter = waiter;
      videoSlotWaiters.push(waiter);
      // A player that wants to play must not queue behind idle
      // preload holders that may never release (mounted cells).
      if (waiter.urgent) evictIdleSlotHolder(holderRecord);
    });
  }

  function cancelSlotWait() {
    if (s.slotWaiter !== null) s.slotWaiter.cancel();
  }

  // Free this player's slot (if any) and promote the FIFO head.
  // Callers stop the daemon video first (or chain this after the
  // stop) so the promoted player's open does not race the cap.
  function releaseSlot() {
    cancelSlotWait();
    if (!s.slotHeld) return;
    s.slotHeld = false;
    videoSlotHolders.delete(holderRecord);
    videoSlotsInUse--;
    promoteVideoSlotWaiters();
  }

  function emit(event, payload) {
    const list = s.listeners[event];
    if (!list || list.length === 0) return;
    // Copy: a listener may unsubscribe (or release) while emitting.
    for (const listener of list.slice()) {
      try {
        listener(payload);
      } catch (err) {
        // A throwing listener must not break the poll loop or the
        // op queue; surface it the way RN surfaces JS errors.
        if (typeof console !== "undefined" && console.error)
          console.error("[expo-video] " + event + " listener threw", err);
      }
    }
  }

  function notifyViews() {
    for (const listener of s.viewListeners.slice()) {
      try {
        listener();
      } catch {
        // A dead view's tick is not the player's problem.
      }
    }
  }

  function setStatus(next, error) {
    const oldStatus = s.status;
    s.status = next;
    s.error = next === "error" ? error || { message: "Video error." } : null;
    if (oldStatus !== next) {
      emit("statusChange", {
        status: next,
        oldStatus,
        error: s.error || undefined,
      });
    }
    notifyViews();
  }

  function setPlaying(next) {
    if (s.playing === next) return;
    const oldIsPlaying = s.playing;
    s.playing = next;
    emit("playingChange", { isPlaying: next, oldIsPlaying });
    notifyViews();
  }

  function emitTimeUpdate(force) {
    if (!(s.timeUpdateEventInterval > 0)) return;
    const now = Date.now();
    if (!force && now - s.lastTimeUpdateAt < s.timeUpdateEventInterval * 1000 - 50)
      return;
    s.lastTimeUpdateAt = now;
    emit("timeUpdate", {
      currentTime: s.currentTime,
      currentLiveTimestamp: null,
      currentOffsetFromLive: null,
      bufferedPosition: s.currentTime,
    });
  }

  function enqueue(op) {
    const run = () => op();
    const result = s.queue.then(run, run);
    // The chain itself never stays rejected: one failed op (a
    // replaceAsync the caller catches) must not poison later verbs.
    s.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  function stopPolling() {
    if (s.pollTimer !== null) {
      clearInterval(s.pollTimer);
      s.pollTimer = null;
    }
  }

  function startPolling() {
    if (s.pollTimer !== null || s.released || s.id === null) return;
    s.pollTimer = setInterval(poll, POLL_MS);
    // Node (tests): a poll timer must not hold the process open.
    // Hermes/RN timers are numbers without unref — guard it.
    if (s.pollTimer && typeof s.pollTimer.unref === "function") s.pollTimer.unref();
  }

  function poll() {
    if (s.pollInFlight || s.released || s.id === null) return;
    const id = s.id;
    const generation = s.generation;
    s.pollInFlight = true;
    SevynVideo.status(id).then(
      (st) => {
        s.pollInFlight = false;
        s.pollFailures = 0;
        if (s.released || s.generation !== generation || s.id !== id) return;
        applyStatus(st);
        emitTimeUpdate(false);
      },
      (err) => {
        s.pollInFlight = false;
        if (s.released || s.generation !== generation || s.id !== id) return;
        // A transient poll failure (daemon busy, one slow reply)
        // must not kill a playing video: tolerate a few in a row
        // (~2 s) before failing. Permanent errors fail at once.
        s.pollFailures++;
        if (TRANSIENT_CODES[errorInfo(err).code] && s.pollFailures < 4) return;
        fail(err);
      },
    );
  }

  // Fold one daemon status into player state + events. The daemon
  // is the only clock: currentTime/duration/playing are copied,
  // never extrapolated here.
  function applyStatus(st) {
    if (typeof st.durationSec === "number" && st.durationSec > 0)
      s.duration = st.durationSec;
    if (st.width > 0) s.width = st.width;
    if (st.height > 0) s.height = st.height;
    s.hasAudio = st.hasAudio === true;
    if (st.codec) s.codec = st.codec;
    if (typeof st.frames === "number" && st.frames > 0) s.frames = st.frames;
    // A positive position also proves frames rendered, for a
    // daemon reply that omits the counter.
    if (s.frames > 0 || st.currentTimeSec > 0) s.firstFrameReady = true;
    s.appliedMuted = st.muted === true;
    if (st.state === "ended") {
      s.currentTime =
        s.duration > 0 ? s.duration : Math.max(s.currentTime, st.currentTimeSec);
      handleEnded();
      return;
    }
    s.currentTime = st.currentTimeSec;
    if (st.state === "playing" || st.state === "buffering") {
      s.ended = false;
      setPlaying(true);
    } else if (st.state === "paused" || st.state === "opened") {
      // A queued play has not reached the daemon yet; its reply
      // will flip playing. Only a confirmed-playing player that
      // the daemon now reports paused flips back here.
      if (s.playing && !s.playPending) setPlaying(false);
    }
    notifyViews();
  }

  function handleEnded() {
    if (s.ended) {
      // Re-polled ended while a loop restart is still queued:
      // stay "playing" through the restart, no flicker.
      if (!(s.loop && s.desiredPlaying)) setPlaying(false);
      return;
    }
    const wasPlaying = s.playing || s.desiredPlaying;
    s.ended = true;
    if (!wasPlaying) {
      // Seeked to the end while paused: no playToEnd (expo fires
      // it for playback reaching the end, not for a scrub).
      setPlaying(false);
      notifyViews();
      return;
    }
    // Final position first: playToEnd handlers (TokrahVideo)
    // confirm the end from player.currentTime/duration and must
    // still see the end position, not a loop-reset 0.
    emitTimeUpdate(true);
    emit("playToEnd", undefined);
    if (s.loop && s.desiredPlaying && !s.released) {
      // expo owns looping when loop is set: restart without a
      // playingChange flicker. The restart op re-checks mute
      // before play, like every play path.
      s.currentTime = 0;
      enqueueRestart();
    } else {
      s.desiredPlaying = false;
      setPlaying(false);
    }
    notifyViews();
  }

  function fail(err) {
    const info = errorInfo(err);
    // Loud, not silent: a dead video must leave its reason in the
    // app log (code + message + source path, query stripped so a
    // signed URL never lands in a log).
    if (typeof console !== "undefined" && console.error)
      console.error(
        "[expo-video] playback failed",
        info.code,
        info.message,
        s.source ? String(s.source.uri).split("?")[0].slice(0, 160) : "",
      );
    s.desiredPlaying = false;
    setPlaying(false);
    stopPolling();
    const id = s.id;
    s.id = null;
    s.frames = 0;
    s.firstFrameReady = false;
    setStatus("error", info);
    // An errored player never squats on a daemon slot: stop the
    // video (if one is open) and free the slot for the FIFO head,
    // chained after the stop so promotion cannot race the cap.
    if (id !== null) {
      // Generation guard: a play()/replace() retry that starts
      // before the stop lands owns the slot now — freeing it here
      // would undercount and over-promote the FIFO queue. The
      // newer load releases it on its own error/remove path.
      const generation = s.generation;
      const freeIfStillMine = () => {
        if (s.generation === generation) releaseSlot();
      };
      SevynVideo.stop(id).then(freeIfStillMine, freeIfStillMine);
    } else {
      releaseSlot();
    }
  }

  // Apply the current effective mute to the open video if the
  // daemon has not confirmed it. Runs only inside queue ops, so
  // it is serialized against open/play/replace. Throws (failing
  // the caller closed) when the daemon does not confirm.
  async function applyMutedIfNeeded() {
    if (s.id === null) return;
    const wanted = effectiveMuted();
    if (s.appliedMuted === wanted) return;
    const st = await SevynVideo.setMuted(s.id, wanted);
    s.appliedMuted = st.muted === true;
    if (s.appliedMuted !== wanted) {
      const err = new Error(
        wanted
          ? "Video service did not confirm mute; refusing to play unmuted."
          : "Video service did not confirm unmute.",
      );
      err.code = "mute-not-applied";
      throw err;
    }
  }

  function queueApplyMuted() {
    if (s.released || s.muteOpPending) return;
    // Before open completes there is nothing to call yet: the load
    // op (and any queued play) reads the latest effective mute at
    // execution time and applies it before play. Queueing here
    // too is harmless — it lands behind the load and no-ops if
    // the load already applied it — and it covers the already-open
    // case, which is the one that needs a host call now.
    s.muteOpPending = true;
    enqueue(async () => {
      s.muteOpPending = false;
      if (s.released || s.id === null || s.status === "error") return;
      try {
        await applyMutedIfNeeded();
      } catch (err) {
        // Cannot mute a playing/open video: fail closed rather
        // than keep sounding. fail() stops the video and frees
        // the slot; replace()/play() is the retry path.
        fail(err);
      }
    });
  }

  // One load: stop the previous video (frees its daemon slot
  // before the next open counts against the 4-video max), open
  // the new source, apply any pending mute, then go ready.
  // Resolves when ready (or idle for a null source); rejects with
  // the daemon error after landing in status "error", which is
  // replaceAsync's contract. Stale generations resolve quietly.
  function enqueueLoad(normalized, generation) {
    return enqueue(async () => {
      const oldId = s.id;
      s.id = null;
      stopPolling();
      if (oldId !== null) {
        try {
          await SevynVideo.stop(oldId);
        } catch {
          // A dead previous video must not block the new source.
        }
      }
      if (s.released || s.generation !== generation) {
        // A newer load owns the slot now (replace retains it);
        // only a released player frees it here.
        if (s.released) releaseSlot();
        return;
      }
      if (normalized.error) {
        const err = new Error(normalized.error);
        err.code = "unsupported-source";
        fail(err);
        throw err;
      }
      if (normalized.uri === null) {
        releaseSlot();
        setStatus("idle");
        return;
      }
      // Queue for a daemon slot instead of erroring at the cap:
      // a feed mounts more players than videod can open, and the
      // overflow used to blacken permanently (2026-12-12 GF65).
      const granted = await acquireSlot();
      if (!granted || s.released || s.generation !== generation) {
        if (s.released) releaseSlot();
        return;
      }
      let st;
      for (let attempt = 0; ; attempt++) {
        try {
          st = await SevynVideo.open(normalized.uri);
          break;
        } catch (err) {
          if (s.released || s.generation !== generation) {
            if (s.released) releaseSlot();
            return;
          }
          const info = errorInfo(err);
          if (TRANSIENT_CODES[info.code] && attempt < OPEN_RETRY_DELAYS_MS.length) {
            // too-many-videos here means a holder outside this
            // shim (the Video app); open-failed/video-unavailable
            // may be a daemon still starting. Back off and retry
            // in the same slot instead of erroring the card.
            await delay(OPEN_RETRY_DELAYS_MS[attempt]);
            if (s.released || s.generation !== generation) {
              if (s.released) releaseSlot();
              return;
            }
            continue;
          }
          fail(err);
          throw err;
        }
      }
      if (s.released || s.generation !== generation) {
        // Released/replaced while opening: stop the video we just
        // opened, or it leaks against the daemon max. The slot
        // itself transfers to the newer load on replace; only a
        // released player frees it.
        try {
          await SevynVideo.stop(st.id);
        } catch {
          // Nothing else can be done with a dead daemon.
        }
        if (s.released) releaseSlot();
        return;
      }
      s.id = st.id;
      s.frames = typeof st.frames === "number" ? st.frames : 0;
      s.firstFrameReady = s.frames > 0;
      s.duration = st.durationSec;
      s.width = st.width;
      s.height = st.height;
      s.hasAudio = st.hasAudio === true;
      s.codec = st.codec || "";
      s.appliedMuted = st.muted === true;
      // Mute before ready, and therefore before any queued play:
      // the blast-avoidance ordering. A failure here stops the
      // video and errors instead of playing loud.
      try {
        await applyMutedIfNeeded();
      } catch (err) {
        // fail() stops the video and frees the slot.
        fail(err);
        throw err;
      }
      if (s.released || s.generation !== generation) return;
      // Eviction reload: restore the position the evicted player
      // was paused at, before ready (and before any queued play).
      if (s.resumeSeek > 0) {
        const target = s.resumeSeek;
        s.resumeSeek = 0;
        try {
          const st = await SevynVideo.seek(s.id, target);
          if (!s.released && s.generation === generation) applyStatus(st);
        } catch {
          // A failed resume seek plays from 0; not a dead player.
        }
        if (s.released || s.generation !== generation) return;
      }
      emit("sourceLoad", {
        videoSource: { uri: normalized.uri },
        duration: s.duration,
        availableVideoTracks:
          s.width > 0 ? [{ id: "0", width: s.width, height: s.height, bitrate: 0 }] : [],
        availableAudioTracks: s.hasAudio ? [{ id: "0", language: "" }] : [],
        availableSubtitleTracks: [],
      });
      setStatus("readyToPlay");
      startPolling();
      notifyViews();
    });
  }

  function beginLoad(normalized) {
    const generation = ++s.generation;
    s.source = normalized.uri ? { uri: normalized.uri } : null;
    s.poster = normalized.poster || null;
    s.frames = 0;
    s.firstFrameReady = false;
    s.currentTime = 0;
    s.duration = 0;
    s.ended = false;
    s.appliedMuted = false;
    setStatus(normalized.uri || normalized.error ? "loading" : "idle");
    notifyViews();
    return enqueueLoad(normalized, generation);
  }

  function enqueuePlay() {
    if (s.playPending) return;
    s.playPending = true;
    enqueue(async () => {
      s.playPending = false;
      // Latest intent wins: play->pause->play while the open was
      // in flight still plays (this op reads desiredPlaying now,
      // not the intent captured when it was queued).
      if (s.released || !s.desiredPlaying) return;
      if (s.id === null || s.status === "error") return;
      try {
        // Re-check mute at execution time: a muted/volume setter
        // that landed after play() was called (TokrahVideo's
        // effect order) still wins over the queued play.
        await applyMutedIfNeeded();
        if (s.released || !s.desiredPlaying) return;
        if (s.ended) {
          await SevynVideo.seek(s.id, 0);
          s.ended = false;
          s.currentTime = 0;
        }
        const st = await SevynVideo.play(s.id);
        if (!s.released) applyStatus(st);
      } catch (err) {
        if (!s.released) fail(err);
      }
    });
  }

  function enqueueRestart() {
    enqueue(async () => {
      if (s.released || !s.desiredPlaying || s.id === null) return;
      try {
        await applyMutedIfNeeded();
        await SevynVideo.seek(s.id, 0);
        s.ended = false;
        s.currentTime = 0;
        if (s.released || !s.desiredPlaying) return;
        const st = await SevynVideo.play(s.id);
        if (!s.released) applyStatus(st);
      } catch (err) {
        if (!s.released) fail(err);
      }
    });
  }

  const player = {
    play() {
      if (s.released || s.source === null) return;
      if (s.status === "error") {
        // A transient failure is not terminal: play() retries the
        // load (the feed re-issues play when a card scrolls back
        // into view). Permanent errors stay errored.
        if (!s.error || !TRANSIENT_CODES[s.error.code]) return;
        s.desiredPlaying = true;
        beginLoad({ uri: s.source.uri, poster: s.poster }).catch(() => {});
        enqueuePlay();
        return;
      }
      s.desiredPlaying = true;
      if (s.slotWaiter !== null) {
        s.slotWaiter.urgent = true;
        evictIdleSlotHolder(holderRecord);
      }
      if (s.playing && !s.ended) return;
      enqueuePlay();
    },
    pause() {
      if (s.released) return;
      s.desiredPlaying = false;
      if (!s.playing && !s.playPending) return;
      enqueue(async () => {
        if (s.released || s.desiredPlaying) return;
        if (s.id === null) {
          setPlaying(false);
          return;
        }
        try {
          const st = await SevynVideo.pause(s.id);
          if (!s.released) applyStatus(st);
        } catch (err) {
          if (!s.released) fail(err);
        }
      });
    },
    seekTo(seconds) {
      if (s.released || typeof seconds !== "number" || !Number.isFinite(seconds))
        return Promise.resolve();
      const target =
        s.duration > 0 ? clamp(seconds, 0, s.duration) : Math.max(0, seconds);
      // Optimistic position: setup-time seeks (before first frame)
      // and scrubbing read currentTime back immediately; the
      // daemon reply confirms it. A seek away from the end clears
      // ended so play() does not restart from 0.
      s.currentTime = target;
      if (s.duration === 0 || target < s.duration) s.ended = false;
      const seekSeq = ++s.seekSeq;
      return enqueue(async () => {
        if (s.released || s.seekSeq !== seekSeq) return;
        if (s.id === null || s.status === "error") return;
        const clamped = s.duration > 0 ? clamp(target, 0, s.duration) : target;
        try {
          const st = await SevynVideo.seek(s.id, clamped);
          if (s.released || s.seekSeq !== seekSeq) return;
          applyStatus(st);
          emitTimeUpdate(true);
        } catch (err) {
          if (s.released) return;
          // A rejected seek position is not a dead player; resync
          // from the daemon on the next poll. Anything else is.
          if (!err || err.code !== "bad-argument") fail(err);
        }
      });
    },
    seekBy(seconds) {
      if (typeof seconds !== "number" || !Number.isFinite(seconds)) return;
      player.seekTo(s.currentTime + seconds);
    },
    replay() {
      if (s.released || s.source === null) return;
      s.ended = false;
      player.seekTo(0);
      player.play();
    },
    replace(nextSource) {
      // Fire-and-forget form: failures land in status "error".
      player.replaceAsync(nextSource).catch(() => {});
    },
    replaceAsync(nextSource) {
      if (s.released) return Promise.reject(new Error("Player is released."));
      s.resumeSeek = 0;
      const normalized = normalizeSource(nextSource);
      const oldSource = s.source;
      const wasDesired = s.desiredPlaying;
      const loaded = beginLoad(normalized);
      emit("sourceChange", {
        source: normalized.uri ? { uri: normalized.uri } : null,
        oldSource: oldSource || undefined,
      });
      // Preserve play intent across the swap (retry-while-should-
      // play, carousel source change): the play op queues behind
      // the load and no-ops if the load errored.
      if (!normalized.uri) s.desiredPlaying = false;
      else if (wasDesired) enqueuePlay();
      return loaded.then(() => undefined);
    },
    remove() {
      if (s.released) return Promise.resolve();
      s.resumeSeek = 0;
      s.desiredPlaying = false;
      setPlaying(false);
      const loaded = beginLoad({ uri: null });
      return loaded.then(
        () => undefined,
        () => undefined,
      );
    },
    release() {
      if (s.released) return Promise.resolve();
      s.resumeSeek = 0;
      s.released = true;
      s.generation++;
      s.desiredPlaying = false;
      stopPolling();
      setPlaying(false);
      cancelSlotWait();
      const id = s.id;
      s.id = null;
      s.frames = 0;
      s.firstFrameReady = false;
      notifyViews();
      if (id === null) {
        // No open video. If a load is still in flight it owns the
        // slot and frees it when it lands (released checks in
        // enqueueLoad); if nothing is in flight, free it now.
        if (s.status !== "loading") releaseSlot();
        return Promise.resolve();
      }
      // Queued behind any in-flight op; queued play/pause/seek ops
      // see released and skip, so this stop is what frees the slot.
      // A load still in flight stops its own id when it lands.
      return enqueue(async () => {
        try {
          await SevynVideo.stop(id);
        } catch {
          // Releasing a dead video is still released.
        }
        releaseSlot();
      });
    },
    addListener(event, listener) {
      if (typeof listener !== "function")
        throw new TypeError("addListener requires a listener function.");
      if (!s.listeners[event]) s.listeners[event] = [];
      s.listeners[event].push(listener);
      let removed = false;
      return {
        remove() {
          if (removed) return;
          removed = true;
          player.removeListener(event, listener);
        },
      };
    },
    removeListener(event, listener) {
      const list = s.listeners[event];
      if (!list) return;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
    removeAllListeners(event) {
      if (event === undefined) s.listeners = {};
      else delete s.listeners[event];
    },
    generateThumbnailsAsync() {
      return Promise.reject(new Error("Video thumbnails are not supported on SevynOS."));
    },
  };

  Object.defineProperties(player, {
    playing: {
      enumerable: true,
      get() {
        // Confirmed playing, or a play intent still waiting on the
        // open — TokrahVideo's play-retry timers read this and
        // must not re-issue play while the first one is queued.
        return s.playing || (s.desiredPlaying && s.status === "loading");
      },
      set() {},
    },
    status: {
      enumerable: true,
      get() {
        return s.status;
      },
      set() {},
    },
    error: {
      enumerable: true,
      get() {
        return s.error;
      },
      set() {},
    },
    currentTime: {
      enumerable: true,
      get() {
        return s.currentTime;
      },
      set(value) {
        player.seekTo(value);
      },
    },
    duration: {
      enumerable: true,
      get() {
        return s.duration;
      },
      set() {},
    },
    bufferedPosition: {
      enumerable: true,
      get() {
        return s.currentTime;
      },
      set() {},
    },
    currentLiveTimestamp: {
      enumerable: true,
      get() {
        return null;
      },
      set() {},
    },
    currentOffsetFromLive: {
      enumerable: true,
      get() {
        return null;
      },
      set() {},
    },
    isLive: {
      enumerable: true,
      get() {
        return false;
      },
      set() {},
    },
    loop: {
      enumerable: true,
      get() {
        return s.loop;
      },
      set(value) {
        s.loop = value === true;
      },
    },
    muted: {
      enumerable: true,
      get() {
        return s.muted;
      },
      set(value) {
        const next = value === true;
        if (s.muted === next) return;
        const oldMuted = s.muted;
        s.muted = next;
        emit("mutedChange", { muted: next, oldMuted });
        queueApplyMuted();
      },
    },
    volume: {
      enumerable: true,
      get() {
        return s.volume;
      },
      set(value) {
        if (typeof value !== "number" || !Number.isFinite(value)) return;
        let next = clamp(value, 0, 1);
        if (next > 0 && next < 1) {
          require("./unsupported.js").warnUnsupported(
            "expo-video volume=" +
              next +
              " (no daemon gain verb; playing at full volume)",
          );
          next = 1;
        }
        if (s.volume === next) return;
        const oldVolume = s.volume;
        s.volume = next;
        emit("volumeChange", { volume: next, oldVolume });
        // Only 0 (and leaving 0) reaches the daemon, as mute.
        if (oldVolume === 0 || next === 0) queueApplyMuted();
      },
    },
    playbackRate: {
      enumerable: true,
      get() {
        return s.playbackRate;
      },
      set(value) {
        if (typeof value !== "number" || !Number.isFinite(value)) return;
        const next = clamp(value, 0, 16);
        if (next !== 1) {
          require("./unsupported.js").warnUnsupported(
            "expo-video playbackRate=" + next + " (no daemon rate verb; playing at 1x)",
          );
        }
        // Report only the real rate; never emit a change to a rate
        // the daemon is not playing at.
        if (s.playbackRate === 1) return;
        const oldPlaybackRate = s.playbackRate;
        s.playbackRate = 1;
        emit("playbackRateChange", { playbackRate: 1, oldPlaybackRate });
      },
    },
    timeUpdateEventInterval: {
      enumerable: true,
      get() {
        return s.timeUpdateEventInterval;
      },
      set(value) {
        if (typeof value !== "number" || !Number.isFinite(value)) return;
        s.timeUpdateEventInterval = Math.max(0, value);
      },
    },
    availableVideoTracks: {
      enumerable: true,
      get() {
        return s.width > 0
          ? [{ id: "0", width: s.width, height: s.height, bitrate: 0 }]
          : [];
      },
      set() {},
    },
    availableAudioTracks: {
      enumerable: true,
      get() {
        return s.hasAudio ? [{ id: "0", language: "" }] : [];
      },
      set() {},
    },
    availableSubtitleTracks: {
      enumerable: true,
      get() {
        return [];
      },
      set() {},
    },
  });

  // Plain stored props with no daemon surface (expo defaults), so
  // assignments from app code never throw and reads are sane.
  player.allowsExternalPlayback = true;
  player.audioMixingMode = "auto";
  player.preservesPitch = true;
  player.keepScreenOnWhilePlaying = true;
  player.showNowPlayingNotification = false;
  player.staysActiveInBackground = false;
  player.subtitleTrack = null;
  player.audioTrack = null;
  player.videoTrack = null;
  player.seekTolerance = {};
  player.bufferOptions = {};
  player.targetOffsetFromLive = 0;

  // Internal seam for VideoView (not expo API): the live source to
  // paint, and a tick subscription for open/replace/release.
  Object.defineProperty(player, "_sevynVideoView", {
    enumerable: false,
    value: {
      liveSource() {
        // Gated on a rendered frame: painting video:live:<id>
        // before frames>0 shows the daemon's black segment and
        // fires onFirstFrameRender early, uncovering it.
        if (s.id === null || !s.firstFrameReady) return null;
        return SevynVideo.liveSource(s.id);
      },
      poster() {
        return s.poster;
      },
      subscribe(listener) {
        s.viewListeners.push(listener);
        return () => {
          const index = s.viewListeners.indexOf(listener);
          if (index >= 0) s.viewListeners.splice(index, 1);
        };
      },
    },
  });

  const normalized = normalizeSource(source);
  // Initial load failures land in status "error"; nobody awaits
  // this promise, so swallow the rejection copy.
  beginLoad(normalized).catch(() => {});
  return player;
}

function useVideoPlayer(source, setup) {
  const entryRef = React.useRef(null);
  const key = sourceKey(source);
  if (entryRef.current === null || entryRef.current.key !== key) {
    if (entryRef.current !== null) entryRef.current.player.release();
    const player = createVideoPlayer(source);
    // Setup runs synchronously after creation (expo contract):
    // loop/muted/currentTime set here are pending state the load
    // and queued play apply in the right order.
    if (typeof setup === "function") setup(player);
    entryRef.current = { key, player };
  }
  React.useEffect(() => {
    return () => {
      // Unmount cleanup releases whichever player is current at
      // unmount time — after a source change that is the
      // replacement, not the player this effect first saw (the
      // render above already released the replaced one).
      const entry = entryRef.current;
      entryRef.current = null;
      if (entry !== null) entry.player.release();
    };
  }, []);
  return entryRef.current.player;
}

// Kept from the old stub's export list (not expo-video API): a
// status snapshot hook over the player's events.
function useVideoPlayerStatus(player) {
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!player || typeof player.addListener !== "function") return undefined;
    const bump = () => setTick((tick) => tick + 1);
    const subscriptions = [
      player.addListener("statusChange", bump),
      player.addListener("playingChange", bump),
      player.addListener("timeUpdate", bump),
      player.addListener("playToEnd", bump),
    ];
    return () => {
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [player]);
  if (!player) {
    return {
      playing: false,
      currentTime: 0,
      duration: 0,
      isBuffering: false,
      isLoaded: false,
      didJustFinish: false,
      error: null,
      status: "idle",
    };
  }
  return {
    playing: player.playing,
    currentTime: player.currentTime,
    duration: player.duration,
    isBuffering: false,
    isLoaded: player.status === "readyToPlay",
    didJustFinish: false,
    error: player.error || null,
    status: player.status,
  };
}

function VideoView(props) {
  const player = props ? props.player : null;
  const [, setTick] = React.useState(0);
  const firstFrameForRef = React.useRef(null);
  React.useEffect(() => {
    if (!player || !player._sevynVideoView) return undefined;
    return player._sevynVideoView.subscribe(() => setTick((tick) => tick + 1));
  }, [player]);

  const liveSource =
    player && player._sevynVideoView ? player._sevynVideoView.liveSource() : null;
  const posterProp = props ? props.poster : null;
  const posterUri =
    typeof posterProp === "string"
      ? posterProp
      : posterProp && typeof posterProp.uri === "string"
        ? posterProp.uri
        : player && player._sevynVideoView
          ? player._sevynVideoView.poster()
          : null;
  const onFirstFrameRender = props ? props.onFirstFrameRender : null;
  React.useEffect(() => {
    if (
      liveSource !== null &&
      typeof onFirstFrameRender === "function" &&
      firstFrameForRef.current !== liveSource
    ) {
      firstFrameForRef.current = liveSource;
      onFirstFrameRender();
    }
  }, [liveSource, onFirstFrameRender]);

  const resizeMode = (props && CONTENT_FIT_TO_RESIZE_MODE[props.contentFit]) || "contain";
  // Only View-safe props pass through; expo-only props
  // (nativeControls, surfaceType, useExoShutter, fullscreenOptions,
  // allowsPictureInPicture, ...) have no SevynOS surface and are
  // dropped rather than forwarded to the host view.
  const viewProps = {
    style: [{ backgroundColor: "#000000", overflow: "hidden" }, props && props.style],
  };
  if (props) {
    for (const name of [
      "testID",
      "accessibilityLabel",
      "accessibilityRole",
      "pointerEvents",
      "onLayout",
    ]) {
      if (props[name] !== undefined) viewProps[name] = props[name];
    }
  }
  return React.createElement(
    View,
    viewProps,
    liveSource !== null
      ? React.createElement(Image, {
          source: { uri: liveSource },
          resizeMode,
          style: {
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
          },
        })
      : posterUri
        ? React.createElement(Image, {
            source: { uri: posterUri },
            resizeMode,
            style: {
              position: "absolute",
              left: 0,
              top: 0,
              right: 0,
              bottom: 0,
            },
          })
        : null,
    props && props.children,
  );
}

module.exports = {
  VideoView,
  createVideoPlayer,
  useVideoPlayer,
  useVideoPlayerStatus,
};

// Mark as an ES module (the real package is ESM): without this,
// Babel wraps the shim as {default: exports} and named imports
// resolve through the wrapper instead of the exports object.
// Same pattern as stub-expo-image-fabric.js.
Object.defineProperty(module.exports, "__esModule", { value: true });
