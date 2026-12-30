// Wave B data gate: expo-sqlite correctness, expo-notifications
// categories/hooks/triggers/content honesty, and misc silent-fake
// purge (sharing, web-browser, widgets, tasks, tracking, media).
"use strict";
const assert = require("assert");
const path = require("path");
const Module = require("module");
let n = 0;
const ok = (condition, message) => {
  assert(condition, message);
  n++;
};
const stubPath = (name) => path.join(__dirname, "stubs", name);
function fresh(name) {
  for (const dep of [
    name,
    "unsupported.js",
    "sevyn-services.js",
    "media-scan.js",
    "stub-expo-task-manager.js",
    "stub-expo-linking.js",
  ]) {
    try {
      delete require.cache[require.resolve(stubPath(dep))];
    } catch {}
  }
  return require(stubPath(name));
}
// Minimal fake React: hooks slots + captured effects, enough to run
// SQLiteProvider / useSQLiteContext / useLastNotificationResponse.
function makeFakeReact() {
  const slots = [];
  let cursor = 0;
  let effect = null;
  const react = {
    createContext(defaultValue) {
      const context = { _currentValue: defaultValue };
      context.Provider = function Provider() {};
      return context;
    },
    createElement(type, props, children) {
      return { type, props: props || {}, children };
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [
        slots[index],
        (next) => {
          slots[index] = next;
        },
      ];
    },
    useEffect(fn) {
      effect = fn;
    },
    useContext(context) {
      return context._currentValue;
    },
    __render(fn) {
      cursor = 0;
      return fn();
    },
    __runEffect() {
      const fn = effect;
      effect = null;
      return fn && fn();
    },
  };
  return react;
}
function requireWithReact(name, react) {
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "react") return react;
    return originalLoad.call(this, request, ...rest);
  };
  try {
    return fresh(name);
  } finally {
    Module._load = originalLoad;
  }
}
let warnings = [];
const realConsoleError = console.error;
console.error = (...args) => {
  warnings.push(args.map(String).join(" "));
};
const warned = (needle) => warnings.some((line) => line.includes(needle));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  // ---------------- expo-sqlite ----------------
  const store = {};
  global.Sevyn = {
    appId: "test.app",
    appFileWrite: (key, value) => {
      store[key] = value;
    },
    appFileRead: (key) => store[key] || null,
    appFileDelete: (key) => {
      delete store[key];
    },
    log: () => {},
  };
  const react = makeFakeReact();
  const SQLite = requireWithReact("stub-expo-sqlite.js", react);
  const db = SQLite.openDatabaseSync("wave-b.db");
  db.execSync(
    "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT DEFAULT 'empty', n INTEGER DEFAULT 0, code TEXT UNIQUE)",
  );
  ok(
    db.runSync("INSERT INTO notes (title, code) VALUES (?, ?)", "a", "x1").changes === 1,
    "insert changes",
  );
  ok(
    db.getFirstSync("SELECT body, n FROM notes WHERE id = 1").body === "empty",
    "column default",
  );
  assert.throws(
    () => db.runSync("INSERT INTO notes (id, title) VALUES (1, 'dup')"),
    /UNIQUE constraint failed: notes\.id/,
  );
  n++;
  const ignored = db.runSync("INSERT OR IGNORE INTO notes (id, title) VALUES (1, 'dup')");
  ok(
    ignored.changes === 0 && ignored.lastInsertRowId === 1,
    "OR IGNORE changes 0, rowid untouched",
  );
  ok(db.getAllSync("SELECT id FROM notes").length === 1, "duplicate not pushed");
  assert.throws(
    () => db.runSync("INSERT INTO notes (title, code) VALUES ('b', 'x1')"),
    /UNIQUE constraint failed: notes\.code/,
  );
  n++;
  assert.throws(
    () => db.runSync("INSERT INTO notes (title) VALUES (NULL)"),
    /NOT NULL constraint failed/,
  );
  n++;
  ok(
    db.runSync("INSERT OR REPLACE INTO notes (id, title, code) VALUES (1, 'a2', 'x1')")
      .changes === 1,
    "OR REPLACE changes",
  );
  ok(
    db.getFirstSync("SELECT title FROM notes WHERE id = 1").title === "a2",
    "OR REPLACE replaced",
  );
  // Named + numbered params, every prefix style.
  await db.runAsync("INSERT INTO notes (title, n) VALUES ($title, $n)", {
    $title: "named",
    $n: 5,
  });
  await db.runAsync("INSERT INTO notes (title, n) VALUES (:title, @n)", {
    title: "named2",
    n: 6,
  });
  ok(
    db.getFirstSync("SELECT title FROM notes WHERE n = ?2 AND title != ?1", "nope", 5)
      .title === "named",
    "?NNN params",
  );
  assert.throws(
    () => db.runSync("INSERT INTO notes (title) VALUES ($missing)", {}),
    /named bind parameter/,
  );
  n++;
  // Multi-row insert is atomic: second row duplicates, first rolls back.
  assert.throws(
    () => db.runSync("INSERT INTO notes (id, title) VALUES (50, 'fifty'), (1, 'dup')"),
    /UNIQUE constraint/,
  );
  n++;
  ok(
    db.getFirstSync("SELECT id FROM notes WHERE id = 50") === null,
    "multi-row insert atomic",
  );
  // ON CONFLICT upsert + RETURNING.
  const upserted = db.getAllSync(
    "INSERT INTO notes (id, title, n) VALUES (1, 'ignored-title', 99) ON CONFLICT(id) DO UPDATE SET n = excluded.n RETURNING id, n",
  );
  ok(upserted[0].n === 99, "ON CONFLICT DO UPDATE RETURNING");
  ok(
    db.runSync("INSERT INTO notes (id, title) VALUES (1, 'x') ON CONFLICT(id) DO NOTHING")
      .changes === 0,
    "ON CONFLICT DO NOTHING changes 0",
  );
  // WHERE richness + aggregates.
  db.runSync("INSERT INTO notes (title, n) VALUES ('grp', 1), ('grp', 2), ('solo', 3)");
  ok(
    db.getAllSync(
      "SELECT title FROM notes WHERE title LIKE 'gr%' OR n BETWEEN 5 AND 6 ORDER BY n",
    ).length === 4,
    "WHERE LIKE/OR/BETWEEN",
  );
  ok(db.getAllSync("SELECT id FROM notes WHERE code IS NULL").length >= 3, "IS NULL");
  ok(
    db.getAllSync("SELECT id FROM notes WHERE n IN (?, ?)", 1, 3).length === 2,
    "IN params",
  );
  const grouped = db.getAllSync(
    "SELECT title, COUNT(*) AS c, SUM(n) AS total FROM notes GROUP BY title HAVING COUNT(*) > ? ORDER BY c DESC",
    1,
  );
  ok(
    grouped.length === 1 && grouped[0].title === "grp" && grouped[0].total === 3,
    "GROUP BY/HAVING/aggregates",
  );
  ok(db.getAllSync("SELECT DISTINCT title FROM notes").length >= 3, "DISTINCT");
  ok(
    db.getAllSync(
      "SELECT title AS label FROM notes ORDER BY label DESC LIMIT ? OFFSET ?",
      1,
      0,
    )[0].label >= "solo",
    "ORDER BY alias + LIMIT/OFFSET params",
  );
  // getEach async + sync, prepare.
  let eachCount = 0;
  for await (const row of db.getEachAsync("SELECT id FROM notes")) {
    assert(row.id != null);
    eachCount++;
  }
  ok(
    eachCount === db.getAllSync("SELECT id FROM notes").length,
    "getEachAsync yields all rows",
  );
  ok([...db.getEachSync("SELECT id FROM notes LIMIT 2")].length === 2, "getEachSync");
  const statement = await db.prepareAsync("SELECT title FROM notes WHERE id = ?");
  const prepared = await statement.executeAsync(1);
  ok((await prepared.getFirstAsync()).title === "a2", "prepare execute getFirst");
  let preparedEach = 0;
  for await (const _row of prepared.getEachAsync()) preparedEach++;
  ok(preparedEach === 1, "prepared getEachAsync");
  await statement.finalizeAsync();
  await assert.rejects(() => statement.executeAsync(1), /finalized/);
  n++;
  // Transactions: BEGIN/ROLLBACK via exec, persistence deferred to COMMIT.
  const persistedBefore = store["expo-sqlite-wave-b.db"];
  db.execSync("BEGIN");
  db.runSync("INSERT INTO notes (title) VALUES ('tx-rolled-back')");
  ok(store["expo-sqlite-wave-b.db"] === persistedBefore, "no persist inside transaction");
  db.execSync("ROLLBACK");
  ok(
    !db.getFirstSync("SELECT id FROM notes WHERE title = 'tx-rolled-back'"),
    "ROLLBACK discards",
  );
  db.execSync("BEGIN");
  db.runSync("INSERT INTO notes (title) VALUES ('tx-committed')");
  db.execSync("COMMIT");
  ok(store["expo-sqlite-wave-b.db"].includes("tx-committed"), "COMMIT persists");
  assert.throws(() => db.execSync("COMMIT"), /no transaction/);
  n++;
  await assert.rejects(
    () =>
      db.withTransactionAsync(async () => {
        await db.runAsync("INSERT INTO notes (title) VALUES ('wt-rolled-back')");
        throw new Error("boom");
      }),
    /boom/,
  );
  n++;
  ok(
    !db.getFirstSync("SELECT id FROM notes WHERE title = 'wt-rolled-back'"),
    "withTransactionAsync atomic",
  );
  await db.withExclusiveTransactionAsync(async (txn) => {
    await txn.runAsync("INSERT INTO notes (title) VALUES ('exclusive')");
    ok(
      (await txn.getAllAsync("SELECT id FROM notes WHERE title = 'exclusive'")).length ===
        1,
      "exclusive txn reads own writes",
    );
  });
  db.execSync("SAVEPOINT sp1");
  db.runSync("INSERT INTO notes (title) VALUES ('sp-rolled-back')");
  db.execSync("ROLLBACK TO sp1");
  db.execSync("RELEASE sp1");
  ok(
    !db.getFirstSync("SELECT id FROM notes WHERE title = 'sp-rolled-back'"),
    "savepoint rollback",
  );
  // ALTER / index / pragma.
  db.execSync("ALTER TABLE notes ADD COLUMN flag INTEGER DEFAULT 7");
  ok(
    db.getFirstSync("SELECT flag FROM notes WHERE id = 1").flag === 7,
    "ALTER ADD COLUMN default",
  );
  db.execSync("CREATE UNIQUE INDEX idx_notes_n_title ON notes (n, title)");
  assert.throws(
    () => db.runSync("INSERT INTO notes (title, n) VALUES ('a2', 99)"),
    /UNIQUE constraint/,
  );
  n++;
  db.execSync("PRAGMA user_version = 3");
  ok(db.getFirstSync("PRAGMA user_version").user_version === 3, "PRAGMA user_version");
  ok(
    db.getAllSync("PRAGMA table_info(notes)").some((col) => col.name === "flag"),
    "PRAGMA table_info",
  );
  // Unsupported SQL stays loud.
  for (const sql of [
    "SELECT * FROM notes JOIN notes AS other ON notes.id = other.id",
    "CREATE TABLE bad (id INTEGER, x TEXT CHECK (x <> ''))",
    "CREATE TABLE fk (id INTEGER, other_id INTEGER REFERENCES notes(id))",
    "VACUUM INTO 'x'",
    "SELECT nope FROM notes",
    "SELECT title FROM notes WHERE nope = 1",
  ]) {
    assert.throws(() => db.execSync(sql), /unsupported|no such column/i, sql);
    n++;
  }
  await assert.rejects(() => db.serializeAsync(), /not supported/);
  n++;
  // Provider context (fake React).
  const element = react.__render(() =>
    SQLite.SQLiteProvider({ databaseName: "wave-b.db", children: "kids" }),
  );
  ok(element === null, "provider renders fallback until open");
  react.__runEffect();
  await sleep(10);
  const provided = react.__render(() =>
    SQLite.SQLiteProvider({ databaseName: "wave-b.db", children: "kids" }),
  );
  ok(provided && provided.props.value, "provider supplies db via context");
  SQLite.__sevynSQLiteContext._currentValue = provided.props.value;
  ok(
    react.__render(() => SQLite.useSQLiteContext()) === provided.props.value,
    "useSQLiteContext returns provided db",
  );
  SQLite.__sevynSQLiteContext._currentValue = null;
  assert.throws(
    () => react.__render(() => SQLite.useSQLiteContext()),
    /inside <SQLiteProvider>/,
  );
  n++;
  // Close / reopen / delete honesty.
  db.closeSync();
  assert.throws(() => db.getAllSync("SELECT id FROM notes"), /closed/);
  n++;
  const reopened = SQLite.openDatabaseSync("wave-b.db");
  ok(
    reopened.getFirstSync("SELECT title FROM notes WHERE id = 1").title === "a2",
    "reopen persists",
  );
  reopened.closeSync();
  provided.props.value.closeSync();
  await SQLite.deleteDatabaseAsync("wave-b.db");
  ok(!store["expo-sqlite-wave-b.db"], "deleteDatabase removes persisted file");
  store["expo-sqlite-legacy.db"] = JSON.stringify({
    tables: {
      outbox: { cols: ["id", "body"], rows: [{ id: 1, body: "old" }], seq: 1 },
    },
    userVersion: 0,
  });
  const legacy = SQLite.openDatabaseSync("legacy.db");
  ok(
    legacy.getFirstSync("SELECT body FROM outbox WHERE id = 1").body === "old",
    "legacy DB loads",
  );
  assert.throws(
    () => legacy.runSync("INSERT INTO outbox (id, body) VALUES (1, 'dup')"),
    /UNIQUE constraint/,
  );
  n++;
  legacy.closeSync();

  // ---------------- expo-notifications ----------------
  warnings = [];
  delete global.Sevyn;
  const react2 = makeFakeReact();
  const N = requireWithReact("stub-expo-notifications.js", react2);
  global.Sevyn = {
    appId: "test.app",
    appFileWrite: (key, value) => {
      store[key] = value;
    },
    appFileRead: (key) => store[key] || null,
  };
  // Categories: register/get/delete real, action rendering warned.
  await N.setNotificationCategoryAsync("msg", [
    {
      identifier: "reply",
      buttonTitle: "Reply",
      options: { opensAppToForeground: true },
    },
  ]);
  ok((await N.getNotificationCategoriesAsync()).length === 1, "category registered");
  ok(warned("does not render action buttons"), "category action rendering warned");
  ok(store["expo-notification-categories.json"].includes("msg"), "category persisted");
  await assert.rejects(
    () => N.setNotificationCategoryAsync("bad", [{ identifier: "x" }]),
    /buttonTitle/,
  );
  n++;
  // Content fields warn + survive delivery (off-host local timer).
  delete global.Sevyn;
  let delivered = null;
  N.addNotificationReceivedListener((notification) => {
    delivered = notification;
  });
  await N.scheduleNotificationAsync({
    content: {
      title: "T",
      body: "B",
      data: { x: 1 },
      categoryIdentifier: "msg",
      subtitle: "sub",
      sound: "ding.wav",
      threadIdentifier: "thread-1",
    },
    trigger: { type: "timeInterval", seconds: 0.01 },
  });
  await sleep(60);
  ok(
    delivered && delivered.request.content.subtitle === "sub",
    "subtitle preserved in delivered content",
  );
  ok(
    delivered.request.content.categoryIdentifier === "msg",
    "categoryIdentifier preserved",
  );
  ok(delivered.request.content.sound === "ding.wav", "sound preserved");
  ok(delivered.request.content.data.x === 1, "data preserved through wrapper");
  ok(warned("content.subtitle"), "subtitle drop warned");
  ok(warned("content.sound"), "sound drop warned");
  // Unsupported triggers reject loud, never approximated.
  for (const trigger of [
    { type: "location" },
    { type: "calendar", month: 5, repeats: true },
    { type: "calendar", timezone: "UTC", hour: 9 },
    { type: "daily", hour: 25, minute: 0 },
    { type: "weekly", weekday: 9, hour: 1, minute: 0 },
    { type: "timeInterval", seconds: 0 },
    { type: "bogus" },
  ]) {
    await assert.rejects(
      () => N.scheduleNotificationAsync({ content: { title: "x" }, trigger }),
      /unsupported|needs|must/,
      JSON.stringify(trigger),
    );
    n++;
  }
  ok(await N.deleteNotificationCategoryAsync("msg"), "category deleted");
  ok(!(await N.deleteNotificationCategoryAsync("msg")), "delete missing category false");
  // Push token listener fires once per distinct token (relay mock).
  const pushCalls = [];
  global.Sevyn = {
    appId: "test.app",
    execAsync: async (cmd) => {
      pushCalls.push(cmd);
      if (cmd.startsWith("sevyn notify register"))
        return '0\n{"ok":true,"token":"sevyn-push-v1.dev"}';
      return '0\n{"ok":true,"events":[]}';
    },
  };
  process.env.SEVYN_PUSH_RELAY_URL = "https://relay.test";
  global.fetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify(
        url.endsWith("/register")
          ? { ok: true, expoPushToken: "ExponentPushToken[sevyn-test1]" }
          : { ok: true, notifications: [] },
      ),
  });
  const tokenEvents = [];
  const tokenSub = N.addPushTokenListener((token) => tokenEvents.push(token));
  await N.getExpoPushTokenAsync();
  await N.getExpoPushTokenAsync();
  ok(
    tokenEvents.length === 1 && tokenEvents[0].type === "expo",
    "push token listener fires once per token",
  );
  tokenSub.remove();
  delete process.env.SEVYN_PUSH_RELAY_URL;
  // useLastNotificationResponse: hook subscribes and updates on tap event.
  let eventQueue = [
    {
      kind: "response",
      id: "n1",
      identifier: "n1",
      title: "Hi",
      body: "there",
      actionIdentifier: "reply",
      userText: "yo",
      ts: Date.now(),
    },
  ];
  global.Sevyn.execAsync = async (cmd) => {
    if (cmd.startsWith("sevyn notify events"))
      return "0\n" + JSON.stringify({ ok: true, events: eventQueue.splice(0) });
    if (cmd.startsWith("sevyn notify last-response"))
      return '0\n{"ok":true,"response":null}';
    return '0\n{"ok":true}';
  };
  ok(react2.__render(() => N.useLastNotificationResponse()) === null, "hook starts null");
  react2.__runEffect();
  await sleep(30);
  const lastResponse = react2.__render(() => N.useLastNotificationResponse());
  ok(
    lastResponse &&
      lastResponse.actionIdentifier === "reply" &&
      lastResponse.userText === "yo",
    "useLastNotificationResponse updates with action + userText",
  );
  let scheduledDataB64 = null;
  global.Sevyn.execAsync = async (cmd) => {
    if (cmd.startsWith("sevyn notify schedule")) {
      const match = cmd.match(/--data-b64 "([^"]+)"/);
      scheduledDataB64 = match && match[1];
      return '0\n{"ok":true,"id":"sched-1"}';
    }
    if (cmd.startsWith("sevyn notify list"))
      return (
        "0\n" +
        JSON.stringify({
          ok: true,
          scheduled: [
            {
              id: "sched-1",
              title: "T",
              body: "B",
              dataB64: scheduledDataB64,
              fireAt: Date.now() + 60000,
              repeatSec: 0,
            },
          ],
        })
      );
    return '0\n{"ok":true}';
  };
  await N.scheduleNotificationAsync({
    content: { title: "T", body: "B", data: { y: 2 }, subtitle: "sub2" },
    trigger: { type: "timeInterval", seconds: 60 },
  });
  const scheduled = await N.getAllScheduledNotificationsAsync();
  ok(
    scheduled[0].content.subtitle === "sub2" && scheduled[0].content.data.y === 2,
    "on-host scheduled content preserved through daemon wrapper",
  );

  // ---------------- misc silent fakes ----------------
  warnings = [];
  let clipboard = null;
  global.Sevyn = {
    appId: "test.app",
    clipboardWrite: (text) => {
      clipboard = text;
    },
    appFileWrite: (key, value) => {
      store[key] = value;
    },
    appFileRead: (key) => store[key] || null,
  };
  const Sharing = fresh("stub-expo-sharing.js");
  ok(
    (await Sharing.isAvailableAsync()) === false,
    "sharing isAvailable honest without sheet",
  );
  await Sharing.shareAsync("file:///tmp/a.txt", { mimeType: "text/plain" });
  ok(clipboard === "file:///tmp/a.txt", "sharing clipboard fallback copies");
  ok(warned("copied to the clipboard instead of shared"), "clipboard fallback warned");
  ok(warned("mimeType"), "sharing mimeType warned");

  const WebBrowser = fresh("stub-expo-web-browser.js");
  await assert.rejects(() => WebBrowser.openBrowserAsync("not-a-url"), /only http/);
  n++;
  await assert.rejects(
    () => WebBrowser.openBrowserAsync("https://example.com"),
    /unsupported|no SevynOS host/i,
  );
  n++;
  global.Sevyn.execAsync = async () => "0\nok";
  ok(
    (await WebBrowser.openBrowserAsync("https://example.com", { toolbarColor: "#fff" }))
      .type === "opened",
    "web-browser opens via host",
  );
  ok(warned("toolbarColor"), "web-browser option warned");
  WebBrowser.dismissBrowser();
  await WebBrowser.warmUpAsync();
  ok(warned("dismissBrowser"), "dismissBrowser warned");
  ok(warned("warmUpAsync"), "warmUpAsync warned");
  ok(
    WebBrowser.maybeCompleteAuthSession().type === "failed",
    "maybeCompleteAuthSession honest failed",
  );

  delete globalThis.__sevynWidgets;
  const Widgets = fresh("stub-expo-widgets.js");
  const widget = Widgets.createWidget("clock", function Clock() {});
  ok(warned("widget component"), "widget component warned");
  widget.updateSnapshot({ time: "12:00" });
  delete globalThis.__sevynWidgets;
  ok(
    widget.getSnapshot().payload.time === "12:00",
    "widget snapshot persisted + read back",
  );
  widget.reload();
  ok(warned("reload()"), "widget reload warned");
  assert.throws(() => widget.updateTimeline("nope"), /entries array/);
  n++;

  delete globalThis.__sevynTasks;
  const BackgroundTask = fresh("stub-expo-background-task.js");
  const TaskManager = require(stubPath("stub-expo-task-manager.js"));
  ok(
    (await BackgroundTask.triggerTaskWorkerForTestingAsync()) === false,
    "trigger with no tasks false",
  );
  ok(
    (await BackgroundTask.getStatusAsync()) ===
      BackgroundTask.BackgroundTaskStatus.RESTRICTED,
    "background status honest RESTRICTED",
  );
  let taskRuns = 0;
  TaskManager.defineTask("sync", async () => {
    taskRuns++;
  });
  await BackgroundTask.registerTaskAsync("sync", { minimumInterval: 15 });
  ok(warned("only while the app process lives"), "task OS scheduling warned");
  ok(
    (await BackgroundTask.triggerTaskWorkerForTestingAsync()) === true,
    "trigger really runs task",
  );
  ok(taskRuns === 1, "task ran exactly once");
  await TaskManager.unregisterTaskAsync("never-registered");
  ok(warned("no such registered task"), "unregister unknown warned");

  const Tracking = fresh("stub-expo-tracking-transparency.js");
  const before = await Tracking.getTrackingPermissionsAsync();
  ok(
    before.status === "undetermined" &&
      before.granted === false &&
      before.canAskAgain === true,
    "tracking shape before request",
  );
  const requested = await Tracking.requestTrackingPermissionsAsync();
  ok(
    requested.status === "denied" &&
      requested.granted === false &&
      requested.canAskAgain === false,
    "tracking shape after request",
  );
  ok(warned("no tracking prompt"), "tracking request warned");
  ok(
    (await Tracking.getTrackingPermissionsAsync()).status === "denied",
    "tracking decision remembered",
  );
  ok((await Tracking.isAvailableAsync()) === false, "tracking isAvailable honest");

  // Media library permission gate.
  const MediaLibrary = fresh("stub-expo-media-library.js");
  let permissionState = "undeclared";
  global.Sevyn = {
    appId: "test.app",
    execAsync: async () => "0\n",
    permissionState: () => permissionState,
    hasPermission: () => permissionState === "granted",
    requestPermission: async () => {
      permissionState = "granted";
      return "granted";
    },
  };
  ok((await MediaLibrary.isAvailableAsync()) === true, "media available with host");
  const denied = await MediaLibrary.getPermissionsAsync();
  ok(
    denied.status === "denied" &&
      denied.granted === false &&
      denied.accessPrivileges === "none",
    "media undeclared denied shape",
  );
  await assert.rejects(() => MediaLibrary.getAssetsAsync(), /permission is denied/);
  n++;
  ok(
    (await MediaLibrary.requestPermissionsAsync()).status === "denied",
    "media undeclared cannot self-grant",
  );
  permissionState = "revoked";
  ok(
    (await MediaLibrary.getPermissionsAsync()).canAskAgain === true,
    "media revoked canAskAgain",
  );
  ok(
    (await MediaLibrary.requestPermissionsAsync()).status === "granted",
    "media revoked prompts to granted",
  );
  ok((await MediaLibrary.getAssetsAsync()).totalCount === 0, "media granted scan runs");
  const mediaSub = MediaLibrary.addListener(() => {});
  ok(warned("will never fire"), "media addListener warned");
  mediaSub.remove();
  ok(
    (await MediaLibrary.deleteAssetsAsync(["x"])) === false,
    "media delete honest false",
  );
  ok(warned("deleteAssetsAsync"), "media delete warned");
  delete global.Sevyn;
  ok(
    (await MediaLibrary.isAvailableAsync()) === false,
    "media isAvailable honest off-host",
  );
  ok(
    (await MediaLibrary.getPermissionsAsync()).status === "denied",
    "media off-host denied",
  );

  console.error = realConsoleError;
  console.log("expo-wave-b-data: " + n + " passed");
})().catch((error) => {
  console.error = realConsoleError;
  console.error(error);
  process.exit(1);
});
