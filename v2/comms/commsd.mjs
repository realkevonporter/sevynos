// SevynOS v2 M10 — commsd: the Matrix comms daemon.
//
// The Matrix client lives here, not in the RN apps, because the host
// embeds Hermes 0.13 (no WebAssembly, no WebCrypto) and the current
// matrix-js-sdk crypto is Rust-only (WASM). Node has both, so the
// daemon runs the SDK with real E2EE (Olm/Megolm) and the apps stay
// thin UI over the `sevyn comms` CLI.
//
//   Matrix: login / sync / rooms / send / receive (plain + encrypted),
//           1:1 call signaling — legacy m.call.* P2P VoIP (M10) plus
//           MatrixRTC (P5): msc3401 membership + LiveKit via
//           matrix-rtc.sevynid.com, the path to Element X users
//           (Element X speaks MatrixRTC only; legacy stays for
//           SevynOS<->SevynOS and SevynOS<->Element Web/Desktop).
//   Media:  the daemon does NOT own a PeerConnection (Node has none).
//           The SDP comes from the media bridge (bridge.mjs): Chromium
//           over CDP in production, a null bridge (valid SDP, no media)
//           when no Chromium is present. The daemon's call state is the
//           SIGNALING state; media state is reported separately and
//           never faked.
//   RCS:    staged skeleton only (rcs.mjs) — no carrier backend.
//
// Protocol: aid-style line protocol over a unix socket (default
// /run/sevyn-comms.sock). One line in, one line out:
//   STATUS | LOGIN <user> <password> [homeserver] | LOGOUT | ROOMS |
//   MESSAGES <roomId> [limit] | SEND <roomId> <text...> | DM <userId> |
//   SENDFILE <roomId> [--voice] [--duration-ms N] <path...> |
//   DOWNLOAD <roomId> <eventId> |
//   CALL <roomId|userId> [--video|--audio] [--legacy] | ANSWER <callId> |
//   HANGUP <callId> | CALLS | RTCCALL <roomId|userId> [--video|--audio] |
//   RTCJOIN <callId> | RTCLEAVE <callId> | RCS STATUS | SHUTDOWN |
//   PIN <userId> | UNPIN <userId> | PINS | BLOCK <userId> |
//   UNBLOCK <userId> | BLOCKED | HISTORYCLEAR |
//   PRESENCE <userId...> | DIRECTORY <term...> |
//   CALLMUTE <on|off> | CALLCAM <on|off>
// Calls finish: pins (favourites) + blocked peers persist in
// <data>/calls-state.json (0600). A blocked peer's incoming legacy
// invite is auto-rejected (m.call.reject) and an incoming RTC
// membership is ignored — both logged "call-blocked", never rung,
// never pushed. Outgoing CALL/RTCCALL to a blocked peer fails.
// HISTORYCLEAR drops ended call records (live ones stay).
// PRESENCE answers per user, "unknown" when the homeserver cannot
// say (error / presence disabled / not logged in) — never invented.
// CALLMUTE on = microphone muted; CALLCAM on = camera on. Both
// route to the live call's media engine and only flip the call
// record (muted/cameraOff, exposed in CALLS) once the engine
// applied it; with no engine (NullBridge) they fail honestly.
//   CRYPTO STATUS | CRYPTO SETUP [recovery key...] |
//   CRYPTO IMPORT-ORPHANS | CRYPTO VERIFY-OWN | CRYPTO VERIFICATIONS |
//   CRYPTO VERIFY-ACCEPT <id> | CRYPTO VERIFY-CONFIRM <id> |
//   CRYPTO VERIFY-CANCEL <id> |
//   LKJOIN <url> <token> [--video] [--no-audio] | LKLEAVE | LKSTATUS |
//   LKMIC <on|off> | LKCAM <on|off> | LKDATA <base64> [--lossy] |
//   PCOFFER <id> [--video] [iceServersBase64] | PCANSWER <id> <sdpBase64> |
//   PCREMOTE <id> <sdpBase64> | PCICE <id> <candidateBase64> |
//   PCCANDS <id> | PCSTATE <id> | PCCLOSE <id> |
// LK* is the generic app LiveKit room (W7 Wave D: Tokrah Live /
// any RN app's LiveKitRoom) over the native rtc-node stack — the
// same NativeMedia the MatrixRTC path uses, so an app room and a
// Matrix call cannot run at once (LKJOIN fails closed while a
// Matrix call is live, and vice versa the call path leaves the
// app room). PC* is the generic 1:1 RTCPeerConnection surface
// over the Chromium bridge page (the only raw PeerConnection on
// the box); with no Chromium (NullBridge) PC* fails honestly
// instead of returning the null bridge's signaling-only SDP.
// SDP/candidates/data travel base64: the line protocol is
// whitespace-separated and SDP is multiline. Tokens are never
// logged (the host redacts the livekit join EXEC line too).
//   MEDIA [chromium|native] | SEVYNID BEGIN | SEVYNID EXCHANGE <code> <state> | SEVYNID REFRESH
// CALL routes RTC-first (2026-12-08): it tries the MatrixRTC path,
// which reaches Element X peers (no legacy VoIP stack), and falls
// back to the legacy m.call.invite when RTC setup fails. --legacy
// skips RTC (Terminal escape hatch for a legacy-only peer).
// Replies: one bare JSON line, `{ok:true, ...}` or `{ok:false, error}`
// (the CLI prints it verbatim and exits 1 on ok:false).
// Push (P4 Messages): SUBSCRIBE is the one exception to one-line-in,
// one-line-out. It answers once (`{ok:true, subscribed:true}`) and
// the socket then stays open; commsd pushes one JSON line per
// timeline message event as it arrives:
//   {"kind":"comms-event","roomId":"...","eventId":"...","type":"m.room.message",
//    "sender":"@...","body":"...","ts":123}
// A subscribed socket may still send verbs and gets their replies,
// interleaved with pushes — the client tells them apart by `kind`.
// Disconnecting unsubscribes. There is no WAIT verb and no polling
// loop anywhere in this path: the app is told, it never asks.
// The account (token + device) lives in <data>/account.json (0600).
//
// Attachments + voice notes: SENDFILE uploads a local file (<=50MB,
// path is the rest of the line, spaces included) to the homeserver
// media repo and sends it as m.image/m.video/m.audio/m.file by
// extension; --voice sends an m.audio voice note (MSC3245 +
// MSC1767) with --duration-ms. In an encrypted room the bytes are
// AES-256-CTR encrypted per the Matrix spec before upload and the
// event carries file{} (key/iv/sha256) instead of url — the
// homeserver only ever sees ciphertext; in a plain room the event
// carries the mxc url. DOWNLOAD resolves an event in the room's
// live timeline, fetches its media (authenticated-media endpoint,
// legacy fallback), decrypts + verifies sha256 when file{} is
// present, and caches the plaintext at <data>/media/<eventId>.<ext>
// (0600; a cache hit answers without fetching). MESSAGES (and the
// SUBSCRIBE push) expose msgtype/url/file/info/voice/durationMs so
// the app can render media without re-parsing content.
//
// Sevyn ID sign-in (P3): the app drives the hosted MAS pages in a
// WebView (SEVYNID BEGIN returns the authorize URL; the app captures
// the code out of the tab URL the way `sevyn id` does) and hands the
// code to SEVYNID EXCHANGE, which POSTs it to the MAS token endpoint
// and stores the account with the MAS access token as the Matrix
// token (MSC3861) + the MAS refresh token for renewal. The Matrix
// userId/deviceId come from /whoami — the MAS ID token carries no
// Matrix identity (claims: iss/sub/aud/iat/exp only), so nothing is
// parsed out of it. A password login (LOGIN) and a Sevyn ID login
// are the same account record with different authMethod values;
// LOGOUT forgets the account record either way, but deliberately
// KEEPS the device registry + crypto stores (see below) so the
// next sign-in reuses the same Matrix device instead of minting a
// fresh one whose empty crypto store cannot decrypt history.
// The MAS refresh token is renewed on demand
// (startup expiry check, sync auth-error, SEVYNID REFRESH) — there
// is no background timer in the daemon.
//
// P7 — durable crypto store: the Rust crypto (Olm identity +
// Megolm sessions) persists in IndexedDB, polyfilled in Node by
// node-indexeddb on a LevelDB directory at <DATA_DIR>/indexeddb
// (0700, same posture as account.json — no passphrase; a key on
// the same disk would add no real security). The identity no
// longer regenerates on restart or token refresh, so peers keep
// seeing the same verified device. The SYNC store stays
// in-memory (rooms/timeline rebuild from sync each start); only
// the CRYPTO store persists. (Was: in-memory crypto store,
// identity regenerated on every restart — fixed by P7.)
//
// Stable device + cross-signing (2026-12-25): P7 persisted the
// store per deviceId, but every Sevyn ID BEGIN minted a RANDOM
// deviceId, so each re-login after an update was a brand-new
// Matrix device with an empty store — old messages undecryptable
// ("Couldn't decrypt — key unavailable"), old stores orphaned in
// the IndexedDB, and Element X flagged SevynOS-sent messages
// "Encrypted by a device not verified by its owner" because no
// cross-signing / secret storage / key backup was ever set up.
// Now: <data>/devices.json (0600, atomic) remembers every crypto
// store + the last device; BEGIN reuses that deviceId (password
// LOGIN passes device_id the same way); LOGOUT keeps registry +
// stores; STATUS names orphan stores and CRYPTO IMPORT-ORPHANS
// exports their room keys (child process on a copied snapshot —
// the parent holds the LevelDB lock) into the current store;
// CRYPTO SETUP bootstraps cross-signing + secret storage + key
// backup (recovery key persisted 0600 on the same disk, same
// posture as account.json, and returned ONCE when newly created
// for the app to show the user); CRYPTO VERIFY-* drives own-device
// SAS verification so a verified device gossips the secrets.
// Cross-signing is NEVER auto-reset: if an identity exists but
// its private keys are unreachable (no/wrong recovery key), SETUP
// fails honestly instead of rotating the identity.

import * as sdk from "matrix-js-sdk";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash, createCipheriv, createDecipheriv } from "node:crypto";
import { ChromiumBridge, NullBridge } from "./bridge.mjs";
import { NativeMedia } from "./native-media.mjs";
import { rcsStatus, rcsProbe } from "./rcs.mjs";

const args = process.argv.slice(2);
function arg(name, dflt) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : dflt;
}
const DATA_DIR = arg("--data", "/data/comms");
const SOCK_PATH = arg("--socket", "/run/sevyn-comms.sock");
const HOMESERVER = arg("--homeserver", "https://matrix.sevynid.com");
const MOCK_MATRIX = arg("--mock-matrix", "");
// MAS (Matrix Authentication Service) — the Sevyn ID sign-in for
// comms (P3). The daemon performs the OIDC authorization-code flow
// against MAS as a public native client (PKCE S256, loopback
// redirect — the same shape as `sevyn id` against Zitadel, but a
// different issuer + client: MAS is the Matrix auth service, not
// the account IdP). The MAS access token IS the Matrix access token
// (MSC3861), so no password ever exists for a Sevyn ID account.
// The client was registered by dynamic client registration
// (RFC 7591, POST /oauth2/registration — the same path Element X
// uses against this MAS): client_id 01M9089QFDV4KM25X0K7EAJR07,
// public (token_endpoint_auth_method "none", no secret).
const MAS_ISSUER = arg("--mas-issuer", "https://mas.sevynid.com");
const MAS_CLIENT_ID = arg("--mas-client-id", "01M9089QFDV4KM25X0K7EAJR07");
const MAS_REDIRECT_URI = arg("--mas-redirect-uri", "http://127.0.0.1:8765/callback");
const MAS_HOMESERVER = arg("--mas-homeserver", "https://matrix.sevynid.com");
const BRIDGE_MODE = arg("--bridge", "null"); // "chromium" | "null"
// Native media path for RTC calls (MatrixRTC / LiveKit): "chromium"
// runs calls through the Chromium bridge (bridge.mjs + bridge.html);
// "native" runs them through @livekit/rtc-node + the system daemons
// (native-media.mjs — audiod mic/remote-audio, camd camera). The
// default stays chromium until the native path is proven on-device
// (see the cutover rule in DESIGN.md); switch live with the MEDIA
// verb. Legacy 1:1 SDP calls always use the bridge, either way.
let MEDIA_MODE = arg("--media", "chromium"); // "chromium" | "native"
const CHROME_BIN = arg("--chrome", "");
// Fake media (synthetic camera/mic) is the safe default — the check
// runs headless with no devices. Real hardware passes --fake-media 0
// (init does this whenever sevyn.mockcomms is NOT set), so the
// bridge uses the real camera/mic; a device without one still
// signals, receive-only (bridge.html degrades on getUserMedia fail).
const FAKE_MEDIA = arg("--fake-media", "1") !== "0";
const BRIDGE_PAGE = arg("--bridge-page", "");
const ACS_HOST = arg("--acs-host", "127.0.0.1");
const ACS_PORT = Number(arg("--acs-port", "5060"));
// MatrixRTC (P5): fallback livekit_service_url when the MSC4143
// transports endpoint fails (or the homeserver has no matrix_rtc
// block) — our own lk-jwt-service. Overridable for operators and
// for tests (point it at a mock lk-jwt-service).
const RTC_LIVEKIT_URL = arg(
  "--rtc-livekit-url",
  "https://matrix-rtc.sevynid.com/livekit/jwt",
);
const ACCOUNT_FILE = path.join(DATA_DIR, "account.json");
const CALLS_STATE_FILE = path.join(DATA_DIR, "calls-state.json");
const DEVICES_FILE = path.join(DATA_DIR, "devices.json");
const RECOVERY_KEY_FILE = path.join(DATA_DIR, "recovery-key.json");
// Hidden child mode (CRYPTO IMPORT-ORPHANS): export one orphan
// store's room keys from a copied snapshot of the IndexedDB and
// write them as JSON to fd 3 — the pipe back to the parent daemon
// ONLY. Stdout/stderr carry logs, never keys; the parent never
// logs the keys either. Args: --export-room-keys --data <snapshot
// parent dir> --user <userId> --device <deviceId> --prefix <prefix>
// --homeserver <url>. No token: opening the store needs none.
const EXPORT_MODE = args.includes("--export-room-keys");

function log(obj) {
  const line = `COMMS ${JSON.stringify(obj)}`;
  if (EXPORT_MODE) console.error(line);
  else console.log(line);
}

// Mirror one JSON line to the serial console (fire-and-forget):
// the daemon's log() goes to its own stdout, which the harness
// cannot see — the console is the only channel that survives the
// Terminal/app wedge during a call. Only call-lifecycle lines
// are mirrored (not every log line). Best-effort: /dev/console
// does not exist on the sandbox host (log file only there).
function mirrorConsole(obj) {
  void fs.appendFile("/dev/console", `COMMS ${JSON.stringify(obj)}\n`).catch(() => {});
}

function b64(n) {
  return Buffer.from(Array.from({ length: n }, () => Math.floor(Math.random() * 256)))
    .toString("base64")
    .replace(/[+/=]/g, "");
}

