// SevynOS Music/Radio — cast picker sheet.
//
// Lists cast targets from `sevyn cast list` (castd discovery:
// AirPlay / Chromecast / DLNA on the LAN). Tap targets to build a
// group (multi-room: AirPlay 2 targets sync on one PTP anchor),
// then Cast. Active sessions show per-target state, volume,
// pause/resume and stop; daemon errors surface verbatim. The same
// sheet serves Music (currentSource = track path) and Radio
// (currentSource = station stream URL).

import * as React from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  capabilityNote,
  castListCommand,
  castPauseCommand,
  castPlayCommand,
  castRefreshCommand,
  castResumeCommand,
  castStatusCommand,
  castStopCommand,
  castVolumeCommand,
  isCastable,
  kindLabel,
  parseCastReply,
  toggleGroupSelection,
} from "./cast-lib";
import type { CastSession, CastTarget } from "./cast-lib";
import { runCliAsync } from "./cli";
import { typeStyle } from "./theme";
import type { ModeColors } from "./theme";

export interface CastPickerProps {
  colors: ModeColors;
  accentFill: string;
  /** Local track path or radio stream URL; null = audiod's current. */
  currentSource: string | null;
  currentTitle: string;
  onClose: () => void;
}

export function CastPicker(props: CastPickerProps): React.ReactElement {
  const { colors, accentFill, currentSource, currentTitle, onClose } = props;
  const [targets, setTargets] = React.useState<CastTarget[]>([]);
  const [sessions, setSessions] = React.useState<CastSession[]>([]);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [busy, setBusy] = React.useState<boolean>(false);
  const [error, setError] = React.useState<string>("");

  async function refresh(command: string = castListCommand()): Promise<void> {
    setLoading(true);
    const list = parseCastReply((await runCliAsync(command)).out);
    if (!list.ok) {
      setError(list.error);
      setTargets([]);
    } else if ("targets" in list) {
      setError("");
      setTargets(list.targets);
    }
    const status = parseCastReply((await runCliAsync(castStatusCommand())).out);
    if (status.ok && "sessions" in status) setSessions(status.sessions);
    setLoading(false);
  }

  React.useEffect(() => {
    void refresh();
  }, []);

  async function act(command: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    const reply = parseCastReply((await runCliAsync(command)).out);
    if (!reply.ok) {
      setError(reply.error);
    } else {
      setError("");
      if ("sessions" in reply) setSessions(reply.sessions);
    }
    setBusy(false);
  }

  function smallButton(
    label: string,
    onPress: () => void,
    primary?: boolean,
  ): React.ReactElement {
    return (
      <Pressable
        onPress={onPress}
        style={{
          backgroundColor: primary ? accentFill : colors.hover,
          borderRadius: 8,
          height: 28,
          paddingLeft: 12,
          paddingRight: 12,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          style={{
            ...typeStyle("title3"),
            fontWeight: "600",
            color: primary ? colors.appBody : colors.textPrimary,
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function sessionFor(target: CastTarget): CastSession | undefined {
    return sessions.find((s) => s.targetId === target.id);
  }

  function targetRow(target: CastTarget): React.ReactElement {
    const session = sessionFor(target);
    const active = session !== undefined && session.state !== "error";
    const castable = isCastable(target);
    const inGroup = selected.includes(target.id);
    const subtitle = session
      ? session.state === "error"
        ? (session.error ?? "Cast failed")
        : session.state + " · " + currentTitle
      : capabilityNote(target) + " · " + target.host;
    return (
      <View
        key={target.id}
        style={{
          borderRadius: 12,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 10,
          paddingBottom: 10,
          marginTop: 8,
          backgroundColor: active || inGroup ? colors.hover : colors.appBody,
          borderWidth: 1,
          borderColor: active || inGroup ? accentFill : colors.border,
          opacity: castable || active ? 1 : 0.55,
        }}
      >
        <Pressable
          onPress={() => {
            if (castable) setSelected(toggleGroupSelection(selected, target.id));
          }}
          style={{ flexDirection: "row", alignItems: "center" }}
        >
          <View style={{ flex: 1 }}>
            <Text
              numberOfLines={1}
              style={{
                ...typeStyle("title3"),
                fontWeight: "600",
                color: colors.textPrimary,
              }}
            >
              {(inGroup ? "✓ " : "") + target.name}
            </Text>
            <Text
              numberOfLines={2}
              style={{
                ...typeStyle("callout"),
                color: colors.textSecondary,
                marginTop: 2,
              }}
            >
              {subtitle}
            </Text>
          </View>
          <Text style={{ ...typeStyle("callout"), color: colors.textSecondary }}>
            {kindLabel(target.kind)}
          </Text>
        </Pressable>
        {session && session.state !== "error" ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              marginTop: 10,
            }}
          >
            {smallButton(session.state === "paused" ? "Resume" : "Pause", () => {
              void act(
                session.state === "paused"
                  ? castResumeCommand(target.id)
                  : castPauseCommand(target.id),
              );
            })}
            <View style={{ width: 8 }} />
            {smallButton("Volume −", () => {
              void act(castVolumeCommand(session.volume - 10, target.id));
            })}
            <View style={{ width: 8 }} />
            <Text style={{ ...typeStyle("callout"), color: colors.textSecondary }}>
              {session.volume + "%"}
            </Text>
            <View style={{ width: 8 }} />
            {smallButton("Volume +", () => {
              void act(castVolumeCommand(session.volume + 10, target.id));
            })}
            <View style={{ flex: 1 }} />
            {smallButton("Stop", () => {
              void act(castStopCommand(target.id));
            })}
          </View>
        ) : null}
      </View>
    );
  }

  const castLabel =
    selected.length === 0
      ? "Pick a speaker"
      : selected.length === 1
        ? "Cast"
        : "Cast to group of " + selected.length;

  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        backgroundColor: "rgba(0,0,0,0.55)",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        style={{
          width: 440,
          maxHeight: 560,
          borderRadius: 16,
          backgroundColor: colors.surface,
          borderWidth: 1,
          borderColor: colors.border,
          padding: 20,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <View style={{ flex: 1 }}>
            <Text
              style={{
                ...typeStyle("title2"),
                fontWeight: "bold",
                color: colors.textPrimary,
              }}
            >
              Cast
            </Text>
            <Text
              numberOfLines={1}
              style={{
                ...typeStyle("callout"),
                color: colors.textSecondary,
                marginTop: 2,
              }}
            >
              {currentTitle !== ""
                ? currentTitle
                : "Pick speakers or TVs on this network"}
            </Text>
          </View>
          {smallButton("Refresh", () => {
            void refresh(castRefreshCommand());
          })}
          <View style={{ width: 8 }} />
          {smallButton("Close", onClose)}
        </View>

        {error !== "" ? (
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textPrimary,
              backgroundColor: colors.appBody,
              borderRadius: 8,
              padding: 10,
              marginTop: 14,
            }}
          >
            {error}
          </Text>
        ) : null}

        <ScrollView style={{ marginTop: 6 }}>
          {loading ? (
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textSecondary,
                marginTop: 16,
              }}
            >
              Looking for speakers and TVs…
            </Text>
          ) : targets.length === 0 ? (
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textSecondary,
                marginTop: 16,
              }}
            >
              No cast targets found. Check the speaker or TV is on the same Wi-Fi, then
              Refresh.
            </Text>
          ) : (
            targets.map(targetRow)
          )}
        </ScrollView>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            marginTop: 16,
          }}
        >
          <Text style={{ ...typeStyle("callout"), color: colors.textSecondary, flex: 1 }}>
            {sessions.length > 0
              ? "Casting to " + sessions.map((s) => s.name).join(", ")
              : selected.length > 1
                ? "Group plays in sync (AirPlay 2)"
                : ""}
          </Text>
          {sessions.length > 0 ? (
            <>
              {smallButton("Stop all", () => {
                void act(castStopCommand());
              })}
              <View style={{ width: 8 }} />
            </>
          ) : null}
          {smallButton(
            busy ? "Casting…" : castLabel,
            () => {
              if (selected.length > 0) {
                void act(castPlayCommand(selected, currentSource));
              }
            },
            selected.length > 0,
          )}
        </View>
      </View>
    </View>
  );
}
