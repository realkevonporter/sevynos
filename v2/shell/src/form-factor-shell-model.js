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
  { id: "store", label: "Store", iconId: "store" },
  { id: "settings", label: "Settings", iconId: "settings" },
]);
/** Media apps first on TV. */
const TV_APPS = Object.freeze([
  { id: "video", label: "Video", iconId: "video" },
  { id: "music", label: "Music", iconId: "music" },
  { id: "radio", label: "Sevyn Radio", iconId: "radio" },
  { id: "browser", label: "Browser", iconId: "browser" },
  { id: "photos", label: "Photos", iconId: "photos" },
  { id: "store", label: "Store", iconId: "store" },
  { id: "settings", label: "Settings", iconId: "settings" },
  { id: "files", label: "Files", iconId: "files" },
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

module.exports = {
  TV_RAIL, TV_APPS, tvLayout, createTvFocus,
  TABLET_APPS, tabletLayout, createTabletSplit, createKeyboardHook,
};
