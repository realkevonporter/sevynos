// SevynOS v2 Stage 5 — host bridge + control-socket test.
//
// Drives the real CompositorBridge and RuntimeControlServer
// against a fake compositor (a thread speaking bridge v1 on a
// temp Unix socket: adopt/move/resize/release/ping + the
// chromium_died event), proving, with no Genesis, no Wayland and
// no Hermes:
//   1. embed round-trips: adopt + the configure resize, and the
//      control socket reports "embedded: yes <rect>".
//   2. idempotent re-embed: same size -> move, new size -> resize.
//   3. chromium_died clears the adopted state (status -> no) and
//      a later embed re-adopts.
//   4. "already adopted" recovery (a record that survived a host
//      restart): adopt refuses, move + resize recover it.
//   5. a dead compositor fails fast ("compositor unavailable") and
//      a dropped bridge connection clears the state.
//   6. bad embed arguments and unknown verbs are errors, never a
//      hang or a crash.
//   7. menus (M4): the JSON writer (escaping, nesting, validation,
//      the 4 KB line cap) + the bridge menu ops (set / clear / open
//      by id / open inline / close) + menu-picked / menu-dismissed
//      delivery to the menu event handler (foreign sessions and
//      focus-changed are not forwarded).
//   8. displays (HDMI P5): display-status / display-mode /
//      display-output, including the fail-fast without a compositor.
//   9. windows (P6, mini player): window-always-on-top /
//      window-resize, including the fail-fast without a compositor.
//  10. window off-screen self-heal: window-status / window-move
//      round-trips + the pure parse/decision in
//      window-self-heal.h (off-screen centers on the primary,
//      on-screen/maximized/fullscreen/tiled/minimized skip,
//      non-origin primary origins are honored).
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I. -o /tmp/test-stage5
//        compositor-bridge.cc runtime-control.cc common.cc
//        test-compositor-bridge.cc -lpthread
// (common.cc is only needed for logLine; the test never opens a
// Wayland display.)
#include <algorithm>
#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <poll.h>
#include <set>
#include <string>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <thread>
#include <unistd.h>
#include <vector>

#include "compositor-bridge.h"
#include "menu-json.h"
#include "runtime-control.h"
#include "window-self-heal.h"

using namespace sevyn;

namespace {

int failures = 0;

void check(bool ok, const std::string& name, const std::string& detail = "") {
  if (ok) {
    printf("ok - %s%s\n", name.c_str(),
           detail.empty() ? "" : (" (" + detail + ")").c_str());
  } else {
    printf("FAIL - %s%s\n", name.c_str(),
           detail.empty() ? "" : (" (" + detail + ")").c_str());
    failures++;
  }
}

std::string tmpDir() {
  char tmpl[] = "/tmp/stage5-test-XXXXXX";
  char* d = mkdtemp(tmpl);
  assert(d);
  return d;
}

// One JSON string field, same minimal parse as the bridge client.
std::string field(const std::string& line, const char* key) {
  std::string pat = std::string("\"") + key + "\"";
  size_t at = line.find(pat);
  if (at == std::string::npos)
    return "";
  size_t colon = line.find(':', at + pat.size());
  if (colon == std::string::npos)
    return "";
  size_t q1 = line.find('"', colon + 1);
  if (q1 == std::string::npos)
    return "";
  size_t q2 = line.find('"', q1 + 1);
  if (q2 == std::string::npos)
    return "";
  return line.substr(q1 + 1, q2 - q1 - 1);
}

int fieldInt(const std::string& line, const char* key) {
  std::string pat = std::string("\"") + key + "\"";
  size_t at = line.find(pat);
  if (at == std::string::npos)
    return 0;
  size_t colon = line.find(':', at + pat.size());
  if (colon == std::string::npos)
    return 0;
  return atoi(line.c_str() + colon + 1);
}

// --- fake compositor (bridge v1, minimal but faithful) ---------------
class FakeCompositor {
 public:
  explicit FakeCompositor(std::string path) : path_(std::move(path)) {}
  ~FakeCompositor() { stop(); }

  void start() {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    assert(fd >= 0);
    unlink(path_.c_str());
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path_.c_str());
    assert(bind(fd, (sockaddr*)&addr, sizeof(addr)) == 0);
    assert(listen(fd, 4) == 0);
    listenFd_ = fd;
    thread_ = std::thread([this] { acceptLoop(); });
  }

  void stop() {
    if (stopping_.exchange(true))
      return;
    closeConn();
    int fd = listenFd_.exchange(-1);
    if (fd >= 0) {
      shutdown(fd, SHUT_RDWR);
      close(fd);
    }
    if (thread_.joinable())
      thread_.join();
    unlink(path_.c_str());
  }

  // Drop the live bridge connection (compositor death) without
  // stopping the listener: the next op reconnects.
  void dropConnection() { closeConn(); }

  // Push an unsolicited event line to the connected bridge client.
  void sendEvent(const std::string& line) {
    std::lock_guard<std::mutex> lk(connMutex_);
    if (connFd_ < 0)
      return;
    std::string l = line + "\n";
    (void)!write(connFd_, l.data(), l.size());
  }

  // Pretend the compositor already holds an adoption for the
  // session (a record that survived a host restart).
  void forceAdopted(const std::string& session, int pid, ContentRect rect) {
    std::lock_guard<std::mutex> lk(mutex_);
    adopted_ = true;
    session_ = session;
    pid_ = pid;
    rect_ = rect;
  }

  std::vector<std::string> ops() {
    std::lock_guard<std::mutex> lk(mutex_);
    return ops_;
  }
  void clearOps() {
    std::lock_guard<std::mutex> lk(mutex_);
    ops_.clear();
  }
  bool adopted() {
    std::lock_guard<std::mutex> lk(mutex_);
    return adopted_;
  }
  // Menus (M4): the registered menu ids for the session, the raw
  // menu lines received, and the id (or "inline") of the menu the
  // last menu-open opened.
  std::vector<std::string> menus() {
    std::lock_guard<std::mutex> lk(mutex_);
    return menus_;
  }
  std::vector<std::string> menuLines() {
    std::lock_guard<std::mutex> lk(mutex_);
    return menuLines_;
  }
  std::string openMenu() {
    std::lock_guard<std::mutex> lk(mutex_);
    return openMenu_;
  }
  // Displays (HDMI P5): the arrangement the fake is in and the
  // raw display lines received.
  std::string displayMode() {
    std::lock_guard<std::mutex> lk(mutex_);
    return displayMode_;
  }
  std::vector<std::string> displayLines() {
    std::lock_guard<std::mutex> lk(mutex_);
    return displayLines_;
  }
  // Workspaces (gap unit 34): the fake's current index + count.
  int workspaceCurrent() {
    std::lock_guard<std::mutex> lk(mutex_);
    return workspaceCurrent_;
  }
  int workspaceTotal() {
    std::lock_guard<std::mutex> lk(mutex_);
    return workspaceTotal_;
  }
  // Lock (P4): the per-output idle seconds and the locked state
  // the fake reports; the test drives both.
  void setIdleSecs(long long s1, long long s2) {
    std::lock_guard<std::mutex> lk(mutex_);
    idleSecs1_ = s1;
    idleSecs2_ = s2;
  }
  void setLocked(bool locked) {
    std::lock_guard<std::mutex> lk(mutex_);
    locked_ = locked;
  }
  // Windows (P6): the always-on-top flag and the content size the
  // fake is in, and the raw window lines received.
  bool alwaysOnTop() {
    std::lock_guard<std::mutex> lk(mutex_);
    return alwaysOnTop_;
  }
  int windowWidth() {
    std::lock_guard<std::mutex> lk(mutex_);
    return windowW_;
  }
  int windowHeight() {
    std::lock_guard<std::mutex> lk(mutex_);
    return windowH_;
  }
  std::vector<std::string> windowLines() {
    std::lock_guard<std::mutex> lk(mutex_);
    return windowLines_;
  }
  // Self-heal: the fake window's surface location + state flags
  // (window-status reports them, window-move sets the location),
  // and the primary output's global origin (display-status
  // reports it — a non-origin primary is the extend case).
  void setWindowLocation(int x, int y) {
    std::lock_guard<std::mutex> lk(mutex_);
    windowX_ = x;
    windowY_ = y;
  }
  void setWindowFlags(bool minimized, bool maximized, bool fullscreen,
                      bool tiled) {
    std::lock_guard<std::mutex> lk(mutex_);
    winMinimized_ = minimized;
    winMaximized_ = maximized;
    winFullscreen_ = fullscreen;
    winTiled_ = tiled;
  }
  int windowX() {
    std::lock_guard<std::mutex> lk(mutex_);
    return windowX_;
  }
  int windowY() {
    std::lock_guard<std::mutex> lk(mutex_);
    return windowY_;
  }
  void setPrimaryOrigin(int x, int y) {
    std::lock_guard<std::mutex> lk(mutex_);
    primaryX_ = x;
    primaryY_ = y;
  }
  // Text input (gap unit 18): the flag the fake is in, and the raw
  // text-input lines received.
  bool textInputActive() {
    std::lock_guard<std::mutex> lk(mutex_);
    return textInputActive_;
  }
  std::vector<std::string> textInputLines() {
    std::lock_guard<std::mutex> lk(mutex_);
    return textInputLines_;
  }
  // Genesis shell follow-ups (pin 79f20e41): raw lines + state.
  std::vector<std::string> shellLines() {
    std::lock_guard<std::mutex> lk(mutex_);
    return shellLines_;
  }
  std::string primary() {
    std::lock_guard<std::mutex> lk(mutex_);
    return primary_;
  }
  bool tiling() {
    std::lock_guard<std::mutex> lk(mutex_);
    return tiling_;
  }
  size_t blurRegions() {
    std::lock_guard<std::mutex> lk(mutex_);
    return blurIds_.size();
  }

