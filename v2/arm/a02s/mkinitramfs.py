#!/usr/bin/env python3
"""Build SevynOS A02s initramfs (newc cpio, gzip) with Rust init as /init."""
import gzip, os, stat, sys

def newc(name, data, mode, ino, rdev=(0,0)):
    name_b = name.encode() + b"\0"
    hdr = b"070701" + b"".join(b"%08x" % v for v in
        [ino, mode, 0, 0, 1, 0, len(data), 0, 0, rdev[0], rdev[1], len(name_b), 0])
    pad = lambda n: b"\0" * ((4 - n % 4) % 4)
    return hdr + name_b + pad(len(hdr) + len(name_b)) + data + pad(len(data))

def main(init_path, out_path):
    init = open(init_path, "rb").read()
    entries = [
        ("proc", b"", stat.S_IFDIR | 0o755),
        ("sys", b"", stat.S_IFDIR | 0o755),
        ("dev", b"", stat.S_IFDIR | 0o755),
        ("bin", b"", stat.S_IFDIR | 0o755),
        ("init", init, stat.S_IFREG | 0o755),
        ("etc", b"", stat.S_IFDIR | 0o755),
        ("dev/console", b"", stat.S_IFCHR | 0o600),
        ("dev/null", b"", stat.S_IFCHR | 0o666),
        ("etc/sevyn-release", b"SevynOS A02s bootfix\n", stat.S_IFREG | 0o644),
    ]
    rdevs = {"dev/console": (5, 1), "dev/null": (1, 3)}
    blob = b"".join(newc(n, d, m, i + 1, rdevs.get(n, (0, 0))) for i, (n, d, m) in enumerate(entries))
    blob += newc("TRAILER!!!", b"", 0, 0)
    blob += b"\0" * ((512 - len(blob) % 512) % 512)
    open(out_path, "wb").write(gzip.compress(blob, mtime=0))
    print(f"{out_path}: {os.path.getsize(out_path)} bytes (cpio {len(blob)})")
if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
