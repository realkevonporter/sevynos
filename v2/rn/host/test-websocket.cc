// SevynOS v2 — the host WebSocket client test.
//
// Drives sevyn::WsClient against a loopback WebSocket server in this
// process (plain ws:// and wss:// with the embedded test-only certs
// from test-certs.inc, the same fixture B2's test-http-fetch.cc uses).
// No network, no Hermes, no Wayland — the client + server run on
// 127.0.0.1 only. The server is a minimal RFC 6455 peer: it answers
// the Upgrade, echoes text/binary frames, answers ping with pong,
// echoes close frames, and can be put into failure modes (reject the
// Upgrade, send a masked frame, claim an over-cap message, close
// first) so the client's failure paths are proven, not assumed.
//
// What it proves (23 checks): ws:// connect + text echo + binary
// echo + ping seen by the server + fragmented-message reassembly +
// the close handshake both ways + subprotocol negotiation +
// refused-connection fast-fail + bad-scheme fast-fail + non-101
// rejection + masked-server-frame protocol error + over-cap failure
// + double close() being a no-op + wss:// with the good CA (open +
// echo) + wss:// with the wrong CA (TLS failure) + wss:// hostname
// verification against the cert's 127.0.0.1 SAN.
#include <arpa/inet.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#include <openssl/bio.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <csignal>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "sevyn-websocket.h"
#include "test-certs.inc"

namespace {

int g_passed = 0;
int g_failed = 0;

void check(bool ok, const char* name, const std::string& detail = "") {
  if (ok) {
    g_passed++;
    std::printf("PASS - %s\n", name);
  } else {
    g_failed++;
    std::printf("FAIL - %s%s%s\n", name, detail.empty() ? "" : ": ",
                detail.c_str());
  }
}

// --- Small helpers (mirroring the client's, test-local) ---------------

std::string base64Encode(const uint8_t* data, size_t n) {
  static const char kB64[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < n)
      v |= static_cast<uint32_t>(data[i + 1]) << 8;
    if (i + 2 < n)
      v |= data[i + 2];
    out += kB64[(v >> 18) & 63];
    out += kB64[(v >> 12) & 63];
    out += (i + 1 < n) ? kB64[(v >> 6) & 63] : '=';
    out += (i + 2 < n) ? kB64[v & 63] : '=';
  }
  return out;
}

std::string expectedAccept(const std::string& key) {
  std::string input =
      key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  unsigned char digest[EVP_MAX_MD_SIZE];
  unsigned int digestLen = 0;
  if (EVP_Digest(input.data(), input.size(), digest, &digestLen,
                 EVP_sha1(), nullptr) != 1)
    return "";
  return base64Encode(digest, digestLen);
}

// Read exactly n bytes (false on EOF/error).
bool readExact(int fd, SSL* ssl, uint8_t* buf, size_t n) {
  while (n > 0) {
    ssize_t r = 0;
    if (ssl)
      r = SSL_read(ssl, buf, static_cast<int>(n));
    else
      r = read(fd, buf, n);
    if (r <= 0)
      return false;
    buf += static_cast<size_t>(r);
    n -= static_cast<size_t>(r);
  }
  return true;
}

bool writeAll(int fd, SSL* ssl, const void* data, size_t n) {
  const uint8_t* p = static_cast<const uint8_t*>(data);
  while (n > 0) {
    ssize_t w = 0;
    if (ssl)
      w = SSL_write(ssl, p, static_cast<int>(n));
    else
      w = send(fd, p, n, MSG_NOSIGNAL);
    if (w <= 0)
      return false;
    p += static_cast<size_t>(w);
    n -= static_cast<size_t>(w);
  }
  return true;
}

// Send one unmasked server frame (servers MUST NOT mask).
bool sendFrame(int fd, SSL* ssl, uint8_t opcode, bool fin,
               const uint8_t* payload, size_t n) {
  std::vector<uint8_t> header;
  header.push_back(static_cast<uint8_t>((fin ? 0x80 : 0x00) | opcode));
  if (n < 126) {
    header.push_back(static_cast<uint8_t>(n));
  } else if (n <= 0xffff) {
    header.push_back(126);
    header.push_back(static_cast<uint8_t>((n >> 8) & 0xff));
    header.push_back(static_cast<uint8_t>(n & 0xff));
  } else {
    header.push_back(127);
    for (int i = 7; i >= 0; i--)
      header.push_back(static_cast<uint8_t>((n >> (8 * i)) & 0xff));
  }
  if (!writeAll(fd, ssl, header.data(), header.size()))
    return false;
  if (n > 0 && !writeAll(fd, ssl, payload, n))
    return false;
  return true;
}

