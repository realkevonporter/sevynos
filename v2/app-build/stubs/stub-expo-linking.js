// SevynOS — expo-linking, real (S4, 2026-12-20).
//
// Deep-link registry: an app declares "schemes": ["tokrah"] in its
// manifest; `sevyn open <url>` routes http(s) to the Browser and a
// registered scheme to its app, queueing the URL in
// /data/.sevyn/deeplinks/<app>.jsonl and launching/focusing the app.
// This adapter drains that queue: the first URL of the launch is the
// initial URL (getInitialURL/getLinkingURL), later URLs are delivered
// to addEventListener("url") listeners by polling while any exist.
// openURL/canOpenURL go through the same registry, so canOpenURL is
// truthful (registered scheme or http(s)) and openURL rejects for
// schemes with no handler instead of silently no-oping.
// openSettings likewise rejects when there is no host or the
// Settings launch fails — it never resolves as if Settings opened.
//
// Off device (no host): http(s) openURL/canOpenURL keep the W7
// behavior, initial URL is null, listeners never fire — honest, no
// fabricated delivery.
//
// createURL mirrors the real shape for a bare app with a custom
// scheme (Tokrah's scheme is "tokrah"): `<scheme>://<path>`. It must
// carry a scheme — a bare path doubles into an unmatched route in
// expo-router (Tokrah launch, throw #9). getLinkingURL is the SYNC
// getter expo-router calls at startup (throw #7): it returns the
// cached initial URL once the queue drain has landed, null before.
"use strict";
const svc = require("./sevyn-services.js");

const listeners = new Set();
let initialURL = null;
let initialResolved = false;
let drainPromise = null;
let pollTimer = null;
let polling = false;

function emit(url) {
  listeners.forEach((fn) => {
    try {
      fn({ url });
    } catch {}
  });
}

// Drain the host queue once. The first URL ever drained is the
// initial URL; it is also delivered to listeners that were already
// registered (expo-router subscribes and reads initial separately —
// its own dedupe handles the overlap, same as iOS).
function drain() {
  if (!svc.hostPresent()) return Promise.resolve([]);
  if (polling && drainPromise) return drainPromise;
  polling = true;
  drainPromise = svc
    .execJson("sevyn open poll --app " + svc.quote(svc.appId()))
    .then((reply) => {
      const urls = reply && Array.isArray(reply.urls) ? reply.urls : [];
      for (const url of urls) {
        if (!initialResolved) {
          initialURL = url;
          initialResolved = true;
        }
        emit(url);
      }
      if (!initialResolved) initialResolved = true;
      return urls;
    })
    .catch(() => {
      initialResolved = true;
      return [];
    })
    .then((urls) => {
      polling = false;
      return urls;
    });
  return drainPromise;
}

function ensurePolling() {
  if (pollTimer !== null || listeners.size === 0 || !svc.hostPresent()) return;
  drain();
  pollTimer = setInterval(drain, 3000);
  if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();
}

function openURL(url) {
  const target = String(url);
  if (!svc.hostPresent()) {
    if (!/^https?:\/\//i.test(target))
      return Promise.reject(
        new Error("No SevynOS handler for URL scheme: " + target.split(":")[0]),
      );
    return svc.execJson("sevyn browser open " + svc.quote(target)).then(
      () => undefined,
      () => {
        throw new Error("SevynOS host unavailable");
      },
    );
  }
  // `sevyn open` prints JSON for app schemes; for http(s) it delegates
  // to `sevyn browser open`, whose reply is not JSON — execJson would
  // reject on the shape, so use the raw bridge and check the code.
  const h = svc.host();
  const run = typeof h.execAsync === "function" ? h.execAsync : h.exec;
  return Promise.resolve(run("sevyn open " + svc.quote(target))).then((raw) => {
    const text = String(raw == null ? "" : raw);
    const nl = text.indexOf("\n");
    const code = nl >= 0 ? parseInt(text.slice(0, nl), 10) : 1;
    if (code !== 0) {
      let reason = text.slice(nl + 1).trim();
      try {
        const parsed = JSON.parse(reason);
        if (parsed && parsed.error) reason = parsed.error;
      } catch {}
      throw new Error(reason || "sevyn open failed");
    }
  });
}

function canOpenURL(url) {
  const target = String(url);
  if (/^https?:\/\//i.test(target)) return Promise.resolve(true);
  if (!svc.hostPresent()) return Promise.resolve(false);
  return svc
    .execJson("sevyn open can " + svc.quote(target))
    .then((reply) => !!(reply && reply.canOpen))
    .catch(() => false);
}

module.exports = {
  getInitialURL: () => drain().then(() => initialURL),
  getLinkingURL: () => {
    if (!initialResolved) drain();
    return initialURL;
  },
  clearInitialURL: () => {
    initialURL = null;
  },
  openURL,
  canOpenURL,
  openSettings: async () => {
    // Deep-link to Privacy & Security (per-app permission toggles):
    // Settings consumes the settings.section status key on mount /
    // focus, same as the launcher search.
    try {
      const h = svc.host();
      if (h && typeof h.setStatus === "function")
        h.setStatus("settings.section", "privacy");
    } catch {
      /* Settings still opens on its default pane */
    }
    const h = svc.host();
    const run =
      h && typeof h.execAsync === "function"
        ? h.execAsync
        : h && typeof h.exec === "function"
          ? h.exec
          : null;
    // Propagate failure: the old version resolved even when there
    // was no host or the launch failed, so callers believed
    // Settings had opened when nothing happened.
    if (!run) throw new Error("SevynOS host unavailable");
    const raw = await run("sevyn app launch settings");
    const text = String(raw == null ? "" : raw);
    const nl = text.indexOf("\n");
    if (nl < 0)
      throw new Error("sevyn app launch settings failed: " + (text.trim() || "no reply"));
    const code = parseInt(text.slice(0, nl), 10);
    if (code !== 0) {
      let reason = text.slice(nl + 1).trim();
      try {
        const parsed = JSON.parse(reason);
        if (parsed && parsed.error) reason = parsed.error;
      } catch {}
      throw new Error(reason || "sevyn app launch settings failed");
    }
  },
  addEventListener: (type, fn) => {
    if (type === "url" && typeof fn === "function") {
      listeners.add(fn);
      ensurePolling();
    }
    return {
      remove() {
        listeners.delete(fn);
        if (listeners.size === 0 && pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      },
    };
  },
  removeEventListener: (type, fn) => {
    listeners.delete(fn);
  },
  createURL: (path = "", { scheme = "tokrah", isTripleSlashed = false } = {}) =>
    `${scheme}:${isTripleSlashed ? "/" : ""}/${path ? String(path) : ""}`,
  parse: (url) => {
    try {
      const parsed = new URL(url);
      const queryParams = {};
      parsed.searchParams.forEach((value, key) => {
        queryParams[key] = decodeURIComponent(value);
      });
      return {
        hostname: parsed.hostname || "",
        path: (parsed.pathname || "").replace(/^\//, ""),
        queryParams,
        scheme: (parsed.protocol || "").replace(/:$/, ""),
        url,
      };
    } catch {
      return { path: "", queryParams: {}, hostname: "", scheme: "", url };
    }
  },
  useURL: () => {
    // Hook shape without React here: return the cached initial URL.
    // Components that need live updates subscribe via addEventListener
    // (expo-router does). Documented limit, not a fake live value.
    if (!initialResolved) drain();
    return initialURL;
  },
};
