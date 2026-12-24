// SevynOS Messages — pure logic (1.3.0 attachments + voice).
//
// Everything here is deterministic and side-effect free so it can
// be unit-tested without the Fabric host
// (v2/apps/test/messages-lib-test.mjs). Messages.tsx owns the CLI
// reads and the rendering; this module owns the shapes and the
// derivations: room ordering/filtering, the flattened thread rows
// the virtualized FlatList renders, time/day labels, the honest
// decryption body, and the composer/scroll arithmetic.
//
// Honesty rules carried over from the Fabric port: no fabricated
// typing indicators, reactions, or read receipts — the backend
// (`sevyn comms`) has no verbs for them, so nothing here invents
// them. Own messages read "Sent", never "Read".

export type Room = {
  roomId: string;
  name: string;
  encrypted: boolean;
  members: string[];
  lastMessage: { sender: string; body: string; ts: number } | null;
  // Unread count when the backend reports one (commsd does not
  // yet — the badge renders only when the field is present).
  unreadCount?: number;
};

export type Msg = {
  eventId: string;
  sender: string;
  type: string;
  encrypted: boolean;
  decrypted: boolean;
  body: string | null;
  ts: number;
  // Phase 2 Step 1 fields (commsd PR #477): present on a current
  // daemon, absent on an older one — the bubble treats absence as
  // "unknown", i.e. the old behaviour, never as a failure.
  decryptionFailureReason?: string | null;
  isBeingDecrypted?: boolean;
  session_id?: string | null;
  sender_key?: string | null;
  // 1.3.0 media fields (commsd attachments): msgtype is the
  // Matrix msgtype ("m.text", "m.image", "m.video", "m.audio",
  // "m.file"); for media the body is the filename. url/file are
  // the Matrix media reference (mxc url / encrypted file object)
  // — the UI never fetches them directly, it asks the daemon via
  // `sevyn comms download`. Absent on a pre-1.3.0 daemon, which
  // the bubble treats as plain text (the old behaviour).
  msgtype?: string | null;
  url?: string | null;
  file?: object | null;
  info?: { mimetype?: string; size?: number; duration?: number } | null;
  voice?: boolean;
  durationMs?: number | null;
};

/** A message time as HH:MM today, M/D HH:MM before that — manual
 * padding, no locale calls (the host is Hermes). */
export function formatMessageTime(ts: number, now: Date = new Date()): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number): string => (n < 10 ? "0" + n : "" + n);
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return hm;
  return d.getMonth() + 1 + "/" + d.getDate() + " " + hm;
}

/** A day separator label: "Today", "Yesterday", else M/D. */
export function dayLabel(ts: number, now: Date = new Date()): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const startOf = (x: Date): Date => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const dayMs = 24 * 60 * 60 * 1000;
  const diff = Math.round((startOf(now).getTime() - startOf(d).getTime()) / dayMs);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.getMonth() + 1 + "/" + d.getDate();
}

/** A sender id as the short handle shown on a bubble — the local
 * part of a Sevyn ID ("@bob:sevynid.com" → "bob"). The full id
 * stays the identity; this is display only. */
export function shortSender(sender: string): string {
  if (sender.startsWith("@")) {
    const bare = sender.slice(1);
    const colon = bare.indexOf(":");
    return colon >= 0 ? bare.slice(0, colon) : bare;
  }
  return sender;
}

// Avatar fills: the mockup's avatars are 140° gradients; the host
// painter has no gradient fill, so the port uses each gradient's
// FIRST stop as a solid fill — same hue family, deterministic per
// room (a simple hash of the room id, so a room keeps its colour
// across mounts).
const AVATAR_GRADIENT_STARTS = ["#7a7ae0", "#f08a6b", "#3db8a6", "#e06ba8", "#5aa9e6"];
export function avatarColorFor(roomId: string): string {
  let h = 0;
  for (let i = 0; i < roomId.length; i++) h = (h * 31 + roomId.charCodeAt(i)) >>> 0;
  return AVATAR_GRADIENT_STARTS[h % AVATAR_GRADIENT_STARTS.length];
}

