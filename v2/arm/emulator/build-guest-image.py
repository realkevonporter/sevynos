#!/usr/bin/env python3
"""Build the SevynOS phone guest (aarch64 emulator / x86_64 simulator).

Output (a pack guest dir):
  Image                  arm64 kernel (copied from --kernel)
  initramfs.cpio.gz      rootfs: busybox init -> appd (seeds the
                         registry from pristine) -> seatd -> Genesis
                         (--standalone, GLES/llvmpipe software GL
                         forced before Genesis; Pixman never
                         activates virtio-gpu scanout) -> RN host
                         running phone.hbc at 384x832 (phone lock)
  guest-manifest.json    sha256 of every staged input

The guest is the real stack, not a mock: Genesis drives virtio-gpu
through DRM/KMS, the RN host evaluates the real phone shell bundle
in Hermes, input arrives as virtio-tablet/keyboard via libinput.
The profile disk (virtio-blk) mounts as /data and persists across
runs; the rootfs itself is the initramfs.

Apps (2026-12-25, GF65 "the mobile os has no app"): the guest is
provisioned like the laptop image — the SAME pristine .sevyn
bundles the desktop build packages with v2/apps/make-bundles.py
(arch-neutral hbc; no mobile forks, apps lay out at phone width),
the image trusted keys (+ the repo's official Store key), the
shell icons, and arm64 sevyn-appd + sevyn-loader (appd forks the
loader to seed/refresh the registry and to install/uninstall).
Init bind-mounts /data/sevyn/apps onto /var/lib/sevyn/apps and
starts appd before the shell, exactly as the desktop init does.
Browser rides along as the same laptop bundle, but sevyn-webd/WPE
is NOT staged in the guest (no arm64 WPE prefix yet): the Browser
app shows its honest engine-down state and init says so on serial
(SEVYN_EMULATOR_BROWSER unavailable=webd-absent) — never faked.

Inputs are explicit files (CI builds Genesis + host natively on an
arm64 runner, Hermes via build-deps.sh, phone.hbc via build-shell,
pristine bundles via make-bundles.py, appd/loader via gcc):
  --kernel        arm64 Image (e.g. /boot/vmlinuz-* from linux-image)
  --modules-dir   /lib/modules/<ver> matching the kernel
  --genesis       sevyn-compositor (aarch64)
  --rn-host       sevyn-rn-host (aarch64)
  --sevyn-cli     sevyn CLI (aarch64)
  --sevyn-appd    sevyn-appd (aarch64, v2/loader/sevyn-appd.c)
  --sevyn-loader  sevyn-loader (aarch64, v2/loader/sevyn-loader.c)
  --phone-hbc     phone.hbc
  --pristine-dir  make-bundles.py --out dir (*.sevyn stock bundles)
  --trusted-keys-dir
                  make-bundles.py --trusted-keys-dir (image key)
  --official-trusted-keys-dir
                  repo official Store keys (default:
                  v2/image/trusted-keys next to this script's tree)
  --shell-icons-dir
                  v2/shell/icons (default: next to this script's tree)
  --busybox       busybox (static preferred)
  --sysroot       / on the build host (library closure source)
  --out           guest output dir

Pristine/trusted-keys/appd/loader are REQUIRED: a guest built
without them is the no-apps lock-screen proof that shipped before,
so the builder refuses instead of silently staging one.

Library closure is resolved with ldd on the build host (native
arm64 in CI) and staged at the same absolute paths, so the guest
loader finds everything without LD_LIBRARY_PATH hacks. Mesa DRI
drivers (kms_swrast for virtio-gpu dumb buffers) and udev rules
(libinput seat assignment) are staged explicitly — ldd cannot see
dlopen'ed drivers.
"""
import argparse
import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
# v2/arm/emulator -> v2/
V2_DIR = os.path.dirname(os.path.dirname(HERE))

# Core stock bundles the guest must carry (the laptop pristine set's
# phone-relevant core). make-bundles.py also emits calendar/notes/
# calculator/installer/music-mini-player (and tokrah when the image
# build adds it) — everything in --pristine-dir is staged, but a
# missing core bundle fails the build: that is exactly the
# "mobile OS has no apps" guest (GF65 2026-12-25). Messages/Calls
# are Store-only on the laptop too, so they are not required here;
# they install through the Store like on desktop.
CORE_PRISTINE_IDS = [
    "settings", "store", "files", "terminal", "camera", "photos",
    "music", "video", "browser",
]

# Shell icon ids staged by the desktop image (build-genesis-image.sh,
# icons.ts APP_ICON_IDS): every id in light+dark, master + variants.
SHELL_ICON_IDS = [
    "browser", "calculator", "calendar", "calls", "camera", "code",
    "files", "installer", "maps", "messages", "music", "notes",
    "photos", "radio", "settings", "solitaire", "store", "studio",
    "terminal", "tokrah", "video",
]

# Kernel modules the virt machine needs. Dependencies are resolved
# from modules.dep; missing modules are a hard error (a guest that
# boots without virtio-gpu is a black screen, not a partial success).
MODULES = [
    "virtio", "virtio_ring", "virtio_pci", "virtio_gpu", "drm",
    "drm_kms_helper", "virtio_input", "evdev", "virtio_net",
    "virtio_blk", "ext4",
]

