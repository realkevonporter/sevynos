"use strict";
// Node test for the onboarding Accessibility step (OB-4).
// Same harness shape as onboarding-frame-test.js: the built shell
// bundle (dist/shell.js) with the mock Sevyn host in a fresh vm
// context per flow — the gate is open (onboardingCompleted=0), so
// Onboarding mounts instead of the desktop — and drives the
// machine the way the real host does: Hello -> Accessibility ->
// passcode -> Ready, with the six switches toggled, persisted,
// resumed, and kept out of the Ready summary.
//
// The canned exec answers model the real verbs: `sevyn settings
// get/set` is stateful (the six accessibility keys round-trip the
// way they do on disk), `sevyn lock set-passcode` records the call
// and answers like the backend.
//
// Run: node test/onboarding-accessibility-test.js (from v2/shell,
// after the build produces dist/shell.js).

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

// The six toggles, in the mockup's order (OnboardingAccessibility.tsx
// A11Y_ITEMS): key, label, description, settings key.
const ITEMS = [
  [
    "screenReader",
    "Screen Reader",
    "Reads the screen aloud and describes what’s focused.",
    "accessibilityScreenReader",
  ],
  [
    "magnifier",
    "Magnifier",
    "Zoom into any part of the screen.",
    "accessibilityMagnifier",
  ],
  [
    "highContrast",
    "High Contrast",
    "Stronger contrast between text and background.",
    "accessibilityHighContrast",
  ],
  [
    "stickyKeys",
    "Sticky Keys",
    "Press modifier keys one at a time instead of holding them.",
    "accessibilityStickyKeys",
  ],
  [
    "slowKeys",
    "Slow Keys",
    "Keys must be held briefly before they register.",
    "accessibilitySlowKeys",
  ],
  [
    "bounceKeys",
    "Bounce Keys",
    "Ignores accidental repeated presses of the same key.",
    "accessibilityBounceKeys",
  ],
];
const SWITCH_OFF = "rgba(128,140,165,0.4)";
const SWITCH_ON = "#34c759";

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
    language: initial.language || "en",
    region: initial.region || "US",
    mode: initial.mode || "dark",
    accent: initial.accent || "violet",
    accessibilityScreenReader: initial.a11y?.screenReader || "0",
    accessibilityMagnifier: initial.a11y?.magnifier || "0",
    accessibilityHighContrast: initial.a11y?.highContrast || "0",
    accessibilityStickyKeys: initial.a11y?.stickyKeys || "0",
    accessibilitySlowKeys: initial.a11y?.slowKeys || "0",
    accessibilityBounceKeys: initial.a11y?.bounceKeys || "0",
  };
  let passcodeRecord = !!initial.passcodeSet;
  const setPasscodeCalls = [];
  const settingsWrites = [];
  S._execHandler = (cmd) => {
    if (cmd === "sevyn settings get onboardingStep")
      return "0\nonboardingStep=" + settings.onboardingStep + "\n";
    if (cmd === "sevyn settings get onboardingCompleted")
      return "0\nonboardingCompleted=" + settings.onboardingCompleted + "\n";
    if (cmd === "sevyn settings get language")
      return "0\nlanguage=" + settings.language + "\n";
    if (cmd === "sevyn settings get region") return "0\nregion=" + settings.region + "\n";
    if (cmd === "sevyn settings get mode") return "0\nmode=" + settings.mode + "\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=" + settings.accent + "\n";
    for (const [, , , key] of ITEMS) {
      if (cmd === "sevyn settings get " + key)
        return "0\n" + key + "=" + settings[key] + "\n";
      if (cmd.startsWith("sevyn settings set " + key + " ")) {
        settings[key] = cmd.slice(("sevyn settings set " + key + " ").length);
        settingsWrites.push(cmd);
        return "0\n";
      }
    }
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
  const rects = () => lastPresent().ops.filter((o) => o.type === "rect");
  // The pressable containing the centre of a text op: text ops
  // carry x/y/w/h; the smallest containing nodeId rect is the
  // pressable (plain Views carry nodeId -1). As lock-minimal-test.
  // The accessibility rows are whole-row Pressables, so tapping a
  // row's label toggles its switch.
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
    const r = rects().find((o) => o.w === 51 && o.h === 31 && o.nodeId >= 0);
    assert.ok(r, "agree switch present");
    click(r);
  };
  const tapDigit = (d) => tapText(d);
  const enterCode = (code) => {
    for (const d of code) tapDigit(d);
  };
  // The pad's digit buttons: 96px solid #1c2333 rects (the colour
  // the m-onboarding-check pad finder keys on).
  const padButtons = () =>
    lastPresent().ops.filter(
      (o) => o.type === "rect" && o.color === "#1c2333" && o.w === 96 && o.h === 96,
    );
  // The progress dots: 8px-tall rects (current 20px wide, others 8px).
  const dots = () => rects().filter((o) => o.h === 8);
  // The six switch tracks: 51x31 rects, in row order (top to
  // bottom), off rgba(128,140,165,.4), on #34c759.
  const switches = () => rects().filter((o) => o.w === 51 && o.h === 31);

  return {
    S,
    settings,
    setPasscodeCalls,
    settingsWrites,
    lastPresent,
    texts,
    rects,
    tapText,
    tapSwitch,
    tapDigit,
    enterCode,
    padButtons,
    dots,
    switches,
    pressableAtText,
  };
}

