#!/bin/sh
# SevynOS PWA paint — headless Fabric present probe (CI gate).
#
# Builds the real Browser bundle the way the genesis image does
# (src/browser/, --bundler metro --renderer fabric) and runs it
# headless under a catalog PWA id (pwa-www-youtube-com-*) — the
# exact clone identity Add to Dock / the Store Web apps catalog
# installs — plus a plain "browser" regression run. Asserts mount
# committed, presents > 0, and a non-black opaque root. GF65
# nightly 03bef5ec: PWA installs, window opens, root never mounts
# (host started the surface under the pwa id; the bundle registers
# only "browser"), watchdog "not responding".
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-pwa-paint.sh [host-binary] [deps-dir]
# Defaults: host /tmp/sevyn-rn-host, deps v2/rn/host/deps.
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${1:-/tmp/sevyn-rn-host}"
DEPS_DIR="${2:-$ROOT/rn/host/deps}"
HERMESC="$DEPS_DIR/prefix/bin/hermesc"
[ -x "$HOST" ] || { echo "error: host binary not found: $HOST" >&2; exit 1; }
[ -x "$HERMESC" ] || { echo "error: hermesc not found: $HERMESC (run build-deps.sh first)" >&2; exit 1; }
HERMESC="$(cd "$(dirname "$HERMESC")" && pwd)/$(basename "$HERMESC")"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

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

# --- Build the Browser bundle (the image's exact path) ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/src/browser" \
  --out "$WORK/browser.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/browser.sevyn" ] || { echo "error: browser.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/browser.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Run headless: PWA clone id first, then Browser regression ---
run_case() {
  LOG="$WORK/host-$1.log"
  "$HOST" --bundle "$WORK/bundle/app.hbc" \
    --width 800 --height 500 \
    --app "$1" --name "$2" --color "#ff0000" --glyph Y \
    --permissions cli.exec,browser \
    --headless --headless-seconds 8 --headless-out "$WORK/ops-$1.json" >"$LOG" 2>&1 || {
    echo "error: host exited non-zero ($1); log:" >&2; cat "$LOG" >&2; exit 1; }
}
run_case pwa-www-youtube-com-gate YouTube
run_case browser Browser
LOG="$WORK/host-pwa-www-youtube-com-gate.log"

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "FABRIC mount committed surface 1" "$LOG" || fail "no FABRIC mount committed marker (mount did not present)"
grep -q "HOST headless ops " "$LOG" || fail "no headless ops (mount did not present)"
grep -q "SEVYN_FRAME_CLOCK first frame" "$LOG" || fail "no SEVYN_FRAME_CLOCK first frame"
for case_log in "$WORK/host-pwa-www-youtube-com-gate.log" "$WORK/host-browser.log"; do
  grep -q "FABRIC mount committed surface 1" "$case_log" || fail "no mount committed in $case_log"
  grep -qE "HOST headless run complete \([0-9]+ seconds, [1-9][0-9]* presents\)" "$case_log" || fail "zero presents in $case_log"
done
grep -q "HOST pwa moduleName pwa-www-youtube-com-gate -> browser" "$LOG" || fail "pwa moduleName mapping not logged"
# The black-window assertion: at least one present reached the surface.
grep -qE "HOST headless run complete \([0-9]+ seconds, [1-9][0-9]* presents\)" "$LOG" || \
  fail "zero presents (black window: bundle ran but never presented)"
# Non-black root assert (round 2): the largest rect must cover
# >=90% of the window, be opaque (alpha 255, opacity 1), and not
# be pure black — a presented-but-black frame fails here.
python3 - "$WORK/ops-pwa-www-youtube-com-gate.json" <<'PYEOF' || fail "root frame is black/transparent/clipped"
import json, sys
d = json.load(open(sys.argv[1]))
rects = [o for o in d["ops"] if o.get("type") == "rect"]
assert rects, "no rect ops"
root = max(rects, key=lambda o: o["w"] * o["h"])
assert root["w"] * root["h"] >= 0.9 * d["width"] * d["height"], root
assert root.get("alpha", 255) == 255 and root.get("opacity", 1) == 1, root
assert root["color"].lower() not in ("#000000", "#000"), root
PYEOF
echo "PASS: pwa clone + browser mounted and presented"
