#!/bin/sh
# Build the SevynOS v2 M9 image: everything in the M7 image, plus
# desktop polish (Kevon, 2026-11-09: M9 is the desktop-polish
# milestone from his GF65 report — full-screen desktop, wifi in
# Settings, movable/resizable windows, real app content).
#
# M9 changes over M7:
# - Full screen: weston.ini no longer pins Virtual-1 to 1024x768, so
#   Weston uses the output's preferred mode; the RN host sizes the
#   shell to the output mode (wl_output) and honors toplevel
#   configures, and the shell/app roots lay out to Sevyn.width/height.
# - Move + resize: the host starts interactive move/resize drags
#   (xdg_toplevel_move/resize) from the title bar / edge strips and
#   re-lays out JS on the configure's new size (Painter resize,
#   Sevyn.onWindowResize).
# - Wi-Fi: wpasupplicant (wpa_supplicant + wpa_cli) + iw staged;
#   init starts wpa_supplicant when a wlan interface exists, and
#   `sevyn net wifi` (scan/status/connect/disconnect/forget) drives
#   it from Settings. Credentials live only in
#   /data/wifi/wpa_supplicant.conf (0600).
# - Real app content: the template apps get real first screens
#   (working calculator, real calendar, notes in /data/notes, the
#   store listing installed apps).
# - Installer / in-place updates on bare metal: the M8 updater now
#   syncs the ESP after a slot install (sevyn-updated.c: new slot
#   kernel + initramfs to /vmlinuz, old kernel preserved as
#   /vmlinuz.prev, grub.cfg rewritten with a default + a previous
#   entry) and restores the ESP from the good slot when a slot fails
#   to boot twice. No image-build change — the mechanism lives in
#   the daemon — but the check proves it end to end on a UEFI boot.
# - Real-hardware kernel modules (stage-modules.py): i915 (Intel UHD
#   630 drives the GF65's internal panel — Optimus, the panel runs
#   off the iGPU), iwlwifi + iwlmvm (Intel Wireless-AC 9560),
#   nvme (NVMe SSD), alx (QCA8171 wired LAN), snd-hda-intel +
#   codecs (Realtek ALC233), i2c-hid-acpi + i2c-hid +
#   hid-multitouch + intel-lpss-pci (I2C touchpad). The 7 QEMU
#   modules stay (virtio-gpu, virtio-net, virtio-blk, usbhid,
#   hid-generic, xhci-pci, ext4) so the QEMU path keeps working.
# - Firmware (stage-firmware.py): iwlwifi-9000-pu-b0-jf-b0-*.ucode
#   (wifi does NOT work without it — the build fails if it is
#   missing) + i915 GuC/HuC/DMC (optional for modesetting — the
#   build warns, does not fail, if they are absent). All firmware
#   is decompressed at stage time so the guest never depends on
#   the kernel's zstd firmware support.
# - Network: DHCP via busybox udhcpc on the first non-lo interface
#   that gets a lease (ethernet-named first, wifi last). The
#   hardcoded slirp resolv.conf stays as a fallback for the
#   no-DHCP case. In QEMU slirp's DHCP serves the same 10.0.2.15
#   the static config used, so the QEMU path is unchanged.
# - Data disk: mount by LABEL (SEVYN_DATA) via /dev/disk/by-label
#   (udev creates it; the init starts udevd before the mount),
#   trying /dev/vda first for backwards compat with the M6 data
#   disk. The GPT disk image's data partition carries the label.
# - Disk image (make-disk-image.py): a GPT USB-boot image
#   (sevynos.img) — 512 MiB ESP (FAT32, GRUB behind the
#   Microsoft-signed shim so it boots with Secure Boot ON) +
#   1 GiB ext4 data partition (LABEL=SEVYN_DATA, A/B slots +
#   slot-state, same layout as make-data-disk.py). Built rootless
#   (no loop mounts): mkfs.vfat + mtools for the ESP, mkfs.ext4 +
#   debugfs for the data partition, sgdisk for the GPT. `dd` it to
#   a stick and boot the GF65 from USB. It does NOT touch the
#   internal NVMe/Windows install — M7 is "boot", not "install".
#   The A/B updater's ESP sync (copying the active slot's kernel
#   onto the ESP after an update) is a follow-up, not M7: on bare
#   metal the bootloader loads the ESP kernel, so an update that
#   only lands in a slot would never boot. M7 proves the boot path.
#
# Tokrah is back in the build (W6, 2026-12-08): the "Tokrah (W6)"
# section below bundles it in Fabric mode from TOKRAH_SRC (the CI
# workflow clones the private repo with TOKRAH_READ_TOKEN) and stages
# tokrah.sevyn into pristine.
#
# Structure mirrors build-m6-image.sh; the M6 image is untouched.
# Networking: the guest uses QEMU user networking (virtio-net,
# 10.0.2.15, gateway 10.0.2.2, slirp DNS 10.0.2.3 — see
# /etc/resolv.conf staged below) when DHCP finds no lease; with DHCP
# the resolver comes from the offer instead. The old build's
# "wifi connected, browser dead" failure is the named acceptance test:
# the harness proves a real page actually renders, not just that the
# interface is up.
#
# Browser: Chromium — LOCKED (Kevon, 2026-11-07). A from-source build
# is infeasible in CI (hours, tens of GB), so the image ships a
# prebuilt Chromium snapshot (pinned 1738523, Chromium 159.0.8150.0,
# from the Chromium continuous-builds bucket — a real Chromium build,
# not Chrome-branded). It runs as a real Wayland client
# (--ozone-platform=wayland) with CDP on 127.0.0.1:9222; the RN
# Browser app (tabs + address bar) drives it through `sevyn browser`
# over CDP HTTP, and Sevyn Code renders through the same path (the
# IDE finally paints in a window — M4 only proved it serves).
# The snapshot zip is ~260 MB; the staged tree is stripped (the chrome
# binary alone drops 546 MB -> 365 MB) and trimmed to en-US locales,
# so the image grows by ~500 MB uncompressed. Boot with -m 4096.
#
# Chromium download: CHROMIUM_TARBALL overrides the download with a
# local zip (used for local builds so the 260 MB download is not
# repeated).
#
# OS version: SEVYN_V2_VERSION, or the git short sha. Written to
# $OUT/os-version (so the nightly feed step can read it) and staged
# into the image at /usr/share/sevyn/os-version (what the updater
# compares the feed version against).
#
# Requirements (on top of the M6 list): sgdisk, mkfs.vfat, mcopy,
# mkfs.ext4, debugfs (the disk image), zstd (firmware decompression).
# Outputs (SEVYN_V2_BUILD_DIR, default v2/image/build/):
#   vmlinuz, initramfs.cpio.gz, kernel-version.txt, os-version,
#   sevynos.img, update-signing-key.json (test mode only)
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

for tool in busybox cpio curl gcc g++ pkg-config wayland-scanner python3 zstd modinfo cmake node npm openssl unzip strip sgdisk mkfs.vfat mcopy mkfs.ext4 debugfs; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "error: $tool not found" >&2
    exit 1
  }
done
for f in "$SYSROOT/usr/sbin/wpa_supplicant" "$SYSROOT/usr/sbin/wpa_cli" \
         "$SYSROOT/usr/sbin/iw"; do
  if [ ! -f "$f" ]; then
    echo "error: missing $f (install wpasupplicant, iw)" >&2
    exit 1
  fi
done
for f in "$SYSROOT/usr/bin/weston" "$SYSROOT/usr/sbin/seatd" \
         "$SYSROOT/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml" \
         "$SYSROOT/usr/share/wayland-protocols/stable/presentation-time/presentation-time.xml" \
         "$SYSROOT/usr/share/wayland-protocols/staging/ext-session-lock/ext-session-lock-v1.xml" \
         "$SYSROOT/usr/share/wayland-protocols/unstable/xdg-output/xdg-output-unstable-v1.xml" \
         "$SYSROOT/usr/share/wayland-protocols/unstable/xdg-decoration/xdg-decoration-unstable-v1.xml"; do
  if [ ! -f "$f" ]; then
    echo "error: missing $f (install weston, seatd, wayland-protocols)" >&2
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

if [ -n "${SEVYN_V2_VERSION:-}" ]; then
  os_version="$SEVYN_V2_VERSION"
else
  os_version="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo dev)"
fi
printf '%s\n' "$os_version" >"$OUT/os-version"
echo "OS version: $os_version"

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

