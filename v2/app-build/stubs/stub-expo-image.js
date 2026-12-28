// SevynOS M6 — expo-image stub.
// The v2 renderer paints local PNGs; remote images (Tokrah's CDN
// URLs) have no fetch path in the host yet, so they render as a
// tinted placeholder rect with the same layout. Local Metro assets
// (require('./x.png') -> asset id) render through the host Image.
const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { Image, View } = require("react-native");
const { normalizeSource } = require("./image-source");

function ExpoImage(props) {
  const source = normalizeSource(props && props.source, 0);
  const uri = source && typeof source === "object" ? source.uri : null;
  if (typeof source === "number" || (uri && uri.startsWith("asset:"))) {
    return React.createElement(Image, { ...props, source });
  }
  return React.createElement(View, {
    style: [{ backgroundColor: "#e5e7eb" }, props && props.style],
  });
}
ExpoImage.prefetch = () => Promise.resolve(true);
ExpoImage.clearMemoryCache = () => Promise.resolve(true);
ExpoImage.clearDiskCache = () => Promise.resolve(true);
ExpoImage.loadAsync = () => Promise.resolve();
module.exports = { Image: ExpoImage, default: ExpoImage };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
