// SevynOS W7 — react-native-safe-area-context, SevynOS-side.
// Real frame from the window (Dimensions / useWindowDimensions,
// updated on resize — the old stub hardcoded 800x500, which broke
// layout in portrait Tokrah windows), insets zero (windowed apps
// own their chrome; no notch/status-bar overlap on SevynOS),
// SafeAreaView pads by insets honoring `edges`, provider measures
// its own layout so nested providers report their real frame.
const React = require("react");
const RN = require("react-native");
const { View } = RN;

const ZERO = { top: 0, bottom: 0, left: 0, right: 0 };

function windowFrame() {
  try {
    const d = RN.Dimensions && RN.Dimensions.get("window");
    if (d && d.width > 0 && d.height > 0) {
      return { x: 0, y: 0, width: d.width, height: d.height };
    }
  } catch (e) {
    // fall through
  }
  return { x: 0, y: 0, width: 800, height: 500 };
}

const SafeAreaInsetsContext = React.createContext(ZERO);
const SafeAreaFrameContext = React.createContext(windowFrame());
const initialWindowMetrics = { insets: ZERO, frame: windowFrame() };

function SafeAreaProvider(props) {
  const win =
    typeof RN.useWindowDimensions === "function" ? RN.useWindowDimensions() : null;
  const [measured, setMeasured] = React.useState(null);
  const frame =
    measured ||
    (win && win.width > 0
      ? { x: 0, y: 0, width: win.width, height: win.height }
      : windowFrame());
  const insets = (props && props.initialMetrics && props.initialMetrics.insets) || ZERO;
  const onLayout = (e) => {
    const l = e && e.nativeEvent && e.nativeEvent.layout;
    if (l && l.width > 0) {
      setMeasured({ x: l.x || 0, y: l.y || 0, width: l.width, height: l.height });
    }
    if (props && typeof props.onLayout === "function") props.onLayout(e);
  };
  return React.createElement(
    View,
    { style: [{ flex: 1 }, props && props.style], onLayout },
    React.createElement(
      SafeAreaFrameContext.Provider,
      { value: frame },
      React.createElement(
        SafeAreaInsetsContext.Provider,
        { value: insets },
        props && props.children,
      ),
    ),
  );
}

function SafeAreaView(props) {
  const insets = React.useContext(SafeAreaInsetsContext) || ZERO;
  const edges = (props && props.edges) || ["top", "bottom", "left", "right"];
  const pad = {};
  for (const edge of edges) {
    const key =
      edge === "top"
        ? "paddingTop"
        : edge === "bottom"
          ? "paddingBottom"
          : edge === "left"
            ? "paddingLeft"
            : "paddingRight";
    pad[key] = insets[edge] || 0;
  }
  const rest = Object.assign({}, props);
  delete rest.edges;
  return React.createElement(
    View,
    Object.assign({}, rest, { style: [pad, props && props.style] }),
    props && props.children,
  );
}

function useSafeAreaInsets() {
  return React.useContext(SafeAreaInsetsContext) || ZERO;
}
function useSafeAreaFrame() {
  return React.useContext(SafeAreaFrameContext) || windowFrame();
}
// Real package also exports these (some libs probe them).
const SafeAreaInsetsContextCompat = SafeAreaInsetsContext;

module.exports = {
  SafeAreaProvider,
  SafeAreaView,
  SafeAreaInsetsContext,
  SafeAreaFrameContext,
  SafeAreaInsetsContextCompat,
  initialWindowMetrics,
  useSafeAreaInsets,
  useSafeAreaFrame,
  default: SafeAreaProvider,
};
Object.defineProperty(module.exports, "__esModule", { value: true });
