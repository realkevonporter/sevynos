const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View } = require("react-native");
// SevynOS M6 — expo-video stub. Video is a dark placeholder rect;
// the player reports not-playing, zero duration.
function VideoView(props) {
  return React.createElement(
    View,
    { style: [{ backgroundColor: "#000000" }, props && props.style] },
    props && props.children,
  );
}
const player = {
  play: () => {},
  pause: () => {},
  seekTo: () => {},
  replace: () => {},
  remove: () => {},
  currentTime: 0,
  duration: 0,
  playing: false,
  muted: false,
  loop: false,
  playbackRate: 1,
  volume: 1,
};
module.exports = {
  VideoView,
  useVideoPlayer: () => player,
  useVideoPlayerStatus: () => ({
    playing: false,
    currentTime: 0,
    duration: 0,
    isBuffering: false,
    isLoaded: false,
    didJustFinish: false,
    error: null,
  }),
};