/** The honest bubble body (D2). A decrypted message shows its
 * body. An encrypted message with no body yet is either still
 * decrypting (the daemon says so) or permanently failed (the
 * daemon names a failure reason — say so plainly, never perpetual
 * "still decrypting…"). When the daemon predates the failure
 * fields, both are absent: fall back to the old string. A
 * decrypted event with no displayable text (a reaction, a
 * membership event, …) renders empty — the meta line still shows. */
export function decryptionBody(m: Msg): string {
  if (m.body !== null) return m.body;
  if (!m.encrypted) return "";
  if (m.isBeingDecrypted === true) return "Encrypted — still decrypting…";
  if (typeof m.decryptionFailureReason === "string" && m.decryptionFailureReason) {
    return "Couldn't decrypt — key unavailable";
  }
  if (m.isBeingDecrypted === false) return "";
  return "Encrypted — still decrypting…";
}

/** Conversation order: newest activity first; rooms with no
 * messages sink below active ones; name breaks ties so the order
 * is stable across refreshes. Returns a copy — never mutates the
 * caller's array (the FlatList data identity matters). */
export function sortRooms(rooms: Room[]): Room[] {
  return rooms.slice().sort((a, b) => {
    const at = a.lastMessage ? a.lastMessage.ts : 0;
    const bt = b.lastMessage ? b.lastMessage.ts : 0;
    if (bt !== at) return bt - at;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

/** Search filter over room name + last-message preview, then the
 * canonical newest-first order. */
export function filterRooms(rooms: Room[], query: string): Room[] {
  const needle = query.trim().toLowerCase();
  const matched = needle
    ? rooms.filter(
        (r) =>
          r.name.toLowerCase().includes(needle) ||
          (r.lastMessage ? r.lastMessage.body.toLowerCase().includes(needle) : false),
      )
    : rooms;
  return sortRooms(matched);
}

/** Total unread across rooms that report a count (0 when the
 * backend reports none — never invented). */
export function totalUnread(rooms: Room[]): number {
  let total = 0;
  for (const r of rooms) {
    if (typeof r.unreadCount === "number" && r.unreadCount > 0) total += r.unreadCount;
  }
  return total;
}

/** Badge text for an unread count: exact to 99, then "99+". */
export function unreadLabel(count: number): string {
  if (count <= 0) return "";
  return count > 99 ? "99+" : "" + count;
}

/** One flattened row of the thread FlatList. Day separators and
 * sender labels are their own rows so the list virtualizes over
 * every visual element, and bubbles carry their cluster position
 * so grouped corner radii + the once-per-cluster meta line render
 * without re-deriving neighbours in the row component. */
export type ThreadRow =
  | { kind: "day"; key: string; label: string }
  | { kind: "sender"; key: string; label: string }
  | {
      kind: "bubble";
      key: string;
      msg: Msg;
      mine: boolean;
      firstInCluster: boolean;
      lastInCluster: boolean;
      meta: string;
    };

/** Messages from the same sender closer than this group into one
 * cluster (sender name + meta once); a longer pause starts a new
 * cluster so its time is visible. */
export const CLUSTER_GAP_MS = 10 * 60 * 1000;

/** Flatten a thread into virtualized rows: day separator, then
 * per cluster an optional sender label (theirs only — own bubbles
 * need no name) and its bubbles. Meta ("HH:MM · Sent ·
 * Encrypted") rides the last bubble of each cluster only. */
export function buildThreadRows(
  messages: Msg[],
  myUserId: string | null,
  now: Date = new Date(),
): ThreadRow[] {
  const rows: ThreadRow[] = [];
  let currentDay = "";
  // The open cluster, so the previous bubble's lastInCluster can
  // be settled when the cluster closes. Bubble rows are created
  // with lastInCluster=true and flipped to false (meta cleared)
  // when another bubble joins the same cluster.
  let open: { sender: string; mine: boolean; lastTs: number; rowIndex: number } | null =
    null;
  for (const m of messages) {
    const label = dayLabel(m.ts, now);
    if (label !== currentDay) {
      currentDay = label;
      open = null;
      rows.push({ kind: "day", key: "day-" + label + "-" + m.eventId, label });
    }
    const mine = myUserId !== null && m.sender === myUserId;
    const joins =
      open !== null &&
      open.sender === m.sender &&
      open.mine === mine &&
      m.ts - open.lastTs <= CLUSTER_GAP_MS &&
      m.ts >= open.lastTs;
    if (!joins) {
      if (!mine) {
        rows.push({
          kind: "sender",
          key: "sender-" + m.eventId,
          label: shortSender(m.sender),
        });
      }
      open = { sender: m.sender, mine, lastTs: m.ts, rowIndex: -1 };
    } else if (open) {
      const prev = rows[open.rowIndex];
      if (prev && prev.kind === "bubble") {
        rows[open.rowIndex] = { ...prev, lastInCluster: false, meta: "" };
      }
      open.lastTs = m.ts;
    }
    const meta =
      formatMessageTime(m.ts, now) +
      (mine ? " · Sent" : "") +
      (m.encrypted ? " · Encrypted" : "");
    rows.push({
      kind: "bubble",
      key: m.eventId,
      msg: m,
      mine,
      firstInCluster: !joins,
      lastInCluster: true,
      meta,
    });
    if (open) open.rowIndex = rows.length - 1;
  }
  return rows;
}

/** Is the thread viewport at (or near) the newest message? Drives
 * the scroll-to-bottom pill and the pin-to-newest behaviour. */
export function isNearBottom(
  offsetY: number,
  contentHeight: number,
  layoutHeight: number,
  threshold: number = 120,
): boolean {
  if (contentHeight <= 0 || layoutHeight <= 0) return true;
  return contentHeight - (offsetY + layoutHeight) <= threshold;
}

/** Composer line count from the draft (explicit newlines; the
 * input wraps long lines itself), capped so the composer never
 * eats the thread. */
export const COMPOSER_MAX_LINES = 5;
export function composerLines(draft: string): number {
  let lines = 1;
  for (let i = 0; i < draft.length; i++) {
    if (draft.charCodeAt(i) === 10) lines++;
  }
  return Math.min(lines, COMPOSER_MAX_LINES);
}

/** Composer input height for a draft: 36px for one line, +20px
 * per extra line up to the cap. */
export function composerHeight(draft: string): number {
  return 36 + (composerLines(draft) - 1) * 20;
}

/** Send is enabled only with real text — whitespace alone never
 * sends (the parent trims the same way). */
export function canSend(draft: string): boolean {
  return draft.trim().length > 0;
}

/** Pin-to-newest decision (1.3.1, like Tokrah chat): the thread
 * list is LegendList declaring maintainVisibleContentPosition +
 * alignItemsAtEnd (list-scroll initial pin + content-size follow,
 * host MVCP near-bottom anchoring), and the app also scrolls to
 * the end explicitly:
 *   - "open": a room was opened — always pin + scroll to newest.
 *   - "growth" / "contentSize" / "layout": new rows, taller
 *     content (an image preview landing), or a viewport resize —
 *     scroll only while pinned, so reading history is never
 *     yanked away.
 *   - "scroll": the reader scrolled — pin state follows whether
 *     they are near the bottom (scrolling up unpins, scrolling
 *     back down re-pins); a scroll never triggers a scroll.
 *     A not-near-bottom event whose offset did not move UP is not
 *     a reader scroll-up — it is a programmatic pin landing short
 *     while cells measure, or content growing under a pinned
 *     viewport — so it must not unpin (that race killed the
 *     1.3.0 explicit-only pin: the first scrollToEnd landed short,
 *     its onScroll unpinned, and growth/content-size follow then
 *     never fired again). */
export type PinTrigger = "open" | "growth" | "contentSize" | "layout" | "scroll";
export function pinDecision(
  pinned: boolean,
  trigger: PinTrigger,
  nearBottom?: boolean,
  movedUp?: boolean,
): { pinned: boolean; scrollToEnd: boolean } {
  if (trigger === "open") return { pinned: true, scrollToEnd: true };
  if (trigger === "scroll") {
    if (nearBottom === undefined) return { pinned, scrollToEnd: false };
    if (nearBottom) return { pinned: true, scrollToEnd: false };
    return { pinned: movedUp ? false : pinned, scrollToEnd: false };
  }
  return { pinned, scrollToEnd: pinned };
}

/** The media kind of a message, or null for plain text (and for
 * a pre-1.3.0 daemon that reports no msgtype). Voice notes are
 * m.audio with the voice flag — their own kind, because the
 * bubble is a player, not a file row. */
export type AttachmentKind = "image" | "video" | "audio" | "file" | "voice";
export function attachmentKind(m: Msg): AttachmentKind | null {
  switch (m.msgtype) {
    case "m.image":
      return "image";
    case "m.video":
      return "video";
    case "m.audio":
      return m.voice === true ? "voice" : "audio";
    case "m.file":
      return "file";
    default:
      return null;
  }
}

export function isAttachment(m: Msg): boolean {
  return attachmentKind(m) !== null;
}

export function isVoice(m: Msg): boolean {
  return attachmentKind(m) === "voice";
}

/** The kind fallback for opening a downloaded attachment
 * (1.3.2), used when the file-associations table has no entry
 * for the cache path's extension — a cache file whose extension
 * is missing or ".bin" (the daemon preserves the sender's
 * extension when it can, but a body with no extension and an
 * unknown mime lands extensionless): video opens in Video,
 * image in Photos, audio/voice in Music. A plain file returns
 * null — the bubble says no app can open it and shows the saved
 * path, never guesses. Messages.tsx composes this with
 * appForPath (extension first, the Files resolution). */
export function attachmentKindFallbackApp(kind: AttachmentKind | null): string | null {
  switch (kind) {
    case "video":
      return "video";
    case "image":
      return "photos";
    case "audio":
    case "voice":
      return "music";
    default:
      return null;
  }
}

/** A media message's duration in ms: the daemon's durationMs
 * first, then Matrix info.duration (also ms). Null when neither
 * is reported — the bubble then shows no invented length. */
export function messageDurationMs(m: Msg): number | null {
  if (typeof m.durationMs === "number" && m.durationMs >= 0) return m.durationMs;
  if (m.info && typeof m.info.duration === "number" && m.info.duration >= 0) {
    return m.info.duration;
  }
  return null;
}

/** A byte count as B / KB / MB / GB (1024-based, one decimal,
 * trailing ".0" trimmed). Unknown/invalid sizes render empty —
 * never a fabricated "0 B" for a file whose size is unreported. */
export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return Math.round(bytes) + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const text =
    value >= 100 ? "" + Math.round(value) : value.toFixed(1).replace(/\.0$/, "");
  return text + " " + units[unit];
}

/** A duration in ms as m:ss (h:mm:ss past an hour) — voice-note
 * labels and the recording timer. Rounds to the nearest second;
 * invalid input reads 0:00 rather than NaN. */
export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "0:00";
  const totalSec = Math.round(ms / 1000);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60) % 60;
  const hr = Math.floor(totalSec / 3600);
  const pad = (n: number): string => (n < 10 ? "0" + n : "" + n);
  if (hr > 0) return hr + ":" + pad(min) + ":" + pad(sec);
  return min + ":" + pad(sec);
}

