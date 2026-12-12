#!/usr/bin/env python3
"""Formula ESP-budget guard: fail the build before publishing a
nightly that installed systems cannot apply.

Why this exists (2026-12-12, GF65): the gzip nightly's initramfs
reached 559.0 MiB. The updater's ESP peak check refused every apply
on the installed 1152 MiB ESP — old boot set (~573 MiB) + new
initramfs temp (559) + 32 MiB margin ≈ 1164 MiB > 1152 — so the
update was offered forever and could never land, no matter how
often it was retried. The old fixed 535/560 MiB initramfs budget
capped one file with math that omitted ESP-other (shim/GRUB),
the kernel, the .prev-preserved peak, and the transition peak
against a larger installed boot set.

This guard computes all three peaks the updater
(v2/update/sevyn-updated.c esp_sync_files) can hit, against the
SMALLEST ESP any supported install may have — the legacy 1152 MiB
ESP. Fresh installs now get a 2048 MiB ESP, but guarding against
that size would re-strand every 1152 MiB machine (the GF65 class),
so the legacy size is the hard ceiling here, always.

Peaks (E = ESP-other: shim/GRUB/modules/fonts; K = kernel;
I = initramfs; margin = the updater's 32 MiB free-space margin;
slack = extra headroom for FAT overhead and ESP-other growth):

  steady-state    E + K + 2I + margin + slack
                  (old set on ESP + new initramfs temp; the
                  .prev-degraded path must always fit)
  .prev-preserved E + 2K + 2I + margin + slack
                  (new set on ESP + .prev re-creation temp; the
                  GRUB "previous" fallback must survive updates,
                  not silently degrade at budget)
  legacy-transition
                  E + K_legacy + I_legacy_max + I + margin + slack
                  (largest boot set ever served on the nightly
                  channel — the 559 MiB gzip initramfs — updating
                  to this build; K_legacy is floored at 16 MiB)

Fail-closed: any peak over the legacy ESP fails the build, so the
previous (applyable) nightly stays published. Every peak and its
headroom is printed on every build, so growth is visible long
before it becomes a failure.

Usage:
  check-esp-budget.py --kernel <vmlinuz> --initramfs <initramfs>
  check-esp-budget.py --kernel-mib 14.4 --initramfs-mib 432.7
  check-esp-budget.py --self-test
"""
import argparse
import os
import sys

MIB = 1024 * 1024

# The smallest ESP a supported install may have. NEVER raise this
# to the fresh-install size (2048 MiB): that one-line change
# re-strands every legacy-ESP machine.
LEGACY_ESP_MIB = 1152
# Shim + GRUB + modules + fonts + grub.cfg on the ESP.
ESP_OTHER_MIB = 32
# sevyn-updated's ESP_SYNC_FREE_MARGIN_BYTES.
MARGIN_MIB = 32
# FAT overhead + ESP-other growth headroom.
SLACK_MIB = 32
# Largest initramfs ever served on the nightly channel (the
# 559.0 MiB gzip build that stranded the GF65). A machine carrying
# it must be able to apply this build.
LEGACY_MAX_OLD_INITRAMFS_MIB = 559
# Floor for the legacy kernel size in the transition peak.
LEGACY_KERNEL_FLOOR_MIB = 16


def peaks(kernel_bytes, initramfs_bytes, esp_mib=LEGACY_ESP_MIB,
          esp_other_mib=ESP_OTHER_MIB, margin_mib=MARGIN_MIB,
          slack_mib=SLACK_MIB,
          legacy_max_old_initramfs_mib=LEGACY_MAX_OLD_INITRAMFS_MIB):
    """Return [(name, peak_bytes)] for the three updater peaks."""
    e = esp_other_mib * MIB
    margin = margin_mib * MIB
    slack = slack_mib * MIB
    k = kernel_bytes
    i = initramfs_bytes
    k_legacy = max(k, LEGACY_KERNEL_FLOOR_MIB * MIB)
    i_legacy = legacy_max_old_initramfs_mib * MIB
    return [
        ("steady-state", e + k + 2 * i + margin + slack),
        (".prev-preserved", e + 2 * k + 2 * i + margin + slack),
        ("legacy-transition",
         e + k_legacy + i_legacy + i + margin + slack),
    ]


