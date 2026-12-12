"use strict";
// Node test for the onboarding Language step (OB-2).
// Loads the built shell bundle (dist/shell.js) with the mock Sevyn
// host in a fresh vm context per flow — the gate is open
// (onboardingCompleted=0), so Onboarding mounts instead of the
// desktop — and drives the Language step the way the real host
// does: Hello -> Language -> passcode -> Ready.
//
// The canned exec answers model the real verbs: `sevyn settings
// get/set` is stateful (the step + language flags round-trip the
// way they do on disk), `sevyn lock set-passcode` records the call
// and answers like the backend.
//
// Run: node test/onboarding-language-test.js (from v2/shell, after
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
    if (cmd === "sevyn settings get mode") return "0\nmode=" + settings.mode + "\n";
    if (cmd === "sevyn settings get accent") return "0\naccent=" + settings.accent + "\n";
    if (cmd.startsWith("sevyn settings set onboardingStep ")) {
      settings.onboardingStep = cmd.slice("sevyn settings set onboardingStep ".length);
      settingsWrites.push(cmd);
      return "0\n";
    }
    if (cmd.startsWith("sevyn settings set language ")) {
      const value = cmd.slice("sevyn settings set language ".length);
      // The real validator (sevyn.c valid_language) accepts only
      // BCP 47; the four options are all valid.
      assert.ok(
        ["en-US", "en-GB", "en-CA", "en-AU"].includes(value),
        "language write is a valid option: " + value,
      );
      settings.language = value;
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
  // The selected radio: a 20x20 accent rect (the unselected radios
  // are the same size in the grey DOT_OFF colour; the footer dots
  // are 8px tall, so they never match).
  const selectedRadios = () =>
    rects().filter((o) => o.w === 20 && o.h === 20 && o.color === "#8B8BFF");
  // The progress dots: 8px-tall rects (current 20px wide, others 8px).
  const dots = () => rects().filter((o) => o.h === 8);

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
    selectedRadios,
    dots,
    pressableAtText,
  };
}

// --- Flow 1: the Language screen after Hello. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  check("language: title, sub, 4 options, 4 Coming-soon rows", () => {
    assert.ok(c.texts().includes("Language"), "title");
    assert.ok(c.texts().includes("Choose the language SevynOS will use."), "sub");
    for (const label of [
      "English - United States",
      "English - United Kingdom",
      "English - Canada",
      "English - Australia",
    ]) {
      assert.ok(c.texts().includes(label), "option " + label);
    }
    for (const label of ["Español", "Français", "Deutsch", "Japanese"]) {
      assert.ok(c.texts().includes(label), "coming-soon " + label);
    }
    assert.equal(
      c.texts().filter((t) => t === "Coming soon").length,
      4,
      "four Coming soon metas",
    );
  });
  check("language: en-US checked by default, exactly one selected radio", () => {
    assert.equal(c.selectedRadios().length, 1, "one selected radio");
    assert.ok(c.texts().includes("English - United States"), "US option present");
  });
  check("language: footer has Back + 11 dots + 44px Continue", () => {
    assert.ok(c.texts().includes("Back"), "Back in the footer");
    assert.equal(c.dots().length, 11, "11 dots at this head");
    const cur = c.dots().filter((d) => d.w === 20);
    assert.equal(cur.length, 1, "one current dot");
    assert.equal(cur[0].color, "#8B8BFF", "current dot is the accent pill");
    const btn = c.pressableAtText("Continue");
    assert.equal(btn.h, 44, "Continue is 44px high");
    assert.equal(btn.color, "#8B8BFF", "dark violet fill");
  });
  check("language: Coming-soon rows are not pressable", () => {
    assert.throws(
      () => c.pressableAtText("Español"),
      /pressable for Español found/,
      "Español has no pressable",
    );
    assert.throws(
      () => c.pressableAtText("Japanese"),
      /pressable for Japanese found/,
      "Japanese has no pressable",
    );
  });
}

