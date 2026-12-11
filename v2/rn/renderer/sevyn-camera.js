"use strict";
// SevynOS v2 — RN camera module, JS adapter (go-live piece 1).
//
// The host exposes camd — the native camera daemon (v2/camera) — as
// nine async functions on the Sevyn global: cameraStatus /
// cameraList / cameraStreamStart / cameraStreamStop /
// cameraStreamStatus / cameraCapture / cameraEncStart /
// cameraEncStop / cameraEncStatus. Each returns a Promise that
// resolves to ONE JSON line: the daemon's own reply, or a
// synthesized {ok:false, code, error} line when the host's client
// rejected the call before any I/O (bad argument, missing camera
// permission) or the transport failed. This module is the only
// place in JS that speaks that reply shape — the exact mirror of
// sevyn-video.js over videod:
//
//   1. Every argument is validated HERE, before any host call. An
//      odd width, a 0 fps, or a capture path with a newline is a
//      rejected promise with a stable `code` — never a synchronous
//      throw, never an unhandled rejection escaping into the
//      renderer. A newline in a path would be a second command on
//      the daemon socket, not a path.
//   2. Every host/transport failure is a `CamdError` with the code
//      `camera-unavailable`; a missing `camera` permission is
//      `permission-denied`. Nothing hangs: the host's client times
//      out, and a dead daemon is a rejection, not a freeze.
//   3. A device with no camera is NOT an error: status/stream/enc
//      resolve with available:false (streaming/encoding false), so
//      the caller shows its no-camera state instead of catching.
//      Capture on a camera-less device rejects (camd never fakes a
//      photo).
//   4. Frame counters, fps, and byte counts come from the daemon.
//      This module keeps NO clock and NO stream state of its own.
//
// The picture is NOT part of this module: camd publishes preview
// frames into /sevyn-camera-frame and the host paints them through
// the live image source, `<Image source={SevynCamera.liveSource()} />`
// — the same mechanism as SevynVideo.liveSource. The encoder path
// publishes continuous MJPEG records into the /sevyn-camera-enc
// ring (SevynCamera.encShm; layout in v2/camera/camera-frame.h) —
// the record / upload / share stream. Publish-grade H.264/VP8
// belongs to the WebRTC stack (W7), which encodes from the raw
// preview frames.
//
// Leases: camd stops a sink whose status heartbeat lapses (5 s).
// While previewing or encoding, poll streamStatus()/encStatus()
// every ~2 s — the poll is the heartbeat, and it doubles as the
// fps/frame readout. An app that dies stops the camera by itself.
//
// camd v1 limits, stated plainly: one camera, preview/encoder up to
// 1280x720, encoder MJPEG only, no front/back selection yet.

/**
 * A rejected camera call. `code` is stable — callers switch on it.
 * Function constructor, not a class, for the Hermes reason in
 * sevyn-video.js.
 */
function CamdError(code, message) {
  this.name = "CamdError";
  this.code = code;
  this.message = message;
  if (typeof Error.captureStackTrace === "function")
    Error.captureStackTrace(this, CamdError);
}
CamdError.prototype = Object.create(Error.prototype);
CamdError.prototype.constructor = CamdError;

const PREVIEW_SHM = "/sevyn-camera-frame";
const ENC_SHM = "/sevyn-camera-enc";

// The live preview image source: the host paints the
// /sevyn-camera-frame segment for exactly this string.
function liveSource() {
  return "camera:live";
}

function numberOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// A size camd accepts: omitted (daemon default) or even, inside
// 16..1280 by 16..720. Returns a CamdError or null.
function validateSize(opts, verb) {
  if (opts === undefined || opts === null) return null;
  const { width, height } = opts;
  if (width === undefined && height === undefined) return null;
  const ok =
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= 16 &&
    width <= 1280 &&
    width % 2 === 0 &&
    height >= 16 &&
    height <= 720 &&
    height % 2 === 0;
  return ok
    ? null
    : new CamdError(
        "bad-argument",
        "Camera " +
          verb +
          " size must be even, 16..1280 by 16..720 (or omitted for the default).",
      );
}

function sizeArgs(opts) {
  if (!opts || opts.width === undefined) return [0, 0];
  return [opts.width, opts.height];
}

// Parse one host reply line. A malformed line or a non-object is a
// broken daemon (camera-unavailable); {ok:false} carries the
// daemon's/host's own code. (camd spells the human field "error",
// like the host's synthesized lines.)
function parseReply(json) {
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new CamdError("camera-unavailable", "Camera service sent a bad reply.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new CamdError("camera-unavailable", "Camera service sent a bad reply.");
  if (parsed.ok !== true) {
    const code = typeof parsed.code === "string" ? parsed.code : "camera-failed";
    const message =
      typeof parsed.error === "string"
        ? parsed.error
        : typeof parsed.message === "string"
          ? parsed.message
          : "Camera service failed.";
    throw new CamdError(code, message);
  }
  return parsed;
}

// Call one Sevyn.camera* host function. A missing function (an old
// host bundle) is camera-unavailable, never a TypeError escaping to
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
      new CamdError("camera-unavailable", "Camera service is unavailable on this host."),
    );
  let result;
  try {
    result = fn(...args);
  } catch (err) {
    return Promise.reject(
      new CamdError(
        "camera-unavailable",
        "Camera service failed: " + (err && err.message ? err.message : String(err)),
      ),
    );
  }
  return Promise.resolve(result);
}

