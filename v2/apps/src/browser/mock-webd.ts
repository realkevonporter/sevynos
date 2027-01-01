// Sevyn Browser — mock sevyn-webd (fallback page surface).
//
// Implements CONTRACT.md v1 in-process with fixture pages so every
// shell flow works when the daemon does not answer at boot: tabs +
// per-tab history, private isolation, Reader extraction, tracker
// counts feeding the Privacy
// Report, downloads with progress, extensions with per-site grants,
// PWA manifest + install. It is NOT a browser and proves nothing
// about rendering — the shell labels it "Engine preview".
// Privacy invariants hold here too: private tabs write no history,
// and closing one discards its state.

import {
  aggregatePrivacy,
  clampZoom,
  countMatches,
  hostOf,
  isBlankUrl,
  isSearchUrl,
} from "./browser-lib";
import type { TabState } from "./browser-lib";
import type {
  Bookmark,
  Download,
  Extension,
  FileChooserRequest,
  HistoryEntry,
  PageContent,
  PasskeyRequest,
  PwaCatalogApp,
  PwaManifest,
  ReaderArticle,
  ReadingItem,
  WebdClient,
} from "./webd";

interface Fixture {
  title: string;
  siteName: string;
  kind: PageContent["kind"];
  paragraphs: string[];
  trackers: number;
  cookies: number;
  reader?: ReaderArticle;
  pwa?: PwaManifest;
  banner?: string;
}

const ARTICLE_PARAS = [
  "Every browser you have used on a desktop is, underneath, a guest. It brings its own window, its own focus rules, its own idea of how scrolling should feel — and the operating system negotiates. Falcon ends the negotiation. One native process per tab renders into a texture; Genesis composites it inside the browser window exactly like a React Native view. Resize is a layout pass, not a treaty.",
  "The engine is WPE WebKit, the embeddable branch of the same WebKit that powers Safari. That lineage matters: service workers, installable web apps, reader extraction, and the WebExtensions subset that ad-blockers and password managers actually use. What it does not bring is Chromium's weight — no second browser hiding inside your operating system image.",
  "Install a web app and it becomes a SevynOS app: its own Dock icon, its own window, offline storage, notifications through the system. Extensions run sandboxed with per-site permissions you grant, Safari-style. Private tabs leave nothing behind — no history, no cookies, no cache.",
  "The honest limits stay on the label. Widevine DRM is unavailable, so Netflix-class video will not play; that is stated plainly rather than discovered. Everything else — the open web, at 60 frames per second, in a window that behaves — is the point.",
];

const FIXTURES: Record<string, Fixture> = {
  "journal.sevyn.app": {
    title: "The web, native at last",
    siteName: "The Sevyn Journal",
    kind: "article",
    paragraphs: ARTICLE_PARAS,
    trackers: 3,
    cookies: 5,
    banner:
      "Advertisement slot — blocked by Sevyn Shield · 3 trackers prevented on this page",
    reader: {
      title: "The web, native at last",
      byline: "Kevon Porter · Dec 12, 2026 · 6 min read",
      siteName: "The Sevyn Journal",
      minutes: 6,
      paragraphs: ARTICLE_PARAS,
    },
  },
  "tokrah.app": {
    title: "Tokrah",
    siteName: "Tokrah",
    kind: "generic",
    trackers: 0,
    cookies: 0,
    paragraphs: [
      "Tokrah — creators keep 55% of every coin. Watch lives, send gifts, and support the people you follow, directly.",
      "This site is an installable web app. Add it to the Dock and it opens in its own window like a SevynOS app — offline support, notifications, no browser chrome.",
    ],
    pwa: {
      name: "Tokrah",
      shortName: "Tokrah",
      startUrl: "https://tokrah.app/",
      scope: "https://tokrah.app/",
      themeColor: "#5B5BD6",
      display: "standalone",
    },
  },
  "sevyn.app": {
    title: "Inside Genesis: compositing at 60fps",
    siteName: "Sevyn",
    kind: "article",
    paragraphs: ARTICLE_PARAS.slice(0, 2),
    trackers: 1,
    cookies: 2,
    reader: {
      title: "Inside Genesis: compositing at 60fps",
      byline: "Sevyn · 9 min read",
      siteName: "Sevyn",
      minutes: 9,
      paragraphs: ARTICLE_PARAS.slice(0, 2),
    },
  },
  "privacy.sevyn.app": {
    title: "Why your browser should block trackers by default",
    siteName: "Sevyn Privacy",
    kind: "article",
    paragraphs: ARTICLE_PARAS.slice(2),
    trackers: 0,
    cookies: 0,
    reader: {
      title: "Why your browser should block trackers by default",
      byline: "Sevyn Privacy · 4 min read",
      siteName: "Sevyn Privacy",
      minutes: 4,
      paragraphs: ARTICLE_PARAS.slice(2),
    },
  },
};

