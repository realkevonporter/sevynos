// SevynOS v2 — automatic Wi-Fi scanning policy (Kevon
// 2026-12-15): a network that comes into range must appear in the
// Networks list on its own, without a manual scan. The Settings
// Wi-Fi pane re-scans on this cadence while it is on screen; the
// shell surfaces (tray menu, onboarding) carry the same policy in
// v2/shell/src/wifi-menu.ts, and settings/wifi-autoscan.ts is a
// synced copy of this file (the update-ui.ts pattern — the Fabric
// Settings bundle must not import from the reconciler tree).
//
// The CLI scan itself takes ~3 s, so the period is measured from
// the END of one scan to the start of the next: ~13 s between
// fresh lists, never a scan storm. A failed or busy/deferred scan
// (FAIL-BUSY, a connect in progress — the CLI refuses to scan
// then, see cmd_net_wifi_scan in v2/update/sevyn.c) backs off
// 10 s -> 20 s -> 40 s -> 60 s and keeps the list already shown;
// the next success resets the cadence. No surface scans while a
// connect it started is in flight, and the CLI gate covers a
// connect started elsewhere (another surface, a saved network
// retrying on its own).

export const WIFI_AUTOSCAN_INTERVAL_MS = 10000;
export const WIFI_AUTOSCAN_MAX_BACKOFF_MS = 60000;

// Delay before the next automatic scan: the plain interval after
// a success (failures === 0), doubling per consecutive failure,
// capped. Pure, so the policy is unit-testable.
export function wifiAutoscanDelayMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return WIFI_AUTOSCAN_INTERVAL_MS;
  const delay = WIFI_AUTOSCAN_INTERVAL_MS * 2 ** consecutiveFailures;
  return Math.min(delay, WIFI_AUTOSCAN_MAX_BACKOFF_MS);
}

// wpa_state values that mean a connect attempt is in flight. An
// automatic scan must never start in one of these — scanning
// mid-handshake is how a retrying saved network poisons the next
// connect (Jamaica / xfinitywifi, 2026-12-15). The CLI enforces
// the same gate; surfaces check first so they can stay silent.
export function wifiStateIsConnecting(state: string): boolean {
  return (
    state === "AUTHENTICATING" ||
    state === "ASSOCIATING" ||
    state === "ASSOCIATED" ||
    state === "4WAY_HANDSHAKE" ||
    state === "GROUP_HANDSHAKE"
  );
}

// One Networks-list row, as both Settings copies model it.
export interface WifiAutoscanNetwork {
  ssid: string;
  signal: number;
  secured: boolean;
  saved: boolean;
  // Scan AKM class ("enterprise" for 802.1X); absent on rows
  // built before the field existed.
  akm?: string;
}

export type WifiCaptiveState = "yes" | "no" | "unknown";

// The captive-portal verdict lines the CLI prints on connect,
// status (cached) and the `captive` probe: "captive: yes|no|
// unknown" + "portal: <url>|none". Unknown is honest: the probe
// could not conclude — never read as "no". Bare CLI output (the
// runCli shape), not an execAsync code-prefixed result.
export function parseWifiCaptive(out: string): {
  captive: WifiCaptiveState;
  portal: string | null;
} {
  let captive: WifiCaptiveState = "unknown";
  let portal: string | null = null;
  for (const line of out.split("\n")) {
    const t = line.trim();
    if (t.startsWith("captive: ")) {
      const v = t.slice(9).trim();
      captive = v === "yes" || v === "no" ? v : "unknown";
    }
    if (t.startsWith("portal: ")) {
      const v = t.slice(8).trim();
      portal = v && v !== "none" ? v : null;
    }
  }
  return { captive, portal };
}

// Merge a fresh scan into the list already on screen without
// churn: networks still in range keep their row position (signal
// jitter must not reshuffle the list under the user's finger),
// vanished networks drop out, and newly-seen networks append in
// scan order (strongest first among themselves). The first scan
// (prev empty) is the scan order unchanged.
export function mergeWifiNetworks<T extends { ssid: string }>(prev: T[], next: T[]): T[] {
  const nextBySsid = new Map(next.map((n) => [n.ssid, n]));
  const merged: T[] = [];
  for (const old of prev) {
    const fresh = nextBySsid.get(old.ssid);
    if (fresh) {
      merged.push(fresh);
      nextBySsid.delete(old.ssid);
    }
  }
  for (const fresh of next) {
    if (nextBySsid.has(fresh.ssid)) merged.push(fresh);
  }
  return merged;
}

// Whether two lists differ in anything a row shows (signal
// included: the row text updates in place, positions held by
// mergeWifiNetworks). An unchanged list is not re-set, so an
// automatic refresh never re-renders the pane for nothing.
export function wifiNetworksChanged(
  prev: WifiAutoscanNetwork[],
  next: WifiAutoscanNetwork[],
): boolean {
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.ssid !== b.ssid ||
      a.secured !== b.secured ||
      a.akm !== b.akm ||
      a.saved !== b.saved ||
      a.signal !== b.signal
    ) {
      return true;
    }
  }
  return false;
}
