// SevynOS v2 — lock entry point (evaluated by Hermes in the lock client).
// Renders <LockMinimal /> into the session-lock surface: the P3 proof
// bundle (plain dark background + dots + digit pad), NOT the P4
// Lock.tsx — P4 replaces this entry with the Apple-inspired lock UI.
//
// The host sets Sevyn.width/height from the real surface size (the
// lock-surface configure: the output's native mode), falling back to
// 1024x768.

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { LockMinimal } from "./LockMinimal";

render(React.createElement(LockMinimal), {
  width: Sevyn.width || 1024,
  height: Sevyn.height || 768,
  backgroundColor: "#0b0b0f",
});