function now() {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Calls state — pinned favourites + blocked peers (persistent)
// ---------------------------------------------------------------------------
// Device-local (not account-scoped: one account record lives in
// this data dir, and blocking must already be in force when sync
// delivers the first invite after a restart, before any verb).
// Loaded once at startup (main) and lazily by the verbs; a corrupt
// or missing file reads as empty and is rewritten on next change.
const callsState = { pins: [], blocked: [] };
let callsStateLoaded = null; // Promise, loaded once per process
const rejectedBlockedCallIds = new Set(); // dedupe invite re-fires

function validUserId(userId) {
  return typeof userId === "string" && /^@[^\s:]+:[^\s]+$/.test(userId);
}

function loadCallsState() {
  if (!callsStateLoaded) {
    callsStateLoaded = (async () => {
      try {
        const raw = await fs.readFile(CALLS_STATE_FILE, "utf8");
        const data = JSON.parse(raw);
        for (const key of ["pins", "blocked"]) {
          const list = Array.isArray(data?.[key]) ? data[key] : [];
          callsState[key] = [...new Set(list.filter(validUserId))];
        }
      } catch {
        /* no state file yet (or unreadable): start empty */
      }
      return callsState;
    })();
  }
  return callsStateLoaded;
}

async function saveCallsState() {
  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${CALLS_STATE_FILE}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(callsState)}\n`, { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => {});
  await fs.rename(tmp, CALLS_STATE_FILE);
  await fs.chmod(CALLS_STATE_FILE, 0o600).catch(() => {});
}

function isBlocked(userId) {
  return !!userId && callsState.blocked.includes(userId);
}

// ---------------------------------------------------------------------------
// Stable device registry + recovery key (2026-12-25)
// ---------------------------------------------------------------------------
// <data>/devices.json remembers every crypto store this data dir
// has ever opened plus the last device used, so a re-login (after
// LOGOUT, after an OS update, after a dead refresh token) reuses
// the SAME Matrix device and its existing crypto store instead of
// minting a fresh device with an empty store. Shape:
//   { stores: [{userId, deviceId, homeserver, prefix, lastUsedAt}],
//     last:   {userId, deviceId, homeserver, prefix, lastUsedAt} }
// `last.userId` is null between a first-ever BEGIN (which mints
// and records the deviceId so a daemon restart mid-flow reuses
// it) and the EXCHANGE that learns who signed in. LOGOUT keeps
// this file and every store; only account.json is forgotten.
//
// Writes are atomic (tmp + rename, 0600) and serialised through a
// promise chain: startMatrix, EXCHANGE and LOGIN can all register
// a store, and a torn devices.json would lose the very mapping
// this file exists to keep. A corrupt/missing file reads as empty
// (the orphan scan still finds the stores on disk) and is
// rewritten on the next registration.
let registryChain = Promise.resolve();
function withRegistryLock(fn) {
  const run = registryChain.then(fn, fn);
  registryChain = run.catch(() => {});
  return run;
}

async function atomicWriteJson(file, obj) {
  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  await fs.writeFile(tmp, `${JSON.stringify(obj)}\n`, { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => {});
  await fs.rename(tmp, file);
  await fs.chmod(file, 0o600).catch(() => {});
}

function validStoreEntry(s) {
  return (
    s &&
    typeof s.deviceId === "string" &&
    s.deviceId.length > 0 &&
    typeof s.prefix === "string" &&
    s.prefix.length > 0
  );
}

async function loadDeviceRegistry() {
  try {
    const data = JSON.parse(await fs.readFile(DEVICES_FILE, "utf8"));
    return {
      stores: (Array.isArray(data?.stores) ? data.stores : []).filter(validStoreEntry),
      last: validStoreEntry(data?.last) ? data.last : null,
    };
  } catch {
    return { stores: [], last: null };
  }
}

// Record (or refresh) one crypto store and make it the last
// device. Upserts by prefix — a prefix is one IndexedDB database,
// hence one (user, device) identity.
async function registerCryptoStore({ userId, deviceId, homeserver, prefix }) {
  if (!deviceId || !prefix) return null;
  return withRegistryLock(async () => {
    const reg = await loadDeviceRegistry();
    const entry = {
      userId: userId || null,
      deviceId,
      homeserver: homeserver || null,
      prefix,
      lastUsedAt: now(),
    };
    const i = reg.stores.findIndex((s) => s.prefix === prefix);
    if (i >= 0) reg.stores[i] = entry;
    else reg.stores.push(entry);
    reg.last = entry;
    await atomicWriteJson(DEVICES_FILE, reg);
    return entry;
  });
}

// Record a freshly minted deviceId as `last` before any login has
// claimed it (first-ever Sevyn ID BEGIN). Not added to `stores`:
// no crypto store exists for it yet, so it must not claim the
// legacy prefix against a later different user.
async function rememberPendingDevice(deviceId, homeserver) {
  return withRegistryLock(async () => {
    const reg = await loadDeviceRegistry();
    if (reg.last?.deviceId === deviceId) return reg.last;
    reg.last = {
      userId: null,
      deviceId,
      homeserver: homeserver || null,
      prefix: `sevyn-comms-${deviceId}`,
      lastUsedAt: now(),
    };
    await atomicWriteJson(DEVICES_FILE, reg);
    return reg.last;
  });
}

function legacyCryptoPrefix(deviceId) {
  return `sevyn-comms-${deviceId}`;
}

// Which IndexedDB prefix a (user, device) opens:
//   1. the store already registered for that pair — always;
//   2. else the legacy sevyn-comms-<deviceId> name every pre-
//      registry login used, unless another user has claimed it
//      (the wasm store holds ONE identity and throws on a user
//      mismatch, so reusing another user's store would brick the
//      login);
//   3. else a user-namespaced name that cannot collide.
function chooseCryptoPrefix(reg, userId, deviceId) {
  const existing = reg.stores.find((s) => s.userId === userId && s.deviceId === deviceId);
  if (existing) return existing.prefix;
  const legacy = legacyCryptoPrefix(deviceId);
  const claimedByOther = reg.stores.some(
    (s) => s.prefix === legacy && s.userId && s.userId !== userId,
  );
  if (!claimedByOther) return legacy;
  const tag = createHash("sha256").update(userId).digest("hex").slice(0, 12);
  return `sevyn-comms-${tag}-${deviceId}`;
}

// Split a store prefix back into its deviceId (for orphan
// reporting / export). Namespaced names carry a 12-hex user tag;
// legacy names are just the deviceId (which may itself contain
// dashes on some servers, hence: strip only the known shapes).
function deviceIdFromPrefix(prefix) {
  const ns = /^sevyn-comms-[0-9a-f]{12}-(.+)$/.exec(prefix || "");
  if (ns) return ns[1];
  const legacy = /^sevyn-comms-(.+)$/.exec(prefix || "");
  return legacy ? legacy[1] : null;
}

// The secret-storage recovery key, cached in memory and persisted
// at <data>/recovery-key.json (0600, {keyId, encoded, userId}).
// Same-disk posture, documented like account.json: the crypto
// store and the account token already live unencrypted in this
// 0700 data dir, so a key file beside them adds no new exposure
// class — and without it, every daemon restart would need the
// user to re-type the recovery key before cross-signing/backup
// could heal. CRYPTO SETUP still returns a newly created key ONCE
// so the app can show it for safekeeping off-device. The key is
// never logged.
let cachedSecretStorageKey = null; // { keyId, key: Uint8Array, userId }

async function loadPersistedRecoveryKey() {
  try {
    const data = JSON.parse(await fs.readFile(RECOVERY_KEY_FILE, "utf8"));
    if (typeof data?.keyId === "string" && typeof data?.encoded === "string") {
      return data;
    }
  } catch {
    /* none stored yet */
  }
  return null;
}

async function persistRecoveryKey(keyId, encoded, userId) {
  await atomicWriteJson(RECOVERY_KEY_FILE, { keyId, encoded, userId: userId || null });
}

// matrix-js-sdk 45 does not export decode/encodeRecoveryKey from
// the package root (verified); they live in the crypto-api
// subpath, which the package's file layout exposes. Loaded lazily
// so a future SDK reshuffle fails only the recovery-key paths,
// honestly, not the whole daemon.
let recoveryKeyCodec = null;
async function getRecoveryKeyCodec() {
  if (!recoveryKeyCodec) {
    recoveryKeyCodec = await import("matrix-js-sdk/lib/crypto-api/recovery-key.js");
  }
  return recoveryKeyCodec;
}

// cryptoCallbacks for createClient: hand the SDK the cached /
// persisted secret-storage key when it asks for that key id, and
// cache+persist any newly created one. Returning null when we do
// not hold the requested key is the honest answer — the SDK then
// fails the operation that needed secret storage instead of
// proceeding with a wrong key.
const cryptoCallbacks = {
  getSecretStorageKey: async ({ keys }) => {
    const want = Object.keys(keys || {});
    if (cachedSecretStorageKey && want.includes(cachedSecretStorageKey.keyId)) {
      return [cachedSecretStorageKey.keyId, cachedSecretStorageKey.key];
    }
    const persisted = await loadPersistedRecoveryKey();
    if (persisted && want.includes(persisted.keyId)) {
      // A key persisted for a different user must not unlock (or
      // be offered to) this session.
      if (persisted.userId && account?.userId && persisted.userId !== account.userId) {
        return null;
      }
      try {
        const { decodeRecoveryKey } = await getRecoveryKeyCodec();
        const key = decodeRecoveryKey(persisted.encoded);
        cachedSecretStorageKey = {
          keyId: persisted.keyId,
          key,
          userId: persisted.userId || account?.userId || null,
        };
        return [persisted.keyId, key];
      } catch (e) {
        log({ kind: "recovery-key-decode-failed", error: String(e?.message || e) });
        return null;
      }
    }
    return null;
  },
  cacheSecretStorageKey: (keyId, _keyInfo, key) => {
    cachedSecretStorageKey = { keyId, key, userId: account?.userId || null };
    void (async () => {
      try {
        const { encodeRecoveryKey } = await getRecoveryKeyCodec();
        const encoded = encodeRecoveryKey(key);
        if (encoded) await persistRecoveryKey(keyId, encoded, account?.userId);
      } catch (e) {
        log({ kind: "recovery-key-persist-failed", error: String(e?.message || e) });
      }
    })();
  },
};

// ---------------------------------------------------------------------------
// Sevyn ID sign-in via MAS (P3)
// ---------------------------------------------------------------------------
// The pending login lives in memory only (the daemon is the only
// consumer — unlike `sevyn id`, whose C verbs are separate processes
// and need the /data/sevynid-pending file). A daemon restart between
// BEGIN and EXCHANGE loses it; the exchange then fails with "no
// pending login" and the user restarts the flow — fail-closed, the
// same recovery as an expired pending record.
let sevynidPending = null; // { verifier, state, deviceId, createdAt }
const SEVYNID_PENDING_TTL_MS = 10 * 60 * 1000;

function b64u(buf) {
  return Buffer.from(buf).toString("base64url");
}

function pkcePair() {
  const verifier = b64u(randomBytes(32)); // 43 chars
  const challenge = b64u(createHash("sha256").update(verifier, "ascii").digest());
  return { verifier, challenge };
}

// MAS endpoints, from discovery (mas.sevynid.com). The issuer has
// no trailing slash; the authorize/token paths are the MAS
// standard ones (not Zitadel's /oauth/v2/*). A mock MAS in the
// harness serves the same paths on plain HTTP.
function masEndpoint(path) {
  const base = MAS_ISSUER.replace(/\/+$/, "");
  return `${base}${path}`;
}

async function masTokenPost(params) {
  const body = new URLSearchParams(params);
  const res = await fetch(masEndpoint("/oauth2/token"), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) {
    throw new Error(
      `MAS token endpoint ${res.status}: ${data?.error || text.slice(0, 120) || "token request failed"}`,
    );
  }
  if (!data || typeof data.access_token !== "string" || !data.access_token) {
    throw new Error("MAS token endpoint returned no access token");
  }
  return data;
}

// The Sevyn ID email for display, derived from the Matrix userId:
// @<handle>:sevynid.com -> <handle>@sevynid.com (the email-first
// mapping — the handle is canonical, the email is user-facing).
function sevynIdHandleFromUserId(userId) {
  const m = /^@([^:]+):sevynid\.com$/.exec(userId || "");
  return m ? `${m[1]}@sevynid.com` : null;
}

// A Matrix device ID is 10 random alphanumeric chars (the shape
// Element X uses, e.g. `4WFJbvqIOM`) — generated by the client,
// never by the server.
const DEVICE_ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
function randomDeviceId() {
  return Array.from(randomBytes(10), (b) => DEVICE_ID_ALPHABET[b % 62]).join("");
}

async function sevynidBegin() {
  const { verifier, challenge } = pkcePair();
  const state = b64u(randomBytes(16));
  // Stable device (2026-12-25): reuse the last device this data
  // dir signed in with (registry, else the saved account) instead
  // of minting a random one — a fresh deviceId means a fresh
  // empty crypto store, undecryptable history, and another
  // unverified device in Element X. Only mint when none is known,
  // and record the mint so a restart between BEGIN and EXCHANGE
  // still reuses it. MAS binds the token to the requested device,
  // so the same deviceId survives logout / update / re-sign-in.
  const reg = await loadDeviceRegistry();
  const saved = await readAccountFile();
  let deviceId = reg.last?.deviceId || saved?.deviceId || null;
  if (!deviceId) {
    deviceId = randomDeviceId();
    await rememberPendingDevice(deviceId, MOCK_MATRIX || MAS_HOMESERVER);
  }
  sevynidPending = { verifier, state, deviceId, createdAt: Date.now() };
  // Scope (MSC2967): the token must carry the Matrix C-S API
  // scope, not just `openid` — Synapse introspects the token and
  // refuses the C-S API without it, so /whoami fails with 401
  // "Token doesn't grant access to the Matrix C-S API" and the
  // exchange fails even though MAS issued the token (the
  // on-device "code was rejected" failure, 2026-12-04). The
  // device scope is requested by the CLIENT: the client generates
  // a device ID and asks for
  // `urn:matrix:org.matrix.msc2967.client:device:<id>`; MAS binds
  // the token to that device. Without a device scope MAS allocates
  // no device, /whoami returns 200 with device_id:null, and the
  // exchange throws "MAS login succeeded but the homeserver gave
  // no identity" — the second on-device "code was rejected"
  // failure, 2026-12-04 (MAS compat_sessions had 0 rows ever).
  // `offline_access` is requested so MAS issues a refresh token:
  // without it the token response carries no refresh_token, the
  // account is saved with masRefreshToken null, and every refresh
  // path fails — the 2026-12-05 incident (sync died 401
  // M_UNKNOWN_TOKEN, "Unable to refresh token - no refresh token
  // or OAuth2 client config", and only a re-sign-in could restore
  // the session). The SevynOS client is allowed the scope — the
  // live MAS authorize endpoint accepted it and created a grant
  // (2026-12-05 probe) — so no MAS config change is needed.
  const authorizeUrl =
    `${masEndpoint("/authorize")}?` +
    new URLSearchParams({
      client_id: MAS_CLIENT_ID,
      response_type: "code",
      scope:
        "openid offline_access urn:matrix:org.matrix.msc2967.client:api:* " +
        `urn:matrix:org.matrix.msc2967.client:device:${deviceId}`,
      redirect_uri: MAS_REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    }).toString();
  log({ kind: "sevynid-begin", client: MAS_CLIENT_ID, device: deviceId });
  return {
    ok: true,
    authorizeUrl,
    authorize_url: authorizeUrl,
    redirectUri: MAS_REDIRECT_URI,
    state,
    deviceId,
  };
}

async function sevynidExchange(code, state) {
  if (!code || !state) throw new Error("usage: SEVYNID EXCHANGE <code> <state>");
  const pend = sevynidPending;
  if (!pend) throw new Error("no pending Sevyn ID login (run SEVYNID BEGIN first)");
  if (Date.now() - pend.createdAt > SEVYNID_PENDING_TTL_MS) {
    sevynidPending = null;
    throw new Error("pending Sevyn ID login expired (run SEVYNID BEGIN again)");
  }
  // State mismatch fails closed and deletes the pending record —
  // the code is single-use, so retrying it is never the recovery.
  if (state !== pend.state) {
    sevynidPending = null;
    throw new Error("state mismatch — restart the flow (run SEVYNID BEGIN again)");
  }
  sevynidPending = null;
  const tokens = await masTokenPost({
    grant_type: "authorization_code",
    code,
    redirect_uri: MAS_REDIRECT_URI,
    client_id: MAS_CLIENT_ID,
    code_verifier: pend.verifier,
  });
  const homeserver = MOCK_MATRIX || MAS_HOMESERVER;
  // whoami() is the source of truth for the Matrix identity: the
  // MAS ID token carries no Matrix userId/deviceId. A temporary
  // client (no deviceId yet) makes the call; the real client is
  // built from the whoami answer below.
  const tmp = sdk.createClient({ baseUrl: homeserver, accessToken: tokens.access_token });
  const who = await tmp.whoami();
  if (!who?.user_id || !who?.device_id) {
    throw new Error("MAS login succeeded but the homeserver gave no identity");
  }
  // Crypto store for this (user, device): the registered store if
  // one exists, else the legacy per-device name unless another
  // user claimed it (see chooseCryptoPrefix). Saved on the
  // account so restarts open the same store even if the registry
  // is lost, and registered so the next BEGIN reuses this device.
  const reg = await loadDeviceRegistry();
  const cryptoPrefix = chooseCryptoPrefix(reg, who.user_id, who.device_id);
  const acc = {
    homeserver,
    userId: who.user_id,
    deviceId: who.device_id,
    cryptoPrefix,
    accessToken: tokens.access_token,
    authMethod: "sevynid",
    masIssuer: MAS_ISSUER,
    masClientId: MAS_CLIENT_ID,
    masRefreshToken: tokens.refresh_token || null,
    masExpiresAt:
      typeof tokens.expires_in === "number"
        ? Math.floor(Date.now() / 1000) + tokens.expires_in - 60
        : 0,
  };
  await saveAccount(acc);
  await registerCryptoStore({
    userId: acc.userId,
    deviceId: acc.deviceId,
    homeserver,
    prefix: cryptoPrefix,
  });
  await startMatrix(acc);
  log({ kind: "sevynid-login", user: acc.userId, homeserver, device: acc.deviceId });
  return {
    ok: true,
    userId: acc.userId,
    deviceId: acc.deviceId,
    homeserver: acc.homeserver,
    sevynIdHandle: sevynIdHandleFromUserId(acc.userId),
  };
}

// Renew the MAS access token (refresh_token grant) and rewrite the
// account. Throws on a rejected refresh token — the caller treats
// that as signed-out (the refresh token is dead; the user
// re-signs in from the app), never as a retryable error.
async function refreshMasToken(acc) {
  if (!acc || acc.authMethod !== "sevynid" || !acc.masRefreshToken) {
    throw new Error("no Sevyn ID session to refresh");
  }
  const tokens = await masTokenPost({
    grant_type: "refresh_token",
    refresh_token: acc.masRefreshToken,
    client_id: acc.masClientId || MAS_CLIENT_ID,
  });
  acc.accessToken = tokens.access_token;
  if (tokens.refresh_token) acc.masRefreshToken = tokens.refresh_token;
  acc.masExpiresAt =
    typeof tokens.expires_in === "number"
      ? Math.floor(Date.now() / 1000) + tokens.expires_in - 60
      : 0;
  await saveAccount(acc);
  log({ kind: "sevynid-refresh", user: acc.userId });
  return acc;
}

function masTokenExpired(acc) {
  if (!acc || acc.authMethod !== "sevynid") return false;
  if (!acc.masExpiresAt) return false; // no expiry known — use it
  return Math.floor(Date.now() / 1000) >= acc.masExpiresAt;
}

// ---------------------------------------------------------------------------
// Matrix client lifecycle
// ---------------------------------------------------------------------------
let client = null;
let account = null; // { homeserver, userId, deviceId, accessToken, ... }
let starting = false;
// P7: the node-indexeddb polyfill is loaded once per process (its
// LevelDB path is fixed to <cwd>/indexeddb at module load, and a
// second loadCache() would clobber unflushed writes). A
// token-refresh restart reuses the loaded polyfill.
let cryptoStoreReady = false;

// Read account.json without touching the live `account` global
// (SEVYNID BEGIN consults it for the last deviceId while logged
// out; clobbering the global there would fake a session).
async function readAccountFile() {
  try {
    return JSON.parse(await fs.readFile(ACCOUNT_FILE, "utf8"));
  } catch {
    return null;
  }
}

async function loadAccount() {
  account = await readAccountFile();
  return account;
}

// Atomic (tmp + rename, 0600): a crash mid-write must not leave a
// torn account.json that signs the user out on next boot.
async function saveAccount(acc) {
  await atomicWriteJson(ACCOUNT_FILE, acc);
}

// Load the node-indexeddb polyfill once per process (see the P7
// note in startMatrix). Extracted so orphan-store detection can
// enumerate IndexedDB databases before any login in this process.
async function ensureCryptoStorePolyfill() {
  if (cryptoStoreReady) return;
  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  const storeDir = path.join(DATA_DIR, "indexeddb");
  await fs.mkdir(storeDir, { recursive: true, mode: 0o700 });
  await fs.chmod(storeDir, 0o700).catch(() => {});
  process.chdir(DATA_DIR);
  const { default: dbManager } = await import("node-indexeddb/dbManager");
  await dbManager.loadCache();
  await import("node-indexeddb/auto");
  cryptoStoreReady = true;
}

async function startMatrix(acc) {
  if (client) return client;
  starting = true;
  // Crypto store prefix: the account's saved prefix, else chosen
  // from the registry (pre-registry account.json files have none;
  // chooseCryptoPrefix then lands on the legacy per-device name
  // those logins actually used). Persist + register so every
  // later start, BEGIN and orphan scan agree on the mapping.
  if (!acc.cryptoPrefix) {
    const reg = await loadDeviceRegistry();
    acc.cryptoPrefix = chooseCryptoPrefix(reg, acc.userId, acc.deviceId);
    await saveAccount(acc).catch(() => {});
  }
  await registerCryptoStore({
    userId: acc.userId,
    deviceId: acc.deviceId,
    homeserver: acc.homeserver,
    prefix: acc.cryptoPrefix,
  }).catch((e) =>
    log({ kind: "device-registry-failed", error: String(e?.message || e) }),
  );
  const c = sdk.createClient({
    baseUrl: acc.homeserver,
    userId: acc.userId,
    deviceId: acc.deviceId,
    accessToken: acc.accessToken,
    // Secret-storage key supply (cross-signing private keys, key
    // backup decryption key): cached/persisted recovery key, see
    // cryptoCallbacks above. Without this the SDK can never read
    // SSSS, so a verified identity could never heal this device.
    cryptoCallbacks,
    // Sevyn ID sessions self-heal through the SDK: on a 401
    // (M_UNKNOWN_TOKEN) the SDK refreshes the MAS access token
    // with the stored refresh token and retries the request, and
    // onTokenRefresh persists the rotation so a restart resumes
    // with the new tokens. Without these three the SDK logs
    // "Unable to refresh token - no refresh token or OAuth2 client
    // config" and returns Logout on every expiry (2026-12-05),
    // leaving only commsd's own error path to recover. Raw
    // password logins have no refresh token — omit the three, and
    // the SDK never attempts a refresh (same as today).
    ...(acc.authMethod === "sevynid" && acc.masRefreshToken
      ? {
          refreshToken: acc.masRefreshToken,
          oauthClientId: acc.masClientId || MAS_CLIENT_ID,
          onTokenRefresh: (newTokens) => {
            // Fire-and-forget: the SDK already holds the new
            // tokens in memory; this only makes the rotation
            // survive a restart. Never log the tokens themselves.
            void (async () => {
              try {
                acc.accessToken = newTokens.accessToken;
                if (newTokens.refreshToken) acc.masRefreshToken = newTokens.refreshToken;
                if (newTokens.expiry instanceof Date) {
                  acc.masExpiresAt = Math.floor(newTokens.expiry.getTime() / 1000) - 60;
                }
                await saveAccount(acc);
                log({ kind: "sevynid-sdk-refresh", user: acc.userId });
              } catch (e) {
                log({
                  kind: "sevynid-sdk-refresh-persist-failed",
                  error: String(e?.message || e),
                });
              }
            })();
          },
        }
      : {}),
    store: new sdk.MemoryStore(),
  });
  // P7 — durable crypto store. The SDK's Rust crypto persists its
  // Olm identity + Megolm sessions in IndexedDB, which does not
  // exist in Node, so polyfill it with node-indexeddb (LevelDB at
  // <cwd>/indexeddb, hardcoded at module load): chdir into the
  // 0700 DATA_DIR first, then dynamically import the polyfill — a
  // static import would run before the chdir and capture the wrong
  // cwd — and load its cache before initRustCrypto opens the
  // store. The chdir is safe: no relative-path usage anywhere in
  // commsd.mjs, bridge.mjs or rcs.mjs (everything is absolute via
  // DATA_DIR/SOCK_PATH/etc., and ESM imports resolve relative to
  // the module file, not cwd). Writes are durable on transaction
  // commit (proven: identical identity keys across separate
  // processes with no explicit flush), so no flush is needed.
  // The store is scoped per (user, device): the wasm store holds
  // ONE identity and initFromStore throws when the stored account
  // doesn't match ("the account in the store doesn't match the
  // account in the constructor"). The deviceId itself is now
  // stable across re-logins (registry, above), so this prefix
  // normally reopens the same store with the same identity; a
  // genuinely different device/user gets its own database and the
  // old one becomes a named orphan (STATUS crypto.orphanStores,
  // CRYPTO IMPORT-ORPHANS) — never deleted.
  await ensureCryptoStorePolyfill();
  await c.initRustCrypto({
    useIndexedDB: true,
    cryptoDatabasePrefix: acc.cryptoPrefix,
  });
  // Incoming verification requests (another own device asking to
  // verify this one, or vice versa) are tracked for the CRYPTO
  // VERIFY-* verbs. String literal: matrix-js-sdk 45 does not
  // export the CryptoEvent enum from the package root.
  c.on("crypto.verificationRequestReceived", (req) => trackVerificationRequest(req));
  c.on(sdk.RoomEvent.Timeline, (ev, room) => onTimeline(ev, room));
  // MatrixRTC membership (P5): a peer's msc3401 membership state
  // event rings us / connects us / ends the call. The client
  // re-emits RoomState events (sync.js reEmits them off the room),
  // so this fires for initial-sync state and for deltas alike.
  c.on(sdk.RoomStateEvent.Events, (ev) => onRtcMembership(ev));
  // Calls in encrypted rooms: an m.call.* sent into an encrypted
  // room arrives as ciphertext at Timeline time (getType() is
  // m.room.encrypted, so onTimeline ignores it); when the SDK
  // finishes decrypting it, Event.decrypted fires with the real
  // type and content. Route those through the same handler —
  // without this, calls in encrypted DMs (the matrix.org default)
  // would never ring. (Messages don't need this: they are resolved
  // lazily at MESSAGES time, after decryption has completed.)
  c.on(sdk.ClientEvent.Sync, (state, _prev, data) => {
    if (state === sdk.SyncState.Prepared || state === sdk.SyncState.Syncing) {
      // A good sync clears the one-refresh-per-episode guard, so a
      // later expiry can refresh again instead of being stuck.
      refreshAfterSyncErrorTried = false;
    }
    if (state === sdk.SyncState.Prepared) {
      // Best-effort crypto heal once per client start: enable the
      // key backup if one exists and cross-sign this device if
      // the identity is ready and the recovery key is on disk.
      // Guarded inside; failures log kind only, never keys.
      void maybeAutoCrypto(c, acc);
    }
    if (state === sdk.SyncState.Error) {
      log({
        kind: "sync-error",
        error: String(data?.error?.message || data?.error || "sync error"),
      });
      // An expired MAS access token surfaces as a sync auth error
      // (M_UNKNOWN_TOKEN / 401). Refresh once and restart the
      // client with the new token — the refresh token is the
      // session, and a dead refresh token signs the user out
      // (refreshMasToken throws; the client stays stopped and the
      // app shows signed-out on its next Refresh).
      void maybeRefreshAfterSyncError(data);
    }
  });
  c.on(sdk.MatrixEventEvent.Decrypted, (ev) => {
    const room = ev.getRoomId() ? c.getRoom(ev.getRoomId()) : null;
    if (room) onTimeline(ev, room);
  });
  autoCryptoDone = false;
  await c.startClient({ initialSyncLimit: 20 });
  client = c;
  account = acc;
  starting = false;
  log({
    kind: "started",
    user: acc.userId,
    homeserver: acc.homeserver,
    device: acc.deviceId,
    cryptoPrefix: acc.cryptoPrefix,
  });
  return c;
}

async function stopMatrix() {
  if (client) {
    try {
      await client.stopClient();
    } catch {
      /* already stopped */
    }
    client = null;
  }
  // Verification requests belong to the stopped client; a restart
  // re-learns any still-pending ones from sync / to-device.
  verificationRequests.clear();
  autoCryptoDone = false;
}

// P7 — the own device Ed25519 fingerprint (PUBLIC key, base64 —
// the same value Element X shows under Settings → Security →
// Devices, so Kevon can compare). Never any private key material.
async function ownDeviceEd25519() {
  try {
    if (!client) return null;
    const crypto = client.getCrypto();
    if (!crypto) return null;
    const keys = await crypto.getOwnDeviceKeys();
    return keys?.ed25519 || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Crypto: orphan stores, cross-signing, secret storage, backup,
// verification (2026-12-25)
// ---------------------------------------------------------------------------
// Orphan = a sevyn-comms-* crypto store on this disk that is not
// the current session's store. Pre-registry logins minted a new
// device (hence a new store) on every re-sign-in, so a used box
// can hold several; their Megolm sessions are the only copy of
// some room keys. Orphans are NEVER deleted here — IMPORT copies
// keys out, the store stays for a later retry / audit.
async function listCryptoStorePrefixes() {
  const prefixes = new Map(); // prefix -> knownUser | null
  const reg = await loadDeviceRegistry();
  for (const s of reg.stores) prefixes.set(s.prefix, s.userId || null);
  // Scan the actual IndexedDB databases: the Rust store opens
  // "<prefix>::matrix-sdk-crypto" (+ "-meta"). This finds
  // pre-registry orphans the registry never knew about.
  try {
    await ensureCryptoStorePolyfill();
    if (typeof globalThis.indexedDB?.databases === "function") {
      const dbs = await globalThis.indexedDB.databases();
      for (const db of dbs || []) {
        const m = /^(sevyn-comms-.+)::matrix-sdk-crypto(?:-meta)?$/.exec(db?.name || "");
        if (m && !prefixes.has(m[1])) prefixes.set(m[1], null);
      }
    }
  } catch (e) {
    log({ kind: "orphan-scan-failed", error: String(e?.message || e) });
  }
  return prefixes;
}

function currentCryptoPrefix() {
  if (!account?.deviceId) return null;
  return account.cryptoPrefix || legacyCryptoPrefix(account.deviceId);
}

async function orphanStores() {
  // "Current" is the live session's store; while logged out it is
  // the remembered last device's store — that one is not orphaned,
  // it is exactly what the next sign-in will reopen.
  let current = currentCryptoPrefix();
  if (!current) {
    const reg = await loadDeviceRegistry();
    current = reg.last?.prefix || null;
  }
  const prefixes = await listCryptoStorePrefixes();
  const orphans = [];
  for (const [prefix, knownUser] of prefixes) {
    if (prefix === current) continue;
    orphans.push({ deviceId: deviceIdFromPrefix(prefix), prefix, knownUser });
  }
  orphans.sort((a, b) => a.prefix.localeCompare(b.prefix));
  return orphans;
}

// Export one orphan store's room keys via a child process of this
// same file (--export-room-keys) on a COPY of the IndexedDB.
// Why a copy: the parent holds the LevelDB lock for its whole
// life (node-indexeddb), so a child opening the live directory
// fails; and a second MatrixClient in-process is what the SDK
// explicitly warns corrupts the store. A file copy is a snapshot
// — LevelDB recovery tolerates a torn log tail, and a compaction
// race that makes the copy unopenable is retried once with a
// fresh copy. The copy is deleted afterwards; the original
// orphan store is never touched. Keys travel child -> parent on
// fd 3 only and are never logged.
async function exportOrphanRoomKeys(orphan) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const snapshot = await fs.mkdtemp(path.join(DATA_DIR, ".export-"));
    try {
      await fs.chmod(snapshot, 0o700).catch(() => {});
      await fs.cp(path.join(DATA_DIR, "indexeddb"), path.join(snapshot, "indexeddb"), {
        recursive: true,
      });
      return await runExportChild(snapshot, orphan);
    } catch (e) {
      lastError = e;
      const msg = String(e?.message || e);
      if (!/lock|corrupt|io error|level_|manifest/i.test(msg)) throw e;
      log({ kind: "orphan-export-retry", prefix: orphan.prefix });
    } finally {
      await fs.rm(snapshot, { recursive: true, force: true }).catch(() => {});
    }
  }
  throw lastError || new Error("orphan export failed");
}

function runExportChild(snapshotDir, orphan) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        "--export-room-keys",
        "--data",
        snapshotDir,
        "--user",
        orphan.knownUser || account.userId,
        "--device",
        orphan.deviceId || "",
        "--prefix",
        orphan.prefix,
        "--homeserver",
        account.homeserver,
      ],
      { stdio: ["ignore", "pipe", "pipe", "pipe"] },
    );
    let keysJson = "";
    let stderrTail = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("orphan export timed out"));
    }, 60000);
    child.stdio[3].on("data", (d) => {
      keysJson += d.toString("utf8");
      if (keysJson.length > 64 * 1024 * 1024) {
        child.kill("SIGKILL");
        reject(new Error("orphan export too large"));
      }
    });
    child.stdout.on("data", () => {}); // SDK logs; never keys
    child.stderr.on("data", (d) => {
      stderrTail = (stderrTail + d.toString("utf8")).slice(-2000);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let parsed = null;
      try {
        parsed = JSON.parse(keysJson);
      } catch {
        /* fall through to the error below */
      }
      if (parsed?.ok && Array.isArray(parsed.keys)) return resolve(parsed.keys);
      const detail =
        parsed?.error ||
        stderrTail.trim().split("\n").pop() ||
        `export child exited ${code}`;
      reject(new Error(detail));
    });
  });
}

// CRYPTO IMPORT-ORPHANS: export every orphan store's room keys
// and import them into the current store. A store known to belong
// to a different user is skipped (their keys are not ours to
// import); an unknown-owner store is tried as the current user
// and reported honestly if the store rejects that identity.
// Per-store results always come back, success or failure.
async function cryptoImportOrphans() {
  if (!client) throw new Error("not logged in");
  const crypto = client.getCrypto();
  if (!crypto) throw new Error("crypto not initialised");
  const orphans = await orphanStores();
  const results = [];
  let importedTotal = 0;
  for (const orphan of orphans) {
    if (orphan.knownUser && orphan.knownUser !== account.userId) {
      results.push({
        ...orphan,
        ok: false,
        skipped: true,
        error: "store belongs to a different user; not importing",
      });
      continue;
    }
    try {
      const keys = await exportOrphanRoomKeys(orphan);
      if (keys.length > 0) await crypto.importRoomKeys(keys);
      importedTotal += keys.length;
      results.push({ ...orphan, ok: true, exported: keys.length, imported: keys.length });
      log({
        kind: "orphan-imported",
        prefix: orphan.prefix,
        device: orphan.deviceId,
        keys: keys.length,
      });
    } catch (e) {
      results.push({ ...orphan, ok: false, error: String(e?.message || e) });
      log({
        kind: "orphan-import-failed",
        prefix: orphan.prefix,
        error: String(e?.message || e),
      });
    }
  }
  const failed = results.filter((r) => !r.ok && !r.skipped).length;
  return {
    ok: failed === 0,
    ...(failed > 0 ? { error: `${failed} orphan store(s) could not be imported` } : {}),
    importedTotal,
    results,
  };
}

// Guarded SDK probe for CRYPTO STATUS: one failing call (backup
// endpoint down, identity not yet queried) must not blank the
// whole status — the field reads null/false and `errors` names it.
async function probe(errors, field, fn, fallback) {
  try {
    return await fn();
  } catch (e) {
    errors[field] = String(e?.message || e);
    return fallback;
  }
}

async function cryptoStatus() {
  const orphans = await orphanStores();
  const persisted = await loadPersistedRecoveryKey();
  const base = {
    loggedIn: !!client,
    userId: account?.userId || null,
    deviceId: account?.deviceId || null,
    cryptoPrefix: currentCryptoPrefix(),
    crossSigningReady: false,
    secretStorageReady: false,
    defaultKeyId: null,
    backupVersion: null,
    backupTrusted: false,
    ownDeviceVerified: false,
    ownDeviceSignedByOwner: false,
    recoveryKeyStored: !!(
      persisted &&
      (!persisted.userId || !account?.userId || persisted.userId === account.userId)
    ),
    orphanStores: orphans,
    errors: {},
  };
  if (!client) return base;
  const crypto = client.getCrypto();
  if (!crypto) {
    base.errors.crypto = "crypto not initialised";
    return base;
  }
  const errors = base.errors;
  base.crossSigningReady = await probe(
    errors,
    "crossSigningReady",
    () => crypto.isCrossSigningReady(),
    false,
  );
  const ssStatus = await probe(
    errors,
    "secretStorage",
    () => crypto.getSecretStorageStatus(),
    null,
  );
  if (ssStatus) {
    base.secretStorageReady = ssStatus.ready === true;
    base.defaultKeyId = ssStatus.defaultKeyId || null;
  }
  const csStatus = await probe(
    errors,
    "crossSigning",
    () => crypto.getCrossSigningStatus(),
    null,
  );
  if (csStatus) base.crossSigning = csStatus;
  const backupInfo = await probe(
    errors,
    "keyBackup",
    () => crypto.getKeyBackupInfo(),
    null,
  );
  const activeVersion = await probe(
    errors,
    "activeBackupVersion",
    () => crypto.getActiveSessionBackupVersion(),
    null,
  );
  base.backupVersion = activeVersion || backupInfo?.version || null;
  if (backupInfo) {
    const trust = await probe(
      errors,
      "backupTrusted",
      () => crypto.isKeyBackupTrusted(backupInfo),
      null,
    );
    base.backupTrusted = trust?.trusted === true;
    base.backupMatchesDecryptionKey = trust?.matchesDecryptionKey === true;
  }
  const own = await probe(
    errors,
    "ownDevice",
    () => crypto.getDeviceVerificationStatus(account.userId, account.deviceId),
    null,
  );
  if (own) {
    base.ownDeviceSignedByOwner = own.signedByOwner === true;
    base.ownDeviceVerified =
      own.crossSigningVerified === true || own.signedByOwner === true;
  }
  return base;
}

// UIA callback for cross-signing upload: try with no auth first
// (servers that don't gate device_signing/upload, and MAS
// sessions whose token already proves the user, accept it). A
// UIA challenge (401 + flows — MAS answers m.oauth) is captured
// and rethrown as a typed error so SETUP can report needsUia
// with the flows instead of a bare failure. Nothing is reset or
// created in secret storage on that path (see the preflight).
function uiaTryNullCallback(captured) {
  return async (makeRequest) => {
    try {
      return await makeRequest(null);
    } catch (e) {
      const flows = e?.data?.flows || e?.flows || null;
      if (flows || e?.httpStatus === 401 || e?.statusCode === 401) {
        captured.flows = flows;
        const err = new Error(
          "homeserver requires interactive auth (UIA) to upload cross-signing keys",
        );
        err.needsUia = true;
        err.flows = flows;
        throw err;
      }
      throw e;
    }
  };
}

// Preflight: will device_signing/upload demand UIA? An empty
// upload changes nothing (all fields optional) but a UIA-gated
// server answers 401 + flows before validating the body. Probing
// first matters because bootstrapCrossSigning creates the new
// private keys LOCALLY before uploading — a UIA failure after
// that leaves unpublished keys the SDK will not re-upload on a
// retry. Probe first, fail clean, create nothing.
async function probeDeviceSigningUia() {
  try {
    const res = await fetch(
      `${account.homeserver.replace(/\/+$/, "")}/_matrix/client/v3/keys/device_signing/upload`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${account.accessToken}`,
        },
        body: "{}",
      },
    );
    if (res.status !== 401) return null;
    const data = await res.json().catch(() => null);
    return data?.flows ? { flows: data.flows } : null;
  } catch {
    return null; // probe is best-effort; bootstrap surfaces real errors
  }
}

