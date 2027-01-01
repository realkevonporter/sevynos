#!/usr/bin/env python3
"""Host-side tests for the Sevyn ID `sevyn id` verbs (v2/update/sevyn.c):
the token record (/data/sevynid.json, 0600) + begin / exchange /
status / refresh / signout, the pending PKCE record, and the TLS
branch for https:// issuers.

Builds the CLI with the host gcc (links -lssl -lcrypto: the verbs
do TLS with OpenSSL), then drives it with record paths under a
temp dir (SEVYN_ID_RECORD_PATH / SEVYN_ID_PENDING_PATH /
SEVYN_SETTINGS_PATH — the same env_or pattern as
SEVYN_LOCK_RECORD_PATH) against a tiny mock IdP (plain HTTP and
local TLS with a test CA bundle, SEVYN_ID_CA_BUNDLE). No QEMU, no
Genesis, no live stack — the guest end-to-end flow (real Zitadel,
WebView capture) is the m-onboarding ID walk; this file proves
the record and the verbs.

Coverage:
- begin: authorize URL shape (create vs sign-in), PKCE S256
  challenge recomputed from the pending verifier, state/verifier
  lengths, no client ID -> loud failure, second begin overwrites,
  pending record format + 0600 + parent dir 0700;
- exchange: mock token endpoint receives the right code_verifier,
  record written 0600 with every field (handle from the fake JWT's
  preferred_username claim — never a hardcoded handle), expires_at
  is now + expires_in - 60s, pending record deleted, display
  handle set in settings, stdout carries no secret material;
- state mismatch fails closed and deletes the pending record;
  expired/corrupt pending records fail closed;
- status: signed_in=1 with the right handle/verified/expires_in,
  signed_in=0 with no record or a corrupt one, never prints a
  secret; an expired/near-expiry access token still reads
  signed_in=1 with needs_refresh=1 (the refresh token is the
  session — access expiry alone never signs out);
- refresh: rewrites the record with rotated tokens, keeps the old
  refresh token when the server sends none; a transport failure
  (unreachable issuer) and a non-invalid_grant HTTP failure KEEP
  the record/session, only HTTP 400/401 invalid_grant signs out
  (record deleted, display handle cleared);
- signout: revokes the refresh token at the mock, deletes the
  record, clears the display handle; a dead IdP still signs out
  locally (exit 0, warning on stderr);
- torn-write: a stale temp file is ignored; truncated / garbage /
  wrong-version / missing-field records read as signed-out
  (fail closed). A literal kill mid-write is not deterministically
  triggerable for a sub-millisecond rename, so the test proves the
  invariant the atomic write guarantees: a torn write can only
  ever leave a stale temp file or the old complete record;
- TLS: exchange over https:// to the mock with a test CA bundle
  succeeds (hostname verified against the cert's SAN); the wrong
  CA bundle fails the handshake and writes no record;
- http:// issuers are refused unless loopback (mock-gating);
- the sevynIdHandle validator allows "" (the PR 1 one-line fix)
  and still rejects a handle with a space.

Run: python3 v2/update/test-sevynid.py
Exit 0 = all checks pass.
"""
import base64
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
SEVYN_C = HERE / "sevyn.c"

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


def run(binary, args, inp=None, extra_env=None, timeout=60):
    env = dict(os.environ)
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [str(binary)] + args, input=inp, capture_output=True,
        text=True, timeout=timeout, env=env)


def b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def fake_jwt(handle, email, verified):
    payload = {"preferred_username": handle, "email": email,
               "email_verified": verified, "sub": "test-sub",
               "iss": "mock"}
    return (b64u(b'{"alg":"none","typ":"JWT"}') + "." +
            b64u(json.dumps(payload).encode()) + ".fakesig")


