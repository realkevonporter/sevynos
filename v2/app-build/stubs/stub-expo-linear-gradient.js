const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View } = require("react-native");

// SevynOS — expo-linear-gradient, real implementation over RN's
// backgroundImage style. The host paints linear gradients on both
// paths (Fabric mount reads the vendored backgroundImage props;
// the reconciler renderer parses the same style), CPU painter and
// GPU presenter alike, clipped by the view's border radius.
//
// The expo API maps onto CSS linear-gradient: colors/locations
// become colour stops, start/end become the gradient angle
// (default start {x: 0.5, y: 0} -> end {x: 0.5, y: 1} is 180deg,
// to bottom). The angle comes from the start->end vector in unit
// space — vertical/horizontal are exact; a diagonal keeps its
// unit-space direction on any aspect (CSS/RN platform semantics,
// where expo's native view scales the points by the bounds).
// `dither` is accepted and ignored (the host interpolates in
// sRGB; banding behaviour is the painter's, not the API's).
function pointOf(value, fallback) {
  if (Array.isArray(value) && value.length >= 2) return { x: value[0], y: value[1] };
  if (value && typeof value.x === "number" && typeof value.y === "number") return value;
  return fallback;
}

function LinearGradient(props) {
  const { colors, locations, start, end, dither, style, children, ...rest } = props || {};
  const stops = Array.isArray(colors) && colors.length > 0 ? colors : ["#000000"];
  const from = pointOf(start, { x: 0.5, y: 0 });
  const to = pointOf(end, { x: 0.5, y: 1 });
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const angle = dx === 0 && dy === 0 ? 180 : (Math.atan2(dx, -dy) * 180) / Math.PI;
  const hasLocations = Array.isArray(locations) && locations.length === stops.length;
  const stopText = stops
    .map((color, i) => (hasLocations ? `${color} ${locations[i] * 100}%` : `${color}`))
    .join(", ");
  const backgroundImage = `linear-gradient(${angle}deg, ${stopText})`;
  return React.createElement(
    View,
    { ...rest, style: [style, { backgroundImage }] },
    children,
  );
}
module.exports = { LinearGradient, default: LinearGradient };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
