"use strict";
// Node test for the built full lock bundle (dist/lock.js).
// Loads the bundle with the mock Sevyn host and drives it the way
// the real host does: mount -> clock view (date, large time,
// notifications, "Tap, press Space, or type your passcode") -> Space to reveal the pad -> tap
// digits -> dots fill -> six digits -> verifyPasscode -> ok ->
// unlock; wrong code -> dots clear, dots shake, the pad is disabled
// for the retryAfter with the escalating delay shown (no second
// verify while disabled); delete removes the last digit; "Forgot
// passcode?" opens the recovery view. The mock's default verify is
// "123456" correct, any other code wrong with a 1 s delay (the real
// host's first-wrong delay, D-L3).
//
// Run: node test/lock-test.js (from v2/shell, after the build
// produces dist/lock.js).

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
// Filled dots: 20px white rects (Lock's dot size/fill).
const filledDots = (ops) =>
  ops.filter(
    (o) => o.type === "rect" && o.color === "#ffffff" && o.w === 20 && o.h === 20,
  ).length;
// Pad buttons: 96px #1c2333 rects (Lock's pad button size/colour).
const padButtons = (ops) =>
  ops.filter(
    (o) => o.type === "rect" && o.color === "#1c2333" && o.w === 96 && o.h === 96,
  );
const textsOf = (ops) => ops.filter((o) => o.type === "text").map((o) => o.text);

// The lock surface is the output's native mode (1920x1080 on the
// GF65); the mock leaves Sevyn.height unset, which would fall back to
// the 768px test surface and cap the notification stack at 1 row.
// Model the real surface so the stack's 4-item cap is exercised.
Sevyn.height = 1080;
Sevyn.width = 1920;

vm.runInThisContext(bundle, { filename: "lock.js" });

check("lock mounts on the clock view: date, 96px time, hint, home bar, no pad", () => {
  assert.ok(Sevyn._presents.length >= 1, "at least one present");
  const ops = lastPresent().ops;
  const texts = textsOf(ops);
  assert.ok(
    texts.some((t) =>
      /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), /.test(t),
    ),
    "date line present",
  );
  const time = ops.find((o) => o.type === "text" && /^\d{1,2}:\d{2} [AP]M$/.test(o.text));
  assert.ok(time, "large time present");
  assert.equal(time.fontSize, 96, "clock is the lockClock token (96px at 1080p)");
  assert.ok(texts.includes("Tap, press Space, or type your passcode"), "reveal hint");
  const bars = ops.filter(
    (o) => o.type === "rect" && o.color === "#ffffff" && o.w === 134 && o.h === 5,
  );
  assert.equal(bars.length, 1, "one home bar");
  assert.equal(padButtons(ops).length, 0, "no pad before reveal");
  assert.ok(!texts.includes("Enter passcode"), "no pad label before reveal");
  // The wallpaper paints behind the clock (default style, dark
  // base) under the legibility scrim — never a plain dark box.
  const bg = ops.find(
    (o) =>
      o.type === "rect" &&
      o.x === 0 &&
      o.y === 0 &&
      o.w === 1920 &&
      o.h === 1080 &&
      o.color === "#06080F",
  );
  assert.ok(bg, "wallpaper base paints full-screen");
  const scrim = ops.find(
    (o) =>
      o.type === "rect" && o.w === 1920 && o.h === 1080 && o.color === "rgba(0,0,0,0.35)",
  );
  assert.ok(scrim, "legibility scrim over the wallpaper");
});

// --- Notification stack (notifications program, SCOPE.md) ---
// The lock reads /data/.sevyn/notifications.json through
// `sevyn files cat` (answered here via _execHandler) and re-reads
// when `notifications.unread` changes (fired here via setStatus,
// as the overlay would publish it). The stack lives on the clock
// view, so these checks run before the reveal.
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

check("stack hidden while the store file is missing", () => {
  notifFile = null;
  Sevyn.setStatus("notifications.unread", "0");
  assert.ok(!textsOf(lastPresent().ops).includes("Jordan"), "no stack without a file");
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
  const texts = textsOf(lastPresent().ops);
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
  const texts = textsOf(lastPresent().ops);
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
  // The only pressable covering the row is the full-screen
  // tap-to-reveal pressable (the whole clock view reveals the pad);
  // no row-sized pressable of its own exists.
  assert.equal(hits.length, 1, "only the reveal pressable contains the row");
  assert.equal(hits[0].w, 1920, "that pressable is the full-screen reveal");
  assert.equal(Sevyn._unlockCalls, 0, "no unlock from the stack");
});

