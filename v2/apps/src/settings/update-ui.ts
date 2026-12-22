// SevynOS v2 — Software Update pane logic (pure; Settings.tsx renders).
//
// The daemon (sevyn-updated, PR #519) owns the update state; this
// module only parses its `sevyn update status` line and derives which
// of the mockup's pane states to show. STATUS fields (old fields
// unchanged, new ones appended by #519):
//   version channel active good attempts applying available url
//   phase bytes_done bytes_total percent speed_bps last_movement
//   last_checked restart_pending booted esp_device restart_reason
//   failure=<reason, last, may contain spaces>
// restart_reason is none|awaiting-restart|booted-old-slot: the last
// means a restart already happened and the old slot booted again —
// the pending slot never ran (boot partition not synced), which
// must not look like a plain "restart to finish".
// `available` is unknown|none|<version>; phase is idle|checking|
// downloading|verifying|installing|esp-sync|restart-pending|failed.
// Against a pre-#519 daemon the new fields are simply absent and the
// pane degrades to version/channel/available with a Check button.
//
// The daemon also sends the signed feed's published_at (ISO),
// download_bytes and notes (just before failure=, may contain
// spaces) once a check has seen a feed; the pane shows each only
// when present — never guessed.

export type UpdatePhase =
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "installing"
  | "esp-sync"
  | "restart-pending"
  | "failed";

export interface UpdateStatus {
  /** Running version, "" when unreadable. */
  version: string;
  channel: string;
  /** Slot letters ("A"/"B"), "" when unknown. */
  active: string;
  good: string;
  attempts: number;
  applying: boolean;
  /** "unknown" (never checked) | "none" (up to date) | <version>. */
  available: string;
  phase: UpdatePhase;
  bytesDone: number;
  bytesTotal: number;
  percent: number;
  speedBps: number;
  /** Epoch seconds; 0 = never / unknown. */
  lastMovement: number;
  lastChecked: number;
  restartPending: boolean;
  /** Booted slot letter, "" when unknown. */
  booted: string;
  /** Chosen boot-partition device, "none"/"unknown" when absent. */
  espDevice: string;
  /** none | awaiting-restart | booted-old-slot ("" on old daemons). */
  restartReason: string;
  /** Plain failure detail from the daemon; "" when none. */
  failure: string;
  // Signed-feed metadata ("" / 0 until a check has seen a feed).
  publishedAt: string;
  downloadBytes: number;
  notes: string;
  /** Changelog items from the signed feed (empty on old feeds). */
  changes: string[];
  /** Version the changelog describes ("" when none). */
  changesVersion: string;
}

export const EMPTY_UPDATE_STATUS: UpdateStatus = {
  version: "",
  channel: "unknown",
  active: "",
  good: "",
  attempts: 0,
  applying: false,
  available: "unknown",
  phase: "idle",
  bytesDone: 0,
  bytesTotal: 0,
  percent: 0,
  speedBps: 0,
  lastMovement: 0,
  lastChecked: 0,
  restartPending: false,
  booted: "",
  espDevice: "unknown",
  restartReason: "",
  failure: "",
  publishedAt: "",
  downloadBytes: 0,
  notes: "",
  changes: [],
  changesVersion: "",
};

const PHASES: readonly string[] = [
  "idle",
  "checking",
  "downloading",
  "verifying",
  "installing",
  "esp-sync",
  "restart-pending",
  "failed",
];

function field(out: string, key: string): string | null {
  const m = out.match(new RegExp("(?:^|\\s)" + key + "=([^\\s]+)"));
  return m ? m[1] : null;
}

