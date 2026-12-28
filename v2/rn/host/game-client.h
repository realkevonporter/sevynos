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
#include <atomic>
#include <chrono>
#include <poll.h>
#include <string>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <csignal>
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

  // Frame stats + adaptive knobs (2026-12-26): the host measures
  // every RENDER roundtrip (EMA ms, count, errors) and exposes
  // them, plus the user/app adaptive knobs, merged into the
  // daemon STATUS reply as host* fields. The daemon's own
  // frameMsEma/effectiveQuality stay untouched; apps and Sevyn
  // Code read both and label provenance. Knobs are advisory to
  // apps (lights.quality ceiling + adaptive walk) — the host
  // never rewrites an app's draw-list.
  void setAdaptiveKnobs(int ceilingTier, bool adaptive,
                        double targetFrameMs) {
    ceilingTier_.store(ceilingTier < 0 ? 0 : ceilingTier > 2 ? 2 : ceilingTier);
    adaptive_.store(adaptive);
    targetFrameMsX10_.store((int)(targetFrameMs * 10.0));
  }
  double hostFrameMsEma() const {
    return frameMsEmaX100_.load() / 100.0;
  }
  std::string status() const {
    std::string reply = roundtrip("STATUS", true);
    if (reply.size() < 2 || reply.back() != '}')
      return reply;
    char extra[320];
    snprintf(extra, sizeof(extra),
             ",\"hostFrameMsEma\":%.2f,\"hostFrames\":%lld,"
             "\"hostRenderErrors\":%lld,\"hostCeilingTier\":%d,"
             "\"hostAdaptive\":%s,\"hostTargetFrameMs\":%.1f}",
             hostFrameMsEma(), (long long)frames_.load(),
             (long long)renderErrors_.load(), ceilingTier_.load(),
             adaptive_.load() ? "true" : "false",
             targetFrameMsX10_.load() / 10.0);
    reply.pop_back();
    reply += extra;
    return reply;
  }

  // Multiplayer (engine completion): NET <json> — host/join/
  // start/snapshot/poll/leave against sevyn-gamed's session.
  // LAN/direct only; the daemon reply labels that.
  std::string net(const std::string& json) const {
    if (json.empty() || json.size() > 64 * 1024 ||
        json.find('\n') != std::string::npos)
      return errorJson("bad-argument", "Bad net payload.");
    return roundtrip("NET " + json, true);
  }

  // Direct swapchain: PRESENT <json> — start/stop/status.
  // Start asks the daemon to create its Wayland toplevel; the
  // host then adopts it into the game-view rect via Genesis
  // (kind=game). Failure keeps the SHM path, labeled.
  std::string present(const std::string& json) const {
    if (json.empty() || json.size() > 4096 ||
        json.find('\n') != std::string::npos)
      return errorJson("bad-argument", "Bad present payload.");
    return roundtrip("PRESENT " + json, true);
  }

  // Render one draw-list frame onto surface `id` (1..4). `json`
  // is {"w":W,"h":H,"quads":[[x,y,w,h,"#rrggbb",radius,z],...]}.
  std::string render(int id, const std::string& json) const {
    if (id < 1 || id > 4)
      return errorJson("bad-argument", "Game surface id must be 1..4.");
    if (json.empty() || json.size() > 512 * 1024 ||
        json.find('\n') != std::string::npos)
      return errorJson("bad-argument", "Bad draw-list payload.");
    auto started = std::chrono::steady_clock::now();
    std::string reply = roundtrip("RENDER " + std::to_string(id) + " " + json);
    double ms = std::chrono::duration<double, std::milli>(
                    std::chrono::steady_clock::now() - started)
                    .count();
    frames_.fetch_add(1);
    if (reply.find("\"ok\":true") == std::string::npos)
      renderErrors_.fetch_add(1);
    // EMA (alpha 0.08) in fixed point x100 for atomic storage.
    long long prev = frameMsEmaX100_.load();
    long long next = prev == 0
                         ? (long long)(ms * 100.0)
                         : prev + (long long)((ms * 100.0 - (double)prev) * 0.08);
    frameMsEmaX100_.store(next);
    return reply;
  }

 private:
  // Connect once; returns a connected fd or -1. Non-blocking
  // connect bounded by the timeout (the GamepadClient shape):
  // a wedged backlog never stalls an app.
  int tryConnect() const {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", socketPath_.c_str());
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    int rc = connect(fd, (sockaddr*)&addr, sizeof(addr));
    if (rc != 0 && errno != EINPROGRESS) {
      lastConnectErrno_.store(errno);
      close(fd);
      return -1;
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
        lastConnectErrno_.store(soError != 0 ? soError
                                             : (errno != 0 ? errno : ETIMEDOUT));
        close(fd);
        return -1;
      }
    }
    if (flags >= 0) fcntl(fd, F_SETFL, flags);
    return fd;
  }

  // Self-heal (2026-12-27 GF65: Underground 1.9/Hero 0.6 HUD
  // "game service unreachable" all session — sevyn-gamed absent
  // or dead-looping, so every STATUS/RENDER connect failed and
  // the 3D surface stayed the dark-blue RN fallback while the
  // sim ran). The init supervisor is the primary owner; this is
  // the backstop: on connect failure the host spawns the daemon
  // itself, flock-guarded so concurrent app hosts spawn one,
  // rate-limited per process. Only for the default socket (or
  // an explicit SEVYN_GAMED_BIN override, the test seam) — a
  // custom SEVYN_GAME_SOCK test daemon is never second-guessed.
  // Supervisor pidfile: "<pid> <starttime>" (starttime = field
  // 22 of /proc/<pid>/stat, written by the supervisor itself).
  // A reused pid has a different starttime, so the host does
  // not refuse to spawn forever after the supervisor dies.
  // Legacy pid-only files fall back to kill(pid,0); EPERM is
  // alive (owned by another uid), ESRCH is dead.
  bool supervisorAlive() const {
    const char* binEnv = getenv("SEVYN_GAMED_BIN");
    bool customBin = binEnv != nullptr && binEnv[0] != '\0';
    const char* pidEnv = getenv("SEVYN_GAMED_SUPERVISOR_PIDFILE");
    if (customBin && (pidEnv == nullptr || pidEnv[0] == '\0'))
      return false;  // test seam without pidfile: spawn path
    const char* pidPath =
        (pidEnv != nullptr && pidEnv[0] != '\0')
            ? pidEnv
            : "/run/sevyn-gamed-supervisor.pid";
    FILE* pf = fopen(pidPath, "r");
    if (pf == nullptr) return false;
    long supPid = 0;
    long long supStart = 0;
    int fields = fscanf(pf, "%ld %lld", &supPid, &supStart);
    fclose(pf);
    if (fields < 1 || supPid <= 1) return false;
    if (kill((pid_t)supPid, 0) != 0 && errno != EPERM) return false;
    if (fields < 2 || supStart <= 0) return true;
    char statPath[64];
    snprintf(statPath, sizeof(statPath), "/proc/%ld/stat", supPid);
    FILE* sf = fopen(statPath, "r");
    if (sf == nullptr) return false;
    char buf[1024];
    size_t n = fread(buf, 1, sizeof(buf) - 1, sf);
    fclose(sf);
    if (n == 0) return false;
    buf[n] = '\0';
    // comm (field 2) may contain spaces/parens: fields after the
    // last ')' start at field 3, so starttime (22) is token 20.
    char* rp = strrchr(buf, ')');
    if (rp == nullptr) return false;
    char* tok = strtok(rp + 2, " ");
    for (int i = 3; tok != nullptr && i < 22; i++)
      tok = strtok(nullptr, " ");
    return tok != nullptr && atoll(tok) == supStart;
  }

  // 0 = nobody respawning, 1 = supervisor owns respawn,
  // 2 = host spawned (or another host is spawning).
  int spawnDaemon() const {
    const char* binEnv = getenv("SEVYN_GAMED_BIN");
    bool customBin = binEnv != nullptr && binEnv[0] != '\0';
    if (!customBin && socketPath_ != kDefaultSocketPath) return 0;
    // Supervisor-owned respawn (layer three): if the init
    // supervisor is alive it owns respawn; never spawn a
    // duplicate (it steals the socket path and can orphan the
    // supervisor's daemon on an unlinked inode).
    if (supervisorAlive()) return 1;
    static std::atomic<long long> lastSpawnMs{-10000};  // steady_clock epoch is boot: 0 would block spawns in first 10s
    long long nowMs =
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now().time_since_epoch())
            .count();
    long long prev = lastSpawnMs.load();
    if (nowMs - prev < 10000) return 0;
    if (!lastSpawnMs.compare_exchange_strong(prev, nowMs)) return 0;
    std::string lockPath = socketPath_ + ".spawn.lock";
    int lockFd = open(lockPath.c_str(), O_CREAT | O_RDWR, 0666);
    if (lockFd < 0) return 0;
    if (flock(lockFd, LOCK_EX | LOCK_NB) != 0) {
      close(lockFd);
      return 2;  // another host is spawning; caller retries
    }
    pid_t pid = fork();
    if (pid == 0) {
      setsid();
      int logFd = open("/data/logs/sevyn-gamed.log",
                       O_CREAT | O_WRONLY | O_APPEND, 0666);
      if (logFd < 0)
        logFd = open("/tmp/sevyn-gamed-host.log",
                     O_CREAT | O_WRONLY | O_APPEND, 0666);
      int nullFd = open("/dev/null", O_RDONLY);
      if (nullFd >= 0) dup2(nullFd, 0);
      if (logFd >= 0) {
        dup2(logFd, 1);
        dup2(logFd, 2);
      }
      if (customBin) setenv("SEVYN_GAME_SOCK", socketPath_.c_str(), 1);
      execl(customBin ? binEnv : "/usr/local/bin/sevyn-gamed",
            "sevyn-gamed", (char*)nullptr);
      _exit(127);
    }
    // No LOCK_UN: the child inherits lockFd across exec, so the
    // flock stays held for the daemon's lifetime and no second
    // host spawns a duplicate; it releases when the daemon dies.
    close(lockFd);
    if (pid < 0) return 0;
    // Daemon is our direct child: SIG_IGN auto-reaps it when
    // it dies instead of leaving a zombie in the host.
    signal(SIGCHLD, SIG_IGN);
    int status = 0;
    waitpid(pid, &status, WNOHANG);
    return 2;
  }

  // probe=true (STATUS/NET/PRESENT): wait out a respawn (up to
  // ~2s; supervisor first respawn is immediate, then 2-5s
  // backoff). probe=false (per-frame RENDER): fail fast with
  // game-restarting while the supervisor respawns — blocking
  // the JS thread 2s per tick turned a daemon restart into a
  // frozen sim + refused HUD (2026-12-27 flash->dark). Apps
  // keep rendering each tick and recover the frame it returns.
  std::string roundtrip(const std::string& line, bool probe = false) const {
    int fd = tryConnect();
    int spawner = 0;
    if (fd < 0) spawner = spawnDaemon();
    if (fd < 0 && spawner == 1 && !probe) {
      return errorJson("game-restarting",
                       "Game service restarting (sevyn-gamed respawn).");
    }
    if (fd < 0 && spawner != 0) {
      int tries = probe ? 20 : 5;
      for (int i = 0; i < tries && fd < 0; i++) {
        usleep(100 * 1000);
        fd = tryConnect();
      }
    }
    if (fd < 0) {
      if (spawner == 1 || supervisorAlive()) {
        return errorJson("game-restarting",
                         "Game service restarting (sevyn-gamed respawn).");
      }
      char msg[160];
      snprintf(msg, sizeof(msg),
               "Cannot reach the game service (%s). Log: "
               "/data/logs/sevyn-gamed.log",
               strerror(lastConnectErrno_.load()));
      return errorJson("game-unavailable", msg);
    }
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
  mutable std::atomic<int> lastConnectErrno_{0};
  mutable std::atomic<long long> frames_{0};
  mutable std::atomic<long long> renderErrors_{0};
  mutable std::atomic<long long> frameMsEmaX100_{0};
  std::atomic<int> ceilingTier_{1};
  std::atomic<bool> adaptive_{true};
  std::atomic<int> targetFrameMsX10_{167};
};

}  // namespace sevyn
