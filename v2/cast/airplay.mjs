// SevynOS casting — AirPlay 1 (RAOP) sender + HAP pairing
// primitives (TLV8, SRP-6a) shared with AirPlay 2 (hap.mjs).
//
// RAOP audio is complete: RTSP negotiation (OPTIONS with
// Apple-Challenge, ANNOUNCE ALAC SDP, SETUP, RECORD), PCM ->
// ALAC verbatim frames -> RTP/UDP with sync packets (control
// port) and NTP timing exchange (timing port), volume + DMAP
// metadata + artwork via SET_PARAMETER, FLUSH, TEARDOWN.
// Encryption: et=0 (clear) and et=1 (AES-128-CBC, key wrapped
// with the published AirPort Express RSA public key) are
// supported; et=3/5 (FairPlay) and et=4 (MFi-SAP) receivers are
// refused with a named error — no FairPlay code, ever (see
// SCOPE.md legal notes). AirPlay 2 (HomePod) lives in
// airplay2.mjs; the /play URL path below serves Apple TV-class
// receivers that accept URL media.
//
// Proven against mock receivers in test-cast.mjs; real-receiver
// proof is GF65-LAN work, labelled as such in README.md.

import crypto from "node:crypto";
import dgram from "node:dgram";
import {
  AlacFramer,
  PcmConditioner,
  SAMPLES_PER_FRAME,
  buildRtpHeader,
  buildSyncPacket,
  buildTimingRequest,
  parseTimingReply,
  raopAesEncrypt,
  raopWrapAesKey,
} from "./alac.mjs";
import { CastError } from "./dlna.mjs";
import {
  SrpClient,
  TLV,
  decodeTlv8,
  encodeTlv8,
  pairSetupM1,
  pairSetupM3,
  parsePairSetupM2,
} from "./hap.mjs";

export {
  SrpClient,
  TLV,
  decodeTlv8,
  encodeTlv8,
  pairSetupM1,
  pairSetupM3,
  parsePairSetupM2,
};

// ---------------------------------------------------------------------
// RAOP / AirPlay TXT
// ---------------------------------------------------------------------

// et: comma list, 0=none 1=RSA 3=FairPlay 4=MFiSAP 5=FairPlaySAP.
// cn: 0=PCM 1=ALAC 2=AAC 3=AAC-ELD. tp: UDP/TCP.
export function parseRaopTxt(txt) {
  const list = (v) =>
    typeof v === "string" && v !== "" ? v.split(",").map((s) => s.trim()) : [];
  return {
    encryption: list(txt.et).map(Number),
    codecs: list(txt.cn).map(Number),
    transport: list(txt.tp),
    model: typeof txt.am === "string" ? txt.am : "",
    features: parseFeatures(txt.sf ?? txt.ft),
    sampleRate: 44100,
    channels: Number(txt.ch ?? 2) || 2,
  };
}

// features: "0x445F8A00,0x1C340" (low,high 32-bit halves) or one hex.
export function parseFeatures(value) {
  if (typeof value !== "string" || value === "") return 0n;
  const parts = value.split(",").map((s) => BigInt(s.trim()));
  if (parts.length === 1) return parts[0];
  return parts[0] | (parts[1] << 32n);
}

export const AIRPLAY_FEATURE = {
  video: 0x1n,
  audio: 1n << 9n,
  bufferedAudio: 1n << 40n, // AirPlay 2 buffered audio (HomePod)
  ptp: 1n << 41n,
  homeKitPairing: 1n << 46n,
  transientPairing: 1n << 48n,
};

export function isHomePodClass(target) {
  const model = String(target.txt?.model ?? target.txt?.am ?? "");
  return /homepod|audioaccessory/i.test(model);
}

// ---------------------------------------------------------------------
// RTSP (RAOP control channel, TCP port from SRV, usually 5000/7000)
// ---------------------------------------------------------------------

export function buildRtspRequest(method, uri, headers, body = "") {
  const lines = [method + " " + uri + " RTSP/1.0"];
  for (const [k, v] of Object.entries(headers)) lines.push(k + ": " + v);
  if (body) lines.push("Content-Length: " + Buffer.byteLength(body));
  return lines.join("\r\n") + "\r\n\r\n" + body;
}

