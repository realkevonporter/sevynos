"use strict";
// SevynOS W7 Wave D — react-native-callkeep over commsd.
// Keeps the stub-callkeep.js name (metro mapping); no longer a
// no-op stub. SevynOS has no CallKit/ConnectionService, so the
// system call UI is the shell's in-call dialog and commsd owns
// call state. This module is the callkeep-shaped control
// surface over that: a real call registry + event emitter,
// answer/end/mute routed to commsd verbs when the UUID is a
// commsd call, mute routed to the app LiveKit room (LKMIC)
// when one is live, and getCalls() merging the registry with
// commsd's live CALLS list. Audio routes are the one audiod
// output (Speaker) — setAudioRoute validates against it
// instead of pretending a headset exists.
const core = require("./sevyn-webrtc.js");

// uuid -> {callUUID, handle, name, state, muted, held, outgoing, hasVideo}
const calls = new Map();
const listeners = new Map(); // event -> Set<fn>
let setupOptions = null;
let available = false;

function emit(event, payload) {
  for (const fn of [...(listeners.get(event) || [])]) {
    try {
      fn(payload || {});
    } catch {
      /* app listener bug isolation */
    }
  }
}

function ensureCall(uuid, fields) {
  const existing = calls.get(uuid);
  if (existing) {
    Object.assign(existing, fields || {});
    return existing;
  }
  const call = {
    callUUID: uuid,
    handle: "",
    name: "",
    state: "ringing",
    muted: false,
    held: false,
    outgoing: false,
    hasVideo: false,
    ...(fields || {}),
  };
  calls.set(uuid, call);
  return call;
}

function isCommsdCall(uuid) {
  // commsd call ids are sevyn-<base64>; app UUIDs are the app's.
  return typeof uuid === "string" && uuid.startsWith("sevyn-");
}

