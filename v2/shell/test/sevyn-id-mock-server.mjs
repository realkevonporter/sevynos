// Sevyn ID mock IdP server (PR 2) — standalone process.
//
// The flow test drives the real `sevyn` binary through a SYNCHRONOUS
// fake Sevyn.exec (spawnSync), so the mock cannot live in the test
// process: a blocking spawnSync stalls node's event loop and the
// mock would never answer the token POST (the exchange then dies on
// its read timeout — see the PR 2 record). The mock runs here, as a
// child process the test spawns; the test steers it through the
// control endpoints between the blocking calls.
//
// Usage: node sevyn-id-mock-server.mjs [port] [host]   (port 0 = pick one)
// Prints `MOCK_PORT=<port>` on stdout once listening, nothing else.
// The host defaults to 127.0.0.1 (the flow test's loopback use).
// The m-onboarding ID walk passes 0.0.0.0 so the QEMU guest can
// reach the mock over user networking at 10.0.2.2 (the slirp host
// gateway) — the guest's `sevyn id exchange` still posts to the
// issuer host string, so the walk points SEVYN_ID_ISSUER at
// http://10.0.2.2:<port> (sevyn.idissuer= on the kernel cmdline).
//
// Endpoints (all on 127.0.0.1):
//   GET  /oauth/v2/authorize?state=… -> 302 to the loopback callback
//        (code per mode; the state is echoed verbatim)
//   POST /oauth/v2/token            -> fake JWTs (unsigned, with the
//        expected claims) or 400 in token_400 mode
//   POST /oauth/v2/revoke           -> 200 {}
//   POST /__control {"mode": …}     -> set the mode
//   GET  /__state                   -> {mode, tokenCalls,
//        lastTokenBody, lastTokenParams}
//
// Modes: ok | error_redirect | token_400 | special_code.
// The mock never points at auth.sevynid.com; no real account exists.
import http from "node:http";

const MOCK_HANDLE = "sevynid-test-7f3a@sevynid.com";
const CALLBACK = "http://127.0.0.1:8765/callback";

const state = {
  mode: "ok",
  tokenCalls: 0,
  lastTokenBody: "",
  lastTokenParams: null,
};

function b64u(raw) {
  return Buffer.from(raw).toString("base64url");
}

function fakeJwt(handle) {
  const payload = {
    preferred_username: handle,
    email: "probe@example.com",
    email_verified: true,
    sub: "test-sub",
    iss: "mock",
  };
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

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (req.method === "GET" && u.pathname === "/oauth/v2/authorize") {
    const st = u.searchParams.get("state") || "";
    let location;
    if (state.mode === "error_redirect") {
      location = `${CALLBACK}?error=access_denied&state=${st}`;
    } else if (state.mode === "special_code") {
      location = `${CALLBACK}?code=hello%2Bworld%2Ftest&state=${st}`;
    } else {
      location = `${CALLBACK}?code=mock-code-7f3a&state=${st}`;
    }
    res.writeHead(302, { Location: location });
    res.end();
    return;
  }
  if (req.method === "POST" && u.pathname === "/oauth/v2/token") {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      state.tokenCalls += 1;
      state.lastTokenBody = body;
      state.lastTokenParams = Object.fromEntries(new URLSearchParams(body));
      if (state.mode === "token_400") {
        json(res, 400, { error: "invalid_grant" });
        return;
      }
      json(res, 200, {
        access_token: `access-${state.tokenCalls}-token`,
        refresh_token: `refresh-${state.tokenCalls}-token`,
        id_token: fakeJwt(MOCK_HANDLE),
        expires_in: 3600,
        token_type: "Bearer",
        scope: "openid profile email offline_access",
      });
    });
    return;
  }
  if (req.method === "POST" && u.pathname === "/oauth/v2/revoke") {
    json(res, 200, {});
    return;
  }
  if (req.method === "POST" && u.pathname === "/__control") {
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
        }
      } catch {
        // A malformed control body leaves the mode alone.
      }
      json(res, 200, { mode: state.mode });
    });
    return;
  }
  if (req.method === "GET" && u.pathname === "/__state") {
    json(res, 200, {
      mode: state.mode,
      tokenCalls: state.tokenCalls,
      lastTokenBody: state.lastTokenBody,
      lastTokenParams: state.lastTokenParams,
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

const port = Number(process.argv[2] || "0");
const bindHost = process.argv[3] || "127.0.0.1";
server.listen(port, bindHost, () => {
  console.log(`MOCK_PORT=${server.address().port}`);
});
