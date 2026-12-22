// SevynOS ARM A3 — tablet shell: touch variant of desktop.
// Larger targets, glass dock, launcher grid, split-view ready,
// on-screen keyboard hook. Shared tokens/theme/icons/Wallpaper.
import * as React from "react";
import { View, Text, Pressable, Image, BlurView } from "./host";
import { colorsFor, type ThemeMode } from "./theme";
import { Wallpaper } from "./Wallpaper";
import { appIconPath } from "./icons";
import { VectorIcon } from "./vector-icon";
import {
  TABLET_APPS, tabletLayout, createTabletSplit, createKeyboardHook,
} from "./form-factor-shell-model";

export interface TabletShellProps { width: number; height: number; mode?: ThemeMode }

export function TabletShell(props: TabletShellProps): React.ReactElement {
  const mode = props.mode ?? "dark";
  const colors = colorsFor(mode);
  const layout = tabletLayout(props.width, props.height);
  const splitRef = React.useRef(createTabletSplit(layout));
  const keyboardRef = React.useRef(createKeyboardHook());
  const [, setTick] = React.useState(0);
  const rerender = () => setTick((t) => t + 1);
  const split = splitRef.current;

  const tile = (app: (typeof TABLET_APPS)[number]) => (
    <Pressable
      key={app.id}
      onPress={() => { split.open(app.id); rerender(); }}
      onLongPress={() => { split.openSplit(app.id); rerender(); }}
      style={{
        width: layout.iconSize, minHeight: layout.touchTarget,
        marginRight: layout.gap, marginBottom: layout.gap,
        alignItems: "center", justifyContent: "center",
      }}
    >
      <Image source={appIconPath(app.iconId, mode)} style={{ width: layout.iconSize - 16, height: layout.iconSize - 16, borderRadius: layout.radius }} />
      <Text style={{ color: colors.textPrimary, fontSize: 14 }}>{app.label}</Text>
    </Pressable>
  );

  return (
    <View style={{ width: layout.width, height: layout.height }}>
      <Wallpaper style="default" color="#090b11" />
      <View style={{ height: layout.statusBarHeight, flexDirection: "row", alignItems: "center", paddingLeft: layout.margin, paddingRight: layout.margin, justifyContent: "space-between" }}>
        <Text style={{ color: colors.textPrimary, fontSize: 15 }}>SevynOS</Text>
        <Text style={{ color: colors.textSecondary, fontSize: 13 }}>
          {layout.splitView ? "Split view ready — long-press an app" : "Tablet"}
        </Text>
      </View>
      {split.primary ? (
        <View style={{ flexDirection: "row", paddingLeft: layout.margin, paddingRight: layout.margin }}>
          <View style={{ flex: 1, minWidth: layout.splitMinPane }}>
            <Text style={{ color: colors.textPrimary, fontSize: 28 }}>
              {TABLET_APPS.find((a) => a.id === split.primary)?.label ?? split.primary}
            </Text>
            <Pressable onPress={() => { keyboardRef.current.focus("search"); rerender(); }} style={{ minHeight: layout.touchTarget, flexDirection: "row", alignItems: "center" }}>
              <VectorIcon name="search" size={18} color={colors.textSecondary} style={{ marginRight: 6 }} />
              <Text style={{ color: colors.textSecondary, fontSize: layout.bodySize }}>Tap to search</Text>
            </Pressable>
          </View>
          {split.secondary ? (
            <View style={{ flex: 1, minWidth: layout.splitMinPane }}>
              <Text style={{ color: colors.textPrimary, fontSize: 28 }}>
                {TABLET_APPS.find((a) => a.id === split.secondary)?.label ?? split.secondary}
              </Text>
            </View>
          ) : null}
        </View>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", paddingLeft: layout.margin, paddingRight: layout.margin, paddingTop: layout.margin }}>
          {TABLET_APPS.map(tile)}
        </View>
      )}
      {keyboardRef.current.visible ? (
        <BlurView style={{ position: "absolute", left: 0, right: 0, bottom: layout.dockHeight, height: layout.keyboardHeight, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: colors.textSecondary, fontSize: layout.bodySize }}>On-screen keyboard</Text>
          <Pressable onPress={() => { keyboardRef.current.blur(); rerender(); }} style={{ minHeight: layout.touchTarget, flexDirection: "row", alignItems: "center", justifyContent: "center" }}>
            <VectorIcon name="checkmark" size={18} color={colors.textPrimary} style={{ marginRight: 6 }} />
            <Text style={{ color: colors.textPrimary, fontSize: layout.bodySize }}>Done</Text>
          </Pressable>
        </BlurView>
      ) : null}
      <BlurView style={{ position: "absolute", left: layout.margin, right: layout.margin, bottom: 16, height: layout.dockHeight, borderRadius: layout.radius, flexDirection: "row", alignItems: "center", justifyContent: "center" }}>
        {TABLET_APPS.slice(0, 5).map((app) => (
          <Pressable key={app.id} onPress={() => { split.open(app.id); rerender(); }} style={{ minWidth: layout.touchTarget, minHeight: layout.touchTarget, alignItems: "center", justifyContent: "center", marginRight: layout.gap }}>
            <Image source={appIconPath(app.iconId, mode)} style={{ width: 52, height: 52 }} />
          </Pressable>
        ))}
        <Pressable onPress={() => { split.goHome(); rerender(); }} style={{ minWidth: layout.touchTarget, minHeight: layout.touchTarget, flexDirection: "row", alignItems: "center", justifyContent: "center" }}>
          <VectorIcon name="home-outline" size={18} color={colors.textPrimary} style={{ marginRight: 6 }} />
          <Text style={{ color: colors.textPrimary, fontSize: layout.bodySize }}>Home</Text>
        </Pressable>
      </BlurView>
    </View>
  );
}
