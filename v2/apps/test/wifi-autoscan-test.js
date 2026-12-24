"use strict";
// Unit tests for the automatic Wi-Fi scanning policy
// (v2/apps/src/wifi-autoscan.ts — cadence/backoff, connect-state
// gate, churn-free list merge). Bundled with esbuild into a temp
// CommonJS file, same pattern as update-ui-test.js. Also pins the
// Fabric Settings synced copy (src/settings/wifi-autoscan.ts)
// byte-identical, the update-ui.ts sync rule.
//
// Run: node test/wifi-autoscan-test.js   (from v2/apps, after install)
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-wifi-autoscan-test-"));
const bundle = path.join(tmpDir, "bundle.cjs");
esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "wifi-autoscan.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: bundle,
});
const W = require(bundle);

const net = (ssid, signal, secured = true, saved = false, akm = "wpa2") => ({
  ssid,
  signal,
  secured,
  saved,
  akm,
});

check("cadence: 10s after success, doubling backoff capped at 60s", () => {
  assert.equal(W.WIFI_AUTOSCAN_INTERVAL_MS, 10000);
  assert.equal(W.wifiAutoscanDelayMs(0), 10000);
  assert.equal(W.wifiAutoscanDelayMs(1), 20000);
  assert.equal(W.wifiAutoscanDelayMs(2), 40000);
  assert.equal(W.wifiAutoscanDelayMs(3), 60000);
  assert.equal(W.wifiAutoscanDelayMs(9), 60000);
});

check("connect-state gate covers the handshake states only", () => {
  for (const state of [
    "AUTHENTICATING",
    "ASSOCIATING",
    "ASSOCIATED",
    "4WAY_HANDSHAKE",
    "GROUP_HANDSHAKE",
  ]) {
    assert.equal(W.wifiStateIsConnecting(state), true, state);
  }
  for (const state of ["DISCONNECTED", "INACTIVE", "SCANNING", "COMPLETED", "off", ""]) {
    assert.equal(W.wifiStateIsConnecting(state), false, state);
  }
});

check("merge: first scan keeps scan order (strongest first)", () => {
  const next = [net("Jamaica", -45), net("xfinitywifi", -60, false)];
  assert.deepEqual(W.mergeWifiNetworks([], next), next);
});

check("merge: rows keep position, new appends, vanished drops", () => {
  const prev = [net("Jamaica", -45), net("CoffeeShop", -60, false)];
  // Fresh scan is strongest-first and CoffeeShop is gone; a new
  // hotspot came into range. Jamaica must not move.
  const next = [net("Hotspot", -40), net("Jamaica", -70)];
  const merged = W.mergeWifiNetworks(prev, next);
  assert.deepEqual(
    merged.map((n) => n.ssid),
    ["Jamaica", "Hotspot"],
  );
  assert.equal(merged[0].signal, -70, "signal updates in place");
});

check("changed: identical list is not a change, signal wobble is", () => {
  const a = [net("Jamaica", -45, true, true)];
  assert.equal(W.wifiNetworksChanged(a, [net("Jamaica", -45, true, true)]), false);
  assert.equal(W.wifiNetworksChanged(a, [net("Jamaica", -46, true, true)]), true);
  assert.equal(W.wifiNetworksChanged(a, []), true);
  assert.equal(W.wifiNetworksChanged(a, [net("Jamaica", -45, true, false)]), true);
});

check("changed: an akm flip (enterprise) is a change", () => {
  const a = [net("Campus", -50, true, false, "wpa2")];
  assert.equal(
    W.wifiNetworksChanged(a, [net("Campus", -50, true, false, "wpa2")]),
    false,
  );
  assert.equal(
    W.wifiNetworksChanged(a, [net("Campus", -50, true, false, "enterprise")]),
    true,
  );
});

check("parseWifiCaptive: yes/no/unknown verdicts", () => {
  assert.deepEqual(
    W.parseWifiCaptive(
      "connected: CoffeeShop\ncaptive: yes\nportal: http://10.0.0.1/login\n",
    ),
    { captive: "yes", portal: "http://10.0.0.1/login" },
  );
  assert.deepEqual(W.parseWifiCaptive("captive: no\nportal: none\n"), {
    captive: "no",
    portal: null,
  });
  assert.deepEqual(W.parseWifiCaptive("captive: unknown\nportal: none\n"), {
    captive: "unknown",
    portal: null,
  });
  assert.deepEqual(W.parseWifiCaptive("state: COMPLETED\n"), {
    captive: "unknown",
    portal: null,
  });
});

check("synced copy: settings/wifi-autoscan.ts is byte-identical", () => {
  const a = fs.readFileSync(
    path.join(__dirname, "..", "src", "wifi-autoscan.ts"),
    "utf8",
  );
  const b = fs.readFileSync(
    path.join(__dirname, "..", "src", "settings", "wifi-autoscan.ts"),
    "utf8",
  );
  assert.equal(b, a);
});

console.log("\n" + passed + " wifi-autoscan checks pass");
