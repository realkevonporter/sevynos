// SevynOS v2 M10 — mock Matrix homeserver (test double, never a system service).
//
// A minimal Matrix Client-Server API server, just enough for commsd's
// real matrix-js-sdk client to log in, sync, send/receive (plain and
// E2EE-encrypted rooms), and relay m.call.* events between two local
// clients. It understands the protocol, not the crypto: device keys and
// one-time keys are stored and relayed opaquely; Olm/Megolm sessions
// are negotiated by the clients themselves through /keys/* and
// /sendToDevice, exactly as against a real homeserver.
//
// Started ONLY with sevyn.mockcomms=1 on the kernel cmdline.
// Listens on loopback only. Every request
// is logged as a `MOCK {...}` line so the m10-check harness can grep
// the serial log for the wire (POST /send, m.call.invite, ...).
//
// Usage: node mock-matrix.js [--port 7071]
//   Env: MOCK_MATRIX_PORT (default 7071), MOCK_LOG=1 (log lines),
//   MOCK_RTC_PORT (default 7073 — the mock lk-jwt-service port
//   the transports endpoint advertises).
//
// Seeded users (password "testpass"):
//   @alice:test.local (Alice), @bob:test.local (Bob)
// Seeded rooms:
//   !dm-plain:test.local  — plain DM room (Alice + Bob)
//   !dm-enc:test.local    — encrypted DM room (m.megolm.v1.aes-sha2)
//   !call:test.local      — call room (Alice + Bob)
// The server name is test.local; nothing here reaches the internet.
//
// Media: POST /_matrix/media/v3/upload stores raw bytes and
// returns mxc://test.local/<id>; the authenticated
// /_matrix/client/v1/media/download/:server/:id and the legacy
// /_matrix/media/v3/download/:server/:id serve them back (the
// daemon tries authenticated first). Bytes are opaque here —
// encrypted attachments arrive as ciphertext, exactly as against
// a real homeserver.
//
// Cross-signing / secret storage / key backup (2026-12-25): the
// mock stores and relays, opaquely like device keys —
// keys/device_signing/upload (no UIA in the mock; the real MAS
// UIA path is untestable here and commsd reports needsUia),
// keys/signatures/upload, cross_signing_keys in keys/query,
// user account_data (PUT/GET + sync delivery, which
// setAccountData waits on for its remote echo), and
// room_keys/version + room_keys/keys CRUD for the backup.
//
// MatrixRTC (P5): the mock also serves the MSC4143 transports
// endpoint (advertising the mock lk-jwt-service), the OpenID
// request_token endpoint (the token getLiveKitJwt presents to the
// lk-jwt-service), and the PUT state-event route for
// org.matrix.msc3401.call.member — recorded in memory and
// delivered to the peer via sync (state + timeline), so the full
// RTC lifecycle runs against the mocks. GET /__state exposes the
// recorded state events + endpoint hit counts for the test to
// assert on the wire format.

import http from "node:http";
import { randomBytes } from "node:crypto";

const PORT = Number(process.env.MOCK_MATRIX_PORT || 7071);
const LOG = process.env.MOCK_LOG === "1";
// MatrixRTC (P5): the mock lk-jwt-service the transports endpoint
// advertises. Same port the host test spawns mock-rtc.js on.
const RTC_PORT = Number(process.env.MOCK_RTC_PORT || 7073);
const RTC_URL = `http://127.0.0.1:${RTC_PORT}`;
// The mock MAS port: the /v1/auth_metadata endpoint (MSC3861)
// advertises the delegated-auth endpoints from here.
const MAS_PORT = Number(process.env.MOCK_MAS_PORT || 7072);

const SERVER = "test.local";
const PASSWORD = "testpass";

function log(kind, method, path, extra) {
  if (!LOG) return;
  const line = { kind, method, path };
  if (extra !== undefined) line.extra = extra;
  console.log(`MOCK ${JSON.stringify(line)}`);
}

function b64(n) {
  return randomBytes(n).toString("base64").replace(/[+/=]/g, "");
}

let seq = 0;
function nextSeq() {
  return ++seq;
}
function eventId() {
  return `$${b64(12)}:${SERVER}`;
}

