"use strict";
// Node test: RN system modules track (ActionSheetIOS, DevMenu,
// Settings persistence, Push local persistence, LogBox store,
// Systrace shapes, Keyboard changeFrame, StatusBar animated,
// AppState memoryWarning, registry DevMenu/Settings/Push).
// Run: node v2/app-build/test-rn-system.js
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const encode = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");
const decode = (b) => JSON.parse(Buffer.from(b, "base64").toString("utf8"));

function makeHost() {
  const host = {
    appId: "test-app",
    width: 1000,
    height: 700,
    windowState: "normal",
    focusedApp: "test-app",
    memoryWarningCount: 0,
    keyboardVisible: false,
    keyboardHeight: 0,
    requests: [],
    answers: [],
    files: {},
    notifyCalls: [],
    status: {},
    execCalls: [],
    getStatus() {
      return { "shell.focusedApp": host.focusedApp };
    },
    log() {},
    setStatus(k, v) {
      host.status[k] = v;
      return true;
    },
    notify(payload) {
      host.notifyCalls.push(payload);
      return true;
    },
    hasPermission() {
      return true;
    },
    appFileRead(name) {
      return name in host.files ? host.files[name] : null;
    },
    appFileWrite(name, data) {
      host.files[name] = data;
      return true;
    },
    execAsync(command) {
      return Promise.resolve(host.exec(command));
    },
    exec(command) {
      host.execCalls.push(command);
      const parts = command.split(" ");
      if (command.startsWith("sevyn dialog request ")) {
        host.requests.push({ kind: parts[3], payload: decode(parts[5]) });
        host.pendingAnswer = host.answers.length ? host.answers.shift() : null;
        return "0\nstarted\n";
      }
      if (command.startsWith("sevyn dialog poll ")) {
        if (host.pendingAnswer == null) return "0\ndismissed\n";
        return "0\n" + encode(host.pendingAnswer) + "\n";
      }
      if (command.startsWith("sevyn settings get")) return "0\nmode=dark\n";
      if (command.startsWith("sevyn notify register"))
        return '0\n{"ok":true,"app":"test-app","token":"sevyn-push-v1.abc","relay":"https://push.sevynos.org","external":true}\n';
      if (command.startsWith("sevyn notify request"))
        return '0\n{"ok":true,"granted":true}\n';
      if (command.startsWith("sevyn notify events"))
        return (
          '0\n{"ok":true,"events":[{"kind":"remote","id":"n_9",' +
          '"identifier":"n_9","title":"Remote","body":"hello",' +
          '"dataB64":"' +
          encode({ room: "42" }) +
          '","ts":1}]}\n'
        );
      if (command.startsWith("sevyn notify unregister"))
        return '0\n{"ok":true,"removed":1}\n';
      return "0\n{}\n";
    },
  };
  return host;
}

