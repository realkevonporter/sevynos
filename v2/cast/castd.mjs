// SevynOS casting — castd, the cast daemon (v2/cast).
//
// Owns discovery (mDNS + SSDP), the target registry, cast
// sessions (multi-target: an AirPlay 2 group sharing one PTP
// anchor, plus Chromecast/DLNA fling sessions), the audiod PCM
// tap fan-out, pairing credential storage, and the LAN media
// server. Line protocol on /run/sevyn-cast.sock, one JSON line
// back per command — `sevyn cast ...` and the Music/Radio cast
// picker are its clients.
//
//   LIST                       -> {ok, targets}
//   STATUS                     -> {ok, casting, sessions, targetCount, ptp}
//   PLAY <id[,id...]> [src]    cast to one or more targets (a
//                              group). src: http(s) URL, absolute
//                              local path, or omitted = audiod's
//                              current track. AirPlay targets get
//                              PCM via the audiod tap; Chromecast/
//                              DLNA get a URL to fetch.
//   PAUSE [id] | RESUME [id]   all sessions, or one
//   STOP [id]
//   VOLUME <0..100>            all sessions
//   VOLUME <id> <0..100>       one session (per-target volume)
//   MUTE [id] <on|off>
//   SEEK <seconds>             (audiod seek for AirPlay; receiver
//                              seek for Chromecast/DLNA)
//   NEXT | PREV                queue advance where supported
//   QUEUE <src>                append to active sessions' queues
//   PAIR <id> [pin]            AirPlay 2 pairing (PIN pair-setup
//                              stores credentials; no pin = ask the
//                              receiver to show one / transient)
//   FORGET <id>                drop stored pairing credentials
//   REFRESH                    re-run discovery queries
//   SHUTDOWN                   clean exit (tests)
//
// Errors are verbatim: {ok:false, error, code} with the receiver's
// own refusal text where there is one. Partial group success is
// reported per-target in sessions[] with state:"error" + error —
// never silently swallowed, never faked as playing.

import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { AirPlaySender, RaopSession } from "./airplay.mjs";
import { AirPlay2Session, supportsTransient } from "./airplay2.mjs";
import {
  CastRegistry,
  MDNS_SERVICE_TYPES,
  buildMdnsQuery,
  parseDnsMessage,
  targetsFromMdns,
} from "./cast-targets.mjs";
import { ChromecastSender } from "./chromecast.mjs";
import {
  CastError,
  DlnaSender,
  buildSsdpSearch,
  mimeForUrl,
  parseDeviceDescription,
  parseSsdpMessage,
} from "./dlna.mjs";
import { PtpEngine, clockIdFromDeviceId, clockIdHex, udpPtpTransport } from "./ptp.mjs";

export const CAST_SOCK = "/run/sevyn-cast.sock";
export const AUDIO_SOCK = "/run/sevyn-audio.sock";
export const PAIRINGS_PATH =
  process.env.SEVYN_CAST_PAIRINGS ?? "/data/cast-pairings.json";

// ---------------------------------------------------------------------
// Small HTTP client (DLNA SOAP + AirPlay /play + description fetch)
// ---------------------------------------------------------------------

export function httpRequest({ method, url, headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(body),
          Connection: "close",
        },
        timeout: 10000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("timeout", () => req.destroy(new Error("http timeout")));
    req.on("error", (err) =>
      reject(new CastError("unreachable", url + ": " + err.message)),
    );
    req.end(body);
  });
}

// RTSP control channel seam for RAOP: send one request, resolve
// with the full response text (latin1 so binary bodies survive).
export function rtspConnect(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    let buffer = "";
    let waiter = null;
    socket.setEncoding("latin1");
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (!waiter) return;
      const split = buffer.indexOf("\r\n\r\n");
      if (split < 0) return;
      const m = buffer.slice(0, split).match(/Content-Length:\s*(\d+)/i);
      const need = split + 4 + (m ? Number(m[1]) : 0);
      if (buffer.length < need) return;
      const response = buffer.slice(0, need);
      buffer = buffer.slice(need);
      const done = waiter;
      waiter = null;
      done(response);
    });
    socket.once("error", reject);
    socket.once("connect", () =>
      resolve({
        id: "",
        send: (text) =>
          new Promise((res) => {
            waiter = res;
            socket.write(text, "latin1");
          }),
        close: () => socket.destroy(),
      }),
    );
  });
}

