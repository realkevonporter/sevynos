#!/usr/bin/env python3
"""Host-side unit tests for sevyn-loader (v2/loader/sevyn-loader.c).

Builds the loader with the host gcc, then drives the CLI against a
scratch tree (SEVYN_APPS_DIR / SEVYN_PRISTINE_DIR /
SEVYN_TRUSTED_KEYS_DIR / SEVYN_RUN_DIR / SEVYN_NATIVE_BIN_DIR all
under a temp dir). Bundles
are built with the stdlib zipfile module; Ed25519 keys come from
openssl. No QEMU, no Hermes — the CI harness (m3-check) covers the
guest end to end.

Run: python3 v2/loader/test-loader.py
Exit 0 = all checks pass.
"""
import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
LOADER_C = HERE / "sevyn-loader.c"
JSON_C = HERE / "json.c"

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


def run_loader(env, *args):
    p = subprocess.run(
        [str(LOADER_BIN), *args],
        env={**os.environ, **env},
        capture_output=True,
        text=True,
        timeout=30,
    )
    return p.returncode, p.stdout + p.stderr


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def canonical_json(value) -> str:
    """Canonical JSON for signature v2 (v2/app-build/SIGNING.md) —
    byte-identical to the loader's json_canonical_excluding and
    sign-bundle.mjs canonicalJSON for the str/bool/int/list/dict
    manifests built here."""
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


def sign_manifest(manifest, files, sign_key, sign_key_id=None,
                  bad_signature=False, sign_priv=None, version=2):
    """Attach a signature to manifest. files maps every bundle path
    except manifest.json to its bytes. version=1 crafts a legacy
    signature (the loader must reject it). sign_priv signs with a
    different private key than the claimed publicKey (wrong-key
    test)."""
    key_id = sign_key_id or sha256_hex(sign_key["pub"])[:16]
    if version == 1:
        signed = (f"sevyn-bundle-v1\n{manifest['id']}\n"
                  f"{manifest['version']}\n"
                  f"{manifest['bundleHash']}\n").encode()
        file_hashes = None
    else:
        file_hashes = {path: sha256_hex(data)
                       for path, data in sorted(files.items())}
        unsigned = {k: v for k, v in manifest.items()
                    if k != "signature"}
        text = "sevyn-bundle-v2\n" + canonical_json(unsigned) + "\n"
        for path, digest in file_hashes.items():
            text += f"{path}\n{digest}\n"
        signed = text.encode()
    # openssl pkeyutl cannot sign Ed25519 in one shot, so use the
    # loader's own sign helper (same libcrypto calls as the verifier).
    sig = subprocess.run(
        [str(SIGN_BIN), sign_priv or sign_key["priv"]],
        input=signed, capture_output=True, check=True,
    ).stdout
    if bad_signature:
        sig = bytes([sig[0] ^ 0xFF]) + sig[1:]
    signature = {
        "algorithm": "ed25519",
        "keyId": key_id,
        "publicKey": b64(sign_key["pub"]),
        "value": b64(sig),
    }
    if version == 2:
        signature["version"] = 2
        signature["files"] = file_hashes
    manifest["signature"] = signature
    return manifest


def make_bundle(out_path, *, app_id="files", name="Files",
                version="1.0.0", system=False, protected=False,
                permissions=None, entry=b"FAKE-HBC", color="#3b82f6",
                glyph="F", sign_key=None, sign_key_id=None,
                tamper_hash=False, bad_signature=False,
                bundle_hash=None, extra_manifest=None, native=False,
                binary=None, assets=None, sign_version=2,
                sign_priv=None, tamper_manifest=None):
    """Build a .sevyn zip. sign_key is a dict with 'pub' (32 bytes raw)
    and 'priv' (path to the PEM private key). extra_manifest is
    applied BEFORE signing (it is part of the signed manifest);
    tamper_manifest is applied AFTER signing (the tamper tests)."""
    if permissions is None:
        permissions = []
    if assets is None:
        assets = {"assets/icon.txt": b"icon"}
    if bundle_hash is None:
        bundle_hash = sha256_hex(entry)
        if tamper_hash:
            bundle_hash = "0" * 64
    manifest = {
        "id": app_id,
        "name": name,
        "version": version,
        "entry": "native" if native else "app.hbc",
        "color": color,
        "glyph": glyph,
        "system": system,
        "protected": protected,
        "permissions": permissions,
        "bundleHash": bundle_hash,
    }
    if native:
        manifest["native"] = True
        manifest["binary"] = binary
    if extra_manifest:
        manifest.update(extra_manifest)
    files = {"app.hbc": entry, **assets}
    if sign_key is not None:
        sign_manifest(manifest, files, sign_key,
                      sign_key_id=sign_key_id,
                      bad_signature=bad_signature,
                      sign_priv=sign_priv, version=sign_version)
    if tamper_manifest:
        manifest.update(tamper_manifest)
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("manifest.json", json.dumps(manifest))
        for path in sorted(files):
            z.writestr(path, files[path])
    return manifest


def rewrite_bundle(src_path, out_path, *, replace=None, add=None,
                   remove=()):
    """Copy a bundle zip, replacing/adding/removing entries — the
    post-signing tamper tool. The manifest is copied byte-for-byte
    unless replace carries a new manifest.json."""
    replace = replace or {}
    add = add or {}
    with zipfile.ZipFile(src_path) as zin, \
            zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            if item.filename in remove:
                continue
            data = replace.get(item.filename, zin.read(item.filename))
            zout.writestr(item.filename, data)
        for path, data in add.items():
            zout.writestr(path, data)


def gen_keypair(d, name):
    priv = d / f"{name}.pem"
    pub_der = d / f"{name}.der"
    subprocess.run(
        ["openssl", "genpkey", "-algorithm", "ed25519", "-out", str(priv)],
        check=True, capture_output=True)
    subprocess.run(
        ["openssl", "pkey", "-in", str(priv), "-pubout", "-outform", "DER",
         "-out", str(pub_der)],
        check=True, capture_output=True)
    # Last 32 bytes of the DER SubjectPublicKeyInfo are the raw key.
    pub = pub_der.read_bytes()[-32:]
    return {"priv": str(priv), "pub": pub}


