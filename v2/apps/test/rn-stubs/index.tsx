// P1-B: the same app shape, but through the two real components and
// the stub set — SafeAreaView wrapping the root (it rendered null
// before P1-B), a Button with a real onPress, and one load + one use
// from each stub package (reanimated, gesture-handler,
// safe-area-context, screens, vector-icons).
//
// Radio 1.3.0: also svg, skia, expo-blur and bottom-sheet — the
// implementations that previously only Tokrah's shim carried are
// now in the user-app toolchain, and this fixture proves a user
// app can import + bundle + render them.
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
import Svg, { Circle } from "react-native-svg";
import { Canvas, Rect, vec, LinearGradient } from "@shopify/react-native-skia";
import { BlurView } from "expo-blur";
import BottomSheet, { BottomSheetView } from "@gorhom/bottom-sheet";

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
      <Svg width={40} height={40} viewBox="0 0 40 40">
        <Circle cx={20} cy={20} r={16} fill="#8b5cf6" />
      </Svg>
      <Canvas style={{ width: 40, height: 12 }}>
        <Rect x={0} y={0} width={40} height={12}>
          <LinearGradient
            start={vec(0, 0)}
            end={vec(40, 0)}
            colors={["#8b5cf6", "#38e1d4"]}
          />
        </Rect>
      </Canvas>
      <BlurView intensity={30} tint="dark" style={{ height: 12 }}>
        <Text>blur</Text>
      </BlurView>
      <BottomSheet index={-1} snapPoints={["40%"]} enablePanDownToClose>
        <BottomSheetView>
          <Text>sheet</Text>
        </BottomSheetView>
      </BottomSheet>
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
