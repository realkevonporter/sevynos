"use strict";
// Node test for the onboarding Terms step (OB-6, SPEC §6).
// Loads the built shell bundle (dist/shell.js) with the mock Sevyn
// host in a fresh vm context per flow — the gate is open
// (onboardingCompleted=0), so Onboarding mounts instead of the
// desktop — and drives the step the way the real host does:
// Hello -> Get Started -> Terms (agree switch gates Continue) ->
// Continue -> passcode pad.
//
// The canned exec answers model the real verbs: `sevyn settings
// get/set` is stateful (the step + termsAccepted flags round-trip
// the way they do on disk), `sevyn lock set-passcode` records the
// call and answers like the backend (fresh set writes the record
// and prints "passcode set"; a second set without the current code
// is refused as already-set, the way sevyn.c refuses it).
//
// Run: node test/onboarding-terms-test.js (from v2/shell, after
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
    termsAccepted: initial.termsAccepted || "0",
    mode: initial.mode || "dark",
    accent: initial.accent || "violet",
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
    if (cmd === "sevyn settings get termsAccepted")
      return "0\ntermsAccepted=" + settings.termsAccepted + "\n";
    if (cmd === "sevyn settings get mode") return "0\nmode=" + settings.mode + "\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=" + settings.accent + "\n";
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
    if (
      cmd === "sevyn settings set termsAccepted 1" ||
      cmd === "sevyn settings set termsAccepted 0"
    ) {
      settings.termsAccepted = cmd.slice("sevyn settings set termsAccepted ".length);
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
  // Wrapped lines re-joined: a body phrase split across two visual
  // lines still reads as one string.
  const allText = () => texts().join(" ").replace(/\s+/g, " ");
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
  const click = (rect, dx = 2, dy = 2) => {
    const x = rect.x + dx;
    const y = rect.y + dy;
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
  // The agree switch: the only 51x31 pressable on the step (the
  // mock lays the knob at flex-start either way — its layout only
  // implements justifyContent center — so the track colour, not
  // the knob position, is the on/off signal here).
  const switchRect = () => {
    const hit = rects().find((o) => o.w === 51 && o.h === 31 && o.nodeId >= 0);
    assert.ok(hit, "agree switch present");
    return hit;
  };
  const tapSwitch = () => {
    const r = switchRect();
    click(r, r.w / 2, r.h / 2);
  };
  // The pad's digit buttons: 96px solid #1c2333 rects (the colour
  // the m-onboarding-check pad finder keys on).
  const padButtons = () =>
    lastPresent().ops.filter(
      (o) => o.type === "rect" && o.color === "#1c2333" && o.w === 96 && o.h === 96,
    );
  // The progress dots: 8px-tall rects (current 20px wide, others 8px).
  const dots = () => rects().filter((o) => o.h === 8);
  // The terms box: the solid #111827 ScrollView (dark) / white
  // (light) rect behind the sections.
  const termsBox = () =>
    rects().find(
      (o) => (o.color === "#111827" || o.color === "#ffffff") && o.w >= 500 && o.h >= 250,
    );

  return {
    S,
    settings,
    setPasscodeCalls,
    settingsWrites,
    lastPresent,
    texts,
    allText,
    rects,
    tapText,
    switchRect,
    tapSwitch,
    padButtons,
    dots,
    termsBox,
    pressableAtText,
  };
}

// --- Flow 1: Terms after Hello — copy, box, switch, gated Continue, no skip. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  check("terms: Get Started writes onboardingStep terms", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep terms"),
      "terms written",
    );
    assert.equal(c.settings.onboardingStep, "terms", "step flag is terms");
  });
  check("terms: title, sub, draft note, box heading, all five sections", () => {
    assert.ok(c.texts().includes("Terms & Conditions"), "title");
    assert.ok(c.texts().includes("Please read and agree to continue."), "sub");
    assert.ok(
      c.texts().includes("Draft terms — final text pending."),
      "draft note in the UI",
    );
    assert.ok(c.texts().includes("SevynOS Software License Agreement"), "box heading");
    for (const heading of [
      "1. Your computer, your rules",
      "2. Sevyn ID",
      "3. Privacy",
      "4. Updates",
      "5. Warranty",
    ]) {
      assert.ok(c.texts().includes(heading), "section " + heading);
    }
    assert.ok(
      c.allText().includes("Install apps from the Sevyn Store and from other sources"),
      "section 1: other sources",
    );
    assert.ok(
      c.allText().includes("except the shell and Terminal"),
      "section 1: shell + Terminal exception",
    );
    assert.ok(
      c.allText().includes("provided as is without warranty"),
      "section 5: warranty",
    );
  });
  check("terms: box paints solid #111827 (dark), agree row present, no skip", () => {
    const box = c.termsBox();
    assert.ok(box, "terms box rect present");
    assert.equal(box.color, "#111827", "dark box fill");
    assert.ok(
      c.texts().includes("I have read and agree to the SevynOS Terms"),
      "agree label",
    );
    assert.ok(!c.texts().includes("Set up later"), "no skip on Terms");
  });
  check("terms: 10 dots, current is step 6, Continue disabled (dim fill)", () => {
    assert.equal(c.dots().length, 10, "10 dots with Terms in the machine");
    const cur = c.dots().filter((d) => d.w === 20);
    assert.equal(cur.length, 1, "one current dot");
    assert.equal(c.dots().indexOf(cur[0]), 5, "current dot is step 6");
    const btn = c.pressableAtText("Continue");
    assert.equal(btn.h, 44, "footer button is 44px high");
    assert.equal(btn.color, "#4b5563", "disabled Continue is dim grey");
  });
  check("terms: tapping disabled Continue stays on Terms, writes nothing", () => {
    const before = c.settingsWrites.length;
    c.tapText("Continue");
    assert.ok(c.texts().includes("Terms & Conditions"), "still on Terms");
    assert.equal(c.settingsWrites.length, before, "no settings write");
    assert.equal(c.settings.onboardingStep, "terms", "step flag still terms");
  });
}

