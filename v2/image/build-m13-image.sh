#!/bin/sh
# Build the SevynOS v2 M13 image: everything in the M12 image, plus
# the Chromium browser embed (Kevon, 2026-11-14: "Start the browser
# now" — native Chromium embed, Edge model: Chromium engine +
# SevynOS's own UI; 60 fps is the gate, the GF65 is the proof QEMU
# cannot give).
#
# M13 changes over M12:
# - Chromium becomes a chromeless app-mode content window paired with
#   the Browser app window: the Browser app (tabs + address bar) is
#   the only chrome; Chromium itself runs --app=<url> with no browser
#   UI. Stage 5: no --window-size is passed any more — the
#   compositor configures Chromium's size on first map, and the
#   Browser host adopts it into the content rect (0, 148, W, H-148)
#   through the Genesis bridge. The content window sits beside the
#   Browser window under Weston, not inside it — true in-window
#   embedding needs the Genesis compositor (see BROWSER_PLAN.md).
# - `sevyn browser` launch tries the GPU first and falls back to
#   software rendering when the GPU path cannot start, so a GPU
#   failure can never leave the browser dead (the M13 check proves
#   the fallback boot renders a page).
# - Chromium lifecycle is pidfile/state-file driven: `sevyn browser
#   quit` stops Chromium and removes the state, and `browser status`
#   reports a `gpu:` line (gpu vs software) alongside running/CDP.
# - m13-check (forked from m5-check) proves the embed end to end in
#   QEMU: browser status + CDP, a real page rendering, address-bar
#   typing, in-page click navigation, tab switching, the chromeless
#   heuristic, close killing Chromium, the m12 regression, and a
#   clean poweroff.
# - No new host .cc file and no new compile step: the launch /
#   fallback / lifecycle changes live in v2/update/sevyn.c (compiled
#   by the existing `sevyn` gcc line below) and the chrome lives in
#   v2/apps/src/Browser.tsx. The Chromium snapshot pin is unchanged
#   (1738523 = 159.0.8150.0), as are the staging, weston.ini, and the
#   Genesis GPU present path.
#
# - Sample media on the data partition: the 7 test WAVs (generated
#   at build time by v2/audio/gen-test-media.py) land at the /data
#   root and the 7 sample JPEGs (v2/image/sample-media/photos) land
#   in /data/photos, so a fresh install has something for Music and
#   the Camera gallery to play and view. Seeded by
#   make-data-disk.py --seed-dir; existing installs are untouched
#   (the updater only manages slots, never user files in /data).
#
# M12 changes over M11:
# - Genesis: Weston runs its GL renderer (was --renderer=pixman) with
#   a pixman fallback in init if the GL renderer cannot start, and
#   the RN host presents through EGL/GLES2 (genesis-presenter.cc)
#   instead of CPU-rasterizing into SHM buffers. Any EGL failure
#   falls back to the CPU painter, so a GPU failure can never brick
#   the desktop. sevyn.genesis=0 on the kernel cmdline forces the
#   CPU path (the fallback boot the M12 check proves).
# - Mesa staging: the EGL platform plugin (libEGL_mesa.so.0, dlopened
#   by libEGL) is copied explicitly and required; the DRI drivers +
#   libgbm copies from M11 stay (iris on the GF65, virtio_gpu for
#   dumb scanout). The DRI drivers link libgallium-*.so from the lib
#   dir (not dri/), which the copy-closure misses — stage it
#   explicitly or Mesa's loader cannot open any driver. libgallium
#   in turn links libLLVM.so.20.1 (+ libffi/libedit/libzstd/libxml2/
#   libicu*...), also missed — instead of staging one .so per
#   failure, an ldd pass over every staged Mesa lib closes the whole
#   dependency set at build time and fails loudly on anything
#   unresolved. CPU-only: the init forces llvmpipe with
#   LIBGL_ALWAYS_SOFTWARE, so swrast_dri.so is required at build
#   time — the virgl route is dead in CI (egl-headless needs a host
#   DRM render node runners don't have).
# - Host compile: genesis-presenter.cc joins sevyn-rn-host with
#   -DSEVYN_HAVE_EGL=1 (fails loudly without libegl-dev/libgles-dev).
#
# M11 changes over M9:
# - Dual-boot installer: `sevyn install` (probe/plan/install/status)
#   in v2/update/sevyn.c + the Installer system app. Installs into
#   free space or replaces an old SevynOS install, creates its OWN
#   SevynOS ESP (the Windows ESP is too small for kernel +
#   initramfs), writes a GRUB menu with SevynOS + Windows 11
#   (chainloads the Windows Boot Manager), registers the UEFI boot
#   entry with efibootmgr (best-effort; the fallback BOOTX64.EFI
#   still boots). The installer NEVER wipes a disk by default,
#   NEVER touches a Windows partition's bytes (edge-hashed before
#   and after), NEVER installs onto the boot disk, and needs an
#   explicit --yes after the plan is shown.
# - Installer tooling staged in the live image: sgdisk, mkfs.vfat,
#   mkfs.ext4, blkid, efibootmgr, mtools (mcopy/mdir/mmd), debugfs,
#   plus the bootloader files under /usr/share/sevyn/install/
#   (shim, GRUB, MokManager, fbx64, BOOTX64.CSV, GRUB modules,
#   unicode.pf2) — the installer stages them onto the new ESP.
# - Updater (M11): the SevynOS ESP is found by its filesystem label
#   (SEVYNESP) instead of assuming partition 1 (on dual-boot the
#   Windows ESP is p1); the ESP sync preserves a Windows 11 GRUB
#   entry verbatim and pins sevyn.data=PARTUUID=... on the SevynOS
#   entries.
# - Init: honors sevyn.data=<dev|PARTUUID=uuid> from the kernel
#   cmdline (tried first, before /dev/vda and the SEVYN_DATA label
#   lookup) — the installed GRUB entry carries it so init mounts
#   the right data partition when another SevynOS install's
#   SEVYN_DATA label is also present. Also the wifi PATH fix: init's
#   PATH gains /usr/sbin (the GF65 "cannot start wpa_supplicant"
#   bug — the daemon spawns wpa_supplicant by bare name).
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
# Tokrah is TEMPORARILY OUT of the build (Kevon, 2026-11-25 — to cut
# CI time while SevynOS and Tokrah move in parallel; it comes back
# when Hermes + Yoga are fine-tuned and the RN libraries are built).
# v2/tokrah/ stays in the tree, dormant; re-inclusion restores the
# Metro bundle + Hermes compile + pristine staging + mock API staging
# (the "Tokrah (M6)" section below) and the check steps that drive it.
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

if [ "$SYSROOT" != "/" ]; then
  PATH="$SYSROOT/usr/bin:$SYSROOT/bin:$SYSROOT/usr/sbin:$SYSROOT/sbin:$PATH"
  export PATH
fi

if [ -n "${SEVYN_V2_KERNEL:-}" ]; then
  kernel="$SEVYN_V2_KERNEL"
else
  # Pick the newest *-generic kernel explicitly: the workflow installs
  # linux-modules-extra only for the generic kernel, and cloud kernels
  # (azure, aws, ...) omit the desktop drivers stage-modules.py needs
  # (snd-hda-intel). An exclusion list keeps growing — a generic-only
  # match cannot pick a cloud kernel. (The nightly failed 2026-11-24
  # on an AWS kernel the old azure-only exclusion let through.)
  kernel="$(find /boot -maxdepth 1 -type f -name 'vmlinuz-*-generic' -readable 2>/dev/null | sort -V | tail -n 1 || true)"
fi
if [ -z "$kernel" ]; then
  echo "error: no readable kernel found in /boot (install linux-image-generic; sudo may be needed to read it)" >&2
  exit 1
fi
kernel_version="$(basename "$kernel" | sed 's/^vmlinuz-//')"

# Rust (Phase 2, relay agent): the relay is the first Rust binary
# built into an image. build-deps.sh installs rustup into the
# RUNNER's home ($HOME/.cargo), but this script runs under sudo,
# where $HOME is /root and cargo is not on PATH — so resolve cargo
# from the invoking user's home and put it on PATH here. A missing
# toolchain fails loudly now, never as a silent relay-less image
# later (the tools loop below then also sees `cargo`).
CARGO_BIN="$(command -v cargo 2>/dev/null || true)"
if [ -z "$CARGO_BIN" ] && [ -n "${SUDO_USER:-}" ]; then
  _sudo_home="$(getent passwd "$SUDO_USER" 2>/dev/null | cut -d: -f6 || true)"
  [ -z "$_sudo_home" ] && _sudo_home="/home/$SUDO_USER"
  [ -x "$_sudo_home/.cargo/bin/cargo" ] && CARGO_BIN="$_sudo_home/.cargo/bin/cargo"
fi
if [ -z "$CARGO_BIN" ] && [ -x "$HOME/.cargo/bin/cargo" ]; then
  CARGO_BIN="$HOME/.cargo/bin/cargo"
fi
[ -n "$CARGO_BIN" ] || { echo "error: cargo not found (run v2/rn/host/build-deps.sh as the runner user first — it installs rustup 1.100.0 into the runner's \$HOME/.cargo)" >&2; exit 1; }
PATH="$(dirname "$CARGO_BIN"):$PATH"
export PATH
# Under sudo rustup also loses its toolchain: it looks in
# $HOME/.rustup (i.e. /root/.rustup — no default there), so point it
# at the invoking user's rustup home, where build-deps.sh installed
# 1.100.0. Only when that dir exists — a system cargo install has no
# rustup home and must not be disturbed.
_cargo_home="$(dirname "$(dirname "$CARGO_BIN")")"
_rustup_home="$(dirname "$_cargo_home")/.rustup"
[ -d "$_rustup_home" ] && export RUSTUP_HOME="$_rustup_home"

for tool in busybox cpio curl gcc g++ pkg-config wayland-scanner python3 zstd modinfo cmake node npm openssl unzip strip sgdisk mkfs.vfat mcopy mdir mmd mkfs.ext4 debugfs blkid efibootmgr cargo nasm; do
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
# M11: the bootloader files the installer stages onto the new ESP
# (same paths as make-disk-image.py).
for f in "$SYSROOT/usr/lib/shim/shimx64.efi.signed.latest" \
         "$SYSROOT/usr/lib/grub/x86_64-efi-signed/grubx64.efi.signed" \
         "$SYSROOT/usr/lib/shim/mmx64.efi" \
         "$SYSROOT/usr/lib/shim/fbx64.efi" \
         "$SYSROOT/usr/lib/shim/BOOTX64.CSV" \
         "$SYSROOT/usr/share/grub/unicode.pf2"; do
  if [ ! -f "$f" ]; then
    echo "error: missing $f (install shim-signed + grub-efi-amd64-signed)" >&2
    exit 1
  fi
done
[ -d "$SYSROOT/usr/lib/grub/x86_64-efi" ] || {
  echo "error: missing $SYSROOT/usr/lib/grub/x86_64-efi (install grub-efi-amd64)" >&2
  exit 1
}
for f in "$SYSROOT/usr/bin/weston" "$SYSROOT/usr/sbin/seatd" \
         "$SYSROOT/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml" \
         "$SYSROOT/usr/share/wayland-protocols/stable/presentation-time/presentation-time.xml"; do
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
[ -x "$PREFIX/bin/hermesc" ] || { echo "error: $PREFIX/bin/hermesc missing" >&2; exit 1; }
[ -f "$PREFIX/lib/libyogacore.a" ] || { echo "error: libyogacore.a missing" >&2; exit 1; }

# --- compile the SevynOS programs -----------------------------------------
# (The RN host's Wayland protocols + compile are in v2/rn/host/build-host.sh,
# shared with the quality.yml host-compile gate — see below.)

gcc -O2 -Wall -o "$BUILD_TMP/sevyn-statusd" "$ROOT/services/statusd.c"
gcc -O2 -Wall -o "$BUILD_TMP/sevyn-status-client" "$ROOT/services/status-client.c"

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

