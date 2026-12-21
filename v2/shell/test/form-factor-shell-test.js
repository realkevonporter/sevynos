"use strict";
// ARM A3: TV left-rail/D-pad/overscan + tablet touch/split/keyboard.
const assert = require("assert");
const {
  TV_RAIL, TV_APPS, tvLayout, createTvFocus,
  TABLET_APPS, tabletLayout, createTabletSplit, createKeyboardHook,
} = require("../src/form-factor-shell-model");

let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; };

// TV layout: overscan-safe, rail + media grid fit inside safe area.
const tv = tvLayout(1920, 1080);
ok(tv.overscanX === 96 && tv.overscanY === 54, "5% overscan");
ok(tv.railWidth >= 96, "rail width");
ok(tv.columns === 4 && tv.tileWidth > 200, "media grid");
ok(TV_APPS[0].id === "video" && TV_APPS[1].id === "music", "media first");
ok(TV_RAIL[0].id === "home", "left rail home first");

// D-pad: rail vertical, right into grid, left back, clamps.
const f = createTvFocus(TV_RAIL.length, TV_APPS.length, tv.columns);
ok(f.zone === "rail" && f.rail === 0, "focus starts rail");
f.move("down"); ok(f.rail === 1, "rail down");
f.move("up"); f.move("up"); ok(f.rail === 0, "rail clamps top");
f.move("right"); ok(f.zone === "grid" && f.index === 0, "right into grid");
f.move("right"); ok(f.index === 1, "grid right");
f.move("down"); ok(f.index === 5, "grid down a row");
f.move("left"); f.move("left"); ok(f.zone === "rail", "left from col0 back to rail");
ok(f.select().kind === "rail", "select rail");
f.move("right"); ok(f.select().kind === "app", "select app");
for (let i = 0; i < 20; i++) f.move("down");
ok(f.index < TV_APPS.length, "grid clamps bottom");

// Tablet: touch targets, split only when wide, keyboard hook.
const tab = tabletLayout(1180, 820);
ok(tab.touchTarget >= 48, "tablet touch target");
ok(tab.splitView === true && tab.columns === 6, "tablet wide split");
ok(tabletLayout(700, 1000).splitView === false, "narrow no split");
const split = createTabletSplit(tab);
ok(split.openSplit("music") === false, "split needs primary");
split.open("browser");
ok(split.openSplit("browser") === false, "split refuses same app");
ok(split.openSplit("music") === true && split.secondary === "music", "split opens");
split.goHome(); ok(split.primary === null && split.secondary === null, "home clears");
ok(TABLET_APPS.length >= 8, "tablet apps");
const kb = createKeyboardHook();
ok(kb.visible === false, "keyboard hidden");
kb.focus("search"); ok(kb.visible && kb.field === "search", "keyboard focus");
kb.blur(); ok(!kb.visible && kb.field === null, "keyboard blur");

console.log(`form-factor-shell-test: ${n} checks pass`);
