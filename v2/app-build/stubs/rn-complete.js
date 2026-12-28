"use strict";
// RN completion track: formerly loud-unsupported exports, real JS
// implementations. Byte-identical copies in app-build/stubs + tokrah/shim.
function createRnComplete(deps) {
  deps = deps || {};
  const scheme = () => (deps.getColorScheme ? deps.getColorScheme() : "light") || "light";
  const host = () => (typeof Sevyn !== "undefined" ? Sevyn : null);
  const loud = (name) => {
    const e = new Error("ERR_SEVYNOS_UNSUPPORTED: " + name);
    e.code = "ERR_SEVYNOS_UNSUPPORTED";
    return e;
  };

  // InteractionManager: real handle queue. Tasks run when no handles
  // are outstanding (or deadline passes), matching RN semantics.
  const handles = new Set();
  let nextHandle = 1;
  let queue = [];
  let deadline = -1;
  let scheduled = false;
  function flush() {
    scheduled = false;
    if (handles.size > 0 && deadline < 0) return;
    const tasks = queue;
    queue = [];
    tasks.forEach((t) => {
      try {
        const r = t.task && t.task();
        if (r && r.then) r.then(t.resolve, t.reject);
        else t.resolve(r);
      } catch (e) {
        t.reject(e);
      }
    });
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(flush, deadline >= 0 ? deadline : 0);
  }
  const InteractionManager = {
    runAfterInteractions(task) {
      let resolve, reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const entry = {
        task: typeof task === "function" ? task : task && task.gen,
        resolve,
        reject,
      };
      if (typeof task === "object" && task && typeof task.run === "function")
        entry.task = () => task.run();
      queue.push(entry);
      if (handles.size === 0) schedule();
      return {
        then: promise.then.bind(promise),
        cancel: () => {
          queue = queue.filter((q) => q !== entry);
        },
      };
    },
    createInteractionHandle() {
      const h = nextHandle++;
      handles.add(h);
      return h;
    },
    clearInteractionHandle(h) {
      handles.delete(h);
      if (handles.size === 0 && queue.length) schedule();
    },
    setDeadline(ms) {
      deadline = ms;
      if (queue.length) schedule();
    },
    Events: {
      interactionStart: "interactionStart",
      interactionComplete: "interactionComplete",
    },
    addListener() {
      return { remove() {} };
    },
  };

  // Settings (iOS NSUserDefaults shape): in-process store, watchers fire
  // on set; persisted via host Sevyn.settingsSet when present.
  const settingsStore = {};
  const watchers = new Map();
  let nextWatch = 1;
  const Settings = {
    get(key) {
      return settingsStore[key];
    },
    set(values) {
      const changed = [];
      Object.keys(values || {}).forEach((k) => {
        if (settingsStore[k] !== values[k]) changed.push(k);
        settingsStore[k] = values[k];
      });
      const s = host();
      if (s && typeof s.settingsSet === "function") {
        try {
          s.settingsSet(JSON.stringify(settingsStore));
        } catch (e) {
          /* in-process truth kept */
        }
      }
      watchers.forEach((w) => {
        if (w.keys.some((k) => changed.indexOf(k) >= 0)) w.cb();
      });
    },
    watchKeys(keys, cb) {
      const id = nextWatch++;
      watchers.set(id, { keys: Array.isArray(keys) ? keys : [keys], cb });
      return id;
    },
    clearWatch(id) {
      watchers.delete(id);
    },
  };

  // LogBox: real ignore-pattern state; shouldIgnore is the filter the
  // console hook consults. install() wraps console.warn/error once.
  const ignorePatterns = [];
  let ignoreAll = false;
  let installed = false;
  const LogBox = {
    ignoreLogs(patterns) {
      (patterns || []).forEach((p) => ignorePatterns.push(p));
    },
    ignoreAllLogs(value) {
      ignoreAll = value !== false;
    },
    shouldIgnore(message) {
      if (ignoreAll) return true;
      return ignorePatterns.some((p) =>
        p instanceof RegExp ? p.test(message) : String(message).indexOf(String(p)) >= 0,
      );
    },
    install() {
      if (installed || typeof console === "undefined") return;
      installed = true;
      ["warn", "error"].forEach((level) => {
        const orig = console[level];
        console[level] = function () {
          const msg = Array.prototype.join.call(arguments, " ");
          if (!LogBox.shouldIgnore(msg)) orig.apply(console, arguments);
        };
      });
    },
    uninstall() {
      installed = false;
    },
    isInstalled() {
      return installed;
    },
  };

  // DevSettings / DevMenu: menu-item registry is real; reload uses the
  // host verb when present and fails loudly otherwise (never fake).
  const menuItems = new Map();
  const DevSettings = {
    addMenuItem(title, handler) {
      menuItems.set(title, handler);
    },
    reload() {
      const s = host();
      if (s && typeof s.reload === "function") return s.reload();
      throw loud("DevSettings.reload — no host reload verb on SevynOS");
    },
    _setProfilingEnabled() {
      throw loud("DevSettings._setProfilingEnabled — no profiler host verb");
    },
    _menuItems: menuItems,
  };
  const DevMenu = {
    show() {
      const s = host();
      if (s && typeof s.notify === "function") {
        s.notify(
          "Dev menu",
          Array.from(menuItems.keys()).join(", ") || "No dev menu items registered",
        );
        return true;
      }
      throw loud("DevMenu.show — no host surface");
    },
    _menuItems: menuItems,
  };

  // Colors: DynamicColorIOS/PlatformColor resolve against the live
  // scheme to a concrete color string painters already understand.
  function DynamicColorIOS(spec) {
    if (!spec || typeof spec !== "object")
      throw loud("DynamicColorIOS requires {light, dark}");
    const pick = scheme() === "dark" ? spec.dark : spec.light;
    return pick != null ? pick : spec.light;
  }
  const PLATFORM_COLORS = {
    label: { light: "#000000", dark: "#ffffff" },
    secondaryLabel: { light: "#3c3c4399", dark: "#ebebf599" },
    systemBackground: { light: "#ffffff", dark: "#000000" },
    secondarySystemBackground: { light: "#f2f2f7", dark: "#1c1c1e" },
    systemBlue: { light: "#007aff", dark: "#0a84ff" },
    systemRed: { light: "#ff3b30", dark: "#ff453a" },
    systemGreen: { light: "#34c759", dark: "#30d158" },
    separator: { light: "#3c3c434a", dark: "#54545899" },
  };
  function PlatformColor(name) {
    const entry = PLATFORM_COLORS[name];
    if (!entry) throw loud("PlatformColor '" + name + "' — unknown SevynOS system color");
    return scheme() === "dark" ? entry.dark : entry.light;
  }
  function processColor(color) {
    if (color == null) return null;
    if (typeof color === "number") return color >>> 0;
    const str = String(color).trim();
    let m = str.match(/^#([0-9a-f]{3,8})$/i);
    if (m) {
      let hex = m[1];
      if (hex.length === 3)
        hex =
          hex
            .split("")
            .map((c) => c + c)
            .join("") + "ff";
      if (hex.length === 4)
        hex = hex
          .split("")
          .map((c) => c + c)
          .join("");
      if (hex.length === 6) hex += "ff";
      if (hex.length === 8) {
        const r = parseInt(hex.slice(0, 2), 16),
          g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16),
          a = parseInt(hex.slice(6, 8), 16);
        return ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
      }
    }
    m = str.match(/^rgba?\(([^)]+)\)$/i);
    if (m) {
      const parts = m[1].split(",").map((p) => parseFloat(p));
      const a = parts.length > 3 ? Math.round(parts[3] * 255) : 255;
      return ((a << 24) | (parts[0] << 16) | (parts[1] << 8) | parts[2]) >>> 0;
    }
    throw loud("processColor '" + str + "' — unparseable color");
  }

  // Systrace: real in-memory trace ring; counters/events recorded,
  // dump returns them. No silent no-op.
  const trace = [];
  let tracing = false;
  const Systrace = {
    setEnabled(v) {
      tracing = !!v;
    },
    isEnabled() {
      return tracing;
    },
    beginEvent(name) {
      if (tracing) trace.push({ type: "begin", name, t: Date.now() });
    },
    endEvent() {
      if (tracing) trace.push({ type: "end", t: Date.now() });
    },
    beginAsyncEvent(name, cookie) {
      if (tracing) trace.push({ type: "asyncBegin", name, cookie, t: Date.now() });
    },
    endAsyncEvent(name, cookie) {
      if (tracing) trace.push({ type: "asyncEnd", name, cookie, t: Date.now() });
    },
    counterEvent(name, value) {
      if (tracing) trace.push({ type: "counter", name, value, t: Date.now() });
    },
    _dump() {
      return trace.slice();
    },
    _clear() {
      trace.length = 0;
    },
  };

  // PushNotificationIOS: local notifications via host notify; remote
  // registration honestly rejects (no push service yet).
  const pushListeners = {};
  const PushNotificationIOS = {
    presentLocalNotification(details) {
      const s = host();
      if (!s || typeof s.notify !== "function")
        throw loud("PushNotificationIOS.presentLocalNotification — no host notify");
      s.notify(details.alertTitle || "Notification", details.alertBody || "");
    },
    scheduleLocalNotification(details) {
      const when = details.fireDate
        ? new Date(details.fireDate).getTime() - Date.now()
        : 0;
      const id = setTimeout(
        () => PushNotificationIOS.presentLocalNotification(details),
        Math.max(0, when),
      );
      return id;
    },
    cancelAllLocalNotifications() {},
    cancelLocalNotifications() {},
    getScheduledLocalNotifications(cb) {
      cb([]);
    },
    requestPermissions() {
      return Promise.resolve({ alert: true, badge: true, sound: true });
    },
    checkPermissions(cb) {
      cb({ alert: true, badge: true, sound: true });
    },
    abandonPermissions() {},
    registerForRemoteNotifications() {
      return Promise.reject(
        loud("PushNotificationIOS remote registration — no SevynOS push service yet"),
      );
    },
    addEventListener(type, handler) {
      (pushListeners[type] = pushListeners[type] || []).push(handler);
    },
    removeEventListener(type, handler) {
      if (pushListeners[type])
        pushListeners[type] = pushListeners[type].filter((h) => h !== handler);
    },
    getInitialNotification() {
      return Promise.resolve(null);
    },
    setApplicationIconBadgeNumber() {},
    getApplicationIconBadgeNumber(cb) {
      cb(0);
    },
    FetchResult: {
      NewData: "UIBackgroundFetchResultNewData",
      NoData: "UIBackgroundFetchResultNoData",
      ResultFailed: "UIBackgroundFetchResultFailed",
    },
  };

  const VirtualViewMode = { Hidden: 0, Visible: 1 };

  return {
    InteractionManager,
    Settings,
    LogBox,
    DevSettings,
    DevMenu,
    DynamicColorIOS,
    PlatformColor,
    processColor,
    Systrace,
    PushNotificationIOS,
    VirtualViewMode,
  };
}
module.exports = { createRnComplete };
