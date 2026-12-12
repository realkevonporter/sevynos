// SevynOS casting — Chromecast (Google Cast) sender (v2/cast).
//
// Cast channel: TLS to port 8009, length-prefixed protobuf
// CastMessage frames, JSON payloads per namespace. This file
// implements the wire format from scratch (varint protobuf, no deps)
// plus the session flow every sender does:
//   CONNECT  -> receiver-0            (connection namespace)
//   LAUNCH   -> receiver-0            (receiver namespace, app id)
//   RECEIVER_STATUS                   (learn the transportId)
//   CONNECT  -> <transportId>
//   LOAD     -> <transportId>         (media namespace)
// then PAUSE/STOP/SET_VOLUME against the media session.
//
// Full sender: TLS channel, heartbeat (we PING, answer PING with
// PONG, drop detection), receiver + media status tracking, LOAD
// with metadata/artwork, PLAY/PAUSE/SEEK/STOP, volume + mute,
// queue (LOAD with queueData, QUEUE_INSERT/REMOVE/UPDATE,
// QUEUE_NEXT/PREV), and reconnect with session restore (re-LAUNCH
// + re-LOAD at the last known position).
//
// Honest limits (see README): proven against a scripted mock
// transport in test-cast.mjs, NOT against a real Chromecast. Real
// devices present a Google-CA cert; open senders do not pin the
// chain (the SDK's device-auth check is not replicated), so the
// channel is encrypted but the device is not authenticated —
// LAN-only tradeoff, same as pychromecast-class senders.

import tls from "node:tls";
import { CastError, mimeForUrl } from "./dlna.mjs";

export const CAST_PORT = 8009;
export const DEFAULT_MEDIA_RECEIVER = "CC1AD845";
export const NS = {
  connection: "urn:x-cast:com.google.cast.tp.connection",
  heartbeat: "urn:x-cast:com.google.cast.tp.heartbeat",
  receiver: "urn:x-cast:com.google.cast.receiver",
  media: "urn:x-cast:com.google.cast.media",
};

// ---------------------------------------------------------------------
// Protobuf varint + CastMessage codec
// cast_channel.proto:
//   1 protocol_version (enum varint, 0 = CASTV2_1_0)
//   2 source_id (string)        3 destination_id (string)
//   4 namespace (string)        5 payload_type (enum varint)
//   6 payload_utf8 (string)     7 payload_binary (bytes)
// ---------------------------------------------------------------------

export function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

export function decodeVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  for (;;) {
    if (pos >= buf.length) throw new Error("cast: varint past end");
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
    if (shift > 63n) throw new Error("cast: varint too long");
  }
  return { value: result, end: pos };
}

function tag(field, wireType) {
  return encodeVarint((field << 3) | wireType);
}

function lenField(field, data) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  return Buffer.concat([tag(field, 2), encodeVarint(body.length), body]);
}

export function encodeCastMessage({
  sourceId,
  destinationId,
  namespace,
  payloadUtf8 = null,
  payloadBinary = null,
}) {
  const parts = [
    tag(1, 0),
    encodeVarint(0), // CASTV2_1_0
    lenField(2, sourceId),
    lenField(3, destinationId),
    lenField(4, namespace),
    tag(5, 0),
    encodeVarint(payloadBinary ? 1 : 0),
  ];
  if (payloadUtf8 !== null) parts.push(lenField(6, payloadUtf8));
  if (payloadBinary) parts.push(lenField(7, payloadBinary));
  return Buffer.concat(parts);
}

export function decodeCastMessage(buf) {
  const msg = {
    protocolVersion: 0,
    sourceId: "",
    destinationId: "",
    namespace: "",
    payloadType: 0,
    payloadUtf8: null,
    payloadBinary: null,
  };
  let pos = 0;
  while (pos < buf.length) {
    const { value: key, end } = decodeVarint(buf, pos);
    pos = end;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      const r = decodeVarint(buf, pos);
      pos = r.end;
      if (field === 1) msg.protocolVersion = Number(r.value);
      if (field === 5) msg.payloadType = Number(r.value);
    } else if (wire === 2) {
      const r = decodeVarint(buf, pos);
      const len = Number(r.value);
      const start = r.end;
      if (start + len > buf.length) throw new Error("cast: field past end");
      const data = buf.subarray(start, start + len);
      pos = start + len;
      if (field === 2) msg.sourceId = data.toString("utf8");
      else if (field === 3) msg.destinationId = data.toString("utf8");
      else if (field === 4) msg.namespace = data.toString("utf8");
      else if (field === 6) msg.payloadUtf8 = data.toString("utf8");
      else if (field === 7) msg.payloadBinary = Buffer.from(data);
    } else {
      throw new Error("cast: unsupported wire type " + wire);
    }
  }
  return msg;
}

