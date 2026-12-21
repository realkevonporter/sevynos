// SevynOS ARM A3 — TV shell entry (Pi/stick).
import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { TvShell } from "./TvShell";
const width = Sevyn.width || 1920;
const height = Sevyn.height || 1080;
render(React.createElement(TvShell, { width, height }), { width, height, backgroundColor: "#06080F" });
