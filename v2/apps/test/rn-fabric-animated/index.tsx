// W5 — the Fabric Animated probe bundle: the smallest bundle that proves
// the native Animated backend runs, driven by B1e's frame clock. TWO
// Animated.Views, one per backend path — they must be SEPARATE views,
// not one view animating both props (see below).
//
// - Width view: width animates 100→300 (a LAYOUT prop — the backend's
//   commit path), static backgroundColor, 2s.
// - Colour view: static 100×100 size, backgroundColor animates
//   #5B5BD6→#E52B42 (a NON-layout prop — the backend's sync-update
//   path), 2s.
// - Opacity view: opacity 0→1 (sync-update), 2s.
// - Transform view: translateX 0→120 + scale 1→1.5 (sync-update), 2s.
// All run SEQUENTIALLY (width 0–2s, colour 2–4s, opacity 4–6s,
// transform 6–8s), started once in
// useEffect. JS never touches the values again: every intermediate
// value comes from the native backend, stepped by the frame clock and
// delivered by the host main loop's drain. Built with `--bundler metro
// --renderer fabric`; the host logs the mount mutations (the width in
// every Update frame) and the SEVYN_FABRIC_SYNC_UPDATE lines (the
// colour/opacity/transform per frame) headlessly, which is the gate.
// The manifest names renderer "fabric".
//
// WHY TWO VIEWS (not one view, and not sequencing alone): Meta's
// AnimationBackend routes a whole surface's frame through the commit
// path whenever ANY mutation in the frame has a layout update
// (hasLayoutUpdates is OR'd per surface), and a view's animated style
// is one PropsAnimatedNode whose layoutStyleUpdated flag is STATIC and
// NAME-based — StyleAnimatedNode::isLayoutStyleUpdated() returns true
// whenever a layout prop (e.g. width) is present in the style, even in
// frames where only non-layout values changed, because
// collectViewUpdates still collects the (unchanged) width value into
// props every frame. So one view animating width + backgroundColor
// routes EVERY frame through the shadow commit — sequencing the two
// animations back-to-back does NOT help: during the colour-only phase
// the shared props node still reports layoutStyleUpdated=true and the
// colour props land in the layout map (overwritten per tag by the
// layout mutation — silently dropped). Separate views give separate
// props nodes: the width view's node reports layout (commit path) and
// stops updating once its animation finishes, so the colour view's
// frames — non-layout only — reach
// schedulerShouldSynchronouslyUpdateViewOnUIThread.
import * as React from "react";
import { Animated, AppRegistry, View } from "react-native";

function App(): React.ReactElement {
  const width = React.useRef(new Animated.Value(100)).current;
  const color = React.useRef(new Animated.Value(0)).current;
  const opacity = React.useRef(new Animated.Value(0)).current;
  const transform = React.useRef(new Animated.Value(0)).current;

  React.useEffect(() => {
    // SEQUENCED, not parallel — and on separate views. See the header
    // comment for why one view (even sequenced) never reaches the
    // sync-update path.
    Animated.sequence([
      Animated.timing(width, {
        toValue: 300,
        duration: 2000,
        useNativeDriver: true,
      }),
      Animated.timing(color, {
        toValue: 1,
        duration: 2000,
        useNativeDriver: true,
      }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: 2000,
        useNativeDriver: true,
      }),
      Animated.timing(transform, {
        toValue: 1,
        duration: 2000,
        useNativeDriver: true,
      }),
    ]).start();
  }, [width, color, opacity, transform]);

  const backgroundColor = color.interpolate({
    inputRange: [0, 1],
    outputRange: ["#5B5BD6", "#E52B42"],
  });
  const translateX = transform.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 120],
  });
  const scale = transform.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.5],
  });

  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <Animated.View
        style={{
          width,
          height: 100,
          borderRadius: 8,
          backgroundColor: "#5B5BD6",
        }}
      />
      <Animated.View
        style={{
          width: 100,
          height: 100,
          marginTop: 16,
          borderRadius: 8,
          backgroundColor,
        }}
      />
      <Animated.View
        style={{
          width: 100,
          height: 60,
          marginTop: 16,
          borderRadius: 8,
          backgroundColor: "#2E7D32",
          opacity,
        }}
      />
      <Animated.View
        style={{
          width: 100,
          height: 60,
          marginTop: 16,
          borderRadius: 8,
          backgroundColor: "#E52B42",
          transform: [{ translateX }, { scale }],
        }}
      />
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-animated", () => App);
