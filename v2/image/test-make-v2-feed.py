#!/usr/bin/env python3
"""ESP slice 2 feed-kind tests for make-v2-feed.py.

Transition publish (no transition.json): vmlinuz + full
initramfs + boot-initramfs + rootfs. Boot-only publish
(transition.json recorded): vmlinuz + boot-initramfs + rootfs +
transition initramfs (retained A image while the kernel is
unchanged; the current rootfs as the transition artifact once
the kernel changes, while it fits the 474 MiB ceiling).
"""
import hashlib
import importlib.util
import json
import pathlib
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "make_v2_feed", HERE / "make-v2-feed.py")
feed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(feed)

failures = []


def check(name, cond, detail=""):
    print(f"  [{'ok' if cond else 'FAIL'}] {name}"
          + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        failures.append(name)


def write(path, data):
    path.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


with tempfile.TemporaryDirectory() as td:
    build = pathlib.Path(td)
    kern_sha = write(build / "vmlinuz", b"KERN" * 100)
    full_sha = write(build / "initramfs.cpio.gz", b"FULL" * 100)
    boot_sha = write(build / "boot-initramfs.cpio.gz", b"BOOT" * 100)
    root_sha = write(build / "rootfs.cpio.zst", b"ROOT" * 100)
    missing = build / "transition.json"

    arts, err = feed.build_artifacts(build, transition_file=missing)
    assert err is None, err
    kinds = [a["kind"] for a in arts]
    check("transition feed kinds",
          kinds == ["vmlinuz", "initramfs", "boot-initramfs",
                    "rootfs"], str(kinds))
    by_kind = {a["kind"]: a for a in arts}
    check("transition initramfs is the full image",
          by_kind["initramfs"]["sha256"] == full_sha)
    check("transition rootfs artifact",
          by_kind["rootfs"]["sha256"] == root_sha
          and by_kind["rootfs"]["url"].endswith("/rootfs.cpio.zst"))

    # Boot without rootfs (or vice versa) must fail the publish.
    (build / "rootfs.cpio.zst").unlink()
    arts, err = feed.build_artifacts(build, transition_file=missing)
    check("boot without rootfs fails", arts is None and err)
    root_sha = write(build / "rootfs.cpio.zst", b"ROOT" * 100)

    # Boot-only publish, kernel unchanged: retained transition.
    transition = {
        "version": "nightly-20261226-aaaaaaa",
        "kernelSha256": kern_sha,
        "initramfsUrl": "https://example.invalid/esp-transition-x/"
                        "initramfs.cpio.gz",
        "initramfsSha256": "a" * 64,
        "initramfsSizeBytes": 123456,
        "releaseTag": "esp-transition-x",
    }
    tfile = build / "transition.json"
    tfile.write_text(json.dumps(transition))
    # In boot-only mode initramfs.cpio.gz IS the boot image.
    write(build / "initramfs.cpio.gz", b"BOOT" * 100)
    arts, err = feed.build_artifacts(build, transition_file=tfile)
    assert err is None, err
    kinds = [a["kind"] for a in arts]
    check("boot-only feed kinds",
          kinds == ["vmlinuz", "boot-initramfs", "rootfs",
                    "initramfs"], str(kinds))
    by_kind = {a["kind"]: a for a in arts}
    check("boot-only transition artifact is the retained A image",
          by_kind["initramfs"]["url"] == transition["initramfsUrl"]
          and by_kind["initramfs"]["sha256"] == "a" * 64
          and by_kind["initramfs"]["sizeBytes"] == 123456)
    check("boot-only boot artifact is the boot image",
          by_kind["boot-initramfs"]["sha256"] == boot_sha)

    # Kernel changed since transition: current rootfs becomes the
    # transition artifact (kernel unpacks it as a full initramfs).
    transition["kernelSha256"] = "b" * 64
    tfile.write_text(json.dumps(transition))
    arts, err = feed.build_artifacts(build, transition_file=tfile)
    assert err is None, err
    by_kind = {a["kind"]: a for a in arts}
    check("kernel-changed transition artifact is current rootfs",
          by_kind["initramfs"]["sha256"] == root_sha
          and by_kind["initramfs"]["url"].endswith(
              "/rootfs.cpio.zst"))

    # Kernel changed + rootfs over the ceiling: publish fails.
    big = build / "rootfs.cpio.zst"
    with open(big, "wb") as f:
        f.truncate(feed.TRANSITION_MAX_BYTES + 1)
    arts, err = feed.build_artifacts(build, transition_file=tfile)
    check("kernel-changed oversize rootfs fails publish",
          arts is None and err)

if failures:
    print(f"FAIL: {len(failures)} check(s)")
    sys.exit(1)
print("test-make-v2-feed: PASS")