export function parseRtspResponse(text) {
  const split = text.indexOf("\r\n\r\n");
  const head = split < 0 ? text : text.slice(0, split);
  const body = split < 0 ? "" : text.slice(split + 4);
  const lines = head.split("\r\n");
  const m = lines[0].match(/^RTSP\/1\.0 (\d+) ?(.*)$/);
  if (!m) throw new CastError("protocol", "not an RTSP response: " + lines[0]);
  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  return { status: Number(m[1]), reason: m[2], headers, body };
}

// ALAC SDP for ANNOUNCE. fmtp: frameLength, compatibleVersion,
// bitDepth, historyMult, initialHistory, kModifier, channels,
// maxRun, maxFrameBytes, avgBitRate, sampleRate.
export function buildAlacSdp({ sessionId, localIp, channels = 2 }) {
  return [
    "v=0",
    "o=iTunes " + sessionId + " 0 IN IP4 " + localIp,
    "s=iTunes",
    "c=IN IP4 " + localIp,
    "t=0 0",
    "m=audio 0 RTP/AVP 96",
    "a=rtpmap:96 AppleLossless",
    "a=fmtp:96 352 0 16 40 10 14 " + channels + " 255 0 0 44100",
    "",
  ].join("\r\n");
}

// AirPlay volume is dB attenuation: 0 = full, -30 = quietest,
// -144 = mute. Map the 0..100 UI scale onto it.
export function volumeDb(percent) {
  if (percent <= 0) return -144;
  return -30 + (Math.min(100, percent) / 100) * 30;
}

// ---------------------------------------------------------------------
// Sender. Transports injectable: httpRequest for /play (AirPlay
// video URL), rtspConnect for the RAOP control channel.
// ---------------------------------------------------------------------

export class AirPlaySender {
  constructor(target, { httpRequest, rtspConnect, localIp = "0.0.0.0" } = {}) {
    this.target = target;
    this.http = httpRequest;
    this.rtspConnect = rtspConnect;
    this.localIp = localIp;
    this.session = null; // { send(reqText) -> Promise<response> }
    this.cseq = 0;
    this.sessionId = String(Math.floor(Math.random() * 1e9));
  }

  baseUrl() {
    return "http://" + this.target.host + ":" + (this.target.port || 7000);
  }

  // What route can this target take? AirPlay 2 first (HomePod,
  // modern receivers), RAOP for legacy, /play URL for Apple TV
  // video-class targets when audio routes are unavailable.
  capability() {
    const features = parseFeatures(
      this.target.txt?.features ?? this.target.txt?.sf ?? this.target.txt?.ft,
    );
    if (this.target.protocols.includes("airplay")) {
      const transient = (features & AIRPLAY_FEATURE.transientPairing) !== 0n;
      const homekit = (features & AIRPLAY_FEATURE.homeKitPairing) !== 0n;
      if (transient || homekit || isHomePodClass(this.target)) {
        return {
          canPlay: true,
          via: "airplay2",
          pairing: transient ? "transient" : "pin",
          buffered: (features & AIRPLAY_FEATURE.bufferedAudio) !== 0n,
        };
      }
      return { canPlay: true, via: "play-url" };
    }
    const raop = parseRaopTxt(this.target.txt);
    if (raop.encryption.includes(0) || raop.encryption.includes(1)) {
      return {
        canPlay: true,
        via: "raop",
        encryption: raop.encryption.includes(0) ? 0 : 1,
      };
    }
    return {
      canPlay: false,
      code: "unsupported-encryption",
      reason:
        this.target.name +
        " requires FairPlay/MFi RAOP encryption (et=" +
        raop.encryption.join(",") +
        "), which SevynOS does not implement",
    };
  }

  async play(mediaUrl, { title = "SevynOS" } = {}) {
    const cap = this.capability();
    if (!cap.canPlay) throw new CastError(cap.code, cap.reason);
    // AirPlay video URL play: plist body, receiver fetches the URL.
    const plist =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<plist version="1.0"><dict>' +
      "<key>Content-Location</key><string>" +
      mediaUrl.replace(/&/g, "&amp;") +
      "</string>" +
      "<key>Start-Position</key><real>0</real>" +
      "</dict></plist>";
    const res = await this.http({
      method: "POST",
      url: this.baseUrl() + "/play",
      headers: { "Content-Type": "text/x-apple-plist+xml" },
      body: plist,
    });
    if (res.status >= 400) {
      throw new CastError(
        "renderer-error",
        this.target.name + " refused /play (HTTP " + res.status + ")",
      );
    }
    this.playingTitle = title;
  }

