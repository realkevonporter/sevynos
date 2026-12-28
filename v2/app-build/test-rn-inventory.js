"use strict";
// P0 RN conformance inventory gate (2026-12-27).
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
const { RN_EXPORTS, TURBO_SPECS } = require("./stubs/rn-inventory.js");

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
  ]) {
    check("parity app-build == tokrah: " + file, () => {
      const a = fs.readFileSync(path.join(__dirname, "stubs", file));
      const b = fs.readFileSync(path.join(root, "v2/tokrah/shim", file));
      assert.ok(a.equals(b), file + " diverged between app-build and tokrah");
    });
  }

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
      () => Turbo.getEnforcing("Vibration").vibrate(),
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
    assert.equal(typeof Turbo.getEnforcing("Vibration").addListener().remove, "function");
  });
  check("optional get() spec returns null, vendor fallback runs", () => {
    assert.equal(Turbo.get("BlobModule"), null);
    assert.equal(Turbo.get("AccessibilityInfo"), null);
  });
  check("KeyboardObserver is a real non-null emitter module (Settings crash)", () => {
    const mod = Turbo.get("KeyboardObserver");
    assert.ok(mod != null, "KeyboardObserver must not be null on 'ios'");
    assert.equal(typeof mod.addListener, "function");
    assert.equal(typeof mod.removeListeners, "function");
    assert.equal(Turbo.get("KeyboardObserver"), mod, "singleton across get()");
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
          ["keyboardWillShow", "keyboardDidShow"],
        );
        assert.equal(events[1][1].endCoordinates.height, 300);
        globalThis.Sevyn.keyboardVisible = false;
        globalThis.Sevyn.keyboardHeight = 0;
        await new Promise((r) => setTimeout(r, 600));
        assert.deepEqual(
          events.map(([t]) => t),
          ["keyboardWillShow", "keyboardDidShow", "keyboardWillHide", "keyboardDidHide"],
        );
      } finally {
        mod.removeListeners(1);
        delete globalThis.Sevyn;
        delete globalThis.__rctDeviceEventEmitter;
      }
    },
  );
  check("classified partial Dimensions constants still answer", () => {
    const dims = Turbo.getEnforcing("NativeDeviceInfo").getConstants().Dimensions;
    assert.ok(dims.window.width > 0 && dims.window.height > 0);
  });

  const counts = {};
  for (const e of Object.values(RN_EXPORTS))
    counts[e.status] = (counts[e.status] || 0) + 1;
  console.log(
    `\n${passed} passed — RN exports ${JSON.stringify(counts)}, turbo specs ${Object.keys(TURBO_SPECS).length} classified, unclassified 0`,
  );
}

main().catch((e) => {
  console.error("FAIL - " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
