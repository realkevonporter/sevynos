#!/usr/bin/env python3
"""Stage-wide duplicate-file dedupe for the Genesis initramfs.

The initramfs IS the rootfs and rides the ESP twice (current +
.prev/temp), so every duplicated byte costs twice against the
legacy 1152 MiB ESP budget (check-esp-budget.py). copy-closure.py
already dedupes byte-identical libraries inside the stage lib
dirs; this pass covers the rest of the stage — the same payload
staged by two explicit steps (icons, ICU data, node_modules
overlap between comms/app-build/code-server, Chromium/WPE support
files) — by replacing byte-identical copies >= 64 KiB with
relative symlinks to one kept copy.

Safety: boot-critical and identity-sensitive trees are never
touched (init, the canonical loader, exec dirs, kernel modules,
CA certs, pristine bundles, installer bootloader files). The WPE
prefix lib/libexec is protected from symlink replacement for a
different reason (tab exit 127 round 3, 2026-12-20): sandboxed
WPE helpers only reliably resolve libraries inside their own
prefix, so a prefix library replaced by a symlink to the
multiarch copy can die with "cannot open shared object file"
inside the sandbox while looking fine outside it. Byte-identical
duplicates of prefix files are therefore replaced with HARDLINKS
to the kept copy instead: still a real file in the prefix (same
inode, no symlink to follow), and cpio stores hardlinked data
once, so the ESP cost is the same as the symlink was.
Firmware IS deduped: stage-firmware.py stages symlinked firmware
dirs by content (nvidia/tu117/gsp -> ../tu116/gsp), so identical
copies ride the ESP twice; request_firmware follows symlinks in
the rootfs like any other open. Hardlinked files are skipped (cpio already stores them
once). If any copy in a duplicate set is executable, the kept
copy is made executable too, so a symlink never loses +x.

Usage:
  dedupe-stage.py <stage-dir>
  dedupe-stage.py --self-test
"""
import hashlib
import os
import sys
import tempfile

MIN_SIZE = 16 * 1024  # ESP slice 2: was 64 KiB; smaller duplicates (JS in overlapping node_modules) also ride twice

# Relative path prefixes that must stay real files.
PROTECTED_PREFIXES = (
    "bin/",
    "sbin/",
    "usr/bin/",
    "usr/sbin/",
    "usr/local/bin/",
    "lib/modules/",
    "usr/lib/modules/",
    "etc/ssl/certs/",
    "usr/share/sevyn/pristine/",
    "usr/share/sevyn/install/",
    "boot/",
)
PROTECTED_FILES = {"init", "lib64/ld-linux-x86-64.so.2"}

# WPE prefix: never symlink-replaced (see module docstring), but
# byte-identical duplicates become hardlinks to the kept copy.
WPE_PREFIXES = (
    "usr/share/sevyn/wpe/lib/",
    "usr/share/sevyn/wpe/libexec/",
)


def is_protected(rel):
    if rel in PROTECTED_FILES:
        return True
    return any(rel.startswith(p) for p in PROTECTED_PREFIXES)


def is_wpe_prefix(rel):
    return any(rel.startswith(p) for p in WPE_PREFIXES)


def keep_rank(rel):
    """Lower is kept preferentially: lib dirs first (loader paths),
    then shared data, then shortest path."""
    if rel.startswith("usr/lib/"):
        tier = 0
    elif rel.startswith("lib/"):
        tier = 1
    elif rel.startswith("usr/share/"):
        tier = 2
    else:
        tier = 3
    return (tier, rel.count("/"), len(rel), rel)


