// SevynOS S4 — shared host-service bridge for the notifications /
// deep-links / location adapters. On device, apps talk to the
// `sevyn` CLI verbs (notify/open/location) through Sevyn.execAsync;
// the CLI is the daemon surface (persistent stores under /data).
// Off device (Node harness, no Sevyn global or no appId) hostPresent()
// is false and adapters keep their honest S1 behavior — nothing here
// fabricates a result the host did not produce.
"use strict";

function host() {
  return typeof globalThis !== "undefined" ? globalThis.Sevyn : undefined;
}

function appId() {
  const h = host();
  return h && typeof h.appId === "string" && h.appId ? h.appId : null;
}

function hostPresent() {
  const h = host();
  return !!(
    h &&
    appId() &&
    (typeof h.execAsync === "function" || typeof h.exec === "function")
  );
}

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

// Run one CLI verb; resolves its parsed JSON reply, rejects with the
// CLI's error message (or the raw output) on a non-zero exit.
function execJson(command) {
  const h = host();
  const run =
    h && typeof h.execAsync === "function"
      ? h.execAsync
      : h && typeof h.exec === "function"
        ? h.exec
        : null;
  if (!run) return Promise.reject(new Error("SevynOS host unavailable"));
  return Promise.resolve(run(command)).then((raw) => {
    const text = String(raw == null ? "" : raw);
    const nl = text.indexOf("\n");
    if (nl < 0) throw new Error("sevyn CLI failed: " + text.slice(0, 160));
    const code = parseInt(text.slice(0, nl), 10);
    const out = text.slice(nl + 1).trim();
    let parsed = null;
    try {
      parsed = JSON.parse(out);
    } catch {
      /* non-JSON output stays text */
    }
    if (code !== 0 || (parsed && parsed.ok === false)) {
      const reason =
        parsed && typeof parsed.error === "string" && parsed.error
          ? parsed.error
          : out.slice(0, 200) || "exit " + code;
      throw new Error(reason);
    }
    return parsed;
  });
}

// Base64 for opaque JSON payloads (notification data): Hermes has no
// btoa/atob guarantee, so encode/decode UTF-8 bytes by hand.
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8Bytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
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
  return bytes;
}

function bytesToUtf8(bytes) {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    let cp;
    if (b < 0x80) {
      cp = b;
      i += 1;
    } else if ((b & 0xe0) === 0xc0) {
      cp = ((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f);
      i += 2;
    } else if ((b & 0xf0) === 0xe0) {
      cp = ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      i += 3;
    } else {
      cp =
        ((b & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      i += 4;
    }
    if (cp > 0xffff) {
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += String.fromCharCode(cp);
    }
  }
  return out;
}

function encodeDataB64(value) {
  if (value === undefined || value === null) return "";
  const bytes = utf8Bytes(JSON.stringify(value));
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)] : "=";
    out += i + 2 < bytes.length ? B64[c & 63] : "=";
  }
  return out;
}

function decodeDataB64(b64) {
  if (!b64 || typeof b64 !== "string") return {};
  const bytes = [];
  let acc = 0;
  let bits = 0;
  for (const ch of b64) {
    if (ch === "=") break;
    const v = B64.indexOf(ch);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  try {
    return JSON.parse(bytesToUtf8(bytes));
  } catch {
    return {};
  }
}

module.exports = {
  host,
  appId,
  hostPresent,
  quote,
  execJson,
  encodeDataB64,
  decodeDataB64,
};
