#!/usr/bin/env python3
"""Build the SevynOS v2 M7 GPT disk image for USB boot on bare metal.

Usage:
  make-disk-image.py --kernel <vmlinuz> --initramfs <initramfs.cpio.gz>
                     --version <version> --out <sevynos.img>
                     [--esp-mb 2048] [--data-mb 864]
                     [--make-data-disk <path>] [--sysroot <path>]

Layout (GPT, 1 MiB alignment, ~2.9 GiB total raw — published
gzip-compressed under GitHub's 2 GiB release-asset limit; a 4 GB
USB stick is the minimum flash target):
  p1  EFI System, FAT32, 2048 MiB — the standard Ubuntu ESP layout
        (shim + GRUB in /EFI/ubuntu, fallback copies in /EFI/BOOT).
        Fresh installs get 2048 MiB (permanent update fix,
        2026-12-12): the old 1152 MiB ESP stranded the GF65 when
        the gzip initramfs reached 559 MiB — the updater peak
        (old set + new temp + 32 MiB margin ≈ 1164 MiB) exceeded
        the ESP and every apply refused forever. 2048 MiB holds
        the sync peak (new set + .prev re-creation) with real
        headroom for boot-set growth. Existing 1152 MiB installs
        stay updateable: check-esp-budget.py caps every nightly
        against the legacy ESP, never this size.
        The data partition starts at 864 MiB and auto-grows
        (make-data-disk.py) to hold both A/B slots.
        (shim + GRUB in /EFI/ubuntu, fallback copies in /EFI/BOOT):
        /EFI/BOOT/BOOTX64.EFI    shim (Microsoft-signed — boots with
                                 Secure Boot ON; the GF65's firmware
                                 trusts the Microsoft UEFI CA, which
                                 signs shim)
        /EFI/BOOT/grubx64.efi   GRUB (Canonical-signed; kept as a
                                 fallback — shim on the fallback path
                                 never loads it, see below)
        /EFI/BOOT/MokManager.efi mmx64.efi (shim's key manager)
        /EFI/BOOT/fbx64.efi      fallback loader
        /EFI/ubuntu/shimx64.efi  shim again (same signed binary)
        /EFI/ubuntu/grubx64.efi  GRUB (Canonical-signed; shim
                                 chainloads the file named grubx64.efi
                                 from its own directory and trusts it
                                 via its built-in Canonical vendor
                                 cert)
        /EFI/ubuntu/mmx64.efi   MokManager (shim looks for it beside
                                 itself when the user requests it)
        /EFI/ubuntu/BOOTX64.CSV  "shimx64.efi,ubuntu,,..." — the entry
                                 fbx64.efi reads to create the
                                 "ubuntu" boot option
        /EFI/ubuntu/grub.cfg     boot menu (loads /vmlinuz +
                                 /initramfs.cpio.gz with the SevynOS
                                 cmdline): "Try SevynOS" (default,
                                 sevyn.live=1 — clean tmpfs /data,
                                 nothing written to any disk),
                                 "Install SevynOS" (live + the
                                 sevyn.install=1 intent flag; the
                                 shell auto-opens the Installer),
                                 "SevynOS (Portable)" (persistent:
                                 mounts this stick's own data
                                 partition, pinned by PARTUUID so
                                 another install's SEVYN_DATA label
                                 is never mounted by mistake)
        /EFI/ubuntu/*.mod, *.lst GRUB modules (GRUB's built-in prefix
                                 is /EFI/ubuntu)

  Why the /EFI/ubuntu copies matter: OVMF boots the removable-media
  fallback path, /EFI/BOOT/BOOTX64.EFI. Shim on that path hands off
  to fbx64.efi, which scans /EFI/*/BOOTX64.CSV, creates a boot entry
  for the first one it finds (here: "ubuntu" -> /EFI/ubuntu/
  shimx64.efi), puts it first in BootOrder, starts it, and resets
  so the firmware boots the entry next time (shim -> fallback ->
  shim -> GRUB). WITHOUT /EFI/ubuntu/shimx64.efi + BOOTX64.CSV,
  fbx64 finds no boot option, prints "Reset System" and resets —
  and the firmware falls back to BOOTX64.EFI again, so the machine
  loops forever. That is exactly what the M7 check saw under TCG
  AND under real KVM (90 s, 70 resets, 0 boots): the reset is
  fbx64's, not shim's, and it is an image-layout bug, not a
  hypervisor quirk — the ESP was missing the whole /EFI/ubuntu
  half of Ubuntu's layout.
        /vmlinuz, /initramfs.cpio.gz   the built image (the bootloader
                                 loads from the ESP — it cannot read
                                 ext4, so the kernel lives here, not
                                 in a slot; see the A/B note below)
        /sevyn-version.txt       the version of that pair — the
                                 installer only installs a pair whose
                                 marker matches the running system,
                                 from the boot disk, so a duplicate-
                                 label internal ESP can never supply
                                 an old system to a clean install
  p2  Sevyn data, ext4, LABEL=SEVYN_DATA, 864 MiB+ (auto-grown)
        /slots/A/ + /slot-state.json (built by make-data-disk.py —
        same layout as the M6 data disk)

Why GRUB, not systemd-boot: Ubuntu's systemd-bootx64.efi ships
UNSIGNED (no certificate table), and so does shimx64.efi — the
signed shim is shimx64.efi.signed.latest. Shim only loads binaries
signed by a key it trusts (firmware db, its built-in Canonical
vendor cert, or a MOK key); an unsigned systemd-boot would be
refused with Secure Boot ON, and signing it ourselves would need a
MOK enrollment on first boot (a manual BIOS-screen step for Kevon).
GRUB is the standard Ubuntu Secure Boot chain (shim → GRUB →
kernel, all Canonical-signed after shim) and needs no BIOS change.

Built rootless (no loop mounts): mkfs.vfat + mtools for the ESP,
mkfs.ext4 + debugfs (via make-data-disk.py) for the data partition,
sgdisk for the GPT, dd to assemble.

A/B note (M9 closes the M7 gap): the updater downloads into the
idle slot on the data partition (M8), and the M9 ESP sync then copies
the new slot's kernel + initramfs onto the ESP (preserving the old
kernel as /vmlinuz.prev) and rewrites grub.cfg with a default entry
for the new slot and a "previous" entry for the good slot — so an
in-place update boots on bare metal, and a twice-failed slot falls
back to the good one. The updater preserves every non-"SevynOS" /
non-"SevynOS (previous)" menuentry verbatim, so the stick's Try /
Install / Portable entries survive a Portable-mode update (they
keep loading /vmlinuz, which the ESP sync updates in place, and
the PARTUUID pin does not change). Until the nightly signing key
is provisioned, the feed ships unsigned and installed systems
refuse it — a new nightly still means a new sevynos.img until then.

Try / Install / Portable (2026-12-15): the stick is no longer only
a portable install whose saved work persists into every boot.
"Try SevynOS" is the default entry: sevyn.live=1 makes init mount
a tmpfs on /data (seeded pristine by the normal first-boot paths)
and never mount any SEVYN_DATA partition, so a Try session writes
nothing to the stick or to an internal install and every Try boot
is clean. "Install SevynOS" is the same live session plus
sevyn.install=1, which the shell turns into auto-opening the
Installer; the installer still sees every target disk and finds
the live ESP on the stick (init records the boot medium in
/run/sevyn-boot-mode — /data is tmpfs, so the mount table alone
cannot name the stick). Both live entries carry
sevyn.onboarding=0 (straight to the desktop, like other live
media) and the stick data partition's PARTUUID pin as an identity
pin only — init does not mount it in live mode. "SevynOS
(Portable)" is the old persistent behavior, now pinned:
sevyn.data=PARTUUID=<this image's p2 GUID>, generated per image
build below and written into both the GPT and grub.cfg, so init
mounts this stick's data even when an internal SevynOS install's
SEVYN_DATA label is also present (the old by-label fallback could
mount the internal /data). Live sessions refuse update apply
(nothing persistent to update): `sevyn update apply` and the
update daemon both refuse with a live-mode message.

To boot the GF65: dd if=sevynos.img of=/dev/sdX bs=4M status=progress
(where sdX is the USB stick — NOT the internal NVMe), boot from USB,
pick Try / Install / Portable. Try and Install do NOT touch the
internal NVMe/Windows install or the stick's saved data.
"""
import argparse
import math
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

