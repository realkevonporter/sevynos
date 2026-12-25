"use strict";
// Node test for the onboarding Sevyn ID step (step "2").
// Loads the built shell bundle (dist/shell.js) with the mock Sevyn
// host in a fresh vm context per flow — the gate is open
// (onboardingCompleted=0), so Onboarding mounts instead of the
// desktop — and drives the step the way the real host does: Hello
// -> Continue -> Sevyn ID intro -> Create / own-email / sign-in /
// skip -> Ready -> Start.
//
// The canned exec answers model the real verbs: `sevyn settings
// get/set` is stateful (the step + completed + display-handle flags
// round-trip the way they do on disk), `sevyn id status` reads the
// fake record (signed-in only after a successful exchange, the way
// the real record gates it), `sevyn id begin [--create]` prints a
// fake authorize URL (state per begin, prompt=create only on the
// create paths), and the `sevyn web ...` verbs model webd's side:
// `web open-tab --private` reports the private auth tab, `web tabs`
// reports it landing on the loopback callback (the mock IdP's 302,
// the way WPE reports it), `web close-tab` drops it. Presenting
// the Browser window is Sevyn.launchApp("browser") (mock host;
// refused for the surface-failure flow). No Chromium verb may
// appear. The exchange validates
// the state against the begin that issued it and writes the fake
// record + display handle, the way sevyn.c does.
//
// Run: node test/onboarding-sevyn-id-test.js (from v2/shell, after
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

const MOCK_HANDLE = "sevynid-test-7f3a@sevynid.com";
const MOCK_ISSUER = "http://127.0.0.1:18099";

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

