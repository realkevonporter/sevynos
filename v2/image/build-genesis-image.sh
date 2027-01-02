#!/bin/sh
# Build the standalone Genesis image: everything in the M13 image,
# except the compositor is Genesis (sevyn-compositor, standalone
# DRM/KMS) instead of Weston — Stage 3 of COMPOSITOR_PLAN.md.
# This is a FORK of build-m13-image.sh (same disk-assembly path,
# same daemons, same apps, same Mesa staging); the deltas are only:
# Genesis fetch + build + staging, no Weston staged or launched,
# and the sevyn.recovery=1 recovery console in init.
#
# Genesis changes over M13:
# - Genesis is fetched at the CURRENT pin (v2/image/genesis-pin.txt,
#   via fetch-genesis.sh — extracted-tree digest verified; SEVYN_GENESIS_SRC
#   overrides with a local checkout) and built with
#   `cargo build --release --locked` in the fetched tree
#   (compositor/Cargo.toml; Cargo.lock committed). The built
#   sevyn-compositor binary is staged at /usr/local/bin with its
#   .so closure via copy-closure.py, exactly the pattern the plan
#   prescribes — and the build FAILS LOUDLY if the binary is
#   missing, if any closure library is unresolved, or if a
#   system -dev package the build needs is absent (see the Genesis
#   section below for the list).
# - NO Weston anywhere in this image: no weston binary, no
#   drm-backend/desktop-shell, no weston.ini, no libweston, no
#   gl-renderer. Init launches `sevyn-compositor --standalone
#   --socket wayland-0` as the one and only compositor; a Genesis
#   failure never falls back to Weston — it lands on the recovery
#   console (RECOVERY.md).
# - sevyn.pixman=1 on the kernel cmdline forces the Pixman renderer
#   (Genesis --no-gles; the READY marker then reports
#   renderer=pixman). Init also prints a periodic `GENESIS RSS
#   <kib>` console line (VmRSS of the compositor, every 5 s) for the
#   check's memory step (Stage 3 budget: RSS <= 200 MB).
# - Recovery console (sevyn.recovery=1): the kernel cmdline flag
#   enters the recovery console directly, skipping the compositor
#   entirely. The same console is the landing place when the
#   compositor fails to start (3 attempts, log preserved between
#   them) or exits after starting (crash or clean shutdown — Stage 3
#   milestone 8). The console is busybox sh + the `sevyn` CLI on
#   /dev/console, with /tmp/genesis.log preserved to /data/logs/.
#   Marker on the console: SEVYN RECOVERY READY.
# - The nightly ships THIS image (switched from M13 in the Genesis
#   nightly switch, on Kevon's word): public-build.yml builds it and
#   publishes it as sevynos.img.gz. Its output is still
#   sevynos-genesis.img, never sevynos.img, so the two images cannot
#   be confused; the workflow renames it for the release.
# - genesis-check.mjs (forked from m13-check) proves this image in
#   QEMU: Genesis-live set, adoption geometry, pointer/keyboard
#   routing, move/resize, close killing Chromium, Chromium death,
#   recovery console boot (sevyn.recovery=1) + `sevyn` CLI answers,
#   the m12 regression, and a clean poweroff.
# - Image size budget: GitHub caps release assets at 2 GiB
#   (2,147,483,648 bytes) and the publish guard fails at >= cap — the
#   M13 nightly on main d479fdb7 failed exactly this way after sample
#   media grew the data disk ~32 MiB. This builder stages no sample
#   media and no Weston; the build fails loudly if
#   sevynos-genesis.img reaches the cap, and warns within 47 MiB of
#   it, so growth is visible before the next addition pushes it over.
#   ALSA config + the frost wallpaper ARE staged (parity with M13 —
#   the fork predates #177/#192, so they were missing); sample media
#   stays out — the raw image has ~30 MiB of headroom and the seed is
#   ~32.9 MiB (see the disk-image tail for the numbers).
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
#   that gets a lease (ethernet-named first, wifi last), plus a
#   wired link monitor (carrier wait at boot, DHCP on link-up,
#   retry with backoff, renewal at lease half-life). The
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
# Bluetooth (2026-12-12): bluez (bluetoothd + bluetoothctl) + dbus
# (dbus-daemon system bus — bluetoothd's transport; nothing else in
# the image speaks D-Bus) + bluez-alsa (bluealsad + the ALSA
# bluealsa PCM plugin audiod's A2DP route opens) staged with their
# .so closure. Kernel modules bluetooth/btusb/btintel (+dep closure)
# and the Intel ibt-* firmware (the GF65's Wireless-AC 9560 combo
# chip) stage alongside iwlwifi. Init starts dbus-daemon,
# bluetoothd, bluealsad (-p a2dp-source) and the `sevyn bt agent`
# pairing agent; bonds persist in /data/bluetooth bind-mounted
# onto /var/lib/bluetooth. `sevyn bt` (status/scan/pair/connect/
# disconnect/list/power) drives it from Settings + Control Center.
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
#   sevynos-genesis.img, update-signing-key.json (test mode only)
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
         "$SYSROOT/usr/sbin/iw" "$SYSROOT/usr/bin/b43-fwcutter"; do
  if [ ! -f "$f" ]; then
    echo "error: missing $f (install wpasupplicant, iw, b43-fwcutter)" >&2
    exit 1
  fi
done
# Bluetooth: bluetoothd + bluetoothctl (bluez), the system bus
# (dbus-daemon + system.conf + the bluez/bluealsa bus policies),
# bluealsad (bluez-alsa-utils) and its ALSA plugin
# (libasound2-plugin-bluez) + ALSA config snippet. Fail loudly —
# a silently Bluetooth-less image is exactly the SOON-toggle bug
# this staging replaces.
for f in "$SYSROOT/usr/libexec/bluetooth/bluetoothd" \
         "$SYSROOT/usr/bin/bluetoothctl" \
         "$SYSROOT/usr/bin/dbus-daemon" \
         "$SYSROOT/usr/share/dbus-1/system.conf" \
         "$SYSROOT/usr/share/dbus-1/system.d/bluetooth.conf" \
         "$SYSROOT/usr/share/dbus-1/system.d/bluealsa.conf" \
         "$SYSROOT/usr/bin/bluealsa" \
         "$SYSROOT/usr/lib/x86_64-linux-gnu/alsa-lib/libasound_module_pcm_bluealsa.so" \
         "$SYSROOT/etc/alsa/conf.d/20-bluealsa.conf"; do
  if [ ! -f "$f" ]; then
    echo "error: missing $f (install bluez, dbus, bluez-alsa-utils, libasound2-plugin-bluez)" >&2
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
# Genesis image: NO Weston is staged or launched (Stage 3 — the
# one and only shipping compositor is sevyn-compositor). seatd stays:
# Genesis opens DRM + input devices through the libseat session it
# provides. The wayland-protocols XMLs are the host's build inputs
# (genesis-presenter.cc), not Weston's.
for f in "$SYSROOT/usr/sbin/seatd" \
         "$SYSROOT/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml" \
         "$SYSROOT/usr/share/wayland-protocols/stable/presentation-time/presentation-time.xml"; do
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
# The game controller daemon: owns gamepad-class evdev nodes
# (classification + W3C standard mapping in services/gamepad-map.h),
# serves /run/sevyn-gamepad.sock (LIST/STATE/WATCH/RUMBLE). Pure
# libc; the kernel drivers it relies on are staged with the module
# list below (xpad, hid-playstation, hid-nintendo, hid-sony,
# hid-microsoft, uhid).
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-gamepadd" \
  "$ROOT/services/gamepadd.c"
# The location daemon: owns /run/sevyn-location.sock (GPS NMEA
# serial / manual / IP providers, watchers, geofences; Settings
# Location Services master switch enforced inside). Links OpenSSL
# for the IP provider's HTTPS lookup (libssl already staged).
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-locationd" \
  "$ROOT/services/locationd.c" -lssl -lcrypto -lm

# The loader + app daemon (M3): install/verify/uninstall .sevyn
# bundles, own the registry, seed it from pristine at first boot, and
# spawn one sandboxed host per running app. The loader links OpenSSL
# for Ed25519 signature verification (libssl-dev).
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-loader" \
  "$ROOT/loader/sevyn-loader.c" "$ROOT/loader/json.c" \
  "$ROOT/loader/verify.c" -lcrypto
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-appd" \
  "$ROOT/loader/sevyn-appd.c" "$ROOT/loader/json.c"
# The USB mount daemon: watches /sys/block for removable sticks and
# mounts them under /media/<label> so Files lists them (`sevyn files
# volumes` only reports what is already mounted — nothing else mounts
# a stick on insert). Pure libc, no new dependencies.
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-mountd" \
  "$ROOT/loader/sevyn-mountd.c"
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

# The openai-ai + gemini-ai backends (P9f): the same bridge for
# ChatGPT (OpenAI Chat Completions) and Gemini (generateContent).
# Same build as muse-ai (TLS + JSON + the agent loop); the keys
# live in /data/ai/openai-key and /data/ai/gemini-key, entered per
# device like the Muse key — never in the image. Their .limits
# files ship with the backends directory copy below.
gcc -O2 -Wall -Wextra -I"$ROOT/loader" -o "$BUILD_TMP/openai-ai" \
  "$ROOT/ai/openai-ai.c" "$ROOT/loader/json.c" -lssl -lcrypto
gcc -O2 -Wall -Wextra -I"$ROOT/loader" -o "$BUILD_TMP/gemini-ai" \
  "$ROOT/ai/gemini-ai.c" "$ROOT/loader/json.c" -lssl -lcrypto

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
[ -x "$BUILD_TMP/sevyn-relay" ] || { echo "error: sevyn-relay binary not built" >&2; exit 1; }
# sevyn-flash: native Samsung Download Mode tool for the Flash app
# (one-click phone flashing; zero deps, usbfs). MUST stage in the
# genesis image (nightly path) — it was only in build-m13-image.sh,
# so GF65 nightly 06bdf539 shipped the Flash app with no backend.
( cd "$ROOT/arm/sevyn-flash" && CARGO_TARGET_DIR="$BUILD_TMP/cargo-target-flash" \
    cargo build --release ) || { echo "error: sevyn-flash cargo build failed" >&2; exit 1; }
cp "$BUILD_TMP/cargo-target-flash/release/sevyn-flash" "$BUILD_TMP/sevyn-flash"
[ -x "$BUILD_TMP/sevyn-flash" ] || { echo "error: sevyn-flash binary not built" >&2; exit 1; }

# The game surface host (engine slice 2): sevyn-gamed renders an
# app's draw-list with wgpu (Vulkan where an ICD exists, GL/Mesa
# EGL otherwise — the image stages Mesa GL + swrast, no Vulkan
# ICD yet, so GL is the device path and llvmpipe the labeled
# software fallback) into /sevyn-game-<id> SHM for the Fabric
# SevynGameView. Release + --locked, scratch target dir (sudo
# root-owned reason as the relay). Binary is ~4.6 MB stripped,
# libc-only closure (EGL is dlopened by wgpu-hal) — inside the
# ESP/initramfs budget; the size gate below still decides.
# The crate lives in realkevonporter/sevyn-game-engine since
# 2026-12-25 (split from v2/game-engine); fetched by pin below,
# SEVYN_GAME_ENGINE_SRC overrides with a local checkout.
GAME_ENGINE_TREE="$(sh "$ROOT/image/fetch-game-engine.sh" tree "$BUILD_TMP/game-engine")" \
  || { echo "error: game engine fetch failed (see fetch-game-engine.sh)" >&2; exit 1; }
[ -f "$GAME_ENGINE_TREE/Cargo.toml" ] || { echo "error: fetched game engine tree has no Cargo.toml ($GAME_ENGINE_TREE)" >&2; exit 1; }
GAME_ENGINE_PIN="$(grep -v '^[[:space:]]*#' "$ROOT/image/game-engine-pin.txt" | grep -v '^[[:space:]]*$' | head -n 1)"
echo "Game engine pin: $GAME_ENGINE_PIN"
(
  cd "$GAME_ENGINE_TREE" || { echo "error: cannot cd to $GAME_ENGINE_TREE" >&2; exit 1; }
  CARGO_TARGET_DIR="$BUILD_TMP/cargo-target-game" \
    cargo build --release --locked --features wgpu --bin sevyn-gamed \
    || { echo "error: sevyn-gamed cargo build failed" >&2; exit 1; }
)
cp "$BUILD_TMP/cargo-target-game/release/sevyn-gamed" "$BUILD_TMP/sevyn-gamed"
[ -x "$BUILD_TMP/sevyn-gamed" ] || { echo "error: sevyn-gamed binary not built" >&2; exit 1; }
echo "sevyn-gamed built: $(ls -l "$BUILD_TMP/sevyn-gamed" | awk '{print $5}') bytes"
# Exec smoke + closure (2026-12-27 GF65: daemon unreachable all
# session; a binary that cannot exec in the image — missing
# loader/libc symbol — dies in the supervisor loop before it
# ever binds /run/sevyn-game.sock, and nothing in CI noticed).
# `cook --help` exercises exec + dynamic linking without a GPU.
_GAMED_MISSING="$(ldd "$BUILD_TMP/sevyn-gamed" 2>&1 | grep '=> not found' || true)"
[ -z "$_GAMED_MISSING" ] || { echo "error: sevyn-gamed has unresolved libraries: $_GAMED_MISSING" >&2; exit 1; }
"$BUILD_TMP/sevyn-gamed" cook --help >/dev/null \
  || { echo "error: sevyn-gamed exec smoke failed (cook --help)" >&2; exit 1; }
echo "sevyn-gamed exec smoke ok, closure complete"
# Slice 4: asset cook CLI (sevyn game cook -> sevyn-cook) for
# Sevyn Code's asset browser; same pinned tree, textures feature.
# ESP: sevyn-cook is not staged as its own binary —
# `sevyn game cook` forwards to `sevyn-gamed cook`
# (shared cook::run_cli; a second copy of the
# glTF/texture code cost ~0.45 MiB compressed and
# pushed the nightly over the legacy ESP peak).

# --- Genesis compositor (Stage 3) ---------------------------------------
# Fetch the pinned Genesis tree (fetch-genesis.sh verifies the
# extracted tree digest from v2/image/genesis-pin.txt;
# SEVYN_GENESIS_SRC overrides with a local checkout, validated the
# same way) and build sevyn-compositor from it — the documented
# build is `cargo build --release --locked` in compositor/
# (compositor/README.md; the plan's "Cargo in the image build + CI"
# section prescribes exactly this, plus staging the binary with its
# .so closure via copy-closure.py). The pin is NOT bumped here.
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
# .so symlinks, pixman-sys links -lpixman-1. The m13 CI apt list
# carries only libwayland-dev + libegl-dev of these, so check every
# one here and fail loudly with the exact apt line — a missing
# -dev package must never surface as a cryptic cargo/rustc error.
# (The workflow owns installing them; this script only verifies.)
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
# mid-build). Pin the build to the same toolchain the relay build
# above used, read from the sevynos pin file; the plan says "the
# image builder ensures the same toolchain", and this is that.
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
# build (same reason as the relay build above). RUSTUP_TOOLCHAIN is
# exported only inside this subshell, so no later step inherits it.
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

# The update daemon + CLI (M8): sevyn-updated owns the A/B slots and
# the feed check/download/apply flow; `sevyn` is the CLI (M4: update
# + shell + files + code verbs, REPL mode). The daemon links OpenSSL
# for Ed25519 feed verification; the CLI links it too (Phase 2:
# Ed25519 relay keypair generation; Sevyn ID PR 1: the CLI links
# -lssl for the `sevyn id` TLS token exchange; -lz for the
# `files extract` inflate (gap 41) — copy-closure stages libz.so.1
# with the binary, as it already does for camd).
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
# identical in build-m13-image.sh and in v2/image/video-check.mjs's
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
# ~1 MB) and started by init after commsd.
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
# One-shot ALSA probe (2026-12-22 no-audio regression): init runs
# it as root and as sevyn-web so a config/permission break names
# itself in the boot logs instead of silencing every app.
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-alsa-probe" \
  "$ROOT/audio/alsa-probe.c" -lasound \
  || { echo "error: sevyn-alsa-probe build failed" >&2; exit 1; }
[ -x "$BUILD_TMP/sevyn-alsa-probe" ] || { echo "error: sevyn-alsa-probe binary not built" >&2; exit 1; }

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
# Painter + CompositorBridge subset only. (PR 2: the browser bundle is
# native, so the dock launches this binary; the RN Browser stays in
# the bundle as the fallback.)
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
[ -f "$BUILD_TMP/shell-dist/ai-overlay.hbc" ] || { echo "error: ai-overlay.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/shell-dist/dialog.hbc" ] || { echo "error: dialog.hbc not built" >&2; exit 1; }

