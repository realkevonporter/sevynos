#!/bin/sh
# Build the SevynOS v2 M2 image: kernel + initramfs with Genesis
# (sevyn-compositor, the one and only shipping compositor), the
# status service, and the React Native shell host (Hermes + Yoga +
# Wayland + CPU raster) running the shell bundle.
#
# M2 is the shell milestone: the image boots to the SevynOS shell (top
# bar + live status tray, main area, dock with 12 apps). The host
# harness (v2/image/m2-check.mjs) proves: the shell surface is on
# screen, the dock never overflows at 12 apps and scrolls, clicking a
# launcher icon logs LAUNCH <appId> and shows "Starting…", the status
# tray updates on a pushed change, and keyboard Tab/Enter activates the
# focused control.
#
# Structure mirrors build-m1-image.sh (kernel selection, staging,
# modules); the M1 test client is replaced by the RN host
# + shell bundle. The M1 image is untouched.
#
# Requirements (on top of the M1 list): cmake, node (for the shell
# bundle build), libfreetype-dev, libpng-dev, libwayland-dev, plus
# the Genesis compositor build: the Rust toolchain (build-deps.sh
# installs rustup 1.100.0), curl/sha256sum/tar (fetch-genesis.sh),
# and the compositor -dev packages (libwayland-dev, libxkbcommon-dev,
# libudev-dev, libinput-dev, libgbm-dev, libseat-dev, libdrm-dev,
# libpixman-1-dev, libegl-dev, libgles-dev — the workflow installs
# them; this script verifies them before building).
# The Hermes/Yoga deps are built by v2/rn/host/build-deps.sh into
# v2/rn/host/deps (SEVYN_V2_DEPS_DIR); this script runs it if the
# marker is absent. CI caches that dir (see .github/workflows/v2-m2.yml).
# Outputs (SEVYN_V2_BUILD_DIR, default v2/image/build/):
#   vmlinuz, initramfs.cpio.gz, kernel-version.txt
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SYSROOT="${SEVYN_V2_SYSROOT:-/}"
OUT="${SEVYN_V2_BUILD_DIR:-$ROOT/image/build}"
DEPS_DIR="${SEVYN_V2_DEPS_DIR:-$ROOT/rn/host/deps}"
PREFIX="$DEPS_DIR/prefix"
HERMES_BUILD="$DEPS_DIR/build/hermes"

if [ "$SYSROOT" != "/" ]; then
  PATH="$SYSROOT/usr/bin:$SYSROOT/bin:$SYSROOT/usr/sbin:$SYSROOT/sbin:$PATH"
  export PATH
fi

if [ -n "${SEVYN_V2_KERNEL:-}" ]; then
  kernel="$SEVYN_V2_KERNEL"
else
  kernel="$(find /boot -maxdepth 1 -type f -name 'vmlinuz-*' -readable ! -name 'vmlinuz-*-azure' 2>/dev/null | sort -V | tail -n 1 || true)"
fi
if [ -z "$kernel" ]; then
  echo "error: no readable kernel found in /boot (install linux-image-generic; sudo may be needed to read it)" >&2
  exit 1
fi
kernel_version="$(basename "$kernel" | sed 's/^vmlinuz-//')"

for tool in busybox cpio gcc g++ pkg-config wayland-scanner python3 zstd modinfo cmake node npm; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "error: $tool not found" >&2
    exit 1
  }
done
for f in "$SYSROOT/usr/sbin/seatd" \
         "$SYSROOT/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml" \
         "$SYSROOT/usr/share/wayland-protocols/stable/presentation-time/presentation-time.xml" \
         "$SYSROOT/usr/share/wayland-protocols/staging/ext-session-lock/ext-session-lock-v1.xml" \
         "$SYSROOT/usr/share/wayland-protocols/unstable/xdg-output/xdg-output-unstable-v1.xml" \
         "$SYSROOT/usr/share/wayland-protocols/unstable/xdg-decoration/xdg-decoration-unstable-v1.xml"; do
  if [ ! -f "$f" ]; then
    echo "error: missing $f (install seatd, wayland-protocols)" >&2
    exit 1
  fi
done
# wlr-layer-shell is a wlroots extension, not part of upstream
# wayland-protocols: the XML is vendored in the repo.
[ -f "$ROOT/rn/host/wlr-layer-shell-unstable-v1.xml" ] || {
  echo "error: missing $ROOT/rn/host/wlr-layer-shell-unstable-v1.xml (vendored protocol — the checkout is incomplete)" >&2
  exit 1
}

mkdir -p "$OUT"
cp "$kernel" "$OUT/vmlinuz"
chmod 644 "$OUT/vmlinuz"
printf '%s\n' "$kernel_version" >"$OUT/kernel-version.txt"

BUILD_TMP="$(mktemp -d)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$BUILD_TMP" "$STAGE"' EXIT INT TERM

# --- native deps (Hermes + Yoga) ------------------------------------------
if [ ! -f "$DEPS_DIR/.sevyn-deps" ]; then
  echo "building native deps (Hermes + Yoga) — first run takes a while"
  sh "$ROOT/rn/host/build-deps.sh"
