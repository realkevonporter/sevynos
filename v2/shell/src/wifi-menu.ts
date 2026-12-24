// SevynOS v2 — the top-bar WiFi dropdown (macOS Wi-Fi menu model,
// in SevynOS's own design language).
//
// Clicking the WiFi icon in the top bar opens a Genesis inline menu
// listing the available networks (from a live scan): a Wi-Fi toggle,
// the current connection (marked), Known Networks (saved, in range)
// and Other Networks (unsaved, in range), each with signal strength
// and a "Secured" mark for locked networks, then Wi-Fi Settings….
// Picking a network connects (a password dialog appears when the
// network is secured and no password is stored).
//
// Genesis owns the menus (compositor draws them; the shell supplies
// contents only) — this is the same inline-menu path as the M6
// context menus (context-menu.ts): the opener registers a dispatch
// in the pending slot and Shell routes the inline pick to it.
// The icon slot renders a TEXT glyph in DejaVu Sans, which has no
// lock glyph (U+1F512 / U+1F511 / U+26BF all absent from the bundled
// font's cmap — verified), so the lock is conveyed as text
// ("· Secured" in the shortcut slot), not a glyph. The checkmark
// (✓ U+2713) IS in the font and marks the current connection.
//
// Menu width 280 (Genesis clamps 200–320); the anchor is the tray's
// right edge (surface width − topbar padX − menu width), below the
// 32px top bar — the ControlCenter panel's anchoring pattern.

import { tokens } from "../../rn/renderer/tokens";

export const WIFI_MENU_WIDTH = 280;

export const WIFI_TOGGLE_ITEM = "wifi-toggle";
export const WIFI_DISCONNECT_ITEM = "wifi-disconnect";
export const WIFI_SETTINGS_ITEM = "wifi-settings";
export const WIFI_SIGNIN_ITEM = "wifi-signin";
export const WIFI_NETWORK_PREFIX = "wifi-net:";

// One scanned network (the `sevyn net wifi scan` row:
// ssid, signal dBm, secured, akm). `saved` marks a network the
// supplicant already holds credentials for.
export interface WifiMenuNetwork {
  ssid: string;
  signal: number;
  secured: boolean;
  akm: string;
  saved: boolean;
}

// Parse a `sevyn net wifi scan` execAsync result ("<code>\n<out>",
// one "ssid\tsignal\tsecured\takm" line per network, strongest
// first). A non-zero code or an empty body is no networks.
export function parseWifiScan(raw: string): WifiMenuNetwork[] {
  const nl = raw.indexOf("\n");
  const out = nl < 0 ? "" : raw.slice(nl + 1);
  const found: WifiMenuNetwork[] = [];
  for (const line of out.split("\n")) {
    const parts = line.split("\t");
    if (parts.length >= 3 && parts[0]) {
      found.push({
        ssid: wifiDisplaySsid(parts[0]),
        signal: parseInt(parts[1], 10) || 0,
        secured: parts[2] === "secured",
        akm: parts.length >= 4 ? parts[3] : "unknown",
        saved: false,
      });
    }
  }
  return found;
}

// Parse a `sevyn net wifi saved` execAsync result: one saved SSID
// per line.
export function parseWifiSaved(raw: string): string[] {
  const nl = raw.indexOf("\n");
  const out = nl < 0 ? "" : raw.slice(nl + 1);
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export type WifiCaptiveState = "yes" | "no" | "unknown";

// The captive-portal verdict lines the CLI prints on connect,
// status (cached) and the `captive` probe: "captive: yes|no|
// unknown" + "portal: <url>|none". Unknown is honest: the probe
// could not conclude (offline, timeout) — never read as "no".
export function parseWifiCaptive(raw: string): {
  captive: WifiCaptiveState;
  portal: string | null;
} {
  // Accepts either an execAsync result ("<code>\n<out>" — the code
  // line never matches a verdict prefix) or the bare output.
  const out = raw;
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

// Parse a `sevyn net wifi status` execAsync result ("state: X\n
// ssid: Y\naddress: Z\ncaptive: ...\nportal: ..."). `radioOn` is
// false only when the state is literally "off" (the iface is
// down); `currentSsid` is null when not associated. The captive
// lines are the CLI's cached verdict (absent on an older CLI —
// unknown, no portal).
export function parseWifiStatus(raw: string): {
  radioOn: boolean;
  currentSsid: string | null;
  state: string;
  captive: WifiCaptiveState;
  portal: string | null;
} {
  const nl = raw.indexOf("\n");
  const out = nl < 0 ? "" : raw.slice(nl + 1);
  let state = "";
  let ssid = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("state: ")) state = line.slice(7).trim();
    if (line.startsWith("ssid: ")) ssid = line.slice(6).trim();
  }
  const { captive, portal } = parseWifiCaptive(raw);
  return {
    radioOn: state !== "off",
    currentSsid: ssid && ssid !== "none" ? ssid : null,
    state,
    captive,
    portal,
  };
}

