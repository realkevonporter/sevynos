#!/bin/busybox sh
# Grow the SevynOS data partition into adjacent unallocated space.
#
# Why: installs before 2027-01-01 capped SEVYN_DATA at 8192 MiB
# even on a whole-disk install, stranding the rest of the drive
# unallocated (GF65 Monitor: "5.9 GB of 8.4 GB" on a full disk).
# The installer no longer caps; this heals existing installs at
# boot, before /data is mounted.
#
# Safety rules — every one must hold or nothing changes:
#   - the device is a GPT partition (has /sys partition file),
#   - unallocated space directly follows it (next partition start
#     or the GPT last-usable sector is beyond its end),
#   - the gain is at least 64 MiB,
#   - partition number, start, type GUID, unique GUID (PARTUUID
#     pin!) and name are preserved in one sgdisk invocation,
#   - any failure leaves the old partition/filesystem mountable
#     and boot continues loud, never blocked.
# Env overrides exist for the host test (test-grow-data.py):
#   SEVYN_SYS_BLOCK, SEVYN_SGDISK, SEVYN_RESIZE2FS, SEVYN_GROW_DRY_RUN
set -u
DEV=${1:-}
[ -n "$DEV" ] || exit 0
SYS=${SEVYN_SYS_BLOCK:-/sys/class/block}
SGDISK=${SEVYN_SGDISK:-/usr/sbin/sgdisk}
RESIZE2FS=${SEVYN_RESIZE2FS:-/usr/sbin/resize2fs}
BB=${SEVYN_BUSYBOX-/bin/busybox}
bb() { if [ -n "$BB" ]; then "$BB" "$@"; else "$@"; fi; }

# Resolve by-label/by-partuuid symlinks to the real node.
REAL=$(bb readlink -f "$DEV" 2>/dev/null || echo "$DEV")
NAME=${REAL##*/}
[ -f "$SYS/$NAME/partition" ] || exit 0
NUM=$(cat "$SYS/$NAME/partition" 2>/dev/null) || exit 0
START=$(cat "$SYS/$NAME/start" 2>/dev/null) || exit 0
SIZE=$(cat "$SYS/$NAME/size" 2>/dev/null) || exit 0
PARENT=$(bb basename "$(bb readlink -f "$SYS/$NAME/.." 2>/dev/null)" 2>/dev/null)
[ -n "$PARENT" ] && [ -f "$SYS/$PARENT/size" ] || exit 0
DISK_SIZE=$(cat "$SYS/$PARENT/size" 2>/dev/null) || exit 0
case "$NUM$START$SIZE$DISK_SIZE" in *[!0-9]*) exit 0;; esac
END=$((START + SIZE - 1))

# Limit: next partition's start, else GPT last usable (backup
# header + entries = 33 sectors; keep 34 for alignment slack).
LIMIT=$((DISK_SIZE - 34))
for p in "$SYS/$PARENT"/*/partition; do
  [ -f "$p" ] || continue
  pdir=${p%/partition}
  [ "${pdir##*/}" = "$NAME" ] && continue
  pstart=$(cat "$pdir/start" 2>/dev/null) || continue
  case "$pstart" in *[!0-9]*|"") continue;; esac
  if [ "$pstart" -gt "$END" ] && [ $((pstart - 1)) -lt "$LIMIT" ]; then
    LIMIT=$((pstart - 1))
  fi
done
# Align the new end down to a MiB boundary (2048 x 512B sectors).
NEW_END=$(( (LIMIT + 1) / 2048 * 2048 - 1 ))
GAIN=$((NEW_END - END))

DISK_DEV=/dev/$PARENT
INFO=$("$SGDISK" -i "$NUM" "$DISK_DEV" 2>/dev/null) || exit 0
TYPE=$(echo "$INFO" | bb sed -n 's/^Partition GUID code: \([0-9A-Fa-f-]*\).*/\1/p')
UUID=$(echo "$INFO" | bb sed -n 's/^Partition unique GUID: \([0-9A-Fa-f-]*\).*/\1/p')
PNAME=$(echo "$INFO" | bb sed -n "s/^Partition name: '\(.*\)'/\1/p")
[ -n "$TYPE" ] && [ -n "$UUID" ] || exit 0
[ -n "$PNAME" ] || PNAME=SEVYN_DATA

if [ -n "${SEVYN_GROW_DRY_RUN:-}" ]; then
  echo "grow-plan: disk=$DISK_DEV num=$NUM start=$START end=$NEW_END gain-sectors=$GAIN type=$TYPE uuid=$UUID name=$PNAME"
  exit 0
fi
if [ "$GAIN" -ge 131072 ]; then
echo "init: growing data partition $REAL by $((GAIN / 2048)) MiB into unallocated space (end $END -> $NEW_END)"
if ! "$SGDISK" --delete="$NUM" \
      --new="$NUM:$START:$NEW_END" \
      --typecode="$NUM:$TYPE" \
      --partition-guid="$NUM:$UUID" \
      --change-name="$NUM:$PNAME" \
      "$DISK_DEV" >/dev/null 2>&1; then
  echo "ERROR init: data partition grow failed (sgdisk) - continuing at old size"
  exit 0
fi
# Kernel may need a nudge to re-read the resized partition.
echo 1 > "$SYS/$PARENT/device/rescan" 2>/dev/null || true
sleep 1
fi
# resize2fs runs even when the partition already grew on an
# earlier boot but the filesystem did not (power loss between):
# on an already-full filesystem it is a fast no-op.
if [ -x "$RESIZE2FS" ]; then
  if "$RESIZE2FS" "$REAL" >/dev/null 2>&1; then
    echo "init: data filesystem grown to fill the drive"
  else
    echo "ERROR init: resize2fs failed - filesystem keeps old size, partition already grown (next boot retries)"
  fi
else
  echo "ERROR init: resize2fs missing - partition grown, filesystem not (next boot retries)"
fi
exit 0
