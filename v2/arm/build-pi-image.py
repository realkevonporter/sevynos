#!/usr/bin/env python3
"""SevynOS ARM A2 — Raspberry Pi 4/5 bootable image builder.

Consumes pi-image-layout.py (FAT32 firmware + A/B rootfs + data),
downloads pinned Pi firmware/kernel/DTBs, stages arm64 Genesis +
RN host + phone bundle when supplied, writes config.txt/cmdline.txt
(init to phone lock/home), and assembles a partitioned .img.
Never writes to a device; output is a regular file only.

Pinned firmware: raspberrypi/firmware commit below (kernel 6.18.68).
Hashes of every staged firmware file are recorded in the image
manifest (sevyn-pi-manifest.json in firmware partition + stdout).
"""
import argparse, hashlib, json, os, shutil, struct, subprocess, sys, urllib.request, uuid, zlib
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from importlib import import_module
layout_mod = import_module("pi-image-layout") if False else None
# pi-image-layout.py has a hyphen; load it explicitly.
import importlib.util
spec = importlib.util.spec_from_file_location("pi_layout", os.path.join(os.path.dirname(os.path.abspath(__file__)), "pi-image-layout.py"))
pi_layout = importlib.util.module_from_spec(spec); spec.loader.exec_module(pi_layout)

FIRMWARE_COMMIT = "65b6a5a78b5b8e9e9f1832ade0bb8749bca72c98"
FIRMWARE_FILES = [
    "boot/start4.elf", "boot/fixup4.dat", "boot/kernel8.img",
    "boot/bcm2711-rpi-4-b.dtb", "boot/bcm2712-rpi-5-b.dtb",
    "boot/overlays/vc4-kms-v3d.dtbo",
]
CONFIG_TXT = """# SevynOS ARM A2 — Pi 4/5
arm_64bit=1
kernel=kernel8.img
dtoverlay=vc4-kms-v3d
disable_overscan=1
"""
CMDLINE = "console=tty1 root=/dev/mmcblk0p2 rootwait rw sevyn.slot=a sevyn.shell=phone init=/usr/lib/sevyn/init\n"

def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""): h.update(chunk)
    return h.hexdigest()

def fetch_firmware(dest, offline):
    hashes = {}
    for rel in FIRMWARE_FILES:
        name = os.path.basename(rel)
        out = os.path.join(dest, name)
        if offline:
            # CI/offline proof: placeholder bytes, honestly labeled.
            with open(out, "wb") as f: f.write(b"SEVYN-OFFLINE-FIRMWARE-PLACEHOLDER " + rel.encode() + b"\n")
        else:
            url = f"https://raw.githubusercontent.com/raspberrypi/firmware/{FIRMWARE_COMMIT}/{rel}"
            urllib.request.urlretrieve(url, out)
        if os.path.getsize(out) == 0: raise SystemExit(f"empty firmware file {rel}")
        hashes[name] = sha256(out)
    return hashes

def stage_rootfs(root, args):
    os.makedirs(os.path.join(root, "usr/lib/sevyn"), exist_ok=True)
    os.makedirs(os.path.join(root, "usr/share/sevyn/shell"), exist_ok=True)
    staged = {}
    for label, src, dst in [
        ("genesis", args.genesis, "usr/lib/sevyn/sevyn-compositor"),
        ("rn-host", args.rn_host, "usr/lib/sevyn/sevyn-rn-host"),
        ("phone-bundle", args.phone_bundle, "usr/share/sevyn/shell/phone.hbc"),
        ("phone-js", args.phone_js, "usr/share/sevyn/shell/phone.js"),
    ]:
        if src:
            if not os.path.isfile(src): raise SystemExit(f"{label} not found: {src}")
            shutil.copy2(src, os.path.join(root, dst)); staged[label] = sha256(src)
    init = os.path.join(root, "usr/lib/sevyn/init")
    with open(init, "w") as f:
        f.write("#!/bin/sh\n# SevynOS Pi init (A2): Genesis + RN host phone shell to lock/home.\n"
                "mount -t proc proc /proc; mount -t sysfs sys /sys; mount -t devtmpfs dev /dev\n"
                "exec /usr/lib/sevyn/sevyn-compositor --shell /usr/share/sevyn/shell/phone.hbc\n")
    os.chmod(init, 0o755)
    return staged

def make_fs(kind, size, srcdir, out):
    with open(out, "wb") as f: f.truncate(size)
    if kind == "fat32":
        subprocess.run(["mkfs.vfat", "-F", "32", "-n", "SEVYNBOOT", out], check=True, capture_output=True)
        for name in sorted(os.listdir(srcdir)):
            subprocess.run(["mcopy", "-i", out, os.path.join(srcdir, name), "::" + name], check=True)
    else:
        subprocess.run(["mkfs.ext4", "-q", "-F", "-d", srcdir, out], check=True)

