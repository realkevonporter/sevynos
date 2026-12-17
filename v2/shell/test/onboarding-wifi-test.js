"use strict";
// Node test for the onboarding Wi-Fi step (OB-5).
// Loads the built shell bundle (dist/shell.js) with the mock Sevyn
// host in a fresh vm context per flow — the gate is open
// (onboardingCompleted=0), so Onboarding mounts instead of the
// desktop — and drives the Wi-Fi step the way the real host does:
// Hello -> Wi-Fi -> passcode -> Ready.
//
// The canned exec answers model the real `sevyn net wifi` verbs:
// status reports the radio + association, scan returns real rows
// ("ssid\tsignal\tsecured\takm", strongest first), saved lists
// stored networks, connect succeeds on the stored credentials
// (saved) or the right password and fails on a wrong one (the
// CLI's "error: association timed out" first line), `wifi on`
// flips the radio. execAsync resolves through the same handler as
// exec (the mock's shape), so the step's off-thread scan/connect
// settle after a flush().
//
// Run: node test/onboarding-wifi-test.js (from v2/shell, after the
// build produces dist/shell.js).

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

// Let the microtask queue + state flush settle (the step's scan
// and connect resolve a Promise, then re-render).
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

// Key helpers (evdev codes; the renderer's US keymap) — the
// letters for "password" / "wrongpass", copied from
// shell-e2e-test.js.
const KEY_FOR = {
  a: [30, false],
  b: [48, false],
  c: [46, false],
  d: [32, false],
  e: [18, false],
  f: [33, false],
  g: [34, false],
  h: [35, false],
  i: [23, false],
  j: [36, false],
  k: [37, false],
  l: [38, false],
  m: [50, false],
  n: [49, false],
  o: [24, false],
  p: [25, false],
  q: [16, false],
  r: [19, false],
  s: [31, false],
  t: [20, false],
  u: [22, false],
  v: [47, false],
  w: [17, false],
  x: [45, false],
  y: [21, false],
  z: [44, false],
  " ": [57, false],
};

