// SevynOS — expo-blur, SevynOS-side implementation.
// Byte-identical copy in v2/app-build/stubs/ (user apps import
// the same implementation Tokrah does).
const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View } = require("react-native");

// expo-blur over the native SevynBlurView Fabric component: the
// mount emits a BackdropBlur draw op and both painters blur the
// already-painted backdrop under the rect (Crew privacy veil,
// frosted chrome). This replaces the transparent plain-View stub
// that left Crew posts fully readable on SevynOS.
let NativeBlurView = null;
try {
  const Registry = require("react-native/Libraries/NativeComponent/NativeComponentRegistry");
  NativeBlurView = Registry.get("SevynBlurView", () => ({
    uiViewClassName: "SevynBlurView",
    validAttributes: { intensity: true, tint: true },
    directEventTypes: {},
  }));
} catch (e) {
  NativeBlurView = null;
}

function BlurView(props) {
  const p = props || {};
  const intensity = typeof p.intensity === "number" ? p.intensity : 50;
  const tint = typeof p.tint === "string" ? p.tint : "default";
  if (NativeBlurView) {
    return React.createElement(
      NativeBlurView,
      { style: p.style, intensity, tint, pointerEvents: p.pointerEvents },
      p.children,
    );
  }
  // Reconciler renderer: the host "BlurView" component emits a
  // real BackdropBlur op (same painters as Fabric). No scrim.
  return React.createElement(
    "BlurView",
    { style: p.style, intensity, tint, pointerEvents: p.pointerEvents },
    p.children,
  );
}
module.exports = { BlurView, default: BlurView };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
