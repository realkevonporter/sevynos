"use strict";
// SevynOS W7 Wave D — the WebRTC surface for RN apps.
//
// Where the media actually runs (no fake success):
//   * LiveKit rooms: commsd's native stack (@livekit/rtc-node +
//     audiod mic/remote-audio + camd camera) via the LK* verbs —
//     see stub-livekit.js, which builds Room/LiveKitRoom on the
//     exec helper below.
//   * Raw RTCPeerConnection (Tokrah 1:1): the Chromium bridge
//     page commsd already owns for legacy m.call.* — the only
//     raw PeerConnection on the box — via the PC* verbs. SDP and
//     ICE candidates travel base64 over `sevyn comms pc ...`.
//     With no Chromium bridge the verbs fail and createOffer /
//     createAnswer reject with that reason; nothing here invents
//     an SDP or a connected state.
//   * getUserMedia: video is camd's real preview stream
//     (SevynCamera.streamStart, painted through camera:live);
//     audio verifies audiod is present. Capture for publishing
//     happens in commsd (MICSTART / bridge getUserMedia) when a
//     room/call joins — the JS track is the control surface
//     (enabled/stop/settings), not a PCM source. There is no
//     JS-side DTLS/SRTP stack in Hermes and this file does not
//     pretend otherwise.
//
// Exec bridge quoting: Sevyn.exec splits on whitespace and
// strips only double quotes, so every argument built here is
// whitespace-free by construction (validated tokens, base64).
// Never POSIX single quotes.
const { SevynCamera } = require("../../rn/renderer/sevyn-camera.js");
const { SevynAudio } = require("../../rn/renderer/sevyn-audio.js");

// ---- exec helper ---------------------------------------------------

function execCli(command) {
  const host = globalThis.Sevyn;
  const run =
    host && typeof host.execAsync === "function"
      ? host.execAsync
      : host && typeof host.exec === "function"
        ? host.exec
        : null;
  if (!run)
    return Promise.reject(
      new Error("SevynOS host exec bridge is unavailable in this runtime."),
    );
  return Promise.resolve(run(command)).then((raw) => {
    const text = String(raw == null ? "" : raw);
    const nl = text.indexOf("\n");
    if (nl < 0) throw new Error("sevyn CLI failed: " + text.slice(0, 160));
    const code = parseInt(text.slice(0, nl), 10);
    const out = text.slice(nl + 1).trim();
    let parsed = null;
    try {
      parsed = JSON.parse(out);
    } catch {
      /* non-JSON output stays text */
    }
    if (code !== 0 || (parsed && parsed.ok === false)) {
      const reason =
        parsed && typeof parsed.error === "string" && parsed.error
          ? parsed.error
          : out.slice(0, 200) || "exit " + code;
      throw new Error(reason);
    }
    return parsed === null ? out : parsed;
  });
}

// ---- base64 (Hermes has no btoa/atob guarantee) ---------------------

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function b64EncodeUtf8(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < text.length) {
      const c2 = text.charCodeAt(++i);
      c = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
      bytes.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
    } else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out +=
      B64[a >> 2] +
      B64[((a & 3) << 4) | (b >> 4)] +
      (i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)] : "=") +
      (i + 2 < bytes.length ? B64[c & 63] : "=");
  }
  return out;
}
function b64DecodeUtf8(b64) {
  const clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const bytes = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64.indexOf(clean[i]);
    const b = B64.indexOf(clean[i + 1] || "A");
    const c = clean[i + 2] === "=" ? -1 : B64.indexOf(clean[i + 2] || "A");
    const d = clean[i + 3] === "=" ? -1 : B64.indexOf(clean[i + 3] || "A");
    bytes.push((a << 2) | (b >> 4));
    if (c >= 0) bytes.push(((b & 15) << 4) | (c >> 2));
    if (d >= 0) bytes.push(((c & 3) << 6) | d);
  }
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i++];
    if (a < 0x80) out += String.fromCharCode(a);
    else if (a < 0xe0) out += String.fromCharCode(((a & 31) << 6) | (bytes[i++] & 63));
    else if (a < 0xf0)
      out += String.fromCharCode(
        ((a & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63),
      );
    else {
      const cp =
        ((a & 7) << 18) |
        ((bytes[i++] & 63) << 12) |
        ((bytes[i++] & 63) << 6) |
        (bytes[i++] & 63);
      const v = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 1023));
    }
  }
  return out;
}
function b64EncodeBytes(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out +=
      B64[a >> 2] +
      B64[((a & 3) << 4) | (b >> 4)] +
      (i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)] : "=") +
      (i + 2 < bytes.length ? B64[c & 63] : "=");
  }
  return out;
}