# --- build the app bundles (M4 + M5) --------------------------------------
# Terminal, Settings, Files are real apps with their own .hbc (M4);
# Browser is a real app with its own .hbc (M5); Camera is a real app
# with its own .hbc (native camd); Music is a Fabric (React Native)
# app bundled with Metro below (native audiod); Photos is a real app with its own .hbc
# (redesign, REPORT.md §7); the other three stock apps share the one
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
(cd "$APPS_DIR" && node build-app.mjs --entry files --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry browser --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry installer --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry camera --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry mini-player --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry comms --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry store --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry photos --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
(cd "$APPS_DIR" && node build-app.mjs --entry video --hermesc "$PREFIX/bin/hermesc" --out "$BUILD_TMP/app-dist")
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
cp "$ROOT/app-build/build-user-app.mjs" "$ROOT/app-build/react-native.js" "$ROOT/app-build/list-scroll.js" "$ROOT/app-build/shell-sdk.js" "$ROOT/app-build/agent-sdk.js" "$RN_TOOLCHAIN/"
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
# Settings is a Fabric (React Native) app (2026-12-11,
# src/settings/, mockup-locked rebuild): same Metro path as Music,
# extracted app.hbc feeds --settings-hbc + --settings-fabric below
# (renderer:"fabric", cli.exec/status.read, in-image).
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/src/settings" --out "$BUILD_TMP/settings-fabric.sevyn" --toolchain "$RN_TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$BUILD_TMP/settings-fabric.sevyn" ] || { echo "error: settings-fabric.sevyn not built" >&2; exit 1; }
mkdir -p "$BUILD_TMP/settings-fabric"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$BUILD_TMP/settings-fabric.sevyn" "$BUILD_TMP/settings-fabric"
grep -q '"renderer": *"fabric"' "$BUILD_TMP/settings-fabric/manifest.json" || { echo "error: settings manifest does not name renderer fabric" >&2; exit 1; }
cp "$BUILD_TMP/settings-fabric/app.hbc" "$BUILD_TMP/app-dist/settings.hbc"
# Messages is preinstalled (preinstalled-15, 2026-12-29): Fabric
# Metro bundle like Music/Settings, extracted hbc feeds
# --messages-hbc; Calls rides comms.hbc via --comms-hbc. Both land
# in pristine image-key signed by make-bundles.py stock loop.
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/src/messages" --out "$BUILD_TMP/messages-fabric.sevyn" --toolchain "$RN_TOOLCHAIN" --bundler metro --renderer fabric
[ -f "$BUILD_TMP/messages-fabric.sevyn" ] || { echo "error: messages-fabric.sevyn not built" >&2; exit 1; }
mkdir -p "$BUILD_TMP/messages-fabric"
python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$BUILD_TMP/messages-fabric.sevyn" "$BUILD_TMP/messages-fabric"
cp "$BUILD_TMP/messages-fabric/app.hbc" "$BUILD_TMP/app-dist/messages.hbc"
# Browser Fabric shell (Sevyn Browser, src/browser/ Safari shell over
# sevyn-webd/WPE): SEVYN_BROWSER_FABRIC default ON (Kevon flip
# 2026-12-12); =0 keeps --browser-native Chromium fallback.
SEVYN_BROWSER_FABRIC="${SEVYN_BROWSER_FABRIC:-1}"
BROWSER_BUNDLE_FLAG="--browser-native"
if [ "$SEVYN_BROWSER_FABRIC" = "1" ]; then
  BROWSER_BUNDLE_FLAG="--browser-fabric"
  SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/src/browser" --out "$BUILD_TMP/browser-fabric.sevyn" --toolchain "$RN_TOOLCHAIN" --bundler metro --renderer fabric
  [ -f "$BUILD_TMP/browser-fabric.sevyn" ] || { echo "error: browser-fabric.sevyn not built" >&2; exit 1; }
  mkdir -p "$BUILD_TMP/browser-fabric"
  python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$BUILD_TMP/browser-fabric.sevyn" "$BUILD_TMP/browser-fabric"
  grep -q '"renderer": *"fabric"' "$BUILD_TMP/browser-fabric/manifest.json" || { echo "error: browser manifest does not name renderer fabric" >&2; exit 1; }
  cp "$BUILD_TMP/browser-fabric/app.hbc" "$BUILD_TMP/app-dist/browser.hbc"
fi
[ -f "$BUILD_TMP/app-dist/app.hbc" ] || { echo "error: app.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/crash.hbc" ] || { echo "error: crash.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/terminal.hbc" ] || { echo "error: terminal.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/settings.hbc" ] || { echo "error: settings.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/files.hbc" ] || { echo "error: files.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/browser.hbc" ] || { echo "error: browser.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/installer.hbc" ] || { echo "error: installer.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/camera.hbc" ] || { echo "error: camera.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/music.hbc" ] || { echo "error: music.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/mini-player.hbc" ] || { echo "error: mini-player.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/comms.hbc" ] || { echo "error: comms.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/store.hbc" ] || { echo "error: store.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/photos.hbc" ] || { echo "error: photos.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/video.hbc" ] || { echo "error: video.hbc not built" >&2; exit 1; }
[ -f "$BUILD_TMP/app-dist/messages.hbc" ] || { echo "error: messages.hbc not built" >&2; exit 1; }
# Preinstalled-16 (Kevon, 2026-12-29): pristine is exactly Tokrah,
# Terminal, Browser, Files, Music, Photos, Video, Camera, Messages,
# Calls, Notes, Calendar, Calculator, Store, Settings, Mini Player.
# Installer alone goes to --standalone-out, never pristine.
python3 "$APPS_DIR/make-bundles.py" \
  --hbc "$BUILD_TMP/app-dist/app.hbc" \
  --crash-hbc "$BUILD_TMP/app-dist/crash.hbc" \
  --terminal-hbc "$BUILD_TMP/app-dist/terminal.hbc" \
  --settings-hbc "$BUILD_TMP/app-dist/settings.hbc" \
  --settings-fabric \
  --files-hbc "$BUILD_TMP/app-dist/files.hbc" \
  --browser-hbc "$BUILD_TMP/app-dist/browser.hbc" \
  $BROWSER_BUNDLE_FLAG \
  --installer-hbc "$BUILD_TMP/app-dist/installer.hbc" \
  --camera-hbc "$BUILD_TMP/app-dist/camera.hbc" \
  --music-hbc "$BUILD_TMP/app-dist/music.hbc" \
  --mini-player-hbc "$BUILD_TMP/app-dist/mini-player.hbc" \
  --store-hbc "$BUILD_TMP/app-dist/store.hbc" \
  --photos-hbc "$BUILD_TMP/app-dist/photos.hbc" \
  --video-hbc "$BUILD_TMP/app-dist/video.hbc" \
  --comms-hbc "$BUILD_TMP/app-dist/comms.hbc" \
  --messages-hbc "$BUILD_TMP/app-dist/messages.hbc" \
  --standalone-out "$BUILD_TMP/standalone" \
  --out "$BUILD_TMP/pristine" \
  --trusted-keys-dir "$BUILD_TMP/trusted-keys" \
  --signing-key-out "$BUILD_TMP/image-signing-key" \
  --test-bundles-dir "$BUILD_TMP/test-bundles"

# App-build toolchain deps BEFORE the Tokrah bundle (W6): the
# Fabric-mode Metro bundle resolves the vendored RN 0.88.1 runtime
# deps (@react-native/asset-utils, ...) from v2/app-build/node_modules
# (see v2/tokrah/metro.config.js), so install it before the bundle
# step below — the toolchain-staging block further down installs it
# too late (after the Tokrah bundle).
APP_BUILD_DIR="$ROOT/app-build"
if [ ! -d "$APP_BUILD_DIR/node_modules" ]; then
  (cd "$APP_BUILD_DIR" && npm ci --no-audit --no-fund)
fi

# --- Tokrah (W6: Fabric-mode bundle, re-staged into pristine) -------------
# Tokrah runs as a registry .sevyn app through Fabric. Bundled from
# TOKRAH_SRC (the Tokrah repo root — the CI workflow clones the private
# repo with TOKRAH_READ_TOKEN; without it the bundle is SKIPPED with a
# warning and Tokrah is left out of the image — install it from the
# Store instead). Metro bundles in Fabric mode (SEVYN_RENDERER=fabric),
# hermesc compiles to bytecode, make-tokrah-bundle.py packages
# tokrah.sevyn into pristine, and the raw hbc is staged at
# /usr/share/sevyn/tokrah/tokrah.hbc (what `sevyn tokrah run` falls
# back to). The bundle's API base is TOKRAH_API_URL (default https://prod.tokrah.app —
# the nightly serves the real prod API; the app's own default is https://prod.tokrah.app, read from
# EXPO_PUBLIC_API_URL at bundle time).
TOKRAH_SRC="${TOKRAH_SRC:-}"
if [ -z "$TOKRAH_SRC" ]; then
  if [ "${SEVYN_REQUIRE_TOKRAH:-0}" = "1" ]; then echo "error: TOKRAH_SRC unset but Tokrah is preinstalled (SEVYN_REQUIRE_TOKRAH=1)" >&2; exit 1; fi
  echo "warning: TOKRAH_SRC is not set — skipping the Tokrah bundle (tokrah.sevyn will not be in pristine; install Tokrah from the Store instead)" >&2
else
  [ -d "$TOKRAH_SRC/tokrah" ] || { echo "error: TOKRAH_SRC does not look like the Tokrah repo root (no tokrah/ under it): $TOKRAH_SRC" >&2; exit 1; }
  TOKRAH_APP="$TOKRAH_SRC/tokrah"
  TOKRAH_API_URL="${TOKRAH_API_URL:-https://prod.tokrah.app}"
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
  # Sign pristine tokrah.sevyn with the per-image key: unsigned, it
# could never refresh the installed same-stamp Store bundle, so
# embedded fixes (list-scroll #905) never reached the device.
python3 "$ROOT/tokrah/make-tokrah-bundle.py" --hbc "$BUILD_TMP/tokrah/app.hbc" --version "$TOKRAH_VERSION" --build 47 --renderer fabric --sign-key-prefix "$BUILD_TMP/image-signing-key" --out "$BUILD_TMP/pristine" --staged-hbc "$BUILD_TMP/tokrah-staged/tokrah.hbc" --fonts-dir "$TOKRAH_APP/node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons/Fonts"
  [ -f "$BUILD_TMP/pristine/tokrah.sevyn" ] || { echo "error: tokrah.sevyn not packaged" >&2; exit 1; }
fi

# --- App build toolchain (on-device app authoring) -------------------------
# `sevyn app build` runs on the device, so the image stages the
# toolchain it needs: esbuild + react + react-reconciler (npm ci,
# frozen lockfile, same versions as v2/apps) + the renderer sources.
# hermesc is staged separately below (pinned release tarball).
APP_BUILD_DIR="$ROOT/app-build"
if [ ! -d "$APP_BUILD_DIR/node_modules" ]; then
  (cd "$APP_BUILD_DIR" && npm ci --no-audit --no-fund)
fi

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
# Same block as build-m9-image.sh — the two image scripts are forks;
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
RN_TOOLCHAIN="$BUILD_TMP/rn-toolchain"
# Already staged by the Music Fabric build above; stage only if a
# future edit removes that block (cp -a into an existing
# node_modules would nest it).
if [ ! -d "$RN_TOOLCHAIN/node_modules" ]; then
  mkdir -p "$RN_TOOLCHAIN/stubs" "$RN_TOOLCHAIN/rn"
  cp "$ROOT/app-build/build-user-app.mjs" "$ROOT/app-build/react-native.js" "$ROOT/app-build/list-scroll.js" "$ROOT/app-build/shell-sdk.js" "$ROOT/app-build/agent-sdk.js" "$RN_TOOLCHAIN/"
  cp "$ROOT/app-build/build-metro.mjs" "$ROOT/app-build/metro.config.js" "$ROOT/app-build/babel.config.js" "$ROOT/app-build/env.js" "$RN_TOOLCHAIN/"
  cp "$ROOT/app-build/stubs/"*.js "$RN_TOOLCHAIN/stubs/"
  cp "$ROOT/app-build/rn/"*.js "$RN_TOOLCHAIN/rn/"
  cp -a "$APP_BUILD_DIR/node_modules" "$RN_TOOLCHAIN/node_modules"
  cp -a "$ROOT/rn/renderer" "$RN_TOOLCHAIN/renderer"
  cp "$ROOT/apps/src/host.ts" "$RN_TOOLCHAIN/host.ts"
  ln -s "$PREFIX/bin/hermesc" "$RN_TOOLCHAIN/hermesc"
fi
node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/test/rn-tictactoe" --out "$BUILD_TMP/test-bundles" --toolchain "$RN_TOOLCHAIN"
node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/test/rn-stubs" --out "$BUILD_TMP/test-bundles" --toolchain "$RN_TOOLCHAIN"
SEVYN_RN_VENDOR="$ROOT/rn/vendor/react-native-0.88" node "$RN_TOOLCHAIN/build-user-app.mjs" --src "$ROOT/apps/test/rn-tictactoe" --out "$BUILD_TMP/test-bundles/tictactoe-rn-metro.sevyn" --toolchain "$RN_TOOLCHAIN" --bundler metro
[ -f "$BUILD_TMP/test-bundles/tictactoe-rn.sevyn" ] || { echo "error: tictactoe-rn.sevyn not built" >&2; exit 1; }
[ -f "$BUILD_TMP/test-bundles/rn-stubs.sevyn" ] || { echo "error: rn-stubs.sevyn not built" >&2; exit 1; }
[ -f "$BUILD_TMP/test-bundles/tictactoe-rn-metro.sevyn" ] || { echo "error: tictactoe-rn-metro.sevyn not built" >&2; exit 1; }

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
# ESP slice 2 trim: crashpad handler ships unstripped (3.37 MB ->
# 2.15 MB stripped); the *.so find above never matched it.
strip --strip-all "$CHROMIUM_DIR/chrome_crashpad_handler" 2>/dev/null || true
# Reading-mode Google-Docs helper + DevTools inspector overlay
# resources are never loaded by the Browser embed.
rm -rf "$CHROMIUM_DIR/resources/accessibility" \
  "$CHROMIUM_DIR/resources/inspector_overlay"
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
# SwiftShader (software Vulkan, 5 MB raw / ~2 MB gz): real GPUs use
# Mesa/ANGLE GL; Chromium is the legacy engine post-WPE-flip and
# the initramfs is over the ESP budget with WPE staged.
rm -f "$CHROMIUM_DIR/libvk_swiftshader.so" "$CHROMIUM_DIR/vk_swiftshader_icd.json"
# ESP slice-1 trim: 200%-scale UI assets — the shell renders at 1x
# only (no fractional-scale protocol yet), Chromium falls back to
# the 100% pak.
rm -f "$CHROMIUM_DIR/chrome_200_percent.pak"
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

# --- hermesc (on-device app authoring) --------------------------------------
# The Hermes 0.13.0 release tarball (pinned + sha256-verified, same
# pattern as Tailscale). Only the `hermesc` binary is staged (3.9 MB,
# statically linked) — not hermes/hdb/hvm. `sevyn app build` runs it
# to compile bundled JS to .hbc. HERMES_TARBALL points at a local
# copy instead (same pattern as Chromium / code-server).
HERMES_VERSION="0.13.0"
HERMES_SHA256="aead6eb0b8f563bb022354352eae32dad96c933330b6c1941b6db17674ca68ae"
HERMES_TARBALL="${HERMES_TARBALL:-}"
if [ -z "$HERMES_TARBALL" ]; then
  HERMES_TARBALL="$BUILD_TMP/hermes-cli.tar.gz"
  curl -fsSL --retry 3 --retry-all-errors --retry-delay 5 -o "$HERMES_TARBALL" \
    "https://github.com/facebook/hermes/releases/download/v${HERMES_VERSION}/hermes-cli-linux.tar.gz" \
    || { echo "error: Hermes download failed" >&2; exit 1; }
fi
[ -f "$HERMES_TARBALL" ] || { echo "error: Hermes tarball not found: $HERMES_TARBALL" >&2; exit 1; }
echo "$HERMES_SHA256  $HERMES_TARBALL" | sha256sum -c - \
  || { echo "error: Hermes tarball sha256 mismatch" >&2; exit 1; }
mkdir -p "$BUILD_TMP/hermes-cli"
tar xzf "$HERMES_TARBALL" -C "$BUILD_TMP/hermes-cli"
[ -x "$BUILD_TMP/hermes-cli/hermesc" ] || { echo "error: Hermes tarball has no hermesc" >&2; exit 1; }
echo "hermesc $HERMES_VERSION staged ($(du -sh "$BUILD_TMP/hermes-cli/hermesc" | cut -f1))"

# --- WPE WebKit (Sevyn Browser, flag-gated) ------------------------------
# Prebuilt prefix pinned in wpe-pin.txt (built by us on KVM from pinned
# source; Ubuntu ships no WPE). SEVYN_STAGE_WPE default ON (Kevon
# flip 2026-12-12); init starts sevyn-webd unless sevyn.web=0.
# sha hard-fails — never stage unverified bytes.
SEVYN_STAGE_WPE="${SEVYN_STAGE_WPE:-1}"
WPE_PREFIX=""
if [ "$SEVYN_STAGE_WPE" = "1" ]; then
  WPE_PIN_LINE="$(grep -v '^[[:space:]]*#' "$ROOT/image/wpe-pin.txt" | grep -v '^[[:space:]]*$' | head -n 1)"
  WPE_VERSION="$(printf '%s' "$WPE_PIN_LINE" | awk '{print $1}')"
  WPE_ARTIFACT_URL="$(printf '%s' "$WPE_PIN_LINE" | awk '{print $3}')"
  WPE_ARTIFACT_SHA256="$(printf '%s' "$WPE_PIN_LINE" | awk '{print $4}')"
  case "$WPE_ARTIFACT_SHA256" in
    PLACEHOLDER*|"") echo "error: wpe-pin.txt artifact sha256 is still the placeholder — publish the KVM WPE build and fill the pin first" >&2; exit 1 ;;
  esac
  WPE_TARBALL="${WPE_TARBALL:-}"
  if [ -z "$WPE_TARBALL" ]; then
    WPE_TARBALL="$BUILD_TMP/wpe.tar.xz"
    curl -fsSL --retry 3 --retry-all-errors --retry-delay 5 -o "$WPE_TARBALL" "$WPE_ARTIFACT_URL" || { echo "error: WPE artifact download failed" >&2; exit 1; }
  fi
  [ -f "$WPE_TARBALL" ] || { echo "error: WPE artifact not found: $WPE_TARBALL" >&2; exit 1; }
  echo "$WPE_ARTIFACT_SHA256  $WPE_TARBALL" | sha256sum -c - || { echo "error: WPE artifact sha256 mismatch" >&2; exit 1; }
  mkdir -p "$BUILD_TMP/wpe"
  tar xf "$WPE_TARBALL" -C "$BUILD_TMP/wpe"
  WPE_PREFIX="$BUILD_TMP/wpe/usr/share/sevyn/wpe"
  ls "$WPE_PREFIX/lib"/libWPEWebKit-2.0.so.* >/dev/null 2>&1 || { echo "error: WPE artifact has no lib/libWPEWebKit-2.0.so.* under $WPE_PREFIX" >&2; exit 1; }
  [ -f "$WPE_PREFIX/lib/pkgconfig/wpe-webkit-2.0.pc" ] && [ -f "$WPE_PREFIX/include/wpe-webkit-2.0/wpe/webkit.h" ] || { echo "error: WPE artifact lacks include/ + lib/pkgconfig (sevyn-webd cannot compile; repackage keeping dev files, see wpe-pin.txt r2 note)" >&2; exit 1; }
  # .pc files hardcode the installed prefix; point them at the
  # extracted tree so pkg-config emits real -I/-L paths here.
  sed -i "s|/usr/share/sevyn/wpe|$WPE_PREFIX|g" "$WPE_PREFIX"/lib/pkgconfig/*.pc
  for f in "$SYSROOT/usr/bin/bwrap" "$SYSROOT/usr/bin/xdg-dbus-proxy" "$SYSROOT/usr/include/glib-2.0/glib.h"; do
    [ -e "$f" ] || { echo "error: missing $f (install bubblewrap xdg-dbus-proxy libglib2.0-dev + WPE runtime deps)" >&2; exit 1; }
  done
  make -C "$ROOT/browser-webd" BUILD="$BUILD_TMP/webd-build" WPE_PREFIX="$WPE_PREFIX" WPE_RPATH=/usr/share/sevyn/wpe/lib WPE_VERSION="$WPE_VERSION" PKG_CONFIG_PATH="$SYSROOT/usr/lib/x86_64-linux-gnu/pkgconfig:$SYSROOT/usr/share/pkgconfig" || { echo "error: sevyn-webd build failed" >&2; exit 1; }
  echo "WPE WebKit $WPE_VERSION staged ($(du -sh "$WPE_PREFIX" | cut -f1))"
fi

# --- stage the rootfs ------------------------------------------------------
mkdir -p "$STAGE/bin" "$STAGE/proc" "$STAGE/sys" "$STAGE/dev" "$STAGE/run" \
         "$STAGE/tmp" "$STAGE/data" "$STAGE/root/.local/share/code-server/User/snippets" \
         "$STAGE/usr/share/sevyn/code-seed/User/snippets" "$STAGE/usr/lib/git-core" \
         "$STAGE/usr/share/git-core" "$STAGE/etc/ssh" \
         "$STAGE/usr/local/bin" \
         "$STAGE/usr/share/sevyn/shell" "$STAGE/usr/share/sevyn/pristine" \
         "$STAGE/usr/share/sevyn/tokrah" \
         "$STAGE/usr/share/sevyn/code-server" \
         "$STAGE/usr/share/sevyn/chromium" "$STAGE/usr/share/sevyn/wpe" \
         "$STAGE/usr/share/sevyn/ai/backends" \
         "$STAGE/usr/share/sevyn/test-bundles" \
         "$STAGE/usr/share/sevyn/app-build" \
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
ln -s busybox "$STAGE/bin/gzip"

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
# Genesis: sevyn-compositor joins the closure (its libseat/libinput/
# libgbm/libdrm/libudev/libxkbcommon/libwayland-server/libpixman
# libs come along); Weston is NOT staged — no weston binary, no
# drm-backend, no desktop-shell, no weston-keyboard.
# videod's ffmpeg libs live in $FFMPEG_PREFIX, not the sysroot: pass
# the prefix as an extra loader search dir so the closure listing
# resolves them on ANY host (without it the loader fails hard with
# "cannot open shared object file" on a host whose own ld cache has
# no libavformat — the sevynos-kvm-1 failure that blocked #329's
# genesis-check). copy-closure skips prefix-resolved libs at copy
# time; they are staged explicitly below, not by copy-closure.
# libavif.so.16 is staged explicitly in the closure below: the RN
# host dlopens it for AVIF stills (Tokrah originals) — it is not a
# link dependency of any staged binary, so closure alone would
# only carry it if WebKit happened to pull it in.
python3 "$ROOT/image/copy-closure.py" \
  --extra-lib-dir "$FFMPEG_PREFIX/usr/local/lib" \
  "$SYSROOT" "$STAGE" \
  "$SYSROOT/usr/sbin/seatd:/usr/sbin/seatd" \
  "$SYSROOT/usr/lib/systemd/systemd-udevd:/usr/lib/systemd/systemd-udevd" \
  "$SYSROOT/usr/bin/udevadm:/usr/bin/udevadm" \
  "$SYSROOT/usr/sbin/wpa_supplicant:/usr/sbin/wpa_supplicant" \
  "$SYSROOT/usr/sbin/wpa_cli:/usr/sbin/wpa_cli" \
  "$SYSROOT/usr/sbin/iw:/usr/sbin/iw" \
  "$SYSROOT/usr/bin/b43-fwcutter:/usr/bin/b43-fwcutter" \
  "$SYSROOT/usr/bin/ld:/usr/bin/ld" \
  "$SYSROOT/usr/bin/objcopy:/usr/bin/objcopy" \
  "$SYSROOT/usr/bin/nm:/usr/bin/nm" \
  "$SYSROOT/usr/libexec/bluetooth/bluetoothd:/usr/libexec/bluetooth/bluetoothd" \
  "$SYSROOT/usr/bin/bluetoothctl:/usr/bin/bluetoothctl" \
  "$SYSROOT/usr/bin/dbus-daemon:/usr/bin/dbus-daemon" \
  "$SYSROOT/usr/bin/bluealsa:/usr/bin/bluealsa" \
  "$SYSROOT/usr/lib/x86_64-linux-gnu/alsa-lib/libasound_module_pcm_bluealsa.so:/usr/lib/x86_64-linux-gnu/alsa-lib/libasound_module_pcm_bluealsa.so" \
  "$SYSROOT/usr/lib/x86_64-linux-gnu/alsa-lib/libasound_module_ctl_bluealsa.so:/usr/lib/x86_64-linux-gnu/alsa-lib/libasound_module_ctl_bluealsa.so" \
  "$SYSROOT/usr/sbin/sgdisk:/usr/sbin/sgdisk" \
  "$SYSROOT/usr/sbin/mkfs.vfat:/usr/sbin/mkfs.vfat" \
  "$SYSROOT/usr/sbin/mkfs.ext4:/usr/sbin/mkfs.ext4" \
  "$SYSROOT/usr/sbin/resize2fs:/usr/sbin/resize2fs" \
  "$SYSROOT/usr/sbin/blkid:/usr/sbin/blkid" \
  "$SYSROOT/usr/sbin/e2fsck:/usr/sbin/e2fsck" \
  "$SYSROOT/usr/sbin/dosfsck:/usr/sbin/dosfsck" \
  "$efibootmgr_bin:/usr/sbin/efibootmgr" \
  "$SYSROOT/usr/bin/mcopy:/usr/bin/mcopy" \
  "$SYSROOT/usr/bin/mdir:/usr/bin/mdir" \
  "$SYSROOT/usr/bin/mmd:/usr/bin/mmd" \
  "$SYSROOT/usr/sbin/debugfs:/usr/sbin/debugfs" \
  "$BUILD_TMP/sevyn-compositor:/usr/local/bin/sevyn-compositor" \
  "$BUILD_TMP/sevyn-statusd:/usr/local/bin/sevyn-statusd" \
  "$BUILD_TMP/sevyn-status-client:/usr/local/bin/sevyn-status-client" \
  "$BUILD_TMP/sevyn-gamepadd:/usr/local/bin/sevyn-gamepadd" \
  "$BUILD_TMP/sevyn-locationd:/usr/local/bin/sevyn-locationd" \
  "$BUILD_TMP/sevyn-gamed:/usr/local/bin/sevyn-gamed" \
  "$BUILD_TMP/sevyn-loader:/usr/local/bin/sevyn-loader" \
  "$BUILD_TMP/sevyn-appd:/usr/local/bin/sevyn-appd" \
  "$BUILD_TMP/sevyn-mountd:/usr/local/bin/sevyn-mountd" \
  "$BUILD_TMP/sevyn-aid:/usr/local/bin/sevyn-aid" \
  "$BUILD_TMP/muse-ai:/usr/share/sevyn/ai/backends/muse-ai" \
  "$BUILD_TMP/openai-ai:/usr/share/sevyn/ai/backends/openai-ai" \
  "$BUILD_TMP/gemini-ai:/usr/share/sevyn/ai/backends/gemini-ai" \
  "$BUILD_TMP/sevyn-updated:/usr/local/bin/sevyn-updated" \
  "$BUILD_TMP/sevyn:/usr/local/bin/sevyn" \
  "$BUILD_TMP/sevyn-camd:/usr/local/bin/sevyn-camd" \
  "$BUILD_TMP/sevyn-audiod:/usr/local/bin/sevyn-audiod" \
  "$BUILD_TMP/sevyn-alsa-probe:/usr/local/bin/sevyn-alsa-probe" \
  "$BUILD_TMP/sevyn-videod:/usr/local/bin/sevyn-videod" \
  "$BUILD_TMP/sevyn-relay:/usr/local/bin/sevyn-relay" \
  "$BUILD_TMP/sevyn-flash:/usr/local/bin/sevyn-flash" \
  "$BUILD_TMP/sevyn-rn-host:/usr/local/bin/sevyn-rn-host" \
  "$SYSROOT/usr/lib/x86_64-linux-gnu/libavif.so.16:/usr/lib/x86_64-linux-gnu/libavif.so.16" \
  "$BUILD_TMP/sevyn-browser:/usr/local/bin/sevyn-browser" \
  "$CODE_SERVER_DIR/lib/node:/usr/share/sevyn/code-server/lib/node" \
  "$SYSROOT/usr/bin/git:/usr/bin/git" \
  "$SYSROOT/usr/bin/ssh:/usr/bin/ssh" \
  "$SYSROOT/usr/bin/ssh-keygen:/usr/bin/ssh-keygen" \
  "$CHROMIUM_DIR/chrome:/usr/share/sevyn/chromium/chrome"

# Strip debug info from the staged first-party binaries (2026-12-11
# GF65 ESP refusal: sevyn-rn-host shipped unstripped at 408 MB —
# debug sections from the statically linked Hermes/Fabric libs —
# making the initramfs 620 MiB; the updater's ESP peak check then
# refused every apply on the 1152 MiB ESP, silently). Staged copies
# only. --strip-all (not just debug): WPE staging pushed initramfs
# 7.5 MB over the 560 MiB ESP budget (nightly 48999265040);
# measured gz savings: code-server node 4.08 MB, rn-host 1.28 MB,
# compositor 0.60 MB. Symbol tables are the cost.
# Measured on the 5e875cf nightly: rn-host 408,413,024 B raw /
# 142,360,119 B gz -> 29,855,048 B raw / 11,313,776 B gz.
for _bin in sevyn-rn-host sevyn-compositor sevyn-relay sevyn-browser \
    sevyn-statusd sevyn-status-client sevyn-gamepadd sevyn-gamed sevyn-loader sevyn-appd \
    sevyn-mountd sevyn-locationd sevyn-aid sevyn-updated sevyn sevyn-camd \
    sevyn-audiod sevyn-videod sevyn-flash; do
  strip --strip-all "$STAGE/usr/local/bin/$_bin" 2>/dev/null || true
done
strip --strip-all "$STAGE/usr/share/sevyn/code-server/lib/node" 2>/dev/null || true
for _bin in muse-ai openai-ai gemini-ai; do
  strip --strip-all "$STAGE/usr/share/sevyn/ai/backends/$_bin" 2>/dev/null || true
done
echo "staged binaries stripped (sevyn-rn-host now $(stat -c %s "$STAGE/usr/local/bin/sevyn-rn-host") bytes)"
if [ "$SEVYN_STAGE_WPE" = "1" ]; then
  python3 "$ROOT/image/copy-closure.py" --extra-lib-dir "$WPE_PREFIX/lib" "$SYSROOT" "$STAGE" \
    "$BUILD_TMP/webd-build/sevyn-webd:/usr/local/bin/sevyn-webd" \
    "$BUILD_TMP/webd-build/sevyn-web:/usr/local/bin/sevyn-web" \
    "$BUILD_TMP/webd-build/sevyn-bwrap:/usr/bin/bwrap" \
    "$SYSROOT/usr/bin/bwrap:/usr/bin/bwrap.real" \
    "$SYSROOT/usr/bin/xdg-dbus-proxy:/usr/bin/xdg-dbus-proxy"
  cp -a "$WPE_PREFIX/." "$STAGE/usr/share/sevyn/wpe/"
  # Dev files are build-time only (sevyn-webd compile above); keep
  # them out of the initramfs.
  rm -rf "$STAGE/usr/share/sevyn/wpe/include" "$STAGE/usr/share/sevyn/wpe/lib/pkgconfig"
  # ESP slice-1 trim: translations/docs are never read by webd.
  rm -rf "$STAGE/usr/share/sevyn/wpe/share/locale" \
    "$STAGE/usr/share/sevyn/wpe/share/doc" \
    "$STAGE/usr/share/sevyn/wpe/share/gtk-doc" \
    "$STAGE/usr/share/sevyn/wpe/share/man"
  # Source tarball (LGPL offer lives on the release asset) and the
  # WebDriver test binary do not belong in the initramfs (~48M).
  rm -f "$STAGE/usr/share/sevyn/wpe"/SOURCE-*.tar.xz "$STAGE/usr/share/sevyn/wpe/bin/WPEWebDriver"
  # ESP slice-1 round 2: MiniBrowser/jsc are dev shells; webd
  # links the library and spawns the libexec processes only.
  rm -f "$STAGE/usr/share/sevyn/wpe/bin/MiniBrowser" \
    "$STAGE/usr/share/sevyn/wpe/bin/jsc"
  ls "$STAGE/usr/share/sevyn/wpe/lib"/libWPEWebKit-2.0.so.* >/dev/null 2>&1 || { echo "error: WPE prefix not staged" >&2; exit 1; }
  # Tab exit 127 (GF65 2026-12-20): WPE helpers die in the
  # Bubblewrap sandbox with "cannot open shared object file"
  # while the supervisor outside the sandbox runs fine. Round 1
  # (#700) staged libgbm into the WPE prefix and libgbm started
  # resolving; round 2 (#702) added the multiarch dirs to
  # LD_LIBRARY_PATH and the next libraries still died 127 on
  # device — LD_LIBRARY_PATH is not honored reliably inside the
  # sandbox, only the prefix (helpers' RUNPATH) is. Round 3:
  # stage the FULL transitive closure of libWPEWebKit + the
  # three helpers + the dlopen'd giognutls/GStreamer pieces as
  # real files into the prefix lib (stage-wpe-closure.py,
  # invoked below once giognutls/GStreamer are staged), prove
  # it prefix-only, protect the prefix from dedupe-stage symlink
  # replacement (hardlinks instead), and re-prove after
  # dedupe-stage immediately before cpio.
  [ -e "$SYSROOT/usr/lib/x86_64-linux-gnu/libgbm.so.1" ] || { echo "error: missing libgbm.so.1 in sysroot (install libgbm1)" >&2; exit 1; }
  mkdir -p "$STAGE/etc/ld.so.conf.d" "$STAGE/usr/lib/x86_64-linux-gnu/gio/modules" "$STAGE/usr/lib/x86_64-linux-gnu/gstreamer-1.0"
  printf '/usr/share/sevyn/wpe/lib\n' >"$STAGE/etc/ld.so.conf.d/sevyn-wpe.conf"
  [ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/gio/modules/libgiognutls.so" ] || { echo "error: missing libgiognutls.so (install glib-networking)" >&2; exit 1; }
  # Stage libgiognutls.so WITH its dependency closure (libgnutls,
  # nettle, hogweed, p11-kit, tasn1, idn2, unistring, ...). It used
  # to be copied alone on the assumption its deps rode in via the
  # git/libcurl closure; a single missing dep makes GIO silently
  # have NO TLS backend, so every HTTPS load in WPE fails while
  # plain HTTP and local pages paint (2026-12-18 TLS audit).
  python3 "$ROOT/image/copy-closure.py" "$SYSROOT" "$STAGE" \
    "$SYSROOT/usr/lib/x86_64-linux-gnu/gio/modules/libgiognutls.so:/usr/lib/x86_64-linux-gnu/gio/modules/libgiognutls.so"
  [ -f "$STAGE/usr/lib/x86_64-linux-gnu/gio/modules/libgiognutls.so" ] || { echo "error: libgiognutls.so not staged" >&2; exit 1; }
  # GIO module cache: without giomodule.cache GIO rescans the modules
  # dir at runtime (usually fine, unproven on device). Generate the
  # cache against the staged dir when the tool exists; the cache
  # stores module basenames, so a cache built on the staged tree is
  # valid in the image. Hard-fail if generation fails.
  if command -v gio-querymodules >/dev/null 2>&1; then
    gio-querymodules "$STAGE/usr/lib/x86_64-linux-gnu/gio/modules" || { echo "error: gio-querymodules failed on staged gio modules" >&2; exit 1; }
    [ -f "$STAGE/usr/lib/x86_64-linux-gnu/gio/modules/giomodule.cache" ] || { echo "error: giomodule.cache not generated" >&2; exit 1; }
    grep -a -q "libgiognutls" "$STAGE/usr/lib/x86_64-linux-gnu/gio/modules/giomodule.cache" || { echo "error: giomodule.cache does not list libgiognutls (TLS backend would not register)" >&2; exit 1; }
  else
    echo "warning: gio-querymodules not on build host; image ships without giomodule.cache" >&2
  fi
  # p11-kit config: libgnutls consults p11-kit for the system trust
  # store on some builds. Stage its config/module dirs when present
  # so that path resolves inside the image instead of dangling.
  for _p11 in usr/share/p11-kit etc/pkcs11; do
    if [ -d "$SYSROOT/$_p11" ]; then
      mkdir -p "$STAGE/$(dirname "$_p11")"
      cp -a "$SYSROOT/$_p11" "$STAGE/$_p11"
    fi
  done
  # GStreamer plugin set for WPE media (Browser video/audio).
  # YouTube on the GF65 (2026-12-22) painted but the player said
  # "Your browser can't play this video": the old 12-plugin set
  # staged demuxers (isomp4/matroska) with NO decoders and NO
  # video parsers, so MSE isTypeSupported found no playable
  # codec. The set below adds the parsers (videoparsersbad:
  # h264parse/vp9parse), the decoders for the codecs YouTube
  # actually serves (openh264dec for avc1, vp9dec/vp8dec for
  # vp09/vp8, faad for mp4a AAC, opusdec, vorbisdec), the
  # coreelements/audioresample pipeline pieces, and alsasink
  # (autodetect had no audio sink to find). AV1 (av01) has no
  # decoder here, so sites fall back to VP9/H.264.
  # libgstlibav is deliberately NOT staged even though CI
  # installs gstreamer1.0-libav: Ubuntu's libavcodec closure
  # (libx264/libx265/libaom/SvtAv1/rav1e/jxl/dav1d/rsvg/...)
  # is tens of MiB and would push the initramfs past the
  # legacy-transition ESP ceiling (~481 MiB at the 476 MiB
  # baseline; check-esp-budget.py), so the nightly guard
  # would refuse to publish and the fix would never reach a
  # device. The native decoders above add ~8 MB raw
  # (~2.6 MiB zstd) instead, inside the ESP headroom.
  # One list for both copies (multiarch + WPE prefix) so the
  # two can never drift apart again.
  _GST_PLUGINS="libgstplayback libgstaudioconvert libgstvolume libgstapp libgsttypefindfunctions libgstaudiorate libgstvideoconvertscale libgstisomp4 libgstmatroska libgstsoup libgstaudioparsers libgstautodetect libgstcoreelements libgstaudioresample libgstvpx libgstopus libgstvorbis libgstogg libgstvideoparsersbad libgstopenh264 libgstfaad libgstalsa"
  for _gst in $_GST_PLUGINS; do
    _src="$SYSROOT/usr/lib/x86_64-linux-gnu/gstreamer-1.0/${_gst}.so"
    [ -f "$_src" ] || { echo "error: missing GStreamer plugin $_src (install gstreamer1.0-plugins-base/good/bad + gstreamer1.0-alsa)" >&2; exit 1; }
    cp "$_src" "$STAGE/usr/lib/x86_64-linux-gnu/gstreamer-1.0/"
  done
  # Round 3: the dlopen'd modules themselves also live in the
  # prefix (real files), not only their deps — a module GIO /
  # GStreamer cannot see inside the sandbox is the same 127 one
  # level up. Init points GIO_EXTRA_MODULES / GST_PLUGIN_PATH at
  # these prefix dirs first; the multiarch copies stay for
  # non-sandbox consumers. dedupe-stage hardlinks the duplicates
  # so the ESP pays once.
  mkdir -p "$STAGE/usr/share/sevyn/wpe/lib/gio/modules" "$STAGE/usr/share/sevyn/wpe/lib/gstreamer-1.0"
  cp -L "$STAGE/usr/lib/x86_64-linux-gnu/gio/modules/libgiognutls.so" "$STAGE/usr/share/sevyn/wpe/lib/gio/modules/libgiognutls.so"
  for _gst in $_GST_PLUGINS; do
    cp -L "$STAGE/usr/lib/x86_64-linux-gnu/gstreamer-1.0/${_gst}.so" "$STAGE/usr/share/sevyn/wpe/lib/gstreamer-1.0/${_gst}.so"
  done
  if command -v gio-querymodules >/dev/null 2>&1; then
    gio-querymodules "$STAGE/usr/share/sevyn/wpe/lib/gio/modules" || { echo "error: gio-querymodules failed on WPE prefix gio modules" >&2; exit 1; }
    grep -a -q "libgiognutls" "$STAGE/usr/share/sevyn/wpe/lib/gio/modules/giomodule.cache" || { echo "error: WPE prefix giomodule.cache does not list libgiognutls" >&2; exit 1; }
  fi
  # Full transitive closure into the prefix lib as real files +
  # prefix-only proof (--inhibit-cache, prefix lib is the only
  # library path). Roots: libWPEWebKit, the three helpers,
  # sevyn-webd, the prefix giognutls/GStreamer modules, and
  # libgbm explicitly (dlopen-adjacent GPU path; round 1 proved
  # the GPU helper needs it in the prefix).
  python3 "$ROOT/image/stage-wpe-closure.py" --sysroot "$SYSROOT" --stage "$STAGE" \
    "$STAGE/usr/share/sevyn/wpe/lib/libWPEWebKit-2.0.so.1" \
    "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/WPEWebProcess" \
    "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/WPENetworkProcess" \
    "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/WPEGPUProcess" \
    "$STAGE/usr/local/bin/sevyn-webd" \
    "$STAGE/usr/share/sevyn/wpe/lib/gio/modules/libgiognutls.so" \
    "$STAGE/usr/share/sevyn/wpe/lib/gstreamer-1.0"/*.so \
    "$SYSROOT/usr/lib/x86_64-linux-gnu/libgbm.so.1" \
    || { echo "error: WPE prefix closure staging/proof failed" >&2; exit 1; }
  [ -f "$STAGE/usr/share/sevyn/wpe/lib/libgbm.so.1" ] && [ ! -L "$STAGE/usr/share/sevyn/wpe/lib/libgbm.so.1" ] || { echo "error: WPE prefix libgbm.so.1 is not a real file" >&2; exit 1; }
  # Element assert (YouTube "can't play this video", 2026-12-22):
  # staging plugin files is not proof the elements register —
  # a plugin whose deps do not resolve registers nothing and
  # MSE silently reports no playable codec. Run gst-inspect
  # against the STAGED prefix plugins only
  # (GST_PLUGIN_SYSTEM_PATH points at the stage, so host
  # plugins cannot mask a staging miss; the prefix-only
  # closure proof above covers dep resolution inside the
  # sandbox) and fail the build if any element Browser media
  # needs is missing. Hard-fail when gst-inspect is absent:
  # a skipped assert is how this bug shipped.
  command -v gst-inspect-1.0 >/dev/null 2>&1 || { echo "error: gst-inspect-1.0 not on build host (install gstreamer1.0-tools); cannot prove staged GStreamer elements register" >&2; exit 1; }
  for _gst_el in openh264dec vp9dec vp8dec opusdec vorbisdec faad h264parse vp9parse aacparse qtdemux matroskademux souphttpsrc audioconvert audioresample autoaudiosink alsasink decodebin3; do
    GST_PLUGIN_SYSTEM_PATH="$STAGE/usr/share/sevyn/wpe/lib/gstreamer-1.0" \
    GST_PLUGIN_PATH="" \
    GST_REGISTRY="$BUILD_TMP/gst-registry-assert.bin" \
    LD_LIBRARY_PATH="$STAGE/usr/share/sevyn/wpe/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
      gst-inspect-1.0 "$_gst_el" >/dev/null 2>&1 \
      || { echo "error: staged GStreamer element $_gst_el does not register from the WPE prefix (Browser media would break)" >&2; exit 1; }
  done
  echo "GStreamer element assert passed: openh264dec vp9dec vp8dec opusdec vorbisdec faad h264parse vp9parse aacparse qtdemux matroskademux souphttpsrc audioconvert audioresample autoaudiosink alsasink decodebin3"
  strip --strip-all "$STAGE/usr/local/bin/sevyn-webd" "$STAGE/usr/local/bin/sevyn-web" "$STAGE/usr/bin/bwrap" 2>/dev/null || true
  # Helper proof: the libexec processes WebKit spawns per tab must
  # be staged AND executable, or the web process dies before its
  # first frame while webd itself looks healthy (the GF65 blank).
  for _helper in WPEWebProcess WPENetworkProcess WPEGPUProcess; do
    [ -x "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/$_helper" ] || { echo "error: WPE helper $_helper missing/not executable in stage" >&2; exit 1; }
  done
  for _bin in "$STAGE/usr/bin/bwrap" "$STAGE/usr/bin/bwrap.real" "$STAGE/usr/bin/xdg-dbus-proxy" "$STAGE/usr/local/bin/sevyn-webd"; do
    [ -x "$_bin" ] || { echo "error: $_bin missing/not executable in stage" >&2; exit 1; }
  done
  # Closure proof, round 3: prefix ONLY. stage-wpe-closure.py
  # already proved the sandbox roots (libWPEWebKit, helpers,
  # webd, prefix giognutls/GStreamer, libgbm) with
  # --inhibit-cache and --library-path = prefix lib only; the
  # round-2 proof (--library-path = runtime LD dirs) passed
  # while the device still died 127, because LD_LIBRARY_PATH
  # is not honored reliably inside the sandbox. bwrap and
  # xdg-dbus-proxy run OUTSIDE the sandbox, so they keep the
  # runtime-LD-dirs proof. (Sandbox roots are re-proven after
  # copy-closure dedupe+ldconfig below, and again after
  # dedupe-stage immediately before cpio.)
  _WPE_LOADER="$STAGE/lib64/ld-linux-x86-64.so.2"
  [ -e "$_WPE_LOADER" ] || _WPE_LOADER="$SYSROOT/lib64/ld-linux-x86-64.so.2"
  [ -e "$_WPE_LOADER" ] || { echo "error: no dynamic loader for WPE closure proof" >&2; exit 1; }
  for _wpe_bin in "$STAGE/usr/bin/bwrap" "$STAGE/usr/bin/bwrap.real" "$STAGE/usr/bin/xdg-dbus-proxy"; do
    _wpe_list="$("$_WPE_LOADER" --inhibit-cache --list --library-path "$STAGE/usr/share/sevyn/wpe/lib:$STAGE/usr/lib/x86_64-linux-gnu:$STAGE/lib/x86_64-linux-gnu:$STAGE/usr/local/lib" "$_wpe_bin" 2>&1)"
    _wpe_missing="$(printf '%s\n' "$_wpe_list" | grep -E '=> not found|cannot open shared object' || true)"
    if [ -n "$_wpe_missing" ]; then
      echo "error: $_wpe_bin has unresolved libraries in stage:" >&2
      echo "$_wpe_missing" >&2
      exit 1
    fi
    _wpe_outside="$(printf '%s\n' "$_wpe_list" | grep '=>' | grep -v "=> $STAGE/" || true)"
    if [ -n "$_wpe_outside" ]; then
      echo "error: $_wpe_bin resolves libraries outside the stage:" >&2
      echo "$_wpe_outside" >&2
      exit 1
    fi
  done
  echo "WPE staged: $(du -sb "$STAGE/usr/share/sevyn/wpe" | cut -f1) bytes prefix (full closure in prefix lib, prefix-only proof passed, incl. libgbm + libgiognutls/GStreamer modules)"
fi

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
# (Carried over from build-m13-image.sh in the Genesis nightly
# switch — the fork predates #177, so this was missing.)
[ -f "$SYSROOT/usr/share/alsa/alsa.conf" ] || { echo "error: missing $SYSROOT/usr/share/alsa/alsa.conf (install libasound2-data)" >&2; exit 1; }
cp -a "$SYSROOT/usr/share/alsa" "$STAGE/usr/share/alsa"
[ -f "$STAGE/usr/share/alsa/alsa.conf" ] || { echo "error: ALSA config not staged in the image" >&2; exit 1; }

# Timezone database (tzdata): statusd's SET_TIMEZONE validates the
# requested IANA name against /usr/share/zoneinfo/<zone> in the
# image (v2/services/statusd.c apply_timezone) — and the image
# never staged the tree, so EVERY valid zone, America/New_York
# included, was refused as "unknown timezone" on real hardware
# while the host-side test stayed green (the CI host has zoneinfo;
# the image did not). Stage the whole tree (~2.2 MB raw, ~0.2 MB
# compressed in the initramfs — the ESP budget guard below remains
# the hard gate) and fail loudly if the build host lacks tzdata,
# same pattern as the ALSA tree above. cp -a keeps the relative
# symlinks (Africa/Timbuktu -> Bamako et al.) intact.
[ -f "$SYSROOT/usr/share/zoneinfo/America/New_York" ] || { echo "error: missing $SYSROOT/usr/share/zoneinfo/America/New_York (install tzdata)" >&2; exit 1; }
mkdir -p "$STAGE/usr/share"
cp -a "$SYSROOT/usr/share/zoneinfo" "$STAGE/usr/share/zoneinfo"
# ESP slice-1 trim: posix/ and right/ are duplicate copies of the
# canonical zone tree (right/ adds leap seconds); statusd validates
# canonical IANA names only.
rm -rf "$STAGE/usr/share/zoneinfo/posix" "$STAGE/usr/share/zoneinfo/right"
[ -f "$STAGE/usr/share/zoneinfo/America/New_York" ] || { echo "error: zoneinfo not staged in the image (usr/share/zoneinfo/America/New_York missing)" >&2; exit 1; }
echo "zoneinfo staged: $(du -sb "$STAGE/usr/share/zoneinfo" | cut -f1) bytes"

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

# Bluetooth config: the system-bus config + policies (bluetoothd
# and bluealsad own org.bluez / org.bluealsa on it), bluetoothd's
# main.conf (SevynOS name, AutoEnable so the adapter powers up at
# boot, DiscoverableTimeout 0 is NOT set — the box is not
# discoverable by default; pairing is outbound from Settings, or
# inbound only while Settings' Bluetooth pane holds the
# allow-pairing marker), and the bluealsa ALSA snippet (defines
# pcm.bluealsa, the device audiod's ROUTE opens). dbus-daemon
# drops to the messagebus user named in system.conf, so that user
# + group must exist in the image (the audio-group lesson above).
mkdir -p "$STAGE/usr/share/dbus-1/system.d" "$STAGE/etc/dbus-1/system.d" \
         "$STAGE/etc/bluetooth" "$STAGE/etc/alsa/conf.d" \
         "$STAGE/var/lib/bluetooth" "$STAGE/run/dbus"
cp "$SYSROOT/usr/share/dbus-1/system.conf" "$STAGE/usr/share/dbus-1/system.conf"
# Session-bus config: sevyn-webd's WebKit helpers expect a session
# bus owned by the browser user (BubblewrapLauncher's tested
# configuration); init starts one for sevyn-web below.
[ -f "$SYSROOT/usr/share/dbus-1/session.conf" ] || { echo "error: missing $SYSROOT/usr/share/dbus-1/session.conf (install dbus)" >&2; exit 1; }
cp "$SYSROOT/usr/share/dbus-1/session.conf" "$STAGE/usr/share/dbus-1/session.conf"
# Round 4 session-bus failure (GF65 2026-12-20: "WEBD WARNING
# session bus failed", reason hidden in a separate log): stage
# every dir session.conf references (includedir session.d both
# roots, standard_session_servicedirs) plus the machine-id home,
# all sevyn-web-traversable/readable. The daemon starts without
# some of these on a desktop sysroot, but the image must not
# depend on that tolerance; init generates a per-boot machine-id
# (see webd_supervisor) since no machine-id was staged at all.
mkdir -p "$STAGE/usr/share/dbus-1/session.d" \
         "$STAGE/usr/share/dbus-1/services" \
         "$STAGE/etc/dbus-1/session.d" "$STAGE/var/lib/dbus"
if [ -d "$SYSROOT/usr/share/dbus-1/services" ]; then
  cp -a "$SYSROOT/usr/share/dbus-1/services/." \
    "$STAGE/usr/share/dbus-1/services/" 2>/dev/null || true
fi
chmod 0755 "$STAGE/usr/share/dbus-1" "$STAGE/usr/share/dbus-1/session.d" \
  "$STAGE/usr/share/dbus-1/services" "$STAGE/etc/dbus-1" \
  "$STAGE/etc/dbus-1/session.d" "$STAGE/var/lib/dbus"
chmod 0644 "$STAGE/usr/share/dbus-1/session.conf" \
  "$STAGE/usr/share/dbus-1/system.conf"
cp "$SYSROOT/usr/share/dbus-1/system.d/bluetooth.conf" "$STAGE/usr/share/dbus-1/system.d/bluetooth.conf"
cp "$SYSROOT/usr/share/dbus-1/system.d/bluealsa.conf" "$STAGE/usr/share/dbus-1/system.d/bluealsa.conf"
cp "$SYSROOT/etc/alsa/conf.d/20-bluealsa.conf" "$STAGE/etc/alsa/conf.d/20-bluealsa.conf"
cat >"$STAGE/etc/bluetooth/main.conf" <<'BTEOF'
[General]
Name = SevynOS
Class = 0x000100
DiscoverableTimeout = 0
PairableTimeout = 0
[Policy]
AutoEnable = true
BTEOF
# Bluetooth HID input config (GF65 2026-12-25: a paired controller
# turned itself off right after connecting and never appeared in
# Settings -> Controllers). BlueZ's input plugin defaults to the
# kernel HIDP transport (UserspaceHID=false), but SevynOS stages
# uhid, not hidp — so neither transport existed: the pad paired,
# the HID channel failed, the pad disconnected and powered off,
# and no evdev node was ever created for sevyn-gamepadd to see.
# UserspaceHID=true makes BlueZ create pads through the staged
# uhid module instead. ClassicBondedOnly=false is required for
# Xbox Bluetooth pads (they do not bond the classic way BlueZ
# expects by default); DualSense/DualShock/Switch pads work over
# uhid either way.
cat >"$STAGE/etc/bluetooth/input.conf" <<'BTEOF'
[General]
UserspaceHID=true
ClassicBondedOnly=false
BTEOF
chmod 0644 "$STAGE/etc/bluetooth/main.conf" "$STAGE/etc/bluetooth/input.conf"
grep -q '^UserspaceHID=true$' "$STAGE/etc/bluetooth/input.conf" || { echo "error: bluetooth input.conf missing UserspaceHID=true (BT controllers will pair then power off)" >&2; exit 1; }
grep -q '^ClassicBondedOnly=false$' "$STAGE/etc/bluetooth/input.conf" || { echo "error: bluetooth input.conf missing ClassicBondedOnly=false (Xbox BT pads will not connect)" >&2; exit 1; }
if ! grep -q '^messagebus:' "$STAGE/etc/group"; then
  printf 'messagebus:x:106:\n' >>"$STAGE/etc/group"
fi
if [ ! -f "$STAGE/etc/passwd" ]; then
  printf 'root:x:0:0:root:/root:/bin/sh\n' >"$STAGE/etc/passwd"
fi
if ! grep -q '^messagebus:' "$STAGE/etc/passwd"; then
  printf 'messagebus:x:106:106:System Message Bus:/nonexistent:/usr/sbin/nologin\n' >>"$STAGE/etc/passwd"
fi
# sevyn-web: the unprivileged browser user. sevyn-webd drops root to
# it (--user sevyn-web) before spawning any WebKit helper: the
# Bubblewrap sandbox aborts as root with no session bus / runtime
# dir, which painted every page blank on the GF65 (HTTP and HTTPS).
# render/video membership gives it the DRM render node (init also
# chgrp/chmods the nodes, since devtmpfs creates them root-only).
if ! grep -q '^sevyn-web:' "$STAGE/etc/group"; then
  printf 'sevyn-web:x:1000:\n' >>"$STAGE/etc/group"
fi
# render/video usually ALREADY exist in the sysroot group file
# (empty member list) — only appending when absent left sevyn-web
# out of both, so init's chgrp render + chmod 0660 on the render
# node made it inaccessible to the dropped webd (GF65 2026-12-20
# permission crash loop). Ensure membership either way.
for _grp in render video audio; do
  if ! grep -q "^$_grp:" "$STAGE/etc/group"; then
    _gid=110; [ "$_grp" = video ] && _gid=44; [ "$_grp" = audio ] && _gid=29
    printf '%s:x:%s:sevyn-web\n' "$_grp" "$_gid" >>"$STAGE/etc/group"
  elif ! grep -q "^$_grp:[^:]*:[^:]*:\([^,]*,\)\?sevyn-web\(,\|$\)" "$STAGE/etc/group"; then
    sed -i "s/^\($_grp:[^:]*:[^:]*:\)\(.*\)$/\1\2sevyn-web/; s/^\($_grp:[^:]*:[^:]*:[^,].*[^,]\)sevyn-web$/\1,sevyn-web/" "$STAGE/etc/group"
  fi
done
grep -q '^render:[^:]*:[^:]*:.*sevyn-web' "$STAGE/etc/group" || { echo "error: sevyn-web not in render group" >&2; exit 1; }
grep -q '^video:[^:]*:[^:]*:.*sevyn-web' "$STAGE/etc/group" || { echo "error: sevyn-web not in video group" >&2; exit 1; }
grep -q '^audio:[^:]*:[^:]*:.*sevyn-web' "$STAGE/etc/group" || { echo "error: sevyn-web not in audio group" >&2; exit 1; }
# Page audio (YouTube sound, GF65 2026-12-22) + no-audio-anywhere
# regression fix (same day, nightly d444436): #733 wrote the dmix
# IPC override GLOBALLY as 'defaults.pcm.ipc_gid 1000'. libasound
# requires ipc_gid to be a group NAME, not a number — the integer
# makes the whole config fail to load ("parse_value: ipc_gid is
# not an integer", EINVAL), so snd_pcm_open("default") failed for
# audiod too and every app went silent. Verified against host
# libasound: integer ipc_gid -> config load EINVAL; group-name
# ipc_gid -> config loads, open fails only for absent hardware.
# Restore the known-good global config (audio/0660, audiod's
# pre-#733 shape) and scope the browser override to the web
# sandbox only: sevyn-bwrap sets ALSA_CONFIG_PATH to the web
# config below (under /usr, which the sandbox ro-binds; /etc may
# not be bound whole). The web process drops supplementary groups
# and only uid/gid 1000 is mapped in its userns, so its dmix shm
# must belong to the sevyn-web group (gid 1000) — by NAME.
mkdir -p "$STAGE/etc" "$STAGE/usr/share/sevyn/alsa"
printf 'defaults.pcm.ipc_gid audio\ndefaults.pcm.ipc_perm 0660\n' >"$STAGE/etc/asound.conf"
chmod 0644 "$STAGE/etc/asound.conf"
printf '</usr/share/alsa/alsa.conf>\ndefaults.pcm.ipc_gid sevyn-web\ndefaults.pcm.ipc_perm 0666\n' >"$STAGE/usr/share/sevyn/alsa/sevyn-web.conf"
chmod 0644 "$STAGE/usr/share/sevyn/alsa/sevyn-web.conf"
grep -q '^defaults.pcm.ipc_gid audio$' "$STAGE/etc/asound.conf" || { echo "error: global asound.conf not restored to ipc_gid audio" >&2; exit 1; }
grep -q '^defaults.pcm.ipc_gid sevyn-web$' "$STAGE/usr/share/sevyn/alsa/sevyn-web.conf" || { echo "error: web ALSA config missing ipc_gid sevyn-web" >&2; exit 1; }
if grep -Eq 'ipc_gid [0-9]' "$STAGE/etc/asound.conf" "$STAGE/usr/share/sevyn/alsa/sevyn-web.conf"; then
  echo "error: numeric ipc_gid in ALSA config (libasound requires a group name; numeric breaks all audio)" >&2; exit 1
fi
if ! grep -q '^sevyn-web:' "$STAGE/etc/passwd"; then
  printf 'sevyn-web:x:1000:1000:Sevyn Browser:/data/browser:/usr/sbin/nologin\n' >>"$STAGE/etc/passwd"
fi
grep -q '^sevyn-web:x:1000:1000:' "$STAGE/etc/passwd" || { echo "error: sevyn-web user not staged in /etc/passwd" >&2; exit 1; }
grep -q '^sevyn-web:x:1000:' "$STAGE/etc/group" || { echo "error: sevyn-web group not staged in /etc/group" >&2; exit 1; }
# sevyn-web must read passwd/group itself (dbus-daemon, glib user
# lookups run as uid 1000, not root).
chmod 0644 "$STAGE/etc/passwd" "$STAGE/etc/group"
chmod 0755 "$STAGE/etc" "$STAGE/usr" "$STAGE/usr/share"
for f in "$STAGE/usr/libexec/bluetooth/bluetoothd" "$STAGE/usr/bin/bluetoothctl" \
         "$STAGE/usr/bin/dbus-daemon" "$STAGE/usr/bin/bluealsa" \
         "$STAGE/usr/share/dbus-1/system.conf" \
         "$STAGE/etc/bluetooth/main.conf" "$STAGE/etc/bluetooth/input.conf" \
         "$STAGE/usr/lib/x86_64-linux-gnu/alsa-lib/libasound_module_pcm_bluealsa.so"; do
  [ -e "$f" ] || { echo "error: Bluetooth staging incomplete: $f missing" >&2; exit 1; }
done
echo "bluetooth staged: bluetoothd + bluetoothctl + dbus-daemon + bluealsa + ALSA plugin + main.conf + input.conf (UserspaceHID)"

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
cp "$BUILD_TMP/shell-dist/ai-overlay.hbc" "$STAGE/usr/share/sevyn/shell/ai-overlay.hbc"
cp "$BUILD_TMP/shell-dist/dialog.hbc" "$STAGE/usr/share/sevyn/shell/dialog.hbc"
# Expo vector icon fonts for the shell (Kevon, 2026-12-22: all
# SevynOS icons): the host loads <bundleDir>/assets/fonts at
# startup, and the shell bundle dir is /usr/share/sevyn/shell.
# Missing fonts would paint every tray/control-center glyph as
# tofu, so fail the build if the pinned package is absent.
SHELL_ICON_FONTS="$ROOT/shell/node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons/Fonts"
mkdir -p "$STAGE/usr/share/sevyn/shell/assets/fonts"
for f in Ionicons.ttf MaterialCommunityIcons.ttf; do
  if [ ! -f "$SHELL_ICON_FONTS/$f" ]; then
    echo "error: missing shell icon font $SHELL_ICON_FONTS/$f (npm ci in v2/shell)" >&2
    exit 1
  fi
  cp "$SHELL_ICON_FONTS/$f" "$STAGE/usr/share/sevyn/shell/assets/fonts/"
done
# App icons (direction C, v2/shell/icons/build_icons.py): the dock,
# the Store, and the title bars reference them by absolute path, so
# they are staged with the shell. All 15 dock icons must exist or
# the build fails — a missing icon would silently fall back to the
# monogram in the dock and hide a broken asset.
# All 21 APP_ICON_IDS (icons.ts) in both modes, master + every
# variant: a missing file silently falls back to the monogram.
for f in browser calculator calendar calls camera code files installer maps messages music notes photos radio settings solitaire store studio terminal tokrah video; do
  for m in light dark; do
    for v in "" hero/ large/ small/ title/; do
      if [ ! -f "$ROOT/shell/icons/$m/$v$f.png" ]; then
        echo "error: missing app icon $ROOT/shell/icons/$m/$v$f.png (run v2/shell/icons/build_icons.py)" >&2
        exit 1
      fi
    done
  done
done
# ESP slice-1 trim (2026-12-18): the bare icons/<id>.png set and the
# bare hero/large/small/title variants are byte-identical copies of
# the dark/ set (plus preview-*.png dev sheets) — every caller goes
# through the mode-aware helpers (icons.ts appIconPath /
# appIconVariantPath in shell + apps), so staging both cost
# ~3.7 MiB of initramfs for nothing. Only light/ + dark/ (master +
# hero/large/small/title) and the symbol sets are staged.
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

# Bundled image wallpapers (v2/shell/wallpapers/): the shell's
# Wallpaper renders them by absolute path, so they are staged with
# the shell. A missing file must fail the build — the wallpaper
# would silently fall back to its base color and hide a broken
# asset, the same failure mode as the icons above.
# ESP slice 2 trim: photographic wallpapers ship as JPEG q88
# (frost 3.53 MB PNG -> 0.57 MB, glow 3.14 -> 0.49; the host
# painter decodes JPEG via stb_image, image-decode.h). PNG photos
# are nearly incompressible in the initramfs; this was the single
# biggest safe trim toward the 474 MiB transition ceiling.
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
# Source maps are devtools-only (627 files, ~1.24 MB gz in
# initramfs); commsd never reads them. WPE budget trim.
find "$BUILD_TMP/comms" -name '*.map' -type f -delete
# ESP slice-1 trim: same devtools-only class as the maps — READMEs
# and type declarations are never read by commsd at runtime.
find "$BUILD_TMP/comms" -name '*.md' -type f -delete
find "$BUILD_TMP/comms" -name '*.d.ts' -type f -delete
# ESP slice 2 trim: test trees are never loaded by commsd.
find "$BUILD_TMP/comms" -type d -name '__tests__' -prune -exec rm -rf {} +
find "$BUILD_TMP/comms" -type d -name 'test' -path '*node_modules*' -prune -exec rm -rf {} + 2>/dev/null || true
# Native prebuilds for other platforms (@livekit/rtc-node ships
# darwin/win32/arm64 builds) can never load on x86_64.
find "$BUILD_TMP/comms" -type d -name prebuilds \
  -exec sh -c 'for d in "$1"/*/; do case "$d" in */linux-x64/) ;; *) rm -rf "$d" ;; esac; done' _ {} \; 2>/dev/null || true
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
# Ported from build-m13-image.sh 2026-12-16: casting shipped in the
# CLI + Music/Radio picker but castd was never staged or started in
# the genesis (nightly) image, so every cast tap on the GF65 failed
# with "cannot reach the cast daemon".
mkdir -p "$STAGE/usr/share/sevyn/cast"
cp "$ROOT/cast/castd.mjs" "$ROOT/cast/cast-targets.mjs" \
   "$ROOT/cast/dlna.mjs" "$ROOT/cast/chromecast.mjs" \
   "$ROOT/cast/airplay.mjs" "$ROOT/cast/airplay2.mjs" \
   "$ROOT/cast/hap.mjs" "$ROOT/cast/bplist.mjs" \
   "$ROOT/cast/alac.mjs" "$ROOT/cast/ptp.mjs" \
   "$STAGE/usr/share/sevyn/cast/"
