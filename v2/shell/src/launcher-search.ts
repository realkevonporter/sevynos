// SevynOS v2 — P3 Launcher search engine.
//
// Pure search over the whole system (apps, settings, actions) plus an
// async file walk. searchSync is synchronous (no I/O); searchFiles
// walks the file system through the injected execAsync (Sevyn.execAsync
// in prod, a stub in tests), so the engine never touches the host and
// never calls the real Sevyn object.
//
// Matching is a case-insensitive substring on a normalized form
// (lowercased, spaces + hyphens stripped), so "wifi" finds "Wi-Fi"
// and "shutdown" finds "Shut Down" — a launcher must not make the
// user type the punctuation. Keywords extend a target beyond its
// title (e.g. Appearance answers "wallpaper" and "dark").
//
// The settings index is the REAL section headings from
// v2/apps/src/Settings.tsx (in file order) — nothing invented.
// Wallpaper is NOT a section: it is a control inside Appearance, so
// "wallpaper" is a keyword on Appearance. The actions index is the
// system menu verbatim (v2/shell/src/system-menu.ts SYSTEM_MENU_ITEMS),
// so Shell.tsx dispatches a search action through the same switch
// as the menu pick.

export type SearchKind = "app" | "file" | "setting" | "action";

export interface SearchResult {
  kind: SearchKind;
  // App id | absolute file path | setting id | action id.
  id: string;
  // App name | file name | setting name | action label.
  title: string;
  // "App" | parent dir | "Settings" | "System action".
  subtitle: string;
  // App id (for iconPath) | "file" | "folder" | "setting" | "action".
  icon: string;
}

export interface SearchGroups {
  apps: SearchResult[];
  files: SearchResult[];
  settings: SearchResult[];
  actions: SearchResult[];
}

export const MAX_APP_RESULTS = 5;
export const MAX_SETTING_RESULTS = 4;
export const MAX_FILE_RESULTS = 8;
export const MAX_ACTION_RESULTS = 4;

// Lowercased, spaces + hyphens stripped — the match form for both
// the query and the target, so punctuation never blocks a match.
function norm(s: string): string {
  return s.toLowerCase().replace(/[\s-]+/g, "");
}

function matches(title: string, keywords: string[], q: string): boolean {
  const nq = norm(q);
  if (nq === "") return false;
  if (norm(title).includes(nq)) return true;
  return keywords.some((k) => norm(k).includes(nq) || nq.includes(norm(k)));
}

// The real Settings sections, in file order (Settings.tsx headings):
// Wi-Fi (L1359), Update channel (L1458), Date & Time (L1482),
// Sevyn Code (L1587), AI assistant (L1605), AI relay (L1846),
// Relay agent (L2087), AI activity (L2431), Power (L2465),
// Appearance (L2531), Displays (L2612). Ids are lowercase hyphen
// slugs; every target carries at least one keyword.
export const SETTING_TARGETS: Array<{
  id: string;
  title: string;
  keywords: string[];
}> = [
  { id: "wi-fi", title: "Wi-Fi", keywords: ["network", "wireless"] },
  {
    id: "update-channel",
    title: "Update channel",
    keywords: ["update", "channel", "release"],
  },
  { id: "date-time", title: "Date & Time", keywords: ["clock", "timezone", "time"] },
  { id: "sevyn-code", title: "Sevyn Code", keywords: ["code", "ide", "developer"] },
  { id: "ai-assistant", title: "AI assistant", keywords: ["ai", "assistant", "chat"] },
  { id: "ai-relay", title: "AI relay", keywords: ["ai", "relay", "remote"] },
  { id: "relay-agent", title: "Relay agent", keywords: ["relay", "agent"] },
  {
    id: "ai-activity",
    title: "AI activity",
    keywords: ["ai", "activity", "audit", "history"],
  },
  { id: "power", title: "Power", keywords: ["battery", "sleep", "shutdown"] },
  {
    id: "appearance",
    title: "Appearance",
    keywords: ["theme", "mode", "wallpaper", "accent", "dark", "light"],
  },
  {
    id: "displays",
    title: "Displays",
    keywords: ["screen", "monitor", "hdmi", "resolution"],
  },
];

// The system menu verbatim (SYSTEM_MENU_ITEMS) — the ids are the
// menu ids, so Shell.tsx dispatches a search action through the
// same switch as the menu pick.
export const ACTION_TARGETS: Array<{
  id: string;
  title: string;
  keywords: string[];
}> = [
  { id: "about", title: "About This SevynOS", keywords: ["system", "version"] },
  { id: "settings", title: "System Settings…", keywords: ["preferences"] },
  { id: "app-store", title: "App Store…", keywords: ["store"] },
  { id: "force-quit", title: "Force Quit…", keywords: ["quit", "close"] },
  { id: "restart", title: "Restart", keywords: ["reboot"] },
  { id: "shutdown", title: "Shut Down", keywords: ["power", "off"] },
  { id: "lock", title: "Lock Screen", keywords: ["lock", "screen", "passcode"] },
];

