"use strict";
// Unit tests for the notification store (v2/shell/src/notifications.ts
// — pure helpers; no Sevyn host needed). The shell's esbuild bundle
// is not required: the tests import the source through the repo's
// ts-node-free path — the module is TypeScript, so the test compiles
// it with the shell's esbuild (a devDependency) on the fly.
//
// Run: node test/notifications-test.js   (from v2/shell)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const src = fs.readFileSync(
  path.join(__dirname, "..", "src", "notifications.ts"),
  "utf8",
);
const built = esbuild.buildSync({
  stdin: { contents: src, loader: "ts", resolveDir: path.join(__dirname, "..", "src") },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const mod = new module.constructor();
mod._compile(built.outputFiles[0].text, "notifications.ts");
const N = mod.exports;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const msg = (id, roomId, read = false, ts = 1000) => ({
  id,
  kind: "message",
  appId: "messages",
  roomId,
  sender: "@jordan:sevynid.com",
  title: "Jordan",
  body: "Are we still on for tonight?",
  ts,
  read,
  action: { type: "open-room", roomId },
});

check("add: newest first, dedupe by id, cap 50", () => {
  let file = N.emptyFile();
  file = N.addNotification(file, msg("e1", "r1", false, 1000));
  file = N.addNotification(file, msg("e2", "r1", false, 2000));
  assert.equal(file.items.length, 2);
  assert.equal(file.items[0].id, "e2");
  const dup = N.addNotification(file, msg("e2", "r1", false, 3000));
  assert.equal(dup, file); // same reference: duplicate ignored
  let big = N.emptyFile();
  for (let i = 0; i < 60; i++) big = N.addNotification(big, msg("e" + i, "r1", false, i));
  assert.equal(big.items.length, 50);
  assert.equal(big.items[0].id, "e59");
});

check("markRoomRead: only that room, only unread", () => {
  let file = N.emptyFile();
  file = N.addNotification(file, msg("e1", "r1", false, 1000));
  file = N.addNotification(file, msg("e2", "r2", false, 2000));
  file = N.addNotification(file, msg("e3", "r1", true, 3000));
  const next = N.markRoomRead(file, "r1");
  assert.equal(next.items.find((n) => n.id === "e1").read, true);
  assert.equal(next.items.find((n) => n.id === "e2").read, false);
  assert.equal(next.items.find((n) => n.id === "e3").read, true);
});

check("markItemRead + markAllRead + clearAll", () => {
  let file = N.emptyFile();
  file = N.addNotification(file, msg("e1", "r1", false, 1000));
  file = N.addNotification(file, msg("e2", "r2", false, 2000));
  assert.equal(N.unreadTotal(file), 2);
  const one = N.markItemRead(file, "e1");
  assert.equal(N.unreadTotal(one), 1);
  const all = N.markAllRead(file);
  assert.equal(N.unreadTotal(all), 0);
  assert.equal(all.items.length, 2);
  const cleared = N.clearAll(file);
  assert.equal(cleared.items.length, 0);
  assert.equal(N.unreadTotal(cleared), 0);
});

check("newestUnreadMessageRoomId: newest unread message room, '' when none", () => {
  let file = N.emptyFile();
  assert.equal(N.newestUnreadMessageRoomId(file), "");
  file = N.addNotification(file, msg("e1", "r1", false, 1000));
  file = N.addNotification(file, msg("e2", "r2", false, 2000));
  assert.equal(N.newestUnreadMessageRoomId(file), "r2");
  file = N.markRoomRead(file, "r2");
  assert.equal(N.newestUnreadMessageRoomId(file), "r1");
  file = N.markAllRead(file);
  assert.equal(N.newestUnreadMessageRoomId(file), "");
});

check("parse: round-trip + invalid input is the empty store shape", () => {
  const file = N.addNotification(N.emptyFile(), msg("e1", "r1", false, 1000));
  const parsed = N.parseNotificationFile(N.serializeNotificationFile(file));
  assert.deepEqual(parsed, file);
  assert.equal(N.parseNotificationFile("not json"), null);
  assert.equal(N.parseNotificationFile('{"v":2,"items":[]}'), null);
  assert.equal(N.parseNotificationFile('{"v":1,"items":"nope"}'), null);
  // A bad entry is skipped, the good ones survive.
  const mixed = N.parseNotificationFile(
    '{"v":1,"focus":true,"items":[' +
      '{"id":"e1","kind":"message","appId":"messages","title":"A","body":"b","ts":1,"read":false,"action":{"type":"open-room","roomId":"r1"}},' +
      '{"id":42,"title":"bad"}]}',
  );
  assert.equal(mixed.items.length, 1);
  assert.equal(mixed.focus, true);
});

check("senderShortName: localpart, capitalized", () => {
  assert.equal(N.senderShortName("@jordan:sevynid.com"), "Jordan");
  assert.equal(N.senderShortName("@maya_chen:sevynid.com"), "Maya_chen");
  assert.equal(N.senderShortName("Solitaire"), "Solitaire");
});

check("truncatePreview: caps + ellipsis", () => {
  assert.equal(N.truncatePreview("short"), "short");
  const long = "x".repeat(200);
  const cut = N.truncatePreview(long);
  assert.equal(cut.length, 120);
  assert.ok(cut.endsWith("…"));
});

check("formatNotifTime: now / today time / earlier date", () => {
  const now = new Date("2026-12-08T21:08:00").getTime();
  assert.equal(N.formatNotifTime(now - 30 * 1000, now), "now");
  assert.equal(N.formatNotifTime(now - 2 * 60 * 60 * 1000, now), "7:08 PM");
  assert.equal(N.formatNotifTime(now - 3 * 24 * 60 * 60 * 1000, now), "Dec 5");
});

check("isValidAppId: path segments only", () => {
  assert.equal(N.isValidAppId("solitaire"), true);
  assert.equal(N.isValidAppId("my-app_1"), true);
  assert.equal(N.isValidAppId("../etc"), false);
  assert.equal(N.isValidAppId("a/b"), false);
  assert.equal(N.isValidAppId(""), false);
});

check("update notifications: once per version, system kind, settings tap", () => {
  const item = N.updateAvailableNotification("9f31ab2", "nightly", 5000);
  assert.equal(item.id, "update-9f31ab2");
  assert.equal(item.kind, "system");
  assert.equal(item.appId, "settings");
  assert.equal(item.title, "SevynOS update available");
  assert.equal(item.body, "9f31ab2 (Nightly) is ready to download.");
  assert.deepEqual(item.action, { type: "open-app", appId: "settings" });
  // Re-publish / reboot: same id dedupes in the store.
  let file = N.addNotification(N.emptyFile(), item);
  const again = N.addNotification(
    file,
    N.updateAvailableNotification("9f31ab2", "nightly", 6000),
  );
  assert.equal(again, file);
  assert.equal(N.unreadTotal(file), 1);
  // A newer version is a new notification.
  file = N.addNotification(
    file,
    N.updateAvailableNotification("a1b2c3d", "stable", 7000),
  );
  assert.equal(file.items.length, 2);
  assert.equal(file.items[0].body, "a1b2c3d (Stable) is ready to download.");
  // Restart-needed is its own single item, distinct from available.
  const restart = N.updateRestartNotification("9f31ab2", 8000);
  assert.equal(restart.id, "update-restart-9f31ab2");
  assert.equal(restart.title, "Restart to finish updating");
  // The system kind survives the file round-trip.
  const parsed = N.parseNotificationFile(N.serializeNotificationFile(file));
  assert.equal(parsed.items[0].kind, "system");
  assert.equal(N.NOTIFICATION_KEYS.updateAvailable, "update.available");
  assert.equal(N.NOTIFICATION_KEYS.updatePhase, "update.phase");
});

check("removeNotification dismisses one item, badge follows", () => {
  let file = N.emptyFile();
  file = N.addNotification(file, msg("m1", "room1"));
  file = N.addNotification(file, msg("m2", "room2"));
  assert.equal(N.unreadTotal(file), 2);
  file = N.removeNotification(file, "m1");
  assert.equal(file.items.length, 1);
  assert.equal(file.items[0].id, "m2");
  assert.equal(N.unreadTotal(file), 1);
  // Unknown id is a no-op.
  file = N.removeNotification(file, "nope");
  assert.equal(file.items.length, 1);
});

console.log(`\n${passed} notification store checks passed`);
