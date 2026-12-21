#!/usr/bin/env python3
"""SevynOS ARM A4 — OnePlus 6T Android boot image v2 builder/verifier.

Pure-python mkbootimg-v2 equivalent: header (magic ANDROID!, kernel/
ramdisk/second/recovery_dtbo/dtb sizes+addrs, page size, header
version 2, cmdline, id sha1, header size 1660) + page-aligned
kernel, ramdisk, dtb. CI builds with synthetic payloads and verifies
header/DTB/init contents; real kernel/DTB/initramfs drop in via args.
First device test is `fastboot boot` (RAM only) — no flashing here.
"""
import argparse, hashlib, json, struct, sys

MAGIC = b"ANDROID!"
HEADER_SIZE = 1660
PAGE = 4096
CMDLINE = "console=tty0 root=/dev/disk/by-partlabel/system_a sevyn.slot=a sevyn.shell=phone"
DTB_MAGIC = b"\xd0\x0d\xfe\xed"

def pad(data, page=PAGE):
    return data + b"\x00" * ((page - len(data) % page) % page)

def build(kernel, ramdisk, dtb, cmdline=CMDLINE):
    if not dtb.startswith(DTB_MAGIC):
        raise ValueError("dtb missing FDT magic")
    img_id = hashlib.sha1(kernel + ramdisk + dtb).digest() + b"\x00" * 12
    header = struct.pack(
        "<8s10I16s512s32s1024sIQIIQ",
        MAGIC, len(kernel), 0x8000, len(ramdisk), 0x1000000,
        0, 0, 0x100, PAGE, 2, 0, b"sevynos",
        cmdline.encode(), img_id, b"", 0, 0, HEADER_SIZE,
        len(dtb), 0x1f00000)
    assert len(header) == HEADER_SIZE, len(header)
    return pad(header) + pad(kernel) + pad(ramdisk) + pad(dtb)

def verify(data):
    if not data.startswith(MAGIC):
        return {"ok": False, "reason": "bad magic"}
    f = struct.unpack("<8s10I16s512s32s1024sIQIIQ", data[:HEADER_SIZE])
    (_m, ksz, _ka, rsz, _ra, _ssz, _sa, _tags, page, hver, _osv,
     _name, cmdline, _id, _extra, _rdsz, _rda, hsz, dsz, _da) = f
    if hver != 2 or page != PAGE or hsz != HEADER_SIZE:
        return {"ok": False, "reason": f"header v{hver} page {page} hsz {hsz}"}
    off = page
    kernel = data[off:off+ksz]; off += len(pad(kernel))
    ramdisk = data[off:off+rsz]; off += len(pad(ramdisk))
    dtb = data[off:off+dsz]
    if not dtb.startswith(DTB_MAGIC):
        return {"ok": False, "reason": "dtb magic missing at offset"}
    return {"ok": True, "headerVersion": hver, "pageSize": page,
            "kernelBytes": ksz, "ramdiskBytes": rsz, "dtbBytes": dsz,
            "cmdline": cmdline.split(b"\x00")[0].decode(),
            "initMarker": b"sevyn.shell=phone" in ramdisk or b"sevyn" in ramdisk,
            "testFirst": "fastboot boot boot.img  # RAM only, writes nothing",
            "hardwareProven": False}

def synthetic():
    kernel = b"SEVYNOS-ARM64-KERNEL-SYNTHETIC" + b"\x00" * 8192
    ramdisk = b"SEVYNOS-INITRAMFS sevyn.shell=phone lock/home" + b"\x00" * 4096
    dtb = DTB_MAGIC + b"sdm845-oneplus-fajita" + b"\x00" * 1024
    return kernel, ramdisk, dtb

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kernel"); ap.add_argument("--ramdisk"); ap.add_argument("--dtb")
    ap.add_argument("--out", default="boot.img"); ap.add_argument("--verify")
    a = ap.parse_args()
    if a.verify:
        r = verify(open(a.verify, "rb").read()); print(json.dumps(r, indent=2))
        return 0 if r["ok"] else 1
    if a.kernel and a.ramdisk and a.dtb:
        k, r_, d = (open(p, "rb").read() for p in (a.kernel, a.ramdisk, a.dtb))
    else:
        k, r_, d = synthetic()
        print("synthetic payloads (CI proof; real kernel/DTB/initramfs via args)", file=sys.stderr)
    img = build(k, r_, d)
    open(a.out, "wb").write(img)
    print(json.dumps(verify(img), indent=2))
    return 0

if __name__ == "__main__":
    sys.exit(main())
