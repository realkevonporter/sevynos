# SevynOS ARM Emulator — true QEMU ARM

Kevon, 2026-12-21: **true QEMU ARM first** (not simulator-first).
`qemu-system-aarch64` boots the real aarch64 SevynOS guest —
kernel + initramfs with Genesis (DRM/KMS on virtio-gpu) + RN host
(Hermes) running the phone shell at 384×832 — inside the Emulator
app's phone frame on the desktop.

## Honest performance

On an x86_64 host (GF65) KVM cannot accelerate a foreign
architecture: the guest runs under **TCG software emulation —
slow, for boot verification**. Boot takes minutes; input lags.
On an aarch64 host with `/dev/kvm` the same profile is
near-native. The app/CLI label is computed from the actual host
(`accel()` in `sevyn_emulator.py`), never assumed.

## Pieces

| Piece                | Path                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| Engine + CLI backend | `sevyn_emulator.py` (profiles, QEMU argv, QMP, pack install)                                    |
| RFB client           | `rfb.py` (framebuffer + pointer/key over QEMU's VNC unix socket)                                |
| Guest builder        | `build-guest-image.py` (kernel + initramfs: busybox init → seatd → Genesis → RN host phone.hbc) |
| Pack builder         | `build-pack.py` (on-demand pack tarball, sha256 manifest)                                       |
| Emulator app         | `v2/apps/src/Emulator.tsx` (phone frame, controls, tap grid, passcode keys, agent actions)      |
| CLI verb             | `sevyn emulator …` in `v2/update/sevyn.c` (thin forwarder to the engine)                        |
| CI proof             | `.github/workflows/v2-emulator.yml` (unit / guest-arm64 / boot-tcg screenshot)                  |

## Packaging

QEMU + guest are an **on-demand pack**, never in the base image
(initramfs ~473 MiB vs 476 MiB baseline). Install:
`sevyn emulator install-pack` (no arguments: downloads the
baked default pack for the host arch, sha256-verified — the
user never types a URL/hash; custom packs still take
`<file-or-url> --sha256 <hash>`) →
`/var/lib/sevyn/packs/arm-emulator`. Profiles (per-device disk,
state, serial log) live in `/var/lib/sevyn/emulators/<id>/`; the
profile disk mounts as guest `/data` and persists passcode/apps
across runs. The Emulator app itself is a standalone Store bundle
(`emulator.sevyn`, `make-bundles.py --emulator-hbc`).

## QEMU machine

```
qemu-system-aarch64 -machine virt,gic-version=3 -cpu cortex-a72
  -accel tcg,thread=multi        (kvm + -cpu host on ARM hosts)
  -m 2048 -smp 2
  -kernel guest/Image -initrd guest/initramfs.cpio.gz
  -append "console=ttyAMA0 sevyn.shell=phone sevyn.emulator=1"
  -device virtio-gpu-pci,xres=384,yres=832
  -device virtio-tablet-pci -device virtio-keyboard-pci
  -netdev user,id=net0 -device virtio-net-pci,netdev=net0
  -device virtio-blk-pci (profile disk -> /data)
  -display vnc=unix:<profile>/vnc.sock
  -qmp unix:<profile>/qmp.sock -serial file:<profile>/serial.log
```

Direct kernel boot on `virt` — no UEFI/edk2 needed. Guest init
prints `SEVYN_EMULATOR_LOCK_READY` on serial when the phone lock
screen is up; CI asserts that marker plus a non-blank 384×832 RFB
screenshot.

## CLI

```
sevyn emulator pack-status
sevyn emulator install-pack   # no args = default pack
sevyn emulator install-pack <file-or-url> --sha256 <hash>
sevyn emulator create|list|start|stop|status <id>
sevyn emulator screenshot|frame <id> [--out <png>]
sevyn emulator tap <id> <x> <y>   sevyn emulator key <id> <name>
sevyn emulator power|reset <id>   sevyn emulator reset-profile|delete <id>
sevyn emulator log <id> [--lines n]
```

All verbs print one JSON object; errors are `{"error": …}` with a
non-zero exit. No pack installed is an honest
`pack-not-installed` (exit 3 from the `sevyn` verb), never a fake
boot.

## Not proven here

- GF65 interactive performance / frame polling feel (device proof
  owed; TCG label stands until measured).
- Pi / OnePlus 6T hardware boot (separate A2/A4 hardware debt).
- Store listing live + pack hosting URL (publish step, separate
  from this code landing).
