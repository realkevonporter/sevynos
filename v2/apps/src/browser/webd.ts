// Sevyn Browser — sevyn-webd client (CONTRACT.md v1).
//
// Control plane is `sevyn web …` CLI verbs over Sevyn.execAsync
// (cli.exec permission), JSON on stdout. If the daemon does not
// answer `sevyn web status`, the shell shows an honest engine-down
// error (mock-webd.ts only under the explicit browserEnginePreview
// dev setting). The shell only ever talks to
// the WebdClient interface below — mock and daemon are
// interchangeable, which is the point of the contract. The page
// surface itself is the SevynWebView native component
// ("sevyn-web-view"), keyed by tab id; pageContent() below is
// mock-only.

import type { TabState, PrivacyReport } from "./browser-lib";

export type { TabState, PrivacyReport };

export interface HistoryEntry {
  url: string;
  title: string;
  visitedAt: number;
}
export interface Bookmark {
  id: string;
  title: string;
  url: string;
  folder?: string;
}
export interface ReadingItem {
  id: string;
  title: string;
  url: string;
  minutes: number;
  read: boolean;
}
export interface ReaderArticle {
  title: string;
  byline: string;
  siteName: string;
  minutes: number;
  paragraphs: string[];
}
export interface Download {
  id: string;
  filename: string;
  url: string;
  bytesDone: number;
  bytesTotal: number | null;
  state: "downloading" | "done" | "failed" | "cancelled";
  path?: string;
  scanned: boolean;
}
export interface Extension {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  siteAccess: "on-click" | "granted-sites";
  grantedHosts: string[];
  blockedOnPage?: number;
}
export interface PwaManifest {
  name: string;
  shortName?: string | null;
  startUrl: string;
  scope: string;
  themeColor?: string | null;
  iconUrl?: string | null;
  display: "standalone" | "minimal-ui" | "browser" | "fullscreen";
}
/**
 * A page asked for files (<input type=file>): webd parks the
 * request until the shell resolves it with absolute paths
 * (empty = the user cancelled). `accept` is the page's
 * mime-or-extension list; the picker filters with acceptMatches.
 */
export interface FileChooserRequest {
  id: string;
  tabId: string;
  host: string;
  multiple: boolean;
  accept: string[];
}

/**
 * A page called navigator.credentials.create/get (WebAuthn): webd
 * parks the ceremony until the shell answers it. The request is
 * the bridge's serialization (base64url fields); origin was
 * already checked against the tab's real URL by the supervisor,
 * and `sevyn passkey` re-validates origin/RP binding before
 * signing. The shell's job is consent + device passcode (user
 * verification), then resolving with the credential JSON — or an
 * {error, name} object on cancel.
 */
export interface PasskeyRequest {
  id: string;
  tabId: string;
  kind: "create" | "get";
  request: {
    origin: string;
    rpId: string;
    rpName?: string;
    userName?: string;
    userDisplayName?: string;
    [key: string]: unknown;
  };
}

/**
 * One entry of the curated web-app catalog (Office / YouTube /
 * Facebook / Instagram / WhatsApp / X). These are web apps, not
 * native ports: `webApp: true` is on the wire so no surface can
 * label them as anything else. Installing packages the site as a
 * .sevyn PWA bundle (own Dock icon/window, updates from the site).
 */
export interface PwaCatalogApp {
  key: string;
  id: string;
  name: string;
  description: string;
  category: string;
  startUrl: string;
  host: string;
  color: string;
  glyph: string;
  display: string;
  webApp: true;
}

export interface PageContent {
  // Mock-only surface payload. With the real daemon the page is a
  // DMA-BUF texture (SevynWebView) and this is never sent.
  kind: "article" | "search" | "generic" | "blank";
  title: string;
  siteName: string;
  paragraphs: string[];
  results?: { title: string; url: string; snippet: string }[];
  banner?: string;
}