// --- state ---------------------------------------------------------------
const users = {
  "@alice:test.local": {
    password: PASSWORD,
    displayname: "Alice",
    devices: {}, // deviceId -> { device_keys, one_time_keys: { keyId: keyObj } }
    crossSigning: {}, // master_key/self_signing_key/user_signing_key objects
    accountData: new Map(), // type -> { content, seq }
    keyBackup: { counter: 0, versions: new Map() }, // version -> {algorithm, auth_data, rooms:Map, etag}
  },
  "@bob:test.local": {
    password: PASSWORD,
    displayname: "Bob",
    devices: {},
    crossSigning: {},
    accountData: new Map(),
    keyBackup: { counter: 0, versions: new Map() },
  },
  // Carol has no seeded DM — the DM-verb test creates one with her.
  "@carol:test.local": {
    password: PASSWORD,
    displayname: "Carol",
    devices: {},
    crossSigning: {},
    accountData: new Map(),
    keyBackup: { counter: 0, versions: new Map() },
  },
};
const tokens = new Map(); // accessToken -> { userId, deviceId }
// Mock-MAS tokens (P3): the mock MAS issues these for @alice —
// the Sevyn ID login lands as Alice, so the mock rooms/sync/calls
// all work against it. The initial token and the refreshed one
// (the refresh grant rotates the access token) are both seeded.
tokens.set("mas-mock-token-alice", {
  userId: "@alice:test.local",
  deviceId: "SEVYNMASALICE",
});
tokens.set("mas-mock-token-alice-2", {
  userId: "@alice:test.local",
  deviceId: "SEVYNMASALICE",
});
const rooms = {};
const toDevice = {}; // userId -> deviceId -> [event, ...]
const deviceChanges = []; // { seq, userId }
// MatrixRTC (P5): every PUT state event, in order —
// { roomId, type, stateKey, sender, content } — plus hit counts
// for the transports + OpenID endpoints, for the test to assert
// on the wire format (GET /__state exposes them).
const stateEvents = [];
let transportsHits = 0;
let openidHits = 0;
// Uploaded media: id -> { bytes, contentType, filename }.
const media = new Map();
let mediaUploads = 0;
let mediaDownloads = 0;

function newRoom(id, name, encrypted) {
  const members = ["@alice:test.local", "@bob:test.local"];
  const state = [
    {
      type: "m.room.create",
      state_key: "",
      sender: "@alice:test.local",
      content: { creator: "@alice:test.local", room_version: "10" },
    },
    ...members.map((u) => ({
      type: "m.room.member",
      state_key: u,
      sender: u,
      content: { membership: "join", displayname: users[u].displayname },
    })),
    {
      type: "m.room.name",
      state_key: "",
      sender: "@alice:test.local",
      content: { name },
    },
    {
      type: "m.room.power_levels",
      state_key: "",
      sender: "@alice:test.local",
      content: {
        users_default: 0,
        events_default: 0,
        state_default: 50,
        users: { "@alice:test.local": 100, "@bob:test.local": 100 },
      },
    },
  ];
  if (encrypted) {
    state.push({
      type: "m.room.encryption",
      state_key: "",
      sender: "@alice:test.local",
      content: { algorithm: "m.megolm.v1.aes-sha2" },
    });
  }
  rooms[id] = {
    id,
    name,
    encrypted,
    members: new Set(members),
    state,
    timeline: [], // { seq, event }
  };
}
newRoom("!dm-plain:test.local", "Alice & Bob", false);
newRoom("!dm-enc:test.local", "Alice & Bob (encrypted)", true);
newRoom("!call:test.local", "Call room", false);

function roomStateEvents(room) {
  return room.state.map((e) => ({
    ...e,
    event_id: `$state-${room.id}-${e.type}-${e.state_key}:${SERVER}`,
    room_id: room.id,
    origin_server_ts: 0,
    unsigned: { age: 0 },
  }));
}

function queueToDevice(userId, deviceId, event) {
  toDevice[userId] ??= {};
  toDevice[userId][deviceId] ??= [];
  toDevice[userId][deviceId].push(event);
}

function auth(req) {
  const h = req.headers.authorization || "";
  const m = h.match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  return tokens.get(m[1]) || null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("bad json"));
      }
    });
    req.on("error", reject);
  });
}

// Raw-body reader for the media upload route: the payload is
// arbitrary bytes (possibly ciphertext), never JSON, so it must
// not go through readBody's JSON parse.
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(body);
}