# --- audiod (native audio service) --------------------------------------
# The audio daemon (v2/audio): C + libasound, decodes local audio
# files in-process (vendored minimp3/dr_flac/stb_vorbis + own WAV
# parser) and plays PCM straight to the HDA device — no sound
# server, no Chromium, no media-player subprocess. It owns
# /run/sevyn-audio.sock; `sevyn music` (sevyn.c above) and the host
# media adapter speak its line protocol — MIXERVOLUME drives the
# hardware Master (the one system volume the Control Center slider
# commits). Needs libasound2-dev on the build host (the CI apt lists
# carry it); the header check fails loudly with an actionable
# message instead of a bare gcc error. Staged below via copy-closure
# (binary + libasound.so.2 closure, ~1 MB) plus the ALSA config tree
# (see the staging section — the closure stages binaries + .so files
# only, never /usr/share/alsa), and started by init after statusd.
# Same block as build-m13-image.sh; the M9 check asserts audiod's
# mixer lines in the serial log (the volume round-trip proof).
[ -f "$SYSROOT/usr/include/alsa/asoundlib.h" ] || { echo "error: missing $SYSROOT/usr/include/alsa/asoundlib.h (install libasound2-dev)" >&2; exit 1; }
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-audiod" \
  "$ROOT/audio/audiod.c" "$ROOT/audio/audio-decode.c" \
  "$ROOT/audio/third_party/stb_vorbis.c" -lasound -lssl -lcrypto -lm -lpthread

# The loader + app daemon (M3): install/verify/uninstall .sevyn
# bundles, own the registry, seed it from pristine at first boot, and
# spawn one sandboxed host per running app. The loader links OpenSSL
# for Ed25519 signature verification (libssl-dev).
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-loader" \
  "$ROOT/loader/sevyn-loader.c" "$ROOT/loader/json.c" \
  "$ROOT/loader/verify.c" -lcrypto
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-appd" \
  "$ROOT/loader/sevyn-appd.c" "$ROOT/loader/json.c"
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/ed25519-sign" \
  "$ROOT/loader/ed25519-sign.c" -lcrypto

# The AI daemon (M4.5): sevyn-aid owns /run/sevyn-ai.sock, spawns
# the selected backend per ASK, checks every proposed action against
# the grant, and executes the allowed ones through appd (apps) and
# statusd (system values). The grant is parsed with the M3 JSON
# parser; a missing or unparseable grant is fatal (fail-closed).
gcc -O2 -Wall -Wextra -I"$ROOT/loader" -o "$BUILD_TMP/sevyn-aid" \
  "$ROOT/ai/sevyn-aid.c" "$ROOT/loader/json.c"

# The update daemon + CLI (M8): sevyn-updated owns the A/B slots and
# the feed check/download/apply flow; `sevyn` is the CLI (M4: update
# + shell + files + code verbs, REPL mode). The daemon links OpenSSL
# for Ed25519 feed verification.
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-updated" \
  "$ROOT/update/sevyn-updated.c" "$ROOT/update/canonical.c" \
  "$ROOT/loader/json.c" "$ROOT/loader/verify.c" -lssl -lcrypto
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn" \
  "$ROOT/update/sevyn.c" -lssl -lcrypto -lz

# Update trust anchor (see the header): committed release anchor, or a
# fresh per-image test keypair.
mkdir -p "$BUILD_TMP/trusted-update-keys"
if [ -f "$ROOT/update/trusted-update-keys.json" ]; then
  python3 -c "import json,sys; d=json.load(open('$ROOT/update/trusted-update-keys.json')); assert isinstance(d.get('keys'), list) and len(d['keys']) > 0" \
    || { echo "error: v2/update/trusted-update-keys.json is not a valid anchor (needs a non-empty keys array)" >&2; exit 1; }
  cp "$ROOT/update/trusted-update-keys.json" "$BUILD_TMP/trusted-update-keys/trusted-update-keys.json"
  echo "update trust anchor: committed release anchor staged"
else
  node "$ROOT/../tools/update-signing/generate-key.mjs" --key-id nightly-test --out "$OUT/update-signing-key.json" \
    >"$BUILD_TMP/trusted-update-keys/trusted-update-keys.json" 2>"$BUILD_TMP/gen-key.log" \
    || { echo "error: failed to generate the test update keypair" >&2; cat "$BUILD_TMP/gen-key.log" >&2; exit 1; }
  echo "update trust anchor: fresh TEST keypair (nightly-test); private key at $OUT/update-signing-key.json"
fi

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
# B1c: this host links libfabric.a (the m9 Fabric check mounts a
# fabric-marked bundle through it). The other inline image builds do
# NOT link it — their hosts keep the weak Fabric symbols null, as
# designed. The lib is built by build-fabric.sh (v2-m9.yml runs it,
# cached, before this script — the same cache key as public-build.yml
# and v2-fabric.yml). -DSEVYN_HAVE_FABRIC=1 makes the host reference
# the strong fabricLinkAnchor, forcing ld to extract sevyn-fabric.cc.o
# from the archive (a weak reference alone never triggers extraction).
# -latomic: libfabric.a's ReactNativeFeatureFlagsAccessor uses 16-byte
# atomics (host-compile failed on #248's head without it).
FABRIC_DIR="${SEVYN_V2_FABRIC_DIR:-$ROOT/rn/host/fabric-build}"
[ -f "$FABRIC_DIR/lib/libfabric.a" ] || { echo "error: $FABRIC_DIR/lib/libfabric.a missing (run build-fabric.sh first)" >&2; exit 1; }
HERMES_LIBS="$(find "$HERMES_BUILD" -name '*.a' ! -name '*lean*' ! -path '*unittests*' ! -name '*Test*' | sort)"
# shellcheck disable=SC2086
g++ -O2 -std=c++17 -Wall -Wextra -DSEVYN_HAVE_FABRIC=1 \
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
  -Wl,--start-group $HERMES_LIBS "$PREFIX/lib/libyogacore.a" "$FABRIC_DIR/lib/libfabric.a" -Wl,--end-group \
  $(pkg-config --libs wayland-client wayland-cursor freetype2 libpng) $(pkg-config --libs icu-uc icu-i18n) -lpthread -ldl -latomic -lssl -lcrypto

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

# --- build the app bundles (M4 + M5) --------------------------------------
# Terminal, Settings, Files are real apps with their own .hbc (M4);
# Browser is a real app with its own .hbc (M5); the other eight stock
# apps share the one template .hbc (identity comes from the host at
# runtime); the crash .hbc is the harness's crash fixture.
# make-bundles.py signs terminal with a fresh per-image Ed25519
# keypair and writes the public key into the trusted-keys dir; the
# private key stays in the build temp dir and is never staged.
APPS_DIR="$ROOT/apps"
if [ ! -d "$APPS_DIR/node_modules" ]; then
  (cd "$APPS_DIR" && npm ci --no-audit --no-fund)
fi

# --- App build toolchain deps (B0/W4: the Metro test bundle) --------------
# The test-bundles block below builds the Metro tictactoe bundle from
# v2/app-build/node_modules (Metro + the RN runtime deps), so install
# it here — this script previously had no npm ci block for
# v2/app-build (its test toolchain symlinked v2/apps/node_modules,
# which has no Metro). Same block as build-genesis-image.sh — the two
# image scripts are forks; keep them in parity.
APP_BUILD_DIR="$ROOT/app-build"
if [ ! -d "$APP_BUILD_DIR/node_modules" ]; then
  (cd "$APP_BUILD_DIR" && npm ci --no-audit --no-fund)
