// SevynOS v2 comms P5 — mock lk-jwt-service (LiveKit JWT service).
//
// A minimal stand-in for the real lk-jwt-service behind
// matrix-rtc.sevynid.com: one endpoint, POST /get_token, that
// validates the request body the way the real service does — it
// uses DisallowUnknownFields and 400s on extra fields — and
// returns an obviously-fake LiveKit URL + JWT. No real LiveKit
// server exists behind it; the daemon only ever uses the URL/JWT
// to join a LiveKit room in the bridge, and the test harness runs
// the NullBridge, so the values are never dialed.
//
// Started ONLY by the host test (test-commsd.mjs). Listens on
// loopback only.
//
// Usage: node mock-rtc.js [--port 7073]
//   Env: MOCK_RTC_PORT (default 7073), MOCK_LOG=1 (log lines).
//   POST /__control {"mode": ...} — modes: ok | token_500.
//   GET  /__state — {mode, calls, lastBody, lastError}.
//
// Modes: ok (normal) | token_500 (get_token 500s — proves the
// daemon's RTCCALL fails closed with no orphan call and no
// membership sent when the token service is down).
// The mock never points at matrix-rtc.sevynid.com; the fake URL
// it returns (wss://mock.livekit/ws) resolves nowhere.

import http from "node:http";

const PORT = Number(process.env.MOCK_RTC_PORT || 7073);
const LOG = process.env.MOCK_LOG === "1";

// The exact field sets the real service expects (see the P5
// protocol notes): no extra fields anywhere — a request with an
// unknown field is rejected with 400, mirroring
// DisallowUnknownFields.
const EXPECTED_TOP = ["room_id", "slot_id", "openid_token", "member"];
const EXPECTED_OPENID = [
  "access_token",
  "token_type",
  "matrix_server_name",
  "expires_in",
];
const EXPECTED_MEMBER = ["id", "claimed_user_id", "claimed_device_id"];

function log(obj) {
  if (!LOG) return;
  console.log(`MOCK-RTC ${JSON.stringify(obj)}`);
}

function json(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function unknownFields(body, expected) {
  return Object.keys(body || {}).filter((k) => !expected.includes(k));
}

const state = {
  mode: "ok",
  calls: 0,
  lastBody: null,
  lastError: null,
};

function handleGetToken(req, res) {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    let body;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      state.lastError = "bad json";
      return json(res, 400, { error: "bad json" });
    }
    state.calls += 1;
    state.lastBody = body;
    state.lastError = null;
    // Strict shape: exactly the expected fields, no extras, and
    // the slot the daemon must request for a room call.
    const fail = (error) => {
      state.lastError = error;
      return json(res, 400, { error });
    };
    const extraTop = unknownFields(body, EXPECTED_TOP);
    if (extraTop.length > 0) return fail(`unknown field: ${extraTop[0]}`);
    for (const k of EXPECTED_TOP) {
      if (!(k in body)) return fail(`missing field: ${k}`);
    }
    if (body.slot_id !== "m.call#ROOM") {
      return fail(`unexpected slot_id: ${String(body.slot_id)}`);
    }
    if (typeof body.room_id !== "string" || body.room_id.length === 0) {
      return fail("room_id must be a non-empty string");
    }
    const extraOpenid = unknownFields(body.openid_token, EXPECTED_OPENID);
    if (extraOpenid.length > 0) return fail(`unknown field: ${extraOpenid[0]}`);
    for (const k of EXPECTED_OPENID) {
      if (!(k in (body.openid_token || {}))) return fail(`missing field: ${k}`);
    }
    const extraMember = unknownFields(body.member, EXPECTED_MEMBER);
    if (extraMember.length > 0) return fail(`unknown field: ${extraMember[0]}`);
    for (const k of EXPECTED_MEMBER) {
      if (!(k in (body.member || {}))) return fail(`missing field: ${k}`);
    }
    if (state.mode === "token_500") {
      state.lastError = "mock lk-jwt-service failure";
      return json(res, 500, { error: "mock lk-jwt-service failure" });
    }
    return json(res, 200, { url: "wss://mock.livekit/ws", jwt: "mock-livekit-jwt" });
  });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = u.pathname;
  log({ kind: "http", method: req.method, path });

  // The daemon appends /get_token to the service URL it got from
  // transports (or --rtc-livekit-url). The real service URL ends
  // in /livekit/jwt, so accept that prefix too.
  if (
    req.method === "POST" &&
    (path === "/get_token" || path === "/livekit/jwt/get_token")
  ) {
    return handleGetToken(req, res);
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
          state.calls = 0;
          state.lastBody = null;
          state.lastError = null;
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
      calls: state.calls,
      lastBody: state.lastBody,
      lastError: state.lastError,
    });
  }

  return json(res, 404, { error: "no mock route" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock-rtc listening on 127.0.0.1:${PORT}`);
});
