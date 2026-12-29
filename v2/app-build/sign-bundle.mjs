// SevynOS — .sevyn bundle signing (signature v2).
//
// Zero-dependency Node tool behind `sevyn app keygen` / `sevyn app
// sign`. It creates a developer Ed25519 key, signs a bundle, and
// verifies a signed bundle exactly the way the loader does
// (v2/loader/sevyn-loader.c). The byte-exact format is specified in
// SIGNING.md next to this file; the publish backend's verifier must
// implement the same bytes.
//
//   node sign-bundle.mjs keygen [--key <path>]
//   node sign-bundle.mjs sign <bundle.sevyn> [--key <path>] [--out <path>]
//   node sign-bundle.mjs verify <bundle.sevyn> [--trusted-keys-dir <dir>]
//
// The key defaults to $SEVYN_DEV_KEY or ~/.sevyn/developer-key.json.
// Signing covers the whole manifest (minus the signature itself) and
// every file in the bundle except manifest.json, so permissions,
// system/kind/slot/native claims and asset bytes cannot be edited
// after signing. See SIGNING.md for key-continuity rules: lose the
// key and you cannot update your app under the same id.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function fail(message) {
  const err = new Error(message);
  err.isUserError = true;
  throw err;
}

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function keyIdForPublicKey(pubRaw) {
  return sha256Hex(pubRaw).slice(0, 16);
}

/* ------------------------------------------------------------------ */
/* JSON parsing that preserves number lexemes.                         */
/*                                                                     */
/* Canonical signing needs numbers verbatim (1.0 stays "1.0", a big    */
/* integer keeps every digit), which JSON.parse destroys. This small  */
/* parser mirrors the loader's C parser (v2/loader/json.c): duplicate */
/* object keys are an error, control characters must be escaped, a    */
/* lone surrogate or \u0000 becomes U+FFFD. Nodes:                     */
/*   { t: "obj", entries: Map<string, node> }                          */
/*   { t: "arr", items: node[] }  { t: "str", v: string }              */
/*   { t: "num", raw: string }    { t: "bool", v: boolean }           */
/*   { t: "null" }                                                     */
/* ------------------------------------------------------------------ */

export function parseJSON(text) {
  let i = 0;
  const n = text.length;
  const err = (msg) => fail(`manifest.json: ${msg} (offset ${i})`);
  function skipWs() {
    while (
      i < n &&
      (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")
    )
      i++;
  }
  function parseString() {
    // text[i] is the opening quote.
    i++;
    let out = "";
    for (;;) {
      if (i >= n) err("unterminated string");
      const c = text[i];
      if (c === '"') {
        i++;
        return out;
      }
      if (c < " ") err("control character in string");
      if (c !== "\\") {
        out += c;
        i++;
        continue;
      }
      i++;
      if (i >= n) err("unterminated escape");
      const e = text[i++];
      switch (e) {
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        case "/":
          out += "/";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "u": {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) err("bad \\u escape");
          i += 4;
          let cp = parseInt(hex, 16);
          if (cp >= 0xd800 && cp <= 0xdbff) {
            const lo = /^\\u([0-9a-fA-F]{4})/.exec(text.slice(i, i + 6));
            const loVal = lo ? parseInt(lo[1], 16) : -1;
            if (loVal >= 0xdc00 && loVal <= 0xdfff) {
              i += 6;
              cp = 0x10000 + ((cp - 0xd800) << 10) + (loVal - 0xdc00);
            } else {
              cp = 0xfffd;
            }
          } else if (cp >= 0xdc00 && cp <= 0xdfff) {
            cp = 0xfffd;
          }
          if (cp === 0) cp = 0xfffd;
          out += String.fromCodePoint(cp);
          break;
        }
        default:
          err("bad escape");
      }
    }
  }
  function parseValue() {
    skipWs();
    if (i >= n) err("unexpected end of input");
    const c = text[i];
    if (c === "{") {
      i++;
      const entries = new Map();
      skipWs();
      if (text[i] === "}") {
        i++;
        return { t: "obj", entries };
      }
      for (;;) {
        skipWs();
        if (text[i] !== '"') err("expected object key");
        const key = parseString();
        if (entries.has(key)) err(`duplicate object key '${key}'`);
        skipWs();
        if (text[i] !== ":") err("expected ':'");
        i++;
        entries.set(key, parseValue());
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return { t: "obj", entries };
        }
        err("expected ',' or '}'");
      }
    }
    if (c === "[") {
      i++;
      const items = [];
      skipWs();
      if (text[i] === "]") {
        i++;
        return { t: "arr", items };
      }
      for (;;) {
        items.push(parseValue());
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return { t: "arr", items };
        }
        err("expected ',' or ']'");
      }
    }
    if (c === '"') return { t: "str", v: parseString() };
    if (text.startsWith("true", i)) {
      i += 4;
      return { t: "bool", v: true };
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return { t: "bool", v: false };
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return { t: "null" };
    }
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (m) {
      i += m[0].length;
      return { t: "num", raw: m[0] };
    }
    err("unexpected character");
  }
  const value = parseValue();
  skipWs();
  if (i !== n) err("trailing data after top-level value");
  return value;
}