function fixtureFor(url: string): Fixture {
  if (isBlankUrl(url)) {
    return {
      title: "Start Page",
      siteName: "",
      kind: "blank",
      paragraphs: [],
      trackers: 0,
      cookies: 0,
    };
  }
  if (isSearchUrl(url)) {
    const q = decodeURIComponent(url.split("q=")[1] ?? "");
    return {
      title: q + " — Search",
      siteName: "Search",
      kind: "search",
      trackers: 0,
      cookies: 0,
      paragraphs: [
        "Search is private by default — queries aren't tied to your Sevyn ID.",
      ],
    };
  }
  const host = hostOf(url);
  return (
    FIXTURES[host] ?? {
      title: host || url,
      siteName: host,
      kind: "generic",
      trackers: 2,
      cookies: 4,
      paragraphs: [
        "Engine preview: the sevyn-webd daemon did not answer, so this page surface is a fixture. The shell around it — tabs, Reader, Privacy Report, downloads, extensions, PWA install — is the real build, wired to the sevyn-webd contract.",
        "When sevyn-webd is running, this rect becomes a DMA-BUF texture composited by Genesis: the page as a native view, no adopted window, one process per tab.",
      ],
    }
  );
}

interface MockTab {
  state: TabState;
  stack: string[];
  index: number;
}

let seq = 0;
const nextId = (p: string) => p + "-" + ++seq;

export class MockWebd implements WebdClient {
  readonly engine = "mock" as const;
  private readonly owner: string;
  constructor(owner: string = "browser") {
    this.owner = owner;
  }
  private tabsMap = new Map<string, MockTab>();
  private activeId: string | null = null;
  private historyLog: HistoryEntry[] = [];
  private bookmarkList: Bookmark[] = [
    { id: "bm-tokrah", title: "Tokrah", url: "https://tokrah.app" },
    { id: "bm-journal", title: "The Sevyn Journal", url: "https://journal.sevyn.app" },
    { id: "bm-store", title: "Sevyn Store", url: "https://store.sevynos.org" },
  ];
  private reading: ReadingItem[] = [
    {
      id: "rl-1",
      title: "The web, native at last",
      url: "https://journal.sevyn.app",
      minutes: 6,
      read: false,
    },
    {
      id: "rl-2",
      title: "Inside Genesis: compositing at 60fps",
      url: "https://sevyn.app/blog",
      minutes: 9,
      read: false,
    },
    {
      id: "rl-3",
      title: "Why your browser should block trackers by default",
      url: "https://privacy.sevyn.app",
      minutes: 4,
      read: false,
    },
  ];
  private trackerEvents: { host: string; blocked: number; cookiesBlocked: number }[] = [
    // Seed so the Start Page report is not empty on first launch
    // (mockup: prevented profiling, tracking prevention on).
    { host: "ads.example.net", blocked: 14, cookiesBlocked: 22 },
    { host: "metrics.example.com", blocked: 9, cookiesBlocked: 11 },
    { host: "social.example.org", blocked: 8, cookiesBlocked: 9 },
  ];
  private downloadList: Download[] = [
    {
      id: "dl-1",
      filename: "sevyn-studio-session.zip",
      url: "https://sevyn.app/dl/session.zip",
      bytesDone: 18.2 * 1024 * 1024,
      bytesTotal: 42 * 1024 * 1024,
      state: "downloading",
      scanned: false,
    },
    {
      id: "dl-2",
      filename: "wallpaper-aurora-4k.png",
      url: "https://sevyn.app/dl/aurora.png",
      bytesDone: 8.4 * 1024 * 1024,
      bytesTotal: 8.4 * 1024 * 1024,
      state: "done",
      path: "~/Downloads/wallpaper-aurora-4k.png",
      scanned: true,
    },
    {
      id: "dl-3",
      filename: "genesis-compositor-notes.pdf",
      url: "https://sevyn.app/dl/notes.pdf",
      bytesDone: 1.2 * 1024 * 1024,
      bytesTotal: 1.2 * 1024 * 1024,
      state: "done",
      path: "~/Downloads/genesis-compositor-notes.pdf",
      scanned: true,
    },
  ];
  private extensionList: Extension[] = [
    {
      id: "ext-shield",
      name: "Sevyn Shield",
      description: "Ad & tracker blocking",
      enabled: true,
      siteAccess: "granted-sites",
      grantedHosts: ["journal.sevyn.app"],
      blockedOnPage: 3,
    },
    {
      id: "ext-keychain",
      name: "Sevyn Keychain",
      description: "Password manager · autofill with Sevyn ID",
      enabled: true,
      siteAccess: "on-click",
      grantedHosts: [],
    },
    {
      id: "ext-translate",
      name: "Translate",
      description: "Page translation, on-device",
      enabled: false,
      siteAccess: "on-click",
      grantedHosts: [],
    },
    {
      id: "ext-clip",
      name: "Clip to Notes",
      description: "Save pages and highlights",
      enabled: true,
      siteAccess: "on-click",
      grantedHosts: [],
    },
  ];

