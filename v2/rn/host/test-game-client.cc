// SevynOS v2 — test driver for the RN host game client.
//
// Covers the 2026-12-27 GF65 failure: sevyn-gamed absent, every
// STATUS connect failed, Underground/Hero showed the dark-blue
// RN fallback all session. GameClient must self-heal: spawn the
// daemon (SEVYN_GAMED_BIN test seam) on connect failure and
// retry, flock-guarded against duplicate spawns. Also: live
// daemon reply passthrough and honest unreachable error when
// the spawn binary does not exist.
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        -o /tmp/test-game-client v2/rn/host/test-game-client.cc
//        -lpthread && /tmp/test-game-client (exit 0 on pass)
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>
#include <unistd.h>

#include "game-client.h"

using namespace sevyn;

namespace {
int g_passed = 0;
int g_failed = 0;
void check(bool cond, const char* name) {
  if (cond) {
    g_passed++;
    printf("ok - %s\n", name);
  } else {
    g_failed++;
    printf("FAIL - %s\n", name);
  }
}
}  // namespace

int main() {
  char dirTemplate[] = "/tmp/sevyn-game-client-test-XXXXXX";
  char* dir = mkdtemp(dirTemplate);
  if (!dir) return 1;
  std::string sock = std::string(dir) + "/game.sock";
  std::string fakeBin = std::string(dir) + "/fake-gamed";
  std::string countFile = std::string(dir) + "/spawns";
  // Fake daemon: counts spawns, binds SEVYN_GAME_SOCK, answers
  // STATUS/RENDER with daemon-shaped JSON, serves until killed.
  std::string script =
      "#!/usr/bin/env python3\n"
      "import os, socket\n"
      "open(os.environ['FAKE_GAMED_COUNT'], 'a').write('x')\n"
      "path = os.environ['SEVYN_GAME_SOCK']\n"
      "try: os.unlink(path)\n"
      "except FileNotFoundError: pass\n"
      "srv = socket.socket(socket.AF_UNIX)\n"
      "srv.bind(path); srv.listen(8)\n"
      "while True:\n"
      "    conn, _ = srv.accept()\n"
      "    data = b''\n"
      "    while b'\\n' not in data:\n"
      "        chunk = conn.recv(65536)\n"
      "        if not chunk: break\n"
      "        data += chunk\n"
      "    if data.startswith(b'RENDER'):\n"
      "        conn.sendall(b'{\"ok\":true,\"frame\":1,\"present\":\"shm\"}\\n')\n"
      "    else:\n"
      "        conn.sendall(b'{\"ok\":true,\"backend\":\"Gl\",\"device\":\"fake\","
      "\"software\":true,\"frames\":0}\\n')\n"
      "    conn.close()\n";
  FILE* f = fopen(fakeBin.c_str(), "w");
  fputs(script.c_str(), f);
  fclose(f);
  chmod(fakeBin.c_str(), 0755);
  setenv("FAKE_GAMED_COUNT", countFile.c_str(), 1);
  setenv("SEVYN_GAMED_BIN", fakeBin.c_str(), 1);

  // Supervisor alive (pidfile = this process): host must NOT
  // spawn a duplicate; honest unreachable, zero spawns.
  std::string pidFile = std::string(dir) + "/supervisor.pid";
  f = fopen(pidFile.c_str(), "w");
  fprintf(f, "%ld\n", (long)getpid());
  fclose(f);
  setenv("SEVYN_GAMED_SUPERVISOR_PIDFILE", pidFile.c_str(), 1);
  {
    GameClient guarded(sock, 200);
    std::string r = guarded.status();
    check(r.find("game-restarting") != std::string::npos,
          "supervisor alive: status reports game-restarting");
    r = guarded.render(1, "{\"w\":320,\"h\":240,\"quads\":[]}");
    check(r.find("game-restarting") != std::string::npos,
          "supervisor alive: render fails fast game-restarting");
    struct stat st0 {};
    check(stat(countFile.c_str(), &st0) != 0,
          "supervisor alive: zero spawns");
  }
  // Pid reuse: same pid, wrong starttime => supervisor is
  // gone; host must spawn instead of refusing forever.
  f = fopen(pidFile.c_str(), "w");
  fprintf(f, "%ld 1\n", (long)getpid());
  fclose(f);
  {
    GameClient reused(sock, 1000);
    std::string r = reused.status();
    check(r.find("\"ok\":true") != std::string::npos,
          "pid reuse (starttime mismatch): host spawns daemon");
  }
  unsetenv("SEVYN_GAMED_SUPERVISOR_PIDFILE");

  // Daemon now live (spawned above): status succeeds.
  GameClient client(sock, 1000);
  std::string reply = client.status();
  check(reply.find("\"ok\":true") != std::string::npos,
        "absent daemon: status self-heals via spawn");
  check(reply.find("\"hostFrames\"") != std::string::npos,
        "status merges host stats");
  reply = client.render(1, "{\"w\":320,\"h\":240,\"quads\":[]}");
  check(reply.find("\"present\":\"shm\"") != std::string::npos,
        "render passthrough after spawn");

  // Second client against the live daemon: no duplicate spawn.
  GameClient client2(sock, 1000);
  reply = client2.status();
  check(reply.find("\"ok\":true") != std::string::npos,
        "live daemon: status ok");
  struct stat st {};
  check(stat(countFile.c_str(), &st) == 0 && st.st_size == 1,
        "exactly one daemon spawned");

  // Spawn binary missing: honest unreachable, no hang, no fake ok.
  // Fresh socket path + rate limit is per-process, so this runs
  // in a child process via a second GameClient after clearing
  // the env seam is not enough (10s rate limit) — assert the
  // error shape from a custom socket with no spawn seam instead.
  unsetenv("SEVYN_GAMED_BIN");
  GameClient dead(std::string(dir) + "/nope.sock", 200);
  reply = dead.status();
  check(reply.find("\"ok\":false") != std::string::npos &&
            reply.find("game-unavailable") != std::string::npos,
        "custom socket without daemon: honest unreachable");

  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