fi
(cd "$APPS_DIR" && node build-app.mjs --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry crash --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry terminal --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry settings --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry files --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry browser --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
[ -f "$BUILD_TMP/app-dist/app.hbc" ] || { echo "error: app.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/crash.hbc" ] || { echo "error: crash.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/terminal.hbc" ] || { echo "error: terminal.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/settings.hbc" ] || { echo "error: settings.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/files.hbc" ] || { echo "error: files.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/browser.hbc" ] || { echo "error: browser.hbc not built" >&2; exit 1; }
python3 "$APPS_DIR/make-bundles.py" \
  --hbc "$BUILD_TMP/app-dist/app.hbc" \
  --crash-hbc "$BUILD_TMP/app-dist/crash.hbc" \
  --terminal-hbc "$BUILD_TMP/app-dist/terminal.hbc" \
  --settings-hbc "$BUILD_TMP/app-dist/settings.hbc" \
  --files-hbc "$BUILD_TMP/app-dist/files.hbc" \
  --browser-hbc "$BUILD_TMP/app-dist/browser.hbc" \
  --out "$BUILD_TMP/pristine" \
  --trusted-keys-dir "$BUILD_TMP/trusted-keys" \
  --signing-key-out "$BUILD_TMP/image-signing-key" \
  --test-bundles-dir "$BUILD_TMP/test-bundles"

# --- React Native test apps (P1-C: the m9 headless check) -------------------
# The m9 check installs + runs the two Phase 1 test apps headlessly
# (tictactoe-rn: mount + one tap; rn-stubs: SafeAreaView inset +
# Button tap). The m9 image has no app-build toolchain on-device, so
# the bundles are built here, on the build host, from the same source
# dirs the app-build host test builds (v2/apps/test/rn-*/), and staged
# into test-bundles/ next to the crash/tampered/badsystem fixtures.
# The toolchain dir is assembled the way app-build-test.js does it
# (the script is COPIED, not symlinked — Node ESM realpaths the entry
# and a symlinked script would resolve its bare `import "esbuild"`
# from v2/app-build/, whose node_modules this script never installs).
# Same block as build-genesis-image.sh — the two image scripts are forks;
# keep them in parity.
# B0/W4: the toolchain dir holds REAL COPIES of node_modules and
# renderer/ (not symlinks) — Metro's haste map does not crawl
# symlinked directories, so a symlinked node_modules fails the Metro
# build on `@babel/runtime` and a symlinked renderer/ on
# `./renderer/sevyn-renderer.js` (both proven locally). esbuild
# follows real dirs fine, so one assembly serves both bundlers.
# node_modules is v2/app-build's (npm ci above): it holds Metro +
# the RN runtime deps the vendored package imports, and the same
# react/react-reconciler the esbuild path aliases. The Metro test
# bundle (tictactoe-rn-metro.sevyn, same app id, distinct file) is
# built with --bundler metro and SEVYN_RN_VENDOR pointing at the
# vendored tree — no 37 MB vendor copy into the build tmp dir.
# B1c: the Fabric hello bundle (rn-fabric-hello.sevyn) is the fourth
# test bundle, in parity — --bundler metro --renderer fabric, from
# v2/apps/test/rn-fabric-hello (whose manifest names renderer
# "fabric"). The m9 Fabric check installs it and proves the mount +
# the tap through Fabric.
RN_TOOLCHAIN="$BUILD_TMP/rn-toolchain"
mkdir -p "$RN_TOOLCHAIN/stubs" "$RN_TOOLCHAIN/rn"
cp "$ROOT/app-build/build-user-app.mjs" "$ROOT/app-build/react-native.js" "$ROOT/app-build/list-scroll.js" "$RN_TOOLCHAIN/"
cp "$ROOT/app-build/build-metro.mjs" "$ROOT/app-build/metro.config.js" "$ROOT/app-build/babel.config.js" "$ROOT/app-build/env.js" "$RN_TOOLCHAIN/"
cp "$ROOT/app-build/stubs/"*.js "$RN_TOOLCHAIN/stubs/"
cp "$ROOT/app-build/rn/"*.js "$RN_TOOLCHAIN/rn/"
cp -a "$APP_BUILD_DIR/node_modules" "$RN_TOOLCHAIN/node_modules"
cp -a "$ROOT/rn/renderer" "$RN_TOOLCHAIN/renderer"
cp "$ROOT/apps/src/host.ts" "$RN_TOOLCHAIN/host.ts"
ln -s "$PREFIX/bin/hermesc" "$RN_TOOLCHAIN/hermesc"
node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/test/rn-tictactoe" --out "$BUILD_TMP/test-bundles" --toolchain "$RN_TOOLCHAIN"
node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/test/rn-stubs" --out "$BUILD_TMP/test-bundles" --toolchain "$RN_TOOLCHAIN"
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/test/rn-tictactoe" --out "$BUILD_TMP/test-bundles/tictactoe-rn-metro.sevyn" --toolchain "$RN_TOOLCHAIN" --bundler metro
[ -f "$BUILD_TMP/test-bundles/tictactoe-rn.sevyn" ] || { echo "error: tictactoe-rn.sevyn not built" >&2; exit 1; }
[ -f "$BUILD_TMP/test-bundles/rn-stubs.sevyn" ] || { echo "error: rn-stubs.sevyn not built" >&2; exit 1; }
[ -f "$BUILD_TMP/test-bundles/tictactoe-rn-metro.sevyn" ] || { echo "error: tictactoe-rn-metro.sevyn not built" >&2; exit 1; }
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/test/rn-fabric-hello" --out "$BUILD_TMP/test-bundles/rn-fabric-hello.sevyn" --toolchain "$RN_TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$BUILD_TMP/test-bundles/rn-fabric-hello.sevyn" ] || { echo "error: rn-fabric-hello.sevyn not built" >&2; exit 1; }
node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/test/rn-tictactoe" --out "$BUILD_TMP/test-bundles" --toolchain "$RN_TOOLCHAIN"
node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/test/rn-stubs" --out "$BUILD_TMP/test-bundles" --toolchain "$RN_TOOLCHAIN"
[ -f "$BUILD_TMP/test-bundles/tictactoe-rn.sevyn" ] || { echo "error: tictactoe-rn.sevyn not built" >&2; exit 1; }
[ -f "$BUILD_TMP/test-bundles/rn-stubs.sevyn" ] || { echo "error: rn-stubs.sevyn not built" >&2; exit 1; }

# --- Tokrah (W6: Fabric-mode bundle, re-staged into pristine) -------------
# Tokrah runs as a registry .sevyn app through Fabric. Bundled from
# TOKRAH_SRC (the Tokrah repo root — the CI workflow clones the private
# repo with TOKRAH_READ_TOKEN; without it the build fails loudly with
# instructions). Metro bundles in Fabric mode (SEVYN_RENDERER=fabric),
# hermesc compiles to bytecode, make-tokrah-bundle.py packages
# tokrah.sevyn into pristine, and the raw hbc is staged at
# /usr/share/sevyn/tokrah/tokrah.hbc (what `sevyn tokrah run` falls
# back to). The bundle's API base is TOKRAH_API_URL (default http://10.0.2.2:7070 —
# the mock API the m9 check runs on the host; the app's own default is https://prod.tokrah.app, read from
# EXPO_PUBLIC_API_URL at bundle time).
TOKRAH_SRC="${TOKRAH_SRC:-}"
[ -n "$TOKRAH_SRC" ] || { echo "error: TOKRAH_SRC is not set — the Tokrah bundle needs a checkout of the private realkevonporter/tokrah repo (CI: the workflow clones it with TOKRAH_READ_TOKEN); set TOKRAH_SRC to the repo root" >&2; exit 1; }
[ -d "$TOKRAH_SRC/tokrah" ] || { echo "error: TOKRAH_SRC does not look like the Tokrah repo root (no tokrah/ under it): $TOKRAH_SRC" >&2; exit 1; }
TOKRAH_APP="$TOKRAH_SRC/tokrah"
TOKRAH_API_URL="${TOKRAH_API_URL:-http://10.0.2.2:7070}"
# Tokrah's node_modules (Metro + the app's deps). Tokrah uses yarn, so
# there is no package-lock.json — npm install --legacy-peer-deps is
# the same install the OTA ship uses.
if [ ! -d "$TOKRAH_APP/node_modules" ]; then
  (cd "$TOKRAH_APP" && npm install --legacy-peer-deps --no-audit --no-fund)
fi
mkdir -p "$BUILD_TMP/tokrah"
TOKRAH_VERSION="$(node -p "require('$TOKRAH_APP/package.json').version")"
EXPO_PUBLIC_API_URL="$TOKRAH_API_URL" TOKRAH_SRC="$TOKRAH_SRC" node "$ROOT/tokrah/build-tokrah.mjs" --renderer fabric "$ROOT/tokrah/entry-tokrah.js" "$BUILD_TMP/tokrah/app.js"
[ -f "$BUILD_TMP/tokrah/app.js" ] || { echo "error: tokrah bundle not built" >&2; exit 1; }
"$PREFIX/bin/hermesc" -emit-binary -out "$BUILD_TMP/tokrah/app.hbc" "$BUILD_TMP/tokrah/app.js"
[ -f "$BUILD_TMP/tokrah/app.hbc" ] || { echo "error: tokrah hbc not compiled" >&2; exit 1; }
# Sign pristine tokrah.sevyn with the per-image key (parity with
# build-genesis-image.sh): unsigned, refresh-pristine can never
# replace the installed same-stamp Store bundle.
python3 "$ROOT/tokrah/make-tokrah-bundle.py" --hbc "$BUILD_TMP/tokrah/app.hbc" --version "$TOKRAH_VERSION" --renderer fabric --sign-key-prefix "$BUILD_TMP/image-signing-key" --out "$BUILD_TMP/pristine" --staged-hbc "$BUILD_TMP/tokrah-staged/tokrah.hbc"
[ -f "$BUILD_TMP/pristine/tokrah.sevyn" ] || { echo "error: tokrah.sevyn not packaged" >&2; exit 1; }
# --- Sevyn Code (code-server) ---------------------------------------------
# code-server 4.105.0, linux-amd64. CI downloads the release tarball;
# CODE_SERVER_TARBALL points at a local copy instead (used for local
# builds so the 120 MB download is not repeated). Extracted into the
# stage at /usr/share/sevyn/code-server/ (452 MB installed).
CODE_SERVER_VERSION="4.105.0"
CODE_SERVER_TARBALL="${CODE_SERVER_TARBALL:-}"
if [ -z "$CODE_SERVER_TARBALL" ]; then
  CODE_SERVER_TARBALL="$BUILD_TMP/code-server.tar.gz"
  curl -fsSL --retry 3 --retry-all-errors --retry-delay 5 -o "$CODE_SERVER_TARBALL" \
    "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-amd64.tar.gz" \
    || { echo "error: code-server download failed" >&2; exit 1; }
fi
[ -f "$CODE_SERVER_TARBALL" ] || { echo "error: code-server tarball not found: $CODE_SERVER_TARBALL" >&2; exit 1; }
mkdir -p "$BUILD_TMP/code-server"
tar xzf "$CODE_SERVER_TARBALL" -C "$BUILD_TMP/code-server"
CODE_SERVER_DIR="$BUILD_TMP/code-server/code-server-${CODE_SERVER_VERSION}-linux-amd64"
[ -x "$CODE_SERVER_DIR/bin/code-server" ] || { echo "error: code-server tarball has no bin/code-server" >&2; exit 1; }
echo "code-server $CODE_SERVER_VERSION staged ($(du -sh "$CODE_SERVER_DIR" | cut -f1))"

# --- Chromium (M5) ---------------------------------------------------------
# Prebuilt Chromium snapshot (pinned 1738523 = Chromium 159.0.8150.0,
# Linux_x64, from the Chromium continuous-builds bucket). CI downloads
# the 260 MB zip; CHROMIUM_TARBALL points at a local copy instead
# (used for local builds so the download is not repeated).
# Trim before staging: strip the chrome binary (546 MB -> 365 MB),
# keep only en-US locales (123 MB -> ~1 MB), drop the crash handler,
# the setuid sandbox helper and the crashpad preload lib (crash
# reporting is disabled by the launch flags anyway).
CHROMIUM_SNAPSHOT="1738523"
CHROMIUM_VERSION="159.0.8150.0"
CHROMIUM_TARBALL="${CHROMIUM_TARBALL:-}"
if [ -z "$CHROMIUM_TARBALL" ]; then
  CHROMIUM_TARBALL="$BUILD_TMP/chrome-linux.zip"
  curl -fsSL --retry 3 --retry-all-errors --retry-delay 5 -o "$CHROMIUM_TARBALL" \
    "https://commondatastorage.googleapis.com/chromium-browser-snapshots/Linux_x64/${CHROMIUM_SNAPSHOT}/chrome-linux.zip" \
    || { echo "error: Chromium download failed" >&2; exit 1; }
fi
[ -f "$CHROMIUM_TARBALL" ] || { echo "error: Chromium zip not found: $CHROMIUM_TARBALL" >&2; exit 1; }
mkdir -p "$BUILD_TMP/chromium"
unzip -q -o "$CHROMIUM_TARBALL" -d "$BUILD_TMP/chromium"
CHROMIUM_DIR="$BUILD_TMP/chromium/chrome-linux"
[ -x "$CHROMIUM_DIR/chrome" ] || { echo "error: Chromium zip has no chrome binary" >&2; exit 1; }
strip --strip-all "$CHROMIUM_DIR/chrome" 2>/dev/null || true
find "$CHROMIUM_DIR" -name '*.so' -exec strip --strip-all {} + 2>/dev/null || true
find "$CHROMIUM_DIR/locales" -type f ! -name 'en-US.pak' ! -name 'en-US.pak.info' -delete 2>/dev/null || true
# MEIPreload is a stray directory (a Python onefile artifact), not a
# Chromium file — remove it. chrome_crashpad_handler MUST STAY:
# Chromium FATAL-crashes at startup when it cannot spawn the
# handler (posix_spawn .../chrome_crashpad_handler: No such file),
# even with --disable-crash-reporter — proven 2026-11-07 by a
# headless run of the staged closure (exit 2, stack trace in
# crashpad/util/posix/spawn_subprocess.cc). chrome_sandbox stays
# too (53 KB; --no-sandbox means it is unused, but removing it
# risks the same class of surprise).
rm -rf "$CHROMIUM_DIR/MEIPreload"
echo "Chromium $CHROMIUM_VERSION staged ($(du -sh "$CHROMIUM_DIR" | cut -f1))"

# --- stage the rootfs ------------------------------------------------------
mkdir -p "$STAGE/bin" "$STAGE/proc" "$STAGE/sys" "$STAGE/dev" "$STAGE/run" \
         "$STAGE/tmp" "$STAGE/data" "$STAGE/root/.local/share/code-server/User" \
         "$STAGE/etc/xdg/weston" "$STAGE/usr/local/bin" \
         "$STAGE/usr/share/sevyn/shell" "$STAGE/usr/share/sevyn/pristine" \
         "$STAGE/usr/share/sevyn/tokrah" \
         "$STAGE/usr/share/sevyn/code-server" \
         "$STAGE/usr/share/sevyn/chromium" \
         "$STAGE/usr/share/sevyn/ai/backends" \
         "$STAGE/usr/share/sevyn/test-bundles" \
         "$STAGE/usr/share/sevyn/trusted-keys" "$STAGE/var/lib/sevyn/apps"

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
ln -s busybox "$STAGE/bin/reboot"
ln -s busybox "$STAGE/bin/wget"

# Binaries + their shared-library closure (from the sysroot). The host
# binary is included so its runtime libs (wayland-client, freetype,
# libpng) are staged with it. code-server's bundled node is included
# too, so its runtime libs (libstdc++ et al.) are staged with it.
python3 "$ROOT/image/copy-closure.py" "$SYSROOT" "$STAGE" \
  "$SYSROOT/usr/bin/weston:/usr/bin/weston" \
  "$SYSROOT/usr/sbin/seatd:/usr/sbin/seatd" \
  "$SYSROOT/usr/lib/systemd/systemd-udevd:/usr/lib/systemd/systemd-udevd" \
  "$SYSROOT/usr/bin/udevadm:/usr/bin/udevadm" \
  "$SYSROOT/usr/lib/x86_64-linux-gnu/libweston-13/drm-backend.so:/usr/lib/x86_64-linux-gnu/libweston-13/drm-backend.so" \
  "$SYSROOT/usr/lib/x86_64-linux-gnu/weston/desktop-shell.so:/usr/lib/x86_64-linux-gnu/weston/desktop-shell.so" \
  "$SYSROOT/usr/libexec/weston-desktop-shell:/usr/libexec/weston-desktop-shell" \
  "$SYSROOT/usr/libexec/weston-keyboard:/usr/libexec/weston-keyboard" \
  "$SYSROOT/usr/sbin/wpa_supplicant:/usr/sbin/wpa_supplicant" \
  "$SYSROOT/usr/sbin/wpa_cli:/usr/sbin/wpa_cli" \
  "$SYSROOT/usr/sbin/iw:/usr/sbin/iw" \
  "$BUILD_TMP/sevyn-statusd:/usr/local/bin/sevyn-statusd" \
  "$BUILD_TMP/sevyn-status-client:/usr/local/bin/sevyn-status-client" \
  "$BUILD_TMP/sevyn-loader:/usr/local/bin/sevyn-loader" \
  "$BUILD_TMP/sevyn-appd:/usr/local/bin/sevyn-appd" \
  "$BUILD_TMP/sevyn-aid:/usr/local/bin/sevyn-aid" \
  "$BUILD_TMP/sevyn-updated:/usr/local/bin/sevyn-updated" \
  "$BUILD_TMP/sevyn:/usr/local/bin/sevyn" \
  "$BUILD_TMP/sevyn-audiod:/usr/local/bin/sevyn-audiod" \
  "$BUILD_TMP/sevyn-rn-host:/usr/local/bin/sevyn-rn-host" \
  "$CODE_SERVER_DIR/lib/node:/usr/share/sevyn/code-server/lib/node" \
  "$CHROMIUM_DIR/chrome:/usr/share/sevyn/chromium/chrome"

# ALSA config (audiod): libasound reads /usr/share/alsa/alsa.conf at
# runtime — it defines the "default" PCM audiod probes at startup
# (v2/audio/audiod.c probe_device: snd_pcm_open("default")). The
# copy-closure above stages binaries + .so files only, so the config
# tree (libasound2-data) never landed in the image; on the GF65 the
# probe failed with "Unknown PCM default" and audiod reported
# available:false, so no sound at all. Stage the whole tree —
# alsa.conf pulls in cards/*.conf and pcm/*.conf — and fail loudly
# if it is absent, same pattern as the asoundlib.h header check.
# Same block as build-m13-image.sh.
[ -f "$SYSROOT/usr/share/alsa/alsa.conf" ] || { echo "error: missing $SYSROOT/usr/share/alsa/alsa.conf (install libasound2-data)" >&2; exit 1; }
cp -a "$SYSROOT/usr/share/alsa" "$STAGE/usr/share/alsa"
[ -f "$STAGE/usr/share/alsa/alsa.conf" ] || { echo "error: ALSA config not staged in the image" >&2; exit 1; }

# ALSA's default PCM requires the "audio" group (defaults.pcm.ipc_gid audio
# in alsa.conf). The image stages no /etc/group, so getgrnam("audio") fails
# and snd_pcm_open("default") returns EINVAL — audiod reports no device and
# there is no sound at all (GF65: "The field ipc_gid must be a valid group
# (create group audio)"). Create the group (GID 29, the Debian/Ubuntu
# standard) in the image. Same block as build-m13-image.sh.
mkdir -p "$STAGE/etc"
if [ ! -f "$STAGE/etc/group" ]; then
  printf 'root:x:0:\n' >"$STAGE/etc/group"
fi
if ! grep -q '^audio:' "$STAGE/etc/group"; then
  printf 'audio:x:29:\n' >>"$STAGE/etc/group"
fi

cp "$BUILD_TMP/shell-dist/shell.hbc" "$STAGE/usr/share/sevyn/shell/shell.hbc"
cp "$BUILD_TMP/shell-dist/lock.hbc" "$STAGE/usr/share/sevyn/shell/lock.hbc"
# App icons (direction C, v2/shell/icons/build_icons.py): the dock,
# the Store, and the title bars reference them by absolute path, so
# they are staged with the shell. All 16 dock icons must exist or
# the build fails — a missing icon would silently fall back to the
# monogram in the dock and hide a broken asset.
for f in files terminal browser settings music photos calendar notes calculator camera messages store video-calls voice-calls installer; do
  if [ ! -f "$ROOT/shell/icons/$f.png" ]; then
    echo "error: missing app icon $ROOT/shell/icons/$f.png (run v2/shell/icons/build_icons.py)" >&2
    exit 1
  fi
done
# ESP slice-1 trim: bare icons/<id>.png + bare variants duplicate
# the dark/ set byte-for-byte; only light/ + dark/ are staged
# (see build-genesis-image.sh).
mkdir -p "$STAGE/usr/share/sevyn/shell/icons/light/hero" "$STAGE/usr/share/sevyn/shell/icons/light/large" "$STAGE/usr/share/sevyn/shell/icons/light/small" "$STAGE/usr/share/sevyn/shell/icons/light/title" "$STAGE/usr/share/sevyn/shell/icons/dark/hero" "$STAGE/usr/share/sevyn/shell/icons/dark/large" "$STAGE/usr/share/sevyn/shell/icons/dark/small" "$STAGE/usr/share/sevyn/shell/icons/dark/title" \
         "$STAGE/usr/share/sevyn/shell/icons/symbols" \
         "$STAGE/usr/share/sevyn/shell/icons/symbols-dark"
cp "$ROOT/shell/icons/symbols/"*.png "$STAGE/usr/share/sevyn/shell/icons/symbols/"
cp "$ROOT/shell/icons/symbols-dark/"*.png "$STAGE/usr/share/sevyn/shell/icons/symbols-dark/"
for m in light dark; do cp "$ROOT/shell/icons/$m/"*.png "$STAGE/usr/share/sevyn/shell/icons/$m/"; for v in hero large small title; do cp "$ROOT/shell/icons/$m/$v/"*.png "$STAGE/usr/share/sevyn/shell/icons/$m/$v/"; done; done
# File/folder icons (Yaru style, v2/shell/icons/build_icons.py):
# staged under a separate dir so the dock e2e's 14-image count
# under icons/ is untouched. The default (violet) folder and the
# two neutral surface variants must exist or the build fails — a
# missing icon would silently fall back to the monogram on the
# desktop and in Files.
for f in folder-violet folder-neutral-ondark folder-neutral-onlight document-violet; do
  if [ ! -f "$ROOT/shell/icons/file-icons/$f.png" ]; then
    echo "error: missing file icon $ROOT/shell/icons/file-icons/$f.png (run v2/shell/icons/build_icons.py)" >&2
    exit 1
  fi
done
mkdir -p "$STAGE/usr/share/sevyn/shell/file-icons"
cp "$ROOT/shell/icons/file-icons/"*.png "$STAGE/usr/share/sevyn/shell/file-icons/"

cp "$BUILD_TMP/pristine/"*.sevyn "$STAGE/usr/share/sevyn/pristine/"
cp "$BUILD_TMP/tokrah-staged/tokrah.hbc" "$STAGE/usr/share/sevyn/tokrah/tokrah.hbc"
cp "$BUILD_TMP/test-bundles/"*.sevyn "$STAGE/usr/share/sevyn/test-bundles/"
cp "$BUILD_TMP/trusted-keys/"*.pub "$STAGE/usr/share/sevyn/trusted-keys/"
cp "$BUILD_TMP/trusted-update-keys/trusted-update-keys.json" "$STAGE/usr/share/sevyn/trusted-update-keys.json"
cp "$OUT/os-version" "$STAGE/usr/share/sevyn/os-version"

# The AI connector (M4.5): the grant + the backend limits files.
# The model backend binaries are staged above; no stub backends
# ship. Backends are plain executables; ids are their filenames.
# (cp -a keeps the +x bit the daemon's scan requires.)
cp -a "$ROOT/ai/backends/"* "$STAGE/usr/share/sevyn/ai/backends/"
cp "$ROOT/ai/grant.json" "$STAGE/usr/share/sevyn/ai/grant.json"
cp "$ROOT/ai/grant-god.json" "$STAGE/usr/share/sevyn/ai/grant-god.json"

# Sevyn Code: the extracted code-server tree, plus the terminal
# default (the integrated terminal spawns `sevyn` with no args, so
# the REPL mode is what it gets). The settings file is the config the
# M4 harness reads back through `sevyn files cat`.
cp -a "$CODE_SERVER_DIR/." "$STAGE/usr/share/sevyn/code-server/"
cat >"$STAGE/root/.local/share/code-server/User/settings.json" <<'EOF'
{
  "terminal.integrated.defaultProfile.linux": "sevyn",
  "terminal.integrated.profiles.linux": {
    "sevyn": { "path": "/usr/local/bin/sevyn" }
  }
}
EOF

# The browser (M5): the trimmed Chromium tree. The chrome binary
# itself came in through the copy-closure above (with its system
# libs); this copies the support files — pak files, icudtl.dat, the
# $ORIGIN libs (libEGL, libGLESv2, libvk_swiftshader — dlopened, so
# ldd never sees them), resources, en-US locale. cp -r, not cp -a:
# the sandbox cannot chown the extracted tree's directories, and
# ownership is irrelevant inside the initramfs.
cp -r "$CHROMIUM_DIR/." "$STAGE/usr/share/sevyn/chromium/"

# TLS + fonts for Chromium. The CA bundle (libnss3 verifies against
# /etc/ssl/certs) and the fontconfig tree (so Chromium finds DejaVu)
# come from the sysroot; libnssckbi.so is the NSS built-in-roots
# module, dlopened by libnss3, so ldd never sees it either.
# libsoftokn3.so is the NSS softoken (the crypto token behind the
# sql: NSS database) — also dlopened by libnss3, also invisible to
# ldd. Without it, NSS init fails with -5925 and Chromium FATAL-aborts
# (SIGABRT) the first time it does any TLS — which is why the CI guest
# (which has internet, so Chromium does background HTTPS fetches)
# crashed while the sandbox guest (no internet, no TLS) never did.
# libsqlite3.so.0 is softokn's SQL backend; libplc4/libplds4/libnspr4
# are already in the closure via chrome's own deps.
# libfreebl3.so / libfreeblpriv3.so are the NSS crypto primitives,
# dlopened by softokn — without them NSS init fails with -8023 even
# though softokn itself loads. libnssdbm3.so is the legacy DBM backend
# (same dlopen class). All three are invisible to ldd.
[ -f "$SYSROOT/etc/ssl/certs/ca-certificates.crt" ] || { echo "error: sysroot has no CA bundle (install ca-certificates)" >&2; exit 1; }
mkdir -p "$STAGE/etc/ssl" "$STAGE/etc/fonts"
cp -r "$SYSROOT/etc/ssl/certs" "$STAGE/etc/ssl/certs"
cp -r "$SYSROOT/etc/fonts/." "$STAGE/etc/fonts/"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libnssckbi.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libnssckbi.so" "$STAGE/usr/lib/x86_64-linux-gnu/libnssckbi.so"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libsoftokn3.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libsoftokn3.so" "$STAGE/usr/lib/x86_64-linux-gnu/libsoftokn3.so"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libsqlite3.so.0" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libsqlite3.so.0" "$STAGE/usr/lib/x86_64-linux-gnu/libsqlite3.so.0"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libfreebl3.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libfreebl3.so" "$STAGE/usr/lib/x86_64-linux-gnu/libfreebl3.so"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libfreeblpriv3.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libfreeblpriv3.so" "$STAGE/usr/lib/x86_64-linux-gnu/libfreeblpriv3.so"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libnssdbm3.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libnssdbm3.so" "$STAGE/usr/lib/x86_64-linux-gnu/libnssdbm3.so"

# DHCP script for busybox udhcpc (M7): on `bound` (and `renew`)
# configure the address + route + resolv.conf from the offer.
# busybox udhcpc passes $interface, $ip, $subnet, $router, $dns
# (space-separated) as environment variables.
cat >"$STAGE/etc/udhcpc.script" <<'UDHCPC_EOF'
#!/bin/busybox sh
case "$1" in
  bound|renew)
    /bin/busybox ifconfig "$interface" "$ip" netmask "$subnet" up
    for r in $router; do /bin/busybox route add default gw "$r" 2>/dev/null; done
    : > /etc/resolv.conf
    for d in $dns; do printf 'nameserver %s\n' "$d" >> /etc/resolv.conf; done
    ;;
  deconfig)
    /bin/busybox ifconfig "$interface" 0.0.0.0
    ;;
