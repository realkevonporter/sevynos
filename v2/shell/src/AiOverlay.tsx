// SevynOS v2 — the AI overlay root (P9a).
//
// The overlay process's root (`sevyn-rn-host --overlay`): it
// subscribes to the `ai.overlay` status key the shell's AI button
// sets ("open" / "closed") and renders the sidebar only while open.
// Showing/hiding goes through the host (Sevyn.setOverlayVisible):
// hiding detaches the layer surface's buffer, so the closed overlay
// renders nothing and hit-tests to nothing — clicks fall through to
// the windows below. The chat session lives here (AiSidebar opens
// it on first send and ends it on close), so no chat state crosses
// processes.

import * as React from "react";
import { View } from "./host";
import { AiSidebar } from "./AiSidebar";
import { subscribeStatus, getStatusSnapshot } from "../../rn/renderer/sevyn-renderer";

interface AiOverlayStatusSnapshot {
  "ai.overlay"?: string;
}

export function AiOverlay(): React.ReactElement | null {
  const status = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as AiOverlayStatusSnapshot;
  const open = status["ai.overlay"] === "open";

  // Show/hide the layer surface with the status — during render,
  // not in an effect: the renderer's present runs at commit, and
  // an effect fires after it. If the flag flipped only in the
  // effect, the open render's present would detach (see
  // Wayland::doPresent) and the sidebar would stay hidden until
  // the next commit. The call is idempotent (a no-op when the flag
  // is already right), so re-renders are harmless.
  Sevyn.setOverlayVisible(open);

  if (!open) return null;
  return (
    <View style={{ flex: 1 }}>
      <AiSidebar
        top={0}
        onClose={() => {
          Sevyn.setStatus("ai.overlay", "closed");
        }}
        onFullscreenChange={(fullscreen: boolean) => {
          Sevyn.setOverlayFullscreen(fullscreen);
        }}
      />
    </View>
  );
}
