#!/bin/sh
# SevynOS v2 W5 — headless Fabric Animated probe (CI gate).
#
# Builds the rn-fabric-animated bundle (--bundler metro --renderer
# fabric), runs the built host headless, and asserts the W5 gate: the
# native Animated backend runs, driven by B1e's frame clock — an
# Animated timing animation's values advance frame-by-frame with no
# JS-thread intervention (JS starts it once in useEffect; every
# intermediate value comes from the backend). Fails loudly if any
# assertion is absent — a missing marker is a failure, not a skip (the
# m9 false-green lesson: a green check only proves what it asserts).
#
# The two props prove the two backend paths — on TWO views, run
# SEQUENTIALLY (width 0-2s, then colour 2-4s). They must NOT share
# one view, and sequencing alone is NOT enough: Meta's
# AnimationBackend ORs hasLayoutUpdates across the whole surface, and
# a view's animated style is a single PropsAnimatedNode whose
# layoutStyleUpdated flag is STATIC and NAME-based
# (StyleAnimatedNode::isLayoutStyleUpdated() returns true whenever a
# layout prop such as width is present in the style —
# collectViewUpdates still collects its unchanged value into props
# every frame). One view animating width + backgroundColor therefore
# routes EVERY frame through the shadow commit, even the colour-only
# frames after the width finished (the colour props land in the layout
# map and are overwritten per tag by the layout mutation — silently
# dropped). Separate views give separate props nodes: the width view's
# node reports layout (commit path) and stops updating once its
# animation finishes, so the colour view's frames — non-layout only —
# reach the sync-update path.
# - width 100→300 is a LAYOUT prop (its own view): the backend's
#   commit path re-lays out and the mount logs every Update mutation
#   with its frame, so the log carries the width at each frame.
# - backgroundColor #5B5BD6→#E52B42 is a NON-layout prop (its own
#   view, static size): the backend's sync-update path stores a
#   per-tag override in the mount and re-presents, logging
#   SEVYN_FABRIC_SYNC_UPDATE with the colour per frame.
# - opacity 0→1 and transform translateX 0→120 + scale 1→1.5 (own
#   views, sequenced after colour): same sync-update path, logged
#   as opacity=/tx=/scale= per frame. These were DROPPED before the
#   DrawOp opacity/affine fix — the assertions below are the proof
#   they now advance frame-by-frame.
# (logHeadlessOps only fires when the TEXT signature changes, so the
# intermediate rect values are NOT in the ops log — the mount
# mutation lines and the sync-update lines are the observation
# points.)
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-animated.sh [host-binary] [deps-dir]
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

