"use strict";
// RN completion track: formerly loud-unsupported exports, real JS
// implementations. Byte-identical copies in app-build/stubs + tokrah/shim.
//
// Settings defaults database (Track 2): module-level shared store.
// The registry (SettingsManager turbo spec) and react-native.js
// (Settings export) each createRnComplete() separately — with a
// per-instance store the two diverged: a value set through the
// turbo spec was invisible to Settings.get and vice versa. One
// shared store + watcher registry, persisted to rn-settings.json
// in the app's files dir, is the NSUserDefaults equivalent.
const sharedSettingsStore = {};
const sharedSettingsWatchers = new Map();
let sharedSettingsNextWatch = 1;
let sharedSettingsLoadedRaw = null;
const sharedSettingsSeededKeys = new Set();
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

  // Settings (iOS NSUserDefaults shape): shared store (above),
  // watchers fire on set/delete, changes emit `settingsUpdated`
  // on the device bus (vendored Settings.ios listens there and
  // fires its watchKeys), persisted via host app files.
  const settingsStore = sharedSettingsStore;
  const watchers = sharedSettingsWatchers;
  function settingsHost() {
    return host();
  }
  // Reload when the persisted file changed under us (another
  // surface/process wrote it, or the host appeared after load):
  // file values merge over the store; keys only in memory stay.
  function settingsReload() {
    const s = settingsHost();
    // Host-registered defaults seed missing keys only, never
    // override a persisted or set value (registerDefaults).
    if (s && s.settingsDefaults && typeof s.settingsDefaults === "object") {
      Object.keys(s.settingsDefaults).forEach((k) => {
        if (!(k in settingsStore)) {
          settingsStore[k] = s.settingsDefaults[k];
          sharedSettingsSeededKeys.add(k);
        }
      });
    }
    if (!s || typeof s.appFileRead !== "function") return;
    try {
      const raw = s.appFileRead("rn-settings.json");
      if (typeof raw !== "string" || !raw || raw === sharedSettingsLoadedRaw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") Object.assign(settingsStore, parsed);
      sharedSettingsLoadedRaw = raw;
    } catch (e) {}
  }
  function settingsPersist() {
    const s = settingsHost();
    // Registered defaults are not stored values: exclude seeded
    // keys from the persisted database until explicitly set.
    const stored = {};
    Object.keys(settingsStore).forEach((k) => {
      if (!sharedSettingsSeededKeys.has(k)) stored[k] = settingsStore[k];
    });
    const raw = JSON.stringify(stored);
    sharedSettingsLoadedRaw = raw;
    if (s && typeof s.appFileWrite === "function") {
      try {
        s.appFileWrite("rn-settings.json", raw);
      } catch (e) {
        /* in-process truth kept */
      }
    }
    if (s && typeof s.settingsSet === "function") {
      try {
        s.settingsSet(raw);
      } catch (e) {
        /* in-process truth kept */
      }
    }
  }
  function settingsNotify(changedValues) {
    const changedKeys = Object.keys(changedValues);
    if (!changedKeys.length) return;
    watchers.forEach((w) => {
      if (w.keys.some((k) => changedKeys.indexOf(k) >= 0)) {
        try {
          w.cb();
        } catch (e) {}
      }
    });
    const emitter =
      typeof globalThis !== "undefined" ? globalThis.__rctDeviceEventEmitter : null;
    if (emitter && typeof emitter.emit === "function") {
      try {
        emitter.emit("settingsUpdated", changedValues);
      } catch (e) {}
    }
  }
  settingsReload();
  const Settings = {
    get(key) {
      settingsReload();
      return settingsStore[key];
    },
    set(values) {
      settingsReload();
      const changed = {};
      Object.keys(values || {}).forEach((k) => {
        if (values[k] === undefined) {
          if (k in settingsStore) {
            delete settingsStore[k];
            changed[k] = undefined;
          }
          return;
        }
        if (settingsStore[k] !== values[k]) changed[k] = values[k];
        settingsStore[k] = values[k];
        sharedSettingsSeededKeys.delete(k);
      });
      settingsPersist();
      settingsNotify(changed);
    },
    delete(keys) {
      settingsReload();
      const changed = {};
      (Array.isArray(keys) ? keys : [keys]).forEach((k) => {
        if (k in settingsStore) {
          delete settingsStore[k];
          changed[k] = undefined;
        }
      });
      settingsPersist();
      settingsNotify(changed);
    },
    watchKeys(keys, cb) {
      const id = sharedSettingsNextWatch++;
      watchers.set(id, { keys: Array.isArray(keys) ? keys : [keys], cb });
      return id;
    },
    clearWatch(id) {
      watchers.delete(id);
    },
    _dump() {
      settingsReload();
      return Object.assign({}, settingsStore);
    },
  };

  // LogBox: real ignore-pattern state; shouldIgnore is the filter the
  // console hook consults. install() wraps console.warn/error once
  // and captures into the store (Wave D — previously it only
  // filtered, so addLog was the only way in and the store stayed
  // empty). LogBox.Surface is the on-screen surface: a component
  // (SevynOS extension, needs deps.React from the shim) rendering
  // the captured logs as a badge + list; apps/shell mount it in
  // dev. Without React wired, Surface throws loud instead of
  // rendering nothing silently.
  const ignorePatterns = [];
  const logBoxLogs = [];
  const logBoxListeners = new Set();
  let ignoreAll = false;
  let installed = false;
  let savedConsole = null;
  function logBoxNotify() {
    logBoxListeners.forEach((fn) => {
      try {
        fn(logBoxLogs.slice());
      } catch {}
    });
  }
  function logBoxPush(entry) {
    logBoxLogs.push(entry);
    if (logBoxLogs.length > 100) logBoxLogs.shift();
    logBoxNotify();
  }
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
          if (LogBox.shouldIgnore(msg)) return;
          logBoxPush({ level, message: { content: msg } });
          orig.apply(console, arguments);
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
    clearAllLogs() {
      logBoxLogs.length = 0;
      logBoxNotify();
    },
    addListener(fn) {
      if (typeof fn === "function") logBoxListeners.add(fn);
      return {
        remove() {
          logBoxListeners.delete(fn);
        },
      };
    },
    getLogs() {
      return logBoxLogs.slice();
    },
    // On-screen surface (Wave D). Renders nothing when the store
    // is empty; otherwise a bottom badge with the count and the
    // latest messages, so captured warnings are visible in-app
    // instead of store-only. Requires deps.React (the shim wires
    // it); loud when unwired.
    Surface(props) {
      const React = deps.React;
      if (!React || typeof React.createElement !== "function")
        throw loud("LogBox.Surface — React not wired into rn-complete");
      const p = props || {};
      const [logs, setLogs] = React.useState(() => logBoxLogs.slice());
      React.useEffect(() => {
        setLogs(logBoxLogs.slice());
        const sub = LogBox.addListener(setLogs);
        return () => sub.remove();
      }, []);
      if (!logs.length) return null;
      const shown = logs.slice(-(typeof p.max === "number" ? p.max : 3));
      return React.createElement(
        "View",
        {
          testID: p.testID || "sevyn-logbox-surface",
          accessibilityRole: "alert",
          accessibilityLabel: logs.length + " LogBox messages",
          style: [
            {
              position: "absolute",
              left: 12,
              right: 12,
              bottom: 12,
              backgroundColor: "#7f1d1d",
              borderRadius: 8,
              padding: 10,
            },
            p.style,
          ],
        },
        React.createElement(
          "Text",
          { style: { color: "#ffffff", fontSize: 13, fontWeight: "700" } },
          "LogBox: " + logs.length + (logs.length === 1 ? " message" : " messages"),
        ),
        shown.map((log, i) =>
          React.createElement(
            "Text",
            {
              key: i,
              style: { color: "#fecaca", fontSize: 12, marginTop: 4 },
            },
            String((log.message && log.message.content) || log.message || "").slice(
              0,
              200,
            ),
          ),
        ),
      );
    },
    addLog(log) {
      if (!installed || !log) return;
      const message =
        log.message && typeof log.message === "object"
          ? log.message.content || ""
          : String(log.message || "");
      if (LogBox.shouldIgnore(message)) return;
      logBoxPush(log);
    },
    addConsoleLog(level) {
      if (!installed) return;
      const args = Array.prototype.slice.call(arguments, 1);
      const message = args.map((a) => String(a)).join(" ");
      if (LogBox.shouldIgnore(message)) return;
      logBoxPush({ level: level || "warn", message: { content: message } });
    },
    addException(error) {
      if (!installed || !error) return;
      logBoxPush({
        level: "fatal",
        message: { content: String(error.message || error) },
        exception: error,
      });
      const s = host();
      if (s && typeof s.notify === "function") {
        try {
          s.notify({
            title: "App error",
            body: String(error.message || error).slice(0, 120),
          });
        } catch (e) {}
      }
    },
    _logs: logBoxLogs,
  };

  // DevSettings / DevMenu: menu-item registry is real; reload is
  // the host Sevyn.reload verb (host re-execs with same argv),
  // loud only off-host (never fake).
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
    onFastRefresh() {
      const s = host();
      if (s && typeof s.setStatus === "function") {
        try {
          s.setStatus("dev.fastRefresh", String(Date.now()));
        } catch (e) {}
      }
    },
    _setProfilingEnabled(enabled) {
      Systrace.setEnabled(!!enabled);
    },
    setProfilingEnabled(enabled) {
      Systrace.setEnabled(!!enabled);
    },
    toggleElementInspector() {
      DevSettings._inspectorEnabled = !DevSettings._inspectorEnabled;
      const s = host();
      if (s && typeof s.setStatus === "function") {
        try {
          s.setStatus("dev.elementInspector", DevSettings._inspectorEnabled ? "1" : "0");
        } catch (e) {}
      }
      return DevSettings._inspectorEnabled;
    },
    _inspectorEnabled: false,
    setIsShakeToShowDevMenuEnabled(enabled) {
      // Recorded truthfully; desktop has no shake sensor, DevMenu
      // remains reachable via DevMenu.show()/menu items.
      DevSettings._shakeToShowDevMenu = !!enabled;
    },
    _shakeToShowDevMenu: true,
    _menuItems: menuItems,
  };
  const DevMenu = {
    show() {
      const titles = Array.from(menuItems.keys());
      if (typeof deps.presentDialog === "function") {
        // Real menu: system dialog lists registered items; the
        // chosen handler actually runs. Cancel/dismiss runs none.
        return deps
          .presentDialog("alert", {
            title: "Dev menu",
            message: titles.length ? "" : "No dev menu items registered",
            buttons: titles
              .map((text) => ({ text }))
              .concat([{ text: "Cancel", style: "cancel" }]),
            type: "default",
          })
          .then((answer) => {
            if (!answer || answer.index >= titles.length) return false;
            const handler = menuItems.get(titles[answer.index]);
            if (handler) handler();
            return true;
          });
      }
      const s = host();
      if (s && typeof s.notify === "function") {
        const ok = s.notify({
          title: "Dev menu",
          body: titles.join(", ") || "No dev menu items registered",
        });
        if (ok === true) return true;
      }
      throw loud("DevMenu.show — no host surface");
    },
    _menuItems: menuItems,
  };

  // Colors: DynamicColorIOS/PlatformColor return the vendored
  // opaque native-colour markers ({dynamic:{...}} /
  // {semantic:[...]}). Painters resolve them at PAINT time against
  // the live scheme — the reconciler renderer via
  // resolvePaintColor below, Fabric via the SevynOS
  // PlatformColorParser + mount sentinel resolution — so a
  // light/dark flip recolours without a JS re-render.
  function DynamicColorIOS(spec) {
    if (!spec || typeof spec !== "object")
      throw loud("DynamicColorIOS requires {light, dark}");
    if (spec.light == null && spec.dark == null)
      throw loud("DynamicColorIOS requires at least one of {light, dark}");
    return {
      dynamic: {
        light: spec.light,
        dark: spec.dark,
        highContrastLight: spec.highContrastLight,
        highContrastDark: spec.highContrastDark,
      },
    };
  }
  // Resolve a colour value at paint time: markers pick the
  // current scheme/high-contrast variant (fallback chain:
  // high-contrast, scheme, other scheme — a one-sided spec still
  // paints); semantic names pick the system table; anything else
  // passes through unchanged.
  function resolvePaintColor(color) {
    if (!color || typeof color !== "object") return color;
    const dark = scheme() === "dark";
    const hc = deps.isHighContrast && deps.isHighContrast();
    if (color.dynamic) {
      const spec = color.dynamic;
      const chain = hc
        ? dark
          ? [spec.highContrastDark, spec.dark, spec.highContrastLight, spec.light]
          : [spec.highContrastLight, spec.light, spec.highContrastDark, spec.dark]
        : dark
          ? [spec.dark, spec.light]
          : [spec.light, spec.dark];
      for (const pick of chain) if (pick != null) return resolvePaintColor(pick);
      return undefined;
    }
    const names = color.semantic || color.resource_paths;
    if (Array.isArray(names)) {
      for (const name of names) {
        const entry = PLATFORM_COLORS[name] || ANDROID_COLORS[name];
        if (entry) return dark ? entry.dark : entry.light;
      }
      if (color.fallback != null) return resolvePaintColor(color.fallback);
      throw loud(
        "PlatformColor '" + names.join("', '") + "' — unknown SevynOS system color",
      );
    }
    return color;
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
    // Vendored: PlatformColor(...names, {fallback}?) — first
    // resolvable name wins at paint time. Unknown names stay loud
    // when no fallback resolves (validated here, at call time, so
    // a typo fails where it was written, not at paint).
    const args = Array.prototype.slice.call(arguments);
    let fallback;
    if (
      args.length > 0 &&
      args[args.length - 1] &&
      typeof args[args.length - 1] === "object"
    )
      fallback = args.pop().fallback;
    const names = args;
    if (names.length === 0) throw loud("PlatformColor requires a color name");
    const known = names.some((name) => PLATFORM_COLORS[name] || ANDROID_COLORS[name]);
    if (!known && fallback == null)
      throw loud(
        "PlatformColor '" + names.join("', '") + "' — unknown SevynOS system color",
      );
    return fallback == null ? { semantic: names } : { semantic: names, fallback };
  }
  function processColor(color) {
    if (color == null) return null;
    if (typeof color === "number") return color >>> 0;
    // Opaque native colours: vendored processColorObject processes
    // each dynamic variant and passes semantic names through —
    // the platform resolves them at paint time.
    if (typeof color === "object") {
      if (color.dynamic) {
        const d = color.dynamic;
        return {
          dynamic: {
            light: d.light == null ? null : processColor(d.light),
            dark: d.dark == null ? null : processColor(d.dark),
            highContrastLight:
              d.highContrastLight == null ? null : processColor(d.highContrastLight),
            highContrastDark:
              d.highContrastDark == null ? null : processColor(d.highContrastDark),
          },
        };
      }
      if (color.semantic || color.resource_paths) return color;
      throw loud("processColor — unparseable color object");
    }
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
    beginEvent(name, args) {
      const n = typeof name === "function" ? name() : name;
      if (tracing) trace.push({ type: "begin", name: n, args, t: Date.now() });
    },
    endEvent(args) {
      if (tracing) trace.push({ type: "end", args, t: Date.now() });
    },
    trace(name, fn, args) {
      Systrace.beginEvent(name, args);
      try {
        return fn();
      } finally {
        Systrace.endEvent();
      }
    },
    beginAsyncEvent(name, cookieOrArgs) {
      const n = typeof name === "function" ? name() : name;
      const cookie =
        typeof cookieOrArgs === "number" ? cookieOrArgs : Systrace._nextCookie++;
      const args = typeof cookieOrArgs === "number" ? undefined : cookieOrArgs;
      if (tracing)
        trace.push({ type: "asyncBegin", name: n, cookie, args, t: Date.now() });
      return cookie;
    },
    endAsyncEvent(name, cookie, args) {
      const n = typeof name === "function" ? name() : name;
      if (tracing) trace.push({ type: "asyncEnd", name: n, cookie, args, t: Date.now() });
    },
    counterEvent(name, value) {
      const n = typeof name === "function" ? name() : name;
      if (tracing) trace.push({ type: "counter", name: n, value, t: Date.now() });
    },
    _nextCookie: 0,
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

  // PushNotificationIOS: local via host notify; remote via the
  // on-device push registry (`sevyn notify register|push`, Track P).
  // Registration mints/persists a per-app device token and emits
  // `register`; delivery posts the banner and queues a `remote`
  // event this module polls (peek + dedupe, so the expo shim's
  // drain of the same queue is not stolen). External senders reach
  // the registry through the Sevyn push relay (push.sevynos.org,
  // `sevyn notify relay` reports the configured relay): the expo
  // shim registers this device token there for an
  // ExponentPushToken[sevyn-...], and the relay drain poll (app JS
  // + overlay `sevyn notify relay-poll`) delivers through
  // `sevyn notify push` into this same remote-event queue.
  const pushListeners = {};
  const scheduledLocal = new Map();
  let nextLocalId = 1;
  let badgeNumber = 0;
  let pushToken = null;
  let pushPollTimer = null;
  const pushSeen = new Set();
  function persistPush() {
    const s = host();
    if (!s || typeof s.appFileWrite !== "function") return;
    try {
      s.appFileWrite(
        "rn-push-local.json",
        JSON.stringify({
          badgeNumber,
          pushToken,
          nextLocalId,
          scheduled: Array.from(scheduledLocal.values()).map((e) => ({
            id: e.id,
            details: e.details,
            fireDate: e.fireDate,
          })),
        }),
      );
    } catch (e) {}
  }
  function armLocal(entry) {
    const when = entry.fireDate ? new Date(entry.fireDate).getTime() - Date.now() : 0;
    entry.timer = setTimeout(
      () => {
        scheduledLocal.delete(entry.id);
        persistPush();
        PushNotificationIOS.presentLocalNotification(entry.details);
      },
      Math.max(0, when),
    );
    if (entry.timer && typeof entry.timer.unref === "function") entry.timer.unref();
  }
  // Re-arm scheduled local notifications persisted before restart.
  try {
    const s0 = host();
    if (s0 && typeof s0.appFileRead === "function") {
      const raw = s0.appFileRead("rn-push-local.json");
      if (typeof raw === "string" && raw) {
        const saved = JSON.parse(raw);
        badgeNumber = saved.badgeNumber || 0;
        pushToken = saved.pushToken || null;
        nextLocalId = saved.nextLocalId || 1;
        (saved.scheduled || []).forEach((e) => {
          const entry = {
            id: e.id,
            details: e.details,
            fireDate: e.fireDate,
            timer: null,
          };
          scheduledLocal.set(entry.id, entry);
          armLocal(entry);
        });
      }
    }
  } catch (e) {}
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

  function pushQuote(v) {
    return (
      '"' +
      String(v)
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\$/g, "\\$")
        .replace(/`/g, "\\`") +
      '"'
    );
  }
  function pushExecJson(command) {
    const s = host();
    const run =
      s && typeof s.execAsync === "function"
        ? s.execAsync
        : s && typeof s.exec === "function"
          ? s.exec
          : null;
    if (!run || !s.appId)
      return Promise.reject(loud("PushNotificationIOS — no SevynOS host/app identity"));
    return Promise.resolve(run(command)).then((raw) => {
      const text = String(raw == null ? "" : raw);
      const nl = text.indexOf("\n");
      if (nl < 0) throw loud("PushNotificationIOS — bad CLI reply");
      const code = parseInt(text.slice(0, nl), 10);
      const out = text.slice(nl + 1).trim();
      let parsed = null;
      try {
        parsed = JSON.parse(out);
      } catch (e) {}
      if (code !== 0 || (parsed && parsed.ok === false))
        throw loud(
          "PushNotificationIOS — " + ((parsed && parsed.error) || out || "exit " + code),
        );
      return parsed;
    });
  }
  function pushDecodeData(dataB64) {
    if (!dataB64) return {};
    try {
      const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const bytes = [];
      let acc = 0;
      let bits = 0;
      for (const ch of String(dataB64)) {
        if (ch === "=") break;
        const v = B64.indexOf(ch);
        if (v < 0) continue;
        acc = (acc << 6) | v;
        bits += 6;
        if (bits >= 8) {
          bits -= 8;
          bytes.push((acc >> bits) & 255);
        }
      }
      let text = "";
      for (let i = 0; i < bytes.length;) {
        const b = bytes[i];
        if (b < 0x80) {
          text += String.fromCharCode(b);
          i += 1;
        } else if ((b & 0xe0) === 0xc0) {
          text += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
          i += 2;
        } else if ((b & 0xf0) === 0xe0) {
          text += String.fromCharCode(
            ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f),
          );
          i += 3;
        } else {
          const cp =
            ((b & 0x07) << 18) |
            ((bytes[i + 1] & 0x3f) << 12) |
            ((bytes[i + 2] & 0x3f) << 6) |
            (bytes[i + 3] & 0x3f);
          const v = cp - 0x10000;
          text += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
          i += 4;
        }
      }
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" ? parsed : { value: parsed };
    } catch (e) {
      return {};
    }
  }
  function emitPush(type, payload) {
    (pushListeners[type] || []).slice().forEach((fn) => {
      try {
        fn(payload);
      } catch (e) {}
    });
  }
  function remoteNotification(ev) {
    const data = pushDecodeData(ev.dataB64);
    return {
      identifier: ev.identifier || ev.id,
      alertTitle: ev.title || "",
      alertBody: ev.body || "",
      userInfo: data,
      remote: true,
      getMessage: () => ev.body || ev.title || "",
      getData: () => data,
      getBadgeCount: () => badgeNumber,
      finish: () => {},
    };
  }
  function pollRemotePush() {
    const s = host();
    if (!s || !s.appId) return Promise.resolve([]);
    return pushExecJson("sevyn notify events --app " + pushQuote(s.appId) + " --peek")
      .then((reply) => {
        const events = reply && Array.isArray(reply.events) ? reply.events : [];
        const fresh = [];
        events.forEach((ev) => {
          if (!ev || ev.kind !== "remote") return;
          const key = String(ev.id || ev.identifier || ev.ts);
          if (pushSeen.has(key)) return;
          pushSeen.add(key);
          if (pushSeen.size > 200) pushSeen.delete(pushSeen.values().next().value);
          const note = remoteNotification(ev);
          fresh.push(note);
          emitPush("notification", note);
        });
        return fresh;
      })
      .catch(() => []);
  }
  function ensurePushPolling() {
    if (pushPollTimer !== null) return;
    pollRemotePush();
    pushPollTimer = setInterval(pollRemotePush, 3000);
    if (pushPollTimer && typeof pushPollTimer.unref === "function") pushPollTimer.unref();
  }
  const PushNotificationIOS = {
    presentLocalNotification(details) {
      const s = host();
      if (!s || typeof s.notify !== "function")
        throw loud("PushNotificationIOS.presentLocalNotification — no host notify");
      const ok = s.notify({
        title: details.alertTitle || "Notification",
        body: details.alertBody || details.alertTitle || "Notification",
      });
      if (ok === false)
        throw loud(
          "PushNotificationIOS.presentLocalNotification — host notify refused (notifications permission?)",
        );
      (pushListeners.localNotification || []).slice().forEach((fn) => {
        try {
          fn(details);
        } catch (e) {}
      });
      if (typeof details.applicationIconBadgeNumber === "number")
        badgeNumber = details.applicationIconBadgeNumber;
    },
    scheduleLocalNotification(details) {
      const id = nextLocalId++;
      const entry = { id, details, fireDate: details.fireDate || null, timer: null };
      scheduledLocal.set(id, entry);
      armLocal(entry);
      persistPush();
      return id;
    },
    cancelAllLocalNotifications() {
      scheduledLocal.forEach((e) => clearTimeout(e.timer));
      scheduledLocal.clear();
      persistPush();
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
      persistPush();
    },
    getScheduledLocalNotifications(cb) {
      cb(Array.from(scheduledLocal.values()).map((e) => e.details));
    },
    requestPermissions() {
      const s = host();
      if (s && s.appId && (s.execAsync || s.exec)) {
        return pushExecJson("sevyn notify request --app " + pushQuote(s.appId))
          .then((reply) => {
            const granted = !!(reply && reply.granted);
            return { alert: granted, badge: granted, sound: granted };
          })
          .catch(() => pushPermissions());
      }
      return Promise.resolve(pushPermissions());
    },
    checkPermissions(cb) {
      this.requestPermissions().then((perms) => cb(perms));
    },
    abandonPermissions() {
      badgeNumber = 0;
      pushToken = null;
      persistPush();
      const s = host();
      if (s && s.appId && (s.execAsync || s.exec)) {
        pushExecJson("sevyn notify unregister --app " + pushQuote(s.appId)).catch(
          () => {},
        );
      }
    },
    registerForRemoteNotifications() {
      const s = host();
      if (!s || !s.appId || !(s.execAsync || s.exec)) {
        const err = loud(
          "PushNotificationIOS remote registration — no SevynOS host/app identity",
        );
        emitPush("registrationError", err);
        return Promise.reject(err);
      }
      return pushExecJson("sevyn notify register --app " + pushQuote(s.appId))
        .then((reply) => {
          if (!reply || !reply.token)
            throw loud("PushNotificationIOS registration — registry gave no token");
          pushToken = reply.token;
          persistPush();
          ensurePushPolling();
          emitPush("register", pushToken);
          return pushToken;
        })
        .catch((err) => {
          emitPush("registrationError", err);
          throw err;
        });
    },
    addEventListener(type, handler) {
      (pushListeners[type] = pushListeners[type] || []).push(handler);
      if (type === "notification") ensurePushPolling();
      return {
        remove: () => this.removeEventListener(type, handler),
      };
    },
    removeEventListener(type, handler) {
      if (pushListeners[type])
        pushListeners[type] = pushListeners[type].filter((h) => h !== handler);
    },
    getInitialNotification() {
      const s = host();
      if (!s || !s.appId || !(s.execAsync || s.exec)) return Promise.resolve(null);
      return pushExecJson("sevyn notify events --app " + pushQuote(s.appId) + " --peek")
        .then((reply) => {
          const events = reply && Array.isArray(reply.events) ? reply.events : [];
          for (let i = events.length - 1; i >= 0; i--) {
            if (events[i].kind === "remote") return remoteNotification(events[i]);
          }
          return null;
        })
        .catch(() => null);
    },
    // SevynOS extensions: current device token + relay truth.
    __sevynPushToken: () => pushToken,
    __sevynPollRemote: pollRemotePush,
    setApplicationIconBadgeNumber(n) {
      badgeNumber = Math.max(0, Math.floor(n) || 0);
      persistPush();
      const s = host();
      if (s && typeof s.setStatus === "function") {
        try {
          s.setStatus("app.badge", String(badgeNumber));
        } catch (e) {}
      }
      // Real Dock badge store (`sevyn notify badge --set`).
      if (s && s.appId && typeof s.execAsync === "function") {
        try {
          Promise.resolve(
            s.execAsync("sevyn notify badge --app " + s.appId + " --set " + badgeNumber),
          ).catch(() => {});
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
    resolvePaintColor,
    Systrace,
    PushNotificationIOS,
    VirtualViewMode,
  };
}
module.exports = { createRnComplete };
