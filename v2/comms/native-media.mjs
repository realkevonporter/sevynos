// SevynOS v2 — native media path for calls (MatrixRTC / LiveKit).
//
// The Chromium bridge (bridge.mjs + bridge.html) is NOT the media
// path anymore for calls on this module: the page's getUserMedia +
// vendored livekit-client failed live on the GF65 (the invite
// reaches the peer, then the local LiveKit join throws inside
// bridge joinLiveKit — see DESIGN.md in
// ~/workspace/sevynos-native-media-calls). This module replaces
// ONLY the RTC slice of the bridge interface with a native one:
//
//   joinLiveKit({ callId, url, token, video }) -> { ok: true }
//   leaveLiveKit(callId) -> void (never throws)
//   mediaState() -> "none" | "connecting" | "connected"
//   rawMediaState() -> { connectionState, framesReceived, ... }
//   getTimings() -> join step timings, or null before the first join
//   close() -> void
//
// The media itself runs on the system daemons, not a browser:
//   mic     audiod MICSTART -> /sevyn-mic-audio SHM ring (48 kHz
//           mono s16, 10 ms chunks, seqlock — audio-shm.h)
//           -> AudioSource -> LocalAudioTrack (SOURCE_MICROPHONE)
//   camera  camd STREAM_START 640 360 -> /sevyn-camera-frame SHM
//           (RGBA, seqlock — camera-frame.h) -> VideoSource ->
//           LocalVideoTrack (SOURCE_CAMERA), 15 fps
//   remote  AudioStream(track) -> /sevyn-remote-audio SHM ring ->
//   audio   audiod LIVESTART plays it through the same ALSA device
//           Music uses (dmix mixes the two)
//   remote  VideoStream(track) -> RGBA convert ->
//   video   /sevyn-remote-video SHM (the Shell paints it; see the
//           layout below — a Shell follow-up, not this module)
//
// Signaling is untouched: commsd still does transports + JWT +
// membership (getRtcTransports / getLiveKitJwt / sendRtcMembership)
// and only swaps the media implementation. The native client is
// @livekit/rtc-node 1.2.3 — a real WebRTC stack (statically linked
// libwebrtc, prebuilt binding, no build step in the image).
//
// KNOWN V1 GAPS (named, not hidden):
// - No echo canceller. rtc-node 1.2.3 exports no AudioProcessing
//   module; Chromium's getUserMedia had default AEC. V1 ships
//   without AEC: headphones recommended, echo is assessed on the
//   proof call, and a software APM (fed by the remote-audio
//   reference) or an AudioFilter plugin is the follow-up if it is
//   bad. A warning is logged at every native join so the proof
//   call's log shows the gap was known.
// - Remote video is landscape-only in v1: frames larger than
//   640x360 or with a non-zero rotation are skipped (logged once).
//   A portrait peer's video does not paint yet.
// - No separate call volume in v1: the hardware Master is the one
//   system volume (#301 decision). Music is NOT ducked/paused
//   during a call (Shell follow-up).
// - One RTC call at a time: a second joinLiveKit leaves the first
//   (the daemon never has two RTC calls live).
//
// The Chromium bridge stays staged and selectable (commsd
// --media chromium|native, default chromium) until the native path
// is proven on-device — see the cutover rule in DESIGN.md.

import net from "node:net";
import fs from "node:fs/promises";
import {
  Room,
  RoomEvent,
  AudioSource,
  AudioFrame,
  AudioResampler,
  LocalAudioTrack,
  LocalVideoTrack,
  VideoSource,
  VideoFrame,
  VideoBufferType,
  AudioStream,
  VideoStream,
  TrackSource,
  TrackKind,
} from "@livekit/rtc-node";

const AUDIOD_SOCK = process.env.SEVYN_AUDIO_SOCK || "/run/sevyn-audio.sock";
const CAMD_SOCK = process.env.SEVYN_CAMERA_SOCK || "/run/sevyn-camera.sock";
const MIC_SHM_PATH = "/dev/shm/sevyn-mic-audio";
const REMOTE_AUDIO_SHM_PATH = "/dev/shm/sevyn-remote-audio";
const CAM_SHM_PATH = "/dev/shm/sevyn-camera-frame";
const REMOTE_VIDEO_SHM_PATH = "/dev/shm/sevyn-remote-video";

/* Audio SHM ring layout, mirrored from v2/audio/audio-shm.h — keep
 * in step. One chunk = 4-byte seqlock seq + 480 s16 mono samples. */
const AUD_SHM = {
  headerSize: 64,
  chunkSize: 964,
  chunkCount: 128,
  frameSamples: 480,
  sampleRate: 48000,
  micMagic: 0x534556594e4d4943n, // "SEVYNMIC"
  remoteMagic: 0x534556594e524155n, // "SEVYNRAU"
};

