// SevynOS v2 Stage 5 — compositor bridge client (see
// compositor-bridge.h).
//
// Bridge v1 wire shape (Genesis compositor/src/runtime_bridge.rs):
// one JSON object per line, {"v":1,"op":"adopt","session":
// "runtime:<pid>","chromium_pid":<pid>,"rect":{"x":..,"y":..,
// "w":..,"h":..}}; the reply is one JSON line, {"v":1,"ok":true,
// "op":"adopt"} or {"v":1,"ok":false,"op":"adopt","error":"..."}.
// Events arrive unsolicited on the same connection:
// {"v":1,"event":"chromium_died","session":"runtime:<pid>"}.
//
// The client parses JSON by substring, not by a JSON library —
// the host links no JSON parser, and the shapes here are fixed:
// "ok":true, "op":"<op>", "error":"<string>",
// "event":"<name>", "session":"<id>". A reply that does not parse
// is a compositor failure, not a retry: the op returns false with
// the line (truncated) as the error.
#include "compositor-bridge.h"

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <poll.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include "common.h"
#include "menu-json.h"

namespace sevyn {

namespace {

// True when the JSON line carries "ok":true (allowing whitespace).
bool jsonOk(const std::string& line) {
  const char* p = strstr(line.c_str(), "\"ok\"");
  if (!p)
    return false;
  p = strchr(p + 4, ':');
  if (!p)
    return false;
  p++;
  while (*p == ' ' || *p == '\t')
    p++;
  return strncmp(p, "true", 4) == 0;
}

// The string value of "key":"..." in a flat JSON line, or "" when
// absent. No escape handling: the bridge's error/session strings
// never contain quotes or backslashes (they are fixed tokens and
// "runtime:<pid>").
std::string jsonStringField(const std::string& line, const char* key) {
  std::string pat = std::string("\"") + key + "\"";
  size_t at = line.find(pat);
  if (at == std::string::npos)
    return "";
  size_t colon = line.find(':', at + pat.size());
  if (colon == std::string::npos)
    return "";
  size_t q1 = line.find('"', colon + 1);
  if (q1 == std::string::npos)
    return "";
  size_t q2 = line.find('"', q1 + 1);
  if (q2 == std::string::npos)
    return "";
  return line.substr(q1 + 1, q2 - q1 - 1);
}

// The bool value of "key":true/false in a flat JSON line, or false
// when absent or not a bool literal. (The lock-status reply's
// "locked" field.)
bool jsonBoolField(const std::string& line, const char* key) {
  std::string pat = std::string("\"") + key + "\"";
  size_t at = line.find(pat);
  if (at == std::string::npos)
    return false;
  size_t colon = line.find(':', at + pat.size());
  if (colon == std::string::npos)
    return false;
  size_t p = colon + 1;
  while (p < line.size() && (line[p] == ' ' || line[p] == '\t'))
    p++;
  return line.compare(p, 4, "true") == 0;
}

// The largest value of every "key":<number> in a JSON line, or -1
// when the key never appears with a number. (The idle-state reply
// carries one "idle_secs" per output; the lock trigger wants the
// longest-idle output — one active output must not mask an idle
// one.)
long long jsonMaxNumberField(const std::string& line, const char* key) {
  std::string pat = std::string("\"") + key + "\":";
  long long best = -1;
  size_t at = 0;
  while ((at = line.find(pat, at)) != std::string::npos) {
    size_t p = at + pat.size();
    while (p < line.size() && (line[p] == ' ' || line[p] == '\t'))
      p++;
    if (p < line.size() && line[p] >= '0' && line[p] <= '9') {
      long long v = 0;
      while (p < line.size() && line[p] >= '0' && line[p] <= '9') {
        v = v * 10 + (line[p] - '0');
        p++;
      }
      if (v > best)
        best = v;
    }
    at = p;
  }
  return best;
}

std::string rectJson(const ContentRect& r) {
  char buf[128];
  snprintf(buf, sizeof(buf), "{\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d}", r.x, r.y,
           r.w, r.h);
  return buf;
}

} // namespace

std::string ContentRect::str() const {
  char buf[64];
  snprintf(buf, sizeof(buf), "%d,%d,%dx%d", x, y, w, h);
  return buf;
}

std::string CompositorBridge::defaultSocketPath() {
  const char* override = getenv("SEVYN_COMPOSITOR_SOCK");
  if (override && *override)
    return override;
  const char* runtimeDir = getenv("XDG_RUNTIME_DIR");
  if (runtimeDir && *runtimeDir)
    return std::string(runtimeDir) + "/sevyn-compositor.sock";
  return "/run/sevyn-compositor.sock";
}

CompositorBridge::CompositorBridge(std::string socketPath)
    : socketPath_(socketPath.empty() ? defaultSocketPath()
                                     : std::move(socketPath)) {}

CompositorBridge::~CompositorBridge() { stop(); }

void CompositorBridge::stop() {
  {
    std::lock_guard<std::mutex> lk(inboxMutex_);
    if (stopping_)
      return;
    stopping_ = true;
  }
  int fd = fd_.exchange(-1);
  if (fd >= 0) {
    shutdown(fd, SHUT_RDWR);
    close(fd);
  }
  {
    std::lock_guard<std::mutex> lk(inboxMutex_);
    replyReady_ = true;
    pendingReply_.clear();
  }
  inboxCv_.notify_all();
  if (reader_.joinable())
    reader_.join();
}

bool CompositorBridge::ensureConnected() {
  if (fd_.load() >= 0)
    return true;
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0)
    return false;
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", socketPath_.c_str());
  if (connect(fd, (sockaddr*)&addr, sizeof(addr)) != 0) {
    close(fd);
    return false;
  }
  int expected = -1;
  if (!fd_.compare_exchange_strong(expected, fd)) {
    // A racing thread connected first; drop ours.
    close(fd);
    return true;
  }
  {
    std::lock_guard<std::mutex> lk(inboxMutex_);
    if (!readerStarted_) {
      readerStarted_ = true;
      reader_ = std::thread([this] { readLoop(); });
    }
  }
  return true;
}

