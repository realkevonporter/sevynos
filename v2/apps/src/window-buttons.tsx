// SevynOS window fix — the title-bar window controls, shared by the
// template (App.tsx) and the four apps with their own title bars
// (Browser, Files, Settings, Terminal).
//
// Minimize hides the window (a dock click restores it through the
// focus path); the middle button toggles maximize/restore (the
// compositor confirms it through the configure states) and shows ❐
// while the window is fullscreen OR maximized — either expanded
// state. While fullscreen the controls are hidden until the pointer
// goes to the top edge (the S1 top-edge reveal, macOS-style): the
// host reports the reveal through the window-state store, and only
// then do the controls appear — the middle button is the fullscreen
// exit (❐, unfullscreenApp) while fullscreen. A title-bar
// double-click no longer toggles anything: the host handler is gone
// in S1, and the compositor frame owns fullscreen entry (its ▢
// button or its title-bar double-click). The two gestures swapped
// meanings by Kevon's ruling (2026-11-29): ▢ used to toggle
// fullscreen and the double-click used to toggle maximize.
//
// The window's active state (keyboard focus) for title bars: a
// title bar dims its title + controls when the window loses focus
// (a click on the desktop gives the shell focus). The store is
// shared with WindowButtons below, so the title text and the
// buttons always agree. All title bars are dark today (white title
// on the app color), so the dim colour is the dark secondary text
// token; a light title bar would use color.light.textSecondary.
//
// Layout (must match the host's kCloseZoneWidth = 100): three 28px
// buttons at the right end of the 40px title bar, inside the 12px
// right padding. The host excludes that zone from the move region,
// so presses here reach the Pressables instead of starting a drag.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import {
  subscribeWindowState,
  getWindowStateSnapshot,
} from "../../rn/renderer/sevyn-renderer";
import { tokens } from "../../rn/renderer/tokens";

export function useWindowActive(): boolean {
  const snap = React.useSyncExternalStore(subscribeWindowState, getWindowStateSnapshot);
  return snap.active;
}

const BTN_STYLE = {
  width: 28,
  height: 28,
  borderRadius: 6,
  justifyContent: "center",
  alignItems: "center",
};

export function WindowButtons(): React.ReactElement | null {
  const snap = React.useSyncExternalStore(subscribeWindowState, getWindowStateSnapshot);
  const expanded = snap.maximized || snap.fullscreen;
  const glyphColor = snap.active ? "#ffffff" : tokens.color.dark.textSecondary;
  // Top-edge reveal (S1): while fullscreen the controls stay hidden
  // until the pointer goes to the top edge — the host reports the
  // reveal, and only then do the buttons appear. (The close X lives
  // outside this component and stays visible throughout.)
  if (snap.fullscreen && !snap.topEdge) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <Pressable
        onPress={() => {
          Sevyn.minimizeApp();
        }}
        style={BTN_STYLE}
      >
        <Text style={{ fontSize: 16, color: glyphColor, textAlign: "center" }}>—</Text>
      </Pressable>
      <Pressable
        onPress={() => {
          // Fullscreen + revealed: the middle button is the
          // fullscreen exit (the reveal's exit control). Otherwise
          // it toggles maximize/restore as before.
          if (snap.fullscreen) Sevyn.unfullscreenApp();
          else if (snap.maximized) Sevyn.unmaximizeApp();
          else Sevyn.maximizeApp();
        }}
        style={BTN_STYLE}
      >
        <Text style={{ fontSize: 14, color: glyphColor, textAlign: "center" }}>
          {expanded ? "❐" : "▢"}
        </Text>
      </Pressable>
    </View>
  );
}
