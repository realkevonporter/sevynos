"use strict";
// Node test for the onboarding passcode step (P6, D5),
// carried into the OB-1 frame: the step itself is verbatim #443;
// only the frame around it changed (Hello's Get Started pill,
// step-ID flags, "You are Ready").
// Loads the built shell bundle (dist/shell.js) with the mock Sevyn
// host in a fresh vm context per flow — the gate is open
// (onboardingCompleted=0), so Onboarding mounts instead of the
// desktop — and drives the step the way the real host does: Hello
// -> Get Started -> Language -> Continue -> Region & Keyboard
// -> Continue -> passcode pad
// -> entry -> confirm -> Ready -> Get Started.
//
// The canned exec answers model the real verbs: `sevyn settings
// get/set` is stateful (the step + completed flags round-trip the
// way they do on disk), `sevyn lock set-passcode` records the call
// and answers like the backend (fresh set writes the record and
// prints "passcode set"; a second set without the current code is
// refused as already-set, the way sevyn.c refuses it).
//
// Run: node test/onboarding-passcode-test.js (from v2/shell, after
// the build produces dist/shell.js).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const bundleSrc = fs.readFileSync(path.join(__dirname, "..", "dist", "shell.js"), "utf8");
const mockSrc = fs.readFileSync(
  path.join(__dirname, "..", "..", "rn", "renderer", "test", "mock-sevyn.js"),
  "utf8",
);

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One fresh shell per flow: its own mock (its own presents, logs,
// handlers) and its own settings + passcode-record state, so the
// flows cannot leak into each other.
function makeCtx(initial) {
  const sandbox = {
    module: { exports: {} },
    console,
    queueMicrotask: global.queueMicrotask || ((fn) => Promise.resolve().then(fn)),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.createContext(sandbox);
  vm.runInContext(mockSrc, sandbox, { filename: "mock-sevyn.js" });
  const S = sandbox.module.exports;
  sandbox.Sevyn = S;
  // Model the GF65 surface (1920x1080), as the lock test does — the
  // mock's fallback surface is smaller than the real one.
  S.height = 1080;

  const settings = {
    onboardingStep: initial.step || "0",
    onboardingCompleted: initial.completed || "0",
  };
  let passcodeRecord = !!initial.passcodeSet;
  const setPasscodeCalls = [];
  const settingsWrites = [];
  S._execHandler = (cmd) => {
    if (cmd === "sevyn settings get onboardingStep")
      return "0\nonboardingStep=" + settings.onboardingStep + "\n";
    if (cmd === "sevyn settings get onboardingCompleted")
      return "0\nonboardingCompleted=" + settings.onboardingCompleted + "\n";
    if (cmd.startsWith("sevyn settings set onboardingStep ")) {
      settings.onboardingStep = cmd.slice("sevyn settings set onboardingStep ".length);
      settingsWrites.push(cmd);
      return "0\n";
    }
    if (cmd === "sevyn settings set onboardingCompleted 1") {
      settings.onboardingCompleted = "1";
      settingsWrites.push(cmd);
      return "0\n";
    }
    if (cmd === "sevyn onboarding skip") return "0\nskip=0\n";
    if (cmd === "sevyn settings get wallpaperStyle") return "0\nwallpaperStyle=default\n";
    if (cmd === "sevyn settings get wallpaperColor") return "0\nwallpaperColor=#090b11\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=violet\n";
    if (cmd === "sevyn settings get mode") return "0\nmode=dark\n";
    if (cmd.startsWith("sevyn lock set-passcode ")) {
      const parts = cmd.split(" ");
      const entry = parts[3];
      const confirm = parts[4];
      setPasscodeCalls.push({ entry, confirm });
      if (passcodeRecord)
        return (
          "1\nerror: a passcode is already set — pass the current code: " +
          "lock set-passcode <current> <6-digit code> <confirm>\n"
        );
      if (!/^\d{6}$/.test(entry) || !/^\d{6}$/.test(confirm))
        return "1\nerror: passcode must be exactly 6 digits\n";
      if (entry !== confirm) return "1\nerror: passcodes do not match\n";
      passcodeRecord = true;
      return "0\npasscode set\n";
    }
    return "0\n";
  };

  vm.runInContext(bundleSrc, sandbox, { filename: "shell.js" });

  const lastPresent = () => S._presents[S._presents.length - 1];
  const texts = () =>
    lastPresent()
      .ops.filter((o) => o.type === "text")
      .map((o) => o.text);
  // The pressable containing the centre of a text op: text ops
  // carry x/y/w/h; the smallest containing nodeId rect is the
  // pressable (plain Views carry nodeId -1). As lock-minimal-test.
  const pressableAtText = (label) => {
    const ops = lastPresent().ops;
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
    S._handlers.pointer({
      type: "button",
      x,
      y,
      button: 1,
      pressed: true,
      nodeId: rect.nodeId,
    });
    S._handlers.pointer({
      type: "button",
      x,
      y,
      button: 1,
      pressed: false,
      nodeId: rect.nodeId,
    });
  };
  const tapText = (label) => click(pressableAtText(label));
  const tapSwitch = () => {
    const r = lastPresent().ops.filter((o) => o.type === "rect").find((o) => o.w === 51 && o.h === 31 && o.nodeId >= 0);
    assert.ok(r, "agree switch present");
    click(r);
  };
  const tapDigit = (d) => tapText(d);
  const enterCode = (code) => {
    for (const d of code) tapDigit(d);
  };
  // Filled dots: 20px white rects (the pad's dot size/fill).
  const filledDots = () =>
    lastPresent().ops.filter(
      (o) => o.type === "rect" && o.color === "#ffffff" && o.w === 20 && o.h === 20,
    ).length;
  // The pad's digit buttons: 96px solid #1c2333 rects (the colour
  // the m-onboarding-check pad finder keys on).
  const padButtons = () =>
    lastPresent().ops.filter(
      (o) => o.type === "rect" && o.color === "#1c2333" && o.w === 96 && o.h === 96,
    );

  return {
    S,
    settings,
    setPasscodeCalls,
    settingsWrites,
    lastPresent,
    texts,
    tapText,
    tapSwitch,
    tapDigit,
    enterCode,
    filledDots,
    padButtons,
  };
}

// --- Flow 1: the full set path, including a mismatched confirm. ---
{
  const c = makeCtx({});
  check("hello mounts: wordmark, Hello, body, violet Get Started", () => {
    assert.ok(c.S._presents.length >= 1, "at least one present");
    assert.ok(c.texts().includes("SEVYNOS"), "hello wordmark");
    assert.ok(c.texts().includes("Hello"), "giant Hello");
    assert.ok(
      c.texts().includes("Welcome to SevynOS. Let's get you set up."),
      "hello body",
    );
    assert.ok(c.texts().includes("Get Started"), "get started button");
  });
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  check("get started + Continues write language, region, accessibility, then passcode, and show the pad", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep language"),
      "step language written",
    );
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep region"),
      "step region written",
    );
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
      "step passcode written",
    );
    assert.equal(c.settings.onboardingStep, "passcode", "step flag is passcode");
    assert.ok(c.texts().includes("Create a passcode"), "passcode title");
    assert.equal(c.padButtons().length, 11, "10 digit buttons + DEL, all #1c2333 96x96");
    assert.equal(c.filledDots(), 0, "no dots filled yet");
    assert.ok(c.texts().includes("Set up later"), "skip button present");
  });
  check("entry digits fill the dots, one per digit", () => {
    c.tapDigit("1");
    assert.equal(c.filledDots(), 1, "1 dot after 1");
    c.tapDigit("2");
    assert.equal(c.filledDots(), 2, "2 dots after 12");
    c.tapDigit("3");
    assert.equal(c.filledDots(), 3, "3 dots after 123");
  });
  c.enterCode("456");
  check("six entry digits move to the confirm phase", () => {
    assert.ok(c.texts().includes("Confirm your passcode"), "confirm title");
    assert.equal(c.filledDots(), 0, "dots clear for the confirm code");
    assert.equal(c.setPasscodeCalls.length, 0, "no set call before confirm");
  });
  c.enterCode("123455");
  check("mismatched confirm shows the error and restarts entry, with no set call", () => {
    assert.ok(c.texts().includes("Passcodes don't match. Try again."), "mismatch error");
    assert.ok(c.texts().includes("Create a passcode"), "back to the entry title");
    assert.equal(c.filledDots(), 0, "dots clear after mismatch");
    assert.equal(c.setPasscodeCalls.length, 0, "no set call on mismatch");
  });
  c.enterCode("123456");
  check("matching entry moves to confirm again", () => {
    assert.ok(c.texts().includes("Confirm your passcode"), "confirm title again");
  });
  c.enterCode("123456");
  c.tapText("Continue");
  c.tapText("Continue");
  check("matching confirm sets the passcode and shows Ready", () => {
    assert.equal(c.setPasscodeCalls.length, 1, "one set call");
    assert.deepEqual(
      c.setPasscodeCalls[0],
      { entry: "123456", confirm: "123456" },
      "the entered code is what was set",
    );
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep ready"),
      "step ready written",
    );
    assert.equal(c.settings.onboardingStep, "ready", "step flag is ready");
    assert.ok(c.texts().includes("You are Ready"), "ready title");
    assert.ok(c.texts().includes("Get Started"), "start button");
  });
  c.tapText("Get Started");
  check("start writes onboardingCompleted 1 and leaves setup", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingCompleted 1"),
      "completed written",
    );
    assert.equal(c.settings.onboardingCompleted, "1", "completed flag is 1");
    assert.ok(!c.texts().includes("You are Ready"), "setup screen gone");
  });
}

