"use strict";
// Node test for W7 Wave D shims: sevyn-webrtc (getUserMedia over
// camd, RTCPeerConnection over commsd PC verbs), stub-livekit
// (Room over LK verbs), stub-callkeep (registry + commsd
// routing), stub-netinfo (sevyn net status --json), and the
// MapLibre hardening helpers. Fake host: Sevyn.execAsync routes
// CLI commands to canned daemon replies and records them;
// Sevyn.camera*/audio* are the host daemon functions.
// Run: node v2/tokrah/shim/test-stub-webrtc.js
const assert = require("node:assert/strict");
const Module = require("node:module");

const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  createContext(value) {
    return { Provider: "Provider", _value: value };
  },
  useContext(ctx) {
    return ctx._value;
  },
  forwardRef(render) {
    return (props) => render(props, props && props.ref);
  },
  useRef(initial) {
    return { current: initial };
  },
  useState(initial) {
    return [initial, () => {}];
  },
  useEffect() {},
  useCallback(fn) {
    return fn;
  },
  useImperativeHandle() {},
  useMemo(fn) {
    return fn();
  },
  Children: {
    forEach(children, fn) {
      const walk = (child) => {
        if (Array.isArray(child)) child.forEach(walk);
        else if (child != null && child !== false) fn(child);
      };
      walk(children);
    },
  },
  Fragment: "Fragment",
};
const RNStub = { View: "View", Image: "Image", Text: "Text", Pressable: "Pressable" };
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...rest);
};

// ---- fake host ---------------------------------------------------------
const execLog = [];
let netOnline = true;
let lkSnapshot = null;
function snapshot(state, remotes) {
  return {
    ok: true,
    joined: state !== "disconnected",
    state,
    connectionState: state,
    name: "live-1",
    localParticipant: {
      identity: "host-1",
      sid: "PA_local",
      name: "",
      isMicrophoneEnabled: false,
      isCameraEnabled: false,
      publications: [],
    },
    remoteParticipants: remotes || [],
    stats: {},
  };
}
globalThis.Sevyn = {
  execAsync(command) {
    execLog.push(command);
    const reply = (obj, code = 0) => Promise.resolve(code + "\n" + JSON.stringify(obj));
    if (command.startsWith("sevyn comms livekit join")) {
      assert.ok(!command.includes("'"), "no POSIX single quotes in exec");
      lkSnapshot = snapshot("connected", [
        {
          identity: "viewer-9",
          sid: "PA_remote",
          name: "",
          publications: [
            {
              sid: "TR_cam",
              kind: "video",
              source: "camera",
              muted: false,
              subscribed: true,
            },
          ],
        },
      ]);
      return reply(lkSnapshot);
    }
    if (command === "sevyn comms livekit status")
      return reply(lkSnapshot || snapshot("disconnected"));
    if (command === "sevyn comms livekit leave") {
      lkSnapshot = snapshot("disconnected");
      return reply(lkSnapshot);
    }
    if (command.startsWith("sevyn comms livekit mic")) {
      const on = command.endsWith(" on");
      lkSnapshot.localParticipant.isMicrophoneEnabled = on;
      lkSnapshot.localParticipant.publications = on
        ? [
            {
              sid: "TR_mic",
              kind: "audio",
              source: "microphone",
              muted: false,
              subscribed: true,
            },
          ]
        : [];
      return reply(lkSnapshot);
    }
    if (command.startsWith("sevyn comms livekit camera")) return reply(lkSnapshot);
    if (command.startsWith("sevyn comms livekit data")) return reply({ ok: true });
    if (command.startsWith("sevyn comms pc offer")) {
      const sdp =
        "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
      return reply({
        ok: true,
        type: "offer",
        sdp: Buffer.from(sdp, "utf8").toString("base64"),
      });
    }
    if (command.startsWith("sevyn comms pc answer")) {
      const sdp =
        "v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
      return reply({
        ok: true,
        type: "answer",
        sdp: Buffer.from(sdp, "utf8").toString("base64"),
      });
    }
    if (command.startsWith("sevyn comms pc candidates"))
      return reply({
        ok: true,
        candidates: [
          {
            candidate: "candidate:1 1 udp 1 192.168.1.5 5000 typ host",
            sdpMid: "0",
            sdpMLineIndex: 0,
          },
        ],
      });
    if (command.startsWith("sevyn comms pc state"))
      return reply({ ok: true, connectionState: "connected", framesReceived: 42 });
    if (command.startsWith("sevyn comms pc ")) return reply({ ok: true });
    if (command === "sevyn comms calls")
      return reply({
        ok: true,
        calls: [
          {
            callId: "sevyn-abc",
            peer: "@peer:sevynid.com",
            state: "incoming",
            direction: "incoming",
            video: true,
          },
        ],
      });
    if (command.startsWith("sevyn comms answer")) return reply({ ok: true });
    if (command.startsWith("sevyn comms hangup")) return reply({ ok: true });
    if (command === "sevyn net status --json")
      return reply(
        netOnline
          ? {
              ok: true,
              type: "wifi",
              isConnected: true,
              isInternetReachable: true,
              interface: "wlan0",
              address: "192.168.1.5",
              gateway: "192.168.1.1",
              dns: "192.168.1.1",
              wifi: "on",
            }
          : {
              ok: true,
              type: "none",
              isConnected: false,
              isInternetReachable: false,
              interface: "",
              address: "",
              gateway: "",
              dns: "",
              wifi: "off",
            },
      );
    return reply({ ok: false, error: "unknown command " + command }, 1);
  },
  cameraStatus: () =>
    Promise.resolve(
      JSON.stringify({ ok: true, available: true, source: "v4l2", formats: [] }),
    ),
  cameraList: () =>
    Promise.resolve(
      JSON.stringify({
        ok: true,
        devices: [{ id: "cam0", name: "Integrated Camera" }],
      }),
    ),
  cameraStreamStart: (w, h) =>
    Promise.resolve(
      JSON.stringify({
        ok: true,
        streaming: true,
        available: true,
        width: w,
        height: h,
        fps: 30,
      }),
    ),
  cameraStreamStop: () =>
    Promise.resolve(JSON.stringify({ ok: true, streaming: false, available: true })),
  cameraStreamStatus: () =>
    Promise.resolve(
      JSON.stringify({ ok: true, streaming: true, available: true, fps: 30 }),
    ),
  audioStatus: () =>
    Promise.resolve(
      JSON.stringify({
        ok: true,
        playing: false,
        paused: false,
        positionSec: 0,
        durationSec: 0,
        volume: 80,
        mixerVolume: 90,
        track: null,
        available: true,
      }),
    ),
  audioVolume: () =>
    Promise.resolve(
      JSON.stringify({ ok: true, playing: false, volume: 50, track: null }),
    ),
};

