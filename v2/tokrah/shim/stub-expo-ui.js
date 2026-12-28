const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View, Text, Pressable } = require("react-native");
// SevynOS M6 — @expo/ui stub. real RN components (DateTimePicker steps value, fires onChange).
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
function DateTimePicker(props) {
  const p = props || {};
  const value = p.value instanceof Date ? p.value : new Date(p.value || Date.now());
  const step = p.mode === "time" ? 15 * 60000 : 86400000;
  const btn = (label, delta) => React.createElement(Pressable, { onPress: () => p.onChange && p.onChange({ type: "set" }, new Date(value.getTime() + delta)) }, React.createElement(Text, null, label));
  return React.createElement(View, { style: [{ flexDirection: "row", alignItems: "center", gap: 12 }, p.style] },
    btn("-", -step),
    React.createElement(Text, null, p.mode === "time" ? value.toLocaleTimeString() : value.toLocaleDateString()),
    btn("+", step));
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
