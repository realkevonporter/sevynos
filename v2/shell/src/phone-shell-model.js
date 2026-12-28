"use strict";
// SevynOS ARM A1 — phone shell model (shared core, phone form factor).
//
// Plain CommonJS like rn/renderer/tokens.js so node tests require it
// directly and esbuild bundles it into phone.js unchanged; the .d.ts
// beside it is the TS shape. No token VALUES are copied here — layout
// derives from the shared tokens, so desktop and phone stay in harmony
// when tokens change (Kevon 2026-12-21: ARM starts while desktop is
// ~80% so both systems evolve together, not as a fork).
//
// Telephony is honest: with no modem (QEMU, Pi) every call/text verb
// rejects with code "no-modem". Nothing here fakes a sent text or a
// connected call — real telephony lands with a modem backend (A2+).

const { tokens } = require("../../rn/renderer/tokens");

/** Form factor from surface size. Phone = narrow portrait. */
function formFactor(width, height) {
  if (!(width > 0) || !(height > 0)) return "desktop";
  if (width <= 600 && height >= width) return "phone";
  if (width <= 1100) return "tablet";
  return "desktop";
}

/**
 * Responsive phone layout tokens, derived from shared tokens.
 * Touch targets never go below 44pt (Apple HIG minimum).
 */
function phoneLayout(width, height) {
  const w = width > 0 ? width : 390;
  const h = height > 0 ? height : 844;
  const margin = tokens.spacing.scale[4]; // 16
  const columns = w >= 430 ? 4 : 4;
  const gap = tokens.spacing.scale[3]; // 12
  const iconSize = Math.floor((w - margin * 2 - gap * (columns - 1)) / columns);
  return {
    width: w,
    height: h,
    margin,
    gap,
    columns,
    iconSize: Math.max(56, Math.min(76, iconSize)),
    touchTarget: Math.max(44, tokens.spacing.scale[6]), // >= 44
    statusBarHeight: 44,
    homeIndicatorHeight: 24,
    dockHeight: 84,
    radius: tokens.radii.dock,
    titleSize: 28,
    bodySize: Math.max(15, tokens.type.body.size + 2),
  };
}

/**
 * Home-screen ORDERING preference only — never existence. The
 * installed registry (appd, via Sevyn.listApps()) decides which
 * apps exist; this list only floats the texts + calls core and
 * the everyday apps to the front of the grid (Kevon: mobile
 * core). Ids are real registry ids: the phone app is "calls",
 * the same .sevyn bundle the laptop runs — no mobile fork, no
 * placeholder tile for an app that is not installed.
 */
const PHONE_APPS = Object.freeze([
  { id: "messages", label: "Messages", core: true, iconId: "messages" },
  { id: "calls", label: "Calls", core: true, iconId: "calls" },
  { id: "browser", label: "Browser", core: false, iconId: "browser" },
  { id: "camera", label: "Camera", core: false, iconId: "camera" },
  { id: "photos", label: "Photos", core: false, iconId: "photos" },
  { id: "music", label: "Music", core: false, iconId: "music" },
  { id: "store", label: "Store", core: false, iconId: "store" },
  { id: "settings", label: "Settings", core: false, iconId: "settings" },
]);

/** Glass dock preference (A2), same order family as desktop dock core. */
const PHONE_DOCK_APPS = Object.freeze(["messages", "calls", "browser", "settings"]);

/**
 * Registry entries that are real apps but never home-screen
 * tiles: the Music mini player is Music's floating companion
 * window, launched from Music's now-playing bar (the desktop
 * shell filters the same id — MINI_PLAYER_APP_ID in apps.ts).
 */
const PHONE_HIDDEN_APPS = Object.freeze(["music-mini-player"]);

/**
 * Home grid from the installed registry: preferred apps first
 * (in PHONE_APPS order, only when installed), then every other
 * installed app in registry order. Hidden companion apps and
 * duplicate ids never tile. Entries pass through untouched —
 * name/colour/glyph/icons/singleInstance are the registry's.
 */
function phoneHomeApps(installed) {
  if (!Array.isArray(installed)) return [];
  const byId = new Map();
  for (const app of installed) {
    if (!app || typeof app.id !== "string" || app.id === "") continue;
    if (PHONE_HIDDEN_APPS.includes(app.id)) continue;
    if (!byId.has(app.id)) byId.set(app.id, app);
  }
  const ordered = [];
  for (const pref of PHONE_APPS) {
    const app = byId.get(pref.id);
    if (app) {
      ordered.push(app);
      byId.delete(pref.id);
    }
  }
  for (const app of byId.values()) ordered.push(app);
  return ordered;
}

