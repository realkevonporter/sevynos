"use strict";
// End-to-end Node test for the built shell bundle (dist/shell.js).
// Loads the bundle with the mock Sevyn host and drives it like the real
// host would: mount -> present, pointer click on a dock tile -> LAUNCH
// + "Starting …" state, status push -> tray re-render, pointer move
// over the dock -> static hover highlight/tooltip. The wallpaper
// (default variant) and the desktop icons (/data/Desktop, canned)
// are asserted from the same mount. Dock tiles and desktop icons
// launch at release time and drag to reorder (gap unit 17, audit
// #20): the press arms the drag, moves past the 4px threshold lift
// the icon, and the release commits — so clicks here are press +
// release, and the order files (/data/.sevyn/dock-order.json,
// desktop-order.json) are stateful in the mock: a write round-trips
// through the next render's cat, the way a relaunch re-reads them.
//
// The mock's app list is extended to 13 apps (the 12 stock apps plus
// the M10 calls app under its working title). All 13 are default
// dock pins, and the permanent Launcher tile sits first
// (2027-01-01), so the dock shows 14 tiles. At the 1024px mock
// surface the 88px side margins (AI-launcher clearance,
// 2026-12-30) shrink 14 tiles to 45px.
//
// Run: node test/shell-e2e-test.js   (from v2/shell, after npm run build)
//
// About / Force Quit (PR 6) run in their own dialog bundle
// (dist/dialog.js), driven in separate vm contexts below — one per
// kind, the way the real host runs one process per dialog window.
// The shell checks prove the picks run `sevyn dialog`; the dialog
// checks prove the dialogs' content and buttons.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

global.Sevyn = require("../../rn/renderer/test/mock-sevyn");
// Expo vector icons (2026-12-22): tray/control glyphs are font
// text ops (family ionicons / material-community, private-use
// codepoint from the package glyphmap), not symbol PNG images.
const IONICONS_GLYPHS = require("../node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json");
const MCI_GLYPHS = require("../node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/MaterialCommunityIcons.json");
const glyphOp = (ops, family, name) => {
  const map = family === "ionicons" ? IONICONS_GLYPHS : MCI_GLYPHS;
  const ch = String.fromCodePoint(map[name]);
  return ops.find(
    (o) => o.type === "text" && o.family === family && o.text === ch,
  );
};
const hasGlyph = (ops, family, name) => !!glyphOp(ops, family, name);
// Hermes has no setTimeout-driven microtask queue issues here; the
// bundle only needs the globals the host provides.
global.queueMicrotask = global.queueMicrotask || ((fn) => Promise.resolve().then(fn));

// 13 apps: the mock's 12 stock apps + the M10 calls app (working
// title; main has 12 today, 13 once M10 lands).
const realListApps = Sevyn.listApps;
Sevyn.listApps = () => [
  ...realListApps(),
  {
    id: "calls",
    name: "Calls",
    version: "1.0.0",
    color: "#7c3aed",
    glyph: "V",
    system: false,
    protected: false,
    permissions: ["status.read"],
  },
];

