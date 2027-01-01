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
import { acceptMatches, mimeForFilename } from "../src/browser/browser-lib.ts";
// mock-webd.ts is not imported here: its extensionless imports
// don't resolve under node type-stripping. Its WebdClient shape
// (incl. the preview catalog + refused install) is typechecked.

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

// File-upload accept matching (browser-lib acceptMatches): the
// picker filters by the page's accept list — empty = everything,
// ".ext" / "image/*" / exact mime, all case-insensitive, and an
// unknown type never matches a typed accept.
check("acceptMatches empty accept matches everything", () => {
  assert.equal(acceptMatches("anything.bin", []), true);
  assert.equal(acceptMatches("noext", [""]), true);
  assert.equal(acceptMatches("photo.png", ["*/*"]), true);
});
check("acceptMatches extension entries, case-insensitive", () => {
  assert.equal(acceptMatches("Report.DOCX", [".docx"]), true);
  assert.equal(acceptMatches("report.docx", [".DOCX"]), true);
  assert.equal(acceptMatches("report.pdf", [".docx"]), false);
  assert.equal(acceptMatches("photo.jpg", ["jpg"]), true); // bare ext
  assert.equal(acceptMatches("/data/Pictures/cat.PNG", [".png"]), true);
});
check("acceptMatches mime families and exact mimes", () => {
  assert.equal(acceptMatches("cat.webp", ["image/*"]), true);
  assert.equal(acceptMatches("clip.mp4", ["image/*"]), false);
  assert.equal(acceptMatches("clip.mov", ["video/*"]), true);
  assert.equal(acceptMatches("song.mp3", ["audio/*"]), true);
  assert.equal(acceptMatches("doc.pdf", ["application/pdf"]), true);
  assert.equal(
    acceptMatches("sheet.xlsx", [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ]),
    true,
  );
  assert.equal(acceptMatches("notes.txt", ["text/plain"]), true);
  assert.equal(acceptMatches("data.csv", ["text/csv"]), true);
  assert.equal(acceptMatches("backup.zip", ["application/zip"]), true);
});
check("acceptMatches unknown/no extension never matches typed accept", () => {
  assert.equal(acceptMatches("mystery.xyz", ["image/*"]), false);
  assert.equal(acceptMatches("README", [".txt"]), false);
  assert.equal(acceptMatches("backup.tar.gz", [".tar.gz"]), true);
  assert.equal(acceptMatches("backup.gz", [".tar.gz"]), false);
  assert.equal(mimeForFilename("mystery.xyz"), null);
  assert.equal(mimeForFilename("a.JPG"), "image/jpeg");
});
check("acceptMatches any entry wins, comma-joined entries split", () => {
  assert.equal(acceptMatches("deck.pptx", [".doc", ".pptx"]), true);
  assert.equal(acceptMatches("deck.pptx", [".doc,.pptx"]), true);
  assert.equal(acceptMatches("deck.pptx", [" .doc , image/* "]), false);
});