def main():
    global LOADER_BIN, SIGN_BIN
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-loader-test-"))
    LOADER_BIN = tmp / "sevyn-loader"
    SIGN_BIN = tmp / "ed25519-sign"
    print(f"work dir: {tmp}")
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(LOADER_BIN),
         str(LOADER_C), str(JSON_C), str(HERE / "verify.c"), "-lcrypto"],
        capture_output=True, text=True)
    if build.returncode != 0:
        print("FAIL: loader build failed")
        print(build.stdout)
        print(build.stderr)
        return 1
    print("  ok: loader builds clean (-Wall -Wextra)")
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(SIGN_BIN),
         str(HERE / "ed25519-sign.c"), "-lcrypto"],
        capture_output=True, text=True)
    if build.returncode != 0:
        print("FAIL: sign helper build failed")
        print(build.stdout)
        print(build.stderr)
        return 1
    print("  ok: sign helper builds clean (-Wall -Wextra)")

    apps = tmp / "apps"
    pristine = tmp / "pristine"
    trusted = tmp / "trusted"
    run = tmp / "run"
    bin_dir = tmp / "bin"
    for d in (apps, pristine, trusted, run, bin_dir):
        d.mkdir()
    env = {
        "SEVYN_APPS_DIR": str(apps),
        "SEVYN_PRISTINE_DIR": str(pristine),
        "SEVYN_TRUSTED_KEYS_DIR": str(trusted),
        "SEVYN_RUN_DIR": str(run),
        "SEVYN_NATIVE_BIN_DIR": str(bin_dir),
    }

    trusted_key = gen_keypair(tmp, "trusted")
    other_key = gen_keypair(tmp, "other")
    (trusted / (sha256_hex(trusted_key["pub"])[:16] + ".pub")).write_bytes(
        trusted_key["pub"])

    # 1. verify: a plain unsigned bundle verifies.
    b1 = tmp / "files.sevyn"
    make_bundle(b1)
    rc, out = run_loader(env, "verify", str(b1))
    check("verify unsigned bundle", rc == 0 and "LOADER verified files" in out, out)

    # 2. install: unsigned normal app installs; registry + dir appear.
    rc, out = run_loader(env, "install", str(b1))
    check("install unsigned app", rc == 0 and "LOADER installed files 1.0.0" in out, out)
    check("app dir exists", (apps / "files" / "app.hbc").exists())
    check("app dir mode 0755 (webd can traverse)",
          (apps / "files").stat().st_mode & 0o777 == 0o755,
          oct((apps / "files").stat().st_mode))
    # Bundle zips from Python zipfile carry 0600 entries; the loader
    # must normalize installed files readable or webd (sevyn-web)
    # cannot read browser/app.hbc for PWA Add to Dock.
    for rel in ("manifest.json", "app.hbc", "assets/icon.txt"):
        mode = (apps / "files" / rel).stat().st_mode & 0o777
        check(f"installed {rel} mode 0644", mode == 0o644, oct(mode))
    check("installed assets dir mode 0755",
          (apps / "files" / "assets").stat().st_mode & 0o777 == 0o755,
          oct((apps / "files" / "assets").stat().st_mode))
    reg = json.loads((apps / "registry.json").read_text())
    check("registry has files", len(reg["apps"]) == 1 and reg["apps"][0]["id"] == "files")
    check("registry protected=false for normal app",
          reg["apps"][0]["protected"] is False)

    # 3. list shows it, with colour + glyph for the dock.
    rc, out = run_loader(env, "list")
    check("list shows files", rc == 0 and out.startswith("files|Files|1.0.0"), out)
    check("list carries color + glyph",
          "files|Files|1.0.0|#3b82f6|F|" in out, out)

    # 3b. bundle icons: manifest iconLight/iconDark surface in list
    # as absolute installed paths; a traversal icon is refused.
    bicon = tmp / "iconapp.sevyn"
    make_bundle(bicon, app_id="iconapp", name="IconApp",
                extra_manifest={"iconLight": "assets/icon-light.png",
                                "iconDark": "assets/icon-dark.png"},
                assets={"assets/icon-light.png": b"PNG-L",
                        "assets/icon-dark.png": b"PNG-D"})
    rc, out = run_loader(env, "install", str(bicon))
    check("install icon app", rc == 0, out)
    rc, out = run_loader(env, "list")
    check("list carries bundle icon paths",
          f"|iconLight={apps}/iconapp/assets/icon-light.png" in out and
          f"|iconDark={apps}/iconapp/assets/icon-dark.png" in out, out)
    bbadicon = tmp / "badicon.sevyn"
    make_bundle(bbadicon, app_id="badicon", name="BadIcon",
                extra_manifest={"iconDark": "../escape.png"})
    rc, out = run_loader(env, "install", str(bbadicon))
    check("traversal icon refused", rc == 2 and "iconDark" in out, out)

    # 4. install with a tampered bundleHash is refused.
    b2 = tmp / "bad.sevyn"
    make_bundle(b2, app_id="bad", tamper_hash=True)
    rc, out = run_loader(env, "install", str(b2))
    check("tampered bundleHash refused", rc == 2 and "bundleHash mismatch" in out, out)
    check("tampered app not in registry",
          not (apps / "bad").exists())

    # 5. self-signed app installs with a note.
    b3 = tmp / "self.sevyn"
    make_bundle(b3, app_id="self", sign_key=other_key)
    rc, out = run_loader(env, "install", str(b3))
    check("self-signed installs", rc == 0 and "LOADER note: self is self-signed" in out, out)

    # 6. bad signature is refused.
    b4 = tmp / "badsig.sevyn"
    make_bundle(b4, app_id="badsig", sign_key=other_key, bad_signature=True)
    rc, out = run_loader(env, "install", str(b4))
    check("bad signature refused", rc == 2 and "signature verification failed" in out, out)

    # 7. system app without a trusted signature is refused.
    b5 = tmp / "sys.sevyn"
    make_bundle(b5, app_id="sys", system=True, sign_key=other_key)
    rc, out = run_loader(env, "install", str(b5))
    check("unsigned system app refused", rc == 3 and "no valid trusted signature" in out, out)

    # 8. system app with a trusted signature installs; protected honoured.
    b6 = tmp / "terminal.sevyn"
    make_bundle(b6, app_id="terminal", name="Terminal", system=True,
                protected=True, sign_key=trusted_key)
    rc, out = run_loader(env, "install", str(b6))
    check("trusted system app installs", rc == 0, out)
    reg = json.loads((apps / "registry.json").read_text())
    term = [a for a in reg["apps"] if a["id"] == "terminal"][0]
    check("terminal is protected in registry", term["protected"] is True)
    check("terminal signatureKeyId recorded",
          term["signatureKeyId"] == sha256_hex(trusted_key["pub"])[:16])

    # 9. replacing a system app with an untrusted bundle is refused
    # (here the new bundle claims system:false — a downgrade attempt —
    # so the replacement check, not the system-claim check, fires).
    b7 = tmp / "terminal2.sevyn"
    make_bundle(b7, app_id="terminal", name="Terminal", version="1.0.1",
                system=False, protected=True, sign_key=other_key)
    rc, out = run_loader(env, "install", str(b7))
    check("replace system app with untrusted refused",
          rc == 3 and "requires a trusted signature" in out, out)

    # 10. replacing a system app with a trusted bundle works.
    b8 = tmp / "terminal3.sevyn"
    make_bundle(b8, app_id="terminal", name="Terminal", version="1.0.1",
                system=True, protected=True, sign_key=trusted_key)
    rc, out = run_loader(env, "install", str(b8))
    check("replace system app with trusted works", rc == 0, out)
    reg = json.loads((apps / "registry.json").read_text())
    term = [a for a in reg["apps"] if a["id"] == "terminal"][0]
    check("terminal now 1.0.1", term["version"] == "1.0.1")

    # 11. protected app cannot be uninstalled.
    rc, out = run_loader(env, "uninstall", "terminal")
    check("protected uninstall refused", rc == 3 and "is protected" in out, out)

    # 12. a normal app CAN be uninstalled, then reinstall from pristine.
    shutil.copyfile(b1, pristine / "files.sevyn")
    rc, out = run_loader(env, "uninstall", "files")
    check("uninstall normal app", rc == 0 and "LOADER uninstalled files" in out, out)
    check("app dir removed", not (apps / "files").exists())
    rc, out = run_loader(env, "list")
    check("files gone from list", "files|" not in out, out)
    rc, out = run_loader(env, "reinstall", "files")
    check("reinstall from pristine", rc == 0 and "LOADER reinstalled files from pristine" in out, out)
    check("files back after reinstall", (apps / "files" / "app.hbc").exists())

    # 13. reinstall of a non-pristine app fails.
    rc, out = run_loader(env, "reinstall", "self")
    check("reinstall non-pristine fails", rc == 2 and "not in pristine" in out, out)

    # 14. running app cannot be uninstalled (live pid file).
    (run / "self.pid").write_text(str(os.getpid()))
    rc, out = run_loader(env, "uninstall", "self")
    check("running app uninstall refused", rc == 3 and "is running" in out, out)
    (run / "self.pid").unlink()

    # 15. unknown permission is refused.
    b9 = tmp / "perm.sevyn"
    make_bundle(b9, app_id="perm", permissions=["camera.record"])
    rc, out = run_loader(env, "install", str(b9))
    check("unknown permission refused", rc == 2 and "unknown permission" in out, out)

    # 16. known permission installs and is recorded.
    b10 = tmp / "perm2.sevyn"
    make_bundle(b10, app_id="perm2", permissions=["status.read"])
    rc, out = run_loader(env, "install", str(b10))
    check("status.read installs", rc == 0, out)
    reg = json.loads((apps / "registry.json").read_text())
    p2 = [a for a in reg["apps"] if a["id"] == "perm2"][0]
    check("permission recorded", p2["permissions"] == ["status.read"])

    # 16b. cli.exec (M4) is a known permission too.
    b10b = tmp / "perm3.sevyn"
    make_bundle(b10b, app_id="perm3", permissions=["cli.exec"])
    rc, out = run_loader(env, "install", str(b10b))
    check("cli.exec installs", rc == 0, out)
    reg = json.loads((apps / "registry.json").read_text())
    p3 = [a for a in reg["apps"] if a["id"] == "perm3"][0]
    check("cli.exec recorded", p3["permissions"] == ["cli.exec"])

    # 16c. camera (Camera app) is a known permission too: without it
    # the camera bundle refuses install at seed time and the dock
    # loses a tile (M3 dock check fails on the shifted first tile).
    b10c = tmp / "perm4.sevyn"
    make_bundle(b10c, app_id="perm4", permissions=["camera", "cli.exec"])
    rc, out = run_loader(env, "install", str(b10c))
    check("camera installs", rc == 0, out)
    reg = json.loads((apps / "registry.json").read_text())
    p4 = [a for a in reg["apps"] if a["id"] == "perm4"][0]
    check("camera recorded", p4["permissions"] == ["camera", "cli.exec"])

    # 16c2. microphone (Tokrah Live) is a known permission too.
    b10c2 = tmp / "perm4b.sevyn"
    make_bundle(b10c2, app_id="perm4b",
                permissions=["camera", "microphone", "cli.exec"])
    rc, out = run_loader(env, "install", str(b10c2))
    check("microphone installs", rc == 0, out)
    reg = json.loads((apps / "registry.json").read_text())
    p4b = [a for a in reg["apps"] if a["id"] == "perm4b"][0]
    check("microphone recorded",
          p4b["permissions"] == ["camera", "microphone", "cli.exec"])

    # 16d. notifications (developer push API) is a known permission
    # too: an app declaring it installs, and the permission is
    # recorded so appd passes it to the host for Sevyn.notify.
    b10d = tmp / "perm5.sevyn"
    make_bundle(b10d, app_id="perm5", permissions=["notifications"])
    rc, out = run_loader(env, "install", str(b10d))
    check("notifications installs", rc == 0, out)
    reg = json.loads((apps / "registry.json").read_text())
    p5 = [a for a in reg["apps"] if a["id"] == "perm5"][0]
    check("notifications recorded", p5["permissions"] == ["notifications"])

    # 16e. gamepad (controller support) is a known permission too:
    # an app declaring it installs, and the permission is recorded
    # so appd passes it to the host for Sevyn.gamepads et al.
    b10e = tmp / "perm6.sevyn"
    make_bundle(b10e, app_id="perm6", permissions=["gamepad"])
    rc, out = run_loader(env, "install", str(b10e))
    check("gamepad installs", rc == 0, out)
    reg = json.loads((apps / "registry.json").read_text())
    p6 = [a for a in reg["apps"] if a["id"] == "perm6"][0]
    check("gamepad recorded", p6["permissions"] == ["gamepad"])

    # 17. reserved id "shell" is refused.
    b11 = tmp / "shell.sevyn"
    make_bundle(b11, app_id="shell")
    rc, out = run_loader(env, "install", str(b11))
    check("reserved id shell refused", rc == 2 and "invalid id" in out, out)

    # 18. a bundle with no app.hbc is refused.
    b12 = tmp / "nohbc.sevyn"
    with zipfile.ZipFile(b12, "w") as z:
        z.writestr("manifest.json", json.dumps({
            "id": "nohbc", "name": "NoHbc", "version": "1.0.0",
            "entry": "app.hbc", "color": "#000000", "glyph": "N",
            "bundleHash": "0" * 64}))
    rc, out = run_loader(env, "install", str(b12))
    check("missing app.hbc refused", rc == 2 and "no app.hbc" in out, out)

    # 19. uninstall of an unknown app fails cleanly.
    rc, out = run_loader(env, "uninstall", "nope")
    check("uninstall unknown fails", rc == 2 and "not installed" in out, out)

    # 20. registry survives a reload: list after a fresh process.
    rc, out = run_loader(env, "list")
    ids = {line.split("|")[0] for line in out.strip().splitlines()}
    check("registry persists", ids == {"files", "iconapp", "self", "terminal", "perm2", "perm3", "perm4", "perm4b", "perm5", "perm6"}, out)

    # 21. native browser (PR 2): signed with a trusted key, binary
    # present + executable under the native bin dir — installs, and
    # the registry + list + verify all carry the native fields.
    fake_browser = bin_dir / "sevyn-browser"
    fake_browser.write_text("#!/bin/sh\nexit 0\n")
    fake_browser.chmod(0o755)
    b13 = tmp / "browser.sevyn"
    make_bundle(b13, app_id="browser", name="Browser",
                permissions=["cli.exec"], sign_key=trusted_key,
                native=True, binary=str(fake_browser))
    rc, out = run_loader(env, "install", str(b13))
    check("trusted native browser installs", rc == 0, out)
    reg = json.loads((apps / "registry.json").read_text())
    brow = [a for a in reg["apps"] if a["id"] == "browser"][0]
    check("browser is native in registry", brow.get("native") is True)
    check("browser binary recorded",
          brow.get("binary") == str(fake_browser))
    rc, out = run_loader(env, "list")
    brow_line = next((l for l in out.splitlines()
                      if l.startswith("browser|")), "")
    check("list carries native= for the browser",
          f"|native={fake_browser}" in brow_line, brow_line)
    files_line = next((l for l in out.splitlines()
                       if l.startswith("files|")), "")
    check("non-native list lines carry no native field",
          "|native=" not in files_line, files_line)
    rc, out = run_loader(env, "verify", str(b13))
    check("verify reports native=1 + binary",
          rc == 0 and "native=1" in out and
          f"binary={fake_browser}" in out, out)
    # The bundle still carries app.hbc (the RN fallback).
    check("native bundle still carries app.hbc",
          (apps / "browser" / "app.hbc").exists())

    # 22. native app without a trusted signature is refused (rc 3).
    b14 = tmp / "browser-self.sevyn"
    make_bundle(b14, app_id="browser-self", name="Browser",
                sign_key=other_key, native=True,
                binary=str(fake_browser))
    rc, out = run_loader(env, "install", str(b14))
    check("unsigned native app refused",
          rc == 3 and "without a valid trusted signature" in out, out)

    # 23. native binary outside the bin dir is refused at parse time.
    b15 = tmp / "browser-outside.sevyn"
    make_bundle(b15, app_id="browser-outside", name="Browser",
                sign_key=trusted_key, native=True,
                binary="/etc/sevyn-browser")
    rc, out = run_loader(env, "install", str(b15))
    check("native binary outside bin dir refused",
          rc == 2 and "binary must be a file under" in out, out)

    # 24. native binary missing at install time is refused.
    b16 = tmp / "browser-missing.sevyn"
    make_bundle(b16, app_id="browser-missing", name="Browser",
                sign_key=trusted_key, native=True,
                binary=str(bin_dir / "sevyn-missing"))
    rc, out = run_loader(env, "install", str(b16))
    check("native binary missing at install refused",
          rc == 2 and "native binary missing" in out, out)

    # 25. entry must match the native flag, both ways.
    b17 = tmp / "browser-badentry.sevyn"
    make_bundle(b17, app_id="browser-badentry", name="Browser",
                sign_key=trusted_key, native=True,
                binary=str(fake_browser),
                extra_manifest={"entry": "app.hbc"})
    rc, out = run_loader(env, "install", str(b17))
    check("native app with entry app.hbc refused",
          rc == 2 and "native entry must be 'native'" in out, out)
    b18 = tmp / "badentry2.sevyn"
    make_bundle(b18, app_id="badentry2", name="Bad",
                extra_manifest={"entry": "native"})
    rc, out = run_loader(env, "install", str(b18))
    check("non-native app with entry native refused",
          rc == 2 and "entry must be 'app.hbc'" in out, out)

    # 26. volatile apps dir: init's marker refuses installs (rc 3)
    # instead of silently losing them on the next reboot; the seed
    # bypass (SEVYN_ALLOW_VOLATILE_INSTALL) still installs.
    marker = tmp / "apps-volatile"
    marker.write_text("")
    vol_env = {**env, "SEVYN_VOLATILE_MARKER": str(marker)}
    b19 = tmp / "volatile.sevyn"
    make_bundle(b19, app_id="volatile")
    rc, out = run_loader(vol_env, "install", str(b19))
    check("volatile apps dir install refused",
          rc == 3 and "apps dir is volatile" in out, out)
    check("volatile app not in registry",
          not (apps / "volatile").exists())
    rc, out = run_loader({**vol_env,
                          "SEVYN_ALLOW_VOLATILE_INSTALL": "1"},
                         "install", str(b19))
    check("seed bypass installs while volatile", rc == 0, out)
    check("bypassed app installed", (apps / "volatile" / "app.hbc").exists())
    marker.unlink()
    rc, out = run_loader(env, "install", str(b19))
    check("install works once marker is gone", rc == 0, out)

    # 27. build counter + refresh-pristine (Store bootstrap trap):
    # installed store 1.0.0/0, pristine now carries 1.0.2/2 (OS
    # update) -> refresh installs it; a second refresh is a no-op;
    # pristine older than installed never downgrades; a deleted
    # stock app is not resurrected (uninstall tombstone, section
    # 37 covers the heal side).
    b20 = tmp / "store-old.sevyn"
    make_bundle(b20, app_id="store", name="Store", version="1.0.0")
    rc, out = run_loader(env, "install", str(b20))
    check("old store installs", rc == 0, out)
    make_bundle(pristine / "store.sevyn", app_id="store", name="Store",
                version="1.0.2", extra_manifest={"build": 2})
    rc, out = run_loader(env, "refresh-pristine")
    check("refresh-pristine upgrades installed store",
          rc == 0 and "LOADER refreshed store 1.0.0/0 -> 1.0.2/2" in out, out)
    reg = json.loads((apps / "registry.json").read_text())
    st = [a for a in reg["apps"] if a["id"] == "store"][0]
    check("registry records build", st["version"] == "1.0.2" and st["build"] == 2)
    rc, out = run_loader(env, "list")
    check("list carries build=2", "|build=2|" in out, out)
    rc, out = run_loader(env, "verify", str(pristine / "store.sevyn"))
    check("verify prints build", rc == 0 and "build=2" in out, out)
    rc, out = run_loader(env, "refresh-pristine")
    check("refresh again is a no-op",
          rc == 0 and "0 refreshed" in out, out)
    # Build-only newer pristine also refreshes.
    make_bundle(pristine / "store.sevyn", app_id="store", name="Store",
                version="1.0.2", extra_manifest={"build": 3})
    rc, out = run_loader(env, "refresh-pristine")
    check("build-only pristine refresh",
          rc == 0 and "refreshed store 1.0.2/2 -> 1.0.2/3" in out, out)
    # Older pristine never downgrades a Store-updated app.
    make_bundle(pristine / "store.sevyn", app_id="store", name="Store",
                version="1.0.0")
    rc, out = run_loader(env, "refresh-pristine")
    check("older pristine does not downgrade",
          rc == 0 and "0 refreshed" in out, out)
    reg = json.loads((apps / "registry.json").read_text())
    st = [a for a in reg["apps"] if a["id"] == "store"][0]
    check("still 1.0.2/3 after older pristine",
          st["version"] == "1.0.2" and st["build"] == 3)
    # Same (version, build), different bundleHash, trusted pristine:
    # the image is the stock authority at equal stamps, so refresh
    # replaces a same-stamp bundle built from older source (GF65
    # Browser fixture shadowing, 2026-12-20).
    make_bundle(pristine / "store.sevyn", app_id="store", name="Store",
                version="1.0.2", entry=b"NEW-HBC",
                extra_manifest={"build": 3}, sign_key=trusted_key)
    rc, out = run_loader(env, "refresh-pristine")
    check("same-stamp trusted pristine hash refresh",
          rc == 0 and "refreshed store 1.0.2/3 -> 1.0.2/3" in out, out)
    check("refreshed bundle content installed",
          (apps / "store" / "app.hbc").read_bytes() == b"NEW-HBC")
    # Same stamp, different hash, UNSIGNED pristine: no refresh —
    # only a trusted pristine bundle is the stock authority.
    make_bundle(pristine / "store.sevyn", app_id="store", name="Store",
                version="1.0.2", entry=b"OTHER-HBC",
                extra_manifest={"build": 3})
    rc, out = run_loader(env, "refresh-pristine")
    check("same-stamp unsigned pristine does not refresh",
          rc == 0 and "0 refreshed" in out, out)
    check("installed content unchanged after unsigned pristine",
          (apps / "store" / "app.hbc").read_bytes() == b"NEW-HBC")
    # Deleted stock app stays deleted.
    rc, out = run_loader(env, "uninstall", "store")
    check("store uninstalls", rc == 0, out)
    make_bundle(pristine / "store.sevyn", app_id="store", name="Store",
                version="9.9.9", extra_manifest={"build": 9})
    rc, out = run_loader(env, "refresh-pristine")
    check("deleted app not resurrected",
          rc == 0 and not (apps / "store").exists(), out)
    # Invalid build refused.
    b21 = tmp / "badbuild.sevyn"
    make_bundle(b21, app_id="badbuild", extra_manifest={"build": -1})
    rc, out = run_loader(env, "install", str(b21))
    check("negative build refused", rc == 2 and "build must be" in out, out)

    # 28. Signature v2 covers the WHOLE manifest: editing permissions
    # (or claiming system) on a signed bundle after signing refuses
    # it. Under v1 both edits verified fine — that was the hole.
    b22 = tmp / "tamperperm.sevyn"
    make_bundle(b22, app_id="tamperperm", permissions=[],
                sign_key=other_key,
                tamper_manifest={"permissions": ["cli.exec"]})
    rc, out = run_loader(env, "install", str(b22))
    check("permission tamper on signed bundle refused",
          rc == 2 and "signature verification failed" in out, out)
    check("tampered-permission app not installed",
          not (apps / "tamperperm").exists())
    rc, out = run_loader(env, "verify", str(b22))
    check("verify also refuses permission tamper",
          rc == 2 and "signature verification failed" in out, out)
    b22b = tmp / "tampersys.sevyn"
    make_bundle(b22b, app_id="tampersys", system=False,
                sign_key=trusted_key,
                tamper_manifest={"system": True, "protected": True})
    rc, out = run_loader(env, "install", str(b22b))
    check("system claim added after trusted signing refused",
          rc == 2 and "signature verification failed" in out, out)

    # 29. Signature v2 covers every file: swapping an asset, adding a
    # file, or removing a file after signing all refuse the bundle.
    b23 = tmp / "assetbase.sevyn"
    make_bundle(b23, app_id="assetapp", sign_key=other_key)
    b23a = tmp / "assetswap.sevyn"
    rewrite_bundle(b23, b23a, replace={"assets/icon.txt": b"evil"})
    rc, out = run_loader(env, "install", str(b23a))
    check("asset swap on signed bundle refused",
          rc == 2 and "does not match bundle contents" in out, out)
    b23b = tmp / "assetadd.sevyn"
    rewrite_bundle(b23, b23b, add={"assets/extra.txt": b"extra"})
    rc, out = run_loader(env, "install", str(b23b))
    check("added file on signed bundle refused",
          rc == 2 and "does not match bundle contents" in out, out)
    b23c = tmp / "assetremove.sevyn"
    rewrite_bundle(b23, b23c, remove=("assets/icon.txt",))
    rc, out = run_loader(env, "install", str(b23c))
    check("removed file on signed bundle refused",
          rc == 2 and "does not match bundle contents" in out, out)
    rc, out = run_loader(env, "install", str(b23))
    check("untampered signed bundle still installs", rc == 0, out)

    # 30. A signature made by a different private key than the
    # claimed publicKey refuses (wrong-key signature).
    b24 = tmp / "wrongkey.sevyn"
    make_bundle(b24, app_id="wrongkey", sign_key=other_key,
                sign_priv=trusted_key["priv"])
    rc, out = run_loader(env, "install", str(b24))
    check("wrong-key signature refused",
          rc == 2 and "signature verification failed" in out, out)

    # 31. Signature v1 is rejected outright (fail closed): it covered
    # only id/version/bundleHash. Re-signing is the fix.
    b25 = tmp / "v1sig.sevyn"
    make_bundle(b25, app_id="v1sig", sign_key=other_key, sign_version=1)
    rc, out = run_loader(env, "install", str(b25))
    check("v1 signature refused with re-sign error",
          rc == 2 and "signature version 1 no longer accepted" in out, out)
    rc, out = run_loader(env, "verify", str(b25))
    check("verify refuses v1 signature too",
          rc == 2 and "signature version 1 no longer accepted" in out, out)

    # 32. A symlink inside a signed bundle refuses it (its target's
    # bytes are not covered by the file hashes).
    b26 = tmp / "symlink.sevyn"
    make_bundle(b26, app_id="symlinkapp", sign_key=other_key)
    b26b = tmp / "symlink2.sevyn"
    with zipfile.ZipFile(b26) as zin, \
            zipfile.ZipFile(b26b, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            zout.writestr(item.filename, zin.read(item.filename))
        link = zipfile.ZipInfo("assets/link")
        link.create_system = 3  # unix
        link.external_attr = 0o120777 << 16
        zout.writestr(link, "/etc/passwd")
    rc, out = run_loader(env, "install", str(b26b))
    check("symlink in signed bundle refused",
          rc == 2 and "symlink or special file" in out, out)

    # 33. Key continuity: a signed app can only be replaced by the
    # same key (or a trusted key — official takeover / image-key
    # rotation). Unsigned-over-signed and other-key-over-signed are
    # policy refusals (rc 3), in install and verify alike.
    third_key = gen_keypair(tmp, "third")
    b27 = tmp / "cont1.sevyn"
    make_bundle(b27, app_id="cont", version="1.0.0", sign_key=other_key)
    rc, out = run_loader(env, "install", str(b27))
    check("continuity: signed app installs", rc == 0, out)
    b27b = tmp / "cont2.sevyn"
    make_bundle(b27b, app_id="cont", version="1.0.1", sign_key=other_key)
    rc, out = run_loader(env, "install", str(b27b))
    check("continuity: same-key replacement ok", rc == 0, out)
    b27c = tmp / "cont3.sevyn"
    make_bundle(b27c, app_id="cont", version="1.0.2", sign_key=third_key)
    rc, out = run_loader(env, "install", str(b27c))
    check("continuity: different-key replacement refused",
          rc == 3 and "key continuity" in out, out)
    rc, out = run_loader(env, "verify", str(b27c))
    check("continuity: verify mirrors the refusal",
          rc == 3 and "key continuity" in out, out)
    b27d = tmp / "cont4.sevyn"
    make_bundle(b27d, app_id="cont", version="1.0.3")
    rc, out = run_loader(env, "install", str(b27d))
    check("continuity: unsigned over signed refused",
          rc == 3 and "key continuity" in out, out)
    reg = json.loads((apps / "registry.json").read_text())
    cont = [a for a in reg["apps"] if a["id"] == "cont"][0]
    check("continuity: still 1.0.1 after refusals",
          cont["version"] == "1.0.1")
    b27e = tmp / "cont5.sevyn"
    make_bundle(b27e, app_id="cont", version="1.0.4",
                sign_key=trusted_key)
    rc, out = run_loader(env, "install", str(b27e))
    check("continuity: trusted key may take over", rc == 0, out)
    rc, out = run_loader(env, "install", str(b27b))
    check("continuity: self-signed over trusted-signed refused",
          rc == 3 and "key continuity" in out, out)

    # 34. Unsigned -> signed binds the id to that key from then on.
    b28 = tmp / "bind1.sevyn"
    make_bundle(b28, app_id="bind", version="1.0.0")
    rc, out = run_loader(env, "install", str(b28))
    check("bind: unsigned installs", rc == 0, out)
    b28b = tmp / "bind2.sevyn"
    make_bundle(b28b, app_id="bind", version="1.0.1", sign_key=other_key)
    rc, out = run_loader(env, "install", str(b28b))
    check("bind: signed over unsigned ok (binds key)", rc == 0, out)
    rc, out = run_loader(env, "install", str(b28))
    check("bind: unsigned over now-signed refused",
          rc == 3 and "key continuity" in out, out)

    # 35. Shell components require a signature (self-signed allowed);
    # verify mirrors install.
    b29 = tmp / "dock-unsigned.sevyn"
    make_bundle(b29, app_id="mydock",
                extra_manifest={"kind": "shell-component",
                                "slot": "dock"})
    rc, out = run_loader(env, "install", str(b29))
    check("unsigned shell-component install refused",
          rc == 3 and "shell-component" in out, out)
    rc, out = run_loader(env, "verify", str(b29))
    check("unsigned shell-component verify refused",
          rc == 3 and "shell-component" in out, out)
    b29b = tmp / "dock-signed.sevyn"
    make_bundle(b29b, app_id="mydock", sign_key=other_key,
                extra_manifest={"kind": "shell-component",
                                "slot": "dock"})
    rc, out = run_loader(env, "install", str(b29b))
    check("self-signed shell-component installs", rc == 0, out)

    # 36. PWA (Add to Dock): unsigned user bundle with a valid pwa
    # block installs + dedupes by id; http / cross-origin /
    # out-of-scope / system-claiming PWAs refuse.
    pwa = {"startUrl": "https://tokrah.app/app/home",
           "scope": "https://tokrah.app/app/",
           "display": "standalone"}
    b30 = tmp / "pwa.sevyn"
    make_bundle(b30, app_id="pwa-tokrah-app-abc123", name="Tokrah",
                extra_manifest={"pwa": pwa, "build": 10,
                                "permissions": ["cli.exec"],
                                "renderer": "fabric"})
    rc, out = run_loader(env, "install", str(b30))
    check("pwa unsigned user bundle installs", rc == 0, out)
    make_bundle(b30, app_id="pwa-tokrah-app-abc123", name="Tokrah",
                extra_manifest={"pwa": pwa, "build": 11,
                                "permissions": ["cli.exec"],
                                "renderer": "fabric"})
    rc, out = run_loader(env, "install", str(b30))
    check("pwa re-add replaces in place", rc == 0, out)
    rc, out = run_loader(env, "list")
    check("pwa listed once", out.count("pwa-tokrah-app-abc123") == 1, out)
    for label, bad in [
        ("http", {**pwa, "startUrl": "http://tokrah.app/app/",
                  "scope": "http://tokrah.app/app/"}),
        ("cross-origin", {**pwa, "scope": "https://evil.app/"}),
        ("out-of-scope", {**pwa,
                          "startUrl": "https://tokrah.app/other"}),
    ]:
        bb = tmp / f"pwa-{label}.sevyn"
        make_bundle(bb, app_id="pwa-bad", extra_manifest={"pwa": bad})
        rc, out = run_loader(env, "install", str(bb))
        check(f"pwa {label} refused", rc != 0 and "pwa" in out, out)
    bb = tmp / "pwa-system.sevyn"
    make_bundle(bb, app_id="pwa-sys",
                extra_manifest={"pwa": pwa, "system": True})
    rc, out = run_loader(env, "install", str(bb))
    check("pwa system claim refused", rc != 0, out)
    rc, out = run_loader(env, "uninstall", "pwa-tokrah-app-abc123")
    check("pwa uninstall removes it", rc == 0, out)

    # 37. Registry self-heal: refresh-pristine reinstalls stock
    # apps missing from the registry and entries whose app
    # dir/manifest is gone, but a stock app the user uninstalled
    # leaves a tombstone in removed-stock.json and stays deleted
    # across refreshes until install/reinstall clears it.
    def registry_ids():
        reg = json.loads((apps / "registry.json").read_text())
        return [a["id"] for a in reg["apps"]]

    def tombstones():
        p = apps / "removed-stock.json"
        if not p.exists():
            return []
        return json.loads(p.read_text())["removed"]

    # Missing stock app is healed (the GF65 6-apps trap: registry
    # exists, stock entries absent, refresh used to skip them).
    make_bundle(pristine / "healapp.sevyn", app_id="healapp",
                name="Heal", version="1.2.3")
    check("healapp starts missing", "healapp" not in registry_ids())
    rc, out = run_loader(env, "refresh-pristine")
    check("missing stock app healed",
          rc == 0 and
          "LOADER healed missing stock app healapp 1.2.3/0" in out,
          out)
    check("healed app dir + registry entry",
          (apps / "healapp" / "app.hbc").exists() and
          "healapp" in registry_ids())
    check("heal wrote no tombstone", "healapp" not in tombstones())

    # Uninstalled stock app stays deleted across refreshes.
    make_bundle(pristine / "goneapp.sevyn", app_id="goneapp",
                name="Gone", version="1.0.0")
    rc, out = run_loader(env, "refresh-pristine")
    check("goneapp healed in first",
          rc == 0 and "healed missing stock app goneapp" in out, out)
    rc, out = run_loader(env, "uninstall", "goneapp")
    check("goneapp uninstalls", rc == 0, out)
    check("uninstall wrote tombstone", "goneapp" in tombstones(),
          str(tombstones()))
    # Section 27's deleted store left one too.
    check("store tombstone from section 27", "store" in tombstones(),
          str(tombstones()))
    for attempt in (1, 2):
        rc, out = run_loader(env, "refresh-pristine")
        check(f"uninstalled stock stays deleted (refresh {attempt})",
              rc == 0 and "goneapp stays removed" in out and
              not (apps / "goneapp").exists() and
              "goneapp" not in registry_ids() and
              not (apps / "store").exists(), out)

    # Reinstall clears the tombstone; a later registry loss heals.
    rc, out = run_loader(env, "reinstall", "goneapp")
    check("goneapp reinstalls from pristine",
          rc == 0 and (apps / "goneapp" / "app.hbc").exists(), out)
    check("reinstall cleared tombstone",
          "goneapp" not in tombstones(), str(tombstones()))
    reg = json.loads((apps / "registry.json").read_text())
    reg["apps"] = [a for a in reg["apps"] if a["id"] != "goneapp"]
    (apps / "registry.json").write_text(json.dumps(reg))
    shutil.rmtree(apps / "goneapp")
    rc, out = run_loader(env, "refresh-pristine")
    check("registry loss after reinstall heals again",
          rc == 0 and "healed missing stock app goneapp" in out and
          (apps / "goneapp" / "app.hbc").exists() and
          "goneapp" in registry_ids(), out)

    # Damaged entry (manifest missing) is healed from pristine,
    # even when pristine is older than the registry stamp: the
    # installed copy cannot run, pristine is the recovery path.
    make_bundle(pristine / "damagedapp.sevyn", app_id="damagedapp",
                name="Damaged", version="2.0.0")
    rc, out = run_loader(env, "install",
                         str(pristine / "damagedapp.sevyn"))
    check("damagedapp installs", rc == 0, out)
    make_bundle(pristine / "damagedapp.sevyn", app_id="damagedapp",
                name="Damaged", version="1.0.0")
    (apps / "damagedapp" / "manifest.json").unlink()
    rc, out = run_loader(env, "refresh-pristine")
    check("damaged entry (manifest gone) healed",
          rc == 0 and
          "LOADER healed damaged stock app damagedapp "
          "2.0.0/0 -> 1.0.0/0" in out and
          (apps / "damagedapp" / "manifest.json").exists(), out)

    # Damaged entry (whole app dir missing) is healed too.
    make_bundle(pristine / "brokendir.sevyn", app_id="brokendir",
                name="BrokenDir", version="1.0.0")
    rc, out = run_loader(env, "install",
                         str(pristine / "brokendir.sevyn"))
    check("brokendir installs", rc == 0, out)
    shutil.rmtree(apps / "brokendir")
    rc, out = run_loader(env, "refresh-pristine")
    check("damaged entry (dir gone) healed",
          rc == 0 and "healed damaged stock app brokendir" in out and
          (apps / "brokendir" / "app.hbc").exists() and
          "brokendir" in registry_ids(), out)

    # Damaged entry (installed contents corrupt, manifest intact,
    # stamps equal) is healed too: refresh-pristine verifies the
    # installed app.hbc against manifest bundleHash, not just
    # dir/manifest presence (GF65 black stock apps Dec 28-29 — a
    # corrupt installed bundle survived every refresh because the
    # stamp compare saw nothing newer).
    make_bundle(pristine / "corruptapp.sevyn", app_id="corruptapp",
                name="Corrupt", version="1.0.0")
    rc, out = run_loader(env, "install",
                         str(pristine / "corruptapp.sevyn"))
    check("corruptapp installs", rc == 0, out)
    good_hbc = (apps / "corruptapp" / "app.hbc").read_bytes()
    (apps / "corruptapp" / "app.hbc").write_bytes(b"TRUNCATED")
    rc, out = run_loader(env, "refresh-pristine")
    check("damaged entry (corrupt app.hbc, same stamp) healed",
          rc == 0 and "healed damaged stock app corruptapp" in out and
          (apps / "corruptapp" / "app.hbc").read_bytes() == good_hbc,
          out)
    # A healthy same-stamp entry is NOT reinstalled (no loop).
    rc, out = run_loader(env, "refresh-pristine")
    check("healthy stock not re-healed",
          rc == 0 and "corruptapp" not in out, out)

    # Uninstalling a non-stock app writes no tombstone (refresh
    # only ever installs pristine bundles, so none is needed).
    b31 = tmp / "plainapp.sevyn"
    make_bundle(b31, app_id="plainapp", name="Plain")
    rc, out = run_loader(env, "install", str(b31))
    check("plainapp installs", rc == 0, out)
    rc, out = run_loader(env, "uninstall", "plainapp")
    check("plainapp uninstalls, no tombstone",
          rc == 0 and "plainapp" not in tombstones(),
          str(tombstones()))
    rc, out = run_loader(env, "refresh-pristine")
    check("plainapp not healed back (not stock)",
          rc == 0 and not (apps / "plainapp").exists(), out)

    # Registry guard (GF65 wipe): a malformed entry must block the
    # next save instead of being silently truncated away, and the
    # on-disk registry must be preserved byte-for-byte.
    reg_path = apps / "registry.json"
    reg = json.loads(reg_path.read_text())
    reg["apps"].append({"id": "broken-entry"})  # no name/version/path
    reg_path.write_text(json.dumps(reg))
    before = reg_path.read_bytes()
    b32 = tmp / "guardapp.sevyn"
    make_bundle(b32, app_id="guardapp", name="Guard")
    rc, out = run_loader(env, "install", str(b32))
    check("malformed registry entry blocks install save",
          rc != 0 and "malformed" in out, out)
    check("registry preserved after refused save",
          reg_path.read_bytes() == before)
    # Repair by dropping the malformed entry; install then works
    # and leaves a backup of the previous registry.
    reg["apps"] = [a for a in reg["apps"]
                   if a.get("id") != "broken-entry"]
    reg_path.write_text(json.dumps(reg))
    rc, out = run_loader(env, "install", str(b32))
    check("install works after registry repair", rc == 0, out)
    bak_path = apps / "registry.json.bak"
    check("registry backup written on save",
          bak_path.exists() and
          "guardapp" not in
          [a["id"] for a in json.loads(bak_path.read_text())["apps"]])

    # Lost registry.json heals from the backup on load (LIST sees
    # the backed-up apps), and the next install re-materializes
    # registry.json without losing them.
    bak_ids = [a["id"] for a in json.loads(bak_path.read_text())["apps"]]
    reg_path.unlink()
    rc, out = run_loader(env, "list")
    check("lost registry heals from backup on list",
          rc == 0 and all(i in out for i in bak_ids), out)
    b33 = tmp / "healapp.sevyn"
    make_bundle(b33, app_id="healapp", name="Heal")
    rc, out = run_loader(env, "install", str(b33))
    check("install after registry loss keeps backed-up apps",
          rc == 0 and reg_path.exists() and
          all(i in registry_ids() for i in bak_ids) and
          "healapp" in registry_ids(), out)

    # Unreadable registry (a directory in its place) is NOT an
    # empty registry: install must fail closed, never save over it.
    reg_path.unlink()
    reg_path.mkdir()
    rc, out = run_loader(env, "install", str(b33))
    check("unreadable registry fails closed",
          rc != 0 and reg_path.is_dir(), out)
    reg_path.rmdir()

    # 38. Window block (launch size + header opt-out): a valid
    # window installs (header false/true, size pair, header
    # only); a malformed block refuses install and verify.
    for label, window in [
        ("header-false", {"header": False}),
        ("header-true-size", {"width": 480, "height": 800,
                              "header": True}),
        ("size-only", {"width": 1024, "height": 700}),
        ("empty", {}),
    ]:
        bw = tmp / f"window-{label}.sevyn"
        make_bundle(bw, app_id="windowapp", name="Window",
                    extra_manifest={"window": window})
        rc, out = run_loader(env, "install", str(bw))
        check(f"window {label} installs", rc == 0, out)
    rc, out = run_loader(env, "uninstall", "windowapp")
    check("window app uninstalls", rc == 0, out)
    for label, window in [
        ("non-object", "big"),
        ("header-string", {"header": "no"}),
        ("header-number", {"header": 0}),
        ("width-string", {"width": "480", "height": 800}),
        ("width-small", {"width": 99, "height": 800}),
        ("height-large", {"width": 480, "height": 4097}),
        ("width-fraction", {"width": 480.5, "height": 800}),
    ]:
        bw = tmp / f"window-bad-{label}.sevyn"
        make_bundle(bw, app_id="windowbad", name="WindowBad",
                    extra_manifest={"window": window})
        rc, out = run_loader(env, "install", str(bw))
        check(f"window {label} install refused",
              rc != 0 and "window" in out, out)
        rc, out = run_loader(env, "verify", str(bw))
        check(f"window {label} verify refused",
              rc != 0 and "window" in out, out)

    print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURES: {FAILURES}")
        print(f"work dir kept at {tmp}")
        return 1
    print("ALL LOADER TESTS PASS")
    shutil.rmtree(tmp, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