# The muse-ai backend (P0): the local bridge to the Muse API. C, so
# it can do TLS (OpenSSL) + JSON + the agent loop. Links -lssl
# -lcrypto; the copy-closure below stages libssl.so.3 + libcrypto.so.3
# (muse-ai is the first binary to need libssl — libcrypto was already
# staged via sevyn-loader/sevyn-updated). No API key is ever in the
# image: the key lives in /data/ai/muse-key, entered per device.
gcc -O2 -Wall -Wextra -I"$ROOT/loader" -o "$BUILD_TMP/muse-ai" \
  "$ROOT/ai/muse-ai.c" "$ROOT/loader/json.c" -lssl -lcrypto

# The relay agent (Phase 2): the Rust TCP agent that takes tasks
# from the cloud agent and drives them through the daemon's SESSION
# verb. Release + --locked (the workspace lockfile must cover the
# crate's deps — a stale lock fails loudly here). The build runs from
# the workspace dir so rust-toolchain.toml pins 1.100.0 (the script
# runs from the repo root, where no toolchain file applies and rustup
# would fall back to whatever default the runner has). It uses a
# scratch target dir under $BUILD_TMP, not the workspace target/:
# this script runs under sudo, so a shared target dir would come
# back root-owned and break the next runner-user cargo build.
(
  cd "$ROOT/rn/host-rs" || { echo "error: cannot cd to $ROOT/rn/host-rs" >&2; exit 1; }
  CARGO_TARGET_DIR="$BUILD_TMP/cargo-target" \
    cargo build --release --locked -p sevyn-relay \
    || { echo "error: sevyn-relay cargo build failed" >&2; exit 1; }
)
cp "$BUILD_TMP/cargo-target/release/sevyn-relay" "$BUILD_TMP/sevyn-relay"
# sevyn-flash: native Samsung Download Mode tool for the Flash app
# (one-click phone flashing; zero deps, usbfs).
( cd "$ROOT/arm/sevyn-flash" && CARGO_TARGET_DIR="$BUILD_TMP/cargo-target-flash" \
    cargo build --release ) || { echo "error: sevyn-flash cargo build failed" >&2; exit 1; }
cp "$BUILD_TMP/cargo-target-flash/release/sevyn-flash" "$BUILD_TMP/sevyn-flash"
[ -x "$BUILD_TMP/sevyn-flash" ] || { echo "error: sevyn-flash binary not built" >&2; exit 1; }
[ -x "$BUILD_TMP/sevyn-relay" ] || { echo "error: sevyn-relay binary not built" >&2; exit 1; }

# The update daemon + CLI (M8): sevyn-updated owns the A/B slots and
# the feed check/download/apply flow; `sevyn` is the CLI (M4: update
# + shell + files + code verbs, REPL mode). The daemon links OpenSSL
# for Ed25519 feed verification; the CLI links it too (Phase 2:
# Ed25519 relay keypair generation).
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-updated" \
  "$ROOT/update/sevyn-updated.c" "$ROOT/update/canonical.c" \
  "$ROOT/loader/json.c" "$ROOT/loader/verify.c" -lssl -lcrypto
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn" \
  "$ROOT/update/sevyn.c" -lssl -lcrypto -lz

# The camera daemon (camd): native V4L2 capture, no Chromium, no
# ffmpeg. Links libjpeg-turbo (YUYV/MJPEG encode + decode) and
# libpng (preview PNGs for the shell renderer, which decodes PNG
# only). The -dev packages come from the workflow apt installs
# (libjpeg-turbo8-dev, libpng-dev); a missing header fails the
# build loudly here, never silently at runtime. The copy-closure
# below stages camd's library closure (libjpeg.so.8, libpng16)
# into the image with the binary.
gcc -O2 -Wall -Wextra -Werror -o "$BUILD_TMP/sevyn-camd" \
  "$ROOT/camera/camd.c" -pthread -ljpeg -lpng -lz
# audiod is built after the ffmpeg block below (M4: it links the
# ffmpeg install prefix for AAC decode — see the audiod block
# after videod).

# --- ffmpeg 8.1.2 + videod (first-party video) ---------------------------
# ffmpeg is LGPL 2.1+ in this configuration: --disable-gpl, no GPL
# parts, no encoders/muxers/programs. The configure line below is the
# audit record for that claim (DESIGN.md "ffmpeg pin": version 8.1.2,
# tarball sha256 verified before extraction). Enabled decoders: h264
# hevc vp8 vp9 av1 aac opus vorbis mp3. Demuxers: mp4 mov matroska
# webm hls mpegts aac. Protocols: file http https tcp tls udp crypto
# (crypto = AES-128 HLS segments). Parsers: h264 hevc vp8 vp9 av1 aac
# opus vorbis mpegaudio. Bitstream filters: aac_adtstoasc
# h264_mp4toannexb hevc_mp4toannexb. Plus swscale + swresample, and
# --enable-openssl for HTTPS/HLS (OpenSSL is already in the image).
# Deliberately NOT enabled: dav1d (the native av1 decoder covers
# AV1), the DASH demuxer (needs libxml2) — a follow-up, not a fix.
# `udp` is in the protocol list even though DESIGN.md lists only
# file/http/https/tcp/tls: the TLS implementation (tls_openssl.c,
# DTLS support) calls ff_udp_get_last_recv_addr /
# ff_udp_set_remote_addr, which live in udp.c — with UDP disabled
# those symbols are undefined in libavformat.so and videod does not
# link at all. Enabling the UDP protocol is a few KB of transport
# code, not a codec or demuxer; the alternative
# (-Wl,--allow-shlib-undefined) hides a real link defect and dies
# at runtime if any DTLS path ever executes.
# The tarball downloads here (FFMPEG_TARBALL points at a local copy
# instead, same pattern as Chromium / code-server / Tailscale).
# nasm is required: ffmpeg 8.1.2's configure FAILS without it
# ("nasm not found or too old ... use --disable-x86asm") — the tool
# loop above fails loudly without it and the CI apt lists carry it.
# The build installs to a prefix under $BUILD_TMP (never the host
# sysroot); the staging section below copies only the shared
# libraries into the image.
FFMPEG_VERSION="8.1.2"
FFMPEG_SHA256="464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c"
FFMPEG_TARBALL="${FFMPEG_TARBALL:-}"
if [ -z "$FFMPEG_TARBALL" ]; then
  FFMPEG_TARBALL="$BUILD_TMP/ffmpeg.tar.xz"
  curl -fsSL --retry 3 --retry-all-errors --retry-delay 5 -o "$FFMPEG_TARBALL" \
    "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" \
    || { echo "error: ffmpeg download failed" >&2; exit 1; }
fi
[ -f "$FFMPEG_TARBALL" ] || { echo "error: ffmpeg tarball not found: $FFMPEG_TARBALL" >&2; exit 1; }
echo "$FFMPEG_SHA256  $FFMPEG_TARBALL" | sha256sum -c - \
  || { echo "error: ffmpeg tarball sha256 mismatch" >&2; exit 1; }
mkdir -p "$BUILD_TMP/ffmpeg"
tar xf "$FFMPEG_TARBALL" -C "$BUILD_TMP/ffmpeg"
FFMPEG_SRC="$BUILD_TMP/ffmpeg/ffmpeg-${FFMPEG_VERSION}"
[ -f "$FFMPEG_SRC/configure" ] || { echo "error: ffmpeg tarball has no configure ($FFMPEG_SRC)" >&2; exit 1; }
# Build + install to a private prefix. Keep this configure line
# identical in build-genesis-image.sh and in v2/image/video-check.mjs's
# host build — the three copies are the same minimal list by
# construction, and a drift in any one of them is a license/size
# change, not a typo fix. --enable-shared is the one addition to
# DESIGN.md's list: ffmpeg 8.1.2 defaults to static-only (configure
# reports "shared no"), so without it the build produces .a files
# only and there are no shared libraries to stage at all.
FFMPEG_PREFIX="$BUILD_TMP/ffmpeg-install"
(
  cd "$FFMPEG_SRC" || { echo "error: cannot cd to $FFMPEG_SRC" >&2; exit 1; }
  ./configure --disable-gpl --disable-encoders --disable-muxers \
    --disable-programs --disable-doc --disable-avdevice \
    --disable-everything \
    --enable-decoder=h264,hevc,vp8,vp9,av1,aac,opus,vorbis,mp3 \
    --enable-demuxer=mp4,mov,matroska,webm,hls,mpegts,aac \
    --enable-protocol=file,http,https,tcp,tls,udp,crypto \
    --enable-parser=h264,hevc,vp8,vp9,av1,aac,opus,vorbis,mpegaudio \
    --enable-bsf=aac_adtstoasc,h264_mp4toannexb,hevc_mp4toannexb \
    --enable-swscale --enable-swresample --enable-openssl \
    --enable-shared \
    --prefix=/usr/local \
    || { echo "error: ffmpeg configure failed (nasm missing? install nasm)" >&2; exit 1; }
  make -j"$(nproc)" \
    || { echo "error: ffmpeg build failed" >&2; exit 1; }
  make install DESTDIR="$FFMPEG_PREFIX" \
    || { echo "error: ffmpeg install failed" >&2; exit 1; }
)
[ -f "$FFMPEG_PREFIX/usr/local/lib/libavformat.so" ] || { echo "error: ffmpeg install has no libavformat.so" >&2; exit 1; }
echo "ffmpeg $FFMPEG_VERSION built (minimal configure; $(du -sh "$FFMPEG_PREFIX/usr/local/lib" | cut -f1) of shared libs)"

# videod (first-party video daemon, v2/video): owns
# /run/sevyn-video.sock; decodes with the ffmpeg libs above into the
# /sevyn-video-<id> SHM segments + the /sevyn-video-audio ring
# (DESIGN.md). Links the ffmpeg install prefix, not the sysroot: the
# sysroot carries no libav* -dev headers. The include dirs are the
# SHM layouts videod.c shares: v2/video (video-frame.h), v2/audio
# (audio-shm.h, #331), v2/camera (camera-frame.h). Staged below via
# copy-closure (binary + its system-lib closure); the ffmpeg .so
# files are staged explicitly in the staging section — copy-closure
# cannot resolve them (they live in the ffmpeg prefix, not the
# sysroot).
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-videod" \
  "$ROOT/video/videod.c" \
  -I"$ROOT/video" -I"$ROOT/audio" -I"$ROOT/camera" \
  -I"$FFMPEG_PREFIX/usr/local/include" \
  -L"$FFMPEG_PREFIX/usr/local/lib" \
  -lavformat -lavcodec -lswscale -lswresample -lavutil \
  -lm -lpthread \
  || { echo "error: videod build failed" >&2; exit 1; }
[ -x "$BUILD_TMP/sevyn-videod" ] || { echo "error: sevyn-videod binary not built" >&2; exit 1; }
# Fail loudly on an INCOMPLETE closure: ldd with the ffmpeg prefix
# on the path must show no "not found" lines — a missing libav* or
# libssl would otherwise ship as a videod that dies at first exec
# on the device.
_VIDEOD_MISSING="$(LD_LIBRARY_PATH="$FFMPEG_PREFIX/usr/local/lib" ldd "$BUILD_TMP/sevyn-videod" 2>&1 | grep '=> not found' || true)"
if [ -n "$_VIDEOD_MISSING" ]; then
  echo "error: sevyn-videod has unresolved libraries (incomplete .so closure):" >&2
  echo "$_VIDEOD_MISSING" >&2
  exit 1
fi

