// SevynOS v2 — game surface client for the RN host (slice 2).
//
// The host's side of sevyn-gamed (sevyn-game-engine src/bin/
// sevyn-gamed.rs): a Unix socket (/run/sevyn-game.sock, override
// with SEVYN_GAME_SOCK) speaking one verb per line —
//   STATUS            -> {"ok":true,"backend":"Vulkan"|"Gl",
//                         "device":...,"deviceType":...,
//                         "software":bool,"frames":N} or
//                        {"ok":false,"error":...} (no adapter)
//   RENDER <id> <json> -> {"ok":true,"frame":N,...adapter...}
// The daemon renders the draw-list with wgpu and publishes the
// frame into /sevyn-game-<id> SHM for the SevynGameView surface.
//
// Header-only on purpose: the host is compiled by build-host.sh
// plus a dozen inline image-build compile blocks, each with its
// own source list — a new .cc would have to be added to every
// one (the gamepad-client lesson). One short-lived socket per
// call, like GamepadClient; every method returns ONE JSON line
// (the daemon's reply verbatim, or a synthesized {ok:false}
// line). Nothing throws, nothing hangs (timeout bounds a wedged
// daemon; a frame render is sub-millisecond to a few ms).
#pragma once

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <poll.h>
#include <string>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

namespace sevyn {

class GameClient {
 public:
  static constexpr const char* kDefaultSocketPath = "/run/sevyn-game.sock";
  static constexpr int kDefaultTimeoutMs = 1000;

  static std::string defaultSocketPath() {
    const char* env = getenv("SEVYN_GAME_SOCK");
    if (env != nullptr && env[0] != '\0')
      return std::string(env);
    return std::string(kDefaultSocketPath);
  }

  static std::string errorJson(const std::string& code,
                               const std::string& message) {
    std::string out = "{\"ok\":false,\"code\":\"" + code + "\",\"error\":\"";
    for (char c : message) {
      if (c == '"' || c == '\\')
        out += '\\';
      if ((unsigned char)c >= 0x20)
        out += c;
    }
    return out + "\"}";
  }

  explicit GameClient(std::string socketPath = defaultSocketPath(),
                      int timeoutMs = kDefaultTimeoutMs)
      : socketPath_(std::move(socketPath)), timeoutMs_(timeoutMs) {}

  std::string status() const { return roundtrip("STATUS"); }

  // Multiplayer (engine completion): NET <json> — host/join/
  // start/snapshot/poll/leave against sevyn-gamed's session.
  // LAN/direct only; the daemon reply labels that.
  std::string net(const std::string& json) const {
    if (json.empty() || json.size() > 64 * 1024 ||
        json.find('\n') != std::string::npos)
      return errorJson("bad-argument", "Bad net payload.");
    return roundtrip("NET " + json);
  }

  // Direct swapchain: PRESENT <json> — start/stop/status.
  // Start asks the daemon to create its Wayland toplevel; the
  // host then adopts it into the game-view rect via Genesis
  // (kind=game). Failure keeps the SHM path, labeled.
  std::string present(const std::string& json) const {
    if (json.empty() || json.size() > 4096 ||
        json.find('\n') != std::string::npos)
      return errorJson("bad-argument", "Bad present payload.");
    return roundtrip("PRESENT " + json);
  }

  // Render one draw-list frame onto surface `id` (1..4). `json`
  // is {"w":W,"h":H,"quads":[[x,y,w,h,"#rrggbb",radius,z],...]}.
  std::string render(int id, const std::string& json) const {
    if (id < 1 || id > 4)
      return errorJson("bad-argument", "Game surface id must be 1..4.");
    if (json.empty() || json.size() > 512 * 1024 ||
        json.find('\n') != std::string::npos)
      return errorJson("bad-argument", "Bad draw-list payload.");
    return roundtrip("RENDER " + std::to_string(id) + " " + json);
  }

 private:
  std::string roundtrip(const std::string& line) const {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0)
      return errorJson("game-unavailable", "Cannot reach the game service.");
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", socketPath_.c_str());
    // Non-blocking connect bounded by the timeout (the
    // GamepadClient shape): a wedged backlog never stalls an app.
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0)
      fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    int rc = connect(fd, (sockaddr*)&addr, sizeof(addr));
    if (rc != 0 && errno != EINPROGRESS) {
      close(fd);
      return errorJson("game-unavailable", "Cannot reach the game service.");
    }
    if (rc != 0) {
      struct pollfd pfd {};
      pfd.fd = fd;
      pfd.events = POLLOUT;
      int soError = 0;
      socklen_t len = sizeof(soError);
      if (poll(&pfd, 1, timeoutMs_) <= 0 ||
          getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &len) != 0 ||
          soError != 0) {
        close(fd);
        return errorJson("game-unavailable", "Cannot reach the game service.");
      }
    }
    if (flags >= 0)
      fcntl(fd, F_SETFL, flags);
    struct timeval tv {};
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
        return errorJson("game-unavailable", "Cannot reach the game service.");
      }
      written += (size_t)n;
    }
    std::string reply;
    char buf[4096];
    for (;;) {
      ssize_t n = read(fd, buf, sizeof(buf));
      if (n < 0) {
        if (errno == EINTR)
          continue;
        break;
      }
      if (n == 0)
        break;
      reply.append(buf, (size_t)n);
      if (reply.find('\n') != std::string::npos || reply.size() > 64 * 1024)
        break;
    }
    close(fd);
    size_t nl = reply.find('\n');
    if (nl != std::string::npos)
      reply.resize(nl);
    if (reply.empty() || reply[0] != '{')
      return errorJson("game-unavailable", "Game service sent a bad reply.");
    return reply;
  }

  std::string socketPath_;
  int timeoutMs_;
};

}  // namespace sevyn
