// SevynOS casting — AirPlay 2 sender session (v2/cast).
//
// One session to one receiver (HomePod-class): HAP pairing
// (transient / PIN pair-setup / pair-verify, hap.mjs), encrypted
// RTSP control channel, binary-plist SETUP (session + stream),
// realtime (type 96, RTP/UDP) or buffered (type 103, RTP/TCP)
// ALAC audio sealed with ChaCha20-Poly1305, PTP/NTP timing
// anchors, /feedback keepalive, volume, DMAP metadata + artwork,
// event channel, FLUSH/FLUSHBUFFERED, TEARDOWN, and reconnect
// with re-pair + re-anchor.
//
// Multi-room is castd's job: N sessions sharing one groupUUID,
// one PTP engine, and one anchor instant (see castd.mjs) — each
// session here just anchors its RTP timeline to the grandmaster
// clock time it is handed.
//
// PCM in: pushPcm() takes the audiod tap's native-rate s16le;
// conditioning to 44.1k stereo + ALAC verbatim framing lives in
// alac.mjs. Packets are paced against the anchor: realtime sends
// ~250 ms ahead of audibility, buffered ~2 s (the receiver's
// buffer is the point of buffered mode).
//
// Transports are injectable (connectTcp / udpSocket) so the whole
// session runs against a scripted mock receiver in test-cast.mjs.
// A real HomePod accepting this is GF65-LAN proof, still owed —
// the mock proves wire shape and state machine, not Apple.

import crypto from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";
import {
  AlacFramer,
  PcmConditioner,
  SAMPLES_PER_FRAME,
  buildRtpHeader,
  buildSyncPacket,
  frameBuffered,
  sealAp2Audio,
} from "./alac.mjs";
import { parseFeatures, volumeDb } from "./airplay.mjs";
import { PlistReal, decodeBplist, encodeBplist } from "./bplist.mjs";
import { CastError } from "./dlna.mjs";
import { HapFraming, pairSetup, pairVerify } from "./hap.mjs";
import { clockIdFromDeviceId, clockIdHex } from "./ptp.mjs";

export const AP2_FEATURE = {
  audio: 1n << 9n,
  bufferedAudio: 1n << 40n,
  ptp: 1n << 41n,
  homeKitPairing: 1n << 46n,
  transientPairing: 1n << 48n,
  metadata: 1n << 50n,
};

export function airplayFeatures(target) {
  return parseFeatures(target.txt?.features ?? target.txt?.sf ?? target.txt?.ft);
}

export function supportsTransient(target) {
  return (airplayFeatures(target) & AP2_FEATURE.transientPairing) !== 0n;
}

export function supportsBuffered(target) {
  return (airplayFeatures(target) & AP2_FEATURE.bufferedAudio) !== 0n;
}

// --- RTSP over TCP, plain then HAP-encrypted --------------------------

function defaultConnectTcp(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.removeAllListeners("error");
      resolve({
        write: (buf) => socket.write(buf),
        onData: (cb) => socket.on("data", cb),
        onClose: (cb) => {
          socket.on("close", cb);
          socket.on("error", cb);
        },
        close: () => socket.destroy(),
      });
    });
    socket.setTimeout(10000, () => {
      socket.destroy();
      reject(new CastError("timeout", "connect to " + host + ":" + port + " timed out"));
    });
  });
}

