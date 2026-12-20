#!/bin/sh
# Build the BCM4360 (MacBook Air 2013-2017, 14e4:43a0 family) relink kit.
#
# Why a kit instead of a .ko: the only driver that works on SevynOS's
# 6.8 kernel is xZinio/bcm4360's hybrid build, which links Broadcom's
# proprietary 2015 core (wlc_hybrid.o_shipped). That core may not be
# redistributed in the SevynOS image. So CI builds the module once,
# then ships ONLY the open-code objects:
#
#   bcm4360-c.o    open C objects, objtool-processed (GPL-2.0)
#   bcm4360.mod.o  modpost output (vermagic/aliases/deps for this kernel)
#   mkhybrid.sh    upstream symbol transform (GPL-2.0)
#   takeover.txt   upstream takeover list (GPL-2.0)
#   LICENSE        upstream GPL-2.0 license text
#   VERSION        driver version + pinned commit + kernel version
#
# On the user's machine `sevyn net wifi firmware install` downloads
# Broadcom's own tarball (pinned SHA-256, verified before use),
# extracts wlc_hybrid.o_shipped, runs mkhybrid + `ld -r` with the
# staged binutils, and insmods the result. Broadcom code never enters
# the image or this repo; it is fetched by the device owner from
# Broadcom (or the Internet Archive mirror) at install time — the
# same pattern as the BCM4331 b43 firmware assistant.
#
# The fully-open bcm4360_open driver needs kernel >= 6.17; SevynOS
# ships 6.8, so the hybrid relink is the scoped fallback. When the
# kernel track reaches >= 6.17 this kit should be replaced by a
# directly-staged bcm4360_open.ko + on-device firmware cut.
#
# Usage: build-bcm4360-kit.sh <kernel-version> <output-dir>
# Requires: curl, tar, sha256sum, make, gcc, binutils, and the exact
# kernel headers at /lib/modules/<kernel-version>/build.
set -eu

KVER=${1:?usage: build-bcm4360-kit.sh <kernel-version> <output-dir>}
OUT=${2:?usage: build-bcm4360-kit.sh <kernel-version> <output-dir>}
KDIR=${KDIR:-/lib/modules/$KVER/build}

# Pinned upstream driver (GPL-2.0), tested by its author on
# MacBookAir7,2. Bump commit + tarball hash together, never one alone.
DRIVER_COMMIT=f7a1af6e4642a527ab228626bc2681789784896b
DRIVER_TARBALL_SHA256=918f7a4ffc8ff0fe24832b010069489ce6ba0a2a2ae43f37f3f65952a7b2d4a2
DRIVER_URL=https://codeload.github.com/xZinio/bcm4360/tar.gz/$DRIVER_COMMIT

# Broadcom's linux_sta release. CI downloads it only to link-check the
# module; the core object is deleted with the build tree and is never
# copied into $OUT. The device re-downloads the same pinned tarball.
BLOB_TARBALL_SHA256=5f79774d5beec8f7636b59c0fb07a03108eef1e3fd3245638b20858c714144be
BLOB_OBJECT_SHA256=352a6e349f74c69b78e76f68c63752c99b8f6b22dc942af531b754211d7f4743
BLOB_URLS="https://docs.broadcom.com/docs-and-downloads/docs/linux_sta/hybrid-v35_64-nodebug-pcoem-6_30_223_271.tar.gz https://web.archive.org/web/20240000000000id_/https://docs.broadcom.com/docs-and-downloads/docs/linux_sta/hybrid-v35_64-nodebug-pcoem-6_30_223_271.tar.gz"

[ -d "$KDIR" ] || { echo "error: kernel headers missing at $KDIR (install linux-headers-$KVER)" >&2; exit 1; }

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT INT TERM

fetch_verified() {
  # fetch_verified <sha256> <dest> <url...>
  want=$1; dest=$2; shift 2
  for url in "$@"; do
    echo "bcm4360-kit: fetching $url"
    if curl -fsSL --retry 3 -o "$dest" "$url"; then
      got=$(sha256sum "$dest" | awk '{print $1}')
      if [ "$got" = "$want" ]; then
        echo "bcm4360-kit: sha256 verified $dest"
        return 0
      fi
      echo "bcm4360-kit: sha256 mismatch for $url (got $got, want $want)" >&2
    fi
  done
  echo "error: could not fetch a checksum-verified copy of $dest" >&2
  return 1
}

fetch_verified "$DRIVER_TARBALL_SHA256" "$WORK/driver.tar.gz" "$DRIVER_URL"
mkdir -p "$WORK/src"
tar -xzf "$WORK/driver.tar.gz" -C "$WORK/src" --strip-components=1

