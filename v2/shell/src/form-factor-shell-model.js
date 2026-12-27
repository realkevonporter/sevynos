"use strict";
// SevynOS ARM A3 — TV + tablet shell models (shared core).
// Layout derives from shared tokens; no forked values. TV is the
// locked left-rail direction (2026-12-05): rail + media grid,
// D-pad focus, overscan-safe margins. Tablet is a touch variant of
// desktop: bigger targets, dock/launcher adapted, split-view ready.

const { tokens } = require("../../rn/renderer/tokens");

const TV_RAIL = Object.freeze([
  { id: "home", label: "Home", iconId: "store" },
  { id: "video", label: "Video", iconId: "video" },
  { id: "music", label: "Music", iconId: "music" },
  { id: "browser", label: "Browser", iconId: "browser" },
  { id: "games", label: "Games", iconId: "store" },
  { id: "store", label: "Store", iconId: "store" },
  { id: "settings", label: "Settings", iconId: "settings" },
]);
/** Media apps first on TV, then console games. */
const TV_APPS = Object.freeze([
  { id: "video", label: "Video", iconId: "video" },
  { id: "music", label: "Music", iconId: "music" },
  { id: "radio", label: "Sevyn Radio", iconId: "radio" },
  { id: "browser", label: "Browser", iconId: "browser" },
  { id: "photos", label: "Photos", iconId: "photos" },
  { id: "store", label: "Store", iconId: "store" },
  { id: "settings", label: "Settings", iconId: "settings" },
  { id: "files", label: "Files", iconId: "files" },
  { id: "underground", label: "Sevyn Underground", iconId: "store" },
  { id: "hero", label: "Sevyn Hero", iconId: "store" },
  { id: "runner", label: "Sevyn Runner", iconId: "store" },
]);

function tvLayout(width, height) {
  const w = width > 0 ? width : 1920;
  const h = height > 0 ? height : 1080;
  // Overscan-safe: 5% inset each side (broadcast safe area).
  const overscanX = Math.round(w * 0.05);
  const overscanY = Math.round(h * 0.05);
  const railWidth = Math.max(96, Math.round(w * 0.09));
  const gap = tokens.spacing.scale[5]; // 24-ish shared step
  const columns = w >= 1600 ? 4 : 3;
  const contentW = w - overscanX * 2 - railWidth - gap;
  const tileW = Math.floor((contentW - gap * (columns - 1)) / columns);
  return {
    width: w, height: h, overscanX, overscanY, railWidth, gap, columns,
    tileWidth: tileW, tileHeight: Math.round(tileW * 0.62),
    radius: tokens.radii.dock, focusRing: 3,
    titleSize: 40, bodySize: Math.max(20, tokens.type.body.size + 6),
  };
}

/**
 * D-pad focus: zone "rail" (vertical list) or "grid" (row-major).
 * Right from rail enters grid col 0; Left from grid col 0 returns to
 * rail. Moves clamp (no wrap) so focus never gets lost off-screen.
 */
function createTvFocus(railCount, appCount, columns) {
  let zone = "rail";
  let rail = 0;
  let index = 0;
  const cols = Math.max(1, columns || 4);
  const clampRail = (n) => Math.max(0, Math.min(railCount - 1, n));
  const clampIdx = (n) => Math.max(0, Math.min(appCount - 1, n));
  return {
    get zone() { return zone; },
    get rail() { return rail; },
    get index() { return index; },
    move(dir) {
      if (zone === "rail") {
        if (dir === "down") rail = clampRail(rail + 1);
        else if (dir === "up") rail = clampRail(rail - 1);
        else if (dir === "right" && appCount > 0) { zone = "grid"; index = clampIdx(Math.floor(index / cols) * cols); }
      } else {
        const col = index % cols;
        if (dir === "right" && col < cols - 1) index = clampIdx(index + 1);
        else if (dir === "left") { if (col === 0) zone = "rail"; else index = clampIdx(index - 1); }
        else if (dir === "down") index = clampIdx(index + cols);
        else if (dir === "up") index = clampIdx(index - cols);
      }
      return { zone, rail, index };
    },
    select() {
      return zone === "rail"
        ? { kind: "rail", id: TV_RAIL[rail] ? TV_RAIL[rail].id : null }
        : { kind: "app", id: TV_APPS[index] ? TV_APPS[index].id : null };
    },
  };
}

const TABLET_APPS = Object.freeze([
  { id: "browser", label: "Browser", iconId: "browser" },
  { id: "messages", label: "Messages", iconId: "messages" },
  { id: "music", label: "Music", iconId: "music" },
  { id: "photos", label: "Photos", iconId: "photos" },
  { id: "video", label: "Video", iconId: "video" },
  { id: "files", label: "Files", iconId: "files" },
  { id: "store", label: "Store", iconId: "store" },
  { id: "settings", label: "Settings", iconId: "settings" },
]);

function tabletLayout(width, height) {
  const w = width > 0 ? width : 1180;
  const h = height > 0 ? height : 820;
  const margin = tokens.spacing.scale[5];
  const gap = tokens.spacing.scale[4];
  const columns = w >= 1000 ? 6 : 5;
  const iconSize = Math.max(64, Math.min(88,
    Math.floor((w - margin * 2 - gap * (columns - 1)) / columns)));
  return {
    width: w, height: h, margin, gap, columns, iconSize,
    touchTarget: Math.max(48, tokens.spacing.scale[6]),
    dockHeight: 92, statusBarHeight: 36,
    radius: tokens.radii.dock,
    // Split view only when both panes keep a usable minimum.
    splitView: w >= 900,
    splitMinPane: 360,
    keyboardHeight: Math.round(h * 0.36),
    bodySize: Math.max(16, tokens.type.body.size + 2),
  };
}