void CompositorBridge::dropLocked() {
  int fd = fd_.exchange(-1);
  if (fd >= 0) {
    shutdown(fd, SHUT_RDWR);
    close(fd);
  }
  replyReady_ = true;
  pendingReply_.clear();
  inboxCv_.notify_all();
}

bool CompositorBridge::sendOpReply(const std::string& op,
                                   const std::string& json,
                                   std::string& reply, std::string& error) {
  // Arm the waiter BEFORE writing: on loopback the reply can
  // arrive before this thread would otherwise set waitingOp_,
  // and the reader would discard it as a reply nobody waits for.
  {
    std::lock_guard<std::mutex> lk(inboxMutex_);
    waitingOp_ = op;
    replyReady_ = false;
    pendingReply_.clear();
  }
  if (!ensureConnected()) {
    std::lock_guard<std::mutex> lk(inboxMutex_);
    waitingOp_.clear();
    error = "compositor unavailable";
    return false;
  }
  int fd = fd_.load();
  if (fd < 0) {
    std::lock_guard<std::mutex> lk(inboxMutex_);
    waitingOp_.clear();
    error = "compositor unavailable";
    return false;
  }
  std::string line = json + "\n";
  ssize_t sent = 0;
  while (sent < (ssize_t)line.size()) {
    ssize_t n = write(fd, line.data() + sent, line.size() - sent);
    if (n <= 0) {
      if (n < 0 && errno == EINTR)
        continue;
      std::lock_guard<std::mutex> lk(inboxMutex_);
      waitingOp_.clear();
      dropLocked();
      error = "compositor unavailable";
      return false;
    }
    sent += n;
  }
  std::unique_lock<std::mutex> lk(inboxMutex_);
  bool got = inboxCv_.wait_for(
      lk, std::chrono::milliseconds(kReplyTimeoutMs),
      [this] { return replyReady_ || stopping_; });
  waitingOp_.clear();
  if (!got || stopping_ || pendingReply_.empty()) {
    // Timed out (or stopped): the connection is suspect — drop it
    // so the next op reconnects instead of reading a stale reply
    // as its own.
    dropLocked();
    error = stopping_ ? "compositor unavailable" : "compositor timeout";
    return false;
  }
  reply = pendingReply_;
  pendingReply_.clear();
  lk.unlock();
  return true;
}

