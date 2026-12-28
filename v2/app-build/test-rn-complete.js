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
    ok(c.DynamicColorIOS({ light: "#fff", dark: "#000" }) === "#fff", "dynamic light");
    scheme = "dark";
    ok(c.DynamicColorIOS({ light: "#fff", dark: "#000" }) === "#000", "dynamic dark");
    ok(c.PlatformColor("systemBackground") === "#000000", "platform color dark");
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
    ok(c.VirtualViewMode.Visible === 1, "virtual view mode");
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
