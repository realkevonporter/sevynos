"use strict";
// Node test for the onboarding Appearance step (OB-9).
// Loads the built shell bundle (dist/shell.js) with the mock Sevyn
// host in a fresh vm context per flow — the gate is open
// (onboardingCompleted=0), so Onboarding mounts instead of the
// desktop — and drives the step the way the real host does: Hello
// -> passcode -> Appearance (after the set or the skip) -> Ready.
//
// The canned exec answers model the real verbs: `sevyn settings
// get/set` is stateful (mode + accent round-trip the way they do
// on disk), `sevyn lock set-passcode` records the call and answers
// like the backend. Mode/accent writes are the step's own proof:
// the panel chrome follows the shared state, so a tap must repaint
// the panel on the same present — the test asserts the tint rect
// colour and the footer fill change with the pick.
//
// Run: node test/onboarding-appearance-test.js (from v2/shell, after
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
    if (cmd === "sevyn settings set onboardingCompleted 1") {
      settings.onboardingCompleted = "1";
      settingsWrites.push(cmd);
      return "0\n";
    }
    if (cmd.startsWith("sevyn settings set mode ")) {
      settings.mode = cmd.slice("sevyn settings set mode ".length);
      settingsWrites.push(cmd);
      return "0\n";
    }
    if (cmd.startsWith("sevyn settings set accent ")) {
      settings.accent = cmd.slice("sevyn settings set accent ".length);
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
  // The pressable containing the centre of a rect op (the accent
  // swatches carry no text — the swatch is its 38px fill rect).
  const pressableAtRect = (r) => {
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    const hit = lastPresent()
      .ops.filter(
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
    assert.ok(hit, "pressable for rect at " + cx + "," + cy + " found");
    return hit;
  };
  const tapRect = (r) => click(pressableAtRect(r));
  // An accent swatch: the 38px solid fill rect. The selected
  // card's ring, the footer button and the progress dot share the
  // accent fill too, but none of them is a 38x38 rect.
  const swatchRect = (fill) => {
    const hit = rects().find((o) => o.color === fill && o.w === 38 && o.h === 38);
    assert.ok(hit, "swatch rect for " + fill + " present");
    return hit;
  };
  const tapDigit = (d) => tapText(d);
  const enterCode = (code) => {
    for (const d of code) tapDigit(d);
  };
  // The progress dots: 8px-tall rects (current 20px wide, others 8px).
  const dots = () => rects().filter((o) => o.h === 8);
  // The panel tint rect (the translucent panel over the wallpaper).
  const panel = () =>
    rects().find((o) => o.color === "rgba(15,20,34,0.68)") ||
    rects().find((o) => o.color === "rgba(246,248,253,0.9)");
  // The Light / Dark preview rects (AppearanceStep's solid
  // wallpaper-preview colours).
  const previewRect = (color) => rects().find((o) => o.color === color);
  // Reach Appearance the way the flow does: Hello -> passcode ->
  // skip (no passcode set, so the step after the pad is Appearance).
  const toAppearance = () => {
    tapText("Get Started");
    tapText("Continue");
    tapText("Continue");
    tapText("Continue");
    tapText("Continue without Wi-Fi");
    const sw = rects().find((o) => o.w === 51 && o.h === 31 && o.nodeId >= 0);
    click(sw);
    tapText("Continue");
    tapText("Set up later");
    tapText("Set up later");
    assert.ok(texts().includes("Appearance"), "appearance title after skip");
  };

  return {
    S,
    settings,
    setPasscodeCalls,
    settingsWrites,
    lastPresent,
    texts,
    rects,
    tapText,
    tapDigit,
    enterCode,
    tapRect,
    swatchRect,
    dots,
    panel,
    previewRect,
    toAppearance,
    pressableAtText,
  };
}

// --- Flow 1: the step renders — title, sub, both cards, the six OS accents. ---
{
  const c = makeCtx({});
  c.toAppearance();
  check("appearance: title + sub copy, Light/Dark cards, Accent label", () => {
    assert.ok(c.texts().includes("Appearance"), "title");
    assert.ok(
      c
        .texts()
        .includes("Choose how SevynOS looks. Try it — this screen changes with you."),
      "sub",
    );
    assert.ok(c.texts().includes("Light"), "Light card label");
    assert.ok(c.texts().includes("Dark"), "Dark card label");
    assert.ok(c.texts().includes("Accent"), "Accent label");
    // The OS set, not the mockup's: Blue/Green/Orange/Pink do
    // not exist — the selected name is the default, Violet.
    assert.ok(c.texts().includes("Violet"), "selected name Violet");
    assert.ok(!c.texts().includes("Blue"), "no mockup Blue");
    assert.ok(!c.texts().includes("Green"), "no mockup Green");
    assert.ok(!c.texts().includes("Orange"), "no mockup Orange");
    assert.ok(!c.texts().includes("Pink"), "no mockup Pink");
  });
  check("appearance: both previews paint, 11 dots, no skip, dark panel", () => {
    assert.ok(c.previewRect("#16324a"), "dark preview rect");
    assert.ok(c.previewRect("#cfe0f4"), "light preview rect");
    assert.equal(c.dots().length, 11, "11 dots at this head");
    const cur = c.dots().filter((d) => d.w === 20);
    assert.equal(cur.length, 1, "one current dot");
    assert.ok(!c.texts().includes("Set up later"), "no skip on Appearance");
    const p = c.panel();
    assert.ok(p, "panel tint rect present");
    assert.equal(p.color, "rgba(15,20,34,0.68)", "dark tint");
    const btn = c.pressableAtText("Continue");
    assert.equal(btn.h, 44, "footer Continue is 44px high");
    assert.equal(btn.color, "#8B8BFF", "dark violet fill");
  });
}

// --- Flow 2: Light applies live to the panel, persists, and reads back on Ready. ---
{
  const c = makeCtx({});
  c.toAppearance();
  c.tapText("Light");
  check("light pick: mode written, panel repaints light on the same present", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set mode light"),
      "mode light written",
    );
    assert.equal(c.settings.mode, "light", "mode flag is light");
    const p = c.panel();
    assert.ok(p, "panel tint rect present");
    assert.equal(p.color, "rgba(246,248,253,0.9)", "light tint");
    const btn = c.pressableAtText("Continue");
    assert.equal(btn.color, "#5B5BD6", "light violet fill");
  });
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready after Light: 'Light - Violet accent'", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep ready"),
      "step ready written",
    );
    assert.ok(c.texts().includes("You are Ready"), "ready title");
    assert.ok(c.texts().includes("Light - Violet accent"), "appearance row");
  });
  c.tapText("Back");
  c.tapText("Back");
  check("back to Appearance keeps Light selected (panel still light)", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep appearance"),
      "step appearance written",
    );
    assert.ok(c.texts().includes("Appearance"), "appearance again");
    assert.equal(c.panel().color, "rgba(246,248,253,0.9)", "light tint kept");
  });
  c.tapText("Dark");
  check("dark pick: mode written back, panel repaints dark", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set mode dark"),
      "mode dark written",
    );
    assert.equal(c.panel().color, "rgba(15,20,34,0.68)", "dark tint again");
  });
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready after Dark: 'Dark - Violet accent'", () => {
    assert.ok(c.texts().includes("Dark - Violet accent"), "appearance row");
  });
}

