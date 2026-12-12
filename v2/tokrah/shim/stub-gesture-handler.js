// SevynOS M6 — react-native-gesture-handler stub.
// Gestures are inert on the SevynOS host (no gesture recogniser in
// the v2 renderer): detectors and swipeables render their children,
// taps still work through the host's Pressable hit-testing.
const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View, ScrollView: RNScrollView } = require("react-native");

function GestureHandlerRootView(props) {
  // Forward layout/identity props: Tokrah's Discover deck measures
  // its viewport through GestureHandlerRootView onLayout — dropping
  // it left the deck at its 360x600 default and the card undersized
  // (2026-12-12 GF65).
  return React.createElement(
    View,
    {
      style: props && props.style,
      onLayout: props && props.onLayout,
      testID: props && props.testID,
      accessibilityLabel: props && props.accessibilityLabel,
    },
    props && props.children,
  );
}
function GestureDetector(props) {
  return React.createElement(React.Fragment, null, props && props.children);
}
function chainable() {
  const g = {
    onBegin: () => g,
    onStart: () => g,
    onUpdate: () => g,
    onEnd: () => g,
    onFinalize: () => g,
    onChange: () => g,
    enabled: () => g,
    runOnJS: () => g,
    withTestId: () => g,
    minDistance: () => g,
    maxDuration: () => g,
    numberOfTaps: () => g,
    numberOfPointers: () => g,
    direction: () => g,
    activeOffsetX: () => g,
    activeOffsetY: () => g,
    failOffsetX: () => g,
    failOffsetY: () => g,
    simultaneousWithExternalGesture: () => g,
    requireExternalGestureToFail: () => g,
    blocksExternalGesture: () => g,
    averageTouches: () => g,
    enableTrackpadTwoFingerGesture: () => g,
  };
  return g;
}
const Gesture = {
  Tap: () => chainable(),
  Pan: () => chainable(),
  Pinch: () => chainable(),
  Rotation: () => chainable(),
  LongPress: () => chainable(),
  Fling: () => chainable(),
  Native: () => chainable(),
  Manual: () => chainable(),
  Hover: () => chainable(),
  Race: (...gs) => chainable(),
  Simultaneous: (...gs) => chainable(),
  Exclusive: (...gs) => chainable(),
};
function Swipeable(props) {
  return React.createElement(
    View,
    {
      style: props && props.style,
      onLayout: props && props.onLayout,
      testID: props && props.testID,
    },
    props && props.children,
  );
}
function ScrollView(props) {
  return React.createElement(RNScrollView, props, props && props.children);
}
module.exports = {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
  ScrollView,
  Swipeable,
};
