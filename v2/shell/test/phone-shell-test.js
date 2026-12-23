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
  createMmcliTelephony,
  validNumber,
  PHONE_DOCK_APPS,
  formatPhoneClock,
  formatPhoneDate,
  batteryLabel,
  createPasscodeEntry,
  parsePasscodeStatus,
  lockTapAction,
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

check("no-passcode unlock: lock status parse + tap action (GF65 2026-12-23)", () => {
  assert.equal(parsePasscodeStatus("0\npasscode: no\nlocked: no\n"), "unset");
  assert.equal(parsePasscodeStatus("0\npasscode: yes\nlocked: yes\n"), "set");
  // Corrupt exits 1 with the field present — field decides.
  assert.equal(parsePasscodeStatus("1\npasscode: corrupt\nlocked: no\n"), "corrupt");
  assert.equal(parsePasscodeStatus(""), "unknown");
  assert.equal(parsePasscodeStatus("ERR exec failed"), "unknown");
  assert.equal(parsePasscodeStatus("0\nlocked: no\n"), "unknown");
  assert.equal(parsePasscodeStatus(null), "unknown");
  // Fresh guest: no passcode, onboarding not done -> onboarding, no pad.
  assert.equal(lockTapAction("unset", "0"), "onboarding");
  assert.equal(lockTapAction("unset", null), "onboarding");
  assert.equal(lockTapAction("unset", "1"), "home");
  assert.equal(lockTapAction("set", "1"), "pad");
  assert.equal(lockTapAction("set", "0"), "pad");
  assert.equal(lockTapAction("corrupt", "1"), "corrupt");
  assert.equal(lockTapAction("unknown", "0"), "unknown");
  const s = createPhoneShell();
  assert.equal(s.startOnboarding(), true);
  assert.equal(s.screen, "onboarding");
  assert.equal(s.openApp("messages"), false);
  assert.equal(s.goHome(), false);
  assert.equal(s.completeOnboarding(), true);
  assert.equal(s.screen, "home");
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

check("A2 clock/date/battery honest-absent", () => {
  assert.equal(formatPhoneClock(new Date(2026, 11, 21, 0, 5)), "12:05");
  assert.equal(formatPhoneClock(new Date(2026, 11, 21, 13, 5)), "1:05");
  assert.equal(formatPhoneDate(new Date(2026, 11, 21)), "Monday, December 21");
  assert.equal(batteryLabel(null), null);
  assert.equal(batteryLabel({}), null);
  assert.equal(batteryLabel({ battery: "87" }), "87%");
  assert.equal(batteryLabel({ battery: "50", "battery.state": "charging" }), "50% charging");
  assert.equal(batteryLabel({ battery: "999" }), null);
});

check("A2 dock + real icon ids", () => {
  assert.deepEqual([...PHONE_DOCK_APPS], ["messages", "phone", "browser", "settings"]);
  assert.equal(PHONE_APPS.find((a) => a.id === "phone").iconId, "calls");
  for (const a of PHONE_APPS) assert.ok(a.iconId, a.id);
});

check("A2 passcode: host verify only, lockout, unavailable honest", () => {
  let t = 1000;
  const entry = createPasscodeEntry(
    (code) => (code === "123456" ? { ok: true, retryAfter: 0 } : { ok: false, retryAfter: 5 }),
    () => t,
  );
  for (const d of "00000") assert.equal(entry.press(d).state, "entering");
  assert.equal(entry.press("0").state, "wrong");
  assert.equal(entry.press("1").state, "locked-out");
  t += 6000;
  for (const d of "12345") entry.press(d);
  assert.equal(entry.press("6").state, "unlocked");
  const none = createPasscodeEntry(null);
  assert.equal(none.available, false);
  assert.equal(none.press("1").state, "unavailable");
});

async function a4Checks() {
  const t = createTelephony(null);
  assert.equal(t.volteAudio, "unproven");
  for (const v of [() => t.answerCall(), () => t.hangupCall(), () => t.signalState(), () => t.listMessages()]) {
    await assert.rejects(v, (e) => e.code === "no-modem");
  }
  await assert.rejects(() => createTelephony({placeCall: async () => {}}).placeCall("abc"), (e) => e.code === "invalid-number");
  assert.ok(validNumber("+1 555-0100") && !validNumber("x"));
  const seen = [];
  const mm = createMmcliTelephony(async (argv) => {
    seen.push(argv);
    return JSON.stringify({ ok: true, signal: "72" });
  });
  assert.equal(mm.hasModem, true);
  await mm.sendText("5550100", "hi");
  await mm.signalState();
  assert.deepEqual(seen[0], ["telephony", "send", "--to", "5550100", "--body", "hi"]);
  const noModem = createMmcliTelephony(async () =>
    JSON.stringify({ ok: false, code: "no-modem", error: "none" }));
  await assert.rejects(() => noModem.placeCall("5550100"), (e) => e.code === "no-modem");
  assert.equal(createMmcliTelephony(null).hasModem, false);
  passed++;
  console.log("ok - A4 telephony verbs, mmcli backend, honest no-modem/VoLTE");
}

telephonyChecks().then(a4Checks).then(() => {
  console.log(passed + " phone-shell checks passed");
});