export class RtspConnection {
  constructor(transport) {
    this.transport = transport;
    this.framing = null; // HapFraming once paired
    this.buffer = Buffer.alloc(0);
    this.waiter = null;
    this.queue = Promise.resolve();
    this.cseq = 0;
    this.closed = false;
    this.onClose = null;
    transport.onData((chunk) => this.onData(chunk));
    transport.onClose?.(() => {
      this.closed = true;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(new CastError("unreachable", "AirPlay connection closed"));
      }
      this.onClose?.();
    });
  }

  onData(chunk) {
    let plain;
    try {
      plain = this.framing ? this.framing.decrypt(chunk) : chunk;
    } catch (err) {
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(err);
      }
      return;
    }
    if (plain.length === 0) return;
    this.buffer = Buffer.concat([this.buffer, plain]);
    this.pump();
  }

  pump() {
    if (!this.waiter) return;
    const split = this.buffer.indexOf("\r\n\r\n");
    if (split < 0) return;
    const head = this.buffer.subarray(0, split).toString("utf8");
    const m = head.match(/Content-Length:\s*(\d+)/i);
    const bodyLen = m ? Number(m[1]) : 0;
    if (this.buffer.length < split + 4 + bodyLen) return;
    const body = Buffer.from(this.buffer.subarray(split + 4, split + 4 + bodyLen));
    this.buffer = this.buffer.subarray(split + 4 + bodyLen);
    const lines = head.split("\r\n");
    const statusMatch = lines[0].match(/^(?:RTSP\/1\.0|HTTP\/1\.1) (\d+) ?(.*)$/);
    const headers = {};
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
    }
    const w = this.waiter;
    this.waiter = null;
    w.resolve({
      status: statusMatch ? Number(statusMatch[1]) : 0,
      reason: statusMatch?.[2] ?? "",
      headers,
      body,
    });
  }

  // Serialized request/response. Body Buffer or string or null.
  request(method, uri, { headers = {}, body = null, timeoutMs = 15000 } = {}) {
    const run = () =>
      new Promise((resolve, reject) => {
        if (this.closed) {
          reject(new CastError("unreachable", "AirPlay connection is closed"));
          return;
        }
        const bodyBuf =
          body === null
            ? Buffer.alloc(0)
            : Buffer.isBuffer(body)
              ? body
              : Buffer.from(body);
        const lines = [method + " " + uri + " RTSP/1.0", "CSeq: " + ++this.cseq];
        for (const [k, v] of Object.entries(headers)) lines.push(k + ": " + v);
        if (body !== null) lines.push("Content-Length: " + bodyBuf.length);
        const wire = Buffer.concat([
          Buffer.from(lines.join("\r\n") + "\r\n\r\n", "utf8"),
          bodyBuf,
        ]);
        const timer = setTimeout(() => {
          if (this.waiter?.reject === reject) this.waiter = null;
          reject(new CastError("timeout", method + " " + uri + " timed out"));
        }, timeoutMs);
        this.waiter = {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        };
        this.transport.write(this.framing ? this.framing.encrypt(wire) : wire);
        this.pump();
      });
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  setEncryption(channelKeys) {
    this.framing = new HapFraming(channelKeys.controlWrite, channelKeys.controlRead);
  }

  close() {
    this.closed = true;
    this.transport.close();
  }
}

// --- DMAP metadata ------------------------------------------------------

function dmapTag(tag, payload) {
  const head = Buffer.alloc(8);
  head.write(tag, 0, "ascii");
  head.writeUInt32BE(payload.length, 4);
  return Buffer.concat([head, payload]);
}

export function buildDmapMetadata({
  title = "",
  artist = "",
  album = "",
  genre = "",
} = {}) {
  const parts = [];
  const str = (tag, value) => {
    if (value) parts.push(dmapTag(tag, Buffer.from(value, "utf8")));
  };
  str("minm", title);
  str("asar", artist);
  str("asal", album);
  str("asgn", genre);
  return dmapTag("mlit", Buffer.concat(parts));
}

// --- The session ---------------------------------------------------------