// 4-byte big-endian length prefix per frame.
export function frameCastMessage(messageBuf) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(messageBuf.length, 0);
  return Buffer.concat([head, messageBuf]);
}

// Incremental frame splitter: feed chunks, get whole messages back.
export class CastFrameDecoder {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > 1024 * 1024) throw new Error("cast: frame too large");
      if (this.buf.length < 4 + len) break;
      out.push(decodeCastMessage(this.buf.subarray(4, 4 + len)));
      this.buf = this.buf.subarray(4 + len);
    }
    return out;
  }
}

// ---------------------------------------------------------------------
// JSON payload builders (pure — asserted verbatim in tests)
// ---------------------------------------------------------------------

export function connectPayload() {
  return { type: "CONNECT" };
}

export function launchPayload(requestId, appId = DEFAULT_MEDIA_RECEIVER) {
  return { type: "LAUNCH", requestId, appId };
}

export function loadPayload(
  requestId,
  mediaUrl,
  {
    title,
    artist,
    album,
    artworkUrl,
    mime,
    streamType,
    duration,
    startTime = 0,
    queue = null,
  } = {},
) {
  const metadata = {
    metadataType: 3, // MusicTrack
    title: title ?? "SevynOS",
  };
  if (artist) metadata.artist = artist;
  if (album) metadata.albumName = album;
  if (artworkUrl) metadata.images = [{ url: artworkUrl }];
  const payload = {
    type: "LOAD",
    requestId,
    media: {
      contentId: mediaUrl,
      streamType: streamType ?? "BUFFERED",
      contentType: mime ?? mimeForUrl(mediaUrl),
      metadata,
    },
    autoplay: true,
    currentTime: startTime,
  };
  if (duration) payload.media.duration = duration;
  if (queue && queue.length > 0) {
    payload.queueData = {
      items: queue.map((item, i) => ({
        itemId: i + 1,
        media: {
          contentId: item.url,
          streamType: item.streamType ?? "BUFFERED",
          contentType: item.mime ?? mimeForUrl(item.url),
          metadata: {
            metadataType: 3,
            title: item.title ?? "SevynOS",
            ...(item.artist ? { artist: item.artist } : {}),
            ...(item.album ? { albumName: item.album } : {}),
          },
        },
        autoplay: true,
      })),
      startIndex: 0,
    };
  }
  return payload;
}

export function parseMediaStatus(payload) {
  const status = payload?.status?.[0];
  if (!status) return null;
  return {
    mediaSessionId: status.mediaSessionId ?? null,
    playerState: status.playerState ?? "UNKNOWN", // PLAYING/PAUSED/BUFFERING/IDLE
    currentTime: status.currentTime ?? 0,
    duration: status.media?.duration ?? null,
    title: status.media?.metadata?.title ?? null,
    contentId: status.media?.contentId ?? null,
    volume: status.volume?.level ?? null,
    muted: status.volume?.muted ?? false,
    idleReason: status.idleReason ?? null,
    currentItemId: status.currentItemId ?? null,
    items: (status.items ?? []).map((i) => ({
      itemId: i.itemId,
      title: i.media?.metadata?.title ?? null,
      contentId: i.media?.contentId ?? null,
    })),
  };
}

export function parseReceiverStatus(payload) {
  const status = payload?.status;
  if (!status) return null;
  return {
    volume: status.volume?.level ?? null,
    muted: status.volume?.muted ?? false,
    applications: (status.applications ?? []).map((a) => ({
      appId: a.appId,
      displayName: a.displayName,
      transportId: a.transportId,
      sessionId: a.sessionId,
    })),
    isActiveInput: status.isActiveInput ?? null,
    isStandBy: status.isStandBy ?? null,
  };
}

// RECEIVER_STATUS -> transportId of the running app, or null.
export function transportIdFromStatus(payload) {
  const apps = payload?.status?.applications;
  if (!Array.isArray(apps) || apps.length === 0) return null;
  return apps[0].transportId ?? null;
}

// MEDIA_STATUS -> mediaSessionId, or null.
export function mediaSessionIdFromStatus(payload) {
  const status = payload?.status;
  if (!Array.isArray(status) || status.length === 0) return null;
  return status[0].mediaSessionId ?? null;
}

// ---------------------------------------------------------------------
// Sender. Transport seam: connect(host, port) -> Promise<{
//   send(buf), onData(cb), close() }>. Default is real TLS; tests
// inject a scripted fake. Heartbeat PINGs are answered with PONG.
// ---------------------------------------------------------------------

