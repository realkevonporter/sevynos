// Sevyn Browser — Fabric entry (Kevon approved 2026-12-12).
// AppRegistry + startSurface, same pattern as Settings/Maps/Music.
// Identity: appId "browser", renderer "fabric" in manifest.json.
// Built with:
//   v2/app-build/build-user-app.mjs --bundler metro --renderer fabric

import * as React from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { Browser } from "./Browser";

declare const Sevyn: { log(msg: string): void; appId?: string };

interface ErrorBoundaryProps {
  children?: React.ReactNode;
}
interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class BrowserErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown): void {
    Sevyn.log(
      "BROWSER render error (caught): " +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  private retry = (): void => this.setState({ hasError: false, message: "" });

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: "#141126",
          justifyContent: "center",
          alignItems: "center",
          padding: 32,
        }}
      >
        <Text style={{ fontSize: 20, color: "#f5f5f7", textAlign: "center" }}>
          Something went wrong
        </Text>
        <Text
          style={{ fontSize: 14, color: "#c9c4ee", textAlign: "center", marginTop: 8 }}
        >
          {this.state.message !== ""
            ? this.state.message
            : "The browser hit an unexpected error."}
        </Text>
        <Pressable
          onPress={this.retry}
          style={{
            marginTop: 24,
            paddingHorizontal: 20,
            paddingVertical: 10,
            borderRadius: 9,
            backgroundColor: "#5B5BD6",
          }}
        >
          <Text style={{ fontSize: 15, color: "#ffffff" }}>Try again</Text>
        </Pressable>
      </View>
    );
  }
}

function BrowserRoot(): React.ReactElement {
  return (
    <BrowserErrorBoundary>
      <Browser />
    </BrowserErrorBoundary>
  );
}

AppRegistry.registerComponent("browser", () => BrowserRoot);
// PWA bundles clone this app.hbc under a pwa-<host>-<hash> id.
// The host maps pwa-* to "browser" when starting the surface;
// registering under the runtime appId too keeps the root mountable
// even if a future host starts the surface under the raw id.
if (Sevyn.appId && Sevyn.appId !== "browser") {
  AppRegistry.registerComponent(Sevyn.appId, () => BrowserRoot);
}
