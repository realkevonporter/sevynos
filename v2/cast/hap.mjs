// SevynOS casting — HomeKit-style HAP pairing for AirPlay 2 (v2/cast).
//
// The full sender-side handshake, clean-room from the published HAP
// behaviour every open sender implements (pyatv/OwnTone/PipeWire are
// references for the wire shape; no code copied):
//
//   pair-setup (POST /pair-setup, TLV8):
//     M1 State=1 Method=0 [+ Flags=transient]   M2 salt + SRP B
//     M3 SRP A + proof                          M4 server proof
//     -- transient pairing (HomePod, fixed PIN "3939", feature
//        bit 48) stops here: control keys derive from the SRP key.
//     M5 encrypted {Identifier, Ed25519 LTPK, signature}
//     M6 encrypted {accessory Identifier, LTPK, signature}
//     -- persistent pairing (PIN shown by receiver); the stored
//        long-term keys then drive pair-verify on later connects.
//   pair-verify (POST /pair-verify, TLV8):
//     M1 State=1 X25519 public key
//     M2 accessory X25519 + encrypted {Identifier, signature}
//     M3 encrypted {Identifier, signature}      M4 ok
//     Control keys derive from the X25519 shared secret.
//   Encrypted control channel: frames of <=1024 plaintext bytes,
//     2-byte little-endian length (the ChaCha20-Poly1305 AAD),
//     ciphertext, 16-byte tag; nonce = 4 zero bytes + 64-bit LE
//     counter, independent per direction.
//
// Crypto is Node's built-in (OpenSSL): SRP-6a math lives in
// airplay.mjs (SrpClient), HKDF-SHA-512 / ChaCha20-Poly1305 /
// X25519 / Ed25519 here. Verified in test-cast.mjs against an
// independent in-test accessory implementation of the same spec
// plus RFC 5869 / RFC 8439 / RFC 7748 / RFC 8032 test vectors.
// What that cannot prove: a real HomePod accepting it (GF65 LAN).

import crypto from "node:crypto";
import { CastError } from "./dlna.mjs";

// ---------------------------------------------------------------------
// TLV8 (pair-setup encoding): type(1) length(1) value, values over
// 255 bytes split across repeated records of the same type.
// ---------------------------------------------------------------------

export const TLV = {
  method: 0x00,
  identifier: 0x01,
  salt: 0x02,
  publicKey: 0x03,
  proof: 0x04,
  encryptedData: 0x05,
  state: 0x06,
  error: 0x07,
};

export function encodeTlv8(entries) {
  const chunks = [];
  for (const [type, value] of entries) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from([value]);
    if (data.length === 0) {
      chunks.push(Buffer.from([type, 0]));
      continue;
    }
    for (let off = 0; off < data.length; off += 255) {
      const slice = data.subarray(off, off + 255);
      chunks.push(Buffer.from([type, slice.length]), slice);
    }
  }
  return Buffer.concat(chunks);
}

export function decodeTlv8(buf) {
  const out = new Map();
  let pos = 0;
  while (pos + 2 <= buf.length) {
    const type = buf[pos];
    const len = buf[pos + 1];
    pos += 2;
    if (pos + len > buf.length) throw new Error("tlv8: value past end");
    const data = buf.subarray(pos, pos + len);
    pos += len;
    out.set(
      type,
      out.has(type) ? Buffer.concat([out.get(type), data]) : Buffer.from(data),
    );
  }
  return out;
}

// ---------------------------------------------------------------------
// SRP-6a client (RFC 5054), parameterized group + hash. AirPlay 2 /
// HomeKit pair-setup: 3072-bit group, g=5, SHA-512, username
// "Pair-Setup", password = PIN (transient pairing uses a fixed PIN
// the receiver expects; that handshake is exactly the unproven part).
// ---------------------------------------------------------------------

export const SRP_3072 = {
  g: 5n,
  n: BigInt(
    "0x" +
      "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74" +
      "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437" +
      "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED" +
      "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05" +
      "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB" +
      "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B" +
      "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718" +
      "3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33" +
      "A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7" +
      "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864" +
      "D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2" +
      "08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF",
  ),
};