  async status() {
    return {
      running: false,
      version: "mock",
      drm: "unavailable",
      capabilities: ["owner-tabs", "falcon-ua", "persistent-cookies"],
    };
  }
  async restartDaemon() {}

  private applyFixture(tab: MockTab): void {
    const f = fixtureFor(tab.state.url);
    tab.state.title =
      tab.state.private && isBlankUrl(tab.state.url) ? "Private" : f.title;
    tab.state.readerAvailable = !!f.reader;
    tab.state.pwaInstallable = !!f.pwa;
    tab.state.trackersBlocked = f.trackers;
    tab.state.canGoBack = tab.index > 0;
    tab.state.canGoForward = tab.index < tab.stack.length - 1;
    tab.state.loading = false;
    tab.state.progress = 1;
  }

  private record(tab: MockTab): void {
    if (tab.state.private || isBlankUrl(tab.state.url)) return; // invariant
    const f = fixtureFor(tab.state.url);
    this.historyLog.unshift({
      url: tab.state.url,
      title: tab.state.title,
      visitedAt: Date.now(),
    });
    if (f.trackers > 0 || f.cookies > 0) {
      this.trackerEvents.push({
        host: hostOf(tab.state.url),
        blocked: f.trackers,
        cookiesBlocked: f.cookies,
      });
    }
  }

  async tabs() {
    return {
      tabs: [...this.tabsMap.values()].map((t) => ({ ...t.state })),
      activeId: this.activeId,
    };
  }

  async openTab(url: string, opts?: { private?: boolean }): Promise<TabState> {
    const tab: MockTab = {
      state: {
        id: nextId("tab"),
        owner: this.owner,
        url,
        title: "",
        private: !!opts?.private,
        loading: false,
        progress: 1,
        canGoBack: false,
        canGoForward: false,
        zoom: 1,
        readerAvailable: false,
        pwaInstallable: false,
        trackersBlocked: 0,
        fullscreen: false,
      },
      stack: [url],
      index: 0,
    };
    this.applyFixture(tab);
    this.tabsMap.set(tab.state.id, tab);
    this.activeId = tab.state.id;
    this.record(tab);
    return { ...tab.state };
  }

  async closeTab(id: string): Promise<void> {
    // Private tab state (stack, storage) dies with the map entry.
    this.tabsMap.delete(id);
    if (this.activeId === id) {
      const rest = [...this.tabsMap.keys()];
      this.activeId = rest[rest.length - 1] ?? null;
    }
  }

  async activate(id: string): Promise<void> {
    if (this.tabsMap.has(id)) this.activeId = id;
  }

  private get(id: string): MockTab {
    const t = this.tabsMap.get(id);
    if (!t) throw new Error("no such tab: " + id);
    return t;
  }

  async navigate(id: string, url: string): Promise<TabState> {
    const tab = this.get(id);
    tab.stack = tab.stack.slice(0, tab.index + 1);
    tab.stack.push(url);
    tab.index++;
    tab.state.url = url;
    this.applyFixture(tab);
    this.record(tab);
    return { ...tab.state };
  }

