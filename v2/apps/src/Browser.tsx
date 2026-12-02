// SevynOS v2 M13 — the Browser system app.
//
// The RN shell on top of Chromium: tabs + address bar in this window,
// the page itself renders in Chromium's own Wayland window, launched
// chromeless with --app=<url> as a content window paired with this
// one — SevynOS chrome is the only chrome. Chromium runs as a real
// Wayland client (--ozone-platform=wayland); GPU is attempted first,
// with a software fallback when CDP stays silent. Everything here
// goes through `sevyn browser ...` (cli.exec permission) over CDP —
// the app never touches Chromium directly. Closing the app runs
// `sevyn browser quit` so Chromium dies with it. The app logs
// markers the harness reads off the serial:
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
// in the component; this app keeps the tabs strip, the address bar,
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
// Chrome (macOS Safari look, 2026-12-02): the title bar stays the
// app colour and the tab strip + toolbar below it are one Safari
// toolbar — back/forward left, a centred pill address field, share
// + new-tab on the right; a blank tab shows the Safari Start Page
// (Favorites, Suggestions, Privacy Report — see start-page.tsx).
// Both modes exist (browser-palette.ts): the mode comes from `sevyn
// settings get mode`, dark default. The geometry the harnesses pin
// is NOT part of the look and must not move with it:
//   - title bar 40px, background Sevyn.appColor (#0ea5e9): m5/m9/
//     m13 find the Browser window by scanning for that colour
//     (findWindowHeader), so the bar can never go neutral.
//   - tab strip 36px; tab close is 20x20 right of the 13px title
//     (app-e2e tapTabClose); shortTitle truncates to 18 chars.
//   - toolbar 44px; "+" is a 28x28 rect in that band (app-e2e
//     tapPlus, rightmost). The address pill is centred, max 480
//     wide: at the 800px launch width it spans x160..640, so the
//     m5 click at header.left + 200 (header.top + 98 = 40 + 36 +
//     22, input centred) still lands in the field.
//   - status bar 28px keeps the active tab's URL as text
//     (app-e2e asserts it on mount, when the address field is
//     still empty).
// Back/forward drive the WebView's own history (goBack/goForward
// via ref); there is no back to the start page yet — a navigation
// from the start page starts a fresh history (follow-up). Share
// copies the current URL to the clipboard (Safari's share sheet
// does not exist yet).

