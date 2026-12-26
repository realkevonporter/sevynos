#!/bin/busybox sh
# SevynOS boot-only initramfs init (ESP slice 2, 2026-12-26).
#
# The ESP carries only the kernel + this boot image (<100 MiB hard
# gate in build-genesis-image.sh). The real system rootfs rides the
# data partition as slots/<slot>/rootfs.cpio.zst (A/B, beside the
# slot's vmlinuz + initramfs.cpio.gz). This init:
#   1. mounts proc/sys/dev,
#   2. insmods the storage-module subset (sevyn-boot-modules.txt:
#      NVMe/AHCI/USB/MMC/virtio + ext4 — enough to see the data
#      partition on every supported machine; the full driver set
#      loads again from the real rootfs, insmod of an already-loaded
#      module is a harmless failure the full init already tolerates),
#   3. resolves the data partition with the SAME rules as the full
#      init: sevyn.data=PARTUUID=/device pin first (a pin that does
#      not resolve fails loud, never falls back to by-label — that
#      could unpack another install's rootfs), then /dev/vda (QEMU
#      data disk), then LABEL=SEVYN_DATA via blkid (no udev here, so
#      no /dev/disk/by-label symlink; blkid reads the fs label
#      directly). Live Try/Install entries carry the stick's pin as
#      identity: here it is mounted READ-ONLY only to unpack the
#      rootfs — nothing is written, and the full init still mounts
#      its clean tmpfs /data after switch_root, so a Try session
#      still writes nothing to any disk.
#   4. unpacks slots/<sevyn.slot>/rootfs.cpio.zst into a tmpfs
#      newroot and switch_roots to the full /init, which runs with
#      unchanged semantics (RAM rootfs, /data bind, daemons).
#
# Missing/unreadable rootfs is a loud recovery shell (busybox only —
# the sevyn CLI lives in the rootfs that failed to load, and this
# banner says so), never a fake boot. The GRUB "previous" entry is
# the way back: it boots the good slot's pair + that slot's rootfs.
echo "SEVYN BOOT init: boot-only initramfs (rootfs from data slot)"
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
/bin/busybox mount -t devtmpfs devtmpfs /dev
mkdir -p /run /tmp /newroot /bootdata

boot_recovery() {
  echo "SEVYN BOOT RECOVERY: $1"
  echo "SEVYN BOOT RECOVERY: the system rootfs did not load, so there is no desktop and no sevyn CLI in this shell (busybox only). Reboot and pick 'SevynOS (previous)' in the boot menu to return to the last good slot."
  while true; do
    /bin/busybox setsid /bin/busybox cttyhack /bin/busybox sh
    echo "SEVYN BOOT RECOVERY: shell exited, restarting console"
    sleep 1
  done
}

SLOT=A
DATA_ARG=""
for a in $(cat /proc/cmdline); do
  case "$a" in
    sevyn.slot=*) SLOT=${a#sevyn.slot=} ;;
    sevyn.data=*) DATA_ARG=${a#sevyn.data=} ;;
  esac
done
case "$SLOT" in A|B) ;; *) SLOT=A ;; esac
echo "SEVYN BOOT init: slot=$SLOT data_arg=${DATA_ARG:-none}"

for mod in $(cat "/lib/modules/$(uname -r)/sevyn-boot-modules.txt" 2>/dev/null); do
  /bin/busybox insmod "$mod" 2>/dev/null || echo "SEVYN BOOT init: insmod $mod failed (continuing)"
done
echo "SEVYN BOOT init: storage modules loaded @ $(cut -d' ' -f1 /proc/uptime)s"