function numField(out: string, key: string): number {
  const v = field(out, key);
  if (v === null) return 0;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Parse one `sevyn update status` output line. Never throws: a
 *  missing/old daemon yields EMPTY_UPDATE_STATUS-shaped defaults. */
export function parseUpdateStatus(out: string): UpdateStatus {
  // failure= is last and may contain spaces; notes= likewise when a
  // future daemon adds it. Cut both out before the token parse so a
  // reason containing "phase=" cannot spoof a field.
  let failure = "";
  let notes = "";
  let changes: string[] = [];
  let head = out;
  const failAt = out.search(/(?:^|\s)failure=/);
  if (failAt >= 0) {
    head = out.slice(0, failAt);
    failure = out
      .slice(failAt)
      .replace(/^\s*failure=/, "")
      .trim();
    if (failure === "none") failure = "";
  }
  const notesAt = head.search(/(?:^|\s)notes=/);
  if (notesAt >= 0) {
    notes = head
      .slice(notesAt)
      .replace(/^\s*notes=/, "")
      .trim();
    head = head.slice(0, notesAt);
  }
  // changes= rides before notes=; items are unit-separator joined
  // and may contain spaces. changes_version= is a plain token.
  const changesAt = head.search(/(?:^|\s)changes=/);
  if (changesAt >= 0) {
    const raw = head
      .slice(changesAt)
      .replace(/^\s*changes=/, "")
      .trim();
    changes = raw
      .split("\u001f")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .slice(0, 21);
    head = head.slice(0, changesAt);
  }
  const phaseRaw = field(head, "phase") ?? "idle";
  const restartPending =
    field(head, "restart_pending") === "yes" || phaseRaw === "restart-pending";
  return {
    version: field(head, "version") ?? "",
    channel: field(head, "channel") ?? "unknown",
    active: field(head, "active") ?? "",
    good: field(head, "good") ?? "",
    attempts: numField(head, "attempts"),
    applying: field(head, "applying") === "yes",
    available: field(head, "available") ?? "unknown",
    phase: (PHASES.includes(phaseRaw) ? phaseRaw : "idle") as UpdatePhase,
    bytesDone: numField(head, "bytes_done"),
    bytesTotal: numField(head, "bytes_total"),
    percent: Math.min(100, numField(head, "percent")),
    speedBps: numField(head, "speed_bps"),
    lastMovement: numField(head, "last_movement"),
    lastChecked: numField(head, "last_checked"),
    restartPending,
    booted: field(head, "booted") ?? "",
    espDevice: field(head, "esp_device") ?? "unknown",
    restartReason: field(head, "restart_reason") ?? "",
    failure,
    publishedAt: field(head, "published_at") ?? "",
    downloadBytes: numField(head, "download_bytes"),
    notes,
    changes,
    changesVersion: field(head, "changes_version") ?? "",
  };
}

/** The pane states from the mockup (tray notification is overlay). */
export type UpdateView =
  | "up-to-date"
  | "checking"
  | "available"
  | "downloading"
  | "stalled"
  | "verifying"
  | "installing"
  | "restart-needed"
  | "failed"
  | "offline"
  | "fallback";

export interface UpdateLocalState {
  /** A Settings-triggered check is in flight. */
  checking: boolean;
  /** The last Settings-triggered check failed (offline card). */
  checkFailed: boolean;
  /** User tapped Keep Waiting on the stall card at this epoch-sec;
   *  the card re-arms once bytes move again. */
  stallAckedAt: number;
}

/** No bytes for this long while downloading = stalled (mockup: 90 s). */
export const STALL_SECONDS = 90;

export function deriveUpdateView(
  s: UpdateStatus,
  local: UpdateLocalState,
  nowSec: number,
): UpdateView {
  // An in-flight apply wins over restart-pending: superseding a
  // pending slot with a newer nightly is restart_pending=yes AND
  // downloading, and the pane must show progress (with Cancel), not
  // "Restart Now" into the slot being replaced.
  switch (s.phase) {
    case "checking":
      return "checking";
    case "downloading": {
      const stalled =
        s.lastMovement > 0 &&
        nowSec - s.lastMovement >= STALL_SECONDS &&
        s.lastMovement > local.stallAckedAt;
      return stalled ? "stalled" : "downloading";
    }
    case "verifying":
      return "verifying";
    case "installing":
    case "esp-sync":
      return "installing";
    case "failed":
      return "failed";
    default:
      break;
  }
  if (s.applying) return "downloading";
  if (s.restartPending) return "restart-needed";
  if (local.checking) return "checking";
  if (local.checkFailed) return "offline";
  // Fallback: the daemon flipped `active` to a slot that failed to
  // boot twice and the machine came back on `good` (active != good).
  // Say so plainly instead of silently showing the old version.
  if (s.active !== "" && s.good !== "" && s.active !== s.good) return "fallback";
  if (s.available !== "unknown" && s.available !== "none") return "available";
  return "up-to-date";
}

/** Changelog to show for a target version: only when the daemon's
 *  list describes that exact version (never another nightly's). */
export function changesFor(s: UpdateStatus, version: string): string[] {
  if (version === "" || s.changesVersion !== version) return [];
  return s.changes;
}

/** True while the pane should poll `sevyn update status` (1 s). */
export function updateNeedsPoll(s: UpdateStatus, local: UpdateLocalState): boolean {
  return (
    local.checking ||
    s.applying ||
    s.phase === "checking" ||
    s.phase === "downloading" ||
    s.phase === "verifying" ||
    s.phase === "installing" ||
    s.phase === "esp-sync"
  );
}

// --- formatting -----------------------------------------------------------

const MB = 1024 * 1024;

export function formatMB(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  const mb = bytes / MB;
  return (mb >= 100 ? String(Math.round(mb)) : mb.toFixed(1)) + " MB";
}

export function formatSpeed(bps: number): string {
  if (bps <= 0) return "0 MB/s";
  return (bps / MB).toFixed(1) + " MB/s";
}

/** "about 42 sec left" / "about 3 min left"; "" when unknowable. */
export function formatEta(bytesDone: number, bytesTotal: number, bps: number): string {
  if (bps <= 0 || bytesTotal <= 0 || bytesDone >= bytesTotal) return "";
  const secs = Math.round((bytesTotal - bytesDone) / bps);
  if (secs < 5) return "almost done";
  if (secs < 90) return "about " + secs + " sec left";
  const mins = Math.round(secs / 60);
  return "about " + mins + (mins === 1 ? " min" : " mins") + " left";
}

function timeOfDay(d: Date): string {
  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, "0");
  const ampm = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  if (hours === 0) hours = 12;
  return hours + ":" + minutes + " " + ampm;
}

