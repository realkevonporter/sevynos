"use strict";
// SevynOS v2 — WebView component, JS adapter over the shared Chromium
// embed (the Browser app's Stage 5 machinery, generalized for
// third-party .sevyn apps).
//
// One shared Chromium instance system-wide, one tab, one adopted
// surface; last-embed-wins (the `browser open` single-tab contract +
// the host's already-adopted move+resize recovery). The WebView NEVER
// calls `browser quit` — that kills the shared Chromium for every
// app; on unmount it calls `browser release-app` instead. Navigation
// is the existing CLI surface: back/forward are `browser open` of the
// neighbouring URL, reload closes the tab first (open is idempotent
// for the same URL, so a plain open cannot reload). No new CDP verbs
// in v1; a WebSocket Page.navigate stays the named follow-up.
//
// Adoption is NOT assumed: the embed can fail (no compositor under
// Weston: "compositor unavailable"; on-device app-path adoption is
// still unproven — see v2/rn/renderer/WEBVIEW.md and the detached
// diagnosis in ~/workspace/sevynos-browser-detached/NOTES.md). A
// failed embed shows the failure, never a blank area, and the page
// stays drivable over CDP.
//
// Permissions: the app must declare "browser" AND "cli.exec" (the
// component drives `sevyn browser ...` through Sevyn.exec). The
// component gates on Sevyn.hasPermission("browser") and shows a
// clear permission-required state when it is absent. Note honestly:
// "browser" is a declaration + component-level gate in the camera
// pattern, not a sandbox boundary — cli.exec already grants the
// underlying verbs.
//
// The renderer side is the "WebView" host type
// (v2/rn/renderer/sevyn-renderer.js): a background rect like a View
// (the adopted Chromium surface is composited on top by Genesis),
// placeholder / failure text as children. The component measures its
// own rect through the host instance (ref.measureInWindow, the
// scroll-corrected absoluteBox) and re-reports it whenever it
// changes — not only on window resize, since layout can move the
// view without a resize.

const React = require("react");
const { subscribeSurfaceSize, getSurfaceSizeSnapshot } = require("./sevyn-renderer");

// Settle poll after `browser open`: 20 steps of 500 ms ≈ 10 s max —
// the Browser app's bound (v2/apps/src/Browser.tsx, pre-WebView).
const SETTLE_ATTEMPTS = 20;
const SETTLE_STEP_MS = 500;
// Death poll: how often the component asks the host whether the
// adoption is still alive (an embedded Chromium can die under us).
const EMBEDDED_POLL_MS = 2000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function messageOf(e) {
  return e && e.message ? e.message : String(e);
}

function logSafe(msg) {
  try {
    const host = globalThis.Sevyn;
    if (host && typeof host.log === "function") host.log(msg);
  } catch (e) {
    // Logging must never throw.
  }
}

// --- CLI plumbing (the v2/apps/src/cli.ts runCli shape, in plain JS):
// Sevyn.exec returns "<exit-code>\n<output>" (or an "ERR ..." string
// with no newline when the call is refused).
function runCli(cmdline) {
  const host = globalThis.Sevyn;
  if (!host || typeof host.exec !== "function") return { code: -1, out: "" };
  const raw = host.exec(cmdline);
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  const code = parseInt(raw.slice(0, nl), 10);
  return { code: Number.isNaN(code) ? -1 : code, out: raw.slice(nl + 1) };
}

function normalizeUrl(raw) {
  const url = typeof raw === "string" ? raw.trim() : "";
  if (url === "") return "";
  if (url.indexOf("://") >= 0) return url;
  return "https://" + url;
}

// "TAB <id>\t<title>\t<url>" lines from `browser tabs`.
function parseTabs(out) {
  const tabs = [];
  const lines = out.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.indexOf("TAB ") !== 0) continue;
    const parts = line.slice(4).split("\t");
    if (parts.length >= 3) tabs.push({ id: parts[0], title: parts[1], url: parts[2] });
  }
  return tabs;
}

// "tab: <id>\t<title>\t<url>" line from `browser open`.
function parseTabLine(out) {
  const lines = out.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.indexOf("tab: ") !== 0) continue;
    const parts = line.slice(5).split("\t");
    if (parts.length >= 3) return { id: parts[0], title: parts[1], url: parts[2] };
  }
  return null;
}

