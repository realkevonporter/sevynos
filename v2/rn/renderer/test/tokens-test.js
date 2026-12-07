"use strict";
// Pin test for the design tokens (polish surface (a)).
// Run: node test/tokens-test.js (from v2/rn/renderer, or via npm test).
//
// Every value in ./tokens.js must equal the same value in
// layout-manifest/tokens.json — the manifest is the authority, this
// file is the runnable source, and the two must never drift. Only
// the manifest's `meta` section is skipped: it describes the JSON
// file itself (name, date, base commit), not design values.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const { tokens } = require("../tokens");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const manifestPath = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "layout-manifest",
  "tokens.json",
);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

check("tokens.js exports a frozen tokens object", () => {
  assert.equal(typeof tokens, "object");
  assert.ok(tokens !== null);
  assert.ok(Object.isFrozen(tokens), "tokens is frozen");
  assert.ok(Object.isFrozen(tokens.menu), "sections are frozen");
  assert.ok(Object.isFrozen(tokens.spacing.scale), "arrays are frozen");
});

check("every manifest section except meta matches tokens.js", () => {
  const sections = Object.keys(manifest).filter((s) => s !== "meta");
  assert.deepEqual(Object.keys(tokens).sort(), sections.sort());
  for (const section of sections) {
    assert.deepEqual(
      tokens[section],
      manifest[section],
      "tokens." + section + " matches layout-manifest/tokens.json",
    );
  }
});

check("spot values read back through the token paths", () => {
  assert.equal(tokens.menu.width, 220);
  assert.equal(tokens.menu.rowHeight, 28);
  assert.equal(tokens.color.dark.surface, "#1F2937");
  assert.equal(tokens.color.dark.textPrimary, "#FAFAFA");
  assert.equal(tokens.type.body.size, 13);
  assert.equal(tokens.type.minimum, 10);
  assert.equal(tokens.type.largeTitle.size, 26);
  assert.equal(tokens.radii.window, 10);
  assert.equal(tokens.topbar.height, 32);
  assert.equal(tokens.accent.default, "violet");
  assert.equal(tokens.chat.width, 360);
  assert.equal(tokens.chat.bubblePadY, 12);
  assert.equal(tokens.chat.bubbleTintAlpha.light, 0.15);
  assert.equal(tokens.chat.buttonSize, 56);
  // AI shell redesign (report §8): GOD pill 20px, full-screen
  // centres a 680px column with bubbles capped at 520px, builder
  // preview tile 48px, Quick Ask 320×160 on a 500ms hold.
  assert.equal(tokens.chat.godPillHeight, 20);
  assert.equal(tokens.chat.fullscreenColumnWidth, 680);
  assert.equal(tokens.chat.fullscreenBubbleMaxWidth, 520);
  assert.equal(tokens.chat.previewTileSize, 48);
  assert.equal(tokens.chat.quickAskWidth, 320);
  assert.equal(tokens.chat.quickAskHeight, 160);
  assert.equal(tokens.chat.quickAskHoldMs, 500);
  assert.equal(tokens.chat.quickAskBottom, 96);
  assert.equal(tokens.chat.quickAskRight, 24);
});

console.log("\n" + passed + " tokens checks passed");
