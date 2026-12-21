# SevynOS ARM port

Started 2026-12-21 on Kevon's order: desktop is ~80%, so ARM starts now
and desktop changes harmonize both systems instead of forking later.
No hardware purchases in A0.

## Principle

One shared core, per-form-factor shells. Every desktop change from now
on must be arch-neutral or explicitly gated: no x86_64 assumptions in
shell, apps, `.sevyn` bundles, Store, agent actions, or image scripts.

## Targets (in order)

1. **Raspberry Pi 4/5 (aarch64)** — first boot target. V3D/Mesa GPU,
   HDMI, USB, redistributable Wi-Fi/BT firmware; doubles as the TV-stick
   / Sevyn Auto prototype.
2. **TV stick / box (aarch64)** — same image family, TV shell (left rail).
3. **Tablet** — touch shell variant of desktop.
4. **Phone** — last; core = texts + calls first. Modem/telephony is
   the long pole, not the shell.

## Slices

- **A0 (this slice):** CI arm64 build of Genesis + RN host core, QEMU
  aarch64 smoke, arch-neutrality audit gate. No device needed.
- **A1:** Pi 4/5 image — firmware partition (FAT32: start4.elf,
  fixup4.dat, config.txt, cmdline.txt), arm64 kernel + DTBs,
  initramfs, Genesis to lock screen on HDMI.
- **A2:** Shell + dock + RN apps on Pi, Wi-Fi, Store install.
- **A3:** TV shell on Pi/stick; tablet touch shell.
- **A4:** Phone shell + telephony core (texts/calls).

## A0: what CI proves

`.github/workflows/v2-arm.yml`, two jobs:

- **arm64-native** (`ubuntu-24.04-arm`): arch-neutrality audit check;
  `cargo build` of `v2/rn/host-rs` (RN host + relay); fetch the pinned
  Genesis tree (`v2/image/fetch-genesis.sh`, digest-verified) and
  `cargo build` the compositor with the same apt deps as Genesis CI;
  assert both binaries are aarch64 ELF.
- **qemu-aarch64-smoke** (`ubuntu-24.04`): cross-build `host-rs` for
  `aarch64-unknown-linux-gnu` and run the RN host stub under
  `qemu-aarch64` — proves the cross toolchain + emulator path A1's
  boot smoke will use.

Not proven by A0: Hermes/Yoga/WPE arm64 builds, V3D GBM, Pi boot.
Those are A1.

## Arch-neutrality audit

`arch-neutrality-audit.py` counts x86_64/amd64 assumptions in the image
scripts and update daemon. Baseline at A0: **648 hits in 23 files**,
heaviest `v2/image/build-genesis-image.sh` (117). The counts are frozen
in `arch-baseline.json`; CI fails if any count grows or a new file
gains x86 assumptions. Counts only go down, as scripts gain arch gating
(a `$MULTIARCH`/`$ARCH` variable instead of hardcoded
`x86_64-linux-gnu` paths, GRUB EFI gated to x86, Pi firmware partition
on arm64).

## Multi-arch nightly manifest (design, A1 implements)

Today: one feed, `nightly/updates-v2.json`, x86_64 only. Design:

- Per-arch feeds: `nightly/updates-v2-x86_64.json` and
  `nightly/updates-v2-aarch64.json`, same schema plus a top-level
  `"arch"` field; the existing `updates-v2.json` stays as the x86_64
  alias so shipped devices keep updating.
- `sevyn-updated` selects the feed by its own build arch (compile-time
  constant, never by probing the manifest) and refuses a manifest whose
  `"arch"` does not match — an arm64 image can never be offered to an
  x86 device or vice versa.
- A/B slot layout is arch-neutral; only the boot partition differs
  (ESP/GRUB on x86, Pi firmware partition on Pi).
- Store: pure-RN `.sevyn` bundles are arch-neutral (Hermes bytecode)
  and install everywhere; bundles with native code declare `arch` in
  the manifest and the catalog serves per-arch variants under one
  listing.