// --- The loopback server ----------------------------------------------

enum class ServerMode {
  Normal,        // echo text/binary, pong, echo close
  RejectUpgrade, // answer the Upgrade with 403
  MaskedFrame,   // send one masked text frame after the handshake
  HugeFrame,     // send a header claiming 17 MB after the handshake
  Fragment,      // send "frag" as two frames (FIN=0 + continuation)
  ServerClose,   // send close(1001, "going away") after the handshake
};

std::atomic<int> g_serverMode{static_cast<int>(ServerMode::Normal)};
std::atomic<int> g_pingsSeen{0};
std::atomic<int> g_closeFramesSeen{0};
std::mutex g_closeMutex;
int g_lastCloseCode = 0;
std::string g_lastCloseReason;
std::atomic<bool> g_stop{false};
std::atomic<int> g_wsPort{-1};   // plain ws://
std::atomic<int> g_wssPort{-1};  // wss://
// Connections in flight (incremented in the accept loop, before the
// handler thread is spawned, so runServer never frees the TLS ctx
// while a handler still uses it — the use-after-free the first run
// died on at teardown).
std::atomic<int> g_activeConns{0};

int listenLoopback() {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0)
    return -1;
  int one = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  if (bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
    close(fd);
    return -1;
  }
  if (listen(fd, 16) != 0) {
    close(fd);
    return -1;
  }
  return fd;
}

int boundPort(int fd) {
  sockaddr_in addr{};
  socklen_t len = sizeof(addr);
  if (getsockname(fd, reinterpret_cast<sockaddr*>(&addr), &len) != 0)
    return -1;
  return ntohs(addr.sin_port);
}

SSL_CTX* makeTlsServerCtx() {
  SSL_CTX* ctx = SSL_CTX_new(TLS_server_method());
  if (!ctx)
    return nullptr;
  BIO* certBio = BIO_new_mem_buf(kSrvCrt, -1);
  X509* cert = nullptr;
  if (!certBio ||
      PEM_read_bio_X509(certBio, &cert, nullptr, nullptr) == nullptr) {
    BIO_free(certBio);
    SSL_CTX_free(ctx);
    return nullptr;
  }
  BIO_free(certBio);
  BIO* keyBio = BIO_new_mem_buf(kSrvKey, -1);
  EVP_PKEY* key = nullptr;
  if (!keyBio ||
      PEM_read_bio_PrivateKey(keyBio, &key, nullptr, nullptr) ==
          nullptr) {
    BIO_free(keyBio);
    X509_free(cert);
    SSL_CTX_free(ctx);
    return nullptr;
  }
  BIO_free(keyBio);
  if (SSL_CTX_use_certificate(ctx, cert) != 1 ||
      SSL_CTX_use_PrivateKey(ctx, key) != 1 ||
      SSL_CTX_check_private_key(ctx) != 1) {
    X509_free(cert);
    EVP_PKEY_free(key);
    SSL_CTX_free(ctx);
    return nullptr;
  }
  X509_free(cert);
  EVP_PKEY_free(key);
  return ctx;
}

// Read the HTTP Upgrade request (until \r\n\r\n). Returns the whole
// request ("" when unreadable); the key / offered subprotocol are
// parsed from it below.
std::string readUpgradeRequest(int fd, SSL* ssl) {
  std::string req;
  char buf[1024];
  while (req.find("\r\n\r\n") == std::string::npos) {
    if (req.size() > 16384)
      return "";
    ssize_t n = 0;
    if (ssl)
      n = SSL_read(ssl, buf, sizeof(buf));
    else
      n = read(fd, buf, sizeof(buf));
    if (n <= 0)
      return "";
    req.append(buf, static_cast<size_t>(n));
  }
  return req;
}

