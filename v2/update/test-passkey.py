#!/usr/bin/env python3
"""Host-side tests for `sevyn passkey` (v2/update/sevyn.c): the
platform WebAuthn authenticator (ES256, attestation "none",
passcode-gated user verification).

Builds the CLI with the host gcc, drives create/get ceremonies
against temp lock/passkey records, and verifies the results the way
a relying party would: parse the attestation object (CBOR), check
rpIdHash / flags / credential id / COSE key, then verify the
assertion signature with openssl against the attested public key.
No QEMU, no Genesis, no live Zitadel — the GF65 proof (Falcon
consent prompt + real Sevyn ID sign-in) is separate and owed.

Coverage:
- status honesty (ES256, attestation none, no USB keys, passcode
  state) and create refusing before a passcode exists;
- create: clientDataJSON (type/challenge/origin/crossOrigin),
  attestation fmt "none" + empty attStmt, authData rpIdHash,
  UP|UV|AT flags, signCount 0, zero AAGUID, credential id match,
  COSE_Key {kty EC2, alg -7, crv P-256, x, y};
- get: UP|UV flags, signCount increments and persists, userHandle,
  ECDSA-SHA256 signature verifies over authData||SHA256(clientData);
- gates: wrong passcode (NotAllowedError), rpId/origin mismatch
  (SecurityError), http origin refused, short challenge refused,
  ES256 not offered (NotSupportedError), excludeCredentials hit
  (InvalidStateError);
- storage: dir 0700, record 0600, private key encrypted (no DER,
  no passcode on disk), list carries no secret material;
- resident replacement (same rpId+userId replaces), remove is
  passcode-gated and final (get after remove fails).

Run: python3 v2/update/test-passkey.py
Exit 0 = all checks pass.
"""
import base64
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEVYN_C = HERE / "sevyn.c"
FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def b64url_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


