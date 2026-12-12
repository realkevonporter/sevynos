// SevynOS Settings — Fabric entry (React Native rebuild S1,
// 2026-12-11).
//
// There is no `render` import for Fabric: the entry registers the
// component and the native side owns the mount (AppRegistry +
// startSurface). Identity is fixed: this bundle IS Settings
// (appId "settings", renderer:"fabric" in the manifest selects
// Fabric at launch; permissions cli.exec + status.read — the
// status.read half carries the `settings.section` deep-link).
// Settings stays in-image (system-critical: Wi-Fi, passcode,
// update channel, AI keys), unlike the Store Fabric apps.
//
// The error boundary wraps the root exactly as Music's Fabric
// entry does: a render error shows a fallback with a retry
// instead of a blank window, and logs through Sevyn.log. Its
// colours are the approved mockup's dark glass (the boundary
// cannot read the mode setting safely — the read that threw may
// be the one that failed).
//
// Built with:
//   v2/app-build/build-user-app.mjs --bundler metro --renderer fabric

import * as React from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { Settings } from "./Settings";

const ACCENT = "#8b5cf6";

interface ErrorBoundaryProps {
  children?: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class SettingsErrorBoundary extends React.Component<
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
      "SETTINGS render error (caught): " +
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
          backgroundColor: "#23232f",
          justifyContent: "center",
          alignItems: "center",
          padding: 32,
        }}
      >
        <Text style={{ fontSize: 20, color: "#f5f5f7", textAlign: "center" }}>
          Something went wrong
        </Text>
        <Text
          style={{
            fontSize: 14,
            color: "rgba(235,235,245,0.62)",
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
            borderRadius: 9,
            backgroundColor: ACCENT,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 15, color: "#ffffff" }}>Try again</Text>
        </Pressable>
      </View>
    );
  }
}

function SettingsRoot(): React.ReactElement {
  return (
    <SettingsErrorBoundary>
      <Settings />
    </SettingsErrorBoundary>
  );
}

AppRegistry.registerComponent("settings", () => SettingsRoot);