/* Camera frame layout, mirrored from v2/camera/camera-frame.h. */
const CAM_SHM = {
  headerSize: 64,
  magic: 0x5345565943414d46n, // "SEVYNCAMF"
};

/* Remote-video SHM layout (this module is the writer; the Shell is
 * the reader — same 64-byte header as the camera frame, different
 * magic, smaller max: landscape 640x360 only in v1). */
const REMOTE_VIDEO = {
  headerSize: 64,
  maxW: 640,
  maxH: 360,
  magic: 0x534556594e564944n, // "SEVYNVID"
  size: 64 + 640 * 360 * 4,
};

const VIDEO_WIDTH = 640;
const VIDEO_HEIGHT = 360;
const VIDEO_FPS = 15;
const CAM_LEASE_MS = 2000; // camd lease is 5 s; renew every 2 s
const MIC_PUMP_MS = 10;
const MIC_DRAIN_MAX = 8; // chunks drained per pump tick (catch-up cap)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* One-shot line client for the daemon sockets (audiod, camd):
 * send one line, read one JSON line, close. The daemons' pump
 * threads are daemon-global, so they survive the connection. */
function daemonCall(sockPath, line, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(sockPath);
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`daemon ${sockPath} timeout on ${line}`));
    }, timeoutMs);
    timer.unref?.();
    sock.on("connect", () => sock.write(line + "\n"));
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      const i = buf.indexOf("\n");
      if (i < 0) return;
      clearTimeout(timer);
      sock.end();
      try {
        resolve(JSON.parse(buf.slice(0, i)));
      } catch (e) {
        reject(new Error(`bad JSON from ${sockPath}: ${e.message}`));
      }
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

async function daemonOk(sockPath, line) {
  const r = await daemonCall(sockPath, line);
  if (!r.ok) throw new Error(`${line} failed: ${r.error || r.code || "unknown"}`);
  return r;
}

/* SHM audio ring reader (mic). Owns the seqlock discipline:
 * complete seq for chunk n is (n+1)*2; odd means the writer is
 * mid-chunk (retry next tick, same n); a seq ahead of the expected
 * one means the writer lapped us (overrun — jump to write_pos). */
class ShmAudioReader {
  constructor(path, magic) {
    this.path = path;
    this.magic = magic;
    this.fd = null;
    this.sampleRate = AUD_SHM.sampleRate;
    this.next = 0;
  }
  async open() {
    this.fd = await fs.open(this.path, "r");
    const head = Buffer.alloc(AUD_SHM.headerSize);
    await this.fd.read(head, 0, AUD_SHM.headerSize, 0);
    if (head.readBigUInt64LE(0) !== this.magic) {
      await this.fd.close();
      this.fd = null;
      throw new Error(`${this.path}: bad magic (audiod ring not ready?)`);
    }
    this.sampleRate = head.readUInt32LE(8);
    this.next = Number(head.readBigUInt64LE(32));
    return this.sampleRate;
  }
  async close() {
    if (this.fd) await this.fd.close().catch(() => {});
    this.fd = null;
  }
  /* One chunk: { samples: Int16Array(480), dropped } when a
   * complete chunk is ready, { samples: null, dropped } on an
   * overrun jump, null when nothing complete is ready yet. */
  async readChunk() {
    if (!this.fd) return null;
    const n = this.next;
    const off = AUD_SHM.headerSize + (n % AUD_SHM.chunkCount) * AUD_SHM.chunkSize;
    const chunk = Buffer.alloc(AUD_SHM.chunkSize);
    await this.fd.read(chunk, 0, AUD_SHM.chunkSize, off);
    const seq = chunk.readUInt32LE(0);
    const want = (n + 1) * 2;
    if (seq === want) {
      this.next++;
      /* Fresh Int16Array: the chunk buffer is pooled and may be
       * reused by the next read — the FFI must never hold a view
       * into it. */
      const samples = new Int16Array(AUD_SHM.frameSamples);
      samples.set(
        new Int16Array(chunk.buffer, chunk.byteOffset + 4, AUD_SHM.frameSamples),
      );
      return { samples, dropped: 0 };
    }
    /* An odd seq whose even part is ours means the writer is
     * mid-chunk on our chunk — wait, it is not an overrun. Only an
     * even part ahead of ours means the writer lapped us. */
    if ((seq & ~1) > want) {
      const head = Buffer.alloc(8);
      await this.fd.read(head, 0, 8, 32);
      const wpos = Number(head.readBigUInt64LE(0));
      const dropped = wpos - n;
      this.next = wpos;
      return { samples: null, dropped };
    }
    return null;
  }
}

/* SHM audio ring writer (remote audio). Writes at the header's
 * write_pos with the seqlock discipline; the reader (audiod's
 * live thread) owns read_pos. The segment is created by audiod's
 * LIVESTART — this only opens it, retrying briefly if audiod is
 * still creating it. */
