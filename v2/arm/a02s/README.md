# SevynOS on Galaxy A02s (SM-A025U, a02q) — port plan

Kevon unlocked 2026-12-30; OEM toggle greyed = VaultKeeper full unlock.
2 GB RAM, Snapdragon 450 (MSM8937 family), 720×1600 PLS LCD, 32 GB,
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

## Boot image
Android boot header (v2 assumed; **must confirm from stock boot.img**
— page size, header version, kernel/ramdisk/dtb offsets, cmdline).
Builder/parser written (`tools/mkbootimg.py`, round-trip verified).
`vbmeta` must be flashed disabled (AVB off) before custom boot —
standard a02q practice (vbmeta_disabled), then wipe.
Artifacts built: initramfs.cpio.gz (real), boot-PLACEHOLDER.img
(synthetic kernel, **NOT FLASHABLE**, proves format only).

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