function privateKeysCached(csStatus) {
  const c = csStatus?.privateKeysCachedLocally;
  return !!(c?.masterKey && c?.selfSigningKey && c?.userSigningKey);
}

// CRYPTO SETUP [recovery key...] — bootstrap cross-signing +
// secret storage + key backup for this device, or unlock the
// existing setup with the recovery key. Never resets an existing
// identity: setupNewCrossSigning is never passed, and the paths
// where the SDK would silently rotate (identity exists, private
// keys unreachable) are refused up front with an honest error.
async function cryptoSetup(recoveryKeyArg) {
  if (!client) throw new Error("not logged in");
  const crypto = client.getCrypto();
  if (!crypto) throw new Error("crypto not initialised");
  const errors = {};
  const steps = {};
  // Force a fresh /keys/query for our own identity first: the
  // guards below (publicKeysOnDevice) and bootstrapCrossSigning's
  // import of private keys from secret storage both need the
  // public identity in the local store, and sync-driven queries
  // may not have fetched it yet on a fresh device ("No public
  // identity found while importing cross-signing keys").
  steps.userHasCrossSigningKeys = await probe(
    errors,
    "userHasCrossSigningKeys",
    () => crypto.userHasCrossSigningKeys(account.userId, true),
    false,
  );
  const ssStatus = await probe(errors, "secretStorage", () =>
    crypto.getSecretStorageStatus(),
  );
  const csStatus = await probe(errors, "crossSigning", () =>
    crypto.getCrossSigningStatus(),
  );
  const defaultKeyId = ssStatus?.defaultKeyId || null;
  const captured = { flows: null };
  const authUploadDeviceSigningKeys = uiaTryNullCallback(captured);

  const finish = async (extra = {}) => {
    // Cross-sign this device so Element X stops flagging its
    // messages "not verified by its owner". Guarded: the device
    // may not be in the local store until a keys/query lands.
    steps.crossSignDevice = await probe(
      errors,
      "crossSignDevice",
      async () => {
        await crypto.crossSignDevice(account.deviceId);
        return true;
      },
      false,
    );
    const status = await cryptoStatus();
    return {
      ok: steps.crossSignDevice === true,
      ...(steps.crossSignDevice === true
        ? {}
        : {
            error: `cross-signing this device failed: ${errors.crossSignDevice || "unknown"}`,
          }),
      steps,
      ...extra,
      crypto: status,
    };
  };

  if (defaultKeyId) {
    // Secret storage already exists: the recovery key (argument,
    // else the persisted one) must unlock it. Verify by actually
    // decrypting the master key BEFORE persisting/bootstrapping —
    // a wrong key must fail here, because bootstrapCrossSigning
    // with unreachable private keys would rotate the identity.
    let encoded = (recoveryKeyArg || "").trim();
    if (!encoded) {
      const persisted = await loadPersistedRecoveryKey();
      if (persisted && persisted.keyId === defaultKeyId) encoded = persisted.encoded;
    }
    if (!encoded) {
      return {
        ok: false,
        error:
          "secret storage already exists; a recovery key is required (CRYPTO SETUP <recovery key>)",
        needsRecoveryKey: true,
        crypto: await cryptoStatus(),
      };
    }
    let keyBytes;
    try {
      const { decodeRecoveryKey } = await getRecoveryKeyCodec();
      keyBytes = decodeRecoveryKey(encoded);
    } catch (e) {
      return {
        ok: false,
        error: `recovery key did not decode: ${String(e?.message || e)}`,
        needsRecoveryKey: true,
        crypto: await cryptoStatus(),
      };
    }
    cachedSecretStorageKey = {
      keyId: defaultKeyId,
      key: keyBytes,
      userId: account.userId,
    };
    const master = await probe(errors, "secretStorageMaster", () =>
      client.secretStorage.get("m.cross_signing.master"),
    );
    if (!master && !privateKeysCached(csStatus)) {
      cachedSecretStorageKey = null;
      return {
        ok: false,
        error:
          "recovery key did not unlock cross-signing keys in secret storage; not resetting the identity",
        needsRecoveryKey: true,
        crypto: await cryptoStatus(),
      };
    }
    await persistRecoveryKey(defaultKeyId, encoded, account.userId);
    steps.recoveryKey = "unlocked secret storage";
    try {
      await crypto.bootstrapCrossSigning({ authUploadDeviceSigningKeys });
      steps.bootstrapCrossSigning = true;
    } catch (e) {
      if (e?.needsUia) {
        return {
          ok: false,
          error: String(e.message),
          needsUia: true,
          flows: e.flows || captured.flows,
          steps,
          crypto: await cryptoStatus(),
        };
      }
      throw e;
    }
    // Store any locally-held private keys into the existing SSSS
    // and create a key backup if none exists yet (never clobber
    // an existing backup version).
    const backupInfo = await probe(errors, "keyBackup", () => crypto.getKeyBackupInfo());
    steps.bootstrapSecretStorage = await probe(
      errors,
      "bootstrapSecretStorage",
      async () => {
        await crypto.bootstrapSecretStorage({ setupNewKeyBackup: !backupInfo });
        return true;
      },
      false,
    );
    steps.loadBackupKey = await probe(
      errors,
      "loadSessionBackupPrivateKeyFromSecretStorage",
      async () => {
        await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
        return true;
      },
      false,
    );
    steps.checkKeyBackup = await probe(errors, "checkKeyBackupAndEnable", async () => {
      const check = await crypto.checkKeyBackupAndEnable();
      return check ? check.backupInfo?.version || true : null;
    });
    steps.restoreKeyBackup = await probe(errors, "restoreKeyBackup", async () => {
      const r = await crypto.restoreKeyBackup();
      return { total: r.total, imported: r.imported };
    });
    log({ kind: "crypto-setup", mode: "existing-secret-storage", user: account.userId });
    return finish();
  }

  // No secret storage yet. If a cross-signing identity already
  // exists (e.g. set up in Element X) but its private keys are
  // not on this device, creating SSSS here cannot recover them
  // and bootstrapCrossSigning would rotate the identity — refuse
  // and point at verification / the recovery key instead.
  if (csStatus?.publicKeysOnDevice && !privateKeysCached(csStatus)) {
    return {
      ok: false,
      error:
        "a cross-signing identity exists but its private keys are not on this device and no secret storage is set up; verify this device from another session (CRYPTO VERIFY-OWN) instead of resetting",
      needsVerification: true,
      crypto: await cryptoStatus(),
    };
  }
  if (!privateKeysCached(csStatus)) {
    const uia = await probeDeviceSigningUia();
    if (uia) {
      return {
        ok: false,
        error:
          "homeserver requires interactive auth (UIA) to upload cross-signing keys; nothing was created or reset",
        needsUia: true,
        flows: uia.flows,
        crypto: await cryptoStatus(),
      };
    }
  }
  const generated = await crypto.createRecoveryKeyFromPassphrase();
  try {
    await crypto.bootstrapCrossSigning({ authUploadDeviceSigningKeys });
    steps.bootstrapCrossSigning = true;
  } catch (e) {
    if (e?.needsUia) {
      return {
        ok: false,
        error: String(e.message),
        needsUia: true,
        flows: e.flows || captured.flows,
        steps,
        crypto: await cryptoStatus(),
      };
    }
    throw e;
  }
  const backupInfo = await probe(errors, "keyBackup", () => crypto.getKeyBackupInfo());
  await crypto.bootstrapSecretStorage({
    createSecretStorageKey: async () => generated,
    // Create the backup unless one already exists — an existing
    // backup (from another client) is never clobbered here.
    setupNewKeyBackup: !backupInfo,
  });
  steps.bootstrapSecretStorage = true;
  steps.setupNewKeyBackup = !backupInfo;
  // cacheSecretStorageKey already persisted the key; make sure the
  // encoded form on disk matches what we return once, below.
  const after = await crypto.getSecretStorageStatus().catch(() => null);
  if (after?.defaultKeyId && generated.encodedPrivateKey) {
    cachedSecretStorageKey = {
      keyId: after.defaultKeyId,
      key: generated.privateKey,
      userId: account.userId,
    };
    await persistRecoveryKey(
      after.defaultKeyId,
      generated.encodedPrivateKey,
      account.userId,
    );
  }
  steps.checkKeyBackup = await probe(errors, "checkKeyBackupAndEnable", async () => {
    const check = await crypto.checkKeyBackupAndEnable();
    return check ? check.backupInfo?.version || true : null;
  });
  log({ kind: "crypto-setup", mode: "new-secret-storage", user: account.userId });
  // recoveryKey is returned ONCE, in this reply only, for the app
  // to show the user for safekeeping. It is also persisted 0600
  // on this disk (see recovery-key.json posture note).
  return finish({ recoveryKey: generated.encodedPrivateKey || null });
}

