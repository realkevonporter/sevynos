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

// The lock surface is the output's native mode (1920x1080 on the
// GF65); the mock leaves Sevyn.height unset, which would fall back to
// the 768px test surface and cap the notification stack at 1 row.
// Model the real surface so the stack's 4-item cap is exercised.
Sevyn.height = 1080;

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

  // --- Notification stack (notifications program, SCOPE.md) ---
  // The lock reads /data/.sevyn/notifications.json through
  // `sevyn files cat` (answered here via _execHandler) and re-reads
  // when `notifications.unread` changes (fired here via setStatus,
  // as the overlay would publish it).
  const notifTexts = () =>
    lastPresent()
      .ops.filter((o) => o.type === "text")
      .map((o) => o.text);
  let notifFile = null;
  Sevyn._execHandler = (cmd) => {
    if (cmd === "sevyn files cat /data/.sevyn/notifications.json") {
      return notifFile === null ? "1\nnot found" : "0\n" + notifFile;
    }
    return "0\n";
  };
  const mkItem = (id, kind, title, body, ts) => ({
    id,
    kind,
    appId: kind === "call" ? "calls" : kind === "download" ? "store" : "messages",
    title,
    body,
    ts,
    read: false,
    action:
      kind === "download"
        ? { type: "open-app", appId: "solitaire" }
        : { type: "open-room", roomId: "!room:sevynid.com" },
  });
  const setNotifFile = (items) => {
    notifFile = JSON.stringify({ v: 1, focus: false, items });
  };

  check("clock renders: date + large time, tap-to-unlock hint, home bar", () => {
    const texts = notifTexts();
    assert.ok(
      texts.some((t) =>
        /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), /.test(t),
      ),
      "date line present",
    );
    assert.ok(
      texts.some((t) => /^\d{1,2}:\d{2} [AP]M$/.test(t)),
      "large time present",
    );
    assert.ok(texts.includes("Tap to unlock"), "tap-to-unlock hint");
    const bars = lastPresent().ops.filter(
      (o) => o.type === "rect" && o.color === "#ffffff" && o.w === 134 && o.h === 5,
    );
    assert.equal(bars.length, 1, "one home bar");
  });

  check("stack hidden while the store file is missing", () => {
    notifFile = null;
    Sevyn.setStatus("notifications.unread", "0");
    assert.ok(!notifTexts().includes("Jordan"), "no stack without a file");
  });

  check("stack shows the 4 most recent items, newest first, call tagged", () => {
    setNotifFile([
      mkItem("e5", "message", "Jordan", "Newest message", 1733680005000),
      mkItem("c1", "call", "Shantell", "Incoming call", 1733680004000),
      mkItem(
        "d1",
        "download",
        "Sevyn Store",
        "Solitaire finished downloading",
        1733680003000,
      ),
      mkItem("e4", "message", "Jordan", "Fourth message", 1733680002000),
      mkItem("e3", "message", "Jordan", "Oldest message", 1733680001000),
    ]);
    Sevyn.setStatus("notifications.unread", "5");
    const texts = notifTexts();
    for (const t of [
      "Newest message",
      "Incoming call",
      "Solitaire finished downloading",
      "Fourth message",
    ]) {
      assert.ok(texts.includes(t), "stack shows: " + t);
    }
    assert.ok(!texts.includes("Oldest message"), "5th (oldest) item not shown");
    assert.ok(texts.includes("CALL"), "call item carries the CALL tag");
    assert.ok(texts.includes("Jordan"), "sender title shown");
  });

  check("stack re-reads when notifications.unread changes", () => {
    setNotifFile([
      mkItem("e6", "message", "Jordan", "Just arrived", 1733680006000),
      mkItem("e5", "message", "Jordan", "Newest message", 1733680005000),
      mkItem("c1", "call", "Shantell", "Incoming call", 1733680004000),
      mkItem(
        "d1",
        "download",
        "Sevyn Store",
        "Solitaire finished downloading",
        1733680003000,
      ),
      mkItem("e4", "message", "Jordan", "Fourth message", 1733680002000),
    ]);
    Sevyn.setStatus("notifications.unread", "6");
    const texts = notifTexts();
    assert.ok(texts.includes("Just arrived"), "new item appears after the key change");
    assert.ok(!texts.includes("Fourth message"), "still capped at 4");
  });

  check("stack rows are not pressable: tapping one opens/answers nothing", () => {
    const ops = lastPresent().ops;
    const t = ops.find((o) => o.type === "text" && o.text === "Just arrived");
    assert.ok(t, "stack text present");
    const cx = t.x + t.w / 2;
    const cy = t.y + t.h / 2;
    const hits = ops.filter(
      (o) =>
        o.type === "rect" &&
        o.nodeId != null &&
        o.nodeId >= 0 &&
        cx >= o.x &&
        cx < o.x + o.w &&
        cy >= o.y &&
        cy < o.y + o.h,
    );
    assert.equal(hits.length, 0, "no pressable contains the notification row");
    assert.equal(Sevyn._unlockCalls, 1, "no unlock from the stack");
  });

  check("lock screen never writes: no store writes, no status publishes", () => {
    setNotifFile([]);
    Sevyn.setStatus("notifications.unread", "0");
    assert.ok(!notifTexts().includes("Just arrived"), "stack clears on empty file");
    const execs = Sevyn._logs.filter((l) => l.startsWith("EXEC "));
    assert.ok(
      execs.every((l) => !/files (write|mkdir)/.test(l)),
      "only reads, no files write/mkdir: " + execs.join(" | "),
    );
    // The only setStatus calls are the test's own simulations above.
    assert.deepEqual(Sevyn._setStatusCalls, [
      ["notifications.unread", "0"],
      ["notifications.unread", "5"],
      ["notifications.unread", "6"],
      ["notifications.unread", "0"],
    ]);
  });

  console.log(`${passed} checks passed`);
  // The lock bundle holds a recurring 30 s clock timer (as the real
  // lock surface would — the host process lives forever), so the
  // Node event loop never drains on its own. Exit explicitly once
  // every check has passed; a thrown assertion above still fails
  // the run before this line is reached.
  process.exit(0);
})();
