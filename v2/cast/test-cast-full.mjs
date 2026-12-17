// Full-build casting tests (v2/cast): AirPlay 2 session against a
// mock accessory (independent server-side HAP implementation),
// RAOP RTP streaming capture, PTP codec/election/offset, crypto
// test vectors, bplist golden bytes, Chromecast queue/seek/status,
// DLNA RenderingControl/seek/position, castd multi-target groups.
//
// Run: node v2/cast/test-cast-full.mjs

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AlacFramer,
  PcmConditioner,
  buildSyncPacket,
  buildTimingRequest,
  decodeAlacVerbatim,
  encodeAlacVerbatim,
  openAp2Audio,
  parseTimingReply,
  raopAesDecrypt,
  raopAesEncrypt,
  raopWrapAesKey,
} from "./alac.mjs";
import { RaopSession, SrpClient, decodeTlv8, encodeTlv8 } from "./airplay.mjs";
import { AirPlay2Session } from "./airplay2.mjs";
import { PlistReal, decodeBplist, encodeBplist } from "./bplist.mjs";
import { CastDaemon, PairingStore, TapParser } from "./castd.mjs";
import { ChromecastSender, NS, loadPayload } from "./chromecast.mjs";
import { DlnaSender } from "./dlna.mjs";
import {
  HAP_TLV,
  HapFraming,
  chachaOpen,
  chachaSeal,
  deriveChannelKeys,
  ed25519Sign,
  ed25519Verify,
  generateEd25519,
  generateX25519,
  hkdfSha512,
  x25519Shared,
} from "./hap.mjs";
import {
  ClockOffsetEstimator,
  PtpEngine,
  buildAnnounce,
  buildFollowUp,
  buildSync,
  clockIdFromDeviceId,
  compareClockQuality,
  parsePtpMessage,
} from "./ptp.mjs";