cp "$BUILD_TMP/pristine/"*.sevyn "$STAGE/usr/share/sevyn/pristine/"
# Installer staged outside pristine, seeded install-mode only.
mkdir -p "$STAGE/usr/share/sevyn/installer"
cp "$BUILD_TMP/standalone/installer.sevyn" "$STAGE/usr/share/sevyn/installer/installer.sevyn"
# Pristine gate: exactly the preinstalled 16 (Tokrah only when built;
# SEVYN_REQUIRE_TOKRAH=1 nightly makes its absence fatal above).
python3 - "$STAGE/usr/share/sevyn/pristine" <<'PYEOF'
import os,sys
want={"tokrah","terminal","browser","files","music","photos","video","camera","messages","calls","notes","calendar","calculator","store","settings","music-mini-player"}
got={f[:-6] for f in os.listdir(sys.argv[1]) if f.endswith(".sevyn")}
extra=got-want; missing=want-got-{"tokrah"}
if extra or missing: sys.exit(f"error: pristine set wrong extra={sorted(extra)} missing={sorted(missing)} got={sorted(got)}")
print(f"pristine gate ok: {len(got)} bundles {sorted(got)}")
PYEOF
# The staged Tokrah hbc exists only when the Tokrah bundle ran
# (TOKRAH_SRC set); without it the dir stays empty and Tokrah
# comes from the Store instead.
if [ -f "$BUILD_TMP/tokrah-staged/tokrah.hbc" ]; then
  cp "$BUILD_TMP/tokrah-staged/tokrah.hbc" "$STAGE/usr/share/sevyn/tokrah/tokrah.hbc"
fi
# Test bundles are NOT staged into the genesis image: genesis-check
# never references /usr/share/sevyn/test-bundles, and the m3/m9
# checks boot their own images, whose scripts build + stage their
# own copies (build-m3-image.sh / build-m9-image.sh). Staging them
# here cost 825,178 initramfs B (1,650,356 image B) for nothing.
# The bundles are still built above (lines 662-667) — the build
# proves the toolchain works in this image's environment.
cp "$BUILD_TMP/trusted-keys/"*.pub "$STAGE/usr/share/sevyn/trusted-keys/"
# Persistent official Store key(s) from the repo (v2/image/trusted-keys):
# Store-published official bundles are signed with the long-lived Store
# key, not the fresh per-image key above. Without staging it the loader
# refuses v2-signed official bundles as system-app replacements
# (Settings/Store updates on the GF65, 2026-12-18). Verify each file is
# 32 raw bytes and its sha256 starts with its <keyId> filename.
for pub in "$ROOT/image/trusted-keys/"*.pub; do
  [ -f "$pub" ] || continue
  python3 -c "import hashlib,pathlib,sys; p=pathlib.Path(sys.argv[1]); raw=p.read_bytes(); assert len(raw)==32, p; assert hashlib.sha256(raw).hexdigest().startswith(p.stem), p" "$pub" \
    || { echo "error: $pub is not a valid trusted key (32 raw bytes, keyId = sha256 prefix)" >&2; exit 1; }
  cp "$pub" "$STAGE/usr/share/sevyn/trusted-keys/"
done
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
# Data-partition grow healer (2027-01-01): existing installs capped
# at 8192 MiB grow into adjacent unallocated space at boot.
cp "$ROOT/image/grow-data.sh" "$STAGE/usr/local/bin/sevyn-grow-data"
chmod 0755 "$STAGE/usr/local/bin/sevyn-grow-data"
cp "$ROOT/ai/grant.json" "$STAGE/usr/share/sevyn/ai/grant.json"
cp "$ROOT/ai/grant-god.json" "$STAGE/usr/share/sevyn/ai/grant-god.json"

# --- App build toolchain (on-device app authoring) ------------------------
# hermesc (pinned release binary) + the build script + the renderer
# sources + host.ts + the react-native shim + the P1-B stub set
# (stubs/) + the toolchain node_modules. `sevyn app build` runs this
# on-device. B0/W4 adds the Metro path: build-metro.mjs +
# metro.config.js + babel.config.js + env.js + the 4 machinery stubs
# (stubs/) + the rn/ adapters + the vendored react-native 0.88 tree
# (vendor/, 37 MB). The whole dir is ~138 MB on an ~870 MB image
# (~101 MB toolchain + 37 MB vendor) — the Metro decision (Kevon,
# 2026-12-01) was made ignoring time and difficulty; the size is
# reported here, not re-litigated.
mkdir -p "$STAGE/usr/share/sevyn/app-build/renderer"
mkdir -p "$STAGE/usr/share/sevyn/app-build/stubs"
mkdir -p "$STAGE/usr/share/sevyn/app-build/rn"
mkdir -p "$STAGE/usr/share/sevyn/app-build/vendor"
cp "$BUILD_TMP/hermes-cli/hermesc" "$STAGE/usr/share/sevyn/app-build/hermesc"
chmod 0755 "$STAGE/usr/share/sevyn/app-build/hermesc"
cp "$ROOT/app-build/build-user-app.mjs" "$STAGE/usr/share/sevyn/app-build/"
# Bundle signing (signature v2): `sevyn app keygen` / `sevyn app sign`
# delegate to this zero-dependency script under the staged node.
cp "$ROOT/app-build/sign-bundle.mjs" "$STAGE/usr/share/sevyn/app-build/"
cp "$ROOT/app-build/build-metro.mjs" "$ROOT/app-build/metro.config.js" "$ROOT/app-build/babel.config.js" "$ROOT/app-build/env.js" "$STAGE/usr/share/sevyn/app-build/"
cp "$ROOT/app-build/react-native.js" "$ROOT/app-build/list-scroll.js" "$ROOT/app-build/shell-sdk.js" "$ROOT/app-build/agent-sdk.js" "$STAGE/usr/share/sevyn/app-build/"
cp "$ROOT/app-build/stubs/stub-reanimated.js" "$ROOT/app-build/stubs/stub-gesture-handler.js" "$ROOT/app-build/stubs/stub-safe-area.js" "$ROOT/app-build/stubs/stub-screens.js" "$ROOT/app-build/stubs/stub-empty.js" "$ROOT/app-build/stubs/stub-turbo-module-registry.js" "$ROOT/app-build/stubs/stub-renderer-proxy.js" "$ROOT/app-build/stubs/stub-native-module.js" "$ROOT/app-build/stubs/legend-list.js" "$ROOT/app-build/stubs/stub-bottom-sheet.js" "$ROOT/app-build/stubs/stub-svg.js" "$ROOT/app-build/stubs/stub-skia.js" "$ROOT/app-build/stubs/stub-expo-blur.js" "$ROOT/app-build/stubs/stub-expo-updates.js" "$ROOT/app-build/stubs/stub-multi-slider.js" "$ROOT/app-build/stubs/expo-font.js" "$ROOT/app-build/stubs/image-source.js" "$ROOT/app-build/stubs/media-scan.js" "$ROOT/app-build/stubs/sevyn-services.js" "$ROOT/app-build/stubs/stub-expo-apple-authentication.js" "$ROOT/app-build/stubs/stub-expo-audio.js" "$ROOT/app-build/stubs/stub-expo-auth-session.js" "$ROOT/app-build/stubs/stub-expo-background-task.js" "$ROOT/app-build/stubs/stub-expo-clipboard.js" "$ROOT/app-build/stubs/stub-expo-constants.js" "$ROOT/app-build/stubs/stub-expo-crypto.js" "$ROOT/app-build/stubs/stub-expo-device.js" "$ROOT/app-build/stubs/stub-expo-document-picker.js" "$ROOT/app-build/stubs/stub-expo-file-system.js" "$ROOT/app-build/stubs/stub-expo-glass-effect.js" "$ROOT/app-build/stubs/stub-expo-haptics.js" "$ROOT/app-build/stubs/stub-expo-iap.js" "$ROOT/app-build/stubs/stub-expo-image-picker.js" "$ROOT/app-build/stubs/stub-expo-image.js" "$ROOT/app-build/stubs/stub-expo-keep-awake.js" "$ROOT/app-build/stubs/stub-expo-linear-gradient.js" "$ROOT/app-build/stubs/stub-expo-linking.js" "$ROOT/app-build/stubs/stub-expo-localization.js" "$ROOT/app-build/stubs/stub-expo-location.js" "$ROOT/app-build/stubs/stub-expo-media-library.js" "$ROOT/app-build/stubs/stub-expo-notifications.js" "$ROOT/app-build/stubs/stub-expo-screen-capture.js" "$ROOT/app-build/stubs/stub-expo-secure-store.js" "$ROOT/app-build/stubs/stub-expo-sharing.js" "$ROOT/app-build/stubs/stub-expo-splash-screen.js" "$ROOT/app-build/stubs/stub-expo-sqlite.js" "$ROOT/app-build/stubs/stub-expo-status-bar.js" "$ROOT/app-build/stubs/stub-expo-symbols.js" "$ROOT/app-build/stubs/stub-expo-task-manager.js" "$ROOT/app-build/stubs/stub-expo-tracking-transparency.js" "$ROOT/app-build/stubs/stub-expo-ui.js" "$ROOT/app-build/stubs/stub-expo-video.js" "$ROOT/app-build/stubs/stub-expo-web-browser.js" "$ROOT/app-build/stubs/stub-expo-widgets.js" "$ROOT/app-build/stubs/stub-expo.js" "$ROOT/app-build/stubs/appearance.js" "$ROOT/app-build/stubs/unsupported.js" "$ROOT/app-build/stubs/rn-inventory.js" "$ROOT/app-build/stubs/rn-p3.js" "$ROOT/app-build/stubs/rn-complete.js" "$ROOT/app-build/stubs/rn-core.js" "$ROOT/app-build/stubs/rn-virtual.js" "$ROOT/app-build/stubs/rn-p3-back-handler.js" "$ROOT/app-build/stubs/rn-p3-toast-android.js" "$ROOT/app-build/stubs/rn-p3-permissions-android.js" "$ROOT/app-build/stubs/rn-p3-components.js" "$ROOT/app-build/stubs/rn-p3-drawer-layout.js" "$ROOT/app-build/stubs/rn-p3-progress-bar.js" "$ROOT/app-build/stubs/rn-p3-input-accessory.js" "$STAGE/usr/share/sevyn/app-build/stubs/"
cp "$ROOT/app-build/rn/"*.js "$STAGE/usr/share/sevyn/app-build/rn/"
cp -a "$ROOT/rn/vendor/react-native-0.88" "$STAGE/usr/share/sevyn/app-build/vendor/react-native-0.88"
cp "$ROOT/apps/src/host.ts" "$STAGE/usr/share/sevyn/app-build/host.ts"
cp "$ROOT/rn/renderer/"*.js "$STAGE/usr/share/sevyn/app-build/renderer/"
cp -a "$APP_BUILD_DIR/node_modules" "$STAGE/usr/share/sevyn/app-build/node_modules"
# B0/W4 size: the staged vendor tree + toolchain node_modules pushed
# the image over GitHub's 2 GiB release-asset cap (2,170,552,320 B on
# the #245 head vs the 2,147,483,648 cap — 23,068,672 B over). Prune
# the STAGED copies only — the repo trees stay whole (Fabric CI builds
# from the vendor tree; the toolchain node_modules builds the test
# bundles above). Every initramfs byte costs 2 image bytes (data disk
# = 2x(kernel+initramfs)+33 MB). Measured with gzip -9 on staged
# replicas (2026-12-01): vendor dead dirs + __tests__ + *.md +
# react-devtools-core + @types + terser = 9,100,730 initramfs B
# (18,201,460 image B); node_modules *.map/*.md/*.d.ts = 2,314,453
# initramfs B (4,628,906 image B); unstaged test bundles = 825,178
# initramfs B (1,650,356 image B). Total ~24.5 MB image vs 23.1 MB
# needed (~1.4 MB margin, plus the unstaged m3 fixtures).
# NOT cut — verified required by rebuilding Metro after removal:
# the polyfill cluster (caniuse-lite <- browserslist <-
# @babel/helper-compilation-targets; babel-plugin-polyfill-corejs3 +
# core-js-compat + babel-plugin-polyfill-regenerator <-
# @babel/plugin-transform-runtime, which the RN preset uses).
# The *.map/*.md/*.d.ts cuts were verified the same way: both
# bundlers rebuild clean against the pruned replica and the Metro
# bundle still mounts + taps under the host harness (Metro runs
# sourceMap:false; nothing on-device typechecks; esbuild strips
# types without .d.ts).
VENDOR_STAGE="$STAGE/usr/share/sevyn/app-build/vendor/react-native-0.88"
NM_STAGE="$STAGE/usr/share/sevyn/app-build/node_modules"
# Vendor dirs that exist only to build native iOS/Android/C++ targets
# or to document the package — never read by Metro or the host at
# bundle time. Libraries/ + src/ stay: 170 files import src/private.
for d in ReactCommon ReactAndroid scripts React types_DEPRECATED flow ReactCxxPlatform __typetests__ sdks ReactApple third-party-podspecs; do
  rm -rf "$VENDOR_STAGE/$d"
done
rm -f "$VENDOR_STAGE/Package.swift"
find "$VENDOR_STAGE" -type d -name '__tests__' -prune -exec rm -rf {} +
find "$VENDOR_STAGE" -type f -name '*.md' -delete
# react-devtools-core: required only by the vendor's
# setUpReactDevTools, which the stubbed InitializeCore never loads —
# and Metro runs dev:false, so no inspector attaches. @types/* are
# type-only (Babel strips types; no tsc runs on-device). terser is
# Metro's minifier, but build-metro.mjs passes minify:false, so it is
# never loaded. None of the three is in the built Metro bundle
# (verified: the bundle contains no react-devtools-core reference).
rm -rf "$NM_STAGE/react-devtools-core" "$NM_STAGE/@types" "$NM_STAGE/terser"
# Devtools-only / documentation / type-only files in the toolchain
# node_modules: *.map (Metro runs sourceMap:false), *.md (READMEs,
# never read), *.d.ts (no tsc runs on-device; esbuild strips types).
find "$NM_STAGE" -type f -name '*.map' -delete
find "$NM_STAGE" -type f -name '*.md' -delete
find "$NM_STAGE" -type f -name '*.d.ts' -delete
# ESP slice-1 trim: test trees and vendor type declarations are
# never loaded by Metro/esbuild on-device (same verified class as
# the vendor __tests__ prune above).
find "$NM_STAGE" -type d -name '__tests__' -prune -exec rm -rf {} +
find "$VENDOR_STAGE" -type f -name '*.d.ts' -delete
# Expo vector icons in the staged toolchain: SevynOS uses the
# Ionicons + MaterialCommunityIcons sets; the other sets' fonts
# (~2 MB) and glyphmaps are pruned from the STAGED copy only (the
# repo package stays whole for CI builds). A user app importing
# another set on-device fails its build loudly at font packing,
# never paints tofu.
VI_STAGE="$NM_STAGE/@expo/vector-icons/build/vendor/react-native-vector-icons"
if [ -d "$VI_STAGE/Fonts" ]; then
  find "$VI_STAGE/Fonts" -type f ! -name 'Ionicons.ttf' ! -name 'MaterialCommunityIcons.ttf' -delete
  find "$VI_STAGE/glyphmaps" -type f ! -name 'Ionicons.json' ! -name 'MaterialCommunityIcons.json' -delete
fi
find "$NM_STAGE" -type d -name prebuilds \
  -exec sh -c 'for d in "$1"/*/; do case "$d" in */linux-x64/) ;; *) rm -rf "$d" ;; esac; done' _ {} \; 2>/dev/null || true
[ ! -d "$VENDOR_STAGE/ReactCommon" ] || { echo "error: vendor prune did not run" >&2; exit 1; }
[ -x "$STAGE/usr/share/sevyn/app-build/hermesc" ] || { echo "error: staged hermesc not executable" >&2; exit 1; }
[ -f "$STAGE/usr/share/sevyn/app-build/sign-bundle.mjs" ] || { echo "error: staged sign-bundle.mjs missing" >&2; exit 1; }
[ -f "$STAGE/usr/share/sevyn/app-build/vendor/react-native-0.88/package.json" ] || { echo "error: staged RN vendor tree missing" >&2; exit 1; }
echo "app-build toolchain staged ($(du -sh "$STAGE/usr/share/sevyn/app-build" | cut -f1))"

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
find "$STAGE/usr/share/sevyn/code-server" -name '*.md' -type f -delete
# Chat/debug built-in extensions (~2.41 MB gz): Sevyn Code has its
# own AI panel; JS debug/profile/mermaid-chat are not the editor.
rm -rf "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/mermaid-chat-features" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/ms-vscode.js-debug"
# KaTeX ships ttf+woff+woff2 of every font; Chromium renders
# woff2, the other two formats are dead (~876 KB raw). Plus
# opentype.js test/example trees. Public 51932090911 measured
# 497,096,129 bytes — 71 KB over the ceiling; this is the margin.
rm -f "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/katex/dist/fonts/"*.ttf \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/katex/dist/fonts/"*.woff
rm -rf "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/opentype.js/test" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/opentype.js/examples" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/ms-vscode.vscode-js-profile-table"
echo "code-server: dropped $MAP_COUNT *.map files (devtools-only) + *.md"
# ESP slice-1 trim: native-module prebuilds for other platforms
# (darwin/win32/linux-arm64/...) can never load on this x86_64
# image, and the colorize/test-resolver extensions exist only for
# VS Code's own test suite. Keep linux-x64 prebuilds only.
find "$STAGE/usr/share/sevyn/code-server" -type d -name prebuilds \
  -exec sh -c 'for d in "$1"/*/; do case "$d" in */linux-x64/) ;; *) rm -rf "$d" ;; esac; done' _ {} \; 2>/dev/null || true
rm -rf "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/vscode-colorize-tests" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/vscode-test-resolver"
# ESP slice 2 trims (dead on SevynOS, measured on the 4.105.0
# tarball): GitHub/Microsoft account auth + tunnel forwarding
# (Sevyn Code signs in with Sevyn ID, never those), ipynb
# notebooks, and the Windows-only native modules. Tree-sitter
# grammars for languages Sevyn Code does not semantically
# highlight here (c-sharp/ruby/java/go/cpp wasm, ~8 MB raw);
# js/ts/tsx/css/python/rust/regex/ini stay. The ripgrep binary
# ships unstripped.
rm -rf "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/github-authentication" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/microsoft-authentication" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/tunnel-forwarding" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/ipynb" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/@vscode/windows-registry" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/@vscode/windows-process-tree" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/@vscode/deviceid"
for _wasm in tree-sitter-c-sharp tree-sitter-ruby tree-sitter-java tree-sitter-go tree-sitter-cpp; do
  rm -f "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/@vscode/tree-sitter-wasm/wasm/$_wasm.wasm"