# --- audiod (native audio service) --------------------------------------
# The audio daemon (v2/audio): C + libasound, decodes local audio
# files in-process (vendored minimp3/dr_flac/stb_vorbis + own WAV
# parser, plus AAC via libavcodec — M4) and plays PCM straight to
# the HDA device — no sound server, no Chromium, no media-player
# subprocess. It owns /run/sevyn-audio.sock; `sevyn music`
# (sevyn.c above) and the host media adapter speak its line
# protocol. Needs libasound2-dev on the build host (the CI apt
# lists carry it); the header check fails loudly with an actionable
# message instead of a bare gcc error.
# Built AFTER the ffmpeg block above (not in its old spot before
# it): the AAC branch links the ffmpeg install prefix, like videod
# — -DSEVYN_HAVE_FFMPEG, the prefix include/lib dirs, and
# -lavformat -lavcodec -lswresample -lavutil. No new staged libs:
# the ffmpeg .so files are already staged explicitly for videod in
# the staging section below, and copy-closure resolves audiod's
# ffmpeg deps through the same --extra-lib-dir. The ldd check below
# fails loudly if any of them is unresolved.
# Staged below via copy-closure (binary + libasound.so.2 closure,
# ~1 MB) plus the ALSA config tree (see the staging section — the
# closure stages binaries + .so files only, never /usr/share/alsa),
# and started by init after commsd.
[ -f "$SYSROOT/usr/include/alsa/asoundlib.h" ] || { echo "error: missing $SYSROOT/usr/include/alsa/asoundlib.h (install libasound2-dev)" >&2; exit 1; }
gcc -O2 -Wall -Wextra -DSEVYN_HAVE_FFMPEG -o "$BUILD_TMP/sevyn-audiod" \
  "$ROOT/audio/audiod.c" "$ROOT/audio/audio-decode.c" \
  "$ROOT/audio/third_party/stb_vorbis.c" \
  -I"$FFMPEG_PREFIX/usr/local/include" \
  -L"$FFMPEG_PREFIX/usr/local/lib" \
  -lasound -lavformat -lavcodec -lswresample -lavutil -lssl -lcrypto -lm -lpthread \
  || { echo "error: audiod build failed" >&2; exit 1; }
[ -x "$BUILD_TMP/sevyn-audiod" ] || { echo "error: sevyn-audiod binary not built" >&2; exit 1; }
# Fail loudly on an INCOMPLETE closure: ldd with the ffmpeg prefix
# on the path must show no "not found" lines — a missing libav*
# would otherwise ship as an audiod that dies at first exec.
_AUDIOD_MISSING="$(LD_LIBRARY_PATH="$FFMPEG_PREFIX/usr/local/lib" ldd "$BUILD_TMP/sevyn-audiod" 2>&1 | grep '=> not found' || true)"
if [ -n "$_AUDIOD_MISSING" ]; then
  echo "error: sevyn-audiod has unresolved libraries (incomplete .so closure):" >&2
  echo "$_AUDIOD_MISSING" >&2
  exit 1
fi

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

# The RN host, built by the shared script (v2/rn/host/build-host.sh) —
# the same script the quality.yml host-compile gate runs, so the gate
# and the image can never drift apart (PR #158's `namespace` issue).
sh "$ROOT/rn/host/build-host.sh" "$DEPS_DIR" \
  "$SYSROOT/usr/share/wayland-protocols" \
  "$BUILD_TMP/sevyn-rn-host" "$BUILD_TMP"

# The native browser, built by its own shared script
# (v2/rn/host/build-browser.sh) — the same script the quality.yml
# host-compile gate runs, so the gate and the image can never drift
# apart. No Hermes/Yoga/Fabric deps: the browser links the Wayland +
# Painter + CompositorBridge subset only.
sh "$ROOT/rn/host/build-browser.sh" \
  "$SYSROOT/usr/share/wayland-protocols" \
  "$BUILD_TMP/sevyn-browser" "$BUILD_TMP"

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
# Browser is a real app with its own .hbc (M5); Camera is a real app
# with its own .hbc (native camd); Music is a Fabric (React Native)
# app bundled with Metro below (native audiod); the other five stock apps share the one
# template .hbc (identity comes from the host at runtime); the crash
# .hbc is the harness's crash fixture.
# make-bundles.py signs terminal with a fresh per-image Ed25519
# keypair and writes the public key into the trusted-keys dir; the
# private key stays in the build temp dir and is never staged.
APPS_DIR="$ROOT/apps"
if [ ! -d "$APPS_DIR/node_modules" ]; then
  (cd "$APPS_DIR" && npm ci --no-audit --no-fund)