 private:
  void closeConn() {
    std::lock_guard<std::mutex> lk(connMutex_);
    if (connFd_ >= 0) {
      shutdown(connFd_, SHUT_RDWR);
      close(connFd_);
      connFd_ = -1;
    }
  }

  std::string handle(const std::string& line) {
    std::string op = field(line, "op");
    if (op.empty())
      return "{\"v\":1,\"ok\":false,\"op\":\"(unparsed)\",\"error\":\"malformed "
             "request\"}";
    std::string ok = "{\"v\":1,\"ok\":true,\"op\":\"" + op + "\"}";
    std::string err = "{\"v\":1,\"ok\":false,\"op\":\"" + op +
                      "\",\"error\":\"%s\"}";
    char buf[256];
    std::lock_guard<std::mutex> lk(mutex_);
    ops_.push_back(op);
    if (op == "ping")
      return ok;
    if (op == "adopt") {
      if (adopted_) {
        snprintf(buf, sizeof(buf), err.c_str(), "already adopted");
        return buf;
      }
      int pid = fieldInt(line, "chromium_pid");
      if (pid == 9999) {
        snprintf(buf, sizeof(buf), err.c_str(), "dead chromium pid");
        return buf;
      }
      adopted_ = true;
      session_ = field(line, "session");
      pid_ = pid;
      return ok;
    }
    if (op == "move" || op == "resize") {
      if (!adopted_) {
        snprintf(buf, sizeof(buf), err.c_str(), "unknown session");
        return buf;
      }
      return ok;
    }
    if (op == "release") {
      if (!adopted_) {
        snprintf(buf, sizeof(buf), err.c_str(), "unknown session");
        return buf;
      }
      adopted_ = false;
      return ok;
    }
    if (op == "menu-set") {
      // The menu object is the only "id" in the line (op and
      // session carry no id field): the first "id" is the menu's.
      std::string id = field(line, "id");
      if (id.empty() || id == "inline") {
        snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
        return buf;
      }
      menuLines_.push_back(line);
      menus_.push_back(id);
      return ok;
    }
    if (op == "menu-clear") {
      menuLines_.push_back(line);
      menus_.clear();
      return ok;
    }
    if (op == "menu-open") {
      menuLines_.push_back(line);
      if (line.find("\"items\"") != std::string::npos) {
        // Inline popup: the items must be a non-empty array.
        if (line.find("\"items\":[]") != std::string::npos) {
          snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
          return buf;
        }
        openMenu_ = "inline";
        return ok;
      }
      std::string id = field(line, "menu");
      if (id.empty()) {
        snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
        return buf;
      }
      for (const std::string& m : menus_) {
        if (m == id) {
          openMenu_ = id;
          return ok;
        }
      }
      snprintf(buf, sizeof(buf), err.c_str(), "unknown menu");
      return buf;
    }
    if (op == "menu-close") {
      menuLines_.push_back(line);
      openMenu_.clear();
      return ok;
    }
    if (op == "workspace-list" || op == "workspace-switch") {
      if (op == "workspace-switch") {
        int index = fieldInt(line, "index");
        if (index < 0) {
          snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
          return buf;
        }
        if (index >= workspaceTotal_)
          workspaceTotal_ = index + 1;
        workspaceCurrent_ = index;
      }
      std::string list;
      for (int i = 0; i < workspaceTotal_; i++) {
        if (i)
          list += ",";
        list += "{\"index\":" + std::to_string(i) + ",\"windows\":[]}";
      }
      return "{\"v\":1,\"ok\":true,\"op\":\"" + op +
             "\",\"workspaces\":{\"workspaces\":[" + list +
             "],\"current\":" + std::to_string(workspaceCurrent_) +
             "},\"current\":" + std::to_string(workspaceCurrent_) + "}";
    }
    if (op == "display-status") {
      displayLines_.push_back(line);
      std::string reply =
          "{\"v\":1,\"ok\":true,\"op\":\"display-status\",\"mode\":\"" +
          displayMode_ + "\",\"side\":\"" + displaySide_ +
          "\",\"outputs\":[{\"name\":\"SEVYN-1\",\"x\":" +
          std::to_string(primaryX_) + ",\"y\":" +
          std::to_string(primaryY_) +
          ",\"w\":1920,"
          "\"h\":1080,\"primary\":true,\"mode_w\":1920,\"mode_h\":1080,"
          "\"refresh\":60,\"scale\":1,\"modes\":[{\"w\":1920,\"h\":1080,"
          "\"refresh\":60,\"preferred\":true}]},{\"name\":\"SEVYN-2\","
          "\"x\":1920,\"y\":0,\"w\":1920,\"h\":1080,\"primary\":false,"
          "\"mode_w\":" +
          std::to_string(displayOutputW_) +
          ",\"mode_h\":" + std::to_string(displayOutputH_) +
          ",\"refresh\":60,\"scale\":1,\"modes\":[{\"w\":1920,\"h\":1080,"
          "\"refresh\":60,\"preferred\":true},{\"w\":1280,\"h\":720,"
          "\"refresh\":60,\"preferred\":false}]}]}";
      return reply;
    }
    if (op == "display-mode") {
      displayLines_.push_back(line);
      std::string mode = field(line, "mode");
      std::string side = field(line, "side");
      if (mode != "mirror" && mode != "extend") {
        snprintf(buf, sizeof(buf), err.c_str(), "unknown mode");
        return buf;
      }
      if (side != "left" && side != "right") {
        snprintf(buf, sizeof(buf), err.c_str(), "unknown side");
        return buf;
      }
      displayMode_ = mode;
      displaySide_ = side;
      return ok;
    }
    if (op == "display-output") {
      displayLines_.push_back(line);
      std::string output = field(line, "output");
      int w = fieldInt(line, "w");
      int h = fieldInt(line, "h");
      // The fake has one secondary (SEVYN-2) with two reported
      // modes; the primary's mode is fixed, and an unreported
      // size is refused — the same shape as the real compositor.
      if (output != "SEVYN-2" || w <= 0 || h <= 0) {
        snprintf(buf, sizeof(buf), err.c_str(), "unknown output");
        return buf;
      }
      if (!((w == 1920 && h == 1080) || (w == 1280 && h == 720))) {
        snprintf(buf, sizeof(buf), err.c_str(), "unknown mode");
        return buf;
      }
      displayOutputW_ = w;
      displayOutputH_ = h;
      return ok;
    }
    // Lock (P4): the idle-state reply carries one "idle_secs" per
    // output (the two outputs idle for different lengths, so the
    // client must take the max); the lock-status reply carries the
    // live locked state. Same shape as the real compositor
    // (idle.rs IdleStateJson, session_lock.rs lock_status_ok).
    if (op == "idle-state") {
      std::string reply =
          "{\"v\":1,\"ok\":true,\"op\":\"idle-state\",\"idle\":{\"timeout_secs\":300,"
          "\"outputs\":[{\"name\":\"SEVYN-1\",\"timeout_secs\":300,\"idle_secs\":";
      reply += std::to_string(idleSecs1_);
      reply +=
          ",\"off\":false,\"explicit\":null},{\"name\":\"SEVYN-2\",\"timeout_secs\":300,"
          "\"idle_secs\":";
      reply += std::to_string(idleSecs2_);
      reply += ",\"off\":false,\"explicit\":null}]}}";
      return reply;
    }
    if (op == "lock-status") {
      return std::string("{\"v\":1,\"ok\":true,\"op\":\"lock-status\",\"locked\":") +
             (locked_ ? "true" : "false") + "}";
    }
    // Windows (P6, mini player): the flag is a JSON bool, not a
    // string, so field() cannot read it — match the literal (the
    // same shape the real compositor parses). A missing flag is
    // "malformed request"; a zero size is too.
    if (op == "window-always-on-top") {
      windowLines_.push_back(line);
      if (line.find("\"always_on_top\":true") == std::string::npos &&
          line.find("\"always_on_top\":false") == std::string::npos) {
        snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
        return buf;
      }
      alwaysOnTop_ =
          line.find("\"always_on_top\":true") != std::string::npos;
      return ok;
    }
    if (op == "window-resize") {
      windowLines_.push_back(line);
      int w = fieldInt(line, "w");
      int h = fieldInt(line, "h");
      if (w <= 0 || h <= 0) {
        snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
        return buf;
      }
      windowW_ = w;
      windowH_ = h;
      return ok;
    }
    // Self-heal: window-status reports the fake window's state
    // in Genesis's nested "window" shape; window-move sets the
    // surface location (refusing maximized/fullscreen like
    // Genesis) and replies the resulting state.
    if (op == "window-status" || op == "window-move") {
      windowLines_.push_back(line);
      std::string sess = field(line, "session");
      if (sess.empty()) {
        snprintf(buf, sizeof(buf), err.c_str(), "unknown window");
        return buf;
      }
      if (op == "window-move") {
        if (winMaximized_) {
          snprintf(buf, sizeof(buf), err.c_str(), "window maximized");
          return buf;
        }
        if (winFullscreen_) {
          snprintf(buf, sizeof(buf), err.c_str(), "window fullscreen");
          return buf;
        }
        if (line.find("\"x\":") == std::string::npos ||
            line.find("\"y\":") == std::string::npos) {
          snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
          return buf;
        }
        windowX_ = fieldInt(line, "x");
        windowY_ = fieldInt(line, "y");
      }
      auto flag = [](bool v) { return v ? "true" : "false"; };
      return std::string("{\"v\":1,\"ok\":true,\"op\":\"") + op +
             "\",\"session\":\"" + sess +
             "\",\"window\":{\"surface_id\":7,\"session\":\"" + sess +
             "\",\"app_id\":\"files\",\"title\":\"Files\",\"x\":" +
             std::to_string(windowX_) + ",\"y\":" +
             std::to_string(windowY_) + ",\"w\":" +
             std::to_string(windowW_) + ",\"h\":" +
             std::to_string(windowH_) + ",\"minimized\":" +
             flag(winMinimized_) + ",\"maximized\":" +
             flag(winMaximized_) + ",\"fullscreen\":" +
             flag(winFullscreen_) + ",\"activated\":true,\"urgent\":false,"
             "\"always_on_top\":" +
             flag(alwaysOnTop_) +
             ",\"animating\":false,\"tiling\":false,\"tiled\":" +
             flag(winTiled_) + ",\"floating\":false}}";
    }
    // Text input (gap unit 18): the flag is a JSON bool, not a
    // string, so field() cannot read it — match the literal (the
    // same shape as the real compositor parses). A missing flag is
    // "malformed request".
    if (op == "text-input-active") {
      textInputLines_.push_back(line);
      if (line.find("\"active\":true") == std::string::npos &&
          line.find("\"active\":false") == std::string::npos) {
        snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
        return buf;
      }
      textInputActive_ =
          line.find("\"active\":true") != std::string::npos;
      return ok;
    }
    // Genesis shell follow-ups (pin 79f20e41): faithful shapes
    // from Genesis runtime_bridge.rs at the pin.
    if (op == "menu-appearance" || op == "placement-policy" ||
        op == "backdrop-blur" || op == "display-primary") {
      shellLines_.push_back(line);
      if (op == "menu-appearance") {
        std::string mode = field(line, "mode");
        std::string accent = field(line, "accent");
        if ((mode.empty() && accent.empty()) ||
            (!mode.empty() && mode != "light" && mode != "dark") ||
            (!accent.empty() &&
             (accent.size() != 7 || accent[0] != '#'))) {
          snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
          return buf;
        }
      }
      if (op == "placement-policy") {
        std::string policy = field(line, "policy");
        if (policy != "cascade" && policy != "center") {
          snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
          return buf;
        }
      }
      if (op == "backdrop-blur") {
        std::string id = field(line, "id");
        if (id.empty()) {
          snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
          return buf;
        }
        blurIds_.erase(id);
        if (line.find("\"enabled\":false") == std::string::npos) {
          if (fieldInt(line, "w") <= 0 || fieldInt(line, "h") <= 0) {
            snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
            return buf;
          }
          std::string output = field(line, "output");
          if (!output.empty() && output != "SEVYN-1" &&
              output != "SEVYN-2") {
            snprintf(buf, sizeof(buf), err.c_str(), "unknown output");
            return buf;
          }
          blurIds_.insert(id);
        }
      }
      if (op == "display-primary") {
        std::string output = field(line, "output");
        if (output != "SEVYN-1" && output != "SEVYN-2") {
          snprintf(buf, sizeof(buf), err.c_str(), "unknown output");
          return buf;
        }
        primary_ = output;
      }
      return ok;
    }
    if (op == "lock-subscribe") {
      shellLines_.push_back(line);
      // The snapshot event follows the reply on the wire.
      pendingEvent_ =
          std::string("{\"v\":1,\"event\":\"") +
          (locked_ ? "locked" : "unlocked") +
          "\",\"locked\":" + (locked_ ? "true" : "false") +
          ",\"reason\":\"snapshot\"}";
      return std::string(
                 "{\"v\":1,\"ok\":true,\"op\":\"lock-subscribe\",\"locked\":") +
             (locked_ ? "true" : "false") + "}";
    }
    if (op == "tiling-mode" || op == "tiling-state") {
      shellLines_.push_back(line);
      int index = line.find("\"index\"") == std::string::npos
                      ? workspaceCurrent_
                      : fieldInt(line, "index");
      if (index < 0) {
        snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
        return buf;
      }
      if (op == "tiling-mode") {
        if (line.find("\"enabled\":true") != std::string::npos)
          tiling_ = true;
        else if (line.find("\"enabled\":false") != std::string::npos)
          tiling_ = false;
        else
          tiling_ = !tiling_;
      }
      return "{\"v\":1,\"ok\":true,\"op\":\"" + op + "\",\"tiling\":" +
             (tiling_ ? "true" : "false") +
             ",\"current\":" + std::to_string(index) + ",\"windows\":[]}";
    }
    if (op == "drag-start" || op == "drag-state") {
      shellLines_.push_back(line);
      if (op == "drag-start") {
        if (line.find("\"items\":[]") != std::string::npos ||
            line.find("\"actions\":[]") != std::string::npos) {
          snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
          return buf;
        }
        dragActive_ = true;
      }
      return "{\"v\":1,\"ok\":true,\"op\":\"" + op +
             "\",\"drag\":{\"active\":" + (dragActive_ ? "true" : "false") +
             ",\"server\":" + (dragActive_ ? "true" : "false") +
             ",\"action\":\"none\"}}";
    }
    if (op == "global-shortcuts-bind" || op == "global-shortcuts-list" ||
        op == "global-shortcuts-unbind") {
      shellLines_.push_back(line);
      std::string sess = field(line, "session");
      if (op == "global-shortcuts-bind") {
        if (sess.empty() ||
            line.find("\"shortcuts\"") == std::string::npos) {
          snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
          return buf;
        }
        // Replace the session's set; a LOGO+l trigger is the
        // reserved system chord (Genesis refuses per-shortcut).
        shortcuts_.erase(
            std::remove_if(shortcuts_.begin(), shortcuts_.end(),
                           [&](const std::vector<std::string>& s) {
                             return s[0] == sess;
                           }),
            shortcuts_.end());
        size_t at = line.find("\"shortcuts\"");
        while (true) {
          size_t idAt = line.find("\"id\":\"", at);
          if (idAt == std::string::npos) break;
          size_t idEnd = line.find('"', idAt + 6);
          std::string id = line.substr(idAt + 6, idEnd - idAt - 6);
          size_t trigAt = line.find("\"preferred_trigger\":\"", idEnd);
          size_t trigEnd =
              trigAt == std::string::npos
                  ? trigAt
                  : line.find('"', trigAt + 21);
          std::string trigger =
              trigAt == std::string::npos
                  ? ""
                  : line.substr(trigAt + 21, trigEnd - trigAt - 21);
          shortcuts_.push_back({sess, id, trigger});
          at = idEnd;
        }
      }
      if (op == "global-shortcuts-unbind") {
        if (sess.empty()) {
          snprintf(buf, sizeof(buf), err.c_str(), "malformed request");
          return buf;
        }
        std::string id = field(line, "id");
        shortcuts_.erase(
            std::remove_if(shortcuts_.begin(), shortcuts_.end(),
                           [&](const std::vector<std::string>& s) {
                             return s[0] == sess &&
                                    (id.empty() || s[1] == id);
                           }),
            shortcuts_.end());
      }
      std::string list;
      bool first = true;
      for (const auto& s : shortcuts_) {
        if (!sess.empty() && op != "global-shortcuts-bind" &&
            s[0] != sess)
          continue;
        if (!first) list += ",";
        first = false;
        bool reserved = s[2] == "LOGO+l";
        list += "{\"session\":\"" + s[0] + "\",\"id\":\"" + s[1] +
                "\",\"description\":\"\",\"trigger\":\"" +
                (reserved ? std::string("") : s[2]) +
                "\",\"bound\":" + (reserved ? "false" : "true") +
                (reserved
                     ? ",\"error\":\"reserved by system shortcut lock\""
                     : "") +
                "}";
      }
      return "{\"v\":1,\"ok\":true,\"op\":\"" + op +
             "\",\"shortcuts\":[" + list + "]}";
    }
    snprintf(buf, sizeof(buf), err.c_str(), "unknown op");
    return buf;
  }

