// SevynOS v2 M3 — the shell.
//
// Layout (1024x768):
//   top bar (32px): "SevynOS" wordmark + live status tray
//   main area (flex 1): welcome view, or "Starting <app>…" after a launch
//   dock: floating Liquid Glass pill, centered, sized to its apps
//         (see Dock.tsx — macOS 27 style, no magnification)
//   right-clicking a dock tile opens that app's context menu
//         (gap unit 12, audit #15): Open / Show / Open New Window,
//         each backed by a real appd verb — no Close (no such verb
//         yet) and no pin/unpin (no pin concept).
//
// The dock renders from appd's app list (the renderer's app store,
// useSyncExternalStore): the installed stock apps, with a running dot
// under each running app. Launching asks appd to spawn a sandboxed
// host for the app in its own window; "Starting…" shows until the
// LAUNCHED event (or a STOPPED/CRASHED for the same id) arrives.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { Dock } from "./Dock";
import { Onboarding } from "./Onboarding";
import { AiButton } from "./AiButton";
import { AiSidebar } from "./AiSidebar";
import { APPS, type ShellApp } from "./apps";
import {
  applyOrder,
  DOCK_ORDER_PATH,
  moveItem,
  readOrder,
  writeOrder,
} from "./order-store";
import { StatusTray } from "./StatusTray";
import { ControlCenter, normalizeMode, type ShellMode } from "./ControlCenter";
import { Wallpaper } from "./Wallpaper";
import { DesktopIcons } from "./DesktopIcons";
import {
  normalizeWallpaperStyle,
  normalizeWallpaperColor,
  wallpaperVariantFor,
} from "./wallpaper-variants";
import { normalizeAccent } from "./icons";
import {
  subscribeApps,
  getAppsSnapshot,
  subscribeStatus,
  getStatusSnapshot,
} from "../../rn/renderer/sevyn-renderer";
import { SevynAudio } from "../../rn/renderer/sevyn-audio";
import { tokens } from "../../rn/renderer/tokens";
import type { ContextMenuEvent } from "../../rn/renderer/sevyn-renderer";
import { ContextMenu } from "../../rn/renderer/context-menu";
import type { ContextMenuItem } from "../../rn/renderer/context-menu";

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

