# OnePlus 6T (A6013) bring-up path — ARM A3

Target chosen 2026-12-21: factory-unlocked **OnePlus 6T A6013**
(~$110–135 used), Snapdragon 845 + Adreno 630 — the most mature
mainline-Linux phone platform (freedreno/Turnip Mesa, postmarketOS
"community" tier, SMS + mobile data working). **Not purchased yet.
No flashing until the device is in hand, OEM-unlocking is verified
on in Developer options (seller photo before paying), and a stock
recovery path is downloaded.** Kevon's Note 10 `SM-N970U1` rev 8
stays stock — unlock is impossible on it.

Avoid: T-Mobile 6T (unlock-token hassle unless converted), Verizon
Pixels and T-Mobile OnePlus 9 (bootloader traps).

## Path

1. **Bootloader**: `fastboot oem unlock` on A6013 (wipes userdata).
2. **Kernel**: mainline arm64, `sdm845-oneplus-fajita.dtb` (upstream
   DT for the 6T), config fragment in `kernel.config` — DRM/MSM +
   freedreno, panel/touch, ath10k Wi-Fi, QMI modem, USB gadget for
   early shell access, UFS storage.
3. **GPU**: Mesa freedreno (Adreno 630) — Genesis compositor on
   KMS/GBM exactly as desktop; software rendering is the fallback,
   not the plan.
4. **Telephony**: ModemManager + QMI (libqmi) — SMS/data proven on
   mainline; US voice rides VoLTE/IMS and is carrier-gated, so call
   audio is labeled unproven until tested on a real SIM. The phone
   shell's `createTelephony(modem)` gets its real backend here;
   until then it rejects `no-modem` honestly.
5. **Boot image**: Android boot image v2 (`boot-image.py` prints the
   mkbootimg plan: kernel + initramfs + DTB, cmdline with A/B slot
   + phone shell). Test with `fastboot boot` (RAM only, nothing
   written) before any `fastboot flash`.
6. **Recovery**: stock OxygenOS MSM/Odin-equivalent package +
   `fastboot flash` of stock boot/system restores the phone.
   Download and verify checksums BEFORE unlocking.
7. **Image**: same A/B rootfs family as Pi (firmware/boot partition
   differs: Android boot image instead of Pi FAT32/ESP).

## Honest status

Design + config only. Nothing here is hardware-proven: no device,
no boot, no modem, no call audio. A4 is hardware bring-up once a
6T is bought.
