#!/usr/bin/env python3
"""Build a mock target disk for the M11 / installer-v2 checks.

Creates a GPT disk image carrying a mock OS install and, per
--layout, free space, no free space, or an old SevynOS install
(the GF65 layout). Installer v2 layouts:

  windows-free / windows-oldsevyn / windows-nofree — a mock
    Windows 11 install (a FAT32 ESP holding
    /EFI/Microsoft/Boot/bootmgfw.efi + an NTFS partition with
    the Microsoft basic-data type GUID).
  linux-free — a mock Linux install (a FAT32 ESP holding
    /EFI/ubuntu/grub.cfg + grubx64.efi + an ext4 root labelled
    "Ubuntu") + free space, for the beside-Linux plan.
  empty — a raw zeroed disk with no partition table at all, for
    the whole-disk format plan.
  mbr — a disk with a DOS (MBR) partition table and one Linux
    partition, for the whole-disk format plan (the installer must
    never silently convert it — only whole-disk re-partitions it).
  usb-free — a mock USB stick (one FAT32 partition + free space),
    for the portable install.
  macos-apfs-full — a mock Mac disk whose APFS container fills
    the disk (only a small trailing sliver free, like a real
    Mac): auto plan must refuse with Disk Utility shrink
    guidance, whole-disk plan must name the destroyed parts.
  macos-apfs-free — the same Mac disk after a Disk Utility
    shrink left free space: side-by-side install beside macOS.
  macos-hfs-recovery-gap — an HFS+ Mac disk where the free
    space is mid-disk, before the Recovery HD partition (the
    layout a trailing-only free-space probe missed).
  macos-corestorage — a pre-APFS CoreStorage Mac disk + free
    space: CoreStorage must still read as macOS.
  Wipe-any-format layouts (2026-12-15): every format the
  explicit-confirm erase must handle, named in the probe/plan
  and gone after a whole-disk install —
  mbr-ntfs-logical (MBR NTFS primary + extended/logical ext4),
  superfloppy-ext4 / superfloppy-luks (a filesystem / LUKS
  header written straight onto the disk, no partition table),
  apm-hfs (Apple Partition Map + HFS partition), corrupt-gpt
  (GPT signature with both header CRCs broken), hybrid-mbr-gpt
  (real MBR entries beside a GPT), gpt-unknown-luks (unknown
  type GUID + LUKS partition + ext4), gpt-many (40 partitions:
  the old 32-partition probe cap dropped 33+).

The mock Windows bootloader is a stand-in EFI binary, not a real
Windows install: by default a dummy file, or --bootmgfw <file> to
use a real EFI binary (the M11 check passes the sysroot's
grubx64.efi, so chainloading it drops to a GRUB prompt and proves
the chainload path executes the Windows bootloader).

Usage:
  make-mock-windows-disk.py --out disk.img --layout windows-free
  make-mock-windows-disk.py --out disk.img --layout windows-oldsevyn
  make-mock-windows-disk.py --out disk.img --layout windows-nofree
  make-mock-windows-disk.py --out disk.img --layout linux-free
  make-mock-windows-disk.py --out disk.img --layout empty
  make-mock-windows-disk.py --out disk.img --layout usb-free
  make-mock-windows-disk.py --out disk.img --layout macos-apfs-full
  make-mock-windows-disk.py --out disk.img --layout macos-apfs-free
  make-mock-windows-disk.py --out disk.img --layout macos-hfs-recovery-gap
  make-mock-windows-disk.py --out disk.img --layout macos-corestorage
  Options: --windows-esp-mb (default 100), --windows-ntfs-mb (512),
           --free-mb (3072), --old-esp-mb (256), --old-data-mb (256),
           --linux-esp-mb (100), --linux-root-mb (512),
           --usb-part-mb (512), --empty-mb (6144),
           --macos-esp-mb (200), --macos-main-mb (1024),
           --macos-recovery-mb (64), --macos-trailing-mb (128),
           --bootmgfw <file>
"""