def dedupe_stage(stage):
    """Replace duplicate files with symlinks. Returns
    (freed_bytes, replaced_count)."""
    by_size = {}
    seen_inodes = set()
    for dirpath, dirnames, filenames in os.walk(stage):
        dirnames.sort()
        for name in sorted(filenames):
            path = os.path.join(dirpath, name)
            if os.path.islink(path) or not os.path.isfile(path):
                continue
            rel = os.path.relpath(path, stage)
            if is_protected(rel):
                continue
            st = os.stat(path)
            if st.st_size < MIN_SIZE:
                continue
            inode_key = (st.st_dev, st.st_ino)
            if inode_key in seen_inodes:
                continue  # hardlink: cpio stores the data once
            seen_inodes.add(inode_key)
            by_size.setdefault(st.st_size, []).append(rel)

    freed = 0
    replaced = 0
    for size, rels in by_size.items():
        if len(rels) < 2:
            continue
        by_hash = {}
        for rel in rels:
            h = hashlib.sha256()
            with open(os.path.join(stage, rel), "rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
            by_hash.setdefault(h.hexdigest(), []).append(rel)
        for group in by_hash.values():
            if len(group) < 2:
                continue
            # Prefer a non-WPE kept copy so prefix duplicates
            # hardlink to the canonical multiarch file, never
            # the other way around.
            group.sort(key=lambda r: (is_wpe_prefix(r),
                                      keep_rank(r)))
            keep = group[0]
            keep_path = os.path.join(stage, keep)
            # Preserve executability across the set.
            if any(os.access(os.path.join(stage, r), os.X_OK)
                   for r in group):
                os.chmod(keep_path,
                         os.stat(keep_path).st_mode | 0o111)
            for rel in group[1:]:
                path = os.path.join(stage, rel)
                os.remove(path)
                if is_wpe_prefix(rel):
                    # Real file, same inode: sandboxed helpers
                    # resolve it inside the prefix, cpio stores
                    # the data once. Never a symlink out of the
                    # prefix (tab exit 127 round 3).
                    os.link(keep_path, path)
                else:
                    target = os.path.relpath(
                        keep_path, os.path.dirname(path))
                    os.symlink(target, path)
                freed += size
                replaced += 1
    return freed, replaced


def self_test():
    failures = 0

    def check(cond, why):
        nonlocal failures
        print(f"  [{'ok' if cond else 'FAIL'}] {why}")
        if not cond:
            failures += 1

    with tempfile.TemporaryDirectory() as stage:
        payload = b"x" * (MIN_SIZE + 10)
        os.makedirs(os.path.join(stage, "usr/share/a"))
        os.makedirs(os.path.join(stage, "usr/share/b"))
        os.makedirs(os.path.join(stage, "usr/local/bin"))
        os.makedirs(os.path.join(stage, "lib/modules"))
        for rel in ("usr/share/a/blob.bin", "usr/share/b/blob.bin",
                    "usr/local/bin/blob.bin",
                    "lib/modules/blob.bin"):
            with open(os.path.join(stage, rel), "wb") as f:
                f.write(payload)
        small = b"y" * 100
        for rel in ("usr/share/a/small.bin",
                    "usr/share/b/small.bin"):
            with open(os.path.join(stage, rel), "wb") as f:
                f.write(small)
        # WPE prefix duplicate of a multiarch library: must stay
        # a real file (hardlink), never a symlink out of prefix.
        wpe_payload = b"w" * (MIN_SIZE + 20)
        os.makedirs(os.path.join(
            stage, "usr/lib/x86_64-linux-gnu"))
        os.makedirs(os.path.join(
            stage, "usr/share/sevyn/wpe/lib"))
        os.makedirs(os.path.join(
            stage, "usr/share/sevyn/wpe/libexec/wpe-webkit-2.0"))
        for rel in ("usr/lib/x86_64-linux-gnu/libfoo.so.1",
                    "usr/share/sevyn/wpe/lib/libfoo.so.1",
                    "usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/"
                    "libfoo.so.1"):
            with open(os.path.join(stage, rel), "wb") as f:
                f.write(wpe_payload)
        freed, replaced = dedupe_stage(stage)
        check(replaced == 3, "duplicates replaced (1 symlink + "
                             "2 WPE hardlinks)")
        check(freed == len(payload) + 2 * len(wpe_payload),
              "freed bytes counted once per duplicate")
        wpe_lib = os.path.join(
            stage, "usr/share/sevyn/wpe/lib/libfoo.so.1")
        multiarch = os.path.join(
            stage, "usr/lib/x86_64-linux-gnu/libfoo.so.1")
        check(not os.path.islink(wpe_lib),
              "WPE prefix library is not a symlink")
        check(os.stat(wpe_lib).st_ino
              == os.stat(multiarch).st_ino,
              "WPE prefix library is hardlinked to multiarch")
        with open(wpe_lib, "rb") as f:
            check(f.read() == wpe_payload,
                  "WPE hardlink still reads the payload")
        wpe_exec = os.path.join(
            stage, "usr/share/sevyn/wpe/libexec/wpe-webkit-2.0/"
            "libfoo.so.1")
        check(not os.path.islink(wpe_exec)
              and os.stat(wpe_exec).st_ino
              == os.stat(multiarch).st_ino,
              "WPE libexec duplicate hardlinked, not symlinked")
        dup = os.path.join(stage, "usr/share/b/blob.bin")
        check(os.path.islink(dup), "duplicate is now a symlink")
        with open(dup, "rb") as f:
            check(f.read() == payload,
                  "symlink still reads the payload")
        check(not os.path.islink(
            os.path.join(stage, "usr/local/bin/blob.bin")),
            "exec dir stays a real file")
        check(not os.path.islink(
            os.path.join(stage, "lib/modules/blob.bin")),
            "kernel modules stay real files")
        check(not os.path.islink(
            os.path.join(stage, "usr/share/b/small.bin")),
            "small files untouched")
        freed2, replaced2 = dedupe_stage(stage)
        check(replaced2 == 0 and freed2 == 0, "idempotent")
    print(f"self-test: {'PASS' if failures == 0 else 'FAIL'}")
    return 0 if failures == 0 else 1


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--self-test":
        return self_test()
    if len(sys.argv) != 2 or not os.path.isdir(sys.argv[1]):
        print("usage: dedupe-stage.py <stage-dir> | --self-test",
              file=sys.stderr)
        return 2
    freed, replaced = dedupe_stage(sys.argv[1])
    print(f"stage dedupe: replaced {replaced} duplicate files, "
          f"freed {freed / 1048576:.1f} MiB raw")
    return 0


if __name__ == "__main__":
    sys.exit(main())