function streamShape(reply) {
  return {
    streaming: reply.streaming === true,
    available: reply.available === true,
    width: numberOr(reply.width, 0),
    height: numberOr(reply.height, 0),
    frame: numberOr(reply.frame, 0),
    fps: numberOr(reply.fps, 0),
    shm: typeof reply.shm === "string" ? reply.shm : PREVIEW_SHM,
    liveSource: liveSource(),
    source: typeof reply.source === "string" ? reply.source : "",
  };
}

function encShape(reply) {
  return {
    encoding: reply.encoding === true,
    available: reply.available === true,
    width: numberOr(reply.width, 0),
    height: numberOr(reply.height, 0),
    fps: numberOr(reply.fps, 0),
    quality: numberOr(reply.quality, 0),
    frame: numberOr(reply.frame, 0),
    bytes: numberOr(reply.bytes, 0),
    codec: typeof reply.codec === "string" ? reply.codec : "mjpeg",
    shm: typeof reply.shm === "string" ? reply.shm : ENC_SHM,
    source: typeof reply.source === "string" ? reply.source : "",
  };
}

// Device + formats. Resolves available:false on a camera-less
// device — that is a state to render, not an error to catch.
function status() {
  return callHost("cameraStatus").then((json) => {
    const reply = parseReply(json);
    return {
      available: reply.available === true,
      source: typeof reply.source === "string" ? reply.source : "none",
      device: typeof reply.device === "string" ? reply.device : null,
      formats: Array.isArray(reply.formats) ? reply.formats : [],
      width: numberOr(reply.width, 0),
      height: numberOr(reply.height, 0),
    };
  });
}

function list() {
  return callHost("cameraList").then((json) => {
    const reply = parseReply(json);
    return Array.isArray(reply.devices) ? reply.devices : [];
  });
}

// Start (or resize / renew) the live preview. Render
// SevynCamera.liveSource() in an Image; poll streamStatus() as the
// lease heartbeat while it is on screen.
function streamStart(opts) {
  const invalid = validateSize(opts, "stream");
  if (invalid !== null) return Promise.reject(invalid);
  const [w, h] = sizeArgs(opts);
  return callHost("cameraStreamStart", w, h).then((json) =>
    streamShape(parseReply(json)),
  );
}

function streamStop() {
  return callHost("cameraStreamStop").then((json) => streamShape(parseReply(json)));
}

function streamStatus() {
  return callHost("cameraStreamStatus").then((json) => streamShape(parseReply(json)));
}

// Shutter: a real JPEG from the sensor. `path` is absolute, or
// omitted for camd's default under /data/camera.
function capture(path) {
  if (path !== undefined && path !== null) {
    if (typeof path !== "string" || path.length === 0 || path[0] !== "/")
      return Promise.reject(
        new CamdError("bad-argument", "Capture path must be absolute."),
      );
    for (let i = 0; i < path.length; i++) {
      const c = path.charCodeAt(i);
      if (c < 0x20 || c === 0x7f)
        return Promise.reject(
          new CamdError(
            "bad-argument",
            "Capture path must not contain control characters.",
          ),
        );
    }
  }
  return callHost("cameraCapture", path || "").then((json) => {
    const reply = parseReply(json);
    return {
      path: typeof reply.path === "string" ? reply.path : "",
      width: numberOr(reply.width, 0),
      height: numberOr(reply.height, 0),
      bytes: numberOr(reply.bytes, 0),
      timestamp: numberOr(reply.timestamp, 0),
    };
  });
}

// Start (or reconfigure / renew) the MJPEG encoder. Defaults:
// 1280x720, 30 fps, quality 80. Records land in the encShm ring;
// poll encStatus() as the lease heartbeat while encoding.
function encStart(opts) {
  const invalid = validateSize(opts, "encoder");
  if (invalid !== null) return Promise.reject(invalid);
  const fps = opts && opts.fps !== undefined ? opts.fps : 30;
  const quality = opts && opts.quality !== undefined ? opts.quality : 80;
  if (!Number.isInteger(fps) || fps < 1 || fps > 60)
    return Promise.reject(
      new CamdError("bad-argument", "Camera encoder fps must be 1..60."),
    );
  if (!Number.isInteger(quality) || quality < 1 || quality > 100)
    return Promise.reject(
      new CamdError("bad-argument", "Camera encoder quality must be 1..100."),
    );
  const [w, h] = sizeArgs(opts);
  return callHost("cameraEncStart", w, h, fps, quality).then((json) =>
    encShape(parseReply(json)),
  );
}

function encStop() {
  return callHost("cameraEncStop").then((json) => encShape(parseReply(json)));
}

function encStatus() {
  return callHost("cameraEncStatus").then((json) => encShape(parseReply(json)));
}

const SevynCamera = Object.freeze({
  status,
  list,
  streamStart,
  streamStop,
  streamStatus,
  capture,
  encStart,
  encStop,
  encStatus,
  liveSource,
  previewShm: PREVIEW_SHM,
  encShm: ENC_SHM,
});

module.exports = { CamdError, SevynCamera };
