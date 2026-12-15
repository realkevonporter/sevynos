#!/usr/bin/env python3
"""Host-side tests for the M5 `sevyn` CLI verbs (v2/update/sevyn.c):
`browser` (Chromium over CDP), `net` (link state, DNS, announce),
and `settings` (wallpaperStyle / wallpaperColor round-trip).

Builds the CLI with the host gcc, then drives it against a FAKE CDP
server (an HTTP server that records requests and replies like
Chromium's DevTools endpoint: /json/version, /json/list, PUT
/json/new, /json/activate/<id>, /json/close/<id>) and a FAKE statusd
(a Unix socket server that records SET lines and answers GET with
canned STATUS values), and a FAKE runtime (the Browser host's
control socket: `browser-embed` / `browser-embedded-status`).
No QEMU, no Chromium — the CI harness
(m5-check) covers the guest end to end. A warm `browser open`
relaunches Chromium with --app=<url> (no PUT /json/new): /json/new
opens the new tab in a NEW top-level window, and Chrome makes that
window a normal browser window (tab strip + omnibox), not an --app
window — so the relaunch is what keeps every navigation chromeless.

Stage 5: `browser open` no longer passes --window-size (the
compositor configures Chromium's size on first map, and `browser
embed` configures it to the content rect after launch); `browser
embed <x> <y> <w> <h>` adopts Chromium into the Browser window
through the host's control socket, and `browser status` reports
the adopted state as an `embedded:` line. The fake runtime proves
the CLI half of that contract; the host half (bridge ops,
idempotency, chromium_died) is proven by
v2/rn/host/test-compositor-bridge.cc against a fake compositor.

WebView: `browser embed-app <appid> <x> <y> <w> <h>`,
`browser release-app <appid>`, and `browser embedded-app <appid>`
are the same protocol over the TARGET app's control socket
(sevyn-runtime-<appid>.sock under SEVYN_RUNTIME_SOCK_DIR) — the
verbs the WebView component (v2/rn/renderer/webview.js) drives.
The fake runtime proves the CLI half here too.

Run: python3 v2/update/test-browser.py
Exit 0 = all checks pass.
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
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


# --- fake CDP server ----------------------------------------------------

_INITIAL_TABS = [
    {
        "description": "",
        "devtoolsFrontendUrl": "/devtools/inspector.html?ws=127.0.0.1:1/devtools/page/AAA",
        "id": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "title": "SevynOS M5 Test Page",
        "type": "page",
        "url": "http://10.0.2.2:18080/m5-page.html",
        "webSocketDebuggerUrl": "ws://127.0.0.1:1/devtools/page/AAA",
    },
    {
        "description": "",
        "devtoolsFrontendUrl": "/devtools/inspector.html?ws=127.0.0.1:1/devtools/page/BBB",
        "id": "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        "title": "Example Domain",
        "type": "page",
        "url": "https://example.com/",
        "webSocketDebuggerUrl": "ws://127.0.0.1:1/devtools/page/BBB",
    },
    {
        "description": "",
        "devtoolsFrontendUrl": "",
        "id": "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        "title": "Omnibox Popup",
        "type": "browser_ui",
        "url": "chrome://omnibox-popup.top-chrome/",
        "webSocketDebuggerUrl": "",
    },
]

# The live tab list: /json/close really removes a tab and PUT
# /json/new really adds one, so the tests can assert the tab list
# afterwards (M13 warm open leaves exactly one page tab).
TABS = [dict(t) for t in _INITIAL_TABS]

REQUESTS = []  # (method, path) in arrival order


class CDPHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *a):  # keep test output clean
        pass

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        REQUESTS.append(("GET", self.path))
        if self.path == "/json/version":
            self._send_json(200, {"Browser": "Chrome/159.0.8150.0",
                                  "Protocol-Version": "1.3"})
        elif self.path == "/json/list":
            self._send_json(200, TABS)
        elif self.path.startswith("/json/activate/"):
            tab = self.path.split("/")[-1]
            if any(t["id"] == tab for t in TABS):
                self._send_json(200, {})
            else:
                self.send_response(404)
                self.end_headers()
        elif self.path.startswith("/json/close/"):
            tab = self.path.split("/")[-1]
            if any(t["id"] == tab for t in TABS):
                TABS[:] = [t for t in TABS if t["id"] != tab]
                self._send_json(200, {})
            else:
                self.send_response(404)
                self.end_headers()
        else:
            self.send_response(404)
            self.end_headers()

    def do_PUT(self):
        REQUESTS.append(("PUT", self.path))
        if self.path.startswith("/json/new?"):
            url = self.path[len("/json/new?"):]
            tab = {
                "description": "",
                "devtoolsFrontendUrl": "",
                "id": "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD",
                "title": "New Tab",
                "type": "page",
                "url": url,
                "webSocketDebuggerUrl": "",
            }
            TABS[:] = [t for t in TABS if t["id"] != tab["id"]]
            TABS.append(tab)
            self._send_json(200, tab)
        else:
            self.send_response(405)
            self.end_headers()


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


# --- fake statusd --------------------------------------------------------

class FakeStatusd(threading.Thread):
    """Unix socket server: answers GET with canned STATUS lines and
    records every SET line it receives."""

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
                if line == "GET":
                    conn.sendall(b"STATUS battery unknown\n"
                                 b"STATUS wifi on\n"
                                 b"STATUS volume 50\n")
                elif line.startswith("SET "):
                    with self.lock:
                        self.recorded_lines.append(line)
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


# --- fake runtime (Stage 5: the Browser host's control socket) --------

class FakeRuntime(threading.Thread):
    """Unix socket server speaking the host control protocol
    (v2/rn/host/runtime-control.h): `browser-embed <pid> <x> <y>
    <w> <h>` -> "embedded: yes <x>,<y>,<w>x<h>",
    `browser-embedded-status` -> the current adopted state, and
    `browser-release` -> "ok released" / "ok not-embedded".
    Records every embed/release line it receives. With fail_embed
    set, the embed answers "error: compositor unavailable" (a host
    whose compositor socket is gone) instead of adopting."""

    def __init__(self, path, fail_embed=False):
        super().__init__(daemon=True)
        self.path = path
        self.fail_embed = fail_embed
        self.recorded_lines = []
        self.embedded = None  # (x, y, w, h) once adopted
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
                parts = line.split()
                if not parts:
                    continue
                if parts[0] == "browser-embedded-status":
                    with self.lock:
                        rect = self.embedded
                    if rect is None:
                        conn.sendall(b"embedded: no\n")
                    else:
                        conn.sendall(
                            f"embedded: yes {rect[0]},{rect[1]},"
                            f"{rect[2]}x{rect[3]}\n".encode())
                elif parts[0] == "browser-release" and len(parts) == 1:
                    with self.lock:
                        self.recorded_lines.append(line)
                        was = self.embedded is not None
                        self.embedded = None
                    conn.sendall(
                        b"ok released\n" if was else b"ok not-embedded\n")
                elif parts[0] == "browser-embed" and len(parts) == 6:
                    with self.lock:
                        self.recorded_lines.append(line)
                    if self.fail_embed:
                        conn.sendall(b"error: compositor unavailable\n")
                    else:
                        with self.lock:
                            self.embedded = tuple(
                                int(p) for p in parts[2:6])
                        conn.sendall(
                            f"embedded: yes {parts[2]},{parts[3]},"
                            f"{parts[4]}x{parts[5]}\n".encode())
                else:
                    conn.sendall(b"error: unknown command\n")
            except (OSError, ValueError):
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


def _pid_gone(pid):
    """True when pid no longer exists, or is a zombie (dead but not
    yet reaped by its parent — kill(pid, 0) still answers for a
    zombie, so /proc is the arbiter)."""
    try:
        with open(f"/proc/{pid}/stat") as f:
            state = f.read().rsplit(") ", 1)[-1].split()[0]
        return state == "Z"
    except FileNotFoundError:
        return True
    except OSError:
        pass
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    return False


def _wait_for_argv(log_path, timeout=5.0):
    """Lines the recording fake wrote, waiting for them: the CLI
    never waits for the launched Chromium (it only reaps the
    intermediate child), and a fast CDP answer lets the CLI exit
    before a short-lived fake has finished starting up."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if log_path.exists():
            lines = log_path.read_text().splitlines()
            if lines:
                return lines
        time.sleep(0.05)
    return log_path.read_text().splitlines() if log_path.exists() else []