// The shell reads its wallpaper + desktop icons through Sevyn.exec
// on render: canned answers so the wallpaper and desktop checks
// below drive the real paths (default style/color + two desktop
// entries). Installed before the bundle runs: the shell execs
// during mount.
// Icon orders (gap unit 17, audit #20): the shell persists the
// dock/desktop order in /data/.sevyn/*.json — stateful here so a
// reorder round-trips through the file on the next render, the way
// a relaunch re-reads it. The written arg is the shell's q()-quoted
// JSON; unescape it back before storing.
const orderFiles = {};
// Control Center (surface (i)): the mode setting is stateful here
// (like the wallpaper test's swap) so the segmented control's write
// round-trips; the volume SET records the call and simulates the
// statusd broadcast (the real SET broadcasts STATUS volume N, and
// the tray + panel re-render from it).
let modeSetting = "dark";
let accentSetting = "violet";
const volumeSets = [];
const brightnessSets = [];
let volumeMutedFromSetting = "0";
// File clipboard (clipboard fix 3): the `sevyn files clipboard`
// store, stateful here the way /data/.files-clipboard.json is on
// the device — `clipboard` reads it, `clipboard set …` writes one
// entry (the quoted-arg shape the desktop and Files send),
// `clipboard clear` empties it. The desktop re-reads it on every
// render, so the canned value below is what a Cut/Copy staged in
// another app looks like to it.
let clipboardFile = "empty";
// WiFi dropdown: the connect/disconnect/toggle commands the shell
// ran (recorded by the canned wifi answers above).
const wifiConnects = [];
// Lock keys (lock-screen follow-up): the `sevyn lock` engagements
// the shell ran (recorded so the lock-requested check can prove the
// chord engaged the lock). The mock answers success; the real
// no-passcode inertness (exit 1) is the sevyn.c verb's contract,
// proved by test-lock.py.
const lockExecs = [];
// When set, the next `sevyn net wifi connect` fails (a wrong/stale
// stored PSK) so the stored-credential failure path can be tested.
let wifiConnectFailNext = false;
let wifiRadioOn = true;
Sevyn._execHandler = (cmd) => {
  if (cmd === "sevyn lock") {
    lockExecs.push(cmd);
    return "0\n";
  }
  if (cmd === "sevyn settings get wallpaperStyle") return "0\nwallpaperStyle=default\n";
  if (cmd === "sevyn settings get wallpaperColor") return "0\nwallpaperColor=#090b11\n";
  if (cmd === "sevyn settings get accent") return "0\naccent=" + accentSetting + "\n";
  if (cmd.startsWith("sevyn settings set accent ")) {
    accentSetting = cmd.slice("sevyn settings set accent ".length);
    return "0\naccent=" + accentSetting + "\n";
  }
  if (cmd === "sevyn settings get mode") return "0\nmode=" + modeSetting + "\n";
  if (cmd.startsWith("sevyn settings set mode ")) {
    modeSetting = cmd.slice("sevyn settings set mode ".length);
    return "0\nmode=" + modeSetting + "\n";
  }
  if (cmd === "sevyn screenshot")
    return "0\npath=/data/photos/Screenshot 2026-12-12 at 6.09.06.png\n";
  if (cmd === "sevyn settings get volumeMutedFrom")
    return "0\nvolumeMutedFrom=" + volumeMutedFromSetting + "\n";
  if (cmd.startsWith("sevyn settings set volumeMutedFrom ")) {
    volumeMutedFromSetting = cmd.slice("sevyn settings set volumeMutedFrom ".length);
    return "0\nvolumeMutedFrom=" + volumeMutedFromSetting + "\n";
  }
  if (cmd.startsWith("sevyn brightness set ")) {
    const n = cmd.slice("sevyn brightness set ".length);
    brightnessSets.push(n);
    Sevyn._status.brightness = n;
    Sevyn._handlers.status({ key: "brightness", value: n });
    return "0\nbrightness=" + n + "\n";
  }
  if (cmd.startsWith("sevyn volume set ")) {
    const n = cmd.slice("sevyn volume set ".length);
    volumeSets.push(n);
    Sevyn._status.volume = n;
    Sevyn._handlers.status({ key: "volume", value: n });
    return "0\nvolume=" + n + "\n";
  }
  // WiFi dropdown: a live scan (Jamaica saved + connected, the
  // 5GEXT unsaved, xfinitywifi open), the saved list, the status,
  // and the connect/disconnect/toggle verbs. The connect calls are
  // recorded so the picks can prove which command ran (a known
  // network connects with no password argument; an unsaved secured
  // network connects with the password from the dialog).
  if (cmd === "sevyn net wifi scan")
    return "0\nJamaica\t-45\tsecured\twpa2\nJamaica_5GEXT\t-52\tsecured\twpa2\nxfinitywifi\t-60\topen\topen\n";
  if (cmd === "sevyn net wifi saved") return "0\nJamaica\n";
  if (cmd === "sevyn net wifi status")
    return wifiRadioOn
      ? "0\nstate: COMPLETED\nssid: Jamaica\naddress: 192.168.1.50\n"
      : "0\nstate: off\nssid: none\naddress: none\n";
  if (cmd.startsWith("sevyn net wifi connect ")) {
    wifiConnects.push(cmd);
    if (wifiConnectFailNext) {
      wifiConnectFailNext = false;
      return "1\nerror: association timed out (Jamaica)\n";
    }
    return "0\nconnected\n";
  }
  if (cmd === "sevyn net wifi disconnect") {
    wifiConnects.push(cmd);
    return "0\ndisconnected\n";
  }
  if (cmd === "sevyn net wifi off" || cmd === "sevyn net wifi on") {
    wifiConnects.push(cmd);
    wifiRadioOn = cmd === "sevyn net wifi on";
    return "0\nwifi: " + cmd.slice("sevyn net wifi ".length) + "\n";
  }
  // Onboarding gate (piece 2): the shell mounts first-run setup
  // unless onboardingCompleted is "1" (or the skip flag is on).
  // This harness drives the desktop, so the flag is set; the
  // QEMU m-onboarding-check drives the real flow.
  if (cmd === "sevyn settings get onboardingCompleted")
    return "0\nonboardingCompleted=1\n";
  if (cmd === "sevyn onboarding skip") return "0\nskip=0\n";
  // The desktop lists unquoted (fixed root); the Spotlight walk
  // quotes via quoteArg (#407) — the mock must answer both forms,
  // or the walk sees an empty dir and finds no file rows.
  if (
    cmd === "sevyn files list /data/Desktop" ||
    cmd === 'sevyn files list "/data/Desktop"'
  )
    return "0\nd Photos\nf Notes.txt\n";
  // File clipboard (clipboard fix 3): the stateful store above.
  if (cmd === "sevyn files clipboard") return "0\n" + clipboardFile + "\n";
  if (cmd.startsWith("sevyn files clipboard set ")) {
    const m = cmd.match(
      /^sevyn files clipboard set (cut|copy) "([^"]+)" "([^"]+)" (file|directory)$/,
    );
    if (m) {
      clipboardFile = JSON.stringify({
        kind: m[1],
        sourcePath: m[2],
        sourceName: m[3],
        sourceKind: m[4],
      });
    }
    return "0\nset\n";
  }
  if (cmd === "sevyn files clipboard clear") {
    clipboardFile = "empty";
    return "0\ncleared\n";
  }
  // Menu bar + system menu (M5): canned About data — the GF65's
  // shape, so the About popup's parsing is proven end to end
  // (real DMI/proc files, read through `sevyn files cat`).
  if (cmd === "sevyn files cat /proc/cpuinfo")
    return "0\nprocessor\t: 0\nmodel name\t: Intel(R) Core(TM) i7-10750H CPU @ 2.60GHz\n";
  if (cmd === "sevyn files cat /proc/meminfo")
    return "0\nMemTotal:       16384000 kB\nMemFree:         123456 kB\n";
  if (cmd === "sevyn files cat /sys/class/dmi/id/product_name")
    return "0\nGF65 Thin 10UE\n";
  if (cmd === "sevyn files cat /sys/class/dmi/id/product_version") return "0\nREV:1.0\n";
  if (cmd === "sevyn files cat /sys/class/dmi/id/product_serial")
    return "0\nK123456789\n";
  if (cmd === "sevyn files cat /sys/class/drm/card0/device/vendor") return "0\n0x8086\n";
  if (cmd === "sevyn files cat /sys/class/drm/card0/device/device") return "0\n0x9bc4\n";
  if (cmd === "sevyn files volumes")
    return "0\n/\tSevynOS\t0\t512110190592\t400000000000\n";
  if (cmd === "sevyn files cat /usr/share/sevyn/os-version") return "0\n0.2.0\n";
  if (cmd.startsWith("sevyn files cat /data/.sevyn/")) {
    const p = cmd.slice("sevyn files cat ".length);
    return "0\n" + (p in orderFiles ? orderFiles[p] + "\n" : "");
  }
  if (cmd.startsWith("sevyn files write /data/.sevyn/")) {
    const m = cmd.match(/^sevyn files write (\S+) "(.*)"$/);
    if (m) orderFiles[m[1]] = m[2].replace(/\\"/g, '"');
    return "0\nwrote\n";
  }
  if (cmd.startsWith("sevyn files mkdir ")) return "0\ncreated\n";
  if (cmd.startsWith("sevyn files write ")) return "0\nwrote\n";
  // AI sidebar (phase 3): stateful CHAT. CHAT NEW opens chat-1; a
  // turn on chat-1 returns the mock's TEXT + counts for that
  // message; CHAT END closes it. The second turn's answer references
  // the first (memory across turns) — the daemon would carry the
  // history; here the mock routes on the message, like mock-muse.js
  // does in the guest. The TEXT is the daemon's escaped form (no
  // newlines in these answers, so nothing to unescape).
  if (cmd === "sevyn ai chat new") return "0\nOK chat=chat-1\n";
  if (cmd === "sevyn ai chat end chat-1") return "0\nOK chat ended chat-1\n";
  // Quick Ask (redesign §8): the one-shot ask, same reply shape as
  // a chat turn (counts + TEXT) — the popover shows the prose.
  if (cmd === "sevyn ai ask list the installed apps")
    return (
      "0\nOK backend=muse-ai allowed=1 denied=0 failed=0 text=You have 15 " +
      "apps installed — Terminal, Files, Music, and 12 more.\n"
    );
  if (cmd.startsWith("sevyn ai chat chat-1 ")) {
    const msg = cmd.slice("sevyn ai chat chat-1 ".length);
    if (msg === "which ones can play music")
      return (
        "0\nOK backend=muse-ai allowed=0 denied=0 failed=0 text=Just Music " +
        "— it’s the only audio player installed.\n"
      );
    return (
      "0\nOK backend=muse-ai allowed=1 denied=0 failed=0 text=You have 15 " +
      "apps installed — Terminal, Files, Music, and 12 more.\n"
    );
  }
  // In-call dialog (notifications): the call + room reads the
  // dialog uses to resolve the caller name for the canned call.
  if (cmd === "sevyn comms calls")
    return (
      '0\n{"ok":true,"calls":[{"callId":"call-incall-1",' +
      '"roomId":"!dm-call:test.local","peer":"@jordan:sevynid.com",' +
      '"video":false,"direction":"incoming","state":"connected",' +
      '"media":"none"}]}\n'
    );
  if (cmd === "sevyn comms rooms")
    return (
      '0\n{"rooms":[{"roomId":"!dm-call:test.local","name":"Jordan",' +
      '"encrypted":false,"members":["@jordan:sevynid.com"],' +
      '"lastMessage":null}]}\n'
    );
  // Notifications: the intake-side manifest check for the developer
  // post test — Messages declares the notifications permission here
  // (Notes does not, so a post from it is dropped).
  if (cmd === "sevyn files cat /var/lib/sevyn/apps/messages/manifest.json")
    return '0\n{"id":"messages","permissions":["notifications"]}\n';
  return "0\n";
};

// AI overlay (P9a): the sidebar lives in the overlay process, not
// the shell — the shell bundle never renders it, so the sidebar
// checks below drive the overlay bundle (dist/ai-overlay.js) in
// its own vm context with its own Sevyn mock, the way the real
// host runs it as a second process. The two mocks share the exec
// handler (the AI chat answers are canned there) but have separate
// presents, logs, and handlers; status is copied across by the
// test (the real statusd broadcasts to both processes). The
// overlay's async turns resolve through the same flush() timers
// — a timer in this context drains the other context's
// microtasks too. A fresh mock instance: require caches, so a
// second require would return the shell's mock; the mock source
// is evaluated in the new context instead (it has no requires,
// only module.exports).
const overlayMockSrc = fs.readFileSync(
  path.join(__dirname, "..", "..", "rn", "renderer", "test", "mock-sevyn.js"),
  "utf8",
);
const overlayBundleSrc = fs.readFileSync(
  path.join(__dirname, "..", "dist", "ai-overlay.js"),
  "utf8",
);
const overlaySandbox = {
  module: { exports: {} },
  console,
  queueMicrotask: global.queueMicrotask,
  setTimeout,
  clearTimeout,
  // No setInterval/clearInterval — see makeDialogContext.
};
vm.createContext(overlaySandbox);
vm.runInContext(overlayMockSrc, overlaySandbox, { filename: "mock-sevyn.js" });
const overlaySevyn = overlaySandbox.module.exports;
// The overlay bundle reads the global Sevyn (its own mock).
overlaySandbox.Sevyn = overlaySevyn;
// The AI chat answers are canned in the shell's exec handler;
// share it so the overlay's turns get the same answers. (The
// handler only returns canned strings for the AI commands; the
// EXEC log lands in the overlay mock's own _logs, which the AI
// checks below assert on.)
overlaySevyn._execHandler = Sevyn._execHandler;
// The overlay's presents / logs / handlers (its own mock).
const lastOverlayPresent = () =>
  overlaySevyn._presents[overlaySevyn._presents.length - 1];
const overlayTexts = (ops) => ops.filter((o) => o.type === "text").map((o) => o.text);
// Copy a status key to the overlay and fire its broadcast, the
// way statusd would. (The shell's setStatus only reaches the
// shell's own subscribers; the overlay is a second process.)
const setOverlayStatus = (key, value) => {
  overlaySevyn._status[key] = value;
  overlaySevyn._handlers.status({ key, value });
};
// Mirror a status key back to the shell (the overlay's Close SETs
// ai.overlay=closed in its own process; the shell's button only
// comes back when the shell's snapshot sees it).
const setShellStatus = (key, value) => {
  Sevyn._status[key] = value;
  Sevyn._handlers.status({ key, value });
};
// Overlay pointer / key drivers (the sidebar's input is autoFocus
// there, so key events go to the overlay's handler, not the shell's).
const tapOverlay = (rect) => {
  overlaySevyn._handlers.pointer({
    type: "button",
    x: rect.x + 2,
    y: rect.y + 2,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
};
const typeOverlay = (text) => {
  for (const ch of text) {
    const [code, shift] = KEY_FOR[ch];
    overlaySevyn._handlers.key({ key: code, pressed: true, shift });
  }
};
const pressEnterOverlay = () => {
  overlaySevyn._handlers.key({ key: 28, pressed: true });
};
// Shell-side key drivers (the Quick Ask input is autoFocus in the
// shell, so key events go to the shell's handler, not the overlay's).
const typeShell = (text) => {
  for (const ch of text) {
    const [code, shift] = KEY_FOR[ch];
    Sevyn._handlers.key({ key: code, pressed: true, shift });
  }
};
const pressEnterShell = () => {
  Sevyn._handlers.key({ key: 28, pressed: true });
};
const pressEscapeShell = () => {
  Sevyn._handlers.key({ key: 1, pressed: true });
};
const pressEscapeOverlay = () => {
  overlaySevyn._handlers.key({ key: 1, pressed: true });
};

// Press-and-hold the AI button: the press arms the hold timer and
// the release decides tap vs hold, so a hold is press + a 600ms
// wait (past the 500ms threshold) with no release yet.
const holdAiButton = async () => {
  tap(aiButtonRect(lastPresent().ops));
  await new Promise((r) => setTimeout(r, 600));
  await flush();
};
// The Quick Ask popover rect (320x160, the edge-ring outer box).
const quickAskRect = (ops) =>
  ops.find((o) => o.type === "rect" && o.w === 320 && o.h === 160);
// The tap-outside underlay: the only full-surface transparent hit
// rect (the desktop surface paints a background; the underlay is
// the #00000000 rect the renderer emits for a background-less
// pressable).
const quickAskUnderlayRect = (ops) => {
  const hits = ops.filter(
    (o) =>
      o.type === "rect" &&
      o.w === 1024 &&
      o.h === 768 &&
      o.color === "#00000000" &&
      o.nodeId != null &&
      o.nodeId >= 0,
  );
  return hits[hits.length - 1];
};

// Dialog client (PR 6): About / Force Quit live in their own host
// process as a real toplevel window, not in the shell — so the
// dialog checks below drive the dialog bundle (dist/dialog.js) in
// its own vm context per kind, the way the overlay checks drive
// ai-overlay.js. One context per kind (the real host runs one
// process per dialog open): appId sevyn-about renders About,
// sevyn-force-quit renders Force Quit. The contexts are created
// with the dialog window's size (400x560) and the shell's exec
// handler (the canned GF65 About data); they mount at eval time,
// before any check mutates the mode setting (dark at startup).
const dialogBundleSrc = fs.readFileSync(
  path.join(__dirname, "..", "dist", "dialog.js"),
  "utf8",
);
const makeDialogContext = (appId, permissions) => {
  const sandbox = {
    module: { exports: {} },
    console,
    queueMicrotask: global.queueMicrotask,
    setTimeout,
    clearTimeout,
    // NO setInterval/clearInterval: model the real host's timer
    // surface (sevyn-rn-host.cc installTimers historically
    // installed setTimeout/clearTimeout only). Passing Node's
    // setInterval here masked nightly 7f8f426, where the shell
    // called setInterval in a mount effect, threw with no error
    // boundary above it, and every click on the device went
    // dead. The host now installs setInterval too, but shell
    // code must not depend on it — this harness proves that.
  };
  vm.createContext(sandbox);
  vm.runInContext(overlayMockSrc, sandbox, { filename: "mock-sevyn.js" });
  const dialogSevyn = sandbox.module.exports;
  // The dialog bundle reads the global Sevyn (its own mock).
  sandbox.Sevyn = dialogSevyn;
  dialogSevyn.appId = appId;
  dialogSevyn.width = 400;
  dialogSevyn.height = 560;
  dialogSevyn._execHandler = Sevyn._execHandler;
  // Model the real host's status gate (sevyn-rn-host.cc): without
  // status.read, getStatus() returns {} and no status subscriber
  // ever runs, so the dialog sees an empty snapshot. The spawn
  // permissions below must match the `sevyn dialog` spawn in
  // sevyn.c — the incall checks fail if the dialog is ever spawned
  // without the permission it needs. That is exactly the bug the
  // sevyn.c fix closes (the mock used to return the snapshot
  // unconditionally, so the e2e was green while the device was not).
  const dialogPermissions = permissions || ["cli.exec"];
  const realGetStatus = dialogSevyn.getStatus.bind(dialogSevyn);
  dialogSevyn.getStatus = () =>
    dialogPermissions.includes("status.read") ? realGetStatus() : {};
  return { sevyn: dialogSevyn, sandbox };
};
const aboutDialog = makeDialogContext("sevyn-about");
const forceQuitDialog = makeDialogContext("sevyn-force-quit");
const aboutSevyn = aboutDialog.sevyn;
const forceQuitSevyn = forceQuitDialog.sevyn;
// Boot lock (P4, D-L1): a fresh shell mount in its own vm context
// (one process per mount on the real host), with the passcode +
// lockAtBoot answers canned. The mock's execAsync resolves via
// exec and records nothing, so the wrapper records the engages
// the mount fires. The idle poll arms a 30 s timer in the context
// (unref'd by the triggers module, like the tray clock) — it never
// fires inside this test.
const makeBootLockContext = (passcode, lockAtBoot) => {
  const sandbox = {
    module: { exports: {} },
    console,
    queueMicrotask: global.queueMicrotask,
    setTimeout,
    clearTimeout,
    // NO setInterval/clearInterval: model the real host's timer
    // surface (sevyn-rn-host.cc installTimers historically
    // installed setTimeout/clearTimeout only). Passing Node's
    // setInterval here masked nightly 7f8f426, where the shell
    // called setInterval in a mount effect, threw with no error
    // boundary above it, and every click on the device went
    // dead. The host now installs setInterval too, but shell
    // code must not depend on it — this harness proves that.
  };
  vm.createContext(sandbox);
  vm.runInContext(overlayMockSrc, sandbox, { filename: "mock-sevyn.js" });
  const bootSevyn = sandbox.module.exports;
  sandbox.Sevyn = bootSevyn;
  bootSevyn.width = 1920;
  bootSevyn.height = 1080;
  bootSevyn._execHandler = (cmd) => {
    if (cmd === "sevyn lock status") return "0\npasscode: " + passcode + "\n";
    if (cmd === "sevyn settings get lockAtBoot")
      return "0\nlockAtBoot=" + lockAtBoot + "\n";
    if (cmd === "sevyn settings get onboardingCompleted")
      return "0\nonboardingCompleted=1\n";
    if (cmd === "sevyn onboarding skip") return "0\nskip=0\n";
    return "0\n";
  };
  bootSevyn.execAsyncCalls = [];
  const realExecAsync = bootSevyn.execAsync.bind(bootSevyn);
  bootSevyn.execAsync = (cmd) => {
    bootSevyn.execAsyncCalls.push(cmd);
    return realExecAsync(cmd);
  };
  vm.runInContext(bundle, sandbox, { filename: "shell.js" });
  return bootSevyn;
};
// In-call dialog (notifications): the same dialog bundle, appId
// sevyn-incall. The mock has no subscribeComms (the CORE agent
// owns that mock addition), so the test stubs it on this instance
// — the dialog typeof-guards it, and the stub lets the call-ended
// auto-close be driven here. The status key is preset before the
// bundle mounts, the way the overlay SETs it before launching the
// dialog. A factory, not one context: the call-ended check closes
// its dialog, so the End-call check mounts a fresh one.
const INCALL_CALL_ID = "call-incall-1";
const makeInCallContext = () => {
  // The spawn permissions must match `sevyn dialog incall` in
  // sevyn.c (cli.exec,status.read): the dialog reads the call id
  // from the calls.activeCall status key, and the host returns an
  // empty snapshot without status.read.
  const { sevyn, sandbox } = makeDialogContext("sevyn-incall", [
    "cli.exec",
    "status.read",
  ]);
  sevyn._status["calls.activeCall"] = INCALL_CALL_ID;
  sevyn._commsHandler = null;
  sevyn.subscribeComms = (fn) => {
    sevyn._commsHandler = fn;
    return () => {
      sevyn._commsHandler = null;
    };
  };
  return { sevyn, sandbox };
};
const incallDialog = makeInCallContext();
const incallSevyn = incallDialog.sevyn;
const lastDialogPresent = (dialogSevyn) =>
  dialogSevyn._presents[dialogSevyn._presents.length - 1];
const dialogTexts = (ops) => ops.filter((o) => o.type === "text").map((o) => o.text);
// Dialog pointer driver (the button press; dialogs have no
// release-time actions, so press alone is the tap).
const tapDialog = (dialogSevyn, rect) => {
  dialogSevyn._handlers.pointer({
    type: "button",
    x: rect.x + 2,
    y: rect.y + 2,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
};

const bundle = fs.readFileSync(path.join(__dirname, "..", "dist", "shell.js"), "utf8");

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

const lastPresent = () => Sevyn._presents[Sevyn._presents.length - 1];
// The AI button is a 56px square pressable (see AiButton.tsx) in the
// same bottom band as the (now also 56px) dock tiles, so the tile
// filter keys on the dock icon image instead of size.
const AI_BUTTON_SIZE = 56;
// Tile pressables, left to right. The tray's pressables (the
// control icon, M5 — the Power button is gone) live in the top
// tray (y < 32); the dock tiles are below it, so the y filter
// keeps them out of the count.
// Dock tiles are the only SQUARE pressables down here: the desktop
// "New folder" / "New text file" actions are 132x34 and the desktop
// icons are 104x92, so the square filter keeps them out too (and the
// 6x6 running dots are excluded by the size floor).
const tiles = (ops) => {
  // Slice 1: resting dock tiles are 56px, same as the AI button,
  // so size no longer separates them — a dock tile is the square
  // pressable whose slot center carries a dock icon image op.
  // The icon face paints at 112% of the tile (readable-icons
  // pass), centered on the slot, so match by center, not rect.
  const icons = ops.filter(
    (o) =>
      o.type === "image" &&
      typeof o.asset === "string" &&
      o.asset.startsWith("/usr/share/sevyn/shell/icons/") &&
      !o.asset.includes("/symbols/"),
  );
  return ops
    .filter(
      (o) =>
        o.nodeId != null &&
        o.nodeId >= 0 &&
        o.type === "rect" &&
        o.y >= 32 &&
        o.w === o.h &&
        o.w > 10 &&
        icons.some(
          (im) =>
            Math.abs(im.x + im.w / 2 - (o.x + o.w / 2)) <= 2 &&
            // Bottom-anchored face: the icon's bottom sits a few
            // px below the slot's (112% face). Hover never resizes
            // the face, so this relationship is constant.
            im.y + im.h - (o.y + o.h) >= 0 &&
            im.y + im.h - (o.y + o.h) <= 8,
        ),
    )
    .sort((a, b) => a.x - b.x);
};
// The AI button rect (56x56 square pressable, bottom-right) and the
// sidebar panel rect (the only #1F2937 rect at its width — the dark
// surface; the header shares the fill, so the first match may be the
// header, which only exists while the sidebar is open).
const aiButtonRect = (ops) =>
  ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      o.w === AI_BUTTON_SIZE &&
      o.h === AI_BUTTON_SIZE,
  );
const sidebarRect = (ops, width) =>
  ops.find((o) => o.type === "rect" && o.w === width && o.color === "#1F2937");
// A pressable rect containing the centre of a text op (the sidebar
// header buttons are text pressables — the test finds the text, then
// its pressable). Text ops carry x/y/w/h; the smallest containing
// nodeId rect is the pressable (panels and rows are Views, nodeId -1).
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
  assert.ok(hit, "pressable for " + label);
  return hit;
};
const tap = (rect) => {
  Sevyn._handlers.pointer({
    type: "button",
    x: rect.x + 2,
    y: rect.y + 2,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
};
// A release at a point (the button-up the host reports against the
// node the press started on). Dock tiles and desktop icons launch
// at release time (gap unit 17), so a click on one is press +
// release — a press alone arms the drag and launches nothing.
const release = (rect, x, y) => {
  Sevyn._handlers.pointer({
    type: "button",
    x: x !== undefined ? x : rect.x + 2,
    y: y !== undefined ? y : rect.y + 2,
    button: 1,
    pressed: false,
    nodeId: rect.nodeId,
  });
};
const click = (rect) => {
  tap(rect);
  release(rect);
};
// Let the reconciler flush: a direct handler fire (a shell-registered
// onMenuPick/onFocusChanged, not one of the renderer's own handlers)
// schedules React work that nothing flushes until the next tick —
// the renderer's own handlers flush synchronously, these do not.
const tick = () => new Promise((r) => setTimeout(r, 0));
// A press at an exact point (the slider needs the press position —
// the value comes from the x). The nodeId is the hit rect's, so the
// renderer routes the press to it.
const pressAt = (rect, x, y) => {
  Sevyn._handlers.pointer({
    type: "button",
    x,
    y,
    button: 1,
    pressed: true,
    nodeId: rect.nodeId,
  });
};
// Pointer motion (the real Wayland host forwards it as "motion").
const moveTo = (x, y) => {
  Sevyn._handlers.pointer({ type: "motion", x, y });
};
// Let the microtask queue + state flush settle (the sidebar's ask
// resolves a Promise, then re-renders).
const flush = async (n = 3) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
// Key helpers (evdev codes; the renderer's US keymap) — the subset
// for "list the installed apps" plus the letters the second turn
// ("which ones can play music") needs, copied from app-e2e-test.js.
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
function type(text) {
  for (const ch of text) {
    const [code, shift] = KEY_FOR[ch];
    Sevyn._handlers.key({ key: code, pressed: true, shift });
  }
}
function pressEnter() {
  Sevyn._handlers.key({ key: 28, pressed: true });
}
// Desktop icon pressables (104x92), left to right. The old desktop
// action pressables (132x34, "New folder" / "New text file") are
// gone — gap unit 11 moved them into the right-click menu — so
// desktopActions now only ever asserts their absence.
const desktopItems = (ops) =>
  ops
    .filter(
      (o) =>
        o.nodeId != null &&
        o.nodeId >= 0 &&
        o.type === "rect" &&
        o.w === 104 &&
        o.h === 92,
    )
    .sort((a, b) => a.x - b.x);
const desktopActions = (ops) =>
  ops
    .filter(
      (o) =>
        o.nodeId != null &&
        o.nodeId >= 0 &&
        o.type === "rect" &&
        o.w === 132 &&
        o.h === 34,
    )
    .sort((a, b) => a.x - b.x);
// Running dots are the white 6x6 rects; every tile also carries a
// transparent 6x6 spacer so columns stay aligned.
const runningDots = (ops) =>
  ops.filter((o) => o.type === "rect" && o.w === 4 && o.h === 4 && o.color === "#ffffff");
// The monogram letter inside each tile rect, left to right —
// identifies which app a tile is after a reorder. (The mock lays
// text out from its container's left edge, so a tile's monogram
// sits at the tile's left + half a glyph; a floating tile's
// monogram lands in the spacer gap, never inside a row tile.)
const tileGlyphs = (ops) =>
  tiles(ops).map((t) => {
    const g = ops.find(
      (o) =>
        o.type === "text" &&
        o.text.length === 1 &&
        o.x + o.w / 2 >= t.x &&
        o.x + o.w / 2 < t.x + t.w &&
        o.y + o.h / 2 >= t.y &&
        o.y + o.h / 2 < t.y + t.h,
    );
    return g ? g.text : "?";
  });
// The label inside each desktop icon rect, left to right. (The
// monogram is a single char; the label is the longer text.)
const desktopNames = (ops) =>
  desktopItems(ops).map((it) => {
    const names = ops.filter(
      (o) =>
        o.type === "text" &&
        o.text.length > 1 &&
        o.x >= it.x &&
        o.x + o.w <= it.x + it.w &&
        o.y >= it.y &&
        o.y + o.h <= it.y + it.h,
    );
    return names.length > 0 ? names[0].text : "?";
  });

// Desktop right-click (M6: Genesis-drawn menus): drive a
// right-button press (0x111) at a presented rect, and read the
// menu back from the mock's recorded openMenu call — the menu
// itself is Genesis-drawn, so no panel is presented here (the
// 220-wide #1F2937 rect below is the negative assertion: nothing
// shell-drawn). A pick is fired through the mock's menuPick
// handler (as the real host would on a bridge menu-picked event),
// a dismiss through menuDismiss.
// The desktop surface is the plain View behind the icons — its
// transparent hit rect spans the surface width (1024). The mock
// lays the main area out at height 0 (its flex quirk — see the
// hover check), so the rect is 1024x0 here; the renderer still
// dispatches by nodeId, which is what this test proves, and the
// real host lays the surface out full-height (proven on-device).
const desktopSurfaceRect = (ops) => {
  const rect = ops.find(
    (o) =>
      o.type === "rect" &&
      o.color === "#00000000" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      o.w === 1024,
  );
  assert.ok(rect, "desktop surface hit rect found");
  return rect;
};
const rightClickRect = (rect, x, y) => {
  Sevyn._handlers.pointer({
    type: "button",
    x,
    y,
    button: 0x111,
    pressed: true,
    nodeId: rect.nodeId,
  });
};
const findMenuPanel = (ops) =>
  ops.find((o) => o.type === "rect" && o.color === "#1F2937" && o.w === 220);
// The last Genesis menu open (the mock records every openMenu
// call): {items, x, y} for an inline context menu, {menu, x, y}
// for a registered menu (the system menu, M5).
const lastOpenMenuCall = () => Sevyn._openMenuCalls[Sevyn._openMenuCalls.length - 1];
// Fire a Genesis menu-picked / menu-dismissed event for an inline
// context menu, as the real host would on a bridge event. The
// caller awaits tick() after a pick whose action re-renders.
const fireMenuPick = (item) => Sevyn._handlers.menuPick({ menu: "inline", item });
const fireMenuDismiss = () => Sevyn._handlers.menuDismiss({ menu: "inline" });
// A synchronous flush after a direct menuPick/menuDismiss fire:
// those handlers are shell-registered (not the renderer's own), so
// their React work only flushes on the next tick — an Esc key event
// goes through the renderer's own handleKey, which flushes +
// presents synchronously. Esc is a no-op here: no shell menu owns
// keys any more (Genesis owns menu keys), and it only clears the
// focus ring.
const flushSync = () => {
  Sevyn._handlers.key({ key: 1, pressed: true });
};
// Control Center (surface (i)): the panel is the 320-wide rect
// in the top-bar glass edge colour (tokens.topbar.glass.edge:
// #ffffff0d dark, #00000014 light) — the width alone also matches
// an unrelated 320-wide overlay rect, so the colour pins it.
const findControlPanel = (ops) =>
  ops.find(
    (o) =>
      o.type === "rect" &&
      o.w === 320 &&
      (o.color === "#ffffff0d" || o.color === "#00000014"),
  );
const controlPanelTexts = (ops) => {
  const panel = findControlPanel(ops);
  assert.ok(panel, "control center panel presented");
  return ops
    .filter(
      (o) =>
        o.type === "text" &&
        o.x >= panel.x &&
        o.x < panel.x + panel.w &&
        o.y >= panel.y &&
        o.y < panel.y + panel.h,
    )
    .map((o) => o.text);
};
// The control icon in the tray (28x28 hit area, 20x20 symbol): the
// smallest hit rect containing the symbol's centre is its Pressable.
const trayControlRect = (ops) => {
  const img = glyphOp(ops, "ionicons", "options-outline");
  assert.ok(img, "control center icon in tray");
  const cx = img.x + img.w / 2;
  const cy = img.y + img.h / 2;
  return smallestRectAt(ops, cx, cy);
};
const openControlCenter = () => {
  click(trayControlRect(lastPresent().ops));
  const after = lastPresent();
  assert.ok(findControlPanel(after.ops), "panel opens on icon tap");
  return after;
};
// The WiFi icon in the tray (20x14 symbol, in the wifi Pressable):
// the smallest hit rect containing the symbol's centre is its
// Pressable — the tray-wifi testID's rect. Tapping it runs the live
// scan (execAsync) and opens the Genesis inline menu, so the open
// needs a flush for the Promise.all + re-render to settle.
const trayWifiRect = (ops) => {
  const img = glyphOp(ops, "ionicons", "wifi");
  assert.ok(img, "wifi icon in tray");
  const cx = img.x + img.w / 2;
  const cy = img.y + img.h / 2;
  return smallestRectAt(ops, cx, cy);
};
const openWifiDropdown = async () => {
  const opensBefore = Sevyn._openMenuCalls.length;
  click(trayWifiRect(lastPresent().ops));
  await flush();
  const call = Sevyn._openMenuCalls[Sevyn._openMenuCalls.length - 1];
  assert.ok(call, "wifi menu opened");
  assert.equal(
    Sevyn._openMenuCalls.length,
    opensBefore + 1,
    "one openMenu call for the wifi tap",
  );
  return call;
};
// The segmented control's segments (surface (i)): find the segment
// Pressable for a label. pressableAtText can't be used here — the
// mock lays the dock pill at y=32 (the main area's height-0 quirk),
// so a 64px dock tile overlaps the panel's top row and wins the
// smallest-rect pick; the segment is 28px tall (tokens.controlCenter
// .segmentedHeight 32 minus the container's 2px padding on each
// side), the tile is 64px, so the height pins it. On-device the dock
// is at the bottom and there is no overlap.
const segmentRect = (ops, label) => {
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
        o.h === 28 &&
        cx >= o.x &&
        cx < o.x + o.w &&
        cy >= o.y &&
        cy < o.y + o.h,
    )
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
  assert.ok(hit, "segment pressable for " + label);
  return hit;
};
// The volume track Pressable (surface (i)): the only 56px-tall
// pressable inside the panel — the brightness track is a plain View
// (no hit rect), the segments are 28px, and the dock tiles that
// overlap the panel's top in the mock are 64px. Returns the track
// rect (its centre y is the row centre) and the track-left from the
// panel rect (the component's geometry constant: panel + 1 ring +
// 12 padding + 64 label + 8 gap).
const volumeTrack = (ops) => {
  const panel = findControlPanel(ops);
  assert.ok(panel, "control center panel presented");
  const track = ops.find(
    (o) =>
      o.type === "rect" &&
      o.nodeId != null &&
      o.nodeId >= 0 &&
      o.h === 56 &&
      o.w > 100 &&
      o.x >= panel.x &&
      o.x < panel.x + panel.w &&
      o.y >= panel.y &&
      o.y < panel.y + panel.h,
  );
  assert.ok(track, "volume track pressable present");
  return {
    track,
    trackLeft: panel.x + 85,
    rowY: track.y + track.h / 2,
  };
};
const smallestRectAt = (ops, x, y) => {
  let best = null;
  for (const o of ops) {
    if (o.type !== "rect" || o.nodeId == null || o.nodeId < 0) continue;
    if (x < o.x || x >= o.x + o.w || y < o.y || y >= o.y + o.h) continue;
    if (!best || o.w * o.h < best.w * best.h) best = o;
  }
  assert.ok(best, `hit rect at (${x},${y}) found`);
  return best;
};
// Launcher (P3): the tray search icon (20x20 symbol, in the
// tray-search Pressable next to WiFi, before the Control Center
// button): the smallest hit rect containing the symbol's centre is
// its Pressable. The input is found by its placeholder text (the
// mock draws a TextInput's placeholder when empty, its value when
// typed).
const traySearchRect = (ops) => {
  const img = ops.find((o) => o.type === "image" && o.asset.endsWith("search.png"));
  assert.ok(img, "search icon in tray");
  const cx = img.x + img.w / 2;
  const cy = img.y + img.h / 2;
  return smallestRectAt(ops, cx, cy);
};
const launcherTexts = (ops) => ops.filter((o) => o.type === "text").map((o) => o.text);
const launcherOpen = (ops) =>
  launcherTexts(ops).includes("Search apps, files, and more…");
const openLauncherViaTray = () => {
  click(traySearchRect(lastPresent().ops));
  assert.ok(launcherOpen(lastPresent().ops), "launcher opens on tray search tap");
};
const pressCmdSpace = () => {
  Sevyn._handlers.key({ key: 57, pressed: true, super: true });
};
// Fire a Genesis launcher-requested event, as the real host would
// on a bridge event (C10 follow-up, Genesis #64): the compositor
// swallows Cmd+Space wherever focus is. The caller awaits flush()
// after firing — the handler is shell-registered, so its React
// work only flushes on the next tick (see flushSync above).
const fireLauncherRequested = () => {
  Sevyn._handlers.launcherRequested();
};
// Fire a Genesis lock-requested event, as the real host would on a
// bridge event (gap unit 19): the compositor swallows a lock chord
// wherever focus is. The shell has no lock screen yet (unit 33), so
// the handler only logs — the test proves the event reaches the
// shell's handler.
const fireLockRequested = () => {
  Sevyn._handlers.lockRequested();
};
// Fire a Genesis screenshot-requested event (gap unit 24: Print)
// and volume-key events (gap unit 25: XF86 keys), as the real host
// would on the bridge events.
const fireScreenshotRequested = () => {
  Sevyn._handlers.screenshotRequested();
};
const fireVolumeKey = (key) => {
  Sevyn._handlers.volumeKey(key);
};
const fireBrightnessKey = (key) => {
  Sevyn._handlers.brightnessKey(key);
};
// Click the launcher's search field to focus it: tapping another
// Pressable (the tray icon, the mode toggle) moves keyboard focus
// off the input, and only a tap on the field itself — or a fresh
// mount's autoFocus — puts it back (the wifi password test does
// the same re-tap). The field is found by its own hit rect (48
// high, wider than 500): the placeholder text's centre is NOT a
// safe click point in the mock — the dock tiles overlap the panel
// band there and win the smallest-rect pick.
const focusLauncherSearch = () => {
  const ops = lastPresent().ops;
  const input = ops.find(
    (o) =>
      o.type === "rect" && o.nodeId != null && o.nodeId >= 0 && o.h === 48 && o.w > 500,
  );
  assert.ok(input, "launcher search input hit rect present");
  click(input);
};
const pressEsc = () => {
  Sevyn._handlers.key({ key: 1, pressed: true });
};
const pressDown = () => {
  Sevyn._handlers.key({ key: 108, pressed: true });
};
// Clear a "Starting …" state the way the real host would (the app's
// STOPPED event), so a launch check leaves the desktop clean for
// the next one.
const stopApp = async (id) => {
  Sevyn._handlers.appEvent("EVENT STOPPED " + id + " signal 15");
  await flush();
};

// Host-faithful globals for the main bundle too: the real host
// historically provided no setInterval/clearInterval, and Node's
// masked the 7f8f426 dead-clicks outage. Delete them before the
// bundle mounts and keep them deleted for the whole run — any
// shell code path that reaches for setInterval now fails here
// the way it failed on the GF65, instead of passing in Node.
delete global.setInterval;
delete global.clearInterval;
vm.runInThisContext(bundle, { filename: "shell.js" });
// Load the overlay bundle in its own context (its own process on
// the real host). AiOverlay mounts closed and renders null until
// the shell's AI button sets ai.overlay=open (mirrored below).
vm.runInContext(overlayBundleSrc, overlaySandbox, { filename: "ai-overlay.js" });
// Load the dialog bundles in their own contexts (one process per
// dialog on the real host). Both mount with content at eval: About
// reads the machine's data, Force Quit lists the running apps
// (none yet — the checks below launch one first).
vm.runInContext(dialogBundleSrc, aboutDialog.sandbox, { filename: "dialog.js" });
vm.runInContext(dialogBundleSrc, forceQuitDialog.sandbox, {
  filename: "dialog.js",
});
vm.runInContext(dialogBundleSrc, incallDialog.sandbox, {
  filename: "dialog.js",
});

check("shell mounts and presents the full frame", () => {
  assert.ok(Sevyn._presents.length >= 1, "at least one present");
  const last = lastPresent();
  const texts = last.ops.filter((o) => o.type === "text").map((o) => o.text);
  assert.ok(texts.includes("SevynOS"), "wordmark");
  assert.ok(texts.includes("Welcome to SevynOS"), "welcome");
  assert.ok(
    texts.some((t) => t.includes("87%")),
    "battery in tray",
  );
  // Gap unit 31: the tray clock carries the date (macOS shape).
  assert.ok(
    texts.some((t) =>
      /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2} \d{1,2}:\d{2} (AM|PM)$/.test(
        t,
      ),
    ),
    "tray clock shows date + time, texts=" + JSON.stringify(texts),
  );
  assert.ok(
    texts.some((t) => t.includes("Wi-Fi")),
    "wifi in tray",
  );
  // Tray glyphs: wifi + battery + volume vector icons next to labels.
  assert.ok(hasGlyph(last.ops, "ionicons", "wifi"), "wifi glyph in tray");
  assert.ok(
    hasGlyph(last.ops, "ionicons", "battery-full") ||
      hasGlyph(last.ops, "ionicons", "battery-half") ||
      hasGlyph(last.ops, "ionicons", "battery-charging"),
    "battery glyph in tray",
  );
  assert.ok(
    ["volume-high", "volume-medium", "volume-low", "volume-mute"].some((n) =>
      hasGlyph(last.ops, "ionicons", n),
    ),
    "volume glyph in tray",
  );
});

check("wallpaper: default variant paints the #06080F base + auras", () => {
  const last = lastPresent();
  const colors = last.ops.filter((o) => o.type === "rect").map((o) => o.color);
  assert.ok(colors.includes("#06080F"), "default base present");
  assert.ok(colors.includes("rgba(139, 156, 254, 0.20)"), "violet aura present");
  assert.ok(colors.includes("rgba(240, 208, 138, 0.16)"), "gold aura present");
  assert.ok(colors.includes("rgba(139, 156, 254, 0.08)"), "horizon band present");
  assert.ok(colors.includes("rgba(6, 8, 15, 0.35)"), "grain present");
  // The wallpaper reads its setting through exec on render.
  assert.ok(
    Sevyn._logs.some((l) => l === "EXEC sevyn settings get wallpaperStyle"),
    "wallpaper style read, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.ok(
    Sevyn._logs.some((l) => l === "EXEC sevyn settings get wallpaperColor"),
    "wallpaper color read",
  );
});

check("wallpaper: frost variant paints the bundled image full-screen", () => {
  // The asset ships in the tree with the shell.
  assert.ok(
    fs.existsSync(path.join(__dirname, "..", "wallpapers", "frost.jpg")),
    "frost.jpg staged in v2/shell/wallpapers",
  );
  // The shell reads the style on every render, so swapping the
  // canned setting and dispatching an app event (which re-renders
  // the shell through its apps snapshot) presents it as frost. A
  // status push does NOT re-render the shell — it only re-renders
  // the tray — so it cannot drive this check. Calculator is the
  // trigger because no other check launches it.
  const prev = Sevyn._execHandler;
  Sevyn._execHandler = (cmd) => {
    if (cmd === "sevyn settings get wallpaperStyle") return "0\nwallpaperStyle=frost\n";
    return prev(cmd);
  };
  Sevyn._handlers.appEvent("EVENT LAUNCHED calculator");
  const last = lastPresent();
  const images = last.ops.filter((o) => o.type === "image");
  assert.ok(
    images.some((a) => a.asset.endsWith("wallpapers/frost.jpg")),
    "frost image op present, images=" + JSON.stringify(images),
  );
  const frost = images.find((a) => a.asset.endsWith("wallpapers/frost.jpg"));
  assert.equal(frost.w, 1024, "frost image covers the surface width");
  // Height is the full 768 now: the mock used to lay the main area
  // out at height 0 (its flex quirk — an absolute child with both
  // offsets set never stretched), so the 100% height resolved to 0.
  // Gap unit 15 fixed the mock to Yoga parity, and the image covers
  // the surface here exactly as it does on the real host.
  assert.equal(frost.h, 768, "frost image covers the surface height");
  // No procedural auras under the photo (the macos violet aura is
  // the canary — frost shares its midnight base, so the base stays).
  const colors = last.ops.filter((o) => o.type === "rect").map((o) => o.color);
  assert.ok(colors.includes("#0c0a26"), "frost base present");
  assert.ok(
    !colors.includes("rgba(139, 92, 246, 0.24)"),
    "no aura under the frost photo",
  );
  // Restore the default setting and stop calculator, and
  // re-present, so the checks after this one see the default
  // wallpaper and no running calculator again.
  Sevyn._execHandler = prev;
  Sevyn._handlers.appEvent("EVENT STOPPED calculator signal 15");
  const back = lastPresent();
  assert.ok(
    back.ops
      .filter((o) => o.type === "rect")
      .map((o) => o.color)
      .includes("#06080F"),
    "default base back after restore",
  );
});

check("wallpaper: glow variant paints the bundled image full-screen", () => {
  // The asset ships in the tree with the shell.
  assert.ok(
    fs.existsSync(path.join(__dirname, "..", "wallpapers", "glow.jpg")),
    "glow.jpg staged in v2/shell/wallpapers",
  );
  // Same shape as the frost check above: swap the canned setting
  // and dispatch an app event (which re-renders the shell through
  // its apps snapshot) to present it as glow.
  const prev = Sevyn._execHandler;
  Sevyn._execHandler = (cmd) => {
    if (cmd === "sevyn settings get wallpaperStyle") return "0\nwallpaperStyle=glow\n";
    return prev(cmd);
  };
  Sevyn._handlers.appEvent("EVENT LAUNCHED calculator");
  const last = lastPresent();
  const images = last.ops.filter((o) => o.type === "image");
  assert.ok(
    images.some((a) => a.asset.endsWith("wallpapers/glow.jpg")),
    "glow image op present, images=" + JSON.stringify(images),
  );
  const glow = images.find((a) => a.asset.endsWith("wallpapers/glow.jpg"));
  assert.equal(glow.w, 1024, "glow image covers the surface width");
  assert.equal(glow.h, 768, "glow image covers the surface height");
  // No procedural auras under the photo (the macos violet aura is
  // the canary — glow shares its midnight base, so the base stays).
  const colors = last.ops.filter((o) => o.type === "rect").map((o) => o.color);
  assert.ok(colors.includes("#0c0a26"), "glow base present");
  assert.ok(!colors.includes("rgba(139, 92, 246, 0.24)"), "no aura under the glow photo");
  // Restore the default setting and stop calculator, and
  // re-present, so the checks after this one see the default
  // wallpaper and no running calculator again.
  Sevyn._execHandler = prev;
  Sevyn._handlers.appEvent("EVENT STOPPED calculator signal 15");
  const back = lastPresent();
  assert.ok(
    back.ops
      .filter((o) => o.type === "rect")
      .map((o) => o.color)
      .includes("#06080F"),
    "default base back after restore",
  );
});

check("desktop icons: /data/Desktop entries render as tiles", () => {
  const last = lastPresent();
  const texts = last.ops.filter((o) => o.type === "text").map((o) => o.text);
  assert.ok(texts.includes("Photos"), "folder entry shown");
  assert.ok(texts.includes("Notes.txt"), "file entry shown");
  // Gap unit 11: the always-visible "New folder" / "New text file"
  // buttons are gone — those actions live in the right-click menu
  // now, so neither label is on the surface with the menu closed.
  assert.ok(!texts.includes("New folder"), "no always-visible new-folder button");
  assert.ok(!texts.includes("New text file"), "no always-visible new-text-file button");
  assert.equal(desktopActions(last.ops).length, 0, "no 132x34 action buttons");
  const items = desktopItems(last.ops);
  assert.equal(items.length, 2, "2 desktop icons, got " + items.length);
  // Yaru icons: one image op per desktop icon, folders and files at
  // the same height (48), the folder wider (57) than the file (40)
  // — the PNG aspects (305x256 / 214x256). The monogram letters
  // stay underneath as the missing-file fallback.
  const fileIcons = last.ops
    .filter((o) => o.type === "image")
    .filter(
      (im) =>
        typeof im.asset === "string" &&
        im.asset.startsWith("/usr/share/sevyn/shell/file-icons/"),
    );
  assert.equal(fileIcons.length, 2, "2 file icons, got " + fileIcons.length);
  const folderIcon = fileIcons.find((im) =>
    im.asset.endsWith("file-icons/folder-violet.png"),
  );
  const fileIcon = fileIcons.find((im) =>
    im.asset.endsWith("file-icons/document-violet.png"),
  );
  assert.ok(folderIcon, "folder icon present");
  assert.ok(fileIcon, "document icon present");
  assert.equal(folderIcon.h, 48, "folder icon height 48");
  assert.equal(fileIcon.h, 48, "file icon height 48");
  assert.equal(folderIcon.w, 57, "folder icon width 57");
  assert.equal(fileIcon.w, 40, "file icon width 40");
  assert.ok(
    Sevyn._logs.some((l) => l === "EXEC sevyn settings get accent"),
    "accent read, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.ok(
    Sevyn._logs.some((l) => l === "EXEC sevyn files list /data/Desktop"),
    "desktop listed, logs=" + JSON.stringify(Sevyn._logs),
  );
});

check("dock shows Launcher + 13 pinned tiles, no chevrons, as a centered glass pill", () => {
  const last = lastPresent();
  const texts = last.ops.filter((o) => o.type === "text").map((o) => o.text);
  assert.ok(!texts.includes("‹"), "no left chevron");
  assert.ok(!texts.includes("›"), "no right chevron");
  // Launcher tile first, then the 13 pinned app glyphs
  // F > B S M P C N = O M S V — count tiles by their pressable
  // rects instead (the two Ms and two Ss collide).
  const hits = tiles(last.ops);
  assert.equal(hits.length, 14, "14 pressable rects, got " + hits.length);
  // 14 tiles at the 1024px mock surface shrink to 45px: the 88px
  // side margins reserve room for the AI launcher (2026-12-30).
  assert.ok(
    hits.every((t) => t.w === 45 && t.h === 45),
    "all tiles 45x45, got " + JSON.stringify(hits.map((t) => [t.w, t.h])),
  );
  // Centered pill, not a full-width bar: 836px pill at x94 — 14
  // tiles at 45px, 14px gaps, 12px pads — so the first tile
  // (Launcher) starts at x106, the last tile ends at x918, and
  // neighbouring slots sit 14px apart. The pill's right edge
  // (930 with pad) stays clear of the AI button's left edge
  // (1024-16-56=952).
  assert.equal(hits[0].x, 106, "first tile x=106, got " + hits[0].x);
  assert.equal(
    hits[13].x + hits[13].w,
    918,
    "last tile right=918, got " + (hits[13].x + hits[13].w),
  );
  assert.ok(
    hits[13].x + hits[13].w + 12 <= 1024 - 16 - 56 - 16,
    "pill clears the AI launcher by 16px",
  );
  assert.equal(hits[1].x - (hits[0].x + hits[0].w), 14, "14px gap between tile slots");
  // Glass: the pill fill is present.
  assert.ok(
    last.ops.some((o) => o.type === "backdropBlur" && o.color === "#ffffff12"),
    "glass pill fill present",
  );
  // Icon contract: one image op per tile, stacked over the monogram.
  // The tray symbols live under icons/symbols/ and are image ops too,
  // so count only the tile icons (direct children of the icons dir).
  const images = last.ops
    .filter((o) => o.type === "image")
    .filter(
      (im) =>
        typeof im.asset === "string" &&
        im.asset.startsWith("/usr/share/sevyn/shell/icons/") &&
        !im.asset.includes("/symbols/"),
    );
  assert.equal(images.length, 14, "14 icon images, got " + images.length);
  assert.ok(
    images.every((im) => im.asset.endsWith(".png")),
    "icon paths under /usr/share/sevyn/shell/icons/",
  );
});

check("clicking a dock tile logs LAUNCH and shows Starting…", () => {
  const last = lastPresent();
  // Launcher is first; Files (glyph F) is the second tile.
  const filesTile = tiles(last.ops)[1];
  // Click-at-release (gap unit 17): the press alone arms the drag
  // and launches nothing; the release is the click.
  const launchesBefore = Sevyn._logs.filter((l) => l === "LAUNCH files").length;
  tap(filesTile);
  assert.equal(
    Sevyn._logs.filter((l) => l === "LAUNCH files").length,
    launchesBefore,
    "press alone does not launch",
  );
  release(filesTile);
  assert.ok(
    Sevyn._logs.some((l) => l === "LAUNCH files"),
    "LAUNCH files logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  const after = lastPresent();
  const texts = after.ops.filter((o) => o.type === "text").map((o) => o.text);
  assert.ok(
    texts.some((t) => t.includes("Starting Files")),
    "Starting… state shown",
  );
});

check(
  "app events: LAUNCHED clears Starting… and shows a running dot; STOPPED clears the dot",
  () => {
    assert.ok(Sevyn._handlers.appEvent, "appEvent handler registered");
    Sevyn._handlers.appEvent("EVENT LAUNCHED files");
    let after = lastPresent();
    let texts = after.ops.filter((o) => o.type === "text").map((o) => o.text);
    assert.ok(texts.includes("Welcome to SevynOS"), "welcome returns after LAUNCHED");
    assert.ok(
      !texts.some((t) => t.includes("Starting Files")),
      "Starting… cleared after LAUNCHED",
    );
    assert.equal(runningDots(after.ops).length, 1, "one running dot");
    Sevyn._handlers.appEvent("EVENT STOPPED files signal 15");
    after = lastPresent();
    assert.equal(runningDots(after.ops).length, 0, "dot gone after STOPPED");
  },
);

check("desktop icons: tapping one launches Files", () => {
  const last = lastPresent();
  const items = desktopItems(last.ops);
  assert.equal(items.length, 2, "2 desktop icons");
  const before = Sevyn._logs.filter((l) => l === "LAUNCH files").length;
  // The previous check ended on STOPPED files, and the shell
  // deliberately shows no second "Starting…" flash for a relaunch
  // right after a STOPPED for the same id — move lastEvent off
  // files first so the tap's Starting… state is observable.
  Sevyn._handlers.appEvent("EVENT STOPPED terminal signal 15");
  const photos = items[0];
  // Click-at-release (gap unit 17): the press arms the drag, the
  // release is the click.
  tap(photos);
  assert.equal(
    Sevyn._logs.filter((l) => l === "LAUNCH files").length,
    before,
    "press alone does not launch",
  );
  release(photos);
  assert.equal(
    Sevyn._logs.filter((l) => l === "LAUNCH files").length,
    before + 1,
    "one more LAUNCH files, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.ok(
    Sevyn._logs.some((l) => l === "DESKTOP open /data/Desktop/Photos"),
    "desktop open logged",
  );
  const after = lastPresent();
  const texts = after.ops.filter((o) => o.type === "text").map((o) => o.text);
  assert.ok(
    texts.some((t) => t.includes("Starting Files")),
    "Starting… state shown",
  );
  // Clear the launch again so later checks start clean.
  Sevyn._handlers.appEvent("EVENT LAUNCHED files");
});

check(
  "desktop right-click: empty space opens the Genesis menu; dismiss clears it",
  () => {
    const last = lastPresent();
    // (500, 300) is empty desktop: clear of the icons (top 22..114)
    // and of the dock band at the bottom.
    rightClickRect(desktopSurfaceRect(last.ops), 500, 300);
    assert.deepEqual(
      lastOpenMenuCall(),
      {
        items: [
          { id: "paste", label: "Paste", disabled: true },
          { id: "separator", label: "", separator: true },
          { id: "new-folder", label: "New folder" },
          { id: "new-text-file", label: "New text file" },
        ],
        x: 500,
        y: 300,
      },
      "openMenu with Paste (disabled — empty clipboard) over the two create actions",
    );
    assert.ok(
      Sevyn._logs.some((l) => l === "MENU open desktop ok"),
      "open attempt logged",
    );
    assert.equal(
      findMenuPanel(lastPresent().ops),
      undefined,
      "no shell-drawn panel — the menu is Genesis-drawn",
    );
    // A dismiss clears the pending dispatch: a later pick for the
    // dead menu runs nothing (Genesis owns Esc / click-away now,
    // so the dismiss itself arrives as a menuDismissed event).
    const mkdirBefore = Sevyn._logs.filter((l) =>
      l.startsWith('EXEC sevyn files mkdir "'),
    ).length;
    fireMenuDismiss();
    flushSync();
    fireMenuPick("new-folder");
    flushSync();
    assert.equal(
      Sevyn._logs.filter((l) => l.startsWith('EXEC sevyn files mkdir "')).length,
      mkdirBefore,
      "stale pick after dismiss runs nothing",
    );
  },
);

check("desktop right-click: New folder pick runs sevyn files mkdir", () => {
  const last = lastPresent();
  rightClickRect(desktopSurfaceRect(last.ops), 500, 300);
  fireMenuPick("new-folder");
  flushSync();
  assert.ok(
    Sevyn._logs.some((l) => l === 'EXEC sevyn files mkdir "/data/Desktop/New folder"'),
    "mkdir run, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.equal(
    findMenuPanel(lastPresent().ops),
    undefined,
    "no shell-drawn panel after the pick",
  );
  // The create re-renders (and re-lists) the desktop.
  assert.ok(
    Sevyn._logs.filter((l) => l === "EXEC sevyn files list /data/Desktop").length >= 2,
    "desktop re-listed after create",
  );
});

check("desktop right-click: New text file pick runs sevyn files write", () => {
  const last = lastPresent();
  rightClickRect(desktopSurfaceRect(last.ops), 500, 300);
  fireMenuPick("new-text-file");
  flushSync();
  assert.ok(
    Sevyn._logs.some(
      (l) => l === 'EXEC sevyn files write "/data/Desktop/New text file.txt" ""',
    ),
    "write run, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.equal(
    findMenuPanel(lastPresent().ops),
    undefined,
    "no shell-drawn panel after the pick",
  );
});

check("desktop right-click: an icon right-click opens the icon menu, no launch", () => {
  const last = lastPresent();
  const items = desktopItems(last.ops);
  assert.equal(items.length, 2, "2 desktop icons");
  const before = Sevyn._logs.filter((l) => l === "LAUNCH files").length;
  const photos = items[0];
  rightClickRect(photos, photos.x + 2, photos.y + 2);
  assert.deepEqual(
    lastOpenMenuCall(),
    {
      items: [
        { id: "cut", label: "Cut" },
        { id: "copy", label: "Copy" },
        { id: "paste", label: "Paste", disabled: true },
        { id: "separator", label: "", separator: true },
        { id: "rename", label: "Rename" },
        { id: "delete", label: "Delete" },
      ],
      x: photos.x + 2,
      y: photos.y + 2,
    },
    "icon menu with cut/copy/paste/rename/delete at the pointer",
  );
  assert.ok(
    Sevyn._logs.some((l) => l === "MENU open desktop-icon ok"),
    "icon menu open logged",
  );
  assert.equal(
    Sevyn._logs.filter((l) => l === "LAUNCH files").length,
    before,
    "no launch from an icon right-click",
  );
});

// Desktop clipboard (clipboard fix 3): a cut staged in Files
// (another folder) pastes onto the desktop with `sevyn files
// move`, and the cut clipboard clears after the move. The file
// clipboard is the stateful canned store above; the shell
// re-renders (and re-reads it) on the app event.
check("desktop paste: a cut from Files pastes onto the desktop with move", () => {
  clipboardFile = JSON.stringify({
    kind: "cut",
    sourcePath: "/data/Documents/report.txt",
    sourceName: "report.txt",
    sourceKind: "file",
  });
  Sevyn._handlers.appEvent("EVENT LAUNCHED files");
  flushSync();
  const last = lastPresent();
  rightClickRect(desktopSurfaceRect(last.ops), 500, 300);
  assert.deepEqual(
    lastOpenMenuCall(),
    {
      items: [
        { id: "paste", label: "Paste" },
        { id: "separator", label: "", separator: true },
        { id: "new-folder", label: "New folder" },
        { id: "new-text-file", label: "New text file" },
      ],
      x: 500,
      y: 300,
    },
    "paste enabled with a cut waiting in the file clipboard",
  );
  fireMenuPick("paste");
  flushSync();
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files move "/data/Documents/report.txt" "/data/Desktop/report.txt"',
    ),
    "move ran, logs=" + JSON.stringify(Sevyn._logs.slice(-8)),
  );
  assert.ok(
    Sevyn._logs.includes("EXEC sevyn files clipboard clear"),
    "cut clipboard cleared after the move",
  );
});

check("desktop right-click: Copy pick runs sevyn files clipboard set", () => {
  const last = lastPresent();
  const items = desktopItems(last.ops);
  const photos = items[0];
  rightClickRect(photos, photos.x + 2, photos.y + 2);
  fireMenuPick("copy");
  flushSync();
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files clipboard set copy "/data/Desktop/Photos" "Photos" directory',
    ),
    "clipboard set ran, logs=" + JSON.stringify(Sevyn._logs.slice(-8)),
  );
});