const core = require("./sevyn-webrtc.js");
const livekit = require("./stub-livekit.js");
const callkeep = require("./stub-callkeep.js").default;
const NetInfo = require("./stub-netinfo.js").default;
const maplibre = require("./stub-maplibre.js");

async function main() {
  // base64 roundtrip incl. unicode + SDP shape
  const sdp = "v=0\r\na=ice-ufrag:åß\r\n";
  assert.equal(core.b64DecodeUtf8(core.b64EncodeUtf8(sdp)), sdp);

  // getUserMedia: camd video + audiod audio, lease, stop
  const stream = await core.mediaDevices.getUserMedia({
    audio: true,
    video: { width: { ideal: 720 }, height: { ideal: 1280 } },
  });
  assert.equal(stream.getAudioTracks().length, 1);
  assert.equal(stream.getVideoTracks().length, 1);
  assert.equal(stream.getVideoTracks()[0].getSettings().width, 720);
  assert.equal(stream.toURL(), "camera:live");
  stream.getVideoTracks()[0].stop();
  assert.equal(stream.getVideoTracks()[0].readyState, "ended");
  await assert.rejects(
    () => core.mediaDevices.getUserMedia({ audio: false, video: false }),
    /requires audio/,
  );
  const devices = await core.mediaDevices.enumerateDevices();
  assert.ok(
    devices.some((d) => d.kind === "videoinput" && d.label === "Integrated Camera"),
  );
  assert.ok(devices.some((d) => d.kind === "audioinput"));

  // RTCPeerConnection offer flow over PC verbs
  const pc = new core.RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.example.com" }],
  });
  const local = await core.mediaDevices.getUserMedia({ audio: true, video: false });
  for (const track of local.getTracks()) pc.addTrack(track, local);
  const candidates = [];
  pc.onicecandidate = (e) => candidates.push(e.candidate);
  let remoteStream = null;
  pc.ontrack = (e) => {
    remoteStream = e.streams[0];
  };
  const offer = await pc.createOffer();
  assert.equal(offer.type, "offer");
  assert.ok(offer.sdp.includes("v=0"));
  await pc.setLocalDescription(offer);
  assert.equal(pc.signalingState, "have-local-offer");
  await pc.setRemoteDescription({
    type: "answer",
    sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
  });
  assert.equal(pc.signalingState, "stable");
  await pc.addIceCandidate({
    candidate: "candidate:2 1 udp 1 10.0.0.2 6000 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(pc.connectionState, "connected");
  assert.ok(candidates.length >= 1, "ICE candidates delivered");
  assert.ok(remoteStream && remoteStream.toURL() === "video:remote");
  const stats = await pc.getStats();
  assert.equal(stats.get("sevyn-pc").framesReceived, 42);
  pc.close();
  assert.equal(pc.connectionState, "closed");
  assert.ok(execLog.some((c) => c.startsWith("sevyn comms pc close")));

  // Answer flow requires remote offer first
  const pc2 = new core.RTCPeerConnection({});
  await assert.rejects(() => pc2.createAnswer(), /remote offer/);
  await pc2.setRemoteDescription({ type: "offer", sdp: offer.sdp });
  const answer = await pc2.createAnswer();
  assert.equal(answer.type, "answer");
  pc2.close();

  // LiveKit Room: viewer join (--no-audio), participants, mic, data
  const room = new livekit.Room();
  const events = [];
  room.on("connected", () => events.push("connected"));
  room.on("participantConnected", (p) => events.push("joined:" + p.identity));
  await room.connect("wss://livekit.example.com", "token123", {
    audio: false,
    video: false,
  });
  assert.equal(room.state, "connected");
  assert.ok(
    execLog.some((c) => c.includes("livekit join") && c.includes("--no-audio")),
    "viewer join does not publish mic",
  );
  assert.equal(room.localParticipant.identity, "host-1");
  assert.equal(room.remoteParticipants.get("viewer-9").identity, "viewer-9");
  assert.equal(
    room.remoteParticipants.get("viewer-9").getTrackPublication("camera").kind,
    "video",
  );
  await room.localParticipant.setMicrophoneEnabled(true);
  assert.equal(room.localParticipant.isMicrophoneEnabled, true);
  await room.localParticipant.publishData(new Uint8Array([1, 2, 3]), {
    reliable: true,
  });
  assert.ok(execLog.some((c) => c.startsWith("sevyn comms livekit data AQID")));
  await room.disconnect();
  assert.equal(room.state, "disconnected");
  assert.ok(events.includes("connected"));

  // RTCView / VideoTrack surfaces
  const localView = livekit.VideoTrack({
    trackRef: { participant: { isLocal: true } },
    style: {},
  });
  assert.equal(localView.props.source.uri, "camera:live");
  const remoteView = livekit.RTCView({ streamURL: "video:remote", style: {} });
  assert.equal(remoteView.props.source.uri, "video:remote");

  // CallKeep registry + events + commsd merge/routing
  await callkeep.setup({ ios: { appName: "Tokrah" } });
  const ckEvents = [];
  callkeep.addEventListener("answerCall", (e) => ckEvents.push(e.callUUID));
  await callkeep.displayIncomingCall("uuid-1", "+1555", "Caller", "number", true);
  await callkeep.answerCall("uuid-1");
  assert.deepEqual(ckEvents, ["uuid-1"]);
  const allCalls = await callkeep.getCalls();
  assert.ok(allCalls.some((c) => c.callUUID === "uuid-1"));
  assert.ok(
    allCalls.some((c) => c.callUUID === "sevyn-abc"),
    "commsd calls merged into getCalls",
  );
  await callkeep.setMutedCall("uuid-1", true);
  assert.ok(execLog.some((c) => c === "sevyn comms livekit mic off"));
  await callkeep.endCall("sevyn-abc");
  assert.ok(execLog.some((c) => c === "sevyn comms hangup sevyn-abc"));
  await assert.rejects(
    () => callkeep.setAudioRoute("uuid-1", "Bluetooth"),
    /not available/,
  );

  // NetInfo real state + change delivery
  const online = await NetInfo.fetch();
  assert.equal(online.type, "wifi");
  assert.equal(online.isConnected, true);
  assert.equal(online.details.ipAddress, "192.168.1.5");
  const seen = [];
  const unsubscribe = NetInfo.addEventListener((s) => seen.push(s.type));
  await new Promise((r) => setTimeout(r, 30));
  netOnline = false;
  const offline = await NetInfo.fetch();
  assert.equal(offline.type, "none");
  assert.equal(offline.isConnected, false);
  assert.ok(seen.includes("none"), "listener got offline transition");
  unsubscribe();

  // MapLibre hardening helpers
  const { zoomForBounds, fallbackTileUrl, lngLatToWorld, worldToLngLat } =
    maplibre.__test;
  const z = zoomForBounds([-0.1, 51.4, 0.1, 51.6], 800, 600);
  assert.ok(z > 9 && z < 14, "fitBounds zoom sane: " + z);
  assert.ok(fallbackTileUrl(3, 1, 2).includes("tile.openstreetmap.org/3/1/2"));
  const round = worldToLngLat(...Object.values(lngLatToWorld(-73.9, 40.7, 12)), 12);
  assert.ok(Math.abs(round[0] + 73.9) < 0.001 && Math.abs(round[1] - 40.7) < 0.001);

  console.log("test-stub-webrtc: all assertions passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