// ---- MediaStream / tracks -------------------------------------------

let trackCounter = 0;
function MediaStreamTrack(kind, label, settings, onStop) {
  this.id = "sevyn-track-" + ++trackCounter;
  this.kind = kind;
  this.label = label || "";
  this.enabled = true;
  this.muted = false;
  this.readyState = "live";
  this._settings = settings || {};
  this._onStop = typeof onStop === "function" ? onStop : null;
  this.onended = null;
  this.onmute = null;
  this.onunmute = null;
}
MediaStreamTrack.prototype.stop = function () {
  if (this.readyState === "ended") return;
  this.readyState = "ended";
  if (this._onStop) {
    const stop = this._onStop;
    this._onStop = null;
    try {
      stop();
    } catch {
      /* stopping must never throw into app teardown */
    }
  }
  if (typeof this.onended === "function") this.onended();
};
MediaStreamTrack.prototype.getSettings = function () {
  return { ...this._settings };
};
MediaStreamTrack.prototype.getConstraints = function () {
  return {};
};
MediaStreamTrack.prototype.getCapabilities = function () {
  return {};
};
MediaStreamTrack.prototype.applyConstraints = function () {
  // camd v1 is one camera at fixed preview sizes; a facingMode
  // swap is a new getUserMedia + replaceTrack (Tokrah already
  // does exactly that). Resolve without pretending a re-pick.
  return Promise.resolve();
};
MediaStreamTrack.prototype.clone = function () {
  const copy = new MediaStreamTrack(this.kind, this.label, this._settings);
  copy.enabled = this.enabled;
  return copy;
};
MediaStreamTrack.prototype._switchCamera = function () {
  return Promise.resolve();
};

let streamCounter = 0;
function MediaStream(tracks) {
  this.id = "sevyn-stream-" + ++streamCounter;
  this._tracks = Array.isArray(tracks) ? tracks.slice() : [];
  this.active = true;
}
MediaStream.prototype.getTracks = function () {
  return this._tracks.slice();
};
MediaStream.prototype.getAudioTracks = function () {
  return this._tracks.filter((t) => t.kind === "audio");
};
MediaStream.prototype.getVideoTracks = function () {
  return this._tracks.filter((t) => t.kind === "video");
};
MediaStream.prototype.addTrack = function (track) {
  if (track && !this._tracks.includes(track)) this._tracks.push(track);
};
MediaStream.prototype.removeTrack = function (track) {
  this._tracks = this._tracks.filter((t) => t !== track);
};
MediaStream.prototype.getTrackById = function (id) {
  return this._tracks.find((t) => t.id === id) || null;
};
MediaStream.prototype.clone = function () {
  return new MediaStream(this._tracks.map((t) => t.clone()));
};
MediaStream.prototype.toURL = function () {
  // react-native-webrtc's stream URL for RTCView: encode which
  // surface paints it. Local camera preview is camera:live;
  // a remote stream is the commsd remote-video segment.
  return this._remote ? "video:remote" : "camera:live";
};

function constraintSize(video) {
  const pick = (value, fallback) => {
    if (typeof value === "number" && value > 0) return value;
    if (value && typeof value === "object") {
      for (const key of ["exact", "ideal", "max"]) {
        if (typeof value[key] === "number" && value[key] > 0) return value[key];
      }
    }
    return fallback;
  };
  const even = (n, max) => Math.max(16, Math.min(max, Math.round(n / 2) * 2));
  return {
    width: even(pick(video && video.width, 640), 1280),
    height: even(pick(video && video.height, 360), 720),
  };
}

