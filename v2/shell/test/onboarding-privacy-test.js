"use strict";
// Node test for the onboarding Privacy step (OB-10, SPEC §10).
// Loads the built shell bundle (dist/shell.js) with the mock Sevyn
// host in a fresh vm context per flow — the gate is open
// (onboardingCompleted=0), so Onboarding mounts instead of the
// desktop — and drives the machine the way the real host does:
// Hello -> passcode (skip) -> Privacy -> Ready, with the four
// opt-in switches, their persistence, and the Ready summary
// (which must NOT show the privacy choices, SPEC §11).
//
// The canned exec answers model the real verbs: `sevyn settings
// get/set` is stateful (the step flag + the four privacy keys
// round-trip the way they do on disk), `sevyn lock set-passcode`
// is refused as already-set only when a record exists (unused
// here — both flows skip the passcode), and `sevyn onboarding
// skip` answers like the backend.
//
// The switches are 51x31px tracks (SPEC visual spec): on is the
// green #34c759, off is #3a3f4a in dark mode. The whole row is the
// Pressable, so tapping a label flips its switch.
//
// Run: node test/onboarding-privacy-test.js (from v2/shell, after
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

const PRIVACY_KEYS = [
  "privacyCrashReports",
  "privacyUsageAnalytics",
  "privacyLocationServices",
  "privacyPersonalizedSuggestions",
];

// One fresh shell per flow: its own mock (its own presents, logs,
// handlers) and its own settings state, so the flows cannot leak
// into each other.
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
    privacyCrashReports: initial.privacyCrashReports || "0",
    privacyUsageAnalytics: initial.privacyUsageAnalytics || "0",
    privacyLocationServices: initial.privacyLocationServices || "0",
    privacyPersonalizedSuggestions: initial.privacyPersonalizedSuggestions || "0",
  };
  const settingsWrites = [];
  S._execHandler = (cmd) => {
    if (cmd.startsWith("sevyn settings get ")) {
      const key = cmd.slice("sevyn settings get ".length);
      return "0\n" + key + "=" + (settings[key] ?? "") + "\n";
    }
    if (cmd.startsWith("sevyn settings set ")) {
      const rest = cmd.slice("sevyn settings set ".length);
      const sp = rest.indexOf(" ");
      const key = rest.slice(0, sp);
      const value = rest.slice(sp + 1);
      settings[key] = value;
      settingsWrites.push(cmd);
      return "0\n";
    }
    if (cmd === "sevyn onboarding skip") return "0\nskip=0\n";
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
  const tapSwitch = () => click(rects().find((o) => o.w === 51 && o.h === 31 && o.nodeId >= 0));
  // The progress dots: 8px-tall rects (current 20px wide, others 8px).
  const dots = () => rects().filter((o) => o.h === 8);
  // The switch tracks: 51x31 rects — green when on, grey when off.
  const switchesOn = () =>
    rects().filter((o) => o.w === 51 && o.h === 31 && o.color === "#34c759");
  const switchesOff = () =>
    rects().filter((o) => o.w === 51 && o.h === 31 && o.color === "#3a3f4a");

  return {
    S,
    settings,
    settingsWrites,
    lastPresent,
    texts,
    rects,
    tapText,
    tapSwitch,
    dots,
    switchesOn,
    switchesOff,
    pressableAtText,
  };
}

// To the Privacy step: Hello -> Get Started -> passcode skip.
function toPrivacy(c) {
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  c.tapText("Set up later");
  c.tapText("Continue");
  assert.ok(c.texts().includes("Privacy"), "privacy title after passcode skip");
}

