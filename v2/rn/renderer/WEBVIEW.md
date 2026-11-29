# WebView — the SevynOS browser primitive

A `WebView` embeds a web page inside a SevynOS app. It is a thin
component over the Browser app's Stage 5 machinery (one shared
Chromium instance, adopted into the app window through the Genesis
compositor), generalized for third-party `.sevyn` apps. The renderer
side is the `"WebView"` host type (`sevyn-renderer.js`); the wrapper
is `webview.js` in this directory, next to `sevyn-audio.js`.

## Usage

```tsx
import * as React from "react";
import { View } from "./host";
import { WebView } from "../../rn/renderer/webview";
import type { WebViewHandle } from "../../rn/renderer/webview";

export function Help(): React.ReactElement {
  const ref = React.useRef<WebViewHandle>(null);
  const [url, setUrl] = React.useState("https://example.com");
  return (
    <View style={{ flex: 1 }}>
      <WebView
        ref={ref}
        source={{ uri: url }}
        style={{ flex: 1 }}
        onNavigationStateChange={(state) => {
          // { url, title, canGoBack, canGoForward, loading,
          //   tabId, error }
        }}
        onEmbedStateChange={(state) => {
          // { embedded: "yes <rect>" | "no" | null, error }
        }}
      />
    </View>
  );
}

// Later: ref.current?.goBack(), .goForward(), .reload()
```

## API

- `source={{ uri }}` — the URL to open. Changing it navigates (a
  fresh history entry). A bare host (`example.com`) is normalized to
  `https://example.com`, the same way the Browser app normalizes.
- `onNavigationStateChange(state)` — `{ url, title, canGoBack,
canGoForward, loading }`, plus two extensions: `tabId` (the CDP
  tab id of the settled tab, null before the first settle — the
  Browser app's tab strip needs it) and `error` (the `browser open`
  failure, when the open itself failed; the component shows it as
  its failure text). Fires with `loading: true` at the start of a
  navigation and `loading: false` with the settled title/URL.
- `onEmbedStateChange(state)` — `{ embedded, error }`: `embedded`
  is `"yes <x>,<y>,<w>x<h>"` once the host confirms the embed, `"no"`
  when nothing is adopted, `null` before the first embed attempt;
  `error` carries the embed failure.
- `style` — Yoga layout props + `backgroundColor` (defaults to
  white so the rect paints even when the caller passes none). The
  component measures its own rect through its host instance and
  re-reports it whenever it changes — not only on window resize,
  since layout can move the view without a resize.
- `ref` — `goBack()`, `goForward()`, `reload()` (each returns a
  `Promise<boolean>`, false when there is nowhere to go / nothing
  to reload). A `forwardRef` + `useImperativeHandle` handle — the
  custom reconciler resolves it (pinned by the renderer test).

The placeholder / failure text is the component's own, rendered as
children of the host `<WebView>` element: "Browse the web." with no
source, "Embedding the page into this window…" while the embed is
pending, "The page could not be embedded into this window: \<msg\>"
on failure (never a blank area), the adopted-page fallback text
once Chromium paints over the rect, and a permission-required
message when the gate is closed (below).

## Manifest

```json
{
  "permissions": ["cli.exec", "browser"]
}
```

Both are required: the component drives `sevyn browser ...`
through `Sevyn.exec` (needs `cli.exec`), and it gates on
`Sevyn.hasPermission("browser")`. The tokens are declared in the
loader (`v2/loader/sevyn-loader.c` `kKnownPermissions`) and mirrored
in `v2/app-build/build-user-app.mjs` `KNOWN_PERMISSIONS` — the two
must stay in lockstep; unknown permissions refuse install.

Note honestly: `"browser"` is a declaration + component-level gate
in the camera pattern, not a sandbox boundary — `cli.exec` already
grants the underlying `sevyn browser ...` verbs to any app that has
it.

## How it works

Mount / source change / rect change / window resize → ensure
Chromium (`sevyn browser open <url>`) → settle the tab (poll
`browser tabs` until it has a non-empty title, ~10 s bound; the
first attempt runs synchronously, so a warm open settles in the
same tick) → embed the visible rect (`sevyn browser embed-app
<appid> <x> <y> <w> <h>`, with `Sevyn.appId`) → poll
`browser embedded-app <appid>` every 2 s for death detection.
The rect is the visible portion only (intersected with the window
bounds); an empty visible area releases the adoption
(`sevyn browser release-app <appid>`), as does unmount.

Navigation is the existing CLI surface. The component keeps its
own history stack (one entry per loaded URL): back/forward are
`browser open` of the neighbouring URL; reload closes the tab
first (`browser close <tab>`, because open is idempotent for the
same URL) and then opens it. No new CDP verbs in v1; a WebSocket
`Page.navigate` is the named follow-up for instant navigation (the
CLI speaks CDP over HTTP only).

## v1 constraints (read before you ship on this)

- **One shared Chromium, one tab, last-embed-wins.** The whole
  system shares one Chromium instance and one tab (the `browser
open` single-tab contract + the host's already-adopted
  move+resize recovery). Two WebViews in two apps fight over the
  same surface; the last embed wins.
- **Never `browser quit`.** The WebView never kills Chromium — that
  would kill the shared instance for every app. Unmount releases
  the adoption; the page becomes a standalone Chromium window
  again.
- **Adoption is unproven on-device.** The embed can fail — under
  Weston there is no compositor at all (`compositor unavailable`,
  and the m5 check passes anyway because it asserts only that the
  page renders detached). App-path adoption (app → `sevyn browser
embed` → host → compositor adopt) has never been proven
  end-to-end anywhere; the Browser's detached-window report
  (2026-11-29, GF65) is the live investigation. A failed embed
  shows the failure and the page stays drivable over CDP.
- **Settle matches by CDP tab id.** The component settles the opened tab
  by the id `browser open` reports, falling back to exact URL equality
  when no id was reported. A server redirect that changes the URL
  (`google.com` → `www.google.com/`) used to make the tab unfindable,
  so no embed was attempted — the same failure the Browser showed
  on-device (2026-11-29). The rebase onto main (SevynOS PR #215's
  tab-id tracking, landed 2026-11-29) ported the fix into the
  component's settle; the app e2e check "browser: a redirected tab
  still triggers the embed" pins it.

## The Browser app

The stock Browser (`v2/apps/src/Browser.tsx`) is the first user of
the component: tabs strip, address bar, and status bar stay; the
content area is a `<WebView>`, and the `BROWSER` log markers keep
firing with identical text and semantics (logged from
`onNavigationStateChange` / `onEmbedStateChange` and from the
app's `refresh()` path). The 152 px chrome constant is gone — the
WebView measures its own rect. The active tab's title still shows
above the WebView while the page is not adopted (it was covered by
Chromium once adopted, so it hides then and the WebView grows into
the freed space).

## CI gap (known, not this component's job)

No CI check on the Genesis image tests app-path adoption
(`genesis-check.mjs` has zero browser refs; m9 only taps the
browser tile). Do NOT add a hard adoption assertion to
genesis-check until app-path adoption is proven on-device — it
would couple the check to the unresolved detached-diagnosis bug.
