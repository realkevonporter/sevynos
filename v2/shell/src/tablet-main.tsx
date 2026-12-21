// SevynOS ARM A3 — tablet shell entry.
import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { TabletShell } from "./TabletShell";
const width = Sevyn.width || 1180;
const height = Sevyn.height || 820;
render(React.createElement(TabletShell, { width, height }), { width, height, backgroundColor: "#06080F" });
