#!/usr/bin/env python3
"""Dependency-closure guard for the boot-only initramfs module subset.

The GF65 hang of 2026-12-26: BOOT_MODS in build-genesis-image.sh
listed nvme + nvme-core but not nvme-auth. nvme-core depends on
nvme-auth, so its insmod failed, nvme failed with "Unknown symbol
nvme_*", no NVMe device appeared, and boot-init never found the
data partition. The old guard only grepped that nvme.ko was
present; presence is not closure.

This check fails the build unless every module staged in the boot
subset has all of its modinfo `depends` either staged earlier in
the boot manifest (insmod order) or built into the kernel
(modules.builtin). It also pins the NVMe chain explicitly:
nvme-auth before nvme-core before nvme (each staged or builtin).

Usage:
  check-boot-modules.py --sysroot <sysroot> --kver <kernel-version> \
      --manifest <sevyn-boot-modules.txt> [--boot-stage <dir>] \
      [--cpio-list <file>]
  check-boot-modules.py --self-test

--boot-stage asserts every manifest file exists under that stage
dir (the build); --cpio-list asserts every manifest file is in a
cpio -t listing (the Public build's pre-publish guard, where the
packed boot initramfs is what ships).
"""
import argparse
import os
import subprocess
import sys

NVME_CHAIN = ["nvme_auth", "nvme_core", "nvme"]


def norm(name):
    return name.replace("-", "_")


def check_closure(manifest_names, depends, builtin):
    """Pure closure/order check. Returns a list of error strings.

    manifest_names: normalized module names in insmod order.
    depends: {normalized name: [normalized dep names]}.
    builtin: set of normalized built-in module names.
    """
    errors = []
    position = {}
    for i, name in enumerate(manifest_names):
        position.setdefault(name, i)
    for name in manifest_names:
        for dep in depends.get(name, []):
            if dep in builtin:
                continue
            if dep not in position:
                errors.append(
                    f"{name} depends on {dep}, which is neither staged "
                    f"in the boot subset nor built into the kernel "
                    f"(insmod would fail: unknown symbol)"
                )
            elif position[dep] > position[name]:
                errors.append(
                    f"{name} is insmodded before its dependency {dep} "
                    f"(boot manifest order is not dependency order)"
                )
    # The NVMe chain, explicitly: this is the chain whose breakage
    # hung the GF65, so name it even though closure covers it.
    for name in NVME_CHAIN:
        if name not in position and name not in builtin:
            errors.append(
                f"NVMe boot chain broken: {name} is neither staged "
                f"in the boot subset nor built into the kernel"
            )
    staged_chain = [n for n in NVME_CHAIN if n in position]
    if staged_chain != sorted(staged_chain, key=lambda n: position[n]):
        errors.append(
            "NVMe boot chain out of order in boot manifest: "
            + " -> ".join(staged_chain)
            + " (need nvme-auth before nvme-core before nvme)"
        )
    return errors