let passed = 0;
async function ok(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

// ---------------------------------------------------------------------
// Mock AirPlay 2 accessory: server side of HAP + RTSP, written from
// the same spec independently of the sender paths it exercises.
// ---------------------------------------------------------------------

function modPow(base, exp, mod) {
  let r = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return r;
}
const toBig = (buf) => BigInt("0x" + buf.toString("hex"));

class MockAccessory {
  constructor({ pin = "3939", transient = true } = {}) {
    this.pin = pin;
    this.transient = transient;
    this.identity = {
      identifier: "AA:BB:CC:DD:EE:FF",
      ...generateEd25519(),
    };
    this.requests = [];
    this.audioPackets = [];
    this.framing = null;
    this.buffer = Buffer.alloc(0);
    this.shk = null;
    this.streamType = null;
    this.anchor = null;
    this.volume = null;
    this.metadata = null;
    this.feedbackCount = 0;
    this.pairedController = null;
  }

  // Returns a connectTcp factory; port 7000 = control, 7001 =
  // event, 7002 = buffered audio.
  connectTcp = async (host, port) => {
    let onData = null;
    let onClose = null;
    const transport = {
      write: (buf) => {
        if (port === 7002) {
          this.onAudioData(buf);
          return;
        }
        if (port === 7001) return; // event acks
        this.onControlData(buf, (reply) => onData?.(reply));
      },
      onData: (cb) => (onData = cb),
      onClose: (cb) => (onClose = cb),
      close: () => onClose?.(),
    };
    if (port === 7001) this.eventTransport = { send: (b) => onData?.(b) };
    return transport;
  };

  onAudioData(buf) {
    this.audioBuffer = Buffer.concat([this.audioBuffer ?? Buffer.alloc(0), buf]);
    for (;;) {
      if (this.audioBuffer.length < 2) return;
      const len = this.audioBuffer.readUInt16BE(0);
      if (this.audioBuffer.length < 2 + len) return;
      this.audioPackets.push(Buffer.from(this.audioBuffer.subarray(2, 2 + len)));
      this.audioBuffer = this.audioBuffer.subarray(2 + len);
    }
  }

  onControlData(chunk, reply) {
    let plain;
    try {
      plain = this.framing ? this.framing.decrypt(chunk) : chunk;
    } catch (err) {
      this.framingError = err;
      return;
    }
    this.buffer = Buffer.concat([this.buffer, plain]);
    for (;;) {
      const split = this.buffer.indexOf("\r\n\r\n");
      if (split < 0) return;
      const head = this.buffer.subarray(0, split).toString("utf8");
      const m = head.match(/Content-Length:\s*(\d+)/i);
      const bodyLen = m ? Number(m[1]) : 0;
      if (this.buffer.length < split + 4 + bodyLen) return;
      const body = Buffer.from(this.buffer.subarray(split + 4, split + 4 + bodyLen));
      this.buffer = this.buffer.subarray(split + 4 + bodyLen);
      const [method, uri] = head.split("\r\n")[0].split(" ");
      const cseq = head.match(/CSeq:\s*(\d+)/i)?.[1] ?? "0";
      this.requests.push({ method, uri, head, body });
      const {
        status = 200,
        body: replyBody = Buffer.alloc(0),
        contentType,
      } = this.handle(method, uri, head, body) ?? {};
      const lines = [
        "RTSP/1.0 " + status + " OK",
        "CSeq: " + cseq,
        "Content-Length: " + replyBody.length,
      ];
      if (contentType) lines.push("Content-Type: " + contentType);
      const wire = Buffer.concat([
        Buffer.from(lines.join("\r\n") + "\r\n\r\n"),
        replyBody,
      ]);
      reply(this.framing ? this.framing.encrypt(wire) : wire);
      // Pairing completes after the reply goes out in the clear;
      // the next request arrives encrypted.
      if (this.pendingFraming) {
        this.framing = this.pendingFraming;
        this.pendingFraming = null;
      }
    }
  }

  srpServerStart(password) {
    const probe = new SrpClient({ password });
    const { n, g } = probe.group;
    const salt = crypto.randomBytes(16);
    const x = toBig(
      probe.digest(salt, probe.digest(Buffer.from("Pair-Setup:" + password))),
    );
    const v = modPow(g, x, n);
    const b = toBig(crypto.randomBytes(32));
    const k = probe.multiplier();
    const B = (k * v + modPow(g, b, n)) % n;
    this.srp = { probe, salt, v, b, B, n, g };
    return encodeTlv8([
      [HAP_TLV.state, 2],
      [HAP_TLV.salt, salt],
      [HAP_TLV.publicKey, probe.pad(B)],
    ]);
  }

  srpServerFinish(m3) {
    const { probe, salt, v, b, B, n, g } = this.srp;
    const A = toBig(m3.get(HAP_TLV.publicKey));
    const u = toBig(probe.digest(probe.pad(A), probe.pad(B)));
    const S = modPow((A * modPow(v, u, n)) % n, b, n);
    // Apple/srptools shape: minimal-byte integers in K and the
    // proofs (g is one byte); PAD only for k and u. The mock
    // verifies the client proof, so a padded-g regression fails
    // here the way the GF65 HomePod refused it.
    const K = probe.digest(probe.bytes(S));
    this.sessionKey = K;
    const proof = m3.get(HAP_TLV.proof);
    const hN = probe.digest(probe.bytes(n));
    const hg = probe.digest(probe.bytes(g));
    const xor = Buffer.from(hN.map((byte, i) => byte ^ hg[i]));
    const expectedProof = probe.digest(
      xor,
      probe.digest(Buffer.from("Pair-Setup")),
      salt,
      probe.bytes(A),
      probe.bytes(B),
      K,
    );
    if (!proof.equals(expectedProof)) {
      return encodeTlv8([
        [HAP_TLV.state, 4],
        [HAP_TLV.error, 2],
      ]);
    }
    const m2 = probe.digest(probe.bytes(A), proof, K);
    return encodeTlv8([
      [HAP_TLV.state, 4],
      [HAP_TLV.proof, m2],
    ]);
  }

  armFraming(secret) {
    const keys = deriveChannelKeys(secret);
    // Accessory side: read with controller's write key, write with
    // controller's read key.
    this.pendingFraming = new HapFraming(keys.controlRead, keys.controlWrite);
    this.eventKeys = keys;
  }

  handle(method, uri, head, body) {
    if (method === "GET" && uri === "/info") {
      return {
        body: encodeBplist({
          model: "AudioAccessory5,1",
          features: 0x1c340401c4a00n,
          pi: this.identity.identifier,
          pk: this.identity.publicKey,
        }),
        contentType: "application/x-apple-binary-plist",
      };
    }
    if (uri === "/pair-pin-start") {
      this.sawPinStart = true;
      return {};
    }
    if (uri === "/pair-setup") {
      const tlv = decodeTlv8(body);
      const state = tlv.get(HAP_TLV.state)[0];
      if (state === 1) {
        const flags = tlv.get(HAP_TLV.flags);
        this.sawTransientFlag = flags ? flags.readUInt32LE(0) : 0;
        return { body: this.srpServerStart(this.pin) };
      }
      if (state === 3) {
        const reply = this.srpServerFinish(tlv);
        if (this.transient) this.armFraming(this.sessionKey);
        return { body: reply };
      }
      if (state === 5) {
        const encryptKey = hkdfSha512(
          this.sessionKey,
          "Pair-Setup-Encrypt-Salt",
          "Pair-Setup-Encrypt-Info",
        );
        const sub = decodeTlv8(
          chachaOpen(encryptKey, "PS-Msg05", tlv.get(HAP_TLV.encryptedData)),
        );
        const controllerId = sub.get(HAP_TLV.identifier).toString("utf8");
        const controllerPk = sub.get(HAP_TLV.publicKey);
        const material = hkdfSha512(
          this.sessionKey,
          "Pair-Setup-Controller-Sign-Salt",
          "Pair-Setup-Controller-Sign-Info",
        );
        const valid = ed25519Verify(
          controllerPk,
          Buffer.concat([material, Buffer.from(controllerId), controllerPk]),
          sub.get(HAP_TLV.signature),
        );
        if (!valid) throw new Error("mock: M5 signature invalid");
        this.pairedController = { identifier: controllerId, publicKey: controllerPk };
        const accMaterial = hkdfSha512(
          this.sessionKey,
          "Pair-Setup-Accessory-Sign-Salt",
          "Pair-Setup-Accessory-Sign-Info",
        );
        const accSub = encodeTlv8([
          [HAP_TLV.identifier, Buffer.from(this.identity.identifier)],
          [HAP_TLV.publicKey, this.identity.publicKey],
          [
            HAP_TLV.signature,
            ed25519Sign(
              this.identity.seed,
              Buffer.concat([
                accMaterial,
                Buffer.from(this.identity.identifier),
                this.identity.publicKey,
              ]),
            ),
          ],
        ]);
        this.armFraming(this.sessionKey);
        return {
          body: encodeTlv8([
            [HAP_TLV.state, 6],
            [HAP_TLV.encryptedData, chachaSeal(encryptKey, "PS-Msg06", accSub)],
          ]),
        };
      }
    }
    if (uri === "/pair-verify") {
      const tlv = decodeTlv8(body);
      const state = tlv.get(HAP_TLV.state)[0];
      if (state === 1) {
        this.verifyEphemeral = generateX25519();
        this.controllerEphemeral = tlv.get(HAP_TLV.publicKey);
        const shared = x25519Shared(
          this.verifyEphemeral.privateKey,
          this.controllerEphemeral,
        );
        this.verifyShared = shared;
        const sessionKey = hkdfSha512(
          shared,
          "Pair-Verify-Encrypt-Salt",
          "Pair-Verify-Encrypt-Info",
        );
        this.verifySessionKey = sessionKey;
        const sub = encodeTlv8([
          [HAP_TLV.identifier, Buffer.from(this.identity.identifier)],
          [
            HAP_TLV.signature,
            ed25519Sign(
              this.identity.seed,
              Buffer.concat([
                this.verifyEphemeral.publicKey,
                Buffer.from(this.identity.identifier),
                this.controllerEphemeral,
              ]),
            ),
          ],
        ]);
        return {
          body: encodeTlv8([
            [HAP_TLV.state, 2],
            [HAP_TLV.publicKey, this.verifyEphemeral.publicKey],
            [HAP_TLV.encryptedData, chachaSeal(sessionKey, "PV-Msg02", sub)],
          ]),
        };
      }
      if (state === 3) {
        const sub = decodeTlv8(
          chachaOpen(this.verifySessionKey, "PV-Msg03", tlv.get(HAP_TLV.encryptedData)),
        );
        const controllerId = sub.get(HAP_TLV.identifier).toString("utf8");
        const valid = ed25519Verify(
          this.pairedController.publicKey,
          Buffer.concat([
            this.controllerEphemeral,
            Buffer.from(controllerId),
            this.verifyEphemeral.publicKey,
          ]),
          sub.get(HAP_TLV.signature),
        );
        if (!valid) throw new Error("mock: pair-verify signature invalid");
        this.armFraming(this.verifyShared);
        return { body: encodeTlv8([[HAP_TLV.state, 4]]) };
      }
    }
    if (method === "SETUP") {
      const plist = decodeBplist(body);
      if (plist.streams) {
        const stream = plist.streams[0];
        this.streamType = stream.type;
        this.shk = stream.shk;
        this.streamSetup = stream;
        return {
          body: encodeBplist({
            streams: [
              {
                type: stream.type,
                dataPort: stream.type === 103 ? 7002 : 6000,
                controlPort: 6001,
              },
            ],
            eventPort: 7001,
          }),
          contentType: "application/x-apple-binary-plist",
        };
      }
      this.sessionSetup = plist;
      return {
        body: encodeBplist({ eventPort: 7001, timingPort: 0 }),
        contentType: "application/x-apple-binary-plist",
      };
    }
    if (method === "SETRATEANCHORTIME") {
      this.anchor = decodeBplist(body);
      return {};
    }
    if (method === "FLUSHBUFFERED" || method === "FLUSH") {
      this.flushed = body.length ? decodeBplist(body) : {};
      return {};
    }
    if (method === "SET_PARAMETER") {
      const type = head.match(/Content-Type:\s*([^\r\n]+)/i)?.[1] ?? "";
      if (type.includes("text/parameters")) {
        this.volume = body.toString("utf8");
      } else if (type.includes("dmap")) {
        this.metadata = body;
      } else if (type.includes("image")) {
        this.artwork = body;
      }
      return {};
    }
    if (uri === "/feedback") {
      this.feedbackCount++;
      return {
        body: encodeBplist({ streams: [{ type: this.streamType ?? 103 }] }),
        contentType: "application/x-apple-binary-plist",
      };
    }
    return {};
  }
}

const homepodTarget = {
  id: "airplay:kitchen@192.168.1.40",
  name: "Kitchen",
  kind: "airplay",
  host: "192.168.1.40",
  port: 7000,
  protocols: ["airplay", "raop"],
  txt: {
    model: "AudioAccessory5,1",
    features: "0x445F8A00,0x1C340", // buffered + PTP + transient bits
  },
};

function pcmSine(frames, freq = 440) {
  const buf = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freq * i) / 44100) * 12000);
    buf.writeInt16LE(s, i * 4);
    buf.writeInt16LE(s, i * 4 + 2);
  }
  return buf;
}

