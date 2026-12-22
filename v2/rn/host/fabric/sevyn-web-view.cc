// Sevyn Browser — Fabric SevynWebView host component (see
// sevyn-web-view.h).
//
// Frame path (v2/browser-webd/README.md): connect to sevyn-webd's
// unix SEQPACKET socket, send {"verb":"frame-subscribe",
// "args":[tabId]}, then receive per-frame packets
// {"type":"frame","tabId":…,"seq":n,"kind":"dmabuf"|"shm",…} with
// the plane/memfd fds attached via SCM_RIGHTS. Every frame is
// released ({"type":"release","tabId":…,"seq":n}) after its pixels
// are copied into the session's /sevyn-web-<id> SHM segment —
// never releasing stalls the tab once WPE's buffer pool drains,
// so the release is unconditional: copied, dropped (tiled DMA-BUF,
// unknown format, wrong tab), it always goes back. Input, resize
// and focus packets ride the same connection back to the daemon.
//
// What headless WPE actually emits (tab_wpe.c on_buffer_rendered):
// a DMA-BUF when the headless display has a GPU render node, an
// SHM memfd (argb8888) when it software-renders. This host copies
// pixels on the CPU either way — the SHM memfd directly, a
// DMA-BUF via mmap when its modifier is linear (or unspecified)
// and the fd is CPU-mappable. A tiled-modifier DMA-BUF is logged
// and released without copying: CPU-reading tiled memory would
// paint garbage, and the zero-copy EGLImage import on Genesis's
// display (the README's host obligation 1) is the follow-up that
// replaces this copy path wholesale. Until then a tiled frame
// leaves the last good frame (or the placeholder) on screen and
// the log says exactly why.
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "sevyn-web-view.h"

#include <fcntl.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#if defined(__linux__)
#include <linux/dma-buf.h>
#endif

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <thread>
#include <utility>
#include <vector>

#include <react/renderer/core/PropsMacros.h>
#include <react/renderer/core/propsConversions.h>

#include "../../../browser-webd/web-frame.h"
#include "common.h"

