// SevynOS v2 — camd client for the RN host (see camd-client.h).
// Mirror of videod-client.cc: same one-shot Unix socket roundtrip,
// same validation-before-I/O discipline, same synthesized error
// lines — only the daemon, the verbs, and the error code differ.
#include "camd-client.h"

#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

namespace sevyn {

namespace {

// The daemon's replies are small one-line JSON. A reply past this
// cap is a broken daemon, not a device list — fail closed instead
// of growing a buffer without bound.
constexpr size_t kMaxReplyBytes = 1024 * 1024;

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

// A stream/encoder size camd accepts: 0x0 (daemon default) or an
// even size inside the preview segment's 1280x720 max.
bool validSize(int width, int height) {
  if (width == 0 && height == 0)
    return true;
  return width >= 16 && width <= 1280 && width % 2 == 0 && height >= 16 &&
         height <= 720 && height % 2 == 0;
}

} // namespace

std::string CamdClient::defaultSocketPath() {
  const char* env = getenv("SEVYN_CAMERA_SOCK");
  if (env != nullptr && env[0] != '\0')
    return std::string(env);
  return std::string(kDefaultSocketPath);
}

std::string CamdClient::errorJson(const std::string& code,
                                  const std::string& message) {
  return std::string("{\"ok\":false,\"code\":\"") + jsonEscape(code) +
         "\",\"error\":\"" + jsonEscape(message) + "\"}";
}

CamdClient::CamdClient(std::string socketPath, int timeoutMs)
    : socketPath_(std::move(socketPath)), timeoutMs_(timeoutMs) {}

std::string CamdClient::status() const { return roundtrip("STATUS"); }

std::string CamdClient::list() const { return roundtrip("LIST"); }

std::string CamdClient::streamStart(int width, int height) const {
  if (!validSize(width, height))
    return errorJson("bad-argument",
                     "Camera stream size must be even, 16..1280 by "
                     "16..720 (or 0x0 for the default).");
  if (width == 0)
    return roundtrip("STREAM_START");
  return roundtrip("STREAM_START " + std::to_string(width) + " " +
                   std::to_string(height));
}

std::string CamdClient::streamStop() const { return roundtrip("STREAM_STOP"); }

std::string CamdClient::streamStatus() const {
  return roundtrip("STREAM_STATUS");
}

std::string CamdClient::capture(const std::string& path) const {
  if (path.empty())
    return roundtrip("CAPTURE");
  // One line per request: a control character (newline above all)
  // in the path would ride the socket as a second daemon command.
  // The JS adapter checks too; the client is the last line before
  // the wire. camd requires an absolute path.
  for (unsigned char c : path) {
    if (c < 0x20 || c == 0x7f)
      return errorJson("bad-argument",
                       "Capture path must not contain control characters.");
  }
  if (path[0] != '/')
    return errorJson("bad-argument", "Capture path must be absolute.");
  return roundtrip("CAPTURE " + path);
}

std::string CamdClient::encStart(int width, int height, int fps,
                                 int quality) const {
  if (!validSize(width, height))
    return errorJson("bad-argument",
                     "Camera encoder size must be even, 16..1280 by "
                     "16..720 (or 0x0 for the default).");
  if (fps < 1 || fps > 60)
    return errorJson("bad-argument",
                     "Camera encoder fps must be 1..60.");
  if (quality < 1 || quality > 100)
    return errorJson("bad-argument",
                     "Camera encoder quality must be 1..100.");
  if (width == 0)
    return roundtrip("ENC_START");
  return roundtrip("ENC_START " + std::to_string(width) + " " +
                   std::to_string(height) + " " + std::to_string(fps) +
                   " " + std::to_string(quality));
}

std::string CamdClient::encStop() const { return roundtrip("ENC_STOP"); }

std::string CamdClient::encStatus() const { return roundtrip("ENC_STATUS"); }

std::string CamdClient::roundtrip(const std::string& line) const {
  struct timespec deadline = deadlineFromMs(timeoutMs_);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0)
    return errorJson("camera-unavailable", "Cannot reach the camera service.");

  // Non-blocking connect so a wedged daemon can never stall us past
  // the deadline (a blocking connect to a full backlog would).
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags >= 0)
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", socketPath_.c_str());
  int rc = connect(fd, (sockaddr*)&addr, sizeof(addr));
  if (rc != 0 && errno != EINPROGRESS) {
    close(fd);
    return errorJson("camera-unavailable",
                     "Cannot reach the camera service.");
  }
  if (rc != 0) {
    struct pollfd pfd {};
    pfd.fd = fd;
    pfd.events = POLLOUT;
    int pr = poll(&pfd, 1, msLeft(deadline));
    if (pr <= 0) {
      close(fd);
      return errorJson(
          "camera-unavailable",
          pr == 0 ? "Timed out waiting for the camera service."
                  : "Cannot reach the camera service.");
    }
    int soError = 0;
    socklen_t len = sizeof(soError);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &len) != 0 ||
        soError != 0) {
      close(fd);
      return errorJson("camera-unavailable",
                       "Cannot reach the camera service.");
    }
  }
  // Back to blocking I/O with a receive timeout as the backstop.
  if (flags >= 0)
    fcntl(fd, F_SETFL, flags);
  struct timeval tv;
  tv.tv_sec = timeoutMs_ / 1000;
  tv.tv_usec = (timeoutMs_ % 1000) * 1000;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

  std::string out = line + "\n";
  size_t written = 0;
  while (written < out.size()) {
    ssize_t n = write(fd, out.data() + written, out.size() - written);
    if (n < 0) {
      if (errno == EINTR)
        continue;
      close(fd);
      return errorJson("camera-unavailable",
                       "Cannot reach the camera service.");
    }
    written += (size_t)n;
  }

  std::string reply;
  char buf[4096];
  for (;;) {
    if (reply.size() >= kMaxReplyBytes) {
      close(fd);
      return errorJson("camera-unavailable",
                       "Camera service sent a bad reply.");
    }
    struct pollfd pfd {};
    pfd.fd = fd;
    pfd.events = POLLIN;
    int pr = poll(&pfd, 1, msLeft(deadline));
    if (pr == 0) {
      close(fd);
      return errorJson("camera-unavailable",
                       "Timed out waiting for the camera service.");
    }
    if (pr < 0) {
      if (errno == EINTR)
        continue;
      close(fd);
      return errorJson("camera-unavailable",
                       "Cannot reach the camera service.");
    }
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR)
        continue;
      close(fd);
      return errorJson("camera-unavailable",
                       "Cannot reach the camera service.");
    }
    if (n == 0) {
      close(fd);
      return errorJson(
          "camera-unavailable",
          "Camera service closed the connection without answering.");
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
        return errorJson("camera-unavailable",
                         "Camera service sent a bad reply.");
      return first;
    }
  }
}

} // namespace sevyn
