#!/bin/sh
# SevynOS v2 — headless Fabric WebSocket probe (CI gate).
#
# Builds the rn-fabric-websocket bundle (--bundler metro --renderer
# fabric), starts the loopback echo server
# (v2/rn/host/test-websocket-server.mjs, stdlib only), runs the built
# host headless, and asserts the JSI-global gate: `new WebSocket`
# resolves from JS, the socket opens, and a text message round-trips
# ("WS: open" + "WS: echo: hello-ws" in the headless ops dump). Fails
# loudly if any assertion is absent — a missing marker is a failure,
# not a skip (the m9 false-green lesson: a green check only proves
# what it asserts). The close handshake is proven by the C++ test
# (test-websocket.cc), not here — this probe's job is the JS-global
# proof.
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-websocket.sh [host-binary] [deps-dir]
# Defaults: host /tmp/sevyn-rn-host, deps v2/rn/host/deps.
# Needs node + npm (the Metro toolchain) and DejaVu fonts
# (fonts-dejavu-core — the mount measures text the same way the
# hello probe does; without a font the layout is 0 wide).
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
trap 'rm -rf "$WORK"; [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null || true' EXIT INT TERM

# --- Start the loopback echo server --------------------------------------
# It prints WS_SERVER_PORT=<port> on stdout once it is listening.
SERVER_LOG="$WORK/server.log"
node "$ROOT/rn/host/test-websocket-server.mjs" >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
WS_PORT=""
for _ in $(seq 1 100); do
  if grep -q "^WS_SERVER_PORT=" "$SERVER_LOG" 2>/dev/null; then
    WS_PORT="$(sed -n 's/^WS_SERVER_PORT=//p' "$SERVER_LOG" | head -1)"
    break
  fi
  # The server died before listening: fail loudly with its log.
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "error: echo server died before listening; log:" >&2
    cat "$SERVER_LOG" >&2
    exit 1
  fi
  sleep 0.1
done
[ -n "$WS_PORT" ] || { echo "error: echo server did not print a port; log:" >&2; cat "$SERVER_LOG" >&2; exit 1; }
WS_URL="ws://127.0.0.1:$WS_PORT/"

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

# --- Build the fabric websocket bundle -----------------------------------
# The bundle opens new WebSocket(__SEVYN_WS_URL__). The probe
# substitutes the loopback URL into a $WORK copy of the test app —
# the checked-in index.tsx keeps the token, so the file stays the
# same on every machine and the probe never rewrites the repo.
SRC_COPY="$WORK/rn-fabric-websocket"
cp -r "$ROOT/apps/test/rn-fabric-websocket" "$SRC_COPY"
sed -i "s|__SEVYN_WS_URL__|$WS_URL|g" "$SRC_COPY/index.tsx"
if grep -q "__SEVYN_WS_URL__" "$SRC_COPY/index.tsx"; then
  echo "error: websocket URL token not substituted" >&2; exit 1
fi
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$SRC_COPY" \
  --out "$WORK/rn-fabric-websocket.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-websocket.sevyn" ] || { echo "error: rn-fabric-websocket.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-websocket.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
[ -f "$WORK/bundle/manifest.json" ] || { echo "error: manifest.json not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Run the host headless -------------------------------------------------
LOG="$WORK/host.log"
"$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 500 \
  --app rn-fabric-websocket --name "Fabric WebSocket" --color "#5B5BD6" --glyph W \
  --headless --headless-seconds 8 >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) -----------------------
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "SEVYN_FABRIC_MOUNT" "$LOG" || fail "no SEVYN_FABRIC_MOUNT (no mount transaction logged)"
grep -q "FABRIC mount committed surface 1" "$LOG" || \
  fail "no FABRIC mount committed marker (mount did not present)"
# The JSI-global gate: the bundle opened the socket (the onopen
# handler rendered "WS: open") and the echo came back (the onmessage
# handler rendered "WS: echo: hello-ws"). Both lines are rendered
# Text, so they appear in the headless ops dump in the host log.
grep -q "WS: open" "$LOG" || fail "no WS: open in headless ops (new WebSocket did not open from JS)"
grep -q "WS: echo: hello-ws" "$LOG" || fail "no WS: echo: hello-ws in headless ops (no message round-trip)"
echo "PASS: fabric websocket mounted (new WebSocket opened from JS, hello-ws echoed)"