fetch_verified "$BLOB_TARBALL_SHA256" "$WORK/blob.tar.gz" $BLOB_URLS
mkdir -p "$WORK/blob" "$WORK/src/lib"
tar -xzf "$WORK/blob.tar.gz" -C "$WORK/blob"
blob_obj=$(find "$WORK/blob" -name 'wlc_hybrid.o_shipped' -o -name 'wlc_hybrid.o_amd64' | head -n 1)
[ -n "$blob_obj" ] || { echo "error: wlc_hybrid object not found in Broadcom tarball" >&2; exit 1; }
got=$(sha256sum "$blob_obj" | awk '{print $1}')
[ "$got" = "$BLOB_OBJECT_SHA256" ] || {
  echo "error: wlc_hybrid object sha256 mismatch (got $got, want $BLOB_OBJECT_SHA256)" >&2
  exit 1
}
cp "$blob_obj" "$WORK/src/lib/wlc_hybrid.o_shipped"

echo "bcm4360-kit: building against $KVER"
make -C "$KDIR" M="$WORK/src" modules

# The relink kit is only sound if the open objects were pre-linked
# into bcm4360-c.o (objtool-processed). Without it the device would
# need every C object + objtool. Ubuntu kernels enable CONFIG_OBJTOOL;
# fail loud rather than shipping a kit that cannot relink.
for f in bcm4360-c.o bcm4360.mod.o bcm4360.ko; do
  [ -f "$WORK/src/$f" ] || { echo "error: build did not produce $f" >&2; exit 1; }
done

# Prove the on-device relink reproduces a loadable module shape:
# mkhybrid the core, ld -r with the kit objects, compare vermagic and
# PCI aliases against the CI-built .ko.
NM=nm OBJCOPY=objcopy sh "$WORK/src/scripts/mkhybrid.sh" \
  "$WORK/src/lib/wlc_hybrid.o_shipped" "$WORK/wlc_hybrid_open.o" \
  "$WORK/src/hybrid/takeover.txt"
ld -r -o "$WORK/bcm4360-relinked.ko" \
  "$WORK/src/bcm4360-c.o" "$WORK/wlc_hybrid_open.o" "$WORK/src/bcm4360.mod.o"
for field in vermagic depends; do
  a=$(modinfo -F "$field" "$WORK/src/bcm4360.ko")
  b=$(modinfo -F "$field" "$WORK/bcm4360-relinked.ko")
  [ "$a" = "$b" ] || { echo "error: relinked module $field mismatch ($b != $a)" >&2; exit 1; }
done
for dev in 43A0 43A1 43A2 4360; do
  modinfo -F alias "$WORK/bcm4360-relinked.ko" | grep -qi "pci:v000014E4d0000$dev" || {
    echo "error: relinked module missing PCI alias 14e4:$dev" >&2
    exit 1
  }
done
echo "bcm4360-kit: on-device relink verified (vermagic/depends/aliases match)"

mkdir -p "$OUT"
cp "$WORK/src/bcm4360-c.o" "$OUT/bcm4360-c.o"
cp "$WORK/src/bcm4360.mod.o" "$OUT/bcm4360.mod.o"
# Debug info is dead weight in the initramfs (bcm4360-c.o is ~9 MiB
# raw); the symbol table the on-device relink needs stays.
strip --strip-debug "$OUT/bcm4360-c.o" "$OUT/bcm4360.mod.o"
cp "$WORK/src/scripts/mkhybrid.sh" "$OUT/mkhybrid.sh"
cp "$WORK/src/hybrid/takeover.txt" "$OUT/takeover.txt"
cp "$WORK/src/LICENSE" "$OUT/LICENSE"
chmod 755 "$OUT/mkhybrid.sh"
version=$(sed -n 's/^PACKAGE_VERSION="\(.*\)"$/\1/p' "$WORK/src/dkms.conf")
printf 'driver=xZinio/bcm4360\nversion=%s\ncommit=%s\nkernel=%s\n' \
  "$version" "$DRIVER_COMMIT" "$KVER" >"$OUT/VERSION"
# Hard guarantee: no Broadcom object in the kit.
if find "$OUT" -name '*wlc_hybrid*' | grep -q .; then
  echo "error: Broadcom core leaked into kit output" >&2
  exit 1
fi
echo "bcm4360-kit: staged kit for $KVER (driver $version @ $DRIVER_COMMIT)"
ls -l "$OUT"
