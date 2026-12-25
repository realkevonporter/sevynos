// SevynOS v2 — Sevyn Runner entry point (evaluated by Hermes in
// the host). Renders <Runner /> into the app window, sized from
// Sevyn.width/height like solitaire-main.tsx.

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { ErrorBoundary } from "./error-boundary";
import { Runner } from "./Runner";

render(React.createElement(ErrorBoundary, null, React.createElement(Runner)), {
  width: Sevyn.width || 800,
  height: Sevyn.height || 500,
  backgroundColor: "#111827",
});
