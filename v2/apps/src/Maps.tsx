// SevynOS v2 — Maps (standalone Store app, PR 1).
//
// The RN shell on top of a MapLibre GL JS page: the header + status
// bar live here, the map itself renders in Chromium inside the
// existing <WebView> (v2/rn/renderer/webview.js) pointed at the
// hosted map page (maps-url.ts MAP_PAGE_URL). Pan / zoom / rotate /
// tilt come from GL JS natively.
//
// There is NO JS bridge: the app drives the map by navigating the
// WebView to a URL built by buildMapUrl() (center / zoom / marker /
// pins / route — see maps-url.ts for the contract). Search lands in
// PR 2, pins + saved places in PR 3, directions in PR 4; this PR is
// the shell + the default map view only.
//
// No geolocation anywhere: nothing here calls
// navigator.geolocation — there is no location service behind it,
// so v1 never fakes a GPS fix. The reliable path is manual set +
// saved places (PR 3).
//
// Fixed light chrome (the Solitaire precedent: a fixed surface, no
// theme reads). The map page has its own style; shell theming is a
// follow-up, not PR 1.
//
// useState + handlers only: NO effects, NO timers (the Fabric
// effects gap — effects don't reliably fire). The WebView owns its
// own open / settle / embed lifecycle internally.
//
// Manifest (make-bundles.py standalone block): permissions
// ["cli.exec", "browser"] — exactly what the WebView needs —
// unsigned, singleInstance true. The two-WebViews-fight rule
// applies (last embed wins); fixing it is platform work, not app
// scope.

import * as React from "react";
import { View, Text, Pressable } from "./host";
import { WebView } from "../../rn/renderer/webview";
import type {
  WebViewEmbedState,
  WebViewHandle,
  WebViewNavigationState,
} from "../../rn/renderer/webview";
import { buildMapUrl } from "./maps-url.js";

const HEADER_H = 44;
const STATUS_H = 28;

export function Maps(): React.ReactElement {
  const webViewRef = React.useRef<WebViewHandle | null>(null);
  // The map page at its default view (whole world, zoom 2). PRs
  // 2–4 navigate by rebuilding this URL (search result, saved
  // pins, route) — the WebView navigates on a source change.
  const [source] = React.useState(() => ({ uri: buildMapUrl({}) }));
  const [url, setUrl] = React.useState("");
  const [embedded, setEmbedded] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  function handleNav(state: WebViewNavigationState): void {
    if (state.loading) return;
    if (state.error) {
      setError(state.error);
      return;
    }
    setError(null);
    setUrl(state.url);
    if (state.url !== "") {
      Sevyn.log("MAPS open title=" + state.title + " url=" + state.url);
    }
  }

  function handleEmbed(state: WebViewEmbedState): void {
    if (state.embedded && state.embedded.startsWith("yes")) {
      setEmbedded(state.embedded);
      Sevyn.log("MAPS embedded yes " + state.embedded.slice(4));
      return;
    }
    if (state.embedded === "no") {
      setEmbedded("no");
      if (state.error) {
        Sevyn.log("MAPS embed failed " + state.error);
      }
    }
  }

  function reload(): void {
    void webViewRef.current?.reload();
  }

  const statusText = error
    ? "Could not open the map: " + error
    : (url !== "" ? url : "Loading map…") +
      (embedded ? "  ·  embedded: " + embedded : "");

  return (
    <View style={{ flex: 1, flexDirection: "column", backgroundColor: "#ffffff" }}>
      {/* Header (44px): title + reload. Search lands in PR 2. */}
      <View
        style={{
          flexDirection: "row",
          height: HEADER_H,
          alignItems: "center",
          paddingLeft: 16,
          paddingRight: 16,
          backgroundColor: "#ffffff",
        }}
      >
        <Text style={{ flex: 1, fontSize: 17, fontWeight: "bold", color: "#14141A" }}>
          Maps
        </Text>
        <Pressable
          onPress={reload}
          style={{
            height: 30,
            paddingLeft: 12,
            paddingRight: 12,
            borderRadius: 6,
            backgroundColor: "#f1f5f9",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 14, fontWeight: "bold", color: "#14141A" }}>
            Reload
          </Text>
        </Pressable>
      </View>
      <View style={{ flex: 1 }}>
        <WebView
          ref={webViewRef}
          source={source}
          style={{ flex: 1 }}
          onNavigationStateChange={handleNav}
          onEmbedStateChange={handleEmbed}
        />
      </View>
      {/* Status bar (28px, diagnostic — mirrors the Browser's):
          the settled URL + embed state, so a failed embed or a
          wrong URL is visible without opening the Browser. */}
      <View
        style={{
          height: STATUS_H,
          backgroundColor: "#f1f5f9",
          justifyContent: "center",
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        <Text style={{ fontSize: 12, color: "#475569" }}>{statusText}</Text>
      </View>
    </View>
  );
}
