#!/usr/bin/env python3
"""Host-side tests for `sevyn music dj …` (v2/update/sevyn.c).

Builds the CLI with the host gcc, then drives it against a FAKE
audiod socket that records every line and answers a canned
DJSTATUS-shaped reply (deck A cue 2.5 s / EQ [1,2,3], deck B cue
7 s / EQ [-1,-2,-3], FX echo wet 40). This pins the translation
contract the Radio app relies on: subverbs -> audiod DJ* verbs,
crossfader 0..100 -> DJXFADER -100..100, pad numbers -> names,
EQ band form keeping the other bands, FX wet/type preservation,
station:<id> resolving to the authenticated track-file URL, and
sync/loop/hotcue/wave/cue-set/cue-play translation, and honest
unsupported errors for phaser/gate/crush.

Run: python3 v2/update/test-music-dj.py
Exit 0 = all checks pass.
"""
import json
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


STATUS = {
    "ok": True,
    "dj": {
        "active": False,
        "masterAvailable": True,
        "master": 100,
        "peak": 0,
        "error": "",
        "decks": [
            {"loaded": True, "playing": False, "ended": False,
             "path": "/data/Music/a.mp3", "format": "mp3",
             "positionSec": 10, "durationSec": 200, "cueSec": 2.5,
             "pitchPct": 0, "channel": 100, "eqDb": [1, 2, 3],
             "filter": 0},
            {"loaded": True, "playing": False, "ended": False,
             "path": "/data/Music/b.mp3", "format": "mp3",
             "positionSec": 20, "durationSec": 200, "cueSec": 7,
             "pitchPct": 0, "channel": 100, "eqDb": [-1, -2, -3],
             "filter": 0},
        ],
        "xfader": 0,
        "xfaderCurve": "smooth",
        "fx": {"type": "echo", "assign": "BOTH", "wet": 40, "param": 375},
        "padsActive": 0,
        "broadcast": {"active": False, "state": "off", "url": "",
                      "session": "", "seq": 0, "chunksSent": 0,
                      "drops": 0, "errors": 0, "error": ""},
    },
}


class FakeAudiod(threading.Thread):
    def __init__(self, sock_path):
        super().__init__(daemon=True)
        self.sock_path = sock_path
        self.lines = []
        self.lock = threading.Lock()
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(sock_path)
        self.server.listen(16)

    def run(self):
        while True:
            try:
                conn, _ = self.server.accept()
            except OSError:
                return
            with conn:
                data = b""
                while not data.endswith(b"\n"):
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                line = data.decode().strip()
                if line:
                    with self.lock:
                        self.lines.append(line)
                    conn.sendall((json.dumps(STATUS) + "\n").encode())

    def take(self):
        with self.lock:
            lines, self.lines = self.lines, []
            return lines