// --- Flow 2: skip — "Set up later" reaches Ready with no passcode. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  check("skip reaches Ready with no set call and step ready", () => {
    assert.ok(c.texts().includes("Create a passcode"), "passcode screen");
    c.tapText("Set up later");
    c.tapText("Continue");
    c.tapText("Continue");
    assert.equal(c.setPasscodeCalls.length, 0, "no set call on skip");
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep ready"),
      "step ready written",
    );
    assert.ok(c.texts().includes("You are Ready"), "ready title");
  });
}

// --- Flow 3: a passcode set out of band — the step is satisfied, not stuck. ---
{
  const c = makeCtx({ passcodeSet: true });
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  check("already-set: the set is refused and the step offers Continue", () => {
    c.enterCode("123456");
    assert.ok(c.texts().includes("Confirm your passcode"), "confirm phase");
    c.enterCode("123456");
    assert.equal(c.setPasscodeCalls.length, 1, "one set attempt");
    assert.ok(
      c
        .texts()
        .includes(
          "A passcode is already set on this device. You can change it later in Settings.",
        ),
      "already-set message",
    );
    assert.ok(c.texts().includes("Continue"), "continue button offered");
    assert.equal(c.padButtons().length, 0, "pad gone once the step is satisfied");
    c.tapText("Continue");
    c.tapText("Continue");
    c.tapText("Continue");
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep ready"),
      "step ready written",
    );
    assert.ok(c.texts().includes("You are Ready"), "ready title");
  });
}