function modPow(base, exp, mod) {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function bigIntToBytes(v, length) {
  const hex = v.toString(16).padStart(length * 2, "0");
  return Buffer.from(hex, "hex");
}

function bytesToBigInt(buf) {
  return buf.length === 0 ? 0n : BigInt("0x" + buf.toString("hex"));
}

export class SrpClient {
  constructor({
    username = "Pair-Setup",
    password,
    group = SRP_3072,
    hash = "sha512",
    privateKey = null, // injectable for tests
  }) {
    this.username = username;
    this.password = password;
    this.group = group;
    this.hash = hash;
    this.byteLength = Math.ceil(group.n.toString(16).length / 2);
    this.a = privateKey ?? bytesToBigInt(crypto.randomBytes(32));
    this.A = modPow(group.g, this.a, group.n);
  }

  digest(...parts) {
    const h = crypto.createHash(this.hash);
    for (const p of parts) h.update(p);
    return h.digest();
  }

  pad(v) {
    return bigIntToBytes(v, this.byteLength);
  }

  // Minimal big-endian bytes (no leading zeros). HAP/SRP proof
  // hashing uses this form for g, A, B and S; PAD() applies only
  // to the operands of k = H(N | PAD(g)) and u = H(PAD(A) |
  // PAD(B)). Padding g in H(g) was the GF65 HomePod refusal:
  // TLV error 2 at M4 on every transient attempt.
  bytes(v) {
    if (v === 0n) return Buffer.from([0]);
    const hex = v.toString(16);
    return Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
  }

  // k = H(N | PAD(g))
  multiplier() {
    return bytesToBigInt(this.digest(this.pad(this.group.n), this.pad(this.group.g)));
  }

  // Given server salt + B, produce { proof (M1), sessionKey (K),
  // verifyM2 }. x = H(salt | H(I ":" P)); u = H(PAD(A) | PAD(B));
  // S = (B - k*g^x)^(a + u*x); K = H(S) with S minimal-byte.
  // M1 = H(H(N) xor H(g) | H(I) | salt | A | B | K) and
  // M2 = H(A | M1 | K), all integers minimal-byte (g is the
  // single byte 0x05), matching srptools/pyatv and other
  // Apple-accepted senders. Pinned by independent vectors in
  // test-cast.mjs / test-cast-full.mjs.
  respond(salt, serverPublicKey) {
    const { n, g } = this.group;
    const B = bytesToBigInt(serverPublicKey);
    if (B % n === 0n) throw new CastError("pairing", "SRP: B mod N is zero");
    const x = bytesToBigInt(
      this.digest(
        salt,
        this.digest(Buffer.from(this.username + ":" + this.password, "utf8")),
      ),
    );
    const u = bytesToBigInt(this.digest(this.pad(this.A), this.pad(B)));
    if (u === 0n) throw new CastError("pairing", "SRP: u is zero");
    const k = this.multiplier();
    const base = (((B - k * modPow(g, x, n)) % n) + n) % n;
    const S = modPow(base, this.a + u * x, n);
    const K = this.digest(this.bytes(S));
    const hN = this.digest(this.bytes(n));
    const hg = this.digest(this.bytes(g));
    const xor = Buffer.from(hN.map((b, i) => b ^ hg[i]));
    const proof = this.digest(
      xor,
      this.digest(Buffer.from(this.username, "utf8")),
      salt,
      this.bytes(this.A),
      this.bytes(B),
      K,
    );
    const verifyM2 = (m2) => {
      const expected = this.digest(this.bytes(this.A), proof, K);
      return (
        m2.length === expected.length && crypto.timingSafeEqual(Buffer.from(m2), expected)
      );
    };
    return { proof, sessionKey: K, verifyM2 };
  }

  get publicKey() {
    return this.pad(this.A);
  }
}

// Pair-setup M1: State=1, Method=0 (PairSetup). Transient pairing
// (no PIN, HomePod) sets Method=4 on some receivers — unproven here,
// so the method is a parameter, defaulting to standard pair-setup.
export function pairSetupM1(method = 0) {
  return encodeTlv8([
    [TLV.state, 1],
    [TLV.method, method],
  ]);
}

// M2 -> { salt, serverPublicKey } or throws with the TLV error code.
export function parsePairSetupM2(buf) {
  const tlv = decodeTlv8(buf);
  if (tlv.has(TLV.error)) {
    throw new CastError(
      "pairing",
      "pair-setup refused by receiver (error " + tlv.get(TLV.error)[0] + ")",
    );
  }
  const salt = tlv.get(TLV.salt);
  const serverPublicKey = tlv.get(TLV.publicKey);
  if (!salt || !serverPublicKey) {
    throw new CastError("pairing", "pair-setup M2 missing salt/public key");
  }
  return { salt, serverPublicKey };
}

export function pairSetupM3(srp, salt, serverPublicKey) {
  const { proof, sessionKey, verifyM2 } = srp.respond(salt, serverPublicKey);
  const body = encodeTlv8([
    [TLV.state, 3],
    [TLV.publicKey, srp.publicKey],
    [TLV.proof, proof],
  ]);
  return { body, sessionKey, verifyM2 };
}

export const HAP_TLV = {
  ...TLV,
  retryDelay: 0x08,
  certificate: 0x09,
  signature: 0x0a,
  permissions: 0x0b,
  fragmentData: 0x0c,
  fragmentLast: 0x0d,
  sessionId: 0x0e,
  flags: 0x13,
};

// Pairing flags (TLV 0x13, little-endian uint32).
export const PAIRING_FLAG_TRANSIENT = 0x10;

// Fixed PIN for transient pairing. Published in every open sender;
// it makes the exchange key agreement, not authentication — which
// is why receivers only allow it on the home network.
export const TRANSIENT_PIN = "3939";

export function hkdfSha512(ikm, salt, info, length = 32) {
  return Buffer.from(
    crypto.hkdfSync(
      "sha512",
      ikm,
      Buffer.from(salt, "utf8"),
      Buffer.from(info, "utf8"),
      length,
    ),
  );
}

// ChaCha20-Poly1305 seal/open with the HAP nonce shape: an 8-byte
// nonce suffix ("PS-Msg05", or a little-endian counter) behind 4
// zero bytes.
export function hapNonce(suffix) {
  const nonce = Buffer.alloc(12);
  if (typeof suffix === "string") nonce.write(suffix, 4, "ascii");
  else if (typeof suffix === "number" || typeof suffix === "bigint") {
    nonce.writeBigUInt64LE(BigInt(suffix), 4);
  } else Buffer.from(suffix).copy(nonce, 4, 0, 8);
  return nonce;
}

export function chachaSeal(key, nonceSuffix, plaintext, aad = null) {
  const cipher = crypto.createCipheriv("chacha20-poly1305", key, hapNonce(nonceSuffix), {
    authTagLength: 16,
  });
  if (aad) cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([body, cipher.getAuthTag()]);
}

export function chachaOpen(key, nonceSuffix, sealed, aad = null) {
  if (sealed.length < 16) throw new CastError("pairing", "sealed data too short");
  const decipher = crypto.createDecipheriv(
    "chacha20-poly1305",
    key,
    hapNonce(nonceSuffix),
    { authTagLength: 16 },
  );
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  try {
    return Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - 16)),
      decipher.final(),
    ]);
  } catch {
    throw new CastError("pairing", "ChaCha20-Poly1305 authentication failed");
  }
}

