// SevynOS casting — ALAC verbatim frames + RTP audio packets +
// PCM conditioning (v2/cast).
//
// ALAC: we emit *verbatim* (uncompressed) ALAC frames — a legal
// ALAC bitstream every decoder accepts (verified against ffmpeg's
// ALAC decoder during development: crafted frames decode
// bit-exact). Compression would save bandwidth (verbatim is
// PCM-rate, ~1.41 Mbps at 44.1k/16/2) but a full LPC/Rice encoder
// is a codec project of its own; correctness first, and the LAN
// does not care. Frame shape (stereo, 16-bit):
//   3 bits element tag (1 = channel pair), 4 bits instance tag,
//   12 bits reserved, 1 bit has-size, 2 bits reserved,
//   1 bit is-not-compressed, [32 bits frame sample count],
//   interleaved big-endian samples, 3 bits end tag (7), pad.
//
// RTP: RAOP/AP2-realtime audio packet = 12-byte RTP header
// (payload type 96, marker on first packet) + ALAC frame. AP2
// seals it with ChaCha20-Poly1305 under the stream key `shk`
// (AAD = header bytes 4..11, nonce = 4 zero bytes + 8-byte
// counter appended after the tag). RAOP et=1 seals with
// AES-128-CBC (whole blocks, IV reset per packet, tail clear).
// Buffered AP2 frames the same packet over TCP with a 2-byte
// big-endian length prefix.
//
// Sync/timing: RAOP control-port sync packets (type 0x54) stamp
// "RTP time X plays at NTP time T"; timing-port exchange
// (0x52 request / 0x53 reply) measures the receiver clock offset.

import crypto from "node:crypto";
import { chachaOpen, chachaSeal } from "./hap.mjs";

export const SAMPLE_RATE = 44100;
export const SAMPLES_PER_FRAME = 352; // RAOP/AP2 ALAC frame

class BitWriter {
  constructor() {
    this.bytes = [];
    this.current = 0;
    this.bits = 0;
  }
  write(value, count) {
    for (let i = count - 1; i >= 0; i--) {
      this.current = (this.current << 1) | ((value >> i) & 1);
      if (++this.bits === 8) {
        this.bytes.push(this.current);
        this.current = 0;
        this.bits = 0;
      }
    }
  }
  writeSample(sample) {
    // 16-bit two's complement, big-endian bit order.
    this.write(sample & 0xffff, 16);
  }
  finish() {
    if (this.bits > 0) {
      this.bytes.push(this.current << (8 - this.bits));
      this.current = 0;
      this.bits = 0;
    }
    return Buffer.from(this.bytes);
  }
}

// pcm: interleaved s16le stereo Buffer. Returns one ALAC frame.
// Short final frames carry their true sample count (has-size).
export function encodeAlacVerbatim(pcm) {
  const frames = Math.floor(pcm.length / 4);
  const w = new BitWriter();
  w.write(1, 3); // channel pair element
  w.write(0, 4); // instance tag
  w.write(0, 12); // reserved
  w.write(1, 1); // has size
  w.write(0, 2); // reserved
  w.write(1, 1); // is not compressed
  w.write(frames, 32);
  for (let i = 0; i < frames; i++) {
    w.writeSample(pcm.readInt16LE(i * 4));
    w.writeSample(pcm.readInt16LE(i * 4 + 2));
  }
  w.write(7, 3); // end tag
  return w.finish();
}

