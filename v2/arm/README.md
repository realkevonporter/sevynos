# SevynOS ARM port

Started 2026-12-21 on Kevon's order: desktop is ~80%, so ARM starts now
and desktop changes harmonize both systems instead of forking later.
No hardware purchases in A0.

## Principle

One shared core, per-form-factor shells. Every desktop change from now
on must be arch-neutral or explicitly gated: no x86_64 assumptions in
shell, apps, `.sevyn` bundles, Store, agent actions, or image scripts.

## Targets (in order — phone first, Kevon 2026-12-21)

1. **Phone (aarch64)** — first boot target: Kevon's **Galaxy Note 10**
   (variant/carrier TBD — A1 starts by identifying it). Core = texts +
   calls first. Variant decides feasibility:
   - `SM-N970F` (international, Exynos 9825): bootloader unlockable via
     OEM-unlock toggle — the workable path. Mali-G76 GPU (Panfrost is
     immature; expect software rendering first), Exynos modem.
   - `SM-N970U`/`SM-N970U1` (US carrier/unlocked, Snapdragon 855):
     bootloader locked, no OEM-unlock toggle — custom boot image is
     effectively impossible without an exploit. Adreno 640 would be
     the better GPU (Freedreno) if it were unlockable; it isn't.
   - `SM-N9700` (China, Snapdragon) / `SM-N970N` (Korea, Exynos):
     unlock varies; verify on-device.
   - Note 10 5G is `SM-N971*`, same split.
   All variants: Knox warranty bit trips permanently on custom images,
   modem/telephony drivers are the long pole. **Ask Kevon for the
   model number (Settings → About phone) and carrier before any
   flashing step.** Nothing gets flashed until exact variant, unlock
   state, and a stock-firmware (Odin) recovery path are in hand — no
   bricking the test phone. If it is a US Snapdragon unit, A1 pivots:
   phone shell developed against QEMU/aarch64 + Pi hardware, Note 10
   stays stock.
2. **Raspberry Pi 4/5 (aarch64)** — V3D/Mesa GPU, HDMI, USB,
   redistributable Wi-Fi/BT firmware; doubles as the TV-stick /
   Sevyn Auto prototype.
3. **TV stick / box (aarch64)** — same image family, TV shell (left rail).
4. **Tablet** — touch shell variant of desktop.

## Slices

- **A0 (this slice):** CI arm64 build of Genesis + RN host core, QEMU
  aarch64 smoke, arch-neutrality audit gate. No device needed.
- **A1 (this slice):** Phone shell on QEMU + Pi path. Kevon's Note 10
  is `SM-N970U1` rev 8 — bootloader unlock is impossible (no official
  flow, paid token only worked on rev <=5), so it stays stock, no
  flashing. A1 ships the phone shell in the shared core
  (`v2/shell/src/PhoneShell.tsx` + `phone-shell-model.js`: lock /
  home / texts+calls core, responsive phone tokens derived from the
  shared tokens, honest `no-modem` telephony), a `phone.js` bundle
  entry, QEMU aarch64 smoke in CI, and the Pi image layout planner
  (`pi-image-layout.py`: FAT32 firmware + A/B rootfs + data, dry-run).
- **A2 (this slice):** Pi 4/5 bootable image builder
  (`build-pi-image.py`: pinned raspberrypi/firmware commit, FAT32
  firmware + A/B rootfs + data GPT image, config/cmdline init to
  phone lock/home, staged arm64 Genesis + RN host + phone bundle,
  manifest with firmware/staged sha256; CI builds + GPT-verifies
  with honestly-labeled offline placeholder firmware — Pi hardware
  boot not claimed until a Pi exists). Phone shell polish: live
  clock/date, passcode pad via host `Sevyn.verifyPasscode` (host
  lockout), real shared app icons, BlurView glass dock, shared
  Wallpaper, honest battery (absent on QEMU = no fake %). Hermes
  arm64 CI job via `build-deps.sh` (aarch64 hermesc assert, phone
  bytecode compile). QEMU aarch64 geometry/layout proof (full
  framebuffer screenshot not claimed). Note 10 stays stock.
- **A3 (this slice):** TV shell (`TvShell.tsx`: left-rail launcher,
  D-pad focus model, overscan-safe layout, media apps first) +
  tablet touch shell (`TabletShell.tsx`: larger targets, glass
  dock, split-view-ready, on-screen keyboard hook), both shared
  tokens/theme/icons/Wallpaper, `tv.js`/`tablet.js` bundle entries.
  Pi Wi-Fi staging (`pi-wifi-staging.py`: brcmfmac firmware list +
  credential-free wpa template, missing firmware reported honestly).
  Store per-arch variants (`store-arch.py`: pure-RN `.sevyn` installs
  everywhere, native bundles refused on arch mismatch, install
  smoke validator). OnePlus 6T A6013 bring-up path
  (`oneplus6t/`: mainline kernel config fragment, SDM845 DT,
  freedreno, ModemManager/QMI, fastboot boot-image plan + recovery;
  no purchase, no flashing, hardware not proven).
- **A4 (this slice):** ModemManager/QMI telephony backend
  (`telephony-backend.py` + `createMmcliTelephony`: send/call/answer/
  hangup/messages/signal, honest `no-modem`, VoLTE audio labeled
  unproven until 6T hardware), OnePlus 6T boot image v2 builder/
  verifier in CI (`oneplus6t/build-boot-image.py`, synthetic payload
  proof, `fastboot boot` RAM-first, no purchase/flashing), multi-arch
  nightly feeds (`multi-arch-feed.py`, `make-v2-feed.py --arch`,
  updater arch-mismatch refusal in `sevyn-updated.c`), Store per-arch
  variants live via `store-arch.py`, harmony audit
  (`harmony-audit.py`: shared tokens/theme/icons/Wallpaper, arch
  baseline held). Pi/6T hardware boot still owed hardware.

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

Not proven by A0: Hermes/Yoga/WPE arm64 builds, phone GPU/boot.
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
  (ESP/GRUB on x86, Android boot image on phone, Pi firmware
  partition on Pi).
- Store: pure-RN `.sevyn` bundles are arch-neutral (Hermes bytecode)
  and install everywhere; bundles with native code declare `arch` in
  the manifest and the catalog serves per-arch variants under one
  listing.
