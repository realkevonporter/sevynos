// SevynOS v2 — test driver for the RN host gamepad client.
//
// Self-contained: spawns a fake sevyn-gamepadd (Unix socket server
// speaking LIST / STATE <i> / WATCH with daemon-shaped JSON) in a
// thread and drives GamepadClient + GamepadWatchClient against it,
// plus parseGamepadEventLine unit cases and transport failures
// (missing socket, garbage reply, bad index). No real daemon, no
// controller hardware, no Hermes.
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -o /tmp/test-gamepad-client
//        v2/rn/host/gamepad-client.cc v2/rn/host/test-gamepad-client.cc
//        -lpthread
//      /tmp/test-gamepad-client   (exit 0 on pass)
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <thread>
#include <unistd.h>
#include <vector>

#include "gamepad-client.h"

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

// Daemon-shaped pads (v2/services/gamepadd.c): LIST pads carry
// counts in buttons/axes; STATE/WATCH pads add the live arrays.
const char* kPad0 =
    "{\"index\":0,\"id\":\"045e:0b13 Xbox Wireless Controller\","
    "\"name\":\"Xbox Wireless Controller\","
    "\"path\":\"/dev/input/event5\",\"vendor\":1118,\"product\":2835,"
    "\"bustype\":3,\"connected\":true,\"mapping\":\"standard\","
    "\"buttons\":17,\"axes\":4,\"rumble\":true,"
    "\"battery\":{\"level\":0.8,\"charging\":false,"
    "\"status\":\"Discharging\"}}";
const char* kPad0State =
    "{\"index\":0,\"id\":\"045e:0b13 Xbox Wireless Controller\","
    "\"name\":\"Xbox Wireless Controller\",\"connected\":true,"
    "\"mapping\":\"standard\",\"buttons\":17,\"axes\":4,"
    "\"rumble\":true,\"battery\":{\"level\":0.8,\"charging\":false},"
    "\"button_values\":[0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],"
    "\"button_pressed\":[false,true,false,false,false,false,false,false,"
    "false,false,false,false,false,false,false,false,false],"
    "\"axis_values\":[0.0,-0.5,0.25,1.0],\"timestamp_ms\":12345}";

// --- fake sevyn-gamepadd ---
struct FakeGamepadd {
  std::string sockPath;
  int listenFd = -1;
  std::thread thread;
  std::atomic<bool> stopping{false};
  std::atomic<int> watchers{0};
  std::string lastRumble;