// One fresh shell per flow: its own mock (its own presents, logs,
// handlers) and its own settings + ID-record state, so the flows
// cannot leak into each other.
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
    onboardingStep: initial.step || "sevynid",
    onboardingCompleted: initial.completed || "0",
    sevynIdHandle: initial.signedInHandle || "",
  };
  // The fake ID record: signed-in only after a successful exchange
  // (or from the start, for the already-signed-in flow).
  let idSignedIn = !!initial.signedInHandle;
  const beginCalls = [];
  const exchangeCalls = [];
  const settingsWrites = [];
  const browserOpens = []; // sevyn web open-tab command lines
  let beginCount = 0;
  let lastBeginState = "";
  let lastOpenState = "";
  let beginFails = !!initial.beginFails;
  let openFails = !!initial.openFails;
  let embedNo = !!initial.embedNo; // launchApp("browser") refused
  if (embedNo) S.launchApp = () => false;
  // What `sevyn web tabs` reports: "callback" (the mock IdP's 302
  // landed — the capture signal) or "authorize" (the tab still
  // shows the authorize page — no capture, e.g. the surface-
  // failure flow). Set to "callback" by a successful open-tab.
  let tabsMode = initial.tabsMode || "empty";

  S._execHandler = (cmd) => {
    if (cmd === "sevyn settings get onboardingStep")
      return "0\nonboardingStep=" + settings.onboardingStep + "\n";
    if (cmd === "sevyn settings get onboardingCompleted")
      return "0\nonboardingCompleted=" + settings.onboardingCompleted + "\n";
    if (cmd === "sevyn settings get sevynIdHandle")
      return "0\nsevynIdHandle=" + settings.sevynIdHandle + "\n";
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
    if (cmd === "sevyn id status") {
      return idSignedIn
        ? "0\nsigned_in=1 handle=" + MOCK_HANDLE + " verified=1 expires_in=3500\n"
        : "0\nsigned_in=0 handle= verified=0 expires_in=0\n";
    }
    if (cmd === "sevyn id begin" || cmd === "sevyn id begin --create") {
      beginCalls.push(cmd);
      if (beginFails) return "1\nerror: cannot reach the Sevyn ID service\n";
      beginCount += 1;
      lastBeginState = "test-state-" + beginCount;
      const create = cmd.endsWith(" --create") ? "&prompt=create" : "";
      const url =
        MOCK_ISSUER +
        "/oauth/v2/authorize?response_type=code&client_id=mock-client" +
        "&redirect_uri=http%3A%2F%2F127.0.0.1%3A8765%2Fcallback" +
        "&scope=openid+profile+email+offline_access" +
        "&state=" +
        lastBeginState +
        "&code_challenge=test-challenge&code_challenge_method=S256" +
        create;
      return "0\nauthorize_url=" + url + "\n";
    }
    if (cmd.startsWith("sevyn web open-tab ")) {
      browserOpens.push(cmd);
      if (openFails) return '3\n{"error":"daemon-not-running"}\n';
      if (!cmd.startsWith("sevyn web open-tab --private "))
        return '1\n{"error":"auth tab must be private"}\n';
      const m = cmd.match(/[?&]state=([^&"]+)/);
      lastOpenState = m ? m[1] : "";
      if (tabsMode !== "authorize") tabsMode = "callback";
      return (
        '0\n{"tab":{"id":"tab-1","url":"' +
        MOCK_ISSUER +
        '/oauth/v2/authorize","private":true}}\n'
      );
    }
    if (cmd === "sevyn web tabs") {
      if (tabsMode === "callback") {
        return (
          '0\n{"tabs":[{"id":"tab-1","url":"http://127.0.0.1:8765/callback' +
          "?code=mock-code-1&state=" +
          lastOpenState +
          '","private":true}],"activeId":"tab-1"}\n'
        );
      }
      if (tabsMode === "authorize") {
        return (
          '0\n{"tabs":[{"id":"tab-1","url":"' +
          MOCK_ISSUER +
          '/oauth/v2/authorize","private":true}],"activeId":"tab-1"}\n'
        );
      }
      return '0\n{"tabs":[],"activeId":null}\n';
    }
    if (cmd.startsWith("sevyn web close-tab ")) {
      tabsMode = "empty";
      return '0\n{"closed":"tab-1"}\n';
    }
    if (cmd.startsWith("sevyn browser ")) {
      // The Chromium popup is gone: any such verb is a failure.
      return "1\nchromium auth path must not be used: " + cmd + "\n";
    }
    if (cmd.startsWith("sevyn id exchange ")) {
      const parts = cmd.split(" ");
      const code = parts[3] ? parts[3].replace(/^"|"$/g, "") : "";
      const state = parts[4] ? parts[4].replace(/^"|"$/g, "") : "";
      exchangeCalls.push({ code, state });
      if (state !== lastBeginState) return "1\nerror: state mismatch\n";
      if (code !== "mock-code-1") return "1\nerror: invalid_grant\n";
      idSignedIn = true;
      settings.sevynIdHandle = MOCK_HANDLE;
      return "0\nhandle=" + MOCK_HANDLE + " verified=1\n";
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
  // The flow settles asynchronously (passive effects, the
  // driver's 1 s web-tabs poll as the capture): poll until the
  // condition holds or the bound hits.
  const waitFor = async (label, fn, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        if (fn()) return;
      } catch {
        // Not yet — keep waiting.
      }
      if (Date.now() >= deadline) {
        assert.ok(false, "timed out waiting for: " + label);
      }
      await sleep(50);
    }
  };

  return {
    S,
    settings,
    beginCalls,
    exchangeCalls,
    settingsWrites,
    browserOpens,
    lastPresent,
    texts,
    tapText,
    tapSwitch,
    waitFor,
    setBeginFails: (v) => {
      beginFails = v;
    },
    setOpenFails: (v) => {
      openFails = v;
    },
    setEmbedNo: (v) => {
      embedNo = v;
      S.launchApp = v ? () => false : () => true;
    },
    setTabsMode: (v) => {
      tabsMode = v;
    },
  };
}

(async () => {
  // --- Flow 1: the create path, end to end. ---
  {
    const c = makeCtx({ step: "hello" });
    check("hello mounts: title, body, violet Continue", () => {
      assert.ok(c.S._presents.length >= 1, "at least one present");
      assert.ok(c.texts().includes("SEVYNOS"), "hello title");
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
    check("traverse writes onboardingStep sevynid and shows the ID intro", () => {
      assert.ok(
        c.settingsWrites.includes("sevyn settings set onboardingStep sevynid"),
        "step sevynid written",
      );
      assert.equal(c.settings.onboardingStep, "sevynid", "step flag is sevynid");
      assert.ok(c.texts().includes("Sevyn ID"), "ID title");
      assert.ok(c.texts().includes("Create a Sevyn ID"), "create path");
      assert.ok(c.texts().includes("Use your own email"), "own-email path");
      assert.ok(c.texts().includes("Sign in with an existing Sevyn ID"), "sign-in path");
      assert.ok(c.texts().includes("Set up later"), "skip present");
      assert.ok(c.texts().includes("Back"), "back present");
      assert.equal(c.beginCalls.length, 0, "no begin call on the intro");
    });
    c.tapText("Create a Sevyn ID");
    await checkAsync("create runs begin --create and reaches done", async () => {
      await c.waitFor("begin --create", () =>
        c.beginCalls.includes("sevyn id begin --create"),
      );
      await c.waitFor("done shows the handle", () =>
        c.texts().some((t) => t.includes(MOCK_HANDLE)),
      );
      assert.equal(c.beginCalls.length, 1, "one begin call");
      assert.equal(c.exchangeCalls.length, 1, "one exchange call");
      assert.equal(c.exchangeCalls[0].code, "mock-code-1", "the captured code");
      assert.equal(
        c.exchangeCalls[0].state,
        "test-state-1",
        "the state matches the begin",
      );
      assert.ok(c.texts().includes("Continue"), "done offers Continue");
    });
    c.tapText("Continue");
    c.tapText("Set up later");
    c.tapText("Continue");
    c.tapText("Continue");
    await checkAsync(
      "done Continue writes passcode; skip confirms handle on Ready",
      async () => {
        assert.ok(
          c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
          "step passcode written",
        );
        assert.equal(c.settings.onboardingStep, "ready", "step flag is ready");
        await c.waitFor("ready handle", () =>
          c.texts().some((t) => t.includes(MOCK_HANDLE)),
        );
        assert.ok(c.texts().includes("You are Ready"), "ready title");
        assert.ok(c.texts().includes("Get Started"), "start button");
      },
    );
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

  // --- Flow 2: sign-in runs begin WITHOUT --create. ---
  {
    const c = makeCtx({});
    c.tapText("Sign in with an existing Sevyn ID");
    await checkAsync("sign-in runs plain begin and reaches done", async () => {
      await c.waitFor("plain begin", () => c.beginCalls.includes("sevyn id begin"));
      assert.ok(
        !c.beginCalls.includes("sevyn id begin --create"),
        "no --create on the sign-in path",
      );
      await c.waitFor("done shows the handle", () =>
        c.texts().some((t) => t.includes(MOCK_HANDLE)),
      );
      assert.equal(c.exchangeCalls.length, 1, "one exchange call");
    });
  }

  // --- Flow 3: own-email is the SAME authorize request as create. ---
  {
    const c = makeCtx({});
    c.tapText("Use your own email");
    await checkAsync("own-email runs begin --create and reaches done", async () => {
      await c.waitFor("begin --create", () =>
        c.beginCalls.includes("sevyn id begin --create"),
      );
      await c.waitFor("done shows the handle", () =>
        c.texts().some((t) => t.includes(MOCK_HANDLE)),
      );
    });
  }

  // --- Flow 4: skip — "Set up later" reaches Ready with no begin. ---
  {
    const c = makeCtx({});
    check("skip reaches passcode with no begin call", () => {
      assert.ok(c.texts().includes("Sevyn ID"), "ID screen");
      c.tapText("Set up later");
      c.tapText("Set up later");
      c.tapText("Continue");
      c.tapText("Continue");
      assert.equal(c.beginCalls.length, 0, "no begin call on skip");
      assert.equal(c.exchangeCalls.length, 0, "no exchange call on skip");
      assert.ok(
        c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
        "step passcode written",
      );
      assert.equal(c.settings.onboardingStep, "ready", "step flag is ready");
      assert.ok(c.texts().includes("You are Ready"), "ready title");
      assert.ok(
        !c.texts().some((t) => t.indexOf("Signed in as ") === 0),
        "no handle line for a local account",
      );
    });
  }

  // --- Flow 5: offline — begin fails, then Try again restarts. ---
  {
    const c = makeCtx({ beginFails: true });
    c.tapText("Create a Sevyn ID");
    await checkAsync("begin failure shows the offline copy, not a dead end", async () => {
      await c.waitFor("offline copy", () =>
        c.texts().includes("You're offline — a Sevyn ID needs the internet"),
      );
      assert.ok(c.texts().includes("Try again"), "try again offered");
      assert.ok(c.texts().includes("Set up later"), "skip offered");
      assert.equal(c.exchangeCalls.length, 0, "no exchange on a failed begin");
    });
    c.setBeginFails(false);
    c.tapText("Try again");
    await checkAsync("try again restarts the flow and reaches done", async () => {
      await c.waitFor("second begin", () => c.beginCalls.length === 2);
      await c.waitFor("done shows the handle", () =>
        c.texts().some((t) => t.includes(MOCK_HANDLE)),
      );
    });
  }

  // --- Flow 6: webd down — open-tab fails, honest error. ---
  {
    const c = makeCtx({ openFails: true });
    c.tapText("Create a Sevyn ID");
    await checkAsync("webd-down failure shows the offline copy", async () => {
      await c.waitFor("offline copy", () =>
        c.texts().includes("You're offline — a Sevyn ID needs the internet"),
      );
      assert.ok(c.texts().includes("Try again"), "try again offered");
    });
    c.setOpenFails(false);
    c.tapText("Try again");
    await checkAsync("try again after a nav failure reaches done", async () => {
      await c.waitFor("second begin", () => c.beginCalls.length === 2);
      await c.waitFor("done shows the handle", () =>
        c.texts().some((t) => t.includes(MOCK_HANDLE)),
      );
    });
  }

  // --- Flow 7: Browser window refused — no blank wait, skip works. ---
  {
    const c = makeCtx({ embedNo: true, tabsMode: "authorize" });
    c.tapText("Create a Sevyn ID");
    await checkAsync("surface failure shows the failure + try again + skip", async () => {
      await c.waitFor("surface failure copy", () =>
        c
          .texts()
          .includes("The sign-in page couldn't be shown. Try again, or set up later."),
      );
      assert.ok(c.texts().includes("Try again"), "try again offered");
      assert.ok(c.texts().includes("Set up later"), "skip offered");
      assert.equal(c.exchangeCalls.length, 0, "no capture without the callback tab");
    });
    check("skip from the surface failure reaches Ready with no exchange", () => {
      c.tapText("Set up later");
      c.tapText("Set up later");
      c.tapText("Continue");
      c.tapText("Continue");
      assert.equal(c.exchangeCalls.length, 0, "no exchange on skip");
      assert.ok(
        c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
        "step passcode written",
      );
      assert.ok(c.texts().includes("You are Ready"), "ready title");
    });
  }

  // --- Flow 8: already signed in — handle + Continue, no paths. ---
  {
    const c = makeCtx({ signedInHandle: MOCK_HANDLE });
    check("already signed in shows the handle, not the three paths", () => {
      assert.ok(c.texts().some((t) => t.includes(MOCK_HANDLE)), "signed-in line");
      assert.ok(!c.texts().includes("Create a Sevyn ID"), "no create path");
      assert.ok(!c.texts().includes("Use your own email"), "no own-email path");
      assert.ok(
        !c.texts().includes("Sign in with an existing Sevyn ID"),
        "no sign-in path",
      );
      assert.equal(c.beginCalls.length, 0, "no begin call when signed in");
      assert.ok(c.texts().includes("Continue"), "continue offered");
    });
    await checkAsync(
      "signed-in Continue writes step 3 and Ready confirms the handle",
      async () => {
        c.tapText("Continue");
        c.tapText("Set up later");
        c.tapText("Continue");
        c.tapText("Continue");
        assert.ok(
          c.settingsWrites.includes("sevyn settings set onboardingStep passcode"),
          "step passcode written",
        );
        assert.ok(c.texts().includes("You are Ready"), "ready title");
        // The Ready handle is read in a passive effect on the step
        // change (the ID step writes it during the flow), so it lands
        // on the next tick, not synchronously.
        await c.waitFor("ready handle", () =>
          c.texts().some((t) => t.includes(MOCK_HANDLE)),
        );
      },
    );
  }

  // --- Flow 9: Back — intro to Hello, waiting to intro, flow stopped. ---
  {
    // tabsMode "authorize": the tab stays on the authorize page,
    // so no capture happens before Back — the wait below proves
    // the stopped flow's tabs poll never captures afterwards.
    const c = makeCtx({ tabsMode: "authorize" });
    check("back from the intro returns to Terms", () => {
      c.tapText("Back");
      assert.ok(c.texts().includes("Terms & Conditions"), "terms again");
    });
    c.tapSwitch();
    c.tapText("Continue");
    c.tapText("Create a Sevyn ID");
    await checkAsync(
      "back from waiting returns to the intro, flow stopped",
      async () => {
        await c.waitFor("waiting panel", () =>
          c.texts().some((t) => t.includes("private tab")),
        );
        assert.equal(c.beginCalls.length, 1, "one begin call");
        c.tapText("Back");
        await c.waitFor("intro paths again", () =>
          c.texts().includes("Create a Sevyn ID"),
        );
        assert.equal(c.beginCalls.length, 1, "no re-begin on back");
        // The tabs poll was cancelled by stop(): wait past its 1 s
        // tick and confirm no capture/exchange happened after Back.
        await sleep(1300);
        assert.equal(c.exchangeCalls.length, 0, "no exchange after back");
        assert.ok(
          c.texts().includes("Create a Sevyn ID"),
          "still on the intro after the wait",
        );
      },
    );
  }

  // --- Flow 10: resume — a power-off mid-flow re-opens the furthest step. ---
  {
    const c = makeCtx({ step: "sevynid" });
    check("resume on the ID step: no Hello, intro live", () => {
      assert.ok(
        !c.texts().includes("Welcome to SevynOS. Let's get you set up."),
        "no Hello",
      );
      assert.ok(c.texts().includes("Create a Sevyn ID"), "ID intro live");
    });
    const c2 = makeCtx({ step: "ready" });
    check("resume on Ready: no Hello, no ID intro", () => {
      assert.ok(
        !c2.texts().includes("Welcome to SevynOS. Let's get you set up."),
        "no Hello",
      );
      assert.ok(c2.texts().includes("You are Ready"), "ready title");
      assert.ok(!c2.texts().includes("Create a Sevyn ID"), "no ID intro");
    });
    const c3 = makeCtx({ step: "1" });
    check("stored legacy 1 opens passcode", () => {
      assert.ok(c3.texts().includes("Create a passcode"), "passcode again");
      assert.ok(!c3.texts().includes("Create a Sevyn ID"), "no ID intro");
    });
  }

  console.log(`${passed} checks passed`);
  // The shell bundle holds recurring timers (the tray clock tick, as
  // the real shell would — the host process lives forever), so the
  // Node event loop never drains on its own. Exit explicitly once
  // every check has passed; a thrown assertion above still fails the
  // run before this line is reached.
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