INIT = r"""#!/bin/sh
# SevynOS ARM emulator guest init: Genesis + RN host phone shell.
# Serial console (ttyAMA0) carries the boot markers the emulator
# and CI read: SEVYN_EMULATOR_LOCK_READY means the phone lock
# screen is up AND the display scanout is active (Genesis GLES
# renderer + host bundle evaluated, first frame presented).
# SEVYN_EMULATOR_DISPLAY_INACTIVE means Genesis never activated
# scanout (Pixman/failsafe/no READY) — the frame is QEMU's
# "Display output is not active." placeholder, honestly labelled
# instead of a fake lock-ready (GF65 2026-12-22, pack 1.0.3).
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
# Staged libraries live in the Ubuntu multiarch dirs; the guest
# has no ld.so.cache, so point the loader at them explicitly.
export LD_LIBRARY_PATH=/usr/lib/__TRIPLET__:/lib/__TRIPLET__:/usr/lib:/lib
mkdir -p /proc /sys /dev
mount -t proc proc /proc
mount -t sysfs sys /sys
mount -t devtmpfs dev /dev
mkdir -p /dev/pts /run /tmp /data
mount -t devpts devpts /dev/pts
mount -t tmpfs tmpfs /run
mount -t tmpfs tmpfs /tmp
BOOT_ID=""; PACK_VER=""
for tok in $(cat /proc/cmdline); do
  case "$tok" in
    sevyn.emulator_boot=*) BOOT_ID=${tok#sevyn.emulator_boot=} ;;
    sevyn.emulator_pack=*) PACK_VER=${tok#sevyn.emulator_pack=} ;;
  esac
done
echo "SEVYN_EMULATOR_INIT starting boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
case " $(cat /proc/cmdline) " in
  *" sevyn.simulator=1 "*) echo "SEVYN_SIMULATOR_INIT native-arch guest boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}" ;;
esac
ls -la /usr/local/bin /lib/ld-linux*.so.* /usr/sbin/seatd 2>&1 | head -20
# Kernel modules in dependency order (build-guest-image.py wrote
# modules.txt from modules.dep). Failures are loud on serial.
if [ -f /lib/modules/modules.txt ]; then
  while read -r mod; do
    [ -n "$mod" ] || continue
    insmod "/lib/modules/$mod" 2>/dev/console || \
      echo "SEVYN_EMULATOR_MODULE_FAIL $mod"
  done < /lib/modules/modules.txt
fi
# udev: libinput enumerates virtio-tablet/keyboard through it and
# seat assignment comes from its rules. Best-effort but loud.
if [ -x /usr/lib/systemd/systemd-udevd ]; then
  /usr/lib/systemd/systemd-udevd --daemon 2>/dev/console || \
    /usr/lib/systemd/systemd-udevd &
  udevadm trigger --action=add 2>/dev/null
  udevadm settle --timeout=10 2>/dev/null
  echo "SEVYN_EMULATOR_UDEV up"
fi
# Profile disk -> /data (passcode/apps/settings persist). Format
# on first boot only; a disk with a filesystem is never reformatted.
DATA_MOUNTED=""
i=0
while [ ! -b /dev/vda ] && [ "$i" -lt 50 ]; do sleep 0.2; i=$((i+1)); done
if [ -b /dev/vda ]; then
  if ! blkid /dev/vda >/dev/null 2>&1; then
    echo "SEVYN_EMULATOR_DATA formatting profile disk (first boot)"
    mkfs.ext4 -q -F -L SEVYNDATA /dev/vda || echo "SEVYN_EMULATOR_DATA mkfs failed"
  fi
  if mount -t ext4 /dev/vda /data; then
    DATA_MOUNTED=1
    echo "SEVYN_EMULATOR_DATA mounted"
  else
    echo "SEVYN_EMULATOR_DATA mount failed (continuing on tmpfs /data)"
  fi
else
  echo "SEVYN_EMULATOR_DATA no profile disk (continuing on tmpfs /data)"
fi
mkdir -p /data/home /data/logs
export HOME=/data/home
export XDG_RUNTIME_DIR=/run
export WAYLAND_DISPLAY=wayland-0
# Software GL for Genesis, the shell host AND every app host appd
# spawns — exported BEFORE appd and Genesis start (pack 1.0.4 fix,
# moved ahead of appd 2026-12-25): without it Genesis EGL can pick
# the virtio_gpu DRI driver (expects virgl; the host QEMU has no
# virglrenderer / virtio-gpu-gl), EGL init fails, and Genesis falls
# back to Pixman — which claimed the output but never activated
# scanout on virtio-gpu (QEMU "Display output is not active."
# placeholder, GF65 2026-12-22 pack 1.0.3; boot CI 2026-12-22).
# GLES on llvmpipe into virtio-gpu dumb scanout is the working path.
export LIBGL_ALWAYS_SOFTWARE=1
export MESA_LOADER_DRIVER_OVERRIDE=kms_swrast
# RN host present path: sevyn.genesis=0 forces CPU painter. Set
# before appd so app hosts inherit it too, not just the shell host.
case " $(cat /proc/cmdline) " in
  *" sevyn.genesis=0 "*) export SEVYN_GENESIS=0 ;;
esac
# Guest networking (GF65 2026-12-27: simulator apps did not work):
# QEMU user-net + virtio-net were attached but init never brought
# the interface up — no IP, no DNS, no CA bundle, so Store/catalog
# and every network app failed while local sim/HUD looked fine.
# DHCP via busybox udhcpc (QEMU user-net serves 10.0.2.15/24,
# gateway 10.0.2.2, DNS 10.0.2.3); static fallback to those same
# QEMU defaults if DHCP does not answer. Bounded: never blocks
# the lock screen for long. Serial verdict either way.
export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
# Phone-size app windows: appd defaults to an 800x500 desktop
# window, which does not fit the 384x832 phone guest. Same
# bundles, responsive at phone size — no mobile forks.
export SEVYN_APP_WINDOW_WIDTH=384
export SEVYN_APP_WINDOW_HEIGHT=832
ip link set lo up 2>/dev/null
NET_IF=""
i=0
while [ "$i" -lt 50 ]; do
  for d in /sys/class/net/*; do
    n=${d##*/}
    [ "$n" = "lo" ] && continue
    NET_IF=$n; break
  done
  [ -n "$NET_IF" ] && break
  sleep 0.1; i=$((i+1))
done
if [ -n "$NET_IF" ]; then
  ip link set "$NET_IF" up 2>/dev/null
  if ! udhcpc -i "$NET_IF" -n -q -t 5 -T 2 -s /etc/udhcpc.script \
       >/data/logs/udhcpc.log 2>&1; then
    echo "SEVYN_EMULATOR_NET dhcp-failed if=$NET_IF, static QEMU user-net fallback"
    ip addr add 10.0.2.15/24 dev "$NET_IF" 2>/dev/null
    ip route add default via 10.0.2.2 2>/dev/null
    echo "nameserver 10.0.2.3" > /etc/resolv.conf
  fi
  NET_IP=$(ip -4 addr show dev "$NET_IF" 2>/dev/null | \
    sed -n 's/.*inet \([0-9.]*\).*/\1/p' | head -n 1)
  if [ -n "$NET_IP" ]; then
    echo "SEVYN_EMULATOR_NET_READY if=$NET_IF ip=$NET_IP dns=$(sed -n 's/nameserver //p' /etc/resolv.conf 2>/dev/null | head -n 1) boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
  else
    echo "SEVYN_EMULATOR_NET_FAILED if=$NET_IF reason=no-ip boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
    tail -n 20 /data/logs/udhcpc.log 2>/dev/null
  fi
else
  echo "SEVYN_EMULATOR_NET_FAILED reason=no-interface boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
fi
# Apps registry (2026-12-25: the guest had no apps at all — no
# pristine bundles, no appd, no registry). Mirror the desktop init:
# bind /data/sevyn/apps onto /var/lib/sevyn/apps BEFORE appd, so
# installed apps survive reboot on the profile disk; appd seeds the
# registry from /usr/share/sevyn/pristine on first boot and runs
# refresh-pristine on later boots. If the bind cannot be made
# persistent, write the volatile marker the loader checks (user
# installs refused instead of silently lost) and say so on serial.
mkdir -p /data/sevyn/apps /var/lib/sevyn/apps
APPS_VOLATILE=1
if mount -o bind /data/sevyn/apps /var/lib/sevyn/apps 2>/dev/null; then
  if [ -n "$DATA_MOUNTED" ]; then
    APPS_VOLATILE=0
    echo "SEVYN_EMULATOR_APPS dir persistent (/data/sevyn/apps)"
  else
    echo "SEVYN_EMULATOR_APPS WARNING no data disk - apps dir is volatile, installed apps will NOT survive a reboot"
  fi
else
  echo "SEVYN_EMULATOR_APPS WARNING apps dir bind-mount failed - installed apps will NOT survive a reboot"
fi
if [ "$APPS_VOLATILE" = "1" ]; then
  : > /run/sevyn-apps-volatile 2>/dev/null || \
    echo "SEVYN_EMULATOR_APPS WARNING could not write /run/sevyn-apps-volatile"
fi
# Browser honesty: the same laptop browser.sevyn is staged, but
# sevyn-webd/WPE is not in the guest (no arm64 WPE prefix yet), so
# pages cannot load — the Browser app shows its engine-down state.
# Say it on serial instead of letting it look like a broken app.
echo "SEVYN_EMULATOR_BROWSER unavailable=webd-absent boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
# App daemon: seeds the registry from pristine (first boot) /
# refresh-pristine (later boots), owns /run/sevyn-apps.sock for the
# phone shell's listApps/launchApp, spawns one RN host per app.
# Started before Genesis/shell like the desktop; seeding overlaps
# the Genesis+host startup instead of delaying the lock screen.
# The watcher emits the serial verdict once the socket is up (appd
# binds it only after seeding) with the registry count, or fails
# loud — a guest whose apps never seed must not look like a guest
# with no apps installed on purpose.
APPD_PID=""
if [ -x /usr/local/bin/sevyn-appd ] && [ -x /usr/local/bin/sevyn-loader ]; then
  /usr/local/bin/sevyn-appd >/data/logs/appd.log 2>&1 &
  APPD_PID=$!
  (
    i=0
    while [ "$i" -lt 9000 ]; do
      if [ -S /run/sevyn-apps.sock ]; then
        count=$(grep -o '"id":"' /var/lib/sevyn/apps/registry.json 2>/dev/null | wc -l)
        count=$(echo "$count" | tr -d ' ')
        if [ -n "$count" ] && [ "$count" -gt 0 ] 2>/dev/null; then
          echo "SEVYN_EMULATOR_APPS_READY count=$count boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
        else
          echo "SEVYN_EMULATOR_APPS_FAILED count=${count:-0} reason=empty-registry boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
          tail -n 30 /data/logs/appd.log 2>/dev/null
        fi
        exit 0
      fi
      if ! kill -0 "$APPD_PID" 2>/dev/null; then
        echo "SEVYN_EMULATOR_APPS_FAILED reason=appd-exited boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
        tail -n 30 /data/logs/appd.log 2>/dev/null
        exit 0
      fi
      sleep 0.1; i=$((i+1))
    done
    echo "SEVYN_EMULATOR_APPS_FAILED reason=seed-timeout boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
    tail -n 30 /data/logs/appd.log 2>/dev/null
  ) &
else
  echo "SEVYN_EMULATOR_APPS_FAILED reason=appd-or-loader-missing boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
fi
# Seat: Genesis opens DRM + input through libseat.
if [ -x /usr/sbin/seatd ]; then
  /usr/sbin/seatd &
  i=0
  while [ ! -S /run/seatd.sock ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i+1)); done
  echo "SEVYN_EMULATOR_SEATD socket=$([ -S /run/seatd.sock ] && echo up || echo MISSING)"
fi
# Genesis + RN host, joint retry once (pack 1.0.5): LOCK_READY
# requires ALL of Genesis renderer=gles, host bundle-ready, and
# present proof — the host's first-frame file (written after
# its first present commit is flushed to Genesis,
# SEVYN_FIRST_FRAME_FILE in wayland.cc) plus a DRM connector
# with dpms=On (scanout actually active on virtio-gpu). Bundle
# -ready + sleep was not present-proof: under GF65 TCG the
# first present takes minutes and a stalled commit left QEMU's
# "Display output is not active." placeholder up while status
# claimed lock-ready (2026-12-23). No present within the
# TCG-scaled wait => kill BOTH and retry once (a Genesis-only
# retry cannot fix a host commit stall, and vice versa); a
# second failure is DISPLAY_INACTIVE with serial diagnostics.
start_genesis() {
  rm -f /run/wayland-0 /tmp/genesis.log /tmp/genesis-stderr.log
  /usr/local/bin/sevyn-compositor --standalone --socket wayland-0 \
    >/dev/console 2>/tmp/genesis-stderr.log &
  GENESIS_PID=$!
}
wait_genesis() {
  # TCG-scaled: up to ~120s guest time per attempt.
  i=0
  while [ "$i" -lt 1200 ]; do
    if [ -S /run/wayland-0 ] && grep -q "SEVYN READY" /tmp/genesis.log 2>/dev/null; then
      return 0
    fi
    kill -0 "$GENESIS_PID" 2>/dev/null || return 1
    sleep 0.1; i=$((i+1))
  done
  return 1
}
start_host() {
  rm -f /tmp/first-frame /tmp/sevyn-host.log
  SEVYN_FIRST_FRAME_FILE=/tmp/first-frame \
    env -u EGL_PLATFORM /usr/local/bin/sevyn-rn-host \
    --bundle /usr/share/sevyn/shell/phone.hbc --width 384 --height 832 \
    2>/tmp/sevyn-host.log &
  HOST_PID=$!
}
wait_host() {
  # TCG-scaled: up to ~300s for Hermes + phone bundle eval.
  i=0
  while [ "$i" -lt 3000 ]; do
    if grep -qE "SEVYNOS_M2_READY|SEVYNOS_M3_APP_READY" /tmp/sevyn-host.log 2>/dev/null; then
      return 0
    fi
    kill -0 "$HOST_PID" 2>/dev/null || return 1
    sleep 0.1; i=$((i+1))
  done
  return 1
}
drm_state() {
  # on = a connector's CRTC is scanning out; off = connectors
  # exist but none active; none = no dpms sysfs to judge by.
  seen=0
  for s in /sys/class/drm/card*-*/dpms; do
    [ -f "$s" ] || continue
    seen=1
    [ "$(cat "$s" 2>/dev/null)" = "On" ] && { echo on; return; }
  done
  [ "$seen" = "1" ] && echo off || echo none
}
wait_present() {
  # TCG-scaled: up to ~420s for first present + scanout.
  i=0
  while [ "$i" -lt 4200 ]; do
    if [ -f /tmp/first-frame ]; then
      case "$(drm_state)" in
        on|none) return 0 ;;
      esac
    fi
    kill -0 "$GENESIS_PID" 2>/dev/null || return 1
    kill -0 "$HOST_PID" 2>/dev/null || return 1
    sleep 0.1; i=$((i+1))
  done
  return 1
}
diagnostics() {
  echo "SEVYN_EMULATOR_DIAG boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown} renderer=${GENESIS_RENDERER:-none} first_frame=$([ -f /tmp/first-frame ] && echo yes || echo no) drm=$(drm_state)"
  grep -iE "renderer|failsafe|gles|egl|mesa" /tmp/genesis.log /tmp/genesis-stderr.log 2>/dev/null | head -10
  echo "--- genesis.log tail ---"
  tail -n 30 /tmp/genesis.log 2>/dev/null
  echo "--- genesis-stderr.log tail ---"
  tail -n 30 /tmp/genesis-stderr.log 2>/dev/null
  echo "--- sevyn-host.log tail ---"
  tail -n 30 /tmp/sevyn-host.log 2>/dev/null
  for s in /sys/class/drm/*/status /sys/class/drm/*/dpms; do
    [ -f "$s" ] && echo "drm $s: $(cat "$s" 2>/dev/null)"
  done
}
stop_stack() {
  [ -n "${HOST_PID:-}" ] && kill "$HOST_PID" 2>/dev/null
  [ -n "${GENESIS_PID:-}" ] && kill "$GENESIS_PID" 2>/dev/null
  sleep 1
  [ -n "${HOST_PID:-}" ] && kill -9 "$HOST_PID" 2>/dev/null
  [ -n "${GENESIS_PID:-}" ] && kill -9 "$GENESIS_PID" 2>/dev/null
  [ -n "${HOST_PID:-}" ] && wait "$HOST_PID" 2>/dev/null
  [ -n "${GENESIS_PID:-}" ] && wait "$GENESIS_PID" 2>/dev/null
  HOST_PID=""; GENESIS_PID=""
}
GENESIS_PID=""; HOST_PID=""; GENESIS_RENDERER=""
LOCK_OK=0; HOST_READY=0
attempt=1
while [ "$attempt" -le 2 ]; do
  start_genesis
  GENESIS_RENDERER=""
  if wait_genesis; then
    READY_LINE=$(grep "SEVYN READY" /tmp/genesis.log 2>/dev/null | head -n 1)
    case "$READY_LINE" in
      *renderer=gles*) GENESIS_RENDERER=gles ;;
      *renderer=pixman*) GENESIS_RENDERER=pixman ;;
      *) GENESIS_RENDERER=unknown ;;
    esac
    echo "SEVYN_EMULATOR_GENESIS attempt=$attempt renderer=$GENESIS_RENDERER boot=${BOOT_ID:-unknown}"
    echo "$READY_LINE"
  else
    echo "SEVYN_EMULATOR_GENESIS attempt=$attempt renderer=none boot=${BOOT_ID:-unknown} (no SEVYN READY)"
  fi
  if [ "$GENESIS_RENDERER" = "gles" ]; then
    start_host
    if wait_host; then
      HOST_READY=1
      echo "SEVYN_EMULATOR_HOST attempt=$attempt ready boot=${BOOT_ID:-unknown}; waiting for first present"
      if wait_present; then
        LOCK_OK=1
        break
      fi
      echo "SEVYN_EMULATOR_PRESENT attempt=$attempt timeout first_frame=$([ -f /tmp/first-frame ] && echo yes || echo no) drm=$(drm_state) boot=${BOOT_ID:-unknown}"
    else
      echo "SEVYN_EMULATOR_HOST attempt=$attempt failed boot=${BOOT_ID:-unknown}"
    fi
  fi
  if [ "$attempt" -lt 2 ]; then
    echo "SEVYN_EMULATOR_RETRY joint Genesis+host retry (attempt=$attempt renderer=${GENESIS_RENDERER:-none} host_ready=$HOST_READY)"
    stop_stack
    sleep 2
  fi
  attempt=$((attempt+1))
done
if [ "$LOCK_OK" = "1" ]; then
  echo "SEVYN_EMULATOR_LOCK_READY renderer=gles boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown} present=host-first-frame drm=$(drm_state)"
else
  if [ "$HOST_READY" != "1" ]; then
    echo "SEVYN_EMULATOR_LOCK_FAILED boot=${BOOT_ID:-unknown}"
  fi
  echo "SEVYN_EMULATOR_DISPLAY_INACTIVE renderer=${GENESIS_RENDERER:-none} boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown} host_ready=$HOST_READY present=none"
  diagnostics
fi
# Supervise: if Genesis or the host dies, say so on serial instead
# of leaving a frozen frame that looks alive. An appd death is
# reported once but does not take the guest down with it (the lock
# screen stays usable; launches fail honestly in the shell).
APPD_REPORTED=0
while [ -n "${GENESIS_PID:-}" ] && kill -0 "$GENESIS_PID" 2>/dev/null && \
      { [ -z "${HOST_PID:-}" ] || kill -0 "$HOST_PID" 2>/dev/null; }; do
  if [ "$APPD_REPORTED" = "0" ] && [ -n "${APPD_PID:-}" ] && \
     ! kill -0 "$APPD_PID" 2>/dev/null; then
    APPD_REPORTED=1
    echo "SEVYN_EMULATOR_APPD_EXITED boot=${BOOT_ID:-unknown} pack=${PACK_VER:-unknown}"
    tail -n 30 /data/logs/appd.log 2>/dev/null
  fi
  sleep 2
done
echo "SEVYN_EMULATOR_GUEST_EXITED genesis=${GENESIS_PID:-none} host=${HOST_PID:-none} boot=${BOOT_ID:-unknown}"
cat /tmp/genesis-stderr.log 2>/dev/null
tail -n 50 /tmp/sevyn-host.log 2>/dev/null
poweroff -f
"""