  async back(id: string): Promise<TabState> {
    const tab = this.get(id);
    if (tab.index > 0) {
      tab.index--;
      tab.state.url = tab.stack[tab.index];
      this.applyFixture(tab);
    }
    return { ...tab.state };
  }
  async forward(id: string): Promise<TabState> {
    const tab = this.get(id);
    if (tab.index < tab.stack.length - 1) {
      tab.index++;
      tab.state.url = tab.stack[tab.index];
      this.applyFixture(tab);
    }
    return { ...tab.state };
  }
  async reload(id: string): Promise<TabState> {
    const tab = this.get(id);
    this.applyFixture(tab);
    return { ...tab.state };
  }
  async zoom(id: string, factor: number): Promise<TabState> {
    const tab = this.get(id);
    tab.state.zoom = clampZoom(factor);
    return { ...tab.state };
  }
  async find(id: string, text: string) {
    const tab = this.get(id);
    const f = fixtureFor(tab.state.url);
    const matches = countMatches([f.title, ...f.paragraphs].join("\n"), text);
    return { matches, active: matches > 0 ? 1 : 0 };
  }

  async pageContent(id: string): Promise<PageContent | null> {
    const tab = this.tabsMap.get(id);
    if (!tab) return null;
    const f = fixtureFor(tab.state.url);
    const content: PageContent = {
      kind: f.kind,
      title: f.title,
      siteName: f.siteName,
      paragraphs: f.paragraphs,
      banner: f.banner,
    };
    if (f.kind === "search") {
      const q = decodeURIComponent(tab.state.url.split("q=")[1] ?? "");
      content.results = [
        {
          title: "The web, native at last — The Sevyn Journal",
          url: "https://journal.sevyn.app",
          snippet:
            "Safari's engine lineage, SevynOS manners: the page as a native texture.",
        },
        {
          title: "Tokrah",
          url: "https://tokrah.app",
          snippet: "Creators keep 55% of every coin. Installable web app.",
        },
        {
          title: q + " — Sevyn",
          url: "https://sevyn.app/blog",
          snippet: "Inside Genesis: compositing at 60fps.",
        },
      ];
    }
    return content;
  }

  async history() {
    return [...this.historyLog];
  }
  async clearHistory() {
    const n = this.historyLog.length;
    this.historyLog = [];
    return n;
  }
  async bookmarks() {
    return [...this.bookmarkList];
  }
  async addBookmark(url: string, title: string) {
    if (!this.bookmarkList.some((b) => b.url === url)) {
      this.bookmarkList.push({ id: nextId("bm"), title: title || hostOf(url), url });
    }
    return [...this.bookmarkList];
  }
  async removeBookmark(id: string) {
    this.bookmarkList = this.bookmarkList.filter((b) => b.id !== id);
    return [...this.bookmarkList];
  }
  async readingList() {
    return [...this.reading];
  }
  async addReading(url: string) {
    const f = fixtureFor(url);
    if (!this.reading.some((r) => r.url === url)) {
      this.reading.unshift({
        id: nextId("rl"),
        title: f.title,
        url,
        minutes: f.reader?.minutes ?? 3,
        read: false,
      });
    }
    return [...this.reading];
  }
  async removeReading(id: string) {
    this.reading = this.reading.filter((r) => r.id !== id);
    return [...this.reading];
  }
  async reader(id: string): Promise<ReaderArticle | null> {
    const tab = this.tabsMap.get(id);
    if (!tab) return null;
    return fixtureFor(tab.state.url).reader ?? null;
  }
  async privacyReport() {
    return aggregatePrivacy(this.trackerEvents, 7);
  }

  async downloads(): Promise<Download[]> {
    // Advance in-flight downloads a step per read (mock progress).
    for (const d of this.downloadList) {
      if (d.state === "downloading" && d.bytesTotal) {
        d.bytesDone = Math.min(d.bytesTotal, d.bytesDone + 3.1 * 1024 * 1024);
        if (d.bytesDone >= d.bytesTotal) {
          d.state = "done";
          d.scanned = true;
          d.path = "~/Downloads/" + d.filename;
        }
      }
    }
    return this.downloadList.map((d) => ({ ...d }));
  }
  async cancelDownload(id: string) {
    const d = this.downloadList.find((x) => x.id === id);
    if (d && d.state === "downloading") d.state = "cancelled";
    return this.downloadList.map((x) => ({ ...x }));
  }

