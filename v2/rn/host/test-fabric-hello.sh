#!/bin/sh
# SevynOS v2 B1b — headless Fabric hello-world probe (CI gate).
#
# Builds the rn-fabric-hello bundle (--bundler metro --renderer
# fabric), runs the built host headless, and asserts the Fabric gate:
# the host bootstraps Fabric, logs the mount mutations, and the Text
# node gets a measured two-line size. Fails loudly if any assertion
# is absent — a missing marker is a failure, not a skip (the m9
# false-green lesson: a green check only proves what it asserts).
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-hello.sh [host-binary] [deps-dir]
# Defaults: host /tmp/sevyn-rn-host, deps v2/rn/host/deps.
# Needs node + npm (the Metro toolchain) and DejaVu fonts
# (fonts-dejavu-core — without a font the TextLayoutManager measures
# 0 wide, nothing wraps, and the two-line assertion fails).
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${1:-/tmp/sevyn-rn-host}"
DEPS_DIR="${2:-$ROOT/rn/host/deps}"
HERMESC="$DEPS_DIR/prefix/bin/hermesc"
[ -x "$HOST" ] || { echo "error: host binary not found: $HOST" >&2; exit 1; }
[ -x "$HERMESC" ] || { echo "error: hermesc not found: $HERMESC (run build-deps.sh first)" >&2; exit 1; }
# HERMESC must be absolute: ln -s stores its target verbatim, and a
# relative target resolves from the link's directory ($WORK, under
# /tmp) — not from the CWD. A relative $2 makes $HERMESC relative,
# the staged link dangles, and build-user-app.mjs's existsSync check
# rejects it even though the binary exists in the deps dir.
HERMESC="$(cd "$(dirname "$HERMESC")" && pwd)/$(basename "$HERMESC")"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

# --- Stage the Metro toolchain (same assembly as build-m9-image.sh) ---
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

# --- Build the fabric hello bundle ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/test/rn-fabric-hello" \
  --out "$WORK/rn-fabric-hello.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-hello.sevyn" ] || { echo "error: rn-fabric-hello.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-hello.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
[ -f "$WORK/bundle/manifest.json" ] || { echo "error: manifest.json not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Run the host headless ---
LOG="$WORK/host.log"
"$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 500 \
  --app rn-fabric-hello --name "Fabric Hello" --color "#5B5BD6" --glyph F \
  --headless --headless-seconds 8 >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "SEVYN_FABRIC_MOUNT" "$LOG" || fail "no SEVYN_FABRIC_MOUNT (no mount transaction logged)"
# The Text node: "Hello, SevynOS — Fabric is live" at fontSize 20 in a
# 220px card wraps to two lines (line height 25) → raw height 50, but the
# frame is 51: measure() rounds through Meta's
# internal_roundTextMeasurementToPixelGrid, which adds a 0.001 epsilon
# before ceil so a height sitting exactly on a pixel boundary gains one
# pixel (RN #53450 — without it the final line can clip). The frame is
# printed as WxH; the width depends on the wrap, the height is the proof
# the TextLayoutManager measured + wrapped.
grep -qE "SEVYN_FABRIC_MOUNT (Create|Update) Paragraph .* [0-9]+x51" "$LOG" || \
  fail "no Paragraph mutation with a two-line frame height (51)"
# B1c: the mount presents through the host's present path — the
# Fabric-only commit marker (emitted only by the mount path, after
# the present) and the headless ops dump carrying the mounted text
# (the hello line + the tap counter). Without these the probe would
# prove the runtime boots and logs mutations, but not that anything
# reaches the screen.
grep -q "FABRIC mount committed surface 1" "$LOG" || \
  fail "no FABRIC mount committed marker (mount did not present)"
grep -q "HOST headless ops " "$LOG" || fail "no headless ops (mount did not present)"
grep -q "Hello, SevynOS" "$LOG" || fail "no hello text in headless ops"
grep -q "Taps: 0" "$LOG" || fail "no tap counter text in headless ops"
# B1e: the present path ticks the frame clock — the first-frame marker
# is emitted once per process by SevynFrameClock::onFramePresented, so
# its presence proves the present-driven clock is live (not just wired).
grep -q "SEVYN_FRAME_CLOCK first frame" "$LOG" || \
  fail "no SEVYN_FRAME_CLOCK first frame (present path did not tick the clock)"
# Text-layout regressions: 11pt/8pt paint at measured size (ops
# fontSize), the long word ellipsizes inside 120px, and
# adjustsFontSizeToFit shrinks 20pt to fit 120px.
grep -q '"t":"@realkevonporter yesterday"[^}]*"fs":11[,}]' "$LOG" || \
  fail "11pt metadata did not paint at 11pt (font floor regression)"
grep -q '"t":"COLLECTION VALUE"[^}]*"fs":8[,}]' "$LOG" || \
  fail "8pt label did not paint at 8pt (font floor regression)"
grep -q 'Supercalifragili' "$LOG" || fail "long word missing"
grep -q '…' "$LOG" || fail "numberOfLines=1 long word not ellipsized"
grep -qE '"t":"1,234,567 TD"[^}]*"fs":([0-9]|1[0-9])(\.[0-9]+)?[,}]' "$LOG" || \
  fail "adjustsFontSizeToFit did not shrink 20pt value to fit"
echo "PASS: fabric hello mounted (bootstrap + mount log + two-line Paragraph)"