UDHCPC_SCRIPT = r"""#!/bin/sh
# busybox udhcpc lease script (guest /etc/udhcpc.script).
case "$1" in
  bound|renew)
    ip addr flush dev "$interface" 2>/dev/null
    ip addr add "$ip/${mask:-24}" dev "$interface" 2>/dev/null || \
      ip addr add "$ip/24" dev "$interface"
    if [ -n "$router" ]; then
      ip route add default via $router 2>/dev/null
    fi
    : > /etc/resolv.conf
    for ns in $dns; do echo "nameserver $ns" >> /etc/resolv.conf; done
    [ -s /etc/resolv.conf ] || echo "nameserver 10.0.2.3" > /etc/resolv.conf
    ;;
esac
exit 0
"""


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ldd_closure(binary):
    """Absolute paths of every library ldd resolves for binary."""
    out = subprocess.run(["ldd", binary], capture_output=True, text=True)
    libs = []
    for line in out.stdout.splitlines():
        line = line.strip()
        if "=> not found" in line:
            raise SystemExit(f"unresolved library for {binary}: {line}")
        if "=>" in line:
            path = line.split("=>")[1].strip().split(" ")[0]
            if path.startswith("/"):
                libs.append(path)
        elif line.startswith("/"):
            libs.append(line.split(" ")[0])
    return libs