// Best-effort heal after the first prepared sync of a client
// start: enable an existing trusted key backup, and cross-sign
// this device when the identity is ready and the recovery key is
// available on disk. No setup, no reset, no prompts — CRYPTO
// SETUP is the explicit path when this cannot heal.
let autoCryptoDone = false;
async function maybeAutoCrypto(c, acc) {
  if (autoCryptoDone || client !== c) return;
  autoCryptoDone = true;
  try {
    const crypto = c.getCrypto();
    if (!crypto) return;
    const check = await crypto.checkKeyBackupAndEnable().catch((e) => {
      log({ kind: "auto-crypto-backup-failed", error: String(e?.message || e) });
      return null;
    });
    if (check) {
      log({
        kind: "auto-crypto-backup",
        version: check.backupInfo?.version || null,
        trusted: check.trustInfo?.trusted === true,
      });
    }
    const persisted = await loadPersistedRecoveryKey();
    const keyAvailable =
      !!cachedSecretStorageKey ||
      !!(persisted && (!persisted.userId || persisted.userId === acc.userId));
    if (!keyAvailable) return;
    // Make sure the public identity is actually downloaded before
    // judging readiness (fresh device, sync query may lag).
    await crypto.userHasCrossSigningKeys(acc.userId, true).catch(() => false);
    if (!(await crypto.isCrossSigningReady().catch(() => false))) return;
    const own = await crypto
      .getDeviceVerificationStatus(acc.userId, acc.deviceId)
      .catch(() => null);
    if (own?.signedByOwner || own?.crossSigningVerified) return;
    await crypto.crossSignDevice(acc.deviceId);
    log({ kind: "auto-crypto-cross-signed", device: acc.deviceId });
  } catch (e) {
    log({ kind: "auto-crypto-failed", error: String(e?.message || e) });
  }
}

// Verification tracking for CRYPTO VERIFY-*. Requests arrive via
// crypto.verificationRequestReceived (incoming) or
// requestOwnUserVerification (outgoing); both are tracked by
// transaction id when known, else a local id. The verifier's
// ShowSas event is captured so VERIFICATIONS can show the emoji
// and VERIFY-CONFIRM can confirm the exact callbacks object.
// On done, the SDK gossips the secrets (cross-signing private
// keys + backup key) to the newly verified device — that is the
// re-share path for a device that missed secret storage.
const verificationRequests = new Map(); // id -> { req, sas }
let verificationSeq = 0;
const wiredVerifiers = new WeakSet();

function wireVerifier(entry, verifierOverride) {
  const verifier = verifierOverride || entry.req.verifier;
  if (!verifier || wiredVerifiers.has(verifier)) return;
  wiredVerifiers.add(verifier);
  verifier.on("show_sas", (sas) => {
    entry.sas = sas;
    log({ kind: "verification-sas", id: entry.id });
  });
  // verify() drives the accept/mac/done exchange; it resolves on
  // completion and rejects on cancel/timeout. Fire-and-forget
  // with the outcome logged (kind only, no key material).
  verifier
    .verify()
    .then(() => log({ kind: "verification-done", id: entry.id }))
    .catch((e) =>
      log({ kind: "verification-failed", id: entry.id, error: String(e?.message || e) }),
    );
}

function trackVerificationRequest(req) {
  if (!req) return null;
  for (const entry of verificationRequests.values()) {
    if (entry.req === req) return entry;
    if (req.transactionId && entry.req.transactionId === req.transactionId) {
      entry.req = req;
      wireVerifier(entry);
      return entry;
    }
  }
  const entry = {
    id: req.transactionId || `v${++verificationSeq}`,
    req,
    sas: null,
  };
  verificationRequests.set(entry.id, entry);
  req.on("change", () => {
    // The transaction id may only appear once the first message
    // is sent; re-key so VERIFY-* can address it by that id.
    if (req.transactionId && entry.id !== req.transactionId) {
      verificationRequests.delete(entry.id);
      entry.id = req.transactionId;
      verificationRequests.set(entry.id, entry);
    }
    wireVerifier(entry);
  });
  wireVerifier(entry);
  log({
    kind: "verification-tracked",
    id: entry.id,
    otherUserId: req.otherUserId,
    otherDeviceId: req.otherDeviceId || null,
    isSelf: req.isSelfVerification === true,
  });
  return entry;
}

const VERIFICATION_PHASES = {
  1: "unsent",
  2: "requested",
  3: "ready",
  4: "started",
  5: "cancelled",
  6: "done",
};

function verificationView(entry) {
  const req = entry.req;
  wireVerifier(entry);
  const sasCallbacks = entry.sas || req.verifier?.getShowSasCallbacks?.() || null;
  const emoji = sasCallbacks?.sas?.emoji;
  return {
    id: entry.id,
    transactionId: req.transactionId || null,
    phase: VERIFICATION_PHASES[req.phase] || String(req.phase),
    phaseCode: req.phase,
    otherUserId: req.otherUserId,
    otherDeviceId: req.otherDeviceId || null,
    isSelf: req.isSelfVerification === true,
    initiatedByMe: req.initiatedByMe === true,
    sas: emoji
      ? {
          emoji: emoji.map(([e, description]) => ({ emoji: e, description })),
          ...(sasCallbacks.sas.decimal ? { decimal: sasCallbacks.sas.decimal } : {}),
        }
      : null,
  };
}

function refreshVerificationRequests() {
  // Merge anything the SDK knows about that we have not tracked
  // (e.g. a request that arrived before the listener was wired).
  try {
    const crypto = client?.getCrypto();
    if (crypto && account?.userId) {
      for (const req of crypto.getVerificationRequestsToDeviceInProgress(
        account.userId,
      )) {
        trackVerificationRequest(req);
      }
    }
  } catch {
    /* listing what we have is still honest */
  }
  return [...verificationRequests.values()];
}

function findVerification(id) {
  refreshVerificationRequests();
  const entry =
    verificationRequests.get(id) ||
    [...verificationRequests.values()].find((e) => e.req.transactionId === id);
  if (!entry) throw new Error(`no such verification ${id}`);
  return entry;
}