export class AirPlay2Session {
  constructor(
    target,
    {
      localIp = "127.0.0.1",
      deviceId = "02:00:00:00:00:01",
      groupUUID = crypto.randomUUID().toUpperCase(),
      ptp = null, // PtpEngine or null (NTP timing)
      credentials = null, // stored pair-setup credentials
      pin = null,
      mode = "auto", // auto | buffered | realtime
      connectTcp = defaultConnectTcp,
      udpSocket = null, // injectable {send,onMessage,bind,close,port}
      onEvent = null,
      onDisconnect = null,
      latencyMs = null,
    } = {},
  ) {
    this.target = target;
    this.localIp = localIp;
    this.deviceId = deviceId;
    this.groupUUID = groupUUID;
    this.ptp = ptp;
    this.credentials = credentials;
    this.pin = pin;
    this.mode =
      mode === "auto" ? (supportsBuffered(target) ? "buffered" : "realtime") : mode;
    this.connectTcp = connectTcp;
    this.udpSocketFactory = udpSocket;
    this.onEvent = onEvent;
    this.onDisconnect = onDisconnect;
    this.latencyMs = latencyMs ?? (this.mode === "buffered" ? 2000 : 250);
    this.sessionUUID = crypto.randomUUID().toUpperCase();
    this.sessionId = String(Math.floor(Math.random() * 1e9));
    this.ssrc = crypto.randomBytes(4).readUInt32BE(0);
    this.shk = crypto.randomBytes(32);
    this.seq = Math.floor(Math.random() * 0xffff);
    this.rtpTime = Math.floor(Math.random() * 0xffffffff) >>> 0;
    this.nonceCounter = 0n;
    this.conditioner = new PcmConditioner();
    this.framer = new AlacFramer();
    this.packetQueue = []; // {seq, rtpTime, samples, frame}
    this.anchor = null; // {rtpTime, playAtLocalMs, rate}
    this.playing = false;
    this.connected = false;
    this.info = null;
    this.eventPort = null;
    this.dataPort = null;
    this.controlPort = null;
    this.feedbackTimer = null;
    this.paceTimer = null;
    this.syncTimer = null;
    this.newCredentials = null;
    this.volumePercent = 50;
    this.metadata = {};
  }

  uri(path = "") {
    return "rtsp://" + this.localIp + "/" + this.sessionId + path;
  }

  baseHeaders(extra = {}) {
    return {
      "User-Agent": "AirPlay/366.0",
      "DACP-ID": this.deviceId.replace(/:/g, ""),
      "Active-Remote": "1",
      ...extra,
    };
  }

  async connect() {
    const transport = await this.connectTcp(this.target.host, this.target.port || 7000);
    this.conn = new RtspConnection(transport);
    this.conn.onClose = () => {
      if (this.connected) {
        this.connected = false;
        this.stopTimers();
        this.onDisconnect?.(this);
      }
    };
    // /info first: features, model, pairing identity (best-effort —
    // some receivers only answer it after pairing).
    try {
      const res = await this.conn.request("GET", "/info", {
        headers: this.baseHeaders(),
      });
      if (res.status === 200 && res.body.length > 0) {
        try {
          this.info = decodeBplist(res.body);
        } catch {
          this.info = null;
        }
      }
    } catch {
      this.info = null;
    }
    await this.pair();
    await this.setupSession();
    await this.setupStream();
    await this.connectEventChannel();
    await this.record();
    this.connected = true;
    this.startFeedback();
    return this;
  }

  // Ask a PIN receiver (Apple TV class) to display its pairing
  // code: POST /pair-pin-start on a short-lived connection.
  // Sending pair-setup M1 alone does not put a code on screen.
  // Returns { pinRequired: true }; the caller then collects the
  // code and runs pair-setup with it (credentials persist via
  // castd's pairing store, pair-verify on reconnect).
  async startPinPairing() {
    const transport = await this.connectTcp(this.target.host, this.target.port || 7000);
    const conn = new RtspConnection(transport);
    try {
      const res = await conn.request("POST", "/pair-pin-start", {
        headers: this.baseHeaders({ "X-Apple-HKP": "3" }),
      });
      if (res.status >= 400) {
        throw new CastError(
          "pairing",
          this.target.name +
            " refused to show a pairing code (HTTP " +
            res.status +
            " on /pair-pin-start)",
        );
      }
      return { pinRequired: true };
    } finally {
      conn.close();
    }
  }

  async pair() {
    const request = async (path, body, headers) => {
      const res = await this.conn.request("POST", path, {
        headers: this.baseHeaders({
          "Content-Type": "application/octet-stream",
          ...headers,
        }),
        body,
      });
      if (res.status >= 400) {
        throw new CastError(
          "pairing",
          path + " refused by " + this.target.name + " (HTTP " + res.status + ")",
        );
      }
      return res.body;
    };
    let result;
    if (this.credentials) {
      result = await pairVerify(request, this.credentials);
    } else if (this.pin) {
      result = await pairSetup(request, { pin: this.pin });
      this.newCredentials = result.credentials;
      this.credentials = result.credentials;
    } else if (supportsTransient(this.target)) {
      result = await pairSetup(request, { transient: true });
    } else {
      throw new CastError(
        "pin-required",
        this.target.name +
          " needs PIN pairing (no transient pairing advertised); " +
          "pair it from the cast picker or run sevyn cast pair " +
          this.target.id +
          " to show a code on it, then enter that code",
      );
    }
    this.channelKeys = result.channelKeys;
    this.conn.setEncryption(result.channelKeys);
  }