namespace sevyn::fabric {

namespace {

// --- Minimal JSON field extraction --------------------------------
// The daemon's packets are machine-generated flat objects (frame
// headers, tab-state, events); the host needs a handful of scalar
// fields, not a JSON library. These helpers find "key": value at
// any nesting level (first occurrence — frame headers carry each
// key once; the planes array is parsed separately below) and
// parse the scalar. They are deliberately not a general parser:
// a malformed packet yields "not found" and the frame is dropped
// + released, never a crash.

size_t jsonKeyPos(const std::string& text, const char* key, size_t from = 0) {
  std::string needle = "\"";
  needle += key;
  needle += "\"";
  size_t pos = from;
  while ((pos = text.find(needle, pos)) != std::string::npos) {
    size_t p = pos + needle.size();
    while (p < text.size() && (text[p] == ' ' || text[p] == '\t'))
      ++p;
    if (p < text.size() && text[p] == ':') {
      ++p;
      while (p < text.size() && (text[p] == ' ' || text[p] == '\t'))
        ++p;
      return p;
    }
    pos += needle.size();
  }
  return std::string::npos;
}

bool jsonStringField(
    const std::string& text, const char* key, std::string* out,
    size_t from = 0) {
  size_t p = jsonKeyPos(text, key, from);
  if (p == std::string::npos || p >= text.size() || text[p] != '"')
    return false;
  std::string value;
  for (size_t i = p + 1; i < text.size(); ++i) {
    char c = text[i];
    if (c == '"') {
      *out = value;
      return true;
    }
    if (c == '\\' && i + 1 < text.size()) {
      char e = text[++i];
      switch (e) {
        case 'n': value += '\n'; break;
        case 't': value += '\t'; break;
        case 'r': value += '\r'; break;
        case 'u': {
          // \uXXXX: tab ids and format names are ASCII; decode
          // the BMP basics and pass anything else through as '?'
          // rather than failing the field outright.
          unsigned cp = 0;
          bool ok = i + 4 < text.size();
          for (int k = 0; ok && k < 4; ++k) {
            char h = text[i + 1 + k];
            cp <<= 4;
            if (h >= '0' && h <= '9') cp += (unsigned)(h - '0');
            else if (h >= 'a' && h <= 'f') cp += (unsigned)(h - 'a' + 10);
            else if (h >= 'A' && h <= 'F') cp += (unsigned)(h - 'A' + 10);
            else ok = false;
          }
          if (ok) {
            i += 4;
            value += cp < 0x80 ? (char)cp : '?';
          } else {
            value += 'u';
          }
          break;
        }
        default: value += e; break;
      }
      continue;
    }
    value += c;
  }
  return false;
}

bool jsonNumberField(
    const std::string& text, const char* key, double* out,
    size_t from = 0) {
  size_t p = jsonKeyPos(text, key, from);
  if (p == std::string::npos || p >= text.size())
    return false;
  char* end = nullptr;
  double value = std::strtod(text.c_str() + p, &end);
  if (end == text.c_str() + p)
    return false;
  *out = value;
  return true;
}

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
          std::snprintf(buf, sizeof(buf), "\\u%04x", (unsigned char)c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}

std::string modifiersJson(bool shift, bool ctrl, bool alt, bool meta) {
  std::string out = "[";
  bool first = true;
  auto add = [&](const char* name, bool on) {
    if (!on)
      return;
    if (!first)
      out += ",";
    first = false;
    out += "\"";
    out += name;
    out += "\"";
  };
  add("control", ctrl);
  add("shift", shift);
  add("alt", alt);
  add("meta", meta);
  out += "]";
  return out;
}

// Daemon socket candidates, in order: $SEVYN_WEBD_SOCKET (the
// daemon's own override — when set it is the only candidate, so a
// test daemon is never shadowed by a production one), then the
// session init socket /run/sevyn-webd/webd.sock (legacy
// /run/sevyn-webd.sock second), then the daemon's
// $XDG_RUNTIME_DIR fallback.
std::vector<std::string> socketCandidates() {
  const char* env = std::getenv("SEVYN_WEBD_SOCKET");
  if (env != nullptr && env[0] != '\0')
    return {env};
  std::vector<std::string> paths = {"/run/sevyn-webd/webd.sock",
                                    "/run/sevyn-webd.sock"};
  const char* runtime = std::getenv("XDG_RUNTIME_DIR");
  if (runtime != nullptr && runtime[0] != '\0')
    paths.push_back(std::string(runtime) + "/sevyn-webd.sock");
  return paths;
}

// Source pixel layouts the copy understands. The SHM segment is
// straight-alpha RGBA (cam_frame_header layout); WPE's argb8888
// is premultiplied BGRA in memory (little-endian ARGB8888), so
// the copy swaps R/B and un-premultiplies, like the map backend.
enum class SrcFormat { BgraPremul, RgbaPremul, Bgrx, Rgbx };

// DRM fourccs (drm_fourcc.h values, spelled out so this file
// needs no libdrm headers): the first letter is the most
// significant byte of the 32-bit pixel, so ARGB8888 is B,G,R,A in
// little-endian memory.
bool fourccFormat(uint32_t fourcc, SrcFormat* out) {
  auto code = [](char a, char b, char c, char d) {
    return (uint32_t)(unsigned char)a | ((uint32_t)(unsigned char)b << 8) |
        ((uint32_t)(unsigned char)c << 16) |
        ((uint32_t)(unsigned char)d << 24);
  };
  if (fourcc == code('A', 'R', '2', '4')) *out = SrcFormat::BgraPremul;
  else if (fourcc == code('A', 'B', '2', '4')) *out = SrcFormat::RgbaPremul;
  else if (fourcc == code('X', 'R', '2', '4')) *out = SrcFormat::Bgrx;
  else if (fourcc == code('X', 'B', '2', '4')) *out = SrcFormat::Rgbx;
  else if (fourcc == code('R', 'X', '2', '4')) *out = SrcFormat::Bgrx;
  else if (fourcc == code('B', 'X', '2', '4')) *out = SrcFormat::Rgbx;
  else if (fourcc == code('R', 'A', '2', '4')) *out = SrcFormat::BgraPremul;
  else if (fourcc == code('B', 'A', '2', '4')) *out = SrcFormat::RgbaPremul;
  else return false;
  return true;
}

} // namespace

const char SevynWebViewComponentName[] = "SevynWebView";

SevynWebProps::SevynWebProps(
    const facebook::react::PropsParserContext& context,
    const SevynWebProps& sourceProps,
    const facebook::react::RawProps& rawProps)
    : facebook::react::ViewProps(context, sourceProps, rawProps),
      tabId(facebook::react::convertRawProp(
          context, rawProps, "tabId", sourceProps.tabId, std::string{})),
      zoom(facebook::react::convertRawProp(
          context, rawProps, "zoom", sourceProps.zoom, 1.0)) {}

void SevynWebProps::setProp(
    const facebook::react::PropsParserContext& context,
    facebook::react::RawPropsPropNameHash hash,
    const char* propName,
    const facebook::react::RawValue& value) {
  // The RAW_SET_PROP_SWITCH_CASE macros are written for use inside
  // facebook::react (see sevyn-map-view.cc).
  using facebook::react::RawPropsPropNameHash;
  static auto defaults = SevynWebProps{};
  facebook::react::ViewProps::setProp(context, hash, propName, value);
  switch (hash) {
    RAW_SET_PROP_SWITCH_CASE_BASIC(tabId);
    RAW_SET_PROP_SWITCH_CASE_BASIC(zoom);
  }
}

// --- Session implementation ---------------------------------------

struct SevynWebSession::Impl {
  facebook::react::Tag tag = 0;
  int frameId = 0;
  std::string shmName;

  // SHM segment (created in start(), unlinked in shutdown()).
  // seq/frameNo are connection-thread only.
  void* shmBase = nullptr;
  uint32_t seq = 0;
  uint64_t frameNo = 0;

  // Desired state, written on the JS thread (sync/input/focus),
  // read by the connection thread (subscribe/resize/focus after
  // each connect, tab-change detection).
  std::mutex stateMutex;
  std::string tabId;
  int width = 0;
  int height = 0;
  double zoom = 1.0;
  // A freshly mounted web view is the focused surface: the first
  // subscribe must say focused:true, not wait for a pointer-down
  // (an unfocused WPE view may never produce its first frame).
  bool focused = true;

  // The live connection. sock is guarded by sendMutex: senders
  // (JS thread input, connection thread release/subscribe) hold
  // it across sendmsg so packets never interleave; the connection
  // thread clears + closes it under the same mutex, so a sender
  // can never write to a recycled fd. Waking the thread (stop /
  // tab change) is shutdown() under the mutex, never close().
  std::mutex sendMutex;
  int sock = -1;

  std::atomic<bool> stop{false};
  std::thread worker;
  std::atomic<uint64_t> framesCopied{0};
  std::atomic<uint64_t> framesDropped{0};
  // Superseded by a newer frame before copying (latest-wins).
  std::atomic<uint64_t> framesSkipped_{0};

  // Connection-thread-only logging state.
  bool loggedFirstFrame = false;
  int lastFrameW = 0;
  int lastFrameH = 0;
  std::string lastDropReason;
  long long lastConnectLogMs = 0;

  ~Impl() { shutdown(); }

