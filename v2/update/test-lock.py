#!/usr/bin/env python3
"""Host-side tests for the P2 `sevyn lock` verbs (v2/update/sevyn.c):
the passcode record (/data/lock/passcode, 0600) + set-passcode /
status / lock (spawn) / clear-passcode.

Builds the CLI with the host gcc, then drives it with a record path
under a temp dir (SEVYN_LOCK_RECORD_PATH — the same env_or pattern
as SEVYN_SETTINGS_PATH) and a fake lock client (SEVYN_LOCK_CLIENT).
No QEMU, no Genesis — the guest end-to-end flow (real lock client,
session lock) is the P7 m-lock-check; this file proves the record
and the verbs.

Coverage:
- record round-trip (set -> status -> change with the current code
  -> the new code is the current one), file mode 0600, parent dir
  0700, record format (v / iterations / salt / hash), and the
  passcode appearing nowhere on disk or in any output;
- rejected codes (wrong length, non-numeric, entry != confirm,
  wrong current code) leave the record byte-identical;
- torn-write: a stale temp file is ignored; a truncated / garbage /
  wrong-version record reads as corrupt (fail closed, never "no
  passcode"), and clear-passcode recovers from it;
- `sevyn lock` refuses with no record, fails cleanly with no client,
  and spawns the client with --lock when one exists (exit code
  propagated);
- `sevyn lock verify-code` (P3): one code on stdin, exit 0 on match,
  1 on mismatch or malformed input, 2 with no/corrupt record — and
  the code appears in no output; `sevyn lock --die-after-ms <n>`
  (P3 test hook) forwards the flag to the client and rejects bad
  values with usage;
- wrong-code timing: a small C harness #includes sevyn.c and times
  lock_verify_code on the right code vs a wrong one — both must run
  the full iteration count, so the costs must be close, and one
  check must cost real time (tens of ms at 50,000 iterations).
- live locked state (P5): `sevyn lock status` asks the compositor
  over the bridge socket (`lock-status` op) — a fake bridge
  reporting locked:true reads `locked: yes`, locked:false reads
  `locked: no`, and no bridge at all still reads `locked: no`
  (no compositor, no live lock).

Run: python3 v2/update/test-lock.py
Exit 0 = all checks pass.
"""
import os
import re
import socket
import stat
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


def run(binary, args, inp=None, extra_env=None, timeout=60):
    env = dict(os.environ)
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [str(binary)] + args, input=inp, capture_output=True,
        text=True, timeout=timeout, env=env)


