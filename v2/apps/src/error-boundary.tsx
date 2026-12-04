// SevynOS v2 — shared React error boundary.
//
// A render error with no boundary unmounts the whole root: the
// renderer then presents an empty ops list and the window goes
// blank (Music, 2026-12-04 — pressing play threw in the post-play
// commit and the app "just went blank" without crashing, the
// process staying alive). Wrapping an app's root in this boundary
// keeps a fallback screen with a retry in place of the blank
// window, and logs the error + component stack to the host log so
// the throwing line is diagnosable on-device.
//
// Usage (entry point):
//   render(<ErrorBoundary><Music /></ErrorBoundary>, {...})
//
// Retry re-mounts the children from scratch (the boundary resets
// its error state), so a transient render failure recovers without
// relaunching the app.

import * as React from "react";
import { Pressable, Text, View } from "./host";
import { tokens } from "../../rn/renderer/tokens";

const L = tokens.color.light;
const ACCENT = tokens.accent.accents.violet.light;
const ON_ACCENT = tokens.accent.accents.violet.onFill.light;

interface ErrorBoundaryProps {
  children?: React.ReactNode;
  /** Optional custom fallback, rendered instead of the default screen. */
  fallback?: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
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

  // No componentDidCatch here on purpose: the renderer logs every
  // caught error (onCaughtError in sevyn-renderer.js, with the
  // component stack), so logging again would double-log each error.
  // getDerivedStateFromError alone is enough to render the fallback.
  private retry = (): void => {
    this.setState({ hasError: false, message: "" });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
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