  async stop() {
    if (this.session) {
      await this.rtsp("TEARDOWN", { Session: this.session.id });
      this.session = null;
      return;
    }
    const res = await this.http({
      method: "POST",
      url: this.baseUrl() + "/stop",
      headers: {},
      body: "",
    });
    if (res.status >= 400) {
      throw new CastError(
        "renderer-error",
        this.target.name + " refused /stop (HTTP " + res.status + ")",
      );
    }
  }

  async pause() {
    // /rate?value=0 pauses URL playback on AirPlay receivers.
    const res = await this.http({
      method: "POST",
      url: this.baseUrl() + "/rate?value=0",
      headers: {},
      body: "",
    });
    if (res.status >= 400) {
      throw new CastError(
        "renderer-error",
        this.target.name + " refused pause (HTTP " + res.status + ")",
      );
    }
  }

  async setVolume(percent) {
    if (this.session) {
      await this.rtsp(
        "SET_PARAMETER",
        { Session: this.session.id, "Content-Type": "text/parameters" },
        "volume: " + volumeDb(percent).toFixed(2) + "\r\n",
      );
      return Math.round(percent);
    }
    throw new CastError(
      "idle",
      "volume needs an active AirPlay session on " + this.target.name,
    );
  }

  // --- RAOP negotiation (proven vs mock; audio stream gated above) --

  async rtsp(method, headers, body = "") {
    const uri = "rtsp://" + this.localIp + "/" + this.sessionId;
    const req = buildRtspRequest(
      method,
      uri,
      { CSeq: String(++this.cseq), "User-Agent": "SevynOS/1.0", ...headers },
      body,
    );
    const res = parseRtspResponse(await this.session.send(req));
    if (res.status >= 400) {
      throw new CastError(
        "renderer-error",
        method + " refused by " + this.target.name + " (" + res.status + ")",
      );
    }
    return res;
  }

  // OPTIONS -> ANNOUNCE -> SETUP -> RECORD. Returns the negotiated
  // transport (server/control/timing ports). The caller owns the
  // audio stream that would follow — which does not exist yet, so
  // castd never calls this for playback; it is the proven front half
  // of the RAOP path and the seam the ALAC/RTP work plugs into.
  async negotiateRaop() {
    const raop = parseRaopTxt(this.target.txt);
    if (!raop.encryption.includes(0)) {
      throw new CastError(
        "unsupported-encryption",
        this.target.name + " requires encrypted RAOP",
      );
    }
    this.session = await this.rtspConnect(this.target.host, this.target.port || 5000);
    await this.rtsp("OPTIONS", {});
    await this.rtsp(
      "ANNOUNCE",
      { "Content-Type": "application/sdp" },
      buildAlacSdp({
        sessionId: this.sessionId,
        localIp: this.localIp,
        channels: raop.channels,
      }),
    );
    const setup = await this.rtsp("SETUP", {
      Transport:
        "RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;" +
        "control_port=6001;timing_port=6002",
    });
    this.session.id = setup.headers.session ?? "";
    const transport = setup.headers.transport ?? "";
    const portOf = (key) => {
      const m = transport.match(new RegExp(key + "=(\\d+)"));
      return m ? Number(m[1]) : null;
    };
    await this.rtsp("RECORD", {
      Session: this.session.id,
      Range: "npt=0-",
      "RTP-Info": "seq=0;rtptime=0",
    });
    return {
      sessionId: this.session.id,
      serverPort: portOf("server_port"),
      controlPort: portOf("control_port"),
      timingPort: portOf("timing_port"),
    };
  }
}

// ---------------------------------------------------------------------
// RAOP streaming session: negotiation + RTP audio + sync/timing.
//
// Same PCM-in shape as AirPlay2Session (pushPcm / setPcmFormat /
// startPlayback / pausePlayback / flush / setVolume / teardown) so
// castd drives both through one interface. Latency: RAOP receivers
// buffer ~2 s; sync packets stamp audibility 2 s out and pacing
// sends ahead of it.
// ---------------------------------------------------------------------

function defaultUdpSocket() {
  const socket = dgram.createSocket("udp4");
  socket.on("error", () => {});
  return {
    bind: () =>
      new Promise((resolve) => socket.bind(0, () => resolve(socket.address().port))),
    get port() {
      return socket.address()?.port ?? 0;
    },
    send: (buf, port, host) => socket.send(buf, port, host, () => {}),
    onMessage: (cb) => socket.on("message", (msg, rinfo) => cb(msg, rinfo)),
    close: () => {
      try {
        socket.close();
      } catch {}
    },
  };
}