// --- Ed25519 / X25519 raw-key helpers (Node JWK bridge) -------------

function rawPublicKey(keyObject) {
  const jwk = keyObject.export({ format: "jwk" });
  return Buffer.from(jwk.x, "base64url");
}

function importRawPublic(crv, raw) {
  return crypto.createPublicKey({
    key: { kty: "OKP", crv, x: Buffer.from(raw).toString("base64url") },
    format: "jwk",
  });
}

export function generateEd25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const privJwk = privateKey.export({ format: "jwk" });
  return {
    publicKey: rawPublicKey(publicKey),
    // 32-byte seed; enough to rebuild the key for storage.
    seed: Buffer.from(privJwk.d, "base64url"),
  };
}

export function ed25519Sign(seed, data) {
  // PKCS#8 DER: fixed Ed25519 prefix + 32-byte seed (JWK import
  // would also need the public half, which storage does not keep
  // next to the seed in every path).
  const der = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.from(seed),
  ]);
  const key = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  return crypto.sign(null, data, key);
}

export function ed25519Verify(publicKeyRaw, data, signature) {
  try {
    return crypto.verify(null, data, importRawPublic("Ed25519", publicKeyRaw), signature);
  } catch {
    return false;
  }
}

export function generateX25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  return { publicKey: rawPublicKey(publicKey), privateKey };
}

