"use strict";
// SevynOS v2 — RN video module, JS adapter (M5, media program).
//
// The host exposes videod — the native video daemon (v2/video) — as
// seven async functions on the Sevyn global: videoOpen / videoPlay /
// videoPause / videoSeek / videoSetMuted / videoStop / videoStatus.
// Each returns a Promise that resolves to ONE JSON line: the
// daemon's own reply, or a synthesized {ok:false, code, error}
// line when the host's client
// rejected the call before any I/O (bad argument) or the transport
// failed. This module is the only place in JS that speaks that reply
// shape — the exact mirror of sevyn-audio.js over audiod:
//
//   1. Every argument is validated HERE, before any host call. A bad
//      URI, a non-integer video id, or a NaN seek is a rejected
//      promise with a stable `code` — never a synchronous throw
//      (liveSource is the one synchronous helper, and it throws a
//      VideodError for a bad id), never an unhandled rejection
//      escaping into the renderer. A URI carrying a newline or any
//      other control character is rejected here too: the daemon
//      protocol is one line per request, so a control character in
//      the URI would be a second command on the socket, not a path.
//   2. Every host/transport failure is a `VideodError` with the code
//      `video-unavailable`. Nothing hangs: the host's client times
//      out, and a dead daemon is a rejection, not a freeze.
//   3. A daemon {ok:false} reply is a rejected promise carrying the
//      daemon's own stable code (open-failed, no-video-stream,
//      unsupported-codec, too-many-videos, no-such-video,
//      bad-argument). The caller gets a reason it can show, not a
//      crash. (videod spells the human field "message"; the host's
//      synthesized lines spell it "error" — both are read.)
//   4. Position, duration, dimensions, and frame counters come from
//      the daemon. This module keeps NO clock, NO hardcoded
//      duration, and NO playback state of its own — there is
//      nothing here that can drift from what is actually playing.
//
// The picture is NOT part of this module: videod publishes decoded
// RGBA frames into the /sevyn-video-<id> shared-memory segment and
// the host paints them through the live-video image source,
// `<Image source={SevynVideo.liveSource(id)} />` — the same
// mechanism as Camera's "camera:live". Sound likewise never touches
// JS: videod writes the /sevyn-video-audio ring and audiod plays it.
//
// videod limits, stated plainly so callers do not guess: max 4
// concurrent videos, frames published within a 1920x1080 pixel
// budget (larger sources downscale), h264/hevc/vp8/vp9/av1 video
// with aac/opus/vorbis/mp3 audio, HLS incl. AES-128 segments; no
// DASH, no DRM. An unsupported codec opens as a clean
// `unsupported-codec` rejection, not a black rectangle.

/**
 * A rejected video call. `code` is stable — callers switch on it.
 *
 * A function constructor, NOT `class VideodError extends Error`:
 * esbuild bundles a class as a class expression
 * (`var VideodError2 = class extends Error {...}`), and Hermes
 * 0.13.0 rejects that at the hermesc step ("Invalid expression
 * encountered") — the Music bundle failed the M13 image build on
 * it (see sevyn-audio.js). The function form is identical at
 * runtime: `new VideodError(code, message)`,
 * `instanceof VideodError`, `instanceof Error`, `.code`,
 * `.message`, `.name`.
 */
function VideodError(code, message) {
  this.name = "VideodError";
  this.code = code;
  this.message = message;
  if (typeof Error.captureStackTrace === "function")
    Error.captureStackTrace(this, VideodError);
}
VideodError.prototype = Object.create(Error.prototype);
VideodError.prototype.constructor = VideodError;

// A video id is videod's small integer from OPEN (1..4 today; the
// daemon owns the upper bound and answers no-such-video past it, so
// only the shape is checked here).
function isValidId(id) {
  return typeof id === "number" && Number.isInteger(id) && id >= 1;
}

function badId(verb) {
  return new VideodError(
    "bad-argument",
    "Video " + verb + " requires a video id (the integer open returned).",
  );
}

// The live-video image source for an open video: the host paints
// the /sevyn-video-<id> segment for exactly this string. Pure and
// synchronous — a bad id is a caller bug, so it throws a
// VideodError instead of painting nothing.
function liveSource(id) {
  if (!isValidId(id)) throw badId("liveSource");
  return "video:live:" + id;
}

// URI forms videod accepts: an absolute local path, file://, or
// http(s):// (HLS playlists are https URIs — the daemon demuxes
// them). Anything else is rejected before I/O with a reason the
// caller can show, instead of a daemon open-failed with no hint.
function validateUri(uri) {
  if (typeof uri !== "string" || uri.trim().length === 0)
    return new VideodError("bad-argument", "Video open requires a URI.");
  // One line per request on the daemon socket: a control character
  // (newline above all) in the URI is protocol injection, not a
  // path. Reject every C0 control and DEL.
  for (let i = 0; i < uri.length; i++) {
    const c = uri.charCodeAt(i);
    if (c < 0x20 || c === 0x7f)
      return new VideodError(
        "bad-argument",
        "Video URI must not contain control characters.",
      );
  }
  if (
    uri[0] === "/" ||
    uri.startsWith("file://") ||
    uri.startsWith("http://") ||
    uri.startsWith("https://")
  )
    return null;
  return new VideodError(
    "bad-argument",
    "Video open requires an absolute path or a file:// / http(s):// URI.",
  );
}

function numberOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// Normalize one daemon reply into the status shape every verb
// resolves with. OPEN's reply is the short form ({id, shm, width,
// height, duration, hasAudio, codec} — a freshly opened video is
// paused at 0 by daemon contract), PLAY/PAUSE/SEEK/STATUS carry the
// full status fields, and STOP's reply is {id} alone. Missing
// numeric fields read as 0, never NaN: a caller rendering
// currentTimeSec / durationSec must not paint "NaN:NaN".
function statusFromDaemon(reply, fallbackState) {
  const state =
    typeof reply.state === "string" && reply.state.length > 0
      ? reply.state
      : fallbackState;
  const id = reply.id;
  return {
    id,
    state,
    playing: state === "playing" || state === "buffering",
    paused: state === "paused" || state === "opened",
    buffering: state === "buffering",
    ended: state === "ended",
    currentTimeSec: numberOr(reply.currentTime, 0),
    durationSec: numberOr(reply.duration, 0),
    width: numberOr(reply.width, 0),
    height: numberOr(reply.height, 0),
    fps: numberOr(reply.fps, 0),
    frames: numberOr(reply.frames, 0),
    audioFrames: numberOr(reply.audioFrames, 0),
    hasAudio: reply.hasAudio === true,
    // Daemon-reported mute (SETMUTE). A reply that predates the
    // field (or STOP's bare {id}) reads false — a freshly opened
    // video is unmuted by daemon contract, so callers that want
    // silence must setMuted before play, never assume it.
    muted: reply.muted === true,
    codec: typeof reply.codec === "string" ? reply.codec : "",
    shm: typeof reply.shm === "string" ? reply.shm : "",
    liveSource: isValidId(id) ? "video:live:" + id : "",
  };
}

// Parse one host reply line. A malformed line or a non-object is a
// broken daemon (video-unavailable); {ok:false} carries the
// daemon's own code. A success reply without a usable id is also a
// broken daemon — every verb's reply names the video it acted on.
function parseReply(json) {
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new VideodError("video-unavailable", "Video service sent a bad reply.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new VideodError("video-unavailable", "Video service sent a bad reply.");
  if (parsed.ok !== true) {
    const code = typeof parsed.code === "string" ? parsed.code : "open-failed";
    const message =
      typeof parsed.message === "string"
        ? parsed.message
        : typeof parsed.error === "string"
          ? parsed.error
          : "Video service failed.";
    throw new VideodError(code, message);
  }
  if (!isValidId(parsed.id))
    throw new VideodError("video-unavailable", "Video service sent a bad reply.");
  return parsed;
}

// Call one Sevyn.video* host function. A missing function (an old
// host bundle) is video-unavailable, never a TypeError escaping to
// the caller. The host always resolves with a JSON line; it never
// rejects, so a rejection here is a host bug, mapped the same way.
function callHost(fnName, ...args) {
  const host = globalThis.Sevyn;
  const fn =
    host !== null && host !== undefined && typeof host[fnName] === "function"
      ? host[fnName]
      : null;
  if (fn === null)
    return Promise.reject(
      new VideodError("video-unavailable", "Video service is unavailable on this host."),
    );
  let result;
  try {
    result = fn(...args);
  } catch (err) {
    return Promise.reject(
      new VideodError(
        "video-unavailable",
        "Video service failed: " + (err && err.message ? err.message : String(err)),
      ),
    );
  }
  return Promise.resolve(result);
}

function statusCall(fnName, fallbackState, ...args) {
  return callHost(fnName, ...args).then((json) =>
    statusFromDaemon(parseReply(json), fallbackState),
  );
}

// Open a video (paused at 0; call play to start). Resolves with the
// status shape: id, dimensions, duration, codec, hasAudio, and the
// liveSource the picture paints from.
function open(uri) {
  const invalid = validateUri(uri);
  if (invalid !== null) return Promise.reject(invalid);
  return callHost("videoOpen", uri).then((json) => {
    const reply = parseReply(json);
    // An open reply with no picture geometry is a broken daemon,
    // not a video: fail closed instead of handing the caller an id
    // whose live source can never paint.
    if (!(reply.width > 0) || !(reply.height > 0))
      throw new VideodError("video-unavailable", "Video service sent a bad reply.");
    return statusFromDaemon(reply, "opened");
  });
}

function play(id) {
  if (!isValidId(id)) return Promise.reject(badId("play"));
  return statusCall("videoPlay", "playing", id);
}

function pause(id) {
  if (!isValidId(id)) return Promise.reject(badId("pause"));
  return statusCall("videoPause", "paused", id);
}

function seek(id, seconds) {
  if (!isValidId(id)) return Promise.reject(badId("seek"));
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0)
    return Promise.reject(
      new VideodError(
        "bad-argument",
        "Seek requires a finite number of seconds (0 or more).",
      ),
    );
  return statusCall("videoSeek", "paused", id, seconds);
}

// Mute/unmute one open video's audio (the daemon's SETMUTE). The
// resolved status carries the daemon-reported `muted`, so a caller
// can confirm silence landed before it issues play. `muted` must be
// a real boolean — a truthy string is a caller bug, rejected here
// before any I/O rather than silently muting (or not).
function setMuted(id, muted) {
  if (!isValidId(id)) return Promise.reject(badId("setMuted"));
  if (typeof muted !== "boolean")
    return Promise.reject(
      new VideodError("bad-argument", "setMuted requires a boolean muted value."),
    );
  return statusCall("videoSetMuted", "paused", id, muted);
}

// Stop frees the id and unlinks the frame segment; the resolved
// status says state "stopped" and its liveSource no longer paints.
function stop(id) {
  if (!isValidId(id)) return Promise.reject(badId("stop"));
  return statusCall("videoStop", "stopped", id);
}

function status(id) {
  if (!isValidId(id)) return Promise.reject(badId("status"));
  return statusCall("videoStatus", "paused", id);
}

const SevynVideo = Object.freeze({
  open,
  play,
  pause,
  seek,
  setMuted,
  stop,
  status,
  liveSource,
});

module.exports = { VideodError, SevynVideo };
