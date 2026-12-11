// SevynOS Music — Fabric entry (React Native rebuild, 2026-12-11).
//
// There is no `render` import for Fabric: the entry registers the
// component and the native side owns the mount (AppRegistry +
// startSurface). Identity is fixed: this bundle IS Music
// (appId "music", renderer:"fabric" in the manifest selects Fabric
// at launch). The MiniPlayer stays on the reconciler this PR.
//
// The error boundary wraps the root exactly as the reconciler entry
// did (2026-12-04: a render error with no boundary unmounted the
// root and the window went blank) — a fallback screen with a retry
// instead of the blank window. It is a local copy in spirit, not
// byte-identical: the shared boundary imports the reconciler host
// components, which must never enter a Fabric bundle, so this one
// renders real RN components and logs through Sevyn.log.
//
// Built with:
//   v2/app-build/build-user-app.mjs --bundler metro --renderer fabric

import * as React from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { Music } from "./Music";
import { tokens } from "./tokens";

const L = tokens.color.light;
const ACCENT = tokens.accent.accents.violet.light;
const ON_ACCENT = tokens.accent.accents.violet.onFill.light;

interface ErrorBoundaryProps {
  children?: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class MusicErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown): void {
    Sevyn.log(
      "MUSIC render error (caught): " +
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

function MusicRoot(): React.ReactElement {
  return (
    <MusicErrorBoundary>
      <Music />
    </MusicErrorBoundary>
  );
}

AppRegistry.registerComponent("music", () => MusicRoot);
