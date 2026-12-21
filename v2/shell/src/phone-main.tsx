// SevynOS ARM A1 — phone shell entry point (Hermes in the host).
// QEMU aarch64 / Pi boot smoke renders this to lock -> home; the
// desktop entry (main.tsx) is untouched.

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { PhoneShell } from "./PhoneShell";

const width = Sevyn.width || 390;
const height = Sevyn.height || 844;

render(React.createElement(PhoneShell, { width, height }), {
  width,
  height,
  backgroundColor: "#06080F",
});
