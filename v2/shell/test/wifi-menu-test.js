"use strict";
// Node unit test for the Wi-Fi menu model (v2/shell/src/
// wifi-menu.ts) — enterprise (802.1X) rows and the captive-portal
// verdict: status/captive parsing, the Enterprise shortcut, the
// sign-in menu item, and akm in the changed-check.
//
// Run: node v2/shell/test/wifi-menu-test.js (from anywhere;
// paths are __dirname-relative).

const assert = require("node:assert/strict");
const esbuild = require("../node_modules/esbuild");
const path = require("node:path");

const built = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "wifi-menu.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
});
const compiled = new module.constructor();
compiled._compile(built.outputFiles[0].text, "wifi-menu.ts");
const M = compiled.exports;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const net = (ssid, signal, secured, akm, saved = false) => ({
  ssid,
  signal,
  secured,
  akm,
  saved,
});

check("parseWifiStatus: captive + portal lines ride along", () => {
  const st = M.parseWifiStatus(
    "0\nstate: COMPLETED\nssid: CoffeeShop\naddress: 10.0.0.5\ncaptive: yes\nportal: http://10.0.0.1/login\n",
  );
  assert.equal(st.radioOn, true);
  assert.equal(st.currentSsid, "CoffeeShop");
  assert.equal(st.captive, "yes");
  assert.equal(st.portal, "http://10.0.0.1/login");
});

check("parseWifiStatus: no captive lines is honest unknown", () => {
  const st = M.parseWifiStatus("0\nstate: COMPLETED\nssid: Home\naddress: 192.168.1.5\n");
  assert.equal(st.captive, "unknown");
  assert.equal(st.portal, null);
});

check("parseWifiCaptive: connect output, bare and code-prefixed", () => {
  const out =
    "connected: CoffeeShop\naddress: 10.0.0.5\ncaptive: yes\nportal: http://portal.example/signin\n";
  assert.deepEqual(M.parseWifiCaptive(out), {
    captive: "yes",
    portal: "http://portal.example/signin",
  });
  assert.deepEqual(M.parseWifiCaptive("0\n" + out), {
    captive: "yes",
    portal: "http://portal.example/signin",
  });
});

check("parseWifiCaptive: captive verb alone, no, and unknown", () => {
  assert.deepEqual(M.parseWifiCaptive("captive: yes\nportal: http://10.0.0.1/\n"), {
    captive: "yes",
    portal: "http://10.0.0.1/",
  });
  assert.deepEqual(M.parseWifiCaptive("1\ncaptive: unknown\nportal: none\n"), {
    captive: "unknown",
    portal: null,
  });
  assert.deepEqual(M.parseWifiCaptive("captive: no\nportal: none\n"), {
    captive: "no",
    portal: null,
  });
  assert.deepEqual(M.parseWifiCaptive(""), { captive: "unknown", portal: null });
});

check("shortcut: enterprise reads Enterprise, not Secured", () => {
  assert.equal(
    M.wifiNetworkShortcut(net("Campus", -50, true, "enterprise")),
    "-50 dBm · Enterprise",
  );
  assert.equal(
    M.wifiNetworkShortcut(net("Home", -45, true, "wpa2")),
    "-45 dBm · Secured",
  );
  assert.equal(M.wifiNetworkShortcut(net("Open", -60, false, "none")), "-60 dBm");
});

check("changed: an akm flip is a change", () => {
  const a = [net("Campus", -50, true, "wpa2")];
  assert.equal(
    M.wifiNetworksChanged(a, [net("Campus", -50, true, "wpa2")], false),
    false,
  );
  assert.equal(
    M.wifiNetworksChanged(a, [net("Campus", -50, true, "enterprise")], false),
    true,
  );
});

check("menu: sign-in item under Disconnect when captive", () => {
  const items = M.buildWifiMenuItems(
    [net("CoffeeShop", -55, false, "none", true)],
    ["CoffeeShop"],
    "CoffeeShop",
    true,
    true,
    { captive: "yes", portal: "http://10.0.0.1/login" },
  );
  const ids = items.map((i) => i.id);
  assert.equal(M.WIFI_SIGNIN_ITEM, "wifi-signin");
  assert.ok(ids.includes("wifi-signin"), "sign-in item present");
  assert.equal(
    ids.indexOf("wifi-signin"),
    ids.indexOf("wifi-disconnect") + 1,
    "right after disconnect",
  );
  const signin = items.find((i) => i.id === "wifi-signin");
  assert.equal(signin.label, "Sign in to CoffeeShop…");
});

check("menu: no sign-in item when not captive / not connected / omitted", () => {
  const nets = [net("CoffeeShop", -55, false, "none", true)];
  for (const captiveInfo of [
    { captive: "no", portal: null },
    { captive: "unknown", portal: null },
    undefined,
  ]) {
    const items = M.buildWifiMenuItems(
      nets,
      ["CoffeeShop"],
      "CoffeeShop",
      true,
      true,
      captiveInfo,
    );
    assert.ok(!items.some((i) => i.id === "wifi-signin"));
  }
  const items = M.buildWifiMenuItems(nets, [], null, true, true, {
    captive: "yes",
    portal: "http://10.0.0.1/login",
  });
  assert.ok(!items.some((i) => i.id === "wifi-signin"), "needs a connection");
});

console.log("\n" + passed + " wifi-menu checks pass");
