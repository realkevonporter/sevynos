#!/usr/bin/env python3
"""Host-side tests for the TLS transport in `sevyn net fetch` /
`sevyn net download` (v2/update/sevyn.c).

Builds the CLI with the host gcc (links -lssl -lcrypto), then drives
it against tiny local HTTP + TLS mock servers (openssl-generated CA
+ server certs, SAN IP:127.0.0.1; the CA bundle path via the
SEVYN_NET_CA_BUNDLE test hook). No QEMU, no Genesis, no live stack
— the on-device proof (Store fetches the catalog over HTTPS from
store.sevynOS.org) is owed after the nightly, not here.

Coverage:
- plain HTTP fetch: 200 JSON reply shape ("<status>\\n<headers-json>
  \\n<body>"), 404 returned as a bare status with exit 0 (the caller
  decides), POST with --data percent-decoded;
- chunked transfer-encoding is decoded, not printed raw;
- redirects followed (absolute URL, absolute path, relative path),
  redirect loop fails with "too many redirects";
- http->https upgrade followed; https->http downgrade refused;
- over-64 KB bodies fail loudly (exit 1, "response over 64 KB"),
  both Content-Length and chunked — no silent truncation;
- HTTPS: good CA succeeds (hostname verified against the cert SAN),
  untrusted CA fails the handshake, wrong host (localhost vs an
  IP-only SAN) fails verification, missing CA bundle fails closed;
- download: http + https + chunked + redirect to a file, receipt
  shape ("ok bytes=<n> sha256=<hex> path=<path>"), sha256 matches,
  parent dir created when missing, no temp file left behind;
  404 / untrusted-cert downloads fail with no file and no partial;
- staged transport: stage-append/stage-read/stage-clear base64
  chunks, fetch --data-stage/--out-stage exact binary (NUL,
  >64 KiB both ways), stage-read-file, bad stage id refused;
- usage errors: fetch without --method, download without --out,
  unsupported scheme; help lists the download verb.

Run: python3 v2/update/test-net-tls.py
Exit 0 = all checks pass.
"""
import base64
import hashlib
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEVYN_C = HERE / "sevyn.c"

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


def run(binary, args, extra_env=None, timeout=60):
    env = dict(os.environ)
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [str(binary)] + args, capture_output=True,
        text=True, timeout=timeout, env=env)


CATALOG = {"version": 1, "updated": "2026-12-06",
           "apps": [{"id": "files", "name": "Files", "version": "1.0"}]}
CATALOG_BYTES = json.dumps(CATALOG).encode()
BIG = b"x" * 70000


class MockStore(BaseHTTPRequestHandler):
    """Tiny mock store/catalog server (plain HTTP and TLS alike)."""
    protocol_version = "HTTP/1.1"
    plain_port = 0
    tls_port = 0

    def _send(self, status, data, ctype="application/json",
              extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if data:
            self.wfile.write(data)

    def _send_chunked(self, status, data):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        mid = len(data) // 2
        for chunk in (data[:mid], data[mid:]):
            self.wfile.write(b"%x\r\n" % len(chunk))
            self.wfile.write(chunk)
            self.wfile.write(b"\r\n")
        self.wfile.write(b"0\r\n\r\n")

    def _redir(self, location):
        self.send_response(301)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if self.path == "/catalog.json":
            self._send(200, CATALOG_BYTES)
        elif self.path == "/chunked":
            self._send_chunked(200, CATALOG_BYTES)
        elif self.path == "/redir":
            self._redir("/catalog.json")
        elif self.path == "/redir-abs":
            self._redir(f"http://127.0.0.1:{MockStore.plain_port}"
                        "/catalog.json")
        elif self.path == "/redir-rel":
            self._redir("catalog.json")
        elif self.path == "/redir-loop":
            self._redir("/redir-loop")
        elif self.path == "/redir-to-https":
            self._redir(f"https://127.0.0.1:{MockStore.tls_port}"
                        "/catalog.json")
        elif self.path == "/redir-downgrade":
            self._redir(f"http://127.0.0.1:{MockStore.plain_port}"
                        "/catalog.json")
        elif self.path == "/notfound":
            self._send(404, b'{"error":"no such app"}')
        elif self.path == "/big":
            self._send(200, BIG, ctype="application/octet-stream")
        elif self.path == "/big-chunked":
            self._send_chunked(200, BIG)
        elif self.path == "/big-bin":
            self._send(200, bytes((i * 7) % 256 for i in range(150000)),
                       ctype="application/octet-stream")
        else:
            self._send(404, b"{}")

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(n) if n else b""
        if self.path == "/echo-bin":
            self._send(200, body, ctype="application/octet-stream")
        elif self.path == "/echo":
            self._send(200, json.dumps(
                {"method": "POST", "body": body.decode()}).encode())
        else:
            self._send(404, b"{}")

    def log_message(self, *a):
        pass


def start_mock(tls_cert=None, tls_key=None):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), MockStore)
    if tls_cert:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(str(tls_cert), str(tls_key))
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, srv.server_address[1]


