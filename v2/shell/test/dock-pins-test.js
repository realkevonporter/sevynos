"use strict";
// Node unit test for dock pins (v2/shell/src/dock-pins.ts).
// Pure logic — no host, no Sevyn global. The behaviour pinned
// here (Kevon, 2027-01-01): no pins file = the preinstalled
// defaults; a written file (even empty) is the user's truth;
// stale/duplicate/Launcher ids never resolve as pins; Add
// appends, Remove drops, neither mutates the input.
//
// Run: node v2/shell/test/dock-pins-test.js

const assert = require("node:assert/strict");
const esbuild = require("../node_modules/esbuild");
const path = require("node:path");

const built = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "dock-pins.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
});
const compiled = new module.constructor();
compiled._compile(built.outputFiles[0].text, "dock-pins.ts");
const pins = compiled.exports;

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log("ok - " + name);
}

const INSTALLED = [
  "files",
  "terminal",
  "browser",
  "settings",
  "music",
  "photos",
  "calendar",
  "notes",
  "calculator",
  "camera",
  "video",
  "calls",
  "store",
  "messages",
  "tokrah",
  "maps",
  "monitor",
];

check("no pins file resolves to the preinstalled defaults", () => {
  const resolved = pins.resolvePins(null, INSTALLED);
  assert.deepEqual(resolved, INSTALLED.slice(0, 15));
  assert.ok(!resolved.includes("maps"), "Store apps are not default pins");
  assert.ok(!resolved.includes("launcher"), "Launcher is never a pin");
});

check("defaults filter to installed apps only", () => {
  assert.deepEqual(pins.resolvePins(null, ["files", "maps"]), ["files"]);
});

check("a written empty pins file is respected (Launcher-only dock)", () => {
  assert.deepEqual(pins.resolvePins([], INSTALLED), []);
});

check("stored pins keep order, drop stale, duplicate, and Launcher ids", () => {
  assert.deepEqual(
    pins.resolvePins(["maps", "gone", "files", "maps", "launcher"], INSTALLED),
    ["maps", "files"],
  );
});

check("Add appends a new pin without mutating the input", () => {
  const before = ["files", "music"];
  const after = pins.setPinned(before, "maps", true, INSTALLED);
  assert.deepEqual(after, ["files", "music", "maps"]);
  assert.deepEqual(before, ["files", "music"]);
});

check("Add is a no-op for an existing pin, the Launcher, or an uninstalled app", () => {
  const before = ["files"];
  assert.deepEqual(pins.setPinned(before, "files", true, INSTALLED), ["files"]);
  assert.deepEqual(pins.setPinned(before, "launcher", true, INSTALLED), ["files"]);
  assert.deepEqual(pins.setPinned(before, "gone", true, INSTALLED), ["files"]);
});

check("Remove drops the pin; removing an absent pin is a no-op", () => {
  assert.deepEqual(pins.setPinned(["files", "music"], "music", false, INSTALLED), [
    "files",
  ]);
  assert.deepEqual(pins.setPinned(["files"], "music", false, INSTALLED), ["files"]);
});

check("isPinned reflects membership", () => {
  assert.equal(pins.isPinned(["files"], "files"), true);
  assert.equal(pins.isPinned(["files"], "music"), false);
  assert.equal(pins.isPinned([], "files"), false);
});

console.log(passed + " dock-pins checks passed");
