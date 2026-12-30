#!/usr/bin/env python3
"""AVB vbmeta image with verification disabled (flags=3: disable
hashtree + disable verification), algorithm NONE, no descriptors.
Standard vbmeta_disabled for unlocked Samsung a02q; clean AVB header
construction (256-byte header, big-endian)."""
import argparse, hashlib, struct, sys

def build(flags=3, release=b"avbtool 1.2.0"):
    hdr = bytearray(256)
    hdr[0:4] = b"AVB0"
    struct.pack_into(">I", hdr, 4, 1)    # required libavb major
    struct.pack_into(">I", hdr, 8, 0)    # required libavb minor
    struct.pack_into(">I", hdr, 12, 0)   # algorithm NONE
    # hash/signature/public_key/descriptors offsets+sizes all zero
    struct.pack_into(">Q", hdr, 112, 0)  # rollback index
    struct.pack_into(">I", hdr, 120, flags)
    struct.pack_into(">I", hdr, 124, 0)  # rollback index location
    hdr[128:128 + len(release)] = release
    return bytes(hdr).ljust(4096, b"\0")

def parse(data):
    assert data[:4] == b"AVB0", "not a vbmeta image"
    return dict(algorithm=struct.unpack_from(">I", data, 12)[0],
                rollback=struct.unpack_from(">Q", data, 112)[0],
                flags=struct.unpack_from(">I", data, 120)[0], total=len(data))

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--out"); ap.add_argument("--parse")
    a = ap.parse_args()
    if a.parse:
        print(parse(open(a.parse, "rb").read())); return 0
    img = build(); open(a.out, "wb").write(img)
    print(f"{a.out}: {len(img)} bytes sha256 {hashlib.sha256(img).hexdigest()} {parse(img)}")
    return 0
if __name__ == "__main__":
    sys.exit(main())