  timingPeerInfo() {
    const clockId = this.ptp?.grandmaster().clockId ?? clockIdFromDeviceId(this.deviceId);
    return {
      ID: clockIdHex(clockId),
      Addresses: [this.localIp],
      DeviceType: 0,
      SupportsClockPortMatchingOverride: true,
    };
  }

  async setupSession() {
    const body = {
      deviceID: this.deviceId,
      sessionUUID: this.sessionUUID,
      sessionCorrelationUUID: this.sessionUUID,
      timingProtocol: this.ptp ? "PTP" : "NTP",
      timingPort: 0,
      timingPeerInfo: this.timingPeerInfo(),
      timingPeerList: [this.timingPeerInfo()],
      groupUUID: this.groupUUID,
      groupContainsGroupLeader: false,
      isGroupLeader: false,
      isMultiSelectAirPlay: true,
      name: "SevynOS",
      model: "SevynOS",
      macAddress: this.deviceId,
      sourceVersion: "366.0",
      osBuildVersion: "SevynOS",
    };
    const res = await this.conn.request("SETUP", this.uri(), {
      headers: this.baseHeaders({
        "Content-Type": "application/x-apple-binary-plist",
      }),
      body: encodeBplist(body),
    });
    this.expectOk(res, "SETUP (session)");
    const reply = res.body.length ? decodeBplist(res.body) : {};
    this.eventPort = reply.eventPort ?? null;
    this.timingPort = reply.timingPort ?? null;
  }

  async setupStream() {
    // Realtime needs our UDP control port in the offer.
    if (this.mode === "realtime") await this.openUdp();
    const stream = {
      type: this.mode === "buffered" ? 103 : 96,
      audioFormat: 262144, // ALAC 44.1k/16/stereo
      audioMode: "default",
      ct: 2, // ALAC
      spf: SAMPLES_PER_FRAME,
      sr: 44100,
      latencyMin: this.mode === "buffered" ? 44100 : 11025,
      latencyMax: this.mode === "buffered" ? 352800 : 88200,
      shk: this.shk,
      isMedia: true,
      supportsDynamicStreamID: true,
      streamConnectionID: BigInt("0x" + crypto.randomBytes(6).toString("hex")),
    };
    if (this.mode === "realtime") stream.controlPort = this.udp.port;
    const res = await this.conn.request("SETUP", this.uri(), {
      headers: this.baseHeaders({
        "Content-Type": "application/x-apple-binary-plist",
      }),
      body: encodeBplist({ streams: [stream] }),
    });
    this.expectOk(res, "SETUP (stream)");
    const reply = res.body.length ? decodeBplist(res.body) : {};
    const offered = reply.streams?.[0] ?? {};
    this.dataPort = offered.dataPort ?? null;
    this.controlPort = offered.controlPort ?? null;
    if (reply.eventPort) this.eventPort = reply.eventPort;
    if (this.mode === "buffered") {
      if (!this.dataPort) {
        throw new CastError(
          "protocol",
          this.target.name + " gave no buffered data port in SETUP reply",
        );
      }
      this.audioTcp = await this.connectTcp(this.target.host, this.dataPort);
      this.audioTcp.onClose?.(() => {
        if (this.connected) this.onDisconnect?.(this);
      });
    } else if (!this.dataPort) {
      throw new CastError(
        "protocol",
        this.target.name + " gave no realtime data port in SETUP reply",
      );
    }
  }

  async openUdp() {
    if (this.udp) return;
    if (this.udpSocketFactory) {
      this.udp = this.udpSocketFactory();
      await this.udp.bind?.();
      return;
    }
    const socket = dgram.createSocket("udp4");
    socket.on("error", () => {});
    await new Promise((resolve) => socket.bind(0, resolve));
    this.udp = {
      port: socket.address().port,
      send: (buf, port, host) => socket.send(buf, port, host, () => {}),
      onMessage: (cb) => socket.on("message", (msg, rinfo) => cb(msg, rinfo)),
      close: () => {
        try {
          socket.close();
        } catch {}
      },
    };
  }

