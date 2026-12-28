// SevynOS v2 — gamepad client for the RN host (see gamepad-client.h).
#include "gamepad-client.h"

#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

namespace sevyn {

namespace {

// LIST grows with the pad count only; a reply past this cap is a
// broken daemon, not a controller list — fail closed instead of
// growing a buffer without bound.
constexpr size_t kMaxReplyBytes = 256 * 1024;
// Same bound for one WATCH line: drop and resync at the next
// newline instead of growing without bound.
constexpr size_t kMaxLineBytes = 256 * 1024;
// Local Unix socket: the connect either succeeds at once or is
// refused at once; the poll only bounds a wedged backlog.
constexpr int kConnectTimeoutMs = 2000;
// Between WATCH reconnect attempts. Checked in slices so stop()
// never waits out the whole second.
constexpr int kReconnectDelayMs = 1000;

std::string jsonEscape(const std::string& s) {
  std::string out;
  for (char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if ((unsigned char)c < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", (unsigned char)c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}

// Milliseconds left until deadline (steady clock), or 0 when past it.
int msLeft(struct timespec deadline) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  long ms = (deadline.tv_sec - now.tv_sec) * 1000 +
            (deadline.tv_nsec - now.tv_nsec) / 1000000;
  return ms > 0 ? (int)ms : 0;
}

struct timespec deadlineFromMs(int timeoutMs) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  struct timespec d = now;
  d.tv_sec += timeoutMs / 1000;
  d.tv_nsec += (timeoutMs % 1000) * 1000000L;
  if (d.tv_nsec >= 1000000000L) {
    d.tv_sec += 1;
    d.tv_nsec -= 1000000000L;
  }
  return d;
}

// Connect to the daemon socket (non-blocking connect bounded by
// timeoutMs, so a wedged daemon can never stall us). Returns the
// fd in blocking mode with send/recv timeouts set, or -1.
int connectDaemon(const std::string& socketPath, int timeoutMs) {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0)
    return -1;
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags >= 0)
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s",
           socketPath.c_str());
  int rc = connect(fd, (sockaddr*)&addr, sizeof(addr));
  if (rc != 0 && errno != EINPROGRESS) {
    close(fd);
    return -1;
  }
  if (rc != 0) {
    struct pollfd pfd {};
    pfd.fd = fd;
    pfd.events = POLLOUT;
    if (poll(&pfd, 1, timeoutMs) <= 0) {
      close(fd);
      return -1;
    }
    int soError = 0;
    socklen_t len = sizeof(soError);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &len) != 0 ||
        soError != 0) {
      close(fd);
      return -1;
    }
  }
  if (flags >= 0)
    fcntl(fd, F_SETFL, flags);
  struct timeval tv;
  tv.tv_sec = timeoutMs / 1000;
  tv.tv_usec = (timeoutMs % 1000) * 1000;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  return fd;
}

bool writeAll(int fd, const std::string& out) {
  size_t written = 0;
  while (written < out.size()) {
    ssize_t n = write(fd, out.data() + written, out.size() - written);
    if (n < 0) {
      if (errno == EINTR)
        continue;
      return false;
    }
    written += (size_t)n;
  }
  return true;
}

// --- WATCH line parsing (the comms-client shape) ---

// Append the UTF-8 encoding of one Unicode code point.
void appendUtf8(std::string& out, unsigned cp) {
  if (cp < 0x80) {
    out += (char)cp;
  } else if (cp < 0x800) {
    out += (char)(0xC0 | (cp >> 6));
    out += (char)(0x80 | (cp & 0x3F));
  } else if (cp < 0x10000) {
    out += (char)(0xE0 | (cp >> 12));
    out += (char)(0x80 | ((cp >> 6) & 0x3F));
    out += (char)(0x80 | (cp & 0x3F));
  } else {
    out += (char)(0xF0 | (cp >> 18));
    out += (char)(0x80 | ((cp >> 12) & 0x3F));
    out += (char)(0x80 | ((cp >> 6) & 0x3F));
    out += (char)(0x80 | (cp & 0x3F));
  }
}

