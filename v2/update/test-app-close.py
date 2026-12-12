#!/usr/bin/env python3
"""Host-side tests for the `sevyn app close <id>` verb (v2/update/sevyn.c).

Builds the CLI with the host gcc, then drives it against a FAKE appd (a
Unix socket server that speaks the appd protocol over SEVYN_APPS_SOCK:
`CLOSE <id>` -> `OK closed <id>` when the id is running, `ERR
not-running` otherwise — the same replies the real daemon gives in
v2/loader/sevyn-appd.c). No QEMU, no appd — the CI harness (m9-check)
covers the guest end to end.

Run: python3 v2/update/test-app-close.py
Exit 0 = all checks pass.
"""
import os
import socket
import subprocess
import sys
import tempfile
import threading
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


# --- fake appd -----------------------------------------------------------

class FakeAppd(threading.Thread):
    """Unix socket server speaking the appd protocol: `CLOSE <id>` ->
    `OK closed <id>` when the id is running (and the close really stops
    it, so a second CLOSE answers `ERR not-running`), `ERR not-running`
    otherwise. Records every line it receives."""

    def __init__(self, path, running):
        super().__init__(daemon=True)
        self.path = path
        self.running = set(running)
        self.recorded_lines = []
        self.lock = threading.Lock()
        self.stop = False
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.bind(path)
        self.sock.listen(4)
        self.sock.settimeout(0.2)

    def recorded(self):
        with self.lock:
            return list(self.recorded_lines)

    def run(self):
        while not self.stop:
            try:
                conn, _ = self.sock.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            conn.settimeout(5)
            buf = b""
            try:
                while b"\n" not in buf:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    buf += chunk
                line = buf.decode(errors="replace").strip()
                if line.startswith("CLOSE "):
                    app_id = line[len("CLOSE "):]
                    with self.lock:
                        self.recorded_lines.append(line)
                        if app_id in self.running:
                            self.running.discard(app_id)
                            conn.sendall(
                                f"OK closed {app_id}\n".encode())
                        else:
                            conn.sendall(b"ERR not-running\n")
                elif line:
                    with self.lock:
                        self.recorded_lines.append(line)
                    conn.sendall(b"ERR unknown\n")
            except OSError:
                pass
            finally:
                conn.close()

    def close(self):
        self.stop = True
        try:
            self.sock.close()
        except OSError:
            pass
        try:
            os.unlink(self.path)
        except FileNotFoundError:
            pass


def run_cli(binary, args, env_extra):
    env = dict(os.environ)
    env.update(env_extra)
    r = subprocess.run([str(binary)] + args, capture_output=True,
                       text=True, timeout=60, env=env)
    return r


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-app-close-test-"))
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
    if build.returncode != 0:
        print("FAILURES:", FAILURES)
        return 1

    apps_path = tmp / "apps.sock"
    fake = FakeAppd(str(apps_path), {"calculator", "files"})
    fake.start()
    env = {"SEVYN_APPS_SOCK": str(apps_path)}

    try:
        # --- the close itself -------------------------------------------
        r = run_cli(binary, ["app", "close", "calculator"], env)
        check("close running app: exit 0", r.returncode == 0,
              r.stdout + r.stderr)
        check("close running app: prints the daemon's reply",
              r.stdout.strip() == "closed calculator", repr(r.stdout))
        check("close running app: sends CLOSE <id> to appd",
              "CLOSE calculator" in fake.recorded(), str(fake.recorded()))

        # --- the close really stopped it: a second close is not-running -
        r = run_cli(binary, ["app", "close", "calculator"], env)
        check("close stopped app: exit 1", r.returncode == 1,
              r.stdout + r.stderr)
        check("close stopped app: not-running on stderr",
              "not-running" in r.stderr, r.stderr)

        # --- an id that was never running --------------------------------
        r = run_cli(binary, ["app", "close", "nosuchapp"], env)
        check("close never-running app: exit 1", r.returncode == 1,
              r.stdout + r.stderr)
        check("close never-running app: not-running on stderr",
              "not-running" in r.stderr, r.stderr)

        # --- usage paths --------------------------------------------------
        r = run_cli(binary, ["app", "close"], env)
        check("close with no id: usage, exit 1",
              r.returncode == 1 and "usage:" in r.stderr,
              r.stdout + r.stderr)
        r = run_cli(binary, ["app", "close", "calculator", "extra"], env)
        check("close with an extra arg: usage, exit 1",
              r.returncode == 1 and "usage:" in r.stderr,
              r.stdout + r.stderr)
        r = run_cli(binary, ["app", "close", "bad id!"], env)
        check("close with an invalid id: usage, exit 1",
              r.returncode == 1 and "usage:" in r.stderr,
              r.stdout + r.stderr)
        r = run_cli(binary, ["help"], env)
        check("help lists the close verb",
              "sevyn app close <id>" in r.stdout, r.stdout)
    finally:
        fake.close()

    # --- appd down --------------------------------------------------------
    dead_env = {"SEVYN_APPS_SOCK": str(tmp / "no-such.sock")}
    r = run_cli(binary, ["app", "close", "files"], dead_env)
    check("close with appd down: exit 1",
          r.returncode == 1, r.stdout + r.stderr)
    check("close with appd down: cannot connect on stderr",
          "cannot connect to appd" in r.stderr, r.stderr)

    if FAILURES:
        print(f"\n{len(FAILURES)} FAILURES: {FAILURES}")
        return 1
    print("\ntest-app-close: all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
