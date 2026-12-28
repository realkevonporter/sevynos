// Sevyn Runner — Fabric entry (1.4.0, 2026-12-25).
// Runner screen embeds the exact Three.js game from
// games.sevynos.org in a WPE surface (SevynWebView, Fabric-only —
// hence the Fabric conversion); Tester stays native RN over
// Sevyn.gamepads. Built with:
//   node v2/app-build/build-user-app.mjs --src v2/apps/src/runner \
//     --bundler metro --out runner.sevyn
import * as React from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { RunnerApp } from "./RunnerApp";

class RunnerErrorBoundary extends React.Component<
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
          backgroundColor: "#111827",
          padding: 24,
          justifyContent: "center",
        }}
      >
        <Text style={{ fontSize: 20, fontWeight: "bold", color: "#f9fafb" }}>
          Sevyn Runner hit an error
        </Text>
        <Text style={{ fontSize: 14, color: "#9ca3af", marginTop: 8 }}>
          {this.state.message}
        </Text>
        <Pressable
          onPress={() => this.setState({ message: "" })}
          style={{
            marginTop: 18,
            backgroundColor: "#f97316",
            borderRadius: 8,
            padding: 12,
            alignItems: "center",
          }}
        >
          <Text style={{ color: "#ffffff", fontWeight: "bold" }}>Try again</Text>
        </Pressable>
      </View>
    );
  }
}

function RunnerRoot(): React.ReactElement {
  return (
    <RunnerErrorBoundary>
      <RunnerApp />
    </RunnerErrorBoundary>
  );
}

AppRegistry.registerComponent("runner", () => RunnerRoot);
