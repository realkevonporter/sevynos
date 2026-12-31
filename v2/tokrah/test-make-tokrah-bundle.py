#!/usr/bin/env python3
"""Test make-tokrah-bundle.py image-key signing.

Pristine tokrah.sevyn must be trusted-signed or refresh-pristine
can never replace the installed official-signed Store bundle at
equal (version, build) stamps — the #905 scroll fix embedded in
the nightly's rebuilt Tokrah never reached the GF65 that way
(2026-12-30). This proves the signed bundle's signature v2 covers
app.hbc + assets/icon.txt + every icon font and verifies against
the image public key, in the exact signed-text form the loader
checks (v2/loader/sevyn-loader.c parse_manifest).

Run: python3 v2/tokrah/test-make-tokrah-bundle.py
Needs gcc + libcrypto (ed25519-sign helper) and openssl, like the
image build.
"""
import base64
import hashlib
import json
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "loader"))
from bundle_sign import canonical_json, gen_keypair, sha256_hex  # noqa: E402

passed = 0


def check(name, cond, detail=""):
    global passed
    if not cond:
        print(f"FAIL - {name} {detail}")
        raise SystemExit(1)
    passed += 1
    print(f"ok - {name}")


def main():
    with tempfile.TemporaryDirectory(prefix="sevyn-tokrah-test-") as tmp_s:
        tmp = Path(tmp_s)
        priv, pub = gen_keypair(tmp)
        prefix = tmp / "image-signing-key"
        Path(str(prefix) + ".pem").write_bytes(priv.read_bytes())
        Path(str(prefix) + ".pub").write_bytes(pub)

        hbc = b"FAKE-HBC-BYTES"
        (tmp / "tokrah.hbc").write_bytes(hbc)
        fonts_dir = tmp / "fonts"
        fonts_dir.mkdir()
        fonts = {
            "Ionicons.ttf": b"IONICONS",
            "MaterialCommunityIcons.ttf": b"MCI",
            "MaterialIcons.ttf": b"MI",
        }
        for name, data in fonts.items():
            (fonts_dir / name).write_bytes(data)

        def package(out_dir, *extra):
            return subprocess.run(
                [sys.executable, str(HERE / "make-tokrah-bundle.py"),
                 "--hbc", str(tmp / "tokrah.hbc"),
                 "--version", "1.1.4", "--build", "47",
                 "--renderer", "fabric",
                 "--fonts-dir", str(fonts_dir),
                 "--out", str(out_dir), *extra],
                capture_output=True, text=True)

        # Signed (the pristine path).
        rc = package(tmp / "pristine", "--sign-key-prefix", str(prefix))
        check("signed packaging succeeds", rc.returncode == 0, rc.stderr)
        check("signed packaging says signed", ", signed)" in rc.stdout,
              rc.stdout)
        with zipfile.ZipFile(tmp / "pristine" / "tokrah.sevyn") as z:
            names = sorted(z.namelist())
            manifest = json.loads(z.read("manifest.json"))
            contents = {n: z.read(n) for n in names if n != "manifest.json"}
        check("bundle contents", names == sorted(
            ["manifest.json", "app.hbc", "assets/icon.txt"] +
            [f"assets/fonts/{n}" for n in fonts]), str(names))
        sig = manifest.get("signature") or {}
        check("signature v2 present",
              sig.get("algorithm") == "ed25519" and sig.get("version") == 2)
        check("keyId is sha256(pub)[:16]",
              sig.get("keyId") == sha256_hex(pub)[:16])
        check("publicKey is the image key",
              base64.b64decode(sig.get("publicKey", "")) == pub)
        check("signature.files covers every bundle file",
              sig.get("files") == {
                  n: hashlib.sha256(d).hexdigest()
                  for n, d in contents.items()},
              str(sig.get("files")))
        check("bundleHash is sha256(app.hbc)",
              manifest["bundleHash"] == sha256_hex(hbc))

        # Verify the signature the way the loader does: signed text
        # is the canonical manifest without signature, then one
        # "<path>\n<sha256>\n" line per file, sorted.
        unsigned = {k: v for k, v in manifest.items() if k != "signature"}
        signed_text = "sevyn-bundle-v2\n" + canonical_json(unsigned) + "\n"
        for path in sorted(sig["files"]):
            signed_text += f"{path}\n{sig['files'][path]}\n"
        (tmp / "signed.txt").write_bytes(signed_text.encode())
        (tmp / "sig.bin").write_bytes(base64.b64decode(sig["value"]))
        # Raw Ed25519 pubkey -> DER SubjectPublicKeyInfo -> PEM.
        der = bytes.fromhex("302a300506032b6570032100") + pub
        pem = ("-----BEGIN PUBLIC KEY-----\n" +
               base64.encodebytes(der).decode() +
               "-----END PUBLIC KEY-----\n")
        (tmp / "pub.pem").write_text(pem)
        verify = subprocess.run(
            ["openssl", "pkeyutl", "-verify", "-pubin",
             "-inkey", str(tmp / "pub.pem"), "-rawin",
             "-in", str(tmp / "signed.txt"),
             "-sigfile", str(tmp / "sig.bin")],
            capture_output=True, text=True)
        check("signature verifies against the image key",
              verify.returncode == 0, verify.stderr)

        # Unsigned default still packages (standalone only).
        rc = package(tmp / "standalone")
        check("unsigned packaging succeeds", rc.returncode == 0, rc.stderr)
        check("unsigned packaging says UNSIGNED",
              ", UNSIGNED)" in rc.stdout, rc.stdout)
        with zipfile.ZipFile(tmp / "standalone" / "tokrah.sevyn") as z:
            manifest = json.loads(z.read("manifest.json"))
        check("unsigned bundle has no signature",
              "signature" not in manifest)

    print(f"make-tokrah-bundle: {passed} checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
