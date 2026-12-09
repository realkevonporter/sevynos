// SevynOS v2 — a host WebSocket client (RFC 6455).
//
// Transport reuses `sevyn net fetch`'s verified model (v2/update/
// sevyn.c, reproduced by the B2 host fetch): staged CA bundle,
// SSL_VERIFY_PEER, SSL_set1_host + SNI, fail-closed. The TLS connect
// + wrap are reproduced here, not shared with the B2 fetch — that
// file lives on PR #413 (not in main yet); extracting a shared
// sevyn-tls-connect is a later cleanup.
//
// Threading: one reader thread per socket. It owns the fd + SSL*,
// does every socket read and write, and delivers events through the
// owner's callback (which must never touch the JS runtime — the host
// pushes events into the main-loop drain queue). send/close/abort
// only enqueue / shut down; the reader thread's poll() wakes on a
// pipe so a queued send never waits on the read loop. The JS thread
// never writes to the socket and never blocks on the network.
#include "sevyn-websocket.h"

#include <arpa/inet.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <unistd.h>

#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>

#include <cerrno>
#include <chrono>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <cstdlib>

namespace sevyn {

namespace {

constexpr const char* kCaBundleDefault =
    "/etc/ssl/certs/ca-certificates.crt";
constexpr const char* kWsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
constexpr int kConnectTimeoutS = 8;
constexpr int kIoTimeoutS = 15;
// A single message larger than this fails the connection (1009).
// Signaling is JSON-sized; 16 MB is far above any real frame here.
constexpr size_t kMaxMessageBytes = 16u << 20;
// Outbound frames queued past this are dropped (never block the
// caller); the cap is far above any signaling burst.
constexpr size_t kMaxSendQueuedBytes = 16u << 20;

const char* wsCaBundleImpl() {
  const char* env = std::getenv("SEVYN_NET_CA_BUNDLE");
  return env && *env ? env : kCaBundleDefault;
}

std::string formatError(const char* fmt, ...) {
  char buf[512];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  return std::string(buf);
}

// Random bytes: getrandom, then /dev/urandom, then rand() (last
// resort — masking only needs unpredictability from intermediaries,
// and getrandom works on every Linux the host runs on).
void randomBytes(uint8_t* out, size_t n) {
  size_t done = 0;
  while (done < n) {
    ssize_t r = getrandom(out + done, n - done, 0);
    if (r > 0) {
      done += static_cast<size_t>(r);
      continue;
    }
    break;
  }
  if (done < n) {
    FILE* fp = std::fopen("/dev/urandom", "rb");
    if (fp) {
      while (done < n) {
        size_t r = std::fread(out + done, 1, n - done, fp);
        if (r == 0)
          break;
        done += r;
      }
      std::fclose(fp);
    }
  }
  static bool seeded = false;
  if (!seeded) {
    std::srand(static_cast<unsigned>(
        std::chrono::steady_clock::now().time_since_epoch().count() ^
        (static_cast<unsigned>(getpid()) << 16)));
    seeded = true;
  }
  while (done < n)
    out[done++] = static_cast<uint8_t>(std::rand() & 0xff);
}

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

// The expected Sec-WebSocket-Accept for a client key (RFC 6455 §4.2.2).
std::string expectedAccept(const std::string& key) {
  std::string input = key + kWsGuid;
  unsigned char digest[EVP_MAX_MD_SIZE];
  unsigned int digestLen = 0;
  if (EVP_Digest(input.data(), input.size(), digest, &digestLen,
                 EVP_sha1(), nullptr) != 1)
    return "";
  return base64Encode(digest, digestLen);
}

// One parsed URL (mirrors the B2 fetch's Url, ws/wss schemes).
struct Url {
  bool tls = false;
  std::string host;
  std::string port;
  std::string path;  // includes the query string, if any
};

bool parseUrl(const std::string& url, Url& out, std::string& error) {
  size_t schemeEnd = url.find("://");
  if (schemeEnd == std::string::npos) {
    error = formatError("invalid URL (no scheme): %.200s", url.c_str());
    return false;
  }
  std::string scheme = url.substr(0, schemeEnd);
  if (scheme == "wss")
    out.tls = true;
  else if (scheme == "ws")
    out.tls = false;
  else {
    error = formatError("unsupported URL scheme: %.200s", url.c_str());
    return false;
  }
  std::string rest = url.substr(schemeEnd + 3);
  if (!rest.empty() && rest[0] == '[') {
    error = formatError("IPv6 URL literals are not supported: %.200s",
                        url.c_str());
    return false;
  }
  size_t slash = rest.find('/');
  std::string hostport =
      slash == std::string::npos ? rest : rest.substr(0, slash);
  size_t colon = hostport.find(':');
  out.host = colon == std::string::npos
      ? hostport
      : hostport.substr(0, colon);
  if (out.host.empty() || out.host.size() >= 256) {
    error = formatError("invalid URL host: %.200s", url.c_str());
    return false;
  }
  if (colon != std::string::npos) {
    out.port = hostport.substr(colon + 1);
    if (out.port.empty() || out.port.size() >= 8) {
      error = formatError("invalid URL port: %.200s", url.c_str());
      return false;
    }
    for (char c : out.port)
      if (c < '0' || c > '9') {
        error = formatError("invalid URL port: %.200s", url.c_str());
        return false;
      }
  } else {
    out.port = out.tls ? "443" : "80";
  }
  out.path = slash == std::string::npos ? "/" : rest.substr(slash);
  if (out.path.size() >= 2048) {
    error = formatError("URL path too long: %.200s", url.c_str());
    return false;
  }
  return true;
}

bool isIpLiteral(const std::string& host) {
  struct in_addr a4;
  struct in6_addr a6;
  return inet_pton(AF_INET, host.c_str(), &a4) == 1 ||
      inet_pton(AF_INET6, host.c_str(), &a6) == 1;
}

std::string hostport(const Url& u) {
  bool def = (u.tls && u.port == "443") || (!u.tls && u.port == "80");
  return u.host + (def ? "" : ":" + u.port);
}

// Connect with a timeout (mirrors the B2 connectWithTimeout):
// getaddrinfo, non-blocking connect + poll, then blocking with
// per-operation timeouts. Returns the fd or -1 (error set).
int connectWithTimeout(const std::string& host, const std::string& port,
                       int timeoutS, std::string& error) {
  struct addrinfo hints {};
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo* res = nullptr;
  int gai = getaddrinfo(host.c_str(), port.c_str(), &hints, &res);
  if (gai != 0) {
    error = formatError("cannot resolve host %s: %s", host.c_str(),
                        gai_strerror(gai));
    return -1;
  }
  int fd = -1;
  int lastErr = ECONNREFUSED;
  for (struct addrinfo* ai = res; ai; ai = ai->ai_next) {
    fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (fd < 0)
      continue;
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) {
      ::close(fd);
      fd = -1;
      continue;
    }
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    int rc = connect(fd, ai->ai_addr, ai->ai_addrlen);
    if (rc != 0 && errno == EINPROGRESS) {
      struct pollfd pfd {};
      pfd.fd = fd;
      pfd.events = POLLOUT;
      int pr = poll(&pfd, 1, timeoutS * 1000);
      if (pr > 0) {
        int soerr = 0;
        socklen_t sl = sizeof(soerr);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &soerr, &sl) == 0 &&
            soerr == 0) {
          rc = 0;
        } else {
          lastErr = soerr != 0 ? soerr : ECONNREFUSED;
          ::close(fd);
          fd = -1;
          continue;
        }
      } else {
        lastErr = pr == 0 ? ETIMEDOUT : errno;
        ::close(fd);
        fd = -1;
        continue;
      }
    }
    if (rc != 0) {
      lastErr = errno;
      ::close(fd);
      fd = -1;
      continue;
    }
    fcntl(fd, F_SETFL, flags);
    struct timeval tv {};
    tv.tv_sec = timeoutS;
    tv.tv_usec = 0;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    break;
  }
  freeaddrinfo(res);
  if (fd < 0) {
    if (lastErr == ETIMEDOUT)
      error = formatError("connect to %s:%s timed out", host.c_str(),
                          port.c_str());
    else
      error = formatError("connect to %s:%s failed: %s", host.c_str(),
                          port.c_str(), strerror(lastErr));
  }
  return fd;
}