  bool start(std::string* error) {
    // SHM segment first: a reader that opens it before the first
    // frame sees a valid header with seq 0 (no frame yet), never
    // garbage — the map backend's discipline.
    shm_unlink(shmName.c_str()); // stale segment from a dead host
    int fd = shm_open(shmName.c_str(), O_CREAT | O_EXCL | O_RDWR, 0644);
    if (fd < 0) {
      *error = "shm_open " + shmName + ": " + std::strerror(errno);
      return false;
    }
    if (ftruncate(fd, WEB_SHM_SIZE) != 0) {
      *error = "ftruncate " + shmName + ": " + std::strerror(errno);
      close(fd);
      shm_unlink(shmName.c_str());
      return false;
    }
    shmBase = mmap(nullptr, WEB_SHM_SIZE, PROT_READ | PROT_WRITE,
                   MAP_SHARED, fd, 0);
    close(fd);
    if (shmBase == MAP_FAILED) {
      shmBase = nullptr;
      *error = "mmap " + shmName + ": " + std::strerror(errno);
      shm_unlink(shmName.c_str());
      return false;
    }
    std::memset(shmBase, 0, WEB_SHM_SIZE);
    auto* header = static_cast<cam_frame_header*>(shmBase);
    header->magic = WEB_FRAME_MAGIC;
    worker = std::thread([this] { run(); });
    return true;
  }

  void shutdown() {
    stop.store(true);
    {
      std::lock_guard<std::mutex> lock(sendMutex);
      if (sock >= 0)
        ::shutdown(sock, SHUT_RDWR);
    }
    if (worker.joinable())
      worker.join();
    if (shmBase != nullptr) {
      munmap(shmBase, WEB_SHM_SIZE);
      shmBase = nullptr;
    }
    if (!shmName.empty())
      shm_unlink(shmName.c_str());
  }

  // Send one packet on the live connection. False when not
  // connected or the send failed (the connection thread's next
  // poll sees the dead socket and reconnects).
  bool sendText(const std::string& text) {
    std::lock_guard<std::mutex> lock(sendMutex);
    if (sock < 0)
      return false;
    struct iovec iov{const_cast<char*>(text.data()), text.size()};
    struct msghdr msg{};
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    ssize_t n;
    do {
      n = sendmsg(sock, &msg, MSG_NOSIGNAL);
    } while (n < 0 && errno == EINTR);
    if (n < 0) {
      // Force the connection thread out of its poll so it
      // reconnects instead of waiting on a half-dead socket.
      ::shutdown(sock, SHUT_RDWR);
      return false;
    }
    return true;
  }

  std::string currentTabId() {
    std::lock_guard<std::mutex> lock(stateMutex);
    return tabId;
  }

  bool sendResize() {
    std::string tab;
    int w = 0, h = 0;
    {
      std::lock_guard<std::mutex> lock(stateMutex);
      tab = tabId;
      w = width;
      h = height;
    }
    if (tab.empty() || w <= 0 || h <= 0)
      return false;
    char buf[256];
    std::snprintf(
        buf, sizeof(buf),
        "{\"type\":\"resize\",\"tabId\":\"%s\",\"width\":%d,"
        "\"height\":%d,\"scale\":1}",
        jsonEscape(tab).c_str(), w, h);
    return sendText(buf);
  }

  bool sendFocus() {
    std::string tab;
    bool focusedNow = false;
    {
      std::lock_guard<std::mutex> lock(stateMutex);
      tab = tabId;
      focusedNow = focused;
    }
    if (tab.empty())
      return false;
    char buf[256];
    std::snprintf(
        buf, sizeof(buf),
        "{\"type\":\"focus\",\"tabId\":\"%s\",\"focused\":%s}",
        jsonEscape(tab).c_str(), focusedNow ? "true" : "false");
    return sendText(buf);
  }

  // JS-thread props sync into the desired state. A tab change
  // drops the connection (the subscribe filter is per-connection;
  // the thread reconnects and re-sends resize + focus). A size
  // change sends resize on the live connection (queued by the
  // desired state when disconnected — the thread sends it after
  // subscribing).
  void update(
      const std::string& newTab, int newWidth, int newHeight,
      double newZoom) {
    bool tabChanged = false;
    bool sizeChanged = false;
    {
      std::lock_guard<std::mutex> lock(stateMutex);
      tabChanged = newTab != tabId;
      sizeChanged = newWidth != width || newHeight != height;
      tabId = newTab;
      width = newWidth;
      height = newHeight;
      zoom = newZoom;
    }
    if (tabChanged) {
      std::lock_guard<std::mutex> lock(sendMutex);
      if (sock >= 0)
        ::shutdown(sock, SHUT_RDWR);
    } else if (sizeChanged) {
      sendResize();
    }
  }

  bool setFocused(bool focusedNow) {
    {
      std::lock_guard<std::mutex> lock(stateMutex);
      if (focused == focusedNow)
        return true; // already the daemon's state; no packet owed
      focused = focusedNow;
    }
    // When disconnected the desired state rides the next
    // subscribe (sendFocus after connect), so this is not a
    // failure the caller must retry.
    sendFocus();
    return true;
  }

  bool sendInput(const std::string& eventJson) {
    std::string tab = currentTabId();
    if (tab.empty())
      return false;
    return sendText(
        "{\"type\":\"input\",\"tabId\":\"" + jsonEscape(tab) +
        "\",\"event\":" + eventJson + "}");
  }

  // --- Connection thread ------------------------------------------