/** Split-view state: secondary pane only if layout allows it. */
function createTabletSplit(layout) {
  let primary = null;
  let secondary = null;
  return {
    get primary() { return primary; },
    get secondary() { return secondary; },
    open(id) { primary = id; return true; },
    openSplit(id) {
      if (!layout.splitView || !primary || id === primary) return false;
      secondary = id; return true;
    },
    closeSplit() { secondary = null; },
    goHome() { primary = null; secondary = null; },
  };
}

/** On-screen keyboard hook state (host keyboard surface attaches). */
function createKeyboardHook() {
  let visible = false;
  let field = null;
  return {
    get visible() { return visible; },
    get field() { return field; },
    focus(fieldId) { field = fieldId; visible = true; return visible; },
    blur() { field = null; visible = false; },
  };
}

// Console / TV profile (2026-12-26): controller-first shell
// profile — gamepad mapping, suspend/resume (quick-resume)
// state machine, save integrity (checksum + rotating backups).
// Host owns process suspend/file IO; this owns the rules. A
// suspended title whose process died is "restart", never
// dressed as quick-resume.

const CONSOLE_GAMES = Object.freeze([
  { id: "underground", label: "Sevyn Underground", iconId: "store" },
  { id: "hero", label: "Sevyn Hero", iconId: "store" },
  { id: "runner", label: "Sevyn Runner", iconId: "store" },
]);

const CONSOLE_PROFILE = Object.freeze({
  id: "console-tv",
  label: "Console / TV",
  controllerFirst: true,
  overscanSafe: true,
  quickResumeSlots: 3,
  saveBackups: 3,
  buttons: Object.freeze({
    0: "confirm", 1: "back", 2: "context", 3: "search",
    4: "prev-tab", 5: "next-tab", 8: "quick-menu", 9: "pause",
    12: "up", 13: "down", 14: "left", 15: "right", 16: "home",
  }),
});

function consoleButtonAction(buttonIndex) {
  return CONSOLE_PROFILE.buttons[buttonIndex] || null;
}

function consoleStickDirection(x, y, deadzone) {
  const dz = deadzone === undefined ? 0.45 : deadzone;
  if (Math.abs(x) < dz && Math.abs(y) < dz) return null;
  if (Math.abs(x) >= Math.abs(y)) return x > 0 ? "right" : "left";
  return y > 0 ? "down" : "up";
}

function createQuickResume(slots) {
  const max = slots || CONSOLE_PROFILE.quickResumeSlots;
  const titles = new Map();
  let clock = 0;
  return {
    launch(id) {
      titles.set(id, { state: "running", suspendedAt: 0 });
      return "running";
    },
    suspend(id) {
      const entry = titles.get(id);
      if (!entry || entry.state !== "running") return null;
      entry.state = "suspended";
      entry.suspendedAt = ++clock;
      const suspended = [...titles.entries()]
        .filter(([, e]) => e.state === "suspended")
        .sort((a, b) => a[1].suspendedAt - b[1].suspendedAt);
      const evicted = [];
      while (suspended.length > max) {
        const [oldId] = suspended.shift();
        titles.set(oldId, { state: "closed", suspendedAt: 0 });
        evicted.push(oldId);
      }
      return { state: "suspended", evicted };
    },
    resume(id) {
      const entry = titles.get(id);
      if (!entry) return "restart";
      if (entry.state === "suspended") {
        entry.state = "running";
        return "quick-resume";
      }
      if (entry.state === "running") return "already-running";
      return "restart";
    },
    markDead(id) {
      if (titles.has(id)) titles.set(id, { state: "dead", suspendedAt: 0 });
    },
    stateOf(id) {
      const entry = titles.get(id);
      return entry ? entry.state : "closed";
    },
    suspendedIds() {
      return [...titles.entries()]
        .filter(([, e]) => e.state === "suspended")
        .map(([id]) => id);
    },
  };
}

function saveChecksum(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i) & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function wrapSave(payload) {
  return JSON.stringify({ v: 1, checksum: saveChecksum(payload), payload });
}

function unwrapSave(wrapped) {
  try {
    const doc = JSON.parse(wrapped);
    if (!doc || doc.v !== 1 || typeof doc.payload !== "string") return null;
    return saveChecksum(doc.payload) === doc.checksum ? doc.payload : null;
  } catch {
    return null;
  }
}

function createSaveBackups(cap) {
  const max = cap || CONSOLE_PROFILE.saveBackups;
  let slots = [];
  return {
    write(payload) {
      slots = [wrapSave(payload), ...slots].slice(0, max);
      return slots.length;
    },
    restore() {
      for (const slot of slots) {
        const payload = unwrapSave(slot);
        if (payload !== null) return payload;
      }
      return null;
    },
    corruptNewestForTest() {
      if (slots.length > 0) slots[0] = slots[0].replace(/"payload":"(.)/, '"payload":"X');
    },
    count() {
      return slots.length;
    },
  };
}

module.exports = {
  TV_RAIL, TV_APPS, tvLayout, createTvFocus,
  TABLET_APPS, tabletLayout, createTabletSplit, createKeyboardHook,
  CONSOLE_GAMES, CONSOLE_PROFILE, consoleButtonAction,
  consoleStickDirection, createQuickResume,
  saveChecksum, wrapSave, unwrapSave, createSaveBackups,
};