  void serveConn(int conn) {
    std::string buf;
    char chunk[4096];
    while (!stopping_) {
      pollfd pfd{conn, POLLIN, 0};
      int pr = poll(&pfd, 1, 100);
      if (pr <= 0)
        continue;
      ssize_t n = read(conn, chunk, sizeof(chunk));
      if (n <= 0)
        break;
      buf.append(chunk, n);
      size_t nl;
      while ((nl = buf.find('\n')) != std::string::npos) {
        std::string line = buf.substr(0, nl);
        buf.erase(0, nl + 1);
        std::string reply = handle(line) + "\n";
        {
          // lock-subscribe's snapshot event follows its reply.
          std::lock_guard<std::mutex> lk(mutex_);
          if (!pendingEvent_.empty()) {
            reply += pendingEvent_ + "\n";
            pendingEvent_.clear();
          }
        }
        ssize_t sent = 0;
        while (sent < (ssize_t)reply.size()) {
          ssize_t w = write(conn, reply.data() + sent, reply.size() - sent);
          if (w <= 0)
            break;
          sent += w;
        }
      }
    }
  }

  void acceptLoop() {
    while (!stopping_) {
      int fd = listenFd_.load();
      if (fd < 0)
        return;
      int conn = accept(fd, nullptr, nullptr);
      if (conn < 0) {
        if (stopping_)
          return;
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
        continue;
      }
      {
        std::lock_guard<std::mutex> lk(connMutex_);
        connFd_ = conn;
      }
      serveConn(conn);
      {
        std::lock_guard<std::mutex> lk(connMutex_);
        connFd_ = -1;
      }
      close(conn);
    }
  }