// One refresh + restart per sync-auth-error episode: the flag
// resets when a sync succeeds (startMatrix clears it), so a
// persistently bad token cannot spin refresh attempts forever.
let refreshAfterSyncErrorTried = false;
async function maybeRefreshAfterSyncError(data) {
  if (!account || account.authMethod !== "sevynid") return;
  if (refreshAfterSyncErrorTried) return;
  const err = String(data?.error?.message || data?.error || "");
  const authError =
    err.includes("M_UNKNOWN_TOKEN") ||
    err.includes("M_MISSING_TOKEN") ||
    err.includes("401") ||
    err.includes("Unknown token") ||
    masTokenExpired(account);
  if (!authError) return;
  refreshAfterSyncErrorTried = true;
  try {
    const refreshed = await refreshMasToken(account);
    await stopMatrix();
    await startMatrix(refreshed);
    log({ kind: "sevynid-refresh-restart", user: refreshed.userId });
  } catch (e) {
    log({
      kind: "sevynid-refresh-failed",
      error: String(e?.message || e),
    });
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
// Decryption-failure readout (Phase 2 Step 1): log each failed event
// once — resolveMessage runs on every MESSAGES / ROOMS read, so without
// the set the daemon would log the same failure forever. The log
// carries the failure reason + key identifiers only: never message
// plaintext or key material (session_id / sender_key identify a
// Megolm session; they are not the key).
const loggedDecryptionFailures = new Set();
function logDecryptionFailureOnce(ev, reason, wire) {
  const eventId = ev.getId();
  if (!eventId || loggedDecryptionFailures.has(eventId)) return;
  loggedDecryptionFailures.add(eventId);
  if (loggedDecryptionFailures.size > 2000) loggedDecryptionFailures.clear();
  log({
    kind: "decryption-failed",
    eventId,
    roomId: ev.getRoomId(),
    sender: ev.getSender(),
    reason,
    session_id: wire?.session_id ?? null,
    sender_key: wire?.sender_key ?? null,
    ts: ev.getTs(),
  });
}

function resolveMessage(ev) {
  const type = ev.getWireType();
  const encrypted = type === "m.room.encrypted";
  const failed = ev.isDecryptionFailure();
  // Phase 2 Step 1 — name the failure instead of collapsing pending
  // and permanently-failed into the same body:null / decrypted:false.
  // The existing wire shape (body / decrypted / encrypted) is
  // unchanged; these fields are purely additive.
  const failureReason = encrypted ? (ev.decryptionFailureReason ?? null) : null;
  const beingDecrypted =
    encrypted && typeof ev.isBeingDecrypted === "function"
      ? !!ev.isBeingDecrypted()
      : false;
  const wire =
    encrypted && typeof ev.getWireContent === "function" ? ev.getWireContent() : null;
  const sessionId = wire?.session_id ?? null;
  const senderKey = wire?.sender_key ?? null;
  if (encrypted && failed && failureReason)
    logDecryptionFailureOnce(ev, failureReason, wire);
  // Media fields (attachments + voice notes): exposed for plain
  // events and for encrypted events whose plaintext is available.
  // A failed/pending decryption exposes none of them — getContent()
  // then holds ciphertext-shaped content, never media metadata.
  // For media the body is the filename (Matrix spec), so body
  // stays meaningful for every msgtype, not just m.text.
  const rawContent = ev.getContent();
  const content =
    !encrypted || !failed
      ? rawContent && typeof rawContent === "object"
        ? rawContent
        : null
      : null;
  const hasContent = !!(
    content &&
    (content.msgtype || content.body || content.url || content.file)
  );
  let body = null;
  if (!encrypted) {
    if (type === "m.room.message") body = content?.body ?? content?.filename ?? null;
  } else if (hasContent) {
    body = content.body ?? content.filename ?? null;
  }
  const durationRaw =
    content?.info?.duration ?? content?.["org.matrix.msc1767.audio"]?.duration ?? null;
  return {
    eventId: ev.getId(),
    sender: ev.getSender(),
    type: encrypted ? "m.room.message" : type,
    encrypted,
    // Decrypted means the plaintext content is here — a media
    // event (m.image/m.audio/...) counts exactly like m.text.
    decrypted: encrypted ? !failed && hasContent : true,
    decryptionFailureReason: failureReason,
    isBeingDecrypted: beingDecrypted,
    session_id: sessionId,
    sender_key: senderKey,
    body,
    msgtype: content?.msgtype ?? null,
    url: content?.url ?? null,
    file: content?.file ?? null,
    info: content?.info ?? null,
    voice: !!(content && "org.matrix.msc3245.voice" in content),
    durationMs: typeof durationRaw === "number" ? durationRaw : null,
    ts: ev.getTs(),
  };
}

function roomInfo(room) {
  const members = room.getJoinedMembers().map((m) => m.userId);
  const timeline = room.getLiveTimeline().getEvents();
  const last = timeline.length ? resolveMessage(timeline[timeline.length - 1]) : null;
  return {
    roomId: room.roomId,
    name: room.name || room.roomId,
    encrypted: room.hasEncryptionStateEvent(),
    members,
    lastMessage:
      last && last.body ? { sender: last.sender, body: last.body, ts: last.ts } : null,
  };
}

// ---------------------------------------------------------------------------
// Attachments + voice notes (SENDFILE / DOWNLOAD)
// ---------------------------------------------------------------------------
// Real Matrix media: upload to the homeserver media repo, send an
// m.image/m.video/m.audio/m.file event. Encrypted rooms get the
// spec's encrypted-attachment shape (AES-256-CTR, file{} with the
// key/iv/sha256 inside the Megolm-encrypted event) so the
// homeserver stores only ciphertext; plain rooms get a bare mxc
// url. DOWNLOAD is the mirror: authenticated-media fetch (legacy
// endpoint fallback), sha256 verify + decrypt when file{} is
// present, plaintext cached under <data>/media (0600).
const MEDIA_MAX_BYTES = 50 * 1024 * 1024;
const MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/opus",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  zip: "application/zip",
};
const EXT_BY_MIME = Object.fromEntries(
  Object.entries(MIME_BY_EXT).map(([ext, mime]) => [mime, ext]),
);

function mimeForPath(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function msgtypeForMime(mime) {
  if (mime.startsWith("image/")) return "m.image";
  if (mime.startsWith("video/")) return "m.video";
  if (mime.startsWith("audio/")) return "m.audio";
  return "m.file";
}

// Matrix attachment encodings: key material is base64url, iv and
// hashes are standard base64 — both unpadded.
function b64Unpadded(buf) {
  return Buffer.from(buf).toString("base64").replace(/=+$/, "");
}
function b64DecodeLoose(value) {
  // Accept either alphabet, padded or not (other clients vary).
  const norm = String(value || "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  return Buffer.from(norm + "=".repeat((4 - (norm.length % 4)) % 4), "base64");
}

// Encrypt attachment bytes per the Matrix spec (EncryptedFile,
// v2): AES-256-CTR with a random 32-byte key and a 16-byte IV
// whose last 8 bytes are zero (the counter half) and whose first
// bit is clear. Returns the ciphertext + the file{} fields minus
// the url (filled in after upload).
function encryptAttachment(plain) {
  const key = randomBytes(32);
  const iv = randomBytes(16);
  iv.fill(0, 8);
  iv[0] &= 0x7f;
  const cipher = createCipheriv("aes-256-ctr", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    ciphertext,
    file: {
      key: {
        kty: "oct",
        alg: "A256CTR",
        ext: true,
        k: key.toString("base64url"),
        key_ops: ["encrypt", "decrypt"],
      },
      iv: b64Unpadded(iv),
      hashes: { sha256: b64Unpadded(createHash("sha256").update(ciphertext).digest()) },
      v: "v2",
    },
  };
}

function decryptAttachment(ciphertext, file) {
  const expected = file?.hashes?.sha256;
  if (expected) {
    const actual = createHash("sha256").update(ciphertext).digest();
    if (!actual.equals(b64DecodeLoose(expected)))
      throw new Error("attachment sha256 mismatch (corrupt or tampered media)");
  }
  const key = b64DecodeLoose(file?.key?.k);
  const iv = b64DecodeLoose(file?.iv);
  if (key.length !== 32 || iv.length !== 16)
    throw new Error("attachment file{} has no usable key/iv");
  const decipher = createDecipheriv("aes-256-ctr", key, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function homeserverBase() {
  return String(account?.homeserver || "").replace(/\/+$/, "");
}

// Raw media upload (the SDK's uploadContent would do this too, but
// the raw fetch keeps the exact bytes + content type under our
// control for the encrypted case, where the payload is ciphertext
// and the type must not leak the plaintext's).
async function uploadMedia(bytes, filename, contentType) {
  const url =
    `${homeserverBase()}/_matrix/media/v3/upload` +
    `?filename=${encodeURIComponent(filename)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${account.accessToken}`,
      "Content-Type": contentType,
    },
    body: bytes,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok || !data?.content_uri) {
    throw new Error(
      `media upload failed (${res.status}): ` +
        `${data?.error || text.slice(0, 120) || "no content_uri"}`,
    );
  }
  return data.content_uri;
}

async function sendFile(roomId, { voice, durationMs, filePath }) {
  const room = client.getRoom(roomId);
  if (!room) throw new Error(`no such room ${roomId}`);
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch (e) {
    throw new Error(`cannot read ${filePath}: ${String(e?.message || e)}`);
  }
  if (!stat.isFile()) throw new Error(`not a file: ${filePath}`);
  if (stat.size > MEDIA_MAX_BYTES)
    throw new Error(`file too large: ${stat.size} bytes (cap ${MEDIA_MAX_BYTES})`);
  const plain = await fs.readFile(filePath);
  const filename = path.basename(filePath);
  const mimetype = mimeForPath(filePath);
  const msgtype = voice ? "m.audio" : msgtypeForMime(mimetype);
  const encrypted = room.hasEncryptionStateEvent();
  const content = {
    msgtype,
    body: filename,
    info: { mimetype, size: plain.length },
  };
  if (msgtype === "m.audio" && typeof durationMs === "number")
    content.info.duration = durationMs;
  if (voice) {
    content["org.matrix.msc3245.voice"] = {};
    content["org.matrix.msc1767.audio"] = { duration: durationMs ?? 0 };
    content["org.matrix.msc1767.file"] = {
      name: filename,
      mimetype,
      size: plain.length,
    };
  }
  if (encrypted) {
    const { ciphertext, file } = encryptAttachment(plain);
    const mxc = await uploadMedia(ciphertext, filename, "application/octet-stream");
    content.file = { url: mxc, ...file };
  } else {
    content.url = await uploadMedia(plain, filename, mimetype);
  }
  const { event_id } = await client.sendMessage(roomId, content);
  log({ kind: "sent-file", roomId, eventId: event_id, msgtype, encrypted, voice });
  return {
    ok: true,
    eventId: event_id,
    msgtype,
    encrypted,
    voice: !!voice,
    body: filename,
    mimetype,
    size: plain.length,
  };
}

async function downloadMedia(roomId, eventId) {
  const room = client.getRoom(roomId);
  if (!room) throw new Error(`no such room ${roomId}`);
  const ev = room
    .getLiveTimeline()
    .getEvents()
    .find((e) => e.getId() === eventId);
  if (!ev) throw new Error(`event ${eventId} not in the room's loaded timeline`);
  const resolved = resolveMessage(ev);
  if (resolved.encrypted && !resolved.decrypted)
    throw new Error("event is encrypted and not decrypted yet");
  const mxc = resolved.file?.url || resolved.url;
  if (!mxc) throw new Error("event carries no media url/file");
  const m = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxc);
  if (!m) throw new Error(`not an mxc url: ${mxc}`);
  const server = encodeURIComponent(decodeURIComponent(m[1]));
  const mediaId = encodeURIComponent(decodeURIComponent(m[2]));
  const mimetype = resolved.info?.mimetype || null;
  // Cache: <data>/media/<sanitized eventId>.<ext>, 0600. The ext
  // comes from the filename body when sane, else the mime type.
  const bodyExt = path
    .extname(resolved.body || "")
    .slice(1)
    .toLowerCase();
  const ext = /^[a-z0-9]{1,10}$/.test(bodyExt) ? bodyExt : EXT_BY_MIME[mimetype] || "bin";
  const cacheDir = path.join(DATA_DIR, "media");
  const cachePath = path.join(
    cacheDir,
    `${eventId.replace(/[^A-Za-z0-9._-]/g, "_")}.${ext}`,
  );
  const view = (size) => ({
    ok: true,
    path: cachePath,
    msgtype: resolved.msgtype,
    body: resolved.body,
    mimetype,
    size,
    voice: resolved.voice,
    durationMs: resolved.durationMs,
  });
  try {
    const cached = await fs.stat(cachePath);
    if (cached.isFile()) return view(cached.size);
  } catch {
    /* cache miss — fetch below */
  }
  // Authenticated media first (MSC3916, what current homeservers
  // require), legacy unauthenticated route as fallback.
  const candidates = [
    `${homeserverBase()}/_matrix/client/v1/media/download/${server}/${mediaId}`,
    `${homeserverBase()}/_matrix/media/v3/download/${server}/${mediaId}`,
  ];
  let bytes = null;
  const failures = [];
  for (const url of candidates) {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${account.accessToken}` },
      });
      if (!res.ok) {
        failures.push(`${res.status}`);
        continue;
      }
      bytes = Buffer.from(await res.arrayBuffer());
      break;
    } catch (e) {
      failures.push(String(e?.message || e));
    }
  }
  if (!bytes) throw new Error(`media download failed (${failures.join(", ")})`);
  if (resolved.file) bytes = decryptAttachment(bytes, resolved.file);
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const tmp = `${cachePath}.tmp-${process.pid}`;
  await fs.writeFile(tmp, bytes, { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => {});
  await fs.rename(tmp, cachePath);
  await fs.chmod(cachePath, 0o600).catch(() => {});
  log({ kind: "downloaded-media", roomId, eventId, size: bytes.length });
  return view(bytes.length);
}

// ---------------------------------------------------------------------------
// Calls — legacy m.call.* signaling; SDP comes from the bridge.
// ---------------------------------------------------------------------------
const calls = new Map(); // callId -> call
let bridge = null;
// Whether the last Chromium bridge warmup failed — the STATUS
// bridgeState read below. The boot pre-warm sets it; a later
// verb's successful start is visible via bridge.started, so a
// stale "failed" never survives a warm bridge.
let bridgeWarmFailed = false;

// Bridge warm state for STATUS ("ready" | "starting" | "failed"):
// the app can say "media engine not ready" instead of failing
// per tap. A NullBridge has no warmup, so it is always "ready";
// a Chromium bridge is "ready" once started, "starting" while a
// warm is in flight, and "failed" only when the last warm attempt
// died and no start is running.
function bridgeWarmState() {
  if (BRIDGE_MODE !== "chromium") return "ready";
  if (bridge && bridge.started) return "ready";
  if (bridge && bridge.starting) return "starting";
  if (bridgeWarmFailed) return "failed";
  return "starting";
}

function getBridge() {
  if (bridge) return bridge;
  if (BRIDGE_MODE === "chromium") {
    bridge = new ChromiumBridge({
      chromeBin: CHROME_BIN,
      page: BRIDGE_PAGE,
      fakeMedia: FAKE_MEDIA,
    });
  } else {
    bridge = new NullBridge();
  }
  return bridge;
}

// The RTC media implementation: the native module when --media
// native, else the bridge. Only the RTC call sites use this —
// legacy SDP call sites keep getBridge().
let rtcMedia = null;
function getRtcMedia() {
  if (MEDIA_MODE === "native") {
    if (!rtcMedia) rtcMedia = new NativeMedia({ log });
    return rtcMedia;
  }
  return getBridge();
}

// The media implementation a call actually joined with. A call
// pins the impl at join time (call.mediaImpl: "native" |
// "chromium" | null) so leave + the media poll keep using it even
// if MEDIA is flipped mid-call — a join/leave pair must stay on
// one module.
// W7 Wave D app room: one generic LiveKit room for RN apps,
// owned by the native media stack regardless of MEDIA mode (the
// Chromium bridge page's LiveKit join is the MatrixRTC fallback,
// not an app surface — apps get rtc-node + camd/audiod).
let appRoom = null; // { id, url } while joined (url host only in logs)
function getAppMedia() {
  if (!rtcMedia) rtcMedia = new NativeMedia({ log });
  return rtcMedia;
}
function matrixCallLive() {
  return [...calls.values()].some((c) =>
    ["connected", "ringing", "incoming"].includes(c.state),
  );
}

function callMediaImpl(call) {
  if (call.mediaImpl === "native") {
    if (!rtcMedia) rtcMedia = new NativeMedia({ log });
    return rtcMedia;
  }
  return getBridge();
}

// Join the LiveKit room through the selected RTC media
// implementation, with the §7 cutover fallback: a native join
// failure falls back to the bridge join once (logged
// "rtc-native-fallback") before the call fails, so a native
// regression can never make a call worse than today. The bridge
// is pre-warmed at boot whenever --bridge chromium (independent
// of --media), so the fallback join has a warm bridge to land on.
// Returns the implementation that joined (for mediaState), or
// the selected implementation when it has no joinLiveKit
// (NullBridge — signals only, media stays "none"). Throws on
// failure; the call sites keep their existing failure handling.
async function joinRtcMedia(call, { url, token, video }) {
  if (appRoom) {
    // A Matrix call takes the single native room from an app
    // LiveKit session (incoming-call priority); the app sees the
    // disconnected event + LKSTATUS disconnected and can rejoin.
    log({ kind: "app-room-yielded", callId: call.callId });
    appRoom = null;
    await getAppMedia()
      .leaveLiveKit(undefined)
      .catch(() => {});
  }
  const selected = getRtcMedia();
  if (typeof selected.joinLiveKit !== "function") {
    log({ kind: "rtc-no-livekit-bridge", callId: call.callId });
    return selected;
  }
  const selectedName = MEDIA_MODE === "native" ? "native" : "chromium";
  try {
    await selected.joinLiveKit({ callId: call.callId, url, token, video });
    call.mediaImpl = selectedName;
    call.joinedLiveKit = true;
    return selected;
  } catch (e) {
    if (selectedName !== "native") throw e;
    const bridge = getBridge();
    if (typeof bridge.joinLiveKit !== "function") throw e;
    log({
      kind: "rtc-native-fallback",
      callId: call.callId,
      error: String(e?.message || e),
    });
    // Mirror the fallback to the serial console: the in-guest m10
    // native section proves the native join was attempted from
    // this line (a failed RTCCALL logs nothing else the harness
    // can see — the call is deleted and the membership retracted).
    mirrorConsole({
      kind: "rtc-native-fallback",
      callId: call.callId,
      error: String(e?.message || e),
    });
    try {
      // A fallback that reports ok:false joined nothing: the
      // NullBridge's joinLiveKit is a signals-only no-op ({ ok:
      // false, media: "none" } — "no media engine", by design).
      // Counting it as a successful fallback would ring a call
      // with no media after the native join already failed — a
      // silent failure, exactly the mode this path must never
      // produce. Fail closed with the combined error instead.
      const fb = await bridge.joinLiveKit({ callId: call.callId, url, token, video });
      if (fb && fb.ok === false) {
        throw new Error("no media engine (bridge reports ok:false)");
      }
    } catch (e2) {
      throw new Error(
        `native join failed: ${String(e?.message || e)}; ` +
          `bridge fallback failed: ${String(e2?.message || e2)}`,
      );
    }
    call.mediaImpl = "chromium";
    call.joinedLiveKit = true;
    return bridge;
  }
}

// The media source for the background poll: the implementation
// the live RTC calls actually joined with (pinned per call —
// see callMediaImpl), else the bridge. (Mixed legacy + RTC
// calls share one cache, as before.)
function mediaSource() {
  for (const c of calls.values()) {
    if (c.rtc && ["connected", "ringing", "incoming"].includes(c.state))
      return callMediaImpl(c);
  }
  return getBridge();
}

function newCallId() {
  return `sevyn-${b64(9)}`;
}

function callView(c) {
  return {
    callId: c.callId,
    roomId: c.roomId,
    peer: c.peer,
    video: c.video,
    direction: c.direction,
    state: c.state,
    media: c.media,
    // Local mic/camera state (CALLMUTE/CALLCAM). Only flipped once
    // the media engine applied it — never a UI-only flag.
    muted: c.muted === true,
    cameraOff: c.cameraOff ?? !c.video,
    // Explicit on every call, not just RTC ones — the app routes
    // ANSWER/HANGUP on this. livekitUrl/livekitToken are NEVER
    // here (internal only: the URL + JWT must never leave the
    // daemon, and are never logged either).
    rtc: c.rtc === true,
    transport: c.rtc === true ? "matrixrtc" : "legacy",
    // Why MatrixRTC setup failed before the legacy fallback rang
    // (null on a clean RTC call and on --legacy). The app shows
    // this in-call so a legacy ring to an Element X peer is not
    // mistaken for a working MatrixRTC call.
    rtcError: c.rtcError ?? null,
    // Raw bridge stats (connectionState, framesReceived, candidate
    // counts) so a caller can tell ICE "checking with pairs" apart
    // from "new with zero remote candidates" — the app ignores this
    // field; the host test asserts on it where UDP is blocked and
    // frames can never flow.
    ice: c.rawMedia || null,
    // Versions of the m.call.* events received for this call, as
    // seen on the wire (see onTimeline). The host test asserts they
    // are the STRING "1" (MSC2746).
    versions: c.versions ?? null,
  };
}

// Media state is polled in the BACKGROUND and served from a cache,
// never awaited on a verb. The old shape awaited getStats (via
// refreshMediaState + rawMediaState) inside refreshCallsMedia, which
// the STATUS and CALLS verbs await — under TCG a single pc.getStats()
// takes tens of seconds, so the verb exceeded the host's 10 s exec
// timeout, the calling app got nothing, and the in-guest probes read
// "no ops" (check15: the call itself connected, signaling + ICE both
// fine). The poll below is the only place getStats runs; a verb just
// reads the last cached value, so it always answers inside the exec
// budget and the media flips to "connected" on the next poll once
// frames flow.
// ON-DEMAND + a slow 30 s interval: the first version polled on a
// 2 s interval, which under TCG meant back-to-back getStats (each
// one slow) hammering the Chromiums continuously — the extra load
// made the host/Terminal even less responsive during a call
// (check19: every media probe "no ops"). Now a poll is triggered
// on demand by a STATUS/CALLS read (at most once per 5 s) and by a
// slow 30 s interval, so getStats runs only when something is
// actually watching or for the console log below, and the guest
// stays quiet the rest of the time.
let mediaCache = { media: "none", raw: null };
let mediaCacheAt = 0;
let mediaPollRunning = false;
let mediaInterval = null;
function liveCall() {
  return [...calls.values()].some(
    (c) => c.state === "connected" || c.state === "ringing" || c.state === "incoming",
  );
}
async function pollMediaOnce() {
  if (mediaPollRunning || calls.size === 0) return;
  mediaPollRunning = true;
  let statsTimer;
  try {
    // One getStats, not two: refreshMediaState() is the same call
    // plus the frames gate, so derive "connected" here directly —
    // but keep the media source's own mediaState() as the base: a null
    // bridge reports "none" (never faked), never "connecting".
    // Bound at 30 s: pc.getStats() can hang on a mid-answer PC
    // under TCG, and a hung await leaves mediaPollRunning true
    // forever — the 30 s interval then no-ops and the console
    // mirror goes silent for the rest of the call (M10: bob
    // mirrored "connected" twice, then nothing for 1000 s, while
    // frames were flowing). On timeout, report the stall and let
    // the next poll retry.
    const src = mediaSource();
    const raw = await Promise.race([
      src.rawMediaState(),
      new Promise((resolve) => {
        statsTimer = setTimeout(() => resolve({ error: "getStats timeout" }), 30000);
      }),
    ]).catch((e) => ({ error: String(e?.message || e) }));
    const base = src.mediaState();
    const media =
      base === "none"
        ? "none"
        : raw && raw.framesReceived > 0 && raw.connectionState === "connected"
          ? "connected"
          : "connecting";
    mediaCache = { media, raw };
    mediaCacheAt = Date.now();
    if (liveCall()) {
      const line = { kind: "media-state", user: account?.userId, media, ...raw };
      log(line);
      // Mirror the connected state to the serial console so the
      // harness can see frames flowing without the Terminal or
      // the app rendering — under TCG the Terminal/app wedge
      // during an active call, so the console is the only live
      // channel that survives.
      if (media === "connected") mirrorConsole(line);
    }
    for (const c of calls.values()) {
      if (c.state === "connected" || c.state === "ringing" || c.state === "incoming") {
        c.media = c.state === "connected" ? media : src.mediaState();
        c.rawMedia = raw;
      }
    }
  } finally {
    clearTimeout(statsTimer);
    mediaPollRunning = false;
  }
}
function ensureMediaPoll() {
  // On-demand: trigger one background poll only when the cache is
  // stale — never a timer, never awaited by the verb.
  if (!mediaPollRunning && Date.now() - mediaCacheAt > 5000) {
    void pollMediaOnce();
  }
  // Slow interval: keeps the cache fresh and the console log
  // flowing even when nothing reads CALLS (the harness's serial
  // media wait depends on it). 30 s, not 2: a getStats under TCG
  // takes ~10 s, so a 2 s interval ran back-to-back getStats and
  // starved the host.
  if (!mediaInterval) {
    mediaInterval = setInterval(() => {
      if (liveCall()) void pollMediaOnce();
    }, 30000);
    mediaInterval.unref?.();
  }
}

// Refresh the media state of every live call from the bridge before
// reporting (the bridge's frames-flowing check is the honest gate).
// While a call is live the raw stats go to the log too — the one line
// that tells a stuck "connecting" apart: ICE connected with zero
// frames (no local track / no frames arriving) vs ICE never connected
// (candidates not pairing) vs a dead bridge (getStats throwing).
// This only applies the background cache — it never awaits getStats,
// so a STATUS/CALLS verb always answers inside the host exec budget.
function refreshCallsMedia() {
  if (calls.size === 0) return;
  ensureMediaPoll();
  const src = mediaSource();
  for (const c of calls.values()) {
    if (c.state === "connected" || c.state === "ringing" || c.state === "incoming") {
      c.media = c.state === "connected" ? mediaCache.media : src.mediaState();
      if (mediaCache.raw) c.rawMedia = mediaCache.raw;
    }
  }
}

async function sendCallEvent(roomId, type, content) {
  return client.sendEvent(roomId, type, content);
}

// TURN credentials for the bridge. The SDK's checkTurnServers() only
// runs when supportsVoip() is true (it needs a platform
// RTCPeerConnection, which Node lacks), so getTurnServers() is always
// empty here — fetch the endpoint directly and map uris -> urls the
// same way the SDK does. Without TURN, real calls fall back to STUN
// + direct P2P; the bridge's loopback proof needs neither.
async function fetchIceServers() {
  try {
    const res = await client.turnServer();
    if (res?.uris?.length) {
      return [{ urls: res.uris, username: res.username, credential: res.password }];
    }
  } catch {
    /* no TURN available; the bridge falls back to STUN */
  }
  return [];
}

// Blocked peers: outgoing calls fail before any invite/membership
// is sent. A user-id target is checked directly (before a DM room
// is created for them); a room target is checked via its other
// joined member (the 1:1 peer — a group room's first other member
// is the best peer identity the call record itself would carry).
function assertNotBlocked(userId) {
  if (isBlocked(userId)) throw new Error(`${userId} is blocked`);
}
function roomPeer(roomId) {
  const room = client?.getRoom(roomId);
  if (!room) return null;
  return (
    room
      .getJoinedMembers()
      .map((m) => m.userId)
      .find((u) => u !== account?.userId) || null
  );
}
// A bare Sevyn ID handle ("shan_tell_") is a user on the
// account's own homeserver — the app accepts it and commsd owns
// resolution. Room ids (!…), aliases (#…), and full user ids
// (@…:server) pass through unchanged. Anything with a colon or
// whitespace is not a bare handle.
function normalizeCallTarget(target) {
  if (typeof target !== "string") return target;
  if (target.startsWith("@") || target.startsWith("!") || target.startsWith("#"))
    return target;
  if (!/^[A-Za-z0-9._=+/-]+$/.test(target)) return target;
  const domain = account?.userId?.split(":").slice(1).join(":") || "sevynid.com";
  return `@${target}:${domain}`;
}

async function assertCallTargetNotBlocked(target) {
  await loadCallsState();
  const normalized = normalizeCallTarget(target);
  if (normalized.startsWith("@")) assertNotBlocked(normalized);
}

// A call target is a room id or a user id: find the 2-member DM
// room, or create one with an invite. Shared by legacy CALL and
// RTCCALL (same resolution, same room).
async function resolveCallRoom(rawTarget) {
  const target = normalizeCallTarget(rawTarget);
  if (!target.startsWith("@")) return target;
  const dm = client.getRooms().find((r) => {
    const members = r.getJoinedMembers().map((m) => m.userId);
    return (
      members.length === 2 && members.includes(target) && members.includes(account.userId)
    );
  });
  if (dm) return dm.roomId;
  const created = await client.createRoom({ invite: [target], is_direct: true });
  return created.room_id;
}

async function startCall(roomId, video) {
  if (!client) throw new Error("not logged in");
  const b = getBridge();
  const callId = newCallId();
  const room = client.getRoom(roomId);
  const peer = room
    ? room
        .getJoinedMembers()
        .map((m) => m.userId)
        .find((u) => u !== account.userId) || null
    : null;
  assertNotBlocked(peer);
  const call = {
    callId,
    roomId,
    peer,
    video,
    direction: "outgoing",
    state: "ringing",
    media: "none",
    partyId: account.deviceId,
  };
  calls.set(callId, call);
  ensureMediaPoll();
  // The bridge produces the SDP offer; candidates stream out as
  // m.call.candidates while the call is live. TURN comes from the
  // homeserver (turn.matrix.org for matrix.org users) so media can
  // relay when direct P2P is blocked.
  let iceServers = [];
  try {
    iceServers = await fetchIceServers();
  } catch {
    iceServers = [];
  }
  const offer = await b.startCall({ callId, video, iceServers });
  call.media = b.mediaState();
  await sendCallEvent(roomId, "m.call.invite", {
    call_id: callId,
    offer: { type: "offer", sdp: offer.sdp },
    version: "1",
    // 180 s, not 60: the invite lifetime, the ring timer, and the
    // CDP budget must all agree — under TCG the answer prep
    // (getUserMedia + SDP) takes over a minute, so a 60 s ring
    // timeout hangs up (alice side) before a slow peer can answer
    // (check10: alice hung up at 60 s, bob's attempts then found
    // no incoming call). On real hardware the callee answers in
    // seconds, so the longer timeout rarely matters.
    lifetime: 180000,
    party_id: call.partyId,
  });
  log({ kind: "call-invite", callId, roomId, peer, video });
  startPump(call);
  // Ringing timeout: 180 s, then hang up so a dead call never lingers.
  call.timer = setTimeout(() => {
    if (call.state === "ringing") void endCall(callId, "timeout");
  }, 180000);
  call.timer.unref?.();
  return call;
}

function startPump(call) {
  if (call.pumping) return;
  call.pumping = true;
  void pumpCandidates(call);
}

async function pumpCandidates(call) {
  // Stream local ICE candidates to the peer until the call ends.
  while (
    call.state === "ringing" ||
    call.state === "connected" ||
    call.state === "incoming"
  ) {
    // A bridge failure (or a SHUTDOWN closing the bridge under a
    // live pump) must end the pump quietly, never crash the daemon
    // with an unhandled rejection — the state check below ends the
    // loop, and shutdown exits the process right after close().
    let cands = [];
    try {
      cands = await getBridge().takeCandidates(call.callId);
    } catch (e) {
      log({ kind: "pump-error", callId: call.callId, error: String(e?.message || e) });
      break;
    }
    if (cands.length > 0 && client) {
      try {
        await sendCallEvent(call.roomId, "m.call.candidates", {
          call_id: call.callId,
          candidates: cands,
          version: "1",
          party_id: call.partyId,
        });
        // One line per call when the first batch goes out — the
        // log then shows whether trickle actually started. The
        // candidate strings themselves stay out of the log.
        if (!call.candsLogged) {
          call.candsLogged = true;
          log({ kind: "pump-first-batch", callId: call.callId, count: cands.length });
        }
      } catch {
        /* peer may have hung up; the state check below ends the loop */
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function answerCall(callId) {
  const call = calls.get(callId);
  if (!call) throw new Error(`no such call ${callId}`);
  if (call.state !== "incoming")
    throw new Error(`call ${callId} is ${call.state}, not incoming`);
  const b = getBridge();
  const answer = await b.answerCall(call);
  await sendCallEvent(call.roomId, "m.call.answer", {
    call_id: callId,
    answer: { type: "answer", sdp: answer.sdp },
    version: "1",
    party_id: call.partyId,
  });
  call.state = "connected";
  call.media = b.mediaState();
  startPump(call);
  const answered = { kind: "call-answered", callId, roomId: call.roomId };
  log(answered);
  mirrorConsole(answered);
  pushSubscriberEvent({ kind: "call-answered", callId });
  return call;
}

async function endCall(callId, reason) {
  const call = calls.get(callId);
  if (!call) throw new Error(`no such call ${callId}`);
  if (call.timer) clearTimeout(call.timer);
  // Mark the call ended FIRST, then tear down in the background:
  // the bridge teardown (CDP close) and even the hangup event
  // send can take 10 s+ under TCG, which would push the HANGUP
  // verb past the host's 10 s exec timeout even though the call
  // is already ended (check23: first hangup -> 124, retry -> 1
  // because the call was gone by then, yet the start screen
  // proved the call had ended). The teardown is per-callId, so a
  // background close cannot touch the next call, and the peer's
  // own timeout ends its side if the event is ever lost.
  call.state = "ended";
  call.media = "none";
  const ended = { kind: "call-ended", callId, reason: reason || "hangup" };
  log(ended);
  mirrorConsole(ended);
  pushSubscriberEvent(ended);
  // Dedupe the event: endCall can race (local hangup + a remote
  // hangup arriving on the timeline), and a second hangup event
  // is noise. The bridge teardown stays idempotent per callId.
  if (client && !call.hangupSent) {
    call.hangupSent = true;
    void sendCallEvent(call.roomId, "m.call.hangup", {
      call_id: callId,
      version: "1",
      party_id: call.partyId,
      reason: reason || "user hangup",
    }).catch(() => {
      /* already gone; the local state is ended regardless */
    });
  }
  void getBridge()
    .endCall(callId)
    .catch(() => {
      /* bridge already closed */
    });
  return call;
}

// P4 Messages — host push (SUBSCRIBE): the app must be TOLD a
// message arrived, not poll for it. A client that sends SUBSCRIBE
// stays connected; commsd pushes one JSON line per timeline message
// event as it arrives (see the protocol header). Fan-out happens
// here, in onTimeline, BEFORE the m.call.* filter below: calls keep
// their own signaling path and never produce a push. Only message
// events with a body push: membership/state events have no body, and
// an encrypted event still ciphertext at Timeline time has none
// either — it pushes once, from the Decrypted re-fire, with the real
// body. The seen set dedupes the Timeline + Decrypted double
// delivery of an event that was already decrypted at Timeline time
// (bounded: cleared past 2000 — a re-fire lands within milliseconds
// of the first delivery, never 2000 events later). A failed write
// drops that subscriber; it must never kill the daemon or the
// fan-out for the others.
const subscribers = new Set(); // net.Socket, one per SUBSCRIBE
const pushedEventIds = new Set();
// Call fan-out (notifications): call state is not a timeline
// message, so pushTimelineEvent's body/dedupe filter must not
// apply — fan a call event object out to every SUBSCRIBE socket
// verbatim, with the same write-and-drop-a-dead-subscriber loop.
// A failed write drops that subscriber; it must never kill the
// daemon or the fan-out for the others.
function pushSubscriberEvent(ev) {
  if (subscribers.size === 0) return;
  const line = JSON.stringify(ev);
  for (const sock of [...subscribers]) {
    try {
      sock.write(`${line}\n`);
    } catch {
      subscribers.delete(sock);
    }
  }
}
function pushTimelineEvent(ev, room) {
  if (subscribers.size === 0) return;
  let resolved;
  try {
    resolved = resolveMessage(ev);
  } catch {
    return;
  }
  if (!resolved || resolved.body === null || resolved.body === undefined) return;
  const eventId = resolved.eventId;
  if (!eventId || pushedEventIds.has(eventId)) return;
  pushedEventIds.add(eventId);
  if (pushedEventIds.size > 2000) pushedEventIds.clear();
  const line = JSON.stringify({
    kind: "comms-event",
    roomId: room.roomId,
    eventId: resolved.eventId,
    type: resolved.type,
    sender: resolved.sender,
    body: resolved.body,
    msgtype: resolved.msgtype,
    url: resolved.url,
    file: resolved.file,
    info: resolved.info,
    voice: resolved.voice,
    durationMs: resolved.durationMs,
    encrypted: resolved.encrypted,
    decrypted: resolved.decrypted,
    ts: resolved.ts,
  });
  for (const sock of [...subscribers]) {
    try {
      sock.write(`${line}\n`);
    } catch {
      subscribers.delete(sock);
    }
  }
}

function onTimeline(ev, room) {
  pushTimelineEvent(ev, room);
  // getType() is the decrypted type once decryption has run (and
  // "m.room.encrypted" before that, so a ciphertext Timeline event
  // is ignored here and picked up by the Decrypted listener above).
  const type = ev.getType();
  if (!type.startsWith("m.call.")) return;
  const content = ev.getContent();
  const callId = content?.call_id;
  if (!callId) return;
  // Ignore our own echoes (the sender is us).
  if (ev.getSender() === account?.userId) return;
  if (type === "m.call.invite") {
    const offer = content.offer;
    if (!offer || offer.type !== "offer") return;
    if (calls.has(callId)) return; // duplicate invite (Decrypted re-fire)
    // Blocked peer: auto-reject and ignore — no call record, no
    // ring, no subscriber push. The reject is best-effort (the
    // peer's own ring timeout is the backstop); the log line is
    // the honest record that the call arrived and was refused.
    if (isBlocked(ev.getSender())) {
      if (!rejectedBlockedCallIds.has(callId)) {
        rejectedBlockedCallIds.add(callId);
        if (rejectedBlockedCallIds.size > 2000) rejectedBlockedCallIds.clear();
        const blocked = {
          kind: "call-blocked",
          callId,
          roomId: room.roomId,
          peer: ev.getSender(),
          transport: "legacy",
        };
        log(blocked);
        mirrorConsole(blocked);
        void sendCallEvent(room.roomId, "m.call.reject", {
          call_id: callId,
          version: "1",
          party_id: account.deviceId,
        }).catch(() => {
          /* reject is best-effort; the invite is ignored either way */
        });
      }
      return;
    }
    const call = {
      callId,
      roomId: room.roomId,
      peer: ev.getSender(),
      video: offer.sdp.includes("m=video"),
      direction: "incoming",
      state: "incoming",
      media: "none",
      partyId: account.deviceId,
      offerSdp: offer.sdp,
      // Versions of the m.call.* events received for this call, as
      // seen on the wire — the host test asserts they are the
      // STRING "1" (MSC2746). A numeric 1 fails ruma's
      // VoipVersionId parse and Element X shows the event as
      // "Unsupported event: invalid VoIP version ID" (2026-12-04).
      versions: { invite: content.version },
    };
    calls.set(callId, call);
    ensureMediaPoll();
    const incoming = {
      kind: "call-incoming",
      callId,
      roomId: room.roomId,
      peer: call.peer,
      video: call.video,
    };
    log(incoming);
    mirrorConsole(incoming);
    pushSubscriberEvent(incoming);
    // Pre-build the answer SDP so ANSWER is fast; it is only SENT on answer.
    (async () => {
      try {
        call.iceServers = await fetchIceServers();
      } catch {
        call.iceServers = [];
      }
      try {
        const a = await getBridge().prepareAnswer(call);
        call.answerSdp = a.sdp;
        call.media = getBridge().mediaState();
        startPump(call);
      } catch (e) {
        // The bridge's getTimings is a synchronous page read (no
        // pc.getStats), so it returns even while the createAnswer
        // is stuck — it shows the last step that completed. (The
        // earlier rawMediaState() attempt never surfaced timings:
        // getStats awaits pc.getStats(), which hangs on a mid-answer
        // PC under TCG.)
        let timings = null;
        try {
          timings = (await getBridge().getTimings?.()) ?? null;
        } catch {}
        const prepFailed = {
          kind: "call-answer-prep-failed",
          callId,
          error: String(e?.message || e),
          ...(timings ? { answerTimings: timings } : {}),
        };
        log(prepFailed);
        mirrorConsole(prepFailed);
      }
    })();
    call.timer = setTimeout(() => {
      if (call.state === "incoming") void endCall(callId, "timeout");
      // 180 s, not 60: under TCG the answer prep (getUserMedia +
      // SDP) can take a minute, and the ANSWER verb's retries are
      // each bounded by the host's 10 s exec timeout — a 60 s ring
      // timeout ends the call before a slow peer can answer it.
    }, 180000);
    call.timer.unref?.();
  } else if (type === "m.call.answer") {
    const call = calls.get(callId);
    if (!call || call.direction !== "outgoing" || call.state !== "ringing") return;
    const answer = content.answer;
    if (!answer || answer.type !== "answer") return;
    call.versions = { ...call.versions, answer: content.version };
    // The answer arrived, so the invite's 180 s ring clock has done its
    // job. Replace it with a fresh 180 s for the handshake itself:
    // under TCG the answer can land near the end of the ring window,
    // and the old timer would end the call mid-handshake (M10 attempt
    // 2: invite 16:47:08, bob answered 16:48:55, alice logged zero
    // media-state lines — her call was already gone).
    if (call.timer) clearTimeout(call.timer);
    call.timer = setTimeout(() => {
      if (call.state === "ringing") void endCall(callId, "timeout");
    }, 180000);
    call.timer.unref?.();
    getBridge()
      .setRemoteAnswer(call, answer.sdp)
      .then(() => {
        call.state = "connected";
        call.media = getBridge().mediaState();
        const connected = { kind: "call-connected", callId };
        log(connected);
        mirrorConsole(connected);
      })
      .catch((e) =>
        log({ kind: "call-answer-failed", callId, error: String(e?.message || e) }),
      );
  } else if (type === "m.call.candidates") {
    const call = calls.get(callId);
    if (!call) return;
    call.versions = { ...call.versions, candidates: content.version };
    // Log receipt (count only — the candidate strings stay out of
    // the log): a call stuck at ICE "new" is almost always a
    // candidate that never arrived or never got added, and this is
    // the line that tells those two apart.
    log({
      kind: "candidates-received",
      callId,
      count: (content.candidates || []).length,
      ufrag: content.candidates?.[0]?.usernameFragment || "",
    });
    for (const cand of content.candidates || []) {
      getBridge()
        .addIceCandidate(call, cand)
        .catch((e) =>
          log({
            kind: "add-candidate-failed",
            callId,
            error: String(e?.message || e),
          }),
        );
    }
  } else if (type === "m.call.hangup" || type === "m.call.reject") {
    const call = calls.get(callId);
    if (!call) return;
    call.versions = { ...call.versions, hangup: content.version };
    if (call.timer) clearTimeout(call.timer);
    getBridge()
      .endCall(callId)
      .catch(() => {});
    call.state = "ended";
    call.media = "none";
    const endedRemote = { kind: "call-ended", callId, reason: type };
    log(endedRemote);
    mirrorConsole(endedRemote);
    // The peer hung up: same fan-out as endCall — a subscriber
    // (the in-call dialog) must learn the call ended even though
    // no local endCall ran here.
    pushSubscriberEvent(endedRemote);
  }
}

// ---------------------------------------------------------------------------
// Calls — MatrixRTC (P5); LiveKit media via the bridge.
// ---------------------------------------------------------------------------
// Element X has no legacy 1:1 VoIP stack — only MatrixRTC (group
// calls via LiveKit). The daemon owns signaling only: transports +
// JWT + the msc3401 membership state event. Media lives in the
// bridge (bridge.joinLiveKit / bridge.leaveLiveKit — the parallel
// bridge half; a bridge without them signals only, media "none",
// the same as a legacy NullBridge call). RTC calls use the same
// media polling as legacy (liveCall / refreshCallsMedia include
// them via the shared `calls` map), so their `media` flips to
// "connected" when frames flow.
// The LiveKit JWT and the OpenID token are NEVER logged and NEVER
// appear in a callView / STATUS reply — they live on the call
// object as livekitUrl/livekitToken (internal only).
const RTC_MEMBERSHIP_TYPE = "org.matrix.msc3401.call.member";
const RTC_MEMBERSHIP_EXPIRES_MS = 14400000; // 4 h, as the real event
const RTC_MEMBERSHIP_REFRESH_MS = 60 * 60 * 1000; // re-send hourly
const RTC_RING_TIMEOUT_MS = 180000; // same as the legacy ring clock

function rtcStateKey() {
  // Leading underscore: _<userId>_<deviceId>_m.call
  return `_${account.userId}_${account.deviceId}_m.call`;
}

// The join content, matching the real Synapse event exactly: no
// created_ts on first join, expires 4 h, livekit_alias is the
// room id, intent "video" for video and "m.ring" for voice.
function rtcMembershipContent(roomId, video, livekitServiceUrl) {
  return {
    application: "m.call",
    call_id: "",
    scope: "m.room",
    device_id: account.deviceId,
    membershipID: `${account.userId}:${account.deviceId}`,
    expires: RTC_MEMBERSHIP_EXPIRES_MS,
    "m.call.intent": video ? "video" : "m.ring",
    focus_active: { type: "livekit", focus_selection: "multi_sfu" },
    foci_preferred: [
      {
        type: "livekit",
        livekit_alias: roomId,
        livekit_service_url: livekitServiceUrl,
      },
    ],
  };
}

async function sendRtcMembership(roomId, video, livekitServiceUrl) {
  return client.sendStateEvent(
    roomId,
    RTC_MEMBERSHIP_TYPE,
    rtcMembershipContent(roomId, video, livekitServiceUrl),
    rtcStateKey(),
  );
}

// Leave is the same state event with empty content — matches the
// real DB leave event.
async function leaveRtc(roomId) {
  return client.sendStateEvent(roomId, RTC_MEMBERSHIP_TYPE, {}, rtcStateKey());
}

// MSC4143 transports: GET .../unstable/org.matrix.msc4143/rtc/transports.
// The SDK's own shape is { rtc_transports: [...] }; accept
// `transports` too. A failure (404 / no matrix_rtc block /
// unreachable) falls back to our own lk-jwt-service — the call
// still works, it just skips the homeserver's advertised SFU.
// The DM may live on ANOTHER homeserver (federation); the
// membership goes to the room wherever it lives, and the token
// service is ours regardless of the room's server.
async function getRtcTransports() {
  const base = (account?.homeserver || HOMESERVER).replace(/\/+$/, "");
  try {
    const res = await fetch(
      `${base}/_matrix/client/unstable/org.matrix.msc4143/rtc/transports`,
      { headers: { Authorization: `Bearer ${account.accessToken}` } },
    );
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const list = data?.rtc_transports || data?.transports || [];
      const livekit = (Array.isArray(list) ? list : []).find(
        (t) => t?.type === "livekit" && typeof t?.livekit_service_url === "string",
      );
      if (livekit) {
        return { livekitServiceUrl: livekit.livekit_service_url, source: "transports" };
      }
    }
    log({ kind: "rtc-transports-fallback", status: res.status });
  } catch (e) {
    log({ kind: "rtc-transports-fallback", error: String(e?.message || e) });
  }
  return { livekitServiceUrl: RTC_LIVEKIT_URL, source: "fallback" };
}

// LiveKit JWT from the lk-jwt-service: OpenID token via the SDK,
// then POST {service}/get_token with the exact body the service
// expects — it uses DisallowUnknownFields and 400s on extra
// fields, so no delayed_event_id and no room name (the service
// derives lkRoomAlias itself from room_id + slot_id).
async function getLiveKitJwt(roomId, livekitServiceUrl) {
  const openid = await client.getOpenIdToken();
  const res = await fetch(`${livekitServiceUrl.replace(/\/+$/, "")}/get_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      room_id: roomId,
      slot_id: "m.call#ROOM",
      openid_token: {
        access_token: openid.access_token,
        token_type: openid.token_type,
        matrix_server_name: openid.matrix_server_name,
        expires_in: openid.expires_in,
      },
      member: {
        id: `${account.userId}:${account.deviceId}`,
        claimed_user_id: account.userId,
        claimed_device_id: account.deviceId,
      },
    }),
  });
  if (!res.ok) {
    throw new Error(
      `LiveKit token service ${res.status}: ${(await res.text()).slice(0, 120)}`,
    );
  }
  const data = await res.json().catch(() => null);
  if (!data?.url || !data?.jwt) {
    throw new Error("LiveKit token service returned no url/jwt");
  }
  return { url: data.url, jwt: data.jwt };
}

