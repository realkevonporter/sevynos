// SevynOS v2 — Video entry point (evaluated by Hermes in the
// host). Renders <Video /> into the app window (M9: sized from Sevyn.width/height).

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { ErrorBoundary } from "./error-boundary";
import { Video } from "./Video";

// A render error with no boundary unmounts the root and the window
// goes blank (2026-12-04: pressing play threw in the post-play
// commit). The boundary keeps a fallback screen with a retry
// instead of the blank window.
render(React.createElement(ErrorBoundary, null, React.createElement(Video)), {
  width: Sevyn.width || 800,
  height: Sevyn.height || 500,
  backgroundColor: "#000000",
});