// --- sync ------------------------------------------------------------------
async function handleSync(req, res, me, url) {
  const sinceRaw = url.searchParams.get("since");
  const since = sinceRaw ? Number(sinceRaw.replace(/^s/, "")) || 0 : 0;
  const timeoutMs = Number(url.searchParams.get("timeout") || 0);
  // Short-poll: if nothing is new and the client asked to wait, hold
  // up to 2s so the SDK's sync loop does not spin. Never longer —
  // the harness waits on log lines, not on sync latency.
  const hasNew = () =>
    Object.values(rooms).some(
      (r) => r.members.has(me.userId) && r.timeline.some((t) => t.seq > since),
    ) ||
    (toDevice[me.userId]?.[me.deviceId]?.length ?? 0) > 0 ||
    (toDevice[me.userId]?.["*"]?.length ?? 0) > 0 ||
    [...users[me.userId].accountData.values()].some((a) => a.seq > since) ||
    deviceChanges.some((d) => d.seq > since);
  if (timeoutMs > 0 && !hasNew()) {
    await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 2000)));
  }
  const join = {};
  for (const room of Object.values(rooms)) {
    if (!room.members.has(me.userId)) continue;
    const newEvents = room.timeline.filter((t) => t.seq > since);
    const entry = {
      state: { events: since === 0 ? roomStateEvents(room) : [] },
      timeline: {
        events: newEvents.slice(-50).map((t) => t.event),
        prev_batch: `s${since}`,
        limited: false,
      },
      ephemeral: { events: [] },
      account_data: { events: [] },
      unread_notifications: { notification_count: 0, highlight_count: 0 },
    };
    join[room.id] = entry;
  }
  // Exact-device queue plus the "*" wildcard queue (verification
  // requests / secret gossip addressed to all own devices).
  const td = [
    ...(toDevice[me.userId]?.[me.deviceId] || []),
    ...(toDevice[me.userId]?.["*"] || []),
  ];
  toDevice[me.userId] ??= {};
  toDevice[me.userId][me.deviceId] = [];
  toDevice[me.userId]["*"] = [];
  if (LOG && td.length > 0) {
    console.log(
      `MOCK ${JSON.stringify({ kind: "todevice-deliver", user: me.userId, device: me.deviceId, count: td.length, types: td.map((e) => e.type) })}`,
    );
  }
  // The SDK learns about new devices ONLY from device_lists.changed in
  // /sync. Without it, a client never re-queries keys and never shares
  // Megolm room keys with a peer that uploaded keys after the first
  // sync — the exact failure the E2EE smoke test hit.
  // Includes the syncing user themself, like Synapse: a client
  // must learn its own cross-signing keys / other own devices
  // changed, or a fresh device can never import the identity
  // from secret storage.
  const changedUsers = [
    ...new Set(deviceChanges.filter((d) => d.seq > since).map((d) => d.userId)),
  ];
  const otkCount = {};
  for (const dev of Object.values(users[me.userId].devices)) {
    for (const keyId of Object.keys(dev.one_time_keys || {})) {
      const alg = keyId.split(":")[0];
      otkCount[alg] = (otkCount[alg] || 0) + 1;
    }
  }
  // Account data (secret storage lives here): initial sync gets
  // everything, deltas get what changed since. setAccountData in
  // the SDK waits for this remote echo, so it must be delivered.
  const accountDataEvents = [...users[me.userId].accountData.entries()]
    .filter(([, a]) => since === 0 || a.seq > since)
    .map(([type, a]) => ({ type, content: a.content }));
  send(res, 200, {
    next_batch: `s${seq}`,
    rooms: { join, invite: {}, leave: {} },
    presence: { events: [] },
    account_data: { events: accountDataEvents },
    to_device: { events: td },
    device_lists: { changed: changedUsers, left: [] },
    device_one_time_keys_count: otkCount,
  });
}

// Serve one uploaded media blob. The server segment must be
// ours (test.local); anything else is a 404, like a homeserver
// that does not hold that media.
function handleMediaDownload(res, serverName, mediaId) {
  const entry =
    decodeURIComponent(serverName) === SERVER
      ? media.get(decodeURIComponent(mediaId))
      : null;
  if (!entry) {
    return send(res, 404, { errcode: "M_NOT_FOUND", error: "no such media" });
  }
  mediaDownloads++;
  res.writeHead(200, {
    "Content-Type": entry.contentType || "application/octet-stream",
    "Content-Length": entry.bytes.length,
  });
  return res.end(entry.bytes);
}