fi
(cd "$APPS_DIR" && node build-app.mjs --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry crash --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry terminal --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry settings --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry files --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry browser --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry installer --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry camera --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
# Music is a Fabric (React Native) app (2026-12-11, src/music/):
# Metro bundles it through the app-build toolchain (staged the way
# test-fabric-hello.sh stages it — real node_modules copy, never a
# symlink, or Metro's haste map misses @babel/runtime), hermesc
# compiles it, and the extracted app.hbc feeds make-bundles.py
# --music-hbc below, whose music override carries renderer:"fabric"
# + version 2.0.0 + cli.exec/status.read. The toolchain dir is
# reused by the RN test-apps block further down.
APP_BUILD_DIR="$ROOT/app-build"
if [ ! -d "$APP_BUILD_DIR/node_modules" ]; then
  (cd "$APP_BUILD_DIR" && npm ci --no-audit --no-fund)
fi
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
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/src/music" --out "$BUILD_TMP/music-fabric.sevyn" --toolchain "$RN_TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$BUILD_TMP/music-fabric.sevyn" ] || { echo "error: music-fabric.sevyn not built" >&2; exit 1; }
mkdir -p "$BUILD_TMP/music-fabric"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$BUILD_TMP/music-fabric.sevyn" "$BUILD_TMP/music-fabric"
grep -q '"renderer": *"fabric"' "$BUILD_TMP/music-fabric/manifest.json" || { echo "error: music manifest does not name renderer fabric" >&2; exit 1; }
cp "$BUILD_TMP/music-fabric/app.hbc" "$BUILD_TMP/app-dist/music.hbc"
[ -f "$BUILD_TMP/app-dist/app.hbc" ] || { echo "error: app.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/crash.hbc" ] || { echo "error: crash.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/terminal.hbc" ] || { echo "error: terminal.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/settings.hbc" ] || { echo "error: settings.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/files.hbc" ] || { echo "error: files.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/browser.hbc" ] || { echo "error: browser.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/installer.hbc" ] || { echo "error: installer.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/camera.hbc" ] || { echo "error: camera.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/music.hbc" ] || { echo "error: music.hbc not built" >&2; exit 1; }
python3 "$APPS_DIR/make-bundles.py" \
  --hbc "$BUILD_TMP/app-dist/app.hbc" \
  --crash-hbc "$BUILD_TMP/app-dist/crash.hbc" \
  --terminal-hbc "$BUILD_TMP/app-dist/terminal.hbc" \
  --settings-hbc "$BUILD_TMP/app-dist/settings.hbc" \
  --files-hbc "$BUILD_TMP/app-dist/files.hbc" \
  --browser-hbc "$BUILD_TMP/app-dist/browser.hbc" \
  --installer-hbc "$BUILD_TMP/app-dist/installer.hbc" \
  --camera-hbc "$BUILD_TMP/app-dist/camera.hbc" \
  --music-hbc "$BUILD_TMP/app-dist/music.hbc" \
  --out "$BUILD_TMP/pristine" \
  --trusted-keys-dir "$BUILD_TMP/trusted-keys" \
  --test-bundles-dir "$BUILD_TMP/test-bundles"

# Tokrah staging lived here (Metro bundle + Hermes compile + pristine
# .sevyn packaging + mock API staging). Removed while Tokrah is out of
# the build (Kevon, 2026-11-25); v2/tokrah/ stays in the tree, dormant.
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

# --- Tailscale (AI relay 1a) ----------------------------------------------
# Prebuilt official static release (Kevon, 2026-11-25: prebuilt pinned
# + sha256-verified, Chromium/code-server precedent; build from
# source is a follow-up, NOT now — no Go toolchain is added, and
# apt's Go 1.22 cannot build current Tailscale anyway, it needs
# Go 1.27). The tarball holds the `tailscale` CLI + the `tailscaled`
# daemon + a systemd/ dir the image does not use (no systemd).
# Static Go binaries have no .so closure, so copy-closure.py buys
# nothing — they are staged below by plain `cp`.
# Version + hash verified 2026-11-25: 1.104.7 is the current stable
# (GitHub release v1.104.7, tagged Latest, 12 Nov 2026; Tailscale
# changelog; includes the Tailworm fixes, >= 1.104.4, and Go 1.27.4).
# The amd64 tarball sha256 is LibreELEC.tv's pin for the same file
# (commit 3fdac14283, "tailscale: update to 1.104.7 and addon (15)",
# merged PR #12024: PKG_SHA256 for x86_64/amd64 =
# e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c).
# The per-arch case statement there (amd64/arm/arm64, one hash each)
# is what identifies the hashed artifact as the static tarball
# tailscale_1.104.7_amd64.tgz — a source tarball would have one
# hash, not one per arch. The sandbox could not fetch
# pkgs.tailscale.com directly (403), so the sha256sum check below
# is the final verification: a mismatch fails this build loudly,
# before anything ships. TAILSCALE_TARBALL points at a local copy
# instead (same pattern as Chromium / code-server).
TAILSCALE_VERSION="1.104.7"
TAILSCALE_SHA256="e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c"
TAILSCALE_TARBALL="${TAILSCALE_TARBALL:-}"
if [ -z "$TAILSCALE_TARBALL" ]; then
  TAILSCALE_TARBALL="$BUILD_TMP/tailscale.tar.gz"
  curl -fsSL --retry 3 --retry-all-errors --retry-delay 5 -o "$TAILSCALE_TARBALL" \
    "https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_amd64.tgz" \
    || { echo "error: Tailscale download failed" >&2; exit 1; }
fi
[ -f "$TAILSCALE_TARBALL" ] || { echo "error: Tailscale tarball not found: $TAILSCALE_TARBALL" >&2; exit 1; }
echo "$TAILSCALE_SHA256  $TAILSCALE_TARBALL" | sha256sum -c - \
  || { echo "error: Tailscale tarball sha256 mismatch" >&2; exit 1; }
mkdir -p "$BUILD_TMP/tailscale"
tar xzf "$TAILSCALE_TARBALL" -C "$BUILD_TMP/tailscale"
TAILSCALE_DIR="$BUILD_TMP/tailscale/tailscale_${TAILSCALE_VERSION}_amd64"
[ -x "$TAILSCALE_DIR/tailscaled" ] || { echo "error: Tailscale tarball has no tailscaled" >&2; exit 1; }
[ -x "$TAILSCALE_DIR/tailscale" ] || { echo "error: Tailscale tarball has no tailscale CLI" >&2; exit 1; }
# Strip if the release ships debug symbols, then prove the binaries
# still run — a strip that breaks `tailscaled --version` fails the
# build here, not silently on the device.
strip --strip-all "$TAILSCALE_DIR/tailscaled" "$TAILSCALE_DIR/tailscale" 2>/dev/null || true
"$TAILSCALE_DIR/tailscaled" --version >/dev/null 2>&1 \
  || { echo "error: stripped tailscaled does not run --version" >&2; exit 1; }
echo "Tailscale $TAILSCALE_VERSION staged ($(du -sh "$TAILSCALE_DIR" | cut -f1))"

# --- stage the rootfs ------------------------------------------------------
mkdir -p "$STAGE/bin" "$STAGE/proc" "$STAGE/sys" "$STAGE/dev" "$STAGE/run" \
         "$STAGE/tmp" "$STAGE/data" "$STAGE/root/.local/share/code-server/User" \
         "$STAGE/etc/xdg/weston" "$STAGE/usr/local/bin" \
         "$STAGE/usr/share/sevyn/shell" "$STAGE/usr/share/sevyn/pristine" \
         "$STAGE/usr/share/sevyn/code-server" \
         "$STAGE/usr/share/sevyn/chromium" \
         "$STAGE/usr/share/sevyn/ai/backends" \
         "$STAGE/usr/share/sevyn/test-bundles" \
         "$STAGE/usr/share/sevyn/comms" "$STAGE/usr/share/sevyn/comms-mock" \
         "$STAGE/usr/share/sevyn/trusted-keys" "$STAGE/var/lib/sevyn/apps" \
         "$STAGE/usr/share/sevyn/install"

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

# efibootmgr lives in /usr/sbin on some systems and /usr/bin on
# usr-merged Ubuntu 24.04 — resolve it like busybox above.
if [ -x "$SYSROOT/usr/sbin/efibootmgr" ]; then
  efibootmgr_bin="$SYSROOT/usr/sbin/efibootmgr"
elif [ -x "$SYSROOT/usr/bin/efibootmgr" ]; then
  efibootmgr_bin="$SYSROOT/usr/bin/efibootmgr"
else
  efibootmgr_bin="$(command -v efibootmgr)"
fi

# Binaries + their shared-library closure (from the sysroot). The host
# binary is included so its runtime libs (wayland-client, freetype,
# libpng) are staged with it. code-server's bundled node is included
# too, so its runtime libs (libstdc++ et al.) are staged with it.
# videod's ffmpeg libs live in $FFMPEG_PREFIX, not the sysroot: pass
# the prefix as an extra loader search dir so the closure listing
# resolves them on ANY host (without it the loader fails hard with
# "cannot open shared object file" on a host whose own ld cache has
# no libavformat — the sevynos-kvm-1 failure that blocked #329's
# genesis-check). copy-closure skips prefix-resolved libs at copy
# time; they are staged explicitly below, not by copy-closure.
python3 "$ROOT/image/copy-closure.py" \
  --extra-lib-dir "$FFMPEG_PREFIX/usr/local/lib" \
  "$SYSROOT" "$STAGE" \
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
  "$SYSROOT/usr/sbin/sgdisk:/usr/sbin/sgdisk" \
  "$SYSROOT/usr/sbin/mkfs.vfat:/usr/sbin/mkfs.vfat" \
  "$SYSROOT/usr/sbin/mkfs.ext4:/usr/sbin/mkfs.ext4" \
  "$SYSROOT/usr/sbin/blkid:/usr/sbin/blkid" \
  "$efibootmgr_bin:/usr/sbin/efibootmgr" \
  "$SYSROOT/usr/bin/mcopy:/usr/bin/mcopy" \
  "$SYSROOT/usr/bin/mdir:/usr/bin/mdir" \
  "$SYSROOT/usr/bin/mmd:/usr/bin/mmd" \
  "$SYSROOT/usr/sbin/debugfs:/usr/sbin/debugfs" \
  "$BUILD_TMP/sevyn-statusd:/usr/local/bin/sevyn-statusd" \
  "$BUILD_TMP/sevyn-status-client:/usr/local/bin/sevyn-status-client" \
  "$BUILD_TMP/sevyn-loader:/usr/local/bin/sevyn-loader" \
  "$BUILD_TMP/sevyn-appd:/usr/local/bin/sevyn-appd" \
  "$BUILD_TMP/sevyn-aid:/usr/local/bin/sevyn-aid" \
  "$BUILD_TMP/muse-ai:/usr/share/sevyn/ai/backends/muse-ai" \
  "$BUILD_TMP/sevyn-updated:/usr/local/bin/sevyn-updated" \
  "$BUILD_TMP/sevyn:/usr/local/bin/sevyn" \
  "$BUILD_TMP/sevyn-camd:/usr/local/bin/sevyn-camd" \
  "$BUILD_TMP/sevyn-audiod:/usr/local/bin/sevyn-audiod" \
  "$BUILD_TMP/sevyn-videod:/usr/local/bin/sevyn-videod" \
  "$BUILD_TMP/sevyn-relay:/usr/local/bin/sevyn-relay" \
  "$BUILD_TMP/sevyn-flash:/usr/local/bin/sevyn-flash" \
  "$BUILD_TMP/sevyn-rn-host:/usr/local/bin/sevyn-rn-host" \
  "$BUILD_TMP/sevyn-browser:/usr/local/bin/sevyn-browser" \
  "$CODE_SERVER_DIR/lib/node:/usr/share/sevyn/code-server/lib/node" \
  "$CHROMIUM_DIR/chrome:/usr/share/sevyn/chromium/chrome"

# ffmpeg shared libraries (videod): the copy-closure above staged
# videod's binary + its SYSTEM libs (the ffmpeg prefix was on the
# loader's path via --extra-lib-dir, so the listing resolved on any
# host — but copy-closure skips prefix-resolved libs at copy time),
# and libavformat/libavcodec/libswscale/libswresample/libavutil live
# in the ffmpeg prefix, not the sysroot, so they are staged
# explicitly here (the Mesa pattern: explicit copy + an ldd pass that
# closes the dependency set at build time). Destination is
# /usr/local/lib in the stage: the image copies the sysroot's
# ld.so.conf (which lists /usr/local/lib) and runs ldconfig -r, so
# the loader finds them at runtime. Only the versioned .so files
# are staged (cp -a keeps the soname symlinks; the unversioned
# .so dev links + headers + .pc files stay out).
mkdir -p "$STAGE/usr/local/lib" "$STAGE/usr/lib/x86_64-linux-gnu"
for _fflib in "$FFMPEG_PREFIX/usr/local/lib"/libavformat.so.[0-9]* \
    "$FFMPEG_PREFIX/usr/local/lib"/libavcodec.so.[0-9]* \
    "$FFMPEG_PREFIX/usr/local/lib"/libswscale.so.[0-9]* \
    "$FFMPEG_PREFIX/usr/local/lib"/libswresample.so.[0-9]* \
    "$FFMPEG_PREFIX/usr/local/lib"/libavutil.so.[0-9]*; do
  [ -e "$_fflib" ] || { echo "error: ffmpeg lib missing from install: $_fflib" >&2; exit 1; }
  cp -a "$_fflib" "$STAGE/usr/local/lib/"
done
# Close the ffmpeg libs' own dependency set (libssl/libcrypto for
# --enable-openssl, libz, libm, ...): ldd each staged real lib with
# the prefix on the path, copy each sysroot-resolved dep into the
# stage lib dir if not already there, fail loudly on anything
# unresolved. Deps that resolve into the ffmpeg prefix itself are
# already staged above and skipped.
FFMPEG_MISSING=""
for _fflib in "$STAGE/usr/local/lib"/libav*.so.[0-9]*; do
  [ -f "$_fflib" ] || continue
  [ -L "$_fflib" ] && continue
  for _dep in $(LD_LIBRARY_PATH="$FFMPEG_PREFIX/usr/local/lib" ldd "$_fflib" 2>/dev/null | awk '/=> not found/ {print "MISSING:"$1} /=> \// {print $3}'); do
    case "$_dep" in
      MISSING:*) FFMPEG_MISSING="$FFMPEG_MISSING ${_dep#MISSING:}" ;;
      "$FFMPEG_PREFIX"/*) ;;
      *) _target="$STAGE/usr/lib/x86_64-linux-gnu/$(basename "$_dep")"
         [ -f "$_target" ] || cp "$_dep" "$_target" || { echo "error: cannot stage ffmpeg dep $_dep" >&2; exit 1; } ;;
    esac
  done
done
[ -z "$FFMPEG_MISSING" ] || { echo "error: ffmpeg deps not found in sysroot:$FFMPEG_MISSING" >&2; exit 1; }
[ -n "$(ls "$STAGE/usr/local/lib"/libavformat.so.[0-9]* 2>/dev/null)" ] || { echo "error: no libavformat staged (ffmpeg lib staging failed)" >&2; exit 1; }

# ALSA config (audiod): libasound reads /usr/share/alsa/alsa.conf at
# runtime — it defines the "default" PCM audiod probes at startup
# (v2/audio/audiod.c probe_device: snd_pcm_open("default")). The
# copy-closure above stages binaries + .so files only, so the config
# tree (libasound2-data) never landed in the image; on the GF65 the
# probe failed with "Unknown PCM default" and audiod reported
# available:false, so no sound at all. Stage the whole tree —
# alsa.conf pulls in cards/*.conf and pcm/*.conf — and fail loudly
# if it is absent, same pattern as the asoundlib.h header check.
[ -f "$SYSROOT/usr/share/alsa/alsa.conf" ] || { echo "error: missing $SYSROOT/usr/share/alsa/alsa.conf (install libasound2-data)" >&2; exit 1; }
cp -a "$SYSROOT/usr/share/alsa" "$STAGE/usr/share/alsa"
[ -f "$STAGE/usr/share/alsa/alsa.conf" ] || { echo "error: ALSA config not staged in the image" >&2; exit 1; }

# ALSA's default PCM requires the "audio" group (defaults.pcm.ipc_gid audio
# in alsa.conf). The image stages no /etc/group, so getgrnam("audio") fails
# and snd_pcm_open("default") returns EINVAL — audiod reports no device and
# there is no sound at all (GF65: "The field ipc_gid must be a valid group
# (create group audio)"). Create the group (GID 29, the Debian/Ubuntu
# standard) in the image.
mkdir -p "$STAGE/etc"
if [ ! -f "$STAGE/etc/group" ]; then
  printf 'root:x:0:\n' >"$STAGE/etc/group"
fi
if ! grep -q '^audio:' "$STAGE/etc/group"; then
  printf 'audio:x:29:\n' >>"$STAGE/etc/group"
fi

# M11: the bootloader files the installer stages onto the new ESP.
# (The .signed names are the signed binaries; the installer expects
# the plain names.)
cp "$SYSROOT/usr/lib/shim/shimx64.efi.signed.latest" "$STAGE/usr/share/sevyn/install/shimx64.efi"
cp "$SYSROOT/usr/lib/grub/x86_64-efi-signed/grubx64.efi.signed" "$STAGE/usr/share/sevyn/install/grubx64.efi"
cp "$SYSROOT/usr/lib/shim/mmx64.efi" "$STAGE/usr/share/sevyn/install/mmx64.efi"
cp "$SYSROOT/usr/lib/shim/fbx64.efi" "$STAGE/usr/share/sevyn/install/fbx64.efi"
cp "$SYSROOT/usr/lib/shim/BOOTX64.CSV" "$STAGE/usr/share/sevyn/install/BOOTX64.CSV"
cp "$SYSROOT/usr/share/grub/unicode.pf2" "$STAGE/usr/share/sevyn/install/unicode.pf2"
cp "$SYSROOT/usr/lib/grub/x86_64-efi/"*.mod "$SYSROOT/usr/lib/grub/x86_64-efi/"*.lst "$STAGE/usr/share/sevyn/install/" 2>/dev/null || true
cp "$SYSROOT/usr/lib/grub/x86_64-efi/moddep.lst" "$STAGE/usr/share/sevyn/install/moddep.lst" 2>/dev/null || true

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
mkdir -p "$STAGE/usr/share/sevyn/shell/icons/large" \
         "$STAGE/usr/share/sevyn/shell/icons/hero" \
         "$STAGE/usr/share/sevyn/shell/icons/small" \
         "$STAGE/usr/share/sevyn/shell/icons/title" \
         "$STAGE/usr/share/sevyn/shell/icons/symbols"
cp "$ROOT/shell/icons/"*.png "$STAGE/usr/share/sevyn/shell/icons/"
cp "$ROOT/shell/icons/large/"*.png "$STAGE/usr/share/sevyn/shell/icons/large/"
cp "$ROOT/shell/icons/hero/"*.png "$STAGE/usr/share/sevyn/shell/icons/hero/"
cp "$ROOT/shell/icons/small/"*.png "$STAGE/usr/share/sevyn/shell/icons/small/"
cp "$ROOT/shell/icons/title/"*.png "$STAGE/usr/share/sevyn/shell/icons/title/"
cp "$ROOT/shell/icons/symbols/"*.png "$STAGE/usr/share/sevyn/shell/icons/symbols/"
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

# Bundled image wallpapers (v2/shell/wallpapers/): the shell's
# Wallpaper renders them by absolute path, so they are staged with
# the shell. A missing file must fail the build — the wallpaper
# would silently fall back to its base color and hide a broken
# asset, the same failure mode as the icons above.
if [ ! -f "$ROOT/shell/wallpapers/frost.jpg" ]; then
  echo "error: missing wallpaper $ROOT/shell/wallpapers/frost.jpg" >&2
  exit 1
fi
if [ ! -f "$ROOT/shell/wallpapers/glow.jpg" ]; then
  echo "error: missing wallpaper $ROOT/shell/wallpapers/glow.jpg" >&2
  exit 1
fi
mkdir -p "$STAGE/usr/share/sevyn/shell/wallpapers"
cp "$ROOT/shell/wallpapers/frost.jpg" "$STAGE/usr/share/sevyn/shell/wallpapers/"
cp "$ROOT/shell/wallpapers/glow.jpg" "$STAGE/usr/share/sevyn/shell/wallpapers/"
# --- commsd (M10) ---------------------------------------------------------
# The Matrix daemon + its node_modules (npm ci --omit=dev; the SDK
# has no runtime dev deps), the Chromium media-bridge page, and the
# mock homeserver + mock ACS/IMS (dependency-free, no install).
# Node >= 22 is required (matrix-js-sdk 45 engines). Prefer
# code-server's bundled node when it is >= 22 — it is already staged
# by the copy-closure above, so comms/node becomes a symlink to it.
# Otherwise download a pinned standalone Node 24.22.2 tarball
# (sha256-verified) and stage that binary as comms/node instead.
# Either way init runs ONE fixed path: /usr/share/sevyn/comms/node.
# The build FAILS LOUDLY if neither node is >= 22.
COMMS_DIR="$ROOT/comms"
if [ ! -d "$COMMS_DIR/node_modules" ]; then
  (cd "$COMMS_DIR" && npm ci --omit=dev --no-audit --no-fund) \
    || { echo "error: commsd npm ci failed" >&2; exit 1; }
fi
mkdir -p "$BUILD_TMP/comms" "$BUILD_TMP/comms-mock"
cp "$COMMS_DIR/commsd.mjs" "$COMMS_DIR/bridge.mjs" "$COMMS_DIR/bridge.html" \
   "$COMMS_DIR/native-media.mjs" \
   "$COMMS_DIR/livekit-client.umd.js" "$COMMS_DIR/rcs.mjs" "$BUILD_TMP/comms/"
cp -r "$COMMS_DIR/node_modules" "$BUILD_TMP/comms/node_modules"
cp "$COMMS_DIR/harness/mock-matrix.js" "$COMMS_DIR/harness/mock-acs.js" \
   "$BUILD_TMP/comms-mock/"
COMMS_NODE_SRC=""
CS_NODE_VERSION="$("$CODE_SERVER_DIR/lib/node" --version 2>/dev/null | sed 's/^v//')"
CS_NODE_MAJOR="$(echo "$CS_NODE_VERSION" | cut -d. -f1)"
if [ -n "$CS_NODE_MAJOR" ] && [ "$CS_NODE_MAJOR" -ge 22 ] 2>/dev/null; then
  echo "commsd node: code-server bundled node $CS_NODE_VERSION (>= 22)"
else
  NODE_VERSION="24.22.2"
  NODE_SHA256="48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75"
  NODE_TARBALL="${NODE_TARBALL:-}"
  if [ -z "$NODE_TARBALL" ]; then
    NODE_TARBALL="$BUILD_TMP/node.tar.xz"
    curl -fsSL --retry 3 --retry-all-errors --retry-delay 5 -o "$NODE_TARBALL" \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
      || { echo "error: Node $NODE_VERSION download failed" >&2; exit 1; }
  fi
  echo "$NODE_SHA256  $NODE_TARBALL" | sha256sum -c - \
    || { echo "error: Node tarball sha256 mismatch" >&2; exit 1; }
  mkdir -p "$BUILD_TMP/node24"
  tar xf "$NODE_TARBALL" -C "$BUILD_TMP/node24"
  COMMS_NODE_SRC="$BUILD_TMP/node24/node-v${NODE_VERSION}-linux-x64/bin/node"
  [ -x "$COMMS_NODE_SRC" ] || { echo "error: Node tarball has no bin/node" >&2; exit 1; }
  NODE24_VERSION="$("$COMMS_NODE_SRC" --version)"
  echo "commsd node: standalone Node $NODE24_VERSION (code-server node was ${CS_NODE_VERSION:-missing}, < 22)"
fi

# commsd (M10): daemon + bridge + RCS skeleton + its node_modules, and
# the mock homeserver + mock ACS (started by init only with
# sevyn.mockcomms=1). The node binary: a symlink to code-server's
# node when it is >= 22, else the pinned standalone Node 24 binary
# (with its library closure). livekit-client.umd.js rides along:
# bridge.html loads it relatively, and without it every MatrixRTC
# join fails on-device with "UMD not loaded" (2026-12-08).
cp "$BUILD_TMP/comms/commsd.mjs" "$BUILD_TMP/comms/bridge.mjs" \
   "$BUILD_TMP/comms/native-media.mjs" \
   "$BUILD_TMP/comms/bridge.html" "$BUILD_TMP/comms/rcs.mjs" \
   "$BUILD_TMP/comms/livekit-client.umd.js" \
   "$STAGE/usr/share/sevyn/comms/"
cp -r "$BUILD_TMP/comms/node_modules" "$STAGE/usr/share/sevyn/comms/node_modules"
cp "$BUILD_TMP/comms-mock/mock-matrix.js" "$BUILD_TMP/comms-mock/mock-acs.js" \
   "$STAGE/usr/share/sevyn/comms-mock/"
if [ -n "$COMMS_NODE_SRC" ]; then
  python3 "$ROOT/image/copy-closure.py" "$SYSROOT" "$STAGE" \
    "$COMMS_NODE_SRC:/usr/share/sevyn/comms/node" \
    || { echo "error: commsd node closure failed" >&2; exit 1; }
else
  ln -s ../code-server/lib/node "$STAGE/usr/share/sevyn/comms/node"
fi
# castd (casting): zero-dep Node daemon + sender modules, run on the
# comms Node runtime above. Owns /run/sevyn-cast.sock; discovery is
# mDNS + SSDP on the LAN, senders are DLNA SOAP / Cast channel /
# AirPlay (see v2/cast/README.md for what is proven vs gated).
mkdir -p "$STAGE/usr/share/sevyn/cast"
cp "$ROOT/cast/castd.mjs" "$ROOT/cast/cast-targets.mjs" \
   "$ROOT/cast/dlna.mjs" "$ROOT/cast/chromecast.mjs" \
   "$ROOT/cast/airplay.mjs" "$ROOT/cast/airplay2.mjs" \
   "$ROOT/cast/hap.mjs" "$ROOT/cast/bplist.mjs" \
   "$ROOT/cast/alac.mjs" "$ROOT/cast/ptp.mjs" \
   "$STAGE/usr/share/sevyn/cast/"
cp "$BUILD_TMP/pristine/"*.sevyn "$STAGE/usr/share/sevyn/pristine/"
cp "$BUILD_TMP/test-bundles/"*.sevyn "$STAGE/usr/share/sevyn/test-bundles/"
cp "$BUILD_TMP/trusted-keys/"*.pub "$STAGE/usr/share/sevyn/trusted-keys/"
cp "$BUILD_TMP/trusted-update-keys/trusted-update-keys.json" "$STAGE/usr/share/sevyn/trusted-update-keys.json"
cp "$OUT/os-version" "$STAGE/usr/share/sevyn/os-version"

# The AI connector (M4.5): the grant + the backend limits files.
# The model backend binaries are staged above; no stub backends
# ship. Backends are plain executables; ids are their filenames.
# (cp -a keeps the +x bit the daemon's scan requires.)
cp -a "$ROOT/ai/backends/"* "$STAGE/usr/share/sevyn/ai/backends/"

# Tailscale (AI relay 1a): the daemon + the CLI, by plain `cp` —
# static Go binaries, no .so closure for copy-closure.py to
# resolve. /usr/local/bin is on init's PATH, so `sevyn tailscale
# status` finds the CLI by bare name. (The tarball's systemd/ dir
# is not staged: the image has no systemd.)
cp "$TAILSCALE_DIR/tailscaled" "$STAGE/usr/local/bin/tailscaled"
cp "$TAILSCALE_DIR/tailscale" "$STAGE/usr/local/bin/tailscale"
cp "$ROOT/ai/grant.json" "$STAGE/usr/share/sevyn/ai/grant.json"
cp "$ROOT/ai/grant-god.json" "$STAGE/usr/share/sevyn/ai/grant-god.json"

# Sevyn Code: the extracted code-server tree, plus the terminal
# default (the integrated terminal spawns `sevyn` with no args, so
# the REPL mode is what it gets). The settings file is the config the
# M4 harness reads back through `sevyn files cat`.
cp -a "$CODE_SERVER_DIR/." "$STAGE/usr/share/sevyn/code-server/"
# Source maps are devtools-only (517 files, ~36 MB gzipped in the
# initramfs, ~72 MB on the disk image) and code-server never reads
# them at runtime. Dropping them is what keeps the M12 image under
# GitHub's 2 GiB release-asset cap — the initramfs grew 366.5 -> 437.2
# MiB with Genesis and the raw image hit 2,190,475,264 bytes.
MAP_COUNT=$(find "$STAGE/usr/share/sevyn/code-server" -name '*.map' -type f | wc -l)
find "$STAGE/usr/share/sevyn/code-server" -name '*.map' -type f -delete
echo "code-server: dropped $MAP_COUNT *.map files (devtools-only)"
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
    # Fallback public resolvers (GF65, 2026-11-24: the ISP DNS
    # stopped answering mid-session and every lookup died — the
    # updater's download failed with it. The DHCP servers stay
    # first and are always consulted first; these are only reached
    # after they time out. glibc consults at most three
    # nameservers, so only fill up to three total.)
    n=$(grep -c '^nameserver ' /etc/resolv.conf 2>/dev/null || true)
    n=${n:-0}
    for fb in 1.1.1.1 8.8.8.8; do
      if [ "$n" -lt 3 ] && ! grep -qx "nameserver $fb" /etc/resolv.conf 2>/dev/null; then
        printf 'nameserver %s\n' "$fb" >> /etc/resolv.conf
        n=$((n + 1))
      fi
    done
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
# Resolver for the no-DHCP case: slirp DNS first (QEMU), then the
# same public fallbacks the udhcpc script appends. The m7–m12
# scripts claimed a staged resolv.conf but never wrote one — a
# guest that got no lease had no resolver at all (glibc falls back
# to 127.0.0.1 and every lookup fails). Overwritten by the udhcpc
# script whenever a lease arrives.
printf 'nameserver 10.0.2.3\nnameserver 1.1.1.1\nnameserver 8.8.8.8\n' >"$STAGE/etc/resolv.conf"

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
# M12 Genesis: the Mesa EGL platform plugin (libEGL_mesa.so.0) is
# dlopened by libEGL, so ldd never sees it and the copy-closure
# misses it — copy it explicitly and fail loudly without it. The
# DRI drivers (dri/, copied above) are equally required: without a
# DRI driver the GL renderer cannot start at all. libEGL.so.1 /
# libGLESv2.so.2 / libwayland-egl.so.1 arrive through the host's
# copy-closure (the host binary links them when SEVYN_HAVE_EGL).
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0" ] || { echo "error: missing libEGL_mesa.so.0 (install libgl1-mesa-dri)" >&2; exit 1; }
cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0" "$STAGE/usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0"
# M12 root cause #7 (PROVEN 2026-11-14 from the 58f8538d boot log's
# LD_DEBUG trace): libEGL.so.1 is libglvnd's dispatch library — it
# finds vendor EGL implementations ONLY through
# /usr/share/glvnd/egl_vendor.d/*.json. The image staged the Mesa
# plugin (libEGL_mesa.so.0, above) but never the vendor JSON, so
# glvnd found zero vendors and eglGetDisplay returned EGL_NO_DISPLAY
# without ever loading Mesa — which is why the kms_swrast override,
# EGL_PLATFORM=gbm, and the EGL/Mesa debug knobs changed NOTHING
# across eight heads, and why LD_DEBUG shows libEGL loading but no
# libEGL_mesa dlopen at all. Stage the vendor dir and fail loudly
# without the Mesa entry.
[ -f "$SYSROOT/usr/share/glvnd/egl_vendor.d/50_mesa.json" ] || { echo "error: missing glvnd EGL vendor config 50_mesa.json (install libegl-mesa0)" >&2; exit 1; }
mkdir -p "$STAGE/usr/share/glvnd"
cp -a "$SYSROOT/usr/share/glvnd/egl_vendor.d" "$STAGE/usr/share/glvnd/"
# The DRI drivers link libgallium-*.so, which lives in the lib dir
# (not dri/) and is likewise invisible to ldd on the host binary —
# the copy-closure misses it, and without it Mesa's loader cannot
# open ANY driver ("failed to open dri: libgallium-*.so: cannot
# open shared object file"), so EGL never inits and Weston falls
# back to pixman. Proven by the 624b0318 guest boot log. Stage it
# (versioned name — glob) and fail loudly without it.
GALLIUM_LIB="$(ls "$SYSROOT"/usr/lib/x86_64-linux-gnu/libgallium-*.so 2>/dev/null | head -n 1)"
[ -n "$GALLIUM_LIB" ] || { echo "error: no libgallium staged (install libgl1-mesa-dri)" >&2; exit 1; }
cp "$GALLIUM_LIB" "$STAGE/usr/lib/x86_64-linux-gnu/$(basename "$GALLIUM_LIB")"
# libgallium links libLLVM.so.20.1, which the copy-closure misses the
# same way — proven by the e0cc1537 guest boot log ("failed to open
# dri: libLLVM.so.20.1: cannot open shared object file"). Staging one
# .so per failure never ends (libLLVM alone pulls libffi, libedit,
# libzstd, libxml2, libicu*, ...), so close the whole Mesa dependency
# set at build time instead: run ldd over every staged Mesa lib and
# copy each resolved dependency out of the sysroot (ldd reports the
# full transitive closure), then fail loudly if anything is still
# unresolved. The staged libs all live in the lib dir the loader
# already searches, so the soname basename is the right target.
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
for d in "$SYSROOT"/usr/lib/x86_64-linux-gnu/libweston-*; do
  if [ -d "$d" ]; then
    rel="usr/lib/x86_64-linux-gnu/$(basename "$d")"
    mkdir -p "$STAGE/usr/lib/x86_64-linux-gnu"
    cp -a "$d" "$STAGE/$rel"
  fi
done
# Weston 13's GL renderer is a loadable module, NOT built into
# libweston — the pixman renderer IS built in, which is why the
# pixman fallback always works while GL never starts. The
# libweston-* dir copy above should have brought it, but the
# b8956218 guest proved it absent — weston.log: "Failed to load
# module: .../libweston-13/gl-renderer.so: cannot open shared
# object file" → "failed to initialize egl" → "fatal: failed to
# create compositor backend". Stage it explicitly (it ships in
# libweston-13-0) and fail loudly without it.
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libweston-13/gl-renderer.so" ] || { echo "error: missing gl-renderer.so (install libweston-13-0)" >&2; exit 1; }
cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libweston-13/gl-renderer.so" "$STAGE/usr/lib/x86_64-linux-gnu/libweston-13/gl-renderer.so"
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
# Camera (camd): uvcvideo + videodev + videobuf2-* — the UVC webcam
# stack for the GF65's camera. Without them there is no /dev/video0
# at all and camd can only report available:false. QEMU has no
# camera either way; the modules are harmless there (nothing probes
# them) and the dep closure resolves via modinfo.
# NOTE: no videobuf2-core — Linux 6.8 folded it into videobuf2-v4l2
# (CONFIG_VIDEOBUF2_CORE=m builds no .ko; nothing depends on it —
# verified via modinfo on the 6.8.0-151-generic tree), so requesting
# it makes the build fail with "module videobuf2-core not found".
# Installer v2: usb-storage + uas + sd_mod — the USB storage stack.
# Without them the live system cannot see a USB disk at all (no
# /dev/sd*, no /sys/block/sda): the portable install target is
# unprovable in QEMU and unusable on real hardware. xhci-hcd is
# built into the kernel; xhci-pci was already staged. The dep
# closure (scsi_mod) resolves via modinfo.
# AI relay 1a: wireguard — the in-kernel WireGuard module the
# Tailscale mesh runs on. It lives in the BASE linux-modules
# package (not -extra), CONFIG_WIREGUARD=m, so no new apt install
# is needed to obtain it; the dep closure (libcurve25519-generic,
# udp_tunnel, ip6_udp_tunnel, libchacha20poly1305,
# curve25519-x86_64) resolves via modinfo. The build fails loudly
# if the module is absent — that is the verification.
# dGPU (nouveau): the GF65's HDMI port is wired to the NVIDIA dGPU
# (GTX 16-series, TU116/TU117) — the Intel card only has the
# internal panel, so without this there is no second /dev/dri/card*
# at all and the TV can never be claimed (no signal, even with the
# cable in at boot). nouveau is a module in linux-modules-extra
# (CONFIG_DRM_NOUVEAU=m); stage-modules.py pulls its dep closure
# (ttm/drm_gpuvm/drm_exec/gpu-sched/drm_ttm_helper/mxm-wmi) via
# modinfo. It must come after i915 so Intel keeps fb0/console. The
# signed Falcon firmware it needs on Turing is staged by
# stage-firmware.py (nvidia/tu116/ + nvidia/tu117/) — the module
# alone is not sufficient. The build fails loudly if the module is
# absent — that is the verification.
python3 "$ROOT/image/stage-modules.py" "$SYSROOT" "$kernel_version" "$STAGE" \
  virtio-gpu usbhid hid-generic xhci-pci virtio-blk virtio-net ext4 \
  i915 nouveau iwlwifi iwlmvm mac80211 cfg80211 nvme alx \
  snd-hda-intel snd-hda-codec-realtek snd-hda-codec-generic snd-hda-codec-hdmi \
  uvcvideo videodev videobuf2-common videobuf2-memops videobuf2-v4l2 \
  i2c-hid-acpi i2c-hid hid-multitouch intel-lpss-pci \
  nls_iso8859-1 nls_utf8 \
  usb-storage uas sd_mod \
  wireguard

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
# Dedupe the stage libraries once ALL staging is done: the explicit
# Mesa/Weston steps above copy libraries to /usr/lib/... that the
# closure already staged under /lib/... (libicudata.so.74 alone is
# ~29 MB raw), plus nested copies like libweston-13/libweston-13/.
# The copy-closure runs dedupe too, but only over what they staged.
python3 "$ROOT/image/copy-closure.py" --dedupe-only "$STAGE"
ldconfig -r "$STAGE" 2>/dev/null || echo "warning: ldconfig -r failed (continuing)" >&2

# videod: the in-stage closure proof (mirroring the Genesis
# script's compositor check — its ffmpeg libs live in
# /usr/local/lib in the stage, on the loader's path via ld.so.conf
# + ldconfig; the --library-path below lists the stage lib dirs
# explicitly, so a library the closure missed can only resolve to
# a host path, which fails).
_VIDEOD_STAGED_LIST="$("$STAGE/lib64/ld-linux-x86-64.so.2" --list --library-path "$STAGE/usr/lib/x86_64-linux-gnu:$STAGE/lib/x86_64-linux-gnu:$STAGE/usr/local/lib" "$STAGE/usr/local/bin/sevyn-videod" 2>&1)"
_VIDEOD_STAGED_MISSING="$(printf '%s\n' "$_VIDEOD_STAGED_LIST" | grep '=> not found' || true)"
if [ -n "$_VIDEOD_STAGED_MISSING" ]; then
  echo "error: staged sevyn-videod has unresolved libraries inside the stage (incomplete closure):" >&2
  echo "$_VIDEOD_STAGED_MISSING" >&2
  exit 1
fi
_VIDEOD_STAGED_OUTSIDE="$(printf '%s\n' "$_VIDEOD_STAGED_LIST" | grep '=>' | grep -v "=> $STAGE/" || true)"
if [ -n "$_VIDEOD_STAGED_OUTSIDE" ]; then
  echo "error: staged sevyn-videod resolves libraries outside the stage (closure incomplete):" >&2
  echo "$_VIDEOD_STAGED_OUTSIDE" >&2
  exit 1
fi
echo "videod stage verified: sevyn-videod staged, closure resolves in-stage"
# ffmpeg + videod size (first-party video): report the staged sizes
# and trip on growth. Measured 2026-12-05 (ffmpeg 8.1.2 minimal
# configure, sandbox build): ffmpeg libs 8,423,104 bytes
# (libavcodec 4,599,832 + libavformat 726,656 + libavutil 1,010,520
# + libswscale 1,948,432 + libswresample 137,664 — measured on the
# final build with the udp protocol enabled; libavformat grew by
# 12,472 bytes for udp.o vs the no-udp build), videod binary
# unmeasured here (v2/video/videod.c is the videod piece's file —
# this build has not compiled it yet). The 32 MiB tripwire is ~4x
# the measured ffmpeg total — it catches a configure drift (an
# encoder or decoder enabled by accident) long before the 2 GiB
# release-asset cap can notice. This image has no .gz cap check of
# its own (the nightly publishes the Genesis image, whose script
# carries the cap check) — the tripwire is the per-component guard
# here.
FFMPEG_STAGED_BYTES="$(find "$STAGE/usr/local/lib" -name 'libav*.so*' -type f -exec stat -c %s {} \; | awk '{s+=$1} END {print s+0}')"
VIDEOD_STAGED_BYTES="$(stat -c %s "$STAGE/usr/local/bin/sevyn-videod")"
VIDEO_STAGED_BYTES=$((FFMPEG_STAGED_BYTES + VIDEOD_STAGED_BYTES))
echo "video staged: ffmpeg libs $FFMPEG_STAGED_BYTES bytes + videod $VIDEOD_STAGED_BYTES bytes = $VIDEO_STAGED_BYTES bytes"
VIDEO_STAGED_CAP=33554432
if [ "$VIDEO_STAGED_BYTES" -gt "$VIDEO_STAGED_CAP" ]; then
  echo "error: staged ffmpeg libs + videod are $VIDEO_STAGED_BYTES bytes, over the $VIDEO_STAGED_CAP tripwire — the minimal configure drifted (see the ffmpeg section above)" >&2
  exit 1
fi

cp "$ROOT/image/weston.ini" "$STAGE/etc/xdg/weston/weston.ini"

cat >"$STAGE/init" <<'EOF'
#!/bin/busybox sh
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
/bin/busybox mount -t devtmpfs devtmpfs /dev
/bin/busybox mount -t tmpfs tmpfs /run
# M11: efivarfs, so the installer's efibootmgr can register the
# SevynOS boot entry (inst_register_boot_entry needs
# /sys/firmware/efi/efivars). Without it the entry is never created
# and only the BOOTX64.EFI fallback boots the new ESP. Best-effort:
# a non-UEFI boot has no efivars directory at all.
if [ -d /sys/firmware/efi/efivars ]; then
  /bin/busybox mount -t efivarfs efivarfs /sys/firmware/efi/efivars 2>/dev/null || echo "M11 init: efivarfs mount failed"
fi
mkdir -p /run /tmp
# Chromium uses /dev/shm for shared memory (even with
# --disable-dev-shm-usage the renderer maps small shm files).
mkdir -p /dev/shm
/bin/busybox mount -t tmpfs -o size=256M tmpfs /dev/shm 2>/dev/null || echo "M5 init: /dev/shm mount failed"
echo "SevynOS v2 - M13 image (compositor + RN shell + app runtime + system updates + system apps + Sevyn Code + AI connector + connectivity + Chromium browser + bare-metal boot + desktop polish + dual-boot installer + browser embed)"
# M11: /usr/sbin (the wifi PATH fix — the daemon spawns
# wpa_supplicant/wpa_cli by bare name, and they live in /usr/sbin).
export PATH=/usr/local/bin:/usr/bin:/bin:/sbin:/usr/sbin
export XDG_RUNTIME_DIR=/run
export WAYLAND_DISPLAY=wayland-0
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
VERSION=$(cat /usr/share/sevyn/os-version 2>/dev/null || echo unknown)
echo "M4 init: boot slot=${SLOT:-?} version=$VERSION"
# M9 ESP-sync proof: a test feed's marker initramfs carries
# /m9-esp-marker; print it to the console (serial) so the harness
# can prove the NEW initramfs booted (the Terminal's `files cat`
# output never reaches the serial log — it renders to the screen).
if [ -f /m9-esp-marker ]; then cat /m9-esp-marker; fi
/usr/lib/systemd/systemd-udevd &
echo "M7 init: udevd started @ $(cut -d" " -f1 /proc/uptime)s"
/usr/bin/udevadm trigger --action=add --subsystem-match=block 2>/dev/null || echo "M7 init: block trigger failed"
DATA_DEV=""
# M11: the installed GRUB entry carries sevyn.data=PARTUUID=<uuid>
# (or a device path) so init mounts the right data partition when
# another SevynOS install's SEVYN_DATA label is also present.
# Tried FIRST, before /dev/vda and the label lookup.
for a in $(cat /proc/cmdline); do case "$a" in sevyn.data=*) DATA_ARG=${a#sevyn.data=};; esac; done
if [ -n "${DATA_ARG:-}" ]; then
  case "$DATA_ARG" in
    PARTUUID=*)
      # Resolve with blkid (reads the partition table directly),
      # NOT /dev/disk/by-partuuid/<uuid>: that udev symlink may not
      # exist yet when init runs (udevadm trigger is async), and a
      # mount of a nonexistent path fails outright. blkid is in the
      # image at /usr/sbin/blkid. Poll up to 10s: blkid scans /dev,
      # and the NVMe device nodes may not exist yet when init first
      # runs (the udev trigger is async). Fall back to the symlink
      # path if neither appears.
      # CASE: the pin carries the UUID in UPPERCASE (sgdisk), but
      # blkid matches PARTUUID case-sensitively against its
      # lowercase form, and udev's by-partuuid symlinks are
      # lowercase too — so lowercase the UUID first, or BOTH the
      # blkid query and the symlink path miss.
      _uuid=${DATA_ARG#PARTUUID=}
      _uuid=$(printf '%s' "$_uuid" | /bin/busybox tr 'A-Z' 'a-z')
      _i=0
      while [ -z "$DATA_DEV" ] && [ "$_i" -lt 100 ]; do
        DATA_DEV=$(/usr/sbin/blkid -t "PARTUUID=$_uuid" -o device 2>/dev/null)
        if [ -z "$DATA_DEV" ] && [ -e "/dev/disk/by-partuuid/$_uuid" ]; then
          DATA_DEV=/dev/disk/by-partuuid/$_uuid
        fi
        [ -z "$DATA_DEV" ] && sleep 0.1
        _i=$((_i + 1))
      done
      [ -z "$DATA_DEV" ] && DATA_DEV=/dev/disk/by-partuuid/$_uuid
      ;;
    *) DATA_DEV=$DATA_ARG ;;
  esac
  echo "M11 init: sevyn.data=$DATA_ARG -> $DATA_DEV"
fi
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
    /usr/sbin/wpa_supplicant -B -i "$iface" -c /data/wifi/wpa_supplicant.conf -Dnl80211 2>/dev/null && echo "M9 init: wpa_supplicant started on $iface" || echo "M9 init: wpa_supplicant failed on $iface (continuing)"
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
# System clock (GF65: CMOS RTC reads 2010-01-03): NTP-sync now that
# the network is up (DHCP ran above) and statusd is running — the
# clock must be right before Genesis starts, or Chromium fails
# every HTTPS page with ERR_CERT_DATE_INVALID. Backgrounded +
# best-effort: a failed sync never fails the boot (the shell
# re-syncs hourly via its own timer, and `sevyn time sync`
# covers it by hand).
( /usr/local/bin/sevyn time sync >/tmp/sevyn-time-sync.log 2>&1 && echo "SEVYN_TIME_SYNCED $(head -n 1 /tmp/sevyn-time-sync.log)" || echo "SEVYN_TIME_SYNC_FAILED" ) &
# App daemon next: seeds the registry from pristine on first boot and
# owns /run/sevyn-apps.sock. The shell connects to it for its dock
# list and launches; the harness drives it over /dev/ttyS2.
/usr/local/bin/sevyn-appd &
# AI daemon (M4.5): owns /run/sevyn-ai.sock. Starts after appd +
# statusd so its first ASK can reach both. The harness drives it over
# /dev/ttyS4; the Terminal and Settings drive it through `sevyn ai`.
/usr/local/bin/sevyn-aid &
# commsd (M10): owns /run/sevyn-comms.sock (Matrix account, E2EE,
# call signaling). Starts after appd + statusd so its first STATUS
# can reach both; the apps drive it through `sevyn comms`. The
# Chromium media bridge runs per call from
# /usr/share/sevyn/chromium/chrome with the bridge page at
# /usr/share/sevyn/comms/bridge.html. Account + crypto store under
# /data/comms/ (0600, root-only). Its log goes to /data/logs/
# commsd.log — /data is the persistent data disk, so the log survives
# a reboot/poweroff (a /tmp log would be destroyed with the guest);
# the console only gets a one-line start marker.
# comms mocks (M10): test doubles, never system services — they
# start ONLY when the kernel cmdline carries sevyn.mockcomms=1
# (the M10 check boots with it). The mock Matrix homeserver on
# 127.0.0.1:7071 + the mock ACS/IMS (SIP 5060, MSRP 5061) let the
# check prove messaging, E2EE, calls, and the RCS skeleton with no
# network and no real accounts. Fake media follows the same flag:
# the check has no camera/mic, so the bridge uses the synthetic
# device; real hardware uses the real camera/mic.
for a in $(cat /proc/cmdline); do case "$a" in sevyn.mockcomms=*) MOCKCOMMS=${a#sevyn.mockcomms=};; esac; done
mkdir -p /data/comms /data/logs
/usr/share/sevyn/comms/node /usr/share/sevyn/comms/commsd.mjs \
  --bridge chromium --chrome /usr/share/sevyn/chromium/chrome \
  --bridge-page /usr/share/sevyn/comms/bridge.html \
  --fake-media "${MOCKCOMMS:-0}" >/data/logs/commsd.log 2>&1 &
echo "M10 init: commsd started @ $(cut -d" " -f1 /proc/uptime)s"
if [ "${MOCKCOMMS:-0}" = "1" ]; then
  /usr/share/sevyn/comms/node /usr/share/sevyn/comms-mock/mock-matrix.js >/dev/console 2>&1 &
  /usr/share/sevyn/comms/node /usr/share/sevyn/comms-mock/mock-acs.js >/dev/console 2>&1 &
  # Second commsd for the peer user (bob): the check logs bob in
  # against it with `sevyn comms --socket /tmp/commsd-bob.sock ...`
  # (the Terminal has no shell env assignment, so the socket rides
  # on the command line). Same Chromium bridge + fake media as the
  # system daemon; its log goes to /data/logs/commsd-bob.log.
  mkdir -p /tmp/comms-bob
  /usr/share/sevyn/comms/node /usr/share/sevyn/comms/commsd.mjs \
    --socket /tmp/commsd-bob.sock --data /tmp/comms-bob \
    --bridge chromium --chrome /usr/share/sevyn/chromium/chrome \
    --bridge-page /usr/share/sevyn/comms/bridge.html \
    --fake-media 1 >/data/logs/commsd-bob.log 2>&1 &
  echo "M10 init: comms mocks started (sevyn.mockcomms=1)"
fi
# camd (native camera): owns /run/sevyn-camera.sock (V4L2 capture,
# MJPEG passthrough or YUYV->JPEG). Starts after commsd; the apps
# drive it through `sevyn camera` and the RN host camera adapter
# talks to its socket directly. No Chromium, no ffmpeg — the daemon
# is the whole capture path. The synthetic source starts ONLY when
# the kernel cmdline carries sevyn.syntheticcamera=1 (the camera
# check boots with it — QEMU has no camera); real hardware runs
# the real device, and a device without one reports
# available:false. Its log goes to /data/logs/camd.log.
for a in $(cat /proc/cmdline); do case "$a" in sevyn.syntheticcamera=*) SYNTHCAM=${a#sevyn.syntheticcamera=};; esac; done
mkdir -p /data/camera /data/photos /data/logs
if [ "${SYNTHCAM:-0}" = "1" ]; then
  /usr/local/bin/sevyn-camd --synthetic >/data/logs/camd.log 2>&1 &
  echo "camd init: synthetic camera started (sevyn.syntheticcamera=1)"
else
  /usr/local/bin/sevyn-camd >/data/logs/camd.log 2>&1 &
  echo "camd init: camd started @ $(cut -d" " -f1 /proc/uptime)s"
fi
# audiod (native audio service): owns /run/sevyn-audio.sock (decodes
# local audio files in-process, plays PCM to the HDA device through
# ALSA). Starts after commsd so its first STATUS can answer while
# the shell comes up; the apps drive it through `sevyn music` and
# the host media adapter. Its log goes to /data/logs/audiod.log —
# /data is the persistent data disk, so the log survives a reboot
# (a /tmp log would be destroyed with the guest); the console only
# gets a one-line start marker. (/data/logs already exists — the
# commsd block above creates it.)
/usr/local/bin/sevyn-audiod >/data/logs/audiod.log 2>&1 &
echo "audiod started @ $(cut -d" " -f1 /proc/uptime)s"
# castd (casting): AirPlay/Chromecast/DLNA discovery + senders on
# the comms Node runtime. Best-effort like commsd: no LAN means an
# empty target list, never a boot failure. Log on /data like the
# other daemons.
/usr/share/sevyn/comms/node /usr/share/sevyn/cast/castd.mjs \
  >/data/logs/castd.log 2>&1 &
echo "castd started @ $(cut -d" " -f1 /proc/uptime)s"
# videod (first-party video): owns /run/sevyn-video.sock (decodes
# local + HLS video into the /sevyn-video-<id> SHM segments and the
# /sevyn-video-audio ring). Starts after audiod — videod sends
# VIDEOSTART/VIDEOSTOP to audiod around playback, so audiod must
# already be listening. A missing audiod is best-effort for videod,
# not fatal: the ring still advances, the host just hears nothing.
# Its log goes to /data/logs/videod.log — /data is the persistent
# data disk, so the log survives a reboot; the console only gets a
# one-line start marker. (/data/logs already exists — the commsd
# block above creates it.)
/usr/local/bin/sevyn-videod >/data/logs/videod.log 2>&1 &
echo "videod started @ $(cut -d" " -f1 /proc/uptime)s"
# tailscaled (AI relay 1a): the Tailscale daemon for the mesh the
# cloud agent reaches the device over. Starts after DHCP (it needs
# the network to reach the control plane) and after sevyn-updated /
# sevyn-statusd, in the same style as commsd/camd/audiod.
# --statedir /data/tailscale: state MUST live on /data — the node
# key + control-plane state must survive a reboot (R6), and
# tailscaled's default /var/lib/tailscale sits in the initramfs
# root, which does not persist. The socket stays on /run (tmpfs,
# recreated at boot). Log to /data/logs/tailscaled.log, same as
# the other daemons. No join happens here unless the user already
# joined: 1b re-joins from the /data/ai/relay.json marker below,
# and until a first join `tailscale status` reports "Logged out.".
# NO RESTART (known gap): init has no supervisor — if tailscaled
# dies it stays dead until reboot. A watchdog is a follow-up; the
# daemon's death is at least visible in its log + the missing
# socket, and `sevyn tailscale status` reports it as unreachable.
# DNS note: tailscaled with DNS acceptance on would rewrite
# /etc/resolv.conf to its MagicDNS resolver and fight udhcpc's
# rewrites on every DHCP renewal — there is no DNS manager in the
# image to arbitrate. The 1b join therefore defaults to
# `tailscale up --accept-dns=false` (keep DHCP DNS, address the
# device by its 100.x tailnet IP, give up MagicDNS names).
mkdir -p /data/tailscale /data/logs
TAILSCALED_VERSION=$(/usr/local/bin/tailscaled --version 2>/dev/null | head -n 1)
echo "TAILSCALE tailscaled ${TAILSCALED_VERSION:-unknown}"
/usr/local/bin/tailscaled --statedir /data/tailscale >/data/logs/tailscaled.log 2>&1 &
echo "tailscaled started @ $(cut -d" " -f1 /proc/uptime)s"
# AI relay 1b: re-join on boot (R6) — the /data/ai/relay.json marker
# written by `sevyn tailscale up` is the user's persisted intent to
# stay on the tailnet. If it exists, re-run `tailscale up` with the
# stored login server (no auth key needed — the node key in
# /data/tailscale re-authenticates) and --accept-dns=false (keep DHCP
# DNS; see the DNS note above). Backgrounded with a retry loop, so a
# slow daemon or a failing control plane cannot stall boot; the
# result lands on the console (TAILSCALE re-join rc=) and in
# tailscaled.log. A `sevyn tailscale down` removes the marker, so a
# left tailnet stays left. The login server is pulled out of the
# marker JSON with sed — the CLI writes it in a fixed format, so the
# single-line pattern is stable.
if [ -f /data/ai/relay.json ]; then
  (
    LOGIN_SERVER=$(sed -n 's/.*"login_server": *"\([^"]*\)".*/\1/p' /data/ai/relay.json)
    if [ -n "$LOGIN_SERVER" ]; then
      echo "TAILSCALE re-joining $LOGIN_SERVER"
      RC=1
      I=0
      while [ "$I" -lt 5 ]; do
        /usr/local/bin/tailscale up --login-server "$LOGIN_SERVER" --accept-dns=false >>/data/logs/tailscaled.log 2>&1
        RC=$?
        if [ "$RC" -eq 0 ]; then
          break
        fi
        I=$((I + 1))
        sleep 2
      done
      echo "TAILSCALE re-join rc=$RC"
    fi
  ) &