// One fresh shell per flow: its own mock (its own presents, logs,
// handlers) and its own settings + wifi state, so the flows cannot
// leak into each other.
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
  S.height = 1080;

  const settings = {
    onboardingStep: initial.step || "0",
    onboardingCompleted: initial.completed || "0",
    language: initial.language || "en",
    region: initial.region || "US",
    mode: initial.mode || "dark",
    accent: initial.accent || "violet",
  };
  // The modelled radio + supplicant: scan rows, saved SSIDs, the
  // current association, and whether the interface exists at all.
  const wifi = {
    radioOn: initial.radioOn !== false,
    currentSsid: initial.currentSsid || null,
    unavailable: !!initial.unavailable,
    saved: initial.saved || ["SavedNet"],
    scanRows: initial.scanRows || [
      "HomeWiFi\t-45\tsecured\twpa2",
      "SavedNet\t-55\tsecured\twpa2",
      "CoffeeShop\t-60\topen\topen",
    ],
  };
  const connectCalls = [];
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
    if (cmd === "sevyn onboarding skip") return "0\nskip=0\n";
    if (cmd === "sevyn settings get wallpaperStyle") return "0\nwallpaperStyle=default\n";
    if (cmd === "sevyn settings get wallpaperColor") return "0\nwallpaperColor=#090b11\n";
    if (cmd === "sevyn net wifi status") {
      if (wifi.unavailable) return "1\nwifi: unavailable (no wireless interface)\n";
      if (!wifi.radioOn) return "0\nstate: off\nssid: none\naddress: none\n";
      if (wifi.currentSsid)
        return (
          "0\nstate: COMPLETED\nssid: " + wifi.currentSsid + "\naddress: 192.168.1.5\n"
        );
      return "0\nstate: DISCONNECTED\nssid: none\naddress: none\n";
    }
    if (cmd === "sevyn net wifi scan") {
      if (wifi.unavailable) return "1\nwifi: unavailable (no wireless interface)\n";
      if (!wifi.radioOn) return "1\nerror: wifi is off — run `sevyn net wifi on` first\n";
      return "0\n" + wifi.scanRows.join("\n") + "\n";
    }
    if (cmd === "sevyn net wifi saved") {
      if (wifi.unavailable) return "1\nwifi: unavailable (no wireless interface)\n";
      return "0\n" + wifi.saved.join("\n") + (wifi.saved.length ? "\n" : "");
    }
    if (cmd === "sevyn net wifi on") {
      if (wifi.unavailable) return "1\nwifi: unavailable (no wireless interface)\n";
      wifi.radioOn = true;
      return "0\nwifi: on\n";
    }
    if (cmd.startsWith("sevyn net wifi connect ")) {
      // `sevyn net wifi connect "SSID"` or `... "SSID" "password"`.
      const args = cmd
        .slice("sevyn net wifi connect ".length)
        .match(/"([^"]*)"/g)
        .map((m) => m.slice(1, -1));
      const ssid = args[0];
      const psk = args[1] || "";
      connectCalls.push({ ssid, psk });
      if (wifi.unavailable) return "1\nwifi: unavailable (no wireless interface)\n";
      if (!wifi.radioOn) return "1\nerror: wifi is off — run `sevyn net wifi on` first\n";
      const row = wifi.scanRows.find((r) => r.split("\t")[0] === ssid);
      const secured = row ? row.split("\t")[2] === "secured" : true;
      const saved = wifi.saved.indexOf(ssid) >= 0;
      if (secured && !psk && !saved)
        return "1\nerror: password required for " + ssid + "\n";
      if (psk === "hangpass")
        // Host deadline kill (124) with only the ladder retry
        // note captured — Jamaica ladder hang, 2026-12-16.
        return (
          "124\nnote: " +
          ssid +
          " reached message 3 then stalled (group-key/PMF); " +
          "retrying with WPA-PSK, PMF off (ladder step 2 of 3)\n"
        );
      if (psk === "wrongpass")
        return (
          "1\nnote: " +
          ssid +
          " reached message 3 then stalled " +
          "(group-key/PMF); retrying once with plain WPA-PSK, PMF off\n" +
          "error: association timed out (" +
          ssid +
          ")\n"
        );
      wifi.currentSsid = ssid;
      return "0\nconnected: " + ssid + "\naddress: 192.168.1.5\n";
    }
    if (cmd.startsWith("sevyn lock set-passcode ")) return "0\npasscode set\n";
    return "0\n";
  };

  vm.runInContext(bundleSrc, sandbox, { filename: "shell.js" });

  const lastPresent = () => S._presents[S._presents.length - 1];
  const texts = () =>
    lastPresent()
      .ops.filter((o) => o.type === "text")
      .map((o) => o.text);
  const rects = () => lastPresent().ops.filter((o) => o.type === "rect");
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
  const type = (text) => {
    for (const ch of text) {
      const [code, shift] = KEY_FOR[ch];
      S._handlers.key({ key: code, pressed: true, shift });
    }
  };
  // The progress dots: 8px-tall rects (current 20px wide, others 8px).
  const dots = () => rects().filter((o) => o.h === 8);
  // Hello -> Wi-Fi (the step under test).
  const goToWifi = async () => {
    tapText("Get Started");
    tapText("Continue");
    tapText("Continue");
    tapText("Continue");
    await flush();
  };

  return {
    S,
    settings,
    wifi,
    connectCalls,
    settingsWrites,
    lastPresent,
    texts,
    rects,
    tapText,
    tapSwitch,
    type,
    pressableAtText,
    click,
    dots,
    goToWifi,
  };
}

