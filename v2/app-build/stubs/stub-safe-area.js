// SevynOS — react-native-safe-area-context, real host backing
// (real-not-shims nav slice). Byte-identical in v2/tokrah/shim and
// v2/app-build/stubs — user apps get the same module Tokrah gets.
//
// Insets come from the host, the only side that knows the window
// mode: Sevyn.safeAreaInsets + Sevyn.onWindowMetrics (resize +
// maximized/fullscreen/top-edge changes). Truth table (32px shell
// top bar, exclusive zone 32 — see sevyn-rn-host.cc):
//   app normal/maximized: zero (maximized fills the work area
//     below the bar; a normal window owns its chrome)
//   app fullscreen: zero, top=32 while the top-edge reveal shows
//     the bar over the content
//   shell surface: top=32 (full-screen under its own bar)
//   lock/overlay: zero
// Off-host (tests, older host) the frame still measures real
// Dimensions and insets read zero — labelled, never invented:
// initialWindowMetrics.hostBacked says which world you are in.
const React = require("react");
const RN = require("react-native");
const { View } = RN;

const ZERO = { top: 0, bottom: 0, left: 0, right: 0 };

function host() {
  return typeof globalThis !== "undefined" ? globalThis.Sevyn : undefined;
}

function cleanInsets(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  for (const edge of ["top", "bottom", "left", "right"]) {
    const v = raw[edge];
    out[edge] = typeof v === "number" && v > 0 ? v : 0;
  }
  return out;
}

function hostInsets() {
  const sevyn = host();
  return sevyn ? cleanInsets(sevyn.safeAreaInsets) : null;
}

