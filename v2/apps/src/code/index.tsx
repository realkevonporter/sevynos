// Sevyn Code — Fabric entry (React Native, 2026-12-12).
//
// Identity is fixed: this bundle IS Sevyn Code (appId "code",
// renderer:"fabric" in the manifest selects Fabric at launch).
// P1 RN chrome — see Code.tsx and ~/workspace/sevyn-code/SCOPE.md
// for what this is and is not (code-server WPE editor surface is
// the P0 spike, pending GF65 proof).
//
// Built with (from a sevynos repo tree):
//   node v2/app-build/build-user-app.mjs --src <code app dir> \
//     --bundler metro --out code.sevyn

import * as React from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { Code } from "./Code";
import { useTheme } from "./theme";

interface ErrorBoundaryProps {
  children?: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class CodeErrorBoundary extends React.Component<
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
      "CODE render error (caught): " +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  private retry = (): void => {
    this.setState({ hasError: false, message: "" });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <CodeErrorSurface message={this.state.message} onRetry={this.retry} />
    );
  }
}

function CodeErrorSurface(props: {
  message: string;
  onRetry: () => void;
}): React.ReactElement {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: c.background,
        justifyContent: "center",
        alignItems: "center",
        padding: 32,
      }}
    >
      <Text style={{ fontSize: 20, color: c.textPrimary, textAlign: "center" }}>
        Something went wrong
      </Text>
      <Text
        style={{
          fontSize: 14,
          color: c.textSecondary,
          textAlign: "center",
          marginTop: 8,
        }}
      >
        {props.message !== ""
          ? props.message
          : "Sevyn Code hit an unexpected error."}
      </Text>
      <Pressable
        accessibilityLabel="Try again"
        onPress={props.onRetry}
        style={{
          marginTop: 24,
          paddingLeft: 20,
          paddingRight: 20,
          paddingTop: 10,
          paddingBottom: 10,
          borderRadius: 8,
          backgroundColor: theme.accentFill,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 15, color: "#FFFFFF" }}>Try again</Text>
      </Pressable>
    </View>
  );
}

function CodeRoot(): React.ReactElement {
  return (
    <CodeErrorBoundary>
      <Code />
    </CodeErrorBoundary>
  );
}

AppRegistry.registerComponent("code", () => CodeRoot);