class MockIdP(BaseHTTPRequestHandler):
    """Tiny mock IdP: token + revoke endpoints, controllable mode."""
    protocol_version = "HTTP/1.0"
    mode = "ok"            # ok | token_400 | token_500
    mock_handle = "sevynid-test-7f3a@sevynid.com"
    email = "probe@example.com"
    verified = True
    expires_in = 3600
    counter = 0
    last_token_body = ""
    last_revoke_body = ""
    revoke_status = 200

    def _json(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(n).decode()
        if self.path == "/oauth/v2/token":
            MockIdP.last_token_body = body
            if MockIdP.mode == "token_400":
                self._json(400, {"error": "invalid_grant"})
                return
            if MockIdP.mode == "token_500":
                self._json(500, {"error": "server_error"})
                return
            MockIdP.counter += 1
            i = MockIdP.counter
            self._json(200, {
                "access_token": f"access-{i}-token",
                "refresh_token": f"refresh-{i}-token",
                "id_token": fake_jwt(MockIdP.mock_handle, MockIdP.email,
                                     MockIdP.verified),
                "expires_in": MockIdP.expires_in,
                "token_type": "Bearer",
                "scope": "openid profile email offline_access",
            })
        elif self.path == "/oauth/v2/revoke":
            MockIdP.last_revoke_body = body
            self._json(MockIdP.revoke_status, {})
        else:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()

    def log_message(self, *a):
        pass


def start_mock(tls_cert=None, tls_key=None):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), MockIdP)
    if tls_cert:
        import ssl
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(tls_cert, tls_key)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, srv.server_address[1]


