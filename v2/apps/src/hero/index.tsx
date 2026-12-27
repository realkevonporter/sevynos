// Sevyn Hero — Fabric entry (0.1.0).
// node v2/app-build/build-user-app.mjs --src v2/apps/src/hero \
//   --bundler metro --renderer fabric --out hero.sevyn
import * as React from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { HeroApp } from "./HeroApp";

class HeroErrorBoundary extends React.Component<
  { children?: React.ReactNode },
  { message: string }
> {
  state = { message: "" };
  static getDerivedStateFromError(error: unknown): { message: string } {
    return { message: error instanceof Error ? error.message : String(error) };
  }
  render(): React.ReactElement {
    if (this.state.message === "") return this.props.children as React.ReactElement;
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
          Sevyn Hero hit an error
        </Text>
        <Text style={{ fontSize: 14, color: "#94a3b8", marginTop: 8 }}>
          {this.state.message}
        </Text>
        <Pressable
          onPress={() => this.setState({ message: "" })}
          style={{
            marginTop: 18,
            backgroundColor: "#38bdf8",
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

function HeroRoot(): React.ReactElement {
  return (
    <HeroErrorBoundary>
      <HeroApp />
    </HeroErrorBoundary>
  );
}

AppRegistry.registerComponent("hero", () => HeroRoot);