/**
 * Dock from the installed registry: dock-preferred apps that are
 * installed, in preference order, filled from the home order up
 * to four tiles so a guest without (say) Browser still gets a
 * full dock of real apps. Never invents a tile.
 */
function phoneDockApps(installed) {
  const home = phoneHomeApps(installed);
  const byId = new Map(home.map((a) => [a.id, a]));
  const dock = [];
  for (const id of PHONE_DOCK_APPS) {
    const app = byId.get(id);
    if (app) dock.push(app);
  }
  for (const app of home) {
    if (dock.length >= PHONE_DOCK_APPS.length) break;
    if (!dock.includes(app)) dock.push(app);
  }
  return dock;
}

/**
 * Tap-to-launch, the desktop dock's contract: a running
 * single-instance app is focused (its window raised), anything
 * else launches a real window via appd. Returns the honest
 * outcome — ok only when appd/the host accepted; a refused or
 * throwing launch is { ok: false } for the shell to surface,
 * never a fake "opened" state.
 */
function launchPhoneApp(app, runningIds, launch, focus) {
  if (!app || typeof app.id !== "string" || app.id === "") {
    return { ok: false, action: "launch", error: "unknown app" };
  }
  const running = Array.isArray(runningIds) && runningIds.includes(app.id);
  const action = running && app.singleInstance !== false ? "focus" : "launch";
  const verb = action === "focus" ? focus : launch;
  if (typeof verb !== "function") {
    return { ok: false, action, error: "launch unavailable" };
  }
  try {
    return verb(app.id)
      ? { ok: true, action }
      : { ok: false, action, error: "refused" };
  } catch (e) {
    return { ok: false, action, error: e && e.message ? e.message : "launch failed" };
  }
}

const DAYS = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
function formatPhoneClock(date) {
  const h24 = date.getHours();
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  const m = String(date.getMinutes()).padStart(2, "0");
  return h + ":" + m;
}
function formatPhoneDate(date) {
  return DAYS[date.getDay()] + ", " + MONTHS[date.getMonth()] + " " + date.getDate();
}
/** Honest battery: null/absent data (QEMU) -> null, never a fake %. */
function batteryLabel(status) {
  if (!status || status.battery === undefined || status.battery === null || status.battery === "") return null;
  const pct = Number(status.battery);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return Math.round(pct) + "%" + (status["battery.state"] === "charging" ? " charging" : "");
}
/**
 * Passcode entry (A2): 6 digits, verified ONLY via host verify
 * (Sevyn.verifyPasscode — host enforces escalating lockout).
 * verify(code) -> {ok, retryAfter, error?}. No verify fn = honest
 * "unavailable", never a fake unlock.
 */
function createPasscodeEntry(verify, nowFn) {
  const now = nowFn || (() => Date.now());
  let digits = "";
  let lockedUntil = 0;
  let lastError = null;
  return {
    get digits() { return digits; },
    get lockedUntil() { return lockedUntil; },
    get lastError() { return lastError; },
    get available() { return typeof verify === "function"; },
    press(d) {
      if (!/^[0-9]$/.test(d)) return { state: "ignored" };
      if (now() < lockedUntil) return { state: "locked-out", retryAfter: Math.ceil((lockedUntil - now()) / 1000) };
      if (typeof verify !== "function") { lastError = "unavailable"; return { state: "unavailable" }; }
      digits += d;
      if (digits.length < 6) return { state: "entering", count: digits.length };
      const code = digits; digits = "";
      let res;
      try { res = verify(code); } catch (e) { res = { ok: false, retryAfter: 0, error: "verify" }; }
      if (res && res.ok) { lastError = null; return { state: "unlocked" }; }
      if (res && res.error) { lastError = res.error; return { state: "error", error: res.error }; }
      lastError = null;
      const retry = res && res.retryAfter > 0 ? res.retryAfter : 0;
      if (retry > 0) lockedUntil = now() + retry * 1000;
      return { state: "wrong", retryAfter: retry };
    },
    delete() { digits = digits.slice(0, -1); return digits.length; },
    clear() { digits = ""; },
  };
}

/**
 * Passcode record state from a `sevyn lock status` exec answer
 * ("<exit>\npasscode: yes|no|corrupt\nlocked: ..."). The host
 * verify function existing says NOTHING about whether a passcode
 * is set (GF65 2026-12-23: fresh emulator guest showed a pad with
 * no passcode behind it — no digits could ever unlock). Corrupt
 * answers exit 1 with the field present, so the field decides,
 * not the exit code alone. Anything unparseable is "unknown" —
 * never guessed as unset (that would fake-unlock a set device).
 */