const mediaDevices = {
  getUserMedia(constraints) {
    const wantAudio = !!(constraints && constraints.audio);
    const wantVideo = !!(constraints && constraints.video);
    if (!wantAudio && !wantVideo)
      return Promise.reject(
        new Error("getUserMedia requires audio and/or video constraints."),
      );
    const tracks = [];
    let chain = Promise.resolve();
    if (wantAudio) {
      chain = chain.then(() =>
        SevynAudio.status().then(
          (status) => {
            if (status && status.available === false)
              throw new Error("Microphone is unavailable (audiod reports no device).");
            tracks.push(
              new MediaStreamTrack("audio", "SevynOS Microphone", {
                sampleRate: 48000,
                channelCount: 1,
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
              }),
            );
          },
          (err) => {
            throw new Error(
              "Microphone is unavailable: " +
                (err && err.message ? err.message : String(err)),
            );
          },
        ),
      );
    }
    if (wantVideo) {
      const size = constraintSize(constraints.video);
      chain = chain.then(() =>
        SevynCamera.streamStart(size).then((stream) => {
          if (!stream || stream.available === false || stream.streaming !== true) {
            const err = new Error("Camera is unavailable on this device.");
            err.name = "NotFoundError";
            throw err;
          }
          // camd lease: status poll is the heartbeat (5 s lease).
          const lease = setInterval(() => {
            SevynCamera.streamStatus().catch(() => {});
          }, 2000);
          if (lease && typeof lease.unref === "function") lease.unref();
          tracks.push(
            new MediaStreamTrack(
              "video",
              "SevynOS Camera",
              {
                width: stream.width || size.width,
                height: stream.height || size.height,
                frameRate: stream.fps || 30,
                facingMode: "user",
              },
              () => {
                clearInterval(lease);
                SevynCamera.streamStop().catch(() => {});
              },
            ),
          );
        }),
      );
    }
    return chain.then(
      () => new MediaStream(tracks),
      (err) => {
        for (const track of tracks) track.stop();
        throw err;
      },
    );
  },
  enumerateDevices() {
    const devices = [
      {
        deviceId: "sevyn-mic",
        kind: "audioinput",
        label: "SevynOS Microphone",
        groupId: "sevyn-audio",
      },
      {
        deviceId: "sevyn-speaker",
        kind: "audiooutput",
        label: "System Audio Output",
        groupId: "sevyn-audio",
      },
    ];
    return SevynCamera.list()
      .then((cameras) => {
        const list = Array.isArray(cameras) && cameras.length ? cameras : [null];
        for (const camera of list) {
          devices.push({
            deviceId:
              camera && typeof camera.id === "string" ? camera.id : "sevyn-camera",
            kind: "videoinput",
            label:
              camera && typeof camera.name === "string" ? camera.name : "SevynOS Camera",
            groupId: "sevyn-camera",
          });
        }
        return devices;
      })
      .catch(() => devices);
  },
  getSupportedConstraints() {
    return {
      width: true,
      height: true,
      frameRate: true,
      facingMode: true,
      deviceId: true,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };
  },
  addEventListener() {},
  removeEventListener() {},
};

// ---- RTCSessionDescription / RTCIceCandidate -------------------------

function RTCSessionDescription(init) {
  this.type = init && init.type ? init.type : "";
  this.sdp = init && init.sdp ? init.sdp : "";
}
RTCSessionDescription.prototype.toJSON = function () {
  return { type: this.type, sdp: this.sdp };
};

function RTCIceCandidate(init) {
  this.candidate = (init && init.candidate) || "";
  this.sdpMid = init && init.sdpMid !== undefined ? init.sdpMid : null;
  this.sdpMLineIndex =
    init && init.sdpMLineIndex !== undefined ? init.sdpMLineIndex : null;
  this.usernameFragment = (init && init.usernameFragment) || null;
}
RTCIceCandidate.prototype.toJSON = function () {
  return {
    candidate: this.candidate,
    sdpMid: this.sdpMid,
    sdpMLineIndex: this.sdpMLineIndex,
    usernameFragment: this.usernameFragment,
  };
};

