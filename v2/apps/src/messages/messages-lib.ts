// SevynOS Messages — pure logic (1.2.0 modernization).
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
