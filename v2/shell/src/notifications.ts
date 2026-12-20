// SevynOS v2 — notification system (store, keys, pure helpers).
//
// The notification store lives in the overlay process (AiOverlay.tsx),
// which owns the banner + Center rendering and is the only writer of
// the file. The shell reads only the `notifications.unread` status key
// (dock badge + bell dot); the lock screen reads the file read-only.
// Cross-process signals are statusd keys only — never JSON in a status
// value: statusd's `struct value.current` is 64 chars and its broadcast
// line is 128, so payloads travel in the inbox file and keys carry only
// short ids / counts / flags (see NOTIFICATION_KEYS).
//
// File: /data/.sevyn/notifications.json — {v:1, focus, items}, newest
// first, capped at NOTIFICATION_MAX_ITEMS. Under /data/.sevyn/ (NOT
// /data/Desktop — `sevyn files list` does not filter dotfiles, so a
// file there would render as a desktop icon). Writes mkdir first
// (`sevyn files write` is a plain fopen — it does not create parent
// dirs); the mkdir tolerates EEXIST. Same pattern as order-store.ts.

import { q } from "./order-store";

export type NotificationKind = "message" | "call" | "download" | "app" | "system";

export type NotificationAction =
  | { type: "open-room"; roomId: string }
  | { type: "open-app"; appId: string }
  // S4: a deep link / URL the tap routes through `sevyn open`
  // (http(s) to the Browser, a registered scheme to its app).
  | { type: "open-url"; url: string };

export interface NotificationItem {
  // eventId (message) | callId (call) | post id (app/download).
  id: string;
  kind: NotificationKind;
  // "messages" | "calls" | "store" | <developer app id>.
  appId: string;
  // messages: the room; calls: the call's room.
  roomId?: string;
  // messages/calls: peer Matrix ID.
  sender?: string;
  // Display title (sender short name / "Missed call" / app name).
  title: string;
  // Preview text (already truncated to BANNER_PREVIEW_CHARS).
  body: string;
  ts: number;
  read: boolean;
  action: NotificationAction;
  // S4: the app-chosen notification identifier (expo-notifications
  // request.identifier) and its opaque data payload (base64 JSON),
  // carried so presented/response delivery can hand them back.
  identifier?: string;
  dataB64?: string;
}

export interface NotificationFile {
  v: 1;
  // Focus mode: banners suppressed, badge + Center still collect.
  focus: boolean;
  // Newest first.
  items: NotificationItem[];
}

// Developer-post payload (the inbox file's JSON). Actions: at least one
// of open-app / open-url / open-room. open-url routes through
// `sevyn open` on tap (S4 deep-link registry).
export type DeveloperAction = NotificationAction | { type: "open-url"; url: string };

export interface DeveloperPost {
  title: string;
  body: string;
  appId: string;
  icon?: string;
  actions?: DeveloperAction[];
  identifier?: string;
  dataB64?: string;
}

/**
 * Reserved app id for system posts (gap unit 23: `sevyn screenshot`
 * posts "Screenshot saved" as the system, not as an app). The
 * overlay accepts this id through the inbox without an installed
 * app or a manifest permission — there is no app to attribute it
 * to. It is not a registry id: `sevyn notify --app system` still
 * refuses (system is not installed), and the host API attributes
 * posts to the calling app, so only a local system verb writing the
 * inbox directly can post as system.
 */
export const SYSTEM_NOTIFICATION_APP_ID = "system";

export const NOTIFICATION_FILE = "/data/.sevyn/notifications.json";
export const NOTIFICATION_INBOX_DIR = "/data/.sevyn/notifications-inbox";
export const NOTIFICATION_MAX_ITEMS = 50;
// Mockup: the banner leaves on its own after 6,500 ms, paused on hover.
export const BANNER_DISMISS_MS = 6500;
// The dismiss countdown ticks on this interval and only ticks while
// the pointer is outside the banner rect (hover holds it).
export const BANNER_HOLD_TICK_MS = 250;
export const BANNER_PREVIEW_CHARS = 120;
export const TITLE_MAX_CHARS = 48;
export const BODY_MAX_CHARS = 120;
// The lock screen shows at most this many items under the clock.
export const LOCK_MAX_ITEMS = 4;

