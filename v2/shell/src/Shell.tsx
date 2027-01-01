// SevynOS v2 M3 — the shell.
//
// Layout (1024x768):
//   top bar (32px): SevynOS logo (pressable — opens the system
//         menu, M5) + active-app name (bold, from the compositor's
//         focus-changed feed, M5) + live status tray
//   main area (flex 1): welcome view, or "Starting <app>…" after a launch
//   dock: floating Liquid Glass pill, centered, sized to its apps
//         (see Dock.tsx — macOS 27 style, no magnification)
//   right-clicking a dock tile opens that app's context menu
//         (M6: a Genesis-drawn menu via Sevyn.openMenu — Open /
//         Show / Open New Window / Close, each backed by a real
//         appd verb — no pin/unpin (no pin concept).
//
// The dock renders from appd's app list (the renderer's app store,
// useSyncExternalStore): the installed stock apps, with a running dot
// under each running app. Launching asks appd to spawn a sandboxed
// host for the app in its own window; "Starting…" shows until the
// LAUNCHED event (or a STOPPED/CRASHED for the same id) arrives.

import * as React from "react";
import { View, Text, Pressable, BlurView } from "./host";
import { Dock, type DockPosition } from "./Dock";
import { applyMinimizedChanged, type MinimizedWindow } from "./minimized";
import { Onboarding } from "./Onboarding";
import { ToastOverlay } from "./ToastOverlay";
import { AiButton } from "./AiButton";
import { AiQuickAsk } from "./AiQuickAsk";
import {
  APPS,
  LAUNCHER_APP,
  LAUNCHER_APP_ID,
  MINI_PLAYER_APP_ID,
  type ShellApp,
} from "./apps";
import {
  applyOrder,
  DOCK_ORDER_PATH,
  DOCK_PINS_PATH,
  moveItem,
  readOrder,
  writeOrder,
} from "./order-store";
import { isPinned, resolvePins, setPinned } from "./dock-pins";
import { StatusTray } from "./StatusTray";
import { WorkspaceIndicator } from "./WorkspaceIndicator";
import { Launcher } from "./Launcher";
import {
  BRIGHTNESS_FLOOR,
  ControlCenter,
  commitSystemBrightness,
  commitSystemVolume,
  normalizeMode,
  parseBrightness,
  parseVolume,
  type ShellMode,
} from "./ControlCenter";
import { Wallpaper } from "./Wallpaper";
import { DesktopIcons } from "./DesktopIcons";
import {
  normalizeWallpaperStyle,
  normalizeWallpaperColor,
  wallpaperVariantFor,
} from "./wallpaper-variants";
import { normalizeAccent } from "./icons";
import {
  SYSTEM_MENU,
  SYSTEM_MENU_ANCHOR,
  SYSTEM_MENU_ID,
  SYSTEM_MENU_ITEMS,
} from "./system-menu";
import {
  subscribeApps,
  getAppsSnapshot,
  subscribeStatus,
  getStatusSnapshot,
  getSurfaceSizeSnapshot,
  setContextMenuKeyHandler,
} from "../../rn/renderer/sevyn-renderer";
import { SevynAudio } from "../../rn/renderer/sevyn-audio";
import { tokens } from "../../rn/renderer/tokens";
import type { ContextMenuEvent } from "../../rn/renderer/sevyn-renderer";
import {
  openContextMenu,
  dispatchContextMenuPick,
  dismissContextMenu,
  INLINE_MENU_ID,
} from "./context-menu";
import {
  WIFI_AUTOSCAN_INTERVAL_MS,
  mergeWifiNetworks,
  openWifiMenu,
  dispatchWifiMenuPick,
  dismissWifiMenu,
  wifiAutoscanDelayMs,
  wifiMenuIsOpen,
  wifiNetworksChanged,
  buildWifiMenuItems,
  parseWifiScan,
  parseWifiSaved,
  parseWifiStatus,
  parseWifiCaptive,
  wifiMenuAnchor,
  wifiConnectError,
  execResult,
  q,
  WIFI_TOGGLE_ITEM,
  WIFI_DISCONNECT_ITEM,
  WIFI_SETTINGS_ITEM,
  WIFI_SIGNIN_ITEM,
  WIFI_NETWORK_PREFIX,
  type WifiMenuNetwork,
  type WifiCaptiveState,
} from "./wifi-menu";
import { WifiPasswordDialog } from "./WifiPasswordDialog";
import {
  NOTIFICATION_KEYS,
  readNotificationBadges,
} from "./notifications";
import { createLockTriggers, type LockTriggers } from "./lock-triggers";
import {
  moveIndex,
  useGamepadNav,
  type GamepadNavAction,
} from "./gamepad-nav";
import {
  PLACEMENT_POLICY,
  menuAppearancePayload,
  shellAnswersContextMenu,
} from "./genesis-shell";

// One `sevyn settings get` field: the CLI prints `key=value` (the
// same shape `sevyn update status` prints, read with parseField in
// the apps). Null when the call fails or the field is absent — the
// normalizers repair that to the default.
function readSetting(key: string): string | null {
  const raw = Sevyn.exec("sevyn settings get " + key);
  const nl = raw.indexOf("\n");
  if (nl < 0) return null;
  const m = raw.slice(nl + 1).match(new RegExp(key + "=([^\\s]+)"));
  return m ? m[1] : null;
}

// The check skip (piece 1): `sevyn onboarding skip` prints `skip=1`
// when the kernel cmdline carries a whole `sevyn.onboarding=0`
// token, else `skip=0`. Same "0\n" leading line as settings get —
// skip it before the match. Fail-safe: anything unparseable reads
// as no skip, so onboarding shows instead of being skipped.
function readSkip(): boolean {
  const raw = Sevyn.exec("sevyn onboarding skip");
  const nl = raw.indexOf("\n");
  if (nl < 0) return false;
  return raw.slice(nl + 1).trim() === "skip=1";
}

// Install intent (stick "Install SevynOS" GRUB entry): the entry
// boots a clean live session with sevyn.install=1 on the cmdline;
// `sevyn boot-mode` reports it as install=1 and the shell
// auto-opens the Installer once the desktop mounts. Same output
// shape as onboarding skip ("0\n" leading line, then key=value
// lines). Fail-safe: anything unparseable reads as no intent, so
// a normal boot never launches the Installer by mistake.
function readInstallIntent(): boolean {
  const raw = Sevyn.exec("sevyn boot-mode");
  const nl = raw.indexOf("\n");
  if (nl < 0) return false;
  return /(^|\n)install=1(\n|$)/.test(raw.slice(nl + 1));
}

// Dock position (dock fix slice C): `sevyn shell dock-position`
// prints `dockPosition=bottom|left|right` (the same key=value
// shape as settings get, "<rc>\n" leading line included).
// Anything else — a non-zero exit, a missing field, an unknown
// value (an old CLI without the verb) — parses to null, and the
// caller falls back to the `dockPosition` setting, then bottom.
export function parseDockPosition(raw: string): DockPosition | null {
  if (typeof raw !== "string" || !raw.startsWith("0\n")) return null;
  const m = raw.slice(2).match(/(^|\n)dockPosition=(bottom|left|right)(\n|$)/);
  return m ? (m[2] as DockPosition) : null;
}

// Null = unknown (verb and setting both unreadable): the sync
// keeps the position it already has rather than flipping the
// dock to the bottom on a transient exec failure.
function readDockPosition(): DockPosition | null {
  try {
    const fromVerb = parseDockPosition(Sevyn.exec("sevyn shell dock-position"));
    if (fromVerb) return fromVerb;
  } catch (e) {
    // Old CLI / exec refused: the setting below still applies.
  }
  try {
    const setting = readSetting("dockPosition");
    if (setting === "left" || setting === "right" || setting === "bottom") {
      return setting;
    }
  } catch (e) {
    // Stock shell: an unreadable setting changes nothing.
  }
  return null;
}

// One slot's liveness from `sevyn shell component status <slot>`:
// slot=/id=/enabled=/alive=/ready=/position= lines after the
// "<rc>\n" leading line. ready=1 means the host presented its
// first frame on the anchored layer surface — the only proof the
// component is actually on screen. Null = unknown: a non-zero
// exit (an old CLI without the verb), a thrown exec, or output
// missing either field. Unknown never kills a live component and
// never hides stock on its own; the watchdog keeps the previous
// state (see the registry sync in Shell).
export function parseComponentStatus(
  raw: string,
): { alive: boolean; ready: boolean } | null {
  if (typeof raw !== "string" || !raw.startsWith("0\n")) return null;
  const out = raw.slice(2);
  const alive = out.match(/(^|\n)alive=([01])(\n|$)/);
  const ready = out.match(/(^|\n)ready=([01])(\n|$)/);
  if (!alive || !ready) return null;
  return { alive: alive[2] === "1", ready: ready[2] === "1" };
}

function readComponentStatus(
  slot: string,
): { alive: boolean; ready: boolean } | null {
  try {
    return parseComponentStatus(
      Sevyn.exec("sevyn shell component status " + slot),
    );
  } catch (e) {
    return null;
  }
}