export function localLanIp() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) return a.address;
    }
  }
  return "127.0.0.1";
}

export function localDeviceId() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal && a.mac && a.mac !== "00:00:00:00:00:00") {
        return a.mac.toUpperCase();
      }
    }
  }
  return "02:00:00:00:00:01";
}

// ---------------------------------------------------------------------
// Media server: registered local files under unguessable token
// paths, Range support (renderers seek/probe with it), LAN only
// by virtue of the token + single-file registration.
// ---------------------------------------------------------------------

export class MediaServer {
  constructor() {
    this.files = new Map(); // token -> filePath
    this.server = http.createServer((req, res) => this.serve(req, res));
  }

  listen() {
    return new Promise((resolve) => {
      this.server.listen(0, "0.0.0.0", () => resolve(this.server.address().port));
    });
  }

  get port() {
    return this.server.address()?.port ?? 0;
  }

  urlFor(filePath) {
    const token = crypto.randomBytes(12).toString("hex");
    this.files.set(token, filePath);
    const ext = path.extname(filePath);
    return "http://" + localLanIp() + ":" + this.port + "/media/" + token + ext;
  }

  serve(req, res) {
    const m = (req.url ?? "").match(/^\/media\/([0-9a-f]+)(\.[a-z0-9]+)?$/i);
    const filePath = m ? this.files.get(m[1]) : null;
    if (!filePath) {
      res.writeHead(404).end();
      return;
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      res.writeHead(404).end();
      return;
    }
    const mime = mimeForUrl(filePath);
    const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    if (range && (range[1] !== "" || range[2] !== "")) {
      let start;
      let end;
      if (range[1] === "") {
        // Suffix range: last N bytes.
        const n = Number(range[2]);
        start = Math.max(0, stat.size - n);
        end = stat.size - 1;
      } else {
        start = Number(range[1]);
        end = range[2] === "" ? stat.size - 1 : Math.min(Number(range[2]), stat.size - 1);
      }
      if (start > end || start >= stat.size) {
        res.writeHead(416, { "Content-Range": "bytes */" + stat.size }).end();
        return;
      }
      res.writeHead(206, {
        "Content-Type": mime,
        "Content-Range": "bytes " + start + "-" + end + "/" + stat.size,
        "Content-Length": end - start + 1,
        "Accept-Ranges": "bytes",
      });
      if (req.method !== "HEAD") {
        fs.createReadStream(filePath, { start, end }).pipe(res);
      } else res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": stat.size,
      "Accept-Ranges": "bytes",
    });
    if (req.method !== "HEAD") fs.createReadStream(filePath).pipe(res);
    else res.end();
  }

  close() {
    this.server.close();
  }
}

// ---------------------------------------------------------------------
// audiod interface: line commands + the PCM tap subscription.
// ---------------------------------------------------------------------

export function audiodCommand(line, audioSock = AUDIO_SOCK) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(audioSock);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new CastError("unreachable", "audiod did not answer " + line.split(" ")[0]));
    });
    socket.once("error", () =>
      reject(new CastError("unreachable", "cannot reach audiod")),
    );
    socket.once("connect", () => socket.write(line + "\n"));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      socket.destroy();
      try {
        resolve(JSON.parse(buffer.slice(0, nl)));
      } catch {
        reject(new CastError("protocol", "audiod reply was not JSON"));
      }
    });
  });
}

export async function currentAudiodSource(audioSock = AUDIO_SOCK) {
  const status = await audiodCommand("STATUS", audioSock);
  const source = status.track?.path ?? null;
  if (!source) throw new CastError("idle", "nothing is playing locally to cast");
  return source;
}

export const TAP_TYPE = { pcm: 0, format: 1, flush: 2, eof: 3, paused: 4, resumed: 5 };

// Framed tap stream parser (audiod TAP): [u32le len][u32le type]
// [u64le positionFrames][payload]. Exported for tests.
export class TapParser {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buffer = Buffer.alloc(0);
    this.headerDone = false;
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (!this.headerDone) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl < 0) return;
      this.buffer = this.buffer.subarray(nl + 1);
      this.headerDone = true;
    }
    for (;;) {
      if (this.buffer.length < 16) return;
      const len = this.buffer.readUInt32LE(0);
      const type = this.buffer.readUInt32LE(4);
      const position = Number(this.buffer.readBigUInt64LE(8));
      if (this.buffer.length < 16 + len) return;
      const payload = Buffer.from(this.buffer.subarray(16, 16 + len));
      this.buffer = this.buffer.subarray(16 + len);
      this.onFrame({ type, position, payload });
    }
  }
}