export function x25519Shared(privateKey, peerPublicRaw) {
  return crypto.diffieHellman({
    privateKey,
    publicKey: importRawPublic("X25519", peerPublicRaw),
  });
}

// --- Control / event channel keys -----------------------------------
//
// From the pair-setup SRP key or the pair-verify shared secret.
// The controller (us) writes with Control-Write, reads with
// Control-Read. The event channel is opened by the receiver back to
// us, so its labels cross: we read events with Events-Write (the
// receiver's write key) and would write with Events-Read.

export function deriveChannelKeys(secret) {
  return {
    controlWrite: hkdfSha512(secret, "Control-Salt", "Control-Write-Encryption-Key"),
    controlRead: hkdfSha512(secret, "Control-Salt", "Control-Read-Encryption-Key"),
    eventWrite: hkdfSha512(secret, "Events-Salt", "Events-Read-Encryption-Key"),
    eventRead: hkdfSha512(secret, "Events-Salt", "Events-Write-Encryption-Key"),
  };
}

// --- Encrypted framing ----------------------------------------------
//
// Wire: [u16le plaintextLen][ciphertext][16-byte tag], AAD is the
// 2 length bytes, nonce counter starts at 0 per direction.

export class HapFraming {
  constructor(writeKey, readKey) {
    this.writeKey = writeKey;
    this.readKey = readKey;
    this.writeCounter = 0n;
    this.readCounter = 0n;
    this.inBuffer = Buffer.alloc(0);
  }

  encrypt(plaintext) {
    const frames = [];
    for (let off = 0; off < plaintext.length || off === 0; off += 1024) {
      const slice = plaintext.subarray(off, off + 1024);
      const head = Buffer.alloc(2);
      head.writeUInt16LE(slice.length, 0);
      const sealed = chachaSeal(this.writeKey, this.writeCounter++, slice, head);
      frames.push(head, sealed);
      if (slice.length < 1024) break;
    }
    return Buffer.concat(frames);
  }

  // Feed ciphertext chunks; returns decrypted plaintext (possibly
  // empty while a frame is incomplete).
  decrypt(chunk) {
    this.inBuffer = Buffer.concat([this.inBuffer, chunk]);
    const out = [];
    for (;;) {
      if (this.inBuffer.length < 2) break;
      const len = this.inBuffer.readUInt16LE(0);
      const frameLen = 2 + len + 16;
      if (this.inBuffer.length < frameLen) break;
      const head = this.inBuffer.subarray(0, 2);
      const sealed = this.inBuffer.subarray(2, frameLen);
      out.push(chachaOpen(this.readKey, this.readCounter++, sealed, head));
      this.inBuffer = this.inBuffer.subarray(frameLen);
    }
    return Buffer.concat(out);
  }
}

// --- Pair-setup ------------------------------------------------------

function tlvError(tlv, what, { transient = false } = {}) {
  if (tlv.has(HAP_TLV.error)) {
    const code = tlv.get(HAP_TLV.error)[0];
    // Error 2 means different things per path: on the PIN path
    // the code was wrong; on the transient path no PIN was
    // entered, so naming one misleads (GF65 HomePod, 2026-12-17).
    if (code === 2 && transient) {
      throw new CastError(
        "pairing",
        what +
          " refused by receiver: transient pairing authentication failed" +
          " — check the receiver's AirPlay access allows anyone on the" +
          " same network with no password, then try again",
      );
    }
    const names = {
      1: "unknown",
      2: "authentication failed (wrong PIN)",
      3: "backoff (too many attempts)",
      4: "max peers",
      5: "max tries",
      6: "unavailable",
      7: "busy",
    };
    throw new CastError(
      "pairing",
      what + " refused by receiver: " + (names[code] ?? "error " + code),
    );
  }
}

