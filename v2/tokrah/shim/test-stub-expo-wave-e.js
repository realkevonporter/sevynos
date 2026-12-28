"use strict";
// W7 Wave E tests: node v2/tokrah/shim/test-stub-expo-wave-e.js
const assert = require("node:assert/strict");
const calls = [];
global.Sevyn = {
  execAsync: async (cmd) => {
    calls.push(cmd);
    // Real CLI contract: "<type> <name>" lines (cmd_files_list).
    if (cmd.startsWith('sevyn files list "/data/photos"'))
      return "0\nf a.jpg\nf b.mp4\nf notes.txt\n";
    if (cmd.startsWith('sevyn files list "/data/camera"')) return "0\nf c.png\n";
    if (cmd.startsWith("sevyn files list")) return "1\n";
    if (cmd.startsWith("sevyn files stat")) return "1\n";
    return "0\nok\n";
  },
  clipboardWrite: (t) => calls.push("clip:" + t),
};
(async () => {
  const Linking = require("./stub-expo-linking.js");
  await Linking.openURL("https://example.com/x");
  assert.ok(calls.some((c) => c.includes('sevyn browser open "https://example.com/x"')));
  assert.equal(await Linking.canOpenURL("https://a.b"), true);
  assert.equal(await Linking.canOpenURL("tel:123"), false);
  await assert.rejects(() => Linking.openURL("tel:123"));

  const WB = require("./stub-expo-web-browser.js");
  assert.equal((await WB.openBrowserAsync("https://example.com")).type, "opened");
  assert.equal((await WB.openAuthSessionAsync("https://x")).type, "dismiss");

  const Sharing = require("./stub-expo-sharing.js");
  assert.equal(await Sharing.isAvailableAsync(), true);
  await Sharing.shareAsync("https://tokrah.app/p/1");
  assert.ok(calls.includes("clip:https://tokrah.app/p/1"));

  const N = require("./stub-expo-notifications.js");
  let fired = null;
  N.addNotificationReceivedListener((n) => {
    fired = n;
  });
  const id = await N.scheduleNotificationAsync({
    content: { title: "hi" },
    trigger: { seconds: 0.01 },
  });
  assert.ok(id);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(fired.request.content.title, "hi");
  // No app identity on this host: badge set reports false, count
  // stays 0, expo push token rejects loud (relay registration needs
  // an on-device token — never faked), permissions not granted.
  assert.equal(await N.setBadgeCountAsync(3), false);
  assert.equal(await N.getBadgeCountAsync(), 0);
  await assert.rejects(
    () => N.getExpoPushTokenAsync(),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  assert.equal((await N.getPermissionsAsync()).granted, false);
  assert.equal((await N.requestPermissionsAsync()).status, "denied");

  const ML = require("./stub-expo-media-library.js");
  assert.equal((await ML.requestPermissionsAsync()).status, "granted");
  const page = await ML.getAssetsAsync({ mediaType: ["photo"], first: 10 });
  assert.deepEqual(page.assets.map((a) => a.filename).sort(), ["a.jpg", "c.png"]);
  assert.ok(page.assets.every((a) => !a.uri.includes("/f ")));
  assert.equal(page.totalCount, 2);

  const Crypto = require("./stub-expo-crypto.js");
  assert.equal(
    await Crypto.digestStringAsync("SHA-256", "abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  console.log("WAVE E PASS");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
