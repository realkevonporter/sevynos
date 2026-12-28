// SevynOS v2 B2 — standalone test for sevyn-http-fetch.
//
// Usage: test-http-fetch <fixture-png>
// Starts loopback HTTP + TLS servers serving the fixture, exercises
// fetchUrl (200, redirect, chunked, 404, non-image, connection
// refused, over-cap, TLS good/wrong-CA/wrong-host), and asserts
// decodeImageBytes on the fetched bytes matches decoding the fixture
// file directly. No external network — every server is 127.0.0.1.
// Exit 0 = all checks pass.
//
// The TLS fixtures are embedded test-only certs (a CA + a server
// cert with SAN IP:127.0.0.1, plus a second CA that did not sign the
// server cert). The server key is TEST-ONLY (self-signed, 127.0.0.1
// only) — never used in production. Generated with openssl; see
// NOTES.md for the commands.
#include <arpa/inet.h>
#include <csignal>
#include <netdb.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <openssl/bio.h>
#include <openssl/err.h>
#include <openssl/ssl.h>

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

#include "fabric/sevyn-http-fetch.h"
#include "image-decode.h"

#include "test-certs.inc"

namespace {

int failures = 0;
int checks = 0;

void check(bool ok, const std::string& name, const std::string& detail = "") {
  checks++;
  if (ok) {
    std::printf("ok - %s\n", name.c_str());
  } else {
    failures++;
    std::printf("FAIL - %s%s%s\n", name.c_str(),
                detail.empty() ? "" : ": ", detail.c_str());
  }
}

std::vector<uint8_t> readFile(const std::string& path) {
  FILE* fp = std::fopen(path.c_str(), "rb");
  if (!fp)
    return {};
  std::vector<uint8_t> bytes;
  uint8_t chunk[65536];
  size_t n = 0;
  while ((n = std::fread(chunk, 1, sizeof(chunk), fp)) > 0)
    bytes.insert(bytes.end(), chunk, chunk + n);
  std::fclose(fp);
  return bytes;
}

// --- loopback servers -------------------------------------------------

std::atomic<bool> g_stop{false};
std::vector<uint8_t> g_fixture;
std::string g_lastRequest;

bool writeAllFd(int fd, const void* data, size_t n) {
  const unsigned char* p = static_cast<const unsigned char*>(data);
  while (n > 0) {
    ssize_t w = write(fd, p, n);
    if (w <= 0)
      return false;
    p += static_cast<size_t>(w);
    n -= static_cast<size_t>(w);
  }
  return true;
}

bool writeAllSsl(SSL* ssl, const void* data, size_t n) {
  const unsigned char* p = static_cast<const unsigned char*>(data);
  while (n > 0) {
    int w = SSL_write(ssl, p, static_cast<int>(n));
    if (w <= 0)
      return false;
    p += static_cast<size_t>(w);
    n -= static_cast<size_t>(w);
  }
  return true;
}

// Read until \r\n\r\n (or EOF/error). Returns the request line's path.
std::string readRequestPath(int fd, SSL* ssl) {
  std::string req;
  char buf[4096];
  while (req.find("\r\n\r\n") == std::string::npos) {
    ssize_t n = 0;
    if (ssl)
      n = SSL_read(ssl, buf, static_cast<int>(sizeof(buf)));
    else
      n = read(fd, buf, sizeof(buf));
    if (n <= 0)
      return "";
    req.append(buf, static_cast<size_t>(n));
    if (req.size() > 65536)
      return "";
  }
  g_lastRequest = req;
  // "GET /path HTTP/1.1"
  size_t sp1 = req.find(' ');
  if (sp1 == std::string::npos)
    return "";
  size_t sp2 = req.find(' ', sp1 + 1);
  if (sp2 == std::string::npos)
    return "";
  return req.substr(sp1 + 1, sp2 - sp1 - 1);
}

bool sendHeaders(int fd, SSL* ssl, const void* data, size_t n) {
  if (ssl)
    return writeAllSsl(ssl, data, n);
  return writeAllFd(fd, data, n);
}

bool sendBody(int fd, SSL* ssl, const void* data, size_t n) {
  if (ssl)
    return writeAllSsl(ssl, data, n);
  return writeAllFd(fd, data, n);
}

bool sendStr(int fd, SSL* ssl, const char* s) {
  return sendBody(fd, ssl, s, std::strlen(s));
}

// Serve one connection. `tls` selects the plain/TLS writer (the
// caller wraps the fd in SSL when tls is true).
void serveConnection(int fd, SSL* ssl) {
  std::string path = readRequestPath(fd, ssl);
  auto send = [&](const std::string& headers, const uint8_t* body,
                  size_t bodyLen) {
    sendHeaders(fd, ssl, headers.data(), headers.size());
    if (body != nullptr && bodyLen > 0)
      sendBody(fd, ssl, body, bodyLen);
  };
  if (path == "/needs-auth") {
    if (g_lastRequest.find("Authorization: Bearer test-token") ==
        std::string::npos) {
      send("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n"
           "Connection: close\r\n\r\n",
           nullptr, 0);
      return;
    }
    char head[256];
    std::snprintf(head, sizeof(head),
                  "HTTP/1.1 200 OK\r\nContent-Length: %zu\r\n"
                  "Content-Type: image/png\r\nConnection: close\r\n\r\n",
                  g_fixture.size());
    send(head, g_fixture.data(), g_fixture.size());
  } else if (path == "/remote.png") {
    char head[256];
    std::snprintf(head, sizeof(head),
                  "HTTP/1.1 200 OK\r\nContent-Length: %zu\r\n"
                  "Content-Type: image/png\r\nConnection: close\r\n\r\n",
                  g_fixture.size());
    send(head, g_fixture.data(), g_fixture.size());
  } else if (path == "/redirect") {
    send("HTTP/1.1 302 Found\r\nLocation: /remote.png\r\n"
         "Content-Length: 0\r\nConnection: close\r\n\r\n",
         nullptr, 0);
  } else if (path == "/chunked") {
    sendStr(fd, ssl,
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n"
            "Content-Type: image/png\r\nConnection: close\r\n\r\n");
    // Two chunks + terminator.
    size_t half = g_fixture.size() / 2;
    char sizeLine[32];
    std::snprintf(sizeLine, sizeof(sizeLine), "%zx\r\n", half);
    sendBody(fd, ssl, sizeLine, std::strlen(sizeLine));
    sendBody(fd, ssl, g_fixture.data(), half);
    sendBody(fd, ssl, "\r\n", 2);
    std::snprintf(sizeLine, sizeof(sizeLine), "%zx\r\n",
                  g_fixture.size() - half);
    sendBody(fd, ssl, sizeLine, std::strlen(sizeLine));
    sendBody(fd, ssl, g_fixture.data() + half, g_fixture.size() - half);
    sendBody(fd, ssl, "\r\n0\r\n\r\n", 7);
  } else if (path == "/big-length") {
    // A Content-Length over the fetch cap: the client must fail
    // without reading the body. Send headers only, then close.
    send("HTTP/1.1 200 OK\r\nContent-Length: 40000000\r\n"
         "Content-Type: image/png\r\nConnection: close\r\n\r\n",
         nullptr, 0);
  } else if (path == "/flood") {
    // A chunked body over the fetch cap: the client must fail
    // mid-stream (streaming cap, not just the Content-Length
    // guard). Send 64 KB chunks until 33 MB or the client goes away.
    sendStr(fd, ssl,
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n"
            "Content-Type: image/png\r\nConnection: close\r\n\r\n");
    std::vector<uint8_t> chunk(65536, 0x41);
    size_t sent = 0;
    while (sent < 33u * 1024u * 1024u) {
      char sizeLine[32];
      std::snprintf(sizeLine, sizeof(sizeLine), "%zx\r\n", chunk.size());
      if (!sendBody(fd, ssl, sizeLine, std::strlen(sizeLine)))
        break;
      if (!sendBody(fd, ssl, chunk.data(), chunk.size()))
        break;
      if (!sendBody(fd, ssl, "\r\n", 2))
        break;
      sent += chunk.size();
    }
  } else if (path == "/text") {
    const char* body = "hello";
    send("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n"
         "Content-Type: text/plain\r\nConnection: close\r\n\r\n",
         reinterpret_cast<const uint8_t*>(body), 5);
  } else {
    send("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n"
         "Connection: close\r\n\r\n",
         nullptr, 0);
  }
}

int listenLoopback() {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0)
    return -1;
  int one = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  struct sockaddr_in addr {};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  if (bind(fd, reinterpret_cast<struct sockaddr*>(&addr),
           sizeof(addr)) != 0) {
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
  struct sockaddr_in addr {};
  socklen_t len = sizeof(addr);
  if (getsockname(fd, reinterpret_cast<struct sockaddr*>(&addr), &len) !=
      0)
    return -1;
  return ntohs(addr.sin_port);
}

void runPlainServer(std::atomic<int>& portOut) {
  int listenFd = listenLoopback();
  if (listenFd < 0) {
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
    serveConnection(conn, nullptr);
    close(conn);
  }
  close(listenFd);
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
      PEM_read_bio_PrivateKey(keyBio, &key, nullptr, nullptr) == nullptr) {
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

void runTlsServer(std::atomic<int>& portOut) {
  SSL_CTX* ctx = makeTlsServerCtx();
  if (!ctx) {
    portOut.store(-1);
    return;
  }
  int listenFd = listenLoopback();
  if (listenFd < 0) {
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
    SSL* ssl = SSL_new(ctx);
    if (!ssl) {
      close(conn);
      continue;
    }
    SSL_set_fd(ssl, conn);
    if (SSL_accept(ssl) == 1)
      serveConnection(conn, ssl);
    SSL_free(ssl);
    close(conn);
  }
  close(listenFd);
  SSL_CTX_free(ctx);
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

} // namespace

int main(int argc, char** argv) {
  // A client disconnect mid-response (the over-cap tests) must not
  // kill the test process with SIGPIPE.
  std::signal(SIGPIPE, SIG_IGN);
  if (argc < 2) {
    std::printf("usage: test-http-fetch <fixture-png>\n");
    return 2;
  }
  g_fixture = readFile(argv[1]);
  if (g_fixture.empty()) {
    std::printf("FAIL - fixture not found: %s\n", argv[1]);
    return 2;
  }
  sevyn::DecodedImage direct;
  if (!sevyn::decodeImageFile(argv[1], direct)) {
    std::printf("FAIL - fixture does not decode: %s\n", argv[1]);
    return 2;
  }

  std::atomic<int> httpPort{0};
  std::atomic<int> tlsPort{0};
  std::thread httpThread(runPlainServer, std::ref(httpPort));
  std::thread tlsThread(runTlsServer, std::ref(tlsPort));
  auto waitPort = [](std::atomic<int>& p) {
    for (int i = 0; i < 100 && p.load() == 0; i++)
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    return p.load();
  };
  int http = waitPort(httpPort);
  int tls = waitPort(tlsPort);
  check(http > 0, "loopback HTTP server started");
  check(tls > 0, "loopback TLS server started");
  if (http <= 0 || tls <= 0) {
    g_stop.store(true);
    httpThread.join();
    tlsThread.join();
    return 1;
  }
  std::string httpBase =
      "http://127.0.0.1:" + std::to_string(http);
  std::string tlsBase =
      "https://127.0.0.1:" + std::to_string(tls);

  std::vector<uint8_t> out;
  long status = 0;
  std::string error;

  // --- plain HTTP ---------------------------------------------------
  bool ok = sevyn::fabric::fetchUrl(httpBase + "/remote.png", out,
                                    status, error);
  check(ok && status == 200 && out == g_fixture,
        "http fetch 200, bytes identical to fixture", error);
  sevyn::DecodedImage fetched;
  bool decoded = sevyn::decodeImageBytes(out.data(), out.size(), fetched);
  check(decoded && fetched.w == direct.w && fetched.h == direct.h,
        "fetched bytes decode to the fixture dimensions");

  out.clear();
  ok = sevyn::fabric::fetchUrl(httpBase + "/redirect", out, status,
                               error);
  check(ok && status == 200 && out == g_fixture,
        "302 redirect followed to the PNG", error);

  out.clear();
  ok = sevyn::fabric::fetchUrl(httpBase + "/needs-auth", out, status,
                               error);
  check(!ok && status == 401, "header-gated image 401 without headers",
        error);
  out.clear();
  ok = sevyn::fabric::fetchUrl(
      httpBase + "/needs-auth", out, status, error,
      {{"Authorization", "Bearer test-token"}, {"X-Test", "1"}});
  check(ok && status == 200 && out == g_fixture &&
            g_lastRequest.find("X-Test: 1") != std::string::npos,
        "caller headers reach the server", error);
  out.clear();
  ok = sevyn::fabric::fetchUrl(httpBase + "/remote.png", out, status,
                               error, {{"Bad Header", "x"}});
  check(!ok && error.find("header") != std::string::npos,
        "invalid header name rejected before send", error);
  out.clear();
  ok = sevyn::fabric::fetchUrl(httpBase + "/remote.png", out, status,
                               error,
                               {{"X-Test", "a\r\nInjected: 1"}});
  check(!ok && error.find("header") != std::string::npos,
        "CRLF header value rejected before send", error);

  out.clear();
  ok = sevyn::fabric::fetchUrl(httpBase + "/chunked", out, status,
                               error);
  check(ok && status == 200 && out == g_fixture,
        "chunked body decoded", error);

  out.clear();
  ok = sevyn::fabric::fetchUrl(httpBase + "/notfound", out, status,
                               error);
  check(!ok && status == 404 && error.find("404") != std::string::npos,
        "404 fails cleanly with the status", error);

  out.clear();
  ok = sevyn::fabric::fetchUrl(httpBase + "/text", out, status, error);
  check(ok && status == 200 && out.size() == 5,
        "non-image bytes fetch 200 (decode is the caller's gate)",
        error);
  check(!sevyn::decodeImageBytes(out.data(), out.size(), fetched),
        "non-image bytes fail decode");

  auto t0 = std::chrono::steady_clock::now();
  out.clear();
  ok = sevyn::fabric::fetchUrl("http://127.0.0.1:1/", out, status,
                               error);
  auto dt = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - t0)
                .count();
  check(!ok && status == 0 && dt < 10000,
        "connection refused fails fast (no hang)", error);

  out.clear();
  ok = sevyn::fabric::fetchUrl("notaurl", out, status, error);
  check(!ok, "URL without a scheme fails");
  out.clear();
  ok = sevyn::fabric::fetchUrl("ftp://example.com/x", out, status,
                               error);
  check(!ok, "unsupported scheme fails");

  out.clear();
  ok = sevyn::fabric::fetchUrl(httpBase + "/big-length", out, status,
                               error);
  check(!ok && error.find("32 MB") != std::string::npos,
        "Content-Length over the cap fails without reading", error);

  out.clear();
  ok = sevyn::fabric::fetchUrl(httpBase + "/flood", out, status, error);
  check(!ok && error.find("32 MB") != std::string::npos,
        "chunked body over the cap fails mid-stream", error);

  // --- TLS (embedded test certs) ------------------------------------
  char tmpDir[] = "/tmp/sevyn-fetch-test-XXXXXX";
  if (mkdtemp(tmpDir) == nullptr) {
    std::printf("FAIL - mkdtemp failed\n");
    g_stop.store(true);
    httpThread.join();
    tlsThread.join();
    return 1;
  }
  std::string goodCa =
      writeTempFile(tmpDir, "good-ca.crt", kGoodCa);
  std::string badCa = writeTempFile(tmpDir, "bad-ca.crt", kBadCa);
  check(!goodCa.empty() && !badCa.empty(), "CA bundles written");

  setenv("SEVYN_NET_CA_BUNDLE", goodCa.c_str(), 1);
  out.clear();
  ok = sevyn::fabric::fetchUrl(tlsBase + "/remote.png", out, status,
                               error);
  check(ok && status == 200 && out == g_fixture,
        "https fetch with the good CA succeeds", error);

  setenv("SEVYN_NET_CA_BUNDLE", badCa.c_str(), 1);
  out.clear();
  ok = sevyn::fabric::fetchUrl(tlsBase + "/remote.png", out, status,
                               error);
  check(!ok && error.find("TLS") != std::string::npos,
        "https fetch with the wrong CA fails the handshake", error);

  setenv("SEVYN_NET_CA_BUNDLE", goodCa.c_str(), 1);
  out.clear();
  ok = sevyn::fabric::fetchUrl(
      "https://localhost:" + std::to_string(tls) + "/remote.png", out,
      status, error);
  check(!ok && error.find("TLS") != std::string::npos,
        "https fetch to localhost fails hostname verification "
        "(IP-only SAN)",
        error);
  unsetenv("SEVYN_NET_CA_BUNDLE");

  g_stop.store(true);
  httpThread.join();
  tlsThread.join();
  std::printf("%s: %d/%d checks passed\n",
              failures == 0 ? "PASS" : "FAIL", checks - failures, checks);
  return failures == 0 ? 0 : 1;
}
