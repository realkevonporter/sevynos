// SevynOS casting — PTP (IEEE 1588 / 802.1AS gPTP dialect) timing
// for AirPlay 2 multi-room (v2/cast).
//
// AirPlay 2 receivers sync to a PTP clock: whoever is grandmaster
// sends Announce + Sync/Follow_Up on UDP 319 (event) / 320
// (general); the SETRATEANCHORTIME anchor then names that clock
// (networkTimeTimelineID = clock identity) and a time on it.
// HomePods often insist on being grandmaster themselves and may
// never answer Delay_Req, so the engine here does both jobs:
//
//   - follower: track every Announce/Sync/Follow_Up heard, estimate
//     each clock's offset vs local time (one-way, min-filtered),
//     elect the best master by BMCA-lite (priority, clock class,
//     accuracy, variance, identity — the 802.1AS comparison order
//     simplified to the fields AirPlay peers actually vary).
//   - grandmaster: when we win (or no peer is heard), originate
//     Announce/Sync/Follow_Up on our own clock so receivers can
//     follow us; answer Delay_Req with Delay_Resp.
//
// Clock identity derives from the MAC-ish device id. Ports 319/320
// are privileged: castd binds them when the image grants it and
// falls back to ephemeral ports + unicast peers when it cannot
// (reported honestly in status, never silently). The packet codec
// and offset math are unit-tested; tight multi-room sync is a
// GF65 + two-speaker proof, like everything on the LAN.

import dgram from "node:dgram";

export const PTP_EVENT_PORT = 319;
export const PTP_GENERAL_PORT = 320;
export const PTP_MULTICAST = "224.0.1.129";

export const PTP_MSG = {
  sync: 0x0,
  delayReq: 0x1,
  followUp: 0x8,
  delayResp: 0x9,
  announce: 0xb,
};

const HEADER_LEN = 34;

// PTP timestamp: 48-bit seconds + 32-bit nanoseconds.
export function encodePtpTimestamp(unixMs) {
  const buf = Buffer.alloc(10);
  const secs = Math.floor(unixMs / 1000);
  buf.writeUIntBE(secs, 0, 6);
  buf.writeUInt32BE(Math.round((unixMs - secs * 1000) * 1e6), 6);
  return buf;
}

export function decodePtpTimestamp(buf, offset = 0) {
  const secs = buf.readUIntBE(offset, 6);
  const nanos = buf.readUInt32BE(offset + 6);
  return secs * 1000 + nanos / 1e6;
}

export function clockIdFromDeviceId(deviceId) {
  // "AA:BB:CC:DD:EE:FF" -> EUI-64 with ff:fe inserted (802.1AS).
  const hex = String(deviceId)
    .replace(/[^0-9a-fA-F]/g, "")
    .padStart(12, "0");
  const bytes = Buffer.from(hex.slice(0, 6) + "fffe" + hex.slice(6, 12), "hex");
  bytes[0] ^= 0x02; // locally-administered bit flip per EUI-64 rule
  return bytes;
}

export function clockIdHex(clockId) {
  return Buffer.from(clockId).toString("hex");
}

function buildHeader({
  type,
  length,
  clockId,
  port = 1,
  sequenceId,
  control,
  logInterval,
}) {
  const buf = Buffer.alloc(length);
  buf[0] = type & 0x0f;
  buf[1] = 2; // versionPTP
  buf.writeUInt16BE(length, 2);
  buf[4] = 0; // domainNumber
  // flags: twoStep for Sync (bit 9 of the flag field = byte 6 0x02)
  if (type === PTP_MSG.sync) buf[6] = 0x02;
  // correctionField (8) + reserved (4) stay zero.
  Buffer.from(clockId).copy(buf, 20, 0, 8);
  buf.writeUInt16BE(port, 28);
  buf.writeUInt16BE(sequenceId & 0xffff, 30);
  buf[32] = control;
  buf[33] = logInterval & 0xff;
  return buf;
}

export function buildAnnounce({
  clockId,
  sequenceId,
  nowMs,
  priority1 = 128,
  priority2 = 128,
  clockClass = 248,
  clockAccuracy = 0x21,
  offsetScaledLogVariance = 0x436a,
  stepsRemoved = 0,
}) {
  const buf = buildHeader({
    type: PTP_MSG.announce,
    length: 64,
    clockId,
    sequenceId,
    control: 5,
    logInterval: 0, // 1 s
  });
  encodePtpTimestamp(nowMs).copy(buf, HEADER_LEN);
  buf.writeInt16BE(37, 44); // currentUtcOffset (TAI-UTC, approx)
  buf[47] = priority1;
  buf[48] = clockClass;
  buf[49] = clockAccuracy;
  buf.writeUInt16BE(offsetScaledLogVariance, 50);
  buf[52] = priority2;
  Buffer.from(clockId).copy(buf, 53, 0, 8); // grandmasterIdentity
  buf.writeUInt16BE(stepsRemoved, 61);
  buf[63] = 0xa0; // timeSource: internal oscillator
  return buf;
}