def stage_file(root, src, dst=None):
    dst = dst or src.lstrip("/")
    out = os.path.join(root, dst)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    # Dereference every symlink into a real copy at the staged
    # path. Ubuntu usrmerge relative targets (libfoo.so.1 ->
    # libfoo.so.1.2 in /lib/... while the real file lives in
    # /usr/lib/...) do not resolve in the guest rootfs, where
    # /lib is a real directory — broken symlinks made every
    # staged library unloadable (boot CI, 2026-12-22).
    if os.path.lexists(out):
        os.unlink(out)
    shutil.copy2(os.path.realpath(src), out)
    return out


def stage_binary(root, src, dst):
    stage_file(root, src, dst)
    for lib in ldd_closure(src):
        stage_file(root, lib)
    # ELF interpreter: ldd lists it, but as a symlink whose target
    # may not land at the interpreter path — a missing PT_INTERP
    # makes every binary exec as "not found". Stage a real copy
    # at the exact interpreter path.
    out = subprocess.run(["readelf", "-l", src], capture_output=True,
                         text=True).stdout
    for line in out.splitlines():
        if "Requesting program interpreter:" in line:
            interp = line.split(":", 1)[1].strip().strip("[]")
            if os.path.exists(interp):
                dst_path = os.path.join(root, interp.lstrip("/"))
                os.makedirs(os.path.dirname(dst_path), exist_ok=True)
                if os.path.lexists(dst_path):
                    os.unlink(dst_path)
                shutil.copy2(os.path.realpath(interp), dst_path)
            break


