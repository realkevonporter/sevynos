// SevynOS M6 — expo-crypto stub.
//
// randomUUID is real (RFC 4122 v4 over getRandomValues, which
// env.js installs): Tokrah's media upload calls Crypto.randomUUID()
// first, and the missing export threw before any network
// (finish-line voice-notes diagnosis, 2026-12-10). getRandomBytes
// likewise returns actual random bytes, not zeros.
"use strict";

function randomBytes(n) {
  const bytes = new Uint8Array(n || 0);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return bytes;
}

function randomUUID() {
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
  getRandomBytesAsync: (n) => Promise.resolve(randomBytes(n)),
  getRandomBytes: (n) => randomBytes(n),
  randomUUID,
  digestStringAsync: async (algorithm, data, options) => {
    const subtle = typeof crypto !== "undefined" && crypto.subtle;
    if (!subtle) throw new Error("crypto.subtle unavailable on this host");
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
