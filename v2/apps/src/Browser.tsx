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

import * as React from "react";
import { View, Text, Image, Pressable, TextInput } from "./host";
import { WindowButtons, useWindowActive } from "./window-buttons";
import { tokens } from "../../rn/renderer/tokens";
import { runCli, parseField } from "./cli";
import { appIconTitlePath, symbolPath } from "./icons";
import { WebView } from "../../rn/renderer/webview";
import type {
  WebViewEmbedState,
  WebViewNavigationState,
} from "../../rn/renderer/webview";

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

function normalizeUrl(raw: string): string {
  const url = raw.trim();
  if (url === "") return "";
  if (url.includes("://")) return url;
  return "https://" + url;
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

  function go(): void {
    const url = normalizeUrl(address);
    if (url === "") return;
    setError(null);
    // The WebView opens the URL, settles the tab, and embeds the
    // page into its own rect; handleNav logs the open marker.
    setSource({ uri: url });
    setAddress(url);
  }

  function activate(tab: Tab): void {
    setError(null);
    const { code } = runCli("sevyn browser activate " + tab.id);
    if (code !== 0) {
      setError("could not activate " + tab.title);
      return;
    }
    setActiveId(tab.id);
    setAddress(tab.url);
    Sevyn.log("BROWSER activate id=" + tab.id);
  }

  function closeTab(tab: Tab): void {
    const { code } = runCli("sevyn browser close " + tab.id);
    if (code !== 0) {
      setError("could not close " + tab.title);
      return;
    }
    const found = refresh();
    if (activeId === tab.id) {
      setActiveId(found.length > 0 ? found[0].id : null);
      setAddress(found.length > 0 ? found[0].url : "");
    }
  }

  const active = tabs.find((t) => t.id === activeId) ?? tabs[0] ?? null;

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "column",
        backgroundColor: "#f0f9ff",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          height: tokens.window.titleBarHeight,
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
          backgroundColor: "#e0f2fe",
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
              backgroundColor: t.id === (active && active.id) ? "#ffffff" : "#bae6fd",
              borderRadius: 6,
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 8,
              paddingRight: 4,
              marginRight: 6,
            }}
          >
            <Text style={{ fontSize: 13, color: "#0c4a6e" }}>{shortTitle(t.title)}</Text>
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
              <Image source={symbolPath("close")} style={{ width: 16, height: 16 }} />
            </Pressable>
          </Pressable>
        ))}
        <Pressable
          onPress={() => {
            setAddress("");
          }}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            backgroundColor: "#bae6fd",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Image source={symbolPath("plus")} style={{ width: 16, height: 16 }} />
        </Pressable>
      </View>
      <View
        style={{
          flexDirection: "row",
          height: 44,
          alignItems: "center",
          paddingLeft: 8,
          paddingRight: 8,
          backgroundColor: "#ffffff",
        }}
      >
        <TextInput
          value={address}
          onChangeText={setAddress}
          onSubmitEditing={go}
          placeholder="Search or type a URL"
          autoFocus
          style={{
            flex: 1,
            height: 30,
            backgroundColor: "#f1f5f9",
            fontSize: 14,
            color: "#0f172a",
            paddingLeft: 8,
          }}
        />
        <Pressable
          onPress={go}
          style={{
            width: 52,
            height: 30,
            borderRadius: 6,
            backgroundColor: color,
            justifyContent: "center",
            alignItems: "center",
            marginLeft: 8,
          }}
        >
          <Text style={{ fontSize: 14, fontWeight: "bold", color: "#ffffff" }}>Go</Text>
        </Pressable>
      </View>
      <View
        style={{
          height: 28,
          backgroundColor: "#e5e7eb",
          justifyContent: "center",
          paddingLeft: 12,
        }}
      >
        <Text style={{ fontSize: 13, color: "#374151" }}>
          {active ? active.url : "No tab open yet."}
          {version ? "  ·  " + version : ""}
          {gpu ? "  ·  gpu: " + gpu : ""}
          {embedded ? "  ·  embedded: " + embedded : ""}
        </Text>
      </View>
      <View style={{ flex: 1 }}>
        {active && !(embedded && embedded.startsWith("yes")) ? (
          // The active tab's title, as the old content area showed
          // it (the app e2e test pins it). Hidden once the page is
          // adopted: Chromium paints over the content area then, so
          // the title was covered anyway — and the WebView grows
          // into the freed space and re-embeds at the new rect.
          <Text
            style={{
              fontSize: 15,
              color: "#0f172a",
              paddingLeft: 16,
              paddingRight: 16,
              paddingTop: 16,
            }}
          >
            {active.title}
          </Text>
        ) : null}
        <WebView
          source={source}
          style={{ flex: 1 }}
          onNavigationStateChange={handleNav}
          onEmbedStateChange={handleEmbed}
        />
        {error ? (
          <Text
            style={{
              fontSize: 14,
              color: "#dc2626",
              marginTop: 8,
              paddingLeft: 16,
              paddingRight: 16,
            }}
          >
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
