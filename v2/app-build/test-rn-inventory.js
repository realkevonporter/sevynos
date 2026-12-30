"use strict";
// RN conformance inventory gate (P0 2026-12-27, extended P3).
// P3 extension: rn-p3 parity, vendored native-component (codegen)
// inventory vs hosted/loud classification, esbuild-surface export
// parity between the Tokrah and app-build react-native.js copies,
// and semantic probes for the P3 turbo specs (real modules, not
// loud proxies).
// Enumerates vendored RN public exports + native spec names and fails
// if any is unclassified in rn-inventory.js, if the registry carries
// stale entries, or if the app-build / Tokrah copies diverge.
// Semantic checks: unclassified turbo module get()=null,
// getEnforcing() throws; optional get() specs return null (vendor
// fallback) except KeyboardObserver, which is real (Settings
// NativeEventEmitter crash, 2026-12-27); classified loud module
// calls reject with
// ERR_SEVYNOS_UNSUPPORTED; money/auth hard-throws; NativeModules
// unknown calls reject (app-build copy — the S1 port).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "..");
const vendor = path.join(root, "v2/rn/vendor/react-native-0.88");
const { RN_EXPORTS, TURBO_SPECS, RN_PARITY, TURBO_PARITY } = require("./stubs/rn-inventory.js");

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

const STATUSES = new Set(["real", "partial", "loud-unsupported"]);