export interface WebdClient {
  readonly engine: "mock" | "wpe";
  status(): Promise<{
    running: boolean;
    version: string;
    drm: string;
    capabilities: string[];
  }>;
  restartDaemon(): Promise<void>;
  tabs(): Promise<{ tabs: TabState[]; activeId: string | null }>;
  openTab(url: string, opts?: { private?: boolean }): Promise<TabState>;
  closeTab(id: string): Promise<void>;
  activate(id: string): Promise<void>;
  navigate(id: string, url: string): Promise<TabState>;
  back(id: string): Promise<TabState>;
  forward(id: string): Promise<TabState>;
  reload(id: string): Promise<TabState>;
  zoom(id: string, factor: number): Promise<TabState>;
  find(id: string, text: string): Promise<{ matches: number; active: number }>;
  pageContent(id: string): Promise<PageContent | null>; // mock surface only
  history(): Promise<HistoryEntry[]>;
  clearHistory(): Promise<number>;
  bookmarks(): Promise<Bookmark[]>;
  addBookmark(url: string, title: string): Promise<Bookmark[]>;
  removeBookmark(id: string): Promise<Bookmark[]>;
  readingList(): Promise<ReadingItem[]>;
  addReading(url: string): Promise<ReadingItem[]>;
  removeReading(id: string): Promise<ReadingItem[]>;
  reader(id: string): Promise<ReaderArticle | null>;
  privacyReport(): Promise<PrivacyReport>;
  downloads(): Promise<Download[]>;
  cancelDownload(id: string): Promise<Download[]>;
  extensions(): Promise<Extension[]>;
  setExtensionEnabled(id: string, enabled: boolean): Promise<Extension[]>;
  grantExtensionSite(id: string, host: string): Promise<Extension[]>;
  revokeExtensionSite(id: string, host: string): Promise<Extension[]>;
  pwaManifest(id: string): Promise<PwaManifest | null>;
  pwaInstall(id: string): Promise<{ id: string; name: string }>;
  fileChoosers(): Promise<FileChooserRequest[]>;
  passkeyRequests(): Promise<PasskeyRequest[]>;
  /** Resolve with the credential JSON (or {error,name}); returns what's left. */
  resolvePasskey(id: string, resultJson: string): Promise<PasskeyRequest[]>;
  /** Resolve with absolute paths ([] = cancel); returns what's left. */
  resolveFileChooser(
    id: string,
    paths: string[],
  ): Promise<FileChooserRequest[]>;
  pwaCatalog(): Promise<PwaCatalogApp[]>;
  pwaCatalogInstall(key: string): Promise<{ id: string; name: string }>;
}

// --- CLI transport -------------------------------------------------

declare const Sevyn: {
  exec(cmdline: string): string;
  execAsync(cmdline: string): Promise<string>;
  log(msg: string): void;
  clipboardWrite?: (text: string) => void;
};

// Double-quote one argument for a `sevyn web …` command line.
// The host bridge (runSevynStreaming) tokenizes on whitespace and
// strips only double quotes — POSIX single quotes pass through
// literally, so `sevyn web 'status'` reached the CLI as the
// unknown verb `'status'` (exit 2) and the shell fell back to
// the mock. Same escaping as music-lib's quoteArg.
export function quoteArg(value: string): string {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

async function verb<T>(args: string[]): Promise<{ code: number; data: T | null }> {
  const raw = await Sevyn.execAsync("sevyn web " + args.map(quoteArg).join(" "));
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, data: null };
  const code = parseInt(raw.slice(0, nl), 10);
  let data: T | null = null;
  try {
    data = JSON.parse(raw.slice(nl + 1)) as T;
  } catch {
    data = null;
  }
  return { code: Number.isNaN(code) ? -1 : code, data };
}

// Production must never silently substitute fixture pages for the
// real web: mock is reachable only when the dev preview setting is
// explicitly on. Otherwise a silent daemon is an error state.
export function chooseEngine(
  daemonRunning: boolean,
  devPreview: boolean,
): "wpe" | "mock" | "down" {
  if (daemonRunning) return "wpe";
  return devPreview ? "mock" : "down";
}