  // One connect attempt against one candidate path. Non-blocking
  // connect with a stop-aware wait so shutdown never hangs on a
  // wedged daemon backlog.
  int connectTo(const std::string& path) {
    if (path.size() >= sizeof(sockaddr_un::sun_path))
      return -1;
    int fd = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0);
    if (fd < 0)
      return -1;
    int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    std::strncpy(addr.sun_path, path.c_str(), sizeof(addr.sun_path) - 1);
    int rc = connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));
    if (rc != 0 && errno == EINPROGRESS) {
      rc = -1;
      for (int i = 0; i < 20 && !stop.load(); ++i) {
        pollfd pfd{fd, POLLOUT, 0};
        if (poll(&pfd, 1, 50) > 0) {
          int err = 0;
          socklen_t len = sizeof(err);
          if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 &&
              err == 0)
            rc = 0;
          break;
        }
      }
    }
    if (rc != 0) {
      close(fd);
      return -1;
    }
    fcntl(fd, F_SETFL, flags); // back to blocking; poll gates recv
    return fd;
  }

  void sleepInterruptible(int ms) {
    for (int slept = 0; slept < ms && !stop.load(); slept += 50) {
      struct timespec ts{0, 50 * 1000 * 1000};
      nanosleep(&ts, nullptr);
    }
  }

  void run() {
    std::vector<char> buf(1024 * 1024);
    while (!stop.load()) {
      std::string tab = currentTabId();
      if (tab.empty()) {
        sleepInterruptible(200);
        continue;
      }
      int fd = -1;
      std::string usedPath;
      for (const std::string& path : socketCandidates()) {
        fd = connectTo(path);
        if (fd >= 0) {
          usedPath = path;
          break;
        }
        if (stop.load())
          break;
      }
      if (fd < 0) {
        // Daemon not up yet (init order) or restarting: retry
        // with backoff, logging at most every 5 s so a missing
        // daemon is visible but never floods the console.
        long long now = nowMs();
        if (now - lastConnectLogMs >= 5000) {
          lastConnectLogMs = now;
          logLine(
              "SEVYN_WEB tag=%d id=%d waiting for sevyn-webd socket "
              "(tab=%s)",
              (int)tag, frameId, tab.c_str());
        }
        sleepInterruptible(500);
        continue;
      }
      {
        std::lock_guard<std::mutex> lock(sendMutex);
        sock = fd;
      }
      logLine(
          "SEVYN_WEB tag=%d id=%d connected %s tab=%s", (int)tag, frameId,
          usedPath.c_str(), tab.c_str());
      bool ok = sendText(
          "{\"verb\":\"frame-subscribe\",\"args\":[\"" +
          jsonEscape(tab) + "\"]}");
      if (ok) {
        // The supervisor repaints on subscribe; resize + focus
        // make the first frame the right size and the tab's
        // focus state the one the host last asked for.
        sendResize();
        sendFocus();
        ok = pump(fd, tab, buf);
      }
      {
        std::lock_guard<std::mutex> lock(sendMutex);
        if (sock == fd)
          sock = -1;
      }
      close(fd);
      if (!stop.load() && ok)
        logLine(
            "SEVYN_WEB tag=%d id=%d disconnected tab=%s (reconnecting)",
            (int)tag, frameId, tab.c_str());
      if (!stop.load())
        sleepInterruptible(250);
    }
  }

  // Receive one packet. Returns bytes read, 0 on EOF, -1 on
  // error/EAGAIN (errno preserved for the caller).
  ssize_t recvPacket(
      int fd, std::vector<char>& buf, int flags, std::string* text,
      int* fds, int* nFds) {
    *nFds = 0;
    struct iovec iov{buf.data(), buf.size() - 1};
    char control[CMSG_SPACE(sizeof(int) * 8)];
    struct msghdr msg{};
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control;
    msg.msg_controllen = sizeof(control);
    ssize_t n;
    do {
      n = recvmsg(fd, &msg, flags);
    } while (n < 0 && errno == EINTR);
    if (n <= 0)
      return n;
    for (struct cmsghdr* cmsg = CMSG_FIRSTHDR(&msg); cmsg != nullptr;
         cmsg = CMSG_NXTHDR(&msg, cmsg)) {
      if (cmsg->cmsg_level == SOL_SOCKET &&
          cmsg->cmsg_type == SCM_RIGHTS) {
        int count = (int)((cmsg->cmsg_len - CMSG_LEN(0)) / sizeof(int));
        count = std::min(count, 8);
        std::memcpy(fds, CMSG_DATA(cmsg), sizeof(int) * (size_t)count);
        *nFds = count;
      }
    }
    *text = std::string(buf.data(), (size_t)n);
    return n;
  }

  static bool isFramePacket(const std::string& text) {
    std::string type;
    return jsonStringField(text, "type", &type) && type == "frame";
  }

  // Release one frame back to the daemon (seq/tabId exactly as
  // received). False when the send failed (dead connection).
  bool sendRelease(const std::string& text) {
    std::string frameTab;
    double seqValue = -1;
    jsonStringField(text, "tabId", &frameTab);
    jsonNumberField(text, "seq", &seqValue);
    char buf[256];
    std::snprintf(
        buf, sizeof(buf),
        "{\"type\":\"release\",\"tabId\":\"%s\",\"seq\":%lld}",
        jsonEscape(frameTab).c_str(), (long long)seqValue);
    return sendText(buf);
  }

  // Receive packets until stop, a tab change, or a dead socket.
  // Returns false only when the socket died under us (the caller
  // logs the reconnect); true for stop/tab-change.
  //
  // Latest frame wins: copying a frame is the expensive step, and
  // WPE produces frames faster than the CPU copy drains them
  // during scroll/animation, so a naive one-packet-at-a-time loop
  // paints an ever-staler backlog (the Browser lag Kevon felt on
  // the GF65). After the first packet arrives, drain everything
  // already queued without blocking, release superseded frames
  // uncopied, and copy only the newest. The page on screen is
  // then at most one copy behind the engine, never a queue deep.
  bool pump(int fd, const std::string& subscribedTab, std::vector<char>& buf) {
    while (!stop.load()) {
      if (currentTabId() != subscribedTab)
        return true; // tab switch: reconnect with the new filter
      pollfd pfd{fd, POLLIN, 0};
      int r = poll(&pfd, 1, 250);
      if (r < 0) {
        if (errno == EINTR)
          continue;
        return false;
      }
      if (r == 0)
        continue;
      if ((pfd.revents & (POLLERR | POLLHUP)) != 0 &&
          (pfd.revents & POLLIN) == 0)
        return false;
      std::string pending;
      int pendingFds[8];
      int nPendingFds = 0;
      bool havePending = false;
      ssize_t n = recvPacket(fd, buf, 0, &pending, pendingFds, &nPendingFds);
      if (n <= 0)
        return false; // EOF / error: daemon gone or shutdown()
      havePending = isFramePacket(pending);
      if (!havePending) {
        for (int i = 0; i < nPendingFds; ++i)
          close(pendingFds[i]);
        nPendingFds = 0;
      }
      // Drain the queue: every newer frame supersedes the pending
      // one, which is released without copying. Non-frame packets
      // (tab-state / events — the shell reads those via the CLI)
      // are acknowledged by ignoring them, as before.
      // Cap the drain: a producer flooding faster than the
      // release round-trip must not starve the copy forever —
      // after 8 superseded frames, copy what we have; the next
      // pump round drains again.
      for (int drained = 0; drained < 8; ++drained) {
        std::string text;
        int fds[8];
        int nFds = 0;
        ssize_t m = recvPacket(fd, buf, MSG_DONTWAIT, &text, fds, &nFds);
        if (m <= 0)
          break; // queue empty (EAGAIN) or socket died mid-drain
        if (!isFramePacket(text)) {
          for (int i = 0; i < nFds; ++i)
            close(fds[i]);
          continue;
        }
        if (havePending) {
          framesSkipped_.fetch_add(1);
          bool released = sendRelease(pending);
          for (int i = 0; i < nPendingFds; ++i)
            close(pendingFds[i]);
          if (!released) {
            for (int i = 0; i < nFds; ++i)
              close(fds[i]);
            return false;
          }
        }
        pending = std::move(text);
        std::memcpy(pendingFds, fds, sizeof(int) * (size_t)nFds);
        nPendingFds = nFds;
        havePending = true;
      }
      if (!havePending)
        continue;
      bool keepGoing = handlePacket(pending, pendingFds, nPendingFds);
      for (int i = 0; i < nPendingFds; ++i)
        close(pendingFds[i]);
      if (!keepGoing)
        return false;
    }
    return true;
  }

  // Copy the newest frame, then release it — copied or dropped,
  // the release always goes back (see the file header). Returns
  // false when the release send failed (dead connection).
  bool handlePacket(const std::string& text, int* fds, int nFds) {
    std::string frameTab;
    jsonStringField(text, "tabId", &frameTab);
    copyFrame(text, frameTab, fds, nFds);
    return sendRelease(text);
  }

  void dropFrame(const std::string& reason) {
    framesDropped.fetch_add(1);
    if (reason != lastDropReason) {
      lastDropReason = reason;
      logLine(
          "SEVYN_WEB tag=%d id=%d frame dropped: %s", (int)tag, frameId,
          reason.c_str());
    }
  }

  // Copy one frame's pixels into the SHM segment under the
  // seqlock. Any failure leaves the last good frame in place and
  // logs the reason once per distinct cause.
  void copyFrame(
      const std::string& text, const std::string& frameTab, int* fds,
      int nFds) {
    if (frameTab != currentTabId()) {
      dropFrame("frame for tab " + frameTab + " (stale subscription)");
      return;
    }
    std::string kind;
    double wValue = 0, hValue = 0;
    jsonStringField(text, "kind", &kind);
    jsonNumberField(text, "width", &wValue);
    jsonNumberField(text, "height", &hValue);
    int w = (int)wValue;
    int h = (int)hValue;
    if (w <= 0 || h <= 0 || w > 8192 || h > 8192 || nFds < 1) {
      dropFrame("bad frame header");
      return;
    }
    int stride = 0;
    size_t offset = 0;
    SrcFormat format = SrcFormat::BgraPremul;
    bool isDmabuf = false;
    if (kind == "shm") {
      double strideValue = 0;
      jsonNumberField(text, "stride", &strideValue);
      stride = (int)strideValue;
      std::string formatName;
      jsonStringField(text, "format", &formatName);
      if (formatName == "argb8888")
        format = SrcFormat::BgraPremul;
      else if (formatName == "xrgb8888")
        format = SrcFormat::Bgrx;
      else if (formatName == "abgr8888")
        format = SrcFormat::RgbaPremul;
      else if (formatName == "xbgr8888")
        format = SrcFormat::Rgbx;
      else {
        dropFrame("unknown shm format " + formatName);
        return;
      }
    } else if (kind == "dmabuf") {
      isDmabuf = true;
      double fourccValue = 0;
      jsonNumberField(text, "fourcc", &fourccValue);
      if (!fourccFormat((uint32_t)fourccValue, &format)) {
        char buf[64];
        std::snprintf(
            buf, sizeof(buf), "unknown dmabuf fourcc 0x%08x",
            (uint32_t)fourccValue);
        dropFrame(buf);
        return;
      }
      std::string modifier;
      jsonStringField(text, "modifier", &modifier);
      uint64_t modifierValue =
          std::strtoull(modifier.c_str(), nullptr, 0);
      // DRM_FORMAT_MOD_LINEAR (0) is CPU-readable as-is;
      // DRM_FORMAT_MOD_INVALID means "no modifier negotiated"
      // (the legacy linear assumption). Anything else is a
      // vendor tiling a CPU mmap would read as garbage — that
      // frame needs the EGLImage import path, not this copy.
      constexpr uint64_t kModInvalid = 0x00ffffffffffffffULL;
      if (modifierValue != 0 && modifierValue != kModInvalid) {
        dropFrame(
            "dmabuf modifier " + modifier +
            " is tiled (CPU copy unsafe; needs EGL import)");
        return;
      }
      // planes[0] stride/offset (single-plane 32-bit formats are
      // all fourccFormat accepts; extra planes never arrive).
      size_t planesPos = jsonKeyPos(text, "planes");
      double strideValue = 0, offsetValue = 0;
      if (planesPos == std::string::npos ||
          !jsonNumberField(text, "stride", &strideValue, planesPos)) {
        dropFrame("dmabuf frame without plane stride");
        return;
      }
      jsonNumberField(text, "offset", &offsetValue, planesPos);
      stride = (int)strideValue;
      offset = (size_t)offsetValue;
    } else {
      dropFrame("unknown frame kind " + kind);
      return;
    }
    if (stride < w * 4) {
      dropFrame("frame stride smaller than width");
      return;
    }
    size_t mapLen = offset + (size_t)stride * (size_t)(h - 1) +
        (size_t)w * 4;
    struct stat st {};
    if (fstat(fds[0], &st) == 0 && st.st_size > 0 &&
        (uint64_t)st.st_size < (uint64_t)mapLen) {
      dropFrame("frame fd smaller than its header claims");
      return;
    }
#if defined(__linux__) && defined(DMA_BUF_IOCTL_SYNC)
    // CPU access to a DMA-BUF must bracket with the sync ioctl or
    // the copy can read stale cache lines on non-coherent GPUs.
    // Best-effort: a driver that rejects it still gets the copy
    // attempt (x86 is coherent; the GF65 path is the proof).
    struct dma_buf_sync syncStart{};
    syncStart.flags = DMA_BUF_SYNC_START | DMA_BUF_SYNC_READ;
    bool synced = isDmabuf &&
        ioctl(fds[0], DMA_BUF_IOCTL_SYNC, &syncStart) == 0;
#else
    bool synced = false;
    (void)isDmabuf;
#endif
    const uint8_t* src = static_cast<const uint8_t*>(
        mmap(nullptr, mapLen, PROT_READ, MAP_SHARED, fds[0], 0));
    if (src == MAP_FAILED) {
      dropFrame(
          std::string("frame mmap failed: ") + std::strerror(errno) +
          (isDmabuf ? " (dmabuf not CPU-mappable)" : ""));
#if defined(__linux__) && defined(DMA_BUF_IOCTL_SYNC)
      if (synced) {
        struct dma_buf_sync syncEnd{};
        syncEnd.flags = DMA_BUF_SYNC_END | DMA_BUF_SYNC_READ;
        ioctl(fds[0], DMA_BUF_IOCTL_SYNC, &syncEnd);
      }
#endif
      return;
    }
    // Publish under the seqlock: odd while writing, even when
    // complete. A frame larger than the segment (a viewport past
    // 1920x1080) is nearest-neighbour downscaled to fit — the
    // painter stretches it back to the view rect, so the page
    // stays whole, just softer, instead of cropping.
    int dw = std::min(w, WEB_FRAME_MAX_W);
    int dh = std::min(h, WEB_FRAME_MAX_H);
    auto* header = static_cast<cam_frame_header*>(shmBase);
    uint8_t* dst = const_cast<uint8_t*>(cam_frame_pixels(header));
    seq += 2;
    cam_frame_begin_write(header, seq);
    header->magic = WEB_FRAME_MAGIC;
    header->width = (uint32_t)dw;
    header->height = (uint32_t)dh;
    header->timestamp_ms = (uint64_t)nowMs();
    header->frame_no = frameNo + 1;
    // Pixel copy. The old loop divided per pixel (sx = x*w/dw in
    // int64) and branched per channel — ~2M divisions a frame at
    // 1080p. Now identity-size frames (the normal case) copy
    // packed 32-bit pixels with an optional R/B swap, or memcpy
    // rows when the format already matches; scaled frames
    // precompute the source-column table once. Partial alpha is
    // detected with OR/AND accumulators over the alpha byte (no
    // false negatives; a transparent+opaque mix may false-positive
    // into the un-premultiply pass, which then finds nothing) so
    // opaque pages — the common case — never pay for it.
    const bool premul = format == SrcFormat::BgraPremul ||
        format == SrcFormat::RgbaPremul;
    const bool swapRB = format == SrcFormat::BgraPremul ||
        format == SrcFormat::Bgrx;
    const bool forceAlpha = format == SrcFormat::Bgrx ||
        format == SrcFormat::Rgbx;
    // Packed loads need 4-byte-aligned source rows (true for
    // every real DMA-BUF/SHM plane; the guard keeps a pathological
    // stride/offset correct instead of faulting on strict-align
    // hardware).
    const bool packedOk = ((offset | (size_t)stride) & 3) == 0;
    uint32_t anyAlpha = 0;
    uint32_t allAlpha = 0xffffffffu;
    auto convertPixel = [&](uint32_t px) -> uint32_t {
      anyAlpha |= px;
      allAlpha &= px;
      if (swapRB)
        px = (px & 0xff00ff00u) | ((px & 0x000000ffu) << 16) |
            ((px >> 16) & 0x000000ffu);
      if (forceAlpha)
        px |= 0xff000000u;
      return px;
    };
    if (dw == w && dh == h) {
      for (int y = 0; y < dh; ++y) {
        const uint8_t* srcRow = src + offset + (size_t)y * (size_t)stride;
        uint8_t* dstRow = dst + (size_t)y * (size_t)dw * 4;
        if (!swapRB && !forceAlpha) {
          std::memcpy(dstRow, srcRow, (size_t)dw * 4);
          if (premul) {
            const uint32_t* sp =
                reinterpret_cast<const uint32_t*>(dstRow);
            for (int x = 0; x < dw; ++x) {
              anyAlpha |= sp[x];
              allAlpha &= sp[x];
            }
          }
        } else if (packedOk) {
          const uint32_t* sp =
              reinterpret_cast<const uint32_t*>(srcRow);
          uint32_t* dp = reinterpret_cast<uint32_t*>(dstRow);
          for (int x = 0; x < dw; ++x)
            dp[x] = convertPixel(sp[x]);
        } else {
          uint32_t* dp = reinterpret_cast<uint32_t*>(dstRow);
          for (int x = 0; x < dw; ++x) {
            uint32_t px;
            std::memcpy(&px, srcRow + (size_t)x * 4, 4);
            dp[x] = convertPixel(px);
          }
        }
      }
    } else {
      std::vector<int> srcX((size_t)dw);
      for (int x = 0; x < dw; ++x)
        srcX[(size_t)x] = (int)((int64_t)x * w / dw);
      for (int y = 0; y < dh; ++y) {
        int sy = (int)((int64_t)y * h / dh);
        const uint8_t* srcRow = src + offset + (size_t)sy * (size_t)stride;
        uint32_t* dp = reinterpret_cast<uint32_t*>(
            dst + (size_t)y * (size_t)dw * 4);
        if (packedOk) {
          const uint32_t* sp =
              reinterpret_cast<const uint32_t*>(srcRow);
          for (int x = 0; x < dw; ++x)
            dp[x] = convertPixel(sp[srcX[(size_t)x]]);
        } else {
          for (int x = 0; x < dw; ++x) {
            uint32_t px;
            std::memcpy(
                &px, srcRow + (size_t)srcX[(size_t)x] * 4, 4);
            dp[x] = convertPixel(px);
          }
        }
      }
    }
    if (premul && (anyAlpha >> 24) != 0 && (allAlpha >> 24) != 255) {
      // Straight-alpha segment: un-premultiply partial-alpha
      // pixels (rare — translucent page regions only).
      size_t count = (size_t)dw * (size_t)dh;
      for (size_t i = 0; i < count; ++i) {
        uint8_t* d = dst + i * 4;
        unsigned a = d[3];
        if (a == 0 || a == 255)
          continue;
        d[0] = (uint8_t)std::min(255u, (unsigned)d[0] * 255u / a);
        d[1] = (uint8_t)std::min(255u, (unsigned)d[1] * 255u / a);
        d[2] = (uint8_t)std::min(255u, (unsigned)d[2] * 255u / a);
      }
    }
    cam_frame_end_write(header, seq);
    ++frameNo;
    munmap(const_cast<uint8_t*>(src), mapLen);
#if defined(__linux__) && defined(DMA_BUF_IOCTL_SYNC)
    if (synced) {
      struct dma_buf_sync syncEnd{};
      syncEnd.flags = DMA_BUF_SYNC_END | DMA_BUF_SYNC_READ;
      ioctl(fds[0], DMA_BUF_IOCTL_SYNC, &syncEnd);
    }
#endif
    framesCopied.fetch_add(1);
    lastDropReason.clear();
    if (!loggedFirstFrame || dw != lastFrameW || dh != lastFrameH ||
        frameNo % 300 == 0) {
      logLine(
          "SEVYN_WEB frame tag=%d id=%d tab=%s kind=%s %dx%d "
          "frame_no=%llu copied=%llu dropped=%llu skipped=%llu",
          (int)tag, frameId, frameTab.c_str(), kind.c_str(), dw, dh,
          (unsigned long long)frameNo,
          (unsigned long long)framesCopied.load(),
          (unsigned long long)framesDropped.load(),
          (unsigned long long)framesSkipped_.load());
      loggedFirstFrame = true;
      lastFrameW = dw;
      lastFrameH = dh;
    }
  }
};

