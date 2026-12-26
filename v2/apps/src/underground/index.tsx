// Sevyn Underground — Fabric entry (1.0.0, 2026-12-26).
// Original night street racer rendered by sevyn-gamed
// (wgpu direct swapchain / labeled SHM fallback) with RN
// HUD/menus. Built with:
//   node v2/app-build/build-user-app.mjs --src v2/apps/src/underground \
//     --bundler metro --renderer fabric --out underground.sevyn
import * as React from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { UndergroundApp } from "./UndergroundApp";

class UndergroundErrorBoundary extends React.Component<
  { children?: React.ReactNode },
  { message: string }
> {
  state = { message: "" };
  static getDerivedStateFromError(error: unknown): { message: string } {
    return { message: error instanceof Error ? error.message : String(error) };
  }
  render(): React.ReactNode {
    if (this.state.message === "") return this.props.children;
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: "#070b16",
          padding: 24,
          justifyContent: "center",
        }}
      >
        <Text style={{ fontSize: 20, fontWeight: "bold", color: "#f8fafc" }}>
          Sevyn Underground hit an error
        </Text>
        <Text style={{ fontSize: 14, color: "#94a3b8", marginTop: 8 }}>
          {this.state.message}
        </Text>
        <Pressable
          onPress={() => this.setState({ message: "" })}
          style={{
            marginTop: 18,
            backgroundColor: "#22d3ee",
            borderRadius: 8,
            padding: 12,
            alignItems: "center",
          }}
        >
          <Text style={{ color: "#082f3a", fontWeight: "bold" }}>Try again</Text>
        </Pressable>
      </View>
    );
  }
}

function UndergroundRoot(): React.ReactElement {
  return (
    <UndergroundErrorBoundary>
      <UndergroundApp />
    </UndergroundErrorBoundary>
  );
}

AppRegistry.registerComponent("underground", () => UndergroundRoot);