// "embedded: yes <x>,<y>,<w>x<h>" / "embedded: no" from `browser
// embed-app` / `browser embedded-app` output. Null when the output
// carries no embedded line at all — the caller leaves the state
// alone then, rather than inventing one.
function parseEmbedded(out) {
  const m = out.match(/embedded: (yes|no)(?: ([0-9]+,[0-9]+,[0-9]+x[0-9]+))?/);
  if (!m) return null;
  return { state: m[1], rect: m[2] || "" };
}

function findByUrl(tabs, url) {
  for (let i = 0; i < tabs.length; i++) {
    if (tabs[i].url === url) return tabs[i];
  }
  return null;
}

function findById(tabs, id) {
  for (let i = 0; i < tabs.length; i++) {
    if (tabs[i].id === id) return tabs[i];
  }
  return null;
}

// Visible portion of a box inside the window: intersect with the
// window bounds. Null when nothing is visible — the caller releases
// the adoption then, instead of embedding an empty rect.
function visibleRect(box, winW, winH) {
  const x0 = Math.max(0, box.x);
  const y0 = Math.max(0, box.y);
  const x1 = Math.min(winW, box.x + box.width);
  const y1 = Math.min(winH, box.y + box.height);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function rectKey(rect) {
  return rect.x + "," + rect.y + "," + rect.width + "x" + rect.height;
}

function WebViewInner(props, ref) {
  const source = props.source || null;
  const uri = source && typeof source.uri === "string" ? source.uri : "";
  const style = props.style || {};
  const onNavigationStateChange = props.onNavigationStateChange;
  const onEmbedStateChange = props.onEmbedStateChange;

  const hostRef = React.useRef(null);
  // Surface size (the renderer's subscription): a resize re-renders
  // this component, so the rect effect below re-measures then.
  const size = React.useSyncExternalStore(subscribeSurfaceSize, getSurfaceSizeSnapshot);

  const [navState, setNavState] = React.useState({
    url: "",
    title: "",
    canGoBack: false,
    canGoForward: false,
    loading: false,
    tabId: null,
    error: null,
  });
  const [embedState, setEmbedState] = React.useState({
    embedded: null,
    error: null,
  });

  // Mutable session state — refs, never rendered: the history stack,
  // the last embedded rect, the live tab, the navigation sequence (a
  // stale settle must not clobber a newer navigation), the mounted
  // flag, the last reported embed state (listeners fire on change).
  const sessionRef = React.useRef(null);
  if (sessionRef.current === null) {
    sessionRef.current = {
      history: [],
      index: -1,
      lastEmbeddedRect: null,
      embedded: false,
      tabId: null,
      tabUrl: "",
      seq: 0,
      mounted: true,
      lastReportedEmbed: null,
    };
  }
  const session = sessionRef.current;

  const host = globalThis.Sevyn;
  // Bound: the host's hasPermission is a method on the Sevyn global
  // and must not be called unbound.
  const hasPermission =
    !!host && typeof host.hasPermission === "function"
      ? host.hasPermission.bind(host)
      : null;
  const hasBrowser = hasPermission !== null && hasPermission("browser");
  const hasCliExec = hasPermission !== null && hasPermission("cli.exec");
  const permitted = hasBrowser && hasCliExec;
  const permissionError = !hasBrowser
    ? "This app needs the browser permission to show web pages."
    : "This app needs the cli.exec permission to show web pages.";
  const appId =
    host && typeof host.appId === "string" && host.appId !== "" ? host.appId : "shell";

  function reportNav(next) {
    setNavState(next);
    if (typeof onNavigationStateChange === "function") {
      try {
        onNavigationStateChange(next);
      } catch (e) {
        logSafe("WebView navigation listener failed: " + messageOf(e));
      }
    }
  }

  function reportEmbed(next) {
    const key = (next.embedded || "") + "|" + (next.error || "");
    if (session.lastReportedEmbed === key) return;
    session.lastReportedEmbed = key;
    setEmbedState(next);
    if (typeof onEmbedStateChange === "function") {
      try {
        onEmbedStateChange(next);
      } catch (e) {
        logSafe("WebView embed listener failed: " + messageOf(e));
      }
    }
  }

  function navFlags() {
    return {
      canGoBack: session.index > 0,
      canGoForward: session.index >= 0 && session.index < session.history.length - 1,
    };
  }

  // Release the adoption (best effort): the host un-adopts Chromium
  // and it becomes a standalone window again. Never `browser quit`
  // — that kills the shared Chromium for every app.
  function releaseEmbed() {
    if (!session.embedded) return;
    session.embedded = false;
    session.lastEmbeddedRect = null;
    runCli("sevyn browser release-app " + appId);
    reportEmbed({ embedded: "no", error: null });
  }

  // Measure the host instance's visible rect and (re-)report it to
  // the app host. Runs after every render and on window resize: the
  // rect can move without a resize (layout above the view changing),
  // so the comparison is against the last EMBEDDED rect, not the
  // last measured one. No-ops when nothing is open (there is no
  // Chromium to adopt), when the permission gate is closed, and when
  // the visible rect is unchanged. A measurement failure never
  // breaks the component — it logs and leaves the state alone.
  function syncEmbed() {
    try {
      if (!permitted) return;
      if (!session.tabId) return;
      const inst = hostRef.current;
      if (!inst || typeof inst.measureInWindow !== "function") return;
      let box = null;
      inst.measureInWindow(function (pageX, pageY, width, height) {
        box = { x: pageX, y: pageY, width: width, height: height };
      });
      if (!box) return;
      const winW = size.width || 0;
      const winH = size.height || 0;
      const visible = visibleRect(box, winW, winH);
      if (!visible) {
        releaseEmbed();
        return;
      }
      const key = rectKey(visible);
      if (key === session.lastEmbeddedRect) return;
      const res = runCli(
        "sevyn browser embed-app " +
          appId +
          " " +
          visible.x +
          " " +
          visible.y +
          " " +
          visible.width +
          " " +
          visible.height,
      );
      const emb = parseEmbedded(res.out);
      if (res.code === 0 && emb && emb.state === "yes") {
        session.embedded = true;
        session.lastEmbeddedRect = key;
        reportEmbed({ embedded: "yes " + emb.rect, error: null });
        return;
      }
      session.embedded = false;
      session.lastEmbeddedRect = null;
      const msg = res.out.trim() || "the embed was not confirmed";
      reportEmbed({ embedded: "no", error: msg });
    } catch (e) {
      logSafe("WebView embed sync failed: " + messageOf(e));
    }
  }

  // Death poll: when the adoption was confirmed, ask the host
  // whether it is still alive. A dead Chromium flips the state to
  // "no" (the Browser app's refresh path logs BROWSER embedded died
  // off the same transition in `browser status`).
  function pollEmbedded() {
    if (!permitted) return;
    if (!session.embedded) return;
    const res = runCli("sevyn browser embedded-app " + appId);
    const emb = parseEmbedded(res.out);
    if (!emb) return;
    if (emb.state === "no") {
      session.embedded = false;
      session.lastEmbeddedRect = null;
      reportEmbed({
        embedded: "no",
        error: "Chromium closed — the page is gone. Open a URL to start again.",
      });
    }
  }

  // Poll `browser tabs` until the opened tab appears with a
  // non-empty title. The tab is matched by its CDP id when known
  // (matchId): the server may redirect the requested URL
  // (google.com -> www.google.com/), so the tab's URL is not the
  // requested one and a URL match never finds it — the embed was
  // then never attempted and the page stayed detached (2026-11-29,
  // SevynOS PR #215). With no id, fall back to the requested-URL
  // match (a slow start that never printed a tab line). Returns the
  // settled tab, the matched tab when its title never arrives
  // within the bound, or null. The first attempt runs synchronously
  // inside ensurePage (the fast path: a warm open, or the open's own
  // tab line, is already titled — the Browser app's go() settled
  // synchronously the same way, and the app e2e test asserts the
  // open marker right after Enter, with no await); later attempts
  // sleep 500 ms. Same bound as the Browser app: SETTLE_ATTEMPTS
  // steps ≈ 10 s max.
  function settleOnce(url, matchId) {
    const res = runCli("sevyn browser tabs");
    const found = res.code === 0 ? parseTabs(res.out) : [];
    return matchId ? findById(found, matchId) : findByUrl(found, url);
  }

  function settlePoll(url, seq, byUrl, seen, matchId) {
    function attempt(i, current, wasSeen) {
      if (!session.mounted || seq !== session.seq) return Promise.resolve(null);
      if (i >= SETTLE_ATTEMPTS) return Promise.resolve(current);
      return sleep(SETTLE_STEP_MS).then(function () {
        if (!session.mounted || seq !== session.seq) return null;
        const match = settleOnce(url, matchId);
        if (match) {
          if (match.title !== "") return match;
          return attempt(i + 1, match, true);
        }
        if (wasSeen) return null;
        return attempt(i + 1, current, false);
      });
    }
    return attempt(1, byUrl, seen);
  }

  // Record a settled tab: track it, push it onto the component-side
  // history for a fresh navigation, report the loaded state, and
  // embed the rect now that Chromium has mapped.
  function finishNavigation(push, tab) {
    session.tabId = tab.id;
    session.tabUrl = tab.url;
    if (push) {
      // A fresh navigation truncates the forward history.
      session.history = session.history.slice(0, session.index + 1);
      session.history.push(tab.url);
      session.index = session.history.length - 1;
    }
    const next = navFlags();
    reportNav({
      url: tab.url,
      title: tab.title,
      canGoBack: next.canGoBack,
      canGoForward: next.canGoForward,
      loading: false,
      tabId: tab.id,
      error: null,
    });
    syncEmbed();
  }

  // Open a URL in the shared Chromium and settle on its tab (the
  // Browser app's go()/settleOpenedTab, moved here): `browser open`
  // relaunches Chromium per navigation (a WebSocket Page.navigate
  // would avoid the restart — the v1 follow-up), then the tab is
  // settled by title. Reports loading states through
  // onNavigationStateChange; pushes the URL onto the component-side
  // history unless `push` is false (back/forward/reload).
  function ensurePage(url, push) {
    const seq = ++session.seq;
    const flags = navFlags();
    reportNav({
      url: url,
      title: "",
      canGoBack: flags.canGoBack,
      canGoForward: flags.canGoForward,
      loading: true,
      tabId: session.tabId,
      error: null,
    });
    const res = runCli("sevyn browser open " + url);
    if (!session.mounted || seq !== session.seq) return Promise.resolve(null);
    if (res.code !== 0) {
      const msg = res.out.trim() || "could not open " + url;
      reportNav({
        url: url,
        title: "",
        canGoBack: flags.canGoBack,
        canGoForward: flags.canGoForward,
        loading: false,
        tabId: session.tabId,
        error: msg,
      });
      return Promise.resolve(null);
    }
    const opened = parseTabLine(res.out);
    if (opened) session.tabId = opened.id;
    // Match the tab by the CDP id `browser open` just reported, not
    // by the requested URL: a server redirect changes the tab's URL
    // (google.com -> www.google.com/), so a URL match never finds
    // it and the embed is never attempted (2026-11-29, SevynOS PR
    // #215). With no id reported, fall back to the requested-URL
    // match.
    const matchId = opened ? opened.id : null;
    const first = settleOnce(url, matchId);
    if (first && first.title !== "") {
      // Fast path: the tab is already titled — settle synchronously.
      finishNavigation(push, first);
      return Promise.resolve(first);
    }
    return settlePoll(url, seq, first || null, !!first, matchId).then(function (tab) {
      if (!session.mounted || seq !== session.seq) return null;
      if (!tab) {
        // The tab never titled within the bound — no embed; the
        // placeholder stays (the Browser app's behaviour).
        reportNav({
          url: url,
          title: "",
          canGoBack: flags.canGoBack,
          canGoForward: flags.canGoForward,
          loading: false,
          tabId: session.tabId,
          error: null,
        });
        return null;
      }
      finishNavigation(push, tab);
      return tab;
    });
  }

  React.useImperativeHandle(ref, function () {
    return {
      goBack: function () {
        if (session.index <= 0) return Promise.resolve(false);
        session.index -= 1;
        const url = session.history[session.index];
        return ensurePage(url, false).then(function (tab) {
          return tab !== null;
        });
      },
      goForward: function () {
        if (session.index < 0 || session.index >= session.history.length - 1)
          return Promise.resolve(false);
        session.index += 1;
        const url = session.history[session.index];
        return ensurePage(url, false).then(function (tab) {
          return tab !== null;
        });
      },
      reload: function () {
        const url =
          session.tabUrl || (session.index >= 0 ? session.history[session.index] : "");
        if (url === "") return Promise.resolve(false);
        // `browser open` is idempotent for the same URL, so a plain
        // open cannot reload: close the tab first, then open it.
        if (session.tabId) runCli("sevyn browser close " + session.tabId);
        return ensurePage(url, false).then(function (tab) {
          return tab !== null;
        });
      },
    };
  });

  // Mount / unmount: the death poll, and release on unmount (never
  // `browser quit` — the shared Chromium stays up for other apps).
  React.useEffect(function () {
    session.mounted = true;
    let timer = null;
    if (typeof setInterval === "function") {
      timer = setInterval(pollEmbedded, EMBEDDED_POLL_MS);
      // The poll is best-effort: it must not keep a Node process
      // alive by itself (the app e2e harness never flushes the
      // bundle's unmount cleanup, so an un-unref'd interval hangs
      // the test run at exit). Hermes has no unref — the guard
      // skips it there and the interval behaves normally.
      if (timer !== null && typeof timer.unref === "function") {
        timer.unref();
      }
    }
    return function () {
      session.mounted = false;
      session.seq += 1;
      if (timer !== null && typeof clearInterval === "function") {
        clearInterval(timer);
      }
      if (session.embedded) {
        session.embedded = false;
        session.lastEmbeddedRect = null;
        runCli("sevyn browser release-app " + appId);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Source change: open the new URL (a fresh history entry).
  React.useEffect(
    function () {
      if (!permitted) return undefined;
      if (uri === "") return undefined;
      const url = normalizeUrl(uri);
      if (url === "") return undefined;
      ensurePage(url, true);
      return undefined;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [uri, permitted],
  );

  // Re-report the rect after every render: layout can move the view
  // without a window resize (a sibling appearing above it, a tab
  // strip growing), and syncEmbed only embeds when the rect
  // actually changed — so this is a cheap measure per render.
  // (Window resize re-renders through the surface-size subscription
  // above, so it lands here too.)
  React.useEffect(function () {
    syncEmbed();
  });

  // The placeholder / failure text: the host WebView element's
  // children, painted by the renderer under the adopted surface
  // (covered by Chromium once adoption confirms — they stay as the
  // fallback if adoption ever drops).
  let message;
  if (!permitted) {
    message = permissionError;
  } else if (navState.error) {
    message = "Could not open " + uri + ": " + navState.error;
  } else if (uri === "") {
    message = "Browse the web.";
  } else if (embedState.embedded === "no") {
    message =
      "The page could not be embedded into this window" +
      (embedState.error ? ": " + embedState.error : "") +
      ". The tab is still open — use the address bar to retry.";
  } else if (embedState.embedded === null) {
    message = "Embedding the page into this window…";
  } else {
    message =
      "The page renders in the adopted Chromium window inside this window (chromeless — SevynOS chrome only).";
  }

  // Defaults under the caller's style: a white page background so
  // the rect paints even when the caller passes no backgroundColor,
  // and the Browser's old content padding for the placeholder text.
  const hostStyle = {
    backgroundColor: "#ffffff",
    paddingLeft: 16,
    paddingRight: 16,
    paddingTop: 16,
  };
  const keys = Object.keys(style);
  for (let i = 0; i < keys.length; i++) hostStyle[keys[i]] = style[keys[i]];

  return React.createElement(
    "WebView",
    { style: hostStyle, ref: hostRef },
    React.createElement(
      "Text",
      { style: { fontSize: 14, color: "#475569", marginTop: 8 } },
      message,
    ),
  );
}

const WebView = React.forwardRef(WebViewInner);

module.exports = {
  WebView: WebView,
  // Test hooks: the CLI parsing / rect helpers the renderer test
  // drives with a mocked Sevyn.exec.
  _runCli: runCli,
  _parseTabs: parseTabs,
  _parseTabLine: parseTabLine,
  _parseEmbedded: parseEmbedded,
  _visibleRect: visibleRect,
  _normalizeUrl: normalizeUrl,
  _settleAttempts: SETTLE_ATTEMPTS,
};