async function main() {
  // --- vendor public exports -------------------------------------------
  const indexSrc = fs.readFileSync(path.join(vendor, "index.js"), "utf8");
  const vendorExports = new Set();
  for (const m of indexSrc.matchAll(/^\s+get ([A-Za-z_][A-Za-z0-9_]*)\(\)/gm)) {
    vendorExports.add(m[1]);
  }
  // Runtime-only re-exports defined after the main object.
  vendorExports.add("Touchable");
  vendorExports.add("InteractionManager");

  check("every vendored RN export is classified", () => {
    const missing = [...vendorExports].filter((n) => !(n in RN_EXPORTS));
    assert.deepEqual(missing, [], "unclassified RN exports: " + missing.join(", "));
  });
  check("no stale RN export registry entries", () => {
    const stale = Object.keys(RN_EXPORTS).filter((n) => !vendorExports.has(n));
    assert.deepEqual(stale, [], "stale registry entries: " + stale.join(", "));
  });
  check("every export status is real/partial/loud-unsupported", () => {
    for (const [name, entry] of Object.entries(RN_EXPORTS)) {
      assert.ok(STATUSES.has(entry.status), name + ": bad status " + entry.status);
      if (entry.status !== "real") {
        assert.ok(entry.limits, name + ": non-real status must state limits");
      }
    }
  });

  // --- native spec names -------------------------------------------------
  const specNames = new Set();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) {
        const src = fs.readFileSync(p, "utf8");
        // Both lookup forms: getEnforcing specs AND optional get()
        // specs. Enumerating only getEnforcing missed
        // KeyboardObserver, so P0 get() returned null for it and
        // vendored Keyboard threw "`new NativeEventEmitter()`
        // requires a non-null argument" at load on the GF65
        // (Settings via ScrollView, 2026-12-27).
        for (const m of src.matchAll(
          /TurboModuleRegistry\.(?:get|getEnforcing)(?:<[^>]*>)?\(\s*'([A-Za-z0-9_]+)'/g,
        )) {
          specNames.add(m[1]);
        }
      }
    }
  };
  walk(path.join(vendor, "Libraries"));
  walk(path.join(vendor, "src"));

  check("every vendored native spec is classified", () => {
    const missing = [...specNames].filter((n) => !(n in TURBO_SPECS));
    assert.deepEqual(missing, [], "unclassified turbo specs: " + missing.join(", "));
  });
  check("every turbo spec status is valid with limits when non-real", () => {
    for (const [name, entry] of Object.entries(TURBO_SPECS)) {
      assert.ok(STATUSES.has(entry.status), name + ": bad status " + entry.status);
      if (entry.status !== "real") {
        assert.ok(entry.limits, name + ": non-real status must state limits");
      }
    }
  });

  // --- parity: app-build vs Tokrah copies byte-identical ----------------
  for (const file of [
    "unsupported.js",
    "rn-inventory.js",
    "stub-native-module.js",
    "stub-turbo-module-registry.js",
    "rn-p3.js",
    "rn-core.js",
    "rn-complete.js",
    "rn-p3-back-handler.js",
    "rn-p3-toast-android.js",
    "rn-p3-permissions-android.js",
    "rn-p3-components.js",
    "rn-p3-drawer-layout.js",
    "rn-p3-progress-bar.js",
    "rn-p3-input-accessory.js",
    "rn-virtual.js",
    "stub-expo-updates.js",
  ]) {
    check("parity app-build == tokrah: " + file, () => {
      const a = fs.readFileSync(path.join(__dirname, "stubs", file));
      const b = fs.readFileSync(path.join(root, "v2/tokrah/shim", file));
      assert.ok(a.equals(b), file + " diverged between app-build and tokrah");
    });
  }

  // --- native component (codegen) inventory ------------------------------
  // Every vendored native component must classify as hosted (a
  // real SevynOS component renders it) or loud-by-design (named in
  // LOUD_NATIVE_COMPONENTS). Enumerate the actual codegen names
  // from codegenNativeComponent / NativeComponentRegistry.get /
  // createReactNativeComponentClass calls in Libraries + src
  // (specs live in src/private/components), excluding __tests__
  // fixtures — the old basename heuristic invented names that do
  // not exist (RCTModalHostView, ProgressBarAndroid) and missed
  // the real ones (ModalHostView, AndroidProgressBar, VirtualView).
  const nativeComponents = new Set();
  const walkComponents = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "__tests__") walkComponents(fp);
      } else if (e.name.endsWith(".js")) {
        const src = fs.readFileSync(fp, "utf8");
        for (const m of src.matchAll(
          /(?:codegenNativeComponent|NativeComponentRegistry\.get(?:WithFallback)?|createReactNativeComponentClass)(?:<[^>]*>)?\(\s*'([A-Za-z0-9_]+)'/g,
        )) {
          nativeComponents.add(m[1]);
        }
      }
    }
  };
  walkComponents(path.join(vendor, "Libraries"));
  walkComponents(path.join(vendor, "src"));
  const p3core = require("./stubs/rn-p3.js");
  check("vendored native components inventoried, hosted-or-loud", () => {
    assert.ok(nativeComponents.size > 0, "no native components found");
    const unclassified = [...nativeComponents].filter(
      (name) =>
        !p3core.HOST_COMPONENTS.has(name) && !(name in p3core.LOUD_NATIVE_COMPONENTS),
    );
    assert.deepEqual(
      unclassified,
      [],
      "unclassified native components: " + unclassified.join(", "),
    );
    const hostedCount = [...nativeComponents].filter((n) =>
      p3core.HOST_COMPONENTS.has(n),
    ).length;
    console.log(
      `    native components: ${nativeComponents.size} inventoried, ${hostedCount} hosted, ${nativeComponents.size - hostedCount} loud-unsupported, unclassified 0`,
    );
  });

  // --- esbuild surface parity: Tokrah vs app-build react-native.js -------
  function exportKeys(file) {
    const src = fs.readFileSync(file, "utf8");
    const start = src.indexOf("const exportsObj = {");
    const end = src.indexOf("\n};", start);
    const body = src.slice(start, end);
    const keys = new Set();
    for (const m of body.matchAll(/^  ([A-Za-z_][A-Za-z0-9_]*)(?::|,)/gm)) {
      keys.add(m[1]);
    }
    return keys;
  }
  const appBuildKeys = exportKeys(path.join(__dirname, "react-native.js"));
  const tokrahKeys = exportKeys(path.join(root, "v2/tokrah/shim/react-native.js"));
  check("esbuild exports parity tokrah == app-build (modulo documented)", () => {
    // Documented divergences: SafeAreaView/Button/BlurView are
    // app-build-only (P1-B); everything else must match exactly.
    const documented = new Set(["SafeAreaView", "Button", "BlurView"]);
    const onlyApp = [...appBuildKeys].filter(
      (k) => !tokrahKeys.has(k) && !documented.has(k),
    );
    const onlyTokrah = [...tokrahKeys].filter((k) => !appBuildKeys.has(k));
    assert.deepEqual(onlyApp, [], "app-build-only exports: " + onlyApp.join(", "));
    assert.deepEqual(onlyTokrah, [], "tokrah-only exports: " + onlyTokrah.join(", "));
  });
  check("every esbuild export is classified or a SevynOS extension", () => {
    const extensions = new Set(["BlurView", "__sevynRenderer"]);
    const unclassified = [...appBuildKeys].filter(
      (k) => !(k in RN_EXPORTS) && !extensions.has(k),
    );
    assert.deepEqual(
      unclassified,
      [],
      "unclassified esbuild exports: " + unclassified.join(", "),
    );
  });
  check("P3 exports present on esbuild surface", () => {
    for (const name of [
      "AccessibilityInfo",
      "ActionSheetIOS",
      "LayoutAnimation",
      "Vibration",
      "ToastAndroid",
      "PermissionsAndroid",
      "BackHandler",
      "I18nManager",
      "Clipboard",
      "Animated",
      "PanResponder",
      "DrawerLayoutAndroid",
      "ProgressBarAndroid",
      "InputAccessoryView",
      "KeyboardAvoidingView",
      "codegenNativeComponent",
      "codegenNativeCommands",
      "NativeComponentRegistry",
      "unstable_VirtualArray",
      "unstable_createVirtualCollectionView",
      "unstable_VirtualColumn",
      "unstable_VirtualColumnGenerator",
      "unstable_VirtualRow",
      "unstable_getScrollParent",
      "unstable_DEFAULT_INITIAL_NUM_TO_RENDER",
    ]) {
      assert.ok(appBuildKeys.has(name), name + " missing from app-build exports");
      assert.ok(tokrahKeys.has(name), name + " missing from tokrah exports");
    }
  });
  check("real/partial registry entries state real limits", () => {
    for (const [name, entry] of Object.entries(RN_EXPORTS)) {
      if (entry.status !== "loud-unsupported") {
        assert.ok(
          !/no real SevynOS implementation yet/.test(entry.limits || ""),
          name + ": " + entry.status + " but limits claim no implementation",
        );
      }
    }
  });


  // --- Wave C: exports-presence + boilerplate ban + parity partition ---
  // The 98/0 failure mode: classified exports that did not exist on
  // the default path, and boilerplate limits hiding partials.
  check("every classified RN export exists in both exportsObj copies", () => {
    for (const [label, keys] of [["app-build", appBuildKeys], ["tokrah", tokrahKeys]]) {
      const missing = Object.keys(RN_EXPORTS).filter((n) => !keys.has(n));
      assert.deepEqual(missing, [], label + " missing exports: " + missing.join(", "));
    }
  });
  check("no boilerplate limits (specific limits or it is not classified)", () => {
    for (const [name, entry] of Object.entries({ ...RN_EXPORTS, ...TURBO_SPECS })) {
      assert.ok(!/semantic probes in conformance tests/.test(entry.limits || ""),
        name + ": boilerplate limits banned (Wave C)");
      assert.ok((entry.limits || "").length > 20, name + ": limits too thin");
    }
  });
  check("behavior-parity partition covers every export/spec exactly once", () => {
    const partition = (all, parity, label) => {
      const seen = new Set();
      for (const bucket of ["real", "loud"]) {
        for (const n of parity[bucket]) {
          assert.ok(n in all, label + " parity " + bucket + " unknown: " + n);
          assert.ok(!seen.has(n), label + " parity duplicate: " + n);
          seen.add(n);
        }
      }
      return { real: parity.real.length, loud: parity.loud.length,
        partial: Object.keys(all).length - seen.size };
    };
    const rn = partition(RN_EXPORTS, RN_PARITY, "RN");
    const turbo = partition(TURBO_SPECS, TURBO_PARITY, "turbo");
    console.log(`    behavior parity RN ${JSON.stringify(rn)}, turbo ${JSON.stringify(turbo)}`);
    assert.ok(rn.real > 0 && turbo.loud > 0);
  });
  check("UTFSequence constants present in both copies (behavior)", () => {
    for (const file of [path.join(__dirname, "react-native.js"),
      path.join(root, "v2/tokrah/shim/react-native.js")]) {
      const src = fs.readFileSync(file, "utf8");
      assert.ok(src.includes('BOM: "\\ufeff"'), file + " UTFSequence BOM");
      assert.ok(src.includes("Object.freeze"), file + " UTFSequence frozen");
      assert.ok(/^  UTFSequence,$/m.test(src), file + " UTFSequence exported");
    }
  });

  // --- runtime semantics (app-build copy) --------------------------------
  delete globalThis.Sevyn;
  const Turbo = require("./stubs/stub-turbo-module-registry.js");
  const Native = require("./stubs/stub-native-module.js");

  check("unclassified turbo get() is null (real RN semantics)", () => {
    assert.equal(Turbo.get("TotallyUnclassifiedModule"), null);
  });
  check("unclassified turbo getEnforcing() throws loudly", () => {
    assert.throws(
      () => Turbo.getEnforcing("TotallyUnclassifiedModule"),
      (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED" && /unclassified/.test(e.message),
    );
  });
  await checkAsync("classified loud turbo call rejects, never fake success", async () => {
    await assert.rejects(
      () => Turbo.getEnforcing("DevMenu").show(),
      (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
    );
  });
  await checkAsync("app-build NativeModules unknown call rejects (S1 port)", async () => {
    await assert.rejects(
      () => Native.default.SomeNativeModule.doThing(),
      (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
    );
  });
  check("money/auth native call hard-throws synchronously", () => {
    assert.throws(
      () => Native.default.StripeModule.confirmPayment(),
      (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
    );
  });
  check("listener registration stays a subscription, not a crash", () => {
    assert.equal(typeof Turbo.getEnforcing("DevMenu").addListener().remove, "function");
  });
  check("optional get() spec returns null, vendor fallback runs", () => {
    assert.ok(Turbo.get("BlobModule") !== null, "BlobModule real store (final-4)");
    // P3: AccessibilityInfo is provided for real now, not null.
    assert.ok(Turbo.get("AccessibilityInfo") !== null);
    assert.ok(Turbo.get("AccessibilityManager") !== null);
    assert.ok(Turbo.get("I18nManager") !== null);
  });
  check("KeyboardObserver is a real non-null emitter module (Settings crash)", () => {
    const mod = Turbo.get("KeyboardObserver");
    assert.ok(mod != null, "KeyboardObserver must not be null on 'ios'");
    assert.equal(typeof mod.addListener, "function");
    assert.equal(typeof mod.removeListeners, "function");
    assert.equal(Turbo.get("KeyboardObserver"), mod, "singleton across get()");
  });
  check("eager getEnforcing specs are never loud-unsupported (Tokrah build44/45)", () => {
    // Vendored code getEnforcing()s these at import/setup, before
    // error handling: loud here = silent startup death for every
    // Fabric bundle importing the surface. Keep this list growing
    // whenever a new eager spec is found.
    const eager = [
      "SourceCode",
      "ExceptionsManager",
      "NativePerformanceCxx",
      "FileReaderModule",
      "ImageStoreManager",
      "ImageEditingManager",
      "SegmentFetcher",
    ];
    for (const name of eager) {
      assert.notEqual(
        TURBO_SPECS[name].status,
        "loud-unsupported",
        name + " is eager-reachable and must not be loud-unsupported",
      );
      assert.ok(Turbo.getEnforcing(name), name + " must resolve");
    }
  });
  await checkAsync(
    "KeyboardObserver emits keyboard events from host signal",
    async () => {
      const events = [];
      globalThis.__rctDeviceEventEmitter = {
        emit: (type, event) => events.push([type, event]),
      };
      globalThis.Sevyn = {
        width: 1200,
        height: 800,
        keyboardVisible: false,
        keyboardHeight: 0,
      };
      const mod = Turbo.get("KeyboardObserver");
      mod.addListener("keyboardDidShow");
      try {
        globalThis.Sevyn.keyboardVisible = true;
        globalThis.Sevyn.keyboardHeight = 300;
        await new Promise((r) => setTimeout(r, 600));
        assert.deepEqual(
          events.map(([t]) => t),
          [
            "keyboardWillChangeFrame",
            "keyboardWillShow",
            "keyboardDidShow",
            "keyboardDidChangeFrame",
          ],
        );
        assert.equal(events[2][1].endCoordinates.height, 300);
        globalThis.Sevyn.keyboardVisible = false;
        globalThis.Sevyn.keyboardHeight = 0;
        await new Promise((r) => setTimeout(r, 600));
        assert.deepEqual(
          events.map(([t]) => t),
          [
            "keyboardWillChangeFrame",
            "keyboardWillShow",
            "keyboardDidShow",
            "keyboardDidChangeFrame",
            "keyboardWillChangeFrame",
            "keyboardWillHide",
            "keyboardDidHide",
            "keyboardDidChangeFrame",
          ],
        );
      } finally {
        mod.removeListeners(1);
        delete globalThis.Sevyn;
        delete globalThis.__rctDeviceEventEmitter;
      }
    },
  );
  check("P3 turbo specs are real modules with spec shapes", () => {
    const vibration = Turbo.getEnforcing("Vibration");
    assert.equal(typeof vibration.vibrate, "function");
    assert.equal(typeof vibration.vibrateByPattern, "function");
    assert.equal(typeof vibration.cancel, "function");
    const toast = Turbo.getEnforcing("ToastAndroid");
    assert.deepEqual(toast.getConstants(), {
      SHORT: 0,
      LONG: 1,
      TOP: 48,
      BOTTOM: 80,
      CENTER: 17,
    });
    assert.equal(typeof toast.show, "function");
    const a11y = Turbo.get("AccessibilityInfo");
    assert.equal(typeof a11y.isTouchExplorationEnabled, "function");
    assert.equal(typeof a11y.announceForAccessibility, "function");
    const manager = Turbo.get("AccessibilityManager");
    assert.equal(typeof manager.getCurrentVoiceOverState, "function");
    const i18n = Turbo.get("I18nManager");
    assert.equal(typeof i18n.getConstants().isRTL, "boolean");
    const deviceEvents = Turbo.get("DeviceEventManager");
    assert.equal(typeof deviceEvents.invokeDefaultBackPressHandler, "function");
  });
  await checkAsync("P3 PermissionsAndroid maps manifest grants", async () => {
    globalThis.Sevyn = {
      hasPermission: (name) => name === "camera" || name === "location",
    };
    try {
      const perms = Turbo.getEnforcing("NativePermissionsAndroid");
      assert.equal(await perms.checkPermission("android.permission.CAMERA"), true);
      assert.equal(await perms.checkPermission("android.permission.RECORD_AUDIO"), false);
      assert.equal(
        await perms.requestPermission("android.permission.ACCESS_FINE_LOCATION"),
        "granted",
      );
      assert.equal(
        await perms.requestPermission("android.permission.SEND_SMS"),
        "never_ask_again",
      );
      assert.deepEqual(
        await perms.requestMultiplePermissions([
          "android.permission.CAMERA",
          "android.permission.SEND_SMS",
        ]),
        {
          "android.permission.CAMERA": "granted",
          "android.permission.SEND_SMS": "never_ask_again",
        },
      );
    } finally {
      delete globalThis.Sevyn;
    }
  });

  check("classified partial Dimensions constants still answer", () => {
    const dims = Turbo.getEnforcing("NativeDeviceInfo").getConstants().Dimensions;
    assert.ok(dims.window.width > 0 && dims.window.height > 0);
  });

  // Track 2: SettingsManager / StatusBarManager / DeviceEventManager
  check("Track 2 StatusBarManager native spec forwards to shell channel", () => {
    const status = {};
    const events = [];
    globalThis.__rctDeviceEventEmitter = {
      emit: (type, event) => events.push([type, event]),
    };
    globalThis.Sevyn = {
      width: 400,
      height: 800,
      statusBarHeight: 24,
      setStatus: (k, v) => {
        status[k] = v;
      },
    };
    try {
      const mod = Turbo.getEnforcing("StatusBarManager");
      assert.equal(Turbo.getEnforcing("StatusBarManager"), mod, "singleton");
      assert.equal(mod.getConstants().HEIGHT, 24);
      let got = null;
      mod.getHeight((r) => {
        got = r.height;
      });
      assert.equal(got, 24);
      mod.setStyle("dark-content", true);
      assert.equal(status["statusBar.barStyle"], "dark-content");
      assert.throws(() => mod.setStyle("neon"), /unknown style/);
      mod.setColor("#112233", false);
      mod.setTranslucent(true);
      assert.equal(status["statusBar.backgroundColor"], "#112233");
      assert.equal(status["statusBar.translucent"], "true");
      mod.setHidden(true, "fade");
      assert.equal(status["statusBar.hidden"], "true");
      assert.equal(mod.getConstants().HEIGHT, 0, "hidden height 0");
      assert.ok(
        events.some(
          ([t, e]) => t === "statusBarFrameDidChange" && e.frame.height === 0,
        ),
        "frame change emitted on hide",
      );
      mod.setHidden(false, "none");
      mod.setStyle("default", false);
      assert.equal(mod.getConstants().HEIGHT, 24);
    } finally {
      delete globalThis.Sevyn;
      delete globalThis.__rctDeviceEventEmitter;
    }
  });
  check("Track 2 DeviceEventManager default back press exits", () => {
    let closed = 0;
    globalThis.Sevyn = {
      closeApp: () => {
        closed++;
        return true;
      },
    };
    try {
      const mod = Turbo.get("DeviceEventManager");
      assert.equal(Turbo.get("DeviceEventManager"), mod, "singleton");
      const sub = mod.addListener("hardwareBackPress");
      assert.equal(mod.__sevynListenerCount(), 1);
      sub.remove();
      assert.equal(mod.__sevynListenerCount(), 0);
      mod.invokeDefaultBackPressHandler();
      assert.equal(closed, 1);
    } finally {
      delete globalThis.Sevyn;
    }
  });
  check("Track 2 SettingsManager shared persisted defaults database", () => {
    const files = {};
    const events = [];
    globalThis.__rctDeviceEventEmitter = {
      emit: (type, event) => events.push([type, event]),
    };
    globalThis.Sevyn = {
      appFileRead: (name) => files[name] || null,
      appFileWrite: (name, raw) => {
        files[name] = raw;
      },
      settingsDefaults: { track2Default: "seeded", track2Volume: 1 },
    };
    try {
      const mod = Turbo.getEnforcing("SettingsManager");
      assert.equal(mod.getConstants().settings.track2Default, "seeded");
      mod.setValues({ track2Volume: 7 });
      assert.equal(mod.getConstants().settings.track2Volume, 7);
      assert.ok(
        events.some(
          ([t, e]) => t === "settingsUpdated" && e.track2Volume === 7,
        ),
        "settingsUpdated observation emitted",
      );
      // Shared store: a fresh rn-complete instance (the Settings
      // export surface) sees the turbo-spec write.
      const c = require("./stubs/rn-complete.js").createRnComplete({});
      assert.equal(c.Settings.get("track2Volume"), 7);
      mod.deleteValues(["track2Volume"]);
      // Registered-default semantics: deleting the stored value
      // falls back to the host default, it does not resurrect 7.
      assert.equal(mod.getConstants().settings.track2Volume, 1);
      assert.equal(c.Settings.get("track2Volume"), 1);
      assert.equal(
        "track2Volume" in JSON.parse(files["rn-settings.json"]),
        false,
        "delete persisted",
      );
    } finally {
      delete globalThis.Sevyn;
      delete globalThis.__rctDeviceEventEmitter;
    }
  });
  await checkAsync(
    "Track 2 KeyboardObserver height change is frame-change only",
    async () => {
      const events = [];
      globalThis.__rctDeviceEventEmitter = {
        emit: (type, event) => events.push([type, event]),
      };
      globalThis.Sevyn = {
        width: 1200,
        height: 800,
        keyboardVisible: true,
        keyboardHeight: 300,
      };
      const mod = Turbo.get("KeyboardObserver");
      mod.addListener("keyboardDidChangeFrame");
      try {
        globalThis.Sevyn.keyboardHeight = 360;
        await new Promise((r) => setTimeout(r, 600));
        assert.deepEqual(
          events.map(([t]) => t),
          ["keyboardWillChangeFrame", "keyboardDidChangeFrame"],
        );
        assert.equal(events[0][1].startCoordinates.height, 300);
        assert.equal(events[0][1].endCoordinates.height, 360);
      } finally {
        mod.removeListeners(1);
        delete globalThis.Sevyn;
        delete globalThis.__rctDeviceEventEmitter;
      }
    },
  );

  const counts = {};
  for (const e of Object.values(RN_EXPORTS))
    counts[e.status] = (counts[e.status] || 0) + 1;
  console.log(
    `\n${passed} passed — RN status counts (NOT parity) ${JSON.stringify(counts)}, turbo specs ${Object.keys(TURBO_SPECS).length} classified, unclassified 0`,
  );
}

main().catch((e) => {
  console.error("FAIL - " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
