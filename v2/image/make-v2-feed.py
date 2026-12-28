#!/usr/bin/env python3
"""Generate the nightly v2 update feed (updates-v2.json).

Usage:
  make-v2-feed.py --build-dir <v2/image/build> --out <updates-v2.json>
                  [--key-file <signing-key.json>]
                  [--anchor <v2/update/trusted-update-keys.json>]
                  [--channel nightly]

Writes the feed for the built v2 image: version from the build's
os-version file, artifacts with sha256 + size, URLs pointing at the
nightly release assets. ESP slice 2 artifact kinds:
  - transition publish (no v2/image/transition.json yet): vmlinuz +
    initramfs (the FULL initramfs, trimmed to the ESP guard) +
    boot-initramfs + rootfs. Old updaters download only
    vmlinuz+initramfs and ignore the rest; the new updater in the
    transition image pre-stages rootfs into the slot.
  - boot-only publish (transition.json recorded from the transition
    publish): vmlinuz + boot-initramfs + rootfs + initramfs pointing
    at the RETAINED transition full image (its URL/sha/size recorded
    in transition.json; the kernel sha must equal the transition
    kernel sha, asserted here — the transition initramfs carries
    that kernel's modules). An old updater therefore installs the
    transition system first, boots it, and its new updater then
    applies boot+rootfs; a new updater prefers boot+rootfs and never
    downloads the transition artifact. If the kernel has changed
    since the transition, the initramfs kind instead points at this
    build's own rootfs.cpio.zst (the same full stage, unpacked by
    the kernel as a full initramfs) — but only while it still fits
    the transition ESP ceiling (474 MiB); past that the feed
    generation fails loud rather than stranding old machines.
The feed uses the
same protocol as the old tree's updates.json (tools/update-signing/):
the signature covers the canonical body, and the updater verifies it
against the trust anchor baked into the image.

Signing (only when --key-file is given — the SEVYN_NIGHTLY_UPDATE_SIGNING_KEY
secret, the private-key JSON from generate-key.mjs):
  - the key's keyId must be in the committed anchor (--anchor) when
    one exists; a mismatch fails loudly (a feed signed with a key no
    image trusts is worse than an unsigned feed).
  - when no anchor is committed yet, the feed ships UNSIGNED with a
    loud warning and the updater refuses it (fail-closed) — the same
    behaviour as the old tree's build.mjs. Provision the anchor first
    (see v2/README.md), then the next nightly signs.
"""
import argparse
import hashlib
import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
SIGN_FEED = ROOT / "tools" / "update-signing" / "sign-feed.mjs"
RELEASE_BASE = ("https://github.com/realkevonporter/sevynos/releases"
                "/download/nightly")


