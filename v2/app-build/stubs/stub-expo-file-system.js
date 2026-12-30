// SevynOS — expo-file-system backed by the host's per-app document
// directory (v2/rn/host/secure-store.h AppFiles via Sevyn.appFile*).
//
// Wave B parity (RN-GAP-AUDIT-20261230 §5): downloadAsync used to
// resolve {status:200} without downloading, readDirectoryAsync
// always [], makeDirectoryAsync/Directory.create/delete no-ops,
// Directory.exists always true, disk storage always 0, and
// encoding/position/length were ignored with base64 writes not
// byte-exact. All of those silent fakes are gone: every API below
// either does the real work or rejects/throws
// ERR_SEVYNOS_UNSUPPORTED (see unsupported.js).
//
// Storage model. Uris are sevyn-app://documents/<relative> (cache:
// sevyn-app://cache/...); the host re-validates every relative
// path, so a bundle cannot escape its own directory. The host
// appFile API carries JS strings (UTF-8 on disk) and there is no
// byte-read verb, so binary content is stored byte-exact through
// the API as follows: content that is valid UTF-8 text is stored
// raw (existing files, JSON profiles, sqlite stay plain text);
// anything else is stored as a base64 envelope with a NUL-prefixed
// marker no text write can collide with (a text write starting
// with the marker is enveloped too). Reads decode the envelope,
// so base64/Uint8Array/download round-trips are byte-exact and
// info.size reports the real byte count. Named limit: the
// on-disk bytes of a non-UTF8 file are the envelope, not the raw
// bytes, until the host grows a byte API — external path
// consumers should go through this module (expo-image does).
// Files copied in raw from device media (appFileCopyFrom) are
// flagged in the index; reading a flagged binary file back
// through the text API would corrupt it, so that read rejects
// ERR_SEVYNOS_UNSUPPORTED instead of returning lossy bytes
// (text-extension copies read normally).
//
// Directories. The host has no app-file list/mkdir verb, so this
// module maintains an index file (.sevyn-fs-index.json, hidden
// from listings, reserved) recording directories and files it
// creates/writes. Async listing/info/delete also consult the
// real filesystem through the sevyn CLI (`sevyn files
// list/stat/delete/volumes` via Sevyn.execAsync, cli.exec
// permission) and union the result with the index, so files that
// predate the index are seen when the CLI is available. When
// neither source can answer (unknown directory, no CLI), the
// call rejects loudly rather than returning []/true/0.
// getFreeDiskStorageAsync/getTotalDiskCapacityAsync parse
// `sevyn files volumes` (statvfs) for the /data volume and
// reject when the CLI is unavailable or denied.
//
// No host (Node harness): an in-memory map keeps within-launch
// round-trips working with the same semantics; disk-storage
// queries still reject (there is no disk to report). On device
// the host is always present and failures throw.
"use strict";
const { unsupportedError, warnUnsupported } = require("./unsupported");

const DOCUMENT_URI = "sevyn-app://documents/";
const CACHE_URI = "sevyn-app://cache/";
const INDEX_REL = ".sevyn-fs-index.json";
const ENVELOPE_MARKER = "\u0000sevyn-fs-b64-v1:";
const TEXT_EXTS = new Set([
  "txt",
  "text",
  "json",
  "md",
  "markdown",
  "csv",
  "tsv",
  "xml",
  "html",
  "htm",
  "css",
  "js",
  "ts",
  "log",
  "yaml",
  "yml",
  "toml",
  "ini",
  "svg",
]);
const memory = new Map();

function sevynGlobal() {
  return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : null;
}
function hostMode() {
  const s = sevynGlobal();
  return !!(
    s &&
    (typeof s.appFileRead === "function" || typeof s.appFileWrite === "function")
  );
}
function hostVerb(name) {
  const s = sevynGlobal();
  if (s && typeof s[name] === "function") return s[name].bind(s);
  if (hostMode())
    throw unsupportedError(
      "expo-file-system host verb Sevyn." + name + " (older SevynOS)",
    );
  return null;
}

const warnedOnce = new Set();
function warnOnce(what) {
  if (warnedOnce.has(what)) return;
  warnedOnce.add(what);
  if (typeof console !== "undefined" && console.error)
    console.error("[SevynOS expo-file-system] " + what);
}
function fsError(message, code) {
  const e = new Error(message);
  e.code = code || "ERR_FILESYSTEM";
  return e;
}
function notFound(uri) {
  return fsError("expo-file-system: no such file or directory: " + uri, "ENOENT");
}

// --- byte codecs (no TextEncoder/atob assumptions) --------------

function utf8Encode(str) {
  const bytes = [];
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else cp = 0xfffd;
    } else if (cp >= 0xdc00 && cp <= 0xdfff) cp = 0xfffd;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000)
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  return new Uint8Array(bytes);
}

// Strict UTF-8 decode; fatal:true returns null on any invalid
// sequence (overlong, surrogate, out of range, truncated).
function utf8Decode(bytes, fatal) {
  let out = "";
  let i = 0;
  const bad = () => {
    if (fatal) return null;
    out += "\ufffd";
    i++;
    return undefined;
  };
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i++;
      continue;
    }
    let cp, extra, min;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      cp = b0 & 0x1f;
      extra = 1;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      cp = b0 & 0x0f;
      extra = 2;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      cp = b0 & 0x07;
      extra = 3;
      min = 0x10000;
    } else {
      const r = bad();
      if (r === null) return null;
      continue;
    }
    if (i + extra >= bytes.length) {
      if (fatal) return null;
      out += "\ufffd";
      break;
    }
    let ok = true;
    for (let j = 1; j <= extra; j++) {
      const bj = bytes[i + j];
      if (bj < 0x80 || bj > 0xbf) {
        ok = false;
        break;
      }
      cp = (cp << 6) | (bj & 0x3f);
    }
    if (!ok || cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      const r = bad();
      if (r === null) return null;
      continue;
    }
    i += extra + 1;
    if (cp < 0x10000) out += String.fromCharCode(cp);
    else {
      const v = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
    }
  }
  return out;
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64Encode(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_CHARS[a >> 2];
    out += B64_CHARS[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? B64_CHARS[((b & 15) << 2) | (c >> 6)] : "=";
    out += i + 2 < bytes.length ? B64_CHARS[c & 63] : "=";
  }
  return out;
}
function base64Decode(str) {
  let s = String(str).replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (s.length % 4 === 1)
    throw fsError("expo-file-system: invalid base64 length", "ERR_INVALID_BASE64");
  while (s.length % 4) s += "=";
  const bytes = [];
  for (let i = 0; i < s.length; i += 4) {
    const vals = [];
    let pad = 0;
    for (let j = 0; j < 4; j++) {
      const ch = s[i + j];
      if (ch === "=") {
        if (i + 4 !== s.length)
          throw fsError("expo-file-system: invalid base64 padding", "ERR_INVALID_BASE64");
        pad++;
        vals.push(0);
      } else {
        if (pad > 0)
          throw fsError("expo-file-system: invalid base64 padding", "ERR_INVALID_BASE64");
        const v = B64_CHARS.indexOf(ch);
        if (v === -1)
          throw fsError(
            "expo-file-system: invalid base64 character " + JSON.stringify(ch),
            "ERR_INVALID_BASE64",
          );
        vals.push(v);
      }
    }
    if (pad > 2)
      throw fsError("expo-file-system: invalid base64 padding", "ERR_INVALID_BASE64");
    bytes.push((vals[0] << 2) | (vals[1] >> 4));
    if (pad < 2) bytes.push(((vals[1] & 15) << 4) | (vals[2] >> 2));
    if (pad < 1) bytes.push(((vals[2] & 3) << 6) | vals[3]);
  }
  return new Uint8Array(bytes);
}

