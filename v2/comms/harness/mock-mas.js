// SevynOS v2 comms P3 — mock MAS (Matrix Authentication Service).
//
// A minimal OIDC provider, just enough for commsd's Sevyn ID flow:
// discovery, authorize (302 to the loopback callback with a fake
// code), token (authorization_code + refresh_token grants, with a
// real PKCE S256 check — the challenge from /authorize must match
// the verifier from /token), revoke, userinfo. It understands the
// protocol, not the accounts: the access tokens it issues are the
// ones the mock Matrix homeserver pre-seeds for @alice:test.local
// (see harness/mock-matrix.js), so a Sevyn ID login lands as Alice
// and the mock rooms/sync/calls all work against it.
//
// Started ONLY by the host test (test-commsd.mjs) and, in-guest,
// never (the m10-check boots the mock Matrix + ACS only; the live
// MAS is the on-device proof). Listens on loopback only.
//
// Usage: node mock-mas.js [--port 7072]
//   Env: MOCK_MAS_PORT (default 7072), MOCK_LOG=1 (log lines).
//   POST /__control {"mode": ...} — modes: ok | token_400.
//   GET  /__state — {mode, tokenCalls, lastTokenBody,
//        lastTokenParams, lastAuthorizeParams, pkceOk}.
//
// Modes: ok (normal) | token_400 (the token endpoint 400s with
// invalid_grant — proves the daemon fails closed on a rejected
// code/refresh) | no_refresh (the authorization_code grant omits
// the refresh_token regardless of scope — proves the daemon fails
// closed on a session with no refresh token, the 2026-12-05
// shape).
// The mock never points at mas.sevynid.com; no real account exists.

import http from "node:http";
import { createHash } from "node:crypto";

const PORT = Number(process.env.MOCK_MAS_PORT || 7072);
const LOG = process.env.MOCK_LOG === "1";

function log(obj) {
  if (!LOG) return;
  console.log(`MOCK-MAS ${JSON.stringify(obj)}`);
}

function b64u(raw) {
  return Buffer.from(raw).toString("base64url");
}

function fakeJwt() {
  // Real MAS ID tokens carry iss/sub/aud/iat/exp only — no
  // preferred_username, no Matrix identity. The mock matches that
  // shape so the daemon cannot accidentally lean on an ID-token
  // claim for the userId (it uses /whoami instead).
  const payload = { sub: "mock-mas-user-alice", iss: "mock-mas", aud: "mock" };
  return (
    b64u('{"alg":"none","typ":"JWT"}') + "." + b64u(JSON.stringify(payload)) + ".fakesig"
  );
}

