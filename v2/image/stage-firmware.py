#!/usr/bin/env python3
"""Stage firmware into the SevynOS v2 rootfs stage dir.

Usage:
  stage-firmware.py <sysroot> <stage>

Copies the firmware the M7 real-hardware drivers need from the
sysroot's /lib/firmware into the stage at /lib/firmware, decompressing
the sysroot's .zst files with `zstd` so the guest never depends on the
kernel's zstd firmware support.

Required (the build FAILS if any of these is missing — wifi does not
work without its firmware):
  iwlwifi-9000-pu-b0-jf-b0-34.ucode, -38, -46 (Intel Wireless-AC 9560,
  the GF65 Thin 9SD's wifi; the driver tries the highest API version
  first and falls back, so all three are staged).
  nvidia/tu116/ + nvidia/tu117/ (whole directories — a trailing slash
  stages the directory recursively, including symlinked files, so
  either chip is covered; the GF65's HDMI port is wired to the
  NVIDIA dGPU and nouveau needs the signed Falcon firmware to
  initialize on Turing — without it the probe fails and there is no
  second /dev/dri/card* at all).

Optional (warn, do not fail — modesetting works without them, only
GuC submission / HuC media offload / DMC power management are lost):
  i915/kbl_guc_70.1.1.bin, i915/kbl_huc_4.0.0.bin,
  i915/kbl_dmc_ver1_04.bin (Intel UHD 630, Coffee Lake).

Why this exists: the M6 image ships zero firmware (QEMU's virtio
devices need none). On bare metal the drivers are dead weight without
their firmware — iwlwifi in particular refuses to start the radio.
"""
import os
import subprocess
import sys

REQUIRED = [
    "iwlwifi-9000-pu-b0-jf-b0-34.ucode",
    "iwlwifi-9000-pu-b0-jf-b0-38.ucode",
    "iwlwifi-9000-pu-b0-jf-b0-46.ucode",
    # Whole directories (trailing slash): the NVIDIA dGPU firmware
    # nouveau needs on Turing (see docstring). Both chips are staged
    # so the image works on either TU116 or TU117 GF65.
    "nvidia/tu116/",
    "nvidia/tu117/",
    # Intel Bluetooth firmware for the GF65's Wireless-AC 9560 combo
    # chip (btintel loads the .sfi patch + .ddc config; without them
    # the adapter never comes up and `sevyn bt status` reports no
    # controller). Same linux-firmware package as the iwlwifi ucode.
    "intel/ibt-17-16-1.sfi",
    "intel/ibt-17-16-1.ddc",
]

OPTIONAL = [
    "i915/kbl_guc_70.1.1.bin",
    "i915/kbl_huc_4.0.0.bin",
    "i915/kbl_dmc_ver1_04.bin",
]


def find_firmware(fwroot, rel):
    """Locate <rel> under fwroot, preferring the plain file, else .zst."""
    plain = os.path.join(fwroot, rel)
    if os.path.isfile(plain):
        return plain, False
    zst = plain + ".zst"
    if os.path.isfile(zst):
        return zst, True
    return None, False


def stage_one(fwroot, stage, rel):
    src, compressed = find_firmware(fwroot, rel)
    if src is None:
        return False
    dest = os.path.join(stage, "lib", "firmware", rel)
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    if compressed:
        r = subprocess.run(["zstd", "-d", "-f", "-q", src, "-o", dest])
        if r.returncode != 0:
            print(f"error: zstd failed for {src}", file=sys.stderr)
            sys.exit(1)
    else:
        import shutil
        shutil.copy2(src, dest)
    print(f"  staged {rel}")
    return True


def stage_dir(fwroot, stage, reldir):
    """Stage every file under <reldir>/ (recursive), following
    directory symlinks so nvidia/tu117/gsp -> ../tu116/gsp is staged
    at the tu117 path the driver requests. Symlinked files are staged
    by content (a .zst target is decompressed to the requested path).
    Returns the number of files staged, None if the directory does
    not exist, or -1 on a staging error."""
    srcdir = os.path.join(fwroot, reldir)
    if not os.path.isdir(srcdir):
        return None
    seen = set()
    staged = 0
    for root, dirs, files in os.walk(srcdir, followlinks=True):
        # Guard against symlink cycles: never descend twice into the
        # same real directory.
        real = os.path.realpath(root)
        if real in seen:
            dirs[:] = []
            continue
        seen.add(real)
        for name in sorted(files):
            rel = os.path.relpath(os.path.join(root, name), fwroot)
            if rel.endswith(".zst"):
                rel = rel[:-4]
            if stage_one(fwroot, stage, rel):
                staged += 1
            else:
                print(f"error: could not stage {rel}", file=sys.stderr)
                return -1
    return staged


def main():
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    sysroot = os.path.abspath(sys.argv[1])
    stage = os.path.abspath(sys.argv[2])
    fwroot = os.path.join(sysroot, "lib", "firmware")
    if not os.path.isdir(fwroot):
        print(f"error: no firmware tree at {fwroot}", file=sys.stderr)
        return 1

    missing = []
    print("staging required firmware:")
    for rel in REQUIRED:
        if rel.endswith("/"):
            # Whole directory: stage every file under it.
            n = stage_dir(fwroot, stage, rel)
            if n is None or n <= 0:
                missing.append(rel)
            else:
                print(f"  staged {n} files under {rel}")
        elif not stage_one(fwroot, stage, rel):
            missing.append(rel)
    if missing:
        for rel in missing:
            print(f"error: required firmware {rel} not found under {fwroot}",
                  file=sys.stderr)
        return 1

    print("staging optional firmware:")
    for rel in OPTIONAL:
        if not stage_one(fwroot, stage, rel):
            print(f"warning: optional firmware {rel} not found, skipping",
                  file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
