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
  { id: "messages", label: "Messages", core: true },
  { id: "phone", label: "Phone", core: true },
  { id: "browser", label: "Browser", core: false },
  { id: "camera", label: "Camera", core: false },
  { id: "photos", label: "Photos", core: false },
  { id: "music", label: "Music", core: false },
  { id: "store", label: "Store", core: false },
  { id: "settings", label: "Settings", core: false },
]);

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
    lock() {
      screen = "lock";
      app = null;
      return true;
    },
    openApp(id) {
      if (screen === "lock") return false;
      if (!PHONE_APPS.some((a) => a.id === id)) return false;
      screen = "app";
      app = id;
      return true;
    },
    goHome() {
      if (screen === "lock") return false;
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
function createTelephony(modem) {
  const unavailable = (verb) => {
    const err = new Error(
      "telephony unavailable: no modem on this device (" + verb + ")",
    );
    err.code = "no-modem";
    return Promise.reject(err);
  };
  return {
    get hasModem() {
      return modem != null;
    },
    sendText(to, body) {
      if (!modem) return unavailable("sendText");
      return modem.sendText(to, body);
    },
    placeCall(to) {
      if (!modem) return unavailable("placeCall");
      return modem.placeCall(to);
    },
    listConversations() {
      if (!modem) return unavailable("listConversations");
      return modem.listConversations();
    },
  };
}

module.exports = { formFactor, phoneLayout, PHONE_APPS, createPhoneShell, createTelephony };