check("desktop right-click: Paste pick copies with a collision suffix", () => {
  const last = lastPresent();
  rightClickRect(desktopSurfaceRect(last.ops), 500, 300);
  assert.deepEqual(
    lastOpenMenuCall(),
    {
      items: [
        { id: "paste", label: "Paste" },
        { id: "separator", label: "", separator: true },
        { id: "new-folder", label: "New folder" },
        { id: "new-text-file", label: "New text file" },
      ],
      x: 500,
      y: 300,
    },
    "paste enabled after the copy",
  );
  fireMenuPick("paste");
  flushSync();
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files copy "/data/Desktop/Photos" "/data/Desktop/Photos (1)"',
    ),
    "copy ran with the suffixed target, logs=" + JSON.stringify(Sevyn._logs.slice(-8)),
  );
});

check("desktop right-click: Delete pick runs sevyn files delete", () => {
  const last = lastPresent();
  const items = desktopItems(last.ops);
  const notes = items[1];
  rightClickRect(notes, notes.x + 2, notes.y + 2);
  fireMenuPick("delete");
  flushSync();
  assert.ok(
    Sevyn._logs.includes('EXEC sevyn files delete "/data/Desktop/Notes.txt"'),
    "delete ran, logs=" + JSON.stringify(Sevyn._logs.slice(-8)),
  );
});

// The rename dialog's name field: found by its value, not by
// geometry — the dialog is centred in a 0-high mock overlay, so
// the input's laid-out rect is not the 36x320 the styles suggest
// (the 36-high / 320-wide finder found nothing in CI). The value
// "Notes.txt" is drawn twice (the icon's own label and the input);
// the input's copy is the one outside every icon rect (the
// desktopNames containment shape). Its smallest containing
// pressable is the TextInput itself (the pressableAtText shape,
// scoped to the found text op).
const renameFieldRect = (ops) => {
  const icons = desktopItems(ops);
  const t = ops.find(
    (o) =>
      o.type === "text" &&
      o.text === "Notes.txt" &&
      !icons.some(
        (it) =>
          o.x >= it.x &&
          o.x + o.w <= it.x + it.w &&
          o.y >= it.y &&
          o.y + o.h <= it.y + it.h,
      ),
  );
  assert.ok(t, "rename field value present");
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
  assert.ok(hit, "pressable for the rename field");
  return hit;
};
// End key (evdev 107): the renderer moves the caret to the end of
// the line — after focusing the rename field, so typing appends
// wherever the click placed the caret.
const pressEnd = () => {
  Sevyn._handlers.key({ key: 107, pressed: true });
};

check("desktop right-click: Rename pick renames through the dialog", () => {
  const last = lastPresent();
  const items = desktopItems(last.ops);
  const notes = items[1];
  rightClickRect(notes, notes.x + 2, notes.y + 2);
  fireMenuPick("rename");
  flushSync();
  const after = lastPresent();
  const texts = after.ops.filter((o) => o.type === "text").map((o) => o.text);
  assert.ok(
    texts.some((t) => t === "Rename Notes.txt"),
    "rename dialog opens for the icon, texts=" + JSON.stringify(texts),
  );
  // The field is prefilled with the current name; click to focus,
  // End to put the caret after it, then typing appends — the rename
  // runs with the suffixed name.
  click(renameFieldRect(after.ops));
  pressEnd();
  type("x");
  click(pressableAtText(lastPresent().ops, "Rename"));
  flushSync();
  assert.ok(
    Sevyn._logs.includes(
      'EXEC sevyn files rename "/data/Desktop/Notes.txt" "Notes.txtx"',
    ),
    "rename ran, logs=" + JSON.stringify(Sevyn._logs.slice(-8)),
  );
});

// Desktop marquee select (gap unit 14, audit #23): drag a rectangle
// over empty desktop space to multi-select the icons it touches.
// Window coords: the icons sit at desktop y 22..114 (window 70..162)
// — Photos x 24..128, Notes.txt x 146..250. The drag starts on empty
// space below the icons and ends inside the icon band; the band draws
// while dragging and clears on release. A press released without
// dragging is a click on empty desktop, which does nothing today —
// the selection it leaves behind stays put.
check("desktop marquee: drag selects both icons, one icon, click changes nothing", () => {
  function selectedIconCount() {
    return desktopItems(lastPresent().ops).filter((o) => o.color === "#FFFFFF29").length;
  }
  function bandPresent() {
    return lastPresent().ops.some((o) => o.type === "rect" && o.color === "#5B5BD626");
  }
  // Press on the surface, move in steps, release: a drag. The
  // release carries the same nodeId as the press (the host reports
  // the release against the surface it started on).
  function drag(x0, y0, x1, y1, mods) {
    const surface = desktopSurfaceRect(lastPresent().ops);
    Sevyn._handlers.pointer({
      type: "button",
      x: x0,
      y: y0,
      button: 1,
      pressed: true,
      nodeId: surface.nodeId,
      ...(mods || {}),
    });
    Sevyn._handlers.pointer({ type: "move", x: (x0 + x1) / 2, y: (y0 + y1) / 2 });
    Sevyn._handlers.pointer({ type: "move", x: x1, y: y1 });
    Sevyn._handlers.pointer({
      type: "button",
      x: x1,
      y: y1,
      button: 1,
      pressed: false,
      nodeId: surface.nodeId,
    });
  }

  const items = desktopItems(lastPresent().ops);
  assert.equal(items.length, 2, "2 desktop icons");
  // From empty space below the icons, up over both: the band covers
  // Photos + Notes.txt, and the selection live-previews mid-drag.
  const surface = desktopSurfaceRect(lastPresent().ops);
  Sevyn._handlers.pointer({
    type: "button",
    x: 10,
    y: 200,
    button: 1,
    pressed: true,
    nodeId: surface.nodeId,
  });
  Sevyn._handlers.pointer({ type: "move", x: 155, y: 140 });
  assert.ok(bandPresent(), "rubber band draws during the drag");
  assert.equal(selectedIconCount(), 2, "both icons preview mid-drag");
  Sevyn._handlers.pointer({ type: "move", x: 300, y: 80 });
  Sevyn._handlers.pointer({
    type: "button",
    x: 300,
    y: 80,
    button: 1,
    pressed: false,
    nodeId: surface.nodeId,
  });
  assert.equal(selectedIconCount(), 2, "both icons selected on release");
  assert.ok(!bandPresent(), "rubber band clears on release");
  // The same drag ending before Notes.txt selects Photos alone.
  drag(10, 200, 140, 80);
  assert.equal(selectedIconCount(), 1, "one icon selected");
  // A press released without dragging is a click on empty desktop
  // and changes nothing — the Photos selection stays.
  drag(500, 300, 502, 302);
  assert.equal(selectedIconCount(), 1, "click without drag changes nothing");
});

// Desktop file drop (gap unit 15, audit #18): a file drag from
// another client hovering the desktop lights the whole surface with
// the violet hover tint, and a drop moves the files into
// /data/Desktop — one `sevyn files move` per file, logged as
// `DESKTOP drop moved <name> to /data/Desktop`. A drag offering no
// files is ignored entirely. The hover is the full-surface
// #5B5BD626 rect (1024x768 at the mock surface) — the same tint as
// the marquee band, but the band is a small rect, never full-surface.
check(
  "desktop drop: file drag highlights the surface and drops into /data/Desktop",
  () => {
    // The overlay fills the desktop surface between the 32px top
    // bar and the 56px dock: 1024 wide, 680 tall, at y=32.
    function dropHoverPresent() {
      return lastPresent().ops.some(
        (o) =>
          o.type === "rect" &&
          o.color === "#5B5BD626" &&
          o.w === 1024 &&
          o.h === 680 &&
          o.y === 32,
      );
    }
    const moveBefore = Sevyn._logs.filter((l) =>
      l.startsWith("EXEC sevyn files move "),
    ).length;
    // A non-file offer is ignored: no hover, no move.
    Sevyn._handlers.dragDrop({ type: "enter", x: 100, y: 100, mimes: ["text/plain"] });
    assert.ok(!dropHoverPresent(), "non-file offer highlights nothing");
    // A file offer lights the surface; motion keeps it lit; leave clears it.
    Sevyn._handlers.dragDrop({
      type: "enter",
      x: 100,
      y: 100,
      mimes: ["text/uri-list"],
    });
    assert.ok(dropHoverPresent(), "file drag lights the desktop");
    Sevyn._handlers.dragDrop({ type: "motion", x: 200, y: 200 });
    assert.ok(dropHoverPresent(), "motion keeps the hover");
    Sevyn._handlers.dragDrop({ type: "leave", x: 200, y: 200 });
    assert.ok(!dropHoverPresent(), "leave clears the hover");
    // A drop moves the files into /data/Desktop and logs one line
    // per file (the canned listing holds Photos + Notes.txt, so the
    // name lands un-suffixed).
    Sevyn._handlers.dragDrop({
      type: "enter",
      x: 100,
      y: 100,
      mimes: ["text/uri-list"],
    });
    Sevyn._handlers.dragDrop({
      type: "drop",
      x: 100,
      y: 100,
      paths: ["/data/drag-me.txt"],
    });
    assert.ok(!dropHoverPresent(), "drop clears the hover");
    assert.ok(
      Sevyn._logs.includes("DESKTOP drop moved drag-me.txt to /data/Desktop"),
      "drop logged, logs=" + JSON.stringify(Sevyn._logs.slice(-6)),
    );
    assert.equal(
      Sevyn._logs.filter((l) => l.startsWith("EXEC sevyn files move ")).length,
      moveBefore + 1,
      "one move ran",
    );
    assert.ok(
      Sevyn._logs.includes(
        'EXEC sevyn files move "/data/drag-me.txt" "/data/Desktop/drag-me.txt"',
      ),
      "move quoted the paths",
    );
    // A file already on the desktop is a no-op: no move, no log.
    const logsBefore = Sevyn._logs.length;
    Sevyn._handlers.dragDrop({
      type: "drop",
      x: 100,
      y: 100,
      paths: ["/data/Desktop/Notes.txt"],
    });
    assert.equal(Sevyn._logs.length, logsBefore, "already-here drop moves nothing");
  },
);

check(
  "dock right-click: a tile right-click opens the Genesis menu and launches nothing by itself",
  () => {
    const last = lastPresent();
    // Files is running (multi-instance) at this point: LAUNCHED in
    // the desktop-icon check and never stopped since.
    const filesTile = tiles(last.ops)[1];
    const before = Sevyn._logs.filter((l) => l === "LAUNCH files").length;
    rightClickRect(filesTile, filesTile.x + 2, filesTile.y + 2);
    assert.deepEqual(
      lastOpenMenuCall(),
      {
        items: [
          { id: "remove-from-dock", label: "Remove from Dock" },
          { id: "show", label: "Show Files" },
          { id: "new-window", label: "Open New Window" },
          { id: "close", label: "Close" },
        ],
        x: filesTile.x + 2,
        y: filesTile.y + 2,
      },
      "running multi-instance tile offers Remove + Show + Open New Window + Close",
    );
    assert.ok(
      Sevyn._logs.some((l) => l === "MENU open dock ok"),
      "open attempt logged",
    );
    assert.equal(
      Sevyn._logs.filter((l) => l === "LAUNCH files").length,
      before,
      "no launch from the right-click itself",
    );
    const texts = lastPresent()
      .ops.filter((o) => o.type === "text")
      .map((o) => o.text);
    assert.ok(
      !texts.some((t) => t.includes("Starting Files")),
      "no Starting… from the right-click itself",
    );
    assert.equal(
      findMenuPanel(lastPresent().ops),
      undefined,
      "no shell-drawn panel — the menu is Genesis-drawn",
    );
    // Leave no menu pending for the next check.
    fireMenuDismiss();
    flushSync();
  },
);

