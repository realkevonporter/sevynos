// SevynOS v2 M2 — statusd subscriber for the RN host.
//
// Connects to sevyn-statusd, subscribes, and forwards STATUS broadcasts
// to the host on a background thread. Same line-buffering as the
// status-client fix: a STATUS line can arrive split across reads (or
// coalesced with the next one), so bytes accumulate into a line buffer
// and only complete lines are delivered.
#pragma once

#include <atomic>
#include <functional>
#include <string>
#include <thread>

namespace sevyn {

class StatusClient {
 public:
  // Called on the subscriber thread for each STATUS broadcast.
  using Handler = std::function<void(const std::string& key,
                                     const std::string& value)>;
  StatusClient();
  ~StatusClient();

  StatusClient(const StatusClient&) = delete;
  StatusClient& operator=(const StatusClient&) = delete;

  void setHandler(Handler h) { handler_ = h; }
  void start();
  void stop();

  // Publish one statusd key (SET <key> <value> on
  // /run/sevyn-status.sock, fire-and-forget — statusd sends no reply,
  // it broadcasts the new value). The same line sevyn-aid's
  // status_set() sends; any client may SET, the daemon is not
  // special. False when statusd cannot be reached. Keys and values
  // are single tokens by convention (statusd splits on spaces).
  static bool setValue(const std::string& key, const std::string& value);

 private:
  void run();

  Handler handler_;
  std::thread thread_;
  std::atomic<bool> stopping_{false};
  // Connected socket, so stop() can wake the blocking read in run()
  // with shutdown() instead of joining until the next broadcast.
  std::atomic<int> fd_{-1};
};

} // namespace sevyn