// Drives pair-setup over an injected request function:
//   request(path, bodyBuffer, headers) -> Promise<Buffer responseBody>
// Transient mode stops after M4 and returns { channelKeys }.
// Persistent mode completes M5/M6 and returns long-term credentials
// { identifier, seed, publicKey, accessoryId, accessoryPublicKey,
//   channelKeys } for storage + later pair-verify.
export async function pairSetup(
  request,
  { pin, transient = false, identity = null } = {},
) {
  const password = transient ? TRANSIENT_PIN : pin;
  if (!password) throw new CastError("pairing", "pair-setup needs a PIN");
  const headers = { "X-Apple-HKP": transient ? "4" : "3" };
  const m1 = [
    [HAP_TLV.state, 1],
    [HAP_TLV.method, 0],
  ];
  if (transient) {
    const flags = Buffer.alloc(4);
    flags.writeUInt32LE(PAIRING_FLAG_TRANSIENT, 0);
    m1.push([HAP_TLV.flags, flags]);
  }
  const m2 = decodeTlv8(await request("/pair-setup", encodeTlv8(m1), headers));
  tlvError(m2, "pair-setup", { transient });
  const salt = m2.get(HAP_TLV.salt);
  const serverPublicKey = m2.get(HAP_TLV.publicKey);
  if (!salt || !serverPublicKey) {
    throw new CastError("pairing", "pair-setup M2 missing salt/public key");
  }
  const srp = new SrpClient({ password });
  const { proof, sessionKey, verifyM2 } = srp.respond(salt, serverPublicKey);
  const m3 = encodeTlv8([
    [HAP_TLV.state, 3],
    [HAP_TLV.publicKey, srp.publicKey],
    [HAP_TLV.proof, proof],
  ]);
  const m4 = decodeTlv8(await request("/pair-setup", m3, headers));
  tlvError(m4, "pair-setup", { transient });
  const serverProof = m4.get(HAP_TLV.proof);
  if (!serverProof || !verifyM2(serverProof)) {
    throw new CastError("pairing", "pair-setup M4 proof did not verify");
  }
  const channelKeys = deriveChannelKeys(sessionKey);
  if (transient) return { transient: true, channelKeys };

  // M5: our long-term identity, sealed under the SRP-derived key.
  const id = identity ?? {
    identifier: crypto.randomUUID().toUpperCase(),
    ...generateEd25519(),
  };
  const signMaterial = hkdfSha512(
    sessionKey,
    "Pair-Setup-Controller-Sign-Salt",
    "Pair-Setup-Controller-Sign-Info",
  );
  const signature = ed25519Sign(
    id.seed,
    Buffer.concat([signMaterial, Buffer.from(id.identifier, "utf8"), id.publicKey]),
  );
  const subTlv = encodeTlv8([
    [HAP_TLV.identifier, Buffer.from(id.identifier, "utf8")],
    [HAP_TLV.publicKey, id.publicKey],
    [HAP_TLV.signature, signature],
  ]);
  const encryptKey = hkdfSha512(
    sessionKey,
    "Pair-Setup-Encrypt-Salt",
    "Pair-Setup-Encrypt-Info",
  );
  const m5 = encodeTlv8([
    [HAP_TLV.state, 5],
    [HAP_TLV.encryptedData, chachaSeal(encryptKey, "PS-Msg05", subTlv)],
  ]);
  const m6 = decodeTlv8(await request("/pair-setup", m5, headers));
  tlvError(m6, "pair-setup", { transient });
  const sealed = m6.get(HAP_TLV.encryptedData);
  if (!sealed) throw new CastError("pairing", "pair-setup M6 missing encrypted data");
  const accessory = decodeTlv8(chachaOpen(encryptKey, "PS-Msg06", sealed));
  const accessoryId = accessory.get(HAP_TLV.identifier)?.toString("utf8");
  const accessoryPublicKey = accessory.get(HAP_TLV.publicKey);
  const accessorySignature = accessory.get(HAP_TLV.signature);
  if (!accessoryId || !accessoryPublicKey || !accessorySignature) {
    throw new CastError("pairing", "pair-setup M6 incomplete");
  }
  const accessoryMaterial = hkdfSha512(
    sessionKey,
    "Pair-Setup-Accessory-Sign-Salt",
    "Pair-Setup-Accessory-Sign-Info",
  );
  const ok = ed25519Verify(
    accessoryPublicKey,
    Buffer.concat([
      accessoryMaterial,
      Buffer.from(accessoryId, "utf8"),
      accessoryPublicKey,
    ]),
    accessorySignature,
  );
  if (!ok) throw new CastError("pairing", "pair-setup M6 signature did not verify");
  return {
    transient: false,
    channelKeys,
    credentials: {
      identifier: id.identifier,
      seed: id.seed.toString("hex"),
      publicKey: id.publicKey.toString("hex"),
      accessoryId,
      accessoryPublicKey: accessoryPublicKey.toString("hex"),
    },
  };
}