// --- Flow 2: agree -> Continue enables -> passcode. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  check("terms: switch starts off (grey track)", () => {
    assert.equal(c.switchRect().color, "#6b7280", "off track is grey");
  });
  c.tapSwitch();
  check("terms: agreeing turns the switch green, writes termsAccepted 1", () => {
    assert.equal(c.switchRect().color, "#34c759", "on track is green");
    assert.ok(
      c.settingsWrites.includes("sevyn settings set termsAccepted 1"),
      "termsAccepted 1 written",
    );
    assert.equal(c.settings.termsAccepted, "1", "termsAccepted is 1");
  });
  check("terms: Continue enables (accent fill) once agreed", () => {
    const btn = c.pressableAtText("Continue");
    assert.equal(btn.color, "#8B8BFF", "enabled Continue is the accent fill");
  });
  c.tapText("Continue");
  c.tapText("Set up later");
  check("terms: Continue advances to the passcode pad", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
      "passcode written",
    );
    assert.ok(c.texts().includes("Create a passcode"), "passcode title");
    assert.equal(c.padButtons().length, 11, "pad live");
  });
}

// --- Flow 3: toggling off again re-disables Continue. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapSwitch();
  check("terms: toggling off writes termsAccepted 0, Continue dims again", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set termsAccepted 0"),
      "termsAccepted 0 written",
    );
    assert.equal(c.settings.termsAccepted, "0", "termsAccepted is 0");
    assert.equal(c.switchRect().color, "#6b7280", "off track is grey again");
    assert.equal(c.pressableAtText("Continue").color, "#4b5563", "Continue dim again");
  });
  check("terms: disabled Continue still refuses after toggle-off", () => {
    c.tapText("Continue");
    assert.ok(c.texts().includes("Terms & Conditions"), "still on Terms");
  });
}

// --- Flow 4: resume on Terms with termsAccepted=1 — switch pre-on. ---
{
  const c = makeCtx({ step: "terms", termsAccepted: "1" });
  check("terms resume: stored acceptance pre-fills the switch on", () => {
    assert.ok(c.texts().includes("Terms & Conditions"), "terms title");
    assert.equal(c.switchRect().color, "#34c759", "switch pre-on");
    assert.equal(
      c.pressableAtText("Continue").color,
      "#8B8BFF",
      "Continue enabled on resume",
    );
  });
  c.tapText("Continue");
  c.tapText("Set up later");
  check("terms resume: Continue advances straight to the pad", () => {
    assert.ok(c.texts().includes("Create a passcode"), "passcode title");
    assert.equal(c.padButtons().length, 11, "pad live");
  });
}

// --- Flow 5: Back from Terms returns to Hello. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapText("Back");
  check("terms: Back writes onboardingStep wifi", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep wifi"),
      "wifi written",
    );
    assert.ok(c.texts().includes("Wi-Fi"), "wifi again");
  });
}

// --- Flow 6: light mode — white box, light-grey off track. ---
{
  const c = makeCtx({ mode: "light", accent: "coral" });
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  check("terms light: white box, light off track, coral Continue when on", () => {
    const box = c.termsBox();
    assert.ok(box, "terms box rect present");
    assert.equal(box.color, "#ffffff", "light box fill");
    assert.equal(c.switchRect().color, "#d1d5db", "light off track");
    c.tapSwitch();
    assert.equal(
      c.pressableAtText("Continue").color,
      "#FF6B4A",
      "coral Continue when agreed",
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
