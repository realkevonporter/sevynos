"use strict";
// Node test for the onboarding step machine (OB-1 frame + OB-3 region step).
// Loads the built shell bundle (dist/shell.js) with the mock Sevyn
// host in a fresh vm context per flow — the gate is open
// (onboardingCompleted=0), so Onboarding mounts instead of the
// desktop — and drives the machine the way the real host does:
// Hello -> Language -> Region & Keyboard -> passcode -> Ready, with Back, resume, and
// the Ready summary read live from the shared state object.
//
// The canned exec answers model the real verbs: `sevyn settings
// get/set` is stateful (the step + completed flags round-trip the
// way they do on disk), `sevyn lock set-passcode` records the call
// and answers like the backend (fresh set writes the record and
// prints "passcode set"; a second set without the current code is
// refused as already-set, the way sevyn.c refuses it).
//
// Run: node test/onboarding-frame-test.js (from v2/shell, after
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
    keyboard: initial.keyboard || "us",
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
    if (cmd === "sevyn settings get keyboard")
      return "0\nkeyboard=" + settings.keyboard + "\n";
    if (cmd.startsWith("sevyn settings set region ")) {
      settings.region = cmd.slice("sevyn settings set region ".length);
      settingsWrites.push(cmd);
      return "0\n";
    }
    if (cmd.startsWith("sevyn settings set keyboard ")) {
      settings.keyboard = cmd.slice("sevyn settings set keyboard ".length);
      settingsWrites.push(cmd);
      return "0\n";
    }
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
  // The pad's digit buttons: 96px solid #1c2333 rects (the colour
  // the m-onboarding-check pad finder keys on).
  const padButtons = () =>
    lastPresent().ops.filter(
      (o) => o.type === "rect" && o.color === "#1c2333" && o.w === 96 && o.h === 96,
    );
  // The progress dots: 8px-tall rects (current 20px wide, others 8px).
  const dots = () => rects().filter((o) => o.h === 8);
  // The panel tint rect (the translucent panel over the wallpaper).
  const panel = () =>
    rects().find((o) => o.color === "rgba(15,20,34,0.68)") ||
    rects().find((o) => o.color === "rgba(246,248,253,0.9)");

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
    panel,
    pressableAtText,
  };
}

// --- Flow 1: the machine order + the visual shell on Hello. ---
{
  const c = makeCtx({});
  check("hello: wordmark, giant Hello, body, no footer, 52px Get Started", () => {
    assert.ok(c.texts().includes("SEVYNOS"), "wordmark");
    assert.ok(c.texts().includes("Hello"), "giant Hello");
    assert.ok(
      c.texts().includes("Welcome to SevynOS. Let's get you set up."),
      "hello body",
    );
    assert.ok(!c.texts().includes("Back"), "no Back on Hello");
    assert.equal(c.dots().length, 0, "no progress dots on Hello");
    const btn = c.pressableAtText("Get Started");
    assert.equal(btn.h, 52, "Get Started is 52px high");
    assert.equal(btn.color, "#8B8BFF", "dark violet fill (OS token, not #5B5BD6)");
  });
  check("hello: panel is the 660px translucent tint, not a solid card", () => {
    const p = c.panel();
    assert.ok(p, "panel tint rect present");
    assert.equal(p.w, 660, "panel is 660px wide");
    assert.equal(p.color, "rgba(15,20,34,0.68)", "dark tint");
  });
  c.tapText("Get Started");
  check("hello -> language: footer appears (Back + 11 dots + Continue)", () => {
    assert.ok(c.texts().includes("Language"), "language title");
    assert.ok(c.texts().includes("Back"), "Back in the footer");
    assert.ok(c.texts().includes("Continue"), "Continue in the footer");
    assert.equal(c.dots().length, 11, "11 dots at this head");
    const cur = c.dots().filter((d) => d.w === 20);
    assert.equal(cur.length, 1, "one current dot");
    assert.equal(cur[0].color, "#8B8BFF", "current dot is the accent pill");
  });
  c.tapText("Continue");
  check("language -> region: Region & Keyboard title", () => {
    assert.ok(c.texts().includes("Region & Keyboard"), "region title");
  });
  check("region: defaults are United States + QWERTY - US (one check per group)", () => {
    for (const label of [
      "United States",
      "Canada",
      "United Kingdom",
      "Jamaica",
      "QWERTY - US",
      "QWERTY - UK",
      "Dvorak",
      "Colemak",
    ]) {
      assert.ok(c.texts().includes(label), "option " + label);
    }
    assert.equal(
      c.texts().filter((t) => t === "✓").length,
      2,
      "exactly two selected checks",
    );
    assert.ok(
      c
        .texts()
        .includes(
          "Saved, not yet applied — typing still uses US QWERTY until the host reads the compositor keymap.",
        ),
      "keyboard enforcement-gap note shown, not hidden",
    );
  });
  check("back on region returns to Language, then Hello", () => {
    c.tapText("Back");
    assert.ok(c.texts().includes("Language"), "Language again");
    c.tapText("Back");
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep hello"),
      "hello written",
    );
    assert.equal(c.settings.onboardingStep, "hello", "step flag is hello");
    assert.ok(c.texts().includes("Hello"), "Hello again");
    assert.ok(!c.texts().includes("Back"), "no footer on Hello again");
  });
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  check("wifi skip -> passcode: footer has Back + 11 dots, no Continue", () => {
    assert.ok(c.texts().includes("Create a passcode"), "passcode title");
    assert.ok(c.texts().includes("Back"), "Back in the footer");
    assert.ok(!c.texts().includes("Continue"), "no Continue on the pad step");
    assert.equal(c.dots().length, 11, "11 dots at this head");
    const cur = c.dots().filter((d) => d.w === 20);
    assert.equal(cur.length, 1, "one current dot");
  });
  check("back on passcode returns to sevynid", () => {
    c.tapText("Back");
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep sevynid"),
      "sevynid written",
    );
    assert.equal(c.settings.onboardingStep, "sevynid", "step flag");
    assert.ok(c.texts().includes("Sevyn ID"), "sevynid again");
  });
}

