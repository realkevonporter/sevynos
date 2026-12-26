#!/bin/sh
# NVMe-only boot assert for the boot-only initramfs.
#
# Why: the 2026-12-26 GF65 hang shipped because CI only ever booted
# the data disk over virtio (/dev/vda, builtin driver), so a boot
# subset missing nvme-auth — nvme-core's dependency — passed every
# check and hung real NVMe hardware. This boots the exact packed
# boot-initramfs.cpio.gz + vmlinuz with the data disk attached as
# NVMe ONLY (no virtio drive, no /dev/vda fallback to hide behind)
# and asserts boot-init loaded the NVMe modules, resolved the data
# partition on /dev/nvme*, unpacked the real rootfs, and reached
# switch_root. QEMU is killed at the switch_root marker: the full
# desktop boot is genesis-check's job, this is the boot-storage
# proof that must gate every nightly publish.
#
# Usage: sh v2/image/nvme-boot-check.sh [build-dir]
# Env: SEVYN_V2_ACCEL (tcg|kvm, default tcg),
#      SEVYN_NVME_BOOT_TIMEOUT seconds (default 600; TCG rootfs
#      unpack is the slow part).
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-${SEVYN_V2_BUILD_DIR:-$ROOT/image/build}}"
TIMEOUT="${SEVYN_NVME_BOOT_TIMEOUT:-600}"
ACCEL="${SEVYN_V2_ACCEL:-tcg}"
LOG="$OUT/nvme-boot.log"
DISK="$OUT/nvme-data.img"

for f in "$OUT/vmlinuz" "$OUT/boot-initramfs.cpio.gz" \
         "$OUT/rootfs.cpio.zst"; do
  if [ ! -f "$f" ]; then
    echo "error: missing $f — run v2/image/build-genesis-image.sh first" >&2
    exit 1
  fi
done
command -v qemu-system-x86_64 >/dev/null 2>&1 || {
  echo "error: qemu-system-x86_64 not found (install qemu-system-x86)" >&2
  exit 1
}

VERSION="nvme-boot-check"
[ -f "$OUT/os-version" ] && VERSION="$(cat "$OUT/os-version")"
python3 "$ROOT/image/make-data-disk.py" \
  --kernel "$OUT/vmlinuz" \
  --initramfs "$OUT/boot-initramfs.cpio.gz" \
  --rootfs "$OUT/rootfs.cpio.zst" \
  --version "$VERSION" \
  --label SEVYN_DATA \
  --out "$DISK"

: >"$LOG"
# console order mirrors the GRUB entries (tty0 first, ttyS0 last so
# /dev/console is serial here); boot-init dual-writes its banner to
# tty0 for real hardware. The ONLY storage device is the NVMe disk.
qemu-system-x86_64 \
  -machine "q35,accel=$ACCEL" -m 4096 -smp 2 \
  -kernel "$OUT/vmlinuz" -initrd "$OUT/boot-initramfs.cpio.gz" \
  -append "console=tty0 console=ttyS0 sevyn.slot=A" \
  -drive "file=$DISK,format=raw,if=none,id=nvme0" \
  -device nvme,drive=nvme0,serial=sevyn0 \
  -display none -monitor none -serial stdio -no-reboot -nic none \
  >>"$LOG" 2>&1 &
qemu_pid=$!

fail() {
  echo "NVME BOOT FAILED: $1" >&2
  tail -n 60 "$LOG" >&2 || true
  kill "$qemu_pid" 2>/dev/null || true
  wait "$qemu_pid" 2>/dev/null || true
  exit 1
}

deadline=$(( $(date +%s) + TIMEOUT ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  if grep -q "SEVYN BOOT RECOVERY" "$LOG" 2>/dev/null; then
    fail "boot-init dropped to recovery (see $LOG)"
  fi
  if grep -Eq "Unknown symbol|insmod .*nvme.* failed" "$LOG" 2>/dev/null; then
    fail "NVMe module load failed (dependency closure broken)"
  fi
  if grep -q "SEVYN BOOT init: switch_root to full init" "$LOG" 2>/dev/null; then
    grep -q "SEVYN BOOT init: nvme modules present:" "$LOG" \
      || fail "switch_root reached without nvme modules present marker"
    grep -Eq "SEVYN BOOT init: data device /dev/nvme" "$LOG" \
      || fail "data device was not resolved on NVMe"
    if grep -q "data device /dev/vda" "$LOG"; then
      fail "data device fell back to /dev/vda (virtio) — NVMe not proven"
    fi
    kill "$qemu_pid" 2>/dev/null || true
    wait "$qemu_pid" 2>/dev/null || true
    rm -f "$DISK"
    echo "NVME BOOT OK — boot-init loaded NVMe modules, mounted the"
    echo "data partition from NVMe, unpacked the rootfs, switch_root."
    grep -E "SEVYN BOOT init: (nvme modules|data device|rootfs unpacked)" "$LOG" || true
    exit 0
  fi
  if ! kill -0 "$qemu_pid" 2>/dev/null; then
    fail "QEMU exited before switch_root"
  fi
  sleep 2
done

fail "timed out after ${TIMEOUT}s waiting for switch_root"
