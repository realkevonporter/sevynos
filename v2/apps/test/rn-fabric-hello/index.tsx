// B1b — the Fabric hello-world: the smallest bundle that proves the
// Fabric runtime boots, mounts, and measures text. One View, one Text
// ("Hello, SevynOS — Fabric is live") in a 220px card — the text
// wraps to two lines at fontSize 20, so the Paragraph's measured frame
// height is 50 (2 lines x 25) — and one Pressable that increments a
// tap counter (B1c's m9 Fabric check taps it and asserts the text
// changes). Built with `--bundler metro --renderer fabric`; the host
// logs the mount mutations (SEVYN_FABRIC_MOUNT) headlessly, which is
// B1b's gate. The manifest names renderer "fabric" — the reconciler
// is never used for this bundle.
import * as React from "react";
import { AppRegistry, View, Text, Pressable } from "react-native";

function App(): React.ReactElement {
  const [taps, setTaps] = React.useState(0);

  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <View
        style={{
          width: 220,
          padding: 12,
          borderRadius: 8,
          backgroundColor: "#ffffff",
        }}
      >
        <Text style={{ fontSize: 20, color: "#111827" }}>
          Hello, SevynOS — Fabric is live
        </Text>
      </View>
      {/* Text-layout regression cases (Tokrah build31 overlaps):
          small text must paint at its measured size (no 14pt floor),
          numberOfLines={1} must ellipsize, adjustsFontSizeToFit
          must shrink. Asserted from the headless ops dump. */}
      <Text style={{ fontSize: 11, color: "#374151" }}>@realkevonporter yesterday</Text>
      <Text style={{ fontSize: 8, color: "#6b7280" }}>COLLECTION VALUE</Text>
      <View style={{ width: 120 }}>
        <Text numberOfLines={1} style={{ fontSize: 14, color: "#111827" }}>
          Supercalifragilisticexpialidociouslongword
        </Text>
      </View>
      <View style={{ width: 120 }}>
        <Text
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.5}
          style={{ fontSize: 20, color: "#111827" }}
        >
          1,234,567 TD
        </Text>
      </View>
      <Pressable
        onPress={() => setTaps(taps + 1)}
        style={{
          height: 44,
          marginTop: 16,
          borderRadius: 8,
          backgroundColor: "#5B5BD6",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
          Taps: {taps}
        </Text>
      </Pressable>
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-hello", () => App);
// The entry only registers the component. The native side starts the
// surface after the bundle evaluates, which invokes runApplication
// (AppRegistryBinding::startSurface) for rootTag 1 — the host's single
// root surface.