export function Shell(): React.ReactElement {
  const [launching, setLaunching] = React.useState<string | null>(null);
  const [powerMenu, setPowerMenu] = React.useState(false);
  // Control Center (polish surface (i)): the panel that hangs off
  // the control icon at the bar's right end. Opening it closes the
  // power menu and the dock menu (and vice versa) — only one top
  // panel is open at a time.
  const [controlCenter, setControlCenter] = React.useState(false);
  // Mode (surface (i)): a re-render trigger only — bumping this
  // after writing the mode setting re-reads it immediately (the
  // shell re-reads settings on every render, like the wallpaper
  // and accent above).
  const [, setModeTick] = React.useState(0);
  // Dock right-click menu (gap unit 12, audit #15): which app's
  // menu is open, and where the pointer was. Null when closed.
  const [dockMenu, setDockMenu] = React.useState<{
    app: ShellApp;
    x: number;
    y: number;
  } | null>(null);
  // Dock order (gap unit 17): a re-render trigger only — bumping
  // this after a reorder re-reads the order file immediately (the
  // shell otherwise re-renders on app events).
  const [, setOrderTick] = React.useState(0);
  // AI sidebar (DESIGN.md §2.8, phase 1): the corner button opens
  // it; the sidebar closes itself. Opening it closes the power
  // menu — the two panels overlap in the top-right corner.
  const [aiOpen, setAiOpen] = React.useState(false);
  // Onboarding gate (piece 2): the shell mounts the first-run
  // setup instead of the desktop until onboardingCompleted is "1"
  // — or the check skip flag is on the cmdline (every m-check
  // passes sevyn.onboarding=0; UEFI boots seed the flag instead).
  // Read once at mount, unconditionally: the hooks below must run
  // in the same order on every render.
  const [onboardingDone, setOnboardingDone] = React.useState(
    () => readSetting("onboardingCompleted") === "1" || readSkip(),
  );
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
        }))
      : APPS;
  // Dock order (gap unit 17, audit #20): the persisted order, read
  // from the file on every render — the file is the source of truth,
  // so a reorder survives a relaunch; unknown ids append in default
  // order, stale ids drop. Same read-on-render pattern as the
  // wallpaper settings and the desktop re-list.
  const apps: ShellApp[] = applyOrder(baseApps, readOrder(DOCK_ORDER_PATH), (a) => a.id);
  const running = new Set(snap.running);

  const onLaunch = (appId: string) => {
    const app = apps.find((a) => a.id === appId);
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

  // Dock right-click menu (gap unit 12, audit #15): the items are
  // only actions that exist today for the app, backed by real
  // appd verbs (LAUNCH / FOCUS via Sevyn.launchApp / focusApp,
  // CLOSE via `sevyn app close <id>`). There is no pin/unpin:
  // the dock has no pin concept (every installed app is always in
  // the dock).
  //   - not running: Open — launches it (same as a dock click).
  //   - running, single-instance: Show — focuses its window.
  //     (A dock click does the same; the menu names the verb.)
  //     — plus Close, which stops the app.
  //   - running, multi-instance: Show — focuses the newest window
  //     — plus Open New Window, which launches another instance
  //     (the dock click's behaviour for a running multi-instance
  //     app, split out so both verbs are reachable) — plus Close.
  function dockMenuItems(app: ShellApp): ContextMenuItem[] {
    if (!running.has(app.id)) {
      return [
        {
          id: "open",
          label: "Open " + app.name,
          onSelect: () => onLaunch(app.id),
        },
      ];
    }
    const show: ContextMenuItem = {
      id: "show",
      label: "Show " + app.name,
      onSelect: () => {
        Sevyn.focusApp(app.id);
      },
    };
    // Close stops every instance of the app through the CLI verb;
    // the shell learns it stopped from appd's STOPPED event, which
    // clears the running dot. (Sevyn.closeApp() closes the shell's
    // own app, not another app, so it cannot back this item.)
    const close: ContextMenuItem = {
      id: "close",
      label: "Close",
      onSelect: () => {
        Sevyn.exec("sevyn app close " + app.id);
      },
    };
    if (app.singleInstance) return [show, close];
    return [
      show,
      {
        id: "new-window",
        label: "Open New Window",
        onSelect: () => onLaunch(app.id),
      },
      close,
    ];
  }

  function onDockTileContextMenu(appId: string, ev: ContextMenuEvent): void {
    const app = apps.find((a) => a.id === appId);
    if (!app) return;
    setControlCenter(false);
    setDockMenu({ app, x: ev.nativeEvent.x, y: ev.nativeEvent.y });
  }

  // Dock reorder (gap unit 17, audit #20): persist the new order
  // and re-render from the file. A drop back on its own slot is a
  // no-op — nothing is written or logged.
  function onDockReorder(appId: string, toIndex: number): void {
    const fromIndex = apps.findIndex((a) => a.id === appId);
    if (fromIndex < 0 || fromIndex === toIndex) return;
    const next = moveItem(
      apps.map((a) => a.id),
      fromIndex,
      toIndex,
    );
    writeOrder(DOCK_ORDER_PATH, next);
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

  // Wallpaper: re-read on every render, so a style picked in
  // Settings applies when Settings closes (its STOPPED event
  // re-renders the shell). Not instant while Settings stays open —
  // the renderer has no proven effect/timer flush to poll on, and
  // no renderer settings store is in scope for this port.
  const wallpaperStyle = normalizeWallpaperStyle(readSetting("wallpaperStyle"));
  const wallpaperColor = normalizeWallpaperColor(readSetting("wallpaperColor"));
  const variant = wallpaperVariantFor(wallpaperStyle, wallpaperColor);
  // Accent (folder/file icon colour): re-read on every render, so
  // a choice picked in Settings applies when Settings closes, the
  // same as the wallpaper above.
  const accent = normalizeAccent(readSetting("accent"));
  // Mode (surface (i)): the `mode` setting (dark default, light |
  // dark — sevyn.c, unconsumed until this PR). The Control Center's
  // segmented control writes it; the top bar glass, wordmark, tray,
  // and panel all read it here. The dock keeps its dark glass in
  // v1 (a follow-up — the dock is a separate surface).
  const mode: ShellMode = normalizeMode(readSetting("mode"));

  function onModeChange(next: ShellMode): void {
    Sevyn.exec("sevyn settings set mode " + next);
    setModeTick((t) => t + 1);
  }

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "column",
        backgroundColor: variant.background,
      }}
    >
      <Wallpaper style={wallpaperStyle} color={wallpaperColor} />
      {/* Onboarding gate (piece 2): the wallpaper stays outside the
          branch, so first-run setup paints over it; the top bar,
          desktop, dock, power menu, and AI live only in the desktop
          branch. onComplete mounts the desktop in-session — no
          reboot, no host re-launch. */}
      {onboardingDone ? (
        <React.Fragment>
          {/* Top bar (polish surface (c), mode from surface (i)):
              32px, the dock's glass mirrored exactly — the edge ring
              is a 1px-larger View behind the fill (padding 1), the
              highlight/shade are absolute 1px strips just inside
              it. The glass, wordmark, and tray all follow the `mode`
              setting (surface (i) writes it): one alias flips the
              bar when the mode switch lands. */}
          <View
            style={{
              height: tokens.topbar.height,
              backgroundColor: tokens.topbar.glass.edge[mode],
              padding: 1,
            }}
          >
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                backgroundColor: tokens.topbar.glass.fill[mode],
                alignItems: "center",
                paddingLeft: tokens.topbar.padX,
                paddingRight: tokens.topbar.padX,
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
              <View style={{ flex: 1 }} />
              <StatusTray
                mode={mode}
                onControlCenterPress={() => {
                  // The icon toggles the panel (manifest §4a: tapping
                  // the icon again dismisses it). Opening closes the
                  // power menu and the dock menu.
                  if (controlCenter) {
                    setControlCenter(false);
                  } else {
                    setPowerMenu(false);
                    setDockMenu(null);
                    setControlCenter(true);
                  }
                }}
                onPowerPress={() => {
                  setControlCenter(false);
                  setPowerMenu(true);
                }}
              />
            </View>
            {/* Top highlight: a 1px strip just inside the ring. */}
            <View
              style={{
                position: "absolute",
                left: 1,
                right: 1,
                top: 1,
                height: 1,
                backgroundColor: tokens.topbar.glass.highlight[mode],
              }}
            />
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
          <Dock
            apps={apps}
            running={running}
            onLaunch={onLaunch}
            onTileContextMenu={onDockTileContextMenu}
            onReorder={onDockReorder}
            canDrag={() => dockMenu === null}
          />
          {/* Power menu: last child, so it paints over the desktop. The
          backdrop closes it on a tap outside; the rows run `sevyn
          poweroff` / `sevyn reboot` through the shell's trusted exec
          (the shell always has every permission). Positions are
          deterministic at 1920x1080 — the m9-check taps them by
          coordinate (button centre 1872,16; Shut Down 1804,54;
          Restart 1804,98). */}
          {powerMenu ? (
            <React.Fragment>
              <Pressable
                testID="power-menu-backdrop"
                onPress={() => setPowerMenu(false)}
                style={{
                  position: "absolute",
                  left: 0,
                  top: 0,
                  right: 0,
                  bottom: 0,
                }}
              />
              <View
                style={{
                  position: "absolute",
                  top: tokens.topbar.height,
                  right: 16,
                  width: 200,
                  backgroundColor: "#1f2937",
                  borderRadius: 12,
                  paddingTop: 4,
                  paddingBottom: 4,
                }}
              >
                <Pressable
                  testID="power-shutdown"
                  onPress={() => {
                    Sevyn.exec("sevyn poweroff");
                    setPowerMenu(false);
                  }}
                  style={{
                    height: 44,
                    justifyContent: "center",
                    paddingLeft: 16,
                  }}
                >
                  <Text style={{ fontSize: 15, color: "#ffffff" }}>Shut Down</Text>
                </Pressable>
                <Pressable
                  testID="power-restart"
                  onPress={() => {
                    Sevyn.exec("sevyn reboot");
                    setPowerMenu(false);
                  }}
                  style={{
                    height: 44,
                    justifyContent: "center",
                    paddingLeft: 16,
                  }}
                >
                  <Text style={{ fontSize: 15, color: "#ffffff" }}>Restart</Text>
                </Pressable>
              </View>
            </React.Fragment>
          ) : null}
          {/* Control Center (surface (i)): a panel, not a menu —
          it hangs off the control icon at the bar's right end.
          Last child, so it paints over the desktop (and over the
          power menu, which it closes on open). */}
          {controlCenter ? (
            <ControlCenter
              mode={mode}
              accent={accent}
              onModeChange={onModeChange}
              onClose={() => setControlCenter(false)}
            />
          ) : null}
          {/* AI button + sidebar: last children, so they paint over the
          desktop (and over the power menu, which they close on
          open). The button hides while the sidebar is open. */}
          {aiOpen ? null : (
            <AiButton
              onPress={() => {
                setPowerMenu(false);
                setControlCenter(false);
                setAiOpen(true);
              }}
            />
          )}
          {aiOpen ? <AiSidebar onClose={() => setAiOpen(false)} /> : null}
          {/* Dock right-click menu (gap unit 12): last child, so it
          draws (and hit-tests) above everything else. A right-click
          on empty dock space offers nothing — only tiles forward
          onContextMenu — so there is no empty-space menu here. */}
          {dockMenu ? (
            <ContextMenu
              x={dockMenu.x}
              y={dockMenu.y}
              items={dockMenuItems(dockMenu.app)}
              onDismiss={() => setDockMenu(null)}
            />
          ) : null}
        </React.Fragment>
      ) : (
        <Onboarding onComplete={() => setOnboardingDone(true)} />
      )}
    </View>
  );
}
