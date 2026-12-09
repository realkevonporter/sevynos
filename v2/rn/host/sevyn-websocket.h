// SevynOS v2 — a host WebSocket client (RFC 6455) for the RN runtime.
//
// One WsClient = one socket + one reader thread. The client is JSI-free:
// it talks to its owner through a plain std::function callback, invoked
// from the reader thread — the callback must never touch the JS runtime
// (the host's callback only moves events into the main-loop drain queue,
// exactly like the commsd push path).
//
// Transport reuses `sevyn net fetch`'s verified model (v2/update/sevyn.c
// and the B2 host fetch): staged CA bundle (/etc/ssl/certs/
// ca-certificates.crt, SEVYN_NET_CA_BUNDLE overrides it),
// SSL_VERIFY_PEER, SSL_set1_host + SNI, fail-closed. The TLS connect +
// wrap are reproduced here rather than shared with the B2 fetch — that
// file lives on PR #413 (not in main yet), and extracting a shared
// sevyn-tls-connect is a later cleanup, not this PR.
//
// Failure modes: bad URL, DNS failure, refused connection (fast-fail),
// TLS failure, non-101 response, bad Sec-WebSocket-Accept, protocol
// error, over-cap message — all delivered as Error + Close(1006),
// never a crash, never a hang, never a blocked JS thread.
#pragma once

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace sevyn {

// One WebSocket event, delivered to the owner's callback from the
// reader thread.
struct WsEvent {
  enum class Type { Open, MessageText, MessageBinary, Error, Close };
  Type type = Type::Error;
  // Open: the subprotocol the server accepted ("" when none).
  std::string protocol;
  // MessageText: the text. Error: the failure reason. Close: the
  // close reason ("" when none).
  std::string text;
  // MessageBinary: the payload bytes.
  std::vector<uint8_t> data;
  // Close: the close code (1000 normal, 1006 abnormal, 1009 over-cap).
  int code = 1000;
  // Close: true when the close handshake completed cleanly.
  bool wasClean = false;
};

// The CA bundle the wss:// handshake verifies against. Same model as
// the B2 fetch: SEVYN_NET_CA_BUNDLE overrides the staged bundle
// (test hook), default /etc/ssl/certs/ca-certificates.crt.
const char* wsCaBundle();

// A single WebSocket connection. Create with connect(); the call
// returns immediately and the reader thread delivers Open (or Error +
// Close on failure) through the callback. All methods are safe to
// call from any thread, including the JS thread — send/close only
// enqueue; the reader thread does every socket write.
class WsClient : public std::enable_shared_from_this<WsClient> {
 public:
  using EventCallback = std::function<void(WsEvent)>;

  WsClient(const WsClient&) = delete;
  WsClient& operator=(const WsClient&) = delete;

  // Connect asynchronously to `url` (ws:// or wss://). `protocols`
  // is sent as Sec-WebSocket-Protocol (empty = none); `headers`
  // are sent verbatim as extra request headers (the host passes
  // Origin here). Returns the client; the callback receives Open
  // or Error + Close. Never throws.
  static std::shared_ptr<WsClient> connect(
      const std::string& url,
      const std::vector<std::string>& protocols,
      const std::vector<std::pair<std::string, std::string>>& headers,
      EventCallback onEvent);

  ~WsClient();

  // Queue a text / binary frame for sending. No-op once closing or
  // closed. Never blocks, never throws.
  void sendText(const std::string& text);
  void sendBinary(const uint8_t* data, size_t size);
  // Queue an empty ping frame (the peer's pong is ignored).
  void sendPing();
  // Start the close handshake: queue a close frame with `code` /
  // `reason`, wait up to 1 s for the peer's echo, then close TCP.
  // No-op once closing or closed.
  void close(uint16_t code, const std::string& reason);
  // Hard close: close TCP immediately with no close frame (the GC
  // finalizer path). Idempotent.
  void abort();

  // Bytes queued for sending but not yet written (the JS
  // `bufferedAmount`).
  size_t bufferedAmount() const;

 private:
  WsClient(std::string url, std::vector<std::string> protocols,
           std::vector<std::pair<std::string, std::string>> headers,
           EventCallback onEvent);
  void run();  // reader thread: connect + handshake + frame loop
  void post(WsEvent event);
  bool enqueueFrame(uint8_t opcode, const uint8_t* data, size_t size,
                    bool fin);
  void shutdownSocket();

  std::string url_;
  std::vector<std::string> protocols_;
  std::vector<std::pair<std::string, std::string>> headers_;
  EventCallback onEvent_;

  std::thread thread_;
  std::atomic<bool> stopRequested_{false};
  // Set by close() so a second close() is a no-op (no frame may be
  // sent after a close frame, RFC 6455 §5.5.1).
  std::atomic<bool> closeRequested_{false};
  // One Error and one Close at most, and nothing after the Close —
  // separate flags so the Error + Close failure pair is not cut
  // short (see post()).
  std::atomic<bool> errorPosted_{false};
  std::atomic<bool> closePosted_{false};

  mutable std::mutex sendMutex_;
  // Outbound frames waiting to be written (opcode, payload).
  std::vector<std::pair<uint8_t, std::vector<uint8_t>>> sendQueue_;
  size_t sendQueuedBytes_ = 0;
  // Wake pipe: send/close/abort write a byte here so the reader
  // thread's poll() wakes immediately instead of waiting on the
  // socket.
  int wakePipe_[2] = {-1, -1};
  // The socket fd, owned by the reader thread; abort() may shut it
  // down from another thread to unblock a stuck read.
  std::atomic<int> fd_{-1};
};

}  // namespace sevyn