SevynWebSession::SevynWebSession() = default;
SevynWebSession::~SevynWebSession() = default;

const SevynWebSession* SevynWebSessions::sessionFor(
    facebook::react::Tag tag) const {
  auto it = sessions_.find(tag);
  return it == sessions_.end() ? nullptr : it->second.get();
}

void SevynWebSessions::syncFromProps(
    facebook::react::Tag tag,
    const SevynWebProps& props,
    int width,
    int height) {
  auto& slot = sessions_[tag];
  if (slot == nullptr)
    slot = std::make_unique<SevynWebSession>();
  SevynWebSession& session = *slot;
  width = std::clamp(width, 0, WEB_FRAME_MAX_W);
  height = std::clamp(height, 0, WEB_FRAME_MAX_H);
  const bool tabChanged = session.tabId != props.tabId;
  const bool sizeChanged =
      session.width != width || session.height != height;
  session.tabId = props.tabId;
  session.width = width;
  session.height = height;
  session.zoom = props.zoom;

  if (width <= 0 || height <= 0 || props.tabId.empty()) {
    // Not sized yet (a Create before layout) or no tab adopted:
    // keep the session, publish nothing. An impl from a previous
    // tab/size is torn down so a stale page never paints under a
    // view that no longer names its tab; the frame id is kept so
    // a remount reuses the same segment name.
    if (session.impl != nullptr) {
      logLine(
          "SEVYN_WEB tag=%d id=%d idle (tab=%s %dx%d)", (int)tag,
          session.frameId, props.tabId.c_str(), width, height);
      session.impl.reset();
      session.shmName.clear();
    }
    return;
  }
  if (session.frameId == 0) {
    for (int id = 1; id <= WEB_MAX_VIEWS; ++id) {
      bool inUse = false;
      for (const auto& [otherTag, other] : sessions_) {
        if (otherTag != tag && other != nullptr &&
            other->frameId == id)
          inUse = true;
      }
      if (!inUse) {
        session.frameId = id;
        break;
      }
    }
    if (session.frameId == 0) {
      logLine(
          "SEVYN_WEB error tag=%d no free frame id (max %d views)",
          (int)tag, WEB_MAX_VIEWS);
      return;
    }
  }
  if (session.impl == nullptr) {
    auto impl = std::make_unique<SevynWebSession::Impl>();
    impl->tag = tag;
    impl->frameId = session.frameId;
    impl->shmName =
        std::string(WEB_SHM_PREFIX) + std::to_string(session.frameId);
    {
      std::lock_guard<std::mutex> lock(impl->stateMutex);
      impl->tabId = props.tabId;
      impl->width = width;
      impl->height = height;
      impl->zoom = props.zoom;
    }
    std::string error;
    if (!impl->start(&error)) {
      logLine(
          "SEVYN_WEB error tag=%d id=%d start failed: %s", (int)tag,
          session.frameId, error.c_str());
      return;
    }
    session.shmName = impl->shmName;
    session.impl = std::move(impl);
    logLine(
        "SEVYN_WEB mount tag=%d id=%d tab=%s %dx%d zoom=%.2f", (int)tag,
        session.frameId, props.tabId.c_str(), width, height, props.zoom);
    return;
  }
  if (tabChanged || sizeChanged)
    logLine(
        "SEVYN_WEB sync tag=%d id=%d tab=%s %dx%d zoom=%.2f", (int)tag,
        session.frameId, props.tabId.c_str(), width, height, props.zoom);
  session.impl->update(props.tabId, width, height, props.zoom);
}