// MD5 (RFC 1321) for getInfoAsync({md5}) / downloadAsync({md5}).
function md5Hex(bytes) {
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14,
    20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11,
    16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = [];
  for (let i = 0; i < 64; i++) K.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));
  const origLen = bytes.length;
  const paddedLen = (((origLen + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(paddedLen);
  msg.set(bytes);
  msg[origLen] = 0x80;
  const bitLen = origLen * 8;
  for (let i = 0; i < 4; i++) msg[paddedLen - 8 + i] = (bitLen >>> (8 * i)) & 255;
  const bitLenHi = Math.floor(origLen / 536870912);
  for (let i = 0; i < 4; i++) msg[paddedLen - 4 + i] = (bitLenHi >>> (8 * i)) & 255;
  let a0 = 0x67452301,
    b0 = 0xefcdab89,
    c0 = 0x98badcfe,
    d0 = 0x10325476;
  const rotl = (x, c) => (x << c) | (x >>> (32 - c));
  for (let chunk = 0; chunk < paddedLen; chunk += 64) {
    const M = [];
    for (let i = 0; i < 16; i++) {
      const o = chunk + i * 4;
      M.push(msg[o] | (msg[o + 1] << 8) | (msg[o + 2] << 16) | (msg[o + 3] << 24));
    }
    let A = a0,
      B = b0,
      C = c0,
      D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sum = (A + F + K[i] + M[g]) | 0;
      A = D;
      D = C;
      C = B;
      B = (B + rotl(sum, S[i])) | 0;
    }
    a0 = (a0 + A) | 0;
    b0 = (b0 + B) | 0;
    c0 = (c0 + C) | 0;
    d0 = (d0 + D) | 0;
  }
  const hexWord = (w) => {
    let out = "";
    for (let i = 0; i < 4; i++) {
      const byte = (w >>> (8 * i)) & 255;
      out += (byte < 16 ? "0" : "") + byte.toString(16);
    }
    return out;
  };
  return hexWord(a0) + hexWord(b0) + hexWord(c0) + hexWord(d0);
}

// --- paths --------------------------------------------------------

function normalizeRel(rel, uriForError) {
  const parts = [];
  for (const rawPart of String(rel).split("/")) {
    if (rawPart === "" || rawPart === ".") continue;
    let part = rawPart;
    try {
      part = decodeURIComponent(rawPart);
    } catch (e) {
      /* keep the raw segment */
    }
    if (part === "..") {
      if (!parts.length)
        throw fsError(
          "expo-file-system: path escapes the app directory: " + uriForError,
          "ERR_INVALID_PATH",
        );
      parts.pop();
    } else if (part.indexOf("/") !== -1 || part.indexOf("\u0000") !== -1) {
      throw fsError(
        "expo-file-system: invalid path segment in " + uriForError,
        "ERR_INVALID_PATH",
      );
    } else parts.push(part);
  }
  return parts.join("/");
}

// Uri -> host relative path. Accepts the document/cache uris this
// module hands out, plus bare relative paths. file:// device paths
// and other schemes are handled (or rejected loudly) by callers.
function toRelative(uri) {
  const s = String(uri);
  if (s.startsWith(DOCUMENT_URI)) return normalizeRel(s.slice(DOCUMENT_URI.length), s);
  if (s === DOCUMENT_URI.slice(0, -1)) return "";
  if (s.startsWith(CACHE_URI))
    return normalizeRel(".cache/" + s.slice(CACHE_URI.length), s);
  if (s === CACHE_URI.slice(0, -1)) return ".cache";
  if (/^[a-z][a-z0-9+.-]*:/i.test(s))
    throw unsupportedError("expo-file-system path " + s.split(":")[0] + "://");
  if (s.startsWith("/")) throw unsupportedError("expo-file-system absolute path " + s);
  return normalizeRel(s, s);
}
function uriForRel(rel, isDirectory) {
  let uri;
  if (rel === ".cache") uri = CACHE_URI;
  else if (rel.startsWith(".cache/")) uri = CACHE_URI + rel.slice(7);
  else uri = DOCUMENT_URI + rel;
  if (isDirectory && !uri.endsWith("/")) uri += "/";
  return uri;
}
function parentRel(rel) {
  const slash = rel.lastIndexOf("/");
  return slash === -1 ? "" : rel.slice(0, slash);
}
function baseName(rel) {
  const slash = rel.lastIndexOf("/");
  return slash === -1 ? rel : rel.slice(slash + 1);
}
function extensionOf(name) {
  const dot = String(name).lastIndexOf(".");
  return dot <= 0
    ? ""
    : String(name)
        .slice(dot + 1)
        .toLowerCase();
}
function joinParts(parts) {
  const strs = parts.map((p) => (p && typeof p === "object" ? p.uri || "" : String(p)));
  let joined = strs[0] || "";
  for (let i = 1; i < strs.length; i++) {
    if (!strs[i]) continue;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(strs[i])) joined = strs[i];
    else joined = joined.replace(/\/?$/, "/") + strs[i].replace(/^\//, "");
  }
  return joined.replace(/([^:])\/{2,}/g, "$1/");
}
function guardReserved(rel, uri) {
  if (rel === INDEX_REL)
    throw unsupportedError("expo-file-system reserved index path " + (uri || rel));
}

// --- raw storage + index ------------------------------------------

function rawRead(rel) {
  const read = hostVerb("appFileRead");
  if (read) {
    const data = read(rel);
    return data == null ? null : String(data);
  }
  return memory.has(rel) ? memory.get(rel) : null;
}
function rawWrite(rel, stored) {
  const write = hostVerb("appFileWrite");
  if (write) {
    write(rel, stored);
    return;
  }
  memory.set(rel, stored);
}
function rawDelete(rel) {
  const del = hostVerb("appFileDelete");
  if (del) {
    del(rel);
    return;
  }
  memory.delete(rel);
}
function rawInfo(rel) {
  const s = sevynGlobal();
  const info = s && typeof s.appFileInfo === "function" ? s.appFileInfo.bind(s) : null;
  if (info) {
    const result = info(rel) || {};
    return {
      exists: !!result.exists,
      size: result.size || 0,
      modificationTime: result.modificationTime || 0,
    };
  }
  if (hostMode()) {
    // Older host without appFileInfo: derive existence/size from
    // the content; modificationTime is genuinely unknown (0).
    warnOnce("Sevyn.appFileInfo missing; modificationTime unavailable.");
    const stored = rawRead(rel);
    return {
      exists: stored != null,
      size: stored != null ? utf8Encode(stored).length : 0,
      modificationTime: 0,
    };
  }
  const stored = memory.get(rel);
  return {
    exists: stored != null,
    size: stored != null ? utf8Encode(stored).length : 0,
    modificationTime: 0,
  };
}

let indexCache = null;
let indexCacheRaw = undefined;
function loadIndex() {
  const raw = rawRead(INDEX_REL);
  if (indexCache && raw === indexCacheRaw) return indexCache;
  const index = { dirs: new Set(), files: new Map() };
  if (raw != null && raw !== "") {
    try {
      const parsed = JSON.parse(raw);
      for (const d of parsed.dirs || []) index.dirs.add(String(d));
      for (const rel of Object.keys(parsed.files || {}))
        index.files.set(rel, parsed.files[rel] || {});
    } catch (e) {
      warnOnce(
        "index file is corrupt and was ignored; directory listings " +
          "fall back to the sevyn CLI where available.",
      );
    }
  }
  indexCache = index;
  indexCacheRaw = raw;
  return index;
}
function saveIndex() {
  const index = loadIndex();
  const files = {};
  for (const [rel, meta] of index.files) files[rel] = meta;
  const raw = JSON.stringify({
    v: 1,
    dirs: Array.from(index.dirs).sort(),
    files,
  });
  rawWrite(INDEX_REL, raw);
  indexCacheRaw = raw;
  if (typeof execListSyncCache !== "undefined") execListSyncCache.clear();
}
function recordParents(rel) {
  const index = loadIndex();
  let dir = parentRel(rel);
  while (dir) {
    index.dirs.add(dir);
    dir = parentRel(dir);
  }
}
function recordFile(rel, meta) {
  const index = loadIndex();
  recordParents(rel);
  index.files.set(rel, meta || {});
  index.dirs.delete(rel);
  saveIndex();
}
function recordDir(rel, withParents) {
  const index = loadIndex();
  if (rel) index.dirs.add(rel);
  if (withParents) recordParents(rel + "/x");
  saveIndex();
}
function forgetFile(rel) {
  const index = loadIndex();
  if (index.files.delete(rel)) saveIndex();
}
function forgetTree(rel) {
  const index = loadIndex();
  const prefix = rel ? rel + "/" : "";
  let changed = false;
  for (const key of Array.from(index.files.keys()))
    if (key === rel || key.startsWith(prefix)) {
      index.files.delete(key);
      changed = true;
    }
  for (const key of Array.from(index.dirs))
    if (key === rel || key.startsWith(prefix)) {
      index.dirs.delete(key);
      changed = true;
    }
  if (changed) saveIndex();
}
function indexChildren(rel) {
  const index = loadIndex();
  const prefix = rel ? rel + "/" : "";
  const children = new Map(); // name -> "f"|"d"
  const consider = (key, type) => {
    if (key === INDEX_REL) return;
    if (prefix && !key.startsWith(prefix)) return;
    const rest = key.slice(prefix.length);
    if (!rest) return;
    const slash = rest.indexOf("/");
    if (slash === -1) {
      if (!children.has(rest) || type === "f") children.set(rest, type);
    } else {
      const name = rest.slice(0, slash);
      if (!children.has(name)) children.set(name, "d");
    }
  };
  for (const key of index.files.keys()) consider(key, "f");
  for (const key of index.dirs) consider(key, "d");
  if (!hostMode()) for (const key of memory.keys()) consider(key, "f");
  if (!rel) children.delete(".cache");
  return children;
}
function isKnownDir(rel) {
  if (rel === "" || rel === ".cache") return true;
  const index = loadIndex();
  if (index.dirs.has(rel)) return true;
  // Implicit parent of a known file/dir.
  const prefix = rel + "/";
  for (const key of index.files.keys()) if (key.startsWith(prefix)) return true;
  for (const key of index.dirs) if (key.startsWith(prefix)) return true;
  if (!hostMode())
    for (const key of memory.keys()) if (key.startsWith(prefix)) return true;
  return false;
}

// --- sevyn CLI (real filesystem truth when cli.exec is granted) --

function quote(s) {
  return (
    '"' +
    String(s)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\$/g, "\\$")
      .replace(/`/g, "\\`") +
    '"'
  );
}
function realPathForRel(rel) {
  const s = sevynGlobal();
  const appId = s && typeof s.appId === "string" ? s.appId : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(appId)) return null;
  return "/data/sevyn/app-data/" + appId + "/files" + (rel ? "/" + rel : "");
}
// Returns {code, body} or null when no exec surface exists.
// Permission denial is {code:-1, denied:true}.
function parseExec(raw) {
  const text = String(raw == null ? "" : raw);
  if (text.startsWith("ERR"))
    return {
      code: -1,
      body: text,
      denied: /permission denied/i.test(text),
    };
  const nl = text.indexOf("\n");
  const code = nl === -1 ? parseInt(text, 10) : parseInt(text.slice(0, nl), 10);
  if (!Number.isFinite(code)) return { code: 0, body: text };
  return { code, body: nl === -1 ? "" : text.slice(nl + 1) };
}
function execAsyncCmd(cmd) {
  const s = sevynGlobal();
  if (s && typeof s.execAsync === "function")
    return Promise.resolve()
      .then(() => s.execAsync(cmd))
      .then(parseExec, (e) => parseExec(String((e && e.message) || e)));
  if (s && typeof s.exec === "function")
    return Promise.resolve().then(() => parseExec(s.exec(cmd)));
  return Promise.resolve(null);
}
function execSyncCmd(cmd) {
  const s = sevynGlobal();
  if (s && typeof s.exec === "function") {
    try {
      return parseExec(s.exec(cmd));
    } catch (e) {
      return parseExec(String((e && e.message) || e));
    }
  }
  return null;
}
function parseListBody(body) {
  const out = new Map();
  for (const line of String(body || "").split("\n")) {
    if (!line) continue;
    const m = line.match(/^([fdl?]) (.*)$/);
    if (m) out.set(m[2], m[1] === "d" ? "d" : "f");
  }
  return out;
}
async function execListDir(rel) {
  const real = realPathForRel(rel);
  if (!real) return null;
  const result = await execAsyncCmd("sevyn files list " + quote(real));
  if (!result || result.code !== 0) return null;
  return parseListBody(result.body);
}
const execListSyncCache = new Map();
function execListDirSync(rel) {
  const cached = execListSyncCache.get(rel);
  if (cached && Date.now() - cached.at < 1000) return cached.value;
  const real = realPathForRel(rel);
  let value = null;
  if (real) {
    const result = execSyncCmd("sevyn files list " + quote(real));
    if (result && result.code === 0) value = parseListBody(result.body);
  }
  execListSyncCache.set(rel, { at: Date.now(), value });
  return value;
}
async function execStat(rel) {
  const real = realPathForRel(rel);
  if (!real) return null;
  const result = await execAsyncCmd("sevyn files stat " + quote(real));
  if (!result || result.code !== 0) return null;
  const parts = String(result.body || "")
    .trim()
    .split("\t");
  if (parts.length < 4) return null;
  const size = Number(parts[0]);
  if (!Number.isFinite(size) || size < 0) return null;
  return {
    size,
    modificationTime: Number(parts[1]) || 0,
    type: parts[2],
  };
}

