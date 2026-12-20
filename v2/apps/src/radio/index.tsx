// Sevyn Radio — Fabric entry (React Native, 2026-12-11).
//
// Identity is fixed: this bundle IS Sevyn Radio (appId
// "radio", renderer:"fabric" in the manifest selects Fabric at
// launch). Store-distributed, not baked into the image — per the
// all-apps-to-the-Store lock, users can replace it with their own
// build; only Terminal is undeletable.
//
// Built with:
//   v2/app-build/build-user-app.mjs --src v2/apps/src/radio \
//     --bundler metro --out radio.sevyn

import * as React from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { Radio } from "./Radio";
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

class RadioErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown): void {
    Sevyn.log(
      "RADIO render error (caught): " +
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

function RadioRoot(): React.ReactElement {
  // Gesture Handler root: the slider/waveform/sheet pan recognisers
  // attach under it (SevynOS JS implementation, same contract as
  // upstream RNGH).
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <RadioErrorBoundary>
        <Radio />
      </RadioErrorBoundary>
    </GestureHandlerRootView>
  );
}

AppRegistry.registerComponent("radio", () => RadioRoot);
