// Genesis shell follow-ups (pin 79f20e41): the pure decisions
// behind the shell's consumers for the compositor capabilities
// merged in Genesis #76/#78/#80/#81/#83/#84. Everything here is
// host-free and node-testable (test/genesis-shell-test.js);
// Shell.tsx / Dock.tsx / ControlCenter.tsx wire it to Sevyn.*.

import { resolveAccent } from "./theme";

// The placement policy the shell sends at startup: new windows
// land centered (remembered per-app locations still restore
// regardless of policy — Genesis's rule).
export const PLACEMENT_POLICY = "center";

// Menu appearance (instant-apply): mode + the RESOLVED accent
// fill hex. The accent setting is a name ("violet"); sending the
// name as a color is the bug this builder exists to prevent —
// Genesis wants "#RRGGBB" and re-renders even an open menu.
export function menuAppearancePayload(
  mode: string,
  accentName: string,
): { mode: "light" | "dark"; accent: string } {
  const m = mode === "light" ? "light" : "dark";
  return { mode: m, accent: resolveAccent(accentName, m).fill };
}

// Backdrop-blur region helpers — RETAINED, NOT REGISTERED.
// Genesis blurs what is behind the output-space rect, but the
// shell is currently ONE Background layer surface (wallpaper +
// top bar + dock), so no compositor placement can put blur
// between the wallpaper and the dock/top-bar content inside
// that surface: registering these regions smeared the dock
// over its icons and stalled the cursor on the GF65
// (2026-12-13). Shell.tsx/Dock.tsx must not call
// Sevyn.setBackdropBlur until top bar/dock are their own layer
// surfaces; then these builders (same id replaces, per the
// bridge contract) are the registration geometry again.
export interface BlurRegion {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
}

export function topbarBlurRegion(
  surfaceWidth: number,
  topbarHeight: number,
): BlurRegion | null {
  if (!(surfaceWidth > 0) || !(topbarHeight > 0)) return null;
  return {
    id: "topbar",
    x: 0,
    y: 0,
    w: Math.round(surfaceWidth),
    h: Math.round(topbarHeight),
    // Genesis clamps radius to 1..64; the bar's corners are
    // square, so the minimum is the honest value.
    radius: 1,
  };
}

export function dockBlurRegion(
  pillLeft: number,
  pillTop: number,
  pillWidth: number,
  pillHeight: number,
  radius: number,
): BlurRegion | null {
  if (!(pillWidth > 0) || !(pillHeight > 0)) return null;
  return {
    id: "dock",
    x: Math.round(pillLeft),
    y: Math.round(pillTop),
    w: Math.round(pillWidth),
    h: Math.round(pillHeight),
    radius,
  };
}

// Dedupe: geometry effects re-run on every render; only a real
// rect change goes over the bridge.
export function sameBlurRegion(a: BlurRegion | null, b: BlurRegion | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.id === b.id &&
    a.x === b.x &&
    a.y === b.y &&
    a.w === b.w &&
    a.h === b.h &&
    a.radius === b.radius
  );
}

// Context-menu requests: the shell answers only the bare
// desktop (empty session + app id). A request naming an app
// window is that app's to answer (it registers its own
// "context" menu or handles the broadcast in its own host);
// the shell answering for another app would double-open.
export function shellAnswersContextMenu(ev: { session: string; appId: string }): boolean {
  return ev.session === "" && ev.appId === "";
}

// Tiling replies: {tiling, current, windows}. "" (no
// compositor) and garbage both parse to null — the surface
// hides honestly instead of guessing.
export interface TilingState {
  tiling: boolean;
  current: number;
}

export function parseTilingState(reply: string): TilingState | null {
  if (!reply) return null;
  try {
    const parsed = JSON.parse(reply);
    if (typeof parsed?.tiling !== "boolean") return null;
    return {
      tiling: parsed.tiling,
      current: typeof parsed.current === "number" ? parsed.current : 0,
    };
  } catch {
    return null;
  }
}

// Global-shortcut bindings for the Control Center consent
// surface: the bound entries of a bind/list reply, in reply
// order. Refused entries (reserved/conflict) carry bound:false
// and are not consent state, so they drop out here; the bind
// caller reads its own reply for refusals.
export interface ShortcutBinding {
  session: string;
  id: string;
  description: string;
  trigger: string;
}

export function parseShortcutBindings(reply: string): ShortcutBinding[] {
  if (!reply) return [];
  try {
    const parsed = JSON.parse(reply);
    if (!Array.isArray(parsed?.shortcuts)) return [];
    const out: ShortcutBinding[] = [];
    for (const s of parsed.shortcuts) {
      if (!s || s.bound !== true) continue;
      if (typeof s.session !== "string" || typeof s.id !== "string") continue;
      out.push({
        session: s.session,
        id: s.id,
        description: typeof s.description === "string" ? s.description : "",
        trigger: typeof s.trigger === "string" ? s.trigger : "",
      });
    }
    return out;
  } catch {
    return [];
  }
}

// Dock drag-out payload: dragging a tile out of the dock hands
// Genesis a server drag carrying the app identity, so a drop
// target (desktop, Files) can act on "this app". Copy only —
// the dock tile itself never moves out.
export function dockDragItems(
  appId: string,
  appName: string,
): { mime: string; data: string }[] {
  return [
    { mime: "application/x-sevyn-app", data: appId },
    { mime: "text/plain", data: appName },
  ];
}