class FakeBridge(threading.Thread):
    """A fake compositor bridge socket: answers the `lock-status`
    op with the test's current locked flag (P5). daemon=True so
    the process can exit even if the thread is stuck in accept()."""

    def __init__(self, sock_path):
        super().__init__(daemon=True)
        self.sock_path = sock_path
        self.lock = threading.Lock()
        self.locked = False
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
            self.locked = locked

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
                    if line:
                        self.requests.append(line)
                    locked = self.locked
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


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-lock-test-"))
    binary = tmp / "sevyn"
    record = tmp / "lock" / "passcode"
    base_env = {"SEVYN_LOCK_RECORD_PATH": str(record)}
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

    # --- status / lock with no record ---------------------------------
    r = run(binary, ["lock", "status"], extra_env=base_env)
    check("status with no record: exit 0", r.returncode == 0, r.stderr)
    check("status with no record: passcode no",
          r.stdout == "passcode: no\nlocked: no\n", repr(r.stdout))
    r = run(binary, ["lock"], extra_env=base_env)
    check("lock with no record: exit 1", r.returncode == 1, r.stdout)
    check("lock with no record: plain message",
          "no passcode set" in r.stderr, r.stderr)
    r = run(binary, ["lock", "bogus"], extra_env=base_env)
    check("lock with unknown subverb: usage", r.returncode == 1)
    r = run(binary, ["help"], extra_env=base_env)
    check("help lists the lock verbs",
          "sevyn lock set-passcode" in r.stdout and
          "sevyn lock clear-passcode" in r.stdout, r.stdout[:200])

    # --- set-passcode: round-trip --------------------------------------
    r = run(binary, ["lock", "set-passcode"], inp="123456\n123456\n",
            extra_env=base_env)
    check("set-passcode fresh: exit 0", r.returncode == 0, r.stderr)
    check("set-passcode fresh: stdout is just the confirmation",
          r.stdout == "passcode set\n", repr(r.stdout))
    check("set-passcode fresh: prompts carry no secret",
          "123456" not in r.stderr, r.stderr)
    check("record file exists", record.exists())
    if record.exists():
        mode = stat.S_IMODE(record.stat().st_mode)
        check("record file is 0600", mode == 0o600, oct(mode))
        dmode = stat.S_IMODE(record.parent.stat().st_mode)
        check("record dir is 0700", dmode == 0o700, oct(dmode))
        text = record.read_text()
        check("record has v=1", text.startswith("v=1\n"), repr(text[:20]))
        m = re.fullmatch(
            r"v=1\niterations=50000\nsalt=[0-9a-f]{32}\n"
            r"hash=[0-9a-f]{64}\n", text)
        check("record format is v/iterations/salt/hash", m is not None,
              repr(text))
        check("passcode is nowhere in the record",
              "123456" not in text)
        check("no temp file left behind",
              list(record.parent.glob(".passcode.tmp.*")) == [])
        salt = re.search(r"salt=([0-9a-f]{32})", text).group(1)
        digest = re.search(r"hash=([0-9a-f]{64})", text).group(1)
        check("salt and hash differ", salt != digest[:32])
    r = run(binary, ["lock", "status"], extra_env=base_env)
    check("status after set: exit 0", r.returncode == 0, r.stderr)
    check("status after set: passcode yes",
          r.stdout == "passcode: yes\nlocked: no\n", repr(r.stdout))
    if record.exists():
        text = record.read_text()
        salt = re.search(r"salt=([0-9a-f]{32})", text).group(1)
        digest = re.search(r"hash=([0-9a-f]{64})", text).group(1)
        check("status output carries no secret material",
              salt not in r.stdout and digest not in r.stdout and
              "123456" not in r.stdout and "123456" not in r.stderr)

    # --- live locked state (P5): the compositor's lock-status op ---
    # `status` reports the LIVE state, not just the record: a fake
    # bridge saying locked reads yes, saying unlocked reads no,
    # and no bridge at all (the earlier checks) reads no.
    bridge_sock = tmp / "compositor.sock"
    bridge = FakeBridge(str(bridge_sock))
    bridge.start()
    bridge_env = {**base_env,
                  "SEVYN_COMPOSITOR_SOCK": str(bridge_sock)}
    try:
        bridge.set_locked(True)
        r = run(binary, ["lock", "status"], extra_env=bridge_env)
        check("status with bridge locked: exit 0",
              r.returncode == 0, r.stderr)
        check("status with bridge locked: locked yes",
              r.stdout == "passcode: yes\nlocked: yes\n", repr(r.stdout))
        bridge.set_locked(False)
        r = run(binary, ["lock", "status"], extra_env=bridge_env)
        check("status with bridge unlocked: exit 0",
              r.returncode == 0, r.stderr)
        check("status with bridge unlocked: locked no",
              r.stdout == "passcode: yes\nlocked: no\n", repr(r.stdout))
        check("status asked the bridge for lock-status",
              all('"op":"lock-status"' in req
                  for req in bridge.requests) and bridge.requests,
              str(bridge.requests))
    finally:
        bridge.close()

    # --- rejected codes leave the record byte-identical ---------------
    before = record.read_bytes()
    for name, inp in [
            ("mismatched confirm", "123456\n654321\n"),
            ("5 digits", "12345\n12345\n"),
            ("7 digits", "1234567\n1234567\n"),
            ("non-numeric", "12ab56\n12ab56\n"),
            ("empty entry", "\n\n")]:
        r = run(binary, ["lock", "set-passcode"], inp=inp,
                extra_env=base_env)
        check(f"set-passcode {name}: exit 1", r.returncode == 1,
              f"rc={r.returncode} out={r.stdout!r} err={r.stderr!r}")
    check("rejected codes leave the record unchanged",
          record.read_bytes() == before)
    r = run(binary, ["lock", "set-passcode"],
            inp="000000\n654321\n654321\n", extra_env=base_env)
    check("wrong current code: exit 1", r.returncode == 1, r.stderr)
    check("wrong current code: plain message",
          "incorrect" in r.stderr, r.stderr)
    check("wrong current code leaves the record unchanged",
          record.read_bytes() == before)

    # --- change with the right current code ---------------------------
    r = run(binary, ["lock", "set-passcode"],
            inp="123456\n654321\n654321\n", extra_env=base_env)
    check("change with current code: exit 0", r.returncode == 0, r.stderr)
    check("change rewrites the record",
          record.read_bytes() != before)
    after_change = record.read_bytes()
    # The old code is no longer the current one; the new one is.
    r = run(binary, ["lock", "set-passcode"],
            inp="123456\n111111\n111111\n", extra_env=base_env)
    check("old code rejected after change", r.returncode == 1)
    r = run(binary, ["lock", "set-passcode"],
            inp="654321\n123456\n123456\n", extra_env=base_env)
    check("new code accepted as current", r.returncode == 0, r.stderr)
    check("second change rewrites the record again",
          record.read_bytes() != after_change)

    # --- argv form: the Terminal app + Settings path -------------------
    # Same backend as the stdin form (one backend, two frontends):
    # the exec bridge gives the child stdin /dev/null, so the
    # prompt cannot be read there. The codes travel on argv and are
    # wiped at once; they must never appear in any output.
    r = run(binary, ["lock", "clear-passcode"], extra_env=base_env)
    check("argv tests start clean: clear exit 0", r.returncode == 0,
          r.stderr)
    r = run(binary, ["lock", "set-passcode", "123456", "123456"],
            extra_env=base_env)
    check("argv fresh set: exit 0", r.returncode == 0, r.stderr)
    check("argv fresh set: stdout is just the confirmation",
          r.stdout == "passcode set\n", repr(r.stdout))
    check("argv fresh set: codes in no output",
          "123456" not in r.stdout and "123456" not in r.stderr)
    r = run(binary, ["lock", "status"], extra_env=base_env)
    check("argv set is visible to status",
          r.stdout == "passcode: yes\nlocked: no\n", repr(r.stdout))
    before_argv = record.read_bytes()
    r = run(binary, ["lock", "set-passcode", "654321", "654321"],
            extra_env=base_env)
    check("argv set with a record: exit 1", r.returncode == 1, r.stderr)
    check("argv set with a record: names the 3-arg form",
          "lock set-passcode <current>" in r.stderr, r.stderr)
    check("argv set with a record: record unchanged",
          record.read_bytes() == before_argv)
    r = run(binary, ["lock", "set-passcode", "000000", "654321", "654321"],
            extra_env=base_env)
    check("argv change wrong current: exit 1", r.returncode == 1, r.stderr)
    check("argv change wrong current: plain message",
          "incorrect" in r.stderr, r.stderr)
    check("argv change wrong current: record unchanged",
          record.read_bytes() == before_argv)
    r = run(binary, ["lock", "set-passcode", "123456", "654321", "111111"],
            extra_env=base_env)
    check("argv change mismatched confirm: exit 1", r.returncode == 1,
          r.stderr)
    check("argv change mismatched confirm: plain message",
          "do not match" in r.stderr, r.stderr)
    check("argv change mismatched confirm: record unchanged",
          record.read_bytes() == before_argv)
    r = run(binary, ["lock", "set-passcode", "123456", "654321", "654321"],
            extra_env=base_env)
    check("argv change right current: exit 0", r.returncode == 0, r.stderr)
    check("argv change right current: codes in no output",
          "123456" not in r.stdout and "123456" not in r.stderr and
          "654321" not in r.stdout and "654321" not in r.stderr)
    check("argv change rewrites the record",
          record.read_bytes() != before_argv)
    before_bad = record.read_bytes()
    r = run(binary, ["lock", "set-passcode", "654321", "12345", "12345"],
            extra_env=base_env)
    check("argv 5-digit codes: exit 1", r.returncode == 1, r.stderr)
    check("argv 5-digit codes: plain message",
          "exactly 6 digits" in r.stderr, r.stderr)
    check("argv 5-digit codes: record unchanged",
          record.read_bytes() == before_bad)
    r = run(binary, ["lock", "set-passcode", "123456"],
            extra_env=base_env)
    check("argv one code: usage (exit 1)", r.returncode == 1, r.stderr)
    check("argv one code: usage names the forms",
          "set-passcode" in r.stderr, r.stderr[:200])
    r = run(binary, ["help"], extra_env=base_env)
    check("help names the argv forms",
          "<new> <confirm>" in r.stdout, r.stdout[:400])
    # The stdin failure now names the argv form (the Terminal app's
    # stdin is /dev/null, so the prompt can never be read there).
    # With a record present the current-code read fails first.
    r = run(binary, ["lock", "set-passcode"], inp="",
            extra_env=base_env)
    check("stdin EOF with record: exit 1", r.returncode == 1, r.stderr)
    check("stdin EOF with record: names the argv form",
          "lock set-passcode <current>" in r.stderr, r.stderr)
    check("stdin EOF with record: names Settings",
          "Settings" in r.stderr, r.stderr)
    r = run(binary, ["lock", "clear-passcode"], extra_env=base_env)
    check("stdin EOF test: clear exit 0", r.returncode == 0, r.stderr)
    r = run(binary, ["lock", "set-passcode"], inp="",
            extra_env=base_env)
    check("stdin EOF with no record: exit 1", r.returncode == 1, r.stderr)
    check("stdin EOF with no record: names the argv form",
          "lock set-passcode <6-digit code>" in r.stderr, r.stderr)
    check("stdin EOF with no record: names Settings",
          "Settings" in r.stderr, r.stderr)
    r = run(binary, ["lock", "set-passcode", "123456", "123456"],
            extra_env=base_env)
    check("argv tests end with a record set", r.returncode == 0, r.stderr)

    # --- torn-write: stale temp, truncated, garbage, bad version ------
    stale = record.parent / ".passcode.tmp.99999"
    stale.write_text("v=1\niterations=50000\nsalt=00\nhash=00\n")
    r = run(binary, ["lock", "status"], extra_env=base_env)
    check("stale temp file is ignored",
          r.returncode == 0 and r.stdout.startswith("passcode: yes"),
          repr(r.stdout))
    stale.unlink()
    good = record.read_bytes()
    for name, bad in [
            ("truncated record", good[: len(good) // 2]),
            ("garbage record", b"not a passcode record\n"),
            ("wrong version", good.replace(b"v=1\n", b"v=2\n", 1)),
            ("bad iterations", good.replace(b"iterations=50000",
                                            b"iterations=7", 1)),
            ("short salt", good.replace(b"salt=", b"salt=00", 1))]:
        record.write_bytes(bad)
        r = run(binary, ["lock", "status"], extra_env=base_env)
        check(f"{name}: status reports corrupt, exit 1",
              r.returncode == 1 and
              r.stdout == "passcode: corrupt\nlocked: no\n",
              f"rc={r.returncode} out={r.stdout!r}")
        r = run(binary, ["lock", "set-passcode"],
                inp="123456\n123456\n", extra_env=base_env)
        check(f"{name}: set-passcode refuses (fail closed)",
              r.returncode == 1 and "unreadable" in r.stderr, r.stderr)
        r = run(binary, ["lock"], extra_env=base_env)
        check(f"{name}: lock refuses (fail closed)",
              r.returncode == 1 and "unreadable" in r.stderr, r.stderr)
    r = run(binary, ["lock", "clear-passcode"], extra_env=base_env)
    check("clear-passcode recovers from a corrupt record",
          r.returncode == 0 and r.stdout == "passcode cleared\n",
          repr(r.stdout))
    check("record is gone after clear", not record.exists())
    r = run(binary, ["lock", "status"], extra_env=base_env)
    check("status after clear: passcode no",
          r.returncode == 0 and r.stdout == "passcode: no\nlocked: no\n",
          repr(r.stdout))
    r = run(binary, ["lock", "clear-passcode"], extra_env=base_env)
    check("clear-passcode is idempotent", r.returncode == 0, r.stderr)

    # --- `sevyn lock` spawn -------------------------------------------
    r = run(binary, ["lock", "set-passcode"], inp="123456\n123456\n",
            extra_env=base_env)
    check("re-set for the spawn tests", r.returncode == 0, r.stderr)
    r = run(binary, ["lock"], extra_env=base_env)
    check("lock with no client binary: exit 1", r.returncode == 1)
    check("lock with no client binary: plain message",
          "lock client not available" in r.stderr, r.stderr)
    fake = tmp / "fake-lock-client"
    marker = tmp / "client-args.txt"
    fake.write_text(
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + str(marker) + "\"\n"
        "exit 0\n")
    fake.chmod(0o755)
    env_client = dict(base_env)
    env_client["SEVYN_LOCK_CLIENT"] = str(fake)
    r = run(binary, ["lock"], extra_env=env_client)
    check("lock spawns the client: exit 0", r.returncode == 0, r.stderr)
    check("lock spawns the client with --lock",
          marker.exists() and marker.read_text().strip() == "--lock",
          marker.read_text() if marker.exists() else "<missing>")
    fake.write_text("#!/bin/sh\nexit 3\n")
    fake.chmod(0o755)
    r = run(binary, ["lock"], extra_env=env_client)
    check("lock propagates a failing client as exit 1",
          r.returncode == 1, f"rc={r.returncode}")

    # --- `sevyn lock verify-code` (P3 client path) ----------------------
    r = run(binary, ["lock", "verify-code"], inp="123456\n",
            extra_env=base_env)
    check("verify-code right code: exit 0", r.returncode == 0,
          f"rc={r.returncode} out={r.stdout!r} err={r.stderr!r}")
    check("verify-code prints nothing on match",
          r.stdout == "" and r.stderr == "", repr(r.stdout + r.stderr))
    r = run(binary, ["lock", "verify-code"], inp="000000\n",
            extra_env=base_env)
    check("verify-code wrong code: exit 1", r.returncode == 1,
          f"rc={r.returncode}")
    for name, inp in [
            ("malformed (5 digits)", "12345\n"),
            ("malformed (non-numeric)", "12ab56\n"),
            ("malformed (empty)", "\n")]:
        r = run(binary, ["lock", "verify-code"], inp=inp,
                extra_env=base_env)
        check(f"verify-code {name}: exit 1 (mismatch, never a match)",
              r.returncode == 1, f"rc={r.returncode}")
    r = run(binary, ["lock", "verify-code"], inp="123456\n",
            extra_env=base_env)
    check("verify-code output carries no secret material",
          "123456" not in r.stdout and "123456" not in r.stderr)
    r = run(binary, ["lock", "clear-passcode"], extra_env=base_env)
    check("clear for the no-record verify test", r.returncode == 0)
    r = run(binary, ["lock", "verify-code"], inp="123456\n",
            extra_env=base_env)
    check("verify-code with no record: exit 2 (fail closed)",
          r.returncode == 2, f"rc={r.returncode}")
    record.write_bytes(b"not a passcode record\n")
    r = run(binary, ["lock", "verify-code"], inp="123456\n",
            extra_env=base_env)
    check("verify-code with a corrupt record: exit 2 (fail closed)",
          r.returncode == 2, f"rc={r.returncode}")
    r = run(binary, ["lock", "clear-passcode"], extra_env=base_env)
    check("clear recovers from the corrupt record", r.returncode == 0)
    r = run(binary, ["lock", "set-passcode"], inp="123456\n123456\n",
            extra_env=base_env)
    check("re-set after the verify tests", r.returncode == 0, r.stderr)

    # --- `sevyn lock --die-after-ms` (P3 test hook) ---------------------
    marker.unlink(missing_ok=True)
    fake.write_text(
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + str(marker) + "\"\n"
        "exit 0\n")
    fake.chmod(0o755)
    r = run(binary, ["lock", "--die-after-ms", "8000"],
            extra_env=env_client)
    check("lock --die-after-ms forwards the flag: exit 0",
          r.returncode == 0, r.stderr)
    check("lock --die-after-ms forwards --lock + the flag",
          marker.exists() and
          marker.read_text().strip() == "--lock\n--die-after-ms\n8000",
          marker.read_text() if marker.exists() else "<missing>")
    for name, args in [
            ("non-numeric value", ["lock", "--die-after-ms", "soon"]),
            ("zero value", ["lock", "--die-after-ms", "0"]),
            ("over-cap value", ["lock", "--die-after-ms", "600001"]),
            ("missing value", ["lock", "--die-after-ms"]),
            ("unknown flag", ["lock", "--bogus"])]:
        r = run(binary, args, extra_env=env_client)
        check(f"lock {name}: usage (exit 1)",
              r.returncode == 1, f"rc={r.returncode}")

    # --- REPL dispatch ---------------------------------------------------
    r = run(binary, [], inp="lock status\nexit\n", extra_env=base_env)
    check("REPL dispatches lock status",
          r.returncode == 0 and "passcode: yes" in r.stdout, repr(r.stdout))

    # --- lock settings (P4: lockTimeout + lockAtBoot) --------------------
    # The idle auto-lock delay and the boot-lock toggle live in the
    # settings store (SEVYN_SETTINGS_PATH override, like the record
    # path above): defaults 7 min / on, validated on write, unknown
    # keys and out-of-range values rejected with no file change.
    settings = tmp / "settings.json"
    settings_env = dict(base_env)
    settings_env["SEVYN_SETTINGS_PATH"] = str(settings)
    r = run(binary, ["settings", "get", "lockTimeout"],
            extra_env=settings_env)
    check("lockTimeout defaults to 7",
          r.returncode == 0 and r.stdout == "lockTimeout=7\n", repr(r.stdout))
    r = run(binary, ["settings", "get", "lockAtBoot"],
            extra_env=settings_env)
    check("lockAtBoot defaults to 1",
          r.returncode == 0 and r.stdout == "lockAtBoot=1\n", repr(r.stdout))
    r = run(binary, ["settings", "set", "lockTimeout", "15"],
            extra_env=settings_env)
    check("lockTimeout set 15: exit 0", r.returncode == 0, r.stderr)
    r = run(binary, ["settings", "get", "lockTimeout"],
            extra_env=settings_env)
    check("lockTimeout reads back 15",
          r.stdout == "lockTimeout=15\n", repr(r.stdout))
    r = run(binary, ["settings", "set", "lockTimeout", "0"],
            extra_env=settings_env)
    check("lockTimeout 0 (never) is valid", r.returncode == 0, r.stderr)
    r = run(binary, ["settings", "set", "lockAtBoot", "0"],
            extra_env=settings_env)
    check("lockAtBoot set 0: exit 0", r.returncode == 0, r.stderr)
    r = run(binary, ["settings", "get", "lockAtBoot"],
            extra_env=settings_env)
    check("lockAtBoot reads back 0",
          r.stdout == "lockAtBoot=0\n", repr(r.stdout))
    before = settings.read_text() if settings.exists() else ""
    for name, args in [
            ("lockTimeout 121 over cap",
             ["settings", "set", "lockTimeout", "121"]),
            ("lockTimeout negative",
             ["settings", "set", "lockTimeout", "-1"]),
            ("lockTimeout non-numeric",
             ["settings", "set", "lockTimeout", "soon"]),
            ("lockAtBoot 2",
             ["settings", "set", "lockAtBoot", "2"])]:
        r = run(binary, args, extra_env=settings_env)
        check(f"{name}: rejected (exit 1)",
              r.returncode == 1, f"rc={r.returncode}")
    after = settings.read_text() if settings.exists() else ""
    check("rejected lock settings leave the file unchanged",
          before == after)

    # --- wrong-code timing (C harness over the real verify path) -------
    # The harness #includes sevyn.c (renaming its main) and calls the
    # static lock_verify_code directly, so the timing covers exactly
    # the code the lock client path uses — full iterations, constant-
    # time compare, on both outcomes. It warms up once (cold caches
    # make the first call in a process systematically slower), then
    # times five interleaved right/wrong pairs and reports medians,
    # so a loaded runner cannot skew one side alone.
    harness_c = tmp / "test-lock-verify.c"
    harness = tmp / "test-lock-verify"
    harness_c.write_text(
        "#define main sevyn_unused_main\n"
        f"#include \"{SEVYN_C}\"\n"
        "#undef main\n"
        "#include <stdio.h>\n"
        "#include <string.h>\n"
        "#include <time.h>\n"
        "static double now_ms(void) {\n"
        "    struct timespec ts;\n"
        "    clock_gettime(CLOCK_MONOTONIC, &ts);\n"
        "    return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;\n"
        "}\n"
        "static double median5(double v[5]) {\n"
        "    for (int i = 0; i < 5; i++)\n"
        "        for (int j = i + 1; j < 5; j++)\n"
        "            if (v[j] < v[i]) {\n"
        "                double t = v[i];\n"
        "                v[i] = v[j];\n"
        "                v[j] = t;\n"
        "            }\n"
        "    return v[2];\n"
        "}\n"
        "int main(int argc, char **argv) {\n"
        "    if (argc != 3) return 2;\n"
        "    (void)lock_verify_code(argv[1]);\n"
        "    double r[5], w[5];\n"
        "    for (int i = 0; i < 5; i++) {\n"
        "        double t0 = now_ms();\n"
        "        int right = lock_verify_code(argv[1]);\n"
        "        double t1 = now_ms();\n"
        "        int wrong = lock_verify_code(argv[2]);\n"
        "        double t2 = now_ms();\n"
        "        if (right != 1 || wrong != 0) return 1;\n"
        "        r[i] = t1 - t0;\n"
        "        w[i] = t2 - t1;\n"
        "    }\n"
        "    printf(\"right_ms=%.1f wrong_ms=%.1f\\n\",\n"
        "           median5(r), median5(w));\n"
        "    return 0;\n"
        "}\n")
    build_h = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(harness),
         str(harness_c), "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True, env=build_env)
    check("verify harness compiles", build_h.returncode == 0,
          build_h.stderr[:500])
    if build_h.returncode == 0:
        for _ in range(2):
            r = run(harness, ["123456", "000000"], extra_env=base_env)
            m = re.fullmatch(
                r"right_ms=([0-9.]+) wrong_ms=([0-9.]+)\n", r.stdout)
            check("verify harness: right ok, wrong rejected, "
                  "timing line parses",
                  r.returncode == 0 and m is not None,
                  f"rc={r.returncode} {r.stdout!r} {r.stderr!r}")
            if m:
                mean_right = float(m.group(1))
                mean_wrong = float(m.group(2))
                mean = (mean_right + mean_wrong) / 2
                print(f"  info: verify right={mean_right:.1f} ms "
                      f"wrong={mean_wrong:.1f} ms (medians)")
                check("one check costs real time (>5 ms)",
                      mean > 5, f"mean={mean:.1f} ms")
                check("one check is not slow (>2 s would stall unlock)",
                      mean < 2000, f"mean={mean:.1f} ms")
                check("wrong code costs the same as a right code",
                      abs(mean_wrong - mean_right) / mean < 0.5,
                      f"right={mean_right:.1f} wrong={mean_wrong:.1f}")

    print("FAILURES:", FAILURES)
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
