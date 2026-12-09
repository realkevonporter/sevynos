// SevynOS v2 — lock entry point (evaluated by Hermes in the lock client).
// Renders <Lock /> into the session-lock surface: the P4 Apple-inspired
// lock UI (clock + date over the wallpaper, notification stack,
// tap-to-reveal digit pad, D-L3 delays, Sevyn ID recovery view).
//
// The host sets Sevyn.width/height from the real surface size (the
// lock-surface configure: the output's native mode), falling back to
// 1024x768.

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { Lock } from "./Lock";

render(React.createElement(Lock), {
  width: Sevyn.width || 1024,
  height: Sevyn.height || 768,
  backgroundColor: "#0b0b0f",
});