# --- Build the fabric animated bundle ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/test/rn-fabric-animated" \
  --out "$WORK/rn-fabric-animated.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-animated.sevyn" ] || { echo "error: rn-fabric-animated.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-animated.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
[ -f "$WORK/bundle/manifest.json" ] || { echo "error: manifest.json not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Run the host headless ---
# 11s: the 8s animation (2s each width/colour/opacity/transform,
# sequenced) plus headroom for the bundle to load, the animation
# to start, and the final frame to present.
LOG="$WORK/host.log"
"$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 500 \
  --app rn-fabric-animated --name "Fabric Animated" --color "#5B5BD6" --glyph A \
  --headless --headless-seconds 11 >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "SEVYN_FABRIC_MOUNT" "$LOG" || fail "no SEVYN_FABRIC_MOUNT (no mount transaction logged)"
# The backend registered a frame callback with the clock: without it
# no frame is ever delivered and the animation never steps.
grep -q "SEVYN_FRAME_CLOCK resumed" "$LOG" || fail "no SEVYN_FRAME_CLOCK resumed (backend never registered a frame callback)"
# The AnimatedModule was created (the host's lazy creation on first
# Sevyn.getTurboModule("NativeAnimatedModule")).
grep -q "SEVYN_FABRIC AnimatedModule created" "$LOG" || fail "no AnimatedModule creation line (host never served NativeAnimatedModule)"
# Layout path: the animated View's width advances frame-by-frame.
# The mount logs every Update mutation as "SEVYN_FABRIC_MOUNT Update
# View tag=N parent=M frame=X,Y WxH" — only the animated View changes
# width, so a frame near the start (100–130) and a frame near the end
# (270–300) prove the values advanced through the animation instead
# of jumping or never moving. The width is the number BEFORE the x
# (the number after it is the height, fixed at 100) — a range after
# the x tests the height, not the width, and can never match the end
# range.
grep -qE "SEVYN_FABRIC_MOUNT Update View .* (10[0-9]|11[0-9]|12[0-9]|130)x100" "$LOG" || \
  fail "no Update frame near the animation start (width 100-130)"
grep -qE "SEVYN_FABRIC_MOUNT Update View .* (27[0-9]|28[0-9]|29[0-9]|300)x100" "$LOG" || \
  fail "no Update frame near the animation end (width 270-300)"
# Cadence (header-lag fix): each 2s animation must yield >= 8
# distinct values — a stale-timestamp backlog or half-rate pacing
# collapses that to a handful of steps.
# Sync-update path: the backend delivered advancing backgroundColor
# values through schedulerShouldSynchronouslyUpdateViewOnUIThread.
# The colour runs AFTER the width (sequenced) on its own view, so
# these frames carry no layout mutation and reach the sync-update
# path — see the header. The marker carries the applied colour per
# frame — at least three distinct colours proves the values advanced,
# not just that the path fired once.
grep -q "SEVYN_FABRIC_SYNC_UPDATE" "$LOG" || fail "no SEVYN_FABRIC_SYNC_UPDATE (sync-update path never fired)"
COLORS="$(grep -o "SEVYN_FABRIC_SYNC_UPDATE tag=[0-9]* color=#[0-9a-f]*" "$LOG" | sort -u | wc -l)"
[ "$COLORS" -ge 8 ] || fail "only $COLORS distinct sync-update colours (expected >= 8 — backgroundColor did not advance frame-by-frame)"
# Opacity path: advancing opacity values, near 0 and near 1.
OPACITIES="$(grep -oE "SEVYN_FABRIC_SYNC_UPDATE .*opacity=[0-9]+\.[0-9]+" "$LOG" | grep -oE "opacity=[0-9]+\.[0-9]+" | sort -u | wc -l)"
[ "$OPACITIES" -ge 8 ] || fail "only $OPACITIES distinct sync-update opacities (expected >= 8 — opacity did not advance frame-by-frame)"
grep -qE "opacity=0\.[0-2][0-9][0-9]" "$LOG" || fail "no sync-update opacity near 0 (fade-in start missing)"
grep -qE "opacity=(0\.9[0-9][0-9]|1\.000)" "$LOG" || fail "no sync-update opacity near 1 (fade-in end missing)"
# Transform path: advancing translateX + scale, reaching the end.
TXS="$(grep -oE "tx=[0-9]+\.[0-9]" "$LOG" | sort -u | wc -l)"
[ "$TXS" -ge 8 ] || fail "only $TXS distinct sync-update tx values (expected >= 8 — translateX did not advance frame-by-frame)"
grep -qE "tx=(1[0-9][0-9]\.[0-9])" "$LOG" || fail "no sync-update tx >= 100 (translateX end missing)"
SCALES="$(grep -oE "scale=[0-9]+\.[0-9]+" "$LOG" | sort -u | wc -l)"
[ "$SCALES" -ge 8 ] || fail "only $SCALES distinct sync-update scale values (expected >= 8 — scale did not advance frame-by-frame)"
grep -qE "scale=1\.[45][0-9][0-9]" "$LOG" || fail "no sync-update scale >= 1.4 (scale end missing)"
grep -q "dropped=opacity/transform" "$LOG" && fail "opacity/transform still dropped in sync-update"
echo "PASS: fabric animated ran natively (backend + clock drain + layout and sync-update paths incl. opacity/transform)"