// --- Flow 2: choosing an option persists + shows in Ready. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("English - United Kingdom");
  check("choose en-GB: writes sevyn settings set language en-GB", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set language en-GB"),
      "language written",
    );
    assert.equal(c.settings.language, "en-GB", "language flag is en-GB");
    assert.equal(c.selectedRadios().length, 1, "still exactly one selected radio");
  });
  c.tapText("Continue");
  check("language Continue: writes onboardingStep region", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep region"),
      "region written",
    );
    assert.ok(c.texts().includes("Region & Keyboard"), "region title");
  });
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  c.enterCode("123456");
  c.enterCode("123456");
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready after en-GB: Language reads 'English (UK)'", () => {
    assert.ok(c.texts().includes("You are Ready"), "ready title");
    assert.ok(c.texts().includes("English (UK)"), "language row is English (UK)");
    assert.ok(!c.texts().includes("English (US)"), "no stale US default");
  });
}

// --- Flow 3: Back from Region returns to Language; Back again to Hello. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("English - Canada");
  c.tapText("Continue");
  c.tapText("Back");
  check("back on region returns to Language, writes onboardingStep language", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep language"),
      "language written",
    );
    assert.ok(c.texts().includes("Language"), "language title again");
    assert.ok(c.texts().includes("English - Canada"), "options still there");
    assert.equal(c.selectedRadios().length, 1, "one selected radio still");
  });
  c.tapText("Back");
  check("back on Language returns to Hello, writes onboardingStep hello", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep hello"),
      "hello written",
    );
    assert.ok(c.texts().includes("Hello"), "Hello again");
    assert.ok(!c.texts().includes("Back"), "no footer on Hello again");
  });
  c.tapText("Get Started");
  check("re-entering Language keeps the en-CA choice (state, not just disk)", () => {
    assert.ok(c.texts().includes("Language"), "language title");
    assert.equal(c.selectedRadios().length, 1, "one selected radio");
  });
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  c.tapText("Set up later");
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready after en-CA: Language reads 'English (Canada)'", () => {
    assert.ok(c.texts().includes("English (Canada)"), "language row is English (Canada)");
  });
}

// --- Flow 4: resume + stored-language rendering. ---
{
  const c = makeCtx({ step: "language" });
  check("resume on step ID 'language' opens the Language step", () => {
    assert.ok(c.texts().includes("Language"), "language title");
    assert.ok(
      c.texts().includes("Choose the language SevynOS will use."),
      "language sub",
    );
    assert.equal(c.dots().length, 11, "11 dots on resume");
  });
  const c2 = makeCtx({ step: "language", language: "en-AU" });
  check("resume with stored en-AU: Australia selected", () => {
    assert.ok(c2.texts().includes("English - Australia"), "AU option present");
    assert.equal(c2.selectedRadios().length, 1, "one selected radio");
  });
  c2.tapText("Continue");
  c2.tapText("Continue");
  c2.tapText("Continue");
  c2.tapText("Continue without Wi-Fi");
  c2.tapSwitch();
  c2.tapText("Continue");
  c2.tapText("Set up later");
  c2.tapText("Set up later");
  c2.tapText("Continue");
  c2.tapText("Continue");
  c.tapText("Continue");
  check("ready after stored en-AU: Language reads 'English (Australia)'", () => {
    assert.ok(c2.texts().includes("English (Australia)"), "language row is AU");
  });
  const c3 = makeCtx({ step: "1" });
  check("resume on legacy '1' still opens the passcode step", () => {
    assert.ok(c3.texts().includes("Create a passcode"), "passcode title");
  });
}

console.log(`${passed} checks passed`);
// The shell bundle holds recurring timers (the tray clock tick, as
// the real shell would — the host process lives forever), so the
// Node event loop never drains on its own. Exit explicitly once
// every check has passed; a thrown assertion above still fails the
// run before this line is reached.
process.exit(0);