// --- Flow 2: Ready summary after the set path + Back from Ready. ---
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
  c.enterCode("123456");
  c.enterCode("123456");
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready: title, sub, all six summary rows, defaults honest", () => {
    assert.ok(c.texts().includes("You are Ready"), "ready title");
    assert.ok(
      c
        .texts()
        .includes(
          "Here is how your SevynOS is set up. Everything can be changed later in Settings.",
        ),
      "ready sub",
    );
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
    assert.ok(c.texts().includes("English (US)"), "language default");
    assert.ok(
      c.texts().includes("United States - QWERTY (US)"),
      "region + keyboard default",
    );
    assert.ok(c.texts().includes("Offline - set up later"), "wifi default");
    assert.ok(c.texts().includes("Set up later"), "sevyn id default");
    assert.ok(
      c.texts().some((t) => t === "Set"),
      "passcode Set",
    );
    assert.ok(c.texts().includes("Dark - Violet accent"), "appearance default");
  });
  check("ready: footer Continue is Get Started (44px), dots show step 4", () => {
    const btn = c.pressableAtText("Get Started");
    assert.equal(btn.h, 44, "footer button is 44px high");
    assert.equal(btn.color, "#8B8BFF", "dark violet fill");
    assert.equal(c.dots().length, 11, "11 dots on Ready");
    const cur = c.dots().filter((d) => d.w === 20);
    assert.equal(cur.length, 1, "one current dot");
  });
  check("back on Ready returns to passcode and writes onboardingStep passcode", () => {
    c.tapText("Back");
    c.tapText("Back");
    c.tapText("Back");
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
      "passcode written",
    );
    assert.ok(c.texts().includes("Create a passcode"), "passcode again");
    assert.equal(c.padButtons().length, 11, "pad live again");
  });
}

// --- Flow 3: region + keyboard selection persists and reads in Ready. ---
{
  const c = makeCtx({});
  c.tapText("Get Started");
  c.tapText("Continue");
  c.tapText("Canada");
  check("region tap: writes region CA immediately, before Continue", () => {
    assert.ok(c.settingsWrites.includes("sevyn settings set region CA"), "CA written");
    assert.equal(c.settings.region, "CA", "region setting is CA");
  });
  c.tapText("Dvorak");
  check("keyboard tap: writes keyboard dvorak immediately, before Continue", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set keyboard dvorak"),
      "dvorak written",
    );
    assert.equal(c.settings.keyboard, "dvorak", "keyboard setting is dvorak");
    assert.equal(
      c.texts().filter((t) => t === "✓").length,
      2,
      "still exactly two selected checks",
    );
  });
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  c.tapText("Set up later");
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready: selection reads as 'Canada - Dvorak'", () => {
    assert.ok(c.texts().includes("You are Ready"), "ready title");
    assert.ok(c.texts().includes("Canada - Dvorak"), "region + keyboard pick");
  });
  check("back from Ready keeps the picks across the round trip", () => {
    c.tapText("Back");
    c.tapText("Back");
    c.tapText("Back");
    c.tapText("Back");
    c.tapText("Back");
    c.tapText("Back");
    c.tapText("Back");
    c.tapText("Back");
    assert.ok(c.texts().includes("Region & Keyboard"), "region again");
    assert.equal(
      c.texts().filter((t) => t === "✓").length,
      2,
      "checks still on Canada + Dvorak",
    );
    c.tapText("Continue");
    c.tapText("Continue");
    c.tapText("Continue without Wi-Fi");
    c.tapText("Continue");
    c.tapText("Set up later");
    c.tapText("Set up later");
    c.tapText("Continue");
    c.tapText("Continue");
    assert.ok(c.texts().includes("Canada - Dvorak"), "picks survive Back");
  });
}