// Read one JSON string value starting at line[i] == '"'. On success
// returns true and advances i past the closing quote, with the
// unescaped value in out. False on a truncated / malformed string.
bool readJsonString(const std::string& line, size_t& i,
                    std::string& out) {
  if (i >= line.size() || line[i] != '"')
    return false;
  i++;
  out.clear();
  while (i < line.size()) {
    char c = line[i++];
    if (c == '"')
      return true;
    if (c != '\\') {
      out += c;
      continue;
    }
    if (i >= line.size())
      return false;
    char e = line[i++];
    switch (e) {
      case '"': out += '"'; break;
      case '\\': out += '\\'; break;
      case '/': out += '/'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'u': {
        if (i + 4 > line.size())
          return false;
        unsigned cp = 0;
        for (int k = 0; k < 4; k++) {
          char h = line[i++];
          cp <<= 4;
          if (h >= '0' && h <= '9')
            cp |= (unsigned)(h - '0');
          else if (h >= 'a' && h <= 'f')
            cp |= (unsigned)(h - 'a' + 10);
          else if (h >= 'A' && h <= 'F')
            cp |= (unsigned)(h - 'A' + 10);
          else
            return false;
        }
        if (cp >= 0xD800 && cp <= 0xDBFF && i + 6 <= line.size() &&
            line[i] == '\\' && line[i + 1] == 'u') {
          unsigned lo = 0;
          bool ok = true;
          for (int k = 0; k < 4; k++) {
            char h = line[i + 2 + k];
            lo <<= 4;
            if (h >= '0' && h <= '9')
              lo |= (unsigned)(h - '0');
            else if (h >= 'a' && h <= 'f')
              lo |= (unsigned)(h - 'a' + 10);
            else if (h >= 'A' && h <= 'F')
              lo |= (unsigned)(h - 'A' + 10);
            else
              ok = false;
          }
          if (ok && lo >= 0xDC00 && lo <= 0xDFFF) {
            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
            i += 6;
          }
        }
        appendUtf8(out, cp);
        break;
      }
      default:
        return false;
    }
  }
  return false;
}

// Position just past `"key":` in a flat JSON line (optional spaces
// around the colon), or npos. Occurrences of the quoted key that
// are not followed by a colon are skipped — `"type":"button"` must
// not shadow the real `"button":1` field after it.
size_t keyValuePos(const std::string& line, const char* key) {
  std::string pat = std::string("\"") + key + "\"";
  size_t at = 0;
  while ((at = line.find(pat, at)) != std::string::npos) {
    size_t i = at + pat.size();
    while (i < line.size() && (line[i] == ' ' || line[i] == '\t'))
      i++;
    if (i < line.size() && line[i] == ':') {
      i++;
      while (i < line.size() && (line[i] == ' ' || line[i] == '\t'))
        i++;
      return i;
    }
    at += pat.size();
  }
  return std::string::npos;
}

// The string value of "key":"..." in a flat JSON line, or false
// when absent / not a string.
bool stringField(const std::string& line, const char* key,
                 std::string& out) {
  size_t i = keyValuePos(line, key);
  if (i == std::string::npos)
    return false;
  return readJsonString(line, i, out);
}

// The numeric value of "key":123 / "key":-0.5 in a flat JSON line,
// or false when absent / not a number.
bool numberField(const std::string& line, const char* key, double& out) {
  size_t i = keyValuePos(line, key);
  if (i == std::string::npos)
    return false;
  const char* p = line.c_str() + i;
  char* end = nullptr;
  double v = strtod(p, &end);
  if (end == p || !std::isfinite(v))
    return false;
  out = v;
  return true;
}

// The boolean value of "key":true/false, or false when absent.
bool boolField(const std::string& line, const char* key, bool& out) {
  size_t i = keyValuePos(line, key);
  if (i == std::string::npos)
    return false;
  if (line.compare(i, 4, "true") == 0) {
    out = true;
    return true;
  }
  if (line.compare(i, 5, "false") == 0) {
    out = false;
    return true;
  }
  return false;
}

void sleepSlice(int ms, const std::atomic<bool>& stopping) {
  auto deadline = std::chrono::steady_clock::now() +
                  std::chrono::milliseconds(ms);
  while (!stopping.load()) {
    if (std::chrono::steady_clock::now() >= deadline)
      return;
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
  }
}

}  // namespace

