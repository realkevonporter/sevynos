#!/usr/bin/env python3
"""Host-side tests for `sevyn shell component ...` (v2/update/sevyn.c).

Covers the registry verbs, the dock scaffold (a real dock template
over the live useApps() list, clean manifest), and the one-verb
apply path end to end: build (fake toolchain script) -> keygen ->
sign (the real sign-bundle.mjs, signature v2) -> install (fake
appd socket) -> enable -> launch -> first-frame ready file
verified (and rolled back when no frame ever paints). Also the
dock-position verb/status line. This is the path the
on-device AI runs for "build me a dock"; before it existed the AI
reached for `app build`, which produces an unsigned bundle the
loader refuses for shell components.

Run: python3 v2/update/test-shell-components.py
"""
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
fails = []


def check(n, c, d=""):
    print(("  ok: " if c else "FAIL: ") + n + " " + d)
    if not c:
        fails.append(n)


with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    binp = td / "sevyn"
    r = subprocess.run(
        ["gcc", "-O1", "-o", str(binp), str(HERE / "sevyn.c"),
         "-lssl", "-lcrypto", "-lz", "-lm"],
        capture_output=True, text=True)
    check("builds", r.returncode == 0, r.stderr[-500:])
    env = {**os.environ,
           "SEVYN_SHELL_COMPONENTS_PATH": str(td / "shell/components.json"),
           "SEVYN_SETTINGS_PATH": str(td / "settings.json"),
           "SEVYN_SLOT_READY_DIR": str(td / "ready"),
           "SEVYN_RUN_DIR": str(td / "run"),
           "SEVYN_APPS_DIR": str(td / "apps")}
    (td / "ready").mkdir()
    (td / "run").mkdir()

    def run(*a, extra_env=None):
        e = {**env, **(extra_env or {})}
        return subprocess.run([str(binp), *a], capture_output=True,
                              text=True, env=e)

    r = run("shell", "component", "list")
    check("list stock", "dock=stock" in r.stdout and "lock" not in r.stdout,
          r.stdout)
    r = run("shell", "component", "enable", "dock", "my-dock")
    check("enable", r.returncode == 0, r.stderr)
    r = run("shell", "component", "list")
    check("enabled listed", "dock=my-dock" in r.stdout, r.stdout)
    r = run("shell", "component", "enable", "lock", "evil")
    check("lock rejected", r.returncode != 0)
    r = run("shell", "component", "disable", "dock")
    check("disable", r.returncode == 0)
    run("shell", "component", "enable", "top-bar", "my-bar")
    run("shell", "reset")
    r = run("shell", "component", "list")
    check("reset stock", "top-bar=stock" in r.stdout, r.stdout)

    # --- dock position + component status ---
    r = run("shell", "dock-position")
    check("dock-position default bottom",
          r.stdout.strip() == "dockPosition=bottom", r.stdout)
    r = run("shell", "dock-position", "left")
    check("dock-position set left",
          r.returncode == 0
          and r.stdout.strip() == "dockPosition=left",
          r.stdout + r.stderr)
    r = run("shell", "dock-position", "top")
    check("dock-position rejects top", r.returncode != 0)
    r = run("shell", "component", "status", "dock")
    check("status stock line",
          "slot=dock id=stock enabled=0 alive=0 ready=0 "
          "position=left" in r.stdout, r.stdout)
    check("status exit 0 for valid slot", r.returncode == 0)
    r = run("shell", "component", "status", "lock")
    check("status lock rejected", r.returncode != 0)
    # An unrelated settings write must not cement dockPosition:
    # absent key = manifest preference may still win.
    (td / "settings.json").unlink()
    run("settings", "set", "mode", "light")
    check("unrelated set leaves dockPosition unset",
          "dockPosition" not in (td / "settings.json").read_text())
    # Regression (Kevon, 2027-01-01: "Bottom position doesn't
    # work"): with no explicit setting, an enabled dock whose
    # manifest prefers left is anchored left by appd, so the
    # dock-position verb must report left — reporting the
    # bottom default made Settings/shell believe the dock was
    # already at the bottom, and picking Bottom then detected
    # no change and never moved/relaunched the dock.
    manifest_dir = td / "apps" / "left-dock"
    manifest_dir.mkdir(parents=True)
    (manifest_dir / "manifest.json").write_text(
        json.dumps({"id": "left-dock", "dockPosition": "left"}))
    run("shell", "component", "enable", "dock", "left-dock")
    r = run("shell", "dock-position")
    check("dock-position reports manifest preference",
          r.stdout.strip() == "dockPosition=left", r.stdout)
    r = run("shell", "dock-position", "bottom")
    check("dock-position set bottom over manifest",
          r.returncode == 0
          and r.stdout.strip() == "dockPosition=bottom",
          r.stdout + r.stderr)
    r = run("shell", "dock-position")
    check("explicit bottom wins over manifest preference",
          r.stdout.strip() == "dockPosition=bottom", r.stdout)
    r = run("shell", "component", "status", "dock")
    check("status position agrees on bottom",
          "position=bottom" in r.stdout, r.stdout)
    run("shell", "reset")
    r = run("shell", "dock-position")
    check("reset restores dockPosition=bottom",
          r.stdout.strip() == "dockPosition=bottom", r.stdout)

    # --- dock scaffold: real template, clean manifest ---
    d = td / "my-dock"
    r = run("shell", "component", "create", str(d), "--slot", "dock")
    check("create dock", r.returncode == 0, r.stdout + r.stderr)
    check("create next step is apply",
          "shell component apply" in r.stdout, r.stdout)
    raw_manifest = (d / "manifest.json").read_text()
    m = json.loads(raw_manifest)
    check("manifest kind/slot",
          m.get("kind") == "shell-component" and m.get("slot") == "dock",
          str(m))
    check("manifest one permissions field",
          raw_manifest.count('"permissions"') == 1, raw_manifest)
    check("manifest permissions",
          m.get("permissions") == ["status.read", "cli.exec"], str(m))
    check("dock manifest declares dockPosition bottom",
          m.get("dockPosition") == "bottom", str(m))
    index = (d / "index.tsx").read_text()
    check("dock template uses live apps",
          "useApps" in index and "@sevynos/shell" in index)
    check("dock template glass, static icons (no magnification)",
          "BlurView" in index and "magnifiedSize" not in index
          and "usePointer" not in index)
    check("dock template bundle icons by mode",
          "iconLight" in index and "iconDark" in index)
    check("dock template running dots", "useRunningApps" in index)
    check("dock template no hard-coded apps",
          "Calculator" not in index and "Calendar" not in index
          and "Notes" not in index)
    check("dock template not the counter app",
          "Tapped" not in index)
    check("dock template plain react-native imports",
          'from "react-native"' in index
          and "sevyn-host" not in index
          and "AppRegistry.runApplication" in index)

    # --- generic slot scaffold ---
    g = td / "my-launcher"
    r = run("shell", "component", "create", str(g), "--slot", "launcher")
    check("create launcher", r.returncode == 0, r.stdout + r.stderr)
    gm = json.loads((g / "manifest.json").read_text())
    check("launcher manifest", gm.get("slot") == "launcher", str(gm))
    check("launcher template live apps",
          "useApps" in (g / "index.tsx").read_text())

    r = run("shell", "component", "create", str(td / "evil"),
            "--slot", "lock")
    check("create lock rejected", r.returncode != 0)

    # --- apply end to end ---
    # Fake build script (python): writes a bundle zip the real
    # sign-bundle.mjs accepts (manifest + app.hbc + bundleHash).
    fake_build = td / "fake-build.py"
    fake_build.write_text(
        "import hashlib, json, sys, zipfile\n"
        "args = sys.argv[1:]\n"
        "src = args[args.index('--src') + 1]\n"
        "out = args[args.index('--out') + 1]\n"
        "m = json.load(open(src + '/manifest.json'))\n"
        "hbc = b'fake-hbc'\n"
        "m['entry'] = 'app.hbc'\n"
        "m['bundleHash'] = hashlib.sha256(hbc).hexdigest()\n"
        "m['system'] = False\n"
        "m['protected'] = False\n"
        "z = zipfile.ZipFile(out, 'w')\n"
        "z.writestr('manifest.json', json.dumps(m))\n"
        "z.writestr('app.hbc', hbc)\n"
        "z.close()\n"
        "print('built ' + out)\n")
    # SEVYN_NODE wrapper: python for the fake build, node for sign.
    node = shutil.which("node")
    check("node available for sign script", node is not None)
    wrapper = td / "node-wrapper.sh"
    wrapper.write_text(
        "#!/bin/sh\n"
        'case "$1" in *fake-build.py) exec python3 "$@" ;;\n'
        f'*) exec {node} "$@" ;; esac\n')
    wrapper.chmod(0o755)

    # Fake appd: INSTALL/LAUNCH/CLOSE in, OK reply out. LAUNCH
    # spawns a sleeper as the component process, writes its
    # pidfile, and (unless suppressed) the slot ready file with
    # frame=1, like the host does after the first frame. CLOSE
    # kills and reaps it. Records lines.
    sock_path = td / "apps.sock"
    received = []
    stop = threading.Event()
    suppress_ready = threading.Event()
    procs = {}

    def appd():
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(str(sock_path))
        srv.listen(4)
        srv.settimeout(0.5)
        while not stop.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            data = conn.recv(65536).decode().strip()
            received.append(data)
            verb, _, arg = data.partition(" ")
            if verb == "LAUNCH":
                proc = subprocess.Popen(["sleep", "30"])
                procs[arg] = proc
                (td / "run" / f"{arg}.pid").write_text(str(proc.pid))
                if arg == "my-dock" and not suppress_ready.is_set():
                    (td / "ready" / "dock.ready").write_text(
                        "frame=1\n")
                conn.sendall(f"OK launched {arg}\n".encode())
            elif verb == "CLOSE":
                proc = procs.pop(arg, None)
                if proc:
                    proc.terminate()
                    proc.wait()
                conn.sendall(f"OK closed {arg}\n".encode())
            else:
                conn.sendall(b"OK installed my-dock\n")
            conn.close()
        srv.close()

    thread = threading.Thread(target=appd, daemon=True)
    thread.start()
    apply_env = {
        "SEVYN_NODE": str(wrapper),
        "SEVYN_APP_BUILD_SCRIPT": str(fake_build),
        "SEVYN_SIGN_SCRIPT": str(REPO / "v2/app-build/sign-bundle.mjs"),
        "SEVYN_DEV_KEY": str(td / "developer-key.json"),
        "SEVYN_APPS_SOCK": str(sock_path),
        "HOME": str(td),
    }
    r = run("shell", "component", "apply", str(d), extra_env=apply_env)
    check("apply succeeds", r.returncode == 0, r.stdout + r.stderr)
    check("apply proof lines",
          "installed=1" in r.stdout and "enabled=1" in r.stdout
          and "frame=1" in r.stdout
          and "slot=dock" in r.stdout and "id=my-dock" in r.stdout,
          r.stdout)
    check("apply installed via appd",
          any(line.startswith("INSTALL ") for line in received),
          str(received))
    check("apply launched via appd",
          any(line == "LAUNCH my-dock" for line in received),
          str(received))
    r = run("shell", "component", "status", "dock")
    check("status after apply",
          "slot=dock id=my-dock enabled=1 alive=1 ready=1 "
          "position=bottom" in r.stdout, r.stdout)

    # No first frame: apply must roll back, exit 1, and never
    # print enabled=1 (the stale ready file from the good apply
    # above must not count — apply clears it before launching).
    suppress_ready.set()
    r = run("shell", "component", "apply", str(d),
            extra_env={**apply_env,
                       "SEVYN_SLOT_READY_TIMEOUT_MS": "600"})
    suppress_ready.clear()
    check("apply without frame fails", r.returncode != 0,
          r.stdout + r.stderr)
    check("apply without frame names verify-frame",
          "step=verify-frame" in r.stderr, r.stderr)
    check("apply without frame never prints enabled=1",
          "enabled=1" not in r.stdout, r.stdout)
    r = run("shell", "component", "list")
    check("apply without frame rolled registry back",
          "dock=my-dock" in r.stdout, r.stdout)
    r = run("shell", "component", "list")
    check("apply enabled in registry", "dock=my-dock" in r.stdout, r.stdout)
    # The signed bundle really carries a v2 signature.
    bundle = d / "my-dock.sevyn"
    check("bundle written", bundle.exists())
    if bundle.exists():
        with zipfile.ZipFile(bundle) as z:
            signed = json.loads(z.read("manifest.json"))
        sig = signed.get("signature") or {}
        check("bundle signed v2",
              sig.get("version") == 2 and bool(sig.get("keyId"))
              and bool(sig.get("value")), str(sig)[:200])
        check("signed manifest keeps kind/slot",
              signed.get("kind") == "shell-component"
              and signed.get("slot") == "dock", str(signed)[:200])
    check("developer key created once",
          (td / "developer-key.json").exists())

    # Re-apply (update path): same key, still succeeds.
    r = run("shell", "component", "apply", str(d), extra_env=apply_env)
    check("re-apply succeeds (key continuity)", r.returncode == 0,
          r.stdout + r.stderr)

    # Build-only verb.
    r = run("shell", "component", "build", str(g), extra_env=apply_env)
    check("build verb signs", r.returncode == 0 and "signed=1" in r.stdout,
          r.stdout + r.stderr)

    # Honest failure: a regular app dir is refused by name.
    plain = td / "plain-app"
    run("app", "create", str(plain))
    r = run("shell", "component", "apply", str(plain),
            extra_env=apply_env)
    check("apply refuses non-shell-component",
          r.returncode != 0 and "not a shell component" in r.stderr,
          r.stdout + r.stderr)

    # Regular app apply: build + sign + install + launch, one verb.
    received.clear()
    r = run("app", "apply", str(plain), extra_env=apply_env)
    check("app apply succeeds", r.returncode == 0, r.stdout + r.stderr)
    check("app apply proof lines",
          "installed=1" in r.stdout and "launched=1" in r.stdout,
          r.stdout)
    check("app apply installed + launched via appd",
          any(line.startswith("INSTALL ") for line in received)
          and any(line.startswith("LAUNCH ") for line in received),
          str(received))
    # Rebuild-while-running: apply closes the old instance before
    # launching, or a single-instance app refuses the relaunch as
    # already-running and the new bundle never opens (2026-12-30).
    check("app apply closes before launch",
          any(line.startswith("CLOSE ") for line in received)
          and received.index(next(l for l in received
                                  if l.startswith("CLOSE ")))
          < received.index(next(l for l in received
                                if l.startswith("LAUNCH "))),
          str(received))
    plain_bundle = plain / (plain.name + ".sevyn")
    if plain_bundle.exists():
        with zipfile.ZipFile(plain_bundle) as z:
            signed = json.loads(z.read("manifest.json"))
        check("app apply bundle signed v2",
              (signed.get("signature") or {}).get("version") == 2,
              str(signed.get("signature"))[:200])
    # And the mirror refusal: app apply on a dock points at shell.
    r = run("app", "apply", str(d), extra_env=apply_env)
    check("app apply refuses shell component",
          r.returncode != 0
          and "shell component apply" in (r.stdout + r.stderr),
          r.stdout + r.stderr)

    for proc in procs.values():
        proc.terminate()
        proc.wait()
    stop.set()
    thread.join(timeout=2)

print("FAILURES", fails) if fails else print(
    "all shell-component checks pass")
sys.exit(1 if fails else 0)