bool CompositorBridge::sendOp(const std::string& op, const std::string& json,
                              std::string& error) {
  std::string reply;
  if (!sendOpReply(op, json, reply, error))
    return false;
  if (jsonOk(reply))
    return true;
  std::string err = jsonStringField(reply, "error");
  error = err.empty() ? "compositor error: " + reply.substr(0, 128) : err;
  return false;
}

void CompositorBridge::readLoop() {
  std::string buf;
  char chunk[4096];
  while (!stopping_) {
    int fd = fd_.load();
    if (fd < 0) {
      // No connection yet (or dropped): wait to be woken by a
      // connect, then re-read the fd.
      std::this_thread::sleep_for(std::chrono::milliseconds(20));
      continue;
    }
    pollfd pfd{fd, POLLIN, 0};
    int pr = poll(&pfd, 1, 100);
    if (pr < 0) {
      if (errno == EINTR)
        continue;
      break;
    }
    if (pr == 0)
      continue;
    if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) {
      // The compositor went away (or closed our connection): the
      // adoption it recorded is gone with it. Read the flag
      // BEFORE dropLocked() clears the fd, or it is always false.
      bool wasConnected = fd_.load() >= 0;
      {
        std::lock_guard<std::mutex> lk(inboxMutex_);
        dropLocked();
      }
      buf.clear();
      if (wasConnected && disconnectHandler_)
        disconnectHandler_();
      continue;
    }
    ssize_t n = read(fd, chunk, sizeof(chunk));
    if (n < 0) {
      if (errno == EINTR || errno == EAGAIN)
        continue;
      break;
    }
    if (n == 0) {
      // EOF: the compositor closed the connection. Same read of
      // the flag before the drop as the POLLERR branch above.
      bool wasConnected = fd_.load() >= 0;
      {
        std::lock_guard<std::mutex> lk(inboxMutex_);
        dropLocked();
      }
      buf.clear();
      if (wasConnected && disconnectHandler_)
        disconnectHandler_();
      continue;
    }
    buf.append(chunk, n);
    size_t nl;
    while ((nl = buf.find('\n')) != std::string::npos) {
      std::string line = buf.substr(0, nl);
      buf.erase(0, nl + 1);
      if (!line.empty() && line.back() == '\r')
        line.pop_back();
      if (line.empty())
        continue;
      std::string event = jsonStringField(line, "event");
      if (!event.empty()) {
        if (eventHandler_)
          eventHandler_(line);
        continue;
      }
      std::string op = jsonStringField(line, "op");
      std::lock_guard<std::mutex> lk(inboxMutex_);
      if (!op.empty() && op == waitingOp_) {
        pendingReply_ = line;
        replyReady_ = true;
        inboxCv_.notify_all();
      }
      // A reply for an op nobody is waiting for (a late reply
      // after a timeout dropped the connection) is discarded:
      // the timed-out op already failed, and the line must never
      // be mistaken for the next op's reply.
    }
  }
}

bool CompositorBridge::ping(std::string& error) {
  return sendOp("ping", "{\"v\":1,\"op\":\"ping\"}", error);
}

bool CompositorBridge::adopt(const std::string& session, int chromiumPid,
                             const ContentRect& rect, std::string& error) {
  char buf[512];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"adopt\",\"session\":\"%s\",\"chromium_pid\":%d,"
           "\"rect\":%s}",
           session.c_str(), chromiumPid, rectJson(rect).c_str());
  return sendOp("adopt", buf, error);
}