export const NOTIFICATION_KEYS = {
  // Total unread count ("0".."999") — overlay publishes.
  unread: "notifications.unread",
  // "open"/"closed" — shell sets (bell/clock), overlay clears on close.
  center: "notifications.center",
  // "on"/"off" — shell sets (moon toggle) as a command; overlay adopts.
  focus: "notifications.focus",
  // Post id (short) — host API / CLI sets; overlay drains the inbox file.
  post: "notifications.post",
  // RoomId of the newest unread message ("" when none) — overlay publishes.
  newestUnread: "notifications.newestUnread",
  // "1"/"0" while a banner is showing — overlay publishes.
  banner: "notifications.banner",
  // "1"/"0" — overlay sets on banner press / reply-TextInput focus.
  bannerEngaged: "notifications.bannerEngaged",
  // Item id, or "all:<appId>" — `sevyn notify dismiss` sets; the
  // overlay removes the item(s) and clears the key (S4).
  dismiss: "notifications.dismiss",
  // "<appId>:<count>" — `sevyn notify badge --set` sets; the shell
  // re-reads the badge store for the Dock (S4).
  badge: "notifications.badge",
  // RoomId — overlay sets; Messages consumes + clears.
  openRoom: "messages.openRoom",
  // Settings pane id — shell sets (Launcher deep-link, gap unit
  // 20); Settings consumes + clears.
  settingsSection: "settings.section",
  // Focused app id ("" on desktop) — shell publishes on focus change.
  focusedApp: "shell.focusedApp",
  // App id (e.g. "solitaire") — `sevyn net download` SETs it.
  downloadComplete: "store.downloadComplete",
  // CallId ("" when none) — overlay sets on Accept, clears on End/ended.
  activeCall: "calls.activeCall",
  // Version sevyn-updated's background check found ("" when none) —
  // the daemon sets it; the overlay posts the tray notification once
  // per version (dedupe by id in the store).
  updateAvailable: "update.available",
  // Apply phase (idle|checking|downloading|verifying|installing|
  // esp-sync|restart-pending|failed) — the daemon sets it; the
  // overlay posts the restart-needed notification on the transition.
  updatePhase: "update.phase",
} as const;

// --- system update notifications (2026-12-11) ---------------------------
// Posted by the overlay when the daemon publishes update.available /
// update.phase=restart-pending. One per version: the id carries the
// version and addNotification dedupes by id, so re-publishes, overlay
// restarts and reboots never re-banner the same version. Focus mode
// is respected by the intake path (banner suppressed, badge + Center
// still collect) like every non-call kind. Tap opens Settings on the
// Software Update pane (openItem sets settings.section first).
// Nothing downloads from the notification itself — the pane's
// Download and Install button is the only download trigger.

export function updateAvailableNotification(
  version: string,
  channel: string,
  ts: number,
): NotificationItem {
  const channelText =
    channel === "nightly" ? " (Nightly)" : channel === "stable" ? " (Stable)" : "";
  return {
    id: "update-" + version,
    kind: "system",
    appId: "settings",
    title: "SevynOS update available",
    body: version + channelText + " is ready to download.",
    ts,
    read: false,
    action: { type: "open-app", appId: "settings" },
  };
}

export function updateRestartNotification(version: string, ts: number): NotificationItem {
  return {
    id: "update-restart-" + (version !== "" ? version : "pending"),
    kind: "system",
    appId: "settings",
    title: "Restart to finish updating",
    body:
      (version !== "" ? version + " is installed. " : "The update is installed. ") +
      "Restart SevynOS to finish.",
    ts,
    read: false,
    action: { type: "open-app", appId: "settings" },
  };
}

// --- pure store ---------------------------------------------------------

