"use strict";
// SevynOS W7 Wave D — @livekit/react-native + @livekit/react-native-webrtc.
// Keeps the stub-livekit.js name (metro.config.js maps both
// packages here); no longer a stub. Media runs in commsd's
// native stack (@livekit/rtc-node, audiod mic/remote audio,
// camd camera) through the LK* verbs; this is the
// Room/LiveKitRoom/hooks surface mirroring LKSTATUS snapshots,
// diffing them into RoomEvents. Raw RTCPeerConnection /
// getUserMedia live in sevyn-webrtc.js and are re-exported.
// Limits: one app room at a time (a Matrix call takes the
// daemon room over), remote video is the single video:remote
// segment (landscape 640x360 v1), no AEC, no screen-share.
const React = require("react");
const { Image } = require("react-native");
const core = require("./sevyn-webrtc.js");
const { SevynAudio } = require("../../rn/renderer/sevyn-audio.js");

const RoomEvent = {
  Connected: "connected",
  Disconnected: "disconnected",
  ConnectionStateChanged: "connectionStateChanged",
  ParticipantConnected: "participantConnected",
  ParticipantDisconnected: "participantDisconnected",
  TrackSubscribed: "trackSubscribed",
  TrackUnsubscribed: "trackUnsubscribed",
  TrackMuted: "trackMuted",
  TrackUnmuted: "trackUnmuted",
  LocalTrackPublished: "localTrackPublished",
  LocalTrackUnpublished: "localTrackUnpublished",
  DataReceived: "dataReceived",
  ActiveSpeakersChanged: "activeSpeakersChanged",
};
const ConnectionState = {
  Disconnected: "disconnected",
  Connecting: "connecting",
  Connected: "connected",
  Reconnecting: "reconnecting",
};
const Track = {
  Kind: { Audio: "audio", Video: "video", Unknown: "unknown" },
  Source: {
    Camera: "camera",
    Microphone: "microphone",
    ScreenShare: "screen_share",
    ScreenShareAudio: "screen_share_audio",
    Unknown: "unknown",
  },
};

function publicationFrom(view, participant) {
  if (!view) return null;
  return {
    trackSid: view.sid,
    sid: view.sid,
    kind: view.kind,
    source: view.source,
    isMuted: view.muted === true,
    isSubscribed: view.subscribed !== false,
    participant,
    track: {
      sid: view.sid,
      kind: view.kind,
      source: view.source,
      isMuted: view.muted === true,
      mediaStreamTrack: null,
    },
  };
}

function participantFrom(view, room, isLocal) {
  const participant = {
    identity: view.identity || "",
    sid: view.sid || "",
    name: view.name || "",
    isLocal: !!isLocal,
    isSpeaking: view.isSpeaking === true,
    audioLevel: typeof view.audioLevel === "number" ? view.audioLevel : 0,
    audioTrackPublications: new Map(),
    videoTrackPublications: new Map(),
    trackPublications: new Map(),
    _listeners: {},
  };
  for (const pubView of view.publications || []) {
    const pub = publicationFrom(pubView, participant);
    if (!pub) continue;
    const key = pub.trackSid || pub.source;
    participant.trackPublications.set(key, pub);
    if (pub.kind === "audio") participant.audioTrackPublications.set(key, pub);
    else participant.videoTrackPublications.set(key, pub);
  }
  participant.getTrackPublication = (source) => {
    for (const pub of participant.trackPublications.values())
      if (pub.source === source) return pub;
    return undefined;
  };
  participant.getTrack = (source) => {
    const pub = participant.getTrackPublication(source);
    return pub ? pub.track : undefined;
  };
  participant.on = function (event, fn) {
    (participant._listeners[event] = participant._listeners[event] || []).push(fn);
    return participant;
  };
  participant.off = function (event, fn) {
    participant._listeners[event] = (participant._listeners[event] || []).filter(
      (f) => f !== fn,
    );
    return participant;
  };
  if (isLocal) {
    participant.isMicrophoneEnabled = view.isMicrophoneEnabled === true;
    participant.isCameraEnabled = view.isCameraEnabled === true;
    participant.setMicrophoneEnabled = (enabled) =>
      room
        ._setMic(enabled)
        .then(() => participant.getTrackPublication(Track.Source.Microphone));
    participant.setCameraEnabled = (enabled) =>
      room
        ._setCamera(enabled)
        .then(() => participant.getTrackPublication(Track.Source.Camera));
    participant.publishData = (data, options) => room._publishData(data, options);
    participant.setScreenShareEnabled = () =>
      Promise.reject(new Error("Screen share publish is not supported on SevynOS yet."));
  }
  return participant;
}

