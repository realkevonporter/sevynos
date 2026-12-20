// @sevynos/shell — SDK for installable RN shell components.
//
// A shell component is an ordinary RN bundle (manifest kind
// "shell-component" + slot) running in its own sandboxed host
// process. This SDK is the supported way for it to see the system:
// the current installed apps (never hard-code an app list), which
// of them are running, device status, and launching apps.
//
// Data paths, in order of preference:
//   - the renderer's app store (Sevyn.listApps() + appd events,
//     the same store the stock shell dock renders from), when the
//     bundle carries sevyn-renderer (the reconciler default);
//   - `sevyn app list --raw` through Sevyn.exec (cli.exec), parsed
//     below, for bundles without the renderer store.
// Sevyn.exec only runs cmdlines whose first token is "sevyn" (the
// host refuses anything else), so every CLI call here carries the
// prefix. An earlier version of this file omitted it, which made
// useApps() silently return [] and launchApp() a no-op on device.
import * as React from "react";

export const SHELL_SLOTS = [
  "dock",
  "top-bar",
  "launcher",
  "control-center",
  "notification-center",
  "desktop-widget",
];

// Run one sevyn CLI verb line; returns stdout on exit 0, "" on any
// failure (permission denied, non-zero exit, no host). The host
// returns "<exit-code>\n<output>"; an "ERR ..." string has no
// newline and is a failure, never output.
export function cli(args) {
  try {
    const r = Sevyn.exec("sevyn " + args);
    const i = typeof r === "string" ? r.indexOf("\n") : -1;
    if (i < 0) return "";
    if (r.slice(0, i).trim() !== "0") return "";
    return r.slice(i + 1);
  } catch (e) {
    return "";
  }
}

// True when the verb exited 0 (for verbs whose success output may
// be empty, where cli()'s "" would be ambiguous).
export function cliOk(args) {
  try {
    const r = Sevyn.exec("sevyn " + args);
    return typeof r === "string" && r.startsWith("0\n");
  } catch (e) {
    return false;
  }
}

// Parse `sevyn app list --raw` output: one app per line,
// id|name|version|color|glyph|system=0|protected=0|single=1|
// perms=a,b|build=N|key=<id|->|kind=app|slot=-[|native=...]
// [|iconLight=/abs/path][|iconDark=/abs/path]
// (the loader's list format, v2/loader/sevyn-loader.c cmd_list).
export function parseAppList(out) {
  const apps = [];
  for (const line of String(out || "").split("\n")) {
    if (!line.trim()) continue;
    const f = line.split("|");
    if (f.length < 3 || !f[0]) continue;
    const app = {
      id: f[0],
      name: f[1] || f[0],
      version: f[2] || "",
      color: f[3] || "#6b7280",
      glyph: f[4] || (f[1] || f[0]).charAt(0).toUpperCase(),
      system: false,
      protected: false,
      singleInstance: true,
      permissions: [],
      build: 0,
      kind: "app",
      slot: null,
    };
    for (const field of f.slice(5)) {
      const eq = field.indexOf("=");
      if (eq < 0) continue;
      const k = field.slice(0, eq);
      const v = field.slice(eq + 1);
      if (k === "system") app.system = v === "1";
      else if (k === "protected") app.protected = v === "1";
      else if (k === "single") app.singleInstance = v === "1";
      else if (k === "perms") app.permissions = v ? v.split(",") : [];
      else if (k === "build") app.build = Number(v) || 0;
      else if (k === "kind") app.kind = v || "app";
      else if (k === "slot") app.slot = v && v !== "-" ? v : null;
      else if (k === "iconLight") app.iconLight = v;
      else if (k === "iconDark") app.iconDark = v;
    }
    apps.push(app);
  }
  return apps;
}

// The renderer's app store, when this bundle carries it. Loaded
// lazily so importing the SDK never fails in a bundle (or a test)
// without sevyn-renderer: the CLI fallback below covers those.
let rendererStore = undefined;
function loadRendererStore() {
  if (rendererStore !== undefined) return rendererStore;
  rendererStore = null;
  try {
    if (typeof require === "function") {
      const r = require("sevyn-renderer");
      if (
        r &&
        typeof r.subscribeApps === "function" &&
        typeof r.getAppsSnapshot === "function"
      ) {
        rendererStore = r;
      }
    }
  } catch (e) {
    rendererStore = null;
  }
  return rendererStore;
}