function parsePasscodeStatus(out) {
  if (typeof out !== "string" || out.startsWith("ERR")) return "unknown";
  const nl = out.indexOf("\n");
  const body = nl < 0 ? out : out.slice(nl + 1);
  const m = body.match(/(?:^|\n)passcode\s*:\s*([^\s]+)/);
  if (!m) return "unknown";
  if (m[1] === "yes") return "set";
  if (m[1] === "no") return "unset";
  if (m[1] === "corrupt") return "corrupt";
  return "unknown";
}

/**
 * What a tap on the lock screen does, by passcode state:
 * set -> pad; unset -> onboarding (first run) or home;
 * corrupt/unknown -> honest blocked state, never a pad into
 * the void and never a fake unlock.
 */
function lockTapAction(passcodeStatus, onboardingCompleted) {
  if (passcodeStatus === "set") return "pad";
  if (passcodeStatus === "unset") {
    return onboardingCompleted === "1" ? "home" : "onboarding";
  }
  if (passcodeStatus === "corrupt") return "corrupt";
  return "unknown";
}

/**
 * Phone navigation state machine.
 * lock --unlock--> home; lock --onboarding--> onboarding --> home.
 * Any state --lock--> lock. There is no in-shell "app" screen:
 * a home/dock tap launches the real app window (appd) over the
 * shell, and closing it reveals home again — the shell never
 * renders a placeholder in an app's place.
 */
function createPhoneShell() {
  let screen = "lock";
  return {
    get screen() {
      return screen;
    },
    unlock() {
      if (screen !== "lock") return false;
      screen = "home";
      return true;
    },
    startOnboarding() {
      if (screen !== "lock") return false;
      screen = "onboarding";
      return true;
    },
    completeOnboarding() {
      if (screen !== "onboarding") return false;
      screen = "home";
      return true;
    },
    lock() {
      screen = "lock";
      return true;
    },
  };
}

/**
 * Telephony backend interface. `modem` is null on QEMU/Pi today.
 * Every verb rejects honestly instead of pretending success.
 */
function validNumber(to) {
  return typeof to === "string" && /^\+?[0-9][0-9 ()-]{2,}$/.test(to.trim());
}
function createTelephony(modem) {
  const unavailable = (verb) => {
    const err = new Error(
      "telephony unavailable: no modem on this device (" + verb + ")",
    );
    err.code = "no-modem";
    return Promise.reject(err);
  };
  const badNumber = () => {
    const err = new Error("invalid phone number");
    err.code = "invalid-number";
    return Promise.reject(err);
  };
  const delegate = (verb, args) => {
    if (!modem) return unavailable(verb);
    if (typeof modem[verb] !== "function") return unavailable(verb);
    return modem[verb](...args);
  };
  return {
    get hasModem() {
      return modem != null;
    },
    // VoLTE call audio unproven until OnePlus 6T hardware (A4 label).
    volteAudio: "unproven",
    sendText(to, body) {
      if (!modem) return unavailable("sendText");
      if (!validNumber(to) || !body) return badNumber();
      return delegate("sendText", [to, body]);
    },
    placeCall(to) {
      if (!modem) return unavailable("placeCall");
      if (!validNumber(to)) return badNumber();
      return delegate("placeCall", [to]);
    },
    answerCall() { return delegate("answerCall", []); },
    hangupCall() { return delegate("hangupCall", []); },
    listConversations() { return delegate("listConversations", []); },
    listMessages() { return delegate("listMessages", []); },
    signalState() { return delegate("signalState", []); },
  };
}
/**
 * ModemManager/QMI backend (A4): run(argv) -> Promise<JSON string>
 * from v2/arm/telephony-backend.py. No modem -> backend rejects
 * code "no-modem"; propagated honestly, never faked.
 */
function createMmcliTelephony(run) {
  if (typeof run !== "function") return createTelephony(null);
  const call = async (verb, extra) => {
    const out = JSON.parse(await run(["telephony", verb, ...(extra || [])]));
    if (!out.ok) {
      const err = new Error(out.error || verb + " failed");
      err.code = out.code || "modem-error";
      throw err;
    }
    return out;
  };
  return createTelephony({
    sendText: (to, body) => call("send", ["--to", to, "--body", body]),
    placeCall: (to) => call("call", ["--to", to]),
    answerCall: () => call("answer"),
    hangupCall: () => call("hangup"),
    listConversations: () => call("messages"),
    listMessages: () => call("messages"),
    signalState: () => call("status"),
  });
}

module.exports = { formFactor, phoneLayout, PHONE_APPS, PHONE_DOCK_APPS, PHONE_HIDDEN_APPS, phoneHomeApps, phoneDockApps, launchPhoneApp, formatPhoneClock, formatPhoneDate, batteryLabel, createPasscodeEntry, parsePasscodeStatus, lockTapAction, createPhoneShell, createTelephony, createMmcliTelephony, validNumber };