// --- Flow 3: the accent picker — Teal updates live, persists, reads back on Ready. ---
{
  const c = makeCtx({});
  c.toAppearance();
  // OS teal, dark fill #2EC4C4 (tokens.js) — the mockup's teal
  // #14b8a6 is NOT the OS teal.
  c.tapRect(c.swatchRect("#2EC4C4"));
  check("teal pick: accent written, name + footer fill follow live", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set accent teal"),
      "accent teal written",
    );
    assert.equal(c.settings.accent, "teal", "accent flag is teal");
    assert.ok(c.texts().includes("Teal"), "selected name Teal");
    assert.ok(!c.texts().includes("Violet"), "Violet name gone");
    const btn = c.pressableAtText("Continue");
    assert.equal(btn.color, "#2EC4C4", "teal fill on Continue");
  });
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready after Teal: 'Dark - Teal accent'", () => {
    assert.ok(c.texts().includes("Dark - Teal accent"), "appearance row");
  });
  c.tapText("Back");
  c.tapText("Back");
  c.tapRect(c.swatchRect("#8B8BFF"));
  check("violet pick restores the default accent", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set accent violet"),
      "accent violet written",
    );
    assert.ok(c.texts().includes("Violet"), "selected name Violet");
  });
}

// --- Flow 4: the whole OS accent set is tappable, each name shown. ---
{
  const c = makeCtx({});
  c.toAppearance();
  const fills = {
    Coral: "#FF8563",
    Rose: "#F472A0",
    Sky: "#38BDF8",
    Neutral: "#FAFAFA",
  };
  for (const [name, fill] of Object.entries(fills)) {
    c.tapRect(c.swatchRect(fill));
    check("accent " + name + ": name shown, accent written", () => {
      assert.ok(
        c.settingsWrites.includes("sevyn settings set accent " + name.toLowerCase()),
        "accent " + name.toLowerCase() + " written",
      );
      assert.ok(c.texts().includes(name), "selected name " + name);
    });
  }
}

// --- Flow 5: resume on Appearance with stored light + coral. ---
{
  const c = makeCtx({ step: "appearance", mode: "light", accent: "coral" });
  check("resume on appearance: light panel, coral fill, name Coral", () => {
    assert.ok(c.texts().includes("Appearance"), "appearance title");
    assert.equal(c.panel().color, "rgba(246,248,253,0.9)", "light tint");
    const btn = c.pressableAtText("Continue");
    assert.equal(btn.color, "#FF6B4A", "coral light fill (OS token)");
    assert.ok(c.texts().includes("Coral"), "selected name Coral");
  });
  c.tapText("Continue");
  c.tapText("Continue");
  check("ready: stored light + coral read as 'Light - Coral accent'", () => {
    assert.ok(c.texts().includes("Light - Coral accent"), "appearance row");
  });
}

// --- Flow 6: Back from Appearance returns to the passcode pad. ---
{
  const c = makeCtx({});
  c.toAppearance();
  c.tapText("Back");
  check("back on Appearance returns to passcode and writes the flag", () => {
    assert.ok(
      c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
      "passcode written",
    );
    assert.ok(c.texts().includes("Create a passcode"), "passcode again");
  });
}

console.log(`${passed} checks passed`);
// The shell bundle holds recurring timers (the tray clock tick, as
// the real shell would — the host process lives forever), so the
// Node event loop never drains on its own. Exit explicitly once
// every check has passed; a thrown assertion above still fails the
// run before this line is reached.
process.exit(0);
