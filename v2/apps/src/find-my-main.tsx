// SevynOS Find My entry point (Hermes host).
import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { ErrorBoundary } from "./error-boundary";
import { FindMy } from "./FindMy";
render(React.createElement(ErrorBoundary, null, React.createElement(FindMy)), {
  width: Sevyn.width || 900,
  height: Sevyn.height || 640,
  backgroundColor: "#0b0f14",
});
