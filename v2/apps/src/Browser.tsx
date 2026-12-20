// SevynOS v2 M13 — the Browser system app.
//
// The RN shell on top of Chromium: tabs + address bar in this window,
// the page itself renders in Chromium's own Wayland window, launched
// chromeless with --app=<url> as a content window paired with this
// one — SevynOS chrome is the only chrome. Chromium runs as a real
// Wayland client (--ozone-platform=wayland); GPU is attempted first,
// with a software fallback when CDP stays silent. Everything here
// goes through `sevyn browser ...` (cli.exec permission) over CDP —
// the app never touches Chromium directly. Closing the app kills
// Chromium with it: appd's browser_quit_best_effort (M13) stops it
// on every close path, now that the in-app X is gone (S2). The app
// logs markers the harness reads off the serial:
//   BROWSER tabs <n>                    (after every refresh)
//   BROWSER open title=<t> url=<u>      (after `browser open` settles)
//   BROWSER activate id=<id>            (after `browser activate`)
//   BROWSER gpu=yes|fallback            (after every refresh, from `browser status`)
//   BROWSER embedded yes <rect>         (after a confirmed embed)
//   BROWSER embed failed <msg>          (when adoption is refused)
//   BROWSER embedded died               (a refresh found embedded: no
//                                        after a confirmed embed —
//                                        Chromium died, the content
//                                        area empties)
// The page rendering itself is proven by the harness screendump
// (Chromium's window shows the page), not by this app.
//
// Multi-tab (2026-11-29, bug 4): each tab is its own Chromium
// --app instance (the CLI's `browser open-tab`, one port + profile
// dir per tab — PUT /json/new would open a new top-level normal
// Chrome window, not a tab in the --app window). "+" opens a real
// new tab, switching activates that tab's instance through the CLI
// and adopts it in the WebView (tabId prop), closing a tab stops
// only its instance and the app activates a neighbour. The WebView
// shows the active tab; its history resets on a switch (see
// webview.js).
//
// The content area is a <WebView> (v2/rn/renderer/webview.js): it
// owns the open / settle / embed / release lifecycle and measures
// its own rect — the old 152 px chrome constant is gone as a
// hardcoded rect. The settle / rect / embed lifecycle that used to
// live in go() / reportEmbed() / settleOpenedTab() here now lives
// in the component; this app keeps the tab strip, the address bar,
// the status bar, and the BROWSER markers (logged from the
// component's onNavigationStateChange / onEmbedStateChange and from
// refresh(), with identical text and semantics). Stage 5 (embedding):
// the WebView reports its content rect to this app's host — `sevyn
// browser embed-app browser <x> <y> <w> <h>` — and the host adopts
// Chromium into that rect through the Genesis compositor (bridge
// v1). Until adoption confirms, the content area shows a
// placeholder; on failure it shows the failure (not a blank area)
// and the page stays drivable over CDP.
//
// Chrome (macOS Safari look, redesign 2026-12-07): the compositor
// frame draws the title bar in the app colour (S2 removed the app's
// own title bar); the toolbar sits ABOVE the tab strip (Kevon's
// approved revision, 2026-12-07 15:26 EST — toolbar first, then the
// tab strip below it); the status bar is LAST, at the bottom
// (mockup order). A blank tab shows the Safari Start Page
// (Favorites, Suggestions, Privacy Report — see start-page.tsx).
// Both modes exist (browser-palette.ts): the mode comes from `sevyn
// settings get mode`, dark default. 3-tier elevation — page →
// toolbar surface → field — with explicit 1px borders (the host
// painter has no stroke op, so a border is an outer View in the
// border colour around an inner View inset by 1px; see the tab /
// pill / status-bar wrappers below). The geometry the harnesses pin
// is NOT part of the look and must not move with it:
//   - frame title bar 40px, background Sevyn.appColor (#0ea5e9):
//     the compositor draws it (S2); m5/m9/m13 find the Browser
//     window by scanning for that colour (findWindowHeader), so
//     the bar can never go neutral.
//   - toolbar 44px FIRST; tab strip 36px below it; content;
//     status bar 28px LAST. Total chrome 108px, unchanged — only
//     its distribution around the content moved (the status bar
//     used to sit third, above the content).
//   - the address pill is centred, max 480 wide: at the 800px
//     launch width it spans x160..640, so the m5/m13 click at
//     header.left + 200 (header.top + 22, input centred in the
//     first 44px row) lands in the field.
//   - tab strip: pill tabs 28px / radius 8 / max 150px; the active
//     tab is a field fill with a 1px border and headline-13-bold
//     text, an inactive tab is transparent with body-13 secondary
//     text; both take the hover fill. A tab's icon is a 14px
//     favicon dot (radius 4), not an emoji. A second "+" sits at
//     the end of the tab strip (y ~48 in e2e coords — inside the
//     OLD tapPlus band, so tapPlus scopes to the toolbar band
//     only). Tab close is 20x20 right of the 13px title
//     (app-e2e tapTabClose); shortTitle truncates to 18 chars.
//   - the WebView's first-embed rect in the e2e harness (800x500,
//     mock yoga) is 0,96,800x376 — toolbar 44 + tab strip 36 +
//     the 16px title block above it, status bar 28 below; once the
//     embed confirms the title hides and the rect becomes
//     0,80,800x392 (app-e2e pins both embed-app commands). The
//     mock measures the title block at 16px (it ignores a Text
//     leaf's own paddingTop); on-device the title is 32px, so the
//     device rect is ~0,112,800x360 — the harness pin is the mock
//     value, not the device one.
//   - status bar 28px keeps the active tab's URL as text
//     (app-e2e asserts it on mount, when the address field is
//     still empty). It is DIAGNOSTIC ONLY (Kevon, 2026-12-07):
//     kept to watch the embedded status, and REMOVED once the
//     browser works as intended — nothing else is designed around
//     it or depends on it. While it exists, a dead embed reads
//     `embedded: died` there (see embedDied below), not `no`.
// Back/forward/reload drive the WebView's own history (goBack/
// goForward/reload via ref); the back button works on first
// navigation from the Start Page — the WebView seeds its history
// with the start-page entry when it mounts from one (see
// webview.js), and a settled blank URL clears the pending source
// so the Start Page shows again. Share copies the current URL to
// the clipboard (Safari's share sheet does not exist yet).
// Keyboard shortcuts (Ctrl+T new tab, Ctrl+L focus address, Ctrl+W
// close tab, Ctrl+C copy URL) go through the renderer's app key
// handler slot (setAppKeyHandler): the host holds ONE onKey
// handler (the renderer's), so this app must NEVER call
// Sevyn.onKey itself — that would replace the renderer's handler
// and break focus + TextInput keys. The slot runs after the
// focused TextInput had its chance, so Ctrl+C in the address field
// still copies the selection; with nothing focused, Ctrl+C copies
// the current URL. Ctrl+L refocuses the address field by remounting
// it (key bump): unmounting the focused input clears the
// renderer's focus and the autoFocus input takes it back on the
// next present, with the whole address selected.
// Hover feedback on the 28x28 controls + tabs: the renderer has
// no hover state for Pressables, so the app tracks the pointer
// itself (subscribePointerMove) and hit-tests the registered
// control rects. Pressed uses the same fill (stateStyle: pressed
// IS the hover fill — no separate pressed token exists), so a
// control shows the fill while hovered, including during a click.
// Embed death gets a structured crash-recovery state: the WebView
// renders the fallback (icon + diagnostic + retry) and reports
// `crashed` through onEmbedStateChange; this app keeps the died
// URL (embedDied) for the status bar and drives the WebView's
// synchronous death check from refresh(), so the fallback renders
// deterministically instead of waiting for the 2 s poll tick.
// There is no Home button in this toolbar (there never was one in
// this code — the ⌂ was already gone) and the mockup has none
// either; Home stays reachable via Start Page / new tab. The
// Reload button is the mockup's (the WebView already exposed
// reload()); the lock in the address pill is drawn from Views
// (the stack has no lock glyph and the painter has no stroke op).