esac
UDHCPC_EOF
chmod +x "$STAGE/etc/udhcpc.script"
# localhost resolves via /etc/hosts (files first in nsswitch), never
# over the network — without this, `sevyn net dns localhost` (and any
# loopback client) asks the slirp DNS, which is slow to answer and
# unreachable where the guest has no internet.
printf '127.0.0.1 localhost\n::1 localhost\n' >"$STAGE/etc/hosts"

# Data Weston and its stack load with dlopen / by path (not via ldd).
for d in \
  "usr/lib/x86_64-linux-gnu/weston" \
  "usr/lib/x86_64-linux-gnu/gbm" \
  "usr/lib/x86_64-linux-gnu/dri" \
  "usr/lib/udev/rules.d" \
  "usr/share/weston" \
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
for d in "$SYSROOT"/usr/lib/x86_64-linux-gnu/libweston-*; do
  if [ -d "$d" ]; then
    rel="usr/lib/x86_64-linux-gnu/$(basename "$d")"
    mkdir -p "$STAGE/usr/lib/x86_64-linux-gnu"
    cp -a "$d" "$STAGE/$rel"
  fi
done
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

# M7: the 7 QEMU modules stay, plus the real-hardware drivers for
# the GF65 Thin 9SD (stage-modules.py resolves each module's dep
# closure via modinfo, so snd-hda-intel pulls snd-hda-core/snd-pcm/
# snd, i915 pulls drm/drm_kms_helper/i2c-algo-bit, iwlwifi pulls
# cfg80211, iwlmvm pulls mac80211, nvme pulls nvme-core).
# M9: nls_iso8859-1 + nls_utf8 — vfat is built into the kernel
# (CONFIG_VFAT_FS=y) so there is no vfat.ko to stage, but the FAT
# driver needs the NLS charset modules at mount time (its default
# iocharset is iso8859-1); without them the ESP mount fails with
# EINVAL ("FAT-fs: IO charset iso8859-1 not found") and the
# in-place update cannot sync the ESP.
python3 "$ROOT/image/stage-modules.py" "$SYSROOT" "$kernel_version" "$STAGE" \
  virtio-gpu usbhid hid-generic xhci-pci virtio-blk virtio-net ext4 \
  i915 iwlwifi iwlmvm mac80211 cfg80211 nvme alx \
  snd-hda-intel snd-hda-codec-realtek snd-hda-codec-generic snd-hda-codec-hdmi \
  i2c-hid-acpi i2c-hid hid-multitouch intel-lpss-pci \
  nls_iso8859-1 nls_utf8