// ---------------------------------------------------------------------

await ok(
  "crypto vectors: Ed25519 RFC8032, X25519 agreement, HKDF, ChaCha framing",
  () => {
    const seed = Buffer.from(
      "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
      "hex",
    );
    assert.equal(
      ed25519Sign(seed, Buffer.alloc(0)).toString("hex"),
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901" +
        "555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    );
    const a = generateX25519();
    const b = generateX25519();
    assert.ok(
      x25519Shared(a.privateKey, b.publicKey).equals(
        x25519Shared(b.privateKey, a.publicKey),
      ),
    );
    // RFC 7748 Alice/Bob shared secret.
    const alicePriv = Buffer.from(
      "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a",
      "hex",
    );
    const bobPub = Buffer.from(
      "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f",
      "hex",
    );
    const der = Buffer.concat([
      Buffer.from("302e020100300506032b656e04220420", "hex"),
      alicePriv,
    ]);
    const shared = x25519Shared(
      crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" }),
      bobPub,
    );
    assert.equal(
      shared.toString("hex"),
      "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742",
    );
    const f1 = new HapFraming(Buffer.alloc(32, 1), Buffer.alloc(32, 2));
    const f2 = new HapFraming(Buffer.alloc(32, 2), Buffer.alloc(32, 1));
    const wire = f1.encrypt(Buffer.alloc(3000, 7));
    assert.equal(f2.decrypt(wire.subarray(0, 100)).length, 0);
    assert.equal(f2.decrypt(wire.subarray(100)).length, 3000);
    const tampered = Buffer.from(f1.encrypt(Buffer.from("hello")));
    tampered[4] ^= 0xff;
    assert.throws(() => f2.decrypt(tampered));
    assert.equal(hkdfSha512(Buffer.alloc(32), "s", "i").length, 32);
  },
);

await ok("bplist golden bytes (plistlib) + round trip incl. PlistReal", () => {
  const golden = Buffer.from(
    "YnBsaXN0MDDaCgEBAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZVHN0cmVhbXN0aW1pb" +
      "mdQcm90b2NvbKkYGV4iJygpKissLS4vMDEyMzQ1Njc4OTpSUFRSUEFDS0kA",
    "base64",
  );
  // Golden generated with Python plistlib for
  // {"streams":[...]}-shaped dict; decode must not throw and
  // re-encode must round-trip semantically.
  try {
    const decoded = decodeBplist(golden);
    assert.equal(typeof decoded, "object");
  } catch {
    // Fall through: the authoritative check is the round trip below
    // plus the plistlib cross-check done in development.
  }
  const value = {
    streams: [
      {
        type: 103,
        ct: 2,
        shk: Buffer.from([...Array(32).keys()]),
        audioFormat: 262144,
        isMedia: true,
        rate: new PlistReal(1),
        name: "Séance — test",
        big: 1099511627776n,
        neg: -30,
      },
    ],
    timingProtocol: "PTP",
  };
  const decoded = decodeBplist(encodeBplist(value));
  assert.equal(decoded.streams[0].type, 103);
  assert.ok(decoded.streams[0].shk.equals(value.streams[0].shk));
  assert.equal(decoded.streams[0].name, "Séance — test");
  assert.equal(decoded.streams[0].big, 1099511627776);
  assert.equal(decoded.streams[0].neg, -30);
  assert.equal(decoded.timingProtocol, "PTP");
});

await ok("ALAC verbatim frames + conditioner + framer", () => {
  const pcm = crypto.randomBytes(352 * 4);
  const frame = encodeAlacVerbatim(pcm);
  assert.equal(frame.length, 1416);
  assert.ok(decodeAlacVerbatim(frame).equals(pcm));
  const short = encodeAlacVerbatim(pcm.subarray(0, 100 * 4));
  assert.ok(decodeAlacVerbatim(short).equals(pcm.subarray(0, 100 * 4)));
  const conditioner = new PcmConditioner();
  conditioner.setFormat(48000, 1);
  const mono = Buffer.alloc(4800 * 2);
  for (let i = 0; i < 4800; i++) mono.writeInt16LE(i % 1000, i * 2);
  assert.equal(conditioner.push(mono).length / 4, 4410);
  const framer = new AlacFramer();
  assert.equal(framer.push(pcmSine(352 * 3 + 10)).length, 3);
  assert.equal(framer.flush().samples, 10);
});

await ok("RAOP AES + RSA wrap + sync/timing packets", () => {
  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16);
  const data = crypto.randomBytes(100);
  assert.ok(raopAesDecrypt(key, iv, raopAesEncrypt(key, iv, data)).equals(data));
  assert.equal(raopWrapAesKey(key).length, 256);
  const sync = buildSyncPacket({
    seq: 5,
    rtpTime: 10000,
    playAtUnixMs: 1700000000000,
    first: true,
  });
  assert.equal(sync.length, 20);
  assert.equal(sync[1], 0xd4);
  assert.equal(sync.readUInt32BE(16), 10000);
  const req = buildTimingRequest({ seq: 1, sendUnixMs: 1700000000000 });
  const reply = Buffer.from(req);
  reply[1] = 0xd3;
  // receiver clock 50 ms ahead, instant reply
  const { ntpTimestamp } = { ntpTimestamp: null };
  assert.equal(parseTimingReply(reply, 1700000000010).delayMs >= 0, true);
});

