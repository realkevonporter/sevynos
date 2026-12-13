"use strict";
// Node unit test for the Genesis shell follow-up helpers
// (v2/shell/src/genesis-shell.ts): menu-appearance payload,
// placement policy, backdrop-blur region helpers (retained for
// the future layer-surface split; NOT registered by the shell
// while it is one Background surface — see genesis-shell.ts),
// context-menu
// decision, tiling/shortcut reply parsing, dock drag payload.
//
// Run: node v2/shell/test/genesis-shell-test.js

const assert = require("node:assert/strict");
const esbuild = require("../node_modules/esbuild");
const path = require("node:path");

const built = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "genesis-shell.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
});
const compiled = new module.constructor();
compiled._compile(built.outputFiles[0].text, "genesis-shell.ts");
const g = compiled.exports;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

check("placement policy is center", () => {
  assert.equal(g.PLACEMENT_POLICY, "center");
});

check("menu appearance sends resolved accent hex, never the name", () => {
  const p = g.menuAppearancePayload("dark", "violet");
  assert.equal(p.mode, "dark");
  assert.match(p.accent, /^#[0-9A-Fa-f]{6}$/);
  const light = g.menuAppearancePayload("light", "violet");
  assert.equal(light.mode, "light");
  assert.match(light.accent, /^#[0-9A-Fa-f]{6}$/);
});

check("menu appearance defaults unknown mode to dark", () => {
  assert.equal(g.menuAppearancePayload("sepia", "blue").mode, "dark");
});

check("topbar blur region spans the surface", () => {
  assert.deepEqual(g.topbarBlurRegion(1920, 32), {
    id: "topbar",
    x: 0,
    y: 0,
    w: 1920,
    h: 32,
    radius: 1,
  });
  assert.equal(g.topbarBlurRegion(0, 32), null);
  assert.equal(g.topbarBlurRegion(1920, 0), null);
});

check("dock blur region rounds the pill rect", () => {
  assert.deepEqual(g.dockBlurRegion(760.4, 1000.6, 400.2, 72, 20), {
    id: "dock",
    x: 760,
    y: 1001,
    w: 400,
    h: 72,
    radius: 20,
  });
  assert.equal(g.dockBlurRegion(0, 0, 0, 72, 20), null);
});

check("blur region dedupe", () => {
  const a = g.dockBlurRegion(10, 20, 300, 60, 20);
  assert.equal(g.sameBlurRegion(a, g.dockBlurRegion(10, 20, 300, 60, 20)), true);
  assert.equal(g.sameBlurRegion(a, g.dockBlurRegion(11, 20, 300, 60, 20)), false);
  assert.equal(g.sameBlurRegion(a, null), false);
  assert.equal(g.sameBlurRegion(null, null), true);
});

check("shell answers only the bare-desktop context request", () => {
  assert.equal(g.shellAnswersContextMenu({ session: "", appId: "" }), true);
  assert.equal(
    g.shellAnswersContextMenu({ session: "runtime:1", appId: "files" }),
    false,
  );
  assert.equal(g.shellAnswersContextMenu({ session: "", appId: "files" }), false);
});

check("tiling reply parses; empty/garbage is null", () => {
  assert.deepEqual(
    g.parseTilingState(
      JSON.stringify({ v: 1, ok: true, tiling: true, current: 2, windows: [] }),
    ),
    { tiling: true, current: 2 },
  );
  assert.equal(g.parseTilingState(""), null);
  assert.equal(g.parseTilingState("not json"), null);
  assert.equal(g.parseTilingState(JSON.stringify({ ok: true })), null);
});

check("shortcut bindings keep only bound entries", () => {
  const reply = JSON.stringify({
    v: 1,
    ok: true,
    op: "global-shortcuts-list",
    shortcuts: [
      {
        session: "runtime:1",
        id: "talk",
        description: "Push to talk",
        trigger: "F9",
        bound: true,
      },
      {
        session: "runtime:1",
        id: "lock-steal",
        description: "",
        trigger: "",
        bound: false,
        error: "reserved by system shortcut lock",
      },
      { session: "runtime:2", id: "mute", trigger: "CTRL+m", bound: true },
    ],
  });
  assert.deepEqual(g.parseShortcutBindings(reply), [
    { session: "runtime:1", id: "talk", description: "Push to talk", trigger: "F9" },
    { session: "runtime:2", id: "mute", description: "", trigger: "CTRL+m" },
  ]);
  assert.deepEqual(g.parseShortcutBindings(""), []);
  assert.deepEqual(g.parseShortcutBindings("garbage"), []);
});

check("dock drag payload carries app id + name", () => {
  assert.deepEqual(g.dockDragItems("files", "Files"), [
    { mime: "application/x-sevyn-app", data: "files" },
    { mime: "text/plain", data: "Files" },
  ]);
});

console.log(`genesis-shell-test: ${passed} checks passed`);
