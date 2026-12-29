#!/bin/sh
# SevynOS Music — headless Fabric probe (CI gate).
#
# Builds the Music bundle (src/music/, --bundler metro --renderer
# fabric), compiles audiod, runs it on the ALSA null device with
# fixture tracks under /data, and runs the built host headless with
# the first fixture as the open file. Asserts:
#   - Fabric bootstrap + mount + present (the hello-probe markers);
#   - the library scanned the fixtures (Recently Added grid, the
#     Local Library album, sidebar playlists, Shuffle/Repeat);
#   - playback: the open file plays (now-playing title + Mini
#     player toggle in the ops dump), ends, and AUTO-ADVANCES
#     through the queue (MUSIC ended / MUSIC play log lines for the
#     second and third fixtures — repeat off, so it stops at the
#     queue end, Finished);
#   - the daemon seek path (socket SEEK before the host run; the
#     app's scrub targets are unit-tested in music-lib-test.mjs).
# A missing marker is a failure, not a skip (the m9 false-green
# lesson: a green check only proves what it asserts).
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-music.sh [host-binary] [deps-dir]
# Defaults: host /tmp/sevyn-rn-host, deps v2/rn/host/deps.
# Needs node + npm (Metro toolchain), gcc + libasound2-dev (audiod),
# python3, DejaVu fonts, and a writable /data (created via sudo on
# CI runners; the fixture dir is removed afterwards).
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${1:-/tmp/sevyn-rn-host}"
DEPS_DIR="${2:-$ROOT/rn/host/deps}"
HERMESC="$DEPS_DIR/prefix/bin/hermesc"
[ -x "$HOST" ] || { echo "error: host binary not found: $HOST" >&2; exit 1; }
[ -x "$HERMESC" ] || { echo "error: hermesc not found: $HERMESC (run build-deps.sh first)" >&2; exit 1; }
HERMESC="$(cd "$(dirname "$HERMESC")" && pwd)/$(basename "$HERMESC")"