const api = {
  setup(options) {
    setupOptions = options || {};
    available = true;
    return Promise.resolve(true);
  },
  setAvailable(value) {
    available = value !== false;
    return Promise.resolve();
  },
  setReachable() {
    return Promise.resolve();
  },
  displayIncomingCall(uuid, handle, name, handleType, hasVideo) {
    ensureCall(uuid, {
      handle: handle || "",
      name: name || "",
      state: "incoming",
      outgoing: false,
      hasVideo: hasVideo === true,
    });
    emit("didDisplayIncomingCall", {
      callUUID: uuid,
      handle: handle || "",
      localizedCallerName: name || "",
      hasVideo: hasVideo === true,
    });
    return Promise.resolve();
  },
  startCall(uuid, handle, name, handleType, hasVideo) {
    ensureCall(uuid, {
      handle: handle || "",
      name: name || "",
      state: "connecting",
      outgoing: true,
      hasVideo: hasVideo === true,
    });
    emit("didReceiveStartCallAction", { callUUID: uuid, handle: handle || "" });
    return Promise.resolve();
  },
  reportConnectingOutgoingCallWithUUID(uuid) {
    ensureCall(uuid, { state: "connecting", outgoing: true });
    return Promise.resolve();
  },
  reportConnectedOutgoingCallWithUUID(uuid) {
    ensureCall(uuid, { state: "connected", outgoing: true });
    emit("didActivateAudioSession", { callUUID: uuid });
    return Promise.resolve();
  },
  reportEndCallWithUUID(uuid, reason) {
    calls.delete(uuid);
    emit("didDeactivateAudioSession", { callUUID: uuid, reason });
    return Promise.resolve();
  },
  answerIncomingCall(uuid) {
    return api.answerCall(uuid);
  },
  answerCall(uuid) {
    ensureCall(uuid, { state: "connected" });
    emit("answerCall", { callUUID: uuid });
    emit("didActivateAudioSession", { callUUID: uuid });
    if (isCommsdCall(uuid))
      return core.execCli("sevyn comms answer " + uuid).then(() => undefined);
    return Promise.resolve();
  },
  rejectCall(uuid) {
    return api.endCall(uuid);
  },
  endCall(uuid) {
    const existed = calls.delete(uuid);
    emit("endCall", { callUUID: uuid });
    emit("didDeactivateAudioSession", { callUUID: uuid });
    if (isCommsdCall(uuid))
      return core
        .execCli("sevyn comms hangup " + uuid)
        .then(() => undefined)
        .catch(() => undefined);
    void existed;
    return Promise.resolve();
  },
  endAllCalls() {
    const uuids = [...calls.keys()];
    calls.clear();
    for (const uuid of uuids) emit("endCall", { callUUID: uuid });
    return Promise.all(
      uuids
        .filter(isCommsdCall)
        .map((uuid) => core.execCli("sevyn comms hangup " + uuid).catch(() => undefined)),
    ).then(() => undefined);
  },
  setCurrentCallActive(uuid) {
    ensureCall(uuid, { state: "connected" });
    return Promise.resolve();
  },
  setOnHold(uuid, held) {
    const call = ensureCall(uuid, { held: held === true });
    emit("didToggleHoldCallAction", { callUUID: uuid, hold: call.held });
    return Promise.resolve();
  },
  setMutedCall(uuid, muted) {
    const call = ensureCall(uuid, { muted: muted === true });
    emit("didPerformSetMutedCallAction", {
      callUUID: uuid,
      muted: call.muted,
    });
    // Route to the live app room when there is one; a commsd
    // Matrix call has no mute verb yet, so that path stays a
    // registry state (documented, not faked as daemon mute).
    return core
      .execCli("sevyn comms livekit mic " + (call.muted ? "off" : "on"))
      .then(() => undefined)
      .catch(() => undefined);
  },
  getAudioRoutes() {
    return Promise.resolve([{ name: "Speaker", type: "Speaker" }]);
  },
  setAudioRoute(uuid, routeName) {
    if (routeName && routeName !== "Speaker")
      return Promise.reject(
        new Error("Audio route " + routeName + " is not available on SevynOS."),
      );
    emit("didChangeAudioRoute", { callUUID: uuid, output: "Speaker" });
    return Promise.resolve();
  },
  backToForeground() {
    return Promise.resolve();
  },
  checkPhoneAccountEnabled() {
    return Promise.resolve(true);
  },
  hasPhoneAccount() {
    return Promise.resolve(available);
  },
  hasDefaultPhoneAccount() {
    return Promise.resolve(available);
  },
  checkIfBusy() {
    return Promise.resolve(calls.size > 0);
  },
  getCalls() {
    // Registry + commsd's live calls (the daemon is the truth
    // for Matrix calls the app did not start through callkeep).
    return core
      .execCli("sevyn comms calls")
      .then((reply) => {
        const daemonCalls = reply && Array.isArray(reply.calls) ? reply.calls : [];
        const merged = new Map(calls);
        for (const daemonCall of daemonCalls) {
          if (!daemonCall.callId) continue;
          if (!merged.has(daemonCall.callId)) {
            merged.set(daemonCall.callId, {
              callUUID: daemonCall.callId,
              handle: daemonCall.peer || "",
              name: daemonCall.peer || "",
              state: daemonCall.state || "ringing",
              muted: false,
              held: false,
              outgoing: daemonCall.direction === "outgoing",
              hasVideo: daemonCall.video === true,
            });
          }
        }
        return [...merged.values()];
      })
      .catch(() => [...calls.values()]);
  },
  getInitialEvents() {
    return Promise.resolve([]);
  },
  addEventListener(event, fn) {
    if (typeof fn !== "function") return;
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
  },
  removeEventListener(event, fn) {
    const set = listeners.get(event);
    if (set) set.delete(fn);
  },
  // Test/diagnostic surface.
  _state() {
    return { setupOptions, available, calls: [...calls.values()] };
  },
};

module.exports = { default: api, ...api };
Object.defineProperty(module.exports, "__esModule", { value: true });