# M7: firmware for the real hardware (stage-firmware.py decompresses
# the sysroot's .zst firmware into the stage). iwlwifi firmware is
# REQUIRED (wifi does not work without its .ucode — the build fails
# if it is missing); i915 GuC/HuC/DMC is optional for modesetting
# (warn, don't fail).
python3 "$ROOT/image/stage-firmware.py" "$SYSROOT" "$STAGE" \
  || { echo "error: firmware staging failed" >&2; exit 1; }

mkdir -p "$STAGE/etc/ld.so.conf.d"
cp -a "$SYSROOT/etc/ld.so.conf" "$STAGE/etc/" 2>/dev/null || true
cp -a "$SYSROOT/etc/ld.so.conf.d/"*.conf "$STAGE/etc/ld.so.conf.d/" 2>/dev/null || true
ldconfig -r "$STAGE" 2>/dev/null || echo "warning: ldconfig -r failed (continuing)" >&2

cp "$ROOT/image/weston.ini" "$STAGE/etc/xdg/weston/weston.ini"

cat >"$STAGE/init" <<'EOF'
#!/bin/busybox sh
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
/bin/busybox mount -t devtmpfs devtmpfs /dev
/bin/busybox mount -t tmpfs tmpfs /run
mkdir -p /run /tmp
# wpa_cli's compiled-in default ctrl path is /var/run/wpa_supplicant
# while the daemon creates its socket at /run/wpa_supplicant — link
# the two so a bare wpa_cli/iw invocation (no -p) finds the socket
# too. sevyn.c passes -p explicitly; this is belt-and-braces.
/bin/busybox ln -s /run /var/run 2>/dev/null || true
# Chromium uses /dev/shm for shared memory (even with
# --disable-dev-shm-usage the renderer maps small shm files).
mkdir -p /dev/shm
/bin/busybox mount -t tmpfs -o size=256M tmpfs /dev/shm 2>/dev/null || echo "M5 init: /dev/shm mount failed"
echo "SevynOS v2 - M9 image (compositor + RN shell + app runtime + system updates + system apps + Sevyn Code + AI connector + connectivity + Chromium browser + bare-metal boot + desktop polish)"
export PATH=/usr/local/bin:/usr/bin:/bin:/sbin:/usr/sbin:/usr/local/sbin
# ^ GF65 wifi fix: /usr/sbin was missing, so the update daemon's
# bare-name wpa_supplicant/wpa_cli spawns failed ENOENT and Wi-Fi
# scan errored "cannot start wpa_supplicant". The daemon now also
# uses absolute paths (v2/update/sevyn.c); this keeps every other
# /usr/sbin tool (iw, seatd) findable too. A build-time guard below
# fails the image if this line ever loses /usr/sbin again.
export XDG_RUNTIME_DIR=/run
export WAYLAND_DISPLAY=wayland-0
# Clean poweroff/reboot: statusd signals init (SIGTERM) with the
# requested action in /run/sevyn-power-action. The trap stops the
# daemons, syncs, unmounts /data, then powers off or reboots for
# real — the old statusd POWEROFF did none of that (sync + reboot
# only, filesystems left dirty). The marker file is what statusd
# waits for; without it statusd falls back to its legacy direct
# reboot after ~5 s (older images have no trap).
sevyn_power_teardown() {
  ACTION=$(cat /run/sevyn-power-action 2>/dev/null || echo poweroff)
  echo "SEVYNOS power: $ACTION requested — clean teardown starting"
  echo "$ACTION" > /run/sevyn-power-teardown
  # Stop every daemon by process name (comm, 15-char cap — every
  # name below fits). node is code-server + the mock API.
  for name in sevyn-updated sevyn-statusd sevyn-appd sevyn-aid sevyn-rn-host weston seatd systemd-udevd wpa_supplicant node; do
    for d in /proc/[0-9]*; do
      [ "$(cat "$d/comm" 2>/dev/null)" = "$name" ] || continue
      kill "${d#/proc/}" 2>/dev/null
    done
  done
  sleep 1
  # SIGKILL anything still alive, so a wedged daemon cannot hold
  # /data open past the unmount.
  for name in sevyn-updated sevyn-statusd sevyn-appd sevyn-aid sevyn-rn-host weston seatd systemd-udevd wpa_supplicant node; do
    for d in /proc/[0-9]*; do
      [ "$(cat "$d/comm" 2>/dev/null)" = "$name" ] || continue
      kill -9 "${d#/proc/}" 2>/dev/null
    done
  done
  sync
  if /bin/busybox umount /data 2>/dev/null; then
    echo "SEVYNOS power: /data unmounted"
  elif /bin/busybox umount -l /data 2>/dev/null; then
    echo "SEVYNOS power: /data lazy-unmounted"
  else
    echo "SEVYNOS power: /data unmount failed (continuing)"
  fi
  sync
  echo "SEVYNOS power: clean teardown done — $ACTION"
  case "$ACTION" in
    reboot) exec /bin/busybox reboot -f ;;
    *) exec /bin/busybox poweroff -f ;;
  esac
}
trap sevyn_power_teardown TERM
echo "M4 init: modules start @ $(cut -d" " -f1 /proc/uptime)s"
for mod in $(cat "/lib/modules/$(uname -r)/sevyn-modules.txt" 2>/dev/null); do
  /bin/busybox insmod "$mod" || echo "M4 init: insmod $mod failed"