// {apps, running} snapshot: the renderer store when present
// (live appd events), otherwise a CLI poll. Apps are the CURRENT
// installed apps at runtime — a dock built on this hook shows
// the user's actual apps, including ones installed after the
// dock was built, and never a hard-coded list.
export function useAppsSnapshot() {
  const store = loadRendererStore();
  const [, setTick] = React.useState(0);
  const [polled, setPolled] = React.useState(null);
  React.useEffect(() => {
    if (store) {
      return store.subscribeApps(() => {
        setTick((t) => t + 1);
        return true;
      });
    }
    let live = true;
    const poll = () => {
      if (!live) return;
      setPolled({ apps: parseAppList(cli("app list --raw")), running: [] });
    };
    poll();
    const timer = setInterval(poll, 3000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [store]);
  if (store) {
    const snap = store.getAppsSnapshot() || {};
    return { apps: snap.apps || [], running: snap.running || [] };
  }
  return polled || { apps: [], running: [] };
}

// The current installed apps. Shell components themselves are
// filtered out by default (a dock must not list itself); pass
// {includeShellComponents: true} to see everything.
export function useApps(opts) {
  const snap = useAppsSnapshot();
  if (opts && opts.includeShellComponents) return snap.apps;
  return snap.apps.filter((a) => a && a.kind !== "shell-component");
}

// Ids of apps with at least one running instance (dock dots).
export function useRunningApps() {
  return useAppsSnapshot().running;
}

// Back-compat name from the first SDK: the running apps, as app
// objects (it used to return every app, which was wrong).
export function useWindows() {
  const snap = useAppsSnapshot();
  const running = new Set(snap.running);
  return snap.apps.filter((a) => running.has(a.id));
}

export function useStatus() {
  const [s, setS] = React.useState(() => {
    try {
      return Sevyn.getStatus() || {};
    } catch (e) {
      return {};
    }
  });
  React.useEffect(() => {
    try {
      Sevyn.onStatus((ev) => {
        if (ev && typeof ev.key === "string") {
          setS((prev) => ({ ...prev, [ev.key]: ev.value }));
        } else if (ev && typeof ev === "object") {
          setS(ev);
        }
      });
    } catch (e) {
      // No status feed in this host; the initial snapshot stands.
    }
  }, []);
  return s;
}

// Pointer position over this component's surface ({x, y} or null),
// for discrete hover state. Uses the renderer's pointer-move store;
// without it (no renderer in the bundle) it stays null. Prefer
// reacting only when the hovered item changes — the stock dock
// deliberately has no hover magnification or animation loop.
export function usePointer() {
  const store = loadRendererStore();
  const [pos, setPos] = React.useState(null);
  React.useEffect(() => {
    if (!store || typeof store.subscribePointerMove !== "function") {
      return undefined;
    }
    let last = null;
    const unsub = store.subscribePointerMove((ev) => {
      const next = ev && typeof ev.x === "number" ? { x: ev.x, y: ev.y } : null;
      const changed =
        (last === null) !== (next === null) ||
        (last &&
          next &&
          (Math.abs(last.x - next.x) >= 4 || Math.abs(last.y - next.y) >= 4));
      if (!changed) return false;
      last = next;
      setPos(next);
      return true;
    });
    return unsub;
  }, [store]);
  return pos;
}

export function useSurfaceSize() {
  const store = loadRendererStore();
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!store || typeof store.subscribeSurfaceSize !== "function") {
      return undefined;
    }
    return store.subscribeSurfaceSize(() => {
      setTick((t) => t + 1);
      return true;
    });
  }, [store]);
  if (store && typeof store.getSurfaceSizeSnapshot === "function") {
    return store.getSurfaceSizeSnapshot();
  }
  return { width: 0, height: 0 };
}

// Dock position ("bottom" | "left" | "right"): where the user
// anchored the dock, from `sevyn shell dock-position`. A custom
// dock orients itself from this; the shell relaunches it when
// the position changes, so the value at mount is the one to lay
// out for — the poll below only covers a component the shell
// kept alive across a change. Unknown/unreadable reads "bottom".
export function parseDockPosition(out) {
  const m = String(out || "").match(/(^|\n)dockPosition=(bottom|left|right)(\n|$)/);
  return m ? m[2] : "bottom";
}

export function useDockPosition() {
  const [position, setPosition] = React.useState(() =>
    parseDockPosition(cli("shell dock-position")),
  );
  React.useEffect(() => {
    let live = true;
    let timer = null;
    const poll = () => {
      if (!live) return;
      const next = parseDockPosition(cli("shell dock-position"));
      setPosition((prev) => (prev === next ? prev : next));
      timer = setTimeout(poll, 2000);
    };
    timer = setTimeout(poll, 2000);
    return () => {
      live = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, []);
  return position;
}

export function launchApp(id) {
  try {
    if (typeof Sevyn.launchApp === "function" && Sevyn.launchApp(id)) {
      return true;
    }
  } catch (e) {
    // Fall through to the CLI path.
  }
  return cliOk("app launch " + id);
}

export function openControlCenter() {
  return cliOk("shell component open control-center");
}

export const theme = {
  accent: "#5B5BD6",
  surface: "rgba(30,30,34,0.82)",
  text: "#ffffff",
  muted: "#a1a1aa",
  radius: 18,
};

export default {
  SHELL_SLOTS,
  cli,
  cliOk,
  parseAppList,
  useApps,
  useAppsSnapshot,
  useRunningApps,
  useWindows,
  useStatus,
  usePointer,
  useSurfaceSize,
  parseDockPosition,
  useDockPosition,
  launchApp,
  openControlCenter,
  theme,
};