function Room(options) {
  this.options = options || {};
  this.state = ConnectionState.Disconnected;
  this.name = "";
  this.sid = "";
  this.localParticipant = participantFrom({ identity: "", publications: [] }, this, true);
  this.remoteParticipants = new Map();
  this._listeners = {};
  this._pollTimer = null;
  this._baseline = false;
  this._subscribers = new Set();
  this.engine = {};
}
Room.prototype.on = function (event, fn) {
  (this._listeners[event] = this._listeners[event] || []).push(fn);
  return this;
};
Room.prototype.off = function (event, fn) {
  this._listeners[event] = (this._listeners[event] || []).filter((f) => f !== fn);
  return this;
};
Room.prototype.once = function (event, fn) {
  const wrapped = (...args) => {
    this.off(event, wrapped);
    fn(...args);
  };
  return this.on(event, wrapped);
};
Room.prototype._emit = function (event, ...args) {
  for (const fn of (this._listeners[event] || []).slice()) {
    try {
      fn(...args);
    } catch {
      /* app listener bug must not break the room */
    }
  }
};
Room.prototype._notify = function () {
  for (const fn of [...this._subscribers]) {
    try {
      fn();
    } catch {
      /* same isolation as _emit */
    }
  }
};

Room.prototype._applySnapshot = function (snapshot) {
  if (!snapshot) return;
  const previousState = this.state;
  const previousRemotes = this.remoteParticipants;
  const previousLocalSources = new Set(
    [...this.localParticipant.trackPublications.values()].map((p) => p.source),
  );
  this.state =
    snapshot.state === "connected"
      ? ConnectionState.Connected
      : snapshot.state === "connecting"
        ? ConnectionState.Connecting
        : ConnectionState.Disconnected;
  if (snapshot.name) this.name = snapshot.name;
  if (snapshot.localParticipant)
    this.localParticipant = participantFrom(snapshot.localParticipant, this, true);
  const remotes = new Map();
  for (const view of snapshot.remoteParticipants || []) {
    const participant = participantFrom(view, this, false);
    remotes.set(participant.identity, participant);
  }
  this.remoteParticipants = remotes;
  if (this._baseline) {
    for (const [identity, participant] of remotes) {
      const before = previousRemotes.get(identity);
      if (!before) {
        this._emit(RoomEvent.ParticipantConnected, participant);
        for (const pub of participant.trackPublications.values())
          this._emit(RoomEvent.TrackSubscribed, pub.track, pub, participant);
      } else {
        for (const pub of participant.trackPublications.values()) {
          const old = before.getTrackPublication(pub.source);
          if (!old) this._emit(RoomEvent.TrackSubscribed, pub.track, pub, participant);
          else if (old.isMuted !== pub.isMuted)
            this._emit(
              pub.isMuted ? RoomEvent.TrackMuted : RoomEvent.TrackUnmuted,
              pub,
              participant,
            );
        }
        for (const pub of before.trackPublications.values())
          if (!participant.getTrackPublication(pub.source))
            this._emit(RoomEvent.TrackUnsubscribed, pub.track, pub, participant);
      }
    }
    for (const [identity, participant] of previousRemotes)
      if (!remotes.has(identity))
        this._emit(RoomEvent.ParticipantDisconnected, participant);
    for (const pub of this.localParticipant.trackPublications.values())
      if (!previousLocalSources.has(pub.source))
        this._emit(RoomEvent.LocalTrackPublished, pub, this.localParticipant);
  }
  this._baseline = true;
  if (previousState !== this.state) {
    this._emit(RoomEvent.ConnectionStateChanged, this.state);
    if (this.state === ConnectionState.Connected) this._emit(RoomEvent.Connected);
    if (this.state === ConnectionState.Disconnected) this._emit(RoomEvent.Disconnected);
  }
  this._notify();
};

Room.prototype._poll = function () {
  return core
    .execCli("sevyn comms livekit status")
    .then((snapshot) => this._applySnapshot(snapshot))
    .catch(() => {});
};
Room.prototype._startPolling = function () {
  if (this._pollTimer !== null) return;
  this._pollTimer = setInterval(() => this._poll(), 1000);
  if (this._pollTimer && typeof this._pollTimer.unref === "function")
    this._pollTimer.unref();
};
Room.prototype._stopPolling = function () {
  if (this._pollTimer !== null) clearInterval(this._pollTimer);
  this._pollTimer = null;
};

