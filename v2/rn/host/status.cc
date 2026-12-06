// SevynOS v2 M2 — statusd subscriber (see status.h).
#include "status.h"

#include <cstring>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include "common.h"

namespace sevyn {

namespace {
const char* kSockPath = "/run/sevyn-status.sock";
}

StatusClient::StatusClient() = default;

StatusClient::~StatusClient() { stop(); }

void StatusClient::start() {
  if (thread_.joinable())
    return;
  stopping_ = false;
  thread_ = std::thread([this] { run(); });
}

void StatusClient::stop() {
  stopping_ = true;
  // The reader thread blocks in read() on the socket; a plain join
  // would wait until the next STATUS broadcast (or forever). Shut the
  // socket down so read() returns at once and the thread exits.
  int fd = fd_.load();
  if (fd >= 0)
    shutdown(fd, SHUT_RDWR);
  if (thread_.joinable())
    thread_.join();
}

bool StatusClient::setValue(const std::string& key, const std::string& value) {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0)
    return false;
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", kSockPath);
  if (connect(fd, (sockaddr*)&addr, sizeof(addr)) != 0) {
    close(fd);
    return false;
  }
  std::string line = "SET " + key + " " + value + "\n";
  size_t off = 0;
  while (off < line.size()) {
    ssize_t n = write(fd, line.data() + off, line.size() - off);
    if (n <= 0) {
      close(fd);
      return false;
    }
    off += (size_t)n;
  }
  close(fd);
  return true;
}

void StatusClient::run() {
  while (!stopping_) {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
      sleep(1);
      continue;
    }
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", kSockPath);
    if (connect(fd, (sockaddr*)&addr, sizeof(addr)) != 0) {
      close(fd);
      sleep(1);
      continue;
    }
    (void)!write(fd, "SUBSCRIBE\n", 10);
    fd_.store(fd);
    char buf[256];
    char linebuf[512];
    size_t lineLen = 0;
    ssize_t n;
    while (!stopping_ && (n = read(fd, buf, sizeof(buf))) > 0) {
      for (ssize_t i = 0; i < n; i++) {
        if (buf[i] == '\n') {
          linebuf[lineLen] = '\0';
          lineLen = 0;
          // STATUS <key> <value>
          if (strncmp(linebuf, "STATUS ", 7) == 0) {
            char* key = linebuf + 7;
            char* sp = strchr(key, ' ');
            if (sp && handler_) {
              *sp = '\0';
              handler_(key, sp + 1);
            }
          }
        } else if (lineLen < sizeof(linebuf) - 1) {
          linebuf[lineLen++] = buf[i];
        }
      }
    }
    close(fd);
    fd_.store(-1);
    if (!stopping_)
      sleep(1);
  }
}

} // namespace sevyn