// --- byte-exact file content --------------------------------------

function storedToBytes(stored) {
  if (stored.startsWith(ENVELOPE_MARKER))
    return base64Decode(stored.slice(ENVELOPE_MARKER.length));
  return utf8Encode(stored);
}
function bytesToStored(bytes) {
  const text = utf8Decode(bytes, true);
  if (text !== null && !text.startsWith(ENVELOPE_MARKER)) return text;
  return ENVELOPE_MARKER + base64Encode(bytes);
}
function isRawBinary(rel) {
  const meta = loadIndex().files.get(rel);
  return !!(meta && meta.raw) && !TEXT_EXTS.has(extensionOf(rel));
}
function readBytesSync(uri) {
  const rel = toRelative(uri);
  guardReserved(rel, uri);
  const stored = rawRead(rel);
  if (stored == null) throw notFound(uri);
  if (isRawBinary(rel))
    throw unsupportedError(
      "expo-file-system reading raw device-copied binary file " +
        uri +
        " through the host text API (no byte-read verb; bytes would corrupt)",
    );
  return storedToBytes(stored);
}
function writeBytesSync(uri, bytes) {
  const rel = toRelative(uri);
  guardReserved(rel, uri);
  if (rel === "" || rel === ".cache")
    throw fsError("expo-file-system: cannot write to a directory: " + uri);
  const stored = bytesToStored(bytes);
  rawWrite(rel, stored);
  recordFile(rel, {
    size: bytes.length,
    storedSize: utf8Encode(stored).length,
    env: stored.startsWith(ENVELOPE_MARKER) ? 1 : 0,
  });
}
function writeTextSync(uri, text) {
  const rel = toRelative(uri);
  guardReserved(rel, uri);
  if (rel === "" || rel === ".cache")
    throw fsError("expo-file-system: cannot write to a directory: " + uri);
  const s = String(text);
  if (s.startsWith(ENVELOPE_MARKER)) {
    writeBytesSync(uri, utf8Encode(s));
    return;
  }
  rawWrite(rel, s);
  recordFile(rel, { size: utf8Encode(s).length, storedSize: utf8Encode(s).length });
}
function sliceBytes(bytes, options) {
  const opts = options || {};
  let position = opts.position;
  let length = opts.length;
  if (position !== undefined && (!Number.isFinite(position) || position < 0))
    throw fsError("expo-file-system: invalid position " + position);
  if (length !== undefined && (!Number.isFinite(length) || length < 0))
    throw fsError("expo-file-system: invalid length " + length);
  position = position === undefined ? 0 : Math.floor(position);
  if (position >= bytes.length) return new Uint8Array(0);
  const end =
    length === undefined
      ? bytes.length
      : Math.min(bytes.length, position + Math.floor(length));
  return bytes.slice(position, end);
}
function readAsStringSync(uri, options) {
  const opts = options || {};
  const encoding = opts.encoding || "utf8";
  if (encoding !== "utf8" && encoding !== "base64")
    throw unsupportedError("expo-file-system encoding " + JSON.stringify(encoding));
  const bytes = sliceBytes(readBytesSync(uri), opts);
  return encoding === "base64" ? base64Encode(bytes) : utf8Decode(bytes, false);
}
function writeAsStringSync(uri, contents, options) {
  const opts = options || {};
  const encoding = opts.encoding || "utf8";
  if (encoding === "base64") {
    writeBytesSync(uri, base64Decode(String(contents)));
    return;
  }
  if (encoding !== "utf8")
    throw unsupportedError("expo-file-system encoding " + JSON.stringify(encoding));
  writeTextSync(uri, contents);
}