  std::string path_;
  std::atomic<int> listenFd_{-1};
  std::thread thread_;
  std::atomic<bool> stopping_{false};
  std::mutex connMutex_;
  int connFd_ = -1;
  std::mutex mutex_;
  std::vector<std::string> ops_;
  bool adopted_ = false;
  std::string session_;
  int pid_ = 0;
  ContentRect rect_;
  // Menus (M4): registered ids, raw menu lines, last opened menu.
  std::vector<std::string> menus_;
  std::vector<std::string> menuLines_;
  std::string openMenu_;
  // Displays (HDMI P5): the arrangement the fake is in, the
  // secondary's current mode, and the raw display lines received.
  std::string displayMode_ = "mirror";
  std::string displaySide_ = "right";
  int displayOutputW_ = 1920;
  int displayOutputH_ = 1080;
  std::vector<std::string> displayLines_;
  // Workspaces (gap unit 34): dynamic — switch creates up to the
  // index, like Genesis.
  int workspaceCurrent_ = 0;
  int workspaceTotal_ = 1;
  // Windows (P6): the always-on-top flag, the content size, and
  // the raw window lines received.
  bool alwaysOnTop_ = false;
  int windowW_ = 800;
  int windowH_ = 500;
  std::vector<std::string> windowLines_;
  // Self-heal fake state: surface location + state flags, and
  // the primary output's global origin.
  int windowX_ = 100;
  int windowY_ = 100;
  bool winMinimized_ = false;
  bool winMaximized_ = false;
  bool winFullscreen_ = false;
  bool winTiled_ = false;
  int primaryX_ = 0;
  int primaryY_ = 0;
  // Text input (gap unit 18): the flag, and the raw text-input
  // lines received.
  bool textInputActive_ = false;
  std::vector<std::string> textInputLines_;
  // Lock (P4): the per-output idle seconds and the locked state
  // the fake reports (idle_secs differ per output, so the client
  // must take the max).
  long long idleSecs1_ = 30;
  long long idleSecs2_ = 420;
  bool locked_ = false;
  // Genesis shell follow-ups (pin 79f20e41).
  std::vector<std::string> shellLines_;
  std::set<std::string> blurIds_;
  std::string primary_ = "SEVYN-1";
  bool tiling_ = false;
  bool dragActive_ = false;
  std::vector<std::vector<std::string>> shortcuts_;
  std::string pendingEvent_;
};

// --- one-shot control-socket client -----------------------------------
std::string controlRoundTrip(const std::string& sockPath,
                             const std::string& line) {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0)
    return "";
  timeval tv{};
  tv.tv_sec = 5;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", sockPath.c_str());
  if (connect(fd, (sockaddr*)&addr, sizeof(addr)) != 0) {
    close(fd);
    return "";
  }
  std::string req = line + "\n";
  (void)!write(fd, req.data(), req.size());
  std::string out;
  char buf[1024];
  while (true) {
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n <= 0)
      break;
    out.append(buf, n);
    if (out.find('\n') != std::string::npos)
      break;
  }
  close(fd);
  size_t nl = out.find('\n');
  if (nl != std::string::npos)
    out.erase(nl);
  return out;
}

bool waitStatus(const std::string& sockPath, const std::string& want,
                int timeoutMs = 5000) {
  auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    if (controlRoundTrip(sockPath, "browser-embedded-status") == want)
      return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }
  return false;
}

struct Fixture {
  std::string dir;
  std::string compSock;
  std::string ctlSock;
  FakeCompositor fake;
  explicit Fixture()
      : dir(tmpDir()),
        compSock(dir + "/compositor.sock"),
        ctlSock(dir + "/runtime.sock"),
        fake(compSock) {
    fake.start();
  }
  ~Fixture() { fake.stop(); }
};

std::unique_ptr<RuntimeControlServer> makeServer(Fixture& f,
                                                 const std::string& session) {
  auto srv = std::make_unique<RuntimeControlServer>("browser", f.ctlSock,
                                                    session, f.compSock);
  if (!srv->start()) {
    printf("FAIL - control server would not start\n");
    failures++;
  }
  return srv;
}

} // namespace