/** Voice notes cap at five minutes; recording auto-stops there. */
export const VOICE_MAX_MS = 5 * 60 * 1000;

/** Decorative waveform bar heights for a voice bubble, derived
 * deterministically from the event id so a note keeps its shape
 * across mounts. These are decoration, not an analysis of the
 * audio — the daemon reports no peaks, and none are invented as
 * if measured. Heights are px in [4, 20]. */
export function waveformBars(eventId: string, count: number = 24): number[] {
  let h = 2166136261;
  for (let i = 0; i < eventId.length; i++) {
    h ^= eventId.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const bars: number[] = [];
  for (let i = 0; i < count; i++) {
    // xorshift32 step per bar.
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    h = h >>> 0;
    bars.push(4 + (h % 17));
  }
  return bars;
}

/** One entry from `sevyn files list <path>`, which prints lines
 * "<type> <name>" with type d (dir) / f (file) / l (link). */
export type FileEntry = { type: "d" | "f" | "l"; name: string };

/** Parse `sevyn files list` output for the attach browser:
 * malformed lines and dotfiles are skipped (the Files app hides
 * dotfiles too, incl. its clipboard state file), directories
 * sort first, then names alphabetically — a stable order for a
 * picker regardless of directory order on disk. */
export function parseFilesList(out: string): FileEntry[] {
  const entries: FileEntry[] = [];
  for (const line of out.split("\n")) {
    if (line.length < 3 || line[1] !== " ") continue;
    const type = line[0];
    if (type !== "d" && type !== "f" && type !== "l") continue;
    const name = line.slice(2);
    if (!name || name.startsWith(".")) continue;
    entries.push({ type, name });
  }
  entries.sort((a, b) => {
    const ad = a.type === "d" ? 0 : 1;
    const bd = b.type === "d" ? 0 : 1;
    if (ad !== bd) return ad - bd;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return entries;
}

/** Join a directory path and an entry name (no double slash at
 * the root, no trailing slash kept). */
export function joinPath(dir: string, name: string): string {
  if (dir === "/" || dir === "") return "/" + name;
  return (dir.endsWith("/") ? dir.slice(0, -1) : dir) + "/" + name;
}

/** The parent of a path, for the attach browser's ".." row.
 * "/data" -> "/", "/" stays "/". */
export function parentPath(path: string): string {
  const trimmed = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  const slash = trimmed.lastIndexOf("/");
  if (slash <= 0) return "/";
  return trimmed.slice(0, slash);
}

/** The emoji picker's categories (~120 common emoji). Hardcoded
 * strings — the picker inserts by appending to the draft (the
 * host TextInput exposes no cursor position, so append is the
 * honest insertion point). */
export type EmojiCategory = { name: string; emojis: string[] };
export const EMOJI_CATEGORIES: EmojiCategory[] = [
  {
    name: "Smileys",
    emojis: [
      "😀",
      "😁",
      "😂",
      "🤣",
      "😊",
      "😍",
      "😘",
      "😎",
      "🤩",
      "😜",
      "🤔",
      "😐",
      "😴",
      "🥱",
      "😢",
      "😭",
      "😱",
      "😡",
      "🥳",
      "🤯",
      "😇",
      "🙃",
      "😉",
      "😋",
      "🤗",
      "🫡",
      "🤨",
      "😬",
      "🥺",
      "😤",
    ],
  },
  {
    name: "Gestures",
    emojis: [
      "👍",
      "👎",
      "👏",
      "🙏",
      "💪",
      "✌️",
      "🤞",
      "👌",
      "🤙",
      "👋",
      "🖐️",
      "✋",
      "🤚",
      "🫶",
      "🤝",
      "👊",
      "✊",
      "☝️",
      "👆",
      "👇",
    ],
  },
  {
    name: "Hearts",
    emojis: [
      "❤️",
      "🧡",
      "💛",
      "💚",
      "💙",
      "💜",
      "🖤",
      "🤍",
      "💔",
      "💕",
      "💖",
      "💗",
      "💓",
      "💞",
      "💯",
      "🔥",
      "✨",
      "⭐",
      "🎉",
      "🎊",
    ],
  },
  {
    name: "Animals",
    emojis: [
      "🐶",
      "🐱",
      "🐭",
      "🐹",
      "🐰",
      "🦊",
      "🐻",
      "🐼",
      "🐨",
      "🐯",
      "🦁",
      "🐮",
      "🐷",
      "🐸",
      "🐵",
      "🐔",
      "🐧",
      "🦉",
      "🦋",
      "🐢",
    ],
  },
  {
    name: "Food",
    emojis: [
      "🍎",
      "🍐",
      "🍊",
      "🍋",
      "🍉",
      "🍇",
      "🍓",
      "🍒",
      "🍑",
      "🥭",
      "🍍",
      "🥥",
      "🍕",
      "🍔",
      "🍟",
      "🌮",
      "🍣",
      "🍦",
      "🍩",
      "☕",
    ],
  },
  {
    name: "Objects",
    emojis: [
      "⚽",
      "🏀",
      "🏈",
      "🎾",
      "🎸",
      "🎮",
      "📱",
      "💻",
      "📷",
      "🚗",
      "✈️",
      "🏠",
      "💡",
      "💰",
      "🎁",
      "📚",
      "✏️",
      "🔑",
      "⏰",
      "🌈",
    ],
  },
];