// Byte-exact copy of a device file (file:///data/...) into the
// app's files dir via Sevyn.appFileCopyFrom. The host allowlists
// media roots and streams the copy. Older nightlies lack the
// verb: throw honestly rather than corrupting media through the
// text API.
function copyFromDeviceFile(fromUri, toUri) {
  const src = decodeURIComponent(String(fromUri).replace(/^file:\/\//, ""));
  const rel = toRelative(toUri);
  guardReserved(rel, toUri);
  const s = sevynGlobal();
  if (!s || typeof s.appFileCopyFrom !== "function")
    throw unsupportedError(
      "expo-file-system copying device media (Sevyn.appFileCopyFrom missing)",
    );
  const result = s.appFileCopyFrom(src, rel);
  if (result === false || result == null)
    throw fsError("expo-file-system: copy from " + src + " was refused");
  const size =
    result && typeof result === "object" && typeof result.size === "number"
      ? result.size
      : rawInfo(rel).size;
  recordFile(rel, { size, storedSize: size, raw: 1 });
  return result;
}

function infoSync(uri) {
  const rel = toRelative(uri);
  const index = loadIndex();
  const meta = index.files.get(rel);
  const raw = rawInfo(rel);
  const knownDir = isKnownDir(rel);
  if (raw.exists) {
    let size = raw.size;
    if (
      meta &&
      typeof meta.size === "number" &&
      (meta.raw || meta.storedSize === raw.size)
    )
      size = meta.size;
    else if (!meta || !meta.raw) {
      // Unknown or enveloped file: derive the real byte count.
      const stored = rawRead(rel);
      if (stored != null && stored.startsWith(ENVELOPE_MARKER))
        size = base64Decode(stored.slice(ENVELOPE_MARKER.length)).length;
    }
    return {
      exists: true,
      isDirectory: false,
      uri: String(uri),
      size,
      modificationTime: raw.modificationTime || 0,
    };
  }
  if (knownDir) {
    let size = 0;
    const prefix = rel ? rel + "/" : "";
    for (const [key, m] of index.files)
      if (key.startsWith(prefix) && typeof m.size === "number") size += m.size;
    return {
      exists: true,
      isDirectory: true,
      uri: String(uri),
      size,
      modificationTime: raw.modificationTime || 0,
    };
  }
  return {
    exists: false,
    isDirectory: false,
    uri: String(uri),
    size: 0,
    modificationTime: 0,
  };
}

async function infoAsync(uri, options) {
  const opts = options || {};
  if (String(uri).startsWith("file://")) {
    const scan = require("./media-scan.js");
    const path = decodeURIComponent(String(uri).replace(/^file:\/\//, ""));
    const info = await scan.statOne(path);
    const result = {
      exists: !!info,
      isDirectory: !!info && info.type === "d",
      uri: String(uri),
      size: info ? info.size : 0,
      modificationTime: info ? info.mtime : 0,
    };
    if (opts.md5 && result.exists && !result.isDirectory)
      throw unsupportedError("expo-file-system md5 of a device file (no byte-read verb)");
    return result;
  }
  let result = infoSync(uri);
  if (!result.exists) {
    // A directory that predates the index: ask the real fs.
    const rel = toRelative(uri);
    const stat = await execStat(rel);
    if (stat)
      result = {
        exists: true,
        isDirectory: stat.type === "d",
        uri: String(uri),
        size: stat.type === "d" ? result.size : stat.size,
        modificationTime: stat.modificationTime,
      };
  }
  if (opts.md5 && result.exists && !result.isDirectory)
    result.md5 = md5Hex(readBytesSync(uri));
  return result;
}

// --- directories / delete ------------------------------------------

function makeDirectorySync(uri, options) {
  const opts = options || {};
  const rel = toRelative(uri);
  if (rel === "" || rel === ".cache") return; // roots always exist
  guardReserved(rel, uri);
  if (infoSync(uri).exists && !isKnownDir(rel))
    throw fsError("expo-file-system: a file exists at " + uri);
  const parent = parentRel(rel);
  if (!opts.intermediates && parent && !isKnownDir(parent))
    throw notFound(uriForRel(parent, true));
  recordDir(rel, !!opts.intermediates);
  // Best-effort real empty directory so CLI listings see it even
  // without the index union. Failure is warned, not fatal: the
  // index + host parent auto-create keep FS semantics real.
  const real = realPathForRel(rel);
  const base = realPathForRel("");
  if (real && base && sevynGlobal() && typeof sevynGlobal().exec === "function") {
    let current = base;
    execSyncCmd("sevyn files mkdir " + quote(current));
    for (const part of rel.split("/")) {
      current += "/" + part;
      execSyncCmd("sevyn files mkdir " + quote(current));
    }
  }
}
async function makeDirectoryAsync(uri, options) {
  makeDirectorySync(uri, options);
  const rel = toRelative(uri);
  const real = realPathForRel(rel);
  const base = realPathForRel("");
  if (
    real &&
    base &&
    rel &&
    !(sevynGlobal() && typeof sevynGlobal().exec === "function")
  ) {
    let current = base;
    await execAsyncCmd("sevyn files mkdir " + quote(current));
    for (const part of rel.split("/")) {
      current += "/" + part;
      await execAsyncCmd("sevyn files mkdir " + quote(current));
    }
  }
}

function deleteSyncInternal(uri, options) {
  const opts = options || {};
  const rel = toRelative(uri);
  if (rel === "" || rel === ".cache")
    throw unsupportedError("expo-file-system deleting the document/cache root");
  guardReserved(rel, uri);
  const info = infoSync(uri);
  if (!info.exists) {
    if (opts.idempotent) return;
    throw notFound(uri);
  }
  if (!info.isDirectory) {
    rawDelete(rel);
    forgetFile(rel);
    return;
  }
  // Directory: remove every known descendant, then the real dir
  // when the CLI is available (covers pre-index contents).
  const index = loadIndex();
  const prefix = rel + "/";
  for (const key of Array.from(index.files.keys()))
    if (key.startsWith(prefix)) rawDelete(key);
  if (!hostMode())
    for (const key of Array.from(memory.keys()))
      if (key.startsWith(prefix)) memory.delete(key);
  const real = realPathForRel(rel);
  let cliDeleted = false;
  if (real) {
    const result = execSyncCmd("sevyn files delete " + quote(real));
    cliDeleted = !!result && result.code === 0;
  }
  if (!cliDeleted && hostMode())
    warnOnce(
      "directory delete removed index-known contents of " +
        uri +
        "; pre-index contents need the sevyn CLI (cli.exec) to remove.",
    );
  forgetTree(rel);
}
async function deleteAsyncInternal(uri, options) {
  const opts = options || {};
  const rel = toRelative(uri);
  if (rel === "" || rel === ".cache")
    throw unsupportedError("expo-file-system deleting the document/cache root");
  guardReserved(rel, uri);
  const info = await infoAsync(uri);
  if (!info.exists) {
    if (opts.idempotent) return;
    throw notFound(uri);
  }
  if (!info.isDirectory) {
    rawDelete(rel);
    forgetFile(rel);
    return;
  }
  const real = realPathForRel(rel);
  if (real) {
    const result = await execAsyncCmd("sevyn files delete " + quote(real));
    if (result && result.code === 0) {
      forgetTree(rel);
      return;
    }
  }
  deleteSyncInternal(uri, { idempotent: true });
}

async function readDirectoryAsyncInternal(uri) {
  const rel = toRelative(uri);
  const children = indexChildren(rel);
  const execChildren = await execListDir(rel);
  if (execChildren)
    for (const [name, type] of execChildren) {
      if (!name || name === INDEX_REL) continue;
      if (!rel && name === ".cache") continue;
      if (!children.has(name)) children.set(name, type);
    }
  if (!execChildren && !isKnownDir(rel) && hostMode())
    throw unsupportedError(
      "expo-file-system listing unknown directory " +
        uri +
        " (no index record and sevyn CLI unavailable/denied)",
    );
  if (!isKnownDir(rel) && !execChildren) throw notFound(uri);
  return Array.from(children.keys()).sort();
}
function listDirectorySync(uri) {
  const rel = toRelative(uri);
  const children = indexChildren(rel);
  const execChildren = execListDirSync(rel);
  if (execChildren)
    for (const [name, type] of execChildren) {
      if (!name || name === INDEX_REL) continue;
      if (!rel && name === ".cache") continue;
      if (!children.has(name)) children.set(name, type);
    }
  if (!isKnownDir(rel) && !execChildren) throw notFound(uri);
  return children;
}

// --- copy / move ----------------------------------------------------

async function copyFileAsyncInternal(fromUri, toUri) {
  if (String(fromUri).startsWith("file://")) {
    copyFromDeviceFile(fromUri, toUri);
    return;
  }
  if (String(toUri).startsWith("file://"))
    throw unsupportedError("expo-file-system copying to a device path " + toUri);
  const fromRel = toRelative(fromUri);
  if (isRawBinary(fromRel)) {
    // Byte-exact path for raw copies: CLI copy of the real files.
    const fromReal = realPathForRel(fromRel);
    const toReal = realPathForRel(toRelative(toUri));
    if (fromReal && toReal) {
      await makeDirectoryAsync(uriForRel(parentRel(toRelative(toUri)), true), {
        intermediates: true,
      });
      const result = await execAsyncCmd(
        "sevyn files copy " + quote(fromReal) + " " + quote(toReal),
      );
      if (result && result.code === 0) {
        const meta = loadIndex().files.get(fromRel) || {};
        recordFile(toRelative(toUri), { ...meta, raw: 1 });
        return;
      }
    }
    throw unsupportedError(
      "expo-file-system copying raw binary file " +
        fromUri +
        " (needs sevyn CLI cli.exec)",
    );
  }
  writeBytesSync(toUri, readBytesSync(fromUri));
}
async function copyAsyncInternal(fromUri, toUri) {
  const info = await infoAsync(fromUri);
  if (!info.exists) throw notFound(fromUri);
  if (!info.isDirectory) {
    await copyFileAsyncInternal(fromUri, toUri);
    return;
  }
  await makeDirectoryAsync(toUri, { intermediates: true });
  const names = await readDirectoryAsyncInternal(fromUri);
  for (const name of names) {
    const childFrom = String(fromUri).replace(/\/?$/, "/") + name;
    const childTo = String(toUri).replace(/\/?$/, "/") + name;
    await copyAsyncInternal(childFrom, childTo);
  }
}
async function moveAsyncInternal(fromUri, toUri) {
  await copyAsyncInternal(fromUri, toUri);
  await deleteAsyncInternal(fromUri, { idempotent: false });
}
function copySyncInternal(fromUri, toUri) {
  if (String(fromUri).startsWith("file://")) {
    copyFromDeviceFile(fromUri, toUri);
    return;
  }
  if (String(toUri).startsWith("file://"))
    throw unsupportedError("expo-file-system copying to a device path " + toUri);
  const info = infoSync(fromUri);
  if (!info.exists) throw notFound(fromUri);
  if (!info.isDirectory) {
    if (isRawBinary(toRelative(fromUri)))
      throw unsupportedError(
        "expo-file-system synchronous copy of raw binary file " +
          fromUri +
          " (use copyAsync with sevyn CLI)",
      );
    writeBytesSync(toUri, readBytesSync(fromUri));
    return;
  }
  makeDirectorySync(toUri, { intermediates: true });
  for (const [name] of listDirectorySync(fromUri))
    copySyncInternal(
      String(fromUri).replace(/\/?$/, "/") + name,
      String(toUri).replace(/\/?$/, "/") + name,
    );
}

// --- File / Directory (new expo API) --------------------------------

class FileHandle {
  constructor(file, bytes) {
    this._file = file;
    this._bytes = bytes;
    this.offset = 0;
    this._closed = false;
  }
  get size() {
    return this._bytes.length;
  }
  readBytes(length) {
    if (this._closed) throw fsError("expo-file-system: FileHandle is closed");
    const start = Math.min(this.offset, this._bytes.length);
    const end =
      length === undefined
        ? this._bytes.length
        : Math.min(this._bytes.length, start + Math.max(0, Math.floor(length)));
    const out = this._bytes.slice(start, end);
    this.offset = end;
    return out;
  }
  writeBytes(bytes) {
    if (this._closed) throw fsError("expo-file-system: FileHandle is closed");
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const start = this.offset;
    const needed = start + data.length;
    if (needed > this._bytes.length) {
      const grown = new Uint8Array(needed);
      grown.set(this._bytes);
      this._bytes = grown;
    }
    this._bytes.set(data, start);
    this.offset = needed;
    writeBytesSync(this._file.uri, this._bytes);
  }
  close() {
    this._closed = true;
  }
}

class File {
  constructor(...parts) {
    this.uri = joinParts(parts);
  }
  get name() {
    return baseName(toRelativeSafe(this.uri));
  }
  get extension() {
    const ext = extensionOf(this.name);
    return ext ? "." + ext : "";
  }
  get parentDirectory() {
    const rel = toRelativeSafe(this.uri);
    if (!rel) return null;
    return new Directory(uriForRel(parentRel(rel), true));
  }
  get exists() {
    if (String(this.uri).startsWith("file://")) return deviceFileExistsSync(this.uri);
    const info = infoSync(this.uri);
    return info.exists && !info.isDirectory;
  }
  get size() {
    if (String(this.uri).startsWith("file://")) {
      const stat = deviceStatSync(this.uri);
      return stat ? stat.size : null;
    }
    const info = infoSync(this.uri);
    return info.exists && !info.isDirectory ? info.size : null;
  }
  get modificationTime() {
    const info = infoSync(this.uri);
    return info.exists ? info.modificationTime : null;
  }
  get md5() {
    return this.exists ? md5Hex(readBytesSync(this.uri)) : null;
  }
  create(options) {
    const opts = options || {};
    if (this.exists) {
      if (opts.overwrite) {
        writeBytesSync(this.uri, new Uint8Array(0));
        return;
      }
      throw fsError("expo-file-system: file already exists: " + this.uri);
    }
    const parent = parentRel(toRelative(this.uri));
    if (parent && !isKnownDir(parent)) {
      if (opts.intermediates)
        makeDirectorySync(uriForRel(parent, true), { intermediates: true });
      else throw notFound(uriForRel(parent, true));
    }
    writeBytesSync(this.uri, new Uint8Array(0));
  }
  createSync(options) {
    this.create(options);
  }
  write(data, options) {
    const opts = options || {};
    let bytes;
    if (typeof data === "string") {
      if (opts.encoding === "base64") bytes = base64Decode(data);
      else if (opts.encoding && opts.encoding !== "utf8")
        throw unsupportedError(
          "expo-file-system encoding " + JSON.stringify(opts.encoding),
        );
      else if (!opts.append) {
        writeTextSync(this.uri, data);
        return;
      } else bytes = utf8Encode(data);
    } else if (data instanceof Uint8Array) bytes = data;
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data))
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else throw fsError("expo-file-system: File.write expects a string or Uint8Array");
    if (opts.append && this.exists) {
      const existing = readBytesSync(this.uri);
      const joined = new Uint8Array(existing.length + bytes.length);
      joined.set(existing);
      joined.set(bytes, existing.length);
      bytes = joined;
    }
    writeBytesSync(this.uri, bytes);
  }
  writeSync(data, options) {
    this.write(data, options);
  }
  async bytes() {
    return readBytesSync(this.uri);
  }
  bytesSync() {
    return readBytesSync(this.uri);
  }
  async text() {
    return readAsStringSync(this.uri, { encoding: "utf8" });
  }
  textSync() {
    return readAsStringSync(this.uri, { encoding: "utf8" });
  }
  async base64() {
    return readAsStringSync(this.uri, { encoding: "base64" });
  }
  base64Sync() {
    return readAsStringSync(this.uri, { encoding: "base64" });
  }
  // Legacy-shaped helpers kept from the previous module surface.
  async read() {
    return this.text();
  }
  readSync() {
    return this.textSync();
  }
  delete() {
    deleteSyncInternal(this.uri, {});
  }
  deleteSync() {
    this.delete();
  }
  copy(destination) {
    const to =
      destination && typeof destination === "object" ? destination.uri : destination;
    copySyncInternal(this.uri, to);
  }
  copySync(destination) {
    this.copy(destination);
  }
  move(destination) {
    const to =
      destination && typeof destination === "object" ? destination.uri : destination;
    copySyncInternal(this.uri, to);
    deleteSyncInternal(this.uri, {});
    this.uri = String(to);
  }
  moveSync(destination) {
    this.move(destination);
  }
  info() {
    return infoSync(this.uri);
  }
  infoSync() {
    return infoSync(this.uri);
  }
  open() {
    const bytes = this.exists ? readBytesSync(this.uri) : new Uint8Array(0);
    if (!this.exists) writeBytesSync(this.uri, bytes);
    return new FileHandle(this, bytes);
  }
  static async downloadFileAsync(url, destination, options) {
    const destUri =
      destination && typeof destination === "object" ? destination.uri : destination;
    const result = await downloadAsyncInternal(url, destUri, options);
    const file = new File(result.uri);
    file.status = result.status;
    file.headers = result.headers;
    if (result.md5 !== undefined) file.md5Value = result.md5;
    return file;
  }
  static pickFileAsync() {
    return Promise.reject(
      unsupportedError("expo-file-system File.pickFileAsync (use expo-document-picker)"),
    );
  }
}
function toRelativeSafe(uri) {
  try {
    return toRelative(uri);
  } catch (e) {
    return String(uri).replace(/\/$/, "");
  }
}
function deviceStatSync(uri) {
  const path = decodeURIComponent(String(uri).replace(/^file:\/\//, ""));
  const result = execSyncCmd("sevyn files stat " + quote(path));
  if (!result)
    throw unsupportedError(
      "expo-file-system synchronous device-file stat (sevyn CLI unavailable)",
    );
  if (result.code !== 0) return null;
  const parts = String(result.body || "")
    .trim()
    .split("\t");
  if (parts.length < 4 || Number(parts[0]) < 0) return null;
  return {
    size: Number(parts[0]),
    modificationTime: Number(parts[1]) || 0,
    type: parts[2],
  };
}
function deviceFileExistsSync(uri) {
  const stat = deviceStatSync(uri);
  return !!stat && stat.type !== "d";
}

class Directory {
  constructor(...parts) {
    this.uri = joinParts(parts);
    if (!this.uri.endsWith("/")) this.uri += "/";
  }
  get name() {
    return baseName(toRelativeSafe(this.uri));
  }
  get parentDirectory() {
    const rel = toRelativeSafe(this.uri);
    if (!rel) return null;
    return new Directory(uriForRel(parentRel(rel), true));
  }
  get exists() {
    const rel = toRelativeSafe(this.uri);
    if (isKnownDir(rel)) return true;
    // Pre-index directory: ask the real filesystem synchronously
    // when the CLI is available; otherwise false (a not-yet-created
    // directory is the common case for `if (!dir.exists) create()`).
    const children = execListDirSync(rel);
    return children !== null;
  }
  get size() {
    const info = infoSync(this.uri);
    return info.exists && info.isDirectory ? info.size : null;
  }
  create(options) {
    const opts = options || {};
    if (this.exists) {
      if (opts.idempotent || opts.overwrite) return;
      throw fsError("expo-file-system: directory already exists: " + this.uri);
    }
    makeDirectorySync(this.uri, {
      intermediates: opts.intermediates !== false,
    });
  }
  createSync(options) {
    this.create(options);
  }
  delete() {
    deleteSyncInternal(this.uri, {});
  }
  deleteSync() {
    this.delete();
  }
  list() {
    const children = listDirectorySync(this.uri);
    return Array.from(children.entries())
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([name, type]) =>
        type === "d" ? new Directory(this.uri + name) : new File(this.uri + name),
      );
  }
  copy(destination) {
    const to =
      destination && typeof destination === "object" ? destination.uri : destination;
    copySyncInternal(this.uri, to);
  }
  move(destination) {
    const to =
      destination && typeof destination === "object" ? destination.uri : destination;
    copySyncInternal(this.uri, to);
    deleteSyncInternal(this.uri, {});
    this.uri = String(to).replace(/\/?$/, "/");
  }
  info() {
    return infoSync(this.uri);
  }
  static pickDirectoryAsync() {
    return Promise.reject(
      unsupportedError("expo-file-system Directory.pickDirectoryAsync"),
    );
  }
}

const Paths = {
  document: new Directory(DOCUMENT_URI),
  cache: new Directory(CACHE_URI),
  // The bundle directory is not exposed to JS by the host; null
  // (loud TypeError on use) rather than a fabricated path.
  bundle: null,
};
// Tokrah concatenates Paths.document + filename in places (the M6
// stub made it a string). Keep string coercion working.
Paths.document.toString = () => DOCUMENT_URI;
Paths.cache.toString = () => CACHE_URI;

// --- download / upload ----------------------------------------------

function responseHeaders(res) {
  const headers = {};
  const h = res && res.headers;
  if (h && typeof h.forEach === "function")
    h.forEach((value, key) => {
      headers[key] = value;
    });
  else if (h && typeof h === "object")
    for (const key of Object.keys(h)) headers[key] = h[key];
  return headers;
}
function requireFetch(what) {
  if (typeof fetch !== "function")
    throw unsupportedError("expo-file-system " + what + " (fetch unavailable)");
  return fetch;
}
function checkHttpUrl(url, what) {
  if (!/^https?:\/\//i.test(String(url)))
    throw unsupportedError(
      "expo-file-system " + what + " for non-http(s) url " + String(url),
    );
}

// Real download: fetch the bytes and write them byte-exact.
// Resolves {uri,status,headers,md5?} for any HTTP status (the
// body is written, URLSession-style, so callers can inspect error
// pages); network failure rejects and writes nothing.
async function downloadAsyncInternal(url, fileUri, options) {
  const opts = options || {};
  checkHttpUrl(url, "downloadAsync");
  if (opts.sessionType !== undefined && opts.sessionType !== 1)
    warnOnce(
      "downloadAsync background sessionType is not supported; downloading in foreground.",
    );
  if (opts.cache !== undefined)
    warnOnce("downloadAsync cache option is ignored; the response is always fetched.");
  const doFetch = requireFetch("downloadAsync");
  const res = await doFetch(String(url), {
    method: "GET",
    headers: opts.headers || {},
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  writeBytesSync(fileUri, bytes);
  const result = {
    uri: String(fileUri),
    status: res.status,
    headers: responseHeaders(res),
  };
  if (opts.md5) result.md5 = md5Hex(bytes);
  return result;
}

function createDownloadResumable(url, fileUri, options, callback, resumeData) {
  const opts = options || {};
  let controller = null;
  let paused = false;
  let partial = null; // Uint8Array accumulated this run
  let totalExpected = -1;
  const resumeOffset = () => {
    if (partial) return partial.length;
    if (resumeData !== undefined && resumeData !== null && resumeData !== "") {
      const n = parseInt(String(resumeData), 10);
      if (Number.isFinite(n) && n > 0) {
        try {
          const existing = readBytesSync(fileUri);
          if (existing.length >= n) {
            partial = existing.slice(0, n);
            return n;
          }
        } catch (e) {
          /* fall through to a fresh download */
        }
      }
    }
    return 0;
  };
  const savable = () => ({
    url: String(url),
    fileUri: String(fileUri),
    options: opts,
    resumeData: String(partial ? partial.length : resumeOffset()),
  });
  async function run(resume) {
    checkHttpUrl(url, "createDownloadResumable");
    const doFetch = requireFetch("createDownloadResumable");
    paused = false;
    const offset = resume ? resumeOffset() : 0;
    if (!resume) partial = null;
    const headers = { ...(opts.headers || {}) };
    if (offset > 0) headers.Range = "bytes=" + offset + "-";
    controller = typeof AbortController === "function" ? new AbortController() : null;
    let res;
    try {
      res = await doFetch(String(url), {
        method: "GET",
        headers,
        signal: controller ? controller.signal : undefined,
      });
    } catch (e) {
      if (paused) return undefined;
      throw e;
    }
    const appending = offset > 0 && res.status === 206;
    let chunks = appending && partial ? [partial] : [];
    let written = appending ? offset : 0;
    const lengthHeader =
      res.headers && typeof res.headers.get === "function"
        ? res.headers.get("content-length")
        : null;
    totalExpected =
      lengthHeader != null && Number.isFinite(Number(lengthHeader))
        ? written + Number(lengthHeader)
        : -1;
    const emit = () => {
      if (typeof callback === "function")
        callback({
          totalBytesWritten: written,
          totalBytesExpectedToWrite: totalExpected,
        });
    };
    try {
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          chunks.push(chunk);
          written += chunk.length;
          partial = concatChunks(chunks, written);
          emit();
        }
      } else {
        const bytes = new Uint8Array(await res.arrayBuffer());
        chunks.push(bytes);
        written += bytes.length;
        emit();
      }
    } catch (e) {
      // Preserve what arrived so resume can Range-continue.
      partial = concatChunks(chunks, written);
      if (partial.length) writeBytesSync(fileUri, partial);
      if (paused) return undefined;
      throw e;
    }
    const bytes = concatChunks(chunks, written);
    partial = bytes;
    writeBytesSync(fileUri, bytes);
    const result = {
      uri: String(fileUri),
      status: res.status,
      headers: responseHeaders(res),
    };
    if (opts.md5) result.md5 = md5Hex(bytes);
    return result;
  }
  return {
    downloadAsync: () => run(false),
    resumeAsync: () => run(true),
    pauseAsync: async () => {
      paused = true;
      if (controller) controller.abort();
      return savable();
    },
    savable,
  };
}
function concatChunks(chunks, total) {
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

// Real upload: binary body, or a manually-built multipart body
// (fetch FormData cannot read sevyn-app:// uris). Resolves
// {status,headers,body}; network failure rejects.
async function uploadAsyncInternal(url, fileUri, options, signal) {
  const opts = options || {};
  checkHttpUrl(url, "uploadAsync");
  const doFetch = requireFetch("uploadAsync");
  const bytes = readBytesSync(fileUri);
  const method = opts.httpMethod || "POST";
  const headers = { ...(opts.headers || {}) };
  let body = bytes;
  if (opts.uploadType === 1) {
    // MULTIPART
    const boundary =
      "----SevynFormBoundary" + Math.floor(Math.random() * 0xffffffff).toString(16);
    const fieldName = opts.fieldName || "file";
    const filename = baseName(toRelativeSafe(fileUri)) || "file";
    const mimeType = opts.mimeType || "application/octet-stream";
    const parts = [];
    for (const key of Object.keys(opts.parameters || {}))
      parts.push(
        utf8Encode(
          "--" +
            boundary +
            "\r\n" +
            'Content-Disposition: form-data; name="' +
            key +
            '"\r\n\r\n' +
            String(opts.parameters[key]) +
            "\r\n",
        ),
      );
    parts.push(
      utf8Encode(
        "--" +
          boundary +
          "\r\n" +
          'Content-Disposition: form-data; name="' +
          fieldName +
          '"; filename="' +
          filename +
          '"\r\n' +
          "Content-Type: " +
          mimeType +
          "\r\n\r\n",
      ),
    );
    parts.push(bytes);
    parts.push(utf8Encode("\r\n--" + boundary + "--\r\n"));
    body = concatChunks(
      parts,
      parts.reduce((sum, part) => sum + part.length, 0),
    );
    headers["Content-Type"] = "multipart/form-data; boundary=" + boundary;
  } else if (opts.mimeType && !headers["Content-Type"]) {
    headers["Content-Type"] = opts.mimeType;
  }
  const res = await doFetch(String(url), { method, headers, body, signal });
  return {
    status: res.status,
    headers: responseHeaders(res),
    body: typeof res.text === "function" ? await res.text() : "",
  };
}
function createUploadTask(url, fileUri, options, callback) {
  let controller = null;
  return {
    uploadAsync: async () => {
      controller = typeof AbortController === "function" ? new AbortController() : null;
      const result = await uploadAsyncInternal(
        url,
        fileUri,
        options,
        controller ? controller.signal : undefined,
      );
      if (typeof callback === "function") {
        warnOnce(
          "createUploadTask progress callbacks fire only at completion; fetch has no upload-progress surface.",
        );
        const total = readBytesSync(fileUri).length;
        callback({ totalBytesSent: total, totalBytesExpectedToSend: total });
      }
      return result;
    },
    cancelAsync: async () => {
      if (controller) controller.abort();
    },
    pauseAsync: () =>
      Promise.reject(
        unsupportedError("expo-file-system upload pause (fetch cannot pause)"),
      ),
    resumeAsync: () =>
      Promise.reject(
        unsupportedError("expo-file-system upload resume (fetch cannot pause)"),
      ),
  };
}

// --- disk storage -----------------------------------------------------

async function diskVolume() {
  const result = await execAsyncCmd("sevyn files volumes");
  if (!result)
    throw unsupportedError("expo-file-system disk storage (sevyn CLI unavailable)");
  if (result.code !== 0)
    throw unsupportedError(
      "expo-file-system disk storage (sevyn files volumes failed: " +
        String(result.body || "").trim() +
        ")",
    );
  let best = null;
  for (const line of String(result.body || "").split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 5) continue;
    const mount = parts[0];
    const size = Number(parts[3]);
    const avail = Number(parts[4]);
    if (!Number.isFinite(size) || !Number.isFinite(avail)) continue;
    const target = "/data/sevyn/app-data";
    const isPrefix = mount === "/" || target === mount || target.startsWith(mount + "/");
    if (isPrefix && (!best || mount.length > best.mount.length))
      best = { mount, size, avail };
  }
  if (!best)
    throw unsupportedError(
      "expo-file-system disk storage (no volume for /data in sevyn files volumes)",
    );
  return best;
}

// --- StorageAccessFramework: no SAF on SevynOS, loud ----------------

const StorageAccessFramework = {
  getUriForDirectoryInRoot: () => {
    throw unsupportedError("expo-file-system StorageAccessFramework");
  },
  requestDirectoryPermissionsAsync: () =>
    Promise.reject(unsupportedError("expo-file-system StorageAccessFramework")),
  readDirectoryAsync: () =>
    Promise.reject(unsupportedError("expo-file-system StorageAccessFramework")),
  createFileAsync: () =>
    Promise.reject(unsupportedError("expo-file-system StorageAccessFramework")),
  writeAsStringAsync: () =>
    Promise.reject(unsupportedError("expo-file-system StorageAccessFramework")),
  readAsStringAsync: () =>
    Promise.reject(unsupportedError("expo-file-system StorageAccessFramework")),
  deleteAsync: () =>
    Promise.reject(unsupportedError("expo-file-system StorageAccessFramework")),
  moveAsync: () =>
    Promise.reject(unsupportedError("expo-file-system StorageAccessFramework")),
  copyAsync: () =>
    Promise.reject(unsupportedError("expo-file-system StorageAccessFramework")),
};

module.exports = {
  documentDirectory: DOCUMENT_URI,
  cacheDirectory: CACHE_URI,
  bundleDirectory: null,
  getInfoAsync: (uri, options) => infoAsync(uri, options),
  readAsStringAsync: (uri, options) =>
    Promise.resolve().then(() => readAsStringSync(uri, options)),
  writeAsStringAsync: (uri, data, options) =>
    Promise.resolve().then(() => writeAsStringSync(uri, data, options)),
  deleteAsync: (uri, options) => deleteAsyncInternal(uri, options),
  moveAsync: ({ from, to }) => moveAsyncInternal(from, to),
  copyAsync: ({ from, to }) => copyAsyncInternal(from, to),
  makeDirectoryAsync: (uri, options) => makeDirectoryAsync(uri, options),
  readDirectoryAsync: (uri) => readDirectoryAsyncInternal(uri),
  downloadAsync: (url, fileUri, options) => downloadAsyncInternal(url, fileUri, options),
  createDownloadResumable,
  uploadAsync: (url, fileUri, options) => uploadAsyncInternal(url, fileUri, options),
  createUploadTask,
  getContentUriAsync: (uri) => {
    // SevynOS has no Android content-provider uris; the
    // sevyn-app:// uri is the address other SevynOS modules
    // (expo-image) resolve, so it is returned unchanged.
    toRelative(uri);
    return Promise.resolve(String(uri));
  },
  getFreeDiskStorageAsync: () => diskVolume().then((v) => v.avail),
  getTotalDiskCapacityAsync: () => diskVolume().then((v) => v.size),
  EncodingType: { UTF8: "utf8", Base64: "base64" },
  File,
  Directory,
  Paths,
  UploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
  FileSystemUploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
  FileSystemSessionType: { BACKGROUND: 0, FOREGROUND: 1 },
  StorageAccessFramework,
};
Object.defineProperty(module.exports, "__esModule", { value: true });