fi
HERMES_SRC="$(ls -d "$DEPS_DIR"/src/hermes-*/)"
[ -x "$PREFIX/bin/hermesc" ] || { echo "error: $PREFIX/bin/hermesc missing" >&2; exit 1; }
[ -f "$PREFIX/lib/libyogacore.a" ] || { echo "error: libyogacore.a missing" >&2; exit 1; }

# --- Genesis compositor ---------------------------------------------------
# Fetch the pinned Genesis tree (fetch-genesis.sh verifies the
# extracted tree digest from v2/image/genesis-pin.txt;
# SEVYN_GENESIS_SRC overrides with a local checkout, validated the
# same way) and build sevyn-compositor from it — the documented
# build is `cargo build --release --locked` in compositor/
# (compositor/README.md; the plan's "Cargo in the image build + CI"
# section prescribes exactly this, plus staging the binary with its
# .so closure via copy-closure.py). The pin is NOT bumped here.
# M2 runs under Genesis since 2026-12-06: Weston was removed from
# this image — its input path drops pointer motion/button after the
# first enter (the m2 lost-press), and the product never ships
# Weston. The m2 check proves the shell against the compositor the
# device actually runs.
GENESIS_TREE="$(sh "$ROOT/image/fetch-genesis.sh" tree "$BUILD_TMP/genesis")" \
  || { echo "error: Genesis fetch failed (see fetch-genesis.sh)" >&2; exit 1; }
[ -f "$GENESIS_TREE/compositor/Cargo.toml" ] || { echo "error: fetched Genesis tree has no compositor/Cargo.toml ($GENESIS_TREE)" >&2; exit 1; }
[ -f "$GENESIS_TREE/compositor/Cargo.lock" ] || { echo "error: fetched Genesis tree has no compositor/Cargo.lock ($GENESIS_TREE)" >&2; exit 1; }
GENESIS_PIN="$(grep -v '^[[:space:]]*#' "$ROOT/image/genesis-pin.txt" | grep -v '^[[:space:]]*$' | head -n 1)"
echo "Genesis pin: $GENESIS_PIN"
# System -dev packages the compositor build needs (plan's list +
# libdrm-dev + libpixman-1-dev, from the standalone check's guest
# list): libseat-sys probes pkg-config libseat, drm-sys probes
# libdrm, gbm/input/udev/xkbcommon/wayland link their unversioned
# .so symlinks, pixman-sys links -lpixman-1. The workflow owns
# installing them; this script only verifies.
GENESIS_DEPS_MISSING=""
for _pc in wayland-server wayland-client wayland-egl xkbcommon libudev libinput gbm libseat libdrm; do
  if ! PKG_CONFIG_PATH="$SYSROOT/usr/lib/x86_64-linux-gnu/pkgconfig:$SYSROOT/usr/lib/pkgconfig:$SYSROOT/usr/share/pkgconfig" pkg-config --exists "$_pc" 2>/dev/null; then
    GENESIS_DEPS_MISSING="$GENESIS_DEPS_MISSING $_pc"
  fi
done
[ -e "$SYSROOT/usr/lib/x86_64-linux-gnu/libpixman-1.so" ] || GENESIS_DEPS_MISSING="$GENESIS_DEPS_MISSING libpixman-1.so"
if [ -n "$GENESIS_DEPS_MISSING" ]; then
  echo "error: Genesis build needs system dev packages not present in $SYSROOT (missing:$GENESIS_DEPS_MISSING)" >&2
  echo "  install: sudo apt-get install -y libwayland-dev libxkbcommon-dev libudev-dev libinput-dev libgbm-dev libseat-dev libdrm-dev libpixman-1-dev" >&2
  exit 1