check("dock right-click: Show focuses a running multi-instance app", () => {
  const last = lastPresent();
  const filesTile = tiles(last.ops)[1];
  const launchesBefore = Sevyn._logs.filter((l) => l === "LAUNCH files").length;
  rightClickRect(filesTile, filesTile.x + 2, filesTile.y + 2);
  fireMenuPick("show");
  flushSync();
  assert.ok(
    Sevyn._logs.some((l) => l === "FOCUS files"),
    "FOCUS files logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.equal(
    Sevyn._logs.filter((l) => l === "LAUNCH files").length,
    launchesBefore,
    "Show focuses without launching",
  );
  assert.equal(
    findMenuPanel(lastPresent().ops),
    undefined,
    "no shell-drawn panel after the pick",
  );
});

check("dock right-click: Open New Window launches another instance", () => {
  const last = lastPresent();
  const filesTile = tiles(last.ops)[1];
  const before = Sevyn._logs.filter((l) => l === "LAUNCH files").length;
  rightClickRect(filesTile, filesTile.x + 2, filesTile.y + 2);
  fireMenuPick("new-window");
  flushSync();
  assert.equal(
    Sevyn._logs.filter((l) => l === "LAUNCH files").length,
    before + 1,
    "one more LAUNCH files, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.equal(
    findMenuPanel(lastPresent().ops),
    undefined,
    "no shell-drawn panel after the pick",
  );
  // Clear the launch again so later checks start clean.
  Sevyn._handlers.appEvent("EVENT LAUNCHED files");
});

check(
  "dock right-click: a not-running tile offers Remove + Open; choosing Open launches",
  () => {
    const last = lastPresent();
    // Tile order follows the mock app list: files, terminal, browser,
    // settings, music, … — music (index 5, after Launcher) has never launched.
    const musicTile = tiles(last.ops)[5];
    rightClickRect(musicTile, musicTile.x + 2, musicTile.y + 2);
    assert.deepEqual(
      lastOpenMenuCall(),
      {
        items: [
          { id: "remove-from-dock", label: "Remove from Dock" },
          { id: "open", label: "Open Music" },
        ],
        x: musicTile.x + 2,
        y: musicTile.y + 2,
      },
      "not-running tile offers Remove + Open",
    );
    fireMenuPick("open");
    flushSync();
    assert.ok(
      Sevyn._logs.some((l) => l === "LAUNCH music"),
      "LAUNCH music logged, logs=" + JSON.stringify(Sevyn._logs),
    );
    const after = lastPresent();
    const texts = after.ops.filter((o) => o.type === "text").map((o) => o.text);
    assert.ok(
      texts.some((t) => t.includes("Starting Music")),
      "Starting… state shown",
    );
    assert.equal(findMenuPanel(after.ops), undefined, "no shell-drawn panel");
    Sevyn._handlers.appEvent("EVENT LAUNCHED music");
  },
);

check("dock right-click: a running single-instance tile offers Remove + Show + Close", () => {
  const last = lastPresent();
  // Settings (index 4, after Launcher) is single-instance: launch it first so it
  // is running, then its menu must offer Show and nothing else.
  const settingsTile = tiles(last.ops)[4];
  click(settingsTile);
  assert.ok(
    Sevyn._logs.some((l) => l === "LAUNCH settings"),
    "LAUNCH settings logged",
  );
  Sevyn._handlers.appEvent("EVENT LAUNCHED settings");
  const launchesBefore = Sevyn._logs.filter((l) => l === "LAUNCH settings").length;
  const tile = tiles(lastPresent().ops)[4];
  rightClickRect(tile, tile.x + 2, tile.y + 2);
  assert.deepEqual(
    lastOpenMenuCall(),
    {
      items: [
        { id: "remove-from-dock", label: "Remove from Dock" },
        { id: "show", label: "Show Settings" },
        { id: "close", label: "Close" },
      ],
      x: tile.x + 2,
      y: tile.y + 2,
    },
    "running single-instance tile offers Remove + Show + Close",
  );
  fireMenuPick("show");
  flushSync();
  assert.ok(
    Sevyn._logs.some((l) => l === "FOCUS settings"),
    "FOCUS settings logged, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.equal(
    Sevyn._logs.filter((l) => l === "LAUNCH settings").length,
    launchesBefore,
    "Show focuses without launching",
  );
  assert.equal(
    findMenuPanel(lastPresent().ops),
    undefined,
    "no shell-drawn panel after the pick",
  );
});

check("dock right-click: Close stops a running app", () => {
  const last = lastPresent();
  // Files is running (multi-instance) at this point.
  const filesTile = tiles(last.ops)[1];
  const dotsBefore = runningDots(last.ops).length;
  rightClickRect(filesTile, filesTile.x + 2, filesTile.y + 2);
  assert.deepEqual(
    lastOpenMenuCall(),
    {
      items: [
        { id: "remove-from-dock", label: "Remove from Dock" },
        { id: "show", label: "Show Files" },
        { id: "new-window", label: "Open New Window" },
        { id: "close", label: "Close" },
      ],
      x: filesTile.x + 2,
      y: filesTile.y + 2,
    },
    "running multi-instance tile offers Remove + Show + Open New Window + Close",
  );
  fireMenuPick("close");
  flushSync();
  assert.ok(
    Sevyn._logs.some((l) => l === "EXEC sevyn app close files"),
    "Close runs the verb, logs=" + JSON.stringify(Sevyn._logs),
  );
  assert.equal(
    findMenuPanel(lastPresent().ops),
    undefined,
    "no shell-drawn panel after the pick",
  );
  // The app stops when appd processes the close: the shell learns
  // via the STOPPED event and the running dot clears (the STOPPED
  // handling itself is proven by the app-events check above).
  Sevyn._handlers.appEvent("EVENT STOPPED files signal 15");
  assert.equal(
    runningDots(lastPresent().ops).length,
    dotsBefore - 1,
    "dot gone after STOPPED",
  );
  // Restore Files running so later checks start clean.
  Sevyn._handlers.appEvent("EVENT LAUNCHED files");
});

check("status push re-renders the tray", () => {
  Sevyn._status.battery = "42";
  Sevyn._status.volume = "10";
  Sevyn._handlers.status({ key: "battery", value: "42" });
  const last = lastPresent();
  const texts = last.ops.filter((o) => o.type === "text").map((o) => o.text);
  assert.ok(
    texts.some((t) => t.includes("42%")),
    "tray shows new battery",
  );
  assert.ok(
    texts.some((t) => t.includes("Vol 10")),
    "tray shows new volume",
  );
});