int main() {
  const std::string session = "runtime:424242";

  // 1-2. Embed round-trip + idempotent re-embed.
  {
    Fixture f;
    auto srv = makeServer(f, session);
    std::string r = controlRoundTrip(
        f.ctlSock, "browser-embed 4242 0 152 800 348");
    check(r == "embedded: yes 0,152,800x348", "embed adopts", r);
    std::vector<std::string> ops = f.fake.ops();
    check(ops.size() == 2 && ops[0] == "adopt" && ops[1] == "resize",
          "first embed is adopt + configure resize",
          ops.size() == 2 ? ops[0] + "," + ops[1] : "wrong op count");
    check(f.fake.adopted(), "fake compositor holds the adoption");
    check(controlRoundTrip(f.ctlSock, "browser-embedded-status") ==
              "embedded: yes 0,152,800x348",
          "status reports the adopted rect");

    f.fake.clearOps();
    r = controlRoundTrip(f.ctlSock, "browser-embed 4242 10 152 800 348");
    check(r == "embedded: yes 10,152,800x348", "same-size re-embed moves",
          r);
    ops = f.fake.ops();
    check(ops.size() == 1 && ops[0] == "move", "same size sends only move",
          ops.empty() ? "no ops" : ops[0]);

    f.fake.clearOps();
    r = controlRoundTrip(f.ctlSock, "browser-embed 4242 0 152 800 300");
    check(r == "embedded: yes 0,152,800x300", "new-size re-embed resizes",
          r);
    ops = f.fake.ops();
    check(ops.size() == 1 && ops[0] == "resize",
          "new size sends only resize", ops.empty() ? "no ops" : ops[0]);

    // 3. chromium_died clears the state; a later embed re-adopts.
    f.fake.sendEvent("{\"v\":1,\"event\":\"chromium_died\",\"session\":\"" +
                     session + "\"}");
    check(waitStatus(f.ctlSock, "embedded: no"),
          "chromium_died clears embedded state");
    f.fake.clearOps();
    r = controlRoundTrip(f.ctlSock, "browser-embed 4242 0 152 800 348");
    check(r == "embedded: yes 0,152,800x348", "re-embed after death", r);
    ops = f.fake.ops();
    // The fake still held the old adoption (it never dropped it),
    // so the host's adopt hits "already adopted" and recovers
    // with move + resize.
    check(ops.size() == 3 && ops[0] == "adopt" && ops[1] == "move" &&
              ops[2] == "resize",
          "re-embed after death recovers via move+resize",
          ops.size() == 3 ? ops[0] + "," + ops[1] + "," + ops[2]
                          : "wrong op count");

    // Release verb.
    r = controlRoundTrip(f.ctlSock, "browser-release");
    check(r == "ok released", "browser-release releases", r);
    check(controlRoundTrip(f.ctlSock, "browser-embedded-status") ==
              "embedded: no",
          "status is no after release");
    r = controlRoundTrip(f.ctlSock, "browser-release");
    check(r == "ok not-embedded", "second release is a no-op", r);
    srv->stop();
  }

  // 4. Already-adopted recovery from a clean host state.
  {
    Fixture f;
    f.fake.forceAdopted(session, 4242, ContentRect{0, 152, 800, 348});
    auto srv = makeServer(f, session);
    std::string r = controlRoundTrip(
        f.ctlSock, "browser-embed 4242 0 152 800 348");
    check(r == "embedded: yes 0,152,800x348",
          "already-adopted record is recovered", r);
    std::vector<std::string> ops = f.fake.ops();
    check(ops.size() == 3 && ops[0] == "adopt" && ops[1] == "move" &&
              ops[2] == "resize",
          "recovery is adopt (refused) + move + resize",
          ops.size() == 3 ? ops[0] + "," + ops[1] + "," + ops[2]
                          : "wrong op count");
    srv->stop();
  }

  // 5. Compositor down: fast failure, no hang; disconnect clears.
  {
    Fixture f;
    auto srv = makeServer(f, session);
    std::string r = controlRoundTrip(
        f.ctlSock, "browser-embed 4242 0 152 800 348");
    check(r == "embedded: yes 0,152,800x348", "embed before drop", r);
    f.fake.dropConnection();
    check(waitStatus(f.ctlSock, "embedded: no"),
          "dropped bridge connection clears embedded state");
    srv->stop();
  }
  {
    // No compositor socket at all.
    std::string dir = tmpDir();
    std::string ctlSock = dir + "/runtime.sock";
    auto srv = std::make_unique<RuntimeControlServer>(
        "browser", ctlSock, session, dir + "/no-such-compositor.sock");
    check(srv->start(), "control server starts without a compositor");
    auto start = std::chrono::steady_clock::now();
    std::string r = controlRoundTrip(ctlSock, "browser-embed 4242 0 152 800 348");
    auto took = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::steady_clock::now() - start)
                    .count();
    check(r == "error: compositor unavailable",
          "embed without a compositor fails fast", r);
    check(took < 2000, "no-compositor embed fails in under 2 s",
          std::to_string(took) + " ms");
    check(controlRoundTrip(ctlSock, "browser-embedded-status") ==
              "embedded: no",
          "status is no without a compositor");
    srv->stop();
  }

  // 6. Bad arguments + unknown verbs are errors, never a hang.
  {
    Fixture f;
    auto srv = makeServer(f, session);
    check(controlRoundTrip(f.ctlSock, "browser-embed 0 0 152 800 348")
              .rfind("error:", 0) == 0,
          "pid 0 is an error");
    check(controlRoundTrip(f.ctlSock, "browser-embed 4242 0 152 0 348")
              .rfind("error:", 0) == 0,
          "zero width is an error");
    check(controlRoundTrip(f.ctlSock, "browser-embed 4242 x y w h")
              .rfind("error:", 0) == 0,
          "non-integer args are an error");
    check(controlRoundTrip(f.ctlSock, "browser-embed 4242 0 152 800")
              .rfind("error:", 0) == 0,
          "short embed line is an error");
    check(controlRoundTrip(f.ctlSock, "bogus-verb").rfind("error:", 0) == 0,
          "unknown verb is an error");
    check(controlRoundTrip(f.ctlSock, "browser-embed 9999 0 152 800 348") ==
              "error: dead chromium pid",
          "dead chromium pid surfaces the compositor error");
    srv->stop();
  }

  // 7. Direct bridge client: ping + malformed line handling.
  {
    Fixture f;
    {
      // The bridge holds the fake's single connection while
      // alive, so scope it: the raw client below can only be
      // accepted once the bridge has disconnected.
      CompositorBridge bridge(f.compSock);
      std::string error;
      check(bridge.ping(error), "bridge ping", error);
    }
    // A raw garbage line gets a malformed reply (the fake's
    // behaviour mirrors runtime_bridge.rs).
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    assert(fd >= 0);
    timeval tv{};
    tv.tv_sec = 5;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", f.compSock.c_str());
    assert(connect(fd, (sockaddr*)&addr, sizeof(addr)) == 0);
    const char* garbage = "not json\n";
    (void)!write(fd, garbage, strlen(garbage));
    char buf[512];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    check(n > 0 && std::string(buf, n).find("malformed request") !=
                       std::string::npos,
          "garbage line gets a malformed reply");
    close(fd);
  }

  // 8. Menus (M4): the JSON writer, the bridge menu ops, and the
  //    menu event delivery.
  {
    // 8a. The writer: fields, optional fields, nesting, escaping.
    MenuItem openItem;
    openItem.id = "open";
    openItem.label = "Open";
    openItem.shortcut = "⌘O";
    openItem.hasShortcut = true;
    MenuItem sepItem;
    sepItem.separator = true;
    MenuItem quitItem;
    quitItem.id = "quit";
    quitItem.label = "Quit";
    quitItem.shortcut = "⌘Q";
    quitItem.hasShortcut = true;
    quitItem.disabled = true;
    MenuItem zoomItem;
    zoomItem.id = "zoom-in";
    zoomItem.label = "Zoom In";
    MenuItem viewItem;
    viewItem.id = "view";
    viewItem.label = "View";
    viewItem.submenu.push_back(zoomItem);
    viewItem.hasSubmenu = true;
    Menu file;
    file.id = "file";
    file.title = "File";
    file.width = 240;
    file.hasWidth = true;
    file.items = {openItem, sepItem, quitItem, viewItem};
    std::string err;
    check(validateMenu(file, err), "file menu validates", err);
    check(menuJson(file) ==
              "{\"id\":\"file\",\"title\":\"File\",\"items\":["
              "{\"id\":\"open\",\"label\":\"Open\",\"shortcut\":\"⌘O\"},"
              "{\"id\":\"\",\"label\":\"\",\"separator\":true},"
              "{\"id\":\"quit\",\"label\":\"Quit\",\"shortcut\":\"⌘Q\","
              "\"disabled\":true},"
              "{\"id\":\"view\",\"label\":\"View\",\"submenu\":["
              "{\"id\":\"zoom-in\",\"label\":\"Zoom In\"}]}"
              "],\"width\":240}",
          "menu JSON is the exact wire document", menuJson(file));
    MenuItem tricky;
    tricky.id = "say";
    tricky.label = "Say \"hi\" \\ bye\nnext";
    check(menuItemJson(tricky) ==
              "{\"id\":\"say\",\"label\":\"Say \\\"hi\\\" \\\\ bye\\nnext\"}",
          "labels escape quotes, backslashes and newlines",
          menuItemJson(tricky));
    Menu bad;
    check(!validateMenu(bad, err), "empty menu id is invalid");
    bad.id = "inline";
    bad.items.push_back(openItem);
    check(!validateMenu(bad, err), "\"inline\" id is reserved");
    bad.id = "file";
    bad.items.clear();
    check(!validateMenu(bad, err), "empty items are invalid");
    bad.items.push_back(openItem);
    MenuItem noId;
    noId.label = "No id";
    bad.items.push_back(noId);
    check(!validateMenu(bad, err), "item without an id is invalid");
    bad.items.pop_back();
    MenuItem parent;
    parent.id = "parent";
    parent.label = "Parent";
    parent.submenu.push_back(noId);
    parent.hasSubmenu = true;
    bad.items.push_back(parent);
    check(!validateMenu(bad, err), "invalid submenu item is invalid");
    check(validateMenu(file, err), "valid menu still validates", err);
    std::vector<MenuItem> noItems;
    check(!validateMenuItems(noItems, err), "empty inline items invalid");
    check(validateMenuItems(file.items, err), "inline items validate", err);

    // 8b. The ops, against the fake compositor.
    Fixture f;
    auto srv = makeServer(f, session);
    std::string error;
    check(srv->menuSet(menuJson(file), error), "menu-set registers",
          error);
    std::vector<std::string> menus = f.fake.menus();
    check(menus.size() == 1 && menus[0] == "file",
          "fake holds the menu");
    std::vector<std::string> lines = f.fake.menuLines();
    check(lines.size() == 1 &&
              lines[0].find("\"op\":\"menu-set\"") != std::string::npos &&
              lines[0].find("\"session\":\"runtime:424242\"") !=
                  std::string::npos &&
              lines[0].find("\"title\":\"File\"") != std::string::npos &&
              lines[0].find("⌘Q") != std::string::npos,
          "menu-set line is one v1 op with the session and the menu");
    check(srv->menuOpenById("file", 10, 32, error), "menu-open by id",
          error);
    check(f.fake.openMenu() == "file", "fake opened the file menu");
    lines = f.fake.menuLines();
    check(lines.back().find("\"menu\":\"file\"") != std::string::npos &&
              lines.back().find("\"x\":10") != std::string::npos &&
              lines.back().find("\"y\":32") != std::string::npos,
          "menu-open line carries the id and the anchor");
    check(!srv->menuOpenById("edit", 0, 0, error) &&
              error == "unknown menu",
          "open of an unregistered id is \"unknown menu\"", error);
    error.clear();
    std::vector<MenuItem> popup{openItem, quitItem};
    check(srv->menuOpenInline(menuItemsJson(popup), 100, 200, error),
          "menu-open inline", error);
    check(f.fake.openMenu() == "inline", "fake opened the inline popup");
    check(srv->menuClose(error), "menu-close", error);
    check(f.fake.openMenu().empty(), "menu-close clears the open menu");
    check(srv->menuClear(error), "menu-clear", error);
    check(f.fake.menus().empty(), "menu-clear drops the registration");
    check(!srv->menuOpenById("file", 0, 0, error) &&
              error == "unknown menu",
          "open after clear is \"unknown menu\"", error);
    error.clear();

    // 8c. Events: picks and dismissals for this session reach the
    // menu handler; a foreign session's pick does not. The
    // broadcast focus-changed DOES reach it (M5: the active-app
    // feed — no session filter, the line carries the focused
    // session, not this session's). The broadcast
    // launcher-requested DOES reach it too (the C10 global
    // Cmd+Space chord — no session filter, the line carries no
    // session at all). The broadcast lock-requested DOES reach it
    // too (gap unit 19 — the C10 lock chords, same shape).
    std::mutex gotMutex;
    std::vector<std::string> got;
    srv->setMenuEventHandler([&](const std::string& line) {
      std::lock_guard<std::mutex> lk(gotMutex);
      got.push_back(line);
    });
    auto waitGot = [&](size_t n, int timeoutMs = 5000) {
      auto deadline = std::chrono::steady_clock::now() +
                      std::chrono::milliseconds(timeoutMs);
      while (std::chrono::steady_clock::now() < deadline) {
        {
          std::lock_guard<std::mutex> lk(gotMutex);
          if (got.size() >= n)
            return true;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
      }
      return false;
    };
    check(srv->menuSet(menuJson(file), error), "re-register for events",
          error);
    check(srv->menuOpenById("file", 10, 32, error), "re-open for events",
          error);
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"menu-picked\",\"session\":\"" + session +
        "\",\"menu\":\"file\",\"item\":\"quit\"}");
    check(waitGot(1), "menu-picked reaches the handler");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 1 &&
                got[0].find("\"menu\":\"file\"") != std::string::npos &&
                got[0].find("\"item\":\"quit\"") != std::string::npos,
            "menu-picked line carries menu + item");
    }
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"menu-picked\",\"session\":\"runtime:999999\","
        "\"menu\":\"file\",\"item\":\"quit\"}");
    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 1, "a foreign session's pick is not forwarded");
    }
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"focus-changed\",\"session\":\"runtime:111111\","
        "\"app_id\":\"files\",\"title\":\"Files\"}");
    check(waitGot(2), "focus-changed reaches the handler (broadcast)");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 2 &&
                got[1].find("\"event\":\"focus-changed\"") !=
                    std::string::npos &&
                got[1].find("\"app_id\":\"files\"") != std::string::npos &&
                got[1].find("\"title\":\"Files\"") != std::string::npos,
            "focus-changed line carries app_id + title");
    }
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"launcher-requested\"}");
    check(waitGot(3), "launcher-requested reaches the handler (broadcast)");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 3 &&
                got[2].find("\"event\":\"launcher-requested\"") !=
                    std::string::npos,
            "launcher-requested line carries the event");
    }
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"lock-requested\"}");
    check(waitGot(4), "lock-requested reaches the handler (broadcast)");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 4 &&
                got[3].find("\"event\":\"lock-requested\"") !=
                    std::string::npos,
            "lock-requested line carries the event");
    }
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"screenshot-requested\"}");
    check(waitGot(5), "screenshot-requested reaches the handler (broadcast)");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 5 &&
                got[4].find("\"event\":\"screenshot-requested\"") !=
                    std::string::npos,
            "screenshot-requested line carries the event");
    }
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"volume-key\",\"key\":\"up\"}");
    check(waitGot(6), "volume-key reaches the handler (broadcast)");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 6 &&
                got[5].find("\"event\":\"volume-key\"") !=
                    std::string::npos &&
                got[5].find("\"key\":\"up\"") != std::string::npos,
            "volume-key line carries event + direction");
    }
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"brightness-key\",\"key\":\"down\"}");
    check(waitGot(7), "brightness-key reaches the handler (broadcast)");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 7 &&
                got[6].find("\"event\":\"brightness-key\"") !=
                    std::string::npos &&
                got[6].find("\"key\":\"down\"") != std::string::npos,
            "brightness-key line carries event + direction");
    }
    // Gap unit 36: the broadcast minimized-changed reaches the
    // handler with a foreign session (the minimized window's),
    // carrying app_id + title + the minimized flag.
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"minimized-changed\","
        "\"session\":\"runtime:111111\",\"app_id\":\"files\","
        "\"title\":\"Files\",\"minimized\":true}");
    check(waitGot(8), "minimized-changed reaches the handler (broadcast)");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 8 &&
                got[7].find("\"event\":\"minimized-changed\"") !=
                    std::string::npos &&
                got[7].find("\"app_id\":\"files\"") != std::string::npos &&
                got[7].find("\"minimized\":true") != std::string::npos,
            "minimized-changed line carries app_id + minimized");
    }
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"menu-dismissed\",\"session\":\"" + session +
        "\",\"menu\":\"file\"}");
    check(waitGot(9), "menu-dismissed reaches the handler");
    srv->stop();
  }

  // 8d. A menu that would exceed the bridge's 4 KB line cap is
  // refused client-side, never sent.
  {
    Fixture f;
    auto srv = makeServer(f, session);
    Menu big;
    big.id = "big";
    big.title = "Big";
    MenuItem huge;
    huge.id = "huge";
    huge.label = std::string(5000, 'x');
    big.items.push_back(huge);
    std::string error;
    size_t before = f.fake.menuLines().size();
    check(!srv->menuSet(menuJson(big), error) &&
              error == "menu exceeds bridge line cap",
          "oversize menu is refused before sending", error);
    check(f.fake.menuLines().size() == before,
          "oversize menu sent no line");
    srv->stop();
  }

  // 8e. No compositor: the menu ops fail fast, like the embed ops.
  {
    std::string dir = tmpDir();
    std::string ctlSock = dir + "/runtime.sock";
    auto srv = std::make_unique<RuntimeControlServer>(
        "browser", ctlSock, session, dir + "/no-such-compositor.sock");
    check(srv->start(), "control server starts without a compositor");
    std::string error;
    check(!srv->menuSet("{\"id\":\"file\",\"title\":\"File\",\"items\":["
                        "{\"id\":\"open\",\"label\":\"Open\"}]}",
                        error) &&
              error == "compositor unavailable",
          "menu-set without a compositor fails fast", error);
    srv->stop();
  }

  // 9. Display ops (HDMI P5): the status reply carries the mode,
  // the side, and both outputs with their modes; the mode op arms
  // extend and the output op sets a secondary's mode. The fake
  // compositor refuses a bad mode, the primary's mode, and an
  // unreported size — the same shape as the real compositor.
  {
    Fixture f;
    auto srv = makeServer(f, session);
    std::string error;
    std::string status;
    check(srv->displayStatus(status, error), "display-status", error);
    check(status.find("\"op\":\"display-status\"") != std::string::npos &&
              status.find("\"mode\":\"mirror\"") != std::string::npos &&
              status.find("\"side\":\"right\"") != std::string::npos &&
              status.find("\"name\":\"SEVYN-1\"") != std::string::npos &&
              status.find("\"primary\":true") != std::string::npos &&
              status.find("\"name\":\"SEVYN-2\"") != std::string::npos &&
              status.find("\"modes\":[") != std::string::npos,
          "display-status carries mode + side + both outputs with modes",
          status);
    check(srv->displayMode("extend", "left", error), "display-mode extend",
          error);
    check(f.fake.displayMode() == "extend", "fake is in extend");
    check(srv->displayStatus(status, error) &&
              status.find("\"mode\":\"extend\"") != std::string::npos &&
              status.find("\"side\":\"left\"") != std::string::npos,
          "display-status follows the mode change", status);
    check(!srv->displayMode("side-by-side", "left", error),
          "a bad display mode is refused", error);
    error.clear();
    check(!srv->displayMode("extend", "up", error),
          "a bad display side is refused", error);
    error.clear();
    check(srv->displayOutput("SEVYN-2", 1280, 720, error),
          "display-output sets the secondary's mode", error);
    check(srv->displayStatus(status, error) &&
              status.find("\"name\":\"SEVYN-2\"") != std::string::npos &&
              status.find("\"mode_w\":1280") != std::string::npos &&
              status.find("\"mode_h\":720") != std::string::npos,
          "display-status follows the output change", status);
    check(!srv->displayOutput("SEVYN-1", 1920, 1080, error),
          "the primary's mode is refused", error);
    error.clear();
    check(!srv->displayOutput("SEVYN-2", 800, 600, error),
          "an unreported mode is refused", error);
    error.clear();
    check(!srv->displayOutput("SEVYN-9", 1920, 1080, error),
          "an unknown output is refused", error);
    error.clear();
    std::vector<std::string> dlines = f.fake.displayLines();
    check(dlines.size() >= 3 &&
              dlines[0].find("\"op\":\"display-status\"") !=
                  std::string::npos &&
              dlines[1].find("\"op\":\"display-mode\"") !=
                  std::string::npos &&
              dlines[1].find("\"mode\":\"extend\"") != std::string::npos &&
              dlines[1].find("\"side\":\"left\"") != std::string::npos,
          "display lines are v1 ops with the mode + side");
    srv->stop();
  }

  // 9a. Workspace ops (gap unit 34): list starts at 1/1, switch
  // creates up to the index (dynamic Spaces) and the reply
  // carries the resulting list + current; a negative index is
  // refused.
  // 9c. Lock ops (P4): idle-state returns the LONGEST idle time
  // across outputs (420, not 30 — one active output must not mask
  // an idle one); lock-status returns the live locked state and
  // follows the fake when it flips. Both ride the same bridge the
  // display ops use — no new socket, no new protocol.
  {
    Fixture f;
    auto srv = makeServer(f, session);
    std::string error;
    std::string list;
    check(srv->workspaceList(list, error), "workspace-list", error);
    check(list.find("\"op\":\"workspace-list\"") != std::string::npos &&
              list.find("\"current\":0") != std::string::npos &&
              list.find("\"index\":0") != std::string::npos,
          "workspace-list starts at current 0 of 1", list);
    check(srv->workspaceSwitch(2, list, error), "workspace-switch to 2",
          error);
    check(f.fake.workspaceCurrent() == 2 && f.fake.workspaceTotal() == 3,
          "switch created workspaces up to the index");
    check(list.find("\"op\":\"workspace-switch\"") != std::string::npos &&
              list.find("\"index\":2") != std::string::npos &&
              list.find("\"current\":2") != std::string::npos,
          "workspace-switch reply carries the resulting list", list);
    check(srv->workspaceList(list, error) &&
              list.find("\"current\":2") != std::string::npos,
          "workspace-list follows the switch", list);
    check(!srv->workspaceSwitch(-1, list, error) &&
              error == "malformed request",
          "a negative workspace index is refused", error);
    long long secs = -1;
    // (One call per check: the detail string must be built AFTER
    // the call — argument evaluation order is unspecified, so a
    // detail built in the same call would read the pre-call secs.)
    bool okIdle = srv->idleSecs(secs, error);
    check(okIdle && secs == 420,
          "idle-state returns the max idle_secs across outputs",
          error + " secs=" + std::to_string(secs));
    f.fake.setIdleSecs(500, 10);
    okIdle = srv->idleSecs(secs, error);
    check(okIdle && secs == 500,
          "idle-state follows the fake (max moves)",
          error + " secs=" + std::to_string(secs));
    f.fake.setIdleSecs(0, 0);
    okIdle = srv->idleSecs(secs, error);
    check(okIdle && secs == 0,
          "idle-state reads 0 when nothing is idle",
          error + " secs=" + std::to_string(secs));
    bool locked = true;
    bool okLock = srv->lockStatus(locked, error);
    check(okLock && !locked, "lock-status reads unlocked", error);
    f.fake.setLocked(true);
    okLock = srv->lockStatus(locked, error);
    check(okLock && locked, "lock-status follows the fake (locked)", error);
    f.fake.setLocked(false);
    okLock = srv->lockStatus(locked, error);
    check(okLock && !locked,
          "lock-status follows the fake (unlocked again)", error);
    srv->stop();
  }

  // 9b. No compositor: the display ops fail fast.
  {
    std::string dir = tmpDir();
    std::string ctlSock = dir + "/runtime.sock";
    auto srv = std::make_unique<RuntimeControlServer>(
        "browser", ctlSock, session, dir + "/no-such-compositor.sock");
    check(srv->start(), "control server starts without a compositor");
    std::string error;
    std::string status;
    check(!srv->displayStatus(status, error) &&
              error == "compositor unavailable",
          "display-status without a compositor fails fast", error);
    error.clear();
    check(!srv->displayMode("extend", "left", error) &&
              error == "compositor unavailable",
          "display-mode without a compositor fails fast", error);
    error.clear();
    long long secs = -1;
    check(!srv->idleSecs(secs, error) &&
              error == "compositor unavailable",
          "idle-state without a compositor fails fast", error);
    error.clear();
    bool locked = true;
    check(!srv->lockStatus(locked, error) &&
              error == "compositor unavailable",
          "lock-status without a compositor fails fast", error);
    srv->stop();
  }

  // 10. Window ops (P6, mini player): always-on-top + resize go
  // out as v1 ops on this session, and a bad size is refused.
  {
    Fixture f;
    auto srv = makeServer(f, session);
    std::string error;
    check(srv->windowAlwaysOnTop(true, error), "window-always-on-top on",
          error);
    check(f.fake.alwaysOnTop(), "fake flag is on");
    check(srv->windowAlwaysOnTop(false, error), "window-always-on-top off",
          error);
    check(!f.fake.alwaysOnTop(), "fake flag is off");
    check(srv->windowResize(420, 172, error), "window-resize to mini size",
          error);
    check(f.fake.windowWidth() == 420 && f.fake.windowHeight() == 172,
          "fake window is the mini size");
    check(!srv->windowResize(0, 172, error) && error == "malformed request",
          "a zero width is refused", error);
    error.clear();
    check(!srv->windowResize(420, 0, error) && error == "malformed request",
          "a zero height is refused", error);
    error.clear();
    // The fake records every window line, refused ones included:
    // on, off, the good resize, then the two refused resizes.
    std::vector<std::string> wlines = f.fake.windowLines();
    check(wlines.size() == 5 &&
              wlines[0].find("\"op\":\"window-always-on-top\"") !=
                  std::string::npos &&
              wlines[0].find("\"session\":\"runtime:424242\"") !=
                  std::string::npos &&
              wlines[0].find("\"always_on_top\":true") != std::string::npos &&
              wlines[2].find("\"op\":\"window-resize\"") != std::string::npos &&
              wlines[2].find("\"w\":420") != std::string::npos &&
              wlines[2].find("\"h\":172") != std::string::npos,
          "window lines are v1 ops with the session + flag + size");
    srv->stop();
  }

  // 10b. No compositor: the window ops fail fast.
  {
    std::string dir = tmpDir();
    std::string ctlSock = dir + "/runtime.sock";
    auto srv = std::make_unique<RuntimeControlServer>(
        "browser", ctlSock, session, dir + "/no-such-compositor.sock");
    check(srv->start(), "control server starts without a compositor");
    std::string error;
    check(!srv->windowAlwaysOnTop(true, error) &&
              error == "compositor unavailable",
          "window-always-on-top without a compositor fails fast", error);
    error.clear();
    check(!srv->windowResize(420, 172, error) &&
              error == "compositor unavailable",
          "window-resize without a compositor fails fast", error);
    error.clear();
    std::string reply;
    check(!srv->windowStatus(reply, error) &&
              error == "compositor unavailable",
          "window-status without a compositor fails fast", error);
    error.clear();
    check(!srv->windowMove(10, 10, reply, error) &&
              error == "compositor unavailable",
          "window-move without a compositor fails fast", error);
    srv->stop();
  }

  // 10c. Window off-screen self-heal: window-status/window-move
  // round-trip on this session, and the pure parse/decision
  // (window-self-heal.h) centers an off-screen frame on the
  // primary — honoring a non-origin primary — while on-screen
  // and maximized/fullscreen/tiled/minimized windows stay put.
  {
    Fixture f;
    auto srv = makeServer(f, session);
    std::string error;
    std::string reply;
    // The audit's marched-to-the-corner window, with the primary
    // on the right of an extend pair (origin 1920,0).
    f.fake.setWindowLocation(3800, 1000);
    f.fake.setPrimaryOrigin(1920, 0);
    check(srv->windowStatus(reply, error), "window-status", error);
    WindowGeometry win;
    check(parseWindowStatus(reply, win) && win.x == 3800 &&
              win.y == 1000 && win.w == 800 && win.h == 500 &&
              !win.maximized && !win.fullscreen && !win.tiled &&
              !win.minimized,
          "window-status reply parses (surface loc + size + flags)",
          reply);
    std::string displayJson;
    check(srv->displayStatus(displayJson, error), "display-status",
          error);
    OutputRect primary;
    check(parsePrimaryOutput(displayJson, primary) &&
              primary.x == 1920 && primary.y == 0 && primary.w == 1920 &&
              primary.h == 1080 && primary.primary,
          "display-status primary carries its global origin",
          displayJson);
    // Frame 802x542 centered in the 1920x1048 work area at
    // (1920,32): frame (2479,285), surface (2480,326).
    SelfHealDecision d = decideWindowSelfHeal(win, primary);
    check(d.move && d.x == 2480 && d.y == 326,
          "off-screen window centers on the non-origin primary",
          std::to_string(d.x) + "," + std::to_string(d.y));
    check(srv->windowMove(d.x, d.y, reply, error), "window-move", error);
    check(f.fake.windowX() == 2480 && f.fake.windowY() == 326,
          "fake window moved to the centered surface location");
    check(parseWindowStatus(reply, win) && win.x == 2480 &&
              win.y == 326,
          "window-move reply carries the resulting state", reply);
    std::vector<std::string> wlines = f.fake.windowLines();
    check(wlines.size() == 2 &&
              wlines[0].find("\"op\":\"window-status\"") !=
                  std::string::npos &&
              wlines[0].find("\"session\":\"runtime:424242\"") !=
                  std::string::npos &&
              wlines[1].find("\"op\":\"window-move\"") !=
                  std::string::npos &&
              wlines[1].find("\"x\":2480") != std::string::npos &&
              wlines[1].find("\"y\":326") != std::string::npos,
          "window-status/move lines are v1 ops with the session");
    // A maximized window refuses the move (Genesis's refusal
    // surfaces as the error, never a silent ok).
    f.fake.setWindowFlags(false, true, false, false);
    check(!srv->windowMove(10, 10, reply, error) &&
              error == "window maximized",
          "window-move of a maximized window is refused", error);
    f.fake.setWindowFlags(false, false, false, false);
    srv->stop();

    // Pure decision cases (no compositor): primary at origin.
    OutputRect p0{0, 0, 1920, 1080, true, true};
    WindowGeometry g;
    g.w = 800;
    g.h = 500;
    g.x = 100;
    g.y = 100;
    d = decideWindowSelfHeal(g, p0);
    check(!d.move && std::string(d.skipReason) == "on-screen",
          "on-screen window is left alone");
    // Exactly half the frame visible still counts as
    // substantially on-screen; a pixel less heals.
    g.x = -400;  // frame -401..401: 401 of 802 px visible
    g.y = 100;
    d = decideWindowSelfHeal(g, p0);
    check(!d.move, "half-visible frame is substantially on-screen");
    g.x = -401;
    d = decideWindowSelfHeal(g, p0);
    check(d.move && d.x == 560 && d.y == 326,
          "under-half-visible frame centers on the primary",
          std::to_string(d.x) + "," + std::to_string(d.y));
    // State skips win over geometry, forced or not.
    g.x = 3800;
    g.y = 1000;
    g.maximized = true;
    check(!decideWindowSelfHeal(g, p0).move &&
              !decideWindowSelfHeal(g, p0, true).move,
          "maximized window never heals");
    g.maximized = false;
    g.fullscreen = true;
    check(!decideWindowSelfHeal(g, p0).move,
          "fullscreen window never heals");
    g.fullscreen = false;
    g.tiled = true;
    check(!decideWindowSelfHeal(g, p0).move, "tiled window never heals");
    g.tiled = false;
    g.minimized = true;
    check(!decideWindowSelfHeal(g, p0).move,
          "minimized window never heals");
    g.minimized = false;
    g.w = 0;
    check(!decideWindowSelfHeal(g, p0).move,
          "size-less window never heals");
    // Forced (Sevyn.centerWindow) centers an on-screen window.
    g.w = 800;
    g.x = 100;
    g.y = 100;
    d = decideWindowSelfHeal(g, p0, true);
    check(d.move && d.x == 560 && d.y == 326,
          "forced center moves an on-screen window");
    // A disabled primary is not a heal target: the first
    // enabled output wins. Garbage parses as unknown.
    OutputRect parsed;
    check(parsePrimaryOutput(
              "{\"v\":1,\"ok\":true,\"op\":\"display-status\","
              "\"outputs\":[{\"name\":\"SEVYN-1\",\"x\":0,\"y\":0,"
              "\"w\":1920,\"h\":1080,\"primary\":true,"
              "\"enabled\":false,\"modes\":[]},{\"name\":\"SEVYN-2\","
              "\"x\":1920,\"y\":0,\"w\":1280,\"h\":720,"
              "\"primary\":false,\"enabled\":true,\"modes\":[]}]}",
              parsed) &&
              parsed.x == 1920 && parsed.w == 1280 && !parsed.primary,
          "disabled primary falls back to the first enabled output");
    check(!parsePrimaryOutput("{\"ok\":true}", parsed),
          "display reply without outputs does not parse");
    check(!parseWindowStatus("{\"ok\":true}", win),
          "window reply without a window object does not parse");
  }

  // 10d. Text input (gap unit 18): the flag goes out as a v1 op
  // on this session, and the fake records it; without a compositor
  // it fails fast.
  {
    Fixture f;
    auto srv = makeServer(f, session);
    std::string error;
    check(srv->textInputActive(true, error), "text-input-active on",
          error);
    check(f.fake.textInputActive(), "fake flag is on");
    check(srv->textInputActive(false, error), "text-input-active off",
          error);
    check(!f.fake.textInputActive(), "fake flag is off");
    std::vector<std::string> tlines = f.fake.textInputLines();
    check(tlines.size() == 2 &&
              tlines[0].find("\"op\":\"text-input-active\"") !=
                  std::string::npos &&
              tlines[0].find("\"session\":\"runtime:424242\"") !=
                  std::string::npos &&
              tlines[0].find("\"active\":true") != std::string::npos &&
              tlines[1].find("\"active\":false") != std::string::npos,
          "text-input lines are v1 ops with the session + flag");
    srv->stop();
  }
  {
    std::string dir = tmpDir();
    std::string ctlSock = dir + "/runtime.sock";
    auto srv = std::make_unique<RuntimeControlServer>(
        "browser", ctlSock, session, dir + "/no-such-compositor.sock");
    check(srv->start(), "control server starts without a compositor");
    std::string error;
    check(!srv->textInputActive(true, error) &&
              error == "compositor unavailable",
          "text-input-active without a compositor fails fast", error);
    srv->stop();
  }

  // 11. Genesis shell follow-ups (pin 79f20e41): appearance,
  // placement, blur, primary, lock-subscribe, tiling, drag,
  // global shortcuts — ops, client-side validation, and the
  // event forwarding (broadcast vs session-filtered).
  {
    Fixture f;
    auto srv = makeServer(f, session);
    std::string error;
    std::string reply;
    check(srv->menuAppearance("light", "#5B5BD6", error),
          "menu-appearance light + accent", error);
    check(srv->menuAppearance("dark", "", error),
          "menu-appearance mode alone", error);
    check(!srv->menuAppearance("", "", error) &&
              error == "malformed request",
          "menu-appearance with neither field is refused", error);
    error.clear();
    check(!srv->menuAppearance("sepia", "", error),
          "menu-appearance bad mode is refused", error);
    error.clear();
    check(!srv->menuAppearance("", "violet", error),
          "menu-appearance non-hex accent is refused", error);
    error.clear();
    check(srv->placementPolicy("center", error), "placement-policy center",
          error);
    check(!srv->placementPolicy("random", error),
          "placement-policy bad policy is refused", error);
    error.clear();
    check(srv->backdropBlur("dock", "", 100, 700, 400, 60, 20, error),
          "backdrop-blur dock region", error);
    check(srv->backdropBlur("topbar", "SEVYN-1", 0, 0, 1920, 32, 16, error),
          "backdrop-blur topbar region", error);
    check(f.fake.blurRegions() == 2, "fake holds both blur regions");
    check(!srv->backdropBlur("dock", "SEVYN-9", 0, 0, 10, 10, 16, error) &&
              error == "unknown output",
          "backdrop-blur unknown output is refused", error);
    error.clear();
    check(!srv->backdropBlur("dock", "", 0, 0, 0, 10, 16, error),
          "backdrop-blur zero width is refused", error);
    error.clear();
    check(srv->backdropBlurClear("dock", error), "backdrop-blur clear",
          error);
    check(f.fake.blurRegions() == 1, "clear removed one region");
    check(srv->displayPrimary("SEVYN-2", error), "display-primary SEVYN-2",
          error);
    check(f.fake.primary() == "SEVYN-2", "fake primary switched");
    check(!srv->displayPrimary("SEVYN-9", error) &&
              error == "unknown output",
          "display-primary unknown output is refused", error);
    error.clear();
    // Lock subscription: reply + snapshot event, then live
    // transitions. The handler collects every forwarded line.
    std::mutex gotMutex;
    std::vector<std::string> got;
    srv->setMenuEventHandler([&](const std::string& line) {
      std::lock_guard<std::mutex> lk(gotMutex);
      got.push_back(line);
    });
    auto waitGot = [&](size_t n) {
      auto deadline =
          std::chrono::steady_clock::now() + std::chrono::seconds(5);
      while (std::chrono::steady_clock::now() < deadline) {
        {
          std::lock_guard<std::mutex> lk(gotMutex);
          if (got.size() >= n) return true;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
      }
      return false;
    };
    bool locked = true;
    bool okSub = srv->lockSubscribe(locked, error);
    check(okSub && !locked, "lock-subscribe replies unlocked", error);
    check(waitGot(1), "lock snapshot event reaches the handler");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 1 &&
                got[0].find("\"event\":\"unlocked\"") != std::string::npos &&
                got[0].find("\"reason\":\"snapshot\"") != std::string::npos,
            "snapshot is unlocked/snapshot, not a lock", got[0]);
    }
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"locked\",\"locked\":true,\"reason\":"
        "\"locked\"}");
    check(waitGot(2), "locked transition reaches the handler");
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"unlocked\",\"locked\":false,\"reason\":"
        "\"unlocked\"}");
    check(waitGot(3), "unlocked transition reaches the handler");
    // Context-menu request (broadcast) + drag outcome events.
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"context-menu-requested\",\"session\":\"\","
        "\"app_id\":\"\",\"x\":120,\"y\":240}");
    check(waitGot(4), "context-menu-requested reaches the handler");
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got[3].find("\"x\":120") != std::string::npos &&
                got[3].find("\"y\":240") != std::string::npos,
            "context-menu-requested carries the anchor", got[3]);
    }
    // Tiling mode + state.
    check(srv->tilingMode(1, -1, reply, error) &&
              reply.find("\"tiling\":true") != std::string::npos,
          "tiling-mode on", error + reply);
    check(f.fake.tiling(), "fake tiling is on");
    check(srv->tilingState(-1, reply, error) &&
              reply.find("\"tiling\":true") != std::string::npos,
          "tiling-state reads on", error + reply);
    check(srv->tilingMode(0, 2, reply, error) &&
              reply.find("\"tiling\":false") != std::string::npos &&
              reply.find("\"current\":2") != std::string::npos,
          "tiling-mode off on workspace 2", error + reply);
    // Server drag.
    check(srv->dragStart({{"text/uri-list", "file:///data/a.txt\r\n"}},
                         {"copy", "move"}, reply, error) &&
              reply.find("\"active\":true") != std::string::npos,
          "drag-start uri-list", error + reply);
    check(srv->dragState(reply, error) &&
              reply.find("\"server\":true") != std::string::npos,
          "drag-state reads server drag", error + reply);
    check(!srv->dragStart({}, {"copy"}, reply, error),
          "drag-start with no items is refused", error);
    error.clear();
    check(!srv->dragStart({{"text/plain", "x"}}, {"teleport"}, reply,
                          error),
          "drag-start bad action is refused", error);
    error.clear();
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"drag-dropped\",\"mime\":\"text/uri-list\","
        "\"action\":\"copy\"}");
    check(waitGot(5), "drag-dropped reaches the handler");
    // Global shortcuts: bind (one reserved), list, unbind,
    // activation forwarding (own session only).
    check(srv->globalShortcutsBind(
              {{"talk", "Push to talk", "F9"},
               {"lock-steal", "Nope", "LOGO+l"}},
              reply, error),
          "global-shortcuts-bind", error + reply);
    check(reply.find("\"id\":\"talk\"") != std::string::npos &&
              reply.find("\"bound\":true") != std::string::npos &&
              reply.find("\"id\":\"lock-steal\"") != std::string::npos &&
              reply.find("\"bound\":false") != std::string::npos &&
              reply.find("reserved by system shortcut") !=
                  std::string::npos,
          "bind replies per-shortcut (reserved refused)", reply);
    check(srv->globalShortcutsList("", reply, error) &&
              reply.find("\"id\":\"talk\"") != std::string::npos,
          "global-shortcuts-list all", error + reply);
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"global-shortcut-activated\",\"session\":\"" +
        session + "\",\"id\":\"talk\",\"trigger\":\"F9\","
                  "\"timestamp_ms\":1}");
    check(waitGot(6), "own shortcut activation reaches the handler");
    f.fake.sendEvent(
        "{\"v\":1,\"event\":\"global-shortcut-activated\","
        "\"session\":\"runtime:999999\",\"id\":\"talk\","
        "\"trigger\":\"F9\",\"timestamp_ms\":2}");
    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    {
      std::lock_guard<std::mutex> lk(gotMutex);
      check(got.size() == 6,
            "a foreign session's activation is not forwarded");
    }
    check(srv->globalShortcutsUnbind(session, "talk", reply, error) &&
              reply.find("\"id\":\"talk\"") == std::string::npos,
          "global-shortcuts-unbind one", error + reply);
    // Wire shapes: every shell line is a v1 op.
    std::vector<std::string> slines = f.fake.shellLines();
    check(!slines.empty() &&
              slines[0].find("\"op\":\"menu-appearance\"") !=
                  std::string::npos &&
              slines[0].find("\"mode\":\"light\"") != std::string::npos &&
              slines[0].find("\"accent\":\"#5B5BD6\"") != std::string::npos,
          "menu-appearance line carries mode + accent",
          slines.empty() ? "" : slines[0]);
    srv->stop();
  }

  // 11b. No compositor: the shell follow-up ops fail fast.
  {
    std::string dir = tmpDir();
    std::string ctlSock = dir + "/runtime.sock";
    auto srv = std::make_unique<RuntimeControlServer>(
        "browser", ctlSock, session, dir + "/no-such-compositor.sock");
    check(srv->start(), "control server starts without a compositor");
    std::string error;
    std::string reply;
    bool locked = false;
    check(!srv->menuAppearance("dark", "#5B5BD6", error) &&
              error == "compositor unavailable",
          "menu-appearance without a compositor fails fast", error);
    error.clear();
    check(!srv->placementPolicy("center", error) &&
              error == "compositor unavailable",
          "placement-policy without a compositor fails fast", error);
    error.clear();
    check(!srv->lockSubscribe(locked, error) &&
              error == "compositor unavailable",
          "lock-subscribe without a compositor fails fast", error);
    error.clear();
    check(!srv->tilingState(-1, reply, error) &&
              error == "compositor unavailable",
          "tiling-state without a compositor fails fast", error);
    error.clear();
    check(!srv->dragStart({{"text/plain", "x"}}, {"copy"}, reply, error) &&
              error == "compositor unavailable",
          "drag-start without a compositor fails fast", error);
    error.clear();
    check(!srv->globalShortcutsBind({{"talk", "", "F9"}}, reply, error) &&
              error == "compositor unavailable",
          "global-shortcuts-bind without a compositor fails fast", error);
    srv->stop();
  }

  if (failures == 0) {
    printf("STAGE5-BRIDGE-TEST all checks passed\n");
    return 0;
  }
  printf("STAGE5-BRIDGE-TEST %d failure(s)\n", failures);
  return 1;
}
