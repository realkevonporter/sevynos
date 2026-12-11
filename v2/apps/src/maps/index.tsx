// SevynOS Maps — Fabric entry (RN rebuild S6, 2026-12-11).
//
// There is no `render` import for Fabric: the entry registers the
// component and the native side owns the mount (AppRegistry +
// startSurface). Identity is fixed: this bundle IS Maps (appId
// "maps", renderer:"fabric" in the manifest selects Fabric at
// launch). Standalone Store app (D4): not in the image, not in
// apps.ts — the Store bundle is built from this dir (S7).
//
// The error boundary wraps the root exactly as the Music/Messages
// Fabric entries do — a fallback screen with a retry instead of a
// blank window. It renders real RN components (the shared
// reconciler boundary must never enter a Fabric bundle) and logs
// through Sevyn.log.
//
// Built with:
//   v2/app-build/build-user-app.mjs --bundler metro --renderer fabric

import * as React from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { Maps } from "./Maps";
import { tokens } from "./tokens";

const L = tokens.color.light;
const ACCENT = tokens.accent.accents.teal.light;
const ON_ACCENT = tokens.accent.accents.teal.onFill.light;

interface ErrorBoundaryProps {
  children?: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class MapsErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown): void {
    Sevyn.log(
      "MAPS render error (caught): " +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  private retry = (): void => {
    this.setState({ hasError: false, message: "" });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: L.appBody,
          justifyContent: "center",
          alignItems: "center",
          padding: 32,
        }}
      >
        <Text style={{ fontSize: 20, color: L.textPrimary, textAlign: "center" }}>
          Something went wrong
        </Text>
        <Text
          style={{
            fontSize: 14,
            color: L.textSecondary,
            textAlign: "center",
            marginTop: 8,
          }}
        >
          {this.state.message !== ""
            ? this.state.message
            : "The app hit an unexpected error."}
        </Text>
        <Pressable
          onPress={this.retry}
          style={{
            marginTop: 24,
            paddingLeft: 20,
            paddingRight: 20,
            paddingTop: 10,
            paddingBottom: 10,
            borderRadius: 8,
            backgroundColor: ACCENT,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 15, color: ON_ACCENT }}>Try again</Text>
        </Pressable>
      </View>
    );
  }
}

function MapsRoot(): React.ReactElement {
  return (
    <MapsErrorBoundary>
      <Maps />
    </MapsErrorBoundary>
  );
}

AppRegistry.registerComponent("maps", () => MapsRoot);
