const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View, Text, Pressable } = require("react-native");
// SevynOS M6 — @expo/ui stub. SwiftUI views render as plain views.
function V(props) {
  return React.createElement(
    View,
    { style: props && props.style },
    props && props.children,
  );
}
function T(props) {
  return React.createElement(
    Text,
    { style: props && props.style },
    props && props.children,
  );
}
function Button(props) {
  return React.createElement(
    Pressable,
    { onPress: props && props.onPress, style: props && props.style },
    props && props.children,
  );
}
function DateTimePicker() {
  return null;
}
module.exports = {
  View: V,
  Text: T,
  Button,
  DateTimePicker,
  VStack: V,
  HStack: V,
  Spacer: V,
  Image: V,
  List: V,
  Section: V,
  TextField: V,
  Toggle: V,
  Slider: V,
  ProgressView: V,
  default: V,
};

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