// Wrap a connected socket in TLS, verifying the peer against the
// staged CA bundle and failing closed on any error (mirrors the B2
// tlsWrap). On success *ctxOut owns the context (free it after
// SSL_free).
SSL* tlsWrap(int fd, const Url& u, SSL_CTX** ctxOut,
             std::string& error) {
  SSL_CTX* ctx = SSL_CTX_new(TLS_client_method());
  if (!ctx) {
    error = "TLS setup failed";
    return nullptr;
  }
  SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, nullptr);
  if (SSL_CTX_load_verify_locations(ctx, wsCaBundleImpl(), nullptr) !=
      1) {
    error = formatError("cannot load CA bundle %s", wsCaBundleImpl());
    SSL_CTX_free(ctx);
    return nullptr;
  }
  SSL* ssl = SSL_new(ctx);
  if (!ssl) {
    error = "TLS setup failed";
    SSL_CTX_free(ctx);
    return nullptr;
  }
  SSL_set_fd(ssl, fd);
  if (SSL_set1_host(ssl, u.host.c_str()) != 1) {
    error = "TLS setup failed: hostname check";
    SSL_free(ssl);
    SSL_CTX_free(ctx);
    return nullptr;
  }
  if (!isIpLiteral(u.host) &&
      SSL_set_tlsext_host_name(ssl, u.host.c_str()) != 1) {
    error = "TLS setup failed: SNI";
    SSL_free(ssl);
    SSL_CTX_free(ctx);
    return nullptr;
  }
  if (SSL_connect(ssl) != 1) {
    long verify = SSL_get_verify_result(ssl);
    if (verify != X509_V_OK)
      error = formatError("TLS certificate verification failed: %s",
                          X509_verify_cert_error_string(verify));
    else
      error = "TLS handshake failed";
    SSL_free(ssl);
    SSL_CTX_free(ctx);
    return nullptr;
  }
  long verify = SSL_get_verify_result(ssl);
  if (verify != X509_V_OK) {
    error = formatError("TLS certificate verification failed: %s",
                        X509_verify_cert_error_string(verify));
    SSL_free(ssl);
    SSL_CTX_free(ctx);
    return nullptr;
  }
  *ctxOut = ctx;
  return ssl;
}

