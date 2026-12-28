"use strict";
const assert = require("assert");
const fs = require("fs");
let n = 0;
const ok = (c, m) => {
  assert(c, m);
  n++;
};
async function main() {
  for (const path of ["./stubs/rn-complete.js", "../tokrah/shim/rn-complete.js"]) {
    const { createRnComplete } = require(path);
    let scheme = "light";
    const c = createRnComplete({ getColorScheme: () => scheme });
    // InteractionManager waits for handles
    const h = c.InteractionManager.createInteractionHandle();
    let ran = false;
    const p = c.InteractionManager.runAfterInteractions(() => {
      ran = true;
      return 7;
    });
    await new Promise((r) => setTimeout(r, 10));
    ok(!ran, "task waits for handle");
    c.InteractionManager.clearInteractionHandle(h);
    ok((await p) === 7 && ran, "task runs after clear");
    // Settings watch
    let watched = 0;
    const wid = c.Settings.watchKeys(["theme"], () => watched++);
    c.Settings.set({ theme: "dark" });
    ok(c.Settings.get("theme") === "dark" && watched === 1, "settings set/watch");
    c.Settings.clearWatch(wid);
    c.Settings.set({ theme: "light" });
    ok(watched === 1, "clearWatch stops");
    // LogBox
    c.LogBox.ignoreLogs(["deprecated", /warning \d+/]);
    ok(
      c.LogBox.shouldIgnore("deprecated API") &&
        c.LogBox.shouldIgnore("warning 3") &&
        !c.LogBox.shouldIgnore("real"),
      "logbox patterns",
    );
    c.LogBox.ignoreAllLogs(true);
    ok(c.LogBox.shouldIgnore("anything"), "logbox all");
    c.LogBox.ignoreAllLogs(false);
    // Colors
    // Paint-time markers: DynamicColorIOS/PlatformColor return
    // opaque native-colour objects; resolvePaintColor picks the
    // scheme variant at paint time (same marker, flip recolours).
    const dyn = c.DynamicColorIOS({ light: "#fff", dark: "#000" });
    ok(dyn.dynamic.light === "#fff" && dyn.dynamic.dark === "#000", "dynamic marker");
    ok(c.resolvePaintColor(dyn) === "#fff", "dynamic paint light");
    scheme = "dark";
    ok(c.resolvePaintColor(dyn) === "#000", "dynamic paint dark after flip");
    const sem = c.PlatformColor("systemBackground");
    ok(sem.semantic[0] === "systemBackground", "platform marker");
    ok(c.resolvePaintColor(sem) === "#000000", "platform paint dark");
    ok(
      c.resolvePaintColor(c.PlatformColor("nope", { fallback: "#123456" })) ===
        "#123456",
      "platform fallback",
    );
    const processed = c.processColor(dyn);
    ok(
      processed.dynamic.light === 0xffffffff &&
        processed.dynamic.dark === 0xff000000,
      "processColor dynamic variants",
    );
    ok(c.processColor(sem) === sem, "processColor semantic passthrough");
    assert.throws(() => c.PlatformColor("nope"), /UNSUPPORTED/);
    n++;
    ok(c.processColor("#ff0000") === 0xffff0000, "processColor hex");
    ok(c.processColor("rgba(0,255,0,0.5)") === 0x8000ff00, "processColor rgba");
    assert.throws(() => c.processColor("banana"), /UNSUPPORTED/);
    n++;
    // DevSettings loud reload without host, registry real
    c.DevSettings.addMenuItem("Reload JS", () => {});
    ok(c.DevSettings._menuItems.has("Reload JS"), "dev menu item");
    assert.throws(() => c.DevSettings.reload(), /UNSUPPORTED/);
    n++;
    // Systrace ring
    c.Systrace.setEnabled(true);
    c.Systrace.beginEvent("render");
    c.Systrace.counterEvent("fps", 60);
    c.Systrace.endEvent();
    ok(c.Systrace._dump().length === 3, "systrace ring");
    // Push remote honest reject
    await assert.rejects(
      () => c.PushNotificationIOS.registerForRemoteNotifications(),
      /UNSUPPORTED/,
    );
    n++;
    ok(
      c.VirtualViewMode.Visible === 0 &&
        c.VirtualViewMode.Prerender === 1 &&
        c.VirtualViewMode.Hidden === 2,
      "virtual view mode",
    );
    // Track D: interaction events fire start/complete
    const events = [];
    const sub = c.InteractionManager.addListener("interactionStart", () =>
      events.push("start"),
    );
    const sub2 = c.InteractionManager.addListener("interactionComplete", () =>
      events.push("complete"),
    );
    const h2 = c.InteractionManager.createInteractionHandle();
    c.InteractionManager.clearInteractionHandle(h2);
    ok(events.join(",") === "start,complete", "interaction events");
    sub.remove();
    sub2.remove();
    // LogBox uninstall restores console
    const origWarn = console.warn;
    c.LogBox.install();
    ok(console.warn !== origWarn, "logbox installs");
    c.LogBox.uninstall();
    ok(console.warn === origWarn, "logbox uninstall restores");
    // processColor named/hsl/percent
    ok(c.processColor("red") === 0xffff0000, "processColor named");
    ok(c.processColor("transparent") === 0, "processColor transparent");
    ok(c.processColor("hsl(120,100%,50%)") === 0xff00ff00, "processColor hsl");
    ok(c.processColor("rgb(100%,0%,0%)") === 0xffff0000, "processColor percent");
    ok(c.resolvePaintColor(c.PlatformColor("systemGray6")) === "#1c1c1e", "platform gray6 dark");
    // Systrace measure
    c.Systrace._clear();
    ok(c.Systrace.measure("work", () => 42) === 42, "systrace measure returns");
    ok(c.Systrace._dump().length === 2, "systrace measure events");
    // Push scheduled/cancel/badge real state
    const sid = c.PushNotificationIOS.scheduleLocalNotification({
      alertBody: "hi",
      fireDate: Date.now() + 60000,
      userInfo: { id: "a" },
    });
    ok(typeof sid === "number", "push schedule id");
    let scheduled = null;
    c.PushNotificationIOS.getScheduledLocalNotifications((list) => {
      scheduled = list;
    });
    ok(
      scheduled.length === 1 && scheduled[0].alertBody === "hi",
      "push scheduled listed",
    );
    c.PushNotificationIOS.cancelLocalNotifications({ id: "a" });
    c.PushNotificationIOS.getScheduledLocalNotifications((list) => {
      scheduled = list;
    });
    ok(scheduled.length === 0, "push cancel by userInfo");
    c.PushNotificationIOS.setApplicationIconBadgeNumber(3);
    let badge = null;
    c.PushNotificationIOS.getApplicationIconBadgeNumber((n) => {
      badge = n;
    });
    ok(badge === 3, "push badge state");
    const perms = await c.PushNotificationIOS.requestPermissions();
    ok(perms.alert === false, "push permissions honest off-host");
  }
  ok(
    fs.readFileSync(__dirname + "/stubs/rn-complete.js", "utf8") ===
      fs.readFileSync(__dirname + "/../tokrah/shim/rn-complete.js", "utf8"),
    "copies byte-identical",
  );
  console.log("test-rn-complete:", n, "checks passed");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