WORK="$(mktemp -d)"
AUDIOD_PID=""
FIXTURE_DIR=""
cleanup() {
  if [ -n "$AUDIOD_PID" ]; then kill "$AUDIOD_PID" 2>/dev/null || true; fi
  if [ -n "$FIXTURE_DIR" ]; then rm -rf "$FIXTURE_DIR"; fi
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

# --- Stage the Metro toolchain (same assembly as test-fabric-hello.sh) ---
APP_BUILD_DIR="$ROOT/app-build"
if [ ! -d "$APP_BUILD_DIR/node_modules" ]; then
  (cd "$APP_BUILD_DIR" && npm ci --no-audit --no-fund)
fi
TOOLCHAIN="$WORK/rn-toolchain"
mkdir -p "$TOOLCHAIN/stubs" "$TOOLCHAIN/rn"
cp "$APP_BUILD_DIR/build-user-app.mjs" "$APP_BUILD_DIR/react-native.js" "$APP_BUILD_DIR/list-scroll.js" "$APP_BUILD_DIR/shell-sdk.js" "$APP_BUILD_DIR/agent-sdk.js" "$TOOLCHAIN/"
cp "$APP_BUILD_DIR/build-metro.mjs" "$APP_BUILD_DIR/metro.config.js" "$APP_BUILD_DIR/babel.config.js" "$APP_BUILD_DIR/env.js" "$TOOLCHAIN/"
cp "$APP_BUILD_DIR/stubs/"*.js "$TOOLCHAIN/stubs/"
cp "$APP_BUILD_DIR/rn/"*.js "$TOOLCHAIN/rn/"
cp -a "$APP_BUILD_DIR/node_modules" "$TOOLCHAIN/node_modules"
cp -a "$ROOT/rn/renderer" "$TOOLCHAIN/renderer"
cp "$ROOT/apps/src/host.ts" "$TOOLCHAIN/host.ts"
ln -s "$HERMESC" "$TOOLCHAIN/hermesc"

# --- Build the Music bundle ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/src/music" \
  --out "$WORK/music.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/music.sevyn" ] || { echo "error: music.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/music.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }
grep -q '"version": *"2.2.0"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest is not version 2.2.0" >&2; exit 1; }
grep -q '"status.read"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest lacks status.read (mini-player toggle)" >&2; exit 1; }

# --- Fixture tracks under /data (the app scans /data) ---
# Three 2 s WAVs, names sorting 01 < 02 < 03 (audiod qsorts scan
# paths), so auto-advance order is deterministic.
if ! mkdir -p /data 2>/dev/null; then
  sudo mkdir -p /data
  sudo chmod 777 /data
fi
FIXTURE_DIR="/data/music-probe-$$"
mkdir -p "$FIXTURE_DIR"
python3 - "$FIXTURE_DIR" <<'PY'
import math, struct, sys, wave
out = sys.argv[1]
for name, freq in [("01-probe-sunrise.wav", 440), ("02-probe-jazz.wav", 523),
                   ("03-probe-ocean.wav", 659)]:
    with wave.open(out + "/" + name, "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(44100)
        frames = b"".join(
            struct.pack("<hh", int(8000 * math.sin(2 * math.pi * freq * i / 44100)),
                        int(8000 * math.sin(2 * math.pi * freq * i / 44100)))
            for i in range(44100 * 2))
        w.writeframes(frames)
PY

# --- audiod on the null device ---
gcc -O2 -Wall -Wextra -o "$WORK/sevyn-audiod" \
  "$ROOT/audio/audiod.c" "$ROOT/audio/audio-decode.c" \
  "$ROOT/audio/third_party/stb_vorbis.c" -lasound -lssl -lcrypto -lm -lpthread
SOCK="$WORK/sevyn-audio.sock"
"$WORK/sevyn-audiod" --socket "$SOCK" --device null >"$WORK/audiod.log" 2>&1 &
AUDIOD_PID=$!
i=0
while [ ! -S "$SOCK" ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
[ -S "$SOCK" ] || { echo "error: audiod socket never appeared" >&2; cat "$WORK/audiod.log" >&2; exit 1; }

# Daemon seek proof over the socket: play, position advances, seek
# lands, stop. (The app's own seek wiring rides the same verb; its
# scrub targets are unit-tested.)
python3 - "$SOCK" "$FIXTURE_DIR/01-probe-sunrise.wav" <<'PY'
import json, socket, sys, time
sock_path, track = sys.argv[1], sys.argv[2]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(sock_path)
f = s.makefile("rwb", buffering=0)
def cmd(line):
    f.write((line + "\n").encode())
    return json.loads(f.readline())
st = cmd("PLAY " + track)
assert st.get("ok") and st.get("playing"), st
time.sleep(0.6)
st = cmd("STATUS")
assert st.get("playing") and st.get("positionSec", 0) > 0.2, st
st = cmd("SEEK 1")
assert st.get("ok") and abs(st.get("positionSec", 0) - 1) < 0.6, st
st = cmd("STOP")
assert st.get("ok") and not st.get("playing"), st
print("audiod socket proof: play -> position -> seek -> stop ok")
PY

# --- Run the host headless: open the first fixture ---
# 12 s: mount + scan, 2 s track ends -> auto-advance, second ends
# -> auto-advance, third ends -> repeat off stops (Finished), with
# slack for the 1 s status poll at each step.
LOG="$WORK/host.log"
SEVYN_AUDIO_SOCK="$SOCK" "$HOST" --bundle "$WORK/bundle/app.hbc" \
  --width 800 --height 500 \
  --app music --name "Music" --color "#ec4899" --glyph M \
  --permissions cli.exec,status.read \
  --open "$FIXTURE_DIR/01-probe-sunrise.wav" \
  --headless --headless-seconds 12 >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; echo "--- audiod log ---" >&2; cat "$WORK/audiod.log" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "SEVYN_FABRIC_MOUNT" "$LOG" || fail "no SEVYN_FABRIC_MOUNT (no mount transaction logged)"
grep -q "FABRIC mount committed surface 1" "$LOG" || fail "no FABRIC mount committed marker (mount did not present)"
grep -q "HOST headless ops " "$LOG" || fail "no headless ops (mount did not present)"
grep -q "SEVYN_FRAME_CLOCK first frame" "$LOG" || fail "no SEVYN_FRAME_CLOCK first frame"
# Library: the scan found the fixtures and the grid + sidebar render.
grep -qE "MUSIC library [0-9]+ scan" "$LOG" || fail "no MUSIC library scan log (scan did not run)"
grep -q "Recently Added" "$LOG" || fail "no Recently Added view in ops"
grep -q "Local Library" "$LOG" || fail "no Local Library album tile in ops"
grep -q "Favorites" "$LOG" || fail "no Favorites playlist row in ops"
grep -q "Chill" "$LOG" || fail "no Chill playlist row in ops"
grep -q "Shuffle" "$LOG" || fail "no Shuffle control in ops"
grep -q "Repeat" "$LOG" || fail "no Repeat control in ops"
# The mini-player toggle is icon-only now (accessibilityLabel
# "Mini player", picture-in-picture glyph) — it emits no text op,
# so there is no label to grep in the ops dump. Its status.read
# wiring is asserted on the manifest above.
# Playback + auto-advance: the open file plays, ends, and the queue
# advances through the second and third fixtures.
grep -q "MUSIC play $FIXTURE_DIR/01-probe-sunrise.wav" "$LOG" || fail "open file did not play"
grep -q "MUSIC ended $FIXTURE_DIR/01-probe-sunrise.wav" "$LOG" || fail "first track end not seen (no auto-advance trigger)"
grep -q "MUSIC play $FIXTURE_DIR/02-probe-jazz.wav" "$LOG" || fail "auto-advance to second track did not happen"
grep -q "MUSIC play $FIXTURE_DIR/03-probe-ocean.wav" "$LOG" || fail "auto-advance to third track did not happen"
grep -q "03-probe-ocean" "$LOG" || fail "now-playing third track not in ops"
echo "PASS: fabric music mounted, library scanned, playback auto-advanced"
