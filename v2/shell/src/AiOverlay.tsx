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
//
// Mode (P9e): the overlay is a separate process from the shell, so
// it cannot take the mode as a prop from Shell — it reads the same
// `mode` setting Shell reads, fresh on each render, and passes it
// to the sidebar, which renders light AND dark from it.

import * as React from "react";
import { View } from "./host";
import { AiSidebar } from "./AiSidebar";
import { normalizeThemeMode } from "./theme";
import { subscribeStatus, getStatusSnapshot } from "../../rn/renderer/sevyn-renderer";

interface AiOverlayStatusSnapshot {
  "ai.overlay"?: string;
}

// One `sevyn settings get` field: the CLI prints `key=value` (the
// same shape `sevyn update status` prints, read with parseField in
// the apps). Null when the call fails or the field is absent — the
// normalizers repair that to the default. Mirrors Shell.tsx's
// readSetting: the overlay process reads the setting itself.
function readSetting(key: string): string | null {
  const raw = Sevyn.exec("sevyn settings get " + key);
  const nl = raw.indexOf("\n");
  if (nl < 0) return null;
  const m = raw.slice(nl + 1).match(new RegExp(key + "=([^\\s]+)"));
  return m ? m[1] : null;
}

export function AiOverlay(): React.ReactElement | null {
  const status = React.useSyncExternalStore(
    subscribeStatus,
    getStatusSnapshot,
  ) as AiOverlayStatusSnapshot;
  const open = status["ai.overlay"] === "open";
  // Re-read on every render, so a mode picked in Control Center
  // applies the next time the sidebar opens.
  const mode = normalizeThemeMode(readSetting("mode"));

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
        mode={mode}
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
