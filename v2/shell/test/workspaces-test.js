"use strict";
// Node unit test for the workspace indicator model
// (v2/shell/src/workspaces.ts, gap unit 34). Pure parse/format —
// no host, no Sevyn global.
//
// Run: node v2/shell/test/workspaces-test.js

const assert = require("node:assert/strict");
const esbuild = require("../node_modules/esbuild");
const path = require("node:path");

const built = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "workspaces.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
});
const compiled = new module.constructor();
compiled._compile(built.outputFiles[0].text, "workspaces.ts");
const { parseWorkspaces, workspaceLabel, sameWorkspaces } = compiled.exports;

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log("ok - " + name);
}

const reply = (current, counts) =>
  JSON.stringify({
    v: 1,
    ok: true,
    op: "workspace-list",
    workspaces: {
      workspaces: counts.map((n, i) => ({
        index: i,
        windows: Array.from({ length: n }, (_, k) => 100 + k),
      })),
      current,
    },
    current,
  });

check("parses a Genesis workspace-list reply", () => {
  assert.deepEqual(parseWorkspaces(reply(1, [2, 0, 1])), {
    current: 1,
    total: 3,
    windowCounts: [2, 0, 1],
  });
});

check("single workspace", () => {
  assert.deepEqual(parseWorkspaces(reply(0, [0])), {
    current: 0,
    total: 1,
    windowCounts: [0],
  });
});

check("label is 1-based current / total", () => {
  assert.equal(workspaceLabel(parseWorkspaces(reply(1, [0, 0, 0]))), "2 / 3");
  assert.equal(workspaceLabel(parseWorkspaces(reply(0, [0]))), "1 / 1");
});

check("empty / garbage / not-ok replies hide the indicator", () => {
  assert.equal(parseWorkspaces(""), null);
  assert.equal(parseWorkspaces("not json"), null);
  assert.equal(parseWorkspaces('{"ok":false,"error":"x"}'), null);
  assert.equal(parseWorkspaces('{"ok":true}'), null);
  assert.equal(
    parseWorkspaces('{"ok":true,"workspaces":{"workspaces":[],"current":0},"current":0}'),
    null,
  );
});

check("current clamps into range", () => {
  assert.equal(parseWorkspaces(reply(9, [0, 0])).current, 1);
  assert.equal(parseWorkspaces(reply(-3, [0, 0])).current, 0);
});

check("falls back to nested current", () => {
  const doc = JSON.parse(reply(1, [0, 0]));
  delete doc.current;
  assert.equal(parseWorkspaces(JSON.stringify(doc)).current, 1);
});

check("sameWorkspaces dedupes the poll", () => {
  const a = parseWorkspaces(reply(0, [1, 0]));
  assert.equal(sameWorkspaces(a, parseWorkspaces(reply(0, [1, 0]))), true);
  assert.equal(sameWorkspaces(a, parseWorkspaces(reply(1, [1, 0]))), false);
  assert.equal(sameWorkspaces(a, parseWorkspaces(reply(0, [2, 0]))), false);
  assert.equal(sameWorkspaces(a, null), false);
  assert.equal(sameWorkspaces(null, null), true);
});

console.log(passed + " passed");