import * as React from "react";
import { View, Text, Image, Pressable, TextInput } from "./host";
import { WindowButtons, useWindowActive } from "./window-buttons";
import { tokens } from "../../rn/renderer/tokens";
import { runCli, parseField } from "./cli";
import { getOpenFile, subscribeOpenFile } from "./open-file";
import { appIconTitlePath, symbolPath } from "./icons";
import { WebView } from "../../rn/renderer/webview";
import type {
  WebViewEmbedState,
  WebViewHandle,
  WebViewNavigationState,
} from "../../rn/renderer/webview";
import { paletteFor, readBrowserMode } from "./browser-palette";
import { StartPage } from "./start-page";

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
  // The WebView's source: go() sets it, the component opens it.
  const [source, setSource] = React.useState<{ uri: string } | null>(null);
  const color = Sevyn.appColor;
  // Safari chrome palette for the system mode (read once on mount;
  // a mode change in Settings applies on the next launch).
  const [mode] = React.useState(readBrowserMode);
  const palette = paletteFor(mode);
  const [canGoBack, setCanGoBack] = React.useState(false);
  const [canGoForward, setCanGoForward] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const webViewRef = React.useRef<WebViewHandle | null>(null);
  // Polish surface (b): the title bar dims when the window loses
  // keyboard focus.
  const windowActive = useWindowActive();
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
      }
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
  // not mirrored into the error line below.
  function handleNav(state: WebViewNavigationState): void {
    if (state.loading) return;
    setCanGoBack(state.canGoBack);
    setCanGoForward(state.canGoForward);
    if (state.tabId) setActiveId(state.tabId);
    if (!state.url || state.error) return;
    refresh();
    if (lastLoggedUrlRef.current !== state.url) {
      lastLoggedUrlRef.current = state.url;
      Sevyn.log("BROWSER open title=" + state.title + " url=" + state.url);
    }
  }

  // The WebView's embed state changed: drive the status-bar segment
  // and log the embed markers (the old reportEmbed() logged them
  // from the same transitions).
  function handleEmbed(state: WebViewEmbedState): void {
    if (state.embedded && state.embedded.startsWith("yes")) {
      setEmbedded(state.embedded);
      Sevyn.log("BROWSER embedded yes " + state.embedded.slice(4));
      return;
    }
    if (state.embedded === "no") {
      setEmbedded("no");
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

  // Share (Safari's share sheet does not exist yet): copy the
  // current page's URL to the clipboard. The clipboard entry point
  // is not on the app's Sevyn typing — reach it through a guarded
  // cast, the way the renderer does (Sevyn.clipboardWrite).
  function share(): void {
    const url =
      active && active.url !== "about:blank" && active.url !== "chrome://newtab/"
        ? active.url
        : "";
    if (url === "") return;
    const host = Sevyn as unknown as {
      clipboardWrite?: (text: string) => void;
    };
    if (typeof host.clipboardWrite !== "function") return;
    host.clipboardWrite(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  // Open a local file (an image, a PDF, a page from Files) in
  // Chromium: the WebView opens the file:// URL through
  // `browser open` and Chromium renders it.
  function openPath(path: string): void {
    const url = fileUrl(path);
    setError(null);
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

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "column",
        backgroundColor: palette.page,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          height: tokens.window.titleBarHeight,
          // App colour — pinned: m5/m9/m13 find this window by
          // scanning for #0ea5e9 (see the header comment). Never
          // restyle this row neutral for the Safari look.
          backgroundColor: color,
          alignItems: "center",
          paddingLeft: 16,
          paddingRight: 12,
        }}
      >
        <Image
          source={appIconTitlePath("browser")}
          style={{ width: 20, height: 20, marginRight: 8 }}
        />
        <Text
          style={{
            fontSize: 16,
            fontWeight: "bold",
            color: windowActive ? "#ffffff" : tokens.color.dark.textSecondary,
            flex: 1,
          }}
        >
          Browser
        </Text>
        <WindowButtons />
        <Pressable
          onPress={() => {
            // Quit Chromium first; the result is ignored — the app
            // closes regardless.
            runCli("sevyn browser quit");
            Sevyn.closeApp();
          }}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Image source={symbolPath("close")} style={{ width: 16, height: 16 }} />
        </Pressable>
      </View>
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
        {tabs.map((t) => (
          <Pressable
            key={t.id}
            onPress={() => activate(t)}
            style={{
              height: 28,
              maxWidth: 150,
              // Safari tab: the active tab is a rounded rect on the
              // grey bar; an inactive tab is the bar itself (same
              // fill as the strip, so it reads transparent).
              backgroundColor:
                t.id === (active && active.id) ? palette.field : palette.toolbar,
              borderRadius: 8,
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 8,
              paddingRight: 4,
              marginRight: 6,
            }}
          >
            <Text
              style={{
                fontSize: 13,
                color:
                  t.id === (active && active.id)
                    ? palette.textPrimary
                    : palette.textSecondary,
              }}
            >
              {shortTitle(t.title)}
            </Text>
            <Pressable
              onPress={() => closeTab(t)}
              style={{
                width: 20,
                height: 20,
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
                  fontSize: 14,
                  color: palette.textSecondary,
                  textAlign: "center",
                }}
              >
                ×
              </Text>
            </Pressable>
          </Pressable>
        ))}
      </View>
      <View
        style={{
          flexDirection: "row",
          height: 44,
          alignItems: "center",
          paddingLeft: 8,
          paddingRight: 8,
          // One continuous Safari toolbar with the tab strip above.
          // The address field is a centred pill (max 480 — see the
          // header comment for the m5 click pin); back/forward and
          // share/new-tab are text glyphs, not the PNG symbols
          // (white glyphs — see the tab close above).
          backgroundColor: palette.toolbar,
        }}
      >
        <Pressable
          onPress={goBack}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: 20,
              color: backEnabled ? palette.textPrimary : palette.textMuted,
              textAlign: "center",
            }}
          >
            ‹
          </Text>
        </Pressable>
        <Pressable
          onPress={goForward}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            justifyContent: "center",
            alignItems: "center",
            marginLeft: 8,
          }}
        >
          <Text
            style={{
              fontSize: 20,
              color: forwardEnabled ? palette.textPrimary : palette.textMuted,
              textAlign: "center",
            }}
          >
            ›
          </Text>
        </Pressable>
        <View
          style={{
            flex: 1,
            alignItems: "center",
            marginLeft: 8,
            marginRight: 8,
          }}
        >
          <TextInput
            value={address}
            onChangeText={setAddress}
            onSubmitEditing={go}
            placeholder="Search or enter website name"
            autoFocus
            style={{
              width: "100%",
              maxWidth: 480,
              height: 30,
              backgroundColor: palette.field,
              borderRadius: 8,
              fontSize: 14,
              color: palette.textPrimary,
              paddingLeft: 12,
            }}
          />
        </View>
        <Pressable
          onPress={share}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: 16,
              color: shareEnabled ? palette.textSecondary : palette.textMuted,
              textAlign: "center",
            }}
          >
            {copied ? "✓" : "↗"}
          </Text>
        </Pressable>
        <Pressable
          onPress={newTab}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            backgroundColor: palette.toolbar,
            justifyContent: "center",
            alignItems: "center",
            marginLeft: 8,
          }}
        >
          <Text
            style={{
              fontSize: 20,
              color: palette.textSecondary,
              textAlign: "center",
            }}
          >
            +
          </Text>
        </Pressable>
      </View>
      <View
        style={{
          height: 28,
          backgroundColor: palette.statusBg,
          justifyContent: "center",
          paddingLeft: 12,
        }}
      >
        <Text style={{ fontSize: 13, color: palette.statusText }}>
          {active ? active.url : "No tab open yet."}
          {version ? "  ·  " + version : ""}
          {gpu ? "  ·  gpu: " + gpu : ""}
          {embedded ? "  ·  embedded: " + embedded : ""}
        </Text>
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
                  fontSize: 15,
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
                  fontSize: 14,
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
    </View>
  );
}
