#!/usr/bin/env python3
"""Host-side tests for the Slice A developer verbs in sevyn.c:
`sevyn app create|list|launch|stop|logs|dev`.

Builds the CLI with the host gcc, drives it against a FAKE appd
(Unix socket speaking LIST/LAUNCH/CLOSE/INSTALL, the replies the
real daemon gives) and a fake build script (SEVYN_NODE +
SEVYN_APP_BUILD_SCRIPT, so `app dev` cycles without the image
toolchain). No QEMU.

Run: python3 v2/update/test-app-dev.py
Exit 0 = all checks pass.
"""
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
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


class FakeAppd(threading.Thread):
    def __init__(self, path):
        super().__init__(daemon=True)
        self.path = path
        self.recorded_lines = []
        self.lock = threading.Lock()
        self.stop = False
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.bind(path)
        self.sock.listen(8)
        self.sock.settimeout(0.2)

    def recorded(self):
        with self.lock:
            return list(self.recorded_lines)

    def count(self, prefix):
        return sum(1 for l in self.recorded() if l.startswith(prefix))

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
                with self.lock:
                    self.recorded_lines.append(line)
                if line == "LIST":
                    reply = (
                        "APP files|Files|1.0.0|#3b82f6|F|system=1|"
                        "protected=0|single=1|perms=status.read\n"
                        "APP my-app|My App|0.1.0|#5B5BD6|M|system=0|"
                        "protected=0|single=1|perms=\n"
                        "OK list\n")
                elif line.startswith("LAUNCH "):
                    reply = f"OK launched {line.split()[1]}\n"
                elif line.startswith("CLOSE "):
                    reply = f"OK closed {line.split()[1]}\n"
                elif line.startswith("INSTALL "):
                    reply = "OK installed my-app\n"
                else:
                    reply = "ERR unknown\n"
                conn.sendall(reply.encode())
            except OSError:
                pass
            finally:
                conn.close()


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-app-dev-test-"))
    cli = tmp / "sevyn"
    build = subprocess.run(
        ["gcc", "-O1", "-o", str(cli), str(SEVYN_C),
         "-lssl", "-lcrypto", "-lz", "-lm"],
        capture_output=True, text=True)
    if build.returncode != 0:
        print(build.stderr[-2000:])
        return 1

    sock_path = str(tmp / "apps.sock")
    appd = FakeAppd(sock_path)
    appd.start()
    log_dir = tmp / "logs"
    log_dir.mkdir()
    env = {**os.environ, "SEVYN_APPS_SOCK": sock_path,
           "SEVYN_APP_LOG_DIR": str(log_dir)}

    def run_cli(*args, **kw):
        return subprocess.run([str(cli), *args], env=env,
                              capture_output=True, text=True,
                              timeout=20, **kw)

    # create: scaffold shape + manifest the builder accepts
    src = tmp / "my-app"
    r = run_cli("app", "create", str(src), "--name", "My App")
    check("create exits 0", r.returncode == 0, r.stderr)
    manifest = json.loads((src / "manifest.json").read_text())
    check("create manifest id/name/version",
          manifest["id"] == "my-app" and manifest["name"] == "My App"
          and manifest["version"] == "0.1.0", str(manifest))
    index = (src / "index.tsx").read_text()
    check("create index registers + runs the app id",
          'registerComponent("my-app"' in index
          and 'runApplication("my-app"' in index)
    check("create assets + README + tsconfig",
          (src / "assets").is_dir() and (src / "README.md").exists()
          and (src / "tsconfig.json").exists())
    r = run_cli("app", "create", str(src))
    check("create refuses non-empty dir", r.returncode == 1
          and "not empty" in r.stderr, r.stderr)
    r = run_cli("app", "create", str(tmp / "Bad Dir!"), "--id", "Bad!")
    check("create refuses invalid id", r.returncode == 1, r.stderr)

    # list / launch / stop
    r = run_cli("app", "list")
    check("list table", r.returncode == 0 and "files" in r.stdout
          and "Files" in r.stdout and "my-app" in r.stdout
          and "0.1.0" in r.stdout, r.stdout + r.stderr)
    r = run_cli("app", "list", "--raw")
    check("list --raw", "files|Files|1.0.0" in r.stdout, r.stdout)
    r = run_cli("app", "launch", "my-app")
    check("launch", r.returncode == 0
          and "launched my-app" in r.stdout, r.stdout + r.stderr)
    r = run_cli("app", "stop", "my-app")
    check("stop is close", r.returncode == 0
          and "closed my-app" in r.stdout
          and "CLOSE my-app" in appd.recorded(),
          r.stdout + r.stderr)

    # logs: tail, missing, follow
    (log_dir / "my-app.log").write_text(
        "".join(f"line {i}\n" for i in range(1, 301)))
    r = run_cli("app", "logs", "my-app", "--lines", "3")
    check("logs tail", r.stdout == "line 298\nline 299\nline 300\n",
          repr(r.stdout))
    r = run_cli("app", "logs", "nope")
    check("logs missing is an error", r.returncode == 1
          and "no log for nope" in r.stderr, r.stderr)
    proc = subprocess.Popen(
        [str(cli), "app", "logs", "my-app", "--follow",
         "--lines", "1"], env=env, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True)
    try:
        time.sleep(0.6)
        with open(log_dir / "my-app.log", "a") as f:
            f.write("line 301\n")
        time.sleep(0.8)
    finally:
        proc.send_signal(signal.SIGINT)
        out, _ = proc.communicate(timeout=5)
    check("logs --follow streams appends",
          "line 300" in out and "line 301" in out, repr(out))

    # dev: build (fake) -> install -> close+launch, then a save
    # triggers a second cycle; SIGINT stops watching cleanly.
    fake_build = tmp / "fake-build.sh"
    fake_build.write_text(
        "#!/bin/sh\n"
        "out=\"\"\n"
        "while [ $# -gt 0 ]; do\n"
        "  if [ \"$1\" = \"--out\" ]; then out=\"$2\"; fi\n"
        "  shift\n"
        "done\n"
        "[ -n \"$out\" ] && echo bundle > \"$out\"\n"
        "echo built\n")
    fake_build.chmod(0o755)
    dev_env = {**env, "SEVYN_NODE": "/bin/sh",
               "SEVYN_APP_BUILD_SCRIPT": str(fake_build)}
    base_launch = appd.count("LAUNCH my-app")
    base_install = appd.count("INSTALL ")
    base_close = appd.count("CLOSE my-app")
    proc = subprocess.Popen(
        [str(cli), "app", "dev", str(src)], env=dev_env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        deadline = time.time() + 10
        while time.time() < deadline and appd.count("LAUNCH my-app") < base_launch + 1:
            time.sleep(0.1)
        check("dev first cycle installs + launches",
              appd.count("INSTALL ") >= base_install + 1
              and appd.count("LAUNCH my-app") >= base_launch + 1,
              str(appd.recorded()))
        time.sleep(0.7)  # let the watcher take its baseline
        with open(src / "index.tsx", "a") as f:
            f.write("\n// save\n")
        deadline = time.time() + 10
        while time.time() < deadline and appd.count("LAUNCH my-app") < base_launch + 2:
            time.sleep(0.1)
        check("dev save rebuilds + relaunches",
              appd.count("LAUNCH my-app") >= base_launch + 2
              and appd.count("CLOSE my-app") >= base_close + 2,
              str(appd.recorded()))
    finally:
        proc.send_signal(signal.SIGINT)
        out, _ = proc.communicate(timeout=5)
    check("dev Ctrl-C stops watching, app keeps running",
          proc.returncode == 0 and "stopped watching" in out, out)

    appd.stop = True
    if FAILURES:
        print(f"{len(FAILURES)} FAILURES")
        return 1
    print("all checks pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
