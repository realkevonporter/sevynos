#!/usr/bin/env python3
"""Stage firmware into the SevynOS v2 rootfs stage dir.

Usage:
  stage-firmware.py <sysroot> <stage> [--curated]

With --curated (the Genesis/nightly image only), also stage the
curated multi-vendor driver firmware in CURATED below: the common
Wi-Fi/Bluetooth/GPU/audio families a generic laptop might carry,
sized to fit the ESP budget guard's headroom (full linux-firmware
is ~670 MB and cannot ship). Mac entries (2026-12-14): b43/
b43legacy firmware and the BCM20702 Bluetooth .hcd are NOT in
linux-firmware and may not be redistributed (Broadcom/Apple
extracted) — they stage only if the build sysroot already has
them, and warn otherwise; the drivers ship either way. Curated
entries are OPTIONAL — a
pattern that matches nothing warns and the build continues, so a
linux-firmware rename degrades one driver family instead of
breaking the nightly. The GF65 REQUIRED set above stays required.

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
import glob
import os
import re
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

# Curated multi-vendor firmware (--curated only). Entry kinds:
#   ("dir", rel)            stage a whole directory recursively
#   ("all", pattern)        stage every glob match (files only)
#   ("iwl", family, cap)    stage the highest iwlwifi-<family>-<api>
#                           .ucode with api <= cap. The cap matters:
#                           the driver tries API versions descending
#                           from the highest IT knows, so staging only
#                           a newer-than-kernel ucode leaves the radio
#                           dead. Caps are the 6.8 kernel's maxima.
#   ("i915", gen)           stage one GuC/HuC/DMC per generation:
#                           the unversioned name when present, else
#                           the highest versioned file. (GSC blobs
#                           skipped — HuC-via-GSC is optional.)
# Sized 2026-12-14 against linux-firmware on the KVM box: the whole
# curated set is ~24 MiB compressed, inside the ESP guard headroom
# alongside the expanded module list. Known honest limits: BCM4360
# (2013-15 MacBook Wi-Fi) firmware is not in linux-firmware at all
# (Apple-extracted only), ath11k WCN6855 and rtw89 8922 (Wi-Fi 7)
# are skipped for size, amdgpu covers APUs + Steam Deck, not every
# discrete card. Long tail = future firmware packs, not base image.
CURATED = [
    # Intel Wi-Fi generations beyond the GF65's 9560.
    ("iwl", "7265D", 29),
    ("iwl", "8000C", 34),
    ("iwl", "8265", 36),
    ("iwl", "9260-th-b0-jf-b0", 46),
    ("iwl", "Qu-b0-jf-b0", 77),   # AX200
    ("iwl", "Qu-b0-hr-b0", 77),   # AX201
    ("iwl", "cc-a0", 77),         # AX200/201 variant
    ("iwl", "ty-a0-gf-a0", 83),   # AX210
    ("iwl", "so-a0-gf-a0", 83),   # AX211
    ("iwl", "so-a0-hr-b0", 83),   # AX411
    ("iwl", "ma-b0-gf4-a0", 83),  # BE200
    # Qualcomm/Atheros Wi-Fi (ath9k needs no firmware).
    ("dir", "ath10k/QCA6174"),
    ("dir", "ath10k/QCA9377"),
    ("dir", "ath10k/QCA988X"),
    ("dir", "ath11k/QCA6390"),
    # Realtek Wi-Fi.
    ("dir", "rtw88"),
    ("all", "rtw89/rtw8851b_*"),
    ("all", "rtw89/rtw8852a_*"),
    ("all", "rtw89/rtw8852b_*"),
    ("all", "rtw89/rtw8852bt_*"),
    ("all", "rtw89/rtw8852c_*"),
    # Broadcom Wi-Fi (PCIe laptop chips + common SDIO).
    ("all", "brcm/brcmfmac4350-pcie*"),
    ("all", "brcm/brcmfmac4356-pcie.bin*"),
    ("all", "brcm/brcmfmac4356-pcie.clm_blob*"),
    ("all", "brcm/brcmfmac43570-pcie*"),
    ("all", "brcm/brcmfmac4358-pcie*"),
    ("all", "brcm/brcmfmac43602-pcie.bin*"),
    ("all", "brcm/brcmfmac4366b-pcie*"),
    ("all", "brcm/brcmfmac4366c-pcie*"),
    ("all", "brcm/brcmfmac4371-pcie*"),
    ("all", "brcm/brcmfmac43455-sdio.bin*"),
    ("all", "brcm/brcmfmac43455-sdio.clm_blob*"),
    # MediaTek Wi-Fi + Bluetooth (MT7921/7922/7925).
    ("all", "mediatek/WIFI_MT7961*"),
    ("all", "mediatek/WIFI_RAM_CODE_MT7961*"),
    ("all", "mediatek/BT_RAM_CODE_MT7961*"),
    ("all", "mediatek/WIFI_MT7922*"),
    ("all", "mediatek/WIFI_RAM_CODE_MT7922*"),
    ("all", "mediatek/BT_RAM_CODE_MT7922*"),
    ("dir", "mediatek/mt7925"),
    # Bluetooth firmware: Intel generations, Realtek, Qualcomm.
    ("all", "intel/ibt-11-5.*"),
    ("all", "intel/ibt-12-16.*"),
    ("all", "intel/ibt-0040-0041.*"),
    ("all", "intel/ibt-0093-0041.*"),
    ("all", "intel/ibt-00a0-0041-pci.*"),
    ("all", "intel/ibt-0180-0041.*"),
    ("dir", "rtl_bt"),
    ("all", "qca/*"),
    # Intel GPU GuC/HuC/DMC beyond Kaby Lake.
    ("i915", "skl"),
    ("i915", "bxt"),
    ("i915", "glk"),
    ("i915", "icl"),
    ("i915", "tgl"),
    ("i915", "adlp"),
    ("i915", "mtl"),
    # AMD APU GPU firmware (renoir=4000, green_sardine=5000,
    # yellow_carp=6000, vangogh=Steam Deck).
    ("all", "amdgpu/raven_*"),
    ("all", "amdgpu/picasso_*"),
    ("all", "amdgpu/renoir_*"),
    ("all", "amdgpu/green_sardine_*"),
    ("all", "amdgpu/yellow_carp_*"),
    ("all", "amdgpu/vangogh_*"),
    # Intel SOF audio DSP (most 2019+ Intel laptops).
    ("all", "intel/sof/sof-apl.ri*"),
    ("all", "intel/sof/sof-cnl.ri*"),
    ("all", "intel/sof/sof-icl.ri*"),
    ("all", "intel/sof/sof-jsl.ri*"),
    ("all", "intel/sof/sof-ehl.ri*"),
    ("all", "intel/sof/sof-tgl.ri*"),
    ("dir", "intel/sof-ipc4/mtl"),
    ("all", "intel/sof-tplg/sof-hda-generic*.tplg*"),
    ("all", "intel/sof-tplg/sof-tgl-*.tplg*"),
    ("all", "intel/sof-ipc4-tplg/sof-mtl*.tplg*"),
    ("all", "intel/sof-tplg/sof-icl*.tplg*"),
    ("all", "intel/sof-tplg/sof-cnl*.tplg*"),
    # Realtek wired NIC PHY firmware.
    ("dir", "rtl_nic"),
    # --- Mac support (2026-12-14, mid-2012 15" MacBook Pro) ---
    # b43/b43legacy Wi-Fi firmware (BCM4331 and older): NOT in
    # linux-firmware, Broadcom-proprietary, extracted via
    # b43-fwcutter; distros may not redistribute it. Stages only
    # if the build sysroot already carries an extracted copy;
    # warns (never fails) otherwise. Driver ships regardless.
    ("dir", "b43"),
    ("dir", "b43legacy"),
    # Broadcom Bluetooth patch files (BCM20702 in the 2012 MBP):
    # Apple/Windows-extracted .hcd, not in linux-firmware for
    # Apple IDs; stage any that the sysroot does carry.
    ("all", "brcm/BCM20702*.hcd*"),
    ("all", "brcm/BCM20703*.hcd*"),
    ("all", "brcm/BCM43142*.hcd*"),
    # Retina MacBookPro10,1/11,x Wi-Fi: 10,1 is BCM4331 (b43
    # above); 11,x is BCM4360 (2013-14) / BCM43602 (2015).
    # BCM4360/4352 firmware is Apple-extracted and usually
    # absent; stage if present. BCM43602 firmware IS in
    # linux-firmware (bin + ap.bin staged by the curated entry
    # above; clm_blob here, warn-not-fail if the sysroot lacks
    # it). No proprietary wl anywhere.
    ("all", "brcm/brcmfmac4360-pcie*"),
    ("all", "brcm/brcmfmac4352-pcie*"),
    ("all", "brcm/brcmfmac43602-pcie.clm_blob*"),
    # 2015 Retina 15" (MacBookPro11,5) R9 M370X = amdgpu Tonga.
    # ~0.5 MiB compressed; amdgpu module already staged.
    ("all", "amdgpu/tonga_*"),
    # tg3 wired ethernet (Unibody BCM57765) TSO firmware.
    ("dir", "tg3"),
    # nouveau Kepler (GT 650M = GK107/NVE7) firmware.
    ("all", "nouveau/nve7_*"),
    # radeon firmware for 2011-13 AMD-GPU Macs (BARTS/TURKS =
    # 2011 MBP, TAHITI/PITCAIRN/VERDE = 2012-13 iMac/Mac Pro).
    ("all", "radeon/BARTS_*"),
    ("all", "radeon/TURKS_*"),
    ("all", "radeon/TAHITI_*"),
    ("all", "radeon/PITCAIRN_*"),
    ("all", "radeon/VERDE_*"),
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


def rel_of(fwroot, path):
    rel = os.path.relpath(path, fwroot)
    if rel.endswith(".zst"):
        rel = rel[:-4]
    return rel


def stage_curated(fwroot, stage):
    """Stage CURATED entries; warn (never fail) on no match."""
    staged = 0
    for entry in CURATED:
        kind = entry[0]
        if kind == "dir":
            n = stage_dir(fwroot, stage, entry[1])
            if n is None or n <= 0:
                print(f"warning: curated dir {entry[1]} not found, skipping",
                      file=sys.stderr)
            else:
                staged += n
        elif kind == "all":
            matches = [p for p in sorted(glob.glob(os.path.join(fwroot, entry[1])))
                       if os.path.isfile(p)]
            if not matches:
                print(f"warning: curated pattern {entry[1]} matched nothing, "
                      "skipping", file=sys.stderr)
            for p in matches:
                if stage_one(fwroot, stage, rel_of(fwroot, p)):
                    staged += 1
        elif kind == "iwl":
            family, cap = entry[1], entry[2]
            best = None
            for p in glob.glob(os.path.join(
                    fwroot, f"iwlwifi-{family}-*.ucode*")):
                m = re.search(r"-(\d+)\.ucode(\.zst)?$", p)
                if m and int(m.group(1)) <= cap:
                    if best is None or int(m.group(1)) > best[0]:
                        best = (int(m.group(1)), p)
            if best is None:
                print(f"warning: curated iwlwifi {family} (api<={cap}) "
                      "not found, skipping", file=sys.stderr)
            elif stage_one(fwroot, stage, rel_of(fwroot, best[1])):
                staged += 1
        elif kind == "i915":
            gen = entry[1]
            for fwtype in ("guc", "huc", "dmc"):
                # Prefer the unversioned name the driver requests;
                # else the highest versioned file for this type.
                plain = os.path.join(fwroot, "i915", f"{gen}_{fwtype}.bin")
                if os.path.isfile(plain) or os.path.isfile(plain + ".zst"):
                    if stage_one(fwroot, stage, f"i915/{gen}_{fwtype}.bin"):
                        staged += 1
                    continue
                cands = []
                for p in glob.glob(os.path.join(
                        fwroot, "i915", f"{gen}_{fwtype}_*.bin*")):
                    base = os.path.basename(rel_of(fwroot, p))
                    m = re.search(r"_(\d+(?:[._]\d+)*)\.bin$", base)
                    if m:
                        ver = tuple(int(x) for x in
                                    re.split(r"[._]", m.group(1)))
                        cands.append((ver, p))
                if not cands:
                    print(f"warning: curated i915 {gen}_{fwtype} not "
                          "found, skipping", file=sys.stderr)
                elif stage_one(fwroot, stage,
                               rel_of(fwroot, max(cands)[1])):
                    staged += 1
        else:
            print(f"warning: unknown curated entry {entry!r}, skipping",
                  file=sys.stderr)
    print(f"staged {staged} curated firmware files")
    return staged


def main():
    args = [a for a in sys.argv[1:] if a != "--curated"]
    curated = "--curated" in sys.argv[1:]
    if len(args) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    sysroot = os.path.abspath(args[0])
    stage = os.path.abspath(args[1])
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

    if curated:
        print("staging curated multi-vendor firmware:")
        stage_curated(fwroot, stage)
    return 0


if __name__ == "__main__":
    sys.exit(main())