def run_cli(binary, args, env_extra):
    env = dict(os.environ)
    env.update(env_extra)
    r = subprocess.run([str(binary)] + args, capture_output=True,
                       text=True, timeout=60, env=env)
    return r


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-browser-test-"))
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

    # Fake CDP on a free port.
    port = free_port()
    server = ThreadingHTTPServer(("127.0.0.1", port), CDPHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    env = {"SEVYN_CDP_PORT": str(port)}

    # --- browser status / tabs (Chromium "running") ---
    r = run_cli(binary, ["browser", "status"], env)
    check("browser status: exit 0 when CDP answers", r.returncode == 0, r.stderr)
    check("browser status: running yes", "running: yes" in r.stdout, r.stdout)
    check("browser status: cdp yes", "cdp: yes" in r.stdout, r.stdout)
    check("browser status: 2 page tabs (browser_ui excluded)",
          "tabs: 2" in r.stdout, r.stdout)
    check("browser status: version from /json/version",
          "version: Chrome/159.0.8150.0" in r.stdout, r.stdout)

    r = run_cli(binary, ["browser", "tabs"], env)
    check("browser tabs: exit 0", r.returncode == 0, r.stderr)
    lines = [l for l in r.stdout.splitlines() if l.startswith("TAB ")]
    check("browser tabs: 2 TAB lines", len(lines) == 2, r.stdout)
    check("browser tabs: first tab id/title/url tab-separated",
          lines and lines[0].startswith("TAB AAAA") and
          "\tSevynOS M5 Test Page\t" in lines[0], lines[0] if lines else "")
    check("browser tabs: browser_ui target excluded",
          "Omnibox" not in r.stdout, r.stdout)

    # --- browser open (Chromium already running: relaunch) ---
    # M13 is single-tab by design, and a warm open relaunches
    # Chromium with --app=<url> instead of PUT /json/new: /json/new
    # opens the new tab in a NEW top-level window, and Chrome makes
    # that window a NORMAL browser window (tab strip + omnibox) —
    # not an --app window — so after one navigation the user had a
    # full second Chrome (GF65, 6b3689a). The relaunch keeps every
    # navigation chromeless. The contract: the old Chromium (pid in
    # the state file) is SIGTERMed, the new launch carries
    # --app=<url>, and no PUT /json/new is issued. The fake CDP
    # server keeps answering throughout (it is not the Chromium
    # process), so the CLI's wait succeeds at once.
    # A double-forked dummy stands in for the running Chromium: its
    # child is reparented to init, so init reaps it on SIGTERM and
    # the CLI's exit wait sees it go promptly.
    dummy = tmp / "dummy-chromium.py"
    dummy.write_text(
        "#!/usr/bin/env python3\n"
        "import os, sys, time\n"
        "pid = os.fork()\n"
        "if pid > 0:\n"
        "    sys.exit(0)\n"
        "os.setsid()\n"
        "with open(os.environ['DUMMY_PID_FILE'], 'w') as f:\n"
        "    f.write(str(os.getpid()))\n"
        "# Close the inherited pipes so the parent's wait returns.\n"
        "devnull = os.open('/dev/null', os.O_RDWR)\n"
        "for fd in (0, 1, 2):\n"
        "    os.dup2(devnull, fd)\n"
        "time.sleep(60)\n")
    os.chmod(dummy, 0o755)
    rec = tmp / "fake-chromium-record.py"
    rec.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, sys\n"
        "log = os.environ.get('FAKE_ARGV_LOG', '')\n"
        "if log:\n"
        "    with open(log, 'a') as f:\n"
        "        f.write(json.dumps(sys.argv[1:]) + '\\n')\n")
    os.chmod(rec, 0o755)
    argv_log = tmp / "argv.log"
    state_path = tmp / "chromium.state"
    warm_env = dict(env)
    warm_env["SEVYN_CHROMIUM_BIN"] = str(rec)
    warm_env["SEVYN_CHROMIUM_STATE"] = str(state_path)
    warm_env["FAKE_ARGV_LOG"] = str(argv_log)
    warm_env["SEVYN_CDP_WAIT_S"] = "6"
    # Round 12: the tab list holds ONLY the stale local tab. The
    # example.com tab must NOT already be open here: with the
    # trailing-slash fix, `browser open https://example.com` is
    # idempotent when its tab (canonical URL "https://example.com/")
    # is already listed, so a fixture containing it would take the
    # idempotent path and never relaunch. The already-open case is
    # the idempotent test below; this one is the relaunch path.
    TABS[:] = [dict(_INITIAL_TABS[0])]
    REQUESTS.clear()
    if argv_log.exists():
        argv_log.unlink()
    proc = subprocess.run(
        [sys.executable, str(dummy)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
        env={**os.environ,
             "DUMMY_PID_FILE": str(tmp / "dummy.pid")})
    deadline = time.time() + 5
    dummy_pid = None
    while time.time() < deadline:
        try:
            dummy_pid = int((tmp / "dummy.pid").read_text().strip())
            break
        except (FileNotFoundError, ValueError):
            time.sleep(0.05)
    check("browser open: dummy Chromium started",
          dummy_pid is not None, "")
    if dummy_pid is None:
        print("FAILURES:", FAILURES)
        return 1
    state_path.write_text(f"pid={dummy_pid}\ngpu=yes\n")
    try:
        r = run_cli(binary, ["browser", "open", "https://example.com"],
                    warm_env)
    finally:
        # Never leave the dummy behind if the stop failed.
        try:
            os.kill(dummy_pid, 9)
        except OSError:
            pass
    check("browser open: exit 0", r.returncode == 0, r.stderr)
    check("browser open: prints opened",
          "opened: https://example.com" in r.stdout, r.stdout)
    check("browser open: no PUT /json/new on a warm open",
          ("PUT", "/json/new?https://example.com") not in REQUESTS,
          str(REQUESTS))
    check("browser open: old Chromium pid is dead after the stop",
          _pid_gone(dummy_pid), f"pid {dummy_pid} still alive")
    argv_lines = _wait_for_argv(argv_log)
    check("browser open: relaunch carries --app=<url>",
          len(argv_lines) == 1 and
          "--app=https://example.com" in json.loads(argv_lines[0]),
          str(argv_lines))
    check("browser open: relaunch carries no --window-size (Stage 5)",
          len(argv_lines) == 1 and
          not any(a.startswith("--window-size")
                  for a in json.loads(argv_lines[0])),
          str(argv_lines))
    check("browser open: relaunch disables Chromium window decorations",
          len(argv_lines) == 1 and
          "--disable-features=WaylandWindowDecorations" in
          json.loads(argv_lines[0]),
          str(argv_lines))
    check("browser open: warm open closes the stale local tab",
          ("GET", "/json/close/" + "A" * 32) in REQUESTS,
          str(REQUESTS))

    # Bare hostname gets https:// prepended — and also relaunches.
    REQUESTS.clear()
    argv_log.unlink(missing_ok=True)
    r = run_cli(binary, ["browser", "open", "example.com"], warm_env)
    argv_lines = _wait_for_argv(argv_log)
    check("browser open: bare hostname normalized to https on relaunch",
          len(argv_lines) == 1 and
          "--app=https://example.com" in json.loads(argv_lines[0]),
          str(argv_lines))
    check("browser open: bare-hostname relaunch has no --window-size",
          len(argv_lines) == 1 and
          not any(a.startswith("--window-size")
                  for a in json.loads(argv_lines[0])),
          str(argv_lines))

    # --- browser open: SIGTERM-resistant Chromium is SIGKILLed ---
    # A Chromium that ignores SIGTERM (a starting Chromium under
    # TCG can take longer than the grace to shut down) must still
    # be gone after the open: the stop escalates to SIGKILL and
    # verifies the pid is gone (zombie-aware) before relaunching.
    # The contract: the dummy pid is gone, the relaunch still
    # carries --app=<url>, and the open returns "opened:".
    dummy_term = tmp / "dummy-chromium-ignore-term.py"
    dummy_term.write_text(
        "#!/usr/bin/env python3\n"
        "import os, signal, sys, time\n"
        "pid = os.fork()\n"
        "if pid > 0:\n"
        "    sys.exit(0)\n"
        "os.setsid()\n"
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
        "with open(os.environ['DUMMY_PID_FILE'], 'w') as f:\n"
        "    f.write(str(os.getpid()))\n"
        "devnull = os.open('/dev/null', os.O_RDWR)\n"
        "for fd in (0, 1, 2):\n"
        "    os.dup2(devnull, fd)\n"
        "time.sleep(60)\n")
    os.chmod(dummy_term, 0o755)
    term_pid_file = tmp / "dummy-term.pid"
    proc = subprocess.run(
        [sys.executable, str(dummy_term)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
        env={**os.environ, "DUMMY_PID_FILE": str(term_pid_file)})
    deadline = time.time() + 5
    term_pid = None
    while time.time() < deadline:
        try:
            term_pid = int(term_pid_file.read_text().strip())
            break
        except (FileNotFoundError, ValueError):
            time.sleep(0.05)
    check("browser open: SIGTERM-resistant dummy started",
          term_pid is not None, "")
    if term_pid is None:
        print("FAILURES:", FAILURES)
        return 1
    # Round 12: local tab only (see the warm-open fixture note
    # above — an already-open example.com tab would make this
    # idempotent instead of a relaunch).
    TABS[:] = [dict(_INITIAL_TABS[0])]
    REQUESTS.clear()
    if argv_log.exists():
        argv_log.unlink()
    state_path.write_text(f"pid={term_pid}\ngpu=yes\n")
    try:
        r = run_cli(binary, ["browser", "open", "https://example.com"],
                    warm_env)
    finally:
        # Never leave the dummy behind if the stop failed.
        try:
            os.kill(term_pid, 9)
        except OSError:
            pass
    check("browser open: SIGTERM-resistant Chromium is gone after open",
          _pid_gone(term_pid), f"pid {term_pid} still alive")
    check("browser open: SIGTERM-resistant open exits 0 + opened",
          r.returncode == 0 and "opened: https://example.com" in r.stdout,
          r.stdout + r.stderr)
    argv_lines = _wait_for_argv(argv_log)
    check("browser open: SIGTERM-resistant relaunch carries --app=<url>",
          len(argv_lines) == 1 and
          "--app=https://example.com" in json.loads(argv_lines[0]),
          str(argv_lines))

    # --- browser open: idempotent when the URL is already open ---
    # A re-go / retry for a URL the running tab already shows must
    # return that tab, not relaunch: the tab is already there, and
    # a relaunch while the instance is up just churns the window
    # (and, if the instance is still starting, a duplicate launch
    # hands off and accumulates a tab). The contract: exit 0,
    # "opened:" + the existing tab, NO launch (argv.log empty),
    # the running Chromium stays alive, and no PUT /json/new.
    # Round 12: the running tab's URL is the CANONICAL one
    # ("https://example.com/" — what real Chromium reports for a
    # bare-host URL), and a stale local tab sits beside it. The
    # idempotent open must match the canonical URL (not relaunch),
    # and the single-tab enforcement must close the stale tab while
    # keeping the just-opened one. With the old exact-strcmp
    # comparison the canonical URL never matched: the open
    # relaunched instead of returning, and the enforcement closed
    # the example.com tab itself — every example.com open stalled
    # with zero tabs (M5/M13 round 11).
    TABS[:] = [dict(_INITIAL_TABS[0]), {
        "description": "",
        "devtoolsFrontendUrl": "",
        "id": "EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE",
        "title": "Example Domain",
        "type": "page",
        "url": "https://example.com/",
        "webSocketDebuggerUrl": "",
    }]
    REQUESTS.clear()
    if argv_log.exists():
        argv_log.unlink()
    idem_pid_file = tmp / "dummy-idem.pid"
    proc = subprocess.run(
        [sys.executable, str(dummy)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
        env={**os.environ, "DUMMY_PID_FILE": str(idem_pid_file)})
    deadline = time.time() + 5
    idem_pid = None
    while time.time() < deadline:
        try:
            idem_pid = int(idem_pid_file.read_text().strip())
            break
        except (FileNotFoundError, ValueError):
            time.sleep(0.05)
    check("browser open: idempotent dummy started",
          idem_pid is not None, "")
    if idem_pid is None:
        print("FAILURES:", FAILURES)
        return 1
    state_path.write_text(f"pid={idem_pid}\ngpu=yes\n")
    try:
        r = run_cli(binary, ["browser", "open", "https://example.com"],
                    warm_env)
        # Capture liveness BEFORE the finally SIGKILLs the dummy:
        # kill() returns before the victim dies, so a liveness
        # check after the kill races the reaper (zombie counts as
        # gone) and flakes "pid X is gone" under runner load.
        idem_alive = not _pid_gone(idem_pid)
    finally:
        try:
            os.kill(idem_pid, 9)
        except OSError:
            pass
    check("browser open: idempotent open exits 0 + opened + tab id",
          r.returncode == 0 and "opened: https://example.com" in r.stdout
          and "tab: " + "E" * 32 in r.stdout,
          r.stdout + r.stderr)
    check("browser open: idempotent open issues no PUT /json/new",
          ("PUT", "/json/new?https://example.com") not in REQUESTS,
          str(REQUESTS))
    check("browser open: idempotent open launches nothing",
          not argv_log.exists() or not argv_log.read_text().strip(),
          argv_log.read_text() if argv_log.exists() else "")
    check("browser open: idempotent open leaves Chromium alive",
          idem_alive, f"pid {idem_pid} is gone")
    check("browser open: idempotent open closes the stale local tab",
          ("GET", "/json/close/" + "A" * 32) in REQUESTS,
          str(REQUESTS))
    check("browser open: idempotent open keeps the canonical-URL tab",
          ("GET", "/json/close/" + "E" * 32) not in REQUESTS
          and any(t["id"] == "E" * 32 for t in TABS),
          str(REQUESTS) + " / " + str([t["id"] for t in TABS]))

    # --- browser open: idempotent when the URL redirects (www.) ---
    # `browser open https://google.com` when the running tab shows
    # "https://www.google.com/" (Google 301-redirects the bare host
    # to www): the open must return that tab, not relaunch — and the
    # single-tab enforcement must keep it. Without the www.
    # tolerance in browser_url_equal the open relaunched on every
    # Go, and the enforcement closed the redirected tab as an
    # "extra"; the app then never found the tab by URL and never
    # called `browser embed`, so the page stayed detached (the
    # 2026-11-29 GF65 report: Google tab open, "embedded: no", no
    # failure detail because no embed was ever attempted).
    TABS[:] = [dict(_INITIAL_TABS[0]), {
        "description": "",
        "devtoolsFrontendUrl": "",
        "id": "G" * 32,
        "title": "Google",
        "type": "page",
        "url": "https://www.google.com/",
        "webSocketDebuggerUrl": "",
    }]
    REQUESTS.clear()
    if argv_log.exists():
        argv_log.unlink()
    redir_pid_file = tmp / "dummy-redir.pid"
    proc = subprocess.run(
        [sys.executable, str(dummy)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
        env={**os.environ, "DUMMY_PID_FILE": str(redir_pid_file)})
    deadline = time.time() + 5
    redir_pid = None
    while time.time() < deadline:
        try:
            redir_pid = int(redir_pid_file.read_text().strip())
            break
        except (FileNotFoundError, ValueError):
            time.sleep(0.05)
    check("browser open: redirect dummy started",
          redir_pid is not None, "")
    if redir_pid is None:
        print("FAILURES:", FAILURES)
        return 1
    state_path.write_text(f"pid={redir_pid}\ngpu=yes\n")
    try:
        r = run_cli(binary, ["browser", "open", "https://google.com"],
                    warm_env)
        # Liveness captured before the finally's SIGKILL (see the
        # idempotent open above): checking after the kill races
        # the reaper and flakes "pid X is gone" under load.
        redir_alive = not _pid_gone(redir_pid)
    finally:
        try:
            os.kill(redir_pid, 9)
        except OSError:
            pass
    check("browser open: redirect open exits 0 + opened + tab id",
          r.returncode == 0 and "opened: https://google.com" in r.stdout
          and "tab: " + "G" * 32 in r.stdout,
          r.stdout + r.stderr)
    check("browser open: redirect open prints the redirected tab URL",
          "https://www.google.com/" in r.stdout, r.stdout)
    check("browser open: redirect open issues no PUT /json/new",
          ("PUT", "/json/new?https://google.com") not in REQUESTS,
          str(REQUESTS))
    check("browser open: redirect open launches nothing",
          not argv_log.exists() or not argv_log.read_text().strip(),
          argv_log.read_text() if argv_log.exists() else "")
    check("browser open: redirect open leaves Chromium alive",
          redir_alive, f"pid {redir_pid} is gone")
    check("browser open: redirect open closes the stale local tab",
          ("GET", "/json/close/" + "A" * 32) in REQUESTS,
          str(REQUESTS))
    check("browser open: redirect open keeps the www tab",
          ("GET", "/json/close/" + "G" * 32) not in REQUESTS
          and any(t["id"] == "G" * 32 for t in TABS),
          str(REQUESTS) + " / " + str([t["id"] for t in TABS]))

    # --- browser open: no duplicate launch while Chromium starts ---
    # CDP is down but a Chromium process is alive (a launch already
    # in flight — a cold start under TCG takes ~13 s). Launching a
    # duplicate here hands off to the in-flight instance and
    # accumulates a tab per open (m13: tabs 1→2→3→4). The contract:
    # the CLI waits briefly for CDP, then returns "launched:"
    # without launching a duplicate (argv.log empty) and without
    # killing the in-flight instance.
    starting = tmp / "fake-chromium-starting.py"
    starting.write_text(
        "#!/usr/bin/env python3\n"
        "import os, sys, time\n"
        "pid = os.fork()\n"
        "if pid > 0:\n"
        "    sys.exit(0)\n"
        "os.setsid()\n"
        "with open(os.environ['STARTING_PID_FILE'], 'w') as f:\n"
        "    f.write(str(os.getpid()))\n"
        "devnull = os.open('/dev/null', os.O_RDWR)\n"
        "for fd in (0, 1, 2):\n"
        "    os.dup2(devnull, fd)\n"
        "time.sleep(60)\n")
    os.chmod(starting, 0o755)
    start_port = free_port()  # nothing listening: CDP down
    start_pid_file = tmp / "starting.pid"
    proc = subprocess.run(
        [sys.executable, str(starting),
         f"--remote-debugging-port={start_port}",
         "--user-data-dir=" + str(tmp / "chromium-profile"),
         "--app=https://example.com"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
        env={**os.environ, "STARTING_PID_FILE": str(start_pid_file)})
    deadline = time.time() + 5
    start_pid = None
    while time.time() < deadline:
        try:
            start_pid = int(start_pid_file.read_text().strip())
            break
        except (FileNotFoundError, ValueError):
            time.sleep(0.05)
    check("browser open: starting Chromium started",
          start_pid is not None, "")
    if start_pid is None:
        print("FAILURES:", FAILURES)
        return 1
    start_env = {"SEVYN_CDP_PORT": str(start_port),
                 "SEVYN_CHROMIUM_BIN": str(rec),
                 "SEVYN_CHROMIUM_STATE": str(state_path),
                 "SEVYN_CDP_WAIT_S": "6",
                 "FAKE_ARGV_LOG": str(argv_log)}
    state_path.write_text(f"pid={start_pid}\ngpu=yes\n")
    if argv_log.exists():
        argv_log.unlink()
    t0 = time.time()
    try:
        r = run_cli(binary, ["browser", "open", "https://example.com"],
                    start_env)
        # Liveness captured before the finally's SIGKILL (see the
        # idempotent open above): checking after the kill races
        # the reaper and flakes "pid X is gone" under load. This
        # is the assertion that failed 3x consecutively on #264.
        start_alive = not _pid_gone(start_pid)
    finally:
        try:
            os.kill(start_pid, 9)
        except OSError:
            pass
    dt = time.time() - t0
    check("browser open: starting instance returns launched (exit 0)",
          r.returncode == 0 and "launched: https://example.com" in r.stdout,
          r.stdout + r.stderr)
    check("browser open: no duplicate launch while starting",
          not argv_log.exists() or not argv_log.read_text().strip(),
          argv_log.read_text() if argv_log.exists() else "")
    check("browser open: starting instance is not killed",
          start_alive, f"pid {start_pid} is gone")
    check("browser open: starting-instance wait bounded (~2 s)",
          dt < 8, f"took {dt:.1f}s")

    # --- browser activate / close ---
    # (Reset the tab list: the `browser close` check above removed
    # BBBB from the fake.)
    TABS[:] = [dict(t) for t in _INITIAL_TABS]
    r = run_cli(binary, ["browser", "activate",
                         "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"], env)
    check("browser activate: exit 0 + prints id",
          r.returncode == 0 and
          "activated: AAAA" in r.stdout, r.stdout + r.stderr)
    r = run_cli(binary, ["browser", "activate", "NOPE"], env)
    check("browser activate: unknown id exits 1",
          r.returncode == 1, r.stdout + r.stderr)
    r = run_cli(binary, ["browser", "close",
                         "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"], env)
    check("browser close: exit 0 + prints id",
          r.returncode == 0 and "closed: BBBB" in r.stdout,
          r.stdout + r.stderr)

    # --- browser status when CDP is down ---
    dead = dict(env)
    dead["SEVYN_CDP_PORT"] = str(free_port())  # nothing listening
    r = run_cli(binary, ["browser", "status"], dead)
    check("browser status: exit 1 + running no when CDP down",
          r.returncode == 1 and "running: no" in r.stdout,
          r.stdout + r.stderr)
    r = run_cli(binary, ["browser", "tabs"], dead)
    check("browser tabs: exit 1 when CDP down", r.returncode == 1)

    # --- browser open launches Chromium when it is not running ---
    # The "binary" is /bin/true: it exits at once, so CDP never
    # answers. The launch must return promptly with "launched:"
    # (exit 0) — the CLI cannot know whether Chromium is just slow,
    # so the failure is observable via `browser status` afterwards,
    # not via the open itself. (The old contract returned exit 1 +
    # "did not answer CDP" after the wait; that blocked the caller
    # under the host's 10 s exec timeout on every cold start.)
    launch_env = dict(dead)
    launch_env["SEVYN_CHROMIUM_BIN"] = "/bin/true"
    launch_env["SEVYN_CDP_WAIT_S"] = "2"
    t0 = time.time()
    r = run_cli(binary, ["browser", "open", "https://example.com"],
                launch_env)
    dt = time.time() - t0
    check("browser open: slow start returns launched (exit 0)",
          r.returncode == 0 and "launched: https://example.com" in r.stdout,
          r.stdout + r.stderr)
    check("browser open: launch wait bounded (~2 s, not 60)",
          dt < 10, f"took {dt:.1f}s")
    r = run_cli(binary, ["browser", "status"], launch_env)
    check("browser status: still running no after a failed launch",
          r.returncode == 1 and "running: no" in r.stdout,
          r.stdout + r.stderr)

    # --- browser open: CDP comes up DURING the wait (slow start) ---
    # A fake Chromium that sleeps 1 s, then serves CDP on the port
    # from SEVYN_CDP_PORT, with the launched URL as its only tab.
    # `browser open` must return "opened:" + that tab's id — this is
    # the path the check relies on for a fast start, and it exercises
    # the find-tab-by-URL lookup. The fake exits on its own after
    # 15 s so no process lingers.
    fake_chromium = tmp / "fake-chromium.py"
    fake_chromium.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, socket, sys, threading, time\n"
        "from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer\n"
        "port = int(os.environ.get('SEVYN_CDP_PORT', '9222'))\n"
        "# M13: the URL rides in --app=<url> (chromeless launch),\n"
        "# never positionally — fall back to argv[-1] for the plain\n"
        "# about:blank launch, whose last arg is --user-data-dir.\n"
        "url = next((a[6:] for a in sys.argv[1:]\n"
        "            if a.startswith('--app=')),\n"
        "           sys.argv[-1] if len(sys.argv) > 1 else 'about:blank')\n"
        "# FAKE_CDP_MODE=silent: bind the port, accept connections,\n"
        "# and never respond — the bound-but-silent CDP server\n"
        "# (m13(a)). The CLI's wait must stay wall-clock bounded\n"
        "# against it; the fake exits on its own after 15 s.\n"
        "if os.environ.get('FAKE_CDP_MODE') == 'silent':\n"
        "    s = socket.socket()\n"
        "    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\n"
        "    s.bind(('127.0.0.1', port))\n"
        "    s.listen(16)\n"
        "    s.settimeout(0.5)\n"
        "    conns = []\n"
        "    end = time.time() + 15\n"
        "    while time.time() < end:\n"
        "        try:\n"
        "            c, _ = s.accept()\n"
        "            conns.append(c)\n"
        "        except socket.timeout:\n"
        "            pass\n"
        "    sys.exit(0)\n"
        "class H(BaseHTTPRequestHandler):\n"
        "    protocol_version = 'HTTP/1.0'\n"
        "    def log_message(self, *a): pass\n"
        "    def _j(self, code, obj):\n"
        "        body = json.dumps(obj).encode()\n"
        "        self.send_response(code)\n"
        "        self.send_header('Content-Type', 'application/json')\n"
        "        self.send_header('Content-Length', str(len(body)))\n"
        "        self.end_headers()\n"
        "        self.wfile.write(body)\n"
        "    def do_GET(self):\n"
        "        if self.path == '/json/version':\n"
        "            self._j(200, {'Browser': 'Chrome/159.0.8150.0'})\n"
        "        elif self.path == '/json/list':\n"
        "            self._j(200, [{'id': 'E' * 32, 'title': 'Delayed Page',\n"
        "                           'type': 'page', 'url': os.environ.get('FAKE_CDP_TAB_URL', url)}])\n"
        "        else:\n"
        "            self.send_response(404); self.end_headers()\n"
        "time.sleep(1)\n"
        "srv = ThreadingHTTPServer(('127.0.0.1', port), H)\n"
        "threading.Thread(target=srv.serve_forever, daemon=True).start()\n"
        "time.sleep(15)\n")
    os.chmod(fake_chromium, 0o755)
    slow_port = free_port()
    slow_env = {"SEVYN_CDP_PORT": str(slow_port),
                "SEVYN_CHROMIUM_BIN": str(fake_chromium),
                "SEVYN_CDP_WAIT_S": "10"}
    t0 = time.time()
    r = run_cli(binary, ["browser", "open", "https://example.com"],
                slow_env)
    dt = time.time() - t0
    check("browser open: CDP up during wait returns opened + tab",
          r.returncode == 0 and "opened: https://example.com" in r.stdout
          and "tab: " + "E" * 32 in r.stdout,
          r.stdout + r.stderr)
    check("browser open: slow-start wait bounded (~1 s, not the full 10)",
          dt < 10, f"took {dt:.1f}s")

    # --- browser open: a redirected tab is reported by identity ---
    # The server redirects to an unrelated URL (short link, or a
    # host+path the www. tolerance cannot match): `browser open`
    # must still report the opened tab — M13 is single-tab, so the
    # sole listed page tab IS the opened one. Without the sole-tab
    # fallback no "tab:" line is printed, the app never finds the
    # tab, and the embed is never attempted (2026-11-29). The fake
    # serves no /json/close, so the enforcement's close attempt
    # against the redirected tab 404s and the tab stays listed.
    redir_slow_env = {"SEVYN_CDP_PORT": str(free_port()),
                      "SEVYN_CHROMIUM_BIN": str(fake_chromium),
                      "SEVYN_CDP_WAIT_S": "10",
                      "FAKE_CDP_TAB_URL": "https://www.example.org/welcome"}
    t0 = time.time()
    r = run_cli(binary, ["browser", "open", "https://example.com"],
                redir_slow_env)
    dt = time.time() - t0
    check("browser open: redirected tab reported by identity",
          r.returncode == 0 and "opened: https://example.com" in r.stdout
          and "tab: " + "E" * 32 in r.stdout
          and "https://www.example.org/welcome" in r.stdout,
          r.stdout + r.stderr)
    check("browser open: redirected-tab wait bounded",
          dt < 10, f"took {dt:.1f}s")

    # --- browser open: CDP port bound but silent (m13(a)) ---
    # The fake binds the port, accepts connections, and never
    # responds. The old wait loop's 5 s probe timeout made
    # wait_for_cdp(3) take ~15 s and the host killed the CLI at
    # 10 s. The wait is wall-clock bounded now: the whole cold
    # open (GPU attempt + fallback, SEVYN_CDP_WAIT_S=2) must finish
    # well inside 10 s and print "launched:".
    silent_port = free_port()
    silent_env = {"SEVYN_CDP_PORT": str(silent_port),
                  "SEVYN_CHROMIUM_BIN": str(fake_chromium),
                  "SEVYN_CDP_WAIT_S": "2",
                  "FAKE_CDP_MODE": "silent",
                  "SEVYN_CHROMIUM_STATE": str(tmp / "chromium.state")}
    t0 = time.time()
    r = run_cli(binary, ["browser", "open", "https://example.com"],
                silent_env)
    dt = time.time() - t0
    check("browser open: silent CDP port returns launched (exit 0)",
          r.returncode == 0 and "launched: https://example.com" in r.stdout,
          r.stdout + r.stderr)
    check("browser open: silent-CDP wait bounded (< 8 s)",
          dt < 8, f"took {dt:.1f}s")

    # --- browser embed / embedded status (Stage 5) ---
    # The CLI half of the contract, against a fake runtime (the
    # Browser host's control socket). The state file names a live
    # pid (this test process) as the Chromium pid; the fake CDP
    # server is still answering, so `browser status` reports
    # running: yes throughout.
    runtime_path = str(tmp / "runtime.sock")
    runtime = FakeRuntime(runtime_path)
    runtime.start()
    embed_state = tmp / "embed-chromium.state"
    embed_state.write_text(f"pid={os.getpid()}\ngpu=yes\n")
    embed_env = dict(env)
    embed_env["SEVYN_RUNTIME_SOCK"] = runtime_path
    embed_env["SEVYN_CHROMIUM_STATE"] = str(embed_state)
    try:
        r = run_cli(binary, ["browser", "embed", "0", "152", "800", "348"],
                    embed_env)
        check("browser embed: exit 0 on adoption", r.returncode == 0,
              r.stdout + r.stderr)
        check("browser embed: prints the adopted rect",
              r.stdout.strip() == "embedded: yes 0,152,800x348", r.stdout)
        check("browser embed: host got browser-embed with the state pid",
              runtime.recorded() ==
              [f"browser-embed {os.getpid()} 0 152 800 348"],
              str(runtime.recorded()))
        # Idempotent re-embed (same rect): the CLI sends it again
        # and the host answers the same line.
        r = run_cli(binary, ["browser", "embed", "0", "152", "800", "348"],
                    embed_env)
        check("browser embed: re-embed is exit 0",
              r.returncode == 0 and
              r.stdout.strip() == "embedded: yes 0,152,800x348",
              r.stdout + r.stderr)
        check("browser embed: re-embed reaches the host",
              len(runtime.recorded()) == 2, str(runtime.recorded()))
        # browser status reports the adopted state from the host.
        r = run_cli(binary, ["browser", "status"], embed_env)
        check("browser status: embedded yes with the live rect",
              r.returncode == 0 and
              "embedded: yes 0,152,800x348" in r.stdout, r.stdout)
    finally:
        runtime.close()

    # Fresh runtime, nothing adopted yet: status reports no.
    runtime2 = FakeRuntime(str(tmp / "runtime2.sock"))
    runtime2.start()
    embed_env2 = dict(embed_env)
    embed_env2["SEVYN_RUNTIME_SOCK"] = str(tmp / "runtime2.sock")
    try:
        r = run_cli(binary, ["browser", "status"], embed_env2)
        check("browser status: embedded no before any embed",
              r.returncode == 0 and "embedded: no" in r.stdout, r.stdout)
        # A host whose compositor is gone fails the embed (the
        # error surfaces, exit 1 — the app shows it, not a blank).
        runtime2.close()
        failing = FakeRuntime(str(tmp / "runtime3.sock"), fail_embed=True)
        failing.start()
        embed_env3 = dict(embed_env)
        embed_env3["SEVYN_RUNTIME_SOCK"] = str(tmp / "runtime3.sock")
        try:
            r = run_cli(binary, ["browser", "embed", "0", "152", "800",
                                 "348"], embed_env3)
            check("browser embed: compositor failure is exit 1",
                  r.returncode == 1, r.stdout + r.stderr)
            check("browser embed: compositor error is printed",
                  r.stdout.strip() == "error: compositor unavailable",
                  r.stdout)
        finally:
            failing.close()
    finally:
        runtime2.close()

    # No runtime socket at all (Browser app not running): embed
    # fails, and status still reports embedded: no instead of
    # failing the whole status over it.
    no_runtime_env = dict(embed_env)
    no_runtime_env["SEVYN_RUNTIME_SOCK"] = str(tmp / "no-such.sock")
    r = run_cli(binary, ["browser", "embed", "0", "152", "800", "348"],
                no_runtime_env)
    check("browser embed: no runtime socket is exit 1",
          r.returncode == 1 and "not running" in r.stderr,
          r.stdout + r.stderr)
    r = run_cli(binary, ["browser", "status"], no_runtime_env)
    check("browser status: no runtime socket still reports embedded no",
          "embedded: no" in r.stdout, r.stdout)
    # Dead Chromium pid: embed refuses before touching the socket.
    dead_state = tmp / "dead-chromium.state"
    dead_state.write_text("pid=999999\ngpu=yes\n")
    dead_env = dict(embed_env)
    dead_env["SEVYN_CHROMIUM_STATE"] = str(dead_state)
    r = run_cli(binary, ["browser", "embed", "0", "152", "800", "348"],
                dead_env)
    check("browser embed: dead Chromium pid is exit 1",
          r.returncode == 1 and "not running" in r.stderr,
          r.stdout + r.stderr)
    # Bad arguments never reach the socket.
    for args in (["browser", "embed", "0", "152", "800"],
                 ["browser", "embed", "0", "152", "0", "348"],
                 ["browser", "embed", "0", "152", "800", "x"],
                 ["browser", "embed", "-1", "152", "800", "348"]):
        r = run_cli(binary, args, embed_env)
        check(f"browser embed: bad args exit 1 ({' '.join(args[2:])})",
              r.returncode == 1, r.stdout + r.stderr)

    # --- browser embed-app / release-app / embedded-app (WebView) ---
    # The per-app verbs: the CLI connects to the TARGET app's control
    # socket (sevyn-runtime-<appid>.sock under SEVYN_RUNTIME_SOCK_DIR,
    # like the host's defaultSocketPath), not the Browser's. The state
    # file still names a live pid as the Chromium pid.
    app_runtime_path = str(tmp / "sevyn-runtime-myapp.sock")
    app_runtime = FakeRuntime(app_runtime_path)
    app_runtime.start()
    app_env = dict(env)
    app_env.pop("SEVYN_RUNTIME_SOCK", None)
    app_env["SEVYN_RUNTIME_SOCK_DIR"] = str(tmp)
    app_env["SEVYN_CHROMIUM_STATE"] = str(embed_state)
    try:
        r = run_cli(binary,
                    ["browser", "embed-app", "myapp", "0", "152", "800",
                     "348"],
                    app_env)
        check("browser embed-app: exit 0 on adoption", r.returncode == 0,
              r.stdout + r.stderr)
        check("browser embed-app: prints the adopted rect",
              r.stdout.strip() == "embedded: yes 0,152,800x348", r.stdout)
        check("browser embed-app: host got browser-embed with the state pid",
              app_runtime.recorded() ==
              [f"browser-embed {os.getpid()} 0 152 800 348"],
              str(app_runtime.recorded()))
        r = run_cli(binary, ["browser", "embedded-app", "myapp"], app_env)
        check("browser embedded-app: exit 0 with the adopted rect",
              r.returncode == 0 and
              r.stdout.strip() == "embedded: yes 0,152,800x348",
              r.stdout + r.stderr)
        r = run_cli(binary, ["browser", "release-app", "myapp"], app_env)
        check("browser release-app: exit 0 and prints ok released",
              r.returncode == 0 and r.stdout.strip() == "ok released",
              r.stdout + r.stderr)
        check("browser release-app: host got browser-release",
              app_runtime.recorded()[-1] == "browser-release",
              str(app_runtime.recorded()))
        r = run_cli(binary, ["browser", "embedded-app", "myapp"], app_env)
        check("browser embedded-app: exit 0 with embedded no after release",
              r.returncode == 0 and r.stdout.strip() == "embedded: no",
              r.stdout + r.stderr)
        # Releasing again is not an error (the WebView releases on
        # unmount even when nothing is adopted).
        r = run_cli(binary, ["browser", "release-app", "myapp"], app_env)
        check("browser release-app: second release prints ok not-embedded",
              r.returncode == 0 and r.stdout.strip() == "ok not-embedded",
              r.stdout + r.stderr)
        # A different app id has its own socket: nothing answers
        # there, so embed-app fails instead of reaching myapp.
        r = run_cli(binary,
                    ["browser", "embed-app", "otherapp", "0", "152", "800",
                     "348"],
                    app_env)
        check("browser embed-app: another app's socket is exit 1",
              r.returncode == 1 and "not running" in r.stderr,
              r.stdout + r.stderr)
        # Bad arguments never reach the socket (bad id, bad rect,
        # missing rect, path-traversal id).
        for args in (["browser", "embed-app", "myapp", "0", "152", "800"],
                     ["browser", "embed-app", "myapp", "0", "152", "0",
                      "348"],
                     ["browser", "embed-app", "myapp", "0", "152", "800",
                      "x"],
                     ["browser", "embed-app", "../myapp", "0", "152", "800",
                      "348"],
                     ["browser", "embed-app", "my app", "0", "152", "800",
                      "348"],
                     ["browser", "release-app"],
                     ["browser", "embedded-app", "myapp", "extra"]):
            r = run_cli(binary, args, app_env)
            check("browser embed-app/release-app: bad args exit 1 "
                  f"({' '.join(args[1:])})",
                  r.returncode == 1, r.stdout + r.stderr)
        # SEVYN_RUNTIME_SOCK (the full-path override) wins over the
        # per-app directory, the same way the host's defaultSocketPath
        # honours it.
        override_env = dict(app_env)
        override_env["SEVYN_RUNTIME_SOCK"] = app_runtime_path
        override_env.pop("SEVYN_RUNTIME_SOCK_DIR", None)
        r = run_cli(binary,
                    ["browser", "embed-app", "someother", "0", "152", "800",
                     "348"],
                    override_env)
        check("browser embed-app: SEVYN_RUNTIME_SOCK override wins",
              r.returncode == 0 and
              r.stdout.strip() == "embedded: yes 0,152,800x348",
              r.stdout + r.stderr)
    finally:
        app_runtime.close()

    # --- net ---
    r = run_cli(binary, ["net", "status"], {})
    check("net status: exit 0", r.returncode == 0, r.stderr)
    for field in ("interface: ", "address: ", "gateway: ", "dns: ",
                  "wifi: "):
        check(f"net status: prints {field.strip()}", field in r.stdout,
              r.stdout)
    r = run_cli(binary, ["net", "dns", "localhost"], {})
    check("net dns: localhost resolves to 127.0.0.1",
          r.returncode == 0 and r.stdout.strip() == "localhost 127.0.0.1",
          r.stdout + r.stderr)
    # (The sandbox resolver answers every name — wildcard — so an
    # unresolvable name is not a portable negative test; an invalid
    # hostname with a space fails in getaddrinfo before any resolver
    # is consulted.)
    r = run_cli(binary, ["net", "dns", "not a host"], {})
    check("net dns: invalid hostname exits 1", r.returncode == 1)

    # net announce against a fake statusd.
    status_path = str(tmp / "status.sock")
    fake = FakeStatusd(status_path)
    fake.start()
    try:
        r = run_cli(binary, ["net", "announce"],
                    {"SEVYN_STATUS_SOCK": status_path})
        check("net announce: exit 0", r.returncode == 0, r.stderr)
        deadline = time.time() + 5
        seen = []
        while time.time() < deadline:
            seen = fake.recorded()
            if seen:
                break
            time.sleep(0.05)
        check("net announce: sends one SET wifi line",
              len(seen) == 1 and seen[0] in ("SET wifi on", "SET wifi off"),
              str(seen))
        check("net announce: prints the wifi value",
              r.stdout.strip() in ("wifi: on", "wifi: off"), r.stdout)
        # net status reads the live wifi value from the fake statusd.
        r = run_cli(binary, ["net", "status"],
                    {"SEVYN_STATUS_SOCK": status_path})
        check("net status: wifi value comes from statusd",
              "wifi: on" in r.stdout, r.stdout)

        # --- volume: the Control Center slider's statusd half
        # (surface (i)). `sevyn volume set <n>` writes the statusd
        # `volume` key (0..100); the tray reads it from the snapshot.
        # The audiod half is `Sevyn.audioVolume`, not this verb.
        r = run_cli(binary, ["volume", "set", "80"],
                    {"SEVYN_STATUS_SOCK": status_path})
        check("volume set: exit 0", r.returncode == 0, r.stderr)
        check("volume set: prints volume=80",
              r.stdout.strip() == "volume=80", r.stdout)
        deadline = time.time() + 5
        seen = []
        while time.time() < deadline:
            seen = fake.recorded()
            if "SET volume 80" in seen:
                break
            time.sleep(0.05)
        check("volume set: sends SET volume 80 to statusd",
              "SET volume 80" in seen, str(seen))
        for bad in ("101", "-1", "abc"):
            r = run_cli(binary, ["volume", "set", bad],
                        {"SEVYN_STATUS_SOCK": status_path})
            check(f"volume set: {bad} exits 1", r.returncode == 1)
            check(f"volume set: {bad} names the 0..100 range",
                  "0..100" in r.stderr, r.stderr)
        r = run_cli(binary, ["volume", "set"],
                    {"SEVYN_STATUS_SOCK": status_path})
        check("volume set: missing value exits 1", r.returncode == 1)
    finally:
        fake.close()

    # --- settings: wallpaperStyle (macos / macos-light / frost / glow) ---
    # The Settings UI lists macOS and macOS Light, but the validator
    # only accepted default|solid|cosmic|minimal, so tapping either
    # never stuck — and read_settings repaired a hand-edited "macos"
    # back to default. The verbs honour SEVYN_SETTINGS_PATH, so the
    # whole round-trip is testable off-device against a temp file.
    settings_path = str(tmp / "settings.json")
    settings_env = {"SEVYN_SETTINGS_PATH": settings_path}
    # Fresh system: defaults, no file needed.
    r = run_cli(binary, ["settings", "get", "wallpaperStyle"], settings_env)
    check("settings get: fresh default style is default",
          r.returncode == 0
          and r.stdout.strip() == "wallpaperStyle=default",
          r.stdout + r.stderr)
    r = run_cli(binary, ["settings", "get", "wallpaperColor"], settings_env)
    check("settings get: fresh default color is #090b11",
          r.returncode == 0
          and r.stdout.strip() == "wallpaperColor=#090b11",
          r.stdout + r.stderr)
    # Every style the UI lists sets and survives a read-back.
    for style in ("default", "solid", "cosmic", "minimal",
                  "macos", "macos-light", "frost", "glow"):
        r = run_cli(binary, ["settings", "set", "wallpaperStyle", style],
                    settings_env)
        check(f"settings set: {style} exits 0",
              r.returncode == 0, r.stdout + r.stderr)
        r = run_cli(binary, ["settings", "get", "wallpaperStyle"],
                    settings_env)
        check(f"settings get: {style} survives a read-back",
              r.returncode == 0
              and r.stdout.strip() == f"wallpaperStyle={style}",
              r.stdout + r.stderr)
    # An invalid style is still refused, and the stored value is
    # untouched by the refused set.
    r = run_cli(binary, ["settings", "set", "wallpaperStyle", "neon"],
                settings_env)
    check("settings set: invalid style exits 1", r.returncode == 1)
    check("settings set: invalid style names the eight accepted styles",
          "default|solid|cosmic|minimal|macos|macos-light|frost|glow" in r.stderr,
          r.stderr)
    r = run_cli(binary, ["settings", "get", "wallpaperStyle"], settings_env)
    check("settings get: refused set leaves the stored style alone",
          r.stdout.strip() == "wallpaperStyle=glow",
          r.stdout + r.stderr)
    # A hand-edited file with "macos" is honoured, not repaired back
    # to default (the read path gates on the same validator).
    Path(settings_path).write_text(
        '{"wallpaperStyle": "macos", "wallpaperColor": "#090b11"}\n')
    r = run_cli(binary, ["settings", "get", "wallpaperStyle"], settings_env)
    check("settings get: hand-edited macos survives the read",
          r.stdout.strip() == "wallpaperStyle=macos", r.stdout + r.stderr)
    # ... and a hand-edited invalid style still repairs to default.
    Path(settings_path).write_text(
        '{"wallpaperStyle": "neon", "wallpaperColor": "#090b11"}\n')
    r = run_cli(binary, ["settings", "get", "wallpaperStyle"], settings_env)
    check("settings get: hand-edited invalid style repairs to default",
          r.stdout.strip() == "wallpaperStyle=default", r.stdout + r.stderr)

    # --- settings: onboarding keys (first-boot setup) ---
    # The thirty-three-key store: every new key round-trips, an invalid
    # value is refused (exit 1, file untouched), and a set writes
    # one complete valid JSON file (atomic temp+rename — no .tmp
    # left behind, no torn half).
    onboarding_cases = [
        ("onboardingCompleted", "1", "0"),
        ("onboardingStep", "passcode", "hello"),
        ("termsAccepted", "1", "0"),
        ("language", "en-US", "en"),
        ("region", "GB", "US"),
        ("keyboard", "dvorak", "us"),
        ("timezone", "Europe/London", "UTC"),
        ("sevynIdHandle", "kevon@sevynid.com", ""),
        ("mode", "light", "dark"),
        ("accent", "coral", "violet"),
        ("filesView", "grid", "list"),
        ("displayMode", "extend", "mirror"),
        ("displaySide", "left", "right"),
        ("displayOutputs", "SEVYN-2=1920x1080", ""),
        ("privacyCrashReports", "1", "0"),
        ("privacyUsageAnalytics", "1", "0"),
        ("privacyLocationServices", "1", "0"),
        ("privacyPersonalizedSuggestions", "1", "0"),
        ("volumeMutedFrom", "38", "0"),
        ("sessionRestore", "0", "1"),
    ]
    for key, good, default in onboarding_cases:
        r = run_cli(binary, ["settings", "get", key], settings_env)
        check(f"settings get: fresh default {key} is {default or '(empty)'}",
              r.returncode == 0
              and r.stdout.strip() == f"{key}={default}",
              r.stdout + r.stderr)
        r = run_cli(binary, ["settings", "set", key, good], settings_env)
        check(f"settings set: {key}={good} exits 0",
              r.returncode == 0, r.stdout + r.stderr)
        r = run_cli(binary, ["settings", "get", key], settings_env)
        check(f"settings get: {key}={good} survives a read-back",
              r.returncode == 0
              and r.stdout.strip() == f"{key}={good}",
              r.stdout + r.stderr)
    # Legacy digits still round-trip: a device mid-flow when the
    # step IDs landed keeps its step (the shell maps the digit to
    # its step on read). They are readable, never written again.
    r = run_cli(binary, ["settings", "set", "onboardingStep", "1"],
                settings_env)
    check("settings set: legacy onboardingStep=1 still exits 0",
          r.returncode == 0, r.stdout + r.stderr)
    r = run_cli(binary, ["settings", "get", "onboardingStep"], settings_env)
    check("settings get: legacy onboardingStep=1 reads back",
          r.returncode == 0 and r.stdout.strip() == "onboardingStep=1",
          r.stdout + r.stderr)
    # Invalid values are refused and leave the stored value alone.
    invalid_cases = [
        ("onboardingCompleted", "2"),
        ("onboardingStep", "10"),
        ("termsAccepted", "2"),
        ("language", "english"),
        ("region", "usa"),
        ("keyboard", "qwerty"),
        ("timezone", "New York"),
        ("sevynIdHandle", 'a"b'),
        ("mode", "blue"),
        ("accent", "orange"),
        ("filesView", "icons"),
        ("displayMode", "side-by-side"),
        ("displaySide", "up"),
        ("displayOutputs", 'SEVYN-2="1920x1080"'),
        ("displayOutputs", "SEVYN-2=1920"),
        ("displayOutputs", "SEVYN-2=0x1080"),
        ("privacyCrashReports", "2"),
        ("privacyUsageAnalytics", "yes"),
        ("privacyLocationServices", "2"),
        ("privacyPersonalizedSuggestions", "yes"),
        ("volumeMutedFrom", "101"),
        ("volumeMutedFrom", "-1"),
        ("sessionRestore", "yes"),
    ]
    for key, bad in invalid_cases:
        before = Path(settings_path).read_text()
        r = run_cli(binary, ["settings", "set", key, bad], settings_env)
        check(f"settings set: {key}={bad} exits 1", r.returncode == 1)
        check(f"settings set: refused {key} leaves the file alone",
              Path(settings_path).read_text() == before)
    # The file on disk is one complete valid JSON object with all
    # thirty-three keys, and no temp file survives the write.
    stored = json.loads(Path(settings_path).read_text())
    check("settings file: valid JSON with all thirty-three keys",
          set(stored) == {"wallpaperStyle", "wallpaperColor",
                          "onboardingCompleted", "onboardingStep", "termsAccepted",
                          "language", "region", "keyboard", "timezone",
                          "sevynIdHandle", "mode", "accent",
                          "accessibilityScreenReader",
                          "accessibilityMagnifier",
                          "accessibilityHighContrast",
                          "accessibilityStickyKeys",
                          "accessibilitySlowKeys",
                          "accessibilityBounceKeys", "filesView",
                          "displayMode", "displaySide", "displayOutputs",
                          "privacyCrashReports", "privacyUsageAnalytics",
                          "privacyLocationServices",
                          "privacyPersonalizedSuggestions",
                          "volumeMutedFrom", "sessionRestore",
                          "lockTimeout", "lockAtBoot",
                          "idleSuspendBatteryMins",
                          "idleSuspendAcMins", "lidAction"},
          str(sorted(stored)))
    check("settings file: no .tmp left behind",
          not Path(settings_path + ".tmp").exists())
    # A hand-edited file with only the onboarding flag reads back
    # with defaults for everything else (the test-image seed shape).
    Path(settings_path).write_text('{"onboardingCompleted": "1"}\n')
    r = run_cli(binary, ["settings", "get", "onboardingCompleted"],
                settings_env)
    check("settings get: seeded flag reads back as 1",
          r.stdout.strip() == "onboardingCompleted=1",
          r.stdout + r.stderr)
    r = run_cli(binary, ["settings", "get", "language"], settings_env)
    check("settings get: seeded file defaults language to en",
          r.stdout.strip() == "language=en", r.stdout + r.stderr)

    # --- onboarding skip verb ---
    # `sevyn onboarding skip` reads the kernel cmdline (SEVYN_CMDLINE_PATH
    # overrides it off-device, same pattern as SEVYN_SETTINGS_PATH):
    # skip=1 only for a whole `sevyn.onboarding=0` token.
    cmdline_path = str(tmp / "cmdline")
    cmdline_env = {"SEVYN_CMDLINE_PATH": cmdline_path}
    Path(cmdline_path).write_text(
        "console=ttyS0 sevyn.slot=A sevyn.onboarding=0\n")
    r = run_cli(binary, ["onboarding", "skip"], cmdline_env)
    check("onboarding skip: flag on the cmdline prints skip=1",
          r.returncode == 0 and r.stdout.strip() == "skip=1",
          r.stdout + r.stderr)
    Path(cmdline_path).write_text("console=ttyS0 sevyn.slot=A\n")
    r = run_cli(binary, ["onboarding", "skip"], cmdline_env)
    check("onboarding skip: no flag prints skip=0",
          r.returncode == 0 and r.stdout.strip() == "skip=0",
          r.stdout + r.stderr)
    Path(cmdline_path).write_text(
        "console=ttyS0 xsevyn.onboarding=0\n")
    r = run_cli(binary, ["onboarding", "skip"], cmdline_env)
    check("onboarding skip: xsevyn.onboarding=0 is not a token",
          r.stdout.strip() == "skip=0", r.stdout + r.stderr)
    Path(cmdline_path).write_text(
        "console=ttyS0 sevyn.onboarding=01\n")
    r = run_cli(binary, ["onboarding", "skip"], cmdline_env)
    check("onboarding skip: sevyn.onboarding=01 is not a token",
          r.stdout.strip() == "skip=0", r.stdout + r.stderr)
    r = run_cli(binary, ["onboarding", "frobnicate"], cmdline_env)
    check("onboarding: unknown subcommand exits 1", r.returncode == 1)

    # --- boot-mode verb (stick Try / Install / Portable) ---
    Path(cmdline_path).write_text(
        "console=ttyS0 sevyn.slot=A sevyn.live=1 "
        "sevyn.onboarding=0 sevyn.data=PARTUUID=ABC\n")
    r = run_cli(binary, ["boot-mode"], cmdline_env)
    check("boot-mode: Try entry prints mode=live",
          r.returncode == 0 and "mode=live" in r.stdout
          and "live=1" in r.stdout and "install=0" in r.stdout,
          r.stdout + r.stderr)
    Path(cmdline_path).write_text(
        "sevyn.live=1 sevyn.install=1 sevyn.onboarding=0\n")
    r = run_cli(binary, ["boot-mode"], cmdline_env)
    check("boot-mode: Install entry prints mode=install",
          "mode=install" in r.stdout and "install=1" in r.stdout,
          r.stdout + r.stderr)
    # Live update apply refuses before reaching any daemon.
    r = run_cli(binary, ["update", "apply"], cmdline_env)
    check("update apply in live mode refuses with live message",
          r.returncode == 1 and "live mode" in r.stderr,
          r.stdout + r.stderr)
    Path(cmdline_path).write_text(
        "sevyn.slot=A sevyn.data=PARTUUID=ABC\n")
    r = run_cli(binary, ["boot-mode"], cmdline_env)
    check("boot-mode: Portable/installed prints mode=persistent",
          "mode=persistent" in r.stdout and "live=0" in r.stdout,
          r.stdout + r.stderr)
    Path(cmdline_path).write_text("sevyn.live=10 xsevyn.live=1\n")
    r = run_cli(binary, ["boot-mode"], cmdline_env)
    check("boot-mode: sevyn.live=10 / xsevyn.live=1 are not tokens",
          "mode=persistent" in r.stdout, r.stdout + r.stderr)

    # --- browser multi-tab (bug 4) ---
    # One --app instance per tab: `browser open-tab` launches a
    # fresh Chromium on the next free slot (base port + slot, own
    # profile dir) and makes it active; `browser open` navigates
    # the active instance only; `browser activate` / `close` act
    # on the owning instance. A separate base port keeps this
    # section off the harness fake CDP server (which answers on
    # the base port and is not a Chromium instance). The tab fake
    # serves CDP on the --remote-debugging-port from its argv,
    # with the --app URL as its only page tab; its tab id is
    # derived from the port, so a tab keeps its id across a warm
    # open (relaunch) of its instance. about:blank reports as
    # chrome://newtab/ with the "New Tab" title — real Chromium
    # does — which is what the CLI's blank equivalence matches.
    tab_fake = tmp / "fake-chromium-tab.py"
    tab_fake.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, sys, threading, time\n"
        "from http.server import BaseHTTPRequestHandler, "
        "ThreadingHTTPServer\n"
        "port = None\n"
        "url = 'about:blank'\n"
        "for a in sys.argv[1:]:\n"
        "    if a.startswith('--remote-debugging-port='):\n"
        "        port = int(a.split('=', 1)[1])\n"
        "    elif a.startswith('--app='):\n"
        "        url = a[6:]\n"
        "log = os.environ.get('FAKE_ARGV_LOG', '')\n"
        "if log:\n"
        "    with open(log, 'a') as f:\n"
        "        f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
        "if port is None:\n"
        "    sys.exit(2)\n"
        "tab_id = '%032X' % port\n"
        "# Chromium canonicalizes a bare-host URL (a trailing slash),\n"
        "# so the fake does too — the CLI's tab lookup relies on it.\n"
        "from urllib.parse import urlparse as _up\n"
        "_p = _up(url)\n"
        "tab_url = url\n"
        "if _p.scheme in ('http', 'https') and _p.netloc and not _p.path:\n"
        "    tab_url = url + '/'\n"
        "if url == 'about:blank':\n"
        "    tab_url = 'chrome://newtab/'\n"
        "tab_title = 'New Tab' if url == 'about:blank' else url\n"
        "class H(BaseHTTPRequestHandler):\n"
        "    protocol_version = 'HTTP/1.0'\n"
        "    def log_message(self, *a): pass\n"
        "    def _j(self, code, obj):\n"
        "        body = json.dumps(obj).encode()\n"
        "        self.send_response(code)\n"
        "        self.send_header('Content-Type', 'application/json')\n"
        "        self.send_header('Content-Length', str(len(body)))\n"
        "        self.end_headers()\n"
        "        self.wfile.write(body)\n"
        "    def do_GET(self):\n"
        "        if self.path == '/json/version':\n"
        "            self._j(200, {'Browser': 'Chrome/159.0.8150.0'})\n"
        "        elif self.path == '/json/list':\n"
        "            self._j(200, [{'id': tab_id, 'title': tab_title,\n"
        "                           'type': 'page', 'url': tab_url,\n"
        "                           'webSocketDebuggerUrl': ''}])\n"
        "        elif (self.path.startswith('/json/activate/') or\n"
        "              self.path.startswith('/json/close/')):\n"
        "            self._j(200, {'id': tab_id})\n"
        "        else:\n"
        "            self.send_response(404); self.end_headers()\n"
        "srv = ThreadingHTTPServer(('127.0.0.1', port), H)\n"
        "threading.Thread(target=srv.serve_forever, daemon=True).start()\n"
        "import subprocess\n"
        "# A renderer-like child: real Chromium's children inherit\n"
        "# --remote-debugging-port= and --user-data-dir= in their\n"
        "# cmdlines (no --app=). The scan must count the instance\n"
        "# once, not once per child — M5 on #225 listed one tab\n"
        "# 4 times. Like a real child it exits when its parent\n"
        "# dies (reparented to pid 1), so a stop never leaves it\n"
        "# holding the port.\n"
        "_profile = ''\n"
        "for _a in sys.argv[1:]:\n"
        "    if _a.startswith('--user-data-dir='):\n"
        "        _profile = _a.split('=', 1)[1]\n"
        "subprocess.Popen([sys.executable, '-c',\n"
        "                  'import os, time; [time.sleep(0.2) for _ in '\n"
        "                  'range(300) if os.getppid() != 1]',\n"
        "                  '--type=renderer',\n"
        "                  '--remote-debugging-port=%d' % port,\n"
        "                  '--user-data-dir=' + _profile])\n"
        "while True:\n"
        "    time.sleep(3600)\n")
    os.chmod(tab_fake, 0o755)
    mt_port = free_port()
    mt_state = tmp / "mt-chromium.state"
    mt_argv_log = tmp / "mt-argv.log"
    mt_runtime = FakeRuntime(str(tmp / "mt-runtime.sock"))
    mt_runtime.start()
    mt_env = {"SEVYN_CDP_PORT": str(mt_port),
              "SEVYN_CHROMIUM_BIN": str(tab_fake),
              "SEVYN_CHROMIUM_STATE": str(mt_state),
              "SEVYN_CDP_WAIT_S": "6",
              "FAKE_ARGV_LOG": str(mt_argv_log),
              "SEVYN_RUNTIME_SOCK": str(tmp / "mt-runtime.sock")}
    mt_pids = []

    def mt_state_pid():
        try:
            for line in mt_state.read_text().splitlines():
                if line.startswith("pid="):
                    return int(line[4:])
        except (FileNotFoundError, ValueError):
            return None
        return None

    def mt_tabs():
        r = run_cli(binary, ["browser", "tabs"], mt_env)
        if r.returncode != 0:
            return [], r
        out = []
        for line in r.stdout.splitlines():
            if line.startswith("TAB "):
                parts = line[4:].split("\t")
                if len(parts) == 3:
                    out.append(tuple(parts))
        return out, r

    def mt_tab_id(stdout):
        lines = [l for l in stdout.splitlines() if l.startswith("tab: ")]
        if not lines:
            return None
        return lines[0][5:].split("\t")[0]

    try:
        # open-tab #1: a fresh instance on slot 0, active.
        r = run_cli(binary, ["browser", "open-tab", "https://example.com"],
                    mt_env)
        check("multi-tab: open-tab exits 0 + prints opened",
              r.returncode == 0 and
              "opened: https://example.com" in r.stdout,
              r.stdout + r.stderr)
        id1 = mt_tab_id(r.stdout)
        check("multi-tab: open-tab prints the tab line",
              id1 is not None and "https://example.com/" in r.stdout,
              r.stdout)
        pid1 = mt_state_pid()
        if pid1:
            mt_pids.append(pid1)
        check("multi-tab: open-tab records a live state pid",
              pid1 is not None and not _pid_gone(pid1), f"pid={pid1}")
        argv = _wait_for_argv(mt_argv_log)
        check("multi-tab: tab 1 launched on the base port + shared profile",
              any(f"--remote-debugging-port={mt_port}" in a and
                  '"--user-data-dir=/tmp/chromium-profile"' in a
                  for a in argv),
              str(argv))
        tabs, _ = mt_tabs()
        check("multi-tab: one tab after the first open-tab",
              len(tabs) == 1 and tabs[0][0] == id1, str(tabs))

        # open-tab #2: a second instance on slot 1; tab 1 survives.
        r = run_cli(binary, ["browser", "open-tab", "https://example.org"],
                    mt_env)
        check("multi-tab: second open-tab exits 0 + prints opened",
              r.returncode == 0 and
              "opened: https://example.org" in r.stdout,
              r.stdout + r.stderr)
        id2 = mt_tab_id(r.stdout)
        check("multi-tab: second tab has a different id",
              id2 is not None and id2 != id1, r.stdout)
        pid2 = mt_state_pid()
        if pid2:
            mt_pids.append(pid2)
        check("multi-tab: second open-tab becomes active (new state pid)",
              pid2 is not None and pid2 != pid1, f"pid1={pid1} pid2={pid2}")
        check("multi-tab: first instance still alive after open-tab",
              pid1 is not None and not _pid_gone(pid1), f"pid1={pid1}")
        argv = _wait_for_argv(mt_argv_log)
        check("multi-tab: tab 2 launched on base+1 + its own profile",
              any(f"--remote-debugging-port={mt_port + 1}" in a and
                  '"--user-data-dir=/tmp/chromium-profile-tab1"' in a
                  for a in argv),
              str(argv))
        tabs, _ = mt_tabs()
        check("multi-tab: tabs lists both, in slot order",
              len(tabs) == 2 and tabs[0][0] == id1 and tabs[1][0] == id2,
              str(tabs))
        r = run_cli(binary, ["browser", "status"], mt_env)
        check("multi-tab: status aggregates both tabs",
              r.returncode == 0 and "running: yes" in r.stdout and
              "tabs: 2" in r.stdout and
              "version: Chrome/159.0.8150.0" in r.stdout,
              r.stdout + r.stderr)

        # Warm `browser open` navigates the ACTIVE instance only.
        n_argv = len(_wait_for_argv(mt_argv_log))
        r = run_cli(binary, ["browser", "open", "https://example.net"],
                    mt_env)
        check("multi-tab: warm open prints opened + the active tab",
              r.returncode == 0 and
              "opened: https://example.net" in r.stdout and
              mt_tab_id(r.stdout) == id2, r.stdout + r.stderr)
        pid2b = mt_state_pid()
        if pid2b:
            mt_pids.append(pid2b)
        check("multi-tab: warm open relaunched the active instance",
              pid2b is not None and pid2b != pid2, f"pid2={pid2} pid2b={pid2b}")
        check("multi-tab: warm open leaves the other instance alive",
              pid1 is not None and not _pid_gone(pid1), f"pid1={pid1}")
        check("multi-tab: warm open relaunched on the same slot",
              len(_wait_for_argv(mt_argv_log)) == n_argv + 1 and
              any(f"--remote-debugging-port={mt_port + 1}" in a and
                  '"--user-data-dir=/tmp/chromium-profile-tab1"' in a
                  for a in _wait_for_argv(mt_argv_log)),
              str(_wait_for_argv(mt_argv_log)))
        tabs, _ = mt_tabs()
        check("multi-tab: warm open keeps both tabs (other untouched)",
              len(tabs) == 2 and tabs[0][0] == id1 and
              tabs[0][2] == "https://example.com/" and tabs[1][0] == id2 and
              tabs[1][2] == "https://example.net/", str(tabs))

        # Activate tab 1: state pid switches, and the CLI re-embeds
        # the new active instance at the current rect.
        r = run_cli(binary, ["browser", "embed", "0", "152", "800", "348"],
                    mt_env)
        check("multi-tab: embed the active tab first",
              r.returncode == 0 and
              r.stdout.strip() == "embedded: yes 0,152,800x348", r.stdout)
        r = run_cli(binary, ["browser", "activate", id1], mt_env)
        check("multi-tab: activate exits 0 + prints the id",
              r.returncode == 0 and f"activated: {id1}" in r.stdout,
              r.stdout + r.stderr)
        check("multi-tab: activate switches the state pid to tab 1",
              mt_state_pid() == pid1,
              f"state={mt_state_pid()} pid1={pid1}")
        check("multi-tab: activate re-embeds the new active instance",
              f"browser-embed {pid1} 0 152 800 348" in mt_runtime.recorded(),
              str(mt_runtime.recorded()))

        # Close tab 2: only its instance dies.
        r = run_cli(binary, ["browser", "close", id2], mt_env)
        check("multi-tab: close exits 0 + prints the id",
              r.returncode == 0 and f"closed: {id2}" in r.stdout,
              r.stdout + r.stderr)
        check("multi-tab: closed tab's instance is gone",
              pid2b is not None and _pid_gone(pid2b), f"pid2b={pid2b}")
        check("multi-tab: other tab survives the close",
              pid1 is not None and not _pid_gone(pid1), f"pid1={pid1}")
        tabs, _ = mt_tabs()
        check("multi-tab: one tab left after the close",
              len(tabs) == 1 and tabs[0][0] == id1, str(tabs))

        # Unknown ids fail in multi-tab mode too.
        r = run_cli(binary, ["browser", "activate", "NOPE"], mt_env)
        check("multi-tab: activate unknown id exits 1", r.returncode == 1,
              r.stdout + r.stderr)
        r = run_cli(binary, ["browser", "close", "NOPE"], mt_env)
        check("multi-tab: close unknown id exits 1", r.returncode == 1,
              r.stdout + r.stderr)

        # Blank tab: open-tab about:blank reports chrome://newtab/,
        # and a warm `browser open about:blank` on it is idempotent
        # (no relaunch — the state pid does not change).
        r = run_cli(binary, ["browser", "open-tab", "about:blank"], mt_env)
        check("multi-tab: open-tab about:blank exits 0 + prints opened",
              r.returncode == 0 and "opened: about:blank" in r.stdout,
              r.stdout + r.stderr)
        id3 = mt_tab_id(r.stdout)
        check("multi-tab: blank tab reports chrome://newtab/",
              id3 is not None and "chrome://newtab/" in r.stdout, r.stdout)
        pid3 = mt_state_pid()
        if pid3:
            mt_pids.append(pid3)
        tabs, _ = mt_tabs()
        check("multi-tab: blank tab joins the list",
              len(tabs) == 2 and tabs[1][0] == id3 and
              tabs[1][2] == "chrome://newtab/", str(tabs))
        n_argv = len(_wait_for_argv(mt_argv_log))
        r = run_cli(binary, ["browser", "open", "about:blank"], mt_env)
        check("multi-tab: warm open about:blank is idempotent",
              r.returncode == 0 and
              "opened: about:blank" in r.stdout and
              mt_tab_id(r.stdout) == id3, r.stdout + r.stderr)
        check("multi-tab: idempotent blank open does not relaunch",
              mt_state_pid() == pid3 and
              len(_wait_for_argv(mt_argv_log)) == n_argv,
              f"state={mt_state_pid()} pid3={pid3}")

        # Close the last two tabs: the browser empties out.
        r = run_cli(binary, ["browser", "close", id1], mt_env)
        check("multi-tab: close the first tab",
              r.returncode == 0 and f"closed: {id1}" in r.stdout,
              r.stdout + r.stderr)
        check("multi-tab: first tab's instance is gone",
              pid1 is not None and _pid_gone(pid1), f"pid1={pid1}")
        tabs, _ = mt_tabs()
        check("multi-tab: blank tab is the only one left",
              len(tabs) == 1 and tabs[0][0] == id3, str(tabs))
        r = run_cli(binary, ["browser", "close", id3], mt_env)
        check("multi-tab: close the last tab",
              r.returncode == 0 and f"closed: {id3}" in r.stdout,
              r.stdout + r.stderr)
        check("multi-tab: last tab's instance is gone",
              pid3 is not None and _pid_gone(pid3), f"pid3={pid3}")
        r = run_cli(binary, ["browser", "tabs"], mt_env)
        check("multi-tab: tabs exits 1 when the browser is empty",
              r.returncode == 1, r.stdout + r.stderr)
        r = run_cli(binary, ["browser", "status"], mt_env)
        check("multi-tab: status reports running no when empty",
              r.returncode == 1 and "running: no" in r.stdout,
              r.stdout + r.stderr)

        # Quit stops everything (nothing left here — the state
        # file still names the dead last pid, so quit reports ok
        # and unlinks it; the verb must stay idempotent after a
        # multi-tab run).
        r = run_cli(binary, ["browser", "quit"], mt_env)
        check("multi-tab: quit after closing all tabs",
              r.returncode == 0 and "quit: ok" in r.stdout and
              not mt_state.exists(), r.stdout + r.stderr)
    finally:
        mt_runtime.close()
        for pid in mt_pids:
            if pid and not _pid_gone(pid):
                try:
                    os.kill(pid, 9)
                except OSError:
                    pass

    server.shutdown()
    server.server_close()

    if FAILURES:
        print(f"\n{len(FAILURES)} FAILURES: {FAILURES}")
        return 1
    print("\ntest-browser: all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
