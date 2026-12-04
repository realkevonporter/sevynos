// SevynOS window state — the active-state hook for apps.
//
// S2 deleted the app-drawn title bars (the WindowButtons component
// lived here): the compositor frame now owns the title bar and the
// window controls. What remains is useWindowActive, which reads the
// window-state store ({maximized, fullscreen, active}, fed by the
// host's configure parsing). Files uses it to pause its volume
// refresh while the window is inactive; Installer uses it to dim
// its header. Nothing else reads the store's active flag.

import * as React from "react";
import {
  subscribeWindowState,
  getWindowStateSnapshot,
} from "../../rn/renderer/sevyn-renderer";

export function useWindowActive(): boolean {
  const snap = React.useSyncExternalStore(subscribeWindowState, getWindowStateSnapshot);
  return snap.active;
}
