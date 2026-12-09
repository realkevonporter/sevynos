// SevynOS v2 — Maps entry point (evaluated by Hermes in the
// host). Renders <Maps /> into the app window (M9: sized from Sevyn.width/height).

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { ErrorBoundary } from "./error-boundary";
import { Maps } from "./Maps";

// A render error with no boundary unmounts the root and the window
// goes blank (2026-12-04: pressing play threw in the post-play
// commit). The boundary keeps a fallback screen with a retry
// instead of the blank window.
render(React.createElement(ErrorBoundary, null, React.createElement(Maps)), {
  width: Sevyn.width || 800,
  height: Sevyn.height || 500,
  backgroundColor: "#ffffff",
});
