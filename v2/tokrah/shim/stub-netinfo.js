"use strict";
// SevynOS W7 Wave D — @react-native-community/netinfo, real.
// Keeps the stub-netinfo.js name (metro mapping); no longer a
// fixed-online stub. State comes from `sevyn net status --json`
// (interface/address/gateway/dns/wifi from the kernel + statusd)
// through the exec bridge, polled while listeners exist, with
// change-only delivery. When the exec bridge is absent (Node
// harness) it falls back to Sevyn.getStatus()'s wifi flag, and
// with neither it reports unknown — never a fabricated online.
// isInternetReachable = connected + default gateway (the CLI
// does not probe beyond the gateway; see sevyn.c).
const core = require("./sevyn-webrtc.js");

const listeners = new Set();
let current = null;
let pollTimer = null;
let polling = false;

function stateFromJson(json) {
  const type = json && typeof json.type === "string" && json.type ? json.type : "unknown";
  const isConnected = !!(json && json.isConnected);
  return {
    type: isConnected ? type : "none",
    isConnected,
    isInternetReachable: !!(json && json.isInternetReachable),
    isWifiEnabled:
      json && typeof json.wifi === "string" ? json.wifi !== "off" : type === "wifi",
    details: {
      isConnectionExpensive: false,
      ipAddress: json && json.address ? json.address : undefined,
      subnet: undefined,
      gateway: json && json.gateway ? json.gateway : undefined,
      dns: json && json.dns ? json.dns : undefined,
      interface: json && json.interface ? json.interface : undefined,
    },
  };
}

function unknownState() {
  return {
    type: "unknown",
    isConnected: false,
    isInternetReachable: false,
    isWifiEnabled: false,
    details: { isConnectionExpensive: false },
  };
}

function fetchState() {
  return core
    .execCli("sevyn net status --json")
    .then((json) => stateFromJson(json))
    .catch(() => {
      const host = globalThis.Sevyn;
      if (host && typeof host.getStatus === "function") {
        try {
          const status = host.getStatus() || {};
          if (typeof status.wifi === "string") {
            const on = status.wifi !== "off";
            return {
              type: on ? "wifi" : "none",
              isConnected: on,
              isInternetReachable: on,
              isWifiEnabled: on,
              details: { isConnectionExpensive: false },
            };
          }
        } catch {
          /* fall through to unknown */
        }
      }
      return unknownState();
    });
}

function sameState(a, b) {
  if (!a || !b) return false;
  return (
    a.type === b.type &&
    a.isConnected === b.isConnected &&
    a.isInternetReachable === b.isInternetReachable &&
    a.details.ipAddress === b.details.ipAddress &&
    a.details.interface === b.details.interface
  );
}

function publish(state) {
  const changed = !sameState(current, state);
  current = state;
  if (changed) {
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        /* listener bug isolation */
      }
    }
  }
  return state;
}

function ensurePolling() {
  if (pollTimer !== null || listeners.size === 0) return;
  const tick = () => {
    if (polling) return;
    polling = true;
    fetchState()
      .then(publish)
      .catch(() => {})
      .then(() => {
        polling = false;
      });
  };
  pollTimer = setInterval(tick, 3000);
  if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();
}
function stopPollingIfIdle() {
  if (listeners.size === 0 && pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

const NetInfo = {
  fetch() {
    return fetchState().then(publish);
  },
  refresh() {
    return NetInfo.fetch();
  },
  addEventListener(listener) {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    ensurePolling();
    // Deliver current state on subscribe, like the real API:
    // cached immediately when known, fresh fetch otherwise.
    if (current) {
      try {
        listener(current);
      } catch {
        /* listener bug isolation */
      }
      fetchState()
        .then(publish)
        .catch(() => {});
    } else {
      fetchState()
        .then((state) => {
          publish(state);
        })
        .catch(() => {});
    }
    return () => {
      listeners.delete(listener);
      stopPollingIfIdle();
    };
  },
  configure() {},
  useNetInfo() {
    // Hook form needs React; Tokrah uses fetch/addEventListener.
    // Return the cached state shape rather than throw.
    return current || unknownState();
  },
  NetInfoStateType: {
    unknown: "unknown",
    none: "none",
    cellular: "cellular",
    wifi: "wifi",
    bluetooth: "bluetooth",
    ethernet: "ethernet",
    wimax: "wimax",
    vpn: "vpn",
    other: "other",
  },
};

module.exports = { ...NetInfo, default: NetInfo };
Object.defineProperty(module.exports, "__esModule", { value: true });