def stage_pristine(root, pristine_dir):
    """Stage the laptop pristine .sevyn bundles into the guest.

    Every *.sevyn in pristine_dir (make-bundles.py --out) lands at
    /usr/share/sevyn/pristine/<id>.sevyn, byte-identical to the
    desktop image — same bundles, no mobile forks. Each bundle is
    validated (zip, manifest.json, manifest id == filename, app.hbc
    present) and the CORE_PRISTINE_IDS set must be complete, or the
    build refuses: a partial set is how the guest shipped with no
    apps (GF65 2026-12-25). Returns manifest entries per bundle.
    """
    if not os.path.isdir(pristine_dir):
        raise SystemExit(f"pristine dir not found: {pristine_dir} "
                         "(run v2/apps/make-bundles.py --out <dir> "
                         "--trusted-keys-dir <dir> first)")
    names = sorted(n for n in os.listdir(pristine_dir)
                   if n.endswith(".sevyn"))
    if not names:
        raise SystemExit(f"no .sevyn bundles in {pristine_dir} — "
                         "refusing to build a guest with no apps")
    staged = []
    for name in names:
        src = os.path.join(pristine_dir, name)
        app_id = name[: -len(".sevyn")]
        try:
            with zipfile.ZipFile(src) as z:
                manifest = json.loads(z.read("manifest.json"))
                entries = z.namelist()
        except (zipfile.BadZipFile, KeyError, ValueError) as e:
            raise SystemExit(f"pristine bundle {name} is not a valid "
                             f".sevyn bundle: {e}")
        if manifest.get("id") != app_id:
            raise SystemExit(f"pristine bundle {name} manifest id "
                             f"{manifest.get('id')!r} != {app_id!r}")
        if "app.hbc" not in entries:
            raise SystemExit(f"pristine bundle {name} has no app.hbc")
        stage_file(root, src, f"usr/share/sevyn/pristine/{name}")
        staged.append({
            "id": app_id,
            "version": manifest.get("version"),
            "build": manifest.get("build"),
            "renderer": manifest.get("renderer"),
            "native": bool(manifest.get("native")),
            "sha256": sha256(src),
            "bytes": os.path.getsize(src),
        })
    missing = [i for i in CORE_PRISTINE_IDS
               if i not in {s["id"] for s in staged}]
    if missing:
        raise SystemExit("pristine dir is missing core bundles "
                         f"{missing} — refusing to build a guest "
                         "without them (same laptop set, no forks)")
    return staged


def stage_trusted_keys(root, key_dirs):
    """Stage trusted Ed25519 public keys at
    /usr/share/sevyn/trusted-keys/<keyId>.pub.

    key_dirs: the make-bundles image key dir first, then the repo
    official Store key dir (desktop image stages both: the image
    key trusts pristine/refresh, the official key trusts
    Store-published system-app replacements). Each key must be 32
    raw bytes with keyId == sha256 prefix, as the loader expects;
    at least one key overall is required or pristine seeding would
    refuse every signed stock bundle.
    """
    staged = []
    for key_dir in key_dirs:
        if not key_dir:
            continue
        if not os.path.isdir(key_dir):
            raise SystemExit(f"trusted-keys dir not found: {key_dir}")
        for name in sorted(os.listdir(key_dir)):
            if not name.endswith(".pub"):
                continue
            src = os.path.join(key_dir, name)
            raw = open(src, "rb").read()
            key_id = name[: -len(".pub")]
            if len(raw) != 32 or \
                    hashlib.sha256(raw).hexdigest()[:len(key_id)] != key_id:
                raise SystemExit(
                    f"trusted key {src} is not valid (32 raw bytes, "
                    "keyId = sha256 prefix)")
            if key_id in staged:
                continue
            stage_file(root, src, f"usr/share/sevyn/trusted-keys/{name}")
            staged.append(key_id)
    if not staged:
        raise SystemExit("no trusted keys staged — appd/loader would "
                         "refuse the signed pristine bundles")
    return staged


def stage_shell_icons(root, icons_dir):
    """Stage the shell icons exactly as the desktop image does:
    light/ + dark/ (master + hero/large/small/title), symbols/,
    symbols-dark/, file-icons/ under /usr/share/sevyn/shell/.
    Every SHELL_ICON_IDS id must exist in both modes at every
    variant or the build fails — a missing icon silently falls
    back to the monogram and hides a broken asset. Returns the
    staged file count.
    """
    if not os.path.isdir(icons_dir):
        raise SystemExit(f"shell icons dir not found: {icons_dir} "
                         "(expected v2/shell/icons)")
    for app_id in SHELL_ICON_IDS:
        for mode in ("light", "dark"):
            for variant in ("", "hero/", "large/", "small/", "title/"):
                rel = f"{mode}/{variant}{app_id}.png"
                if not os.path.isfile(os.path.join(icons_dir, rel)):
                    raise SystemExit(
                        f"missing shell icon {icons_dir}/{rel} "
                        "(run v2/shell/icons/build_icons.py)")
    count = 0
    for sub in ("light", "dark", "symbols", "symbols-dark"):
        src_dir = os.path.join(icons_dir, sub)
        if not os.path.isdir(src_dir):
            raise SystemExit(f"shell icons subdir missing: {src_dir}")
        for dirpath, _dirnames, filenames in os.walk(src_dir):
            for name in sorted(filenames):
                if not name.endswith(".png"):
                    continue
                src = os.path.join(dirpath, name)
                rel = os.path.relpath(src, icons_dir)
                stage_file(root, src,
                           os.path.join("usr/share/sevyn/shell/icons", rel))
                count += 1
    file_icons = os.path.join(icons_dir, "file-icons")
    if os.path.isdir(file_icons):
        for name in sorted(os.listdir(file_icons)):
            if name.endswith(".png"):
                stage_file(root, os.path.join(file_icons, name),
                           f"usr/share/sevyn/shell/file-icons/{name}")
                count += 1
    return count


