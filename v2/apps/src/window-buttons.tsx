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
import { Pressable, Text, View } from "react-native";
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

function trafficLight(
  label: string,
  glyph: string,
  color: string,
  active: boolean,
  onPress: () => void,
  last = false,
) {
  return (
    <Pressable
      key={label}
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        width: 12,
        height: 12,
        borderRadius: 6,
        marginRight: last ? 0 : 8,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: active ? color : "#c8c8cc",
      }}
    >
      <Text
        style={{
          fontSize: 8,
          lineHeight: 10,
          fontWeight: "700",
          color: active ? "rgba(0,0,0,0.55)" : "rgba(0,0,0,0.35)",
        }}
      >
        {glyph}
      </Text>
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
        paddingLeft: 10,
        paddingRight: 2,
      }}
    >
      {trafficLight(
        "Minimize window",
        "−",
        "#febc2e",
        active,
        run("minimize", () => Sevyn.minimizeApp()),
      )}
      {trafficLight(
        expanded ? "Restore window" : "Maximize window",
        expanded ? "−" : "+",
        "#28c840",
        active,
        run(expanded ? "restore" : "maximize", () =>
          snap.fullscreen
            ? Sevyn.unfullscreenApp()
            : snap.maximized
              ? Sevyn.unmaximizeApp()
              : Sevyn.maximizeApp(),
        ),
      )}
      {trafficLight(
        "Close window",
        "×",
        "#ff5f57",
        active,
        run("close", () => Sevyn.closeApp()),
        true,
      )}
    </View>
  );
}