// --- Flow 4: resume — a power-off mid-flow re-opens the furthest step. ---
// The stored values here are the LEGACY digits ("1"/"2"): the
// machine maps them to passcode/ready, so a device mid-flow when
// the step IDs landed does not restart setup.
{
  const c = makeCtx({ step: "1" });
  check("resume on the passcode screen: no Hello, pad live", () => {
    assert.ok(
      !c.texts().includes("Welcome to SevynOS. Let's get you set up."),
      "no Hello",
    );
    assert.ok(c.texts().includes("Create a passcode"), "passcode title");
    assert.equal(c.padButtons().length, 11, "pad live on resume");
  });
  const c2 = makeCtx({ step: "2" });
  check("resume on Ready: no Hello, no pad", () => {
    assert.ok(
      !c2.texts().includes("Welcome to SevynOS. Let's get you set up."),
      "no Hello",
    );
    assert.ok(c2.texts().includes("You are Ready"), "ready title");
    assert.equal(c2.padButtons().length, 0, "no pad on Ready");
  });
}

console.log(`${passed} checks passed`);
// The shell bundle holds recurring timers (the tray clock tick, as
// the real shell would — the host process lives forever), so the
// Node event loop never drains on its own. Exit explicitly once
// every check has passed; a thrown assertion above still fails the
// run before this line is reached.
process.exit(0);