def resolve_modules(modules_dir):
    """Dependency-ordered .ko paths for MODULES via modules.dep."""
    dep_path = os.path.join(modules_dir, "modules.dep")
    if not os.path.isfile(dep_path):
        raise SystemExit(f"no modules.dep in {modules_dir} "
                         "(run depmod, or point --modules-dir at /lib/modules/<ver>)")
    deps = {}
    with open(dep_path) as f:
        for line in f:
            if ":" not in line:
                continue
            mod, rest = line.split(":", 1)
            deps[mod.strip()] = rest.split()

    def find(name):
        # Kernel file names mix underscores and hyphens
        # (virtio-gpu.ko vs virtio_input.ko) — accept both.
        variants = {name, name.replace("_", "-"), name.replace("-", "_")}
        for mod in deps:
            base = os.path.basename(mod)
            for suffix in (".ko", ".ko.zst", ".ko.xz", ".ko.gz"):
                if base.endswith(suffix) and base[: -len(suffix)] in variants:
                    return mod
        return None

    ordered, seen = [], set()

    def visit(mod):
        if mod in seen:
            return
        seen.add(mod)
        for dep in deps.get(mod, []):
            visit(dep)
        ordered.append(mod)

    for name in MODULES:
        mod = find(name)
        if mod is None:
            # Built-in (=y) modules have no .ko; modules.builtin says so.
            builtin = os.path.join(modules_dir, "modules.builtin")
            if os.path.isfile(builtin):
                with open(builtin) as f:
                    if any(os.path.basename(l.strip()) in
                           (name + ".ko", name.replace("_", "-") + ".ko")
                           for l in f):
                        print(f"module {name}: built into kernel")
                        continue
            raise SystemExit(f"kernel module {name} not found in "
                             f"{modules_dir} and not built-in — the guest "
                             "would boot without it; refusing to build")
        visit(mod)
    return ordered


def stage_module(root, modules_dir, rel):
    src = os.path.join(modules_dir, rel)
    name = os.path.basename(rel)
    for suffix in (".zst", ".xz", ".gz"):
        if name.endswith(suffix):
            name = name[: -len(suffix)]
            break
    dst = os.path.join(root, "lib/modules", name)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if rel.endswith(".zst"):
        subprocess.run(["zstd", "-d", "-q", "-f", src, "-o", dst], check=True)
    elif rel.endswith(".xz"):
        with open(dst, "wb") as f:
            subprocess.run(["xz", "-dc", src], stdout=f, check=True)
    elif rel.endswith(".gz"):
        with gzip.open(src, "rb") as fin, open(dst, "wb") as fout:
            shutil.copyfileobj(fin, fout)
    else:
        shutil.copy2(src, dst)
    return name