async function main() {
  // --- Flow 1: real scan list, Continue gated, open connect. ---
  {
    const c = makeCtx({});
    await c.goToWifi();
    check("wifi: title, sub, real scan rows, skip pill, 11 dots", () => {
      assert.ok(c.texts().includes("Wi-Fi"), "wifi title");
      assert.ok(
        c
          .texts()
          .includes(
            "Choose a network to get updates and sign in to Sevyn ID. " +
              "No network? Setup still works offline.",
          ),
        "wifi sub",
      );
      for (const ssid of ["HomeWiFi", "SavedNet", "CoffeeShop"]) {
        assert.ok(c.texts().includes(ssid), "scan row " + ssid);
      }
      assert.ok(c.texts().includes("Continue without Wi-Fi"), "skip pill");
      assert.equal(c.dots().length, 11, "11 dots with the wifi step");
    });
    check("wifi: footer Continue does nothing until a network connects", () => {
      c.tapText("Continue");
      assert.ok(
        !c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
        "no advance while disconnected",
      );
      assert.ok(c.texts().includes("Wi-Fi"), "still on wifi");
    });
    c.tapText("CoffeeShop");
    await flush();
    check("wifi: tapping an open network connects (real connect call)", () => {
      assert.ok(
        c.connectCalls.some((call) => call.ssid === "CoffeeShop" && call.psk === ""),
        "connect ran with no password",
      );
      assert.ok(c.texts().includes("✓ Connected to CoffeeShop"), "connected banner");
    });
    c.tapText("Continue");
    c.tapSwitch();
    c.tapText("Continue");
    c.tapText("Set up later");
    check("wifi: Continue advances to passcode once connected", () => {
      assert.ok(
        c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
        "passcode written",
      );
      assert.ok(c.texts().includes("Create a passcode"), "passcode step");
    });
    c.tapText("Set up later");
    c.tapText("Continue");
    c.tapText("Continue");
    check("ready: Wi-Fi row shows the connected network name", () => {
      assert.ok(c.texts().includes("You are Ready"), "ready title");
      assert.ok(c.texts().includes("CoffeeShop"), "wifi row is the SSID");
      assert.ok(!c.texts().includes("Offline - set up later"), "not offline");
    });
  }

  // --- Flow 2: secured network, password, wrong then right. ---
  {
    const c = makeCtx({});
    await c.goToWifi();
    c.tapText("HomeWiFi");
    await flush();
    check("wifi: secured unsaved network asks for its password", () => {
      assert.ok(c.texts().includes("Join HomeWiFi"), "join title");
      assert.ok(c.texts().includes("Password"), "password placeholder");
      assert.equal(c.connectCalls.length, 0, "no connect before a password");
    });
    c.click(c.pressableAtText("Password"));
    c.type("wrongpass");
    await flush();
    c.tapText("Connect");
    await flush();
    check("wifi: wrong password stays in the field with the CLI error", () => {
      assert.ok(c.texts().includes("Join HomeWiFi"), "still in password phase");
      assert.ok(
        c.texts().includes("error: association timed out (HomeWiFi)"),
        "final CLI error shown",
      );
      assert.ok(
        !c.texts().some((t) => t.startsWith("note:")),
        "retry note does not hide the final error",
      );
      assert.ok(c.texts().includes("Wi-Fi"), "still on wifi");
    });
    c.tapText("Cancel");
    check("wifi: Cancel returns to the list", () => {
      assert.ok(c.texts().includes("HomeWiFi"), "list again");
      assert.ok(!c.texts().includes("Join HomeWiFi"), "password field gone");
    });
    c.tapText("HomeWiFi");
    await flush();
    c.click(c.pressableAtText("Password"));
    c.type("password");
    await flush();
    c.tapText("Connect");
    await flush();
    check("wifi: right password connects", () => {
      assert.ok(
        c.connectCalls.some(
          (call) => call.ssid === "HomeWiFi" && call.psk === "password",
        ),
        "connect ran with the typed password",
      );
      assert.ok(c.texts().includes("✓ Connected to HomeWiFi"), "connected banner");
    });
  }

  // --- Flow 2b: deadline kill, note-only output. ---
  {
    const c = makeCtx({});
    await c.goToWifi();
    c.tapText("HomeWiFi");
    await flush();
    c.click(c.pressableAtText("Password"));
    c.type("hangpass");
    await flush();
    c.tapText("Connect");
    await flush();
    check("wifi: 124 note-only shows honest timeout, never the note", () => {
      assert.ok(
        c.texts().some((t) => t.startsWith("error: connect timed out")),
        "timeout verdict shown",
      );
      assert.ok(
        !c.texts().some((t) => t.startsWith("note:")),
        "retry note is not the verdict",
      );
    });
  }

  // --- Flow 3: saved secured network on stored credentials. ---
  {
    const c = makeCtx({});
    await c.goToWifi();
    c.tapText("SavedNet");
    await flush();
    check("wifi: saved secured network connects without a password prompt", () => {
      assert.ok(
        c.connectCalls.some((call) => call.ssid === "SavedNet" && call.psk === ""),
        "connect ran with no password",
      );
      assert.ok(!c.texts().includes("Join SavedNet"), "no password field");
      assert.ok(c.texts().includes("✓ Connected to SavedNet"), "connected banner");
    });
  }

  // --- Flow 4: skip while disconnected sets Offline. ---
  {
    const c = makeCtx({});
    await c.goToWifi();
    c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
    c.tapText("Set up later");
    check("wifi: skip advances to passcode without a connect call", () => {
      assert.equal(c.connectCalls.length, 0, "no connect on skip");
      assert.ok(
        c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
        "passcode written",
      );
      assert.ok(c.texts().includes("Create a passcode"), "passcode step");
    });
    c.tapText("Set up later");
    c.tapText("Continue");
    c.tapText("Continue");
    check("ready after skip: Wi-Fi row reads 'Offline - set up later'", () => {
      assert.ok(c.texts().includes("Offline - set up later"), "offline row");
    });
  }

  // --- Flow 5: radio off offers Turn Wi-Fi On, then rescans. ---
  {
    const c = makeCtx({ radioOn: false });
    await c.goToWifi();
    check("wifi: radio off shows the turn-on button, not a list", () => {
      assert.ok(c.texts().includes("Wi-Fi is off."), "off message");
      assert.ok(c.texts().includes("Turn Wi-Fi On"), "turn-on button");
      assert.ok(!c.texts().includes("CoffeeShop"), "no scan rows while off");
    });
    c.tapText("Turn Wi-Fi On");
    await flush();
    check("wifi: turn-on rescans and lists networks", () => {
      assert.ok(c.wifi.radioOn, "radio on in the mock");
      assert.ok(c.texts().includes("CoffeeShop"), "scan rows after turn-on");
    });
  }

  // --- Flow 6: no interface is Unavailable; skip still works. ---
  {
    const c = makeCtx({ unavailable: true });
    await c.goToWifi();
    check("wifi: no interface shows Unavailable, not a spinner loop", () => {
      assert.ok(
        c
          .texts()
          .includes("Wi-Fi isn't available on this device. Setup still works offline."),
        "unavailable message",
      );
      assert.ok(!c.texts().includes("Scanning for networks…"), "not stuck scanning");
      assert.ok(c.texts().includes("Continue without Wi-Fi"), "skip still present");
    });
    c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
    c.tapText("Set up later");
    check("wifi: skip advances from Unavailable", () => {
      assert.ok(c.texts().includes("Create a passcode"), "passcode step");
    });
  }

  // --- Flow 7: already connected at entry lands on Connected. ---
  {
    const c = makeCtx({ currentSsid: "HomeWiFi" });
    await c.goToWifi();
    check("wifi: already associated shows Connected at entry", () => {
      assert.ok(c.texts().includes("✓ Connected to HomeWiFi"), "connected banner");
      assert.ok(c.texts().includes("CoffeeShop"), "list underneath for switching");
    });
    c.tapText("Continue");
    c.tapSwitch();
    c.tapText("Continue");
    c.tapText("Set up later");
    check("wifi: Continue is enabled when already connected", () => {
      assert.ok(
        c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
        "passcode written",
      );
    });
  }

  // --- Flow 8: Back from Wi-Fi returns to Hello. ---
  {
    const c = makeCtx({});
    await c.goToWifi();
    c.tapText("Back");
    check("wifi: Back returns to Accessibility", () => {
      assert.ok(
        c.settingsWrites.includes("sevyn settings set onboardingStep accessibility"),
        "accessibility written",
      );
      assert.ok(c.texts().includes("Accessibility"), "accessibility again");
      assert.ok(c.texts().includes("Back"), "footer on Accessibility");
    });
  }

  // --- Flow 9: resume on the wifi step ID opens Wi-Fi. ---
  {
    const c = makeCtx({ step: "wifi" });
    await flush();
    check("wifi: resume on step ID 'wifi' opens the list", () => {
      assert.ok(c.texts().includes("Wi-Fi"), "wifi title");
      assert.ok(c.texts().includes("CoffeeShop"), "scan rows after resume");
    });
  }

  // --- Flow 10: skip while connected keeps the network (Kevon 2026-12-08). ---
  {
    const c = makeCtx({ currentSsid: "HomeWiFi" });
    await c.goToWifi();
    check("wifi: already connected at entry shows the Connected banner", () => {
      assert.ok(c.texts().includes("✓ Connected to HomeWiFi"), "connected banner");
    });
    c.tapText("Continue without Wi-Fi");
  c.tapSwitch();
  c.tapText("Continue");
    c.tapText("Set up later");
    check("wifi: skip while connected advances without a connect call", () => {
      assert.equal(c.connectCalls.length, 0, "no connect on skip");
      assert.ok(
        c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
        "passcode written",
      );
      assert.ok(c.texts().includes("Create a passcode"), "passcode step");
    });
    c.tapText("Set up later");
    c.tapText("Continue");
    c.tapText("Continue");
    check("ready after skip while connected: Wi-Fi row keeps the SSID", () => {
      assert.ok(c.texts().includes("HomeWiFi"), "wifi row is the SSID");
      assert.ok(!c.texts().includes("Offline - set up later"), "not offline");
    });
  }

  console.log(`${passed} checks passed`);
  process.exit(0);
}

void main();
