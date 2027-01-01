// SevynOS window controls — the traffic lights for headerless
// windows, plus the active-state hook for apps.
//
// S2 deleted the app-drawn title bars: the compositor frame owns
// the title bar and the window controls for headered windows.
// An app that opts out in its manifest ("window":
// {"header": false}, e.g. Falcon) has no frame, so it draws its
// own controls with WindowButtons below and drags by its own
// toolbar (startWindowDrag). Sevyn.windowHeader tells the app
// which world it is in: false only when the opt-out was honored,
// so the controls never duplicate a compositor header that
// stayed. useWindowActive reads the window-state store
// ({maximized, fullscreen, active}, fed by the host's configure
// parsing); Files uses it to pause its volume refresh while the
// window is inactive, Installer to dim its header.

import * as React from "react";
import { Pressable, View } from "react-native";
// Bare "sevyn-renderer", not a relative path into v2/rn: this
// module is shared by the esbuild stock apps (Files/Installer)
// and the Fabric/Metro browser bundle, whose watchFolders cover
// src/browser, src, and the staged toolchain — a relative import
// to v2/rn/renderer is outside every watchFolder, so Metro fails
// to resolve it and the nightly image build dies bundling
// Falcon (Public build 53189135316). Metro (metro.config.js),
// build-user-app.mjs, and build-app.mjs all map the bare name
// to the same renderer file.
import {
  subscribeWindowState,
  getWindowStateSnapshot,
} from "sevyn-renderer";

export function useWindowActive(): boolean {
  const snap = React.useSyncExternalStore(subscribeWindowState, getWindowStateSnapshot);
  return snap.active;
}

// True when the compositor draws the window header (the default,
// and the fallback when it refuses the opt-out). Headerless apps
// render WindowButtons only when this is false.
export function useWindowHeader(): boolean {
  return typeof Sevyn === "undefined" || Sevyn.windowHeader !== false;
}

// Begin an interactive window move from a press on the app's
// drag area (toolbar background). The host carries the last
// press serial into xdg_toplevel_move; the compositor owns the
// grab from there. A no-op on a host without the verb.
export function startWindowDrag(): void {
  try {
    if (typeof Sevyn !== "undefined" && typeof Sevyn.startWindowMove === "function")
      Sevyn.startWindowMove();
  } catch {}
}

// One traffic light, drawn exactly as the Genesis compositor
// frame draws its header buttons (frame.rs): a 12px circle
// centered in a 28px hit rect (the rects are the hit targets,
// 28px pitch), macOS colors, gray #d6d6d6 while inactive, a
// subtle dark rim, hover darkens 12% and pressed 25%. The
// glyphs are the frame's geometry in a 7px box with a 1.5px
// stroke at black 55% — a horizontal bar for minimize, a
// hollow square for maximize/restore, two diagonal bars for
// close — not text glyphs (Kevon 2027-01-01: the headerless
// lights had different icons from the window header actions,
// and green showed +/− where the header shows the square).
// The frame shows glyphs on hover only; these stay visible
// because Fabric Pressable hover delivery is unproven on the
// GF65, and an icon that never appears is worse than one that
// always does. Hover/press darkening still applies when the
// events arrive.
type LightKind = "minimize" | "maximize" | "close";

function LightGlyph({ kind }: { kind: LightKind }) {
  const color = "rgba(0,0,0,0.55)";
  if (kind === "minimize") {
    return <View style={{ width: 7, height: 1.5, backgroundColor: color }} />;
  }
  if (kind === "maximize") {
    return (
      <View
        style={{
          width: 7,
          height: 7,
          borderWidth: 1.5,
          borderColor: color,
          backgroundColor: "transparent",
        }}
      />
    );
  }
  return (
    <View style={{ width: 7, height: 7 }}>
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 2.75,
          width: 7,
          height: 1.5,
          backgroundColor: color,
          transform: [{ rotate: "45deg" }],
        }}
      />
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 2.75,
          width: 7,
          height: 1.5,
          backgroundColor: color,
          transform: [{ rotate: "-45deg" }],
        }}
      />
    </View>
  );
}

function TrafficLight(props: {
  label: string;
  kind: LightKind;
  color: string;
  active: boolean;
  onPress: () => void;
}) {
  const [hovered, setHovered] = React.useState(false);
  const [pressed, setPressed] = React.useState(false);
  const darken = pressed ? 0.25 : hovered ? 0.12 : 0;
  return (
    <Pressable
      accessibilityLabel={props.label}
      onPress={props.onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={{
        width: 28,
        height: 28,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        style={{
          width: 12,
          height: 12,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: "rgba(0,0,0,0.15)",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: props.active ? props.color : "#d6d6d6",
        }}
      >
        {darken > 0 ? (
          <View
            style={{
              position: "absolute",
              left: -1,
              top: -1,
              width: 12,
              height: 12,
              borderRadius: 6,
              backgroundColor: `rgba(0,0,0,${darken})`,
            }}
          />
        ) : null}
        <LightGlyph kind={props.kind} />
      </View>
    </Pressable>
  );
}

// Traffic-light minimize / maximize(-restore) / close for a
// headerless window, at the complete right of the app's toolbar,
// ordered yellow, green, red (Kevon 2027-01-01) so close sits at
// the far edge. Dimmed
// to gray while the window is inactive (macOS behavior). The
// green button restores a maximized window and exits
// fullscreen; otherwise it maximizes. Every verb is the real
// host bridge (closeApp/minimizeApp/maximizeApp/
// unmaximizeApp/unfullscreenApp) — a refused verb logs, never
// fakes the state.
export function WindowButtons() {
  const snap = React.useSyncExternalStore(subscribeWindowState, getWindowStateSnapshot);
  const active = snap.active;
  const expanded = snap.maximized || snap.fullscreen;
  const run = (label: string, fn: () => boolean) => () => {
    let ok = false;
    try {
      ok = fn();
    } catch {}
    if (!ok) {
      try {
        Sevyn.log("WINDOW " + label + " refused by host");
      } catch {}
    }
  };
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
      }}
    >
      <TrafficLight
        label="Minimize window"
        kind="minimize"
        color="#febc2e"
        active={active}
        onPress={run("minimize", () => Sevyn.minimizeApp())}
      />
      <TrafficLight
        label={expanded ? "Restore window" : "Maximize window"}
        kind="maximize"
        color="#28c840"
        active={active}
        onPress={run(expanded ? "restore" : "maximize", () =>
          snap.fullscreen
            ? Sevyn.unfullscreenApp()
            : snap.maximized
              ? Sevyn.unmaximizeApp()
              : Sevyn.maximizeApp(),
        )}
      />
      <TrafficLight
        label="Close window"
        kind="close"
        color="#ff5f57"
        active={active}
        onPress={run("close", () => Sevyn.closeApp())}
      />
    </View>
  );
}