def main():
    tmp = tempfile.mkdtemp(prefix="sevyn-dj-test-")
    binary = os.path.join(tmp, "sevyn")
    # Same flags as the image build (no -Werror: sevyn.c carries a
    # pre-existing format-truncation warning elsewhere).
    subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", binary,
         str(SEVYN_C), "-lssl", "-lcrypto", "-lz"],
        check=True,
    )
    sock_path = os.path.join(tmp, "audiod.sock")
    fake = FakeAudiod(sock_path)
    fake.start()

    def run(*args):
        fake.take()
        proc = subprocess.run(
            [binary, "music", "--socket", sock_path, "dj", *args],
            capture_output=True, text=True, timeout=10,
        )
        try:
            reply = json.loads(proc.stdout.strip().splitlines()[-1])
        except Exception:
            reply = {}
        return proc.returncode, reply, fake.take()

    def expect(name, args, lines, rc=0):
        got_rc, reply, got = run(*args)
        check(name, got_rc == rc and got == lines,
              f"rc={got_rc} lines={got} reply={reply}")
        return reply

    expect("status", ["status"], ["DJSTATUS"])
    expect("stop", ["stop"], ["DJSTOP"])
    expect("load station track resolves + token",
           ["load", "a", "station:42", "tok123"],
           ["DJLOAD A https://music.sevynos.org/api/tracks/42/file tok123"])
    expect("load local path with spaces",
           ["load", "b", "/data/Music/my song.mp3"],
           ["DJLOAD B /data/Music/my song.mp3"])
    expect("load url with token",
           ["load", "a", "https://example.com/t.mp3", "tok"],
           ["DJLOAD A https://example.com/t.mp3 tok"])
    expect("load url without token",
           ["load", "a", "https://example.com/t.mp3"],
           ["DJLOAD A https://example.com/t.mp3"])
    rc, reply, lines = run("load", "a", "station:42")
    check("load station without token refused",
          rc == 1 and lines == [] and reply.get("code") == "bad-argument",
          f"rc={rc} lines={lines} reply={reply}")

    expect("play", ["play", "a"], ["DJPLAY A"])
    expect("pause", ["pause", "B"], ["DJPAUSE B"])
    expect("eject", ["eject", "b"], ["DJUNLOAD B"])
    expect("cue seeks to cueSec then pauses",
           ["cue", "a"], ["DJSTATUS", "DJSEEK A 2.500", "DJPAUSE A"])
    expect("seek", ["seek", "a", "83.3"], ["DJSEEK A 83.3"])
    expect("pitch", ["pitch", "b", "-4"], ["DJPITCH B -4"])
    expect("filter", ["filter", "a", "-60"], ["DJFILTER A -60"])
    expect("channel", ["channel", "a", "80"], ["DJCHANNEL A 80"])
    expect("gain 0 dB = channel 80", ["gain", "a", "0"], ["DJCHANNEL A 80"])
    expect("gain -24 dB = channel 0", ["gain", "b", "-24"], ["DJCHANNEL B 0"])
    expect("gain +6 dB = channel 100", ["gain", "a", "6"], ["DJCHANNEL A 100"])

    expect("eq all three bands (app form)",
           ["eq", "a", "-12", "0", "3"], ["DJEQ A -12 0 3"])
    expect("eq one band keeps the other two",
           ["eq", "b", "low", "-12"],
           ["DJSTATUS", "DJEQ B -12.0 -2.0 -3.0"])

    expect("crossfader 0 = full A", ["crossfader", "0"], ["DJXFADER -100"])
    expect("crossfader 50 = center", ["crossfader", "50"], ["DJXFADER 0"])
    expect("crossfader 100 = full B", ["crossfader", "100"], ["DJXFADER 100"])
    expect("crossfader 25", ["crossfader", "25"], ["DJXFADER -50"])
    expect("master", ["master", "90"], ["DJMASTER 90"])

    expect("fx echo on with wet",
           ["fx", "echo", "on", "50"], ["DJSTATUS", "DJFX echo BOTH 50"])
    expect("fx reverb on keeps current wet",
           ["fx", "reverb", "on"], ["DJSTATUS", "DJFX reverb BOTH 40"])
    expect("fx echo off (active) kills unit, keeps wet",
           ["fx", "echo", "off"], ["DJSTATUS", "DJFX off BOTH 40"])
    expect("fx reverb off (inactive) is a no-op",
           ["fx", "reverb", "off"], ["DJSTATUS"])
    expect("fx-amount keeps current type",
           ["fx-amount", "70"], ["DJSTATUS", "DJFX echo BOTH 70"])
    for name in ("phaser", "gate", "crush"):
        rc, reply, lines = run("fx", name, "on", "50")
        check(f"fx {name} honest unsupported",
              rc == 1 and lines == [] and reply.get("code") == "unsupported"
              and name in reply.get("error", ""),
              f"rc={rc} lines={lines} reply={reply}")

    for i, name in enumerate(
            ["airhorn", "siren", "rewind", "scratch", "shot", "echo-out"], 1):
        expect(f"pad {i} = {name}", ["pad", str(i)], [f"DJPAD {name}"])
    expect("pad by name", ["pad", "echo-out"], ["DJPAD echo-out"])
    rc, reply, lines = run("pad", "7")
    check("pad 7 refused", rc == 1 and lines == [], f"rc={rc} lines={lines}")

    expect("broadcast",
           ["broadcast",
            "https://music.sevynos.org/api/live/chunk?session=s1",
            "s1", "tok123"],
           ["DJBROADCAST https://music.sevynos.org/api/live/chunk?session=s1 s1 tok123"])
    expect("broadcast off", ["broadcast", "off"], ["DJBROADCAST OFF"])
    expect("on-air off = broadcast off", ["on-air", "off"], ["DJBROADCAST OFF"])
    rc, reply, lines = run("on-air", "on", "slug", "key")
    check("on-air on needs the app live session",
          rc == 1 and lines == [] and reply.get("code") == "unsupported",
          f"rc={rc} lines={lines} reply={reply}")

    # BPM-backed verbs translate to audiod (which refuses honestly
    # when a deck has no confident BPM).
    expect("sync", ["sync", "a"], ["DJSYNC A"])
    expect("sync b", ["sync", "b"], ["DJSYNC B"])
    expect("loop 4 beats", ["loop", "a", "4"], ["DJLOOP A 4"])
    expect("loop half beat", ["loop", "b", "0.5"], ["DJLOOP B 0.5"])
    expect("loop off", ["loop", "a", "off"], ["DJLOOP A off"])
    expect("hotcue set-or-jump", ["hotcue", "a", "3"], ["DJHOTCUE A 3"])
    expect("hotcue clear", ["hotcue", "b", "8", "clear"],
           ["DJHOTCUE B 8 clear"])
    expect("wave", ["wave", "a"], ["DJWAVE A"])
    expect("cue-set at playhead", ["cue-set", "a"], ["DJCUE A"])
    expect("cue-set at seconds", ["cue-set", "b", "12.5"],
           ["DJCUE B 12.5"])
    expect("cue-play", ["cue-play", "a"], ["DJCUEPLAY A"])
    expect("crossfader sharp curve",
           ["crossfader", "50", "sharp"], ["DJXFADER 0 sharp"])
    expect("crossfader smooth curve",
           ["crossfader", "25", "smooth"], ["DJXFADER -50 smooth"])
    expect("fx-param keeps type + wet",
           ["fx-param", "500"], ["DJSTATUS", "DJFX echo BOTH 40 500.000"])

    rc, reply, lines = run("frobnicate")
    check("unknown subverb is JSON bad-argument",
          rc == 1 and lines == [] and reply.get("code") == "bad-argument",
          f"rc={rc} lines={lines} reply={reply}")

    if FAILURES:
        print(f"{len(FAILURES)} music-dj CLI tests FAILED")
        return 1
    print("all music-dj CLI tests passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