  async connectEventChannel() {
    if (!this.eventPort) return;
    try {
      const transport = await this.connectTcp(this.target.host, this.eventPort);
      const framing = new HapFraming(
        this.channelKeys.eventWrite,
        this.channelKeys.eventRead,
      );
      let buffer = Buffer.alloc(0);
      transport.onData((chunk) => {
        let plain;
        try {
          plain = framing.decrypt(chunk);
        } catch {
          return;
        }
        buffer = Buffer.concat([buffer, plain]);
        // Events are RTSP-style requests with optional bplist body;
        // surface them parsed-best-effort, ack with 200.
        for (;;) {
          const split = buffer.indexOf("\r\n\r\n");
          if (split < 0) break;
          const head = buffer.subarray(0, split).toString("utf8");
          const m = head.match(/Content-Length:\s*(\d+)/i);
          const bodyLen = m ? Number(m[1]) : 0;
          if (buffer.length < split + 4 + bodyLen) break;
          const body = buffer.subarray(split + 4, split + 4 + bodyLen);
          buffer = buffer.subarray(split + 4 + bodyLen);
          let parsed = null;
          try {
            parsed = body.length ? decodeBplist(body) : null;
          } catch {}
          this.onEvent?.(this, { head: head.split("\r\n")[0], body: parsed });
          const cseq = head.match(/CSeq:\s*(\d+)/i)?.[1] ?? "0";
          transport.write(
            framing.encrypt(Buffer.from("RTSP/1.0 200 OK\r\nCSeq: " + cseq + "\r\n\r\n")),
          );
        }
      });
      this.eventTransport = transport;
    } catch {
      // Event channel is advisory; playback does not depend on it.
      this.eventTransport = null;
    }
  }

  async record() {
    const res = await this.conn.request("RECORD", this.uri(), {
      headers: this.baseHeaders({
        Range: "npt=0-",
        "RTP-Info": "seq=" + (this.seq & 0xffff) + ";rtptime=" + this.rtpTime,
      }),
    });
    this.expectOk(res, "RECORD");
  }

  expectOk(res, what) {
    if (res.status >= 400) {
      throw new CastError(
        "renderer-error",
        what +
          " refused by " +
          this.target.name +
          " (" +
          res.status +
          " " +
          res.reason +
          ")",
      );
    }
  }

  startFeedback() {
    this.stopFeedback();
    this.feedbackTimer = setInterval(() => {
      this.conn
        ?.request("POST", "/feedback", { headers: this.baseHeaders() })
        .then((res) => {
          if (res.body.length) {
            try {
              this.lastFeedback = decodeBplist(res.body);
            } catch {}
          }
        })
        .catch(() => {});
    }, 2000);
    this.feedbackTimer.unref?.();
  }

  stopFeedback() {
    if (this.feedbackTimer) clearInterval(this.feedbackTimer);
    this.feedbackTimer = null;
  }

  stopTimers() {
    this.stopFeedback();
    if (this.paceTimer) clearInterval(this.paceTimer);
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.paceTimer = null;
    this.syncTimer = null;
  }

  // --- Playback ---------------------------------------------------------

  setPcmFormat(rate, channels) {
    this.conditioner.setFormat(rate, channels);
  }

  // Anchor the RTP timeline: frame `rtpTime` becomes audible at
  // local time `playAtLocalMs` (converted to grandmaster time for
  // the wire). Rate 1 = play, 0 = pause.
  async anchorAt(rtpTime, playAtLocalMs, rate = 1) {
    this.anchor = { rtpTime: rtpTime >>> 0, playAtLocalMs, rate };
    if (this.mode === "buffered") {
      const gm = this.ptp?.grandmaster() ?? {
        clockId: clockIdFromDeviceId(this.deviceId),
        offsetMs: 0,
      };
      const gmMs = playAtLocalMs + gm.offsetMs;
      const secs = Math.floor(gmMs / 1000);
      const frac = Math.floor(((gmMs - secs * 1000) / 1000) * 0x100000000);
      const timeline = BigInt("0x" + clockIdHex(gm.clockId));
      const res = await this.conn.request("SETRATEANCHORTIME", this.uri(), {
        headers: this.baseHeaders({
          "Content-Type": "application/x-apple-binary-plist",
        }),
        body: encodeBplist({
          rate: new PlistReal(rate),
          rtpTime: rtpTime >>> 0,
          networkTimeSecs: secs,
          networkTimeFrac: frac,
          networkTimeTimelineID:
            timeline >= 1n << 63n ? timeline - (1n << 64n) : timeline,
        }),
      });
      this.expectOk(res, "SETRATEANCHORTIME");
    }
    this.sendSyncPacket();
  }