done
strip --strip-all "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/@vscode/ripgrep/bin/rg" 2>/dev/null || true
# Microsoft telemetry SDKs (1ds + Application Insights, ~26 MB
# raw): dead weight in Sevyn Code and not something SevynOS
# ships. Removing them also bought back the transition-ceiling
# headroom the Underground assets spent (475.5 -> under 474 MiB).
rm -rf "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/@microsoft"
# Dead source trees inside code-server node_modules (native
# module sources/deps, katex sources) + the js-debug extension
# (VS Code's JS debugger, not wired to any SevynOS target).
# Measured ~2.7 MB compressed — the margin that puts the
# transition image under the 474 MiB ceiling (498.6 MB before).
rm -rf "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/node-pty/third_party" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/node-pty/deps" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/node-pty/src" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/@vscode/spdlog/deps" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/@vscode/spdlog/src" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/katex/src" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/katex/contrib" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/katex/dist/contrib" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/katex/dist/katex.mjs" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/node_modules/@xterm/addon-webgl/src" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/markdown-language-features/notebook-out" \
  "$STAGE/usr/share/sevyn/code-server/lib/vscode/extensions/ms-vscode.js-debug"
# Tuned Sevyn Code defaults (IDE Slice D). The integrated terminal
# stays the `sevyn` CLI (no Linux shell for users/developers — the
# locked rule; git runs through the SCM panel / `sevyn` verbs, not a
# bash terminal). Perf choices for the GF65: minimap off, no
# telemetry/update checks, autosave so the dev watch loop sees edits.
# This staged copy is the SEED: init copies it to the persistent
# /data/code-server/User on first boot and bind-mounts that over
# /root/.local/share/code-server, so settings/extensions survive
# reboots and nightly updates (the initramfs root does not).
cat >"$STAGE/root/.local/share/code-server/User/settings.json" <<'EOF'
{
  "terminal.integrated.defaultProfile.linux": "sevyn",
  "terminal.integrated.profiles.linux": {
    "sevyn": { "path": "/usr/local/bin/sevyn" }
  },
  "workbench.startupEditor": "none",
  "workbench.sideBar.location": "left",
  "workbench.panel.defaultLocation": "bottom",
  "editor.fontSize": 14,
  "editor.tabSize": 2,
  "editor.insertSpaces": true,
  "editor.minimap.enabled": false,
  "editor.formatOnSave": false,
  "files.autoSave": "afterDelay",
  "files.autoSaveDelay": 1000,
  "files.eol": "\n",
  "telemetry.telemetryLevel": "off",
  "update.mode": "none",
  "extensions.autoUpdate": false,
  "security.workspace.trust.enabled": false,
  "git.enabled": true,
  "git.path": "/usr/bin/git",
  "git.openRepositoryInParentFolders": "always",
  "git.autofetch": false,
  "json.schemas": [
    {
      "fileMatch": ["manifest.json"],
      "url": "file:///usr/share/sevyn/code-server/sevyn-manifest.schema.json"
    }
  ]
}
EOF
# .sevyn manifest JSON schema (loader parity: build-user-app.mjs
# validateManifest — user builds are never system/protected, so those
# fields are absent here on purpose).
cat >"$STAGE/usr/share/sevyn/code-server/sevyn-manifest.schema.json" <<'EOF'
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": ".sevyn app manifest",
  "type": "object",
  "additionalProperties": false,
  "required": ["id", "name", "version", "color", "glyph"],
  "properties": {
    "id": {
      "type": "string",
      "pattern": "^[a-z0-9][a-z0-9_-]{0,63}$",
      "description": "Unique app id (lowercase letters, digits, - and _; not 'shell')"
    },
    "name": { "type": "string", "minLength": 1, "maxLength": 64 },
    "version": {
      "type": "string",
      "pattern": "^\\d{1,5}\\.\\d{1,5}\\.\\d{1,5}$",
      "description": "X.Y.Z"
    },
    "color": { "type": "string", "pattern": "^#[0-9a-fA-F]{6}$" },
    "glyph": { "type": "string", "minLength": 1, "maxLength": 4 },
    "permissions": {
      "type": "array",
      "uniqueItems": true,
      "items": {
        "enum": ["status.read", "cli.exec", "camera", "microphone", "browser", "notifications"]
      }
    },
    "singleInstance": { "type": "boolean", "default": true },
    "renderer": { "enum": ["reconciler", "fabric"], "default": "reconciler" }
  }
}
EOF
# RN + manifest snippets for .sevyn app authoring.
cat >"$STAGE/root/.local/share/code-server/User/snippets/typescriptreact.json" <<'EOF'
{
  "Sevyn app screen": {
    "prefix": "sevyn-screen",
    "body": [
      "import React from 'react';",
      "import { SafeAreaView, StyleSheet, Text, View } from 'react-native';",
      "",
      "export default function ${1:App}() {",
      "  return (",
      "    <SafeAreaView style={styles.root}>",
      "      <View style={styles.body}>",
      "        <Text style={styles.title}>${2:Hello SevynOS}</Text>",
      "        $0",
      "      </View>",
      "    </SafeAreaView>",
      "  );",
      "}",
      "",
      "const styles = StyleSheet.create({",
      "  root: { flex: 1 },",
      "  body: { flex: 1, padding: 16 },",
      "  title: { fontSize: 24, fontWeight: '700' },",
      "});"
    ],
    "description": "React Native screen for a .sevyn app"
  },
  "Sevyn pressable button": {
    "prefix": "sevyn-button",
    "body": [
      "<Pressable onPress={() => $2} style={styles.button}>",
      "  <Text style={styles.buttonText}>${1:Tap me}</Text>",
      "</Pressable>$0"
    ],
    "description": "Pressable button (import Pressable from react-native)"
  }
}
EOF
cat >"$STAGE/root/.local/share/code-server/User/snippets/json.json" <<'EOF'
{
  "Sevyn manifest": {
    "prefix": "sevyn-manifest",
    "body": [
      "{",
      "  \"id\": \"${1:my-app}\",",
      "  \"name\": \"${2:My App}\",",
      "  \"version\": \"1.0.0\",",
      "  \"color\": \"#${3:5B5BD6}\",",
      "  \"glyph\": \"${4:M}\",",
      "  \"permissions\": [],",
      "  \"singleInstance\": true,",
      "  \"renderer\": \"fabric\"",
      "}$0"
    ],
    "description": ".sevyn app manifest.json"
  }
}
EOF
# Seed copy init uses on first boot (the staged /root tree is hidden
# once the persistent bind-mount lands, so keep the seed elsewhere).
cp -a "$STAGE/root/.local/share/code-server/User/." "$STAGE/usr/share/sevyn/code-seed/User/"

# Git for the SCM panel (IDE Slice D): /usr/bin/git + ssh/ssh-keygen
# ride the main copy-closure above; git's exec dir does not. Most of
# /usr/lib/git-core is hardlinks to the one git binary — staging them
# as copies would add ~500 MB, so hardlinked helpers become symlinks
# to /usr/bin/git (git dispatches on argv[0] either way). Distinct
# binaries: git-remote-https is the one SCM needs (clone/fetch/push
# over HTTPS, CA bundle already staged for Chromium); the server/mail
# helpers (git-daemon, git-http-backend, git-imap-send) stay out —
# image budget. Small scripts (credential helpers, mergetools) copy.
for _f in "$SYSROOT/usr/bin/git" "$SYSROOT/usr/bin/ssh" "$SYSROOT/usr/bin/ssh-keygen"; do
  [ -x "$_f" ] || { echo "error: missing $_f (install git + openssh-client in the sysroot)" >&2; exit 1; }
done
[ -d "$SYSROOT/usr/lib/git-core" ] || { echo "error: sysroot has no /usr/lib/git-core (install git)" >&2; exit 1; }
GIT_INODE=$(stat -c %i "$SYSROOT/usr/bin/git")
for _src in "$SYSROOT"/usr/lib/git-core/*; do
  _name=$(basename "$_src")
  case "$_name" in
    git-daemon|git-http-backend|git-imap-send|git-shell|scalar|git-http-fetch|git-http-push|git-remote-ftp|git-remote-ftps) continue ;;
    # git-remote-http STAYS: git-remote-https is a symlink to it.
  esac
  if [ -L "$_src" ]; then
    cp -a "$_src" "$STAGE/usr/lib/git-core/$_name"
  elif [ -d "$_src" ]; then
    cp -a "$_src" "$STAGE/usr/lib/git-core/$_name"
  elif [ "$(stat -c %i "$_src")" = "$GIT_INODE" ]; then
    ln -s ../../bin/git "$STAGE/usr/lib/git-core/$_name"
  elif [ "$_name" = "git-remote-https" ]; then
    python3 "$ROOT/image/copy-closure.py" "$SYSROOT" "$STAGE" \
      "$_src:/usr/lib/git-core/git-remote-https" \
      || { echo "error: git-remote-https closure failed" >&2; exit 1; }
  else
    cp -a "$_src" "$STAGE/usr/lib/git-core/$_name"
  fi
done
[ -x "$STAGE/usr/lib/git-core/git-remote-https" ] || { echo "error: git-remote-https not staged" >&2; exit 1; }
# Templates (git init) + system config: no pager (less is not staged),
# main as the default branch. No identity is invented — the user sets
# user.name/user.email in ~/.gitconfig (persisted via /data bind).
if [ -d "$SYSROOT/usr/share/git-core/templates" ]; then
  cp -a "$SYSROOT/usr/share/git-core/templates" "$STAGE/usr/share/git-core/templates"
fi
cat >"$STAGE/etc/gitconfig" <<'EOF'
[init]
	defaultBranch = main
[core]
	pager = cat
EOF
# ssh client config: accept-new host keys (first GitHub connect works
# without a terminal prompt the SCM panel cannot show).
cat >"$STAGE/etc/ssh/ssh_config" <<'EOF'
Host *
    StrictHostKeyChecking accept-new
EOF
strip --strip-all "$STAGE/usr/bin/git" "$STAGE/usr/bin/ssh" "$STAGE/usr/bin/ssh-keygen" "$STAGE/usr/lib/git-core/git-remote-https" 2>/dev/null || true
echo "git staged: $(ls "$STAGE/usr/lib/git-core" | wc -l) helpers in /usr/lib/git-core"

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
# The NSS copies below are the first write to
# $STAGE/usr/lib/x86_64-linux-gnu: the M13 builder gets that directory
# for free from its Weston closure pairs, but this builder stages no
# Weston, so create it explicitly or the first cp dies with
# "No such file or directory".
mkdir -p "$STAGE/etc/ssl" "$STAGE/etc/fonts" "$STAGE/usr/lib/x86_64-linux-gnu"
cp -r "$SYSROOT/etc/ssl/certs" "$STAGE/etc/ssl/certs"
# CA symlink targets (2026-12-18 TLS audit): /etc/ssl/certs is
# almost entirely symlinks — every named .pem and hash link points
# at /usr/share/ca-certificates/mozilla/*.crt. cp -r above copies
# the links, not their targets, so the image shipped a cert dir
# whose only real file was the ca-certificates.crt bundle. Anything
# doing hashed-dir trust lookup (GnuTLS/glib-networking for WPE,
# OpenSSL for git) then sees an effectively empty trust store and
# HTTPS fails silently. Stage the target tree, then prove no link
# in the staged cert dir dangles.
if [ -d "$SYSROOT/usr/share/ca-certificates" ]; then
  mkdir -p "$STAGE/usr/share"
  cp -a "$SYSROOT/usr/share/ca-certificates" "$STAGE/usr/share/ca-certificates"
  # Locally-installed CAs link into /usr/local/share/ca-certificates.
  if [ -d "$SYSROOT/usr/local/share/ca-certificates" ]; then
    mkdir -p "$STAGE/usr/local/share"
    cp -a "$SYSROOT/usr/local/share/ca-certificates" "$STAGE/usr/local/share/ca-certificates"
  fi
else
  echo "warning: $SYSROOT/usr/share/ca-certificates not found; dereferencing CA links instead" >&2
  rm -rf "$STAGE/etc/ssl/certs"
  cp -rL "$SYSROOT/etc/ssl/certs" "$STAGE/etc/ssl/certs"
fi
[ -s "$STAGE/etc/ssl/certs/ca-certificates.crt" ] || { echo "error: staged CA bundle missing or empty" >&2; exit 1; }
# Prove the staged trust store actually resolves: count cert links
# whose targets exist inside the stage, drop any that still dangle
# (build-host-local CAs whose package is not staged — same pattern
# as the fontconfig conf.d cleanup below), and hard-fail if the
# resolvable count is implausibly low, which is the empty-trust-
# store failure this guards against.
_resolved=0
for _link in "$STAGE/etc/ssl/certs/"*; do
  [ -L "$_link" ] || continue
  _target="$(readlink "$_link")"
  case "$_target" in
    /*) _staged="$STAGE$_target" ;;
    *) _staged="$STAGE/etc/ssl/certs/$_target" ;;
  esac
  if [ -e "$_staged" ]; then
    _resolved=$((_resolved + 1))
  else
    echo "warning: dropping dangling CA cert link $_link -> $_target" >&2
    rm -f "$_link"
  fi
done
[ "$_resolved" -ge 50 ] || { echo "error: only $_resolved CA cert links resolve in stage (trust store would be empty)" >&2; exit 1; }
echo "CA certs staged: bundle + $_resolved resolvable cert links"
cp -r "$SYSROOT/etc/fonts/." "$STAGE/etc/fonts/"
# Fontconfig conf.avail (2026-12-14 blank-emoji hardening): most
# /etc/fonts/conf.d entries are absolute symlinks into
# /usr/share/fontconfig/conf.avail (10-hinting, 30-metric-aliases,
# 40-nonlatin, 45-generic, 45-latin, 49-sansserif, ...), and the
# cp -r above copies the links, not their targets — so the image
# shipped a conf.d full of dangling aliases and fontconfig
# (Chromium/WPE) fell back with no generic-family or non-Latin
# rules at all. Stage the conf.avail tree the links point at
# (etc/fonts/conf.avail, the relative-link target, already rides
# along in the cp -r above), then drop any conf.d link that still
# dangles in the staged tree (its package is not in the sysroot)
# with a warning, so the staged fontconfig is self-consistent.
if [ -d "$SYSROOT/usr/share/fontconfig/conf.avail" ]; then
  mkdir -p "$STAGE/usr/share/fontconfig"
  cp -a "$SYSROOT/usr/share/fontconfig/conf.avail" "$STAGE/usr/share/fontconfig/"
else
  echo "warning: $SYSROOT/usr/share/fontconfig/conf.avail not found," \
    "fontconfig aliases will dangle" >&2
fi
for link in "$STAGE/etc/fonts/conf.d/"*; do
  [ -L "$link" ] || continue
  target="$(readlink "$link")"
  case "$target" in
    /*) staged="$STAGE$target" ;;
    *) staged="$STAGE/etc/fonts/conf.d/$target" ;;
  esac
  if [ ! -e "$staged" ]; then
    echo "warning: dropping dangling fontconfig link $link -> $target" >&2
    rm -f "$link"
  fi
done
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libnssckbi.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libnssckbi.so" "$STAGE/usr/lib/x86_64-linux-gnu/libnssckbi.so"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libsoftokn3.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libsoftokn3.so" "$STAGE/usr/lib/x86_64-linux-gnu/libsoftokn3.so"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libsqlite3.so.0" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libsqlite3.so.0" "$STAGE/usr/lib/x86_64-linux-gnu/libsqlite3.so.0"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libfreebl3.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libfreebl3.so" "$STAGE/usr/lib/x86_64-linux-gnu/libfreebl3.so"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libfreeblpriv3.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libfreeblpriv3.so" "$STAGE/usr/lib/x86_64-linux-gnu/libfreeblpriv3.so"
[ -f "$SYSROOT/usr/lib/x86_64-linux-gnu/libnssdbm3.so" ] && cp "$SYSROOT/usr/lib/x86_64-linux-gnu/libnssdbm3.so" "$STAGE/usr/lib/x86_64-linux-gnu/libnssdbm3.so"

# DHCP script for busybox udhcpc (M7): on `bound` (and `renew`)
# configure the address + route + resolv.conf from the offer.
# busybox udhcpc passes $interface, $ip, $subnet, $router, $dns
# (space-separated) and $lease (seconds) as environment variables.
# Wired DHCP retry (2026-12-15, Mac ethernet): a lease also records
# its expiry in /run/udhcpc-<iface>.lease ("<expiry-epoch>
# <lease-seconds>") so init's link monitor can renew before expiry
# instead of the old single boot-time pass expiring silently, and
# `deconfig` keeps a still-valid address (a renewal round starts
# with deconfig — clearing a live lease there would drop the
# network if the renewal then failed).
# Captive portal (2026-12-24): udhcpc requests DHCP option 114
# (RFC 8908 captive-portal API URL, -O 114 in dhcp_renew_iface);
# bound/renew records it in /run/udhcpc-<iface>.capport for the
# `sevyn net wifi captive` probe, absent/expired removes it.
# BusyBox exports an option it has no name for as hex
# ($opt114=0x...); a named export ($captive_portal) is checked
# too, and the hex form is decoded here so the file always
# holds the plain URL.
cat >"$STAGE/etc/udhcpc.script" <<'UDHCPC_EOF'
#!/bin/busybox sh
# Route/DNS faults are logged, never discarded (2026-12-15 net
# hardening): a lease whose default route failed to install used
# to look exactly like a working network until every connect
# timed out.
ulog() { printf 'udhcpc.script %s: %s\n' "$interface" "$*" >>/tmp/udhcpc.log 2>/dev/null || true; }
case "$1" in
  bound|renew)
    /bin/busybox ifconfig "$interface" "$ip" netmask "$subnet" up 2>>/tmp/udhcpc.log \
      || ulog "ifconfig $ip/$subnet failed"
    # Wired wins over wifi when both hold leases: metric 10 vs
    # 100, so plugging a cable in actually moves traffic.
    if [ -d "/sys/class/net/$interface/wireless" ]; then _metric=100; _wireless=1; else _metric=10; _wireless=0; fi
    # Replace this interface's default route(s), never stack a
    # stale gateway ahead of the new one (cable moved to another
    # router: the old default would win). Bounded: at most a few
    # defaults can exist; stop when route del reports none left
    # (that failure is the expected stop, not an error).
    _n=0
    while [ "$_n" -lt 4 ] && /bin/busybox route del default dev "$interface" 2>/dev/null; do
      _n=$((_n + 1))
    done
    if [ -z "$router" ]; then
      ulog "lease has no router option - no default route installed"
    fi
    for r in $router; do
      /bin/busybox route add default gw "$r" dev "$interface" metric "$_metric" 2>>/tmp/udhcpc.log \
        || ulog "route add default gw $r dev $interface metric $_metric FAILED"
    done
    # Verify a default route via this interface actually landed;
    # a silent miss here is the "has IP, no internet" fault.
    _have_default=0
    while read _rif _rdest _rgw _rflags _rref _ruse _rmetric _rrest; do
      if [ "$_rif" = "$interface" ] && [ "$_rdest" = "00000000" ]; then _have_default=1; fi
    done < /proc/net/route
    [ "$_have_default" = "1" ] || ulog "WARNING no default route via $interface after lease (metric $_metric)"
    _lease="${lease:-3600}"
    case "$_lease" in ''|*[!0-9]*) _lease=3600;; esac
    [ "$_lease" -gt 0 ] || _lease=3600
    _now=$(/bin/busybox date +%s 2>/dev/null || echo 0)
    case "$_now" in ''|*[!0-9]*) _now=0;; esac
    if [ "$_now" -gt 0 ]; then
      printf '%s %s\n' "$((_now + _lease))" "$_lease" > "/run/udhcpc-$interface.lease" 2>/dev/null || true
    fi
    # RFC 8908 captive-portal API URL (option 114), if offered.
    _capport="${opt114:-}"
    [ -n "$_capport" ] || _capport="${captive_portal:-}"
    case "$_capport" in
      0x*|0X*)
        _hex=${_capport#0x}; _hex=${_hex#0X}
        _capport=""
        while [ -n "$_hex" ]; do
          _pair=$(printf '%.2s' "$_hex")
          _hex=${_hex#??}
          case "$_pair" in *[!0-9a-fA-F]*|'') _capport=""; break;; esac
          _capport="$_capport$(printf "\\$(printf '%03o' "0x$_pair")")"
        done
        ;;
    esac
    case "$_capport" in
      http://*|https://*)
        printf '%s\n' "$_capport" > "/run/udhcpc-$interface.capport" 2>/dev/null || true
        ;;
      *)
        rm -f "/run/udhcpc-$interface.capport" 2>/dev/null || true
        ;;
    esac
    # resolv.conf comes from the preferred interface only: wired
    # always writes; wifi writes only when no wired interface
    # holds a live lease or a default route (otherwise a wifi
    # renewal would stomp the wired DNS while traffic uses the
    # wired metric-10 route). Written tmp+rename so a reader
    # never sees a truncated file.
    _write_resolv=1
    if [ "$_wireless" = "1" ]; then
      for _p in /sys/class/net/*; do
        _other=${_p##*/}
        [ "$_other" = "$interface" ] && continue
        [ "$_other" = "lo" ] && continue
        [ -d "$_p/wireless" ] && continue
        if [ -f "/run/udhcpc-$_other.lease" ]; then
          read _oexpiry _orest < "/run/udhcpc-$_other.lease" 2>/dev/null || _oexpiry=0
          case "$_oexpiry" in ''|*[!0-9]*) _oexpiry=0;; esac
          if [ "$_oexpiry" -gt "$_now" ]; then _write_resolv=0; fi
        fi
      done
      if [ "$_write_resolv" = "1" ]; then
        while read _rif _rdest _rgw _rflags _rref _ruse _rmetric _rrest; do
          if [ "$_rdest" = "00000000" ] && [ "$_rif" != "$interface" ] \
             && [ ! -d "/sys/class/net/$_rif/wireless" ]; then
            _write_resolv=0
          fi
        done < /proc/net/route
      fi
      [ "$_write_resolv" = "1" ] || ulog "wifi lease: keeping wired resolv.conf (wired preferred)"
    fi
    if [ "$_write_resolv" = "1" ]; then
      _rtmp="/etc/resolv.conf.tmp.$$"
      : > "$_rtmp" 2>/dev/null || _rtmp=""
      if [ -n "$_rtmp" ]; then
        for d in $dns; do printf 'nameserver %s\n' "$d" >> "$_rtmp"; done
        # Fallback public resolvers (GF65, 2026-11-24: the ISP DNS
        # stopped answering mid-session and every lookup died —
        # the updater's download failed with it. The DHCP servers
        # stay first and are always consulted first; these are
        # only reached after they time out. glibc consults at
        # most three nameservers, so only fill up to three.)
        n=$(grep -c '^nameserver ' "$_rtmp" 2>/dev/null || true)
        n=${n:-0}
        for fb in 1.1.1.1 8.8.8.8; do
          if [ "$n" -lt 3 ] && ! grep -qx "nameserver $fb" "$_rtmp" 2>/dev/null; then
            printf 'nameserver %s\n' "$fb" >> "$_rtmp"
            n=$((n + 1))
          fi
        done
        mv "$_rtmp" /etc/resolv.conf 2>>/tmp/udhcpc.log \
          || { ulog "resolv.conf rename FAILED"; rm -f "$_rtmp" 2>/dev/null || true; }
      else
        ulog "resolv.conf tmp create FAILED - keeping existing file"
      fi
    fi
    ;;
  deconfig)
    # Keep a still-valid lease's address: udhcpc runs deconfig at
    # the start of a renewal round, and clearing there would drop
    # a working network if the renewal then got no answer. An
    # expired (or unknown) lease clears as before.
    _expiry=0
    if [ -f "/run/udhcpc-$interface.lease" ]; then
      read _expiry _rest < "/run/udhcpc-$interface.lease" 2>/dev/null || _expiry=0
      case "$_expiry" in ''|*[!0-9]*) _expiry=0;; esac
    fi
    _now=$(/bin/busybox date +%s 2>/dev/null || echo 0)
    case "$_now" in ''|*[!0-9]*) _now=0;; esac
    if [ "$_expiry" -le "$_now" ]; then
      /bin/busybox ifconfig "$interface" 0.0.0.0
      rm -f "/run/udhcpc-$interface.lease" 2>/dev/null || true
      rm -f "/run/udhcpc-$interface.capport" 2>/dev/null || true
    fi
    ;;
  leasefail|nak)
    # No lease this round. A still-valid address stays (see
    # deconfig); init's monitor retries with backoff.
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

# Data Genesis and its stack load with dlopen / by path (not via ldd):
# the DRI drivers + libgbm (the GLES renderer's GBM/EGL path), the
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
# Samsung Download Mode must never be probed as a modem: a
# ModemManager AT probe on the CDC tty wedges the Loke
# bootloader session (GF65/A02s 2026-12-31). ID_MM_DEVICE_IGNORE
# is ModemManager's documented opt-out; harmless when MM is
# absent, load-bearing if it ever ships.
mkdir -p "$STAGE/usr/lib/udev/rules.d"
cat >"$STAGE/usr/lib/udev/rules.d/99-sevyn-flash.rules" <<'UDEV_EOF'
# SevynOS Flash: Samsung Download Mode (Loke) is not a modem.
SUBSYSTEM=="usb", ATTRS{idVendor}=="04e8", ATTRS{idProduct}=="685d", ENV{ID_MM_DEVICE_IGNORE}="1"
SUBSYSTEM=="usb", ATTRS{idVendor}=="04e8", ATTRS{idProduct}=="6601", ENV{ID_MM_DEVICE_IGNORE}="1"
SUBSYSTEM=="usb", ATTRS{idVendor}=="04e8", ATTRS{idProduct}=="68c3", ENV{ID_MM_DEVICE_IGNORE}="1"
SUBSYSTEM=="tty", ATTRS{idVendor}=="04e8", ATTRS{idProduct}=="685d", ENV{ID_MM_DEVICE_IGNORE}="1"
SUBSYSTEM=="tty", ATTRS{idVendor}=="04e8", ATTRS{idProduct}=="6601", ENV{ID_MM_DEVICE_IGNORE}="1"
SUBSYSTEM=="tty", ATTRS{idVendor}=="04e8", ATTRS{idProduct}=="68c3", ENV{ID_MM_DEVICE_IGNORE}="1"
UDEV_EOF
# ESP slice-1 round 2: xkb geometry is ignored by libxkbcommon
# (keymaps resolve from symbols/types/keycodes/compat/rules).
rm -rf "$STAGE/usr/share/X11/xkb/geometry"
# ESP slice-1 trim: the painter loads DejaVu Sans + Sans Mono only
# (painter.cc kFontRegular/Bold/Mono/MonoBold); Serif faces are
# dead weight and fontconfig falls back to Sans for serif generics.
rm -f "$STAGE/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf" \
  "$STAGE/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf"
# Emoji font (SevynOS-owned, MIT — Microsoft fluentui-emoji; license
# in v2/image/fonts/LICENSE-FLUENT.txt): SevynEmoji.ttf is committed
# in the repo (18,441,064 bytes, 1,372 glyphs, CBDT 128 ppem strike —
# Kevon decided to keep the full size 2026-12-10). It is not a Debian
# package, so it cannot come from the sysroot like DejaVu; it is
# staged like the repo-owned wallpapers (cp $ROOT/..., fail loudly).
# The host painter loads it by default at this path.
[ -f "$ROOT/image/fonts/SevynEmoji.ttf" ] || { echo "error: missing emoji font $ROOT/image/fonts/SevynEmoji.ttf" >&2; exit 1; }
mkdir -p "$STAGE/usr/share/fonts/truetype/emoji"
cp "$ROOT/image/fonts/SevynEmoji.ttf" "$STAGE/usr/share/fonts/truetype/emoji/FluentEmoji3D.ttf"
# Assert the staged copy is the full font, not a truncated stub: a
# short copy would load as no face and emoji would silently fall
# back to monochrome DejaVu / .notdef on device (the painter logs
# "PAINTER emoji face ... colour probe" at startup either way).
[ "$(stat -c %s "$STAGE/usr/share/fonts/truetype/emoji/FluentEmoji3D.ttf")" = "$(stat -c %s "$ROOT/image/fonts/SevynEmoji.ttf")" ] || { echo "error: staged emoji font size mismatch" >&2; exit 1; }
echo "emoji font staged: $(stat -c %s "$STAGE/usr/share/fonts/truetype/emoji/FluentEmoji3D.ttf") bytes"
# Fontconfig emoji alias (2026-12-14 blank-emoji hardening): the
# staged face's family is "Sevyn Emoji", which nothing asks for —
# pages and apps ask for "emoji", "Apple Color Emoji", "Noto
# Color Emoji", "Segoe UI Emoji", or just fall back through
# sans-serif, and with the conf.d aliases dangling (fixed above)
# fontconfig clients (Chromium/WPE) rendered monochrome DejaVu
# smileys or blanks instead of the colour face. Alias the names
# people actually request to Sevyn Emoji, and append it weakly
# to the generic families so charset fallback reaches it for
# codepoints DejaVu lacks. 75- is fontconfig's emoji slot.
mkdir -p "$STAGE/etc/fonts/conf.d"
cat >"$STAGE/etc/fonts/conf.d/75-sevyn-emoji.conf" <<'EOF'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <!-- SevynOS: the staged colour emoji face (family "Sevyn Emoji",
       /usr/share/fonts/truetype/emoji/FluentEmoji3D.ttf) answers
       to the family names pages and apps actually request. -->
  <alias>
    <family>emoji</family>
    <prefer><family>Sevyn Emoji</family></prefer>
  </alias>
  <alias>
    <family>Apple Color Emoji</family>
    <prefer><family>Sevyn Emoji</family></prefer>
  </alias>
  <alias>
    <family>Noto Color Emoji</family>
    <prefer><family>Sevyn Emoji</family></prefer>
  </alias>
  <alias>
    <family>Segoe UI Emoji</family>
    <prefer><family>Sevyn Emoji</family></prefer>
  </alias>
  <alias>
    <family>Twitter Color Emoji</family>
    <prefer><family>Sevyn Emoji</family></prefer>
  </alias>
  <!-- Weak append to the generics: charset fallback for
       codepoints the text faces lack, never ahead of them. -->
  <alias binding="weak">
    <family>sans-serif</family>
    <prefer><family>Sevyn Emoji</family></prefer>
  </alias>
  <alias binding="weak">
    <family>serif</family>
    <prefer><family>Sevyn Emoji</family></prefer>
  </alias>
  <alias binding="weak">
    <family>monospace</family>
    <prefer><family>Sevyn Emoji</family></prefer>
  </alias>
</fontconfig>
EOF
[ -f "$STAGE/etc/fonts/conf.d/75-sevyn-emoji.conf" ] || \
  { echo "error: failed to stage fontconfig emoji alias" >&2; exit 1; }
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
# Genesis image: no libweston-* dir copy, no gl-renderer.so — those
# are Weston's loadable modules. Genesis renders with its own GLES
# renderer (Smithay) or the Pixman fallback, both linked into the
# sevyn-compositor binary; its only loadable graphics deps are the
# Mesa DRI drivers + libgbm, staged above.
# Adwaita cursor theme: the RN host loads "Adwaita" by name on every
# pointer enter (v2/rn/host/wayland.cc setCursor) — without it
# wl_cursor_theme_load returns NULL and the host never sets a cursor,
# so every window falls back to Genesis's 16px white arrow, which is
# near-invisible on light content (GF65: cursor invisible over the
# WebView and over other apps overlapping it). M13 staged this theme;
# the Genesis fork dropped it on the reasoning that Genesis draws its
# own arrow — but the host still needs the theme. Restore parity:
# cursors/ + index.theme only (~11 MB), the same two files M13
# staged. Fail loudly without left_ptr: a silently missing theme is
# exactly how this broke (public-build.yml installs
# adwaita-icon-theme, so the theme is present in CI).
mkdir -p "$STAGE/usr/share/icons"
if [ -d "$SYSROOT/usr/share/icons/Adwaita" ]; then
  mkdir -p "$STAGE/usr/share/icons/Adwaita"
  cp -a "$SYSROOT/usr/share/icons/Adwaita/cursors" "$STAGE/usr/share/icons/Adwaita/" 2>/dev/null || true
  cp -a "$SYSROOT/usr/share/icons/Adwaita/index.theme" "$STAGE/usr/share/icons/Adwaita/" 2>/dev/null || true