namespace {

std::string pointerEventJson(
    const char* kind, double x, double y, int button, int pressCount,
    bool shift, bool ctrl, bool alt, bool meta) {
  char buf[512];
  std::snprintf(
      buf, sizeof(buf),
      "{\"kind\":\"%s\",\"x\":%.2f,\"y\":%.2f,\"button\":%d,"
      "\"pressCount\":%d,\"time\":%lld,\"modifiers\":%s}",
      kind, x, y, button, pressCount,
      (long long)(nowMs() & 0xffffffffLL),
      modifiersJson(shift, ctrl, alt, meta).c_str());
  return buf;
}

} // namespace

bool SevynWebSessions::pointerDown(
    facebook::react::Tag tag, double x, double y, int button,
    int pressCount, bool shift, bool ctrl, bool alt, bool meta) {
  auto it = sessions_.find(tag);
  if (it == sessions_.end() || it->second->impl == nullptr)
    return false;
  return it->second->impl->sendInput(pointerEventJson(
      "pointer-down", x, y, button, std::max(pressCount, 1), shift, ctrl,
      alt, meta));
}

bool SevynWebSessions::pointerMove(
    facebook::react::Tag tag, double x, double y, bool shift, bool ctrl,
    bool alt, bool meta) {
  auto it = sessions_.find(tag);
  if (it == sessions_.end() || it->second->impl == nullptr)
    return false;
  char buf[512];
  std::snprintf(
      buf, sizeof(buf),
      "{\"kind\":\"pointer-move\",\"x\":%.2f,\"y\":%.2f,\"time\":%lld,"
      "\"modifiers\":%s}",
      x, y, (long long)(nowMs() & 0xffffffffLL),
      modifiersJson(shift, ctrl, alt, meta).c_str());
  return it->second->impl->sendInput(buf);
}

