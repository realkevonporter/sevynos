// SevynOS v2 — test driver for the RN host videod client.
//
// Self-contained: spawns a fake videod (Unix socket server with
// daemon-faithful semantics — same stable codes, ids 1..4, state
// machine opened → playing → paused → ended) in a thread and drives
// VideodClient against it, plus transport-failure servers (garbage /
// silent / closing) and a missing socket. No real daemon, no ffmpeg,
// no Hermes.
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -o /tmp/test-videod-client
//        v2/rn/host/videod-client.cc v2/rn/host/test-videod-client.cc -lpthread
//      /tmp/test-videod-client   (exit 0 on pass)
#include <atomic>
#include <cmath>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <poll.h>
#include <string>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <thread>
#include <unistd.h>

#include "videod-client.h"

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

// --- minimal JSON field readers (test-only; the replies are daemon-shaped) ---
bool hasOkTrue(const std::string& json) {
  return json.find("\"ok\":true") != std::string::npos;
}

bool hasOkFalse(const std::string& json) {
  return json.find("\"ok\":false") != std::string::npos;
}

std::string strField(const std::string& json, const std::string& key) {
  std::string pat = "\"" + key + "\":\"";
  size_t at = json.find(pat);
  if (at == std::string::npos)
    return "";
  size_t i = at + pat.size();
  std::string out;
  for (; i < json.size() && json[i] != '"'; i++) {
    if (json[i] == '\\' && i + 1 < json.size())
      out += json[++i];
    else
      out += json[i];
  }
  return out;
}

double numField(const std::string& json, const std::string& key) {
  std::string pat = "\"" + key + "\":";
  size_t at = json.find(pat);
  if (at == std::string::npos)
    return NAN;
  return strtod(json.c_str() + at + pat.size(), nullptr);
}

// --- fake videod: ids 1..4, daemon-faithful codes ---
struct FakeVideod {
  struct Video {
    bool open = false;
    std::string state = "opened"; // opened | playing | paused | ended
    double currentTime = 0;
    double duration = 3.0;
    bool muted = false;
    std::string uri;
  };
  Video videos[5]; // index by id, 1..4
  int calls = 0;

  int nextId() {
    for (int id = 1; id <= 4; id++)
      if (!videos[id].open)
        return id;
    return -1;
  }

  std::string statusJson(int id) {
    char buf[1024];
    const Video& v = videos[id];
    snprintf(buf, sizeof(buf),
             "{\"ok\":true,\"id\":%d,\"state\":\"%s\",\"currentTime\":%.3f,"
             "\"duration\":%.3f,\"width\":320,\"height\":180,\"fps\":30,"
             "\"frames\":0,\"audioFrames\":0,\"muted\":%s}",
             id, v.state.c_str(), v.currentTime, v.duration,
             v.muted ? "true" : "false");
    return buf;
  }

