// SevynOS v2 — test driver for the RN host commsd push client.
//
// Self-contained: spawns a fake commsd (Unix socket server with
// daemon-faithful SUBSCRIBE semantics — one {ok:true, subscribed:true}
// reply, then pushed JSON lines) in a thread and drives CommsClient
// against it, plus a missing socket, a refusing server, and a server
// that drops the connection mid-subscription (the reconnect path).
// No real daemon, no Matrix, no Hermes.
//
// Run: g++ -O2 -std=c++17 -Wall -Wextra -o /tmp/test-comms-client
//        v2/rn/host/comms-client.cc v2/rn/host/test-comms-client.cc -lpthread
//      /tmp/test-comms-client   (exit 0 on pass)
#include <algorithm>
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

#include "comms-client.h"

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

void sleepMs(int ms) {
  std::this_thread::sleep_for(std::chrono::milliseconds(ms));
}

// Wait up to timeoutMs for cond() to become true.
template <typename F>
bool waitFor(F cond, int timeoutMs = 5000) {
  auto deadline = std::chrono::steady_clock::now() +
                  std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    if (cond())
      return true;
    sleepMs(25);
  }
  return cond();
}

// --- fake commsd -----------------------------------------------------------
// Accepts connections; on "SUBSCRIBE" replies {ok:true, subscribed:true}
// and keeps the socket for pushes. push(line) writes to every live
// subscriber. dropClients() closes every accepted socket (commsd
// restart); the server keeps listening, so a reconnecting client
// re-subscribes. refuseSubscribe makes the SUBSCRIBE reply ok:false.
class FakeCommsd {
 public:
  explicit FakeCommsd(std::string path) : path_(std::move(path)) {}
  ~FakeCommsd() { stop(); }

  bool start() {
    unlink(path_.c_str());
    listenFd_ = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (listenFd_ < 0)
      return false;
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path_.c_str());
    if (bind(listenFd_, (sockaddr*)&addr, sizeof(addr)) != 0)
      return false;
    if (listen(listenFd_, 8) != 0)
      return false;
    stopping_ = false;
    thread_ = std::thread([this] { acceptLoop(); });
    return true;
  }

  void stop() {
    stopping_ = true;
    if (listenFd_ >= 0) {
      shutdown(listenFd_, SHUT_RDWR);
      close(listenFd_);
      listenFd_ = -1;
    }
    dropClients();
    if (thread_.joinable())
      thread_.join();
    // Join the serve threads (their reads end on the shutdown
    // above) so no thread touches this object after stop() returns.
    std::vector<std::thread> workers;
    {
      std::lock_guard<std::mutex> lk(workersMu_);
      workers.swap(workers_);
    }
    for (auto& w : workers)
      if (w.joinable())
        w.join();
    unlink(path_.c_str());
  }

  void setRefuseSubscribe(bool v) { refuse_ = v; }

  void push(const std::string& line) {
    std::lock_guard<std::mutex> lk(mu_);
    std::string withNl = line + "\n";
    for (int fd : clients_) {
      ssize_t n = write(fd, withNl.data(), withNl.size());
      (void)n;
    }
  }

  // Wake every subscriber's read with shutdown() only — the serve
  // thread owns its fd and is the sole closer (closing here too
  // would risk closing a reused fd number).
  void dropClients() {
    std::lock_guard<std::mutex> lk(mu_);
    for (int fd : clients_)
      shutdown(fd, SHUT_RDWR);
  }

  int subscribeCount() const { return subscribes_.load(); }

 private:
  void acceptLoop() {
    while (!stopping_.load()) {
      int fd = accept(listenFd_, nullptr, nullptr);
      if (fd < 0) {
        if (stopping_.load())
          return;
        continue;
      }
      {
        std::lock_guard<std::mutex> lk(workersMu_);
        workers_.emplace_back([this, fd] { serve(fd); });
      }
    }
  }

  void serve(int fd) {
    // One line in: SUBSCRIBE. Anything else gets {ok:false} (the
    // fake only speaks the push verb).
    std::string buf;
    char chunk[1024];
    while (!stopping_.load()) {
      ssize_t n = read(fd, chunk, sizeof(chunk));
      if (n <= 0)
        break;
      buf.append(chunk, (size_t)n);
      size_t nl = buf.find('\n');
      if (nl == std::string::npos)
        continue;
      std::string line = buf.substr(0, nl);
      if (line == "SUBSCRIBE") {
        subscribes_++;
        const char* reply = refuse_.load()
                                ? "{\"ok\":false,\"error\":\"nope\"}\n"
                                : "{\"ok\":true,\"subscribed\":true}\n";
        if (write(fd, reply, strlen(reply)) < 0)
          break;
        if (refuse_.load())
          break;
        {
          std::lock_guard<std::mutex> lk(mu_);
          clients_.push_back(fd);
        }
        // Hold the socket open until the client goes away or the
        // test drops it: read (and discard) anything further.
        char drain[1024];
        while (read(fd, drain, sizeof(drain)) > 0) {
        }
        break;
      }
      const char* reply = "{\"ok\":false,\"error\":\"unknown verb\"}\n";
      if (write(fd, reply, strlen(reply)) < 0)
        break;
    }
    {
      std::lock_guard<std::mutex> lk(mu_);
      clients_.erase(std::remove(clients_.begin(), clients_.end(), fd),
                     clients_.end());
    }
    close(fd);
  }

  std::string path_;
  int listenFd_ = -1;
  std::thread thread_;
  std::mutex workersMu_;
  std::vector<std::thread> workers_;
  std::atomic<bool> stopping_{false};
  std::atomic<bool> refuse_{false};
  std::atomic<int> subscribes_{0};
  std::mutex mu_;
  std::vector<int> clients_;
};