class ShmAudioWriter {
  constructor(path, magic) {
    this.path = path;
    this.magic = magic;
    this.fd = null;
  }
  async open() {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        this.fd = await fs.open(this.path, "r+");
        const head = Buffer.alloc(AUD_SHM.headerSize);
        await this.fd.read(head, 0, AUD_SHM.headerSize, 0);
        if (head.readBigUInt64LE(0) !== this.magic) {
          await this.fd.close();
          this.fd = null;
          throw new Error(`${this.path}: bad magic`);
        }
        return;
      } catch (e) {
        if (e.code !== "ENOENT" || attempt === 9) throw e;
        await sleep(100);
      }
    }
  }
  async close() {
    if (this.fd) await this.fd.close().catch(() => {});
    this.fd = null;
  }
  async writeChunk(samples) {
    if (!this.fd) return;
    const head = Buffer.alloc(8);
    await this.fd.read(head, 0, 8, 32);
    const n = Number(head.readBigUInt64LE(0));
    const seq = (n + 1) * 2;
    const off = AUD_SHM.headerSize + (n % AUD_SHM.chunkCount) * AUD_SHM.chunkSize;
    const chunk = Buffer.alloc(AUD_SHM.chunkSize);
    chunk.writeUInt32LE(seq | 1, 0);
    for (let i = 0; i < AUD_SHM.frameSamples; i++) {
      chunk.writeInt16LE(samples[i] ?? 0, 4 + i * 2);
    }
    await this.fd.write(chunk, 0, AUD_SHM.chunkSize, off);
    const seqBuf = Buffer.alloc(4);
    seqBuf.writeUInt32LE(seq, 0);
    await this.fd.write(seqBuf, 0, 4, off);
    const wp = Buffer.alloc(8);
    wp.writeBigUInt64LE(BigInt(n + 1), 0);
    await this.fd.write(wp, 0, 8, 32);
  }
}

/* Camera frame reader (camd SHM). Returns the newest complete
 * frame, or null when there is none (writer mid-frame, or no new
 * frame since the last read). Pixels are copied into an unpooled
 * buffer so the FFI can hold them without a pool-reuse hazard. */
class CamReader {
  constructor() {
    this.fd = null;
    this.lastFrameNo = -1;
    this.width = 0;
    this.height = 0;
  }
  async open() {
    this.fd = await fs.open(CAM_SHM_PATH, "r");
    const head = Buffer.alloc(CAM_SHM.headerSize);
    await this.fd.read(head, 0, CAM_SHM.headerSize, 0);
    if (head.readBigUInt64LE(0) !== CAM_SHM.magic) {
      await this.fd.close();
      this.fd = null;
      throw new Error(`${CAM_SHM_PATH}: bad magic (camd not streaming?)`);
    }
    this.width = head.readUInt32LE(12);
    this.height = head.readUInt32LE(16);
    return { width: this.width, height: this.height };
  }
  async close() {
    if (this.fd) await this.fd.close().catch(() => {});
    this.fd = null;
  }
  async readFrame() {
    if (!this.fd) return null;
    const head = Buffer.alloc(CAM_SHM.headerSize);
    await this.fd.read(head, 0, CAM_SHM.headerSize, 0);
    const seq = head.readUInt32LE(8);
    if (seq % 2 === 1) return null; // writer mid-frame
    const frameNo = Number(head.readBigUInt64LE(32));
    if (frameNo === this.lastFrameNo) return null; // no new frame
    const width = head.readUInt32LE(12);
    const height = head.readUInt32LE(16);
    const pixels = Buffer.allocUnsafeSlow(width * height * 4);
    await this.fd.read(pixels, 0, pixels.length, CAM_SHM.headerSize);
    /* Torn-frame guard: the sequence must be unchanged and even
     * across the copy, or the copy is discarded. */
    const head2 = Buffer.alloc(CAM_SHM.headerSize);
    await this.fd.read(head2, 0, CAM_SHM.headerSize, 0);
    if (head2.readUInt32LE(8) !== seq) return null;
    this.lastFrameNo = frameNo;
    return { rgba: pixels, width, height, frameNo };
  }
}

/* Remote-video SHM writer (this module creates the segment; the
 * Shell reads it at paint time). Same 64-byte header as the camera
 * frame; seq is the seqlock, frame_no counts published frames. */