  std::string handle(const std::string& line) {
    if (line == "CALLS") {
      char buf[64];
      snprintf(buf, sizeof(buf), "{\"ok\":true,\"calls\":%d}", calls);
      return buf;
    }
    calls++;
    size_t sp = line.find(' ');
    std::string cmd = sp == std::string::npos ? line : line.substr(0, sp);
    std::string arg = sp == std::string::npos ? "" : line.substr(sp + 1);
    if (cmd == "LIST") {
      std::string out = "{\"ok\":true,\"videos\":[";
      bool first = true;
      for (int id = 1; id <= 4; id++) {
        if (!videos[id].open)
          continue;
        if (!first)
          out += ",";
        first = false;
        char buf[128];
        snprintf(buf, sizeof(buf), "{\"id\":%d,\"state\":\"%s\"}", id,
                 videos[id].state.c_str());
        out += buf;
      }
      out += "]}";
      return out;
    }
    if (cmd == "OPEN") {
      if (arg == "/data/missing.mp4")
        return VideodClient::errorJson("open-failed",
                                       "cannot open /data/missing.mp4");
      if (arg == "/data/no-video.mp4")
        return VideodClient::errorJson("no-video-stream",
                                       "no video stream in file");
      if (arg == "/data/unsupported.mkv")
        return VideodClient::errorJson("unsupported-codec",
                                       "codec not supported in v1");
      int id = nextId();
      if (id < 0)
        return VideodClient::errorJson("too-many-videos",
                                       "4 videos already open");
      videos[id].open = true;
      videos[id].state = "opened";
      videos[id].currentTime = 0;
      videos[id].duration = 3.0;
      videos[id].muted = false;
      videos[id].uri = arg;
      char buf[512];
      snprintf(buf, sizeof(buf),
               "{\"ok\":true,\"id\":%d,\"shm\":\"/sevyn-video-%d\","
               "\"width\":320,\"height\":180,\"duration\":3.0,"
               "\"hasAudio\":true,\"muted\":false,\"codec\":\"h264\"}",
               id, id);
      return buf;
    }
    // Id verbs: PLAY / PAUSE / SEEK / STOP / STATUS <id>
    size_t sp2 = arg.find(' ');
    std::string idStr = sp2 == std::string::npos ? arg : arg.substr(0, sp2);
    std::string rest = sp2 == std::string::npos ? "" : arg.substr(sp2 + 1);
    int id = atoi(idStr.c_str());
    if (id < 1 || id > 4 || !videos[id].open)
      return VideodClient::errorJson("no-such-video", "no such video");
    Video& v = videos[id];
    if (cmd == "STATUS")
      return statusJson(id);
    if (cmd == "PLAY") {
      if (v.state == "ended")
        v.currentTime = 0;
      v.state = "playing";
      return statusJson(id);
    }
    if (cmd == "PAUSE") {
      if (v.state != "playing")
        return VideodClient::errorJson("idle", "video is not playing");
      v.state = "paused";
      return statusJson(id);
    }
    if (cmd == "SEEK") {
      double seconds = strtod(rest.c_str(), nullptr);
      if (seconds > v.duration)
        return VideodClient::errorJson(
            "out-of-range",
            "seek is outside 0.." + std::to_string(v.duration));
      v.currentTime = seconds;
      // A seek while paused decodes the target frame immediately.
      return statusJson(id);
    }
    if (cmd == "SETMUTE") {
      if (rest != "0" && rest != "1")
        return VideodClient::errorJson("bad-argument",
                                       "SETMUTE requires <id> <0|1>");
      v.muted = rest == "1";
      return statusJson(id);
    }
    if (cmd == "STOP") {
      v.open = false;
      v.state = "opened";
      v.currentTime = 0;
      return "{\"ok\":true,\"id\":" + std::to_string(id) + "}";
    }
    return VideodClient::errorJson("bad-argument", "unknown command");
  }
};

int listenOn(const std::string& path) {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0)
    return -1;
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path.c_str());
  unlink(path.c_str());
  if (bind(fd, (sockaddr*)&addr, sizeof(addr)) != 0 || listen(fd, 16) != 0) {
    close(fd);
    return -1;
  }
  return fd;
}

// Accept loop for the stateful fake. Stops when stopFlag is set (the
// listening socket is shut down from the main thread to unblock
// accept).
void serveFake(int listenFd, FakeVideod& fake, std::atomic<bool>& stopFlag) {
  while (!stopFlag.load()) {
    int conn = accept(listenFd, nullptr, nullptr);
    if (conn < 0) {
      if (stopFlag.load())
        break;
      continue;
    }
    std::string line;
    char buf[512];
    ssize_t n;
    while ((n = read(conn, buf, sizeof(buf))) > 0) {
      line.append(buf, (size_t)n);
      if (line.find('\n') != std::string::npos)
        break;
    }
    size_t nl = line.find('\n');
    std::string reply = fake.handle(line.substr(0, nl)) + "\n";
    size_t written = 0;
    while (written < reply.size()) {
      ssize_t w = write(conn, reply.data() + written, reply.size() - written);
      if (w <= 0)
        break;
      written += (size_t)w;
    }
    close(conn);
  }
}