std::string sockPath() {
  char buf[128];
  snprintf(buf, sizeof(buf), "/tmp/test-comms-client-%d.sock",
           (int)getpid());
  return buf;
}

const char* kEvent1 =
    "{\"kind\":\"comms-event\",\"roomId\":\"!dm-plain:test.local\","
    "\"eventId\":\"$ev1\",\"type\":\"m.room.message\",\"sender\":\"@alice:test.local\","
    "\"body\":\"hello from alice\",\"ts\":1796587000000}";

}  // namespace

int main() {
  // --- parseCommsEventLine (no socket) -------------------------------------
  {
    CommsEvent ev;
    check(parseCommsEventLine(kEvent1, ev) && ev.roomId == "!dm-plain:test.local" &&
              ev.eventId == "$ev1" && ev.type == "m.room.message" &&
              ev.sender == "@alice:test.local" && ev.body == "hello from alice" &&
              ev.ts == 1796587000000LL,
          "parse: exact push shape");
    // Escapes: quote, backslash, newline, \u0041, and a surrogate
    // pair (U+1F600) in the body.
    const std::string esc =
        "{\"kind\":\"comms-event\",\"roomId\":\"!r:x\",\"eventId\":\"$e\","
        "\"type\":\"m.room.message\",\"sender\":\"@a:x\","
        "\"body\":\"say \\\"hi\\\" \\\\ \\n \\u0041 \\uD83D\\uDE00\",\"ts\":7}";
    check(parseCommsEventLine(esc, ev) &&
              ev.body == std::string("say \"hi\" \\ \n A \xF0\x9F\x98\x80") &&
              ev.ts == 7,
          "parse: escapes + unicode + surrogate pair");
    check(parseCommsEventLine("{\"ok\":true,\"subscribed\":true}", ev) == false,
          "parse: verb reply is not an event");
    check(parseCommsEventLine(
              "{\"kind\":\"comms-event\",\"roomId\":\"!r:x\",\"eventId\":\"$e\","
              "\"type\":\"m.room.message\",\"sender\":\"@a:x\",\"ts\":7}",
              ev) == false,
          "parse: missing body is not an event");
    check(parseCommsEventLine("not json at all", ev) == false,
          "parse: garbage is not an event");
    check(parseCommsEventLine(
              "{\"kind\":\"comms-event\",\"roomId\":\"!r:x\",\"eventId\":\"$e\","
              "\"type\":\"m.room.message\",\"sender\":\"@a:x\",\"body\":\"\"}",
              ev) &&
              ev.body.empty() && ev.ts == 0,
          "parse: empty body + missing ts parses (ts 0)");
  }

  // --- start() against a missing socket fails cleanly ----------------------
  {
    CommsClient c(sockPath() + ".missing");
    check(!c.start() && !c.running(), "start: missing socket returns false");
    c.stop();  // no-op; must not hang
  }

  // --- live subscription ----------------------------------------------------
  std::string path = sockPath();
  FakeCommsd server(path);
  check(server.start(), "fake commsd starts");
  {
    std::vector<CommsEvent> got;
    std::mutex mu;
    CommsClient c(path);
    c.setHandler([&](const CommsEvent& ev) {
      std::lock_guard<std::mutex> lk(mu);
      got.push_back(ev);
    });
    check(c.start() && c.running(), "start: subscribes to live daemon");
    check(waitFor([&] { return server.subscribeCount() >= 1; }),
          "server: saw the SUBSCRIBE");
    // A verb-reply-shaped line on a push socket is ignored, never
    // delivered as an event.
    server.push("{\"ok\":true,\"subscribed\":true}");
    server.push(kEvent1);
    check(waitFor([&] {
            std::lock_guard<std::mutex> lk(mu);
            return got.size() == 1;
          }),
          "push: event delivered to handler, reply line ignored");
    {
      std::lock_guard<std::mutex> lk(mu);
      check(got.size() == 1 && got[0].body == "hello from alice" &&
                got[0].sender == "@alice:test.local",
            "push: event fields exact");
    }
    // A second event on the same subscription, then unsubscribe.
    server.push(
        "{\"kind\":\"comms-event\",\"roomId\":\"!r:x\",\"eventId\":\"$ev2\","
        "\"type\":\"m.room.message\",\"sender\":\"@bob:x\",\"body\":\"second\",\"ts\":8}");
    check(waitFor([&] {
            std::lock_guard<std::mutex> lk(mu);
            return got.size() == 2;
          }),
          "push: second event delivered on the same subscription");
    c.stop();
    check(!c.running(), "stop: client stops");
    server.push(kEvent1);
    sleepMs(300);
    {
      std::lock_guard<std::mutex> lk(mu);
      check(got.size() == 2, "stop: no delivery after unsubscribe");
    }
  }

  // --- refused subscription -------------------------------------------------
  {
    FakeCommsd refusing(path + ".refuse");
    check(refusing.start(), "refusing fake commsd starts");
    refusing.setRefuseSubscribe(true);
    CommsClient c(path + ".refuse");
    check(!c.start() && !c.running(), "start: refused SUBSCRIBE returns false");
    refusing.stop();
  }

  // --- reconnect after the daemon drops the socket -------------------------
  {
    std::vector<CommsEvent> got;
    std::mutex mu;
    CommsClient c(path);
    c.setHandler([&](const CommsEvent& ev) {
      std::lock_guard<std::mutex> lk(mu);
      got.push_back(ev);
    });
    check(c.start(), "reconnect: initial subscribe");
    check(waitFor([&] { return server.subscribeCount() >= 2; }),
          "reconnect: server saw the subscribe");
    int before = server.subscribeCount();
    server.dropClients();  // commsd restart: the socket dies
    check(waitFor([&] { return server.subscribeCount() > before; }, 8000),
          "reconnect: client re-subscribes after the drop");
    server.push(
        "{\"kind\":\"comms-event\",\"roomId\":\"!r:x\",\"eventId\":\"$ev3\","
        "\"type\":\"m.room.message\",\"sender\":\"@carol:x\",\"body\":\"after restart\","
        "\"ts\":9}");
    check(waitFor(
              [&] {
                std::lock_guard<std::mutex> lk(mu);
                return !got.empty();
              },
              8000),
          "reconnect: event delivered on the re-established subscription");
    {
      std::lock_guard<std::mutex> lk(mu);
      check(!got.empty() && got[0].body == "after restart",
            "reconnect: post-restart event fields exact");
    }
    c.stop();
  }
  server.stop();

  printf("%d passed, %d failed\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