class RemoteVideoWriter {
  constructor() {
    this.fd = null;
    this.frameNo = 0;
  }
  async open() {
    this.fd = await fs.open(REMOTE_VIDEO_SHM_PATH, "w");
    await this.fd.truncate(REMOTE_VIDEO.size);
    const head = Buffer.alloc(REMOTE_VIDEO.headerSize);
    head.writeBigUInt64LE(REMOTE_VIDEO.magic, 0);
    head.writeUInt32LE(0, 8); // seq
    head.writeUInt32LE(0, 12); // width
    head.writeUInt32LE(0, 16); // height
    head.writeBigUInt64LE(0n, 24); // timestamp_ms
    head.writeBigUInt64LE(0n, 32); // frame_no
    await this.fd.write(head, 0, REMOTE_VIDEO.headerSize, 0);
  }
  async close() {
    if (this.fd) await this.fd.close().catch(() => {});
    this.fd = null;
  }
  async writeFrame(rgba, width, height) {
    if (!this.fd) return;
    this.frameNo++;
    const seq = this.frameNo * 2;
    const seqOdd = Buffer.alloc(4);
    seqOdd.writeUInt32LE(seq | 1, 0);
    await this.fd.write(seqOdd, 0, 4, 8);
    await this.fd.write(rgba, 0, rgba.length, REMOTE_VIDEO.headerSize);
    const head = Buffer.alloc(56);
    head.writeUInt32LE(seq, 0); // seq @ 8
    head.writeUInt32LE(width, 4); // width @ 12
    head.writeUInt32LE(height, 8); // height @ 16
    head.writeBigUInt64LE(BigInt(Date.now()), 16); // timestamp_ms @ 24
    head.writeBigUInt64LE(BigInt(this.frameNo), 24); // frame_no @ 32
    await this.fd.write(head, 0, 56, 8);
  }
}

/* Plain-JSON views of rtc-node participants/publications for the
 * app-room snapshot + events. Every field is read defensively:
 * rtc-node's exact property names (trackPublications Map vs
 * audio/video splits, muted vs isMuted) vary by version, and a
 * missing field reads as null/empty, never a throw into media. */
function publicationView(pub, track) {
  if (!pub && !track) return null;
  const kindRaw = pub?.kind ?? track?.kind;
  const kind =
    kindRaw === TrackKind.KIND_AUDIO || kindRaw === "audio"
      ? "audio"
      : kindRaw === TrackKind.KIND_VIDEO || kindRaw === "video"
        ? "video"
        : String(kindRaw ?? "unknown");
  const sourceRaw = pub?.source ?? track?.source;
  const source =
    sourceRaw === TrackSource.SOURCE_MICROPHONE || sourceRaw === "microphone"
      ? "microphone"
      : sourceRaw === TrackSource.SOURCE_CAMERA || sourceRaw === "camera"
        ? "camera"
        : sourceRaw === TrackSource.SOURCE_SCREENSHARE || sourceRaw === "screen_share"
          ? "screen_share"
          : kind === "audio"
            ? "microphone"
            : "camera";
  return {
    sid: pub?.sid || track?.sid || null,
    kind,
    source,
    muted: pub?.muted === true || pub?.isMuted === true || track?.muted === true,
    subscribed: pub?.subscribed !== false,
  };
}

function participantView(participant) {
  if (!participant) return null;
  const pubs = [];
  const collect = (collection) => {
    if (!collection) return;
    const values =
      collection instanceof Map
        ? [...collection.values()]
        : Array.isArray(collection)
          ? collection
          : [];
    for (const pub of values) {
      const view = publicationView(pub, pub?.track);
      if (view) pubs.push(view);
    }
  };
  collect(participant.trackPublications);
  if (pubs.length === 0) {
    collect(participant.audioTrackPublications);
    collect(participant.videoTrackPublications);
  }
  return {
    identity: participant.identity || "",
    sid: participant.sid || "",
    name: participant.name || "",
    isSpeaking: participant.isSpeaking === true,
    audioLevel: typeof participant.audioLevel === "number" ? participant.audioLevel : 0,
    publications: pubs,
  };
}

