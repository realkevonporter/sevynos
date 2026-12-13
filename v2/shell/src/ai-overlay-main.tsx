// SevynOS v2 — AI overlay entry point (evaluated by Hermes in the overlay client).
// Renders <AiOverlay /> into the Overlay layer surface: the shell's
// floating AI button opens it (status `ai.overlay` = "open"), and
// closing sets it back to "closed". The chat session lives in the
// overlay process — the overlay root owns it end to end (open on
// first send, end on close, via AiSidebar), so no chat state crosses
// processes.
//
// The host sets Sevyn.width/height from the real surface size (the
// layer-surface configure: 360 x (output height - 32)), falling back
// to 1024x768.
//
// The clear colour behind the root is the mode's surface at process
// start (P9e): the sidebar covers the surface in both modes, so this
// only ever shows at a resize edge — but a dark clear in light mode
// would flash. The mode is re-read per render in AiOverlay; this is
// only the startup value.

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { tokens } from "../../rn/renderer/tokens";
import { AiOverlay } from "./AiOverlay";
import { normalizeThemeMode, type ThemeMode } from "./theme";

// Same `sevyn settings get` read as Shell.tsx: the CLI prints
// `key=value` after the exit-code line; null repairs to dark.
function readMode(): ThemeMode {
  const raw = Sevyn.exec("sevyn settings get mode");
  const nl = raw.indexOf("\n");
  if (nl < 0) return "dark";
  const m = raw.slice(nl + 1).match(/mode=([^\s]+)/);
  return normalizeThemeMode(m ? m[1] : null);
}

// Primary display (Genesis display-primary): the overlay is its
// own host process with its own layer surface, so it applies the
// remembered primary itself — the shell's boot apply re-homes
// only the shell surface. Best-effort: a primary not yet bound
// is recorded in the host and re-homes on hotplug.
function applyDisplayPrimary(): void {
  if (typeof Sevyn.setDisplayPrimary !== "function") return;
  const raw = Sevyn.exec("sevyn settings get displayPrimary");
  const nl = raw.indexOf("\n");
  if (nl < 0) return;
  const m = raw.slice(nl + 1).match(/displayPrimary=([^\s]+)/);
  if (m && !Sevyn.setDisplayPrimary(m[1])) {
    Sevyn.log("overlay: boot display primary " + m[1] + " failed");
  }
}
applyDisplayPrimary();

render(React.createElement(AiOverlay), {
  width: Sevyn.width || 1024,
  height: Sevyn.height || 768,
  backgroundColor: tokens.color[readMode()].surface,
});
