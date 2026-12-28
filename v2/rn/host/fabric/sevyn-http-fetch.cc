// SevynOS v2 B2 — one HTTP(S) GET for the RN ImageManager (see
// sevyn-http-fetch.h). A compact C++ rendering of `sevyn net fetch`'s
// engine (v2/update/sevyn.c: net_parse_url, net_connect_with_timeout,
// net_tls_wrap, net_stream, net_exchange, net_resolve_redirect,
// net_do_request) — same verification, same redirect policy, GET-only
// (no POST body, no --header machinery, no file sink; the image
// loader needs none of it). Where the model matters, the code follows
// sevyn.c line for line; where sevyn.c is CLI-specific (the exec
// bridge's 64 KB cap, the headers JSON, the net_detail global), this
// file uses its own error string and a 32 MB image cap instead.
#include "sevyn-http-fetch.h"

#include <arpa/inet.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <openssl/err.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>

#include <cerrno>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <cstdlib>

namespace sevyn::fabric {

namespace {

constexpr const char* kCaBundleDefault =
    "/etc/ssl/certs/ca-certificates.crt";

// One parsed URL (mirrors sevyn.c's struct net_url).
struct Url {
  bool tls = false;
  std::string host;
  std::string port;
  std::string path;
};

std::string formatError(const char* fmt, ...) {
  char buf[512];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  return std::string(buf);
}

// Split scheme://host[:port][/path...]. IPv6 literals are refused
// (the daemon precedent; fetch URLs never use them).
bool parseUrl(const std::string& url, Url& out, std::string& error) {
  size_t schemeEnd = url.find("://");
  if (schemeEnd == std::string::npos) {
    error = formatError("invalid URL (no scheme): %.200s", url.c_str());
    return false;
  }
  std::string scheme = url.substr(0, schemeEnd);
  if (scheme == "https")
    out.tls = true;
  else if (scheme == "http")
    out.tls = false;
  else {
    error =
        formatError("unsupported URL scheme: %.200s", url.c_str());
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

bool isDefaultPort(const Url& u) {
  return (u.tls && u.port == "443") || (!u.tls && u.port == "80");
}

std::string hostport(const Url& u) {
  return u.host + (isDefaultPort(u) ? "" : ":" + u.port);
}

std::string origin(const Url& u) {
  return std::string(u.tls ? "https" : "http") + "://" + hostport(u);
}

bool isIpLiteral(const std::string& host) {
  struct in_addr a4;
  struct in6_addr a6;
  return inet_pton(AF_INET, host.c_str(), &a4) == 1 ||
      inet_pton(AF_INET6, host.c_str(), &a6) == 1;
}

// Connect with a timeout (mirrors net_connect_with_timeout):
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
      close(fd);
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
          close(fd);
          fd = -1;
          continue;
        }
      } else {
        lastErr = pr == 0 ? ETIMEDOUT : errno;
        close(fd);
        fd = -1;
        continue;
      }
    }
    if (rc != 0) {
      lastErr = errno;
      close(fd);
      fd = -1;
      continue;
    }
    // Connected: blocking again, with per-operation timeouts.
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
// staged CA bundle and failing closed on any error (mirrors
// net_tls_wrap). On success *ctxOut owns the context (free it after
// SSL_free).
SSL* tlsWrap(int fd, const Url& u, SSL_CTX** ctxOut,
             std::string& error) {
  SSL_CTX* ctx = SSL_CTX_new(TLS_client_method());
  if (!ctx) {
    error = "TLS setup failed";
    return nullptr;
  }
  SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, nullptr);
  if (SSL_CTX_load_verify_locations(ctx, fetchCaBundle(), nullptr) !=
      1) {
    error = formatError("cannot load CA bundle %s", fetchCaBundle());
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
  // Hostname verification, fail closed: the handshake fails unless
  // the certificate is valid for this host. No SNI for IP literals
  // (the name is an address, not a hostname).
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
    // A failed handshake can BE a verification failure: the verify
    // result is set even when the handshake aborts on the cert, so
    // report that precisely instead of the generic handshake error.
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

// Buffered read over (fd, ssl) — mirrors net_stream. fill() returns
// bytes available (>0), 0 on clean EOF, -1 on error.
struct Stream {
  int fd = -1;
  SSL* ssl = nullptr; // null for plain HTTP
  unsigned char buf[8192];
  size_t len = 0;
  size_t pos = 0;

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
    if (n == 0)
      return 0;
    len = static_cast<size_t>(n);
    pos = 0;
    return static_cast<int>(len);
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
        if (out.size() >= 16383) {
          // Line too long: consume the rest of the line so the
          // caller resumes at the next header line, not mid-line.
          for (;;) {
            int avail = fill();
            if (avail <= 0)
              return -2;
            bool done = false;
            while (pos < len) {
              if (buf[pos++] == '\n') {
                done = true;
                break;
              }
            }
            if (done)
              return -2;
          }
        }
        out.push_back(static_cast<char>(c));
      }
    }
  }

  bool writeAll(const void* data, size_t n) {
    const unsigned char* p = static_cast<const unsigned char*>(data);
    while (n > 0) {
      ssize_t w = 0;
      if (ssl)
        w = SSL_write(ssl, p, static_cast<int>(n));
      else
        w = write(fd, p, n);
      if (w <= 0)
        return false;
      p += static_cast<size_t>(w);
      n -= static_cast<size_t>(w);
    }
    return true;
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

// Append `n` bytes from the stream to `out`, enforcing the fetch cap.
// False when the cap is exceeded or the stream ends early.
bool appendCapped(Stream& st, std::vector<uint8_t>& out, size_t n,
                  std::string& error) {
  if (out.size() + n > kMaxFetchBytes) {
    error = "response over 32 MB";
    return false;
  }
  return st.readExact(out, n);
}

// Resolve a Location value against the fetched URL (absolute URL,
// absolute path, or relative path) — mirrors net_resolve_redirect.
bool resolveRedirect(const Url& u, const std::string& loc,
                     std::string& out, std::string& error) {
  if (loc.rfind("http://", 0) == 0 || loc.rfind("https://", 0) == 0) {
    if (loc.size() >= 4096) {
      error = "redirect URL too long";
      return false;
    }
    out = loc;
    return true;
  }
  std::string orig = origin(u);
  if (!loc.empty() && loc[0] == '/') {
    if (orig.size() + loc.size() >= 4096) {
      error = "redirect URL too long";
      return false;
    }
    out = orig + loc;
    return true;
  }
  // Relative to the current path's directory.
  size_t lastSlash = u.path.rfind('/');
  size_t dirLen = lastSlash == std::string::npos ? 1 : lastSlash + 1;
  if (orig.size() + dirLen + loc.size() >= 4096) {
    error = "redirect URL too long";
    return false;
  }
  out = orig + u.path.substr(0, dirLen) + loc;
  return true;
}

// One exchange on an open stream: send the GET, parse the status
// line + headers, follow one redirect (nextUrl set, return 1) or
// read the body into `out` (return 0). -1 on failure (error set).
// Mirrors net_exchange (GET-only, no headers JSON, no request body).
bool validHeader(const std::string& name, const std::string& value) {
  if (name.empty() || name.size() > 128 || value.size() > 8192)
    return false;
  for (char c : name) {
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
        (c >= '0' && c <= '9') || c == '-' || c == '_';
    if (!ok)
      return false;
  }
  for (char c : value)
    if (c == '\r' || c == '\n' || c == '\0')
      return false;
  std::string lower = name;
  for (char& c : lower)
    if (c >= 'A' && c <= 'Z')
      c = static_cast<char>(c + 32);
  // Hop-by-hop / framing headers are owned by this transport.
  return lower != "host" && lower != "content-length" &&
      lower != "connection" && lower != "transfer-encoding";
}

int exchange(
    Stream& st, const Url& u, std::vector<uint8_t>& out, long& status,
    std::string& nextUrl, std::string& error,
    const std::vector<std::pair<std::string, std::string>>& headers) {
  std::string head = "GET " + u.path + " HTTP/1.1\r\nHost: " +
      hostport(u) + "\r\n";
  bool hasAccept = false;
  for (const auto& h : headers) {
    if (!validHeader(h.first, h.second)) {
      error = "invalid request header";
      return -1;
    }
    std::string lower = h.first;
    for (char& c : lower)
      if (c >= 'A' && c <= 'Z')
        c = static_cast<char>(c + 32);
    if (lower == "accept")
      hasAccept = true;
    head += h.first + ": " + h.second + "\r\n";
  }
  if (!hasAccept)
    head += "Accept: image/*,*/*;q=0.8\r\n";
  head += "Connection: close\r\n\r\n";
  if (!st.writeAll(head.data(), head.size())) {
    error = formatError(
        "request failed: %s",
        errno != 0 ? strerror(errno) : "connection closed");
    return -1;
  }
  std::string line;
  int sr = st.readLine(line);
  if (sr == -2) {
    error = "HTTP response line too long";
    return -1;
  }
  if (sr != 0) {
    error = formatError("no response from %s", u.host.c_str());
    return -1;
  }
  long parsed = 0;
  if (std::sscanf(line.c_str(), "HTTP/%*d.%*d %ld", &parsed) != 1 &&
      std::sscanf(line.c_str(), "HTTP %ld", &parsed) != 1) {
    error = formatError("bad HTTP response: %.120s", line.c_str());
    return -1;
  }
  status = parsed;

  long contentLength = -1;
  bool chunked = false;
  std::string location;
  size_t headerBytes = 0;
  for (;;) {
    int hr = st.readLine(line);
    if (hr == -1) {
      error = "truncated HTTP headers";
      return -1;
    }
    if (hr == -2) {
      // Overlong header line. Only Content-Length,
      // Transfer-Encoding and Location matter here, so skip it and
      // keep parsing. Count a full buffer against the total-headers
      // cap so a flood of giant lines still trips it.
      headerBytes += 16384;
      if (headerBytes > 65536) {
        error = "HTTP headers too large";
        return -1;
      }
      continue;
    }
    headerBytes += line.size() + 2;
    if (headerBytes > 65536) {
      error = "HTTP headers too large";
      return -1;
    }
    if (line.empty())
      break;
    size_t colon = line.find(':');
    if (colon == std::string::npos)
      continue;
    if (headerIs(line, "Content-Length:")) {
      contentLength = std::strtol(line.c_str() + colon + 1, nullptr, 10);
      if (contentLength < 0)
        contentLength = -1;
    } else if (headerIs(line, "Transfer-Encoding:")) {
      std::string v = line.substr(colon + 1);
      for (char& c : v)
        if (c >= 'A' && c <= 'Z')
          c = static_cast<char>(c + 32);
      if (v.find("chunked") != std::string::npos)
        chunked = true;
    } else if (headerIs(line, "Location:")) {
      size_t v = colon + 1;
      while (v < line.size() && (line[v] == ' ' || line[v] == '\t'))
        v++;
      location = line.substr(v);
      if (location.size() >= 2048)
        location.resize(2047);
    }
  }

  if ((status == 301 || status == 302 || status == 303 ||
       status == 307 || status == 308) &&
      !location.empty()) {
    if (!resolveRedirect(u, location, nextUrl, error))
      return -1;
    return 1;
  }
  if ((status == 301 || status == 302 || status == 303 ||
       status == 307 || status == 308)) {
    error = formatError("redirect without Location (HTTP %ld)", status);
    return -1;
  }
  if (status != 200) {
    error = formatError("HTTP %ld", status);
    return -1;
  }

  if (chunked) {
    // Chunked body: <hex-size> [;extensions] CRLF <bytes> CRLF ... 0 CRLF CRLF.
    for (;;) {
      std::string sizeLine;
      if (st.readLine(sizeLine) != 0) {
        error = "truncated chunked body";
        return -1;
      }
      size_t semi = sizeLine.find(';');
      std::string hex =
          semi == std::string::npos ? sizeLine : sizeLine.substr(0, semi);
      long chunkSize = std::strtol(hex.c_str(), nullptr, 16);
      if (chunkSize < 0) {
        error = "bad chunk size";
        return -1;
      }
      if (chunkSize == 0) {
        // Trailer headers up to the blank line, then done.
        for (;;) {
          std::string trailer;
          if (st.readLine(trailer) != 0) {
            error = "truncated chunked body";
            return -1;
          }
          if (trailer.empty())
            break;
        }
        return 0;
      }
      if (!appendCapped(st, out, static_cast<size_t>(chunkSize), error))
        return -1;
      // The CRLF after the chunk.
      std::string crlf;
      if (st.readLine(crlf) != 0) {
        error = "truncated chunked body";
        return -1;
      }
    }
  }
  if (contentLength >= 0) {
    if (static_cast<unsigned long long>(contentLength) >
        kMaxFetchBytes) {
      error = "response over 32 MB";
      return -1;
    }
    if (!appendCapped(st, out, static_cast<size_t>(contentLength),
                      error))
      return -1;
    return 0;
  }
  // No length, not chunked: read to EOF (Connection: close).
  for (;;) {
    int avail = st.fill();
    if (avail < 0) {
      error = "read failed";
      return -1;
    }
    if (avail == 0)
      return 0;
    size_t take = st.len - st.pos;
    if (out.size() + take > kMaxFetchBytes) {
      error = "response over 32 MB";
      return -1;
    }
    out.insert(out.end(), st.buf + st.pos, st.buf + st.pos + take);
    st.pos = st.len;
  }
}

} // namespace