def make_tls_certs(tag, tmp):
    """CA + server cert (SAN IP:127.0.0.1) via the openssl CLI."""
    d = tmp / f"tls-{tag}"
    d.mkdir()

    def run_openssl(*args):
        r = subprocess.run(["openssl", *args], capture_output=True,
                           text=True)
        assert r.returncode == 0, \
            f"openssl {' '.join(args[:2])} failed: {r.stderr}"

    run_openssl("req", "-x509", "-newkey", "rsa:2048",
                "-keyout", str(d / "ca.key"), "-out", str(d / "ca.crt"),
                "-days", "2", "-nodes", "-subj", "/CN=sevyn-test-ca")
    run_openssl("req", "-newkey", "rsa:2048",
                "-keyout", str(d / "server.key"),
                "-out", str(d / "server.csr"), "-nodes",
                "-subj", "/CN=127.0.0.1")
    (d / "san.cnf").write_text("subjectAltName=IP:127.0.0.1\n")
    run_openssl("x509", "-req", "-in", str(d / "server.csr"),
                "-CA", str(d / "ca.crt"), "-CAkey", str(d / "ca.key"),
                "-CAcreateserial", "-out", str(d / "server.crt"),
                "-days", "2", "-extfile", str(d / "san.cnf"))
    return d / "ca.crt", d / "server.crt", d / "server.key"


def body_json(out):
    """Parsed body JSON, or None when the reply/body is unparseable
    (a raw chunked body, a truncated body, an error page)."""
    try:
        return json.loads(parse_reply(out)[2])
    except Exception:
        return None