  bool start(const std::string& path) {
    sockPath = path;
    unlink(path.c_str());
    listenFd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (listenFd < 0)
      return false;
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path.c_str());
    if (bind(listenFd, (sockaddr*)&addr, sizeof(addr)) != 0 ||
        listen(listenFd, 8) != 0)
      return false;
    thread = std::thread([this] { serve(); });
    return true;
  }

  void stop() {
    stopping = true;
    if (listenFd >= 0) {
      shutdown(listenFd, SHUT_RDWR);
      close(listenFd);
      listenFd = -1;
    }
    if (thread.joinable())
      thread.join();
    unlink(sockPath.c_str());
  }

  void serve() {
    while (!stopping.load()) {
      int fd = accept(listenFd, nullptr, nullptr);
      if (fd < 0) {
        if (stopping.load())
          return;
        continue;
      }
      std::thread([this, fd] { handle(fd); }).detach();
    }
  }

  void handle(int fd) {
    std::string buf;
    char chunk[1024];
    while (true) {
      ssize_t n = read(fd, chunk, sizeof(chunk));
      if (n <= 0)
        break;
      buf.append(chunk, (size_t)n);
      size_t nl;
      bool done = false;
      while ((nl = buf.find('\n')) != std::string::npos) {
        std::string line = buf.substr(0, nl);
        buf.erase(0, nl + 1);
        if (line == "LIST") {
          std::string reply =
              std::string("{\"ok\":true,\"pads\":[") + kPad0 + "]}\n";
          (void)!write(fd, reply.data(), reply.size());
          done = true;
        } else if (line == "STATE 0") {
          std::string reply =
              std::string("{\"ok\":true,\"pad\":") + kPad0State + "}\n";
          (void)!write(fd, reply.data(), reply.size());
          done = true;
        } else if (line.rfind("STATE ", 0) == 0) {
          const char* reply =
              "{\"ok\":false,\"error\":\"no gamepad at index 3\"}\n";
          (void)!write(fd, reply, strlen(reply));
          done = true;
        } else if (line.rfind("RUMBLE ", 0) == 0) {
          // Record + echo ok (the real daemon plays FF_RUMBLE).
          lastRumble = line;
          const char* reply = "{\"ok\":true,\"rumble\":true}\n";
          (void)!write(fd, reply, strlen(reply));
          done = true;
        } else if (line == "WATCH") {
          watchers++;
          // The daemon's WATCH snapshot line first, then events,
          // split/coalesced across writes on purpose.
          std::string watch = std::string(
              "{\"ok\":true,\"type\":\"watch\",\"pads\":[") +
              kPad0State + "]}\n";
          (void)!write(fd, watch.data(), watch.size());
          std::string ev1 = std::string(
              "{\"type\":\"connected\",\"pad\":") + kPad0State +
              "}\n";
          (void)!write(fd, ev1.data(), ev1.size());
          const char* ev2a =
              "{\"type\":\"state\",\"index\":0,\"timestamp_ms\":12346,"
              "\"buttons\":[0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],"
              "\"pressed\":[false,true,false,false,false,false,false,"
              "false,false,false,false,false,false,false,false,false,";
          (void)!write(fd, ev2a, strlen(ev2a));
          std::this_thread::sleep_for(std::chrono::milliseconds(20));
          const char* ev2b = "false],\"axes\":[0.0,-0.5,0.25,1.0]}\n";
          (void)!write(fd, ev2b, strlen(ev2b));
          // Hold the connection open until the client goes away.
          char sink[256];
          while (read(fd, sink, sizeof(sink)) > 0) {
          }
          watchers--;
          done = true;
        } else {
          const char* reply = "garbage-not-json\n";
          (void)!write(fd, reply, strlen(reply));
          done = true;
        }
      }
      if (done)
        break;
    }
    close(fd);
  }
};

bool waitFor(const std::function<bool()>& cond, int timeoutMs) {
  auto deadline = std::chrono::steady_clock::now() +
                  std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    if (cond())
      return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  return cond();
}

}  // namespace