// One-shot server with a fixed behaviour for the transport tests.
// Gives up after 30 s without a connection so a client-side failure
// can never hang the test run on join().
enum class OneShot { kGarbage, kSilent, kClosing };

void serveOneShot(const std::string& path, OneShot kind) {
  int listenFd = listenOn(path);
  if (listenFd < 0)
    return;
  struct pollfd pfd {};
  pfd.fd = listenFd;
  pfd.events = POLLIN;
  if (poll(&pfd, 1, 30000) <= 0) {
    close(listenFd);
    return;
  }
  int conn = accept(listenFd, nullptr, nullptr);
  if (conn < 0) {
    close(listenFd);
    return;
  }
  char buf[512];
  std::string line;
  ssize_t n;
  while ((n = read(conn, buf, sizeof(buf))) > 0) {
    line.append(buf, (size_t)n);
    if (line.find('\n') != std::string::npos)
      break;
  }
  if (kind == OneShot::kGarbage) {
    const char* garbage = "this is not json\n";
    (void)!write(conn, garbage, strlen(garbage));
  } else if (kind == OneShot::kSilent) {
    // Never answers; the client must time out, not hang.
    sleep(10);
  }
  // kClosing: just close without answering.
  close(conn);
  close(listenFd);
}

// Ask the fake (over a raw socket) how many protocol commands it has
// handled. Returns -1 when the query itself fails.
int fakeCalls(const std::string& fakePath) {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0)
    return -1;
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", fakePath.c_str());
  if (connect(fd, (sockaddr*)&addr, sizeof(addr)) != 0) {
    close(fd);
    return -1;
  }
  const char* q = "CALLS\n";
  if (write(fd, q, strlen(q)) < 0) {
    close(fd);
    return -1;
  }
  char buf[128];
  ssize_t n = read(fd, buf, sizeof(buf) - 1);
  close(fd);
  if (n <= 0)
    return -1;
  buf[n] = '\0';
  return (int)numField(buf, "calls");
}

} // namespace