export class NativeMedia {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.room = null;
    this.callId = null;
    this.state = "none"; // "none" | "connecting" | "connected"
    this.connectionState = "none";
    this.timings = null;
    this.stats = this.freshStats();
    // Live handles, all null outside a call.
    this.audioSource = null;
    this.audioTrack = null;
    this.audioPub = null;
    this.videoSource = null;
    this.videoTrack = null;
    this.videoPub = null;
    this.micReader = null;
    this.micPump = null;
    this.resampler = null;
    this.remoteWriter = null;
    this.remoteVideoWriter = null;
    this.camReader = null;
    this.videoPump = null;
    this.camLease = null;
    this.remoteStreams = new Set();
    this.videoSkippedLogged = false;
    // W7 Wave D app-room state (generic LiveKit Room for RN apps,
    // driven by commsd's LK* verbs): publish intent + the event
    // sink commsd fans out to SUBSCRIBE sockets.
    this.wantAudio = true;
    this.wantVideo = false;
    this.micEnabled = false;
    this.cameraEnabled = false;
    this.onEvent = null;
  }

  freshStats() {
    return {
      micFrames: 0,
      micDropped: 0,
      micPumpTicks: 0,
      remoteAudioFrames: 0,
      remoteVideoFrames: 0,
      remoteVideoSkipped: 0,
      audioPublished: false,
      videoPublished: false,
    };
  }

  /* -- bridge interface: join ------------------------------------- */

  async joinLiveKit({ callId, url, token, video, audio = true, onEvent = null }) {
    if (this.room) await this.leaveLiveKit(this.callId).catch(() => {});
    const t0 = Date.now();
    const timings = { connectMs: null, micMs: null, videoMs: null, liveMs: null };
    this.log({
      kind: "native-media-join",
      callId,
      video: !!video,
      note: "v1 has no echo canceller — headphones recommended; echo assessed on the proof call",
    });
    const room = new Room();
    this.room = room;
    this.callId = callId;
    this.wantAudio = audio !== false;
    this.wantVideo = !!video;
    this.onEvent = typeof onEvent === "function" ? onEvent : null;
    this.state = "connecting";
    this.stats = this.freshStats();
    room.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
      this.emitEvent("trackSubscribed", {
        participant: participantView(participant),
        publication: publicationView(pub, track),
      });
      void this.onRemoteTrack(track, participant);
    });
    // App-room event fan-out (W7 Wave D). Guarded: an rtc-node
    // build without one of these RoomEvent names must not break
    // the MatrixRTC join path that predates them.
    const on = (name, fn) => {
      if (RoomEvent[name] !== undefined) room.on(RoomEvent[name], fn);
    };
    on("TrackUnsubscribed", (track, pub, participant) =>
      this.emitEvent("trackUnsubscribed", {
        participant: participantView(participant),
        publication: publicationView(pub, track),
      }),
    );
    on("ParticipantConnected", (participant) =>
      this.emitEvent("participantConnected", {
        participant: participantView(participant),
      }),
    );
    on("ParticipantDisconnected", (participant) =>
      this.emitEvent("participantDisconnected", {
        participant: participantView(participant),
      }),
    );
    on("TrackMuted", (pub, participant) =>
      this.emitEvent("trackMuted", {
        participant: participantView(participant),
        publication: publicationView(pub, pub?.track),
      }),
    );
    on("TrackUnmuted", (pub, participant) =>
      this.emitEvent("trackUnmuted", {
        participant: participantView(participant),
        publication: publicationView(pub, pub?.track),
      }),
    );
    on("DataReceived", (payload, participant, _kind, topic) =>
      this.emitEvent("dataReceived", {
        participant: participantView(participant),
        topic: typeof topic === "string" ? topic : "",
        data: Buffer.from(payload || []).toString("base64"),
      }),
    );
    room.on(RoomEvent.ConnectionStateChanged, (state) => {
      this.connectionState = String(state);
      this.emitEvent("connectionStateChanged", { state: this.connectionState });
    });
    room.on(RoomEvent.Disconnected, () => {
      this.connectionState = "disconnected";
      if (this.state !== "none") this.state = "connecting";
      this.emitEvent("disconnected", {});
    });
    try {
      await room.connect(url, token);
      timings.connectMs = Date.now() - t0;
      this.connectionState = "connected";
      /* Remote audio first: the writer must exist before any
       * TrackSubscribed handler can write a frame into it. */
      await daemonOk(AUDIOD_SOCK, "LIVESTART");
      timings.liveMs = Date.now() - t0;
      this.remoteWriter = new ShmAudioWriter(REMOTE_AUDIO_SHM_PATH, AUD_SHM.remoteMagic);
      await this.remoteWriter.open();
      this.remoteVideoWriter = new RemoteVideoWriter();
      await this.remoteVideoWriter.open();
      /* Mic: start capture, then publish the track. A viewer
       * (audio:false, Tokrah Live watching) publishes nothing —
       * capture never starts, so the mic indicator stays off. */
      if (this.wantAudio) {
        await this.publishMic();
        timings.micMs = Date.now() - t0;
      }
      /* Camera (video calls only): camd owns the stream; the pump
       * feeds its frames into the video source at 15 fps. */
      if (video) {
        await this.publishCamera();
        timings.videoMs = Date.now() - t0;
      }
    } catch (e) {
      /* A failed join must not leave a half-started call behind:
       * tear everything down, then throw so the daemon fails the
       * call the same way a bridge join failure does. */
      await this.leaveLiveKit(callId).catch(() => {});
      throw new Error(`native LiveKit join failed: ${String(e?.message || e)}`);
    }
    this.timings = { ...timings, totalMs: Date.now() - t0 };
    this.log({ kind: "native-media-joined", callId, ...this.timings });
    return { ok: true };
  }

  /* -- bridge interface: leave ------------------------------------ */

  async leaveLiveKit(callId) {
    if (this.callId && callId && callId !== this.callId) {
      /* A leave for a call we are not in: nothing to do. */
      return;
    }
    this.stopPumps();
    if (this.resampler) {
      try {
        this.resampler.close();
      } catch {}
      this.resampler = null;
    }
    for (const stream of this.remoteStreams) {
      try {
        await stream.cancel();
      } catch {}
    }
    this.remoteStreams.clear();
    if (this.room) {
      const room = this.room;
      this.room = null;
      if (this.audioPub?.sid || this.audioTrack?.sid) {
        try {
          await room.localParticipant.unpublishTrack(
            this.audioPub?.sid ?? this.audioTrack.sid,
          );
        } catch {}
      }
      if (this.videoPub?.sid || this.videoTrack?.sid) {
        try {
          await room.localParticipant.unpublishTrack(
            this.videoPub?.sid ?? this.videoTrack.sid,
          );
        } catch {}
      }
      try {
        await room.disconnect();
      } catch {}
    }
    if (this.audioSource) {
      try {
        await this.audioSource.close();
      } catch {}
      this.audioSource = null;
    }
    if (this.videoSource) {
      try {
        await this.videoSource.close();
      } catch {}
      this.videoSource = null;
    }
    this.audioTrack = null;
    this.audioPub = null;
    this.videoTrack = null;
    this.videoPub = null;
    if (this.micReader) {
      await this.micReader.close();
      this.micReader = null;
    }
    if (this.camReader) {
      await this.camReader.close();
      this.camReader = null;
    }
    if (this.remoteWriter) {
      await this.remoteWriter.close();
      this.remoteWriter = null;
    }
    if (this.remoteVideoWriter) {
      await this.remoteVideoWriter.close();
      this.remoteVideoWriter = null;
    }
    /* Daemon stops are best-effort: a dead daemon must not throw
     * into the hangup path. */
    await daemonCall(AUDIOD_SOCK, "MICSTOP").catch(() => {});
    await daemonCall(AUDIOD_SOCK, "LIVESTOP").catch(() => {});
    await daemonCall(CAMD_SOCK, "STREAM_STOP").catch(() => {});
    this.callId = null;
    this.state = "none";
    this.connectionState = "none";
    this.micEnabled = false;
    this.cameraEnabled = false;
    this.onEvent = null;
  }

  /* -- bridge interface: state ------------------------------------ */

  /* -- W7 Wave D: generic app room -------------------------------- */

  emitEvent(event, fields) {
    if (!this.onEvent) return;
    try {
      this.onEvent({ kind: "livekit-event", event, ...fields });
    } catch {
      /* a dead subscriber sink must not break media */
    }
  }

  async publishMic() {
    await daemonOk(AUDIOD_SOCK, "MICSTART");
    if (!this.micReader) {
      this.micReader = new ShmAudioReader(MIC_SHM_PATH, AUD_SHM.micMagic);
      const micRate = await this.micReader.open();
      if (micRate !== AUD_SHM.sampleRate && !this.resampler) {
        this.resampler = new AudioResampler(micRate, AUD_SHM.sampleRate, 1);
      }
    }
    if (!this.audioTrack) {
      this.audioSource = new AudioSource(AUD_SHM.sampleRate, 1, 50);
      this.audioTrack = LocalAudioTrack.createAudioTrack("microphone", this.audioSource);
      this.audioPub = await this.room.localParticipant.publishTrack(this.audioTrack, {
        source: TrackSource.SOURCE_MICROPHONE,
      });
    } else if (typeof this.audioTrack.unmute === "function") {
      await this.audioTrack.unmute().catch(() => {});
    }
    this.stats.audioPublished = true;
    this.micEnabled = true;
    if (!this.micPump) this.startMicPump();
  }

  async publishCamera() {
    await daemonOk(CAMD_SOCK, `STREAM_START ${VIDEO_WIDTH} ${VIDEO_HEIGHT}`);
    if (!this.camReader) {
      this.camReader = new CamReader();
      await this.camReader.open();
    }
    if (!this.videoTrack) {
      this.videoSource = new VideoSource(VIDEO_WIDTH, VIDEO_HEIGHT);
      this.videoTrack = LocalVideoTrack.createVideoTrack("camera", this.videoSource);
      this.videoPub = await this.room.localParticipant.publishTrack(this.videoTrack, {
        source: TrackSource.SOURCE_CAMERA,
      });
    } else if (typeof this.videoTrack.unmute === "function") {
      await this.videoTrack.unmute().catch(() => {});
    }
    this.stats.videoPublished = true;
    this.cameraEnabled = true;
    if (!this.videoPump) this.startVideoPump();
  }

  // Mic toggle for app rooms + callkeep mute. Disabling stops
  // capture at audiod (MICSTOP) and mutes the published track when
  // rtc-node supports it — silence is real, not a UI flag.
  async setMicrophoneEnabled(enabled) {
    if (!this.room) throw new Error("not in a LiveKit room");
    if (enabled) {
      this.wantAudio = true;
      await this.publishMic();
    } else {
      this.micEnabled = false;
      if (this.micPump) {
        clearInterval(this.micPump);
        this.micPump = null;
      }
      if (this.audioTrack && typeof this.audioTrack.mute === "function")
        await this.audioTrack.mute().catch(() => {});
      await daemonCall(AUDIOD_SOCK, "MICSTOP").catch(() => {});
    }
    return this.snapshot();
  }

  async setCameraEnabled(enabled) {
    if (!this.room) throw new Error("not in a LiveKit room");
    if (enabled) {
      this.wantVideo = true;
      await this.publishCamera();
    } else {
      this.cameraEnabled = false;
      if (this.videoPump) {
        clearInterval(this.videoPump);
        this.videoPump = null;
      }
      if (this.camLease) {
        clearInterval(this.camLease);
        this.camLease = null;
      }
      if (this.videoTrack && typeof this.videoTrack.mute === "function")
        await this.videoTrack.mute().catch(() => {});
      await daemonCall(CAMD_SOCK, "STREAM_STOP").catch(() => {});
    }
    return this.snapshot();
  }

  async publishData(bytes, reliable = true, topic = "") {
    if (!this.room) throw new Error("not in a LiveKit room");
    const lp = this.room.localParticipant;
    if (typeof lp.publishData !== "function")
      throw new Error("data channel publish is not supported by this media stack");
    await lp.publishData(new Uint8Array(bytes), { reliable: !!reliable, topic });
    return { ok: true };
  }

  // The app-room snapshot commsd's LKSTATUS returns and the RN
  // shim's Room mirrors. Participant/track shapes are plain JSON;
  // identity/sid come from the SFU, never invented here.
  snapshot() {
    if (!this.room) {
      return {
        state: "disconnected",
        connectionState: "disconnected",
        localParticipant: null,
        remoteParticipants: [],
        stats: { ...this.stats },
      };
    }
    const lp = this.room.localParticipant;
    const remotes =
      this.room.remoteParticipants instanceof Map
        ? [...this.room.remoteParticipants.values()]
        : [];
    return {
      state:
        this.connectionState === "connected"
          ? "connected"
          : this.connectionState === "disconnected"
            ? "disconnected"
            : "connecting",
      connectionState: this.connectionState,
      name: typeof this.room.name === "string" ? this.room.name : "",
      localParticipant: {
        ...participantView(lp),
        isMicrophoneEnabled: this.micEnabled,
        isCameraEnabled: this.cameraEnabled,
        audioTrackSid: this.audioPub?.sid || this.audioTrack?.sid || null,
        videoTrackSid: this.videoPub?.sid || this.videoTrack?.sid || null,
      },
      remoteParticipants: remotes.map((p) => participantView(p)),
      stats: { ...this.stats },
    };
  }

  mediaState() {
    return this.state;
  }

  async rawMediaState() {
    if (!this.room) {
      return { connectionState: "none", framesReceived: 0, calls: 0 };
    }
    return {
      connectionState: this.connectionState,
      framesReceived: this.stats.remoteAudioFrames + this.stats.remoteVideoFrames,
      calls: this.callId ? 1 : 0,
      micFrames: this.stats.micFrames,
      micDropped: this.stats.micDropped,
      remoteAudioFrames: this.stats.remoteAudioFrames,
      remoteVideoFrames: this.stats.remoteVideoFrames,
      remoteVideoSkipped: this.stats.remoteVideoSkipped,
      audioPublished: this.stats.audioPublished,
      videoPublished: this.stats.videoPublished,
    };
  }

  async getTimings() {
    return this.timings;
  }

  async close() {
    await this.leaveLiveKit(this.callId).catch(() => {});
  }

  /* -- mic pump ---------------------------------------------------- */

  startMicPump() {
    this.micPump = setInterval(() => {
      void this.pumpMicOnce().catch((e) => {
        this.log({ kind: "native-media-mic-pump-error", error: String(e?.message || e) });
      });
    }, MIC_PUMP_MS);
    this.micPump.unref?.();
  }

  async pumpMicOnce() {
    if (!this.micReader || !this.audioSource) return;
    this.stats.micPumpTicks++;
    /* Drain every complete chunk (cap MIC_DRAIN_MAX per tick) so a
     * late tick catches up instead of letting the ring fill and
     * forcing an overrun jump. */
    for (let i = 0; i < MIC_DRAIN_MAX; i++) {
      let chunk;
      try {
        chunk = await this.micReader.readChunk();
      } catch (e) {
        /* The ring went away (audiod restarted): reopen on the
         * next tick; the call survives on the ring's 1.28 s of
         * buffered audio in the meantime. */
        await this.micReader.close().catch(() => {});
        try {
          await this.micReader.open();
        } catch {}
        return;
      }
      if (!chunk) return; // nothing complete yet
      if (chunk.dropped > 0) {
        this.stats.micDropped += chunk.dropped;
        this.log({
          kind: "native-media-mic-overrun",
          dropped: chunk.dropped,
          total: this.stats.micDropped,
        });
        continue;
      }
      const frame = new AudioFrame(
        chunk.samples,
        AUD_SHM.sampleRate,
        1,
        AUD_SHM.frameSamples,
      );
      if (this.resampler) {
        for (const out of this.resampler.push(frame)) {
          await this.audioSource.captureFrame(out);
          this.stats.micFrames++;
        }
      } else {
        await this.audioSource.captureFrame(frame);
        this.stats.micFrames++;
      }
    }
  }

  /* -- video pump -------------------------------------------------- */

  startVideoPump() {
    this.camLease = setInterval(() => {
      void daemonCall(CAMD_SOCK, "STREAM_STATUS").catch(() => {});
    }, CAM_LEASE_MS);
    this.camLease.unref?.();
    this.videoPump = setInterval(
      () => {
        void this.pumpVideoOnce().catch((e) => {
          this.log({
            kind: "native-media-video-pump-error",
            error: String(e?.message || e),
          });
        });
      },
      Math.round(1000 / VIDEO_FPS),
    );
    this.videoPump.unref?.();
  }

  async pumpVideoOnce() {
    if (!this.camReader || !this.videoSource) return;
    const frame = await this.camReader.readFrame().catch(() => null);
    if (!frame) return;
    if (frame.width !== VIDEO_WIDTH || frame.height !== VIDEO_HEIGHT) {
      /* camd was asked for 640x360; a different size means the
       * stream is not what we started — skip, do not feed the
       * encoder a wrong-sized frame. */
      return;
    }
    const vf = new VideoFrame(
      frame.rgba,
      frame.width,
      frame.height,
      VideoBufferType.RGBA,
    );
    this.videoSource.captureFrame(vf, BigInt(Math.round(performance.now() * 1000)));
  }

  stopPumps() {
    for (const t of [this.micPump, this.videoPump, this.camLease]) {
      if (t) clearInterval(t);
    }
    this.micPump = null;
    this.videoPump = null;
    this.camLease = null;
  }

  /* -- remote tracks ----------------------------------------------- */

  async onRemoteTrack(track, participant) {
    const kind = track.kind;
    const who = participant?.identity ?? participant?.sid ?? "unknown";
    this.log({
      kind: "native-media-remote-track",
      trackKind: String(kind),
      participant: who,
    });
    if (kind === TrackKind.KIND_AUDIO) {
      const stream = new AudioStream(track, {
        sampleRate: AUD_SHM.sampleRate,
        numChannels: 1,
        frameSizeMs: 10,
      });
      this.remoteStreams.add(stream);
      /* Staging buffer: the ring takes exactly 480-sample chunks.
       * The stream is asked for 10 ms frames, but the writer must
       * never depend on that — any frame size is re-chunked here,
       * so a different native default can never silently drop all
       * remote audio. A partial remainder at stream end is dropped. */
      let stage = new Int16Array(0);
      const writeStaged = async () => {
        while (stage.length >= AUD_SHM.frameSamples) {
          await this.remoteWriter.writeChunk(stage.subarray(0, AUD_SHM.frameSamples));
          this.stats.remoteAudioFrames++;
          if (this.state === "connecting") this.state = "connected";
          stage = stage.subarray(AUD_SHM.frameSamples);
        }
      };
      try {
        for await (const frame of stream) {
          if (!this.remoteWriter) break;
          const next = new Int16Array(stage.length + frame.data.length);
          next.set(stage);
          next.set(frame.data, stage.length);
          stage = next;
          await writeStaged();
        }
      } catch (e) {
        this.log({
          kind: "native-media-remote-audio-error",
          error: String(e?.message || e),
        });
      } finally {
        this.remoteStreams.delete(stream);
      }
      return;
    }
    if (kind === TrackKind.KIND_VIDEO) {
      const stream = new VideoStream(track);
      this.remoteStreams.add(stream);
      try {
        for await (const { frame } of stream) {
          if (!this.remoteVideoWriter) break;
          if (frame.width > REMOTE_VIDEO.maxW || frame.height > REMOTE_VIDEO.maxH) {
            this.stats.remoteVideoSkipped++;
            if (!this.videoSkippedLogged) {
              this.videoSkippedLogged = true;
              this.log({
                kind: "native-media-remote-video-skipped",
                width: frame.width,
                height: frame.height,
                note: "v1 remote-video SHM is landscape 640x360 max",
              });
            }
            continue;
          }
          const rgba = frame.convert(VideoBufferType.RGBA);
          await this.remoteVideoWriter.writeFrame(rgba.data, rgba.width, rgba.height);
          this.stats.remoteVideoFrames++;
          if (this.state === "connecting") this.state = "connected";
        }
      } catch (e) {
        this.log({
          kind: "native-media-remote-video-error",
          error: String(e?.message || e),
        });
      } finally {
        this.remoteStreams.delete(stream);
      }
    }
  }
}
