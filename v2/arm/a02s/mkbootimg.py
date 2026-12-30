#!/usr/bin/env python3
"""Android boot image builder/parser (header v0-v2), clean implementation.
Samsung A02s (a02q) ships dynamic partitions; boot header version must be
confirmed from stock boot.img before flashing (gate in PLAN.md)."""
import argparse, hashlib, struct, sys

MAGIC = b"ANDROID!"
def page_align(n, page): return (n + page - 1) // page * page

def build(kernel, ramdisk, dtb, cmdline, page=2048, header_version=2,
          base=0x80000000, kernel_offset=0x8000, ramdisk_offset=0x02000000,
          tags_offset=0x01e00000, os_version=0, name=b"SRPTJ19A006", pad_to=0):
    # Defaults are the CONFIRMED stock SM-A025U A025USQS6CXK1 header:
    # v2, page 2048, kernel 0x80008000, ramdisk 0x82000000,
    # tags 0x81e00000, dtb 0x81f00000, name SRPTJ19A006.
    # header v2: 1660 bytes; v1: 1648; v0: 1632
    hdr_size = {0: 1632, 1: 1648, 2: 1660}[header_version]
    # v1 adds recovery_dtbo_size u32 + offset u64 + header_size u32 = 1648
    # v2 adds dtb_size u32 + dtb_addr u64 = 1660
    name = name[:16].ljust(16, b"\0")
    cmd = cmdline.encode()[:512].ljust(512, b"\0")
    extra = b"".ljust(1024, b"\0")
    h = hashlib.sha1()
    for blob in (kernel, ramdisk, b""):
        h.update(blob); h.update(struct.pack("<I", len(blob)))
    if header_version >= 1:
        h.update(b""); h.update(struct.pack("<I", 0))  # recovery_dtbo
    if header_version >= 2:
        h.update(dtb or b""); h.update(struct.pack("<I", len(dtb or b"")))
    id_hash = h.digest().ljust(32, b"\0")
    fields = struct.pack("<8s10I16s512s32s1024s",
        MAGIC, len(kernel), base + kernel_offset,
        len(ramdisk), base + ramdisk_offset,
        0, 0, base + tags_offset, page,
        header_version, os_version, name, cmd, id_hash, extra)
    assert len(fields) == 1632, len(fields)
    if header_version >= 1:
        fields += struct.pack("<IQI", 0, 0, hdr_size)  # recovery_dtbo size/offset, header_size
    if header_version >= 2:
        fields += struct.pack("<IQ", len(dtb or b""), base + 0x01f00000)
    assert len(fields) == hdr_size
    out = bytearray()
    out += fields.ljust(page, b"\0")
    out += kernel.ljust(page_align(len(kernel), page), b"\0")
    out += ramdisk.ljust(page_align(len(ramdisk), page), b"\0")
    if header_version >= 2 and dtb:
        out += dtb.ljust(page_align(len(dtb), page), b"\0")
    if pad_to and len(out) < pad_to:
        out += b"\0" * (pad_to - len(out))  # stock boot.img is full 64MiB partition
    return bytes(out)

def parse(data):
    if data[:8] != MAGIC: raise ValueError("not an Android boot image")
    (kernel_size, kernel_addr, ramdisk_size, ramdisk_addr, second_size,
     second_addr, tags_addr, page, header_version, os_version) = \
        struct.unpack_from("<10I", data, 8)
    name = data[48:64].split(b"\0")[0].decode(errors="replace")
    cmdline = data[64:576].split(b"\0")[0].decode(errors="replace")
    info = dict(kernel_size=kernel_size, kernel_addr=hex(kernel_addr),
        ramdisk_size=ramdisk_size, ramdisk_addr=hex(ramdisk_addr),
        page_size=page, header_version=header_version, name=name,
        cmdline=cmdline, total=len(data))
    if header_version >= 2:
        dtb_size, dtb_addr = struct.unpack_from("<IQ", data, 1648)
        info.update(dtb_size=dtb_size, dtb_addr=hex(dtb_addr))
    return info

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kernel"); ap.add_argument("--ramdisk")
    ap.add_argument("--dtb"); ap.add_argument("--out")
    ap.add_argument("--cmdline", default="console=ttyMSM0,115200n8 earlycon sevyn.shell=phone")
    ap.add_argument("--header-version", type=int, default=2)
    ap.add_argument("--page", type=int, default=2048)
    ap.add_argument("--os-version", type=lambda x: int(x, 0), default=0x1800018b)
    ap.add_argument("--pad-to", type=int, default=67108864)
    ap.add_argument("--parse")
    a = ap.parse_args()
    if a.parse:
        import json
        print(json.dumps(parse(open(a.parse, "rb").read()), indent=2)); return 0
    kernel = open(a.kernel, "rb").read()
    ramdisk = open(a.ramdisk, "rb").read()
    dtb = open(a.dtb, "rb").read() if a.dtb else None
    img = build(kernel, ramdisk, dtb, a.cmdline, a.page, a.header_version, os_version=a.os_version, pad_to=a.pad_to)
    open(a.out, "wb").write(img)
    print(f"{a.out}: {len(img)} bytes sha256 {hashlib.sha256(img).hexdigest()}")
    print(parse(img))
    return 0
if __name__ == "__main__":
    sys.exit(main())
