# SevynOS on Galaxy A02s (SM-A025U, a02q) — port plan

Kevon unlocked 2026-12-30; OEM toggle greyed = VaultKeeper full unlock.
2 GB RAM, Snapdragon 450 (MSM8953, DTB-confirmed), 720×1600 PLS LCD, 32 GB,
dynamic partitions, stock Android 12, downstream kernel 4.9.227.
Knox is tripped permanently. Nothing flashed yet.

## Answer first: native flash tool, no Heimdall port
Yes — built `sevyn-flash`, clean Rust, zero dependencies:
- Download Mode protocol directly over USB bulk via kernel usbfs
  ioctls (`/dev/bus/usb`), which SevynOS already has. No libusb,
  no Heimdall code, protocol from the public wire format only
  (ODIN→LOKE handshake, 1024-byte control packets, PIT download,
  sequenced 1 MiB part flash with acks).
- PIT parser (magic 0x12349876, 132-byte entries), partition size
  checks, SHA-256 verification, mock-device protocol tests (5 pass).
- Safety gates: model allowlist (SM-A025U only), BOOT/RECOVERY/
  VBMETA/DTBO/SUPER/USERDATA/CACHE allowed, BOOTLOADER/EFS/RADIO/
  PARAM/PIT/TZSW blocked, dry-run default, `--yes` + verified stock
  restore (BL/AP/CP/CSC + sha256sums) required before any write.
- CLI today (`detect|pit|verify-stock|flash`); `sevyn flash` verb +
  Store/GUI front-end is a thin wrapper over the same binary —
  GUI spec in `device/gui-spec.md`. Protocol still needs proof
  against the real phone in Download Mode (read-only `pit` first).

## Kernel strategy (two tracks)
1. **Milestone 1 — downstream first.** Samsung 4.9 kernel + stock
   DTB/DTBO from the stock boot image, SevynOS initramfs (Rust init,
   aarch64 static, built: 449 KB) as ramdisk. Display/touch/WiFi/
   modem drivers all exist downstream; we change userspace only.
   Proves boot chain + USB shell fastest, lowest brick risk.
2. **Milestone 2 — mainline.** msm8937 mainline is real (postmarketOS
   qcom-msm89x7: display/touch/WiFi/BT/modem work on generic devices),
   but a02q has no mainline DTS, panel variant unknown, and generic
   msm89x7 needs lk2nd for panel selection — Samsung's bootloader
   doesn't give us that path. Mainline is the long-term home
   (Genesis/KMS, Freedreno Adreno 506), not the first boot.

## Boot image (milestone 2, built 2026-12-30, NOT yet flashed)
Stock header CONFIRMED from A025USQS6CXK1 boot.img: v2, page 2048,
kernel 0x80008000, ramdisk 0x82000000, tags 0x81e00000, dtb 0x81f00000,
name SRPTJ19A006, os_version 0x1800018b, 64MiB partition image.
First flashable image: stock kernel.gz + stock DTB (byte-identical,
sha256-verified) + SevynOS initramfs (Rust init: raw-syscall mount —
no /bin/mount exists in initramfs — MDSS fb0 display test, USB ACM
shell ttyGS0), stock cmdline + sevyn.a02s=m2. sha256 daeb051e...
vbmeta-disabled.img: AVB flags=3 (hashtree+verification off), 4096B,
sha256 3e679bb0... (`mkvbmeta.py`).
sevyn-flash: multi-partition one-session flash (BOOT+VBMETA, reboot
once, all gates before any write), offline dry-run, streaming sha256
stock verify (whole-file read OOM-killed on 3.2GB AP — fixed).
Dry-run verified with real stock firmware. Next: PIT read-only on
device, then Kevon flashes BOOT+VBMETA only. Steps in package
FLASH-STEPS.md (artifacts local, firmware never committed).

## Milestones
- M0 (done): unlock verified; flash tool + init + boot builder built/tested.
- M1: stock firmware downloaded + sha256 verified; `sevyn-flash pit`
  read-only against phone; stock boot.img parsed (header truth).
- M2: vbmeta disabled + SevynOS boot.img (downstream kernel + our
  initramfs) flashed to BOOT; kernel boots, init logs, USB serial shell.
- M3: framebuffer/DRM console, touch input, WiFi (WCNSS), Genesis
  phone shell on screen.
- M4: modem (ModemManager/QMI), audio, battery/charging, suspend.
- M5: mainline kernel track, A/B updates, Store per-arch.

## Risks
- No stock restore in hand yet = **no flashing**. Bootloader rev
  (up to 6) blocks downgrade; restore must match rev.
- Wrong boot header params = bootloop (recoverable via Download
  Mode + stock AP flash, as long as bootloader/EFS untouched).
- 2 GB RAM: Genesis + RN host must fit; phone shell budget tight.
- Panel/touch variants differ across a02q units (TWRP reports).
- Modem/VoLTE on US carrier firmware: unproven, long pole.

## Exact Kevon steps when ready (M1)
1. Settings → About → Software: photo build number (bootloader rev).
2. Download stock SM-A025U firmware matching that rev (BL/AP/CP/CSC).
3. Phone in Download Mode, plug into SevynOS, run `sevyn flash pit`
   (read-only) — send output/photo.
Nothing writes to the phone until M1 gates pass.