int main() {
  signal(SIGPIPE, SIG_IGN);
  char tmpTemplate[] = "/tmp/sevyn-videod-test-XXXXXX";
  if (mkdtemp(tmpTemplate) == nullptr) {
    printf("FAIL - mkdtemp\n");
    return 1;
  }
  std::string dir = tmpTemplate;
  std::string fakePath = dir + "/videod.sock";
  std::string garbagePath = dir + "/garbage.sock";
  std::string silentPath = dir + "/silent.sock";
  std::string closingPath = dir + "/closing.sock";

  int fakeFd = listenOn(fakePath);
  if (fakeFd < 0) {
    printf("FAIL - fake listen\n");
    return 1;
  }
  FakeVideod fake;
  std::atomic<bool> stopFake{false};
  std::thread fakeThread(serveFake, fakeFd, std::ref(fake),
                         std::ref(stopFake));
  std::thread garbageThread(serveOneShot, garbagePath, OneShot::kGarbage);
  std::thread silentThread(serveOneShot, silentPath, OneShot::kSilent);
  std::thread closingThread(serveOneShot, closingPath, OneShot::kClosing);
  // The one-shot servers bind lazily in their threads; give them a
  // moment so the client never races a missing socket file.
  usleep(200 * 1000);

  VideodClient client(fakePath, 5000);

  // --- open reports the daemon's id, shm name, and duration ---
  int id = -1;
  {
    std::string s = client.open("/data/clip.mp4");
    check(hasOkTrue(s), "open: ok");
    check(numField(s, "id") == 1, "open: id 1");
    check(strField(s, "shm") == "/sevyn-video-1", "open: shm name");
    check(numField(s, "duration") == 3.0, "open: daemon duration 3.0");
    check(strField(s, "codec") == "h264", "open: codec h264");
    id = (int)numField(s, "id");
    check(id == 1, "open: id captured");
  }

  // --- daemon error codes pass through ---
  {
    std::string s = client.open("/data/missing.mp4");
    check(hasOkFalse(s) && strField(s, "code") == "open-failed",
          "open missing: open-failed code");
    s = client.open("/data/no-video.mp4");
    check(hasOkFalse(s) && strField(s, "code") == "no-video-stream",
          "open no video: no-video-stream code");
    s = client.open("/data/unsupported.mkv");
    check(hasOkFalse(s) && strField(s, "code") == "unsupported-codec",
          "open unsupported: unsupported-codec code");
  }

  // --- bad open arguments are rejected before any I/O ---
  {
    int before = fakeCalls(fakePath);
    std::string s = client.open("");
    check(hasOkFalse(s) && strField(s, "code") == "bad-argument",
          "open empty uri rejected with bad-argument");
    check(before >= 0 && fakeCalls(fakePath) == before,
          "open empty uri: no I/O reached the daemon");
    s = client.open("/data/clip.mp4\nSHUTDOWN");
    check(hasOkFalse(s) && strField(s, "code") == "bad-argument",
          "open uri with newline rejected with bad-argument");
    check(before >= 0 && fakeCalls(fakePath) == before,
          "open uri with newline: no I/O reached the daemon");
  }

  // --- play / pause / seek / status flow with daemon state ---
  {
    std::string s = client.play(id);
    check(hasOkTrue(s) && strField(s, "state") == "playing",
          "play: playing");
    s = client.pause(id);
    check(hasOkTrue(s) && strField(s, "state") == "paused", "pause: paused");
    s = client.seek(id, 1.5);
    check(hasOkTrue(s) && numField(s, "currentTime") == 1.5,
          "seek: currentTime 1.5");
    s = client.status(id);
    check(hasOkTrue(s) && numField(s, "currentTime") == 1.5,
          "status: currentTime stable without a client clock");
    s = client.play(id);
    check(strField(s, "state") == "playing", "play again: playing");
    check(hasOkTrue(client.stop(id)), "stop: ok");
    s = client.status(id);
    check(hasOkFalse(s) && strField(s, "code") == "no-such-video",
          "status after stop: no-such-video code");
  }

  // --- setMuted round-trips through the daemon state ---
  {
    std::string s = client.open("/data/clip.mp4");
    check(hasOkTrue(s) && s.find("\"muted\":false") != std::string::npos,
          "open: muted false in reply");
    int mid = (int)numField(s, "id");
    s = client.setMuted(mid, true);
    check(hasOkTrue(s) && s.find("\"muted\":true") != std::string::npos,
          "setMuted true: muted true in reply");
    s = client.status(mid);
    check(s.find("\"muted\":true") != std::string::npos,
          "setMuted true: status reports muted");
    s = client.setMuted(mid, false);
    check(hasOkTrue(s) && s.find("\"muted\":false") != std::string::npos,
          "setMuted false: muted false in reply");
    s = client.setMuted(99, true);
    check(hasOkFalse(s) && strField(s, "code") == "no-such-video",
          "setMuted unknown id: no-such-video code");
    int before = fakeCalls(fakePath);
    for (int bad : {0, -1}) {
      std::string r = client.setMuted(bad, true);
      check(hasOkFalse(r) && strField(r, "code") == "bad-argument",
            "setMuted bad id rejected with bad-argument");
    }
    check(before >= 0 && fakeCalls(fakePath) == before,
          "setMuted bad ids: no I/O reached the daemon");
    check(hasOkTrue(client.stop(mid)), "setMuted: stop ok");
  }

  // --- bad ids and bad seeks rejected before I/O ---
  {
    std::string s = client.open("/data/clip.mp4");
    check(hasOkTrue(s), "guards: open ok");
    int id2 = (int)numField(s, "id");
    int before = fakeCalls(fakePath);
    for (int bad : {0, -1, -100}) {
      std::string r = client.play(bad);
      check(hasOkFalse(r) && strField(r, "code") == "bad-argument",
            "play bad id rejected with bad-argument");
      r = client.status(bad);
      check(hasOkFalse(r) && strField(r, "code") == "bad-argument",
            "status bad id rejected with bad-argument");
    }
    for (double bad : {(double)NAN, (double)INFINITY, -1.0}) {
      std::string r = client.seek(id2, bad);
      check(hasOkFalse(r) && strField(r, "code") == "bad-argument",
            "seek bad value rejected with bad-argument");
    }
    check(before >= 0 && fakeCalls(fakePath) == before,
          "bad ids/seeks: no I/O reached the daemon");
    std::string r = client.seek(id2, 9999);
    check(hasOkFalse(r) && strField(r, "code") == "out-of-range",
          "seek past end: out-of-range code");
    check(hasOkTrue(client.stop(id2)), "guards: stop ok");
  }

  // --- too-many-videos: the 5th OPEN fails ---
  {
    int ids[4];
    bool opened = true;
    for (int i = 0; i < 4; i++) {
      std::string s = client.open("/data/clip.mp4");
      if (!hasOkTrue(s))
        opened = false;
      ids[i] = (int)numField(s, "id");
    }
    check(opened, "too-many: 4 opens ok");
    std::string s = client.open("/data/clip.mp4");
    check(hasOkFalse(s) && strField(s, "code") == "too-many-videos",
          "too-many: 5th open fails with too-many-videos");
    std::string list = client.list();
    check(hasOkTrue(list) && list.find("\"id\":1") != std::string::npos &&
              list.find("\"id\":4") != std::string::npos,
          "list: reports the 4 open videos");
    for (int i = 0; i < 4; i++)
      check(hasOkTrue(client.stop(ids[i])), "too-many: stop ok");
    check(hasOkTrue(client.open("/data/clip.mp4")),
          "too-many: open works again after stops");
    check(hasOkTrue(client.stop(1)), "too-many: cleanup stop ok");
  }

  // --- transport failure becomes video-unavailable; client survives ---
  {
    VideodClient dead(dir + "/no-such-daemon.sock", 1000);
    std::string s = dead.status(1);
    check(hasOkFalse(s) && strField(s, "code") == "video-unavailable",
          "no daemon: video-unavailable code");
    check(hasOkTrue(client.open("/data/clip.mp4")),
          "client usable after a transport failure");
    check(hasOkTrue(client.stop(1)), "transport: stop ok");
  }

  // --- storm of bad calls: all settle, none hang, playback works ---
  {
    int bad = 0;
    for (int i = 0; i < 5; i++) {
      for (const std::string& s :
           {client.open(""), client.open("/data/missing.mp4"),
            client.play(0), client.play(-1), client.pause(0),
            client.seek(1, NAN), client.seek(1, -1), client.status(0),
            client.status(99), client.stop(-5)}) {
        if (hasOkFalse(s) && !strField(s, "code").empty())
          bad++;
      }
    }
    check(bad == 50, "storm: 50 bad calls all settle with a code");
    std::string s = client.open("/data/clip.mp4");
    check(hasOkTrue(s) && numField(s, "duration") == 3.0,
          "storm: open still works after");
    check(hasOkTrue(client.stop(1)), "storm: stop ok");
  }

  // --- transport servers: garbage / silent / closing ---
  {
    VideodClient garbage(garbagePath, 1000);
    std::string s = garbage.status(1);
    check(hasOkFalse(s) && strField(s, "code") == "video-unavailable",
          "garbage reply: video-unavailable code");
    VideodClient closing(closingPath, 1000);
    s = closing.status(1);
    check(hasOkFalse(s) && strField(s, "code") == "video-unavailable",
          "close without answer: video-unavailable code");
    VideodClient silent(silentPath, 200);
    s = silent.status(1);
    check(hasOkFalse(s) && strField(s, "code") == "video-unavailable",
          "silent daemon: video-unavailable code (timeout, no hang)");
  }

  stopFake.store(true);
  shutdown(fakeFd, SHUT_RDWR);
  close(fakeFd);
  fakeThread.join();
  garbageThread.join();
  closingThread.join();
  // The silent thread sleeps 10 s on its accepted socket; detach it
  // rather than blocking the test run (the process exits anyway).
  silentThread.detach();

  printf("\n%d videod-client checks passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