export function Shell(): React.ReactElement {
  const [launching, setLaunching] = React.useState<string | null>(null);
  // Menu bar + system menu (M5): the focused window, from the
  // compositor's broadcast focus-changed feed — null ids mean no
  // window is focused (the desktop). The display name is derived
  // during render (apps list lookup, else the window title), so
  // the handler only stores the event (a stable setter — no stale
  // closure over the apps list).
  const [focused, setFocused] = React.useState<{
    appId: string;
    title: string;
  } | null>(null);
  // Minimized windows (gap unit 36): folded from Genesis's
  // broadcast minimized-changed feed (see minimized.ts). The dock
  // renders one tile per entry right of its separator; the entry
  // leaves on restore and on close-while-minimized (Genesis emits
  // minimized:false for both).
  const [minimized, setMinimized] = React.useState<MinimizedWindow[]>([]);
  // Notification focus-restore: the last focused non-overlay app
  // (the banner must not steal keyboard focus from it) and the
  // pending deferred restore timer (see the onFocusChanged handler).
  const lastAppFocusRef = React.useRef<string>("");
  const focusRestoreTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // Menu-bar registration (M5): "ok" once the system menu is
  // registered; a failed attempt retries on the next render (the
  // compositor may not be up at the first mount) and logs only
  // on a change, so a down compositor logs once, not per render.
  const menuBarState = React.useRef<"pending" | "ok" | "failed">("pending");
  // Genesis shell follow-ups (pin 79f20e41): dedupe/retry state
  // for the bridge sends in the menu effect below — appearance
  // (last payload sent ok), placement + context-menu
  // registration (done flags). A failed send leaves the ref
  // untouched, so the next render retries (the compositor may
  // not be up at first mount). No top-bar blur region: see the
  // note in the menu effect below.
  const menuAppearanceRef = React.useRef<string>("");
  const placementPolicyRef = React.useRef(false);
  const contextMenuRegisteredRef = React.useRef(false);
  // Lock state from lock-subscribe: null until the snapshot
  // lands; the lock triggers read the cache once it exists and
  // fall back to polling isLocked() before that (or when the
  // subscription never lands).
  const lockStateRef = React.useRef<boolean | null>(null);
  // Control Center (polish surface (i)): the panel that hangs off
  // the control icon at the bar's right end. Opening it closes
  // the dock menu (and vice versa) — only one top panel is open
  // at a time.
  const [controlCenter, setControlCenter] = React.useState(false);
  // Custom shell components: enabled slot -> component id, LIVE
  // only. Stock dock/top-bar hide only once the component is
  // proven on screen — `sevyn shell component status <slot>`
  // reporting alive=1 AND ready=1 (first frame presented on the
  // anchored layer surface). A launch exit-0 alone proves
  // nothing: the host can die before its first frame, and hiding
  // stock on the launch ack is how a dead custom dock left the
  // desktop with no dock at all. The registry is POLLED, not read
  // once at mount: enabling a component (`sevyn shell component
  // apply`, Settings picker) or reverting (`sevyn shell reset`)
  // applies live, with no shell restart or reboot.
  //
  // Watchdog (dock fix slice C), all inside the 2 s sync:
  //   - live slot: status re-verified every tick. Dead or
  //     not-ready drops it from customSlots at once (stock
  //     returns immediately), logs the fallback, and relaunches
  //     after a 30 s backoff. Unknown status (exec failed, old
  //     CLI without the verb, unparseable output) keeps the
  //     previous state — a broken status read must never take
  //     the stock shell down with it.
  //   - new/changed id: launched into a PENDING state; stock
  //     stays visible until a tick sees alive+ready, which
  //     promotes it to live. Pending gets ~15 s of grace; past
  //     that it counts as a failed attempt (closed, 30 s backoff,
  //     stock throughout). If status NEVER parsed during the
  //     grace (old CLI), the launch ack is all there is, so the
  //     component promotes on it — the pre-watchdog behaviour,
  //     acceptable because the status verb ships in the same
  //     nightly as this shell.
  //   - dock position: read every tick; a change re-renders the
  //     stock dock at the new edge and close+relaunches a live
  //     (or pending) custom dock through the pending flow, so
  //     the stock dock at the new position covers the gap.
  const [customSlots, setCustomSlots] = React.useState<
    Record<string, string>
  >({});
  const customSlotsRef = React.useRef<Record<string, string>>({});
  // Last FAILED attempt per slot (launch refused, pending grace
  // expired, live component died): no relaunch for 30 s after it,
  // so a broken component cannot spam execs or logs.
  const componentLaunchRef = React.useRef<
    Record<string, { id: string; at: number }>
  >({});
  // Launched but not yet proven ready: slot -> id + launch time +
  // whether any status read parsed during the grace.
  const componentPendingRef = React.useRef<
    Record<string, { id: string; since: number; sawStatus: boolean }>
  >({});
  const [dockPosition, setDockPosition] = React.useState<DockPosition>(
    () => readDockPosition() ?? "bottom",
  );
  const dockPositionRef = React.useRef<DockPosition>(dockPosition);
  React.useEffect(() => {
    const closeComponent = (id: string): void => {
      try {
        Sevyn.exec("sevyn app close " + id);
      } catch (e) {
        // Already gone; stock is back either way.
      }
    };
    const sync = () => {
      try {
        const raw = Sevyn.exec("sevyn shell component list");
        if (!raw.startsWith("0\n")) return;
        const out = raw.slice(raw.indexOf("\n") + 1);
        const wanted: Record<string, string> = {};
        for (const line of out.split("\n")) {
          const eq = line.indexOf("=");
          if (eq < 0) continue;
          const slot = line.slice(0, eq);
          const id = line.slice(eq + 1).trim();
          if (!id || id === "stock") continue;
          wanted[slot] = id;
        }
        const now = Date.now();
        const prev = customSlotsRef.current;
        // Working copy of the live set: the position switch and
        // the watchdog drop slots from it as they close them, so
        // the cleanup pass below only closes what is still live
        // but no longer wanted.
        const live: Record<string, string> = { ...prev };
        const pending = componentPendingRef.current;
        const attempts = componentLaunchRef.current;
        // Dock position first: on a change the stock dock moves
        // at once, and a custom dock relaunches at the new edge
        // through the pending flow (stock covers the gap). The
        // backoff clears — a position switch is not a failure.
        const position = readDockPosition();
        if (position !== null && position !== dockPositionRef.current) {
          dockPositionRef.current = position;
          setDockPosition(position);
          const liveDock = live.dock;
          const pendingDock = pending.dock;
          if (liveDock || pendingDock) {
            closeComponent(liveDock ?? (pendingDock as { id: string }).id);
            delete live.dock;
            delete pending.dock;
            delete attempts.dock;
            Sevyn.log(
              "SHELL dock position=" + position + ", relaunching component",
            );
          }
        }
        const next: Record<string, string> = {};
        for (const slot of Object.keys(wanted)) {
          const id = wanted[slot];
          if (live[slot] === id) {
            // Watchdog: a live component must keep proving it.
            const status = readComponentStatus(slot);
            if (status === null || (status.alive && status.ready)) {
              next[slot] = id;
              if (status !== null) delete attempts[slot];
            } else {
              delete live[slot];
              delete pending[slot];
              attempts[slot] = { id, at: now };
              closeComponent(id);
              Sevyn.log(
                "SHELL component " + slot + "=" + id + " dead, stock fallback",
              );
            }
            continue;
          }
          const pend = pending[slot];
          if (pend && pend.id === id) {
            const status = readComponentStatus(slot);
            if (status !== null) pend.sawStatus = true;
            if (status !== null && status.alive && status.ready) {
              delete pending[slot];
              delete attempts[slot];
              next[slot] = id;
              Sevyn.log("SHELL component " + slot + "=" + id + " live");
            } else if (now - pend.since >= 15000) {
              delete pending[slot];
              if (!pend.sawStatus) {
                // Status never parsed (old CLI): promote on the
                // launch ack, the pre-watchdog behaviour.
                next[slot] = id;
                Sevyn.log("SHELL component " + slot + "=" + id + " live");
              } else {
                attempts[slot] = { id, at: now };
                closeComponent(id);
                Sevyn.log(
                  "SHELL component " +
                    slot +
                    "=" +
                    id +
                    " not ready, stock fallback",
                );
              }
            }
            // Still inside the grace: stock stays visible.
            continue;
          }
          if (pend) {
            // The wanted id changed under a pending launch.
            closeComponent(pend.id);
            delete pending[slot];
          }
          const attempt = attempts[slot];
          if (attempt && attempt.id === id && now - attempt.at < 30000) {
            continue;
          }
          const launch = Sevyn.exec("sevyn app launch " + id);
          if (launch.startsWith("0\n")) {
            // Pending, NOT live: stock hides only once a later
            // tick sees alive+ready.
            pending[slot] = { id, since: now, sawStatus: false };
          } else {
            attempts[slot] = { id, at: now };
            Sevyn.log(
              "SHELL component " +
                slot +
                "=" +
                id +
                " launch failed, stock fallback",
            );
          }
        }
        // Cleanup: live or pending components the registry no
        // longer wants (reverted, disabled, id changed) close,
        // and their backoff/pending state clears with them.
        for (const slot of Object.keys(live)) {
          if (wanted[slot] !== live[slot]) {
            closeComponent(live[slot]);
            delete attempts[slot];
            delete pending[slot];
          }
        }
        for (const slot of Object.keys(pending)) {
          if (wanted[slot] !== pending[slot].id) {
            closeComponent(pending[slot].id);
            delete pending[slot];
            if (!wanted[slot]) delete attempts[slot];
          }
        }
        const changed =
          Object.keys(next).length !== Object.keys(prev).length ||
          Object.keys(next).some((slot) => next[slot] !== prev[slot]);
        if (changed) {
          customSlotsRef.current = next;
          setCustomSlots(next);
        }
      } catch (e) {
        // Stock shell: a failed registry read changes nothing.
      }
    };
    sync();
    // Self-rescheduling setTimeout, not setInterval: the host
    // historically installed setTimeout / clearTimeout only (see
    // the hourly time-resync effect below), and calling the
    // then-undefined setInterval here threw inside this
    // effect at mount, taking the whole shell's input down with
    // it (nightly 7f8f426: cursor moved, every click dead).
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      if (stopped) return;
      sync();
      timer = setTimeout(tick, 2000);
    };
    timer = setTimeout(tick, 2000);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);
  // Mode (surface (i)): a re-render trigger only — bumping this
  // after writing the mode setting re-reads it immediately (the
  // shell re-reads settings on every render, like the wallpaper
  // and accent above).
  const [, setModeTick] = React.useState(0);
  // Dock right-click menu (M6): a Genesis menu is open, so the
  // dock drag stays off until it settles (pick or dismiss). The
  // open menu's dispatch lives in the context-menu module's
  // pending slot (Shell routes the pick there, below) — this flag
  // is only the drag gate.
  const [contextMenuOpen, setContextMenuOpen] = React.useState(false);
  // WiFi dropdown (wifi-menu.ts): the top-bar WiFi icon opens a
  // Genesis inline menu from a live scan. `wifiBusy` is the scan
  // in progress (the tray label reads "Scanning…" while it runs);
  // `wifiPasswordSsid` opens the password dialog for a secured
  // network with no stored password ("" = closed). The menu's
  // data lives in a ref — the pick handler reads it, and a pick
  // arrives after the render that opened the menu.
  const [wifiBusy, setWifiBusy] = React.useState(false);
  const [wifiPasswordSsid, setWifiPasswordSsid] = React.useState("");
  const [wifiPasswordEnterprise, setWifiPasswordEnterprise] = React.useState(false);
  const [wifiConnecting, setWifiConnecting] = React.useState(false);
  const [wifiMessage, setWifiMessage] = React.useState("");
  const wifiMenuData = React.useRef<{
    networks: WifiMenuNetwork[];
    radioOn: boolean;
    currentSsid: string | null;
    available: boolean;
    captive: WifiCaptiveState;
    portal: string | null;
  }>({
    networks: [],
    radioOn: true,
    currentSsid: null,
    available: false,
    captive: "unknown",
    portal: null,
  });
  // Automatic scanning while the dropdown is open (wifi-menu.ts
  // cadence): timer + consecutive-failure count for the backoff,
  // and ref mirrors of the busy/connecting flags so a timer tick
  // never reads them stale.
  const wifiBusyRef = React.useRef(false);
  const wifiConnectingRef = React.useRef(false);
  const wifiMenuTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const wifiMenuFailuresRef = React.useRef(0);
  // Dock order (gap unit 17): a re-render trigger only — bumping
  // this after a reorder re-reads the order file immediately (the
  // shell otherwise re-renders on app events).
  const [, setOrderTick] = React.useState(0);
  // AI sidebar (DESIGN.md §2.8, P9a): the sidebar lives in the
  // overlay process on its own Overlay layer surface — the shell
  // no longer renders it. The corner button opens it by SETting
  // the `ai.overlay` status key to "open"; the overlay SETs it back
  // to "closed" when the sidebar closes. The button hides while
  // the key reads "open". Opening it closes the Control Center —
  // the two panels overlap in the top-right corner.
  const aiStatus = React.useSyncExternalStore(subscribeStatus, getStatusSnapshot) as {
    "ai.overlay"?: string;
    "notifications.unread"?: string;
    "notifications.center"?: string;
    "notifications.focus"?: string;
    "notifications.newestUnread"?: string;
    "notifications.banner"?: string;
    "notifications.bannerEngaged"?: string;
    "notifications.badge"?: string;
  };
  const aiOpen = aiStatus["ai.overlay"] === "open";
  // Notifications (overlay-owned store): the unread total drives the
  // Messages dock badge + the bell dot; the newest unread room is
  // what a Messages dock click opens (mockup); Focus on shows the
  // moon instead of the bell.
  const unreadNotifications = Math.max(
    0,
    parseInt(aiStatus[NOTIFICATION_KEYS.unread] ?? "0", 10) || 0,
  );
  const notificationsFocusOn = aiStatus[NOTIFICATION_KEYS.focus] === "on";
  // S4 per-app badges (`sevyn notify badge --set`): the status key
  // carries "<appId>:<count>" as the change signal; the counts
  // themselves come from the badge store. Messages keeps the unread
  // total (its badge is the tray count, not an app-set number).
  const badgeSignal = aiStatus[NOTIFICATION_KEYS.badge] ?? "";
  const appBadges = React.useMemo(
    () => readNotificationBadges(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [badgeSignal],
  );
  const dockBadges = { ...appBadges, messages: unreadNotifications };
  const newestUnreadRoom = aiStatus[NOTIFICATION_KEYS.newestUnread] ?? "";
  // Quick Ask (redesign §8, fix #1): the transient popover above
  // the AI disc. The shell owns open/closed — the popover lives in
  // this process (the overlay only renders the sidebar) — and the
  // handoff closes it as it opens the sidebar, so the two never
  // overlap.
  const [quickAsk, setQuickAsk] = React.useState(false);
  function openSidebar() {
    setQuickAsk(false);
    setControlCenter(false);
    // One panel at a time (the shell's rule): opening the sidebar
    // closes the Notification Center, and the bell toggle closes the
    // sidebar (see the StatusTray handler below).
    Sevyn.setStatus(NOTIFICATION_KEYS.center, "closed");
    Sevyn.setStatus("ai.overlay", "open");
  }
  // Launcher (P3): the Spotlight panel / Launchpad grid. The
  // Launcher owns the query, the highlight, and the mode; the
  // shell owns open/closed (null = closed). Opening it closes the
  // Control Center + AI sidebar + any Genesis menu — only one top
  // panel is open at a time.
  const [launcher, setLauncher] = React.useState<null | {
    mode: "spotlight" | "grid";
  }>(null);
  // The toggle handlers (the launcher-requested bridge event and
  // the shell-focused chord below) read this ref, not the state,
  // so they never go stale. open/close sync it synchronously —
  // two Cmd+Space presses delivered before a re-render must
  // toggle twice, not both read "closed" and both open (gap
  // unit 21). The log lines are the JS-side observable for the
  // genesis-check §1f4 live-image proof, on real transitions
  // only (a mode switch while open is not a new open).
  const launcherRef = React.useRef(launcher);
  launcherRef.current = launcher;
  function openLauncher(mode: "spotlight" | "grid"): void {
    dismissContextMenu();
    Sevyn.closeMenu();
    setControlCenter(false);
    Sevyn.setStatus("ai.overlay", "closed");
    if (!launcherRef.current) Sevyn.log("LAUNCHER open mode=" + mode);
    launcherRef.current = { mode };
    setLauncher({ mode });
  }
  function closeLauncher(): void {
    if (launcherRef.current) Sevyn.log("LAUNCHER close");
    launcherRef.current = null;
    setLauncher(null);
  }
  // Game-controller navigation (gamepad-nav.ts): the dock tile the
  // dpad has selected, by app id (null = no pad selection — the
  // ring only appears once a pad actually drives). The launcher
  // registers its own handler in launcherGamepadRef while open;
  // the shell handler below forwards to it first.
  const [dockGamepadFocusId, setDockGamepadFocusId] = React.useState<
    string | null
  >(null);
  const dockGamepadFocusRef = React.useRef<string | null>(null);
  const launcherGamepadRef = React.useRef<
    ((action: GamepadNavAction) => boolean) | null
  >(null);
  // Onboarding gate (piece 2): the shell mounts the first-run
  // setup instead of the desktop until onboardingCompleted is "1"
  // — or the check skip flag is on the cmdline (every m-check
  // passes sevyn.onboarding=0; UEFI boots seed the flag instead).
  // Read once at mount, unconditionally: the hooks below must run
  // in the same order on every render.
  const [onboardingDone, setOnboardingDone] = React.useState(
    () => readSetting("onboardingCompleted") === "1" || readSkip(),
  );
  // Lock screen (P4): the triggers (lock-triggers.ts) — lock at
  // boot (D-L1) + idle auto-lock (D-L2). The module owns the
  // decisions; the shell wires the real host deps once at mount.
  // The boot check reads the MOUNT-time onboarding value (the []
  // effect's closure): an in-session onboarding completion
  // (onComplete below) must never lock — the user just typed the
  // passcode in setup, and the desktop mounts unlocked. The idle
  // poll reads the LIVE value through the ref: it stays quiet while
  // onboarding is showing, and starts once the desktop mounts.
  const onboardingDoneRef = React.useRef(onboardingDone);
  onboardingDoneRef.current = onboardingDone;
  const lockTriggersRef = React.useRef<LockTriggers | null>(null);
  if (lockTriggersRef.current === null) {
    lockTriggersRef.current = createLockTriggers({
      exec: (cmd) => Sevyn.exec(cmd),
      execAsync: (cmd) => Sevyn.execAsync(cmd),
      getIdleSecs: () =>
        typeof Sevyn.getIdleSecs === "function" ? Sevyn.getIdleSecs() : -1,
      // lock-subscribe cache first (Genesis pushes transitions);
      // polling is the fallback until the snapshot lands.
      isLocked: () =>
        lockStateRef.current ??
        (typeof Sevyn.isLocked === "function" ? Sevyn.isLocked() : null),
      setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
      clearTimeoutFn: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      log: (m) => Sevyn.log(m),
      nowMs: () => Date.now(),
    });
  }
  React.useEffect(() => {
    lockTriggersRef.current?.checkBootLock(onboardingDone);
    const stop = lockTriggersRef.current?.startIdlePoll(() => onboardingDoneRef.current);
    return () => stop?.();
    // Mount-once by design: the boot check must see the mount-time
    // onboarding value, and the poll arms once (its ticks re-read
    // the live state themselves).
  }, []);
  // Lock subscription (Genesis #81): register the handler first
  // so the snapshot event is not missed, then subscribe. The
  // cache feeds the lock triggers above; transitions are logged
  // (the consumption surface — Genesis and the lock client own
  // the lock itself, the shell never engages/disengages from an
  // event). A failed subscribe leaves the cache null and the
  // triggers keep polling isLocked().
  React.useEffect(() => {
    if (typeof Sevyn.onLockStateChanged !== "function") return;
    Sevyn.onLockStateChanged((ev) => {
      lockStateRef.current = ev.locked;
      Sevyn.log(
        "LOCK state " + (ev.locked ? "locked" : "unlocked") + " reason=" + ev.reason,
      );
    });
    if (typeof Sevyn.subscribeLockState === "function") {
      Sevyn.subscribeLockState();
    }
  }, []);
  // Install intent: on an "Install SevynOS" boot, open the
  // Installer as soon as the desktop is up (onboarding is skipped
  // by the entry's sevyn.onboarding=0, so onboardingDone is true
  // at mount; if a future entry ever runs onboarding first, this
  // waits for it). appd may still be coming up when the shell
  // mounts, so retry the launch for a few seconds instead of
  // firing once into a not-ready appd. Runs at most once per
  // session — closing the Installer must not reopen it.
  const installIntentRef = React.useRef<boolean | null>(null);
  if (installIntentRef.current === null) {
    installIntentRef.current = readInstallIntent();
  }
  const installerLaunchedRef = React.useRef(false);
  React.useEffect(() => {
    if (!onboardingDone || !installIntentRef.current) return;
    if (installerLaunchedRef.current) return;
    installerLaunchedRef.current = true;
    // Installer is not preinstalled (preinstalled-15): seed it from
    // the staged bundle outside pristine, install mode only.
    Sevyn.exec("sevyn app install /usr/share/sevyn/installer/installer.sevyn");
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tryLaunch = (): void => {
      attempts += 1;
      if (Sevyn.launchApp("installer")) {
        Sevyn.log("INSTALL intent: Installer auto-opened");
        return;
      }
      if (attempts < 15) {
        timer = setTimeout(tryLaunch, 1000);
      } else {
        Sevyn.log("INSTALL intent: Installer launch failed after retries");
      }
    };
    tryLaunch();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [onboardingDone]);
  // Hourly time resync (#134 follow-up): the old time service
  // re-synced every hour (DEFAULT_RESYNC_INTERVAL_MS); the v2
  // image init only syncs once at boot, so the shell owns the
  // recurring sync. Fire-and-forget, best-effort — a failed sync
  // never touches the UI, and the next hour retries. Off the JS
  // thread (execAsync), so an NTP round trip never freezes the
  // shell. The boot sync already covers the first sync, so the
  // first tick is an hour out.
  //
  // A self-rescheduling setTimeout, not setInterval: the host
  // (v2/rn/host/sevyn-rn-host.cc) installs setTimeout /
  // clearTimeout only — there is no setInterval in the shell's
  // runtime. The timer is unref'd where the runtime offers it
  // (Node, in the e2e harness) so a pending hour-long timer
  // doesn't keep a test process alive; the real host runs
  // forever anyway. (Same guarded-unref shape as the old
  // linux-*-service timers.)
  React.useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unref = (t: ReturnType<typeof setTimeout> | undefined): void => {
      if (typeof t === "object" && t !== null && "unref" in t) {
        (t as { unref: () => void }).unref();
      }
    };
    const arm = (): void => {
      timer = setTimeout(tick, 60 * 60 * 1000);
      unref(timer);
    };
    const tick = (): void => {
      if (stopped) return;
      void Sevyn.execAsync("sevyn time sync").catch(() => undefined);
      arm();
    };
    arm();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);
  // Suspend policy + resume recovery (2026-12-14). The compositor
  // owns suspend (lock grace, DPMS, /sys/power/state, relock) and,
  // on newer builds, idle-suspend + lid policy; the settings live
  // in `sevyn settings` (idleSuspendBatteryMins / idleSuspendAcMins
  // / lidAction) and `sevyn suspend-policy apply` pushes them over
  // the bridge. Apply once at boot, best-effort: a compositor
  // without the policy op refuses, the CLI says so honestly, and
  // boot never blocks on it — the settings stay saved for the
  // compositor that understands them. Settings re-applies on every
  // change, so this boot apply only covers a fresh compositor.
  React.useEffect(() => {
    void Sevyn.execAsync("sevyn suspend-policy apply")
      .then((raw) => {
        const { code } = execResult(raw);
        Sevyn.log(
          code === 0
            ? "SHELL suspend-policy applied"
            : "SHELL suspend-policy not applied (compositor may not support it yet)",
        );
      })
      .catch(() => undefined);
  }, []);
  // Resume detection: the host does not forward the compositor's
  // `resumed` event to the shell, so detect the wake here — a 5 s
  // self-rescheduling timer (the hourly-sync shape above; no
  // setInterval in this runtime) comparing Date.now() deltas.
  // Timers pause while the machine is suspended, so a tick that
  // lands far beyond its interval means the machine slept (or the
  // clock stepped). The threshold is generous (>30 s gap on a 5 s
  // timer) so a busy JS thread never trips it; a forward clock
  // step from time sync can, and that false positive is harmless
  // because both recovery verbs are idempotent best-effort, and
  // the log line names the gap either way. A backward step is
  // ignored. One resume fires once: the baseline resets on every
  // tick, so the gap is observed exactly once.
  //
  // On resume: `sevyn net resume` (wifi reassociate + DHCP renew
  // + announce) and `sevyn time sync` (the RTC/NTP re-sync; the
  // wall clock may be stale after a long sleep) run in parallel —
  // neither depends on the other, and a slow wifi reassociation
  // must not delay the clock fix.
  React.useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = Date.now();
    const unref = (t: ReturnType<typeof setTimeout> | undefined): void => {
      if (typeof t === "object" && t !== null && "unref" in t) {
        (t as { unref: () => void }).unref();
      }
    };
    const arm = (): void => {
      timer = setTimeout(tick, 5000);
      unref(timer);
    };
    const tick = (): void => {
      if (stopped) return;
      const now = Date.now();
      const gapMs = now - last;
      last = now;
      if (gapMs > 30000) {
        Sevyn.log("SHELL resumed gap=" + Math.round(gapMs / 1000) + "s");
        void Sevyn.execAsync("sevyn net resume")
          .then((raw) => {
            Sevyn.log("SHELL net resume code=" + execResult(raw).code);
          })
          .catch(() => undefined);
        void Sevyn.execAsync("sevyn time sync").catch(() => undefined);
      }
      arm();
    };
    arm();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);
  // Boot volume sync (Fix 3): statusd is the single source of truth
  // for the system volume, and the hardware Master is the level it
  // names — push statusd's volume into the hardware Master once at
  // boot, so the slider, the tray, and the speakers agree from the
  // first frame. statusd defaults to 100 and audiod unmutes the
  // hardware Master to 100, so on a fresh boot this is a no-op in
  // effect; the sync is what keeps the invariant when the stored
  // value ever differs (a persisted value, a restarted audiod).
  // One-shot: later volume changes come from the Control Center
  // slider, which already commits to hardware itself.
  // The host's status subscriber fills the snapshot asynchronously,
  // so if statusd hasn't answered yet at mount, sync on the first
  // push that carries a volume, then stop listening. A failure is
  // logged, never hidden — the slider keeps the statusd value.
  const volumeSyncedRef = React.useRef(false);
  // Volume keys (gap unit 25): the last key-committed value, so a
  // rapid repeat (hold-to-ramp) steps from the value just
  // committed, not from a status snapshot that has not caught up
  // with the statusd broadcast yet. Trusted for one second; after
  // that the snapshot is the truth again (a Control Center drag in
  // between must win). mutedFrom is the level mute stored, so
  // unmute restores it; it persists in the volumeMutedFrom setting
  // so a shell restart does not lose it.
  const volumeKeyRef = React.useRef<{
    value: number;
    mutedFrom: number;
    at: number;
  } | null>(null);
  // Brightness keys (gap unit 27): the volume-key rapid-repeat
  // guard shape — steps from the last key-committed value for
  // one second, then the status snapshot is the truth again.
  const brightnessKeyRef = React.useRef<{ value: number; at: number } | null>(null);
  React.useEffect(() => {
    const push = (raw: string | undefined): boolean => {
      if (volumeSyncedRef.current) return true;
      const n = raw == null ? NaN : parseFloat(raw);
      if (!Number.isFinite(n)) return false;
      volumeSyncedRef.current = true;
      const v = Math.max(0, Math.min(100, Math.round(n)));
      void SevynAudio.setHardwareVolume(v).catch((e: { code?: string }) => {
        Sevyn.log(
          "shell: boot volume sync " + v + " failed (" + (e?.code ?? "unknown") + ")",
        );
      });
      return true;
    };
    const snapshot = getStatusSnapshot() as { volume?: string };
    if (push(snapshot.volume)) return;
    const unsub = subscribeStatus(() => {
      if (push((getStatusSnapshot() as { volume?: string }).volume)) unsub();
    });
    return unsub;
  }, []);
  // Boot display apply (HDMI P5): the remembered display prefs
  // are the source of truth for the arrangement — apply them once
  // at startup so a re-plugged display comes back in the mode and
  // position the user picked. The compositor may not be up at the
  // first mount, so a failed apply retries on the next status
  // push (the same shape as the boot volume sync above). A failure
  // is logged, never hidden — the Settings → Displays section
  // re-applies on the next tap.
  const displayAppliedRef = React.useRef(false);
  React.useEffect(() => {
    const apply = (): boolean => {
      if (displayAppliedRef.current) return true;
      const mode = readSetting("displayMode") ?? "mirror";
      const side = readSetting("displaySide") ?? "right";
      if (!Sevyn.setDisplayMode(mode, side)) return false;
      displayAppliedRef.current = true;
      // Remembered primary (Genesis display-primary): re-apply
      // the Settings → Displays choice so the shell's layer
      // surface re-homes onto it at boot. Best-effort: a primary
      // that is not plugged in is logged, never blocking — the
      // host records the choice and re-homes on hotplug.
      const primary = readSetting("displayPrimary") ?? "";
      if (primary && typeof Sevyn.setDisplayPrimary === "function") {
        if (!Sevyn.setDisplayPrimary(primary)) {
          Sevyn.log("shell: boot display primary " + primary + " failed");
        }
      }
      const outputs = readSetting("displayOutputs") ?? "";
      if (outputs) {
        for (const pair of outputs.split(",")) {
          const eq = pair.indexOf("=");
          if (eq <= 0) continue;
          const x = pair.indexOf("x", eq + 1);
          if (x < 0) continue;
          const w = parseInt(pair.slice(eq + 1, x), 10);
          const h = parseInt(pair.slice(x + 1), 10);
          if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
            if (!Sevyn.setDisplayOutput(pair.slice(0, eq), w, h)) {
              Sevyn.log("shell: boot display apply " + pair.slice(0, eq) + " failed");
            }
          }
        }
      }
      return true;
    };
    if (apply()) return;
    const unsub = subscribeStatus(() => {
      if (apply()) unsub();
    });
    return unsub;
  }, []);
  const snap = React.useSyncExternalStore(subscribeApps, getAppsSnapshot);
  // appd's list is the source of truth; the built-in 12 are the
  // fallback when it is empty (appd down at first mount).
  const baseApps: ShellApp[] =
    snap.apps.length > 0
      ? snap.apps.map((a) => ({
          id: a.id,
          name: a.name,
          color: a.color,
          glyph: a.glyph,
          // Absent on old list lines: single-instance (the default).
          singleInstance: a.singleInstance !== false,
          iconLight: a.iconLight,
          iconDark: a.iconDark,
        }))
      : APPS;
  // Mini player (P6): the `music-mini-player` window is a real
  // appd app, but it is NOT a dock app — it is Music's floating
  // companion window, launched from Music's now-playing bar. This
  // filter is the one place that knows: everything the shell
  // surfaces below (dock, Launcher, desktop icons, Force Quit,
  // top-bar app name) reads `apps`, never `baseApps`, so the mini
  // player never gets a tile, a search hit, or a running dot. Its
  // window title ("Mini Player", from appd) is what the top bar
  // falls back to while it is focused.
  const dockApps = baseApps.filter((a) => a.id !== MINI_PLAYER_APP_ID);
  // Dock order (gap unit 17, audit #20): the persisted order, read
  // from the file on every render — the file is the source of truth,
  // so a reorder survives a relaunch; unknown ids append in default
  // order, stale ids drop. Same read-on-render pattern as the
  // wallpaper settings and the desktop re-list. `apps` is every
  // installed app (the launcher grid/search, top-bar name, launch
  // lookup); the dock itself shows `dockTiles` below.
  const apps: ShellApp[] = applyOrder(dockApps, readOrder(DOCK_ORDER_PATH), (a) => a.id);
  const running = new Set(snap.running);
  // Dock pins (Kevon, 2027-01-01): the dock shows the permanent
  // Launcher tile first, then the pinned apps in dock order, then
  // any running unpinned app (a running app always has a tile to
  // focus/close; it leaves when it stops). Pins read on every
  // render like the order; no pins file yet = the preinstalled
  // defaults (dock-pins.ts). Every installed app stays reachable
  // in the launcher, where right-click adds/removes the pin.
  const pins = resolvePins(
    readOrder(DOCK_PINS_PATH),
    apps.map((a) => a.id),
  );
  const pinnedApps = apps.filter((a) => isPinned(pins, a.id));
  const runningUnpinned = apps.filter(
    (a) => running.has(a.id) && !isPinned(pins, a.id),
  );
  const dockTiles: ShellApp[] = [LAUNCHER_APP, ...pinnedApps, ...runningUnpinned];

  // Mini player (P6): publish the mini-player window's state for
  // the Music app's toggle — "open" while the window is running,
  // "closed" once it stops. The Music app reads it through the
  // status snapshot (apps have no appd subscription); the
  // last-published ref keeps a re-render from re-broadcasting the
  // same value. The key flips when the window stops for any reason
  // — frame X, expand-to-full, crash — so the toggle never goes
  // stale.
  const miniPlayerOpen = running.has(MINI_PLAYER_APP_ID);
  const miniPlayerPublished = React.useRef<string | null>(null);
  React.useEffect(() => {
    const next = miniPlayerOpen ? "open" : "closed";
    if (miniPlayerPublished.current === next) return;
    miniPlayerPublished.current = next;
    Sevyn.setStatus("music.miniplayer", next);
  }, [miniPlayerOpen]);
  // Music window state, same publish pattern: the host's media
  // cleanup reads music.open when the MiniPlayer closes (keep
  // playing while Music is open; stop when neither surface is).
  const musicOpen = running.has("music");
  const musicPublished = React.useRef<string | null>(null);
  React.useEffect(() => {
    const next = musicOpen ? "open" : "closed";
    if (musicPublished.current === next) return;
    musicPublished.current = next;
    Sevyn.setStatus("music.open", next);
  }, [musicOpen]);

  const onLaunch = (appId: string) => {
    // The Launcher dock tile (Kevon, 2027-01-01): not an app —
    // it opens the all-apps launcher grid. (openLauncher is
    // defined above; the dock, gamepad select, and the tile's
    // context menu all funnel through here.)
    if (appId === LAUNCHER_APP_ID) {
      openLauncher("grid");
      return;
    }
    const app = apps.find((a) => a.id === appId);
    // Notifications (mockup): tapping Messages with unread mail opens
    // the newest unread thread — the room id rides the openRoom key
    // and Messages consumes it on mount/change (see Comms.tsx).
    if (appId === "messages" && newestUnreadRoom !== "") {
      Sevyn.setStatus(NOTIFICATION_KEYS.openRoom, newestUnreadRoom);
    }
    if (running.has(appId)) {
      // Already running: a single-instance app is focused (its
      // window is raised above the shell); a multi-instance app
      // opens a new window. Focusing a running multi-instance app
      // is the dock menu's Show item (gap unit 12), not the click.
      if (app && app.singleInstance) {
        Sevyn.focusApp(appId);
      } else if (Sevyn.launchApp(appId)) {
        setLaunching(appId);
      }
      return;
    }
    // Only claim "Starting…" when appd accepted the launch.
    if (Sevyn.launchApp(appId)) setLaunching(appId);
  };

  // Dock pins (Kevon, 2027-01-01): add/remove a dock app,
  // persisted to the pins file and re-rendered from it (the
  // order tick doubles as the pins re-render trigger — both
  // files are read on every render). The Launcher tile itself
  // can never be pinned or removed (dock-pins.ts refuses it),
  // so access to every app is never lost.
  function setDockPinned(appId: string, pinned: boolean): void {
    const next = setPinned(
      pins,
      appId,
      pinned,
      apps.map((a) => a.id),
    );
    writeOrder(DOCK_PINS_PATH, next);
    Sevyn.log("DOCK " + (pinned ? "pin " : "unpin ") + appId);
    setOrderTick((t) => t + 1);
  }

  // The Add/Remove item shared by the dock tile menu and the
  // launcher app menu (mockup: Add to Dock / Remove from Dock).
  function pinMenuItem(app: ShellApp): SevynMenuItem {
    return isPinned(pins, app.id)
      ? { id: "remove-from-dock", label: "Remove from Dock" }
      : { id: "add-to-dock", label: "Add to Dock" };
  }

  // Dock right-click menu (M6): the items are only actions that
  // exist today for the app, backed by real appd verbs (LAUNCH /
  // FOCUS via Sevyn.launchApp / focusApp, CLOSE via
  // `sevyn app close <id>`), plus Add/Remove from Dock (pins,
  // above). The Launcher tile's menu is Open only — it stays.
  // Genesis reports the pick by id — no onSelect here (the M4
  // wire model) — so dispatchDockMenuPick maps the id back to
  // the action.
  //   - not running: Open — launches it (same as a dock click).
  //   - running, single-instance: Show — focuses its window.
  //     (A dock click does the same; the menu names the verb.)
  //     — plus Close, which stops the app.
  //   - running, multi-instance: Show — focuses the newest window
  //     — plus Open New Window, which launches another instance
  //     (the dock click's behaviour for a running multi-instance
  //     app, split out so both verbs are reachable) — plus Close.
  function dockMenuItems(app: ShellApp): SevynMenuItem[] {
    if (app.id === LAUNCHER_APP_ID) {
      return [{ id: "open", label: "Open Launcher" }];
    }
    const pin = pinMenuItem(app);
    if (!running.has(app.id)) {
      return [pin, { id: "open", label: "Open " + app.name }];
    }
    const show: SevynMenuItem = {
      id: "show",
      label: "Show " + app.name,
    };
    // Close stops every instance of the app through the CLI verb;
    // the shell learns it stopped from appd's STOPPED event, which
    // clears the running dot. (Sevyn.closeApp() closes the shell's
    // own app, not another app, so it cannot back this item.)
    const close: SevynMenuItem = {
      id: "close",
      label: "Close",
    };
    if (app.singleInstance) return [pin, show, close];
    return [
      pin,
      show,
      {
        id: "new-window",
        label: "Open New Window",
      },
      close,
    ];
  }

  // The dock menu's pick dispatch: the item id from the Genesis
  // menu-picked event, for the app the menu was opened for.
  function dispatchDockMenuPick(app: ShellApp, item: string): void {
    switch (item) {
      case "open":
      case "new-window":
        onLaunch(app.id);
        break;
      case "show":
        Sevyn.focusApp(app.id);
        break;
      case "close":
        Sevyn.exec("sevyn app close " + app.id);
        break;
      case "add-to-dock":
        setDockPinned(app.id, true);
        break;
      case "remove-from-dock":
        setDockPinned(app.id, false);
        break;
      default:
        break;
    }
  }

  function onDockTileContextMenu(appId: string, ev: ContextMenuEvent): void {
    // Dock tiles first (the Launcher tile is not in `apps`), then
    // every installed app (a minimized tile's app).
    const app =
      dockTiles.find((a) => a.id === appId) ?? apps.find((a) => a.id === appId);
    if (!app) return;
    setControlCenter(false);
    const ok = openContextMenu(
      "dock",
      ev.nativeEvent.x,
      ev.nativeEvent.y,
      dockMenuItems(app),
      (item) => dispatchDockMenuPick(app, item),
      () => setContextMenuOpen(false),
    );
    if (ok) setContextMenuOpen(true);
  }

  // Launcher app right-click (Kevon, 2027-01-01): every installed
  // app in the grid (and every app search row) offers Add to
  // Dock / Remove from Dock, plus Open. Pinning keeps the
  // launcher open — the tile's check badge updates in place;
  // Open launches and closes, like a tile tap.
  function onLauncherAppContextMenu(appId: string, ev: ContextMenuEvent): void {
    const app = apps.find((a) => a.id === appId);
    if (!app) return;
    const ok = openContextMenu(
      "launcher-app",
      ev.nativeEvent.x,
      ev.nativeEvent.y,
      [pinMenuItem(app), { id: "open", label: "Open " + app.name }],
      (item) => {
        if (item === "add-to-dock") setDockPinned(app.id, true);
        else if (item === "remove-from-dock") setDockPinned(app.id, false);
        else if (item === "open") {
          onLaunch(app.id);
          closeLauncher();
        }
      },
      () => setContextMenuOpen(false),
    );
    if (ok) setContextMenuOpen(true);
  }

  // Dock reorder (gap unit 17, audit #20): persist the new order
  // and re-render from the file. A drop back on its own slot is a
  // no-op — nothing is written or logged.
  function onDockReorder(appId: string, toIndex: number): void {
    // toIndex is a dock-tile index (Launcher fixed at 0, so
    // toIndex >= 1 — Dock clamps it). The persisted order is the
    // reordered dock apps first, then the remaining installed
    // apps in their current order, so the launcher grid order
    // only changes where the dock order did.
    const tileIds = dockTiles.slice(1).map((a) => a.id);
    const fromIndex = tileIds.indexOf(appId);
    const toTileIndex = toIndex - 1;
    if (fromIndex < 0 || fromIndex === toTileIndex) return;
    const moved = moveItem(tileIds, fromIndex, toTileIndex);
    const rest = apps.map((a) => a.id).filter((id) => !moved.includes(id));
    writeOrder(DOCK_ORDER_PATH, [...moved, ...rest]);
    // The m9-check assertion line: one per reorder.
    Sevyn.log("DOCK reorder " + appId + " to " + toIndex);
    setOrderTick((t) => t + 1);
  }

  const app = launching ? apps.find((a) => a.id === launching) : undefined;
  // "Starting…" is derived, not cleared: it shows while the launch
  // is outstanding — the app is neither running yet nor already
  // stopped/crashed for this id. Once LAUNCHED arrives the window is
  // up and the welcome text returns. (A second launch of an app that
  // just stopped shows no "Starting…" flash — the window opens
  // anyway; the running dot is the feedback.)
  const showStarting =
    !!app &&
    !running.has(launching as string) &&
    !(
      snap.lastEvent &&
      (snap.lastEvent.kind === "STOPPED" || snap.lastEvent.kind === "CRASHED") &&
      snap.lastEvent.id === launching
    );

  // Wallpaper: re-read on every render; Settings publishes
  // `settings.changed` after each write and the status
  // subscription above re-renders the shell, so a style picked
  // in Settings applies instantly while Settings stays open (S2).
  const wallpaperStyle = normalizeWallpaperStyle(readSetting("wallpaperStyle"));
  const wallpaperColor = normalizeWallpaperColor(readSetting("wallpaperColor"));
  // Onboarding (OB-1): first-run setup always paints over the
  // frost wallpaper (the mockup's forest scene,
  // wallpaper-variants.ts), not the stored style — the stored
  // style applies once setup completes and the desktop mounts.
  // The wallpaper stays outside the gate either way, so the
  // onboarding panel tints over it.
  const wallpaperStyleForPaint = onboardingDone ? wallpaperStyle : "frost";
  const variant = wallpaperVariantFor(wallpaperStyleForPaint, wallpaperColor);
  // Accent (folder/file icon colour): re-read on every render,
  // instant via `settings.changed` like the wallpaper above.
  const accent = normalizeAccent(readSetting("accent"));
  // Mode (surface (i)): the `mode` setting (dark default, light |
  // dark — sevyn.c, unconsumed until this PR). The Control Center's
  // segmented control writes it; the top bar glass, wordmark, tray,
  // panel, and (RN shell slice 1) the dock glass all read it here.
  const mode: ShellMode = normalizeMode(readSetting("mode"));

  function onModeChange(next: ShellMode): void {
    Sevyn.exec("sevyn settings set mode " + next);
    // Instant live-apply (S2): apps re-read theme on this push.
    Sevyn.setStatus("settings.changed", "mode=" + next + ":" + Date.now());
    setModeTick((t) => t + 1);
  }

  // Accent (Slice 2 Control Center picker): same shape as mode —
  // persist the setting, push settings.changed so the shell and
  // apps retheme live, and tick so this render re-reads it.
  function onAccentChange(name: string): void {
    Sevyn.exec("sevyn settings set accent " + name);
    Sevyn.setStatus("settings.changed", "accent=" + name + ":" + Date.now());
    setModeTick((t) => t + 1);
  }

  // Active-app name for the top bar (M5): the focused app's
  // display name from the app list; the window title when the app
  // id is not a known app; null on the desktop (no focused
  // window — the wordmark alone stands for the shell).
  const activeAppName =
    focused && focused.appId !== ""
      ? (apps.find((a) => a.id === focused.appId)?.name ??
        (focused.title !== "" ? focused.title : null))
      : null;

  // System actions (M5 menu + P3 Launcher): the system-menu pick
  // switch, factored out so the Launcher's action results dispatch
  // through the SAME handlers as the logo menu — not a second copy.
  // The action ids are the SYSTEM_MENU_ITEMS ids.
  function dispatchSystemAction(item: string): void {
    switch (item) {
      case SYSTEM_MENU_ITEMS.about:
        // A real toplevel window in its own host process (`sevyn
        // dialog about`): the dialog can no longer live in the
        // shell — the shell's Background layer surface is never
        // raisable, so an in-shell About stayed beneath every app
        // window (Issue 5). The verb detaches, so the exec returns
        // at once; the dialog closes itself.
        Sevyn.exec("sevyn dialog about");
        break;
      case SYSTEM_MENU_ITEMS.settings:
        onLaunch("settings");
        break;
      case SYSTEM_MENU_ITEMS.appStore:
        onLaunch("store");
        break;
      case SYSTEM_MENU_ITEMS.forceQuit:
        // Same toplevel-window path as About above.
        Sevyn.exec("sevyn dialog force-quit");
        break;
      case SYSTEM_MENU_ITEMS.restart:
        Sevyn.exec("sevyn reboot");
        break;
      case SYSTEM_MENU_ITEMS.shutdown:
        Sevyn.exec("sevyn poweroff");
        break;
      case SYSTEM_MENU_ITEMS.lock:
        // Locks now; fails (exit 1) when no passcode is set —
        // the lock screen requires one by design (P2).
        Sevyn.exec("sevyn lock");
        break;
      default:
        break;
    }
  }

  // Desktop context menu (Genesis #76): registered under
  // Genesis's "context" id, so a bare-desktop right-click opens
  // it at the pointer; the same items answer a
  // context-menu-requested fallback inline. Only real actions:
  // Files, Settings, Lock — the desktop-icon menu (cut/copy/
  // paste/new folder) stays DesktopIcons' own inline menu.
  const DESKTOP_CONTEXT_ITEMS: SevynMenuItem[] = [
    { id: "open-files", label: "Open Files" },
    { id: "settings", label: "Settings…" },
    { id: "sep-lock", label: "", separator: true },
    { id: "lock", label: "Lock Screen" },
  ];
  function dispatchDesktopContextPick(item: string): void {
    switch (item) {
      case "open-files":
        onLaunch("files");
        break;
      case "settings":
        onLaunch("settings");
        break;
      case "lock":
        Sevyn.exec("sevyn lock");
        break;
      default:
        break;
    }
  }

  // Menu bar + system menu (M5): register the handlers and the
  // system menu. The effect runs after every render (no deps):
  // the pick handler closes over the current render's apps /
  // running / onLaunch, so re-registering keeps it fresh —
  // registration is a local function assignment, no bridge
  // traffic. The menu BAR registration is bridge traffic, so it
  // runs once (the ref above); a failed attempt retries on the
  // next render. The focus handler only stores the event — the
  // name is derived during render, so it never goes stale.
  React.useEffect(() => {
    Sevyn.onMenuPick((ev) => {
      // Inline picks (M6): a Genesis context menu — dock or
      // desktop — routes through the context-menu module's pending
      // slot. A pick with nothing pending is stale (Genesis
      // dismissed first) and is ignored. The WiFi dropdown is the
      // second inline menu (wifi-menu.ts): its dispatch is tried
      // after the context menu's — only one inline menu can be
      // open at a time (Genesis grabs input), so the two slots are
      // never both populated.
      if (ev.menu === INLINE_MENU_ID) {
        if (dispatchContextMenuPick(ev.item)) {
          Sevyn.log("MENU pick inline " + ev.item);
        } else if (dispatchWifiMenuPick(ev.item)) {
          Sevyn.log("MENU pick wifi " + ev.item);
        }
        return;
      }
      // Registered desktop context menu pick (Genesis opens the
      // "context" menu itself on a bare-desktop right-click).
      if (ev.menu === "context") {
        Sevyn.log("MENU pick context " + ev.item);
        dispatchDesktopContextPick(ev.item);
        return;
      }
      if (ev.menu !== SYSTEM_MENU_ID) return;
      Sevyn.log("MENU pick system " + ev.item);
      dispatchSystemAction(ev.item);
    });
    // Context-menu request fallback (Genesis #76): no registered
    // "context" menu for the owner, so Genesis broadcasts the
    // request with the pointer anchor. The shell answers only
    // the bare desktop (empty session/app) with the desktop
    // items inline; an app frame's request is that app's to
    // answer in its own host.
    if (typeof Sevyn.onContextMenuRequested === "function") {
      Sevyn.onContextMenuRequested((ev) => {
        if (!shellAnswersContextMenu(ev)) return;
        Sevyn.log("MENU context requested desktop");
        openContextMenu(
          "desktop-genesis",
          ev.x,
          ev.y,
          DESKTOP_CONTEXT_ITEMS,
          dispatchDesktopContextPick,
          () => setContextMenuOpen(false),
        );
      });
    }
    Sevyn.onFocusChanged((ev) => {
      setFocused({ appId: ev.appId, title: ev.title });
      // Publish the focused app for the overlay's banner suppression
      // (no message banner while Messages is focused — the user sees
      // the message live there). statusd dedupes identical values,
      // so a repeated SET is a no-op broadcast.
      Sevyn.setStatus(NOTIFICATION_KEYS.focusedApp, ev.appId);
      if (ev.appId !== "" && ev.appId !== "sevyn-ai-overlay") {
        lastAppFocusRef.current = ev.appId;
      }
      if (ev.appId === "sevyn-ai-overlay") {
        // The overlay took keyboard focus. Correct while the sidebar
        // or the Center is open (deliberate interaction) — but a
        // banner appearing must not steal focus from the app the user
        // is typing in. Restore the previous app after a short delay,
        // and re-check at fire time: if the user has since pressed
        // into the banner (replying), the engaged key is set and the
        // restore is skipped so typing reaches the reply box.
        if (focusRestoreTimerRef.current !== null) {
          clearTimeout(focusRestoreTimerRef.current);
        }
        focusRestoreTimerRef.current = setTimeout(() => {
          focusRestoreTimerRef.current = null;
          const snap = getStatusSnapshot() as {
            "ai.overlay"?: string;
            "notifications.center"?: string;
            "notifications.banner"?: string;
            "notifications.bannerEngaged"?: string;
          };
          if (snap["ai.overlay"] === "open") return;
          if (snap[NOTIFICATION_KEYS.center] === "open") return;
          if (snap[NOTIFICATION_KEYS.banner] !== "1") return;
          if (snap[NOTIFICATION_KEYS.bannerEngaged] === "1") return;
          const prev = lastAppFocusRef.current;
          if (prev) Sevyn.focusApp(prev);
        }, 100);
      }
    });
    // Minimized windows (gap unit 36): Genesis broadcasts
    // minimized-changed on every minimize/restore/close-while-
    // minimized; fold it into the dock's minimized section. The
    // fold returns the same array for a no-op event, so a duplicate
    // costs no render.
    Sevyn.onMinimizedChanged((ev) => {
      setMinimized((current) => applyMinimizedChanged(current, ev));
    });
    // A Genesis context menu dismissed without a pick
    // (click-away, Esc, Tab): clear the pending dispatch so a
    // later pick cannot run a dead menu's action. The WiFi
    // dropdown's slot clears the same way.
    Sevyn.onMenuDismiss((ev) => {
      if (ev.menu !== INLINE_MENU_ID) return;
      dismissContextMenu();
      dismissWifiMenu();
    });
    // Global Cmd+Space (C10 follow-up, Genesis #64): the
    // compositor swallows the chord wherever focus is and sends
    // `launcher-requested` over the bridge. The toggle is the
    // same as the shell-focused chord below — it closes over
    // launcherRef, so it never goes stale. The chord effect below
    // stays as the shell-focused path; this is the app-focused
    // path. Typing behavior is deliberate (gap unit 21): the
    // chord is a lock-style bypass, not an app-wins chord, so
    // Cmd+Space while typing in a focused text field opens the
    // launcher and inserts nothing (macOS Spotlight behavior);
    // bare Space still types, and Ctrl+arrows keep the app-wins
    // text-input arm. Genesis owns the chord (keybindings.rs
    // registry row super+space); this handler only toggles.
    Sevyn.onLauncherRequested(() => {
      if (launcherRef.current) closeLauncher();
      else openLauncher("spotlight");
    });
    // Lock keys (Genesis C10): the compositor swallows
    // Ctrl-Cmd-Q / Super+L wherever focus is and sends
    // `lock-requested` over the bridge. Engaging is the same verb
    // the system menu's Lock item runs: `sevyn lock` engages only
    // when a passcode is set and exits 1 with no record, so a
    // press with no passcode set does nothing.
    Sevyn.onLockRequested(() => {
      Sevyn.log("LOCK requested");
      Sevyn.exec("sevyn lock");
    });
    // Screenshot key (gap unit 24): Print anywhere — the
    // compositor swallows it and sends `screenshot-requested`
    // (never while locked). The shell runs unit 23's
    // `sevyn screenshot`, the one screenshot implementation (it
    // owns the /data/photos naming and inherits the
    // sensitive-surface refusal); the log line is the v1 feedback
    // until notifications (unit 28) can carry a toast.
    Sevyn.onScreenshotRequested(() => {
      void Sevyn.execAsync("sevyn screenshot").then((raw) => {
        const code = parseInt(raw.split("\n")[0], 10);
        const m = raw.match(/path=(\S.*)/);
        if (code === 0 && m) Sevyn.log("SCREENSHOT saved " + m[1].trim());
        else Sevyn.log("SCREENSHOT failed exited " + code);
      });
    });
    // Volume keys (gap unit 25): XF86 raise/lower/mute anywhere —
    // even while locked or typing; Genesis swallows them and
    // sends `volume-key`. The shell owns the arithmetic because it
    // owns the status snapshot; the commit is the Control
    // Center's shared two-write shape (statusd + hardware
    // Master). Step +-5, clamped 0..100. Mute stores the previous
    // level (volumeMutedFrom setting, so it survives a shell
    // restart) and sets 0; unmute restores it (50 if none/invalid);
    // raise while muted unmutes to previous+step (macOS); lower
    // while muted stays muted. The log line is the v1 feedback —
    // the OSD is unit 30 and will subscribe to the same status
    // change.
    Sevyn.onVolumeKey((key) => {
      const snap = parseVolume((getStatusSnapshot() as { volume?: string }).volume);
      const prev = volumeKeyRef.current;
      const current = prev && Date.now() - prev.at < 1000 ? prev.value : snap;
      let mutedFrom = prev
        ? prev.mutedFrom
        : parseInt(readSetting("volumeMutedFrom") ?? "0", 10);
      if (!Number.isFinite(mutedFrom) || mutedFrom < 1 || mutedFrom > 100) mutedFrom = 0;
      let next: number;
      if (key === "mute") {
        if (current > 0) {
          mutedFrom = current;
          next = 0;
        } else {
          next = mutedFrom > 0 ? mutedFrom : 50;
          mutedFrom = 0;
        }
      } else if (key === "up") {
        const base = current === 0 && mutedFrom > 0 ? mutedFrom : current;
        next = Math.min(100, base + 5);
        mutedFrom = 0;
      } else {
        next = current === 0 && mutedFrom > 0 ? 0 : Math.max(0, current - 5);
        if (next > 0) mutedFrom = 0;
      }
      if (!prev || prev.mutedFrom !== mutedFrom) {
        void Sevyn.execAsync("sevyn settings set volumeMutedFrom " + mutedFrom);
      }
      volumeKeyRef.current = { value: next, mutedFrom, at: Date.now() };
      commitSystemVolume(next, "volume-key");
      // OSD (gap unit 30): hardware-key steps show the pill; a
      // Control Center drag does not (the slider already shows
      // the value). "<pct>:<nonce>" so a repeat step to the same
      // value still broadcasts and resets the hide timer.
      Sevyn.setStatus("volume.osd", next + ":" + Date.now());
      Sevyn.log("VOLUME key=" + key + " value=" + next);
    });
    // Brightness keys (gap unit 27): XF86 MonBrightness up/down
    // anywhere — even while locked or typing; Genesis swallows
    // them and sends `brightness-key`. Step +-5 (matching volume),
    // clamped at the unit-26 floor..100, committed through the
    // Control Center's shared brightness commit. No backlight on
    // this hardware (status "unknown"): log and do nothing — no
    // OSD for a panel that does not exist.
    Sevyn.onBrightnessKey((key) => {
      const snap = parseBrightness(
        (getStatusSnapshot() as { brightness?: string }).brightness,
      );
      if (snap === null) {
        Sevyn.log("BRIGHTNESS key=" + key + " value=unknown");
        return;
      }
      const prev = brightnessKeyRef.current;
      const current = prev && Date.now() - prev.at < 1000 ? prev.value : snap;
      const next =
        key === "up"
          ? Math.min(100, current + 5)
          : Math.max(BRIGHTNESS_FLOOR, current - 5);
      brightnessKeyRef.current = { value: next, at: Date.now() };
      commitSystemBrightness(next, "brightness-key");
      // OSD (gap unit 30): same trigger shape as volume.
      Sevyn.setStatus("brightness.osd", next + ":" + Date.now());
      Sevyn.log("BRIGHTNESS key=" + key + " value=" + next);
    });
    if (menuBarState.current !== "ok") {
      const ok = Sevyn.setMenuBar([SYSTEM_MENU]);
      const next = ok ? "ok" : "failed";
      if (menuBarState.current !== next) {
        menuBarState.current = next;
        Sevyn.log("MENU register system " + next);
      }
    }
    // Genesis shell follow-ups (pin 79f20e41). Each send dedupes
    // on success and retries on the next render after a failure
    // (compositor not up yet), the menu-bar shape above.
    // Menu appearance, instant-apply: mode/accent are re-read
    // every render, so a Control Center mode flip or a Settings
    // accent change re-sends here and Genesis re-renders even an
    // open menu.
    if (typeof Sevyn.setMenuAppearance === "function") {
      const payload = menuAppearancePayload(mode, accent);
      const key = payload.mode + " " + payload.accent;
      if (menuAppearanceRef.current !== key) {
        if (Sevyn.setMenuAppearance(payload.mode, payload.accent)) {
          menuAppearanceRef.current = key;
          Sevyn.log("MENU appearance " + key + " ok");
        }
      }
    }
    // Placement policy: new windows land centered.
    if (!placementPolicyRef.current && typeof Sevyn.setPlacementPolicy === "function") {
      if (Sevyn.setPlacementPolicy(PLACEMENT_POLICY)) {
        placementPolicyRef.current = true;
        Sevyn.log("WINDOW placement-policy " + PLACEMENT_POLICY + " ok");
      }
    }
    // Desktop context menu registration — AFTER the menu bar:
    // setMenuBar sends menu-clear first, which would wipe a
    // context menu registered before it.
    if (
      !contextMenuRegisteredRef.current &&
      menuBarState.current === "ok" &&
      typeof Sevyn.registerContextMenu === "function"
    ) {
      if (Sevyn.registerContextMenu(DESKTOP_CONTEXT_ITEMS)) {
        contextMenuRegisteredRef.current = true;
        Sevyn.log("MENU register context ok");
      }
    }
    // No top-bar (or dock) backdrop-blur registration: the
    // shell is ONE Background layer surface containing
    // wallpaper + top bar + dock, so Genesis cannot place a
    // blurred snapshot between the wallpaper and the bar/dock
    // content inside the same surface — on the GF65
    // (2026-12-13, nightly b8befc3) it composited over the
    // dock icons and the 100ms full-screen snapshot stalled
    // the cursor. Re-register only after top bar/dock split
    // into their own layer surfaces (helpers + host API kept).
  });

  // Launcher chord (P3): Cmd+Space toggles the Spotlight. The
  // renderer's key slot is single-owner (see ControlCenter): the
  // Control Center owns it while open, so this effect registers
  // only while the Control Center is closed — child effects run
  // before parent effects, so the panel's mount registers first,
  // and when it unmounts its cleanup nulls the slot and this
  // effect re-runs (controlCenter changed) and re-registers.
  // This is the shell-focused path: the chord fires only while
  // the shell has keyboard focus (the desktop). The app-focused
  // path is the `launcher-requested` bridge event (C10 follow-up,
  // Genesis #64), registered in the menu-bar effect above — the
  // compositor swallows Cmd+Space wherever focus is and forwards
  // it, so the chord works from any app. The top-bar search icon
  // is the always-available trigger.
  const controlCenterRef = React.useRef(controlCenter);
  controlCenterRef.current = controlCenter;
  React.useEffect(() => {
    if (controlCenter) return;
    const handler = (ev: { key: number; super?: boolean; meta?: boolean }): boolean => {
      // Super/Meta+Space (key 57) toggles the launcher; Esc (key
      // 1) closes an open one (the input's onEscape does the same
      // when focused — the slot runs first, so this path also
      // covers an unfocused launcher). Everything else is left
      // alone — in particular a plain Space must reach the search
      // input as a typed character.
      if (ev.key === 57 && (ev.super || ev.meta)) {
        if (launcherRef.current) closeLauncher();
        else openLauncher("spotlight");
        return true;
      }
      if (ev.key === 1 && launcherRef.current) {
        closeLauncher();
        return true;
      }
      return false;
    };
    setContextMenuKeyHandler(handler);
    return () => {
      // Null the slot only while the Control Center is closed: on
      // the commit that opens it, the panel's layout effect has
      // already claimed the slot, and this cleanup must not steal
      // it — the ref reads the CURRENT render's state, so the
      // guard holds whichever order the effects ran in.
      if (!controlCenterRef.current) setContextMenuKeyHandler(null);
    };
  }, [controlCenter, launcher]);

  // Game-controller navigation (gamepad-nav.ts): Guide toggles the
  // Launcher grid (the pad-friendly mode) from anywhere the shell
  // hears the pad; while the Launcher is open it owns dpad/A/B
  // (its highlight is the keyboard highlight). Otherwise B closes
  // the topmost shell panel, and on the bare desktop the dpad
  // moves a focus ring along the dock (left/right on the bottom
  // pill, up/down on a side pill), A launches/focuses the ringed
  // app — the dock click, exactly — and B clears the ring. B never
  // closes an app window: back means back out of shell UI, not
  // quit. Onboarding and a live custom dock component opt out of
  // dock driving (no invisible selection); Guide still works.
  // With no controller API on the host this never fires.
  useGamepadNav((action) => {
    if (!onboardingDone) return;
    if (action === "guide") {
      if (launcherRef.current) closeLauncher();
      else openLauncher("grid");
      return;
    }
    if (launcherRef.current) {
      launcherGamepadRef.current?.(action);
      return;
    }
    if (wifiPasswordSsid) {
      if (action === "back") {
        setWifiPasswordSsid("");
        setWifiMessage("");
      }
      return;
    }
    if (quickAsk) {
      if (action === "back") setQuickAsk(false);
      return;
    }
    if (controlCenter) {
      if (action === "back") setControlCenter(false);
      return;
    }
    if (customSlots.dock || dockTiles.length === 0) return;
    const vertical = dockPosition !== "bottom";
    const delta =
      action === (vertical ? "up" : "left")
        ? -1
        : action === (vertical ? "down" : "right")
          ? 1
          : 0;
    if (delta !== 0) {
      const current = dockTiles.findIndex((a) => a.id === dockGamepadFocusRef.current);
      // First dpad press rings the focused app (or the first tile)
      // without moving — the ring has to appear somewhere visible
      // before it can step.
      const next =
        current < 0
          ? Math.max(
              0,
              dockTiles.findIndex((a) => a.id === focused?.appId),
            )
          : moveIndex(current, delta, dockTiles.length);
      dockGamepadFocusRef.current = dockTiles[next].id;
      setDockGamepadFocusId(dockTiles[next].id);
      return;
    }
    if (action === "select") {
      const id = dockGamepadFocusRef.current;
      if (id && dockTiles.some((a) => a.id === id)) {
        onLaunch(id);
      } else {
        // A with nothing ringed rings the first tile instead of
        // launching blind.
        dockGamepadFocusRef.current = dockTiles[0].id;
        setDockGamepadFocusId(dockTiles[0].id);
      }
      return;
    }
    if (action === "back" && dockGamepadFocusRef.current !== null) {
      dockGamepadFocusRef.current = null;
      setDockGamepadFocusId(null);
    }
  });

  // WiFi dropdown (wifi-menu.ts): the tray icon opens a Genesis
  // inline menu from a live scan — no manual scan step. While the
  // menu stays open it keeps re-scanning on the wifi-menu.ts
  // cadence, so a network that comes into range appears in the
  // open list on its own; the menu is only redrawn when the list
  // or connection actually changed (signal wobble never redraws
  // it), a busy/deferred scan keeps the shown menu and backs
  // off, and a pick/dismiss stops the timer for good — a late
  // scan never resurrects a closed menu. The opening scan takes
  // ~4 s; the tray label reads "Scanning…" while it runs
  // (wifiBusy). The three reads run in parallel — the scan is
  // the slow one.
  function stopWifiMenuAutoRefresh(): void {
    if (wifiMenuTimerRef.current !== undefined) {
      clearTimeout(wifiMenuTimerRef.current);
      wifiMenuTimerRef.current = undefined;
    }
  }
  function scheduleWifiMenuAutoRefresh(ms: number): void {
    stopWifiMenuAutoRefresh();
    const timer = setTimeout(() => void refreshWifiMenu(), ms);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref: () => void }).unref();
    }
    wifiMenuTimerRef.current = timer;
  }
  // The menu's three reads in parallel (scan is the slow one).
  // When the cached status verdict says captive, a fresh probe
  // (`sevyn net wifi captive`) starts as soon as the status lands
  // — in parallel with the still-running scan — and its verdict
  // wins only if it concludes by the time the scan does: the
  // menu never waits on the probe.
  async function readWifiMenuData(): Promise<{
    scanRaw: string;
    savedRaw: string;
    status: ReturnType<typeof parseWifiStatus>;
  }> {
    const scanP = Sevyn.execAsync("sevyn net wifi scan");
    const savedP = Sevyn.execAsync("sevyn net wifi saved");
    const probe: { p: Promise<string> | null } = { p: null };
    const statusP = Sevyn.execAsync("sevyn net wifi status").then((raw) => {
      const st = parseWifiStatus(raw);
      if (st.captive === "yes" && st.currentSsid) {
        probe.p = Sevyn.execAsync("sevyn net wifi captive");
      }
      return st;
    });
    const [scanRaw, savedRaw, status] = await Promise.all([scanP, savedP, statusP]);
    if (probe.p) {
      const fresh = await Promise.race([
        probe.p.then((raw) => parseWifiCaptive(raw)),
        Promise.resolve(null),
      ]);
      if (fresh && fresh.captive !== "unknown") {
        status.captive = fresh.captive;
        status.portal = fresh.portal;
      }
    }
    return { scanRaw, savedRaw, status };
  }
  async function refreshWifiMenu(): Promise<void> {
    if (!wifiMenuIsOpen()) return;
    if (wifiBusyRef.current || wifiConnectingRef.current) {
      scheduleWifiMenuAutoRefresh(WIFI_AUTOSCAN_INTERVAL_MS);
      return;
    }
    wifiBusyRef.current = true;
    const { scanRaw, savedRaw, status } = await readWifiMenuData();
    wifiBusyRef.current = false;
    if (!wifiMenuIsOpen()) return;
    const scan = execResult(scanRaw);
    if (scan.code !== 0) {
      wifiMenuFailuresRef.current += 1;
      scheduleWifiMenuAutoRefresh(wifiAutoscanDelayMs(wifiMenuFailuresRef.current));
      return;
    }
    wifiMenuFailuresRef.current = 0;
    const saved = parseWifiSaved(savedRaw);
    const marked = parseWifiScan(scanRaw).map((n) => ({
      ...n,
      saved: saved.indexOf(n.ssid) >= 0,
    }));
    const prev = wifiMenuData.current;
    const merged = mergeWifiNetworks(prev.networks, marked);
    const changed =
      !prev.available ||
      prev.radioOn !== status.radioOn ||
      prev.currentSsid !== status.currentSsid ||
      prev.captive !== status.captive ||
      prev.portal !== status.portal ||
      wifiNetworksChanged(prev.networks, merged, false);
    wifiMenuData.current = {
      networks: merged,
      radioOn: status.radioOn,
      currentSsid: status.currentSsid,
      available: true,
      captive: status.captive,
      portal: status.portal,
    };
    if (changed) {
      const items = buildWifiMenuItems(
        merged,
        saved,
        status.currentSsid,
        status.radioOn,
        true,
        { captive: status.captive, portal: status.portal },
      );
      const anchor = wifiMenuAnchor(getSurfaceSizeSnapshot().width);
      openWifiMenu(anchor.x, anchor.y, items, handleWifiPick, stopWifiMenuAutoRefresh);
    }
    scheduleWifiMenuAutoRefresh(WIFI_AUTOSCAN_INTERVAL_MS);
  }
  async function openWifiDropdown(): Promise<void> {
    if (wifiBusyRef.current) return;
    stopWifiMenuAutoRefresh();
    dismissContextMenu();
    dismissWifiMenu();
    Sevyn.closeMenu();
    setControlCenter(false);
    wifiBusyRef.current = true;
    setWifiBusy(true);
    const { scanRaw, savedRaw, status } = await readWifiMenuData();
    wifiBusyRef.current = false;
    setWifiBusy(false);
    const scan = execResult(scanRaw);
    const networks = parseWifiScan(scanRaw);
    const saved = parseWifiSaved(savedRaw);
    // The saved marks go on the networks the pick handler reads —
    // a saved secured network tries its stored credentials and
    // opens the password dialog if that fails, an unsaved one
    // opens the password dialog.
    const marked = networks.map((n) => ({
      ...n,
      saved: saved.indexOf(n.ssid) >= 0,
    }));
    wifiMenuData.current = {
      networks: marked,
      radioOn: status.radioOn,
      currentSsid: status.currentSsid,
      available: scan.code === 0,
      captive: status.captive,
      portal: status.portal,
    };
    const items = buildWifiMenuItems(
      marked,
      saved,
      status.currentSsid,
      status.radioOn,
      scan.code === 0,
      { captive: status.captive, portal: status.portal },
    );
    const anchor = wifiMenuAnchor(getSurfaceSizeSnapshot().width);
    const opened = openWifiMenu(
      anchor.x,
      anchor.y,
      items,
      handleWifiPick,
      stopWifiMenuAutoRefresh,
    );
    if (opened) {
      wifiMenuFailuresRef.current = 0;
      scheduleWifiMenuAutoRefresh(WIFI_AUTOSCAN_INTERVAL_MS);
    }
  }

  // A WiFi menu pick: toggle, disconnect, a network row, Settings.
  // A secured network with no stored password opens the password
  // dialog instead of connecting; a known network tries its stored
  // credentials first (the CLI's stored-password path) and opens
  // the dialog if that fails, so a wrong/stale PSK can be re-typed.
  async function handleWifiPick(item: string): Promise<void> {
    if (item === WIFI_TOGGLE_ITEM) {
      const on = wifiMenuData.current.radioOn;
      void Sevyn.execAsync("sevyn net wifi " + (on ? "off" : "on"));
      return;
    }
    if (item === WIFI_DISCONNECT_ITEM) {
      void Sevyn.execAsync("sevyn net wifi disconnect");
      return;
    }
    if (item === WIFI_SETTINGS_ITEM) {
      onLaunch("settings");
      return;
    }
    if (item === WIFI_SIGNIN_ITEM) {
      const portal = wifiMenuData.current.portal;
      Sevyn.log("WIFI captive sign-in " + (portal ?? "none"));
      if (portal) Sevyn.launchApp("browser", portal);
      return;
    }
    if (item.startsWith(WIFI_NETWORK_PREFIX)) {
      const ssid = item.slice(WIFI_NETWORK_PREFIX.length);
      const net = wifiMenuData.current.networks.find((n) => n.ssid === ssid);
      const enterprise = net?.akm === "enterprise";
      if (net && net.secured && !net.saved) {
        setWifiMessage("");
        setWifiPasswordEnterprise(enterprise);
        setWifiPasswordSsid(ssid);
        return;
      }
      if (net && net.secured) {
        // Saved secured network: try the stored password first. If
        // that fails (wrong/stale PSK), open the password dialog
        // so the password can be re-typed — a saved network used
        // to fail forever with no way to re-enter it. The dialog
        // shows the failure message.
        const ok = await connectWifiFromMenu(ssid, "");
        if (!ok) {
          setWifiPasswordEnterprise(enterprise);
          setWifiPasswordSsid(ssid);
        }
        return;
      }
      void connectWifiFromMenu(ssid, "");
    }
  }

  // Connect from the dropdown / password dialog. The password is
  // only sent when the user typed one; a known network connects
  // with no argument (stored credentials). Returns whether the
  // connect succeeded, so the pick handler can open the password
  // dialog when a stored-credential connect fails. Failures show
  // the CLI's final error line in the dialog (not a retry note).
  async function connectWifiFromMenu(
    ssid: string,
    password: string,
    identity?: string,
    eap?: "peap" | "ttls",
  ): Promise<boolean> {
    if (wifiConnectingRef.current) return true;
    wifiConnectingRef.current = true;
    setWifiConnecting(true);
    setWifiMessage("");
    const cmd =
      "sevyn net wifi connect " +
      q(ssid) +
      (password ? " " + q(password) : "") +
      (identity ? " --identity " + q(identity) : "") +
      (eap ? " --eap " + eap : "");
    setWifiMessage("Connecting to " + ssid + "…");
    // Ladder notes stream as live progress; final verdict
    // replaces them (never a note as the final message).
    let pending = "";
    const raw =
      typeof Sevyn.execStream === "function"
        ? await Sevyn.execStream(cmd, (chunk: string) => {
            pending += chunk;
            let nl = pending.indexOf("\n");
            while (nl >= 0) {
              const t = pending.slice(0, nl).trim();
              pending = pending.slice(nl + 1);
              if (t.startsWith("note:")) setWifiMessage(t.slice("note:".length).trim());
              nl = pending.indexOf("\n");
            }
          })
        : await Sevyn.execAsync(cmd);
    const { code, out } = execResult(raw);
    wifiConnectingRef.current = false;
    setWifiConnecting(false);
    if (code !== 0) {
      setWifiMessage(wifiConnectError(out, "Could not connect.", code));
      return false;
    }
    setWifiPasswordSsid("");
    setWifiMessage("");
    Sevyn.log("WIFI connected " + ssid);
    // Captive portal: this was an explicit connect, so open the
    // sign-in page right away — connected-but-no-internet with
    // no prompt is the failure this exists to end.
    const verdict = parseWifiCaptive(out);
    if (verdict.captive === "yes" && verdict.portal) {
      Sevyn.log("WIFI captive portal " + verdict.portal);
      Sevyn.launchApp("browser", verdict.portal);
    }
    return true;
  }

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "column",
        backgroundColor: variant.background,
      }}
    >
      <Wallpaper style={wallpaperStyleForPaint} color={wallpaperColor} />
      {/* Onboarding gate (piece 2): the wallpaper stays outside the
          branch, so first-run setup paints over it; the top bar,
          desktop, dock, and AI live only in the desktop
          branch. onComplete mounts the desktop in-session — no
          reboot, no host re-launch. */}
      {onboardingDone ? (
        <React.Fragment>
          {/* Top bar (polish surface (c), mode from surface (i)):
              32px, the dock's glass mirrored exactly — the edge ring
              is a 1px-larger View behind the fill (padding 1), the
              shade is an absolute 1px strip just inside it (the
              top highlight strip was removed 2026-12-18: bright
              line artifact, same as the dock's). The glass, wordmark, and tray all follow the `mode`
              setting (surface (i) writes it): one alias flips the
              bar when the mode switch lands. */}
          <View
            style={{
              height: tokens.topbar.height,
              backgroundColor: tokens.topbar.glass.edge[mode],
              padding: 1,
            }}
          >
            <BlurView
              intensity={60}
              tint={mode === "light" ? "light" : "dark"}
              style={{
                flex: 1,
                flexDirection: "row",
                backgroundColor: tokens.topbar.glass.fill[mode],
                alignItems: "center",
                paddingLeft: tokens.topbar.padX,
                paddingRight: tokens.topbar.padX,
              }}
            >
              {/* SevynOS mark (M5, manifest §4/§5a): a pressable
                  now — tapping it opens the Genesis-drawn system
                  menu at the mark's position (below the bar,
                  left-aligned). The open attempt is logged (the
                  m9 system-menu probe waits for it). */}
              <Pressable
                testID="topbar-logo"
                onPress={() => {
                  const ok = Sevyn.openMenu({
                    menu: SYSTEM_MENU_ID,
                    x: SYSTEM_MENU_ANCHOR.x,
                    y: SYSTEM_MENU_ANCHOR.y,
                  });
                  Sevyn.log("MENU open system " + (ok ? "ok" : "failed"));
                }}
                style={{
                  height: tokens.topbar.height,
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 16,
                    fontWeight: "bold",
                    color: tokens.color[mode].textPrimary,
                  }}
                >
                  SevynOS
                </Text>
              </Pressable>
              {/* Active-app name (M5): the focused app, bold after
                  the mark (the macOS model). Null on the desktop —
                  the wordmark alone stands for the shell. */}
              {activeAppName ? (
                <Text
                  style={{
                    fontSize: tokens.topbar.labelSize,
                    fontWeight: "bold",
                    color: tokens.color[mode].textPrimary,
                    marginLeft: tokens.topbar.itemGap,
                  }}
                >
                  {activeAppName}
                </Text>
              ) : null}
              {/* Workspace indicator (gap unit 34): dots +
                  current/total, click-to-switch, + for a fresh
                  Space. Polls the bridge (no change event). */}
              <WorkspaceIndicator mode={mode} />
              <View style={{ flex: 1 }} />
              <StatusTray
                mode={mode}
                onWifiPress={() => void openWifiDropdown()}
                wifiBusy={wifiBusy}
                onSearchPress={() => openLauncher("spotlight")}
                unreadCount={unreadNotifications}
                focusOn={notificationsFocusOn}
                onNotificationsPress={() => {
                  // The bell/clock toggles the Center (mockup note 3).
                  // Opening it closes the sidebar — only one top panel
                  // at a time (the shell's rule).
                  const isOpen = aiStatus[NOTIFICATION_KEYS.center] === "open";
                  if (isOpen) {
                    Sevyn.setStatus(NOTIFICATION_KEYS.center, "closed");
                  } else {
                    Sevyn.setStatus("ai.overlay", "closed");
                    Sevyn.setStatus(NOTIFICATION_KEYS.center, "open");
                  }
                }}
                onFocusOff={() => {
                  // The moon is the Focus-off switch (mockup note 4);
                  // the overlay adopts the key into the store file.
                  Sevyn.setStatus(NOTIFICATION_KEYS.focus, "off");
                }}
                onControlCenterPress={() => {
                  // The icon toggles the panel (manifest §4a: tapping
                  // the icon again dismisses it). Opening closes any
                  // Genesis context menu (closeMenu asks the
                  // compositor to dismiss it; dismissContextMenu
                  // clears the pending dispatch).
                  if (controlCenter) {
                    setControlCenter(false);
                  } else {
                    dismissContextMenu();
                    Sevyn.closeMenu();
                    setControlCenter(true);
                  }
                }}
              />
            </BlurView>
            {/* No top highlight strip — same bright-line artifact
                as the dock's, removed 2026-12-18. */}
            {/* Bottom shade, same shape, for depth. */}
            <View
              style={{
                position: "absolute",
                left: 1,
                right: 1,
                bottom: 1,
                height: 1,
                backgroundColor: tokens.topbar.glass.shade[mode],
              }}
            />
          </View>
          <View
            style={{
              flex: 1,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            {/* Desktop icons paint over the wallpaper, under the
            centered welcome text. */}
            <DesktopIcons onLaunch={onLaunch} accent={accent} />
            {showStarting ? (
              <Text style={{ fontSize: 22, color: "#ffffff", textAlign: "center" }}>
                {"Starting " + (app as ShellApp).name + "…"}
              </Text>
            ) : (
              <Text style={{ fontSize: 22, color: "#ffffff", textAlign: "center" }}>
                Welcome to SevynOS
              </Text>
            )}
            <Text
              style={{
                fontSize: 14,
                color: "#9ca3af",
                textAlign: "center",
                marginTop: 12,
              }}
            >
              {showStarting
                ? "Opening in its own window."
                : "Pick an app from the dock to begin."}
            </Text>
          </View>
          {customSlots.dock ? null : (<Dock
            position={dockPosition}
            apps={dockTiles}
            running={running}
            mode={mode}
            accent={accent}
            focusedAppId={focused?.appId ?? null}
            gamepadFocusId={dockGamepadFocusId}
            badges={dockBadges}
            minimized={minimized}
            onRestoreMinimized={(appId) => {
              // Restore = focus the running app; Genesis
              // unminimizes on activate, and its minimized-changed
              // (false) drops the tile.
              Sevyn.focusApp(appId);
            }}
            onLaunch={onLaunch}
            onTileContextMenu={onDockTileContextMenu}
            onReorder={onDockReorder}
            canDrag={() => !contextMenuOpen}
          />)}
          {/* Control Center (surface (i)): a panel, not a menu —
          it hangs off the control icon at the bar's right end.
          Last child, so it paints over the desktop. */}
          {controlCenter ? (
            <ControlCenter
              mode={mode}
              accent={accent}
              onModeChange={onModeChange}
              onAccentChange={onAccentChange}
              onLock={() => dispatchSystemAction(SYSTEM_MENU_ITEMS.lock)}
              onSettings={() => dispatchSystemAction(SYSTEM_MENU_ITEMS.settings)}
              onPower={() => dispatchSystemAction(SYSTEM_MENU_ITEMS.shutdown)}
              onClose={() => setControlCenter(false)}
            />
          ) : null}
          {/* AI button: last child, so it paints over the desktop.
          The button hides while the sidebar is open — the sidebar
          itself lives in the overlay process now (P9a). A tap opens
          the sidebar; a press-and-hold opens Quick Ask instead. */}
          {aiOpen ? null : (
            <AiButton
              mode={mode}
              accent={accent}
              onPress={() => {
                setControlCenter(false);
                Sevyn.setStatus(NOTIFICATION_KEYS.center, "closed");
                Sevyn.setStatus("ai.overlay", "open");
              }}
              onQuickAsk={() => {
                setControlCenter(false);
                setQuickAsk(true);
              }}
            />
          )}
          {/* Quick Ask (redesign §8): the transient popover above
          the disc. Last child, so its tap-outside underlay paints
          over the desktop — and its own popover paints over that. */}
          {quickAsk && !aiOpen ? (
            <AiQuickAsk
              mode={mode}
              accent={accent}
              onClose={() => setQuickAsk(false)}
              onOpenSidebar={openSidebar}
            />
          ) : null}
          {/* Launcher (P3): Spotlight + Launchpad grid. Last child,
          so it paints over the desktop, like ControlCenter.
          Result activation reuses the existing paths:
          apps through onLaunch, files through Files (openFile),
          settings through onLaunchSetting (the section key, then
          onLaunch("settings")), actions through the system-menu
          dispatch above. */}
          {launcher ? (
            <Launcher
              mode={mode}
              accent={accent}
              apps={apps}
              onLaunch={onLaunch}
              onLaunchFile={(path) => {
                Sevyn.launchApp("files", path);
              }}
              onLaunchSetting={(pane) => {
                Sevyn.setStatus(NOTIFICATION_KEYS.settingsSection, pane);
                onLaunch("settings");
              }}
              onAction={dispatchSystemAction}
              onClose={closeLauncher}
              initialMode={launcher.mode}
              pinnedIds={pins}
              onAppContextMenu={onLauncherAppContextMenu}
              gamepadNavRef={launcherGamepadRef}
            />
          ) : null}
          {/* About + Force Quit (M5) used to render here as last
          children; they now open as real toplevel windows through
          `sevyn dialog` (dispatch above) — the shell's Background
          layer surface could never raise them above an app. */}
          {wifiPasswordSsid ? (
            <WifiPasswordDialog
              mode={mode}
              accent={accent}
              ssid={wifiPasswordSsid}
              connecting={wifiConnecting}
              message={wifiMessage}
              enterprise={wifiPasswordEnterprise}
              onConnect={(password, identity, eap) =>
                void connectWifiFromMenu(wifiPasswordSsid, password, identity, eap)
              }
              onClose={() => {
                setWifiPasswordSsid("");
                setWifiMessage("");
              }}
            />
          ) : null}
          <ToastOverlay
            width={getSurfaceSizeSnapshot().width}
            height={getSurfaceSizeSnapshot().height}
          />
        </React.Fragment>
      ) : (
        <Onboarding
          onComplete={() => setOnboardingDone(true)}
          mode={mode}
          accent={accent}
        />
      )}
    </View>
  );
}
