#!/usr/bin/env python3
"""Host-side tests for `sevyn screenshot` (v2/update/sevyn.c, gap
unit 23): the user screenshot verb over the Genesis bridge `capture`
op.

Builds the CLI with the host gcc, then drives it against a fake
compositor bridge socket (ok / refused / malformed replies, the
sevyn-relay capture.rs test idiom) and a fake statusd, with the
screenshot dir + notification inbox overridden into a temp dir
(SEVYN_SCREENSHOT_DIR / SEVYN_NOTIFY_INBOX_DIR) so the tests never
touch /data. No QEMU — the guest end to end is the genesis-check
screenshot section; the GF65 proof (file in Photos) is owed on
device.

Run: python3 v2/update/test-screenshot.py
Exit 0 = all checks pass.
"""
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
from datetime import datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEVYN_C = HERE / "sevyn.c"

FAILURES = []

# A minimal valid 1x1 PNG (same bytes as the relay capture tests).
TINY_PNG = bytes([
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00,
    0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0xF0,
    0x1F, 0x00, 0x05, 0x00, 0x01, 0xFF, 0x89, 0x99, 0x3D, 0x1D, 0x00, 0x00,
    0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
])

NAME_RE = re.compile(
    r"^Screenshot \d{4}-\d{2}-\d{2} at \d{1,2}\.\d{2}\.\d{2}( \d+)?\.png$")


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


class FakeServer:
    """One Unix-socket server thread; `handler(conn)` per connection,
    for as many connections as the test makes. Records handler
    results in .seen."""

    def __init__(self, path, handler):
        self.path = str(path)
        self.handler = handler
        self.seen = []
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        if os.path.exists(self.path):
            os.unlink(self.path)
        self.sock.bind(self.path)
        self.sock.listen(8)
        self.sock.settimeout(0.2)
        self.stop = False
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        while not self.stop:
            try:
                conn, _ = self.sock.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            with conn:
                conn.settimeout(10)
                try:
                    self.seen.append(self.handler(conn))
                except Exception as e:  # surfaced via check details
                    self.seen.append(f"handler error: {e}")

    def close(self):
        self.stop = True
        self.sock.close()
        self.thread.join(timeout=2)


def read_line(conn):
    buf = b""
    while not buf.endswith(b"\n"):
        chunk = conn.recv(4096)
        if not chunk:
            break
        buf += chunk
    return buf.decode("utf-8", "replace").strip()


def bridge_ok(conn):
    """Compositor stand-in: write the PNG at the requested path,
    reply ok (the real bridge defers the reply one loop iteration;
    the client reads until the capture reply either way)."""
    req = json.loads(read_line(conn))
    Path(req["path"]).write_bytes(TINY_PNG)
    conn.sendall((json.dumps({
        "v": 1, "ok": True, "op": "capture", "width": 1, "height": 1,
        "path": req["path"],
    }) + "\n").encode())
    return req


def bridge_refused(conn):
    req = json.loads(read_line(conn))
    conn.sendall((json.dumps({
        "v": 1, "ok": False, "op": "capture",
        "error": "refused: sensitive surface",
    }) + "\n").encode())
    return req


def bridge_malformed(conn):
    req = json.loads(read_line(conn))
    conn.sendall(b"this is not json\n")
    return req


def bridge_junk_then_ok(conn):
    req = json.loads(read_line(conn))
    Path(req["path"]).write_bytes(TINY_PNG)
    conn.sendall(b"not a bridge reply\n")
    conn.sendall((json.dumps({
        "v": 1, "ok": True, "op": "capture", "width": 1, "height": 1,
        "path": req["path"],
    }) + "\n").encode())
    return req


def statusd_recorder(conn):
    return read_line(conn)


def run_cli(binary, args, env_extra):
    env = dict(os.environ)
    env.pop("XDG_RUNTIME_DIR", None)
    env.update(env_extra)
    return subprocess.run([str(binary)] + args, capture_output=True,
                          text=True, timeout=60, env=env)


