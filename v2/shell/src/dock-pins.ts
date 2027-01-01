// SevynOS v2 — dock pins (Kevon, 2027-01-01).
//
// The dock no longer shows every installed app. A permanent
// Launcher tile sits first and opens the all-apps launcher;
// the dock itself shows the PINNED apps, plus any running
// unpinned app (so a running app always has a tile to focus
// or close — it leaves the dock when it stops). Right-click
// in the launcher (grid tile or search row) or on a dock tile
// adds/removes the pin.
//
// Pins persist as a JSON array of app ids in
// /data/.sevyn/dock-pins.json (order-store.ts read/write, the
// same shape as the dock order file). No file yet = the
// default pins (the preinstalled set, apps.ts). Once the user
// adds or removes anything the file exists and is the truth —
// including an empty array (Launcher-only dock is a valid
// choice; the launcher still reaches every app).
//
// Pure logic only (no host, no Sevyn global) so it is
// node-testable: test/dock-pins-test.js.

import { DEFAULT_DOCK_PIN_IDS, LAUNCHER_APP_ID } from "./apps";

/** The effective pin list: the stored ids when a pins file
 *  exists, else the defaults — either way filtered to apps
 *  that are actually installed, de-duplicated, order kept.
 *  The Launcher tile is never a pin. */
export function resolvePins(
  stored: readonly string[] | null,
  installedIds: readonly string[],
): string[] {
  const installed = new Set(installedIds);
  const source = stored ?? DEFAULT_DOCK_PIN_IDS;
  const seen = new Set<string>();
  const pins: string[] = [];
  for (const id of source) {
    if (id === LAUNCHER_APP_ID || seen.has(id) || !installed.has(id)) continue;
    seen.add(id);
    pins.push(id);
  }
  return pins;
}

export function isPinned(pins: readonly string[], appId: string): boolean {
  return pins.includes(appId);
}

/** Add (append — newest pin lands last) or remove a pin.
 *  Returns the new list; the input is not mutated. Pinning
 *  the Launcher tile or an uninstalled app is a no-op, as is
 *  adding an existing pin or removing an absent one. */
export function setPinned(
  pins: readonly string[],
  appId: string,
  pinned: boolean,
  installedIds: readonly string[],
): string[] {
  if (appId === LAUNCHER_APP_ID) return [...pins];
  if (pinned) {
    if (pins.includes(appId) || !installedIds.includes(appId)) return [...pins];
    return [...pins, appId];
  }
  return pins.filter((id) => id !== appId);
}