/* Canonical JSON: object keys sorted recursively by UTF-8 byte order
 * (code-point order — the same order the C loader's strcmp gives),
 * compact, strings escaped as JSON.stringify escapes them, numbers
 * verbatim. `excludeKey` drops one top-level object key (the
 * manifest's "signature"). Byte-identical to json_canonical_excluding
 * in v2/loader/json.c; the cross-test in test-sign-bundle.mjs proves
 * it against the compiled loader. */
export function canonicalJSON(node, excludeKey = null) {
  switch (node.t) {
    case "null":
      return "null";
    case "bool":
      return node.v ? "true" : "false";
    case "num":
      return node.raw;
    case "str":
      return JSON.stringify(node.v);
    case "arr":
      return "[" + node.items.map((it) => canonicalJSON(it)).join(",") + "]";
    case "obj": {
      const keys = [...node.entries.keys()].filter((k) => k !== excludeKey);
      keys.sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
      const parts = keys.map(
        (k) => JSON.stringify(k) + ":" + canonicalJSON(node.entries.get(k)),
      );
      return "{" + parts.join(",") + "}";
    }
    default:
      return fail(`internal: unknown JSON node ${node.t}`);
  }
}

function nodeFromPlain(value) {
  if (value === null) return { t: "null" };
  if (typeof value === "boolean") return { t: "bool", v: value };
  if (typeof value === "number") return { t: "num", raw: String(value) };
  if (typeof value === "string") return { t: "str", v: value };
  if (Array.isArray(value)) return { t: "arr", items: value.map(nodeFromPlain) };
  const entries = new Map();
  for (const [k, v] of Object.entries(value)) entries.set(k, nodeFromPlain(v));
  return { t: "obj", entries };
}

function objGet(node, key) {
  return node && node.t === "obj" ? node.entries.get(key) : undefined;
}

function objStr(node, key) {
  const v = objGet(node, key);
  return v && v.t === "str" ? v.v : null;
}

/* ------------------------------------------------------------------ */
/* Zip read/write (store + deflate only; no zip64, no encryption).    */
/* A .sevyn bundle is a plain zip; this is just enough zip to read    */
/* one, replace manifest.json, and write it back preserving every     */
/* other entry's name, contents, order and unix attributes.           */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const utf8Strict = new TextDecoder("utf-8", { fatal: true });

function decodeUtf8(buf, what) {
  try {
    return utf8Strict.decode(buf);
  } catch {
    return fail(`${what} is not valid UTF-8`);
  }
}

/* Same rule as the loader's valid_bundle_relpath: relative,
 * '/'-separated, no empty/"."/".." components, no backslash or
 * control characters (a newline would make the signed input
 * ambiguous). manifest.json is handled by the caller. */