(async () => {
  // Let the microtask queue flush before driving the pointer.
  await new Promise((r) => setTimeout(r, 0));

  // Launcher tile + dock pins (Kevon, 2027-01-01): the first
  // dock tile opens the all-apps grid — no panel, apps on a
  // blurred background with a floating Search pill — and
  // right-clicking a grid app removes/adds its dock pin,
  // persisted to dock-pins.json. Camera is the probe: never
  // launched, so removing its pin drops its dock tile (a
  // running unpinned app would keep one until it stops).
  await checkAsync(
    "launcher tile opens blurred no-panel grid; grid right-click removes/adds dock pin",
    async () => {
      const launcherTile = tiles(lastPresent().ops)[0];
      click(launcherTile);
      await flush();
      let ops = lastPresent().ops;
      let texts = launcherTexts(ops);
      assert.ok(texts.includes("Search apps"), "floating Search pill present");
      assert.ok(!texts.includes("Grid"), "no mode toggle / panel in the grid");
      assert.ok(
        ops.some(
          (o) => o.type === "backdropBlur" && o.color === "#0b1026b3" && o.w === 1024,
        ),
        "full-screen blurred background, no solid panel",
      );
      // Every installed app is in the grid, each pinned one
      // wearing the green check badge (13 default pins).
      for (const name of ["Files", "Camera", "Calls", "Store"]) {
        assert.ok(texts.includes(name), name + " in launcher grid");
      }
      assert.equal(
        texts.filter((t) => t === "\u2713").length,
        13,
        "13 pinned check badges",
      );
      // Right-click Camera: Remove from Dock + Open.
      const cameraTile = pressableAtText(ops, "Camera");
      rightClickRect(cameraTile, cameraTile.x + 2, cameraTile.y + 2);
      assert.deepEqual(
        lastOpenMenuCall().items,
        [
          { id: "remove-from-dock", label: "Remove from Dock" },
          { id: "open", label: "Open Camera" },
        ],
        "grid app menu offers Remove from Dock + Open",
      );
      fireMenuPick("remove-from-dock");
      await flush();
      assert.ok(
        Sevyn._logs.some((l) => l === "DOCK unpin camera"),
        "unpin logged, logs=" + JSON.stringify(Sevyn._logs.slice(-6)),
      );
      assert.ok(
        Sevyn._logs.some((l) => l.includes("dock-pins.json")),
        "pins file written",
      );
      ops = lastPresent().ops;
      assert.equal(
        launcherTexts(ops).filter((t) => t === "\u2713").length,
        12,
        "check badge gone after remove",
      );
      assert.ok(
        launcherTexts(ops).includes("Search apps"),
        "launcher stays open after pinning change",
      );
      // Right-click Camera again: now Add to Dock; adding
      // restores the badge and the dock tile.
      const cameraTile2 = pressableAtText(ops, "Camera");
      rightClickRect(cameraTile2, cameraTile2.x + 2, cameraTile2.y + 2);
      assert.deepEqual(
        lastOpenMenuCall().items,
        [
          { id: "add-to-dock", label: "Add to Dock" },
          { id: "open", label: "Open Camera" },
        ],
        "unpinned grid app offers Add to Dock + Open",
      );
      fireMenuPick("add-to-dock");
      await flush();
      assert.ok(
        Sevyn._logs.some((l) => l === "DOCK pin camera"),
        "pin logged",
      );
      assert.equal(
        launcherTexts(lastPresent().ops).filter((t) => t === "\u2713").length,
        13,
        "check badge back after add",
      );
      // Esc closes the grid; the dock is whole again
      // (Launcher + 13 pinned).
      pressEsc();
      await flush();
      assert.ok(
        !launcherTexts(lastPresent().ops).includes("Search apps"),
        "grid closed on Esc",
      );
      assert.equal(tiles(lastPresent().ops).length, 14, "dock whole again");
      // The Launcher tile itself cannot be removed: its menu
      // is Open only.
      const lt = tiles(lastPresent().ops)[0];
      rightClickRect(lt, lt.x + 2, lt.y + 2);
      assert.deepEqual(
        lastOpenMenuCall().items,
        [{ id: "open", label: "Open Launcher" }],
        "Launcher tile menu is Open only, never Remove",
      );
      fireMenuDismiss();
      await flush();
    },
  );

  // Icon drag / dock reorder (gap unit 17, audit #20): dragging a
  // dock tile past its neighbours slides the others aside and drops
  // it into the new slot; the order persists through the order file.
  // Geometry at the mock surface (Launcher + 13 pinned apps, 45px
  // tiles, 836px pill at x94 — tile centres 128.5 + i*59): Files
  // starts at centre 187.5, Browser's centre is 305.5, so a
  // release at x322 lands at tile index 3 (past Browser's centre;
  // Launcher is fixed at index 0). The pointer path uses the hover test's
  // assumed-geometry tile centre y (715.5): the mock stacks the dock
  // below the surface vertically, so the rect y is not the tile's
  // real y — the press dispatches by nodeId, and 715.5 sits inside
  // the dock's commit zone either way.
  await checkAsync(
    "dock drag: Files dragged past Browser lands at index 3 and persists",
    async () => {
      const last = lastPresent();
      assert.deepEqual(
        tileGlyphs(last.ops).slice(0, 4),
        ["?", "F", ">", "B"],
        "row starts launcher, files, terminal, browser",
      );
      const filesTile = tiles(last.ops)[1];
      const cx = filesTile.x + filesTile.w / 2;
      const tileY = 715.5;
      const launchesBefore = Sevyn._logs.filter((l) => l === "LAUNCH files").length;
      const reordersBefore = Sevyn._logs.filter((l) =>
        l.startsWith("DOCK reorder"),
      ).length;
      // Press arms the drag; a 2px jitter stays a click (under the 4px
      // threshold) and launches nothing.
      Sevyn._handlers.pointer({
        type: "button",
        x: cx,
        y: tileY,
        button: 1,
        pressed: true,
        nodeId: filesTile.nodeId,
      });
      moveTo(cx + 2, tileY);
      assert.equal(tiles(lastPresent().ops).length, 14, "no drag under the threshold");
      // Past Browser's centre: the tile lifts and the others slide —
      // the second move sees the armed drag and slots it at 2. The
      // drag visual renders synchronously in the move handler,
      // throttled to one commit per ~16ms, so the first move already
      // committed the lifted tile (the flush below is a no-op wait
      // kept for the mock's async cadence).
      moveTo(322, tileY);
      moveTo(322, tileY);
      await flush();
      assert.equal(
        tiles(lastPresent().ops).length,
        13,
        "dragged tile lifts out of the row",
      );
      // The dragged tile floats at the pointer: the mock lays text out
      // from its container's left edge, so the floating monogram sits
      // at pointer x minus half a tile, in the dock band.
      const floating = lastPresent().ops.find(
        (o) =>
          o.type === "text" &&
          o.text === "F" &&
          Math.abs(o.x - (322 - filesTile.w / 2)) < 3 &&
          Math.abs(o.y - filesTile.y) < 40,
      );
      assert.ok(floating, "dragged tile floats at the pointer");
      assert.equal(
        Sevyn._logs.filter((l) => l === "LAUNCH files").length,
        launchesBefore,
        "a drag never launches",
      );
      // Release commits: the log line, the persisted file, and the
      // re-rendered row all agree on [terminal, browser, files, ...].
      release(filesTile, 322, tileY);
      assert.equal(
        Sevyn._logs.filter((l) => l.startsWith("DOCK reorder")).length,
        reordersBefore + 1,
        "one reorder logged",
      );
      assert.ok(
        Sevyn._logs.some((l) => l === "DOCK reorder files to 3"),
        "reorder files to 3 logged",
      );
      const expectedOrder = [
        "terminal",
        "browser",
        "files",
        "settings",
        "music",
        "photos",
        "calendar",
        "notes",
        "calculator",
        "camera",
        "messages",
        "store",
        "calls",
      ];
      const expectedWrite =
        'EXEC sevyn files write /data/.sevyn/dock-order.json "' +
        JSON.stringify(expectedOrder).replace(/"/g, '\\"') +
        '"';
      assert.ok(
        Sevyn._logs.some((l) => l === expectedWrite),
        "order file written, logs=" + JSON.stringify(Sevyn._logs),
      );
      assert.deepEqual(
        tileGlyphs(lastPresent().ops).slice(0, 4),
        ["?", ">", "B", "F"],
        "row re-rendered from the persisted order, Launcher still first",
      );
    },
  );

  // Desktop icon drag (gap unit 17, audit #20): dragging Photos onto
  // Notes.txt's cell swaps them; the order persists through the file.
  // Window coords: Photos x 24..128, Notes.txt x 146..250, both at
  // y 70..162 — the second icon's centre (198, 116) is the target.
  await checkAsync(
    "desktop drag: Photos dragged onto Notes.txt lands at index 1 and persists",
    async () => {
      const last = lastPresent();
      assert.deepEqual(
        desktopNames(last.ops),
        ["Photos", "Notes.txt"],
        "desktop starts Photos, Notes.txt",
      );
      const photos = desktopItems(last.ops)[0];
      const cx = photos.x + photos.w / 2;
      const cy = photos.y + photos.h / 2;
      const reordersBefore = Sevyn._logs.filter((l) =>
        l.startsWith("DESKTOP reorder"),
      ).length;
      Sevyn._handlers.pointer({
        type: "button",
        x: cx,
        y: cy,
        button: 1,
        pressed: true,
        nodeId: photos.nodeId,
      });
      moveTo(198, cy);
      moveTo(198, cy);
      // The drag visual renders synchronously in the move handler,
      // throttled to one commit per ~16ms, so the first move already
      // committed the lifted icon (the flush below is a no-op wait
      // kept for the mock's async cadence).
      await flush();
      assert.equal(
        desktopItems(lastPresent().ops).length,
        1,
        "dragged icon lifts out of the grid",
      );
      // The dragged icon floats at the pointer: the mock lays text out
      // from its container's left edge, so the floating monogram sits
      // at pointer x minus half an icon, 29px above the pointer's y
      // (the monogram sits 14px above the 92px tile's centre).
      const floating = lastPresent().ops.find(
        (o) =>
          o.type === "text" &&
          o.text === "P" &&
          Math.abs(o.x - (198 - photos.w / 2)) < 3 &&
          Math.abs(o.y - (cy - 29)) < 5,
      );
      assert.ok(floating, "dragged icon floats at the pointer");
      release(photos, 198, cy);
      assert.equal(
        Sevyn._logs.filter((l) => l.startsWith("DESKTOP reorder")).length,
        reordersBefore + 1,
        "one reorder logged",
      );
      assert.ok(
        Sevyn._logs.some((l) => l === "DESKTOP reorder Photos to 1"),
        "reorder Photos to 1 logged",
      );
      const expectedWrite =
        'EXEC sevyn files write /data/.sevyn/desktop-order.json "' +
        JSON.stringify(["Notes.txt", "Photos"]).replace(/"/g, '\\"') +
        '"';
      assert.ok(
        Sevyn._logs.some((l) => l === expectedWrite),
        "order file written, logs=" + JSON.stringify(Sevyn._logs),
      );
      assert.deepEqual(
        desktopNames(lastPresent().ops),
        ["Notes.txt", "Photos"],
        "grid re-rendered from the persisted order",
      );
    },
  );

  // Desktop icon file drag (PR 4, root cause 1A): dragging an icon
  // off the desktop hands off to the compositor — the pointer
  // leaves the shell surface (a leave event, the Genesis path),
  // startFileDrag carries the paths + label, the chip clears, and
  // nothing reorders or launches. The dragend ends the session:
  // a later tap still opens Files. The grid order here is
  // [Notes.txt, Photos] (the reorder test above swapped them).
  await checkAsync(
    "desktop file drag: Photos dragged off the surface hands off with paths + label",
    async () => {
      const names = desktopNames(lastPresent().ops);
      assert.deepEqual(names, ["Notes.txt", "Photos"], "grid starts Notes, Photos");
      const photos = desktopItems(lastPresent().ops)[1];
      const cx = photos.x + photos.w / 2;
      const cy = photos.y + photos.h / 2;
      function fullSurfaceTintPresent() {
        return lastPresent().ops.some(
          (o) =>
            o.type === "rect" &&
            o.color === "#5B5BD626" &&
            o.w === 1024 &&
            o.h === 680 &&
            o.y === 32,
        );
      }
      const callsBefore = Sevyn._startFileDragCalls.length;
      const reordersBefore = Sevyn._logs.filter((l) =>
        l.startsWith("DESKTOP reorder"),
      ).length;
      const launchesBefore = Sevyn._logs.filter((l) => l === "LAUNCH files").length;
      Sevyn._handlers.pointer({
        type: "button",
        x: cx,
        y: cy,
        button: 1,
        pressed: true,
        nodeId: photos.nodeId,
      });
      moveTo(250, cy);
      moveTo(250, cy);
      await flush();
      assert.equal(
        desktopItems(lastPresent().ops).length,
        1,
        "dragged icon lifts out of the grid",
      );
      assert.ok(
        !fullSurfaceTintPresent(),
        "no drop tint while this desktop's own drag is local",
      );
      // The pointer leaves the shell surface (Genesis re-focuses
      // onto the window under it): the drag hands off.
      Sevyn._handlers.pointer({ type: "leave", x: 260, y: cy });
      assert.equal(Sevyn._startFileDragCalls.length, callsBefore + 1, "one handoff");
      assert.deepEqual(
        Sevyn._startFileDragCalls[callsBefore],
        ["/data/Desktop/Photos"],
        "handoff carries the icon's path",
      );
      assert.equal(
        Sevyn._startFileDragLabels[callsBefore],
        "Photos",
        "handoff carries the icon's label",
      );
      assert.equal(
        desktopItems(lastPresent().ops).length,
        2,
        "chip clears on handoff, grid whole again",
      );
      assert.equal(
        Sevyn._logs.filter((l) => l.startsWith("DESKTOP reorder")).length,
        reordersBefore,
        "a handoff never reorders",
      );
      assert.equal(
        Sevyn._logs.filter((l) => l === "LAUNCH files").length,
        launchesBefore,
        "a drag never launches",
      );
      // The dragend ends the session (dropped: the target took
      // it): the delayed refresh runs, and a later tap on Photos
      // still opens Files.
      Sevyn._handlers.dragDrop({ type: "dragend", dropped: true });
      await new Promise((r) => setTimeout(r, 200));
      const photosNow = desktopItems(lastPresent().ops)[1];
      click(photosNow);
      assert.equal(
        Sevyn._logs.filter((l) => l === "LAUNCH files").length,
        launchesBefore + 1,
        "tap after dragend still opens Files",
      );
    },
  );

  // Desktop multi-select file drag (PR 4): a marquee-selected pair
  // drags as one payload — both paths, "2 items" as the label.
  await checkAsync(
    "desktop file drag: marquee-selected pair hands off both paths",
    async () => {
      const surface = desktopSurfaceRect(lastPresent().ops);
      Sevyn._handlers.pointer({
        type: "button",
        x: 10,
        y: 200,
        button: 1,
        pressed: true,
        nodeId: surface.nodeId,
      });
      Sevyn._handlers.pointer({ type: "move", x: 300, y: 80 });
      Sevyn._handlers.pointer({
        type: "button",
        x: 300,
        y: 80,
        button: 1,
        pressed: false,
        nodeId: surface.nodeId,
      });
      const selected = desktopItems(lastPresent().ops).filter(
        (o) => o.color === "#FFFFFF29",
      ).length;
      assert.equal(selected, 2, "both icons selected");
      const photos = desktopItems(lastPresent().ops)[1];
      const cx = photos.x + photos.w / 2;
      const cy = photos.y + photos.h / 2;
      const callsBefore = Sevyn._startFileDragCalls.length;
      Sevyn._handlers.pointer({
        type: "button",
        x: cx,
        y: cy,
        button: 1,
        pressed: true,
        nodeId: photos.nodeId,
      });
      moveTo(250, cy);
      Sevyn._handlers.pointer({ type: "leave", x: 260, y: cy });
      assert.deepEqual(
        Sevyn._startFileDragCalls[callsBefore],
        ["/data/Desktop/Notes.txt", "/data/Desktop/Photos"],
        "handoff carries both selected paths, listing order",
      );
      assert.equal(
        Sevyn._startFileDragLabels[callsBefore],
        "2 items",
        "handoff labels the multi-drag",
      );
      Sevyn._handlers.dragDrop({ type: "dragend", dropped: false });
    },
  );

  // Desktop drag over the top bar cancels (PR 4): the file drag's
  // local path holds the last live cell while the pointer is over
  // the bar, and the release there commits nothing — no reorder,
  // no move, the grid unchanged.
  await checkAsync("desktop file drag: release over the top bar cancels", async () => {
    const photos = desktopItems(lastPresent().ops)[1];
    const cx = photos.x + photos.w / 2;
    const cy = photos.y + photos.h / 2;
    const reordersBefore = Sevyn._logs.filter((l) =>
      l.startsWith("DESKTOP reorder"),
    ).length;
    Sevyn._handlers.pointer({
      type: "button",
      x: cx,
      y: cy,
      button: 1,
      pressed: true,
      nodeId: photos.nodeId,
    });
    moveTo(cx, 10);
    release(photos, cx, 10);
    assert.equal(
      Sevyn._logs.filter((l) => l.startsWith("DESKTOP reorder")).length,
      reordersBefore,
      "no reorder on a top-bar release",
    );
    assert.deepEqual(
      desktopNames(lastPresent().ops),
      ["Notes.txt", "Photos"],
      "grid unchanged",
    );
  });

  // A dock tile dropped outside the dock cancels: no log, no write,
  // the row unchanged. Files is at index 3 after the reorder above.
  await checkAsync(
    "dock drag: dropping outside the dock cancels, order unchanged",
    async () => {
      const last = lastPresent();
      const glyphsBefore = tileGlyphs(last.ops);
      const filesIdx = glyphsBefore.indexOf("F");
      assert.equal(filesIdx, 3, "Files sits at index 3");
      const filesTile = tiles(last.ops)[filesIdx];
      const cx = filesTile.x + filesTile.w / 2;
      const tileY = 715.5;
      const reordersBefore = Sevyn._logs.filter((l) =>
        l.startsWith("DOCK reorder"),
      ).length;
      const writesBefore = Sevyn._logs.filter((l) =>
        l.includes("dock-order.json"),
      ).length;
      Sevyn._handlers.pointer({
        type: "button",
        x: cx,
        y: tileY,
        button: 1,
        pressed: true,
        nodeId: filesTile.nodeId,
      });
      // (500, 300) is above the dock's commit zone — the tile lifts,
      // but the release is outside it.
      moveTo(500, 300);
      moveTo(500, 300);
      // The drag visual renders synchronously in the move handler,
      // throttled to one commit per ~16ms, so the first move already
      // committed the lifted tile (the flush below is a no-op wait
      // kept for the mock's async cadence).
      await flush();
      assert.equal(tiles(lastPresent().ops).length, 13, "tile lifts mid-drag");
      release(filesTile, 500, 300);
      assert.equal(
        Sevyn._logs.filter((l) => l.startsWith("DOCK reorder")).length,
        reordersBefore,
        "no reorder logged for a cancelled drag",
      );
      assert.equal(
        Sevyn._logs.filter((l) => l.includes("dock-order.json")).length,
        writesBefore,
        "no order write for a cancelled drag",
      );
      assert.deepEqual(tileGlyphs(lastPresent().ops), glyphsBefore, "row unchanged");
    },
  );

  await checkAsync(
    "pointer hover is static: highlight + tooltip, icons never move",
    async () => {
      // Hover point from the dock's assumed geometry (1024x768, 13
      // apps, 50px tiles, 14px gaps: 842px pill at x91, tile 3
      // centre (320, 715.5); x302 is inside its half-pitch. Kevon removed magnification
      // 2026-12-20 because surrounding icons appeared to move:
      // every slot and every icon face must stay exactly resting
      // size/position, with only a highlight + tooltip added.
      const dockFaces = (ops) =>
        ops
          .filter(
            (o) =>
              o.type === "image" &&
              typeof o.asset === "string" &&
              o.asset.startsWith("/usr/share/sevyn/shell/icons/") &&
              !o.asset.includes("/symbols/"),
          )
          .sort((a, b) => a.x - b.x)
          .map((im) => [im.x, im.y, im.w, im.h]);
      const beforeTiles = tiles(lastPresent().ops).map((t) => [t.x, t.y, t.w, t.h]);
      const beforeFaces = dockFaces(lastPresent().ops);
      const presentsBefore = Sevyn._presents.length;
      Sevyn._handlers.pointer({ type: "enter", x: 302, y: 715.5 });
      await flush();
      const ops = lastPresent().ops;
      assert.deepEqual(
        tiles(ops).map((t) => [t.x, t.y, t.w, t.h]),
        beforeTiles,
        "slots unchanged on hover",
      );
      assert.deepEqual(dockFaces(ops), beforeFaces, "faces unchanged on hover");
      assert.ok(
        dockFaces(ops).every((f) => Math.abs(f[2] - 62.72) < 0.01),
        "all faces resting 62.72px, got " + dockFaces(ops),
      );
      assert.ok(
        ops.some(
          (o) => o.type === "rect" && o.color === "#ffffff2e" && o.w === 62 && o.h === 62,
        ),
        "hover highlight ring present",
      );
      assert.ok(
        ops.some(
          (o) =>
            o.type === "rect" &&
            o.color === "#1c1c22e6" &&
            o.w === 140 &&
            o.h === 28 &&
            o.y < 688,
        ),
        "hover tooltip present above the dock",
      );
      // Moving within the same tile presents nothing: no easing
      // loop and no pointer-rate re-render.
      const presentsAfterHover = Sevyn._presents.length;
      assert.ok(presentsAfterHover > presentsBefore, "hover presented once");
      Sevyn._handlers.pointer({ type: "move", x: 306, y: 718 });
      Sevyn._handlers.pointer({ type: "move", x: 298, y: 712 });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        Sevyn._presents.length,
        presentsAfterHover,
        "same-tile pointer moves present nothing",
      );
    },
  );

  await checkAsync("pointer move away clears hover, tiles stay flat", async () => {
    Sevyn._handlers.pointer({ type: "move", x: 512, y: 100 });
    await flush();
    const ops = lastPresent().ops;
    assert.ok(
      tiles(ops).every((t) => t.h === 56),
      "all tiles 56px, got " + JSON.stringify(tiles(ops).map((t) => t.h)),
    );
    assert.ok(
      !ops.some((o) => o.type === "rect" && o.color === "#ffffff2e"),
      "hover highlight cleared",
    );
    assert.ok(
      !ops.some((o) => o.type === "rect" && o.color === "#1c1c22e6" && o.w === 140),
      "hover tooltip cleared",
    );
    const faces = ops
      .filter(
        (o) =>
          o.type === "image" &&
          typeof o.asset === "string" &&
          o.asset.startsWith("/usr/share/sevyn/shell/icons/") &&
          !o.asset.includes("/symbols/"),
      )
      .map((im) => im.w);
    assert.ok(
      faces.every((w) => Math.abs(w - 62.72) < 0.01),
      "all faces resting 62.72px, got " + faces,
    );
  });

  // Menu bar + system menu (M5): the shell registers the system
  // menu at mount, the logo opens it at the mark's anchor, the
  // top bar shows the active app's name, and each pick runs. The
  // Genesis-drawn menu itself cannot paint in this harness (no
  // compositor — the mock answers the ops); the open/pick wiring
  // is what is proven here, and the menu on the GF65.
  await checkAsync("menu bar: shell registers the system menu at mount", () => {
    assert.equal(Sevyn._setMenuBarCalls.length, 1, "one registration");
    const menus = Sevyn._setMenuBarCalls[0];
    assert.equal(menus.length, 1, "the shell's bar is the system menu only");
    const system = menus[0];
    assert.equal(system.id, "system", "menu id is system");
    assert.equal(system.title, "", "no text title — the logo is the trigger");
    assert.deepEqual(
      system.items.map((i) => (i.separator ? "---" : i.id)),
      [
        "about",
        "settings",
        "app-store",
        "---",
        "force-quit",
        "---",
        "restart",
        "shutdown",
        "---",
        "lock",
      ],
      "decided items in macOS grouping",
    );
    assert.deepEqual(
      system.items.filter((i) => !i.separator).map((i) => i.label),
      [
        "About This SevynOS",
        "System Settings…",
        "App Store…",
        "Force Quit…",
        "Restart",
        "Shut Down",
        "Lock Screen",
      ],
      "decided labels, no Sleep / Log Out / Recent Items",
    );
  });

  // Genesis shell follow-ups (pin 79f20e41): appearance +
  // placement sent at mount, desktop context menu registered,
  // NO blur regions for top bar/dock (single Background surface
  // — a blur snapshot covers the icons and stalls the cursor;
  // see Dock.tsx), lock subscription snapshot.
  await checkAsync(
    "genesis shell: appearance/placement/context/no-blur/lock at mount",
    () => {
      assert.ok(Sevyn._menuAppearance, "menu appearance sent");
      assert.ok(
        Sevyn._menuAppearance.mode === "light" || Sevyn._menuAppearance.mode === "dark",
        "appearance mode is light|dark",
      );
      assert.match(
        Sevyn._menuAppearance.accent,
        /^#[0-9A-Fa-f]{6}$/,
        "appearance accent is resolved hex, not the accent name",
      );
      assert.equal(Sevyn._placementPolicy, "center", "placement-policy center");
      assert.ok(
        Array.isArray(Sevyn._contextMenu) &&
          Sevyn._contextMenu.some((i) => i.id === "open-files"),
        "desktop context menu registered",
      );
      assert.ok(
        !Sevyn._backdropBlur?.topbar,
        "no topbar blur region while shell is one surface",
      );
      assert.ok(
        !Sevyn._backdropBlur?.dock,
        "no dock blur region while shell is one surface",
      );
      assert.ok(
        Sevyn._logs.some((l) => l.startsWith("LOCK state unlocked reason=snapshot")),
        "lock snapshot consumed, logs=" + JSON.stringify(Sevyn._logs.slice(-20)),
      );
      // Bare-desktop context request answers inline; an app
      // frame's request is not the shell's to answer.
      const opensBefore = Sevyn._openMenuCalls.length;
      Sevyn._handlers.contextMenuRequested({
        session: "runtime:999",
        appId: "files",
        x: 10,
        y: 10,
      });
      assert.equal(
        Sevyn._openMenuCalls.length,
        opensBefore,
        "app-frame context request ignored by shell",
      );
      Sevyn._handlers.contextMenuRequested({
        session: "",
        appId: "",
        x: 120,
        y: 240,
      });
      assert.equal(
        Sevyn._openMenuCalls.length,
        opensBefore + 1,
        "bare-desktop context request opens inline menu",
      );
      fireMenuDismiss();
    },
  );

  await checkAsync("menu bar: Power button is gone from the tray", () => {
    const last = lastPresent();
    const texts = last.ops.filter((o) => o.type === "text").map((o) => o.text);
    assert.ok(!texts.includes("Power"), "no Power label in the bar");
    assert.ok(texts.includes("SevynOS"), "wordmark still present");
    assert.ok(
      texts.some((t) => t.includes("Wi-Fi")),
      "tray intact without Power",
    );
  });

  await checkAsync("menu bar: logo tap opens the system menu at the mark", () => {
    const last = lastPresent();
    tap(pressableAtText(last.ops, "SevynOS"));
    assert.deepEqual(
      Sevyn._openMenuCalls[Sevyn._openMenuCalls.length - 1],
      { menu: "system", x: 16, y: 32 },
      "openMenu at the mark's anchor (padX 16, bar bottom 32)",
    );
    assert.ok(
      Sevyn._logs.some((l) => l === "MENU open system ok"),
      "open attempt logged",
    );
  });

  await checkAsync("menu bar: focus change shows the active app's name", async () => {
    const allTexts = () =>
      lastPresent()
        .ops.filter((o) => o.type === "text")
        .map((o) => o.text);
    Sevyn._handlers.focusChanged({ appId: "files", title: "Files" });
    await tick();
    assert.ok(allTexts().includes("Files"), "Files in the bar");
    assert.ok(allTexts().includes("SevynOS"), "wordmark stays");
    // An unknown app id falls back to the window title.
    Sevyn._handlers.focusChanged({ appId: "nope", title: "Odd Title" });
    await tick();
    assert.ok(allTexts().includes("Odd Title"), "title fallback");
    // No focused window: the desktop — the name goes away.
    Sevyn._handlers.focusChanged({ appId: "", title: "" });
    await tick();
    assert.ok(!allTexts().includes("Files"), "name clears on desktop");
    assert.ok(!allTexts().includes("Odd Title"), "title clears too");
  });

  await checkAsync(
    "dock: minimized window gets a tile right of the separator, click restores, tile drops",
    async () => {
      const separator = () =>
        lastPresent().ops.find(
          (o) => o.type === "rect" && o.w === 1 && o.color === "#ffffff33",
        );
      const baseline = tiles(lastPresent().ops).length;
      assert.equal(separator(), undefined, "no separator with nothing minimized");
      // Minimize Files: Genesis broadcasts minimized-changed; the
      // dock gains a tile right of a separator, title on the tile.
      Sevyn._handlers.minimizedChanged({
        session: "runtime:4242",
        appId: "files",
        title: "Files \u2014 Documents",
        minimized: true,
      });
      await tick();
      let now = tiles(lastPresent().ops);
      assert.equal(now.length, baseline + 1, "minimized tile appears");
      const sep = separator();
      assert.ok(sep, "separator appears with the minimized section");
      const minTile = now[now.length - 1];
      assert.ok(minTile.x > sep.x, "minimized tile is right of the separator");
      assert.ok(
        lastPresent().ops.some(
          (o) => o.type === "text" && o.text === "Files \u2014 Documents",
        ),
        "window title rides the minimized tile",
      );
      // A duplicate minimize is a no-op (same window, one tile).
      Sevyn._handlers.minimizedChanged({
        session: "runtime:4242",
        appId: "files",
        title: "Files \u2014 Documents",
        minimized: true,
      });
      await tick();
      assert.equal(
        tiles(lastPresent().ops).length,
        baseline + 1,
        "duplicate minimize adds no second tile",
      );
      // Clicking the tile restores via focusApp (Genesis
      // unminimizes on activate).
      const focusBefore = Sevyn._logs.filter((l) => l === "FOCUS files").length;
      tap(minTile);
      await tick();
      assert.equal(
        Sevyn._logs.filter((l) => l === "FOCUS files").length,
        focusBefore + 1,
        "minimized tile click focuses the app",
      );
      // Restore: minimized:false drops the tile and the separator.
      Sevyn._handlers.minimizedChanged({
        session: "runtime:4242",
        appId: "files",
        title: "Files \u2014 Documents",
        minimized: false,
      });
      await tick();
      assert.equal(tiles(lastPresent().ops).length, baseline, "tile drops on restore");
      assert.equal(separator(), undefined, "separator drops with the last tile");
      // Close-while-minimized arrives as the same minimized:false.
      Sevyn._handlers.minimizedChanged({
        session: "runtime:4243",
        appId: "notes",
        title: "Notes",
        minimized: true,
      });
      await tick();
      assert.equal(tiles(lastPresent().ops).length, baseline + 1, "notes tile appears");
      Sevyn._handlers.minimizedChanged({
        session: "runtime:4243",
        appId: "notes",
        title: "Notes",
        minimized: false,
      });
      await tick();
      assert.equal(
        tiles(lastPresent().ops).length,
        baseline,
        "tile drops on close-while-minimized",
      );
      // Unknown restore / identity-less announce: no tile, no crash.
      Sevyn._handlers.minimizedChanged({
        session: "runtime:9999",
        appId: "files",
        title: "Files",
        minimized: false,
      });
      Sevyn._handlers.minimizedChanged({
        session: "runtime:4244",
        appId: "",
        title: "",
        minimized: true,
      });
      await tick();
      assert.equal(tiles(lastPresent().ops).length, baseline, "no-op events add nothing");
      assert.equal(separator(), undefined, "still no separator");
    },
  );

  // About + Force Quit (PR 6) no longer render in the shell: the
  // picks spawn them as real toplevel windows through `sevyn
  // dialog`, and the dialogs themselves run in their own contexts
  // (aboutSevyn / forceQuitSevyn) below. The shell proves the pick
  // runs the verb and renders nothing; the dialog contexts prove
  // the dialogs' content and buttons.
  await checkAsync("system menu: About pick opens the dialog window", async () => {
    const execsBefore = Sevyn._logs.filter((l) =>
      l.startsWith("EXEC sevyn dialog "),
    ).length;
    Sevyn._handlers.menuPick({ menu: "system", item: "about" });
    await tick();
    assert.deepEqual(
      Sevyn._logs.filter((l) => l.startsWith("EXEC sevyn dialog ")).slice(execsBefore),
      ["EXEC sevyn dialog about"],
      "About pick runs the dialog verb",
    );
    assert.ok(
      !lastPresent().ops.some((o) => o.type === "text" && o.text === "GF65 Thin 10UE"),
      "no About panel in the shell any more",
    );
  });

  await checkAsync("dialog window: About shows the machine's data", async () => {
    await tick();
    const texts = dialogTexts(lastDialogPresent(aboutSevyn).ops);
    for (const expected of [
      "GF65 Thin 10UE",
      "REV:1.0",
      "Intel(R) Core(TM) i7-10750H CPU @ 2.60GHz",
      "Intel Graphics (8086:9BC4)",
      "16 GB",
      "SevynOS (512 GB)",
      "K123456789",
      "0.2.0",
      "© 2026 SevynOS. All rights reserved.",
    ]) {
      assert.ok(texts.includes(expected), "About shows " + expected);
    }
    assert.ok(texts.includes("More Info…"), "More Info button present");
    assert.ok(texts.includes("Done"), "Done button present");
    // P2 dark-mode proof: the dialog panel follows the mode — dark
    // surface while the mode is dark.
    assert.ok(
      lastDialogPresent(aboutSevyn).ops.some(
        (o) => o.type === "rect" && o.w === 360 && o.color === "#1F2937",
      ),
      "About panel uses the dark surface in dark mode",
    );
  });

  await checkAsync("dialog window: About Done closes the window", async () => {
    const closesBefore = aboutSevyn._logs.filter((l) => l === "CLOSEAPP").length;
    tapDialog(aboutSevyn, pressableAtText(lastDialogPresent(aboutSevyn).ops, "Done"));
    await tick();
    assert.equal(
      aboutSevyn._logs.filter((l) => l === "CLOSEAPP").length,
      closesBefore + 1,
      "Done closes the dialog window",
    );
  });

  await checkAsync("dialog window: About More Info opens Settings", async () => {
    tapDialog(
      aboutSevyn,
      pressableAtText(lastDialogPresent(aboutSevyn).ops, "More Info…"),
    );
    assert.ok(
      aboutSevyn._logs.some((l) => l === "LAUNCH settings"),
      "Settings launched",
    );
    assert.ok(
      aboutSevyn._logs.some((l) => l === "CLOSEAPP"),
      "About window closes after More Info",
    );
  });

  await checkAsync("system menu: Settings and App Store picks launch", () => {
    Sevyn._handlers.menuPick({ menu: "system", item: "settings" });
    assert.ok(
      Sevyn._logs.some((l) => l === "LAUNCH settings"),
      "Settings launched",
    );
    Sevyn._handlers.appEvent("EVENT LAUNCHED settings");
    Sevyn._handlers.menuPick({ menu: "system", item: "app-store" });
    assert.ok(
      Sevyn._logs.some((l) => l === "LAUNCH store"),
      "Store launched",
    );
    Sevyn._handlers.appEvent("EVENT LAUNCHED store");
    Sevyn._handlers.appEvent("EVENT STOPPED settings signal 15");
    Sevyn._handlers.appEvent("EVENT STOPPED store signal 15");
  });

  await checkAsync("system menu: power picks run the power verbs", () => {
    const execs = () => Sevyn._logs.filter((l) => l.startsWith("EXEC "));
    const before = execs().length;
    Sevyn._handlers.menuPick({ menu: "system", item: "shutdown" });
    Sevyn._handlers.menuPick({ menu: "system", item: "restart" });
    Sevyn._handlers.menuPick({ menu: "system", item: "lock" });
    assert.deepEqual(
      execs().slice(before),
      ["EXEC sevyn poweroff", "EXEC sevyn reboot", "EXEC sevyn lock"],
      "power verbs in pick order",
    );
  });

  await checkAsync("system menu: Force Quit pick opens the dialog window", async () => {
    const execsBefore = Sevyn._logs.filter((l) =>
      l.startsWith("EXEC sevyn dialog "),
    ).length;
    Sevyn._handlers.menuPick({ menu: "system", item: "force-quit" });
    await tick();
    assert.deepEqual(
      Sevyn._logs.filter((l) => l.startsWith("EXEC sevyn dialog ")).slice(execsBefore),
      ["EXEC sevyn dialog force-quit"],
      "Force Quit pick runs the dialog verb",
    );
    assert.ok(
      !lastPresent().ops.some((o) => o.type === "text" && o.text === "Force Quit"),
      "no Force Quit panel in the shell any more",
    );
  });

  await checkAsync(
    "dialog window: Force Quit lists running apps and quits one",
    async () => {
      forceQuitSevyn._handlers.appEvent("EVENT LAUNCHED calculator");
      await tick();
      const texts = dialogTexts(lastDialogPresent(forceQuitSevyn).ops);
      assert.ok(texts.includes("Force Quit"), "dialog title");
      assert.ok(texts.includes("Calculator"), "running app listed");
      tapDialog(
        forceQuitSevyn,
        pressableAtText(lastDialogPresent(forceQuitSevyn).ops, "Calculator"),
      );
      assert.ok(
        forceQuitSevyn._logs.some((l) => l === "EXEC sevyn app close calculator"),
        "force quit runs sevyn app close",
      );
      assert.ok(
        forceQuitSevyn._logs.some((l) => l === "CLOSEAPP"),
        "dialog window closes after quit",
      );
      forceQuitSevyn._handlers.appEvent("EVENT STOPPED calculator signal 15");
    },
  );

  await checkAsync(
    "dialog window: Force Quit Cancel dismisses without quitting",
    async () => {
      forceQuitSevyn._handlers.appEvent("EVENT LAUNCHED calculator");
      await tick();
      // The dialog re-renders on the app event, so the assertion is
      // on the app-close verb specifically — not on the total exec
      // count. The logs accumulate across checks, so snapshot the
      // count first.
      const closesBefore = forceQuitSevyn._logs.filter((l) =>
        l.startsWith("EXEC sevyn app close "),
      ).length;
      tapDialog(
        forceQuitSevyn,
        pressableAtText(lastDialogPresent(forceQuitSevyn).ops, "Cancel"),
      );
      assert.equal(
        forceQuitSevyn._logs.filter((l) => l.startsWith("EXEC sevyn app close ")).length,
        closesBefore,
        "no app close on Cancel",
      );
      assert.ok(
        forceQuitSevyn._logs.some((l) => l === "CLOSEAPP"),
        "dialog window closes on Cancel",
      );
      forceQuitSevyn._handlers.appEvent("EVENT STOPPED calculator signal 15");
    },
  );

  // In-call dialog (notifications): the sevyn-incall kind renders
  // the caller (resolved from the call's room), a live timer from
  // 0:00, and a red End call; a call-ended push for its call closes
  // it, and End runs `sevyn comms hangup` + clears the key.
  await checkAsync("dialog window: In-call shows the caller and 0:00", async () => {
    // flush(), not a single tick: the dialog mounts async and the
    // mount render occasionally lands after one macrotask.
    await flush();
    const texts = dialogTexts(lastDialogPresent(incallSevyn).ops);
    assert.ok(texts.includes("Jordan"), "caller name from the call's room");
    assert.ok(texts.includes("0:00"), "timer starts at 0:00");
    assert.ok(texts.includes("End call"), "End call button present");
  });

  await checkAsync("dialog window: In-call timer ticks each second", async () => {
    await new Promise((r) => setTimeout(r, 1100));
    await tick();
    const texts = dialogTexts(lastDialogPresent(incallSevyn).ops);
    assert.ok(
      texts.includes("0:01"),
      "timer reads 0:01 after one second, got " + JSON.stringify(texts),
    );
  });

  await checkAsync(
    "dialog window: In-call ignores call-ended for another call",
    async () => {
      const closesBefore = incallSevyn._logs.filter((l) => l === "CLOSEAPP").length;
      incallSevyn._commsHandler({ kind: "call-ended", callId: "call-someone-else" });
      await tick();
      assert.equal(
        incallSevyn._logs.filter((l) => l === "CLOSEAPP").length,
        closesBefore,
        "no close for another call",
      );
    },
  );

  await checkAsync(
    "dialog window: In-call closes on call-ended for its call",
    async () => {
      const closesBefore = incallSevyn._logs.filter((l) => l === "CLOSEAPP").length;
      incallSevyn._commsHandler({ kind: "call-ended", callId: INCALL_CALL_ID });
      await tick();
      assert.equal(
        incallSevyn._logs.filter((l) => l === "CLOSEAPP").length,
        closesBefore + 1,
        "call-ended closes the dialog window",
      );
      assert.ok(
        incallSevyn._setStatusCalls.some(
          ([k, v]) => k === "calls.activeCall" && v === "",
        ),
        "call-ended clears the active-call key",
      );
    },
  );

  await checkAsync("dialog window: In-call End call hangs up and closes", async () => {
    // A fresh dialog: the first one already closed on call-ended.
    const fresh = makeInCallContext();
    vm.runInContext(dialogBundleSrc, fresh.sandbox, { filename: "dialog.js" });
    await tick();
    const freshSevyn = fresh.sevyn;
    assert.ok(
      dialogTexts(lastDialogPresent(freshSevyn).ops).includes("0:00"),
      "fresh dialog starts at 0:00",
    );
    tapDialog(freshSevyn, pressableAtText(lastDialogPresent(freshSevyn).ops, "End call"));
    await tick();
    assert.ok(
      freshSevyn._logs.some((l) => l === "EXEC sevyn comms hangup " + INCALL_CALL_ID),
      "End runs sevyn comms hangup",
    );
    assert.ok(
      freshSevyn._setStatusCalls.some(([k, v]) => k === "calls.activeCall" && v === ""),
      "End clears the active-call key",
    );
    assert.ok(
      freshSevyn._logs.some((l) => l === "CLOSEAPP"),
      "End closes the dialog window",
    );
  });

  await checkAsync("system menu: a pick for another menu is a no-op", () => {
    const logsBefore = Sevyn._logs.length;
    Sevyn._handlers.menuPick({ menu: "file", item: "open" });
    assert.equal(Sevyn._logs.length, logsBefore, "no log or exec for a foreign menu");
  });

  // Notifications (mockup as spec): the overlay owns the store
  // (/data/.sevyn/notifications.json, through the same canned
  // orderFiles answers as the order store) and the banner/Center;
  // the shell owns the bell/clock + dock badge, driven by the
  // `notifications.unread` key the overlay publishes. Status is
  // copied across processes by the test, the way statusd would
  // broadcast it. The comms feed is the mock's subscribeComms
  // (handlers.comms), the way the host delivers a timeline push.
  const NOTIF_ROOM = "!dm-call:test.local";
  const fireComms = (ev) => overlaySevyn._handlers.comms(ev);
  const overlayStore = () => {
    const raw = orderFiles["/data/.sevyn/notifications.json"];
    if (!raw) return { v: 1, focus: false, items: [] };
    return JSON.parse(raw);
  };
  const overlayPublished = (key, value) =>
    overlaySevyn._setStatusCalls.some(([k, v]) => k === key && v === value);
  // The bell in the tray (28x28 hit area, 20x20 symbol): the
  // smallest hit rect containing the symbol's centre is its
  // Pressable — the trayControlRect pattern.
  const trayBellRect = (ops) => {
    const img = ops.find((o) => o.type === "image" && o.asset.endsWith("bell.png"));
    assert.ok(img, "bell icon in tray");
    const cx = img.x + img.w / 2;
    const cy = img.y + img.h / 2;
    return smallestRectAt(ops, cx, cy);
  };
  const redRects = (ops) => ops.filter((o) => o.type === "rect" && o.color === "#ff3b30");
  // The overlay hides itself when it has nothing to show
  // (setOverlayVisible(false) during render). The mock's
  // presentRoot re-presents the last non-empty frame when the tree
  // goes empty — the "never blank the window" guard, written for
  // apps — so a dismissed banner cannot be asserted from the
  // present ops; the hide call is the observable. On the device
  // the hide lands before the stale present, so the surface is
  // hidden and the stale frame is never composited.
  const overlayHidden = () =>
    overlaySevyn._setOverlayVisibleCalls[
      overlaySevyn._setOverlayVisibleCalls.length - 1
    ] === false;

  await checkAsync("notifications: message arrival shows the banner", async () => {
    fireComms({
      kind: "comms-event",
      roomId: NOTIF_ROOM,
      eventId: "evt-1",
      type: "m.room.message",
      sender: "@jordan:sevynid.com",
      body: "Are we still on for tonight?",
      ts: Date.now(),
    });
    await tick();
    const texts = overlayTexts(lastOverlayPresent().ops);
    assert.ok(texts.includes("Jordan"), "banner shows the sender short name");
    assert.ok(texts.includes("Are we still on for tonight?"), "banner shows the preview");
    assert.ok(texts.includes("Reply"), "banner offers Reply");
    assert.ok(texts.includes("Open"), "banner offers Open");
    assert.ok(
      overlayPublished("notifications.unread", "1"),
      "overlay publishes unread=1",
    );
    assert.equal(overlayStore().items.length, 1, "message stored, not only shown");
    assert.equal(overlayStore().items[0].read, false, "stored unread");
  });

  await checkAsync("notifications: banner Reply sends without marking read", async () => {
    tapOverlay(pressableAtText(lastOverlayPresent().ops, "Reply"));
    await tick();
    typeOverlay("on my way");
    pressEnterOverlay();
    await tick();
    assert.ok(
      overlaySevyn._logs.some(
        (l) => l === 'EXEC sevyn comms send "' + NOTIF_ROOM + '" "on my way"',
      ),
      "Reply runs sevyn comms send, logs=" + JSON.stringify(overlaySevyn._logs),
    );
    assert.equal(overlayStore().items[0].read, false, "Reply does not mark read");
    assert.ok(overlayHidden(), "banner dismisses after Reply (overlay hides itself)");
  });

  await checkAsync(
    "notifications: tapping the banner opens the thread and marks it read",
    async () => {
      fireComms({
        kind: "comms-event",
        roomId: NOTIF_ROOM,
        eventId: "evt-2",
        type: "m.room.message",
        sender: "@jordan:sevynid.com",
        body: "See you at 7",
        ts: Date.now(),
      });
      await tick();
      tapOverlay(pressableAtText(lastOverlayPresent().ops, "See you at 7"));
      await tick();
      assert.ok(
        overlayPublished("messages.openRoom", NOTIF_ROOM),
        "banner tap sets messages.openRoom",
      );
      const items = overlayStore().items;
      assert.equal(
        items.find((n) => n.id === "evt-2").read,
        true,
        "opened thread marked read",
      );
      // Note 2: opening the thread clears the whole thread — the
      // replied-to message in the same room clears too.
      assert.equal(
        items.find((n) => n.id === "evt-1").read,
        true,
        "opening the room clears the thread's earlier message too",
      );
      assert.ok(overlayPublished("notifications.unread", "0"), "unread back to 0");
      assert.ok(
        overlayHidden(),
        "banner dismisses after the open tap (overlay hides itself)",
      );
    },
  );

  await checkAsync("notifications: bell dot + dock badge count the unread", async () => {
    setShellStatus("notifications.unread", "1");
    await tick();
    const ops = lastPresent().ops;
    assert.equal(
      redRects(ops).length,
      2,
      "bell dot + dock badge, got " + JSON.stringify(redRects(ops)),
    );
    const badge = ops.find((o) => o.type === "text" && o.text === "1");
    assert.ok(badge, "dock badge shows the count");
  });

  await checkAsync(
    "notifications: bell opens the Center; Clear All empties it",
    async () => {
      click(trayBellRect(lastPresent().ops));
      await tick();
      assert.ok(
        Sevyn._setStatusCalls.some(
          ([k, v]) => k === "notifications.center" && v === "open",
        ),
        "bell tap sets notifications.center=open",
      );
      setOverlayStatus("notifications.center", "open");
      await tick();
      const texts = overlayTexts(lastOverlayPresent().ops);
      assert.ok(texts.includes("Notification Center"), "Center header");
      assert.ok(texts.includes("Clear All"), "Clear All present");
      assert.ok(
        texts.includes("Are we still on for tonight?"),
        "Center lists the missed message",
      );
      tapOverlay(pressableAtText(lastOverlayPresent().ops, "Clear All"));
      await tick();
      assert.equal(overlayStore().items.length, 0, "Clear All empties the store");
      assert.ok(
        overlayPublished("notifications.unread", "0"),
        "Clear All resets the badge",
      );
      assert.ok(
        overlayTexts(lastOverlayPresent().ops).includes(
          "No notifications. New messages will collect here.",
        ),
        "Center empty state",
      );
      setShellStatus("notifications.unread", "0");
      await tick();
      assert.equal(
        redRects(lastPresent().ops).length,
        0,
        "bell dot + dock badge clear with the store",
      );
    },
  );

  await checkAsync(
    "notifications: Focus suppresses the banner but keeps the badge",
    async () => {
      // Close the Center first: with it open the new item would
      // list there, and the check could not tell a banner from the
      // Center's list.
      setOverlayStatus("notifications.center", "closed");
      await tick();
      setOverlayStatus("notifications.focus", "on");
      setShellStatus("notifications.focus", "on");
      await tick();
      fireComms({
        kind: "comms-event",
        roomId: NOTIF_ROOM,
        eventId: "evt-3",
        type: "m.room.message",
        sender: "@jordan:sevynid.com",
        body: "Quiet one",
        ts: Date.now(),
      });
      await tick();
      assert.ok(
        !overlayTexts(lastOverlayPresent().ops).includes("Reply"),
        "no banner while Focus is on",
      );
      assert.ok(overlayHidden(), "overlay stays hidden — no banner to show");
      assert.equal(overlayStore().items.length, 1, "Focus still collects");
      assert.ok(
        overlayPublished("notifications.unread", "1"),
        "badge still counts under Focus",
      );
      const ops = lastPresent().ops;
      assert.ok(
        ops.some((o) => o.type === "image" && o.asset.endsWith("moon.png")),
        "moon replaces the bell while Focus is on",
      );
      assert.ok(
        !ops.some((o) => o.type === "image" && o.asset.endsWith("bell.png")),
        "no bell while Focus is on",
      );
      setOverlayStatus("notifications.focus", "off");
      setShellStatus("notifications.focus", "off");
      await tick();
    },
  );

  await checkAsync(
    "notifications: incoming call banner Declines to a Missed call",
    async () => {
      fireComms({
        kind: "call-incoming",
        callId: "call-e2e-1",
        roomId: NOTIF_ROOM,
        peer: "@jordan:sevynid.com",
        video: true,
      });
      await tick();
      const texts = overlayTexts(lastOverlayPresent().ops);
      assert.ok(texts.includes("Incoming video call…"), "call banner body");
      assert.ok(texts.includes("Accept"), "call banner offers Accept");
      assert.ok(texts.includes("Decline"), "call banner offers Decline");
      tapOverlay(pressableAtText(lastOverlayPresent().ops, "Decline"));
      await tick();
      assert.ok(
        overlaySevyn._logs.some((l) => l === "EXEC sevyn comms hangup call-e2e-1"),
        "Decline hangs up",
      );
      const missed = overlayStore().items.find((n) => n.id === "call-e2e-1");
      assert.ok(missed, "declined call kept in the store");
      assert.equal(missed.body, "Missed call", "declined call becomes Missed call");
      assert.equal(missed.read, false, "missed call stays unread");
    },
  );

  await checkAsync(
    "notifications: incoming call banner Accept answers + opens the in-call card",
    async () => {
      fireComms({
        kind: "call-incoming",
        callId: "call-e2e-2",
        roomId: NOTIF_ROOM,
        peer: "@jordan:sevynid.com",
        video: false,
      });
      await tick();
      tapOverlay(pressableAtText(lastOverlayPresent().ops, "Accept"));
      await tick();
      assert.ok(
        overlaySevyn._logs.some((l) => l === "EXEC sevyn comms answer call-e2e-2"),
        "Accept answers the call",
      );
      assert.ok(
        overlayPublished("calls.activeCall", "call-e2e-2"),
        "Accept sets calls.activeCall",
      );
      assert.ok(
        overlaySevyn._logs.some((l) => l === "EXEC sevyn dialog incall"),
        "Accept launches the in-call dialog",
      );
      assert.equal(
        overlayStore().items.find((n) => n.id === "call-e2e-2").read,
        true,
        "answered call marked read",
      );
    },
  );

  await checkAsync("notifications: Store download banner", async () => {
    setOverlayStatus("store.downloadComplete", "solitaire");
    await tick();
    assert.ok(
      overlayTexts(lastOverlayPresent().ops).includes(
        "solitaire finished downloading and is ready to play",
      ),
      "download banner body",
    );
    tapOverlay(pressableAtText(lastOverlayPresent().ops, "Open solitaire"));
    await tick();
    const dl = overlayStore().items.find((n) => n.kind === "download");
    assert.ok(dl, "download item stored");
    assert.equal(dl.read, true, "opening the download marks it read");
  });

  await checkAsync(
    "notifications: developer post arrives through the inbox",
    async () => {
      orderFiles["/data/.sevyn/notifications-inbox/n_e2e_1.json"] = JSON.stringify({
        v: 1,
        id: "n_e2e_1",
        appId: "messages",
        title: "Messages",
        body: "A developer post",
        ts: Date.now(),
        actions: [{ type: "open-app", appId: "messages" }],
      });
      setOverlayStatus("notifications.post", "n_e2e_1");
      await tick();
      assert.ok(
        overlayTexts(lastOverlayPresent().ops).includes("A developer post"),
        "permitted post banners",
      );
      orderFiles["/data/.sevyn/notifications-inbox/n_e2e_2.json"] = JSON.stringify({
        v: 1,
        id: "n_e2e_2",
        appId: "notes",
        title: "Notes",
        body: "A spoofed post",
        ts: Date.now(),
        actions: [{ type: "open-app", appId: "notes" }],
      });
      setOverlayStatus("notifications.post", "n_e2e_2");
      await tick();
      assert.ok(
        !overlayTexts(lastOverlayPresent().ops).includes("A spoofed post"),
        "post without the permission never banners",
      );
      assert.ok(
        overlaySevyn._logs.some((l) => l.includes("NOTIFY drop post=n_e2e_2")),
        "dropped post is logged",
      );
    },
  );

  await checkAsync(
    "notifications: system post arrives without an app manifest (screenshot)",
    async () => {
      // Gap unit 23: `sevyn screenshot` posts as the reserved system
      // id — no installed app, no manifest permission. The overlay
      // must deliver it (and keep dropping spoofed app posts above).
      orderFiles["/data/.sevyn/notifications-inbox/n_e2e_3.json"] = JSON.stringify({
        v: 1,
        id: "n_e2e_3",
        appId: "system",
        title: "Screenshot saved",
        body: "Saved to Pictures: Screenshot 2026-12-12 at 6.39.00.png",
        ts: Date.now(),
        actions: [{ type: "open-app", appId: "photos" }],
      });
      setOverlayStatus("notifications.post", "n_e2e_3");
      await tick();
      assert.ok(
        overlayTexts(lastOverlayPresent().ops).includes("Screenshot saved"),
        "system post banners",
      );
      const item = overlayStore().items.find((n) => n.id === "n_e2e_3");
      assert.ok(item, "system post stored");
      assert.equal(item.appId, "system", "system post keeps the system id");
      assert.deepEqual(
        item.action,
        { type: "open-app", appId: "photos" },
        "system post action opens Photos",
      );
      assert.ok(
        !overlaySevyn._logs.some((l) => l.includes("NOTIFY drop post=n_e2e_3")),
        "system post is not dropped",
      );
    },
  );

  // AI sidebar (phase 3 + redesign §8): the corner button opens a
  // 360px sidebar; a typed question runs a chat turn and shows the
  // prose + receipt; the header toggles full screen and closes back
  // to the button. A click is press + release now (AiButton defers
  // the tap to release so a press-and-hold never also opens the
  // sidebar — see the Quick Ask checks below). Sizes, not positions,
  // are what this test proves — the mock's vertical layout ignores
  // auto-height siblings (see the hover check above); placement is
  // proven in QEMU (m9-check).
  await checkAsync("AI button present, 56px, with sparkles glyph", () => {
    const last = lastPresent();
    const btn = aiButtonRect(last.ops);
    assert.ok(btn, "AI button rect present");
    // P2: the disc is the resolved accent fill for the mode
    // (violet dark here), not a hardcoded violet.
    assert.equal(btn.color, "#8B8BFF", "AI button uses the accent fill");
    assert.ok(
      hasGlyph(last.ops, "ionicons", "sparkles"),
      "AI sparkles glyph present",
    );
  });

  await checkAsync("click the AI button opens the sidebar", () => {
    const last = lastPresent();
    click(aiButtonRect(last.ops));
    // The button SETs ai.overlay=open in the shell's process; the
    // overlay is a second process, so statusd's broadcast has to
    // reach it too — the test mirrors the key (see the overlay
    // setup above). The sidebar paints in the overlay's present;
    // the button hides in the shell's.
    setOverlayStatus("ai.overlay", "open");
    const after = lastOverlayPresent();
    const texts = overlayTexts(after.ops);
    assert.ok(
      texts.some((t) => t.includes("Ask the AI to do something")),
      "sidebar empty state shown",
    );
    // Redesign §8: the empty chat greets with quick prompt pills.
    for (const pill of ["Launch Settings", "Find system logs", "Build a timer app"]) {
      assert.ok(texts.includes(pill), "quick pill shown: " + pill);
    }
    assert.ok(texts.includes("Full screen"), "full-screen toggle shown");
    assert.ok(texts.includes("Close"), "close shown");
    assert.ok(texts.includes("Standard"), "standard mode mark shown");
    assert.ok(sidebarRect(after.ops, 360), "360px sidebar panel present");
    assert.ok(!aiButtonRect(lastPresent().ops), "button hidden while sidebar open");
  });

  await checkAsync(
    "god mode push shows the crown in the tray and GOD in the sidebar header",
    () => {
      // god_mode is read by both processes (the tray in the shell,
      // the sidebar header in the overlay), so the push reaches both.
      Sevyn._status["ai.god_mode"] = "on";
      Sevyn._handlers.status({ key: "ai.god_mode", value: "on" });
      setOverlayStatus("ai.god_mode", "on");
      const after = lastOverlayPresent();
      // The tray GOD pill is a vector crown glyph, not
      // text — the sidebar header still shows the GOD text mark.
      const gods = after.ops.filter((o) => o.type === "text" && o.text === "GOD");
      assert.equal(gods.length, 1, "GOD text in sidebar header, got " + gods.length);
      // Redesign §8: the GOD pill is 20px high (amber #B45309).
      const godPill = after.ops.find((o) => o.type === "rect" && o.color === "#B45309");
      assert.ok(godPill, "GOD pill rect present");
      assert.equal(godPill.h, 20, "GOD pill 20px high, got " + godPill.h);
      assert.equal(godPill.radius, 6, "GOD pill radius 6");
      assert.ok(
        hasGlyph(lastPresent().ops, "material-community", "crown"),
        "crown glyph in tray",
      );
      Sevyn._status["ai.god_mode"] = "off";
      Sevyn._handlers.status({ key: "ai.god_mode", value: "off" });
      setOverlayStatus("ai.god_mode", "off");
    },
  );

  // AI sidebar (phase 3): the first send opens a conversation
  // (CHAT NEW) and shows the model's prose + receipt; the second
  // send reuses the same id and its prose references the first turn
  // (memory across turns) with no receipt (no actions ran).
  await checkAsync(
    "first send opens a conversation and shows prose + receipt",
    async () => {
      // The input is autoFocus in the overlay, so key events go to
      // the overlay's handler; the chat runs (and logs) there too.
      typeOverlay("list the installed apps");
      pressEnterOverlay();
      await flush();
      assert.ok(
        overlaySevyn._logs.some((l) => l === "EXEC sevyn ai chat new"),
        "chat new run, logs=" + JSON.stringify(overlaySevyn._logs),
      );
      assert.ok(
        overlaySevyn._logs.some(
          (l) => l === "EXEC sevyn ai chat chat-1 list the installed apps",
        ),
        "chat turn run, logs=" + JSON.stringify(overlaySevyn._logs),
      );
      const after = lastOverlayPresent();
      const texts = overlayTexts(after.ops);
      assert.ok(
        texts.some((t) => t.includes("list the installed apps")),
        "user bubble shown",
      );
      assert.ok(
        texts.some((t) => t.includes("You have 15 apps installed")),
        "prose shown, texts=" + JSON.stringify(texts),
      );
      assert.ok(texts.includes("✓"), "receipt check shown");
      assert.ok(
        texts.some((t) => t.includes("1 allowed, 0 denied, 0 failed")),
        "receipt shown, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        overlaySevyn._logs.some(
          (l) => l === "AI-SIDEBAR chat allowed=1 denied=0 failed=0",
        ),
        "sidebar marker logged",
      );
      // Redesign §8: user bubbles cap at 280px with radius 10, and
      // the input well is 40px with radius 10 (dark tint #8B8BFF33,
      // sunken #111827).
      const bubble = after.ops.find((o) => o.type === "rect" && o.color === "#8B8BFF33");
      assert.ok(bubble, "user bubble rect present");
      assert.ok(bubble.w <= 280, "bubble capped at 280, got " + bubble.w);
      assert.equal(bubble.radius, 10, "bubble radius 10");
      const well = after.ops.find(
        (o) => o.type === "rect" && o.color === "#111827" && o.h === 40,
      );
      assert.ok(well, "input well rect present");
      assert.equal(well.radius, 10, "well radius 10");
    },
  );

  await checkAsync(
    "second send reuses the conversation and answers from memory",
    async () => {
      typeOverlay("which ones can play music");
      pressEnterOverlay();
      await flush();
      assert.ok(
        overlaySevyn._logs.filter((l) => l === "EXEC sevyn ai chat new").length === 1,
        "no second CHAT NEW, logs=" + JSON.stringify(overlaySevyn._logs),
      );
      assert.ok(
        overlaySevyn._logs.some(
          (l) => l === "EXEC sevyn ai chat chat-1 which ones can play music",
        ),
        "second turn run, logs=" + JSON.stringify(overlaySevyn._logs),
      );
      const after = lastOverlayPresent();
      const texts = overlayTexts(after.ops);
      assert.ok(
        texts.some((t) => t.includes("Just Music")),
        "memory-aware prose shown, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        !texts.some((t) => t.includes("0 allowed, 0 denied, 0 failed")),
        "no receipt when no actions ran",
      );
      assert.ok(
        overlaySevyn._logs.some(
          (l) => l === "AI-SIDEBAR chat allowed=0 denied=0 failed=0",
        ),
        "sidebar marker logged for the second turn",
      );
    },
  );

  await checkAsync("full-screen toggle grows the sidebar to the surface width", () => {
    const last = lastOverlayPresent();
    tapOverlay(pressableAtText(last.ops, "Full screen"));
    const after = lastOverlayPresent();
    const texts = overlayTexts(after.ops);
    assert.ok(texts.includes("Exit full screen"), "toggle flips");
    assert.ok(sidebarRect(after.ops, 1024), "sidebar spans the 1024px surface");
    assert.ok(!sidebarRect(after.ops, 360), "no 360px panel while full-screen");
    // Redesign §8: full-screen is a centred 680px column, not a
    // stretch — the header (the panel's own fill) is 680 wide.
    assert.ok(sidebarRect(after.ops, 680), "centred 680px column present");
  });

  await checkAsync("ESC exits full-screen back to the 360px sidebar", () => {
    // Two ESCs: the toggle tap left focus on the toggle, so the
    // first ESC only blurs it (the next present re-focuses the
    // autoFocus composer); the second reaches the composer's
    // onEscape, which exits full-screen.
    pressEscapeOverlay();
    pressEscapeOverlay();
    const after = lastOverlayPresent();
    const texts = overlayTexts(after.ops);
    assert.ok(texts.includes("Full screen"), "toggle flips back");
    assert.ok(sidebarRect(after.ops, 360), "360px panel back after ESC");
    assert.ok(!sidebarRect(after.ops, 1024), "no full-width panel after ESC");
  });

  await checkAsync("close ends the conversation and returns to button-only", async () => {
    const last = lastOverlayPresent();
    tapOverlay(pressableAtText(last.ops, "Close"));
    // Close SETs ai.overlay=closed in the overlay's process; mirror
    // it to the shell so its button comes back (statusd broadcasts
    // to both processes on the real host).
    setShellStatus("ai.overlay", "closed");
    // The CHAT END is fire-and-forget (the overlay unmounts on close),
    // so the EXEC lands on the next microtask, not the tap itself.
    await flush();
    assert.ok(
      overlaySevyn._logs.some((l) => l === "EXEC sevyn ai chat end chat-1"),
      "chat end run, logs=" + JSON.stringify(overlaySevyn._logs),
    );
    const after = lastOverlayPresent();
    const texts = overlayTexts(after.ops);
    assert.ok(
      !texts.some((t) => t.includes("Ask the AI to do something")),
      "sidebar gone",
    );
    assert.ok(aiButtonRect(lastPresent().ops), "button back after close");
  });

  // AI builder (redesign §8): with god mode on, a build that ends
  // without installing shows the failure card with "Try again" —
  // never a silent stall. The mock has no execStream, so the turn
  // completes without PROGRESS lines and the screen settles on the
  // failure state, which is exactly the path this proves.
  await checkAsync(
    "builder: a build that ends mid-build shows the failure card",
    async () => {
      click(aiButtonRect(lastPresent().ops));
      setOverlayStatus("ai.overlay", "open");
      setOverlayStatus("ai.god_mode", "on");
      await flush();
      let after = lastOverlayPresent();
      tapOverlay(pressableAtText(after.ops, "Build an app"));
      await flush();
      after = lastOverlayPresent();
      assert.ok(overlayTexts(after.ops).includes("Build an app"), "builder screen shown");
      typeOverlay("a timer app");
      after = lastOverlayPresent();
      tapOverlay(pressableAtText(after.ops, "Build it"));
      await flush();
      after = lastOverlayPresent();
      const texts = overlayTexts(after.ops);
      assert.ok(
        texts.some((t) => t.includes("The build didn't finish")),
        "failure card shown, texts=" + JSON.stringify(texts),
      );
      assert.ok(texts.includes("Try again"), "retry offered");
      setOverlayStatus("ai.god_mode", "off");
      tapOverlay(pressableAtText(after.ops, "Close"));
      setShellStatus("ai.overlay", "closed");
      await flush();
      assert.ok(aiButtonRect(lastPresent().ops), "button back after close");
    },
  );

  // Quick Ask (redesign §8, fix #1): press-and-hold the disc opens
  // the 320x160 popover above it; a tap still opens the sidebar.
  await checkAsync("quick ask: hold opens the popover, not the sidebar", async () => {
    await holdAiButton();
    const last = lastPresent();
    const pop = quickAskRect(last.ops);
    assert.ok(pop, "320x160 popover present");
    // The popover's edge ring is the dark border (#4B5563) — this
    // pins the rect as the popover, not another 320-wide panel.
    // Its anchor (right 24 / bottom 96) is placement, which the
    // mock does not resolve for absolute right/bottom (it only
    // honours left/top) — placement is proven in QEMU, like the
    // rest of the shell's absolute placement (see the note above
    // the AI checks).
    assert.equal(pop.color, "#4B5563", "popover edge ring");
    const texts = last.ops.filter((o) => o.type === "text").map((o) => o.text);
    assert.ok(texts.includes("Ask"), "Ask button shown");
    assert.ok(aiButtonRect(last.ops), "disc stays visible under the popover");
    assert.ok(
      !overlayTexts(lastOverlayPresent().ops).some((t) =>
        t.includes("Ask the AI to do something"),
      ),
      "sidebar did not open on hold",
    );
  });

  await checkAsync("quick ask: a question answers inline", async () => {
    typeShell("list the installed apps");
    pressEnterShell();
    await flush();
    assert.ok(
      Sevyn._logs.some((l) => l === "EXEC sevyn ai ask list the installed apps"),
      "one-shot ask run, logs=" + JSON.stringify(Sevyn._logs),
    );
    const texts = lastPresent()
      .ops.filter((o) => o.type === "text")
      .map((o) => o.text);
    assert.ok(
      texts.some((t) => t.includes("You have 15 apps installed")),
      "answer shown inline, texts=" + JSON.stringify(texts),
    );
    assert.ok(texts.includes("Open in Sidebar"), "handoff button shown");
    assert.ok(
      Sevyn._logs.some((l) => l.startsWith("AI-QUICKASK answered")),
      "quick ask marker logged",
    );
  });

  await checkAsync("quick ask: Open in Sidebar hands off to the sidebar", () => {
    tap(pressableAtText(lastPresent().ops, "Open in Sidebar"));
    const calls = Sevyn._setStatusCalls;
    assert.ok(
      calls.some(([k, v]) => k === "ai.overlay" && v === "open"),
      "handoff SETs ai.overlay open",
    );
    assert.ok(!quickAskRect(lastPresent().ops), "popover closed on handoff");
    // The overlay is a second process: mirror the key the way
    // statusd would, and the sidebar paints there.
    setOverlayStatus("ai.overlay", "open");
    const after = lastOverlayPresent();
    assert.ok(
      overlayTexts(after.ops).some((t) => t.includes("Ask the AI to do something")),
      "sidebar open after handoff",
    );
    // Back to button-only for the next checks.
    tapOverlay(pressableAtText(after.ops, "Close"));
    setShellStatus("ai.overlay", "closed");
  });

  await checkAsync("quick ask: ESC closes the popover", async () => {
    await holdAiButton();
    assert.ok(quickAskRect(lastPresent().ops), "popover open before ESC");
    pressEscapeShell();
    assert.ok(!quickAskRect(lastPresent().ops), "popover closed on ESC");
  });

  await checkAsync("quick ask: tap-outside closes the popover", async () => {
    await holdAiButton();
    const underlay = quickAskUnderlayRect(lastPresent().ops);
    assert.ok(underlay, "underlay rect present");
    tap(underlay);
    assert.ok(!quickAskRect(lastPresent().ops), "popover closed on tap-outside");
  });

  // Control Center (polish surface (i)): the panel hangs off the
  // control icon at the bar's right end. Baseline: the status-push
  // test left the volume at 10 — reset it to the mock default (43)
  // so the % label has a known value.
  await checkAsync("control center: icon opens the panel with all rows", async () => {
    Sevyn._status.volume = "43";
    Sevyn._handlers.status({ key: "volume", value: "43" });
    openControlCenter();
    // The Wi-Fi tile reads `sevyn net wifi status` on open (async).
    await flush();
    const after = lastPresent();
    const texts = controlPanelTexts(after.ops);
    for (const t of [
      "Control Center",
      "Light",
      "Dark",
      "Volume",
      "Wi-Fi",
      "Brightness",
      "Bluetooth",
      "Focus",
      "Airplane",
      "Accent",
      "Lock",
      "Settings",
      "Power…",
      // The Wi-Fi tile shows the associated SSID (mock status).
      "Jamaica",
    ]) {
      assert.ok(
        texts.includes(t),
        "panel shows " + t + ", texts=" + JSON.stringify(texts),
      );
    }
    assert.ok(
      texts.filter((t) => t === "SOON").length === 0,
      "no SOON tags (brightness and Bluetooth are both live), texts=" +
        JSON.stringify(texts),
    );
    assert.ok(
      texts.includes("Off"),
      "Bluetooth toggle shows Off (no adapter announced), texts=" + JSON.stringify(texts),
    );
    assert.ok(
      texts.includes("—"),
      "brightness reads — with no backlight status, texts=" + JSON.stringify(texts),
    );
    assert.ok(
      texts.some((t) => t === "43%"),
      "volume % shows status volume",
    );
    // P2: the volume fill is the resolved accent hex for the mode
    // (violet dark here) — never the accent name ("violet"), which
    // the host painter cannot parse. The 4px height pins the
    // track fill rather than the 56px AI button (same fill).
    assert.ok(
      after.ops.some((o) => o.type === "rect" && o.color === "#8B8BFF" && o.h === 4),
      "volume fill is the resolved accent fill",
    );
  });

  await checkAsync(
    "control center: mode switch flips the bar to light and back",
    async () => {
      // Light.
      tap(segmentRect(lastPresent().ops, "Light"));
      await flush();
      let after = lastPresent();
      assert.ok(
        after.ops.some(
          (o) =>
            o.type === "backdropBlur" &&
            o.color === "#ffffff85" &&
            o.y === 1 &&
            o.h === 28,
        ),
        "bar flips to light glass",
      );
      // Vector glyphs take the mode's primary text colour: dark
      // glyphs on the light bar (the old symbols-dark rule).
      for (const name of ["wifi", "options-outline"]) {
        const op = glyphOp(after.ops, "ionicons", name);
        assert.ok(op, "tray " + name + " glyph in light mode");
        assert.equal(op.color, "#14141A", "tray " + name + " goes dark");
      }
      // Dark (restore).
      tap(segmentRect(after.ops, "Dark"));
      await flush();
      after = lastPresent();
      assert.ok(
        after.ops.some(
          (o) =>
            o.type === "backdropBlur" &&
            o.color === "#ffffff12" &&
            o.y === 1 &&
            o.h === 28,
        ),
        "bar flips back to dark glass",
      );
      const wifiOp = glyphOp(after.ops, "ionicons", "wifi");
      assert.ok(wifiOp, "tray wifi glyph back in dark mode");
      assert.notEqual(wifiOp.color, "#14141A", "tray wifi back to light");
    },
  );

  await checkAsync("control center: volume drag writes audiod + statusd", async () => {
    const ops = lastPresent().ops;
    const { track, rowY } = volumeTrack(ops);
    const before = volumeSets.length;
    const osdBefore = Sevyn._setStatusCalls.filter(([k]) => k === "volume.osd").length;
    pressAt(track, 860, rowY); // value 50
    moveTo(900, rowY); // value 76
    release(track, 900, rowY);
    await flush();
    assert.ok(
      volumeSets.length === before + 1 && volumeSets[before] === "76",
      "sevyn volume set 76 run, sets=" + JSON.stringify(volumeSets),
    );
    assert.ok(
      Sevyn._audio.calls.some((c) => c === "MIXERVOLUME 76"),
      "audiod MIXERVOLUME 76, calls=" + JSON.stringify(Sevyn._audio.calls),
    );
    const after = lastPresent();
    const texts = after.ops.filter((o) => o.type === "text").map((o) => o.text);
    assert.ok(
      texts.some((t) => t === "Vol 76"),
      "tray shows Vol 76",
    );
    assert.ok(
      texts.some((t) => t === "76%"),
      "panel shows 76%",
    );
    // Gap unit 30: a slider drag never triggers the OSD — the
    // slider already shows the value.
    assert.equal(
      Sevyn._setStatusCalls.filter(([k]) => k === "volume.osd").length,
      osdBefore,
      "no volume.osd from a Control Center drag",
    );
  });

  await checkAsync("control center: volume tap sets the value", async () => {
    const ops = lastPresent().ops;
    const { track, rowY } = volumeTrack(ops);
    const before = volumeSets.length;
    pressAt(track, 822, rowY); // value 25
    release(track, 822, rowY);
    await flush();
    assert.ok(
      volumeSets.length === before + 1 && volumeSets[before] === "25",
      "sevyn volume set 25 run, sets=" + JSON.stringify(volumeSets),
    );
    assert.ok(
      Sevyn._audio.calls.some((c) => c === "MIXERVOLUME 25"),
      "audiod MIXERVOLUME 25, calls=" + JSON.stringify(Sevyn._audio.calls),
    );
  });

  await checkAsync("control center: brightness drag writes statusd", async () => {
    // A backlight appears (statusd probed one): the row goes live.
    Sevyn._status.brightness = "60";
    Sevyn._handlers.status({ key: "brightness", value: "60" });
    await flush();
    let texts = lastPresent()
      .ops.filter((o) => o.type === "text")
      .map((o) => o.text);
    assert.ok(texts.includes("60%"), "panel shows 60%, texts=" + JSON.stringify(texts));
    const ops = lastPresent().ops;
    const panel = findControlPanel(ops);
    const tracks = ops.filter(
      (o) =>
        o.type === "rect" &&
        o.nodeId != null &&
        o.nodeId >= 0 &&
        o.h === 56 &&
        o.w > 100 &&
        o.w > 100 &&
        o.x >= panel.x &&
        o.x < panel.x + panel.w &&
        o.y >= panel.y &&
        o.y < panel.y + panel.h,
    );
    assert.ok(tracks.length >= 2, "volume + brightness tracks present");
    // Mockup order: Brightness slider above Volume.
    const brightTrack = tracks[0];
    const rowY = brightTrack.y + brightTrack.h / 2;
    const before = brightnessSets.length;
    pressAt(brightTrack, 860, rowY); // value 50
    moveTo(900, rowY); // value 76
    release(brightTrack, 900, rowY);
    await flush();
    assert.ok(
      brightnessSets.length === before + 1 && brightnessSets[before] === "76",
      "sevyn brightness set 76 run, sets=" + JSON.stringify(brightnessSets),
    );
    texts = lastPresent()
      .ops.filter((o) => o.type === "text")
      .map((o) => o.text);
    assert.ok(texts.includes("76%"), "panel shows 76%");
    // Back to no-backlight for the dimmed-row check below.
    Sevyn._status.brightness = "unknown";
    Sevyn._handlers.status({ key: "brightness", value: "unknown" });
    await flush();
  });

  await checkAsync(
    "control center: Focus toggle writes notifications.focus",
    async () => {
      const ops = lastPresent().ops;
      const panel = findControlPanel(ops);
      const focusText = ops.find((o) => o.type === "text" && o.text === "Focus");
      assert.ok(focusText, "Focus label present");
      const focusY = focusText.y + focusText.h / 2;
      // Slice 2: Focus is a 2x2 tile — the tile itself is the
      // toggle; the smallest hit rect at its label is the tile.
      const toggle = smallestRectAt(ops, focusText.x + focusText.w / 2, focusY);
      assert.ok(toggle, "Focus toggle pressable present");
      const before = Sevyn._setStatusCalls.length;
      click(toggle);
      await flush();
      assert.ok(
        Sevyn._setStatusCalls
          .slice(before)
          .some(([k, v]) => k === "notifications.focus" && v === "on"),
        "Focus on written, calls=" + JSON.stringify(Sevyn._setStatusCalls.slice(before)),
      );
      let texts = controlPanelTexts(lastPresent().ops);
      assert.ok(
        texts.includes("On — toasts held"),
        "panel shows Focus On, texts=" + JSON.stringify(texts),
      );
      // Toggle back off so later checks see the default state. The
      // panel re-rendered, so re-find the toggle on the Focus row.
      const ops2 = lastPresent().ops;
      const focusText2 = ops2.find((o) => o.type === "text" && o.text === "Focus");
      const focusY2 = focusText2.y + focusText2.h / 2;
      click(smallestRectAt(ops2, focusText2.x + focusText2.w / 2, focusY2));
      await flush();
      texts = controlPanelTexts(lastPresent().ops);
      assert.ok(!texts.includes("On — toasts held"), "panel shows Focus Off again");
      assert.equal(Sevyn._status["notifications.focus"], "off");
    },
  );

  // Slice 2 tiles/footer: Wi-Fi tile runs the real radio verb,
  // Airplane composes both radios + persists prior state in
  // statusd keys, the accent picker writes the setting, and
  // Power asks inline before anything powers off.
  await checkAsync(
    "control center: wifi/airplane tiles, accent picker, power confirm",
    async () => {
      const tileAt = (label) => {
        const ops = lastPresent().ops;
        const panel = findControlPanel(ops);
        const t = ops.find(
          (o) =>
            o.type === "text" && o.text === label && o.x >= panel.x && o.y >= panel.y,
        );
        assert.ok(t, label + " tile label present");
        return smallestRectAt(ops, t.x + t.w / 2, t.y + t.h / 2);
      };
      // Wi-Fi tile: radio on (SSID Jamaica) -> off -> on.
      let before = wifiConnects.length;
      click(tileAt("Wi-Fi"));
      await flush();
      assert.ok(
        wifiConnects.slice(before).includes("sevyn net wifi off"),
        "wifi off verb ran, calls=" + JSON.stringify(wifiConnects.slice(before)),
      );
      click(tileAt("Wi-Fi"));
      await flush();
      assert.ok(
        wifiConnects.slice(before).includes("sevyn net wifi on"),
        "wifi on verb ran, calls=" + JSON.stringify(wifiConnects.slice(before)),
      );
      // Airplane on: wifi was on, bluetooth off — only wifi is
      // commanded off, prior state persisted, airplane=on.
      before = wifiConnects.length;
      const statusBefore = Sevyn._setStatusCalls.length;
      click(tileAt("Airplane"));
      await flush();
      assert.ok(
        wifiConnects.slice(before).includes("sevyn net wifi off"),
        "airplane silences wifi, calls=" + JSON.stringify(wifiConnects.slice(before)),
      );
      const writes = Sevyn._setStatusCalls.slice(statusBefore);
      assert.ok(
        writes.some(([k, v]) => k === "airplane" && v === "on"),
        "airplane=on persisted, writes=" + JSON.stringify(writes),
      );
      assert.ok(
        writes.some(([k, v]) => k === "airplane.wifi" && v === "on"),
        "prior wifi state saved, writes=" + JSON.stringify(writes),
      );
      // Airplane off: wifi restored on.
      before = wifiConnects.length;
      click(tileAt("Airplane"));
      await flush();
      assert.ok(
        wifiConnects.slice(before).includes("sevyn net wifi on"),
        "airplane off restores wifi, calls=" + JSON.stringify(wifiConnects.slice(before)),
      );
      assert.equal(Sevyn._status.airplane, "off");
      // Accent picker: tap the coral swatch (second 28px disc in
      // the panel below the Accent label) — the setting writes.
      const ops = lastPresent().ops;
      const panel = findControlPanel(ops);
      const accentText = ops.find((o) => o.type === "text" && o.text === "Accent");
      assert.ok(accentText, "Accent label present");
      const swatches = ops.filter(
        (o) =>
          o.type === "rect" &&
          o.nodeId != null &&
          o.nodeId >= 0 &&
          o.w === 28 &&
          o.h === 28 &&
          o.x >= panel.x &&
          o.x < panel.x + panel.w &&
          o.y > accentText.y,
      );
      assert.ok(swatches.length >= 6, "six accent swatches, got " + swatches.length);
      click(swatches[1]);
      await flush();
      assert.equal(accentSetting, "coral", "accent setting written");
      // Restore violet for later checks.
      const ops2 = lastPresent().ops;
      const accentText2 = ops2.find((o) => o.type === "text" && o.text === "Accent");
      const swatches2 = ops2.filter(
        (o) =>
          o.type === "rect" &&
          o.nodeId != null &&
          o.nodeId >= 0 &&
          o.w === 28 &&
          o.h === 28 &&
          o.x >= panel.x &&
          o.x < panel.x + panel.w &&
          o.y > accentText2.y,
      );
      click(swatches2[0]);
      await flush();
      assert.equal(accentSetting, "violet");
      // Power… asks inline; Cancel keeps the panel + machine on.
      click(tileAt("Power…"));
      await flush();
      let texts = controlPanelTexts(lastPresent().ops);
      assert.ok(texts.includes("Shut down?"), "power confirm shows");
      click(tileAt("Cancel"));
      await flush();
      texts = controlPanelTexts(lastPresent().ops);
      assert.ok(!texts.includes("Shut down?"), "cancel dismisses confirm");
      assert.ok(findControlPanel(lastPresent().ops), "panel still open");
    },
  );

  await checkAsync(
    "control center: dimmed rows write nothing, dismiss works three ways",
    async () => {
      const ops = lastPresent().ops;
      // Tapping the dimmed brightness row (no backlight status —
      // gap unit 26's honest unknown state) writes nothing and
      // keeps the panel open (the inner container swallows the tap).
      const brightText = ops.find((o) => o.type === "text" && o.text === "Brightness");
      assert.ok(brightText, "Brightness label present");
      const brightY = brightText.y + brightText.h / 2;
      const panel = findControlPanel(ops);
      const before = volumeSets.length;
      const audioBefore = Sevyn._audio.calls.length;
      pressAt(smallestRectAt(ops, panel.x + 150, brightY), panel.x + 150, brightY);
      release(
        smallestRectAt(lastPresent().ops, panel.x + 150, brightY),
        panel.x + 150,
        brightY,
      );
      await flush();
      assert.ok(volumeSets.length === before, "no volume write from brightness tap");
      assert.ok(
        brightnessSets.length === 1,
        "no brightness write from the unknown-state tap, sets=" +
          JSON.stringify(brightnessSets),
      );
      assert.ok(
        Sevyn._audio.calls.length === audioBefore,
        "no audiod call from brightness tap",
      );
      assert.ok(findControlPanel(lastPresent().ops), "panel stays open");
      // Dismiss via backdrop: (100, 400) is empty desktop, clear of
      // the icons and the dock band.
      click(smallestRectAt(lastPresent().ops, 100, 400));
      assert.equal(
        findControlPanel(lastPresent().ops),
        undefined,
        "panel dismissed by backdrop",
      );
      // Dismiss via Esc.
      openControlCenter();
      Sevyn._handlers.key({ key: 1, pressed: true }); // Esc
      assert.equal(
        findControlPanel(lastPresent().ops),
        undefined,
        "panel dismissed by Esc",
      );
      // Dismiss via the icon again (it toggles).
      openControlCenter();
      click(trayControlRect(lastPresent().ops));
      assert.equal(
        findControlPanel(lastPresent().ops),
        undefined,
        "panel dismissed by icon toggle",
      );
    },
  );

  // WiFi dropdown (wifi-menu.ts): the tray icon opens a Genesis
  // inline menu from a live scan — toggle, Known/Other Networks
  // with signal + Secured marks, the current connection checked,
  // Wi-Fi Settings. Picks connect (a known network with no
  // password argument), open the password dialog (an unsaved
  // secured network), launch Settings, or toggle the radio.
  await checkAsync("wifi dropdown: tray icon opens the menu with the scan", async () => {
    const call = await openWifiDropdown();
    // Right-aligned under the tray icon: the 1024px mock surface
    // minus the 16px padX minus the 280px menu width; below the
    // 32px top bar.
    assert.equal(call.x, 1024 - 16 - 280, "menu x");
    assert.equal(call.y, 32, "menu y");
    const byId = {};
    for (const it of call.items) byId[it.id] = it;
    assert.equal(byId["wifi-toggle"].label, "Wi-Fi", "toggle row");
    assert.equal(byId["wifi-toggle"].checked, true, "toggle checked (on)");
    assert.equal(
      byId["wifi-disconnect"].label,
      "Disconnect from Jamaica",
      "disconnect row",
    );
    assert.equal(byId["wifi-section-known"].label, "Known Networks", "known section");
    assert.equal(byId["wifi-section-known"].disabled, true, "header disabled");
    assert.equal(byId["wifi-net:Jamaica"].label, "Jamaica", "Jamaica row");
    assert.equal(byId["wifi-net:Jamaica"].checked, true, "current connection checked");
    assert.equal(
      byId["wifi-net:Jamaica"].shortcut,
      "-45 dBm · Secured",
      "Jamaica signal + Secured",
    );
    assert.equal(byId["wifi-section-other"].label, "Other Networks", "other section");
    assert.equal(
      byId["wifi-net:Jamaica_5GEXT"].shortcut,
      "-52 dBm · Secured",
      "5GEXT signal + Secured",
    );
    assert.equal(
      byId["wifi-net:xfinitywifi"].shortcut,
      "-60 dBm",
      "open network has no Secured mark",
    );
    assert.equal(byId["wifi-settings"].label, "Wi-Fi Settings…", "settings row");
    // Dismiss (click-away) so the next check starts clean.
    fireMenuDismiss();
    await flush();
  });

  await checkAsync(
    "wifi dropdown: picking a known network connects without a password",
    async () => {
      await openWifiDropdown();
      const before = wifiConnects.length;
      fireMenuPick("wifi-net:Jamaica");
      await flush();
      assert.deepEqual(
        wifiConnects.slice(before),
        ['sevyn net wifi connect "Jamaica"'],
        "known network connects on stored credentials",
      );
    },
  );

  await checkAsync(
    "wifi dropdown: a known network whose stored password fails opens the password dialog",
    async () => {
      await openWifiDropdown();
      const preTexts = lastPresent()
        .ops.filter((o) => o.type === "text")
        .map((o) => o.text);
      wifiConnectFailNext = true;
      fireMenuPick("wifi-net:Jamaica");
      await flush();
      const after = lastPresent();
      const texts = after.ops.filter((o) => o.type === "text").map((o) => o.text);
      assert.ok(
        texts.some((t) => t.includes("Join Jamaica")),
        "password dialog opens after a failed stored connect, texts=" +
          JSON.stringify(texts),
      );
      assert.ok(
        texts.some((t) => t.includes("association timed out")),
        "the failure message is shown in the dialog",
      );
      // Dismiss the dialog so the next check starts clean.
      click(pressableAtText(after.ops, "Cancel"));
      await flush();
    },
  );

  await checkAsync(
    "wifi dropdown: picking an unsaved secured network opens the password dialog",
    async () => {
      await openWifiDropdown();
      fireMenuPick("wifi-net:Jamaica_5GEXT");
      await flush();
      const after = lastPresent();
      const texts = after.ops.filter((o) => o.type === "text").map((o) => o.text);
      assert.ok(
        texts.some((t) => t.includes("Join Jamaica_5GEXT")),
        "password dialog opens, texts=" + JSON.stringify(texts),
      );
      assert.ok(
        texts.some((t) => t.includes("Password")),
        "password field present",
      );
      // The Connect button is disabled until a password is typed —
      // tapping it now must not run a connect.
      const before = wifiConnects.length;
      const connectBtn = pressableAtText(after.ops, "Connect");
      click(connectBtn);
      await flush();
      assert.equal(wifiConnects.length, before, "no connect with an empty password");
      // Type the password (letters only — the KEY_FOR map) and
      // connect; the dialog closes on success. The input is
      // autoFocus, but the disabled-Connect tap above moved focus
      // off it, so tap the field first to focus it.
      const passwordField = pressableAtText(lastPresent().ops, "Password");
      click(passwordField);
      await flush();
      type("passcode");
      await flush();
      click(pressableAtText(lastPresent().ops, "Connect"));
      await flush();
      assert.deepEqual(
        wifiConnects.slice(before),
        ['sevyn net wifi connect "Jamaica_5GEXT" "passcode"'],
        "dialog connects with the typed password",
      );
      assert.ok(
        !lastPresent()
          .ops.filter((o) => o.type === "text")
          .map((o) => o.text)
          .some((t) => t.includes("Join Jamaica_5GEXT")),
        "dialog closes after a successful connect",
      );
    },
  );

  await checkAsync(
    "wifi dropdown: picking Settings launches Settings, the toggle turns wifi off",
    async () => {
      await openWifiDropdown();
      fireMenuPick("wifi-settings");
      await flush();
      assert.ok(
        Sevyn._logs.some((l) => l === "LAUNCH settings"),
        "Settings launched",
      );
      Sevyn._handlers.appEvent("EVENT STOPPED settings signal 15");
      await openWifiDropdown();
      const before = wifiConnects.length;
      fireMenuPick("wifi-toggle");
      await flush();
      assert.deepEqual(
        wifiConnects.slice(before),
        ["sevyn net wifi off"],
        "toggle turns the radio off",
      );
    },
  );

  // Launcher (P3): tray search icon opens the Spotlight, typing
  // filters to the matching app, Enter launches it, Esc / the
  // backdrop / Cmd+Space close it, the grid toggle shows every
  // mock app and a tile tap launches, action rows dispatch through
  // the system-menu switch, and the async file walk finds a file.
  await checkAsync(
    "launcher: tray search icon opens the Spotlight with the hint",
    async () => {
      // Earlier checks leave Music running (LAUNCHED, never
      // stopped): stop it and move lastEvent off it, so the launch
      // checks below see a fresh LAUNCH + "Starting …" instead of
      // a focus of the running app (the same move-lastEvent-off
      // pattern the desktop-icon checks use).
      Sevyn._handlers.appEvent("EVENT STOPPED music signal 15");
      Sevyn._handlers.appEvent("EVENT STOPPED terminal signal 15");
      await flush();
      const ops = lastPresent().ops;
      assert.ok(
        ops.some((o) => o.type === "image" && o.asset.endsWith("search.png")),
        "search icon in tray",
      );
      openLauncherViaTray();
      const texts = launcherTexts(lastPresent().ops);
      assert.ok(
        texts.includes("Type to search apps, files, settings, and actions"),
        "empty-query hint present",
      );
      pressEsc();
      assert.ok(!launcherOpen(lastPresent().ops), "Esc closes the launcher");
    },
  );

  await checkAsync(
    "launcher: typing filters to the matching app; Enter launches it",
    async () => {
      openLauncherViaTray();
      type("music");
      const texts = launcherTexts(lastPresent().ops);
      assert.ok(texts.includes("Music"), "Music result present");
      assert.ok(texts.includes("Apps"), "Apps group header present");
      assert.ok(!texts.includes("Terminal"), "non-matching app filtered out");
      assert.ok(!texts.includes("Settings"), "non-matching app filtered out");
      const before = Sevyn._logs.length;
      pressEnter();
      assert.ok(
        Sevyn._logs.slice(before).includes("LAUNCH music"),
        "Enter launches the highlighted app, logs=" +
          JSON.stringify(Sevyn._logs.slice(before)),
      );
      assert.ok(
        launcherTexts(lastPresent().ops).includes("Starting Music…"),
        "Starting… shows after the launch",
      );
      assert.ok(!launcherOpen(lastPresent().ops), "launcher closes on activation");
      await stopApp("music");
    },
  );

  await checkAsync(
    "launcher: Down moves the highlight; Esc and the backdrop dismiss",
    async () => {
      openLauncherViaTray();
      // "s" matches several apps (Files, Browser, Settings, … in
      // dock order — the reorder checks above may have moved them,
      // so the check proves movement, not a fixed second app):
      // Down once must move the accent highlight one row down
      // (44px) and Enter must launch a DIFFERENT app than the top
      // result, not the top result itself.
      type("s");
      const hlY = () =>
        lastPresent()
          .ops.filter((o) => o.type === "rect" && o.color === "#8B8BFF" && o.w === 574)
          .map((r) => r.y);
      const topBefore = hlY();
      assert.equal(topBefore.length, 1, "one highlighted row");
      const topRow = lastPresent().ops.find(
        (o) =>
          o.type === "text" &&
          o.y >= topBefore[0] &&
          o.y < topBefore[0] + 44 &&
          o.text.length > 1 &&
          o.text !== "App",
      );
      assert.ok(topRow, "top result row present");
      const topTitle = topRow.text;
      pressDown();
      const moved = hlY();
      assert.equal(moved.length, 1, "one highlighted row after Down");
      assert.equal(
        moved[0],
        topBefore[0] + 44,
        "highlight moves one row down, y=" + JSON.stringify(moved),
      );
      const before = Sevyn._logs.length;
      pressEnter();
      const launched = Sevyn._logs.slice(before).find((l) => l.startsWith("LAUNCH "));
      assert.ok(launched, "Down + Enter launches an app");
      assert.ok(
        launched !== "LAUNCH " + topTitle.toLowerCase(),
        "launched app is not the top result (" + topTitle + "), got " + launched,
      );
      const launchedId = launched.slice("LAUNCH ".length);
      await stopApp(launchedId);
      // Dismiss via Esc.
      openLauncherViaTray();
      pressEsc();
      assert.ok(!launcherOpen(lastPresent().ops), "Esc closes the launcher");
      // Dismiss via the backdrop: (100, 400) is empty desktop,
      // clear of the panel (x 212..812) and the dock band.
      openLauncherViaTray();
      click(smallestRectAt(lastPresent().ops, 100, 400));
      assert.ok(!launcherOpen(lastPresent().ops), "backdrop click closes the launcher");
    },
  );

  await checkAsync("launcher: Cmd+Space toggles the Spotlight", async () => {
    assert.ok(!launcherOpen(lastPresent().ops), "launcher starts closed");
    pressCmdSpace();
    assert.ok(launcherOpen(lastPresent().ops), "Cmd+Space opens the launcher");
    pressCmdSpace();
    assert.ok(!launcherOpen(lastPresent().ops), "Cmd+Space closes the launcher");
  });

  // Bridge event (C10 follow-up, Genesis #64): the compositor
  // swallows Cmd+Space wherever focus is and sends
  // `launcher-requested` — the shell-registered handler toggles
  // the launcher the same way the shell-focused chord does.
  await checkAsync("launcher: launcher-requested toggles the Spotlight", async () => {
    assert.ok(!launcherOpen(lastPresent().ops), "launcher starts closed");
    const opensBefore = Sevyn._logs.filter((l) => l.startsWith("LAUNCHER open")).length;
    const closesBefore = Sevyn._logs.filter((l) => l === "LAUNCHER close").length;
    fireLauncherRequested();
    await flush();
    assert.ok(launcherOpen(lastPresent().ops), "launcher-requested opens the launcher");
    assert.strictEqual(
      Sevyn._logs.filter((l) => l.startsWith("LAUNCHER open")).length,
      opensBefore + 1,
      "open transition logged once (genesis-check §1f4 observable)",
    );
    fireLauncherRequested();
    await flush();
    assert.ok(!launcherOpen(lastPresent().ops), "launcher-requested closes the launcher");
    assert.strictEqual(
      Sevyn._logs.filter((l) => l === "LAUNCHER close").length,
      closesBefore + 1,
      "close transition logged once",
    );
  });

  // Lock chord (gap unit 19): the shell has no lock screen yet
  // (unit 33), so the handler only logs — the test proves the
  // lock-requested event reaches the shell's handler and nothing
  // else happens (no launcher opens, no state changes).
  await checkAsync("lock: lock-requested reaches the shell and engages", async () => {
    assert.ok(!launcherOpen(lastPresent().ops), "launcher starts closed");
    const lockBefore = lockExecs.length;
    fireLockRequested();
    await flush();
    assert.equal(lockExecs.length, lockBefore + 1, "lock-requested runs sevyn lock once");
    assert.ok(
      Sevyn._logs.some((l) => l === "LOCK requested"),
      "lock-requested logs the request, logs=" + JSON.stringify(Sevyn._logs.slice(-5)),
    );
    assert.ok(!launcherOpen(lastPresent().ops), "lock-requested opens nothing");
  });

  // Screenshot key (gap unit 24): Print reaches the shell, which
  // runs unit 23's `sevyn screenshot` and logs the saved path.
  await checkAsync(
    "screenshot: screenshot-requested runs sevyn screenshot and logs the path",
    async () => {
      fireScreenshotRequested();
      await flush();
      assert.ok(
        Sevyn._logs.some(
          (l) =>
            l === "SCREENSHOT saved /data/photos/Screenshot 2026-12-12 at 6.09.06.png",
        ),
        "screenshot saved logged, logs=" + JSON.stringify(Sevyn._logs.slice(-5)),
      );
    },
  );

  // Volume keys (gap unit 25): +-5 steps clamped, mute stores and
  // restores, raise while muted unmutes to previous+step, lower
  // while muted stays muted. The mock status starts at volume 43;
  // each commit runs `sevyn volume set` (recorded in volumeSets,
  // status broadcast simulated) and MIXERVOLUME via SevynAudio.
  await checkAsync(
    "volume keys: up/down step, mute store/restore, raise-while-muted",
    async () => {
      const setsBefore = volumeSets.length;
      Sevyn._status.volume = "43";
      Sevyn._handlers.status({ key: "volume", value: "43" });
      fireVolumeKey("up");
      await flush();
      assert.strictEqual(Sevyn._status.volume, "48", "up steps +5");
      fireVolumeKey("down");
      fireVolumeKey("down");
      await flush();
      assert.strictEqual(Sevyn._status.volume, "38", "down steps -5 each");
      fireVolumeKey("mute");
      await flush();
      assert.strictEqual(Sevyn._status.volume, "0", "mute sets 0");
      assert.strictEqual(volumeMutedFromSetting, "38", "mute stores the previous level");
      fireVolumeKey("down");
      await flush();
      assert.strictEqual(Sevyn._status.volume, "0", "lower while muted stays muted");
      fireVolumeKey("mute");
      await flush();
      assert.strictEqual(Sevyn._status.volume, "38", "unmute restores the stored level");
      fireVolumeKey("mute");
      await flush();
      fireVolumeKey("up");
      await flush();
      assert.strictEqual(
        Sevyn._status.volume,
        "43",
        "raise while muted unmutes to previous+step",
      );
      assert.ok(
        Sevyn._logs.some((l) => l === "VOLUME key=up value=43"),
        "volume key logged, logs=" + JSON.stringify(Sevyn._logs.slice(-5)),
      );
      assert.ok(volumeSets.length > setsBefore, "volume commits ran");
      assert.ok(
        Sevyn._audio.calls.includes("MIXERVOLUME 43"),
        "hardware Master committed, calls=" +
          JSON.stringify(Sevyn._audio.calls.slice(-5)),
      );
    },
  );

  // Volume/brightness OSD (gap unit 30): the volume-key handler
  // SETs volume.osd; the overlay renders the pill from the key
  // and hides it after ~1.5 s. Brightness rides the same pill.
  await checkAsync("osd: volume.osd shows the pill, hides after timeout", async () => {
    assert.ok(
      Sevyn._setStatusCalls.some(([k, v]) => k === "volume.osd" && v.startsWith("43:")),
      "volume key SET volume.osd, calls=" +
        JSON.stringify(Sevyn._setStatusCalls.slice(-5)),
    );
    setOverlayStatus("volume.osd", "65:1");
    await flush();
    let texts = overlayTexts(lastOverlayPresent().ops);
    assert.ok(
      texts.includes("Volume") && texts.includes("65%"),
      "volume OSD pill shows, texts=" + JSON.stringify(texts),
    );
    setOverlayStatus("brightness.osd", "40:1");
    await flush();
    texts = overlayTexts(lastOverlayPresent().ops);
    assert.ok(
      texts.includes("Brightness") && texts.includes("40%"),
      "brightness OSD pill shows, texts=" + JSON.stringify(texts),
    );
    setOverlayStatus("volume.osd", "0:2");
    await flush();
    texts = overlayTexts(lastOverlayPresent().ops);
    assert.ok(texts.includes("Muted"), "mute OSD reads Muted");
    await new Promise((r) => setTimeout(r, 1700));
    await flush();
    texts = overlayTexts(lastOverlayPresent().ops);
    assert.ok(
      !texts.includes("Muted") && !texts.includes("Volume"),
      "OSD hides after the timeout, texts=" + JSON.stringify(texts),
    );
  });
  // Brightness keys (gap unit 27): +-5 steps clamped at the 5%
  // floor, committed via `sevyn brightness set`, OSD triggered;
  // unknown backlight writes nothing.
  await checkAsync(
    "brightness keys: up/down step, floor clamp, unknown no-op",
    async () => {
      Sevyn._status.brightness = "60";
      Sevyn._handlers.status({ key: "brightness", value: "60" });
      const before = brightnessSets.length;
      fireBrightnessKey("up");
      await flush();
      assert.strictEqual(Sevyn._status.brightness, "65", "up steps +5");
      fireBrightnessKey("down");
      fireBrightnessKey("down");
      await flush();
      assert.strictEqual(Sevyn._status.brightness, "55", "down steps -5 each");
      Sevyn._status.brightness = "8";
      Sevyn._handlers.status({ key: "brightness", value: "8" });
      // Let the rapid-repeat guard expire so the snapshot wins.
      await new Promise((r) => setTimeout(r, 1100));
      fireBrightnessKey("down");
      await flush();
      assert.strictEqual(Sevyn._status.brightness, "5", "down clamps at the floor");
      assert.ok(
        Sevyn._logs.some((l) => l === "BRIGHTNESS key=down value=5"),
        "brightness key logged, logs=" + JSON.stringify(Sevyn._logs.slice(-5)),
      );
      assert.ok(
        Sevyn._setStatusCalls.some(
          ([k, v]) => k === "brightness.osd" && v.startsWith("5:"),
        ),
        "brightness.osd triggered",
      );
      Sevyn._status.brightness = "unknown";
      Sevyn._handlers.status({ key: "brightness", value: "unknown" });
      const setsBeforeUnknown = brightnessSets.length;
      fireBrightnessKey("up");
      await flush();
      assert.strictEqual(
        brightnessSets.length,
        setsBeforeUnknown,
        "unknown backlight writes nothing",
      );
      assert.ok(brightnessSets.length > before, "brightness commits ran");
    },
  );

  // Rapid double-press (gap unit 21): two launcher-requested
  // events delivered before a re-render must toggle twice. The
  // toggle reads launcherRef, which open/close sync
  // synchronously — without that, both events read "closed" and
  // both open, so a fast double Cmd+Space would leave the
  // launcher open instead of toggling it shut.
  await checkAsync(
    "launcher: rapid double launcher-requested toggles twice",
    async () => {
      assert.ok(!launcherOpen(lastPresent().ops), "launcher starts closed");
      fireLauncherRequested();
      fireLauncherRequested();
      await flush();
      assert.ok(
        !launcherOpen(lastPresent().ops),
        "double-fire without a flush in between ends closed",
      );
    },
  );

  await checkAsync(
    "launcher: grid toggle shows all mock apps; tapping a tile launches it",
    async () => {
      openLauncherViaTray();
      click(pressableAtText(lastPresent().ops, "Grid"));
      const texts = launcherTexts(lastPresent().ops);
      for (const name of [
        "Files",
        "Terminal",
        "Browser",
        "Settings",
        "Music",
        "Photos",
        "Calendar",
        "Notes",
        "Calculator",
        "Camera",
        "Messages",
        "Calls",
        "Store",
      ]) {
        assert.ok(texts.includes(name), "grid shows " + name);
      }
      // Typing filters the grid by app name — the toggle tap moved
      // keyboard focus off the field, so tap it first to refocus.
      focusLauncherSearch();
      type("music");
      const filtered = launcherTexts(lastPresent().ops);
      assert.ok(filtered.includes("Music"), "grid keeps the match");
      assert.ok(!filtered.includes("Terminal"), "grid filters out the rest");
      const before = Sevyn._logs.length;
      click(pressableAtText(lastPresent().ops, "Music"));
      assert.ok(
        Sevyn._logs.slice(before).includes("LAUNCH music"),
        "grid tile tap launches, logs=" + JSON.stringify(Sevyn._logs.slice(before)),
      );
      assert.ok(!launcherOpen(lastPresent().ops), "launcher closes on tile tap");
      await stopApp("music");
    },
  );

  // Slice 2: the grid is keyboard-drivable — live search filters,
  // Enter launches the highlighted (first matching) tile, and a
  // no-match query says so instead of showing a blank grid.
  await checkAsync(
    "launcher: grid Enter launches match; no-match shows empty state",
    async () => {
      openLauncherViaTray();
      click(pressableAtText(lastPresent().ops, "Grid"));
      focusLauncherSearch();
      type("zzzz");
      let texts = launcherTexts(lastPresent().ops);
      assert.ok(
        texts.some((t) => t.includes("No apps match")),
        "grid empty state, texts=" + JSON.stringify(texts),
      );
      pressEsc();
      openLauncherViaTray();
      click(pressableAtText(lastPresent().ops, "Grid"));
      focusLauncherSearch();
      type("music");
      const before = Sevyn._logs.length;
      pressEnter();
      assert.ok(
        Sevyn._logs.slice(before).includes("LAUNCH music"),
        "grid Enter launches highlighted tile, logs=" +
          JSON.stringify(Sevyn._logs.slice(before)),
      );
      assert.ok(!launcherOpen(lastPresent().ops), "launcher closes on Enter");
      await stopApp("music");
    },
  );

  await checkAsync(
    "launcher: tapping the Lock Screen action runs sevyn lock",
    async () => {
      openLauncherViaTray();
      type("lock");
      const texts = launcherTexts(lastPresent().ops);
      assert.ok(texts.includes("Actions"), "Actions group header present");
      assert.ok(texts.includes("Lock Screen"), "Lock Screen action present");
      const before = Sevyn._logs.length;
      click(pressableAtText(lastPresent().ops, "Lock Screen"));
      assert.ok(
        Sevyn._logs.slice(before).some((l) => l === "EXEC sevyn lock"),
        "action dispatches through the system-menu switch, logs=" +
          JSON.stringify(Sevyn._logs.slice(before)),
      );
      assert.ok(!launcherOpen(lastPresent().ops), "launcher closes on activation");
    },
  );

  await checkAsync("launcher: a setting result opens Settings", async () => {
    openLauncherViaTray();
    type("appearance");
    const texts = launcherTexts(lastPresent().ops);
    assert.ok(texts.includes("Settings"), "Settings group header present");
    const before = Sevyn._logs.length;
    const beforeStatus = Sevyn._setStatusCalls.length;
    pressEnter();
    assert.ok(
      Sevyn._logs.slice(before).includes("LAUNCH settings"),
      "Enter launches Settings for the setting result, logs=" +
        JSON.stringify(Sevyn._logs.slice(before)),
    );
    // Gap unit 20: the deep-link sets the section key before the
    // launch, so Settings lands on the Appearance pane.
    assert.ok(
      Sevyn._setStatusCalls
        .slice(beforeStatus)
        .some(([k, v]) => k === "settings.section" && v === "appearance"),
      "section key set to appearance, calls=" +
        JSON.stringify(Sevyn._setStatusCalls.slice(beforeStatus)),
    );
    await stopApp("settings");
  });

  await checkAsync(
    "launcher: a Privacy & Security result deep-links to the privacy pane",
    async () => {
      openLauncherViaTray();
      type("privacy");
      const texts = launcherTexts(lastPresent().ops);
      assert.ok(texts.includes("Privacy & Security"), "privacy result present");
      const before = Sevyn._setStatusCalls.length;
      pressEnter();
      assert.ok(
        Sevyn._setStatusCalls
          .slice(before)
          .some(([k, v]) => k === "settings.section" && v === "privacy"),
        "section key set to privacy, calls=" +
          JSON.stringify(Sevyn._setStatusCalls.slice(before)),
      );
      assert.ok(
        Sevyn._logs.includes("LAUNCH settings"),
        "Enter launches Settings for the privacy result",
      );
      await stopApp("settings");
    },
  );

  await checkAsync(
    "launcher: the async file walk finds Notes.txt and opens Files at it",
    async () => {
      openLauncherViaTray();
      type("notes");
      // The walk is debounced ~250 ms, then resolves off-thread.
      await new Promise((r) => setTimeout(r, 350));
      await flush();
      const ops = lastPresent().ops;
      // The desktop icon is also titled Notes.txt, at the left —
      // the result row is inside the panel (x 212..812).
      const fileRow = ops.find(
        (o) => o.type === "text" && o.text === "Notes.txt" && o.x >= 212 && o.x < 812,
      );
      assert.ok(fileRow, "file result row in the panel");
      assert.ok(launcherTexts(ops).includes("Files"), "Files group header present");
      const before = Sevyn._logs.length;
      click(smallestRectAt(ops, fileRow.x + fileRow.w / 2, fileRow.y + fileRow.h / 2));
      assert.ok(
        Sevyn._logs.slice(before).includes("LAUNCH files"),
        "file result opens Files, logs=" + JSON.stringify(Sevyn._logs.slice(before)),
      );
      assert.ok(!launcherOpen(lastPresent().ops), "launcher closes on activation");
      await stopApp("files");
    },
  );

  await checkAsync(
    "mini player: LAUNCHED/STOPPED publishes music.miniplayer, and the window gets no dock tile or dot",
    async () => {
      // The 13-tile check above already proves the filter (the
      // mock's list carries the mini player, the dock still shows
      // 13 tiles). Here the state key: the shell publishes it for
      // the Music app's toggle when appd reports the window.
      Sevyn._setStatusCalls.length = 0;
      Sevyn._handlers.appEvent("EVENT LAUNCHED music-mini-player");
      // The publish is a passive effect: give it a macrotask to
      // fire, like the app-e2e mount effects.
      await new Promise((r) => setTimeout(r, 100));
      await flush();
      assert.ok(
        Sevyn._setStatusCalls.some(([k, v]) => k === "music.miniplayer" && v === "open"),
        "open published, calls=" + JSON.stringify(Sevyn._setStatusCalls),
      );
      const after = lastPresent();
      assert.equal(runningDots(after.ops).length, 0, "no dot for the mini player");
      Sevyn._handlers.appEvent("EVENT STOPPED music-mini-player signal 15");
      await new Promise((r) => setTimeout(r, 100));
      await flush();
      assert.ok(
        Sevyn._setStatusCalls.some(
          ([k, v]) => k === "music.miniplayer" && v === "closed",
        ),
        "closed published, calls=" + JSON.stringify(Sevyn._setStatusCalls),
      );
      // music.open rides the same publish pattern (the host's
      // media cleanup reads it when the MiniPlayer closes).
      Sevyn._setStatusCalls.length = 0;
      Sevyn._handlers.appEvent("EVENT LAUNCHED music");
      await new Promise((r) => setTimeout(r, 100));
      await flush();
      assert.ok(
        Sevyn._setStatusCalls.some(([k, v]) => k === "music.open" && v === "open"),
        "music.open open published, calls=" + JSON.stringify(Sevyn._setStatusCalls),
      );
      Sevyn._handlers.appEvent("EVENT STOPPED music signal 15");
      await new Promise((r) => setTimeout(r, 100));
      await flush();
      assert.ok(
        Sevyn._setStatusCalls.some(([k, v]) => k === "music.open" && v === "closed"),
        "music.open closed published, calls=" + JSON.stringify(Sevyn._setStatusCalls),
      );
    },
  );

  // Lock at boot (P4, D-L1): a fresh shell mount in its own
  // context, the way the dialog checks mount their bundles. With a
  // passcode set and lockAtBoot on, the mount engages the lock
  // (execAsync "sevyn lock" — never the synchronous exec, which
  // would block the mount on the lock client); with no passcode
  // the same mount stays quiet. The main mount above already
  // proves the quiet case for the default canned answers
  // (unhandled commands return "0\n", so no passcode) — these
  // two contexts prove the passcode branch both ways.
  await checkAsync(
    "boot lock: engages when a passcode is set and lockAtBoot is on",
    async () => {
      const bootSevyn = makeBootLockContext("yes", "1");
      await flush();
      assert.ok(
        bootSevyn.execAsyncCalls.includes("sevyn lock"),
        "sevyn lock engaged at mount, calls=" + JSON.stringify(bootSevyn.execAsyncCalls),
      );
    },
  );
  await checkAsync("boot lock: stays quiet with no passcode", async () => {
    const bootSevyn = makeBootLockContext("no", "1");
    await flush();
    assert.ok(
      !bootSevyn.execAsyncCalls.includes("sevyn lock"),
      "no engage without a passcode, calls=" + JSON.stringify(bootSevyn.execAsyncCalls),
    );
  });

  // Custom shell components watchdog + dock position (dock fix
  // slice C): a fresh shell mount in its own vm context with fake
  // timers + a fake clock, so the 2 s registry sync, the ~15 s
  // ready grace, and the 30 s relaunch backoff run in
  // milliseconds. The exec handler is stateful: the registry
  // list, the slot status, and the dock position are flipped
  // between ticks the way appd / Settings flip them on device.
  // MessageChannel is passed so React's scheduler never falls
  // back to the fake setTimeout.
  const wd = {
    list: "dock=my-dock\n",
    alive: 1,
    ready: 0,
    position: "bottom",
    launches: [],
    closes: [],
  };
  let wdNow = 1700000000000;
  const wdTimers = new Map();
  let wdTimerSeq = 0;
  const wdSandbox = {
    module: { exports: {} },
    console,
    queueMicrotask: global.queueMicrotask,
    MessageChannel,
    setTimeout: (fn, ms, ...args) => {
      const id = ++wdTimerSeq;
      wdTimers.set(id, { fn, at: wdNow + (ms || 0), args });
      return id;
    },
    clearTimeout: (id) => wdTimers.delete(id),
    Date: class extends Date {
      constructor(...args) {
        super(...(args.length ? args : [wdNow]));
      }
      static now() {
        return wdNow;
      }
    },
    // No setInterval/clearInterval — see makeDialogContext.
  };
  vm.createContext(wdSandbox);
  vm.runInContext(overlayMockSrc, wdSandbox, { filename: "mock-sevyn.js" });
  const wdSevyn = wdSandbox.module.exports;
  wdSandbox.Sevyn = wdSevyn;
  wdSevyn.width = 1024;
  wdSevyn.height = 768;
  wdSevyn._execHandler = (cmd) => {
    if (cmd === "sevyn shell component list") return "0\n" + wd.list;
    if (cmd === "sevyn shell component status dock")
      return (
        "0\nslot=dock\nid=my-dock\nenabled=1\nalive=" +
        wd.alive +
        "\nready=" +
        wd.ready +
        "\nposition=" +
        wd.position +
        "\n"
      );
    if (cmd === "sevyn shell dock-position")
      return "0\ndockPosition=" + wd.position + "\n";
    if (cmd === "sevyn settings get dockPosition")
      return "0\ndockPosition=" + wd.position + "\n";
    if (cmd.startsWith("sevyn app launch ")) {
      wd.launches.push(cmd.slice("sevyn app launch ".length));
      return "0\n";
    }
    if (cmd.startsWith("sevyn app close ")) {
      wd.closes.push(cmd.slice("sevyn app close ".length));
      return "0\n";
    }
    if (cmd === "sevyn settings get onboardingCompleted")
      return "0\nonboardingCompleted=1\n";
    if (cmd === "sevyn onboarding skip") return "0\nskip=0\n";
    return "0\n";
  };
  const wdAdvance = async (ms) => {
    const target = wdNow + ms;
    for (;;) {
      let next = null;
      for (const [id, t] of wdTimers) {
        if (t.at <= target && (next === null || t.at < next.t.at)) {
          next = { id, t };
        }
      }
      if (next === null) break;
      wdTimers.delete(next.id);
      wdNow = next.t.at;
      next.t.fn(...next.t.args);
      await flush(2);
    }
    wdNow = target;
    await flush(2);
  };
  const wdTiles = () => tiles(wdSevyn._presents[wdSevyn._presents.length - 1].ops);
  vm.runInContext(bundle, wdSandbox, { filename: "shell.js" });
  await flush();

  await checkAsync(
    "watchdog: launch ack alone does not hide the stock dock (ready gate)",
    async () => {
      assert.deepEqual(wd.launches, ["my-dock"], "launched once at mount");
      assert.ok(wdTiles().length > 0, "stock dock still up while not ready");
      await wdAdvance(2000);
      assert.ok(wdTiles().length > 0, "stock dock still up after a not-ready tick");
      assert.deepEqual(wd.launches, ["my-dock"], "no relaunch while pending");
      assert.ok(
        !wdSevyn._logs.some((l) => l.includes("component dock=my-dock live")),
        "not live yet, logs=" + JSON.stringify(wdSevyn._logs),
      );
    },
  );
  await checkAsync("watchdog: ready=1 promotes, stock dock hides", async () => {
    wd.ready = 1;
    await wdAdvance(2000);
    assert.equal(wdTiles().length, 0, "stock dock hidden once ready");
    assert.ok(
      wdSevyn._logs.some((l) => l === "SHELL component dock=my-dock live"),
      "live logged, logs=" + JSON.stringify(wdSevyn._logs),
    );
  });
  await checkAsync(
    "watchdog: dead live component falls back to stock at once, relaunch backs off",
    async () => {
      wd.alive = 0;
      wd.ready = 0;
      await wdAdvance(2000);
      assert.ok(wdTiles().length > 0, "stock dock back the tick it died");
      assert.ok(
        wdSevyn._logs.some(
          (l) => l === "SHELL component dock=my-dock dead, stock fallback",
        ),
        "dead fallback logged, logs=" + JSON.stringify(wdSevyn._logs),
      );
      assert.deepEqual(wd.closes, ["my-dock"], "dead component closed");
      await wdAdvance(10000);
      assert.deepEqual(wd.launches, ["my-dock"], "no relaunch inside the backoff");
      wd.alive = 1;
      wd.ready = 1;
      // Land just past the relaunch tick (death + 30 s) but
      // before the next tick can promote it.
      await wdAdvance(21000);
      assert.deepEqual(
        wd.launches,
        ["my-dock", "my-dock"],
        "relaunched after the 30 s backoff",
      );
      assert.ok(wdTiles().length > 0, "stock covers the relaunch until ready");
      await wdAdvance(2000);
      assert.equal(wdTiles().length, 0, "relaunched component live again");
    },
  );
  await checkAsync(
    "dock position: switching edge relaunches the custom dock behind stock",
    async () => {
      wd.position = "left";
      await wdAdvance(2000);
      assert.deepEqual(
        wd.launches,
        ["my-dock", "my-dock", "my-dock"],
        "custom dock relaunched at the new edge",
      );
      const leftTiles = wdTiles();
      assert.ok(leftTiles.length > 0, "stock dock covers the switch");
      assert.ok(
        leftTiles.every((t) => t.x < 128),
        "stock dock on the left edge, tiles=" + JSON.stringify(leftTiles),
      );
      const ys = new Set(leftTiles.map((t) => t.y));
      assert.equal(ys.size, leftTiles.length, "tiles stack vertically");
      await wdAdvance(2000);
      assert.equal(wdTiles().length, 0, "custom dock live at the left edge");
    },
  );
  await checkAsync(
    "dock position: stock pill anchors left, right, then bottom",
    async () => {
      wd.list = "";
      await wdAdvance(2000);
      let stock = wdTiles();
      assert.ok(stock.length > 0, "stock dock back after revert");
      assert.ok(
        stock.every((t) => t.x < 128),
        "left stock dock, tiles=" + JSON.stringify(stock),
      );
      wd.position = "right";
      await wdAdvance(2000);
      stock = wdTiles();
      assert.ok(
        stock.every((t) => t.x > 1024 - 128),
        "right stock dock, tiles=" + JSON.stringify(stock),
      );
      assert.equal(
        new Set(stock.map((t) => t.y)).size,
        stock.length,
        "right tiles stack vertically",
      );
      wd.position = "bottom";
      await wdAdvance(2000);
      stock = wdTiles();
      assert.ok(
        stock.every((t) => t.y > 768 - 128),
        "bottom stock dock, tiles=" + JSON.stringify(stock),
      );
      assert.equal(
        new Set(stock.map((t) => t.x)).size,
        stock.length,
        "bottom tiles run horizontally",
      );
    },
  );
  await checkAsync(
    "watchdog: pending past the grace is a failed attempt, stock throughout",
    async () => {
      wd.list = "dock=my-dock\n";
      wd.alive = 1;
      wd.ready = 0;
      const launchesBefore = wd.launches.length;
      await wdAdvance(2000);
      assert.equal(wd.launches.length, launchesBefore + 1, "launched");
      assert.ok(wdTiles().length > 0, "stock up while pending");
      await wdAdvance(16000);
      assert.ok(
        wdSevyn._logs.some(
          (l) => l === "SHELL component dock=my-dock not ready, stock fallback",
        ),
        "grace expiry logged, logs=" + JSON.stringify(wdSevyn._logs),
      );
      assert.ok(wdTiles().length > 0, "stock never hid");
      assert.equal(
        wd.launches.length,
        launchesBefore + 1,
        "no relaunch inside the backoff",
      );
    },
  );

  console.log(`\n${passed} shell e2e checks passed`);
  // The tray clock holds a recurring 30 s timer (as the real shell
  // would — the host process lives forever), so the Node event loop
  // never drains on its own. Exit explicitly once every check has
  // passed; a thrown assertion above still fails the run first.
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