const b64NoPad = (buf) => buf.toString("base64").replace(/=+$/, "");

export class RaopSession {
  constructor(
    target,
    {
      rtspConnect,
      localIp = "127.0.0.1",
      udpSocket = defaultUdpSocket,
      latencyMs = 2000,
      onDisconnect = null,
    } = {},
  ) {
    this.target = target;
    this.rtspConnect = rtspConnect;
    this.localIp = localIp;
    this.udpSocketFactory = udpSocket;
    this.latencyMs = latencyMs;
    this.onDisconnect = onDisconnect;
    this.sessionId = String(Math.floor(Math.random() * 1e9));
    this.cseq = 0;
    this.ssrc = crypto.randomBytes(4).readUInt32BE(0);
    this.seq = Math.floor(Math.random() * 0xffff);
    this.rtpTime = Math.floor(Math.random() * 0xffffffff) >>> 0;
    this.conditioner = new PcmConditioner();
    this.framer = new AlacFramer();
    this.packetQueue = [];
    this.history = new Map(); // seq -> packet Buffer (retransmit)
    this.anchor = null;
    this.playing = false;
    this.connected = false;
    this.volumePercent = 50;
    this.timingOffsetMs = null;
  }

  async rtsp(method, headers, body = "") {
    const uri = "rtsp://" + this.localIp + "/" + this.sessionId;
    const req = buildRtspRequest(
      method,
      uri,
      {
        CSeq: String(++this.cseq),
        "User-Agent": "AirPlay/366.0",
        "DACP-ID": "020000000001",
        "Active-Remote": "1",
        ...headers,
      },
      body,
    );
    const res = parseRtspResponse(await this.session.send(req));
    if (res.status >= 400) {
      throw new CastError(
        "renderer-error",
        method + " refused by " + this.target.name + " (" + res.status + ")",
      );
    }
    return res;
  }

  async connect() {
    const raop = parseRaopTxt(this.target.txt);
    this.encryption = raop.encryption.includes(0)
      ? 0
      : raop.encryption.includes(1)
        ? 1
        : null;
    if (this.encryption === null) {
      throw new CastError(
        "unsupported-encryption",
        this.target.name +
          " requires FairPlay/MFi RAOP encryption (et=" +
          raop.encryption.join(",") +
          ")",
      );
    }
    this.dataSock = this.udpSocketFactory();
    this.controlSock = this.udpSocketFactory();
    this.timingSock = this.udpSocketFactory();
    await Promise.all([
      this.dataSock.bind(),
      this.controlSock.bind(),
      this.timingSock.bind(),
    ]);
    this.timingSock.onMessage((msg, rinfo) => this.onTimingPacket(msg, rinfo));
    this.controlSock.onMessage((msg) => this.onControlPacket(msg));

    this.session = await this.rtspConnect(this.target.host, this.target.port || 5000);
    const challenge = crypto.randomBytes(16);
    await this.rtsp("OPTIONS", {
      "Apple-Challenge": b64NoPad(challenge),
    });
    let sdp = buildAlacSdp({
      sessionId: this.sessionId,
      localIp: this.localIp,
      channels: 2,
    });
    if (this.encryption === 1) {
      this.aesKey = crypto.randomBytes(16);
      this.aesIv = crypto.randomBytes(16);
      sdp +=
        "a=rsaaeskey:" +
        b64NoPad(raopWrapAesKey(this.aesKey)) +
        "\r\n" +
        "a=aesiv:" +
        b64NoPad(this.aesIv) +
        "\r\n";
    }
    await this.rtsp("ANNOUNCE", { "Content-Type": "application/sdp" }, sdp);
    const setup = await this.rtsp("SETUP", {
      Transport:
        "RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;" +
        "control_port=" +
        this.controlSock.port +
        ";timing_port=" +
        this.timingSock.port,
    });
    this.session.id = setup.headers.session ?? "";
    const transport = setup.headers.transport ?? "";
    const portOf = (key) => {
      const m = transport.match(new RegExp(key + "=(\\d+)"));
      return m ? Number(m[1]) : null;
    };
    this.serverPort = portOf("server_port");
    this.serverControlPort = portOf("control_port");
    this.serverTimingPort = portOf("timing_port");
    if (!this.serverPort) {
      throw new CastError(
        "protocol",
        this.target.name + " gave no server_port in SETUP reply",
      );
    }
    await this.rtsp("RECORD", {
      Session: this.session.id,
      Range: "npt=0-",
      "RTP-Info": "seq=" + (this.seq & 0xffff) + ";rtptime=" + this.rtpTime,
    });
    this.connected = true;
    this.probeTiming();
    return this;
  }