fi
# AI relay 2: the relay agent (R6) — start it when the user enabled
# it (`sevyn ai relay on` writes /data/ai/relay-agent.json). The
# bind address comes from the tailnet (`tailscale ip -4`); the
# backgrounded re-join above may still be in flight, so the address
# may not exist yet — and if it does, the interface may not be fully
# up. The agent retries its bind for up to 60s on failure, so a
# slow re-join does not lose the agent; if `tailscale ip` gives
# nothing at all, log and skip starting (the agent has no transport
# without the mesh — starting it would fail outright). No restart
# (same known gap as tailscaled): if the agent dies it stays dead
# until reboot, visible in its log + the missing pidfile, and
# `sevyn ai relay status` reports it as not running.
if [ -f /data/ai/relay-agent.json ]; then
  RELAY_IP=$(/usr/local/bin/tailscale ip -4 2>/dev/null | head -n 1 || true)
  if [ -n "$RELAY_IP" ]; then
    echo "RELAY agent starting (bind $RELAY_IP:17893)"
    /usr/local/bin/sevyn-relay --bind "$RELAY_IP" --port 17893 >/data/logs/sevyn-relay.log 2>&1 &
  else
    echo "RELAY agent not started: no tailnet address yet (re-join still in flight?)"
  fi
fi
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
# CPU-only software GL (M12, Kevon 2026-11-13: SevynOS must run on
# CPU-only devices): this image has no 3D-capable GPU — virtio-gpu
# exposes dumb scanout buffers only (no virgl) — so Mesa must use its
# software driver. LIBGL_ALWAYS_SOFTWARE makes Mesa's loader pick
# swrast (llvmpipe) for every EGL/GBM context: Weston's GL renderer
# and the host's EGL presenter both render in software into the
# virtio-gpu dumb buffers, which is exactly the shape a real CPU-only
# machine has (basic display controller, no GPU). The virgl route is
# dead in CI: -display egl-headless needs a host DRM render node and
# GitHub runners have none (QEMU fails to start: "egl: no drm render
# node available"). On hardware WITH a real GPU the nightly's init
# must not set this unconditionally — it is the CPU-only path.
export LIBGL_ALWAYS_SOFTWARE=1
# M12 Genesis: Mesa's loader picks the DRI driver from the DRM
# device's kernel name — virtio-gpu maps to virtio_gpu_dri.so (the
# virgl driver), which cannot create a screen with no virgl cap
# sets, so eglGetDisplay returns EGL_NO_DISPLAY ("failed to create
# display" in weston.log) and GL never starts. LIBGL_ALWAYS_SOFTWARE
# does NOT change which driver binary loads, so it cannot fix this.
# MESA_LOADER_DRIVER_OVERRIDE=kms_swrast forces Mesa's software
# rasterizer for KMS devices (llvmpipe rendering into the
# virtio-gpu dumb buffers) — the driver this CPU-only path needs.
export MESA_LOADER_DRIVER_OVERRIDE=kms_swrast
# M12 root cause #6 (PROVEN 2026-11-14 from the 1524409a boot log's
# LD_DEBUG trace): libEGL and gl-renderer load, but Mesa never
# dlopens ANY dri driver — eglGetDisplay(EGL_DEFAULT_DISPLAY) fails
# before driver selection. With no EGL_EXT_platform_base, Weston
# falls back to eglGetDisplay, and Mesa cannot pick a platform on
# its own. EGL_PLATFORM=gbm selects the GBM platform explicitly:
# Mesa opens /dev/dri/card0 via GBM and loads the driver for that
# fd (kms_swrast, via the override above) — the software path.
export EGL_PLATFORM=gbm
# M12 Genesis: try the GL renderer first (GPU compositing); fall back
# to pixman if Weston cannot start on GL, so a GPU failure can never
# brick the boot. The active renderer is logged to the console for
# the M12 check (which FAILS if the fallback engaged — QEMU must
# prove GL init works via llvmpipe, forced by LIBGL_ALWAYS_SOFTWARE
# above, since there is no 3D device in this image).
GENESIS_RENDERER=gl
/usr/bin/weston --backend=drm-backend.so --renderer=gl --socket=wayland-0 \
  --config=/etc/xdg/weston/weston.ini --log=/tmp/weston.log &
