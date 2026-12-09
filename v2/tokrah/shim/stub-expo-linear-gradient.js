const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View } = require("react-native");
// SevynOS M6 — expo-linear-gradient stub. Gradients are their first
// color as a solid fill (no gradient in the CPU painter).
function LinearGradient(props) {
  const colors = (props && props.colors) || ["#000000"];
  return React.createElement(
    View,
    { style: [{ backgroundColor: colors[0] }, props && props.style] },
    props && props.children,
  );
}
module.exports = { LinearGradient, default: LinearGradient };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