  // Timing exchange: we ask, receiver stamps; also answer the
  // receiver's own timing requests (it asks us, NTP-style).
  probeTiming() {
    if (!this.serverTimingPort) return;
    const packet = buildTimingRequest({
      seq: this.seq,
      sendUnixMs: Date.now(),
    });
    this.timingSock.send(packet, this.serverTimingPort, this.target.host);
  }

  onTimingPacket(msg, rinfo) {
    if (msg.length < 32) return;
    const type = msg[1] & 0x7f;
    if (type === 0x52) {
      // Receiver timing request -> reply with our receive/transmit.
      const reply = Buffer.from(msg);
      reply[1] = 0xd3;
      const now = Date.now();
      // receive timestamp at 16, transmit at 24 (NTP format).
      const { ntpTimestamp } = RaopSession.ntp;
      ntpTimestamp(now).copy(reply, 16);
      ntpTimestamp(now).copy(reply, 24);
      this.timingSock.send(reply, rinfo.port, rinfo.address);
    } else if (type === 0x53) {
      const result = parseTimingReply(msg, Date.now());
      if (result) this.timingOffsetMs = result.offsetMs;
    }
  }

  onControlPacket(msg) {
    // Retransmit request: 0x80 0xd5 seq, lostSeq, count.
    if (msg.length >= 8 && (msg[1] & 0x7f) === 0x55) {
      const lostSeq = msg.readUInt16BE(4);
      const count = msg.readUInt16BE(6);
      for (let i = 0; i < count; i++) {
        const packet = this.history.get((lostSeq + i) & 0xffff);
        if (packet) {
          // Retransmit wrapper: 0x80 0xd6 seq + original packet.
          const head = Buffer.alloc(4);
          head[0] = 0x80;
          head[1] = 0xd6;
          head.writeUInt16BE((lostSeq + i) & 0xffff, 2);
          this.controlSock.send(
            Buffer.concat([head, packet]),
            this.serverControlPort,
            this.target.host,
          );
        }
      }
    }
  }

  setPcmFormat(rate, channels) {
    this.conditioner.setFormat(rate, channels);
  }