fi
# Toolchain: the fetched tree's rust-toolchain.toml pins channel
# "stable", but this image's Rust toolchain is 1.100.0
# (build-deps.sh installs ONLY 1.100.0 — no `stable` toolchain is
# present, so an unpinned build would make rustup download one
# mid-build). Pin the build to the toolchain build-deps.sh
# installed, read from the sevynos pin file.
GENESIS_TOOLCHAIN="$(sed -n 's/^channel *= *"\([^"]*\)".*/\1/p' "$ROOT/rn/host-rs/rust-toolchain.toml" 2>/dev/null | head -n 1)"
if [ -n "$GENESIS_TOOLCHAIN" ] && command -v rustup >/dev/null 2>&1; then
  if ! rustup toolchain list 2>/dev/null | grep -q "^$GENESIS_TOOLCHAIN"; then
    echo "error: Rust toolchain $GENESIS_TOOLCHAIN not installed (run v2/rn/host/build-deps.sh as the runner user first — it installs rustup $GENESIS_TOOLCHAIN)" >&2
    exit 1
  fi
  echo "Genesis build toolchain: $GENESIS_TOOLCHAIN (sevynos pin; genesis repo pins stable, not installed)"
elif [ -n "$GENESIS_TOOLCHAIN" ]; then
  echo "warning: rustup not on PATH — cannot pin the Genesis build to $GENESIS_TOOLCHAIN; cargo's own toolchain applies" >&2
else
  echo "warning: $ROOT/rn/host-rs/rust-toolchain.toml not found — Genesis build uses the fetched tree's own toolchain file" >&2
fi
# Scratch target dir under $BUILD_TMP, not the fetched tree's
# target/: this script runs under sudo, so a shared target dir
# would come back root-owned and break the next runner-user cargo
# build. RUSTUP_TOOLCHAIN is exported only inside this subshell,
# so no later step inherits it.
(
  [ -n "${GENESIS_TOOLCHAIN:-}" ] && command -v rustup >/dev/null 2>&1 && export RUSTUP_TOOLCHAIN="$GENESIS_TOOLCHAIN"
  cd "$GENESIS_TREE/compositor" || { echo "error: cannot cd to $GENESIS_TREE/compositor" >&2; exit 1; }
  CARGO_TARGET_DIR="$BUILD_TMP/cargo-target-genesis" \
    cargo build --release --locked \
    || { echo "error: sevyn-compositor cargo build failed" >&2; exit 1; }
)
cp "$BUILD_TMP/cargo-target-genesis/release/sevyn-compositor" "$BUILD_TMP/sevyn-compositor"
[ -x "$BUILD_TMP/sevyn-compositor" ] || { echo "error: sevyn-compositor binary not built" >&2; exit 1; }
# Fail loudly on an INCOMPLETE closure: the sysroot loader's
# --list reports a missing library as "=> not found" but still
# exits 0, and copy-closure.py silently skips those lines — so
# check explicitly here, before anything is staged. A missing .so
# must fail this build, never ship as a compositor that dies at
# first exec on the device.
_GENESIS_LOADER=""
for _l in "$SYSROOT/lib64/ld-linux-x86-64.so.2" "$SYSROOT/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2" /lib64/ld-linux-x86-64.so.2; do
  if [ -x "$_l" ]; then _GENESIS_LOADER="$_l"; break; fi
done
[ -n "$_GENESIS_LOADER" ] || { echo "error: no dynamic loader found for sysroot $SYSROOT" >&2; exit 1; }
_GENESIS_MISSING="$("$_GENESIS_LOADER" --list --library-path "$SYSROOT/lib/x86_64-linux-gnu:$SYSROOT/usr/lib/x86_64-linux-gnu:$SYSROOT/lib:$SYSROOT/usr/lib" "$BUILD_TMP/sevyn-compositor" 2>&1 | grep '=> not found' || true)"
if [ -n "$_GENESIS_MISSING" ]; then
  echo "error: sevyn-compositor has unresolved libraries (incomplete .so closure):" >&2
  echo "$_GENESIS_MISSING" >&2
  exit 1
fi
echo "Genesis compositor built: $(ls -l "$BUILD_TMP/sevyn-compositor" | awk '{print $5}') bytes, closure complete"

# --- compile the SevynOS programs -----------------------------------------
wayland-scanner client-header \
  "$SYSROOT/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml" \
  "$BUILD_TMP/xdg-shell-client-protocol.h"
wayland-scanner client-header \
  "$ROOT/rn/host/wlr-layer-shell-unstable-v1.xml" \
  "$BUILD_TMP/wlr-layer-shell-unstable-v1-client-protocol.h"
wayland-scanner private-code \
  "$SYSROOT/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml" \
  "$BUILD_TMP/xdg-shell-protocol.c"
wayland-scanner private-code \
  "$ROOT/rn/host/wlr-layer-shell-unstable-v1.xml" \
  "$BUILD_TMP/wlr-layer-shell-unstable-v1-protocol.c"
wayland-scanner client-header \
  "$SYSROOT/usr/share/wayland-protocols/stable/presentation-time/presentation-time.xml" \
  "$BUILD_TMP/presentation-time-client-protocol.h"
wayland-scanner private-code \
  "$SYSROOT/usr/share/wayland-protocols/stable/presentation-time/presentation-time.xml" \
  "$BUILD_TMP/presentation-time-protocol.c"
# ext-session-lock-v1 (P3 lock client) ships in wayland-protocols
# staging: generate it alongside the other protocols so the lock
# client's #include resolves in every image build, not just the
# build-host.sh ones (genesis, m13).
wayland-scanner client-header \
  "$SYSROOT/usr/share/wayland-protocols/staging/ext-session-lock/ext-session-lock-v1.xml" \
  "$BUILD_TMP/ext-session-lock-v1-client-protocol.h"
wayland-scanner private-code \
  "$SYSROOT/usr/share/wayland-protocols/staging/ext-session-lock/ext-session-lock-v1.xml" \
  "$BUILD_TMP/ext-session-lock-v1-protocol.c"
# xdg-output (HDMI P4: the host reads each output's name to find the
# primary, `SEVYN-1`) ships in wayland-protocols unstable: generate it
# alongside the other protocols so the host's #include resolves in
# every image build, not just the build-host.sh ones (genesis, m13).
wayland-scanner client-header \
  "$SYSROOT/usr/share/wayland-protocols/unstable/xdg-output/xdg-output-unstable-v1.xml" \
  "$BUILD_TMP/xdg-output-unstable-v1-client-protocol.h"
wayland-scanner private-code \
  "$SYSROOT/usr/share/wayland-protocols/unstable/xdg-output/xdg-output-unstable-v1.xml" \
  "$BUILD_TMP/xdg-output-unstable-v1-protocol.c"
# xdg-decoration (window-header opt-out: the host requests
# client-side decorations for window.header=false apps) ships
# in wayland-protocols unstable: generate it alongside the
# other protocols so the host's #include resolves in every
# image build, not just the build-host.sh ones.
wayland-scanner client-header \
  "$SYSROOT/usr/share/wayland-protocols/unstable/xdg-decoration/xdg-decoration-unstable-v1.xml" \
  "$BUILD_TMP/xdg-decoration-unstable-v1-client-protocol.h"
wayland-scanner private-code \
  "$SYSROOT/usr/share/wayland-protocols/unstable/xdg-decoration/xdg-decoration-unstable-v1.xml" \
  "$BUILD_TMP/xdg-decoration-unstable-v1-protocol.c"

gcc -O2 -Wall -o "$BUILD_TMP/sevyn-statusd" "$ROOT/services/statusd.c"
gcc -O2 -Wall -o "$BUILD_TMP/sevyn-status-client" "$ROOT/services/status-client.c"
# The sevyn CLI (onboarding gate, piece 2): the shell reads settings
# and the onboarding skip flag through Sevyn.exec, which runs only
# this binary — an image that runs the shell without it shows
# first-run setup on every boot (m2 failed exactly this way: every
# EXEC -> 127). Links OpenSSL (libssl-dev), like the M9 image.
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn" \
  "$ROOT/update/sevyn.c" -lssl -lcrypto -lz

# wayland-scanner's private-code output is C: its `const struct
# wl_interface` definitions have external linkage in C, but in C++
# namespace-scope const has INTERNAL linkage — so passing the .c to g++
# makes every interface invisible to wayland.cc (undefined reference to
# xdg_wm_base_interface, verified in CI run 42333389196). M1 compiles
# the same file with gcc (build-m1-image.sh). Compile it as C here too
# and link the object.
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/xdg-shell-protocol.o" \
  "$BUILD_TMP/xdg-shell-protocol.c"
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/wlr-layer-shell-unstable-v1-protocol.o" \
  "$BUILD_TMP/wlr-layer-shell-unstable-v1-protocol.c"
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/ext-session-lock-v1-protocol.o" \
  "$BUILD_TMP/ext-session-lock-v1-protocol.c"
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/xdg-output-unstable-v1-protocol.o" \
  "$BUILD_TMP/xdg-output-unstable-v1-protocol.c"
gcc -O2 -c $(pkg-config --cflags wayland-client) \
  -I"$BUILD_TMP" \
  -o "$BUILD_TMP/xdg-decoration-unstable-v1-protocol.o" \
  "$BUILD_TMP/xdg-decoration-unstable-v1-protocol.c"

# The RN host: Hermes embed + Yoga + Wayland + painter + status bridge.
# Hermes's public headers (HermesExport.h, RuntimeConfig.h) are NOT
# installed by cmake --install, so the source public/ dir is on the
# include path too. Link: every Hermes build archive (except the lean
# variants, which would duplicate libhermes's symbols) inside
# --start-group/--end-group so order does not matter, plus yogacore.
# ICU: Hermes's libhermesPlatformUnicode.a calls ICU (ucol_*/uloc_*/udat_*,
# verified in CI run 42333389196) — link icui18n/icuuc/icudata. The host
# binary is in the copy-closure list below, so the libicu*.so.74 runtime
# closure is staged into the image with it.
HERMES_LIBS="$(find "$HERMES_BUILD" -name '*.a' ! -name '*lean*' ! -path '*unittests*' ! -name '*Test*' | sort)"
# shellcheck disable=SC2086
g++ -O2 -std=c++17 -Wall -Wextra \
  -I"$ROOT/rn/host" -I"$BUILD_TMP" \
  -I"$PREFIX/include" -I"$HERMES_SRC/public" \
  $(pkg-config --cflags wayland-client wayland-cursor freetype2 libpng) \
  -o "$BUILD_TMP/sevyn-rn-host" \
  "$ROOT/rn/host/common.cc" "$ROOT/rn/host/painter.cc" \
  "$ROOT/rn/host/genesis-presenter.cc" \
  "$ROOT/rn/host/compositor-bridge.cc" "$ROOT/rn/host/runtime-control.cc" \
  "$ROOT/rn/host/wayland.cc" "$ROOT/rn/host/status.cc" \
  "$ROOT/rn/host/appclient.cc" \
  "$ROOT/rn/host/audiod-client.cc" \
  "$ROOT/rn/host/gamepad-client.cc" \
  "$ROOT/rn/host/comms-client.cc" \
  "$ROOT/rn/host/sevyn-websocket.cc" \
  "$ROOT/rn/host/videod-client.cc" \
  "$ROOT/rn/host/yoga-bridge.cc" "$ROOT/rn/host/sevyn-rn-host.cc" \
  "$BUILD_TMP/xdg-shell-protocol.o" \
  "$BUILD_TMP/wlr-layer-shell-unstable-v1-protocol.o" \
  "$BUILD_TMP/ext-session-lock-v1-protocol.o" \
  "$BUILD_TMP/xdg-output-unstable-v1-protocol.o" \
  "$BUILD_TMP/xdg-decoration-unstable-v1-protocol.o" \
  -Wl,--start-group $HERMES_LIBS "$PREFIX/lib/libyogacore.a" -Wl,--end-group \
  $(pkg-config --libs wayland-client wayland-cursor freetype2 libpng) $(pkg-config --libs icu-uc icu-i18n) -lpthread -ldl -lssl -lcrypto

# --- build the shell bundle ------------------------------------------------
# npm ci (frozen lockfile) + esbuild bundle + hermesc bytecode. The
# bundle is the only JS in the image; there is no Node at runtime.
SHELL_DIR="$ROOT/shell"
if [ ! -d "$SHELL_DIR/node_modules" ]; then
  (cd "$SHELL_DIR" && npm ci --no-audit --no-fund)
fi
(cd "$SHELL_DIR" && node build-shell.mjs --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/shell-dist")
[ -f "$BUILD_TMP/shell-dist/shell.hbc" ] || { echo "error: shell.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/shell-dist/lock.hbc" ] || { echo "error: lock.hbc not built" >&2; exit 1; }

# --- stage the rootfs ------------------------------------------------------
mkdir -p "$STAGE/bin" "$STAGE/proc" "$STAGE/sys" "$STAGE/dev" "$STAGE/run" \
         "$STAGE/tmp" "$STAGE/usr/local/bin" \
         "$STAGE/usr/share/sevyn/shell"

if [ -x "$SYSROOT/bin/busybox" ]; then
  busybox_bin="$SYSROOT/bin/busybox"
elif [ -x "$SYSROOT/usr/bin/busybox" ]; then
  busybox_bin="$SYSROOT/usr/bin/busybox"
else
  busybox_bin="$(command -v busybox)"
fi
cp "$busybox_bin" "$STAGE/bin/busybox"
ln -s busybox "$STAGE/bin/sh"
ln -s busybox "$STAGE/bin/poweroff"

# Binaries + their shared-library closure (from the sysroot). The host
# binary is included so its runtime libs (wayland-client, freetype,
# libpng) are staged with it.
# Genesis: sevyn-compositor joins the closure (its libseat/libinput/
# libgbm/libdrm/libudev/libxkbcommon/libwayland-server/libpixman
# libs come along); Weston is NOT staged — no weston binary, no
# drm-backend, no desktop-shell, no weston-keyboard.
# EGL: Smithay's EGL backend dlopens libEGL.so.1 at runtime, so it is
# NOT a DT_NEEDED link of sevyn-compositor and the closure misses it.
# The m2 host is built CPU-only (no SEVYN_HAVE_EGL), so it does not
# link EGL either — in the Genesis image these arrive through the
# host's closure. Stage them explicitly here so their transitive deps
# (libGLdispatch, ...) come along too.
python3 "$ROOT/image/copy-closure.py" "$SYSROOT" "$STAGE" \
  "$SYSROOT/usr/sbin/seatd:/usr/sbin/seatd" \
  "$SYSROOT/usr/lib/systemd/systemd-udevd:/usr/lib/systemd/systemd-udevd" \
  "$SYSROOT/usr/bin/udevadm:/usr/bin/udevadm" \
  "$BUILD_TMP/sevyn-compositor:/usr/local/bin/sevyn-compositor" \
  "$BUILD_TMP/sevyn-statusd:/usr/local/bin/sevyn-statusd" \
  "$BUILD_TMP/sevyn-status-client:/usr/local/bin/sevyn-status-client" \
  "$BUILD_TMP/sevyn-rn-host:/usr/local/bin/sevyn-rn-host" \
  "$BUILD_TMP/sevyn:/usr/local/bin/sevyn" \
  "$SYSROOT/usr/lib/x86_64-linux-gnu/libEGL.so.1:/usr/lib/x86_64-linux-gnu/libEGL.so.1" \
  "$SYSROOT/usr/lib/x86_64-linux-gnu/libGLESv2.so.2:/usr/lib/x86_64-linux-gnu/libGLESv2.so.2" \
  "$SYSROOT/usr/lib/x86_64-linux-gnu/libwayland-egl.so.1:/usr/lib/x86_64-linux-gnu/libwayland-egl.so.1"

cp "$BUILD_TMP/shell-dist/shell.hbc" "$STAGE/usr/share/sevyn/shell/shell.hbc"
cp "$BUILD_TMP/shell-dist/lock.hbc" "$STAGE/usr/share/sevyn/shell/lock.hbc"

# Data Genesis and its stack load with dlopen / by path (not via ldd):
# udev rules (device nodes + permissions for DRM/input), the libinput
# quirks, the xkb keymaps, and the fonts. No Weston data dirs: the
# weston lib dir and usr/share/weston belong to the removed
# compositor.
for d in \
  "usr/lib/x86_64-linux-gnu/gbm" \
  "usr/lib/x86_64-linux-gnu/dri" \
  "usr/lib/udev/rules.d" \
  "usr/share/libinput" \
  "usr/share/X11/xkb" \
  "usr/share/fonts/truetype/dejavu" ; do
  if [ -d "$SYSROOT/$d" ]; then
    mkdir -p "$STAGE/$(dirname "$d")"
    cp -a "$SYSROOT/$d" "$STAGE/$d"
  else
    echo "warning: $SYSROOT/$d not found, skipping" >&2
  fi
done
# Genesis renders with its own GLES renderer (Smithay) or the Pixman
# fallback, both linked into the sevyn-compositor binary; its only
# loadable graphics deps are the Mesa DRI drivers + libgbm, staged
# above. The Mesa EGL platform plugin (libEGL_mesa.so.0) is dlopened
# by libEGL, so ldd never sees it and the copy-closure misses it —
# copy it explicitly and fail loudly without it.
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0" ] || { echo "error: missing libEGL_mesa.so.0 (install libgl1-mesa-dri)" >&2; exit 1; }
cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0" "$STAGE/usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0"
# libEGL.so.1 is libglvnd's dispatch library — it finds vendor EGL
# implementations ONLY through /usr/share/glvnd/egl_vendor.d/*.json.
# Stage the vendor dir and fail loudly without the Mesa entry.
[ -f "$SYSROOT/usr/share/glvnd/egl_vendor.d/50_mesa.json" ] || { echo "error: missing glvnd EGL vendor config 50_mesa.json (install libegl-mesa0)" >&2; exit 1; }
mkdir -p "$STAGE/usr/share/glvnd"
cp -a "$SYSROOT/usr/share/glvnd/egl_vendor.d" "$STAGE/usr/share/glvnd/"
# The DRI drivers link libgallium-*.so, which lives in the lib dir
# (not dri/) and is likewise invisible to ldd — stage it (versioned
# name — glob) and fail loudly without it.
GALLIUM_LIB="$(ls "$SYSROOT"/usr/lib/x86_64-linux-gnu/libgallium-*.so 2>/dev/null | head -n 1)"
[ -n "$GALLIUM_LIB" ] || { echo "error: no libgallium staged (install libgl1-mesa-dri)" >&2; exit 1; }
cp "$GALLIUM_LIB" "$STAGE/usr/lib/x86_64-linux-gnu/$(basename "$GALLIUM_LIB")"
# libgallium links libLLVM, which the copy-closure misses the same
# way — close the whole Mesa dependency set at build time instead:
# run ldd over every staged Mesa lib and copy each resolved
# dependency out of the sysroot, then fail loudly if anything is
# still unresolved.
MESA_MISSING=""
for _mesa_lib in "$STAGE/usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0" \
    "$STAGE/usr/lib/x86_64-linux-gnu"/libgallium-*.so \
    "$STAGE/usr/lib/x86_64-linux-gnu/dri"/*.so; do
  [ -f "$_mesa_lib" ] || continue
  for _dep in $(ldd "$_mesa_lib" 2>/dev/null | awk '/=> not found/ {print "MISSING:"$1} /=> \// {print $3}'); do
    case "$_dep" in
      MISSING:*) MESA_MISSING="$MESA_MISSING ${_dep#MISSING:}" ;;
      *) _target="$STAGE/usr/lib/x86_64-linux-gnu/$(basename "$_dep")"
         [ -f "$_target" ] || cp "$_dep" "$_target" || { echo "error: cannot stage Mesa dep $_dep" >&2; exit 1; } ;;
    esac
  done
done
[ -z "$MESA_MISSING" ] || { echo "error: Mesa deps not found in sysroot:$MESA_MISSING" >&2; exit 1; }
[ -d "$STAGE/usr/lib/x86_64-linux-gnu/dri" ] && [ -n "$(ls -A "$STAGE/usr/lib/x86_64-linux-gnu/dri" 2>/dev/null)" ] || { echo "error: no DRI drivers staged (install libgl1-mesa-dri)" >&2; exit 1; }
# CPU-only software GL: the init forces llvmpipe with
# LIBGL_ALWAYS_SOFTWARE, so swrast_dri.so must be staged — without it
# no GL renderer can start in this image at all.
[ -f "$STAGE/usr/lib/x86_64-linux-gnu/dri/swrast_dri.so" ] || { echo "error: no swrast DRI driver staged (CPU-only software GL needs llvmpipe; install libgl1-mesa-dri)" >&2; exit 1; }
[ -d "$STAGE/usr/lib/x86_64-linux-gnu/gbm" ] || { echo "error: no libgbm staged (install libgbm1)" >&2; exit 1; }
mkdir -p "$STAGE/usr/share/icons"
if [ -d "$SYSROOT/usr/share/icons/Adwaita" ]; then
  mkdir -p "$STAGE/usr/share/icons/Adwaita"
  cp -a "$SYSROOT/usr/share/icons/Adwaita/cursors" "$STAGE/usr/share/icons/Adwaita/" 2>/dev/null || true
  cp -a "$SYSROOT/usr/share/icons/Adwaita/index.theme" "$STAGE/usr/share/icons/Adwaita/" 2>/dev/null || true
fi
if [ -f "$SYSROOT/usr/share/icons/default/index.theme" ]; then
  mkdir -p "$STAGE/usr/share/icons/default"
  cp -a "$SYSROOT/usr/share/icons/default/index.theme" "$STAGE/usr/share/icons/default/"
fi

python3 "$ROOT/image/stage-modules.py" "$SYSROOT" "$kernel_version" "$STAGE" \
  virtio-gpu usbhid hid-generic xhci-pci

mkdir -p "$STAGE/etc/ld.so.conf.d"
cp -a "$SYSROOT/etc/ld.so.conf" "$STAGE/etc/" 2>/dev/null || true
cp -a "$SYSROOT/etc/ld.so.conf.d/"*.conf "$STAGE/etc/ld.so.conf.d/" 2>/dev/null || true
ldconfig -r "$STAGE" 2>/dev/null || echo "warning: ldconfig -r failed (continuing)" >&2

# --- Genesis stage verification (fail loudly, before assembly) -------
# The build must never produce an image that only fails on the
# device. Each check is a hard failure with a clear message:
#  1. the compositor binary is staged and executable;
#  2. NO Weston binary is staged (this image ships Genesis only);
#  3. the staged compositor's .so closure resolves INSIDE the stage
#     (the staged loader + the stage lib dirs — the copy-closure
#     silently skips "not found" libs, so re-prove it here).
#  4. libEGL.so.1 / libGLESv2.so.2 / libwayland-egl.so.1 are staged
#     (Smithay dlopens libEGL at runtime — it is NOT a DT_NEEDED of
#     the compositor, so check 3 cannot see it; a missing libEGL
#     crashes Genesis at startup, not at build time).
[ -x "$STAGE/usr/local/bin/sevyn-compositor" ] || { echo "error: sevyn-compositor not staged at /usr/local/bin/sevyn-compositor" >&2; exit 1; }
[ ! -e "$STAGE/usr/bin/weston" ] || { echo "error: Weston binary staged in the M2 image ($STAGE/usr/bin/weston) — this image ships Genesis only" >&2; exit 1; }
[ -f "$STAGE/usr/lib/x86_64-linux-gnu/libEGL.so.1" ] || { echo "error: libEGL.so.1 not staged (Smithay dlopens it at runtime; install libegl1)" >&2; exit 1; }
[ -f "$STAGE/usr/lib/x86_64-linux-gnu/libGLESv2.so.2" ] || { echo "error: libGLESv2.so.2 not staged (Smithay's GLES renderer needs it; install libgles2)" >&2; exit 1; }
[ -f "$STAGE/usr/lib/x86_64-linux-gnu/libwayland-egl.so.1" ] || { echo "error: libwayland-egl.so.1 not staged (Smithay's Wayland EGL integration needs it; install libwayland-egl1)" >&2; exit 1; }
_GENESIS_STAGED_LIST="$("$STAGE/lib64/ld-linux-x86-64.so.2" --list --library-path "$STAGE/usr/lib/x86_64-linux-gnu:$STAGE/lib/x86_64-linux-gnu" "$STAGE/usr/local/bin/sevyn-compositor" 2>&1)"
_GENESIS_STAGED_MISSING="$(printf '%s\n' "$_GENESIS_STAGED_LIST" | grep '=> not found' || true)"
if [ -n "$_GENESIS_STAGED_MISSING" ]; then
  echo "error: staged sevyn-compositor has unresolved libraries inside the stage (incomplete closure):" >&2
  echo "$_GENESIS_STAGED_MISSING" >&2
  exit 1
fi
# Strict: every resolved library must live INSIDE the stage. The
# loader also consults the host's ld.so.cache / default dirs, so a
# library the closure missed could still resolve — to a host path
# that does not exist on the device. Any such line fails the build.
_GENESIS_STAGED_OUTSIDE="$(printf '%s\n' "$_GENESIS_STAGED_LIST" | grep '=>' | grep -v "=> $STAGE/" || true)"
if [ -n "$_GENESIS_STAGED_OUTSIDE" ]; then
  echo "error: staged sevyn-compositor resolves libraries outside the stage (closure incomplete):" >&2
  echo "$_GENESIS_STAGED_OUTSIDE" >&2
  exit 1
fi
echo "Genesis stage verified: sevyn-compositor staged, closure resolves in-stage, no Weston"

cat >"$STAGE/init" <<'EOF'
#!/bin/busybox sh
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
/bin/busybox mount -t devtmpfs devtmpfs /dev
/bin/busybox mount -t tmpfs tmpfs /run
mkdir -p /run /tmp
echo "SevynOS v2 - M2 image (Genesis compositor + RN shell)"
export XDG_RUNTIME_DIR=/run
export WAYLAND_DISPLAY=wayland-0
echo "M2 init: modules start @ $(cut -d" " -f1 /proc/uptime)s"
for mod in $(cat "/lib/modules/$(uname -r)/sevyn-modules.txt" 2>/dev/null); do
  /bin/busybox insmod "$mod" || echo "M2 init: insmod $mod failed"
done
echo "M2 init: modules done @ $(cut -d" " -f1 /proc/uptime)s"
ls /dev/dri/ 2>/dev/null || echo "M2 init: no /dev/dri (virtio-gpu module missing?)"
/usr/lib/systemd/systemd-udevd &
echo "M2 init: udevd started @ $(cut -d" " -f1 /proc/uptime)s"
i=0
while [ ! -e /dev/input/event2 ] && [ "$i" -lt 200 ]; do sleep 0.1; i=$((i + 1)); done
echo "M2 init: event2 seen @ $(cut -d" " -f1 /proc/uptime)s"
/usr/bin/udevadm trigger --action=add 2>/dev/null || echo "M2 init: udevadm trigger failed"
echo "M2 init: trigger done @ $(cut -d" " -f1 /proc/uptime)s"
/usr/bin/udevadm settle --timeout=10 2>/dev/null || echo "M2 init: udevadm settle timed out"
echo "M2 init: settle done @ $(cut -d" " -f1 /proc/uptime)s"
ls -la /dev/input/ 2>/dev/null || echo "M2 init: no /dev/input (no input devices?)"
# Status service first: the shell subscribes to it.
/usr/local/bin/sevyn-statusd &
# Seat daemon: Genesis (as root) opens DRM + input devices through
# it (libseat session). Wait for its socket — without a seat the
# compositor fails cleanly with exit 1, and init must power off,
# not hang.
/usr/sbin/seatd &
i=0
while [ ! -S /run/seatd.sock ] && [ "$i" -lt 150 ]; do sleep 0.1; i=$((i + 1)); done
if [ ! -S /run/seatd.sock ]; then
  echo "M2 init: seatd socket never appeared; powering off"
  exec /bin/busybox poweroff -f
fi
# Start sevyn-compositor --standalone as the one and only
# compositor. No Weston fallback, ever. The compositor's own
# /tmp/genesis.log carries the SEVYN READY marker; its stdout goes
# to /dev/console so the markers are in the serial log the check
# reads, stderr to /tmp/genesis-stderr.log.
# --socket=wayland-0 is REQUIRED, not cosmetic: without --socket the
# compositor ignores WAYLAND_DISPLAY and picks the first free
# wayland-N name starting at wayland-1, so the socket would land at
# /run/wayland-1 while this init and the shell host both wait on
# /run/wayland-0 (the M1 failure mode, same as Weston before it).
echo "M2 init: starting sevyn-compositor @ $(cut -d" " -f1 /proc/uptime)s"
( exec /usr/local/bin/sevyn-compositor --standalone --socket wayland-0 >/dev/console 2>/tmp/genesis-stderr.log ) &
GENESIS_PID=$!
i=0
while [ "$i" -lt 150 ]; do
  if ! kill -0 "$GENESIS_PID" 2>/dev/null; then break; fi
  if [ -S /run/wayland-0 ] && grep -q "SEVYN READY" /tmp/genesis.log 2>/dev/null; then break; fi
  sleep 0.1
  i=$((i + 1))
done
if [ ! -S /run/wayland-0 ] || ! grep -q "SEVYN READY" /tmp/genesis.log 2>/dev/null; then
  echo "M2 init: Genesis compositor never became ready; genesis log:"
  cat /tmp/genesis.log 2>/dev/null || echo "(no genesis log)"
  echo "--- genesis stderr ---"
  cat /tmp/genesis-stderr.log 2>/dev/null || echo "(no genesis stderr)"
  exec /bin/busybox poweroff -f
fi
echo "M2 init: $(grep 'SEVYN READY' /tmp/genesis.log 2>/dev/null | head -n 1)"
# The shell host: Hermes + Yoga + Wayland + CPU raster. Its logLine
# writes to /dev/console (the serial the harness reads) AND stderr, so
# stderr is captured to a file for the READY wait while the serial keeps
# the live stream (LAUNCH lines, errors).
# CPU-only software GL for the HOST only: this image has no
# 3D-capable GPU — virtio-gpu exposes dumb scanout buffers only
# (no virgl) — so the host's EGL presenter must render in software
# (llvmpipe into the virtio-gpu dumb buffers). These exports are set
# HERE, after the compositor is already running, so they cannot leak
# into the compositor's environment (Genesis opens DRM through GBM
# itself with no overrides). EGL_PLATFORM is never set: it forces
# eglGetDisplay(wl_display) onto the GBM platform, so Mesa reads the
# wl_display pointer as a gbm_device and eglInitialize fails
# EGL_NOT_INITIALIZED (0x3001) — the M12 root cause #8 failure.
export LIBGL_ALWAYS_SOFTWARE=1
export MESA_LOADER_DRIVER_OVERRIDE=kms_swrast
env -u EGL_PLATFORM /usr/local/bin/sevyn-rn-host 2>/tmp/sevyn-host.log &
HOST_PID=$!
# If the host dies, dump genesis + host logs to the console (the serial
# the harness captures) so a blank screen is diagnosable from the
# artifacts instead of a silent exit: libwayland prints the protocol
# error to the host's stderr, Genesis prints its side to genesis.log.
(while kill -0 "$HOST_PID" 2>/dev/null; do sleep 0.5; done
 echo "--- sevyn-host died; genesis.log ---"
 cat /tmp/genesis.log 2>/dev/null || echo "(no genesis log)"
 echo "--- sevyn-host.log ---"
 cat /tmp/sevyn-host.log 2>/dev/null || echo "(no host log)") > /dev/console 2>&1 &
# Wait for the shell to mount (the host logs SEVYNOS_M2_READY after the
# bundle evaluates).
i=0
while ! grep -q "SEVYNOS_M2_READY" /tmp/sevyn-host.log 2>/dev/null && [ "$i" -lt 600 ]; do
  sleep 0.1
  i=$((i + 1))
done
if ! grep -q "SEVYNOS_M2_READY" /tmp/sevyn-host.log 2>/dev/null; then
  echo "M2 init: shell host never became ready; host log:"
  cat /tmp/sevyn-host.log 2>/dev/null || echo "(no host log)"
  exec /bin/busybox poweroff -f
fi
echo "SEVYNOS_M2_READY"
# Stay alive; the harness powers us off via the status daemon.
while true; do sleep 3600; done
EOF
chmod +x "$STAGE/init"

(cd "$STAGE" && find . | cpio -o -H newc 2>/dev/null | gzip -9 >"$OUT/initramfs.cpio.gz")

echo "Built M2 image in $OUT (kernel $kernel_version)"
ls -l "$OUT"