export function emptyFile(): NotificationFile {
  return { v: 1, focus: false, items: [] };
}

/** Add an item: dedupe by id, newest first, capped. Returns the file. */
export function addNotification(
  file: NotificationFile,
  item: NotificationItem,
): NotificationFile {
  if (file.items.some((n) => n.id === item.id)) return file;
  const items = [item, ...file.items].slice(0, NOTIFICATION_MAX_ITEMS);
  return { ...file, items };
}

/** Mark every unread item in a room read (note 2: the badge clears for
 *  a thread only once that thread is actually opened). */
export function markRoomRead(file: NotificationFile, roomId: string): NotificationFile {
  return {
    ...file,
    items: file.items.map((n) =>
      n.roomId === roomId && !n.read ? { ...n, read: true } : n,
    ),
  };
}

export function markItemRead(file: NotificationFile, id: string): NotificationFile {
  return {
    ...file,
    items: file.items.map((n) => (n.id === id && !n.read ? { ...n, read: true } : n)),
  };
}

export function markAllRead(file: NotificationFile): NotificationFile {
  return { ...file, items: file.items.map((n) => ({ ...n, read: true })) };
}

/** Clear All (note 3): empties the list AND resets the badge. */
export function clearAll(file: NotificationFile): NotificationFile {
  return { ...file, items: [] };
}

/** Per-item dismiss (mockup Center n-x): removes one item; the
 *  badge follows from unreadTotal on the stored file. */
export function removeNotification(file: NotificationFile, id: string): NotificationFile {
  return { ...file, items: file.items.filter((n) => n.id !== id) };
}

export function unreadTotal(file: NotificationFile): number {
  return file.items.reduce((n, item) => n + (item.read ? 0 : 1), 0);
}

export function unreadByApp(file: NotificationFile, appId: string): number {
  return file.items.reduce(
    (n, item) => n + (item.appId === appId && !item.read ? 1 : 0),
    0,
  );
}

/** Newest unread MESSAGE room — the dock opens this thread when the
 *  user taps Messages with unread mail (mockup). "" when none. */
export function newestUnreadMessageRoomId(file: NotificationFile): string {
  const found = file.items.find(
    (n) => n.kind === "message" && !n.read && n.action.type === "open-room",
  );
  return found && found.action.type === "open-room" ? found.action.roomId : "";
}

// --- text ---------------------------------------------------------------

export function truncatePreview(s: string, n: number = BANNER_PREVIEW_CHARS): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1).trimEnd() + "…";
}

/** "@jordan:sevynid.com" -> "Jordan"; a bare name passes through. */
export function senderShortName(sender: string): string {
  const local = sender.startsWith("@") ? sender.slice(1).split(":")[0] : sender;
  if (!local) return sender;
  return local.charAt(0).toUpperCase() + local.slice(1);
}

/** Banner time: "now" under a minute. Center time: "9:41 AM" today,
 *  "Dec 8" earlier. */
export function formatNotifTime(ts: number, now: number = Date.now()): string {
  const diff = now - ts;
  if (diff < 60 * 1000) return "now";
  const d = new Date(ts);
  const today = new Date(now);
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, "0");
  const ampm = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  if (hours === 0) hours = 12;
  if (sameDay) return hours + ":" + minutes + " " + ampm;
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return months[d.getMonth()] + " " + d.getDate();
}

// --- file parse/serialize -------------------------------------------------

