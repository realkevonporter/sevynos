// SevynOS v2 — gamepad client for the RN host.
//
// The host's side of sevyn-gamepadd (the native controller daemon,
// v2/services/gamepadd.c): a Unix socket (/run/sevyn-gamepad.sock,
// override with SEVYN_GAMEPAD_SOCK) speaking one verb per line —
//   LIST       -> {"ok":true,"pads":[<pad>, ...]}
//   STATE <i>  -> {"ok":true,"pad":<pad+state>} or
//                 {"ok":false,"error":"no gamepad at index i"}
//   WATCH      -> {"ok":true,"type":"watch","pads":[<pad+state>]}
//                 then event lines {"type":"connected","pad":...},
//                 {"type":"disconnected","index":N},
//                 {"type":"state","index":N,"timestamp_ms":M,
//                  "buttons":[17 values 0..1],
//                  "pressed":[17 bools],"axes":[4 values -1..1]}
// A <pad> is {index,id:"vvvv:pppp name",name,path,vendor,product,
// bustype,connected,mapping,buttons:17,axes:4,rumble,
// battery:{level:0..1,charging,status}|null}; pad+state adds
// button_values/button_pressed/axis_values/timestamp_ms. Buttons
// use the standard (W3C) mapping order — 0 A/cross, 1 B/circle,
// 2 X/square, 3 Y/triangle, 4 LB, 5 RB, 6 LT, 7 RT, 8 Back/Share,
// 9 Start/Options, 10 L3, 11 R3, 12-15 D-pad up/down/left/right,
// 16 Guide/PS — and axes are [LX, LY, RX, RY] in -1..1. The
// daemon owns that mapping; this client never remaps. The host
// reshapes pads into the RN API shape (normalizeGamepadPad in
// sevyn-rn-host.cc).
//
// Two shapes, mirroring the existing daemon clients:
//   * GamepadClient — stateless, copyable, one short-lived socket
//     per LIST/STATE call (the AudiodClient shape). Every method
//     returns ONE JSON line: the daemon's reply verbatim, or a
//     synthesized {ok:false, error} line on validation / transport
//     failure. Nothing throws, nothing hangs (each call has a
//     timeout), and nothing parses JSON beyond a one-character
//     sanity check — parsing lives in the host via JSON.parse.
//   * GamepadWatchClient — one held-open WATCH connection per
//     subscription with a reader thread (the CommsClient shape).
//     The reader never touches the JS runtime; the host queues
//     events and drains them on the JS thread. A dropped socket
//     reconnects in the background (1 s between attempts) until
//     stop(); events sent while disconnected are missed, never
//     invented — the app re-snapshots with Sevyn.gamepads().
#pragma once

#include <atomic>
#include <functional>
#include <string>
#include <thread>

namespace sevyn {

// One WATCH event line, parsed. Only `type` is guaranteed; every
// other field is present only when the daemon sent it (the has*
// flags say which) — the host hands JS exactly the fields that
// were on the wire, plus `raw` (the untouched line) so a field
// this parser does not know yet is never lost.
struct GamepadEvent {
  std::string type;  // watch | connected | disconnected | state
  std::string raw;
  bool hasIndex = false;
  int index = -1;
  bool hasId = false;
  std::string id;
  bool hasButton = false;
  int button = -1;
  bool hasAxis = false;
  int axis = -1;
  bool hasValue = false;
  double value = 0;
  bool hasPressed = false;
  bool pressed = false;
};

// Parse one WATCH line. False for anything that is not a gamepad
// event (a verb/ack reply such as {"ok":true,...}, a malformed
// line, an unknown type) — the caller drops it, never crashes.
// String fields are JSON-unescaped; numeric fields accept ints and
// floats. Field names read: type, index, id, button, axis, value,
// pressed.
bool parseGamepadEventLine(const std::string& line, GamepadEvent& out);

class GamepadClient {
 public:
  static constexpr const char* kDefaultSocketPath =
      "/run/sevyn-gamepad.sock";
  // A local socket roundtrip is sub-millisecond; 500 ms only
  // bounds a wedged daemon, because the host's snapshot verbs are
  // synchronous (Sevyn.gamepads) and must never stall an app.
  static constexpr int kDefaultTimeoutMs = 500;

  // Socket path from SEVYN_GAMEPAD_SOCK when set, else the default.
  static std::string defaultSocketPath();

  // Build a synthesized {ok:false,code,error} JSON line (message is
  // JSON-escaped). Used for validation/transport failures.
  static std::string errorJson(const std::string& code,
                               const std::string& message);

  explicit GamepadClient(std::string socketPath = defaultSocketPath(),
                         int timeoutMs = kDefaultTimeoutMs);

  // Validated verbs. Each returns the daemon's reply line, or a
  // synthesized error line. Never throws.
  std::string list() const;
  std::string state(int index) const;
  // Play force-feedback rumble (daemon RUMBLE verb, FF_RUMBLE):
  // strong/weak magnitudes 0..1, duration 0..5000 ms. Returns
  // the daemon's reply line ({ok:true} or {ok:false,error} —
  // e.g. a pad with no FF_RUMBLE is an honest error, never a
  // fake success), or a synthesized error line.
  std::string rumble(int index, double strong, double weak, int ms) const;

 private:
  // One line out, one reply line back (or a synthesized error line).
  std::string roundtrip(const std::string& line) const;

  std::string socketPath_;
  int timeoutMs_;
};

class GamepadWatchClient {
 public:
  // Called on the reader thread for each WATCH event. Must not
  // touch the JS runtime; queue the event and return.
  using Handler = std::function<void(const GamepadEvent&)>;

  GamepadWatchClient();
  explicit GamepadWatchClient(std::string socketPath);
  ~GamepadWatchClient();

  GamepadWatchClient(const GamepadWatchClient&) = delete;
  GamepadWatchClient& operator=(const GamepadWatchClient&) = delete;

  void setHandler(Handler h) { handler_ = h; }
  // Connect, send WATCH, and start the reader thread. False when
  // sevyn-gamepadd cannot be reached — no thread is left running
  // (the host throws; the app falls back to polling gamepads()).
  // True means the subscription is live; the daemon's first WATCH
  // line ({"type":"watch","pads":[...]}) arrives as an event.
  bool start();
  void stop();
  bool running() const { return thread_.joinable(); }

 private:
  // One connect + WATCH attempt: returns the connected fd, or -1.
  int connectAndWatch();
  void run();

  std::string socketPath_;
  Handler handler_;
  std::thread thread_;
  std::atomic<bool> stopping_{false};
  // Connected socket, so stop() can wake the blocking read in run()
  // with shutdown() instead of joining until the next event.
  std::atomic<int> fd_{-1};
};

}  // namespace sevyn