bool SevynWebSessions::pointerUp(
    facebook::react::Tag tag, double x, double y, int button, bool shift,
    bool ctrl, bool alt, bool meta) {
  auto it = sessions_.find(tag);
  if (it == sessions_.end() || it->second->impl == nullptr)
    return false;
  // pressCount 0 on up: the daemon forces it too (WPE asserts
  // otherwise and drops the release).
  return it->second->impl->sendInput(pointerEventJson(
      "pointer-up", x, y, button, 0, shift, ctrl, alt, meta));
}

bool SevynWebSessions::scroll(
    facebook::react::Tag tag, double x, double y, double deltaX,
    double deltaY, bool shift, bool ctrl, bool alt, bool meta) {
  auto it = sessions_.find(tag);
  if (it == sessions_.end() || it->second->impl == nullptr)
    return false;
  char buf[512];
  std::snprintf(
      buf, sizeof(buf),
      "{\"kind\":\"scroll\",\"x\":%.2f,\"y\":%.2f,\"deltaX\":%.2f,"
      "\"deltaY\":%.2f,\"precise\":true,\"time\":%lld,\"modifiers\":%s}",
      x, y, deltaX, deltaY, (long long)(nowMs() & 0xffffffffLL),
      modifiersJson(shift, ctrl, alt, meta).c_str());
  return it->second->impl->sendInput(buf);
}

