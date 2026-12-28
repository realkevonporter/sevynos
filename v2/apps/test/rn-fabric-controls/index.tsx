// Fabric core-controls probe bundle: Switch, ActivityIndicator,
// RefreshControl (inside a ScrollView), and Image load events +
// getSize/prefetch, all through the vendored RN JS on the Fabric
// renderer. The probe script (v2/rn/host/test-fabric-controls.sh)
// substitutes __SEVYN_CONTROLS_PNG__ with a file:// URI, taps the
// Switch (16,16, intrinsic 51x31), and pull-scrolls the
// ScrollView past the refresh threshold; every JS-visible event
// logs a CONTROLS marker through Sevyn.log and mirrors into
// rendered Text, so the gate asserts the JS round-trip, not just
// host paint lines.
import * as React from "react";
import {
  ActivityIndicator,
  AppRegistry,
  DynamicColorIOS,
  Image,
  PlatformColor,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  Switch,
  Text,
  View,
  NativeComponentRegistry,
  codegenNativeCommands,
} from "react-native";

// Track F descriptors, exercised through the vendored registry
// surface with the spec view configs (the same shape the codegen
// babel transform emits for the vendored spec files).
const AndroidDrawerLayout = NativeComponentRegistry.get(
  "AndroidDrawerLayout",
  () => ({
    uiViewClassName: "AndroidDrawerLayout",
    validAttributes: {
      keyboardDismissMode: true,
      drawerBackgroundColor: true,
      drawerPosition: true,
      drawerWidth: true,
      drawerLockMode: true,
      statusBarBackgroundColor: true,
    },
    directEventTypes: {
      topDrawerSlide: { registrationName: "onDrawerSlide" },
      topDrawerStateChanged: { registrationName: "onDrawerStateChanged" },
      topDrawerOpen: { registrationName: "onDrawerOpen" },
      topDrawerClose: { registrationName: "onDrawerClose" },
    },
  }),
);
const AndroidProgressBar = NativeComponentRegistry.get(
  "AndroidProgressBar",
  () => ({
    uiViewClassName: "AndroidProgressBar",
    validAttributes: {
      styleAttr: true,
      typeAttr: true,
      indeterminate: true,
      progress: true,
      animating: true,
      color: true,
    },
  }),
);
const InputAccessory = NativeComponentRegistry.get("InputAccessory", () => ({
  uiViewClassName: "InputAccessory",
  validAttributes: { backgroundColor: true },
}));
const DebuggingOverlay = NativeComponentRegistry.get(
  "DebuggingOverlay",
  () => ({ uiViewClassName: "DebuggingOverlay", validAttributes: {} }),
);
const VirtualViewNative = NativeComponentRegistry.get("VirtualView", () => ({
  uiViewClassName: "VirtualView",
  validAttributes: { initialHidden: true, renderState: true },
  directEventTypes: {
    topModeChange: { registrationName: "onModeChange" },
  },
}));
const DrawerCommands = codegenNativeCommands({
  supportedCommands: ["openDrawer", "closeDrawer"],
});
const OverlayCommands = codegenNativeCommands({
  supportedCommands: [
    "highlightElements",
    "highlightTraceUpdates",
    "clearElementsHighlights",
  ],
});

declare const Sevyn: { log: (message: string) => void };

function log(message: string): void {
  Sevyn.log("CONTROLS " + message);
}

const PNG_URI = "__SEVYN_CONTROLS_PNG__";