// Decoder for verbatim frames (tests + diagnostics; compressed
// frames are refused, we never receive audio).
export function decodeAlacVerbatim(buf) {
  let pos = 0;
  const read = (count) => {
    let v = 0;
    for (let i = 0; i < count; i++) {
      const byte = buf[pos >> 3];
      v = (v << 1) | ((byte >> (7 - (pos & 7))) & 1);
      pos++;
    }
    return v;
  };
  const tag = read(3);
  if (tag !== 1) throw new Error("alac: expected channel-pair element");
  read(4);
  read(12);
  const hasSize = read(1);
  read(2);
  const notCompressed = read(1);
  if (!notCompressed) throw new Error("alac: compressed frame (not verbatim)");
  const frames = hasSize ? read(32) : 4096;
  const pcm = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    for (let ch = 0; ch < 2; ch++) {
      let s = read(16);
      if (s & 0x8000) s -= 0x10000;
      pcm.writeInt16LE(s, i * 4 + ch * 2);
    }
  }
  if (read(3) !== 7) throw new Error("alac: bad end tag");
  return pcm;
}

// --- PCM conditioning -------------------------------------------------
//
// audiod's tap delivers the track's native rate/channels. AirPlay
// wants 44.1 kHz stereo s16le. Linear-interpolation resampling is
// honest, cheap, and inaudible as a rate converter at these ratios
// next to a verbatim-ALAC LAN stream; mono duplicates, >2 channels
// fold the first pair.

export class PcmConditioner {
  constructor() {
    this.rate = SAMPLE_RATE;
    this.channels = 2;
    this.leftover = Buffer.alloc(0); // partial input frame bytes
    this.phase = 0; // fractional input-frame position
    this.prevFrame = null; // [l, r] last input frame (interp anchor)
  }

  setFormat(rate, channels) {
    this.rate = rate || SAMPLE_RATE;
    this.channels = channels || 2;
    this.leftover = Buffer.alloc(0);
    this.phase = 0;
    this.prevFrame = null;
  }

  reset() {
    this.leftover = Buffer.alloc(0);
    this.phase = 0;
    this.prevFrame = null;
  }

  // -> Buffer of 44.1k stereo s16le (may be empty for tiny inputs).
  push(chunk) {
    const frameBytes = this.channels * 2;
    const data = Buffer.concat([this.leftover, chunk]);
    const inFrames = Math.floor(data.length / frameBytes);
    this.leftover = data.subarray(inFrames * frameBytes);
    if (inFrames === 0) return Buffer.alloc(0);
    const frameAt = (i) => {
      if (i < 0) return this.prevFrame ?? [0, 0];
      const off = i * frameBytes;
      const l = data.readInt16LE(off);
      const r = this.channels >= 2 ? data.readInt16LE(off + 2) : l;
      return [l, r];
    };
    if (this.rate === SAMPLE_RATE) {
      const out = Buffer.alloc(inFrames * 4);
      for (let i = 0; i < inFrames; i++) {
        const [l, r] = frameAt(i);
        out.writeInt16LE(l, i * 4);
        out.writeInt16LE(r, i * 4 + 2);
      }
      this.prevFrame = frameAt(inFrames - 1);
      return out;
    }
    const step = this.rate / SAMPLE_RATE;
    const outFrames = Math.max(0, Math.floor((inFrames - 1 - this.phase) / step) + 1);
    const out = Buffer.alloc(outFrames * 4);
    let p = this.phase;
    for (let i = 0; i < outFrames; i++, p += step) {
      const idx = Math.floor(p);
      const frac = p - idx;
      const [l0, r0] = frameAt(idx);
      const [l1, r1] = frameAt(Math.min(idx + 1, inFrames - 1));
      out.writeInt16LE(Math.round(l0 + (l1 - l0) * frac), i * 4);
      out.writeInt16LE(Math.round(r0 + (r1 - r0) * frac), i * 4 + 2);
    }
    this.phase = p - inFrames;
    this.prevFrame = frameAt(inFrames - 1);
    return out;
  }
}

