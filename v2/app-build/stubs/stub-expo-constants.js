// SevynOS — expo-constants: live host identity, never fabricated.
//
// Every field is a real host value or null. The old stub invented
// deviceYearClass (the current year), installationId (the appId —
// the same "per-install" id for every install), deviceName
// ("SevynOS"), systemFonts ([] — claiming no fonts exist) and
// manifest ({}). Those are gone: the host does not expose a device
// year class, a per-install id, a font list or an Expo manifest, so
// they report null until it does. Forward-compatible host fields
// (Sevyn.deviceYearClass, Sevyn.installationId, Sevyn.expoExtra,
// Sevyn.scheme/schemes, Sevyn.systemFonts, ...) are read when a
// future host provides them.
//
// Real sources used today:
//   appId/appName  — Sevyn.appId / Sevyn.appName (host --app identity)
//   version/build  — Sevyn.listApps() row for this appId (registry
//                    manifest version/build), cached per launch
//   deviceName     — /proc/sys/kernel/hostname via `sevyn files cat`
//                    (the shell About path), cached; null when the
//                    app has no cli.exec permission or off-host
//   statusBarHeight— Sevyn.topBarHeight (real shell bar height)
"use strict";

function host() {
  return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : {};
}
function hostPresent() {
  return typeof Sevyn !== "undefined" && !!Sevyn;
}
function str(v) {
  return typeof v === "string" && v ? v : null;
}
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// One sync `sevyn` CLI run: "<exit-code>\n<body>" (the shell
// readSetting/about pattern). Null off-host, on refusal (no
// cli.exec permission) or on a non-zero exit — never a guess.
function execBody(cmdline) {
  const h = host();
  if (typeof h.exec !== "function") return null;
  try {
    const raw = String(h.exec(cmdline) || "");
    const nl = raw.indexOf("\n");
    if (nl < 0 || parseInt(raw.slice(0, nl), 10) !== 0) return null;
    const body = raw.slice(nl + 1).trim();
    return body === "" ? null : body;
  } catch {
    return null;
  }
}

const cache = {};
function cached(key, read) {
  if (!(key in cache)) cache[key] = read();
  return cache[key];
}

// This app's registry row ({id,name,version,build,...}) or null.
// Cached: version/build cannot change during a launch, and
// expoConfig is read on render paths.
function ownApp() {
  return cached("ownApp", () => {
    const h = host();
    if (typeof h.listApps !== "function" || !str(h.appId)) return null;
    try {
      const apps = h.listApps();
      if (!Array.isArray(apps)) return null;
      return apps.find((a) => a && a.id === h.appId) || null;
    } catch {
      return null;
    }
  });
}

function deviceName() {
  const h = host();
  return (
    str(h.deviceName) ||
    cached("deviceName", () => execBody("sevyn files cat /proc/sys/kernel/hostname"))
  );
}

function scheme() {
  const h = host();
  if (str(h.scheme)) return h.scheme;
  if (Array.isArray(h.schemes) && str(h.schemes[0])) return h.schemes[0];
  return null;
}

const started = Date.now();
// Per-launch session id. CSPRNG when a real one exists; otherwise a
// launch-timestamp id — unique per launch, not a security token,
// and not claimed to be one.
const sessionId = (() => {
  try {
    const c = typeof crypto !== "undefined" ? crypto : null;
    if (
      c &&
      typeof c.getRandomValues === "function" &&
      ((c.subtle && typeof c.subtle.digest === "function") ||
        typeof c.randomUUID === "function")
    ) {
      const bytes = new Uint8Array(16);
      c.getRandomValues(bytes);
      return (
        "sevynos-" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
      );
    }
  } catch {}
  return "sevynos-" + started.toString(36);
})();

const Constants = {
  get expoConfig() {
    const h = host();
    const app = ownApp();
    return {
      name: str(h.appName) || (app && str(app.name)) || str(h.appId),
      slug: str(h.appId),
      version: str(h.appVersion) || (app && str(app.version)) || str(h.version),
      // No Expo config is embedded in a .sevyn bundle today: scheme
      // and extra are real host values when provided, else null —
      // never an invented scheme or a fabricated extra object.
      scheme: scheme(),
      extra:
        h.expoExtra && typeof h.expoExtra === "object"
          ? h.expoExtra
          : h.extra && typeof h.extra === "object"
            ? h.extra
            : null,
      platforms: ["sevyn"],
      // No Android/iOS identity exists for a SevynOS app; the appId
      // is not an Android package or iOS bundle id, so these stay
      // null instead of borrowing it.
      android: null,
      ios: null,
    };
  },
  expoRuntimeVersion: null,
  expoVersion: null,
  get deviceName() {
    return deviceName();
  },
  // The host exposes no device year class; the current year is not
  // one. Null until the host reports the real value.
  get deviceYearClass() {
    return num(host().deviceYearClass);
  },
  get isDevice() {
    return hostPresent();
  },
  platform: { sevyn: {} },
  get systemFonts() {
    const fonts = host().systemFonts;
    return Array.isArray(fonts) ? fonts : null;
  },
  // No Expo manifest is served to .sevyn apps.
  manifest: null,
  manifest2: null,
  easConfig: null,
  sessionId,
  // Installed .sevyn apps are standalone; there is no Expo Go /
  // store-client runtime on SevynOS.
  appOwnership: "standalone",
  executionEnvironment: "standalone",
  get statusBarHeight() {
    const h = host();
    const v = num(h.statusBarHeight);
    return v !== null ? v : num(h.topBarHeight);
  },
  // Per-install id: the host does not mint one yet. The appId is
  // NOT an installation id (identical on every install), and the
  // machine id is a device identifier, not a per-install one — so
  // this is null until the host provides a real per-install value.
  get installationId() {
    return str(host().installationId);
  },
  get nativeAppVersion() {
    const h = host();
    const app = ownApp();
    return str(h.appVersion) || (app && str(app.version)) || str(h.version);
  },
  get nativeBuildVersion() {
    const h = host();
    if (str(h.appBuild)) return h.appBuild;
    const app = ownApp();
    return app && num(app.build) ? String(app.build) : null;
  },
  get linkingUri() {
    const s = scheme();
    return s ? s + "://" : null;
  },
};

module.exports = {
  default: Constants,
  Constants,
  ExecutionEnvironment: {
    Bare: "bare",
    Standalone: "standalone",
    StoreClient: "storeClient",
  },
  AppOwnership: { Standalone: "standalone", Expo: "expo", Guest: "guest" },
};
Object.defineProperty(module.exports, "__esModule", { value: true });