def sha256_file(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


TRANSITION_MAX_BYTES = 474 * 1024 * 1024
TRANSITION_FILE = Path(__file__).with_name("transition.json")


def build_artifacts(build, transition_file=TRANSITION_FILE):
    """Return (artifacts, error). Pure over the build dir files."""
    kernel = build / "vmlinuz"
    initramfs = build / "initramfs.cpio.gz"
    boot = build / "boot-initramfs.cpio.gz"
    rootfs = build / "rootfs.cpio.zst"
    for p in (kernel, initramfs):
        if not p.is_file():
            return None, f"missing: {p}"
    kern_sha = sha256_file(kernel)
    artifacts = [
        {"kind": "vmlinuz", "url": f"{RELEASE_BASE}/vmlinuz",
         "sha256": kern_sha, "sizeBytes": kernel.stat().st_size},
    ]
    transition = None
    if transition_file and Path(transition_file).is_file():
        try:
            transition = json.loads(Path(transition_file).read_text())
        except Exception as e:
            return None, f"transition.json unreadable: {e}"
    if transition is None:
        # Transition (or pre-slice-2) publish: initramfs is the
        # full image; boot+rootfs ride along when the build made
        # them (both or neither — one without the other is a
        # build bug, fail loud).
        artifacts.append(
            {"kind": "initramfs",
             "url": f"{RELEASE_BASE}/initramfs.cpio.gz",
             "sha256": sha256_file(initramfs),
             "sizeBytes": initramfs.stat().st_size})
        if boot.is_file() != rootfs.is_file():
            return None, ("boot-initramfs.cpio.gz and "
                          "rootfs.cpio.zst must both exist or "
                          "neither (ESP slice 2 build bug)")
        if boot.is_file():
            artifacts.append(
                {"kind": "boot-initramfs",
                 "url": f"{RELEASE_BASE}/boot-initramfs.cpio.gz",
                 "sha256": sha256_file(boot),
                 "sizeBytes": boot.stat().st_size})
            artifacts.append(
                {"kind": "rootfs",
                 "url": f"{RELEASE_BASE}/rootfs.cpio.zst",
                 "sha256": sha256_file(rootfs),
                 "sizeBytes": rootfs.stat().st_size})
        return artifacts, None
    # Boot-only publish: boot + rootfs are mandatory, initramfs
    # kind is the transition path for old updaters.
    for p in (boot, rootfs):
        if not p.is_file():
            return None, (f"missing: {p} (boot-only publish "
                          "requires boot + rootfs artifacts)")
    artifacts.append(
        {"kind": "boot-initramfs",
         "url": f"{RELEASE_BASE}/boot-initramfs.cpio.gz",
         "sha256": sha256_file(boot),
         "sizeBytes": boot.stat().st_size})
    artifacts.append(
        {"kind": "rootfs",
         "url": f"{RELEASE_BASE}/rootfs.cpio.zst",
         "sha256": sha256_file(rootfs),
         "sizeBytes": rootfs.stat().st_size})
    t_kern = transition.get("kernelSha256", "")
    if kern_sha == t_kern:
        artifacts.append(
            {"kind": "initramfs",
             "url": transition["initramfsUrl"],
             "sha256": transition["initramfsSha256"],
             "sizeBytes": int(transition["initramfsSizeBytes"])})
    elif rootfs.stat().st_size <= TRANSITION_MAX_BYTES:
        # Kernel changed since the transition: this build's own
        # full stage (rootfs.cpio.zst) is the transition image
        # for old updaters — same bytes, kernel-unpacked.
        print("WARNING: kernel differs from the recorded "
              "transition kernel; initramfs kind points at this "
              "build's rootfs (full stage) as the transition "
              "image", file=sys.stderr)
        artifacts.append(
            {"kind": "initramfs",
             "url": f"{RELEASE_BASE}/rootfs.cpio.zst",
             "sha256": sha256_file(rootfs),
             "sizeBytes": rootfs.stat().st_size})
    else:
        return None, (
            "kernel changed since the transition publish and "
            f"rootfs is {rootfs.stat().st_size / 1048576:.1f} MiB, "
            "past the 474 MiB transition ESP ceiling — old "
            "updaters could not apply a transition image; trim "
            "the rootfs or publish a new transition cycle "
            "before this nightly can ship")
    return artifacts, None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--build-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--key-file", default=None)
    ap.add_argument("--anchor", default=None)
    ap.add_argument("--channel", default="nightly")
    ap.add_argument("--arch", default="x86_64", choices=["x86_64", "aarch64"])
    ap.add_argument("--changes-file", default=None,
                    help="JSON list of human-readable change strings "
                         "(Settings shows them as What's in this update)")
    args = ap.parse_args()

    build = Path(args.build_dir)
    version_file = build / "os-version"
    if not version_file.is_file():
        print(f"missing: {version_file}", file=sys.stderr)
        return 1
    artifacts, err = build_artifacts(build)
    if err:
        print(err, file=sys.stderr)
        return 1
    version = version_file.read_text().strip()
    if not version:
        print("empty os-version", file=sys.stderr)
        return 1

    changes = []
    if args.changes_file:
        raw = json.loads(Path(args.changes_file).read_text())
        if not isinstance(raw, list):
            print("changes file is not a JSON list", file=sys.stderr)
            return 1
        for item in raw[:21]:
            if isinstance(item, str) and item.strip():
                changes.append(" ".join(item.split())[:200])
    feed = {
        "version": version,
        "channel": args.channel,
        "arch": args.arch,
        "publishedAt": datetime.now(timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%S.000Z"),
        "releaseNotes": f"SevynOS nightly {version}.",
        **({"changes": changes} if changes else {}),
        "artifacts": artifacts,
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(feed, indent=2) + "\n")
    print(f"feed written: {out} (version {version}, "
          f"channel {args.channel})")

    key_file = args.key_file
    if not key_file:
        print("WARNING: no signing key — updates-v2.json is UNSIGNED "
              "and devices will refuse it (fail-closed). Set "
              "SEVYN_NIGHTLY_UPDATE_SIGNING_KEY to sign.", file=sys.stderr)
        return 0
    key = json.loads(Path(key_file).read_text())
    key_id = key.get("keyId")
    if not key_id:
        print("signing key has no keyId", file=sys.stderr)
        return 1
    if args.anchor and Path(args.anchor).is_file():
        anchor = json.loads(Path(args.anchor).read_text())
        trusted = {e.get("keyId") for e in anchor.get("keys", [])}
        if key_id not in trusted:
            print(f"ERROR: signing keyId {key_id!r} is not in the "
                  f"committed trust anchor {args.anchor} (trusted: "
                  f"{sorted(trusted)}). Refusing to sign a feed no "
                  f"image trusts.", file=sys.stderr)
            return 1
    else:
        print(f"WARNING: no committed trust anchor ({args.anchor}) — "
              f"the signed feed would be refused by every image. "
              f"Shipping UNSIGNED instead; provision the anchor first "
              f"(see v2/README.md).", file=sys.stderr)
        return 0
    r = subprocess.run(["node", str(SIGN_FEED), "--feed", str(out),
                        "--key-file", str(key_file)],
                       capture_output=True, text=True)
    if r.returncode != 0:
        print(f"sign-feed failed: {r.stderr}", file=sys.stderr)
        return 1
    print(f"feed signed with key {key_id!r}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
