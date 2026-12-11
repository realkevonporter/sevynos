// SevynOS v2 — camd client for the RN host (mirror of
// videod-client.h for the camera daemon).
//
// The host's camera module talks to camd — the native camera daemon
// (v2/camera) — over its Unix socket, one JSON line per request.
// This client is the only place in the host that speaks the camd
// protocol, and it carries the same guarantees as the videod client:
//
//   1. Every argument is validated HERE, before any I/O. An odd
//      width, a 0 fps, or a capture path with a newline is a
//      synthesized {ok:false, code:"bad-argument"} reply — never a
//      throw, never a second command on the daemon socket.
//   2. Every transport failure (no daemon, socket error, timeout,
//      malformed reply) becomes {ok:false, code:"camera-unavailable"}.
//      Nothing hangs: each request has a timeout, and a dead socket
//      is closed, never retried in a loop.
//   3. A daemon {ok:false} reply passes through untouched, so the
//      caller gets the daemon's own error — a reason it can show,
//      not a crash. A device with no camera answers available:false
//      (ok:true) on status/stream/enc — never a faked frame.
//   4. Frame counters, fps, and byte counts come from the daemon.
//      This client keeps NO clock and NO stream state of its own —
//      nothing here can drift from what the camera is doing. (The
//      stream/encoder leases live in camd: a status poll renews
//      them, so an app that stops polling stops the camera.)
//
// Contract with JS: every method returns a JSON object line — the
// daemon's own reply on success, or a synthesized {ok:false, ...}
// line on validation/transport failure. The host resolves the
// Promise with that line; the JS adapter parses it and rejects with
// an error carrying the stable code. Nothing here throws, and
// nothing here parses JSON beyond a one-character sanity check —
// parsing lives in JS, where JSON is native.
//
// The picture is NOT part of this client: camd publishes preview
// frames into /sevyn-camera-frame (the host paints them through the
// "camera:live" image source) and MJPEG records into the
// /sevyn-camera-enc ring (camera-frame.h has both layouts).
//
// Transport: one short-lived Unix socket connection per request
// (like the videod client). Socket: /run/sevyn-camera.sock
// (override with SEVYN_CAMERA_SOCK).
#pragma once

#include <string>

namespace sevyn {

class CamdClient {
 public:
  static constexpr const char* kDefaultSocketPath = "/run/sevyn-camera.sock";
  static constexpr int kDefaultTimeoutMs = 5000;

  // Socket path from SEVYN_CAMERA_SOCK when set, else the default.
  static std::string defaultSocketPath();

  // Build a synthesized {ok:false,code,error} JSON line (message is
  // JSON-escaped). Used for validation/transport failures.
  static std::string errorJson(const std::string& code,
                               const std::string& message);

  explicit CamdClient(std::string socketPath = defaultSocketPath(),
                      int timeoutMs = kDefaultTimeoutMs);

  // Validated verbs. Each returns the daemon's reply line, or a
  // synthesized error line. Never throws. Sizes are even, 16..1280
  // wide and 16..720 tall (the preview segment's max); 0x0 asks
  // camd for its default. Encoder fps is 1..60, quality 1..100.
  // capture() takes an absolute path, or "" for camd's default
  // under /data/camera.
  std::string status() const;
  std::string list() const;
  std::string streamStart(int width, int height) const;
  std::string streamStop() const;
  std::string streamStatus() const;
  std::string capture(const std::string& path) const;
  std::string encStart(int width, int height, int fps, int quality) const;
  std::string encStop() const;
  std::string encStatus() const;

 private:
  // One line out, one reply line back (or a synthesized error line).
  std::string roundtrip(const std::string& line) const;

  std::string socketPath_;
  int timeoutMs_;
};

} // namespace sevyn