export class AudiodTap {
  constructor(audioSock = AUDIO_SOCK) {
    this.audioSock = audioSock;
    this.socket = null;
    this.listeners = new Set();
    this.onClose = null;
  }

  get connected() {
    return this.socket !== null;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  connect() {
    if (this.socket) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.audioSock);
      const parser = new TapParser((frame) => {
        for (const listener of this.listeners) {
          try {
            listener(frame);
          } catch {}
        }
      });
      socket.once("error", (err) => {
        if (!this.socket)
          reject(new CastError("unreachable", "audiod tap: " + err.message));
      });
      socket.once("connect", () => {
        this.socket = socket;
        socket.write("TAP\n");
        resolve();
      });
      socket.on("data", (chunk) => parser.push(chunk));
      socket.on("close", () => {
        if (this.socket === socket) {
          this.socket = null;
          this.onClose?.();
        }
      });
    });
  }

  close() {
    this.socket?.destroy();
    this.socket = null;
  }
}

// ---------------------------------------------------------------------
// Pairing credential store (per receiver, owner-only file).
// ---------------------------------------------------------------------

export class PairingStore {
  constructor(filePath = PAIRINGS_PATH) {
    this.filePath = filePath;
    this.data = {};
    try {
      this.data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      this.data = {};
    }
  }

  get(key) {
    return this.data[key] ?? null;
  }

  set(key, credentials) {
    this.data[key] = credentials;
    this.save();
  }

  delete(key) {
    delete this.data[key];
    this.save();
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), {
        mode: 0o600,
      });
    } catch {
      // /data may be absent in CI; credentials then live in memory
      // for the daemon's lifetime. Never crash casting over it.
    }
  }
}

// ---------------------------------------------------------------------
// The daemon core.
// ---------------------------------------------------------------------

export class CastDaemon {
  constructor({
    registry = new CastRegistry(),
    mediaServer = new MediaServer(),
    senderFactory = null,
    audiodSource = null,
    audioSock = AUDIO_SOCK,
    pairings = null,
    ptp = null,
    localIp = null,
    deviceId = null,
  } = {}) {
    this.registry = registry;
    this.mediaServer = mediaServer;
    this.audioSock = audioSock;
    this.audiodSource = audiodSource ?? (() => currentAudiodSource(audioSock));
    this.audiod = (line) => audiodCommand(line, audioSock);
    this.tap = new AudiodTap(audioSock);
    this.pairings = pairings ?? new PairingStore();
    this.localIp = localIp ?? localLanIp();
    this.deviceId = deviceId ?? localDeviceId();
    this.sessions = new Map(); // targetId -> session record
    this.groupUUID = null;
    this.ptp = ptp; // created lazily when an AP2 group starts
    this.ptpStarted = false;
    this.senderFactory = senderFactory; // test injection (fling senders)
    this.discovery = null;
    this.tap.onClose = () => {
      // Tap dropped under active AirPlay sessions: that is a real
      // failure, surface it on the sessions instead of silence.
      for (const s of this.sessions.values()) {
        if (s.pcm && s.state === "playing") {
          s.state = "error";
          s.error = "audiod PCM tap disconnected";
        }
      }
    };
  }

  async ensurePtp() {
    if (this.ptp) return this.ptp;
    const clockId = clockIdFromDeviceId(this.deviceId);
    let engine;
    const transport = udpPtpTransport((msg, address) => engine.onMessage(msg, address));
    engine = new PtpEngine({ clockId, transport });
    this.ptp = engine;
    try {
      const bound = await transport.bind();
      engine.boundPorts = bound;
      engine.privileged = bound.event.privileged && bound.general.privileged;
    } catch {
      engine.privileged = false;
    }
    engine.startOriginating();
    this.ptpStarted = true;
    return engine;
  }