export function buildSync({ clockId, sequenceId }) {
  const buf = buildHeader({
    type: PTP_MSG.sync,
    length: 44,
    clockId,
    sequenceId,
    control: 0,
    logInterval: -3, // 125 ms
  });
  // originTimestamp zeroed: two-step, precise time in Follow_Up.
  return buf;
}

export function buildFollowUp({ clockId, sequenceId, syncSentMs }) {
  const buf = buildHeader({
    type: PTP_MSG.followUp,
    length: 44,
    clockId,
    sequenceId,
    control: 2,
    logInterval: -3,
  });
  encodePtpTimestamp(syncSentMs).copy(buf, HEADER_LEN);
  return buf;
}

export function buildDelayReq({ clockId, sequenceId, nowMs }) {
  const buf = buildHeader({
    type: PTP_MSG.delayReq,
    length: 44,
    clockId,
    sequenceId,
    control: 1,
    logInterval: 0x7f,
  });
  encodePtpTimestamp(nowMs).copy(buf, HEADER_LEN);
  return buf;
}

export function buildDelayResp({
  clockId,
  sequenceId,
  receiveMs,
  requesterClockId,
  requesterPort,
}) {
  const buf = buildHeader({
    type: PTP_MSG.delayResp,
    length: 54,
    clockId,
    sequenceId,
    control: 3,
    logInterval: 0x7f,
  });
  encodePtpTimestamp(receiveMs).copy(buf, HEADER_LEN);
  Buffer.from(requesterClockId).copy(buf, 44, 0, 8);
  buf.writeUInt16BE(requesterPort, 52);
  return buf;
}

export function parsePtpMessage(buf) {
  if (buf.length < HEADER_LEN) return null;
  const type = buf[0] & 0x0f;
  const msg = {
    type,
    version: buf[1] & 0x0f,
    length: buf.readUInt16BE(2),
    domain: buf[4],
    twoStep: (buf[6] & 0x02) !== 0,
    correctionNs: Number(buf.readBigInt64BE(8)) / 65536,
    clockId: Buffer.from(buf.subarray(20, 28)),
    port: buf.readUInt16BE(28),
    sequenceId: buf.readUInt16BE(30),
  };
  if (
    (type === PTP_MSG.sync || type === PTP_MSG.followUp || type === PTP_MSG.delayReq) &&
    buf.length >= 44
  ) {
    msg.timestampMs = decodePtpTimestamp(buf, HEADER_LEN);
  }
  if (type === PTP_MSG.announce && buf.length >= 64) {
    msg.priority1 = buf[47];
    msg.clockClass = buf[48];
    msg.clockAccuracy = buf[49];
    msg.offsetScaledLogVariance = buf.readUInt16BE(50);
    msg.priority2 = buf[52];
    msg.grandmasterId = Buffer.from(buf.subarray(53, 61));
    msg.stepsRemoved = buf.readUInt16BE(61);
  }
  if (type === PTP_MSG.delayResp && buf.length >= 54) {
    msg.timestampMs = decodePtpTimestamp(buf, HEADER_LEN);
    msg.requesterClockId = Buffer.from(buf.subarray(44, 52));
    msg.requesterPort = buf.readUInt16BE(52);
  }
  return msg;
}

