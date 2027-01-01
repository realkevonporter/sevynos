// SevynOS v2 — persisted icon orders (gap build unit 17,
// audit #20).
//
// The dock order and the desktop icon order persist as JSON files
// under /data/.sevyn/ (NOT in /data/Desktop — `sevyn files list`
// does not filter dotfiles, so a file there would render as a
// desktop icon). They cannot live in the settings store: `sevyn
// settings get/set` only knows wallpaperStyle/wallpaperColor (the
// key allowlist in v2/update/sevyn.c), and that file is out of this
// unit's scope.
//
// The files carry a JSON array of ids (dock) or names (desktop).
// A missing or invalid file is the default order — a hand-edited
// file can never wedge the shell. Writes mkdir the directory first
// (`sevyn files write` is a plain fopen — it does not create parent
// dirs); the mkdir tolerates EEXIST.
import { applyOrder, moveItem } from "../../rn/renderer/icon-drag";

export { applyOrder, moveItem };

export const ORDER_DIR = "/data/.sevyn";
export const DOCK_ORDER_PATH = ORDER_DIR + "/dock-order.json";
// Dock pins (dock-pins.ts): same JSON-array-of-ids shape, same
// read/write helpers. Absent file = default pins; a written
// file (even "[]") is the user's truth.
export const DOCK_PINS_PATH = ORDER_DIR + "/dock-pins.json";
export const DESKTOP_ORDER_PATH = ORDER_DIR + "/desktop-order.json";

// Double-quote one CLI argument (the host's tokenizer strips the
// quotes and unescapes \" / \\, so names with spaces pass through
// intact — same helper as the Settings app and DesktopIcons).
export function q(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/** Read an order file: the stored ids, or null when the file is
 *  missing, unreadable, or not a JSON array of strings. */
export function readOrder(path: string): string[] | null {
  const raw = Sevyn.exec("sevyn files cat " + path);
  const nl = raw.indexOf("\n");
  if (nl < 0) return null;
  if (parseInt(raw.slice(0, nl), 10) !== 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw.slice(nl + 1).trim());
    if (!Array.isArray(parsed)) return null;
    if (!parsed.every((entry) => typeof entry === "string")) return null;
    return parsed as string[];
  } catch {
    return null;
  }
}

/** Write an order file (mkdir first — `files write` does not
 *  create parent dirs). Best-effort: a failed write leaves the
 *  in-memory order standing until the next render re-reads. */
export function writeOrder(path: string, order: readonly string[]): void {
  Sevyn.exec("sevyn files mkdir " + ORDER_DIR);
  Sevyn.exec("sevyn files write " + path + " " + q(JSON.stringify(order)));
}
