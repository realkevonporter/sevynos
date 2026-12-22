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
sync/loop/hotcue/wave/cue-set/cue-play translation, all six FX
(phaser/gate/crush are real insert effects), the second FX unit,
fx-assign/fx-division, and the 1.4.0 premium verbs (mic level/
duck/talkover, automix/autoqueue, sampler, limiter/comp/agc,
record-mix/history, pfl, keylock/keyshift/jog/nudge/slip/reverse/
quantize/beatgrid/beatjump/track) plus older-form aliases.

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
        "fx": {"type": "echo", "assign": "BOTH", "wet": 40, "param": 375,
               "beatDiv": 0, "insert": False},
        "fx2": {"type": "off", "assign": "BOTH", "wet": 50, "param": 375,
                "beatDiv": 0, "insert": False},
        "dynamics": {
            "limiter": {"on": True, "ceilingDb": -0.3},
            "compressor": {"on": False, "thresholdDb": -18, "ratio": 3},
            "agc": {"on": False, "targetDb": -14},
        },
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
    expect("fx-amount keeps type/assign/param",
           ["fx-amount", "70"], ["DJSTATUS", "DJFX echo BOTH 70 375.000"])
    for name in ("phaser", "gate", "crush"):
        expect(f"fx {name} on (insert effect)",
               ["fx", name, "on", "50", "a"],
               ["DJSTATUS", f"DJFX {name} A 50"])
    expect("fx beat division form",
           ["fx", "echo", "on", "40", "both", "beat", "1/2"],
           ["DJSTATUS", "DJFX echo BOTH 40 beat 1/2"])
    expect("fx bare division means beat div",
           ["fx", "echo", "on", "40", "both", "1/4"],
           ["DJSTATUS", "DJFX echo BOTH 40 beat 1/4"])
    expect("fx2 second unit",
           ["fx2", "crush", "on", "60", "both"],
           ["DJFX2 crush BOTH 60"])
    expect("fx2 off", ["fx2", "crush", "off"], ["DJFX2 off"])
    expect("fx-assign re-assigns active unit",
           ["fx-assign", "a"], ["DJSTATUS", "DJFX echo A 40 375.000"])
    expect("fx-division beat-syncs active unit",
           ["fx-division", "1/2"],
           ["DJSTATUS", "DJFX echo BOTH 40 375.000 beat 1/2"])
    expect("fx-division off clears beat sync",
           ["fx-division", "off"],
           ["DJSTATUS", "DJFX echo BOTH 40 375.000 beat off"])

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

    # 1.4.0 premium verbs (engine forms).
    expect("mic on", ["mic", "on"], ["DJMIC on"])
    expect("mic level", ["mic", "level", "110"], ["DJMIC level 110"])
    expect("mic duck percent", ["mic", "duck", "70"], ["DJMIC duck 70"])
    expect("mic talkover", ["mic", "talkover", "on"],
           ["DJMIC talkover on"])
    expect("automix on", ["automix", "on"], ["DJAUTOMIX on"])
    expect("automix next", ["automix", "next"], ["DJAUTOMIX next"])
    expect("automix mode fade", ["automix", "mode", "fade"],
           ["DJAUTOMIX mode fade"])
    expect("automix crossfade", ["automix", "crossfade", "8"],
           ["DJAUTOMIX crossfade 8"])
    expect("automix fade", ["automix", "fade", "4"], ["DJAUTOMIX fade 4"])
    expect("automix jingle path",
           ["automix", "jingle", "/data/Music/sting.wav"],
           ["DJAUTOMIX jingle /data/Music/sting.wav"])
    expect("automix jingle-every", ["automix", "jingle-every", "4"],
           ["DJAUTOMIX jingle-every 4"])
    expect("autoqueue add local",
           ["autoqueue", "add", "/data/Music/a.mp3"],
           ["DJAUTOQUEUE add /data/Music/a.mp3"])
    expect("autoqueue add station url + token",
           ["autoqueue", "add",
            "https://music.sevynos.org/api/tracks/9/file", "tok"],
           ["DJAUTOQUEUE add "
            "https://music.sevynos.org/api/tracks/9/file tok"])
    expect("autoqueue remove", ["autoqueue", "remove", "1"],
           ["DJAUTOQUEUE remove 1"])
    expect("autoqueue clear", ["autoqueue", "clear"], ["DJAUTOQUEUE clear"])
    expect("sampler load", ["sampler", "load", "2", "/data/Music/liner.wav"],
           ["DJSAMPLER load 2 /data/Music/liner.wav"])
    expect("sampler play", ["sampler", "play", "2"], ["DJSAMPLER play 2"])
    expect("sampler stop", ["sampler", "stop", "2"], ["DJSAMPLER stop 2"])
    expect("sampler clear", ["sampler", "clear", "2"],
           ["DJSAMPLER clear 2"])
    expect("sampler mode loop", ["sampler", "mode", "2", "loop"],
           ["DJSAMPLER mode 2 loop"])
    expect("sampler gain", ["sampler", "gain", "2", "120"],
           ["DJSAMPLER gain 2 120"])
    expect("limiter on ceiling", ["limiter", "on", "-1"],
           ["DJLIMITER on -1"])
    expect("comp on threshold ratio", ["comp", "on", "-18", "3"],
           ["DJCOMP on -18 3"])
    expect("agc on target", ["agc", "on", "-14"], ["DJAGC on -14"])
    expect("record-mix path",
           ["record-mix", "/data/Music/SevynMix-x.wav"],
           ["DJRECORD /data/Music/SevynMix-x.wav"])
    expect("record-mix off", ["record-mix", "off"], ["DJRECORD off"])
    expect("history full", ["history"], ["DJHISTORY"])
    expect("history clear", ["history", "clear"], ["DJHISTORY clear"])
    expect("pfl deck", ["pfl", "a"], ["DJPFL A"])
    expect("pfl off", ["pfl", "off"], ["DJPFL off"])
    expect("keylock", ["keylock", "a", "on"], ["DJKEYLOCK A on"])
    expect("keyshift", ["keyshift", "b", "2"], ["DJKEYSHIFT B 2"])
    expect("jog", ["jog", "a", "0.25"], ["DJJOG A 0.25"])
    expect("nudge pct ms", ["nudge", "a", "-6", "5000"],
           ["DJNUDGE A -6 5000"])
    expect("slip", ["slip", "a", "on"], ["DJSLIP A on"])
    expect("reverse", ["reverse", "b", "on"], ["DJREVERSE B on"])
    expect("quantize", ["quantize", "a", "on"], ["DJQUANTIZE A on"])
    expect("beatgrid set", ["beatgrid", "a", "set", "124", "1.5"],
           ["DJBEATGRID A set 124 1.5"])
    expect("beatgrid halve", ["beatgrid", "a", "halve"],
           ["DJBEATGRID A halve"])
    expect("beatgrid shift", ["beatgrid", "b", "shift", "-0.01"],
           ["DJBEATGRID B shift -0.01"])
    expect("beatjump", ["beatjump", "a", "-4"], ["DJBEATJUMP A -4"])
    expect("track save", ["track", "a", "save"], ["DJTRACK A save"])
    expect("key manual", ["key", "a", "A", "minor"], ["DJKEY A A minor"])

    # Older-form aliases land on the same engine verbs.
    expect("alias key-lock", ["key-lock", "a", "on"], ["DJKEYLOCK A on"])
    expect("alias key-shift", ["key-shift", "b", "-2"],
           ["DJKEYSHIFT B -2"])
    expect("alias grid-half", ["grid-half", "a"], ["DJBEATGRID A halve"])
    expect("alias grid-double", ["grid-double", "b"],
           ["DJBEATGRID B double"])
    expect("alias grid-nudge ms", ["grid-nudge", "b", "-10"],
           ["DJBEATGRID B shift -0.010"])
    expect("alias mic gain = level", ["mic", "gain", "110"],
           ["DJMIC level 110"])
    expect("alias mic mute on = mic off", ["mic", "mute", "on"],
           ["DJMIC off"])
    expect("alias mic mute off = mic on", ["mic", "mute", "off"],
           ["DJMIC on"])
    expect("alias automix-mode timed", ["automix-mode", "timed"],
           ["DJAUTOMIX mode crossfade"])
    expect("alias automix-crossfade", ["automix-crossfade", "8"],
           ["DJAUTOMIX crossfade 8"])
    expect("alias automix-jingle-every off",
           ["automix-jingle-every", "off"], ["DJAUTOMIX jingle-every 0"])
    expect("alias automix-queue add",
           ["automix-queue", "add", "/data/Music/a.mp3"],
           ["DJAUTOQUEUE add /data/Music/a.mp3"])
    expect("alias cart assign = sampler load",
           ["cart", "assign", "3", "/data/Music/liner.wav"],
           ["DJSAMPLER load 3 /data/Music/liner.wav"])
    expect("alias cart volume = sampler gain",
           ["cart", "volume", "3", "120"], ["DJSAMPLER gain 3 120"])
    expect("alias cart play", ["cart", "play", "3"], ["DJSAMPLER play 3"])
    expect("alias limiter-ceiling keeps on state",
           ["limiter-ceiling", "-2"],
           ["DJSTATUS", "DJLIMITER on -2.0"])
    expect("alias agc-target keeps off state",
           ["agc-target", "-12"], ["DJSTATUS", "DJAGC off -12.0"])
    expect("alias record stop", ["record", "stop"], ["DJRECORD off"])
    rc, reply, lines = run("record", "start")
    check("alias record start = timestamped record-mix",
          rc == 0 and len(lines) == 1
          and lines[0].startswith("DJRECORD /data/Music/SevynMix-")
          and lines[0].endswith(".wav"),
          f"rc={rc} lines={lines} reply={reply}")
    expect("alias history export = history", ["history", "export"],
           ["DJHISTORY"])
    expect("alias pfl a on", ["pfl", "a", "on"], ["DJPFL A"])
    expect("alias pfl a off", ["pfl", "a", "off"], ["DJPFL off"])
    for args, word in ((["brake", "a"], "brake"),
                       (["mic", "eq", "0", "0", "0"], "mic EQ"),
                       (["mic", "fx", "on"], "mic EQ"),
                       (["automix-queue", "move", "1", "0"], "reorder")):
        rc, reply, lines = run(*args)
        check(f"honest unsupported: {' '.join(args)}",
              rc == 1 and lines == []
              and reply.get("code") == "unsupported"
              and word in reply.get("error", ""),
              f"rc={rc} lines={lines} reply={reply}")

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