  status() {
    const sessions = [...this.sessions.values()].map((s) => ({
      targetId: s.target.id,
      name: s.target.name,
      kind: s.target.kind,
      source: s.source,
      state: s.state,
      volume: s.volume,
      mode: s.mode ?? s.sender?.status?.().mode ?? null,
      error: s.error ?? null,
    }));
    const first = sessions.find((s) => s.state !== "error") ?? sessions[0] ?? null;
    let ptp = null;
    if (this.ptp) {
      const gm = this.ptp.grandmaster();
      ptp = {
        clockId: clockIdHex(this.ptp.clockId),
        grandmaster: clockIdHex(gm.clockId),
        isGrandmaster: gm.isUs,
        offsetMs: Math.round(gm.offsetMs * 1000) / 1000,
        privilegedPorts: this.ptp.privileged ?? false,
      };
    }
    return {
      ok: true,
      casting: first
        ? {
            targetId: first.targetId,
            name: first.name,
            kind: first.kind,
            source: first.source,
          }
        : null,
      sessions,
      targetCount: this.registry.list().length,
      ptp,
    };
  }

  async handleLine(line) {
    const trimmed = line.trim();
    const space = trimmed.indexOf(" ");
    const verb = (space < 0 ? trimmed : trimmed.slice(0, space)).toUpperCase();
    const rest = space < 0 ? "" : trimmed.slice(space + 1).trim();
    try {
      switch (verb) {
        case "LIST":
          return { ok: true, targets: this.registry.list() };
        case "STATUS":
          return this.status();
        case "PLAY":
          return await this.play(rest);
        case "PAUSE":
          return await this.eachSession(rest, (s) => this.pauseSession(s));
        case "RESUME":
          return await this.eachSession(rest, (s) => this.resumeSession(s));
        case "STOP":
          return await this.stop(rest);
        case "VOLUME":
          return await this.volume(rest);
        case "MUTE":
          return await this.mute(rest);
        case "SEEK":
          return await this.seek(rest);
        case "NEXT":
          return await this.eachSession("", (s) => this.nextSession(s));
        case "PREV":
          return await this.eachSession("", (s) => s.sender.previous?.());
        case "QUEUE":
          return await this.queue(rest);
        case "PAIR":
          return await this.pair(rest);
        case "FORGET":
          return this.forget(rest);
        case "REFRESH":
          this.discovery?.refresh();
          return { ok: true, targets: this.registry.list() };
        case "SHUTDOWN":
          return { ok: true, shutdown: true };
        default:
          throw new CastError("bad-argument", "unknown verb " + verb);
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: err instanceof CastError ? err.code : "internal",
      };
    }
  }

  sessionsFor(rest) {
    if (!rest) return [...this.sessions.values()];
    const s = this.sessions.get(rest);
    if (!s) throw new CastError("not-found", "no cast session for " + rest);
    return [s];
  }

  async eachSession(rest, fn) {
    const sessions = this.sessionsFor(rest);
    if (sessions.length === 0) throw new CastError("idle", "nothing is casting");
    const errors = [];
    for (const s of sessions) {
      try {
        await fn(s);
      } catch (err) {
        errors.push(s.target.name + ": " + err.message);
      }
    }
    if (errors.length === sessions.length) {
      throw new CastError("renderer-error", errors.join("; "));
    }
    return this.status();
  }

  titleFor(source) {
    return /^https?:\/\//.test(source)
      ? "SevynOS stream"
      : path.basename(source).replace(/\.[^.]+$/, "");
  }

  async play(rest) {
    const space = rest.indexOf(" ");
    const idsPart = space < 0 ? rest : rest.slice(0, space);
    let source = space < 0 ? "" : rest.slice(space + 1).trim();
    const ids = idsPart
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) throw new CastError("bad-argument", "PLAY needs a target id");
    const targets = ids.map((id) => {
      const target = this.registry.get(id);
      if (!target) {
        throw new CastError(
          "not-found",
          "no cast target " + id + " (run sevyn cast list)",
        );
      }
      return target;
    });
    if (!source) source = await this.audiodSource();
    const isUrl = /^https?:\/\//.test(source);
    if (!isUrl && (!path.isAbsolute(source) || !fs.existsSync(source))) {
      throw new CastError("not-found", "no such file: " + source);
    }

    // Replace any existing sessions for these targets; a fresh
    // group gets a fresh groupUUID (multi-room identity).
    for (const target of targets) await this.stopSession(target.id).catch(() => {});
    this.groupUUID = crypto.randomUUID().toUpperCase();

    const needsPcm = targets.some((t) => t.kind === "airplay" && !this.senderFactory);
    let mediaUrl = source;
    if (!isUrl && targets.some((t) => t.kind !== "airplay" || this.senderFactory)) {
      if (!this.mediaServer.port) await this.mediaServer.listen();
      mediaUrl = this.mediaServer.urlFor(source);
    }