// Slice conditioned PCM into 352-sample frames, holding the tail.
export class AlacFramer {
  constructor() {
    this.pending = Buffer.alloc(0);
  }
  reset() {
    this.pending = Buffer.alloc(0);
  }
  // -> array of ALAC frame Buffers (full 352-sample frames only)
  push(pcm) {
    this.pending = Buffer.concat([this.pending, pcm]);
    const frameBytes = SAMPLES_PER_FRAME * 4;
    const out = [];
    while (this.pending.length >= frameBytes) {
      out.push(encodeAlacVerbatim(this.pending.subarray(0, frameBytes)));
      this.pending = this.pending.subarray(frameBytes);
    }
    return out;
  }
  // Flush a short final frame (track end), or null when empty.
  flush() {
    if (this.pending.length === 0) return null;
    const frame = encodeAlacVerbatim(this.pending);
    const samples = Math.floor(this.pending.length / 4);
    this.pending = Buffer.alloc(0);
    return { frame, samples };
  }
}

// --- RTP packets -------------------------------------------------------

export function buildRtpHeader({ seq, rtpTime, ssrc, marker = false }) {
  const head = Buffer.alloc(12);
  head[0] = 0x80; // version 2
  head[1] = (marker ? 0x80 : 0) | 96; // payload type 96
  head.writeUInt16BE(seq & 0xffff, 2);
  head.writeUInt32BE(rtpTime >>> 0, 4);
  head.writeUInt32BE(ssrc >>> 0, 8);
  return head;
}

// AP2 sealed audio packet (realtime UDP body / buffered TCP body
// before the length prefix). Nonce counter is per-stream.
export function sealAp2Audio(shk, nonceCounter, rtpHeader, alacFrame) {
  const aad = rtpHeader.subarray(4, 12);
  const sealed = chachaSeal(shk, nonceCounter, alacFrame, aad);
  const nonceTail = Buffer.alloc(8);
  nonceTail.writeBigUInt64LE(BigInt(nonceCounter), 0);
  return Buffer.concat([rtpHeader, sealed, nonceTail]);
}

export function openAp2Audio(shk, packet) {
  const header = packet.subarray(0, 12);
  const nonceTail = packet.subarray(packet.length - 8);
  const sealed = packet.subarray(12, packet.length - 8);
  const counter = nonceTail.readBigUInt64LE(0);
  return chachaOpen(shk, counter, sealed, header.subarray(4, 12));
}

// Buffered (type 103) TCP framing: u16be length + sealed packet.
export function frameBuffered(sealedPacket) {
  const head = Buffer.alloc(2);
  head.writeUInt16BE(sealedPacket.length, 0);
  return Buffer.concat([head, sealedPacket]);
}

// RAOP et=1: AES-128-CBC over whole 16-byte blocks of the payload,
// IV reset every packet, trailing remainder in the clear.
export function raopAesEncrypt(key, iv, payload) {
  const whole = Math.floor(payload.length / 16) * 16;
  if (whole === 0) return Buffer.from(payload);
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  cipher.setAutoPadding(false);
  const sealed = Buffer.concat([
    cipher.update(payload.subarray(0, whole)),
    cipher.final(),
  ]);
  return Buffer.concat([sealed, payload.subarray(whole)]);
}

export function raopAesDecrypt(key, iv, payload) {
  const whole = Math.floor(payload.length / 16) * 16;
  if (whole === 0) return Buffer.from(payload);
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
  decipher.setAutoPadding(false);
  const clear = Buffer.concat([
    decipher.update(payload.subarray(0, whole)),
    decipher.final(),
  ]);
  return Buffer.concat([clear, payload.subarray(whole)]);
}

// The long-published AirPort Express RSA *public* key (2048-bit,
// e=65537). Public half only: it lets a sender wrap the RAOP AES
// key for et=1 receivers; it cannot decrypt anything. Published by
// every open RAOP sender since 2004; not FairPlay material.
const AIRPORT_EXPRESS_MODULUS_HEX =
  "e7d744f2a2e2788b6c1f55a08eb70544a8fa7945aa8be6c62ce5f51cbdd4dc68" +
  "42fe3d1083dd2edec1bfd4252dc02e6f398bdf0e6148ea84855e2e442da6d626" +
  "64f674a1f304929ade4f6893ef2df6e711a8c77a0d91c9d980822e50d12922af" +
  "ea40ea9f0e14c0f76938c5f3882fc0323dd9fe55155f51bb5921c201629fd733" +
  "52d5e2ef aabf9ba048d7b813a2b6767f".replace(/\s/g, "") +
  "6c3ccf1eb4ce673d037b0d2ea30c5fffeb06f8d08adde409571a9c689fef1072" +
  "8855dd8cfb9a8bef5c8943ef3b5faa15dde698beddf3599603eb3e6f61372bb6" +
  "28f6559f599a78bf500687aa7f4976c0562d412956f8989e18a6355bd8159782" +
  "5e0fc875343ec782117625cdbf98447b";

