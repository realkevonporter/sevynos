const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { Text } = require("react-native");
// SevynOS M6 — expo-symbols stub. SF Symbols are text glyphs.
const GLYPHS = {
  "heart.fill": "♥",
  heart: "♡",
  "star.fill": "★",
  star: "☆",
  "house.fill": "⌂",
  house: "⌂",
  "person.fill": "●",
  person: "○",
  magnifyingglass: "⌕",
  plus: "+",
  xmark: "✕",
  checkmark: "✓",
  "chevron.right": "›",
  "chevron.left": "‹",
  "chevron.down": "⌄",
  "chevron.up": "⌃",
  "bell.fill": "🔔",
  bell: "🔔",
  "message.fill": "💬",
  message: "💬",
  "camera.fill": "📷",
  camera: "📷",
  "play.fill": "▶",
  play: "▶",
  "pause.fill": "⏸",
  "music.note": "♪",
  "gearshape.fill": "⚙",
  gear: "⚙",
  "trash.fill": "🗑",
  trash: "🗑",
  "square.and.arrow.up": "⬆",
  ellipsis: "…",
  "eye.fill": "👁",
  eye: "👁",
  "lock.fill": "🔒",
  lock: "🔒",
  calendar: "📅",
  "clock.fill": "🕐",
  clock: "🕐",
  "location.fill": "📍",
  location: "📍",
  "video.fill": "🎥",
  video: "🎥",
  "mic.fill": "🎤",
  mic: "🎤",
  "phone.fill": "📞",
  phone: "📞",
  "envelope.fill": "✉",
  envelope: "✉",
  "bookmark.fill": "🔖",
  bookmark: "🔖",
  share: "⬆",
  "arrow.left": "←",
  "arrow.right": "→",
  "arrow.up": "↑",
  "arrow.down": "↓",
};
function SymbolView(props) {
  return React.createElement(
    Text,
    { style: [{ fontSize: (props && props.size) || 20 }, props && props.style] },
    GLYPHS[props && props.name] || "•",
  );
}
const SymbolWeight = {
  Ultralight: "ultralight",
  Thin: "thin",
  Light: "light",
  Regular: "regular",
  Medium: "medium",
  Semibold: "semibold",
  Bold: "bold",
  Heavy: "heavy",
  Black: "black",
};
module.exports = { SymbolView, SymbolWeight, default: SymbolView };

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