// Buffered read over (fd, ssl) — mirrors the B2 Stream.
// fill() returns already-buffered bytes without reading (the
// handshake's readLine/readExact rely on that: the response headers
// are already buffered, and a blocking read for "more" would stall
// the handshake waiting for bytes that are never coming). readMore()
// is the frame loop's read: it compacts unconsumed bytes to the
// front and reads into the free space, so a partial frame already
// buffered never blocks a new read (without the compaction, a
// partial frame + new data would spin: fill() returning the buffered
// count without reading). Both return bytes available (>0), 0 when
// the buffer is empty and the peer closed (EOF), -1 on error.
// eof_ is set when a read returns 0 — a partial frame buffered at
// EOF is truncated, not waiting.
struct Stream {
  int fd = -1;
  SSL* ssl = nullptr;  // null for plain ws://
  unsigned char buf[8192];
  size_t len = 0;
  size_t pos = 0;
  bool eof_ = false;

  int fill() {
    if (pos < len)
      return static_cast<int>(len - pos);
    ssize_t n = 0;
    if (ssl)
      n = SSL_read(ssl, buf, static_cast<int>(sizeof(buf)));
    else
      n = read(fd, buf, sizeof(buf));
    if (n < 0)
      return -1;
    if (n == 0) {
      eof_ = true;
      return 0;
    }
    len = static_cast<size_t>(n);
    pos = 0;
    return static_cast<int>(len);
  }

  int readMore() {
    if (pos > 0 && pos < len) {
      memmove(buf, buf + pos, len - pos);
      len -= pos;
      pos = 0;
    } else if (pos >= len) {
      len = 0;
      pos = 0;
    }
    if (len < sizeof(buf) && !eof_) {
      ssize_t n = 0;
      if (ssl)
        n = SSL_read(ssl, buf + len,
                     static_cast<int>(sizeof(buf) - len));
      else
        n = read(fd, buf + len, sizeof(buf) - len);
      if (n < 0)
        return -1;
      if (n == 0)
        eof_ = true;
      else
        len += static_cast<size_t>(n);
    }
    return static_cast<int>(len - pos);
  }

  bool writeAll(const void* data, size_t n) {
    const unsigned char* p = static_cast<const unsigned char*>(data);
    while (n > 0) {
      ssize_t w = 0;
      if (ssl)
        w = SSL_write(ssl, p, static_cast<int>(n));
      else
        // MSG_NOSIGNAL: a write to a closed socket returns EPIPE
        // instead of killing the process with SIGPIPE (the host
        // also ignores SIGPIPE in main(), but the client must not
        // depend on the process's disposition).
        w = send(fd, p, n, MSG_NOSIGNAL);
      if (w <= 0)
        return false;
      p += static_cast<size_t>(w);
      n -= static_cast<size_t>(w);
    }
    return true;
  }

  // Read one \r\n- or \n-terminated line (without the terminator).
  // 0 = ok, -1 = EOF/error, -2 = line too long.
  int readLine(std::string& out) {
    out.clear();
    for (;;) {
      int avail = fill();
      if (avail < 0)
        return -1;
      if (avail == 0)
        return out.empty() ? -1 : 0;
      while (pos < len) {
        unsigned char c = buf[pos++];
        if (c == '\n') {
          if (!out.empty() && out.back() == '\r')
            out.pop_back();
          return 0;
        }
        if (out.size() >= 16383)
          return -2;
        out.push_back(static_cast<char>(c));
      }
    }
  }

  // Read exactly n bytes into `out` (false on EOF/error).
  bool readExact(std::vector<uint8_t>& out, size_t n) {
    while (n > 0) {
      int avail = fill();
      if (avail <= 0)
        return false;
      size_t take = std::min(n, len - pos);
      out.insert(out.end(), buf + pos, buf + pos + take);
      pos += take;
      n -= take;
    }
    return true;
  }
};

// Case-insensitive header-name match ("Name: value" line).
bool headerIs(const std::string& line, const char* name) {
  size_t n = std::strlen(name);
  if (line.size() < n)
    return false;
  for (size_t i = 0; i < n; i++) {
    char a = line[i];
    char b = name[i];
    if (a >= 'A' && a <= 'Z')
      a = static_cast<char>(a + 32);
    if (b >= 'A' && b <= 'Z')
      b = static_cast<char>(b + 32);
    if (a != b)
      return false;
  }
  return true;
}