// Re-send our membership hourly while an RTC call is live: the
// membership expires after 4 h, so an hourly refresh is well
// within it. A failed refresh is retried next hour; the 4 h
// expiry is the backstop.
function startRtcMembershipRefresh(call) {
  if (call.rtcRefreshTimer) clearInterval(call.rtcRefreshTimer);
  call.rtcRefreshTimer = setInterval(() => {
    if (call.state !== "ringing" && call.state !== "connected") return;
    void sendRtcMembership(call.roomId, call.video, call.livekitServiceUrl).catch(() => {
      /* the next hourly refresh retries */
    });
  }, RTC_MEMBERSHIP_REFRESH_MS);
  call.rtcRefreshTimer.unref?.();
}

function clearRtcTimers(call) {
  if (call.rtcRefreshTimer) {
    clearInterval(call.rtcRefreshTimer);
    call.rtcRefreshTimer = null;
  }
  if (call.timer) {
    clearTimeout(call.timer);
    call.timer = null;
  }
}

async function startRtcCall(roomId, video) {
  if (!client) throw new Error("not logged in");
  // Transports + JWT first: a failure here fails the verb with
  // no call object left behind (fail-closed — no orphan ringing
  // call, no membership sent).
  const { livekitServiceUrl } = await getRtcTransports();
  const { url, jwt } = await getLiveKitJwt(roomId, livekitServiceUrl);
  const room = client.getRoom(roomId);
  const peer = room
    ? room
        .getJoinedMembers()
        .map((m) => m.userId)
        .find((u) => u !== account.userId) || null
    : null;
  const callId = newCallId();
  assertNotBlocked(peer);
  const call = {
    callId,
    roomId,
    peer,
    video,
    direction: "outgoing",
    state: "ringing",
    media: "none",
    rtc: true,
    transport: "matrixrtc",
    livekitUrl: url,
    livekitToken: jwt,
    livekitServiceUrl,
    membershipSent: false,
    joinedLiveKit: false,
    mediaImpl: null, // "native" | "chromium" once joined (joinRtcMedia)
  };
  calls.set(callId, call);
  ensureMediaPoll();
  try {
    await sendRtcMembership(roomId, video, livekitServiceUrl);
    call.membershipSent = true;
  } catch (e) {
    calls.delete(callId);
    throw new Error(`MatrixRTC join failed: ${String(e?.message || e)}`);
  }
  startRtcMembershipRefresh(call);
  // Ringing timeout: 180 s, then leave so a dead call never
  // lingers (and its membership never outlives the call).
  call.timer = setTimeout(() => {
    if (call.state === "ringing") void rtcLeave(callId, "timeout");
  }, RTC_RING_TIMEOUT_MS);
  call.timer.unref?.();
  // Media: the RTC media implementation (bridge or native, per
  // --media) joins the LiveKit room — with the §7 fallback to the
  // bridge when a native join fails (see joinRtcMedia). An
  // implementation without joinLiveKit (NullBridge, or the bridge
  // half not landed yet) signals only — media stays "none", same
  // as a legacy NullBridge call. A LiveKit join failure fails the
  // call: leave the membership and remove the call.
  let b;
  try {
    b = await joinRtcMedia(call, { url, token: jwt, video });
  } catch (e) {
    clearRtcTimers(call);
    calls.delete(callId);
    if (client) void leaveRtc(roomId).catch(() => {});
    throw new Error(`LiveKit join failed: ${String(e?.message || e)}`);
  }
  call.media = b.mediaState();
  log({ kind: "rtc-call-invite", callId, roomId, peer, video });
  return call;
}

async function rtcJoin(callId) {
  const call = calls.get(callId);
  if (!call) throw new Error(`no such call ${callId}`);
  if (!call.rtc) throw new Error(`call ${callId} is not an RTC call`);
  if (call.state !== "incoming")
    throw new Error(`call ${callId} is ${call.state}, not incoming`);
  const { livekitServiceUrl } = await getRtcTransports();
  const { url, jwt } = await getLiveKitJwt(call.roomId, livekitServiceUrl);
  call.livekitUrl = url;
  call.livekitToken = jwt;
  call.livekitServiceUrl = livekitServiceUrl;
  await sendRtcMembership(call.roomId, call.video, livekitServiceUrl);
  call.membershipSent = true;
  startRtcMembershipRefresh(call);
  let b;
  try {
    b = await joinRtcMedia(call, { url, token: jwt, video: call.video });
  } catch (e) {
    // Leave the membership we just sent (we are not in the
    // LiveKit room) but keep the call "incoming" — the peer's
    // invitation still stands, so the user can retry. The ring
    // timer is still armed (it is only cleared on success).
    if (call.rtcRefreshTimer) {
      clearInterval(call.rtcRefreshTimer);
      call.rtcRefreshTimer = null;
    }
    call.membershipSent = false;
    if (client) void leaveRtc(call.roomId).catch(() => {});
    throw new Error(`LiveKit join failed: ${String(e?.message || e)}`);
  }
  if (call.timer) clearTimeout(call.timer);
  call.state = "connected";
  call.media = b.mediaState();
  const joined = { kind: "rtc-call-joined", callId, roomId: call.roomId };
  log(joined);
  mirrorConsole(joined);
  return call;
}

