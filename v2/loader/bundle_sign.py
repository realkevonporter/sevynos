#!/usr/bin/env python3
"""SevynOS v2 — shared .sevyn bundle signing (signature v2).

One implementation for every image-build packager that signs a
pristine bundle with the per-image Ed25519 key: make-bundles.py
(stock apps) and make-tokrah-bundle.py (Tokrah). The canonical-JSON
form must stay byte-identical to json_canonical_excluding in
v2/loader/json.c and canonicalJSON in v2/app-build/sign-bundle.mjs
(see v2/app-build/SIGNING.md) — that is why this lives in one
module instead of being copied per packager.

Why pristine bundles must be image-key signed: refresh-pristine
only treats a TRUSTED pristine bundle as the stock authority at
equal (version, build) stamps, and key continuity only lets a
trusted signature replace an installed official-signed Store
bundle. An unsigned pristine bundle therefore never refreshes an
installed app, however new its embedded code is (Tokrah scroll
fix #905 never reached the GF65: pristine tokrah.sevyn was
unsigned at the same 1.1.4/47 stamp as the installed Store
bundle, 2026-12-30).
"""
import base64
import hashlib
import json
import subprocess
from pathlib import Path

SIGN_HELPER = Path(__file__).resolve().parent / "ed25519-sign.c"


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def build_sign_helper(tmp: Path) -> Path:
    sign_bin = tmp / "ed25519-sign"
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(sign_bin),
         str(SIGN_HELPER), "-lcrypto"],
        capture_output=True, text=True)
    if build.returncode != 0:
        print("sign helper build failed")
        print(build.stderr)
        raise SystemExit(1)
    return sign_bin


def gen_keypair(tmp: Path):
    priv = tmp / "trusted.pem"
    pub_der = tmp / "trusted.der"
    subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519",
                    "-out", str(priv)], check=True, capture_output=True)
    subprocess.run(["openssl", "pkey", "-in", str(priv), "-pubout",
                    "-outform", "DER", "-out", str(pub_der)],
                   check=True, capture_output=True)
    pub = pub_der.read_bytes()[-32:]
    return priv, pub


def canonical_json(value) -> str:
    """Canonical JSON for signature v2 (v2/app-build/SIGNING.md):
    object keys sorted recursively (code-point order = UTF-8 byte
    order), compact, JSON.stringify string escaping, numbers as
    written. Must stay byte-identical to json_canonical_excluding
    in v2/loader/json.c and canonicalJSON in
    v2/app-build/sign-bundle.mjs. Manifests built here hold only
    str/bool/int/list/dict, so int formatting is the whole number
    story (repr for float matches json.dumps if one ever appears).
    """
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return repr(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, dict):
        return "{" + ",".join(
            json.dumps(k, ensure_ascii=False) + ":" +
            canonical_json(value[k]) for k in sorted(value)) + "}"
    raise TypeError(f"cannot canonicalize {type(value)}")


def sign_bundle_files(sign_bin: Path, priv: Path, pub: bytes,
                      manifest: dict, files_bytes: dict) -> dict:
    """Signature v2 over the canonical manifest (without the
    signature) and every bundle file except manifest.json.
    files_bytes maps arcname -> content and must match the zip
    exactly, or the loader refuses the bundle."""
    key_id = sha256_hex(pub)[:16]
    files = {arcname: sha256_hex(data)
             for arcname, data in sorted(files_bytes.items())}
    unsigned = {k: v for k, v in manifest.items() if k != "signature"}
    signed_text = "sevyn-bundle-v2\n" + canonical_json(unsigned) + "\n"
    for path, digest in files.items():
        signed_text += f"{path}\n{digest}\n"
    sig = subprocess.run([str(sign_bin), str(priv)],
                         input=signed_text.encode(),
                         capture_output=True, check=True).stdout
    assert len(sig) == 64, f"bad signature length {len(sig)}"
    return {"algorithm": "ed25519", "version": 2, "keyId": key_id,
            "publicKey": b64(pub), "value": b64(sig), "files": files}
