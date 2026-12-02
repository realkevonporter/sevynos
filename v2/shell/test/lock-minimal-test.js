"use strict";
// Node test for the built minimal lock bundle (dist/lock.js).
// Loads the bundle with the mock Sevyn host and drives the pad the
// way the real host does: mount -> present, tap digits -> dots fill,
// six digits -> verifyPasscode -> ok -> unlock; wrong code -> dots
// clear and the pad is disabled for the retryAfter (no second verify
// while disabled); delete removes the last digit. The mock's default
// verify is "123456" correct, any other code wrong with a 1 s delay
// (the real host's first-wrong delay, D-L3).
//
// Run: node test/lock-minimal-test.js (from v2/shell, after the
// build produces dist/lock.js).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

global.Sevyn = require("../../rn/renderer/test/mock-sevyn");
global.queueMicrotask = global.queueMicrotask || ((fn) => Promise.resolve().then(fn));

const bundle = fs.readFileSync(path.join(__dirname, "..", "dist", "lock.js"), "utf8");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const lastPresent = () => Sevyn._presents[Sevyn._presents.length - 1];
// The pressable containing the centre of a text op: text ops carry
// x/y/w/h; the smallest containing nodeId rect is the pressable
// (plain Views carry nodeId -1).
const pressableAtText = (ops, label) => {
  const t = ops.find((o) => o.type === "text" && o.text === label);
  assert.ok(t, "text " + label + " present");
  const cx = t.x + t.w / 2;
  const cy = t.y + t.h / 2;
  const hit = ops
    .filter(
      (o) =>
        o.type === "rect" &&
        o.nodeId != null &&
        o.nodeId >= 0 &&
        cx >= o.x &&
        cx < o.x + o.w &&
        cy >= o.y &&
        cy < o.y + o.h,
    )
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
  assert.ok(hit, "pressable for " + label + " found");
  return hit;
};
const click = (rect) => {
  const x = rect.x + 2;
  const y = rect.y + 2;
  Sevyn._handlers.pointer({
    type: "button",
    x,
    y,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
  Sevyn._handlers.pointer({
    type: "button",
    x,
    y,
    button: 1,
    pressed: false,
    nodeId: rect.nodeId,
  });
};
const tapDigit = (d) => click(pressableAtText(lastPresent().ops, d));
const enterCode = (code) => {
  for (const d of code) tapDigit(d);
};
// Filled dots: 20px white rects (LockMinimal's dot size/fill).
const filledDots = (ops) =>
  ops.filter(
    (o) => o.type === "rect" && o.color === "#ffffff" && o.w === 20 && o.h === 20,
  ).length;

vm.runInThisContext(bundle, { filename: "lock.js" });

check("lock mounts: label, 11 pad pressables (0-9 + DEL), 0 dots", () => {
  assert.ok(Sevyn._presents.length >= 1, "at least one present");
  const ops = lastPresent().ops;
  const texts = ops.filter((o) => o.type === "text").map((o) => o.text);
  assert.ok(texts.includes("Enter passcode"), "label");
  const pads = ops.filter(
    (o) =>
      o.type === "rect" && o.nodeId != null && o.nodeId >= 0 && o.w === 96 && o.h === 96,
  );
  assert.equal(pads.length, 11, "10 digit buttons + DEL");
  assert.equal(filledDots(ops), 0, "no dots filled yet");
});

check("tapping digits fills the dots, one per digit", () => {
  tapDigit("1");
  assert.equal(filledDots(lastPresent().ops), 1, "1 dot after 1");
  tapDigit("2");
  assert.equal(filledDots(lastPresent().ops), 2, "2 dots after 12");
});

check("DEL removes the last digit", () => {
  click(pressableAtText(lastPresent().ops, "DEL"));
  assert.equal(filledDots(lastPresent().ops), 1, "1 dot after DEL");
});

check("wrong code clears the dots without unlocking", () => {
  const before = Sevyn._verifyCalls.length;
  enterCode("00000"); // digits are "1" + "00000" = 100000, wrong
  assert.equal(Sevyn._verifyCalls.length, before + 1, "verify called once");
  assert.equal(
    Sevyn._verifyCalls[Sevyn._verifyCalls.length - 1],
    "100000",
    "the entered code is what was verified",
  );
  assert.equal(Sevyn._unlockCalls, 0, "no unlock on a wrong code");
  assert.equal(filledDots(lastPresent().ops), 0, "dots cleared");
});

// The lockout check is async (it waits out the 1 s delay); the final
// correct-code check must run AFTER it — a sync check() after
// checkAsync() would race it — so both live in one async flow.
(async () => {
  await checkAsync("pad disabled during retryAfter: no second verify", async () => {
    const before = Sevyn._verifyCalls.length;
    tapDigit("1");
    assert.equal(filledDots(lastPresent().ops), 0, "tap ignored while locked out");
    assert.equal(Sevyn._verifyCalls.length, before, "no verify while locked out");
    await sleep(1100);
    tapDigit("1");
    assert.equal(filledDots(lastPresent().ops), 1, "pad live again after 1 s");
  });

  check("correct code verifies and unlocks", () => {
    const before = Sevyn._verifyCalls.length;
    enterCode("23456"); // digits are "1" + "23456" = 123456
    assert.equal(Sevyn._verifyCalls.length, before + 1, "verify called once");
    assert.equal(
      Sevyn._verifyCalls[Sevyn._verifyCalls.length - 1],
      "123456",
      "the entered code is what was verified",
    );
    assert.equal(Sevyn._unlockCalls, 1, "unlock called once");
  });

  console.log(`${passed} checks passed`);
})();
