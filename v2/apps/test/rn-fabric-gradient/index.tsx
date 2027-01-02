// Linear-gradient background probe: proves the backgroundImage
// style reaches the Fabric mount as gradient rect ops (the path
// expo-linear-gradient rides through the SevynOS shim). Seven cards:
// a CSS-string vertical gradient with radius, the RN array form at
// 90deg with explicit locations, a corner-keyword gradient, a
// gradient layer over a backgroundColor, a transparent-black scrim
// (the Tokrah event-card shape — the mount used to delete the
// transparent stop and paint solid), the same scrim through the
// actual expo-linear-gradient module, and a mid-transparent
// three-stop. The probe script asserts
// the headless ops dump carries each gradient with its resolved
// angle and stops; pixel proof lives in test-painter-gradient.cc
// and test-presenter-gradient.cc.
import * as React from "react";
import { AppRegistry, View, Text } from "react-native";
// @ts-ignore - resolved to the SevynOS stub by the bundler alias
import { LinearGradient } from "expo-linear-gradient";

function App(): React.ReactElement {
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#ffffff" }}>
      <Text style={{ fontSize: 16, color: "#111827" }}>Gradient probe</Text>
      <View
        style={{
          width: 200,
          height: 100,
          marginTop: 12,
          borderRadius: 12,
          backgroundImage: "linear-gradient(180deg, #ff0000 0%, #0000ff 100%)",
        }}
      />
      <View
        style={{
          width: 200,
          height: 60,
          marginTop: 12,
          backgroundImage: [
            {
              type: "linear-gradient",
              direction: "90deg",
              colorStops: [
                { color: "#ff0000", positions: ["0%"] },
                { color: "#00ff00", positions: ["25%"] },
                { color: "#0000ff", positions: ["100%"] },
              ],
            },
          ],
        }}
      />
      <View
        style={{
          width: 200,
          height: 100,
          marginTop: 12,
          backgroundImage: "linear-gradient(to bottom right, #00ff00, #0000ff)",
        }}
      />
      <View
        style={{
          width: 200,
          height: 60,
          marginTop: 12,
          backgroundColor: "#111827",
          backgroundImage:
            "linear-gradient(180deg, rgba(255, 0, 0, 1), rgba(0, 0, 255, 0))",
        }}
      />
      <View
        style={{
          width: 200,
          height: 70,
          marginTop: 12,
          backgroundImage:
            "linear-gradient(180deg, transparent 0%, rgba(0, 0, 0, 0.84) 100%)",
        }}
      />
      <LinearGradient
        colors={["transparent", "rgba(0, 0, 0, 0.84)"]}
        style={{ width: 200, height: 80, marginTop: 12 }}
      />
      <View
        style={{
          width: 200,
          height: 90,
          marginTop: 12,
          backgroundImage:
            "linear-gradient(180deg, rgba(0, 0, 0, 0.84), transparent, rgba(0, 0, 0, 0.84))",
        }}
      />
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-gradient", () => App);