// --- Flow 1: the step renders — title, sub, six rows, all off. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  check("accessibility: title + sub, all six rows with mockup copy", () => {
    assert.ok(c.texts().includes("Accessibility"), "title");
    assert.ok(
      c
        .texts()
        .includes(
          "Turn on anything that helps. You can change all of this later in Settings.",
        ),
      "sub",
    );
    for (const [, label, desc] of ITEMS) {
      assert.ok(c.texts().includes(label), "row label " + label);
      assert.ok(c.texts().includes(desc), "row desc " + label);
    }
  });
  check("accessibility: six 51x31 switches, all off by default", () => {
    assert.equal(c.switches().length, 6, "six switch tracks");
    for (const sw of c.switches()) assert.equal(sw.color, SWITCH_OFF, "switch off");
  });
  check("accessibility: footer Continue, 11 dots, current is step 4", () => {
    assert.ok(c.texts().includes("Continue"), "Continue in the footer");
    assert.ok(c.texts().includes("Back"), "Back in the footer");
    assert.equal(c.dots().length, 11, "11 dots with the new step");
    const cur = c.dots().filter((d) => d.w === 20);
    assert.equal(cur.length, 1, "one current dot");
    assert.equal(c.dots().indexOf(cur[0]), 3, "current dot is the fourth");
  });
}

// --- Flow 2: toggling writes the settings key at once. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Screen Reader");
  check(
    "toggle on: Screen Reader writes accessibilityScreenReader 1 + turns green",
    () => {
      assert.ok(
        c.settingsWrites.includes("sevyn settings set accessibilityScreenReader 1"),
        "write recorded",
      );
      assert.equal(c.settings.accessibilityScreenReader, "1", "stored value is 1");
      assert.equal(c.switches()[0].color, SWITCH_ON, "first switch green");
      assert.equal(
        c.switches().filter((s) => s.color === SWITCH_ON).length,
        1,
        "only one on",
      );
    },
  );
  c.tapText("Screen Reader");
  check("toggle off: same row writes 0 + returns to the off tint", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set accessibilityScreenReader 0"),
      "write recorded",
    );
    assert.equal(c.settings.accessibilityScreenReader, "0", "stored value is 0");
    assert.equal(c.switches()[0].color, SWITCH_OFF, "first switch off again");
  });
  for (const [, label] of ITEMS) c.tapText(label);
  check("toggle all six on: six 1-writes, six green switches", () => {
    for (const [, , , key] of ITEMS) {
      assert.ok(
        c.settingsWrites.includes("sevyn settings set " + key + " 1"),
        key + " on",
      );
      assert.equal(c.settings[key], "1", key + " stored 1");
    }
    assert.equal(
      c.switches().filter((s) => s.color === SWITCH_ON).length,
      6,
      "all six on",
    );
  });
}

// --- Flow 3: Continue -> passcode; Back keeps the toggles. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Magnifier");
  c.tapText("Sticky Keys");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  check("continue: accessibility advances to the passcode pad", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
      "passcode written",
    );
    assert.ok(c.texts().includes("Create a passcode"), "passcode title");
    assert.equal(c.padButtons().length, 11, "pad live");
  });
  c.tapText("Back");
  c.tapText("Back");
  c.tapText("Back");
  c.tapText("Back");
  check("back: accessibility again, toggles kept (state, not just settings)", () => {
    assert.ok(c.texts().includes("Accessibility"), "accessibility title");
    assert.equal(c.switches()[1].color, SWITCH_ON, "Magnifier still on");
    assert.equal(c.switches()[3].color, SWITCH_ON, "Sticky Keys still on");
    assert.equal(
      c.switches().filter((s) => s.color === SWITCH_ON).length,
      2,
      "only two on",
    );
  });
}

// --- Flow 4: resume on the step ID re-opens it with stored values. ---
{
  const c = makeCtx({
    step: "accessibility",
    a11y: { screenReader: "1", highContrast: "1" },
  });
  check("resume on 'accessibility' opens the step with stored toggles on", () => {
    assert.ok(c.texts().includes("Accessibility"), "accessibility title");
    assert.equal(c.switches()[0].color, SWITCH_ON, "Screen Reader on from settings");
    assert.equal(c.switches()[2].color, SWITCH_ON, "High Contrast on from settings");
    assert.equal(
      c.switches().filter((s) => s.color === SWITCH_ON).length,
      2,
      "only two on",
    );
  });
}

// --- Flow 5: the full flow — Ready shows no Accessibility row. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Screen Reader");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  c.enterCode("123456");
  c.enterCode("123456");
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready: no Accessibility row (SPEC.md §11 — not in the summary)", () => {
    assert.ok(c.texts().includes("You are Ready"), "ready title");
    assert.ok(!c.texts().includes("Accessibility"), "no Accessibility label on Ready");
    assert.ok(!c.texts().includes("Screen Reader"), "no toggle label on Ready");
    assert.ok(c.texts().includes("Passcode"), "Passcode row still there");
    assert.ok(
      c.texts().some((t) => t === "Set"),
      "passcode Set",
    );
  });
}

console.log(`${passed} checks passed`);
// The shell bundle holds recurring timers (the tray clock tick, as
// the real shell would — the host process lives forever), so the
// Node event loop never drains on its own. Exit explicitly once
// every check has passed; a thrown assertion above still fails the
// run before this line is reached.
process.exit(0);