function App(): React.ReactElement {
  const [switchValue, setSwitchValue] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [imageState, setImageState] = React.useState("idle");
  const drawerRef = React.useRef(null);
  const overlayRef = React.useRef(null);

  React.useEffect(() => {
    const timer = setTimeout(() => {
      if (drawerRef.current) DrawerCommands.openDrawer(drawerRef.current);
      if (overlayRef.current)
        OverlayCommands.highlightElements(overlayRef.current, [
          { x: 600, y: 700, width: 50, height: 30 },
        ]);
    }, 500);
    return () => clearTimeout(timer);
  }, []);

  React.useEffect(() => {
    Image.getSize(
      PNG_URI,
      (width, height) => log(`getSize ${width}x${height}`),
      (error) => log("getSize error " + String(error)),
    );
    Image.prefetch(PNG_URI).then(
      () => log("prefetch ok"),
      (error) => log("prefetch error " + String(error)),
    );
    Image.queryCache([PNG_URI]).then((cache) =>
      log("queryCache " + JSON.stringify(cache)),
    );
  }, []);

  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <Switch
        value={switchValue}
        onValueChange={(value) => {
          log("switch value=" + String(value));
          setSwitchValue(value);
        }}
      />
      <Text>Switch: {switchValue ? "on" : "off"}</Text>
      <Text>
        Before{" "}
        <View
          style={{ width: 24, height: 24, backgroundColor: "#ff0000" }}
          onLayout={(event) => {
            const layout = event.nativeEvent.layout;
            log(
              "inline layout x=" +
                Math.round(layout.x) +
                " y=" +
                Math.round(layout.y) +
                " w=" +
                Math.round(layout.width) +
                " h=" +
                Math.round(layout.height),
            );
          }}
        />{" "}
        after
      </Text>
      <ActivityIndicator size="large" color="#5B5BD6" />
      <Image
        source={{ uri: PNG_URI }}
        style={{ width: 48, height: 48 }}
        onLoadStart={() => {
          log("image loadStart");
          setImageState("loading");
        }}
        onLoad={(event) => {
          log(
            "image load " +
              event.nativeEvent.source.width +
              "x" +
              event.nativeEvent.source.height,
          );
          setImageState("loaded");
        }}
        onError={(event) => {
          log("image error " + String(event.nativeEvent.error));
          setImageState("error");
        }}
        onLoadEnd={() => log("image loadEnd")}
      />
      <Text>Image: {imageState}</Text>
      <ScrollView
        style={{ height: 200, marginTop: 8 }}
        onMomentumScrollEnd={(event) =>
          log("momentum end y=" + Math.round(event.nativeEvent.contentOffset.y))
        }
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            title="Refreshing"
            onRefresh={() => {
              log("refresh onRefresh");
              setRefreshing(true);
              setTimeout(() => setRefreshing(false), 800);
            }}
          />
        }
      >
        <View style={{ height: 600, backgroundColor: "#e5e7eb" }}>
          <Text>Pull to refresh</Text>
        </View>
      </ScrollView>
      <Text>Refreshing: {refreshing ? "yes" : "no"}</Text>
      {/* Track F: paint-time dynamic/platform colours (light
          scheme in the probe: #12ab34 + systemBlue #007aff). */}
      <View
        style={{
          width: 60,
          height: 20,
          backgroundColor: DynamicColorIOS({
            light: "#12ab34",
            dark: "#0000ff",
          }),
        }}
      />
      <View
        style={{
          width: 60,
          height: 20,
          backgroundColor: PlatformColor("systemBlue"),
        }}
      />
      <SafeAreaView style={{ backgroundColor: "#eeeeee" }}>
        <Text
          onLayout={(event) =>
            log(
              "safeArea child y=" +
                Math.round(event.nativeEvent.layout.y) +
                " x=" +
                Math.round(event.nativeEvent.layout.x),
            )
          }
        >
          Safe area
        </Text>
      </SafeAreaView>
      {/* No style size: the descriptor's intrinsic measure must
          lay these out (Horizontal 200x12, Normal 36x36). */}
      <AndroidProgressBar
        styleAttr="Horizontal"
        indeterminate={false}
        progress={0.5}
        animating={false}
        color="#ff8800"
        style={{ alignSelf: "flex-start" }}
        onLayout={(event) => {
          const layout = event.nativeEvent.layout;
          log(
            "progress horizontal layout w=" +
              Math.round(layout.width) +
              " h=" +
              Math.round(layout.height),
          );
        }}
      />
      <AndroidProgressBar
        styleAttr="Normal"
        indeterminate={true}
        animating={true}
        color="#0088ff"
        style={{ alignSelf: "flex-start" }}
        onLayout={(event) => {
          const layout = event.nativeEvent.layout;
          log(
            "progress normal layout w=" +
              Math.round(layout.width) +
              " h=" +
              Math.round(layout.height),
          );
        }}
      />
      <VirtualViewNative
        renderState={1}
        style={{ width: 100, height: 20, backgroundColor: "#dddddd" }}
        onModeChange={(event) =>
          log("virtualView mode=" + event.nativeEvent.mode)
        }
      >
        <Text>Virtual visible</Text>
      </VirtualViewNative>
      <AndroidDrawerLayout
        ref={drawerRef}
        drawerWidth={200}
        drawerPosition="left"
        drawerBackgroundColor="#ffffff"
        style={{ height: 100, backgroundColor: "#fafafa" }}
        onDrawerOpen={() => log("drawer open")}
        onDrawerClose={() => log("drawer close")}
        onDrawerSlide={(event) =>
          log("drawer slide " + event.nativeEvent.offset.toFixed(2))
        }
      >
        <View style={{ flex: 1 }}>
          <Text>Drawer content</Text>
        </View>
        <View style={{ width: 200, backgroundColor: "#ffffff" }}>
          <Text>Drawer nav</Text>
        </View>
      </AndroidDrawerLayout>
      <InputAccessory
        style={{
          position: "absolute",
          top: 700,
          left: 16,
          width: 300,
          height: 40,
          backgroundColor: "#f0f0f0",
        }}
      >
        <Text>Accessory toolbar</Text>
      </InputAccessory>
      <DebuggingOverlay
        ref={overlayRef}
        style={{ position: "absolute", top: 0, left: 0, width: 10, height: 10 }}
      />
      {/* Edge-swipe drawer at a known frame (absolute, bottom):
          the probe drags from x=8 rightward to open, then taps
          the scrim at x=500 to close. */}
      <AndroidDrawerLayout
        drawerWidth={200}
        drawerPosition="left"
        drawerBackgroundColor="#ffffff"
        style={{
          position: "absolute",
          left: 0,
          top: 760,
          width: 800,
          height: 100,
          backgroundColor: "#fafafa",
        }}
        onDrawerOpen={() => log("drawer gesture open")}
        onDrawerClose={() => log("drawer gesture close")}
        onDrawerStateChanged={(event) =>
          log("drawer gesture state " + event.nativeEvent.drawerState)
        }
      >
        <View style={{ flex: 1 }}>
          <Text>Gesture drawer content</Text>
        </View>
        <View style={{ width: 200, backgroundColor: "#ffffff" }}>
          <Text>Gesture drawer nav</Text>
        </View>
      </AndroidDrawerLayout>
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-controls", () => App);