Room.prototype.connect = function (url, token, options) {
  const opts = options || {};
  const publishAudio =
    opts.audio !== undefined ? opts.audio : this.options.audio !== false;
  const publishVideo =
    opts.video !== undefined ? opts.video : this.options.video === true;
  if (!url || !token)
    return Promise.reject(new Error("LiveKit connect requires a server URL and token."));
  if (/\s/.test(url) || /\s/.test(token))
    return Promise.reject(new Error("LiveKit URL/token must not contain whitespace."));
  this.state = ConnectionState.Connecting;
  this._baseline = false;
  const command =
    "sevyn comms livekit join " +
    url +
    " " +
    token +
    (publishVideo ? " --video" : "") +
    (publishAudio ? "" : " --no-audio");
  return core.execCli(command).then((snapshot) => {
    this._applySnapshot(snapshot);
    if (this.state !== ConnectionState.Connected) {
      this.state = ConnectionState.Disconnected;
      throw new Error("LiveKit room did not reach connected state.");
    }
    this._startPolling();
    return this;
  });
};

Room.prototype.disconnect = function () {
  this._stopPolling();
  return core
    .execCli("sevyn comms livekit leave")
    .catch(() => null)
    .then((snapshot) => {
      if (snapshot) this._applySnapshot(snapshot);
      this.state = ConnectionState.Disconnected;
      this.remoteParticipants = new Map();
      this._baseline = false;
      this._emit(RoomEvent.Disconnected);
      this._notify();
    });
};
Room.prototype._setMic = function (enabled) {
  return core
    .execCli("sevyn comms livekit mic " + (enabled ? "on" : "off"))
    .then((snapshot) => this._applySnapshot(snapshot));
};
Room.prototype._setCamera = function (enabled) {
  return core
    .execCli("sevyn comms livekit camera " + (enabled ? "on" : "off"))
    .then((snapshot) => this._applySnapshot(snapshot));
};
Room.prototype._publishData = function (data, options) {
  const bytes =
    data instanceof Uint8Array
      ? data
      : new Uint8Array(
          typeof data === "string"
            ? [...data].map((c) => c.charCodeAt(0) & 0xff)
            : data || [],
        );
  const reliable = !options || options.reliable !== false;
  return core
    .execCli(
      "sevyn comms livekit data " +
        core.b64EncodeBytes(bytes) +
        (reliable ? "" : " --lossy"),
    )
    .then(() => undefined);
};
Room.prototype.getParticipantByIdentity = function (identity) {
  if (this.localParticipant.identity === identity) return this.localParticipant;
  return this.remoteParticipants.get(identity);
};

// ---- React surface -----------------------------------------------------
const RoomContext = React.createContext(null);

function useRoomVersion(room) {
  const [, setVersion] = React.useState(0);
  React.useEffect(() => {
    if (!room) return undefined;
    const fn = () => setVersion((v) => v + 1);
    room._subscribers.add(fn);
    return () => room._subscribers.delete(fn);
  }, [room]);
}

function LiveKitRoom(props) {
  const roomRef = React.useRef(null);
  if (roomRef.current === null) roomRef.current = new Room(props.options);
  const room = roomRef.current;
  const serverUrl = props.serverUrl || props.url;
  const token = props.token;
  const connect = props.connect !== false;
  const audio = props.audio;
  const video = props.video;
  const onConnected = props.onConnected;
  const onDisconnected = props.onDisconnected;
  const onError = props.onError;
  React.useEffect(() => {
    if (!connect || !serverUrl || !token) return undefined;
    let cancelled = false;
    room
      .connect(serverUrl, token, { audio, video })
      .then(() => {
        if (!cancelled && typeof onConnected === "function") onConnected();
      })
      .catch((err) => {
        if (!cancelled && typeof onError === "function") onError(err);
      });
    return () => {
      cancelled = true;
      room.disconnect().then(() => {
        if (typeof onDisconnected === "function") onDisconnected();
      });
    };
    // Token/url identity is the session identity (Tokrah keys
    // the component by token for viewer->cohost swaps).
  }, [room, serverUrl, token, connect]);
  return React.createElement(RoomContext.Provider, { value: room }, props.children);
}

function useRoomContext() {
  return React.useContext(RoomContext);
}
function useLocalParticipant() {
  const room = useRoomContext();
  useRoomVersion(room);
  return {
    localParticipant: room ? room.localParticipant : null,
    isLocal: true,
    microphoneTrack: room
      ? room.localParticipant.getTrackPublication(Track.Source.Microphone)
      : undefined,
    cameraTrack: room
      ? room.localParticipant.getTrackPublication(Track.Source.Camera)
      : undefined,
    isMicrophoneEnabled: room ? room.localParticipant.isMicrophoneEnabled : false,
    isCameraEnabled: room ? room.localParticipant.isCameraEnabled : false,
  };
}
function useRemoteParticipants() {
  const room = useRoomContext();
  useRoomVersion(room);
  return room ? [...room.remoteParticipants.values()] : [];
}
function useParticipants() {
  const room = useRoomContext();
  useRoomVersion(room);
  return room ? [room.localParticipant, ...room.remoteParticipants.values()] : [];
}
function useConnectionState() {
  const room = useRoomContext();
  useRoomVersion(room);
  return room ? room.state : ConnectionState.Disconnected;
}
function useIsConnected() {
  return useConnectionState() === ConnectionState.Connected;
}
function useTracks(sources, options) {
  const room = useRoomContext();
  useRoomVersion(room);
  if (!room) return [];
  const wanted =
    Array.isArray(sources) && sources.length
      ? sources.map((s) => (typeof s === "string" ? s : s && s.source))
      : [Track.Source.Camera, Track.Source.Microphone, Track.Source.ScreenShare];
  const onlySubscribed = !options || options.onlySubscribed !== false;
  const out = [];
  const collect = (participant) => {
    for (const pub of participant.trackPublications.values()) {
      if (!wanted.includes(pub.source)) continue;
      if (onlySubscribed && !participant.isLocal && !pub.isSubscribed) continue;
      out.push({ participant, publication: pub, source: pub.source, track: pub.track });
    }
  };
  collect(room.localParticipant);
  for (const participant of room.remoteParticipants.values()) collect(participant);
  return out;
}

