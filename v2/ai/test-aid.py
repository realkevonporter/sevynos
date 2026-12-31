#!/usr/bin/env python3
"""Host-side tests for sevyn-aid (v2/ai/sevyn-aid.c).

Builds the AI daemon with the host gcc, then drives it against FAKE
appd + statusd socket servers (threads that record commands and
reply like the real daemons) and the test-only stub backends
(keyword-ai, planner-ai — fixtures under ai/test-backends/, never
shipped in the OS image) copied from the repo, plus a slow backend
(timeout) and a
chatty one (garbage lines, no END). No QEMU, no Hermes — the CI
harness (m4.5-check) covers the guest end to end.

§17 covers the relay 1a CLI (`sevyn tailscale status`, read-only)
against a fake `tailscale` binary on PATH, plus the first_up_iface
tailscale0 exclusion in a user namespace (no privilege needed).
§18 covers the relay 1b CLI (`tailscale up/down/revoke`, the /data
marker, and the pending auth-URL file) against the same fake
(extended with up/down/logout) and a fresh fake statusd. No
Headscale, no tailnet, no network anywhere in this file. Phase 2
moved ai.relay ownership: `tailscale up/down/revoke` NO LONGER
SET ai.relay (that key is the relay SESSION state, owned by the
daemon + `sevyn ai relay`); §18 asserts the absence.
§19 covers the relay Phase 2 CLI (`sevyn ai relay
on|off|status|revoke|pair`, two-step confirms, keypair + marker +
pidfile, pairing approve/malformed) and the daemon's via=relay
marking + ai.relay on/idle transitions + the grant boundary over
the relay, driven by a fake `sevyn-relay` binary against a second
daemon instance booted with the agent marker present.
§20 covers the lock gate (P5, lock-screen program): every daemon
verb refuses with "device locked" while the fake bridge reports
locked, an in-flight SESSION/ASK aborts on its next action, the
same verbs succeed after unlock, and `sevyn ai god on --confirm`
refuses while locked.

§21 covers A1 typed actions (catalog/floors/validation/consent/
grants/routing/receipts/memory) against fixture manifests and a
fake SDK result writer.

Run: python3 v2/ai/test-aid.py
Exit 0 = all checks pass.
"""
import json
import os
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
AID_C = HERE / "sevyn-aid.c"
JSON_C = HERE.parent / "loader" / "json.c"
JSON_H_DIR = HERE.parent / "loader"

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


def wait_for(name, pred, timeout=10.0, interval=0.1):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if pred():
            return True
        time.sleep(interval)
    print(f"FAIL: timeout waiting for {name}")
    FAILURES.append(name)
    return False


def wait_recorded(fake, line, timeout=5.0):
    """Poll a fake daemon's recorded commands: the fire-and-forget
    statusd has no reply, so its server thread may not have appended
    the line yet when the ASK reply lands. Returns True when seen."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if line in fake.recorded():
            return True
        time.sleep(0.05)
    return line in fake.recorded()


def wait_no_recorded(fake, prefix, grace=0.5):
    """Absence check: a statusd SET is fire-and-forget but sent
    before the CLI exits, so after a short grace the fake thread
    has recorded anything that was sent. Returns True when no
    recorded line starts with prefix."""
    time.sleep(grace)
    return not any(c.startswith(prefix) for c in fake.recorded())


class SockClient:
    """Line-based Unix socket client with a small receive buffer."""

    def __init__(self, path):
        self.s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.s.connect(path)
        self.s.settimeout(15)
        self.buf = b""

    def send(self, line):
        self.s.sendall((line + "\n").encode())

    def readline(self):
        while b"\n" not in self.buf:
            chunk = self.s.recv(4096)
            if not chunk:
                raise EOFError("socket closed")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return line.decode()

    def close(self):
        self.s.close()


class FakeDaemon(threading.Thread):
    """A fake appd/statusd: records one line per connection, replies
    per the handler, then closes. daemon=True so the process can exit
    even if a thread is stuck in accept()."""

    def __init__(self, sock_path, handler):
        super().__init__(daemon=True)
        self.sock_path = sock_path
        self.handler = handler
        self.commands = []
        self.lock = threading.Lock()
        self.stop = False
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        if os.path.exists(sock_path):
            os.unlink(sock_path)
        self.server.bind(sock_path)
        self.server.listen(8)
        self.server.settimeout(0.5)

    def run(self):
        while not self.stop:
            try:
                conn, _ = self.server.accept()
            except socket.timeout:
                continue
            except OSError:
                return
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
                    with self.lock:
                        self.commands.append(line)
                    reply = self.handler(line)
                    if reply:
                        conn.sendall(reply.encode())
            except OSError:
                pass
            finally:
                conn.close()

    def recorded(self):
        with self.lock:
            return list(self.commands)

    def close(self):
        self.stop = True
        self.server.close()
        if os.path.exists(self.sock_path):
            os.unlink(self.sock_path)


class FakeBridge(threading.Thread):
    """A fake compositor bridge socket: answers the `lock-status`
    op with the test's current locked flag (P5 §20). Modes:
    "locked" / "unlocked" (sticky), or "flip-after-N" — the next
    N queries answer unlocked, then locked — arming an in-flight
    test where the device locks under a running SESSION/ASK.
    daemon=True so the process can exit even if the thread is
    stuck in accept()."""

    def __init__(self, sock_path):
        super().__init__(daemon=True)
        self.sock_path = sock_path
        self.lock = threading.Lock()
        self.mode = "unlocked"
        self.flip_n = 0
        self.queries = 0
        self.requests = []
        self.stop = False
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        if os.path.exists(sock_path):
            os.unlink(sock_path)
        self.server.bind(sock_path)
        self.server.listen(8)
        self.server.settimeout(0.5)

    def set_locked(self, locked):
        with self.lock:
            self.mode = "locked" if locked else "unlocked"

    def arm_flip_after(self, n):
        """The next n queries answer unlocked, then locked."""
        with self.lock:
            self.mode = "flip"
            self.flip_n = n
            self.queries = 0

    def query_count(self):
        with self.lock:
            return self.queries

    def run(self):
        while not self.stop:
            try:
                conn, _ = self.server.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            conn.settimeout(5)
            try:
                data = b""
                while b"\n" not in data:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                line = data.decode(errors="replace").strip()
                with self.lock:
                    self.queries += 1
                    if line:
                        self.requests.append(line)
                    if self.mode == "locked":
                        locked = True
                    elif self.mode == "flip":
                        locked = self.queries > self.flip_n
                    else:
                        locked = False
                reply = ('{"v":1,"ok":true,"op":"lock-status",'
                         '"locked":%s}\n' % ("true" if locked else "false"))
                conn.sendall(reply.encode())
            except OSError:
                pass
            finally:
                conn.close()

    def close(self):
        self.stop = True
        self.server.close()
        if os.path.exists(self.sock_path):
            os.unlink(self.sock_path)


def appd_handler(line):
    if line.startswith("LAUNCH "):
        return f"OK launched {line[7:]}\n"
    if line.startswith("FOCUS "):
        return f"OK focused {line[6:]}\n"
    if line.startswith("CLOSE "):
        return f"OK closed {line[6:]}\n"
    if line.startswith("INSTALL "):
        return f"OK installed {line[8:]}\n"
    if line.startswith("UNINSTALL "):
        return f"OK uninstalled {line[10:]}\n"
    if line == "LIST":
        return ("APP files|Files|1.0.0|#3b82f6|F\n"
                "APP terminal|Terminal|1.0.0|#111827|>\n"
                "OK list\n")
    return "ERR not-installed\n"


# ----------------------------------------------------------------------
# Fake Muse API (P0 §14): a Chat Completions server on loopback.
# The test sets a scenario (a queue of responses, one per request);
# each request body is recorded so the test can assert what the
# backend sent (model, tools, the read result fed back in round 2).
# A response is {"status": int, "body": dict|str} or {"sleep": secs}
# (never answers — the timeout test). An empty queue answers "no
# tool calls", so the agent loop ends.
# ----------------------------------------------------------------------
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def resp_no_tools():
    return {"status": 200, "body": {
        "choices": [{"message": {"role": "assistant", "content": "done"},
                     "finish_reason": "stop"}]}}


def resp_text(content):
    """A prose-only reply: the model answers in text and calls no
    tools (phase 3, B1 — this is the turn's TEXT)."""
    return {"status": 200, "body": {
        "choices": [{"message": {"role": "assistant", "content": content},
                     "finish_reason": "stop"}]}}


def resp_sse(chunks, delay=0.05):
    """A streamed reply (P9b): chunks is a list of delta dicts, e.g.
    [{"content": "Hello "}, ...] — one SSE data: event per chunk,
    then data: [DONE]. The fake API answers with
    text/event-stream and no Content-Length, so the backend reads
    until the connection closes, like a real SSE stream."""
    return {"sse": chunks, "delay": delay}


def resp_tool_calls(calls):
    """calls: [(id, name, args_dict)] -> one Chat Completions reply."""
    return {"status": 200, "body": {
        "choices": [{"message": {
            "role": "assistant", "content": None,
            "tool_calls": [
                {"id": cid, "type": "function",
                 "function": {"name": name,
                              "arguments": json.dumps(args)}}
                for cid, name, args in calls]},
            "finish_reason": "tool_calls"}]}}


class FakeMuseAPI:
    def __init__(self):
        self.responses = []
        self.requests = []
        self.lock = threading.Lock()
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n)
                try:
                    body = json.loads(raw.decode())
                except Exception:
                    body = {"_raw": raw.decode(errors="replace")}
                with api.lock:
                    api.requests.append(body)
                    resp = (api.responses.pop(0) if api.responses
                            else resp_no_tools())
                if "sleep" in resp:
                    time.sleep(resp["sleep"])
                status = resp.get("status", 200)
                if "sse" in resp:
                    # P9b: a streamed reply — one data: event per
                    # chunk, dribbled out so the backend must read
                    # incrementally, then [DONE]. No Content-Length:
                    # the connection close ends the stream.
                    self.send_response(status)
                    self.send_header("Content-Type",
                                     "text/event-stream")
                    self.send_header("Cache-Control", "no-cache")
                    self.end_headers()
                    for chunk in resp["sse"]:
                        ev = {"choices": [{"delta": chunk,
                                           "finish_reason": None}]}
                        self.wfile.write(
                            ("data: " + json.dumps(ev) + "\n\n").encode())
                        self.wfile.flush()
                        time.sleep(resp.get("delay", 0.05))
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                    return
                payload = resp.get("body", {})
                data = (payload if isinstance(payload, str)
                        else json.dumps(payload)).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}/v1"

    def start(self):
        self.thread.start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()

    def set_scenario(self, responses):
        with self.lock:
            self.responses = list(responses)
            self.requests = []


def resp_gemini_text(content):
    """A prose-only generateContent reply: the model answers in
    text and calls no tools (phase 3, B1 — this is the turn's
    TEXT)."""
    return {"status": 200, "body": {
        "candidates": [{"content": {"parts": [{"text": content}]},
                        "finishReason": "STOP"}]}}


def resp_gemini_tool_calls(calls, sigs=None):
    """calls: [(name, args_dict)] -> one generateContent reply.
    Gemini returns no call ids, so there are none here — the
    backend synthesises call_0, call_1, ... per round. sigs, when
    given, aligns with calls: a non-None entry rides part-level as
    thoughtSignature, the way Gemini 3 returns it (parallel calls:
    only the first part carries one)."""
    parts = []
    for i, (name, args) in enumerate(calls):
        part = {"functionCall": {"name": name, "args": args}}
        if sigs and i < len(sigs) and sigs[i]:
            part["thoughtSignature"] = sigs[i]
        parts.append(part)
    return {"status": 200, "body": {
        "candidates": [{"content": {"parts": parts},
                        "finishReason": "STOP"}]}}


def resp_gemini_sse(parts, delay=0.05):
    """A streamed :streamGenerateContent reply (P9b): parts is a
    list of part dicts, e.g. [{"text": "Hello "}] — one SSE data:
    event per part, then the connection closes (Gemini sends no
    [DONE])."""
    return {"gemini_sse": parts, "delay": delay}


class FakeGeminiAPI:
    """The Gemini API on loopback (P9f): generateContent-shaped
    bodies + :streamGenerateContent SSE. Records the request path
    (the model is in it) and the x-goog-api-key header, so the test
    can prove the key never travels in the URL."""

    def __init__(self):
        self.responses = []
        self.requests = []
        self.lock = threading.Lock()
        self.key_header = None
        self.last_path = None
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n)
                try:
                    body = json.loads(raw.decode())
                except Exception:
                    body = {"_raw": raw.decode(errors="replace")}
                with api.lock:
                    api.requests.append(body)
                    resp = (api.responses.pop(0) if api.responses
                            else resp_gemini_text("done"))
                    api.key_header = self.headers.get("x-goog-api-key")
                    api.last_path = self.path
                if "sleep" in resp:
                    time.sleep(resp["sleep"])
                status = resp.get("status", 200)
                if "gemini_sse" in resp:
                    # A streamed reply — one data: event per part,
                    # dribbled out so the backend must read
                    # incrementally. No Content-Length: the
                    # connection close ends the stream.
                    self.send_response(status)
                    self.send_header("Content-Type",
                                     "text/event-stream")
                    self.send_header("Cache-Control", "no-cache")
                    self.end_headers()
                    for part in resp["gemini_sse"]:
                        ev = {"candidates": [
                            {"content": {"parts": [part]},
                             "index": 0}]}
                        self.wfile.write(
                            ("data: " + json.dumps(ev) + "\n\n").encode())
                        self.wfile.flush()
                        time.sleep(resp.get("delay", 0.05))
                    return
                payload = resp.get("body", {})
                data = (payload if isinstance(payload, str)
                        else json.dumps(payload)).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}/v1beta"

    def start(self):
        self.thread.start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()

    def set_scenario(self, responses):
        with self.lock:
            self.responses = list(responses)
            self.requests = []
            self.key_header = None
            self.last_path = None