fi
[ -f "$STAGE/usr/share/icons/Adwaita/cursors/left_ptr" ] || { echo "error: Adwaita left_ptr not staged (install adwaita-icon-theme)" >&2; exit 1; }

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
# USB auto-mount: exfat + ntfs3 — the exFAT/NTFS drivers for removable
# sticks (vfat is built into the kernel). The init insmods every staged
# module at boot (sevyn-modules.txt), so these are loaded before
# mountd starts. The build fails loudly if either is absent from the
# sysroot — that is the verification.
# AI relay 1a: wireguard — the in-kernel WireGuard module the
# Tailscale mesh runs on. It lives in the BASE linux-modules
# package (not -extra), CONFIG_WIREGUARD=m, so no new apt install
# is needed to obtain it; the dep closure (libcurve25519-generic,
# udp_tunnel, ip6_udp_tunnel, libchacha20poly1305,
# curve25519-x86_64) resolves via modinfo. The build fails loudly
# if the module is absent — that is the verification.
# Bluetooth: bluetooth (core) + btusb (the GF65's Intel 9560 combo
# chip presents Bluetooth over USB) + btintel (its firmware loader;
# ibt-* firmware staged by stage-firmware.py) + btrtl/btbcm (the
# Realtek/Broadcom USB dongles a desktop might carry). The dep
# closure (rfkill, ecdh_generic, ...) resolves via modinfo; the
# build fails loudly if any is absent.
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
# Curated multi-vendor drivers (2026-12-14, driver audit): the
# allowlist above was GF65-shaped; a generic laptop needs its own
# Wi-Fi/GPU/audio/ethernet/storage drivers or the hardware is dead.
# Added below, dep closures resolved by stage-modules.py, firmware
# by stage-firmware.py --curated: ath9k/10k/11k/12k, rtw88/rtw89,
# brcmfmac, mt7921/7922/7925 Wi-Fi; amdgpu + xe GPU (after i915 so
# Intel keeps fb0/console on hybrid machines; nouveau stays for the
# GF65's Turing dGPU); SOF + USB audio + extra HDA codecs; r8169/
# e1000e/igc/igb + USB ethernet; AHCI SATA + SDHCI/MMC (Chromebook
# eMMC/SD storage); btmtk/hci_uart/btqca Bluetooth; Apple input
# (hid-apple/magicmouse/applesmc/bcm5974 for old MacBooks);
# thunderbolt + Intel ISH/HID. Sized on the KVM box at ~+12.4 MiB
# compressed modules; with curated firmware the pair fits the ESP
# budget guard headroom — the guard remains the hard gate and the
# build fails rather than publishing an unapplyable nightly.
# The build fails loudly if any named module is absent from the
# sysroot — that is the verification. (rtw89_8922ae and
# snd-sof-pci-intel-ptl do not exist in the 6.8 tree; omitted.)
# Full Mac support (2026-12-14, Kevon's mid-2012 15" MacBook Pro):
# b43/b43legacy (+bcma/ssb) for the BCM4331-class Broadcom Wi-Fi
# brcmfmac cannot drive; tg3 for the Unibody's BCM57765 ethernet
# (the Retina has no port); apple-gmux for GPU mux + panel
# backlight on dual-GPU Macs; mac_hid + hid-appleir (fn-key/IR);
# sbs (smart battery) + coretemp (CPU temps; applesmc above covers
# fans/backlight); firewire-ohci/sbp2 (Unibody FireWire 800);
# applespi + spi-pxa2xx-platform (2015-17 MacBook keyboard/
# trackpad); thunderbolt-net + ehci/ohci-pci (older USB, both
# built into the Ubuntu kernel); radeon for the 2011 AMD-GPU
# MacBook Pros (i915/nouveau above cover the 2012's HD 4000 +
# GT 650M). Touch Bar hid-appletb-bl/kbd were in PR #603 and
# broke the eac22e33 nightly: Ubuntu 6.8.0-155-generic carries
# no CONFIG_HID_APPLETB_* at all, so both modules are absent
# and stage-modules.py fails loudly. Removed 2026-12-14 after
# verifying this WHOLE list against 6.8.0-155-generic (every
# other named module exists as .ko.zst or modules.builtin);
# Touch Bar models wait for a kernel that ships the drivers.
# Retina MacBookPro10,1 + 11,x (2012-15, added 2026-12-14):
# already covered above -- i915 (HD 4000/Iris; Ivy/Haswell need
# no GuC/HuC/DMC firmware), nouveau (GT 650M/750M GK107), amdgpu
# (2015 R9 M370X = Tonga, firmware in stage-firmware.py),
# brcmfmac (BCM43602/4350 FullMAC; NOT BCM4360 — that SoftMAC
# chip needs the relink kit below), b43
# (10,1's BCM4331), btusb/btbcm, hid-apple/bcm5974/applesmc,
# snd-hda-codec-cirrus, ahci (10,1/11,x PCIe-AHCI SSD) + nvme
# (2015 SSD), sdhci_pci (SD slot), thunderbolt + tg3 (Apple TB
# ethernet adapter), apple-gmux (dual-GPU mux/backlight).
# apple_bl added for single-GPU Retinas (13" / iGPU-only 15"),
# which have no gmux: it is their panel backlight driver.
# HONEST LIMIT: the Retina FaceTime HD camera is PCIe
# (Broadcom 1570) with no upstream driver -- uvcvideo above
# covers the Unibody's USB camera only; Retina camera stays
# dark. HONEST FIRMWARE LIMIT: b43's firmware is
# Broadcom-proprietary, extracted with b43-fwcutter, and distros
# may not redistribute it — it is not in linux-firmware, so
# stage-firmware.py stages b43/ only if the build sysroot already
# has it extracted and warns otherwise. The driver ships; the
# BCM4331 radio stays dark until a firmware-extraction path
# exists. Same shape for the BCM20702 Bluetooth .hcd patch
# (Apple-extracted; staged only if present in the sysroot).
# Sized to stay inside the ESP budget guard's legacy-transition
# headroom (~13 MiB at f608e85); the guard remains the hard gate.
# mac80211 crypto, requested by name at key-install time
# (ccm(aes)/gcm(aes)/cmac(aes) for CCMP/GCMP/BIP) — NOT hard
# module deps, so dep closure never pulls them. Without them
# secured Wi-Fi refuses the PTK install on every chip (GF65
# iwlwifi + MacBook b43, Jamaica 2026-12-17) while open
# networks work. stage-modules.py skips builtins and fails
# loudly if a name is neither staged nor builtin, so listing
# them is safe on kernels that build them in.
# Game controllers: xpad + hid-microsoft (Xbox wired/wireless),
# hid-playstation (DualSense) + hid-sony (DualShock), hid-nintendo
# (Switch Pro / Joy-Con), and uhid — Bluetooth HID pads arrive
# through uhid, so without it a paired pad never becomes an evdev
# node. uhid alone is not enough: BlueZ only uses it when
# /etc/bluetooth/input.conf sets UserspaceHID=true (staged above;
# without it BlueZ defaults to the unstaged hidp transport and a
# paired pad disconnects and powers off). The init insmods the
# whole staged manifest (dependencies first, so ff-memless and
# friends come along via dep closure)
# before sevyn-gamepadd starts; gamepadd itself only speaks evdev.
# KVM host: kvm + kvm-intel + kvm-amd — without them /dev/kvm
# never appears on bare metal and the Phone Simulator falls
# back to TCG on the GF65 (2026-12-26 perfLabel "TCG (no
# /dev/kvm)") even though the CPU supports VT-x. Both vendor
# modules are staged; the init tolerates insmod failure, so
# the wrong-vendor module (and a BIOS with VT-x/SVM disabled)
# fails harmlessly and the honest TCG label remains. They live
# in linux-modules-extra like nouveau; stage-modules.py fails
# loudly if absent — that is the verification.
python3 "$ROOT/image/stage-modules.py" "$SYSROOT" "$kernel_version" "$STAGE" \
  virtio-gpu usbhid hid-generic xhci-pci virtio-blk virtio-net ext4 \
  i915 nouveau iwlwifi iwlmvm mac80211 cfg80211 nvme alx \
  ccm gcm cmac ctr gf128mul \
  snd-hda-intel snd-hda-codec-realtek snd-hda-codec-generic snd-hda-codec-hdmi \
  uvcvideo videodev videobuf2-common videobuf2-memops videobuf2-v4l2 \
  i2c-hid-acpi i2c-hid hid-multitouch intel-lpss-pci \
  nls_iso8859-1 nls_utf8 \
  exfat ntfs3 \
  usb-storage uas sd_mod \
  bluetooth btusb btintel btrtl btbcm \
  wireguard \
  kvm kvm-intel kvm-amd \
  ath9k ath10k_pci ath11k_pci ath12k \
  rtw88_8822ce rtw88_8822be rtw88_8821ce rtw88_8723de rtw88_8822cu rtw88_8821cu \
  rtw89_8852be rtw89_8852ae rtw89_8851be \
  brcmfmac \
  mt7921e mt7925e mt7921s mt7921u \
  amdgpu xe \
  snd-usb-audio snd-hda-codec-cirrus snd-hda-codec-conexant \
  snd-hda-codec-via snd-hda-codec-idt \
  snd-sof-pci-intel-apl snd-sof-pci-intel-cnl snd-sof-pci-intel-icl \
  snd-sof-pci-intel-tgl snd-sof-pci-intel-mtl \
  r8169 e1000e igc igb r8152 ax88179_178a cdc_ether cdc_ncm r8153_ecm \
  ahci sdhci_pci sdhci_acpi mmc_block ata_piix sr_mod \
  btmtk hci_uart btqca \
  hid-apple hid-magicmouse applesmc bcm5974 hid-logitech-hidpp \
  xpad hid-playstation hid-nintendo hid-sony hid-microsoft uhid \
  thunderbolt intel_ish_ipc intel_ishtp_hid intel-hid \
  b43 b43legacy bcma ssb \
  tg3 \
  apple-gmux mac_hid hid-appleir sbs coretemp \
  firewire-ohci firewire-sbp2 \
  applespi spi-pxa2xx-platform apple_bl \
  thunderbolt-net ehci-pci ohci-pci \
  radeon

# M7: firmware for the real hardware (stage-firmware.py decompresses
# the sysroot's .zst firmware into the stage). iwlwifi firmware is
# REQUIRED (wifi does not work without its .ucode — the build fails
# if it is missing); i915 GuC/HuC/DMC is optional for modesetting
# (warn, don't fail).
python3 "$ROOT/image/stage-firmware.py" "$SYSROOT" "$STAGE" --curated \
  || { echo "error: firmware staging failed" >&2; exit 1; }

# BCM4360 (MacBook Air 2013-2017, 14e4:43a0 family) relink kit.
# brcmfmac cannot drive this SoftMAC chip and b43 marks it
# unsupported; the working xZinio/bcm4360 hybrid driver links
# Broadcom's proprietary core, which may not ship in the image.
# Stage only the open objects + transform script; the device
# downloads Broadcom's tarball itself and relinks on-device
# (`sevyn net wifi firmware install`). Needs the exact kernel
# headers; without them the kit is skipped and status reports
# driver=missing honestly (public-build installs headers and
# guards the kit's presence, so nightlies always carry it).
if [ -d "$SYSROOT/lib/modules/$kernel_version/build" ] || [ -d "/lib/modules/$kernel_version/build" ]; then
  mkdir -p "$STAGE/usr/share/sevyn/bcm4360"
  KDIR="/lib/modules/$kernel_version/build" \
    sh "$ROOT/image/build-bcm4360-kit.sh" "$kernel_version" \
       "$STAGE/usr/share/sevyn/bcm4360" \
    || { echo "error: BCM4360 kit build failed" >&2; exit 1; }
  # mkhybrid.sh needs busybox awk/tr/mktemp + tar -xzf on-device.
  for _applet in awk tr mktemp tar gzip; do
    "$STAGE/bin/busybox" --list | grep -qx "$_applet" || {
      echo "error: busybox lacks $_applet (BCM4360 on-device build needs it)" >&2
      exit 1
    }
  done
else
  echo "warning: no kernel headers for $kernel_version - BCM4360 kit skipped (driver=missing on Air)"
fi

mkdir -p "$STAGE/etc/ld.so.conf.d"
cp -a "$SYSROOT/etc/ld.so.conf" "$STAGE/etc/" 2>/dev/null || true
cp -a "$SYSROOT/etc/ld.so.conf.d/"*.conf "$STAGE/etc/ld.so.conf.d/" 2>/dev/null || true
# Dedupe the stage libraries once ALL staging is done: the explicit
# Mesa steps above copy libraries to /usr/lib/... that the
# closure already staged under /lib/... (libicudata.so.74 alone is
# ~29 MB raw), plus nested copies from the explicit staging steps.
# The copy-closure runs dedupe too, but only over what they staged.
python3 "$ROOT/image/copy-closure.py" --dedupe-only "$STAGE"
# Hard-fail: a missing/stale ld.so.cache leaves multiarch libs
# unresolvable for sandboxed helpers (WPE tab exit 127, libgbm)
# while everything outside the sandbox looks healthy.
ldconfig -r "$STAGE" || { echo "error: ldconfig -r $STAGE failed" >&2; exit 1; }
[ -f "$STAGE/etc/ld.so.cache" ] || { echo "error: ld.so.cache not generated in stage" >&2; exit 1; }
# WPE closure re-proof AFTER copy-closure dedupe+ldconfig
# (dedupe rewrites lib paths into symlinks; ldconfig writes
# SONAME links): prefix-only, exactly the sandbox view. The
# final re-proof after dedupe-stage runs before cpio below.
if [ "$SEVYN_STAGE_WPE" = "1" ]; then
  [ -f "$STAGE/usr/share/sevyn/wpe/lib/libgbm.so.1" ] && [ ! -L "$STAGE/usr/share/sevyn/wpe/lib/libgbm.so.1" ] || { echo "error: WPE prefix libgbm.so.1 missing/not a real file after dedupe" >&2; exit 1; }
  # Round 4: normalize sevyn-web-visible modes (prefix chain
  # other-x, prefix files other-r, helpers/binaries other-x)
  # and EXECUTE webd + dbus-daemon as nobody under the runtime
  # LD_LIBRARY_PATH mapped into the stage. Root-run loader
  # --list proofs passed while the tab re-exec as sevyn-web
  # died silent 127 and the session bus failed; this proof
  # runs the exact non-root exec + prefix-libc path.
  chmod 0755 "$STAGE" "$STAGE/usr" "$STAGE/usr/share" \
    "$STAGE/usr/share/sevyn" "$STAGE/usr/share/sevyn/wpe" \
    "$STAGE/usr/local" "$STAGE/usr/local/bin" "$STAGE/usr/bin" \
    "$STAGE/lib64" "$STAGE/usr/lib" \
    "$STAGE/usr/lib/x86_64-linux-gnu" "$STAGE/lib" \
    "$STAGE/lib/x86_64-linux-gnu" 2>/dev/null || true
  find "$STAGE/usr/share/sevyn/wpe" -type d -exec chmod 0755 {} +
  find "$STAGE/usr/share/sevyn/wpe" -type f -exec chmod a+r {} +
  chmod a+x "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0"/*
  chmod 0755 "$STAGE/usr/local/bin/sevyn-webd" \
    "$STAGE/usr/local/bin/sevyn-web" "$STAGE/usr/bin/dbus-daemon" \
    "$STAGE/usr/bin/bwrap" "$STAGE/usr/bin/bwrap.real" "$STAGE/usr/bin/xdg-dbus-proxy"
  python3 "$ROOT/image/stage-wpe-closure.py" --sysroot "$SYSROOT" --stage "$STAGE" --prove-only \
    --exec-proof "$STAGE/usr/local/bin/sevyn-webd" \
    --exec-proof "$STAGE/usr/bin/dbus-daemon" --exec-proof-nobody \
    "$STAGE/usr/share/sevyn/wpe/lib/libWPEWebKit-2.0.so.1" \
    "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/WPEWebProcess" \
    "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/WPENetworkProcess" \
    "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/WPEGPUProcess" \
    "$STAGE/usr/local/bin/sevyn-webd" \
    "$STAGE/usr/share/sevyn/wpe/lib/gio/modules/libgiognutls.so" \
    "$STAGE/usr/share/sevyn/wpe/lib/gstreamer-1.0"/*.so \
    || { echo "error: WPE prefix-only closure proof failed after dedupe+ldconfig" >&2; exit 1; }
  echo "WPE helpers verified post-dedupe: prefix-only closure resolves, libgbm real file in prefix"
fi

# --- Genesis stage verification (fail loudly, before assembly) -------
# The build must never produce an image that only fails on the
# device. Each check is a hard failure with a clear message:
#  1. the compositor binary is staged and executable;
#  2. NO Weston binary is staged (this image ships Genesis only);
#  3. the staged compositor's .so closure resolves INSIDE the stage
#     (the staged loader + the stage lib dirs — the copy-closure
#     silently skips "not found" libs, so re-prove it here after the
#     dedupe pass above, which rewrites lib paths into symlinks).
# Check 4 (the recovery entry exists in the staged init) runs after
# the init is written below, right before the cpio step.
[ -x "$STAGE/usr/local/bin/sevyn-compositor" ] || { echo "error: sevyn-compositor not staged at /usr/local/bin/sevyn-compositor" >&2; exit 1; }
[ ! -e "$STAGE/usr/bin/weston" ] || { echo "error: Weston binary staged in the Genesis image ($STAGE/usr/bin/weston) — this image ships Genesis only" >&2; exit 1; }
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
# videod: the same in-stage closure proof as the compositor above
# (its ffmpeg libs live in /usr/local/lib in the stage, on the
# loader's path via ld.so.conf + ldconfig — the --library-path
# below lists the stage lib dirs explicitly, so a library the
# closure missed can only resolve to a host path, which fails).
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
# release-asset cap below can notice. The cap check at the end of
# this script remains the final guard for the published .gz.
FFMPEG_STAGED_BYTES="$(find "$STAGE/usr/local/lib" -name 'libav*.so*' -type f -exec stat -c %s {} \; | awk '{s+=$1} END {print s+0}')"
VIDEOD_STAGED_BYTES="$(stat -c %s "$STAGE/usr/local/bin/sevyn-videod")"
VIDEO_STAGED_BYTES=$((FFMPEG_STAGED_BYTES + VIDEOD_STAGED_BYTES))
echo "video staged: ffmpeg libs $FFMPEG_STAGED_BYTES bytes + videod $VIDEOD_STAGED_BYTES bytes = $VIDEO_STAGED_BYTES bytes"
VIDEO_STAGED_CAP=33554432
if [ "$VIDEO_STAGED_BYTES" -gt "$VIDEO_STAGED_CAP" ]; then
  echo "error: staged ffmpeg libs + videod are $VIDEO_STAGED_BYTES bytes, over the $VIDEO_STAGED_CAP tripwire — the minimal configure drifted (see the ffmpeg section above)" >&2
  exit 1
fi

cat >"$STAGE/init" <<'EOF'
#!/bin/busybox sh
# NOTE (GF65 2026-12-20, boot regression b593a5f): do NOT bind-mount
# / onto itself here. Round 5 did exactly that (plus rprivate) so
# WebKit's bwrap sandbox could pivot_root away from the initramfs
# rootfs — and the GF65 then hung on the boot console after Wi-Fi
# association, no desktop. The global mount tree is boot-critical
# (udevd, seatd/VT, Genesis DRM, every daemon); a Browser sandbox
# workaround must never reshape it. Rounds 7-8 tried a staging
# pivot inside webd's private mount namespace; round 9 proved in
# a QEMU initramfs repro that pivot_root always EINVALs from the
# rootfs root and chrooting webd makes CLONE_NEWUSER EPERM, so no
# staging arrangement can save upstream bwrap here. The sandbox
# is now sevyn-bwrap (v2/browser-webd/src/sevyn_bwrap.c), a
# bubblewrap-compatible chroot launcher staged as /usr/bin/bwrap
# (upstream kept as bwrap.real): namespaces first, tmpfs sandbox
# root, binds, chroot, caps dropped, seccomp applied. Sandbox
# stays ON; webd self-tests it as sevyn-web in the web log and
# starts either way — the desktop boots regardless.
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
echo "SevynOS v2 - Genesis image (sevyn-compositor standalone + RN shell + app runtime + system updates + system apps + Sevyn Code + AI connector + connectivity + Chromium browser + bare-metal boot + desktop polish + dual-boot installer + browser embed; no Weston)"
# M11: /usr/sbin (the wifi PATH fix — the daemon spawns
# wpa_supplicant/wpa_cli by bare name, and they live in /usr/sbin).
export PATH=/usr/local/bin:/usr/bin:/bin:/sbin:/usr/sbin
export XDG_RUNTIME_DIR=/run
export WAYLAND_DISPLAY=wayland-0
# --- Genesis recovery console (RECOVERY.md) ------------------------------
# A usable console with the `sevyn` CLI: busybox sh + sevyn on PATH.
# Reached three ways: directly (sevyn.recovery=1 on the kernel
# cmdline, skipping the compositor entirely), when the compositor
# fails to start, and when it exits after starting. The compositor
# never restarts itself and never falls back to another compositor —
# a failure lands here, never on a hung black screen. /tmp/genesis.log
# is preserved to /data/logs/ first, so the crash record survives
# (the next compositor start truncates it).
# The VT init started on, recorded before the compositor takes the
# display: after a crash mid-modeset the VT may still sit on the
# compositor's output, and the console needs it back. Best-effort —
# on a serial console (QEMU) there is no VT to switch and chvt is a
# harmless no-op.
CONSOLE_VT="$(cat /sys/class/tty/tty0/active 2>/dev/null || true)"
preserve_genesis_log() {
  # $1 = tag for the filename. Best-effort: /data may not be mounted.
  _tag="${1:-recovery}"
  if [ -f /tmp/genesis.log ]; then
    mkdir -p /data/logs 2>/dev/null
    if [ -d /data/logs ]; then
      cp /tmp/genesis.log "/data/logs/genesis-${_tag}.log" 2>/dev/null && echo "GENESIS log preserved to /data/logs/genesis-${_tag}.log"
    else
      cp /tmp/genesis.log "/tmp/genesis-${_tag}.log" 2>/dev/null && echo "GENESIS log preserved to /tmp/genesis-${_tag}.log (no /data)"
    fi
  fi
}
recovery_console() {
  # $1 = reason string for the console banner. Never returns: the
  # shell is re-spawned if the operator exits it, because PID 1
  # exiting is a kernel panic — init stays alive as the supervisor.
  echo "SEVYN RECOVERY: ${1:-recovery console}"
  preserve_genesis_log recovery
  if [ -n "${CONSOLE_VT:-}" ]; then
    /bin/busybox chvt "$CONSOLE_VT" 2>/dev/null || true
  fi
  echo "SEVYN RECOVERY READY (sevyn CLI available; /tmp/genesis.log preserved to /data/logs/ when possible)"
  while true; do
    /bin/busybox setsid /bin/busybox cttyhack /bin/busybox sh
    echo "SEVYN RECOVERY: shell exited, restarting console"
    sleep 1
  done
}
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
# Boot modes (2026-12-15, stick Try / Install / Portable):
# - sevyn.live=1 ("Try SevynOS", and "Install SevynOS" with
#   sevyn.install=1): clean live session. /data is a tmpfs seeded
#   pristine by the normal first-boot paths (appd seeds the apps
#   registry, settings/wifi/bluetooth dirs are created below);
#   NO SEVYN_DATA partition is mounted — not the stick's, not an
#   internal install's — so nothing is written to any disk and
#   every live boot starts clean. The sevyn.data=PARTUUID= pin the
#   live entries also carry is an identity pin only: it names the
#   boot stick for /run/sevyn-boot-mode (the installer reads it to
#   protect the stick and find the live ESP, since /data being
#   tmpfs means the mount table cannot name the boot disk).
# - otherwise (installed disk, or "SevynOS (Portable)"): A/B slots
#   live on the persistent data disk (ext4, LABEL=SEVYN_DATA),
#   pinned by sevyn.data=PARTUUID= when the GRUB entry carries it.
#   A pin that does not resolve FAILS LOUD and never falls back to
#   the by-label lookup: mounting another install's /data silently
#   is worse than booting without a data disk.
# udevd starts here — before the mount — because the /dev/disk/by-label
# symlink it creates is how the disk is found on bare metal, where the
# device name varies by bus (NVMe p2, USB sdX2). /dev/vda is tried
# first for backwards compat with the M6 data disk (no partition
# table, no label). No disk is fine on a first boot without one (the
# updater degrades to STATUS-only); the image still boots.
SLOT=""
for a in $(cat /proc/cmdline); do case "$a" in sevyn.slot=*) SLOT=${a#sevyn.slot=};; esac; done
LIVE_ARG=""
INSTALL_ARG=""
for a in $(cat /proc/cmdline); do case "$a" in sevyn.live=*) LIVE_ARG=${a#sevyn.live=};; sevyn.install=*) INSTALL_ARG=${a#sevyn.install=};; esac; done
BOOT_MODE=persistent
if [ "$LIVE_ARG" = "1" ]; then
  BOOT_MODE=live
  [ "$INSTALL_ARG" = "1" ] && BOOT_MODE=install
fi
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
DATA_PIN_FAILED=""
# M11: the installed GRUB entry carries sevyn.data=PARTUUID=<uuid>
# (or a device path) so init mounts the right data partition when
# another SevynOS install's SEVYN_DATA label is also present.
# Tried FIRST, before /dev/vda and the label lookup. In live mode
# the pin is identity only (see above): parsed, recorded, never
# mounted.
for a in $(cat /proc/cmdline); do case "$a" in sevyn.data=*) DATA_ARG=${a#sevyn.data=};; esac; done
if [ "$BOOT_MODE" != "persistent" ]; then
  echo "LIVE init: sevyn.live=1 mode=$BOOT_MODE - clean tmpfs /data, no data partition will be mounted"
elif [ -n "${DATA_ARG:-}" ]; then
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
      if [ -z "$DATA_DEV" ]; then
        # Pin given but the partition never appeared: fail loud,
        # do NOT fall back to by-label — that could mount another
        # install's /data (the stick-beside-internal bug).
        DATA_PIN_FAILED=1
        echo "ERROR init: pinned data partition sevyn.data=$DATA_ARG not found - refusing by-label fallback (another install's SEVYN_DATA must never be mounted by mistake); booting without a data disk"
      fi
      ;;
    *)
      if [ -e "$DATA_ARG" ]; then
        DATA_DEV=$DATA_ARG
      else
        DATA_PIN_FAILED=1
        echo "ERROR init: pinned data device sevyn.data=$DATA_ARG not found - refusing by-label fallback; booting without a data disk"
      fi
      ;;
  esac
  echo "M11 init: sevyn.data=$DATA_ARG -> ${DATA_DEV:-none}"
fi
if [ "$BOOT_MODE" = "persistent" ] && [ -z "${DATA_ARG:-}" ]; then
  # No pin (QEMU checks, M6 data disk): the legacy lookup. A pin
  # that failed above never reaches here.
  i=0
  while [ -z "$DATA_DEV" ] && [ "$i" -lt 100 ]; do
    if [ -e /dev/vda ]; then DATA_DEV=/dev/vda; break; fi
    if [ -e /dev/disk/by-label/SEVYN_DATA ]; then DATA_DEV=/dev/disk/by-label/SEVYN_DATA; break; fi
    sleep 0.1
    i=$((i + 1))
  done
fi
DATA_MOUNTED=""
if [ "$BOOT_MODE" != "persistent" ]; then
  # Live: tmpfs /data, capped at 2 GiB (tmpfs only consumes RAM
  # for pages actually written; the cap stops a Try session from
  # eating the whole machine). Pristine seeding is the normal
  # first-boot work below + appd's registry seed — no slots dir
  # is created, so nothing here looks like an installed system.
  mkdir -p /data
  if /bin/busybox mount -t tmpfs -o size=2048m,mode=0755 tmpfs /data 2>/dev/null; then
    DATA_MOUNTED=1
    echo "LIVE init: clean tmpfs /data mounted (mode=$BOOT_MODE, nothing will be saved)"
  else
    echo "ERROR init: live tmpfs /data mount failed (continuing without it)"
  fi
elif [ -n "$DATA_DEV" ]; then
  # Heal pre-2027-01-01 installs whose data partition was capped
  # at 8192 MiB: grow into adjacent unallocated space before
  # mounting. No-op when already full; never blocks boot.
  /usr/local/bin/sevyn-grow-data "$DATA_DEV" || true
  if /bin/busybox mount -t ext4 "$DATA_DEV" /data 2>/dev/null; then
    DATA_MOUNTED=1
    echo "M7 init: data disk mounted ($DATA_DEV)"
  else
    echo "M7 init: data disk mount failed ($DATA_DEV, continuing without it)"
  fi
elif [ -n "$DATA_PIN_FAILED" ]; then
  echo "ERROR init: no data disk (pinned partition missing - see above)"
else
  echo "M7 init: no data disk (no /dev/vda, no SEVYN_DATA label)"
fi
# Boot-mode marker: the one place later stages learn how this
# session booted. `sevyn boot-mode` reads the cmdline directly,
# but the installer needs the boot MEDIUM: in live mode /data is
# tmpfs, so /proc/mounts cannot name the stick. data_dev is the
# resolved pinned partition in persistent mode; in live mode it
# is the identity pin resolved best-effort (never mounted) so the
# installer can protect the stick and find its ESP. Empty when
# there is no pin (QEMU) or it never appeared.
BOOT_DATA_DEV="$DATA_DEV"
if [ "$BOOT_MODE" != "persistent" ]; then
  BOOT_DATA_DEV=""
  case "${DATA_ARG:-}" in
    PARTUUID=*)
      _uuid=${DATA_ARG#PARTUUID=}
      _uuid=$(printf '%s' "$_uuid" | /bin/busybox tr 'A-Z' 'a-z')
      _i=0
      while [ -z "$BOOT_DATA_DEV" ] && [ "$_i" -lt 50 ]; do
        BOOT_DATA_DEV=$(/usr/sbin/blkid -t "PARTUUID=$_uuid" -o device 2>/dev/null)
        [ -z "$BOOT_DATA_DEV" ] && sleep 0.1
        _i=$((_i + 1))
      done
      ;;
  esac
fi
mkdir -p /run
{
  echo "mode=$BOOT_MODE"
  echo "live=$([ "$BOOT_MODE" != "persistent" ] && echo 1 || echo 0)"
  echo "install=$([ "$BOOT_MODE" = "install" ] && echo 1 || echo 0)"
  echo "data_arg=${DATA_ARG:-}"
  echo "data_dev=$BOOT_DATA_DEV"
} > /run/sevyn-boot-mode 2>/dev/null || echo "init: WARNING could not write /run/sevyn-boot-mode"
echo "init: boot mode=$BOOT_MODE data_dev=${BOOT_DATA_DEV:-none} (marker /run/sevyn-boot-mode)"
# Apps dir (M3): installed apps must survive a reboot. The rootfs is
# the initramfs - unpacked fresh on every boot - so /var/lib/sevyn/apps
# lives in RAM unless it is bound to the persistent data disk. Bind
# /data/sevyn/apps onto it before appd starts; on first boot appd seeds
# pristine into the persistent dir, on later boots it finds the
# registry and skips seeding, so a deleted stock app stays deleted.
# If the data disk did not mount, fall back to the initramfs dir and
# say so loudly: installs there are lost on reboot, and the loader
# refuses them (marker /run/sevyn-apps-volatile) instead of silently
# losing them.
APPS_VOLATILE=1
if [ -n "$DATA_MOUNTED" ]; then
  mkdir -p /data/sevyn/apps /var/lib/sevyn/apps
  if /bin/busybox mount -o bind /data/sevyn/apps /var/lib/sevyn/apps 2>/dev/null; then
    APPS_VOLATILE=0
    if [ "$BOOT_MODE" != "persistent" ]; then
      # Live: apps install into the tmpfs for this session only
      # (that is the point of Try); the volatile marker stays off
      # so the loader allows it, and a reboot is clean again.
      echo "LIVE init: apps dir on tmpfs (/data/sevyn/apps, this session only)"
    else
      echo "M7 init: apps dir persistent (/data/sevyn/apps)"
    fi
  else
    echo "M7 init: WARNING apps dir bind-mount failed - installed apps will NOT survive a reboot"
  fi
else
  echo "M7 init: WARNING no data disk - apps dir is volatile, installed apps will NOT survive a reboot"
fi
if [ "$APPS_VOLATILE" = "1" ]; then
  : > /run/sevyn-apps-volatile 2>/dev/null || echo "M7 init: WARNING could not write /run/sevyn-apps-volatile"
fi
# ARM Emulator pack + profiles (2026-12-22 one-tap install): the
# pack is a ~310 MB on-demand download and profiles hold the
# guest /data disk — both must survive reboot, so bind them to
# the data disk like apps. Without this the pack lived in the
# initramfs RAM rootfs and every reboot meant re-downloading.
if [ -n "$DATA_MOUNTED" ]; then
  mkdir -p /data/sevyn/packs /var/lib/sevyn/packs \
           /data/sevyn/emulators /var/lib/sevyn/emulators
  /bin/busybox mount -o bind /data/sevyn/packs /var/lib/sevyn/packs 2>/dev/null || \
    echo "init: WARNING emulator packs bind-mount failed - pack will NOT survive a reboot"
  /bin/busybox mount -o bind /data/sevyn/emulators /var/lib/sevyn/emulators 2>/dev/null || \
    echo "init: WARNING emulator profiles bind-mount failed - profiles will NOT survive a reboot"
fi
# BCM4331 firmware assistant: extracted firmware persists in
# /data/firmware/b43 (downloaded on-device; never in the image).
# Modules insmodded before /data mounted, so b43 probed without
# firmware — point the loader at /data/firmware and reprobe.
# A partial extraction must not reprobe: require the completion
# sentinel the installer writes last (.sevyn-b43-installed) as well
# as the .fw files themselves.
if [ -n "$DATA_MOUNTED" ] && ls /data/firmware/b43/*.fw >/dev/null 2>&1; then
  if [ -f /data/firmware/b43/.sevyn-b43-installed ]; then
    echo /data/firmware > /sys/module/firmware_class/parameters/path 2>/dev/null || true
    for _pci in /sys/bus/pci/devices/*; do
      if [ "$(cat "$_pci/vendor" 2>/dev/null)" = "0x14e4" ] && [ "$(cat "$_pci/device" 2>/dev/null)" = "0x4331" ]; then
        _slot=$(basename "$_pci")
        echo "$_slot" > "$_pci/driver/unbind" 2>/dev/null || true
        echo "$_slot" > /sys/bus/pci/drivers_probe 2>/dev/null || true
        echo "B43 init: reprobed $_slot with /data/firmware"
        # No fixed sleep for the wlan device to appear: the
        # late-wifi poller below (after the net helpers exist)
        # waits for it backgrounded, so boot never blocks on a
        # slow reprobe and a >1s appearance is not missed.
      fi
    done
  else
    echo "B43 init: firmware in /data/firmware/b43 is incomplete (no .sevyn-b43-installed sentinel) - not reprobing"
  fi
fi
# BCM4360 (MacBook Air 2013-2017): the relinked module persists in
# /data/firmware/bcm4360 (built on-device from Broadcom's own
# download; never in the image). Load it before wpa starts: unbind
# whatever grabbed the chip (bcma/b43/brcmfmac), then insmod. The
# sentinel proves a complete on-device build.
if [ -n "$DATA_MOUNTED" ] && [ -f /data/firmware/bcm4360/bcm4360.ko ]; then
  if [ -f /data/firmware/bcm4360/.sevyn-bcm4360-installed ]; then
    for _pci in /sys/bus/pci/devices/*; do
      if [ "$(cat "$_pci/vendor" 2>/dev/null)" = "0x14e4" ]; then
        case "$(cat "$_pci/device" 2>/dev/null)" in
          0x43a0|0x43a1|0x43a2|0x4360)
            _slot=$(basename "$_pci")
            echo "$_slot" > "$_pci/driver/unbind" 2>/dev/null || true
            if /bin/busybox insmod /data/firmware/bcm4360/bcm4360.ko 2>/dev/null; then
              echo "BCM4360 init: loaded on-device module for $_slot"
            else
              echo "BCM4360 init: WARNING insmod failed for $_slot (kernel changed? re-run sevyn net wifi firmware install)"
            fi
            ;;
        esac
      fi
    done
  else
    echo "BCM4360 init: module in /data/firmware/bcm4360 is incomplete (no .sevyn-bcm4360-installed sentinel) - not loading"
  fi
fi
# Wi-Fi (M9): start wpa_supplicant when a wireless interface
# exists, so a saved network associates and the DHCP loop below can
# lease on it. The config lives on the data partition
# (/data/wifi/wpa_supplicant.conf, 0600); without a saved network
# the supplicant idles and the loop falls through to ethernet.
WPA_STARTED=""
start_wpa() {
  case " $WPA_STARTED " in *" $1 "*) return 0;; esac
  WPA_STARTED="$WPA_STARTED $1"
  mkdir -p /data/wifi /run/wpa_supplicant
  if [ ! -f /data/wifi/wpa_supplicant.conf ]; then
    # v1 parity: the regulatory domain — without country=US the
    # kernel may refuse 5 GHz transmit (scan sees the AP,
    # association fails).
    printf 'ctrl_interface=/run/wpa_supplicant\nupdate_config=1\ncountry=US\n' > /data/wifi/wpa_supplicant.conf
    chmod 0600 /data/wifi/wpa_supplicant.conf
  elif ! grep -q '^country=' /data/wifi/wpa_supplicant.conf; then
    # Existing install predating the fix: repair the file before
    # starting the supplicant so it picks the domain up at boot.
    printf 'country=US\n' >> /data/wifi/wpa_supplicant.conf
  fi
  # Debug logging (Jamaica diagnosis): the supplicant's -dd
  # log is the only thing that distinguishes a config fault
  # from a BSS selection miss from a driver fault, and the
  # daemon used to discard its stderr. Truncate per boot
  # (0600, root-only, next to the conf) and log with -dd -f
  # -t; no -K, so no keys or passwords ever land in the file.
  : > /data/wifi/wpa_supplicant.log
  chmod 0600 /data/wifi/wpa_supplicant.log
  /usr/sbin/wpa_supplicant -B -i "$1" -c /data/wifi/wpa_supplicant.conf -Dnl80211 -dd -f /data/wifi/wpa_supplicant.log -t && echo "M9 init: wpa_supplicant started on $1" || echo "M9 init: wpa_supplicant failed on $1 (continuing)"
}
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  case "$iface" in wlan*|wlp*) start_wpa "$iface";; esac
done
# Bluetooth: the system bus, bluetoothd, bluealsad (A2DP source for
# audiod's bluealsa route) and the pairing agent. Bonds persist:
# /data/bluetooth bind-mounts onto /var/lib/bluetooth before
# bluetoothd starts (the apps-dir pattern), so pairings survive a
# reboot; without a data disk they are volatile and the log says
# so. Everything is best-effort — QEMU has no adapter, bluetoothd
# idles, and `sevyn bt status` reports the clean no-hardware
# state. AutoEnable (main.conf) powers the adapter when found.
mkdir -p /run/dbus /var/lib/bluetooth /data/logs
if [ -n "$DATA_MOUNTED" ]; then
  mkdir -p /data/bluetooth
  chmod 0700 /data/bluetooth 2>/dev/null || true
  /bin/busybox mount -o bind /data/bluetooth /var/lib/bluetooth 2>/dev/null \
    && echo "BT init: bonds persistent (/data/bluetooth)" \
    || echo "BT init: WARNING bonds bind-mount failed - pairings will NOT survive a reboot"
else
  echo "BT init: WARNING no data disk - pairings will NOT survive a reboot"
fi
/usr/bin/dbus-daemon --system --fork 2>/data/logs/dbus.log \
  && echo "BT init: dbus system bus started" \
  || echo "BT init: dbus-daemon failed (continuing without Bluetooth)"
/usr/libexec/bluetooth/bluetoothd >/data/logs/bluetoothd.log 2>&1 &
echo "BT init: bluetoothd started @ $(cut -d" " -f1 /proc/uptime)s"
/usr/bin/bluealsa -p a2dp-source >/data/logs/bluealsa.log 2>&1 &
echo "BT init: bluealsad started (a2dp-source)"
/usr/local/bin/sevyn bt agent >/data/logs/bluetooth-agent.log 2>&1 &
echo "BT init: pairing agent started"
# Network for the updater + the browser: DHCP (M7), with wired
# link-up retry + lease renewal (2026-12-15, Mac ethernet: the
# cable gave no internet because DHCP was a single boot-time pass
# — plug in after boot, or slow gigabit negotiation, and no lease
# was ever requested again; `udhcpc -q` also meant no renewal, so
# a lease could expire mid-session). Now: interfaces are brought
# up, boot waits bounded for wired carrier, the boot pass leases
# as before, and a background monitor watches wired carrier
# transitions (cable in -> DHCP, cable moved -> revalidate),
# retries a missing address with backoff, and renews before the
# recorded lease expiry (udhcpc.script writes /run/udhcpc-*.lease).
# Wifi stays on the connect/resume DHCP path (a second client
# racing wpa_supplicant association would fight `net wifi
# connect`). In QEMU slirp's DHCP serves the same 10.0.2.15 the
# old static config used, so the QEMU path is unchanged. If no
# interface gets a lease the staged resolv.conf stays as the
# fallback and the boot continues; the monitor keeps trying wired.
# Loopback first: code-server serves on 127.0.0.1 and the serving
# checks connect to it — without `lo` up, 127.0.0.1 is unreachable
# even though the server is listening (the M4 local-run failure).
/bin/busybox ifconfig lo 127.0.0.1 up 2>/dev/null && echo "M4 init: lo up" || echo "M4 init: lo up failed (code-server checks will fail)"
mkdir -p /run/sevyn-net /data/logs 2>/dev/null
if [ -d /data/logs ]; then NET_LOG=/data/logs/sevyn-net.log; else NET_LOG=/tmp/sevyn-net.log; fi
net_log() {
  # Transition/attempt lines only, file-bounded: a flapping cable
  # or a dead DHCP server must not fill the disk.
  printf '%s net: %s\n' "$(/bin/busybox date +%s 2>/dev/null || echo 0)" "$*" >>"$NET_LOG" 2>/dev/null || true
  _sz=0
  [ -f "$NET_LOG" ] && _sz=$(/bin/busybox wc -c <"$NET_LOG" 2>/dev/null || echo 0)
  case "$_sz" in ''|*[!0-9]*) _sz=0;; esac
  if [ "$_sz" -gt 65536 ]; then
    /bin/busybox tail -n 200 "$NET_LOG" >/tmp/.sevyn-net.log 2>/dev/null && mv /tmp/.sevyn-net.log "$NET_LOG" 2>/dev/null || true
  fi
}
iface_is_wired() {
  case "$1" in eth*|enp*|eno*|ens*|enx*) [ ! -d "/sys/class/net/$1/wireless" ];; *) return 1;; esac
}
iface_carrier_up() {
  # Trust the carrier file when the driver reports it (tg3 on the
  # Mac: 0 with no cable, 1 once negotiated). Drivers that do not
  # report carrier fall back to operstate, where "unknown" counts
  # as up (virtual devices) — the first_up_iface rule in sevyn.c.
  if [ -r "/sys/class/net/$1/carrier" ]; then
    [ "$(cat "/sys/class/net/$1/carrier" 2>/dev/null)" = "1" ]
    return
  fi
  case "$(cat "/sys/class/net/$1/operstate" 2>/dev/null)" in up|unknown) return 0;; *) return 1;; esac
}
iface_addr() {
  /bin/busybox ifconfig "$1" 2>/dev/null | sed -n 's/.*inet addr:\([0-9.]*\).*/\1/p'
}
# Per-interface DHCP lock (2026-12-15 net hardening): the boot
# pass, the link monitor, and `sevyn net ...` (C side) can all
# run udhcpc on one interface at once — two clients racing the
# same lease fight over address/route/resolv.conf. All sides
# flock /run/sevyn-net-<iface>.lock (flock(2): released by the
# kernel if a holder dies, so no stale lock ever wedges DHCP).
# The staged busybox is copied from the build sysroot with no
# applet guarantee, so probe the flock applet once at runtime
# with the exact fd form used below; without it, fall back to
# an atomic mkdir lock (shell-vs-shell only — it cannot exclude
# the C side — with a dead-holder pid check so it cannot go
# stale either). dhcp_try <iface> [lock-wait-seconds]:
# rc 0 lease, 1 no lease, 2 lock busy past the bounded wait.
FLOCK_OK=""
dhcp_try() {
  _iface="$1"; _wait="${2:-15}"
  case "$_wait" in ''|*[!0-9]*) _wait=15;; esac
  _lock="/run/sevyn-net-$_iface.lock"
  if [ -z "$FLOCK_OK" ]; then
    # Probe on a dedicated file, never the real lock: a busy
    # real lock must not read as "applet missing".
    if ( exec 9>>/run/.sevyn-flock-probe.lock; /bin/busybox flock -n 9 ) 2>/dev/null; then
      FLOCK_OK=1
    else
      FLOCK_OK=0
      net_log "busybox flock applet unavailable - DHCP lock degraded to mkdir fallback"
    fi
  fi
  _locked=""
  if [ "$FLOCK_OK" = "1" ]; then
    # Pre-open in a subshell first: a redirection failure on
    # `exec` in the main shell would kill init.
    if ( : >>"$_lock" ) 2>/dev/null; then
      exec 9>>"$_lock"
      if /bin/busybox flock -w "$_wait" 9; then
        _locked=flock
      else
        exec 9>&-
        net_log "DHCP $_iface lock busy after ${_wait}s - skipping this round"
        return 2
      fi
    else
      net_log "DHCP $_iface lock file unopenable - running unlocked"
    fi
  else
    _lockdir="$_lock.d"; _waited=0
    while ! mkdir "$_lockdir" 2>/dev/null; do
      _holder=$(cat "$_lockdir/pid" 2>/dev/null || echo "")
      case "$_holder" in ''|*[!0-9]*) _holder="";; esac
      if [ -n "$_holder" ] && ! kill -0 "$_holder" 2>/dev/null; then
        rm -rf "$_lockdir" 2>/dev/null || true
        continue
      fi
      if [ "$_waited" -ge $((_wait * 2)) ]; then
        net_log "DHCP $_iface lock busy after ${_wait}s - skipping this round"
        return 2
      fi
      sleep 0.5; _waited=$((_waited + 1))
    done
    printf '%s\n' "$$" >"$_lockdir/pid" 2>/dev/null || true
    _locked=mkdir
  fi
  _sz=0
  [ -f /tmp/udhcpc.log ] && _sz=$(/bin/busybox wc -c </tmp/udhcpc.log 2>/dev/null || echo 0)
  case "$_sz" in ''|*[!0-9]*) _sz=0;; esac
  [ "$_sz" -gt 65536 ] && : >/tmp/udhcpc.log
  /bin/busybox udhcpc -i "$_iface" -s /etc/udhcpc.script -q -t 3 -T 2 -n >>/tmp/udhcpc.log 2>&1
  _rc=$?
  if [ "$_locked" = "flock" ]; then
    exec 9>&-
  elif [ "$_locked" = "mkdir" ]; then
    rm -rf "$_lock.d" 2>/dev/null || true
  fi
  return "$_rc"
}
lease_renew_at() {
  # Echo the epoch at which the recorded lease should be renewed
  # (half-life), or 0 when no lease is recorded.
  _expiry=0; _lease=0
  if [ -f "/run/udhcpc-$1.lease" ]; then
    read _expiry _lease < "/run/udhcpc-$1.lease" 2>/dev/null || { _expiry=0; _lease=0; }
    case "$_expiry" in ''|*[!0-9]*) _expiry=0;; esac
    case "$_lease" in ''|*[!0-9]*) _lease=0;; esac
  fi
  if [ "$_expiry" -gt 0 ] && [ "$_lease" -gt 0 ]; then
    echo $((_expiry - _lease / 2))
  else
    echo 0
  fi
}
# Wired link monitor: carrier transitions, missing-address retry
# with backoff (5s doubling to 60s), and renewal at lease
# half-life. State per interface in /run/sevyn-net/<iface>.state
# ("carrier next-try failures force"): force is set on a
# down->up transition so a cable moved to a different router
# revalidates instead of keeping a stale address/gateway.
sevyn_net_monitor() {
  while true; do
    sleep 2
    _now=$(/bin/busybox date +%s 2>/dev/null || echo 0)
    case "$_now" in ''|*[!0-9]*) _now=0;; esac
    [ "$_now" -gt 0 ] || continue
    for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
      iface_is_wired "$iface" || continue
      /bin/busybox ifconfig "$iface" up 2>/dev/null || true
      _state="/run/sevyn-net/$iface.state"
      _carrier=0; iface_carrier_up "$iface" && _carrier=1
      if [ -f "$_state" ]; then
        read _prev _next _fails _force < "$_state" 2>/dev/null || { _prev=$_carrier; _next=0; _fails=0; _force=0; }
      else
        # First sight (boot, or a USB ethernet appearing): adopt
        # the current carrier without a forced round — a missing
        # address below still triggers DHCP.
        _prev=$_carrier; _next=0; _fails=0; _force=0
      fi
      case "$_prev" in 0|1) ;; *) _prev=$_carrier;; esac
      case "$_next" in ''|*[!0-9]*) _next=0;; esac
      case "$_fails" in ''|*[!0-9]*) _fails=0;; esac
      case "$_force" in 0|1) ;; *) _force=0;; esac
      if [ "$_carrier" != "$_prev" ]; then
        if [ "$_carrier" = "1" ]; then
          net_log "wired $iface carrier up"
          _force=1; _next=0; _fails=0
        else
          net_log "wired $iface carrier down"
          _force=0; _next=0; _fails=0
        fi
      fi
      if [ "$_carrier" = "1" ] && [ "$_now" -ge "$_next" ]; then
        _addr=$(iface_addr "$iface")
        _want=""; _reason=""
        if [ "$_force" = "1" ]; then
          _want=1; _reason="link-up"
        elif [ -z "$_addr" ]; then
          _want=1; _reason="no-address"
        else
          _renew=$(lease_renew_at "$iface")
          if [ "$_renew" -gt 0 ] && [ "$_now" -ge "$_renew" ]; then
            _want=1; _reason="renewal"
          fi
        fi
        if [ -n "$_want" ]; then
          _had_addr="$_addr"
          # Bounded lock wait: another DHCP round (CLI renew)
          # holding the lock must not stall the monitor loop.
          dhcp_try "$iface" 10; _drc=$?
          # Recheck carrier after the lock wait + round: a flap
          # during either is otherwise missed (the transition
          # was consumed while we were blocked), leaving a stale
          # lease trusted on a moved cable. The post-round
          # carrier is what gets recorded below.
          _carrier_after=0; iface_carrier_up "$iface" && _carrier_after=1
          _flapped=""
          [ "$_carrier_after" != "$_carrier" ] && _flapped=1
          _carrier="$_carrier_after"
          if [ "$_drc" = "2" ]; then
            # Lock busy is not a DHCP failure: no backoff
            # penalty, recheck next loop (force kept if the
            # link is still up so the round still happens).
            _next=$((_now + 3))
            if [ "$_carrier" = "0" ]; then _force=0; _next=0; fi
            net_log "wired $iface DHCP deferred (lock busy, carrier $_carrier)"
          elif [ "$_drc" = "0" ]; then
            _addr=$(iface_addr "$iface")
            net_log "wired $iface DHCP lease ${_addr:-unknown} ($_reason)"
            _fails=0; _next=0; _force=0
            /usr/local/bin/sevyn net announce >>"$NET_LOG" 2>&1 || true
            if [ -z "$_had_addr" ]; then
              # Network arrived after boot: the boot clock sync
              # had nothing to sync against.
              ( /usr/local/bin/sevyn time sync >>"$NET_LOG" 2>&1 || true ) &
            fi
          else
            _fails=$((_fails + 1))
            _delay=5; _i=1
            while [ "$_i" -lt "$_fails" ] && [ "$_delay" -lt 60 ]; do
              _delay=$((_delay * 2)); _i=$((_i + 1))
            done
            [ "$_delay" -gt 60 ] && _delay=60
            _next=$((_now + _delay))
            net_log "wired $iface DHCP no lease ($_reason, attempt $_fails, retry in ${_delay}s)"
          fi
          if [ -n "$_flapped" ]; then
            if [ "$_carrier" = "1" ]; then
              # Link came up (or back) mid-round: the lease
              # just taken may belong to the old segment.
              net_log "wired $iface carrier up during DHCP - revalidating"
              _force=1; _next=0; _fails=0
            else
              net_log "wired $iface carrier down during DHCP"
              _force=0; _next=0; _fails=0
            fi
          fi
        fi
      fi
      printf '%s %s %s %s\n' "$_carrier" "$_next" "$_fails" "$_force" >"$_state" 2>/dev/null || true
    done
  done
}
# Monitor supervision (2026-12-15): init is a shell script (no
# inittab to respawn from), so a supervisor loop restarts the
# monitor if it ever exits — a dead monitor silently means no
# link-up DHCP and no renewal ever again. The monitor's pid is
# published in /run/sevyn-net-monitor.pid for `sevyn net status`.
# Restart delay backs off to 30s (reset after a minute of uptime)
# and logging goes through bounded net_log, so a crash loop can
# neither spin nor fill the disk.
sevyn_net_monitor_supervisor() {
  _restarts=0
  while true; do
    _started=$(/bin/busybox date +%s 2>/dev/null || echo 0)
    case "$_started" in ''|*[!0-9]*) _started=0;; esac
    sevyn_net_monitor &
    _mon_pid=$!
    printf '%s\n' "$_mon_pid" > /run/sevyn-net-monitor.pid 2>/dev/null || true
    wait "$_mon_pid"; _mrc=$?
    _ended=$(/bin/busybox date +%s 2>/dev/null || echo 0)
    case "$_ended" in ''|*[!0-9]*) _ended=0;; esac
    if [ "$_started" -gt 0 ] && [ $((_ended - _started)) -ge 60 ]; then _restarts=0; fi
    _restarts=$((_restarts + 1))
    _delay=2; _i=1
    while [ "$_i" -lt "$_restarts" ] && [ "$_delay" -lt 30 ]; do
      _delay=$((_delay * 2)); _i=$((_i + 1))
    done
    [ "$_delay" -gt 30 ] && _delay=30
    net_log "sevyn-net-monitor exited rc=$_mrc (restart $_restarts in ${_delay}s)"
    sleep "$_delay"
  done
}
# Late-wifi poller (2026-12-15, b43 reprobe race): a wireless
# interface can appear seconds after the boot scan (b43 reprobe
# with /data firmware, slow module probe) — the old fixed
# `sleep 1` then one scan missed it and wpa never started.
# Poll backgrounded for up to 15s for a wlan/wlp interface the
# boot scan did not start, start wpa on it, wait bounded for
# association (carrier), then take a lease under the same
# per-interface lock. Boot never blocks on any of this.
wifi_late_poll() {
  _polls=0
  while [ "$_polls" -lt 30 ]; do
    for _wiface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
      case "$_wiface" in wlan*|wlp*) ;; *) continue;; esac
      case " $WPA_STARTED " in *" $_wiface "*) continue;; esac
      net_log "wifi $_wiface appeared after boot scan - starting wpa_supplicant"
      start_wpa "$_wiface"
      _assoc=0
      while [ "$_assoc" -lt 20 ]; do
        iface_carrier_up "$_wiface" && break
        sleep 0.5; _assoc=$((_assoc + 1))
      done
      if iface_carrier_up "$_wiface"; then
        if dhcp_try "$_wiface" 10; then
          net_log "wifi $_wiface DHCP lease $(iface_addr "$_wiface") (late-appear)"
          /usr/local/bin/sevyn net announce >>"$NET_LOG" 2>&1 || true
        else
          net_log "wifi $_wiface DHCP no lease (late-appear; connect/resume path retries)"
        fi
      else
        net_log "wifi $_wiface not associated within 10s (saved network absent?)"
      fi
    done
    sleep 0.5; _polls=$((_polls + 1))
  done
}
# Bring every interface up first: a wired interface left
# administratively down never negotiates carrier, so DHCP on it
# can only fail (a candidate Mac ethernet fault on its own).
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  /bin/busybox ifconfig "$iface" up 2>/dev/null || true
done
# Bounded carrier wait at boot: gigabit negotiation takes seconds
# after the interface comes up; the old pass asked DHCP once,
# immediately, and gave up. Six seconds covers negotiation; a
# cable plugged in later is the monitor's job, so boot never
# waits on an empty port beyond this.
WIRED_ANY=""; WIRED_CARRIER=""
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  if iface_is_wired "$iface"; then
    WIRED_ANY="$WIRED_ANY $iface"
    iface_carrier_up "$iface" && WIRED_CARRIER="$WIRED_CARRIER $iface"
  fi
