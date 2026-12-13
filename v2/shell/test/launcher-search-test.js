"use strict";
// Node unit test for the launcher search engine
// (v2/shell/src/launcher-search.ts).
//
// The engine is pure (searchSync) plus an injected execAsync
// (searchFiles), so no host and no Sevyn global are needed: the test
// bundles the TypeScript source with the repo's esbuild and drives
// it against a canned `sevyn files list` stub. Nothing here calls
// the real Sevyn object.
//
// Run: node v2/shell/test/launcher-search-test.js (from anywhere;
// paths are __dirname-relative).

const assert = require("node:assert/strict");
const esbuild = require("../node_modules/esbuild");
const path = require("node:path");

const built = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "launcher-search.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
});
const compiled = new module.constructor();
compiled._compile(built.outputFiles[0].text, "launcher-search.ts");
const engine = compiled.exports;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

const APPS = [
  { id: "files", name: "Files" },
  { id: "music", name: "Music" },
  { id: "settings", name: "Settings" },
  { id: "terminal", name: "Terminal" },
  { id: "browser", name: "Browser" },
  { id: "calculator", name: "Calculator" },
  { id: "calendar", name: "Calendar" },
  { id: "camera", name: "Camera" },
];

// searchSync: app matching is case-insensitive substring on the name.
check("searchSync: app match is case-insensitive", () => {
  const groups = engine.searchSync("MUS", APPS);
  assert.equal(groups.apps.length, 1);
  assert.equal(groups.apps[0].id, "music");
  assert.equal(groups.apps[0].title, "Music");
  assert.equal(groups.apps[0].kind, "app");
  assert.equal(groups.apps[0].subtitle, "App");
  assert.equal(groups.apps[0].icon, "music");
});

check("searchSync: substring matches mid-name", () => {
  const groups = engine.searchSync("alc", APPS);
  assert.deepEqual(
    groups.apps.map((r) => r.id),
    ["calculator"],
  );
});

// searchSync: apps cap at 5, in input order.
check("searchSync: apps cap at 5", () => {
  const many = [
    { id: "box", name: "Box" },
    { id: "fox", name: "Fox" },
    { id: "max", name: "Max" },
    { id: "tax", name: "Tax" },
    { id: "wax", name: "Wax" },
    { id: "mix", name: "Mix" },
    { id: "fix", name: "Fix" },
  ];
  const groups = engine.searchSync("x", many);
  assert.equal(groups.apps.length, 5);
  assert.deepEqual(
    groups.apps.map((r) => r.id),
    ["box", "fox", "max", "tax", "wax"],
  );
});

// searchSync: settings match by title and by keyword.
check("searchSync: settings match by title and keyword", () => {
  const wifi = engine.searchSync("wifi", APPS);
  assert.deepEqual(
    wifi.settings.map((r) => r.id),
    ["wi-fi"],
  );
  assert.equal(wifi.settings[0].subtitle, "Settings");
  const wallpaper = engine.searchSync("wallpaper", APPS);
  assert.deepEqual(
    wallpaper.settings.map((r) => r.id),
    ["appearance"],
  );
  const dark = engine.searchSync("dark", APPS);
  assert.deepEqual(
    dark.settings.map((r) => r.id),
    ["appearance"],
  );
});

// searchSync: settings cap at 4.
check("searchSync: settings cap at 4", () => {
  // "a" hits many settings by title/keyword (Software Update,
  // Date & Time, AI Assistant, AI Relay, Relay Agent, AI Activity,
  // Appearance, Displays, ...).
  const groups = engine.searchSync("a", APPS);
  assert.equal(groups.settings.length, 4);
});

// searchSync: actions match by title and by keyword, and the ids
// are the system-menu ids (system-menu.ts SYSTEM_MENU_ITEMS).
check("searchSync: actions match by keyword, ids are menu ids", () => {
  const reboot = engine.searchSync("reboot", APPS);
  assert.deepEqual(
    reboot.actions.map((r) => r.id),
    ["restart"],
  );
  assert.equal(reboot.actions[0].title, "Restart");
  assert.equal(reboot.actions[0].subtitle, "System action");
  const lock = engine.searchSync("lock", APPS);
  assert.deepEqual(
    lock.actions.map((r) => r.id),
    ["lock"],
  );
  const power = engine.searchSync("power", APPS);
  assert.deepEqual(
    power.actions.map((r) => r.id),
    ["shutdown"],
  );
});