// The value after "Name:" (leading whitespace stripped).
std::string headerValue(const std::string& line) {
  size_t colon = line.find(':');
  if (colon == std::string::npos)
    return "";
  size_t i = colon + 1;
  while (i < line.size() && (line[i] == ' ' || line[i] == '\t'))
    i++;
  std::string v = line.substr(i);
  while (!v.empty() && (v.back() == ' ' || v.back() == '\t' ||
                        v.back() == '\r'))
    v.pop_back();
  return v;
}

// Lowercase a header value for token comparison.
std::string lowerOf(const std::string& s) {
  std::string out = s;
  for (char& c : out)
    if (c >= 'A' && c <= 'Z')
      c = static_cast<char>(c + 32);
  return out;
}

// One parsed frame header (payload not included).
struct FrameHeader {
  bool fin = false;
  uint8_t opcode = 0;
  bool masked = false;
  uint64_t length = 0;
  size_t headerLen = 0;  // bytes consumed from the buffer
};

// Peek a frame header from the buffered bytes (no consumption).
// Returns 1 = complete header in `out`, 0 = need more bytes,
// -1 = malformed.
int peekFrameHeader(const unsigned char* p, size_t avail,
                    FrameHeader& out) {
  if (avail < 2)
    return 0;
  uint8_t b0 = p[0];
  uint8_t b1 = p[1];
  if (b0 & 0x70)  // RSV1/2/3 set without an extension negotiated
    return -1;
  out.fin = (b0 & 0x80) != 0;
  out.opcode = b0 & 0x0f;
  out.masked = (b1 & 0x80) != 0;
  uint64_t len = b1 & 0x7f;
  size_t need = 2;
  if (len == 126) {
    if (avail < 4)
      return 0;
    len = (static_cast<uint64_t>(p[2]) << 8) | p[3];
    need = 4;
  } else if (len == 127) {
    if (avail < 10)
      return 0;
    len = 0;
    for (int i = 0; i < 8; i++)
      len = (len << 8) | p[2 + i];
    need = 10;
  }
  if (out.masked)
    need += 4;
  if (avail < need)
    return 0;
  out.length = len;
  out.headerLen = need;
  return 1;
}

}  // namespace

const char* wsCaBundle() { return wsCaBundleImpl(); }

std::shared_ptr<WsClient> WsClient::connect(
    const std::string& url,
    const std::vector<std::string>& protocols,
    const std::vector<std::pair<std::string, std::string>>& headers,
    EventCallback onEvent) {
  auto client = std::shared_ptr<WsClient>(
      new WsClient(url, protocols, headers, std::move(onEvent)));
  client->thread_ = std::thread([client]() { client->run(); });
  return client;
}

WsClient::WsClient(std::string url,
                   std::vector<std::string> protocols,
                   std::vector<std::pair<std::string, std::string>> headers,
                   EventCallback onEvent)
    : url_(std::move(url)),
      protocols_(std::move(protocols)),
      headers_(std::move(headers)),
      onEvent_(std::move(onEvent)) {
  if (pipe(wakePipe_) != 0) {
    wakePipe_[0] = -1;
    wakePipe_[1] = -1;
  } else {
    // Non-blocking both ends: the reader's drainWakePipe must
    // terminate when the pipe is empty (a blocking read would stall
    // the reader forever after the one wake byte — the bug the
    // first test run caught: poll() woke but drainSendQueue never
    // ran), and a send from the JS thread must never block on a
    // full pipe (a queued byte already means the reader is awake).
    int flags = fcntl(wakePipe_[0], F_GETFL, 0);
    if (flags >= 0)
      fcntl(wakePipe_[0], F_SETFL, flags | O_NONBLOCK);
    flags = fcntl(wakePipe_[1], F_GETFL, 0);
    if (flags >= 0)
      fcntl(wakePipe_[1], F_SETFL, flags | O_NONBLOCK);
  }
}

WsClient::~WsClient() {
  abort();
  if (thread_.joinable()) {
    // The destructor never runs on the reader thread (the thread
    // holds no shared_ptr to this), but guard anyway: joining the
    // current thread terminates the process.
    if (std::this_thread::get_id() == thread_.get_id())
      thread_.detach();
    else
      thread_.join();
  }
  if (wakePipe_[0] >= 0)
    ::close(wakePipe_[0]);
  if (wakePipe_[1] >= 0)
    ::close(wakePipe_[1]);
}

void WsClient::post(WsEvent event) {
  // At most one Error and one Close, and nothing after the Close —
  // but the Error + Close pair must both be delivered (a failure is
  // Error followed by Close(1006)). A single shared flag here dropped
  // the Close after the Error, so failure tests never saw it.
  if (closePosted_.load())
    return;
  if (event.type == WsEvent::Type::Error) {
    if (errorPosted_.exchange(true))
      return;
  } else if (event.type == WsEvent::Type::Close) {
    closePosted_.store(true);
  }
  if (onEvent_)
    onEvent_(std::move(event));
}

