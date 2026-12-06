// SevynOS v2 — commsd push client for the RN host (see comms-client.h).
#include "comms-client.h"

#include <cerrno>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

namespace sevyn {

namespace {

// A push line past this cap is a broken daemon, not a message — drop
// the buffered bytes and resync at the next newline instead of
// growing a buffer without bound.
constexpr size_t kMaxLineBytes = 256 * 1024;
// Local Unix socket: the connect either succeeds at once or is
// refused at once; the poll only bounds a wedged backlog.
constexpr int kConnectTimeoutMs = 2000;
// Between reconnect attempts. Checked in slices so stop() never
// waits out the whole second.
constexpr int kReconnectDelayMs = 1000;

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
bool readJsonString(const std::string& line, size_t& i, std::string& out) {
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
        // A surrogate pair (\uD83D\uDE00) is one code point, not
        // two — JSON.stringify emits raw UTF-8 for astral
        // characters, but a server may still escape them.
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

// The string value of "key":"..." in a flat JSON line, or false when
// the key is absent / not a string. The value may contain escaped
// quotes — the scan above, not a naive find('"'), finds the close.
bool stringField(const std::string& line, const char* key, std::string& out) {
  std::string pat = std::string("\"") + key + "\":\"";
  size_t at = line.find(pat);
  if (at == std::string::npos)
    return false;
  size_t i = at + pat.size() - 1;  // at the opening quote
  return readJsonString(line, i, out);
}

// The integer value of "key":123 in a flat JSON line, or false when
// the key is absent / not a number.
bool numberField(const std::string& line, const char* key, long long& out) {
  std::string pat = std::string("\"") + key + "\":";
  size_t at = line.find(pat);
  if (at == std::string::npos)
    return false;
  const char* p = line.c_str() + at + pat.size();
  char* end = nullptr;
  long long v = strtoll(p, &end, 10);
  if (end == p)
    return false;
  out = v;
  return true;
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

bool parseCommsEventLine(const std::string& line, CommsEvent& out) {
  std::string kind;
  if (!stringField(line, "kind", kind) || kind != "comms-event")
    return false;
  CommsEvent ev;
  if (!stringField(line, "roomId", ev.roomId))
    return false;
  if (!stringField(line, "eventId", ev.eventId))
    return false;
  if (!stringField(line, "type", ev.type))
    return false;
  if (!stringField(line, "sender", ev.sender))
    return false;
  if (!stringField(line, "body", ev.body))
    return false;
  // ts is optional (0 when absent) — a push without it is still a
  // message; the app treats 0 as unknown, never as a real time.
  long long ts = 0;
  if (numberField(line, "ts", ts))
    ev.ts = ts;
  out = ev;
  return true;
}

std::string CommsClient::defaultSocketPath() {
  const char* env = getenv("SEVYN_COMMS_SOCK");
  if (env != nullptr && env[0] != '\0')
    return std::string(env);
  return std::string("/run/sevyn-comms.sock");
}

CommsClient::CommsClient() : socketPath_(defaultSocketPath()) {}

CommsClient::CommsClient(std::string socketPath)
    : socketPath_(std::move(socketPath)) {}

CommsClient::~CommsClient() { stop(); }

int CommsClient::connectAndSubscribe() {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0)
    return -1;
  // Non-blocking connect so a wedged daemon can never stall us past
  // the deadline (a blocking connect to a full backlog would) — the
  // same shape as AudiodClient::roundtrip.
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags >= 0)
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", socketPath_.c_str());
  int rc = connect(fd, (sockaddr*)&addr, sizeof(addr));
  if (rc != 0 && errno != EINPROGRESS) {
    close(fd);
    return -1;
  }
  if (rc != 0) {
    struct pollfd pfd {};
    pfd.fd = fd;
    pfd.events = POLLOUT;
    int pr = poll(&pfd, 1, kConnectTimeoutMs);
    if (pr <= 0) {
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
  // Back to blocking I/O with a receive timeout as the backstop for
  // the SUBSCRIBE reply; the read loop below clears it (a push may
  // legitimately arrive minutes after the last one).
  if (flags >= 0)
    fcntl(fd, F_SETFL, flags);
  struct timeval tv {};
  tv.tv_sec = kConnectTimeoutMs / 1000;
  tv.tv_usec = (kConnectTimeoutMs % 1000) * 1000;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

  const std::string sub = "SUBSCRIBE\n";
  size_t written = 0;
  while (written < sub.size()) {
    ssize_t n = write(fd, sub.data() + written, sub.size() - written);
    if (n < 0) {
      if (errno == EINTR)
        continue;
      close(fd);
      return -1;
    }
    written += (size_t)n;
  }

  // The SUBSCRIBE reply is one line: {"ok":true,"subscribed":true}.
  // Anything else (ok:false, EOF, garbage, timeout) refuses the
  // subscription — the caller reports it, never a half-open socket.
  std::string reply;
  char buf[4096];
  for (;;) {
    if (reply.size() >= 65536) {
      close(fd);
      return -1;
    }
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR)
        continue;
      close(fd);
      return -1;
    }
    if (n == 0) {
      close(fd);
      return -1;
    }
    reply.append(buf, (size_t)n);
    size_t nl = reply.find('\n');
    if (nl != std::string::npos) {
      std::string first = reply.substr(0, nl);
      if (first.find("\"ok\":true") == std::string::npos) {
        close(fd);
        return -1;
      }
      break;
    }
  }
  // Blocking reads from here on: a push may arrive at any time, and
  // stop() wakes the read with shutdown() (never a timeout).
  tv.tv_sec = 0;
  tv.tv_usec = 0;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  return fd;
}

bool CommsClient::start() {
  if (thread_.joinable())
    return true;
  stopping_ = false;
  int fd = connectAndSubscribe();
  if (fd < 0)
    return false;
  fd_.store(fd);
  thread_ = std::thread([this] { run(); });
  return true;
}

void CommsClient::stop() {
  stopping_ = true;
  int fd = fd_.exchange(-1);
  if (fd >= 0) {
    shutdown(fd, SHUT_RDWR);
    close(fd);
  }
  if (thread_.joinable())
    thread_.join();
}

void CommsClient::run() {
  // The reader thread never throws out: a throw here would
  // std::terminate the host. Every failure below is a reconnect.
  try {
    for (;;) {
      int fd = fd_.load();
      if (fd < 0) {
        if (stopping_.load())
          return;
        fd = connectAndSubscribe();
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
      // buffer (a push can arrive split across reads, or coalesced
      // with the next one — the same line-buffering as status.cc),
      // and only complete lines reach the handler.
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
          // Oversize line: drop the buffer and resync at the next
          // newline instead of growing without bound.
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
          CommsEvent ev;
          if (!parseCommsEventLine(line, ev))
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
      // The socket dropped (EOF / error / stop). Take ownership of
      // the fd exactly once — stop() may already have closed it, in
      // which case the compare-exchange fails and we close nothing
      // (closing a reused fd number would kill a stranger's socket).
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