check("searchSync: actions cap at 4", () => {
  // "e" hits About This SevynOS, System Settings…, App Store…,
  // Force Quit…, Restart, Shut Down, Lock Screen — more than 4.
  const groups = engine.searchSync("e", APPS);
  assert.equal(groups.actions.length, 4);
});

// searchSync: empty / whitespace query returns all groups empty,
// and files is always [] here (the UI merges searchFiles in).
check("searchSync: empty and whitespace queries return empty groups", () => {
  for (const query of ["", "   ", "\t\n"]) {
    assert.deepEqual(engine.searchSync(query, APPS), {
      apps: [],
      files: [],
      settings: [],
      actions: [],
    });
  }
  assert.deepEqual(engine.searchSync("music", APPS).files, []);
});

// searchSync: no match anywhere returns empty groups.
check("searchSync: no match returns empty groups", () => {
  assert.deepEqual(engine.searchSync("zzz-no-such-thing", APPS), {
    apps: [],
    files: [],
    settings: [],
    actions: [],
  });
});

// The static indexes: every setting id is a lowercase hyphen slug.
check("SETTING_TARGETS: ids are slugs, titles are the real sections", () => {
  const ids = engine.SETTING_TARGETS.map((t) => t.id);
  assert.ok(ids.includes("wi-fi"));
  assert.ok(ids.includes("appearance"));
  assert.ok(ids.includes("displays"));
  assert.ok(ids.includes("date-time"));
  for (const target of engine.SETTING_TARGETS) {
    assert.match(target.id, /^[a-z0-9-]+$/);
    assert.ok(target.title.length > 0);
    assert.ok(target.keywords.length >= 1);
  }
});

// Gap unit 20: every setting result carries its Settings pane id,
// and the index covers every Settings nav pane except About (which
// is an action, not a setting — same title, "About This SevynOS").
// Titles are the nav labels verbatim.
check("SETTING_TARGETS: every target deep-links to a real pane", () => {
  const panes = [
    "about",
    "datetime",
    "channel",
    "code",
    "wifi",
    "bluetooth",
    "relay",
    "ai",
    "agent",
    "activity",
    "appearance",
    "displays",
    "power",
    "sound",
    "notifications",
    "privacy",
    "accounts",
    "storage",
    "accessibility",
    "language",
    "keyboard",
  ];
  const indexed = engine.SETTING_TARGETS.map((t) => t.pane);
  for (const pane of panes) {
    if (pane === "about") {
      assert.ok(!indexed.includes("about"), "about stays an action, not a setting");
    } else {
      assert.ok(indexed.includes(pane), pane + " indexed");
    }
  }
  for (const target of engine.SETTING_TARGETS) {
    assert.ok(panes.includes(target.pane), target.id + " pane is a real pane");
  }
  const appearance = engine.searchSync("appearance", APPS);
  const result = appearance.settings.find((r) => r.id === "appearance");
  assert.ok(result, "appearance result present");
  assert.equal(result.title, "Appearance");
  assert.equal(result.pane, "appearance");
  const privacy = engine.searchSync("privacy", APPS);
  const privacyResult = privacy.settings.find((r) => r.id === "privacy");
  assert.ok(privacyResult, "privacy result present");
  assert.equal(privacyResult.title, "Privacy & Security");
  assert.equal(privacyResult.pane, "privacy");
});

check("ACTION_TARGETS: ids match the system-menu ids", () => {
  assert.deepEqual(engine.ACTION_TARGETS.map((t) => t.id).sort(), [
    "about",
    "app-store",
    "force-quit",
    "lock",
    "restart",
    "settings",
    "shutdown",
  ]);
});

// searchFiles: canned `sevyn files list` replies. Desktop has a
// matching file, a matching dir, and a hidden file (skipped).
// Documents fails (non-zero exit), Downloads is unparseable, /data
// lists a matching file plus subdirs to descend into — including
// .sevyn, which must never be listed or descended into.
function makeStub() {
  const calls = [];
  const replies = {
    'sevyn files list "/data/Desktop"':
      "0\nd Projects\nf Report.pdf\nf .hidden.txt\nf notes.txt\n",
    'sevyn files list "/data/Documents"': "1\nNo such file or directory\n",
    'sevyn files list "/data/Downloads"': "garbage-without-newline",
    'sevyn files list "/data"':
      "0\nd Desktop\nd Documents\nd Downloads\nd Photos\nd .sevyn\nf readme.txt\n",
    'sevyn files list "/data/Photos"': "0\nf sunset.jpg\nf photo1.jpg\n",
  };
  const execAsync = async (cmd) => {
    calls.push(cmd);
    if (!(cmd in replies)) throw new Error("unexpected command: " + cmd);
    return replies[cmd];
  };
  return { calls, execAsync };
}