export function tlsConnect(host, port = CAST_PORT) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      // Chromecasts present a self-signed device cert; Google's SDK
      // pins their CA. We cannot replicate that chain here, so the
      // connection is encrypted but the device is not authenticated
      // — same tradeoff every open-source sender makes. LAN only.
      { host, port, rejectUnauthorized: false },
      () =>
        resolve({
          send: (buf) => socket.write(buf),
          onData: (cb) => socket.on("data", cb),
          close: () => socket.destroy(),
        }),
    );
    socket.once("error", reject);
    socket.setTimeout(10000, () => {
      socket.destroy();
      reject(new CastError("timeout", "Chromecast connect timed out"));
    });
  });
}

export class ChromecastSender {
  constructor(target, connect = tlsConnect) {
    this.target = target;
    this.connect = connect;
    this.transport = null;
    this.decoder = new CastFrameDecoder();
    this.requestSeq = 0;
    this.transportId = null;
    this.mediaSessionId = null;
    this.waiters = [];
    this.receiverStatus = null;
    this.mediaStatus = null;
    this.lastLoad = null; // {mediaUrl, opts} for reconnect restore
    this.heartbeatTimer = null;
    this.lastPongMs = 0;
    this.onStatus = null;
    this.onDisconnect = null;
  }

  nextRequestId() {
    return ++this.requestSeq;
  }

  sendJson(destinationId, namespace, payload) {
    const framed = frameCastMessage(
      encodeCastMessage({
        sourceId: "sender-0",
        destinationId,
        namespace,
        payloadUtf8: JSON.stringify(payload),
      }),
    );
    this.transport.send(framed);
  }

  onMessage(msg) {
    let payload = null;
    try {
      payload = msg.payloadUtf8 ? JSON.parse(msg.payloadUtf8) : null;
    } catch {
      payload = null;
    }
    if (payload?.type === "PING") {
      this.sendJson(msg.sourceId, NS.heartbeat, { type: "PONG" });
      return;
    }
    if (payload?.type === "PONG") {
      this.lastPongMs = Date.now();
      return;
    }
    if (payload?.type === "RECEIVER_STATUS") {
      this.receiverStatus = parseReceiverStatus(payload);
      this.onStatus?.(this.status());
    }
    if (payload?.type === "MEDIA_STATUS") {
      const parsed = parseMediaStatus(payload);
      if (parsed) {
        this.mediaStatus = parsed;
        if (parsed.mediaSessionId !== null) {
          this.mediaSessionId = parsed.mediaSessionId;
        }
        this.onStatus?.(this.status());
      }
    }
    if (payload?.type === "LOAD_FAILED" || payload?.type === "LOAD_CANCELLED") {
      this.loadError = payload.type;
    }
    this.waiters = this.waiters.filter((w) => !w(msg, payload));
  }

