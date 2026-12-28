"use strict";
// Node test for stub-turbo-module-registry.js (clipboard fix 4c).
// Run: node test-stub-turbo-module-registry.js   (from v2/app-build/stubs)
// No dependencies: the stub is plain CommonJS, and the "host" here is a
// fake Sevyn global backed by an in-memory string — the same shape as
// the real host's Sevyn.getTurboModule("Clipboard")
// (sevyn-rn-host.cc installSevyn), whose getString/setString read and
// write the same TextClipboard / Wayland selection as
// Sevyn.clipboardRead/Write. The vendored Clipboard.js is a
// pass-through (getString() returns NativeClipboard.getString(),
// setString(content) calls NativeClipboard.setString(content)), so
// proving the stub module proves the standard RN Clipboard API up to
// the host. The same file is copied to v2/tokrah/shim/ — this test
// loads the app-build copy; the two must stay byte-identical.
const assert = require("node:assert/strict");

const registry = require("./stub-turbo-module-registry");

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

// Fake host: getTurboModule("Clipboard") returns a module whose
// getString/setString share one in-memory string with
// clipboardRead/clipboardWrite — exactly the sharing the real host
// has (both read the same TextClipboard / Wayland selection).
// W5: getTurboModule("NativeAnimatedModule") returns a fake
// AnimatedModule whose methods record their calls (the real host
// returns Meta's AnimatedModule HostObject; the stub passes it
// through as-is), and
// getTurboModule("NativeReactNativeFeatureFlagsCxx") returns a fake
// flags object with the two W5 flags true.
// Fix 2: getTurboModule("NativeDOMCxx") returns a fake NativeDOM
// whose getParentNode records its calls (the real host returns
// Meta's NativeDOM HostObject; the stub passes it through as-is).
function makeFakeSevyn() {
  const sevyn = {
    _clipboard: "",
    _animatedCalls: [],
    _domCalls: [],
    _mapCalls: [],
    clipboardRead() {
      return sevyn._clipboard;
    },
    clipboardWrite(text) {
      sevyn._clipboard = typeof text === "string" ? text : "";
      return true;
    },
    getTurboModule(name) {
      if (name === "Clipboard") {
        return {
          getConstants: () => ({}),
          getString: () => sevyn._clipboard,
          setString: (content) => {
            sevyn._clipboard = content;
          },
        };
      }
      if (name === "NativeAnimatedModule") {
        return {
          createAnimatedNode: (...args) => {
            sevyn._animatedCalls.push(["createAnimatedNode", ...args]);
          },
          startAnimatingNode: (...args) => {
            sevyn._animatedCalls.push(["startAnimatingNode", ...args]);
          },
          finishOperationBatch: () => {
            sevyn._animatedCalls.push(["finishOperationBatch"]);
          },
        };
      }
      if (name === "NativeReactNativeFeatureFlagsCxx") {
        return {
          cxxNativeAnimatedEnabled: () => true,
          useSharedAnimatedBackend: () => true,
        };
      }
      if (name === "NativeDOMCxx") {
        // Full vendored Spec surface (the registry shape-validates
        // every required method; a getParentNode-only fake is a
        // half-built host and must fall back to optional null).
        const dom = {
          getParentNode: (node) => {
            sevyn._domCalls.push(["getParentNode", node]);
            return node && node.parent ? node.parent : null;
          },
        };
        for (const method of require("./rn-core.js").NATIVE_DOM_METHODS)
          if (!dom[method]) dom[method] = () => null;
        dom.getElementById = () => null;
        dom.linkRootNode = () => null;
        return dom;
      }
      if (name === "NativeIdleCallbacksCxx") {
        return {
          requestIdleCallback: (cb) => {
            sevyn._idleCalls = (sevyn._idleCalls || 0) + 1;
            return setTimeout(
              () => cb({ didTimeout: false, timeRemaining: () => 50 }),
              0,
            );
          },
          cancelIdleCallback: (id) => clearTimeout(id),
        };
      }
      if (name === "NativeMicrotasksCxx") {
        return {
          queueMicrotask: (cb) => {
            sevyn._microCalls = (sevyn._microCalls || 0) + 1;
            queueMicrotask(cb);
          },
        };
      }
      if (name === "SevynMaps") {
        // Sevyn Maps S5: the host commands module (tag-first,
        // synchronous). Records calls; getCamera answers the last
        // setCamera so the round-trip is assertable.
        return {
          setCamera: (tag, latitude, longitude, zoom, bearing, pitch) => {
            sevyn._mapCalls.push(["setCamera", tag, latitude, longitude, zoom]);
            sevyn._mapCamera = { latitude, longitude, zoom, bearing, pitch };
            return true;
          },
          setMarkers: (tag, markers) => {
            sevyn._mapCalls.push(["setMarkers", tag, markers.length]);
            return true;
          },
          setRoute: (tag, points, color, width) => {
            sevyn._mapCalls.push(["setRoute", tag, points.length, color, width]);
            return true;
          },
          getCamera: (tag) => {
            sevyn._mapCalls.push(["getCamera", tag]);
            return sevyn._mapCamera || null;
          },
          coordinateForPoint: (tag, x, y) => ({ latitude: y, longitude: x }),
          pointForCoordinate: (tag, latitude, longitude) => ({
            x: longitude,
            y: latitude,
          }),
        };
      }
      return undefined;
    },
  };
  return sevyn;
}

