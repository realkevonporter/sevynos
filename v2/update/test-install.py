#!/usr/bin/env python3
"""Host-side tests for `sevyn install` (M11 dual-boot installer +
installer v2: any disk, whole-disk format, portable USB).

Builds the sevyn CLI with the host gcc, builds mock disks with
v2/image/make-mock-windows-disk.py, then drives the install
verbs against image files (never a real disk).

Coverage:
  - probe: detects Windows (ESP + NTFS), Linux (ESP + ext4 root),
    old SevynOS, free space, model/transport/removable, and a
    raw disk with no partition table (gpt: no)
  - plan: free-space / replace / auto / whole-disk / portable
    modes, refusals (no free space with the shrink-Windows hint,
    boot disk, bad target, portable on a non-removable disk)
  - install --yes: free-space, replace, beside-Linux, whole-disk
    and portable installs; the new ESP + data partitions appear,
    grub.cfg lists SevynOS + every detected OS, the slot layout
    lands on the data partition, and the protected partitions are
    byte-identical before/after
  - macOS (2026-12-14 Mac fix): APFS-full disk refuses auto
    with Disk Utility shrink guidance and whole names the
    destroyed partitions; APFS with free space installs beside
    macOS byte-identical; HFS+ mid-disk gap before Recovery HD
    is found (largest-gap probe); CoreStorage reads as macOS;
    whole-disk wipe of a Mac disk lands GPT + ESP + data with
    the fallback bootloader
  - install without --yes refuses and writes nothing
  - live-ESP scan: duplicate SEVYNESP/SEVYN_DATA labels with
    /data on the internal disk still pick the removable stick
    (even when its ESP is not partition 1), the install target
    is excluded from the scan, and a scan that finds nothing
    reports every device checked + why it was rejected; a
    readable ESP missing the pair lists its root contents,
    while an ESP that cannot be read at all is rejected as a
    mount/read failure, never as missing files; an
    already-mounted boot ESP (ESP-busy) is reused read-only and
    never unmounted, with marker/hash verification unchanged
  - wipe-any-format (2026-12-15): explicit-confirm whole-disk
    erase for MBR (NTFS primary + logical ext4), whole-disk
    ext4/LUKS filesystems, Apple Partition Map, corrupt GPT,
    hybrid MBR/GPT, and GPT with unknown-GUID/LUKS partitions —
    probe names format+contents, auto refuses naming the erase
    path, whole plan names every destroyed partition, install
    lands GPT + ESP + data with old signatures cleared and no
    chainload entries for destroyed OSes; a 40-partition GPT
    is fully probed (auto plan protects all 40, whole plan
    destroys all 40); portable on an MBR stick wipes it
  - boot entry (I1/I2): stub efibootmgr with a pre-existing
    SevynOS entry — the NEW entry (snapshot diff) goes first in
    BootOrder, the stale one is not promoted; a failing
    --create makes the install exit nonzero with no "install:
    ok" while the fallback BOOTX64.EFI is verified on the ESP;
    a symlinked disk alias is recognized as the boot disk (I3)
  - status: installed / dual-boot reporting
  - Try / Install / Portable (2026-12-15): a portable stick's
    grub.cfg carries the three entries (Try default + live,
    Install live + intent, Portable persistent), all pinned by
    PARTUUID; in a live session (/data on tmpfs) init's boot-mode
    marker still identifies the stick so plan refuses it as a
    target, and tmpfs alone never names a boot disk

Run: python3 v2/update/test-install.py
"""
import hashlib
import os
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
FIXTURE = ROOT / "v2" / "image" / "make-mock-windows-disk.py"
SEVYN_C = HERE / "sevyn.c"

CHECKS = []


def marker_text(version, kern, initrd, rootfs=None):
    text = (f"version={version}\n"
            f"vmlinuz_sha256={hashlib.sha256(kern).hexdigest()}\n"
            f"initramfs_sha256={hashlib.sha256(initrd).hexdigest()}\n")
    if rootfs is not None:
        text += f"rootfs_sha256={hashlib.sha256(rootfs).hexdigest()}\n"
    return text


def check(name, ok, detail=""):
    CHECKS.append((name, bool(ok), detail))
    print(f"  {'ok' if ok else 'FAIL'}: {name}" +
          (f" ({detail})" if detail and not ok else ""))


def run(argv, env=None, expect=None):
    e = dict(os.environ)
    e["MTOOLS_SKIP_CHECK"] = "1"
    if env:
        e.update(env)
    r = subprocess.run(argv, env=e, capture_output=True, text=True)
    if expect is not None and r.returncode != expect:
        raise RuntimeError(
            f"command failed (rc={r.returncode}, want {expect}): "
            f"{' '.join(argv)}\n{r.stdout}{r.stderr}")
    return r


def part_range(disk, num):
    """(start_sector, size_sectors) for partition num via sgdisk -i."""
    out = subprocess.run(["sgdisk", "-i", str(num), str(disk)],
                         capture_output=True, text=True).stdout
    first = last = None
    for line in out.splitlines():
        if line.startswith("First sector: "):
            first = int(line.split(":", 1)[1].strip().split()[0])
        if line.startswith("Last sector: "):
            last = int(line.split(":", 1)[1].strip().split()[0])
    return first, last - first + 1


def region_hash(disk, num):
    first, count = part_range(disk, num)
    h = hashlib.sha256()
    with open(disk, "rb") as f:
        f.seek(first * 512)
        left = count * 512
        while left:
            chunk = f.read(min(1 << 20, left))
            if not chunk:
                break
            h.update(chunk)
            left -= len(chunk)
    return h.hexdigest()


def esp_file(disk, num, guest):
    """Read a file out of a FAT partition inside a disk image."""
    first, _ = part_range(disk, num)
    out = subprocess.run(
        ["mcopy", "-i", f"{disk}@@{first * 512}", "-o", f"::{guest}", "-"],
        capture_output=True)
    return out.stdout if out.returncode == 0 else None


def data_file(disk, num, guest):
    """Read a file out of an ext4 partition inside a disk image."""
    first, _ = part_range(disk, num)
    # The slice can be ~1 GiB: keep it next to the disk, not /tmp.
    with tempfile.NamedTemporaryFile(
            delete=False,
            dir=os.path.dirname(os.path.abspath(disk))) as tf:
        tmp = tf.name
    try:
        subprocess.run(["dd", f"if={disk}", f"of={tmp}", "bs=512",
                        f"skip={first}", "status=none"], check=True)
        out = subprocess.run(
            ["debugfs", "-R", f"cat {guest}", tmp],
            capture_output=True)
        return out.stdout if out.returncode == 0 else None
    finally:
        os.unlink(tmp)