WESTON_PID=$!
i=0
while [ ! -S /run/wayland-0 ] && kill -0 "$WESTON_PID" 2>/dev/null && [ "$i" -lt 150 ]; do sleep 0.1; i=$((i + 1)); done
if [ ! -S /run/wayland-0 ]; then
  echo "GENESIS weston GL renderer failed to start; falling back to pixman"
  kill "$WESTON_PID" 2>/dev/null
  # Wait for the GL Weston to actually exit before starting the
  # pixman one: seatd allows one client per VT-bound seat, and a
  # still-dying GL Weston holds the seat, so the pixman Weston's
  # client is rejected ("Device or resource busy") and the shell
  # host's Wayland connection is reset (M13 att1/att2 on #148).
  # A fixed 1 s sleep is not enough under TCG load.
  i=0
  while kill -0 "$WESTON_PID" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
  if kill -0 "$WESTON_PID" 2>/dev/null; then kill -9 "$WESTON_PID" 2>/dev/null || true; sleep 1; fi
  # Save the GL attempt's weston log before the pixman fallback
  # overwrites it: --log=/tmp/weston.log is shared, and /tmp is
  # tmpfs (lost on shutdown), so without this the GL failure's
  # reason never reaches any artifact. /data/logs rides the data
  # disk (in the CI artifact); the console dump puts it in the
  # boot log the check reads first.
  cp /tmp/weston.log /data/logs/weston-gl.log 2>/dev/null || true
  echo "--- weston GL attempt log (/tmp/weston.log) ---"
  cat /tmp/weston.log 2>/dev/null || echo "(no weston log)"
  GENESIS_RENDERER=pixman
  /usr/bin/weston --backend=drm-backend.so --renderer=pixman --socket=wayland-0 \
    --config=/etc/xdg/weston/weston.ini --log=/tmp/weston.log &