def check(kernel_bytes, initramfs_bytes, esp_mib=LEGACY_ESP_MIB,
          **kw):
    """Print every peak + headroom; return 0 iff all fit."""
    esp = esp_mib * MIB
    print(f"ESP budget guard: kernel {kernel_bytes / MIB:.1f} MiB, "
          f"initramfs {initramfs_bytes / MIB:.1f} MiB, "
          f"legacy ESP {esp_mib} MiB")
    ok = True
    for name, peak in peaks(kernel_bytes, initramfs_bytes,
                            esp_mib=esp_mib, **kw):
        headroom = esp - peak
        status = "ok" if headroom >= 0 else "OVER"
        if headroom < 0:
            ok = False
        print(f"  {name}: peak {peak / MIB:.1f} MiB, "
              f"headroom {headroom / MIB:.1f} MiB [{status}]")
    if not ok:
        print("error: ESP peak exceeds the legacy "
              f"{esp_mib} MiB ESP — installed systems could not "
              "apply this build; refusing to publish an "
              "un-applyable nightly (shrink the initramfs/kernel "
              "or the ESP-other set)", file=sys.stderr)
    return 0 if ok else 1


def self_test():
    cases = [
        # (kernel MiB, initramfs MiB, expect ok, why)
        (14.4, 432.7, True, "zstd nightly that rescued the GF65"),
        (14.4, 559.0, False, "gzip nightly that stranded the GF65"),
        (14.4, 535.0, False,
         "old fixed budget: .prev/transition peaks overflow"),
        (14.4, 481.0, True, "transition boundary (559 legacy)"),
        (14.4, 482.0, False, "one MiB past the transition boundary"),
        (14.4, 500.0, False,
         "fits steady/.prev but not the legacy transition"),
        (64.0, 432.7, True, "kernel growth is priced in"),
        (200.0, 432.7, False, "kernel growth can fail the guard"),
    ]
    failures = 0
    for k_mib, i_mib, expect_ok, why in cases:
        rc = check(int(k_mib * MIB), int(i_mib * MIB))
        got_ok = rc == 0
        status = "ok" if got_ok == expect_ok else "FAIL"
        if got_ok != expect_ok:
            failures += 1
        print(f"  [{status}] kernel={k_mib} initramfs={i_mib} "
              f"expect={'pass' if expect_ok else 'fail'} — {why}")
    # The guard must never silently accept a bigger ESP as the
    # ceiling by default: default esp is the legacy size.
    if LEGACY_ESP_MIB != 1152:
        print("  [FAIL] LEGACY_ESP_MIB must stay 1152")
        failures += 1
    print(f"self-test: {'PASS' if failures == 0 else 'FAIL'} "
          f"({len(cases) + 1} cases)")
    return 0 if failures == 0 else 1


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--kernel", help="path to vmlinuz")
    ap.add_argument("--initramfs", help="path to initramfs")
    ap.add_argument("--kernel-mib", type=float,
                    help="kernel size in MiB (instead of --kernel)")
    ap.add_argument("--initramfs-mib", type=float,
                    help="initramfs size in MiB (instead of "
                         "--initramfs)")
    ap.add_argument("--esp-mib", type=int, default=LEGACY_ESP_MIB,
                    help="ESP size to guard against "
                         f"(default {LEGACY_ESP_MIB}, the legacy "
                         "smallest supported ESP)")
    ap.add_argument("--self-test", action="store_true",
                    help="run the boundary self-test and exit")
    args = ap.parse_args()

    if args.self_test:
        return self_test()

    if args.kernel_mib is not None:
        kernel_bytes = int(args.kernel_mib * MIB)
    elif args.kernel:
        kernel_bytes = os.path.getsize(args.kernel)
    else:
        ap.error("--kernel or --kernel-mib is required")
    if args.initramfs_mib is not None:
        initramfs_bytes = int(args.initramfs_mib * MIB)
    elif args.initramfs:
        initramfs_bytes = os.path.getsize(args.initramfs)
    else:
        ap.error("--initramfs or --initramfs-mib is required")

    return check(kernel_bytes, initramfs_bytes, esp_mib=args.esp_mib)


if __name__ == "__main__":
    sys.exit(main())