// --- Pair-verify -----------------------------------------------------
//
// credentials: as returned by pairSetup (hex fields). Returns
// { channelKeys } for the encrypted control channel.

export async function pairVerify(request, credentials) {
  const ephemeral = generateX25519();
  const m1 = encodeTlv8([
    [HAP_TLV.state, 1],
    [HAP_TLV.publicKey, ephemeral.publicKey],
  ]);
  const m2 = decodeTlv8(await request("/pair-verify", m1, { "X-Apple-HKP": "3" }));
  tlvError(m2, "pair-verify");
  const accessoryPublic = m2.get(HAP_TLV.publicKey);
  const sealed = m2.get(HAP_TLV.encryptedData);
  if (!accessoryPublic || !sealed) {
    throw new CastError("pairing", "pair-verify M2 incomplete");
  }
  const shared = x25519Shared(ephemeral.privateKey, accessoryPublic);
  const sessionKey = hkdfSha512(
    shared,
    "Pair-Verify-Encrypt-Salt",
    "Pair-Verify-Encrypt-Info",
  );
  const sub = decodeTlv8(chachaOpen(sessionKey, "PV-Msg02", sealed));
  const accessoryId = sub.get(HAP_TLV.identifier)?.toString("utf8");
  const signature = sub.get(HAP_TLV.signature);
  if (!accessoryId || !signature) {
    throw new CastError("pairing", "pair-verify M2 sub-TLV incomplete");
  }
  if (credentials.accessoryId && accessoryId !== credentials.accessoryId) {
    throw new CastError(
      "pairing",
      "pair-verify: accessory identity changed (was " +
        credentials.accessoryId +
        ", now " +
        accessoryId +
        ") — forget and re-pair",
    );
  }
  const verified = ed25519Verify(
    Buffer.from(credentials.accessoryPublicKey, "hex"),
    Buffer.concat([
      accessoryPublic,
      Buffer.from(accessoryId, "utf8"),
      ephemeral.publicKey,
    ]),
    signature,
  );
  if (!verified) {
    throw new CastError("pairing", "pair-verify M2 signature did not verify");
  }
  const ourSignature = ed25519Sign(
    Buffer.from(credentials.seed, "hex"),
    Buffer.concat([
      ephemeral.publicKey,
      Buffer.from(credentials.identifier, "utf8"),
      accessoryPublic,
    ]),
  );
  const reply = encodeTlv8([
    [HAP_TLV.identifier, Buffer.from(credentials.identifier, "utf8")],
    [HAP_TLV.signature, ourSignature],
  ]);
  const m3 = encodeTlv8([
    [HAP_TLV.state, 3],
    [HAP_TLV.encryptedData, chachaSeal(sessionKey, "PV-Msg03", reply)],
  ]);
  const m4 = decodeTlv8(await request("/pair-verify", m3, { "X-Apple-HKP": "3" }));
  tlvError(m4, "pair-verify");
  return { channelKeys: deriveChannelKeys(shared) };
}