done
if [ -n "$WIRED_ANY" ] && [ -z "$WIRED_CARRIER" ]; then
  echo "M7 init: wired$WIRED_ANY present, waiting up to 6s for carrier"
  _waited=0
  while [ "$_waited" -lt 12 ] && [ -z "$WIRED_CARRIER" ]; do
    sleep 0.5; _waited=$((_waited + 1))
    for iface in $WIRED_ANY; do
      iface_carrier_up "$iface" && WIRED_CARRIER="$WIRED_CARRIER $iface"
    done
  done
  if [ -n "$WIRED_CARRIER" ]; then
    echo "M7 init: wired carrier up on$WIRED_CARRIER"
    net_log "boot wired carrier up on$WIRED_CARRIER"
  else
    echo "M7 init: no wired carrier (cable?) - monitor will DHCP on link-up"
    net_log "boot no wired carrier on$WIRED_ANY (monitor watching)"
  fi
fi
IFACES=""
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  case "$iface" in eth*|enp*|eno*|ens*|enx*) iface_carrier_up "$iface" && IFACES="$IFACES $iface";; esac
done
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  case "$iface" in wlan*|wlp*) IFACES="$IFACES $iface";; esac
done
for iface in $(ls /sys/class/net/ 2>/dev/null | grep -v '^lo$'); do
  case "$iface" in eth*|enp*|eno*|ens*|enx*|wlan*|wlp*) ;; *) IFACES="$IFACES $iface";; esac
done
DHCP_OK=""
for iface in $IFACES; do
  if dhcp_try "$iface"; then
    # The leased address is not on the console anywhere else (`sevyn
    # net status` prints it to the Terminal window, not the serial
    # log), so echo it here — the check asserts it, and a human
    # reading the boot log on the GF65 sees the address.
    DHCP_ADDR=$(iface_addr "$iface")
    echo "M7 init: DHCP lease on $iface (${DHCP_ADDR:-unknown})"
    net_log "boot DHCP lease on $iface (${DHCP_ADDR:-unknown})"
    DHCP_OK="$iface"
    break
  fi
done
[ -n "$DHCP_OK" ] || echo "M7 init: no DHCP lease (continuing without a network; wired monitor retrying)"
sevyn_net_monitor_supervisor &
echo "M7 init: sevyn-net-monitor started (wired link-up DHCP + lease renewal)"
wifi_late_poll &
# Update daemon first among the services: it records the boot attempt
# for the booted slot before Genesis or the shell can fail, and marks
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
# Game controller daemon: owns gamepad-class evdev nodes, serves
# /run/sevyn-gamepad.sock. The pad drivers (xpad, hid-playstation,
# hid-nintendo, hid-sony, hid-microsoft, uhid) were insmodded with
# the staged module manifest above, before udevd settled, so a pad
# plugged in at boot is already an event node; the guarded uhid
# load below is the backstop for Bluetooth HID (a paired pad only
# becomes an evdev node through uhid) if the manifest order ever
# changes. Hotplug after boot is gamepadd's own scan.
if ! grep -q '^uhid ' /proc/modules 2>/dev/null; then
  # Glob: staged modules may be uhid.ko or uhid.ko.zst depending on
  # the kernel package; the exact-.ko path silently skipped the
  # backstop on compressed-module images.
  for _uhid in "/lib/modules/$(uname -r)/kernel/drivers/hid/uhid.ko"*; do
    [ -f "$_uhid" ] || continue
    /bin/busybox insmod "$_uhid" || echo "M4 init: insmod uhid failed (Bluetooth pads will not appear)"
    break
  done
fi
/usr/local/bin/sevyn-gamepadd &
echo "M4 init: sevyn-gamepadd started @ $(cut -d" " -f1 /proc/uptime)s"
# Location daemon: owns /run/sevyn-location.sock. Starts with the
# other services; providers stay idle until Location Services is
# on in Settings > Privacy and an app asks (GPS scan is cheap,
# IP lookup only on demand/watch). Log to /data/logs like mountd.
mkdir -p /data/logs
/usr/local/bin/sevyn-locationd >/data/logs/locationd.log 2>&1 &
echo "M4 init: sevyn-locationd started @ $(cut -d" " -f1 /proc/uptime)s"
# Game surface host (engine slice 2): sevyn-gamed owns the wgpu
# device and serves /run/sevyn-game.sock; apps render through
# Sevyn.gameRender ("game" permission) into /sevyn-game-<id> SHM.
# No adapter is not fatal: STATUS/RENDER report it and apps fall
# back to RN Views, labeled.
# Supervised (2026-12-26 GF65: "Cannot reach the game service" —
# a one-shot gamed that died at startup stayed dead all session
# with no log): respawn immediately once, then backoff 2s doubling to 5s
# (reset after a >60s run), stderr+stdout to
# /data/logs/sevyn-gamed.log so the death reason survives reboot.
# Env: XDG_RUNTIME_DIR/WAYLAND_DISPLAY are already exported above
# (Genesis socket wayland-0, direct-present path); deliberately
# NO LIBGL_ALWAYS_SOFTWARE here — gamed probes hardware first in
# a child process and falls back to software GL itself, labeled.
# Log path must never gate the exec (2026-12-27 GF65: daemon
# unreachable all session again): if /data/logs is unwritable the
# redirect fails and the shell never runs gamed at all, looping
# forever with no socket. Pick a writable log once, /tmp fallback.
mkdir -p /data/logs 2>/dev/null
GAMED_LOG=/data/logs/sevyn-gamed.log
if ! ( >>"$GAMED_LOG" ) 2>/dev/null; then
  GAMED_LOG=/tmp/sevyn-gamed.log
fi
gamed_supervisor() {
  _backoff=0
  # Pidfile from inside, before first exec (no boot race), with
  # /proc starttime so the host can tell this supervisor from a
  # reused pid (game-client.h supervisorAlive).
  echo "$$ $(cut -d' ' -f22 /proc/$$/stat 2>/dev/null)" >/run/sevyn-gamed-supervisor.pid 2>/dev/null || true
  # Hold the host self-heal spawn lock for the supervisor's
  # lifetime: host and supervisor must never run two daemons
  # fighting over /run/sevyn-game.sock (2026-12-27 layer two).
  exec 9>/run/sevyn-game.sock.spawn.lock
  /bin/busybox flock 9 2>/dev/null || echo "GAMED supervisor: flock unavailable, pidfile guard only" >>"$GAMED_LOG" 2>/dev/null
  while true; do
    rm -f /run/sevyn-game.sock
    echo "GAMED supervisor starting @ $(cut -d' ' -f1 /proc/uptime)s" >>"$GAMED_LOG" 2>/dev/null
    _start=$(date +%s)
    /usr/local/bin/sevyn-gamed >>"$GAMED_LOG" 2>&1
    _rc=$?
    _ran=$(( $(date +%s) - _start ))
    # Unlink the dead socket BEFORE backoff: a stale socket file
    # makes connects ECONNREFUSED verbatim in the HUD for the
    # whole respawn window (2026-12-27 flash->dark); ENOENT lets
    # the host report game-restarting instead.
    rm -f /run/sevyn-game.sock
    if [ "$_ran" -gt 60 ]; then _backoff=0; fi
    echo "GAMED supervisor: sevyn-gamed exited rc=$_rc after ${_ran}s; respawn in ${_backoff}s" >>"$GAMED_LOG" 2>/dev/null
    sleep "$_backoff"
    if [ "$_backoff" -eq 0 ]; then _backoff=2; else _backoff=$(( _backoff * 2 )); fi
    if [ "$_backoff" -gt 5 ]; then _backoff=5; fi
  done
}
gamed_supervisor &
echo "M4 init: sevyn-gamed supervisor started @ $(cut -d" " -f1 /proc/uptime)s (log /data/logs/sevyn-gamed.log)"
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
# Mount daemon: watches for removable USB sticks and mounts them under
# /media/<label> so Files lists them. It never automounts the boot
# disk (named by the /run/sevyn-boot-mode marker written above) or
# SEVYNESP/SEVYN_DATA partitions — automounting the boot stick's ESP
# read-write made the installer's read-only mount fail EBUSY, and
# automounting SEVYN_DATA would break Try mode's writes-nothing
# promise. Starts after the udevd settle above, so /sys/block is
# populated; its log goes to /data/logs/mountd.log — /data is the
# persistent data disk, so the log survives a reboot/poweroff (a
# /tmp log would be destroyed with the guest); in live Try/Install
# sessions /data is tmpfs, so the log writes nothing to any disk.
mkdir -p /media /data/logs
/usr/local/bin/sevyn-mountd >/data/logs/mountd.log 2>&1 &
echo "M7 init: mountd started @ $(cut -d" " -f1 /proc/uptime)s"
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
# Boot audio probe as root (audiod's identity + global config):
# a config-load EINVAL here is the #733 class (numeric ipc_gid);
# ENODEV is absent hardware. Non-fatal, names the layer in-log.
ls -l /dev/snd >>/data/logs/audiod.log 2>&1 || echo "audiod init: no /dev/snd" >>/data/logs/audiod.log
/usr/local/bin/sevyn-alsa-probe >>/data/logs/audiod.log 2>&1 || echo "audiod init: alsa-probe as root failed (see above)" >>/data/logs/audiod.log
# Respawn loop, log appended (never truncated), same rule as videod
# below: an audiod crash must not leave ALL audio dead until reboot
# (GF65 2027-01-01 audio-stopped class), and the crash evidence
# must survive the restart.
( while true; do
    /usr/local/bin/sevyn-audiod >>/data/logs/audiod.log 2>&1
    echo "AUDIOD exited rc=$?; respawn in 1s" >>/data/logs/audiod.log
    sleep 1
  done ) &
echo "audiod started @ $(cut -d" " -f1 /proc/uptime)s"
# videod (first-party video): owns /run/sevyn-video.sock (decodes
# local + HLS video into the /sevyn-video-<id> SHM segments and the
# /sevyn-video-audio ring). Starts after audiod — videod sends
# VIDEOSTART/VIDEOSTOP to audiod around playback, so audiod must
# already be listening. A missing audiod is best-effort for videod,
# not fatal: the ring still advances, the host just hears nothing.
# Its log goes to /data/logs/videod.log — /data is the persistent
# data disk, so the log survives a reboot; the console only gets a
# one-line start marker. (/data/logs already exists — the commsd
# block above creates it.) Respawn loop, log appended (never
# truncated): a videod crash (GF65 2027-01-01 heap corruption
# during Tokrah HLS OPEN) must not leave video dead until reboot,
# and the crash evidence must survive the restart.
( while true; do
    /usr/local/bin/sevyn-videod >>/data/logs/videod.log 2>&1
    echo "VIDEOD exited rc=$?; respawn in 1s" >>/data/logs/videod.log
    sleep 1
  done ) &
echo "videod started @ $(cut -d" " -f1 /proc/uptime)s"
# castd (casting): AirPlay/Chromecast/DLNA discovery + senders on
# the comms Node runtime. Best-effort like commsd: no LAN means an
# empty target list, never a boot failure. Log on /data like the
# other daemons. Starts after audiod (AirPlay PCM tap source).
/usr/share/sevyn/comms/node /usr/share/sevyn/cast/castd.mjs \
  >/data/logs/castd.log 2>&1 &
echo "castd started @ $(cut -d" " -f1 /proc/uptime)s"

