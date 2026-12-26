#!/usr/bin/env python3
"""Host-side tests for sevyn-updated (M8) + the sevyn CLI + the
canonical feed serializer.

Builds the daemon, the CLI and a canonical-printing test main with
the host gcc, then drives the daemon against a local HTTP server
serving signed update feeds (real in-daemon OpenSSL fetch, real
Ed25519 via the repo's sign-feed.mjs — the same tooling the
nightly uses).

Coverage:
  - canonical byte parity with tools/update-signing/canonical.mjs
  - daemon start, boot-attempt counting, health good-mark
  - STATUS / CHECK / APPLY / CHANNEL / URL over the socket and the
    control serial (pty); the URL verb persists a feed-URL override
    (http/https only) and STATUS shows it
  - download retry: a feed fetch that fails once (HTTP 500), then
    works — the apply lands instead of dying on the transient
    failure
  - HTTPS feed: the feed served over TLS from a local server (cert
    signed by a test CA the daemon trusts) — CHECK returns the
    available version, a 302 redirect is followed, APPLY downloads
    the artifacts; a feed with an untrusted cert is refused
    (fail-closed)
  - big preserved grub.cfg: ~1.6 KiB of other-OS entries no longer
    refuse the update (the menu is built on the heap, not a fixed
    2048-byte buffer); every other entry survives verbatim
  - feed verification: unsigned / unknown-key / tampered / bad-hash /
    channel-mismatch / no-trusted-keys — all refused (fail-closed)
  - apply: verified artifacts land in the idle slot, state flips,
    restart-pending (deferred reboot; RESTART reboots, APPLY
    --restart keeps the one-shot); a bad-hash apply changes nothing
  - resumable downloads: a connection dropped mid-artifact resumes
    with Range (partial kept on the data disk keyed by sha256,
    cancel keeps it too, the flip cleans it), feed metadata
    (download_bytes/published_at/notes) in STATUS, CHECK/CHANNEL/
    URL/RESTART refused while applying, data-disk free-space
    pre-check, last failure restored into STATUS after a restart
  - update UI PR1: progress fields in STATUS + enriched PROGRESS
    events, CANCEL mid-download, deferred restart persisted across
    a daemon restart, EVENT APPLY FAILED carries the reason,
    background periodic check (short-interval hook) + statusd
    update.available/update.phase publishing
  - ESP sync geometry (M12 Genesis): an update whose three-copy peak
    would overflow a small ESP lands with the reworked sync (two-copy
    peak), a too-small ESP refuses loudly BEFORE copying (ESP
    byte-identical, state unflipped), and a missing good slot
    degrades .prev explicitly (update lands, no "previous" entry)
  - ESP fail-closed (2026-12-14 GF65): a partitioned data disk
    with no ESP refuses APPLY before the flip (never a slot-only
    success GRUB cannot boot), the chosen ESP / refusal lands in
    /data/update-esp.log, STATUS carries booted/esp_device/
    restart_reason, REPAIR re-syncs a restart-pending slot, and
    RESTART refuses to reboot when that re-sync fails; a
    whole-disk data device stays legitimately slot-only
  - the sevyn CLI (status / check / channel / apply / repair, ai list /
    select / status / ask)
  - no-data-disk degradation
  - live session (sevyn.live=1): APPLY refuses with live-mode

Run: python3 v2/update/test-updated.py
"""
import hashlib
import json
import os
import pty
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent  # repo root
LOADER = HERE.parent / "loader"
UPDATE = HERE
SIGN_FEED = ROOT / "tools" / "update-signing" / "sign-feed.mjs"
CANONICAL = ROOT / "tools" / "update-signing" / "canonical.mjs"
GEN_KEY = ROOT / "tools" / "update-signing" / "generate-key.mjs"

CHECKS = []


def check(name, ok, detail=""):
    CHECKS.append((name, bool(ok), detail))
    print(f"  {'ok' if ok else 'FAIL'}: {name}" +
          (f" ({detail})" if detail and not ok else ""))


class LogWatcher(threading.Thread):
    """Reads a process's stderr into a list; wait_for polls it."""

    def __init__(self, stream):
        super().__init__(daemon=True)
        self.stream = stream
        self.lines = []
        self.lock = threading.Lock()

    def run(self):
        for raw in self.stream:
            line = raw.decode("utf-8", "replace").rstrip("\n")
            with self.lock:
                self.lines.append(line)

    def wait_for(self, needle, timeout=10.0):
        end = time.time() + timeout
        while time.time() < end:
            with self.lock:
                for line in self.lines:
                    if needle in line:
                        return True
            time.sleep(0.05)
        return False

    def text(self):
        with self.lock:
            return "\n".join(self.lines)


class Daemon:
    def __init__(self, tmp, env_extra):
        self.tmp = tmp
        self.env = dict(os.environ)
        self.env["PATH"] = str(tmp / "bin") + ":" + self.env["PATH"]
        self.env.update(env_extra)
        self.proc = None
        self.watcher = None
        self.master_fd = None

    def start(self):
        self.proc = subprocess.Popen(
            [str(self.tmp / "sevyn-updated")],
            stderr=subprocess.PIPE, stdout=subprocess.DEVNULL,
            env=self.env)
        self.watcher = LogWatcher(self.proc.stderr)
        self.watcher.start()
        return self.watcher.wait_for("UPDATE ready", timeout=15)

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        self.proc = None

    def sock(self, verb, timeout=10.0):
        """Send one verb on the socket, return the first reply line."""
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(timeout)
        s.connect(self.env["SEVYN_UPDATE_SOCK"])
        s.sendall((verb + "\n").encode())
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = s.recv(4096)
            if not chunk:
                break
            buf += chunk
        s.close()
        return buf.decode().strip()

    def sock_lines(self, verbs, timeout=30.0, want=10):
        """Send verbs, return up to `want` reply lines."""
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(timeout)
        s.connect(self.env["SEVYN_UPDATE_SOCK"])
        for v in verbs:
            s.sendall((v + "\n").encode())
        lines = []
        buf = b""
        try:
            while len(lines) < want:
                chunk = s.recv(4096)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    lines.append(line.decode().strip())
        except socket.timeout:
            pass
        s.close()
        return lines


