// SevynOS ARM Emulator entry point (evaluated by Hermes in the
// host). Renders <Emulator /> into the app window.

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { ErrorBoundary } from "./error-boundary";
import { Emulator } from "./Emulator";

render(React.createElement(ErrorBoundary, null, React.createElement(Emulator)), {
  width: Sevyn.width || 900,
  height: Sevyn.height || 760,
  backgroundColor: "#0b0f14",
});