async function shimSuite(label, RN) {
  const at = (n) => label + ": " + n;
  const host = makeHost();
  global.Sevyn = host;

  // ActionSheetIOS options + dismissal
  host.answers = [{ index: 2, value: "" }];
  const idx = await new Promise((resolve) =>
    RN.ActionSheetIOS.showActionSheetWithOptions(
      {
        title: "Pick",
        options: ["Cancel", "Edit", "Delete"],
        cancelButtonIndex: 0,
        destructiveButtonIndex: 2,
        disabledButtonIndices: [1],
      },
      resolve,
    ),
  );
  const req = host.requests[host.requests.length - 1];
  check(at("ActionSheetIOS callback index"), idx === 2);
  check(
    at("ActionSheetIOS destructive/disabled reach dialog"),
    req.payload.buttons[2].style === "destructive" &&
      req.payload.buttons[1].disabled === true &&
      req.payload.buttons[0].style === "cancel",
  );
  host.answers = [null];
  const dismissed = await new Promise((resolve) =>
    RN.ActionSheetIOS.showActionSheetWithOptions(
      { options: ["Cancel", "Go"], cancelButtonIndex: 0 },
      resolve,
    ),
  );
  check(at("ActionSheetIOS dismissal reports cancel index"), dismissed === 0);

  // DevMenu presents registered items and runs the chosen handler
  let ran = 0;
  RN.DevSettings.addMenuItem("Custom " + label, () => ran++);
  host.answers = [{ index: 0, value: "" }];
  const shown = await RN.DevMenu.show();
  check(at("DevMenu handler runs"), shown === true && ran === 1);

  // Alert keyboardType reaches dialog payload
  host.answers = [{ index: 0, value: "123" }];
  const typed = await new Promise((resolve) =>
    RN.Alert.prompt("PIN", "", resolve, "plain-text", "", "number-pad"),
  );
  check(at("Alert prompt value"), typed === "123");
  check(
    at("Alert keyboardType in dialog payload"),
    host.requests[host.requests.length - 1].payload.keyboardType === "number-pad",
  );

  // StatusBar animated params publish
  RN.StatusBar.setBarStyle("light-content", true);
  check(
    at("StatusBar animated published"),
    host.status["statusBar.barStyle"] === "light-content" &&
      host.status["statusBar.animated"] === "true",
  );

  // Keyboard changeFrame events
  const kbEvents = [];
  const subs = [
    "keyboardWillShow",
    "keyboardDidShow",
    "keyboardWillChangeFrame",
    "keyboardDidChangeFrame",
    "keyboardDidHide",
  ].map((t) => RN.Keyboard.addListener(t, () => kbEvents.push(t)));
  host.keyboardVisible = true;
  host.keyboardHeight = 300;
  await sleep(600);
  host.keyboardHeight = 360;
  await sleep(600);
  host.keyboardVisible = false;
  host.keyboardHeight = 0;
  await sleep(600);
  subs.forEach((s) => s.remove());
  check(
    at("Keyboard changeFrame fires on show/height/hide"),
    kbEvents.filter((e) => e === "keyboardDidChangeFrame").length >= 3 &&
      kbEvents.includes("keyboardDidShow") &&
      kbEvents.includes("keyboardDidHide") &&
      !kbEvents.some((e) => e.startsWith("keyboardWill")),
  );

  // AppState memoryWarning from host counter
  let warnings = 0;
  const sub = RN.AppState.addEventListener("memoryWarning", () => warnings++);
  await sleep(350);
  host.memoryWarningCount = 1;
  await sleep(600);
  sub.remove();
  check(at("AppState memoryWarning fires"), warnings === 1);
}