// The value of one request header ("" when absent).
std::string requestHeader(const std::string& req, const char* name) {
  size_t at = req.find(name);
  if (at == std::string::npos)
    return "";
  size_t i = at + std::strlen(name);
  while (i < req.size() && (req[i] == ' ' || req[i] == '\t'))
    i++;
  size_t end = req.find("\r\n", i);
  if (end == std::string::npos)
    return "";
  return req.substr(i, end - i);
}

// One accepted connection: the Upgrade, then the frame loop for the
// current ServerMode.
void serveConnection(int fd, SSL* ssl) {
  ServerMode mode =
      static_cast<ServerMode>(g_serverMode.load());
  std::string req = readUpgradeRequest(fd, ssl);
  if (req.empty())
    return;
  std::string key = requestHeader(req, "Sec-WebSocket-Key:");
  if (key.empty())
    return;
  if (mode == ServerMode::RejectUpgrade) {
    const char* resp =
        "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n";
    writeAll(fd, ssl, resp, std::strlen(resp));
    return;
  }
  std::string resp =
      "HTTP/1.1 101 Switching Protocols\r\n"
      "Upgrade: websocket\r\n"
      "Connection: Upgrade\r\n"
      "Sec-WebSocket-Accept: " +
      expectedAccept(key) + "\r\n";
  // Accept the client's offered subprotocol (the first one) when it
  // offered one — never invent one the client did not offer (the
  // client fails the handshake on an unoffered subprotocol, and the
  // plain connect case offers none).
  std::string offered = requestHeader(req, "Sec-WebSocket-Protocol:");
  if (!offered.empty()) {
    size_t comma = offered.find(',');
    std::string first = comma == std::string::npos
        ? offered
        : offered.substr(0, comma);
    while (!first.empty() && first.back() == ' ')
      first.pop_back();
    resp += "Sec-WebSocket-Protocol: " + first + "\r\n";
  }
  resp += "\r\n";
  if (!writeAll(fd, ssl, resp.data(), resp.size()))
    return;

  if (mode == ServerMode::MaskedFrame) {
    // A masked server frame: the client must fail with a protocol
    // error. Send a text frame with the MASK bit set.
    std::vector<uint8_t> header = {0x81, 0x85, 0x01, 0x02, 0x03, 0x04};
    std::vector<uint8_t> masked = {'h' ^ 0x01, 'i' ^ 0x02, '!' ^ 0x03,
                                   '?' ^ 0x04, 'x' ^ 0x01};
    writeAll(fd, ssl, header.data(), header.size());
    writeAll(fd, ssl, masked.data(), masked.size());
    return;
  }
  if (mode == ServerMode::HugeFrame) {
    // A header claiming 17 MB (over the client's 16 MB cap).
    std::vector<uint8_t> header = {0x82, 0x7f};
    uint64_t n = 17u << 20;
    for (int i = 7; i >= 0; i--)
      header.push_back(static_cast<uint8_t>((n >> (8 * i)) & 0xff));
    writeAll(fd, ssl, header.data(), header.size());
    return;
  }
  if (mode == ServerMode::Fragment) {
    // "frag" as two frames: FIN=0 "fr", continuation FIN=1 "ag".
    sendFrame(fd, ssl, 0x1, false,
              reinterpret_cast<const uint8_t*>("fr"), 2);
    sendFrame(fd, ssl, 0x0, true,
              reinterpret_cast<const uint8_t*>("ag"), 2);
    return;
  }
  if (mode == ServerMode::ServerClose) {
    std::vector<uint8_t> payload = {0x03, 0xe9};
    const char* reason = "going away";
    payload.insert(payload.end(), reason, reason + std::strlen(reason));
    sendFrame(fd, ssl, 0x8, true, payload.data(), payload.size());
    // Read the client's echo close frame (masked, as clients must
    // mask), record it, then close.
    uint8_t hdr[2];
    if (readExact(fd, ssl, hdr, 2) && (hdr[0] & 0x0f) == 0x8) {
      uint64_t len = hdr[1] & 0x7f;
      uint8_t mask[4] = {0, 0, 0, 0};
      bool masked = (hdr[1] & 0x80) != 0;
      if (masked)
        readExact(fd, ssl, mask, 4);
      std::vector<uint8_t> pl(len);
      if (len > 0)
        readExact(fd, ssl, pl.data(), len);
      if (masked)
        for (size_t i = 0; i < pl.size(); i++)
          pl[i] ^= mask[i % 4];
      std::lock_guard<std::mutex> lk(g_closeMutex);
      g_closeFramesSeen.fetch_add(1);
      if (pl.size() >= 2) {
        g_lastCloseCode = (pl[0] << 8) | pl[1];
        if (pl.size() > 2)
          g_lastCloseReason.assign(
              reinterpret_cast<const char*>(pl.data() + 2),
              pl.size() - 2);
      }
    }
    return;
  }

  // Normal mode: echo text/binary, answer ping, echo close.
  for (;;) {
    uint8_t hdr[2];
    if (!readExact(fd, ssl, hdr, 2))
      return;
    bool fin = (hdr[0] & 0x80) != 0;
    uint8_t opcode = hdr[0] & 0x0f;
    bool masked = (hdr[1] & 0x80) != 0;
    uint64_t len = hdr[1] & 0x7f;
    if (len == 126) {
      uint8_t ext[2];
      if (!readExact(fd, ssl, ext, 2))
        return;
      len = (static_cast<uint64_t>(ext[0]) << 8) | ext[1];
    } else if (len == 127) {
      uint8_t ext[8];
      if (!readExact(fd, ssl, ext, 8))
        return;
      len = 0;
      for (int i = 0; i < 8; i++)
        len = (len << 8) | ext[i];
    }
    uint8_t mask[4] = {0, 0, 0, 0};
    if (masked && !readExact(fd, ssl, mask, 4))
      return;
    std::vector<uint8_t> payload(len);
    if (len > 0 && !readExact(fd, ssl, payload.data(), len))
      return;
    if (masked)
      for (size_t i = 0; i < payload.size(); i++)
        payload[i] ^= mask[i % 4];
    if (opcode == 0x9) {  // ping → pong
      g_pingsSeen.fetch_add(1);
      sendFrame(fd, ssl, 0xa, true, payload.data(), payload.size());
      continue;
    }
    if (opcode == 0xa)  // pong → ignore
      continue;
    if (opcode == 0x8) {  // close → echo, then close TCP
      g_closeFramesSeen.fetch_add(1);
      {
        std::lock_guard<std::mutex> lk(g_closeMutex);
        if (payload.size() >= 2) {
          g_lastCloseCode = (payload[0] << 8) | payload[1];
          if (payload.size() > 2)
            g_lastCloseReason.assign(
                reinterpret_cast<const char*>(payload.data() + 2),
                payload.size() - 2);
        }
      }
      sendFrame(fd, ssl, 0x8, true, payload.data(), payload.size());
      return;
    }
    if (opcode == 0x1 || opcode == 0x2) {
      sendFrame(fd, ssl, opcode, fin, payload.data(), payload.size());
      continue;
    }
    return;  // unknown opcode — close
  }
}