// File chooser + curated catalog verbs: command shape and reply
// parsing against the webd protocol (file-chooser /
// file-chooser-resolve / pwa-catalog / pwa-catalog-install).
await checkAsync("fileChoosers parses pending requests", async () => {
  const calls = stubExec([
    '0\n{"requests":[{"id":"fc-1","tabId":"tab-1","host":"www.office.com","multiple":false,"accept":[".docx"]}]}',
  ]);
  const pending = await new CliWebdClient().fileChoosers();
  assert.equal(calls[0], 'sevyn web "file-chooser" "--owner" "browser"');
  assert.deepEqual(pending, [
    {
      id: "fc-1",
      tabId: "tab-1",
      host: "www.office.com",
      multiple: false,
      accept: [".docx"],
    },
  ]);
});
await checkAsync("tabs/openTab are owner-scoped per app window", async () => {
  const calls = stubExec([
    '0\n{"tabs":[],"activeId":null}',
    '0\n{"tab":{"id":"tab-9","owner":"pwa-youtube-test","url":"https://www.youtube.com/","title":"YouTube","private":false,"loading":true,"progress":0,"canGoBack":false,"canGoForward":false,"zoom":1,"readerAvailable":false,"pwaInstallable":false,"trackersBlocked":0}}',
  ]);
  const client = new CliWebdClient("pwa-youtube-test");
  await client.tabs();
  assert.equal(
    calls[0],
    'sevyn web "tabs" "--owner" "pwa-youtube-test"',
  );
  const tab = await client.openTab("https://www.youtube.com/");
  assert.equal(
    calls[1],
    'sevyn web "open-tab" "--owner" "pwa-youtube-test" "https://www.youtube.com/"',
  );
  assert.equal(tab.owner, "pwa-youtube-test");
});
await checkAsync("stale daemon global list never mirrors windows", async () => {
  // Pre-#878 daemon: ignores --owner, tabs carry no owner field,
  // activeId is the one global tab (GF65 2026-12-29 round 2).
  const staleTab = (id, url) =>
    `{"id":"${id}","url":"${url}","title":"t","private":false,"loading":false,"progress":0,"canGoBack":false,"canGoForward":false,"zoom":1,"readerAvailable":false,"pwaInstallable":false,"trackersBlocked":0}`;
  stubExec([
    `0\n{"tab":${staleTab("tab-1", "https://www.youtube.com/")}}`,
    `0\n{"tabs":[${staleTab("tab-1", "https://www.youtube.com/")},${staleTab("tab-2", "https://www.facebook.com/")}],"activeId":"tab-2"}`,
    `0\n{"tab":${staleTab("tab-3", "https://example.com/")}}`,
    `0\n{"tabs":[${staleTab("tab-1", "https://www.youtube.com/")},${staleTab("tab-3", "https://example.com/")}],"activeId":"tab-1"}`,
  ]);
  const yt = new CliWebdClient("pwa-youtube-test");
  await yt.openTab("https://www.youtube.com/");
  const ytTabs = await yt.tabs();
  assert.deepEqual(
    ytTabs.tabs.map((t) => t.id),
    ["tab-1"],
  );
  assert.equal(ytTabs.activeId, "tab-1");
  const browser = new CliWebdClient("browser");
  await browser.openTab("https://example.com/");
  const bTabs = await browser.tabs();
  assert.deepEqual(
    bTabs.tabs.map((t) => t.id),
    ["tab-3"],
  );
  assert.equal(bTabs.activeId, "tab-3");
});
await checkAsync("resolveFileChooser sends JSON paths, returns remaining", async () => {
  const calls = stubExec(['0\n{"requests":[]}']);
  const remaining = await new CliWebdClient().resolveFileChooser("fc-1", [
    "/data/Documents/My Report.docx",
  ]);
  assert.deepEqual(remaining, []);
  assert.equal(
    calls[0],
    'sevyn web "file-chooser-resolve" "fc-1" "[\\"/data/Documents/My Report.docx\\"]"',
  );
});
await checkAsync("resolveFileChooser cancel is an empty array; errors throw", async () => {
  const calls = stubExec(['0\n{"requests":[]}']);
  await new CliWebdClient().resolveFileChooser("fc-2", []);
  assert.match(calls[0], /"\[\]"$/);
  stubExec(['1\n{"error":"no such request"}']);
  await assert.rejects(
    () => new CliWebdClient().resolveFileChooser("fc-2", []),
    /no such request/,
  );
});
await checkAsync("pwaCatalog parses apps, daemon failure throws", async () => {
  const calls = stubExec([
    '0\n{"apps":[{"key":"office","id":"pwa-office","name":"Microsoft 365 Office","description":"d","category":"Productivity","startUrl":"https://www.office.com/","host":"www.office.com","color":"#d83b01","glyph":"O","display":"standalone","webApp":true}]}',
  ]);
  const apps = await new CliWebdClient().pwaCatalog();
  assert.equal(calls[0], 'sevyn web "pwa-catalog"');
  assert.equal(apps[0].key, "office");
  assert.equal(apps[0].webApp, true);
  stubExec(['3\n{"error":"daemon-not-running"}']);
  await assert.rejects(
    () => new CliWebdClient().pwaCatalog(),
    /daemon-not-running/,
  );
});
await checkAsync("pwaCatalogInstall packages then installs through appd", async () => {
  const calls = stubExec([
    '0\n{"bundle":{"id":"pwa-office","name":"Microsoft 365 Office","path":"/data/browser/pwa/pwa-office.sevyn","startUrl":"https://www.office.com/"}}',
    "0\ninstalled /data/browser/pwa/pwa-office.sevyn",
  ]);
  const installed = await new CliWebdClient().pwaCatalogInstall("office");
  assert.deepEqual(installed, { id: "pwa-office", name: "Microsoft 365 Office" });
  assert.equal(calls[0], 'sevyn web "pwa-catalog-install" "office"');
  assert.match(calls[1], /^sevyn app install "/);
});
await checkAsync("pwaCatalogInstall daemon error throws", async () => {
  stubExec(['1\n{"error":"unknown catalog key"}']);
  await assert.rejects(
    () => new CliWebdClient().pwaCatalogInstall("nope"),
    /unknown catalog key/,
  );
});

await checkAsync("passkeyRequests parses parked ceremonies", async () => {
  const calls = stubExec([
    '0\n{"requests":[{"id":"pk-1","tabId":"tab-1","kind":"get","request":{"origin":"https://auth.sevynid.com","rpId":"sevynid.com","challenge":"AQE"}}]}',
  ]);
  const pending = await new CliWebdClient().passkeyRequests();
  assert.equal(calls[0], 'sevyn web "passkey-requests" "--owner" "browser"');
  assert.equal(pending[0].kind, "get");
  assert.equal(pending[0].request.rpId, "sevynid.com");
});
await checkAsync("resolvePasskey sends result JSON; errors throw", async () => {
  const calls = stubExec(['0\n{"requests":[]}']);
  const remaining = await new CliWebdClient().resolvePasskey(
    "pk-1",
    '{"error":"cancelled by user","name":"NotAllowedError"}',
  );
  assert.deepEqual(remaining, []);
  assert.match(calls[0], /^sevyn web "passkey-resolve" "pk-1" /);
  stubExec(['1\n{"error":"no-such-passkey-request"}']);
  await assert.rejects(
    () => new CliWebdClient().resolvePasskey("pk-1", "{}"),
    /no-such-passkey-request/,
  );
});

console.log(passed + " checks passed");