import argparse
import os
import struct
import subprocess
import sys
import tempfile

SECTOR = 512
MIB_SECTORS = 2048  # 1 MiB = 2048 sectors

ESP_TYPE = "C12A7328-F81F-11D2-BA4B-00A0C93EC93B"
MS_DATA_TYPE = "EBD0A0A2-B9E5-4433-87C0-68B6B72699C7"
LINUX_TYPE = "0FC63DAF-8483-4772-8E79-3D69D8477DE4"
APFS_TYPE = "7C3457EF-0000-11AA-AA11-00306543ECAC"
HFS_TYPE = "48465300-0000-11AA-AA11-00306543ECAC"
CORESTORAGE_TYPE = "53746F72-6167-11AA-AA11-00306543ECAC"
APPLE_BOOT_TYPE = "426F6F74-0000-11AA-AA11-00306543ECAC"


def run(argv, env=None, stdin_text=None):
    e = dict(os.environ)
    e["MTOOLS_SKIP_CHECK"] = "1"
    if env:
        e.update(env)
    r = subprocess.run(argv, env=e, capture_output=True, text=True,
                       input=stdin_text)
    if r.returncode != 0:
        raise RuntimeError(
            f"command failed ({r.returncode}): {' '.join(argv)}\n{r.stdout}{r.stderr}"
        )
    return r.stdout


def dd_into(src, dst, offset_sectors):
    run(["dd", f"if={src}", f"of={dst}", "bs=512",
         f"seek={offset_sectors}", "conv=notrunc", "status=none"])


def make_fat32(path, size_mb, label, files):
    """files: dict guest-path -> host-path (or text content as bytes)."""
    with open(path, "wb") as f:
        f.truncate(size_mb * 1024 * 1024)
    run(["mkfs.vfat", "-F", "32", "-n", label, path])
    # mmd exits 1 with NO output when the directory already exists,
    # so track what we created instead of parsing its error.
    made = set()
    for guest in files:
        d = os.path.dirname(guest).strip("/")
        if d:
            parts = d.split("/")
            cur = ""
            for part in parts:
                cur += "/" + part
                if cur in made:
                    continue
                made.add(cur)
                run(["mmd", "-i", path, f"::{cur}"])
    for guest, host in files.items():
        run(["mcopy", "-i", path, "-o", host, f"::{guest}"])


def make_ntfs(path, size_mb, label):
    with open(path, "wb") as f:
        f.truncate(size_mb * 1024 * 1024)
    run(["mkfs.ntfs", "-f", "-F", "-L", label, path])


def make_ext4(path, size_mb, label):
    with open(path, "wb") as f:
        f.truncate(size_mb * 1024 * 1024)
    run(["mkfs.ext4", "-q", "-L", label, path])


LUKS_TYPE = "CA7D7CCB-63ED-4C53-861C-174253605A84"
UNKNOWN_TYPE = "12345678-1234-1234-1234-1234567890AB"


def _truncate(path, mb):
    with open(path, "wb") as f:
        f.truncate(mb * 1024 * 1024)


def _write_at(path, offset, data):
    with open(path, "r+b") as f:
        f.seek(offset)
        f.write(data)


def _luks_header():
    # Enough of a LUKS1 header for blkid to report crypto_LUKS.
    return b"LUKS\xba\xbe" + struct.pack(">H", 1) + b"aes\x00" + b"\x00" * 64


