// Expo real layer gate: shared app-build mappings complete, byte-identical
// copies, new modules function (sqlite/haptics/tasks/localization/auth).
"use strict";
const assert = require("assert"), fs = require("fs"), path = require("path");
let n = 0; const ok = (c, m) => { assert(c, m); n++; };
const root = path.join(__dirname, "..", "..");
const metro = fs.readFileSync(path.join(__dirname, "metro.config.js"), "utf8");
const builder = fs.readFileSync(path.join(__dirname, "build-user-app.mjs"), "utf8");
const mods = ["expo","expo-audio","expo-video","expo-image","expo-blur","expo-linear-gradient","expo-clipboard","expo-crypto","expo-file-system","expo-secure-store","expo-linking","expo-notifications","expo-media-library","expo-image-picker","expo-document-picker","expo-location","expo-web-browser","expo-auth-session","expo-sharing","expo-symbols","expo-constants","expo-device","expo-status-bar","expo-updates","expo-tracking-transparency","expo-haptics","expo-keep-awake","expo-screen-capture","expo-background-task","expo-task-manager","expo-widgets","expo-iap","expo-apple-authentication","expo-localization","expo-sqlite","expo-glass-effect","expo-splash-screen","@expo/ui"];
for (const m of mods) { ok(metro.includes(`"${m}"`), "metro maps " + m); ok(builder.includes(`"${m}"`), "builder maps " + m); }
for (const f of fs.readdirSync(path.join(__dirname, "stubs")).filter(f => f.startsWith("stub-expo"))) {
  const a = fs.readFileSync(path.join(__dirname, "stubs", f));
  const b = fs.readFileSync(path.join(root, "v2/tokrah/shim", f));
  ok(a.equals(b), "byte-identical " + f);
}
// functional
const store = {};
global.Sevyn = { appId: "test.app", version: "9.9", screenWidth: 1400, vibrate: () => true,
  appFileWrite: (k, v) => { store[k] = v; }, appFileRead: (k) => store[k] || null, log: () => {} };
const S = (f) => require(path.join(__dirname, "stubs", f));
(async () => {
  await S("stub-expo-haptics.js").impactAsync("heavy"); n++;
  const db = S("stub-expo-sqlite.js").openDatabaseSync("t.db");
  db.execSync("CREATE TABLE outbox (id INTEGER, body TEXT)");
  db.runSync("INSERT INTO outbox (body) VALUES (?)", "hello");
  ok(db.getFirstSync("SELECT * FROM outbox WHERE id = ?", 1).body === "hello", "sqlite round-trip");
  ok(store["expo-sqlite-t.db"].includes("hello"), "sqlite persisted");
  assert.throws(() => db.execSync("VACUUM INTO x"), /unsupported SQL/); n++;
  const TM = S("stub-expo-task-manager.js"), BG = S("stub-expo-background-task.js");
  TM.defineTask("sync", async () => {});
  await BG.registerTaskAsync("sync", { minimumInterval: 15 });
  ok(await TM.isTaskRegisteredAsync("sync"), "background task registered");
  ok(S("stub-expo-localization.js").getLocales()[0].languageCode, "localization locale");
  ok(S("stub-expo-device.js").deviceType === 3, "device desktop");
  ok(S("stub-expo-constants.js").default.expoConfig.slug === "test.app", "constants live");
  await assert.rejects(() => S("stub-expo-apple-authentication.js").signInAsync(), /unsupported|unavailable/i); n++;
  console.log("expo-real: " + n + " passed");
})().catch(e => { console.error(e); process.exit(1); });