fi
i=0
while [ ! -S /run/wayland-0 ] && [ "$i" -lt 1800 ]; do sleep 0.1; i=$((i + 1)); done
echo "GENESIS weston renderer=$GENESIS_RENDERER"
if [ ! -S /run/wayland-0 ]; then
  echo "M4 init: Wayland socket never appeared; weston log:"
  cat /tmp/weston.log 2>/dev/null || echo "(no weston log)"
  exec /bin/busybox poweroff -f
fi
# M12 Genesis: sevyn.genesis=0 on the kernel cmdline forces the CPU
# painter (the fallback boot the M12 check proves). The host reads
# SEVYN_GENESIS; anything else means "try the GPU path".
case " $(cat /proc/cmdline 2>/dev/null) " in
  *" sevyn.genesis=0 "*) export SEVYN_GENESIS=0 ;;
esac
# The shell host: Hermes + Yoga + Wayland + Genesis GPU present path
# (CPU raster fallback). Its logLine
# writes to /dev/console (the serial the harness reads) AND stderr, so
# stderr is captured to a file for the READY wait while the serial keeps
# the live stream (LAUNCH lines, errors).
# M12 root cause #8 (PROVEN 2026-11-14 from Mesa's own egldisplay.c,
# _eglGetNativePlatform): EGL_PLATFORM takes precedence over
# native-display detection — with EGL_PLATFORM=gbm in the host's env,
# the host's eglGetDisplay(wl_display) is forced onto the GBM platform
# and Mesa reads the wl_display pointer as a gbm_device, so
# eglInitialize fails EGL_NOT_INITIALIZED (0x3001) before any driver
# loads (the 078bfc6a boot log: Weston runs the GL renderer, but the
# host prints "GENESIS EGL unavailable: eglInitialize failed
# (0x3001)"). EGL_PLATFORM=gbm is Weston's setting (it calls
# eglGetDisplay(EGL_DEFAULT_DISPLAY)); the host is a Wayland client
# and must not inherit it — unset it for the host launch only, so the
# host auto-detects Wayland from the wl_display pointer.
env -u EGL_PLATFORM /usr/local/bin/sevyn-rn-host 2>/tmp/sevyn-host.log &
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
# Stay alive; the harness powers us off via the status daemon.
while true; do sleep 3600; done
EOF
chmod +x "$STAGE/init"