ESP_TYPE = "C12A7328-F81F-11D2-BA4B-00A0C93EC93B"
# ESP-root version marker beside /vmlinuz + /initramfs.cpio.gz:
# the installer only installs a pair whose marker matches the
# running system, from the boot disk.
ESP_VERSION_FILE = "sevyn-version.txt"
LINUX_TYPE = "0FC63DAF-8483-4772-8E79-3D69D8477DE4"
SECTOR = 512
ALIGN_SECTORS = 2048  # 1 MiB


def run(cmd, env=None, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, env=env, **kw)
    if r.returncode != 0:
        print(f"command failed: {' '.join(map(str, cmd))}", file=sys.stderr)
        print(r.stdout, file=sys.stderr)
        print(r.stderr, file=sys.stderr)
        raise SystemExit(1)
    return r


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def version_marker_text(version, kern_sha256, initrd_sha256,
                        rootfs_sha256=None):
    """Contents of the hash-bound ESP version marker.

    ESP slice 2: when the ESP initramfs is the boot-only image,
    the marker also binds the rootfs in the data slot
    (rootfs_sha256) so the installer can verify the rootfs it
    copies off the boot stick's data partition. The line is
    optional: a full-initramfs pair needs no rootfs."""
    text = (f"version={version.strip()}\n"
            f"vmlinuz_sha256={kern_sha256}\n"
            f"initramfs_sha256={initrd_sha256}\n")
    if rootfs_sha256:
        text += f"rootfs_sha256={rootfs_sha256}\n"
    return text


