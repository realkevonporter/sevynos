#!/bin/sh
# SevynOS v2 W6 — headless Fabric TextInput probe (CI gate).
#
# Builds the rn-fabric-textinput bundle (--bundler metro --renderer
# fabric), runs the built host headless with a timed input file, and
# asserts the TextInput gate: the host mounts two TextInput fields,
# a tap focuses the email field, typed text commits through
# onChangeText, Enter fires onSubmitEditing, the password field masks
# its text with bullets, and the status Texts mirror the committed
# state. Fails loudly if any assertion is absent — a missing marker
# is a failure, not a skip (the m9 false-green lesson: a green check
# only proves what it asserts).
#
# Usage (from the repo root, after build-deps.sh + build-fabric.sh +
# build-host.sh — the host-compile job in quality.yml):
#   sh v2/rn/host/test-fabric-textinput.sh [host-binary] [deps-dir]
# Defaults: host /tmp/sevyn-rn-host, deps v2/rn/host/deps.
# Needs node + npm (the Metro toolchain) and DejaVu fonts
# (fonts-dejavu-core — without a font the TextLayoutManager measures
# 0 wide and the field text never renders).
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

# --- Build the fabric textinput bundle ---
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$TOOLCHAIN/build-user-app.mjs" \
  --src "$ROOT/apps/test/rn-fabric-textinput" \
  --out "$WORK/rn-fabric-textinput.sevyn" \
  --toolchain "$TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$WORK/rn-fabric-textinput.sevyn" ] || { echo "error: rn-fabric-textinput.sevyn not built" >&2; exit 1; }
mkdir -p "$WORK/bundle"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" \
  "$WORK/rn-fabric-textinput.sevyn" "$WORK/bundle"
[ -f "$WORK/bundle/app.hbc" ] || { echo "error: app.hbc not in bundle" >&2; exit 1; }
[ -f "$WORK/bundle/manifest.json" ] || { echo "error: manifest.json not in bundle" >&2; exit 1; }
grep -q '"renderer": *"fabric"' "$WORK/bundle/manifest.json" || {
  echo "error: output manifest does not name renderer fabric" >&2; exit 1; }

# --- Timed input: tap email, type it, Enter; tap password, type it, Enter.
# The email field is y 16-60 (tap 400,38), the password field y 76-120
# (tap 400,98). `type` expands to key down/up pairs (30 ms/char);
# `key 28` is Enter (evdev). 8 headless seconds leaves ~4.4 s after
# the last Enter for the JS round-trips to land.
INPUT="$WORK/input.txt"
cat >"$INPUT" <<'EOF'
1000 tap 400 38
1200 type hello@sevyn.test
2100 key 30 down 0 ctrl
2150 key 30 up 0 ctrl
2200 key 46 down 0 ctrl
2250 key 46 up 0 ctrl
2300 key 45 down 0 ctrl
2350 key 45 up 0 ctrl
2400 key 47 down 0 ctrl
2450 key 47 up 0 ctrl
2600 key 28 down 0
2700 key 28 up 0
3000 tap 400 98
3200 key 47 down 0 ctrl
3250 key 47 up 0 ctrl
3300 key 30 down 0 ctrl
3350 key 30 up 0 ctrl
3400 key 45 down 0 ctrl
3450 key 45 up 0 ctrl
3600 type secret1
4300 key 28 down 0
4400 key 28 up 0
4800 scroll 400 260 0 120
5200 scroll 400 260 0 120
EOF

# --- Run the host headless ---
LOG="$WORK/host.log"
"$HOST" --bundle "$WORK/bundle/app.hbc" --width 800 --height 500 \
  --app rn-fabric-textinput --name "Fabric TextInput" --color "#5B5BD6" --glyph T \
  --headless --headless-seconds 9 --headless-input "$INPUT" >"$LOG" 2>&1 || {
  echo "error: host exited non-zero; log:" >&2; cat "$LOG" >&2; exit 1; }

# --- Assertions (each is a hard failure when absent) ---
fail() { echo "FAIL: $1" >&2; echo "--- host log ---" >&2; cat "$LOG" >&2; exit 1; }
grep -q "SEVYN_FABRIC_BOOTSTRAP" "$LOG" || fail "no SEVYN_FABRIC_BOOTSTRAP (Fabric did not start)"
grep -q "SEVYN_FABRIC_MOUNT" "$LOG" || fail "no SEVYN_FABRIC_MOUNT (no mount transaction logged)"
# The descriptor registered: the mount logs a Create for each field
# under the unified component name "TextInput" (the shadow node's
# name — componentNameByReactViewName() maps both JS uiViewClassNames
# to it; the mount line prints the node's name, not the JS name).
grep -q "SEVYN_FABRIC_MOUNT Create TextInput" "$LOG" || \
  fail "no Create TextInput (descriptor did not register / field did not mount)"
# The mount presents through the host's present path, and the
# headless ops dump carries the mounted text.
grep -q "FABRIC mount committed surface 1" "$LOG" || \
  fail "no FABRIC mount committed marker (mount did not present)"
grep -q "HOST headless ops " "$LOG" || fail "no headless ops (mount did not present)"
# Focus + submit: the tap focused a field, Enter submitted one.
grep -q "SEVYN_TEXTINPUT focus" "$LOG" || fail "no SEVYN_TEXTINPUT focus (tap did not focus a field)"
grep -q "SEVYN_TEXTINPUT submit" "$LOG" || fail "no SEVYN_TEXTINPUT submit (Enter did not submit)"
grep -q "SEVYN_TEXTINPUT copy len=16 ok=1" "$LOG" || fail "no copy len=16 (Ctrl+A/C did not copy the email)"
grep -q "SEVYN_TEXTINPUT paste len=16" "$LOG" || fail "no paste len=16 (Ctrl+X/V round-trip failed)"
# The typed email committed through onChangeText into JS state: the
# "Typed:" status Text mirrors it (and the field itself renders it).
grep -q "hello@sevyn.test" "$LOG" || fail "no hello@sevyn.test in headless ops (typed text did not commit)"
grep -q "Typed: hello@sevyn.test" "$LOG" || fail "no Typed: hello@sevyn.test (onChangeText did not reach JS state)"
# The password submit carried the password into JS state — while the
# field itself masks it: seven bullets (U+2022), one per character.
grep -q "Submitted: password:secret1" "$LOG" || fail "no Submitted: password:secret1 (password submit did not commit)"
grep -q "•••••••" "$LOG" || fail "no seven-bullet mask in headless ops (secureTextEntry did not mask)"
# Notes scroll fix: the flex-sized multiline note field (30 lines
# in the flex:1 frame under the status texts, y~200-460 — layer 2
# replaced the fixed 120px probe frame) scrolls its own wrapped
# text under the headless wheel input — host log + JS onScroll
# status both move.
grep -q "FABRIC textinput scroll" "$LOG" || \
  fail "no FABRIC textinput scroll (multiline field did not scroll)"
grep -q "NoteScroll: 240" "$LOG" || \
  fail "no NoteScroll: 240 (onScroll did not reach JS with the offset)"
grep -q "note line 17" "$LOG" || \
  fail "no note line 17 in ops (scrolled wrapped lines never painted)"
echo "PASS: fabric textinput committed (mount + focus + type + submit + mask + multiline scroll)"