(cd "$STAGE" && find . | cpio -o -H newc 2>/dev/null | gzip -9 >"$OUT/initramfs.cpio.gz")

# M7: the GPT USB-boot disk image (ESP + data partition) — built
# rootless by make-disk-image.py from the kernel + initramfs just
# produced. make-data-disk.py builds the data partition's ext4
# (A/B slots + slot-state) inside it.
# Sample media: stage the seed dir — the 7 test WAVs generated at
# build time (plain sine tones at the exact durations the audiod
# harness checks) at the seed root, the 7 committed sample JPEGs in
# photos/. The seed lands in /data via --seed-dir: WAVs at the /data
# root (audiod's SCAN is flat and Music scans /data) and photos in
# /data/photos (the Camera gallery's PHOTOS_DIR). set -eu fails the
# build if the generator or the copy fails, so a silent empty
# library can never ship.
SAMPLE_MEDIA="$BUILD_TMP/sample-media"
mkdir -p "$SAMPLE_MEDIA/photos"
python3 "$ROOT/audio/gen-test-media.py" "$SAMPLE_MEDIA"
cp "$ROOT/image/sample-media/photos/"*.jpg "$SAMPLE_MEDIA/photos/"
python3 "$ROOT/image/make-disk-image.py" \
  --kernel "$OUT/vmlinuz" \
  --initramfs "$OUT/initramfs.cpio.gz" \
  --version "$os_version" \
  --make-data-disk "$ROOT/image/make-data-disk.py" \
  --sysroot "$SYSROOT" \
  --seed-dir "$SAMPLE_MEDIA" \
  --out "$OUT/sevynos.img" \
  || { echo "error: disk image build failed" >&2; exit 1; }

echo "Built M13 image in $OUT (kernel $kernel_version, OS version $os_version)"
ls -l "$OUT"