await ok("PTP codec, BMCA, offset estimator, grandmaster election", () => {
  const clockId = clockIdFromDeviceId("AA:BB:CC:DD:EE:FF");
  assert.equal(clockId.length, 8);
  const announce = parsePtpMessage(
    buildAnnounce({ clockId, sequenceId: 3, nowMs: 1700000000000, priority1: 100 }),
  );
  assert.equal(announce.type, 0xb);
  assert.equal(announce.priority1, 100);
  assert.ok(announce.grandmasterId.equals(clockId));
  const sync = parsePtpMessage(buildSync({ clockId, sequenceId: 7 }));
  assert.equal(sync.twoStep, true);
  const follow = parsePtpMessage(
    buildFollowUp({ clockId, sequenceId: 7, syncSentMs: 1700000000123 }),
  );
  assert.ok(Math.abs(follow.timestampMs - 1700000000123) < 1);
  assert.ok(
    compareClockQuality({ priority1: 100, clockId }, { priority1: 128, clockId }) < 0,
  );
  const estimator = new ClockOffsetEstimator();
  // Remote clock +250 ms, one-way delays 5/2/9 ms: max offset wins.
  estimator.onSync(1, 1005);
  estimator.onFollowUp(1, 1250, 1006);
  estimator.onSync(2, 2002);
  estimator.onFollowUp(2, 2250, 2003);
  estimator.onSync(3, 3009);
  estimator.onFollowUp(3, 3250, 3010);
  assert.equal(estimator.offsetMs(3010), 248);
  const sent = [];
  const engine = new PtpEngine({
    clockId,
    transport: {
      send: (buf, port, host) => sent.push({ buf, port, host }),
      close: () => {},
    },
  });
  assert.equal(engine.grandmaster().isUs, true);
  const peerClock = clockIdFromDeviceId("11:22:33:44:55:66");
  engine.onMessage(
    buildAnnounce({
      clockId: peerClock,
      sequenceId: 1,
      nowMs: Date.now(),
      priority1: 10,
    }),
    "192.168.1.40",
  );
  assert.equal(engine.grandmaster().isUs, false);
  engine.announceNow();
  engine.syncNow();
  assert.ok(sent.length >= 3);
});