  sendSyncPacket() {
    if (this.mode !== "realtime" || !this.anchor || !this.controlPort) return;
    const packet = buildSyncPacket({
      seq: this.seq,
      rtpTime: this.anchor.rtpTime,
      playAtUnixMs: this.anchor.playAtLocalMs,
      first: true,
    });
    this.udp?.send(packet, this.controlPort, this.target.host);
  }

  // Begin (or resume) playback of the PCM stream. The first frame
  // queued becomes audible latencyMs from now unless an explicit
  // shared anchor is handed in (multi-room).
  async startPlayback({ playAtLocalMs = null } = {}) {
    const at = playAtLocalMs ?? Date.now() + this.latencyMs;
    await this.anchorAt(this.rtpTime, at, 1);
    this.playing = true;
    this.startPacing();
    if (this.mode === "realtime") {
      if (this.syncTimer) clearInterval(this.syncTimer);
      this.syncTimer = setInterval(() => this.sendSyncPacket(), 1000);
      this.syncTimer.unref?.();
    }
  }

  async pausePlayback() {
    this.playing = false;
    if (this.mode === "buffered" && this.anchor) {
      await this.anchorAt(this.rtpTime, Date.now(), 0);
    }
    // Realtime: pacing stops; receiver drains its jitter buffer.
    // FLUSH on resume re-anchors cleanly.
  }

  // Discard queued audio at the receiver (seek / track change).
  async flush() {
    const fromSeq = this.seq & 0xffff;
    const fromTs = this.rtpTime >>> 0;
    this.packetQueue = [];
    this.framer.reset();
    this.conditioner.reset();
    if (this.mode === "buffered") {
      const res = await this.conn.request("FLUSHBUFFERED", this.uri(), {
        headers: this.baseHeaders({
          "Content-Type": "application/x-apple-binary-plist",
        }),
        body: encodeBplist({
          flushFromSeq: fromSeq,
          flushFromTS: fromTs,
          flushUntilSeq: fromSeq,
          flushUntilTS: fromTs,
        }),
      });
      this.expectOk(res, "FLUSHBUFFERED");
    } else {
      const res = await this.conn.request("FLUSH", this.uri(), {
        headers: this.baseHeaders({
          Session: this.sessionId,
          "RTP-Info": "seq=" + fromSeq + ";rtptime=" + fromTs,
        }),
      });
      this.expectOk(res, "FLUSH");
    }
  }

  pushPcm(chunk) {
    const conditioned = this.conditioner.push(chunk);
    if (conditioned.length === 0) return;
    for (const frame of this.framer.push(conditioned)) {
      this.packetQueue.push({
        seq: this.seq++ & 0xffff,
        rtpTime: this.rtpTime >>> 0,
        samples: SAMPLES_PER_FRAME,
        frame,
      });
      this.rtpTime = (this.rtpTime + SAMPLES_PER_FRAME) >>> 0;
    }
    if (this.playing) this.pumpPackets();
  }

  // Track ended: emit the short tail frame.
  flushPcmTail() {
    const tail = this.framer.flush();
    if (!tail) return;
    this.packetQueue.push({
      seq: this.seq++ & 0xffff,
      rtpTime: this.rtpTime >>> 0,
      samples: tail.samples,
      frame: tail.frame,
    });
    this.rtpTime = (this.rtpTime + tail.samples) >>> 0;
    if (this.playing) this.pumpPackets();
  }

  startPacing() {
    if (this.paceTimer) return;
    this.paceTimer = setInterval(() => this.pumpPackets(), 20);
    this.paceTimer.unref?.();
    this.pumpPackets();
  }

