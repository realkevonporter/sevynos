// SevynOS v2 — Notification Center (overlay strip).
//
// The mockup's right-side glass panel: header "Notification Center" +
// Clear All, a Focus row ("Banners stay quiet; badges still count")
// with its own toggle, items grouped "Today" then "Earlier", newest
// first, violet unread dots. Tap an item opens its thread/app (and
// marks that thread read — annotation note 2). Clear All empties the
// list AND resets the badge (note 3). Empty state: "No notifications.
// New messages will collect here."

import * as React from "react";
import { View, Text, Pressable, ScrollView } from "./host";
import { tokens } from "../../rn/renderer/tokens";
import { resolveAccent, type ThemeMode } from "./theme";
import { formatNotifTime, type NotificationItem } from "./notifications";
import { VectorIcon } from "./vector-icon";

export interface NotificationCenterProps {
  items: NotificationItem[];
  mode: ThemeMode;
  accent: string | null;
  focusOn: boolean;
  onToggleFocus(): void;
  onClearAll(): void;
  // Per-item dismiss (mockup n-x).
  onDismissItem(item: NotificationItem): void;
  onOpenItem(item: NotificationItem): void;
  onClose(): void;
}

function isToday(ts: number, now: number): boolean {
  const d = new Date(ts);
  const t = new Date(now);
  return (
    d.getFullYear() === t.getFullYear() &&
    d.getMonth() === t.getMonth() &&
    d.getDate() === t.getDate()
  );
}

export function NotificationCenter(props: NotificationCenterProps): React.ReactElement {
  const { mode } = props;
  const palette = tokens.color[mode];
  const accent = resolveAccent(props.accent, mode);
  const now = Date.now();
  const today = props.items.filter((n) => isToday(n.ts, now));
  const earlier = props.items.filter((n) => !isToday(n.ts, now));

  const renderItem = (item: NotificationItem) => (
    <Pressable
      key={item.id}
      testID="notification-center-item"
      onPress={() => props.onOpenItem(item)}
      style={{
        flexDirection: "row",
        paddingTop: 10,
        paddingBottom: 10,
        paddingLeft: 12,
        paddingRight: 12,
        borderBottomColor: tokens.topbar.glass.edge[mode],
        borderBottomWidth: 1,
      }}
    >
      {/* Violet unread dot (mockup); a read item leaves the space blank. */}
      <View
        style={{
          width: 8,
          height: 8,
          borderRadius: 4,
          marginTop: 5,
          marginRight: 10,
          backgroundColor: item.read ? "#00000000" : accent.fill,
        }}
      />
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text
            style={{
              flex: 1,
              fontSize: 13,
              fontWeight: "bold",
              color: palette.textPrimary,
            }}
          >
            {item.title}
          </Text>
          <Text style={{ fontSize: 11, color: palette.textSecondary, marginLeft: 8 }}>
            {formatNotifTime(item.ts, now)}
          </Text>
        </View>
        <Text style={{ fontSize: 12, color: palette.textSecondary, marginTop: 2 }}>
          {item.body}
        </Text>
      </View>
      <Pressable
        testID={"notification-center-dismiss-" + item.id}
        onPress={() => props.onDismissItem(item)}
        style={{
          width: 22,
          height: 22,
          borderRadius: 11,
          marginLeft: 8,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <VectorIcon name="close" size={14} color={palette.textSecondary} />
      </Pressable>
    </Pressable>
  );

  return (
    <View
      style={{
        flex: 1,
        marginTop: 8,
        marginLeft: 8,
        marginRight: 8,
        marginBottom: 8,
        backgroundColor: palette.surface,
        borderRadius: 16,
        borderColor: tokens.topbar.glass.edge[mode],
        borderWidth: 1,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 12,
          paddingBottom: 8,
        }}
      >
        <VectorIcon
          name="notifications-outline"
          size={18}
          color={palette.textPrimary}
          style={{ marginRight: 8 }}
        />
        <Text
          style={{
            flex: 1,
            fontSize: 15,
            fontWeight: "bold",
            color: palette.textPrimary,
          }}
        >
          Notification Center
        </Text>
        <Pressable testID="notification-center-clear-all" onPress={props.onClearAll}>
          <Text style={{ fontSize: 12, color: accent.fill, marginRight: 10 }}>
            Clear All
          </Text>
        </Pressable>
        <Pressable testID="notification-center-close" onPress={props.onClose}>
          <VectorIcon name="close" size={16} color={palette.textSecondary} />
        </Pressable>
      </View>
      {/* Focus row (mockup): the toggle lives here too, not only in
          the menu bar. */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 8,
          paddingBottom: 8,
          borderTopColor: tokens.topbar.glass.edge[mode],
          borderTopWidth: 1,
          borderBottomColor: tokens.topbar.glass.edge[mode],
          borderBottomWidth: 1,
        }}
      >
        <VectorIcon
          name={props.focusOn ? "moon" : "moon-outline"}
          size={18}
          color={props.focusOn ? accent.fill : palette.textSecondary}
          style={{ marginRight: 10 }}
        />
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 13, fontWeight: "bold", color: palette.textPrimary }}>
            Focus
          </Text>
          <Text style={{ fontSize: 11, color: palette.textSecondary }}>
            Banners stay quiet; badges still count
          </Text>
        </View>
        <Pressable
          testID="notification-center-focus-toggle"
          onPress={props.onToggleFocus}
          style={{
            width: 44,
            height: 24,
            borderRadius: 12,
            backgroundColor: props.focusOn ? accent.fill : tokens.topbar.glass.fill[mode],
            justifyContent: "center",
            paddingLeft: 2,
            paddingRight: 2,
          }}
        >
          <View
            style={{
              width: 20,
              height: 20,
              borderRadius: 10,
              backgroundColor: "#ffffff",
              marginLeft: props.focusOn ? 20 : 0,
            }}
          />
        </Pressable>
      </View>
      {props.items.length === 0 ? (
        <View style={{ padding: 16, alignItems: "center" }}>
          <VectorIcon
            name="notifications-outline"
            size={28}
            color={palette.textMuted}
            style={{ marginBottom: 8 }}
          />
          <Text
            style={{ fontSize: 13, color: palette.textSecondary, textAlign: "center" }}
          >
            No notifications. New messages will collect here.
          </Text>
        </View>
      ) : (
        <ScrollView style={{ flex: 1 }}>
          {today.length > 0 ? (
            <Text
              style={{
                fontSize: 11,
                fontWeight: "bold",
                color: palette.textSecondary,
                paddingLeft: 12,
                paddingTop: 10,
              }}
            >
              Today
            </Text>
          ) : null}
          {today.map(renderItem)}
          {earlier.length > 0 ? (
            <Text
              style={{
                fontSize: 11,
                fontWeight: "bold",
                color: palette.textSecondary,
                paddingLeft: 12,
                paddingTop: 10,
              }}
            >
              Earlier
            </Text>
          ) : null}
          {earlier.map(renderItem)}
        </ScrollView>
      )}
    </View>
  );
}