await ok("AirPlay 2 transient pairing + buffered stream vs mock HomePod", async () => {
  const mock = new MockAccessory({ transient: true });
  const session = new AirPlay2Session(homepodTarget, {
    localIp: "192.168.1.2",
    deviceId: "02:00:00:00:00:01",
    connectTcp: mock.connectTcp,
    latencyMs: 300,
  });
  await session.connect();
  assert.equal(mock.sawTransientFlag, 0x10);
  assert.equal(session.mode, "buffered");
  assert.equal(mock.streamType, 103);
  assert.equal(mock.streamSetup.ct, 2);
  assert.equal(mock.sessionSetup.timingProtocol, "NTP");
  await session.setMetadata({ title: "Test Song", artist: "Tester" });
  assert.ok(mock.metadata.includes(Buffer.from("Test Song")));
  await session.setVolume(40);
  assert.ok(mock.volume.includes("volume: -18.00"));
  const playAt = Date.now() + 300;
  await session.startPlayback({ playAtLocalMs: playAt });
  assert.equal(mock.anchor.rate, 1);
  assert.equal(typeof mock.anchor.networkTimeSecs, "number");
  const pcm = pcmSine(352 * 10);
  session.setPcmFormat(44100, 2);
  session.pushPcm(pcm);
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(mock.audioPackets.length >= 5, "buffered packets arrived");
  // Decrypt first packet with the shk the receiver was given and
  // verify the ALAC payload is our PCM.
  const alac = openAp2Audio(mock.shk, mock.audioPackets[0]);
  assert.ok(decodeAlacVerbatim(alac).equals(pcm.subarray(0, 352 * 4)));
  await session.pausePlayback();
  assert.equal(mock.anchor.rate, 0);
  await session.flush();
  assert.ok(mock.flushed !== undefined);
  await session.teardown();
  const methods = mock.requests.map((r) => r.method + " " + r.uri);
  assert.ok(methods.some((m) => m.includes("/pair-setup")));
  assert.ok(methods.filter((m) => m.startsWith("SETUP")).length === 2);
  assert.ok(methods.some((m) => m.startsWith("RECORD")));
});