// ---- RTCPeerConnection over commsd PC* verbs --------------------------

let pcCounter = 0;
function RTCPeerConnection(config) {
  this._id = "pc" + ++pcCounter + "x" + Date.now().toString(36);
  this._config = config || {};
  this._senders = [];
  this._closed = false;
  this._pollTimer = null;
  this._remoteTrackFired = false;
  this.localDescription = null;
  this.remoteDescription = null;
  this.signalingState = "stable";
  this.connectionState = "new";
  this.iceConnectionState = "new";
  this.iceGatheringState = "new";
  this.onicecandidate = null;
  this.ontrack = null;
  this.onconnectionstatechange = null;
  this.oniceconnectionstatechange = null;
  this.onsignalingstatechange = null;
  this.onnegotiationneeded = null;
  this.ondatachannel = null;
}

RTCPeerConnection.prototype._setConnectionState = function (state) {
  if (this.connectionState === state) return;
  this.connectionState = state;
  this.iceConnectionState =
    state === "connected"
      ? "connected"
      : state === "failed"
        ? "failed"
        : state === "closed"
          ? "closed"
          : state === "disconnected"
            ? "disconnected"
            : "checking";
  if (typeof this.onconnectionstatechange === "function")
    this.onconnectionstatechange({ type: "connectionstatechange" });
  if (typeof this.oniceconnectionstatechange === "function")
    this.oniceconnectionstatechange({ type: "iceconnectionstatechange" });
};

RTCPeerConnection.prototype._startPolling = function () {
  if (this._pollTimer !== null || this._closed) return;
  this.iceGatheringState = "gathering";
  const poll = () => {
    if (this._closed) return;
    execCli("sevyn comms pc candidates " + this._id)
      .then((reply) => {
        const candidates =
          reply && Array.isArray(reply.candidates) ? reply.candidates : [];
        for (const candidate of candidates) {
          if (typeof this.onicecandidate === "function")
            this.onicecandidate({
              type: "icecandidate",
              candidate: new RTCIceCandidate(candidate),
            });
        }
      })
      .catch(() => {});
    execCli("sevyn comms pc state " + this._id)
      .then((reply) => {
        if (this._closed || !reply) return;
        const state = reply.connectionState || "new";
        if (state === "connected") {
          this.iceGatheringState = "complete";
          this._setConnectionState("connected");
          if (!this._remoteTrackFired) {
            this._remoteTrackFired = true;
            const remote = new MediaStream([
              new MediaStreamTrack("audio", "Remote Audio", {}),
              new MediaStreamTrack("video", "Remote Video", {}),
            ]);
            remote._remote = true;
            if (typeof this.ontrack === "function") {
              for (const track of remote.getTracks())
                this.ontrack({ type: "track", track, streams: [remote] });
            }
          }
        } else if (state === "failed" || state === "disconnected") {
          this._setConnectionState(state);
        } else if (state !== "new") {
          this._setConnectionState("connecting");
        }
      })
      .catch(() => {});
  };
  poll();
  this._pollTimer = setInterval(poll, 1000);
  if (this._pollTimer && typeof this._pollTimer.unref === "function")
    this._pollTimer.unref();
};

