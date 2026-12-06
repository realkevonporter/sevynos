// SevynOS v2 — commsd push client for the RN host (P4 Messages).
//
// The host's side of commsd's SUBSCRIBE verb (see v2/comms/commsd.mjs):
// one Unix-socket connection per subscription, held open; commsd pushes
// one JSON line per timeline message event as it arrives, and this
// client turns each line into a CommsEvent for the handler. The reader
// runs on its own thread and never touches the JS runtime — the host
// queues events and drains them on the JS thread (the same shape as
// StatusClient + the exec completion queue).
//
// Reconnect: if commsd restarts or the socket drops, the reader thread
// reconnects and re-subscribes on its own (1 s between attempts) until
// stop() is called. Events sent while disconnected are missed — the
// app re-fetches with MESSAGES on its next Refresh; this client never
// invents events. A failed initial connect is reported synchronously
// by start() returning false (the host throws); it never crashes the
// host.
#pragma once

#include <atomic>
#include <functional>
#include <string>
#include <thread>

namespace sevyn {

// One pushed timeline message event — the exact shape
// Sevyn.subscribeComms(onEvent) hands to JS.
struct CommsEvent {
  std::string roomId;
  std::string eventId;
  std::string type;
  std::string sender;
  std::string body;
  long long ts = 0;
};

// Parse one commsd push line:
//   {"kind":"comms-event","roomId":"...","eventId":"...","type":"...",
//    "sender":"...","body":"...","ts":123}
// False for anything else (a verb reply, a malformed line, a
// comms-event missing a field) — the caller drops it, never crashes.
// String fields are JSON-unescaped (\", \\, \n, \uXXXX, ...); ts is
// the raw number, 0 when absent.
bool parseCommsEventLine(const std::string& line, CommsEvent& out);

class CommsClient {
 public:
  // Called on the reader thread for each pushed event. Must not touch
  // the JS runtime; queue the event and return.
  using Handler = std::function<void(const CommsEvent&)>;

  CommsClient();
  explicit CommsClient(std::string socketPath);
  ~CommsClient();

  CommsClient(const CommsClient&) = delete;
  CommsClient& operator=(const CommsClient&) = delete;

  static std::string defaultSocketPath();

  void setHandler(Handler h) { handler_ = h; }
  // Connect, SUBSCRIBE, and start the reader thread. False when
  // commsd cannot be reached or refuses the subscription — no thread
  // is left running. True means the subscription is live.
  bool start();
  void stop();
  bool running() const { return thread_.joinable(); }

 private:
  // One connect + SUBSCRIBE attempt: returns the connected fd, or -1.
  int connectAndSubscribe();
  void run();

  std::string socketPath_;
  Handler handler_;
  std::thread thread_;
  std::atomic<bool> stopping_{false};
  // Connected socket, so stop() can wake the blocking read in run()
  // with shutdown() instead of joining until the next push.
  std::atomic<int> fd_{-1};
};

}  // namespace sevyn
