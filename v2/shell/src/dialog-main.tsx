// SevynOS v2 — About / Force Quit / In-call / Alert / Share dialog entry
// point (evaluated by Hermes in the dialog client, `sevyn dialog
// about|force-quit|incall`, and `sevyn dialog request alert|share` for
// the RN Alert/Share system dialog — see AlertShareDialog.tsx).
//
// The dialogs live in their own host process as a real toplevel
// window — NOT in the shell: the shell's surface is a layer-shell
// Background surface, which is never raisable, so an About popup
// rendered there stayed beneath every app window no matter what was
// focused (Issue 5). The dialog client is a plain --app host, so
// Genesis raises, focuses, minimizes, and closes its window like
// any app window.
//
// The kind is the host's app id: `sevyn dialog about` spawns --app
// sevyn-about, `sevyn dialog force-quit` spawns --app
// sevyn-force-quit, `sevyn dialog incall` spawns --app sevyn-incall
// (notifications: the centred in-call card). An unknown id renders
// About (read-only) rather than a blank window.
//
// The host sets Sevyn.width/height from the real surface size (the
// dialog window: 400x560), falling back to 1024x768.
//
// The clear colour behind the root is the mode's surface at process
// start (same pattern as ai-overlay-main.tsx): the dialog panel
// covers the window in both modes, so this only ever shows at a
// resize edge — but a dark clear in light mode would flash. The mode
// is read once at mount below; this is only the startup value.

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { subscribeApps, getAppsSnapshot } from "../../rn/renderer/sevyn-renderer";
import { View } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { AboutDialog } from "./AboutDialog";
import { ForceQuitDialog } from "./ForceQuitDialog";
import { InCallDialog } from "./InCallDialog";
import { AlertShareDialog } from "./AlertShareDialog";
import { readAboutInfo } from "./about";
import { normalizeThemeMode, type ThemeMode } from "./theme";
import { normalizeAccent } from "./icons";

// Same `sevyn settings get` read as Shell.tsx: the CLI prints
// `key=value` after the exit-code line; null repairs to the default.
function readMode(): ThemeMode {
  const raw = Sevyn.exec("sevyn settings get mode");
  const nl = raw.indexOf("\n");
  if (nl < 0) return "dark";
  const m = raw.slice(nl + 1).match(/mode=([^\s]+)/);
  return normalizeThemeMode(m ? m[1] : null);
}

function readAccent(): string {
  const raw = Sevyn.exec("sevyn settings get accent");
  const nl = raw.indexOf("\n");
  if (nl < 0) return "violet";
  const m = raw.slice(nl + 1).match(/accent=([^\s]+)/);
  return normalizeAccent(m ? m[1] : null);
}

const startMode = readMode();

function Dialog(): React.ReactElement {
  const kind =
    Sevyn.appId === "sevyn-force-quit"
      ? "force-quit"
      : Sevyn.appId === "sevyn-incall"
        ? "incall"
        : Sevyn.appId === "sevyn-alert"
          ? "alert"
          : Sevyn.appId === "sevyn-share"
            ? "share"
            : "about";
  // Read once at mount, unconditionally: the hooks below must run
  // in the same order on every render. The About info is only read
  // for the About kind (eight CLI forks); the Force Quit kind never
  // pays for it. The mode/accent are fixed for the window's life —
  // the dialog is short-lived and Settings is not open while it is.
  const [mode] = React.useState<ThemeMode>(() => startMode);
  const [accent] = React.useState<string>(() => readAccent());
  const [about] = React.useState(() => (kind === "about" ? readAboutInfo() : null));
  const snap = React.useSyncExternalStore(subscribeApps, getAppsSnapshot);
  const running = new Set(snap.running);
  const palette = tokens.color[mode];
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: palette.surface,
        justifyContent: "center",
        alignItems: "center",
        padding: 20,
      }}
    >
      {kind === "force-quit" ? (
        <ForceQuitDialog
          mode={mode}
          accent={accent}
          bare
          apps={snap.apps
            .filter((a) => running.has(a.id))
            .map((a) => ({ id: a.id, name: a.name }))}
          onQuit={(appId) => {
            Sevyn.exec("sevyn app close " + appId);
            Sevyn.closeApp();
          }}
          onClose={() => Sevyn.closeApp()}
        />
      ) : kind === "alert" || kind === "share" ? (
        <AlertShareDialog mode={mode} accent={accent} kind={kind} />
      ) : kind === "incall" ? (
        <InCallDialog mode={mode} accent={accent} onClose={() => Sevyn.closeApp()} />
      ) : about ? (
        <AboutDialog
          mode={mode}
          accent={accent}
          bare
          info={about}
          onClose={() => Sevyn.closeApp()}
          onMoreInfo={() => {
            Sevyn.launchApp("settings");
            Sevyn.closeApp();
          }}
        />
      ) : null}
    </View>
  );
}

render(React.createElement(Dialog), {
  width: Sevyn.width || 1024,
  height: Sevyn.height || 768,
  backgroundColor: tokens.color[startMode].surface,
});