def build_grub_cfg(data_partuuid):
    """The stick boot menu: Try (default, clean/live), Install
    (live + Installer auto-open), Portable (persistent, pinned).

    Every entry carries sevyn.data=PARTUUID=<data_partuuid>: in
    Portable mode it is the mount pin (init mounts exactly this
    stick's data partition, never another install's SEVYN_DATA
    label); in the live entries it is an identity pin only — init
    mounts tmpfs on /data and does not touch the pinned partition,
    but records it in /run/sevyn-boot-mode so the installer can
    still tell which disk is the boot stick (and never offer it as
    an install target). The live entries skip onboarding
    (sevyn.onboarding=0): a Try/Install session goes straight to
    the desktop. Timeout 10s so the menu is actually visible and
    choosable; the default is Try, the entry that writes nothing.
    """
    pin = f"sevyn.data=PARTUUID={data_partuuid}"
    return (
        "# SevynOS boot menu (GRUB, loaded by shim under Secure Boot).\n"
        "# Try = clean live session (nothing is saved). Install = live\n"
        "# session with the Installer opened. Portable = this stick's\n"
        "# own saved data, pinned by PARTUUID.\n"
        "set timeout=10\n"
        "set default=0\n"
        "menuentry \"Try SevynOS\" {\n"
        f"    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A "
        f"sevyn.live=1 sevyn.onboarding=0 {pin}\n"
        "    initrd /initramfs.cpio.gz\n"
        "}\n"
        "menuentry \"Install SevynOS\" {\n"
        f"    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A "
        f"sevyn.live=1 sevyn.install=1 sevyn.onboarding=0 {pin}\n"
        "    initrd /initramfs.cpio.gz\n"
        "}\n"
        "menuentry \"SevynOS (Portable)\" {\n"
        f"    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A "
        f"{pin}\n"
        "    initrd /initramfs.cpio.gz\n"
        "}\n")


