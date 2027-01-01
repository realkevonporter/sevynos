#!/usr/bin/env python3
"""Host-side tests for sevyn-appd (v2/loader/sevyn-appd.c).

Builds the loader + appd with the host gcc, then drives appd against
a scratch tree with a FAKE host binary (a shell script that logs its
args, prints the APP READY line, then sleeps or exits per
FAKE_HOST_MODE). No QEMU, no Hermes — the CI harness (m3-check)
covers the guest end to end.

Run: python3 v2/loader/test-appd.py
Exit 0 = all checks pass.
"""
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOADER_C = HERE / "sevyn-loader.c"
JSON_C = HERE / "json.c"
APPD_C = HERE / "sevyn-appd.c"
SIGN_C = HERE / "ed25519-sign.c"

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


def wait_stopped(sub, app_id, remaining, timeout=15.0):
    """Wait for the STOPPED event for app_id carrying `remaining`.

    Reads EVENT STOPPED lines until one matches (id, remaining).
    Lines that do not match are kept in a spill buffer on the
    client (sub.stopped_spill) instead of being discarded, so a
    later wait_stopped call can still match them: a spontaneous
    "EVENT STOPPED notes 0 1" read while waiting for files must
    still be there for the notes checks afterwards. The exit
    reason is deliberately NOT matched: under load a host can
    already have exited on its own (its sleep expiring) before
    CLOSE is processed, so the daemon correctly reports reason
    "0" instead of "signal 15" — and a stale line from an earlier
    close can also be ahead in the stream. Either one used to be
    taken by the old single read_until("EVENT STOPPED") == <exact
    string>, failing all three section-9 checks at once (4 hits:
    main 041749b7 M12, #203 m8 head 01b641d4, #207 M12, #208 m4
    head fd747b63). Reproduced locally 2/40 runs (and again with
    full stream capture): a 41 s run let the 30 s sleeps expire
    mid-section-9, and the stream read ["EVENT STOPPED notes 0 1",
    "EVENT STOPPED notes signal 15 0", "EVENT STOPPED files 0 0"]
    — the first line shifted every later read by one. The
    remaining count is the bookkeeping under test, so it is still
    asserted exactly; the reason is timing-dependent under load.
    Returns (line, seen); line is "" on timeout.
    """
    deadline = time.time() + timeout

    def matches(line):
        parts = line.split(" ")
        return (len(parts) >= 4 and parts[2] == app_id and
                parts[-1] == str(remaining))

    spill = getattr(sub, "stopped_spill", None)
    if spill is None:
        spill = sub.stopped_spill = []
    for i, line in enumerate(spill):
        if matches(line):
            del spill[i]
            return line, list(spill)
    seen = list(spill)
    try:
        while time.time() < deadline:
            line = sub.read_until(
                "EVENT STOPPED", timeout=max(deadline - time.time(), 0.1))
            seen.append(line)
            if matches(line):
                return line, seen
            spill.append(line)
    except (socket.timeout, EOFError):
        pass
    finally:
        sub.s.settimeout(10)
    return "", seen


def sha256_hex(data: bytes) -> str:
    import hashlib
    return hashlib.sha256(data).hexdigest()


def b64(data: bytes) -> str:
    import base64
    return base64.b64encode(data).decode()