RTCPeerConnection.prototype.addTrack = function (track, stream) {
  const sender = {
    track,
    _stream: stream || null,
    replaceTrack: (next) => {
      // The bridge page owns capture; swapping the JS track
      // updates the local preview/control surface. A capture
      // device switch inside the bridge is not exposed yet —
      // documented, not faked as a renegotiation.
      sender.track = next;
      return Promise.resolve();
    },
    getParameters: () => ({ encodings: [{}] }),
    setParameters: () => Promise.resolve(),
  };
  this._senders.push(sender);
  return sender;
};
RTCPeerConnection.prototype.removeTrack = function (sender) {
  this._senders = this._senders.filter((s) => s !== sender);
};
RTCPeerConnection.prototype.getSenders = function () {
  return this._senders.slice();
};
RTCPeerConnection.prototype.getReceivers = function () {
  return [];
};
RTCPeerConnection.prototype.getTransceivers = function () {
  return this._senders.map((sender) => ({
    sender,
    receiver: { track: null },
    direction: "sendrecv",
    currentDirection: "sendrecv",
  }));
};
RTCPeerConnection.prototype.addTransceiver = function (kind) {
  const track = new MediaStreamTrack(
    typeof kind === "string" ? kind : kind && kind.kind ? kind.kind : "audio",
    "",
    {},
  );
  const sender = this.addTrack(track);
  return { sender, receiver: { track: null }, direction: "sendrecv" };
};

RTCPeerConnection.prototype.createOffer = function () {
  if (this._closed) return Promise.reject(new Error("PeerConnection is closed."));
  const video = this._senders.some((s) => s.track && s.track.kind === "video");
  const iceServers = this._config.iceServers || [];
  const command =
    "sevyn comms pc offer " +
    this._id +
    (video ? " --video" : " --audio") +
    " " +
    b64EncodeUtf8(JSON.stringify(iceServers));
  return execCli(command).then((reply) => {
    const offer = new RTCSessionDescription({
      type: "offer",
      sdp: b64DecodeUtf8(reply && reply.sdp),
    });
    if (!offer.sdp.includes("v=0"))
      throw new Error("Media engine returned no SDP offer.");
    this._pendingLocal = offer;
    return offer;
  });
};

RTCPeerConnection.prototype.createAnswer = function () {
  if (this._closed) return Promise.reject(new Error("PeerConnection is closed."));
  if (!this.remoteDescription || this.remoteDescription.type !== "offer")
    return Promise.reject(
      new Error("createAnswer requires a remote offer (setRemoteDescription first)."),
    );
  const command =
    "sevyn comms pc answer " + this._id + " " + b64EncodeUtf8(this.remoteDescription.sdp);
  return execCli(command).then((reply) => {
    const answer = new RTCSessionDescription({
      type: "answer",
      sdp: b64DecodeUtf8(reply && reply.sdp),
    });
    if (!answer.sdp.includes("v=0"))
      throw new Error("Media engine returned no SDP answer.");
    this._pendingLocal = answer;
    return answer;
  });
};

RTCPeerConnection.prototype.setLocalDescription = function (description) {
  if (this._closed) return Promise.reject(new Error("PeerConnection is closed."));
  const desc = description || this._pendingLocal;
  if (!desc || !desc.sdp)
    return Promise.reject(new Error("setLocalDescription requires an SDP."));
  // The bridge page already set this description locally when it
  // created the offer/answer; recording it here is the state
  // machine, not a second negotiation.
  this.localDescription = new RTCSessionDescription(desc);
  this.signalingState = desc.type === "offer" ? "have-local-offer" : "stable";
  if (typeof this.onsignalingstatechange === "function")
    this.onsignalingstatechange({ type: "signalingstatechange" });
  this._setConnectionState("connecting");
  this._startPolling();
  return Promise.resolve();
};

RTCPeerConnection.prototype.setRemoteDescription = function (description) {
  if (this._closed) return Promise.reject(new Error("PeerConnection is closed."));
  if (!description || !description.sdp)
    return Promise.reject(new Error("setRemoteDescription requires an SDP."));
  const desc = new RTCSessionDescription(description);
  if (desc.type === "answer") {
    return execCli(
      "sevyn comms pc remote " + this._id + " " + b64EncodeUtf8(desc.sdp),
    ).then(() => {
      this.remoteDescription = desc;
      this.signalingState = "stable";
      this._startPolling();
    });
  }
  // Offer: applied by the bridge when createAnswer runs (the
  // page sets remote + answers atomically, the legacy-call
  // shape). Record it so createAnswer can hand it over.
  this.remoteDescription = desc;
  this.signalingState = "have-remote-offer";
  if (typeof this.onsignalingstatechange === "function")
    this.onsignalingstatechange({ type: "signalingstatechange" });
  return Promise.resolve();
};