def sha256_file(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def write_feed(server_dir, key_file, version, channel, artifacts,
               sign=True, tamper_after_sign=False, changes=None):
    """Write updates.json in server_dir (signed with sign-feed.mjs
    unless sign=False). artifacts: list of dicts. Returns the feed."""
    feed = {
        "version": version,
        "channel": channel,
        "publishedAt": "2026-11-07T05:00:00.000Z",
        "releaseNotes": f"SevynOS nightly {version}.",
        "artifacts": artifacts,
    }
    if changes is not None:
        feed["changes"] = changes
    path = server_dir / "updates.json"
    path.write_text(json.dumps(feed, indent=2) + "\n")
    if sign:
        r = subprocess.run(
            ["node", str(SIGN_FEED), "--feed", str(path),
             "--key-file", str(key_file)],
            capture_output=True, text=True)
        assert r.returncode == 0, f"sign-feed failed: {r.stderr}"
        feed = json.loads(path.read_text())
    if tamper_after_sign:
        # Change a hash without re-signing: the signature must fail.
        feed["artifacts"][0]["sha256"] = "0" * 64
        path.write_text(json.dumps(feed, indent=2) + "\n")
    return feed


def make_keypair(tmp, key_id, name):
    key_path = tmp / f"{name}.json"
    r = subprocess.run(
        ["node", str(GEN_KEY), "--key-id", key_id, "--out",
         str(key_path)],
        capture_output=True, text=True)
    assert r.returncode == 0, f"generate-key failed: {r.stderr}"
    # stdout is the public trusted-update-keys.json fragment.
    anchor = tmp / f"{name}-anchor.json"
    anchor.write_text(r.stdout)
    return key_path, anchor


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-update-test-"))
    print(f"work dir: {tmp}")
    data = tmp / "data"
    (data / "slots" / "A").mkdir(parents=True)
    (data / "slots" / "B").mkdir(parents=True)
    server_dir = tmp / "server"
    server_dir.mkdir()
    (tmp / "bin").mkdir()
    (tmp / "dl").mkdir()

    # --- build ------------------------------------------------------
    daemon_bin = tmp / "sevyn-updated"
    cli_bin = tmp / "sevyn"
    canon_bin = tmp / "canon"
    canon_main = tmp / "canon-main.c"
    canon_main.write_text(
        '#include <stdio.h>\n#include <stdlib.h>\n#include "canonical.h"\n'
        "int main(int argc, char **argv) {\n"
        "  if (argc != 2) return 2;\n"
        "  FILE *f = fopen(argv[1], \"rb\"); if (!f) return 2;\n"
        "  fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET);\n"
        "  char *t = malloc(n + 1);\n"
        "  if (fread(t, 1, n, f) != (size_t)n) return 2;\n"
        "  t[n] = 0; fclose(f);\n"
        "  char err[256]; jval_t *v = json_parse(t, err, sizeof(err));\n"
        "  if (!v) { fprintf(stderr, \"parse: %s\\n\", err); return 1; }\n"
        "  char *c = canonical_feed_body(v);\n"
        "  if (!c) return 1;\n"
        "  printf(\"%s\", c); free(c); json_free(v); free(t); return 0;\n"
        "}\n")
    builds = [
        (["gcc", "-O2", "-Wall", "-Wextra", "-o", str(daemon_bin),
          str(HERE / "sevyn-updated.c"), str(HERE / "canonical.c"),
          str(LOADER / "json.c"), str(LOADER / "verify.c"), "-lssl",
          "-lcrypto"],
         "daemon"),
        (["gcc", "-O2", "-Wall", "-Wextra", "-o", str(cli_bin),
          str(HERE / "sevyn.c"), "-lssl", "-lcrypto", "-lz"], "cli"),
        (["gcc", "-O2", "-Wall", "-Wextra", "-I", str(HERE), "-o",
          str(canon_bin), str(canon_main), str(HERE / "canonical.c"),
          str(LOADER / "json.c")], "canonical test main"),
    ]
    for cmd, name in builds:
        r = subprocess.run(cmd, capture_output=True, text=True)
        check(f"{name} builds clean (-Wall -Wextra)", r.returncode == 0,
              r.stderr[:400])
        if r.returncode != 0:
            print("FAIL: build failed, aborting")
            return 1

    # --- canonical byte parity vs node ------------------------------
    feed_js = {
        "version": "abc1234", "channel": "nightly",
        "publishedAt": "2026-11-07T05:00:00.000Z",
        "releaseNotes": "Line one.\nLine \"two\" with a tab\there.",
        "artifacts": [
            {"kind": "vmlinuz", "url": "https://example.com/vmlinuz",
             "sha256": "a" * 64, "sizeBytes": 15859712},
            {"kind": "initramfs",
             "url": "https://example.com/initramfs.cpio.gz",
             "sha256": "b" * 64, "sizeBytes": 47823456}],
        "signatures": {"nightly": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                       "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="},
    }
    feed_path = tmp / "parity.json"
    feed_path.write_text(json.dumps(feed_js, indent=2) + "\n")
    node = subprocess.run(
        ["node", "-e",
         "import('" + str(CANONICAL).replace("'", "\\'") + "').then(async m=>{"
         "const fs=await import('node:fs');"
         "const j=JSON.parse(fs.readFileSync('" +
         str(feed_path).replace("'", "\\'") + "','utf8'));"
         "process.stdout.write(m.canonicalFeedBody(j));})"],
        capture_output=True, text=True)
    c = subprocess.run([str(canon_bin), str(feed_path)],
                       capture_output=True, text=True)
    check("canonical body byte-identical to canonical.mjs",
          node.returncode == 0 and c.returncode == 0 and
          node.stdout == c.stdout,
          f"node={node.stdout[:80]!r} c={c.stdout[:80]!r}")

    # --- keys, anchor, fake images ----------------------------------
    key_file, anchor = make_keypair(tmp, "nightly-test", "nightly-test")
    bad_key_file, _bad_anchor = make_keypair(tmp, "attacker", "attacker")
    (tmp / "trusted-update-keys.json").write_text(anchor.read_text())
    (tmp / "os-version").write_text("m8-test-1\n")

    def fake_image(name, marker):
        p = server_dir / name
        p.write_bytes(marker.encode() + os.urandom(8192))
        return p

    kern_v2 = fake_image("vmlinuz-v2", "VMLINUZ-V2\n")
    init_v2 = fake_image("initramfs-v2.cpio.gz", "INITRAMFS-V2\n")
    kern_bad = fake_image("vmlinuz-bad", "VMLINUZ-BAD\n")
    init_bad = fake_image("initramfs-bad.cpio.gz", "INITRAMFS-BAD\n")

    # --- HTTP server -------------------------------------------------
    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(server_dir), **kw)

        def log_message(self, *a):
            pass

        def _serve_range(self, name, drop_first=False):
            # /range/<name>: honors Range with 206 + Content-Range.
            # /drop/<name>: first non-Range hit writes half the body
            # then drops the connection (Content-Length lies), so
            # the daemon's retry must resume with Range.
            if "/" in name or name.startswith("."):
                self.send_response(404)
                self.end_headers()
                return
            fpath = Path(self.directory) / name
            if not fpath.exists():
                self.send_response(404)
                self.end_headers()
                return
            data = fpath.read_bytes()
            rng = self.headers.get("Range")
            server.range_seen.append((self.path, rng))
            start = 0
            if rng and rng.startswith("bytes="):
                try:
                    start = int(rng[len("bytes="):].split("-")[0])
                except ValueError:
                    start = 0
            if drop_first and start == 0 and \
                    name not in server.dropped:
                server.dropped.add(name)
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data[:len(data) // 2])
                self.wfile.flush()
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            if start > 0:
                if start >= len(data):
                    self.send_response(416)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(206)
                self.send_header(
                    "Content-Range",
                    f"bytes {start}-{len(data) - 1}/{len(data)}")
                self.send_header("Content-Length",
                                 str(len(data) - start))
                self.end_headers()
                self.wfile.write(data[start:])
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path.startswith("/range/"):
                self._serve_range(self.path[len("/range/"):])
                return
            if self.path.startswith("/drop/"):
                self._serve_range(self.path[len("/drop/"):],
                                  drop_first=True)
                return
            # Slow-apply hook: /slow/<name> streams the file in
            # 64 KiB chunks with a pause between them, so the
            # download takes seconds and the CLI's live output +
            # heartbeat can be observed mid-apply (the silence fix
            # proves its prints arrive while the apply is still
            # running, not only at exit).
            if self.path.startswith("/slow/"):
                name = self.path[len("/slow/"):]
                if "/" in name or name.startswith("."):
                    self.send_response(404)
                    self.end_headers()
                    return
                fpath = Path(self.directory) / name
                if not fpath.exists():
                    self.send_response(404)
                    self.end_headers()
                    return
                size = fpath.stat().st_size
                self.send_response(200)
                self.send_header("Content-Type",
                                 "application/octet-stream")
                self.send_header("Content-Length", str(size))
                self.end_headers()
                with open(fpath, "rb") as f:
                    while True:
                        chunk = f.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        self.wfile.flush()
                        time.sleep(0.2)
                return
            # Case 5 hook: fail the first feed fetch with HTTP 500.
            if getattr(server, "fail_feed_once", False) and \
                    self.path == "/updates.json":
                server.fail_feed_once = False
                self.send_response(500)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            return super().do_GET()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.range_seen = []
    server.dropped = set()
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    feed_url = f"http://127.0.0.1:{port}/updates.json"

    # --- reboot stub -------------------------------------------------
    reboot_marker = tmp / "rebooted"
    (tmp / "bin" / "reboot").write_text(
        "#!/bin/sh\necho \"REBOOT $@\" >> " + str(reboot_marker) + "\n")
    (tmp / "bin" / "reboot").chmod(0o755)

    # --- initial data-disk state ------------------------------------
    (data / "slot-state.json").write_text(json.dumps(
        {"active": "A", "good": "A", "attempts": 0,
         "version": "m8-test-1"}, indent=2) + "\n")
    (data / "update-config.json").write_text(json.dumps(
        {"channel": "nightly", "url": feed_url}, indent=2) + "\n")
    (tmp / "health.log").write_text("")

    def artifacts_for(kern, init, base=None):
        base = base or f"http://127.0.0.1:{port}"
        return [
            {"kind": "vmlinuz",
             "url": f"{base}/{kern.name}",
             "sha256": sha256_file(kern),
             "sizeBytes": kern.stat().st_size},
            {"kind": "initramfs",
             "url": f"{base}/{init.name}",
             "sha256": sha256_file(init),
             "sizeBytes": init.stat().st_size},
        ]

    def state():
        return json.loads((data / "slot-state.json").read_text())

    def base_env(slot="A"):
        return {
            "SEVYN_UPDATE_SOCK": str(tmp / "update.sock"),
            "SEVYN_UPDATE_DATA": str(data),
            "SEVYN_UPDATE_TRUSTED_KEYS":
                str(tmp / "trusted-update-keys.json"),
            "SEVYN_UPDATE_VERSION_FILE": str(tmp / "os-version"),
            "SEVYN_UPDATE_TMP": str(tmp / "dl"),
            "SEVYN_UPDATE_HEALTH_FILE": str(tmp / "health.log"),
            "SEVYN_UPDATE_SLOT": slot,
            "SEVYN_UPDATE_CHECK_INTERVAL_SECS": "0",
        }

    # --- daemon 1: version m8-test-1, slot A -------------------------
    master_fd, slave_fd = pty.openpty()
    slave_name = os.ttyname(slave_fd)
    env = base_env("A")
    env["SEVYN_UPDATE_CTL"] = slave_name
    d = Daemon(tmp, env)
    check("daemon starts", d.start())
    check("good-slot boot is not a trial (attempts stays 0)",
          state()["attempts"] == 0 and state()["active"] == "A",
          str(state()))
    check("STATUS reports slot A, version m8-test-1, progress fields",
          d.sock("STATUS") ==
          "OK version=m8-test-1 channel=nightly active=A good=A "
          "attempts=0 applying=no available=unknown url=" + feed_url +
          " phase=idle bytes_done=0 bytes_total=0 percent=0 "
          "speed_bps=0 last_movement=0 last_checked=0 "
          "restart_pending=no booted=A esp_device=unknown "
          "restart_reason=none failure=none",
          d.sock("STATUS"))
    check("PING", d.sock("PING") == "OK pong")
    check("unknown verb rejected",
          d.sock("BOGUS") == "ERR unknown verb")
    check("url verb: non-http scheme rejected",
          d.sock("URL ftp://example.com/updates.json") ==
          "ERR usage: URL <http://...|https://...>")
    check("url verb: bare host rejected",
          d.sock("URL updates.example.com") ==
          "ERR usage: URL <http://...|https://...>")
    alt_url = feed_url + "?v=2"
    check("url verb: http(s) URL accepted",
          d.sock("URL " + alt_url) == "OK url " + alt_url)
    check("url verb: STATUS shows the new URL",
          (" url=" + alt_url + " ") in d.sock("STATUS"))
    check("url verb: persists in update-config.json",
          json.loads((data / "update-config.json").read_text())
          ["url"] == alt_url)
    check("url verb: invalid URL leaves config untouched",
          d.sock("URL ftp://example.com/x").startswith("ERR") and
          json.loads((data / "update-config.json").read_text())
          ["url"] == alt_url)
    check("url verb: CLI sets the URL",
          subprocess.run(
              [str(tmp / "sevyn"), "update", "url", feed_url],
              capture_output=True, text=True,
              env={**os.environ,
                   "SEVYN_UPDATE_SOCK": str(tmp / "update.sock")})
          .stdout.strip() == "url " + feed_url)
    check("url verb: CLI round-trips back to the feed URL",
          json.loads((data / "update-config.json").read_text())
          ["url"] == feed_url)

    # Control serial: send STATUS through the pty, reply lands in the log.
    os.write(master_fd, b"STATUS\n")
    check("control serial STATUS answered",
          d.watcher.wait_for("UPDATE STATUS version=m8-test-1", timeout=5))

    # CHECK, no feed yet (404: updates.json does not exist).
    check("CHECK with no feed -> download failed",
          d.sock("CHECK").startswith("ERR download failed"))

    # CHECK, signed v2 feed -> available.
    write_feed(server_dir, key_file, "m8-test-2", "nightly",
               artifacts_for(kern_v2, init_v2))
    check("CHECK signed v2 feed -> available m8-test-2",
          d.sock("CHECK") == "OK available m8-test-2")

    # CHECK, same-version feed -> none.
    write_feed(server_dir, key_file, "m8-test-1", "nightly",
               artifacts_for(kern_v2, init_v2))
    check("CHECK same version -> none",
          d.sock("CHECK") == "OK none m8-test-1")

    # CHECK, unsigned feed -> refused.
    write_feed(server_dir, key_file, "m8-test-2", "nightly",
               artifacts_for(kern_v2, init_v2), sign=False)
    check("CHECK unsigned feed refused",
          "not signed" in d.sock("CHECK"))

    # CHECK, unknown-key signature -> refused.
    write_feed(server_dir, bad_key_file, "m8-test-2", "nightly",
               artifacts_for(kern_v2, init_v2))
    check("CHECK unknown-key signature refused",
          "no signature from a trusted key" in d.sock("CHECK"))

    # CHECK, tampered after signing -> refused.
    write_feed(server_dir, key_file, "m8-test-2", "nightly",
               artifacts_for(kern_v2, init_v2), tamper_after_sign=True)
    check("CHECK tampered feed refused",
          "does not verify" in d.sock("CHECK"))

    # CHECK, no trusted keys (bad anchor) -> refused.
    (tmp / "trusted-update-keys.json").write_text(
        json.dumps({"keys": [{"keyId": "nightly-test",
                              "publicKeyJwk": {"kty": "OKP",
                                               "crv": "Ed25519",
                                               "x": "!!!"}}]}))
    write_feed(server_dir, key_file, "m8-test-2", "nightly",
               artifacts_for(kern_v2, init_v2))
    check("CHECK with malformed trust anchor refused",
          "no trusted update keys" in d.sock("CHECK"))
    (tmp / "trusted-update-keys.json").write_text(anchor.read_text())

    # CHANNEL: stable -> nightly feed is a mismatch; back to nightly.
    check("CHANNEL stable",
          d.sock("CHANNEL stable") == "OK channel stable")
    write_feed(server_dir, key_file, "m8-test-2", "nightly",
               artifacts_for(kern_v2, init_v2))
    check("CHECK nightly feed on stable channel refused",
          "channel mismatch" in d.sock("CHECK"))
    check("CHANNEL nightly",
          d.sock("CHANNEL nightly") == "OK channel nightly")
    check("CHANNEL bogus rejected",
          d.sock("CHANNEL beta").startswith("ERR usage"))

    # --- CLI apply: v2 feed -> idle slot B, reboot ------------------
    write_feed(server_dir, key_file, "m8-test-2", "nightly",
               artifacts_for(kern_v2, init_v2))
    cli_env = dict(os.environ)
    cli_env["SEVYN_UPDATE_SOCK"] = str(tmp / "update.sock")
    r = subprocess.run([str(cli_bin), "update", "apply", "--restart"],
                       capture_output=True, text=True, env=cli_env,
                       timeout=120)
    check("CLI apply exits 0", r.returncode == 0, r.stderr[:300])
    check("CLI apply prints applying",
          "applying m8-test-2" in r.stdout, r.stdout[:200])
    check("CLI apply prints applied",
          "applied m8-test-2 B" in r.stdout, r.stdout[:200])
    # The reboot is requested only after EVENT APPLIED is flushed to
    # the CLI, so the marker lands a few ms after "applied" is
    # printed — poll briefly instead of asserting it already exists
    # (the old immediate check encoded the buggy marker-before-event
    # ordering, which is exactly what kept the device silent).
    ok_marker = False
    for _ in range(50):
        if reboot_marker.exists():
            ok_marker = True
            break
        time.sleep(0.1)
    check("reboot requested", ok_marker, "no reboot marker")
    check("slot B holds the verified v2 images",
          sha256_file(data / "slots" / "B" / "vmlinuz") ==
          sha256_file(kern_v2) and
          sha256_file(data / "slots" / "B" / "initramfs.cpio.gz") ==
          sha256_file(init_v2))
    st = state()
    check("state flipped to B (good stays A, attempts 0)",
          st["active"] == "B" and st["good"] == "A" and
          st["attempts"] == 0 and st["version"] == "m8-test-2",
          str(st))
    d.stop()

    # --- daemon 2: rebooted into slot B, version m8-test-2 ----------
    (tmp / "os-version").write_text("m8-test-2\n")
    d2 = Daemon(tmp, base_env("B"))
    check("daemon restarts on slot B", d2.start())
    check("boot attempt on B recorded",
          state()["attempts"] == 1 and state()["active"] == "B",
          str(state()))
    # Shell reaches READY -> slot B marked good.
    (tmp / "health.log").write_text("SEVYNOS_M2_READY\n")
    check("health READY marks slot B good",
          d2.watcher.wait_for("UPDATE SLOT GOOD B", timeout=5) and
          state()["good"] == "B" and state()["attempts"] == 0,
          str(state()))
    write_feed(server_dir, key_file, "m8-test-2", "nightly",
               artifacts_for(kern_v2, init_v2))
    check("CHECK on m8-test-2 -> none",
          d2.sock("CHECK") == "OK none m8-test-2")
    check("APPLY when already on version refused",
          d2.sock("APPLY") == "ERR already on m8-test-2")

    # APPLY with a correctly-signed feed whose initramfs hash is wrong
    # -> the download check refuses it, nothing changes.
    arts = artifacts_for(kern_v2, init_v2)
    arts[1]["sha256"] = "0" * 64
    write_feed(server_dir, key_file, "m8-test-3", "nightly", arts)
    check("CHECK bad-hash feed -> available (signature is valid)",
          d2.sock("CHECK") == "OK available m8-test-3")
    lines = d2.sock_lines(["SUBSCRIBE", "APPLY"], want=5)
    check("APPLY bad-hash refused at download",
          lines[0] == "OK subscribed" and
          any(ln == "EVENT APPLY STARTED m8-test-3" for ln in lines) and
          any(ln == "OK applying m8-test-3" for ln in lines) and
          any("APPLY FAILED" in ln and "sha256 mismatch" in ln
              for ln in lines),
          str(lines))
    check("bad-hash apply leaves state untouched",
          state()["active"] == "B" and state()["version"] == "m8-test-2",
          str(state()))
    check("APPLY FAIL logged with the hash reason",
          d2.watcher.wait_for("sha256 mismatch", timeout=5))

    # APPLY the bad (boot-failing) image: it verifies fine, lands in
    # the idle slot A, flips state, reboots. (QEMU proves the fallback.)
    n_reboots = len(reboot_marker.read_text().splitlines()) \
        if reboot_marker.exists() else 0
    write_feed(server_dir, key_file, "m8-test-bad", "nightly",
               artifacts_for(kern_bad, init_bad))
    check("APPLY bad image accepted (it verifies; boot proves it)",
          d2.sock("APPLY") == "OK applying m8-test-bad")
    # Deferred reboot: the apply ends restart-pending, no reboot
    # until RESTART.
    pending = False
    for _ in range(300):
        if "phase=restart-pending" in d2.sock("STATUS"):
            pending = True
            break
        time.sleep(0.1)
    check("bad apply ends restart-pending (no auto-reboot)",
          pending and
          len(reboot_marker.read_text().splitlines()) == n_reboots)
    check("RESTART reboots into the pending slot",
          d2.sock("RESTART") == "OK restarting m8-test-bad")
    ok_reboot = False
    # The reboot is requested by a forked `reboot -f` stub; under
    # box saturation the daemon can take >30 s to reach the reboot
    # decision after APPLY returns (10 occurrences across the queue,
    # e.g. #143 M10 att2, #148 M9/M12/M13 att1, #243 m4-5 as the
    # latest). Synchronize on the daemon's own log line instead of
    # the marker file: UPDATE APPLY REBOOTING is printed immediately
    # before the fork, so it appears as soon as the daemon decides
    # to reboot, however slow the daemon is under load. Once it
    # appears, the fork/exec is fast, so a short marker poll
    # suffices. Do NOT lengthen the poll again — the log line is
    # the correct synchronization point, and the marker count stays
    # as a diagnostic only.
    if d2.watcher.wait_for("UPDATE APPLY REBOOTING", timeout=60):
        for _ in range(100):
            if reboot_marker.exists() and \
                    len(reboot_marker.read_text().splitlines()) > n_reboots:
                ok_reboot = True
                break
            time.sleep(0.1)
    n_rb_bad = (len(reboot_marker.read_text().splitlines())
                if reboot_marker.exists() else 0)
    check("bad apply requested a reboot", ok_reboot, f"reboots={n_rb_bad}")
    if not ok_reboot:
        print("  daemon log tail (bad-apply reboot):")
        print("\n".join(d2.watcher.text().splitlines()[-20:]))
    st = state()
    check("bad apply flipped state to A",
          st["active"] == "A" and st["version"] == "m8-test-bad",
          str(st))
    check("slot A holds the bad images",
          sha256_file(data / "slots" / "A" / "vmlinuz") ==
          sha256_file(kern_bad))
    d2.stop()

    # --- CLI: status / check / channel / usage -----------------------
    # Simulate the reboot into the bad slot: the booted image's
    # os-version is now m8-test-bad.
    (tmp / "os-version").write_text("m8-test-bad\n")
    d3 = Daemon(tmp, base_env("A"))
    check("daemon restarts for CLI checks", d3.start())
    env3 = dict(os.environ)
    env3["SEVYN_UPDATE_SOCK"] = str(tmp / "update.sock")
    r = subprocess.run([str(cli_bin), "update", "status"],
                       capture_output=True, text=True, env=env3)
    check("CLI status prints the slot line",
          r.returncode == 0 and "active=A" in r.stdout, r.stdout[:200])
    r = subprocess.run([str(cli_bin), "update", "check"],
                       capture_output=True, text=True, env=env3)
    check("CLI check reports none (bad feed is current)",
          r.returncode == 0 and r.stdout.strip() == "none m8-test-bad",
          r.stdout[:200] + r.stderr[:200])
    r = subprocess.run([str(cli_bin), "update", "channel", "stable"],
                       capture_output=True, text=True, env=env3)
    check("CLI channel stable",
          r.returncode == 0 and r.stdout.strip() == "channel stable")
    r = subprocess.run([str(cli_bin), "update", "channel", "stable"],
                       capture_output=True, text=True, env=env3)
    check("CLI channel persists (config round-trips)",
          r.returncode == 0 and
          json.loads((data / "update-config.json").read_text())
          ["channel"] == "stable")
    r = subprocess.run([str(cli_bin), "update"],
                       capture_output=True, text=True, env=env3)
    check("CLI with no verb prints usage, exit 1",
          r.returncode == 1 and "usage:" in r.stderr)
    r = subprocess.run([str(cli_bin), "bogus"],
                       capture_output=True, text=True, env=env3)
    check("CLI with a bogus verb prints usage, exit 1",
          r.returncode == 1 and "usage:" in r.stderr)
    d3.stop()

    # --- no data disk -------------------------------------------------
    nodata = Daemon(tmp, {
        "SEVYN_UPDATE_SOCK": str(tmp / "update-nodata.sock"),
        "SEVYN_UPDATE_DATA": str(tmp / "no-such-data-dir"),
        "SEVYN_UPDATE_TRUSTED_KEYS":
            str(tmp / "trusted-update-keys.json"),
        "SEVYN_UPDATE_VERSION_FILE": str(tmp / "os-version"),
        "SEVYN_UPDATE_TMP": str(tmp / "dl"),
        "SEVYN_UPDATE_HEALTH_FILE": str(tmp / "health.log"),
        "SEVYN_UPDATE_SLOT": "A",
        "SEVYN_UPDATE_CHECK_INTERVAL_SECS": "0",
    })
    check("daemon starts with no data disk", nodata.start())
    check("STATUS with no data disk reports it",
          "no-data-disk" in nodata.sock("STATUS"))
    check("CHECK with no data disk refused",
          nodata.sock("CHECK") == "ERR no-data-disk")
    check("APPLY with no data disk refused",
          nodata.sock("APPLY") == "ERR no-data-disk")
    nodata.stop()

    # --- live session (Try / Install): APPLY refuses ---------------
    # /data exists (tmpfs in the guest) but there is nothing
    # persistent to update; the daemon must refuse before any
    # feed fetch, with the live-mode reason.
    live = Daemon(tmp, {
        "SEVYN_UPDATE_SOCK": str(tmp / "update-live.sock"),
        "SEVYN_UPDATE_DATA": str(data),
        "SEVYN_UPDATE_TRUSTED_KEYS":
            str(tmp / "trusted-update-keys.json"),
        "SEVYN_UPDATE_VERSION_FILE": str(tmp / "os-version"),
        "SEVYN_UPDATE_TMP": str(tmp / "dl"),
        "SEVYN_UPDATE_HEALTH_FILE": str(tmp / "health.log"),
        "SEVYN_UPDATE_SLOT": "A",
        "SEVYN_UPDATE_LIVE": "1",
        "SEVYN_UPDATE_CHECK_INTERVAL_SECS": "0",
    })
    check("daemon starts in live mode", live.start())
    check("APPLY in live mode refused with live-mode reason",
          live.sock("APPLY").startswith("ERR live-mode"))
    live.stop()

    # --- CLI: ai (M4.5) ----------------------------------------------
    # Fake sevyn-aid: canned replies, records the verb lines it got.
    ai_sock_path = tmp / "ai.sock"
    ai_seen = []
    ai_stop = [False]

    def fake_aid():
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(str(ai_sock_path))
        srv.listen(8)
        srv.settimeout(0.5)
        while not ai_stop[0]:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            conn.settimeout(5)
            try:
                data = b""
                while b"\n" not in data:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                line = data.decode(errors="replace").strip()
                if line:
                    ai_seen.append(line)
                    if line == "LIST":
                        conn.sendall(
                            b"OK selected=keyword-ai "
                            b"backends=keyword-ai,planner-ai\n")
                    elif line == "STATUS":
                        conn.sendall(
                            b"OK selected=keyword-ai "
                            b"backends=keyword-ai,planner-ai "
                            b"grant=app.launch,app.close,app.list,"
                            b"status.set\n")
                    elif line == "SELECT planner-ai":
                        conn.sendall(b"OK selected planner-ai\n")
                    elif line == "SELECT bogus":
                        conn.sendall(b"ERR unknown backend bogus\n")
                    elif line.startswith("ASK "):
                        conn.sendall(
                            b"OK backend=keyword-ai allowed=1 denied=0 "
                            b"failed=0\n")
                    else:
                        conn.sendall(b"ERR unknown command\n")
            except OSError:
                pass
            finally:
                conn.close()
        srv.close()

    ai_thread = threading.Thread(target=fake_aid, daemon=True)
    ai_thread.start()
    for _ in range(50):
        if ai_sock_path.exists():
            break
        time.sleep(0.1)
    ai_env = dict(os.environ)
    ai_env["SEVYN_AI_SOCK"] = str(ai_sock_path)
    r = subprocess.run([str(cli_bin), "ai", "list"],
                       capture_output=True, text=True, env=ai_env)
    check("CLI ai list prints selection",
          r.returncode == 0 and
          r.stdout.strip() == "selected=keyword-ai backends=keyword-ai,planner-ai",
          r.stdout[:200] + r.stderr[:200])
    r = subprocess.run([str(cli_bin), "ai", "status"],
                       capture_output=True, text=True, env=ai_env)
    check("CLI ai status prints grant",
          r.returncode == 0 and
          "grant=app.launch,app.close,app.list,status.set" in r.stdout,
          r.stdout[:200])
    r = subprocess.run([str(cli_bin), "ai", "select", "planner-ai"],
                       capture_output=True, text=True, env=ai_env)
    check("CLI ai select planner-ai",
          r.returncode == 0 and r.stdout.strip() == "selected planner-ai",
          r.stdout[:200] + r.stderr[:200])
    r = subprocess.run([str(cli_bin), "ai", "ask", "launch", "files"],
                       capture_output=True, text=True, env=ai_env)
    check("CLI ai ask joins the task words",
          r.returncode == 0 and "allowed=1" in r.stdout and
          "ASK launch files" in ai_seen,
          r.stdout[:200] + str(ai_seen))
    r = subprocess.run([str(cli_bin), "ai", "select", "bogus"],
                       capture_output=True, text=True, env=ai_env)
    check("CLI ai select unknown -> exit 1 + error",
          r.returncode == 1 and "unknown backend bogus" in r.stderr,
          r.stdout[:200] + r.stderr[:200])
    r = subprocess.run([str(cli_bin), "ai"],
                       capture_output=True, text=True, env=ai_env)
    check("CLI ai with no verb prints usage, exit 1",
          r.returncode == 1 and "usage:" in r.stderr)
    r = subprocess.run([str(cli_bin), "ai", "ask"],
                       capture_output=True, text=True, env=ai_env)
    check("CLI ai ask with no task prints usage, exit 1",
          r.returncode == 1 and "usage:" in r.stderr)
    ai_stop[0] = True
    ai_thread.join(timeout=5)
    if ai_sock_path.exists():
        os.unlink(ai_sock_path)

    # --- ESP slice 2: rootfs-aware feed selection -------------------
    # Transition feed (full initramfs + boot + rootfs): the NEW
    # updater prefers boot+rootfs and never downloads the full
    # image (the full kind exists for OLD updaters, which ignore
    # boot/rootfs and install it). Boot-only feed (boot + rootfs + retained
    # transition initramfs): installs boot as the slot initramfs
    # plus the rootfs; NEVER downloads the transition artifact.
    # Boot without rootfs: refused fail-closed.
    data3 = tmp / "data3"
    (data3 / "slots" / "A").mkdir(parents=True)
    (data3 / "slots" / "B").mkdir(parents=True)
    (data3 / "slot-state.json").write_text(json.dumps(
        {"active": "A", "good": "A", "attempts": 0,
         "version": "slice2-1"}, indent=2) + "\n")
    (data3 / "update-config.json").write_text(json.dumps(
        {"channel": "nightly", "url": feed_url}, indent=2) + "\n")
    kern_s2 = fake_image("vmlinuz-s2", "VMLINUZ-S2\n")
    full_s2 = fake_image("initramfs-s2.cpio.gz", "FULL-S2\n")
    boot_s2 = fake_image("boot-s2.cpio.gz", "BOOT-S2\n")
    root_s2 = fake_image("rootfs-s2.cpio.zst", "ROOTFS-S2\n")
    kern_s3 = fake_image("vmlinuz-s3", "VMLINUZ-S3\n")
    boot_s3 = fake_image("boot-s3.cpio.gz", "BOOT-S3\n")
    root_s3 = fake_image("rootfs-s3.cpio.zst", "ROOTFS-S3\n")
    trans_s3 = fake_image("transition-s3.cpio.gz", "TRANSITION\n")
    range_base = f"http://127.0.0.1:{port}/range"

    def artifact(kind, f):
        return {"kind": kind, "url": f"{range_base}/{f.name}",
                "sha256": sha256_file(f),
                "sizeBytes": f.stat().st_size}

    def slice2_env(sock_name, slot):
        return {
            "SEVYN_UPDATE_SOCK": str(tmp / sock_name),
            "SEVYN_UPDATE_DATA": str(data3),
            "SEVYN_UPDATE_TRUSTED_KEYS":
                str(tmp / "trusted-update-keys.json"),
            "SEVYN_UPDATE_VERSION_FILE": str(tmp / "os-version"),
            "SEVYN_UPDATE_TMP": str(tmp / "dl3"),
            "SEVYN_UPDATE_HEALTH_FILE": str(tmp / "health.log"),
            "SEVYN_UPDATE_SLOT": slot,
            "SEVYN_UPDATE_CHECK_INTERVAL_SECS": "0",
        }

    def wait_pending(daemon):
        for _ in range(600):
            if "phase=restart-pending" in daemon.sock("STATUS"):
                return True
            time.sleep(0.1)
        return False

    (tmp / "os-version").write_text("slice2-1\n")
    d_s2 = Daemon(tmp, slice2_env("update-s2.sock", "A"))
    check("slice2 daemon starts", d_s2.start())
    write_feed(server_dir, key_file, "slice2-2", "nightly", [
        artifact("vmlinuz", kern_s2),
        artifact("initramfs", full_s2),
        artifact("boot-initramfs", boot_s2),
        artifact("rootfs", root_s2),
    ])
    server.range_seen.clear()
    check("slice2 transition APPLY accepted",
          d_s2.sock("APPLY") == "OK applying slice2-2")
    check("slice2 transition apply reaches restart-pending",
          wait_pending(d_s2))
    check("slice2 transition slot B initramfs is the boot image",
          (data3 / "slots" / "B" / "initramfs.cpio.gz").read_bytes()
          == boot_s2.read_bytes())
    check("slice2 transition slot B rootfs installed",
          (data3 / "slots" / "B" / "rootfs.cpio.zst").read_bytes()
          == root_s2.read_bytes())
    check("slice2 transition never downloads the full image",
          not any("initramfs-s2" in path
                  for path, _ in server.range_seen),
          str(server.range_seen))
    d_s2.stop()

    (tmp / "os-version").write_text("slice2-2\n")
    (data3 / "slot-state.json").write_text(json.dumps(
        {"active": "B", "good": "B", "attempts": 0,
         "version": "slice2-2"}, indent=2) + "\n")
    d_s3 = Daemon(tmp, slice2_env("update-s3.sock", "B"))
    check("slice2 boot-only daemon starts", d_s3.start())
    write_feed(server_dir, key_file, "slice2-3", "nightly", [
        artifact("vmlinuz", kern_s3),
        artifact("boot-initramfs", boot_s3),
        artifact("rootfs", root_s3),
        artifact("initramfs", trans_s3),
    ])
    server.range_seen.clear()
    check("slice2 boot-only APPLY accepted",
          d_s3.sock("APPLY") == "OK applying slice2-3")
    check("slice2 boot-only apply reaches restart-pending",
          wait_pending(d_s3))
    check("slice2 boot-only slot A initramfs is the boot image",
          (data3 / "slots" / "A" / "initramfs.cpio.gz").read_bytes()
          == boot_s3.read_bytes())
    check("slice2 boot-only slot A rootfs installed",
          (data3 / "slots" / "A" / "rootfs.cpio.zst").read_bytes()
          == root_s3.read_bytes())
    check("slice2 boot-only NEVER downloads the transition artifact",
          not any("transition-s3" in path
                  for path, _ in server.range_seen),
          str(server.range_seen))
    check("slice2 good slot B rootfs untouched by the apply",
          (data3 / "slots" / "B" / "rootfs.cpio.zst").read_bytes()
          == root_s2.read_bytes())
    d_s3.stop()

    (tmp / "os-version").write_text("slice2-3\n")
    (data3 / "slot-state.json").write_text(json.dumps(
        {"active": "A", "good": "A", "attempts": 0,
         "version": "slice2-3"}, indent=2) + "\n")
    d_s4 = Daemon(tmp, slice2_env("update-s4.sock", "A"))
    check("slice2 refusal daemon starts", d_s4.start())
    write_feed(server_dir, key_file, "slice2-4", "nightly", [
        artifact("vmlinuz", kern_s3),
        artifact("boot-initramfs", boot_s3),
    ])
    reply = d_s4.sock("CHECK")
    check("slice2 boot without rootfs refused fail-closed",
          reply.startswith("ERR"), reply)
    d_s4.stop()

    # --- M9 ESP sync + fallback restore ------------------------------
    # The host tests drive esp_sync_files through the
    # SEVYN_UPDATE_ESP_DIR hook (a plain directory): the copy +
    # verify + grub.cfg logic is identical to the guest path, only
    # device discovery + the vfat mount are not exercised here —
    # those are proven by m9-check on a real GPT disk under QEMU.
    data2 = tmp / "data2"
    (data2 / "slots" / "A").mkdir(parents=True)
    (data2 / "slots" / "B").mkdir(parents=True)
    kern_a = fake_image("vmlinuz-a", "VMLINUZ-A\n")
    init_a = fake_image("initramfs-a.cpio.gz", "INITRAMFS-A\n")
    kern_b = fake_image("vmlinuz-b", "VMLINUZ-B\n")
    init_b = fake_image("initramfs-b.cpio.gz", "INITRAMFS-B\n")
    (data2 / "slots" / "A" / "vmlinuz").write_bytes(kern_a.read_bytes())
    (data2 / "slots" / "A" / "initramfs.cpio.gz").write_bytes(
        init_a.read_bytes())
    (data2 / "slot-state.json").write_text(json.dumps(
        {"active": "A", "good": "A", "attempts": 0,
         "version": "m9-esp-1"}, indent=2) + "\n")
    (data2 / "update-config.json").write_text(json.dumps(
        {"channel": "nightly", "url": feed_url}, indent=2) + "\n")
    esp = tmp / "esp"
    (esp / "EFI" / "ubuntu").mkdir(parents=True)
    (esp / "vmlinuz").write_bytes(kern_a.read_bytes())
    (esp / "initramfs.cpio.gz").write_bytes(init_a.read_bytes())
    (esp / "sevyn-version.txt").write_text(
        "version=m9-esp-1\n"
        f"vmlinuz_sha256={sha256_file(kern_a)}\n"
        f"initramfs_sha256={sha256_file(init_a)}\n")
    (esp / "EFI" / "ubuntu" / "grub.cfg").write_text(
        "# SevynOS boot menu (GRUB, loaded by shim under Secure Boot).\n"
        "set timeout=3\n"
        "set default=0\n"
        "menuentry \"SevynOS\" {\n"
        "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A\n"
        "    initrd /initramfs.cpio.gz\n"
        "}\n"
        # M11: a dual-boot ESP carries a Windows entry the updater
        # must preserve verbatim across its grub.cfg rewrite.
        # Installer v2: a Linux entry too — the updater preserves
        # every non-SevynOS entry, not just Windows.
        "menuentry \"Windows 11\" {\n"
        "    insmod part_gpt\n"
        "    insmod fat\n"
        "    search --no-floppy --fs-uuid --set=root ABCD-1234\n"
        "    chainloader /EFI/Microsoft/Boot/bootmgfw.efi\n"
        "}\n"
        "menuentry \"Ubuntu\" {\n"
        "    search --fs-uuid DEAD-BEEF --set=root\n"
        "    chainloader /EFI/ubuntu/grubx64.efi\n"
        "}\n")
    # M11: mounts + by-partuuid fixtures so the daemon can resolve
    # the booted data partition's PARTUUID.
    (tmp / "data-dev").write_bytes(b"fake-data-device\n")
    (tmp / "mounts").write_text(
        f"{tmp / 'data-dev'} {data2} ext4 rw 0 0\n")
    (tmp / "by-partuuid").mkdir()
    os.symlink(tmp / "data-dev",
               tmp / "by-partuuid" /
               "11111111-2222-3333-4444-555555555555")
    (tmp / "os-version").write_text("m9-esp-1\n")
    (tmp / "health.log").write_text("")

    def state2():
        return json.loads((data2 / "slot-state.json").read_text())

    def esp_env(sock_name, slot):
        return {
            "SEVYN_UPDATE_SOCK": str(tmp / sock_name),
            "SEVYN_UPDATE_DATA": str(data2),
            "SEVYN_UPDATE_TRUSTED_KEYS":
                str(tmp / "trusted-update-keys.json"),
            "SEVYN_UPDATE_VERSION_FILE": str(tmp / "os-version"),
            "SEVYN_UPDATE_TMP": str(tmp / "dl"),
            "SEVYN_UPDATE_HEALTH_FILE": str(tmp / "health.log"),
            "SEVYN_UPDATE_SLOT": slot,
            "SEVYN_UPDATE_ESP_DIR": str(esp),
            "SEVYN_UPDATE_PROC_MOUNTS": str(tmp / "mounts"),
            "SEVYN_UPDATE_BY_PARTUUID_DIR": str(tmp / "by-partuuid"),
            "SEVYN_UPDATE_CHECK_INTERVAL_SECS": "0",
        }

    master2, slave2 = pty.openpty()
    env_esp = esp_env("update-esp.sock", "A")
    env_esp["SEVYN_UPDATE_CTL"] = os.ttyname(slave2)
    d_esp = Daemon(tmp, env_esp)
    check("ESP daemon starts", d_esp.start())
    write_feed(server_dir, key_file, "m9-esp-2", "nightly",
               artifacts_for(kern_b, init_b))
    n_reboots = len(reboot_marker.read_text().splitlines()) \
        if reboot_marker.exists() else 0
    check("ESP APPLY accepted",
          d_esp.sock("APPLY") == "OK applying m9-esp-2")
    for _ in range(600):
        if "phase=restart-pending" in d_esp.sock("STATUS"):
            break
        time.sleep(0.1)
    check("ESP RESTART accepted",
          d_esp.sock("RESTART") == "OK restarting m9-esp-2")
    ok_reboot = False
    # Same forked-stub race as the bad-apply poll, but the ESP path
    # does the heaviest synchronous work before the reboot (full
    # ESP sync + grub.cfg rewrite), and its reboot was seen >30 s
    # late under load (#148 M7 att1 — every other reboot check in
    # that run passed). Poll 60 s; the loop exits early on success.
    for _ in range(600):
        if reboot_marker.exists() and \
                len(reboot_marker.read_text().splitlines()) > n_reboots:
            ok_reboot = True
            break
        time.sleep(0.1)
    check("ESP apply requested a reboot", ok_reboot)
    st2 = state2()
    check("ESP apply flipped state to B (good stays A)",
          st2["active"] == "B" and st2["good"] == "A" and
          st2["attempts"] == 0 and st2["version"] == "m9-esp-2",
          str(st2))
    check("ESP /vmlinuz is the new kernel",
          sha256_file(esp / "vmlinuz") == sha256_file(kern_b))
    check("ESP /initramfs.cpio.gz is the new initramfs",
          sha256_file(esp / "initramfs.cpio.gz") == sha256_file(init_b))
    check("ESP /vmlinuz.prev preserves the old kernel",
          sha256_file(esp / "vmlinuz.prev") == sha256_file(kern_a))
    check("ESP /initramfs.prev.cpio.gz preserves the old initramfs",
          sha256_file(esp / "initramfs.prev.cpio.gz") ==
          sha256_file(init_a))
    grub = (esp / "EFI" / "ubuntu" / "grub.cfg").read_text()
    check("grub.cfg default entry boots the new slot",
          "linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=B"
          in grub, grub)
    check("grub.cfg previous entry boots the good slot from .prev",
          "linux /vmlinuz.prev console=tty0 console=ttyS0 sevyn.slot=A"
          in grub and
          "initrd /initramfs.prev.cpio.gz" in grub, grub)
    check("grub.cfg keeps the Windows 11 entry verbatim",
          "menuentry \"Windows 11\" {" in grub and
          "chainloader /EFI/Microsoft/Boot/bootmgfw.efi" in grub and
          "search --no-floppy --fs-uuid --set=root ABCD-1234" in grub,
          grub)
    check("grub.cfg keeps the Linux entry verbatim",
          "menuentry \"Ubuntu\" {" in grub and
          "chainloader /EFI/ubuntu/grubx64.efi" in grub and
          "search --fs-uuid DEAD-BEEF --set=root" in grub,
          grub)
    check("grub.cfg pins the data partition by PARTUUID",
          "sevyn.data=PARTUUID=11111111-2222-3333-4444-555555555555"
          in grub, grub)
    check("ESP version marker stamped with the new version",
          (esp / "sevyn-version.txt").read_text() ==
          "version=m9-esp-2\n"
          f"vmlinuz_sha256={sha256_file(kern_b)}\n"
          f"initramfs_sha256={sha256_file(init_b)}\n")
    check("ESP sync leaves no temp files",
          not list(esp.glob("*.tmp.*")) and
          not list((esp / "EFI" / "ubuntu").glob("*.tmp.*")))
    d_esp.stop()

    # Fallback: the B slot already failed two trial boots
    # (attempts=2 recorded by those boots) — at startup, before
    # this boot is counted, the daemon restores the ESP from A,
    # flips active back, and reboots. It exits via the reboot stub,
    # so drive it with Popen, not Daemon.start (no UPDATE ready).
    (data2 / "slot-state.json").write_text(json.dumps(
        {"active": "B", "good": "A", "attempts": 2,
         "version": "m9-esp-2"}, indent=2) + "\n")
    n_reboots = len(reboot_marker.read_text().splitlines()) \
        if reboot_marker.exists() else 0
    env_fb = esp_env("update-esp-fb.sock", "B")
    env_fb["SEVYN_UPDATE_CTL"] = os.ttyname(slave2)
    env_fb["PATH"] = str(tmp / "bin") + ":" + os.environ.get("PATH", "")
    proc_fb = subprocess.Popen(
        [str(tmp / "sevyn-updated")],
        stderr=subprocess.PIPE, stdout=subprocess.DEVNULL, env={
            **dict(os.environ), **env_fb})
    # Same forked-stub race as the ESP apply poll above: the
    # fallback does the heaviest synchronous work before the
    # reboot (full ESP restore sync + grub.cfg rewrite, then a
    # system-wide sync()), and its reboot was seen >15 s late
    # under load on the KVM runners (M9 rounds 7-8: the restore
    # landed but the daemon had not reached the reboot stub when
    # the 15 s wait expired — rc=None, empty log). Poll 60 s;
    # the loop exits early on success. The stderr watcher (not a
    # post-wait read) keeps the daemon's log available on a
    # timeout too, so the next failure is diagnosable from the
    # log alone instead of an empty string.
    watcher_fb = LogWatcher(proc_fb.stderr)
    watcher_fb.start()
    rc_fb = None
    for _ in range(600):
        rc_fb = proc_fb.poll()
        if rc_fb is not None:
            break
        time.sleep(0.1)
    if rc_fb is None:
        proc_fb.kill()
        proc_fb.wait(timeout=5)
    watcher_fb.join(timeout=5)
    fb_log = watcher_fb.text()
    check("fallback daemon exits via the reboot stub", rc_fb == 0,
          f"rc={rc_fb} log={fb_log[:300]}")
    check("fallback restore logged",
          "ESP restored from slot A" in fb_log, fb_log[:300])
    check("fallback requested a reboot",
          reboot_marker.exists() and
          len(reboot_marker.read_text().splitlines()) > n_reboots)
    st2 = state2()
    check("fallback flipped state back to A (attempts 0)",
          st2["active"] == "A" and st2["good"] == "A" and
          st2["attempts"] == 0, str(st2))
    check("ESP /vmlinuz restored to the good kernel",
          sha256_file(esp / "vmlinuz") == sha256_file(kern_a))
    check("restore clears the version marker (good version "
          "unrecorded — never stamp a guess)",
          not (esp / "sevyn-version.txt").exists())
    grub = (esp / "EFI" / "ubuntu" / "grub.cfg").read_text()
    check("grub.cfg default entry back to the good slot",
          "linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A"
          in grub, grub)
    check("fallback restore keeps the Windows 11 entry",
          "menuentry \"Windows 11\" {" in grub and
          "chainloader /EFI/Microsoft/Boot/bootmgfw.efi" in grub,
          grub)
    check("fallback restore keeps the Linux entry",
          "menuentry \"Ubuntu\" {" in grub and
          "chainloader /EFI/ubuntu/grubx64.efi" in grub,
          grub)
    os.close(master2)
    os.close(slave2)

    # --- ESP sync geometry: the M12 Genesis nightly ---------------
    # The old sync preserved .prev FIRST, so at the peak the ESP held
    # old + .prev + temp-new — three copies of the boot set. Once the
    # initramfs grew past ~366 MiB that peak passed the 1152 MiB ESP
    # and the update died mid-copy with ENOSPC (the M12 nightly's
    # sevynos.img went missing for the same growth, and the fd584a34
    # in-place update never landed on the GF65 for this reason).
    # The rework deletes .prev first and re-creates it from the good
    # slot afterwards (peak: two copies), and refuses loudly BEFORE
    # copying when even that would not fit.
    # SEVYN_UPDATE_ESP_SIZE_BYTES caps the fixture ESP so the host
    # tests prove the space logic on a small ESP.
    # Geometry (MiB): old kernel/initramfs 1/48, new 1/52, ESP 144.
    #   Old order peak: 49 (start) + 1 (.prev kern) + 48 (.prev init)
    #     + 1 (new kern tmp) + 52 (new init tmp) = 151 > 144 — fails.
    #   New order peak: 49 + 52 (new init tmp) = 101, then 53 + 1 + 48
    #     (.prev re-creation) = 102; 102 + 32 margin = 134 <= 144 —
    #     lands, .prev preserved. The old/new gap (49 MiB) must exceed
    #     the 32 MiB margin, or no ESP size discriminates the two.
    def big_image(name, size_bytes, marker):
        p = server_dir / name
        data = marker.encode()
        with open(p, "wb") as f:
            f.write(data)
            remaining = size_bytes - len(data)
            block = b"\0" * (1024 * 1024)
            while remaining > 0:
                n = min(len(block), remaining)
                f.write(block[:n])
                remaining -= n
        return p

    # The three cases share one set of feed files: /tmp on some hosts
    # is a small tmpfs, so each case's fixture dirs are removed once
    # their assertions are done.
    kern_a_geo = big_image("vmlinuz-geo-a", 1024 * 1024, "VMLINUZ-GEO-A\n")
    init_a_geo = big_image("initramfs-geo-a.cpio.gz", 48 * 1024 * 1024,
                           "INITRAMFS-GEO-A\n")
    kern_b_geo = big_image("vmlinuz-geo-b", 1024 * 1024, "VMLINUZ-GEO-B\n")
    init_b_geo = big_image("initramfs-geo-b.cpio.gz", 52 * 1024 * 1024,
                           "INITRAMFS-GEO-B\n")

    def geo_fixture(tag, esp_bytes, with_good_slot=True):
        """A fresh data dir + ESP dir with 1 MiB / 48 MiB old files.
        Returns (data_dir, esp_dir, kern_b, init_b)."""
        gd = tmp / f"data-{tag}"
        (gd / "slots" / "A").mkdir(parents=True)
        (gd / "slots" / "B").mkdir(parents=True)
        (gd / "slots" / "A" / "vmlinuz").write_bytes(kern_a_geo.read_bytes())
        (gd / "slots" / "A" / "initramfs.cpio.gz").write_bytes(
            init_a_geo.read_bytes())
        (gd / "slot-state.json").write_text(json.dumps(
            {"active": "A", "good": "A", "attempts": 0,
             "version": f"geo-{tag}-1"}, indent=2) + "\n")
        (gd / "update-config.json").write_text(json.dumps(
            {"channel": "nightly", "url": feed_url}, indent=2) + "\n")
        gesp = tmp / f"esp-{tag}"
        (gesp / "EFI" / "ubuntu").mkdir(parents=True)
        (gesp / "vmlinuz").write_bytes(kern_a_geo.read_bytes())
        (gesp / "initramfs.cpio.gz").write_bytes(init_a_geo.read_bytes())
        (gesp / "EFI" / "ubuntu" / "grub.cfg").write_text(
            "# SevynOS boot menu (GRUB, loaded by shim under Secure Boot).\n"
            "set timeout=3\n"
            "set default=0\n"
            "menuentry \"SevynOS\" {\n"
            "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A\n"
            "    initrd /initramfs.cpio.gz\n"
            "}\n")
        (tmp / f"os-version-{tag}").write_text(f"geo-{tag}-1\n")
        (tmp / f"health-{tag}.log").write_text("")
        (tmp / f"mounts-{tag}").write_text(
            f"{tmp / 'data-dev'} {gd} ext4 rw 0 0\n")
        if not with_good_slot:
            (gd / "slots" / "A" / "vmlinuz").unlink()
            (gd / "slots" / "A" / "initramfs.cpio.gz").unlink()
        return gd, gesp, kern_b_geo, init_b_geo

    def geo_env(tag, gd, gesp, esp_bytes):
        return {
            "SEVYN_UPDATE_SOCK": str(tmp / f"update-geo-{tag}.sock"),
            "SEVYN_UPDATE_DATA": str(gd),
            "SEVYN_UPDATE_TRUSTED_KEYS":
                str(tmp / "trusted-update-keys.json"),
            "SEVYN_UPDATE_VERSION_FILE": str(tmp / f"os-version-{tag}"),
            "SEVYN_UPDATE_TMP": str(tmp / "dl"),
            "SEVYN_UPDATE_HEALTH_FILE": str(tmp / f"health-{tag}.log"),
            "SEVYN_UPDATE_SLOT": "A",
            "SEVYN_UPDATE_ESP_DIR": str(gesp),
            "SEVYN_UPDATE_ESP_SIZE_BYTES": str(esp_bytes),
            # The fixture data dir sits on the host tmpfs, not a
            # sized data disk; fake its free space like the ESP's
            # (the data pre-check has its own dedicated case).
            "SEVYN_UPDATE_DATA_FREE_BYTES": str(4 * 1024 ** 3),
            "SEVYN_UPDATE_PROC_MOUNTS": str(tmp / f"mounts-{tag}"),
            "SEVYN_UPDATE_BY_PARTUUID_DIR": str(tmp / "by-partuuid"),
            "SEVYN_UPDATE_CHECK_INTERVAL_SECS": "0",
        }

    def geo_reboots():
        return len(reboot_marker.read_text().splitlines()) \
            if reboot_marker.exists() else 0

    def geo_apply_done(daemon, timeout=60.0):
        """Deferred reboot: poll STATUS for restart-pending, then
        send RESTART (the reboot marker follows)."""
        end = time.time() + timeout
        while time.time() < end:
            if "phase=restart-pending" in daemon.sock("STATUS"):
                return daemon.sock("RESTART").startswith("OK restarting")
            time.sleep(0.1)
        return False

    def geo_wait_reboot(n_before, timeout=60.0):
        # 60 s, not 30 s: the same forked-stub race as the bad-apply
        # poll — under load the reboot marker lands >30 s late
        # (#236 m12: the geometry-degraded reboot missed its 30 s
        # window; #148 M7 att1 saw an ESP reboot >30 s late, which
        # is why the ESP poll is already 60 s). A late geometry
        # reboot also trips the following no-fit check (the late
        # line increments the count after no-fit read it).
        end = time.time() + timeout
        while time.time() < end:
            if geo_reboots() > n_before:
                return True
            time.sleep(0.1)
        return False

    # Case 1 — fits with the reworked order, would overflow the old
    # three-copy order: the update lands and .prev is preserved.
    gd1, gesp1, kern_b1, init_b1 = geo_fixture("fits", 144 * 1024 * 1024)
    master3, slave3 = pty.openpty()
    env_geo1 = geo_env("fits", gd1, gesp1, 144 * 1024 * 1024)
    env_geo1["SEVYN_UPDATE_CTL"] = os.ttyname(slave3)
    d_geo1 = Daemon(tmp, env_geo1)
    check("geometry: daemon starts (144 MiB ESP)", d_geo1.start())
    write_feed(server_dir, key_file, "geo-fits-2", "nightly",
               artifacts_for(kern_b1, init_b1))
    n_rb = geo_reboots()
    check("geometry: APPLY accepted",
          d_geo1.sock("APPLY") == "OK applying geo-fits-2")
    check("geometry: apply requested a reboot",
          geo_apply_done(d_geo1) and geo_wait_reboot(n_rb))
    st_geo1 = json.loads((gd1 / "slot-state.json").read_text())
    check("geometry: apply flipped state to B (good stays A)",
          st_geo1["active"] == "B" and st_geo1["good"] == "A" and
          st_geo1["version"] == "geo-fits-2", str(st_geo1))
    check("geometry: ESP /vmlinuz is the new kernel",
          sha256_file(gesp1 / "vmlinuz") == sha256_file(kern_b1))
    check("geometry: ESP /initramfs.cpio.gz is the new initramfs",
          sha256_file(gesp1 / "initramfs.cpio.gz") ==
          sha256_file(init_b1))
    check("geometry: ESP /vmlinuz.prev preserves the old kernel",
          sha256_file(gesp1 / "vmlinuz.prev") ==
          sha256_file(kern_a_geo))
    check("geometry: ESP /initramfs.prev.cpio.gz preserves the old "
          "initramfs",
          sha256_file(gesp1 / "initramfs.prev.cpio.gz") ==
          sha256_file(init_a_geo))
    grub_geo1 = (gesp1 / "EFI" / "ubuntu" / "grub.cfg").read_text()
    check("geometry: grub.cfg keeps the previous entry",
          "linux /vmlinuz.prev console=tty0 console=ttyS0 sevyn.slot=A"
          in grub_geo1 and
          "initrd /initramfs.prev.cpio.gz" in grub_geo1, grub_geo1)
    check("geometry: ESP sync leaves no temp files",
          not list(gesp1.glob("*.tmp.*")))
    d_geo1.stop()
    os.close(master3)
    os.close(slave3)
    shutil.rmtree(gd1)
    shutil.rmtree(gesp1)

    # Case 2 — too small even for the reworked order: the update is
    # refused LOUDLY before copying anything. The ESP stays
    # byte-identical and the slot state is not flipped.
    gd2, gesp2, kern_b2, init_b2 = geo_fixture("nofit", 96 * 1024 * 1024)
    grub_before = (gesp2 / "EFI" / "ubuntu" / "grub.cfg").read_text()
    master4, slave4 = pty.openpty()
    env_geo2 = geo_env("nofit", gd2, gesp2, 96 * 1024 * 1024)
    env_geo2["SEVYN_UPDATE_CTL"] = os.ttyname(slave4)
    d_geo2 = Daemon(tmp, env_geo2)
    check("geometry no-fit: daemon starts (96 MiB ESP)", d_geo2.start())
    write_feed(server_dir, key_file, "geo-nofit-2", "nightly",
               artifacts_for(kern_b2, init_b2))
    n_rb = geo_reboots()
    # APPLY pre-check (2026-12-11): refuses synchronously with the
    # reason in the reply, before downloading — and persists it.
    reply_nofit = d_geo2.sock("APPLY")
    check("geometry no-fit: APPLY refused up front",
          reply_nofit.startswith("ERR ESP sync needs") and
          "refusing before downloading" in reply_nofit, reply_nofit)
    check("geometry no-fit: refusal persisted to data disk",
          (gd2 / "update-last-failure").exists() and
          "ESP sync needs" in
          (gd2 / "update-last-failure").read_text())
    time.sleep(1.0)
    check("geometry no-fit: no reboot requested",
          geo_reboots() == n_rb)
    st_geo2 = json.loads((gd2 / "slot-state.json").read_text())
    check("geometry no-fit: slot state not flipped",
          st_geo2["active"] == "A" and st_geo2["good"] == "A" and
          st_geo2["version"] == "geo-nofit-1", str(st_geo2))
    check("geometry no-fit: ESP /vmlinuz unchanged",
          sha256_file(gesp2 / "vmlinuz") ==
          sha256_file(kern_a_geo))
    check("geometry no-fit: ESP /initramfs.cpio.gz unchanged",
          sha256_file(gesp2 / "initramfs.cpio.gz") ==
          sha256_file(init_a_geo))
    check("geometry no-fit: no .prev files created",
          not (gesp2 / "vmlinuz.prev").exists() and
          not (gesp2 / "initramfs.prev.cpio.gz").exists())
    check("geometry no-fit: grub.cfg unchanged",
          (gesp2 / "EFI" / "ubuntu" / "grub.cfg").read_text() ==
          grub_before)
    check("geometry no-fit: ESP sync leaves no temp files",
          not list(gesp2.glob("*.tmp.*")))
    d_geo2.stop()
    os.close(master4)
    os.close(slave4)
    shutil.rmtree(gd2)
    shutil.rmtree(gesp2)

    # Case 3 — the good slot's files are gone: .prev degrades
    # explicitly. The update still lands, the GRUB "previous" entry
    # is omitted, and the degradation is logged loudly.
    gd3, gesp3, kern_b3, init_b3 = geo_fixture(
        "degraded", 144 * 1024 * 1024, with_good_slot=False)
    master5, slave5 = pty.openpty()
    env_geo3 = geo_env("degraded", gd3, gesp3, 144 * 1024 * 1024)
    env_geo3["SEVYN_UPDATE_CTL"] = os.ttyname(slave5)
    d_geo3 = Daemon(tmp, env_geo3)
    check("geometry degraded: daemon starts", d_geo3.start())
    write_feed(server_dir, key_file, "geo-degraded-2", "nightly",
               artifacts_for(kern_b3, init_b3))
    n_rb = geo_reboots()
    check("geometry degraded: APPLY accepted",
          d_geo3.sock("APPLY") == "OK applying geo-degraded-2")
    check("geometry degraded: apply requested a reboot",
          geo_apply_done(d_geo3) and geo_wait_reboot(n_rb),
          f"reboots={geo_reboots()}")
    check("geometry degraded: degradation is logged loudly",
          d_geo3.watcher.wait_for("previous' entry will be omitted",
                                  timeout=15))
    st_geo3 = json.loads((gd3 / "slot-state.json").read_text())
    check("geometry degraded: apply flipped state to B",
          st_geo3["active"] == "B" and st_geo3["good"] == "A" and
          st_geo3["version"] == "geo-degraded-2", str(st_geo3))
    check("geometry degraded: ESP /vmlinuz is the new kernel",
          sha256_file(gesp3 / "vmlinuz") == sha256_file(kern_b3))
    check("geometry degraded: ESP /initramfs.cpio.gz is the new "
          "initramfs",
          sha256_file(gesp3 / "initramfs.cpio.gz") ==
          sha256_file(init_b3))
    check("geometry degraded: no .prev files on the ESP",
          not (gesp3 / "vmlinuz.prev").exists() and
          not (gesp3 / "initramfs.prev.cpio.gz").exists())
    grub_geo3 = (gesp3 / "EFI" / "ubuntu" / "grub.cfg").read_text()
    check("geometry degraded: grub.cfg has the default entry",
          "linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=B"
          in grub_geo3, grub_geo3)
    check("geometry degraded: grub.cfg omits the previous entry",
          "vmlinuz.prev" not in grub_geo3 and
          "SevynOS (previous)" not in grub_geo3, grub_geo3)
    d_geo3.stop()
    os.close(master5)
    os.close(slave5)
    shutil.rmtree(gd3)
    shutil.rmtree(gesp3)

    # Case 3b — size-based .prev degrade (the exact GF65 scenario,
    # 2026-12-12): the good slot's files EXIST, but the ESP fits
    # the new boot set and not the .prev re-creation. The update
    # must land degraded (no .prev, no "previous" entry, loud log)
    # instead of refusing. Geometry: hard peak 49 + 52 = 101 MiB
    # (+32 margin = 133); .prev peak 53 + 49 = 102 (+32 = 134).
    # An ESP cap of 133.5 MiB discriminates the two.
    esp_3b = 133 * 1024 * 1024 + 512 * 1024
    gd3b, gesp3b, kern_b3b, init_b3b = geo_fixture(
        "prevdegrade", esp_3b)
    master5b, slave5b = pty.openpty()
    env_geo3b = geo_env("prevdegrade", gd3b, gesp3b, esp_3b)
    env_geo3b["SEVYN_UPDATE_CTL"] = os.ttyname(slave5b)
    d_geo3b = Daemon(tmp, env_geo3b)
    check("geometry prev-degrade: daemon starts", d_geo3b.start())
    write_feed(server_dir, key_file, "geo-prevdegrade-2", "nightly",
               artifacts_for(kern_b3b, init_b3b))
    n_rb = geo_reboots()
    check("geometry prev-degrade: APPLY accepted (not refused)",
          d_geo3b.sock("APPLY") == "OK applying geo-prevdegrade-2")
    check("geometry prev-degrade: apply requested a reboot",
          geo_apply_done(d_geo3b) and geo_wait_reboot(n_rb),
          f"reboots={geo_reboots()}")
    check("geometry prev-degrade: degrade is logged loudly",
          d_geo3b.watcher.wait_for(
              ".prev re-creation needs", timeout=15))
    st_geo3b = json.loads((gd3b / "slot-state.json").read_text())
    check("geometry prev-degrade: apply flipped state to B",
          st_geo3b["active"] == "B" and st_geo3b["good"] == "A" and
          st_geo3b["version"] == "geo-prevdegrade-2", str(st_geo3b))
    check("geometry prev-degrade: ESP /vmlinuz is the new kernel",
          sha256_file(gesp3b / "vmlinuz") == sha256_file(kern_b3b))
    check("geometry prev-degrade: ESP initramfs is the new one",
          sha256_file(gesp3b / "initramfs.cpio.gz") ==
          sha256_file(init_b3b))
    check("geometry prev-degrade: no .prev files on the ESP",
          not (gesp3b / "vmlinuz.prev").exists() and
          not (gesp3b / "initramfs.prev.cpio.gz").exists())
    grub_geo3b = (gesp3b / "EFI" / "ubuntu" / "grub.cfg").read_text()
    check("geometry prev-degrade: grub.cfg omits previous entry",
          "vmlinuz.prev" not in grub_geo3b and
          "SevynOS (previous)" not in grub_geo3b, grub_geo3b)
    check("geometry prev-degrade: ESP sync leaves no temp files",
          not list(gesp3b.glob("*.tmp.*")))
    d_geo3b.stop()
    os.close(master5b)
    os.close(slave5b)
    shutil.rmtree(gd3b)
    shutil.rmtree(gesp3b)

    # Case 4 — a big preserved menu: the old fixed 2048-byte grub.cfg
    # buffer refused the whole update ("grub.cfg too long") once the
    # preserved other-OS entries passed ~1.4 KiB. The menu is now
    # built on the heap, so the update lands and every other entry
    # survives verbatim.
    gd4, gesp4, kern_b4, init_b4 = geo_fixture("bigmenu", 144 * 1024 * 1024)
    other_entries = (
        "menuentry \"Windows 11\" {\n"
        "    chainloader /EFI/Microsoft/Boot/bootmgfw.efi\n"
        "}\n" +
        "".join(
            f"menuentry \"Other OS {i}\" {{\n"
            f"    linux /vmlinuz-{i} root=UUID=11111111-1111-1111-1111-"
            f"11111111111{i} ro quiet splash\n"
            "    initrd /initrd.img\n"
            "}\n" for i in range(14)))
    assert len(other_entries) > 1600, len(other_entries)
    grub4_path = gesp4 / "EFI" / "ubuntu" / "grub.cfg"
    grub4_path.write_text(grub4_path.read_text() + other_entries)
    master6, slave6 = pty.openpty()
    env_geo4 = geo_env("bigmenu", gd4, gesp4, 144 * 1024 * 1024)
    env_geo4["SEVYN_UPDATE_CTL"] = os.ttyname(slave6)
    d_geo4 = Daemon(tmp, env_geo4)
    check("big menu: daemon starts", d_geo4.start())
    write_feed(server_dir, key_file, "geo-bigmenu-2", "nightly",
               artifacts_for(kern_b4, init_b4))
    n_rb = geo_reboots()
    check("big menu: APPLY accepted",
          d_geo4.sock("APPLY") == "OK applying geo-bigmenu-2")
    check("big menu: apply requested a reboot",
          geo_apply_done(d_geo4) and geo_wait_reboot(n_rb))
    st_geo4 = json.loads((gd4 / "slot-state.json").read_text())
    check("big menu: apply flipped state to B",
          st_geo4["active"] == "B" and st_geo4["good"] == "A" and
          st_geo4["version"] == "geo-bigmenu-2", str(st_geo4))
    grub_geo4 = grub4_path.read_text()
    check("big menu: grub.cfg exceeds the old 2048-byte cap",
          len(grub_geo4) > 2048, str(len(grub_geo4)))
    check("big menu: every other entry preserved verbatim",
          all(entry in grub_geo4 for entry in
              other_entries.split("menuentry ")[1:]) and
          "menuentry \"Windows 11\" {" in grub_geo4, grub_geo4)
    check("big menu: default entry boots the new slot",
          "linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=B"
          in grub_geo4, grub_geo4)
    d_geo4.stop()
    os.close(master6)
    os.close(slave6)
    shutil.rmtree(gd4)
    shutil.rmtree(gesp4)

    # Case 5 — transient download failure: the feed fetch fails
    # once (HTTP 500), then works. The old single attempt killed
    # the whole apply; the retry wrapper (3 attempts, 1 s apart)
    # lands the update and logs the failed attempt. The failure is
    # server-side (the handler 500s the first /updates.json
    # fetch) — the old wget-wrapper hook died with the wget
    # subprocess, and the retry must be proven against the
    # transport, not against a shimmed binary.
    server.fail_feed_once = True
    gd5, gesp5, kern_b5, init_b5 = geo_fixture("retry", 144 * 1024 * 1024)
    master7, slave7 = pty.openpty()
    env_geo5 = geo_env("retry", gd5, gesp5, 144 * 1024 * 1024)
    env_geo5["SEVYN_UPDATE_CTL"] = os.ttyname(slave7)
    d_geo5 = Daemon(tmp, env_geo5)
    check("retry: daemon starts", d_geo5.start())
    write_feed(server_dir, key_file, "geo-retry-2", "nightly",
               artifacts_for(kern_b5, init_b5))
    n_rb = geo_reboots()
    check("retry: APPLY accepted",
          d_geo5.sock("APPLY") == "OK applying geo-retry-2")
    check("retry: failed attempt is logged",
          d_geo5.watcher.wait_for("download attempt 1/3 failed",
                                  timeout=15))
    check("retry: apply requested a reboot",
          geo_apply_done(d_geo5) and geo_wait_reboot(n_rb))
    st_geo5 = json.loads((gd5 / "slot-state.json").read_text())
    check("retry: apply flipped state to B",
          st_geo5["active"] == "B" and st_geo5["good"] == "A" and
          st_geo5["version"] == "geo-retry-2", str(st_geo5))
    d_geo5.stop()
    os.close(master7)
    os.close(slave7)
    shutil.rmtree(gd5)
    shutil.rmtree(gesp5)

    # Case 6 — HTTPS feed: the in-daemon OpenSSL fetch.
    #
    # The GF65's BusyBox wget can never fetch HTTPS (its built-in
    # TLS cannot handshake against a modern server), so the daemon
    # fetches with OpenSSL and verifies the peer against a CA
    # bundle. This serves the feed over TLS from a local server
    # (cert signed by a test CA the daemon trusts): CHECK returns
    # the available version, a 302 redirect is followed (the real
    # nightly feed URL is a releases/download link that 302s to
    # the asset host), and APPLY downloads the artifacts. A 302
    # carrying overlong headers (GitHub's Content-Security-Policy
    # is ~4.2 KiB) must not fail the fetch — the daemon skips
    # header lines it does not need. A feed
    # served with a cert from an untrusted CA is refused
    # (fail-closed). The test shadows `wget` with the BusyBox
    # binary for this section: the old daemon would then fail
    # exactly like the GF65 (regression detection — the host's
    # GNU wget would mask the bug); the new daemon never execs
    # wget at all, so the shadow is inert for it.
    assert shutil.which("openssl"), "openssl missing (test needs it)"

    class TLSHandler(Handler):
        def do_GET(self):
            if self.path == "/redirect-feed.json":
                self.send_response(302)
                self.send_header("Location", "/updates.json")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if self.path == "/long-headers.json":
                # GitHub's releases/download 302 carries a ~4.2 KiB
                # Content-Security-Policy header; the old 4 KiB
                # header-line cap made the daemon fail the fetch as
                # "truncated HTTP headers". The 5 KiB CSP below
                # mimics it; the 20 KiB junk header exercises the
                # skip path for lines over even the enlarged 16 KiB
                # buffer.
                self.send_response(302)
                self.send_header("Location", "/updates.json")
                self.send_header("Content-Security-Policy",
                                 "default-src 'none'; " + "x" * 5000)
                self.send_header("X-Long-Junk", "y" * 20000)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            return super().do_GET()

    def make_tls_certs(tag):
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

    def make_tls_server(cert, key):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(str(cert), str(key))
        srv = ThreadingHTTPServer(("127.0.0.1", 0), TLSHandler)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv

    ca_crt, srv_crt, srv_key = make_tls_certs("good")
    tls_server = make_tls_server(srv_crt, srv_key)
    tls_port = tls_server.server_address[1]
    tls_feed = f"https://127.0.0.1:{tls_port}/updates.json"
    tls_redirect = f"https://127.0.0.1:{tls_port}/redirect-feed.json"
    bad_ca, bad_crt, bad_key = make_tls_certs("bad")
    bad_server = make_tls_server(bad_crt, bad_key)
    bad_port = bad_server.server_address[1]
    bad_feed = f"https://127.0.0.1:{bad_port}/updates.json"

    busybox = shutil.which("busybox")
    if busybox:
        (tmp / "bin" / "wget").symlink_to(busybox)

    # Fresh daemon trusting only the test CA (geo fixture for the
    # ESP the apply needs).
    gd6, gesp6, kern_b6, init_b6 = geo_fixture("https", 144 * 1024 * 1024)
    master8, slave8 = pty.openpty()
    env_https = geo_env("https", gd6, gesp6, 144 * 1024 * 1024)
    env_https["SEVYN_UPDATE_CTL"] = os.ttyname(slave8)
    env_https["SEVYN_UPDATE_CA_BUNDLE"] = str(ca_crt)
    d_https = Daemon(tmp, env_https)
    check("https: daemon starts", d_https.start())
    write_feed(server_dir, key_file, "geo-https-2", "nightly",
               artifacts_for(kern_b6, init_b6,
                             base=f"https://127.0.0.1:{tls_port}"))
    check("https: URL verb accepts the TLS feed",
          d_https.sock(f"URL {tls_feed}") == f"OK url {tls_feed}")
    check("https: CHECK returns the available version",
          d_https.sock("CHECK") == "OK available geo-https-2")
    check("https: redirect is followed",
          d_https.sock(f"URL {tls_redirect}") == f"OK url {tls_redirect}"
          and d_https.sock("CHECK") == "OK available geo-https-2")
    check("https: URL verb back to the TLS feed",
          d_https.sock(f"URL {tls_feed}") == f"OK url {tls_feed}")
    n_rb = geo_reboots()
    check("https: APPLY accepted",
          d_https.sock("APPLY") == "OK applying geo-https-2")
    check("https: apply requested a reboot",
          geo_apply_done(d_https) and geo_wait_reboot(n_rb),
          f"reboots={geo_reboots()}")
    st_https = json.loads((gd6 / "slot-state.json").read_text())
    check("https: apply flipped state to B",
          st_https["active"] == "B" and st_https["good"] == "A" and
          st_https["version"] == "geo-https-2", str(st_https))
    # Simulate the reboot RESTART requested: a fresh daemon booted
    # into slot B (restartPending clears; the old daemon stayed
    # restart-pending because the reboot stub never rebooted).
    d_https.stop()
    (tmp / "os-version-https").write_text("geo-https-2\n")
    env_https2 = dict(env_https)
    env_https2["SEVYN_UPDATE_SLOT"] = "B"
    d_https = Daemon(tmp, env_https2)
    check("https: daemon restarts on slot B, pending cleared",
          d_https.start() and
          "phase=idle" in d_https.sock("STATUS"))
    # Negative control: an untrusted cert is refused, fail-closed.
    check("https: untrusted cert refused",
          d_https.sock(f"URL {bad_feed}") == f"OK url {bad_feed}" and
          "verification failed" in d_https.sock("CHECK"))
    st_https = json.loads((gd6 / "slot-state.json").read_text())
    check("https: refused feed changed nothing",
          st_https["version"] == "geo-https-2" and st_https["active"] == "B",
          str(st_https))
    # The daemon survives the refused attempt.
    # (Now running geo-https-2 after the simulated reboot, so the
    # same feed reports none, not available.)
    check("https: CHECK works after the refusal",
          d_https.sock(f"URL {tls_feed}") == f"OK url {tls_feed}" and
          d_https.sock("CHECK") == "OK none geo-https-2")
    # Long headers: the GF65's update check failed on GitHub's 302
    # because its Content-Security-Policy header (~4.2 KiB) exceeded
    # the daemon's 4 KiB header-line cap ("truncated HTTP headers").
    # The 302 below carries a 5 KiB CSP plus a 20 KiB junk header;
    # CHECK must still return the new version and APPLY must work.
    write_feed(server_dir, key_file, "geo-https-3", "nightly",
               artifacts_for(kern_b6, init_b6,
                             base=f"https://127.0.0.1:{tls_port}"))
    long_headers = f"https://127.0.0.1:{tls_port}/long-headers.json"
    check("https: long-header 302 is followed",
          d_https.sock(f"URL {long_headers}") == f"OK url {long_headers}"
          and d_https.sock("CHECK") == "OK available geo-https-3")
    n_rb = geo_reboots()
    lh_reply = d_https.sock("APPLY")
    check("https: APPLY through long headers accepted",
          lh_reply == "OK applying geo-https-3", lh_reply)
    check("https: apply through long headers requested a reboot",
          geo_apply_done(d_https) and geo_wait_reboot(n_rb),
          f"reboots={geo_reboots()}")
    st_https = json.loads((gd6 / "slot-state.json").read_text())
    # NB: "good" stays A — APPLY never moves it; only a booted
    # health READY marks a slot good (cf. "health READY marks slot
    # B good" above). B never reached READY in this fixture, so
    # the install target is opposite-of-good (B, overwriting the
    # unproven trial), never the good fallback A.
    check("https: apply through long headers stays in trial slot B",
          st_https["active"] == "B" and st_https["good"] == "A" and
          st_https["version"] == "geo-https-3", str(st_https))
    d_https.stop()
    os.close(master8)
    os.close(slave8)
    tls_server.shutdown()
    bad_server.shutdown()
    if busybox:
        (tmp / "bin" / "wget").unlink()
    shutil.rmtree(gd6)
    shutil.rmtree(gesp6)

    # --- slow apply: live CLI output + heartbeat + parent reboot ---
    # The silence bug: `update apply` printed nothing on the GF65
    # before rebooting. Two causes — (1) the CLI's apply-loop prints
    # sat in glibc's fully-buffered stdout (the Terminal captures
    # the CLI through a pipe) until the CLI exited, and the reboot
    # killed it first; (2) the daemon's EVENT APPLIED only ever
    # fired from the reaper, which the child's own execlp("reboot")
    # could never reach on-device (the harness reboot stub exits 0,
    # masking it). The fix: fflush after each CLI print, the child
    # exits 0 and the parent broadcasts EVENT APPLIED, flushes, then
    # reboots — plus a progress heartbeat while the download runs.
    # This section proves all three against a trickling server: the
    # CLI must print "applying ..." and a heartbeat line WHILE the
    # download is still running (not only at exit), and the daemon
    # log must show UPDATE APPLY REBOOTING after UPDATE APPLIED
    # (the parent, not the child, performed the reboot).
    kern_slow = big_image("vmlinuz-slow", 1024 * 1024, "VMLINUZ-SLOW\n")
    init_slow = big_image("initramfs-slow.cpio.gz", 1024 * 1024,
                          "INITRAMFS-SLOW\n")
    dslow = tmp / "data-slow"
    (dslow / "slots" / "A").mkdir(parents=True)
    (dslow / "slots" / "B").mkdir(parents=True)
    (dslow / "slot-state.json").write_text(json.dumps(
        {"active": "A", "good": "A", "attempts": 0,
         "version": "m8-slow-1"}, indent=2) + "\n")
    (dslow / "update-config.json").write_text(json.dumps(
        {"channel": "nightly", "url": feed_url}, indent=2) + "\n")
    (tmp / "os-version-slow").write_text("m8-slow-1\n")
    (tmp / "health-slow.log").write_text("")
    master_slow, slave_slow = pty.openpty()
    env_slow = {
        "SEVYN_UPDATE_SOCK": str(tmp / "update-slow.sock"),
        "SEVYN_UPDATE_DATA": str(dslow),
        "SEVYN_UPDATE_TRUSTED_KEYS":
            str(tmp / "trusted-update-keys.json"),
        "SEVYN_UPDATE_VERSION_FILE": str(tmp / "os-version-slow"),
        "SEVYN_UPDATE_TMP": str(tmp / "dl"),
        "SEVYN_UPDATE_HEALTH_FILE": str(tmp / "health-slow.log"),
        "SEVYN_UPDATE_SLOT": "A",
        "SEVYN_UPDATE_CTL": os.ttyname(slave_slow),
        "SEVYN_UPDATE_PROGRESS_SECS": "1",
        "SEVYN_UPDATE_CHECK_INTERVAL_SECS": "0",
    }
    d_slow = Daemon(tmp, env_slow)
    check("slow: daemon starts", d_slow.start())
    write_feed(server_dir, key_file, "m8-slow-2", "nightly",
               artifacts_for(kern_slow, init_slow,
                             base=f"http://127.0.0.1:{port}/slow"))
    n_rb_slow = geo_reboots()
    cli_env_slow = dict(os.environ)
    cli_env_slow["SEVYN_UPDATE_SOCK"] = str(tmp / "update-slow.sock")
    proc_slow = subprocess.Popen(
        [str(cli_bin), "update", "apply", "--restart"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        env=cli_env_slow)
    # (line, arrival time): the "applying" line must arrive seconds
    # before the process exits to prove live output — without the
    # fflush fix the CLI's whole stdout arrives in one burst at
    # exit, so an arrival-time margin (not proc.poll(), which races
    # the reaper) is what discriminates the fix.
    slow_lines = []

    def _read_slow():
        for raw in proc_slow.stdout:
            slow_lines.append((raw.rstrip("\n"), time.time()))

    slow_reader = threading.Thread(target=_read_slow, daemon=True)
    slow_reader.start()
    try:
        rc_slow = proc_slow.wait(timeout=90)
    except subprocess.TimeoutExpired:
        proc_slow.kill()
        rc_slow = "timeout"
    t_exit_slow = time.time()
    slow_reader.join(timeout=5)
    slow_text = "\n".join(ln for ln, _ in slow_lines)
    check("slow: CLI apply exits 0", rc_slow == 0, str(rc_slow))
    check("slow: CLI prints applying while still running",
          any("applying m8-slow-2" in ln and t_exit_slow - t >= 1.0
              for ln, t in slow_lines), slow_text[:300])
    applied_idx = next(
        (i for i, (ln, _) in enumerate(slow_lines)
         if "applied m8-slow-2 B" in ln), None)
    check("slow: CLI prints applied",
          applied_idx is not None, slow_text[:300])
    n_heartbeat = sum(
        1 for i, (ln, _) in enumerate(slow_lines)
        if ln.startswith("downloading ") and "%" in ln and
        (applied_idx is None or i < applied_idx))
    check("slow: percent progress printed before applied",
          n_heartbeat >= 1, slow_text[:300])
    check("slow: apply requested a reboot",
          geo_wait_reboot(n_rb_slow))
    slow_log = d_slow.watcher.text()
    check("slow: parent rebooted after broadcasting APPLIED",
          "UPDATE APPLIED m8-slow-2 slot=B" in slow_log and
          "UPDATE APPLY REBOOTING" in slow_log and
          slow_log.index("UPDATE APPLIED m8-slow-2 slot=B") <
          slow_log.index("UPDATE APPLY REBOOTING"),
          slow_log[-400:])
    st_slow = json.loads((dslow / "slot-state.json").read_text())
    check("slow: state flipped to B (good stays A)",
          st_slow["active"] == "B" and st_slow["good"] == "A" and
          st_slow["version"] == "m8-slow-2", str(st_slow))
    d_slow.stop()
    os.close(master_slow)
    os.close(slave_slow)
    shutil.rmtree(dslow)

    # --- update UI PR1: progress, cancel, deferred restart, ------
    # --- periodic check, statusd keys, failure reason -------------
    # Fake statusd: captures the SET lines sevyn-updated publishes.
    statusd_sock = tmp / "status.sock"
    statusd_lines = []
    statusd_stop = [False]

    def fake_statusd():
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(str(statusd_sock))
        srv.listen(16)
        srv.settimeout(0.5)
        while not statusd_stop[0]:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                data = b""
                conn.settimeout(2)
                while b"\n" not in data:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                for ln in data.decode(errors="replace").splitlines():
                    if ln.strip():
                        statusd_lines.append(ln.strip())
            except OSError:
                pass
            finally:
                conn.close()
        srv.close()

    threading.Thread(target=fake_statusd, daemon=True).start()
    for _ in range(50):
        if statusd_sock.exists():
            break
        time.sleep(0.1)

    dui = tmp / "data-ui"
    (dui / "slots" / "A").mkdir(parents=True)
    (dui / "slots" / "B").mkdir(parents=True)
    (dui / "slot-state.json").write_text(json.dumps(
        {"active": "A", "good": "A", "attempts": 0,
         "version": "ui-1"}, indent=2) + "\n")
    (dui / "update-config.json").write_text(json.dumps(
        {"channel": "nightly", "url": feed_url}, indent=2) + "\n")
    (tmp / "os-version-ui").write_text("ui-1\n")
    (tmp / "health-ui.log").write_text("")
    master_ui, slave_ui = pty.openpty()
    env_ui = {
        "SEVYN_UPDATE_SOCK": str(tmp / "update-ui.sock"),
        "SEVYN_UPDATE_DATA": str(dui),
        "SEVYN_UPDATE_TRUSTED_KEYS":
            str(tmp / "trusted-update-keys.json"),
        "SEVYN_UPDATE_VERSION_FILE": str(tmp / "os-version-ui"),
        "SEVYN_UPDATE_TMP": str(tmp / "dl"),
        "SEVYN_UPDATE_HEALTH_FILE": str(tmp / "health-ui.log"),
        "SEVYN_UPDATE_SLOT": "A",
        "SEVYN_UPDATE_CTL": os.ttyname(slave_ui),
        "SEVYN_UPDATE_PROGRESS_SECS": "1",
        # Periodic-check hook: first check after 1 s, then every 3 s.
        "SEVYN_UPDATE_CHECK_INITIAL_SECS": "1",
        "SEVYN_UPDATE_CHECK_INTERVAL_SECS": "3",
        "SEVYN_STATUS_SOCK": str(statusd_sock),
    }
    # Slow artifacts so progress + cancel are observable mid-download.
    write_feed(server_dir, key_file, "ui-2", "nightly",
               artifacts_for(kern_slow, init_slow,
                             base=f"http://127.0.0.1:{port}/slow"))
    d_ui = Daemon(tmp, env_ui)
    check("ui: daemon starts", d_ui.start())

    def status_fields(daemon):
        out = {}
        for tok in daemon.sock("STATUS").split(" "):
            if "=" in tok:
                k, v = tok.split("=", 1)
                out[k] = v
        return out

    # Periodic check: no manual CHECK — available + last_checked
    # appear on their own, and last_checked advances on the cadence.
    avail_seen = False
    first_checked = 0
    for _ in range(150):
        f = status_fields(d_ui)
        if f.get("available") == "ui-2" and \
                int(f.get("last_checked", "0")) > 0:
            avail_seen = True
            first_checked = int(f["last_checked"])
            break
        time.sleep(0.1)
    check("ui: background check finds ui-2 without a manual CHECK",
          avail_seen)
    advanced = False
    for _ in range(100):
        if int(status_fields(d_ui).get("last_checked", "0")) > \
                first_checked:
            advanced = True
            break
        time.sleep(0.1)
    check("ui: background check repeats on the interval", advanced)
    check("ui: statusd got update.available + update.phase",
          "SET update.available ui-2" in statusd_lines and
          "SET update.phase idle" in statusd_lines,
          str(statusd_lines[-6:]))

    # Progress + cancel: subscribe, APPLY the slow feed, watch
    # enriched PROGRESS events + STATUS, then CANCEL mid-download.
    sub = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sub.settimeout(30)
    sub.connect(str(tmp / "update-ui.sock"))
    sub.sendall(b"SUBSCRIBE\nAPPLY\n")
    sub_buf = b""
    sub_lines = []

    def sub_read_until(needle, timeout=30.0):
        nonlocal sub_buf
        end = time.time() + timeout
        while time.time() < end:
            for ln in sub_lines:
                if needle in ln:
                    return ln
            try:
                chunk = sub.recv(4096)
            except socket.timeout:
                break
            if not chunk:
                break
            sub_buf += chunk
            while b"\n" in sub_buf:
                ln, sub_buf = sub_buf.split(b"\n", 1)
                sub_lines.append(ln.decode().strip())
        for ln in sub_lines:
            if needle in ln:
                return ln
        return None

    prog = sub_read_until("phase=downloading", timeout=30)
    check("ui: PROGRESS event carries phase/bytes/percent/speed",
          prog is not None and "bytes_done=" in prog and
          "bytes_total=" in prog and "percent=" in prog and
          "speed_bps=" in prog and "last_movement=" in prog,
          str(sub_lines[:6]))
    mid = status_fields(d_ui)
    check("ui: STATUS mid-download shows phase + totals",
          mid.get("phase") in ("downloading", "verifying") and
          int(mid.get("bytes_total", "0")) > 0 and
          mid.get("applying") == "yes", str(mid))
    check("ui: CANCEL accepted mid-download",
          d_ui.sock("CANCEL") == "OK cancelling")
    cancelled = sub_read_until("EVENT APPLY CANCELLED", timeout=15)
    check("ui: EVENT APPLY CANCELLED broadcast", cancelled is not None,
          str(sub_lines[-4:]))
    after = status_fields(d_ui)
    check("ui: after cancel phase=idle, still available, no flip",
          after.get("phase") == "idle" and
          after.get("applying") == "no" and
          after.get("available") == "ui-2" and
          json.loads((dui / "slot-state.json").read_text())
          ["active"] == "A", str(after))
    check("ui: cancel cleans temp downloads",
          not list((tmp / "dl").glob("vmlinuz.*")) and
          not list((tmp / "dl").glob("initramfs.*")),
          str(list((tmp / "dl").iterdir())))
    check("ui: CANCEL with nothing running refused",
          d_ui.sock("CANCEL") == "ERR not-applying")
    check("ui: RESTART with nothing pending refused",
          d_ui.sock("RESTART") == "ERR no-restart-pending")

    # Deferred restart: APPLY to completion — no reboot, phase
    # restart-pending, APPLY/CANCEL refused, persisted across a
    # daemon restart, CLI restart finally reboots.
    n_rb_ui = geo_reboots()
    sub_lines.clear()
    sub.sendall(b"APPLY\n")
    applied_ui = sub_read_until("EVENT RESTART PENDING ui-2",
                                timeout=60)
    check("ui: apply ends in EVENT RESTART PENDING",
          applied_ui is not None and
          any("EVENT APPLIED ui-2 B" in ln for ln in sub_lines),
          str(sub_lines[-6:]))
    time.sleep(1.0)
    check("ui: no auto-reboot while restart-pending",
          geo_reboots() == n_rb_ui)
    pend = status_fields(d_ui)
    check("ui: STATUS restart-pending fields",
          pend.get("phase") == "restart-pending" and
          pend.get("restart_pending") == "yes" and
          pend.get("percent") == "100", str(pend))
    check("ui: APPLY same version while restart-pending refused",
          d_ui.sock("APPLY") == "ERR restart-pending")
    # A NEWER nightly supersedes the pending slot (the bad-nightly
    # escape: booted "previous", never boot the pending slot).
    # It must land in the pending slot B, preserving good A.
    write_feed(server_dir, key_file, "ui-3", "nightly",
               artifacts_for(kern_v2, init_v2))
    sub_lines.clear()
    sub.sendall(b"APPLY\n")
    applied_ui3 = sub_read_until("EVENT RESTART PENDING ui-3",
                                 timeout=60)
    st_ui = json.loads((dui / "slot-state.json").read_text())
    check("ui: newer nightly supersedes restart-pending slot",
          applied_ui3 is not None and
          any("EVENT APPLIED ui-3 B" in ln for ln in sub_lines) and
          st_ui["active"] == "B" and st_ui["good"] == "A" and
          st_ui["version"] == "ui-3", str(st_ui))
    check("ui: CANCEL while restart-pending refused",
          d_ui.sock("CANCEL") == "ERR not-applying")
    check("ui: slot state persists restartPending",
          json.loads((dui / "slot-state.json").read_text())
          .get("restartPending") is True)
    check("ui: statusd got update.phase restart-pending",
          "SET update.phase restart-pending" in statusd_lines,
          str(statusd_lines[-6:]))
    sub.close()
    d_ui.stop()
    d_ui2 = Daemon(tmp, env_ui)
    check("ui: daemon restarts still restart-pending",
          d_ui2.start() and
          status_fields(d_ui2).get("phase") == "restart-pending")
    cli_env_ui = dict(os.environ)
    cli_env_ui["SEVYN_UPDATE_SOCK"] = str(tmp / "update-ui.sock")
    r = subprocess.run([str(cli_bin), "update", "status"],
                       capture_output=True, text=True, env=cli_env_ui)
    check("ui: CLI status shows phase + restart_pending",
          "phase=restart-pending" in r.stdout and
          "restart_pending=yes" in r.stdout, r.stdout[:300])
    r = subprocess.run([str(cli_bin), "update", "restart"],
                       capture_output=True, text=True, env=cli_env_ui)
    check("ui: CLI restart reboots",
          r.returncode == 0 and "restarting ui-3" in r.stdout and
          geo_wait_reboot(n_rb_ui), r.stdout[:200] + r.stderr[:200])
    d_ui2.stop()
    os.close(master_ui)
    os.close(slave_ui)
    shutil.rmtree(dui)

    # Failure reason: bad-hash apply -> FAILED <reason> + STATUS.
    dui2 = tmp / "data-ui2"
    (dui2 / "slots" / "A").mkdir(parents=True)
    (dui2 / "slots" / "B").mkdir(parents=True)
    (dui2 / "slot-state.json").write_text(json.dumps(
        {"active": "A", "good": "A", "attempts": 0,
         "version": "ui-1"}, indent=2) + "\n")
    (dui2 / "update-config.json").write_text(json.dumps(
        {"channel": "nightly", "url": feed_url}, indent=2) + "\n")
    env_ui2 = dict(env_ui)
    env_ui2["SEVYN_UPDATE_SOCK"] = str(tmp / "update-ui2.sock")
    env_ui2["SEVYN_UPDATE_DATA"] = str(dui2)
    env_ui2["SEVYN_UPDATE_CHECK_INTERVAL_SECS"] = "0"
    master_ui2, slave_ui2 = pty.openpty()
    env_ui2["SEVYN_UPDATE_CTL"] = os.ttyname(slave_ui2)
    d_ui3 = Daemon(tmp, env_ui2)
    check("ui: failure-fixture daemon starts", d_ui3.start())
    arts = artifacts_for(kern_v2, init_v2)
    arts[1]["sha256"] = "0" * 64
    write_feed(server_dir, key_file, "ui-3", "nightly", arts)
    lines = d_ui3.sock_lines(["SUBSCRIBE", "APPLY"], want=8)
    check("ui: EVENT APPLY FAILED carries the reason",
          any(ln.startswith("EVENT APPLY FAILED") and
              "sha256 mismatch" in ln for ln in lines), str(lines))
    fstat = d_ui3.sock("STATUS")
    check("ui: STATUS phase=failed with failure reason",
          "phase=failed" in fstat and
          "failure=" in fstat and "sha256 mismatch" in fstat, fstat)
    r = subprocess.run([str(cli_bin), "update", "cancel"],
                       capture_output=True, text=True,
                       env={**os.environ,
                            "SEVYN_UPDATE_SOCK":
                                str(tmp / "update-ui2.sock")})
    check("ui: CLI cancel with nothing running errors",
          r.returncode == 1 and "not-applying" in r.stderr,
          r.stdout[:200] + r.stderr[:200])
    d_ui3.stop()
    os.close(master_ui2)
    os.close(slave_ui2)
    shutil.rmtree(dui2)
    statusd_stop[0] = True

    # --- resumable downloads + metadata + guards + precheck ------
    def resume_fixture(tag, version, extra_env=None):
        dd = tmp / f"data-{tag}"
        (dd / "slots" / "A").mkdir(parents=True)
        (dd / "slots" / "B").mkdir(parents=True)
        (dd / "slot-state.json").write_text(json.dumps(
            {"active": "A", "good": "A", "attempts": 0,
             "version": version}, indent=2) + "\n")
        (dd / "update-config.json").write_text(json.dumps(
            {"channel": "nightly", "url": feed_url}, indent=2) + "\n")
        (tmp / f"os-version-{tag}").write_text(version + "\n")
        (tmp / f"health-{tag}.log").write_text("")
        mfd, sfd = pty.openpty()
        env = {
            "SEVYN_UPDATE_SOCK": str(tmp / f"update-{tag}.sock"),
            "SEVYN_UPDATE_DATA": str(dd),
            "SEVYN_UPDATE_TRUSTED_KEYS":
                str(tmp / "trusted-update-keys.json"),
            "SEVYN_UPDATE_VERSION_FILE": str(tmp / f"os-version-{tag}"),
            "SEVYN_UPDATE_TMP": str(tmp / "dl"),
            "SEVYN_UPDATE_HEALTH_FILE": str(tmp / f"health-{tag}.log"),
            "SEVYN_UPDATE_SLOT": "A",
            "SEVYN_UPDATE_CTL": os.ttyname(sfd),
            "SEVYN_UPDATE_CHECK_INTERVAL_SECS": "0",
        }
        if extra_env:
            env.update(extra_env)
        return dd, Daemon(tmp, env), mfd, sfd

    def apply_and_wait(daemon, sock_path, needle, timeout=60.0):
        # Subscribe + APPLY, read EVENT lines until needle lands
        # (progress events make a fixed line count brittle).
        sub = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sub.settimeout(timeout)
        sub.connect(str(sock_path))
        sub.sendall(b"SUBSCRIBE\nAPPLY\n")
        buf = b""
        lines = []
        end = time.time() + timeout
        try:
            while time.time() < end:
                if any(needle in ln for ln in lines):
                    break
                try:
                    chunk = sub.recv(4096)
                except socket.timeout:
                    break
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    ln, buf = buf.split(b"\n", 1)
                    lines.append(ln.decode().strip())
        finally:
            sub.close()
        return lines

    kern_r = big_image("vmlinuz-resume", 64 * 1024, "VMLINUZ-RESUME\n")
    init_r = big_image("initramfs-resume.cpio.gz", 512 * 1024,
                       "INITRAMFS-RESUME\n")
    dres, d_res, m_res, s_res = resume_fixture("resume", "res-1")
    check("resume: daemon starts", d_res.start())
    write_feed(server_dir, key_file, "res-2", "nightly",
               artifacts_for(kern_r, init_r,
                             base=f"http://127.0.0.1:{port}/drop"),
               changes=["Browser: YouTube plays with sound",
                        "Music: volume slider"])
    check("resume: CHECK finds res-2",
          d_res.sock("CHECK") == "OK available res-2")
    st_res = d_res.sock("STATUS")
    want_bytes = kern_r.stat().st_size + init_r.stat().st_size
    check("resume: STATUS carries feed metadata before failure=",
          f"download_bytes={want_bytes}" in st_res and
          "published_at=2026-11-07T05:00:00.000Z" in st_res and
          "notes=SevynOS nightly res-2. failure=none" in st_res and
          "changes_version=res-2" in st_res and
          "changes=Browser: YouTube plays with sound\x1f"
          "Music: volume slider" in st_res,
          st_res)
    server.range_seen.clear()
    lines = apply_and_wait(d_res, tmp / "update-resume.sock",
                           "EVENT RESTART PENDING res-2")
    check("resume: dropped download resumes and applies",
          any("EVENT RESTART PENDING res-2" in ln for ln in lines),
          str(lines[-4:]))
    resumed = [rng for path, rng in server.range_seen
               if "initramfs-resume" in path and rng]
    check("resume: retry sent Range from the partial offset",
          len(resumed) >= 1 and
          0 < int(resumed[0].split("=")[1].split("-")[0])
          < init_r.stat().st_size,
          str(server.range_seen))
    check("resume: slot initramfs is byte-identical",
          sha256_file(dres / "slots" / "B" / "initramfs.cpio.gz") ==
          sha256_file(init_r))
    check("resume: downloads cleaned after the flip",
          not list((dres / "update-downloads").glob("*.part")),
          str(list((dres / "update-downloads").iterdir())))
    d_res.stop()
    os.close(m_res)
    os.close(s_res)
    shutil.rmtree(dres)

    # Cancel keeps the partial; guards refuse verbs mid-apply; the
    # next apply resumes from the kept partial via Range.
    dcan, d_can, m_can, s_can = resume_fixture("cancel", "can-1")
    check("cancel-resume: daemon starts", d_can.start())
    write_feed(server_dir, key_file, "can-2", "nightly",
               artifacts_for(kern_slow, init_slow,
                             base=f"http://127.0.0.1:{port}/slow"))
    check("cancel-resume: APPLY starts",
          d_can.sock("APPLY") == "OK applying can-2")
    applying = False
    for _ in range(100):
        if "applying=yes" in d_can.sock("STATUS"):
            applying = True
            break
        time.sleep(0.1)
    check("cancel-resume: apply in flight", applying)
    check("guard: CHECK while applying refused",
          d_can.sock("CHECK") == "ERR already-running")
    check("guard: CHANNEL while applying refused",
          d_can.sock("CHANNEL stable") == "ERR already-running")
    check("guard: URL while applying refused",
          d_can.sock("URL " + feed_url) == "ERR already-running")
    check("guard: RESTART while applying refused",
          d_can.sock("RESTART") == "ERR already-running")
    # Let some bytes land, then cancel.
    time.sleep(1.5)
    check("cancel-resume: CANCEL accepted",
          d_can.sock("CANCEL") == "OK cancelling")
    for _ in range(100):
        if "applying=no" in d_can.sock("STATUS"):
            break
        time.sleep(0.1)
    parts = list((dcan / "update-downloads").glob("*.part"))
    check("cancel-resume: partial kept on the data disk",
          len(parts) >= 1 and
          sum(p.stat().st_size for p in parts) > 0,
          str(parts))
    check("cancel-resume: no temp downloads left in tmp",
          not list((tmp / "dl").glob("vmlinuz.*")) and
          not list((tmp / "dl").glob("initramfs.*")))
    write_feed(server_dir, key_file, "can-2", "nightly",
               artifacts_for(kern_slow, init_slow,
                             base=f"http://127.0.0.1:{port}/range"))
    server.range_seen.clear()
    lines = apply_and_wait(d_can, tmp / "update-cancel.sock",
                           "EVENT RESTART PENDING can-2")
    check("cancel-resume: re-apply completes",
          any("EVENT RESTART PENDING can-2" in ln for ln in lines),
          str(lines[-4:]))
    check("cancel-resume: re-apply resumed with Range",
          any(rng and int(rng.split("=")[1].split("-")[0]) > 0
              for _path, rng in server.range_seen),
          str(server.range_seen))
    d_can.stop()
    os.close(m_can)
    os.close(s_can)
    shutil.rmtree(dcan)

    # Data-disk free-space pre-check refuses before downloading.
    dspc, d_spc, m_spc, s_spc = resume_fixture(
        "space", "spc-1",
        {"SEVYN_UPDATE_DATA_FREE_BYTES": "1048576"})
    check("space: daemon starts", d_spc.start())
    write_feed(server_dir, key_file, "spc-2", "nightly",
               artifacts_for(kern_r, init_r))
    reply = d_spc.sock("APPLY")
    check("space: APPLY refused with plain no-space reason",
          reply.startswith("ERR no space on the data disk"), reply)
    check("space: STATUS phase=failed with the reason",
          "phase=failed" in d_spc.sock("STATUS") and
          "no space on the data disk" in d_spc.sock("STATUS"))
    check("space: nothing downloaded",
          not (dspc / "update-downloads").exists() or
          not list((dspc / "update-downloads").glob("*.part")))
    d_spc.stop()
    os.close(m_spc)
    os.close(s_spc)
    shutil.rmtree(dspc)

    # Last failure is restored into STATUS after a restart.
    dfail, d_fail, m_fail, s_fail = resume_fixture("failback", "fb-1")
    (dfail / "update-last-failure").write_text(
        "download failed: connection dropped\n")
    check("failback: daemon starts", d_fail.start())
    st_fail = d_fail.sock("STATUS")
    check("failback: STATUS restores phase=failed + reason",
          "phase=failed" in st_fail and
          "failure=download failed: connection dropped" in st_fail,
          st_fail)
    d_fail.stop()
    os.close(m_fail)
    os.close(s_fail)
    shutil.rmtree(dfail)


    # --- ESP fail-closed + repair (2026-12-14 GF65) ---------------
    # Partitioned data disk, no ESP anywhere: APPLY must refuse
    # BEFORE the flip. The old shape reported a slot-only success,
    # flipped active/restartPending, and GRUB booted the old
    # kernel forever with attempts stuck at 0.
    (tmp / "mounts-espfail").write_text("")  # filled once dd known
    desp, d_espfail, m_esp, s_esp = resume_fixture("espfail", "esp-1")
    (tmp / "mounts-espfail").write_text(
        f"/dev/nvme0n1p2 {desp} ext4 rw 0 0\n")
    d_espfail.env["SEVYN_UPDATE_PROC_MOUNTS"] = str(
        tmp / "mounts-espfail")
    check("esp-fail: daemon starts", d_espfail.start())
    write_feed(server_dir, key_file, "esp-2", "nightly",
               artifacts_for(kern_r, init_r))
    reply = d_espfail.sock("APPLY", timeout=30.0)
    check("esp-fail: APPLY refused, no ESP on partitioned disk",
          reply.startswith("ERR no ESP found"), reply)
    st_esp = d_espfail.sock("STATUS")
    check("esp-fail: STATUS failed + esp_device=none + reason",
          "phase=failed" in st_esp and "esp_device=none" in st_esp
          and "no ESP found" in st_esp, st_esp)
    state_esp = json.loads((desp / "slot-state.json").read_text())
    check("esp-fail: slot state unflipped, not restart-pending",
          state_esp["active"] == "A"
          and state_esp["version"] == "esp-1"
          and not state_esp.get("restartPending"), str(state_esp))
    esp_log_text = (desp / "update-esp.log").read_text()
    check("esp-fail: refusal + data device in update-esp.log",
          "no ESP found" in esp_log_text
          and "nvme0n1p2" in esp_log_text, esp_log_text[:300])
    check("esp-fail: failure persisted for Settings",
          "no ESP found" in
          (desp / "update-last-failure").read_text())
    check("esp-fail: REPAIR with nothing pending refused",
          d_espfail.sock("REPAIR") == "ERR no-restart-pending")
    d_espfail.stop()
    os.close(m_esp)
    os.close(s_esp)
    shutil.rmtree(desp)

    # Whole-disk data device (QEMU -kernel): slot-only stays
    # legitimate, and says so in the ESP log + STATUS.
    dwhole, d_whole, m_whole, s_whole = resume_fixture(
        "whole", "whole-1")
    (tmp / "mounts-whole").write_text(
        f"/dev/vda {dwhole} ext4 rw 0 0\n")
    d_whole.env["SEVYN_UPDATE_PROC_MOUNTS"] = str(tmp / "mounts-whole")
    check("whole-disk: daemon starts", d_whole.start())
    write_feed(server_dir, key_file, "whole-2", "nightly",
               artifacts_for(kern_r, init_r))
    lines = apply_and_wait(d_whole, tmp / "update-whole.sock",
                           "EVENT RESTART PENDING whole-2")
    check("whole-disk: slot-only apply still lands",
          any("EVENT RESTART PENDING whole-2" in ln for ln in lines),
          str(lines[-4:]))
    st_whole = d_whole.sock("STATUS")
    check("whole-disk: STATUS esp_device + awaiting-restart",
          "esp_device=none-whole-disk" in st_whole
          and "restart_reason=awaiting-restart" in st_whole
          and "booted=A" in st_whole, st_whole)
    check("whole-disk: slot-only choice in update-esp.log",
          "whole disk" in (dwhole / "update-esp.log").read_text())
    check("whole-disk: REPAIR is a slot-only no-op success",
          d_whole.sock("REPAIR").startswith(
              "OK repaired whole-2 esp=none-whole-disk"))
    check("whole-disk: RESTART reboots",
          d_whole.sock("RESTART") == "OK restarting whole-2")
    d_whole.stop()
    os.close(m_whole)
    os.close(s_whole)
    shutil.rmtree(dwhole)

    # Restart-pending but booted the old slot (the stuck GF65
    # shape): STATUS names it, REPAIR re-syncs the ESP from the
    # pending slot, RESTART then reboots into it.
    drep, d_rep, m_rep, s_rep = resume_fixture("repair", "rep-1")
    esp_rep = tmp / "esp-repair"
    (esp_rep / "EFI" / "ubuntu").mkdir(parents=True)
    (esp_rep / "vmlinuz").write_bytes(kern_a.read_bytes())
    (esp_rep / "initramfs.cpio.gz").write_bytes(init_a.read_bytes())
    (esp_rep / "EFI" / "ubuntu" / "grub.cfg").write_text(
        "set timeout=3\nset default=0\n"
        "menuentry \"SevynOS\" {\n"
        "    linux /vmlinuz sevyn.slot=A\n"
        "    initrd /initramfs.cpio.gz\n}\n")
    (drep / "slots" / "A" / "vmlinuz").write_bytes(
        kern_a.read_bytes())
    (drep / "slots" / "A" / "initramfs.cpio.gz").write_bytes(
        init_a.read_bytes())
    (drep / "slots" / "B" / "vmlinuz").write_bytes(
        kern_b.read_bytes())
    (drep / "slots" / "B" / "initramfs.cpio.gz").write_bytes(
        init_b.read_bytes())
    (drep / "slot-state.json").write_text(json.dumps(
        {"active": "B", "good": "A", "attempts": 0,
         "version": "rep-2", "restartPending": True}, indent=2)
        + "\n")
    d_rep.env["SEVYN_UPDATE_ESP_DIR"] = str(esp_rep)
    check("repair: daemon starts restart-pending on old slot",
          d_rep.start())
    st_rep = d_rep.sock("STATUS")
    check("repair: STATUS restart_reason=booted-old-slot",
          "restart_reason=booted-old-slot" in st_rep
          and "booted=A" in st_rep and "attempts=0" in st_rep
          and f"esp_device={esp_rep}" in st_rep, st_rep)
    r = subprocess.run(
        [str(cli_bin), "update", "repair"], capture_output=True,
        text=True,
        env={**os.environ,
             "SEVYN_UPDATE_SOCK": str(tmp / "update-repair.sock")})
    check("repair: CLI update repair re-syncs the ESP",
          r.returncode == 0 and "repaired rep-2" in r.stdout,
          r.stdout[:200] + r.stderr[:200])
    check("repair: ESP now boots the pending slot",
          sha256_file(esp_rep / "vmlinuz") == sha256_file(kern_b)
          and sha256_file(esp_rep / "initramfs.cpio.gz")
          == sha256_file(init_b)
          and "sevyn.slot=B" in
          (esp_rep / "EFI" / "ubuntu" / "grub.cfg").read_text())
    check("repair: diagnosis + chosen ESP in update-esp.log",
          "booted old slot" in (drep / "update-esp.log").read_text()
          and str(esp_rep) in (drep / "update-esp.log").read_text())
    n_rb_rep = geo_reboots()
    check("repair: RESTART reboots after repair",
          d_rep.sock("RESTART") == "OK restarting rep-2"
          and geo_wait_reboot(n_rb_rep))
    d_rep.stop()
    os.close(m_rep)
    os.close(s_rep)
    shutil.rmtree(drep)
    shutil.rmtree(esp_rep)

    # Stuck shape with no ESP to repair to: RESTART must refuse
    # the reboot (never silently boot the old kernel again) and
    # surface the reason, staying restart-pending.
    dstuck, d_stuck, m_stuck, s_stuck = resume_fixture(
        "stuck", "stuck-1")
    (dstuck / "slots" / "B" / "vmlinuz").write_bytes(
        kern_b.read_bytes())
    (dstuck / "slots" / "B" / "initramfs.cpio.gz").write_bytes(
        init_b.read_bytes())
    (dstuck / "slot-state.json").write_text(json.dumps(
        {"active": "B", "good": "A", "attempts": 0,
         "version": "stuck-2", "restartPending": True}, indent=2)
        + "\n")
    (tmp / "mounts-stuck").write_text(
        f"/dev/nvme0n1p2 {dstuck} ext4 rw 0 0\n")
    d_stuck.env["SEVYN_UPDATE_PROC_MOUNTS"] = str(tmp / "mounts-stuck")
    check("stuck: daemon starts restart-pending on old slot",
          d_stuck.start())
    n_rb_stuck = geo_reboots()
    reply = d_stuck.sock("RESTART", timeout=30.0)
    check("stuck: RESTART refuses when ESP re-sync fails",
          reply.startswith("ERR no ESP found"), reply)
    check("stuck: no reboot was requested",
          geo_reboots() == n_rb_stuck)
    st_stuck = d_stuck.sock("STATUS")
    check("stuck: still restart-pending with the reason surfaced",
          "phase=restart-pending" in st_stuck
          and "restart_reason=booted-old-slot" in st_stuck
          and "failure=no ESP found" in st_stuck, st_stuck)
    d_stuck.stop()
    os.close(m_stuck)
    os.close(s_stuck)
    shutil.rmtree(dstuck)

    server.shutdown()
    os.close(master_fd)
    os.close(slave_fd)
    shutil.rmtree(tmp, ignore_errors=True)

    failed = [c for c in CHECKS if not c[1]]
    print(f"\n{len(CHECKS) - len(failed)}/{len(CHECKS)} checks passed")
    if failed:
        print("FAILURES:")
        for name, _, detail in failed:
            print(f"  - {name} {detail}")
        return 1
    print("\nALL UPDATE TESTS PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