void WsClient::shutdownSocket() {
  int fd = fd_.load();
  if (fd >= 0)
    shutdown(fd, SHUT_RDWR);
  if (wakePipe_[1] >= 0) {
    // Wake the reader thread's poll() (one byte; the pipe is
    // drained by the reader — a full pipe just means it is
    // already awake).
    const char c = 'x';
    ssize_t written = write(wakePipe_[1], &c, 1);
    (void)written;  // a full pipe just means the reader is awake
  }
}

void WsClient::abort() {
  if (stopRequested_.exchange(true))
    return;
  shutdownSocket();
}

bool WsClient::enqueueFrame(uint8_t opcode, const uint8_t* data,
                            size_t size, bool fin) {
  if (stopRequested_.load())
    return false;
  {
    std::lock_guard<std::mutex> lk(sendMutex_);
    if (sendQueuedBytes_ + size > kMaxSendQueuedBytes)
      return false;
    std::vector<uint8_t> payload;
    if (size > 0 && data != nullptr)
      payload.assign(data, data + size);
    sendQueue_.push_back({static_cast<uint8_t>(opcode | (fin ? 0x80 : 0)),
                          std::move(payload)});
    sendQueuedBytes_ += size;
  }
  if (wakePipe_[1] >= 0) {
    const char c = 'x';
    ssize_t written = write(wakePipe_[1], &c, 1);
    (void)written;  // a full pipe just means the reader is awake
  }
  return true;
}

void WsClient::sendText(const std::string& text) {
  enqueueFrame(0x1, reinterpret_cast<const uint8_t*>(text.data()),
               text.size(), true);
}

void WsClient::sendBinary(const uint8_t* data, size_t size) {
  enqueueFrame(0x2, data, size, true);
}

void WsClient::sendPing() { enqueueFrame(0x9, nullptr, 0, true); }

void WsClient::close(uint16_t code, const std::string& reason) {
  if (stopRequested_.load() || closeRequested_.exchange(true))
    return;
  // The close frame payload is the code (network order) + reason.
  std::vector<uint8_t> payload;
  payload.push_back(static_cast<uint8_t>((code >> 8) & 0xff));
  payload.push_back(static_cast<uint8_t>(code & 0xff));
  std::string r = reason.substr(0, 123);  // control payload <= 125
  payload.insert(payload.end(), r.begin(), r.end());
  {
    std::lock_guard<std::mutex> lk(sendMutex_);
    // A close frame replaces anything still queued: nothing after
    // it may be sent.
    sendQueue_.clear();
    sendQueuedBytes_ = 0;
    sendQueue_.push_back({0x88, std::move(payload)});
    sendQueuedBytes_ = 0;
  }
  // Mark closing: the reader thread sends the frame, waits up to
  // 1 s for the echo, then closes TCP. stopRequested_ is NOT set
  // here — abort() owns it — so the reader keeps running for the
  // echo wait. The close frame itself is the terminal queued item.
  if (wakePipe_[1] >= 0) {
    const char c = 'x';
    ssize_t written = write(wakePipe_[1], &c, 1);
    (void)written;  // a full pipe just means the reader is awake
  }
}

size_t WsClient::bufferedAmount() const {
  std::lock_guard<std::mutex> lk(sendMutex_);
  return sendQueuedBytes_;
}

// Write one frame to the stream, masked (clients MUST mask, RFC 6455
// §5.3). `firstByte` already carries FIN + opcode.
bool writeFrame(Stream& st, uint8_t firstByte,
                const std::vector<uint8_t>& payload) {
  std::vector<uint8_t> header;
  header.push_back(firstByte);
  size_t n = payload.size();
  if (n < 126) {
    header.push_back(static_cast<uint8_t>(0x80 | n));
  } else if (n <= 0xffff) {
    header.push_back(static_cast<uint8_t>(0x80 | 126));
    header.push_back(static_cast<uint8_t>((n >> 8) & 0xff));
    header.push_back(static_cast<uint8_t>(n & 0xff));
  } else {
    header.push_back(static_cast<uint8_t>(0x80 | 127));
    for (int i = 7; i >= 0; i--)
      header.push_back(
          static_cast<uint8_t>((n >> (8 * i)) & 0xff));
  }
  uint8_t mask[4];
  randomBytes(mask, sizeof(mask));
  header.insert(header.end(), mask, mask + 4);
  if (!st.writeAll(header.data(), header.size()))
    return false;
  if (n == 0)
    return true;
  // Mask the payload in chunks (never allocate a masked copy of a
  // large message).
  std::vector<uint8_t> chunk(8192);
  size_t off = 0;
  while (off < n) {
    size_t take = std::min(chunk.size(), n - off);
    for (size_t i = 0; i < take; i++)
      chunk[i] = payload[off + i] ^ mask[(off + i) % 4];
    if (!st.writeAll(chunk.data(), take))
      return false;
    off += take;
  }
  return true;
}