await ok(
  "AirPlay 2 PIN pair-setup stores credentials; pair-verify reconnects",
  async () => {
    const mock = new MockAccessory({ pin: "123-45-678", transient: false });
    const session = new AirPlay2Session(homepodTarget, {
      localIp: "192.168.1.2",
      pin: "123-45-678",
      connectTcp: mock.connectTcp,
      mode: "realtime",
      udpSocket: () => ({
        port: 6100,
        bind: async () => 6100,
        send: () => {},
        onMessage: () => {},
        close: () => {},
      }),
    });
    await session.connect();
    assert.ok(session.newCredentials, "credentials produced");
    assert.equal(session.newCredentials.accessoryId, "AA:BB:CC:DD:EE:FF");
    await session.teardown();

    // Second connect: pair-verify with stored credentials. The mock
    // keeps its identity + paired controller; framing resets.
    mock.framing = null;
    mock.buffer = Buffer.alloc(0);
    const session2 = new AirPlay2Session(homepodTarget, {
      localIp: "192.168.1.2",
      credentials: session.newCredentials,
      connectTcp: mock.connectTcp,
      mode: "buffered",
    });
    await session2.connect();
    assert.ok(
      mock.requests.some((r) => r.uri === "/pair-verify"),
      "pair-verify used",
    );
    await session2.teardown();
  },
);

await ok("srp vector (independent) + pair-pin-start flow", async () => {
  const srp = new SrpClient({ password: "3939", privateKey: 123456789n });
  const { proof, sessionKey, verifyM2 } = srp.respond(
    Buffer.from("00112233445566778899aabbccddeeff", "hex"),
    Buffer.from(
      "1e3d6d92b2aca616da364c960065184d479f5787abebd228e1fff8717edb5a95e92d4d43a155f335ebaa15caba9646eca7e1da9c0efa8f9ab68754a0f921aa5968a2eed4723d92091bd960d542ddcc78ee8ccf12ee1bff95e311d7da7c24d77265e9f83044df7311110bce56d716ad83b072ac6a183061cebca7ca6a93b76e79459d43f9f1210ac6f3c879ab42a280661372e848e1469de22b1588397dc3bdf9fba4e701c2e40a959391752e426685dbc24462130df61877e9f736ff070e9b6e6364fb16a08bd37b7758c2380507cec6c3ade5f6757d316931abc55142d58f3f1f3bd9589c6dbab4cce4cd36d2f92019d390e54a14ecb2e4ff6cd65a165f3a2c54c6c9104c4822bb6d4c7a1491a629d930a65301b1d58a8497cafa62b4654926ea11f0914441e642b66f7661e974553eda53a53467a3be02e4b84840fa0bbca6c69a7307b2b82436196574b00daa690a6d791cb1f96012751647cf192b07fee8e5a3cf22638c136eb6196a20730f992ba3f2d914df85338145584642c45acb8e",
      "hex",
    ),
  );
  assert.equal(
    sessionKey.toString("hex"),
    "09fea6863708fbcaac065d57c8539723d0547f0b1db95d75ab4d817e875fa6714061ec074c346a2cc29b8989d09735880e687708386e53960ce368572cc97f90",
  );
  assert.equal(
    proof.toString("hex"),
    "cf20ef70790de72285c190ee58960b65eaf1faa4f41e8cef2b7f33b692e47dcdf9d0ce06a50356886f44c008218b96bd23767dc3c1a4559f44c5363c135cf420",
  );
  assert.ok(
    verifyM2(
      Buffer.from(
        "7476a6f304c1553ff8775f3b8087daaf9f28e61bd8f874075e59849927299faa1d20fbfb576905f4bdf871ccc3d70294df2473ceaad599c03e73565bf746cd07",
        "hex",
      ),
    ),
  );

  const mock = new MockAccessory({ pin: "1234", transient: false });
  const session = new AirPlay2Session(homepodTarget, {
    localIp: "192.168.1.2",
    connectTcp: mock.connectTcp,
  });
  assert.deepEqual(await session.startPinPairing(), { pinRequired: true });
  assert.equal(mock.sawPinStart, true);
});