  // Send every packet whose send-by time has arrived: a frame
  // audible at T is sent by T - latency/2 (buffered: as early as
  // the queue allows, the receiver buffers seconds anyway).
  pumpPackets() {
    if (!this.anchor || !this.playing) return;
    const now = Date.now();
    const sendAheadMs = this.mode === "buffered" ? this.latencyMs : this.latencyMs / 2;
    while (this.packetQueue.length > 0) {
      const pkt = this.packetQueue[0];
      const audibleAt =
        this.anchor.playAtLocalMs +
        (((pkt.rtpTime - this.anchor.rtpTime) >>> 0) / 44100) * 1000;
      if (audibleAt - sendAheadMs > now && this.mode !== "buffered") break;
      if (this.mode === "buffered" && audibleAt - sendAheadMs > now + 4000) break;
      this.packetQueue.shift();
      const header = buildRtpHeader({
        seq: pkt.seq,
        rtpTime: pkt.rtpTime,
        ssrc: this.ssrc,
        marker: pkt.rtpTime === this.anchor.rtpTime,
      });
      const sealed = sealAp2Audio(this.shk, this.nonceCounter++, header, pkt.frame);
      if (this.mode === "buffered") {
        this.audioTcp?.write(frameBuffered(sealed));
      } else {
        this.udp?.send(sealed, this.dataPort, this.target.host);
      }
    }
  }

  async setVolume(percent) {
    this.volumePercent = Math.max(0, Math.min(100, Math.round(percent)));
    const res = await this.conn.request("SET_PARAMETER", this.uri(), {
      headers: this.baseHeaders({ "Content-Type": "text/parameters" }),
      body: "volume: " + volumeDb(this.volumePercent).toFixed(2) + "\r\n",
    });
    this.expectOk(res, "SET_PARAMETER volume");
    return this.volumePercent;
  }

  async setMetadata(metadata) {
    this.metadata = { ...this.metadata, ...metadata };
    const res = await this.conn.request("SET_PARAMETER", this.uri(), {
      headers: this.baseHeaders({
        "Content-Type": "application/x-dmap-tagged",
      }),
      body: buildDmapMetadata(this.metadata),
    });
    this.expectOk(res, "SET_PARAMETER metadata");
  }

  async setArtwork(imageBuffer, contentType = "image/jpeg") {
    const res = await this.conn.request("SET_PARAMETER", this.uri(), {
      headers: this.baseHeaders({ "Content-Type": contentType }),
      body: imageBuffer,
    });
    this.expectOk(res, "SET_PARAMETER artwork");
  }

  async teardown() {
    this.playing = false;
    this.stopTimers();
    try {
      await this.conn.request("TEARDOWN", this.uri(), {
        headers: this.baseHeaders({
          "Content-Type": "application/x-apple-binary-plist",
        }),
        body: encodeBplist({
          streams: [{ type: this.mode === "buffered" ? 103 : 96 }],
        }),
        timeoutMs: 3000,
      });
    } catch {}
    try {
      await this.conn.request("TEARDOWN", this.uri(), {
        headers: this.baseHeaders(),
        timeoutMs: 3000,
      });
    } catch {}
    this.close();
  }

  close() {
    this.connected = false;
    this.stopTimers();
    this.audioTcp?.close();
    this.eventTransport?.close();
    this.udp?.close();
    this.conn?.close();
  }

  // Reconnect after a drop: fresh socket, re-pair (verify when we
  // hold credentials, transient otherwise), fresh stream key and
  // timeline, same group. Caller re-anchors + resumes PCM.
  async reconnect() {
    this.close();
    this.shk = crypto.randomBytes(32);
    this.nonceCounter = 0n;
    this.packetQueue = [];
    this.framer.reset();
    this.conditioner.reset();
    this.sessionUUID = crypto.randomUUID().toUpperCase();
    await this.connect();
  }

  status() {
    return {
      mode: this.mode,
      connected: this.connected,
      playing: this.playing,
      volume: this.volumePercent,
      queuedPackets: this.packetQueue.length,
      model: this.info?.model ?? this.target.txt?.model ?? null,
    };
  }
}