async function rtcLeave(callId, reason) {
  const call = calls.get(callId);
  if (!call) throw new Error(`no such call ${callId}`);
  if (!call.rtc) throw new Error(`call ${callId} is not an RTC call`);
  clearRtcTimers(call);
  // Mark ended FIRST, then tear down in the background — the
  // same shape as endCall: the leave event send and the bridge
  // teardown can both take seconds under TCG.
  call.state = "ended";
  call.media = "none";
  const ended = { kind: "rtc-call-ended", callId, reason: reason || "hangup" };
  log(ended);
  mirrorConsole(ended);
  const b = callMediaImpl(call);
  if (call.joinedLiveKit && typeof b.leaveLiveKit === "function") {
    void b.leaveLiveKit(callId).catch(() => {
      /* media implementation already closed */
    });
  }
  // Clear our membership so the peer sees us leave — only if we
  // ever sent one; an unanswered incoming call has nothing to
  // clear. Best-effort: the local state is ended regardless.
  if (call.membershipSent && client) {
    call.membershipSent = false;
    void leaveRtc(call.roomId).catch(() => {});
  }
  return call;
}

// Incoming RTC membership state events (RoomStateEvent.Events).
// Our own membership echoes back via sync — ignored by sender.
// A peer's non-empty membership rings us (or connects our
// outgoing call); an empty membership ends the call.
function onRtcMembership(ev) {
  if (ev.getType() !== RTC_MEMBERSHIP_TYPE) return;
  const sender = ev.getSender();
  if (!sender || sender === account?.userId) return;
  const roomId = ev.getRoomId();
  if (!roomId) return;
  const content = ev.getContent() || {};
  const live = [...calls.values()].filter(
    (c) =>
      c.rtc &&
      c.roomId === roomId &&
      c.peer === sender &&
      ["incoming", "ringing", "connected"].includes(c.state),
  );
  if (Object.keys(content).length === 0) {
    // The peer cleared their membership: the call is over.
    for (const call of live) void rtcLeave(call.callId, "peer left").catch(() => {});
    return;
  }
  const video = content["m.call.intent"] === "video";
  const existing = live[0];
  if (existing) {
    // The peer joined our outgoing call: ringing -> connected.
    if (existing.state === "ringing" && existing.direction === "outgoing") {
      if (existing.timer) clearTimeout(existing.timer);
      existing.state = "connected";
      existing.media = callMediaImpl(existing).mediaState();
      const connected = { kind: "rtc-call-connected", callId: existing.callId };
      log(connected);
      mirrorConsole(connected);
    }
    return;
  }
  // Blocked peer: ignore the membership — no ring, no record, no
  // push. MatrixRTC has no reject verb to send (an empty
  // membership of ours would not end their call), so ignoring is
  // the honest refusal; their ring times out on their side.
  if (isBlocked(sender)) {
    const blocked = {
      kind: "call-blocked",
      roomId,
      peer: sender,
      transport: "matrixrtc",
    };
    log(blocked);
    mirrorConsole(blocked);
    return;
  }
  // A peer we have no RTC call with joined: incoming RTC call.
  const call = {
    callId: newCallId(),
    roomId,
    peer: sender,
    video,
    direction: "incoming",
    state: "incoming",
    media: "none",
    rtc: true,
    transport: "matrixrtc",
    livekitUrl: null,
    livekitToken: null,
    livekitServiceUrl: null,
    membershipSent: false,
    joinedLiveKit: false,
    mediaImpl: null, // "native" | "chromium" once joined (joinRtcMedia)
  };
  calls.set(call.callId, call);
  ensureMediaPoll();
  const incoming = {
    kind: "rtc-call-incoming",
    callId: call.callId,
    roomId,
    peer: sender,
    video,
  };
  log(incoming);
  mirrorConsole(incoming);
  call.timer = setTimeout(() => {
    if (call.state === "incoming") void rtcLeave(call.callId, "timeout");
  }, RTC_RING_TIMEOUT_MS);
  call.timer.unref?.();
}

// ---------------------------------------------------------------------------
// Calls finish — mute/camera routing, presence, directory
// ---------------------------------------------------------------------------
// The live call CALLMUTE/CALLCAM act on: connected first, then
// ringing/incoming (the single-live-call assumption the ANSWER /
// HANGUP no-id forms already make).
function liveCallRecord() {
  const live = [...calls.values()].filter((c) =>
    ["connected", "ringing", "incoming"].includes(c.state),
  );
  return live.find((c) => c.state === "connected") || live[0] || null;
}

// Route a mic/camera toggle to the live call's media engine.
// Native LiveKit (rtc-node) and the Chromium bridge both expose
// setMicrophoneEnabled/setCameraEnabled(enabled, callId); the
// NullBridge deliberately does not, so a signaling-only box fails
// honestly instead of flipping a record nothing applied. An RTC
// call that has not joined LiveKit yet (incoming, unanswered) has
// no engine to route to either. The record flips only on success.
async function setCallMedia(kind, enabled) {
  const call = liveCallRecord();
  if (!call) throw new Error("no active call");
  if (call.rtc && !call.joinedLiveKit)
    throw new Error("call media not joined yet (answer the call first)");
  const impl = call.rtc ? callMediaImpl(call) : getBridge();
  const fn = kind === "mic" ? impl.setMicrophoneEnabled : impl.setCameraEnabled;
  if (typeof fn !== "function")
    throw new Error(
      "media engine unavailable (no Chromium/native media on this box); " +
        `${kind === "mic" ? "mute" : "camera"} not applied`,
    );
  await fn.call(impl, enabled, call.callId);
  if (kind === "mic") call.muted = !enabled;
  else call.cameraOff = !enabled;
  log({
    kind: kind === "mic" ? "call-mute" : "call-camera",
    callId: call.callId,
    muted: call.muted === true,
    cameraOff: call.cameraOff ?? !call.video,
  });
  return call;
}

// Presence for one user: the homeserver's word via getPresence,
// falling back to the SDK's cached user presence, else honestly
// "unknown" (presence disabled on the homeserver, a federation
// error, or not logged in — never an invented online/offline).
async function presenceFor(userId) {
  const unknown = (error) => ({
    userId,
    presence: "unknown",
    statusMsg: null,
    currentlyActive: null,
    lastActiveAgo: null,
    ...(error ? { error } : {}),
  });
  if (!client) return unknown("not logged in");
  try {
    const res = await client.getPresence(userId);
    if (["online", "offline", "unavailable"].includes(res?.presence)) {
      return {
        userId,
        presence: res.presence,
        statusMsg: res.status_msg ?? null,
        currentlyActive: res.currently_active ?? null,
        lastActiveAgo: res.last_active_ago ?? null,
      };
    }
    return unknown("homeserver returned no presence");
  } catch (e) {
    const cached = client.getUser?.(userId)?.presence;
    if (["online", "offline", "unavailable"].includes(cached)) {
      return {
        userId,
        presence: cached,
        statusMsg: null,
        currentlyActive: null,
        lastActiveAgo: null,
      };
    }
    return unknown(String(e?.message || e));
  }
}