bool CompositorBridge::moveAdoption(const std::string& session,
                                    const ContentRect& rect,
                                    std::string& error) {
  char buf[512];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"move\",\"session\":\"%s\",\"rect\":%s}",
           session.c_str(), rectJson(rect).c_str());
  return sendOp("move", buf, error);
}

bool CompositorBridge::resizeAdoption(const std::string& session,
                                      const ContentRect& rect,
                                      std::string& error) {
  char buf[512];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"resize\",\"session\":\"%s\",\"rect\":%s}",
           session.c_str(), rectJson(rect).c_str());
  return sendOp("resize", buf, error);
}

bool CompositorBridge::releaseAdoption(const std::string& session,
                                       std::string& error) {
  char buf[256];
  snprintf(buf, sizeof(buf), "{\"v\":1,\"op\":\"release\",\"session\":\"%s\"}",
           session.c_str());
  return sendOp("release", buf, error);
}

// Menus (M4, design §5.4). One menu per op; the request JSON is
// built here from the caller-supplied documents (menu-json.h) and
// the fixed session shape ("runtime:<pid>", no escaping needed —
// the same fixed token the adopt op sends). A line that would
// exceed the bridge's 4 KB incoming-line cap is refused before
// it is sent: Genesis drops the connection past the cap, and a
// dropped connection loses the registered menus with it.
bool CompositorBridge::adoptGame(const std::string& session,
                                 int daemonPid,
                                 const ContentRect& rect,
                                 std::string& error) {
  char buf[512];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"adopt\",\"kind\":\"game\",\"session\":\"%s\","
           "\"chromium_pid\":%d,\"rect\":%s}",
           session.c_str(), daemonPid, rectJson(rect).c_str());
  return sendOp("adopt", buf, error);
}

bool CompositorBridge::moveGameAdoption(const std::string& session,
                                        const ContentRect& rect,
                                        std::string& error) {
  char buf[512];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"move\",\"kind\":\"game\",\"session\":\"%s\","
           "\"rect\":%s}",
           session.c_str(), rectJson(rect).c_str());
  return sendOp("move", buf, error);
}

bool CompositorBridge::resizeGameAdoption(const std::string& session,
                                          const ContentRect& rect,
                                          std::string& error) {
  char buf[512];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"resize\",\"kind\":\"game\",\"session\":\"%s\","
           "\"rect\":%s}",
           session.c_str(), rectJson(rect).c_str());
  return sendOp("resize", buf, error);
}

bool CompositorBridge::releaseGameAdoption(const std::string& session,
                                           std::string& error) {
  char buf[256];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"release\",\"kind\":\"game\",\"session\":\"%s\"}",
           session.c_str());
  return sendOp("release", buf, error);
}

bool CompositorBridge::menuSet(const std::string& session,
                               const std::string& menuJson,
                               std::string& error) {
  std::string json = "{\"v\":1,\"op\":\"menu-set\",\"session\":\"" + session +
                     "\",\"menu\":" + menuJson + "}";
  if (json.size() + 1 > kMaxBridgeLineBytes) {
    error = "menu exceeds bridge line cap";
    return false;
  }
  return sendOp("menu-set", json, error);
}

bool CompositorBridge::menuClear(const std::string& session,
                                 std::string& error) {
  std::string json =
      "{\"v\":1,\"op\":\"menu-clear\",\"session\":\"" + session + "\"}";
  return sendOp("menu-clear", json, error);
}

bool CompositorBridge::menuOpenById(const std::string& session,
                                    const std::string& menuId, int x, int y,
                                    std::string& error) {
  char buf[64];
  snprintf(buf, sizeof(buf), ",\"x\":%d,\"y\":%d}", x, y);
  std::string json = "{\"v\":1,\"op\":\"menu-open\",\"session\":\"" + session +
                     "\",\"menu\":\"" + jsonEscape(menuId) + "\"" + buf;
  if (json.size() + 1 > kMaxBridgeLineBytes) {
    error = "menu exceeds bridge line cap";
    return false;
  }
  return sendOp("menu-open", json, error);
}

