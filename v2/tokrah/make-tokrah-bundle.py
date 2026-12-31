#!/usr/bin/env python3
"""SevynOS v2 M6 — package Tokrah into a .sevyn bundle.

Writes tokrah.sevyn (zip: manifest.json + app.hbc + icon fonts) for the image build:
  - manifest id "tokrah", name "Tokrah", color "#E52B42", glyph "T",
  - version from Tokrah's package.json (or --version),
  - permissions ["cli.exec", "camera", "microphone", "notifications",
    "location"] + schemes ["tokrah"] (S4) — Tokrah's fetch/XHR go through the
    `sevyn net fetch` CLI via the host's Sevyn.exec bridge,
  - bundleHash = sha256(app.hbc),
  - icon fonts from --fonts-dir (Tokrah's @expo/vector-icons Fonts
    dir) packed as assets/fonts/*.ttf — the host font registry loads
    them at app start, so the un-stubbed @expo/vector-icons renders
    real glyphs. The default set is exactly the sets the Tokrah tree
    imports (Ionicons, MaterialCommunityIcons, MaterialIcons —
    enumerated 2026-12-10: 254 MDI + 2 Ionicons + 1 MaterialIcons
    subpath imports, root imports use Ionicons + MDI only).
  - signed with the per-image key when --sign-key-prefix is given
    (the image builds pass the key make-bundles.py generated, via
    --signing-key-out). Pristine tokrah.sevyn MUST be trusted-signed:
    refresh-pristine only treats a trusted pristine bundle as the
    stock authority at equal (version, build) stamps, and key
    continuity only lets a trusted signature replace the installed
    official-signed Store bundle. Unsigned, the nightly's rebuilt
    Tokrah (new list-scroll/renderer embedded) never replaced the
    installed same-stamp bundle on the GF65 (#905 scroll fix,
    2026-12-30). Without the flag the bundle is unsigned (standalone
    packaging only; never ship that into pristine).

The bundle is built by the image build from a pinned Tokrah source
(TOKRAH_SRC locally, or a TOKRAH_READ_TOKEN clone in CI) and is NEVER
committed to this repo: it contains Tokrah's proprietary JS (Hermes
bytecode is decompilable) and this repo is public.

Usage:
  python3 make-tokrah-bundle.py --hbc <tokrah.hbc> --version <x.y.z>
      --out <pristine-dir> [--staged-hbc <path>]

Exit 0 on success. Prints the bundle path + hash.
"""
import argparse
import json
import sys
import tempfile
import zipfile
from pathlib import Path