# sevyn-webd (Sevyn Browser WPE engine): staged by default, started
# unless sevyn.web=0 (Kevon flip 2026-12-12, GF65 proof owed).
for a in $(cat /proc/cmdline); do case "$a" in sevyn.web=*) WEB_ARG=${a#sevyn.web=};; esac; done
if [ "${WEB_ARG:-1}" = "1" ]; then
  if [ -x /usr/local/bin/sevyn-webd ]; then
    mkdir -p /data/browser/cache /data/logs
    # Software GL for webd until the host EGLImage import lands: on a
    # real GPU WPE emits tiled-modifier DMA-BUFs the host CPU-copy
    # path must drop, leaving a blank page (GF65, 2026-12-17).
    # LIBGL_ALWAYS_SOFTWARE=1 alone (llvmpipe): do NOT add
    # MESA_LOADER_DRIVER_OVERRIDE=kms_swrast here — kms_swrast is a
    # KMS dumb-buffer driver and WPE's headless display allocates
    # through GBM on the render node, where forcing it can fail EGL
    # init and no frame is ever produced (the host gets away with
    # it on the Wayland platform; webd does not). There is no
    # hardware-acceleration policy in WPE WebKit (WebKitGTK-only);
    # the tab converts DMA-BUF frames to SHM via
    # wpe_buffer_import_to_pixels (tab_wpe.c), so GPU frames paint
    # without forcing software compositing.
    # WEBKIT_DISABLE_DMABUF_RENDERER is a WebKitGTK variable; WPE
    # ignores it, so it is not set.
    # Name the DRM render node explicitly: WPE's default headless
    # device pick on a dual-GPU box (GF65) can land on the wrong
    # GPU, where DMA-BUF import_to_pixels fails and pages paint
    # blank while the shell paints fine (2026-12-17, nightly
    # 727d527). Prefer renderD128, else the first render node.
    # Exported only around the webd launch so no later daemon
    # inherits a WPE-specific device pin.
    WEBD_DRM_DEVICE=""
    if [ -e /dev/dri/renderD128 ]; then
      WEBD_DRM_DEVICE=/dev/dri/renderD128
    else
      for d in /dev/dri/renderD*; do
        [ -e "$d" ] || continue
        WEBD_DRM_DEVICE="$d"
        break
      done
    fi
    if [ -n "$WEBD_DRM_DEVICE" ]; then
      SEVYN_WEBD_DRM_DEVICE="$WEBD_DRM_DEVICE"
      WPE_DRM_DEVICE="$WEBD_DRM_DEVICE"
      export SEVYN_WEBD_DRM_DEVICE WPE_DRM_DEVICE
      echo "WEBD drm device $WEBD_DRM_DEVICE"
    fi
    # Unprivileged session environment (2026-12-19 GF65 both-blank:
    # webd ran as root, XDG_RUNTIME_DIR=/run, no session bus — the
    # Bubblewrap-sandboxed web process aborted before frame one).
    # sevyn-web (uid/gid 1000) owns its runtime dir, session bus,
    # HOME/state/cache, and the render node via the render group;
    # webd drops root to it (--user) before spawning helpers.
    # The sandbox stays ON.
    mkdir -p /run/user/1000 /run/sevyn-webd /data/browser/cache /data/logs
    chown 1000:1000 /run/user/1000
    chmod 0700 /run/user/1000
    # Socket dir owned by sevyn-web: webd drops root before bind,
    # and /run itself is root-owned, so binding /run/sevyn-webd.sock
    # as uid 1000 fails EACCES and the daemon never answers (GF65
    # fixture page, 2026-12-19). Clients connect through this dir.
    chown 1000:1000 /run/sevyn-webd
    chmod 0755 /run/sevyn-webd
    # Unconditional recursive chown: top dir owned by sevyn-web
    # with root-owned profile/cache children (pre-drop era) still
    # gives WebKit permission failures inside.
    chown -R 1000:1000 /data/browser 2>/dev/null || echo "WEBD WARNING chown /data/browser to sevyn-web failed"
    for d in /dev/dri/renderD*; do
      [ -e "$d" ] || continue
      chgrp render "$d" 2>/dev/null || true
      chmod 0660 "$d" 2>/dev/null || true
    done
    for d in /dev/dri/card*; do
      [ -e "$d" ] || continue
      chgrp video "$d" 2>/dev/null || true
      chmod 0660 "$d" 2>/dev/null || true
    done
    # Page audio: sevyn-bwrap binds /dev/snd/* into the sandbox,
    # but inside the userns only uid/gid 1000 is mapped, so a
    # root:audio 0660 node still refuses the web process.
    # root:audio 0666 keeps audiod (root) and sevyn-web (other-rw
    # inside its userns) both able to open every node; owning
    # them by sevyn-web (#733) was needless and is reverted.
    for d in /dev/snd/*; do
      [ -e "$d" ] || continue
      chown 0:29 "$d" 2>/dev/null || true
      chmod 0666 "$d" 2>/dev/null || true
    done
    # Session bus is (re)started inside the supervisor loop below:
    # a bus that died with a previous webd generation must not
    # leave restarted tabs pointing at a stale socket.
    # Supervised (2026-12-20): a one-shot webd that died at boot
    # stayed dead until reboot and Browser showed engine-down all
    # session. Restart with backoff (2s doubling to 30s, reset
    # after a >60s run), re-asserting socket/runtime dir ownership
    # each start; log appends so the death reason survives.
    webd_supervisor() {
      _backoff=2
      while true; do
        # User namespaces (GF65 2026-12-20 round 6): bwrap runs as
        # sevyn-web (uid 1000) and WebKit's sandbox needs an
        # unprivileged user namespace; Ubuntu defaults restrict it
        # ("bwrap: No permissions to create new namespace", dbus-proxy
        # fails, tab signal 5). Enable boot-safe/best-effort before
        # webd starts, log resulting values; sandbox stays ON.
        # Never blocks boot: missing sysctl nodes are logged, not fatal.
        for _sysctl in kernel/apparmor_restrict_unprivileged_userns=0 kernel/unprivileged_userns_clone=1 user/max_user_namespaces=65536; do
          _node="/proc/sys/${_sysctl%%=*}"; _val="${_sysctl#*=}"
          if [ -w "$_node" ]; then
            echo "$_val" >"$_node" 2>/dev/null || echo "WEBD WARNING sysctl $_sysctl write failed" >>/data/logs/sevyn-webd.log
          else
            echo "WEBD sysctl $_node not writable/absent (skipped)" >>/data/logs/sevyn-webd.log
          fi
          echo "WEBD sysctl ${_sysctl%%=*}=$(cat "$_node" 2>/dev/null || echo absent)" >>/data/logs/sevyn-webd.log
        done
        mkdir -p /run/user/1000 /run/sevyn-webd
        chown 1000:1000 /run/user/1000 /run/sevyn-webd
        for d in /dev/snd/*; do
          [ -e "$d" ] || continue
          chown 0:29 "$d" 2>/dev/null || true
          chmod 0666 "$d" 2>/dev/null || true
        done
        ls -l /dev/snd >>/data/logs/sevyn-webd.log 2>&1 || echo "WEBD no /dev/snd (page audio unavailable)" >>/data/logs/sevyn-webd.log
        # Page-audio probe as sevyn-web with the sandbox ALSA
        # config (sevyn-bwrap sets the same ALSA_CONFIG_PATH
        # inside the sandbox): proves node perms + web dmix
        # config for the browser identity at every webd start.
        ALSA_CONFIG_PATH=/usr/share/sevyn/alsa/sevyn-web.conf /usr/local/bin/sevyn-webd --exec-as-user sevyn-web -- /usr/local/bin/sevyn-alsa-probe >>/data/logs/sevyn-webd.log 2>&1 || echo "WEBD alsa-probe as sevyn-web failed (see above; page audio may be silent)" >>/data/logs/sevyn-webd.log
        chmod 0700 /run/user/1000
        chmod 0755 /run/sevyn-webd
        rm -f /run/user/1000/bus
        # Machine-id: none was staged in the image, and D-Bus
        # clients (GDBus in the tab/helpers) need one. Generate a
        # per-boot id in the writable initramfs root if absent.
        if [ ! -s /etc/machine-id ]; then
          mkdir -p /var/lib/dbus /etc/dbus-1/session.d /usr/share/dbus-1/session.d
          tr -d '-' </proc/sys/kernel/random/uuid >/etc/machine-id 2>/dev/null || true
          chmod 0644 /etc/machine-id 2>/dev/null || true
          cp /etc/machine-id /var/lib/dbus/machine-id 2>/dev/null || true
          chmod 0644 /var/lib/dbus/machine-id 2>/dev/null || true
        fi
        # Session-bus output merges into the web log (round 4:
        # the failure reason used to hide in a separate
        # sevyn-web-session-bus.log nobody was told to read, and
        # the web log carried only "session bus failed"). Log
        # the rc, verify the socket, retry once.
        _bus_rc=1
        for _bus_try in 1 2; do
          HOME=/data/browser XDG_RUNTIME_DIR=/run/user/1000 /usr/local/bin/sevyn-webd --exec-as-user sevyn-web -- /usr/bin/dbus-daemon --session --address=unix:path=/run/user/1000/bus --fork --nopidfile >>/data/logs/sevyn-webd.log 2>&1
          _bus_rc=$?
          if [ "$_bus_rc" = 0 ] && [ -S /run/user/1000/bus ]; then
            break
          fi
          echo "WEBD session bus attempt $_bus_try rc=$_bus_rc socket=$(ls -l /run/user/1000/bus 2>&1)" >>/data/logs/sevyn-webd.log
          rm -f /run/user/1000/bus
          sleep 1
        done
        if [ "$_bus_rc" != 0 ] || [ ! -S /run/user/1000/bus ]; then
          echo "WEBD WARNING session bus failed rc=$_bus_rc (output above in this log)" >>/data/logs/sevyn-webd.log
          ls -ld /run/user/1000 /usr/share/dbus-1 /usr/share/dbus-1/session.d /etc/dbus-1/session.d >>/data/logs/sevyn-webd.log 2>&1 || true
          ls -l /usr/bin/dbus-daemon /usr/local/bin/sevyn-webd /usr/share/dbus-1/session.conf /etc/machine-id /etc/passwd /etc/group >>/data/logs/sevyn-webd.log 2>&1 || true
        else
          echo "WEBD session bus up unix:path=/run/user/1000/bus" >>/data/logs/sevyn-webd.log
        fi
        _start=$(date +%s)
        echo "WEBD starting @ $(cut -d' ' -f1 /proc/uptime)s" >>/data/logs/sevyn-webd.log
        ls -l /dev/dri/renderD* /dev/dri/card* /run/sevyn-webd >>/data/logs/sevyn-webd.log 2>&1 || true
        # Sandbox (GF65 2026-12-20/21, Browser rounds 5-9):
        # WebKit's BubblewrapLauncher spawns helpers through
        # bwrap, whose pivot_root always EINVALs from the
        # initramfs rootfs root (tab signal 5). Round 5's global
        # bind hung the boot console; round 6/711's rbind / /
        # blocked unprivileged user namespaces; rounds 7-8's
        # private-ns staging pivot could never work — round 9's
        # QEMU initramfs repro proved pivot_root EINVAL from
        # rootfs into any staging root (bind or tmpfs), and
        # chroot/overmount staging makes CLONE_NEWUSER EPERM
        # (kernel refuses user namespaces for chrooted
        # processes). /usr/bin/bwrap is now sevyn-bwrap, a
        # bubblewrap-compatible chroot launcher (namespaces
        # first, tmpfs sandbox root, binds, chroot, caps
        # dropped, seccomp by fd; upstream kept as bwrap.real).
        # Self-test it AS sevyn-web before starting webd: root
        # can create user namespaces regardless, so a root test
        # proves nothing about the tab path. Stage 1 is the
        # minimal userns+bind proof; stage 2 is WebKit-like
        # (pid/ipc/uts + runtime/home/dri binds) so one log
        # photo names the layer. Boot-safe: webd starts either
        # way, desktop boots, failure stays named in this log.
        (
          export HOME=/data/browser XDG_RUNTIME_DIR=/run/user/1000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus XDG_CACHE_HOME=/data/browser/cache LIBGL_ALWAYS_SOFTWARE=1 SEVYN_WEBD_SOCKET=/run/sevyn-webd/webd.sock SEVYN_WEBD_STATE_DIR=/data/browser WEBKIT_EXEC_PATH=/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0 LD_LIBRARY_PATH=/usr/share/sevyn/wpe/lib:/usr/lib/x86_64-linux-gnu:/lib/x86_64-linux-gnu:/usr/local/lib GST_PLUGIN_PATH=/usr/share/sevyn/wpe/lib/gstreamer-1.0:/usr/lib/x86_64-linux-gnu/gstreamer-1.0 GIO_EXTRA_MODULES=/usr/share/sevyn/wpe/lib/gio/modules GST_REGISTRY=/run/user/1000/gst-registry.bin
          if [ -x /usr/bin/bwrap ]; then
            echo "WEBD sandbox launcher: $(/usr/bin/bwrap --version 2>&1)"
            if /bin/busybox timeout 5 /usr/local/bin/sevyn-webd --exec-as-user sevyn-web -- /usr/bin/bwrap --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 --ro-bind /bin /bin --dev /dev --proc /proc /bin/busybox true 2>/tmp/bwrap-selftest.log; then
              echo "WEBD bwrap sandbox self-test ok (as sevyn-web, user namespace allowed)"
            else
              echo "WEBD WARNING bwrap sandbox self-test failed as sevyn-web rc=$? $(cat /tmp/bwrap-selftest.log 2>/dev/null)"
            fi
            set -- --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 --ro-bind /bin /bin --ro-bind /etc /etc --dev /dev --proc /proc --tmpfs /tmp
            [ -d /run/user/1000 ] && set -- "$@" --bind /run/user/1000 /run/user/1000
            [ -d /data/browser ] && set -- "$@" --bind /data/browser /data/browser
            [ -d /dev/dri ] && set -- "$@" --dev-bind /dev/dri /dev/dri
            if /bin/busybox timeout 5 /usr/local/bin/sevyn-webd --exec-as-user sevyn-web -- /usr/bin/bwrap "$@" /bin/busybox true 2>/tmp/bwrap-selftest2.log; then
              echo "WEBD bwrap webkit-like self-test ok (as sevyn-web, pid/ipc/uts + runtime/home/dri binds)"
            else
              echo "WEBD WARNING bwrap webkit-like self-test failed as sevyn-web rc=$? $(cat /tmp/bwrap-selftest2.log 2>/dev/null)"
            fi
            # Stage 3 (round 10, GF65 2026-12-21): the exact
            # WebKit sequence that died EROFS — ro-bind /usr,
            # then ro-bind the timezone file onto the existing
            # file inside that ro bind, localtime symlink, and
            # ro-bind-data over an existing file in a ro bind.
            set -- --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 --ro-bind /bin /bin
            if [ -f /usr/share/zoneinfo/America/New_York ]; then
              set -- "$@" --ro-bind /usr/share/zoneinfo/America/New_York /usr/share/zoneinfo/America/New_York --dir /etc --symlink /usr/share/zoneinfo/America/New_York /etc/localtime
            fi
            if [ -f /etc/passwd ]; then
              set -- "$@" --ro-bind /etc/passwd /etc/passwd --ro-bind-data 3 /etc/passwd
            fi
            set -- "$@" --chmod 0755 /usr --dev /dev --proc /proc --tmpfs /tmp
            if /bin/busybox timeout 5 /usr/local/bin/sevyn-webd --exec-as-user sevyn-web -- /usr/bin/bwrap "$@" /bin/busybox true 3</dev/null 2>/tmp/bwrap-selftest3.log; then
              echo "WEBD bwrap webkit-sequence self-test ok (as sevyn-web, ro timezone + localtime symlink + ro-bind-data)"
            else
              echo "WEBD WARNING bwrap webkit-sequence self-test failed as sevyn-web rc=$? $(cat /tmp/bwrap-selftest3.log 2>/dev/null)"
            fi
          else
            echo "WEBD WARNING /usr/bin/bwrap missing; WebKit sandbox helpers will fail"
          fi
          exec /usr/local/bin/sevyn-webd --user sevyn-web
        ) >>/data/logs/sevyn-webd.log 2>&1 &
        _pid=$!
        wait "$_pid"
        _rc=$?
        _ran=$(( $(date +%s) - _start ))
        if [ "$_ran" -gt 60 ]; then
          _backoff=2
        fi
        echo "WEBD sevyn-webd exited rc=$_rc after ${_ran}s; restarting in ${_backoff}s" >>/data/logs/sevyn-webd.log
        sleep "$_backoff"
        _backoff=$((_backoff * 2))
        if [ "$_backoff" -gt 30 ]; then
          _backoff=30
        fi
      done
    }
    : >/data/logs/sevyn-webd.log
    webd_supervisor &
    unset SEVYN_WEBD_DRM_DEVICE WPE_DRM_DEVICE
    echo "WEBD supervisor started as sevyn-web (sevyn.web=1)"
  else
    echo "WEBD sevyn.web=1 but sevyn-webd not staged; Chromium browser unchanged"
  fi
fi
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
# joined: the supervisor re-joins from the /data/ai/relay.json
# marker after every (re)start, and until a first join
# `tailscale status` reports "Logged out.".
# SUPERVISED: init restarts tailscaled forever with backoff
# (2s doubling to a 30s cap, reset after a >60s run) — a dead
# daemon used to stay dead until reboot, taking the relay (the
# remote-recovery path) with it.
# DNS note: tailscaled with DNS acceptance on would rewrite
# /etc/resolv.conf to its MagicDNS resolver and fight udhcpc's
# rewrites on every DHCP renewal — there is no DNS manager in the
# image to arbitrate. The re-join therefore defaults to
# `tailscale up --accept-dns=false` (keep DHCP DNS, address the
# device by its 100.x tailnet IP, give up MagicDNS names).
mkdir -p /data/tailscale /data/logs
TAILSCALED_VERSION=$(/usr/local/bin/tailscaled --version 2>/dev/null | head -n 1)
echo "TAILSCALE tailscaled ${TAILSCALED_VERSION:-unknown}"
tailscaled_supervisor() {
  _backoff=2
  while true; do
    _start=$(date +%s)
    echo "TAILSCALE tailscaled starting @ $(cut -d' ' -f1 /proc/uptime)s" >>/data/logs/tailscaled.log
    /usr/local/bin/tailscaled --statedir /data/tailscale >>/data/logs/tailscaled.log 2>&1 &
    _pid=$!
    echo "tailscaled started (pid $_pid) @ $(cut -d' ' -f1 /proc/uptime)s"
    # AI relay 1b: re-join (R6) — the /data/ai/relay.json marker
    # written by `sevyn tailscale up` is the user's persisted
    # intent to stay on the tailnet. After every (re)start, re-run
    # `tailscale up` with the stored login server (no auth key
    # needed — the node key in /data/tailscale re-authenticates)
    # and --accept-dns=false. Backgrounded with a retry loop, so a
    # slow daemon or a failing control plane cannot stall boot or
    # the supervisor; the result lands on the console (TAILSCALE
    # re-join rc=) and in tailscaled.log. A `sevyn tailscale down`
    # removes the marker, so a left tailnet stays left. The login
    # server is pulled out of the marker JSON with sed — the CLI
    # writes it in a fixed format, so the single-line pattern is
    # stable.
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
    wait "$_pid"
    _rc=$?
    _ran=$(( $(date +%s) - _start ))
    if [ "$_ran" -gt 60 ]; then
      _backoff=2
    fi
    echo "TAILSCALE tailscaled exited rc=$_rc after ${_ran}s; restarting in ${_backoff}s"
    echo "TAILSCALE tailscaled exited rc=$_rc after ${_ran}s; restarting in ${_backoff}s" >>/data/logs/tailscaled.log
    sleep "$_backoff"
    _backoff=$((_backoff * 2))
    if [ "$_backoff" -gt 30 ]; then
      _backoff=30
    fi
  done
}
tailscaled_supervisor &
# AI relay 2: the relay agent (R6) — supervised, when the user
# enabled it (`sevyn ai relay on` writes /data/ai/relay-agent.json).
# The bind address comes from the tailnet (`tailscale ip -4`), and
# the re-join above is asynchronous: the address may not exist for
# a while after boot. The old one-shot start skipped the agent
# entirely when the address was not there yet (the init race that
# left the relay dead until reboot). Now the supervisor polls for
# the address every 2s, indefinitely while the marker exists,
# starts the agent bound to it, and restarts it with backoff
# (2s doubling to 30s, reset after a >60s run) when it exits.
# Removing the marker (`sevyn ai relay off`) stops the agent and
# the supervisor.
relay_agent_supervisor() {
  _backoff=2
  while [ -f /data/ai/relay-agent.json ]; do
    RELAY_IP=""
    while [ -f /data/ai/relay-agent.json ] && [ -z "$RELAY_IP" ]; do
      RELAY_IP=$(/usr/local/bin/tailscale ip -4 2>/dev/null | head -n 1 || true)
      if [ -z "$RELAY_IP" ]; then
        sleep 2
      fi
    done
    if [ ! -f /data/ai/relay-agent.json ]; then
      break
    fi
    _start=$(date +%s)
    echo "RELAY agent starting (bind $RELAY_IP:17893)"
    echo "RELAY agent starting (bind $RELAY_IP:17893)" >>/data/logs/sevyn-relay.log
    /usr/local/bin/sevyn-relay --bind "$RELAY_IP" --port 17893 >>/data/logs/sevyn-relay.log 2>&1 &
    _pid=$!
    while kill -0 "$_pid" 2>/dev/null; do
      if [ ! -f /data/ai/relay-agent.json ]; then
        echo "RELAY agent stopping (marker removed)"
        kill "$_pid" 2>/dev/null || true
        break
      fi
      sleep 2
    done
    wait "$_pid" 2>/dev/null
    _rc=$?
    if [ ! -f /data/ai/relay-agent.json ]; then
      break
    fi
    _ran=$(( $(date +%s) - _start ))
    if [ "$_ran" -gt 60 ]; then
      _backoff=2
    fi
    echo "RELAY agent exited rc=$_rc after ${_ran}s; restarting in ${_backoff}s"
    echo "RELAY agent exited rc=$_rc after ${_ran}s; restarting in ${_backoff}s" >>/data/logs/sevyn-relay.log
    sleep "$_backoff"
    _backoff=$((_backoff * 2))
    if [ "$_backoff" -gt 30 ]; then
      _backoff=30
    fi
  done
  echo "RELAY agent supervisor stopping (marker removed)"
}
if [ -f /data/ai/relay-agent.json ]; then
  relay_agent_supervisor &
fi
# Sevyn Code (M4 + IDE Slice D): code-server serves the IDE on
# 127.0.0.1:8080 (localhost only). --auth none: the IDE is local
# only. The pid file is what `sevyn code status` reads for "running".
# Persistence: settings/extensions live on /data/code-server,
# bind-mounted over /root/.local/share/code-server (bluetooth-bonds
# pattern), seeded from /usr/share/sevyn/code-seed on first boot —
# without this every reboot/nightly reset the IDE to defaults.
# /data/Projects is the default workspace folder.
export HOME=/root
mkdir -p /data/Projects /data/logs /root/.local/share/code-server/User
if [ -n "$DATA_MOUNTED" ]; then
  mkdir -p /data/code-server/User/snippets
  [ -f /data/code-server/User/settings.json ] || cp /usr/share/sevyn/code-seed/User/settings.json /data/code-server/User/settings.json 2>/dev/null || true
  for _snip in /usr/share/sevyn/code-seed/User/snippets/*.json; do
    [ -f "$_snip" ] || continue
    _base=$(basename "$_snip")
    [ -f "/data/code-server/User/snippets/$_base" ] || cp "$_snip" "/data/code-server/User/snippets/$_base" 2>/dev/null || true
  done
  if [ ! -f /data/Projects/README.md ] && [ -z "$(ls -A /data/Projects 2>/dev/null)" ]; then
    cat >/data/Projects/README.md <<'PROJ_EOF'
# Projects

Your .sevyn apps live here. Each app is a folder with `manifest.json`
+ `index.tsx`.

Build and install from the Terminal:

    sevyn app build /data/Projects/<your-app>
    sevyn app install /data/Projects/<your-app>.sevyn
PROJ_EOF
  fi
  /bin/busybox mount -o bind /data/code-server /root/.local/share/code-server 2>/dev/null \
    && echo "IDE init: code-server data persistent (/data/code-server)" \
    || echo "IDE init: WARNING code-server bind-mount failed - settings will NOT survive a reboot"
else
  echo "IDE init: WARNING no data disk - code-server settings this session only"
fi
# Supervisor: restart on exit with backoff, watchdog-kill a launch
# that never serves (the known startup-hang: logs "error timed out"
# and never answers), log to /data/logs/code-server.log (bounded).
# The M4 ready-wait below only polls; this loop owns relaunching.
code_server_supervisor() {
  _backoff=2
  while true; do
    if [ -d /data/logs ]; then _log=/data/logs/code-server.log; else _log=/tmp/code-server.log; fi
    _sz=0
    [ -f "$_log" ] && _sz=$(/bin/busybox wc -c <"$_log" 2>/dev/null || echo 0)
    case "$_sz" in ''|*[!0-9]*) _sz=0;; esac
    if [ "$_sz" -gt 1048576 ]; then
      /bin/busybox tail -n 500 "$_log" >/tmp/.code-server.log 2>/dev/null && mv /tmp/.code-server.log "$_log" 2>/dev/null || true
    fi
    echo "IDE supervisor: launching code-server @ $(cut -d' ' -f1 /proc/uptime)s" >>"$_log"
    /usr/share/sevyn/code-server/bin/code-server --auth none --disable-telemetry --disable-update-check --bind-addr 127.0.0.1:8080 /data/Projects >>"$_log" 2>&1 &
    _pid=$!
    echo "$_pid" > /run/code-server.pid
    _served=0; _waited=0; _fails=0
    while kill -0 "$_pid" 2>/dev/null; do
      sleep 5; _waited=$((_waited + 5))
      # Once serving, probe every 30 s, not every 5 s.
      [ "$_served" = "1" ] && sleep 25
      if wget -qO- http://127.0.0.1:8080/ 2>/dev/null | grep -q codeServerVersion; then
        _served=1; _fails=0; _backoff=2
      elif [ "$_served" = "1" ]; then
        _fails=$((_fails + 1))
        if [ "$_fails" -ge 3 ]; then
          echo "IDE supervisor: code-server stopped serving, killing $_pid" >>"$_log"
          kill "$_pid" 2>/dev/null || true
          break
        fi
      elif [ "$_waited" -ge 120 ]; then
        echo "IDE supervisor: code-server did not serve in 120s, killing $_pid" >>"$_log"
        kill "$_pid" 2>/dev/null || true
        break
      fi
    done
    wait "$_pid" 2>/dev/null
    echo "IDE supervisor: code-server exited, restarting in ${_backoff}s" >>"$_log"
    sleep "$_backoff"
    _backoff=$((_backoff * 2)); [ "$_backoff" -gt 30 ] && _backoff=30
  done
}
code_server_supervisor >/tmp/code-server-supervisor.log 2>&1 &
echo "IDE init: code-server supervisor started"
# --- Genesis compositor (Stage 3) ----------------------------------------
# sevyn.recovery=1: direct entry to the recovery console, skipping
# the compositor entirely (RECOVERY.md item 4) — for the case where
# the compositor cannot start at all. Checked here, after the
# daemons above (so the `sevyn` CLI has statusd/appd/aid behind it)
# and before seatd / the compositor. The check boots with this flag
# and proves the console + `sevyn` CLI answer.
for a in $(cat /proc/cmdline); do case "$a" in sevyn.recovery=*) RECOVERY_ARG=${a#sevyn.recovery=};; esac; done
if [ "${RECOVERY_ARG:-0}" = "1" ]; then
  echo "GENESIS sevyn.recovery=1: entering recovery console, compositor skipped"
  recovery_console "sevyn.recovery=1 (direct entry)"
fi
# Seat daemon: Genesis (as root) opens DRM + input devices through
# it (libseat session). Wait for its socket — without a seat the
# compositor fails cleanly with exit 1, and init must land on the
# recovery console, not hang.
# --socket=wayland-0 is REQUIRED, not cosmetic: without --socket the
# compositor ignores WAYLAND_DISPLAY and picks the first free
# wayland-N name starting at wayland-1, so the socket would land at
# /run/wayland-1 while this init and the shell host both wait on
# /run/wayland-0 (the M1 failure mode, same as Weston before it).
/usr/sbin/seatd &
echo "GENESIS init: starting seatd @ $(cut -d" " -f1 /proc/uptime)s"
i=0
while [ ! -S /run/seatd.sock ] && [ "$i" -lt 150 ]; do sleep 0.1; i=$((i + 1)); done
if [ ! -S /run/seatd.sock ]; then
  echo "GENESIS seatd socket never appeared; recovery console"
  recovery_console "seatd socket never appeared"
fi
# Start sevyn-compositor --standalone as the one and only
# compositor. No Weston fallback, ever: a Genesis failure lands on
# the recovery console (RECOVERY.md). The compositor's own
# /tmp/genesis.log carries the SEVYN READY marker + the crash
# record; its stdout goes to /dev/console so the markers are in the
# serial log the check reads, stderr to /tmp/genesis-stderr.log.
# Started through an exec wrapper so GENESIS_PID is the compositor
# itself (not a shell), and `wait` below returns its real exit code.
# No GL overrides are exported here: Genesis opens the DRM device
# through GBM itself, and the standalone check proves GLES on
# llvmpipe with no overrides (the Weston-era LIBGL_ALWAYS_SOFTWARE
# / MESA_LOADER_DRIVER_OVERRIDE / EGL_PLATFORM exports belonged to
# Weston's renderer, not the compositor). The host launch below
# exports the software-GL overrides for the host only.
# SEVYN_TEST_PANIC is never set in production (test-only fault
# injection — only standalone-check.sh sets it).
# No --runtime-pid: the image is single-uid (root), so the Stage 2/3
# same-uid bridge auth applies; pid binding is the Stage 4 adoption
# feature, and the adoption proof passes it explicitly.
# sevyn.pixman=1: force the Pixman renderer (GLES off) — the check's
# Pixman boot. Genesis forces Pixman with --no-gles (SEVYN_NO_GLES=1
# does the same; src/main.rs + src/drm.rs, and compositor/README.md);
# the READY marker then reports renderer=pixman. Without this the
# Pixman boot comes up renderer=gles and the check records NOT_PROVEN.
for a in $(cat /proc/cmdline); do case "$a" in sevyn.pixman=*) PIXMAN_ARG=${a#sevyn.pixman=};; esac; done
GENESIS_EXTRA_ARGS=""
if [ "${PIXMAN_ARG:-0}" = "1" ]; then
  GENESIS_EXTRA_ARGS="--no-gles"
  echo "GENESIS sevyn.pixman=1: forcing Pixman renderer (--no-gles)"
fi
# Restart policy (RECOVERY.md item 3): up to 3 start attempts with
# a backoff; before each retry the log is preserved off
# (/data/logs/genesis-attempt-N.log) because the next start
# truncates /tmp/genesis.log. A crash loop surfaces, it does not
# spin: after 3 attempts init lands on the recovery console.
GENESIS_ATTEMPT=0
GENESIS_OK=0
GENESIS_PID=""
while [ "$GENESIS_ATTEMPT" -lt 3 ] && [ "$GENESIS_OK" = "0" ]; do
  GENESIS_ATTEMPT=$((GENESIS_ATTEMPT + 1))
  # A stale socket / log from a previous attempt would fake a READY
  # (the wait below checks both), so remove them before each start.
  rm -f /run/wayland-0 /tmp/genesis.log /tmp/genesis-stderr.log
  echo "GENESIS starting sevyn-compositor --standalone (attempt $GENESIS_ATTEMPT/3) @ $(cut -d" " -f1 /proc/uptime)s"
  ( exec env -u SEVYN_TEST_PANIC /usr/local/bin/sevyn-compositor --standalone --socket wayland-0 $GENESIS_EXTRA_ARGS >/dev/console 2>/tmp/genesis-stderr.log ) &
  GENESIS_PID=$!
  echo "$GENESIS_PID" > /run/sevyn-compositor.pid
  # Wait for the SEVYN READY marker (socket up) in the compositor's
  # own log AND the socket itself. Budget: socket up ≤ 2 s from
  # exec; the wait is 15 s so a slow TCG boot still makes it, and a
  # dead compositor still lands on the recovery console promptly.
  i=0
  while [ "$i" -lt 150 ]; do
    if ! kill -0 "$GENESIS_PID" 2>/dev/null; then break; fi
    if [ -S /run/wayland-0 ] && grep -q "SEVYN READY" /tmp/genesis.log 2>/dev/null; then GENESIS_OK=1; break; fi
    sleep 0.1
    i=$((i + 1))
  done
  if [ "$GENESIS_OK" = "1" ]; then
    echo "GENESIS $(grep 'SEVYN READY' /tmp/genesis.log 2>/dev/null | head -n 1)"
    break
  fi
  # Start failed (or the compositor died while starting): stop it
  # if it is still alive, say why, preserve the log, back off.
  if kill -0 "$GENESIS_PID" 2>/dev/null; then
    kill "$GENESIS_PID" 2>/dev/null || true
    i=0
    while kill -0 "$GENESIS_PID" 2>/dev/null && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
    if kill -0 "$GENESIS_PID" 2>/dev/null; then kill -9 "$GENESIS_PID" 2>/dev/null || true; sleep 1; fi
  fi
  wait "$GENESIS_PID" 2>/dev/null; GENESIS_RC=$?
  echo "GENESIS attempt $GENESIS_ATTEMPT failed (exit ${GENESIS_RC:-?}); compositor log:"
  cat /tmp/genesis.log 2>/dev/null || echo "(no /tmp/genesis.log)"
  echo "--- genesis stderr ---"
  cat /tmp/genesis-stderr.log 2>/dev/null || echo "(no genesis stderr)"
  preserve_genesis_log "attempt-$GENESIS_ATTEMPT"
  if [ "$GENESIS_ATTEMPT" -lt 3 ]; then sleep 2; fi
done
if [ "$GENESIS_OK" = "0" ]; then
  echo "GENESIS compositor failed to start after 3 attempts; recovery console"
  recovery_console "compositor failed to start (3 attempts)"
fi
# GENESIS RSS: the check's memory step reads the first `GENESIS RSS
# <kib>` console line after Shell + Terminal idle 2s and asserts
# RSS <= 200 MB (Stage 3 budget, ACCEPTANCE.md). No sevyn/statusd
# verb reports a process's RSS, so init prints it directly from
# /proc/<pid>/status (VmRSS, KiB). 5 s interval: slow enough to be
# harmless under TCG load, fast enough that the check never waits
# long for the first line after idle. The loop exits when the
# compositor dies.
(
  while kill -0 "$GENESIS_PID" 2>/dev/null; do
    _rss=$(grep '^VmRSS:' "/proc/$GENESIS_PID/status" 2>/dev/null | awk '{print $2}')
    if [ -n "$_rss" ]; then echo "GENESIS RSS $_rss"; fi
    sleep 5
  done
) > /dev/console 2>&1 &
# M12 Genesis: sevyn.genesis=0 on the kernel cmdline forces the CPU
# painter (the fallback boot the M12 check proves). The host reads
# SEVYN_GENESIS; anything else means "try the GPU path".
case " $(cat /proc/cmdline 2>/dev/null) " in
  *" sevyn.genesis=0 "*) export SEVYN_GENESIS=0 ;;
esac
# Sevyn ID mock (m-onboarding ID walk, check-only): sevyn.idissuer=
# <url> on the kernel cmdline points the `sevyn id` verbs at a mock
# IdP instead of https://auth.sevynid.com (the SEVYN_ID_ISSUER env
# override, the SEVYN_SETTINGS_PATH pattern). The value is taken
# verbatim; an empty value exports nothing. The check passes it only
# on the ID-walk boots — a production boot never carries it, so a
# user device can never accidentally hit the mock. The shell host
# and the `sevyn` CLI inherit this export.
for a in $(cat /proc/cmdline 2>/dev/null); do
  case "$a" in
    sevyn.idissuer=*)
      if [ -n "${a#sevyn.idissuer=}" ]; then export SEVYN_ID_ISSUER="${a#sevyn.idissuer=}"; fi
      ;;
  esac
done
# The shell host: Hermes + Yoga + Wayland + Genesis GPU present path
# (CPU raster fallback). Its logLine
# writes to /dev/console (the serial the harness reads) AND stderr, so
# stderr is captured to a file for the READY wait while the serial keeps
# the live stream (LAUNCH lines, errors).
# CPU-only software GL for the HOST only (M12, Kevon 2026-11-13:
# SevynOS must run on CPU-only devices): this image has no
# 3D-capable GPU — virtio-gpu exposes dumb scanout buffers only
# (no virgl) — so the host's EGL presenter must render in software
# (llvmpipe into the virtio-gpu dumb buffers), exactly the shape a
# real CPU-only machine has. These exports are set HERE, after the
# compositor is already running, so they cannot leak into the
# compositor's environment (Genesis opens DRM through GBM itself
# with no overrides). EGL_PLATFORM is never set in this image: it
# was Weston's setting, and in the host's env it forces
# eglGetDisplay(wl_display) onto the GBM platform, so Mesa reads
# the wl_display pointer as a gbm_device and eglInitialize fails
# EGL_NOT_INITIALIZED (0x3001) — the M12 root cause #8 failure.
# The `env -u EGL_PLATFORM` on the launch line stays as a guard
# against a stray export from the boot environment.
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
# AI overlay client (P9a): the sidebar's own host process, on its
# own Overlay layer surface. It starts hidden (the `ai.overlay`
# status key reads "closed") and the shell's AI button opens it.
# Best-effort: if it dies, the AI button stops working but the
# desktop keeps running (the shell never renders the sidebar itself
# since P9a). Log the death to the console so a missing sidebar is
# diagnosable from the artifacts instead of a silent no-op.
env -u EGL_PLATFORM /usr/local/bin/sevyn-rn-host --overlay 2>/tmp/sevyn-ai-overlay.log &
OVERLAY_PID=$!
(while kill -0 "$OVERLAY_PID" 2>/dev/null; do sleep 0.5; done
 echo "--- sevyn-ai-overlay died; sevyn-ai-overlay.log ---"
 cat /tmp/sevyn-ai-overlay.log 2>/dev/null || echo "(no overlay log)") > /dev/console 2>&1 &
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
  # The desktop cannot come up without its shell: stop the
  # compositor (it holds the display) and land on the recovery
  # console — never a hung black screen, never a silent poweroff
  # that hides the failure from the operator.
  if kill -0 "$GENESIS_PID" 2>/dev/null; then kill "$GENESIS_PID" 2>/dev/null || true; sleep 1; kill -9 "$GENESIS_PID" 2>/dev/null || true; fi
  recovery_console "shell host never became ready"
fi
echo "SEVYNOS_M2_READY"
# Sevyn Code must be serving before the harness starts driving the
# Terminal: give it up to 120 s to answer on its port. code-server is
# a 457 MB Node app and under TCG load its startup can exceed 10 s,
# which used to leave CODE_OK=0 on slow boots. A longer wait is not
# enough on its own: under load code-server can die during startup
# (it logs "error timed out" ~11 s after writing its config and never
# serves), so a failed attempt relaunches it, up to 3 launches; a
# relaunch after the compositor + the shell are up runs under less startup
# load. A failure here does NOT fail the boot -- the M4 check asserts
# code status separately, with the server log as the diagnostic.
# The supervisor (above) owns relaunching incl. the never-serves
# watchdog; this wait only polls, up to 360 s (3 supervisor attempts).
CODE_OK=0
i=0
while [ "$i" -lt 3600 ]; do
  if wget -qO- http://127.0.0.1:8080/ 2>/dev/null | grep -q codeServerVersion; then CODE_OK=1; break; fi
  sleep 0.1
  i=$((i + 1))
done
if [ "$CODE_OK" = "1" ]; then echo "M4 init: code-server serving"; else echo "M4 init: code-server NOT serving (see /data/logs/code-server.log)"; echo "--- code-server.log ---"; cat /data/logs/code-server.log 2>/dev/null || cat /tmp/code-server.log 2>/dev/null || echo "(no code-server log)"; echo "--- end code-server.log ---"; fi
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
# Genesis supervisor (RECOVERY.md item 2 + Stage 3 milestone 8): if
# the compositor exits after starting — crash (SEVYN CRASH marker,
# exit 101) or clean shutdown (exit 0) — the desktop is gone, so
# preserve the log, stop the shell host (its Wayland connection is
# dead), and land on the recovery console. No restart attempts here:
# the compositor never restarts itself, and a crash loop must
# surface on the console, not spin. The exit code is read from the
# log markers (a poll loop cannot wait() a child of another shell).
(
  while kill -0 "$GENESIS_PID" 2>/dev/null; do sleep 0.5; done
  if grep -q "SEVYN CRASH" /tmp/genesis.log 2>/dev/null; then
    GENESIS_END="crashed ($(grep 'SEVYN CRASH' /tmp/genesis.log 2>/dev/null | head -n 1))"
  elif grep -q "SEVYN SHUTDOWN clean" /tmp/genesis.log 2>/dev/null; then
    GENESIS_END="clean shutdown"
  else
    GENESIS_END="exited"
  fi
  echo "GENESIS compositor $GENESIS_END; preserving log and entering recovery console"
  preserve_genesis_log "exit"
  if kill -0 "$HOST_PID" 2>/dev/null; then kill "$HOST_PID" 2>/dev/null || true; fi
  recovery_console "compositor $GENESIS_END"
) &
# Stay alive; the harness powers us off via the status daemon.
while true; do sleep 3600; done
EOF
chmod +x "$STAGE/init"

# Genesis check 4 (recovery entry): the staged init must contain the
# sevyn.recovery=1 direct entry AND the recovery console marker.
# Checked here, after the init is written — a missing entry must
# fail this build, never ship as an image with no way back in.
grep -q "sevyn.recovery=1" "$STAGE/init" || { echo "error: staged init has no sevyn.recovery=1 entry (recovery console unreachable)" >&2; exit 1; }
grep -q "SEVYN RECOVERY READY" "$STAGE/init" || { echo "error: staged init has no SEVYN RECOVERY READY marker (recovery console missing)" >&2; exit 1; }
# Try / Install / Portable (2026-12-15): the staged init must parse
# sevyn.live and write the boot-mode marker — a stick whose Try
# entry silently mounts persistent data is the bug this fixes.
grep -q "sevyn.live=" "$STAGE/init" || { echo "error: staged init has no sevyn.live parsing (Try entry would not be clean)" >&2; exit 1; }
grep -q "sevyn-boot-mode" "$STAGE/init" || { echo "error: staged init writes no /run/sevyn-boot-mode marker (installer cannot identify the boot stick in live mode)" >&2; exit 1; }
grep -q "refusing by-label fallback" "$STAGE/init" || { echo "error: staged init lacks the pin-missing fail-loud path" >&2; exit 1; }
# Wired DHCP retry (2026-12-15): the staged init must carry the
# link monitor — without it a cable plugged in after boot never
# gets a lease (the Mac ethernet fault).
grep -q "sevyn-net-monitor started" "$STAGE/init" || { echo "error: staged init has no wired link monitor (cable-after-boot would never DHCP)" >&2; exit 1; }
grep -q "lease_renew_at" "$STAGE/init" || { echo "error: staged init has no DHCP lease renewal" >&2; exit 1; }
# Net hardening (2026-12-15): supervised monitor with pidfile,
# per-interface DHCP lock, b43 completion sentinel.
grep -q "sevyn-net-monitor.pid" "$STAGE/init" || { echo "error: staged init has no supervised net monitor pidfile" >&2; exit 1; }
grep -q "sevyn-net-\$_iface.lock" "$STAGE/init" || { echo "error: staged init has no per-interface DHCP lock" >&2; exit 1; }
grep -q ".sevyn-b43-installed" "$STAGE/init" || { echo "error: staged init lacks the b43 firmware completion sentinel check" >&2; exit 1; }
# Browser sandbox (2026-12-20/21, rounds 5-9): upstream bwrap
# pivot_root always EINVALs from the initramfs rootfs root, and
# every staging arrangement around webd is QEMU-proven dead
# (global bind hung the GF65 boot console b593a5f; rbind / /
# blocks CLONE_NEWUSER; private-ns staging pivot EINVAL;
# chroot/overmount staging makes CLONE_NEWUSER EPERM). The
# sandbox is sevyn-bwrap, a bubblewrap-compatible chroot
# launcher staged as /usr/bin/bwrap (upstream as bwrap.real),
# self-tested as sevyn-web in the web log. Assert the markers
# and launcher, forbid the bad binds and pivot staging from
# returning.
grep -q "WEBD sandbox launcher:" "$STAGE/init" || { echo "error: staged init lacks the sevyn-bwrap launcher marker (Browser sandbox dies signal 5)" >&2; exit 1; }
grep -q "WEBD bwrap sandbox self-test ok (as sevyn-web" "$STAGE/init" || { echo "error: staged init lacks the bwrap sandbox self-test as sevyn-web (root test proves nothing)" >&2; exit 1; }
grep -q "apparmor_restrict_unprivileged_userns=0" "$STAGE/init" || { echo "error: staged init lacks unprivileged user-namespace enablement (bwrap No permissions, Browser signal 5)" >&2; exit 1; }
grep -q "WEBD bwrap webkit-like self-test ok (as sevyn-web" "$STAGE/init" || { echo "error: staged init lacks the WebKit-like bwrap self-test as sevyn-web (pid/ipc/uts + runtime/home/dri binds)" >&2; exit 1; }
grep -q "WEBD bwrap webkit-sequence self-test ok (as sevyn-web" "$STAGE/init" || { echo "error: staged init lacks the WebKit-sequence bwrap self-test as sevyn-web (ro timezone inside ro /usr, round 10 EROFS)" >&2; exit 1; }
if grep -q "mount -o bind / /" "$STAGE/init"; then echo "error: staged init bind-mounts / globally (GF65 boot hang b593a5f) — sandbox belongs in sevyn-bwrap only" >&2; exit 1; fi
if grep -q "mount -o rbind / /" "$STAGE/init"; then echo "error: staged init rbinds / onto itself (blocks unprivileged user namespaces, round 6)" >&2; exit 1; fi
if grep -q "sevyn-webd-newroot" "$STAGE/init"; then echo "error: staged init still has pivot staging (round 9 QEMU proof: pivot_root EINVAL from rootfs, chroot staging EPERM userns) — sevyn-bwrap replaces it" >&2; exit 1; fi
if grep -q "busybox pivot_root" "$STAGE/init"; then echo "error: staged init still calls busybox pivot_root (always EINVAL from rootfs, round 9)" >&2; exit 1; fi
[ -x "$STAGE/usr/bin/bwrap" ] || { echo "error: staged sevyn-bwrap launcher missing at /usr/bin/bwrap" >&2; exit 1; }
[ -x "$STAGE/usr/bin/bwrap.real" ] || { echo "error: staged upstream bwrap missing at /usr/bin/bwrap.real" >&2; exit 1; }
echo "Genesis init verified: sevyn.recovery=1 entry + recovery console + sevyn.live boot modes present"

# Initramfs compression is zstd -19, NOT gzip (2026-12-12): the
# gzip -9 nightly reached 559.0 MiB and the GF65 updater refused it
# — ESP peak = old boot set (~573 MiB on e8964fc) + new initramfs
# temp (559) + 32 MiB margin ≈ 1164 MiB > the 1152 MiB ESP, so the
# update could never apply no matter how often it was retried.
# Recompressing that exact initramfs with zstd -19 measured
# 432.7 MiB (-126 MiB): peak from e8964fc ≈ 1038 MiB, steady-state
# peak ≈ 912 MiB. The Ubuntu generic kernel has CONFIG_RD_ZSTD=y
# (verified in /boot/config-6.8.0-155-generic) and detects the
# format by magic bytes; GRUB and the updater copy the file
# opaquely. The FILENAME stays initramfs.cpio.gz on purpose: the
# installed updater, ESP grub.cfg, slot layout, and update feed
# all name it that, and renaming would strand installed systems.
# Anything that decompresses it must use `zstd -dc` (which also
# reads gzip, so older images still unpack).
if [ -r "/boot/config-$kernel_version" ] && ! grep -q '^CONFIG_RD_ZSTD=y' "/boot/config-$kernel_version"; then
  echo "error: kernel $kernel_version lacks CONFIG_RD_ZSTD=y — it cannot unpack a zstd initramfs" >&2
  exit 1
fi
# ESP slice-1 (2026-12-18): stage-wide duplicate dedupe (the lib
# dedupe above only covers the lib dirs) + the top-30 stage size
# report, so growth is visible in every Public build log long
# before the ESP guard has to refuse a nightly.
# ESP slice 2 trim: native node modules + toolchain binaries ship
# unstripped (comms @livekit/rtc-node, app-build esbuild/rollup,
# code-server .node set, hermesc). Strip the staged copies only;
# symbol tables are dead weight in the initramfs.
find "$STAGE/usr/share/sevyn/comms" "$STAGE/usr/share/sevyn/app-build" \
     "$STAGE/usr/share/sevyn/code-server" \
     -name '*.node' -type f -exec strip --strip-all {} + 2>/dev/null || true
strip --strip-all "$STAGE/usr/share/sevyn/app-build/hermesc" 2>/dev/null || true
find "$STAGE/usr/share/sevyn/app-build/node_modules/@esbuild" \
     -name esbuild -type f -exec strip --strip-all {} + 2>/dev/null || true
python3 "$ROOT/image/dedupe-stage.py" "$STAGE"
# FINAL WPE re-proof on the exact stage that goes into cpio
# (round 3 smoking gun: dedupe-stage used to run after the only
# WPE proof and could symlink-replace prefix libraries with
# multiarch targets the sandbox cannot resolve; it now
# hardlinks prefix duplicates, and this proof verifies the
# final stage prefix-only before packing).
if [ "$SEVYN_STAGE_WPE" = "1" ]; then
  # Round 4: normalize sevyn-web-visible modes (prefix chain
  # other-x, prefix files other-r, helpers/binaries other-x)
  # and EXECUTE webd + dbus-daemon as nobody under the runtime
  # LD_LIBRARY_PATH mapped into the stage. Root-run loader
  # --list proofs passed while the tab re-exec as sevyn-web
  # died silent 127 and the session bus failed; this proof
  # runs the exact non-root exec + prefix-libc path.
  chmod 0755 "$STAGE" "$STAGE/usr" "$STAGE/usr/share" \
    "$STAGE/usr/share/sevyn" "$STAGE/usr/share/sevyn/wpe" \
    "$STAGE/usr/local" "$STAGE/usr/local/bin" "$STAGE/usr/bin" \
    "$STAGE/lib64" "$STAGE/usr/lib" \
    "$STAGE/usr/lib/x86_64-linux-gnu" "$STAGE/lib" \
    "$STAGE/lib/x86_64-linux-gnu" 2>/dev/null || true
  find "$STAGE/usr/share/sevyn/wpe" -type d -exec chmod 0755 {} +
  find "$STAGE/usr/share/sevyn/wpe" -type f -exec chmod a+r {} +
  chmod a+x "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0"/*
  chmod 0755 "$STAGE/usr/local/bin/sevyn-webd" \
    "$STAGE/usr/local/bin/sevyn-web" "$STAGE/usr/bin/dbus-daemon" \
    "$STAGE/usr/bin/bwrap" "$STAGE/usr/bin/bwrap.real" "$STAGE/usr/bin/xdg-dbus-proxy"
  python3 "$ROOT/image/stage-wpe-closure.py" --sysroot "$SYSROOT" --stage "$STAGE" --prove-only \
    --exec-proof "$STAGE/usr/local/bin/sevyn-webd" \
    --exec-proof "$STAGE/usr/bin/dbus-daemon" --exec-proof-nobody \
    "$STAGE/usr/share/sevyn/wpe/lib/libWPEWebKit-2.0.so.1" \
    "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/WPEWebProcess" \
    "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/WPENetworkProcess" \
    "$STAGE/usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/WPEGPUProcess" \
    "$STAGE/usr/local/bin/sevyn-webd" \
    "$STAGE/usr/share/sevyn/wpe/lib/gio/modules/libgiognutls.so" \
    "$STAGE/usr/share/sevyn/wpe/lib/gstreamer-1.0"/*.so \
    || { echo "error: WPE prefix-only closure proof failed after dedupe-stage (final stage)" >&2; exit 1; }
fi
# Flash backend final-stage proof (GF65 2026-12-30: nightly
# 06bdf539 shipped the Flash app with no sevyn-flash binary; the
# staging fix landed in #919 but nothing verified the binary in
# the exact stage that packs). Fail closed here, after
# dedupe-stage, so a rootfs without the backend never publishes.
[ -x "$STAGE/usr/local/bin/sevyn-flash" ] || { echo "error: sevyn-flash not staged executable at /usr/local/bin/sevyn-flash in final stage" >&2; exit 1; }
echo "sevyn-flash staged: $(stat -c %s "$STAGE/usr/local/bin/sevyn-flash") bytes at /usr/local/bin/sevyn-flash"
python3 "$ROOT/image/stage-size.py" --stage "$STAGE" --top 30

# --- ESP slice 2 packing (2026-12-26) ---------------------------------
# The stage packs once as rootfs.cpio.zst (the system rootfs the
# boot-only initramfs unpacks from the data slot). The boot image
# (boot-initramfs.cpio.gz) is a minimal stage: busybox + zstd +
# blkid + the storage-module subset + boot-init.sh as /init.
# initramfs.cpio.gz — the name the ESP, GRUB, slots, and old
# updaters all know — is:
#   transition publish (no v2/image/transition.json yet): the FULL
#     image (same bytes as rootfs.cpio.zst), trimmed to the
#     474 MiB transition ceiling so every legacy ESP can apply it;
#     it carries the rootfs-aware updater/installer/boot logic.
#   boot-only publish (transition.json recorded): the BOOT image.
#     The feed's initramfs kind then points at the retained
#     transition full image for old updaters (make-v2-feed.py).
# The disk image always boots the boot image from the ESP with the
# rootfs in the data slot (Try/Install/Portable prove the boot
# path on the stick in both publishes).
BOOT_ONLY=0
[ -f "$ROOT/image/transition.json" ] && BOOT_ONLY=1
echo "ESP slice 2: boot_only=$BOOT_ONLY (transition.json $([ "$BOOT_ONLY" = 1 ] && echo present || echo absent))"
(cd "$STAGE" && find . | LC_ALL=C sort | cpio -o -H newc 2>/dev/null | zstd -19 -q -c >"$OUT/rootfs.cpio.zst")
echo "rootfs.cpio.zst: $(stat -c %s "$OUT/rootfs.cpio.zst") bytes"

BOOT_STAGE="$BUILD_TMP/boot-stage"
mkdir -p "$BOOT_STAGE/bin" "$BOOT_STAGE/proc" "$BOOT_STAGE/sys" \
         "$BOOT_STAGE/dev" "$BOOT_STAGE/run" "$BOOT_STAGE/tmp" \
         "$BOOT_STAGE/newroot" "$BOOT_STAGE/bootdata" \
         "$BOOT_STAGE/usr/bin" "$BOOT_STAGE/usr/sbin"
cp "$STAGE/bin/busybox" "$BOOT_STAGE/bin/busybox"
ln -s busybox "$BOOT_STAGE/bin/sh"
# zstd (rootfs unpack) + blkid (PARTUUID/label resolve) with their
# library closure from the sysroot.
python3 "$ROOT/image/copy-closure.py" "$SYSROOT" "$BOOT_STAGE" \
  "$SYSROOT/usr/bin/zstd:/usr/bin/zstd" \
  "$SYSROOT/usr/sbin/blkid:/usr/sbin/blkid" \
  || { echo "error: boot stage closure (zstd/blkid) failed" >&2; exit 1; }
# Storage-module subset, in the full manifest's dependency order.
# Enough to see the data partition on every supported machine
# (NVMe, AHCI/SATA, USB storage, MMC/SD, virtio-blk for QEMU,
# Thunderbolt storage) and mount ext4. The full driver set loads
# again from the real rootfs after switch_root.
# Dependency-closed or the build fails (check-boot-modules.py below).
# The 2026-12-26 GF65 hang: this list had nvme + nvme-core but not
# nvme-auth (nvme-core's dependency), so insmod failed unknown-symbol
# and no NVMe device ever appeared. Same class, found by the closure
# check against 6.8.0-163: xhci-pci -> xhci-pci-renesas and
# sdhci-pci -> cqhci were also filtered out. Matching normalizes
# hyphens to underscores: sdhci_pci in this list never matched the
# staged sdhci-pci.ko basename, silently dropping the SDHCI driver.
BOOT_MODS="nvme-auth nvme-core nvme ahci libahci libata ata_piix sd_mod scsi_mod scsi_common usb-storage uas usbcore xhci-pci xhci-pci-renesas xhci-hcd ehci-pci ehci-hcd ohci-pci ohci-hcd mmc_block mmc_core sdhci sdhci_pci sdhci_acpi cqhci ext4 jbd2 mbcache crc32c crc32c-intel libcrc32c crc16 crc-t10dif virtio-blk virtio virtio_ring virtio-pci nls_iso8859-1 nls_utf8 sr_mod cdrom thunderbolt"
BOOT_MODS_NORM=$(printf '%s' "$BOOT_MODS" | tr '-' '_')
BOOT_MANIFEST="$BOOT_STAGE/lib/modules/$kernel_version/sevyn-boot-modules.txt"
mkdir -p "$(dirname "$BOOT_MANIFEST")"
: >"$BOOT_MANIFEST"
for _mod_path in $(cat "$STAGE/lib/modules/$kernel_version/sevyn-modules.txt"); do
  _mod_base="$(basename "$_mod_path" .ko | tr '-' '_')"
  case " $BOOT_MODS_NORM " in
    *" $_mod_base "*)
      mkdir -p "$BOOT_STAGE$(dirname "$_mod_path")"
      cp "$STAGE$_mod_path" "$BOOT_STAGE$_mod_path"
      echo "$_mod_path" >>"$BOOT_MANIFEST"
      ;;
  esac
done
# A needed driver is satisfied staged in the boot subset OR
# built into the kernel (modules.builtin): ext4 became =y in
# Ubuntu 6.8.0-163-generic, so stage-modules.py rightly stages
# no ext4.ko and the old manifest-only guard failed the whole
# nightly (2026-12-26 Public build for 963028d4) even though
# ext4 is present at boot. The guard still fails when a driver
# is neither staged nor builtin.
_boot_builtin="$SYSROOT/lib/modules/$kernel_version/modules.builtin"
for _need in nvme-auth nvme-core nvme ext4 virtio-blk; do
  _need_re=$(printf '%s' "$_need" | sed 's/-/[-_]/g')
  if grep -Eq "/${_need_re}\.ko$" "$BOOT_MANIFEST"; then
    continue
  fi
  if [ -f "$_boot_builtin" ] && grep -Eq "/${_need_re}\.ko$" "$_boot_builtin"; then
    echo "boot module $_need is built into the kernel, not staged"
    continue
  fi
  echo "error: boot module subset lacks $_need and it is not built into the kernel (storage staging changed?)" >&2
  exit 1
done
# Dependency closure of the subset, from modinfo depends against the
# sysroot tree: every staged module's dependencies must be staged
# earlier in the boot manifest or built into the kernel, and the
# nvme-auth -> nvme-core -> nvme chain must be whole. Presence of
# nvme.ko alone proved nothing on the GF65 (2026-12-26).
python3 "$ROOT/image/check-boot-modules.py" \
  --sysroot "$SYSROOT" --kver "$kernel_version" \
  --manifest "$BOOT_MANIFEST" --boot-stage "$BOOT_STAGE" \
  || { echo "error: boot module subset is not dependency-closed (see above) — refusing to pack a boot initramfs that cannot load its storage drivers" >&2; exit 1; }
cp "$ROOT/image/boot-init.sh" "$BOOT_STAGE/init"
chmod 0755 "$BOOT_STAGE/init"
grep -q "SEVYN BOOT init" "$BOOT_STAGE/init" || { echo "error: boot init missing marker" >&2; exit 1; }
grep -q "switch_root /newroot /init" "$BOOT_STAGE/init" || { echo "error: boot init lacks switch_root" >&2; exit 1; }
grep -q "SEVYN BOOT RECOVERY" "$BOOT_STAGE/init" || { echo "error: boot init lacks loud recovery" >&2; exit 1; }
grep -q "/dev/tty0" "$BOOT_STAGE/init" || { echo "error: boot init banner/recovery not on tty0 (invisible on real hardware when console=ttyS0 is last)" >&2; exit 1; }
grep -q "nvme modules present" "$BOOT_STAGE/init" || { echo "error: boot init lacks NVMe module presence evidence" >&2; exit 1; }
(cd "$BOOT_STAGE" && find . | LC_ALL=C sort | cpio -o -H newc 2>/dev/null | zstd -19 -q -c >"$OUT/boot-initramfs.cpio.gz")
BOOT_BYTES=$(stat -c %s "$OUT/boot-initramfs.cpio.gz")
echo "boot-initramfs.cpio.gz: $BOOT_BYTES bytes ($(wc -l <"$BOOT_MANIFEST") storage modules)"
# Hard gate (Kevon slice-2 program): boot-only initramfs <100 MiB.
if [ "$BOOT_BYTES" -ge 104857600 ]; then
  echo "error: boot initramfs is $BOOT_BYTES bytes, at or over the 100 MiB hard gate" >&2
  exit 1
fi
if [ "$BOOT_ONLY" = 1 ]; then
  cp "$OUT/boot-initramfs.cpio.gz" "$OUT/initramfs.cpio.gz"
else
  cp "$OUT/rootfs.cpio.zst" "$OUT/initramfs.cpio.gz"
  # Transition ceiling: the full image must apply on the legacy
  # 1152 MiB ESP with real headroom (target <=474 MiB; the ESP
  # formula guard below is the hard gate, this keeps the margin
  # the transition design promised).
  FULL_BYTES=$(stat -c %s "$OUT/initramfs.cpio.gz")
  if [ "$FULL_BYTES" -gt 497025024 ]; then
    echo "error: transition full initramfs is $FULL_BYTES bytes, over the 474 MiB transition ceiling — trim the stage (never weaken the ESP guard)" >&2
    exit 1
  fi
  echo "transition full initramfs: $FULL_BYTES bytes (ceiling 474 MiB)"
fi

# ESP budget guard (permanent fix, 2026-12-12): the fixed
# 535/560 MiB initramfs budgets capped one file with math that
# omitted ESP-other (shim/GRUB), the kernel, the .prev-preserved
# peak, and the transition peak against a larger installed boot
# set — which is how the un-applyable 559 MiB nightly shipped.
# check-esp-budget.py computes all three updater peaks
# (steady-state, .prev-preserved, legacy-transition from the
# 559 MiB gzip build) against the LEGACY 1152 MiB ESP — never the
# 2048 MiB fresh-install ESP, or every legacy machine strands
# again. Fail the build instead of shipping an un-applyable
# nightly; public-build.yml re-runs the same guard pre-publish.
python3 "$ROOT/image/check-esp-budget.py" \
  --kernel "$OUT/vmlinuz" \
  --initramfs "$OUT/initramfs.cpio.gz" \
  || { echo "error: ESP budget guard failed — this build could not be applied on a legacy 1152 MiB ESP" >&2; exit 1; }
# Size-regression gate: fail if the packed initramfs grew >5 MiB
# past the recorded baseline (deliberate baseline bump in the same
# PR is the only way growth ships).
if [ "$BOOT_ONLY" = 1 ]; then
  # Rootfs size baseline gate (separate from the ESP/boot gates):
  # rootfs growth is a deliberate baseline bump, never a surprise.
  python3 "$ROOT/image/stage-size.py" \
    --initramfs "$OUT/rootfs.cpio.zst" \
    --baseline "$ROOT/image/rootfs-size-baseline.json" \
    || { echo "error: rootfs size-regression gate failed" >&2; exit 1; }
else
  python3 "$ROOT/image/stage-size.py" \
    --initramfs "$OUT/initramfs.cpio.gz" \
    --baseline "$ROOT/image/stage-size-baseline.json" \
    || { echo "error: initramfs size-regression gate failed" >&2; exit 1; }
fi

# M7: the GPT USB-boot disk image (ESP + data partition) — built
# rootless by make-disk-image.py from the kernel + initramfs just
# produced. make-data-disk.py builds the data partition's ext4
# (A/B slots + slot-state) inside it.
# Sample media: NOT staged here, deliberately — no --seed-dir below.
# The seed (7 test WAVs 30,842,658 bytes + 7 sample JPEGs 3,666,995
# bytes = 34,509,653 bytes, ~32.9 MiB) does not fit the raw-image
# budget: this image is 2,116,026,368 bytes at pin fcdf9c54 with
# 31,457,280 bytes (~30.0 MiB) of headroom to the 2 GiB cap, so
# staging it would fail the cap check below by ~3 MiB. It is test
# seed content only (sine tones for the audiod harness + sample
# photos); installer-made installs never receive it either (the
# installer builds the data partition without a seed step). Fresh
# flashes ship without demo media until the raw budget grows.
python3 "$ROOT/image/make-disk-image.py" \
  --kernel "$OUT/vmlinuz" \
  --initramfs "$OUT/boot-initramfs.cpio.gz" \
  --rootfs "$OUT/rootfs.cpio.zst" \
  --esp-mb 2048 \
  --version "$os_version" \
  --make-data-disk "$ROOT/image/make-data-disk.py" \
  --sysroot "$SYSROOT" \
  --out "$OUT/sevynos-genesis.img" \
  || { echo "error: disk image build failed" >&2; exit 1; }

# Genesis image size budget: GitHub caps release assets at 2 GiB
# (2,147,483,648 bytes). The published asset is sevynos.img.gz — the raw
# image is never published (public-build.yml publishes only the .gz, and
# the raw image sits at its partition-layout floor by construction:
# 2048 MiB ESP (fresh-install size, 2026-12-12) + data partition
# (auto-grown to hold both A/B slots) + 2 MiB GPT — ~2.9 GiB raw, so a
# 4 GB USB stick is the minimum flash target). Enforce the cap on the
# .gz, not the raw image: a raw-image check
# fails on any content growth past ~430 MiB even though the .gz has
# ~1.2 GiB of headroom (measured 857.5 MiB on the nightly from 06766f19).
# The nightly's own "Guard release assets" step remains the second check.
GENESIS_IMG="$OUT/sevynos-genesis.img"
GENESIS_IMG_BYTES=$(stat -c %s "$GENESIS_IMG")
gzip -9 -k "$GENESIS_IMG" \
  || { echo "error: gzip of genesis image failed" >&2; exit 1; }
GENESIS_IMG_GZ="$GENESIS_IMG.gz"
GENESIS_IMG_GZ_BYTES=$(stat -c %s "$GENESIS_IMG_GZ")
GENESIS_IMG_CAP=2147483648
GENESIS_IMG_WARN=2100000000
echo "Genesis image size: $GENESIS_IMG_GZ_BYTES bytes gzipped (cap $GENESIS_IMG_CAP; raw $GENESIS_IMG_BYTES bytes)"
if [ "$GENESIS_IMG_GZ_BYTES" -ge "$GENESIS_IMG_CAP" ]; then
  echo "error: Genesis image is $GENESIS_IMG_GZ_BYTES bytes gzipped, at or over the 2 GiB GitHub release-asset cap ($GENESIS_IMG_CAP) — it cannot publish" >&2
  exit 1
fi
if [ "$GENESIS_IMG_GZ_BYTES" -ge "$GENESIS_IMG_WARN" ]; then
  echo "warning: Genesis image is $GENESIS_IMG_GZ_BYTES bytes gzipped, within $((GENESIS_IMG_CAP - GENESIS_IMG_GZ_BYTES)) bytes of the 2 GiB cap" >&2
fi

echo "Built Genesis image in $OUT (kernel $kernel_version, OS version $os_version)"
ls -l "$OUT"