// --- Flow 4: Ready summary after the skip path. ---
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
  c.tapText("Set up later");
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready after skip: Passcode reads 'Set up later', not 'Set'", () => {
    assert.ok(c.texts().includes("You are Ready"), "ready title");
    assert.ok(!c.texts().some((t) => t === "Set"), "no bare Set value");
    assert.ok(c.texts().includes("Set up later"), "skip values shown");
  });
  c.tapText("Get Started");
  check("ready Get Started writes onboardingCompleted 1 and leaves setup", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingCompleted 1"),
      "completed written",
    );
    assert.equal(c.settings.onboardingCompleted, "1", "completed flag is 1");
    assert.ok(!c.texts().includes("You are Ready"), "setup screen gone");
  });
}

// --- Flow 5: resume mapping — step IDs, legacy digits, unknown. ---
{
  const c = makeCtx({ step: "region" });
  check("resume on step ID 'region' opens Region & Keyboard", () => {
    assert.ok(c.texts().includes("Region & Keyboard"), "region title");
    assert.ok(c.texts().includes("Continue"), "Continue on region");
    assert.equal(c.dots().length, 11, "11 dots on region");
  });
  const c0 = makeCtx({ step: "passcode" });
  check("resume on step ID 'passcode' opens the pad", () => {
    assert.ok(c0.texts().includes("Create a passcode"), "passcode title");
    assert.equal(c0.padButtons().length, 11, "pad live");
  });
  const c2 = makeCtx({ step: "ready" });
  check("resume on step ID 'ready' opens Ready", () => {
    assert.ok(c2.texts().includes("You are Ready"), "ready title");
    assert.equal(c2.padButtons().length, 0, "no pad on Ready");
  });
  const c3 = makeCtx({ step: "0" });
  check("resume on legacy '0' opens Hello", () => {
    assert.ok(c3.texts().includes("Hello"), "Hello");
    assert.ok(!c3.texts().includes("Back"), "no footer on Hello");
  });
  const c4 = makeCtx({ step: "bogus-step" });
  check("resume on an unknown future ID opens Hello, not a blank screen", () => {
    assert.ok(c4.texts().includes("Hello"), "Hello fallback");
  });
  const c5 = makeCtx({ step: "9" });
  check("resume on an unknown legacy digit opens Hello", () => {
    assert.ok(c5.texts().includes("Hello"), "Hello fallback");
  });
}

// --- Flow 6: Ready summary reads the stored language + region + keyboard. ---
{
  const c = makeCtx({ language: "en-GB", region: "JM", keyboard: "uk" });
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
  c.tapText("Continue");
  check(
    "ready: stored en-GB + JM + uk render as English (UK) + Jamaica + QWERTY (UK)",
    () => {
      assert.ok(c.texts().includes("English (UK)"), "language from settings");
      assert.ok(
        c.texts().includes("Jamaica - QWERTY (UK)"),
        "region + keyboard from settings",
      );
    },
  );
}

// --- Flow 7: an unknown stored keyboard falls back to QWERTY (US). ---
{
  const c = makeCtx({ keyboard: "qwerty" });
  c.tapText("Get Started");
  c.tapText("Continue");
  check("region: unknown stored keyboard shows the US default checked", () => {
    assert.equal(
      c.texts().filter((t) => t === "✓").length,
      2,
      "two checks (region US + keyboard US)",
    );
  });
  c.tapText("Continue");
  c.tapText("Continue");
  c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
  c.tapText("Set up later");
  c.tapText("Set up later");
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready: unknown stored keyboard renders as QWERTY (US)", () => {
    assert.ok(c.texts().includes("United States - QWERTY (US)"), "keyboard default");
  });
}

// --- Flow 8: light mode + coral accent flow through the props. ---
{
  const c = makeCtx({ mode: "light", accent: "coral" });
  check("light mode: light tint panel, coral fill on Get Started", () => {
    const p = c.panel();
    assert.ok(p, "panel tint rect present");
    assert.equal(p.color, "rgba(246,248,253,0.9)", "light tint");
    const btn = c.pressableAtText("Get Started");
    assert.equal(btn.color, "#FF6B4A", "coral light fill (OS token)");
  });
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
  c.tapText("Continue");
  check("ready: appearance reads 'Light - Coral accent'", () => {
    assert.ok(c.texts().includes("Light - Coral accent"), "appearance row");
  });
}

console.log(`${passed} checks passed`);
// The shell bundle holds recurring timers (the tray clock tick, as
// the real shell would — the host process lives forever), so the
// Node event loop never drains on its own. Exit explicitly once
// every check has passed; a thrown assertion above still fails the
// run before this line is reached.
process.exit(0);