// Local camera paints camera:live; remote paints video:remote
// (one remote surface in native-media v1).
function VideoTrack(props) {
  const trackRef = props.trackRef || props;
  const participant = trackRef && trackRef.participant;
  const isLocal = participant ? participant.isLocal : props.isLocal === true;
  return React.createElement(Image, {
    source: { uri: isLocal ? "camera:live" : "video:remote" },
    style: [{ backgroundColor: "#000000" }, props.style],
    resizeMode: props.objectFit === "contain" ? "contain" : "cover",
  });
}
function RTCView(props) {
  const uri =
    typeof props.streamURL === "string" && props.streamURL
      ? props.streamURL
      : "video:remote";
  const style = [{ backgroundColor: "#000000" }, props.style];
  if (props.mirror) style.push({ transform: [{ scaleX: -1 }] });
  return React.createElement(Image, {
    source: { uri },
    style,
    resizeMode: props.objectFit === "contain" ? "contain" : "cover",
  });
}
function RTCPIPView(props) {
  return React.createElement(RTCView, props);
}

// ---- Audio session / devices -------------------------------------------
// One ALSA device through audiod: start verifies the daemon,
// volume maps to audiod's software level.
let audioSessionActive = false;
const AudioSession = {
  startAudioSession() {
    return SevynAudio.status().then(() => {
      audioSessionActive = true;
    });
  },
  stopAudioSession() {
    audioSessionActive = false;
    return Promise.resolve();
  },
  configureAudio() {
    return Promise.resolve();
  },
  setAppleAudioConfiguration() {
    return Promise.resolve();
  },
  setDefaultRemoteAudioTrackVolume(volume) {
    const v =
      typeof volume === "number" && Number.isFinite(volume)
        ? Math.min(1, Math.max(0, volume))
        : 1;
    return SevynAudio.setVolume(Math.round(v * 100)).then(() => undefined);
  },
  get isActive() {
    return audioSessionActive;
  },
};
const AudioDeviceModule = {
  getAudioDevices() {
    return Promise.resolve([
      { deviceId: "sevyn-mic", kind: "audioinput", label: "SevynOS Microphone" },
      {
        deviceId: "sevyn-speaker",
        kind: "audiooutput",
        label: "System Audio Output",
      },
    ]);
  },
  setAudioDevice() {
    return Promise.resolve();
  },
  isPlaying() {
    return audioSessionActive;
  },
  isEngineRunning() {
    return audioSessionActive;
  },
  startPlayout() {
    return AudioSession.startAudioSession();
  },
  stopPlayout() {
    return AudioSession.stopAudioSession();
  },
};

module.exports = {
  LiveKitRoom,
  VideoTrack,
  RoomContext,
  useRoomContext,
  useLocalParticipant,
  useRemoteParticipants,
  useParticipants,
  useTracks,
  useConnectionState,
  useIsConnected,
  registerGlobals: core.registerGlobals,
  AudioSession,
  AudioDeviceModule,
  AndroidAudioTypePresets: { COMMUNICATION: {}, MEDIA: {} },
  Room,
  RoomEvent,
  ConnectionState,
  Track,
  RTCPeerConnection: core.RTCPeerConnection,
  RTCSessionDescription: core.RTCSessionDescription,
  RTCIceCandidate: core.RTCIceCandidate,
  MediaStream: core.MediaStream,
  MediaStreamTrack: core.MediaStreamTrack,
  mediaDevices: core.mediaDevices,
  RTCAudioSession: core.RTCAudioSession,
  RTCView,
  RTCPIPView,
  startIOSPIP: () => Promise.resolve(),
  stopIOSPIP: () => Promise.resolve(),
};
Object.defineProperty(module.exports, "__esModule", { value: true });