bool parseGamepadEventLine(const std::string& line, GamepadEvent& out) {
  std::string type;
  if (!stringField(line, "type", type))
    return false;
  if (type != "watch" && type != "connected" &&
      type != "disconnected" && type != "state")
    return false;
  GamepadEvent ev;
  ev.type = type;
  ev.raw = line;
  double num = 0;
  if (numberField(line, "index", num)) {
    ev.hasIndex = true;
    ev.index = (int)num;
  }
  std::string id;
  if (stringField(line, "id", id)) {
    ev.hasId = true;
    ev.id = id;
  }
  if (numberField(line, "button", num)) {
    ev.hasButton = true;
    ev.button = (int)num;
  }
  if (numberField(line, "axis", num)) {
    ev.hasAxis = true;
    ev.axis = (int)num;
  }
  if (numberField(line, "value", num)) {
    ev.hasValue = true;
    ev.value = num;
  }
  bool pressed = false;
  if (boolField(line, "pressed", pressed)) {
    ev.hasPressed = true;
    ev.pressed = pressed;
  }
  out = ev;
  return true;
}

std::string GamepadClient::defaultSocketPath() {
  const char* env = getenv("SEVYN_GAMEPAD_SOCK");
  if (env != nullptr && env[0] != '\0')
    return std::string(env);
  return std::string(kDefaultSocketPath);
}

std::string GamepadClient::errorJson(const std::string& code,
                                     const std::string& message) {
  return std::string("{\"ok\":false,\"code\":\"") + jsonEscape(code) +
         "\",\"error\":\"" + jsonEscape(message) + "\"}";
}

GamepadClient::GamepadClient(std::string socketPath, int timeoutMs)
    : socketPath_(std::move(socketPath)), timeoutMs_(timeoutMs) {}

std::string GamepadClient::list() const { return roundtrip("LIST"); }

std::string GamepadClient::state(int index) const {
  if (index < 0 || index > 63)
    return errorJson("bad-argument",
                     "Gamepad index must be an integer 0..63.");
  return roundtrip("STATE " + std::to_string(index));
}

std::string GamepadClient::rumble(int index, double strong, double weak,
                                  int ms) const {
  if (index < 0 || index > 63)
    return errorJson("bad-argument",
                     "Gamepad index must be an integer 0..63.");
  if (!std::isfinite(strong) || !std::isfinite(weak) || strong < 0 ||
      strong > 1 || weak < 0 || weak > 1)
    return errorJson("bad-argument",
                     "Rumble magnitudes must be numbers 0..1.");
  if (ms < 0 || ms > 5000)
    return errorJson("bad-argument",
                     "Rumble duration must be 0..5000 ms.");
  char buf[96];
  snprintf(buf, sizeof(buf), "RUMBLE %d %.3f %.3f %d", index, strong, weak,
           ms);
  return roundtrip(buf);
}

std::string GamepadClient::roundtrip(const std::string& line) const {
  struct timespec deadline = deadlineFromMs(timeoutMs_);
  int fd = connectDaemon(socketPath_, timeoutMs_);
  if (fd < 0)
    return errorJson("gamepad-unavailable",
                     "Cannot reach the gamepad service.");
  if (!writeAll(fd, line + "\n")) {
    close(fd);
    return errorJson("gamepad-unavailable",
                     "Cannot reach the gamepad service.");
  }
  std::string reply;
  char buf[4096];
  for (;;) {
    if (reply.size() >= kMaxReplyBytes) {
      close(fd);
      return errorJson("gamepad-unavailable",
                       "Gamepad service sent a bad reply.");
    }
    struct pollfd pfd {};
    pfd.fd = fd;
    pfd.events = POLLIN;
    int pr = poll(&pfd, 1, msLeft(deadline));
    if (pr == 0) {
      close(fd);
      return errorJson("gamepad-unavailable",
                       "Timed out waiting for the gamepad service.");
    }
    if (pr < 0) {
      if (errno == EINTR)
        continue;
      close(fd);
      return errorJson("gamepad-unavailable",
                       "Cannot reach the gamepad service.");
    }
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR)
        continue;
      close(fd);
      return errorJson("gamepad-unavailable",
                       "Cannot reach the gamepad service.");
    }
    if (n == 0) {
      close(fd);
      return errorJson(
          "gamepad-unavailable",
          "Gamepad service closed the connection without answering.");
    }
    reply.append(buf, (size_t)n);
    size_t nl = reply.find('\n');
    if (nl != std::string::npos) {
      std::string first = reply.substr(0, nl);
      close(fd);
      // Minimal sanity check — full parsing lives in JS, where JSON
      // is native. A non-JSON line is a broken daemon, not a reply.
      size_t start = first.find_first_not_of(" \t\r");
      if (start == std::string::npos || first[start] != '{')
        return errorJson("gamepad-unavailable",
                         "Gamepad service sent a bad reply.");
      return first;
    }
  }
}

