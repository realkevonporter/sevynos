// Unit tests for the Sevyn Browser daemon transport quoting
// (v2/apps/src/browser/webd.ts quoteArg). The host bridge
// tokenizes the exec command line on whitespace and strips only
// double quotes, so every `sevyn web …` argument must be
// double-quoted with backslash/quote escaping — POSIX single
// quotes reached the CLI literally (`'status'` = unknown verb,
// exit 2) and the shell fell back to the mock engine.
//
// Mirrors the repo's test style (node:assert/strict, "ok - name"
// lines). Run with node 24 from v2/apps (native TS type-stripping):
//   node test/browser-webd-test.mjs

import assert from "node:assert/strict";
import { chooseEngine, quoteArg } from "../src/browser/webd.ts";

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

check("plain verb is double-quoted", () => {
  assert.equal(quoteArg("status"), '"status"');
});

check("url with query stays one token", () => {
  assert.equal(
    quoteArg("https://duckduckgo.com/?q=sevyn os"),
    '"https://duckduckgo.com/?q=sevyn os"',
  );
});

check("embedded double quote is escaped", () => {
  assert.equal(quoteArg('say "hi"'), '"say \\"hi\\""');
});

check("backslash is escaped before quotes", () => {
  assert.equal(quoteArg('a\\"b'), '"a\\\\\\"b"');
});

check("single quote passes through unescaped", () => {
  assert.equal(quoteArg("it's"), '"it\'s"');
});

check("empty string is an empty quoted token", () => {
  assert.equal(quoteArg(""), '""');
});

check("daemon running chooses wpe", () => {
  assert.equal(chooseEngine(true, false), "wpe");
});
check("silent daemon is down in production, never fixture", () => {
  assert.equal(chooseEngine(false, false), "down");
});
check("fixture only under explicit dev preview", () => {
  assert.equal(chooseEngine(false, true), "mock");
});

console.log(passed + " checks passed");