    const records = [];
    for (const target of targets) {
      const record = {
        target,
        source,
        state: "connecting",
        volume: 50,
        error: null,
        sender: null,
        pcm: false,
        mode: null,
        reconnects: 0,
      };
      this.sessions.set(target.id, record);
      records.push(record);
    }

    // AirPlay PCM path: tap + audiod output routing first, so no
    // audio is lost between PLAY and the first frame.
    if (needsPcm) {
      await this.tap.connect();
      await this.audiod("OUTPUT CAST").catch(() => {});
    }

    const playAt = Date.now() + 2500; // shared group anchor
    const results = await Promise.allSettled(
      records.map((record) =>
        this.startSession(record, { source, mediaUrl, isUrl, playAt }),
      ),
    );
    let failures = 0;
    results.forEach((result, i) => {
      if (result.status === "rejected") {
        failures++;
        records[i].state = "error";
        records[i].error = result.reason?.message ?? String(result.reason);
      }
    });
    if (failures === records.length) {
      const first = results[0].reason;
      throw first instanceof CastError
        ? first
        : new CastError("renderer-error", first?.message ?? "cast failed");
    }

    // Start audiod playback for the PCM group (after sessions are
    // anchored, so the first frames land on the anchor).
    if (needsPcm) {
      const reply = await this.audiod("PLAY " + source);
      if (!reply.ok) {
        for (const r of records) {
          if (r.pcm) {
            r.state = "error";
            r.error = reply.error ?? "audiod refused PLAY";
          }
        }
        if (records.every((r) => r.state === "error")) {
          throw new CastError(reply.code ?? "renderer-error", reply.error);
        }
      }
    }
    return this.status();
  }

  async startSession(record, { source, mediaUrl, isUrl, playAt }) {
    const { target } = record;
    const title = this.titleFor(source);
    if (this.senderFactory) {
      record.sender = this.senderFactory(target);
      await record.sender.play(mediaUrl, { title });
      record.state = "playing";
      return;
    }
    if (target.kind === "dlna") {
      record.sender = new DlnaSender(target, httpRequest);
      record.mode = "dlna";
      await record.sender.play(mediaUrl, { title });
      record.state = "playing";
      return;
    }
    if (target.kind === "chromecast") {
      const sender = new ChromecastSender(target);
      record.sender = sender;
      record.mode = "chromecast";
      sender.onDisconnect = () => this.scheduleReconnect(record);
      await sender.play(mediaUrl, {
        title,
        streamType: isUrl ? "LIVE" : "BUFFERED",
      });
      record.state = "playing";
      return;
    }
    // AirPlay: route by capability.
    const probe = new AirPlaySender(target, {});
    const cap = probe.capability();
    if (!cap.canPlay) throw new CastError(cap.code, cap.reason);
    if (cap.via === "play-url") {
      record.sender = new AirPlaySender(target, {
        httpRequest,
        rtspConnect,
        localIp: this.localIp,
      });
      record.mode = "play-url";
      await record.sender.play(mediaUrl, { title });
      record.state = "playing";
      return;
    }
    record.pcm = true;
    if (cap.via === "airplay2") {
      const ptp = await this.ensurePtp();
      const credentials = this.pairings.get(target.id) ?? this.pairings.get(target.host);
      const session = new AirPlay2Session(target, {
        localIp: this.localIp,
        deviceId: this.deviceId,
        groupUUID: this.groupUUID,
        ptp,
        credentials,
        onDisconnect: () => this.scheduleReconnect(record),
        onEvent: (s, event) => {
          record.lastEvent = event.head;
        },
      });
      record.sender = session;
      record.mode = session.mode;
      await session.connect();
      if (session.newCredentials) {
        this.pairings.set(target.id, session.newCredentials);
      }
      this.wireTap(record, session);
      await session.setMetadata({ title }).catch(() => {});
      await session.startPlayback({ playAtLocalMs: playAt });
      record.state = "playing";
      return;
    }
    // RAOP legacy.
    const session = new RaopSession(target, {
      rtspConnect,
      localIp: this.localIp,
      onDisconnect: () => this.scheduleReconnect(record),
    });
    record.sender = session;
    record.mode = "raop";
    await session.connect();
    this.wireTap(record, session);
    await session.setMetadata({ title }).catch(() => {});
    await session.startPlayback({ playAtLocalMs: playAt });
    record.state = "playing";
  }

  wireTap(record, session) {
    if (record.tapUnsubscribe) record.tapUnsubscribe();
    record.tapUnsubscribe = this.tap.subscribe((frame) => {
      if (record.state === "error" || record.state === "stopped") return;
      switch (frame.type) {
        case TAP_TYPE.format: {
          const rate = frame.payload.readUInt32LE(0);
          const channels = frame.payload.readUInt32LE(4);
          session.setPcmFormat(rate, channels);
          break;
        }
        case TAP_TYPE.pcm:
          session.pushPcm(frame.payload);
          break;
        case TAP_TYPE.flush:
          session.flush().catch(() => {});
          break;
        case TAP_TYPE.eof:
          session.flushPcmTail();
          break;
        case TAP_TYPE.paused:
          session.pausePlayback().catch(() => {});
          break;
        case TAP_TYPE.resumed:
          session
            .startPlayback({ playAtLocalMs: Date.now() + session.latencyMs })
            .catch(() => {});
          break;
      }
    });
  }

  scheduleReconnect(record) {
    if (record.state === "stopped" || !this.sessions.has(record.target.id)) return;
    if (record.reconnects >= 3) {
      record.state = "error";
      record.error = "connection lost and reconnect failed after 3 attempts";
      return;
    }
    record.state = "reconnecting";
    record.reconnects++;
    const delay = 1000 * record.reconnects;
    setTimeout(async () => {
      if (!this.sessions.has(record.target.id) || record.state === "stopped") return;
      try {
        await record.sender.reconnect();
        if (record.pcm) {
          await record.sender.startPlayback({
            playAtLocalMs: Date.now() + record.sender.latencyMs,
          });
        }
        record.state = "playing";
        record.error = null;
        record.reconnects = 0;
      } catch (err) {
        record.error = err.message;
        this.scheduleReconnect(record);
      }
    }, delay).unref?.();
  }

  async pauseSession(record) {
    if (record.pcm) {
      // audiod is the transport for the whole PCM group; pausing
      // one AirPlay target pauses the source (tap PAUSED fans out).
      await this.audiod("PAUSE");
    } else {
      await record.sender.pause();
    }
    record.state = "paused";
  }

  async resumeSession(record) {
    if (record.pcm) {
      await this.audiod("RESUME");
    } else if (record.sender.resume) {
      await record.sender.resume();
    } else if (record.sender.play && record.mode === "play-url") {
      throw new CastError(
        "unsupported",
        "resume is not available for /play URL sessions",
      );
    }
    record.state = "playing";
  }

  async nextSession(record) {
    if (record.sender.next) await record.sender.next();
    else if (record.sender.queueNext) await record.sender.queueNext();
    else
      throw new CastError(
        "unsupported",
        "next is not available for " + record.target.name,
      );
  }

  async stop(rest) {
    const sessions = this.sessionsFor(rest);
    for (const s of sessions) await this.stopSession(s.target.id);
    if (this.sessions.size === 0) {
      // Hand local output back; never leave audiod routed to cast.
      await this.audiod("OUTPUT LOCAL").catch(() => {});
    }
    return this.status();
  }

  async stopSession(targetId) {
    const record = this.sessions.get(targetId);
    if (!record) return;
    record.state = "stopped";
    record.tapUnsubscribe?.();
    this.sessions.delete(targetId);
    try {
      if (record.sender?.teardown) await record.sender.teardown();
      else if (record.sender?.stop) await record.sender.stop();
      record.sender?.close?.();
    } catch {}
  }

  async volume(rest) {
    const parts = rest.split(/\s+/).filter(Boolean);
    let sessions;
    let levelText;
    if (parts.length === 1) {
      sessions = [...this.sessions.values()];
      levelText = parts[0];
    } else if (parts.length === 2) {
      sessions = this.sessionsFor(parts[0]);
      levelText = parts[1];
    } else {
      throw new CastError("bad-argument", "VOLUME <0..100> or VOLUME <id> <0..100>");
    }
    const level = Number(levelText);
    if (!Number.isFinite(level))
      throw new CastError("bad-argument", "VOLUME needs 0..100");
    if (sessions.length === 0) throw new CastError("idle", "nothing is casting");
    const clamped = Math.max(0, Math.min(100, Math.round(level)));
    const errors = [];
    for (const s of sessions) {
      try {
        await s.sender.setVolume(clamped);
        s.volume = clamped;
      } catch (err) {
        errors.push(s.target.name + ": " + err.message);
      }
    }
    if (errors.length === sessions.length) {
      throw new CastError("renderer-error", errors.join("; "));
    }
    return this.status();
  }

  async mute(rest) {
    const parts = rest.split(/\s+/).filter(Boolean);
    const onOff = parts[parts.length - 1];
    if (onOff !== "on" && onOff !== "off") {
      throw new CastError("bad-argument", "MUTE [id] <on|off>");
    }
    const sessions =
      parts.length === 2 ? this.sessionsFor(parts[0]) : [...this.sessions.values()];
    if (sessions.length === 0) throw new CastError("idle", "nothing is casting");
    for (const s of sessions) {
      if (s.sender.setMuted) await s.sender.setMuted(onOff === "on");
      else await s.sender.setVolume(onOff === "on" ? 0 : s.volume);
    }
    return this.status();
  }

  async seek(rest) {
    const seconds = Number(rest);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new CastError("bad-argument", "SEEK needs seconds >= 0");
    }
    const sessions = [...this.sessions.values()];
    if (sessions.length === 0) throw new CastError("idle", "nothing is casting");
    if (sessions.some((s) => s.pcm)) {
      const reply = await this.audiod("SEEK " + seconds);
      if (!reply.ok) throw new CastError(reply.code ?? "renderer-error", reply.error);
    }
    for (const s of sessions) {
      if (!s.pcm && s.sender.seek) await s.sender.seek(seconds);
    }
    return this.status();
  }

  async queue(rest) {
    if (!rest) throw new CastError("bad-argument", "QUEUE needs a source");
    const sessions = [...this.sessions.values()];
    if (sessions.length === 0) throw new CastError("idle", "nothing is casting");
    const isUrl = /^https?:\/\//.test(rest);
    let url = rest;
    if (!isUrl) {
      if (!path.isAbsolute(rest) || !fs.existsSync(rest)) {
        throw new CastError("not-found", "no such file: " + rest);
      }
      if (!this.mediaServer.port) await this.mediaServer.listen();
      url = this.mediaServer.urlFor(rest);
    }
    const item = { url, title: this.titleFor(rest) };
    let queued = 0;
    for (const s of sessions) {
      if (s.sender.queueInsert) {
        await s.sender.queueInsert([item]);
        queued++;
      } else if (s.sender.setNextFromQueue) {
        s.sender.queue = [...(s.sender.queue ?? []), item];
        await s.sender.setNextFromQueue();
        queued++;
      }
    }
    if (queued === 0) {
      throw new CastError(
        "unsupported",
        "queue is managed by the Music app for AirPlay sessions",
      );
    }
    return this.status();
  }

  async pair(rest) {
    const space = rest.indexOf(" ");
    const id = space < 0 ? rest : rest.slice(0, space);
    const pin = space < 0 ? null : rest.slice(space + 1).trim();
    const target = this.registry.get(id);
    if (!target) throw new CastError("not-found", "no cast target " + id);
    if (target.kind !== "airplay") {
      throw new CastError("unsupported", target.name + " does not pair (not AirPlay)");
    }
    const stored = this.pairings.get(target.id) ?? this.pairings.get(target.host);
    const session = new AirPlay2Session(target, {
      localIp: this.localIp,
      deviceId: this.deviceId,
      groupUUID: crypto.randomUUID().toUpperCase(),
      ptp: await this.ensurePtp(),
      pin,
      credentials: pin ? null : stored,
    });
    // PAIR with no PIN, no stored credentials and no transient
    // pairing: ask the receiver to show its code and tell the
    // picker a PIN is required. PAIR <id> <pin> then completes
    // pair-setup M1-M6 and stores the long-term credentials.
    if (!pin && !stored && !supportsTransient(target)) {
      await session.startPinPairing();
      return {
        ok: true,
        pinRequired: true,
        paired: null,
        name: target.name,
        stored: false,
      };
    }
    try {
      await session.connect();
      if (session.newCredentials) {
        this.pairings.set(target.id, session.newCredentials);
      }
      return {
        ok: true,
        pinRequired: false,
        paired: target.id,
        name: target.name,
        stored: Boolean(session.newCredentials || this.pairings.get(target.id)),
        mode: session.mode,
      };
    } finally {
      await session.teardown().catch(() => {});
    }
  }

  forget(rest) {
    const target = this.registry.get(rest);
    this.pairings.delete(rest);
    if (target) this.pairings.delete(target.host);
    return { ok: true, forgotten: rest };
  }

  // SSDP sighting -> description fetch -> registry.
  async observeDlna(location, nowMs = Date.now()) {
    const res = await httpRequest({ method: "GET", url: location });
    if (res.status >= 400) {
      throw new CastError("unreachable", "description HTTP " + res.status);
    }
    const desc = parseDeviceDescription(res.body, location);
    if (!desc.avTransportUrl) return null;
    const host = new URL(location).hostname;
    const name = desc.name;
    return this.registry.observe(
      {
        id: "dlna:" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-") + "@" + host,
        name,
        kind: "dlna",
        host,
        port: Number(new URL(location).port) || 80,
        protocols: ["dlna"],
        txt: {
          udn: desc.udn,
          manufacturer: desc.manufacturer,
          model: desc.modelName,
        },
        avTransportUrl: desc.avTransportUrl,
        renderingControlUrl: desc.renderingControlUrl,
        connectionManagerUrl: desc.connectionManagerUrl,
        lastSeenMs: nowMs,
      },
      nowMs,
    );
  }
}