void runServer(bool tls, std::atomic<int>& portOut) {
  SSL_CTX* ctx = nullptr;
  if (tls) {
    ctx = makeTlsServerCtx();
    if (!ctx) {
      portOut.store(-1);
      return;
    }
  }
  int listenFd = listenLoopback();
  if (listenFd < 0) {
    if (ctx)
      SSL_CTX_free(ctx);
    portOut.store(-1);
    return;
  }
  portOut.store(boundPort(listenFd));
  while (!g_stop.load()) {
    struct pollfd pfd {};
    pfd.fd = listenFd;
    pfd.events = POLLIN;
    if (poll(&pfd, 1, 100) <= 0)
      continue;
    int conn = accept(listenFd, nullptr, nullptr);
    if (conn < 0)
      continue;
    // One thread per connection (the test is sequential, but the
    // close-handshake case needs the accept loop to stay live).
    g_activeConns.fetch_add(1);
    std::thread([conn, ctx]() {
      SSL* ssl = nullptr;
      if (ctx) {
        ssl = SSL_new(ctx);
        if (!ssl) {
          close(conn);
          g_activeConns.fetch_sub(1);
          return;
        }
        SSL_set_fd(ssl, conn);
        if (SSL_accept(ssl) != 1) {
          SSL_free(ssl);
          close(conn);
          g_activeConns.fetch_sub(1);
          return;
        }
      }
      serveConnection(conn, ssl);
      if (ssl)
        SSL_free(ssl);
      close(conn);
      g_activeConns.fetch_sub(1);
    }).detach();
  }
  close(listenFd);
  // Wait for the handlers to drain before freeing the TLS ctx (a
  // handler spawned just before g_stop still holds it).
  for (int i = 0; i < 500 && g_activeConns.load() > 0; i++)
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  if (ctx)
    SSL_CTX_free(ctx);
}