const char* fetchCaBundle() {
  const char* env = std::getenv("SEVYN_NET_CA_BUNDLE");
  return env != nullptr && env[0] != '\0' ? env : kCaBundleDefault;
}

bool fetchUrl(
    const std::string& url, std::vector<uint8_t>& out, long& status,
    std::string& error,
    const std::vector<std::pair<std::string, std::string>>& headers) {
  out.clear();
  status = 0;
  if (url.size() >= 4096) {
    error = formatError("URL too long: %.200s", url.c_str());
    return false;
  }
  std::string cur = url;
  auto activeHeaders = headers;
  for (int hop = 0; hop <= kMaxFetchRedirects; hop++) {
    Url u;
    if (!parseUrl(cur, u, error))
      return false;
    int fd = connectWithTimeout(u.host, u.port, kFetchConnectTimeoutS,
                                error);
    if (fd < 0)
      return false;
    SSL_CTX* ctx = nullptr;
    SSL* ssl = nullptr;
    if (u.tls) {
      ssl = tlsWrap(fd, u, &ctx, error);
      if (!ssl) {
        close(fd);
        return false;
      }
    }
    Stream st;
    st.fd = fd;
    st.ssl = ssl;
    std::string next;
    int rc = exchange(st, u, out, status, next, error, activeHeaders);
    if (ssl) {
      SSL_free(ssl);
      SSL_CTX_free(ctx);
    }
    close(fd);
    if (rc == 0)
      return true;
    if (rc == 1) {
      // Refuse an https->http downgrade, fail-closed.
      Url nu;
      std::string parseError;
      if (!parseUrl(next, nu, parseError)) {
        error = parseError;
        return false;
      }
      if (u.tls && !nu.tls) {
        error = formatError("refusing https-to-http redirect to %.200s",
                            next.c_str());
        return false;
      }
      if (nu.host != u.host) {
        // Never leak credentials to a different origin on redirect.
        std::vector<std::pair<std::string, std::string>> kept;
        for (const auto& h : activeHeaders) {
          std::string lower = h.first;
          for (char& c : lower)
            if (c >= 'A' && c <= 'Z')
              c = static_cast<char>(c + 32);
          if (lower != "authorization" && lower != "cookie")
            kept.push_back(h);
        }
        activeHeaders = std::move(kept);
      }
      cur = next;
      out.clear();
      continue;
    }
    return false;
  }
  error = formatError("too many redirects (over %d)", kMaxFetchRedirects);
  return false;
}

} // namespace sevyn::fabric