export function parseNotificationFile(raw: string): NotificationFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as { v?: unknown; focus?: unknown; items?: unknown };
  if (obj.v !== 1 || !Array.isArray(obj.items)) return null;
  const items: NotificationItem[] = [];
  for (const entry of obj.items as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Partial<NotificationItem>;
    if (
      typeof e.id !== "string" ||
      typeof e.title !== "string" ||
      typeof e.body !== "string" ||
      typeof e.ts !== "number" ||
      typeof e.appId !== "string" ||
      typeof e.action !== "object" ||
      e.action === null
    ) {
      continue;
    }
    items.push({
      id: e.id,
      kind:
        e.kind === "call" ||
        e.kind === "download" ||
        e.kind === "app" ||
        e.kind === "system"
          ? e.kind
          : "message",
      appId: e.appId,
      roomId: typeof e.roomId === "string" ? e.roomId : undefined,
      sender: typeof e.sender === "string" ? e.sender : undefined,
      title: e.title,
      body: e.body,
      ts: e.ts,
      read: e.read === true,
      action: e.action as NotificationAction,
      identifier: typeof e.identifier === "string" ? e.identifier : undefined,
      dataB64: typeof e.dataB64 === "string" ? e.dataB64 : undefined,
    });
  }
  return { v: 1, focus: obj.focus === true, items };
}

export function serializeNotificationFile(file: NotificationFile): string {
  return JSON.stringify(file);
}

// --- IO (overlay only — the single writer) -------------------------------

function execOut(cmdline: string): { code: number; out: string } | null {
  const raw = Sevyn.exec(cmdline);
  const nl = raw.indexOf("\n");
  if (nl < 0) return null;
  const code = parseInt(raw.slice(0, nl), 10);
  if (!Number.isFinite(code)) return null;
  return { code, out: raw.slice(nl + 1) };
}

/** Read the store file; a missing or invalid file is the empty store —
 *  a hand-edited file can never wedge the overlay. */
export function readNotificationFile(): NotificationFile {
  const res = execOut("sevyn files cat " + NOTIFICATION_FILE);
  if (!res || res.code !== 0) return emptyFile();
  return parseNotificationFile(res.out.trim()) ?? emptyFile();
}

/** Write the store file (mkdir first). Best-effort: a failed write
 *  leaves the in-memory store standing until the next render re-reads. */
export function writeNotificationFile(file: NotificationFile): void {
  Sevyn.exec("sevyn files mkdir /data/.sevyn");
  Sevyn.exec(
    "sevyn files write " + NOTIFICATION_FILE + " " + q(serializeNotificationFile(file)),
  );
}

// --- inbox (developer posts) ----------------------------------------------

export function inboxPath(postId: string): string {
  return NOTIFICATION_INBOX_DIR + "/" + postId + ".json";
}

/** Read + parse one inbox post. Null on any failure (missing, invalid,
 *  wrong shape) — a bad post is dropped, never delivered. */
export function readInboxPost(postId: string): DeveloperPost | null {
  if (!/^[A-Za-z0-9_-]+$/.test(postId)) return null;
  const res = execOut("sevyn files cat " + inboxPath(postId));
  if (!res || res.code !== 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.out.trim());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const p = parsed as Partial<DeveloperPost>;
  if (
    typeof p.title !== "string" ||
    typeof p.body !== "string" ||
    typeof p.appId !== "string" ||
    !p.title ||
    !p.body ||
    !p.appId
  ) {
    return null;
  }
  return {
    title: p.title.slice(0, TITLE_MAX_CHARS),
    body: p.body.slice(0, BODY_MAX_CHARS),
    appId: p.appId,
    icon: typeof p.icon === "string" ? p.icon : undefined,
    identifier: typeof p.identifier === "string" ? p.identifier : undefined,
    dataB64: typeof p.dataB64 === "string" ? p.dataB64 : undefined,
    actions: Array.isArray(p.actions)
      ? (p.actions.filter((a) => {
          if (!a || typeof a !== "object") return false;
          if (a.type === "open-app" || a.type === "open-room") return true;
          if (a.type === "open-url") {
            const u = (a as { url?: unknown }).url;
            // Any scheme: `sevyn open` validates the handler at tap
            // time and refuses unregistered schemes honestly.
            return typeof u === "string" && /^[a-z][a-z0-9+.-]*:/i.test(u);
          }
          return false;
        }) as DeveloperAction[])
      : undefined,
  };
}

export function deleteInboxPost(postId: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(postId)) return;
  Sevyn.exec("sevyn files delete " + inboxPath(postId));
}