bool CompositorBridge::menuOpenInline(const std::string& session,
                                      const std::string& itemsJson, int x,
                                      int y, std::string& error) {
  char buf[64];
  snprintf(buf, sizeof(buf), ",\"x\":%d,\"y\":%d}", x, y);
  std::string json = "{\"v\":1,\"op\":\"menu-open\",\"session\":\"" + session +
                     "\",\"items\":" + itemsJson + buf;
  if (json.size() + 1 > kMaxBridgeLineBytes) {
    error = "menu exceeds bridge line cap";
    return false;
  }
  return sendOp("menu-open", json, error);
}

bool CompositorBridge::menuClose(const std::string& session,
                                 std::string& error) {
  std::string json =
      "{\"v\":1,\"op\":\"menu-close\",\"session\":\"" + session + "\"}";
  return sendOp("menu-close", json, error);
}

// Displays (P5, Genesis `display.rs`). The status reply carries
// the mode + outputs + modes, so it returns the reply line itself
// (the caller parses it); a non-ok reply is still a failure, with
// the compositor's error. The mode/output ops only arm the change.
bool CompositorBridge::displayStatus(std::string& statusJson,
                                     std::string& error) {
  std::string reply;
  if (!sendOpReply("display-status", "{\"v\":1,\"op\":\"display-status\"}",
                   reply, error))
    return false;
  if (jsonOk(reply)) {
    statusJson = reply;
    return true;
  }
  std::string err = jsonStringField(reply, "error");
  error = err.empty() ? "compositor error: " + reply.substr(0, 128) : err;
  return false;
}

bool CompositorBridge::workspaceList(std::string& listJson,
                                     std::string& error) {
  std::string reply;
  if (!sendOpReply("workspace-list",
                   "{\"v\":1,\"op\":\"workspace-list\"}", reply, error))
    return false;
  if (jsonOk(reply)) {
    listJson = reply;
    return true;
  }
  std::string err = jsonStringField(reply, "error");
  error = err.empty() ? "compositor error: " + reply.substr(0, 128) : err;
  return false;
}

bool CompositorBridge::workspaceSwitch(int index, std::string& listJson,
                                       std::string& error) {
  char buf[128];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"workspace-switch\",\"index\":%d}", index);
  std::string reply;
  if (!sendOpReply("workspace-switch", buf, reply, error))
    return false;
  if (jsonOk(reply)) {
    listJson = reply;
    return true;
  }
  std::string err = jsonStringField(reply, "error");
  error = err.empty() ? "compositor error: " + reply.substr(0, 128) : err;
  return false;
}

// Lock (P4, Genesis `idle.rs` + `session_lock.rs`): the idle-state
// reply carries one "idle_secs" per output (the compositor's
// last-activity clock, all input included); the longest-idle output
// is the trigger's clock. The lock-status reply carries the live
// locked state ("locked":true/false) — the `sevyn lock status`
// verb cannot answer that (it only reads the passcode record), so
// the shell's triggers ask the bridge instead. Both fail the same
// way as displayStatus when the compositor cannot be reached.
bool CompositorBridge::idleSecs(long long& secs, std::string& error) {
  std::string reply;
  if (!sendOpReply("idle-state", "{\"v\":1,\"op\":\"idle-state\"}", reply,
                   error))
    return false;
  if (!jsonOk(reply)) {
    std::string err = jsonStringField(reply, "error");
    error = err.empty() ? "compositor error: " + reply.substr(0, 128) : err;
    return false;
  }
  secs = jsonMaxNumberField(reply, "idle_secs");
  return true;
}