void WsClient::run() {
  auto fail = [this](const std::string& message) {
    WsEvent err;
    err.type = WsEvent::Type::Error;
    err.text = message;
    post(err);
    WsEvent close;
    close.type = WsEvent::Type::Close;
    close.code = 1006;
    close.text = message;
    close.wasClean = false;
    post(close);
  };

  Url u;
  std::string error;
  if (!parseUrl(url_, u, error)) {
    fail(error);
    return;
  }

  int fd = connectWithTimeout(u.host, u.port, kConnectTimeoutS, error);
  if (fd < 0) {
    fail(error);
    return;
  }
  fd_.store(fd);

  SSL_CTX* ctx = nullptr;
  SSL* ssl = nullptr;
  if (u.tls) {
    ssl = tlsWrap(fd, u, &ctx, error);
    if (!ssl) {
      fail(error);
      ::close(fd);
      fd_.store(-1);
      return;
    }
  }

  Stream st;
  st.fd = fd;
  st.ssl = ssl;

  // --- HTTP Upgrade -------------------------------------------------
  uint8_t keyBytes[16];
  randomBytes(keyBytes, sizeof(keyBytes));
  std::string key = base64Encode(keyBytes, sizeof(keyBytes));
  std::string request = "GET " + u.path + " HTTP/1.1\r\n";
  request += "Host: " + hostport(u) + "\r\n";
  request += "Upgrade: websocket\r\n";
  request += "Connection: Upgrade\r\n";
  request += "Sec-WebSocket-Key: " + key + "\r\n";
  request += "Sec-WebSocket-Version: 13\r\n";
  if (!protocols_.empty()) {
    request += "Sec-WebSocket-Protocol: ";
    for (size_t i = 0; i < protocols_.size(); i++) {
      if (i > 0)
        request += ", ";
      request += protocols_[i];
    }
    request += "\r\n";
  }
  for (const auto& h : headers_)
    request += h.first + ": " + h.second + "\r\n";
  request += "\r\n";
  if (!st.writeAll(request.data(), request.size())) {
    fail("WebSocket upgrade request failed");
    if (ssl)
      SSL_free(ssl);
    if (ctx)
      SSL_CTX_free(ctx);
    ::close(fd);
    fd_.store(-1);
    return;
  }

  std::string line;
  if (st.readLine(line) != 0) {
    fail("WebSocket upgrade response unreadable");
    if (ssl)
      SSL_free(ssl);
    if (ctx)
      SSL_CTX_free(ctx);
    ::close(fd);
    fd_.store(-1);
    return;
  }
  // Status line: "HTTP/1.1 101 Switching Protocols".
  if (line.find(" 101 ") == std::string::npos &&
      line.rfind("HTTP/1.1 101", 0) != 0 &&
      line.rfind("HTTP/1.0 101", 0) != 0) {
    fail("WebSocket upgrade rejected: " + line.substr(0, 120));
    if (ssl)
      SSL_free(ssl);
    if (ctx)
      SSL_CTX_free(ctx);
    ::close(fd);
    fd_.store(-1);
    return;
  }
  std::string accept;
  std::string upgrade;
  std::string acceptedProtocol;
  bool sawHeaders = false;
  for (;;) {
    int rc = st.readLine(line);
    if (rc != 0) {
      fail("WebSocket upgrade headers unreadable");
      if (ssl)
        SSL_free(ssl);
      if (ctx)
        SSL_CTX_free(ctx);
      ::close(fd);
      fd_.store(-1);
      return;
    }
    if (line.empty()) {
      sawHeaders = true;
      break;
    }
    if (headerIs(line, "Sec-WebSocket-Accept"))
      accept = headerValue(line);
    else if (headerIs(line, "Upgrade"))
      upgrade = headerValue(line);
    else if (headerIs(line, "Sec-WebSocket-Protocol"))
      acceptedProtocol = headerValue(line);
  }
  if (!sawHeaders || lowerOf(upgrade).find("websocket") ==
                         std::string::npos ||
      accept != expectedAccept(key)) {
    fail("WebSocket upgrade validation failed");
    if (ssl)
      SSL_free(ssl);
    if (ctx)
      SSL_CTX_free(ctx);
    ::close(fd);
    fd_.store(-1);
    return;
  }
  if (!acceptedProtocol.empty()) {
    bool offered = false;
    for (const std::string& p : protocols_)
      if (p == acceptedProtocol)
        offered = true;
    if (!offered) {
      fail("WebSocket server accepted an unoffered subprotocol");
      if (ssl)
        SSL_free(ssl);
      if (ctx)
        SSL_CTX_free(ctx);
      ::close(fd);
      fd_.store(-1);
      return;
    }
  }

  WsEvent open;
  open.type = WsEvent::Type::Open;
  open.protocol = acceptedProtocol;
  post(open);

  // --- Frame loop ---------------------------------------------------
  // The reader thread polls on {socket, wakePipe}. A queued send
  // wakes it through the pipe; a close() enqueues the close frame
  // and the loop then waits up to 1 s for the peer's echo.
  bool closeSent = false;
  bool closeEchoWait = false;
  auto closeDeadline = std::chrono::steady_clock::now();
  // Best-effort close frame with `code` (RFC 6455 §7.1.7: a peer
  // that detects a protocol error sends 1002, a too-big message
  // sends 1009, then closes TCP). The Close event still reports
  // 1006 — the handshake did not complete.
  auto sendCloseCode = [&](uint16_t code) {
    std::vector<uint8_t> payload = {
        static_cast<uint8_t>((code >> 8) & 0xff),
        static_cast<uint8_t>(code & 0xff)};
    (void)writeFrame(st, 0x88, payload);
  };
  std::vector<uint8_t> fragBuf;
  uint8_t fragOpcode = 0;
  bool inFragment = false;

  auto drainSendQueue = [&]() -> bool {
    // Returns false when the socket write fails.
    std::vector<std::pair<uint8_t, std::vector<uint8_t>>> out;
    {
      std::lock_guard<std::mutex> lk(sendMutex_);
      out.swap(sendQueue_);
      sendQueuedBytes_ = 0;
    }
    for (auto& frame : out) {
      if (!writeFrame(st, frame.first, frame.second))
        return false;
      if ((frame.first & 0x0f) == 0x8) {
        closeSent = true;
        closeEchoWait = true;
        closeDeadline = std::chrono::steady_clock::now() +
            std::chrono::seconds(1);
      }
    }
    return true;
  };

  // Drain the wake pipe (one byte per wake; the pipe may hold
  // several — read them all so the next poll sleeps properly).
  auto drainWakePipe = [&]() {
    if (wakePipe_[0] < 0)
      return;
    char buf[64];
    for (;;) {
      ssize_t n = read(wakePipe_[0], buf, sizeof(buf));
      if (n <= 0)
        return;
    }
  };

  bool done = false;
  while (!done) {
    if (stopRequested_.load()) {
      // abort(): hard close, no close frame, no Close event beyond
      // what was already posted (a GC finalizer must not surface
      // events for a dead socket).
      break;
    }
    // --- Parse one complete frame from the buffer, if available. ---
    // Never reads the socket here: fill() blocks, and a blocking
    // read would stall the send queue — a send queued while the
    // reader waits for a frame would never go out (the bug the
    // first test run caught: Open arrived but no echo ever left).
    // The socket is only read after poll() says it is readable (or
    // to confirm EOF on HUP/ERR), in the wait step below.
    bool parsedOne = false;
    if (st.pos < st.len) {
      FrameHeader hdr;
      int pr = peekFrameHeader(st.buf + st.pos, st.len - st.pos, hdr);
      if (pr < 0) {
        // Malformed frame (RSV set, or a bad length).
        sendCloseCode(1002);
        fail("WebSocket protocol error: malformed frame");
        done = true;
      } else if (pr == 1) {
        if (hdr.masked) {
          // A server MUST NOT mask (RFC 6455 §5.1).
          sendCloseCode(1002);
          fail("WebSocket protocol error: masked server frame");
          done = true;
        } else if ((hdr.opcode & 0x08) != 0 &&
                   (!hdr.fin || hdr.length > 125)) {
          // Control frame: unfragmented, payload <= 125.
          sendCloseCode(1002);
          fail("WebSocket protocol error: bad control frame");
          done = true;
        } else if (hdr.length > kMaxMessageBytes &&
                   (hdr.opcode & 0x08) == 0) {
          // Over-cap data frame: send 1009, then fail with
          // Error + Close(1006) like every other failure.
          sendCloseCode(1009);
          fail("WebSocket message exceeds 16 MB");
          done = true;
        } else if (st.len - st.pos <
                   hdr.headerLen + static_cast<size_t>(hdr.length)) {
          // Need more bytes. At EOF the frame is truncated, not
          // waiting — fail instead of spinning on poll() (EOF is
          // always "readable").
          if (st.eof_) {
            fail("WebSocket connection closed by peer");
            done = true;
          }
          // Otherwise fall through to the wait step.
        } else {
          // Consume the header + payload.
          st.pos += hdr.headerLen;
          std::vector<uint8_t> payload;
          if (hdr.length > 0) {
            payload.assign(st.buf + st.pos,
                           st.buf + st.pos + hdr.length);
            st.pos += hdr.length;
          }
          parsedOne = true;
          uint8_t op = hdr.opcode;
          if (op == 0x9) {  // ping → pong with the same payload
            std::vector<uint8_t> pong = payload;
            if (!writeFrame(st, 0x8a, pong)) {
              fail("WebSocket connection lost");
              done = true;
            }
          } else if (op == 0xa) {
            // pong → ignored
          } else if (op == 0x8) {  // close
            int code = 1005;
            std::string reason;
            if (payload.size() >= 2) {
              code = (payload[0] << 8) | payload[1];
              if (payload.size() > 2)
                reason.assign(
                    reinterpret_cast<const char*>(payload.data() + 2),
                    payload.size() - 2);
            }
            if (!closeSent) {
              // Echo the close frame (RFC 6455 §5.5.1), then TCP
              // close below. The echo is best-effort: the peer may
              // already be gone.
              std::vector<uint8_t> echo = payload;
              (void)writeFrame(st, 0x88, echo);
            }
            WsEvent close;
            close.type = WsEvent::Type::Close;
            close.code = code;
            close.text = reason;
            close.wasClean = true;
            post(close);
            done = true;
          } else if (op == 0x0 || op == 0x1 || op == 0x2) {
            if (op != 0x0 && inFragment) {
              sendCloseCode(1002);
              fail("WebSocket protocol error: new message inside "
                   "fragment");
              done = true;
            } else if (op == 0x0 && !inFragment) {
              sendCloseCode(1002);
              fail("WebSocket protocol error: stray continuation "
                   "frame");
              done = true;
            } else {
              if (op != 0x0) {
                fragOpcode = op;
                fragBuf = payload;
                inFragment = !hdr.fin;
              } else {
                fragBuf.insert(fragBuf.end(), payload.begin(),
                               payload.end());
                inFragment = !hdr.fin;
              }
              if (!inFragment) {
                WsEvent msg;
                if (fragOpcode == 0x1) {
                  msg.type = WsEvent::Type::MessageText;
                  msg.text.assign(
                      reinterpret_cast<const char*>(fragBuf.data()),
                      fragBuf.size());
                } else {
                  msg.type = WsEvent::Type::MessageBinary;
                  msg.data = fragBuf;
                }
                fragBuf.clear();
                post(msg);
              }
            }
          } else {
            // Unknown opcode: protocol error.
            sendCloseCode(1002);
            fail("WebSocket protocol error: unknown opcode");
            done = true;
          }
        }
      }
      // pr == 0: need more bytes for the header. At EOF the frame
      // is truncated — fail instead of spinning (see above).
      if (pr == 0 && st.eof_) {
        fail("WebSocket connection closed by peer");
        done = true;
      }
      // Otherwise fall through to the wait step.
    }
    if (done)
      break;
    if (parsedOne)
      continue;  // more frames may already be buffered
    // --- No complete frame buffered: write queued sends, then wait.
    if (!drainSendQueue()) {
      fail("WebSocket connection lost");
      break;
    }
    // Wait for socket data / a wakeup (or the close-echo deadline).
    // On readable, fill() once — poll said data is there, so it
    // returns promptly — and loop back to parse it. On HUP/ERR,
    // fill() once to confirm EOF (0) or pick up a final frame.
    int timeoutMs = -1;
    if (closeEchoWait) {
      auto now = std::chrono::steady_clock::now();
      if (now >= closeDeadline) {
        WsEvent close;
        close.type = WsEvent::Type::Close;
        close.code = 1006;
        close.text = "close handshake incomplete";
        close.wasClean = false;
        post(close);
        break;
      }
      timeoutMs = static_cast<int>(
          std::chrono::duration_cast<std::chrono::milliseconds>(
              closeDeadline - now)
              .count());
    }
    struct pollfd pfds[2];
    pfds[0].fd = fd;
    pfds[0].events = POLLIN;
    pfds[0].revents = 0;
    pfds[1].fd = wakePipe_[0];
    pfds[1].events = POLLIN;
    pfds[1].revents = 0;
    int pr = poll(pfds, wakePipe_[0] >= 0 ? 2 : 1, timeoutMs);
    if (pr < 0) {
      if (errno == EINTR)
        continue;
      fail("WebSocket connection lost");
      break;
    }
    if (pr == 0)
      continue;  // only the close-echo deadline can time out; the
                 // loop top re-checks it
    if ((pfds[1].revents & POLLIN) != 0)
      drainWakePipe();
    if ((pfds[0].revents & POLLIN) != 0 ||
        (pfds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) != 0) {
      // readMore(), not fill(): fill() returns buffered bytes
      // without reading, so a partial frame would never grow.
      int avail = st.readMore();
      if (avail < 0) {
        fail("WebSocket connection lost");
        break;
      }
      if (avail == 0) {
        if (closeEchoWait) {
          // The peer closed TCP without echoing: abnormal closure,
          // no Error — the Close event carries the reason.
          WsEvent close;
          close.type = WsEvent::Type::Close;
          close.code = 1006;
          close.text = "close handshake incomplete";
          close.wasClean = false;
          post(close);
        } else {
          // Clean EOF without a close frame: abnormal closure.
          fail("WebSocket connection closed by peer");
        }
        break;
      }
      // Bytes buffered — loop back to parse them.
    }
  }

  if (ssl)
    SSL_free(ssl);
  if (ctx)
    SSL_CTX_free(ctx);
  ::close(fd);
  fd_.store(-1);
}

}  // namespace sevyn