function windowFrame() {
  const sevyn = host();
  if (
    sevyn &&
    typeof sevyn.width === "number" &&
    sevyn.width > 0 &&
    typeof sevyn.height === "number" &&
    sevyn.height > 0
  ) {
    return { x: 0, y: 0, width: sevyn.width, height: sevyn.height };
  }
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

function currentMetrics() {
  const insets = hostInsets();
  return {
    insets: insets || ZERO,
    frame: windowFrame(),
    hostBacked: insets != null,
  };
}

// One host subscription, fanned out to every mounted provider.
// The host has a single onWindowMetrics slot; registering per
// provider would let the last mount steal the stream.
const metricListeners = new Set();
let hostSubscribed = false;
let lastHostMetrics = null;
function ensureHostSubscription() {
  if (hostSubscribed) return;
  const sevyn = host();
  if (!sevyn || typeof sevyn.onWindowMetrics !== "function") return;
  hostSubscribed = true;
  sevyn.onWindowMetrics((ev) => {
    const insets = cleanInsets(ev && ev.insets) || ZERO;
    const frame =
      ev && ev.frame && ev.frame.width > 0
        ? {
            x: ev.frame.x || 0,
            y: ev.frame.y || 0,
            width: ev.frame.width,
            height: ev.frame.height,
          }
        : {
            x: 0,
            y: 0,
            width: (ev && ev.width) || windowFrame().width,
            height: (ev && ev.height) || windowFrame().height,
          };
    lastHostMetrics = { insets, frame, hostBacked: true };
    for (const listener of Array.from(metricListeners)) {
      try {
        listener(lastHostMetrics);
      } catch (e) {
        // one bad subscriber must not break the metrics stream
      }
    }
  });
}

const initialWindowMetrics = currentMetrics();
// Context defaults carry the real initial metrics (not null):
// navigation libraries read the context directly during first
// render, before any provider mounts.
const SafeAreaInsetsContext = React.createContext(initialWindowMetrics.insets);
const SafeAreaFrameContext = React.createContext(initialWindowMetrics.frame);

function SafeAreaProvider(props) {
  const win =
    typeof RN.useWindowDimensions === "function" ? RN.useWindowDimensions() : null;
  const [metrics, setMetrics] = React.useState(
    () =>
      lastHostMetrics ||
      (props && props.initialMetrics
        ? {
            insets: cleanInsets(props.initialMetrics.insets) || ZERO,
            frame: props.initialMetrics.frame || windowFrame(),
            hostBacked: false,
          }
        : currentMetrics()),
  );
  const [measured, setMeasured] = React.useState(null);
  React.useEffect(() => {
    ensureHostSubscription();
    if (lastHostMetrics) setMetrics(lastHostMetrics);
    const listener = (next) => setMetrics(next);
    metricListeners.add(listener);
    return () => metricListeners.delete(listener);
  }, []);
  // Frame: measured provider layout wins (nested providers report
  // their real frame), then host metrics, then window dimensions.
  const frame =
    measured ||
    (metrics && metrics.frame) ||
    (win && win.width > 0
      ? { x: 0, y: 0, width: win.width, height: win.height }
      : windowFrame());
  const insets = (metrics && metrics.insets) || ZERO;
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

// edges: array of edge names (real package) or an object map
// {top: 'additive'|'maximum', ...} (safe-area-context v5). mode:
// 'padding' (default) or 'margin'. 'maximum' takes the larger of
// the inset and the style's existing padding/margin for that edge;
// 'additive' (and the array form) adds on top of it via style
// order — the inset style is applied after the user style only
// for maximum, before it for additive, matching the real package.
function SafeAreaView(props) {
  const insets = useSafeAreaInsets();
  const mode = props && props.mode === "margin" ? "margin" : "padding";
  const edgesProp = props && props.edges;
  const edgeModes = {};
  if (Array.isArray(edgesProp)) {
    for (const edge of edgesProp) edgeModes[edge] = "additive";
  } else if (edgesProp && typeof edgesProp === "object") {
    for (const edge of Object.keys(edgesProp)) edgeModes[edge] = edgesProp[edge];
  } else {
    for (const edge of ["top", "bottom", "left", "right"]) {
      edgeModes[edge] = "additive";
    }
  }
  const flat = {};
  const collect = (style) => {
    if (!style) return;
    if (Array.isArray(style)) {
      style.forEach(collect);
      return;
    }
    if (typeof style === "object") Object.assign(flat, style);
  };
  collect(props && props.style);
  const insetStyle = {};
  let hasMaximum = false;
  for (const edge of Object.keys(edgeModes)) {
    const key =
      mode +
      (edge === "top"
        ? "Top"
        : edge === "bottom"
          ? "Bottom"
          : edge === "left"
            ? "Left"
            : "Right");
    const inset = insets[edge] || 0;
    if (edgeModes[edge] === "maximum") {
      hasMaximum = true;
      const existing = typeof flat[key] === "number" ? flat[key] : 0;
      insetStyle[key] = Math.max(existing, inset);
    } else if (edgeModes[edge] === "off") {
      // explicitly disabled edge: no inset applied
    } else {
      insetStyle[key] = inset;
    }
  }
  const rest = Object.assign({}, props);
  delete rest.edges;
  delete rest.mode;
  const style = hasMaximum
    ? [props && props.style, insetStyle]
    : [insetStyle, props && props.style];
  return React.createElement(
    View,
    Object.assign({}, rest, { style }),
    props && props.children,
  );
}

function useLiveMetrics() {
  const [metrics, setMetrics] = React.useState(() => lastHostMetrics || currentMetrics());
  React.useEffect(() => {
    ensureHostSubscription();
    if (lastHostMetrics) setMetrics(lastHostMetrics);
    const listener = (next) => setMetrics(next);
    metricListeners.add(listener);
    return () => metricListeners.delete(listener);
  }, []);
  return metrics;
}
function useSafeAreaInsets() {
  // Outside a provider the real package throws; Tokrah and
  // navigation libraries read this during first render before a
  // provider mounts, so answer with live host metrics instead of
  // a stale zero — still truthful, never invented. The live
  // subscription keeps hook consumers current on fullscreen /
  // top-edge reveal even without a provider above them.
  const ctx = React.useContext(SafeAreaInsetsContext);
  const live = useLiveMetrics();
  return (live && live.hostBacked && live.insets) || ctx || currentMetrics().insets;
}
function useSafeAreaFrame() {
  const ctx = React.useContext(SafeAreaFrameContext);
  const live = useLiveMetrics();
  return (live && live.hostBacked && live.frame) || ctx || windowFrame();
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
