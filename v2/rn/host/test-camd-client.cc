// SevynOS v2 — test driver for the RN host camd client.
//
// Self-contained: spawns a fake camd (Unix socket server with
// daemon-faithful semantics — preview/encoder sink state, the same
// reply shapes) in a thread and drives CamdClient against it, plus
// transport-failure servers (garbage / closing) and a missing
// socket. No real daemon, no camera hardware, no Hermes.
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -o /tmp/test-camd-client
//        v2/rn/host/camd-client.cc v2/rn/host/test-camd-client.cc -lpthread
//      /tmp/test-camd-client   (exit 0 on pass)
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

#include "camd-client.h"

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

// --- fake camd: preview + encoder sinks, daemon-shaped replies ---
struct FakeCamd {
  bool streaming = false;
  bool encoding = false;
  int calls = 0;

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
    if (cmd == "STATUS")
      return "{\"ok\":true,\"available\":true,\"source\":\"synthetic\","
             "\"device\":null,\"formats\":[\"SYNTH\"],\"width\":1280,"
             "\"height\":720}";
    if (cmd == "LIST")
      return "{\"ok\":true,\"devices\":[{\"device\":\"synthetic\","
             "\"name\":\"Synthetic test pattern\",\"formats\":[\"SYNTH\"]}]}";
    if (cmd == "STREAM_START") {
      streaming = true;
      int w = 640, h = 360;
      sscanf(arg.c_str(), "%d %d", &w, &h);
      char buf[256];
      snprintf(buf, sizeof(buf),
               "{\"ok\":true,\"streaming\":true,\"available\":true,"
               "\"width\":%d,\"height\":%d,\"shm\":\"/sevyn-camera-frame\","
               "\"source\":\"synthetic\"}",
               w, h);
      return buf;
    }
    if (cmd == "STREAM_STOP") {
      streaming = false;
      return "{\"ok\":true,\"streaming\":false}";
    }
    if (cmd == "STREAM_STATUS") {
      char buf[256];
      snprintf(buf, sizeof(buf),
               "{\"ok\":true,\"streaming\":%s,\"available\":true,"
               "\"width\":640,\"height\":360,\"frame\":120,\"fps\":30,"
               "\"shm\":\"/sevyn-camera-frame\"}",
               streaming ? "true" : "false");
      return buf;
    }
    if (cmd == "CAPTURE") {
      std::string path = arg.empty() ? "/data/camera/camera-1.jpg" : arg;
      return "{\"ok\":true,\"path\":\"" + path +
             "\",\"width\":1280,\"height\":720,\"bytes\":12345,"
             "\"timestamp\":1}";
    }
    if (cmd == "ENC_START") {
      encoding = true;
      int w = 1280, h = 720, fps = 30, q = 80;
      sscanf(arg.c_str(), "%d %d %d %d", &w, &h, &fps, &q);
      char buf[320];
      snprintf(buf, sizeof(buf),
               "{\"ok\":true,\"encoding\":true,\"available\":true,"
               "\"width\":%d,\"height\":%d,\"fps\":%d,\"quality\":%d,"
               "\"codec\":\"mjpeg\",\"shm\":\"/sevyn-camera-enc\","
               "\"source\":\"synthetic\"}",
               w, h, fps, q);
      return buf;
    }
    if (cmd == "ENC_STOP") {
      encoding = false;
      return "{\"ok\":true,\"encoding\":false}";
    }
    if (cmd == "ENC_STATUS") {
      char buf[320];
      snprintf(buf, sizeof(buf),
               "{\"ok\":true,\"encoding\":%s,\"available\":true,"
               "\"width\":1280,\"height\":720,\"fps\":30,\"quality\":80,"
               "\"frame\":240,\"bytes\":987654,\"codec\":\"mjpeg\","
               "\"shm\":\"/sevyn-camera-enc\"}",
               encoding ? "true" : "false");
      return buf;
    }
    return "{\"ok\":false,\"error\":\"unknown command\"}";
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
void serveFake(int listenFd, FakeCamd& fake, std::atomic<bool>& stopFlag) {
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

void serveOneShotFd(int listenFd, OneShot kind) {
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
  char tmpTemplate[] = "/tmp/sevyn-camd-test-XXXXXX";
  char* tmp = mkdtemp(tmpTemplate);
  if (tmp == nullptr) {
    printf("FAIL - mkdtemp\n");
    return 1;
  }
  std::string fakePath = std::string(tmp) + "/camd.sock";
  FakeCamd fake;
  int listenFd = listenOn(fakePath);
  check(listenFd >= 0, "fake camd listens");
  std::atomic<bool> stopFlag{false};
  std::thread server(serveFake, listenFd, std::ref(fake), std::ref(stopFlag));
  CamdClient client(fakePath, 2000);

  {
    std::string s = client.status();
    check(hasOkTrue(s) && strField(s, "source") == "synthetic",
          "status: synthetic available");
    s = client.list();
    check(hasOkTrue(s) && s.find("synthetic") != std::string::npos,
          "list: synthetic device");
    s = client.streamStart(640, 360);
    check(hasOkTrue(s) && strField(s, "shm") == "/sevyn-camera-frame" &&
              numField(s, "width") == 640,
          "streamStart: streaming + shm");
    s = client.streamStatus();
    check(hasOkTrue(s) && numField(s, "fps") == 30, "streamStatus: fps");
    s = client.encStart(1280, 720, 30, 80);
    check(hasOkTrue(s) && strField(s, "codec") == "mjpeg" &&
              strField(s, "shm") == "/sevyn-camera-enc",
          "encStart: mjpeg + enc shm");
    s = client.encStatus();
    check(hasOkTrue(s) && numField(s, "frame") == 240 &&
              numField(s, "bytes") == 987654,
          "encStatus: frame/bytes counters");
    s = client.capture("/data/photos/shot.jpg");
    check(hasOkTrue(s) && strField(s, "path") == "/data/photos/shot.jpg",
          "capture: path echoed");
    s = client.capture("");
    check(hasOkTrue(s), "capture default path: ok");
    check(hasOkTrue(client.encStop()), "encStop: ok");
    check(hasOkTrue(client.streamStop()), "streamStop: ok");
    s = client.streamStart(0, 0);
    check(hasOkTrue(s) && numField(s, "width") == 640,
          "streamStart 0x0: daemon default");
    client.streamStop();
  }

  // Validation happens before any I/O: the fake sees no new calls.
  {
    int before = fakeCalls(fakePath);
    std::string r = client.streamStart(641, 360);
    check(hasOkFalse(r) && strField(r, "code") == "bad-argument",
          "guards: odd width rejected");
    r = client.encStart(640, 360, 0, 80);
    check(hasOkFalse(r) && strField(r, "code") == "bad-argument",
          "guards: fps 0 rejected");
    r = client.encStart(640, 360, 30, 101);
    check(hasOkFalse(r) && strField(r, "code") == "bad-argument",
          "guards: quality 101 rejected");
    r = client.capture("relative/shot.jpg");
    check(hasOkFalse(r) && strField(r, "code") == "bad-argument",
          "guards: relative capture path rejected");
    r = client.capture("/data/shot.jpg\nSHUTDOWN");
    check(hasOkFalse(r) && strField(r, "code") == "bad-argument",
          "guards: newline capture path rejected (no protocol injection)");
    check(before >= 0 && fakeCalls(fakePath) == before,
          "guards: no daemon calls for bad arguments");
  }

  // Transport failures synthesize camera-unavailable, never hang.
  {
    CamdClient missing(std::string(tmp) + "/missing.sock", 500);
    std::string s = missing.status();
    check(hasOkFalse(s) && strField(s, "code") == "camera-unavailable",
          "missing socket: camera-unavailable");

    std::string garbagePath = std::string(tmp) + "/garbage.sock";
    int garbageFd = listenOn(garbagePath);
    std::thread garbage(serveOneShotFd, garbageFd, OneShot::kGarbage);
    CamdClient garbageClient(garbagePath, 2000);
    s = garbageClient.status();
    check(hasOkFalse(s) && strField(s, "code") == "camera-unavailable",
          "garbage reply: camera-unavailable");
    garbage.join();

    std::string closingPath = std::string(tmp) + "/closing.sock";
    int closingFd = listenOn(closingPath);
    std::thread closing(serveOneShotFd, closingFd, OneShot::kClosing);
    CamdClient closingClient(closingPath, 2000);
    s = closingClient.status();
    check(hasOkFalse(s) && strField(s, "code") == "camera-unavailable",
          "closing daemon: camera-unavailable");
    closing.join();
  }

  stopFlag.store(true);
  shutdown(listenFd, SHUT_RDWR);
  close(listenFd);
  server.join();
  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