checkAsync("searchFiles: matches files and dirs, skips hidden entries", async () => {
  const stub = makeStub();
  const results = await engine.searchFiles("report", stub.execAsync);
  assert.equal(results.length, 1);
  assert.equal(results[0].kind, "file");
  assert.equal(results[0].id, "/data/Desktop/Report.pdf");
  assert.equal(results[0].title, "Report.pdf");
  assert.equal(results[0].subtitle, "/data/Desktop");
  assert.equal(results[0].icon, "file");
});

checkAsync(
  "searchFiles: failing and unparseable dirs yield nothing, never throw",
  async () => {
    const stub = makeStub();
    // "e" matches across Desktop, /data, and /data/Photos — the walk
    // must survive the failing Documents and the unparseable
    // Downloads replies and still reach the later dirs.
    const results = await engine.searchFiles("e", stub.execAsync);
    const ids = results.map((r) => r.id);
    assert.ok(ids.includes("/data/Desktop/Report.pdf"));
    assert.ok(ids.includes("/data/readme.txt"));
    assert.ok(ids.includes("/data/Desktop/Projects"));
    assert.ok(!ids.some((id) => id.includes(".hidden")));
    assert.ok(!ids.some((id) => id.includes(".sevyn")));
    // The failing/unparseable dirs contributed nothing.
    assert.ok(!ids.some((id) => id.startsWith("/data/Documents/")));
    assert.ok(!ids.some((id) => id.startsWith("/data/Downloads/")));
  },
);

checkAsync(
  "searchFiles: descends one level below /data, folder icon for dirs",
  async () => {
    const stub = makeStub();
    const results = await engine.searchFiles("photo", stub.execAsync);
    assert.deepEqual(
      results.map((r) => [r.id, r.icon]),
      [
        ["/data/Photos", "folder"],
        ["/data/Photos/photo1.jpg", "file"],
      ],
    );
    assert.ok(stub.calls.includes('sevyn files list "/data/Photos"'));
    // .sevyn is hidden, so it is never listed — no exec call for it.
    assert.ok(!stub.calls.includes('sevyn files list "/data/.sevyn"'));
  },
);

checkAsync("searchFiles: a rejecting execAsync never throws", async () => {
  const execAsync = async (cmd) => {
    if (cmd === 'sevyn files list "/data/Documents"') {
      throw new Error("boom");
    }
    return "0\nf keeper.txt\n";
  };
  const results = await engine.searchFiles("keeper", execAsync);
  assert.ok(results.some((r) => r.id === "/data/Desktop/keeper.txt"));
  assert.ok(results.some((r) => r.id === "/data/keeper.txt"));
});

checkAsync("searchFiles: empty query returns [] and makes no calls", async () => {
  const stub = makeStub();
  assert.deepEqual(await engine.searchFiles("", stub.execAsync), []);
  assert.deepEqual(await engine.searchFiles("   ", stub.execAsync), []);
  assert.deepEqual(stub.calls, []);
});

checkAsync("searchFiles: cap at 8 aborts the walk", async () => {
  const calls = [];
  const execAsync = async (cmd) => {
    calls.push(cmd);
    // Desktop alone holds 10 matches for "a".
    return (
      "0\n" + Array.from({ length: 10 }, (_, i) => "f alpha" + i + ".txt\n").join("")
    );
  };
  const results = await engine.searchFiles("alpha", execAsync);
  assert.equal(results.length, 8);
  assert.deepEqual(
    results.map((r) => r.id),
    Array.from({ length: 8 }, (_, i) => "/data/Desktop/alpha" + i + ".txt"),
  );
  // Aborted after the first dir: no further exec calls.
  assert.deepEqual(calls, ['sevyn files list "/data/Desktop"']);
});

console.log("launcher-search-test: " + passed + " checks passed");