def sgdisk_args(out, esp_start, esp_end, data_start, data_end,
                esp_partuuid, data_partuuid):
    """The GPT creation command. Both partition GUIDs are chosen by
    the caller (per image build) instead of sgdisk inventing them,
    because grub.cfg must carry the data partition's PARTUUID pin
    and the ESP is assembled before the GPT exists."""
    return ["sgdisk", "--clear",
            f"--new=1:{esp_start}:{esp_end}",
            f"--typecode=1:{ESP_TYPE}",
            "--change-name=1:EFI System",
            f"--partition-guid=1:{esp_partuuid}",
            f"--new=2:{data_start}:{data_end}",
            f"--typecode=2:{LINUX_TYPE}",
            "--change-name=2:Sevyn data",
            f"--partition-guid=2:{data_partuuid}",
            str(out)]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kernel", required=True)
    ap.add_argument("--initramfs", required=True)
    ap.add_argument("--rootfs", default=None,
                    help="rootfs.cpio.zst for the data slot "
                         "(ESP slice 2: ESP carries kernel + "
                         "boot-only initramfs, the data slot "
                         "carries the rootfs)")
    ap.add_argument("--version", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--esp-mb", type=int, default=2048)
    ap.add_argument("--data-mb", type=int, default=864)
    ap.add_argument("--make-data-disk", default=None)
    ap.add_argument("--seed-dir", default=None,
                    help="host directory tree to seed onto the data "
                         "partition, preserving relative paths "
                         "(forwarded to make-data-disk.py)")
    ap.add_argument("--sysroot", default="/")
    args = ap.parse_args()

    kernel = Path(args.kernel)
    initramfs = Path(args.initramfs)
    rootfs = Path(args.rootfs) if args.rootfs else None
    out = Path(args.out)
    for p in (kernel, initramfs, rootfs):
        if p is None:
            continue
        if not p.is_file():
            print(f"missing: {p}", file=sys.stderr)
            return 1
    make_data_disk = Path(args.make_data_disk or
                          Path(__file__).with_name("make-data-disk.py"))
    if not make_data_disk.is_file():
        print(f"missing: {make_data_disk}", file=sys.stderr)
        return 1
    sysroot = Path(args.sysroot)
    # The SIGNED shim (Microsoft-signed). shimx64.efi itself is
    # UNSIGNED — OVMF refuses it with Secure Boot ON ("Access
    # Denied"); the signed one is shimx64.efi.signed.latest.
    shim = sysroot / "usr/lib/shim/shimx64.efi.signed.latest"
    # The Canonical-signed GRUB (shim trusts it via its built-in
    # Canonical vendor cert). Ubuntu's systemd-boot is unsigned and
    # cannot be chainloaded by shim under Secure Boot.
    grub = sysroot / "usr/lib/grub/x86_64-efi-signed/grubx64.efi.signed"
    grub_mods = sysroot / "usr/lib/grub/x86_64-efi"
    grub_font = sysroot / "usr/share/grub/unicode.pf2"
    mmx = sysroot / "usr/lib/shim/mmx64.efi"
    fbx = sysroot / "usr/lib/shim/fbx64.efi"
    # fbx64.efi reads this to create the "ubuntu" boot entry (see the
    # layout note above): "shimx64.efi,ubuntu,,This is the boot entry
    # for ubuntu". Without it fbx64 finds no boot option and resets
    # forever — the M7 reset loop (TCG and KVM alike).
    csv = sysroot / "usr/lib/shim/BOOTX64.CSV"
    for p in (shim, grub, mmx, fbx, csv):
        if not p.is_file():
            print(f"missing bootloader file: {p}", file=sys.stderr)
            print("hint: install shim-signed + grub-efi-amd64-signed in "
                  "the sysroot", file=sys.stderr)
            return 1
    if not grub_mods.is_dir():
        print(f"missing GRUB modules dir: {grub_mods}", file=sys.stderr)
        print("hint: install grub-efi-amd64 in the sysroot", file=sys.stderr)
        return 1

    tmp = Path(tempfile.mkdtemp(prefix="sevynos-disk-"))
    try:
        return build(tmp, args, kernel, initramfs, make_data_disk, sysroot,
                     shim, grub, grub_mods, grub_font, mmx, fbx, csv)
    finally:
        # A failed run must not leave a ~1.5 GiB temp dir behind
        # (on a 512M /tmp tmpfs that also breaks the NEXT run).
        shutil.rmtree(tmp, ignore_errors=True)


def build(tmp, args, kernel, initramfs, make_data_disk, sysroot,
          shim, grub, grub_mods, grub_font, mmx, fbx, csv):
    out = Path(args.out)
    esp_img = tmp / "esp.img"
    data_img = tmp / "data.img"
    # Partition GUIDs are generated per image build (not fixed
    # constants: two sticks from different builds must not share a
    # PARTUUID, or the pin cannot tell them apart) and pinned into
    # grub.cfg below, so Portable mode mounts THIS stick's data
    # partition even beside an internal SevynOS install.
    esp_partuuid = str(uuid.uuid4()).upper()
    data_partuuid = str(uuid.uuid4()).upper()
    print(f"partition GUIDs: ESP {esp_partuuid} data {data_partuuid}")

    # --- ESP (FAT32) ---------------------------------------------------
    esp_sectors = args.esp_mb * 1024 * 1024 // SECTOR
    print(f"ESP: {args.esp_mb} MiB FAT32")
    run(["mkfs.vfat", "-F", "32", "-C", "-n", "SEVYNESP",
         str(esp_img), str(args.esp_mb * 1024)])
    mtools_env = dict(os.environ, MTOOLS_SKIP_CHECK="1")
    for d in ("::/EFI", "::/EFI/BOOT", "::/EFI/ubuntu"):
        run(["mmd", "-i", str(esp_img), d], env=mtools_env)
    for src, dst in [
        (shim, "::/EFI/BOOT/BOOTX64.EFI"),
        (grub, "::/EFI/BOOT/grubx64.efi"),
        (mmx, "::/EFI/BOOT/MokManager.efi"),
        (fbx, "::/EFI/BOOT/fbx64.efi"),
        # Standard Ubuntu layout: shim + GRUB (+ MokManager + the CSV
        # fbx64 reads) in /EFI/ubuntu. Without shimx64.efi and
        # BOOTX64.CSV here, fbx64 finds no boot option and resets
        # forever (the M7 loop) — see the module docstring.
        (shim, "::/EFI/ubuntu/shimx64.efi"),
        (grub, "::/EFI/ubuntu/grubx64.efi"),
        (mmx, "::/EFI/ubuntu/mmx64.efi"),
        (csv, "::/EFI/ubuntu/BOOTX64.CSV"),
        (kernel, "::/vmlinuz"),
        (initramfs, "::/initramfs.cpio.gz"),
    ]:
        run(["mcopy", "-i", str(esp_img), str(src), dst], env=mtools_env)
    # GRUB's built-in prefix is /EFI/ubuntu: grub.cfg + the modules
    # live there. The kernel cmdline: console=tty0 first, ttyS0 last
    # — the kernel logs to both, and /dev/console is the LAST console
    # listed, so the init's output goes to the serial (the harness
    # reads it) while the GF65's display still shows the kernel boot
    # messages.
    # Version marker beside the pair (see docstring): written
    # from the same --version the slot-state is stamped with.
    version_marker = tmp / ESP_VERSION_FILE
    version_marker.write_text(version_marker_text(
        args.version, sha256_file(kernel), sha256_file(initramfs),
        sha256_file(Path(args.rootfs)) if getattr(args, "rootfs", None)
        else None))
    run(["mcopy", "-i", str(esp_img), str(version_marker),
         "::/" + ESP_VERSION_FILE], env=mtools_env)
    grub_cfg = tmp / "grub.cfg"
    grub_cfg.write_text(build_grub_cfg(data_partuuid))
    run(["mcopy", "-i", str(esp_img), str(grub_cfg), "::/EFI/ubuntu/grub.cfg"],
        env=mtools_env)
    # GRUB modules + lists, one mcopy for the lot (GRUB loads what it
    # needs from its prefix dir on demand).
    mod_files = sorted(
        str(p) for p in grub_mods.iterdir()
        if p.suffix in (".mod", ".lst") or p.name in ("moddep.lst",))
    run(["mcopy", "-i", str(esp_img), *mod_files, "::/EFI/ubuntu/"],
        env=mtools_env)
    if grub_font.is_file():
        run(["mcopy", "-i", str(esp_img), str(grub_font),
             "::/EFI/ubuntu/unicode.pf2"], env=mtools_env)
    r = run(["mdir", "-i", str(esp_img), "-/", "::"], env=mtools_env)
    # mdir shows 8.3 names in columns ("BOOTX64  EFI") and long names
    # after the short name ("MOKMAN~1 EFI ... MokManager.efi"), so the
    # needles are substrings that match either form. All-lowercase
    # 8.3 names (grub.cfg, linux.mod) are stored WITHOUT a long-name
    # entry, so they show as "grub     cfg" — no dot — and cannot be
    # needle-checked here; they get targeted mdir checks below.
    for needle in ("BOOTX64", "grubx64", "MokManager", "fbx64",
                   "shimx64", "vmlinuz", "initramfs"):
        assert needle in r.stdout, f"ESP missing {needle}:\n{r.stdout}"
    # Targeted existence checks (mdir exits non-zero if the file is
    # missing, and run() raises on that). The /EFI/ubuntu half is
    # the one fbx64 needs — assert it explicitly, since a missing
    # shimx64.efi/BOOTX64.CSV there is the silent M7 reset loop.
    for p in ("::/EFI/ubuntu/grub.cfg", "::/EFI/ubuntu/linux.mod",
              "::/EFI/ubuntu/normal.mod", "::/EFI/ubuntu/shimx64.efi",
              "::/EFI/ubuntu/grubx64.efi", "::/EFI/ubuntu/mmx64.efi",
              "::/EFI/ubuntu/BOOTX64.CSV"):
        run(["mdir", "-i", str(esp_img), p], env=mtools_env)
    print("ESP ready")

    # --- Data partition (ext4, LABEL=SEVYN_DATA) ------------------------
    print(f"data partition: {args.data_mb} MiB ext4 (LABEL=SEVYN_DATA)")
    data_disk_cmd = [sys.executable, str(make_data_disk),
                     "--kernel", str(kernel), "--initramfs", str(initramfs)]
    if getattr(args, "rootfs", None):
        data_disk_cmd += ["--rootfs", str(args.rootfs)]
    data_disk_cmd += [
                     "--version", args.version, "--out", str(data_img),
                     "--size-mb", str(args.data_mb), "--label", "SEVYN_DATA"]
    if args.seed_dir is not None:
        data_disk_cmd += ["--seed-dir", str(args.seed_dir)]
    run(data_disk_cmd)
    data_sectors = math.ceil(data_img.stat().st_size / SECTOR)

    # --- GPT + assembly -------------------------------------------------
    esp_start = ALIGN_SECTORS
    esp_end = esp_start + esp_sectors - 1
    data_start = esp_end + 1
    data_end = data_start + data_sectors - 1
    total_sectors = data_end + 1 + ALIGN_SECTORS  # trailing slack for the backup GPT
    print(f"disk image: {total_sectors * SECTOR // (1024 * 1024)} MiB "
          f"(ESP {esp_start}..{esp_end}, data {data_start}..{data_end})")
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "wb") as f:
        f.truncate(total_sectors * SECTOR)
    run(sgdisk_args(out, esp_start, esp_end, data_start, data_end,
                    esp_partuuid, data_partuuid))
    run(["dd", f"if={esp_img}", f"of={out}", "bs=512",
         f"seek={esp_start}", "conv=notrunc", "status=none"])
    run(["dd", f"if={data_img}", f"of={out}", "bs=512",
         f"seek={data_start}", "conv=notrunc", "status=none"])

    # --- Verify ----------------------------------------------------------
    r = run(["sgdisk", "-p", str(out)])
    assert "EFI System" in r.stdout and "Sevyn data" in r.stdout, \
        f"partition table wrong:\n{r.stdout}"
    run(["sgdisk", "-v", str(out)])
    # The PARTUUID pin in grub.cfg must be the GUID actually in the
    # GPT — a mismatch boots Portable into the fail-loud pin-missing
    # path. Read p2's GUID back and compare (case-insensitive:
    # sgdisk prints uppercase).
    r = run(["sgdisk", "-i", "2", str(out)])
    assert data_partuuid in r.stdout.upper(), \
        f"data PARTUUID {data_partuuid} not in GPT:\n{r.stdout}"
    esp_off = esp_start * SECTOR
    r = run(["mdir", "-i", f"{out}@@{esp_off}", "-/", "::"], env=mtools_env)
    for needle in ("BOOTX64", "grubx64", "MokManager", "fbx64",
                   "shimx64", "vmlinuz", "initramfs"):
        assert needle in r.stdout, f"assembled ESP missing {needle}:\n{r.stdout}"
    for p in ("::/EFI/ubuntu/grub.cfg", "::/EFI/ubuntu/linux.mod",
              "::/EFI/ubuntu/normal.mod", "::/EFI/ubuntu/shimx64.efi",
              "::/EFI/ubuntu/grubx64.efi", "::/EFI/ubuntu/mmx64.efi",
              "::/EFI/ubuntu/BOOTX64.CSV"):
        run(["mdir", "-i", f"{out}@@{esp_off}", p], env=mtools_env)
    print(f"disk image ready: {out} "
          f"({total_sectors * SECTOR // (1024 * 1024)} MiB)")
    print("boot it: dd if=sevynos.img of=/dev/sdX bs=4M status=progress "
          "(sdX = the USB stick, NOT the internal disk)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