bool SevynWebSessions::key(
    facebook::react::Tag tag, bool pressed, uint32_t keycode,
    uint32_t keyval, bool shift, bool ctrl, bool alt, bool meta) {
  auto it = sessions_.find(tag);
  if (it == sessions_.end() || it->second->impl == nullptr)
    return false;
  char buf[512];
  std::snprintf(
      buf, sizeof(buf),
      "{\"kind\":\"%s\",\"keycode\":%u,\"keyval\":%u,\"time\":%lld,"
      "\"modifiers\":%s}",
      pressed ? "key-down" : "key-up", keycode, keyval,
      (long long)(nowMs() & 0xffffffffLL),
      modifiersJson(shift, ctrl, alt, meta).c_str());
  return it->second->impl->sendInput(buf);
}

bool SevynWebSessions::setFocused(facebook::react::Tag tag, bool focused) {
  auto it = sessions_.find(tag);
  if (it == sessions_.end() || it->second->impl == nullptr)
    return false;
  return it->second->impl->setFocused(focused);
}

void SevynWebSessions::eraseSession(facebook::react::Tag tag) {
  auto it = sessions_.find(tag);
  if (it == sessions_.end())
    return;
  logLine(
      "SEVYN_WEB unmount tag=%d id=%d tab=%s", (int)tag,
      it->second->frameId, it->second->tabId.c_str());
  sessions_.erase(it); // impl dtor: stop thread, unlink segment
}

bool isWebViewComponentName(facebook::react::ComponentName name) {
  if (name == nullptr)
    return false;
  return std::strcmp(name, SevynWebViewComponentName) == 0;
}

} // namespace sevyn::fabric