RTCPeerConnection.prototype.addIceCandidate = function (candidate) {
  if (this._closed) return Promise.reject(new Error("PeerConnection is closed."));
  if (!candidate || !candidate.candidate) return Promise.resolve();
  const payload = typeof candidate.toJSON === "function" ? candidate.toJSON() : candidate;
  return execCli(
    "sevyn comms pc ice " + this._id + " " + b64EncodeUtf8(JSON.stringify(payload)),
  ).then(() => undefined);
};

RTCPeerConnection.prototype.createDataChannel = function () {
  // The bridge page exposes no data channel; LiveKit data goes
  // through the room (LKDATA). Throwing beats a channel that
  // silently drops every message.
  throw new Error(
    "RTCDataChannel is not supported on SevynOS yet (use LiveKit room data).",
  );
};

RTCPeerConnection.prototype.getStats = function () {
  return execCli("sevyn comms pc state " + this._id)
    .then((reply) => {
      const stats = new Map();
      stats.set("sevyn-pc", {
        type: "candidate-pair",
        state: reply && reply.connectionState ? reply.connectionState : "new",
        framesReceived: reply && reply.framesReceived ? reply.framesReceived : 0,
      });
      return stats;
    })
    .catch(() => new Map());
};

RTCPeerConnection.prototype.restartIce = function () {
  // No ICE restart verb in the bridge yet; renegotiation is a
  // new offer through createOffer.
  if (typeof this.onnegotiationneeded === "function")
    this.onnegotiationneeded({ type: "negotiationneeded" });
};

RTCPeerConnection.prototype.close = function () {
  if (this._closed) return;
  this._closed = true;
  if (this._pollTimer !== null) clearInterval(this._pollTimer);
  this._pollTimer = null;
  this.signalingState = "closed";
  this._setConnectionState("closed");
  execCli("sevyn comms pc close " + this._id).catch(() => {});
};

// ---- RTCAudioSession ---------------------------------------------------
// SevynOS has one ALSA device through audiod; there is no
// AVAudioSession to configure. Activation is real state the
// call manager gates on, and it verifies audiod answers — a
// dead daemon rejects instead of reporting an active session.
const audioSessionState = { active: false, category: "playAndRecord" };
const RTCAudioSession = {
  audioSessionDidActivate() {
    audioSessionState.active = true;
  },
  audioSessionDidDeactivate() {
    audioSessionState.active = false;
  },
  setCategory(category) {
    audioSessionState.category = String(category || "playAndRecord");
    return Promise.resolve();
  },
  setMode() {
    return Promise.resolve();
  },
  setActive(active) {
    if (!active) {
      audioSessionState.active = false;
      return Promise.resolve();
    }
    return SevynAudio.status().then(() => {
      audioSessionState.active = true;
    });
  },
  get isActive() {
    return audioSessionState.active;
  },
};

function registerGlobals() {
  const g = globalThis;
  if (!g.RTCPeerConnection) g.RTCPeerConnection = RTCPeerConnection;
  if (!g.RTCSessionDescription) g.RTCSessionDescription = RTCSessionDescription;
  if (!g.RTCIceCandidate) g.RTCIceCandidate = RTCIceCandidate;
  if (!g.MediaStream) g.MediaStream = MediaStream;
  if (!g.MediaStreamTrack) g.MediaStreamTrack = MediaStreamTrack;
  if (!g.navigator) g.navigator = {};
  if (!g.navigator.mediaDevices) g.navigator.mediaDevices = mediaDevices;
}

module.exports = {
  execCli,
  b64EncodeUtf8,
  b64DecodeUtf8,
  b64EncodeBytes,
  MediaStream,
  MediaStreamTrack,
  mediaDevices,
  RTCSessionDescription,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCAudioSession,
  registerGlobals,
};