def build_wipe_layout(args, layout):
    """Wipe-any-format fixture disks (see the module docstring)."""
    out = args.out
    mb = args.empty_mb
    if layout == "superfloppy-ext4":
        _truncate(out, mb)
        run(["mkfs.ext4", "-q", "-F", "-L", "WHOLEEXT", out])
    elif layout == "superfloppy-luks":
        _truncate(out, mb)
        _write_at(out, 0, _luks_header())
    elif layout == "mbr-ntfs-logical":
        _truncate(out, mb)
        run(["sfdisk", out],
            stdin_text="label: dos\n"
                       "1 : size=512M, type=7\n"
                       "2 : size=1536M, type=5\n"
                       "5 : size=512M, type=83\n"
                       "6 : size=512M, type=82\n")
        # Real filesystems in the primary + first logical, so
        # the probe names NTFS/ext4, not just MBR type bytes.
        with tempfile.TemporaryDirectory(
                dir=os.path.dirname(os.path.abspath(out))) as td:
            ntfs = os.path.join(td, "ntfs.img")
            make_ntfs(ntfs, 512, "OldWindows")
            dd_into(ntfs, out, 2048)
            ext = os.path.join(td, "ext.img")
            make_ext4(ext, 512, "OldLinux")
            # Logical 5 starts 1 MiB into the extended partition
            # (which starts right after the 512 MiB primary).
            dd_into(ext, out, 2048 + 512 * 2048 + 2048)
    elif layout == "apm-hfs":
        _truncate(out, mb)
        # Driver descriptor map + partition map entries, in the
        # real APM layout (512-byte blocks).
        head = b"ER" + struct.pack(">HII", 512, mb * 2048, 1)
        _write_at(out, 0, head.ljust(512, b"\x00"))
        entries = [("Apple", "Apple_partition_map", 1, 63),
                   ("Macintosh HD", "Apple_HFS", 64,
                    mb * 2048 - 128)]
        for blk, (name, typ, start, count) in enumerate(
                entries, start=1):
            e = b"PM" + struct.pack(">HIII", 0, len(entries),
                                    start, count)
            e += name.encode().ljust(32, b"\x00")
            e += typ.encode().ljust(32, b"\x00")
            _write_at(out, blk * 512, e.ljust(512, b"\x00"))
        _write_at(out, 64 * 512, b"MOCK-APM-HFS\x00" + b"\x00" * 4096)
    elif layout in ("corrupt-gpt", "hybrid-mbr-gpt",
                    "gpt-unknown-luks", "gpt-many"):
        _truncate(out, mb)
        run(["sgdisk", "--zap-all", "--clear", out])
        if layout == "gpt-many":
            for i in range(1, 41):
                start = 2048 + (i - 1) * 100 * 2048
                run(["sgdisk", f"--new={i}:{start}:{start + 100 * 2048 - 1}",
                     f"--typecode={i}:{LINUX_TYPE}",
                     f"--change-name={i}:part{i}", out])
        elif layout == "gpt-unknown-luks":
            run(["sgdisk", "--new=1:2048:1050623",
                 f"--typecode=1:{UNKNOWN_TYPE}",
                 "--change-name=1:Mystery", out])
            run(["sgdisk", "--new=2:1050624:2099199",
                 f"--typecode=2:{LUKS_TYPE}",
                 "--change-name=2:crypt", out])
            run(["sgdisk", "--new=3:2099200:3147775",
                 f"--typecode=3:{LINUX_TYPE}",
                 "--change-name=3:OldRoot", out])
            _write_at(out, 1050624 * 512, _luks_header())
            with tempfile.TemporaryDirectory(
                    dir=os.path.dirname(os.path.abspath(out))) as td:
                ext = os.path.join(td, "ext.img")
                make_ext4(ext, 512, "OldRoot")
                dd_into(ext, out, 2099200)
        else:
            run(["sgdisk", "--new=1:2048:1050623",
                 f"--typecode=1:{MS_DATA_TYPE}",
                 "--change-name=1:Windows", out])
            if layout == "corrupt-gpt":
                # Break both header CRCs: the signature remains,
                # neither header validates.
                size = os.path.getsize(out)
                _write_at(out, 512 + 16, b"\xff\xff\xff\xff")
                _write_at(out, size - 512 + 16, b"\xff\xff\xff\xff")
            else:  # hybrid-mbr-gpt: a real MBR entry beside the GPT
                entry = bytes([0x80, 0, 2, 0, 0x07, 0xFE, 0xFF, 0xFF])
                entry += struct.pack("<II", 2048, 1048576)
                _write_at(out, 446, entry)
                _write_at(out, 510, b"\x55\xaa")
    print(f"mock disk: {out} layout={layout} size={mb} MiB")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--layout", required=True,
                    choices=["windows-free", "windows-oldsevyn",
                             "windows-nofree", "linux-free", "empty",
                             "mbr", "usb-free", "macos-apfs-full",
                             "macos-apfs-free",
                             "macos-hfs-recovery-gap",
                             "macos-corestorage",
                             "mbr-ntfs-logical", "superfloppy-ext4",
                             "superfloppy-luks", "apm-hfs",
                             "corrupt-gpt", "hybrid-mbr-gpt",
                             "gpt-unknown-luks", "gpt-many"])
    ap.add_argument("--windows-esp-mb", type=int, default=100)
    ap.add_argument("--windows-ntfs-mb", type=int, default=512)
    ap.add_argument("--free-mb", type=int, default=3072)
    ap.add_argument("--old-esp-mb", type=int, default=256)
    ap.add_argument("--old-data-mb", type=int, default=256)
    ap.add_argument("--linux-esp-mb", type=int, default=100)
    ap.add_argument("--linux-root-mb", type=int, default=512)
    ap.add_argument("--usb-part-mb", type=int, default=512)
    ap.add_argument("--empty-mb", type=int, default=6144)
    ap.add_argument("--macos-esp-mb", type=int, default=200)
    ap.add_argument("--macos-main-mb", type=int, default=1024)
    ap.add_argument("--macos-recovery-mb", type=int, default=64)
    ap.add_argument("--macos-trailing-mb", type=int, default=128)
    ap.add_argument("--bootmgfw", default=None)
    args = ap.parse_args()

    layout = args.layout
    if layout == "empty":
        # A raw zeroed disk: no partition table at all. The
        # installer must still report it (gpt: no) and offer the
        # whole-disk format plan, which re-partitions it.
        with open(args.out, "wb") as f:
            f.truncate(args.empty_mb * 1024 * 1024)
        print(f"mock disk: {args.out} layout=empty "
              f"size={args.empty_mb} MiB")
        return 0
    if layout == "mbr":
        # A DOS-partitioned disk: one Linux partition, no GPT.
        # sgdisk -p converts MBR to GPT in memory (rc 0), so the
        # installer must spot the missing GPT signature itself.
        with open(args.out, "wb") as f:
            f.truncate(args.empty_mb * 1024 * 1024)
        run(["sfdisk", args.out],
            stdin_text="label: dos\n1 : size=512M, type=83\n")
        print(f"mock disk: {args.out} layout=mbr "
              f"size={args.empty_mb} MiB")
        return 0
    if layout in ("mbr-ntfs-logical", "superfloppy-ext4",
                  "superfloppy-luks", "apm-hfs", "corrupt-gpt",
                  "hybrid-mbr-gpt", "gpt-unknown-luks", "gpt-many"):
        return build_wipe_layout(args, layout)
    # Partition plan: (num, size_mb or None for "to end", type, name)
    if layout.startswith("windows"):
        parts = [
            (1, args.windows_esp_mb, ESP_TYPE, "EFI System Partition"),
            (2, args.windows_ntfs_mb, MS_DATA_TYPE, "Windows"),
        ]
        if layout == "windows-oldsevyn":
            parts.append((3, args.old_esp_mb, ESP_TYPE,
                          "Old SevynOS ESP"))
            parts.append((4, args.old_data_mb, LINUX_TYPE,
                          "Old SevynOS data"))
        free_mb = args.free_mb if layout == "windows-free" else 0
    elif layout == "linux-free":
        parts = [
            (1, args.linux_esp_mb, ESP_TYPE, "EFI System Partition"),
            (2, args.linux_root_mb, LINUX_TYPE, "Ubuntu"),
        ]
        free_mb = args.free_mb
    elif layout == "usb-free":
        parts = [
            (1, args.usb_part_mb, MS_DATA_TYPE, "USB stick"),
        ]
        free_mb = args.free_mb
    elif layout.startswith("macos-"):
        # A Mac disk: the Apple EFI partition, then the macOS
        # container/volume. A parts entry with type None is a
        # free-space gap (no partition created) — how the HFS+
        # layout puts the usable space before Recovery HD.
        main_type = {
            "macos-apfs-full": APFS_TYPE,
            "macos-apfs-free": APFS_TYPE,
            "macos-hfs-recovery-gap": HFS_TYPE,
            "macos-corestorage": CORESTORAGE_TYPE,
        }[layout]
        main_mb = args.macos_main_mb
        if layout == "macos-apfs-full":
            # APFS fills the disk: only the small trailing
            # sliver a real Mac leaves (--free-mb is ignored).
            # The disk as a whole must still be big enough for a
            # whole-disk install, like a real Mac's — otherwise
            # the erase path refuses as "too small" and the
            # fixture proves nothing about it.
            main_mb = max(main_mb, 4096)
            free_mb = args.macos_trailing_mb
        parts = [
            (1, args.macos_esp_mb, ESP_TYPE, "EFI"),
            (2, main_mb, main_type, "Macintosh HD"),
        ]
        if layout == "macos-hfs-recovery-gap":
            # The shrink freed space mid-disk; Recovery HD sits
            # after it, with only a sliver trailing.
            parts.append((0, args.free_mb, None, ""))
            parts.append((3, args.macos_recovery_mb,
                          APPLE_BOOT_TYPE, "Recovery HD"))
            free_mb = args.macos_trailing_mb
        elif layout != "macos-apfs-full":
            free_mb = args.free_mb
    fixed_mb = sum(p[1] for p in parts)
    # 1 MiB GPT head + parts + free run + 1 MiB GPT tail.
    total_mb = 1 + fixed_mb + free_mb + 1
    with open(args.out, "wb") as f:
        f.truncate(total_mb * 1024 * 1024)
    run(["sgdisk", "--zap-all", "--clear", args.out])

    start = MIB_SECTORS  # sector 2048
    slices = {}  # num -> (slice path, start sector, size_mb)
    for num, size_mb, ptype, name in parts:
        end = start + size_mb * MIB_SECTORS - 1
        if ptype is None:
            # Free-space gap: advance past it, create nothing.
            start = end + 1
            continue
        run(["sgdisk",
             f"--new={num}:{start}:{end}",
             f"--typecode={num}:{ptype}",
             f"--change-name={num}:{name}",
             args.out])
        slices[num] = (start, size_mb)
        start = end + 1

    # Slices can be >1 GiB: /tmp is a 512M tmpfs in the sandbox, so
    # keep them next to the output disk (real disk in CI and tests).
    with tempfile.TemporaryDirectory(
            dir=os.path.dirname(os.path.abspath(args.out))) as td:
        # A dummy EFI binary, used wherever a bootloader stand-in
        # is needed (mock bootmgfw, mock distro GRUB).
        bootmgfw = args.bootmgfw
        if bootmgfw is None:
            bootmgfw = os.path.join(td, "bootmgfw.efi")
            with open(bootmgfw, "wb") as f:
                f.write(b"MOCK-BOOTMGFW\x00" + b"\x00" * 4096)
        if layout.startswith("windows"):
            # p1: Windows ESP with the mock bootmgfw.
            esp_slice = os.path.join(td, "win-esp.img")
            make_fat32(esp_slice, slices[1][1], "SYSTEM", {
                "/EFI/Microsoft/Boot/bootmgfw.efi": bootmgfw,
                "/EFI/Microsoft/Boot/bootmgr.efi": bootmgfw,
            })
            dd_into(esp_slice, args.out, slices[1][0])
            # p2: Windows NTFS.
            ntfs_slice = os.path.join(td, "win-ntfs.img")
            make_ntfs(ntfs_slice, slices[2][1], "Windows")
            dd_into(ntfs_slice, args.out, slices[2][0])
            if layout == "windows-oldsevyn":
                # p3: old SevynOS ESP (grub.cfg mentions SevynOS).
                cfg = os.path.join(td, "old-grub.cfg")
                with open(cfg, "w") as f:
                    f.write("# Mock old SevynOS grub.cfg\n"
                            "set timeout=5\n"
                            "menuentry \"SevynOS\" {\n"
                            "  linux /vmlinuz root=LABEL=SEVYN_DATA\n"
                            "}\n")
                old_esp = os.path.join(td, "old-esp.img")
                make_fat32(old_esp, slices[3][1], "OLDESP", {
                    "/EFI/ubuntu/grub.cfg": cfg,
                    "/EFI/ubuntu/shimx64.efi": bootmgfw,
                    "/vmlinuz": bootmgfw,
                })
                dd_into(old_esp, args.out, slices[3][0])
                # p4: old SevynOS data.
                old_data = os.path.join(td, "old-data.img")
                make_ext4(old_data, slices[4][1], "SEVYN_DATA")
                dd_into(old_data, args.out, slices[4][0])
        elif layout == "linux-free":
            # p1: Linux ESP — an Ubuntu GRUB (grub.cfg + binaries).
            cfg = os.path.join(td, "ubuntu-grub.cfg")
            with open(cfg, "w") as f:
                f.write("# Mock Ubuntu grub.cfg\n"
                        "set timeout=5\n"
                        "menuentry \"Ubuntu\" {\n"
                        "  linux /vmlinuz root=LABEL=Ubuntu\n"
                        "  initrd /initrd.img\n"
                        "}\n")
            lin_esp = os.path.join(td, "lin-esp.img")
            make_fat32(lin_esp, slices[1][1], "ESP", {
                "/EFI/ubuntu/grub.cfg": cfg,
                "/EFI/ubuntu/grubx64.efi": bootmgfw,
                "/EFI/ubuntu/shimx64.efi": bootmgfw,
            })
            dd_into(lin_esp, args.out, slices[1][0])
            # p2: Linux root, ext4 labelled Ubuntu.
            lin_root = os.path.join(td, "lin-root.img")
            make_ext4(lin_root, slices[2][1], "Ubuntu")
            dd_into(lin_root, args.out, slices[2][0])
        elif layout == "usb-free":
            # p1: the stick's existing FAT32 partition.
            readme = os.path.join(td, "readme.txt")
            with open(readme, "w") as f:
                f.write("Mock USB stick.\n")
            stick = os.path.join(td, "stick.img")
            make_fat32(stick, slices[1][1], "STICK", {
                "/README.txt": readme,
            })
            dd_into(stick, args.out, slices[1][0])
        elif layout.startswith("macos-"):
            # p1: the Apple EFI partition (FAT32, firmware dir).
            esp_slice = os.path.join(td, "mac-esp.img")
            make_fat32(esp_slice, slices[1][1], "EFI", {
                "/EFI/APPLE/FIRMWARE/MOCK.fd": bootmgfw,
            })
            dd_into(esp_slice, args.out, slices[1][0])
            # The macOS partitions carry no filesystem Linux can
            # read here — a marker at the head is enough for the
            # tests to prove the bytes survive a side-by-side
            # install untouched (detection is by type GUID).
            for num, marker in ((2, b"MOCK-MACOS-MAIN\x00"),
                                (3, b"MOCK-RECOVERY-HD\x00")):
                if num not in slices:
                    continue
                marker_path = os.path.join(td, f"mac-marker{num}.bin")
                with open(marker_path, "wb") as f:
                    f.write(marker + b"\x00" * 4096)
                dd_into(marker_path, args.out, slices[num][0])

    print(f"mock disk: {args.out} layout={layout} size={total_mb} MiB")
    print(run(["sgdisk", "-p", args.out]).strip())
    return 0


if __name__ == "__main__":
    sys.exit(main())