import * as React from "react";
import { View, Text, Pressable, TextInput } from "./host";
import { runCli, parseField } from "./cli";
import { getOpenFile, subscribeOpenFile } from "./open-file";
import { WebView } from "../../rn/renderer/webview";
import type {
  WebViewEmbedState,
  WebViewHandle,
  WebViewNavigationState,
} from "../../rn/renderer/webview";
import {
  setAppKeyHandler,
  subscribePointerMove,
  subscribePointerUp,
} from "../../rn/renderer/sevyn-renderer";
import { paletteFor } from "./browser-palette";
import { typeStyle, useTheme } from "./theme";
import { StartPage } from "./start-page";
import { action, declareActions, param, ActionError } from "@sevynos/agent";

type Tab = { id: string; title: string; url: string };

function parseTabs(out: string): Tab[] {
  const tabs: Tab[] = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith("TAB ")) continue;
    const parts = line.slice(4).split("\t");
    if (parts.length >= 3) tabs.push({ id: parts[0], title: parts[1], url: parts[2] });
  }
  return tabs;
}

// Parse the "tab: <id>\t<title>\t<url>" line from `browser
// open-tab` output — the new tab's id, which the WebView adopts
// from the tabId prop (no `browser open` call, so the current tab
// is never replaced).
function parseTabLine(out: string): Tab | null {
  for (const line of out.split("\n")) {
    if (!line.startsWith("tab: ")) continue;
    const parts = line.slice(5).split("\t");
    if (parts.length >= 3) return { id: parts[0], title: parts[1], url: parts[2] };
  }
  return null;
}

function normalizeUrl(raw: string): string {
  const url = raw.trim();
  if (url === "") return "";
  // about:blank is a real scheme, not a bare host — keep it
  // literal (the CLI's normalize_url and the WebView's
  // normalizeUrl have the same guard); mangling it to
  // https://about:blank would navigate the active tab to a dead
  // host instead of a blank page.
  if (url === "about:blank") return url;
  if (url.includes("://")) return url;
  return "https://" + url;
}