// --- Automatic scanning (Kevon 2026-12-15) ----------------------
// A network that comes into range must appear in the list on its
// own, without a manual scan. Every visible list (tray menu,
// onboarding step; Settings has its synced copy of this policy in
// wifi-autoscan.ts) re-scans on this cadence while it is on
// screen. The CLI scan itself takes ~3 s, so the period is
// measured from the END of one scan to the start of the next:
// ~13 s between fresh lists, never a scan storm. A failed or
// busy/deferred scan (FAIL-BUSY, a connect in progress — the CLI
// refuses to scan then, see cmd_net_wifi_scan) backs off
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

// Whether two lists differ in anything a row shows. Signal is
// optional: the tray menu ignores it (a dBm wobble must not redraw
// the Genesis menu), the in-panel lists include it (the row text
// updates in place, positions held by mergeWifiNetworks).
export function wifiNetworksChanged<T extends WifiMenuNetwork>(
  prev: T[],
  next: T[],
  includeSignal: boolean,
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
      (includeSignal && a.signal !== b.signal)
    ) {
      return true;
    }
  }
  return false;
}

// The signal + lock text for a network row (the shortcut slot,
// right-aligned, muted): "-45 dBm" for open, "-45 dBm · Secured"
// for secured. "·" (U+00B7) is Latin-1 and in DejaVu Sans.
export function wifiNetworkShortcut(n: WifiMenuNetwork): string {
  if (n.akm === "enterprise") return n.signal + " dBm · Enterprise";
  return n.signal + " dBm" + (n.secured ? " · Secured" : "");
}

// Build the menu items for a scan. `available` is false when the
// scan failed (no wireless interface / radio off) — the menu then
// carries only the notice and Settings, never a toggle that could
// not work. The toggle is checked when the radio is on.
export function buildWifiMenuItems(
  networks: WifiMenuNetwork[],
  saved: string[],
  currentSsid: string | null,
  radioOn: boolean,
  available: boolean,
  captiveInfo?: { captive: WifiCaptiveState; portal: string | null },
): SevynMenuItem[] {
  const items: SevynMenuItem[] = [];
  if (!available) {
    items.push({
      id: "wifi-unavailable",
      label: "Wi-Fi unavailable",
      disabled: true,
    });
    items.push({ id: "wifi-sep-1", label: "", separator: true });
    items.push({ id: WIFI_SETTINGS_ITEM, label: "Wi-Fi Settings…" });
    return items;
  }
  items.push({
    id: WIFI_TOGGLE_ITEM,
    label: "Wi-Fi",
    checked: radioOn,
  });
  if (currentSsid) {
    items.push({
      id: WIFI_DISCONNECT_ITEM,
      label: "Disconnect from " + currentSsid,
    });
    // Captive portal: connected but the internet is behind a
    // sign-in page — the way through is one pick away, right
    // under Disconnect where the connection state lives.
    if (captiveInfo && captiveInfo.captive === "yes") {
      items.push({
        id: WIFI_SIGNIN_ITEM,
        label: "Sign in to " + currentSsid + "…",
      });
    }
  }
  items.push({ id: "wifi-sep-1", label: "", separator: true });
  const marked = networks.map((n) => ({
    ...n,
    saved: saved.indexOf(n.ssid) >= 0,
  }));
  const known = marked.filter((n) => n.saved);
  const other = marked.filter((n) => !n.saved);
  const row = (n: WifiMenuNetwork): SevynMenuItem => ({
    id: WIFI_NETWORK_PREFIX + n.ssid,
    label: n.ssid,
    checked: currentSsid === n.ssid,
    shortcut: wifiNetworkShortcut(n),
  });
  if (known.length > 0) {
    items.push({
      id: "wifi-section-known",
      label: "Known Networks",
      disabled: true,
    });
    for (const n of known) items.push(row(n));
  }
  if (other.length > 0) {
    items.push({
      id: "wifi-section-other",
      label: "Other Networks",
      disabled: true,
    });
    for (const n of other) items.push(row(n));
  }
  if (known.length === 0 && other.length === 0) {
    items.push({
      id: "wifi-none",
      label: "No networks found",
      disabled: true,
    });
  }
  items.push({ id: "wifi-sep-2", label: "", separator: true });
  items.push({ id: WIFI_SETTINGS_ITEM, label: "Wi-Fi Settings…" });
  return items;
}