bool CompositorBridge::lockStatus(bool& locked, std::string& error) {
  std::string reply;
  if (!sendOpReply("lock-status", "{\"v\":1,\"op\":\"lock-status\"}", reply,
                   error))
    return false;
  if (!jsonOk(reply)) {
    std::string err = jsonStringField(reply, "error");
    error = err.empty() ? "compositor error: " + reply.substr(0, 128) : err;
    return false;
  }
  locked = jsonBoolField(reply, "locked");
  return true;
}

bool CompositorBridge::displayMode(const std::string& mode,
                                   const std::string& side,
                                   std::string& error) {
  std::string json = "{\"v\":1,\"op\":\"display-mode\",\"mode\":\"" + mode +
                     "\",\"side\":\"" + side + "\"}";
  return sendOp("display-mode", json, error);
}

bool CompositorBridge::displayOutput(const std::string& output, int w, int h,
                                     std::string& error) {
  char buf[256];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"display-output\",\"output\":\"%s\",\"w\":%d,"
           "\"h\":%d}",
           output.c_str(), w, h);
  return sendOp("display-output", buf, error);
}

// Windows (P6, Genesis `window_ops.rs` + `always_on_top.rs`).
// The session is the fixed "runtime:<pid>" token (no escaping
// needed — the same fixed token the adopt op sends).
bool CompositorBridge::windowAlwaysOnTop(const std::string& session,
                                         bool alwaysOnTop,
                                         std::string& error) {
  std::string json = "{\"v\":1,\"op\":\"window-always-on-top\",\"session\":\"" +
                     session + "\",\"always_on_top\":" +
                     (alwaysOnTop ? "true" : "false") + "}";
  return sendOp("window-always-on-top", json, error);
}

// Text input (gap unit 18, Genesis `window_ops.rs` +
// `shortcuts.rs`). The session is the fixed "runtime:<pid>" token
// (no escaping needed — the same fixed token the adopt op sends).
bool CompositorBridge::textInputActive(const std::string& session,
                                       bool active, std::string& error) {
  std::string json = "{\"v\":1,\"op\":\"text-input-active\",\"session\":\"" +
                     session + "\",\"active\":" +
                     (active ? "true" : "false") + "}";
  return sendOp("text-input-active", json, error);
}

bool CompositorBridge::windowResize(const std::string& session, int w, int h,
                                    std::string& error) {
  char buf[256];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"window-resize\",\"session\":\"%s\",\"w\":%d,"
           "\"h\":%d}",
           session.c_str(), w, h);
  return sendOp("window-resize", buf, error);
}

// Window status / move (off-screen self-heal). Both replies
// carry the window's state, so both go through replyOp and
// return the reply line itself, like displayStatus.
bool CompositorBridge::windowStatus(const std::string& session,
                                    std::string& replyJson,
                                    std::string& error) {
  std::string json =
      "{\"v\":1,\"op\":\"window-status\",\"session\":\"" + session + "\"}";
  return replyOp("window-status", json, replyJson, error);
}

bool CompositorBridge::windowMove(const std::string& session, int x, int y,
                                  std::string& replyJson,
                                  std::string& error) {
  char buf[256];
  snprintf(buf, sizeof(buf),
           "{\"v\":1,\"op\":\"window-move\",\"session\":\"%s\",\"x\":%d,"
           "\"y\":%d}",
           session.c_str(), x, y);
  return replyOp("window-move", buf, replyJson, error);
}

// Genesis shell follow-ups (pin 79f20e41). The shapes are the
// bridge ops Genesis merged in #76/#78/#80/#81/#83/#84; the
// client-side validation mirrors Genesis's refusals so a bad
// call is a false return, not a malformed-request round trip —
// and never a dropped connection (the 4 KB line cap).
bool CompositorBridge::replyOp(const std::string& op, const std::string& json,
                               std::string& replyJson, std::string& error) {
  std::string reply;
  if (!sendOpReply(op, json, reply, error))
    return false;
  if (jsonOk(reply)) {
    replyJson = reply;
    return true;
  }
  std::string err = jsonStringField(reply, "error");
  error = err.empty() ? "compositor error: " + reply.substr(0, 128) : err;
  return false;
}

