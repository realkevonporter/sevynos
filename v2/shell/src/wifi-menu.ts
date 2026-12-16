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
        ssid: parts[0],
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

// Parse a `sevyn net wifi status` execAsync result ("state: X\n
// ssid: Y\naddress: Z"). `radioOn` is false only when the state is
// literally "off" (the iface is down); `currentSsid` is null when
// not associated.
export function parseWifiStatus(raw: string): {
  radioOn: boolean;
  currentSsid: string | null;
} {
  const nl = raw.indexOf("\n");
  const out = nl < 0 ? "" : raw.slice(nl + 1);
  let state = "";
  let ssid = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("state: ")) state = line.slice(7).trim();
    if (line.startsWith("ssid: ")) ssid = line.slice(6).trim();
  }
  return {
    radioOn: state !== "off",
    currentSsid: ssid && ssid !== "none" ? ssid : null,
  };
}

// The signal + lock text for a network row (the shortcut slot,
// right-aligned, muted): "-45 dBm" for open, "-45 dBm · Secured"
// for secured. "·" (U+00B7) is Latin-1 and in DejaVu Sans.
export function wifiNetworkShortcut(n: WifiMenuNetwork): string {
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
// Prefer the LAST "error:" line; otherwise the last non-empty
// line; otherwise the caller's fallback.
export function wifiConnectError(out: string, fallback: string): string {
  const lines = out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("error:")) return lines[i];
  }
  return lines.length > 0 ? lines[lines.length - 1] : fallback;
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

export function dismissWifiMenu(): void {
  const p = pending;
  pending = null;
  if (p) p.onSettled();
}
