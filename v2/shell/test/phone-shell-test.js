"use strict";
// ARM A1 phone shell model test (node, no bundle needed).
// Run: node test/phone-shell-test.js (from v2/shell)

const assert = require("node:assert/strict");
const {
  formFactor,
  phoneLayout,
  PHONE_APPS,
  createPhoneShell,
  createTelephony,
} = require("../src/phone-shell-model");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

check("form factor: phone portrait, tablet, desktop", () => {
  assert.equal(formFactor(390, 844), "phone");
  assert.equal(formFactor(430, 932), "phone");
  assert.equal(formFactor(820, 1180), "tablet");
  assert.equal(formFactor(1920, 1080), "desktop");
  assert.equal(formFactor(0, 0), "desktop");
});

check("layout: touch targets >= 44, grid fits width", () => {
  const l = phoneLayout(390, 844);
  assert.ok(l.touchTarget >= 44);
  assert.ok(l.iconSize >= 56 && l.iconSize <= 76);
  assert.ok(l.margin * 2 + l.iconSize * l.columns + l.gap * (l.columns - 1) <= 390 + l.gap);
  const fallback = phoneLayout(0, 0);
  assert.equal(fallback.width, 390);
});

check("core apps first: messages + phone", () => {
  assert.equal(PHONE_APPS[0].id, "messages");
  assert.equal(PHONE_APPS[1].id, "phone");
  assert.ok(PHONE_APPS[0].core && PHONE_APPS[1].core);
});

check("navigation: lock refuses apps, unlock -> home -> app -> home -> lock", () => {
  const s = createPhoneShell();
  assert.equal(s.screen, "lock");
  assert.equal(s.openApp("messages"), false);
  assert.equal(s.goHome(), false);
  assert.equal(s.unlock(), true);
  assert.equal(s.screen, "home");
  assert.equal(s.openApp("messages"), true);
  assert.equal(s.app, "messages");
  assert.equal(s.openApp("nope"), false);
  assert.equal(s.goHome(), true);
  assert.equal(s.app, null);
  s.openApp("phone");
  s.lock();
  assert.equal(s.screen, "lock");
  assert.equal(s.app, null);
});

async function telephonyChecks() {
  const t = createTelephony(null);
  assert.equal(t.hasModem, false);
  for (const verb of [() => t.sendText("1", "hi"), () => t.placeCall("1"), () => t.listConversations()]) {
    await assert.rejects(verb, (err) => err.code === "no-modem");
  }
  passed++;
  console.log("ok - telephony without modem rejects honestly (no-modem)");

  const calls = [];
  const withModem = createTelephony({
    sendText: (to, body) => Promise.resolve(calls.push(["text", to, body])),
    placeCall: (to) => Promise.resolve(calls.push(["call", to])),
    listConversations: () => Promise.resolve([]),
  });
  assert.equal(withModem.hasModem, true);
  await withModem.sendText("555", "yo");
  await withModem.placeCall("555");
  assert.deepEqual(calls, [
    ["text", "555", "yo"],
    ["call", "555"],
  ]);
  passed++;
  console.log("ok - telephony delegates to a real modem backend");
}

telephonyChecks().then(() => {
  console.log(passed + " phone-shell checks passed");
});
