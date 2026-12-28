// ToastAndroid gravity pill (RN Track R): apps publish toast.*
// status keys (message/gravity/xOffset/yOffset/duration/at); the
// shell renders the transient pill at the requested gravity —
// TOP (48) near the top, CENTER (17) mid-screen, BOTTOM (80,
// the Android default) above the dock — offset by x/y, for
// SHORT (2s) / LONG (3.5s). This is the toast surface; it is not
// a notification and never lands in the inbox/Center.
import * as React from "react";
import { View, Text } from "./host";
import { getStatusSnapshot, subscribeStatus } from "../../rn/renderer/sevyn-renderer";

export interface ToastState {
  message: string;
  gravity: number;
  xOffset: number;
  yOffset: number;
  durationMs: number;
  at: number;
}

export function parseToastStatus(
  status: Record<string, string | undefined>,
): ToastState | null {
  const message = status["toast.message"] || "";
  const at = parseInt(status["toast.at"] || "0", 10) || 0;
  if (!message || !at) return null;
  const gravity = parseInt(status["toast.gravity"] || "80", 10);
  const duration = parseInt(status["toast.duration"] || "0", 10);
  return {
    message,
    gravity: Number.isFinite(gravity) ? gravity : 80,
    xOffset: parseInt(status["toast.xOffset"] || "0", 10) || 0,
    yOffset: parseInt(status["toast.yOffset"] || "0", 10) || 0,
    durationMs: duration === 1 ? 3500 : 2000,
    at,
  };
}

export function toastPlacement(
  toast: ToastState,
  width: number,
  height: number,
): { left: number; top: number; width: number } {
  const pillWidth = Math.min(420, Math.max(160, width - 48));
  const left = Math.max(
    8,
    Math.min(width - pillWidth - 8, (width - pillWidth) / 2 + toast.xOffset),
  );
  // Android gravity values: TOP=48, CENTER=17, BOTTOM=80.
  const baseTop =
    toast.gravity === 48
      ? 56
      : toast.gravity === 17
        ? Math.max(48, height / 2 - 24)
        : Math.max(48, height - 140);
  const top = Math.max(8, Math.min(height - 56, baseTop + toast.yOffset));
  return { left, top, width: pillWidth };
}

export function ToastOverlay(props: {
  width: number;
  height: number;
}): React.ReactElement | null {
  const status = React.useSyncExternalStore(subscribeStatus, getStatusSnapshot) as Record<
    string,
    string | undefined
  >;
  const toast = parseToastStatus(status);
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!toast) return undefined;
    const remaining = toast.at + toast.durationMs - Date.now();
    if (remaining <= 0) return undefined;
    const timer = setTimeout(() => setTick((t) => t + 1), remaining + 20);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toast && toast.at]);
  if (!toast || Date.now() - toast.at >= toast.durationMs) return null;
  const place = toastPlacement(toast, props.width, props.height);
  return (
    <View
      style={{
        position: "absolute",
        left: place.left,
        top: place.top,
        width: place.width,
        minHeight: 44,
        borderRadius: 22,
        backgroundColor: "rgba(28,28,36,0.92)",
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <Text style={{ color: "#ffffff", fontSize: 14, textAlign: "center" }}>
        {toast.message}
      </Text>
    </View>
  );
}