def write_cpio_gz(root, out_path):
    """newc cpio of root, gzipped. Deterministic order."""
    entries = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(dirnames + filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root)
            entries.append((rel, full))
    entries.sort()
    ino = 1
    with gzip.open(out_path, "wb", compresslevel=6) as gz:
        for rel, full in entries:
            st = os.lstat(full)
            if os.path.islink(full):
                data = os.readlink(full).encode()
                mode = 0o120777
            elif os.path.isdir(full):
                data = b""
                mode = 0o040755
            else:
                with open(full, "rb") as f:
                    data = f.read()
                mode = 0o100755 if st.st_mode & 0o111 else 0o100644
            name = rel.encode() + b"\x00"
            header = ("070701" + "".join(
                f"{v:08x}" for v in
                (ino, mode, 0, 0, 1, 0, len(data), 0, 0, 0, 0,
                 len(name), 0))).encode()
            gz.write(header + name)
            gz.write(b"\x00" * ((4 - (110 + len(name)) % 4) % 4))
            gz.write(data)
            gz.write(b"\x00" * ((4 - len(data) % 4) % 4))
            ino += 1
        name = b"TRAILER!!!\x00"
        header = ("070701" + "".join(
            f"{v:08x}" for v in (0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0,
                                 len(name), 0))).encode()
        gz.write(header + name)
        gz.write(b"\x00" * ((4 - (110 + len(name)) % 4) % 4))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kernel", required=True)
    ap.add_argument("--modules-dir", required=True)
    ap.add_argument("--genesis", required=True)
    ap.add_argument("--rn-host", required=True)
    ap.add_argument("--sevyn-cli", required=True,
                    help="arm64 sevyn CLI (v2/update/sevyn.c); staged at "
                         "/usr/local/bin/sevyn — the RN host execs only "
                         "that path (lock status/verify, settings)")
    ap.add_argument("--sevyn-appd", required=True,
                    help="arm64 sevyn-appd (v2/loader/sevyn-appd.c); "
                         "seeds the registry from pristine and serves "
                         "/run/sevyn-apps.sock for the phone shell")
    ap.add_argument("--sevyn-loader", required=True,
                    help="arm64 sevyn-loader (v2/loader/sevyn-loader.c, "
                         "-lcrypto); appd forks it to seed/install — "
                         "without it no app ever installs")
    ap.add_argument("--phone-hbc", required=True)
    ap.add_argument("--pristine-dir", required=True,
                    help="make-bundles.py --out dir: the same laptop "
                         "pristine .sevyn bundles, staged at "
                         "/usr/share/sevyn/pristine")
    ap.add_argument("--trusted-keys-dir", required=True,
                    help="make-bundles.py --trusted-keys-dir (image "
                         "key), staged at /usr/share/sevyn/trusted-keys")
    ap.add_argument("--official-trusted-keys-dir",
                    default=os.path.join(V2_DIR, "image", "trusted-keys"),
                    help="repo official Store keys, staged alongside "
                         "the image key (default: v2/image/trusted-keys)")
    ap.add_argument("--shell-icons-dir",
                    default=os.path.join(V2_DIR, "shell", "icons"),
                    help="v2/shell/icons (default: next to this "
                         "script's tree)")
    ap.add_argument("--busybox", required=True)
    ap.add_argument("--arch", choices=("aarch64", "x86_64"),
                    default="aarch64",
                    help="guest arch: aarch64 = ARM Emulator guest, "
                         "x86_64 = native Phone Simulator guest")
    ap.add_argument("--sysroot", default="/")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    for label, path in [("kernel", args.kernel), ("genesis", args.genesis),
                        ("rn-host", args.rn_host),
                        ("sevyn-cli", args.sevyn_cli),
                        ("sevyn-appd", args.sevyn_appd),
                        ("sevyn-loader", args.sevyn_loader),
                        ("phone-hbc", args.phone_hbc),
                        ("busybox", args.busybox)]:
        if not os.path.isfile(path):
            raise SystemExit(f"{label} not found: {path}")

    triplet = ("aarch64-linux-gnu" if args.arch == "aarch64"
               else "x86_64-linux-gnu")
    os.makedirs(args.out, exist_ok=True)
    root = os.path.join(args.out, "rootfs")
    shutil.rmtree(root, ignore_errors=True)
    os.makedirs(root)
    # Base dirs the init mounts onto (cpio must carry them).
    for d in ("proc", "sys", "dev", "run", "tmp", "data", "etc",
              "usr/local/bin", "usr/share/sevyn/shell",
              "usr/share/sevyn/pristine", "usr/share/sevyn/trusted-keys",
              "var/lib/sevyn/apps"):
        os.makedirs(os.path.join(root, d), exist_ok=True)
    manifest = {"arch": args.arch, "inputs": {}}
    for label, path in [("kernel", args.kernel), ("genesis", args.genesis),
                        ("rn-host", args.rn_host),
                        ("sevyn-cli", args.sevyn_cli),
                        ("sevyn-appd", args.sevyn_appd),
                        ("sevyn-loader", args.sevyn_loader),
                        ("phone-hbc", args.phone_hbc)]:
        manifest["inputs"][label] = {"path": path, "sha256": sha256(path)}

    # Busybox + applet symlinks (init is /bin/sh).
    stage_file(root, args.busybox, "bin/busybox")
    applets = subprocess.run([args.busybox, "--list"], capture_output=True,
                             text=True).stdout.split()
    if not applets:
        applets = ["sh", "mount", "mkdir", "cat", "grep", "sleep", "insmod",
                   "poweroff", "tail", "env", "rm", "readlink"]
    # sevyn-loader extracts .sevyn bundles by forking
    # /bin/busybox unzip — without the applet appd seeding fails
    # for every bundle and the guest has no apps again.
    if "unzip" not in applets:
        raise SystemExit("busybox has no unzip applet — sevyn-loader "
                         "cannot extract pristine bundles")
    # Guest networking (GF65 2026-12-27): without udhcpc/ip the
    # guest boots with no IP/DNS and every network app is dead.
    for applet in ("udhcpc", "ip"):
        if applet not in applets:
            raise SystemExit(f"busybox has no {applet} applet — guest "
                             "networking (DHCP/DNS) cannot come up")
    for applet in applets:
        link = os.path.join(root, "bin", applet)
        if not os.path.lexists(link):
            os.symlink("busybox", link)
    for d in ("usr/bin", "usr/sbin", "sbin"):
        os.makedirs(os.path.join(root, d), exist_ok=True)
    # /init must be the first thing the kernel runs.
    with open(os.path.join(root, "init"), "w") as f:
        f.write(INIT.replace("__TRIPLET__", triplet))
    os.chmod(os.path.join(root, "init"), 0o755)
    os.makedirs(os.path.join(root, "etc/ssl/certs"), exist_ok=True)
    with open(os.path.join(root, "etc/udhcpc.script"), "w") as f:
        f.write(UDHCPC_SCRIPT)
    os.chmod(os.path.join(root, "etc/udhcpc.script"), 0o755)

    # Real stack: Genesis + RN host + phone bundle, with closures.
    stage_binary(root, args.genesis, "usr/local/bin/sevyn-compositor")
    stage_binary(root, args.rn_host, "usr/local/bin/sevyn-rn-host")
    # The sevyn CLI: without it every Sevyn.exec in the guest fails
    # (lock status/verify, settings, onboarding writes) — the
    # no-passcode lock read "unknown" forever (GF65/KVM 2026-12-23).
    stage_binary(root, args.sevyn_cli, "usr/local/bin/sevyn")
    # App daemon + loader (arm64): appd seeds the registry from
    # pristine on first boot and serves listApps/launchApp to the
    # phone shell; it forks the loader for seed/install/uninstall,
    # so both binaries (with closures — loader links libcrypto)
    # must be staged or no app ever installs.
    stage_binary(root, args.sevyn_appd, "usr/local/bin/sevyn-appd")
    stage_binary(root, args.sevyn_loader, "usr/local/bin/sevyn-loader")
    stage_file(root, args.phone_hbc, "usr/share/sevyn/shell/phone.hbc")
    # The same laptop pristine bundles + trusted keys + shell icons
    # the desktop image stages (2026-12-25 no-apps fix). Browser is
    # the same bundle too; sevyn-webd/WPE is not staged in the guest,
    # so it shows its honest engine-down state (init serial marker
    # SEVYN_EMULATOR_BROWSER unavailable=webd-absent).
    manifest["pristine"] = stage_pristine(root, args.pristine_dir)
    manifest["trustedKeys"] = stage_trusted_keys(
        root, [args.trusted_keys_dir, args.official_trusted_keys_dir])
    manifest["shellIcons"] = stage_shell_icons(root, args.shell_icons_dir)
    manifest["browserWebd"] = False
    print(f"guest apps: {len(manifest['pristine'])} pristine bundles "
          f"{[p['id'] for p in manifest['pristine']]}, "
          f"{len(manifest['trustedKeys'])} trusted keys, "
          f"{manifest['shellIcons']} shell icons, webd absent "
          "(Browser honest engine-down)")

    # seatd + udev + disk tools from the sysroot (closure-staged).
    sysroot = args.sysroot.rstrip("/") or "/"  # "/" alone must not become "" (relative joins)
    ca_bundle = os.path.join(sysroot, "etc/ssl/certs/ca-certificates.crt")
    if not os.path.isfile(ca_bundle):
        raise SystemExit("sysroot has no CA bundle "
                         "(etc/ssl/certs/ca-certificates.crt) — guest "
                         "Store/TLS would fail certificate checks")
    stage_file(root, ca_bundle, "etc/ssl/certs/ca-certificates.crt")
    manifest["caBundle"] = True
    for rel, dst in [("usr/sbin/seatd", "usr/sbin/seatd"),
                     ("usr/bin/seatd", "usr/sbin/seatd"),
                     ("usr/lib/systemd/systemd-udevd",
                      "usr/lib/systemd/systemd-udevd"),
                     ("usr/bin/udevadm", "usr/bin/udevadm"),
                     ("usr/sbin/mkfs.ext4", "usr/sbin/mkfs.ext4"),
                     ("usr/sbin/blkid", "usr/sbin/blkid")]:
        src = os.path.join(sysroot, rel)
        if os.path.isfile(src):
            stage_binary(root, src, dst)
        else:
            print(f"warning: {rel} not in sysroot — guest init will "
                  "report it missing on serial", file=sys.stderr)
    # udev rules/hwdb for libinput seat assignment.
    for rel in ("usr/lib/udev/rules.d", "lib/udev/rules.d"):
        src = os.path.join(sysroot, rel)
        if os.path.isdir(src):
            dst = os.path.join(root, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copytree(src, dst, symlinks=True)
    hwdb = os.path.join(sysroot, "usr/lib/udev/hwdb.bin")
    if os.path.isfile(hwdb):
        stage_file(root, hwdb, "usr/lib/udev/hwdb.bin")

    # Mesa: dlopen'ed DRI drivers + EGL/GLES (host presenter).
    dri_dirs = [f"usr/lib/{triplet}/dri", "usr/lib/dri"]
    staged_dri = []
    for rel in dri_dirs:
        src = os.path.join(sysroot, rel)
        if os.path.isdir(src):
            for name in sorted(os.listdir(src)):
                if name.endswith("_dri.so"):
                    stage_file(root, os.path.join(src, name),
                               os.path.join(rel, name))
                    # DRI drivers are dlopen'ed; their own library
                    # closure must be staged or EGL display init
                    # fails and Genesis falls back to Pixman.
                    for lib in ldd_closure(os.path.realpath(
                            os.path.join(src, name))):
                        stage_file(root, lib)
                    staged_dri.append(name)
    if not any("kms_swrast" in n or "swrast" in n for n in staged_dri):
        print("warning: no swrast/kms_swrast DRI driver staged — host "
              "presenter may fall back to CPU painter", file=sys.stderr)
    for libname in ("libEGL.so.1", "libGLESv2.so.2", "libGL.so.1",
                    "libgbm.so.1"):
        for libdir in (f"usr/lib/{triplet}", f"lib/{triplet}",
                       "usr/lib", "lib"):
            src = os.path.join(sysroot, libdir, libname)
            if os.path.isfile(src) or os.path.islink(src):
                stage_file(root, src, os.path.join(libdir, libname))
                for lib in ldd_closure(os.path.realpath(src)):
                    stage_file(root, lib)
                break

    # GBM backends (dlopen'ed by libgbm: dri_gbm.so for Genesis
    # DRM device creation on virtio-gpu).
    for rel in (f"usr/lib/{triplet}/gbm", "usr/lib/gbm"):
        src = os.path.join(sysroot, rel)
        if os.path.isdir(src):
            for name in sorted(os.listdir(src)):
                if name.endswith(".so"):
                    stage_file(root, os.path.join(src, name),
                               os.path.join(rel, name))
                    for lib in ldd_closure(os.path.realpath(
                            os.path.join(src, name))):
                        stage_file(root, lib)
    # GLVND EGL vendor dispatch: libEGL.so.1 finds Mesa through
    # /usr/share/glvnd/egl_vendor.d/*.json -> libEGL_mesa.so.0.
    # Without it eglGetDisplay fails and Genesis falls back to
    # Pixman (whose scanout never activates on virtio-gpu here).
    for rel in ("usr/share/glvnd/egl_vendor.d", "usr/share/drirc.d"):
        src = os.path.join(sysroot, rel)
        if os.path.isdir(src):
            dst = os.path.join(root, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copytree(src, dst, symlinks=False)
    for libname in ("libEGL_mesa.so.0", "libGLX_mesa.so.0"):
        for libdir in (f"usr/lib/{triplet}", f"lib/{triplet}"):
            src = os.path.join(sysroot, libdir, libname)
            if os.path.exists(src):
                stage_file(root, src, os.path.join(libdir, libname))
                for lib in ldd_closure(os.path.realpath(src)):
                    stage_file(root, lib)
                break
    # Fonts (host painter text) — copy the sysroot font tree if any.
    fonts = os.path.join(sysroot, "usr/share/fonts")
    if os.path.isdir(fonts):
        shutil.copytree(fonts, os.path.join(root, "usr/share/fonts"),
                        symlinks=True)
    # xkb data (Genesis keymaps).
    xkb = os.path.join(sysroot, "usr/share/X11/xkb")
    if os.path.isdir(xkb):
        os.makedirs(os.path.join(root, "usr/share/X11"), exist_ok=True)
        shutil.copytree(xkb, os.path.join(root, "usr/share/X11/xkb"),
                        symlinks=True)

    # Kernel modules, dependency order, decompressed for busybox insmod.
    ordered = resolve_modules(args.modules_dir)
    names = [stage_module(root, args.modules_dir, rel) for rel in ordered]
    with open(os.path.join(root, "lib/modules/modules.txt"), "w") as f:
        f.write("\n".join(names) + "\n")
    manifest["modules"] = names

    # Hard-verify the staged rootfs can exec its binaries: the
    # interpreter and every staged binary must exist in-rootfs.
    for rel in ("usr/local/bin/sevyn-compositor",
                "usr/local/bin/sevyn-rn-host", "usr/local/bin/sevyn",
                "usr/local/bin/sevyn-appd",
                "usr/local/bin/sevyn-loader",
                "usr/share/sevyn/shell/phone.hbc",
                "bin/busybox", "init"):
        if not os.path.isfile(os.path.join(root, rel)):
            raise SystemExit(f"guest rootfs missing {rel}")
    for app_id in CORE_PRISTINE_IDS:
        rel = f"usr/share/sevyn/pristine/{app_id}.sevyn"
        if not os.path.isfile(os.path.join(root, rel)):
            raise SystemExit(f"guest rootfs missing {rel}")
        for mode in ("light", "dark"):
            icon = f"usr/share/sevyn/shell/icons/{mode}/{app_id}.png"
            if app_id in SHELL_ICON_IDS and \
                    not os.path.isfile(os.path.join(root, icon)):
                raise SystemExit(f"guest rootfs missing {icon}")
    if not any(n.endswith(".pub") for n in os.listdir(
            os.path.join(root, "usr/share/sevyn/trusted-keys"))):
        raise SystemExit("guest rootfs missing trusted keys")
    interp_found = [os.path.join(dp, f) for dp, _dn, fn in os.walk(root)
                    for f in fn if f.startswith("ld-linux")]
    print(f"guest rootfs interpreters: "
          f"{[os.path.relpath(i, root) for i in interp_found]}")
    if not interp_found:
        raise SystemExit("guest rootfs has no ELF interpreter staged")
    shutil.copy2(args.kernel, os.path.join(args.out, "Image"))
    initramfs = os.path.join(args.out, "initramfs.cpio.gz")
    write_cpio_gz(root, initramfs)
    manifest["initramfsBytes"] = os.path.getsize(initramfs)
    manifest["kernelBytes"] = os.path.getsize(os.path.join(args.out, "Image"))
    with open(os.path.join(args.out, "guest-manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"guest built: Image {manifest['kernelBytes']} bytes, "
          f"initramfs {manifest['initramfsBytes']} bytes, "
          f"{len(names)} modules")
    return 0


if __name__ == "__main__":
    sys.exit(main())