/**
 * A file:// URL for a local path. Each segment is encoded, so a
 * space (or "#" or "?") in a file name survives the CLI's argument
 * split and Chromium decodes it back.
 */
function fileUrl(path: string): string {
  return "file://" + path.split("/").map(encodeURIComponent).join("/");
}

function shortTitle(title: string): string {
  if (title === "") return "(untitled)";
  return title.length > 18 ? title.slice(0, 17) + "…" : title;
}

// The favicon dot's colour: a deterministic stand-in for the
// site's favicon (there is no favicon fetch yet) — the hostname
// hashes into six brand-ish colours; a blank tab takes the accent
// fill, like the mockup's Start Page tab.
const FAVICON_COLORS = ["#5B5BD6", "#0EA5E9", "#0EA5A5", "#FF6B4A", "#E84A7A", "#22C55E"];

function faviconColor(url: string, accentFill: string): string {
  if (url === "" || url === "about:blank" || url === "chrome://newtab/") {
    return accentFill;
  }
  let h = 0;
  for (let i = 0; i < url.length; i++) h = (h * 31 + url.charCodeAt(i)) >>> 0;
  return FAVICON_COLORS[h % FAVICON_COLORS.length];
}

// Parse an `embedded:` line from `browser status` / `browser
// embed` output: "embedded: yes 0,148,800x352" or "embedded: no".
// Null when the output carries no embedded line at all (an old
// CLI, or a status that never reached the host) — the caller
// leaves the state alone then, rather than inventing one.
function parseEmbedded(out: string): { state: "yes" | "no"; rect: string } | null {
  const m = out.match(/embedded: (yes|no)(?: ([0-9]+,[0-9]+,[0-9]+x[0-9]+))?/);
  if (!m) return null;
  return { state: m[1] as "yes" | "no", rect: m[2] ?? "" };
}

// Typed actions (A3): the component registers its own navigate /
// closeTab here each render — an agent invoke runs the exact code
// the address pill and tab strip run. close_tab is sensitive, not
// routine: closing a tab can lose a half-filled form or a playing
// video, so it asks first; it is not destructive (history keeps
// the page reachable).
interface BrowserAgentBridge {
  openUrl(url: string): Promise<Record<string, unknown>>;
  searchWeb(query: string): Promise<Record<string, unknown>>;
  closeTab(tabId?: string): Promise<Record<string, unknown>>;
  state(): Record<string, unknown>;
}
let browserAgentBridge: BrowserAgentBridge | null = null;

function browserBridge(): BrowserAgentBridge {
  if (browserAgentBridge === null) {
    throw new ActionError("not_ready", "Browser is still starting up.");
  }
  return browserAgentBridge;
}

declareActions({
  description: "Browser — open pages, search the web, manage tabs.",
  state: () =>
    browserAgentBridge !== null ? browserAgentBridge.state() : { tabs: [], activeTabId: null },
  actions: [
    action("open_url", {
      description: "Open a web page in the active tab",
      risk: "routine",
      foreground: true,
      params: {
        url: param.string({ required: true, maxLength: 2048, describe: "The address to open" }),
      },
      run: ({ url }) => browserBridge().openUrl(String(url)),
    }),
    action("search_web", {
      description: "Search the web",
      risk: "routine",
      foreground: true,
      params: {
        query: param.string({ required: true, maxLength: 500, describe: "What to search for" }),
      },
      run: ({ query }) => browserBridge().searchWeb(String(query)),
    }),
    action("close_tab", {
      description: "Close a browser tab",
      risk: "sensitive",
      params: {
        tabId: param.string({ maxLength: 128, describe: "Tab to close; defaults to the active tab" }),
      },
      run: ({ tabId }) =>
        browserBridge().closeTab(
          typeof tabId === "string" && tabId !== "" ? tabId : undefined,
        ),
    }),
  ],
});