// --- Flow 1: all four switches off by default, nothing written. ---
{
  const c = makeCtx({});
  toPrivacy(c);
  check("privacy: title, sub, four labels + descriptions, 11 dots, Continue", () => {
    assert.ok(
      c
        .texts()
        .includes(
          "Everything here is off unless you turn it on. Nothing is shared without your say-so.",
        ),
      "privacy sub",
    );
    for (const label of [
      "Crash Reports",
      "Usage Analytics",
      "Location Services",
      "Personalized Suggestions",
    ]) {
      assert.ok(c.texts().includes(label), "label " + label);
    }
    assert.ok(
      c
        .texts()
        .includes("Share anonymous reports when SevynOS crashes, so bugs can be fixed."),
      "crash description",
    );
    assert.ok(
      c.texts().includes("Share anonymous statistics about how you use SevynOS."),
      "analytics description",
    );
    assert.ok(
      c.texts().includes("Let apps ask to use your location."),
      "location description",
    );
    assert.ok(
      c.texts().includes("Let SevynOS suggest apps and content based on what you do."),
      "suggestions description",
    );
    assert.equal(c.dots().length, 11, "11 dots with Privacy in the machine");
    assert.ok(c.texts().includes("Continue"), "footer Continue");
    assert.ok(c.texts().includes("Back"), "footer Back");
  });
  check("privacy: all four switches off, no privacy key written yet", () => {
    assert.equal(c.switchesOn().length, 0, "no switch on");
    assert.equal(c.switchesOff().length, 4, "four switches off");
    assert.ok(
      !c.settingsWrites.some((w) => w.startsWith("sevyn settings set privacy")),
      "no privacy-key write before any toggle",
    );
  });
}

// --- Flow 2: toggling persists immediately, per key. ---
{
  const c = makeCtx({});
  toPrivacy(c);
  c.tapText("Crash Reports");
  c.tapText("Usage Analytics");
  c.tapText("Location Services");
  c.tapText("Personalized Suggestions");
  check("privacy: toggling all four on writes each key = 1", () => {
    assert.equal(c.switchesOn().length, 4, "four switches on");
    assert.equal(c.switchesOff().length, 0, "none off");
    for (const key of PRIVACY_KEYS) {
      assert.ok(
        c.settingsWrites.includes("sevyn settings set " + key + " 1"),
        key + " written 1",
      );
      assert.equal(c.settings[key], "1", key + " is 1");
    }
  });
  c.tapText("Crash Reports");
  check("privacy: toggling one back off writes only that key = 0", () => {
    assert.equal(c.switchesOn().length, 3, "three switches on");
    assert.equal(c.switchesOff().length, 1, "one switch off");
    assert.ok(
      c.settingsWrites.includes("sevyn settings set privacyCrashReports 0"),
      "crash written 0",
    );
    assert.equal(c.settings.privacyCrashReports, "0", "crash is 0");
    assert.equal(c.settings.privacyUsageAnalytics, "1", "analytics still 1");
  });
  c.tapText("Continue");
  check("privacy: Continue advances to Ready and writes onboardingStep ready", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep ready"),
      "ready written",
    );
    assert.ok(c.texts().includes("You are Ready"), "ready title");
  });
  check("ready: no privacy row — the six summary rows only", () => {
    for (const label of [
      "Language",
      "Region and Keyboard",
      "Wi-Fi",
      "Sevyn ID",
      "Passcode",
      "Appearance",
    ]) {
      assert.ok(c.texts().includes(label), "row label " + label);
    }
    for (const label of [
      "Crash Reports",
      "Usage Analytics",
      "Location Services",
      "Personalized Suggestions",
    ]) {
      assert.ok(!c.texts().includes(label), "no privacy row " + label);
    }
  });
  check("back on Ready returns to Privacy with the toggles as left", () => {
    c.tapText("Back");
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep privacy"),
      "privacy written",
    );
    assert.ok(c.texts().includes("Privacy"), "privacy again");
    assert.equal(c.switchesOn().length, 3, "three switches still on");
    assert.equal(c.switchesOff().length, 1, "crash still off");
  });
}

// --- Flow 3: stored "1" values render on at first paint. ---
{
  const c = makeCtx({
    step: "privacy",
    privacyUsageAnalytics: "1",
    privacyPersonalizedSuggestions: "1",
  });
  check("resume on step ID 'privacy' opens Privacy with stored toggles", () => {
    assert.ok(c.texts().includes("Privacy"), "privacy title");
    assert.equal(c.switchesOn().length, 2, "two switches on from settings");
    assert.equal(c.switchesOff().length, 2, "two switches off from settings");
    assert.equal(c.dots().length, 11, "11 dots on resume");
  });
  c.tapText("Continue");
  check("privacy: Continue from a resumed step reaches Ready", () => {
    assert.ok(c.texts().includes("You are Ready"), "ready title");
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep ready"),
      "ready written",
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