done
echo "M4 init: modules done @ $(cut -d" " -f1 /proc/uptime)s"
# The check asserts the real-hardware drivers loaded (i915, iwlwifi,
# nvme) from this line — /proc/modules lists loadable modules only,
# so built-ins (virtio-net etc.) never appear here.
echo "M7 init: loaded modules: $(cut -d' ' -f1 /proc/modules 2>/dev/null | tr '\n' ' ')"
ls /dev/dri/ 2>/dev/null || echo "M4 init: no /dev/dri (virtio-gpu module missing?)"
# A/B slots live on the persistent data disk (ext4, LABEL=SEVYN_DATA).
# udevd starts here — before the mount — because the /dev/disk/by-label
# symlink it creates is how the disk is found on bare metal, where the
# device name varies by bus (NVMe p2, USB sdX2). /dev/vda is tried
# first for backwards compat with the M6 data disk (no partition
# table, no label). No disk is fine on a first boot without one (the
# updater degrades to STATUS-only); the image still boots.
SLOT=""
for a in $(cat /proc/cmdline); do case "$a" in sevyn.slot=*) SLOT=${a#sevyn.slot=};; esac; done
# Sevyn ID mock (m-onboarding ID walk, check-only): sevyn.idissuer=
# <url> on the kernel cmdline points the `sevyn id` verbs at a mock
# IdP instead of https://auth.sevynid.com (the SEVYN_ID_ISSUER env
# override). Same block as build-genesis-image.sh — the two image
# scripts are forks, and the check boots THIS image, so the flag
# must be honoured here, not only in the genesis init. The check
# passes it only on the ID-walk boots — a production boot never
# carries it, so a user device can never accidentally hit the mock.
for a in $(cat /proc/cmdline); do
  case "$a" in
    sevyn.idissuer=*)
      if [ -n "${a#sevyn.idissuer=}" ]; then export SEVYN_ID_ISSUER="${a#sevyn.idissuer=}"; fi
      ;;
  esac