def main():
    # Fixture disks are ~2 GiB: /tmp is a 512M tmpfs, so build them
    # under a real-disk parent and clean up afterwards. The parent
    # defaults to ~/workspace (local runs) and may not exist, so
    # create it first. On CI the m11 workflow sets
    # SEVYN_INSTALL_FIXTURE_PARENT to the job's build dir, so the
    # fixtures live and die with the job: the end-of-job cleanup step
    # (v2/image/cleanup-build-images.sh) removes them, and the next
    # job's checkout clean is the backstop. Fixtures under the shared
    # ~/workspace could only be reaped by the workflow's >2h sweep —
    # a killed run's ~17 GiB sat for up to two hours while other jobs
    # kept filling the disk.
    parent = os.environ.get("SEVYN_INSTALL_FIXTURE_PARENT") or str(
        Path.home() / "workspace"
    )
    ws = Path(parent)
    ws.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ws) as td:
        td = Path(td)
        # The fixtures are ~17 GiB per run and TemporaryDirectory
        # only removes them when the process exits normally (or via
        # an exception) — a killed process (job cancel, job timeout,
        # runner shutdown) never reaches __exit__, and the dir is
        # orphaned. Six orphaned dirs (104 GiB) filled the CI box's
        # disk on 2026-11-27 and took all six runners offline. Catch
        # SIGTERM/SIGINT (what the runner sends on cancel/timeout)
        # so the fixtures are removed and the process still dies by
        # the signal; the workflow's always() sweep (for the
        # ~/workspace default) or the build-dir cleanup + checkout
        # clean (for the CI placement) is the backstop for SIGKILL
        # and anything else.
        def _cleanup_and_die(signum, _frame):
            shutil.rmtree(td, ignore_errors=True)
            signal.signal(signum, signal.SIG_DFL)
            os.kill(os.getpid(), signum)

        signal.signal(signal.SIGTERM, _cleanup_and_die)
        signal.signal(signal.SIGINT, _cleanup_and_die)
        sevyn = td / "sevyn"
        r = subprocess.run(["gcc", "-O2", "-Wall", "-Wextra", "-o",
                            str(sevyn), str(SEVYN_C), "-lssl",
                            "-lcrypto", "-lz"],
                           capture_output=True, text=True)
        check("sevyn.c compiles warning-clean", r.returncode == 0,
              r.stderr[:400])
        if r.returncode != 0:
            return 1

        # Install-files dir + live-ESP dir (dummy contents).
        files_dir = td / "install-files"
        files_dir.mkdir()
        for name in ("shimx64.efi", "grubx64.efi", "mmx64.efi",
                     "fbx64.efi", "BOOTX64.CSV", "unicode.pf2",
                     "normal.mod", "fat.mod", "part_gpt.mod",
                     "moddep.lst"):
            (files_dir / name).write_bytes(b"dummy-" + name.encode() + b"\n")
        live_esp = td / "live-esp"
        live_esp.mkdir()
        (live_esp / "vmlinuz").write_bytes(b"dummy-kernel\n")
        (live_esp / "initramfs.cpio.gz").write_bytes(b"dummy-initramfs\n")
        # ESP slice 2: the boot-only pair binds its rootfs in the
        # marker; the installer must copy it into slot A.
        (live_esp / "rootfs.cpio.zst").write_bytes(b"dummy-rootfs\n")
        # Verified install source: the pair's version marker must
        # match SEVYN_INSTALL_VERSION below.
        (live_esp / "sevyn-version.txt").write_text(marker_text(
            "m11-test-1", b"dummy-kernel\n", b"dummy-initramfs\n",
            b"dummy-rootfs\n"))
        mounts = td / "mounts"
        mounts.write_text("proc /proc proc rw 0 0\n")
        env = {
            "SEVYN_INSTALL_FILES_DIR": str(files_dir),
            "SEVYN_INSTALL_LIVE_ESP_DIR": str(live_esp),
            "SEVYN_INSTALL_VERSION": "m11-test-1",
            "SEVYN_INSTALL_PROC_MOUNTS": str(mounts),
            # Isolate from any real marker on the host.
            "SEVYN_BOOT_MARKER": str(td / "no-boot-marker"),
        }

        def sevyn_install(*args, expect=None):
            r = run([str(sevyn), "install", *args], env=env)
            if expect is not None:
                check(f"sevyn install {' '.join(args)} -> {expect}",
                      r.returncode == expect,
                      f"rc={r.returncode} out={r.stdout[:200]} "
                      f"err={r.stderr[:200]}")
            return r

        def build_disk(name, layout, extra=None):
            disk = td / name
            cmd = [sys.executable, str(FIXTURE), "--out", str(disk),
                   "--layout", layout, "--windows-esp-mb", "32",
                   "--windows-ntfs-mb", "64", "--free-mb", "4096",
                   "--old-esp-mb", "1152", "--old-data-mb", "864"]
            if extra:
                cmd += extra
            run(cmd, expect=0)
            return disk

        # --- probe ---
        d_free = build_disk("win-free.img", "windows-free")
        d_old = build_disk("win-old.img", "windows-oldsevyn")
        d_nofree = build_disk("win-nofree.img", "windows-nofree")

        r = sevyn_install("probe", "--disk", str(d_free))
        import re as _re
        m = _re.search(r"disk-free-mb: (\d+)", r.stdout)
        free_mb = int(m.group(1)) if m else -1
        check("probe windows-free finds Windows + free space",
              "disk-windows: yes" in r.stdout and
              "disk-sevyn: no" in r.stdout and free_mb >= 3584,
              r.stdout[:300])
        r = sevyn_install("probe", "--disk", str(d_old))
        check("probe windows-oldsevyn finds Windows + old SevynOS",
              "disk-windows: yes" in r.stdout and
              "disk-sevyn: yes" in r.stdout,
              r.stdout[:300])
        r = sevyn_install("probe", "--disk", str(d_nofree))
        check("probe windows-nofree finds Windows, no free space",
              "disk-windows: yes" in r.stdout and
              "disk-free-mb: 0" in r.stdout,
              r.stdout[:300])

        # --- plan ---
        r = sevyn_install("plan", "--disk", str(d_free), expect=0)
        check("plan auto on free disk is free-space mode",
              "mode: free-space" in r.stdout and
              "protected: 1 2" in r.stdout, r.stdout[:300])
        check("plan free-space uses the 2048 MiB fresh-install ESP",
              "size-mb: 2048" in r.stdout, r.stdout[:300])
        r = sevyn_install("plan", "--disk", str(d_nofree), expect=1)
        check("plan auto on nofree disk refuses with the shrink hint",
              "Shrink Windows 11 by ~10 GB" in r.stderr,
              r.stdout[:200] + r.stderr[:200])
        r = sevyn_install("plan", "--disk", str(d_old), expect=0)
        check("plan auto on old-SevynOS disk is replace mode",
              "mode: replace" in r.stdout and "replaced: 3 4" in r.stdout,
              r.stdout[:300])
        # The old run is 1152 + 864 = 2016 MiB: too small for the
        # 2048 + 1536 fresh sizes, so replace must fall back to
        # the legacy 1152 MiB ESP instead of refusing.
        check("plan replace on a legacy-size run falls back to "
              "the 1152 MiB ESP",
              "size-mb: 1152" in r.stdout, r.stdout[:300])
        # A run big enough for the fresh sizes gets the 2048 ESP.
        d_big_old = build_disk("win-bigold.img", "windows-oldsevyn",
                               extra=["--old-data-mb", "2600"])
        r = sevyn_install("plan", "--disk", str(d_big_old), expect=0)
        check("plan replace on a big run uses the 2048 MiB ESP",
              "mode: replace" in r.stdout and
              "size-mb: 2048" in r.stdout, r.stdout[:300])
        r = sevyn_install("plan", "--disk", str(d_nofree),
                          "--target", "free", expect=1)
        check("plan --target free on nofree disk refuses", True)
        r = sevyn_install("plan", "--disk", str(d_old),
                          "--target", "3", expect=0)
        check("plan --target 3 on old-SevynOS disk is replace mode",
              "mode: replace" in r.stdout, r.stdout[:300])
        r = sevyn_install("plan", "--disk", str(d_free),
                          "--target", "1", expect=1)
        check("plan --target 1 (Windows ESP) refuses",
              r.returncode != 0, r.stdout[:200] + r.stderr[:200])

        # Plain GPT disk with no OS at all: installer v2 installs
        # into its free space (M11 refused Windows-less disks).
        plain = td / "plain.img"
        with open(plain, "wb") as f:
            f.truncate(64 * 1024 * 1024)
        run(["sgdisk", "--zap-all", "--clear", str(plain)])
        r = sevyn_install("plan", "--disk", str(plain), expect=1)
        check("plan on a 64 MiB empty GPT disk refuses (too small)",
              "too small" in r.stderr or "not enough" in r.stderr,
              r.stdout[:200] + r.stderr[:200])
        big_plain = td / "big-plain.img"
        with open(big_plain, "wb") as f:
            f.truncate(6144 * 1024 * 1024)
        run(["sgdisk", "--zap-all", "--clear", str(big_plain)])
        r = sevyn_install("plan", "--disk", str(big_plain), expect=0)
        check("plan on an empty GPT disk is free-space mode",
              "mode: free-space" in r.stdout, r.stdout[:300])

        # Boot-disk protection: /data lives on the target disk.
        mounts_boot = td / "mounts-boot"
        mounts_boot.write_text(
            f"{d_free} /data ext4 rw 0 0\n")
        env_boot = dict(env)
        env_boot["SEVYN_INSTALL_PROC_MOUNTS"] = str(mounts_boot)
        r = run([str(sevyn), "install", "plan", "--disk", str(d_free)],
                env=env_boot)
        check("plan on the boot disk refuses", r.returncode != 0,
              r.stdout[:200] + r.stderr[:200])

        # Live session (Try / Install): /data is tmpfs, so the
        # mount table cannot name the stick — init's boot-mode
        # marker does (data_dev= the pinned stick partition).
        # Plan on the stick must still refuse.
        mounts_live = td / "mounts-live"
        mounts_live.write_text("tmpfs /data tmpfs rw,size=2048m 0 0\n")
        marker = td / "boot-marker"
        marker.write_text(
            "mode=install\nlive=1\ninstall=1\n"
            "data_arg=PARTUUID=12345678-1234-4234-9234-1234567890AB\n"
            f"data_dev={d_free}\n")
        env_live = dict(env)
        env_live["SEVYN_INSTALL_PROC_MOUNTS"] = str(mounts_live)
        env_live["SEVYN_BOOT_MARKER"] = str(marker)
        r = run([str(sevyn), "install", "plan", "--disk", str(d_free)],
                env=env_live)
        check("live session: plan on the boot stick refuses (marker)",
              r.returncode != 0, r.stdout[:200] + r.stderr[:200])
        r = run([str(sevyn), "install", "probe", "--disk", str(d_free)],
                env=env_live)
        check("live session: probe marks the stick as boot disk",
              "disk-boot-disk: yes" in r.stdout, r.stdout[:300])
        # tmpfs /data with NO marker names no boot disk at all
        # (never the literal string "tmpfs" protecting nothing
        # while looking like protection).
        env_nomarker = dict(env)
        env_nomarker["SEVYN_INSTALL_PROC_MOUNTS"] = str(mounts_live)
        r = run([str(sevyn), "install", "probe", "--disk", str(d_free)],
                env=env_nomarker)
        check("tmpfs /data without marker: no boot disk claimed",
              "disk-boot-disk: no" in r.stdout, r.stdout[:300])

        # --- install without --yes writes nothing ---
        before = hashlib.sha256(d_free.read_bytes()).hexdigest()
        r = sevyn_install("install", "--disk", str(d_free), expect=1)
        after = hashlib.sha256(d_free.read_bytes()).hexdigest()
        check("install without --yes refuses and writes nothing",
              before == after, "disk changed without --yes")

        # --- install free-space ---
        win_esp_before = region_hash(d_free, 1)
        win_ntfs_before = region_hash(d_free, 2)
        r = sevyn_install("install", "--disk", str(d_free), "--yes",
                          expect=0)
        check("install free-space succeeds",
              "install: ok" in r.stdout, r.stdout[:300] + r.stderr[:300])
        install_out = r.stdout
        check("Windows partitions byte-identical after free-space install",
              region_hash(d_free, 1) == win_esp_before and
              region_hash(d_free, 2) == win_ntfs_before)
        r = sevyn_install("probe", "--disk", str(d_free))
        check("probe after install finds Windows + SevynOS",
              "windows: yes" in r.stdout and "sevyn: yes" in r.stdout,
              r.stdout[:300])
        cfg = esp_file(d_free, 3, "/EFI/ubuntu/grub.cfg")
        check("new grub.cfg lists SevynOS + Windows 11",
              cfg is not None and b"SevynOS" in cfg and
              b"Windows 11" in cfg, (cfg or b"")[:200])
        check("new grub.cfg pins the data partition by PARTUUID",
              cfg is not None and b"sevyn.data=PARTUUID=" in cfg,
              (cfg or b"")[:200])
        check("new ESP carries kernel + initramfs",
              esp_file(d_free, 3, "/vmlinuz") is not None and
              esp_file(d_free, 3, "/initramfs.cpio.gz") is not None)
        check("install reports the verified installed version + source",
              "installed-version: m11-test-1" in install_out and
              f"install-source: {live_esp}" in install_out,
              install_out[:400])
        check("new ESP carries the version marker of the copied pair",
              esp_file(d_free, 3, "/sevyn-version.txt") ==
              marker_text("m11-test-1", b"dummy-kernel\n",
                          b"dummy-initramfs\n",
                          b"dummy-rootfs\n").encode())
        check("data slot A carries the rootfs (slice 2)",
              data_file(d_free, 4, "/slots/A/rootfs.cpio.zst")
              == b"dummy-rootfs\n")
        check("new ESP carries the fallback bootloader",
              esp_file(d_free, 3, "/EFI/BOOT/BOOTX64.EFI") is not None)
        check("new ESP carries the Windows chainload entry",
              cfg is not None and b"bootmgfw.efi" in cfg,
              (cfg or b"")[:200])
        state = data_file(d_free, 4, "/slot-state.json")
        check("data partition carries the slot layout",
              state is not None and b'"active": "A"' in state,
              (state or b"")[:200])
        check("slot-state stamps the copied pair's marker version",
              state is not None and b"m11-test-1" in state,
              (state or b"")[:200])
        r = sevyn_install("status", "--disk", str(d_free))
        check("status on a live (non-installed) host reports not "
              "installed", "installed: no" in r.stdout, r.stdout[:200])

        # --- install replace ---
        win_esp_before = region_hash(d_old, 1)
        win_ntfs_before = region_hash(d_old, 2)
        r = sevyn_install("install", "--disk", str(d_old),
                          "--target", "3", "--yes", expect=0)
        check("install replace succeeds",
              "install: ok" in r.stdout, r.stdout[:300] + r.stderr[:300])
        check("Windows partitions byte-identical after replace install",
              region_hash(d_old, 1) == win_esp_before and
              region_hash(d_old, 2) == win_ntfs_before)
        r = sevyn_install("probe", "--disk", str(d_old))
        check("probe after replace finds Windows + SevynOS",
              "windows: yes" in r.stdout and "sevyn: yes" in r.stdout,
              r.stdout[:300])
        out = subprocess.run(["sgdisk", "-p", str(d_old)],
                             capture_output=True, text=True).stdout
        check("old SevynOS partitions are gone after replace",
              "Old SevynOS" not in out and "SevynOS ESP" in out,
              out[:300])
        cfg = esp_file(d_old, 3, "/EFI/ubuntu/grub.cfg")
        check("replace grub.cfg lists SevynOS + Windows 11",
              cfg is not None and b"SevynOS" in cfg and
              b"Windows 11" in cfg, (cfg or b"")[:200])

        # --- installer v2: probe of the new layouts ---
        d_linux = build_disk("linux-free.img", "linux-free")
        d_usb = build_disk("usb-free.img", "usb-free")
        d_empty = build_disk("empty.img", "empty")
        d_whole = build_disk("win-whole.img", "windows-free")

        r = sevyn_install("probe", "--disk", str(d_linux))
        check("probe linux-free finds Linux, no Windows",
              "disk-linux: yes" in r.stdout and
              "disk-windows: no" in r.stdout and
              "disk-os-list: Linux" in r.stdout and
              "os: linux-esp" in r.stdout and
              "os: linux" in r.stdout,
              r.stdout[:400])
        r = sevyn_install("probe", "--disk", str(d_usb))
        check("probe usb-free finds an unknown FAT32 part, file transport",
              "disk-os-list: Other" in r.stdout and
              "disk-windows: no" in r.stdout and
              "disk-transport: file" in r.stdout,
              r.stdout[:400])
        r = sevyn_install("probe", "--disk", str(d_empty))
        check("probe empty disk reports no GPT but a size",
              "disk-gpt: no" in r.stdout and
              "disk-size-mb: 6144" in r.stdout,
              r.stdout[:300])

        # An MBR disk: same non-GPT gate (sgdisk would convert it
        # in memory — the installer must not be fooled).
        d_mbr = build_disk("mbr.img", "mbr")
        r = sevyn_install("probe", "--disk", str(d_mbr))
        check("probe MBR disk reports format + contents, no GPT",
              "disk-gpt: no" in r.stdout and
              "disk-format: mbr" in r.stdout and
              "MBR partition table, 1 partition(s)" in r.stdout and
              "disk-size-mb: 6144" in r.stdout and
              "disk-free-mb: 0" in r.stdout,
              r.stdout[:400])
        r = sevyn_install("plan", "--disk", str(d_mbr),
                          "--target", "whole", expect=0)
        check("plan --target whole on an MBR disk names the "
              "destroyed MBR partition",
              "mode: whole-disk" in r.stdout and
              "destroyed: 1" in r.stdout and
              "destroyed-detail: 1" in r.stdout,
              r.stdout[:400])

        # --- installer v2: plan modes ---
        r = sevyn_install("plan", "--disk", str(d_linux), expect=0)
        check("plan auto beside Linux is free-space with a Linux entry",
              "mode: free-space" in r.stdout and
              "grub: SevynOS + Ubuntu" in r.stdout and
              "linux: yes" in r.stdout, r.stdout[:400])
        r = sevyn_install("plan", "--disk", str(d_empty),
                          "--target", "whole", expect=0)
        check("plan --target whole on an empty disk is whole-disk",
              "mode: whole-disk" in r.stdout and
              "wipe: yes" in r.stdout and
              "destroyed: none" in r.stdout and
              "new-esp: 1" in r.stdout and "new-data: 2" in r.stdout,
              r.stdout[:400])
        # Whole-disk data takes the whole drive: the old 8192 MiB
        # cap left the rest unallocated (GF65 Monitor 8.4 GB).
        d_big = build_disk("big-empty.img", "empty",
                           extra=["--empty-mb", "16384"])
        r = sevyn_install("plan", "--disk", str(d_big),
                          "--target", "whole", expect=0)
        m = _re.search(r"new-data: 2 .*size-mb: (\d+)", r.stdout)
        check("plan whole-disk data uses the whole drive (no 8 GiB cap)",
              m is not None and int(m.group(1)) > 8192,
              r.stdout[:400])
        r = sevyn_install("plan", "--disk", str(d_empty), expect=1)
        check("plan auto on an empty (non-GPT) disk refuses, names whole",
              "no GPT partition table" in r.stderr and
              "--target whole" in r.stderr,
              r.stdout[:200] + r.stderr[:200])
        env_usb = dict(env)
        env_usb["SEVYN_INSTALL_FORCE_REMOVABLE"] = "1"
        r = run([str(sevyn), "install", "plan", "--disk", str(d_usb),
                 "--target", "portable"], env=env_usb)
        check("plan --target portable on a removable stick is portable",
              r.returncode == 0 and "mode: portable" in r.stdout and
              "boot-entry: none (portable" in r.stdout,
              r.stdout[:400] + r.stderr[:200])
        r = sevyn_install("plan", "--disk", str(d_free),
                          "--target", "portable", expect=1)
        check("plan --target portable on a non-removable disk refuses",
              "not a removable USB drive" in r.stderr,
              r.stdout[:200] + r.stderr[:200])
        r = sevyn_install("plan", "--disk", str(d_whole),
                          "--target", "whole", expect=0)
        check("plan --target whole on a Windows disk names the wipe",
              "mode: whole-disk" in r.stdout and
              "destroyed: 1 2" in r.stdout and
              "protected: none" in r.stdout, r.stdout[:400])

        # --- installer v2: install beside Linux ---
        lin_esp_before = region_hash(d_linux, 1)
        lin_root_before = region_hash(d_linux, 2)
        r = sevyn_install("install", "--disk", str(d_linux), "--yes",
                          expect=0)
        check("install beside Linux succeeds",
              "install: ok" in r.stdout, r.stdout[:300] + r.stderr[:300])
        check("Linux partitions byte-identical after beside-Linux install",
              region_hash(d_linux, 1) == lin_esp_before and
              region_hash(d_linux, 2) == lin_root_before)
        cfg = esp_file(d_linux, 3, "/EFI/ubuntu/grub.cfg")
        check("beside-Linux grub.cfg lists SevynOS + Ubuntu",
              cfg is not None and b"SevynOS" in cfg and
              b'menuentry "Ubuntu"' in cfg and
              b"/EFI/ubuntu/grubx64.efi" in cfg,
              (cfg or b"")[:300])
        check("beside-Linux grub.cfg has no Windows entry",
              cfg is not None and b"Windows 11" not in cfg,
              (cfg or b"")[:300])

        # --- installer v2: whole-disk install on an empty disk ---
        r = sevyn_install("install", "--disk", str(d_empty),
                          "--target", "whole", "--yes", expect=0)
        check("install --target whole on an empty disk succeeds",
              "install: ok" in r.stdout, r.stdout[:300] + r.stderr[:300])
        r = sevyn_install("probe", "--disk", str(d_empty))
        check("probe after whole-disk install finds SevynOS, GPT",
              "disk-gpt: yes" in r.stdout and
              "disk-sevyn: yes" in r.stdout, r.stdout[:300])
        cfg = esp_file(d_empty, 1, "/EFI/ubuntu/grub.cfg")
        check("whole-disk grub.cfg is SevynOS-only",
              cfg is not None and b"SevynOS" in cfg and
              b"Windows 11" not in cfg and b"Ubuntu" not in cfg,
              (cfg or b"")[:300])
        state = data_file(d_empty, 2, "/slot-state.json")
        check("whole-disk data partition carries the slot layout",
              state is not None and b'"active": "A"' in state,
              (state or b"")[:200])

        # --- installer v2: portable install on a USB stick ---
        r = run([str(sevyn), "install", "install", "--disk", str(d_usb),
                 "--target", "portable", "--yes"], env=env_usb)
        check("install --target portable on a USB stick succeeds",
              r.returncode == 0 and "install: ok" in r.stdout,
              r.stdout[:300] + r.stderr[:300])
        cfg = esp_file(d_usb, 2, "/EFI/ubuntu/grub.cfg")
        check("portable grub.cfg is SevynOS-only",
              cfg is not None and b"SevynOS" in cfg and
              b"Windows 11" not in cfg, (cfg or b"")[:300])
        # Try / Install / Portable menu, same as the stick image.
        cfg_text = (cfg or b"").decode("utf-8", "replace")
        check("portable grub.cfg: Try default, live/clean",
              "set default=0" in cfg_text
              and 'menuentry "Try SevynOS"' in cfg_text
              and "sevyn.live=1 sevyn.onboarding=0" in cfg_text,
              cfg_text[:400])
        check("portable grub.cfg: Install entry carries intent flag",
              'menuentry "Install SevynOS"' in cfg_text
              and "sevyn.live=1 sevyn.install=1" in cfg_text,
              cfg_text[:400])
        check("portable grub.cfg: Portable entry persistent + pinned",
              'menuentry "SevynOS (Portable)"' in cfg_text
              and cfg_text.count("sevyn.data=PARTUUID=") == 3,
              cfg_text[:400])
        check("portable ESP carries the fallback bootloader",
              esp_file(d_usb, 2, "/EFI/BOOT/BOOTX64.EFI") is not None)
        check("portable install kept the stick's old partition",
              esp_file(d_usb, 1, "/README.txt") is not None)

        # --- installer v2: whole-disk install erases a Windows disk ---
        r = sevyn_install("install", "--disk", str(d_whole),
                          "--target", "whole", "--yes", expect=0)
        check("install --target whole on a Windows disk succeeds",
              "install: ok" in r.stdout, r.stdout[:300] + r.stderr[:300])
        out = subprocess.run(["sgdisk", "-p", str(d_whole)],
                             capture_output=True, text=True).stdout
        check("whole-disk install removed the Windows partitions",
              "Windows" not in out and "SevynOS ESP" in out,
              out[:300])

        # --- macOS (2026-12-14 Mac installer fix) ---
        # Kevon's Mac: APFS fills the disk, ~127 MiB trailing
        # free, and the wizard dead-ended. The backend must
        # refuse auto with Disk Utility shrink guidance, offer
        # whole naming what it destroys, install beside macOS
        # when a shrink left free space, find a mid-disk HFS+
        # gap before Recovery HD, and read CoreStorage as macOS.
        d_apfs_full = build_disk("mac-apfs-full.img",
                                 "macos-apfs-full")
        d_apfs_free = build_disk("mac-apfs-free.img",
                                 "macos-apfs-free")
        d_hfs_gap = build_disk("mac-hfs-gap.img",
                               "macos-hfs-recovery-gap")
        d_corestorage = build_disk("mac-corestorage.img",
                                   "macos-corestorage")

        r = sevyn_install("probe", "--disk", str(d_apfs_full))
        m = _re.search(r"disk-free-mb: (\d+)", r.stdout)
        mac_free_mb = int(m.group(1)) if m else -1
        check("probe macos-apfs-full finds macOS, only a sliver free",
              "disk-macos: yes" in r.stdout and
              "disk-os-list: macOS" in r.stdout and
              "os: macos" in r.stdout and
              0 < mac_free_mb < 3584,
              r.stdout[:400])
        r = sevyn_install("plan", "--disk", str(d_apfs_full),
                          expect=1)
        check("plan auto on APFS-full refuses with Disk Utility "
              "shrink guidance + the erase alternative",
              "APFS" in r.stderr and
              "Disk Utility" in r.stderr and
              "16-32 GB" in r.stderr and
              "unallocated" in r.stderr and
              "--target whole" in r.stderr,
              r.stdout[:200] + r.stderr[:400])
        r = sevyn_install("plan", "--disk", str(d_apfs_full),
                          "--target", "whole", expect=0)
        check("plan --target whole on APFS-full names the destroyed "
              "Mac partitions",
              "mode: whole-disk" in r.stdout and
              "wipe: yes" in r.stdout and
              "destroyed: 1 2" in r.stdout and
              "macos: yes" in r.stdout and
              "protected: none" in r.stdout, r.stdout[:400])

        r = sevyn_install("probe", "--disk", str(d_apfs_free))
        m = _re.search(r"disk-free-mb: (\d+)", r.stdout)
        check("probe macos-apfs-free finds macOS + free space",
              "disk-macos: yes" in r.stdout and
              m is not None and int(m.group(1)) >= 3584,
              r.stdout[:400])
        r = sevyn_install("plan", "--disk", str(d_apfs_free),
                          expect=0)
        check("plan auto beside macOS is free-space, Mac protected",
              "mode: free-space" in r.stdout and
              "protected: 1 2" in r.stdout and
              "macos: yes" in r.stdout and
              "grub: SevynOS + macOS (firmware boot menu)"
              in r.stdout, r.stdout[:400])
        mac_esp_before = region_hash(d_apfs_free, 1)
        apfs_before = region_hash(d_apfs_free, 2)
        r = sevyn_install("install", "--disk", str(d_apfs_free),
                          "--yes", expect=0)
        check("install beside macOS (APFS) succeeds",
              "install: ok" in r.stdout,
              r.stdout[:300] + r.stderr[:300])
        check("APFS + Apple EFI partitions byte-identical after "
              "beside-macOS install",
              region_hash(d_apfs_free, 1) == mac_esp_before and
              region_hash(d_apfs_free, 2) == apfs_before)
        check("beside-macOS ESP carries the fallback bootloader",
              esp_file(d_apfs_free, 3, "/EFI/BOOT/BOOTX64.EFI")
              is not None)
        cfg = esp_file(d_apfs_free, 3, "/EFI/ubuntu/grub.cfg")
        check("beside-macOS grub.cfg lists SevynOS",
              cfg is not None and b"SevynOS" in cfg,
              (cfg or b"")[:200])
        r = sevyn_install("probe", "--disk", str(d_apfs_free))
        check("probe after beside-macOS install finds macOS + SevynOS",
              "disk-macos: yes" in r.stdout and
              "disk-sevyn: yes" in r.stdout, r.stdout[:300])

        # HFS+ with the free space mid-disk, before Recovery HD:
        # a trailing-only probe saw only the 128 MiB sliver.
        r = sevyn_install("probe", "--disk", str(d_hfs_gap))
        m = _re.search(r"disk-free-mb: (\d+)", r.stdout)
        check("probe macos-hfs-recovery-gap finds macOS + the "
              "mid-disk gap",
              "disk-macos: yes" in r.stdout and
              m is not None and int(m.group(1)) >= 3584,
              r.stdout[:400])
        r = sevyn_install("plan", "--disk", str(d_hfs_gap), expect=0)
        m = _re.search(r"new-esp: 4 start: (\d+)", r.stdout)
        # Gap starts after 1 MiB GPT head + 200 MiB EFI +
        # 1024 MiB HFS+ = MiB 1225, sector 1225 * 2048.
        check("plan auto on HFS+ gap disk is free-space in the "
              "mid-disk gap, Recovery HD protected",
              "mode: free-space" in r.stdout and
              "protected: 1 2 3" in r.stdout and
              m is not None and int(m.group(1)) == 1225 * 2048,
              r.stdout[:400])
        hfs_before = region_hash(d_hfs_gap, 2)
        recovery_before = region_hash(d_hfs_gap, 3)
        r = sevyn_install("install", "--disk", str(d_hfs_gap),
                          "--yes", expect=0)
        check("install into the HFS+ mid-disk gap succeeds",
              "install: ok" in r.stdout,
              r.stdout[:300] + r.stderr[:300])
        check("HFS+ + Recovery HD byte-identical after gap install",
              region_hash(d_hfs_gap, 2) == hfs_before and
              region_hash(d_hfs_gap, 3) == recovery_before)
        check("gap-install ESP carries the fallback bootloader",
              esp_file(d_hfs_gap, 4, "/EFI/BOOT/BOOTX64.EFI")
              is not None)

        r = sevyn_install("probe", "--disk", str(d_corestorage))
        check("probe macos-corestorage reads CoreStorage as macOS",
              "disk-macos: yes" in r.stdout and
              "disk-os-list: macOS" in r.stdout and
              "os: macos" in r.stdout, r.stdout[:400])
        r = sevyn_install("plan", "--disk", str(d_corestorage),
                          expect=0)
        check("plan auto beside CoreStorage macOS is free-space",
              "mode: free-space" in r.stdout and
              "macos: yes" in r.stdout, r.stdout[:400])

        # Whole-disk wipe of the APFS-full Mac disk: fresh GPT +
        # ESP + data, fallback bootloader present, macOS gone.
        r = sevyn_install("install", "--disk", str(d_apfs_full),
                          "--target", "whole", "--yes", expect=0)
        check("install --target whole on APFS-full Mac disk succeeds",
              "install: ok" in r.stdout,
              r.stdout[:300] + r.stderr[:300])
        r = sevyn_install("probe", "--disk", str(d_apfs_full))
        check("probe after Mac wipe finds SevynOS + GPT, no macOS",
              "disk-gpt: yes" in r.stdout and
              "disk-sevyn: yes" in r.stdout and
              "disk-macos: no" in r.stdout, r.stdout[:300])
        out = subprocess.run(["sgdisk", "-p", str(d_apfs_full)],
                             capture_output=True, text=True).stdout
        check("Mac wipe removed the Mac partitions, SevynOS ESP in",
              "Macintosh HD" not in out and "SevynOS ESP" in out,
              out[:300])
        check("Mac-wipe ESP carries the fallback bootloader",
              esp_file(d_apfs_full, 1, "/EFI/BOOT/BOOTX64.EFI")
              is not None)
        state = data_file(d_apfs_full, 2, "/slot-state.json")
        check("Mac-wipe data partition carries the slot layout",
              state is not None and b'"active": "A"' in state,
              (state or b"")[:200])


        # --- wipe any format (2026-12-15) ---
        # Kevon: "Allow me to wipe any drive format." Every
        # format below must probe with its format + contents
        # named, refuse auto (installing beside a table that is
        # not a fully-read GPT is never safe), plan whole naming
        # what it destroys, and install whole landing a clean
        # GPT + ESP + data with the old signatures cleared.
        wipe_cases = [
            # layout, probe needles, destroyed needle,
            # detail needles
            ("mbr-ntfs-logical",
             ["disk-format: mbr", "OldWindows", "OldLinux",
              "disk-windows: yes", "disk-linux: yes"],
             "destroyed: 1 5 6", ["ntfs", "ext4"]),
            ("superfloppy-ext4",
             ["disk-format: filesystem",
              'ext4 filesystem "WHOLEEXT"'],
             "destroyed: none", ["WHOLEEXT"]),
            ("superfloppy-luks",
             ["disk-format: filesystem", "crypto_LUKS"],
             "destroyed: none", ["crypto_LUKS"]),
            ("apm-hfs",
             ["disk-format: apm", "Apple partition map",
              "disk-macos: yes"],
             "destroyed: 1", ["Apple_HFS", "Macintosh HD"]),
            ("corrupt-gpt",
             ["disk-format: corrupt-gpt",
              "disk-incomplete: yes", "damaged GPT"],
             "could not be fully read", ["damaged GPT"]),
            ("hybrid-mbr-gpt",
             ["disk-format: hybrid-mbr-gpt",
              "disk-incomplete: yes"],
             "destroyed: 1", ["MBR 0x07"]),
            ("gpt-unknown-luks",
             ["disk-format: gpt", "crypto_LUKS",
              "12345678-1234-1234-1234-1234567890AB"],
             "destroyed: 1 2 3", ["Mystery", "crypto_LUKS",
                                  "OldRoot"]),
        ]
        for layout, probe_needles, destroyed_needle, \
                detail_needles in wipe_cases:
            disk = build_disk(f"wipe-{layout}.img", layout,
                              extra=["--empty-mb", "6144"])
            r = sevyn_install("probe", "--disk", str(disk))
            check(f"probe {layout} names format + contents",
                  all(n in r.stdout for n in probe_needles) and
                  (layout == "gpt-unknown-luks" or
                   "disk-free-mb: 0" in r.stdout),
                  r.stdout[:500])
            if layout == "mbr-ntfs-logical":
                # Portable on an MBR stick must wipe it, never
                # create GPT partitions over the MBR data.
                r = run([str(sevyn), "install", "plan", "--disk",
                         str(disk), "--target", "portable"],
                        env=env_usb)
                check("plan portable on an MBR stick is a wipe",
                      r.returncode == 0 and
                      "mode: portable" in r.stdout and
                      "wipe: yes" in r.stdout and
                      "destroyed: 1 5 6" in r.stdout,
                      r.stdout[:400] + r.stderr[:200])
            if layout != "gpt-unknown-luks":
                r = sevyn_install("plan", "--disk", str(disk),
                                  expect=1)
                check(f"plan auto on {layout} refuses, names "
                      f"the erase path",
                      "--target whole" in r.stderr,
                      r.stdout[:200] + r.stderr[:300])
            r = sevyn_install("plan", "--disk", str(disk),
                              "--target", "whole", expect=0)
            check(f"plan whole on {layout} names what it destroys",
                  "mode: whole-disk" in r.stdout and
                  "wipe: yes" in r.stdout and
                  destroyed_needle in r.stdout and
                  all(n in r.stdout for n in detail_needles) and
                  "protected: none" in r.stdout and
                  "grub: SevynOS\n" in r.stdout,
                  r.stdout[:600])
            r = sevyn_install("install", "--disk", str(disk),
                              "--target", "whole", "--yes",
                              expect=0)
            check(f"install whole on {layout} succeeds, "
                  f"signatures cleared",
                  "install: ok" in r.stdout and
                  "cleared old" in r.stdout and
                  "signatures" in r.stdout,
                  r.stdout[:300] + r.stderr[:300])
            r = sevyn_install("probe", "--disk", str(disk))
            check(f"probe after {layout} wipe finds SevynOS GPT, "
                  f"old contents gone",
                  "disk-gpt: yes" in r.stdout and
                  "disk-sevyn: yes" in r.stdout and
                  "OldWindows" not in r.stdout and
                  "OldLinux" not in r.stdout and
                  "WHOLEEXT" not in r.stdout and
                  "crypto_LUKS" not in r.stdout and
                  "Mystery" not in r.stdout,
                  r.stdout[:400])
            check(f"{layout} wipe ESP carries fallback + slot "
                  f"layout",
                  esp_file(disk, 1, "/EFI/BOOT/BOOTX64.EFI")
                  is not None and
                  data_file(disk, 2, "/slot-state.json")
                  is not None)
            cfg = esp_file(disk, 1, "/EFI/ubuntu/grub.cfg")
            check(f"{layout} wipe grub.cfg has no chainload for "
                  f"destroyed OSes",
                  cfg is not None and b"SevynOS" in cfg and
                  b"Windows 11" not in cfg and
                  b"Ubuntu" not in cfg,
                  (cfg or b"")[:300])

        # 40-partition GPT: the old 32-partition probe cap
        # dropped 33+, so an auto plan overlapped them and a
        # wipe plan named only 1-32.
        d_many = build_disk("gpt-many.img", "gpt-many",
                            extra=["--empty-mb", "8192"])
        r = sevyn_install("probe", "--disk", str(d_many))
        check("probe gpt-many reads all 40 partitions",
              "disk-partitions: 40" in r.stdout and
              "part: 40" in r.stdout, r.stdout[:400])
        r = sevyn_install("plan", "--disk", str(d_many), expect=0)
        m = _re.search(r"new-esp: (\d+) start: (\d+)", r.stdout)
        check("plan auto on gpt-many protects all 40, ESP after "
              "them",
              "mode: free-space" in r.stdout and
              m is not None and int(m.group(1)) == 41 and
              int(m.group(2)) >= 8194048 and
              " 40\n" in r.stdout,
              r.stdout[:500])
        r = sevyn_install("plan", "--disk", str(d_many),
                          "--target", "whole", expect=0)
        check("plan whole on gpt-many destroys all 40",
              "destroyed: 1 2 3" in r.stdout and
              " 40\n" in r.stdout and
              "destroyed-detail: 40" in r.stdout,
              r.stdout[:500])

        # --- live-ESP scan (2026-12-13 GF65 clean-install fix) ---
        # The old code tried only partition 1 of the /data disk.
        # With identical SEVYNESP/SEVYN_DATA labels on the stick
        # and the internal install, /data can come up internal —
        # the scan must still find the stick's ESP.
        ESP_TYPE = "C12A7328-F81F-11D2-BA4B-00A0C93EC93B"
        LINUX_TYPE = "0FC63DAF-8483-4772-8E79-3D69D8477DE4"

        def build_live_disk(name, parts, free_mb=0):
            """parts: (size_mb, type, fs, label, {guest: bytes})."""
            disk = td / name
            total = 2 + sum(x[0] for x in parts) + free_mb
            with open(disk, "wb") as f:
                f.truncate(total * 1024 * 1024)
            run(["sgdisk", "--zap-all", "--clear", str(disk)], expect=0)
            start = 2048
            for num, (size_mb, ptype, fs, label, files) in \
                    enumerate(parts, 1):
                end = start + size_mb * 2048 - 1
                run(["sgdisk", f"--new={num}:{start}:{end}",
                     f"--typecode={num}:{ptype}",
                     f"--change-name={num}:part{num}", str(disk)],
                    expect=0)
                sl = td / f"{name}.slice{num}"
                with open(sl, "wb") as f:
                    f.truncate(size_mb * 1024 * 1024)
                if fs == "vfat":
                    run(["mkfs.vfat", "-F", "32", "-n", label, str(sl)],
                        expect=0)
                    for guest, content in files.items():
                        host = td / f"{name}.f{num}"
                        host.write_bytes(content)
                        run(["mcopy", "-i", str(sl), "-o", str(host),
                             f"::{guest}"], expect=0)
                else:
                    run(["mkfs.ext4", "-q", "-F", "-L", label, str(sl)],
                        expect=0)
                run(["dd", f"if={sl}", f"of={disk}", "bs=512",
                     f"seek={start}", "conv=notrunc", "status=none"],
                    expect=0)
                sl.unlink()
                start = end + 1
            return disk

        def scan_env(candidates, removable, boot_disk):
            # Verified source: only the BOOT disk may supply the
            # pair. The boot disk is named by init's boot-mode
            # marker (live session: /data is tmpfs), exactly as
            # on the stick.
            e = dict(env)
            e["SEVYN_INSTALL_LIVE_ESP_DIR"] = ""
            e["SEVYN_INSTALL_LIVE_ESP_DISKS"] = ":".join(
                str(c) for c in candidates)
            e["SEVYN_INSTALL_REMOVABLE_DISKS"] = ":".join(
                str(c) for c in removable)
            e["SEVYN_INSTALL_LIVE_ESP_RETRIES"] = "1"
            m = td / "mounts-scan"
            m.write_text("tmpfs /data tmpfs rw,size=2048m 0 0\n")
            e["SEVYN_INSTALL_PROC_MOUNTS"] = str(m)
            marker = td / "boot-marker-scan"
            marker.write_text(
                "mode=install\nlive=1\ninstall=1\n"
                f"data_dev={boot_disk}\n")
            e["SEVYN_BOOT_MARKER"] = str(marker)
            return e

        def pair(tag, version="m11-test-1"):
            kern = tag + b"-kernel\n"
            initrd = tag + b"-initrd\n"
            return {"/vmlinuz": kern,
                    "/initramfs.cpio.gz": initrd,
                    "/sevyn-version.txt": marker_text(
                        version, kern, initrd).encode()}
        # Internal install: SEVYNESP p1 + SEVYN_DATA p2 with an
        # identical label. Stick (the boot disk): SEVYN_DATA p1,
        # SEVYNESP p2 (ESP is NOT partition 1), removable.
        d_internal = build_live_disk("internal.img", [
            (64, ESP_TYPE, "vfat", "SEVYNESP", pair(b"internal")),
            (64, LINUX_TYPE, "ext4", "SEVYN_DATA", {}),
        ])
        d_stick = build_live_disk("stick.img", [
            (64, LINUX_TYPE, "ext4", "SEVYN_DATA", {}),
            (64, ESP_TYPE, "vfat", "SEVYNESP", pair(b"stick")),
        ])
        d_target1 = build_disk("scan-target1.img", "windows-free")
        e = scan_env([d_internal, d_stick, d_target1], [d_stick],
                     d_stick)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target1), "--yes"], env=e)
        check("verified source: boot stick supplies the pair, "
              "identical-label internal ESP rejected as not the "
              "boot disk (stick ESP not partition 1)",
              r.returncode == 0 and
              f"live-esp: using {d_stick} partition 2" in r.stdout and
              "rejected: not the boot disk" in r.stderr and
              "installed-version: m11-test-1" in r.stdout and
              f"install-source: {d_stick}" in r.stdout and
              esp_file(d_target1, 3, "/vmlinuz") == b"stick-kernel\n" and
              esp_file(d_target1, 3, "/sevyn-version.txt") ==
              marker_text("m11-test-1", b"stick-kernel\n",
                          b"stick-initrd\n").encode(),
              f"rc={r.returncode} out={r.stdout[:300]} "
              f"err={r.stderr[:500]}")

        # The install target is excluded even though it carries
        # a verified SEVYNESP pair: its ESP is about to be
        # replaced, so it must never supply the pair.
        d_target2 = build_live_disk("scan-target2.img", [
            (64, ESP_TYPE, "vfat", "SEVYNESP", pair(b"target")),
        ], free_mb=4096)
        e = scan_env([d_target2, d_stick], [d_target2], d_stick)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target2), "--target", "free", "--yes"], env=e)
        check("verified source excludes the install target",
              r.returncode == 0 and
              "skipped (install target)" in r.stderr and
              f"live-esp: using {d_stick} partition 2" in r.stdout and
              esp_file(d_target2, 2, "/vmlinuz") == b"stick-kernel\n",
              f"rc={r.returncode} out={r.stdout[:300]} "
              f"err={r.stderr[:500]}")

        # ESP-busy (2026-12-15): the boot stick's ESP is already
        # mounted read-write (old mountd automounted it under
        # /media/SEVYNESP), so a fresh read-only mount would fail
        # EBUSY. The installer must reuse the existing mount
        # read-only, never unmount it, and still verify the
        # marker + hashes. The reused dir carries a DIFFERENT
        # pair than the stick image slice, so a pass proves the
        # reused mount — not the slice — supplied the install.
        media_esp = td / "media" / "SEVYNESP"
        (media_esp / "EFI" / "ubuntu").mkdir(parents=True)
        (media_esp / "EFI" / "BOOT").mkdir(parents=True)
        (media_esp / "EFI" / "ubuntu" / "grub.cfg").write_text(
            'menuentry "SevynOS" { linux /vmlinuz }\n')
        (media_esp / "EFI" / "BOOT" / "BOOTX64.EFI").write_bytes(
            b"dummy-boot\n")
        (media_esp / "vmlinuz").write_bytes(b"reused-kernel\n")
        (media_esp / "initramfs.cpio.gz").write_bytes(
            b"reused-initrd\n")
        (media_esp / "sevyn-version.txt").write_text(marker_text(
            "m11-test-1", b"reused-kernel\n", b"reused-initrd\n"))
        mounts_reuse = td / "mounts-reuse"
        mounts_reuse.write_text(
            "tmpfs /data tmpfs rw,size=2048m 0 0\n"
            f"{d_stick}2 {media_esp} vfat rw,relatime 0 0\n")
        d_target_reuse = build_disk("scan-target-reuse.img",
                                    "windows-free")
        e = scan_env([d_internal, d_stick, d_target_reuse],
                     [d_stick], d_stick)
        e["SEVYN_INSTALL_PROC_MOUNTS"] = str(mounts_reuse)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target_reuse), "--yes"], env=e)
        check("ESP-busy: already-mounted boot ESP is reused "
              "read-only, install lands the reused pair, reused "
              "mount left in place",
              r.returncode == 0 and
              "already mounted at" in r.stderr and
              "reusing existing mount read-only" in r.stderr and
              f"live-esp: using {d_stick} partition 2" in r.stdout and
              esp_file(d_target_reuse, 3, "/vmlinuz")
              == b"reused-kernel\n" and
              (media_esp / "vmlinuz").read_bytes()
              == b"reused-kernel\n" and
              (media_esp / "sevyn-version.txt").exists(),
              f"rc={r.returncode} out={r.stdout[:300]} "
              f"err={r.stderr[:600]}")

        # Reuse does not bypass verification: an already-mounted
        # ESP whose marker is an old version still refuses, and
        # the target is untouched.
        (media_esp / "sevyn-version.txt").write_text(marker_text(
            "old-version-0", b"reused-kernel\n", b"reused-initrd\n"))
        d_target_reuse2 = build_disk("scan-target-reuse2.img",
                                     "windows-free")
        before_reuse = hashlib.sha256(
            d_target_reuse2.read_bytes()).hexdigest()
        e = scan_env([d_stick, d_target_reuse2], [d_stick], d_stick)
        e["SEVYN_INSTALL_PROC_MOUNTS"] = str(mounts_reuse)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target_reuse2), "--yes"], env=e)
        check("ESP-busy: reused mount with mismatched marker "
              "still refuses, target untouched",
              r.returncode != 0 and
              "already mounted at" in r.stderr and
              "version marker old-version-0 does not match the "
              "running system m11-test-1" in r.stderr and
              hashlib.sha256(d_target_reuse2.read_bytes()).hexdigest()
              == before_reuse,
              f"rc={r.returncode} err={r.stderr[:600]}")

        # Nothing usable: the error names every device scanned and
        # why it was rejected — never the old bare generic line.
        # The ESP is readable and genuinely lacks the initramfs,
        # so the rejection says "missing" AND lists the root
        # contents that prove it (2026-12-14 MacBook failure: a
        # mount failure used to read exactly like this).
        d_broken = build_live_disk("broken-esp.img", [
            (64, ESP_TYPE, "vfat", "SEVYNESP",
             {"/vmlinuz": b"lonely-kernel\n",
              "/marker.txt": b"marker\n"}),
        ])
        d_target3 = build_disk("scan-target3.img", "windows-free")
        e = scan_env([d_broken, d_target3], [d_broken], d_broken)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target3), "--yes"], env=e)
        check("live-ESP scan failure lists scanned devices + reasons",
              r.returncode != 0 and
              "live-esp scan:" in r.stderr and
              "rejected: /initramfs.cpio.gz missing" in r.stderr and
              "skipped (install target)" in r.stderr and
              "(boot ESP not found)" not in r.stderr,
              f"rc={r.returncode} out={r.stdout[:200]} "
              f"err={r.stderr[:600]}")
        check("live-ESP missing-file rejection lists ESP root "
              "contents and does not claim a mount/read failure",
              "ESP root contents:" in r.stderr and
              "marker.txt" in r.stderr and
              "vmlinuz" in r.stderr and
              "mount/read failed" not in r.stderr,
              f"rc={r.returncode} err={r.stderr[:600]}")

        # An ESP that cannot be read at all (SEVYNESP label on a
        # non-FAT filesystem: mdir fails on the image, the same
        # rejection a failed vfat mount takes on a real disk)
        # must be logged as a mount/read failure with the error,
        # never as missing files — presence is unknown. The
        # target is reused: the failed pre-flight wrote nothing.
        d_unreadable = build_live_disk("unreadable-esp.img", [
            (64, ESP_TYPE, "ext4", "SEVYNESP", {}),
        ])
        e = scan_env([d_unreadable, d_target3], [d_unreadable],
                     d_unreadable)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target3), "--yes"], env=e)
        check("live-ESP unreadable ESP is a mount/read failure, "
              "not missing files, root contents unavailable",
              r.returncode != 0 and
              "rejected: ESP mount/read failed "
              "(not missing files)" in r.stderr and
              "mdir" in r.stderr and
              "ESP root contents unavailable" in r.stderr and
              "missing at ESP root" not in r.stderr,
              f"rc={r.returncode} out={r.stdout[:200]} "
              f"err={r.stderr[:600]}")

        # A readable but empty ESP: both files missing, and the
        # listing says so — distinct from a populated ESP and
        # from an unreadable one.
        d_empty_esp = build_live_disk("empty-esp.img", [
            (64, ESP_TYPE, "vfat", "SEVYNESP", {}),
        ])
        e = scan_env([d_empty_esp, d_target3], [d_empty_esp],
                     d_empty_esp)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target3), "--yes"], env=e)
        check("live-ESP empty ESP lists (empty) root contents",
              r.returncode != 0 and
              "rejected: /vmlinuz /initramfs.cpio.gz missing "
              "at ESP root" in r.stderr and
              "ESP root contents: (empty)" in r.stderr and
              "mount/read failed" not in r.stderr,
              f"rc={r.returncode} out={r.stdout[:200]} "
              f"err={r.stderr[:600]}")

        # --- verified source refusals (2026-12-15) ---
        # Boot stick marker is an OLD version while the internal
        # ESP matches the running system: refuse, never fall
        # back to the internal pair — that fallback is how a
        # clean install booted the old system.
        d_old_stick = build_live_disk("old-stick.img", [
            (64, ESP_TYPE, "vfat", "SEVYNESP",
             pair(b"oldstick", "old-version-0")),
            (64, LINUX_TYPE, "ext4", "SEVYN_DATA", {}),
        ])
        before = hashlib.sha256(d_target3.read_bytes()).hexdigest()
        e = scan_env([d_internal, d_old_stick, d_target3],
                     [d_old_stick], d_old_stick)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target3), "--yes"], env=e)
        check("verified source: boot-disk marker mismatch refuses, "
              "matching internal ESP not used, target untouched",
              r.returncode != 0 and
              "version marker old-version-0 does not match the "
              "running system m11-test-1" in r.stderr and
              "rejected: not the boot disk" in r.stderr and
              hashlib.sha256(d_target3.read_bytes()).hexdigest()
              == before,
              f"rc={r.returncode} err={r.stderr[:600]}")

        # No marker at all (legacy ESP): unverifiable, refuse
        # with the reflash/update explanation.
        d_nomarker = build_live_disk("nomarker.img", [
            (64, ESP_TYPE, "vfat", "SEVYNESP",
             {"/vmlinuz": b"nomarker-kernel\n",
              "/initramfs.cpio.gz": b"nomarker-initrd\n"}),
            (64, LINUX_TYPE, "ext4", "SEVYN_DATA", {}),
        ])
        e = scan_env([d_nomarker, d_target3], [d_nomarker],
                     d_nomarker)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target3), "--yes"], env=e)
        check("verified source: missing version marker refuses",
              r.returncode != 0 and
              "no sevyn-version.txt version marker" in r.stderr and
              hashlib.sha256(d_target3.read_bytes()).hexdigest()
              == before,
              f"rc={r.returncode} err={r.stderr[:600]}")

        # Unknown boot disk (no marker, tmpfs /data): refuse
        # rather than scan-and-guess.
        e = scan_env([d_stick, d_target3], [d_stick], d_stick)
        e["SEVYN_BOOT_MARKER"] = str(td / "no-boot-marker")
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target3), "--yes"], env=e)
        check("verified source: unknown boot disk refuses",
              r.returncode != 0 and
              "boot disk unknown" in r.stderr and
              hashlib.sha256(d_target3.read_bytes()).hexdigest()
              == before,
              f"rc={r.returncode} err={r.stderr[:600]}")

        # The live-ESP-dir shortcut is verified the same way.
        bad_live = td / "live-esp-bad"
        bad_live.mkdir()
        (bad_live / "vmlinuz").write_bytes(b"bad-kernel\n")
        (bad_live / "initramfs.cpio.gz").write_bytes(b"bad-initrd\n")
        (bad_live / "sevyn-version.txt").write_text(marker_text(
            "old-version-0", b"bad-kernel\n", b"bad-initrd\n"))
        e = dict(env)
        e["SEVYN_INSTALL_LIVE_ESP_DIR"] = str(bad_live)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target3), "--yes"], env=e)
        check("verified source: live-ESP-dir mismatch refuses",
              r.returncode != 0 and
              "does not match the running system" in r.stderr and
              hashlib.sha256(d_target3.read_bytes()).hexdigest()
              == before,
              f"rc={r.returncode} err={r.stderr[:600]}")

        # Hash-bound marker: right version, wrong pair hashes
        # (stale/truncated pair under a fresh marker) refuses.
        d_badhash = build_live_disk("badhash.img", [
            (64, ESP_TYPE, "vfat", "SEVYNESP",
             {"/vmlinuz": b"badhash-kernel\n",
              "/initramfs.cpio.gz": b"badhash-initrd\n",
              "/sevyn-version.txt": marker_text(
                  "m11-test-1", b"other-kernel\n",
                  b"other-initrd\n").encode()}),
            (64, LINUX_TYPE, "ext4", "SEVYN_DATA", {}),
        ])
        e = scan_env([d_badhash, d_target3], [d_badhash],
                     d_badhash)
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_target3), "--yes"], env=e)
        check("verified source: pair hash mismatch refuses",
              r.returncode != 0 and
              "hash mismatch" in r.stderr and
              hashlib.sha256(d_target3.read_bytes()).hexdigest()
              == before,
              f"rc={r.returncode} err={r.stderr[:600]}")

        # --- standalone wipe/format (2026-12-15) ---
        # Wipe is fail-closed on boot identity: env_wipe names
        # the stick as boot disk (live session marker).
        env_wipe = dict(env)
        wipe_marker = td / "boot-marker-wipe-ok"
        wipe_marker.write_text(f"mode=install\ndata_dev={d_stick}\n")
        env_wipe["SEVYN_BOOT_MARKER"] = str(wipe_marker)

        def sevyn_wipe(*args):
            return run([str(sevyn), "install", "wipe", *args],
                       env=env_wipe)
        d_wipe = build_live_disk("wipe-gpt.img", [
            (64, ESP_TYPE, "vfat", "SEVYNESP", pair(b"wipe")),
            (64, LINUX_TYPE, "ext4", "SEVYN_DATA", {}),
        ])
        before = hashlib.sha256(d_wipe.read_bytes()).hexdigest()
        r = sevyn_wipe("--disk", str(d_wipe))
        check("wipe without --yes previews, refuses, writes nothing",
              r.returncode != 0 and "wipe: preview" in r.stdout and
              "destroyed: 1 2" in r.stdout and
              hashlib.sha256(d_wipe.read_bytes()).hexdigest()
              == before, r.stdout[:300] + r.stderr[:300])
        # Unknown boot identity refuses even with --yes
        # (default env: no marker, no /data disk).
        r = sevyn_install("wipe", "--disk", str(d_wipe), "--yes",
                          expect=1)
        check("wipe with unknown boot disk refuses, writes nothing",
              "cannot identify the boot disk" in r.stderr and
              hashlib.sha256(d_wipe.read_bytes()).hexdigest()
              == before, r.stderr[:300])
        r = sevyn_wipe("--disk", str(d_wipe), "--target", "whole",
                       "--yes")
        check("wipe rejects --target",
              r.returncode != 0 and "no --target" in r.stderr and
              hashlib.sha256(d_wipe.read_bytes()).hexdigest()
              == before, r.stderr[:300])
        # Boot disk refuses even with --yes.
        e = dict(env)
        marker = td / "boot-marker-wipe"
        marker.write_text(f"mode=install\ndata_dev={d_wipe}\n")
        e["SEVYN_BOOT_MARKER"] = str(marker)
        r = run([str(sevyn), "install", "wipe", "--disk",
                 str(d_wipe), "--yes"], env=e)
        check("wipe of the boot disk refuses and writes nothing",
              r.returncode != 0 and "boot disk" in r.stderr and
              hashlib.sha256(d_wipe.read_bytes()).hexdigest()
              == before,
              f"rc={r.returncode} err={r.stderr[:300]}")
        r = sevyn_wipe("--disk", str(d_wipe), "--yes")
        check("wipe leaves a blank GPT and names what it destroyed",
              r.returncode == 0 and
              "wipe: ok" in r.stdout and
              "result: blank-gpt" in r.stdout and
              "partitions: 0" in r.stdout and
              "destroyed: 1 2" in r.stdout and
              "destroyed-detail: 1" in r.stdout and
              "not a secure erase" in r.stdout,
              r.stdout[:500] + r.stderr[:300])
        r = sevyn_install("probe", "--disk", str(d_wipe))
        check("probe after wipe: blank GPT, zero partitions",
              "disk-format: gpt" in r.stdout and
              "disk-partitions: 0" in r.stdout, r.stdout[:400])

        # Foreign format (MBR) wipes to the same blank GPT.
        d_wipe_mbr = build_disk("wipe-mbr.img", "mbr")
        r = sevyn_wipe("--disk", str(d_wipe_mbr), "--yes")
        check("wipe of an MBR disk leaves a blank GPT",
              "wipe: ok" in r.stdout and
              "previous-format: mbr" in r.stdout and
              r.returncode == 0 and
              "result: blank-gpt" in r.stdout,
              r.stdout[:500] + r.stderr[:300])

        # A disk too small for SevynOS can still be wiped.
        small = td / "wipe-small.img"
        with open(small, "wb") as f:
            f.truncate(64 * 1024 * 1024)
        run(["sgdisk", "--zap-all", "--clear", str(small)],
            expect=0)
        r = sevyn_wipe("--disk", str(small), "--yes")
        check("wipe of a too-small-for-install disk succeeds",
              r.returncode == 0 and "wipe: ok" in r.stdout,
              r.stdout[:300] + r.stderr[:300])

        # Wipe, then install fresh on the blank disk: no
        # remnants, verified version reported.
        d_fresh = build_disk("wipe-then-install.img",
                             "windows-free")
        r = sevyn_wipe("--disk", str(d_fresh), "--yes")
        check("wipe before fresh install succeeds",
              r.returncode == 0 and "wipe: ok" in r.stdout,
              r.stdout[:300] + r.stderr[:300])
        r = sevyn_install("install", "--disk", str(d_fresh),
                          "--yes", expect=0)
        check("fresh install after wipe succeeds, verified version",
              "install: ok" in r.stdout and
              "installed-version: m11-test-1" in r.stdout,
              r.stdout[:400] + r.stderr[:300])
        r = sevyn_install("probe", "--disk", str(d_fresh))
        check("no Windows remnants after wipe + fresh install",
              "disk-windows: no" in r.stdout and
              "disk-sevyn: yes" in r.stdout, r.stdout[:400])

        # --- boot entry registration (I1/I2) + disk alias (I3) ---
        # Stub efibootmgr: a pre-existing SevynOS entry (0001)
        # sits behind Windows (0000); --create adds 0002 and
        # appends it to BootOrder, like the real tool. The
        # installer must promote exactly the new 0002 (snapshot
        # diff), never the stale 0001.
        efi_stub = td / "efibootmgr-stub"
        efi_stub.write_text(
            "#!/usr/bin/env python3\n"
            "import os, sys\n"
            "state_path = os.environ['MOCK_EFI_STATE']\n"
            "calls_path = os.environ['MOCK_EFI_CALLS']\n"
            "mode = os.environ.get('MOCK_EFI_MODE', 'ok')\n"
            "with open(calls_path, 'a') as f:\n"
            "    f.write(' '.join(sys.argv[1:]) + '\\n')\n"
            "try:\n"
            "    lines = open(state_path).read().splitlines()\n"
            "    order, created = lines[0], lines[1] == '1'\n"
            "except Exception:\n"
            "    order, created = '0000,0001', False\n"
            "def save():\n"
            "    open(state_path, 'w').write(\n"
            "        order + '\\n' + ('1' if created else '0') + '\\n')\n"
            "args = sys.argv[1:]\n"
            "if '--create' in args:\n"
            "    if mode == 'fail-create':\n"
            "        print('Could not create boot entry',\n"
            "              file=sys.stderr)\n"
            "        sys.exit(1)\n"
            "    created = True\n"
            "    order = order + ',0002'\n"
            "    save()\n"
            "elif '-o' in args:\n"
            "    order = args[args.index('-o') + 1]\n"
            "    save()\n"
            "print('BootCurrent: 0000')\n"
            "print('Timeout: 1 seconds')\n"
            "print(f'BootOrder: {order}')\n"
            "print('Boot0000* Windows Boot Manager')\n"
            "print('Boot0001* SevynOS')\n"
            "if created:\n"
            "    print('Boot0002* SevynOS')\n"
        )
        efi_stub.chmod(0o755)
        efivars = td / "efivars"
        efivars.mkdir()

        def boot_env(name, mode="ok"):
            e = dict(env)
            e["SEVYN_EFIBOOTMGR"] = str(efi_stub)
            e["SEVYN_EFIVARS_DIR"] = str(efivars)
            e["SEVYN_INSTALL_FORCE_BOOT_ENTRY"] = "1"
            e["MOCK_EFI_STATE"] = str(td / f"efi-state-{name}")
            e["MOCK_EFI_CALLS"] = str(td / f"efi-calls-{name}")
            e["MOCK_EFI_MODE"] = mode
            return e

        d_boot = build_disk("boot-entry.img", "windows-free")
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_boot), "--yes"], env=boot_env("ok"))
        efi_calls = (td / "efi-calls-ok").read_text().splitlines()
        check("install with stub efibootmgr succeeds",
              r.returncode == 0 and "install: ok" in r.stdout,
              r.stdout[:400] + r.stderr[:400])
        check("new boot entry (0002) first, stale SevynOS (0001) "
              "not promoted",
              "boot-entry: SevynOS (0002) first in BootOrder"
              in r.stdout
              and "-o 0002,0000,0001" in efi_calls,
              r.stdout[:400] + str(efi_calls))
        check("efibootmgr snapshot taken before --create",
              efi_calls[0] == ""
              and "--create" in efi_calls[1],
              str(efi_calls))

        # A failing --create: nonzero exit, no ok claim, but the
        # fallback bootloader is verified on the new ESP.
        d_boot_fail = build_disk("boot-entry-fail.img",
                                 "windows-free")
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_boot_fail), "--yes"],
                env=boot_env("fail", mode="fail-create"))
        check("failed boot entry makes install exit nonzero",
              r.returncode != 0, r.stdout[:400] + r.stderr[:400])
        check("failed boot entry claims no install: ok",
              "install: ok" not in r.stdout
              and "install: incomplete" in r.stdout
              and "boot entry" in r.stderr,
              r.stdout[:400] + r.stderr[:400])
        check("fallback BOOTX64.EFI present despite boot-entry "
              "failure",
              esp_file(d_boot_fail, 3, "/EFI/BOOT/BOOTX64.EFI")
              is not None)

        # No efivars (non-UEFI session): clear error, no ok.
        d_boot_noefi = build_disk("boot-entry-noefi.img",
                                  "windows-free")
        e = boot_env("noefi")
        e["SEVYN_EFIVARS_DIR"] = str(td / "no-efivars-here")
        r = run([str(sevyn), "install", "install", "--disk",
                 str(d_boot_noefi), "--yes"], env=e)
        check("no UEFI variables fails honestly, no install: ok",
              r.returncode != 0
              and "install: ok" not in r.stdout
              and "not booted via UEFI" in r.stderr,
              r.stdout[:400] + r.stderr[:400])

        # I3: a symlinked alias of the boot disk is the boot disk.
        alias = td / "boot-alias.img"
        alias.symlink_to(d_boot)
        marker = td / "boot-marker-alias"
        marker.write_text(f"mode=install\ndata_dev={d_boot}\n")
        e = dict(env)
        e["SEVYN_BOOT_MARKER"] = str(marker)
        r = run([str(sevyn), "install", "probe", "--disk",
                 str(alias)], env=e)
        check("symlinked alias recognized as boot disk (probe)",
              "disk-boot-disk: yes" in r.stdout, r.stdout[:400])
        r = run([str(sevyn), "install", "wipe", "--disk",
                 str(alias), "--yes"], env=e)
        check("wipe via symlinked alias of boot disk refuses",
              r.returncode != 0 and "boot disk" in r.stderr,
              r.stdout[:300] + r.stderr[:300])

    failed = [c for c in CHECKS if not c[1]]
    print(f"\n{len(CHECKS) - len(failed)}/{len(CHECKS)} install checks passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