  async extensions() {
    return this.extensionList.map((e) => ({ ...e, grantedHosts: [...e.grantedHosts] }));
  }
  async setExtensionEnabled(id: string, enabled: boolean) {
    const e = this.extensionList.find((x) => x.id === id);
    if (e) e.enabled = enabled;
    return this.extensions();
  }
  async grantExtensionSite(id: string, host: string) {
    const e = this.extensionList.find((x) => x.id === id);
    if (e && host && !e.grantedHosts.includes(host)) {
      e.grantedHosts.push(host);
      e.siteAccess = "granted-sites";
    }
    return this.extensions();
  }
  async revokeExtensionSite(id: string, host: string) {
    const e = this.extensionList.find((x) => x.id === id);
    if (e) e.grantedHosts = e.grantedHosts.filter((h) => h !== host);
    return this.extensions();
  }

  async pwaManifest(id: string): Promise<PwaManifest | null> {
    const tab = this.tabsMap.get(id);
    if (!tab) return null;
    return fixtureFor(tab.state.url).pwa ?? null;
  }
  async pwaInstall(id: string) {
    const m = await this.pwaManifest(id);
    if (!m) throw new Error("not-installable");
    return { id: "pwa-" + hostOf(m.startUrl), name: m.name };
  }

  // No fixture page asks for files, so the picker never opens in
  // preview — and a resolve here would be a fake success, so it
  // throws instead of pretending a page received anything.
  async fileChoosers(): Promise<FileChooserRequest[]> {
    return [];
  }
  async resolveFileChooser(): Promise<FileChooserRequest[]> {
    throw new Error("Engine preview — file uploads need sevyn-webd; nothing was sent.");
  }

  // No fixture page runs a passkey ceremony, and resolving one
  // here would fake a credential — refuse instead.
  async passkeyRequests(): Promise<PasskeyRequest[]> {
    return [];
  }
  async resolvePasskey(): Promise<PasskeyRequest[]> {
    throw new Error("Engine preview — passkeys need sevyn-webd; nothing was signed.");
  }

  // Static mirror of the curated catalog so the dev preview can
  // render the Web apps cards. The daemon's list is authoritative
  // in production; installing from preview is refused, never faked.
  async pwaCatalog(): Promise<PwaCatalogApp[]> {
    return MOCK_PWA_CATALOG.map((a) => ({ ...a }));
  }
  async pwaCatalogInstall(): Promise<{ id: string; name: string }> {
    throw new Error(
      "Engine preview — catalog installs need sevyn-webd; nothing was installed.",
    );
  }
}

const MOCK_PWA_CATALOG: PwaCatalogApp[] = [
  {
    key: "office",
    id: "pwa-office",
    name: "Microsoft 365 Office",
    description:
      "Word, Excel and PowerPoint on the web — documents open in your Microsoft account.",
    category: "Productivity",
    startUrl: "https://www.office.com/",
    host: "www.office.com",
    color: "#d83b01",
    glyph: "O",
    display: "standalone",
    webApp: true,
  },
  {
    key: "youtube",
    id: "pwa-youtube",
    name: "YouTube",
    description: "Videos, subscriptions and live streams from youtube.com.",
    category: "Entertainment",
    startUrl: "https://www.youtube.com/",
    host: "www.youtube.com",
    color: "#ff0000",
    glyph: "▶",
    display: "standalone",
    webApp: true,
  },
  {
    key: "facebook",
    id: "pwa-facebook",
    name: "Facebook",
    description: "Feed, groups, events and Marketplace from facebook.com.",
    category: "Social",
    startUrl: "https://www.facebook.com/",
    host: "www.facebook.com",
    color: "#1877f2",
    glyph: "f",
    display: "standalone",
    webApp: true,
  },
  {
    key: "instagram",
    id: "pwa-instagram",
    name: "Instagram",
    description: "Feed, reels and messages from instagram.com.",
    category: "Social",
    startUrl: "https://www.instagram.com/",
    host: "www.instagram.com",
    color: "#e1306c",
    glyph: "◎",
    display: "standalone",
    webApp: true,
  },
  {
    key: "whatsapp",
    id: "pwa-whatsapp",
    name: "WhatsApp",
    description: "WhatsApp Web — chats linked to the WhatsApp account on your phone.",
    category: "Social",
    startUrl: "https://web.whatsapp.com/",
    host: "web.whatsapp.com",
    color: "#25d366",
    glyph: "✆",
    display: "standalone",
    webApp: true,
  },
  {
    key: "x",
    id: "pwa-x",
    name: "X",
    description: "Posts, messages and live audio from x.com.",
    category: "Social",
    startUrl: "https://x.com/",
    host: "x.com",
    color: "#000000",
    glyph: "𝕏",
    display: "standalone",
    webApp: true,
  },
];