namespace {

// `#RRGGBB` exactly — Genesis MenuAppearance::parse_accent.
bool isAccentHex(const std::string& s) {
  if (s.size() != 7 || s[0] != '#')
    return false;
  for (size_t i = 1; i < s.size(); i++) {
    char c = s[i];
    bool hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
               (c >= 'A' && c <= 'F');
    if (!hex)
      return false;
  }
  return true;
}

} // namespace

bool CompositorBridge::menuAppearance(const std::string& mode,
                                      const std::string& accent,
                                      std::string& error) {
  if (mode.empty() && accent.empty()) {
    error = "malformed request";
    return false;
  }
  if (!mode.empty() && mode != "light" && mode != "dark") {
    error = "malformed request";
    return false;
  }
  if (!accent.empty() && !isAccentHex(accent)) {
    error = "malformed request";
    return false;
  }
  std::string json = "{\"v\":1,\"op\":\"menu-appearance\"";
  if (!mode.empty())
    json += ",\"mode\":\"" + mode + "\"";
  if (!accent.empty())
    json += ",\"accent\":\"" + accent + "\"";
  json += "}";
  return sendOp("menu-appearance", json, error);
}

bool CompositorBridge::placementPolicy(const std::string& policy,
                                       std::string& error) {
  if (policy != "cascade" && policy != "center") {
    error = "malformed request";
    return false;
  }
  return sendOp("placement-policy",
                "{\"v\":1,\"op\":\"placement-policy\",\"policy\":\"" + policy +
                    "\"}",
                error);
}

bool CompositorBridge::backdropBlur(const std::string& id,
                                    const std::string& output, int x, int y,
                                    int w, int h, double radius,
                                    std::string& error) {
  if (id.empty() || w <= 0 || h <= 0 || w > 65535 || h > 65535) {
    error = "malformed request";
    return false;
  }
  char buf[128];
  snprintf(buf, sizeof(buf), ",\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d,\"radius\":%g}",
           x, y, w, h, radius);
  std::string json = "{\"v\":1,\"op\":\"backdrop-blur\",\"id\":\"" +
                     jsonEscape(id) + "\"";
  if (!output.empty())
    json += ",\"output\":\"" + jsonEscape(output) + "\"";
  json += buf;
  return sendOp("backdrop-blur", json, error);
}

bool CompositorBridge::backdropBlurClear(const std::string& id,
                                         std::string& error) {
  if (id.empty()) {
    error = "malformed request";
    return false;
  }
  return sendOp("backdrop-blur",
                "{\"v\":1,\"op\":\"backdrop-blur\",\"id\":\"" + jsonEscape(id) +
                    "\",\"enabled\":false}",
                error);
}

bool CompositorBridge::displayPrimary(const std::string& output,
                                      std::string& error) {
  if (output.empty()) {
    error = "malformed request";
    return false;
  }
  return sendOp("display-primary",
                "{\"v\":1,\"op\":\"display-primary\",\"output\":\"" +
                    jsonEscape(output) + "\"}",
                error);
}

bool CompositorBridge::lockSubscribe(bool& locked, std::string& error) {
  std::string reply;
  if (!replyOp("lock-subscribe", "{\"v\":1,\"op\":\"lock-subscribe\"}", reply,
               error))
    return false;
  locked = jsonBoolField(reply, "locked");
  return true;
}

bool CompositorBridge::tilingMode(int enabled, int index,
                                  std::string& replyJson,
                                  std::string& error) {
  std::string json = "{\"v\":1,\"op\":\"tiling-mode\"";
  if (enabled >= 0)
    json += std::string(",\"enabled\":") + (enabled ? "true" : "false");
  if (index >= 0)
    json += ",\"index\":" + std::to_string(index);
  json += "}";
  return replyOp("tiling-mode", json, replyJson, error);
}

