"use strict";
// Node test: RN P1 modules (Alert, Share, Linking, AppState) —
// semantic conformance, not paint probes. Both react-native shim
// copies (app-build + Tokrah) run the same suite against a fake
// Sevyn host that simulates the `sevyn dialog request/poll` file
// exchange and the `sevyn open` registry; the TurboModuleRegistry
// stub (Fabric path: AlertManager / ActionSheetManager /
// ShareModule / LinkingManager / AppState) runs its own suite.
// Run: node v2/app-build/test-rn-p1-modules.js
const assert = require("node:assert/strict");
const Module = require("node:module");

const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  forwardRef(render) {
    return (props) => render(props, props && props.ref);
  },
  useRef(initial) {
    return { current: initial };
  },
  useState(initial) {
    return [typeof initial === "function" ? initial() : initial, () => {}];
  },
  useEffect() {},
  useImperativeHandle() {},
};
const rendererStub = { render() {}, scrollTo() {} };
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request.endsWith("sevyn-renderer.js")) return rendererStub;
  return originalLoad.call(this, request, ...args);
};
const appBuildRN = require("./react-native.js");
const tokrahRN = require("../tokrah/shim/react-native.js");
Module._load = originalLoad;
const Turbo = require("./stubs/stub-turbo-module-registry.js");

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const encode = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
const decode = (b64) => JSON.parse(Buffer.from(b64, "base64").toString("utf8"));

// Fake host: dialog exchange + sevyn open + AppState signals.
function makeHost() {
  const host = {
    appId: "test-app",
    width: 1000,
    height: 700,
    windowState: "normal",
    focusedApp: "test-app",
    requests: [],
    answers: [],
    busyOnce: false,
    openUrls: [],
    opened: [],
    logs: [],
    getStatus() {
      return { "shell.focusedApp": host.focusedApp };
    },
    log(line) {
      host.logs.push(line);
    },
    setStatus() {
      return true;
    },
    execAsync(command) {
      return Promise.resolve(host.exec(command));
    },
    exec(command) {
      const parts = command.split(" ");
      if (command.startsWith("sevyn dialog request ")) {
        if (host.busyOnce) {
          host.busyOnce = false;
          return "3\nbusy\n";
        }
        const kind = parts[3];
        const id = parts[4];
        const payload = decode(parts[5]);
        host.requests.push({ kind, id, payload });
        host.pendingAnswer = host.answers.length ? host.answers.shift() : null;
        return "0\ndialog " + kind + " started\n";
      }
      if (command.startsWith("sevyn dialog poll ")) {
        if (host.pendingAnswer === null || host.pendingAnswer === undefined)
          return "0\ndismissed\n";
        return "0\n" + encode(host.pendingAnswer) + "\n";
      }
      if (command.startsWith("sevyn open poll")) {
        const urls = host.openUrls;
        host.openUrls = [];
        return "0\n" + JSON.stringify({ urls }) + "\n";
      }
      if (command.startsWith("sevyn open can")) {
        return (
          "0\n" +
          JSON.stringify({
            canOpen: command.includes("tokrah:") || command.includes("https:"),
          }) +
          "\n"
        );
      }
      if (command.startsWith("sevyn open ")) {
        host.opened.push(command);
        if (command.includes("unknownscheme:"))
          return "1\n" + JSON.stringify({ error: "no handler" }) + "\n";
        return "0\n{}\n";
      }
      if (command.startsWith("sevyn app launch")) return "0\n{}\n";
      return "1\nunknown command\n";
    },
  };
  return host;
}

