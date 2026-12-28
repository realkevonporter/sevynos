#!/usr/bin/env python3
"""Host-side tests for S4 real-not-shims (v2/update/sevyn.c):
notifications daemon surface (persistent schedule, presented,
dismiss, badge, events, permission), deep-link registry
(sevyn open/can/poll), and the permission-gated IP location service.

Builds the CLI with host gcc, drives it against fake statusd/appd
Unix sockets, a temp apps registry, and a local HTTP server standing
in for the IP-geolocation + Nominatim endpoints (env overrides).
No network, no device.

Run: python3 v2/update/test-s4-services.py
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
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


class FakeSocketServer:
    """Unix-socket server recording lines; replies per handler."""

    def __init__(self, path, reply):
        self.path = path
        self.reply = reply
        self.lines = []
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.bind(str(path))
        self.sock.listen(16)
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            with conn:
                data = b""
                conn.settimeout(2)
                try:
                    while b"\n" not in data:
                        chunk = conn.recv(4096)
                        if not chunk:
                            break
                        data += chunk
                except OSError:
                    pass
                line = data.decode("utf-8", "replace").strip()
                if line:
                    self.lines.append(line)
                    out = self.reply(line)
                    if out:
                        conn.sendall(out.encode())


class GeoHandler(BaseHTTPRequestHandler):
    # Push-relay stand-in: /poll drains relay_queue (drain semantics).
    relay_queue = []
    relay_polls = []

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            payload = json.loads(raw.decode() or "{}")
        except Exception:
            payload = {}
        if self.path.startswith("/poll"):
            GeoHandler.relay_polls.append(payload)
            notes = GeoHandler.relay_queue
            GeoHandler.relay_queue = []
            body = json.dumps({"ok": True, "notifications": notes})
        elif self.path.startswith("/register"):
            body = json.dumps({
                "ok": True,
                "expoPushToken": "ExponentPushToken[sevyn-test]",
            })
        else:
            self.send_response(404)
            self.end_headers()
            return
        raw = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path.startswith("/ip"):
            body = json.dumps({
                "latitude": 41.7658, "longitude": -72.6734,
                "city": "Hartford", "region": "Connecticut",
                "country_name": "United States",
            })
        elif self.path.startswith("/reverse"):
            body = json.dumps({
                "display_name": "Hartford, Connecticut, United States",
                "address": {"city": "Hartford", "state": "Connecticut",
                            "country": "United States", "postcode": "06103"},
            })
            # flatten like the CLI expects fields anywhere in the text
            body = json.dumps({
                "display_name": "Hartford, Connecticut, United States",
                "city": "Hartford", "state": "Connecticut",
                "country": "United States", "postcode": "06103",
            })
        elif self.path.startswith("/search"):
            body = json.dumps([{
                "lat": "41.7658", "lon": "-72.6734",
                "display_name": "Hartford, Connecticut, United States",
            }])
        else:
            self.send_response(404)
            self.end_headers()
            return
        raw = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-s4-test-"))
    binary = tmp / "sevyn"
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(binary),
         str(SEVYN_C), "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True)
    check("sevyn.c compiles", build.returncode == 0, build.stderr[-2000:])
    if build.returncode != 0:
        print("FAILURES:", FAILURES)
        return 1

    apps = tmp / "apps"
    for app, manifest in {
        "tokrah": {"id": "tokrah", "name": "Tokrah",
                   "permissions": ["cli.exec", "notifications", "location"],
                   "schemes": ["tokrah"]},
        "plain": {"id": "plain", "name": "Plain", "permissions": ["cli.exec"]},
    }.items():
        d = apps / app
        d.mkdir(parents=True)
        (d / "manifest.json").write_text(json.dumps(manifest))

    status = FakeSocketServer(tmp / "status.sock", lambda line: None)
    appd = FakeSocketServer(tmp / "appd.sock", lambda line: "OK launched\n")
    geo = HTTPServer(("127.0.0.1", 0), GeoHandler)
    threading.Thread(target=geo.serve_forever, daemon=True).start()
    geo_base = f"http://127.0.0.1:{geo.server_address[1]}"

    data = tmp / "data"
    env = dict(os.environ)
    env.update({
        "SEVYN_APPS_DIR": str(apps),
        "SEVYN_STATUS_SOCK": str(tmp / "status.sock"),
        "SEVYN_APPS_SOCK": str(tmp / "appd.sock"),
        "SEVYN_NOTIFY_INBOX_DIR": str(data / "inbox"),
        "SEVYN_NOTIFY_SCHEDULE_PATH": str(data / "schedule.jsonl"),
        "SEVYN_NOTIFY_EVENTS_DIR": str(data / "events"),
        "SEVYN_NOTIFY_BADGES_PATH": str(data / "badges.json"),
        "SEVYN_NOTIFY_PUSH_PATH": str(data / "push.jsonl"),
        "SEVYN_NOTIFICATIONS_PATH": str(data / "notifications.json"),
        "SEVYN_DEEPLINK_DIR": str(data / "deeplinks"),
        "SEVYN_PERMISSIONS_PATH": str(data / "permissions.json"),
        "SEVYN_LOCATION_CACHE_PATH": str(data / "location-cache.json"),
        "SEVYN_LOCATION_URL": geo_base + "/ip",
        "SEVYN_GEOCODE_URL": geo_base,
        "SEVYN_PUSH_RELAY_URL": geo_base,
    })

    def run(*args):
        r = subprocess.run([str(binary), *args], capture_output=True,
                           text=True, env=env)
        return r

    def run_json(*args):
        r = run(*args)
        try:
            return r.returncode, json.loads(r.stdout.strip())
        except Exception:
            return r.returncode, {"_raw": r.stdout, "_err": r.stderr}

    # --- permission -------------------------------------------------
    rc, out = run_json("notify", "permission", "--app", "tokrah")
    check("notify permission granted when declared",
          rc == 0 and out.get("granted") is True, str(out))
    rc, out = run_json("notify", "permission", "--app", "plain")
    check("notify permission denied when not declared",
          rc == 0 and out.get("granted") is False, str(out))
    rc, out = run_json("location", "permission", "--app", "tokrah")
    check("location permission granted when declared",
          rc == 0 and out.get("granted") is True, str(out))

    # --- schedule: persistent, list, due, repeat, cancel ------------
    future = int(time.time() * 1000) + 3600_000
    rc, out = run_json("notify", "schedule", "--app", "tokrah",
                       "--title", "Later", "--body", "in an hour",
                       "--id", "later-1", "--at", str(future),
                       "--data-b64", "eyJ4IjoxfQ==")
    check("schedule future ok", rc == 0 and out.get("id") == "later-1",
          str(out))
    rc, out = run_json("notify", "list", "--app", "tokrah")
    check("list shows scheduled",
          len(out.get("scheduled", [])) == 1
          and out["scheduled"][0]["fireAt"] == future, str(out))
    rc, out = run_json("notify", "due")
    check("due does not fire future entry", out.get("fired") == 0, str(out))

    past = int(time.time() * 1000) - 1000
    rc, out = run_json("notify", "schedule", "--app", "tokrah",
                       "--title", "Due now", "--body", "overdue",
                       "--id", "due-1", "--at", str(past))
    check("schedule overdue ok", rc == 0, str(out))
    rc, out = run_json("notify", "schedule", "--app", "tokrah",
                       "--title", "Daily", "--body", "repeat",
                       "--id", "daily-1", "--at", str(past),
                       "--repeat", "daily")
    check("schedule daily ok", rc == 0 and out.get("repeatSec") == 86400,
          str(out))
    rc, out = run_json("notify", "due")
    check("due fires overdue + daily", out.get("fired") == 2, str(out))
    inbox_files = list((data / "inbox").glob("*.json"))
    check("due posts landed in inbox", len(inbox_files) == 2,
          str(inbox_files))
    posts = [json.loads(p.read_text()) for p in inbox_files]
    check("inbox carries identifier",
          {p.get("identifier") for p in posts} == {"due-1", "daily-1"},
          str(posts))
    check("statusd got notifications.post",
          any(l.startswith("SET notifications.post") for l in status.lines),
          str(status.lines))
    rc, out = run_json("notify", "list", "--app", "tokrah")
    ids = {e["id"]: e for e in out.get("scheduled", [])}
    check("one-shot removed, daily advanced, future kept",
          set(ids) == {"later-1", "daily-1"}
          and ids["daily-1"]["fireAt"] > int(time.time() * 1000),
          str(out))

    rc, out = run_json("notify", "schedule", "--app", "plain",
                       "--title", "Nope", "--at", str(future))
    check("schedule refused without permission",
          rc != 0 and out.get("ok") is False, str(out))

    rc, out = run_json("notify", "cancel", "--app", "tokrah",
                       "--id", "later-1")
    check("cancel removes one", out.get("removed") == 1, str(out))
    rc, out = run_json("notify", "cancel-all", "--app", "tokrah")
    check("cancel-all removes rest", out.get("removed") == 1, str(out))

    # Immediate schedule posts now.
    rc, out = run_json("notify", "schedule", "--app", "tokrah",
                       "--title", "Now", "--body", "immediate",
                       "--id", "now-1")
    check("immediate schedule presents",
          rc == 0 and out.get("presented") is True, str(out))

    # Revocation blocks scheduling + due.
    run("perm", "set", "tokrah", "notifications", "0")
    rc, out = run_json("notify", "permission", "--app", "tokrah")
    check("revoked permission denied", out.get("granted") is False, str(out))
    rc, out = run_json("notify", "schedule", "--app", "tokrah",
                       "--title", "Blocked", "--at", str(future))
    check("schedule refused when revoked", rc != 0, str(out))
    run("perm", "set", "tokrah", "notifications", "1")

    # --- presented / dismiss / badge --------------------------------
    store = {"v": 1, "focus": False, "items": [
        {"id": "n_1", "kind": "app", "appId": "tokrah", "title": "Hi",
         "body": "there", "ts": 123, "read": False,
         "action": {"type": "open-app", "appId": "tokrah"},
         "identifier": "now-1", "dataB64": "eyJ4IjoxfQ=="},
        {"id": "n_2", "kind": "message", "appId": "messages",
         "title": "Other", "body": "x", "ts": 124, "read": False,
         "action": {"type": "open-room", "roomId": "!r"}},
    ]}
    (data / "notifications.json").write_text(json.dumps(store))
    rc, out = run_json("notify", "presented", "--app", "tokrah")
    check("presented filters by app with identifier+data",
          len(out.get("presented", [])) == 1
          and out["presented"][0]["identifier"] == "now-1"
          and out["presented"][0]["dataB64"] == "eyJ4IjoxfQ==", str(out))

    rc, out = run_json("notify", "dismiss", "--app", "tokrah",
                       "--id", "now-1")
    check("dismiss ok + statusd key",
          rc == 0 and any(l == "SET notifications.dismiss now-1"
                          for l in status.lines), str(status.lines))
    rc, out = run_json("notify", "dismiss-all", "--app", "tokrah")
    check("dismiss-all key",
          any(l == "SET notifications.dismiss all:tokrah"
              for l in status.lines), str(status.lines))

    rc, out = run_json("notify", "badge", "--app", "tokrah", "--set", "3")
    check("badge set", rc == 0 and out.get("badge") == 3, str(out))
    rc, out = run_json("notify", "badge", "--app", "tokrah")
    check("badge get", out.get("badge") == 3, str(out))
    rc, out = run_json("notify", "badges")
    check("badges map", out.get("badges", {}).get("tokrah") == "3", str(out))
    check("badge statusd key",
          any(l == "SET notifications.badge tokrah:3"
              for l in status.lines), str(status.lines))

    # --- events / last-response --------------------------------------
    run_json("notify", "event", "--app", "tokrah", "--kind", "presented",
             "--id", "n_1", "--identifier", "now-1", "--title", "Hi",
             "--body", "there", "--data-b64", "eyJ4IjoxfQ==")
    run_json("notify", "event", "--app", "tokrah", "--kind", "response",
             "--id", "n_1", "--identifier", "now-1", "--title", "Hi",
             "--body", "there", "--data-b64", "eyJ4IjoxfQ==")
    rc, out = run_json("notify", "events", "--app", "tokrah", "--peek")
    check("events queued in order",
          [e["kind"] for e in out.get("events", [])]
          == ["presented", "response"], str(out))
    rc, out = run_json("notify", "events", "--app", "tokrah")
    check("events drain", len(out.get("events", [])) == 2, str(out))
    rc, out = run_json("notify", "events", "--app", "tokrah")
    check("events empty after drain", out.get("events") == [], str(out))
    rc, out = run_json("notify", "last-response", "--app", "tokrah")
    check("last-response recorded",
          (out.get("response") or {}).get("identifier") == "now-1", str(out))
    run_json("notify", "clear-last-response", "--app", "tokrah")
    rc, out = run_json("notify", "last-response", "--app", "tokrah")
    check("last-response cleared", out.get("response") is None, str(out))

    # --- on-device push registry (Track P) ----------------------------
    rc, out = run_json("notify", "register", "--app", "plain")
    check("push register refused without permission",
          rc != 0 and out.get("ok") is False, str(out))
    rc, out = run_json("notify", "register", "--app", "tokrah")
    token = out.get("token") or ""
    check("push register mints device token",
          rc == 0 and token.startswith("sevyn-push-v1.")
          and len(token) == len("sevyn-push-v1.") + 48
          and out.get("external") is True
          and out.get("relay") == geo_base, str(out))
    rc, out2 = run_json("notify", "register", "--app", "tokrah")
    check("push register idempotent", out2.get("token") == token, str(out2))
    check("push store is 0600",
          oct((data / "push.jsonl").stat().st_mode)[-3:] == "600")
    rc, out = run_json("notify", "relay")
    check("relay reports configured relay",
          out.get("externalRelay") is True
          and out.get("relay") == geo_base
          and out.get("poll") == geo_base + "/poll", str(out))
    env_default = dict(env)
    env_default.pop("SEVYN_PUSH_RELAY_URL", None)
    r = subprocess.run([str(binary), "notify", "relay"],
                       capture_output=True, text=True, env=env_default)
    out_default = json.loads(r.stdout.strip())
    check("relay defaults to push.sevynos.org",
          out_default.get("relay") == "https://push.sevynos.org",
          str(out_default))
    rc, out = run_json("notify", "push", "--token", "sevyn-push-v1.dead",
                       "--title", "Nope")
    check("push unknown token refused", rc != 0, str(out))
    inbox_before = len(list((data / "inbox").glob("*.json")))
    rc, out = run_json("notify", "push", "--token", token,
                       "--title", "Remote hi", "--body", "from push",
                       "--data-b64", "eyJ4IjoyfQ==")
    check("push delivers to device",
          rc == 0 and out.get("app") == "tokrah"
          and out.get("delivered") == "device", str(out))
    check("push banner landed in inbox",
          len(list((data / "inbox").glob("*.json"))) == inbox_before + 1)
    rc, out = run_json("notify", "events", "--app", "tokrah")
    check("push remote event queued for app",
          len(out.get("events", [])) == 1
          and out["events"][0]["kind"] == "remote"
          and out["events"][0]["title"] == "Remote hi"
          and out["events"][0]["dataB64"] == "eyJ4IjoyfQ==", str(out))
    # Device relay poller: drains the relay, delivers through the
    # same push path (banner inbox + remote event), drains once.
    GeoHandler.relay_queue = [{
        "id": "relay-1", "title": "Relay hi", "body": "from relay",
        "dataB64": "eyJ4IjozMX0=",
    }]
    inbox_before = len(list((data / "inbox").glob("*.json")))
    rc, out = run_json("notify", "relay-poll")
    check("relay-poll delivers queued notification",
          rc == 0 and out.get("delivered") == 1
          and out.get("polled") == 1 and out.get("failed") == 0,
          str(out))
    check("relay-poll poll carried app + device token",
          GeoHandler.relay_polls
          and GeoHandler.relay_polls[-1].get("appId") == "tokrah"
          and GeoHandler.relay_polls[-1].get("deviceToken") == token,
          str(GeoHandler.relay_polls))
    check("relay-poll banner landed in inbox",
          len(list((data / "inbox").glob("*.json"))) == inbox_before + 1)
    rc, out = run_json("notify", "events", "--app", "tokrah")
    check("relay-poll remote event queued for app",
          len(out.get("events", [])) == 1
          and out["events"][0]["kind"] == "remote"
          and out["events"][0]["title"] == "Relay hi"
          and out["events"][0]["dataB64"] == "eyJ4IjozMX0=", str(out))
    rc, out = run_json("notify", "relay-poll")
    check("relay-poll drained (second poll delivers nothing)",
          rc == 0 and out.get("delivered") == 0, str(out))

    run("perm", "set", "tokrah", "notifications", "0")
    rc, out = run_json("notify", "push", "--token", token, "--title", "Blocked")
    check("push refused when permission revoked", rc != 0, str(out))
    run("perm", "set", "tokrah", "notifications", "1")
    rc, out = run_json("notify", "unregister", "--app", "tokrah")
    check("push unregister removes token", out.get("removed") == 1, str(out))
    rc, out = run_json("notify", "push", "--token", token, "--title", "Gone")
    check("push after unregister refused", rc != 0, str(out))

    # --- deep links ---------------------------------------------------
    rc, out = run_json("open", "can", "tokrah://chat/42")
    check("canOpen registered scheme",
          out.get("canOpen") is True and out.get("handler") == "tokrah",
          str(out))
    rc, out = run_json("open", "can", "nosuchapp://x")
    check("canOpen unregistered scheme false",
          out.get("canOpen") is False, str(out))
    rc, out = run_json("open", "can", "https://example.com")
    check("canOpen https browser",
          out.get("canOpen") is True and out.get("handler") == "browser",
          str(out))
    rc, out = run_json("open", "tokrah://chat/42?from=link")
    check("open routes + launches",
          rc == 0 and out.get("app") == "tokrah"
          and out.get("launched") is True, str(out))
    check("appd got LAUNCH tokrah",
          any(l.startswith("LAUNCH tokrah") for l in appd.lines),
          str(appd.lines))
    rc, out = run_json("open", "poll", "--app", "tokrah", "--peek")
    check("poll peeks queued url",
          out.get("urls") == ["tokrah://chat/42?from=link"], str(out))
    rc, out = run_json("open", "poll", "--app", "tokrah")
    check("poll drains", len(out.get("urls", [])) == 1, str(out))
    rc, out = run_json("open", "poll", "--app", "tokrah")
    check("poll empty after drain", out.get("urls") == [], str(out))
    rc, out = run_json("open", "nosuchapp://x")
    check("open unregistered scheme refuses honestly",
          rc != 0 and "no SevynOS handler" in str(out.get("error", "")),
          str(out))

    # --- location ------------------------------------------------------
    rc, out = run_json("location", "status")
    check("location status enabled ip source",
          out.get("enabled") is True and out.get("source") == "ip", str(out))
    rc, out = run_json("location", "get", "--app", "plain")
    check("location denied without permission", rc != 0, str(out))
    rc, out = run_json("location", "get", "--app", "tokrah")
    check("location fix honest accuracy + source",
          rc == 0 and abs(out.get("latitude", 0) - 41.7658) < 1e-6
          and out.get("accuracy") == 25000
          and out.get("source") == "ip"
          and out.get("city") == "Hartford", str(out))
    rc, out = run_json("location", "last", "--app", "tokrah")
    check("location last known from cache",
          (out.get("fix") or {}).get("city") == "Hartford", str(out))
    rc, out = run_json("location", "reverse", "--app", "tokrah",
                       "--lat", "41.7658", "--lon", "-72.6734")
    check("reverse geocode",
          (out.get("address") or {}).get("city") == "Hartford", str(out))
    rc, out = run_json("location", "geocode", "--app", "tokrah",
                       "--query", "Hartford CT")
    check("geocode results",
          len(out.get("results", [])) == 1
          and abs(out["results"][0]["latitude"] - 41.7658) < 1e-6, str(out))

    # Lookup failure is an error, never a fabricated fix.
    env_bad = dict(env)
    env_bad["SEVYN_LOCATION_URL"] = "http://127.0.0.1:1/ip"
    r = subprocess.run([str(binary), "location", "get", "--app", "tokrah",
                        "--fresh"], capture_output=True, text=True,
                       env=env_bad)
    check("location lookup failure rejects honestly",
          r.returncode != 0 and "unavailable" in r.stdout, r.stdout)

    geo.shutdown()
    if FAILURES:
        print("FAILURES:", FAILURES)
        return 1
    print("all S4 host service tests passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