// ---------------------------------------------------------------------
// Discovery sockets + Unix socket server (the runnable daemon)
// ---------------------------------------------------------------------

export function startDiscovery(daemon, { intervalMs = 30000 } = {}) {
  const sockets = [];
  let queryMdns = () => {};
  let querySsdp = () => {};
  try {
    const mdns = dgram.createSocket({ type: "udp4", reuseAddr: true });
    mdns.on("error", () => {});
    mdns.on("message", (msg) => {
      try {
        for (const t of targetsFromMdns(parseDnsMessage(msg))) {
          daemon.registry.observe(t);
        }
      } catch {}
    });
    mdns.bind(5353, () => {
      try {
        mdns.addMembership("224.0.0.251");
      } catch {}
    });
    sockets.push(mdns);
    queryMdns = () => {
      const packet = buildMdnsQuery(Object.values(MDNS_SERVICE_TYPES));
      mdns.send(packet, 5353, "224.0.0.251", () => {});
    };
  } catch {}
  try {
    const ssdp = dgram.createSocket({ type: "udp4", reuseAddr: true });
    ssdp.on("error", () => {});
    ssdp.on("message", (msg) => {
      const found = parseSsdpMessage(msg.toString("utf8"));
      if (found) daemon.observeDlna(found.location).catch(() => {});
    });
    ssdp.bind(0, () => {
      try {
        ssdp.addMembership("239.255.255.250");
      } catch {}
    });
    sockets.push(ssdp);
    querySsdp = () => {
      ssdp.send(buildSsdpSearch(), 1900, "239.255.255.250", () => {});
    };
  } catch {}
  const tick = () => {
    queryMdns();
    querySsdp();
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  const discovery = {
    refresh: tick,
    close: () => {
      clearInterval(timer);
      for (const s of sockets) {
        try {
          s.close();
        } catch {}
      }
    },
  };
  daemon.discovery = discovery;
  return discovery;
}

export function serveUnixSocket(daemon, socketPath, onShutdown) {
  try {
    fs.unlinkSync(socketPath);
  } catch {}
  const server = net.createServer((conn) => {
    let buffer = "";
    conn.setEncoding("utf8");
    conn.on("data", async (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.trim() === "") continue;
        const reply = await daemon.handleLine(line);
        const { shutdown, ...wire } = reply;
        conn.write(JSON.stringify(wire) + "\n");
        if (shutdown) onShutdown?.();
      }
    });
    conn.on("error", () => {});
  });
  server.listen(socketPath);
  return server;
}

const isMain =
  process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]));
if (isMain) {
  const args = process.argv.slice(2);
  const sockAt = args.indexOf("--socket");
  const socketPath = sockAt >= 0 ? args[sockAt + 1] : CAST_SOCK;
  const daemon = new CastDaemon();
  await daemon.mediaServer.listen();
  const discovery = startDiscovery(daemon);
  const server = serveUnixSocket(daemon, socketPath, () => {
    discovery.close();
    daemon.mediaServer.close();
    daemon.tap.close();
    daemon.ptp?.stop();
    server.close();
    process.exit(0);
  });
  console.log("castd listening on " + socketPath);
}