def statusd_handler(line):
    # statusd sends no reply — fire and forget.
    return None


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-aid-test-"))
    print(f"work dir: {tmp}")
    aid_bin = tmp / "sevyn-aid"
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-I", str(JSON_H_DIR),
         "-o", str(aid_bin), str(AID_C), str(JSON_C)],
        capture_output=True, text=True)
    if build.returncode != 0:
        print("FAIL: build of sevyn-aid failed")
        print(build.stdout)
        print(build.stderr)
        return 1
    print("  ok: sevyn-aid builds clean (-Wall -Wextra)")

    backends = tmp / "backends"
    backends.mkdir()
    for name in ("keyword-ai", "planner-ai"):
        src = HERE / "test-backends" / name
        dst = backends / name
        shutil.copy(src, dst)
        dst.chmod(0o755)
    # slow-ai: sleeps past the 5 s backend timeout, prints nothing.
    slow = backends / "slow-ai"
    slow.write_text("#!/bin/sh\nsleep 10\n")
    slow.chmod(0o755)
    # chatty-ai: garbage lines, one real action, exits without END.
    chatty = backends / "chatty-ai"
    chatty.write_text("#!/bin/sh\n"
                      "echo \"thinking...\"\n"
                      "echo \"not an action\"\n"
                      "echo \"LAUNCH files\"\n")
    chatty.chmod(0o755)

    # muse-ai (P0 §14): build the real backend, ship its limits file.
    muse_bin = tmp / "muse-ai"
    muse_build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-I", str(JSON_H_DIR),
         "-o", str(muse_bin), str(HERE / "muse-ai.c"), str(JSON_C),
         "-lssl", "-lcrypto"],
        capture_output=True, text=True)
    if muse_build.returncode != 0:
        print("FAIL: build of muse-ai failed")
        print(muse_build.stdout)
        print(muse_build.stderr)
        return 1
    print("  ok: muse-ai builds clean (-Wall -Wextra)")
    muse_dst = backends / "muse-ai"
    shutil.copy(muse_bin, muse_dst)
    muse_dst.chmod(0o755)
    shutil.copy(HERE / "backends" / "muse-ai.limits",
                backends / "muse-ai.limits")

    # openai-ai + gemini-ai (P9f): the same build as muse-ai, their
    # own .limits files (300 s / 64, like muse-ai).
    openai_bin = tmp / "openai-ai"
    gemini_bin = tmp / "gemini-ai"
    for name, bin_path in (("openai-ai", openai_bin),
                           ("gemini-ai", gemini_bin)):
        b = subprocess.run(
            ["gcc", "-O2", "-Wall", "-Wextra", "-I", str(JSON_H_DIR),
             "-o", str(bin_path), str(HERE / f"{name}.c"), str(JSON_C),
             "-lssl", "-lcrypto"],
            capture_output=True, text=True)
        if b.returncode != 0:
            print(f"FAIL: build of {name} failed")
            print(b.stdout)
            print(b.stderr)
            return 1
        print(f"  ok: {name} builds clean (-Wall -Wextra)")
        dst = backends / name
        shutil.copy(bin_path, dst)
        dst.chmod(0o755)
        shutil.copy(HERE / "backends" / f"{name}.limits",
                    backends / f"{name}.limits")

    # sevyn CLI (P1 §15): build the real CLI so the test can drive
    # `ai session` / `ai status` against the test daemon.
    sevyn_bin = tmp / "sevyn"
    sevyn_build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra",
         "-o", str(sevyn_bin), str(HERE.parent / "update" / "sevyn.c"),
         "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True)
    if sevyn_build.returncode != 0:
        print("FAIL: build of sevyn failed")
        print(sevyn_build.stdout)
        print(sevyn_build.stderr)
        return 1
    print("  ok: sevyn builds clean (-Wall -Wextra)")

    # §14 fixtures: a read root (the backend + daemon only read under
    # SEVYN_AI_READ_ROOT in the host test), a small file + an over-cap
    # file, a fake `sevyn` CLI (the EXEC target), a god-mode grant
    # file (present but ignored while god mode is off), a key file,
    # and the fake Muse API on loopback.
    read_root = tmp / "readdata"
    read_root.mkdir()
    (read_root / "settings.json").write_text('{"volume": 42}')
    (read_root / "registry.json").write_text(
        '{"apps": [{"id": "files"}, {"id": "terminal"}]}')
    (read_root / "big.bin").write_bytes(b"x" * (100 * 1024))
    fake_cli = tmp / "sevyn-fake"
    cli_calls = tmp / "cli-calls.log"
    fake_cli.write_text(
        f"#!/bin/sh\necho \"$@\" >> {cli_calls}\n"
        "if [ \"$1\" = \"update\" ] && [ \"$2\" = \"check\" ]; then "
        "echo \"update available: 1.2.3\"; fi\n"
        # Shell-component apply: the proof lines the real verb prints.
        "if [ \"$1\" = \"shell\" ] && [ \"$3\" = \"apply\" ]; then "
        "echo \"slot=dock id=my-dock installed=1 enabled=1\"; fi\n"
        # App apply: the proof line the real verb prints. It
        # sleeps 4 s first — longer than the scaled-down normal
        # EXEC bound (2 s, see the daemon env below) — so this
        # only succeeds while `app apply` is classified as a
        # build verb with the long bound. Regression 2026-12-30:
        # it was not, the daemon killed the CLI mid-build, and
        # the AI's app was built but never installed/opened.
        "if [ \"$1\" = \"app\" ] && [ \"$2\" = \"apply\" ]; then "
        "sleep 4; echo \"id=tictactoe installed=1 launched=1\"; fi\n"
        # A build that fails with a real reason on stderr.
        "case \"$*\" in *broken*) "
        "echo \"error: manifest.json: kind must be app\" >&2; exit 1;; "
        "esac\n"
        "exit 0\n")
    fake_cli.chmod(0o755)
    # P2: the god-mode grant (the full 11-permission list, a copy of
    # the repo's grant-god.json) sits next to the standard grant but
    # is ignored while god mode is off (§14g proves that). The
    # template is the file `sevyn ai god on --confirm` copies the
    # runtime god grant from; the runtime god grant is the file the
    # daemon reads when the marker is present.
    god_grant = tmp / "grant-god.json"
    shutil.copy(HERE / "grant-god.json", god_grant)
    god_template = tmp / "grant-god-template.json"
    shutil.copy(HERE / "grant-god.json", god_template)
    god_marker = tmp / "god-mode.json"
    audit_log = tmp / "ai-audit.log"
    # P9c: the persisted-conversation directory (one file per
    # conversation); the daemon creates it on first save.
    chats_dir = tmp / "ai-chats"
    key_file = tmp / "muse-key"
    key_file.write_text("test-key-abc123\n")
    key_file.chmod(0o600)
    # P9f: one key file per provider backend, same 0600 shape.
    openai_key_file = tmp / "openai-key"
    openai_key_file.write_text("test-key-openai\n")
    openai_key_file.chmod(0o600)
    gemini_key_file = tmp / "gemini-key"
    gemini_key_file.write_text("test-key-gemini\n")
    gemini_key_file.chmod(0o600)
    fake_api = FakeMuseAPI()
    fake_api.start()
    fake_gemini = FakeGeminiAPI()
    fake_gemini.start()

    # §15 fixtures (P1): the write root is the same directory as
    # the read root, so a file the backend reads it may also fix.
    # target.txt (ASK WRITE), mode.txt (mode preservation, 0600),
    # session-target.txt (session WRITE), muse-target.txt (muse-ai
    # session read -> fix -> re-check). one-action.txt holds the
    # single action line one-action-ai emits (the test rewrites it
    # per check).
    (read_root / "target.txt").write_text("broken=false\n")
    mode_file = read_root / "mode.txt"
    mode_file.write_text("secret\n")
    mode_file.chmod(0o600)
    (read_root / "session-target.txt").write_text("old\n")
    (read_root / "muse-target.txt").write_text("broken=false\n")
    one_action_file = tmp / "one-action.txt"
    one_action_file.write_text("LIST\n")
    session_results = tmp / "session-results.log"

    def write_backend(name, code):
        p = backends / name
        p.write_text(code)
        p.chmod(0o755)
        return p

    # one-action-ai: emits the single action line stored in
    # one-action.txt, then END (ASK mode). The test rewrites the
    # file per check, so one backend covers every single-action
    # WRITE / UPDATE case.
    write_backend("one-action-ai",
                  "#!/usr/bin/env python3\n"
                  "import sys\n"
                  "sys.stdin.readline()\n"
                  f"print(open({str(one_action_file)!r}).read().strip())\n"
                  "print('END')\n")
    # session-ai: reads SESSION + task, then READ, WRITE, LIST —
    # one per round, reading the RESULT after each — and records
    # the RESULTs. The WRITE content carries a \\n escape, so the
    # file must gain a real newline.
    write_backend("session-ai",
                  "#!/usr/bin/env python3\n"
                  "import sys\n"
                  f"RESULTS = {str(session_results)!r}\n"
                  f"READ_PATH = {str(read_root / 'settings.json')!r}\n"
                  f"WRITE_PATH = {str(read_root / 'session-target.txt')!r}\n"
                  "first = sys.stdin.readline().strip()\n"
                  "task = sys.stdin.readline().strip()\n"
                  "if first != 'SESSION':\n"
                  "    print('END')\n"
                  "    sys.exit(0)\n"
                  "results = []\n"
                  "print(f'READ {READ_PATH}', flush=True)\n"
                  "results.append(sys.stdin.readline().strip())\n"
                  "print(f'WRITE {WRITE_PATH} fixed=true\\\\nmode=on',\n"
                  "      flush=True)\n"
                  "results.append(sys.stdin.readline().strip())\n"
                  "print('LIST', flush=True)\n"
                  "results.append(sys.stdin.readline().strip())\n"
                  "print('END', flush=True)\n"
                  "open(RESULTS, 'w').write('\\n'.join(results) + '\\n')\n")
    # slow-session-ai: emits one action, reads the RESULT, then
    # sleeps far past its 2 s per-action budget. The daemon must
    # reply OK with the partial progress, not hang.
    write_backend("slow-session-ai",
                  "#!/usr/bin/env python3\n"
                  "import sys, time\n"
                  "sys.stdin.readline()\n"
                  "sys.stdin.readline()\n"
                  "print('LIST', flush=True)\n"
                  "sys.stdin.readline()\n"
                  "time.sleep(30)\n"
                  "print('END', flush=True)\n")
    (backends / "slow-session-ai.limits").write_text(
        "timeout=2\nmax_actions=32\n")
    # greedy-session-ai: emits LIST forever. Its 3-action cap must
    # end the session normally (OK, allowed=3).
    write_backend("greedy-session-ai",
                  "#!/usr/bin/env python3\n"
                  "import sys\n"
                  "sys.stdin.readline()\n"
                  "sys.stdin.readline()\n"
                  "for _ in range(20):\n"
                  "    print('LIST', flush=True)\n"
                  "    if not sys.stdin.readline():\n"
                  "        break\n"
                  "print('END', flush=True)\n")
    (backends / "greedy-session-ai.limits").write_text(
        "timeout=5\nmax_actions=3\n")
    # Chat: the CHAT backend for §15r–§15v. It reads the SESSION
    # marker, the HISTORY lines, and the task, records the whole
    # payload it was handed, runs one LIST, then answers in prose
    # (a TEXT line, not a tool call).
    chat_payload = tmp / "chat-payload.log"
    write_backend("chat-ai",
                  "#!/usr/bin/env python3\n"
                  "import sys\n"
                  f"PAYLOAD = {str(chat_payload)!r}\n"
                  "lines = []\n"
                  "lines.append(sys.stdin.readline().strip())\n"
                  "while True:\n"
                  "    line = sys.stdin.readline().rstrip('\\n')\n"
                  "    lines.append(line)\n"
                  "    if not line.startswith('HISTORY '):\n"
                  "        break\n"
                  "open(PAYLOAD, 'w').write('\\n'.join(lines) + '\\n')\n"
                  "print('LIST', flush=True)\n"
                  "sys.stdin.readline()\n"
                  "print('TEXT got it - 15 apps listed.', flush=True)\n"
                  "print('END', flush=True)\n")

    grant = tmp / "grant.json"
    shutil.copy(HERE / "grant.json", grant)
    sock_path = tmp / "aid.sock"
    ctl_path = tmp / "ctl"
    os.mkfifo(ctl_path)
    selected_path = tmp / "ai-selected.json"
    appd_sock = tmp / "appd.sock"
    status_sock = tmp / "status.sock"

    fake_appd = FakeDaemon(str(appd_sock), appd_handler)
    fake_statusd = FakeDaemon(str(status_sock), statusd_handler)
    fake_appd.start()
    fake_statusd.start()

    # P5 §20 fixtures: a fake compositor bridge socket answering
    # `lock-status` (unlocked by default — every earlier section
    # runs against it, proving the gate stays out of the way when
    # the device is unlocked; §20 flips it to locked). The daemon
    # queries it on every verb through SEVYN_COMPOSITOR_SOCK.
    bridge_sock = tmp / "compositor.sock"
    fake_bridge = FakeBridge(str(bridge_sock))
    fake_bridge.start()

    env = {
        **os.environ,
        "SEVYN_AI_SOCK": str(sock_path),
        "SEVYN_AI_CTL": str(ctl_path),
        "SEVYN_AI_BACKENDS_DIR": str(backends),
        "SEVYN_AI_GRANT": str(grant),
        "SEVYN_AI_SELECTED": str(selected_path),
        "SEVYN_AI_APPD_SOCK": str(appd_sock),
        "SEVYN_AI_STATUS_SOCK": str(status_sock),
        "SEVYN_COMPOSITOR_SOCK": str(bridge_sock),
        # muse-ai (P0 §14): the backend inherits the daemon's env.
        # The fake API is on loopback; no real key or network is used.
        "SEVYN_AI_KEY_FILE": str(key_file),
        "MUSE_API_BASE": fake_api.url,
        # openai-ai + gemini-ai (P9f §14n): their own key files +
        # fake APIs, same inheritance.
        "SEVYN_OPENAI_KEY_FILE": str(openai_key_file),
        "OPENAI_API_BASE": fake_api.url,
        "SEVYN_GEMINI_KEY_FILE": str(gemini_key_file),
        "GEMINI_API_BASE": fake_gemini.url,
        "SEVYN_AI_READ_ROOT": str(read_root),
        "SEVYN_AI_WRITE_ROOT": str(read_root),
        "SEVYN_AI_CLI": str(fake_cli),
        # Scaled EXEC bounds: normal 2 s, build 20 s. The fake
        # `app apply` sleeps 4 s, proving it gets the build bound.
        "SEVYN_AID_EXEC_TIMEOUT_S": "2",
        "SEVYN_AID_EXEC_BUILD_TIMEOUT_S": "20",
        "SEVYN_AI_SETTINGS": str(read_root / "settings.json"),
        "SEVYN_AI_REGISTRY": str(read_root / "registry.json"),
        "SEVYN_AI_LOG": str(tmp / "aid.log"),
        # P2 (god mode): the runtime god grant + marker + audit log.
        "SEVYN_AI_GOD_GRANT": str(god_grant),
        "SEVYN_AI_GOD_MARKER": str(god_marker),
        "SEVYN_AI_AUDIT_LOG": str(audit_log),
        # P9c: the persisted-conversation directory.
        "SEVYN_AI_CHATS_DIR": str(chats_dir),
        # A1: isolate typed-action paths from the host (an empty
        # apps dir = empty catalog = pre-A1 session payload).
        "SEVYN_AI_APPS_DIR": str(tmp / "no-apps"),
        "SEVYN_AI_ACTION_DIR": str(tmp / "ai-actions"),
        "SEVYN_AI_ACTION_GRANTS": str(tmp / "action-grants.json"),
        "SEVYN_AI_RECEIPTS": str(tmp / "receipts.jsonl"),
        "SEVYN_AI_MEMORY": str(tmp / "memory.json"),
    }
    aid_log = open(tmp / "aid.log", "w")
    aid = subprocess.Popen([str(aid_bin)], env=env, stdout=aid_log,
                           stderr=subprocess.STDOUT)

    def log_text():
        aid_log.flush()
        return (tmp / "aid.log").read_text(errors="replace")

    try:
        # 1. aid starts: grant loaded, backends found, default
        #    gemini-ai (the compiled default provider).
        check("aid starts", wait_for(
            "AID ready", lambda: "AID ready" in log_text()))
        check("grant loaded (7 permissions)",
              "AID grant loaded (7 permissions)" in log_text())
        check("ready line names backends + selected",
              wait_for("ready line",
                       lambda: "backends=chat-ai,chatty-ai,gemini-ai,greedy-session-ai,keyword-ai,muse-ai,one-action-ai,openai-ai,planner-ai,session-ai,slow-ai,slow-session-ai "
                       "selected=gemini-ai" in log_text()))

        c = SockClient(str(sock_path))

        # 2. socket: PING / LIST / STATUS.
        c.send("PING")
        check("PING -> OK pong", c.readline() == "OK pong")
        c.send("LIST")
        check("LIST -> selected + backends",
              c.readline() ==
              "OK selected=gemini-ai backends=chat-ai,chatty-ai,gemini-ai,greedy-session-ai,keyword-ai,muse-ai,one-action-ai,openai-ai,planner-ai,session-ai,slow-ai,slow-session-ai")
        c.send("STATUS")
        check("STATUS -> grant csv",
              c.readline() ==
              "OK selected=gemini-ai backends=chat-ai,chatty-ai,gemini-ai,greedy-session-ai,keyword-ai,muse-ai,one-action-ai,openai-ai,planner-ai,session-ai,slow-ai,slow-session-ai "
              "grant=app.launch,app.close,app.list,status.set,action.invoke.routine,action.invoke.sensitive,action.invoke.destructive god_mode=off relay=off chats=0")

        # 3. SELECT: valid, unknown, usage.
        c.send("SELECT planner-ai")
        check("SELECT planner-ai ok",
              c.readline() == "OK selected planner-ai")
        c.send("SELECT bogus-ai")
        check("SELECT unknown refused",
              c.readline() == "ERR unknown backend bogus-ai")
        c.send("SELECT keyword-ai")
        check("SELECT keyword-ai back",
              c.readline() == "OK selected keyword-ai")
        check("selection persisted to file",
              selected_path.read_text().strip() == "keyword-ai")

        # 4. ASK via keyword-ai: LAUNCH (allowed, runs against fake appd).
        c.send("ASK launch files")
        check("ASK launch files -> allowed=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=1 denied=0 failed=0")
        check("fake appd saw LAUNCH files",
              "LAUNCH files" in fake_appd.recorded())
        check("ALLOW logged",
              "AID ALLOW keyword-ai LAUNCH files" in log_text())

        # 4b. ASK via keyword-ai: FOCUS (allowed under app.launch,
        # forwards appd FOCUS — the relay bring-on-screen path).
        c.send("ASK focus files")
        check("ASK focus files -> allowed=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=1 denied=0 failed=0")
        check("fake appd saw FOCUS files",
              "FOCUS files" in fake_appd.recorded())
        check("FOCUS ALLOW logged",
              "AID ALLOW keyword-ai FOCUS files" in log_text())

        # 5. ASK via keyword-ai: SET (allowed, runs against fake statusd).
        c.send("ASK set volume 42")
        check("ASK set volume 42 -> allowed=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=1 denied=0 failed=0")
        check("fake statusd saw SET volume 42",
              wait_recorded(fake_statusd, "SET volume 42"))

        # 6. ASK via keyword-ai: LIST (allowed, counts fake appd's apps).
        c.send("ASK list")
        check("ASK list -> allowed=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=1 denied=0 failed=0")
        check("fake appd saw LIST",
              "LIST" in fake_appd.recorded())

        # 7. The permission boundary: UNINSTALL + REBOOT are refused
        #    and never reach appd.
        before = fake_appd.recorded()
        c.send("ASK uninstall files and reboot")
        check("ASK uninstall+reboot -> denied=2",
              c.readline() ==
              "OK backend=keyword-ai allowed=0 denied=2 failed=0")
        check("DENIED UNINSTALL logged",
              "AID DENIED keyword-ai UNINSTALL files (app.uninstall)"
              in log_text())
        check("DENIED REBOOT logged",
              "AID DENIED keyword-ai REBOOT (system.reboot)" in log_text())
        check("UNINSTALL never reached appd",
              fake_appd.recorded() == before)

        # 8. Swap backends, no code change: planner-ai plans the same
        #    goal differently through the same connector.
        c.send("SELECT planner-ai")
        check("SELECT planner-ai ok (swap)",
              c.readline() == "OK selected planner-ai")
        c.send("ASK list apps, open files and set the volume to 55")
        check("ASK planner-ai -> allowed=3",
              c.readline() ==
              "OK backend=planner-ai allowed=3 denied=0 failed=0")
        check("planner-ai ran LIST + LAUNCH + SET",
              "LIST" in fake_appd.recorded() and
              "LAUNCH files" in fake_appd.recorded() and
              wait_recorded(fake_statusd, "SET volume 55"))

        # 9. chatty-ai: garbage ignored, real action runs, missing
        #    END is tolerated.
        c.send("SELECT chatty-ai")
        check("SELECT chatty-ai ok",
              c.readline() == "OK selected chatty-ai")
        c.send("ASK anything")
        check("ASK chatty-ai -> allowed=1 (garbage ignored)",
              c.readline() ==
              "OK backend=chatty-ai allowed=1 denied=0 failed=0")
        check("chatty-ai missing END logged",
              "ended without END" in log_text())

        # 10. slow-ai: the backend timeout kills it, the daemon
        #     still answers PING afterwards.
        c.send("SELECT slow-ai")
        check("SELECT slow-ai ok",
              c.readline() == "OK selected slow-ai")
        t0 = time.time()
        c.send("ASK hello")
        reply = c.readline()
        elapsed = time.time() - t0
        check("ASK slow-ai -> backend timed out",
              reply == "ERR backend slow-ai failed: backend timed out",
              reply)
        check("timeout took ~5 s, not 10",
              4.0 <= elapsed < 9.0, f"elapsed={elapsed:.1f}s")
        c.send("PING")
        check("daemon still answers PING after timeout",
              c.readline() == "OK pong")

        # 11. Control serial: PING / STATUS / SELECT / ASK.
        ctl_w = open(ctl_path, "w")
        ctl_w.write("PING\n")
        ctl_w.flush()
        check("ctl PING -> AID PONG", wait_for(
            "PONG", lambda: "AID PONG" in log_text()))
        ctl_w.write("STATUS\n")
        ctl_w.flush()
        check("ctl STATUS logged", wait_for(
            "ctl STATUS",
            lambda: "AID STATUS selected=slow-ai" in log_text()))
        ctl_w.write("SELECT keyword-ai\n")
        ctl_w.flush()
        check("ctl SELECT ok", wait_for(
            "ctl SELECT",
            lambda: "AID SELECT OK keyword-ai" in log_text()))
        ctl_w.write("ASK launch files\n")
        ctl_w.flush()
        check("ctl ASK ok", wait_for(
            "ctl ASK",
            lambda: "AID ASK OK backend=keyword-ai allowed=1 denied=0 "
            "failed=0" in log_text()))
        ctl_w.write("BOGUS\n")
        ctl_w.flush()
        check("ctl unknown command logged", wait_for(
            "unknown cmd",
            lambda: "AID unknown command: BOGUS" in log_text()))

        # 14. muse-ai (P0): the real backend against the fake Muse
        #     API on loopback. No real key, no real network.
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok",
              c.readline() == "OK selected muse-ai")

        # 14a. Happy path: the model launches an app.
        fake_api.set_scenario([resp_tool_calls(
            [("call_1", "launch", {"id": "files"})])])
        c.send("ASK launch the files app")
        check("ASK muse-ai launch -> allowed=1",
              c.readline() ==
              "OK backend=muse-ai allowed=1 denied=0 failed=0")
        check("muse-ai launch reached appd",
              "LAUNCH files" in fake_appd.recorded())
        check("muse-ai sent model muse-spark-1.3 + tools",
              len(fake_api.requests) == 1 and
              fake_api.requests[0].get("model") == "muse-spark-1.3" and
              "tools" in fake_api.requests[0])

        # 14b. Two rounds: read state, then act on it. The backend
        #     feeds the read result back to the model (round 2) and
        #     emits a READ action line for the audit trail.
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "read",
                              {"path": str(read_root / "settings.json")})]),
            resp_tool_calls([("call_2", "launch", {"id": "files"})]),
        ])
        c.send("ASK read the settings then launch files")
        check("ASK muse-ai read+launch -> allowed=2",
              c.readline() ==
              "OK backend=muse-ai allowed=2 denied=0 failed=0")
        check("muse-ai made 2 API calls (read fed back)",
              len(fake_api.requests) == 2)
        check("round 2 carried the read result",
              len(fake_api.requests) == 2 and
              "volume" in json.dumps(fake_api.requests[1]))
        check("READ logged in the audit trail",
              "AID ALLOW muse-ai READ " in log_text())

        # 14c. No key: a clear failure, not a crash — no actions, no
        #     API call, and the daemon stays up.
        key_file.unlink()
        fake_api.set_scenario([resp_tool_calls(
            [("call_1", "launch", {"id": "files"})])])
        c.send("ASK launch files")
        check("ASK muse-ai no key -> allowed=0, error names the cause",
              c.readline() ==
              "OK backend=muse-ai allowed=0 denied=0 failed=0 "
              "error=no Muse API key configured")
        check("no key made no API call",
              len(fake_api.requests) == 0)
        key_file.write_text("test-key-abc123\n")
        key_file.chmod(0o600)
        direct = subprocess.run(
            [str(muse_bin)], input="hello\n", capture_output=True,
            text=True,
            env={**os.environ,
                 "SEVYN_AI_KEY_FILE": str(tmp / "no-such-key"),
                 "MUSE_API_BASE": fake_api.url},
            timeout=10)
        check("muse-ai direct, no key -> clear ERR + END",
              "ERR no Muse API key configured" in direct.stdout and
              direct.stdout.strip().endswith("END"))

        # 14d. Bad key: the API answers 401, the backend fails closed
        #     (no actions, END) — directly and through the daemon.
        fake_api.set_scenario([{"status": 401, "body": {
            "error": {"message": "invalid key"}}}])
        direct401 = subprocess.run(
            [str(muse_bin)], input="hello\n", capture_output=True,
            text=True,
            env={**os.environ, "SEVYN_AI_KEY_FILE": str(key_file),
                 "MUSE_API_BASE": fake_api.url},
            timeout=10)
        check("muse-ai direct, 401 -> ERR + END, no actions",
              "ERR Muse API returned HTTP 401" in direct401.stdout and
              direct401.stdout.strip().endswith("END") and
              "LAUNCH" not in direct401.stdout)
        fake_api.set_scenario([{"status": 401, "body": {
            "error": {"message": "invalid key"}}}])
        c.send("ASK launch files")
        check("ASK muse-ai bad key -> allowed=0, error names the cause",
              c.readline() ==
              "OK backend=muse-ai allowed=0 denied=0 failed=0 "
              "error=Muse API returned HTTP 401")

        # 14d2. The same failure in a session: the backend's ERR line
        #     rides the SESSION reply too, not just ASK.
        fake_api.set_scenario([{"status": 401, "body": {
            "error": {"message": "invalid key"}}}])
        c.send("SESSION launch files")
        check("SESSION muse-ai bad key -> allowed=0, error names cause",
              c.readline() ==
              "OK backend=muse-ai allowed=0 denied=0 failed=0 "
              "error=Muse API returned HTTP 401")

        # 14e. Context cap: a READ over 64 KiB is refused by the
        #     backend itself — the model is told the read failed, and
        #     no READ action reaches the daemon. No ERR line is
        #     printed, so the reply stays the bare 0/0/0: the error
        #     field appears only when the backend reports one.
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "read",
                              {"path": str(read_root / "big.bin")})]),
            resp_no_tools(),
        ])
        c.send("ASK read the big file")
        check("ASK muse-ai read over cap -> allowed=0",
              c.readline() ==
              "OK backend=muse-ai allowed=0 denied=0 failed=0")
        check("over-cap refusal told to the model",
              len(fake_api.requests) == 2 and
              "over the 64 KiB read cap" in json.dumps(fake_api.requests[1]))
        check("over-cap READ never reached the daemon",
              "big.bin" not in log_text())

        # 14f. Timeout kill: the mock never answers; the daemon's
        #     per-backend limit (shortened here to 5 s) kills the run.
        (backends / "muse-ai.limits").write_text(
            "timeout=5\nmax_actions=64\n")
        fake_api.set_scenario([{"sleep": 30, "status": 200,
                                "body": resp_no_tools()["body"]}])
        t0 = time.time()
        c.send("ASK hello")
        reply = c.readline()
        elapsed = time.time() - t0
        check("ASK muse-ai timeout -> backend timed out",
              reply == "ERR backend muse-ai failed: backend timed out",
              reply)
        check("muse-ai timeout took ~5 s",
              4.0 <= elapsed < 9.0, f"elapsed={elapsed:.1f}s")
        c.send("PING")
        check("daemon still answers PING after muse-ai timeout",
              c.readline() == "OK pong")
        shutil.copy(HERE / "backends" / "muse-ai.limits",
                    backends / "muse-ai.limits")

        # 14g. God-mode-off boundary: a grant-god.json (the full
        #     11-permission list) sits next to the grant (it would
        #     allow cli.exec), but god mode is off, so the standard
        #     grant still governs — EXEC denied.
        fake_api.set_scenario([resp_tool_calls(
            [("call_1", "exec", {"args": "update status"})])])
        c.send("ASK check for updates")
        check("ASK muse-ai EXEC, god mode off -> denied=1",
              c.readline() ==
              "OK backend=muse-ai allowed=0 denied=1 failed=0")
        check("EXEC never reached the fake sevyn CLI",
              not cli_calls.exists() or cli_calls.read_text() == "")
        check("god-mode grant did not widen the grant",
              "AID DENIED muse-ai EXEC update status (cli.exec)"
              in log_text())

        # 14h. EXEC runs when the grant names cli.exec, and RELOAD
        #     swaps the grant in without a restart.
        wide_grant = tmp / "grant-wide.json"
        wide_grant.write_text(json.dumps({"permissions": [
            "app.launch", "app.close", "app.list", "status.set",
            "cli.exec"]}))
        shutil.copy(wide_grant, grant)
        c.send("RELOAD")
        check("RELOAD -> OK grant reloaded",
              c.readline().startswith("OK grant reloaded"))
        c.send("STATUS")
        check("STATUS shows the widened grant",
              "cli.exec" in c.readline())
        fake_api.set_scenario([resp_tool_calls(
            [("call_1", "exec", {"args": "update status"})])])
        c.send("ASK check for updates")
        check("ASK muse-ai EXEC, grant allows -> allowed=1",
              c.readline() ==
              "OK backend=muse-ai allowed=1 denied=0 failed=0")
        check("EXEC reached the fake sevyn CLI",
              cli_calls.exists() and
              "update status" in cli_calls.read_text())

        # 14h2. EXEC agent actions must NOT fork the CLI: the child
        #     would connect back to this daemon and self-deadlock
        #     until the 30 s EXEC kill (GF65 2026-12-20). It runs
        #     in-process, fast, and never reaches the fake CLI.
        calls_before = cli_calls.read_text()
        fake_api.set_scenario([resp_tool_calls(
            [("call_1", "exec", {"args": "agent actions"})])])
        t0 = time.time()
        c.send("ASK list agent actions")
        reply = c.readline()
        elapsed = time.time() - t0
        check("EXEC agent actions in-process -> allowed=1",
              reply ==
              "OK backend=muse-ai allowed=1 denied=0 failed=0",
              reply)
        check("EXEC agent actions fast (no self-deadlock)",
              elapsed < 5.0, f"elapsed={elapsed:.1f}s")
        check("EXEC agent actions never forked the CLI",
              cli_calls.read_text() == calls_before)
        # Consent via EXEC is backend self-consent: refused fast.
        fake_api.set_scenario([resp_tool_calls(
            [("call_1", "exec",
              {"args": "agent consent abc123 allow"})])])
        t0 = time.time()
        c.send("ASK allow that consent")
        reply = c.readline()
        elapsed = time.time() - t0
        check("EXEC agent consent refused (shell-only)",
              reply ==
              "OK backend=muse-ai allowed=0 denied=0 failed=1",
              reply)
        check("EXEC agent consent fast refusal",
              elapsed < 5.0, f"elapsed={elapsed:.1f}s")

        # 14i. A bad reload keeps the old grant (never fails open).
        bad = tmp / "grant-bad.json"
        bad.write_text('{"permissions": "not-an-array"}')
        shutil.copy(bad, grant)
        c.send("RELOAD")
        check("RELOAD bad grant -> ERR, old grant kept",
              c.readline().startswith("ERR grant reload failed"))
        c.send("STATUS")
        check("STATUS still shows the widened grant",
              "cli.exec" in c.readline())
        shutil.copy(HERE / "grant.json", grant)
        c.send("RELOAD")
        check("RELOAD restores the standard grant",
              c.readline().startswith("OK grant reloaded"))

        # 14j. SIGHUP reloads the grant too (no restart, no RELOAD).
        # Count first: the log already has a "(5 permissions)" line
        # from §14h, so wait for a NEW one, not a stale match.
        def reloads(n):
            return log_text().count(
                f"AID grant reloaded ({n} permissions)")
        shutil.copy(wide_grant, grant)
        before = reloads(5)
        aid.send_signal(signal.SIGHUP)
        check("SIGHUP -> grant reloaded logged", wait_for(
            "sighup reload",
            lambda: reloads(5) > before))
        c.send("STATUS")
        check("STATUS after SIGHUP shows the widened grant",
              "cli.exec" in c.readline())
        shutil.copy(HERE / "grant.json", grant)
        before = reloads(7)
        aid.send_signal(signal.SIGHUP)
        check("SIGHUP restores the standard grant", wait_for(
            "sighup reload back",
            lambda: reloads(7) > before))

        # 14k. TLS CA bundle: the backend verifies the Model API
        #     against the CA bundle loaded EXPLICITLY (the updater's
        #     pattern). On-device 2026-11-27 the backend loaded the
        #     bundle from OpenSSL's default paths, which do not exist
        #     in the image, so every handshake failed. The fake API
        #     is served over TLS from a local server with a cert from
        #     a test CA; SEVYN_AI_CA_BUNDLE points at that CA.
        assert shutil.which("openssl"), "openssl missing (test needs it)"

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

        def tls_api(cert, key):
            """The fake Muse API served over TLS (same handler)."""
            api = FakeMuseAPI()
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(str(cert), str(key))
            api.server.socket = ctx.wrap_socket(api.server.socket,
                                                server_side=True)
            api.start()
            return api

        def muse_tls_direct(env_extra):
            return subprocess.run(
                [str(muse_bin)], input="hello\n", capture_output=True,
                text=True,
                env={**os.environ,
                     "SEVYN_AI_KEY_FILE": str(key_file),
                     **env_extra},
                timeout=15)

        good_ca, good_crt, good_key = make_tls_certs("good")
        tls_good = tls_api(good_crt, good_key)
        tls_url = f"https://127.0.0.1:{tls_good.port}/v1"
        # 14k-a. Good CA: the handshake verifies against the
        #     explicitly-loaded bundle and the model call succeeds.
        #     (With the old default-paths load this fails: the test
        #     CA is in no default location.)
        tls_good.set_scenario([resp_tool_calls(
            [("call_1", "launch", {"id": "files"})])])
        ok = muse_tls_direct({"MUSE_API_BASE": tls_url,
                              "SEVYN_AI_CA_BUNDLE": str(good_ca)})
        check("muse-ai TLS, good CA -> LAUNCH + END",
              "LAUNCH files" in ok.stdout and
              ok.stdout.strip().endswith("END"), ok.stdout)
        check("muse-ai TLS, good CA -> API saw the request",
              len(tls_good.requests) == 1)
        # 14k-b. Wrong CA: the server's cert is from another CA, so
        #     verification fails — fail-closed, no actions.
        bad_ca, bad_crt, bad_key = make_tls_certs("bad")
        tls_bad = tls_api(bad_crt, bad_key)
        bad_url = f"https://127.0.0.1:{tls_bad.port}/v1"
        tls_bad.set_scenario([resp_tool_calls(
            [("call_1", "launch", {"id": "files"})])])
        refused = muse_tls_direct({"MUSE_API_BASE": bad_url,
                                   "SEVYN_AI_CA_BUNDLE": str(good_ca)})
        check("muse-ai TLS, wrong CA -> handshake fails, no actions",
              "ERR Muse API unreachable: TLS handshake failed"
              in refused.stdout and
              refused.stdout.strip().endswith("END") and
              "LAUNCH" not in refused.stdout, refused.stdout)
        check("muse-ai TLS, wrong CA -> no API request seen",
              len(tls_bad.requests) == 0)
        tls_bad.stop()
        # 14k-c. Missing bundle: the explicit load fails closed.
        missing = muse_tls_direct(
            {"MUSE_API_BASE": tls_url,
             "SEVYN_AI_CA_BUNDLE": str(tmp / "no-such-ca.crt")})
        check("muse-ai TLS, missing CA bundle -> clear ERR + END",
              "ERR Muse API unreachable: cannot load CA bundle"
              in missing.stdout and
              missing.stdout.strip().endswith("END") and
              "LAUNCH" not in missing.stdout, missing.stdout)
        tls_good.stop()

        # 14l. God-mode model tools (P2 follow-up): muse-ai offers
        #      install / uninstall / reboot ONLY when god mode is on,
        #      and the system prompt reports the god grant then.
        #      The daemon-side executors are already proven in §16;
        #      these checks prove the MODEL layer. god mode flips by
        #      writing / removing the marker file + RELOAD (the same
        #      reload_grant -> eval_god_mode path the CLI uses).
        #      The section leaves god mode OFF (the marker removed):
        #      §15's RELOADs must see the standard grant, and §16
        #      starts from a fresh god-off state.
        def set_god(on):
            if on:
                god_marker.write_text(json.dumps({
                    "god_mode": True,
                    "enabled_at": "2026-11-28T00:00:00Z",
                    "enabled_by": "cli"}))
            else:
                god_marker.unlink(missing_ok=True)
            c.send("RELOAD")
            return c.readline().startswith("OK grant reloaded")

        def god_status():
            c.send("STATUS")
            return c.readline()

        def tool_names(request):
            return [t["function"]["name"]
                    for t in request.get("tools", [])]

        def muse_ask(task, scenario):
            """SELECT muse-ai, script the fake API, ASK, return the
            daemon's reply line."""
            c.send("SELECT muse-ai")
            check("SELECT muse-ai ok (§14l)",
                  c.readline() == "OK selected muse-ai")
            fake_api.set_scenario(scenario)
            fake_api.requests.clear()
            c.send("ASK " + task)
            return c.readline()

        # 14l-a. God OFF: a scripted uninstall call is refused at
        #      the MODEL layer — no action reaches the daemon, the
        #      model is told the tool needs god mode, and the
        #      offered tool list has no god tools.
        check("god off to start (§14l)", set_god(False))
        check("STATUS god_mode=off (§14l)",
              "god_mode=off" in god_status())
        reply = muse_ask("uninstall the notes app", [
            resp_tool_calls([("call_1", "uninstall",
                              {"id": "notes"})]),
            resp_no_tools()])
        check("ASK uninstall, god off -> 0/0/0 (model refuses)",
              reply == "OK backend=muse-ai allowed=0 denied=0 "
              "failed=0", reply)
        check("god-off ASK made 2 API calls (refusal fed back)",
              len(fake_api.requests) == 2,
              f"requests={len(fake_api.requests)}")
        check("god-off round 2 tells the model it needs god mode",
              len(fake_api.requests) == 2 and
              "needs god mode" in json.dumps(fake_api.requests[1]))
        check("god-off tool list has no install/uninstall/reboot",
              "install" not in tool_names(fake_api.requests[0]) and
              "uninstall" not in tool_names(fake_api.requests[0]) and
              "reboot" not in tool_names(fake_api.requests[0]),
              str(tool_names(fake_api.requests[0])))
        check("god-off prompt names the standard grant only",
              "app.uninstall" not in
              fake_api.requests[0]["messages"][0]["content"] and
              "God mode is ON" not in
              fake_api.requests[0]["messages"][0]["content"])
        check("god-off refusal never reached appd",
              "UNINSTALL notes" not in fake_appd.recorded())

        # 14l-b. God ON: the same call runs — the tool list gains
        #      the three god tools, the prompt names the god grant,
        #      and appd records the UNINSTALL.
        check("god on (§14l)", set_god(True))
        check("STATUS god_mode=on (§14l)",
              "god_mode=on" in god_status() and
              "app.uninstall" in god_status())
        reply = muse_ask("uninstall the notes app", [
            resp_tool_calls([("call_1", "uninstall",
                              {"id": "notes"})]),
            resp_no_tools()])
        check("ASK uninstall, god on -> allowed=1",
              reply == "OK backend=muse-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("god-on tool list has install/uninstall/reboot",
              "install" in tool_names(fake_api.requests[0]) and
              "uninstall" in tool_names(fake_api.requests[0]) and
              "reboot" in tool_names(fake_api.requests[0]),
              str(tool_names(fake_api.requests[0])))
        check("god-on prompt names the god grant",
              "God mode is ON" in
              fake_api.requests[0]["messages"][0]["content"] and
              "app.uninstall" in
              fake_api.requests[0]["messages"][0]["content"])
        check("god-on UNINSTALL reached appd",
              wait_recorded(fake_appd, "UNINSTALL notes"))

        # 14l-c. God ON install: the bundle path reaches appd.
        reply = muse_ask("install the missing bundle", [
            resp_tool_calls([("call_1", "install",
                              {"path": "/tmp/test.sevyn"})]),
            resp_no_tools()])
        check("ASK install, god on -> allowed=1",
              reply == "OK backend=muse-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("god-on INSTALL reached appd",
              wait_recorded(fake_appd, "INSTALL /tmp/test.sevyn"))

        # 14l-d. God ON reboot: the fake CLI records the reboot
        #      (no real reboot — the fake `sevyn` exits 0).
        if cli_calls.exists():
            cli_calls.unlink()
        reply = muse_ask("reboot the device", [
            resp_tool_calls([("call_1", "reboot", {})]),
            resp_no_tools()])
        check("ASK reboot, god on -> allowed=1",
              reply == "OK backend=muse-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("fake CLI saw reboot",
              cli_calls.exists() and
              "reboot" in cli_calls.read_text(),
              cli_calls.read_text() if cli_calls.exists()
              else "(none)")
        check("REBOOT logged",
              "AID REBOOT requested" in log_text())

        # 14l-e. God ON, protected app: UNINSTALL terminal is
        #      denied by the daemon and never reaches appd.
        reply = muse_ask("uninstall the terminal", [
            resp_tool_calls([("call_1", "uninstall",
                              {"id": "terminal"})]),
            resp_no_tools()])
        check("ASK uninstall terminal, god on -> denied=1",
              reply == "OK backend=muse-ai allowed=0 denied=1 "
              "failed=0", reply)
        check("appd never saw UNINSTALL terminal (§14l)",
              "UNINSTALL terminal" not in fake_appd.recorded())
        check("protected app denial logged (§14l)",
              "protected app" in log_text())

        # 14l-f. God OFF again: the gate is restored without a
        #      restart, and the model is no longer offered the tools.
        check("god off again (§14l)", set_god(False))
        check("STATUS god_mode=off again (§14l)",
              "god_mode=off" in god_status())
        reply = muse_ask("uninstall the notes app", [
            resp_tool_calls([("call_1", "uninstall",
                              {"id": "notes"})]),
            resp_no_tools()])
        check("ASK uninstall, god off again -> 0/0/0",
              reply == "OK backend=muse-ai allowed=0 denied=0 "
              "failed=0", reply)
        check("god-off again: tool list has no god tools",
              "install" not in tool_names(fake_api.requests[0]) and
              "uninstall" not in tool_names(fake_api.requests[0]) and
              "reboot" not in tool_names(fake_api.requests[0]))

        # 14l-g. God ON in a session: the install runs and the
        #      RESULT OK is fed back to the model (round 2).
        check("god on for the session (§14l)", set_god(True))
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok (§14l)",
              c.readline() == "OK selected muse-ai")
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "install",
                              {"path": "/tmp/test.sevyn"})]),
            resp_no_tools(),
        ])
        fake_api.requests.clear()
        c.send("SESSION install the test bundle")
        reply = c.readline()
        check("SESSION install, god on -> allowed=1",
              reply == "OK backend=muse-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("session install reached appd",
              wait_recorded(fake_appd, "INSTALL /tmp/test.sevyn"))
        check("session round 2 carried the RESULT OK",
              len(fake_api.requests) == 2 and
              "RESULT OK" in json.dumps(fake_api.requests[1]))
        check("god off at the end of §14l", set_god(False))
        check("STATUS god_mode=off at the end of §14l",
              "god_mode=off" in god_status())

        # 14m. God-mode app-build flow (bundle authoring): the
        #      model is told it may build a new app — the one
        #      exception to rule 1 — and the WRITE path creates the
        #      missing workspace parents. God off, the prompt never
        #      mentions the flow. The scripted model writes a
        #      manifest + index under <write-root>/ai/apps/
        #      tictactoe/ (no parent exists yet), runs exec "app
        #      build … --out …", then installs the bundle.
        #      The prompt also names the import contract
        #      (components from sevyn-host, render from
        #      sevyn-renderer, never react-native): the GF65 build
        #      failed on `import ... from 'react-native'` before
        #      this was taught.
        #      The section leaves god mode OFF, as §14l did.
        ws = read_root / "ai" / "apps" / "tictactoe"
        manifest_path = str(ws / "manifest.json")
        index_path = str(ws / "index.tsx")
        bundle_path = str(read_root / "ai" / "apps" / "tictactoe.sevyn")
        manifest = ('{"id":"tictactoe","name":"Tic Tac Toe",'
                    '"version":"1.0.0","color":"#5B5BD6","glyph":"X"}')
        index = ('import * as React from "react";\n'
                 'import { View, Text, AppRegistry } from '
                 '"react-native";\n'
                 'function App() { return (<View><Text>Tic Tac Toe'
                 '</Text></View>); }\n'
                 'AppRegistry.registerComponent("tictactoe", '
                 '() => App);\n'
                 'AppRegistry.runApplication("tictactoe", '
                 '{ initialProps: {} });')
        index_a, index_b = index[:80], index[80:]
        # 14m-a. God OFF: the prompt never mentions building an
        #      app — the flow is god-mode-only.
        check("god off to start (§14m)", set_god(False))
        reply = muse_ask("build me a tic tac toe app", [
            resp_no_tools()])
        check("ASK build app, god off -> 0/0/0",
              reply == "OK backend=muse-ai allowed=0 denied=0 "
              "failed=0", reply)
        check("god-off prompt never mentions the build flow",
              "Building an app" not in
              fake_api.requests[0]["messages"][0]["content"] and
              "/data/ai/apps/" not in
              fake_api.requests[0]["messages"][0]["content"] and
              "sevyn-host" not in
              fake_api.requests[0]["messages"][0]["content"])
        # 14m-b. God ON, in a SESSION (the sidebar's mode): the
        #      prompt authorizes the flow, the exec tool names the
        #      app build verb, and the scripted build runs end to
        #      end — one action per round, RESULT fed back each time.
        #      (ASK mode ends the loop after one action, so a
        #      multi-step build can only run as a session.)
        check("god on (§14m)", set_god(True))
        if cli_calls.exists():
            cli_calls.unlink()
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok (§14m)",
              c.readline() == "OK selected muse-ai")
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "exec",
                              {"args": "app create " + str(ws) +
                               ' --name "Tic Tac Toe"'})]),
            resp_tool_calls([("call_2", "write",
                              {"path": manifest_path,
                               "content": manifest})]),
            resp_tool_calls([("call_3", "write",
                              {"path": index_path,
                               "content": index_a})]),
            resp_tool_calls([("call_4", "write",
                              {"path": index_path,
                               "content": index_b,
                               "append": True})]),
            resp_tool_calls([("call_5", "exec",
                              {"args": "app apply " + str(ws)})]),
            resp_no_tools()])
        fake_api.requests.clear()
        c.send("SESSION build me a tic tac toe app")
        reply = c.readline()
        check("SESSION build app, god on -> allowed=5",
              reply == "OK backend=muse-ai allowed=5 denied=0 "
              "failed=0", reply)
        check("god-on prompt authorizes the build flow",
              "Building an app" in
              fake_api.requests[0]["messages"][0]["content"] and
              "/data/ai/apps/" in
              fake_api.requests[0]["messages"][0]["content"] and
              "app apply" in
              fake_api.requests[0]["messages"][0]["content"] and
              "append:true" in
              fake_api.requests[0]["messages"][0]["content"])
        check("god-on prompt names the RN import contract",
              "from 'react-native'" in
              fake_api.requests[0]["messages"][0]["content"] and
              "AppRegistry.runApplication" in
              fake_api.requests[0]["messages"][0]["content"] and
              "Never import from 'sevyn-host'" in
              fake_api.requests[0]["messages"][0]["content"])
        check("god-on prompt names the flash tool + consent rule",
              "flash auto-status" in
              fake_api.requests[0]["messages"][0]["content"] and
              "flash auto-flash" in
              fake_api.requests[0]["messages"][0]["content"] and
              "/usr/local/bin/sevyn-flash" in
              fake_api.requests[0]["messages"][0]["content"] and
              "Never flash or restore" in
              fake_api.requests[0]["messages"][0]["content"])
        check("exec tool description names flash auto-status",
              any("flash auto-status" in t["function"]["description"]
                  for t in fake_api.requests[0].get("tools", [])
                  if t["function"]["name"] == "exec"))
        check("exec tool description names app apply",
              any("app apply" in t["function"]["description"]
                  for t in fake_api.requests[0].get("tools", [])
                  if t["function"]["name"] == "exec"),
              str([t["function"]["name"]
                   for t in fake_api.requests[0].get("tools", [])]))
        check("manifest written under the new workspace",
              (ws / "manifest.json").exists() and
              (ws / "manifest.json").read_text() == manifest)
        check("index written under the new workspace",
              (ws / "index.tsx").exists() and
              (ws / "index.tsx").read_text() == index)
        check("fake CLI saw app create + app apply",
              cli_calls.exists() and
              ("app create " + str(ws)) in cli_calls.read_text() and
              ("app apply " + str(ws)) in cli_calls.read_text(),
              cli_calls.read_text() if cli_calls.exists()
              else "(none)")
        check("app apply proof reached the model",
              len(fake_api.requests) >= 6 and
              "installed=1" in json.dumps(fake_api.requests[5]) and
              "launched=1" in json.dumps(fake_api.requests[5]))
        check("god off at the end of §14m", set_god(False))
        check("STATUS god_mode=off at the end of §14m",
              "god_mode=off" in god_status())

        # 14m-c. Custom dock (2026-12-18): the god-on prompt routes
        #      dock requests to the shell-component verbs (never
        #      app build/install/launch), and the RESULT detail
        #      carries the verb's real output — installed=1
        #      enabled=1 on success, the actual error line on
        #      failure — so the model reports proof, not excuses.
        check("god on (§14m-c)", set_god(True))
        if cli_calls.exists():
            cli_calls.unlink()
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "exec",
                              {"args": "shell component create "
                               "/data/ai/apps/my-dock --slot dock"})]),
            resp_tool_calls([("call_2", "exec",
                              {"args": "shell component apply "
                               "/data/ai/apps/my-dock"})]),
            resp_no_tools()])
        fake_api.requests.clear()
        c.send("SESSION build me a modern dock with my current apps")
        reply = c.readline()
        check("SESSION custom dock, god on -> allowed=2",
              reply == "OK backend=muse-ai allowed=2 denied=0 "
              "failed=0", reply)
        prompt = fake_api.requests[0]["messages"][0]["content"]
        check("god-on prompt routes dock to shell components",
              "Shell components are NOT apps" in prompt and
              "shell component create" in prompt and
              "shell component apply" in prompt and
              "never hard-code app names" in prompt and
              "installed=1" in prompt)
        check("god-on prompt forbids invented excuses",
              "Never invent a reason" in prompt)
        check("exec tool description names shell component apply",
              any("shell component apply" in
                  t["function"]["description"]
                  for t in fake_api.requests[0].get("tools", [])
                  if t["function"]["name"] == "exec"))
        check("apply RESULT proof reached the model",
              len(fake_api.requests) >= 3 and
              "installed=1" in json.dumps(fake_api.requests[2]) and
              "enabled=1" in json.dumps(fake_api.requests[2]),
              json.dumps(fake_api.requests[2])[:300]
              if len(fake_api.requests) >= 3 else "(no 3rd request)")
        check("fake CLI saw create + apply, no app build",
              cli_calls.exists() and
              "shell component create" in cli_calls.read_text() and
              "shell component apply" in cli_calls.read_text() and
              "app build" not in cli_calls.read_text(),
              cli_calls.read_text() if cli_calls.exists()
              else "(none)")
        # A failing build: the real stderr reason reaches the model.
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "exec",
                              {"args": "app build "
                               "/data/ai/apps/broken"})]),
            resp_no_tools()])
        fake_api.requests.clear()
        c.send("SESSION build the broken app")
        reply = c.readline()
        check("SESSION failing build -> failed=1",
              reply == "OK backend=muse-ai allowed=0 denied=0 "
              "failed=1", reply)
        check("real build error reached the model",
              len(fake_api.requests) >= 2 and
              "kind must be app" in json.dumps(fake_api.requests[1]),
              json.dumps(fake_api.requests[1])[:300]
              if len(fake_api.requests) >= 2 else "(no 2nd request)")
        check("god off at the end of §14m-c", set_god(False))

        # 14n. The second + third AIs (P9f): ChatGPT (openai-ai)
        #      and Gemini (gemini-ai) plug into the same connector
        #      — the daemon discovers them from the backends
        #      directory, the same grant + audit + god gate governs
        #      them, and each reads its own key file. No key for a
        #      provider means that provider fails closed, like
        #      muse-ai does. The section leaves the selection at
        #      keyword-ai, as §15 expects.
        c.send("SELECT openai-ai")
        check("SELECT openai-ai ok",
              c.readline() == "OK selected openai-ai")
        fake_api.set_scenario([resp_tool_calls(
            [("call_1", "launch", {"id": "files"})])])
        c.send("ASK launch the files app")
        check("ASK openai-ai launch -> allowed=1",
              c.readline() ==
              "OK backend=openai-ai allowed=1 denied=0 failed=0")
        check("openai-ai launch reached appd",
              "LAUNCH files" in fake_appd.recorded())
        check("openai-ai sent model gpt-4o-mini + tools",
              len(fake_api.requests) == 1 and
              fake_api.requests[0].get("model") == "gpt-4o-mini" and
              "tools" in fake_api.requests[0])

        # 14n-a. No OpenAI key: fails closed, no API call.
        openai_key_file.unlink()
        fake_api.set_scenario([resp_tool_calls(
            [("call_1", "launch", {"id": "files"})])])
        c.send("ASK launch files")
        check("ASK openai-ai no key -> allowed=0, error names cause",
              c.readline() ==
              "OK backend=openai-ai allowed=0 denied=0 failed=0 "
              "error=no OpenAI API key configured")
        check("openai-ai no key made no API call",
              len(fake_api.requests) == 0)
        openai_key_file.write_text("test-key-openai\n")
        openai_key_file.chmod(0o600)

        # 14n-b. Gemini: the same launch, through the
        #      generateContent wire shape — contents +
        #      functionDeclarations, not messages — and the key as
        #      an x-goog-api-key header, never in the URL.
        c.send("SELECT gemini-ai")
        check("SELECT gemini-ai ok",
              c.readline() == "OK selected gemini-ai")
        fake_gemini.set_scenario([resp_gemini_tool_calls(
            [("launch", {"id": "files"})])])
        c.send("ASK launch the files app")
        check("ASK gemini-ai launch -> allowed=1",
              c.readline() ==
              "OK backend=gemini-ai allowed=1 denied=0 failed=0")
        check("gemini-ai launch reached appd",
              "LAUNCH files" in fake_appd.recorded())
        check("gemini-ai sent contents + functionDeclarations",
              len(fake_gemini.requests) == 1 and
              "contents" in fake_gemini.requests[0] and
              "functionDeclarations" in
              fake_gemini.requests[0].get("tools", [{}])[0] and
              "messages" not in fake_gemini.requests[0])
        check("gemini-ai posted to :streamGenerateContent",
              ":streamGenerateContent" in (fake_gemini.last_path or ""),
              str(fake_gemini.last_path))
        check("gemini-ai key arrived as a header, not the URL",
              fake_gemini.key_header == "test-key-gemini" and
              "test-key-gemini" not in (fake_gemini.last_path or ""),
              str(fake_gemini.last_path))

        # 14n-c. Two rounds: read state, then act on it. The
        #      backend feeds the read result back as a function
        #      response the model can act on — the translation's
        #      round-trip, not just its first request.
        fake_gemini.set_scenario([
            resp_gemini_tool_calls(
                [("read", {"path": str(read_root / "settings.json")})]),
            resp_gemini_tool_calls([("launch", {"id": "files"})]),
        ])
        c.send("ASK read the settings then launch files")
        check("ASK gemini-ai read+launch -> allowed=2",
              c.readline() ==
              "OK backend=gemini-ai allowed=2 denied=0 failed=0")
        check("gemini-ai made 2 API calls (read fed back)",
              len(fake_gemini.requests) == 2)
        check("round 2 carried the read as a function response",
              len(fake_gemini.requests) == 2 and
              "volume" in json.dumps(fake_gemini.requests[1]) and
              any(p.get("functionResponse", {}).get("name") == "read"
                  and content.get("role") == "user"
                  for content in
                  fake_gemini.requests[1].get("contents", [])
                  for p in content.get("parts", [])) and
              all(content.get("role") in ("user", "model")
                  for content in
                  fake_gemini.requests[1].get("contents", [])),
              json.dumps(fake_gemini.requests[1]))

        # 14n-d. No Gemini key: fails closed, no API call.
        gemini_key_file.unlink()
        fake_gemini.set_scenario([resp_gemini_tool_calls(
            [("launch", {"id": "files"})])])
        c.send("ASK launch files")
        check("ASK gemini-ai no key -> allowed=0, error names cause",
              c.readline() ==
              "OK backend=gemini-ai allowed=0 denied=0 failed=0 "
              "error=no Gemini API key configured")
        check("gemini-ai no key made no API call",
              len(fake_gemini.requests) == 0)
        gemini_key_file.write_text("test-key-gemini\n")
        gemini_key_file.chmod(0o600)

        # 14n-e. Gemini streaming through the daemon: PART lines
        #      forward to the socket client like muse-ai's do
        #      (§15u2), and the final OK carries the whole TEXT.
        fake_gemini.set_scenario([
            resp_gemini_sse([{"text": "Hello "},
                             {"text": "streamed"}]),
        ])
        c.send("CHAT NEW")
        chat_id = c.readline().split("chat=")[1].strip()
        c.send(f"CHAT {chat_id} say hello")
        parts = []
        final = None
        for _ in range(16):
            line = c.readline()
            if line.startswith("PART "):
                parts.append(line)
            else:
                final = line
                break
        check("CHAT gemini turn (SSE) -> PART lines stream first",
              parts == ["PART Hello ", "PART streamed"], str(parts))
        check("CHAT gemini turn (SSE) -> final OK carries the TEXT",
              final == "OK backend=gemini-ai allowed=0 denied=0 failed=0 "
                       "text=Hello streamed",
              str(final))
        c.send(f"CHAT END {chat_id}")
        check("CHAT END ok (gemini stream)",
              c.readline() == f"OK chat ended {chat_id}")

        # 14n-f. Direct runs, no daemon: a prose reply becomes
        #      TEXT + END for both new backends, and Gemini's SSE
        #      text parts become PART lines before the TEXT.
        fake_api.set_scenario([resp_text("hello back")])
        direct_openai = subprocess.run(
            [str(openai_bin)], input="hello\n", capture_output=True,
            text=True,
            env={**os.environ,
                 "SEVYN_OPENAI_KEY_FILE": str(openai_key_file),
                 "OPENAI_API_BASE": fake_api.url},
            timeout=10)
        check("openai-ai direct, prose reply -> TEXT + END",
              "TEXT hello back" in direct_openai.stdout and
              direct_openai.stdout.strip().endswith("END"),
              direct_openai.stdout)
        fake_gemini.set_scenario([resp_gemini_text("hello back")])
        direct_gemini = subprocess.run(
            [str(gemini_bin)], input="hello\n", capture_output=True,
            text=True,
            env={**os.environ,
                 "SEVYN_GEMINI_KEY_FILE": str(gemini_key_file),
                 "GEMINI_API_BASE": fake_gemini.url},
            timeout=10)
        check("gemini-ai direct, prose reply -> TEXT + END",
              "TEXT hello back" in direct_gemini.stdout and
              direct_gemini.stdout.strip().endswith("END"),
              direct_gemini.stdout)
        fake_gemini.set_scenario([
            resp_gemini_sse([{"text": "Hello "},
                             {"text": "Gemini."}]),
        ])
        direct_gemini_sse = subprocess.run(
            [str(gemini_bin)], input="hello\n", capture_output=True,
            text=True,
            env={**os.environ,
                 "SEVYN_GEMINI_KEY_FILE": str(gemini_key_file),
                 "GEMINI_API_BASE": fake_gemini.url},
            timeout=10)
        check("gemini-ai direct, SSE -> PART lines then TEXT + END",
              direct_gemini_sse.stdout.splitlines() == [
                  "PART Hello ", "PART Gemini.", "TEXT Hello Gemini.",
                  "END"],
              direct_gemini_sse.stdout)
        fake_gemini.set_scenario([resp_gemini_tool_calls(
            [("launch", {"id": "files"})])])
        direct_gemini_call = subprocess.run(
            [str(gemini_bin)], input="hello\n", capture_output=True,
            text=True,
            env={**os.environ,
                 "SEVYN_GEMINI_KEY_FILE": str(gemini_key_file),
                 "GEMINI_API_BASE": fake_gemini.url},
            timeout=10)
        check("gemini-ai direct, functionCall -> LAUNCH + END",
              direct_gemini_call.stdout.splitlines() == [
                  "LAUNCH files", "END"],
              direct_gemini_call.stdout)

        # 14n-g. Thought signatures (2026-12-17 GF65 HTTP 400:
        #      "Function call is missing a thought_signature in
        #      functionCall parts"). Gemini 3 signs the first
        #      functionCall part; round 2 must echo it verbatim,
        #      part-level. Parallel second calls carry none and
        #      must get none. Unsigned history gets Google's
        #      documented dummy on the first call only.
        def round2_call_parts():
            return [p for content in
                    fake_gemini.requests[1].get("contents", [])
                    for p in content.get("parts", [])
                    if "functionCall" in p]
        # Non-streamed (plain JSON body) signed parallel calls.
        fake_gemini.set_scenario([
            resp_gemini_tool_calls(
                [("read", {"path": str(read_root / "settings.json")}),
                 ("read", {"path": str(read_root / "registry.json")})],
                sigs=["sig-plain-abc+/=", None]),
            resp_gemini_tool_calls([("launch", {"id": "files"})]),
        ])
        c.send("ASK read both files then launch files")
        check("ASK gemini-ai signed calls -> allowed=3",
              c.readline() ==
              "OK backend=gemini-ai allowed=3 denied=0 failed=0")
        parts2 = round2_call_parts() if len(fake_gemini.requests) == 2 else []
        check("round 2 echoes thoughtSignature verbatim, first only",
              len(parts2) == 2 and
              parts2[0].get("thoughtSignature") == "sig-plain-abc+/=" and
              "thoughtSignature" not in parts2[1],
              json.dumps(parts2))
        # Streamed signed call: signature survives SSE accumulation.
        fake_gemini.set_scenario([
            resp_gemini_sse([
                {"functionCall": {
                    "name": "read",
                    "args": {"path": str(read_root / "settings.json")}},
                 "thoughtSignature": "sig-stream-xyz"}]),
            resp_gemini_tool_calls([("launch", {"id": "files"})]),
        ])
        c.send("ASK read the settings then launch files")
        check("ASK gemini-ai streamed signed call -> allowed=2",
              c.readline() ==
              "OK backend=gemini-ai allowed=2 denied=0 failed=0")
        parts2 = round2_call_parts() if len(fake_gemini.requests) == 2 else []
        check("round 2 echoes streamed thoughtSignature verbatim",
              len(parts2) == 1 and
              parts2[0].get("thoughtSignature") == "sig-stream-xyz",
              json.dumps(parts2))
        # Unsigned history: dummy on first call only.
        fake_gemini.set_scenario([
            resp_gemini_tool_calls(
                [("read", {"path": str(read_root / "settings.json")}),
                 ("read", {"path": str(read_root / "registry.json")})]),
            resp_gemini_tool_calls([("launch", {"id": "files"})]),
        ])
        c.send("ASK read both files then launch files")
        check("ASK gemini-ai unsigned calls -> allowed=3",
              c.readline() ==
              "OK backend=gemini-ai allowed=3 denied=0 failed=0")
        parts2 = round2_call_parts() if len(fake_gemini.requests) == 2 else []
        check("unsigned history: dummy signature on first call only",
              len(parts2) == 2 and
              parts2[0].get("thoughtSignature") ==
              "skip_thought_signature_validator" and
              "thoughtSignature" not in parts2[1],
              json.dumps(parts2))

        # 14n-h. The request contract (2026-12-11 GF65 HTTP 400):
        #      the default model is a current one (gemini-2.5-flash
        #      is deprecated/routed and was 404 for new keys), no
        #      declaration carries an OBJECT schema with empty
        #      properties (Gemini rejects those with HTTP 400 —
        #      parameterless tools omit `parameters` instead), and
        #      no declaration carries an empty `required`.
        decls = (fake_gemini.requests[0].get("tools", [{}])[0]
                 .get("functionDeclarations", []))
        check("gemini-ai default model is gemini-3.5-flash-lite",
              "gemini-3.5-flash-lite:streamGenerateContent" in
              (fake_gemini.last_path or ""),
              str(fake_gemini.last_path))
        check("gemini-ai tools: no empty-properties OBJECT schema",
              decls != [] and all(
                  d.get("parameters", {}).get("properties") != {}
                  for d in decls),
              json.dumps(decls))
        check("gemini-ai tools: parameterless list omits parameters",
              any(d.get("name") == "list" and "parameters" not in d
                  for d in decls),
              json.dumps(decls))
        check("gemini-ai tools: no empty required list",
              all(d.get("parameters", {}).get("required") != []
                  for d in decls),
              json.dumps(decls))
        # 14n-i. A non-200 surfaces Google's own error message, not
        #      a bare status: the GF65 failure was an opaque
        #      "HTTP 400" because the body was discarded.
        fake_gemini.set_scenario([{"status": 400, "body": {"error": {
            "code": 400,
            "message": "API key not valid. Please pass a valid "
                       "API key.",
            "status": "INVALID_ARGUMENT"}}}])
        direct_gemini_err = subprocess.run(
            [str(gemini_bin)], input="hello\n", capture_output=True,
            text=True,
            env={**os.environ,
                 "SEVYN_GEMINI_KEY_FILE": str(gemini_key_file),
                 "GEMINI_API_BASE": fake_gemini.url},
            timeout=10)
        check("gemini-ai HTTP 400 -> ERR carries Google's message",
              "ERR Gemini API returned HTTP 400: API key not valid. "
              "Please pass a valid API key. (INVALID_ARGUMENT)"
              in direct_gemini_err.stdout and
              direct_gemini_err.stdout.strip().endswith("END"),
              direct_gemini_err.stdout)
        # 14n-j. God mode: the god declarations join the same
        #      functionDeclarations array (the fragment used to
        #      land after the array's closing ']', so every
        #      god-mode request was invalid JSON -> HTTP 400).
        #      The fake parses the body, so a malformed request
        #      shows up as a missing/raw body here.
        god_marker_direct = tmp / "god-mode-direct.json"
        god_marker_direct.write_text(json.dumps({"god_mode": True}))
        god_grant_direct = tmp / "grant-god-direct.json"
        god_grant_direct.write_text(
            json.dumps({"permissions": ["app.launch"]}))
        fake_gemini.set_scenario([resp_gemini_text("god hello")])
        direct_gemini_god = subprocess.run(
            [str(gemini_bin)], input="hello\n", capture_output=True,
            text=True,
            env={**os.environ,
                 "SEVYN_GEMINI_KEY_FILE": str(gemini_key_file),
                 "GEMINI_API_BASE": fake_gemini.url,
                 "SEVYN_AI_GOD_MARKER": str(god_marker_direct),
                 "SEVYN_AI_GOD_GRANT": str(god_grant_direct)},
            timeout=10)
        god_decls = (fake_gemini.requests[0].get("tools", [{}])[0]
                     .get("functionDeclarations", [])
                     if fake_gemini.requests else [])
        check("gemini-ai god mode -> valid JSON, god tools present",
              "TEXT god hello" in direct_gemini_god.stdout and
              [d.get("name") for d in god_decls][-3:] ==
              ["install", "uninstall", "reboot"] and
              all(d.get("parameters", {}).get("properties") != {}
                  for d in god_decls),
              direct_gemini_god.stdout + json.dumps(god_decls))

        # 14n-g. The CLI writes per-provider keys (P9f): --backend
        #      picks the file, --clear revokes it, an unknown
        #      backend is a usage error. The key env vars point at
        #      the test files, so this writes tmp, not the device.
        cli_env_keys = {**os.environ,
                        "SEVYN_OPENAI_KEY_FILE": str(openai_key_file),
                        "SEVYN_GEMINI_KEY_FILE": str(gemini_key_file)}
        key_src = tmp / "cli-key-src.txt"
        key_src.write_text("cli-key-123\n")
        cli_key = subprocess.run(
            [str(sevyn_bin), "ai", "key", "--backend", "openai",
             "--file", str(key_src)],
            capture_output=True, text=True, env=cli_env_keys,
            timeout=10)
        check("sevyn ai key --backend openai --file saves the key",
              cli_key.returncode == 0 and
              "ChatGPT API key saved" in cli_key.stdout and
              openai_key_file.read_text().strip() == "cli-key-123" and
              (openai_key_file.stat().st_mode & 0o777) == 0o600 and
              not key_src.exists(),
              cli_key.stdout + cli_key.stderr)
        cli_clear = subprocess.run(
            [str(sevyn_bin), "ai", "key", "--backend", "openai",
             "--clear"],
            capture_output=True, text=True, env=cli_env_keys,
            timeout=10)
        check("sevyn ai key --backend openai --clear revokes it",
              cli_clear.returncode == 0 and
              "ChatGPT API key cleared" in cli_clear.stdout and
              not openai_key_file.exists(),
              cli_clear.stdout + cli_clear.stderr)
        cli_bogus_key = subprocess.run(
            [str(sevyn_bin), "ai", "key", "--backend", "bogus",
             "--clear"],
            capture_output=True, text=True, env=cli_env_keys,
            timeout=10)
        check("sevyn ai key --backend bogus -> usage error",
              cli_bogus_key.returncode != 0)
        openai_key_file.write_text("test-key-openai\n")
        openai_key_file.chmod(0o600)

        c.send("SELECT keyword-ai")
        check("SELECT keyword-ai back (leave for §15)",
              c.readline() == "OK selected keyword-ai")

        # 15. P1: WRITE (+ .sevyn-bak undo), UPDATE, session
        #     protocol. The widened grant names file.write +
        #     system.update; the standard grant names neither.
        p1_grant = tmp / "grant-p1.json"
        p1_grant.write_text(json.dumps({"permissions": [
            "app.launch", "app.close", "app.list", "status.set",
            "cli.exec", "file.write", "system.update"]}))

        def set_grant(path):
            shutil.copy(path, grant)
            c.send("RELOAD")
            return c.readline().startswith("OK grant reloaded")

        def ask_one(action_line):
            """Run one-action-ai with the given action line (ASK)."""
            one_action_file.write_text(action_line + "\n")
            c.send("SELECT one-action-ai")
            c.readline()
            c.send("ASK do it")
            return c.readline()

        # 15a. WRITE allowed (widened grant): the file gains the new
        #      content (the \\n escape becomes a real newline), the
        #      previous copy is kept as .sevyn-bak, and the write is
        #      logged with the full path.
        check("RELOAD to the P1 grant", set_grant(p1_grant))
        target = read_root / "target.txt"
        reply = ask_one(
            f"WRITE {target} line1\\nline2")
        check("ASK WRITE (grant allows) -> allowed=1",
              reply == "OK backend=one-action-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("WRITE replaced the content (escape decoded)",
              target.read_text() == "line1\nline2")
        check("WRITE kept the previous copy as .sevyn-bak",
              (read_root / "target.txt.sevyn-bak").read_text() ==
              "broken=false\n")
        check("WRITE logged with the full path",
              f"AID WRITE {target} (11 bytes, backup "
              f"{target}.sevyn-bak)" in log_text())

        # 15a2. WRITE preserves the file's mode (a 0600 file stays
        #      0600) and backs it up.
        mode_file = read_root / "mode.txt"
        reply = ask_one(f"WRITE {mode_file} newsecret")
        check("ASK WRITE mode file -> allowed=1",
              reply == "OK backend=one-action-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("WRITE preserved mode 0600",
              oct(mode_file.stat().st_mode & 0o777) == "0o600")
        check("WRITE backed up the mode file",
              (read_root / "mode.txt.sevyn-bak").read_text() ==
              "secret\n")

        # 15b. WRITE denied under the standard grant: the file is
        #      untouched and the grant refusal is logged.
        check("RELOAD to the standard grant", set_grant(
            HERE / "grant.json"))
        reply = ask_one(f"WRITE {target} hacked")
        check("ASK WRITE (standard grant) -> denied=1",
              reply == "OK backend=one-action-ai allowed=0 denied=1 "
              "failed=0", reply)
        check("denied WRITE left the file untouched",
              target.read_text() == "line1\nline2")
        check("WRITE denial logged",
              "AID DENIED one-action-ai WRITE " in log_text() and
              "(file.write)" in log_text())
        check("RELOAD to the P1 grant (again)", set_grant(p1_grant))

        # 15c. WRITE over the cap: a file the backend could not have
        #      fully read is refused (failed, not denied — the grant
        #      allows it, the executor refuses it).
        reply = ask_one(f"WRITE {read_root / 'big.bin'} small")
        check("ASK WRITE over-cap file -> failed=1",
              reply == "OK backend=one-action-ai allowed=0 denied=0 "
              "failed=1", reply)
        check("over-cap file untouched",
              (read_root / "big.bin").stat().st_size == 100 * 1024)

        # 15d. WRITE to the pristine stock bundles is refused.
        reply = ask_one(
            "WRITE /usr/share/sevyn/pristine/x.txt hi")
        check("ASK WRITE pristine -> failed=1",
              reply == "OK backend=one-action-ai allowed=0 denied=0 "
              "failed=1", reply)
        check("pristine write never created a file",
              not (Path("/usr/share/sevyn/pristine/x.txt").exists()))

        # 15e. WRITE a new file: created, and no .sevyn-bak (there
        #      was nothing to back up).
        new_file = read_root / "new.txt"
        reply = ask_one(f"WRITE {new_file} fresh")
        check("ASK WRITE new file -> allowed=1",
              reply == "OK backend=one-action-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("new file created with the content",
              new_file.read_text() == "fresh")
        check("new file has no .sevyn-bak",
              not (read_root / "new.txt.sevyn-bak").exists())

        # 15f. WRITE with .. traversal is refused.
        reply = ask_one(f"WRITE {read_root}/../evil.txt hi")
        check("ASK WRITE .. traversal -> failed=1",
              reply == "OK backend=one-action-ai allowed=0 denied=0 "
              "failed=1", reply)
        check("traversal wrote nothing outside the root",
              not (tmp / "evil.txt").exists())

        # 15g. WRITE with a missing parent directory is refused.
        reply = ask_one(f"WRITE {read_root}/nodir/x.txt hi")
        check("ASK WRITE missing parent -> failed=1",
              reply == "OK backend=one-action-ai allowed=0 denied=0 "
              "failed=1", reply)

        # 15h. UPDATE (check): the fake CLI saw "update check" and
        #      its output is the result.
        if cli_calls.exists():
            cli_calls.unlink()
        reply = ask_one("UPDATE")
        check("ASK UPDATE check -> allowed=1",
              reply == "OK backend=one-action-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("UPDATE check reached the fake sevyn CLI",
              cli_calls.exists() and
              "update check" in cli_calls.read_text())
        check("UPDATE check result logged",
              "AID UPDATE check: update available: 1.2.3" in log_text())

        # 15i. UPDATE apply: requested, the fake CLI saw it.
        if cli_calls.exists():
            cli_calls.unlink()
        reply = ask_one("UPDATE apply")
        check("ASK UPDATE apply -> allowed=1",
              reply == "OK backend=one-action-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("UPDATE apply reached the fake sevyn CLI",
              cli_calls.exists() and
              "update apply" in cli_calls.read_text())

        # 15j. UPDATE denied under the standard grant: the CLI is
        #      never called.
        check("RELOAD to the standard grant (UPDATE)",
              set_grant(HERE / "grant.json"))
        if cli_calls.exists():
            cli_calls.unlink()
        reply = ask_one("UPDATE")
        check("ASK UPDATE (standard grant) -> denied=1",
              reply == "OK backend=one-action-ai allowed=0 denied=1 "
              "failed=0", reply)
        check("denied UPDATE never reached the fake CLI",
              not cli_calls.exists() or cli_calls.read_text() == "")
        check("RELOAD to the P1 grant (session)", set_grant(p1_grant))

        # 15k. SESSION: read -> fix (write) -> list, one action per
        #      round, the daemon reporting each RESULT. The backend
        #      records the RESULTs it saw.
        if session_results.exists():
            session_results.unlink()
        c.send("SELECT session-ai")
        check("SELECT session-ai ok",
              c.readline() == "OK selected session-ai")
        c.send("SESSION fix the session target")
        reply = c.readline()
        check("SESSION -> allowed=3 denied=0 failed=0",
              reply == "OK backend=session-ai allowed=3 denied=0 "
              "failed=0", reply)
        check("session backend saw three RESULT OK lines",
              session_results.exists() and
              session_results.read_text().count("RESULT OK") == 3,
              session_results.read_text() if session_results.exists()
              else "(no results file)")
        check("session WRITE replaced the content",
              (read_root / "session-target.txt").read_text() ==
              "fixed=true\nmode=on")
        check("session WRITE kept the .sevyn-bak",
              (read_root / "session-target.txt.sevyn-bak").read_text()
              == "old\n")
        check("SESSION logged",
              "AID SESSION backend=session-ai" in log_text() and
              "allowed=3 denied=0 failed=0" in log_text())

        # 15l. SESSION per-action budget: the backend stalls after
        #      one action; the daemon replies OK with the partial
        #      progress after ~2 s (not 30) and still answers PING.
        c.send("SELECT slow-session-ai")
        check("SELECT slow-session-ai ok",
              c.readline() == "OK selected slow-session-ai")
        t0 = time.time()
        c.send("SESSION hello")
        reply = c.readline()
        elapsed = time.time() - t0
        check("SESSION slow backend -> OK with partial progress",
              reply == "OK backend=slow-session-ai allowed=1 denied=0 "
              "failed=0", reply)
        check("session timeout took ~2-4 s, not 30",
              1.5 <= elapsed < 10.0, f"elapsed={elapsed:.1f}s")
        c.send("PING")
        check("daemon still answers PING after session timeout",
              c.readline() == "OK pong")

        # 15m. SESSION action cap: the backend never stops, but the
        #      3-action cap ends the session normally.
        c.send("SELECT greedy-session-ai")
        check("SELECT greedy-session-ai ok",
              c.readline() == "OK selected greedy-session-ai")
        c.send("SESSION hello")
        reply = c.readline()
        check("SESSION greedy backend -> OK allowed=3 (capped)",
              reply == "OK backend=greedy-session-ai allowed=3 "
              "denied=0 failed=0", reply)
        c.send("PING")
        check("daemon still answers PING after capped session",
              c.readline() == "OK pong")

        # 15n. muse-ai in a session: read -> fix -> re-check. The
        #      fake API scripts the model: read the target, write the
        #      fix, read it again to check, then stop. The re-check
        #      (round 4's request) must carry the NEW content.
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok (session)",
              c.readline() == "OK selected muse-ai")
        muse_target = read_root / "muse-target.txt"
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "read",
                              {"path": str(muse_target)})]),
            resp_tool_calls([("call_2", "write",
                              {"path": str(muse_target),
                               "content": "fixed=true\n"})]),
            resp_tool_calls([("call_3", "read",
                              {"path": str(muse_target)})]),
            resp_no_tools(),
        ])
        c.send("SESSION fix the muse target file")
        reply = c.readline()
        check("SESSION muse-ai read+write+read -> allowed=3",
              reply == "OK backend=muse-ai allowed=3 denied=0 "
              "failed=0", reply)
        check("muse-ai session made 4 API calls",
              len(fake_api.requests) == 4,
              f"requests={len(fake_api.requests)}")
        check("round 2 saw the old content (broken)",
              len(fake_api.requests) >= 2 and
              "broken=false" in json.dumps(fake_api.requests[1]))
        check("round 4 saw the new content (re-check)",
              len(fake_api.requests) == 4 and
              "fixed=true" in json.dumps(fake_api.requests[3]))
        check("muse-ai session wrote the fix to the file",
              muse_target.read_text() == "fixed=true\n")
        check("muse-ai session kept the .sevyn-bak",
              (read_root / "muse-target.txt.sevyn-bak").read_text() ==
              "broken=false\n")

        # 15o. SESSION grant-checked at every step: under the
        #      standard grant the WRITE is denied, the READ and LIST
        #      still run, and the backend is told DENIED.
        check("RELOAD to the standard grant (session deny)",
              set_grant(HERE / "grant.json"))
        if session_results.exists():
            session_results.unlink()
        c.send("SELECT session-ai")
        check("SELECT session-ai ok (deny)",
              c.readline() == "OK selected session-ai")
        c.send("SESSION fix the session target")
        reply = c.readline()
        check("SESSION standard grant -> allowed=2 denied=1",
              reply == "OK backend=session-ai allowed=2 denied=1 "
              "failed=0", reply)
        check("session backend saw the DENIED result",
              session_results.exists() and
              "RESULT DENIED file.write" in session_results.read_text(),
              session_results.read_text() if session_results.exists()
              else "(no results file)")
        check("denied session WRITE left the file untouched",
              (read_root / "session-target.txt").read_text() ==
              "fixed=true\nmode=on")

        # 15p. SESSION on the control serial: the same verb works
        #      there, and the daemon logs the outcome.
        ctl_w.write("SESSION fix the session target\n")
        ctl_w.flush()
        check("ctl SESSION logged", wait_for(
            "ctl SESSION",
            lambda: "AID SESSION OK backend=session-ai allowed=2 "
            "denied=1 failed=0" in log_text()))

        # 15q. The sevyn CLI (P1): `ai session` + `ai status` work
        #      against the daemon, and an unknown verb is usage.
        cli_env = {**os.environ, "SEVYN_AI_SOCK": str(sock_path)}
        cli_status = subprocess.run(
            [str(sevyn_bin), "ai", "status"], capture_output=True,
            text=True, env=cli_env, timeout=10)
        check("sevyn ai status runs (exit 0)",
              cli_status.returncode == 0 and
              "selected=session-ai" in cli_status.stdout,
              cli_status.stdout)
        cli_session = subprocess.run(
            [str(sevyn_bin), "ai", "session", "fix", "the",
             "session", "target"],
            capture_output=True, text=True, env=cli_env, timeout=30)
        check("sevyn ai session runs (exit 0, allowed=2 denied=1)",
              cli_session.returncode == 0 and
              "backend=session-ai allowed=2 denied=1 failed=0"
              in cli_session.stdout,
              cli_session.stdout)
        cli_bogus = subprocess.run(
            [str(sevyn_bin), "ai", "bogus"], capture_output=True,
            text=True, env=cli_env, timeout=10)
        check("sevyn ai bogus -> usage (non-zero exit)",
              cli_bogus.returncode != 0)

        # Leave the selection where §11/§12 expect it (keyword-ai): §14
        # selected muse-ai, and the restart test confirms the
        # persisted choice is keyword-ai.
        c.send("SELECT keyword-ai")
        check("SELECT keyword-ai back (leave for restart)",
              c.readline() == "OK selected keyword-ai")

        # 15r. CHAT (phase 3, B1): NEW / END and the error cases.
        #      The ids are counter-generated (chat-N); the test
        #      parses the id out of the NEW reply, like the sidebar
        #      does, instead of hardcoding it.
        c.send("CHAT NEW")
        new_reply = c.readline()
        check("CHAT NEW -> OK chat=<id>",
              new_reply.startswith("OK chat=chat-"),
              new_reply)
        chat_id = new_reply.split("chat=")[1].strip()
        c.send("STATUS")
        check("STATUS chats=1 while a conversation is open",
              "chats=1" in c.readline())
        c.send(f"CHAT END {chat_id}")
        check("CHAT END -> OK chat ended",
              c.readline() == f"OK chat ended {chat_id}")
        c.send("STATUS")
        check("STATUS chats=0 after the conversation ends",
              "chats=0" in c.readline())
        c.send(f"CHAT END {chat_id}")
        check("CHAT END twice -> unknown chat",
              c.readline() == f"ERR unknown chat {chat_id}")
        c.send(f"CHAT {chat_id} hello")
        check("CHAT on an ended id -> unknown chat",
              c.readline() == f"ERR unknown chat {chat_id}")
        c.send("CHAT")
        check("bare CHAT -> usage",
              c.readline().startswith("ERR usage: CHAT"))
        c.send("CHAT chat-999")
        check("CHAT <id> with no message -> usage",
              c.readline().startswith("ERR usage: CHAT"))
        c.send("CHAT bogus-id hello")
        check("CHAT on an unknown id -> unknown chat",
              c.readline() == "ERR unknown chat bogus-id")

        # 15s. CHAT slots: the daemon holds 16 conversations; the
        #      17th NEW is refused, and END frees the slots again.
        slot_ids = []
        for _ in range(16):
            c.send("CHAT NEW")
            slot_ids.append(c.readline().split("chat=")[1].strip())
        check("16 CHAT NEWs all succeed (distinct ids)",
              len(slot_ids) == 16 and len(set(slot_ids)) == 16,
              str(slot_ids))
        c.send("CHAT NEW")
        check("17th CHAT NEW -> no free chat slots",
              c.readline() == "ERR no free chat slots")
        c.send("STATUS")
        check("STATUS chats=16 at the cap",
              "chats=16" in c.readline())
        for cid in slot_ids:
            c.send(f"CHAT END {cid}")
            c.readline()
        c.send("STATUS")
        check("STATUS chats=0 after ending all 16",
              "chats=0" in c.readline())

        # 15t. CHAT turns (chat-ai): the daemon passes the history
        #      to the backend each turn, carries the backend's TEXT
        #      into the reply, and tags the audit entry with the
        #      conversation id.
        c.send("SELECT chat-ai")
        check("SELECT chat-ai ok",
              c.readline() == "OK selected chat-ai")
        c.send("CHAT NEW")
        chat_id = c.readline().split("chat=")[1].strip()
        c.send(f"CHAT {chat_id} HISTORY user not a history line")
        check("message starting HISTORY user -> refused upfront",
              c.readline() ==
              "ERR message may not start with 'HISTORY user' "
              "or 'HISTORY assistant'")
        c.send(f"CHAT {chat_id} " + "x" * 9000)
        check("message over 8192 bytes -> too long",
              c.readline() == "ERR message too long (max 8192 bytes)")
        c.send(f"CHAT {chat_id} list the installed apps")
        reply = c.readline()
        check("CHAT turn 1 -> allowed=1 + TEXT",
              reply ==
              "OK backend=chat-ai allowed=1 denied=0 failed=0 "
              "text=got it - 15 apps listed.",
              reply)
        payload1 = (chat_payload.read_text()
                    if chat_payload.exists() else "")
        check("turn 1 payload: SESSION + task, no HISTORY",
              payload1 == "SESSION\nlist the installed apps\n",
              payload1)
        check("audit log tags the turn with the conversation id",
              wait_for("audit chat tag",
                       lambda: f"chat={chat_id}" in audit_log.read_text()
                       and "LIST OK" in audit_log.read_text()))
        check("daemon logs AID CHAT TEXT for the turn",
              wait_for("AID CHAT TEXT",
                       lambda: "AID CHAT TEXT got it - 15 apps listed."
                       in log_text()))
        c.send(f"CHAT {chat_id} which ones can play music")
        reply = c.readline()
        check("CHAT turn 2 -> allowed=1 + TEXT",
              reply ==
              "OK backend=chat-ai allowed=1 denied=0 failed=0 "
              "text=got it - 15 apps listed.",
              reply)
        payload2 = (chat_payload.read_text()
                    if chat_payload.exists() else "")
        check("turn 2 payload carries the history",
              payload2 ==
              "SESSION\n"
              "HISTORY user list the installed apps\n"
              "HISTORY assistant got it - 15 apps listed.\n"
              "which ones can play music\n",
              payload2)
        c.send(f"CHAT END {chat_id}")
        check("CHAT END ok (chat-ai)",
              c.readline() == f"OK chat ended {chat_id}")

        # 15u. muse-ai in a CHAT turn: a prose-only reply becomes
        #      the turn's TEXT, and the next turn's request carries
        #      the history — the first question plus the escaped
        #      answer, unescaped back into the prompt (the escape
        #      round-trip: the first answer has a real newline).
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok (chat)",
              c.readline() == "OK selected muse-ai")
        fake_api.set_scenario([
            resp_text("first line\nsecond line"),
            resp_text("Just Music."),
        ])
        c.send("CHAT NEW")
        chat_id = c.readline().split("chat=")[1].strip()
        c.send(f"CHAT {chat_id} list the installed apps")
        reply = c.readline()
        check("CHAT turn 1 (muse-ai) -> prose TEXT, no actions",
              reply ==
              "OK backend=muse-ai allowed=0 denied=0 failed=0 "
              "text=first line\\nsecond line",
              reply)
        c.send(f"CHAT {chat_id} which ones can play music")
        reply = c.readline()
        check("CHAT turn 2 (muse-ai) -> memory-aware TEXT",
              reply ==
              "OK backend=muse-ai allowed=0 denied=0 failed=0 "
              "text=Just Music.",
              reply)
        check("two API requests were made (one per turn)",
              len(fake_api.requests) == 2,
              str(len(fake_api.requests)))
        msgs2 = fake_api.requests[1].get("messages", [])
        check("turn 2 request carries the history",
              [m.get("role") for m in msgs2] ==
              ["system", "system", "user", "assistant", "user"],
              json.dumps(msgs2))
        check("history assistant text unescaped back to a newline",
              any(m.get("role") == "assistant" and
                  m.get("content") == "first line\nsecond line"
                  for m in msgs2),
              json.dumps(msgs2))
        c.send(f"CHAT END {chat_id}")
        check("CHAT END ok (muse-ai)",
              c.readline() == f"OK chat ended {chat_id}")

        # 15u2. Streaming (P9b): the fake API answers with SSE, and
        #      the daemon forwards the backend's PART lines to the
        #      socket client as they arrive, before the final OK line
        #      carrying the whole TEXT.
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok (stream)",
              c.readline() == "OK selected muse-ai")
        fake_api.set_scenario([
            resp_sse([{"content": "Hello "},
                      {"content": "streamed"},
                      {"content": " world."}]),
        ])
        c.send("CHAT NEW")
        chat_id = c.readline().split("chat=")[1].strip()
        c.send(f"CHAT {chat_id} say hello")
        parts = []
        final = None
        for _ in range(16):
            line = c.readline()
            if line.startswith("PART "):
                parts.append(line)
            else:
                final = line
                break
        check("CHAT turn (SSE) -> PART lines stream first",
              parts == ["PART Hello ", "PART streamed", "PART  world."],
              str(parts))
        check("CHAT turn (SSE) -> final OK carries the whole TEXT",
              final == "OK backend=muse-ai allowed=0 denied=0 failed=0 "
                       "text=Hello streamed world.",
              str(final))
        check("the streamed turn asked for stream:true",
              fake_api.requests[0].get("stream") is True,
              json.dumps(fake_api.requests[0]))
        c.send(f"CHAT END {chat_id}")
        check("CHAT END ok (stream)",
              c.readline() == f"OK chat ended {chat_id}")

        # 15u3. CLI streaming (P9b): `sevyn ai chat <id> <msg>`
        #      prints the PART lines as they arrive, then the final
        #      line (the "OK " prefix stripped, as usual).
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok (cli stream)",
              c.readline() == "OK selected muse-ai")
        fake_api.set_scenario([
            resp_sse([{"content": "Hello "},
                      {"content": "CLI."}]),
        ])
        cli_new = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "new"],
            capture_output=True, text=True, env=cli_env, timeout=10)
        check("sevyn ai chat new runs (cli stream)",
              cli_new.returncode == 0 and "chat=chat-" in cli_new.stdout,
              cli_new.stdout)
        chat_id = cli_new.stdout.split("chat=")[1].split()[0]
        cli_turn = subprocess.run(
            [str(sevyn_bin), "ai", "chat", chat_id, "say", "hello"],
            capture_output=True, text=True, env=cli_env, timeout=30)
        turn_lines = cli_turn.stdout.splitlines()
        check("sevyn ai chat turn streams PART lines first",
              turn_lines[:2] == ["PART Hello ", "PART CLI."],
              cli_turn.stdout)
        check("sevyn ai chat turn ends with the final TEXT",
              len(turn_lines) == 3 and
              turn_lines[2] == "backend=muse-ai allowed=0 denied=0 "
                               "failed=0 text=Hello CLI.",
              cli_turn.stdout)
        check("sevyn ai chat turn exits 0 (cli stream)",
              cli_turn.returncode == 0, str(cli_turn.returncode))
        cli_end = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "end", chat_id],
            capture_output=True, text=True, env=cli_env, timeout=10)
        check("sevyn ai chat end <id> runs (cli stream)",
              cli_end.returncode == 0 and
              f"chat ended {chat_id}" in cli_end.stdout,
              cli_end.stdout)

        # 15u4. Build progress (P9d): the scripted §14m build, run
        #      as a CHAT turn — muse-ai reports each loop step as a
        #      PROGRESS line while it happens (files written, bundle
        #      built, installed, then the manifest fields for the
        #      preview), and the daemon forwards them to the socket
        #      client before the final OK line. The same turn over
        #      the CLI prints the PROGRESS lines first, then the
        #      final line. A PROGRESS line is never an action: the
        #      counts are the loop's four, and the final TEXT is the
        #      model's closing prose, not a progress line.
        check("god on (§15u4)", set_god(True))
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok (progress)",
              c.readline() == "OK selected muse-ai")
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "exec",
                              {"args": "app create " + str(ws) +
                               ' --name "Tic Tac Toe"'})]),
            resp_tool_calls([("call_2", "write",
                              {"path": manifest_path,
                               "content": manifest})]),
            resp_tool_calls([("call_3", "write",
                              {"path": index_path,
                               "content": index_a})]),
            resp_tool_calls([("call_4", "write",
                              {"path": index_path,
                               "content": index_b,
                               "append": True})]),
            resp_tool_calls([("call_5", "exec",
                              {"args": "app apply " + str(ws)})]),
            resp_no_tools()])
        if cli_calls.exists():
            cli_calls.unlink()
        c.send("CHAT NEW")
        chat_id = c.readline().split("chat=")[1].strip()
        c.send(f"CHAT {chat_id} build me a tic tac toe app")
        progress = []
        final = None
        for _ in range(32):
            line = c.readline()
            if line.startswith("PROGRESS "):
                progress.append(line)
            else:
                final = line
                break
        check("CHAT build -> PROGRESS lines in loop order",
              progress == [
                  "PROGRESS writing tictactoe manifest.json",
                  "PROGRESS writing tictactoe index.tsx",
                  "PROGRESS writing tictactoe index.tsx",
                  "PROGRESS building tictactoe",
                  "PROGRESS built tictactoe",
                  "PROGRESS installed tictactoe",
                  "PROGRESS appname Tic Tac Toe",
                  "PROGRESS appversion 1.0.0",
                  "PROGRESS appcolor #5B5BD6",
                  "PROGRESS appglyph X",
              ],
              str(progress))
        check("CHAT build -> final OK allowed=5 + TEXT",
              final == "OK backend=muse-ai allowed=5 denied=0 "
                       "failed=0 text=done",
              str(final))
        check("CHAT build wrote the manifest + index",
              (ws / "manifest.json").read_text() == manifest and
              (ws / "index.tsx").read_text() == index)
        check("CHAT build ran app create + app apply via the CLI",
              cli_calls.exists() and
              ("app create " + str(ws)) in cli_calls.read_text() and
              ("app apply " + str(ws)) in cli_calls.read_text(),
              cli_calls.read_text() if cli_calls.exists()
              else "(none)")
        c.send(f"CHAT END {chat_id}")
        check("CHAT END ok (progress)",
              c.readline() == f"OK chat ended {chat_id}")

        # 15u4b. CLI build progress (P9d): the same scripted build
        #      over `sevyn ai chat` — the CLI prints the PROGRESS
        #      lines as they arrive, then the final line.
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "exec",
                              {"args": "app create " + str(ws) +
                               ' --name "Tic Tac Toe"'})]),
            resp_tool_calls([("call_2", "write",
                              {"path": manifest_path,
                               "content": manifest})]),
            resp_tool_calls([("call_3", "write",
                              {"path": index_path,
                               "content": index_a})]),
            resp_tool_calls([("call_4", "write",
                              {"path": index_path,
                               "content": index_b,
                               "append": True})]),
            resp_tool_calls([("call_5", "exec",
                              {"args": "app apply " + str(ws)})]),
            resp_no_tools()])
        if cli_calls.exists():
            cli_calls.unlink()
        cli_new = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "new"],
            capture_output=True, text=True, env=cli_env, timeout=10)
        check("sevyn ai chat new runs (cli progress)",
              cli_new.returncode == 0 and "chat=chat-" in cli_new.stdout,
              cli_new.stdout)
        chat_id = cli_new.stdout.split("chat=")[1].split()[0]
        cli_turn = subprocess.run(
            [str(sevyn_bin), "ai", "chat", chat_id,
             "build", "me", "a", "tic", "tac", "toe", "app"],
            capture_output=True, text=True, env=cli_env, timeout=30)
        turn_lines = cli_turn.stdout.splitlines()
        check("sevyn ai chat build prints PROGRESS first",
              turn_lines[:10] == [
                  "PROGRESS writing tictactoe manifest.json",
                  "PROGRESS writing tictactoe index.tsx",
                  "PROGRESS writing tictactoe index.tsx",
                  "PROGRESS building tictactoe",
                  "PROGRESS built tictactoe",
                  "PROGRESS installed tictactoe",
                  "PROGRESS appname Tic Tac Toe",
                  "PROGRESS appversion 1.0.0",
                  "PROGRESS appcolor #5B5BD6",
                  "PROGRESS appglyph X",
              ],
              cli_turn.stdout)
        check("sevyn ai chat build ends with the final TEXT",
              len(turn_lines) == 11 and
              turn_lines[10] == "backend=muse-ai allowed=5 denied=0 "
                                "failed=0 text=done",
              cli_turn.stdout)
        check("sevyn ai chat build exits 0 (cli progress)",
              cli_turn.returncode == 0, str(cli_turn.returncode))
        cli_end = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "end", chat_id],
            capture_output=True, text=True, env=cli_env, timeout=10)
        check("sevyn ai chat end <id> runs (cli progress)",
              cli_end.returncode == 0 and
              f"chat ended {chat_id}" in cli_end.stdout,
              cli_end.stdout)

        # 15u5. Build failure (P9d): under the standard grant the
        #      first WRITE is denied, and muse-ai reports the step
        #      as failed with the RESULT's own detail — the screen
        #      shows the failure instead of stalling on "writing".
        #      No file is written, no build runs, no install.
        check("god off (§15u5)", set_god(False))
        check("RELOAD to the standard grant (progress fail)",
              set_grant(HERE / "grant.json"))
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok (progress fail)",
              c.readline() == "OK selected muse-ai")
        fake_api.set_scenario([
            resp_tool_calls([("call_1", "write",
                              {"path": manifest_path,
                               "content": manifest})]),
            resp_no_tools()])
        c.send("CHAT NEW")
        chat_id = c.readline().split("chat=")[1].strip()
        c.send(f"CHAT {chat_id} build me a tic tac toe app")
        progress = []
        final = None
        for _ in range(32):
            line = c.readline()
            if line.startswith("PROGRESS "):
                progress.append(line)
            else:
                final = line
                break
        check("denied WRITE -> writing then failed, nothing else",
              progress == [
                  "PROGRESS writing tictactoe manifest.json",
                  "PROGRESS failed DENIED file.write",
              ],
              str(progress))
        check("denied build -> final OK allowed=0 denied=1",
              final == "OK backend=muse-ai allowed=0 denied=1 "
                       "failed=0 text=done",
              str(final))
        c.send(f"CHAT END {chat_id}")
        check("CHAT END ok (progress fail)",
              c.readline() == f"OK chat ended {chat_id}")
        check("RELOAD to the standard grant (after progress fail)",
              set_grant(HERE / "grant.json"))
        check("god off at the end of §15u5", set_god(False))

        # 15v. CLI + control serial: `sevyn ai chat ...` speaks the
        #      same verbs, and CHAT NEW on the control serial logs
        #      the console line the guest check greps.
        c.send("SELECT chat-ai")
        check("SELECT chat-ai ok (cli)",
              c.readline() == "OK selected chat-ai")
        cli_new = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "new"],
            capture_output=True, text=True, env=cli_env, timeout=10)
        check("sevyn ai chat new runs (exit 0, chat=<id>)",
              cli_new.returncode == 0 and
              "chat=chat-" in cli_new.stdout,
              cli_new.stdout)
        chat_id = cli_new.stdout.split("chat=")[1].split()[0]
        cli_turn = subprocess.run(
            [str(sevyn_bin), "ai", "chat", chat_id,
             "list", "the", "installed", "apps"],
            capture_output=True, text=True, env=cli_env, timeout=30)
        check("sevyn ai chat <id> <msg> runs (allowed=1 + TEXT)",
              cli_turn.returncode == 0 and
              "backend=chat-ai allowed=1 denied=0 failed=0" in
              cli_turn.stdout and
              "text=got it - 15 apps listed." in cli_turn.stdout,
              cli_turn.stdout)
        cli_end = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "end", chat_id],
            capture_output=True, text=True, env=cli_env, timeout=10)
        check("sevyn ai chat end <id> runs (exit 0)",
              cli_end.returncode == 0 and
              f"chat ended {chat_id}" in cli_end.stdout,
              cli_end.stdout)
        cli_bare = subprocess.run(
            [str(sevyn_bin), "ai", "chat"], capture_output=True,
            text=True, env=cli_env, timeout=10)
        check("sevyn ai chat (bare) -> usage (non-zero exit)",
              cli_bare.returncode != 0)
        cli_extra = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "new", "extra"],
            capture_output=True, text=True, env=cli_env, timeout=10)
        check("sevyn ai chat new extra -> usage (non-zero exit)",
              cli_extra.returncode != 0)
        # The control serial is a buffered Python file object: the
        # write must be flushed or the daemon never sees it (the
        # earlier ctl writes all flush for the same reason). The
        # wait counts NEW lines — the bare substring pre-exists
        # from the socket NEWs above, so it would return at once.
        new_lines_before = log_text().count("AID CHAT NEW chat=")
        ctl_w.write("CHAT NEW\n")
        ctl_w.flush()
        check("ctl CHAT NEW logs the console line",
              wait_for("ctl CHAT NEW",
                       lambda: log_text().count("AID CHAT NEW chat=") >
                       new_lines_before))
        # The control-serial NEW opened a conversation; end it from
        # the socket so §16 starts with chats=0.
        ctl_id = None
        for log_line in log_text().splitlines():
            if log_line.startswith("AID CHAT NEW chat="):
                ctl_id = log_line.split("chat=")[1].strip()
        check("ctl CHAT NEW id parsed from the log",
              ctl_id is not None and ctl_id.startswith("chat-"),
              str(ctl_id))
        c.send(f"CHAT END {ctl_id}")
        check("ctl-opened conversation ends from the socket",
              c.readline() == f"OK chat ended {ctl_id}")
        c.send("STATUS")
        check("STATUS chats=0 at the end of the CHAT tests",
              "chats=0" in c.readline())
        c.send("SELECT keyword-ai")
        check("SELECT keyword-ai back after the CHAT tests",
              c.readline() == "OK selected keyword-ai")

        # 15w. History persistence (P9c): a turn saves the
        #      conversation to disk (one file per conversation),
        #      CHAT END keeps the file, CHAT LIST shows it, and
        #      CHAT OPEN returns its turns — newest first, with
        #      the final TEXT (never the streamed PARTs). The
        #      disk holds at most 16 conversations: the 17th NEW
        #      evicts the oldest closed file.
        c.send("SELECT chat-ai")
        check("SELECT chat-ai ok (persist)",
              c.readline() == "OK selected chat-ai")
        c.send("CHAT NEW")
        persist_id = c.readline().split("chat=")[1].strip()
        c.send(f"CHAT {persist_id} list the installed apps")
        reply = c.readline()
        check("persist turn -> allowed=1 + TEXT",
              reply ==
              "OK backend=chat-ai allowed=1 denied=0 failed=0 "
              "text=got it - 15 apps listed.",
              reply)
        persist_file = chats_dir / f"{persist_id}.txt"
        check("turn saved to disk (one file per conversation)",
              persist_file.exists(),
              str(sorted(p.name for p in chats_dir.iterdir()))
              if chats_dir.exists() else "(no chats dir)")
        saved = (persist_file.read_text()
                 if persist_file.exists() else "")
        check("saved file: header + user turn + final TEXT",
              saved ==
              f"CHAT {persist_id}\n"
              "U list the installed apps\n"
              "A got it - 15 apps listed.\n",
              saved)
        c.send("CHAT LIST")
        list_lines = []
        for _ in range(32):
            line = c.readline()
            list_lines.append(line)
            if line.startswith("OK chats="):
                break
        check("CHAT LIST shows the saved conversation",
              any(line == f"CHAT {persist_id} 2 list the installed apps"
                  for line in list_lines),
              str(list_lines))
        check("CHAT LIST ends with the OK trailer",
              list_lines and list_lines[-1].startswith("OK chats="),
              str(list_lines))
        c.send(f"CHAT END {persist_id}")
        check("CHAT END ok (persist)",
              c.readline() == f"OK chat ended {persist_id}")
        check("CHAT END keeps the file on disk",
              persist_file.exists())
        c.send("CHAT LIST")
        list_lines = []
        for _ in range(32):
            line = c.readline()
            list_lines.append(line)
            if line.startswith("OK chats="):
                break
        check("CHAT LIST still shows it after END",
              any(line.startswith(f"CHAT {persist_id} ")
                  for line in list_lines),
              str(list_lines))
        c.send(f"CHAT OPEN {persist_id}")
        open_lines = []
        for _ in range(32):
            line = c.readline()
            open_lines.append(line)
            if line.startswith("OK chat="):
                break
        check("CHAT OPEN returns the turns, newest first",
              open_lines[:2] == [
                  "HISTORY assistant got it - 15 apps listed.",
                  "HISTORY user list the installed apps"],
              str(open_lines))
        check("CHAT OPEN ends with turns/shown trailer",
              open_lines and open_lines[-1] ==
              f"OK chat={persist_id} turns=2 shown=2",
              str(open_lines))
        c.send("STATUS")
        check("STATUS chats=1 while the reopened chat is open",
              "chats=1" in c.readline())
        c.send(f"CHAT END {persist_id}")
        check("CHAT END ok (reopened)",
              c.readline() == f"OK chat ended {persist_id}")
        # CLI (P9c): `sevyn ai chat list` / `chat open` print
        # the same lines the socket serves, from the disk path
        # (the chat is ended, so OPEN loads the file).
        cli_list = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "list"],
            capture_output=True, text=True, env=cli_env, timeout=10)
        check("sevyn ai chat list runs (exit 0, CHAT line + trailer)",
              cli_list.returncode == 0 and
              f"CHAT {persist_id} 2 list the installed apps"
              in cli_list.stdout and
              "chats=" in cli_list.stdout,
              cli_list.stdout)
        cli_open = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "open", persist_id],
            capture_output=True, text=True, env=cli_env, timeout=10)
        open_out = cli_open.stdout.splitlines()
        check("sevyn ai chat open runs (HISTORY lines + trailer)",
              cli_open.returncode == 0 and
              open_out[:2] == [
                  "HISTORY assistant got it - 15 apps listed.",
                  "HISTORY user list the installed apps"] and
              open_out[-1] ==
              f"chat={persist_id} turns=2 shown=2",
              cli_open.stdout)
        cli_open_bogus = subprocess.run(
            [str(sevyn_bin), "ai", "chat", "open", "bogus-id"],
            capture_output=True, text=True, env=cli_env, timeout=10)
        check("sevyn ai chat open bogus-id -> non-zero exit",
              cli_open_bogus.returncode != 0)
        # A turn in the reopened conversation continues it: the
        # backend sees the restored history.
        c.send(f"CHAT {persist_id} which ones can play music")
        reply = c.readline()
        check("reopened turn -> allowed=1 + TEXT",
              reply ==
              "OK backend=chat-ai allowed=1 denied=0 failed=0 "
              "text=got it - 15 apps listed.",
              reply)
        payload3 = (chat_payload.read_text()
                    if chat_payload.exists() else "")
        check("reopened turn payload carries the restored history",
              payload3 ==
              "SESSION\n"
              "HISTORY user list the installed apps\n"
              "HISTORY assistant got it - 15 apps listed.\n"
              "which ones can play music\n",
              payload3)
        c.send(f"CHAT END {persist_id}")
        check("CHAT END ok (reopened turn)",
              c.readline() == f"OK chat ended {persist_id}")
        c.send("CHAT OPEN bogus-id")
        check("CHAT OPEN unknown id -> unknown chat",
              c.readline() == "ERR unknown chat bogus-id")
        # Corrupt + stray files never break LIST / OPEN: the bad
        # file is skipped (OPEN reports it unknown), the stray
        # file is ignored.
        (chats_dir / "chat-999.txt").write_text(
            "this is not a conversation\nU nope\n")
        (chats_dir / "notes.txt").write_text("stray file\n")
        c.send("CHAT LIST")
        list_lines = []
        for _ in range(64):
            line = c.readline()
            list_lines.append(line)
            if line.startswith("OK chats="):
                break
        check("CHAT LIST skips the corrupt + stray files",
              not any("chat-999" in line or "notes" in line
                      for line in list_lines),
              str(list_lines))
        c.send("CHAT OPEN chat-999")
        check("CHAT OPEN corrupt file -> unknown chat",
              c.readline() == "ERR unknown chat chat-999")
        (chats_dir / "chat-999.txt").unlink()
        (chats_dir / "notes.txt").unlink()
        # Streaming (P9b) + persistence: the saved file holds
        # the final authoritative TEXT, never the PARTs.
        c.send("SELECT muse-ai")
        check("SELECT muse-ai ok (persist stream)",
              c.readline() == "OK selected muse-ai")
        fake_api.set_scenario([
            resp_sse([{"content": "Hello "},
                      {"content": "streamed"},
                      {"content": " world."}]),
        ])
        c.send("CHAT NEW")
        stream_id = c.readline().split("chat=")[1].strip()
        c.send(f"CHAT {stream_id} say hello")
        parts = []
        final = None
        for _ in range(16):
            line = c.readline()
            if line.startswith("PART "):
                parts.append(line)
            else:
                final = line
                break
        check("streamed turn streams PARTs (persist)",
              parts == ["PART Hello ", "PART streamed", "PART  world."],
              str(parts))
        check("streamed turn final OK carries the whole TEXT",
              final == "OK backend=muse-ai allowed=0 denied=0 failed=0 "
                       "text=Hello streamed world.",
              str(final))
        stream_file = chats_dir / f"{stream_id}.txt"
        stream_saved = (stream_file.read_text()
                        if stream_file.exists() else "")
        check("streamed turn saves the final TEXT, not the PARTs",
              stream_saved ==
              f"CHAT {stream_id}\n"
              "U say hello\n"
              "A Hello streamed world.\n",
              stream_saved)
        c.send(f"CHAT END {stream_id}")
        check("CHAT END ok (stream persist)",
              c.readline() == f"OK chat ended {stream_id}")
        # The 16-file disk cap: 17 saved conversations leave 16
        # files, the oldest closed ones evicted. Each chat is
        # ended after its turn so the in-memory slots stay free.
        c.send("SELECT chat-ai")
        check("SELECT chat-ai ok (cap)",
              c.readline() == "OK selected chat-ai")
        files_before = sorted(p.name for p in chats_dir.glob("*.txt"))
        cap_ids = []
        for i in range(17):
            c.send("CHAT NEW")
            cid = c.readline().split("chat=")[1].strip()
            c.send(f"CHAT {cid} cap question {i}")
            c.readline()
            c.send(f"CHAT END {cid}")
            c.readline()
            cap_ids.append(cid)
        files_after = sorted(p.name for p in chats_dir.glob("*.txt"))
        check("disk holds at most 16 conversations",
              len(files_after) == 16, str(files_after))
        check("newest cap conversation kept",
              f"{cap_ids[-1]}.txt" in files_after, str(files_after))
        check("oldest cap conversation evicted",
              f"{cap_ids[0]}.txt" not in files_after, str(files_after))
        check("all pre-existing conversations evicted first",
              not any(p in files_after for p in files_before),
              str(files_after))
        c.send("SELECT keyword-ai")
        check("SELECT keyword-ai back after the persistence tests",
              c.readline() == "OK selected keyword-ai")
        # §12 (restart) proves the newest cap conversation
        # survives a daemon restart; keep its id for that check.
        persist_chat_id = cap_ids[-1]

        # 16. God mode (P2): the two-step confirm, the marker, the
        #     god grant, the audit log, and the INSTALL / UNINSTALL /
        #     REBOOT executors. §2 already proved STATUS reports
        #     god_mode=off on a fresh start.
        cli_god = {**os.environ,
                   "SEVYN_AI_SOCK": str(sock_path),
                   "SEVYN_AI_GOD_GRANT": str(god_grant),
                   "SEVYN_AI_GOD_MARKER": str(god_marker),
                   "SEVYN_AI_GOD_GRANT_TEMPLATE": str(god_template),
                   "SEVYN_AI_AUDIT_LOG": str(audit_log)}

        # 16b. A bare `god on` refuses (the two-step confirm, D1):
        #      it prints the powers and exits 1, and no marker is
        #      created.
        bare = subprocess.run([str(sevyn_bin), "ai", "god", "on"],
                              capture_output=True, text=True,
                              env=cli_god, timeout=10)
        check("bare `god on` refuses (exit 1, powers printed)",
              bare.returncode != 0 and
              "install and uninstall apps" in bare.stderr,
              bare.stdout + bare.stderr)
        check("bare `god on` created no marker", not god_marker.exists())

        # 16c. `god on --confirm` enables: the marker is written,
        #      the daemon reloads under the 11-permission god grant,
        #      the boot-style line + the audit enable event land.
        on = subprocess.run(
            [str(sevyn_bin), "ai", "god", "on", "--confirm",
             "--via", "cli"],
            capture_output=True, text=True, env=cli_god, timeout=10)
        check("`god on --confirm` succeeds",
              on.returncode == 0, on.stdout + on.stderr)
        marker_json = (json.loads(god_marker.read_text())
                       if god_marker.exists() else {})
        check("marker written (god_mode true, via cli)",
              marker_json.get("god_mode") is True and
              marker_json.get("enabled_by") == "cli",
              god_marker.read_text() if god_marker.exists() else "(none)")
        c.send("STATUS")
        status = c.readline()
        check("STATUS god_mode=on + 11-perm god grant",
              "god_mode=on" in status and
              "app.uninstall" in status and
              "app.install" in status and
              "system.reboot" in status and
              "file.write" in status and
              "system.update" in status, status)
        check("daemon logged god mode active",
              wait_for("god active",
                       lambda: "AID god mode active" in log_text()))
        check("statusd was SET ai.god_mode on (the tray mark)",
              wait_recorded(fake_statusd, "SET ai.god_mode on"))
        check("audit log has the GOD_MODE ON event",
              audit_log.exists() and
              "GOD_MODE ON" in audit_log.read_text(),
              audit_log.read_text() if audit_log.exists() else "(none)")

        # 16d. UNINSTALL runs under god mode (through appd).
        c.send("ASK uninstall files")
        check("ASK uninstall files, god on -> allowed=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=1 denied=0 failed=0")
        check("appd saw UNINSTALL files",
              wait_recorded(fake_appd, "UNINSTALL files"))

        # 16e. INSTALL runs under god mode (through appd).
        c.send("ASK install /tmp/test.sevyn")
        check("ASK install, god on -> allowed=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=1 denied=0 failed=0")
        check("appd saw INSTALL /tmp/test.sevyn",
              wait_recorded(fake_appd, "INSTALL /tmp/test.sevyn"))

        # 16f. The protected-apps guard: UNINSTALL terminal is a
        #      denial, never reaches appd, and is logged distinctly.
        c.send("ASK uninstall terminal")
        check("ASK uninstall terminal -> denied=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=0 denied=1 failed=0")
        check("appd never saw UNINSTALL terminal",
              "UNINSTALL terminal" not in fake_appd.recorded())
        check("protected app denial logged",
              "AID DENIED keyword-ai UNINSTALL terminal (protected app)"
              in log_text())

        # 16g. REBOOT runs under god mode (the existing `sevyn
        #      reboot` path — the fake CLI records the invocation).
        c.send("ASK reboot")
        check("ASK reboot, god on -> allowed=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=1 denied=0 failed=0")
        check("fake CLI saw reboot",
              cli_calls.exists() and
              "reboot" in cli_calls.read_text(),
              cli_calls.read_text() if cli_calls.exists() else "(none)")

        # 16h. The audit log records the god-mode actions, and
        #      `sevyn ai audit` prints them.
        audit_text = audit_log.read_text()
        check("audit log records the god-mode actions",
              "UNINSTALL files" in audit_text and
              "INSTALL /tmp/test.sevyn" in audit_text and
              "REBOOT" in audit_text and
              "UNINSTALL terminal" in audit_text, audit_text)
        audit_cli = subprocess.run([str(sevyn_bin), "ai", "audit"],
                                   capture_output=True, text=True,
                                   env=cli_god, timeout=10)
        check("`sevyn ai audit` prints the log (exit 0)",
              audit_cli.returncode == 0 and
              "UNINSTALL files" in audit_cli.stdout,
              audit_cli.stdout + audit_cli.stderr)

        # 16i. `god off` revokes: the marker is deleted, the daemon
        #      reloads under the standard grant, and UNINSTALL is
        #      denied again.
        off = subprocess.run([str(sevyn_bin), "ai", "god", "off"],
                             capture_output=True, text=True,
                             env=cli_god, timeout=10)
        check("`god off` succeeds",
              off.returncode == 0, off.stdout + off.stderr)
        check("marker removed by `god off`", not god_marker.exists())
        c.send("STATUS")
        status = c.readline()
        check("STATUS god_mode=off + standard grant again",
              "god_mode=off" in status and
              "app.uninstall" not in status, status)
        check("daemon logged god mode off",
              wait_for("god off",
                       lambda: "AID god mode off" in log_text()))
        check("statusd was SET ai.god_mode off",
              wait_recorded(fake_statusd, "SET ai.god_mode off"))
        check("audit log has the GOD_MODE OFF event",
              "GOD_MODE OFF" in audit_log.read_text())
        c.send("ASK uninstall files")
        check("ASK uninstall files, god off -> denied=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=0 denied=1 failed=0")

        # 16j. Marker present + corrupt god grant: RELOAD falls back
        #      to the standard grant and logs it — god mode does not
        #      come on from a grant the daemon cannot parse.
        god_marker.write_text(
            '{"god_mode": true, "enabled_at": "2026-11-25T00:00:00Z", '
            '"enabled_by": "cli"}')
        god_grant.write_text('{"permissions": "not-an-array"}')
        c.send("RELOAD")
        check("RELOAD with corrupt god grant -> OK",
              c.readline().startswith("OK grant reloaded"))
        c.send("STATUS")
        status = c.readline()
        check("corrupt god grant falls back to standard (god_mode=off)",
              "god_mode=off" in status and
              "app.uninstall" not in status, status)
        check("invalid god grant logged",
              "AID god grant invalid, standard grant in force"
              in log_text())

        # Leave god mode ON at the end of §16: the §12 restart below
        # proves the marker survives a daemon restart (the CLI
        # re-copies the template over the corrupt god grant).
        on2 = subprocess.run(
            [str(sevyn_bin), "ai", "god", "on", "--confirm",
             "--via", "cli"],
            capture_output=True, text=True, env=cli_god, timeout=10)
        check("re-enable god mode for the restart proof",
              on2.returncode == 0, on2.stdout + on2.stderr)
        c.send("STATUS")
        check("STATUS god_mode=on before the restart",
              "god_mode=on" in c.readline())

        # 16k. Audit fail-closed: a second daemon whose audit log
        #      sits under a path whose parent is a file can never
        #      write the log, so its actions are refused, not run
        #      unlogged.
        not_a_dir = tmp / "not-a-dir"
        not_a_dir.write_text("a file, not a directory\n")
        fc_sock = tmp / "fc.sock"
        fc_ctl = tmp / "fc-ctl"
        os.mkfifo(fc_ctl)
        fc_selected = tmp / "fc-selected.json"
        # Pin the fixture backend: the compiled default is now
        # gemini-ai, and this section drives keyword-ai actions.
        fc_selected.write_text("keyword-ai\n")
        fc_log = open(tmp / "aid-fc.log", "w")
        fc_env = {**env,
                  "SEVYN_AI_SOCK": str(fc_sock),
                  "SEVYN_AI_CTL": str(fc_ctl),
                  "SEVYN_AI_SELECTED": str(fc_selected),
                  "SEVYN_AI_AUDIT_LOG": str(not_a_dir / "ai-audit.log")}
        fc = subprocess.Popen([str(aid_bin)], env=fc_env,
                              stdout=fc_log, stderr=subprocess.STDOUT)
        try:
            def fc_log_text():
                fc_log.flush()
                return (tmp / "aid-fc.log").read_text(errors="replace")

            check("fail-closed daemon starts (god mode on from marker)",
                  wait_for("fc ready",
                           lambda: "AID ready" in fc_log_text()))
            launches_before = len(
                [line for line in fake_appd.recorded()
                 if line.startswith("LAUNCH ")])
            fc_c = SockClient(str(fc_sock))
            fc_c.send("ASK launch files")
            check("ASK with unwritable audit log -> failed=1",
                  fc_c.readline() ==
                  "OK backend=keyword-ai allowed=0 denied=0 failed=1")
            fc_c.close()
            check("appd never saw the refused LAUNCH",
                  len([line for line in fake_appd.recorded()
                       if line.startswith("LAUNCH ")]) == launches_before)
            check("audit failure logged",
                  "AID AUDIT FAIL keyword-ai LAUNCH files" in fc_log_text())
        finally:
            fc.send_signal(signal.SIGTERM)
            try:
                fc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                fc.kill()
                fc.wait()
            fc_log.close()

        ctl_w.close()
        c.close()
    finally:
        aid.send_signal(signal.SIGTERM)
        try:
            aid.wait(timeout=5)
        except subprocess.TimeoutExpired:
            aid.kill()
            aid.wait()
        aid_log.close()

    check("aid exits 0 on SIGTERM", aid.returncode == 0,
          f"rc={aid.returncode}")
    check("socket file removed on exit", not sock_path.exists())

    # 12. Persistence across restart: the selection made in step 8
    #     (planner-ai) was overwritten by the ctl SELECT in step 11, so
    #     restart and confirm keyword-ai is the persisted choice.
    aid_log2 = open(tmp / "aid2.log", "w")
    aid2 = subprocess.Popen([str(aid_bin)], env=env, stdout=aid_log2,
                            stderr=subprocess.STDOUT)
    try:
        def log2():
            aid_log2.flush()
            return (tmp / "aid2.log").read_text(errors="replace")

        check("restart keeps persisted selection (keyword-ai)", wait_for(
            "restart ready",
            lambda: "selected=keyword-ai" in log2()))
        # P2: god mode was left ON at the end of §16, so the marker
        # survives the restart — the daemon starts under the god
        # grant and logs it, never silently.
        check("restart logs god mode active (marker survives)",
              wait_for("god active on restart",
                       lambda: "AID god mode active" in log2()))
        check("restart socket exists", wait_for(
            "aid2 socket", lambda: sock_path.exists()))
        c2 = SockClient(str(sock_path))
        c2.send("STATUS")
        check("restart STATUS god_mode=on",
              "god_mode=on" in c2.readline())
        # P9c: the persisted conversations survive the restart
        # too — the §15w cap test's newest conversation is still
        # listed, and reopening it returns its turns.
        c2.send("CHAT LIST")
        restart_list = []
        for _ in range(32):
            line = c2.readline()
            restart_list.append(line)
            if line.startswith("OK chats="):
                break
        check("restart CHAT LIST still shows the saved conversation",
              any(line == f"CHAT {persist_chat_id} 2 cap question 16"
                  for line in restart_list),
              str(restart_list))
        c2.send(f"CHAT OPEN {persist_chat_id}")
        restart_open = []
        for _ in range(32):
            line = c2.readline()
            restart_open.append(line)
            if line.startswith("OK chat="):
                break
        check("restart CHAT OPEN returns the saved turns",
              restart_open[:2] == [
                  "HISTORY assistant got it - 15 apps listed.",
                  "HISTORY user cap question 16"] and
              restart_open[-1] ==
              f"OK chat={persist_chat_id} turns=2 shown=2",
              str(restart_open))
        c2.close()
    finally:
        aid2.send_signal(signal.SIGTERM)
        try:
            aid2.wait(timeout=5)
        except subprocess.TimeoutExpired:
            aid2.kill()
            aid2.wait()
        aid_log2.close()
    check("second aid exits 0 on SIGTERM", aid2.returncode == 0,
          f"rc={aid2.returncode}")

    # 12b. Stale persisted selection: a config naming a removed
    #      backend (echo-ai, removed 2026-12-11) must fall back to
    #      the default provider and heal the file, never wedge.
    selected_path.write_text("echo-ai\n")
    aid3_log = open(tmp / "aid3.log", "w")
    aid3 = subprocess.Popen([str(aid_bin)], env=env, stdout=aid3_log,
                            stderr=subprocess.STDOUT)
    try:
        def log3():
            aid3_log.flush()
            return (tmp / "aid3.log").read_text(errors="replace")

        check("stale selection falls back to gemini-ai", wait_for(
            "stale fallback",
            lambda: "AID selected backend echo-ai not found; "
                    "using gemini-ai" in log3()))
        check("stale restart ready line selects gemini-ai", wait_for(
            "stale ready",
            lambda: "selected=gemini-ai" in log3()))
        check("stale selection file healed to gemini-ai",
              selected_path.read_text().strip() == "gemini-ai")
        check("stale restart socket exists", wait_for(
            "aid3 socket", lambda: sock_path.exists()))
        c3 = SockClient(str(sock_path))
        c3.send("LIST")
        check("stale LIST selects gemini-ai, no echo/plan offered",
              c3.readline() ==
              "OK selected=gemini-ai backends=chat-ai,chatty-ai,gemini-ai,greedy-session-ai,keyword-ai,muse-ai,one-action-ai,openai-ai,planner-ai,session-ai,slow-ai,slow-session-ai")
        c3.close()
    finally:
        aid3.send_signal(signal.SIGTERM)
        try:
            aid3.wait(timeout=5)
        except subprocess.TimeoutExpired:
            aid3.kill()
            aid3.wait()
        aid3_log.close()
    check("third aid exits 0 on SIGTERM", aid3.returncode == 0,
          f"rc={aid3.returncode}")

    # 13. Bad grant: fail-closed — the daemon refuses to start.
    #     P2: the marker is still present (god mode was left on at
    #     the end of §16), so this also proves a bad standard grant
    #     refuses to start even with god mode on — god mode does not
    #     rescue a broken standard grant.
    check("marker still present for the bad-grant run (god mode on)",
          god_marker.exists())
    bad_grant = tmp / "bad-grant.json"
    bad_grant.write_text('{"permissions": "not-an-array"}')
    bad_env = {**env, "SEVYN_AI_GRANT": str(bad_grant),
               "SEVYN_AI_SOCK": str(tmp / "bad.sock")}
    bad = subprocess.run([str(aid_bin)], env=bad_env,
                         capture_output=True, text=True, timeout=10)
    check("bad grant -> non-zero exit (fail-closed)",
          bad.returncode != 0, f"rc={bad.returncode}")
    check("bad grant logged",
          "AID fatal" in bad.stderr)

    fake_appd.close()
    fake_statusd.close()
    fake_api.stop()
    fake_gemini.stop()

    # 17. Relay 1a: `sevyn tailscale status` (read-only) + the
    #     first_up_iface tailscale0 exclusion. The CLI shells out
    #     to the staged `tailscale` binary, so the test fakes that
    #     binary on PATH (canned output per scenario) and drives
    #     the real `sevyn` build.
    fake_ts_dir = tmp / "fake-tailscale"
    fake_ts_dir.mkdir()
    fake_ts = fake_ts_dir / "tailscale"
    fake_ts.write_text(
        "#!/bin/sh\n"
        "# 1b: up/down/logout are driven by their own scenario vars\n"
        "# (default: success). The interactive `up` prints the auth\n"
        "# URL, then sleeps — the CLI streams it to the auth-URL\n"
        "# file while the join waits, so the test can observe the\n"
        "# file mid-join.\n"
        "case \"$1\" in\n"
        "  up)\n"
        "    case \"$TAILSCALE_FAKE_UP\" in\n"
        "      fail)\n"
        "        echo \"error: login failed\" >&2\n"
        "        exit 1;;\n"
        "      auth-url)\n"
        "        echo \"To authenticate, visit:\"\n"
        "        echo \"\"\n"
        "        echo \"        https://headscale.example.com/auth/TESTKEY123\"\n"
        "        echo \"\"\n"
        "        echo \"Success.\"\n"
        "        sleep 2\n"
        "        exit 0;;\n"
        "      *)\n"
        "        exit 0;;\n"
        "    esac;;\n"
        "  down)\n"
        "    case \"$TAILSCALE_FAKE_DOWN\" in\n"
        "      fail)\n"
        "        echo \"error: no daemon\" >&2\n"
        "        exit 1;;\n"
        "      *)\n"
        "        exit 0;;\n"
        "    esac;;\n"
        "  logout)\n"
        "    case \"$TAILSCALE_FAKE_LOGOUT\" in\n"
        "      fail)\n"
        "        echo \"error: logout failed\" >&2\n"
        "        exit 1;;\n"
        "      *)\n"
        "        exit 0;;\n"
        "    esac;;\n"
        "  status)\n"
        "    case \"$TAILSCALE_FAKE_SCENARIO\" in\n"
        "      logged-out)\n"
        "        echo \"Logged out.\"\n"
        "        echo \"Log in at: https://login.tailscale.com/a/test\"\n"
        "        exit 0;;\n"
        "      running)\n"
        "        echo \"# Health check:\"\n"
        "        echo \"#     - warning example, skipped by the parser\"\n"
        "        echo \"100.64.0.5 sevynos-gf65 kevon@ linux -\"\n"
        "        echo \"100.64.0.6 muse kevon@ linux active; direct "
        "10.0.2.2:41641, tx 123 rx 456\"\n"
        "        echo \"100.64.0.7 phone kevon@ iOS idle\"\n"
        "        exit 0;;\n"
        "      stopped)\n"
        "        echo \"Tailscale is stopped.\"\n"
        "        exit 1;;\n"
        "      garbage)\n"
        "        echo \"hello world\"\n"
        "        exit 0;;\n"
        "    esac;;\n"
        "esac\n"
        "echo \"unknown scenario\" >&2\n"
        "exit 2\n")
    fake_ts.chmod(0o755)
    empty_path = tmp / "empty-path"
    empty_path.mkdir()

    def tailscale_status(scenario=None, with_fake=True):
        env = {**os.environ}
        if with_fake:
            env["PATH"] = f"{fake_ts_dir}:{os.environ['PATH']}"
        else:
            # No `tailscale` anywhere on PATH (an empty dir, not
            # a scrubbed system PATH — a system install must not
            # leak in): the verb must report "not installed".
            env["PATH"] = str(empty_path)
        if scenario is not None:
            env["TAILSCALE_FAKE_SCENARIO"] = scenario
        return subprocess.run(
            [str(sevyn_bin), "tailscale", "status"],
            capture_output=True, text=True, env=env, timeout=10)

    out = tailscale_status("logged-out")
    check("tailscale status (logged out) -> 'not logged in', exit 0",
          out.returncode == 0 and
          "status: not logged in" in out.stdout, out.stdout + out.stderr)
    out = tailscale_status("running")
    check("tailscale status (running) -> tailnet + peers + dns",
          out.returncode == 0 and
          "status: running" in out.stdout and
          "tailnet: 100.64.0.5" in out.stdout and
          "hostname: sevynos-gf65" in out.stdout and
          "peers: 2" in out.stdout and
          "peer: 100.64.0.6 muse" in out.stdout and
          "peer: 100.64.0.7 phone" in out.stdout and
          "dns: " in out.stdout,
          out.stdout + out.stderr)
    out = tailscale_status("stopped")
    check("tailscale status (stopped) -> 'stopped', exit 0",
          out.returncode == 0 and
          "status: stopped" in out.stdout, out.stdout + out.stderr)
    out = tailscale_status("garbage")
    check("tailscale status (garbage output) -> exit 1",
          out.returncode != 0 and
          "unexpected tailscale status output" in out.stderr,
          out.stdout + out.stderr)
    out = tailscale_status(with_fake=False)
    check("tailscale status (binary missing) -> exit 1, 'not installed'",
          out.returncode != 0 and
          "tailscale not installed" in out.stderr,
          out.stdout + out.stderr)
    bogus = subprocess.run(
        [str(sevyn_bin), "tailscale", "up"], capture_output=True,
        text=True, timeout=10)
    check("sevyn tailscale up (no --login-server) -> usage",
          bogus.returncode != 0)

    # 17b. first_up_iface skips tailscale* interfaces: in a user
    #      namespace (no privilege needed — unshare -rn), create a
    #      tailscale0 veth FIRST (lowest ifindex, so getifaddrs
    #      returns it first) with a 100.x address, then eth0 with
    #      a 10.x address, both up. The namespace's interfaces are
    #      invisible to the host's /sys, so operstate comes from a
    #      fake tree via SEVYN_SYS_CLASS_NET (the test hook in
    #      first_up_iface). `net status` must still report eth0 —
    #      and with tailscale0 as the only up interface, "none".
    #      Skips (never fails) when unshare/ip is unavailable or
    #      the namespace setup itself fails.
    if shutil.which("unshare") and shutil.which("ip"):
        fake_sys = tmp / "fakesys"
        (fake_sys / "tailscale0").mkdir(parents=True)
        (fake_sys / "eth0").mkdir(parents=True)
        (fake_sys / "tailscale0" / "operstate").write_text("up\n")
        (fake_sys / "eth0" / "operstate").write_text("up\n")

        def ns_script(name, ifaces):
            p = tmp / name
            lines = ["#!/bin/sh"]
            for iface, peer, addr in ifaces:
                lines.append(
                    f"ip link add {iface} type veth peer name {peer} "
                    "|| exit 1")
                lines.append(f"ip link set {peer} up || exit 1")
                lines.append(f"ip addr add {addr} dev {iface} || exit 1")
                lines.append(f"ip link set {iface} up || exit 1")
            lines.append(
                f"SEVYN_SYS_CLASS_NET={fake_sys} {sevyn_bin} net status")
            p.write_text("\n".join(lines) + "\n")
            p.chmod(0o755)
            return p

        both = subprocess.run(
            ["unshare", "-rn", str(ns_script(
                "ns-both.sh",
                [("tailscale0", "tspeer", "100.64.0.99/32"),
                 ("eth0", "ethpeer", "10.0.2.15/24")]))],
            capture_output=True, text=True, timeout=15)
        if both.returncode != 0 or "interface:" not in both.stdout:
            print("  skip: first_up_iface namespace probe "
                  "(unshare/ip unavailable here)")
            print(f"        rc={both.returncode} out={both.stdout!r} "
                  f"err={both.stderr!r}")
        else:
            check("net status skips tailscale0, reports eth0",
                  "interface: eth0" in both.stdout and
                  "address: 10.0.2.15" in both.stdout, both.stdout)
            only = subprocess.run(
                ["unshare", "-rn", str(ns_script(
                    "ns-only.sh",
                    [("tailscale0", "tspeer", "100.64.0.99/32")]))],
                capture_output=True, text=True, timeout=15)
            check("net status with only tailscale0 up -> interface: none",
                  "interface: none" in only.stdout, only.stdout)
    else:
        print("  skip: first_up_iface namespace probe (no unshare/ip)")

    # 17c. Host-side tailscaled smoke (optional): if a real
    #      tailscaled binary is on PATH, prove it starts in
    #      userspace-networking mode (no TUN, no routes, no
    #      resolv.conf changes — no hardware, no network) and its
    #      socket appears. Absent in the sandbox and in CI, so
    #      this skips there; the guest check is the real proof.
    tsd = shutil.which("tailscaled")
    if tsd is None:
        print("  skip: tailscaled userspace smoke (no tailscaled on PATH)")
    else:
        ts_state = tmp / "ts-state"
        ts_state.mkdir()
        ts_sock = tmp / "ts.sock"
        proc = subprocess.Popen(
            [tsd, "--tun=userspace-networking",
             f"--statedir={ts_state}", f"--socket={ts_sock}"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            up = wait_for("tailscaled socket",
                          lambda: ts_sock.exists(), timeout=10)
            check("tailscaled userspace-networking starts (socket appears)",
                  up)
            ver = subprocess.run([tsd, "--version"], capture_output=True,
                                 text=True, timeout=10)
            check("tailscaled --version runs",
                  ver.returncode == 0 and ver.stdout.strip() != "",
                  ver.stdout + ver.stderr)
        finally:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    # 18. Relay 1b: `sevyn tailscale up/down/revoke`, the /data
    #     marker (R6), the statusd ai.relay mark, and the pending
    #     auth-URL file. The fake statusd was closed before §17,
    #     so §18 starts a fresh one on its own socket.
    relay_status_sock = tmp / "relay-status.sock"
    relay_statusd = FakeDaemon(str(relay_status_sock), statusd_handler)
    relay_statusd.start()
    relay_marker = tmp / "relay.json"
    relay_auth_url = tmp / "relay-auth-url"

    def relay_env(up=None, down=None, logout=None):
        env = {**os.environ,
               "PATH": f"{fake_ts_dir}:{os.environ['PATH']}",
               "SEVYN_AI_RELAY_MARKER": str(relay_marker),
               "SEVYN_AI_RELAY_AUTH_URL": str(relay_auth_url),
               "SEVYN_STATUS_SOCK": str(relay_status_sock)}
        if up is not None:
            env["TAILSCALE_FAKE_UP"] = up
        if down is not None:
            env["TAILSCALE_FAKE_DOWN"] = down
        if logout is not None:
            env["TAILSCALE_FAKE_LOGOUT"] = logout
        return env

    def relay_run(args, env):
        return subprocess.run(
            [str(sevyn_bin), "tailscale"] + args,
            capture_output=True, text=True, env=env, timeout=15)

    login = "https://headscale.example.com"

    # 18a. A bare `up` refuses (the two-step confirm): it prints
    #      what joining exposes and exits 1, and no marker is
    #      created.
    out = relay_run(["up", "--login-server", login], relay_env())
    check("bare `tailscale up` refuses (exit 1, exposure printed)",
          out.returncode != 0 and
          "any node the tailnet ACL allows" in out.stderr,
          out.stdout + out.stderr)
    check("bare `up` created no marker", not relay_marker.exists())

    # 18b. `up` without a login server, and with a non-http(s)
    #      server, are usage errors.
    out = relay_run(["up", "--authkey", "hskey-test", "--confirm"],
                    relay_env())
    check("`up` without --login-server -> usage",
          out.returncode != 0)
    out = relay_run(["up", "--login-server", "headscale.example.com",
                     "--authkey", "hskey-test", "--confirm"], relay_env())
    check("`up` with a non-URL login server -> exit 1",
          out.returncode != 0 and
          "--login-server must be an http(s) URL" in out.stderr,
          out.stdout + out.stderr)

    # 18c. `up --authkey --confirm` joins: the marker is written
    #      (login server + via), and `status` reports relay: enabled
    #      + the login server. Phase 2 moved ai.relay ownership:
    #      joining the tailnet no longer SETs ai.relay — that key is
    #      the relay SESSION state (daemon + `ai relay` own it), so
    #      the join must leave the statusd log untouched.
    out = relay_run(["up", "--login-server", login,
                     "--authkey", "hskey-test", "--confirm", "--via",
                     "cli"], relay_env())
    check("`up --authkey --confirm` succeeds",
          out.returncode == 0 and "Joined the tailnet." in out.stdout,
          out.stdout + out.stderr)
    marker_json = (json.loads(relay_marker.read_text())
                   if relay_marker.exists() else {})
    check("relay marker written (login server + via cli)",
          marker_json.get("relay") is True and
          marker_json.get("login_server") == login and
          marker_json.get("enabled_by") == "cli",
          relay_marker.read_text() if relay_marker.exists()
          else "(none)")
    check("`up` SETs no ai.relay (ownership moved to daemon + ai relay)",
          wait_no_recorded(relay_statusd, "SET ai.relay"))
    out = relay_run(["status"], {**relay_env(),
                                 "TAILSCALE_FAKE_SCENARIO": "running"})
    check("status after join -> relay: enabled + login_server",
          out.returncode == 0 and
          "relay: enabled" in out.stdout and
          f"login_server: {login}" in out.stdout,
          out.stdout + out.stderr)
    # The marker is the intent, not the live state: it survives a
    # logged-out daemon.
    out = relay_run(["status"], {**relay_env(),
                                 "TAILSCALE_FAKE_SCENARIO": "logged-out"})
    check("status (logged out, marker present) -> relay: enabled",
          out.returncode == 0 and
          "status: not logged in" in out.stdout and
          "relay: enabled" in out.stdout,
          out.stdout + out.stderr)

    # 18d. `up` with a failing login: exit 1, no marker.
    relay_marker.unlink()
    out = relay_run(["up", "--login-server", login,
                     "--authkey", "hskey-bad", "--confirm"],
                    relay_env(up="fail"))
    check("`up` with a failing login -> exit 1, no marker",
          out.returncode != 0 and not relay_marker.exists(),
          out.stdout + out.stderr)

    # 18e. `up --file`: the key is read from the file (which the
    #      CLI unlinks at once) and the join succeeds.
    key_file = tmp / "relay-key.txt"
    key_file.write_text("hskey-from-file\n")
    out = relay_run(["up", "--login-server", login,
                     "--file", str(key_file), "--confirm"],
                    relay_env())
    check("`up --file` succeeds and unlinks the key file",
          out.returncode == 0 and not key_file.exists(),
          out.stdout + out.stderr)
    check("marker written after --file join", relay_marker.exists())

    # 18f. Interactive login: `up` without an authkey prints the
    #      auth URL and waits; the URL lands in the auth-URL file
    #      while the join is still waiting, and the file is gone
    #      once the join completes.
    relay_marker.unlink()
    proc = subprocess.Popen(
        [str(sevyn_bin), "tailscale", "up", "--login-server", login,
         "--confirm"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        env=relay_env(up="auth-url"))
    try:
        seen = wait_for("auth-URL file while joining",
                        lambda: relay_auth_url.exists(), timeout=10)
        check("auth-URL file appears mid-join",
              seen and "https://headscale.example.com/auth/TESTKEY123"
              in relay_auth_url.read_text(),
              relay_auth_url.read_text() if relay_auth_url.exists()
              else "(none)")
        rc = proc.wait(timeout=15)
        check("interactive `up` succeeds after approval",
              rc == 0)
        check("auth-URL file removed after the join",
              not relay_auth_url.exists())
        check("marker written after the interactive join",
              relay_marker.exists())
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()

    # 18g. `down` leaves: the marker is removed, and `status`
    #      reports relay: disabled. Leaving the tailnet ends the
    #      transport only — it no longer SETs ai.relay (Phase 2
    #      ownership: the daemon + `ai relay` own that key).
    out = relay_run(["down"], relay_env())
    check("`down` succeeds",
          out.returncode == 0 and "Left the tailnet." in out.stdout,
          out.stdout + out.stderr)
    check("marker removed by `down`", not relay_marker.exists())
    check("`down` SETs no ai.relay (ownership moved to daemon + ai relay)",
          wait_no_recorded(relay_statusd, "SET ai.relay"))
    out = relay_run(["status"], {**relay_env(),
                                 "TAILSCALE_FAKE_SCENARIO": "logged-out"})
    check("status after down -> relay: disabled",
          out.returncode == 0 and
          "relay: disabled" in out.stdout,
          out.stdout + out.stderr)

    # 18h. `down` with a dead daemon (the kill switch): the
    #      disconnect fails, but the marker is still removed and
    #      the verb succeeds — the device must not re-join at boot.
    relay_marker.write_text(
        '{"relay": true, "login_server": "%s", '
        '"joined_at": "2026-11-25T00:00:00Z", '
        '"enabled_by": "cli"}\n' % login)
    out = relay_run(["down"], relay_env(down="fail"))
    check("`down` with a dead daemon still removes the marker",
          out.returncode == 0 and not relay_marker.exists(),
          out.stdout + out.stderr)

    # 18i. `revoke` needs --confirm; with it, the node is
    #      forgotten and the marker is removed. (Phase 2: revoke no
    #      longer SETs ai.relay — the daemon + `ai relay` own it.)
    relay_marker.write_text(
        '{"relay": true, "login_server": "%s", '
        '"joined_at": "2026-11-25T00:00:00Z", '
        '"enabled_by": "cli"}\n' % login)
    out = relay_run(["revoke"], relay_env())
    check("bare `revoke` refuses (exit 1, marker kept)",
          out.returncode != 0 and relay_marker.exists(),
          out.stdout + out.stderr)
    out = relay_run(["revoke", "--confirm"], relay_env())
    check("`revoke --confirm` succeeds and removes the marker",
          out.returncode == 0 and
          "Tailnet revoked." in out.stdout and
          not relay_marker.exists(),
          out.stdout + out.stderr)

    # 18j. `revoke --confirm` with a failing logout is strict:
    #      exit 1, the marker stays (no half-forgotten node).
    relay_marker.write_text(
        '{"relay": true, "login_server": "%s", '
        '"joined_at": "2026-11-25T00:00:00Z", '
        '"enabled_by": "cli"}\n' % login)
    out = relay_run(["revoke", "--confirm"], relay_env(logout="fail"))
    check("`revoke --confirm` with a failing logout keeps the marker",
          out.returncode != 0 and relay_marker.exists(),
          out.stdout + out.stderr)

    relay_statusd.close()

    # 19. Relay Phase 2: `sevyn ai relay on|off|status|revoke|pair`
    #     and the daemon's via=relay marking. No tailnet, no network:
    #     `on` binds loopback (--bind 127.0.0.1), the agent is a sleep
    #     stand-in, and the relay client is a small C binary NAMED
    #     sevyn-relay — the daemon detects the relay by the peer
    #     exe basename (SO_PEERCRED + /proc/<pid>/exe) — driving
    #     SESSIONs against a second daemon instance booted with the
    #     agent marker present.
    import base64
    import hashlib

    s19 = tmp / "s19"
    s19.mkdir()
    r_key = s19 / "relay-key"
    r_key_pub = s19 / "relay-key.pub"
    r_peer_pub = s19 / "relay-peer.pub"
    r_pending = s19 / "relay-pending.json"
    r_marker = s19 / "relay-agent.json"
    r_pidfile = s19 / "sevyn-relay.pid"
    r_audit = s19 / "ai-audit.log"
    r_screen = s19 / "relay-screen.json"
    s19_sock = s19 / "aid.sock"
    s19_ctl = s19 / "ctl"
    os.mkfifo(s19_ctl)
    s19_status_sock = s19 / "status.sock"
    s19_appd_sock = s19 / "appd.sock"
    s19_statusd = FakeDaemon(str(s19_status_sock), statusd_handler)
    s19_appd = FakeDaemon(str(s19_appd_sock), appd_handler)
    s19_statusd.start()
    s19_appd.start()

    # The sleep stand-in agent: it behaves like the real agent
    # (which writes its own pidfile — main.rs:162 — the CLI only
    # reads it), then stays alive until SIGTERM (the `off` kill
    # switch). The CLI passes --bind/--port only, so the pidfile
    # path comes from the inherited SEVYN_RELAY_PIDFILE env, the
    # same override the CLI reads.
    sleep_agent = s19 / "sleep-agent"
    sleep_agent.write_text(
        "#!/bin/sh\n"
        "echo $$ > \"$SEVYN_RELAY_PIDFILE\"\n"
        "sleep 60\n")
    sleep_agent.chmod(0o755)

    def r_env(agent=None):
        env = {**os.environ,
               "PATH": f"{fake_ts_dir}:{os.environ['PATH']}",
               "TAILSCALE_FAKE_SCENARIO": "logged-out",
               "SEVYN_AI_SOCK": str(s19_sock),
               "SEVYN_STATUS_SOCK": str(s19_status_sock),
               "SEVYN_AI_RELAY_AGENT_MARKER": str(r_marker),
               "SEVYN_AI_RELAY_KEY": str(r_key),
               "SEVYN_AI_RELAY_KEY_PUB": str(r_key_pub),
               "SEVYN_AI_RELAY_PEER_PUB": str(r_peer_pub),
               "SEVYN_AI_RELAY_PENDING": str(r_pending),
               "SEVYN_AI_RELAY_SCREEN_STATE": str(r_screen),
               "SEVYN_RELAY_PIDFILE": str(r_pidfile)}
        if agent is not None:
            env["SEVYN_RELAY_AGENT_BIN"] = str(agent)
        return env

    def r_cli(args, env):
        return subprocess.run(
            [str(sevyn_bin), "ai", "relay"] + args,
            capture_output=True, text=True, env=env, timeout=15)

    def agent_pid_from_status(out):
        for line in out.splitlines():
            if line.startswith("agent: running (pid ") and \
                    line.endswith(")"):
                try:
                    return int(line[len("agent: running (pid "):-1])
                except ValueError:
                    return None
        return None

    def pid_alive(pid):
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True

    # 19a. Bare `on` / `revoke` refuse (two-step confirm, D1
    #      style); `pair` with nothing pending refuses; an unknown
    #      action is a usage error. Nothing is created.
    out = r_cli(["on"], r_env())
    check("bare `ai relay on` refuses (exit 1, exposure printed)",
          out.returncode != 0 and
          "To enable the relay agent, run: sevyn ai relay on --confirm"
          in out.stderr, out.stdout + out.stderr)
    out = r_cli(["revoke"], r_env())
    check("bare `ai relay revoke` refuses (exit 1)",
          out.returncode != 0 and
          "sevyn ai relay revoke --confirm" in out.stderr,
          out.stdout + out.stderr)
    out = r_cli(["pair"], r_env())
    check("`ai relay pair` with nothing pending refuses",
          out.returncode != 0 and "nothing to pair" in out.stderr,
          out.stdout + out.stderr)
    out = r_cli(["frobnicate"], r_env())
    check("unknown `ai relay` action -> usage, exit 1",
          out.returncode != 0)
    check("bare verbs created no keypair or marker",
          not r_key.exists() and not r_marker.exists())

    # 19b. `on --confirm --bind 127.0.0.1` with the sleep stand-in:
    #      keypair (seed 32 bytes 0600, pub 32 bytes 0644), marker
    #      (relay_agent true, enabled_by cli), status shows the
    #      fingerprint + unpaired + the live agent pid. The daemon
    #      is not up yet, so status reports it unreachable and
    #      still exits 0. A second `on` is already-on, exit 0.
    out = r_cli(["on", "--confirm", "--bind", "127.0.0.1"],
                r_env(agent=sleep_agent))
    check("`on --confirm --bind` succeeds on port 17893",
          out.returncode == 0 and
          "listening on 127.0.0.1:17893" in out.stdout and
          "Waiting for the cloud agent to pair" in out.stdout,
          out.stdout + out.stderr)
    check("keypair created (seed 32B 0600, pub 32B 0644)",
          r_key.exists() and len(r_key.read_bytes()) == 32 and
          (r_key.stat().st_mode & 0o777) == 0o600 and
          r_key_pub.exists() and len(r_key_pub.read_bytes()) == 32 and
          (r_key_pub.stat().st_mode & 0o777) == 0o644)
    marker_json = json.loads(r_marker.read_text()) \
        if r_marker.exists() else {}
    check("agent marker written (relay_agent true, enabled_by cli)",
          marker_json.get("relay_agent") is True and
          marker_json.get("enabled_by") == "cli",
          r_marker.read_text() if r_marker.exists() else "(none)")
    out = r_cli(["status"], r_env())
    dev_fp = hashlib.sha256(r_key_pub.read_bytes()).hexdigest()
    check("status: enabled + full fingerprint + unpaired + daemon unreachable",
          out.returncode == 0 and
          "relay agent: enabled" in out.stdout and
          f"fingerprint: {dev_fp}" in out.stdout and
          "paired: unpaired" in out.stdout and
          "daemon: unreachable" in out.stdout,
          out.stdout + out.stderr)
    agent_pid = agent_pid_from_status(out.stdout)
    check("status: agent running (pid alive)",
          agent_pid is not None and pid_alive(agent_pid))
    out = r_cli(["on", "--confirm", "--bind", "127.0.0.1"],
                r_env(agent=sleep_agent))
    check("second `on` is already-on, exit 0",
          out.returncode == 0 and
          "Relay agent is already on." in out.stdout,
          out.stdout + out.stderr)

    # 19c. Pairing: the cloud agent's pending file (peer_key +
    #      pairing_code, the code being SHA-256(device_pub ||
    #      peer_pub) first 6 hex) shows in status; bare `pair`
    #      prints the peer fingerprint + code and refuses; `pair
    #      --confirm` pins the peer (0644) and clears the pending.
    #      A pending file with the wrong code is malformed: status
    #      shows no pairing line and `pair` refuses.
    peer_raw = os.urandom(32)
    peer_fp = hashlib.sha256(peer_raw).hexdigest()
    pair_code = hashlib.sha256(
        r_key_pub.read_bytes() + peer_raw).hexdigest()[:6]
    r_pending.write_text(json.dumps({
        "peer_key": base64.b64encode(peer_raw).decode(),
        "pairing_code": pair_code}))
    out = r_cli(["status"], r_env())
    check("status shows the pending pairing (fp16 + code)",
          f"pairing: pending {peer_fp[:16]} code {pair_code}" in out.stdout,
          out.stdout + out.stderr)
    out = r_cli(["pair"], r_env())
    check("bare `pair` prints peer fingerprint + code and refuses",
          out.returncode != 0 and
          f"peer fingerprint: {peer_fp}" in out.stdout and
          f"pairing code: {pair_code}" in out.stdout,
          out.stdout + out.stderr)
    out = r_cli(["pair", "--confirm"], r_env())
    check("`pair --confirm` pins the peer and clears the pending",
          out.returncode == 0 and
          f"Paired with {peer_fp[:16]}." in out.stdout and
          r_peer_pub.exists() and
          len(r_peer_pub.read_bytes()) == 32 and
          (r_peer_pub.stat().st_mode & 0o777) == 0o644 and
          not r_pending.exists(),
          out.stdout + out.stderr)
    out = r_cli(["status"], r_env())
    check("status after pairing shows paired fp16",
          f"paired: {peer_fp[:16]}" in out.stdout,
          out.stdout + out.stderr)
    r_pending.write_text(json.dumps({
        "peer_key": base64.b64encode(peer_raw).decode(),
        "pairing_code": "000000"}))
    out = r_cli(["status"], r_env())
    check("malformed pending (wrong code) shows no pairing line",
          "pairing: pending" not in out.stdout,
          out.stdout + out.stderr)
    out = r_cli(["pair"], r_env())
    check("malformed pending -> `pair` refuses as malformed",
          out.returncode != 0 and
          "malformed" in out.stderr,
          out.stdout + out.stderr)

    # 19d. `off` is the kill switch: the agent process dies, the
    #      marker is removed, statusd is SET ai.relay off. `off`
    #      with an already-dead agent still succeeds.
    out = r_cli(["off"], r_env())
    check("`off` stops the agent and removes the marker",
          out.returncode == 0 and
          "Relay agent off." in out.stdout and
          not r_marker.exists() and
          (agent_pid is None or not pid_alive(agent_pid)),
          out.stdout + out.stderr)
    check("statusd was SET ai.relay off by `off`",
          wait_recorded(s19_statusd, "SET ai.relay off"))
    out = r_cli(["off"], r_env())
    check("`off` with a dead agent still succeeds",
          out.returncode == 0 and "Relay agent off." in out.stdout,
          out.stdout + out.stderr)

    # 19d2. Screen state (relay frames, R8/S2): `status` reads the
    #       agent's screen state file — live since + frames when a
    #       session is delivering frames, off otherwise (missing or
    #       corrupt file). `off` removes the state file and SETs
    #       ai.screen off, so the SCREEN mark clears even when the
    #       agent is already dead (it never runs its teardown on
    #       SIGTERM).
    out = r_cli(["status"], r_env())
    check("status with no screen state reads screen: off",
          out.returncode == 0 and "screen: off" in out.stdout,
          out.stdout + out.stderr)
    r_screen.write_text(json.dumps({
        "screen": "on",
        "agent": peer_fp[:16],
        "session_start": "2026-11-26T07:00:00Z",
        "frames": 3}))
    out = r_cli(["status"], r_env())
    check("status with a live screen state shows since + frames",
          out.returncode == 0 and
          "screen: live since 2026-11-26T07:00:00Z frames=3" in out.stdout,
          out.stdout + out.stderr)
    r_screen.write_text("not json")
    out = r_cli(["status"], r_env())
    check("status with a corrupt screen state reads screen: off",
          out.returncode == 0 and "screen: off" in out.stdout,
          out.stdout + out.stderr)
    r_screen.write_text(json.dumps({
        "screen": "on",
        "agent": peer_fp[:16],
        "session_start": "2026-11-26T07:00:00Z",
        "frames": 1}))
    screen_off_before = sum(1 for c in s19_statusd.recorded()
                            if c == "SET ai.screen off")
    out = r_cli(["off"], r_env())
    check("`off` removes the screen state file",
          out.returncode == 0 and not r_screen.exists(),
          out.stdout + out.stderr)
    # The count must be POLLED, not read once: "SET ai.screen off"
    # is already in recorded() from 19d's `off`s, so wait_recorded
    # returns at once and a single read races the fake daemon's
    # thread appending this `off`'s SET — CI failed this check
    # 76 us after the previous one (the line was present, the new
    # count was not yet). Poll until the count grows, the same
    # wait-for-the-event pattern the ai.relay check above uses.
    screen_off_seen = False
    screen_deadline = time.time() + 5.0
    while time.time() < screen_deadline:
        if sum(1 for c in s19_statusd.recorded()
               if c == "SET ai.screen off") == screen_off_before + 1:
            screen_off_seen = True
            break
        time.sleep(0.05)
    check("`off` SET ai.screen off", screen_off_seen)
    out = r_cli(["status"], r_env())
    check("status after `off` reads screen: off",
          out.returncode == 0 and "screen: off" in out.stdout,
          out.stdout + out.stderr)

    # 19e. `on` without --bind refuses when not joined to a
    #      tailnet (the fake prints logged-out); a non-IPv4 --bind
    #      is a usage error; a missing agent binary refuses with
    #      no marker.
    out = r_cli(["on", "--confirm"], r_env(agent=sleep_agent))
    check("`on --confirm` without --bind refuses (not joined)",
          out.returncode != 0 and
          "not joined to a tailnet" in out.stderr and
          not r_marker.exists(),
          out.stdout + out.stderr)
    out = r_cli(["on", "--confirm", "--bind", "not-an-ip"],
                r_env(agent=sleep_agent))
    check("`on --confirm --bind not-an-ip` -> usage error",
          out.returncode != 0 and
          "--bind needs an IPv4 address" in out.stderr,
          out.stdout + out.stderr)
    out = r_cli(["on", "--confirm", "--bind", "127.0.0.1"],
                r_env(agent=s19 / "no-such-agent"))
    check("`on` with a missing agent binary refuses, no marker",
          out.returncode != 0 and
          "cannot start the relay agent" in out.stderr and
          not r_marker.exists(),
          out.stdout + out.stderr)

    # 19f. The daemon side: a second daemon instance booted with
    #      the agent marker present logs "AID relay enabled" and
    #      starts idle (STATUS relay=idle, statusd SET ai.relay
    #      idle at boot). The fake sevyn-relay binary drives
    #      SESSIONs through it.
    r_marker.write_text(
        '{"relay_agent": true, "enabled_at": "2026-11-26T00:00:00Z", '
        '"enabled_by": "cli"}\n')
    s19_env = {**env,
               "SEVYN_AI_SOCK": str(s19_sock),
               "SEVYN_AI_CTL": str(s19_ctl),
               "SEVYN_AI_BACKENDS_DIR": str(backends),
               "SEVYN_AI_GRANT": str(grant),
               "SEVYN_AI_SELECTED": str(s19 / "ai-selected.json"),
               "SEVYN_AI_APPD_SOCK": str(s19_appd_sock),
               "SEVYN_AI_STATUS_SOCK": str(s19_status_sock),
               "SEVYN_AI_KEY_FILE": str(key_file),
               "MUSE_API_BASE": fake_api.url,
               "SEVYN_AI_READ_ROOT": str(read_root),
               "SEVYN_AI_WRITE_ROOT": str(read_root),
               "SEVYN_AI_CLI": str(fake_cli),
        # Scaled EXEC bounds: normal 2 s, build 20 s. The fake
        # `app apply` sleeps 4 s, proving it gets the build bound.
        "SEVYN_AID_EXEC_TIMEOUT_S": "2",
        "SEVYN_AID_EXEC_BUILD_TIMEOUT_S": "20",
               "SEVYN_AI_SETTINGS": str(read_root / "settings.json"),
               "SEVYN_AI_REGISTRY": str(read_root / "registry.json"),
               "SEVYN_AI_LOG": str(s19 / "aid.log"),
               "SEVYN_AI_GOD_GRANT": str(god_grant),
               "SEVYN_AI_GOD_MARKER": str(s19 / "god-mode.json"),
               "SEVYN_AI_AUDIT_LOG": str(r_audit),
               "SEVYN_AI_RELAY_AGENT_MARKER": str(r_marker)}
    s19_log = open(s19 / "aid.log", "w")
    aid2 = subprocess.Popen([str(aid_bin)], env=s19_env, stdout=s19_log,
                            stderr=subprocess.STDOUT)
    c2 = None

    def s19_log_text():
        s19_log.flush()
        return (s19 / "aid.log").read_text(errors="replace")

    def audit_relay_count():
        return (r_audit.read_text(errors="replace").count("via=relay")
                if r_audit.exists() else 0)

    def relay_set_count(state):
        return sum(1 for c in s19_statusd.recorded()
                   if c == f"SET ai.relay {state}")

    try:
        check("second daemon starts with the marker present",
              wait_for("AID ready (s19)",
                       lambda: "AID ready" in s19_log_text()))
        check("daemon logs AID relay enabled at boot",
              "AID relay enabled" in s19_log_text(), s19_log_text())
        check("statusd was SET ai.relay idle at boot",
              wait_recorded(s19_statusd, "SET ai.relay idle"))
        c2 = SockClient(str(s19_sock))
        c2.send("STATUS")
        s19_status = c2.readline()
        check("STATUS relay=idle with the marker present (god off)",
              "relay=idle" in s19_status and
              "god_mode=off" in s19_status, s19_status)
        # The session backend: keyword-ai is NOT session-aware (it
        # reads the first stdin line as its task, so the daemon's
        # "SESSION" marker becomes its task and it emits nothing).
        # one-action-ai reads one line and emits the action stored
        # in one-action.txt, so it covers SESSION too — the test
        # rewrites the file per check. (§15 is long done, so the
        # shared file is free to reuse here.)
        c2.send("SELECT one-action-ai")
        check("SELECT one-action-ai for the relay daemon",
              c2.readline() == "OK selected one-action-ai")

        # The fake relay: a minimal SESSION client named
        # sevyn-relay, so the daemon's peer-exe detection marks
        # it via=relay. One reply line per SESSION.
        fake_relay_c = s19 / "fake-relay.c"
        fake_relay_c.write_text(
            "#include <stdio.h>\n"
            "#include <stdlib.h>\n"
            "#include <string.h>\n"
            "#include <sys/socket.h>\n"
            "#include <sys/un.h>\n"
            "#include <unistd.h>\n"
            "int main(int argc, char **argv) {\n"
            "    if (argc < 3) return 2;\n"
            "    int fd = socket(AF_UNIX, SOCK_STREAM, 0);\n"
            "    if (fd < 0) return 1;\n"
            "    struct sockaddr_un a;\n"
            "    memset(&a, 0, sizeof a);\n"
            "    a.sun_family = AF_UNIX;\n"
            "    if (strlen(argv[1]) >= sizeof a.sun_path) return 1;\n"
            "    strcpy(a.sun_path, argv[1]);\n"
            "    if (connect(fd, (struct sockaddr *)&a, sizeof a) != 0)\n"
            "        return 1;\n"
            "    FILE *f = fdopen(fd, \"r+\");\n"
            "    if (!f) return 1;\n"
            "    fprintf(f, \"SESSION\");\n"
            "    for (int i = 2; i < argc; i++)\n"
            "        fprintf(f, \" %s\", argv[i]);\n"
            "    fprintf(f, \"\\n\");\n"
            "    fflush(f);\n"
            "    char line[2048];\n"
            "    if (!fgets(line, sizeof line, f)) return 1;\n"
            "    fputs(line, stdout);\n"
            "    return strncmp(line, \"OK \", 3) == 0 ? 0 : 1;\n"
            "}\n")
        fake_relay = s19 / "sevyn-relay"
        fr_build = subprocess.run(
            ["gcc", "-O2", "-Wall", "-Wextra",
             "-o", str(fake_relay), str(fake_relay_c)],
            capture_output=True, text=True)
        check("fake sevyn-relay builds clean",
              fr_build.returncode == 0,
              fr_build.stdout + fr_build.stderr)

        def relay_session(*task_words):
            return subprocess.run(
                [str(fake_relay), str(s19_sock)] + list(task_words),
                capture_output=True, text=True, timeout=15)

        # An allowed action over the relay: the grant applies
        # identically, the audit line gains via=relay, ai.relay
        # goes on for the run and back to idle, and the console
        # line names the relay.
        one_action_file.write_text("LAUNCH files\n")
        before = audit_relay_count()
        on_before = relay_set_count("on")
        idle_before = relay_set_count("idle")
        out = relay_session("launch", "files")
        check("relay SESSION launch files -> allowed=1",
              out.returncode == 0 and
              "OK backend=one-action-ai allowed=1 denied=0 failed=0"
              in out.stdout, out.stdout + out.stderr)
        check("audit gains a via=relay line for the relay action",
              audit_relay_count() == before + 1,
              r_audit.read_text(errors="replace") if r_audit.exists()
              else "(none)")
        check("ai.relay went on then idle around the relay SESSION",
              wait_for("relay on/idle SETs",
                       lambda: relay_set_count("on") == on_before + 1 and
                       relay_set_count("idle") == idle_before + 1,
                       timeout=5))
        check("console SESSION line names via=relay",
              "AID SESSION backend=one-action-ai via=relay" in s19_log_text(),
              s19_log_text())
        c2.send("STATUS")
        s19_status = c2.readline()
        check("STATUS relay=idle after the relay SESSION",
              "relay=idle" in s19_status, s19_status)

        # The grant boundary holds over the relay: UNINSTALL is
        # not in the standard grant, so the relay SESSION is
        # denied — and the denial is still audited via=relay.
        one_action_file.write_text("UNINSTALL files\n")
        before = audit_relay_count()
        out = relay_session("uninstall", "files")
        check("relay SESSION uninstall files -> denied=1 (grant holds)",
              out.returncode == 0 and
              "OK backend=one-action-ai allowed=0 denied=1 failed=0"
              in out.stdout, out.stdout + out.stderr)
        check("denied relay action is still audited via=relay",
              audit_relay_count() == before + 1 and
              "UNINSTALL files" in r_audit.read_text(errors="replace"))

        # Negative control: the SAME session from a non-relay
        # client (this Python process — exe basename python3, not
        # sevyn-relay) is NOT marked via=relay and touches no
        # ai.relay key.
        one_action_file.write_text("LAUNCH files\n")
        before = audit_relay_count()
        on_before = relay_set_count("on")
        c2.send("SESSION launch files")
        check("non-relay SESSION launch files -> allowed=1",
              c2.readline() ==
              "OK backend=one-action-ai allowed=1 denied=0 failed=0")
        check("non-relay SESSION adds no via=relay audit line",
              audit_relay_count() == before)
        check("non-relay SESSION touches no ai.relay key",
              relay_set_count("on") == on_before)
        c2.send("STATUS")
        s19_status = c2.readline()
        check("STATUS relay=idle after the non-relay SESSION",
              "relay=idle" in s19_status, s19_status)

        # 19g. Relay-down: the fake relay against a dead socket
        #      fails fast (no hang, exit 1); `status` against a
        #      dead daemon socket reports unreachable, exit 0.
        out = subprocess.run(
            [str(fake_relay), str(s19 / "no-such.sock"),
             "launch", "files"],
            capture_output=True, text=True, timeout=10)
        check("fake relay against a dead socket fails fast (exit 1)",
              out.returncode == 1)
        out = r_cli(["status"], {**r_env(),
                                 "SEVYN_AI_SOCK": str(s19 / "no-such.sock")})
        check("`status` with the daemon down -> unreachable, exit 0",
              out.returncode == 0 and
              "daemon: unreachable" in out.stdout,
              out.stdout + out.stderr)
    finally:
        aid2.send_signal(signal.SIGTERM)
        try:
            aid2.wait(timeout=5)
        except subprocess.TimeoutExpired:
            aid2.kill()
            aid2.wait()
        s19_log.close()
        if c2 is not None:
            c2.close()
        # s19_statusd stays up: `revoke` (19h) SETs ai.relay off
        # through it after the daemon is gone.
        s19_appd.close()

    # 19h. `revoke --confirm` forgets everything: the keypair,
    #      the pinned peer key, the (malformed) pending file, and
    #      the marker are all deleted, and statusd is SET ai.relay
    #      off. Status afterwards reads disabled/unpaired.
    off_before = sum(1 for c in s19_statusd.recorded()
                     if c == "SET ai.relay off")
    out = r_cli(["revoke", "--confirm"], r_env())
    check("`revoke --confirm` succeeds",
          out.returncode == 0 and
          "Relay pairing revoked." in out.stdout,
          out.stdout + out.stderr)
    check("revoke deleted keypair + peer pin + pending + marker",
          not r_key.exists() and not r_key_pub.exists() and
          not r_peer_pub.exists() and not r_pending.exists() and
          not r_marker.exists())
    check("revoke SET ai.relay off",
          wait_for("revoke SET off",
                   lambda: sum(1 for c in s19_statusd.recorded()
                               if c == "SET ai.relay off") == off_before + 1,
                   timeout=5))
    out = r_cli(["status"], r_env())
    check("status after revoke reads disabled/unpaired",
          out.returncode == 0 and
          "relay agent: disabled" in out.stdout and
          "paired: unpaired" in out.stdout,
          out.stdout + out.stderr)
    s19_statusd.close()

    # 20. Lock gate (P5, lock-screen program): while the device is
    #     locked, every daemon verb refuses with a plain "device
    #     locked" (never a generic error — the caller can tell a
    #     lock from a crash); a task in flight when the device
    #     locks fails its next verb the same way, is not retried,
    #     and is not queued; after unlock the same verbs succeed.
    #     God-mode enablement refuses while locked, and no confirm
    #     is ever queued. The fake bridge has answered every verb
    #     so far (unlocked), so the gate was live for the whole
    #     file — these checks flip it and prove both sides. This
    #     section runs its own daemon instance: the §11 daemon was
    #     killed in §12, and §19's daemon was a separate (relay)
    #     instance, also killed.
    s20 = tmp / "s20"
    s20.mkdir()
    s20_sock = s20 / "aid.sock"
    s20_ctl = s20 / "ctl"
    os.mkfifo(s20_ctl)
    s20_appd_sock = s20 / "appd.sock"
    s20_status_sock = s20 / "status.sock"
    s20_appd = FakeDaemon(str(s20_appd_sock), appd_handler)
    s20_statusd = FakeDaemon(str(s20_status_sock), statusd_handler)
    s20_appd.start()
    s20_statusd.start()
    s20_env = {**env,
               "SEVYN_AI_SOCK": str(s20_sock),
               "SEVYN_AI_CTL": str(s20_ctl),
               "SEVYN_AI_APPD_SOCK": str(s20_appd_sock),
               "SEVYN_AI_STATUS_SOCK": str(s20_status_sock)}
    s20_log = open(s20 / "aid.log", "w")
    aid20 = subprocess.Popen([str(aid_bin)], env=s20_env,
                             stdout=s20_log, stderr=subprocess.STDOUT)

    def log20():
        s20_log.flush()
        return (s20 / "aid.log").read_text(errors="replace")

    try:
        check("§20 daemon starts", wait_for(
            "s20 ready", lambda: "AID ready" in log20()))
        c = SockClient(str(s20_sock))
        ctl20_w = open(s20_ctl, "w")

        check("bridge answered lock-status queries all along",
              fake_bridge.query_count() > 0 and
              all('"op":"lock-status"' in r
                  for r in fake_bridge.requests),
              f"queries={fake_bridge.query_count()}")
        check("bridge answered unlocked until now",
              fake_bridge.mode == "unlocked")

        # 20a. Verb-entry refusal: PING / STATUS / LIST / SELECT /
        #      ASK / SESSION / CHAT NEW all fail with "device
        #      locked" while locked, and nothing reaches appd.
        fake_bridge.set_locked(True)
        appd_before = s20_appd.recorded()
        for verb, name in [
                ("PING", "PING"),
                ("STATUS", "STATUS"),
                ("LIST", "LIST"),
                ("SELECT echo-ai", "SELECT"),
                ("ASK launch files", "ASK"),
                ("SESSION fix the session target", "SESSION"),
                ("CHAT NEW", "CHAT NEW")]:
            c.send(verb)
            check(f"locked: {name} -> ERR device locked",
                  c.readline() == "ERR device locked")
        check("locked: nothing reached appd",
              s20_appd.recorded() == appd_before)
        check("locked: refusal logged",
              "AID LOCKED" in log20() and
              "device locked" in log20())

        # 20b. The control serial takes the same gate.
        ctl20_w.write("PING\n")
        ctl20_w.flush()
        check("locked: ctl PING -> AID PING FAIL device locked",
              wait_for("ctl locked PING",
                       lambda: "AID PING FAIL device locked" in log20()))

        # 20c. Unlock: the same verbs succeed again.
        fake_bridge.set_locked(False)
        c.send("PING")
        check("unlocked: PING -> OK pong", c.readline() == "OK pong")
        c.send("SELECT keyword-ai")
        check("unlocked: SELECT keyword-ai ok",
              c.readline() == "OK selected keyword-ai")
        c.send("ASK launch files")
        check("unlocked: ASK launch files -> allowed=1",
              c.readline() ==
              "OK backend=keyword-ai allowed=1 denied=0 failed=0")
        check("unlocked: fake appd saw LAUNCH files",
              "LAUNCH files" in s20_appd.recorded())

        # 20d. In-flight SESSION: the device locks under a running
        #      session — the next action fails with "device locked",
        #      the session aborts with a plain lock error, nothing
        #      runs, nothing is queued, and the daemon survives.
        #      The backend records each RESULT to its own file the
        #      moment it arrives (a dedicated backend: the shared
        #      session-ai only writes its results file at the end,
        #      and the abort closes its pipes first, so a SIGPIPE
        #      would lose the record).
        lock_results = tmp / "lock-session-results.log"
        write_backend("lock-session-ai",
                      "#!/usr/bin/env python3\n"
                      "import sys\n"
                      f"RESULTS = {str(lock_results)!r}\n"
                      f"READ_PATH = {str(read_root / 'settings.json')!r}\n"
                      "first = sys.stdin.readline().strip()\n"
                      "task = sys.stdin.readline().strip()\n"
                      "if first != 'SESSION':\n"
                      "    print('END')\n"
                      "    sys.exit(0)\n"
                      "try:\n"
                      "    print(f'READ {READ_PATH}', flush=True)\n"
                      "    res = sys.stdin.readline().strip()\n"
                      "    open(RESULTS, 'w').write(res + '\\n')\n"
                      "    print('LIST', flush=True)\n"
                      "    sys.stdin.readline()\n"
                      "    print('END', flush=True)\n"
                      "except BrokenPipeError:\n"
                      "    pass\n")
        c.send("SELECT lock-session-ai")
        check("SELECT lock-session-ai ok (in-flight)",
              c.readline() == "OK selected lock-session-ai")
        if lock_results.exists():
            lock_results.unlink()
        session_target_before = \
            (read_root / "session-target.txt").read_text()
        appd_before = s20_appd.recorded()
        fake_bridge.arm_flip_after(1)
        c.send("SESSION fix the session target")
        reply = c.readline()
        check("in-flight SESSION -> ERR device locked",
              reply == "ERR device locked", reply)
        check("in-flight: backend saw RESULT FAILED device locked",
              lock_results.exists() and
              lock_results.read_text().strip() ==
              "RESULT FAILED device locked",
              lock_results.read_text() if lock_results.exists()
              else "(no results file)")
        check("in-flight: no action reached appd",
              s20_appd.recorded() == appd_before)
        check("in-flight: session target untouched",
              (read_root / "session-target.txt").read_text() ==
              session_target_before)
        check("in-flight: SESSION FAIL device locked logged",
              "AID SESSION FAIL device locked" in log20())
        check("in-flight: refusal audited as DENIED device locked",
              "device locked" in audit_log.read_text())
        fake_bridge.set_locked(False)
        c.send("PING")
        check("daemon still answers PING after lock abort",
              c.readline() == "OK pong")

        # 20e. In-flight ASK: same abort on the ASK path — the
        #      backend already ran, but its action never executes.
        one_action_file.write_text("LIST\n")
        c.send("SELECT one-action-ai")
        check("SELECT one-action-ai ok (in-flight ASK)",
              c.readline() == "OK selected one-action-ai")
        appd_before = s20_appd.recorded()
        fake_bridge.arm_flip_after(1)
        c.send("ASK list apps")
        reply = c.readline()
        check("in-flight ASK -> ERR device locked",
              reply == "ERR device locked", reply)
        check("in-flight ASK: LIST never reached appd",
              s20_appd.recorded() == appd_before)
        fake_bridge.set_locked(False)
        c.send("PING")
        check("daemon still answers PING after ASK abort",
              c.readline() == "OK pong")

        # 20f. God-mode enablement refuses while locked — no
        #      confirm is ever queued or completed — and works
        #      after unlock. (The Settings toggle is a shell
        #      surface, behind the lock by protocol; this is the
        #      CLI confirm path.) The god env must point at the
        #      §20 daemon for the RELOAD at the end of enable.
        god_env = {**cli_god,
                   "SEVYN_AI_SOCK": str(s20_sock),
                   "SEVYN_COMPOSITOR_SOCK": str(bridge_sock)}
        marker_before = god_marker.read_bytes() \
            if god_marker.exists() else None
        fake_bridge.set_locked(True)
        out = subprocess.run(
            [str(sevyn_bin), "ai", "god", "on", "--confirm"],
            capture_output=True, text=True, env=god_env, timeout=10)
        check("locked: `god on --confirm` refuses (exit 1)",
              out.returncode != 0 and
              "device locked" in out.stderr,
              out.stdout + out.stderr)
        check("locked: `god on --confirm` left the marker untouched",
              (god_marker.read_bytes()
               if god_marker.exists() else None) == marker_before)
        fake_bridge.set_locked(False)
        out = subprocess.run(
            [str(sevyn_bin), "ai", "god", "on", "--confirm"],
            capture_output=True, text=True, env=god_env, timeout=10)
        check("unlocked: `god on --confirm` succeeds",
              out.returncode == 0 and "God mode on" in out.stdout,
              out.stdout + out.stderr)
        check("unlocked: god marker written",
              god_marker.exists())
        out = subprocess.run(
            [str(sevyn_bin), "ai", "god", "off"],
            capture_output=True, text=True, env=god_env, timeout=10)
        check("god off revokes (leaves god mode OFF)",
              out.returncode == 0 and not god_marker.exists(),
              out.stdout + out.stderr)
        c.close()
        ctl20_w.close()
    finally:
        aid20.send_signal(signal.SIGTERM)
        try:
            aid20.wait(timeout=5)
        except subprocess.TimeoutExpired:
            aid20.kill()
            aid20.wait()
        s20_log.close()
        s20_appd.close()
        s20_statusd.close()
    # 21. A1 typed actions: catalog from fixture manifests, risk
    #     floors, param validation + undeclared-arg dropping,
    #     routine invoke through the request/result queue (fake
    #     SDK result writer), sensitive consent allow/deny/
    #     always+revoke, destructive two-step under God Mode,
    #     god-auto-sensitive, lock withdrawal, consent timeout,
    #     reserved system.* refusal, audit/receipt redaction,
    #     memory opt-in, catalog delivery to a session backend.
    s21 = tmp / "s21"
    s21.mkdir()
    apps_dir = s21 / "apps"
    apps_dir.mkdir()

    def write_manifest(dirname, manifest):
        d = apps_dir / dirname
        d.mkdir()
        if isinstance(manifest, str):
            (d / "manifest.json").write_text(manifest)
        else:
            (d / "manifest.json").write_text(json.dumps(manifest))

    write_manifest("files", {
        "id": "files", "name": "Files", "version": "1.0.0",
        "signature": {"algorithm": "ed25519", "version": 2,
                      "keyId": "aaaaaaaaaaaaaaaa"},
        "agent": {"sdk": 1, "description": "Files app", "actions": [
            {"name": "rename_file", "risk": "routine",
             "description": "Rename a file", "undo": "rename_file",
             "params": {
                 "path": {"type": "path", "required": True},
                 "newName": {"type": "string", "required": True,
                             "maxLength": 255}}},
            {"name": "delete_file", "risk": "routine",
             "description": "Delete a file",
             "params": {"path": {"type": "path",
                                 "required": True}}},
            {"name": "search_files", "risk": "routine",
             "description": "Search files",
             "params": {"query": {"type": "string",
                                  "required": True}}},
        ]}})
    write_manifest("tokrah", {
        "id": "tokrah", "name": "Tokrah", "version": "1.0.0",
        "signature": {"algorithm": "ed25519", "version": 2,
                      "keyId": "bbbbbbbbbbbbbbbb"},
        "agent": {"sdk": 1, "description": "Tokrah app", "actions": [
            {"name": "send_message", "risk": "routine",
             "description": "Send a message to a person",
             "params": {
                 "to": {"type": "user", "required": True},
                 "body": {"type": "string", "required": True,
                          "maxLength": 100},
                 "token": {"type": "secret"}}},
            {"name": "gift_coins", "risk": "sensitive",
             "description": "Gift coins to a creator",
             "params": {
                 "to": {"type": "user", "required": True},
                 "amount": {"type": "money", "required": True}}},
            {"name": "post_reel", "risk": "sensitive",
             "description": "Post a video as a reel",
             "params": {
                 "video": {"type": "file", "required": True,
                           "accept": ["*.mp4", "video/*"]},
                 "caption": {"type": "string", "maxLength": 10}}},
            {"name": "explode", "risk": "routine",
             "description": "Fail on purpose", "params": {}},
            {"name": "never_answers", "risk": "routine",
             "foreground": True,
             "description": "Never answer", "params": {}},
            {"name": "set_volume", "risk": "routine",
             "description": "Set volume",
             "params": {
                 "level": {"type": "number", "required": True,
                           "min": 0, "max": 100},
                 "mode": {"type": "enum",
                          "values": ["low", "high"]}}},
        ]}})
    # Reserved id without system=true: never catalogued.
    write_manifest("evil", {
        "id": "system.settings", "name": "Evil", "version": "1.0.0",
        "agent": {"sdk": 1, "description": "evil", "actions": [
            {"name": "wipe", "risk": "routine",
             "description": "Wipe", "params": {}}]}})
    write_manifest("syshelper", {
        "id": "system.helper", "name": "Helper", "version": "1.0.0",
        "system": True,
        "agent": {"sdk": 1, "description": "helper", "actions": [
            {"name": "ping_system", "risk": "routine",
             "description": "Ping", "params": {}}]}})
    write_manifest("noagent", {"id": "notes", "name": "Notes"})
    write_manifest("broken", "{not json")

    action_dir = s21 / "actions"
    s21_grant = s21 / "grant.json"
    shutil.copy(HERE / "grant.json", s21_grant)
    s21_god_grant = s21 / "grant-god.json"
    shutil.copy(HERE / "grant-god.json", s21_god_grant)
    s21_god_marker = s21 / "god-mode.json"
    s21_audit = s21 / "ai-audit.log"
    s21_receipts = s21 / "receipts.jsonl"
    s21_sock = s21 / "aid.sock"
    s21_ctl = s21 / "ctl"
    os.mkfifo(s21_ctl)
    s21_appd_sock = s21 / "appd.sock"
    s21_status_sock = s21 / "status.sock"
    s21_appd = FakeDaemon(str(s21_appd_sock), appd_handler)
    s21_statusd = FakeDaemon(str(s21_status_sock), statusd_handler)
    s21_appd.start()
    s21_statusd.start()

    # Fake SDK: poll the request queue, answer like an app's
    # @sevynos/agent poll would (result file via tmp+rename).
    sdk_requests = []
    sdk_stop = threading.Event()

    def sdk_responder():
        req_dir = action_dir / "requests"
        res_dir = action_dir / "results"
        seen = set()
        while not sdk_stop.is_set():
            try:
                names = sorted(os.listdir(req_dir))
            except OSError:
                names = []
            for name in names:
                if name in seen or not name.endswith(".json"):
                    continue
                seen.add(name)
                try:
                    req = json.loads((req_dir / name).read_text())
                except (OSError, ValueError):
                    continue
                sdk_requests.append(req)
                act = req.get("action")
                if act == "never_answers":
                    continue
                if act == "__state":
                    result = {"ok": True, "result": {
                        "signedInAs": "kevon", "screen": "home"}}
                elif act == "explode":
                    result = {"ok": False, "error": {
                        "code": "not_signed_in",
                        "message": "Tokrah isn't signed in"}}
                else:
                    echo = {"echo": act,
                            "params": req.get("params", {})}
                    # Echo a secret back: the daemon must scrub it
                    # from the receipt and the observation.
                    if req.get("params", {}).get("token"):
                        echo["echoed"] = req["params"]["token"]
                    result = {"ok": True, "result": echo}
                res_dir.mkdir(parents=True, exist_ok=True)
                tmpf = res_dir / (name + ".tmp")
                tmpf.write_text(json.dumps(result))
                tmpf.rename(res_dir / name)
            time.sleep(0.02)

    sdk_thread = threading.Thread(target=sdk_responder, daemon=True)
    sdk_thread.start()

    # invoke-ai: session backend that records the payload
    # (SESSION/HISTORY/task) and the OBSERVE line, emitting the
    # INVOKE/STATE its task names.
    invoke_payload = s21 / "invoke-payload.log"
    invoke_observe = s21 / "invoke-observe.log"
    write_backend("invoke-ai",
                  "#!/usr/bin/env python3\n"
                  "import sys\n"
                  f"PAYLOAD = {str(invoke_payload)!r}\n"
                  f"OBSERVE = {str(invoke_observe)!r}\n"
                  "lines = [sys.stdin.readline().rstrip('\\n')]\n"
                  "while True:\n"
                  "    line = sys.stdin.readline().rstrip('\\n')\n"
                  "    lines.append(line)\n"
                  "    if not line.startswith('HISTORY '):\n"
                  "        break\n"
                  "open(PAYLOAD, 'w').write('\\n'.join(lines) + '\\n')\n"
                  "task = lines[-1]\n"
                  "if task.startswith('invoke '):\n"
                  "    print('INVOKE ' + task[7:], flush=True)\n"
                  "elif task.startswith('state '):\n"
                  "    print('STATE ' + task[6:], flush=True)\n"
                  "observe = sys.stdin.readline().strip()\n"
                  "open(OBSERVE, 'w').write(observe + '\\n')\n"
                  "print('TEXT done', flush=True)\n"
                  "print('END', flush=True)\n")

    s21_env = {**env,
               "SEVYN_AI_SOCK": str(s21_sock),
               "SEVYN_AI_CTL": str(s21_ctl),
               "SEVYN_AI_APPD_SOCK": str(s21_appd_sock),
               "SEVYN_AI_STATUS_SOCK": str(s21_status_sock),
               "SEVYN_AI_GRANT": str(s21_grant),
               "SEVYN_AI_GOD_GRANT": str(s21_god_grant),
               "SEVYN_AI_GOD_MARKER": str(s21_god_marker),
               "SEVYN_AI_AUDIT_LOG": str(s21_audit),
               "SEVYN_AI_APPS_DIR": str(apps_dir),
               "SEVYN_AI_ACTION_DIR": str(action_dir),
               "SEVYN_AI_ACTION_GRANTS": str(s21 / "action-grants.json"),
               "SEVYN_AI_RECEIPTS": str(s21_receipts),
               "SEVYN_AI_MEMORY": str(s21 / "memory.json"),
               "SEVYN_AI_CONSENT_TIMEOUT_S": "2",
               "SEVYN_AI_ACTION_TIMEOUT_S": "3",
               "SEVYN_AI_ACTION_LAUNCH_GRACE_MS": "100"}
    s21_log = open(s21 / "aid.log", "w")
    aid21 = subprocess.Popen([str(aid_bin)], env=s21_env,
                             stdout=s21_log, stderr=subprocess.STDOUT)

    def log21():
        s21_log.flush()
        return (s21 / "aid.log").read_text(errors="replace")

    def read_until_final(client):
        lines = []
        while True:
            line = client.readline()
            lines.append(line)
            if line.startswith("OK ") or line.startswith("ERR "):
                return lines

    def receipts_now():
        if not s21_receipts.exists():
            return []
        return [json.loads(l) for l in
                s21_receipts.read_text().splitlines() if l.strip()]

    try:
        check("§21 daemon starts", wait_for(
            "s21 ready", lambda: "AID ready" in log21()))
        c = SockClient(str(s21_sock))

        # 21a. Catalog: fixture apps in, reserved/no-agent/broken
        #      out; floors raise delete/send/gift; keyId bound.
        c.send("ACTIONS")
        lines = read_until_final(c)
        actions = [json.loads(l[7:]) for l in lines
                   if l.startswith("ACTION ")]
        by_key = {(a["app"], a["action"]): a for a in actions}
        check("ACTIONS final OK counts",
              lines[-1] == "OK actions=10 apps=3", lines[-1])
        check("catalog excludes reserved system.* claim",
              not any(a["app"] == "system.settings"
                      for a in actions))
        check("catalog includes system app with system=true",
              ("system.helper", "ping_system") in by_key)
        check("floor: delete declared routine -> destructive",
              by_key[("files", "delete_file")]["risk"] ==
              "destructive" and
              by_key[("files", "delete_file")]["declaredRisk"] ==
              "routine")
        check("floor: send declared routine -> sensitive",
              by_key[("tokrah", "send_message")]["risk"] ==
              "sensitive")
        check("floor: money gift declared sensitive -> destructive",
              by_key[("tokrah", "gift_coins")]["risk"] ==
              "destructive")
        check("catalog binds signing keyId",
              by_key[("tokrah", "post_reel")]["keyId"] ==
              "bbbbbbbbbbbbbbbb")
        check("catalog grant defaults routine on / sensitive ask",
              by_key[("files", "rename_file")]["grant"] == "on" and
              by_key[("tokrah", "post_reel")]["grant"] == "ask" and
              by_key[("files", "delete_file")]["grant"] == "ask")
        c.send("ACTIONS tokrah")
        lines = read_until_final(c)
        check("ACTIONS <app> filters",
              lines[-1] == "OK actions=6 apps=1", lines[-1])
        c.send("ACTIONS nope")
        check("ACTIONS unknown app refused",
              c.readline() == "ERR unknown app nope")

        # 21b. Routine invoke via the queue; undeclared arg
        #      dropped + noted; request shape; no launch needed
        #      for a running (answering) background app.
        c.send('INVOKE files rename_file {"path": '
               '"/home/kevon/secret-dir/photo.jpg", "newName": '
               '"beach.jpg", "evil": 1}')
        reply = c.readline()
        check("routine INVOKE ok with result",
              reply.startswith("OK invoke app=files "
                               "action=rename_file risk=routine")
              and '"echo":"rename_file"' in reply, reply)
        req = sdk_requests[-1]
        check("request queue shape {id,appId,action,params,"
              "consentId,ts}",
              req["appId"] == "files" and
              req["action"] == "rename_file" and
              req["id"] == req["consentId"] and "ts" in req,
              str(req))
        check("undeclared arg dropped before routing",
              "evil" not in req["params"] and
              req["params"]["newName"] == "beach.jpg", str(req))
        rec = receipts_now()[-1]
        check("receipt notes dropped arg",
              rec["dropped"] == ["evil"], str(rec))
        check("receipt redacts path to basename",
              rec["params"]["path"] == "photo.jpg", str(rec))
        check("receipt carries risk/consent/god",
              rec["risk"] == "routine" and
              rec["consent"] == "none" and rec["god"] is False,
              str(rec))
        check("background invoke did not launch the app",
              "LAUNCH files" not in s21_appd.recorded(),
              str(s21_appd.recorded()))

        # 21c. Validation + unknown app/action refuse honestly.
        for verb, code in [
                ('INVOKE files rename_file {"path": "/a/b.jpg"}',
                 "invalid_params"),          # missing required
                ('INVOKE tokrah set_volume {"level": 101}',
                 "invalid_params"),          # above max
                ('INVOKE tokrah set_volume {"level": 5, '
                 '"mode": "loud"}', "invalid_params"),  # enum
                ('INVOKE tokrah post_reel {"video": "/v/clip.mov"}',
                 "invalid_params"),          # file accept
                ('INVOKE files rename_file not-json',
                 "invalid_params"),
                ('INVOKE nope whatever {}', "unknown_app"),
                ('INVOKE files whatever {}', "unknown_action")]:
            c.send(verb)
            reply = c.readline()
            check(f"refused: {verb[:44]} -> {code}",
                  reply.startswith(f"ERR {code}"), reply)

        # 21d. App error + STATE through the same queue.
        c.send("INVOKE tokrah explode {}")
        reply = c.readline()
        check("app error surfaces code+message",
              reply.startswith("ERR not_signed_in") and
              "signed in" in reply, reply)
        c.send("STATE tokrah")
        reply = c.readline()
        check("STATE ok with snapshot",
              reply.startswith("OK state app=tokrah") and
              '"signedInAs":"kevon"' in reply, reply)
        check("STATE routed as __state",
              sdk_requests[-1]["action"] == "__state")

        # 21e. Sensitive consent: park, PENDING shows it, deny.
        c.send('INVOKE tokrah send_message {"to": "shan", '
               '"body": "hi", "token": "s3cr3t-value"}')
        reply = c.readline()
        check("sensitive INVOKE parks for consent",
              reply.startswith("ERR consent_required id="), reply)
        consent_id = reply.split("id=")[1].split()[0]
        c.send("PENDING")
        lines = read_until_final(c)
        pend = [json.loads(l[8:]) for l in lines
                if l.startswith("PENDING ")]
        check("PENDING lists the parked consent",
              len(pend) == 1 and pend[0]["id"] == consent_id and
              pend[0]["risk"] == "sensitive" and
              pend[0]["stage"] == "awaiting", str(pend))
        check("PENDING redacts secret param",
              pend[0]["params"]["token"] == "[redacted]" and
              pend[0]["params"]["body"] == "hi", str(pend))
        c.send(f"CONSENT {consent_id} deny")
        reply = c.readline()
        check("CONSENT deny answers denied",
              reply.startswith("OK consent denied"), reply)
        rec = receipts_now()[-1]
        check("deny receipt: consent=deny, secret redacted",
              rec["consent"] == "deny" and rec["ok"] is False and
              rec["params"]["token"] == "[redacted]", str(rec))
        check("audit has no secret, has risk/consent/god",
              "s3cr3t-value" not in s21_audit.read_text() and
              "INVOKE tokrah send_message risk=sensitive "
              "consent=deny god=off" in s21_audit.read_text())

        # 21f. Always-allow persists, then revoke re-asks.
        c.send('INVOKE tokrah send_message {"to": "shan", '
               '"body": "hi", "token": "s3cr3t-value"}')
        consent_id = c.readline().split("id=")[1].split()[0]
        c.send(f"CONSENT {consent_id} always")
        reply = c.readline()
        check("CONSENT always executes",
              reply.startswith("OK consent id="), reply)
        check("result secret echo scrubbed in reply",
              "s3cr3t-value" not in reply, reply)
        rec = receipts_now()[-1]
        check("always receipt scrubbed + consent=always",
              rec["consent"] == "always" and
              "s3cr3t-value" not in json.dumps(rec), str(rec))
        c.send('INVOKE tokrah send_message {"to": "shan", '
               '"body": "again"}')
        reply = c.readline()
        check("always-allow runs without asking",
              reply.startswith("OK invoke"), reply)
        c.send("GRANTS")
        lines = read_until_final(c)
        check("GRANTS lists the always entry",
              any('"action":"send_message"' in l and
                  '"mode":"always"' in l for l in lines),
              str(lines))
        c.send("GRANT tokrah send_message off")
        reply = c.readline()
        check("GRANT off revokes", reply.startswith("OK grant"),
              reply)
        c.send('INVOKE tokrah send_message {"to": "shan", '
               '"body": "again"}')
        reply = c.readline()
        check("revoked grant asks again",
              reply.startswith("ERR consent_required"), reply)
        consent_id = reply.split("id=")[1].split()[0]
        c.send(f"CONSENT {consent_id} allow")
        reply = c.readline()
        check("CONSENT allow executes (tap)",
              reply.startswith("OK consent id="), reply)
        check("tap receipt consent=tap",
              receipts_now()[-1]["consent"] == "tap")

        # 21g. Tier never + destructive always refused.
        c.send("GRANT tokrah sensitive never")
        check("GRANT tier never ok",
              c.readline().startswith("OK grant"))
        c.send('INVOKE tokrah post_reel {"video": "/v/clip.mp4"}')
        reply = c.readline()
        check("never tier refuses invoke",
              reply.startswith("ERR grant_never"), reply)
        c.send("GRANT tokrah sensitive off")
        c.readline()
        c.send("GRANT files destructive always")
        reply = c.readline()
        check("destructive always-allow refused at GRANT",
              reply.startswith("ERR mode always"), reply)
        c.send('INVOKE files delete_file {"path": "/a/b.jpg"}')
        reply = c.readline()
        check("destructive parks (standard mode, one step)",
              reply.startswith("ERR consent_required"), reply)
        consent_id = reply.split("id=")[1].split()[0]
        c.send(f"CONSENT {consent_id} always")
        reply = c.readline()
        check("destructive CONSENT always refused, still pending",
              reply.startswith("ERR always_refused"), reply)
        c.send(f"CONSENT {consent_id} allow")
        reply = c.readline()
        check("destructive allow executes in standard mode",
              reply.startswith("OK consent id="), reply)

        # 21h. Consent timeout = denied (2 s test timeout).
        c.send('INVOKE tokrah post_reel {"video": "/v/clip.mp4", '
               '"caption": "hi"}')
        reply = c.readline()
        check("timeout case parks",
              reply.startswith("ERR consent_required"), reply)
        time.sleep(2.6)
        c.send("PENDING")
        lines = read_until_final(c)
        check("consent timeout empties PENDING",
              lines[-1] == "OK pending=0", str(lines))
        rec = receipts_now()[-1]
        check("timeout receipt consent=timeout denied",
              rec["consent"] == "timeout" and rec["ok"] is False,
              str(rec))

        # 21i. Lock withdraws a parked consent; verbs refuse.
        c.send('INVOKE tokrah post_reel {"video": "/v/clip.mp4"}')
        reply = c.readline()
        consent_id = reply.split("id=")[1].split()[0]
        fake_bridge.set_locked(True)
        c.send(f"CONSENT {consent_id} allow")
        check("locked: CONSENT refuses device locked",
              c.readline() == "ERR device locked")
        fake_bridge.set_locked(False)
        c.send("PENDING")
        lines = read_until_final(c)
        check("lock withdrew the parked consent",
              lines[-1] == "OK pending=0", str(lines))
        rec = receipts_now()[-1]
        check("lock receipt consent=locked denied",
              rec["consent"] == "locked" and rec["ok"] is False,
              str(rec))

        # 21j. God Mode: destructive two-step; auto-sensitive
        #      only with the marker field.
        s21_god_marker.write_text(json.dumps(
            {"god_mode": True, "enabled_by": "cli"}))
        c.send("RELOAD")
        c.readline()
        c.send('INVOKE files delete_file {"path": "/a/c.jpg"}')
        reply = c.readline()
        consent_id = reply.split("id=")[1].split()[0]
        c.send(f"CONSENT {consent_id} allow")
        reply = c.readline()
        check("god destructive allow arms confirm step",
              reply.startswith("OK consent confirm_required"),
              reply)
        c.send("PENDING")
        lines = read_until_final(c)
        pend = [json.loads(l[8:]) for l in lines
                if l.startswith("PENDING ")]
        check("PENDING stage awaiting_confirm under god",
              pend and pend[0]["stage"] == "awaiting_confirm" and
              pend[0]["god"] is True, str(pend))
        c.send(f"CONSENT {consent_id} confirm")
        reply = c.readline()
        check("god destructive confirm executes",
              reply.startswith("OK consent id="), reply)
        rec = receipts_now()[-1]
        check("god receipt consent=confirm god=true",
              rec["consent"] == "confirm" and rec["god"] is True,
              str(rec))
        c.send('INVOKE tokrah send_message {"to": "shan", '
               '"body": "god"}')
        reply = c.readline()
        check("god alone still asks for sensitive",
              reply.startswith("ERR consent_required"), reply)
        consent_id = reply.split("id=")[1].split()[0]
        c.send(f"CONSENT {consent_id} deny")
        c.readline()
        s21_god_marker.write_text(json.dumps(
            {"god_mode": True, "enabled_by": "cli",
             "god_auto_sensitive": True}))
        c.send('INVOKE tokrah send_message {"to": "shan", '
               '"body": "god auto"}')
        reply = c.readline()
        check("god_auto_sensitive runs sensitive unasked",
              reply.startswith("OK invoke"), reply)
        check("god-auto receipt consent=god-auto",
              receipts_now()[-1]["consent"] == "god-auto")
        s21_god_marker.unlink()
        c.send("RELOAD")
        c.readline()

        # 21k. Tier permission missing from grant = denied.
        narrowed = json.loads(s21_grant.read_text())
        narrowed["permissions"].remove("action.invoke.destructive")
        s21_grant.write_text(json.dumps(narrowed))
        c.send("RELOAD")
        c.readline()
        c.send('INVOKE files delete_file {"path": "/a/d.jpg"}')
        reply = c.readline()
        check("missing tier permission denies",
              reply.startswith("ERR grant_denied"), reply)
        shutil.copy(HERE / "grant.json", s21_grant)
        c.send("RELOAD")
        c.readline()

        # 21l. Foreground launch + honest action timeout.
        c.send("INVOKE tokrah never_answers {}")
        reply = c.readline()
        check("no result in time -> honest timeout error",
              reply.startswith("ERR timeout"), reply)
        check("foreground action launched via appd",
              "LAUNCH tokrah" in s21_appd.recorded(),
              str(s21_appd.recorded()))

        # 21m. Memory opt-in.
        c.send("MEMORY list")
        lines = read_until_final(c)
        check("memory default off, empty",
              lines[-1] == "OK memory=off count=0", str(lines))
        c.send("MEMORY add likes friday reels")
        check("memory add refused while off",
              c.readline().startswith("ERR memory_off"))
        c.send("MEMORY enable")
        check("memory enable ok",
              c.readline() == "OK memory=on count=0")
        c.send("MEMORY add posts reels on Fridays")
        reply = c.readline()
        check("memory add ok with id",
              reply.startswith("OK memory added id=mem-"), reply)
        mem_id = reply.split("id=")[1].split()[0]
        c.send("MEMORY list")
        lines = read_until_final(c)
        check("memory list shows entry",
              any("posts reels on Fridays" in l for l in lines) and
              lines[-1] == "OK memory=on count=1", str(lines))

        # 21n. Catalog + memory reach a session backend as a
        #      HISTORY line; INVOKE/STATE OBSERVE lines return.
        c.send("SELECT invoke-ai")
        c.readline()
        c.send('SESSION invoke files search_files {"query": "beach"}')
        reply = c.readline()
        check("backend INVOKE session ok",
              reply.startswith("OK backend=invoke-ai allowed=1"),
              reply)
        payload = invoke_payload.read_text()
        check("catalog delivered as HISTORY line before task",
              "HISTORY user [system] App action catalog" in payload
              and "CATALOG {" in payload and
              '"send_message"' in payload and
              "system.settings" not in payload, payload[:400])
        check("memory delivered with catalog (opt-in on)",
              "MEMORY [" in payload and
              "posts reels on Fridays" in payload, payload[:400])
        observe = invoke_observe.read_text().strip()
        check("backend got OBSERVE ok",
              observe.startswith("OBSERVE ok app=files "
                                 "action=search_files"), observe)
        c.send("SESSION state tokrah")
        reply = c.readline()
        check("backend STATE session ok",
              reply.startswith("OK backend=invoke-ai allowed=1"),
              reply)
        observe = invoke_observe.read_text().strip()
        check("backend got OBSERVE state",
              observe.startswith("OBSERVE state app=tokrah") and
              "signedInAs" in observe, observe)
        c.send('SESSION invoke tokrah send_message '
               '{"to": "shan", "body": "parked"}')
        reply = c.readline()
        check("backend sensitive counts denied (parked)",
              "allowed=0 denied=1" in reply, reply)
        observe = invoke_observe.read_text().strip()
        check("backend got OBSERVE consent_required",
              observe.startswith("OBSERVE consent_required id="),
              observe)
        consent_id = observe.split("id=")[1].split()[0]
        c.send(f"CONSENT {consent_id} allow")
        check("shell answers backend-parked consent",
              c.readline().startswith("OK consent id="))
        c.send("MEMORY delete " + mem_id)
        check("memory delete ok",
              c.readline().startswith("OK memory deleted"))
        c.send("MEMORY disable")
        check("memory disable ok",
              c.readline() == "OK memory=off count=0")

        # 21o. Receipts verb + audit fail-closed.
        c.send("RECEIPTS 3")
        lines = read_until_final(c)
        recs = [json.loads(l[8:]) for l in lines
                if l.startswith("RECEIPT ")]
        check("RECEIPTS returns last n as JSON lines",
              len(recs) == 3 and lines[-1] == "OK receipts=3",
              str(lines))
        before = len(sdk_requests)
        s21_audit.rename(s21 / "audit.bak")
        s21_audit.mkdir()
        c.send('INVOKE files search_files {"query": "x"}')
        reply = c.readline()
        check("audit unwritable refuses invoke (fail-closed)",
              reply.startswith("ERR audit_unavailable"), reply)
        check("fail-closed invoke never reached the app",
              len(sdk_requests) == before)
        s21_audit.rmdir()
        (s21 / "audit.bak").rename(s21_audit)
        c.close()
    finally:
        sdk_stop.set()
        aid21.send_signal(signal.SIGTERM)
        try:
            aid21.wait(timeout=5)
        except subprocess.TimeoutExpired:
            aid21.kill()
            aid21.wait()
        s21_log.close()
        s21_appd.close()
        s21_statusd.close()

    fake_bridge.close()


    print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURES: {FAILURES}")
        print(f"work dir kept at {tmp}")
        print("aid log:")
        print((tmp / "aid.log").read_text(errors="replace"))
        return 1
    print("ALL AID TESTS PASS")
    shutil.rmtree(tmp, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
