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
import { CliWebdClient, chooseEngine, quoteArg } from "../src/browser/webd.ts";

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

// PWA Add to Dock: daemon errors must throw with the real reason,
// never collapse into the silent null that made the button look dead.
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}
function stubExec(replies) {
  const calls = [];
  globalThis.Sevyn = {
    execAsync: async (cmd) => {
      calls.push(cmd);
      const reply = replies.shift();
      if (reply === undefined) throw new Error("unexpected exec: " + cmd);
      return reply;
    },
    log: () => {},
  };
  return calls;
}
await checkAsync("pwaInstall daemon error throws", async () => {
  stubExec(['1\n{"error":"bad-manifest: start_url must be https"}']);
  await assert.rejects(
    () => new CliWebdClient().pwaInstall("tab-1"),
    /start_url must be https/,
  );
});
await checkAsync("pwaInstall installs bundle through appd", async () => {
  const calls = stubExec([
    '0\n{"bundle":{"id":"pwa-x-1","name":"X","path":"/data/browser/pwa/pwa-x-1.sevyn"}}',
    "0\ninstalled /data/browser/pwa/pwa-x-1.sevyn",
  ]);
  const installed = await new CliWebdClient().pwaInstall("tab-1");
  assert.deepEqual(installed, { id: "pwa-x-1", name: "X" });
  assert.match(calls[1], /^sevyn app install "/);
});
await checkAsync("pwaInstall appd refusal throws", async () => {
  stubExec([
    '0\n{"bundle":{"id":"pwa-x-1","name":"X","path":"/data/pwa.sevyn"}}',
    "1\nERR app is running",
  ]);
  await assert.rejects(
    () => new CliWebdClient().pwaInstall("tab-1"),
    /app is running/,
  );
});
await checkAsync("pwaManifest not-installable is null, other errors throw", async () => {
  stubExec(['1\n{"error":"not-installable"}']);
  assert.equal(await new CliWebdClient().pwaManifest("tab-1"), null);
  stubExec(['3\n{"error":"daemon-not-running"}']);
  await assert.rejects(
    () => new CliWebdClient().pwaManifest("tab-1"),
    /daemon-not-running/,
  );
});

console.log(passed + " checks passed");
