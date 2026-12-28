// SevynOS — expo-crypto (S1, 2026-12-18). Random bytes/UUIDs are
// real ONLY when a real CSPRNG backs them (host crypto.getRandomValues).
// The old Math.random fallback is gone: without a CSPRNG these throw
// ERR_SEVYNOS_UNSUPPORTED instead of returning predictable bytes that
// look secure. digestStringAsync likewise only runs over a real
// crypto.subtle and throws honestly without one.
"use strict";
const { unsupportedError } = require("./unsupported.js");

function randomBytes(n) {
  const bytes = new Uint8Array(n || 0);
  const c = typeof crypto !== "undefined" ? crypto : null;
  // env.js installs a throwing getRandomValues when no CSPRNG exists;
  // its error propagates. A getRandomValues that is present and real
  // (host/Node) fills the array.
  if (!c || typeof c.getRandomValues !== "function") {
    throw unsupportedError("expo-crypto random bytes (no CSPRNG on this host)");
  }
  c.getRandomValues(bytes);
  return bytes;
}

function randomUUID() {
  const c = typeof crypto !== "undefined" ? crypto : null;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
  const hex = [];
  for (let i = 0; i < 16; i++) {
    hex.push(bytes[i].toString(16).padStart(2, "0"));
  }
  return (
    hex.slice(0, 4).join("") +
    "-" +
    hex.slice(4, 6).join("") +
    "-" +
    hex.slice(6, 8).join("") +
    "-" +
    hex.slice(8, 10).join("") +
    "-" +
    hex.slice(10, 16).join("")
  );
}

module.exports = {
  getRandomBytesAsync: (n) => Promise.resolve().then(() => randomBytes(n)),
  getRandomBytes: (n) => randomBytes(n),
  randomUUID,
  digestStringAsync: async (algorithm, data, options) => {
    const subtle = typeof crypto !== "undefined" && crypto.subtle;
    if (!subtle)
      throw unsupportedError("expo-crypto.digestStringAsync() (no crypto.subtle)");
    const buf = await subtle.digest(algorithm, new TextEncoder().encode(String(data)));
    const bytes = new Uint8Array(buf);
    if (options && options.encoding === "base64") {
      let bin = "";
      bytes.forEach((b) => {
        bin += String.fromCharCode(b);
      });
      return btoa(bin);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  },
  CryptoDigestAlgorithm: {
    SHA256: "SHA-256",
    SHA384: "SHA-384",
    SHA512: "SHA-512",
    MD5: "MD5",
    SHA1: "SHA-1",
  },
  CryptoEncoding: { HEX: "hex", BASE64: "base64" },
};
