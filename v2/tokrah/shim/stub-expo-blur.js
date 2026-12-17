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
  // No native component (reconciler/tests): frosted scrim fallback.
  // Still obscures — a BlurView must never be transparent, or
  // privacy veils (Crew) leak their content.
  const dark = tint.indexOf("dark") !== -1;
  const alpha = Math.min(
    0.97,
    0.35 + (Math.max(0, Math.min(100, intensity)) / 100) * 0.6,
  );
  const bg = dark ? "rgba(0,0,0," + alpha + ")" : "rgba(255,255,255," + alpha + ")";
  const style = Array.isArray(p.style)
    ? p.style.concat([{ backgroundColor: bg }])
    : [p.style, { backgroundColor: bg }];
  return React.createElement(View, { style, pointerEvents: p.pointerEvents }, p.children);
}
module.exports = { BlurView, default: BlurView };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