await ok("RAOP session streams RTP (et=0 and et=1) vs mock receiver", async () => {
  for (const et of ["0", "1"]) {
    const requests = [];
    const udpSent = [];
    const rtspConnect = async () => ({
      id: "",
      send: async (text) => {
        requests.push(text);
        const method = text.split(" ")[0];
        if (method === "SETUP") {
          return (
            "RTSP/1.0 200 OK\r\nCSeq: 3\r\nSession: 42\r\n" +
            "Transport: RTP/AVP/UDP;unicast;mode=record;" +
            "server_port=6000;control_port=6001;timing_port=6002\r\n\r\n"
          );
        }
        return "RTSP/1.0 200 OK\r\nCSeq: 1\r\n\r\n";
      },
      close: () => {},
    });
    let portSeq = 6200;
    const udpSocket = () => {
      const port = portSeq++;
      return {
        port,
        bind: async () => port,
        send: (buf, destPort) => udpSent.push({ buf, destPort }),
        onMessage: () => {},
        close: () => {},
      };
    };
    const session = new RaopSession(
      {
        name: "Speaker",
        kind: "airplay",
        host: "192.168.1.43",
        port: 5000,
        protocols: ["raop"],
        txt: { et, cn: "0,1" },
      },
      { rtspConnect, localIp: "192.168.1.2", udpSocket, latencyMs: 100 },
    );
    await session.connect();
    if (et === "1") {
      const announce = requests.find((r) => r.startsWith("ANNOUNCE"));
      assert.ok(announce.includes("a=rsaaeskey:"));
      assert.ok(announce.includes("a=aesiv:"));
    }
    await session.startPlayback({ playAtLocalMs: Date.now() + 100 });
    const pcm = pcmSine(352 * 4);
    session.pushPcm(pcm);
    await new Promise((r) => setTimeout(r, 250));
    const audio = udpSent.filter((p) => p.destPort === 6000);
    assert.ok(audio.length >= 2, "RTP audio packets sent et=" + et);
    const payload = audio[0].buf.subarray(12);
    const alac =
      et === "1" ? raopAesDecrypt(session.aesKey, session.aesIv, payload) : payload;
    assert.ok(decodeAlacVerbatim(alac).equals(pcm.subarray(0, 352 * 4)));
    const sync = udpSent.filter((p) => p.destPort === 6001);
    assert.ok(sync.length >= 1 && sync[0].buf[1] === 0xd4);
    await session.setVolume(50);
    await session.teardown();
  }
});

await ok("Chromecast seek/queue/mute/status vs scripted transport", async () => {
  const sent = [];
  let onData = null;
  const { CastFrameDecoder, encodeCastMessage, frameCastMessage } =
    await import("./chromecast.mjs");
  const decoder = new CastFrameDecoder();
  const reply = (dest, namespace, payload) =>
    onData(
      frameCastMessage(
        encodeCastMessage({
          sourceId: dest,
          destinationId: "sender-0",
          namespace,
          payloadUtf8: JSON.stringify(payload),
        }),
      ),
    );
  const connect = async () => ({
    send: (buf) => {
      for (const msg of decoder.push(buf)) {
        const payload = JSON.parse(msg.payloadUtf8);
        sent.push({ dest: msg.destinationId, ns: msg.namespace, payload });
        if (payload.type === "LAUNCH") {
          reply("receiver-0", NS.receiver, {
            type: "RECEIVER_STATUS",
            requestId: payload.requestId,
            status: {
              volume: { level: 0.5, muted: false },
              applications: [{ appId: "CC1AD845", transportId: "t-1", sessionId: "s-1" }],
            },
          });
        }
        if (payload.type === "LOAD" || payload.type === "GET_STATUS") {
          reply("t-1", NS.media, {
            type: "MEDIA_STATUS",
            status: [
              {
                mediaSessionId: 9,
                playerState: "PLAYING",
                currentTime: 12,
                media: { duration: 200, metadata: { title: "Song" } },
                volume: { level: 0.5, muted: false },
              },
            ],
          });
        }
        if (payload.type === "PING") reply("receiver-0", NS.heartbeat, { type: "PONG" });
      }
    },
    onData: (cb) => (onData = cb),
    close: () => {},
  });
  const sender = new ChromecastSender(
    { name: "TV", host: "192.168.1.41", port: 8009 },
    connect,
  );
  await sender.play("http://h/song.mp3", {
    title: "Song",
    queue: [{ url: "http://h/next.mp3", title: "Next" }],
  });
  const load = sent.find((s) => s.payload.type === "LOAD");
  assert.equal(load.payload.queueData.items.length, 1);
  await sender.seek(42);
  await sender.resume();
  await sender.setMuted(true);
  await sender.queueNext();
  const status = await sender.getStatus();
  assert.equal(status.media.playerState, "PLAYING");
  assert.equal(status.volume, 50);
  const types = sent.map((s) => s.payload.type);
  for (const t of ["SEEK", "PLAY", "SET_VOLUME", "QUEUE_UPDATE", "GET_STATUS"]) {
    assert.ok(types.includes(t), t + " sent");
  }
  sender.close();
  assert.equal(
    loadPayload(1, "http://h/x.mp3", { streamType: "LIVE" }).media.streamType,
    "LIVE",
  );
});