// --- server ------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  log("http", req.method, path);
  try {
    // Unauthenticated discovery / login.
    if (req.method === "GET" && path === "/_matrix/client/versions") {
      return send(res, 200, {
        versions: ["r0.6.1", "v1.1", "v1.2", "v1.3", "v1.4", "v1.5"],
        unstable_features: { "org.matrix.msc2732": true },
      });
    }
    if (req.method === "GET" && path === "/.well-known/matrix/client") {
      return send(res, 200, {
        "m.homeserver": { base_url: `http://127.0.0.1:${PORT}` },
      });
    }
    if (req.method === "GET" && path === "/_matrix/client/v1/auth_metadata") {
      // Delegated-auth metadata (MSC3861): the SDK discovers the
      // MAS endpoints from here when it builds its token refresher
      // for a Sevyn ID session. The shape is what
      // isValidAuthMetadata requires (issuer + four endpoints +
      // response_modes/types + grant_types + S256).
      return send(res, 200, {
        issuer: `http://127.0.0.1:${MAS_PORT}/`,
        authorization_endpoint: `http://127.0.0.1:${MAS_PORT}/authorize`,
        token_endpoint: `http://127.0.0.1:${MAS_PORT}/oauth2/token`,
        revocation_endpoint: `http://127.0.0.1:${MAS_PORT}/oauth2/revoke`,
        registration_endpoint: `http://127.0.0.1:${MAS_PORT}/oauth2/registration`,
        response_modes_supported: ["query", "fragment"],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    // Test introspection (P5): the recorded state events + the
    // transports/OpenID hit counts. Unauthenticated, loopback-only,
    // like the mock MAS /__state — the test asserts the RTC wire
    // format against this, never against a daemon's word for it.
    if (req.method === "GET" && path === "/__state") {
      return send(res, 200, {
        stateEvents,
        transportsHits,
        openidHits,
        mediaUploads,
        mediaDownloads,
      });
    }
    if (req.method === "POST" && path === "/_matrix/client/v3/login") {
      const body = await readBody(req);
      const ident = body.identifier || {};
      let userId = ident.user || body.user || "";
      if (!userId.startsWith("@")) userId = `@${userId}:${SERVER}`;
      const user = users[userId];
      if (!user || body.password !== user.password) {
        return send(res, 403, { errcode: "M_FORBIDDEN", error: "bad login" });
      }
      const deviceId = body.device_id || `SEVYN${b64(6).toUpperCase()}`;
      const token = `tok-${b64(16)}`;
      tokens.set(token, { userId, deviceId });
      return send(res, 200, {
        user_id: userId,
        access_token: token,
        device_id: deviceId,
        home_server: SERVER,
        well_known: { "m.homeserver": { base_url: `http://127.0.0.1:${PORT}` } },
      });
    }
    // Legacy media download: unauthenticated, like the real
    // pre-MSC3916 route. The daemon sends its token anyway and
    // only falls back here when the authenticated route fails.
    if (
      req.method === "GET" &&
      path.match(/^\/_matrix\/media\/v3\/download\/[^/]+\/[^/]+$/)
    ) {
      const parts = path.split("/");
      return handleMediaDownload(res, parts[5], parts[6]);
    }
    if (req.method === "POST" && path === "/_matrix/client/v3/logout") {
      const h = req.headers.authorization || "";
      const m = h.match(/^Bearer\s+(.+)$/);
      if (m) tokens.delete(m[1]);
      return send(res, 200, {});
    }

    // Everything below needs a token. Real Synapse distinguishes
    // the two failures: no token at all is M_MISSING_TOKEN; a
    // token it does not recognise is M_UNKNOWN_TOKEN — and the
    // SDK only attempts its automatic refresh on M_UNKNOWN_TOKEN,
    // so the mock must match (an expired access token is the
    // 2026-12-05 shape).
    const me = auth(req);
    if (!me) {
      const presented = !!(req.headers.authorization || "").match(/^Bearer\s+(.+)$/);
      return send(
        res,
        401,
        presented
          ? { errcode: "M_UNKNOWN_TOKEN", error: "unknown token" }
          : { errcode: "M_MISSING_TOKEN", error: "missing token" },
      );
    }

    // Media upload: raw bytes in, mxc uri out. The filename query
    // param and Content-Type are recorded for the download side;
    // the bytes themselves are opaque (ciphertext for encrypted
    // rooms).
    if (req.method === "POST" && path === "/_matrix/media/v3/upload") {
      const bytes = await readRawBody(req);
      const id = b64(12);
      media.set(id, {
        bytes,
        contentType: req.headers["content-type"] || "application/octet-stream",
        filename: url.searchParams.get("filename") || null,
      });
      mediaUploads++;
      log("media-upload", req.method, path, `${bytes.length} bytes`);
      return send(res, 200, { content_uri: `mxc://${SERVER}/${id}` });
    }
    // Authenticated media download (MSC3916): token required —
    // this route sits below the auth gate, unlike the legacy one.
    if (
      req.method === "GET" &&
      path.match(/^\/_matrix\/client\/v1\/media\/download\/[^/]+\/[^/]+$/)
    ) {
      const parts = path.split("/");
      return handleMediaDownload(res, parts[6], parts[7]);
    }
    if (req.method === "GET" && path === "/_matrix/client/v3/capabilities") {
      return send(res, 200, {
        capabilities: {
          "m.room_versions": { default: "10", available: { 10: "stable" } },
          "m.change_password": { enabled: true },
        },
      });
    }
    if (req.method === "GET" && path === "/_matrix/client/v3/account/whoami") {
      return send(res, 200, {
        user_id: me.userId,
        device_id: me.deviceId,
        is_guest: false,
      });
    }
    // Account data (secret storage): own user only, stored
    // opaquely, delivered via sync (above) for the remote echo.
    if (
      (req.method === "PUT" || req.method === "GET") &&
      path.match(/^\/_matrix\/client\/v3\/user\/[^/]+\/account_data\/[^/]+$/)
    ) {
      const parts = path.split("/");
      const userId = decodeURIComponent(parts[5]);
      const type = decodeURIComponent(parts[7]);
      if (userId !== me.userId) {
        return send(res, 403, { errcode: "M_FORBIDDEN", error: "not your account data" });
      }
      if (req.method === "PUT") {
        const body = await readBody(req);
        users[me.userId].accountData.set(type, { content: body, seq: nextSeq() });
        return send(res, 200, {});
      }
      const entry = users[me.userId].accountData.get(type);
      if (!entry)
        return send(res, 404, { errcode: "M_NOT_FOUND", error: "no account data" });
      return send(res, 200, entry.content);
    }
    // Cross-signing public keys upload. No UIA in the mock (the
    // real MAS m.oauth challenge is commsd's needsUia path,
    // untestable here). An empty body is a no-op — commsd's UIA
    // preflight probe relies on that.
    if (
      req.method === "POST" &&
      path === "/_matrix/client/v3/keys/device_signing/upload"
    ) {
      const body = await readBody(req);
      for (const kind of ["master_key", "self_signing_key", "user_signing_key"]) {
        if (body[kind]) users[me.userId].crossSigning[kind] = body[kind];
      }
      deviceChanges.push({ seq: nextSeq(), userId: me.userId });
      return send(res, 200, {});
    }
    // Signature upload: merge signatures into the named device
    // keys / cross-signing keys, opaquely.
    if (req.method === "POST" && path === "/_matrix/client/v3/keys/signatures/upload") {
      const body = await readBody(req);
      const failures = {};
      for (const [userId, targets] of Object.entries(body || {})) {
        const user = users[userId];
        if (!user) continue;
        for (const [targetId, signed] of Object.entries(targets || {})) {
          const dev = user.devices[targetId];
          const csKey = Object.values(user.crossSigning).find(
            (k) => k && Object.values(k.keys || {}).includes(targetId),
          );
          const holder = dev?.device_keys || csKey;
          if (!holder) continue;
          holder.signatures ??= {};
          for (const [signer, sigs] of Object.entries(signed?.signatures || {})) {
            holder.signatures[signer] = { ...(holder.signatures[signer] || {}), ...sigs };
          }
        }
      }
      deviceChanges.push({ seq: nextSeq(), userId: me.userId });
      return send(res, 200, { failures });
    }
    // Key backup: version CRUD + session upload/download, stored
    // opaquely (ciphertext sessions, like a real homeserver).
    const backupOf = () => users[me.userId].keyBackup;
    const backupInfo = (version, b) => {
      let count = 0;
      for (const sessions of b.rooms.values()) count += sessions.size;
      return {
        version,
        algorithm: b.algorithm,
        auth_data: b.auth_data,
        count,
        etag: String(b.etag),
      };
    };
    if (req.method === "POST" && path === "/_matrix/client/v3/room_keys/version") {
      const body = await readBody(req);
      const kb = backupOf();
      const version = String(++kb.counter);
      kb.versions.set(version, {
        algorithm: body.algorithm,
        auth_data: body.auth_data,
        rooms: new Map(),
        etag: 0,
      });
      return send(res, 200, { version });
    }
    if (
      (req.method === "GET" || req.method === "PUT" || req.method === "DELETE") &&
      path.match(/^\/_matrix\/client\/v3\/room_keys\/version(\/[^/]+)?$/)
    ) {
      const kb = backupOf();
      const wanted = path.split("/")[6]
        ? decodeURIComponent(path.split("/")[6])
        : [...kb.versions.keys()].pop();
      const b = wanted ? kb.versions.get(wanted) : null;
      if (!b) return send(res, 404, { errcode: "M_NOT_FOUND", error: "no backup" });
      if (req.method === "GET") return send(res, 200, backupInfo(wanted, b));
      if (req.method === "DELETE") {
        kb.versions.delete(wanted);
        return send(res, 200, {});
      }
      const body = await readBody(req);
      if (body.algorithm) b.algorithm = body.algorithm;
      if (body.auth_data) b.auth_data = body.auth_data;
      return send(res, 200, {});
    }
    if (
      (req.method === "PUT" || req.method === "GET") &&
      path === "/_matrix/client/v3/room_keys/keys"
    ) {
      const kb = backupOf();
      const version = url.searchParams.get("version") || [...kb.versions.keys()].pop();
      const b = version ? kb.versions.get(version) : null;
      if (!b) return send(res, 404, { errcode: "M_NOT_FOUND", error: "no backup" });
      if (req.method === "PUT") {
        const body = await readBody(req);
        for (const [roomId, room] of Object.entries(body.rooms || {})) {
          if (!b.rooms.has(roomId)) b.rooms.set(roomId, new Map());
          for (const [sessionId, session] of Object.entries(room.sessions || {})) {
            b.rooms.get(roomId).set(sessionId, session);
          }
        }
        b.etag++;
        const info = backupInfo(version, b);
        return send(res, 200, { count: info.count, etag: info.etag });
      }
      const rooms = {};
      for (const [roomId, sessions] of b.rooms) {
        rooms[roomId] = { sessions: Object.fromEntries(sessions) };
      }
      return send(res, 200, { rooms });
    }
    if (
      req.method === "GET" &&
      path.match(/^\/_matrix\/client\/v3\/room_keys\/keys\/[^/]+\/[^/]+$/)
    ) {
      const kb = backupOf();
      const version = url.searchParams.get("version") || [...kb.versions.keys()].pop();
      const b = version ? kb.versions.get(version) : null;
      const parts = path.split("/");
      const session = b?.rooms
        .get(decodeURIComponent(parts[6]))
        ?.get(decodeURIComponent(parts[7]));
      if (!session)
        return send(res, 404, { errcode: "M_NOT_FOUND", error: "no such key" });
      return send(res, 200, session);
    }
    if (req.method === "GET" && path === "/_matrix/client/v3/pushrules/") {
      return send(res, 200, {
        global: { override: [], content: [], room: [], sender: [], underride: [] },
      });
    }
    if (req.method === "GET" && path === "/_matrix/client/v3/keys/changes") {
      return send(res, 200, { changed: [], left: [] });
    }
    if (req.method === "GET" && path === "/_matrix/client/v3/voip/turnServer") {
      return send(res, 200, {
        username: "mock",
        password: "mock",
        uris: [],
        ttl: 86400,
      });
    }
    // MatrixRTC (P5): MSC4143 transports — advertise the mock
    // lk-jwt-service as the livekit transport. The daemon falls
    // back to --rtc-livekit-url only when this has no livekit
    // entry, so a hit here proves the transports path was used.
    if (
      req.method === "GET" &&
      path === "/_matrix/client/unstable/org.matrix.msc4143/rtc/transports"
    ) {
      transportsHits++;
      return send(res, 200, {
        rtc_transports: [{ type: "livekit", livekit_service_url: RTC_URL }],
      });
    }
    // MatrixRTC (P5): OpenID token the daemon presents to the
    // lk-jwt-service. Obviously-fake values; the daemon passes
    // them through to get_token, so the test can assert the
    // request shape end to end.
    if (
      req.method === "POST" &&
      path.match(/^\/_matrix\/client\/v3\/user\/[^/]+\/openid\/request_token$/)
    ) {
      await readBody(req);
      openidHits++;
      return send(res, 200, {
        access_token: "mock-openid-token",
        token_type: "Bearer",
        matrix_server_name: "mock.matrix",
        expires_in: 3600,
      });
    }
    // Presence (Calls finish): seeded users are online/active;
    // an unknown user 404s so commsd's honest "unknown" path runs.
    if (
      req.method === "GET" &&
      path.match(/^\/_matrix\/client\/v3\/presence\/[^/]+\/status$/)
    ) {
      const userId = decodeURIComponent(path.split("/")[5]);
      if (!users[userId])
        return send(res, 404, { errcode: "M_NOT_FOUND", error: "no user" });
      return send(res, 200, {
        presence: "online",
        currently_active: true,
        last_active_ago: 0,
      });
    }
    // User directory search (Calls finish): substring match over
    // the seeded users' ids + display names.
    if (req.method === "POST" && path === "/_matrix/client/v3/user_directory/search") {
      const body = await readBody(req);
      const term = String(body.search_term || "").toLowerCase();
      const results = Object.entries(users)
        .filter(
          ([userId, u]) =>
            userId.toLowerCase().includes(term) ||
            u.displayname.toLowerCase().includes(term),
        )
        .slice(0, body.limit || 20)
        .map(([userId, u]) => ({
          user_id: userId,
          display_name: u.displayname,
          avatar_url: null,
        }));
      return send(res, 200, { results, limited: false });
    }
    if (req.method === "GET" && path.startsWith("/_matrix/client/v3/profile/")) {
      const userId = decodeURIComponent(path.split("/").pop());
      const user = users[userId];
      if (!user) return send(res, 404, { errcode: "M_NOT_FOUND", error: "no user" });
      return send(res, 200, { displayname: user.displayname });
    }
    if (
      req.method === "POST" &&
      path.startsWith("/_matrix/client/v3/user/") &&
      path.endsWith("/filter")
    ) {
      await readBody(req);
      return send(res, 200, { filter_id: "0" });
    }
    if (req.method === "POST" && path === "/_matrix/client/v3/createRoom") {
      const body = await readBody(req);
      const n = Object.keys(rooms).length + 1;
      const roomId = `!room${n}:${SERVER}`;
      const name = body.name || `Room ${n}`;
      newRoom(roomId, name, false);
      for (const invitee of body.invite || []) {
        if (users[invitee]) rooms[roomId].members.add(invitee);
      }
      return send(res, 200, { room_id: roomId });
    }
    if (
      req.method === "POST" &&
      path.match(/^\/_matrix\/client\/v3\/rooms\/[^/]+\/join$/)
    ) {
      const roomId = decodeURIComponent(path.split("/")[5]);
      const room = rooms[roomId];
      if (!room) return send(res, 404, { errcode: "M_NOT_FOUND", error: "no room" });
      room.members.add(me.userId);
      return send(res, 200, { room_id: roomId });
    }
    if (
      req.method === "GET" &&
      path.match(/^\/_matrix\/client\/v3\/rooms\/[^/]+\/members$/)
    ) {
      const roomId = decodeURIComponent(path.split("/")[5]);
      const room = rooms[roomId];
      if (!room) return send(res, 404, { errcode: "M_NOT_FOUND", error: "no room" });
      return send(res, 200, {
        chunk: [...room.members].map((u) => ({
          type: "m.room.member",
          state_key: u,
          sender: u,
          content: { membership: "join", displayname: users[u].displayname },
          event_id: `$member-${u}:${SERVER}`,
          room_id: roomId,
          origin_server_ts: 0,
        })),
      });
    }
    if (
      req.method === "POST" &&
      path.match(
        /^\/_matrix\/client\/v3\/rooms\/[^/]+\/(read_markers|receipt\/[^/]+\/[^/]+)$/,
      )
    ) {
      await readBody(req);
      return send(res, 200, {});
    }
    // MatrixRTC (P5): PUT state events — the msc3401 membership
    // route the daemon's sendStateEvent hits. The event is stored
    // two ways: the room's state entry is replaced (so an initial
    // sync carries it) AND the event is appended to the timeline
    // (so a live sync delivers it — the SDK fires
    // RoomStateEvent.Events for state events in the timeline,
    // which is how the peer's daemon rings / connects / ends).
    // An empty-content PUT is the leave (membership cleared).
    if (
      req.method === "PUT" &&
      path.match(/^\/_matrix\/client\/v3\/rooms\/[^/]+\/state\/[^/]+\/[^/]+$/)
    ) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[5]);
      const eventType = decodeURIComponent(parts[7]);
      const stateKey = decodeURIComponent(parts[8]);
      const body = await readBody(req);
      const room = rooms[roomId];
      if (!room || !room.members.has(me.userId)) {
        return send(res, 404, { errcode: "M_NOT_FOUND", error: "no room" });
      }
      const ev = {
        event_id: eventId(),
        type: eventType,
        state_key: stateKey,
        sender: me.userId,
        room_id: roomId,
        content: body,
        origin_server_ts: Date.now(),
        unsigned: { age: 0 },
      };
      const idx = room.state.findIndex(
        (e) => e.type === eventType && e.state_key === stateKey,
      );
      const stateEntry = {
        type: eventType,
        state_key: stateKey,
        sender: me.userId,
        content: body,
      };
      if (idx >= 0) room.state[idx] = stateEntry;
      else room.state.push(stateEntry);
      room.timeline.push({ seq: nextSeq(), event: ev });
      stateEvents.push({
        roomId,
        type: eventType,
        stateKey,
        sender: me.userId,
        content: body,
      });
      log("state", req.method, path, JSON.stringify(body).slice(0, 300));
      return send(res, 200, {});
    }
    // send: the spec uses PUT (txnId in the path); accept POST too.
    if (
      (req.method === "PUT" || req.method === "POST") &&
      path.match(/^\/_matrix\/client\/v3\/rooms\/[^/]+\/send\/[^/]+\/[^/]+$/)
    ) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[5]);
      const eventType = decodeURIComponent(parts[7]);
      const body = await readBody(req);
      const room = rooms[roomId];
      if (!room || !room.members.has(me.userId)) {
        return send(res, 404, { errcode: "M_NOT_FOUND", error: "no room" });
      }
      const ev = {
        event_id: eventId(),
        type: eventType,
        sender: me.userId,
        room_id: roomId,
        content: body,
        origin_server_ts: Date.now(),
        unsigned: { age: 0 },
      };
      room.timeline.push({ seq: nextSeq(), event: ev });
      return send(res, 200, { event_id: ev.event_id });
    }
    if (req.method === "POST" && path === "/_matrix/client/v3/keys/upload") {
      const body = await readBody(req);
      const dev = (users[me.userId].devices[me.deviceId] ??= {
        device_keys: null,
        one_time_keys: {},
      });
      if (body.device_keys) dev.device_keys = body.device_keys;
      for (const [keyId, keyObj] of Object.entries(body.one_time_keys || {})) {
        dev.one_time_keys[keyId] = keyObj;
      }
      deviceChanges.push({ seq: nextSeq(), userId: me.userId });
      const counts = {};
      for (const keyId of Object.keys(dev.one_time_keys)) {
        const alg = keyId.split(":")[0];
        counts[alg] = (counts[alg] || 0) + 1;
      }
      return send(res, 200, { one_time_key_counts: counts });
    }
    if (req.method === "POST" && path === "/_matrix/client/v3/keys/query") {
      const body = await readBody(req);
      const device_keys = {};
      // Spec shape: three separate maps, not a nested
      // cross_signing_keys object.
      const master_keys = {};
      const self_signing_keys = {};
      const user_signing_keys = {};
      for (const userId of Object.keys(body.device_keys || {})) {
        const user = users[userId];
        if (!user) continue;
        device_keys[userId] = {};
        for (const [deviceId, dev] of Object.entries(user.devices)) {
          if (dev.device_keys) device_keys[userId][deviceId] = dev.device_keys;
        }
        if (user.crossSigning.master_key)
          master_keys[userId] = user.crossSigning.master_key;
        if (user.crossSigning.self_signing_key)
          self_signing_keys[userId] = user.crossSigning.self_signing_key;
        if (user.crossSigning.user_signing_key)
          user_signing_keys[userId] = user.crossSigning.user_signing_key;
      }
      return send(res, 200, {
        device_keys,
        master_keys,
        self_signing_keys,
        user_signing_keys,
        failures: {},
      });
    }
    if (req.method === "POST" && path === "/_matrix/client/v3/keys/claim") {
      const body = await readBody(req);
      const one_time_keys = {};
      for (const [userId, devs] of Object.entries(body.one_time_keys || {})) {
        const user = users[userId];
        if (!user) continue;
        one_time_keys[userId] = {};
        for (const [deviceId, alg] of Object.entries(devs)) {
          const dev = user.devices[deviceId];
          if (!dev) continue;
          const keyId = Object.keys(dev.one_time_keys).find((k) =>
            k.startsWith(alg + ":"),
          );
          if (!keyId) continue;
          one_time_keys[userId][deviceId] = { [keyId]: dev.one_time_keys[keyId] };
          delete dev.one_time_keys[keyId];
        }
      }
      return send(res, 200, { one_time_keys, failures: {} });
    }
    if (
      req.method === "PUT" &&
      path.match(/^\/_matrix\/client\/v3\/sendToDevice\/[^/]+\/[^/]+$/)
    ) {
      const parts = path.split("/");
      const eventType = decodeURIComponent(parts[5]);
      const body = await readBody(req);
      log(
        "todevice",
        req.method,
        path,
        JSON.stringify(body.messages || {}).slice(0, 300),
      );
      for (const [userId, devs] of Object.entries(body.messages || {})) {
        for (const [deviceId, content] of Object.entries(devs)) {
          queueToDevice(userId, deviceId, {
            type: eventType,
            sender: me.userId,
            content,
          });
        }
      }
      return send(res, 200, {});
    }
    if (req.method === "GET" && path === "/_matrix/client/v3/sync") {
      return handleSync(req, res, me, url);
    }

    return send(res, 404, {
      errcode: "M_NOT_FOUND",
      error: `no mock route ${req.method} ${path}`,
    });
  } catch (e) {
    console.error("mock error", e);
    return send(res, 500, { errcode: "M_UNKNOWN", error: String(e?.message || e) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock-matrix listening on 127.0.0.1:${PORT}`);
});