class SockClient:
    """Line-based Unix socket client with a small receive buffer."""

    def __init__(self, path):
        self.s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.s.connect(path)
        self.s.settimeout(10)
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

    def read_until(self, prefix, timeout=30.0):
        # 30 s, not 10 s: host-side, under load the daemon can take
        # >10 s to emit the next event even after ~100 assertions
        # passed (EVENT STOPPED TimeoutError on recv — #143 M5 att2
        # job 136860174176, #148 M9 att1 job 136949866868,
        # #148 M11 att1). The wait exits on the first matching line,
        # so a healthy run pays nothing extra.
        self.s.settimeout(timeout)
        while True:
            line = self.readline()
            if line.startswith(prefix):
                return line

    def drain(self, timeout=0.5):
        """Drop buffered lines (stale events from earlier sections)."""
        self.s.settimeout(timeout)
        try:
            while True:
                self.readline()
        except (socket.timeout, EOFError):
            pass
        finally:
            self.s.settimeout(10)

    def close(self):
        self.s.close()


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-appd-test-"))
    print(f"work dir: {tmp}")
    loader_bin = tmp / "sevyn-loader"
    appd_bin = tmp / "sevyn-appd"
    sign_bin = tmp / "ed25519-sign"
    for src, out in (([LOADER_C, JSON_C, HERE / "verify.c"], loader_bin),
                     ([APPD_C, JSON_C], appd_bin),
                     ([SIGN_C], sign_bin)):
        build = subprocess.run(
            ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(out),
             *[str(p) for p in src], "-lcrypto"]
            if out != appd_bin else
            ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(out),
             *[str(p) for p in src]],
            capture_output=True, text=True)
        if build.returncode != 0:
            print(f"FAIL: build of {out.name} failed")
            print(build.stdout)
            print(build.stderr)
            return 1
    print("  ok: loader + appd + sign helper build clean (-Wall -Wextra)")

    apps = tmp / "apps"
    pristine = tmp / "pristine"
    trusted = tmp / "trusted"
    run = tmp / "run"
    for d in (apps, pristine, trusted, run):
        d.mkdir()
    sock_path = tmp / "appd.sock"
    ctl_path = tmp / "ctl"
    os.mkfifo(ctl_path)
    fake_host_log = tmp / "fake-host.log"

    # Trusted keypair for the terminal system app.
    priv = tmp / "trusted.pem"
    pub_der = tmp / "trusted.der"
    subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519",
                    "-out", str(priv)], check=True, capture_output=True)
    subprocess.run(["openssl", "pkey", "-in", str(priv), "-pubout",
                    "-outform", "DER", "-out", str(pub_der)],
                   check=True, capture_output=True)
    pub = pub_der.read_bytes()[-32:]
    key_id = sha256_hex(pub)[:16]
    (trusted / (key_id + ".pub")).write_bytes(pub)

    def make_bundle(out_path, *, app_id, name, version="1.0.0",
                    system=False, protected=False, permissions=None,
                    sign=False, single_instance=True, native=False,
                    binary=None, window=None, kind=None, slot=None,
                    dock_position=None, pwa=None):
        import hashlib
        entry = b"FAKE-HBC-" + app_id.encode()
        manifest = {
            "id": app_id, "name": name, "version": version,
            "entry": "native" if native else "app.hbc",
            "color": "#3b82f6", "glyph": "F",
            "system": system, "protected": protected,
            "permissions": permissions or [],
            "bundleHash": hashlib.sha256(entry).hexdigest(),
            "singleInstance": single_instance,
        }
        if native:
            manifest["native"] = True
            manifest["binary"] = binary
        if window is not None:
            manifest["window"] = window
        if kind is not None:
            manifest["kind"] = kind
        if slot is not None:
            manifest["slot"] = slot
        if dock_position is not None:
            manifest["dockPosition"] = dock_position
        if pwa is not None:
            manifest["pwa"] = pwa
        if sign:
            # Signature v2 (v2/app-build/SIGNING.md): canonical
            # manifest without signature + every file's hash. The
            # bundle holds only app.hbc besides the manifest.
            import hashlib as _hl

            def canonical(value):
                if value is None:
                    return "null"
                if value is True:
                    return "true"
                if value is False:
                    return "false"
                if isinstance(value, int):
                    return str(value)
                if isinstance(value, float):
                    return repr(value)
                if isinstance(value, str):
                    return json.dumps(value, ensure_ascii=False)
                if isinstance(value, list):
                    return "[" + ",".join(
                        canonical(v) for v in value) + "]"
                return "{" + ",".join(
                    json.dumps(k, ensure_ascii=False) + ":" +
                    canonical(value[k]) for k in sorted(value)) + "}"

            files = {"app.hbc": _hl.sha256(entry).hexdigest()}
            text = ("sevyn-bundle-v2\n" + canonical(manifest) + "\n"
                    + f"app.hbc\n{files['app.hbc']}\n")
            sig = subprocess.run([str(sign_bin), str(priv)],
                                 input=text.encode(),
                                 capture_output=True, check=True).stdout
            manifest["signature"] = {
                "algorithm": "ed25519", "version": 2, "keyId": key_id,
                "publicKey": b64(pub), "value": b64(sig),
                "files": files}
        with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("manifest.json", json.dumps(manifest))
            z.writestr("app.hbc", entry)
        return manifest

    make_bundle(pristine / "files.sevyn", app_id="files", name="Files",
                permissions=["status.read"])
    make_bundle(pristine / "notes.sevyn", app_id="notes", name="Notes",
                single_instance=False)
    make_bundle(pristine / "terminal.sevyn", app_id="terminal",
                name="Terminal", system=True, protected=True, sign=True)

    # Fake host: logs args, prints the ready line, then sleeps (ok) or
    # exits 1 (crash mode). exec sleep so the pid IS the sleeper.
    fake_host = tmp / "fake-host.sh"
    fake_host.write_text(
        "#!/bin/sh\n"
        f"echo \"FAKE-HOST args: $@\" >> \"{fake_host_log}\"\n"
        f"echo \"FAKE-HOST ready-env: ${{SEVYN_SLOT_READY_FILE:-}}\""
        f" >> \"{fake_host_log}\"\n"
        # fd hygiene: a launched host must inherit NO sockets from
        # appd (its own LAUNCH connection included) — that leak
        # exhausted appd's client table on the GF65.
        f"echo \"FAKE-HOST sockets: $(ls -l /proc/self/fd 2>/dev/null"
        f" | grep -c socket)\" >> \"{fake_host_log}\"\n"
        # Slot component first-frame proof: the real host writes
        # $SEVYN_SLOT_READY_FILE after its first commit; the fake
        # writes it at startup so appd's unlink-on-reap is
        # observable.
        "if [ -n \"$SEVYN_SLOT_READY_FILE\" ]; then "
        "mkdir -p \"$(dirname \"$SEVYN_SLOT_READY_FILE\")\"; "
        "printf 'slot=fake\\nframe=1\\n' > \"$SEVYN_SLOT_READY_FILE\"; "
        "fi\n"
        "echo \"HOST app running (SEVYNOS_M3_APP_READY) $@\"\n"
        "if [ \"$FAKE_HOST_MODE\" = \"crash\" ]; then exit 1; fi\n"
        # 300 s default, matching FAKE_HOST_SLEEP in env below: a
        # host must not expire mid-test (see the env comment).
        "exec sleep \"${FAKE_HOST_SLEEP:-300}\"\n")
    fake_host.chmod(0o755)

    env = {
        **os.environ,
        "SEVYN_APPS_DIR": str(apps),
        "SEVYN_PRISTINE_DIR": str(pristine),
        "SEVYN_TRUSTED_KEYS_DIR": str(trusted),
        "SEVYN_RUN_DIR": str(run),
        "SEVYN_NATIVE_BIN_DIR": str(tmp / "bin"),
        "SEVYN_LOADER": str(loader_bin),
        "SEVYN_HOST": str(fake_host),
        "SEVYN_APPS_SOCK": str(sock_path),
        "SEVYN_APP_CTL": str(ctl_path),
        "SEVYN_APP_LOG_DIR": str(tmp / "app-logs"),
        "FAKE_HOST_MODE": "ok",
        # Hosts must not expire mid-test: a sleep that runs out
        # makes the daemon report a spontaneous STOPPED (reason
        # "0") that shifts the section-9 event reads. 300 s is
        # past the test's own 120 s per-run timeout, and it is set
        # here (not just as the script default) so an ambient
        # FAKE_HOST_SLEEP cannot shrink it.
        "FAKE_HOST_SLEEP": "300",
        "SEVYN_SESSION_PATH": str(tmp / "session.json"),
        "SEVYN_SETTINGS_PATH": str(tmp / "settings.json"),
        "SEVYN_SHELL_RUN_DIR": str(tmp / "shell-run"),
    }
    # Pre-existing 0700 app dir (pre-fix loader installs): appd must
    # normalize it to 0755 at boot so webd can traverse it.
    (apps / "browser" / "assets").mkdir(parents=True, exist_ok=True)
    for rel in ("manifest.json", "app.hbc", "assets/icon.txt"):
        (apps / "browser" / rel).write_bytes(b"bundle")
        os.chmod(apps / "browser" / rel, 0o600)
    os.chmod(apps / "browser" / "assets", 0o700)
    os.chmod(apps / "browser", 0o700)
    appd_log = open(tmp / "appd.log", "w")
    appd = subprocess.Popen([str(appd_bin)], env=env, stdout=appd_log,
                            stderr=subprocess.STDOUT)

    def log_text():
        appd_log.flush()
        return (tmp / "appd.log").read_text(errors="replace")

    try:
        # 1. appd starts and seeds the registry from pristine.
        check("appd starts", wait_for(
            "APPD ready", lambda: "APPD ready" in log_text()))
        check("seed installed files", wait_for(
            "seed files", lambda: "APPD seeded files.sevyn" in log_text()))
        check("seed installed notes", wait_for(
            "seed notes", lambda: "APPD seeded notes.sevyn" in log_text()))
        check("seed installed terminal", wait_for(
            "seed terminal",
            lambda: "APPD seeded terminal.sevyn" in log_text()))
        reg = json.loads((apps / "registry.json").read_text())
        check("appd normalized 0700 app dir to 0755",
              (apps / "browser").stat().st_mode & 0o777 == 0o755,
              oct((apps / "browser").stat().st_mode))
        # Pre-existing 0600 bundle files (zipfile-default modes) must
        # heal readable: webd reads browser/app.hbc for PWA dock.
        for rel in ("manifest.json", "app.hbc", "assets/icon.txt"):
            mode = (apps / "browser" / rel).stat().st_mode & 0o777
            check(f"appd healed browser/{rel} to 0644",
                  mode == 0o644, oct(mode))
        check("appd healed browser/assets dir to 0755",
              (apps / "browser" / "assets").stat().st_mode & 0o777 == 0o755,
              oct((apps / "browser" / "assets").stat().st_mode))
        check("seeded files app.hbc readable 0644",
              (apps / "files" / "app.hbc").stat().st_mode & 0o777 == 0o644,
              oct((apps / "files" / "app.hbc").stat().st_mode))
        check("registry seeded with 3 apps",
              {a["id"] for a in reg["apps"]} == {"files", "notes", "terminal"})
        reg_by_id = {a["id"]: a for a in reg["apps"]}
        check("registry: files is single-instance",
              reg_by_id["files"].get("singleInstance") is True)
        check("registry: notes is multi-instance",
              reg_by_id["notes"].get("singleInstance") is False)

        # 2. socket: PING + LIST.
        c = SockClient(str(sock_path))
        c.send("PING")
        check("PING -> OK pong", c.readline() == "OK pong")
        c.send("LIST")
        lines = [c.readline(), c.readline(), c.readline(), c.readline()]
        check("LIST returns all apps + OK",
              lines[0].startswith("APP files|") and
              lines[1].startswith("APP notes|") and
              lines[2].startswith("APP terminal|") and lines[3] == "OK list",
              str(lines))
        check("LIST carries single=1 for files",
              "|single=1|" in lines[0], lines[0])
        check("LIST carries single=0 for notes",
              "|single=0|" in lines[1], lines[1])

        # 3. subscribe on a second connection; LAUNCH files.
        sub = SockClient(str(sock_path))
        sub.send("SUBSCRIBE")
        check("SUBSCRIBE ok", sub.readline() == "OK subscribed")
        c.send("LAUNCH files")
        check("LAUNCH files ok",
              c.readline() == "OK launched files")
        check("EVENT LAUNCHED files",
              sub.read_until("EVENT LAUNCHED") == "EVENT LAUNCHED files")
        check("app ready line in log", wait_for(
            "APP READY", lambda: "SEVYNOS_M3_APP_READY" in log_text()))
        check("pid file written", (run / "files.pid").exists())
        # Per-app log tee: the host's stdout lands in
        # <log-dir>/<id>.log (what `sevyn app logs` reads) as well
        # as the daemon log checked above.
        files_log = tmp / "app-logs" / "files.log"
        check("per-app log written", wait_for(
            "per-app log",
            lambda: files_log.exists() and
            "SEVYNOS_M3_APP_READY" in files_log.read_text(
                errors="replace") and
            "files launched (pid" in files_log.read_text(
                errors="replace")))
        check("fake host got app args + permissions", wait_for(
            "fake host args",
            lambda: fake_host_log.exists() and
            "--app files" in fake_host_log.read_text() and
            "--name Files" in fake_host_log.read_text() and
            "--color #3b82f6" in fake_host_log.read_text() and
            "--glyph F" in fake_host_log.read_text() and
            "--permissions status.read" in fake_host_log.read_text()))

        # 4. double-launch refused; unknown id refused.
        c.send("LAUNCH files")
        check("double launch refused",
              c.readline() == "ERR already-running")
        c.send("LAUNCH nope")
        check("unknown launch refused",
              c.readline() == "ERR not-installed")

        # 5. CLOSE files; reap + STOPPED event + pid file gone.
        # A CLOSE kills with SIGTERM, so the stop reports "signal 15"
        # (a clean stop, not a crash). The trailing 0 is the
        # remaining-instance count (0: no files window left).
        c.send("CLOSE files")
        check("CLOSE files ok", c.readline() == "OK closed files")
        check("EVENT STOPPED files signal 15 0",
              sub.read_until("EVENT STOPPED") ==
              "EVENT STOPPED files signal 15 0")
        check("pid file removed", wait_for(
            "pid gone", lambda: not (run / "files.pid").exists()))
        check("APP STOPPED logged",
              "APP STOPPED files signal 15" in log_text())

        # 6. crash: host exits 1 immediately -> APP CRASHED + event.
        env["FAKE_HOST_MODE"] = "crash"
        # The fake host reads the env at exec time; appd's env is fixed
        # from its own start, so instead flip via a wrapper: rewrite
        # the fake host script to exit 1.
        fake_host.write_text(
            "#!/bin/sh\n"
            f"echo \"FAKE-HOST args: $@\" >> \"{fake_host_log}\"\n"
            "echo \"HOST app running (SEVYNOS_M3_APP_READY) $@\"\n"
            "exit 1\n")
        fake_host.chmod(0o755)
        c.send("LAUNCH files")
        check("LAUNCH crash-app ok", c.readline() == "OK launched files")
        check("EVENT CRASHED files 1 0",
              sub.read_until("EVENT CRASHED") == "EVENT CRASHED files 1 0")
        check("APP CRASHED logged", "APP CRASHED files 1" in log_text())

        # 7. socket INSTALL / UNINSTALL / REINSTALL.
        crash_bundle = tmp / "crash.sevyn"
        make_bundle(crash_bundle, app_id="crash", name="Crash")
        c.send(f"INSTALL {crash_bundle}")
        check("socket INSTALL ok",
              c.readline() == f"OK installed {crash_bundle}")
        check("EVENT INSTALLED crash",
              sub.read_until("EVENT INSTALLED") == "EVENT INSTALLED crash")
        c.send("LIST")
        got = [c.readline(), c.readline(), c.readline(), c.readline(),
               c.readline()]
        check("crash in LIST after install",
              any(l.startswith("APP crash|") for l in got), str(got))
        c.send("UNINSTALL crash")
        check("socket UNINSTALL ok",
              c.readline() == "OK uninstalled crash")
        check("EVENT UNINSTALLED crash",
              sub.read_until("EVENT UNINSTALLED") ==
              "EVENT UNINSTALLED crash")
        c.send("REINSTALL files")
        check("socket REINSTALL ok",
              c.readline() == "OK reinstalled files")

        # 7b. PWA (Add to Dock): install broadcasts EVENT INSTALLED,
        # a fresh LAUNCH opens the manifest startUrl (--open), and
        # UNINSTALL removes it like any user app.
        fake_host.write_text(
            "#!/bin/sh\n"
            f"echo \"FAKE-HOST args: $@\" >> \"{fake_host_log}\"\n"
            "echo \"HOST app running (SEVYNOS_M3_APP_READY) $@\"\n"
            "exec sleep \"${FAKE_HOST_SLEEP:-300}\"\n")
        fake_host.chmod(0o755)
        pwa_bundle = tmp / "pwa-tokrah-app-abc.sevyn"
        make_bundle(pwa_bundle, app_id="pwa-tokrah-app-abc", name="Tokrah",
                    permissions=["cli.exec"],
                    pwa={"startUrl": "https://tokrah.app/app/home",
                         "scope": "https://tokrah.app/app/",
                         "display": "standalone"})
        sub.drain()
        c.send(f"INSTALL {pwa_bundle}")
        check("pwa socket INSTALL ok",
              c.readline() == f"OK installed {pwa_bundle}")
        check("EVENT INSTALLED pwa",
              sub.read_until("EVENT INSTALLED")
              == "EVENT INSTALLED pwa-tokrah-app-abc")
        c.send("LAUNCH pwa-tokrah-app-abc")
        check("pwa LAUNCH ok",
              c.readline() == "OK launched pwa-tokrah-app-abc")
        check("pwa launch opens startUrl", wait_for(
            "pwa --open",
            lambda: "--open https://tokrah.app/app/home"
            in fake_host_log.read_text(errors="replace")))
        c.send("CLOSE pwa-tokrah-app-abc")
        check("pwa CLOSE ok",
              c.readline() == "OK closed pwa-tokrah-app-abc")
        check("pwa stopped", wait_for(
            "pwa pid gone",
            lambda: not (run / "pwa-tokrah-app-abc.pid").exists()))
        c.send("UNINSTALL pwa-tokrah-app-abc")
        check("pwa UNINSTALL ok",
              c.readline() == "OK uninstalled pwa-tokrah-app-abc")
        check("EVENT UNINSTALLED pwa",
              sub.read_until("EVENT UNINSTALLED")
              == "EVENT UNINSTALLED pwa-tokrah-app-abc")

        # 8. control serial: restore the fake host to ok mode first.
        fake_host.write_text(
            "#!/bin/sh\n"
            f"echo \"FAKE-HOST args: $@\" >> \"{fake_host_log}\"\n"
            "echo \"HOST app running (SEVYNOS_M3_APP_READY) $@\"\n"
            # 300 s default, matching FAKE_HOST_SLEEP in env: a host
            # must not expire mid-test (see the env comment).
            "exec sleep \"${FAKE_HOST_SLEEP:-300}\"\n")
        fake_host.chmod(0o755)
        ctl_w = open(ctl_path, "w")
        ctl_w.write("PING\n")
        ctl_w.flush()
        check("ctl PING -> APPD PONG", wait_for(
            "PONG", lambda: "APPD PONG" in log_text()))
        ctl_w.write("LIST\n")
        ctl_w.flush()
        check("ctl LIST logs apps", wait_for(
            "ctl LIST",
            lambda: "APPD LIST files|Files|1.0.0" in log_text()))
        ctl_w.write("LAUNCH files\n")
        ctl_w.flush()
        check("ctl LAUNCH ok", wait_for(
            "ctl LAUNCH OK",
            lambda: "APPD LAUNCH OK files" in log_text()))
        check("ctl launch produced ready line", wait_for(
            "ctl APP READY",
            lambda: log_text().count("SEVYNOS_M3_APP_READY") >= 3))
        ctl_w.write("CLOSE files\n")
        ctl_w.flush()
        check("ctl CLOSE ok", wait_for(
            "ctl CLOSE OK",
            lambda: "APPD CLOSE OK files" in log_text()))
        check("ctl close stopped the app", wait_for(
            "ctl STOPPED",
            lambda: log_text().count("APP STOPPED files signal 15") >= 2))
        ctl_w.write("BOGUS\n")
        ctl_w.flush()
        check("ctl unknown command logged", wait_for(
            "unknown cmd",
            lambda: "APPD unknown command: BOGUS" in log_text()))
        ctl_w.close()

        # 9. FOCUS + multi-instance (window fix): notes is
        # multi-instance (singleInstance:false), files is not.
        # Drain stale events first (the control-serial section's
        # LAUNCHED/STOPPED lines are still in this buffer).
        sub.drain()
        c.send("FOCUS notes")
        check("FOCUS stopped app refused",
              c.readline() == "ERR not-running")
        c.send("LAUNCH notes")
        check("LAUNCH notes ok (1st instance)",
              c.readline() == "OK launched notes")
        check("EVENT LAUNCHED notes",
              sub.read_until("EVENT LAUNCHED") == "EVENT LAUNCHED notes")
        check("notes pid file written", (run / "notes.pid").exists())
        c.send("LAUNCH notes")
        check("LAUNCH notes ok (2nd instance allowed)",
              c.readline() == "OK launched notes")
        second_pid_files = sorted(run.glob("notes-*.pid"))
        check("second instance pid file written",
              len(second_pid_files) == 1, str(second_pid_files))
        second_pid = None
        if second_pid_files:
            second_pid = second_pid_files[0].name[len("notes-"):-len(".pid")]
        c.send("FOCUS notes")
        check("FOCUS notes ok", c.readline() == "OK focused notes")
        focus_ev = sub.read_until("EVENT FOCUS")
        check("EVENT FOCUS notes targets the newest instance",
              second_pid is not None and
              focus_ev == f"EVENT FOCUS notes {second_pid}", focus_ev)
        check("FOCUS logged", wait_for(
            "FOCUS log",
            lambda: f"APPD focusing notes (pid {second_pid})" in log_text()))
        # A second launch of the single-instance app is still refused.
        c.send("LAUNCH files")
        check("LAUNCH files ok", c.readline() == "OK launched files")
        c.send("LAUNCH files")
        check("double launch of single-instance app refused",
              c.readline() == "ERR already-running")
        c.send("CLOSE files")
        check("CLOSE files ok (2nd time)",
              c.readline() == "OK closed files")
        # Wait for the files STOPPED event with remaining 0 instead
        # of taking the first STOPPED line: see wait_stopped.
        _stopped, _seen = wait_stopped(sub, "files", 0)
        check("files stopped after close", _stopped != "",
              f"saw {_seen}")
        # CLOSE notes closes BOTH instances: the first STOPPED
        # carries remaining 1, the second remaining 0. Each check
        # waits for its own (notes, remaining) event — see
        # wait_stopped.
        c.send("CLOSE notes")
        check("CLOSE notes ok", c.readline() == "OK closed notes")
        _stopped, _seen = wait_stopped(sub, "notes", 1)
        check("first notes STOPPED carries remaining 1",
              _stopped != "", f"saw {_seen}")
        _stopped, _seen = wait_stopped(sub, "notes", 0)
        check("second notes STOPPED carries remaining 0",
              _stopped != "", f"saw {_seen}")
        check("notes pid files removed", wait_for(
            "notes pid files gone",
            lambda: not (run / "notes.pid").exists() and
            not list(run.glob("notes-*.pid"))))
        # 10. Close-during-launch stress: a CLOSE that lands before
        # the host has exec'd must still stop the app. The daemon
        # used to swallow that SIGTERM in the forked child's
        # inherited shutdown handler, so no STOPPED was ever emitted
        # ("files stopped after close saw []" — #238 m11, #256 m11,
        # #242 m13). Ten back-to-back LAUNCH -> CLOSE cycles with no
        # READY wait hit the fork->exec window on purpose; the
        # 5 s cap per cycle bounds a broken build well under the
        # test's own 120 s timeout.
        for _i in range(10):
            c.send("LAUNCH files")
            check("stress LAUNCH files ok",
                  c.readline() == "OK launched files")
            c.send("CLOSE files")
            check("stress CLOSE files ok",
                  c.readline() == "OK closed files")
            _stopped, _seen = wait_stopped(sub, "files", 0, timeout=5.0)
            check("stress files STOPPED after close-during-launch",
                  _stopped != "", f"saw {_seen}")

        # 11. Native app launch (PR 2): the browser bundle is native,
        # so appd execs the stock binary directly instead of the RN
        # host — and falls back to the RN host when the binary is
        # missing. The binary lives under SEVYN_NATIVE_BIN_DIR.
        native_bin = tmp / "bin" / "sevyn-browser"
        native_bin.parent.mkdir(exist_ok=True)
        native_log = tmp / "fake-native.log"
        native_bin.write_text(
            "#!/bin/sh\n"
            f"echo \"FAKE-NATIVE args: $@\" >> \"{native_log}\"\n"
            "echo \"NATIVE app running (SEVYNOS_M3_APP_READY) $@\"\n"
            "exec sleep \"${FAKE_HOST_SLEEP:-300}\"\n")
        native_bin.chmod(0o755)
        browser_bundle = tmp / "browser.sevyn"
        make_bundle(browser_bundle, app_id="browser", name="Browser",
                    permissions=["cli.exec"], sign=True, native=True,
                    binary=str(native_bin))
        c.send(f"INSTALL {browser_bundle}")
        check("socket INSTALL native browser ok",
              c.readline() == f"OK installed {browser_bundle}")
        check("EVENT INSTALLED browser",
              sub.read_until("EVENT INSTALLED") == "EVENT INSTALLED browser")
        c.send("LIST")
        got = [c.readline() for _ in range(5)]
        browser_line = next(
            (l for l in got if l.startswith("APP browser|")), "")
        check("LIST carries native= for the browser",
              f"|native={native_bin}" in browser_line, browser_line)
        # LAUNCH browser with an open path: the native binary gets it
        # as its single positional argument; the RN host is not used.
        # (The socket protocol requires an absolute path, so a URL
        # cannot ride LAUNCH — the dock click sends no path.)
        host_log_before = (fake_host_log.read_text()
                           if fake_host_log.exists() else "")
        c.send("LAUNCH browser /data/start.html")
        check("LAUNCH browser ok",
              c.readline() == "OK launched browser")
        check("EVENT LAUNCHED browser",
              sub.read_until("EVENT LAUNCHED") == "EVENT LAUNCHED browser")
        check("native binary got the open path as its argument",
              wait_for(
                  "native args",
                  lambda: native_log.exists() and
                  native_log.read_text().strip().endswith(
                      "/data/start.html")))
        check("native launch did not touch the RN host",
              (fake_host_log.read_text()
               if fake_host_log.exists() else "") == host_log_before)
        check("native launch logged", wait_for(
            "native log",
            lambda: f"APPD launched browser (native {native_bin}" in
            log_text()))
        check("browser pid file written", (run / "browser.pid").exists())
        c.send("CLOSE browser")
        check("CLOSE browser ok", c.readline() == "OK closed browser")
        _stopped, _seen = wait_stopped(sub, "browser", 0)
        check("browser stopped after close", _stopped != "", f"saw {_seen}")
        # Fallback: the binary is gone, so the next launch goes
        # through the RN host with the bundle's app.hbc.
        native_bin.unlink()
        c.send("LAUNCH browser")
        check("LAUNCH browser ok (fallback)",
              c.readline() == "OK launched browser")
        check("fallback launch used the RN host", wait_for(
            "fallback host args",
            lambda: fake_host_log.exists() and
            "--app browser" in fake_host_log.read_text()))
        check("fallback logged", wait_for(
            "fallback log",
            lambda: "falling back to RN host" in log_text()))
        c.send("CLOSE browser")
        check("CLOSE browser ok (fallback)",
              c.readline() == "OK closed browser")
        _stopped, _seen = wait_stopped(sub, "browser", 0)
        check("browser stopped after fallback close",
              _stopped != "", f"saw {_seen}")
        # 12. Per-app launch window (resize fix): a manifest "window"
        # field sizes the host launch; without it the 800x500 default
        # stands. The fake host logs its argv, so the size is read off
        # the log line for that launch.
        portrait_bundle = tmp / "portrait.sevyn"
        make_bundle(portrait_bundle, app_id="portrait", name="Portrait",
                    window={"width": 480, "height": 800})
        c.send(f"INSTALL {portrait_bundle}")
        check("socket INSTALL portrait ok",
              c.readline() == f"OK installed {portrait_bundle}")
        c.send("LAUNCH portrait")
        check("LAUNCH portrait ok",
              c.readline() == "OK launched portrait")
        check("manifest window sizes the host launch",
              wait_for(
                  "portrait host args",
                  lambda: fake_host_log.exists() and
                  "--app portrait" in fake_host_log.read_text() and
                  "--width 480 --height 800" in fake_host_log.read_text()))
        c.send("CLOSE portrait")
        check("CLOSE portrait ok", c.readline() == "OK closed portrait")
        _stopped, _seen = wait_stopped(sub, "portrait", 0)
        check("portrait stopped after close",
              _stopped != "", f"saw {_seen}")
        # No window field: the default 800x500. Only the lines logged
        # after this launch count — earlier launches already used it.
        host_log_before = (fake_host_log.read_text()
                           if fake_host_log.exists() else "")
        c.send("LAUNCH files")
        check("LAUNCH files ok (default window)",
              c.readline() == "OK launched files")
        check("no window field keeps the 800x500 default",
              wait_for(
                  "files host args",
                  lambda: fake_host_log.exists() and
                  "--width 800 --height 500" in
                  fake_host_log.read_text()[len(host_log_before):] and
                  "--app files" in
                  fake_host_log.read_text()[len(host_log_before):]))
        c.send("CLOSE files")
        check("CLOSE files ok (default window)",
              c.readline() == "OK closed files")
        _stopped, _seen = wait_stopped(sub, "files", 0)
        check("files stopped after close (default window)",
              _stopped != "", f"saw {_seen}")
        # 12a. Window-header opt-out: manifest window.header=false
        # gains --no-window-header on the RN host argv; header
        # true/absent does not. A native app declaring it keeps
        # its header (no flag to the stock binary, logged), but
        # the RN-host fallback when its binary is missing DOES
        # get the flag.
        headerless_bundle = tmp / "headerless.sevyn"
        make_bundle(headerless_bundle, app_id="headerless",
                    name="Headerless",
                    window={"width": 900, "height": 600,
                            "header": False})
        c.send(f"INSTALL {headerless_bundle}")
        check("socket INSTALL headerless ok",
              c.readline() == f"OK installed {headerless_bundle}")
        host_log_before = fake_host_log.read_text()
        c.send("LAUNCH headerless")
        check("LAUNCH headerless ok",
              c.readline() == "OK launched headerless")
        check("header=false gains --no-window-header",
              wait_for(
                  "headerless host args",
                  lambda: "--app headerless" in
                  fake_host_log.read_text()[len(host_log_before):] and
                  "--no-window-header" in
                  fake_host_log.read_text()[len(host_log_before):] and
                  "--width 900 --height 600" in
                  fake_host_log.read_text()[len(host_log_before):]))
        c.send("CLOSE headerless")
        check("CLOSE headerless ok",
              c.readline() == "OK closed headerless")
        _stopped, _seen = wait_stopped(sub, "headerless", 0)
        check("headerless stopped after close",
              _stopped != "", f"saw {_seen}")
        headered_bundle = tmp / "headered.sevyn"
        make_bundle(headered_bundle, app_id="headered",
                    name="Headered", window={"header": True})
        c.send(f"INSTALL {headered_bundle}")
        check("socket INSTALL headered ok",
              c.readline() == f"OK installed {headered_bundle}")
        host_log_before = fake_host_log.read_text()
        c.send("LAUNCH headered")
        check("LAUNCH headered ok",
              c.readline() == "OK launched headered")
        check("header=true gets no --no-window-header",
              wait_for(
                  "headered host args",
                  lambda: "--app headered" in
                  fake_host_log.read_text()[len(host_log_before):] and
                  "--no-window-header" not in
                  fake_host_log.read_text()[len(host_log_before):]))
        c.send("CLOSE headered")
        check("CLOSE headered ok",
              c.readline() == "OK closed headered")
        _stopped, _seen = wait_stopped(sub, "headered", 0)
        check("headered stopped after close",
              _stopped != "", f"saw {_seen}")
        # Native + header=false: no flag to the stock binary,
        # the ignored opt-out is logged; binary missing -> the
        # RN fallback launch gets the flag.
        native_bin.write_text(
            "#!/bin/sh\n"
            f"echo \"FAKE-NATIVE args: $@\" >> \"{native_log}\"\n"
            "exec sleep \"${FAKE_HOST_SLEEP:-300}\"\n")
        native_bin.chmod(0o755)
        native_headerless = tmp / "native-headerless.sevyn"
        make_bundle(native_headerless, app_id="nativeheaderless",
                    name="NativeHeaderless", sign=True, native=True,
                    binary=str(native_bin),
                    window={"header": False})
        c.send(f"INSTALL {native_headerless}")
        check("socket INSTALL native headerless ok",
              c.readline() == f"OK installed {native_headerless}")
        native_log_before = (native_log.read_text()
                             if native_log.exists() else "")
        c.send("LAUNCH nativeheaderless")
        check("LAUNCH nativeheaderless ok",
              c.readline() == "OK launched nativeheaderless")
        check("native launch gets no --no-window-header",
              wait_for(
                  "native headerless args",
                  lambda: "FAKE-NATIVE args:" in
                  native_log.read_text()[len(native_log_before):] and
                  "--no-window-header" not in
                  native_log.read_text()[len(native_log_before):]))
        check("native header opt-out ignored is logged",
              wait_for(
                  "native header log",
                  lambda: "nativeheaderless declares "
                  "window.header=false but is native" in log_text()))
        c.send("CLOSE nativeheaderless")
        check("CLOSE nativeheaderless ok",
              c.readline() == "OK closed nativeheaderless")
        _stopped, _seen = wait_stopped(sub, "nativeheaderless", 0)
        check("nativeheaderless stopped after close",
              _stopped != "", f"saw {_seen}")
        native_bin.unlink()
        host_log_before = fake_host_log.read_text()
        c.send("LAUNCH nativeheaderless")
        check("LAUNCH nativeheaderless ok (fallback)",
              c.readline() == "OK launched nativeheaderless")
        check("RN fallback gains --no-window-header",
              wait_for(
                  "native fallback host args",
                  lambda: "--app nativeheaderless" in
                  fake_host_log.read_text()[len(host_log_before):] and
                  "--no-window-header" in
                  fake_host_log.read_text()[len(host_log_before):]))
        c.send("CLOSE nativeheaderless")
        check("CLOSE nativeheaderless ok (fallback)",
              c.readline() == "OK closed nativeheaderless")
        _stopped, _seen = wait_stopped(sub, "nativeheaderless", 0)
        check("nativeheaderless stopped after fallback close",
              _stopped != "", f"saw {_seen}")
        # 12b. Shell component slot launch: kind=shell-component
        # + slot=dock gains --slot/--dock-position on the host
        # argv and SEVYN_SLOT_READY_FILE in the child env; the
        # ready file appears (fake host first frame) and is
        # unlinked on reap. Position resolution: settings
        # dockPosition > manifest dockPosition > bottom.
        dock_bundle = tmp / "my-dock.sevyn"
        make_bundle(dock_bundle, app_id="my-dock", name="My Dock",
                    kind="shell-component", slot="dock",
                    dock_position="left", sign=True)
        c.send(f"INSTALL {dock_bundle}")
        check("socket INSTALL shell-component dock ok",
              c.readline() == "OK installed my-dock")
        check("EVENT INSTALLED my-dock",
              sub.read_until("EVENT INSTALLED") ==
              "EVENT INSTALLED my-dock")
        ready = tmp / "shell-run" / "dock.ready"
        # A stale ready file from a previous instance must be
        # unlinked before launch (the fake host rewrites it, so
        # prove the unlink via a sentinel the rewrite replaces:
        # launch with the fake host in crash mode would exit
        # before... it writes ready first. Instead: sentinel
        # content must be GONE after launch — replaced by the
        # fake's own write, never the sentinel.)
        ready.parent.mkdir(parents=True, exist_ok=True)
        ready.write_text("slot=stale\nframe=1\n")
        (tmp / "settings.json").write_text(
            json.dumps({"dockPosition": "right"}))
        host_log_before = fake_host_log.read_text()
        c.send("LAUNCH my-dock")
        check("LAUNCH my-dock ok",
              c.readline() == "OK launched my-dock")
        check("EVENT LAUNCHED my-dock",
              sub.read_until("EVENT LAUNCHED") ==
              "EVENT LAUNCHED my-dock")
        check("settings dockPosition wins over manifest",
              wait_for(
                  "dock host args",
                  lambda: "--slot dock --dock-position right" in
                  fake_host_log.read_text()[len(host_log_before):] and
                  f"ready-env: {ready}" in
                  fake_host_log.read_text()[len(host_log_before):]))
        check("slot launch logged",
              wait_for("slot log", lambda:
                       "APPD launched my-dock slot=dock "
                       "position=right" in log_text()))
        check("ready file written by host (stale replaced)",
              wait_for("ready file", lambda:
                       ready.exists() and
                       "slot=fake" in ready.read_text()))
        c.send("CLOSE my-dock")
        check("CLOSE my-dock ok", c.readline() == "OK closed my-dock")
        _stopped, _seen = wait_stopped(sub, "my-dock", 0)
        check("my-dock stopped after close", _stopped != "",
              f"saw {_seen}")
        check("ready file unlinked on reap",
              wait_for("ready gone", lambda: not ready.exists()))
        # Invalid settings position falls back to the manifest's.
        (tmp / "settings.json").write_text(
            json.dumps({"dockPosition": "top"}))
        host_log_before = fake_host_log.read_text()
        c.send("LAUNCH my-dock")
        check("LAUNCH my-dock ok (manifest position)",
              c.readline() == "OK launched my-dock")
        sub.read_until("EVENT LAUNCHED")
        check("invalid settings position uses manifest left",
              wait_for(
                  "dock host args left",
                  lambda: "--slot dock --dock-position left" in
                  fake_host_log.read_text()[len(host_log_before):]))
        c.send("CLOSE my-dock")
        check("CLOSE my-dock ok (2nd)", c.readline() == "OK closed my-dock")
        _stopped, _seen = wait_stopped(sub, "my-dock", 0)
        check("my-dock stopped (2nd)", _stopped != "", f"saw {_seen}")
        check("ready file unlinked on reap (2nd)",
              wait_for("ready gone 2", lambda: not ready.exists()))
        # No position anywhere: bottom. A top-bar component also
        # proves a second slot's ready path.
        bar_bundle = tmp / "my-bar.sevyn"
        make_bundle(bar_bundle, app_id="my-bar", name="My Bar",
                    kind="shell-component", slot="top-bar", sign=True)
        c.send(f"INSTALL {bar_bundle}")
        check("socket INSTALL shell-component top-bar ok",
              c.readline() == "OK installed my-bar")
        sub.read_until("EVENT INSTALLED")
        (tmp / "settings.json").unlink(missing_ok=True)
        host_log_before = fake_host_log.read_text()
        c.send("LAUNCH my-bar")
        check("LAUNCH my-bar ok", c.readline() == "OK launched my-bar")
        sub.read_until("EVENT LAUNCHED")
        bar_ready = tmp / "shell-run" / "top-bar.ready"
        check("no dockPosition anywhere defaults to bottom",
              wait_for(
                  "bar host args",
                  lambda: "--slot top-bar --dock-position bottom" in
                  fake_host_log.read_text()[len(host_log_before):] and
                  f"ready-env: {bar_ready}" in
                  fake_host_log.read_text()[len(host_log_before):]))
        c.send("CLOSE my-bar")
        check("CLOSE my-bar ok", c.readline() == "OK closed my-bar")
        _stopped, _seen = wait_stopped(sub, "my-bar", 0)
        check("my-bar stopped after close", _stopped != "",
              f"saw {_seen}")
        check("top-bar ready file unlinked on reap",
              wait_for("bar ready gone",
                       lambda: not bar_ready.exists()))
        # A normal app launch carries no slot flags and no ready
        # env (native apps likewise — section 11's browser args
        # are the bare binary + path).
        host_log_before = fake_host_log.read_text()
        c.send("LAUNCH files")
        check("LAUNCH files ok (no slot)",
              c.readline() == "OK launched files")
        sub.read_until("EVENT LAUNCHED")
        check("normal app gets no --slot and empty ready-env",
              wait_for(
                  "files no-slot args",
                  lambda: "--app files" in
                  fake_host_log.read_text()[len(host_log_before):] and
                  "--slot" not in
                  fake_host_log.read_text()[len(host_log_before):] and
                  "ready-env: \n" in
                  fake_host_log.read_text()[len(host_log_before):]))
        c.send("CLOSE files")
        check("CLOSE files ok (no slot)",
              c.readline() == "OK closed files")
        _stopped, _seen = wait_stopped(sub, "files", 0)
        check("files stopped (no slot)", _stopped != "",
              f"saw {_seen}")

        # 13. Session restore (gap unit 35): open apps persist to
        # the session file; closing one drops it.
        c.send("LAUNCH files")
        check("LAUNCH files ok (session)",
              c.readline() == "OK launched files")
        c.send("LAUNCH notes")
        check("LAUNCH notes ok (session)",
              c.readline() == "OK launched notes")
        sess = json.loads((tmp / "session.json").read_text())
        check("session file lists open apps with window size",
              {a["id"] for a in sess["apps"]} == {"files", "notes"} and
              all(a["width"] == 800 and a["height"] == 500
                  for a in sess["apps"]), str(sess))
        c.send("CLOSE files")
        check("CLOSE files ok (session)",
              c.readline() == "OK closed files")
        _stopped, _seen = wait_stopped(sub, "files", 0)
        check("files stopped (session)", _stopped != "", f"saw {_seen}")
        sess = json.loads((tmp / "session.json").read_text())
        check("closed app dropped from session file",
              [a["id"] for a in sess["apps"]] == ["notes"], str(sess))
        c.close()
        sub.close()
    finally:
        appd.send_signal(signal.SIGTERM)
        try:
            appd.wait(timeout=5)
        except subprocess.TimeoutExpired:
            appd.kill()
            appd.wait()
        appd_log.close()

    check("appd exits 0 on SIGTERM", appd.returncode == 0,
          f"rc={appd.returncode}")
    check("socket file removed on exit", not sock_path.exists())

    # 14. Restore on next boot: session file with files+notes+an
    # unknown id; subscribing (shell login) relaunches the known
    # apps and skips the unknown one.
    (tmp / "session.json").write_text(json.dumps(
        {"version": 1, "apps": [
            {"id": "files", "width": 800, "height": 500},
            {"id": "nope", "width": 800, "height": 500},
            {"id": "notes", "width": 800, "height": 500}]}))
    for label, settings, want in (
            ("restore", None, True),
            ("opt-out", {"sessionRestore": "0"}, False)):
        if settings is None:
            (tmp / "settings.json").unlink(missing_ok=True)
        else:
            (tmp / "settings.json").write_text(json.dumps(settings))
            (tmp / "session.json").write_text(json.dumps(
                {"version": 1, "apps": [
                    {"id": "files", "width": 800, "height": 500}]}))
        for stale in run.glob("*.pid"):
            stale.unlink()
        log2 = open(tmp / f"appd-{label}.log", "w")
        appd2 = subprocess.Popen([str(appd_bin)], env=env,
                                 stdout=log2, stderr=subprocess.STDOUT)
        try:
            def log2_text():
                log2.flush()
                return (tmp / f"appd-{label}.log").read_text(
                    errors="replace")
            check(f"appd ({label}) starts", wait_for(
                f"APPD ready ({label})",
                lambda: "APPD ready" in log2_text()))
            sub2 = SockClient(str(sock_path))
            sub2.send("SUBSCRIBE")
            check(f"SUBSCRIBE ok ({label})",
                  sub2.readline() == "OK subscribed")
            if want:
                check("session restored files+notes, unknown skipped",
                      wait_for("restore log", lambda:
                               "APPD restoring session (3 apps)"
                               in log2_text() and
                               "session restore skipped nope"
                               in log2_text() and
                               (run / "files.pid").exists() and
                               (run / "notes.pid").exists()))
                sess = json.loads((tmp / "session.json").read_text())
                check("restored apps re-persisted (consumed list)",
                      {a["id"] for a in sess["apps"]} ==
                      {"files", "notes"}, str(sess))
            else:
                check("sessionRestore=0 disables reopen",
                      wait_for("opt-out log", lambda:
                               "session restore disabled"
                               in log2_text()))
                time.sleep(0.5)
                check("no app relaunched when opted out",
                      not (run / "files.pid").exists())
            sub2.close()
        finally:
            appd2.send_signal(signal.SIGTERM)
            try:
                appd2.wait(timeout=5)
            except subprocess.TimeoutExpired:
                appd2.kill()
                appd2.wait()
            log2.close()

    # 15. Loader robustness + RESTORE (GF65: relay LIST got no
    # reply — a hung loader wedged appd, and stock apps were
    # missing from the registry). A fake loader that hangs must
    # be killed at the deadline (SEVYN_LOADER_TIMEOUT_MS=500 so
    # the test stays fast), every verb must still reply, and
    # RESTORE must run refresh-pristine on demand. Also: ctl
    # SUBSCRIBE / unknown / empty lines always log a reply, and
    # socket empty/unknown lines always reply (CRLF is ONE
    # terminator, not a command plus an empty command).
    fake_loader = tmp / "fake-loader.sh"
    fake_loader_log = tmp / "fake-loader.log"
    fake_sleep_pid = tmp / "fake-loader-sleep.pid"

    def write_fake_loader(body):
        fake_loader.write_text(
            "#!/bin/sh\n"
            f"echo \"FAKE-LOADER $@\" >> \"{fake_loader_log}\"\n"
            + body)
        fake_loader.chmod(0o755)

    def readline_or(client, timeout=5.0):
        client.s.settimeout(timeout)
        try:
            return client.readline()
        except (socket.timeout, EOFError):
            return ""
        finally:
            client.s.settimeout(10)

    def pid_dead(pid):
        # Gone entirely, or a zombie awaiting init's reap: either
        # way the process-group kill reached it.
        try:
            stat = Path(f"/proc/{pid}/stat").read_text()
        except OSError:
            return True
        return stat.rsplit(")", 1)[-1].split()[0] == "Z"

    # 15a. Hung loader: boot refresh, LIST, LAUNCH, INSTALL and
    # ctl RESTORE all fail with a timeout reply, appd stays up.
    # The fake spawns a sleep child holding stdout open, so only
    # a process-group kill (not just killing the shell) frees
    # the capture pipe.
    write_fake_loader(
        "sleep 30 &\n"
        f"echo $! > \"{fake_sleep_pid}\"\n"
        "wait\n")
    env_hung = {**env, "SEVYN_LOADER": str(fake_loader),
                "SEVYN_LOADER_TIMEOUT_MS": "500",
                "SEVYN_SESSION_PATH": str(tmp / "session-none.json")}
    hung_log = open(tmp / "appd-hung.log", "w")
    appd_hung = subprocess.Popen([str(appd_bin)], env=env_hung,
                                 stdout=hung_log,
                                 stderr=subprocess.STDOUT)
    try:
        def hung_text():
            hung_log.flush()
            return (tmp / "appd-hung.log").read_text(errors="replace")
        check("appd comes up despite hung boot refresh", wait_for(
            "hung APPD ready", lambda: "APPD ready" in hung_text()))
        check("hung boot refresh timed out and was killed",
              "loader refresh-pristine timed out" in hung_text() and
              "APPD pristine refresh rc=-2" in hung_text(),
              hung_text())
        c3 = SockClient(str(sock_path))
        c3.send("PING")
        check("PING ok (hung loader)", readline_or(c3) == "OK pong")
        t0 = time.monotonic()
        c3.send("LIST")
        line = readline_or(c3)
        elapsed = time.monotonic() - t0
        check("LIST with hung loader replies ERR loader timeout",
              line == "ERR loader timeout", line)
        check("LIST timeout reply is prompt (<5s at 500ms deadline)",
              elapsed < 5.0, f"{elapsed:.2f}s")
        sleep_pid = int(fake_sleep_pid.read_text().strip())
        check("hung loader's sleep child killed too (group kill)",
              wait_for("sleep child dead", lambda: pid_dead(sleep_pid),
                       timeout=5.0))
        c3.send("PING")
        check("appd still answers after LIST timeout",
              readline_or(c3) == "OK pong")
        c3.send("LAUNCH files")
        check("LAUNCH with hung loader replies ERR loader timeout",
              readline_or(c3) == "ERR loader timeout")
        # Empty / unknown / CRLF socket lines: exactly one reply.
        c3.send("")
        check("socket empty line replies",
              readline_or(c3) == "ERR empty command")
        c3.send("   ")
        check("socket blank line replies",
              readline_or(c3) == "ERR empty command")
        c3.send("BOGUS")
        check("socket unknown verb replies",
              readline_or(c3) == "ERR unknown command")
        c3.s.sendall(b"PING\r\n")
        check("CRLF PING replies once", readline_or(c3) == "OK pong")
        c3.send("PING")
        check("no extra empty reply queued after CRLF",
              readline_or(c3) == "OK pong")
        c3.s.sendall(b"\r\n")
        check("blank CRLF line replies once",
              readline_or(c3) == "ERR empty command")
        c3.send("PING")
        check("no extra reply queued after blank CRLF",
              readline_or(c3) == "OK pong")
        # A loader that ignores SIGTERM must be SIGKILLed.
        write_fake_loader(
            "trap '' TERM\n"
            "while :; do sleep 1; done\n")
        t0 = time.monotonic()
        c3.send(f"INSTALL {tmp}/whatever.sevyn")
        line = readline_or(c3)
        elapsed = time.monotonic() - t0
        check("INSTALL with TERM-ignoring loader replies ERR timeout",
              line == "ERR loader timeout", line)
        check("TERM-ignoring loader killed promptly (<5s)",
              elapsed < 5.0, f"{elapsed:.2f}s")
        c3.send("PING")
        check("appd still answers after SIGKILL escalation",
              readline_or(c3) == "OK pong")
        c3.close()
        # Control serial: every line logs a reply.
        ctl_w = open(ctl_path, "w")
        ctl_w.write("SUBSCRIBE\n")
        ctl_w.flush()
        check("ctl SUBSCRIBE logs FAIL socket-only", wait_for(
            "ctl SUBSCRIBE FAIL",
            lambda: "APPD SUBSCRIBE FAIL socket-only" in hung_text()))
        ctl_w.write("\n")
        ctl_w.flush()
        check("ctl empty line logs a reply", wait_for(
            "ctl EMPTY FAIL",
            lambda: "APPD EMPTY FAIL empty command" in hung_text()))
        ctl_w.write("BOGUS\n")
        ctl_w.flush()
        check("ctl unknown verb logs a reply", wait_for(
            "ctl unknown",
            lambda: "APPD unknown command: BOGUS" in hung_text()))
        ctl_w.write("RESTORE\n")
        ctl_w.flush()
        check("ctl RESTORE with hung loader logs FAIL timeout",
              wait_for("ctl RESTORE FAIL", lambda:
                       "APPD RESTORE FAIL loader timeout"
                       in hung_text()))
        ctl_w.close()
    finally:
        appd_hung.send_signal(signal.SIGTERM)
        try:
            appd_hung.wait(timeout=5)
        except subprocess.TimeoutExpired:
            appd_hung.kill()
            appd_hung.wait()
        hung_log.close()
    check("appd (hung loader) exits 0 on SIGTERM",
          appd_hung.returncode == 0, f"rc={appd_hung.returncode}")

    # 15b. RESTORE with a working loader: the fake delegates to
    # the real loader and logs argv, so the verb's wiring to
    # refresh-pristine is asserted without depending on the
    # loader's own self-heal behavior (test-loader.py owns that).
    write_fake_loader(f"exec \"{loader_bin}\" \"$@\"\n")
    env_restore = {**env, "SEVYN_LOADER": str(fake_loader),
                   "SEVYN_SESSION_PATH": str(tmp / "session-none.json")}
    env_restore.pop("SEVYN_LOADER_TIMEOUT_MS", None)
    restore_log = open(tmp / "appd-restore.log", "w")
    appd_restore = subprocess.Popen([str(appd_bin)], env=env_restore,
                                    stdout=restore_log,
                                    stderr=subprocess.STDOUT)
    try:
        def restore_text():
            restore_log.flush()
            return (tmp / "appd-restore.log").read_text(
                errors="replace")
        check("appd (restore) starts", wait_for(
            "restore APPD ready",
            lambda: "APPD ready" in restore_text()))

        def refresh_count():
            if not fake_loader_log.exists():
                return 0
            return fake_loader_log.read_text().count(
                "FAKE-LOADER refresh-pristine")
        before = refresh_count()  # the boot refresh
        c4 = SockClient(str(sock_path))
        c4.send("RESTORE")
        check("socket RESTORE ok", readline_or(c4) == "OK restored")
        check("RESTORE ran loader refresh-pristine",
              refresh_count() == before + 1,
              f"before={before} after={refresh_count()}")
        c4.send("RESTORE extra")
        check("RESTORE with an arg is a usage error",
              readline_or(c4) == "ERR usage: RESTORE")
        c4.send("LIST")
        app_lines = []
        while True:
            line = readline_or(c4)
            if line == "OK list" or line == "":
                break
            app_lines.append(line)
        check("LIST works after RESTORE",
              line == "OK list" and
              any(l.startswith("APP files|") for l in app_lines),
              str(app_lines))
        c4.close()
        ctl_w = open(ctl_path, "w")
        ctl_w.write("RESTORE\n")
        ctl_w.flush()
        check("ctl RESTORE logs OK", wait_for(
            "ctl RESTORE OK",
            lambda: "APPD RESTORE OK" in restore_text()))
        ctl_w.close()
    finally:
        appd_restore.send_signal(signal.SIGTERM)
        try:
            appd_restore.wait(timeout=5)
        except subprocess.TimeoutExpired:
            appd_restore.kill()
            appd_restore.wait()
        restore_log.close()
    check("appd (restore) exits 0 on SIGTERM",
          appd_restore.returncode == 0,
          f"rc={appd_restore.returncode}")

    # fd-leak wedge regression (GF65 2026-12-28): 20 one-shot
    # LAUNCH connections with hosts staying alive, then LIST.
    # Before the fix each host inherited its LAUNCH connection,
    # leaking a client slot per launch; at 16 slots LIST got
    # accept-then-close with no reply. notes is multi-instance.
    fd_log = open(tmp / "appd-fd.log", "w")
    appd_fd = subprocess.Popen([str(appd_bin)], env=env,
                               stdout=fd_log,
                               stderr=subprocess.STDOUT)
    try:
        def fd_text():
            fd_log.flush()
            return (tmp / "appd-fd.log").read_text(errors="replace")
        check("appd (fd) starts", wait_for(
            "fd APPD ready", lambda: "APPD ready" in fd_text()))
        launched = 0
        for _ in range(20):
            c = SockClient(str(sock_path))
            c.send("LAUNCH notes")
            if readline_or(c).startswith("OK"):
                launched += 1
            c.close()
        check("20 one-shot launches with live hosts", launched == 20,
              f"launched={launched}")
        c = SockClient(str(sock_path))
        c.send("LIST")
        lines = []
        while True:
            line = readline_or(c)
            if line in ("OK list", ""):
                break
            lines.append(line)
        check("LIST still replies after 20 launches",
              line == "OK list" and
              any(l.startswith("APP notes|") for l in lines),
              str(lines))
        c.send("PING")
        check("PING still replies after 20 launches",
              readline_or(c) == "OK pong")
        c.close()
        host_log = fake_host_log.read_text(errors="replace")
        sock_lines = [l for l in host_log.splitlines()
                      if l.startswith("FAKE-HOST sockets:")]
        check("launched hosts inherit no appd sockets",
              bool(sock_lines) and
              all(l == "FAKE-HOST sockets: 0" for l in sock_lines),
              str(sock_lines[-3:]))
    finally:
        appd_fd.send_signal(signal.SIGTERM)
        try:
            appd_fd.wait(timeout=5)
        except subprocess.TimeoutExpired:
            appd_fd.kill()
            appd_fd.wait()
        fd_log.close()

    print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURES: {FAILURES}")
        print(f"work dir kept at {tmp}")
        print("appd log:")
        print((tmp / "appd.log").read_text(errors="replace"))
        return 1
    print("ALL APPD TESTS PASS")
    shutil.rmtree(tmp, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

