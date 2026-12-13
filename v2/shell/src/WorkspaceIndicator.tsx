// SevynOS v2 — top-bar workspace indicator (gap unit 34).
//
// Genesis owns dynamic Spaces; the bridge has workspace-list /
// workspace-switch ops but broadcasts no workspace-changed event,
// so this polls Sevyn.getWorkspaces() once a second (a local
// socket round trip; deduped so an unchanged state never
// re-renders) and renders one dot per workspace plus the
// current/total label. Clicking a dot switches to that workspace;
// the trailing + switches to a fresh one (dynamic Spaces create
// on switch). Hidden entirely when the compositor cannot be
// reached (Weston CI guests) — never a guessed "1 / 1".

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { parseTilingState } from "./genesis-shell";
import {
  parseWorkspaces,
  sameWorkspaces,
  workspaceLabel,
  type WorkspaceState,
} from "./workspaces";

const POLL_MS = 1000;
// Dots past this collapse into the label alone — the bar is 32px
// and workspaces are dynamic/unbounded.
const MAX_DOTS = 9;

export function WorkspaceIndicator(props: { mode: "light" | "dark" }) {
  const [state, setState] = React.useState<WorkspaceState | null>(null);
  const stateRef = React.useRef<WorkspaceState | null>(null);
  // Tiling mode (Genesis tiling-mode): the current workspace's
  // persistent tiling state, polled with the workspaces; null
  // when the compositor cannot be reached (toggle hidden).
  const [tiling, setTiling] = React.useState<boolean | null>(null);
  const tilingRef = React.useRef<boolean | null>(null);

  const apply = React.useCallback((raw: string) => {
    const next = parseWorkspaces(raw);
    if (!sameWorkspaces(stateRef.current, next)) {
      stateRef.current = next;
      setState(next);
    }
  }, []);

  React.useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      if (stopped) return;
      apply(Sevyn.getWorkspaces());
      if (typeof Sevyn.getTilingState === "function") {
        const next = parseTilingState(Sevyn.getTilingState())?.tiling ?? null;
        if (tilingRef.current !== next) {
          tilingRef.current = next;
          setTiling(next);
        }
      }
      timer = setTimeout(tick, POLL_MS);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref: () => void }).unref();
      }
    };
    tick();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [apply]);

  if (!state) return null;
  const { mode } = props;
  const switchTo = (index: number): void => {
    if (index === state.current) return;
    const raw = Sevyn.switchWorkspace(index);
    if (raw) {
      apply(raw);
      Sevyn.log("WORKSPACE indicator switch index=" + index);
    } else {
      Sevyn.log("WORKSPACE indicator switch index=" + index + " failed");
    }
  };
  const toggleTiling = (): void => {
    if (tiling === null || typeof Sevyn.setTilingMode !== "function") return;
    const next = parseTilingState(Sevyn.setTilingMode(!tiling));
    if (next) {
      tilingRef.current = next.tiling;
      setTiling(next.tiling);
      Sevyn.log("TILING indicator " + (next.tiling ? "on" : "off"));
    } else {
      Sevyn.log("TILING indicator toggle failed");
    }
  };
  const dots = Math.min(state.total, MAX_DOTS);
  return (
    <View
      testID="topbar-workspaces"
      style={{
        flexDirection: "row",
        alignItems: "center",
        marginLeft: tokens.topbar.itemGap,
      }}
    >
      {Array.from({ length: dots }, (_, i) => (
        <Pressable
          key={i}
          testID={"topbar-workspace-" + i}
          onPress={() => switchTo(i)}
          style={{
            width: 16,
            height: tokens.topbar.height,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: i === state.current ? 8 : 6,
              height: i === state.current ? 8 : 6,
              borderRadius: 4,
              backgroundColor:
                i === state.current
                  ? tokens.color[mode].textPrimary
                  : tokens.color[mode].textMuted,
              opacity: i === state.current ? 1 : 0.55,
            }}
          />
        </Pressable>
      ))}
      <Text
        style={{
          fontSize: tokens.topbar.labelSize,
          color: tokens.color[mode].textSecondary,
          marginLeft: 4,
        }}
      >
        {workspaceLabel(state)}
      </Text>
      <Pressable
        testID="topbar-workspace-new"
        onPress={() => switchTo(state.total)}
        style={{
          width: 20,
          height: tokens.topbar.height,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text
          style={{
            fontSize: tokens.topbar.labelSize,
            color: tokens.color[mode].textSecondary,
          }}
        >
          +
        </Text>
      </Pressable>
      {tiling !== null ? (
        <Pressable
          testID="topbar-tiling-toggle"
          onPress={toggleTiling}
          style={{
            width: 24,
            height: tokens.topbar.height,
            justifyContent: "center",
            alignItems: "center",
            opacity: tiling ? 1 : 0.45,
          }}
        >
          <Text
            style={{
              fontSize: tokens.topbar.labelSize,
              color: tiling
                ? tokens.color[mode].textPrimary
                : tokens.color[mode].textSecondary,
            }}
          >
            ⊞
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
