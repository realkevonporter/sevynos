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
  Image,
  RefreshControl,
  ScrollView,
  Switch,
  Text,
  View,
} from "react-native";

declare const Sevyn: { log: (message: string) => void };

function log(message: string): void {
  Sevyn.log("CONTROLS " + message);
}

const PNG_URI = "__SEVYN_CONTROLS_PNG__";

function App(): React.ReactElement {
  const [switchValue, setSwitchValue] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [imageState, setImageState] = React.useState("idle");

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
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-controls", () => App);