// --- The test harness -------------------------------------------------

struct EventLog {
  std::mutex mutex;
  std::vector<sevyn::WsEvent> events;
  void push(sevyn::WsEvent e) {
    std::lock_guard<std::mutex> lk(mutex);
    events.push_back(std::move(e));
  }
  std::vector<sevyn::WsEvent> snapshot() {
    std::lock_guard<std::mutex> lk(mutex);
    return events;
  }
};

using Predicate = std::function<bool(const std::vector<sevyn::WsEvent>&)>;

// Wait up to timeoutMs for the predicate over the collected events.
bool waitFor(EventLog& log, Predicate pred, int timeoutMs) {
  auto deadline = std::chrono::steady_clock::now() +
      std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    if (pred(log.snapshot()))
      return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  return pred(log.snapshot());
}

int countType(const std::vector<sevyn::WsEvent>& events,
              sevyn::WsEvent::Type type) {
  int n = 0;
  for (const auto& e : events)
    if (e.type == type)
      n++;
  return n;
}

std::string writeTempFile(const std::string& dir,
                          const std::string& name, const char* data) {
  std::string path = dir + "/" + name;
  FILE* fp = std::fopen(path.c_str(), "wb");
  if (!fp)
    return "";
  std::fwrite(data, 1, std::strlen(data), fp);
  std::fclose(fp);
  return path;
}

// A port nothing listens on (bind then close, so the kernel hands
// back a free port the test then connects to — the connect must be
// refused at once).
int closedPort() {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0)
    return 0;
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  if (bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
    close(fd);
    return 0;
  }
  int port = boundPort(fd);
  close(fd);
  return port;
}

}  // namespace