// The menu's anchor: right-aligned to the tray (the ControlCenter
// panel's pattern), below the top bar.
export function wifiMenuAnchor(surfaceWidth: number): { x: number; y: number } {
  return {
    x: surfaceWidth - tokens.topbar.padX - WIFI_MENU_WIDTH,
    y: tokens.topbar.height,
  };
}

// Quote one CLI argument for the host tokenizer (double-quoted
// spans are one token; \" and \\ are unescaped) — the Settings
// q() helper, here for the shell's own connect commands.
export function q(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// The connect failure line to show the user. The CLI may print a
// "note: ... retrying once ..." line before the final verdict
// (Jamaica M3 stall, 2026-12-15: the Join dialog showed only that
// note — the first line — and hid why the retry also failed).
// Prefer the LAST "error:" line; exit 124 (host deadline kill)
// is an honest timeout; otherwise the last non-note line;
// otherwise the caller's fallback. A "note:" retry line is
// never the verdict.
export function wifiConnectError(
  out: string,
  fallback: string,
  code?: number,
): string {
  const lines = out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("error:")) return lines[i];
  }
  // Exit 124 = the host exec deadline SIGKILLed the CLI
  // (Jamaica ladder hang, 2026-12-16: output held only the
  // step-2 retry note, which the UI then showed as the final
  // message, looking like a hang forever). A note: is never
  // the verdict.
  if (code === 124)
    return "error: connect timed out — the attempt was cut short before it finished; try again";
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith("note:")) return lines[i];
  }
  return fallback;
}

// Hidden SSIDs arrive from wpa_cli as literal \x00 escapes;
// the CLI scan normalizes them, this is the UI-side guard so a
// raw escape row can never render (GF65 scan list, 2026-12-16).
export function wifiDisplaySsid(ssid: string): string {
  const stripped = ssid.replace(/\\x[0-9a-fA-F]{2}/g, "").trim();
  return stripped.length > 0 ? ssid : "Hidden network";
}

// Split an execAsync result ("<exit-code>\n<output>") into its
// code and output.
export function execResult(raw: string): { code: number; out: string } {
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  // 0 is a valid code — do not use `|| -1` (0 is falsy).
  const code = parseInt(raw.slice(0, nl), 10);
  return {
    code: Number.isNaN(code) ? -1 : code,
    out: raw.slice(nl + 1),
  };
}

// --- The pending slot (the context-menu.ts pattern) ------------
//
// One inline menu at a time: Genesis grabs input while a menu is
// open, so the shell's tray tap cannot fire for a second menu until
// the first dismisses. Shell routes inline picks to the
// context-menu dispatcher first, then this one.

interface PendingWifiMenu {
  onPick: (item: string) => void;
  onSettled: () => void;
}

let pending: PendingWifiMenu | null = null;

export function openWifiMenu(
  x: number,
  y: number,
  items: SevynMenuItem[],
  onPick: (item: string) => void,
  onSettled: () => void,
): boolean {
  const ok = Sevyn.openMenu({ items, x, y });
  Sevyn.log("MENU open wifi " + (ok ? "ok" : "failed"));
  if (ok) pending = { onPick, onSettled };
  return ok;
}

export function dispatchWifiMenuPick(item: string): boolean {
  const p = pending;
  pending = null;
  if (!p) return false;
  p.onPick(item);
  p.onSettled();
  return true;
}

// Is the Wi-Fi menu still open? The auto-refresh timer asks
// before re-scanning: a pick or dismiss clears the pending slot,
// and a closed menu must never be resurrected by a late scan.
export function wifiMenuIsOpen(): boolean {
  return pending !== null;
}

export function dismissWifiMenu(): void {
  const p = pending;
  pending = null;
  if (p) p.onSettled();
}
