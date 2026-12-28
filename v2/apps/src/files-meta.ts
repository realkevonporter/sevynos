// SevynOS v2 — Files metadata helpers (Files update, 2026-12-27).
//
// Pure helpers behind the listing's size/date columns, sorting,
// info-drawer preview, New Folder naming, and partial-paste
// bookkeeping. Kept out of Files.tsx so files-units-test can drive
// them without the renderer. Metadata itself comes from the
// existing `sevyn files stat <path>...` verb (size TAB mtime TAB
// type TAB path per line); Files batches it under the host exec
// tokenizer's 64-token cap.

export interface FileMeta {
  size: number;
  /** Modification time, epoch seconds (0 when unknown). */
  mtime: number;
}

export interface MetaEntry {
  type: string;
  name: string;
  size?: number | undefined;
  mtime?: number | undefined;
}

/**
 * Double-quote one CLI argument for the host exec tokenizer (it
 * strips the quotes and unescapes \" / \\), so paths and names with
 * spaces, quotes, or backslashes survive as one token. Every Files
 * operation that takes a user path goes through this.
 */
export function quoteCliArg(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/**
 * Parse `sevyn files stat` output into a path -> metadata map.
 * Malformed lines and missing paths (size -1) are skipped, never
 * thrown: a file that vanished between list and stat simply has
 * no metadata row. The path is the last field and may itself
 * contain tabs, so only the first three tabs split.
 */
export function parseFilesStatOutput(out: string): Record<string, FileMeta> {
  const meta: Record<string, FileMeta> = {};
  for (const line of out.split("\n")) {
    if (!line) continue;
    const t1 = line.indexOf("\t");
    const t2 = t1 < 0 ? -1 : line.indexOf("\t", t1 + 1);
    const t3 = t2 < 0 ? -1 : line.indexOf("\t", t2 + 1);
    if (t1 < 0 || t2 < 0 || t3 < 0) continue;
    const size = Number(line.slice(0, t1));
    const mtime = Number(line.slice(t1 + 1, t2));
    const path = line.slice(t3 + 1);
    if (!path || !Number.isFinite(size) || size < 0) continue;
    meta[path] = { size, mtime: Number.isFinite(mtime) ? mtime : 0 };
  }
  return meta;
}

export type FilesSortKey = "name" | "size" | "date";
export interface FilesSort {
  key: FilesSortKey;
  /** 1 ascending, -1 descending. */
  dir: 1 | -1;
}

export const DEFAULT_FILES_SORT: FilesSort = { key: "name", dir: 1 };

/** The toolbar Sort button's cycle: name, size, date, each both ways. */
const SORT_CYCLE: FilesSort[] = [
  { key: "name", dir: 1 },
  { key: "name", dir: -1 },
  { key: "size", dir: -1 },
  { key: "size", dir: 1 },
  { key: "date", dir: -1 },
  { key: "date", dir: 1 },
];

export function nextFilesSort(sort: FilesSort): FilesSort {
  const i = SORT_CYCLE.findIndex((s) => s.key === sort.key && s.dir === sort.dir);
  return SORT_CYCLE[(i + 1) % SORT_CYCLE.length] as FilesSort;
}

export function filesSortLabel(sort: FilesSort): string {
  const key = sort.key === "name" ? "Name" : sort.key === "size" ? "Size" : "Date";
  return key + (sort.dir === 1 ? " ↑" : " ↓");
}

/**
 * Sort a listing for display. Folders stay grouped first under
 * every sort (the file-manager convention, and it keeps ".." +
 * folders at the top where navigation expects them); within each
 * group the chosen key orders, with name as the tiebreak so the
 * order is total and stable. Unknown size/date sorts as 0.
 */
export function sortFileEntries<T extends MetaEntry>(
  entries: readonly T[],
  sort: FilesSort,
): T[] {
  const byName = (a: T, b: T): number =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return [...entries].sort((a, b) => {
    const aDir = a.type === "d";
    const bDir = b.type === "d";
    if (aDir !== bDir) return aDir ? -1 : 1;
    let cmp = 0;
    if (sort.key === "size") cmp = (a.size ?? 0) - (b.size ?? 0);
    else if (sort.key === "date") cmp = (a.mtime ?? 0) - (b.mtime ?? 0);
    else cmp = byName(a, b);
    if (cmp === 0) cmp = byName(a, b);
    return cmp * sort.dir;
  });
}

function pad2(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

/** "2026-12-27 21:41" in local time; empty for an unknown mtime. */
export function formatModified(mtimeSeconds: number | undefined): string {
  if (!mtimeSeconds || mtimeSeconds <= 0) return "";
  const d = new Date(mtimeSeconds * 1000);
  if (Number.isNaN(d.getTime())) return "";
  return (
    d.getFullYear() +
    "-" +
    pad2(d.getMonth() + 1) +
    "-" +
    pad2(d.getDate()) +
    " " +
    pad2(d.getHours()) +
    ":" +
    pad2(d.getMinutes())
  );
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);
const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "log",
  "csv",
  "json",
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "c",
  "h",
  "cc",
  "cpp",
  "rs",
  "sh",
  "toml",
  "yaml",
  "yml",
  "xml",
  "html",
  "css",
]);

/** What the info drawer can preview inline for this name, if anything. */
export function previewKindForName(name: string): "image" | "text" | null {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (TEXT_EXTENSIONS.has(ext)) return "text";
  return null;
}

/**
 * The first free New Folder name: "untitled folder", then
 * "untitled folder 2", … (the Trash collision convention).
 */
export function freeFolderName(existing: ReadonlySet<string>): string {
  if (!existing.has("untitled folder")) return "untitled folder";
  for (let i = 2; i < 1000; i++) {
    const name = "untitled folder " + i;
    if (!existing.has(name)) return name;
  }
  return "untitled folder 1000";
}

/**
 * The clipboard entries still owed after a paste stopped partway:
 * everything past the first `done` entries. Retrying a partial
 * paste must draw on this remainder only — re-pasting the whole
 * list duplicates the items that already landed.
 */
export function remainingAfterPartial<T>(items: readonly T[], done: number): T[] {
  return items.slice(Math.max(0, Math.min(done, items.length)));
}