check("space-to-reveal: Space shows the pad, other keys/chords do not", () => {
  const ops = lastPresent().ops;
  const reveal = ops
    .filter((o) => o.type === "rect" && o.nodeId != null && o.nodeId >= 0)
    .sort((a, b) => b.w * b.h - a.w * b.h)[0];
  assert.ok(reveal && reveal.w === 1920 && reveal.h === 1080, "click reveal is full-screen");
  // A non-Space key and a Cmd+Space chord leave the pad hidden.
  Sevyn._handlers.key({ key: 30, pressed: true });
  Sevyn._handlers.key({ key: 57, pressed: true, super: true });
  assert.equal(padButtons(lastPresent().ops).length, 0, "no pad before plain Space");
  Sevyn._handlers.key({ key: 57, pressed: true });
  const after = lastPresent().ops;
  assert.ok(textsOf(after).includes("Enter passcode"), "pad label after reveal");
  assert.equal(padButtons(after).length, 11, "10 digit buttons + DEL");
  assert.equal(filledDots(after), 0, "no dots filled yet");
  assert.ok(textsOf(after).includes("Forgot passcode?"), "recovery link on the pad");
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

check("wrong code clears the dots and shows the delay, without unlocking", () => {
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
  assert.ok(
    textsOf(lastPresent().ops).includes("Try again in 1 second"),
    "escalating delay shown (D-L3)",
  );
});

// The lockout check is async (it waits out the 1 s delay); the final
// correct-code check must run AFTER it — a sync check() after
// checkAsync() would race it — so both live in one async flow.
(async () => {
  await checkAsync("pad disabled during retryAfter: no second verify", async () => {
    const before = Sevyn._verifyCalls.length;
    tapDigit("1");
    assert.equal(filledDots(lastPresent().ops), 0, "tap ignored while locked out");
    Sevyn._handlers.key({ key: 2, pressed: true }); // keyboard "1"
    assert.equal(filledDots(lastPresent().ops), 0, "keyboard ignored while locked out");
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

  check("forgot-passcode opens the recovery view, back returns to the pad", () => {
    click(pressableAtText(lastPresent().ops, "Forgot passcode?"));
    const ops = lastPresent().ops;
    const texts = textsOf(ops);
    assert.ok(texts.includes("Forgot passcode?"), "recovery title");
    assert.ok(
      texts.some((t) => t.includes("sevyn.recovery=1")),
      "recovery view names the way back",
    );
    assert.equal(padButtons(ops).length, 0, "no pad on the recovery view");
    click(pressableAtText(ops, "Back to passcode"));
    const back = lastPresent().ops;
    assert.ok(textsOf(back).includes("Enter passcode"), "back returns to the pad");
    assert.equal(padButtons(back).length, 11, "pad restored");
  });

  check("dots geometry: the filled dot lands exactly in the genesis-check band", () => {
    tapDigit("1");
    const ops = lastPresent().ops;
    const buttons = padButtons(ops);
    const padTop = Math.min(...buttons.map((b) => b.y));
    // genesis-check §1k reads white pixels in [padBox.top-68, padBox.top-48).
    const dots = ops.filter(
      (o) => o.type === "rect" && o.color === "#ffffff" && o.w === 20 && o.h === 20,
    );
    assert.equal(dots.length, 1, "one filled dot");
    // (A 0.01 px epsilon: the layout math is exact in whole pixels
    // but the mock's floats round at the 14th decimal.)
    assert.ok(
      dots[0].y + 0.01 >= padTop - 68 && dots[0].y + dots[0].h - 0.01 <= padTop - 48,
      "dot inside the check band (dot y " +
        dots[0].y +
        ", band " +
        (padTop - 68) +
        ".." +
        (padTop - 48) +
        ")",
    );
    const label = ops.find((o) => o.type === "text" && o.text === "Enter passcode");
    assert.ok(label, "label present");
    assert.ok(
      label.y + label.h <= padTop - 68,
      "label stays above the band (label bottom " +
        (label.y + label.h) +
        ", band top " +
        (padTop - 68) +
        ")",
    );
  });

  // --- Keyboard entry (Kevon, 2026-12-17) ---
  // Digits are "1" here (the geometry check tapped it).
  const key = (k, extra) => Sevyn._handlers.key({ key: k, pressed: true, ...extra });

  check("keyboard digits (top row + numpad), Backspace/Delete, Enter partial", () => {
    assert.equal(filledDots(lastPresent().ops), 1, "starts at 1 digit");
    key(3); // top-row "2"
    assert.equal(filledDots(lastPresent().ops), 2, "top-row digit counts");
    key(75); // numpad "4"
    assert.equal(filledDots(lastPresent().ops), 3, "numpad digit counts");
    key(14); // Backspace
    assert.equal(filledDots(lastPresent().ops), 2, "Backspace removes last digit");
    key(111); // Delete
    assert.equal(filledDots(lastPresent().ops), 1, "Delete removes last digit");
    const before = Sevyn._verifyCalls.length;
    key(28); // Enter on a partial code
    key(96); // numpad Enter likewise
    assert.equal(filledDots(lastPresent().ops), 1, "Enter keeps the partial code");
    assert.equal(Sevyn._verifyCalls.length, before, "Enter never verifies partial");
    key(5, { ctrl: true }); // Ctrl+4 chord
    key(5, { super: true });
    Sevyn._handlers.key({ key: 5, pressed: false }); // key release
    assert.equal(filledDots(lastPresent().ops), 1, "chords/releases ignored");
    key(1); // Escape clears
    assert.equal(filledDots(lastPresent().ops), 0, "Escape clears entered digits");
  });

  check("correct code typed on the keyboard verifies and unlocks", () => {
    const before = Sevyn._verifyCalls.length;
    for (const k of [2, 3, 4, 5, 6, 7]) key(k); // 1 2 3 4 5 6
    assert.equal(Sevyn._verifyCalls.length, before + 1, "verify called once");
    assert.equal(
      Sevyn._verifyCalls[Sevyn._verifyCalls.length - 1],
      "123456",
      "the typed code is what was verified",
    );
    assert.equal(Sevyn._unlockCalls, 2, "keyboard unlock called");
  });

  check("recovery view: digits ignored, Escape returns to the pad", () => {
    click(pressableAtText(lastPresent().ops, "Forgot passcode?"));
    assert.equal(padButtons(lastPresent().ops).length, 0, "recovery view open");
    key(2); // digit in recovery
    assert.equal(padButtons(lastPresent().ops).length, 0, "digit ignored in recovery");
    assert.ok(
      textsOf(lastPresent().ops).some((t) => t.includes("sevyn.recovery=1")),
      "still on the recovery view",
    );
    key(1); // Escape
    const back = lastPresent().ops;
    assert.ok(textsOf(back).includes("Enter passcode"), "Escape returns to the pad");
    assert.equal(filledDots(back), 0, "no digit leaked into the pad");
  });

  check("typing a digit on the clock view reveals the pad and counts it", () => {
    // A fresh lock session in its own VM context (the main session's
    // pad is already shown and never re-hides).
    const mockSrc = fs.readFileSync(
      path.join(__dirname, "..", "..", "rn", "renderer", "test", "mock-sevyn.js"),
      "utf8",
    );
    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      module: { exports: {} },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(mockSrc, sandbox, { filename: "mock-sevyn.js" });
    const Fresh = sandbox.module.exports;
    Fresh.height = 1080;
    Fresh.width = 1920;
    sandbox.Sevyn = Fresh;
    vm.runInContext(bundle, sandbox, { filename: "lock.js" });
    const freshOps = () => Fresh._presents[Fresh._presents.length - 1].ops;
    assert.equal(padButtons(freshOps()).length, 0, "fresh session starts hidden");
    Fresh._handlers.key({ key: 2, pressed: true }); // "1"
    assert.equal(padButtons(freshOps()).length, 11, "digit reveals the pad");
    assert.equal(filledDots(freshOps()), 1, "and counts as the first digit");
    Fresh._handlers.key({ key: 14, pressed: true }); // Backspace
    assert.equal(filledDots(freshOps()), 0, "Backspace works in the fresh session");
  });

  check("lock screen never writes: no store writes, no status publishes", () => {
    setNotifFile([]);
    Sevyn.setStatus("notifications.unread", "0");
    assert.ok(
      !textsOf(lastPresent().ops).includes("Just arrived"),
      "stack clears on empty file",
    );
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