def parse_reply(out):
    """Split a fetch reply into (status, headers dict, body)."""
    status_s, rest = out.split("\n", 1)
    headers_s, body = rest.split("\n", 1)
    return int(status_s), json.loads(headers_s), body


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-net-tls-test-"))
    binary = tmp / "sevyn"
    # gcc writes its temp files under TMPDIR; point it at the test's
    # own temp dir so the build works even where /tmp is small/full
    # (the sandbox's /tmp is a 512 MB tmpfs).
    build_env = dict(os.environ)
    build_env["TMPDIR"] = str(tmp)
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(binary),
         str(SEVYN_C), "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True, env=build_env)
    check("sevyn.c compiles clean", build.returncode == 0, build.stderr)
    check("sevyn.c compiles warning-free", build.stderr.strip() == "",
          build.stderr[:500])
    if build.returncode != 0:
        print("FAILURES:", FAILURES)
        return 1
    assert shutil.which("openssl"), "openssl missing (test needs it)"

    ca_crt, srv_crt, srv_key = make_tls_certs("good", tmp)
    bad_ca, bad_crt, bad_key = make_tls_certs("bad", tmp)
    plain, plain_port = start_mock()
    MockStore.plain_port = plain_port
    tls, tls_port = start_mock(srv_crt, srv_key)
    MockStore.tls_port = tls_port
    bad_tls, bad_port = start_mock(bad_crt, bad_key)
    http = f"http://127.0.0.1:{plain_port}"
    https = f"https://127.0.0.1:{tls_port}"
    env_tls = {"SEVYN_NET_CA_BUNDLE": str(ca_crt)}

    # --- plain HTTP fetch -------------------------------------------
    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{http}/catalog.json"])
    check("http fetch: exit 0", r.returncode == 0, r.stderr)
    status, headers, body = parse_reply(r.stdout)
    check("http fetch: status 200", status == 200, r.stdout[:80])
    check("http fetch: headers json has content-type",
          headers.get("content-type") == "application/json", str(headers))
    check("http fetch: body is the catalog JSON",
          json.loads(body) == CATALOG, body[:80])

    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{http}/notfound"])
    check("http fetch: 404 is a bare status with exit 0",
          r.returncode == 0 and r.stdout.startswith("404\n"),
          f"rc={r.returncode} out={r.stdout[:60]!r}")

    r = run(binary, ["net", "fetch", "--method", "POST",
                     f"{http}/echo", "--data", "hello%20world"])
    check("http fetch: POST echoes the percent-decoded body",
          r.returncode == 0 and
          body_json(r.stdout) ==
          {"method": "POST", "body": "hello world"},
          f"rc={r.returncode} out={r.stdout[:120]!r} err={r.stderr[:120]}")

    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{http}/chunked"])
    check("http fetch: chunked body is decoded, not raw",
          r.returncode == 0 and
          body_json(r.stdout) == CATALOG and
          "\r\n" not in parse_reply(r.stdout)[2],
          f"rc={r.returncode} out={r.stdout[:120]!r} err={r.stderr[:120]}")

    # --- redirects ---------------------------------------------------
    for name, path in (("absolute path", "/redir"),
                       ("absolute URL", "/redir-abs"),
                       ("relative path", "/redir-rel")):
        r = run(binary, ["net", "fetch", "--method", "GET",
                         f"{http}{path}"])
        ok = r.returncode == 0
        if ok:
            ok = body_json(r.stdout) == CATALOG
        check(f"http fetch: {name} redirect followed", ok,
              f"rc={r.returncode} out={r.stdout[:80]!r} "
              f"err={r.stderr[:120]}")

    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{http}/redir-loop"])
    check("http fetch: redirect loop fails loudly",
          r.returncode == 1 and "too many redirects" in r.stderr,
          f"rc={r.returncode} err={r.stderr[:120]}")

    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{http}/redir-to-https"], extra_env=env_tls)
    check("http fetch: http->https upgrade followed",
          r.returncode == 0 and
          body_json(r.stdout) == CATALOG,
          f"rc={r.returncode} out={r.stdout[:80]!r} err={r.stderr[:120]}")

    # --- over-cap: fail loudly, never silently truncate ------------
    for name, path in (("content-length", "/big"),
                       ("chunked", "/big-chunked")):
        r = run(binary, ["net", "fetch", "--method", "GET",
                         f"{http}{path}"])
        check(f"http fetch: over-64 KB {name} body fails loudly",
              r.returncode == 1 and "response over 64 KB" in r.stderr
              and r.stdout == "",
              f"rc={r.returncode} out={len(r.stdout)}B "
              f"err={r.stderr[:120]}")

    # --- HTTPS fetch -------------------------------------------------
    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{https}/catalog.json"], extra_env=env_tls)
    check("https fetch: good CA succeeds",
          r.returncode == 0 and
          body_json(r.stdout) == CATALOG,
          f"rc={r.returncode} out={r.stdout[:80]!r} err={r.stderr[:120]}")

    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{https}/chunked"], extra_env=env_tls)
    check("https fetch: chunked over TLS is decoded",
          r.returncode == 0 and
          body_json(r.stdout) == CATALOG,
          f"rc={r.returncode} out={r.stdout[:80]!r} err={r.stderr[:120]}")

    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{https}/redir"], extra_env=env_tls)
    check("https fetch: redirect followed",
          r.returncode == 0 and
          body_json(r.stdout) == CATALOG,
          f"rc={r.returncode} out={r.stdout[:80]!r} err={r.stderr[:120]}")

    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{https}/redir-downgrade"], extra_env=env_tls)
    check("https fetch: https->http downgrade refused",
          r.returncode == 1 and
          "refusing https-to-http redirect" in r.stderr,
          f"rc={r.returncode} err={r.stderr[:160]}")

    bad_https = f"https://127.0.0.1:{bad_port}/catalog.json"
    r = run(binary, ["net", "fetch", "--method", "GET", bad_https],
            extra_env=env_tls)
    check("https fetch: untrusted CA fails the handshake",
          r.returncode == 1 and
          "TLS certificate verification failed" in r.stderr,
          f"rc={r.returncode} err={r.stderr[:160]}")

    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"https://localhost:{tls_port}/catalog.json"],
            extra_env=env_tls)
    check("https fetch: wrong host fails verification",
          r.returncode == 1 and
          "TLS certificate verification failed" in r.stderr,
          f"rc={r.returncode} err={r.stderr[:160]}")

    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{https}/catalog.json"],
            extra_env={"SEVYN_NET_CA_BUNDLE": str(tmp / "no-such.crt")})
    check("https fetch: missing CA bundle fails closed",
          r.returncode == 1 and "cannot load CA bundle" in r.stderr,
          f"rc={r.returncode} err={r.stderr[:160]}")

    # --- download ----------------------------------------------------
    dl_dir = tmp / "store-downloads"
    dest = dl_dir / "catalog.json"
    r = run(binary, ["net", "download", "--method", "GET",
                     f"{http}/catalog.json", "--out", str(dest)])
    m = re.fullmatch(r"ok bytes=(\d+) sha256=([0-9a-f]{64}) path=(.+)\n",
                     r.stdout)
    check("download http: receipt shape",
          r.returncode == 0 and m is not None,
          f"rc={r.returncode} out={r.stdout!r} err={r.stderr[:120]}")
    if m:
        check("download http: file bytes + sha256 match",
              dest.read_bytes() == CATALOG_BYTES and
              int(m.group(1)) == len(CATALOG_BYTES) and
              m.group(2) ==
              hashlib.sha256(CATALOG_BYTES).hexdigest() and
              m.group(3) == str(dest),
              f"bytes={dest.stat().st_size if dest.exists() else '-'}")
    check("download http: parent dir created, no temp left",
          dl_dir.is_dir() and
          list(dl_dir.glob("*.tmp-*")) == [],
          str(list(dl_dir.iterdir())))

    dest2 = tmp / "dl2" / "bundle.sevyn"
    r = run(binary, ["net", "download", "--method", "GET",
                     f"{https}/chunked", "--out", str(dest2)],
            extra_env=env_tls)
    check("download https chunked: receipt + bytes",
          r.returncode == 0 and dest2.read_bytes() == CATALOG_BYTES,
          f"rc={r.returncode} out={r.stdout!r} err={r.stderr[:120]}")

    dest3 = tmp / "dl3" / "catalog.json"
    r = run(binary, ["net", "download", "--method", "GET",
                     f"{http}/redir", "--out", str(dest3)])
    check("download: redirect followed",
          r.returncode == 0 and dest3.read_bytes() == CATALOG_BYTES,
          f"rc={r.returncode} out={r.stdout!r} err={r.stderr[:120]}")

    dest4 = tmp / "dl4" / "nope.json"
    r = run(binary, ["net", "download", "--method", "GET",
                     f"{http}/notfound", "--out", str(dest4)])
    check("download: 404 fails with no file and no partial",
          r.returncode == 1 and "HTTP 404" in r.stderr and
          not dest4.exists() and
          list((tmp / "dl4").glob("*.tmp-*")) == [],
          f"rc={r.returncode} err={r.stderr[:120]} "
          f"files={list((tmp / 'dl4').iterdir()) if (tmp / 'dl4').exists() else '-'}")

    dest5 = tmp / "dl5" / "bad.json"
    r = run(binary, ["net", "download", "--method", "GET", bad_https,
                     "--out", str(dest5)], extra_env=env_tls)
    check("download: untrusted cert fails with no file",
          r.returncode == 1 and
          "TLS certificate verification failed" in r.stderr and
          not dest5.exists(),
          f"rc={r.returncode} err={r.stderr[:160]}")


    # --- staged-file transport (exact binary, >64 KiB) ---------------
    stage_env = {"SEVYN_NET_STAGE_DIR": str(tmp / "stage")}
    payload = bytes((i * 13) % 256 for i in range(200000))  # NULs incl.
    ok = True
    for off in range(0, len(payload), 24576):
        chunk = base64.b64encode(payload[off:off + 24576]).decode()
        r = run(binary, ["net", "stage-append", "req-1", chunk],
                extra_env=stage_env)
        ok = ok and r.returncode == 0
    check("stage: append chunks ok", ok)
    r = run(binary, ["net", "fetch", "--method", "POST",
                     f"{http}/echo-bin", "--data-stage", "req-1",
                     "--out-stage", "resp-1"], extra_env=stage_env)
    check("stage: fetch --data-stage/--out-stage exit 0 + receipt",
          r.returncode == 0 and r.stdout.startswith("200\n") and
          "bytes=200000" in r.stdout,
          f"rc={r.returncode} out={r.stdout[:160]} err={r.stderr[:160]}")
    got = b""
    total = None
    while total is None or len(got) < total:
        r = run(binary, ["net", "stage-read", "resp-1",
                         str(len(got)), "32768"], extra_env=stage_env)
        head, _, b64 = r.stdout.partition("\n")
        total = int(head.split("=")[1])
        got += base64.b64decode(b64.strip())
    check("stage: echoed binary exact (NUL, 200 KB)", got == payload)
    r = run(binary, ["net", "fetch", "--method", "GET",
                     f"{http}/big-bin", "--out-stage", "resp-2"],
            extra_env=stage_env)
    staged_file = tmp / "stage" / "resp-2.bin"
    check("stage: big binary response staged exact",
          r.returncode == 0 and staged_file.exists() and
          staged_file.read_bytes() ==
          bytes((i * 7) % 256 for i in range(150000)),
          f"rc={r.returncode} err={r.stderr[:160]}")
    src = tmp / "photo.jpg"
    src.write_bytes(b"\xff\xd8\x00\x01" * 10000)
    import urllib.parse
    r = run(binary, ["net", "stage-read-file",
                     urllib.parse.quote(str(src), safe=""), "0", "32768"],
            extra_env=stage_env)
    head, _, b64 = r.stdout.partition("\n")
    check("stage: stage-read-file exact chunk + total",
          r.returncode == 0 and head == "bytes=40000" and
          base64.b64decode(b64.strip()) == src.read_bytes()[:32768],
          f"rc={r.returncode} head={head} err={r.stderr[:120]}")
    r = run(binary, ["net", "stage-clear", "resp-1"], extra_env=stage_env)
    check("stage: clear removes staged file",
          r.returncode == 0 and not (tmp / "stage" / "resp-1.bin").exists())
    r = run(binary, ["net", "stage-append", "../evil", "AAAA"],
            extra_env=stage_env)
    check("stage: path-traversal id refused", r.returncode == 1)

    # --- usage errors ------------------------------------------------
    r = run(binary, ["net", "fetch", f"{http}/catalog.json"])
    check("usage: fetch without --method fails",
          r.returncode == 1 and "usage:" in r.stderr, r.stderr[:120])
    r = run(binary, ["net", "download", "--method", "GET",
                     f"{http}/catalog.json"])
    check("usage: download without --out fails",
          r.returncode == 1 and "usage:" in r.stderr, r.stderr[:120])
    r = run(binary, ["net", "fetch", "--method", "GET",
                     "ftp://example.com/x"])
    check("usage: unsupported scheme fails",
          r.returncode == 1 and "unsupported URL scheme" in r.stderr,
          r.stderr[:120])
    r = run(binary, ["help"])
    check("help lists the download verb",
          "sevyn net download" in r.stdout, r.stdout[:200])

    plain.shutdown()
    tls.shutdown()
    bad_tls.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
    print("FAILURES:", FAILURES)
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