function validRelpath(path) {
  if (!path || path.startsWith("/") || path.endsWith("/")) return false;
  if (Buffer.byteLength(path, "utf8") > 512) return false;
  for (const comp of path.split("/")) {
    if (comp === "" || comp === "." || comp === "..") return false;
    for (const ch of comp) {
      const cp = ch.codePointAt(0);
      if (cp < 0x20 || cp === 0x7f || ch === "\\") return false;
    }
  }
  return true;
}

function readZip(path) {
  let data;
  try {
    data = readFileSync(path);
  } catch (e) {
    fail(`cannot read bundle ${path}: ${e.message}`);
  }
  if (data.length < 22) fail(`${path} is not a zip bundle (too small)`);
  // Find the End Of Central Directory record.
  let eocd = -1;
  const scanFrom = Math.max(0, data.length - 22 - 0xffff);
  for (let i = data.length - 22; i >= scanFrom; i--) {
    if (
      data.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + data.readUInt16LE(i + 20) === data.length
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail(`${path} is not a zip bundle (no end of directory)`);
  const disk = data.readUInt16LE(eocd + 4);
  const cdDisk = data.readUInt16LE(eocd + 6);
  const countDisk = data.readUInt16LE(eocd + 8);
  const count = data.readUInt16LE(eocd + 10);
  const cdSize = data.readUInt32LE(eocd + 12);
  const cdOffset = data.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || countDisk !== count)
    fail("multi-disk zip bundles are not supported");
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff)
    fail("zip64 bundles are not supported");
  if (cdOffset + cdSize > eocd) fail("corrupt zip: directory overruns file");

  const entries = [];
  const seen = new Set();
  let p = cdOffset;
  for (let idx = 0; idx < count; idx++) {
    if (p + 46 > data.length || data.readUInt32LE(p) !== 0x02014b50)
      fail("corrupt zip: bad central directory entry");
    const flags = data.readUInt16LE(p + 8);
    const method = data.readUInt16LE(p + 10);
    const modTime = data.readUInt16LE(p + 12);
    const modDate = data.readUInt16LE(p + 14);
    const crc = data.readUInt32LE(p + 16);
    const compSize = data.readUInt32LE(p + 20);
    const size = data.readUInt32LE(p + 24);
    const nameLen = data.readUInt16LE(p + 28);
    const extraLen = data.readUInt16LE(p + 30);
    const commentLen = data.readUInt16LE(p + 32);
    const extAttrs = data.readUInt32LE(p + 38);
    const localOffset = data.readUInt32LE(p + 42);
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff)
      fail("zip64 bundles are not supported");
    if (flags & 0x1) fail("encrypted zip entries are not supported");
    const name = decodeUtf8(data.subarray(p + 46, p + 46 + nameLen), "zip entry name");
    p += 46 + nameLen + extraLen + commentLen;

    if (seen.has(name)) fail(`duplicate zip entry '${name}'`);
    seen.add(name);
    const isDir = name.endsWith("/");
    const rel = isDir ? name.slice(0, -1) : name;
    if (!validRelpath(rel)) fail(`invalid bundle entry name '${name}'`);
    // Unix file type, when the entry carries one: only regular files
    // and directories may be signed (a symlink's target is not
    // covered by the file hashes — the loader refuses them too).
    const mode = extAttrs >>> 16;
    const type = mode & 0o170000;
    if (type !== 0 && type !== 0o100000 && type !== 0o040000)
      fail(`bundle entry '${name}' is a symlink or special file`);
    if (isDir && type === 0o100000)
      fail(`bundle entry '${name}' is a directory named as a file`);

    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50)
      fail(`corrupt zip: bad local header for '${name}'`);
    const lNameLen = data.readUInt16LE(localOffset + 26);
    const lExtraLen = data.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = data.subarray(dataStart, dataStart + compSize);
    if (comp.length !== compSize) fail(`corrupt zip: entry '${name}' overruns file`);
    let content;
    if (method === 0) {
      content = Buffer.from(comp);
    } else if (method === 8) {
      try {
        content = inflateRawSync(comp);
      } catch (e) {
        fail(`cannot inflate entry '${name}': ${e.message}`);
      }
    } else {
      fail(`unsupported zip compression method ${method} for '${name}'`);
    }
    if (content.length !== size) fail(`corrupt zip: entry '${name}' size mismatch`);
    if (crc32(content) !== crc) fail(`corrupt zip: entry '${name}' CRC mismatch`);
    entries.push({ name, isDir, data: content, extAttrs, modTime, modDate });
  }
  return entries;
}