def screenshot_name(when):
    return (f"Screenshot {when:%Y-%m-%d} at "
            f"{when.hour}.{when:%M}.{when:%S}.png")


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-screenshot-test-"))
    binary = tmp / "sevyn"
    build_env = dict(os.environ)
    build_env["TMPDIR"] = str(tmp)
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(binary),
         str(SEVYN_C), "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True, env=build_env)
    check("sevyn.c compiles clean", build.returncode == 0, build.stderr)
    if build.returncode != 0:
        print("FAILURES:", FAILURES)
        return 1

    shots = tmp / "Pictures"
    inbox = tmp / "inbox"
    bridge_sock = tmp / "sevyn-compositor.sock"
    status_sock = tmp / "sevyn-status.sock"
    env = {
        "SEVYN_SCREENSHOT_DIR": str(shots),
        "SEVYN_NOTIFY_INBOX_DIR": str(inbox),
        "SEVYN_COMPOSITOR_SOCK": str(bridge_sock),
        "SEVYN_STATUS_SOCK": str(status_sock),
    }

    # --- help lists the verb -------------------------------------------
    r = run_cli(binary, ["help"], env)
    check("help lists sevyn screenshot", "sevyn screenshot" in r.stdout,
          r.stdout)

    # --- ok: file saved, path printed, system notification posted -----
    bridge = FakeServer(bridge_sock, bridge_ok)
    statusd = FakeServer(status_sock, statusd_recorder)
    r = run_cli(binary, ["screenshot"], env)
    check("ok: exit 0", r.returncode == 0, r.stderr)
    m = re.fullmatch(r"path=(.+)\n", r.stdout)
    check("ok: stdout is path=<...>", m is not None, repr(r.stdout))
    saved = Path(m.group(1)) if m else Path("/nonexistent")
    check("ok: saved under the screenshot dir", saved.parent == shots,
          str(saved))
    check("ok: macOS filename shape", NAME_RE.match(saved.name) is not None,
          saved.name)
    check("ok: PNG written by the bridge is on disk",
          saved.exists() and saved.read_bytes() == TINY_PNG)
    check("ok: bridge got a capture request with the path",
          len(bridge.seen) == 1 and bridge.seen[0].get("op") == "capture"
          and bridge.seen[0].get("path") == str(saved),
          repr(bridge.seen))
    posts = sorted(inbox.glob("*.json")) if inbox.exists() else []
    check("ok: one notification inbox post", len(posts) == 1, repr(posts))
    post = json.loads(posts[0].read_text()) if posts else {}
    check("ok: notification is the system id, opens Photos",
          post.get("appId") == "system"
          and post.get("title") == "Screenshot saved"
          and saved.name in post.get("body", "")
          and post.get("actions") == [{"type": "open-app",
                                       "appId": "photos"}],
          repr(post))
    check("ok: statusd SET notifications.post to the post id",
          statusd.seen == [f"SET notifications.post {post.get('id')}"],
          repr(statusd.seen))

    # --- second run: a second file, never an overwrite -----------------
    r2 = run_cli(binary, ["screenshot"], env)
    m2 = re.fullmatch(r"path=(.+)\n", r2.stdout)
    saved2 = Path(m2.group(1)) if m2 else Path("/nonexistent")
    check("second run: exit 0, different file",
          r2.returncode == 0 and saved2 != saved and saved2.exists(),
          f"{r2.returncode} {saved2} {r2.stderr}")
    check("second run: first file untouched",
          saved.read_bytes() == TINY_PNG)
    bridge.close()
    statusd.close()

    # --- collision: the base name exists -> " 2" suffix ----------------
    # Fresh dir; pre-create the base name for every second the run
    # could land in, so the suffix is forced regardless of a second
    # boundary.
    shots = tmp / "collision" / "Pictures"
    shots.mkdir(parents=True)
    env = dict(env, SEVYN_SCREENSHOT_DIR=str(shots))
    for delta in range(-1, 6):
        when = datetime.now() + timedelta(seconds=delta)
        (shots / screenshot_name(when)).write_bytes(b"kept")
    bridge = FakeServer(bridge_sock, bridge_ok)
    statusd = FakeServer(status_sock, statusd_recorder)
    r = run_cli(binary, ["screenshot"], env)
    m = re.fullmatch(r"path=(.+)\n", r.stdout)
    collided = Path(m.group(1)) if m else Path("/nonexistent")
    check("collision: exit 0 with a ' 2' suffix",
          r.returncode == 0 and collided.name.endswith(" 2.png"),
          f"{r.returncode} {collided} {r.stderr}")
    check("collision: kept file not overwritten",
          all(p.read_bytes() in (b"kept", TINY_PNG)
              for p in shots.glob("Screenshot *.png"))
          and collided.read_bytes() == TINY_PNG)
    bridge.close()
    statusd.close()

    # --- refused: error, nonzero, no file, no notification -------------
    refused_dir = tmp / "refused" / "Pictures"
    refused_inbox = tmp / "refused" / "inbox"
    env_r = dict(env, SEVYN_SCREENSHOT_DIR=str(refused_dir),
                 SEVYN_NOTIFY_INBOX_DIR=str(refused_inbox))
    bridge = FakeServer(bridge_sock, bridge_refused)
    statusd = FakeServer(status_sock, statusd_recorder)
    r = run_cli(binary, ["screenshot"], env_r)
    check("refused: exit nonzero", r.returncode != 0, str(r.returncode))
    check("refused: error names the refusal",
          "refused: sensitive surface" in r.stderr, r.stderr)
    check("refused: no path printed", "path=" not in r.stdout, r.stdout)
    check("refused: no file written",
          not refused_dir.exists()
          or list(refused_dir.glob("*.png")) == [])
    check("refused: no notification posted",
          not refused_inbox.exists()
          or list(refused_inbox.glob("*.json")) == [])
    check("refused: statusd never SET", statusd.seen == [],
          repr(statusd.seen))
    bridge.close()
    statusd.close()

    # --- malformed reply then close: fail closed -----------------------
    bridge = FakeServer(bridge_sock, bridge_malformed)
    statusd = FakeServer(status_sock, statusd_recorder)
    r = run_cli(binary, ["screenshot"], env_r)
    check("malformed: exit nonzero, no path",
          r.returncode != 0 and "path=" not in r.stdout,
          f"{r.returncode} {r.stdout} {r.stderr}")
    check("malformed: no file, no notification",
          (not refused_dir.exists()
           or list(refused_dir.glob("*.png")) == [])
          and statusd.seen == [])
    bridge.close()
    statusd.close()

    # --- junk line before the capture reply is skipped -----------------
    bridge = FakeServer(bridge_sock, bridge_junk_then_ok)
    statusd = FakeServer(status_sock, statusd_recorder)
    r = run_cli(binary, ["screenshot"], env_r)
    check("junk-then-ok: exit 0 with path",
          r.returncode == 0 and r.stdout.startswith("path="),
          f"{r.returncode} {r.stdout} {r.stderr}")
    bridge.close()
    statusd.close()

    # --- no compositor socket: clear error, nonzero --------------------
    r = run_cli(binary, ["screenshot"], env_r)
    check("no socket: exit nonzero, names the socket",
          r.returncode != 0 and str(bridge_sock) in r.stderr,
          f"{r.returncode} {r.stderr}")

    # --- XDG_RUNTIME_DIR resolution (no explicit override) -------------
    runtime = tmp / "runtime"
    runtime.mkdir()
    bridge = FakeServer(runtime / "sevyn-compositor.sock", bridge_ok)
    statusd = FakeServer(status_sock, statusd_recorder)
    env_x = dict(env)
    del env_x["SEVYN_COMPOSITOR_SOCK"]
    env_x["XDG_RUNTIME_DIR"] = str(runtime)
    r = run_cli(binary, ["screenshot"], env_x)
    check("xdg runtime dir: socket resolved, exit 0",
          r.returncode == 0 and r.stdout.startswith("path="),
          f"{r.returncode} {r.stderr}")
    bridge.close()
    statusd.close()

    # --- notification failure: shot still saved, exit 0, warning -------
    bridge = FakeServer(bridge_sock, bridge_ok)
    # No statusd server: the SET fails, the inbox file is removed.
    r = run_cli(binary, ["screenshot"], env)
    m = re.fullmatch(r"path=(.+)\n", r.stdout)
    check("notify failure: exit 0, path printed, file saved",
          r.returncode == 0 and m is not None
          and Path(m.group(1)).exists(),
          f"{r.returncode} {r.stdout} {r.stderr}")
    check("notify failure: warning on stderr",
          "notification" in r.stderr, r.stderr)
    bridge.close()

    # --- extra args are a usage error ----------------------------------
    r = run_cli(binary, ["screenshot", "extra"], env)
    check("extra arg: usage error", r.returncode != 0, str(r.returncode))

    if FAILURES:
        print("FAILURES:", FAILURES)
        return 1
    print("screenshot: all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
