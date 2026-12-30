"use strict";
// Expo inventory gate (Wave C, 2026-12-30): every Expo module mapped
// in either bundler is classified in stubs/expo-inventory.js, every
// classified module is mapped in BOTH bundlers, loud-unmapped
// modules resolve to stubs that throw ERR_SEVYNOS_UNSUPPORTED on
// use (never fake success, never resolver error), and app-build /
// Tokrah copies are byte-identical.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..", "..");
const { EXPO_MODULES, EXPO_UNMAPPED_LOUD } = require("./stubs/expo-inventory.js");
const metro = fs.readFileSync(path.join(__dirname, "metro.config.js"), "utf8");
const builder = fs.readFileSync(path.join(__dirname, "build-user-app.mjs"), "utf8");
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

const all = { ...EXPO_MODULES, ...EXPO_UNMAPPED_LOUD };
check("no module classified twice", () => {
  for (const m of Object.keys(EXPO_UNMAPPED_LOUD))
    assert.ok(!(m in EXPO_MODULES), m + " in both mapped and unmapped");
});
check("every classified module mapped in both bundlers", () => {
  for (const m of Object.keys(all)) {
    assert.ok(metro.includes(`"${m}"`), "metro missing " + m);
    assert.ok(builder.includes(`"${m}"`), "builder missing " + m);
  }
});
check("every expo stub file is classified", () => {
  const classifiedFiles = new Set(
    Object.keys(all).map((m) => "stub-" + m.replace(/^@expo\//, "expo-") + ".js"),
  );
  classifiedFiles.add("stub-expo.js"); classifiedFiles.add("stub-expo-ui.js");
  classifiedFiles.add("stub-expo-unmapped.js"); classifiedFiles.add("stub-expo-image-fabric.js");
  for (const f of fs.readdirSync(path.join(__dirname, "stubs")).filter((f) => f.startsWith("stub-expo"))) {
    assert.ok(classifiedFiles.has(f), f + " not in expo-inventory");
  }
});
check("statuses valid with limits", () => {
  for (const [m, e] of Object.entries(all)) {
    assert.ok(["real", "partial", "loud-unsupported"].includes(e.status), m);
    assert.ok(e.limits && e.limits.length > 20, m + " limits");
  }
});
check("loud-unmapped stubs throw named ERR_SEVYNOS_UNSUPPORTED on use", () => {
  for (const m of Object.keys(EXPO_UNMAPPED_LOUD)) {
    const mod = require(path.join(__dirname, "stubs", "stub-" + m + ".js"));
    assert.throws(() => mod.someFunction(), (e) =>
      e.code === "ERR_SEVYNOS_UNSUPPORTED" && e.message.includes(m), m);
    assert.throws(() => mod.default(), (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED", m + " default");
  }
});
check("expo-inventory + loud stubs byte-identical tokrah copies", () => {
  for (const f of ["expo-inventory.js", "stub-expo-unmapped.js",
    ...Object.keys(EXPO_UNMAPPED_LOUD).map((m) => "stub-" + m + ".js")]) {
    const a = fs.readFileSync(path.join(__dirname, "stubs", f));
    const b = fs.readFileSync(path.join(root, "v2/tokrah/shim", f));
    assert.ok(a.equals(b), f + " diverged");
  }
});
const counts = {};
for (const e of Object.values(EXPO_MODULES)) counts[e.status] = (counts[e.status] || 0) + 1;
console.log(`\n${passed} passed — Expo mapped parity ${JSON.stringify(counts)}, loud-unmapped ${Object.keys(EXPO_UNMAPPED_LOUD).length}`);
