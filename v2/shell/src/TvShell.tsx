// SevynOS ARM A3 — TV shell: left rail (locked TV direction),
// media grid, D-pad focus, overscan-safe. Shared tokens/theme/icons/
// Wallpaper with desktop+phone; no fork.
import * as React from "react";
import { View, Text, Pressable, Image, BlurView } from "./host";
import { colorsFor, resolveAccent, type ThemeMode } from "./theme";
import { Wallpaper } from "./Wallpaper";
import { appIconPath } from "./icons";
import { VectorIcon } from "./vector-icon";
import { CONSOLE_PROFILE, TV_RAIL, TV_APPS, createQuickResume, tvLayout, createTvFocus } from "./form-factor-shell-model";

export interface TvShellProps { width: number; height: number; mode?: ThemeMode }

export function TvShell(props: TvShellProps): React.ReactElement {
  const mode = props.mode ?? "dark";
  const colors = colorsFor(mode);
  const layout = tvLayout(props.width, props.height);
  const focusRef = React.useRef(createTvFocus(TV_RAIL.length, TV_APPS.length, layout.columns));
  const [, setTick] = React.useState(0);
  const rerender = () => setTick((t) => t + 1);
  const focus = focusRef.current;
  const [opened, setOpened] = React.useState<string | null>(null);
  const quickResumeRef = React.useRef(createQuickResume());
  const [resumeNote, setResumeNote] = React.useState("");

  const move = (dir: "up" | "down" | "left" | "right") => { focus.move(dir); rerender(); };
  const select = () => {
    const sel = focus.select();
    if (sel.kind === "app" && sel.id) {
      const isGame = ["underground", "hero", "runner"].includes(sel.id);
      if (isGame) {
        const how = quickResumeRef.current.resume(sel.id);
        if (how === "restart") quickResumeRef.current.launch(sel.id);
        setResumeNote(
          how === "quick-resume"
            ? "Quick-resumed " + sel.id
            : "Launched " + sel.id + " (cold start)",
        );
      }
      setOpened(sel.id);
    }
    rerender();
  };

  return (
    <View style={{ width: layout.width, height: layout.height }}>
      <Wallpaper style="default" color="#090b11" />
      <BlurView
        style={{
          position: "absolute", left: layout.overscanX, top: layout.overscanY,
          width: layout.railWidth, height: layout.height - layout.overscanY * 2,
          borderRadius: layout.radius, paddingTop: 24, alignItems: "center",
        }}
      >
        {TV_RAIL.map((item, i) => (
          <Pressable
            key={item.id}
            onPress={() => { focus.move(i > focus.rail ? "down" : "up"); rerender(); }}
            style={{
              width: layout.railWidth - 24, minHeight: 72, marginBottom: 12,
              alignItems: "center", justifyContent: "center", borderRadius: layout.radius,
              borderWidth: focus.zone === "rail" && focus.rail === i ? layout.focusRing : 0,
              borderColor: resolveAccent("violet", mode).fill,
            }}
          >
            <Image source={appIconPath(item.iconId, mode)} style={{ width: 40, height: 40 }} />
            <Text style={{ color: colors.textPrimary, fontSize: 15 }}>{item.label}</Text>
          </Pressable>
        ))}
      </BlurView>
      <View
        style={{
          position: "absolute",
          left: layout.overscanX + layout.railWidth + layout.gap,
          top: layout.overscanY,
          width: layout.width - layout.overscanX * 2 - layout.railWidth - layout.gap,
        }}
      >
        <Text style={{ color: colors.textPrimary, fontSize: layout.titleSize, marginBottom: layout.gap }}>
          {opened ? (TV_APPS.find((a) => a.id === opened)?.label ?? opened) : "SevynOS " + CONSOLE_PROFILE.label}
        </Text>
        <Text style={{ color: colors.textSecondary, fontSize: 16, marginBottom: layout.gap }}>
          {"Controller-first · D-pad/stick + A confirm · B back · Guide home" +
            (resumeNote ? " · " + resumeNote : "")}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {TV_APPS.map((app, i) => (
            <Pressable
              key={app.id}
              onPress={() => setOpened(app.id)}
              style={{
                width: layout.tileWidth, height: layout.tileHeight,
                marginRight: layout.gap, marginBottom: layout.gap,
                borderRadius: layout.radius, alignItems: "center", justifyContent: "center",
                backgroundColor: colors.surface,
                borderWidth: focus.zone === "grid" && focus.index === i ? layout.focusRing : 0,
                borderColor: resolveAccent("violet", mode).fill,
              }}
            >
              <Image source={appIconPath(app.iconId, mode)} style={{ width: 72, height: 72 }} />
              <Text style={{ color: colors.textPrimary, fontSize: layout.bodySize }}>{app.label}</Text>
            </Pressable>
          ))}
        </View>
        {/* Remote D-pad is host key input; on-screen pad keeps the
            focus model drivable in QEMU/CI without a remote. */}
        <View style={{ flexDirection: "row", marginTop: 8 }}>
          {(["left", "up", "down", "right"] as const).map((d) => (
            <Pressable key={d} onPress={() => move(d)} style={{ minWidth: 64, minHeight: 48, alignItems: "center", justifyContent: "center" }}>
              <VectorIcon
                name={
                  d === "left"
                    ? "chevron-back"
                    : d === "right"
                      ? "chevron-forward"
                      : d === "up"
                        ? "chevron-up"
                        : "chevron-down"
                }
                size={18}
                color={colors.textSecondary}
              />
              <Text style={{ color: colors.textSecondary, fontSize: 16 }}>{d}</Text>
            </Pressable>
          ))}
          <Pressable onPress={select} style={{ minWidth: 80, minHeight: 48, alignItems: "center", justifyContent: "center" }}>
            <Text style={{ color: colors.textPrimary, fontSize: 16 }}>Select</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
