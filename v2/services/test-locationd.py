#!/usr/bin/env python3
"""sevyn-locationd tests: privacy gate, IP provider (local HTTP
fixture), NMEA GPS over a pty, watch push, manual fix, geofences.
No network, no hardware."""
import json
import os
import pty
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
checks = 0


def ok(cond, name):
    global checks
    checks += 1
    if not cond:
        print(f"FAIL: {name}")
        sys.exit(1)
    print(f"ok {checks} - {name}")


class IPHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({
            "latitude": 41.7637, "longitude": -72.6851,
            "city": "Hartford", "region": "Connecticut",
            "country_name": "United States",
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def nmea(body):
    cs = 0
    for ch in body:
        cs ^= ord(ch)
    return f"${body}*{cs:02X}\r\n".encode()


def main():
    tmp = tempfile.mkdtemp(prefix="locationd-test-")
    sock_path = os.path.join(tmp, "loc.sock")
    settings = os.path.join(tmp, "settings.json")
    with open(settings, "w") as f:
        json.dump({"privacyLocationServices": "0"}, f)

    server = HTTPServer(("127.0.0.1", 0), IPHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    ip_url = f"http://127.0.0.1:{server.server_port}/json/"

    master, slave = pty.openpty()
    slave_name = os.ttyname(slave)

    binary = os.path.join(tmp, "sevyn-locationd")
    subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", binary,
         os.path.join(ROOT, "locationd.c"), "-lssl", "-lcrypto", "-lm"],
        check=True)
    env = dict(os.environ,
               SEVYN_LOCATION_SOCK=sock_path,
               SEVYN_SETTINGS_PATH=settings,
               SEVYN_LOCATION_CACHE_PATH=os.path.join(tmp, "cache.json"),
               SEVYN_LOCATION_MANUAL_PATH=os.path.join(tmp, "manual.json"),
               SEVYN_LOCATION_REGIONS_PATH=os.path.join(tmp, "regions.txt"),
               SEVYN_LOCATION_EVENTS_PATH=os.path.join(tmp, "events.jsonl"),
               SEVYN_LOCATION_GPS_DEV=slave_name,
               SEVYN_LOCATION_URL=ip_url)
    proc = subprocess.Popen([binary], env=env,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
    try:
        for _ in range(50):
            if os.path.exists(sock_path):
                break
            time.sleep(0.1)

        def rpc(line, read_lines=1):
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(10)
            s.connect(sock_path)
            s.sendall((line + "\n").encode())
            buf = b""
            while buf.count(b"\n") < read_lines:
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
            s.close()
            return [json.loads(x) for x in buf.decode().splitlines() if x]

        ok(rpc("PING")[0]["service"] == "sevyn-locationd", "ping")
        st = rpc("STATUS")[0]
        ok(st["enabled"] is False, "privacy off reported in status")
        got = rpc("GET")[0]
        ok(got["ok"] is False and "off" in got["error"],
           "privacy off refuses fix")

        with open(settings, "w") as f:
            json.dump({"privacyLocationServices": "1"}, f)
        got = rpc("GET")[0]
        ok(got["ok"] and got["source"] == "ip" and
           abs(got["latitude"] - 41.7637) < 1e-6 and
           got["accuracy"] == 25000 and got["city"] == "Hartford",
           "IP provider fix with honest accuracy")
        last = rpc("LAST")[0]
        ok(last["fix"]["source"] == "ip", "last returns cached fix")

        # Geofence around Hartford, then move away via manual fix.
        ok(rpc("GEOFENCE_ADD maps home 41.7637 -72.6851 500")[0]["ok"],
           "geofence add")
        regions = rpc("GEOFENCE_LIST maps")[0]["regions"]
        ok(len(regions) == 1 and regions[0]["inside"] is True,
           "geofence inside state from current fix")
        rpc("SET_MANUAL 40.7128 -74.0060")
        events = rpc("GEOFENCE_EVENTS maps")[0]["events"]
        ok(len(events) == 1 and events[0]["event"] == "exit",
           "geofence exit event queued and drained")
        got = rpc("GET")[0]
        ok(got["source"] == "manual", "manual fix served, labelled")
        rpc("CLEAR_MANUAL")

        # GPS: GGA + RMC over the pty beats IP.
        os.write(master, nmea(
            "GPGGA,120000.00,4145.8220,N,07241.1060,W,1,09,0.8,25.0,M,0.0,M,,"))
        os.write(master, nmea(
            "GPRMC,120000.00,A,4145.8220,N,07241.1060,W,10.0,90.0,010127,,,A"))
        time.sleep(0.5)
        got = rpc("GET")[0]
        ok(got["source"] == "gps" and abs(got["latitude"] - 41.7637) < 1e-3
           and got["satellites"] == 9 and got["accuracy"] <= 10,
           "GPS fix from NMEA GGA")
        ok(got["speed"] is not None and abs(got["speed"] - 5.14) < 0.1
           and got["heading"] == 90.0, "GPS speed/heading from RMC")
        st = rpc("STATUS")[0]
        ok(st["gps"]["present"] and st["gps"]["fix"], "status shows GPS")

        # Bad checksum sentence is ignored.
        os.write(master, b"$GPGGA,120001.00,0000.0000,N,00000.0000,E,1,09,0.8,0,M,0,M,,*00\r\n")
        time.sleep(0.3)
        got = rpc("GET")[0]
        ok(abs(got["latitude"] - 41.7637) < 1e-3,
           "bad-checksum NMEA ignored")

        # Watch: immediate fix, then a pushed fix when GPS moves.
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(10)
        s.connect(sock_path)
        s.sendall(b"WATCH 10\n")
        f = s.makefile("r")
        first = json.loads(f.readline())
        ok(first["source"] == "gps", "watch sends immediate fix")
        os.write(master, nmea(
            "GPGGA,120100.00,4146.8220,N,07241.1060,W,1,09,0.8,25.0,M,0.0,M,,"))
        pushed = json.loads(f.readline())
        ok(pushed["latitude"] > first["latitude"] + 0.01,
           "watch pushes moved fix")
        s.close()

        ok(rpc("GEOFENCE_REMOVE maps home")[0]["ok"], "geofence remove")
        ok(rpc("GEOFENCE_LIST maps")[0]["regions"] == [],
           "geofence list empty after remove")
        ok(rpc("BOGUS")[0]["ok"] is False, "unknown verb honest error")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        server.shutdown()
    print(f"test-locationd: {checks} checks passed")


if __name__ == "__main__":
    main()