# Shared bundle signing (v2/loader/bundle_sign.py) — the same
# canonical-JSON + Ed25519 code make-bundles.py signs stock with.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "loader"))
from bundle_sign import build_sign_helper, sha256_hex, sign_bundle_files  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hbc", required=True, help="compiled tokrah.hbc")
    ap.add_argument("--build", type=int, default=47, help="build stamp (catalog parity; 47 = Store 1.1.4 build47)")
    ap.add_argument("--version", required=True,
                    help="Tokrah version (from its package.json)")
    ap.add_argument("--out", required=True,
                    help="pristine bundles dir (tokrah.sevyn lands here)")
    ap.add_argument("--staged-hbc", default=None,
                    help="also copy the raw hbc here "
                         "(/usr/share/sevyn/tokrah/tokrah.hbc — "
                         "what `sevyn tokrah run` falls back to)")
    # W6: --renderer fabric writes "renderer": "fabric" into the
    # manifest, so the loader mounts the bundle through Fabric.
    # Reconciler bundles omit the field (the loader's default).
    ap.add_argument("--renderer", default="reconciler",
                    choices=["reconciler", "fabric"],
                    help="renderer the bundle was built for")
    # Emoji + tab-icons integration: pack the icon fonts the tree
    # uses into assets/fonts/. --fonts-dir is Tokrah's
    # @expo/vector-icons Fonts dir
    # (node_modules/@expo/vector-icons/build/vendor/
    # react-native-vector-icons/Fonts). A missing font file fails
    # loudly — an un-stubbed @expo/vector-icons with a missing font
    # renders blank, not letters, so a silent skip would hide it.
    ap.add_argument("--fonts-dir", default=None,
                    help="dir holding the icon .ttf files to pack "
                         "into assets/fonts/ (omit to pack no fonts)")
    ap.add_argument("--sign-key-prefix", default=None,
                    help="sign with the per-image key at "
                    "<prefix>.pem + <prefix>.pub (raw), as written by "
                    "make-bundles.py --signing-key-out; required for "
                    "pristine so refresh-pristine can replace the "
                    "installed Store bundle at equal stamps")
    ap.add_argument("--fonts",
                    default="Ionicons.ttf,MaterialCommunityIcons.ttf,"
                            "MaterialIcons.ttf",
                    help="comma-separated .ttf basenames to pack "
                         "from --fonts-dir")
    args = ap.parse_args()

    hbc = Path(args.hbc).read_bytes()
    fonts = []
    if args.fonts_dir:
        fonts_dir = Path(args.fonts_dir)
        for name in [n.strip() for n in args.fonts.split(",") if n.strip()]:
            font_path = fonts_dir / name
            if not font_path.is_file():
                raise SystemExit(
                    f"error: icon font not found: {font_path}")
            fonts.append((name, font_path.read_bytes()))
    manifest = {
        "id": "tokrah",
        "name": "Tokrah",
        "version": args.version,
        "build": args.build,
        "entry": "app.hbc",
        "color": "#E52B42",
        "glyph": "T",
        "system": False,
        "protected": False,
        "permissions": ["cli.exec", "camera", "microphone",
                        "notifications", "location"],
        "schemes": ["tokrah"],
        "bundleHash": sha256_hex(hbc),
    }
    if args.renderer == "fabric":
        manifest["renderer"] = "fabric"
    if args.sign_key_prefix:
        priv = Path(args.sign_key_prefix + ".pem")
        pub = Path(args.sign_key_prefix + ".pub").read_bytes()
        if len(pub) != 32:
            raise SystemExit(
                f"error: {args.sign_key_prefix}.pub is {len(pub)} bytes, "
                "want the raw 32-byte Ed25519 public key")
        files_bytes = {"app.hbc": hbc, "assets/icon.txt": b"Tokrah\n"}
        for name, data in fonts:
            files_bytes[f"assets/fonts/{name}"] = data
        with tempfile.TemporaryDirectory(prefix="sevyn-tokrah-sign-") as tmp:
            sign_bin = build_sign_helper(Path(tmp))
            manifest["signature"] = sign_bundle_files(
                sign_bin, priv, pub, manifest, files_bytes)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "tokrah.sevyn"
    def writestr(z, arcname, data):
        # 0644 explicitly: zipfile defaults 0600, unzip preserves it,
        # and unprivileged daemons must read installed bundles.
        info = zipfile.ZipInfo(arcname)
        info.external_attr = 0o100644 << 16
        info.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(info, data)

    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        writestr(z, "manifest.json", json.dumps(manifest, indent=2) + "\n")
        writestr(z, "app.hbc", hbc)
        writestr(z, "assets/icon.txt", "Tokrah\n")
        for name, data in fonts:
            writestr(z, f"assets/fonts/{name}", data)
    if args.staged_hbc:
        staged = Path(args.staged_hbc)
        staged.parent.mkdir(parents=True, exist_ok=True)
        staged.write_bytes(hbc)
    fonts_bytes = sum(len(data) for _, data in fonts)
    signed = "signed" if "signature" in manifest else "UNSIGNED"
    print(f"tokrah.sevyn: {out_path} ({len(hbc)} bytes hbc, "
          f"sha256 {manifest['bundleHash'][:16]}…, "
          f"{len(fonts)} icon font(s) {fonts_bytes} bytes, {signed})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