def module_depends(sysroot, kver, rel_path):
    """modinfo depends for one manifest entry, from the sysroot tree."""
    candidates = [
        os.path.join(sysroot, rel_path.lstrip("/")),
        os.path.join(sysroot, rel_path.lstrip("/")) + ".zst",
    ]
    path = next((c for c in candidates if os.path.isfile(c)), None)
    if path is None:
        return None, f"module file for {rel_path} not found under {sysroot}"
    r = subprocess.run(
        ["modinfo", "-F", "depends", path], capture_output=True, text=True
    )
    if r.returncode != 0:
        return None, f"modinfo failed for {path}: {r.stderr.strip()}"
    return [norm(d) for d in r.stdout.strip().split(",") if d], None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sysroot")
    ap.add_argument("--kver")
    ap.add_argument("--manifest")
    ap.add_argument("--boot-stage")
    ap.add_argument("--cpio-list")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()

    if args.self_test:
        return self_test()
    if not (args.sysroot and args.kver and args.manifest):
        ap.error("--sysroot, --kver and --manifest are required")

    with open(args.manifest) as f:
        entries = [line.strip() for line in f if line.strip()]
    if not entries:
        print("error: boot module manifest is empty", file=sys.stderr)
        return 1
    names = []
    for entry in entries:
        base = os.path.basename(entry)
        if base.endswith(".ko"):
            base = base[:-3]
        names.append(norm(base))

    builtin = set()
    builtin_path = os.path.join(
        args.sysroot, "lib", "modules", args.kver, "modules.builtin"
    )
    try:
        with open(builtin_path) as f:
            for line in f:
                base = os.path.basename(line.strip())
                if base.endswith(".ko"):
                    builtin.add(norm(base[:-3]))
    except OSError:
        print(f"warning: no modules.builtin at {builtin_path}",
              file=sys.stderr)

    errors = []
    depends = {}
    for entry, name in zip(entries, names):
        deps, err = module_depends(args.sysroot, args.kver, entry)
        if err:
            errors.append(err)
        else:
            depends[name] = deps
    errors += check_closure(names, depends, builtin)

    if args.boot_stage:
        for entry in entries:
            if not os.path.isfile(
                os.path.join(args.boot_stage, entry.lstrip("/"))
            ):
                errors.append(
                    f"boot manifest lists {entry} but it is not in "
                    f"the boot stage {args.boot_stage}"
                )
    if args.cpio_list:
        with open(args.cpio_list) as f:
            listed = {line.strip().lstrip("./") for line in f if line.strip()}
        for entry in entries:
            if entry.lstrip("/") not in listed:
                errors.append(
                    f"boot manifest lists {entry} but it is not in "
                    f"the packed boot initramfs"
                )

    if errors:
        for e in errors:
            print(f"error: boot module closure: {e}", file=sys.stderr)
        return 1
    chain = " -> ".join(
        f"{n}({'builtin' if n in builtin and n not in names else 'staged'})"
        for n in NVME_CHAIN
    )
    print(
        f"boot module closure OK: {len(entries)} modules, every "
        f"modinfo dependency staged earlier or builtin; "
        f"NVMe chain {chain}"
    )
    for entry in entries:
        print(f"  boot module: {entry}")
    return 0


def self_test():
    failures = []

    def expect(name, cond):
        print(f"  [{'ok' if cond else 'FAIL'}] {name}")
        if not cond:
            failures.append(name)

    good_names = ["nvme_auth", "nvme_core", "nvme", "cqhci", "sdhci",
                  "sdhci_pci"]
    good_deps = {
        "nvme_auth": [],
        "nvme_core": ["nvme_auth"],
        "nvme": ["nvme_core"],
        "cqhci": [],
        "sdhci": [],
        "sdhci_pci": ["sdhci", "cqhci"],
    }
    expect("closed subset passes",
           check_closure(good_names, good_deps, set()) == [])

    # The exact 2026-12-26 GF65 breakage: nvme-auth filtered out.
    broken_names = ["nvme_core", "nvme"]
    broken_deps = {"nvme_core": ["nvme_auth"], "nvme": ["nvme_core"]}
    errs = check_closure(broken_names, broken_deps, set())
    expect("missing nvme-auth fails", len(errs) >= 1
           and any("nvme_auth" in e for e in errs))

    # Dependency present but insmodded after its dependent.
    late_names = ["nvme", "nvme_core", "nvme_auth"]
    errs = check_closure(late_names, good_deps, set())
    expect("out-of-order dependency fails", len(errs) >= 1)

    # A dependency built into the kernel needs no staging.
    expect("builtin dependency passes",
           check_closure(["nvme_auth", "nvme_core", "nvme"],
                         {"nvme": ["nvme_core", "virtio"]},
                         {"virtio"}) == [])

    # A wholly builtin NVMe chain is acceptable (future kernels).
    expect("builtin NVMe chain passes",
           check_closure([], {}, set(NVME_CHAIN)) == [])

    if failures:
        print(f"FAIL: {len(failures)} check(s)")
        return 1
    print("check-boot-modules self-test: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