done
VERSION=$(cat /usr/share/sevyn/os-version 2>/dev/null || echo unknown)
echo "M4 init: boot slot=${SLOT:-?} version=$VERSION"
# M9 ESP-sync proof: a test feed's marker initramfs carries
# /m9-esp-marker; print it to the console (serial) so the harness
# can prove the NEW initramfs booted (the Terminal's `files cat`
# output never reaches the serial log — it renders to the screen).
if [ -f /m9-esp-marker ]; then cat /m9-esp-marker; fi
/usr/lib/systemd/systemd-udevd &
echo "M7 init: udevd started @ $(cut -d" " -f1 /proc/uptime)s"
# Wait for udevd itself to be ready before triggering: on a loaded
# runner udevd's cold start can exceed the poll below, and a trigger
# fired before the daemon is listening is lost — the by-label symlink
# is never created and the boot continues permanently without /data.
i=0
while [ "$i" -lt 100 ] && ! /usr/bin/udevadm control --ping 2>/dev/null; do
  sleep 0.1
  i=$((i + 1))
done
/usr/bin/udevadm trigger --action=add --subsystem-match=block 2>/dev/null || echo "M7 init: block trigger failed"
# Wait for the block-event queue to drain so /dev/disk/by-label/*
# exists before the poll below; the poll stays as a fallback.
/usr/bin/udevadm settle --timeout=30 2>/dev/null || echo "M7 init: udev settle timed out (polling anyway)"
DATA_DEV=""
i=0
while [ -z "$DATA_DEV" ] && [ "$i" -lt 100 ]; do
  if [ -e /dev/vda ]; then DATA_DEV=/dev/vda; break; fi
  if [ -e /dev/disk/by-label/SEVYN_DATA ]; then DATA_DEV=/dev/disk/by-label/SEVYN_DATA; break; fi
  sleep 0.1
  i=$((i + 1))
done
if [ -n "$DATA_DEV" ]; then
  /bin/busybox mount -t ext4 "$DATA_DEV" /data 2>/dev/null && echo "M7 init: data disk mounted ($DATA_DEV)" || echo "M7 init: data disk mount failed ($DATA_DEV, continuing without it)"
else
  echo "M7 init: no data disk (no /dev/vda, no SEVYN_DATA label)"
fi
# Wi-Fi (M9): start wpa_supplicant when a wireless interface
# exists, so a saved network associates and the DHCP loop below can
# lease on it. The config lives on the data partition
# (/data/wifi/wpa_supplicant.conf, 0600); without a saved network
# the supplicant idles and the loop falls through to ethernet.
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  case "$iface" in wlan*|wlp*)
    mkdir -p /data/wifi /run/wpa_supplicant
    if [ ! -f /data/wifi/wpa_supplicant.conf ]; then
      printf 'ctrl_interface=/run/wpa_supplicant\nupdate_config=1\n' > /data/wifi/wpa_supplicant.conf
      chmod 0600 /data/wifi/wpa_supplicant.conf
    fi
    # wpa_supplicant's stderr is NOT swallowed: a daemon-side failure
    # must land on the console instead of masquerading as "no hardware"
    # (the 2>/dev/null here used to hide exactly that).
    /usr/sbin/wpa_supplicant -B -i "$iface" -c /data/wifi/wpa_supplicant.conf -Dnl80211 && echo "M9 init: wpa_supplicant started on $iface" || echo "M9 init: wpa_supplicant failed on $iface (continuing)"
    ;;
  esac
done
# Network for the updater + the browser: DHCP (M7). udhcpc runs on
# the first non-lo interface that gets a lease — ethernet-named
# interfaces first (eth0 in QEMU, enp* on the GF65's wired LAN),
# wifi last (an unassociated wifi interface never answers DHCP),
# anything else after that. In QEMU slirp's DHCP serves the same
# 10.0.2.15 the old static config used, so the QEMU path is
# unchanged. If no interface gets a lease the staged resolv.conf
# (slirp DNS) stays as the fallback and the boot continues without
# a network (the updater degrades). Loopback first: code-server
# serves on 127.0.0.1 and the serving checks connect to it — without
# `lo` up, 127.0.0.1 is unreachable even though the server is
# listening (the M4 local-run failure mode).
/bin/busybox ifconfig lo 127.0.0.1 up 2>/dev/null && echo "M4 init: lo up" || echo "M4 init: lo up failed (code-server checks will fail)"
IFACES=""
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  case "$iface" in eth*|enp*|eno*|enx*) IFACES="$IFACES $iface";; esac
done
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  case "$iface" in wlan*|wlp*) IFACES="$IFACES $iface";; esac
done
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  case "$iface" in eth*|enp*|eno*|enx*|wlan*|wlp*) ;; *) IFACES="$IFACES $iface";; esac
done
DHCP_OK=""
for iface in $IFACES; do
  if /bin/busybox udhcpc -i "$iface" -s /etc/udhcpc.script -q -t 3 -T 2 -n >/tmp/udhcpc.log 2>&1; then
    # The leased address is not on the console anywhere else (`sevyn
    # net status` prints it to the Terminal window, not the serial
    # log), so echo it here — the check asserts it, and a human
    # reading the boot log on the GF65 sees the address.
    DHCP_ADDR=$(/bin/busybox ifconfig "$iface" 2>/dev/null | sed -n 's/.*inet addr:\([0-9.]*\).*/\1/p')
    echo "M7 init: DHCP lease on $iface (${DHCP_ADDR:-unknown})"
    DHCP_OK="$iface"
    break
  fi
done
[ -n "$DHCP_OK" ] || echo "M7 init: no DHCP lease (continuing without a network)"
# Update daemon first among the services: it records the boot attempt
# for the booted slot before Weston or the shell can fail, and marks
# the slot good once the shell reaches READY.
# (The update URL comes from the kernel cmdline sevyn.update_url= when
# set; otherwise the daemon uses its config file / the nightly feed.)
/usr/local/bin/sevyn-updated &
# udevd started before the data-disk mount (M7); it stays running.
# The event2 wait + trigger + settle below still run here.
echo "M7 init: udevd running @ $(cut -d" " -f1 /proc/uptime)s"
i=0
while [ ! -e /dev/input/event2 ] && [ "$i" -lt 200 ]; do sleep 0.1; i=$((i + 1)); done
echo "M4 init: event2 seen @ $(cut -d" " -f1 /proc/uptime)s"
/usr/bin/udevadm trigger --action=add 2>/dev/null || echo "M4 init: udevadm trigger failed"
echo "M4 init: trigger done @ $(cut -d" " -f1 /proc/uptime)s"
/usr/bin/udevadm settle --timeout=10 2>/dev/null || echo "M4 init: udevadm settle timed out"
echo "M4 init: settle done @ $(cut -d" " -f1 /proc/uptime)s"
ls -la /dev/input/ 2>/dev/null || echo "M4 init: no /dev/input (no input devices?)"
# Status service first: the shell subscribes to it.
/usr/local/bin/sevyn-statusd &
# audiod (native audio service): owns /run/sevyn-audio.sock; the host
# media adapter speaks its line protocol (MIXERVOLUME drives the
# hardware Master — the one system volume). Starts after statusd so
# the shell's boot sync (statusd volume -> hardware Master) can
# reach it while the shell comes up. Started with NO redirect, so
# its stderr lands on the console: the m9 check asserts audiod's
# mixer lines in the serial log (the volume round-trip proof) — the
# /data/logs redirect the M13 image uses would hide them from it.
# The udev trigger + settle above already ran, so the HDA module
# for the boot's intel-hda device is loaded before the probe.
/usr/local/bin/sevyn-audiod &
echo "audiod started @ $(cut -d" " -f1 /proc/uptime)s"
# Tell statusd the link state (M5): `net announce` reads eth0's
# operstate and SETs wifi on/off, so the shell's tray shows Wi-Fi
# when the link is up. It runs AFTER statusd starts — the earlier
# position (before the daemons) could not reach statusd at all, so
# the SET was lost and the tray stayed on the "unknown" default. A
# failure here does NOT fail the boot — the M5 check asserts
# `sevyn net status` separately.
sleep 1
WIFI=$(/usr/local/bin/sevyn net announce 2>/dev/null || echo "wifi: off")
echo "M5 init: $WIFI"
# App daemon next: seeds the registry from pristine on first boot and
# owns /run/sevyn-apps.sock. The shell connects to it for its dock
# list and launches; the harness drives it over /dev/ttyS2.
/usr/local/bin/sevyn-appd &
# AI daemon (M4.5): owns /run/sevyn-ai.sock. Starts after appd +
# statusd so its first ASK can reach both. The harness drives it over
# /dev/ttyS4; the Terminal and Settings drive it through `sevyn ai`.
/usr/local/bin/sevyn-aid &
# Sevyn Code (M4): code-server serves the IDE on 127.0.0.1:8080
# (localhost only — the browser that paints it arrives in M5). It
# needs HOME for its user-data dir (the staged settings file lives
# under /root/.local/share/code-server). --auth none: the IDE is local
# only; auth arrives with the browser milestone. The pid file is what
# `sevyn code status` reads for "running".
export HOME=/root
/usr/share/sevyn/code-server/bin/code-server --auth none --disable-telemetry --disable-update-check --bind-addr 127.0.0.1:8080 >/tmp/code-server.log 2>&1 &
echo $! > /run/code-server.pid
# Seat daemon: Weston (as root) opens DRM + input devices through it.
/usr/sbin/seatd &
echo "M4 init: starting weston @ $(cut -d" " -f1 /proc/uptime)s"
# --socket=wayland-0 is REQUIRED, not cosmetic: without --socket Weston
# ignores WAYLAND_DISPLAY and picks the first free wayland-N name starting
# at wayland-1, so the socket would land at /run/wayland-1 while this init
# and the shell host both wait on /run/wayland-0 (the M1 failure mode).
/usr/bin/weston --backend=drm-backend.so --renderer=pixman --socket=wayland-0 \
  --config=/etc/xdg/weston/weston.ini --log=/tmp/weston.log &