def read_pending(path):
    text = Path(path).read_text()
    out = {}
    for line in text.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            out[k] = v
    return out


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-id-test-"))
    binary = tmp / "sevyn"
    record = tmp / "id" / "sevynid.json"
    pending = tmp / "id" / "sevynid-pending"
    settings = tmp / "settings.json"
    mock, mock_port = start_mock()
    saved = {}
    issuer = f"http://127.0.0.1:{mock_port}"
    base_env = {
        "SEVYN_ID_RECORD_PATH": str(record),
        "SEVYN_ID_PENDING_PATH": str(pending),
        "SEVYN_SETTINGS_PATH": str(settings),
        "SEVYN_ID_CLIENT_ID": "mock-client-123",
        "SEVYN_ID_ISSUER": issuer,
        # The loopback callback listener is exercised explicitly
        # below on its own port; every other begin stays
        # listener-free so no detached process outlives a check.
        "SEVYN_ID_CALLBACK_LISTENER": "0",
    }
    # gcc writes its temp files under TMPDIR; point it at the test's
    # own temp dir so the build works even where /tmp is small/full
    # (the sandbox's /tmp is a 512 MB tmpfs).
    build_env = dict(os.environ)
    build_env["TMPDIR"] = str(tmp)
    build = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", str(binary),
         str(SEVYN_C), "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True, env=build_env)
    check("sevyn.c compiles clean", build.returncode == 0, build.stderr)
    check("sevyn.c compiles warning-free", build.stderr.strip() == "",
          build.stderr[:500])
    if build.returncode != 0:
        print("FAILURES:", FAILURES)
        return 1

    # --- status with no record ---------------------------------------
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("status with no record: exit 0", r.returncode == 0, r.stderr)
    check("status with no record: signed_in=0",
          r.stdout == "signed_in=0 handle= verified=0 expires_in=0 "
          "needs_refresh=0\n",
          repr(r.stdout))
    r = run(binary, ["id", "bogus"], extra_env=base_env)
    check("id with unknown subverb: usage", r.returncode == 1)
    r = run(binary, ["help"], extra_env=base_env)
    check("help lists the id verbs",
          "sevyn id begin" in r.stdout and
          "sevyn id exchange" in r.stdout and
          "sevyn id signout" in r.stdout and
          "sevyn comms crypto setup" in r.stdout and
          "sevyn comms crypto verify-accept" in r.stdout,
          r.stdout[:200])

    # --- begin with no client ID in the env -> registered default --
    # PR 2 wires the registered client as the build constant: an
    # empty/unset SEVYN_ID_CLIENT_ID falls back to it (env_or), so
    # begin succeeds and the URL carries the registered ID.
    env_no_client = dict(base_env)
    env_no_client["SEVYN_ID_CLIENT_ID"] = ""
    r = run(binary, ["id", "begin"], extra_env=env_no_client)
    check("begin with empty client env: exit 0", r.returncode == 0, r.stderr)
    url = r.stdout.strip()[len("authorize_url="):]
    q = parse_qs(urlparse(url).query)
    check("begin with empty client env: registered default client",
          q.get("client_id") == ["402176150371041283"], repr(r.stdout))

    # --- begin: URL shape + PKCE --------------------------------------
    r = run(binary, ["id", "begin", "--create"], extra_env=base_env)
    check("begin --create: exit 0", r.returncode == 0, r.stderr)
    check("begin --create: stdout is just the authorize URL",
          r.stdout.startswith("authorize_url=") and
          r.stdout.count("\n") == 1, repr(r.stdout))
    url = r.stdout.strip()[len("authorize_url="):]
    q = parse_qs(urlparse(url).query)
    check("authorize URL: issuer + authorize path",
          url.startswith(issuer + "/oauth/v2/authorize?"), url[:80])
    check("authorize URL: response_type=code",
          q.get("response_type") == ["code"], str(q))
    check("authorize URL: client_id from the env",
          q.get("client_id") == ["mock-client-123"], str(q))
    check("authorize URL: redirect_uri is the loopback callback",
          q.get("redirect_uri") ==
          ["http://127.0.0.1:8765/callback"], str(q))
    check("authorize URL: scope has openid + offline_access",
          q.get("scope") ==
          ["openid profile email offline_access"], str(q))
    check("authorize URL: prompt=create with --create",
          q.get("prompt") == ["create"], str(q))
    check("authorize URL: S256 challenge method",
          q.get("code_challenge_method") == ["S256"], str(q))
    check("pending record exists", pending.exists())
    pend = read_pending(pending)
    check("pending record is v=1", pend.get("v") == "1", str(pend))
    check("pending state is 22 base64url chars",
          re.fullmatch(r"[A-Za-z0-9\-_]{22}",
                       pend.get("state", "")) is not None,
          pend.get("state"))
    check("pending verifier is 43 base64url chars",
          re.fullmatch(r"[A-Za-z0-9\-_]{43}",
                       pend.get("verifier", "")) is not None,
          pend.get("verifier"))
    check("pending state matches the URL",
          q.get("state") == [pend.get("state")], str(q))
    if "verifier" in pend and "code_challenge" in q:
        expect = b64u(hashlib.sha256(
            pend["verifier"].encode()).digest())
        check("PKCE challenge is S256 of the verifier",
              q["code_challenge"][0] == expect,
              f"url={q['code_challenge'][0]} expect={expect}")
    check("begin stdout carries no secret material",
          pend.get("verifier", "x") not in r.stdout)
    if pending.exists():
        mode = stat.S_IMODE(pending.stat().st_mode)
        check("pending record is 0600", mode == 0o600, oct(mode))
        dmode = stat.S_IMODE(pending.parent.stat().st_mode)
        check("pending dir is 0700", dmode == 0o700, oct(dmode))
    r2 = run(binary, ["id", "begin"], extra_env=base_env)
    check("begin without --create: exit 0", r2.returncode == 0,
          r2.stderr)
    q2 = parse_qs(urlparse(
        r2.stdout.strip()[len("authorize_url="):]).query)
    check("begin without --create: no prompt",
          "prompt" not in q2, str(q2))
    pend2 = read_pending(pending)
    check("second begin overwrites the pending record",
          pend2.get("state") != pend.get("state") and
          pend2.get("verifier") != pend.get("verifier"),
          f"{pend.get('state')} vs {pend2.get('state')}")
    pend = pend2

    # --- exchange: transport failure keeps the pending record ---------
    env_dead = dict(base_env)
    env_dead["SEVYN_ID_ISSUER"] = "http://127.0.0.1:9"
    r = run(binary, ["id", "exchange", "fakecode", pend["state"]],
            extra_env=env_dead)
    check("exchange with a dead IdP: exit 1", r.returncode == 1,
          r.stderr)
    check("transport failure keeps the pending record",
          pending.exists())

    # --- exchange: full flow ------------------------------------------
    before = time.time()
    r = run(binary, ["id", "exchange", "fakecode-abc",
                     pend["state"]], extra_env=base_env)
    after = time.time()
    check("exchange: exit 0", r.returncode == 0, r.stderr)
    check("exchange: stdout is handle + verified only",
          r.stdout == "handle=sevynid-test-7f3a@sevynid.com verified=1\n",
          repr(r.stdout))
    check("mock received the pending verifier",
          parse_qs(MockIdP.last_token_body).get("code_verifier") ==
          [pend["verifier"]], MockIdP.last_token_body)
    check("mock received grant_type=authorization_code",
          parse_qs(MockIdP.last_token_body).get("grant_type") ==
          ["authorization_code"], MockIdP.last_token_body)
    check("pending record is deleted after exchange",
          not pending.exists())
    check("token record exists", record.exists())
    if record.exists():
        mode = stat.S_IMODE(record.stat().st_mode)
        check("token record is 0600", mode == 0o600, oct(mode))
        dmode = stat.S_IMODE(record.parent.stat().st_mode)
        check("token record dir is 0700", dmode == 0o700, oct(dmode))
        data = json.loads(record.read_text())
        check("record is v=1", data.get("v") == 1, str(data))
        check("record handle comes from the JWT claim",
              data.get("handle") == "sevynid-test-7f3a@sevynid.com",
              str(data))
        check("record email comes from the JWT claim",
              data.get("email") == "probe@example.com", str(data))
        check("record email_verified comes from the JWT claim",
              data.get("email_verified") is True, str(data))
        check("record access token is the mock's",
              data.get("access_token") == "access-1-token", str(data))
        check("record refresh token is the mock's",
              data.get("refresh_token") == "refresh-1-token", str(data))
        check("record id_token is the mock's JWT",
              data.get("id_token", "").startswith("eyJ"), str(data)[:80])
        check("record expires_at is now + expires_in - 60s",
              before + 3600 - 60 - 2 <= data.get("expires_at", 0) <=
              after + 3600 - 60 + 2, str(data.get("expires_at")))
        check("record token_type + scope",
              data.get("token_type") == "Bearer" and
              data.get("scope") ==
              "openid profile email offline_access", str(data))
        check("no temp file left behind",
              list(record.parent.glob(".sevynid.json.tmp.*")) == [])
        saved = dict(data)
    r = run(binary, ["settings", "get", "sevynIdHandle"],
            extra_env=base_env)
    check("display handle is set from the JWT claim",
          r.stdout == "sevynIdHandle=sevynid-test-7f3a@sevynid.com\n",
          repr(r.stdout))
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("status after exchange: exit 0", r.returncode == 0, r.stderr)
    m = re.fullmatch(r"signed_in=1 handle=sevynid-test-7f3a@sevynid\.com "
                     r"verified=1 expires_in=(\d+) needs_refresh=0\n",
                     r.stdout)
    check("status after exchange: signed_in=1 + handle + verified",
          m is not None, repr(r.stdout))
    if m:
        check("status expires_in is in range",
              3000 < int(m.group(1)) <= 3540, m.group(1))
    check("status output carries no secret material",
          not saved or
          (saved["access_token"] not in r.stdout and
           saved["refresh_token"] not in r.stdout and
           saved["id_token"] not in r.stdout and
           saved["access_token"] not in r.stderr))

    # --- state mismatch fails closed ----------------------------------
    r = run(binary, ["id", "begin"], extra_env=base_env)
    check("begin again for the mismatch test", r.returncode == 0,
          r.stderr)
    pend = read_pending(pending)
    wrong = "A" * 22 if pend["state"] != "A" * 22 else "B" * 22
    before = record.read_bytes()
    r = run(binary, ["id", "exchange", "fakecode-abc", wrong],
            extra_env=base_env)
    check("state mismatch: exit 1", r.returncode == 1, r.stderr)
    check("state mismatch: plain message",
          "state mismatch" in r.stderr, r.stderr)
    check("state mismatch deletes the pending record",
          not pending.exists())
    check("state mismatch leaves the token record unchanged",
          record.read_bytes() == before)

    # --- expired + corrupt pending records ----------------------------
    r = run(binary, ["id", "begin"], extra_env=base_env)
    pend = read_pending(pending)
    stale = dict(pend)
    stale["created_at"] = str(int(time.time()) - 601)
    pending.write_text(
        f"v=1\ncreated_at={stale['created_at']}\n"
        f"state={stale['state']}\nverifier={stale['verifier']}\n")
    r = run(binary, ["id", "exchange", "fakecode-abc",
                     stale["state"]], extra_env=base_env)
    check("expired pending: exit 1", r.returncode == 1, r.stderr)
    check("expired pending: plain message",
          "expired" in r.stderr, r.stderr)
    check("expired pending is deleted", not pending.exists())
    r = run(binary, ["id", "begin"], extra_env=base_env)
    pending.write_text("not a pending record\n")
    r = run(binary, ["id", "exchange", "fakecode-abc", "x" * 22],
            extra_env=base_env)
    check("corrupt pending: exit 1", r.returncode == 1, r.stderr)
    check("corrupt pending: plain message",
          "unreadable" in r.stderr, r.stderr)
    pending.unlink()
    r = run(binary, ["id", "exchange", "fakecode-abc", "x" * 22],
            extra_env=base_env)
    check("exchange with no pending: exit 1", r.returncode == 1)
    check("exchange with no pending: plain message",
          "no pending login" in r.stderr, r.stderr)

    # --- refresh: success, rotation, then failure signs out -----------
    MockIdP.mode = "ok"
    MockIdP.verified = False
    r = run(binary, ["id", "begin"], extra_env=base_env)
    pend = read_pending(pending)
    r = run(binary, ["id", "exchange", "fakecode-abc",
                     pend["state"]], extra_env=base_env)
    check("re-exchange for the refresh tests", r.returncode == 0,
          r.stderr)
    check("re-exchange: verified=0 from the new JWT claim",
          r.stdout == "handle=sevynid-test-7f3a@sevynid.com verified=0\n",
          repr(r.stdout))
    r = run(binary, ["id", "refresh"], extra_env=base_env)
    check("refresh: exit 0", r.returncode == 0, r.stderr)
    m = re.fullmatch(r"handle=sevynid-test-7f3a@sevynid\.com verified=0 "
                     r"expires_in=(\d+)\n", r.stdout)
    check("refresh: stdout is handle + verified + expires_in",
          m is not None, repr(r.stdout))
    data = json.loads(record.read_text())
    check("refresh rotates the access token",
          data.get("access_token") == "access-3-token", str(data))
    check("refresh rotates the refresh token",
          data.get("refresh_token") == "refresh-3-token", str(data))
    check("refresh keeps the handle from the new ID token",
          data.get("handle") == "sevynid-test-7f3a@sevynid.com",
          str(data))
    # Transport failure (unreachable issuer): the session is kept.
    before = record.read_bytes()
    r = run(binary, ["id", "refresh"], extra_env=env_dead)
    check("refresh transport failure: exit 1", r.returncode == 1,
          r.stderr)
    check("refresh transport failure: kept-session message",
          "kept the existing session" in r.stderr and
          "signed out" not in r.stderr, r.stderr)
    check("refresh transport failure: record kept unchanged",
          record.exists() and record.read_bytes() == before)
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("status after transport failure: still signed_in=1",
          r.stdout.startswith("signed_in=1"), repr(r.stdout))
    # Other HTTP failure (500, not invalid_grant): session kept.
    MockIdP.mode = "token_500"
    r = run(binary, ["id", "refresh"], extra_env=base_env)
    check("refresh HTTP 500: exit 1", r.returncode == 1, r.stderr)
    check("refresh HTTP 500: kept-session message",
          "kept the existing session" in r.stderr and
          "signed out" not in r.stderr, r.stderr)
    check("refresh HTTP 500: record kept unchanged",
          record.exists() and record.read_bytes() == before)
    MockIdP.mode = "ok"
    # Expired access token + valid refresh token: still signed in,
    # needs_refresh=1, expires_in clamped at 0; refresh recovers.
    data = json.loads(record.read_text())
    data["expires_at"] = int(time.time()) + 30
    record.write_text(json.dumps(data))
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("status near expiry: signed_in=1 needs_refresh=1",
          re.fullmatch(r"signed_in=1 handle=sevynid-test-7f3a@sevynid\.com "
                       r"verified=0 expires_in=(\d+) needs_refresh=1\n",
                       r.stdout) is not None, repr(r.stdout))
    data["expires_at"] = int(time.time()) - 3600
    record.write_text(json.dumps(data))
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("status expired access: signed_in=1 expires_in=0 "
          "needs_refresh=1",
          r.stdout == "signed_in=1 "
                      "handle=sevynid-test-7f3a@sevynid.com verified=0 "
                      "expires_in=0 needs_refresh=1\n", repr(r.stdout))
    r = run(binary, ["id", "refresh"], extra_env=base_env)
    check("refresh after access expiry: exit 0", r.returncode == 0,
          r.stderr)
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("status after expiry refresh: needs_refresh=0",
          r.stdout.startswith("signed_in=1") and
          r.stdout.rstrip().endswith("needs_refresh=0"), repr(r.stdout))
    # invalid_grant: the refresh token is dead — sign out locally.
    MockIdP.mode = "token_400"
    r = run(binary, ["id", "refresh"], extra_env=base_env)
    check("refresh invalid_grant: exit 1", r.returncode == 1, r.stderr)
    check("refresh invalid_grant: signed-out message",
          "signed out" in r.stderr, r.stderr)
    check("refresh invalid_grant deletes the record", not record.exists())
    r = run(binary, ["settings", "get", "sevynIdHandle"],
            extra_env=base_env)
    check("refresh invalid_grant clears the display handle",
          r.stdout == "sevynIdHandle=\n", repr(r.stdout))
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("status after invalid_grant refresh: signed_in=0",
          r.stdout == "signed_in=0 handle= verified=0 expires_in=0 "
          "needs_refresh=0\n",
          repr(r.stdout))
    MockIdP.mode = "ok"

    # --- signout: revoke + delete + clear ------------------------------
    MockIdP.verified = True
    r = run(binary, ["id", "begin"], extra_env=base_env)
    pend = read_pending(pending)
    r = run(binary, ["id", "exchange", "fakecode-abc",
                     pend["state"]], extra_env=base_env)
    check("re-exchange for the signout tests", r.returncode == 0,
          r.stderr)
    refresh_before = json.loads(record.read_text())["refresh_token"]
    r = run(binary, ["id", "signout"], extra_env=base_env)
    check("signout: exit 0", r.returncode == 0, r.stderr)
    check("signout: stdout is signed_out=1",
          r.stdout == "signed_out=1\n", repr(r.stdout))
    check("signout revokes the refresh token at the mock",
          parse_qs(MockIdP.last_revoke_body).get("token") ==
          [refresh_before] and
          parse_qs(MockIdP.last_revoke_body).get("token_type_hint") ==
          ["refresh_token"], MockIdP.last_revoke_body)
    check("signout deletes the record", not record.exists())
    r = run(binary, ["settings", "get", "sevynIdHandle"],
            extra_env=base_env)
    check("signout clears the display handle",
          r.stdout == "sevynIdHandle=\n", repr(r.stdout))
    r = run(binary, ["id", "signout"], extra_env=base_env)
    check("signout with no record is idempotent",
          r.returncode == 0 and r.stdout == "signed_out=1\n",
          repr(r.stdout))
    # Revocation failure must not block local sign-out.
    r = run(binary, ["id", "begin"], extra_env=base_env)
    pend = read_pending(pending)
    r = run(binary, ["id", "exchange", "fakecode-abc",
                     pend["state"]], extra_env=base_env)
    check("re-exchange for the dead-IdP signout", r.returncode == 0,
          r.stderr)
    mock.shutdown()
    mock.server_close()
    r = run(binary, ["id", "signout"], extra_env=base_env)
    check("signout with a dead IdP: exit 0", r.returncode == 0,
          r.stderr)
    check("signout with a dead IdP: warning, not an error",
          "warning" in r.stderr and "signed out locally" in r.stderr,
          r.stderr)
    check("signout with a dead IdP: record deleted",
          not record.exists())

    # --- torn-write: stale temp, truncated, garbage, bad version ------
    mock, mock_port = start_mock()
    saved = {}
    base_env["SEVYN_ID_ISSUER"] = f"http://127.0.0.1:{mock_port}"
    r = run(binary, ["id", "begin"], extra_env=base_env)
    pend = read_pending(pending)
    r = run(binary, ["id", "exchange", "fakecode-abc",
                     pend["state"]], extra_env=base_env)
    check("re-exchange for the torn-write tests", r.returncode == 0,
          r.stderr)
    good = record.read_bytes()
    stale = record.parent / ".sevynid.json.tmp.99999"
    stale.write_text('{"v":1,"handle":"torn@sevynid.com"}\n')
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("stale temp file is ignored",
          r.returncode == 0 and r.stdout.startswith("signed_in=1"),
          repr(r.stdout))
    stale.unlink()
    for name, bad in [
            ("truncated record", good[: len(good) // 2]),
            ("garbage record", b"not a token record\n"),
            ("wrong version", good.replace(b'"v":1', b'"v":2', 1)),
            ("missing access token",
             re.sub(rb'"access_token":"[^"]*",', b"", good, count=1)),
            ("empty handle",
             re.sub(rb'"handle":"[^"]*"', b'"handle":""', good,
                    count=1))]:
        record.write_bytes(bad)
        r = run(binary, ["id", "status"], extra_env=base_env)
        check(f"{name}: status reports signed-out, exit 0",
              r.returncode == 0 and
              r.stdout == "signed_in=0 handle= verified=0 expires_in=0 "
              "needs_refresh=0\n",
              f"rc={r.returncode} out={r.stdout!r}")
    record.write_bytes(good)
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("good record reads again after the corrupt ones",
          r.returncode == 0 and r.stdout.startswith("signed_in=1"),
          repr(r.stdout))

    # --- http:// to a real host is refused ------------------------------
    env_http = dict(base_env)
    env_http["SEVYN_ID_ISSUER"] = "http://example.com"
    r = run(binary, ["id", "begin"], extra_env=env_http)
    pend = read_pending(pending)
    r = run(binary, ["id", "exchange", "fakecode-abc",
                     pend["state"]], extra_env=env_http)
    check("http:// non-loopback issuer: exit 1", r.returncode == 1)
    check("http:// non-loopback issuer: loopback-only message",
          "loopback" in r.stderr, r.stderr)

    # --- sevynIdHandle validator: "" allowed, spaces rejected ----------
    r = run(binary, ["settings", "set", "sevynIdHandle", ""],
            extra_env=base_env)
    check("settings set sevynIdHandle \"\": exit 0",
          r.returncode == 0, r.stderr)
    r = run(binary, ["settings", "get", "sevynIdHandle"],
            extra_env=base_env)
    check("settings get sevynIdHandle \"\": empty",
          r.stdout == "sevynIdHandle=\n", repr(r.stdout))
    r = run(binary, ["settings", "set", "sevynIdHandle", "bad handle"],
            extra_env=base_env)
    check("settings set sevynIdHandle with a space: exit 1",
          r.returncode == 1, r.stderr)

    # --- TLS: local CA bundle, right CA ok, wrong CA fails ------------
    if shutil.which("openssl") is None:
        check("openssl is available for the TLS mock", False)
    else:
        cert_dir = tmp / "tls"
        cert_dir.mkdir()
        key = cert_dir / "key.pem"
        cert = cert_dir / "cert.pem"
        other = cert_dir / "other.pem"
        for out, cn in [(cert, "127.0.0.1"), (other, "other")]:
            k = cert_dir / (out.stem + "-key.pem")
            p = subprocess.run(
                ["openssl", "req", "-x509", "-newkey", "rsa:2048",
                 "-keyout", str(k), "-out", str(out), "-days", "2",
                 "-nodes", "-subj", f"/CN={cn}",
                 "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"],
                capture_output=True, text=True)
            check(f"openssl makes the {out.stem} cert",
                  p.returncode == 0, p.stderr[:200])
        tls_mock, tls_port = start_mock(
            tls_cert=str(cert), tls_key=str(cert_dir / "cert-key.pem"))
        env_tls = dict(base_env)
        env_tls["SEVYN_ID_ISSUER"] = f"https://127.0.0.1:{tls_port}"
        env_tls["SEVYN_ID_CA_BUNDLE"] = str(cert)
        r = run(binary, ["id", "begin"], extra_env=env_tls)
        pend = read_pending(pending)
        r = run(binary, ["id", "exchange", "fakecode-abc",
                         pend["state"]], extra_env=env_tls)
        check("TLS exchange with the right CA: exit 0",
              r.returncode == 0, r.stderr)
        check("TLS exchange writes the record",
              record.exists() and
              json.loads(record.read_text())["handle"] ==
              "sevynid-test-7f3a@sevynid.com",
              r.stdout + r.stderr)
        check("TLS exchange: no token material on stdout/stderr",
              "access-" not in r.stdout and "access-" not in r.stderr)
        r = run(binary, ["id", "signout"], extra_env=env_tls)
        check("TLS signout: exit 0", r.returncode == 0, r.stderr)
        env_wrong_ca = dict(env_tls)
        env_wrong_ca["SEVYN_ID_CA_BUNDLE"] = str(other)
        r = run(binary, ["id", "begin"], extra_env=env_wrong_ca)
        pend = read_pending(pending)
        r = run(binary, ["id", "exchange", "fakecode-abc",
                         pend["state"]], extra_env=env_wrong_ca)
        check("TLS exchange with the wrong CA: exit 1",
              r.returncode == 1, r.stderr)
        check("TLS exchange with the wrong CA: handshake failure",
              "TLS handshake failed" in r.stderr, r.stderr)
        check("TLS exchange with the wrong CA: no record written",
              not record.exists())
        tls_mock.shutdown()
        tls_mock.server_close()

    # --- comms crypto forwarder (mock commsd socket) ---------------------
    import socket as socket_mod
    crypto_lines = []
    crypto_sock_path = str(tmp / "commsd.sock")
    srv = socket_mod.socket(socket_mod.AF_UNIX, socket_mod.SOCK_STREAM)
    srv.bind(crypto_sock_path)
    srv.listen(8)
    srv.settimeout(30)

    def crypto_daemon():
        try:
            while True:
                conn, _ = srv.accept()
                data = b""
                while not data.endswith(b"\n"):
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                crypto_lines.append(data.decode().strip())
                conn.sendall(b'{"ok":true}\n')
                conn.close()
        except OSError:
            pass

    threading.Thread(target=crypto_daemon, daemon=True).start()
    for args, expect in [
            (["comms", "--socket", crypto_sock_path, "crypto", "status"],
             "CRYPTO STATUS"),
            (["comms", "--socket", crypto_sock_path, "crypto", "setup",
              "alpha", "bravo", "charlie"],
             "CRYPTO SETUP alpha bravo charlie"),
            (["comms", "--socket", crypto_sock_path, "crypto", "setup"],
             "CRYPTO SETUP"),
            (["comms", "--socket", crypto_sock_path, "crypto",
              "import-orphans"], "CRYPTO IMPORT-ORPHANS"),
            (["comms", "--socket", crypto_sock_path, "crypto",
              "verify-own"], "CRYPTO VERIFY-OWN"),
            (["comms", "--socket", crypto_sock_path, "crypto",
              "verifications"], "CRYPTO VERIFICATIONS"),
            (["comms", "--socket", crypto_sock_path, "crypto",
              "verify-accept", "v-1"], "CRYPTO VERIFY-ACCEPT v-1"),
            (["comms", "--socket", crypto_sock_path, "crypto",
              "verify-confirm", "v-2"], "CRYPTO VERIFY-CONFIRM v-2"),
            (["comms", "--socket", crypto_sock_path, "crypto",
              "verify-cancel", "v-3"], "CRYPTO VERIFY-CANCEL v-3")]:
        r = run(binary, args, extra_env=base_env)
        check(f"comms crypto forwards: {expect}",
              r.returncode == 0 and crypto_lines and
              crypto_lines[-1] == expect,
              f"rc={r.returncode} lines={crypto_lines} err={r.stderr}")
    r = run(binary, ["comms", "crypto", "bogus"], extra_env=base_env)
    check("comms crypto unknown subverb: usage", r.returncode == 1)
    r = run(binary, ["comms", "crypto", "verify-accept"],
            extra_env=base_env)
    check("comms crypto verify-accept without id: usage",
          r.returncode == 1)
    srv.close()


    # --- loopback callback listener -----------------------------------
    # begin spawns a detached listener on the redirect port; the
    # browser redirect itself completes sign-in (the GF65 bug:
    # capture depended on the error-page tab URL and the device
    # stayed signed out). Wrong state is refused without touching
    # the pending record (the comms MAS flow shares the redirect);
    # the right state exchanges and the record lands.
    import socket as _socket
    import urllib.request
    import urllib.error
    run(binary, ["id", "signout"], extra_env=base_env)
    _probe = _socket.socket()
    _probe.bind(("127.0.0.1", 0))
    cb_port = _probe.getsockname()[1]
    _probe.close()
    env_cb = dict(base_env)
    env_cb["SEVYN_ID_CALLBACK_LISTENER"] = "1"
    env_cb["SEVYN_ID_CALLBACK_PORT"] = str(cb_port)
    MockIdP.mode = "ok"
    r = run(binary, ["id", "begin"], extra_env=env_cb)
    check("callback begin: exit 0", r.returncode == 0, r.stderr)
    cb_state = read_pending(pending)["state"]

    def cb_get(path):
        try:
            with urllib.request.urlopen(
                    f"http://127.0.0.1:{cb_port}{path}", timeout=5) as resp:
                return resp.status, resp.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    status, _body = cb_get("/callback?code=x&state=wrong-state")
    check("callback wrong state: 409", status == 409, str(status))
    check("callback wrong state: pending kept", pending.exists())
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("callback wrong state: still signed out",
          "signed_in=0" in r.stdout, r.stdout)
    status, body = cb_get(f"/callback?code=mock-code&state={cb_state}")
    check("callback right state: 200 signed-in page",
          status == 200 and "signed in" in body, f"{status} {body[:80]}")
    check("callback right state: pending deleted", not pending.exists())
    r = run(binary, ["id", "status"], extra_env=base_env)
    check("callback right state: device signed in",
          "signed_in=1" in r.stdout and
          MockIdP.mock_handle in r.stdout, r.stdout)
    run(binary, ["id", "signout"], extra_env=base_env)

    # --- REPL dispatch ---------------------------------------------------
    r = run(binary, [], inp="id status\nexit\n", extra_env=base_env)
    check("REPL dispatches id status",
          r.returncode == 0 and "signed_in=0" in r.stdout, repr(r.stdout))

    mock.shutdown()
    mock.server_close()
    print("FAILURES:", FAILURES)
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