  waitFor(predicate, what, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(
          new CastError(
            "timeout",
            "Chromecast did not answer " + what + " on " + this.target.name,
          ),
        );
      }, timeoutMs);
      const waiter = (msg, payload) => {
        if (!predicate(msg, payload)) return false;
        clearTimeout(timer);
        resolve(payload);
        return true;
      };
      this.waiters.push(waiter);
    });
  }

  async open() {
    if (this.transport) return;
    this.transport = await this.connect(this.target.host, this.target.port || CAST_PORT);
    this.transport.onData((chunk) => {
      for (const msg of this.decoder.push(chunk)) this.onMessage(msg);
    });
    this.sendJson("receiver-0", NS.connection, connectPayload());
    this.startHeartbeat();
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.lastPongMs = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (!this.transport) return;
      if (Date.now() - this.lastPongMs > 15000) {
        // Dead channel: surface it, castd decides on reconnect.
        this.stopHeartbeat();
        const cb = this.onDisconnect;
        this.close();
        cb?.(this);
        return;
      }
      this.sendJson("receiver-0", NS.heartbeat, { type: "PING" });
    }, 5000);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  async play(mediaUrl, opts = {}) {
    await this.open();
    const launchId = this.nextRequestId();
    const statusPromise = this.waitFor(
      (msg, p) =>
        msg.namespace === NS.receiver &&
        p?.type === "RECEIVER_STATUS" &&
        transportIdFromStatus(p) !== null,
      "LAUNCH",
    );
    this.sendJson("receiver-0", NS.receiver, launchPayload(launchId));
    const status = await statusPromise;
    this.transportId = transportIdFromStatus(status);
    this.sendJson(this.transportId, NS.connection, connectPayload());
    const loadId = this.nextRequestId();
    const mediaPromise = this.waitFor(
      (msg, p) => msg.namespace === NS.media && p?.type === "MEDIA_STATUS",
      "LOAD",
    );
    this.lastLoad = { mediaUrl, opts };
    this.loadError = null;
    const payload = loadPayload(loadId, mediaUrl, opts);
    this.sendJson(this.transportId, NS.media, payload);
    const media = await mediaPromise;
    this.mediaSessionId = mediaSessionIdFromStatus(media);
    if (this.loadError) {
      throw new CastError(
        "renderer-error",
        this.target.name + " refused LOAD (" + this.loadError + ")",
      );
    }
    if (this.mediaSessionId === null) {
      throw new CastError(
        "renderer-error",
        this.target.name + " accepted LOAD but reported no media session",
      );
    }
  }

  async mediaCommand(type, extra = {}) {
    if (!this.transport || !this.transportId) {
      throw new CastError("idle", "nothing is casting to " + this.target.name);
    }
    this.sendJson(this.transportId, NS.media, {
      type,
      requestId: this.nextRequestId(),
      mediaSessionId: this.mediaSessionId,
      ...extra,
    });
  }

  async pause() {
    await this.mediaCommand("PAUSE");
  }

  async stop() {
    await this.mediaCommand("STOP");
    this.mediaSessionId = null;
  }

  async setVolume(percent) {
    await this.open();
    const level = Math.max(0, Math.min(1, percent / 100));
    this.sendJson("receiver-0", NS.receiver, {
      type: "SET_VOLUME",
      requestId: this.nextRequestId(),
      volume: { level },
    });
    return Math.round(level * 100);
  }

  async resume() {
    await this.mediaCommand("PLAY");
  }

  async seek(seconds) {
    await this.mediaCommand("SEEK", { currentTime: Math.max(0, seconds) });
  }

  async setMuted(muted) {
    await this.open();
    this.sendJson("receiver-0", NS.receiver, {
      type: "SET_VOLUME",
      requestId: this.nextRequestId(),
      volume: { muted: Boolean(muted) },
    });
    return Boolean(muted);
  }

  async getStatus() {
    await this.open();
    const receiverPromise = this.waitFor(
      (msg, p) => msg.namespace === NS.receiver && p?.type === "RECEIVER_STATUS",
      "GET_STATUS",
      5000,
    ).catch(() => null);
    this.sendJson("receiver-0", NS.receiver, {
      type: "GET_STATUS",
      requestId: this.nextRequestId(),
    });
    await receiverPromise;
    if (this.transportId) {
      const mediaPromise = this.waitFor(
        (msg, p) => msg.namespace === NS.media && p?.type === "MEDIA_STATUS",
        "GET_STATUS (media)",
        5000,
      ).catch(() => null);
      this.sendJson(this.transportId, NS.media, {
        type: "GET_STATUS",
        requestId: this.nextRequestId(),
        mediaSessionId: this.mediaSessionId,
      });
      await mediaPromise;
    }
    return this.status();
  }

  async queueInsert(items) {
    await this.mediaCommand("QUEUE_INSERT", {
      items: items.map((item) => ({
        media: {
          contentId: item.url,
          streamType: "BUFFERED",
          contentType: item.mime ?? mimeForUrl(item.url),
          metadata: { metadataType: 3, title: item.title ?? "SevynOS" },
        },
        autoplay: true,
      })),
    });
  }

  async queueRemove(itemIds) {
    await this.mediaCommand("QUEUE_REMOVE", { itemIds });
  }

  async queueNext() {
    await this.mediaCommand("QUEUE_UPDATE", { jump: 1 });
  }

  async queuePrev() {
    await this.mediaCommand("QUEUE_UPDATE", { jump: -1 });
  }

  async stopApp() {
    await this.open();
    this.sendJson("receiver-0", NS.receiver, {
      type: "STOP",
      requestId: this.nextRequestId(),
    });
    this.mediaSessionId = null;
    this.transportId = null;
  }

  status() {
    return {
      connected: Boolean(this.transport),
      receiver: this.receiverStatus,
      media: this.mediaStatus,
      volume:
        this.receiverStatus?.volume != null
          ? Math.round(this.receiverStatus.volume * 100)
          : null,
      muted: this.receiverStatus?.muted ?? false,
    };
  }

  // Reconnect after a drop and restore playback at the last known
  // position (live streams restart at the live edge: startTime 0).
  async reconnect() {
    const last = this.lastLoad;
    const position = this.mediaStatus?.currentTime ?? 0;
    this.close();
    this.decoder = new CastFrameDecoder();
    if (last) {
      await this.play(last.mediaUrl, {
        ...last.opts,
        startTime: last.opts?.streamType === "LIVE" ? 0 : position,
      });
    } else {
      await this.open();
    }
  }

  close() {
    this.stopHeartbeat();
    this.transport?.close();
    this.transport = null;
    this.transportId = null;
    this.mediaSessionId = null;
  }
}
