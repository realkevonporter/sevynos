// SevynOS M6 — `expo-glass-effect` stub (Apple Liquid Glass). There
// is no such native module on the SevynOS host, so the glass
// containers render as plain Views and the availability checks
// answer false.
"use strict";
const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View } = require("react-native");

function GlassView(props) {
  return React.createElement(View, props);
}
function GlassContainer(props) {
  return React.createElement(View, props);
}

module.exports = {
  GlassView,
  GlassContainer,
  isLiquidGlassAvailable: () => false,
  isGlassEffectAPIAvailable: () => false,
};