/** App ids are path segments (sevyn.c enforces the same rule for the
 *  registry) — no slashes, no dots, so a post cannot escape its dir. */
export function isValidAppId(id: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(id) && id.length > 0 && id.length <= 64;
}

/** Does this app's manifest declare the "notifications" permission?
 *  False on any failure (missing manifest, bad JSON, no permission) —
 *  the overlay drops the post and logs, never delivers. This is the
 *  intake-side enforcement: the host API and the CLI check first, and
 *  the overlay re-validates, so a spoofed post from an app without the
 *  permission never reaches the banner. */
export function verifyAppNotificationPermission(appId: string): boolean {
  if (!isValidAppId(appId)) return false;
  const res = execOut("sevyn files cat /var/lib/sevyn/apps/" + appId + "/manifest.json");
  if (!res || res.code !== 0) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.out.trim());
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const perms = (parsed as { permissions?: unknown }).permissions;
  return Array.isArray(perms) && perms.includes("notifications");
}

// --- commsd reads (overlay) -------------------------------------------------

export function readCommsStatus(): { loggedIn: boolean; userId: string | null } | null {
  const res = execOut("sevyn comms status");
  if (!res || res.code !== 0) return null;
  try {
    const data = JSON.parse(res.out.trim()) as {
      loggedIn?: unknown;
      userId?: unknown;
    };
    return {
      loggedIn: data.loggedIn === true,
      userId: typeof data.userId === "string" ? data.userId : null,
    };
  } catch {
    return null;
  }
}

export interface CommsRoom {
  roomId: string;
  name: string;
}

export function readCommsRooms(): CommsRoom[] {
  const res = execOut("sevyn comms rooms");
  if (!res || res.code !== 0) return [];
  try {
    const data = JSON.parse(res.out.trim()) as { rooms?: unknown };
    if (!Array.isArray(data.rooms)) return [];
    const rooms: CommsRoom[] = [];
    for (const r of data.rooms as unknown[]) {
      if (typeof r !== "object" || r === null) continue;
      const room = r as { roomId?: unknown; name?: unknown };
      if (typeof room.roomId === "string") {
        rooms.push({
          roomId: room.roomId,
          name: typeof room.name === "string" ? room.name : room.roomId,
        });
      }
    }
    return rooms;
  } catch {
    return [];
  }
}

// --- S4 app-facing events + badges ---------------------------------------
// The overlay records presented/dismissed/response for app-kind items
// into the per-app event queue (`sevyn notify event`); the app drains
// it for expo-notifications listener delivery. Fire-and-forget: a
// failed exec loses the event, never the notification itself.

export type NotificationEventKind = "presented" | "dismissed" | "response";

export function recordNotificationEvent(
  item: NotificationItem,
  kind: NotificationEventKind,
): void {
  if (item.kind !== "app") return;
  try {
    Sevyn.exec(
      "sevyn notify event --app " +
        q(item.appId) +
        " --kind " +
        kind +
        " --id " +
        q(item.id) +
        " --identifier " +
        q(item.identifier ?? item.id) +
        " --title " +
        q(item.title) +
        " --body " +
        q(item.body) +
        (item.dataB64 ? " --data-b64 " + q(item.dataB64) : ""),
    );
  } catch {
    /* event delivery is best-effort */
  }
}

/** Per-app badge counts (`sevyn notify badges`) for the Dock. */
export function readNotificationBadges(): Record<string, number> {
  const res = execOut("sevyn notify badges");
  if (!res || res.code !== 0) return {};
  try {
    const parsed = JSON.parse(res.out.trim()) as {
      badges?: Record<string, unknown>;
    };
    const out: Record<string, number> = {};
    for (const [app, raw] of Object.entries(parsed.badges ?? {})) {
      const n = typeof raw === "string" ? parseInt(raw, 10) : Number(raw);
      if (Number.isFinite(n) && n > 0) out[app] = n;
    }
    return out;
  } catch {
    return {};
  }
}