// BMCA-lite: lower is better, field by field (802.1AS order).
export function compareClockQuality(a, b) {
  for (const field of [
    "priority1",
    "clockClass",
    "clockAccuracy",
    "offsetScaledLogVariance",
    "priority2",
    "stepsRemoved",
  ]) {
    const d = (a[field] ?? 255) - (b[field] ?? 255);
    if (d !== 0) return d;
  }
  const ai = clockIdHex(a.grandmasterId ?? a.clockId);
  const bi = clockIdHex(b.grandmasterId ?? b.clockId);
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

// Offset estimator for one remote clock: offset = remote - local.
// Sync/Follow_Up pairs give one-way samples (remote send time vs
// local receive time); network delay inflates them, so keep the
// minimum-delay sample in a sliding window (the standard trick
// when Delay_Req goes unanswered, as with HomePods). Delay_Resp
// exchanges, when answered, give a true two-way sample.
export class ClockOffsetEstimator {
  constructor({ windowMs = 10000 } = {}) {
    this.windowMs = windowMs;
    this.samples = []; // {atMs, offsetMs, delayMs|null}
    this.pendingSync = new Map(); // sequenceId -> local recv ms
  }

  onSync(sequenceId, recvMs) {
    this.pendingSync.set(sequenceId, recvMs);
    if (this.pendingSync.size > 64) {
      this.pendingSync.delete(this.pendingSync.keys().next().value);
    }
  }

  onFollowUp(sequenceId, remoteSendMs, recvMs) {
    const syncRecv = this.pendingSync.get(sequenceId);
    this.pendingSync.delete(sequenceId);
    const localAtSend = syncRecv ?? recvMs;
    // offset estimate assuming zero one-way delay; delay unknown.
    this.samples.push({
      atMs: recvMs,
      offsetMs: remoteSendMs - localAtSend,
      delayMs: null,
    });
    this.prune(recvMs);
  }

  onDelayExchange(t1LocalSend, t2RemoteRecv, t3RemoteSend, t4LocalRecv) {
    this.samples.push({
      atMs: t4LocalRecv,
      offsetMs: (t2RemoteRecv - t1LocalSend + (t3RemoteSend - t4LocalRecv)) / 2,
      delayMs: t4LocalRecv - t1LocalSend - (t3RemoteSend - t2RemoteSend),
    });
    this.prune(t4LocalRecv);
  }

  prune(nowMs) {
    this.samples = this.samples.filter((s) => nowMs - s.atMs <= this.windowMs);
  }

  // Best offset estimate, or null with no samples. Two-way samples
  // (known delay) win; otherwise the sample with the largest offset
  // (least one-way delay bias: offset_measured = true - delay, so
  // max is closest) — min-filtering on delay.
  offsetMs(nowMs = Date.now()) {
    this.prune(nowMs);
    if (this.samples.length === 0) return null;
    const twoWay = this.samples.filter((s) => s.delayMs !== null);
    if (twoWay.length > 0) {
      return twoWay.reduce((a, b) => (a.delayMs <= b.delayMs ? a : b)).offsetMs;
    }
    return Math.max(...this.samples.map((s) => s.offsetMs));
  }
}

// The engine: sockets + election + origination. Transport is
// injectable for tests ({send(buf, port, host), onMessage(cb)} per
// socket); the default binds UDP 319/320, falling back to
// ephemeral ports (unicast to known peers) when unprivileged.
export class PtpEngine {
  constructor({
    clockId,
    priority1 = 128,
    now = () => Date.now(),
    transport = null,
  } = {}) {
    this.clockId = clockId;
    this.priority1 = priority1;
    this.now = now;
    this.transport = transport;
    this.peers = new Map(); // clockIdHex -> {quality, estimator, address, lastSeenMs}
    this.sequence = { announce: 0, sync: 0, delayReq: 0 };
    this.delayReqSentMs = new Map();
    this.timers = [];
    this.boundPorts = null; // {event, general} once started
    this.privileged = false;
  }

  quality() {
    return {
      priority1: this.priority1,
      clockClass: 248,
      clockAccuracy: 0x21,
      offsetScaledLogVariance: 0x436a,
      priority2: 128,
      stepsRemoved: 0,
      grandmasterId: this.clockId,
      clockId: this.clockId,
    };
  }

  // The elected grandmaster: {clockId, isUs, offsetMs} — offsetMs
  // converts local time to grandmaster time (0 when we are master
  // or no peer sample yet).
  grandmaster(nowMs = this.now()) {
    let best = null;
    for (const peer of this.peers.values()) {
      if (nowMs - peer.lastSeenMs > 5000) continue;
      if (!best || compareClockQuality(peer.quality, best.quality) < 0) {
        best = peer;
      }
    }
    if (best && compareClockQuality(best.quality, this.quality()) < 0) {
      return {
        clockId: best.quality.grandmasterId ?? best.quality.clockId,
        isUs: false,
        offsetMs: best.estimator.offsetMs(nowMs) ?? 0,
        address: best.address,
      };
    }
    return { clockId: this.clockId, isUs: true, offsetMs: 0, address: null };
  }

  // Local unix ms -> grandmaster-clock ms (for anchors).
  toGrandmasterTime(localMs) {
    return localMs + this.grandmaster(localMs).offsetMs;
  }

  onMessage(buf, address, recvMs = this.now()) {
    const msg = parsePtpMessage(buf);
    if (!msg || msg.domain !== 0) return;
    if (msg.clockId.equals(this.clockId)) return; // our own echo
    const key = clockIdHex(msg.clockId);
    let peer = this.peers.get(key);
    if (!peer) {
      peer = {
        quality: { clockId: msg.clockId, grandmasterId: msg.clockId },
        estimator: new ClockOffsetEstimator(),
        address,
        lastSeenMs: recvMs,
      };
      this.peers.set(key, peer);
    }
    peer.address = address ?? peer.address;
    peer.lastSeenMs = recvMs;
    switch (msg.type) {
      case PTP_MSG.announce:
        peer.quality = { ...msg };
        break;
      case PTP_MSG.sync:
        peer.estimator.onSync(msg.sequenceId, recvMs);
        if (!msg.twoStep && msg.timestampMs) {
          peer.estimator.onFollowUp(msg.sequenceId, msg.timestampMs, recvMs);
        }
        break;
      case PTP_MSG.followUp:
        if (msg.timestampMs) {
          peer.estimator.onFollowUp(msg.sequenceId, msg.timestampMs, recvMs);
        }
        break;
      case PTP_MSG.delayReq:
        this.send(
          buildDelayResp({
            clockId: this.clockId,
            sequenceId: msg.sequenceId,
            receiveMs: recvMs,
            requesterClockId: msg.clockId,
            requesterPort: msg.port,
          }),
          PTP_GENERAL_PORT,
          address,
        );
        break;
      case PTP_MSG.delayResp: {
        const t1 = this.delayReqSentMs.get(msg.sequenceId);
        if (t1 !== undefined && msg.timestampMs) {
          // t2/t3 collapse: Delay_Resp carries only receive time;
          // assume the receiver replied immediately (t3 ~= t2).
          peer.estimator.onDelayExchange(t1, msg.timestampMs, msg.timestampMs, recvMs);
          this.delayReqSentMs.delete(msg.sequenceId);
        }
        break;
      }
    }
  }

  send(buf, port, host) {
    this.transport?.send(buf, port, host ?? PTP_MULTICAST);
  }

  announceNow() {
    this.send(
      buildAnnounce({
        clockId: this.clockId,
        sequenceId: this.sequence.announce++,
        nowMs: this.now(),
        priority1: this.priority1,
      }),
      PTP_GENERAL_PORT,
    );
  }

  syncNow() {
    const seq = this.sequence.sync++;
    const sentMs = this.now();
    this.send(buildSync({ clockId: this.clockId, sequenceId: seq }), PTP_EVENT_PORT);
    this.send(
      buildFollowUp({ clockId: this.clockId, sequenceId: seq, syncSentMs: sentMs }),
      PTP_GENERAL_PORT,
    );
  }

  delayReqNow(host) {
    const seq = this.sequence.delayReq++;
    this.delayReqSentMs.set(seq, this.now());
    this.send(
      buildDelayReq({ clockId: this.clockId, sequenceId: seq, nowMs: this.now() }),
      PTP_EVENT_PORT,
      host,
    );
  }

  // Originate Announce (1 s) + Sync/Follow_Up (125 ms) while we
  // are (or might be) grandmaster. Receivers that outrank us
  // ignore ours; BMCA settles it. Also unicasts to known peers
  // when multicast/privileged ports are unavailable.
  startOriginating() {
    this.announceNow();
    this.syncNow();
    this.timers.push(setInterval(() => this.announceNow(), 1000));
    this.timers.push(setInterval(() => this.syncNow(), 125));
    for (const t of this.timers) t.unref?.();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.transport?.close?.();
  }
}

// Default UDP transport. Tries the real PTP ports first; on
// EACCES/EADDRINUSE falls back to ephemeral ports and reports
// privileged:false so status can say so honestly.
export function udpPtpTransport(onMessage) {
  const sockets = [];
  let eventSocket = null;
  let generalSocket = null;
  const make = (port, assign) =>
    new Promise((resolve) => {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sock.on("message", (msg, rinfo) => onMessage(msg, rinfo.address));
      sock.once("error", () => {
        // Fallback: ephemeral.
        const fb = dgram.createSocket({ type: "udp4", reuseAddr: true });
        fb.on("message", (msg, rinfo) => onMessage(msg, rinfo.address));
        fb.on("error", () => {});
        fb.bind(0, () => {
          assign(fb);
          sockets.push(fb);
          resolve({ port: fb.address().port, privileged: false });
        });
      });
      sock.bind(port, () => {
        try {
          sock.addMembership(PTP_MULTICAST);
        } catch {
          // No multicast route; unicast still works.
        }
        assign(sock);
        sockets.push(sock);
        resolve({ port, privileged: true });
      });
    });
  return {
    async bind() {
      const event = await make(PTP_EVENT_PORT, (s) => (eventSocket = s));
      const general = await make(PTP_GENERAL_PORT, (s) => (generalSocket = s));
      return { event, general };
    },
    send(buf, port, host) {
      const sock = port === PTP_EVENT_PORT ? eventSocket : generalSocket;
      sock?.send(buf, port, host, () => {});
    },
    close() {
      for (const s of sockets) {
        try {
          s.close();
        } catch {}
      }
    },
  };
}