export function raopWrapAesKey(aesKey) {
  const modulus = Buffer.from(AIRPORT_EXPRESS_MODULUS_HEX, "hex");
  const key = crypto.createPublicKey({
    key: {
      kty: "RSA",
      n: modulus.toString("base64url"),
      e: Buffer.from([0x01, 0x00, 0x01]).toString("base64url"),
    },
    format: "jwk",
  });
  return crypto.publicEncrypt(
    {
      key,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha1",
    },
    aesKey,
  );
}

// --- NTP timestamps + RAOP sync/timing packets -------------------------

const NTP_EPOCH_OFFSET = 2208988800; // 1900 -> 1970

export function ntpTimestamp(unixMs) {
  const secs = Math.floor(unixMs / 1000) + NTP_EPOCH_OFFSET;
  const frac = Math.floor(((unixMs % 1000) / 1000) * 0x100000000);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(secs >>> 0, 0);
  buf.writeUInt32BE(frac >>> 0, 4);
  return buf;
}

export function parseNtpTimestamp(buf, offset = 0) {
  const secs = buf.readUInt32BE(offset) - NTP_EPOCH_OFFSET;
  const frac = buf.readUInt32BE(offset + 4) / 0x100000000;
  return (secs + frac) * 1000;
}

// Control-port sync packet: "RTP time `rtpTime` is audible at NTP
// time `playAtUnixMs`" (receiver adds its latency). 20 bytes:
// 0x80 0xd4(=0x54|marker) seq, rtpTime-352, NTP, rtpTime.
export function buildSyncPacket({ seq, rtpTime, playAtUnixMs, first = false }) {
  const buf = Buffer.alloc(20);
  buf[0] = first ? 0x90 : 0x80;
  buf[1] = 0xd4;
  buf.writeUInt16BE(seq & 0xffff, 2);
  buf.writeUInt32BE((rtpTime - SAMPLES_PER_FRAME) >>> 0, 4);
  ntpTimestamp(playAtUnixMs).copy(buf, 8);
  buf.writeUInt32BE(rtpTime >>> 0, 16);
  return buf;
}

// Timing request (sender -> receiver timing port) / reply shape:
// 0x80 0xd2/0xd3, seq, padding, originate NTP, receive NTP,
// transmit NTP. The receiver fills receive/transmit; offset is
// estimated NTP-style from the exchange.
export function buildTimingRequest({ seq, sendUnixMs }) {
  const buf = Buffer.alloc(32);
  buf[0] = 0x80;
  buf[1] = 0xd2;
  buf.writeUInt16BE(seq & 0xffff, 2);
  ntpTimestamp(sendUnixMs).copy(buf, 8);
  return buf;
}

export function parseTimingReply(buf, recvUnixMs) {
  if (buf.length < 32 || (buf[1] & 0x7f) !== 0x53) return null;
  const t1 = parseNtpTimestamp(buf, 8); // our send (echoed)
  const t2 = parseNtpTimestamp(buf, 16); // receiver receive
  const t3 = parseNtpTimestamp(buf, 24); // receiver transmit
  const t4 = recvUnixMs;
  return {
    offsetMs: (t2 - t1 + (t3 - t4)) / 2,
    delayMs: t4 - t1 - (t3 - t2),
  };
}