i=0
while [ ! -S /run/wayland-0 ] && [ "$i" -lt 1800 ]; do sleep 0.1; i=$((i + 1)); done
if [ ! -S /run/wayland-0 ]; then
  echo "M4 init: Wayland socket never appeared; weston log:"
  cat /tmp/weston.log 2>/dev/null || echo "(no weston log)"
  exec /bin/busybox poweroff -f
fi
# The shell host: Hermes + Yoga + Wayland + CPU raster. Its logLine
# writes to /dev/console (the serial the harness reads) AND stderr, so
# stderr is captured to a file for the READY wait while the serial keeps
# the live stream (LAUNCH lines, errors).
/usr/local/bin/sevyn-rn-host 2>/tmp/sevyn-host.log &
HOST_PID=$!
# If the host dies, dump weston + host logs to the console (the serial
# the harness captures) so a blank screen is diagnosable from the
# artifacts instead of a silent exit: libwayland prints the protocol
# error to the host's stderr, Weston prints its side to weston.log.
(while kill -0 "$HOST_PID" 2>/dev/null; do sleep 0.5; done
 echo "--- sevyn-host died; weston.log ---"
 cat /tmp/weston.log 2>/dev/null || echo "(no weston log)"
 echo "--- sevyn-host.log ---"
 cat /tmp/sevyn-host.log 2>/dev/null || echo "(no host log)") > /dev/console 2>&1 &
# Wait for the shell to mount (the host logs SEVYNOS_M2_READY after the
# bundle evaluates). Exit the wait early if the host process died: a dead
# shell can never become ready, and powering off promptly lets the
# bootloader fall back to the good slot instead of burning the full
# 60 s wait on a broken image.
i=0
while ! grep -q "SEVYNOS_M2_READY" /tmp/sevyn-host.log 2>/dev/null && kill -0 "$HOST_PID" 2>/dev/null && [ "$i" -lt 600 ]; do
  sleep 0.1
  i=$((i + 1))
done
if ! grep -q "SEVYNOS_M2_READY" /tmp/sevyn-host.log 2>/dev/null; then
  echo "M4 init: shell host never became ready; host log:"
  cat /tmp/sevyn-host.log 2>/dev/null || echo "(no host log)"
  exec /bin/busybox poweroff -f
fi
echo "SEVYNOS_M2_READY"
# Sevyn Code must be serving before the harness starts driving the
# Terminal: give it up to 120 s to answer on its port. code-server is
# a 457 MB Node app and under TCG load its startup can exceed 10 s,
# which used to leave CODE_OK=0 on slow boots. A longer wait is not
# enough on its own: under load code-server can die during startup
# (it logs "error timed out" ~11 s after writing its config and never
# serves), so a failed attempt relaunches it, up to 3 launches; a
# relaunch after Weston + the shell are up runs under less startup
# load. A failure here does NOT fail the boot -- the M4 check asserts
# code status separately, with the server log as the diagnostic.
CODE_OK=0
attempt=1
while [ "$attempt" -le 3 ] && [ "$CODE_OK" = "0" ]; do
  i=0
  while [ "$i" -lt 1200 ]; do
    if wget -qO- http://127.0.0.1:8080/ 2>/dev/null | grep -q codeServerVersion; then CODE_OK=1; break; fi
    sleep 0.1
    i=$((i + 1))
  done
  if [ "$CODE_OK" = "0" ] && [ "$attempt" -lt 3 ]; then
    echo "M4 init: code-server attempt $attempt did not serve; relaunching"
    if [ -f /run/code-server.pid ]; then kill "$(cat /run/code-server.pid)" 2>/dev/null || true; fi
    sleep 1
    /usr/share/sevyn/code-server/bin/code-server --auth none --disable-telemetry --disable-update-check --bind-addr 127.0.0.1:8080 >>/tmp/code-server.log 2>&1 &
    echo $! > /run/code-server.pid
  fi
  attempt=$((attempt + 1))
done
if [ "$CODE_OK" = "1" ]; then echo "M4 init: code-server serving"; else echo "M4 init: code-server NOT serving (see /tmp/code-server.log)"; echo "--- code-server.log ---"; cat /tmp/code-server.log 2>/dev/null || echo "(no code-server log)"; echo "--- end code-server.log ---"; fi
echo "SEVYNOS_M4_READY"
echo "SEVYNOS_M4_SLOT ${SLOT:-?} VERSION $VERSION"
# The AI daemon must answer before the harness starts driving it:
# give it up to 10 s to answer `sevyn ai status` on its socket. A
# failure here does NOT fail the boot — the M4.5 check asserts the
# AID READY line + this probe separately, with the aid log as the
# diagnostic (the daemon logs to the console + stderr).
AID_OK=0
i=0
while [ "$i" -lt 100 ]; do
  if /usr/local/bin/sevyn ai status >/dev/null 2>&1; then AID_OK=1; break; fi
  sleep 0.1
  i=$((i + 1))
done
if [ "$AID_OK" = "1" ]; then echo "M4.5 init: AI daemon ready"; else echo "M4.5 init: AI daemon NOT ready"; fi
echo "SEVYNOS_M4_5_READY"
# Connectivity + Chromium must answer before the harness starts
# driving the browser: `sevyn net status` reads the link, and
# `sevyn browser status` must report Chromium down (it only starts
# on demand via `browser open`) without erroring. A failure here does
# NOT fail the boot — the M5 check asserts net + browser status
# separately, with the console as the diagnostic.
NET_IF=$(/usr/local/bin/sevyn net status 2>/dev/null | grep '^interface:' || echo "interface: unknown")
echo "M5 init: $NET_IF"
echo "SEVYNOS_M5_READY"
# Stay alive; the harness powers us off via the status daemon. The
# sleep is 1 s, not 3600 s: a trapped SIGTERM only runs once the
# foreground sleep returns, so a long sleep would defer the power
# teardown up to an hour.
while true; do sleep 1; done
EOF
chmod +x "$STAGE/init"

# GF65 wifi fix (CI guard): the staged init's PATH must contain
# /usr/sbin — without it the update daemon can never spawn
# wpa_supplicant/wpa_cli and Wi-Fi scan fails on hardware. QEMU has
# no wlan, so no harness can catch this at runtime; fail the build
# here instead.
if ! grep -q '^export PATH=.*:/usr/sbin' "$STAGE/init"; then
  echo "error: staged init PATH lacks /usr/sbin (Wi-Fi would fail on hardware)" >&2
  exit 1
fi

(cd "$STAGE" && find . | cpio -o -H newc 2>/dev/null | gzip -9 >"$OUT/initramfs.cpio.gz")

# M7: the GPT USB-boot disk image (ESP + data partition) — built
# rootless by make-disk-image.py from the kernel + initramfs just
# produced. make-data-disk.py builds the data partition's ext4
# (A/B slots + slot-state) inside it.
# Onboarding skip (test images only): UEFI boots carry no -append,
# so the flag cannot come from the kernel cmdline here — seed
# /data/settings.json with onboardingCompleted=1 via --seed-dir.
# The nightly build-genesis-image.sh deliberately passes no
# --seed-dir, so production images are never seeded.
python3 "$ROOT/image/make-disk-image.py" \
  --kernel "$OUT/vmlinuz" \
  --initramfs "$OUT/initramfs.cpio.gz" \
  --version "$os_version" \
  --make-data-disk "$ROOT/image/make-data-disk.py" \
  --sysroot "$SYSROOT" \
  --seed-dir "$ROOT/image/test-seed" \
  --out "$OUT/sevynos.img" \
  || { echo "error: disk image build failed" >&2; exit 1; }

echo "Built M9 image in $OUT (kernel $kernel_version, OS version $os_version)"
ls -l "$OUT"
