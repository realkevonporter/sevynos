#!/usr/bin/env python3
"""SevynOS ARM A3 — OnePlus 6T boot image plan (design, no flashing).

Prints/validates the Android boot image v2 plan: mainline kernel +
initramfs + sdm845-oneplus-fajita.dtb, cmdline selecting the A/B
slot and phone shell. First test is always `fastboot boot` (RAM
only); `fastboot flash` only after stock recovery is in hand.
"""
import argparse, json, sys

PLAN = {
    "device": "OnePlus 6T A6013 (fajita), Snapdragon 845",
    "boot_image_version": 2,
    "kernel": "Image.gz (mainline arm64, kernel.config fragment)",
    "dtb": "sdm845-oneplus-fajita.dtb",
    "initramfs": "sevyn initramfs (A/B rootfs mount, phone shell)",
    "cmdline": "console=tty0 root=/dev/disk/by-partlabel/system_a "
               "sevyn.slot=a sevyn.shell=phone",
    "page_size": 4096,
    "test_first": "fastboot boot boot.img  # RAM only, writes nothing",
    "flash_only_after": [
        "OEM unlocking verified on (Developer options)",
        "stock OxygenOS recovery package downloaded + checksum verified",
        "fastboot boot reaches SevynOS lock/home",
    ],
    "recovery": "fastboot flash stock boot/system, or MSM download tool",
    "hardware_proven": False,
}

def mkbootimg_args(kernel, initramfs, dtb, out):
    return ["mkbootimg", "--header_version", "2",
            "--kernel", kernel, "--ramdisk", initramfs, "--dtb", dtb,
            "--pagesize", str(PLAN["page_size"]),
            "--cmdline", PLAN["cmdline"], "-o", out]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kernel", default="Image.gz")
    ap.add_argument("--initramfs", default="initramfs.cpio.gz")
    ap.add_argument("--dtb", default=PLAN["dtb"])
    ap.add_argument("--out", default="boot.img")
    args = ap.parse_args()
    print(json.dumps({"plan": PLAN,
                      "mkbootimg": mkbootimg_args(args.kernel, args.initramfs,
                                                   args.dtb, args.out)},
                     indent=2))
    return 0

if __name__ == "__main__":
    sys.exit(main())
