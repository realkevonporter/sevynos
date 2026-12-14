// SevynOS v2 — videod client for the RN host (mirror of
// audiod-client.h for the video daemon).
//
// The host's video module talks to videod — the native video daemon
// (v2/video) — over its Unix socket, one JSON line per request.
// This client is the only place in the host that speaks the videod
// protocol, and it carries the same guarantees as the audiod client:
//
//   1. Every argument is validated HERE, before any I/O. An empty
//      URI, a bad video id, or a NaN seek is a synthesized
//      {ok:false, code:"bad-argument"} reply — never a throw, never
//      an unhandled failure escaping into the host.
//   2. Every transport failure (no daemon, socket error, timeout,
//      malformed reply) becomes {ok:false, code:"video-unavailable"}.
//      Nothing hangs: each request has a timeout, and a dead socket
//      is closed, never retried in a loop.
//   3. A daemon {ok:false} reply passes through untouched, so the
//      caller gets the daemon's own stable code (no-such-video,
//      too-many-videos, unsupported-codec, ...) — a reason it can
//      show, not a crash.
//   4. Position and duration come from the daemon. This client keeps
//      NO clock, NO hardcoded duration, and NO playback state of its
//      own — there is nothing here that can drift from what is
//      actually playing.
//
// Contract with JS: every method returns a JSON object line — the
// daemon's own reply on success, or a synthesized {ok:false, ...}
// line on validation/transport failure. The host resolves the
// Promise with that line; the JS adapter parses it and rejects with
// an error carrying the stable code. Nothing here throws, and
// nothing here parses JSON beyond a one-character sanity check —
// parsing lives in JS, where JSON is native.
//
// The transport is one short-lived Unix socket connection per request
// (like the audiod client — no connection lifecycle to leak, no
// stale-socket recovery to get wrong). Socket: /run/sevyn-video.sock
// (override with SEVYN_VIDEO_SOCK).
#pragma once

#include <string>

namespace sevyn {

class VideodClient {
 public:
  static constexpr const char* kDefaultSocketPath = "/run/sevyn-video.sock";
  static constexpr int kDefaultTimeoutMs = 5000;
  // OPEN probes a network stream (playlist + first segment +
  // stream info) before replying; on a slow link that legitimately
  // takes longer than a verb roundtrip. The old flat 5 s timeout
  // fired mid-probe, the shim retried, and each retry leaked a
  // daemon slot (2026-12-14). videod bounds the probe itself at
  // 25 s; the client waits a little past that.
  static constexpr int kOpenTimeoutMs = 30000;

  // Socket path from SEVYN_VIDEO_SOCK when set, else the default.
  static std::string defaultSocketPath();

  // Build a synthesized {ok:false,code,error} JSON line (message is
  // JSON-escaped). Used for validation/transport failures.
  static std::string errorJson(const std::string& code,
                               const std::string& message);

  explicit VideodClient(std::string socketPath = defaultSocketPath(),
                        int timeoutMs = kDefaultTimeoutMs);

  // Validated verbs. Each returns the daemon's reply line, or a
  // synthesized error line. Never throws. The id is videod's small
  // integer (1..4) from OPEN; anything else is a bad-argument error
  // before any I/O. open() takes any URI videod accepts (file,
  // http(s), HLS) — an empty URI is rejected here, the daemon
  // validates the rest (open-failed, no-video-stream,
  // unsupported-codec, too-many-videos).
  std::string open(const std::string& uri) const;
  std::string play(int id) const;
  std::string pause(int id) const;
  std::string seek(int id, double seconds) const;
  std::string stop(int id) const;
  std::string status(int id) const;
  // SETMUTE <id> <0|1>: muted videos play silent and never claim
  // videod's single audio lease; unmuting a playing video claims
  // it (transferring from any current owner) and starts audio.
  std::string setMuted(int id, bool muted) const;
  std::string list() const;

 private:
  // One line out, one reply line back (or a synthesized error line).
  std::string roundtrip(const std::string& line, int timeoutMs = -1) const;

  std::string socketPath_;
  int timeoutMs_;
};

} // namespace sevyn