DATA_DEV=""
DATA_PIN_FAILED=""
if [ -n "$DATA_ARG" ]; then
  case "$DATA_ARG" in
    PARTUUID=*)
      # Same case rule as the full init: the pin is uppercase
      # (sgdisk), blkid matches the lowercase form.
      _uuid=${DATA_ARG#PARTUUID=}
      _uuid=$(printf '%s' "$_uuid" | /bin/busybox tr 'A-Z' 'a-z')
      _i=0
      while [ -z "$DATA_DEV" ] && [ "$_i" -lt 100 ]; do
        DATA_DEV=$(/usr/sbin/blkid -t "PARTUUID=$_uuid" -o device 2>/dev/null)
        [ -z "$DATA_DEV" ] && sleep 0.1
        _i=$((_i + 1))
      done
      if [ -z "$DATA_DEV" ]; then
        DATA_PIN_FAILED=1
        echo "ERROR SEVYN BOOT init: pinned data partition sevyn.data=$DATA_ARG not found - refusing by-label fallback (another install's rootfs must never be unpacked by mistake)"
      fi
      ;;
    *)
      _i=0
      while [ ! -e "$DATA_ARG" ] && [ "$_i" -lt 100 ]; do
        sleep 0.1
        _i=$((_i + 1))
      done
      if [ -e "$DATA_ARG" ]; then
        DATA_DEV=$DATA_ARG
      else
        DATA_PIN_FAILED=1
        echo "ERROR SEVYN BOOT init: pinned data device sevyn.data=$DATA_ARG not found - refusing by-label fallback"
      fi
      ;;
  esac
fi
if [ -z "$DATA_ARG" ]; then
  _i=0
  while [ -z "$DATA_DEV" ] && [ "$_i" -lt 100 ]; do
    if [ -e /dev/vda ]; then DATA_DEV=/dev/vda; break; fi
    DATA_DEV=$(/usr/sbin/blkid -t "LABEL=SEVYN_DATA" -o device 2>/dev/null)
    [ -z "$DATA_DEV" ] && sleep 0.1
    _i=$((_i + 1))
  done
fi
echo "SEVYN BOOT init: data device ${DATA_DEV:-none}"
[ -n "$DATA_DEV" ] || boot_recovery "no data partition found (pin failed: ${DATA_PIN_FAILED:-no}) - cannot locate slots/$SLOT/rootfs.cpio.zst"

if ! /bin/busybox mount -t ext4 -o ro "$DATA_DEV" /bootdata 2>/dev/null; then
  boot_recovery "cannot mount data partition $DATA_DEV read-only"
fi
ROOTFS="/bootdata/slots/$SLOT/rootfs.cpio.zst"
if [ ! -f "$ROOTFS" ]; then
  echo "ERROR SEVYN BOOT init: $ROOTFS missing (slot $SLOT has no rootfs - an interrupted update or a pre-slice-2 slot)"
  ls -la /bootdata/slots/ 2>/dev/null || true
  ls -la "/bootdata/slots/$SLOT/" 2>/dev/null || true
  boot_recovery "slots/$SLOT/rootfs.cpio.zst missing on $DATA_DEV"
fi
echo "SEVYN BOOT init: unpacking $ROOTFS ($(cat /proc/uptime | cut -d' ' -f1)s)"
# tmpfs cap 90% of RAM: the unpacked rootfs is ~1.8 GiB raw and
# tmpfs only consumes pages actually written; the cap must not be
# the default 50% or a 4 GiB machine refuses the unpack. If RAM is
# genuinely too small the unpack fails loud below, never partial.
if ! /bin/busybox mount -t tmpfs -o size=90%,mode=0755 tmpfs /newroot; then
  boot_recovery "cannot mount tmpfs newroot"
fi
if ! (cd /newroot && /usr/bin/zstd -dc "$ROOTFS" | /bin/busybox cpio -idm --quiet); then
  boot_recovery "rootfs unpack failed ($ROOTFS corrupt or out of RAM)"
fi
if [ ! -x /newroot/init ]; then
  boot_recovery "unpacked rootfs has no executable /init - refusing to switch_root into it"
fi
VERSION=$(cat /newroot/usr/share/sevyn/os-version 2>/dev/null || echo unknown)
echo "SEVYN BOOT init: rootfs unpacked slot=$SLOT version=$VERSION @ $(cut -d' ' -f1 /proc/uptime)s"
# Release the data partition + its page cache (the ~470 MiB rootfs
# file) before the full init mounts /data its own way.
/bin/busybox umount /bootdata 2>/dev/null || true
echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true
echo "SEVYN BOOT init: switch_root to full init"
exec /bin/busybox switch_root /newroot /init
# switch_root only returns on failure.
boot_recovery "switch_root to the unpacked rootfs failed"
