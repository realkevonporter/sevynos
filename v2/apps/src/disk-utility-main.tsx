// SevynOS Disk Utility entry point (Hermes host).
import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { ErrorBoundary } from "./error-boundary";
import { DiskUtility } from "./DiskUtility";

render(
  React.createElement(ErrorBoundary, null, React.createElement(DiskUtility)),
  {
    width: Sevyn.width || 900,
    height: Sevyn.height || 640,
    backgroundColor: "#0b0f14",
  },
);