bool CompositorBridge::tilingState(int index, std::string& replyJson,
                                   std::string& error) {
  std::string json = "{\"v\":1,\"op\":\"tiling-state\"";
  if (index >= 0)
    json += ",\"index\":" + std::to_string(index);
  json += "}";
  return replyOp("tiling-state", json, replyJson, error);
}

bool CompositorBridge::dragStart(
    const std::vector<std::pair<std::string, std::string>>& items,
    const std::vector<std::string>& actions, std::string& replyJson,
    std::string& error) {
  if (items.empty() || items.size() > 8 || actions.empty()) {
    error = "malformed request";
    return false;
  }
  std::string json = "{\"v\":1,\"op\":\"drag-start\",\"drag\":{\"items\":[";
  bool first = true;
  for (const auto& item : items) {
    if (item.first.empty() || item.second.empty()) {
      error = "malformed request";
      return false;
    }
    if (!first)
      json += ",";
    first = false;
    json += "{\"mime\":\"" + jsonEscape(item.first) + "\",\"data\":\"" +
            jsonEscape(item.second) + "\"}";
  }
  json += "],\"actions\":[";
  first = true;
  for (const std::string& action : actions) {
    if (action != "copy" && action != "move" && action != "ask") {
      error = "malformed request";
      return false;
    }
    if (!first)
      json += ",";
    first = false;
    json += "\"" + action + "\"";
  }
  json += "]}}";
  if (json.size() + 1 > kMaxBridgeLineBytes) {
    error = "drag exceeds bridge line cap";
    return false;
  }
  return replyOp("drag-start", json, replyJson, error);
}

bool CompositorBridge::dragState(std::string& replyJson, std::string& error) {
  return replyOp("drag-state", "{\"v\":1,\"op\":\"drag-state\"}", replyJson,
                 error);
}

bool CompositorBridge::globalShortcutsBind(
    const std::string& session,
    const std::vector<std::vector<std::string>>& shortcuts,
    std::string& replyJson, std::string& error) {
  if (session.empty() || shortcuts.size() > 32) {
    error = "malformed request";
    return false;
  }
  std::string json = "{\"v\":1,\"op\":\"global-shortcuts-bind\",\"session\":\"" +
                     session + "\",\"shortcuts\":[";
  bool first = true;
  for (const auto& shortcut : shortcuts) {
    if (shortcut.size() != 3 || shortcut[0].empty()) {
      error = "malformed request";
      return false;
    }
    if (!first)
      json += ",";
    first = false;
    json += "{\"id\":\"" + jsonEscape(shortcut[0]) +
            "\",\"description\":\"" + jsonEscape(shortcut[1]) +
            "\",\"preferred_trigger\":\"" + jsonEscape(shortcut[2]) + "\"}";
  }
  json += "]}";
  if (json.size() + 1 > kMaxBridgeLineBytes) {
    error = "shortcuts exceed bridge line cap";
    return false;
  }
  return replyOp("global-shortcuts-bind", json, replyJson, error);
}

bool CompositorBridge::globalShortcutsList(const std::string& session,
                                           std::string& replyJson,
                                           std::string& error) {
  std::string json = "{\"v\":1,\"op\":\"global-shortcuts-list\"";
  if (!session.empty())
    json += ",\"session\":\"" + jsonEscape(session) + "\"";
  json += "}";
  return replyOp("global-shortcuts-list", json, replyJson, error);
}

bool CompositorBridge::globalShortcutsUnbind(const std::string& session,
                                             const std::string& id,
                                             std::string& replyJson,
                                             std::string& error) {
  if (session.empty()) {
    error = "malformed request";
    return false;
  }
  std::string json =
      "{\"v\":1,\"op\":\"global-shortcuts-unbind\",\"session\":\"" +
      jsonEscape(session) + "\"";
  if (!id.empty())
    json += ",\"id\":\"" + jsonEscape(id) + "\"";
  json += "}";
  return replyOp("global-shortcuts-unbind", json, replyJson, error);
}

} // namespace sevyn