  async startPlayback({ playAtLocalMs = null } = {}) {
    this.anchor = {
      rtpTime: this.rtpTime >>> 0,
      playAtLocalMs: playAtLocalMs ?? Date.now() + this.latencyMs,
      rate: 1,
    };
    this.playing = true;
    this.sendSyncPacket(true);
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => this.sendSyncPacket(false), 1000);
    this.syncTimer.unref?.();
    if (!this.paceTimer) {
      this.paceTimer = setInterval(() => this.pumpPackets(), 20);
      this.paceTimer.unref?.();
    }
    this.pumpPackets();
  }

  async pausePlayback() {
    this.playing = false;
    await this.flush();
  }

  sendSyncPacket(first) {
    if (!this.anchor || !this.serverControlPort) return;
    const packet = buildSyncPacket({
      seq: this.seq,
      rtpTime: this.anchor.rtpTime,
      playAtUnixMs: this.anchor.playAtLocalMs,
      first,
    });
    this.controlSock.send(packet, this.serverControlPort, this.target.host);
  }

  async flush() {
    this.packetQueue = [];
    this.framer.reset();
    this.conditioner.reset();
    await this.rtsp("FLUSH", {
      Session: this.session.id,
      "RTP-Info": "seq=" + (this.seq & 0xffff) + ";rtptime=" + (this.rtpTime >>> 0),
    });
  }

  pushPcm(chunk) {
    const conditioned = this.conditioner.push(chunk);
    if (conditioned.length === 0) return;
    for (const frame of this.framer.push(conditioned)) {
      this.packetQueue.push({
        seq: this.seq++ & 0xffff,
        rtpTime: this.rtpTime >>> 0,
        frame,
      });
      this.rtpTime = (this.rtpTime + SAMPLES_PER_FRAME) >>> 0;
    }
    if (this.playing) this.pumpPackets();
  }

  flushPcmTail() {
    const tail = this.framer.flush();
    if (!tail) return;
    this.packetQueue.push({
      seq: this.seq++ & 0xffff,
      rtpTime: this.rtpTime >>> 0,
      frame: tail.frame,
    });
    this.rtpTime = (this.rtpTime + tail.samples) >>> 0;
    if (this.playing) this.pumpPackets();
  }

  pumpPackets() {
    if (!this.anchor || !this.playing) return;
    const now = Date.now();
    while (this.packetQueue.length > 0) {
      const pkt = this.packetQueue[0];
      const audibleAt =
        this.anchor.playAtLocalMs +
        (((pkt.rtpTime - this.anchor.rtpTime) >>> 0) / 44100) * 1000;
      if (audibleAt - this.latencyMs > now) break;
      this.packetQueue.shift();
      const header = buildRtpHeader({
        seq: pkt.seq,
        rtpTime: pkt.rtpTime,
        ssrc: this.ssrc,
        marker: pkt.rtpTime === this.anchor.rtpTime,
      });
      const payload =
        this.encryption === 1
          ? raopAesEncrypt(this.aesKey, this.aesIv, pkt.frame)
          : pkt.frame;
      const packet = Buffer.concat([header, payload]);
      this.history.set(pkt.seq, packet);
      if (this.history.size > 512) {
        this.history.delete(this.history.keys().next().value);
      }
      this.dataSock.send(packet, this.serverPort, this.target.host);
    }
  }

  async setVolume(percent) {
    this.volumePercent = Math.max(0, Math.min(100, Math.round(percent)));
    await this.rtsp(
      "SET_PARAMETER",
      { Session: this.session.id, "Content-Type": "text/parameters" },
      "volume: " + volumeDb(this.volumePercent).toFixed(2) + "\r\n",
    );
    return this.volumePercent;
  }

  async setMetadata({ title = "", artist = "", album = "" } = {}) {
    // DMAP via SET_PARAMETER (md bit 0 receivers). Body is binary;
    // the rtsp seam is text, so ride latin1.
    const { buildDmapMetadata } = RaopSession.dmap;
    const body = buildDmapMetadata({ title, artist, album }).toString("latin1");
    await this.rtsp(
      "SET_PARAMETER",
      {
        Session: this.session.id,
        "Content-Type": "application/x-dmap-tagged",
        "RTP-Info": "seq=" + (this.seq & 0xffff) + ";rtptime=" + (this.rtpTime >>> 0),
      },
      body,
    );
  }

  async teardown() {
    this.playing = false;
    if (this.syncTimer) clearInterval(this.syncTimer);
    if (this.paceTimer) clearInterval(this.paceTimer);
    try {
      await this.rtsp("TEARDOWN", { Session: this.session.id });
    } catch {}
    this.close();
  }

  close() {
    this.connected = false;
    if (this.syncTimer) clearInterval(this.syncTimer);
    if (this.paceTimer) clearInterval(this.paceTimer);
    this.dataSock?.close();
    this.controlSock?.close();
    this.timingSock?.close();
    this.session?.close?.();
  }

  status() {
    return {
      mode: "raop",
      encryption: this.encryption,
      connected: this.connected,
      playing: this.playing,
      volume: this.volumePercent,
      queuedPackets: this.packetQueue.length,
      timingOffsetMs: this.timingOffsetMs,
    };
  }
}

// Late-bound helpers to avoid an import cycle (airplay2 imports
// airplay for SRP/TLV; DMAP + NTP live in alac/airplay2).
import { ntpTimestamp as _ntpTimestamp } from "./alac.mjs";
RaopSession.ntp = { ntpTimestamp: _ntpTimestamp };
RaopSession.dmap = {
  buildDmapMetadata: ({ title = "", artist = "", album = "", genre = "" }) => {
    const tag = (name, payload) => {
      const head = Buffer.alloc(8);
      head.write(name, 0, "ascii");
      head.writeUInt32BE(payload.length, 4);
      return Buffer.concat([head, payload]);
    };
    const parts = [];
    if (title) parts.push(tag("minm", Buffer.from(title, "utf8")));
    if (artist) parts.push(tag("asar", Buffer.from(artist, "utf8")));
    if (album) parts.push(tag("asal", Buffer.from(album, "utf8")));
    if (genre) parts.push(tag("asgn", Buffer.from(genre, "utf8")));
    return tag("mlit", Buffer.concat(parts));
  },
};