# Minimal CBOR decoder (maps, arrays, byte/text strings, ints).
def cbor_decode(data, pos=0):
    first = data[pos]
    major, info = first >> 5, first & 0x1F
    pos += 1
    if info < 24:
        val = info
    elif info == 24:
        val = data[pos]; pos += 1
    elif info == 25:
        val = int.from_bytes(data[pos:pos + 2], "big"); pos += 2
    elif info == 26:
        val = int.from_bytes(data[pos:pos + 4], "big"); pos += 4
    elif info == 27:
        val = int.from_bytes(data[pos:pos + 8], "big"); pos += 8
    else:
        raise ValueError(f"unsupported CBOR info {info}")
    if major == 0:
        return val, pos
    if major == 1:
        return -1 - val, pos
    if major == 2:
        return data[pos:pos + val], pos + val
    if major == 3:
        return data[pos:pos + val].decode(), pos + val
    if major == 4:
        items = []
        for _ in range(val):
            item, pos = cbor_decode(data, pos)
            items.append(item)
        return items, pos
    if major == 5:
        out = {}
        for _ in range(val):
            key, pos = cbor_decode(data, pos)
            value, pos = cbor_decode(data, pos)
            out[key] = value
        return out, pos
    raise ValueError(f"unsupported CBOR major {major}")


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-passkey-test-"))
    binary = tmp / "sevyn"
    build = subprocess.run(
        ["gcc", "-O1", "-Wall", "-Wextra", "-o", str(binary),
         str(SEVYN_C), "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True)
    if build.returncode != 0:
        print(build.stderr[-4000:])
        print("FAIL: sevyn.c does not build")
        return 1

    lock_dir = tmp / "lock"
    lock_dir.mkdir()
    env = dict(os.environ)
    env["SEVYN_LOCK_RECORD_PATH"] = str(lock_dir / "passcode")
    env["SEVYN_PASSKEY_DIR"] = str(tmp / "passkeys")

    def run(args):
        return subprocess.run([str(binary)] + args, capture_output=True,
                              text=True, env=env, timeout=60)

    def ceremony(kind, passcode, request):
        r = run(["passkey", kind, passcode,
                 b64url(json.dumps(request).encode())])
        try:
            return r.returncode, json.loads(r.stdout), r
        except json.JSONDecodeError:
            return r.returncode, {}, r

    create_req = {
        "origin": "https://auth.sevynid.com",
        "rpId": "sevynid.com",
        "rpName": "Sevyn ID",
        "challenge": b64url(b"\x01" * 32),
        "userId": b64url(b"user-42"),
        "userName": "kevon",
        "userDisplayName": "Kevon",
        "excludeCredentials": [],
        "algorithms": [-7, -257],
    }
    get_req = {
        "origin": "https://auth.sevynid.com",
        "rpId": "sevynid.com",
        "challenge": b64url(b"\x02" * 32),
        "allowCredentials": [],
    }

    # Status + no-passcode gate.
    r = run(["passkey", "status"])
    status = json.loads(r.stdout)
    check("status: platform ES256, attestation none, no USB keys",
          r.returncode == 0 and status["platformAuthenticator"] is True
          and status["algorithm"] == "ES256"
          and status["attestation"] == "none"
          and status["usbSecurityKeys"] is False
          and status["passcodeSet"] is False and status["count"] == 0,
          r.stdout)
    code, out, _ = ceremony("create", "123456", create_req)
    check("create refuses with no passcode set (no ungated keys)",
          code == 1 and out.get("name") == "NotSupportedError", str(out))

    r = run(["lock", "set-passcode", "123456", "123456"])
    check("passcode set", r.returncode == 0, r.stderr)

    # Create ceremony, verified like an RP.
    code, cred, r = ceremony("create", "123456", create_req)
    check("create succeeds", code == 0 and cred.get("type") == "public-key",
          r.stdout + r.stderr)
    cred_id = b64url_decode(cred["id"])
    check("credential id is 32 bytes, rawId matches",
          len(cred_id) == 32 and cred["rawId"] == cred["id"])
    check("authenticatorAttachment platform, transports internal",
          cred["authenticatorAttachment"] == "platform"
          and cred["response"]["transports"] == ["internal"])
    client_data = json.loads(
        b64url_decode(cred["response"]["clientDataJSON"]))
    check("clientDataJSON binds type/challenge/origin",
          client_data == {"type": "webauthn.create",
                          "challenge": create_req["challenge"],
                          "origin": "https://auth.sevynid.com",
                          "crossOrigin": False},
          str(client_data))
    att, end = cbor_decode(b64url_decode(cred["response"]["attestationObject"]))
    check("attestationObject is complete CBOR, fmt none, empty attStmt",
          end == len(b64url_decode(cred["response"]["attestationObject"]))
          and att["fmt"] == "none" and att["attStmt"] == {})
    auth = att["authData"]
    check("authData rpIdHash is SHA256(rpId)",
          auth[:32] == hashlib.sha256(b"sevynid.com").digest())
    check("authData flags UP|UV|AT", auth[32] == 0x45, hex(auth[32]))
    check("authData signCount 0 at creation",
          int.from_bytes(auth[33:37], "big") == 0)
    check("authData AAGUID is zero (none attestation, stated)",
          auth[37:53] == b"\x00" * 16)
    id_len = int.from_bytes(auth[53:55], "big")
    check("attested credential id matches",
          auth[55:55 + id_len] == cred_id)
    cose, cose_end = cbor_decode(auth, 55 + id_len)
    check("COSE key is ES256 P-256 and ends authData",
          cose_end == len(auth) and cose[1] == 2 and cose[3] == -7
          and cose[-1] == 1 and len(cose[-2]) == 32
          and len(cose[-3]) == 32, str(cose.keys()))
    pub_x, pub_y = cose[-2], cose[-3]

    # Storage shape.
    pk_dir = tmp / "passkeys"
    records = list(pk_dir.glob("*.json"))
    check("one record stored", len(records) == 1, str(records))
    check("passkey dir mode 0700",
          stat.S_IMODE(pk_dir.stat().st_mode) == 0o700)
    check("record mode 0600",
          stat.S_IMODE(records[0].stat().st_mode) == 0o600)
    record_text = records[0].read_text()
    check("passcode nowhere in the record", "123456" not in record_text)
    record = json.loads(record_text)
    check("private key stored encrypted (salt/iv/tag/key, no DER)",
          all(k in record for k in ("salt", "iv", "tag", "key"))
          and b64url_decode(record["key"])[:2] != b"\x30\x81")

    r = run(["passkey", "list"])
    listing = json.loads(r.stdout)["passkeys"]
    check("list shows the passkey, no secret material",
          len(listing) == 1 and listing[0]["rpId"] == "sevynid.com"
          and listing[0]["userName"] == "kevon"
          and "\"key\":" not in r.stdout and "\"salt\":" not in r.stdout,
          r.stdout)
    r = run(["passkey", "status"])
    check("status count 1, passcodeSet true",
          json.loads(r.stdout)["count"] == 1
          and json.loads(r.stdout)["passcodeSet"] is True)

    # Get ceremony + signature verification via openssl.
    # SPKI DER for EC P-256: fixed prefix + uncompressed point.
    spki = bytes.fromhex(
        "3059301306072a8648ce3d020106082a8648ce3d03010703420004")
    pub_der = tmp / "pub.der"
    pub_der.write_bytes(spki + pub_x + pub_y)
    pub_pem = tmp / "pub.pem"
    subprocess.run(["openssl", "pkey", "-pubin", "-inform", "DER",
                    "-in", str(pub_der), "-out", str(pub_pem)],
                   capture_output=True, check=True)

    def verify_assertion(out, label):
        resp = out["response"]
        auth_data = b64url_decode(resp["authenticatorData"])
        cd = b64url_decode(resp["clientDataJSON"])
        check(f"{label}: authData rpIdHash + UP|UV flags",
              auth_data[:32] == hashlib.sha256(b"sevynid.com").digest()
              and auth_data[32] == 0x05)
        signed = tmp / "signed.bin"
        signed.write_bytes(auth_data + hashlib.sha256(cd).digest())
        sig = tmp / "sig.bin"
        sig.write_bytes(b64url_decode(resp["signature"]))
        v = subprocess.run(
            ["openssl", "dgst", "-sha256", "-verify", str(pub_pem),
             "-signature", str(sig), str(signed)],
            capture_output=True, text=True)
        check(f"{label}: ECDSA signature verifies", v.returncode == 0,
              v.stdout + v.stderr)
        return int.from_bytes(auth_data[33:37], "big")

    code, assertion, r = ceremony("get", "123456", get_req)
    check("get succeeds (discoverable credential)",
          code == 0 and assertion["id"] == cred["id"], r.stdout + r.stderr)
    check("userHandle round-trips",
          b64url_decode(assertion["response"]["userHandle"]) == b"user-42")
    count1 = verify_assertion(assertion, "get #1")
    check("signCount starts at 1", count1 == 1, str(count1))

    code, assertion2, _ = ceremony(
        "get", "123456", dict(get_req, allowCredentials=[cred["id"]],
                              challenge=b64url(b"\x03" * 32)))
    count2 = verify_assertion(assertion2, "get #2")
    check("signCount increments and persists", count2 == 2, str(count2))

    # Gates.
    code, out, _ = ceremony("get", "000000", get_req)
    check("wrong passcode -> NotAllowedError",
          code == 1 and out.get("name") == "NotAllowedError", str(out))
    code, out, _ = ceremony("get", "123456", dict(get_req, rpId="evil.com"))
    check("rpId/origin mismatch -> SecurityError",
          code == 1 and out.get("name") == "SecurityError", str(out))
    code, out, _ = ceremony(
        "get", "123456",
        dict(get_req, origin="http://auth.sevynid.com"))
    check("http origin -> SecurityError",
          code == 1 and out.get("name") == "SecurityError", str(out))
    code, out, _ = ceremony(
        "get", "123456", dict(get_req, challenge=b64url(b"\x01" * 8)))
    check("short challenge refused", code == 1, str(out))
    code, out, _ = ceremony(
        "create", "123456", dict(create_req, algorithms=[-257]))
    check("ES256 not offered -> NotSupportedError",
          code == 1 and out.get("name") == "NotSupportedError", str(out))
    code, out, _ = ceremony(
        "create", "123456",
        dict(create_req, excludeCredentials=[cred["id"]]))
    check("excludeCredentials hit -> InvalidStateError",
          code == 1 and out.get("name") == "InvalidStateError", str(out))
    code, out, _ = ceremony(
        "get", "123456",
        dict(get_req, origin="https://example.com", rpId="example.com"))
    check("no credential for RP -> NotAllowedError",
          code == 1 and out.get("name") == "NotAllowedError", str(out))

    # Resident replacement: same rpId+userId, new key, still one record.
    code, cred2, _ = ceremony("create", "123456", create_req)
    check("re-create replaces resident credential",
          code == 0 and cred2["id"] != cred["id"]
          and len(list(pk_dir.glob("*.json"))) == 1)
    code, out, _ = ceremony(
        "get", "123456", dict(get_req, allowCredentials=[cred["id"]]))
    check("replaced credential no longer asserts",
          code == 1 and out.get("name") == "NotAllowedError", str(out))

    # Remove: passcode-gated, then final.
    r = run(["passkey", "remove", "000000", cred2["id"]])
    check("remove with wrong passcode refused", r.returncode == 1)
    r = run(["passkey", "remove", "123456", cred2["id"]])
    check("remove succeeds", r.returncode == 0
          and json.loads(r.stdout)["removed"] is True, r.stdout)
    code, out, _ = ceremony("get", "123456", get_req)
    check("get after remove fails",
          code == 1 and out.get("name") == "NotAllowedError", str(out))
    r = run(["passkey", "list"])
    check("list empty after remove",
          json.loads(r.stdout)["passkeys"] == [])

    print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURES: {', '.join(FAILURES)}")
        return 1
    print("all passkey checks pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