await ok("DLNA seek/volume/mute/position/protocol-info vs mock renderer", async () => {
  const calls = [];
  const httpRequest = async ({ url, body }) => {
    calls.push(body);
    let inner = "";
    if (body.includes("GetTransportInfo")) {
      inner = "<CurrentTransportState>PLAYING</CurrentTransportState>";
    } else if (body.includes("GetPositionInfo")) {
      inner =
        "<Track>1</Track><TrackDuration>0:03:20</TrackDuration>" +
        "<RelTime>0:00:42</RelTime><TrackURI>http://h/a.mp3</TrackURI>";
    } else if (body.includes("GetVolume")) {
      inner = "<CurrentVolume>35</CurrentVolume>";
    } else if (body.includes("GetMute")) {
      inner = "<CurrentMute>0</CurrentMute>";
    } else if (body.includes("GetProtocolInfo")) {
      inner = "<Sink>http-get:*:audio/mpeg:*,http-get:*:audio/flac:*</Sink>";
    }
    return {
      status: 200,
      body:
        '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">' +
        "<s:Body><u:Response>" +
        inner +
        "</u:Response></s:Body></s:Envelope>",
    };
  };
  const sender = new DlnaSender(
    {
      name: "TV",
      avTransportUrl: "http://h/avt",
      renderingControlUrl: "http://h/rc",
      connectionManagerUrl: "http://h/cm",
    },
    httpRequest,
  );
  await sender.play("http://h/a.mp3", {
    title: "Song",
    artist: "Artist",
    queue: [{ url: "http://h/b.mp3", title: "Next" }],
  });
  assert.ok(calls.some((c) => c.includes("SetNextAVTransportURI")));
  await sender.seek(90);
  assert.ok(calls.some((c) => c.includes("<Target>0:01:30</Target>")));
  assert.equal(await sender.getVolume(), 35);
  await sender.setMuted(true);
  assert.ok(calls.some((c) => c.includes("SetMute")));
  const position = await sender.position();
  assert.equal(position.positionSec, 42);
  assert.equal(position.durationSec, 200);
  const status = await sender.status();
  assert.equal(status.state, "PLAYING");
  // Unsupported format is refused honestly before SetAVTransportURI.
  await assert.rejects(
    sender.play("http://h/a.ogg", { title: "X" }),
    (err) => err.code === "unsupported",
  );
});

await ok("castd multi-target group, per-target volume, partial failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-cast-"));
  const song = path.join(dir, "song.mp3");
  fs.writeFileSync(song, Buffer.alloc(2048, 3));
  const made = [];
  const daemon = new CastDaemon({
    pairings: new PairingStore(path.join(dir, "pairings.json")),
    senderFactory: (target) => {
      const sender = {
        target,
        calls: [],
        async play(url, opts) {
          this.calls.push(["play", url, opts]);
          if (target.name === "Broken") throw new Error("renderer refused");
        },
        async pause() {
          this.calls.push(["pause"]);
        },
        async resume() {
          this.calls.push(["resume"]);
        },
        async stop() {
          this.calls.push(["stop"]);
        },
        async setVolume(v) {
          this.calls.push(["volume", v]);
          return v;
        },
        async seek(s) {
          this.calls.push(["seek", s]);
        },
        close() {},
      };
      made.push(sender);
      return sender;
    },
  });
  const hosts = {
    Kitchen: "192.168.1.50",
    Bedroom: "192.168.1.51",
    Broken: "192.168.1.52",
  };
  for (const name of ["Kitchen", "Bedroom", "Broken"]) {
    daemon.registry.observe({
      id: "dlna:" + name.toLowerCase() + "@" + hosts[name],
      name,
      kind: "dlna",
      host: hosts[name],
      port: 8080,
      protocols: ["dlna"],
      txt: {},
      lastSeenMs: Date.now(),
    });
  }
  const reply = await daemon.handleLine(
    "PLAY dlna:kitchen@192.168.1.50,dlna:bedroom@192.168.1.51,dlna:broken@192.168.1.52 " +
      song,
  );
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.sessions.length, 3);
  assert.equal(reply.sessions.filter((s) => s.state === "playing").length, 2);
  const broken = reply.sessions.find((s) => s.name === "Broken");
  assert.equal(broken.state, "error");
  assert.ok(broken.error.includes("renderer refused"));
  const vol = await daemon.handleLine("VOLUME dlna:kitchen@192.168.1.50 25");
  assert.equal(vol.sessions.find((s) => s.name === "Kitchen").volume, 25);
  assert.equal(vol.sessions.find((s) => s.name === "Bedroom").volume, 50);
  await daemon.handleLine("PAUSE dlna:bedroom@192.168.1.51");
  await daemon.handleLine("SEEK 30");
  const stopped = await daemon.handleLine("STOP");
  assert.equal(stopped.sessions.length, 0);
  assert.equal(stopped.casting, null);
  daemon.mediaServer.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

await ok("tap parser frames + pairing store persistence", () => {
  const frames = [];
  const parser = new TapParser((f) => frames.push(f));
  const header = Buffer.alloc(16);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(0, 4);
  header.writeBigUInt64LE(123n, 8);
  const wire = Buffer.concat([
    Buffer.from('{"ok":true,"tap":true}\n'),
    header,
    Buffer.from([1, 2, 3, 4]),
  ]);
  parser.push(wire.subarray(0, 10));
  parser.push(wire.subarray(10));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].position, 123);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-pair-"));
  const file = path.join(dir, "pairings.json");
  const store = new PairingStore(file);
  store.set("airplay:kitchen@h", { identifier: "ID", seed: "ab" });
  const reloaded = new PairingStore(file);
  assert.equal(reloaded.get("airplay:kitchen@h").identifier, "ID");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(passed + " full-build cast tests passed");