/** "today at 2:21 PM" / "Dec 9 at 9:04 AM"; "" for epoch 0. */
export function formatEpoch(epochSec: number, now: Date = new Date()): string {
  if (epochSec <= 0) return "";
  const d = new Date(epochSec * 1000);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return "today at " + timeOfDay(d);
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
  return months[d.getMonth()] + " " + d.getDate() + " at " + timeOfDay(d);
}

/** Published stamp: epoch seconds or an ISO string; "" when absent/bad. */
export function formatPublished(raw: string, now: Date = new Date()): string {
  if (raw === "") return "";
  if (/^\d+$/.test(raw)) return formatEpoch(Number(raw), now);
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  return formatEpoch(Math.floor(d.getTime() / 1000), now);
}

export function channelLabel(channel: string): string {
  if (channel === "nightly") return "Nightly";
  if (channel === "stable") return "Stable";
  return channel;
}

/** Detail line for the restart-needed card: why it is pending,
 *  boot attempts, slots, and the boot partition when known. The
 *  booted-old-slot case names the stuck state plainly instead of
 *  repeating "restart to finish" after a restart already failed
 *  to boot the update. */
export function restartPendingDetail(s: UpdateStatus): string {
  const parts: string[] = [];
  if (s.restartReason === "booted-old-slot") {
    parts.push(
      "This machine already restarted and came back on the previous version" +
        (s.version !== "" ? " (" + s.version + ")" : "") +
        " — the update never started. Repairing the boot partition, then restarting, is the way out.",
    );
  }
  const facts: string[] = [];
  facts.push("Boot attempts: " + s.attempts);
  if (s.booted !== "" && s.booted !== "?") facts.push("running slot " + s.booted);
  if (s.active !== "") facts.push("update slot " + s.active);
  if (s.good !== "") facts.push("fallback slot " + s.good);
  if (s.espDevice !== "" && s.espDevice !== "unknown") {
    facts.push(
      s.espDevice === "none"
        ? "boot partition: not found"
        : "boot partition: " + s.espDevice,
    );
  }
  parts.push(facts.join(" · "));
  if (s.failure !== "") parts.push("Detail: " + s.failure);
  return parts.join(" ");
}

/** Plain-language failure headline; the daemon's reason stays as the
 *  detail line under it. Nothing was installed on any failure path —
 *  the running slot is untouched until the flip. */
export function plainFailure(reason: string): string {
  const r = reason.toLowerCase();
  if (r.includes("sha256") || r.includes("fingerprint") || r.includes("mismatch")) {
    return "The download didn't match its fingerprint, so nothing was installed. Your system is unchanged.";
  }
  if (r.includes("signature") || r.includes("signing") || r.includes("untrusted")) {
    return "The update couldn't be verified as genuine, so nothing was installed. Your system is unchanged.";
  }
  if (r.includes("no esp found") || r.includes("boot partition")) {
    return "SevynOS couldn't find its boot partition, so the update was not installed — it could never have started. Your system is unchanged; the detail is in /data/update-esp.log.";
  }
  if (
    r.includes("no space") ||
    r.includes("esp") ||
    r.includes("disk full") ||
    r.includes("enospc")
  ) {
    return "There wasn't enough free space to install the update. Your system is unchanged.";
  }
  if (r.includes("no-data-disk") || r.includes("no data disk")) {
    return "SevynOS couldn't find its data disk, so the update can't be installed right now.";
  }
  if (
    r.includes("resolve") ||
    r.includes("connect") ||
    r.includes("timed out") ||
    r.includes("timeout") ||
    r.includes("download") ||
    r.includes("truncated") ||
    r.includes("network") ||
    r.includes("http")
  ) {
    return "The download didn't finish — the connection may have dropped. Your system is unchanged.";
  }
  if (r.includes("cancel")) {
    return "The update was cancelled. Your system is unchanged.";
  }
  return "The update couldn't finish. Your system is unchanged.";
}
