#!/bin/sh
# Sevyn Maps S6 — headless Fabric Maps app probe (CI gate).
#
# Builds the Maps bundle (src/maps/, --bundler metro --renderer
# fabric) and runs the built host headless. Asserts the S6
# done-line pieces a headless run can prove:
#   - Fabric bootstrap + mount; the native SevynMapView mounts
#     inside the real app and publishes a real map frame
#     (distinct-colour count from the SHM segment, MapFrame op);
#   - app chrome renders: search field, Saved Places, My
#     Location, the interim-service labels, and the required
#     "© OpenStreetMap contributors" attribution on the map;
#   - a synthetic tap on the map drops a pin (place card with
#     Directions / Save actions; reverse geocode degrades
#     gracefully — the headless host has no `sevyn` CLI, so the
#     interim services are unreachable here and the app must say
#     so, not blank);
#   - the zoom control moves the camera (region zoom rises);
#   - typing in search focuses the field and the search attempt
#     resolves to results or the honest unavailable line.
# Search/pin/directions service logic is unit-tested against
# fixtures in v2/apps/test/maps-lib-test.mjs; the native route
# polyline is asserted in test-fabric-mapview.sh (setRoute).
# A missing marker is a failure, not a skip.
#
# Needs network for the OpenFreeMap Liberty style/tiles, like the
# S2 backend test. The headless window is generous (cold tile
# fetch dominates); overdue input events fire in order once the
# blocking first render returns.
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh
# + build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-maps.sh [host-binary] [deps-dir]
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${1:-/tmp/sevyn-rn-host}"
DEPS_DIR="${2:-$ROOT/rn/host/deps}"
HERMESC="$DEPS_DIR/prefix/bin/hermesc"
[ -x "$HOST" ] || { echo "error: host binary not found: $HOST" >&2; exit 1; }
[ -x "$HERMESC" ] || { echo "error: hermesc not found: $HERMESC (run build-deps.sh first)" >&2; exit 1; }
HERMESC="$(cd "$(dirname "$HERMESC")" && pwd)/$(basename "$HERMESC")"

WORK="$(mktemp -d)"
STATE_BACKUP=""
cleanup() {
  if [ -n "$STATE_BACKUP" ] && [ -f "$STATE_BACKUP" ]; then
    mv "$STATE_BACKUP" /data/.maps-state.json 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

# Deterministic first launch: move any existing Maps state aside.
if [ -f /data/.maps-state.json ]; then
  STATE_BACKUP="$WORK/maps-state-backup.json"
  mv /data/.maps-state.json "$STATE_BACKUP" 2>/dev/null || STATE_BACKUP=""
fi

# --- Stage the Metro toolchain (same assembly as test-fabric-music.sh) ---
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

# --- Build the Maps bundle ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/src/maps" \
  --out "$WORK/maps.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/maps.sevyn" ] || { echo "error: maps.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/maps.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }
grep -q '"version": *"2.0.2"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest is not version 2.0.2" >&2; exit 1; }
grep -q '"cli.exec"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest lacks cli.exec" >&2; exit 1; }
if grep -q '"browser"' "$WORK/bundle/manifest.json"; then
  echo "error: output manifest still carries the browser permission" >&2; exit 1
fi

# --- Synthetic input ---
# 800x500: panel is left 16..368; the map tap lands right of it
# (620,250); zoom + is the top-right control (764,36); the search
# field sits under the Maps title (~180,92). Times are generous;
# overdue events fire in order after the blocking first render.
INPUT="$WORK/input.txt"
cat >"$INPUT" <<'EOF'
50000 tap 180 92
51500 type Kingston
60000 tap 620 250
68000 tap 764 36
EOF

# --- Run the host headless ---
LOG="$WORK/host.log"
"$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 500 \
  --app maps --name "Maps" --color "#15803d" --glyph M \
  --permissions cli.exec \
  --headless --headless-seconds 90 --headless-input "$INPUT" >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "SEVYN_FABRIC_MOUNT Create SevynMapView" "$LOG" || \
  fail "no Create SevynMapView (native map did not mount in the app)"
COLORS=$(grep -o "SEVYN_MAP frame .*colors=[0-9-]*" "$LOG" | head -1 | sed "s/.*colors=//")
[ -n "$COLORS" ] || fail "no SEVYN_MAP frame line (no frame published)"
[ "$COLORS" -gt 256 ] 2>/dev/null || \
  fail "SEVYN_MAP frame colors=$COLORS (not a real map frame)"
grep -q "FABRIC mount map .* mapFrame asset=/sevyn-map-1" "$LOG" || \
  fail "no MapFrame op for /sevyn-map-1"
grep -q "MAPS loaded" "$LOG" || fail "no MAPS loaded (onMapLoaded did not reach the app)"
# Chrome: panel + attribution + interim labels in the ops dump.
grep -q "SAVED PLACES" "$LOG" || fail "no Saved Places section in ops"
grep -q "MY LOCATION" "$LOG" || fail "no My Location section in ops"
grep -q "OpenStreetMap contributors" "$LOG" || \
  fail "no OpenStreetMap attribution on the map"
grep -q "Photon (interim)" "$LOG" || fail "no interim search label in ops"
grep -q "OSRM demo (interim)" "$LOG" || fail "no interim routing label in ops"
# Tap -> pin + place card.
grep -q "MAPS pin lat=" "$LOG" || fail "no MAPS pin (map tap did not drop a pin)"
grep -q "Directions" "$LOG" || fail "no Directions action in place card ops"
grep -q "Set as My Location" "$LOG" || fail "no Set as My Location action in ops"
# Zoom control moved the camera past the initial zoom 13.
grep -Eq "SEVYN_MAP region .*zoom=1[4-9]" "$LOG" || \
  fail "no zoomed region (zoom control did not move the camera)"
# Search typing reached the field; the attempt resolved honestly
# (results if a sevyn CLI exists on the runner, else unavailable).
grep -q "Kingston" "$LOG" || fail "typed search text never reached the field"
grep -Eq "MAPS search|Search is unavailable" "$LOG" || \
  fail "search attempt never resolved (no results log, no unavailable line)"
echo "PASS: fabric maps mounted (frame colors=$COLORS), chrome + attribution, pin, zoom, search"
