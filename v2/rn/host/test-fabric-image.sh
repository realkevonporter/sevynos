#!/bin/sh
# SevynOS v2 B1d — headless Fabric image probe (CI gate).
#
# Builds the rn-fabric-image bundle (--bundler metro --renderer
# fabric), runs the built host headless, and asserts the B1d/B2 gate:
# the ImageManager decodes the bundle's three <Image> nodes (a JPEG
# photo + a PNG icon, file:// URIs to repo files, and a remote PNG
# over a loopback http:// URL) and the Fabric mount emits image ops
# for them. Fails loudly if any assertion is absent — a missing marker
# is a failure, not a skip (the m9 false-green lesson: a green check
# only proves what it asserts).
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-image.sh [host-binary] [deps-dir]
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

# --- Build the fabric image bundle ---
# The bundle's <Image> sources are file:// URIs to repo files. The
# probe substitutes the checkout's absolute paths into a $WORK copy
# of the test app — the checked-in index.tsx keeps the tokens, so
# the file stays the same on every machine and the probe never
# rewrites the repo.
JPEG_PATH="$ROOT/image/sample-media/photos/01-mountain-golden-hour.jpg"
PNG_PATH="$ROOT/shell/icons/camera.png"
[ -f "$JPEG_PATH" ] || { echo "error: sample JPEG not found: $JPEG_PATH" >&2; exit 1; }
[ -f "$PNG_PATH" ] || { echo "error: sample PNG not found: $PNG_PATH" >&2; exit 1; }
# --- Loopback HTTP server for the remote <Image> (B2) ---
# Serves remote.png (a copy of the PNG icon) on a free loopback
# port. The bundle's third <Image> points at it, so the probe
# exercises the real fetch path without touching the network. The
# server binds port 0 and writes its port to a file; the probe reads
# it before building the bundle (the URL is substituted into the
# bundle like the file:// tokens below).
REMOTE_DIR="$WORK/remote"
mkdir -p "$REMOTE_DIR"
cp "$PNG_PATH" "$REMOTE_DIR/remote.png"
REMOTE_PORT_FILE="$WORK/remote.port"
python3 - "$REMOTE_DIR" "$REMOTE_PORT_FILE" <<'PYEOF' &
import http.server, os, socketserver, sys
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
os.chdir(sys.argv[1])
with socketserver.TCPServer(("127.0.0.1", 0), H) as srv:
    open(sys.argv[2], "w").write(str(srv.server_address[1]))
    srv.serve_forever()
PYEOF
REMOTE_SERVER_PID=$!
trap 'kill $REMOTE_SERVER_PID 2>/dev/null; rm -rf "$WORK"' EXIT INT TERM
for _ in $(seq 1 50); do
  [ -s "$REMOTE_PORT_FILE" ] && break
  sleep 0.1
done
REMOTE_PORT="$(cat "$REMOTE_PORT_FILE" 2>/dev/null || true)"
[ -n "$REMOTE_PORT" ] || { echo "error: loopback HTTP server did not start" >&2; exit 1; }
REMOTE_URL="http://127.0.0.1:$REMOTE_PORT/remote.png"

SRC_COPY="$WORK/rn-fabric-image"
cp -r "$ROOT/apps/test/rn-fabric-image" "$SRC_COPY"
sed -i "s|__SEVYN_IMAGE_JPEG__|file://$JPEG_PATH|g; s|__SEVYN_IMAGE_PNG__|file://$PNG_PATH|g; s|__SEVYN_IMAGE_REMOTE__|$REMOTE_URL|g" "$SRC_COPY/index.tsx"
if grep -q "__SEVYN_IMAGE_" "$SRC_COPY/index.tsx"; then
  echo "error: image tokens not substituted" >&2; exit 1
fi
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$SRC_COPY" \
  --out "$WORK/rn-fabric-image.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-image.sevyn" ] || { echo "error: rn-fabric-image.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-image.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
[ -f "$WORK/bundle/manifest.json" ] || { echo "error: manifest.json not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Run the host headless ---
# The remote image's disk cache goes to a $WORK dir (the default
# /data/.sevyn-image-cache is not writable on a CI runner).
LOG="$WORK/host.log"
SEVYN_IMAGE_CACHE_DIR="$WORK/imgcache" \
  "$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 500 \
  --app rn-fabric-image --name "Fabric Image" --color "#5B5BD6" --glyph I \
  --headless --headless-seconds 8 >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "SEVYN_FABRIC_MOUNT" "$LOG" || fail "no SEVYN_FABRIC_MOUNT (no mount transaction logged)"
# B1d: the ImageManager decoded both sources (the JPEG photo and the
# PNG icon) — the decode lines carry the resolved file:// URIs, so a
# line for the JPEG filename proves the JPEG path specifically, not
# just that some image decoded.
grep -q "SEVYN_IMAGE request uri=file://.*01-mountain-golden-hour.jpg" "$LOG" || \
  fail "no SEVYN_IMAGE decode line for the JPEG (ImageManager did not decode it)"
grep -q "SEVYN_IMAGE request uri=file://.*camera.png" "$LOG" || \
  fail "no SEVYN_IMAGE decode line for the PNG (ImageManager did not decode it)"
# B1d: the mount emitted image ops for both nodes — the mount lines
# carry the resolved asset paths, so the JPEG filename in a mount
# line proves the JPEG reached the present path.
grep -q "FABRIC mount image .*01-mountain-golden-hour.jpg" "$LOG" || \
  fail "no FABRIC mount image line for the JPEG (mount did not emit it)"
grep -q "FABRIC mount image .*camera.png" "$LOG" || \
  fail "no FABRIC mount image line for the PNG (mount did not emit it)"
# B2: the ImageManager fetched + decoded the remote image (the
# request line carries the http URI), and the mount emitted an image
# op on the deterministic disk cache path (SHA-256 of the URL) — the
# op is emitted from the first mount and the painter paints it once
# the fetch lands the file.
grep -qF "SEVYN_IMAGE request uri=$REMOTE_URL" "$LOG" || \
  fail "no SEVYN_IMAGE decode line for the remote image (fetch did not complete)"
REMOTE_SHA="$(printf '%s' "$REMOTE_URL" | sha256sum | cut -d' ' -f1)"
grep -q "FABRIC mount image .*${REMOTE_SHA}\\.img" "$LOG" || \
  fail "no FABRIC mount image line for the remote cache path (mount did not emit it)"
grep -q "FABRIC mount committed surface 1" "$LOG" || \
  fail "no FABRIC mount committed marker (mount did not present)"
echo "PASS: fabric image mounted (ImageManager decoded JPEG + PNG, mount emitted image ops)"