export class CliWebdClient implements WebdClient {
  readonly engine = "wpe" as const;
  // Tab ownership: this window only ever sees/creates tabs for
  // its own app id ("browser" or pwa-*). Without it every PWA
  // window adopted the daemon's one global active tab, so
  // opening Facebook repointed YouTube and Office at facebook.com
  // (GF65 2026-12-29).
  private readonly owner: string;
  // Defense in depth (GF65 2026-12-29 round 2): a daemon started
  // before an update keeps running the old binary and silently
  // ignores --owner, returning the global tab list + active tab.
  // Chrome hid (new JS) but windows still mirrored. So the
  // client also guards: a tab is ours only if its owner matches
  // or this window created it; a foreign activeId is never
  // adopted. Mirroring is then impossible even against a stale
  // daemon, and the capability handshake below restarts it.
  private readonly ownIds = new Set<string>();
  constructor(owner: string = "browser") {
    this.owner = owner;
  }
  async status() {
    const { code, data } = await verb<{
      version: string;
      drm: string;
      capabilities?: string[];
    }>(["status"]);
    return {
      running: code === 0,
      version: data?.version ?? "",
      drm: data?.drm ?? "unavailable",
      capabilities: data?.capabilities ?? [],
    };
  }
  async restartDaemon() {
    await verb(["restart-daemon"]);
  }
  async tabs() {
    const { data } = await verb<{ tabs: TabState[]; activeId: string | null }>([
      "tabs",
      "--owner",
      this.owner,
    ]);
    if (!data) return { tabs: [], activeId: null };
    const mine = data.tabs.filter(
      (t) => t.owner === this.owner || this.ownIds.has(t.id),
    );
    const activeId =
      data.activeId && mine.some((t) => t.id === data.activeId)
        ? data.activeId
        : (mine[mine.length - 1]?.id ?? null);
    return { tabs: mine, activeId };
  }
  async openTab(url: string, opts?: { private?: boolean }) {
    const args = [
      "open-tab",
      ...(opts?.private ? ["--private"] : []),
      "--owner",
      this.owner,
      url,
    ];
    const { data } = await verb<{ tab: TabState }>(args);
    if (!data) throw new Error("could not open tab");
    this.ownIds.add(data.tab.id);
    return data.tab;
  }
  async closeTab(id: string) {
    this.ownIds.delete(id);
    await verb(["close-tab", id]);
  }
  async activate(id: string) {
    await verb(["activate", id]);
  }
  private async tabVerb(
    name: string,
    id: string,
    extra: string[] = [],
  ): Promise<TabState> {
    const { data } = await verb<{ tab: TabState }>([name, id, ...extra]);
    if (!data) throw new Error(name + " failed");
    return data.tab;
  }
  navigate(id: string, url: string) {
    return this.tabVerb("navigate", id, [url]);
  }
  back(id: string) {
    return this.tabVerb("back", id);
  }
  forward(id: string) {
    return this.tabVerb("forward", id);
  }
  reload(id: string) {
    return this.tabVerb("reload", id);
  }
  zoom(id: string, factor: number) {
    return this.tabVerb("zoom", id, [String(factor)]);
  }
  async find(id: string, text: string) {
    const { data } = await verb<{ matches: number; active: number }>(["find", id, text]);
    return data ?? { matches: 0, active: 0 };
  }
  async pageContent(): Promise<PageContent | null> {
    return null;
  } // texture, not payload
  async history() {
    const { data } = await verb<{ entries: HistoryEntry[] }>(["history"]);
    return data?.entries ?? [];
  }
  async clearHistory() {
    const { data } = await verb<{ cleared: number }>(["clear-history"]);
    return data?.cleared ?? 0;
  }
  async bookmarks() {
    const { data } = await verb<{ bookmarks: Bookmark[] }>(["bookmarks"]);
    return data?.bookmarks ?? [];
  }
  async addBookmark(url: string, title: string) {
    const { data } = await verb<{ bookmarks: Bookmark[] }>([
      "bookmark",
      "add",
      url,
      title,
    ]);
    return data?.bookmarks ?? [];
  }
  async removeBookmark(id: string) {
    const { data } = await verb<{ bookmarks: Bookmark[] }>(["bookmark", "remove", id]);
    return data?.bookmarks ?? [];
  }
  async readingList() {
    const { data } = await verb<{ items: ReadingItem[] }>(["reading-list"]);
    return data?.items ?? [];
  }
  async addReading(url: string) {
    const { data } = await verb<{ items: ReadingItem[] }>(["reading", "add", url]);
    return data?.items ?? [];
  }
  async removeReading(id: string) {
    const { data } = await verb<{ items: ReadingItem[] }>(["reading", "remove", id]);
    return data?.items ?? [];
  }
  async reader(id: string) {
    const { data } = await verb<{ article?: ReaderArticle }>(["reader", id]);
    return data?.article ?? null;
  }
  async privacyReport(): Promise<PrivacyReport> {
    const { data } = await verb<{ report: PrivacyReport }>(["privacy-report"]);
    return (
      data?.report ?? {
        windowDays: 7,
        trackersBlocked: 0,
        sitesPrevented: 0,
        thirdPartyCookiesBlocked: 0,
        perSite: [],
      }
    );
  }
  async downloads() {
    const { data } = await verb<{ downloads: Download[] }>(["downloads"]);
    return data?.downloads ?? [];
  }
  async cancelDownload(id: string) {
    const { data } = await verb<{ downloads: Download[] }>(["download", "cancel", id]);
    return data?.downloads ?? [];
  }
  async extensions() {
    const { data } = await verb<{ extensions: Extension[] }>(["extensions"]);
    return data?.extensions ?? [];
  }
  async setExtensionEnabled(id: string, enabled: boolean) {
    const { data } = await verb<{ extensions: Extension[] }>([
      "extension",
      enabled ? "enable" : "disable",
      id,
    ]);
    return data?.extensions ?? [];
  }
  async grantExtensionSite(id: string, host: string) {
    const { data } = await verb<{ extensions: Extension[] }>([
      "extension",
      "grant",
      id,
      host,
    ]);
    return data?.extensions ?? [];
  }
  async revokeExtensionSite(id: string, host: string) {
    const { data } = await verb<{ extensions: Extension[] }>([
      "extension",
      "revoke",
      id,
      host,
    ]);
    return data?.extensions ?? [];
  }
  async pwaManifest(id: string) {
    const { code, data } = await verb<{
      manifest?: PwaManifest;
      error?: string;
    }>(["pwa-manifest", id]);
    if (data?.manifest) return data.manifest;
    // null means exactly one thing: this site is not installable.
    // Every other daemon failure throws with its real reason —
    // swallowing it into null is what made Add to Dock look dead.
    if (data?.error === "not-installable") return null;
    throw new Error(data?.error ?? "pwa-manifest failed (" + code + ")");
  }
  async pwaInstall(id: string) {
    // Step 1: webd validates the tab's real manifest and packages
    // a .sevyn user bundle (Browser hbc + manifest pwa block).
    const { code, data } = await verb<{
      bundle?: { id: string; name: string; path: string };
      error?: string;
    }>(["pwa-install", id]);
    if (code !== 0 || !data?.bundle)
      throw new Error(data?.error ?? "pwa-install failed (" + code + ")");
    return this.installBundle(data.bundle);
  }
  // Step 2 of every PWA install: install through appd, which owns
  // the registry, the signature policy and EVENT INSTALLED (dock
  // updates live). webd runs as the unprivileged browser user and
  // never writes the registry itself.
  private async installBundle(bundle: {
    id: string;
    name: string;
    path: string;
  }): Promise<{ id: string; name: string }> {
    const raw = await Sevyn.execAsync(
      "sevyn app install " + quoteArg(bundle.path),
    );
    const nl = raw.indexOf("\n");
    const installCode = nl < 0 ? -1 : parseInt(raw.slice(0, nl), 10);
    const out = nl < 0 ? raw : raw.slice(nl + 1);
    if (installCode !== 0 || out.startsWith("ERR"))
      throw new Error(
        out.trim().replace(/^ERR\s*/, "") ||
          "app install failed (" + installCode + ")",
      );
    return { id: bundle.id, name: bundle.name };
  }
  async fileChoosers() {
    const { data } = await verb<{ requests: FileChooserRequest[] }>([
      "file-chooser",
      "--owner",
      this.owner,
    ]);
    return data?.requests ?? [];
  }
  async resolveFileChooser(id: string, paths: string[]) {
    // Paths ride as one JSON-array argument; [] is cancel. A
    // failure throws so the picker sheet stays up with the real
    // reason instead of pretending the page got its files.
    const { code, data } = await verb<{
      requests?: FileChooserRequest[];
      error?: string;
    }>(["file-chooser-resolve", id, JSON.stringify(paths)]);
    if (code !== 0 || !data || data.error)
      throw new Error(
        data?.error ?? "file-chooser-resolve failed (" + code + ")",
      );
    return data.requests ?? [];
  }
  async passkeyRequests() {
    const { data } = await verb<{ requests: PasskeyRequest[] }>([
      "passkey-requests",
      "--owner",
      this.owner,
    ]);
    return data?.requests ?? [];
  }
  async resolvePasskey(id: string, resultJson: string) {
    const { code, data } = await verb<{
      requests?: PasskeyRequest[];
      error?: string;
    }>(["passkey-resolve", id, resultJson]);
    if (code !== 0 || !data || data.error)
      throw new Error(
        data?.error ?? "passkey-resolve failed (" + code + ")",
      );
    return data.requests ?? [];
  }
  async pwaCatalog() {
    const { code, data } = await verb<{
      apps?: PwaCatalogApp[];
      error?: string;
    }>(["pwa-catalog"]);
    if (code !== 0 || !data?.apps)
      throw new Error(data?.error ?? "pwa-catalog failed (" + code + ")");
    return data.apps;
  }
  async pwaCatalogInstall(key: string) {
    // Same two steps as pwaInstall: webd packages the curated
    // site's bundle, appd installs it.
    const { code, data } = await verb<{
      bundle?: { id: string; name: string; path: string; startUrl?: string };
      error?: string;
    }>(["pwa-catalog-install", key]);
    if (code !== 0 || !data?.bundle)
      throw new Error(
        data?.error ?? "pwa-catalog-install failed (" + code + ")",
      );
    return this.installBundle(data.bundle);
  }
}