GamepadWatchClient::GamepadWatchClient()
    : socketPath_(GamepadClient::defaultSocketPath()) {}

GamepadWatchClient::GamepadWatchClient(std::string socketPath)
    : socketPath_(std::move(socketPath)) {}

GamepadWatchClient::~GamepadWatchClient() { stop(); }

int GamepadWatchClient::connectAndWatch() {
  int fd = connectDaemon(socketPath_, kConnectTimeoutMs);
  if (fd < 0)
    return -1;
  if (!writeAll(fd, "WATCH\n")) {
    close(fd);
    return -1;
  }
  // Blocking reads from here on: an event may arrive at any time,
  // and stop() wakes the read with shutdown() (never a timeout).
  struct timeval tv {};
  tv.tv_sec = 0;
  tv.tv_usec = 0;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  return fd;
}

bool GamepadWatchClient::start() {
  if (thread_.joinable())
    return true;
  stopping_ = false;
  int fd = connectAndWatch();
  if (fd < 0)
    return false;
  fd_.store(fd);
  thread_ = std::thread([this] { run(); });
  return true;
}

void GamepadWatchClient::stop() {
  stopping_ = true;
  int fd = fd_.exchange(-1);
  if (fd >= 0) {
    shutdown(fd, SHUT_RDWR);
    close(fd);
  }
  if (thread_.joinable())
    thread_.join();
}

void GamepadWatchClient::run() {
  // The reader thread never throws out: a throw here would
  // std::terminate the host. Every failure below is a reconnect.
  try {
    for (;;) {
      int fd = fd_.load();
      if (fd < 0) {
        if (stopping_.load())
          return;
        fd = connectAndWatch();
        if (fd < 0) {
          sleepSlice(kReconnectDelayMs, stopping_);
          continue;
        }
        if (stopping_.load()) {
          close(fd);
          return;
        }
        fd_.store(fd);
      }
      // Read loop on the live socket: bytes accumulate into a line
      // buffer (an event can arrive split across reads, or coalesced
      // with the next one), and only complete lines reach the
      // handler. Button/axis events can arrive at pad rate — the
      // handler only queues, so this loop never stalls on JS.
      std::string buf;
      char chunk[4096];
      bool dropped = false;
      while (!stopping_.load() && !dropped) {
        ssize_t n = read(fd, chunk, sizeof(chunk));
        if (n < 0) {
          if (errno == EINTR)
            continue;
          dropped = true;
          break;
        }
        if (n == 0) {
          dropped = true;
          break;
        }
        buf.append(chunk, (size_t)n);
        if (buf.size() > kMaxLineBytes) {
          size_t nl = buf.find('\n');
          buf = (nl == std::string::npos) ? "" : buf.substr(nl + 1);
          continue;
        }
        size_t nl;
        while ((nl = buf.find('\n')) != std::string::npos) {
          std::string line = buf.substr(0, nl);
          buf.erase(0, nl + 1);
          if (line.empty())
            continue;
          GamepadEvent ev;
          if (!parseGamepadEventLine(line, ev))
            continue;
          if (handler_) {
            try {
              handler_(ev);
            } catch (...) {
              // A throwing handler must not kill the reader thread
              // (or the host): drop the event and keep reading.
            }
          }
        }
      }
      // Take ownership of the fd exactly once — stop() may already
      // have closed it (closing a reused fd number would kill a
      // stranger's socket).
      int expected = fd;
      if (fd_.compare_exchange_strong(expected, -1))
        close(fd);
      if (stopping_.load())
        return;
      sleepSlice(kReconnectDelayMs, stopping_);
    }
  } catch (...) {
    // Never let an exception escape the reader thread.
  }
}

}  // namespace sevyn
