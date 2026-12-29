// Sevyn Browser — pure shell logic (no RN, no daemon). Unit-tested in
// ../../test/browser-lib-test.mjs. Erasable TS only (node strip-types).

export interface TabState {
  id: string;
  /** App window owning this tab: "browser" or a pwa-* id. */
  owner?: string;
  url: string;
  title: string;
  private: boolean;
  loading: boolean;
  progress: number;
  canGoBack: boolean;
  canGoForward: boolean;
  zoom: number;
  readerAvailable: boolean;
  pwaInstallable: boolean;
  trackersBlocked: number;
  fullscreen?: boolean;
  crashed?: string;
  error?: string | null;
}

export const BLANK_URLS = ["", "about:blank", "sevyn://start"];
export function isBlankUrl(url: string): boolean {
  return BLANK_URLS.includes(url);
}

const SEARCH_URL = "https://duckduckgo.com/?q=";

/**
 * Address-vs-search detection for the unified pill (Safari behaviour):
 * a scheme, a dotted host, localhost, or a file path navigates;
 * anything else is a search. Returns the URL to navigate to.
 */
export function resolveAddressInput(raw: string): string {
  const input = raw.trim();
  if (input === "") return "";
  if (input === "about:blank" || input === "sevyn://start") return input;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) return input;
  if (input.startsWith("file:")) return input;
  const hostPart = input.split(/[/?#]/)[0];
  const looksLikeHost =
    !/\s/.test(input) &&
    (hostPart === "localhost" ||
      /^localhost:\d+$/.test(hostPart) ||
      /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?$/i.test(hostPart) ||
      /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(hostPart));
  if (looksLikeHost) return "https://" + input;
  return SEARCH_URL + encodeURIComponent(input);
}

export function isSearchUrl(url: string): boolean {
  return url.startsWith(SEARCH_URL);
}

export function hostOf(url: string): string {
  const m = url.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#:]+)/i);
  return m ? m[1].toLowerCase() : "";
}

/** What the pill shows when not editing: host only, Safari-style. */
export function pillLabel(tab: TabState | null): string {
  if (!tab || isBlankUrl(tab.url)) return tab?.private ? "Private" : "Start Page";
  if (isSearchUrl(tab.url)) {
    const q = decodeURIComponent(tab.url.slice(SEARCH_URL.length));
    return q;
  }
  return hostOf(tab.url) || tab.url;
}

export function shortTitle(title: string, max = 22): string {
  if (title === "") return "(untitled)";
  return title.length > max ? title.slice(0, max - 1) + "…" : title;
}

const FAVICON_COLORS = ["#5B5BD6", "#0EA5E9", "#0EA5A5", "#FF6B4A", "#E84A7A", "#22C55E"];
export function faviconColor(url: string, accent: string): string {
  if (isBlankUrl(url)) return accent;
  let h = 0;
  for (let i = 0; i < url.length; i++) h = (h * 31 + url.charCodeAt(i)) >>> 0;
  return FAVICON_COLORS[h % FAVICON_COLORS.length];
}

/** Neighbour to activate after closing `closedId` (right, else left). */
export function neighbourAfterClose(tabs: TabState[], closedId: string): string | null {
  const i = tabs.findIndex((t) => t.id === closedId);
  if (i < 0) return tabs[0]?.id ?? null;
  const rest = tabs.filter((t) => t.id !== closedId);
  if (rest.length === 0) return null;
  return (rest[Math.min(i, rest.length - 1)] ?? rest[0]).id;
}

export function clampZoom(z: number): number {
  return Math.min(3, Math.max(0.5, Math.round(z * 20) / 20));
}
export function zoomStep(z: number, dir: 1 | -1): number {
  const steps = [0.5, 0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3];
  const i = steps.findIndex((s) => Math.abs(s - z) < 0.01);
  const cur = i >= 0 ? i : steps.indexOf(1);
  return steps[Math.min(steps.length - 1, Math.max(0, cur + dir))];
}

export interface PrivacyReport {
  windowDays: number;
  trackersBlocked: number;
  sitesPrevented: number;
  thirdPartyCookiesBlocked: number;
  perSite: { host: string; blocked: number }[];
}

/** Aggregate daemon per-navigation tracker counts into the report shape. */
export function aggregatePrivacy(
  events: { host: string; blocked: number; cookiesBlocked: number }[],
  windowDays = 7,
): PrivacyReport {
  const per = new Map<string, number>();
  let trackers = 0;
  let cookies = 0;
  for (const e of events) {
    if (e.blocked > 0) per.set(e.host, (per.get(e.host) ?? 0) + e.blocked);
    trackers += e.blocked;
    cookies += e.cookiesBlocked;
  }
  return {
    windowDays,
    trackersBlocked: trackers,
    sitesPrevented: per.size,
    thirdPartyCookiesBlocked: cookies,
    perSite: [...per.entries()]
      .map(([host, blocked]) => ({ host, blocked }))
      .sort((a, b) => b.blocked - a.blocked),
  };
}

export function formatBytes(n: number): string {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
  return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

export interface DownloadLike {
  bytesDone: number;
  bytesTotal: number | null;
  state: string;
}
export function downloadLabel(d: DownloadLike): string {
  if (d.state === "done") return formatBytes(d.bytesTotal ?? d.bytesDone) + " · Done";
  if (d.state === "failed") return "Failed";
  if (d.state === "cancelled") return "Cancelled";
  if (d.bytesTotal) {
    return (
      formatBytes(d.bytesDone) +
      " of " +
      formatBytes(d.bytesTotal) +
      " · " +
      Math.floor((d.bytesDone / d.bytesTotal) * 100) +
      "%"
    );
  }
  return formatBytes(d.bytesDone) + " · downloading…";
}

/** Reader type scale: A−/A+ steps, shell-persisted, clamped. */
export function readerFontSize(step: number): number {
  return Math.min(26, Math.max(15, 19 + step * 2));
}

// --- File-upload accept matching -----------------------------------
//
// A page's <input type=file accept="…"> reaches the shell as a list
// of mime-or-extension entries (webd file-chooser). The picker
// filters with this: empty accept matches everything, ".ext" (or a
// bare "ext") matches the filename extension, "image/*" matches
// the mime family, and an exact mime matches via the extension ->
// mime map below. All case-insensitive. A filename with no (or an
// unknown) extension only matches empty/"*/*" accept — the picker
// never guesses a type it cannot name.

const EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
  csv: "text/csv",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  zip: "application/zip",
};

/** Lowercase extension without the dot, "" when the name has none. */
export function fileExtension(filename: string): string {
  const base = filename.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Mime type for a filename's extension, null when unknown. */
export function mimeForFilename(filename: string): string | null {
  return EXT_MIME[fileExtension(filename)] ?? null;
}

export function acceptMatches(filename: string, accept: string[]): boolean {
  // Entries may arrive comma-joined (the raw HTML attribute);
  // split defensively so both shapes mean the same thing.
  const entries = accept
    .flatMap((a) => a.split(","))
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a !== "");
  if (entries.length === 0) return true;
  const ext = fileExtension(filename);
  const mime = mimeForFilename(filename);
  for (const entry of entries) {
    if (entry === "*/*" || entry === "*") return true;
    if (entry.startsWith(".")) {
      // Suffix match, so multi-dot entries (".tar.gz") work too.
      if (filename.toLowerCase().endsWith(entry)) return true;
    } else if (entry.endsWith("/*")) {
      if (mime !== null && mime.startsWith(entry.slice(0, -1))) return true;
    } else if (entry.includes("/")) {
      if (mime === entry) return true;
    } else if (ext !== "" && entry === ext) {
      return true; // bare extension, no dot
    }
  }
  return false;
}

export function countMatches(text: string, query: string): number {
  if (query === "") return 0;
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}
