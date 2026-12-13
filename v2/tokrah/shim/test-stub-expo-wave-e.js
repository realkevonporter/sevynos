"use strict";
// W7 Wave E tests: node v2/tokrah/shim/test-stub-expo-wave-e.js
const assert = require("node:assert/strict");
const calls = [];
global.Sevyn = {
  execAsync: async (cmd) => {
    calls.push(cmd);
    if (cmd.startsWith("sevyn files list /data/photos"))
      return "0\na.jpg\nb.mp4\nnotes.txt\n";
    if (cmd.startsWith("sevyn files list")) return "0\nc.png\n";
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
  await N.setBadgeCountAsync(3);
  assert.equal(await N.getBadgeCountAsync(), 3);
  assert.equal((await N.getExpoPushTokenAsync()).data, "");

  const ML = require("./stub-expo-media-library.js");
  assert.equal((await ML.requestPermissionsAsync()).status, "granted");
  const page = await ML.getAssetsAsync({ mediaType: ["photo"], first: 10 });
  assert.deepEqual(
    page.assets.map((a) => a.filename),
    ["a.jpg", "c.png"],
  );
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
