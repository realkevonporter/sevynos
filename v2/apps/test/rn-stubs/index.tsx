// P1-B: the same app shape, but through the two real components and
// the stub set — SafeAreaView wrapping the root (it rendered null
// before P1-B), a Button with a real onPress, and one load + one use
// from each stub package (reanimated, gesture-handler,
// safe-area-context, screens, vector-icons).
//
// P1-C: the m9 check installs this from test-bundles/ and runs it
// headlessly — SafeAreaView must render (not null), its 32px top
// inset must show in the title's y, and the Button tap must count.
// It lives here, not as an inline string in app-build-test.js, so the
// host test and the image build prove the same source.
import * as React from "react";
import { AppRegistry, View, Text, SafeAreaView, Button } from "react-native";
import { useSharedValue, Animated } from "react-native-reanimated";
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from "react-native-gesture-handler";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { Screen } from "react-native-screens";
import { Ionicons } from "@expo/vector-icons";

function Inner(): React.ReactElement {
  const insets = useSafeAreaInsets();
  const sv = useSharedValue(0);
  const [count, setCount] = React.useState(0);
  const tap = Gesture.Tap().onEnd(() => setCount((c) => c + 1));
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: "#f9fafb" }}>
      <Text
        style={{
          fontSize: 20,
          fontWeight: "bold",
          color: "#111827",
          textAlign: "center",
        }}
      >
        P1-B stubs
      </Text>
      <Text style={{ fontSize: 15, color: "#6b7280", textAlign: "center" }}>
        top inset {insets.top} · shared {sv.value} · taps {count}
      </Text>
      <Button title="Tap me" onPress={() => setCount((c) => c + 1)} />
      <GestureDetector gesture={tap}>
        <Animated.View style={{ height: 44, backgroundColor: "#ffffff" }}>
          <Ionicons name="home" size={24} color="#111827" />
        </Animated.View>
      </GestureDetector>
      <Screen>
        <Text>screen child</Text>
      </Screen>
    </SafeAreaView>
  );
}

function App(): React.ReactElement {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <Inner />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

AppRegistry.registerComponent("rn-stubs", () => App);
AppRegistry.runApplication("rn-stubs", {});