export function Browser(): React.ReactElement {
  const [tabs, setTabs] = React.useState<Tab[]>(() => {
    const { code, out } = runCli("sevyn browser tabs");
    const found = code === 0 ? parseTabs(out) : [];
    Sevyn.log("BROWSER tabs " + found.length);
    return found;
  });
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const [address, setAddress] = React.useState("");
  const [version, setVersion] = React.useState("");
  const [gpu, setGpu] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  // Stage 5 adoption state: "yes <rect>" once the host confirms
  // the embed, "no" when the host says nothing is adopted, null
  // before the first embed attempt. Driven by the WebView's
  // onEmbedStateChange; refresh() below still reads it from
  // `browser status` for the died transition. The failure text
  // itself lives in the WebView (it renders it as its children),
  // so there is no embedError state here any more.
  const [embedded, setEmbedded] = React.useState<string | null>(null);
  // The URL whose embed died, once a confirmed embed is found
  // dead (refresh()'s yes→no transition, or the WebView's crashed
  // report): the status bar reads `embedded: died` while this is
  // set, and it clears on the next confirmed embed or navigation.
  // Structured crash-recovery state — the fallback UI itself lives
  // in the WebView (icon + diagnostic + retry); this is the app's
  // record of the death, for the diagnostic strip.
  const [embedDied, setEmbedDied] = React.useState<string | null>(null);
  // The WebView's source: go() sets it, the component opens it.
  const [source, setSource] = React.useState<{ uri: string } | null>(null);
  // Safari chrome palette for the system mode + accent (read once
  // on mount; a mode change in Settings applies on the next launch).
  const { mode, accent } = useTheme();
  const palette = paletteFor(mode, accent);
  const [canGoBack, setCanGoBack] = React.useState(false);
  const [canGoForward, setCanGoForward] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const webViewRef = React.useRef<WebViewHandle | null>(null);
  // The last embedded state, for the yes→no transition in
  // refresh() (Chromium died): state alone cannot tell a fresh
  // "no" from a death.
  const embeddedRef = React.useRef<string | null>(null);
  embeddedRef.current = embedded;
  // The last URL a BROWSER open marker was logged for: the
  // WebView reports the settled state once per navigation, and the
  // marker fires once per URL (the old go() logged it from the
  // opened tab, then again from the settle when no tab line came
  // back — never twice for the same URL).
  const lastLoggedUrlRef = React.useRef<string | null>(null);
  // Ctrl+L focus: bumping the address field's key remounts it
  // (see the shortcuts effect below); addressSelectAll selects
  // the whole address on that remount.
  const [addressFocusKey, setAddressFocusKey] = React.useState(0);
  const [addressSelectAll, setAddressSelectAll] = React.useState(false);
  // Hover feedback: the id of the hovered chrome control, or null.
  // The renderer has no hover state for Pressables, so the app
  // tracks the pointer itself — see the pointer effect below.
  const [hovered, setHovered] = React.useState<string | null>(null);
  const hoveredRef = React.useRef<string | null>(null);
  // Chrome control instances, by hover id, for hit-testing on
  // pointer moves (measured through their measureInWindow).
  const controlInstances = React.useRef(new Map<string, unknown>());

  function refresh(): Tab[] {
    const { code, out } = runCli("sevyn browser tabs");
    const found = code === 0 ? parseTabs(out) : [];
    setTabs(found);
    Sevyn.log("BROWSER tabs " + found.length);
    const st = runCli("sevyn browser status");
    if (st.code === 0) {
      const v = parseField(st.out, "version");
      if (v) setVersion(v);
      const g = parseField(st.out, "gpu");
      if (g) {
        setGpu(g);
        Sevyn.log("BROWSER gpu=" + g);
      }
    }
    // The embedded line is parsed regardless of the exit code:
    // when Chromium is dead `browser status` exits 1 and still
    // prints "running: no" + "embedded: no" — that is exactly the
    // chromium_died signal, and the content area must empty on
    // this refresh, not on the next user action.
    const emb = parseEmbedded(st.out);
    if (emb) {
      if (
        emb.state === "no" &&
        embeddedRef.current !== null &&
        embeddedRef.current.startsWith("yes")
      ) {
        Sevyn.log("BROWSER embedded died");
        setEmbedDied(found.find((t) => t.id === activeId)?.url ?? "");
        // Drive the WebView's synchronous death check: its 2 s
        // poll is only the backstop — this makes the structured
        // crash fallback render deterministically, on this
        // refresh, instead of on the next poll tick.
        void webViewRef.current?.checkEmbedded?.();
      }
      if (emb.state === "yes") setEmbedDied(null);
      setEmbedded(emb.state === "yes" ? "yes " + emb.rect : "no");
    }
    return found;
  }

  // The WebView settled a navigation: track its tab, refresh the
  // strip, and log the open marker once per URL (with the settled
  // title — the old go() logged the possibly-empty open-time title,
  // the settle path logged the settled one; the marker text and
  // once-per-navigation semantics are unchanged). An open failure
  // is shown by the WebView itself as its failure text, so it is
  // not mirrored into the error line below. A settled BLANK url
  // clears the pending source: the tab is showing the blank page
  // again (Back to the seeded start-page entry, or a fresh blank
  // tab), so the Start Page shows instead of a stale address.
  function handleNav(state: WebViewNavigationState): void {
    if (state.loading) return;
    setCanGoBack(state.canGoBack);
    setCanGoForward(state.canGoForward);
    if (state.tabId) setActiveId(state.tabId);
    if (!state.url || state.error) return;
    if (
      state.url === "" ||
      state.url === "about:blank" ||
      state.url === "chrome://newtab/"
    ) {
      setSource(null);
    }
    refresh();
    if (lastLoggedUrlRef.current !== state.url) {
      lastLoggedUrlRef.current = state.url;
      Sevyn.log("BROWSER open title=" + state.title + " url=" + state.url);
    }
  }

  // The WebView's embed state changed: drive the status-bar segment
  // and log the embed markers (the old reportEmbed() logged them
  // from the same transitions). A crashed report records the died
  // URL for the status bar; a confirmed embed clears it.
  function handleEmbed(state: WebViewEmbedState): void {
    if (state.embedded && state.embedded.startsWith("yes")) {
      setEmbedded(state.embedded);
      setEmbedDied(null);
      Sevyn.log("BROWSER embedded yes " + state.embedded.slice(4));
      return;
    }
    if (state.embedded === "no") {
      setEmbedded("no");
      if (state.crashed) {
        setEmbedDied(active?.url ?? "");
      }
      if (state.error) {
        Sevyn.log("BROWSER embed failed " + state.error);
      }
    }
  }

  // Navigate the active tab to a URL: the address bar and the
  // start page (Favorites/Suggestions) share this path. The WebView
  // opens the URL, settles the tab, and embeds the page into its
  // own rect; handleNav logs the open marker.
  function navigateTo(raw: string): void {
    const url = normalizeUrl(raw);
    if (url === "") return;
    setError(null);
    setEmbedDied(null);
    setSource({ uri: url });
    setAddress(url);
  }

  function go(): void {
    navigateTo(address);
  }

  function goBack(): void {
    if (!canGoBack) return;
    void webViewRef.current?.goBack();
  }

  function goForward(): void {
    if (!canGoForward) return;
    void webViewRef.current?.goForward();
  }

  function reload(): void {
    if (showStartPage || active === null) return;
    void webViewRef.current?.reload();
  }

  // Share (Safari's share sheet does not exist yet): copy the
  // current page's URL to the clipboard. The clipboard entry point
  // is not on the app's Sevyn typing — reach it through a guarded
  // cast, the way the renderer does (Sevyn.clipboardWrite).
  // Returns true when a URL was copied (the Ctrl+C shortcut
  // reports false when there is nothing to copy).
  function share(): boolean {
    const url =
      active && active.url !== "about:blank" && active.url !== "chrome://newtab/"
        ? active.url
        : "";
    if (url === "") return false;
    const host = Sevyn as unknown as {
      clipboardWrite?: (text: string) => void;
    };
    if (typeof host.clipboardWrite !== "function") return false;
    host.clipboardWrite(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
    return true;
  }

  // Open a local file (an image, a PDF, a page from Files) in
  // Chromium: the WebView opens the file:// URL through
  // `browser open` and Chromium renders it.
  function openPath(path: string): void {
    const url = fileUrl(path);
    setError(null);
    setEmbedDied(null);
    setSource({ uri: url });
    setAddress(url);
  }

  // Open-with: a file launched from Files (Sevyn.openFile at launch,
  // or an EVENT OPEN while already running) opens here.
  React.useEffect(() => {
    const initial = getOpenFile();
    if (initial !== null) openPath(initial);
    subscribeOpenFile((p) => openPath(p));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function activate(tab: Tab): void {
    setError(null);
    setEmbedDied(null);
    const { code } = runCli("sevyn browser activate " + tab.id);
    if (code !== 0) {
      setError("could not activate " + tab.title);
      return;
    }
    setActiveId(tab.id);
    setAddress(tab.url);
    // The WebView adopts this tab (tabId prop + source) — the
    // #216 gap was that switching never updated the WebView's
    // session, so the content kept showing the old tab.
    setSource({ uri: tab.url });
    Sevyn.log("BROWSER activate id=" + tab.id);
  }

  function newTab(): void {
    setError(null);
    setEmbedDied(null);
    // "+" opens a real new tab: a fresh --app instance (the CLI's
    // `browser open-tab`) that becomes the active tab. The WebView
    // adopts it from the tabId prop — no `browser open` call, so
    // the current tab is never replaced. The address bar is
    // cleared (as before) so the user can type.
    const { code, out } = runCli("sevyn browser open-tab about:blank");
    if (code !== 0) {
      setError("could not open a new tab");
      return;
    }
    refresh();
    const tab = parseTabLine(out);
    if (tab) {
      // Fast start: the tab line names the new tab — adopt it.
      setActiveId(tab.id);
      setAddress("");
      setSource({ uri: "about:blank" });
      return;
    }
    // Slow start: the instance is still starting (no tab line
    // yet). The new instance is already the active one (the
    // launch wrote the state file), so drive it through the
    // WebView: with no tabId it navigates via `browser open
    // about:blank`, which targets the active (new) instance and
    // settles on its blank tab; handleNav picks the tab id up
    // from the settle and the strip refreshes.
    setActiveId(null);
    setAddress("");
    setSource({ uri: "about:blank" });
  }

  function closeTab(tab: Tab): void {
    const { code } = runCli("sevyn browser close " + tab.id);
    if (code !== 0) {
      setError("could not close " + tab.title);
      return;
    }
    const found = refresh();
    if (activeId === tab.id) {
      if (found.length === 0) {
        // No tabs left: clear the view.
        setActiveId(null);
        setAddress("");
        setSource(null);
        return;
      }
      // The CLI's close does not pick a next tab — the app does:
      // activate the first remaining tab and show it (the WebView
      // adopts it from the tabId prop).
      const next = found[0];
      const act = runCli("sevyn browser activate " + next.id);
      if (act.code !== 0) {
        setError("could not activate " + next.title);
        return;
      }
      setActiveId(next.id);
      setAddress(next.url);
      setSource({ uri: next.url });
    }
  }

  const active = tabs.find((t) => t.id === activeId) ?? tabs[0] ?? null;

  // Typed-actions bridge (A3), refreshed each render — the same
  // declaration as the Fabric Browser (manifest parity), handlers
  // through this copy's navigateTo/closeTab.
  browserAgentBridge = {
    state: () => ({
      tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url })),
      activeTabId: active?.id ?? null,
    }),
    openUrl: async (url: string) => {
      navigateTo(url);
      return { opened: normalizeUrl(url) };
    },
    searchWeb: async (query: string) => {
      navigateTo("https://duckduckgo.com/?q=" + encodeURIComponent(query));
      return { searched: query };
    },
    closeTab: async (tabId?: string) => {
      const tab = tabId !== undefined ? tabs.find((t) => t.id === tabId) : active;
      if (!tab) throw new ActionError("not_found", "That tab is not open.");
      closeTab(tab);
      return { closed: tab.title || tab.url };
    },
  };

  // The Safari Start Page: the active tab is blank (about:blank,
  // which the tab list reports as chrome://newtab/) or there are no
  // tabs — AND there is no pending navigation to a real URL. The
  // second half matters: go() from the start page sets a real
  // source while the tab list still shows the blank tab, and the
  // WebView must mount then to open it — the tab list only refreshes
  // once the WebView settles. While the page shows, the WebView is
  // unmounted — a blank Chromium page must not adopt over it — so
  // the embed state reads "no" until the next navigation mounts
  // the WebView again.
  const isBlankUri = (u: string): boolean =>
    u === "" || u === "about:blank" || u === "chrome://newtab/";
  const showStartPage =
    (active === null || isBlankUri(active.url)) && isBlankUri(source?.uri ?? "");
  React.useEffect(() => {
    if (showStartPage) setEmbedded("no");
  }, [showStartPage]);

  // Back/forward/share are dead while the start page shows: the
  // WebView is unmounted, so there is no history and no URL.
  const backEnabled = !showStartPage && canGoBack;
  const forwardEnabled = !showStartPage && canGoForward;
  const shareEnabled = !showStartPage && active !== null && active.url !== "";
  const reloadEnabled = !showStartPage && active !== null;

  // App keyboard shortcuts (see the header comment): Ctrl+T new
  // tab, Ctrl+L focus address, Ctrl+W close tab, Ctrl+C copy URL.
  // Re-registered every render so the handler always closes over
  // the current tabs/active tab. The slot runs after the focused
  // TextInput had its chance — Ctrl+C in the address field still
  // copies the selection; with nothing focused it copies the URL.
  // Ctrl+L remounts the address field (key bump): unmounting the
  // focused input clears the renderer's focus and the autoFocus
  // input takes it back on the next present, with the whole
  // address selected.
  React.useEffect(() => {
    setAppKeyHandler((ev) => {
      if (!ev.pressed || !ev.ctrl || ev.shift || ev.alt || ev.super || ev.meta) {
        return false;
      }
      switch (ev.key) {
        case 20: // T — new tab.
          newTab();
          return true;
        case 38: // L — focus the address bar.
          setAddressSelectAll(true);
          setAddressFocusKey((k) => k + 1);
          return true;
        case 17: // W — close the active tab.
          if (!active) return false;
          closeTab(active);
          return true;
        case 46: // C — copy the current URL (only reached when no
          // TextInput is focused — the input owns Ctrl+C first).
          return share();
        default:
          return false;
      }
    });
    return () => setAppKeyHandler(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  // Hover feedback for the chrome controls (see the header
  // comment): the pointer position is hit-tested against the
  // registered control rects on every move; state only changes
  // when the hovered control changes, so moves do not re-render
  // every frame. A pointer-leave clears the hover.
  React.useEffect(() => {
    const unsubMove = subscribePointerMove((ev: { x: number; y: number }) => {
      let found: string | null = null;
      controlInstances.current.forEach((inst, id) => {
        if (found !== null) return;
        const measured = inst as unknown as {
          measureInWindow?: (
            cb: (x: number, y: number, w: number, h: number) => void,
          ) => void;
        };
        if (!measured || typeof measured.measureInWindow !== "function") return;
        // The hit test runs inside the callback: measureInWindow
        // invokes it synchronously, and a box variable assigned
        // there would not narrow for TypeScript (the outer `box`
        // still reads as null after the call).
        measured.measureInWindow((x, y, w, h) => {
          if (ev.x >= x && ev.x < x + w && ev.y >= y && ev.y < y + h) {
            found = id;
          }
        });
      });
      if (found !== hoveredRef.current) {
        hoveredRef.current = found;
        setHovered(found);
        return true;
      }
      return false;
    });
    const unsubUp = subscribePointerUp((ev: { left?: boolean }) => {
      if (!ev.left) return false;
      if (hoveredRef.current === null) return false;
      hoveredRef.current = null;
      setHovered(null);
      return true;
    });
    return () => {
      unsubMove();
      unsubUp();
    };
  }, []);

  // Register a chrome control's host instance for hover
  // hit-testing; the ref callback runs on mount/unmount. One
  // stable callback per id (a fresh callback every render would
  // detach + reattach every control on every render).
  const hoverRefCallbacks = React.useRef(new Map<string, (inst: unknown) => void>());
  function hoverRef(id: string): (inst: unknown) => void {
    let cb = hoverRefCallbacks.current.get(id);
    if (!cb) {
      cb = (inst: unknown) => {
        if (inst === null || inst === undefined) {
          controlInstances.current.delete(id);
        } else {
          controlInstances.current.set(id, inst);
        }
      };
      hoverRefCallbacks.current.set(id, cb);
    }
    return cb;
  }

  // The address pill's lock: drawn from Views (the stack has no
  // lock glyph and the painter has no stroke op) — a shackle
  // outline faked by a field-coloured hole punched in a solid
  // arch, over a solid body. `field` is the pill's fill, so the
  // hole blends into it.
  function lockIcon(): React.ReactElement {
    const lockColor = palette.textSecondary;
    return (
      <View
        style={{
          width: 14,
          height: 14,
          marginRight: 6,
          justifyContent: "flex-end",
          alignItems: "center",
        }}
      >
        <View
          style={{
            position: "absolute",
            left: 2,
            top: 0,
            width: 10,
            height: 8,
            borderRadius: 5,
            backgroundColor: lockColor,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: 4,
            top: 2,
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: palette.field,
          }}
        />
        <View
          style={{
            width: 12,
            height: 7,
            borderRadius: 2,
            backgroundColor: lockColor,
          }}
        />
      </View>
    );
  }

  // A 28x28 toolbar control (back / forward / reload / share /
  // new-tab): a text glyph on the hover fill when hovered, muted
  // when disabled. `glyphSize` is title1 (22pt) for the arrows and
  // the plus, title2 (17pt) for the share arrow.
  function toolbarControl(
    id: string,
    glyph: string,
    glyphSize: "title1" | "title2",
    enabled: boolean,
    onPress: () => void,
  ): React.ReactElement {
    return (
      <Pressable
        ref={hoverRef(id)}
        onPress={onPress}
        style={{
          width: 28,
          height: 28,
          borderRadius: 6,
          backgroundColor: hovered === id ? palette.hover : "transparent",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text
          style={{
            ...typeStyle(glyphSize),
            color: enabled ? palette.textPrimary : palette.textMuted,
            textAlign: "center",
          }}
        >
          {glyph}
        </Text>
      </Pressable>
    );
  }

  const embedSegment = embedDied ? "died" : embedded;

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "column",
        backgroundColor: palette.page,
      }}
    >
      {/* Toolbar FIRST (44px): back / forward / reload, centred
          address pill, share + new tab. */}
      <View
        style={{
          flexDirection: "row",
          height: 44,
          alignItems: "center",
          paddingLeft: 8,
          paddingRight: 8,
          // One continuous Safari toolbar with the tab strip below.
          // The address field is a centred pill (max 480 — see the
          // header comment for the m5/m13 click pin); back/forward
          // and share/new-tab are text glyphs, not the PNG symbols
          // (white glyphs — see the tab close below).
          backgroundColor: palette.toolbar,
        }}
      >
        {toolbarControl("back", "‹", "title1", backEnabled, goBack)}
        <View style={{ width: 8 }} />
        {toolbarControl("forward", "›", "title1", forwardEnabled, goForward)}
        <View style={{ width: 8 }} />
        {toolbarControl("reload", "↻", "title1", reloadEnabled, reload)}
        <View
          style={{
            flex: 1,
            alignItems: "center",
            marginLeft: 8,
            marginRight: 8,
          }}
        >
          <View
            style={{
              width: "100%",
              maxWidth: 480,
              height: 30,
              backgroundColor: palette.border,
              borderRadius: 9,
            }}
          >
            <View
              style={{
                height: 28,
                margin: 1,
                backgroundColor: palette.field,
                borderRadius: 8,
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: 12,
                paddingRight: 8,
              }}
            >
              {lockIcon()}
              <TextInput
                key={addressFocusKey}
                value={address}
                onChangeText={(v: string) => {
                  setAddress(v);
                  setAddressSelectAll(false);
                }}
                onSubmitEditing={go}
                // The pill reads "Start Page" on the start page —
                // as the placeholder, not the value: a forced value
                // would swallow typing (onChangeText would set the
                // address while the field kept showing "Start
                // Page"), and the placeholder yields to typing.
                placeholder={
                  showStartPage ? "Start Page" : "Search or enter website name"
                }
                autoFocus
                selection={
                  addressSelectAll ? { start: 0, end: address.length } : undefined
                }
                style={{
                  flex: 1,
                  height: 28,
                  backgroundColor: "transparent",
                  ...typeStyle("body"),
                  color: palette.textPrimary,
                }}
              />
            </View>
          </View>
        </View>
        <Pressable
          ref={hoverRef("share")}
          onPress={share}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            backgroundColor: hovered === "share" ? palette.hover : "transparent",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              ...typeStyle("title2"),
              color: shareEnabled ? palette.textSecondary : palette.textMuted,
              textAlign: "center",
            }}
          >
            {copied ? "✓" : "↗"}
          </Text>
        </Pressable>
        <View style={{ width: 8 }} />
        {toolbarControl("newtab", "+", "title1", true, newTab)}
      </View>
      {/* Tab strip BELOW the toolbar (36px): pill tabs + "+" at the
          end. The active tab's 1px border is the outer View in the
          border colour around an inner View inset by 1px (the
          painter has no stroke op); an inactive tab is transparent
          and takes the hover fill. */}
      <View
        style={{
          flexDirection: "row",
          height: 36,
          backgroundColor: palette.toolbar,
          alignItems: "center",
          paddingLeft: 8,
          paddingRight: 8,
        }}
      >
        {tabs.map((t) => {
          const isActive = t.id === (active && active.id);
          const isHovered = hovered === "tab:" + t.id;
          return (
            <View
              key={t.id}
              style={{
                height: 28,
                maxWidth: 150,
                // Safari tab: the active tab is a rounded rect on the
                // grey bar, ringed by the 1px border; an inactive tab
                // is the bar itself (transparent) until hovered.
                backgroundColor: isActive
                  ? palette.border
                  : isHovered
                    ? palette.hover
                    : "transparent",
                borderRadius: 8,
                marginRight: 6,
              }}
            >
              <Pressable
                ref={hoverRef("tab:" + t.id)}
                onPress={() => activate(t)}
                style={{
                  height: 26,
                  margin: 1,
                  backgroundColor: isActive ? palette.field : "transparent",
                  borderRadius: 7,
                  flexDirection: "row",
                  alignItems: "center",
                  paddingLeft: 7,
                  paddingRight: 3,
                }}
              >
                <View
                  style={{
                    width: 14,
                    height: 14,
                    borderRadius: 4,
                    backgroundColor: faviconColor(t.url, palette.accentText),
                  }}
                />
                <Text
                  style={{
                    ...(isActive ? typeStyle("headline") : typeStyle("body")),
                    color: isActive ? palette.textPrimary : palette.textSecondary,
                    marginLeft: 6,
                  }}
                >
                  {shortTitle(t.title)}
                </Text>
                <Pressable
                  ref={hoverRef("close:" + t.id)}
                  onPress={() => closeTab(t)}
                  style={{
                    width: 20,
                    height: 20,
                    backgroundColor:
                      hovered === "close:" + t.id ? palette.hover : "transparent",
                    borderRadius: 5,
                    justifyContent: "center",
                    alignItems: "center",
                    marginLeft: 4,
                  }}
                >
                  {/* Text, not the close symbol: the PNG symbols are
                      white glyphs (see icons/build_icons.py) and would
                      vanish on this light chrome. */}
                  <Text
                    style={{
                      ...typeStyle("body"),
                      color: palette.textSecondary,
                      textAlign: "center",
                    }}
                  >
                    ×
                  </Text>
                </Pressable>
              </Pressable>
            </View>
          );
        })}
        <Pressable
          ref={hoverRef("tabplus")}
          onPress={newTab}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            backgroundColor: hovered === "tabplus" ? palette.hover : "transparent",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              ...typeStyle("title1"),
              color: palette.textSecondary,
              textAlign: "center",
            }}
          >
            +
          </Text>
        </Pressable>
      </View>
      <View style={{ flex: 1 }}>
        {showStartPage ? (
          <StartPage colors={palette} onNavigate={navigateTo} />
        ) : (
          <View style={{ flex: 1, flexDirection: "column" }}>
            {active && !(embedded && embedded.startsWith("yes")) ? (
              // The active tab's title, as the old content area showed
              // it (the app e2e test pins it). Hidden once the page is
              // adopted: Chromium paints over the content area then, so
              // the title was covered anyway — and the WebView grows
              // into the freed space and re-embeds at the new rect.
              <Text
                style={{
                  ...typeStyle("body"),
                  color: palette.textPrimary,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 16,
                }}
              >
                {active.title}
              </Text>
            ) : null}
            <WebView
              ref={webViewRef}
              source={source}
              tabId={activeId}
              style={{ flex: 1 }}
              onNavigationStateChange={handleNav}
              onEmbedStateChange={handleEmbed}
            />
            {error ? (
              <Text
                style={{
                  ...typeStyle("body"),
                  color: palette.danger,
                  marginTop: 8,
                  paddingLeft: 16,
                  paddingRight: 16,
                }}
              >
                {error}
              </Text>
            ) : null}
          </View>
        )}
      </View>
      {/* Status bar LAST (28px, diagnostic only — see the header
          comment): the 1px top border is the outer View in the
          border colour with the bar inset by 1px below it. */}
      <View
        style={{
          height: 28,
          backgroundColor: palette.border,
        }}
      >
        <View
          style={{
            height: 27,
            marginTop: 1,
            backgroundColor: palette.statusBg,
            justifyContent: "center",
            paddingLeft: 12,
          }}
        >
          <Text style={{ ...typeStyle("footnote"), color: palette.statusText }}>
            {active ? active.url : "No tab open yet."}
            {version ? "  ·  " + version : ""}
            {gpu ? "  ·  gpu: " + gpu : ""}
            {embedSegment ? "  ·  embedded: " + embedSegment : ""}
          </Text>
        </View>
      </View>
    </View>
  );
}