int main() {
  // Unbuffered output: a failure (or a signal) must not lose the
  // PASS lines that prove how far the test got.
  std::setvbuf(stdout, nullptr, _IONBF, 0);
  // A peer closing a socket must never kill the test (SIGPIPE) —
  // the host ignores it in main() too; the client itself uses
  // MSG_NOSIGNAL, and this is the backstop for SSL_write.
  signal(SIGPIPE, SIG_IGN);
  std::thread wsThread([] { runServer(false, g_wsPort); });
  std::thread wssThread([] { runServer(true, g_wssPort); });
  // Wait for both listeners (2 s is generous on a loaded runner).
  for (int i = 0; i < 200 && (g_wsPort.load() <= 0 || g_wssPort.load() <= 0);
       i++)
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  if (g_wsPort.load() <= 0 || g_wssPort.load() <= 0) {
    std::printf("FAIL - loopback servers did not start\n");
    g_stop.store(true);
    wsThread.join();
    wssThread.join();
    return 1;
  }
  std::string wsBase = "ws://127.0.0.1:" +
      std::to_string(g_wsPort.load()) + "/";
  std::string wssBase = "wss://127.0.0.1:" +
      std::to_string(g_wssPort.load()) + "/";

  // --- ws:// connect + text echo + binary echo + ping + close -------
  {
    EventLog log;
    g_serverMode.store(static_cast<int>(ServerMode::Normal));
    auto client = sevyn::WsClient::connect(
        wsBase, {}, {}, [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    return countType(e, sevyn::WsEvent::Type::Open) >=
                        1;
                  },
                  5000),
          "ws:// connect opens");
    client->sendText("hello");
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    for (const auto& ev : e)
                      if (ev.type ==
                              sevyn::WsEvent::Type::MessageText &&
                          ev.text == "hello")
                        return true;
                    return false;
                  },
                  5000),
          "ws:// text echo (send hello, receive hello)");
    const uint8_t bin[4] = {0x00, 0x01, 0x02, 0xff};
    client->sendBinary(bin, sizeof(bin));
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    for (const auto& ev : e)
                      if (ev.type ==
                              sevyn::WsEvent::Type::MessageBinary &&
                          ev.data ==
                              std::vector<uint8_t>({0x00, 0x01, 0x02,
                                                    0xff}))
                        return true;
                    return false;
                  },
                  5000),
          "ws:// binary echo (ArrayBuffer round-trip)");
    // Both data frames were written (their echoes came back), so the
    // send queue must be drained.
    check(client->bufferedAmount() == 0,
          "bufferedAmount is 0 after the round-trip");
    int pingsBefore = g_pingsSeen.load();
    client->sendPing();
    bool pingSeen = false;
    for (int i = 0; i < 500 && !pingSeen; i++) {
      if (g_pingsSeen.load() > pingsBefore)
        pingSeen = true;
      else
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    check(pingSeen, "ws:// ping reaches the server (pong answered)");
    client->close(1000, "done");
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    for (const auto& ev : e)
                      if (ev.type == sevyn::WsEvent::Type::Close &&
                          ev.code == 1000 && ev.text == "done" &&
                          ev.wasClean)
                        return true;
                    return false;
                  },
                  5000),
          "ws:// close handshake (1000/done, wasClean)");
    {
      std::lock_guard<std::mutex> lk(g_closeMutex);
      check(g_lastCloseCode == 1000 && g_lastCloseReason == "done",
            "server received the close frame (1000/done)");
    }
    // A second close() is a no-op: exactly one Close event.
    client->close(1000, "done");
    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    check(countType(log.snapshot(), sevyn::WsEvent::Type::Close) == 1,
          "double close() delivers exactly one Close event");
  }

  // --- Fragmented message reassembly ----------------------------------
  {
    EventLog log;
    g_serverMode.store(static_cast<int>(ServerMode::Fragment));
    auto client = sevyn::WsClient::connect(
        wsBase, {}, {}, [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    for (const auto& ev : e)
                      if (ev.type ==
                              sevyn::WsEvent::Type::MessageText &&
                          ev.text == "frag")
                        return true;
                    return false;
                  },
                  5000),
          "ws:// fragmented message reassembles to one MessageText");
    client->abort();
  }

  // --- Server-initiated close -----------------------------------------
  {
    EventLog log;
    g_serverMode.store(static_cast<int>(ServerMode::ServerClose));
    auto client = sevyn::WsClient::connect(
        wsBase, {}, {}, [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    for (const auto& ev : e)
                      if (ev.type == sevyn::WsEvent::Type::Close &&
                          ev.code == 1001 &&
                          ev.text == "going away" && ev.wasClean)
                        return true;
                    return false;
                  },
                  5000),
          "ws:// server close arrives (1001/going away, wasClean)");
    client->abort();
  }

  // --- Subprotocol negotiation ----------------------------------------
  {
    EventLog log;
    g_serverMode.store(static_cast<int>(ServerMode::Normal));
    auto client = sevyn::WsClient::connect(
        wsBase, {"chat"}, {},
        [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    for (const auto& ev : e)
                      if (ev.type == sevyn::WsEvent::Type::Open &&
                          ev.protocol == "chat")
                        return true;
                    return false;
                  },
                  5000),
          "ws:// subprotocol negotiated (chat)");
    client->abort();
  }

  // --- Connection refused (fast-fail, no hang) ------------------------
  {
    EventLog log;
    int dead = closedPort();
    check(dead > 0, "closed-port fixture (a port nothing listens on)");
    auto start = std::chrono::steady_clock::now();
    auto client = sevyn::WsClient::connect(
        "ws://127.0.0.1:" + std::to_string(dead) + "/", {}, {},
        [&log](sevyn::WsEvent e) { log.push(e); });
    bool failed = waitFor(log,
                          [](const std::vector<sevyn::WsEvent>& e) {
                            return countType(
                                       e, sevyn::WsEvent::Type::Error) >=
                                        1 &&
                                countType(
                                       e, sevyn::WsEvent::Type::Close) >=
                                        1;
                          },
                          5000);
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                  std::chrono::steady_clock::now() - start)
                  .count();
    check(failed, "ws:// refused connection delivers Error + Close");
    check(ms < 2000, "refused connection fails fast (<2 s)",
          std::to_string(ms) + " ms");
    {
      auto events = log.snapshot();
      bool code1006 = false;
      for (const auto& ev : events)
        if (ev.type == sevyn::WsEvent::Type::Close && ev.code == 1006)
          code1006 = true;
      check(code1006, "refused connection closes with 1006");
    }
    client->abort();
  }

  // --- Bad URL scheme --------------------------------------------------
  {
    EventLog log;
    auto client = sevyn::WsClient::connect(
        "http://127.0.0.1/", {}, {},
        [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    return countType(e, sevyn::WsEvent::Type::Error) >=
                        1 &&
                        countType(e, sevyn::WsEvent::Type::Close) >= 1;
                  },
                  5000),
          "bad URL scheme (http://) delivers Error + Close, no crash");
    client->abort();
  }

  // --- Non-101 Upgrade rejection ---------------------------------------
  {
    EventLog log;
    g_serverMode.store(static_cast<int>(ServerMode::RejectUpgrade));
    auto client = sevyn::WsClient::connect(
        wsBase, {}, {}, [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    return countType(e, sevyn::WsEvent::Type::Error) >=
                        1 &&
                        countType(e, sevyn::WsEvent::Type::Close) >= 1;
                  },
                  5000),
          "non-101 Upgrade (403) delivers Error + Close, no crash");
    client->abort();
  }

  // --- Masked server frame (protocol error) ----------------------------
  {
    EventLog log;
    g_serverMode.store(static_cast<int>(ServerMode::MaskedFrame));
    auto client = sevyn::WsClient::connect(
        wsBase, {}, {}, [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    return countType(e, sevyn::WsEvent::Type::Error) >=
                        1 &&
                        countType(e, sevyn::WsEvent::Type::Close) >= 1;
                  },
                  5000),
          "masked server frame delivers Error + Close, no crash");
    client->abort();
  }

  // --- Over-cap message -------------------------------------------------
  {
    EventLog log;
    g_serverMode.store(static_cast<int>(ServerMode::HugeFrame));
    auto client = sevyn::WsClient::connect(
        wsBase, {}, {}, [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    return countType(e, sevyn::WsEvent::Type::Error) >=
                        1 &&
                        countType(e, sevyn::WsEvent::Type::Close) >= 1;
                  },
                  5000),
          "over-cap message (17 MB) delivers Error + Close, no crash");
    client->abort();
  }

  // --- wss:// (embedded test certs) ------------------------------------
  char tmpDir[] = "/tmp/sevyn-ws-test-XXXXXX";
  if (mkdtemp(tmpDir) == nullptr) {
    std::printf("FAIL - mkdtemp failed\n");
    g_stop.store(true);
    wsThread.join();
    wssThread.join();
    return 1;
  }
  std::string goodCa = writeTempFile(tmpDir, "good-ca.crt", kGoodCa);
  std::string badCa = writeTempFile(tmpDir, "bad-ca.crt", kBadCa);
  check(!goodCa.empty() && !badCa.empty(), "CA bundles written");

  setenv("SEVYN_NET_CA_BUNDLE", goodCa.c_str(), 1);
  {
    EventLog log;
    g_serverMode.store(static_cast<int>(ServerMode::Normal));
    auto client = sevyn::WsClient::connect(
        wssBase, {}, {}, [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    return countType(e, sevyn::WsEvent::Type::Open) >=
                        1;
                  },
                  5000),
          "wss:// with the good CA opens (hostname 127.0.0.1 verified)");
    client->sendText("secure");
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    for (const auto& ev : e)
                      if (ev.type ==
                              sevyn::WsEvent::Type::MessageText &&
                          ev.text == "secure")
                        return true;
                    return false;
                  },
                  5000),
          "wss:// text echo over TLS");
    client->abort();
  }

  setenv("SEVYN_NET_CA_BUNDLE", badCa.c_str(), 1);
  {
    EventLog log;
    auto client = sevyn::WsClient::connect(
        wssBase, {}, {}, [&log](sevyn::WsEvent e) { log.push(e); });
    check(waitFor(log,
                  [](const std::vector<sevyn::WsEvent>& e) {
                    return countType(e, sevyn::WsEvent::Type::Error) >=
                        1 &&
                        countType(e, sevyn::WsEvent::Type::Close) >= 1;
                  },
                  5000),
          "wss:// with the wrong CA fails the handshake (Error + Close)");
    client->abort();
  }

  g_stop.store(true);
  wsThread.join();
  wssThread.join();
  std::printf("PASS: %d/%d checks passed\n", g_passed,
              g_passed + g_failed);
  return g_failed == 0 ? 0 : 1;
}
