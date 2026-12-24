"use strict";
// Node unit test for the Control Center pure model
// (v2/shell/src/control-center-model.ts) — Slice 2: the six-accent
// order, the Wi-Fi/Focus tile labels, and the Airplane Mode
// transition plan (engage saves + silences both radios; disengage
// restores exactly what was on).
//
// Run: node v2/shell/test/control-center-test.js (from anywhere;
// paths are __dirname-relative).

const assert = require("node:assert/strict");
const esbuild = require("../node_modules/esbuild");
const path = require("node:path");

const built = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "control-center-model.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
});
const compiled = new module.constructor();
compiled._compile(built.outputFiles[0].text, "control-center-model.ts");
const M = compiled.exports;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

check("six accents, violet default first (tokens.json set)", () => {
  assert.deepEqual(
    [...M.CC_ACCENTS],
    ["violet", "coral", "rose", "sky", "teal", "neutral"],
  );
});

check("airplane engage: both on -> both commanded off, prior saved", () => {
  const plan = M.airplanePlan(true, { wifiOn: true, bluetoothOn: true }, null);
  assert.equal(plan.wifi, "off");
  assert.equal(plan.bluetooth, "off");
  assert.deepEqual(plan.savePrior, { wifiOn: true, bluetoothOn: true });
});

check("airplane engage: a radio already off is not commanded", () => {
  const plan = M.airplanePlan(true, { wifiOn: true, bluetoothOn: false }, null);
  assert.equal(plan.wifi, "off");
  assert.equal(plan.bluetooth, null);
  assert.deepEqual(plan.savePrior, { wifiOn: true, bluetoothOn: false });
});

check("airplane disengage restores exactly the saved prior state", () => {
  const plan = M.airplanePlan(
    false,
    { wifiOn: false, bluetoothOn: false },
    { wifiOn: true, bluetoothOn: false },
  );
  assert.equal(plan.wifi, "on");
  assert.equal(plan.bluetooth, null);
  assert.equal(plan.savePrior, null);
});

check("airplane disengage with nothing saved restores both on", () => {
  const plan = M.airplanePlan(false, { wifiOn: false, bluetoothOn: false }, null);
  assert.equal(plan.wifi, "on");
  assert.equal(plan.bluetooth, "on");
});

check("airplane disengage never turns a radio off", () => {
  const plan = M.airplanePlan(
    false,
    { wifiOn: true, bluetoothOn: true },
    { wifiOn: false, bluetoothOn: false },
  );
  assert.equal(plan.wifi, null);
  assert.equal(plan.bluetooth, null);
});

check("wifi tile label: SSID, On, Off, Unavailable, unknown", () => {
  assert.equal(M.wifiTileLabel("on", "Jamaica_5GEXT"), "Jamaica_5GEXT");
  assert.equal(M.wifiTileLabel("on", null), "On");
  assert.equal(M.wifiTileLabel("off", null), "Off");
  assert.equal(M.wifiTileLabel("unavailable", null), "Unavailable");
  assert.equal(M.wifiTileLabel("unknown", null), "…");
  assert.equal(M.wifiTileLabel("on", "CoffeeShop", "yes"), "Sign-in required");
  assert.equal(M.wifiTileLabel("on", "CoffeeShop", "no"), "CoffeeShop");
});

check("focus tile label", () => {
  assert.equal(M.focusTileLabel(true), "On — toasts held");
  assert.equal(M.focusTileLabel(false), "Off");
});

console.log("control-center-test: " + passed + " checks passed");
