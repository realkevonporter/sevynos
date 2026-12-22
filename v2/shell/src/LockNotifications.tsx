// SevynOS v2 — lock-screen notification stack (notifications program,
// SCOPE.md "Lock screen" section).
//
// The lock surface shows up to the 4 most recent notifications under
// the clock. The lock screen is READ-ONLY on the store: it never writes
// the file, never marks anything read, and never publishes a status key.
// A locked incoming call (kind "call") is shown in the stack with a
// CALL tag; tapping it — or any item — does nothing here: the rows are
// plain Views, not Pressables. Unlock first; the call banner answers
// from the overlay once unlocked.
//
// Change signal: the `notifications.unread` status key. The component
// subscribes through the renderer's subscribeStatus/getStatusSnapshot
// (the StatusTray.tsx pattern) and re-reads
// /data/.sevyn/notifications.json whenever the key changes. No polling.

import * as React from "react";
import { Text, View } from "./host";
import { getStatusSnapshot, subscribeStatus } from "../../rn/renderer/sevyn-renderer";
// The store shapes + read live in ./notifications (the overlay-owned
// store) — the lock screen never defines them itself, so the file
// format has exactly one source of truth.
import {
  LOCK_MAX_ITEMS,
  readNotificationFile,
  type NotificationItem,
} from "./notifications";
import { VectorIcon } from "./vector-icon";

// The mockup cap: at most 4 items on the lock screen. The visible count
// shrinks on short surfaces so the passcode pad is never pushed off
// screen (the genesis-check pad finder keys on the pad's colour box).
export const LOCK_STACK_MAX = LOCK_MAX_ITEMS;
export const LOCK_STACK_WIDTH = 480;

/** How many stack rows fit under the clock at this surface height. */
export function lockStackLimit(height: number): number {
  if (height >= 1000) return LOCK_STACK_MAX;
  if (height >= 800) return 2;
  return 1;
}

// --- Read (read-only; the order-store.ts `sevyn files cat` pattern) -----
//
// The read is notifications.ts's readNotificationFile(): a missing,
// unreadable, or invalid file is the empty store — a hand-edited file
// can never wedge the lock screen. Never writes; the lock screen
// never marks anything read.

// --- Formatting -----------------------------------------------------------

/** Short clock time, "9:08 PM" — the tray clock's format, hand-rolled
 *  (no toLocale* — Hermes-safe). */
export function formatLockTime(ts: number): string {
  const d = new Date(ts);
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;
  return h + ":" + (m < 10 ? "0" : "") + m + " " + ampm;
}

// Rows are fixed-height cards; truncate so a long body never grows one.
function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

// --- The stack ------------------------------------------------------------

const STACK_ROW_BG = "#161b26";
const STACK_TITLE = "#ffffff";
const STACK_BODY = "#c8ccd6";
const STACK_TIME = "#9aa0ae";
const STACK_CALL_BG = "#1e7d46";

export function LockNotifications(): React.ReactElement | null {
  const status = React.useSyncExternalStore(subscribeStatus, getStatusSnapshot);
  const unread = status["notifications.unread"];
  // Re-read the file whenever the unread key changes (the React docs'
  // "adjusting state during render" pattern — deterministic, no effect
  // timing involved: the re-read lands in the same commit).
  const [items, setItems] = React.useState<NotificationItem[]>(
    () => readNotificationFile().items,
  );
  const [prevUnread, setPrevUnread] = React.useState<string | undefined>(undefined);
  if (prevUnread !== unread) {
    setPrevUnread(unread);
    setItems(readNotificationFile().items);
  }

  const height =
    typeof Sevyn.height === "number" && Sevyn.height > 0 ? Sevyn.height : 768;
  const shown = items.slice(0, lockStackLimit(height));
  if (shown.length === 0) return null;

  return (
    <View
      testID="lock-notifications"
      style={{
        width: LOCK_STACK_WIDTH,
        marginBottom: 12,
        alignSelf: "center",
      }}
    >
      {shown.map((item) => (
        // Plain View, deliberately NOT a Pressable: tapping a locked
        // notification does nothing — unlock first, then the overlay
        // answers/opens. The lock screen never acts on an item.
        <View
          key={item.id}
          style={{
            backgroundColor: STACK_ROW_BG,
            borderRadius: 16,
            paddingVertical: 8,
            paddingHorizontal: 12,
            marginBottom: 8,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 1,
              }}
            >
              <VectorIcon
                name={item.kind === "call" ? "call" : "notifications-outline"}
                size={15}
                color={STACK_TIME}
                style={{ marginRight: 6 }}
              />
              {item.kind === "call" ? (
                <View
                  style={{
                    backgroundColor: STACK_CALL_BG,
                    borderRadius: 4,
                    paddingHorizontal: 6,
                    paddingVertical: 2,
                    marginRight: 8,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: "bold",
                      color: STACK_TITLE,
                    }}
                  >
                    CALL
                  </Text>
                </View>
              ) : null}
              <Text
                style={{
                  fontSize: 15,
                  fontWeight: "bold",
                  color: STACK_TITLE,
                }}
              >
                {truncate(item.title, 40)}
              </Text>
            </View>
            <Text style={{ fontSize: 12, color: STACK_TIME }}>
              {formatLockTime(item.ts)}
            </Text>
          </View>
          <Text style={{ fontSize: 13, color: STACK_BODY, marginTop: 2 }}>
            {truncate(item.body, 90)}
          </Text>
        </View>
      ))}
    </View>
  );
}