// Synchronous: apps + settings + actions only (no I/O). `files` is
// always [] here — the UI merges searchFiles results in.
export function searchSync(
  query: string,
  apps: Array<{ id: string; name: string }>,
): SearchGroups {
  const q = query.trim().toLowerCase();
  if (q === "") return { apps: [], files: [], settings: [], actions: [] };
  const nq = norm(q);
  return {
    apps: apps
      .filter((a) => norm(a.name).includes(nq))
      .slice(0, MAX_APP_RESULTS)
      .map((a) => ({
        kind: "app" as const,
        id: a.id,
        title: a.name,
        subtitle: "App",
        icon: a.id,
      })),
    files: [],
    settings: SETTING_TARGETS.filter((s) => matches(s.title, s.keywords, q))
      .slice(0, MAX_SETTING_RESULTS)
      .map((s) => ({
        kind: "setting" as const,
        id: s.id,
        title: s.title,
        subtitle: "Settings",
        icon: "setting",
      })),
    actions: ACTION_TARGETS.filter((a) => matches(a.title, a.keywords, q))
      .slice(0, MAX_ACTION_RESULTS)
      .map((a) => ({
        kind: "action" as const,
        id: a.id,
        title: a.title,
        subtitle: "System action",
        icon: "action",
      })),
  };
}

// The file roots, in walk order. /data is last: its subdirs are the
// descent targets (one level below /data), and the three named roots
// are deduped out of that descent.
const FILE_ROOTS = ["/data/Desktop", "/data/Documents", "/data/Downloads", "/data"];

// Double-quote one CLI argument (the host's tokenizer strips the
// quotes and unescapes \" / \\, so names with spaces pass through
// intact — same helper as DesktopIcons). Without it, a spaced folder
// under /data breaks the search descent: the list call splits into
// the wrong arg count and the CLI falls through to usage(). Named
// `quoteArg`, not `q`: `searchFiles` already has a local `q` (the
// query string), which would shadow a module-level `q` at the call site.
function quoteArg(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// Parse one `sevyn files list` reply: "<exit-code>\n<output>".
// The output lines are "d name" / "f name" (the DesktopIcons
// parser's shape). A non-zero exit, a non-numeric code, or a reply
// with no newline yields no entries — never a throw.
function parseListReply(raw: string): Array<{ isDir: boolean; name: string }> {
  const nl = raw.indexOf("\n");
  if (nl < 0) return [];
  const code = parseInt(raw.slice(0, nl), 10);
  if (!Number.isFinite(code) || code !== 0) return [];
  const entries: Array<{ isDir: boolean; name: string }> = [];
  for (const line of raw.slice(nl + 1).split("\n")) {
    const m = line.match(/^([df]) (.+)$/);
    if (!m) continue;
    entries.push({ isDir: m[1] === "d", name: m[2] });
  }
  return entries;
}

// Async file walk. execAsync is injected (Sevyn.execAsync in prod,
// a stub in tests) and returns "<exit-code>\n<output>" per dir. A
// dir whose list fails, is unparseable, or whose exec rejects yields
// nothing for that dir and never throws — the walk continues. The
// walk aborts the moment MAX_FILE_RESULTS are found (no further exec
// calls). Hidden entries ("." prefix) are skipped, so /data/.sevyn
// is never listed or descended into.
export async function searchFiles(
  query: string,
  execAsync: (cmd: string) => Promise<string>,
): Promise<SearchResult[]> {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const nq = norm(q);
  const out: SearchResult[] = [];
  const listed = new Set<string>();
  const descend: string[] = [];

  async function listDir(dir: string): Promise<void> {
    if (out.length >= MAX_FILE_RESULTS) return;
    if (listed.has(dir)) return;
    listed.add(dir);
    let entries: Array<{ isDir: boolean; name: string }>;
    try {
      entries = parseListReply(await execAsync("sevyn files list " + quoteArg(dir)));
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_FILE_RESULTS) return;
      if (e.name.startsWith(".")) continue;
      if (dir === "/data" && e.isDir) descend.push(dir + "/" + e.name);
      if (!norm(e.name).includes(nq)) continue;
      out.push({
        kind: "file",
        id: dir + "/" + e.name,
        title: e.name,
        subtitle: dir,
        icon: e.isDir ? "folder" : "file",
      });
    }
  }

  for (const dir of FILE_ROOTS) {
    if (out.length >= MAX_FILE_RESULTS) break;
    await listDir(dir);
  }
  for (const dir of descend) {
    if (out.length >= MAX_FILE_RESULTS) break;
    await listDir(dir);
  }
  return out;
}