async function runShimSuite(label, RN) {
  const at = (name) => label + ": " + name;
  const host = makeHost();
  global.Sevyn = host;

  // --- Alert: buttons, callback index, payload shape
  host.answers = [{ index: 1, value: "" }];
  const pressed = await new Promise((resolve) => {
    RN.Alert.alert("Delete?", "This cannot be undone — ünïcode ✓", [
      { text: "Cancel", style: "cancel", onPress: () => resolve("cancel") },
      { text: "Delete", style: "destructive", onPress: () => resolve("delete") },
    ]);
  });
  check(at("Alert button callback fires with the pressed button"), pressed === "delete");
  const alertReq = host.requests[host.requests.length - 1];
  check(
    at("Alert request carries title/message/buttons to the dialog"),
    alertReq.kind === "alert" &&
      alertReq.payload.title === "Delete?" &&
      alertReq.payload.message.includes("ünïcode") &&
      alertReq.payload.buttons[1].style === "destructive",
  );

  // --- Alert prompt: typed value reaches the callback
  host.answers = [{ index: 0, value: "typed answer" }];
  const promptValue = await new Promise((resolve) => {
    RN.Alert.prompt("Name", "Enter a name", (text) => resolve(text));
  });
  check(
    at("Alert.prompt callback receives the typed value"),
    promptValue === "typed answer",
  );

  // --- Alert dismissal: cancel, never a fabricated OK
  host.answers = [null];
  const dismissed = await new Promise((resolve) => {
    RN.Alert.alert("Sure?", "", [
      { text: "Cancel", style: "cancel", onPress: () => resolve("cancel") },
      { text: "OK", onPress: () => resolve("ok") },
    ]);
  });
  check(at("Alert window-close presses cancel, not OK"), dismissed === "cancel");
  host.answers = [null];
  const onDismiss = await new Promise((resolve) => {
    RN.Alert.alert("Heads up", "msg", [{ text: "OK", onPress: () => resolve("ok") }], {
      onDismiss: () => resolve("dismissed"),
    });
  });
  check(
    at("Alert window-close without cancel calls onDismiss"),
    onDismiss === "dismissed",
  );

  // --- Alert busy: queues behind another app's dialog
  host.busyOnce = true;
  host.answers = [{ index: 0, value: "" }];
  const busyPressed = await new Promise((resolve) => {
    RN.Alert.alert("Queued", "", [{ text: "OK", onPress: () => resolve("ok") }]);
  });
  check(at("Alert retries while the system dialog is busy"), busyPressed === "ok");

  // --- Share: Promise shape, constants, dismissal, validation
  check(
    at("Share constants are the RN action strings"),
    RN.Share.sharedAction === "sharedAction" &&
      RN.Share.dismissedAction === "dismissedAction",
  );
  host.answers = [{ action: "sharedAction", activityType: "copy" }];
  const shared = await RN.Share.share({ message: "hello", url: "https://example.com" });
  check(
    at("Share.share resolves {action: sharedAction, activityType}"),
    shared.action === "sharedAction" && shared.activityType === "copy",
  );
  host.answers = [null];
  const shareDismissed = await RN.Share.share({ message: "hello" });
  check(
    at("Share window-close resolves dismissedAction"),
    shareDismissed.action === "dismissedAction" && shareDismissed.activityType === null,
  );
  assert.throws(() => RN.Share.share({}), /At least one of URL or message/);
  check(at("Share.share validates content like RN"), true);

  // --- Linking: Promise shapes, validation, events, initial URL
  await RN.Linking.openURL("https://example.com/path");
  check(at("Linking.openURL resolves and reaches sevyn open"), host.opened.length > 0);
  check(
    at("Linking.canOpenURL http true, registered scheme via host"),
    (await RN.Linking.canOpenURL("https://example.com")) === true &&
      (await RN.Linking.canOpenURL("tokrah://room/1")) === true &&
      (await RN.Linking.canOpenURL("nope://x")) === false,
  );
  await assert.rejects(() => RN.Linking.openURL("unknownscheme://x"), /no handler/);
  check(at("Linking.openURL rejects when no handler exists"), true);
  assert.throws(() => RN.Linking.openURL(""), /Invalid URL: cannot be empty/);
  assert.throws(() => RN.Linking.canOpenURL(42), /Invalid URL: should be a string/);
  check(at("Linking validates URLs like RN"), true);
  await assert.rejects(
    () => RN.Linking.sendIntent("android.intent.action.VIEW"),
    /unsupported/i,
  );
  check(at("Linking.sendIntent rejects Unsupported (iOS semantics)"), true);
  const urlEvents = [];
  host.openUrls = ["tokrah://room/9"];
  const sub = RN.Linking.addEventListener("url", (ev) => urlEvents.push(ev.url));
  await sleep(100);
  const initial = await RN.Linking.getInitialURL();
  // Wave D: the initial URL is not also emitted as a url event
  // (RN semantics); later URLs are events, and getInitialURL
  // does not drain them.
  check(
    at("Linking initial URL not emitted as event"),
    initial === "tokrah://room/9" && urlEvents.length === 0,
  );
  host.openUrls = ["tokrah://room/10"];
  await RN.Linking.getInitialURL(); // triggers a drain; must not eat the event
  check(
    at("Linking later URL delivered as event, initial stable"),
    urlEvents.includes("tokrah://room/10") &&
      (await RN.Linking.getInitialURL()) === "tokrah://room/9",
  );
  sub.remove();

  // --- AppState: currentState + change/focus/blur from host signals
  check(
    at("AppState.currentState active when focused"),
    RN.AppState.currentState === "active",
  );
  const changes = [];
  const focusBlur = [];
  const subChange = RN.AppState.addEventListener("change", (s) => changes.push(s));
  const subBlur = RN.AppState.addEventListener("blur", () => focusBlur.push("blur"));
  const subFocus = RN.AppState.addEventListener("focus", () => focusBlur.push("focus"));
  host.focusedApp = "other-app";
  check(
    at("AppState.currentState inactive when another app focused"),
    RN.AppState.currentState === "inactive",
  );
  await sleep(600);
  host.windowState = "minimized";
  await sleep(600);
  host.windowState = "normal";
  host.focusedApp = "test-app";
  await sleep(600);
  check(
    at("AppState change events track inactive/background/active"),
    JSON.stringify(changes) === JSON.stringify(["inactive", "background", "active"]),
  );
  check(
    at("AppState blur/focus events fire on focus transitions"),
    JSON.stringify(focusBlur) === JSON.stringify(["blur", "focus"]),
  );
  subChange.remove();
  subBlur.remove();
  subFocus.remove();
  assert.throws(() => RN.AppState.addEventListener("nope", () => {}), /unknown event/);
  check(at("AppState rejects unknown event types like RN"), true);

  // --- Off-host: loud failure, never fake success
  delete global.Sevyn;
  await assert.rejects(
    () => RN.Share.share({ message: "hi" }),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  check(at("Share off-host rejects unsupported, not fake-dismissed"), true);
  const errors = [];
  const origError = console.error;
  console.error = (line) => errors.push(String(line));
  try {
    RN.Alert.alert("Off host", "msg", [
      { text: "OK", onPress: () => errors.push("pressed") },
    ]);
    await sleep(100);
  } finally {
    console.error = origError;
  }
  check(
    at("Alert off-host logs loudly and never presses a button"),
    errors.some((l) => l.includes("Alert not shown")) && !errors.includes("pressed"),
  );
  check(
    at("AppState off-host reports unknown (no fabricated active)"),
    RN.AppState.currentState === "unknown",
  );
}

async function runRegistrySuite() {
  const host = makeHost();
  global.Sevyn = host;
  const emitted = [];
  global.__rctDeviceEventEmitter = {
    emit: (type, event) => emitted.push([type, event]),
  };

  // AlertManager: vendored buttons [{index: text}] + cancel key
  const alertManager = Turbo.get("AlertManager");
  check("registry: AlertManager is real, not null", alertManager !== null);
  host.answers = [{ index: 2, value: "pw" }];
  const alertResult = await new Promise((resolve) => {
    alertManager.alertWithArgs(
      {
        title: "Password",
        message: "Enter it",
        buttons: [{ 0: "Cancel" }, { 1: "Later" }, { 2: "Unlock" }],
        type: "secure-text",
        cancelButtonKey: "0",
        preferredButtonKey: "2",
      },
      (id, value) => resolve([id, value]),
    );
  });
  check(
    "registry: AlertManager callback gets button index + prompt value",
    alertResult[0] === 2 && alertResult[1] === "pw",
  );
  const req = host.requests[host.requests.length - 1];
  check(
    "registry: AlertManager normalizes vendored button shape + styles",
    req.payload.buttons[0].text === "Cancel" &&
      req.payload.buttons[0].style === "cancel" &&
      req.payload.buttons[2].isPreferred === true &&
      req.payload.type === "secure-text",
  );
  host.answers = [null];
  const alertDismissed = await new Promise((resolve) => {
    alertManager.alertWithArgs(
      { title: "T", buttons: [{ 0: "Cancel" }, { 1: "OK" }], cancelButtonKey: "0" },
      (id) => resolve(id),
    );
  });
  check(
    "registry: AlertManager dismissal reports the cancel index",
    alertDismissed === 0,
  );

  // ActionSheetManager share (vendored Share iOS path)
  const actionSheet = Turbo.get("ActionSheetManager");
  check("registry: ActionSheetManager is real, not null", actionSheet !== null);
  host.answers = [{ action: "sharedAction", activityType: "browser" }];
  const shareResult = await new Promise((resolve, reject) => {
    actionSheet.showShareActionSheetWithOptions(
      { message: "hi", url: "https://example.com" },
      reject,
      (success, activityType) => resolve([success, activityType]),
    );
  });
  check(
    "registry: showShareActionSheet success callback (true, activityType)",
    shareResult[0] === true && shareResult[1] === "browser",
  );
  host.answers = [null];
  const shareDismissed = await new Promise((resolve, reject) => {
    actionSheet.showShareActionSheetWithOptions({ message: "hi" }, reject, (success, t) =>
      resolve([success, t]),
    );
  });
  check(
    "registry: showShareActionSheet dismissal is (false, null)",
    shareDismissed[0] === false && shareDismissed[1] === null,
  );
  host.answers = [{ index: 1, value: "" }];
  const sheetIndex = await new Promise((resolve) => {
    actionSheet.showActionSheetWithOptions(
      {
        options: ["Cancel", "Delete"],
        cancelButtonIndex: 0,
        destructiveButtonIndices: [1],
      },
      resolve,
    );
  });
  check("registry: showActionSheetWithOptions callback index", sheetIndex === 1);

  // ShareModule (vendored Share Android path): Promise shape
  const shareModule = Turbo.get("ShareModule");
  host.answers = [{ action: "sharedAction", activityType: "copy" }];
  const sharePromise = shareModule.share({ message: "hi" }, "Share via");
  check(
    "registry: ShareModule.share returns a Promise (the .then crash)",
    typeof sharePromise.then === "function",
  );
  const shareModuleResult = await sharePromise;
  check(
    "registry: ShareModule.share resolves {action: sharedAction}",
    shareModuleResult.action === "sharedAction",
  );

  // LinkingManager: constructor-nullthrows fixed, Promise shapes
  const linking = Turbo.get("LinkingManager");
  check("registry: LinkingManager is real, not null", linking !== null);
  check(
    "registry: LinkingManager canOpenURL resolves boolean",
    (await linking.canOpenURL("https://example.com")) === true &&
      (await linking.canOpenURL("nope://x")) === false,
  );
  await linking.openURL("https://example.com");
  check("registry: LinkingManager openURL resolves void", host.opened.length > 0);
  host.openUrls = ["tokrah://room/3"];
  linking.addListener("url");
  await sleep(100);
  const initial = await linking.getInitialURL();
  // Wave D: initial URL is not also a url event; later URLs are.
  check(
    "registry: LinkingManager initial URL not emitted as event",
    initial === "tokrah://room/3" &&
      !emitted.some(([t, e]) => t === "url" && e.url === "tokrah://room/3"),
  );
  host.openUrls = ["tokrah://room/4"];
  await linking.getInitialURL(); // drain trigger, non-draining
  check(
    "registry: LinkingManager later URL emitted as event",
    emitted.some(([t, e]) => t === "url" && e.url === "tokrah://room/4"),
  );
  linking.removeListeners(1);
  await linking.openSettings();
  check("registry: LinkingManager openSettings resolves", true);

  // AppState: constants, getCurrentAppState, change/focus events
  const appState = Turbo.getEnforcing("AppState");
  check(
    "registry: AppState initialAppState is active when focused",
    appState.getConstants().initialAppState === "active",
  );
  const current = await new Promise((resolve) => appState.getCurrentAppState(resolve));
  check(
    "registry: getCurrentAppState calls back {app_state}",
    current.app_state === "active",
  );
  emitted.length = 0;
  appState.addListener("appStateDidChange");
  host.focusedApp = "other-app";
  await sleep(600);
  host.focusedApp = "test-app";
  host.windowState = "minimized";
  await sleep(600);
  host.windowState = "normal";
  await sleep(600);
  appState.removeListeners(1);
  const states = emitted
    .filter(([t]) => t === "appStateDidChange")
    .map(([, e]) => e.app_state);
  check(
    "registry: appStateDidChange tracks inactive/background/active",
    JSON.stringify(states) === JSON.stringify(["inactive", "background", "active"]),
  );
  check(
    "registry: appStateFocusChange accompanies focus transitions",
    emitted.some(([t, e]) => t === "appStateFocusChange" && e === false) &&
      emitted.some(([t, e]) => t === "appStateFocusChange" && e === true),
  );

  delete global.Sevyn;
  delete global.__rctDeviceEventEmitter;
  await assert.rejects(
    () => Turbo.get("ShareModule").share({ message: "hi" }),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  check("registry: ShareModule off-host rejects unsupported", true);
}

async function main() {
  await runShimSuite("app-build", appBuildRN);
  await runShimSuite("tokrah", tokrahRN);
  await runRegistrySuite();
  console.log("\n" + passed + " passed — RN P1 modules (Alert/Share/Linking/AppState)");
}

main().catch((e) => {
  console.error("FAIL - " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
