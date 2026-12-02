// SevynOS v2 M5 — Browser entry point (evaluated by Hermes in the
// host). Renders <Browser /> into the app window (M9: sized from Sevyn.width/height).

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { tokens } from "../../rn/renderer/tokens";
import { Browser } from "./Browser";

render(React.createElement(Browser), {
  width: Sevyn.width || 800,
  height: Sevyn.height || 500,
  // Matches the Browser root (Safari chrome, light) — the old sky
  // #f0f9ff showed through around the app before its first paint.
  backgroundColor: tokens.color.light.elevated,
});