function writeZip(path, entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    let method = 0;
    let comp = entry.data;
    if (entry.data.length > 0) {
      const deflated = deflateRawSync(entry.data, { level: 9 });
      if (deflated.length < entry.data.length) {
        method = 8;
        comp = deflated;
      }
    }
    if (entry.data.length > 0xffffffff || offset > 0xffffffff)
      fail("bundle too large (zip64 not supported)");
    const flags = /[^\x00-\x7f]/.test(entry.name) ? 0x800 : 0;
    // Bundle content is signed public code: never carry a 0600
    // entry mode through signing (unzip preserves it and
    // unprivileged daemons could not read the installed bundle).
    const rawMode = entry.extAttrs ? (entry.extAttrs >>> 16) & 0o7777 : 0;
    const mode = entry.isDir ? 0o040755 : 0o100000 | (rawMode & 0o111 ? 0o755 : 0o644);
    const extAttrs = (mode << 16) >>> 0;
    const modTime = entry.modTime ?? 0;
    const modDate = entry.modDate ?? 0x21; // 1980-01-01
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(modTime, 10);
    local.writeUInt16LE(modDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, comp);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE((3 << 8) | 20, 4); // made by: unix, version 2.0
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(flags, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(modTime, 12);
    cen.writeUInt16LE(modDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(entry.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(extAttrs >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cdStart = offset;
  let cdSize = 0;
  for (const c of central) cdSize += c.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdStart, 16);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, Buffer.concat([...chunks, ...central, eocd]));
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    fail(`cannot write bundle ${path}: ${e.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* Bundle + signature v2                                               */
/* ------------------------------------------------------------------ */

/* files map: every regular file except manifest.json, path -> sha256
 * hex, sorted by path (UTF-8 byte order). Directory entries carry no
 * bytes and are not covered (an empty directory is inert). */
function bundleFiles(entries) {
  const files = new Map();
  for (const entry of entries) {
    if (entry.isDir || entry.name === "manifest.json") continue;
    files.set(entry.name, sha256Hex(entry.data));
  }
  return new Map(
    [...files.entries()].sort((a, b) =>
      Buffer.compare(Buffer.from(a[0], "utf8"), Buffer.from(b[0], "utf8")),
    ),
  );
}

/* The exact signed bytes (SIGNING.md):
 *   "sevyn-bundle-v2\n" + canonicalJSON(manifest without signature)
 *   + "\n" + for each file sorted by path: "<path>\n<sha256hex>\n" */
export function signedInputBytes(manifestNode, files) {
  let text = "sevyn-bundle-v2\n" + canonicalJSON(manifestNode, "signature") + "\n";
  for (const [path, hash] of files) text += `${path}\n${hash}\n`;
  return Buffer.from(text, "utf8");
}

function readBundle(path) {
  const entries = readZip(path);
  const manifestEntry = entries.find((e) => e.name === "manifest.json");
  if (!manifestEntry) fail("bundle has no manifest.json");
  const manifest = parseJSON(decodeUtf8(manifestEntry.data, "manifest.json"));
  if (manifest.t !== "obj") fail("manifest.json: top level must be an object");
  return { entries, manifest };
}

/* The checks signing and verifying share with the loader: an id, and
 * bundleHash matching app.hbc (signing a bundle the loader would
 * refuse for a hash mismatch helps nobody). */
function checkBundleBasics(entries, manifest) {
  const id = objStr(manifest, "id");
  if (!id) fail("manifest.json: missing string field 'id'");
  const bundleHash = objStr(manifest, "bundleHash");
  if (!bundleHash || !/^[0-9a-f]{64}$/.test(bundleHash))
    fail("manifest.json: bundleHash must be 64 lowercase hex chars");
  const hbc = entries.find((e) => e.name === "app.hbc");
  if (!hbc) fail("bundle has no app.hbc");
  if (sha256Hex(hbc.data) !== bundleHash) fail(`bundleHash mismatch for ${id}`);
  return id;
}

/* ------------------------------------------------------------------ */
/* Developer key                                                       */
/* ------------------------------------------------------------------ */

function expandHome(path) {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function defaultKeyPath(explicit) {
  if (explicit) return resolve(expandHome(explicit));
  if (process.env.SEVYN_DEV_KEY) return resolve(expandHome(process.env.SEVYN_DEV_KEY));
  return join(homedir(), ".sevyn", "developer-key.json");
}

function loadKey(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    fail(
      `no developer key at ${path} — run 'sevyn app keygen' first ` +
        `(or pass --key <path>)`,
    );
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    fail(`developer key ${path} is not valid JSON: ${e.message}`);
  }
  if (!doc || typeof doc.privateKey !== "string")
    fail(`developer key ${path} has no privateKey field`);
  let privateKey;
  try {
    privateKey = doc.privateKey.includes("BEGIN")
      ? createPrivateKey(doc.privateKey)
      : createPrivateKey({
          key: Buffer.from(doc.privateKey, "base64"),
          format: "der",
          type: "pkcs8",
        });
  } catch (e) {
    fail(`developer key ${path} cannot be loaded: ${e.message}`);
  }
  if (privateKey.asymmetricKeyType !== "ed25519")
    fail(`developer key ${path} is not an Ed25519 key`);
  const pubRaw = createPublicKey(privateKey)
    .export({ type: "spki", format: "der" })
    .subarray(-32);
  const keyId = keyIdForPublicKey(pubRaw);
  if (doc.keyId && doc.keyId !== keyId)
    fail(`developer key ${path}: keyId does not match the private key`);
  if (doc.publicKey && !Buffer.from(doc.publicKey, "base64").equals(pubRaw))
    fail(`developer key ${path}: publicKey does not match the private key`);
  return { privateKey, pubRaw: Buffer.from(pubRaw), keyId };
}

function cmdKeygen(opts) {
  const path = defaultKeyPath(opts.key);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pubRaw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const keyId = keyIdForPublicKey(pubRaw);
  const doc = {
    version: 1,
    algorithm: "ed25519",
    keyId,
    publicKey: Buffer.from(pubRaw).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    note:
      "SevynOS developer signing key. Back this file up somewhere " +
      "safe and never share it: apps you publish are bound to this " +
      "key, and losing it means you cannot update them under the " +
      "same id.",
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    // 'wx': refuse to overwrite an existing key — silently replacing
    // it would orphan every app already signed with the old one.
    writeFileSync(path, JSON.stringify(doc, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  } catch (e) {
    if (e.code === "EEXIST")
      fail(
        `a developer key already exists at ${path} — refusing to ` +
          `overwrite it (apps signed with it could no longer be ` +
          `updated). Pass --key <path> to create a different key.`,
      );
    fail(`cannot write developer key ${path}: ${e.message}`);
  }
  chmodSync(path, 0o600);
  console.log(`key=${path}`);
  console.log(`keyId=${keyId}`);
  console.log(`publicKey=${doc.publicKey}`);
  console.log(
    "warning: back up this key file now. It is the only key that " +
      "can sign updates for apps you publish with it — if you lose " +
      "it, you cannot update those apps under the same id.",
  );
  return 0;
}

function cmdSign(bundlePath, opts) {
  const keyPath = defaultKeyPath(opts.key);
  const key = loadKey(keyPath);
  const { entries, manifest } = readBundle(bundlePath);
  const id = checkBundleBasics(entries, manifest);
  const files = bundleFiles(entries);
  const input = signedInputBytes(manifest, files);
  const signature = cryptoSign(null, input, key.privateKey);
  const filesObj = {};
  for (const [path, hash] of files) filesObj[path] = hash;
  manifest.entries.set(
    "signature",
    nodeFromPlain({
      algorithm: "ed25519",
      version: 2,
      keyId: key.keyId,
      publicKey: key.pubRaw.toString("base64"),
      value: signature.toString("base64"),
      files: filesObj,
    }),
  );
  // The manifest is rewritten in canonical form (sorted keys, number
  // lexemes preserved); every other entry is preserved as-is.
  const manifestText = canonicalJSON(manifest) + "\n";
  for (const entry of entries) {
    if (entry.name === "manifest.json") entry.data = Buffer.from(manifestText, "utf8");
  }
  const out = opts.out ? resolve(expandHome(opts.out)) : bundlePath;
  let mode = null;
  try {
    mode = statSync(out).mode & 0o777;
  } catch {
    /* new file */
  }
  writeZip(out, entries);
  if (mode !== null) chmodSync(out, mode);
  console.log(`id=${id}`);
  console.log(`signed=${out}`);
  console.log(`keyId=${key.keyId}`);
  console.log(`files=${files.size}`);
  return 0;
}

function cmdVerify(bundlePath, opts) {
  const { entries, manifest } = readBundle(bundlePath);
  const id = checkBundleBasics(entries, manifest);
  const sig = objGet(manifest, "signature");
  if (!sig) {
    console.log(`id=${id}`);
    console.log("signature=none");
    console.log("keyId=");
    return 0;
  }
  if (sig.t !== "obj") fail("manifest.json: signature must be an object");
  const alg = objStr(sig, "algorithm");
  if (alg !== "ed25519") fail(`manifest.json: unsupported signature algorithm '${alg}'`);
  const ver = objGet(sig, "version");
  if (!ver || (ver.t === "num" && Number(ver.raw) === 1))
    fail(
      "manifest.json: signature version 1 no longer accepted, " +
        "re-sign the bundle (sevyn app sign)",
    );
  if (ver.t !== "num" || Number(ver.raw) !== 2)
    fail("manifest.json: unsupported signature version");
  const keyId = objStr(sig, "keyId");
  if (!keyId || !/^[0-9a-f]{16}$/.test(keyId))
    fail("manifest.json: keyId must be 16 lowercase hex chars");
  const pubB64 = objStr(sig, "publicKey");
  const valueB64 = objStr(sig, "value");
  const pubRaw = pubB64 ? Buffer.from(pubB64, "base64") : Buffer.alloc(0);
  const sigBytes = valueB64 ? Buffer.from(valueB64, "base64") : Buffer.alloc(0);
  if (pubRaw.length !== 32 || sigBytes.length !== 64)
    fail("manifest.json: bad signature encoding");
  if (keyIdForPublicKey(pubRaw) !== keyId)
    fail("manifest.json: keyId does not match publicKey");
  const filesNode = objGet(sig, "files");
  if (!filesNode || filesNode.t !== "obj")
    fail(
      "manifest.json: signature.files must be an object covering " + "every bundle file",
    );
  const signedFiles = new Map();
  for (const [path, hashNode] of filesNode.entries) {
    if (!validRelpath(path) || path === "manifest.json")
      fail(`manifest.json: signature.files has invalid path '${path}'`);
    if (hashNode.t !== "str" || !/^[0-9a-f]{64}$/.test(hashNode.v))
      fail(`manifest.json: signature.files['${path}'] must be a ` + `sha256 hex string`);
    signedFiles.set(path, hashNode.v);
  }
  const actual = bundleFiles(entries);
  const sortedSigned = new Map(
    [...signedFiles.entries()].sort((a, b) =>
      Buffer.compare(Buffer.from(a[0], "utf8"), Buffer.from(b[0], "utf8")),
    ),
  );
  if (actual.size !== sortedSigned.size)
    fail(
      `manifest.json: signature file list does not match bundle ` +
        `contents (${sortedSigned.size} signed, ${actual.size} present)`,
    );
  for (const [path, hash] of sortedSigned) {
    if (actual.get(path) !== hash)
      fail(
        `manifest.json: signature file list does not match bundle ` +
          `contents (${path})`,
      );
  }
  const input = signedInputBytes(manifest, sortedSigned);
  const pubKey = createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, pubRaw]),
    format: "der",
    type: "spki",
  });
  if (!cryptoVerify(null, input, pubKey, sigBytes))
    fail("manifest.json: signature verification failed");
  // Trusted only when the key is in the image's trusted-keys dir
  // (the loader's rule); anywhere else a valid signature is
  // self-signed. The dir usually only exists on-device.
  const trustedDir =
    opts.trustedKeysDir ||
    process.env.SEVYN_TRUSTED_KEYS_DIR ||
    "/usr/share/sevyn/trusted-keys";
  let trusted = false;
  const trustedPath = join(trustedDir, `${keyId}.pub`);
  if (existsSync(trustedPath)) {
    try {
      trusted = readFileSync(trustedPath).equals(pubRaw);
    } catch {
      trusted = false;
    }
  }
  console.log(`id=${id}`);
  console.log(`name=${objStr(manifest, "name") ?? ""}`);
  console.log(`version=${objStr(manifest, "version") ?? ""}`);
  console.log(`signature=${trusted ? "trusted" : "self-signed"}`);
  console.log(`keyId=${keyId}`);
  console.log(`files=${actual.size}`);
  return 0;
}

/* ------------------------------------------------------------------ */

const USAGE = `usage:
  sign-bundle keygen [--key <path>]
  sign-bundle sign <bundle.sevyn> [--key <path>] [--out <path>]
  sign-bundle verify <bundle.sevyn> [--trusted-keys-dir <dir>]
The key defaults to $SEVYN_DEV_KEY or ~/.sevyn/developer-key.json.`;

function parseOpts(args, allowed) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--key" && allowed.includes("key") && i + 1 < args.length) {
      opts.key = args[++i];
    } else if (a === "--out" && allowed.includes("out") && i + 1 < args.length) {
      opts.out = args[++i];
    } else if (
      a === "--trusted-keys-dir" &&
      allowed.includes("trustedKeysDir") &&
      i + 1 < args.length
    ) {
      opts.trustedKeysDir = args[++i];
    } else if (a.startsWith("--")) {
      console.error(USAGE);
      process.exit(1);
    } else {
      positional.push(a);
    }
  }
  return { opts, positional };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "keygen") {
      const { opts, positional } = parseOpts(rest, ["key"]);
      if (positional.length !== 0) {
        console.error(USAGE);
        return 1;
      }
      return cmdKeygen(opts);
    }
    if (cmd === "sign") {
      const { opts, positional } = parseOpts(rest, ["key", "out"]);
      if (positional.length !== 1) {
        console.error(USAGE);
        return 1;
      }
      return cmdSign(resolve(expandHome(positional[0])), opts);
    }
    if (cmd === "verify") {
      const { opts, positional } = parseOpts(rest, ["trustedKeysDir"]);
      if (positional.length !== 1) {
        console.error(USAGE);
        return 1;
      }
      return cmdVerify(resolve(expandHome(positional[0])), opts);
    }
    console.error(USAGE);
    return 1;
  } catch (e) {
    console.error(`error: ${e.message}`);
    return e.isUserError ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
