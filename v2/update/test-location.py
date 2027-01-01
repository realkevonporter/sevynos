#!/usr/bin/env python3
"""Tests for `sevyn location` against the real sevyn-locationd:
per-app permission gate in the CLI, daemon privacy switch, manual
fix, geofence verbs, dead-daemon honesty. No network (IP provider
points at a dead local port; manual fix is the source)."""
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SERVICES = HERE.parent / "services"
FAILURES = []


def check(name, cond, detail=""):
    print(("  ok: " if cond else "FAIL: ") + name +
          ("" if cond else " " + detail))
    if not cond:
        FAILURES.append(name)


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-location-test-"))
    sevyn = tmp / "sevyn"
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(sevyn),
         str(HERE / "sevyn.c"), "-lcrypto", "-lssl", "-lz"],
        capture_output=True, text=True)
    check("sevyn.c compiles", build.returncode == 0, build.stderr[-500:])
    locationd = tmp / "sevyn-locationd"
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(locationd),
         str(SERVICES / "locationd.c"), "-lssl", "-lcrypto", "-lm"],
        capture_output=True, text=True)
    check("locationd.c compiles", build.returncode == 0,
          build.stderr[-500:])
    if FAILURES:
        return 1

    apps = tmp / "apps"
    (apps / "maps").mkdir(parents=True)
    (apps / "maps" / "manifest.json").write_text(json.dumps(
        {"id": "maps", "permissions": ["cli.exec", "location"]}))
    (apps / "notes").mkdir()
    (apps / "notes" / "manifest.json").write_text(json.dumps(
        {"id": "notes", "permissions": ["cli.exec"]}))
    settings = tmp / "settings.json"
    settings.write_text(json.dumps({"privacyLocationServices": "1"}))
    sock = tmp / "loc.sock"
    env = dict(os.environ,
               SEVYN_APPS_DIR=str(apps),
               SEVYN_LOCATION_SOCK=str(sock),
               SEVYN_SETTINGS_PATH=str(settings),
               SEVYN_LOCATION_CACHE_PATH=str(tmp / "cache.json"),
               SEVYN_LOCATION_MANUAL_PATH=str(tmp / "manual.json"),
               SEVYN_LOCATION_REGIONS_PATH=str(tmp / "regions.txt"),
               SEVYN_LOCATION_EVENTS_PATH=str(tmp / "events.jsonl"),
               SEVYN_LOCATION_GPS_DEV="none",
               SEVYN_LOCATION_URL="http://127.0.0.1:9/json/",
               SEVYN_PERMISSIONS_PATH=str(tmp / "permissions.json"))

    def cli(*args):
        r = subprocess.run([str(sevyn), "location", *args], env=env,
                           capture_output=True, text=True, timeout=30)
        try:
            return r.returncode, json.loads(r.stdout.strip().splitlines()[-1])
        except Exception:
            return r.returncode, {"raw": r.stdout, "err": r.stderr}

    # Dead daemon: status honest, get refuses.
    rc, out = cli("status")
    check("status with dead daemon enabled:false",
          out.get("enabled") is False and out.get("daemon") is False,
          str(out))
    rc, out = cli("get", "--app", "maps")
    check("get with dead daemon refuses", rc != 0 and not out.get("ok"),
          str(out))

    proc = subprocess.Popen([str(locationd)], env=env,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
    try:
        for _ in range(50):
            if sock.exists():
                break
            time.sleep(0.1)
        rc, out = cli("status")
        check("status enabled via daemon", out.get("enabled") is True,
              str(out))
        rc, out = cli("get", "--app", "notes")
        check("app without location permission denied",
              rc != 0 and "permission denied" in out.get("error", ""),
              str(out))
        rc, out = cli("permission", "--app", "maps")
        check("permission granted for declaring app",
              out.get("granted") is True, str(out))

        rc, out = cli("set-manual", "41.7637", "-72.6851")
        check("set-manual accepted", out.get("source") == "manual",
              str(out))
        rc, out = cli("get", "--app", "maps")
        check("get serves manual fix through daemon",
              out.get("ok") and out.get("source") == "manual" and
              abs(out["latitude"] - 41.7637) < 1e-6, str(out))
        rc, out = cli("last", "--app", "maps")
        check("last returns fix", out.get("fix", {}).get("source") ==
              "manual", str(out))

        rc, out = cli("geofence", "add", "--app", "maps", "--id", "home",
                      "--lat", "41.7637", "--lon", "-72.6851",
                      "--radius", "500")
        check("geofence add", out.get("ok") is True, str(out))
        rc, out = cli("geofence", "list", "--app", "maps")
        check("geofence list inside",
              len(out.get("regions", [])) == 1 and
              out["regions"][0]["inside"] is True, str(out))
        cli("set-manual", "40.7128", "-74.0060")
        rc, out = cli("geofence", "events", "--app", "maps")
        check("geofence exit event",
              len(out.get("events", [])) == 1 and
              out["events"][0]["event"] == "exit", str(out))

        # Master switch off: daemon refuses even permitted apps.
        settings.write_text(json.dumps({"privacyLocationServices": "0"}))
        rc, out = cli("get", "--app", "maps")
        check("master switch off refuses fix",
              rc != 0 and "off" in out.get("error", ""), str(out))
        rc, out = cli("status")
        check("status reports switch off", out.get("enabled") is False,
              str(out))
        settings.write_text(json.dumps({"privacyLocationServices": "1"}))
        rc, out = cli("clear-manual")
        check("clear-manual", out.get("ok") is True, str(out))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()

    print(f"test-location: {'FAIL ' + str(FAILURES) if FAILURES else 'all passed'}")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