int main() {
  // --- parseGamepadEventLine ---
  GamepadEvent ev;
  check(parseGamepadEventLine(
            "{\"type\":\"connected\",\"pad\":{\"index\":0,"
            "\"id\":\"Pad \\\"Pro\\\"\"}}",
            ev) &&
            ev.type == "connected" && ev.hasIndex && ev.index == 0 &&
            ev.hasId && ev.id == "Pad \"Pro\"",
        "parse connected (nested pad, escaped id)");
  check(parseGamepadEventLine(
            "{\"ok\":true,\"type\":\"watch\",\"pads\":[]}", ev) &&
            ev.type == "watch",
        "parse watch snapshot line");
  check(parseGamepadEventLine(
            "{\"type\": \"state\", \"index\": 1, "
            "\"timestamp_ms\": 99, \"buttons\":[0,1],"
            "\"pressed\":[false,true],\"axes\":[0,-0.5]}",
            ev) &&
            ev.type == "state" && ev.index == 1 &&
            ev.raw.find("\"pressed\"") != std::string::npos,
        "parse state (spaced JSON, arrays ride in raw)");
  check(parseGamepadEventLine("{\"type\":\"disconnected\",\"index\":0}",
                              ev) &&
            !ev.hasValue && !ev.hasPressed,
        "parse disconnected (absent fields stay absent)");
  check(!parseGamepadEventLine("{\"ok\":true,\"type\":\"pong\"}", ev),
        "pong line is not an event");
  check(!parseGamepadEventLine("{\"type\":\"button\",\"index\":0}", ev),
        "unknown type dropped");
  check(!parseGamepadEventLine("not json", ev), "garbage dropped");
  check(!parseGamepadEventLine("{\"type\":\"button\"", ev) ||
            ev.type == "button",
        "truncated line never crashes");

  // --- fake daemon roundtrips ---
  std::string dir = "/tmp/sevyn-gamepad-test-" +
                    std::to_string((long long)getpid());
  mkdir(dir.c_str(), 0700);
  std::string sock = dir + "/gamepad.sock";
  FakeGamepadd fake;
  if (!fake.start(sock)) {
    printf("FAIL - fake daemon start\n");
    return 1;
  }
  GamepadClient client(sock, 2000);

  std::string list = client.list();
  check(list.find("\"pads\":[{") != std::string::npos &&
            list.find("\"level\":0.8") != std::string::npos,
        "LIST returns daemon line verbatim");

  std::string state = client.state(0);
  check(state.find("\"pad\":{\"index\":0") != std::string::npos &&
            state.find("\"button_values\":[0,1,") != std::string::npos,
        "STATE 0 returns pad line");

  std::string missing = client.state(3);
  check(missing.find("\"ok\":false") != std::string::npos &&
            missing.find("no gamepad at index 3") != std::string::npos,
        "STATE unknown index passes daemon error through");

  check(client.state(-1).find("\"code\":\"bad-argument\"") !=
            std::string::npos,
        "STATE -1 is bad-argument, no I/O");
  check(client.state(1000).find("\"code\":\"bad-argument\"") !=
            std::string::npos,
        "STATE 1000 is bad-argument, no I/O");

  // --- RUMBLE (engine slice 2) ---
  std::string rumble = client.rumble(0, 1.0, 0.6, 350);
  check(rumble.find("\"ok\":true") != std::string::npos,
        "RUMBLE returns daemon ok");
  check(fake.lastRumble == "RUMBLE 0 1.000 0.600 350",
        "RUMBLE wire shape exact");
  check(client.rumble(-1, 0.5, 0.5, 100)
                .find("\"code\":\"bad-argument\"") != std::string::npos,
        "RUMBLE bad index is bad-argument, no I/O");
  check(client.rumble(0, 1.5, 0.5, 100)
                .find("\"code\":\"bad-argument\"") != std::string::npos,
        "RUMBLE magnitude >1 is bad-argument, no I/O");
  check(client.rumble(0, 0.5, 0.5, 99999)
                .find("\"code\":\"bad-argument\"") != std::string::npos,
        "RUMBLE duration >5000 is bad-argument, no I/O");

  // --- WATCH stream ---
  std::mutex mu;
  std::vector<GamepadEvent> events;
  GamepadWatchClient watcher(sock);
  watcher.setHandler([&](const GamepadEvent& e) {
    std::lock_guard<std::mutex> lk(mu);
    events.push_back(e);
  });
  check(watcher.start(), "WATCH start connects");
  bool got3 = waitFor(
      [&] {
        std::lock_guard<std::mutex> lk(mu);
        return events.size() >= 3;
      },
      3000);
  check(got3, "WATCH delivers watch+connected+state");
  {
    std::lock_guard<std::mutex> lk(mu);
    check(events.size() == 3 && events[0].type == "watch" &&
              events[1].type == "connected" && events[1].index == 0 &&
              events[2].type == "state" && events[2].index == 0 &&
              events[2].raw.find("\"axes\":[0.0,-0.5,0.25,1.0]") !=
                  std::string::npos,
          "WATCH event fields (split line reassembled)");
  }
  watcher.stop();
  check(!watcher.running(), "WATCH stop joins reader");

  fake.stop();

  // --- transport failures ---
  GamepadClient dead(dir + "/nope.sock", 500);
  check(dead.list().find("\"code\":\"gamepad-unavailable\"") !=
            std::string::npos,
        "missing socket -> gamepad-unavailable");
  GamepadWatchClient deadWatcher(dir + "/nope.sock");
  check(!deadWatcher.start(), "WATCH missing socket -> start false");

  check(GamepadClient::errorJson("x", "a\"b").find("a\\\"b") !=
            std::string::npos,
        "errorJson escapes message");

  rmdir(dir.c_str());
  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