// ---------------------------------------------------------------------------
// Socket protocol (aid-style: one line in, one line out)
// ---------------------------------------------------------------------------
async function handleLine(line) {
  const parts = line.trim().split(/\s+/);
  const verb = (parts[0] || "").toUpperCase();
  try {
    switch (verb) {
      case "STATUS": {
        await refreshCallsMedia();
        return {
          ok: true,
          running: true,
          loggedIn: !!client,
          userId: account?.userId || null,
          homeserver: account?.homeserver || MOCK_MATRIX || HOMESERVER,
          deviceId: account?.deviceId || null,
          deviceEd25519: await ownDeviceEd25519(),
          authMethod: account?.authMethod || null,
          // Presence only, never the token: a Sevyn ID session
          // without a stored refresh token cannot renew, so the
          // app can prompt a re-sign-in before the next expiry
          // kills sync (2026-12-05).
          hasMasRefreshToken:
            account?.authMethod === "sevynid" ? !!account.masRefreshToken : null,
          reSignInNeeded: account?.authMethod === "sevynid" && !account.masRefreshToken,
          sevynIdHandle:
            account?.authMethod === "sevynid"
              ? sevynIdHandleFromUserId(account.userId)
              : null,
          rooms: client ? client.getRooms().length : 0,
          calls: [...calls.values()].map(callView),
          // P4 push: how many sockets are currently subscribed for
          // timeline pushes (SUBSCRIBE) — the host test reads it to
          // prove a subscription registered, and an operator sees
          // at a glance whether the app is listening or polling.
          subscribers: subscribers.size,
          // Crypto persistence readout (no network: orphan scan is
          // local). Full cross-signing/backup state is CRYPTO
          // STATUS; STATUS stays cheap enough for polling.
          crypto: {
            cryptoPrefix: currentCryptoPrefix(),
            orphanStores: await orphanStores(),
          },
          bridge: BRIDGE_MODE,
          // Bridge warm state ("ready" | "starting" | "failed"):
          // the app can say "media engine not ready" instead of
          // failing per tap. NullBridge has no warmup ("ready").
          bridgeState: bridgeWarmState(),
          media: MEDIA_MODE,
        };
      }
      case "LOGIN": {
        if (client) throw new Error("already logged in (logout first)");
        // LOGIN <user> <password...> [homeserver] — the password may
        // contain spaces (the CLI sends it verbatim); the homeserver
        // is the last token only when it looks like a URL. A password
        // starting with "http://" would be misread as a homeserver —
        // vanishingly rare, and the --password-file path has the
        // same shape, so this is the documented limit.
        const rest = line.slice(line.indexOf(" ") + 1).trim();
        const user = rest.split(/\s+/)[0];
        let tail = rest.slice(user.length).trim();
        let homeserver = MOCK_MATRIX || HOMESERVER;
        const tokens = tail.split(/\s+/);
        const last = tokens[tokens.length - 1] || "";
        if (
          tokens.length > 1 &&
          (last.startsWith("http://") || last.startsWith("https://"))
        ) {
          homeserver = last;
          tail = tokens.slice(0, -1).join(" ");
        }
        const password = tail;
        if (!user || !password)
          throw new Error("usage: LOGIN <user> <password> [homeserver]");
        // Stable device: if the registry knows a device for this
        // user on this homeserver, pass device_id so the server
        // reuses it (and its crypto store) instead of allocating
        // a fresh device with an empty store. The user arg may be
        // a bare localpart; match on the full id or the localpart.
        const reg = await loadDeviceRegistry();
        const known = [...reg.stores].reverse().find((s) => {
          if (!s.userId || !s.deviceId) return false;
          if (s.homeserver && s.homeserver !== homeserver) return false;
          return (
            s.userId === user || s.userId.split(":")[0] === `@${user.replace(/^@/, "")}`
          );
        });
        const tmp = sdk.createClient({ baseUrl: homeserver });
        const login = await tmp.login("m.login.password", {
          user,
          password,
          ...(known ? { device_id: known.deviceId } : {}),
        });
        const cryptoPrefix = chooseCryptoPrefix(reg, login.user_id, login.device_id);
        const acc = {
          homeserver,
          userId: login.user_id,
          deviceId: login.device_id,
          cryptoPrefix,
          accessToken: login.access_token,
        };
        await saveAccount(acc);
        await registerCryptoStore({
          userId: acc.userId,
          deviceId: acc.deviceId,
          homeserver,
          prefix: cryptoPrefix,
        });
        await startMatrix(acc);
        return { ok: true, userId: acc.userId, deviceId: acc.deviceId };
      }
      case "SEVYNID": {
        const sub = (parts[1] || "").toUpperCase();
        if (sub === "BEGIN") {
          if (client) throw new Error("already logged in (logout first)");
          // Awaited (not returned bare): a rejection from the
          // async exchange/begin must land in this handler's
          // try/catch as {ok:false}, not escape as an unhandled
          // rejection that kills the daemon (the stale-state test
          // caught exactly that — the daemon died mid-suite).
          return await sevynidBegin();
        }
        if (sub === "EXCHANGE") {
          if (client) throw new Error("already logged in (logout first)");
          const code = parts[2] || "";
          const state = parts[3] || "";
          return await sevynidExchange(code, state);
        }
        if (sub === "REFRESH") {
          if (!client) throw new Error("not logged in");
          const refreshed = await refreshMasToken(account);
          // The running client holds the old token — restart it so
          // the new one takes effect now, not on the next daemon
          // start (the app's Refresh then reads the live session).
          await stopMatrix();
          await startMatrix(refreshed);
          return {
            ok: true,
            userId: refreshed.userId,
            homeserver: refreshed.homeserver,
          };
        }
        throw new Error(
          "usage: SEVYNID BEGIN | SEVYNID EXCHANGE <code> <state> | SEVYNID REFRESH",
        );
      }
      case "LOGOUT": {
        const previousDeviceId = account?.deviceId || null;
        await stopMatrix();
        try {
          await fs.unlink(ACCOUNT_FILE);
        } catch {
          /* no account file */
        }
        account = null;
        // The in-memory recovery key goes; the persisted key file,
        // the device registry and every crypto store stay, so the
        // next sign-in reuses this device and can still decrypt
        // history. Forgetting them here was the re-login bug.
        cachedSecretStorageKey = null;
        // A leaked RTC refresh timer would re-send a membership
        // after logout (against a stopped client) — clear them.
        for (const c of calls.values()) clearRtcTimers(c);
        calls.clear();
        return {
          ok: true,
          loggedOut: true,
          deviceId: previousDeviceId,
          keptDeviceRegistry: true,
          keptCryptoStores: true,
          message:
            "signed out; device registry and crypto stores kept so the next sign-in reuses this device",
        };
      }
      case "CRYPTO": {
        const sub = (parts[1] || "").toUpperCase();
        if (sub === "STATUS") {
          return { ok: true, ...(await cryptoStatus()) };
        }
        if (sub === "SETUP") {
          // Recovery key is the rest of the line (it contains
          // spaces). Never logged — cryptoSetup logs kind only,
          // and the error handler below only sees our fixed
          // error strings, never the key.
          const keyArg = line
            .trim()
            .replace(/^CRYPTO\s+SETUP\s*/i, "")
            .trim();
          return await cryptoSetup(keyArg || null);
        }
        if (sub === "IMPORT-ORPHANS") {
          return await cryptoImportOrphans();
        }
        if (sub === "VERIFY-OWN") {
          if (!client) throw new Error("not logged in");
          const crypto = client.getCrypto();
          if (!crypto) throw new Error("crypto not initialised");
          const req = await crypto.requestOwnUserVerification();
          const entry = trackVerificationRequest(req);
          return { ok: true, verification: verificationView(entry) };
        }
        if (sub === "VERIFICATIONS") {
          return {
            ok: true,
            verifications: refreshVerificationRequests().map(verificationView),
          };
        }
        if (
          sub === "VERIFY-ACCEPT" ||
          sub === "VERIFY-CONFIRM" ||
          sub === "VERIFY-CANCEL"
        ) {
          const id = parts[2] || "";
          if (!id) throw new Error(`usage: CRYPTO ${sub} <id>`);
          const entry = findVerification(id);
          const req = entry.req;
          if (sub === "VERIFY-CANCEL") {
            await req.cancel();
          } else if (sub === "VERIFY-CONFIRM") {
            const sas = entry.sas || req.verifier?.getShowSasCallbacks?.() || null;
            if (!sas) {
              throw new Error(
                "no SAS to confirm yet (verification has not reached the emoji step)",
              );
            }
            await sas.confirm();
          } else if (req.phase === 3) {
            // Ready: we are (or can be) the SAS initiator.
            const verifier = await req.startVerification("m.sas.v1");
            wireVerifier(entry, verifier);
          } else if (req.initiatedByMe) {
            throw new Error(
              "verification request sent; waiting for the other device to accept (then CRYPTO VERIFY-ACCEPT starts SAS)",
            );
          } else {
            await req.accept();
          }
          return { ok: true, verification: verificationView(entry) };
        }
        throw new Error(
          "usage: CRYPTO STATUS | CRYPTO SETUP [recovery key...] | " +
            "CRYPTO IMPORT-ORPHANS | CRYPTO VERIFY-OWN | CRYPTO VERIFICATIONS | " +
            "CRYPTO VERIFY-ACCEPT <id> | CRYPTO VERIFY-CONFIRM <id> | CRYPTO VERIFY-CANCEL <id>",
        );
      }
      case "ROOMS": {
        if (!client) throw new Error("not logged in");
        return { ok: true, rooms: client.getRooms().map(roomInfo) };
      }
      case "MESSAGES": {
        if (!client) throw new Error("not logged in");
        const roomId = parts[1];
        const limit = Math.min(Number(parts[2] || 20) || 20, 100);
        if (!roomId) throw new Error("usage: MESSAGES <roomId> [limit]");
        const room = client.getRoom(roomId);
        if (!room) throw new Error(`no such room ${roomId}`);
        const events = room.getLiveTimeline().getEvents().slice(-limit);
        return { ok: true, roomId, messages: events.map(resolveMessage) };
      }
      case "DM": {
        if (!client) throw new Error("not logged in");
        const target = parts[1];
        if (!target) throw new Error("usage: DM <userId>");
        // A message target is a user id: find the 2-member DM room,
        // or create one with an invite — the same resolution the
        // CALL verb uses, inlined here (not a shared helper, so
        // this change does not touch CALL; a follow-up can share
        // it with the resolveCallRoom helper that landed in P5).
        // A room id passes through unchanged, like CALL.
        const dmTarget = normalizeCallTarget(target);
        let roomId = dmTarget;
        if (dmTarget.startsWith("@")) {
          const dm = client.getRooms().find((r) => {
            const members = r.getJoinedMembers().map((m) => m.userId);
            return (
              members.length === 2 &&
              members.includes(dmTarget) &&
              members.includes(account.userId)
            );
          });
          if (dm) roomId = dm.roomId;
          else {
            const created = await client.createRoom({
              invite: [dmTarget],
              is_direct: true,
            });
            roomId = created.room_id;
          }
        }
        log({ kind: "dm", userId: dmTarget, roomId });
        return { ok: true, roomId };
      }
      case "SEND": {
        if (!client) throw new Error("not logged in");
        const roomId = parts[1];
        const text = line.slice(line.indexOf(roomId) + roomId.length + 1);
        if (!roomId || !text) throw new Error("usage: SEND <roomId> <text>");
        const { event_id } = await client.sendMessage(roomId, {
          msgtype: "m.text",
          body: text,
        });
        log({ kind: "sent", roomId, eventId: event_id });
        return { ok: true, eventId: event_id };
      }
      case "SENDFILE": {
        if (!client) throw new Error("not logged in");
        // SENDFILE <roomId> [--voice] [--duration-ms N] <path...>
        // The path is the rest of the line (spaces included), so
        // flags are consumed from the front only.
        const m = /^SENDFILE\s+(\S+)\s+(.+)$/i.exec(line.trim());
        if (!m)
          throw new Error("usage: SENDFILE <roomId> [--voice] [--duration-ms N] <path>");
        const roomId = m[1];
        let rest = m[2].trim();
        let voice = false;
        let durationMs = null;
        for (;;) {
          const flag = /^--(voice|duration-ms)(?:=(\S+))?(?:\s+|$)/.exec(rest);
          if (!flag) break;
          rest = rest.slice(flag[0].length).trim();
          if (flag[1] === "voice") {
            voice = true;
          } else {
            let value = flag[2];
            if (value === undefined) {
              const num = /^(\S+)(?:\s+|$)/.exec(rest);
              value = num?.[1];
              if (num) rest = rest.slice(num[0].length).trim();
            }
            durationMs = Number(value);
            if (!Number.isFinite(durationMs) || durationMs < 0)
              throw new Error("--duration-ms needs a non-negative number");
            durationMs = Math.round(durationMs);
          }
        }
        if (!rest)
          throw new Error("usage: SENDFILE <roomId> [--voice] [--duration-ms N] <path>");
        return await sendFile(roomId, { voice, durationMs, filePath: rest });
      }
      case "DOWNLOAD": {
        if (!client) throw new Error("not logged in");
        const roomId = parts[1];
        const eventId = parts[2];
        if (!roomId || !eventId) throw new Error("usage: DOWNLOAD <roomId> <eventId>");
        return await downloadMedia(roomId, eventId);
      }
      case "CALL": {
        if (!client) throw new Error("not logged in");
        let target = parts[1];
        const video = parts.includes("--video");
        // --legacy skips MatrixRTC (Terminal escape hatch for a
        // legacy-only peer); the UI never passes it.
        const legacy = parts.includes("--legacy");
        if (!target)
          throw new Error("usage: CALL <roomId|userId> [--video|--audio] [--legacy]");
        await assertCallTargetNotBlocked(target);
        const roomId = await resolveCallRoom(target);
        assertNotBlocked(roomPeer(roomId));
        // RTC-first with legacy fallback (2026-12-08): MatrixRTC
        // reaches Element X peers, which have no legacy VoIP stack
        // — a legacy-only CALL rings into nothing for them. Try
        // the RTC path first; startRtcCall is fail-closed (no call
        // object, no membership left behind on throw), so falling
        // back to the legacy invite on setup failure is safe. A
        // legacy-only peer is NOT detected — the fallback fires on
        // RTC *setup* failure only; an RTC call to a peer that
        // never joins still rings 180 s and times out.
        let rtcError = null;
        if (!legacy) {
          try {
            const call = await startRtcCall(roomId, video);
            return { ok: true, ...callView(call) };
          } catch (e) {
            rtcError = String(e?.message || e);
            log({ kind: "rtc-fallback", roomId, error: rtcError });
          }
        }
        const call = await startCall(roomId, video);
        if (rtcError) call.rtcError = rtcError;
        return { ok: true, ...callView(call) };
      }
      case "ANSWER": {
        if (!client) throw new Error("not logged in");
        // No id: answer the (single) incoming call. The check drives
        // bob's daemon from the Terminal, and the call id never
        // reaches the serial log — the id is only in the Terminal
        // window — so the no-arg form is how the peer answers.
        const id =
          parts[1] || [...calls.values()].find((c) => c.state === "incoming")?.callId;
        if (!id) throw new Error("no incoming call to answer");
        // Route on the call's rtc flag: an incoming RTC call is
        // answered by joining the LiveKit room, a legacy call by
        // sending m.call.answer. This keeps the app working with
        // the existing verbs.
        const found = calls.get(id);
        const call = found?.rtc ? await rtcJoin(id) : await answerCall(id);
        return { ok: true, ...callView(call) };
      }
      case "HANGUP": {
        if (!client) throw new Error("not logged in");
        // No id: end the (single) live call.
        const id =
          parts[1] ||
          [...calls.values()].find((c) =>
            ["connected", "ringing", "incoming"].includes(c.state),
          )?.callId;
        if (!id) throw new Error("no active call to hang up");
        const found = calls.get(id);
        const call = found?.rtc
          ? await rtcLeave(id, "user hangup")
          : await endCall(id, "user hangup");
        return { ok: true, ...callView(call) };
      }
      case "RTCCALL": {
        if (!client) throw new Error("not logged in");
        const target = parts[1];
        const video = parts.includes("--video");
        if (!target) throw new Error("usage: RTCCALL <roomId|userId> [--video|--audio]");
        await assertCallTargetNotBlocked(target);
        const roomId = await resolveCallRoom(target);
        assertNotBlocked(roomPeer(roomId));
        const call = await startRtcCall(roomId, video);
        return { ok: true, ...callView(call) };
      }
      case "RTCJOIN": {
        if (!client) throw new Error("not logged in");
        const id = parts[1];
        if (!id) throw new Error("usage: RTCJOIN <callId>");
        const call = await rtcJoin(id);
        return { ok: true, ...callView(call) };
      }
      case "RTCLEAVE": {
        if (!client) throw new Error("not logged in");
        // No id: leave the (single) live RTC call.
        const id =
          parts[1] ||
          [...calls.values()].find(
            (c) => c.rtc && ["connected", "ringing", "incoming"].includes(c.state),
          )?.callId;
        if (!id) throw new Error("no active RTC call to leave");
        const call = await rtcLeave(id, "user hangup");
        return { ok: true, ...callView(call) };
      }
      case "CALLS": {
        await refreshCallsMedia();
        return { ok: true, calls: [...calls.values()].map(callView) };
      }
      case "PIN":
      case "UNPIN":
      case "PINS":
      case "BLOCK":
      case "UNBLOCK":
      case "BLOCKED": {
        // Pinned favourites + blocked peers (persistent, see
        // callsState). Idempotent: pinning a pinned user (or
        // unpinning an unpinned one) succeeds with the same list.
        // No login required — the lists are device-local and must
        // be editable before/without a session.
        await loadCallsState();
        const key = verb.startsWith("PIN") || verb === "UNPIN" ? "pins" : "blocked";
        if (verb === "PINS") return { ok: true, pins: [...callsState.pins] };
        if (verb === "BLOCKED") return { ok: true, blocked: [...callsState.blocked] };
        const userId = parts[1] || "";
        if (!validUserId(userId)) throw new Error(`usage: ${verb} <userId>`);
        if (verb === "BLOCK" && userId === account?.userId)
          throw new Error("cannot block yourself");
        const add = verb === "PIN" || verb === "BLOCK";
        if (add && !callsState[key].includes(userId)) callsState[key].push(userId);
        if (!add) callsState[key] = callsState[key].filter((u) => u !== userId);
        await saveCallsState();
        log({ kind: "calls-state", verb, userId });
        return { ok: true, [key]: [...callsState[key]] };
      }
      case "HISTORYCLEAR": {
        // Drop ended call records; live calls (incoming / ringing
        // / connected) stay exactly as they are.
        let cleared = 0;
        for (const [callId, c] of [...calls.entries()]) {
          if (c.state !== "ended") continue;
          clearRtcTimers(c);
          if (c.timer) clearTimeout(c.timer);
          calls.delete(callId);
          cleared++;
        }
        log({ kind: "history-clear", cleared });
        return {
          ok: true,
          cleared,
          calls: [...calls.values()].map(callView),
        };
      }
      case "PRESENCE": {
        const userIds = parts.slice(1);
        if (userIds.length === 0 || !userIds.every(validUserId))
          throw new Error("usage: PRESENCE <userId...>");
        const presence = [];
        for (const userId of userIds) presence.push(await presenceFor(userId));
        return { ok: true, presence };
      }
      case "DIRECTORY": {
        if (!client) throw new Error("not logged in");
        const term = parts.slice(1).join(" ").trim();
        if (!term) throw new Error("usage: DIRECTORY <term>");
        const res = await client.searchUserDirectory({ term, limit: 20 });
        const results = (res?.results || []).map((u) => ({
          userId: u.user_id,
          displayName: u.display_name ?? null,
          avatarUrl: u.avatar_url ?? null,
        }));
        return { ok: true, term, results, limited: res?.limited === true };
      }
      case "CALLMUTE":
      case "CALLCAM": {
        // CALLMUTE on = muted, off = unmuted. CALLCAM on = camera
        // on, off = camera off. (The CLI mirrors this exactly:
        // `sevyn comms mute on|off`, `sevyn comms camera on|off`.)
        const onOff = (parts[1] || "").toLowerCase();
        if (onOff !== "on" && onOff !== "off") throw new Error(`usage: ${verb} <on|off>`);
        const call =
          verb === "CALLMUTE"
            ? await setCallMedia("mic", onOff === "off")
            : await setCallMedia("camera", onOff === "on");
        return { ok: true, ...callView(call) };
      }
      case "LKJOIN": {
        // LKJOIN <url> <token> [--video] [--no-audio]
        const url = parts[1] || "";
        const token = parts[2] || "";
        if (!/^(wss?|https?):\/\/[^\s]+$/.test(url) || !token)
          throw new Error("usage: LKJOIN <url> <token> [--video] [--no-audio]");
        if (matrixCallLive())
          throw new Error("a Matrix call is live; the app room cannot join");
        const media = getAppMedia();
        if (appRoom) {
          await media.leaveLiveKit(appRoom.id).catch(() => {});
          appRoom = null;
        }
        const id = `app-${newCallId()}`;
        await media.joinLiveKit({
          callId: id,
          url,
          token,
          video: parts.includes("--video"),
          audio: !parts.includes("--no-audio"),
          onEvent: (ev) => pushSubscriberEvent(ev),
        });
        appRoom = { id };
        log({ kind: "app-room-joined", id, video: parts.includes("--video") });
        return { ok: true, id, ...media.snapshot() };
      }
      case "LKLEAVE": {
        const media = getAppMedia();
        const id = appRoom?.id;
        appRoom = null;
        await media.leaveLiveKit(id).catch(() => {});
        return { ok: true, ...media.snapshot() };
      }
      case "LKSTATUS": {
        return { ok: true, joined: !!appRoom, ...getAppMedia().snapshot() };
      }
      case "LKMIC":
      case "LKCAM": {
        if (!appRoom) throw new Error("not in a LiveKit room");
        const onOff = (parts[1] || "").toLowerCase();
        if (onOff !== "on" && onOff !== "off") throw new Error(`usage: ${verb} <on|off>`);
        const media = getAppMedia();
        const snap =
          verb === "LKMIC"
            ? await media.setMicrophoneEnabled(onOff === "on")
            : await media.setCameraEnabled(onOff === "on");
        return { ok: true, ...snap };
      }
      case "LKDATA": {
        if (!appRoom) throw new Error("not in a LiveKit room");
        const b64 = parts[1] || "";
        if (!b64) throw new Error("usage: LKDATA <base64> [--lossy]");
        const bytes = Buffer.from(b64, "base64");
        if (bytes.length > 16384) throw new Error("data payload too large");
        await getAppMedia().publishData(bytes, !parts.includes("--lossy"));
        return { ok: true };
      }
      case "PCOFFER":
      case "PCANSWER":
      case "PCREMOTE":
      case "PCICE":
      case "PCCANDS":
      case "PCSTATE":
      case "PCCLOSE": {
        // Generic 1:1 PeerConnection over the Chromium bridge.
        // NullBridge has no PeerConnection: fail honestly rather
        // than hand the app signaling-only SDP as if it were real.
        if (BRIDGE_MODE !== "chromium")
          throw new Error(
            "RTCPeerConnection media engine unavailable (no Chromium bridge on this box)",
          );
        const bridge = getBridge();
        const id = parts[1] || "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error(`usage: ${verb} <id> ...`);
        const callId = `pc-${id}`;
        if (verb === "PCOFFER") {
          const iceB64 = parts.find(
            (t, i) => i >= 2 && t !== "--video" && t !== "--audio",
          );
          let iceServers = [];
          if (iceB64) {
            try {
              iceServers = JSON.parse(Buffer.from(iceB64, "base64").toString("utf8"));
            } catch {
              throw new Error("bad iceServers payload");
            }
          }
          const offer = await bridge.startCall({
            callId,
            video: !parts.includes("--audio"),
            iceServers,
          });
          return {
            ok: true,
            type: "offer",
            sdp: Buffer.from(offer.sdp, "utf8").toString("base64"),
          };
        }
        if (verb === "PCANSWER") {
          const sdp = Buffer.from(parts[2] || "", "base64").toString("utf8");
          if (!sdp.includes("v=0")) throw new Error("bad offer SDP");
          const answer = await bridge.prepareAnswer({
            callId,
            video: true,
            offerSdp: sdp,
            iceServers: [],
          });
          return {
            ok: true,
            type: "answer",
            sdp: Buffer.from(answer.sdp, "utf8").toString("base64"),
          };
        }
        if (verb === "PCREMOTE") {
          const sdp = Buffer.from(parts[2] || "", "base64").toString("utf8");
          if (!sdp.includes("v=0")) throw new Error("bad remote SDP");
          await bridge.setRemoteAnswer({ callId }, sdp);
          return { ok: true };
        }
        if (verb === "PCICE") {
          const candidate = JSON.parse(
            Buffer.from(parts[2] || "", "base64").toString("utf8"),
          );
          await bridge.addIceCandidate({ callId }, candidate);
          return { ok: true };
        }
        if (verb === "PCCANDS") {
          const candidates = await bridge.takeCandidates(callId);
          return { ok: true, candidates };
        }
        if (verb === "PCSTATE") {
          const raw = await bridge.rawMediaState();
          return {
            ok: true,
            connectionState: raw?.connectionState || "new",
            framesReceived: raw?.framesReceived || 0,
          };
        }
        await bridge.endCall(callId);
        return { ok: true };
      }
      case "RCS": {
        const sub = (parts[1] || "").toUpperCase();
        if (sub === "STATUS") return { ok: true, ...rcsStatus() };
        // PROBE runs the SIP/MSRP skeleton against the mock ACS
        // (127.0.0.1:5060 by default). It proves the client shapes,
        // not interop with any real IMS core.
        if (sub === "PROBE") {
          const probe = await rcsProbe({ host: ACS_HOST, port: ACS_PORT });
          return { ok: probe.ok, ...rcsStatus(), probe };
        }
        throw new Error("usage: RCS STATUS | RCS PROBE");
      }
      case "MEDIA": {
        // MEDIA — report the RTC media path.
        // MEDIA <chromium|native> — switch it live. The switch
        // takes effect for the NEXT RTC call; a call already in
        // progress keeps the implementation it started with (its
        // joinLiveKit/leaveLiveKit pair must stay on one module).
        const mode = (parts[1] || "").toLowerCase();
        if (!mode) return { ok: true, media: MEDIA_MODE };
        if (mode !== "chromium" && mode !== "native") {
          throw new Error("usage: MEDIA [chromium|native]");
        }
        MEDIA_MODE = mode;
        log({ kind: "media-mode", media: MEDIA_MODE });
        // Mirror the mode switch to the serial console: the
        // in-guest m10 native section proves the switch landed
        // from this line (the Terminal shows the reply, but the
        // harness can only read the serial log).
        mirrorConsole({ kind: "media-mode", media: MEDIA_MODE });
        return { ok: true, media: MEDIA_MODE };
      }
      case "SHUTDOWN": {
        // Proper shutdown (stop the Matrix client, close the bridge
        // and its Chromium group) — process.exit() alone would
        // orphan the Chromium tree.
        setTimeout(() => {
          void (async () => {
            await stopMatrix();
            try {
              await getBridge().close();
            } catch {
              /* no bridge */
            }
            try {
              if (rtcMedia) await rtcMedia.close();
            } catch {
              /* no native media */
            }
            process.exit(0);
          })();
        }, 50);
        return { ok: true, shuttingDown: true };
      }
      default:
        throw new Error(`unknown verb ${verb || "(empty)"}`);
    }
  } catch (e) {
    // Log the failure instead of swallowing it: a silent {ok:false}
    // left the 2026-12-04 "code was rejected" disconnect invisible
    // in commsd.log (no sevynid-login, no error). The message never
    // carries a token, code, or secret — errors here are fixed
    // strings or verb names.
    log({ kind: "error", verb, error: String(e?.message || e) });
    return { ok: false, error: String(e?.message || e) };
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  // Pins/blocked load before the socket opens and before sync can
  // deliver an invite — a blocked peer must never ring, not even
  // in the startup window.
  await loadCallsState();
  try {
    await fs.unlink(SOCK_PATH);
  } catch {
    /* no stale socket */
  }
  const server = net.createServer((socket) => {
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    rl.on("line", async (line) => {
      if (!line.trim()) return;
      // P4 push: SUBSCRIBE registers this socket for timeline
      // pushes and answers once; it is NOT a request/response verb
      // (handleLine knows nothing about sockets), and the socket
      // stays open afterwards. A second SUBSCRIBE on the same
      // socket is a no-op success — the client is already
      // subscribed. Disconnecting unsubscribes (close below).
      const verb = (line.trim().split(/\s+/)[0] || "").toUpperCase();
      if (verb === "SUBSCRIBE") {
        subscribers.add(socket);
        socket.write(`${JSON.stringify({ ok: true, subscribed: true })}\n`);
        return;
      }
      // Belt and braces: handleLine catches verb errors as
      // {ok:false}, but a bug that lets a rejection escape must
      // still answer the socket (never die on a bad verb — the
      // daemon is a long-running service and the app is waiting).
      let reply;
      try {
        reply = await handleLine(line);
      } catch (e) {
        reply = { ok: false, error: String(e?.message || e) };
      }
      socket.write(`${JSON.stringify(reply)}\n`);
    });
    socket.on("error", () => {});
    socket.on("close", () => subscribers.delete(socket));
  });
  server.listen(SOCK_PATH, async () => {
    log({
      kind: "listening",
      socket: SOCK_PATH,
      bridge: BRIDGE_MODE,
      media: MEDIA_MODE,
      data: DATA_DIR,
    });
    // Eager bridge pre-warm (chromium mode only). The host kills any
    // `sevyn` exec after 10 s, and a cold Chromium launch takes
    // ~15-25 s — so the bridge must already be up before the first
    // CALL/ANSWER, or the verb dies at 10 s (exit 124) with the
    // invite never sent (the 2026-11-10 KVM failure mode). Best
    // effort: a failed warmup is logged, the next verb retries
    // lazily, and a verb that arrives mid-warmup fails fast with
    // "media engine still starting" instead of hanging.
    if (BRIDGE_MODE === "chromium") {
      // 300 s, not 120: under TCG (CI) a cold Chromium can take
      // minutes to reach a usable page — the 2026-11-11 CI round-2
      // failure was the warm dying at doStart's 10 s page wait
      // while the page was still loading, so every CALL/ANSWER
      // verb then failed with exit 1 and the call sat "ringing".
      // doStart's own deadlines (below) must fit inside this
      // budget: DevTools 60 s + page 120 s + CDP overhead.
      void getBridge()
        .ensureStarted(300000)
        .then(() => {
          bridgeWarmFailed = false;
          log({ kind: "bridge-warm" });
        })
        .catch((e) => {
          bridgeWarmFailed = true;
          log({ kind: "bridge-warm-failed", error: String(e?.message || e) });
        });
    }
    const acc = await loadAccount();
    if (acc) {
      // A Sevyn ID account saved without a refresh token (logins
      // before the offline_access fix, 2026-12-05) can never
      // renew: the next true expiry kills sync and only a
      // re-sign-in restores a durable session. Say so at startup
      // instead of silently dying later — the user re-signs in
      // from the app, which overwrites the account with one that
      // carries a refresh token.
      if (acc.authMethod === "sevynid" && !acc.masRefreshToken) {
        log({
          kind: "sevynid-no-refresh-token",
          message: "re-sign-in needed for durable sessions",
        });
      }
      // A Sevyn ID account whose MAS token is already expired
      // refreshes before the client starts — otherwise the first
      // sync fails auth and the app shows a dead session until
      // the error path catches it. A failed refresh means the
      // session is dead (revoked refresh token): do not start the
      // client on an expired token — the user re-signs in from
      // the app, which overwrites the dead account.
      let dead = false;
      if (acc.authMethod === "sevynid" && masTokenExpired(acc)) {
        try {
          await refreshMasToken(acc);
        } catch (e) {
          log({ kind: "autostart-refresh-failed", error: String(e?.message || e) });
          dead = true;
        }
      }
      if (!dead) {
        try {
          await startMatrix(acc);
        } catch (e) {
          log({ kind: "autostart-failed", error: String(e?.message || e) });
        }
      }
    }
  });
  const shutdown = async () => {
    await stopMatrix();
    try {
      await getBridge().close();
    } catch {
      /* no bridge */
    }
    try {
      if (rtcMedia) await rtcMedia.close();
    } catch {
      /* no native media */
    }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// Hidden child mode for CRYPTO IMPORT-ORPHANS (see EXPORT_MODE):
// open ONE orphan store from the copied snapshot at --data and
// write its room keys as JSON to fd 3, the pipe back to the
// parent. No token, no sync, no network need: initRustCrypto +
// exportRoomKeys are local. If the store's identity does not
// match --user/--device, init throws and the error (never keys)
// goes back on fd 3 for the parent's per-store report.
async function exportRoomKeysChild() {
  const { writeSync } = await import("node:fs");
  const send = (obj) => {
    try {
      writeSync(3, JSON.stringify(obj));
    } catch {
      // No fd 3 (manual run): stdout is the only channel left.
      process.stdout.write(`${JSON.stringify(obj)}\n`);
    }
  };
  try {
    const userId = arg("--user", "");
    const deviceId = arg("--device", "");
    const prefix = arg("--prefix", "");
    if (!userId || !deviceId || !prefix) {
      throw new Error(
        "usage: --export-room-keys --data <dir> --user <id> --device <id> --prefix <prefix>",
      );
    }
    await ensureCryptoStorePolyfill();
    const c = sdk.createClient({
      baseUrl: arg("--homeserver", HOMESERVER),
      userId,
      deviceId,
    });
    await c.initRustCrypto({ useIndexedDB: true, cryptoDatabasePrefix: prefix });
    const keys = await c.getCrypto().exportRoomKeys();
    send({ ok: true, keys });
    process.exit(0);
  } catch (e) {
    send({ ok: false, error: String(e?.message || e) });
    process.exit(1);
  }
}

if (EXPORT_MODE) {
  exportRoomKeysChild();
} else {
  main().catch((e) => {
    console.error(`COMMS fatal ${e?.stack || e}`);
    process.exit(1);
  });
}