function json(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

const state = {
  mode: "ok",
  tokenCalls: 0,
  lastTokenBody: "",
  lastTokenParams: null,
  lastAuthorizeParams: null,
  pkceOk: null,
  // state -> { challenge, method } from the last /authorize call.
  challenges: new Map(),
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = u.pathname;
  log({ kind: "http", method: req.method, path });

  if (req.method === "GET" && path === "/.well-known/openid-configuration") {
    return json(res, 200, {
      issuer: `http://127.0.0.1:${PORT}/`,
      authorization_endpoint: `http://127.0.0.1:${PORT}/authorize`,
      token_endpoint: `http://127.0.0.1:${PORT}/oauth2/token`,
      userinfo_endpoint: `http://127.0.0.1:${PORT}/oauth2/userinfo`,
      revocation_endpoint: `http://127.0.0.1:${PORT}/oauth2/revoke`,
      jwks_uri: `http://127.0.0.1:${PORT}/oauth2/keys.json`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["openid"],
    });
  }

  if (req.method === "GET" && path === "/authorize") {
    const params = Object.fromEntries(u.searchParams.entries());
    state.lastAuthorizeParams = params;
    const redirectUri = params.redirect_uri || "";
    const st = params.state || "";
    // Record the PKCE challenge for the token call to verify.
    // Keyed by the code (the token request carries the code, not
    // the state — the state only rides the authorize request and
    // the redirect). The mock issues one fixed code. The requested
    // scope rides along: a refresh token is issued only when the
    // authorize request asked for `offline_access`, like real MAS.
    if (params.code_challenge) {
      state.challenges.set("mock-mas-code", {
        challenge: params.code_challenge,
        method: params.code_challenge_method || "plain",
        scope: params.scope || "",
      });
    }
    const location = `${redirectUri}?code=mock-mas-code&state=${encodeURIComponent(st)}`;
    res.writeHead(302, { Location: location });
    res.end();
    return;
  }

  if (req.method === "POST" && path === "/oauth2/token") {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      state.tokenCalls += 1;
      state.lastTokenBody = body;
      state.lastTokenParams = Object.fromEntries(new URLSearchParams(body));
      if (state.mode === "token_400") {
        return json(res, 400, { error: "invalid_grant" });
      }
      const p = state.lastTokenParams;
      if (p.grant_type === "authorization_code") {
        if (p.code !== "mock-mas-code") {
          return json(res, 400, { error: "invalid_grant" });
        }
        // PKCE: the verifier must hash to the challenge the
        // authorize call recorded (S256). A wrong verifier fails
        // closed — the mock proves the daemon's PKCE is real.
        const saved = state.challenges.get(p.code || "");
        if (saved && saved.method === "S256") {
          const expect = b64u(
            createHash("sha256")
              .update(p.code_verifier || "", "ascii")
              .digest(),
          );
          state.pkceOk = expect === saved.challenge;
          if (!state.pkceOk) {
            return json(res, 400, { error: "invalid_grant" });
          }
        }
        // A refresh token is issued ONLY when the authorize
        // request asked for `offline_access` — like real MAS
        // (ScopeToken::OfflineAccess). The old mock returned one
        // unconditionally, which hid the missing-scope bug: every
        // test login got a refresh token the real server would
        // never have issued (2026-12-05). Mode `no_refresh`
        // omits it regardless of scope, for the no-refresh-token
        // session test.
        const wantsOffline = (saved?.scope || "").split(/\s+/).includes("offline_access");
        const tokenRes = {
          access_token: "mas-mock-token-alice",
          id_token: fakeJwt(),
          expires_in: 3600,
          token_type: "Bearer",
          scope: wantsOffline ? "openid offline_access" : "openid",
        };
        if (wantsOffline && state.mode !== "no_refresh") {
          tokenRes.refresh_token = "mas-mock-refresh-alice";
        }
        return json(res, 200, tokenRes);
      }
      if (p.grant_type === "refresh_token") {
        // Accept the token the mock issued and the one it rotated
        // to: a second refresh presents the rotated token, and
        // real MAS accepts the current token in the chain.
        if (
          p.refresh_token !== "mas-mock-refresh-alice" &&
          p.refresh_token !== "mas-mock-refresh-alice-2"
        ) {
          return json(res, 400, { error: "invalid_grant" });
        }
        return json(res, 200, {
          access_token: "mas-mock-token-alice-2",
          refresh_token: "mas-mock-refresh-alice-2",
          id_token: fakeJwt(),
          expires_in: 3600,
          token_type: "Bearer",
          scope: "openid",
        });
      }
      return json(res, 400, { error: "unsupported_grant_type" });
    });
    return;
  }

  if (req.method === "POST" && path === "/oauth2/revoke") {
    return json(res, 200, {});
  }

  if (req.method === "GET" && path === "/oauth2/userinfo") {
    return json(res, 200, { sub: "mock-mas-user-alice" });
  }

  if (req.method === "POST" && path === "/__control") {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        if (typeof parsed.mode === "string") state.mode = parsed.mode;
        if (parsed.reset) {
          state.tokenCalls = 0;
          state.lastTokenBody = "";
          state.lastTokenParams = null;
          state.lastAuthorizeParams = null;
          state.pkceOk = null;
        }
      } catch {
        /* keep the current mode */
      }
      json(res, 200, { ok: true, mode: state.mode });
    });
    return;
  }

  if (req.method === "GET" && path === "/__state") {
    return json(res, 200, {
      mode: state.mode,
      tokenCalls: state.tokenCalls,
      lastTokenBody: state.lastTokenBody,
      lastTokenParams: state.lastTokenParams,
      lastAuthorizeParams: state.lastAuthorizeParams,
      pkceOk: state.pkceOk,
    });
  }

  return json(res, 404, { error: "no mock route" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock-mas listening on 127.0.0.1:${PORT}`);
});