async function main() {
  // --- with a host -------------------------------------------------------
  const sevyn = makeFakeSevyn();
  globalThis.Sevyn = sevyn;
  const Clipboard = registry.getEnforcing("Clipboard");

  await checkAsync("Clipboard.setString/getString round-trips", async () => {
    Clipboard.setString("hello clipboard");
    assert.equal(await Clipboard.getString(), "hello clipboard");
  });
  await checkAsync("Clipboard round-trips unicode + newlines", async () => {
    Clipboard.setString("héllo\nwörld 🌍");
    assert.equal(await Clipboard.getString(), "héllo\nwörld 🌍");
  });
  await checkAsync("Clipboard round-trips the empty string", async () => {
    Clipboard.setString("");
    assert.equal(await Clipboard.getString(), "");
  });
  await checkAsync("Clipboard.getString returns a real Promise<string>", async () => {
    const p = Clipboard.getString();
    assert.ok(p instanceof Promise);
    assert.equal(typeof (await p), "string");
  });
  check("Clipboard.getConstants returns {}", () => {
    assert.deepEqual(Clipboard.getConstants(), {});
  });
  await checkAsync(
    "Clipboard round-trips with Sevyn.clipboardWrite (TextInput path)",
    async () => {
      sevyn.clipboardWrite("written by the renderer path");
      assert.equal(await Clipboard.getString(), "written by the renderer path");
      Clipboard.setString("written by the Clipboard API");
      assert.equal(sevyn.clipboardRead(), "written by the Clipboard API");
    },
  );
  check("registry.get('Clipboard') returns the real module too", () => {
    const viaGet = registry.get("Clipboard");
    viaGet.setString("via get()");
    assert.equal(sevyn.clipboardRead(), "via get()");
  });

  // --- W5: native Animated pass-through ----------------------------------
  check("NativeAnimatedModule passes through as-is", () => {
    const animated = registry.getEnforcing("NativeAnimatedModule");
    assert.equal(typeof animated.createAnimatedNode, "function");
    assert.equal(typeof animated.startAnimatingNode, "function");
    assert.equal(typeof animated.finishOperationBatch, "function");
    animated.createAnimatedNode(1, { type: "value", value: 0 });
    animated.startAnimatingNode(1, 1, { type: "timing" }, () => {});
    animated.finishOperationBatch();
    assert.deepEqual(sevyn._animatedCalls[0][0], "createAnimatedNode");
    assert.deepEqual(sevyn._animatedCalls[1][0], "startAnimatingNode");
    assert.deepEqual(sevyn._animatedCalls[2][0], "finishOperationBatch");
  });
  check("NativeAnimatedModule resolves via get() too", () => {
    const animated = registry.get("NativeAnimatedModule");
    assert.equal(typeof animated.createAnimatedNode, "function");
  });
  check("NativeReactNativeFeatureFlagsCxx host values merge over defaults", () => {
    const flags = registry.getEnforcing("NativeReactNativeFeatureFlagsCxx");
    assert.equal(flags.cxxNativeAnimatedEnabled(), true);
    assert.equal(flags.useSharedAnimatedBackend(), true);
    // Full 88-getter surface even though the fake host carries two.
    assert.equal(Object.keys(flags).length, 88);
    assert.equal(flags.enableBridgelessArchitecture(), true);
    assert.equal(flags.preparedTextCacheSize(), 200);
    assert.equal(flags.commonTestFlagWithoutNativeImplementation(), false);
  });
  await checkAsync("host NativeIdleCallbacks/NativeMicrotasks pass through", async () => {
    const idle = registry.getEnforcing("NativeIdleCallbacksCxx");
    const deadline = await new Promise((resolve) => idle.requestIdleCallback(resolve));
    assert.equal(deadline.didTimeout, false);
    assert.equal(sevyn._idleCalls, 1);
    const micro = registry.getEnforcing("NativeMicrotasksCxx");
    const order = [];
    setTimeout(() => order.push("timer"), 0);
    micro.queueMicrotask(() => order.push("micro"));
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(order, ["micro", "timer"]);
    assert.equal(sevyn._microCalls, 1);
  });
  check("half-built NativeDOMCxx falls back to optional null", () => {
    globalThis.Sevyn = {
      getTurboModule: (name) =>
        name === "NativeDOMCxx" ? { getParentNode: () => null } : undefined,
    };
    assert.equal(registry.get("NativeDOMCxx"), null);
    globalThis.Sevyn = sevyn;
  });

  // --- Fix 2: real NativeDOM pass-through -------------------------------
  check("NativeDOMCxx passes through as-is", () => {
    const dom = registry.getEnforcing("NativeDOMCxx");
    assert.equal(typeof dom.getParentNode, "function");
    const child = { parent: { tag: 7 } };
    assert.equal(dom.getParentNode(child).tag, 7);
    assert.deepEqual(sevyn._domCalls[0][0], "getParentNode");
  });
  check("NativeDOMCxx resolves via get() too", () => {
    const dom = registry.get("NativeDOMCxx");
    assert.equal(typeof dom.getParentNode, "function");
  });

  // --- Sevyn Maps S5/S6: SevynMaps pass-through -----------------------------
  check("SevynMaps passes through with the full shape", () => {
    const maps = registry.getEnforcing("SevynMaps");
    assert.equal(typeof maps.setCamera, "function");
    assert.equal(typeof maps.setMarkers, "function");
    assert.equal(typeof maps.getCamera, "function");
    assert.equal(maps.setCamera(7, 17.98, -76.79, 12, 0, 0), true);
    assert.equal(maps.setMarkers(7, [{ id: "a" }, { id: "b" }]), true);
    assert.equal(maps.setRoute(7, [{ latitude: 1, longitude: 2 }], 0x0a84ffff, 6), true);
    assert.deepEqual(maps.getCamera(7), {
      latitude: 17.98,
      longitude: -76.79,
      zoom: 12,
      bearing: 0,
      pitch: 0,
    });
    assert.deepEqual(maps.coordinateForPoint(7, -76.79, 17.98), {
      latitude: 17.98,
      longitude: -76.79,
    });
    assert.deepEqual(sevyn._mapCalls[0], ["setCamera", 7, 17.98, -76.79, 12]);
  });
  await checkAsync("half-built SevynMaps falls back to loud unsupported", async () => {
    globalThis.Sevyn = {
      getTurboModule: (name) =>
        name === "SevynMaps" ? { setCamera: () => true } : undefined,
    };
    const maps = registry.getEnforcing("SevynMaps");
    // Classified partial: method calls reject loudly, never fake
    // success; the half-built host object would have returned true.
    await assert.rejects(
      () => maps.setCamera(7, 0, 0, 0, 0, 0),
      (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
    );
    globalThis.Sevyn = sevyn;
  });

  // --- ImageLoader: host probe primitives shaped into the spec --------
  await checkAsync(
    "ImageLoader getSize/prefetch/queryCache over host probe",
    async () => {
      let polls = 0;
      const probeHeaders = [];
      globalThis.Sevyn = {
        getTurboModule: (name) =>
          name === "ImageLoader"
            ? {
                startImageProbe: (uri, headers) => {
                  probeHeaders.push(headers);
                  return uri.includes("bad") ? 2 : 1;
                },
                pollImageProbe: (id) => {
                  polls++;
                  if (id === 2) return { state: "error", error: "decode failed" };
                  return polls < 2
                    ? { state: "pending" }
                    : { state: "ok", width: 64, height: 48 };
                },
                imageCacheState: (uri) => (uri.includes("cached") ? "disk" : ""),
              }
            : undefined,
      };
      const loader = registry.getEnforcing("ImageLoader");
      assert.deepEqual(await loader.getSize("file:///a.png"), [64, 48]);
      assert.deepEqual(await loader.getSizeWithHeaders("file:///a.png", {}), {
        width: 64,
        height: 48,
      });
      assert.equal(await loader.prefetchImage("https://x.test/a.png"), true);
      await loader.getSizeWithHeaders("https://x.test/a.png", {
        Authorization: "Bearer test",
      });
      await loader.prefetchImage("https://x.test/b.png", { "X-Test": "1" });
      assert.ok(
        probeHeaders.some((h) => h && h.Authorization === "Bearer test"),
        "getSizeWithHeaders forwards headers to host probe",
      );
      assert.ok(
        probeHeaders.some((h) => h && h["X-Test"] === "1"),
        "prefetchImage forwards headers to host probe",
      );
      await assert.rejects(() => loader.getSize("file:///bad.png"), /decode failed/);
      assert.deepEqual(
        await loader.queryCache(["https://x.test/cached.png", "file:///a.png"]),
        { "https://x.test/cached.png": "disk" },
      );
      globalThis.Sevyn = sevyn;
    },
  );

  // --- without a host: loud unsupported, never fake success (P0) --------
  delete globalThis.Sevyn;
  await checkAsync("no host: Clipboard in-process round-trip, warned", async () => {
    const noHost = registry.getEnforcing("Clipboard");
    noHost.setString("hello");
    assert.equal(await noHost.getString(), "hello");
  });

  // --- old host (no getTurboModule): loud unsupported -------------------
  let oldClip = "";
  globalThis.Sevyn = {
    clipboardRead: () => oldClip,
    clipboardWrite: (t) => {
      oldClip = t;
      return true;
    },
  };
  await checkAsync("host without getTurboModule: Clipboard host verbs", async () => {
    const oldHost = registry.getEnforcing("Clipboard");
    oldHost.setString("hello");
    assert.equal(await oldHost.getString(), "hello");
  });

  // --- host that does not provide Clipboard: in-process fallback --------
  globalThis.Sevyn = { getTurboModule: () => undefined };
  await checkAsync("host without Clipboard: in-process fallback", async () => {
    const missing = registry.getEnforcing("Clipboard");
    missing.setString("fallback");
    assert.equal(await missing.getString(), "fallback");
  });

  // --- other modules are untouched by the host lookup --------------------
  globalThis.Sevyn = sevyn;
  check("classified partial keeps Dimensions; unclassified is null/throws", () => {
    const deviceInfo = registry.getEnforcing("NativeDeviceInfo");
    assert.equal(
      deviceInfo.getConstants().Dimensions.window.width,
      800,
      "Dimensions getConstants answer unchanged",
    );
    assert.equal(registry.get("AnythingElse"), null);
    assert.throws(
      () => registry.getEnforcing("AnythingElse"),
      (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED" && /unclassified/.test(e.message),
    );
  });

  // --- Appearance: real module, light default, override honoured -------
  check("Appearance getColorScheme defaults to light, never undefined", () => {
    const appearance = registry.getEnforcing("Appearance");
    assert.equal(appearance.getColorScheme(), "light");
    assert.equal(appearance.getConstants().colorScheme, "light");
    appearance.addListener("appearanceChanged");
    appearance.removeListeners(1);
  });
  check("Appearance dark override + auto reset", () => {
    const appearance = registry.get("Appearance");
    appearance.setColorScheme("dark");
    assert.equal(registry.getEnforcing("Appearance").getColorScheme(), "dark");
    appearance.setColorScheme("auto");
    assert.equal(appearance.getColorScheme(), "light");
  });
  check("NativeModules.Appearance agrees", () => {
    const nativeModule = require("./stub-native-module");
    assert.equal(nativeModule.default.Appearance.getColorScheme(), "light");
    nativeModule.default.Appearance.setColorScheme("dark");
    assert.equal(registry.get("Appearance").getColorScheme(), "dark");
    nativeModule.default.Appearance.setColorScheme("unspecified");
    assert.equal(nativeModule.default.Appearance.getColorScheme(), "light");
  });

  // --- SourceCode/ExceptionsManager: eager getEnforcing at load -------
  // Vendored resolveAssetSource (via Image) and the fatal-error
  // handler getEnforcing these at module load; loud-unsupported
  // killed Tokrah build44 at startup with a double fault.
  check("SourceCode getConstants scriptURL non-http", () => {
    const sc = registry.getEnforcing("SourceCode");
    const url = sc.getConstants().scriptURL;
    assert.equal(typeof url, "string");
    assert.ok(!/^https?:/.test(url), "no fake dev server: " + url);
  });
  check("ExceptionsManager reports without throwing", () => {
    const em = registry.getEnforcing("ExceptionsManager");
    em.reportException({
      message: "boom",
      stack: [{ methodName: "f", file: "a.js", lineNumber: 1, column: 2 }],
      id: 1,
      isFatal: true,
    });
    em.reportFatalException("boom", [], 2);
    em.reportSoftException("soft", [], 3);
    em.dismissRedbox();
  });

  // --- Eager-loud specs: NativePerformanceCxx et al. (build45) -------
  // setUpPerformance getEnforcing()s NativePerformanceCxx before
  // error handling; loud there silently killed Tokrah build45.
  check("NativePerformanceCxx now/timeOrigin/mark/measure/entries", () => {
    const perf = registry.getEnforcing("NativePerformanceCxx");
    assert.equal(typeof perf.now(), "number");
    assert.ok(perf.now() >= 0);
    assert.equal(typeof perf.timeOrigin(), "number");
    perf.clearMarks();
    perf.clearMeasures();
    perf.reportMark("tokrah-test-mark", perf.now());
    perf.reportMeasure("tokrah-test-measure", 0, 5);
    assert.equal(typeof perf.getMarkTime("tokrah-test-mark"), "number");
    assert.equal(perf.getMarkTime("tokrah-test-absent"), null);
    assert.ok(perf.getEntriesByName("tokrah-test-measure", 2)[0].duration === 5);
    assert.ok(perf.getEntriesByType(1).length >= 1);
    assert.deepEqual(perf.getSupportedPerformanceEntryTypes(), [1, 2]);
    assert.deepEqual(perf.getEventCounts(), []);
    assert.deepEqual(perf.getSimpleMemoryInfo(), {});
    perf.clearMarks("tokrah-test-mark");
    assert.equal(perf.getMarkTime("tokrah-test-mark"), null);
  });
  await checkAsync("NativePerformanceCxx observer buffered + live", async () => {
    const perf = registry.getEnforcing("NativePerformanceCxx");
    perf.reportMark("tokrah-buffered", perf.now());
    let fired = 0;
    const handle = perf.createObserver(() => {
      fired++;
    });
    perf.observe(handle, { type: 1, buffered: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(fired >= 1, "buffered observer fired");
    const records = perf.takeRecords(handle, true);
    assert.ok(records.some((e) => e.name === "tokrah-buffered"));
    perf.reportMark("tokrah-live", perf.now());
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(perf.takeRecords(handle, true).some((e) => e.name === "tokrah-live"));
    assert.equal(perf.getDroppedEntriesCount(handle), 0);
    perf.disconnect(handle);
    perf.reportMark("tokrah-after-disconnect", perf.now());
    assert.deepEqual(perf.takeRecords(handle, true), []);
  });
  await checkAsync("FileReaderModule readAsText/readAsDataURL", async () => {
    const fr = registry.getEnforcing("FileReaderModule");
    const bytes = new Uint8Array([104, 105]);
    assert.equal(await fr.readAsText({ _bytes: bytes }, "utf-8"), "hi");
    assert.equal(
      await fr.readAsDataURL({ _bytes: bytes, type: "text/plain" }),
      "data:text/plain;base64,aGk=",
    );
    await assert.rejects(
      fr.readAsText({ blobId: "x", offset: 0, size: 2 }, "utf-8"),
      /unsupported/i,
    );
  });
  check("ImageStoreManager round-trip + unknown tag error", () => {
    const store = registry.getEnforcing("ImageStoreManager");
    let uri = null;
    store.addImageFromBase64(
      "aGk=",
      (u) => {
        uri = u;
      },
      (e) => assert.fail(e.message),
    );
    assert.ok(uri);
    store.hasImageForTag(uri, (has) => assert.equal(has, true));
    store.getBase64ForTag(
      uri,
      (b64) => assert.equal(b64, "aGk="),
      (e) => assert.fail(e.message),
    );
    store.getBase64ForTag(
      "sevyn-image-store://absent",
      () => assert.fail("unknown tag must error"),
      (e) => assert.ok(e.message),
    );
    store.removeImageForTag(uri);
    store.hasImageForTag(uri, (has) => assert.equal(has, false));
  });
  await checkAsync("ImageEditingManager crop error is callback, not throw", async () => {
    const editing = registry.getEnforcing("ImageEditingManager");
    const message = await new Promise((resolve) => {
      editing.cropImage(
        "data:image/png;base64,aGk=",
        { offset: { x: 0, y: 0 }, size: { width: 1, height: 1 } },
        () => resolve("unexpected-success"),
        (e) => resolve(String(e)),
      );
    });
    assert.ok(message !== "unexpected-success", message);
  });
  check("SegmentFetcher callbacks loud error, never throws/fakes", () => {
    const fetcher = registry.getEnforcing("SegmentFetcher");
    let err = null;
    fetcher.fetchSegment(7, {}, (e) => {
      err = e;
    });
    assert.equal(err && err.code, "ERR_SEVYNOS_UNSUPPORTED");
  });

  console.log(`\n${passed} passed`);
}

main().catch((e) => {
  console.error("FAIL - " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
