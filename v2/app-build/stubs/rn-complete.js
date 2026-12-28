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
  const interactionListeners = new Map();
  function emitInteraction(name) {
    const set = interactionListeners.get(name);
    if (set)
      Array.from(set).forEach((cb) => {
        try {
          cb();
        } catch (e) {}
      });
  }
  function flush() {
    scheduled = false;
    if (handles.size > 0 && deadline < 0) return;
    const tasks = queue;
    queue = [];
    tasks.forEach((t) => {
      try {
        if (t.gen) {
          // Generator task ({gen} shape): step it across
          // macrotasks so a long task never blocks a frame;
          // resolve with the generator's return value.
          const iterator = t.gen();
          const step = () => {
            try {
              const next = iterator.next();
              if (next.done) t.resolve(next.value);
              else setTimeout(step, 0);
            } catch (e) {
              t.reject(e);
            }
          };
          step();
          return;
        }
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
        task: typeof task === "function" ? task : null,
        gen:
          task && typeof task === "object" && typeof task.gen === "function"
            ? task.gen
            : null,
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
      const first = handles.size === 0;
      handles.add(h);
      if (first) emitInteraction("interactionStart");
      return h;
    },
    clearInteractionHandle(h) {
      const had = handles.delete(h);
      if (had && handles.size === 0) {
        emitInteraction("interactionComplete");
        if (queue.length) schedule();
      }
    },
    setDeadline(ms) {
      deadline = ms;
      if (queue.length) schedule();
    },
    Events: {
      interactionStart: "interactionStart",
      interactionComplete: "interactionComplete",
    },
    addListener(name, cb) {
      if (!interactionListeners.has(name)) interactionListeners.set(name, new Set());
      interactionListeners.get(name).add(cb);
      return { remove: () => interactionListeners.get(name).delete(cb) };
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
  let savedConsole = null;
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
      savedConsole = { warn: console.warn, error: console.error };
      ["warn", "error"].forEach((level) => {
        const orig = savedConsole[level];
        console[level] = function () {
          const msg = Array.prototype.join.call(arguments, " ");
          if (!LogBox.shouldIgnore(msg)) orig.apply(console, arguments);
        };
      });
    },
    uninstall() {
      if (savedConsole && typeof console !== "undefined") {
        console.warn = savedConsole.warn;
        console.error = savedConsole.error;
      }
      savedConsole = null;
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
    if (spec.light == null && spec.dark == null)
      throw loud("DynamicColorIOS requires at least one of {light, dark}");
    const dark = scheme() === "dark";
    const hc = deps.isHighContrast && deps.isHighContrast();
    // Fallback chain: high-contrast variant, then scheme variant,
    // then the other scheme (a one-sided spec still paints).
    const chain = hc
      ? dark
        ? [spec.highContrastDark, spec.dark, spec.highContrastLight, spec.light]
        : [spec.highContrastLight, spec.light, spec.highContrastDark, spec.dark]
      : dark
        ? [spec.dark, spec.light]
        : [spec.light, spec.dark];
    for (const pick of chain) if (pick != null) return pick;
    throw loud("DynamicColorIOS requires {light, dark}");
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
    tertiaryLabel: { light: "#3c3c434d", dark: "#ebebf54d" },
    quaternaryLabel: { light: "#3c3c432e", dark: "#ebebf52e" },
    placeholderText: { light: "#3c3c434d", dark: "#ebebf54d" },
    tertiarySystemBackground: { light: "#ffffff", dark: "#2c2c2e" },
    systemGroupedBackground: { light: "#f2f2f7", dark: "#000000" },
    secondarySystemGroupedBackground: { light: "#ffffff", dark: "#1c1c1e" },
    tertiarySystemGroupedBackground: { light: "#f2f2f7", dark: "#2c2c2e" },
    systemFill: { light: "#78788033", dark: "#7878805c" },
    secondarySystemFill: { light: "#78788029", dark: "#78788052" },
    tertiarySystemFill: { light: "#7676801f", dark: "#7676803d" },
    quaternarySystemFill: { light: "#74748014", dark: "#7676802e" },
    systemGray: { light: "#8e8e93", dark: "#8e8e93" },
    systemGray2: { light: "#aeaeb2", dark: "#636366" },
    systemGray3: { light: "#c7c7cc", dark: "#48484a" },
    systemGray4: { light: "#d1d1d6", dark: "#3a3a3c" },
    systemGray5: { light: "#e5e5ea", dark: "#2c2c2e" },
    systemGray6: { light: "#f2f2f7", dark: "#1c1c1e" },
    systemOrange: { light: "#ff9500", dark: "#ff9f0a" },
    systemYellow: { light: "#ffcc00", dark: "#ffd60a" },
    systemTeal: { light: "#5ac8fa", dark: "#64d2ff" },
    systemIndigo: { light: "#5856d6", dark: "#5e5ce6" },
    systemPurple: { light: "#af52de", dark: "#bf5af2" },
    systemPink: { light: "#ff2d55", dark: "#ff375f" },
    link: { light: "#007aff", dark: "#0a84ff" },
    opaqueSeparator: { light: "#c6c6c8", dark: "#38383a" },
  };
  const ANDROID_COLORS = {
    "@android:color/white": { light: "#ffffff", dark: "#ffffff" },
    "@android:color/black": { light: "#000000", dark: "#000000" },
    "@android:color/transparent": { light: "transparent", dark: "transparent" },
    "@android:color/background_dark": { light: "#000000", dark: "#000000" },
    "@android:color/background_light": { light: "#ffffff", dark: "#ffffff" },
    "@android:color/primary_text_light": { light: "#000000", dark: "#ffffff" },
    "@android:color/primary_text_dark": { light: "#ffffff", dark: "#ffffff" },
    "@android:color/secondary_text_light": { light: "#3c3c4399", dark: "#ebebf599" },
    "@android:color/holo_blue_bright": { light: "#00ddff", dark: "#00ddff" },
    "@android:color/holo_blue_light": { light: "#33b5e5", dark: "#33b5e5" },
    "@android:color/holo_blue_dark": { light: "#0099cc", dark: "#0099cc" },
    "@android:color/holo_green_light": { light: "#99cc00", dark: "#99cc00" },
    "@android:color/holo_green_dark": { light: "#669900", dark: "#669900" },
    "@android:color/holo_red_light": { light: "#ff4444", dark: "#ff4444" },
    "@android:color/holo_red_dark": { light: "#cc0000", dark: "#cc0000" },
    "@android:color/holo_orange_light": { light: "#ffbb33", dark: "#ffbb33" },
    "@android:color/holo_orange_dark": { light: "#ff8800", dark: "#ff8800" },
  };
  function PlatformColor() {
    // Vendored: PlatformColor(...names) — first resolvable name
    // wins (fallback list). Unknown names stay loud when no
    // fallback resolves.
    const names = Array.prototype.slice.call(arguments);
    if (names.length === 0) throw loud("PlatformColor requires a color name");
    for (const name of names) {
      const entry = PLATFORM_COLORS[name] || ANDROID_COLORS[name];
      if (entry) return scheme() === "dark" ? entry.dark : entry.light;
    }
    throw loud(
      "PlatformColor '" + names.join("', '") + "' — unknown SevynOS system color",
    );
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
      const raw = m[1].split(",").map((p) => p.trim());
      const chan = (v) =>
        v.endsWith("%") ? Math.round(parseFloat(v) * 2.55) : Math.round(parseFloat(v));
      const a =
        raw.length > 3
          ? Math.round(
              (raw[3].endsWith("%") ? parseFloat(raw[3]) / 100 : parseFloat(raw[3])) *
                255,
            )
          : 255;
      const clamp = (v) => Math.max(0, Math.min(255, v));
      return (
        ((clamp(a) << 24) |
          (clamp(chan(raw[0])) << 16) |
          (clamp(chan(raw[1])) << 8) |
          clamp(chan(raw[2]))) >>>
        0
      );
    }
    m = str.match(/^hsla?\(([^)]+)\)$/i);
    if (m) {
      const raw = m[1].split(",").map((p) => p.trim());
      const h = (((parseFloat(raw[0]) % 360) + 360) % 360) / 360;
      const s = Math.max(0, Math.min(1, parseFloat(raw[1]) / 100));
      const l = Math.max(0, Math.min(1, parseFloat(raw[2]) / 100));
      const a = raw.length > 3 ? Math.round(parseFloat(raw[3]) * 255) : 255;
      const f = (n) => {
        const k = (n + h * 12) % 12;
        return Math.round(
          255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))),
        );
      };
      return ((a << 24) | (f(0) << 16) | (f(8) << 8) | f(4)) >>> 0;
    }
    const NAMED = {
      transparent: 0,
      black: 0xff000000,
      white: 0xffffffff,
      red: 0xffff0000,
      green: 0xff008000,
      blue: 0xff0000ff,
      yellow: 0xffffff00,
      cyan: 0xff00ffff,
      magenta: 0xffff00ff,
      gray: 0xff808080,
      grey: 0xff808080,
      orange: 0xffffa500,
      purple: 0xff800080,
      pink: 0xffffc0cb,
      brown: 0xffa52a2a,
      lime: 0xff00ff00,
      navy: 0xff000080,
      teal: 0xff008080,
      silver: 0xffc0c0c0,
      maroon: 0xff800000,
      olive: 0xff808000,
      aqua: 0xff00ffff,
      fuchsia: 0xffff00ff,
    };
    const named = NAMED[str.toLowerCase()];
    if (named !== undefined) return named >>> 0;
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
    measure(name, fn) {
      Systrace.beginEvent(name);
      try {
        return fn();
      } finally {
        Systrace.endEvent();
      }
    },
    async measureAsync(name, fn) {
      Systrace.beginAsyncEvent(name, 0);
      try {
        return await fn();
      } finally {
        Systrace.endAsyncEvent(name, 0);
      }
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
  const scheduledLocal = new Map();
  let nextLocalId = 1;
  let badgeNumber = 0;
  function pushPermissions() {
    const s = host();
    let granted = !!(s && typeof s.notify === "function");
    if (granted && typeof s.hasPermission === "function") {
      try {
        granted = s.hasPermission("notifications") === true;
      } catch (e) {}
    }
    return { alert: granted, badge: granted, sound: granted };
  }
  const PushNotificationIOS = {
    presentLocalNotification(details) {
      const s = host();
      if (!s || typeof s.notify !== "function")
        throw loud("PushNotificationIOS.presentLocalNotification — no host notify");
      s.notify(details.alertTitle || "Notification", details.alertBody || "");
      if (typeof details.applicationIconBadgeNumber === "number")
        badgeNumber = details.applicationIconBadgeNumber;
    },
    scheduleLocalNotification(details) {
      const when = details.fireDate
        ? new Date(details.fireDate).getTime() - Date.now()
        : 0;
      const id = nextLocalId++;
      const entry = { id, details, fireDate: details.fireDate || null, timer: null };
      entry.timer = setTimeout(
        () => {
          scheduledLocal.delete(id);
          PushNotificationIOS.presentLocalNotification(details);
        },
        Math.max(0, when),
      );
      if (entry.timer && typeof entry.timer.unref === "function") entry.timer.unref();
      scheduledLocal.set(id, entry);
      return id;
    },
    cancelAllLocalNotifications() {
      scheduledLocal.forEach((e) => clearTimeout(e.timer));
      scheduledLocal.clear();
    },
    cancelLocalNotifications(userInfo) {
      const keys = Object.keys(userInfo || {});
      Array.from(scheduledLocal.values()).forEach((e) => {
        const info = (e.details && e.details.userInfo) || {};
        if (keys.every((k) => info[k] === userInfo[k])) {
          clearTimeout(e.timer);
          scheduledLocal.delete(e.id);
        }
      });
    },
    getScheduledLocalNotifications(cb) {
      cb(Array.from(scheduledLocal.values()).map((e) => e.details));
    },
    requestPermissions() {
      return Promise.resolve(pushPermissions());
    },
    checkPermissions(cb) {
      cb(pushPermissions());
    },
    abandonPermissions() {
      badgeNumber = 0;
    },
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
    setApplicationIconBadgeNumber(n) {
      badgeNumber = Math.max(0, Math.floor(n) || 0);
      const s = host();
      if (s && typeof s.setStatus === "function") {
        try {
          s.setStatus("app.badge", String(badgeNumber));
        } catch (e) {}
      }
    },
    getApplicationIconBadgeNumber(cb) {
      cb(badgeNumber);
    },
    FetchResult: {
      NewData: "UIBackgroundFetchResultNewData",
      NoData: "UIBackgroundFetchResultNoData",
      ResultFailed: "UIBackgroundFetchResultFailed",
    },
  };

  const VirtualViewMode = Object.freeze({ Visible: 0, Prerender: 1, Hidden: 2 });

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
