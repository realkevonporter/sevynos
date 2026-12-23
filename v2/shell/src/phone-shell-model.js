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

/** Home-screen apps: texts + calls core first (Kevon: mobile core). */
const PHONE_APPS = Object.freeze([
  { id: "messages", label: "Messages", core: true, iconId: "messages" },
  { id: "phone", label: "Phone", core: true, iconId: "calls" },
  { id: "browser", label: "Browser", core: false, iconId: "browser" },
  { id: "camera", label: "Camera", core: false, iconId: "camera" },
  { id: "photos", label: "Photos", core: false, iconId: "photos" },
  { id: "music", label: "Music", core: false, iconId: "music" },
  { id: "store", label: "Store", core: false, iconId: "store" },
  { id: "settings", label: "Settings", core: false, iconId: "settings" },
]);

/** Glass dock apps (A2), same order family as desktop dock core. */
const PHONE_DOCK_APPS = Object.freeze(["messages", "phone", "browser", "settings"]);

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
 * lock --unlock--> home --open(app)--> app --home--> home
 * Any state --lock--> lock. Opening an app while locked is refused.
 */
function createPhoneShell() {
  let screen = "lock";
  let app = null;
  return {
    get screen() {
      return screen;
    },
    get app() {
      return app;
    },
    unlock() {
      if (screen !== "lock") return false;
      screen = "home";
      app = null;
      return true;
    },
    startOnboarding() {
      if (screen !== "lock") return false;
      screen = "onboarding";
      app = null;
      return true;
    },
    completeOnboarding() {
      if (screen !== "onboarding") return false;
      screen = "home";
      app = null;
      return true;
    },
    lock() {
      screen = "lock";
      app = null;
      return true;
    },
    openApp(id) {
      if (screen === "lock" || screen === "onboarding") return false;
      if (!PHONE_APPS.some((a) => a.id === id)) return false;
      screen = "app";
      app = id;
      return true;
    },
    goHome() {
      if (screen === "lock" || screen === "onboarding") return false;
      screen = "home";
      app = null;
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

module.exports = { formFactor, phoneLayout, PHONE_APPS, PHONE_DOCK_APPS, formatPhoneClock, formatPhoneDate, batteryLabel, createPasscodeEntry, parsePasscodeStatus, lockTapAction, createPhoneShell, createTelephony, createMmcliTelephony, validNumber };
