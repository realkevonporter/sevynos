"use strict";
// RN Track 1 conformance: PermissionsAndroid runtime prompt,
// DevSettings reload verb, Touchable/usePressability press-rect.
// Both shim copies.
const assert = require("assert");
let n = 0;
const ok = (c, m) => {
  assert(c, m);
  n++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function main() {
  for (const base of ["./stubs/", "../tokrah/shim/"]) {
    // ---- PermissionsAndroid
    const { createPermissionsAndroid } = require(base + "rn-p3.js");
    const states = { camera: "revoked", microphone: "never", location: "granted" };
    const prompts = [];
    globalThis.Sevyn = {
      hasPermission: (name) => states[name] === "granted",
      permissionState: (name) => states[name] || "undeclared",
      requestPermission: (name, title, message) => {
        prompts.push([name, title, message]);
        states[name] = "granted";
        return Promise.resolve("granted");
      },
    };
    const perms = createPermissionsAndroid();
    ok((await perms.check("android.permission.ACCESS_FINE_LOCATION")) === true, "check granted");
    ok(
      (await perms.shouldShowRequestPermissionRationale("android.permission.CAMERA")) === true,
      "rationale when revoked",
    );
    ok(
      (await perms.request("android.permission.CAMERA", {
        title: "Camera",
        message: "For photos",
      })) === "granted",
      "revoked prompts and grants",
    );
    ok(prompts.length === 1 && prompts[0][1] === "Camera", "prompt rationale forwarded");
    ok(
      (await perms.request("android.permission.RECORD_AUDIO")) === "never_ask_again",
      "never state no prompt",
    );
    ok(
      (await perms.request("android.permission.SEND_SMS")) === "never_ask_again",
      "unmapped never_ask_again",
    );
    ok(
      (await perms.request("android.permission.READ_CONTACTS")) === "never_ask_again",
      "undeclared never_ask_again (manifest ceiling)",
    );
    ok(prompts.length === 1, "no prompt for never/undeclared/unmapped");
    const multi = await perms.requestMultiple([
      "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.SEND_SMS",
    ]);
    ok(
      multi["android.permission.ACCESS_FINE_LOCATION"] === "granted" &&
        multi["android.permission.SEND_SMS"] === "never_ask_again",
      "requestMultiple",
    );

    // ---- DevSettings reload
    const { createRnComplete } = require(base + "rn-complete.js");
    let reloads = 0;
    globalThis.Sevyn = {
      reload: () => {
        reloads++;
        return true;
      },
      setStatus: () => {},
    };
    const c = createRnComplete({});
    ok(c.DevSettings.reload() === true && reloads === 1, "DevSettings.reload host verb");
    ok(c.DevSettings.toggleElementInspector() === true, "inspector on");
    ok(c.DevSettings.toggleElementInspector() === false, "inspector off");
    c.DevSettings.setProfilingEnabled(true);
    c.DevSettings.setIsShakeToShowDevMenuEnabled(false);
    ok(c.DevSettings._shakeToShowDevMenu === false, "shake recorded");
    globalThis.Sevyn = {};
    let loud = false;
    try {
      createRnComplete({}).DevSettings.reload();
    } catch (e) {
      loud = e.code === "ERR_SEVYNOS_UNSUPPORTED";
    }
    ok(loud, "reload loud off-host");

    // ---- Pressability press-rect + hover/focus
    const core = require(base + "rn-core.js");
    const calls = [];
    const pressability = core.createPressability({
      onPressIn: () => calls.push("in"),
      onPressOut: () => calls.push("out"),
      onPress: () => calls.push("press"),
      onHoverIn: () => calls.push("hoverIn"),
      onHoverOut: () => calls.push("hoverOut"),
      onFocus: () => calls.push("focus"),
      onBlur: () => calls.push("blur"),
    });
    const h = pressability.getEventHandlers();
    const ev = (x, y) => ({
      nativeEvent: {
        pageX: x,
        pageY: y,
        locationX: x,
        locationY: y,
        targetWidth: 100,
        targetHeight: 50,
        touches: [{ pageX: x, pageY: y, locationX: x, locationY: y }],
      },
    });
    h.onResponderGrant(ev(50, 25));
    h.onResponderMove(ev(110, 25)); // inside press rect (100+20)
    ok(calls.join(",") === "in", "move inside rect stays active");
    h.onResponderMove(ev(150, 25)); // outside
    ok(calls.join(",") === "in,out", "leave rect deactivates");
    h.onResponderRelease(ev(150, 25));
    ok(calls.join(",") === "in,out", "release outside no press");
    calls.length = 0;
    h.onResponderGrant(ev(50, 25));
    h.onResponderMove(ev(150, 25));
    h.onResponderMove(ev(50, 25)); // re-enter
    h.onResponderRelease(ev(50, 25));
    ok(calls.join(",") === "in,out,in,out,press", "re-enter reactivates + press");
    calls.length = 0;
    h.onPointerEnter({});
    h.onPointerLeave({});
    h.onFocus({});
    h.onBlur({});
    ok(calls.join(",") === "hoverIn,hoverOut,focus,blur", "hover/focus forwarded");
    // Long-press cancelled by >10px move
    const longCalls = [];
    const lp = core.createPressability({
      delayLongPress: 20,
      onLongPress: () => longCalls.push("long"),
      onPress: () => longCalls.push("press"),
    });
    const lh = lp.getEventHandlers();
    lh.onResponderGrant(ev(50, 25));
    lh.onResponderMove(ev(75, 25));
    await sleep(40);
    lh.onResponderRelease(ev(75, 25));
    ok(longCalls.join(",") === "press", "long press cancelled by move");

    // ---- Touchable mixin
    const ReactStub = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useRef: (v) => ({ current: v }),
      useState: (v) => [v, () => {}],
      useEffect: () => {},
    };
    const rnCore = core.createRnCore({ React: ReactStub, Animated: {} });
    const touchCalls = [];
    const comp = Object.assign(Object.create(rnCore.Touchable.Mixin), {
      props: { hitSlop: 5 },
      state: rnCore.Touchable.Mixin.touchableGetInitialState(),
      touchableHandleActivePressIn: () => touchCalls.push("in"),
      touchableHandleActivePressOut: () => touchCalls.push("out"),
      touchableHandlePress: () => touchCalls.push("press"),
      touchableGetPressRectOffset: () => ({ top: 0, left: 0, bottom: 0, right: 0 }),
    });
    comp.componentDidMount();
    ok(comp.touchableHandleStartShouldSetResponder() === true, "mixin start responder");
    comp.touchableHandleResponderGrant(ev(50, 25));
    comp.touchableHandleResponderMove(ev(103, 25)); // hitSlop 5, offset 0: inside
    comp.touchableHandleResponderMove(ev(120, 25)); // outside
    comp.touchableHandleResponderRelease(ev(120, 25));
    ok(touchCalls.join(",") === "in,out", "mixin press-rect + hitSlop");
    comp.componentWillUnmount();
  }
  delete globalThis.Sevyn;
  console.log("test-rn-track1: " + n + " passed");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
