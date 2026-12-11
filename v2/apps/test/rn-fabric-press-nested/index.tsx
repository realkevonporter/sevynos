// Probe: Pressable onPress through a nested child View (the Tokrah
// tab-bar shape: Pressable > View > Text), plus a plain-View responder
// probe and a ScrollView. Each tap target updates its own counter text
// so the headless ops dump proves what fired.
import * as React from "react";
import { AppRegistry, View, Text, Pressable, ScrollView } from "react-native";

function App(): React.ReactElement {
  const [direct, setDirect] = React.useState(0);
  const [nested, setNested] = React.useState(0);
  const [responderLog, setResponderLog] = React.useState("responder: -");
  const [scrollY, setScrollY] = React.useState(0);
  const [inScroll, setInScroll] = React.useState(0);
  const [deepInScroll, setDeepInScroll] = React.useState(0);

  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <Pressable
        onPress={() => setDirect(direct + 1)}
        style={{
          height: 44,
          backgroundColor: "#5B5BD6",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
          Direct: {direct}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => setNested(nested + 1)}
        style={{
          height: 44,
          marginTop: 16,
          backgroundColor: "#059669",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <View
          style={{
            width: 40,
            height: 40,
            backgroundColor: "#047857",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>N</Text>
        </View>
      </Pressable>
      <Text style={{ marginTop: 8, fontSize: 15 }}>Nested: {nested}</Text>
      <View
        onStartShouldSetResponder={() => {
          setResponderLog("responder: start-should-set");
          return true;
        }}
        onResponderGrant={() => setResponderLog("responder: grant")}
        onResponderRelease={() => setResponderLog("responder: release")}
        style={{
          height: 44,
          marginTop: 16,
          backgroundColor: "#b45309",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
          Responder View
        </Text>
      </View>
      <Text style={{ marginTop: 8, fontSize: 15 }}>{responderLog}</Text>
      <Text style={{ marginTop: 8, fontSize: 15 }}>scrollY: {Math.round(scrollY)}</Text>
      <ScrollView
        onScroll={(e) => setScrollY(e.nativeEvent.contentOffset.y)}
        scrollEventThrottle={16}
        style={{ marginTop: 16, height: 200, backgroundColor: "#ff0000" }}
      >
        <Pressable
          onPress={() => setInScroll(inScroll + 1)}
          style={{
            height: 44,
            backgroundColor: "#7c3aed",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
            InScroll: {inScroll}
          </Text>
        </Pressable>
        {Array.from({ length: 20 }, (_, i) => (
          <View
            key={i}
            style={{
              height: 60,
              justifyContent: "center",
              paddingLeft: 12,
              borderBottomWidth: 1,
              borderBottomColor: "#e5e7eb",
            }}
          >
            <Text style={{ fontSize: 15 }}>Item {i}</Text>
          </View>
        ))}
        {/* Below the fold: only reachable after scrolling the list.
            The pressables hit-test regression fixture — a tap here
            after scrolling must fire (it hit-tested against the
            unscrolled layout before the mount hit-test fix). */}
        <Pressable
          onPress={() => setDeepInScroll(deepInScroll + 1)}
          style={{
            height: 44,
            backgroundColor: "#db2777",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
            DeepInScroll: {deepInScroll}
          </Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-press-nested", () => App);