async function completeSuite(label, path) {
  const at = (n) => label + ": " + n;
  const host = makeHost();
  global.Sevyn = host;
  const { createRnComplete } = require(path);
  const c = createRnComplete({});
  c.Settings.set({ theme: "dark", count: 2 });
  check(at("Settings persisted to app file"), !!host.files["rn-settings.json"]);
  const c2 = createRnComplete({});
  check(
    at("Settings reload from app file"),
    c2.Settings.get("theme") === "dark" && c2.Settings.get("count") === 2,
  );
  // LogBox store
  c.LogBox.install();
  c.LogBox.addLog({ level: "warn", message: { content: "hello" } });
  c.LogBox.addConsoleLog("error", "boom");
  c.LogBox.addException(new Error("fatal one"));
  check(at("LogBox stores logs"), c.LogBox._logs.length === 3);
  check(
    at("LogBox exception notifies payload object"),
    host.notifyCalls.length === 1 && host.notifyCalls[0].title === "App error",
  );
  c.LogBox.clearAllLogs();
  check(at("LogBox clearAllLogs"), c.LogBox._logs.length === 0);
  c.LogBox.uninstall();
  // Systrace vendor shapes
  c.Systrace.setEnabled(true);
  c.Systrace._clear();
  check(at("Systrace trace returns"), c.Systrace.trace("work", () => 5) === 5);
  const cookie = c.Systrace.beginAsyncEvent("async", { k: "v" });
  c.Systrace.endAsyncEvent("async", cookie);
  check(
    at("Systrace async cookie allocated"),
    typeof cookie === "number" &&
      c.Systrace._dump().some((e) => e.type === "asyncBegin" && e.cookie === cookie),
  );
  // Push local: payload object, persistence, badge CLI
  c.PushNotificationIOS.presentLocalNotification({
    alertTitle: "Hi",
    alertBody: "Body",
  });
  const lastNotify = host.notifyCalls[host.notifyCalls.length - 1];
  check(
    at("Push notify payload object"),
    lastNotify && lastNotify.title === "Hi" && lastNotify.body === "Body",
  );
  c.PushNotificationIOS.scheduleLocalNotification({
    alertBody: "later",
    fireDate: Date.now() + 60000,
    userInfo: { id: "x" },
  });
  c.PushNotificationIOS.setApplicationIconBadgeNumber(4);
  await sleep(20);
  check(at("Push scheduled persisted"), !!host.files["rn-push-local.json"]);
  check(
    at("Push badge reaches Dock store CLI"),
    host.execCalls.some((cmd) =>
      cmd.includes("sevyn notify badge --app test-app --set 4"),
    ),
  );
  const c3 = createRnComplete({});
  let scheduled = null;
  c3.PushNotificationIOS.getScheduledLocalNotifications((l) => {
    scheduled = l;
  });
  check(at("Push scheduled re-armed after restart"), scheduled.length === 1);
  let badge = null;
  c3.PushNotificationIOS.getApplicationIconBadgeNumber((n) => {
    badge = n;
  });
  check(at("Push badge persisted"), badge === 4);
  c3.PushNotificationIOS.cancelAllLocalNotifications();
  // Push remote: registration token + register event + delivery poll
  const pushEvents = [];
  c.PushNotificationIOS.addEventListener("register", (t) =>
    pushEvents.push(["register", t]),
  );
  const notes = [];
  const noteSub = c.PushNotificationIOS.addEventListener("notification", (n) =>
    notes.push(n),
  );
  const token = await c.PushNotificationIOS.registerForRemoteNotifications();
  check(at("Push remote token registered"), token === "sevyn-push-v1.abc");
  check(
    at("Push register event fired"),
    pushEvents.length === 1 && pushEvents[0][1] === token,
  );
  await sleep(20);
  check(
    at("Push remote notification delivered with data"),
    notes.length === 1 &&
      notes[0].alertTitle === "Remote" &&
      notes[0].userInfo.room === "42" &&
      notes[0].remote === true,
  );
  const again = await c.PushNotificationIOS.__sevynPollRemote();
  check(at("Push remote deduped on re-poll"), again.length === 0 && notes.length === 1);
  const initial = await c.PushNotificationIOS.getInitialNotification();
  check(
    at("Push initial notification from queue"),
    initial && initial.identifier === "n_9",
  );
  const remotePerms = await c.PushNotificationIOS.requestPermissions();
  check(at("Push permissions via CLI"), remotePerms.alert === true);
  noteSub.remove();
  c.PushNotificationIOS.abandonPermissions();
  await sleep(20);
  check(
    at("Push abandon unregisters"),
    c.PushNotificationIOS.__sevynPushToken() === null &&
      host.execCalls.some((cmd) => cmd.startsWith("sevyn notify unregister")),
  );
}

async function main() {
  await shimSuite("app-build", appBuildRN);
  await shimSuite("tokrah", tokrahRN);
  await completeSuite("app-build", "./stubs/rn-complete.js");
  await completeSuite("tokrah", "../tokrah/shim/rn-complete.js");

  // Registry specials (Fabric path)
  const host = makeHost();
  global.Sevyn = host;
  const devMenu = Turbo.getEnforcing("DevMenu");
  check("registry: DevMenu real module", typeof devMenu.show === "function");
  const settings = Turbo.getEnforcing("SettingsManager");
  settings.setValues({ volume: 3 });
  check(
    "registry: SettingsManager set/getConstants",
    settings.getConstants().settings.volume === 3,
  );
  const push = Turbo.get("PushNotificationManager");
  check("registry: PushNotificationManager provided", !!push);
  push.presentLocalNotification({ alertTitle: "T", alertBody: "B" });
  check(
    "registry: Push local notify payload",
    host.notifyCalls[host.notifyCalls.length - 1].title === "T",
  );
  check(
    "registry: Push remote registration returns device token",
    (await push.registerForRemoteNotifications()) === "sevyn-push-v1.abc",
  );

  console.log(passed + " passed — RN system modules");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