def write_gpt(img, parts, disk_bytes):
    # Protective MBR + GPT header/entries (512-byte sectors).
    sector = 512; entries = 128; entry_size = 128
    type_guids = {"fat32": uuid.UUID("C12A7328-F81F-11D2-BA4B-00A0C93EC93B"),
                  "ext4": uuid.UUID("0FC63DAF-8483-4772-8E79-3D69D8477DE4")}
    entry_bytes = bytearray(entries * entry_size)
    for i, p in enumerate(parts):
        off = i * entry_size
        entry_bytes[off:off+16] = type_guids[p["fs"]].bytes_le
        entry_bytes[off+16:off+32] = uuid.uuid5(uuid.NAMESPACE_URL, "sevynos-pi-" + p["name"]).bytes_le
        struct.pack_into("<QQQ", entry_bytes, off+32, p["start"]//sector, (p["end"]//sector)-1, 0)
        name = p["name"].encode("utf-16-le")[:72]
        entry_bytes[off+56:off+56+len(name)] = name
    entries_crc = zlib.crc32(bytes(entry_bytes)) & 0xffffffff
    total_sectors = disk_bytes // sector
    def header(current_lba, backup_lba, entries_lba):
        h = bytearray(sector)
        h[0:8] = b"EFI PART"; struct.pack_into("<I", h, 8, 0x00010000)
        struct.pack_into("<I", h, 12, 92)
        struct.pack_into("<QQQQ", h, 24, current_lba, backup_lba, 34, total_sectors-34)
        h[56:72] = uuid.uuid5(uuid.NAMESPACE_URL, "sevynos-pi-disk").bytes_le
        struct.pack_into("<QIII", h, 72, entries_lba, entries, entry_size, entries_crc)
        struct.pack_into("<I", h, 16, zlib.crc32(bytes(h[:92])) & 0xffffffff)
        return bytes(h)
    with open(img, "r+b") as f:
        mbr = bytearray(sector); mbr[446+4] = 0xEE
        struct.pack_into("<I", mbr, 446+8, 1); struct.pack_into("<I", mbr, 446+12, min(total_sectors-1, 0xffffffff))
        mbr[510:512] = b"\x55\xaa"; f.seek(0); f.write(mbr)
        f.seek(sector); f.write(header(1, total_sectors-1, 2))
        f.seek(2*sector); f.write(entry_bytes)
        f.seek((total_sectors-33)*sector); f.write(entry_bytes)
        f.seek((total_sectors-1)*sector); f.write(header(total_sectors-1, 1, total_sectors-33))

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", required=True)
    ap.add_argument("--disk-gib", type=float, default=16)
    ap.add_argument("--genesis"); ap.add_argument("--rn-host")
    ap.add_argument("--phone-bundle"); ap.add_argument("--phone-js")
    ap.add_argument("--offline-firmware", action="store_true",
                    help="placeholder firmware bytes for offline CI layout proof (labeled in manifest)")
    args = ap.parse_args()
    lay = pi_layout.layout(args.disk_gib)
    work = args.out + ".work"; shutil.rmtree(work, ignore_errors=True); os.makedirs(work)
    fw = os.path.join(work, "firmware"); os.makedirs(fw)
    hashes = fetch_firmware(fw, args.offline_firmware)
    open(os.path.join(fw, "config.txt"), "w").write(CONFIG_TXT)
    open(os.path.join(fw, "cmdline.txt"), "w").write(CMDLINE)
    root = os.path.join(work, "rootfs"); os.makedirs(root)
    staged = stage_rootfs(root, args)
    manifest = {"arch": "aarch64", "target": "raspberry-pi-4-5",
                "firmware_commit": FIRMWARE_COMMIT, "firmware_offline_placeholder": args.offline_firmware,
                "firmware_sha256": hashes, "staged_sha256": staged,
                "partitions": [p["name"] for p in lay["partitions"]]}
    open(os.path.join(fw, "sevyn-pi-manifest.json"), "w").write(json.dumps(manifest, indent=2))
    with open(args.out, "wb") as f: f.truncate(lay["disk_bytes"])
    for p in lay["partitions"]:
        part_img = os.path.join(work, p["name"] + ".img")
        src = fw if p["name"] == "firmware" else root if p["name"] == "rootfs-a" else work
        if p["name"] in ("rootfs-b", "data"):
            empty = os.path.join(work, "empty-" + p["name"]); os.makedirs(empty, exist_ok=True); src = empty
        make_fs(p["fs"], p["size"], src, part_img)
        # Sparse copy: skip all-zero chunks so the .img stays sparse.
        with open(part_img, "rb") as src_f, open(args.out, "r+b") as dst:
            offset = p["start"]
            while True:
                chunk = src_f.read(1 << 20)
                if not chunk: break
                if chunk.strip(b"\x00"):
                    dst.seek(offset); dst.write(chunk)
                offset += len(chunk)
    write_gpt(args.out, lay["partitions"], lay["disk_bytes"])
    print(json.dumps(manifest, indent=2))
    print(f"wrote {args.out} ({lay['disk_bytes']} bytes)")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
