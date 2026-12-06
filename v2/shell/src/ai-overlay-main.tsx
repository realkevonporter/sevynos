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

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { AiOverlay } from "./AiOverlay";

render(React.createElement(AiOverlay), {
  width: Sevyn.width || 1024,
  height: Sevyn.height || 768,
  backgroundColor: "#0b0b0f",
});
