// SevynOS — Metro config for building user apps against the real
// react-native 0.88.1 package (B0/W4).
//
// The app entry lives in an arbitrary source dir; the toolchain
// (this file's dir), the vendored react-native package, and the app
// source are joined by watchFolders. `react-native` resolves to the
// vendored copy — never to an npm install (there is none: the
// toolchain's package.json deliberately has no react-native dep, so
// the vendored tree is the single canonical copy).
//
// What is real vs substituted (the honest boundary — B1 owns the
// rest): the real package provides the non-component surface
// (StyleSheet, Dimensions, Platform, Easing, ...) and Metro's Babel
// transform strips its Flow annotations. The host components
// (View/Text/Image/Pressable/ScrollView/TextInput/SafeAreaView/
// Button/FlatList/SectionList/VirtualizedList/Modal) resolve to the
// shim's implementations via rn/*.js adapters — the real ones are
// Fabric components and cannot render through the v2 reconciler
// renderer (its host config takes string types). The deep machinery
// (InitializeCore, TurboModuleRegistry, RendererProxy/ReactFabric,
// BatchedBridge) is substituted with the same stand-ins as
// v2/tokrah/metro.config.js — on the host there is no bridge, so the
// real files throw at load (__fbBatchedBridgeConfig).
//
// Env: SEVYN_APP_SRC (required — the app source dir),
// SEVYN_TOOLCHAIN (default: this file's dir), SEVYN_RN_VENDOR
// (optional override; otherwise <toolchain>/vendor/react-native-0.88
// — the on-device staged layout — else
// <toolchain>/../rn/vendor/react-native-0.88 — the repo layout),
// SEVYN_RENDERER (reconciler default, fabric opt-in — B1b: fabric
// bundles use the real RendererProxy / ReactFabric / components and
// skip the v2-reconciler adapters + stub renderer proxy; the
// reconciler path is unchanged).
// Platform 'ios' at runBuild time (not a custom 'sevyn'): native
// packages ship .ios/.android files with no .native fallback, so a
// custom platform fails to resolve them; the shim is selected by
// module NAME, not by file extension.
const path = require("path");
const fs = require("fs");

const TOOLCHAIN = process.env.SEVYN_TOOLCHAIN || __dirname;
const SRC_DIR = process.env.SEVYN_APP_SRC;
if (!SRC_DIR) {
  throw new Error(
    "v2/app-build/metro.config.js needs SEVYN_APP_SRC (the app source dir)",
  );
}

function resolveVendor() {
  const cands = [
    process.env.SEVYN_RN_VENDOR,
    path.join(TOOLCHAIN, "vendor", "react-native-0.88"),
    path.join(TOOLCHAIN, "..", "rn", "vendor", "react-native-0.88"),
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(path.join(c, "package.json"))) return path.resolve(c);
  }
  throw new Error(
    "metro.config.js: real react-native 0.88.1 not found — tried " +
      cands.join(", ") +
      " (pass SEVYN_RN_VENDOR or stage the vendor tree under the toolchain)",
  );
}
const VENDOR = resolveVendor();

// Bare-name require (NOT an absolute path): this package's
// package.json has `exports` but no `main`, and Node's CJS loader
// ignores `exports` when resolving a directory by absolute path —
// it only consults `exports` for bare-name lookups. The bare name
// resolves through the toolchain's node_modules (this file lives in
// the toolchain dir, and the test copies it into the temp toolchain
// whose node_modules is the toolchain's).
const { getDefaultConfig } = require("@react-native/metro-config");

const STUBS = path.join(TOOLCHAIN, "stubs");
const RN_ADAPTERS = path.join(TOOLCHAIN, "rn");
const ENV_JS = path.join(TOOLCHAIN, "env.js");
const NODE_MODULES = path.join(TOOLCHAIN, "node_modules");
const REACT = path.join(NODE_MODULES, "react");
const RECONCILER = path.join(NODE_MODULES, "react-reconciler");

// P1-B stub set (same files the esbuild path aliases).
const DEDICATED = {
  "react-native-reanimated": "stub-reanimated.js",
  "@gorhom/bottom-sheet": "stub-bottom-sheet.js",
  "react-native-gesture-handler": "stub-gesture-handler.js",
  "react-native-safe-area-context": "stub-safe-area.js",
  "react-native-screens": "stub-screens.js",
  // Real @expo/vector-icons (2026-12-22, Kevon: expo vector icons
  // for all SevynOS icons): deliberately NOT stubbed — the pinned
  // package in the toolchain node_modules runs its real
  // createIconSet, Ionicons/MaterialCommunityIcons fonts ride in
  // each bundle's assets/fonts (make-bundles.py / build-user-app
  // pack them when the bundle references the families), and the
  // host font registry loads them at app start. The old stub
  // rendered each icon name's first letter.
  "@legendapp/list": "legend-list.js",
  "react-native-svg": "stub-svg.js",
  "@shopify/react-native-skia": "stub-skia.js",
  "expo-blur": "stub-expo-blur.js",
  // expo-updates: real package throws at module scope (no
  // ExpoUpdates native module — Tokrah build46 black window);
  // disabled/embedded honest stub, byte-identical to
  // v2/tokrah/shim/stub-expo-updates.js.
  "expo-updates": "stub-expo-updates.js",
  // Real expo-font (2026-12-21): host-registry backed;
  // byte-identical to v2/tokrah/shim/expo-font.js.
  "expo-font": "expo-font.js",
  // Real shared Expo layer (2026-12-28): every Expo module Tokrah
  // uses, byte-identical to v2/tokrah/shim — any .sevyn app gets them.
  "expo": "stub-expo.js",
  "expo-audio": "stub-expo-audio.js",
  "expo-video": "stub-expo-video.js",
  "expo-image": "stub-expo-image.js",
  "expo-linear-gradient": "stub-expo-linear-gradient.js",
  "expo-clipboard": "stub-expo-clipboard.js",
  "expo-crypto": "stub-expo-crypto.js",
  "expo-file-system": "stub-expo-file-system.js",
  "expo-secure-store": "stub-expo-secure-store.js",
  "expo-linking": "stub-expo-linking.js",
  "expo-notifications": "stub-expo-notifications.js",
  "expo-media-library": "stub-expo-media-library.js",
  "expo-image-picker": "stub-expo-image-picker.js",
  "expo-document-picker": "stub-expo-document-picker.js",
  "expo-location": "stub-expo-location.js",
  "expo-web-browser": "stub-expo-web-browser.js",
  "expo-auth-session": "stub-expo-auth-session.js",
  "expo-sharing": "stub-expo-sharing.js",
  "expo-symbols": "stub-expo-symbols.js",
  "expo-constants": "stub-expo-constants.js",
  "expo-device": "stub-expo-device.js",
  "expo-status-bar": "stub-expo-status-bar.js",
  "expo-tracking-transparency": "stub-expo-tracking-transparency.js",
  "expo-haptics": "stub-expo-haptics.js",
  "expo-keep-awake": "stub-expo-keep-awake.js",
  "expo-screen-capture": "stub-expo-screen-capture.js",
  "expo-background-task": "stub-expo-background-task.js",
  "expo-task-manager": "stub-expo-task-manager.js",
  "expo-widgets": "stub-expo-widgets.js",
  "expo-iap": "stub-expo-iap.js",
  "expo-apple-authentication": "stub-expo-apple-authentication.js",
  "expo-localization": "stub-expo-localization.js",
  "expo-sqlite": "stub-expo-sqlite.js",
  "expo-glass-effect": "stub-expo-glass-effect.js",
  "expo-splash-screen": "stub-expo-splash-screen.js",
  "expo-file-system/legacy": "stub-expo-file-system.js",
  "expo-media-library/legacy": "stub-expo-media-library.js",
  "@expo/ui": "stub-expo-ui.js",
  "@expo/ui/swift-ui": "stub-expo-ui.js",
  "@expo/ui/swift-ui/modifiers": "stub-expo-ui.js",
  "@expo/ui/community/datetime-picker": "stub-expo-ui.js",
  "expo-camera": "stub-expo-camera.js", // loud-unmapped (expo-inventory.js)
  "expo-av": "stub-expo-av.js", // loud-unmapped (expo-inventory.js)
  "expo-sensors": "stub-expo-sensors.js", // loud-unmapped (expo-inventory.js)
  "expo-battery": "stub-expo-battery.js", // loud-unmapped (expo-inventory.js)
  "expo-brightness": "stub-expo-brightness.js", // loud-unmapped (expo-inventory.js)
  "expo-calendar": "stub-expo-calendar.js", // loud-unmapped (expo-inventory.js)
  "expo-contacts": "stub-expo-contacts.js", // loud-unmapped (expo-inventory.js)
  "expo-mail-composer": "stub-expo-mail-composer.js", // loud-unmapped (expo-inventory.js)
  "expo-print": "stub-expo-print.js", // loud-unmapped (expo-inventory.js)
  "expo-speech": "stub-expo-speech.js", // loud-unmapped (expo-inventory.js)
  "expo-network": "stub-expo-network.js", // loud-unmapped (expo-inventory.js)
  "expo-cellular": "stub-expo-cellular.js", // loud-unmapped (expo-inventory.js)
  "expo-application": "stub-expo-application.js", // loud-unmapped (expo-inventory.js)
  "expo-asset": "stub-expo-asset.js", // loud-unmapped (expo-inventory.js)
  "expo-manifests": "stub-expo-manifests.js", // loud-unmapped (expo-inventory.js)
  "expo-router": "stub-expo-router.js", // loud-unmapped (expo-inventory.js)
  "expo-navigation-bar": "stub-expo-navigation-bar.js", // loud-unmapped (expo-inventory.js)
  "expo-system-ui": "stub-expo-system-ui.js", // loud-unmapped (expo-inventory.js)
  "expo-background-fetch": "stub-expo-background-fetch.js", // loud-unmapped (expo-inventory.js)
  "expo-store-review": "stub-expo-store-review.js", // loud-unmapped (expo-inventory.js)
  "expo-intent-launcher": "stub-expo-intent-launcher.js", // loud-unmapped (expo-inventory.js)
  "expo-random": "stub-expo-random.js", // loud-unmapped (expo-inventory.js)
  "expo-barcode-scanner": "stub-expo-barcode-scanner.js", // loud-unmapped (expo-inventory.js)
  "expo-face-detector": "stub-expo-face-detector.js", // loud-unmapped (expo-inventory.js)
  "expo-gl": "stub-expo-gl.js", // loud-unmapped (expo-inventory.js)
  "expo-maps": "stub-expo-maps.js", // loud-unmapped (expo-inventory.js)
  // Real slider (2026-12-20): responder claim + termination
  // refusal so drags win inside ScrollView (Studio/Radio);
  // byte-identical to v2/tokrah/shim/stub-multi-slider.js.
  "@ptomasroos/react-native-multi-slider": "stub-multi-slider.js",
};

// Host components: real RN's are Fabric components (B1); until then
// the shim's implementations (rn/*.js adapters). Keyed by the tail
// of the resolved vendor path, since the real index.js imports them
// by relative path.
const COMPONENT_ADAPTERS = {
  "Libraries/Components/View/View.js": "view.js",
  "Libraries/Text/Text.js": "text.js",
  "Libraries/Image/Image.js": "image.js",
  "Libraries/Components/Pressable/Pressable.js": "pressable.js",
  "Libraries/Components/ScrollView/ScrollView.js": "scrollview.js",
  "Libraries/Components/TextInput/TextInput.js": "textinput.js",
  "Libraries/Components/SafeAreaView/SafeAreaView.js": "safe-area-view.js",
  "Libraries/Components/Button.js": "button.js",
  "Libraries/Lists/FlatList.js": "flat-list.js",
  "Libraries/Lists/SectionList.js": "section-list.js",
  // VirtualizedSectionList is the engine under SectionList (index.js
  // re-exports it as its own getter); the shim's SectionList covers
  // both, and the real file imports @react-native/virtualized-lists,
  // which is not installed (see package.json).
  "Libraries/Lists/VirtualizedSectionList.js": "section-list.js",
  "Libraries/Lists/VirtualizedList.js": "virtualized-list.js",
  "Libraries/Modal/Modal.js": "modal.js",
  // P1 components: real implementations in the shim (Switch
  // toggle, animated ActivityIndicator, RefreshControl pull
  // gesture in the renderer) until Fabric descriptors exist.
  "Libraries/Components/Switch/Switch.js": "switch.js",
  "Libraries/Components/ActivityIndicator/ActivityIndicator.js": "activity-indicator.js",
  "Libraries/Components/RefreshControl/RefreshControl.js": "refresh-control.js",
};

// Deep native-module machinery: no bridge on the host — serve the
// same no-op stand-ins as v2/tokrah/metro.config.js. These stay
// substituted in BOTH renderers (InitializeCore's bridge setup,
// the TurboModule registry, BatchedBridge — the TurboModule registry
// is B2's work, and its Clipboard module is now host-provided through
// Sevyn.getTurboModule; the stub still substitutes the registry file
// and consults the host for the modules it provides).
// RN P3 modules: Metro bundles platform 'ios', so these vendored
// files resolve to iOS no-ops / UnimplementedView fallbacks
// (BackHandler.ios empty, ToastAndroid warn-only, PermissionsAndroid
// resolving false for every permission, Drawer/ProgressBar/InputAccessory
// empty boxes). Substitute the real SevynOS implementations
// (stubs/rn-p3*.js, byte-identical to v2/tokrah/shim) in BOTH
// renderers.
const P3_MODULES = {
  "Libraries/Utilities/BackHandler.ios.js": "rn-p3-back-handler.js",
  "Libraries/Utilities/BackHandler.android.js": "rn-p3-back-handler.js",
  "Libraries/Components/ToastAndroid/ToastAndroid.ios.js": "rn-p3-toast-android.js",
  "Libraries/Components/ToastAndroid/ToastAndroid.android.js": "rn-p3-toast-android.js",
  "Libraries/PermissionsAndroid/PermissionsAndroid.js": "rn-p3-permissions-android.js",
  "Libraries/Components/DrawerAndroid/DrawerLayoutAndroid.ios.js":
    "rn-p3-drawer-layout.js",
  "Libraries/Components/DrawerAndroid/DrawerLayoutAndroid.android.js":
    "rn-p3-drawer-layout.js",
  "Libraries/Components/ProgressBarAndroid/ProgressBarAndroid.js":
    "rn-p3-progress-bar.js",
  "Libraries/Components/TextInput/InputAccessoryView.js": "rn-p3-input-accessory.js",
};

const MACHINERY = {
  "Libraries/Core/InitializeCore.js": "stub-empty.js",
  "Libraries/TurboModule/TurboModuleRegistry.js": "stub-turbo-module-registry.js",
  "Libraries/BatchedBridge/NativeModules.js": "stub-native-module.js",
  "Libraries/BatchedBridge/BatchedBridge.js": "stub-native-module.js",
  "Libraries/BatchedBridge/MessageQueue.js": "stub-native-module.js",
};

// Reconciler-only machinery (B1b): in fabric mode the REAL files are
// bundled — the real RendererProxy / RendererImplementation /
// ReactFabric drive the host's Fabric runtime through
// global.nativeFabricUIManager (installed by UIManagerBinding).
// In reconciler mode the stub is substituted, as before.
const MACHINERY_RECONCILER_ONLY = {
  "Libraries/ReactNative/RendererProxy.js": "stub-renderer-proxy.js",
  "Libraries/ReactNative/RendererImplementation.js": "stub-renderer-proxy.js",
  "Libraries/Renderer/shims/ReactFabric.js": "stub-renderer-proxy.js",
};

// Fabric-only machinery (B1b): setup-env's bridge setup
// (setUpBatchedBridge, JSTimers, ...) is dead on the bridgeless host
// and throws at load; env.js already installs the globals (console,
// timers, TextEncoder, URL, Intl, XHR), so the real setup-env is
// replaced by empty for fabric bundles.
const MACHINERY_FABRIC_ONLY = {
  "src/setup-env.js": "stub-empty.js",
};

const RENDERER = process.env.SEVYN_RENDERER || "reconciler";
const IS_FABRIC = RENDERER === "fabric";

// Resolve a 'react-native/<sub>' specifier against the vendored
// package's exports map (package.json `exports`). Returns the absolute
// vendored file path, or null when the subpath is not exported (or the
// target is not a JS file). Mirrors what Metro's self-reference branch
// returns for a vendored importer — the same file, by the same map.
const VENDOR_PKG = require(path.join(VENDOR, "package.json"));
function resolveVendorSubpath(sub) {
  const exportsMap = VENDOR_PKG.exports || {};
  const key = "./" + sub;
  const pick = (e) => {
    if (typeof e === "string") return e;
    if (e && typeof e.default === "string") return e.default;
    return null;
  };
  let target = pick(exportsMap[key]);
  if (target == null) {
    for (const [pattern, value] of Object.entries(exportsMap)) {
      const star = pattern.indexOf("*");
      if (star === -1) continue;
      const head = pattern.slice(0, star);
      const tailPat = pattern.slice(star + 1);
      if (key.startsWith(head) && key.endsWith(tailPat)) {
        const mid = key.slice(head.length, key.length - tailPat.length);
        const v = pick(value);
        if (v != null) {
          target = v.replace("*", mid);
          break;
        }
      }
    }
  }
  if (target == null || !target.endsWith(".js")) return null;
  for (const cand of [target, target.replace(/\.js$/, "")]) {
    const fp = path.join(VENDOR, cand);
    if (fs.existsSync(fp)) return fp;
  }
  const fpJs = path.join(VENDOR, target);
  return fs.existsSync(fpJs) ? fpJs : null;
}

const config = getDefaultConfig(TOOLCHAIN);
// The real RN polyfills assume a native bridge; the toolchain's
// env.js replaces them (console, timers, TextEncoder, URL, Intl,
// XHR/fetch over `sevyn net fetch`). env.js must come back from
// getPolyfills, NOT getModulesRunBeforeMainModule: the latter is
// honored ONLY by Metro's dev server, and build-metro.mjs calls
// Metro.runBuild, which prepends only what getPolyfills returns
// (via getPrependedScripts) — the pre-module config was dead, so
// the bundle shipped with no console global at all (m9: Property
// 'console' doesn't exist at runApplication). getPolyfills returns
// the WHOLE env.js, not a console-only shim: every env global it
// installs (timers, TextEncoder, URL, Intl, XHR) is equally
// missing from the host's Hermes. getModulesRunBeforeMainModule
// stays []: the @react-native/metro-config default is
// react-native/setup-env (bridge setup — throws on this host).
// Metro's own module-system polyfill still prepends; that one is
// bridge-free.
config.serializer.getModulesRunBeforeMainModule = () => [];
config.serializer.getPolyfills = () => [ENV_JS];
// Watch the app source's PARENT too: an import that reaches
// outside SRC_DIR (the games' `../game-world`, shared by
// Underground + Hero) resolves to a real file, but a file
// outside every watchFolder is not in Metro's dependency graph,
// so the serializer emits a null dependency id for it and the
// bundle throws "Cannot find module" (metroRequire(null)) the
// first time that import is touched at runtime — the GF65
// dark-games HUD, 2026-12-27. Watching the parent (the project
// root for a user app, apps/src for the stock games) puts
// sibling shared modules in the graph; only reachable imports
// are bundled. build-metro.mjs also fails the build if a null
// dependency id survives, so this class cannot ship silently.
config.watchFolders = [SRC_DIR, path.dirname(SRC_DIR), TOOLCHAIN, VENDOR];
if (process.env.SEVYN_GAME_ENGINE_SRC) {
  // @sevynos/game-engine resolves into the pinned fetched tree
  // (see resolveRequest); Metro must watch it to bundle it.
  config.watchFolders.push(path.resolve(process.env.SEVYN_GAME_ENGINE_SRC));
}
config.resolver = config.resolver || {};
config.resolver.platforms = ["sevyn", "native"];
// Files outside the app source (the vendor tree, the toolchain)
// resolve their deps by walking up from their own location — which
// never reaches the toolchain's node_modules. This is where the RN
// runtime deps (@react-native/normalize-colors, ...) come from.
config.resolver.nodeModulesPaths = [NODE_MODULES];
// The vendor tree's sdks/hermes dir holds native prebuilts that
// break Metro's haste map (same blockList as the vendored
// metro.config.js).
config.resolver.blockList = [/buck-out/, /sdks\/hermes/];
const defaultResolve = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "react-native") {
    return { type: "sourceFile", filePath: path.join(VENDOR, "index.js") };
  }
  if (moduleName === "react" || moduleName === "react/jsx-runtime") {
    return {
      type: "sourceFile",
      filePath:
        moduleName === "react"
          ? path.join(REACT, "index.js")
          : path.join(REACT, "jsx-runtime.js"),
    };
  }
  if (moduleName === "react-reconciler") {
    return { type: "sourceFile", filePath: path.join(RECONCILER, "index.js") };
  }
  if (moduleName === "sevyn-renderer") {
    return {
      type: "sourceFile",
      filePath: path.join(TOOLCHAIN, "renderer", "sevyn-renderer.js"),
    };
  }
  if (moduleName === "sevyn-host") {
    return { type: "sourceFile", filePath: path.join(TOOLCHAIN, "host.ts") };
  }
  if (moduleName === "@sevynos/agent") {
    // Agent SDK (declareActions/action/param): staged next to
    // build-user-app.mjs in the toolchain, like shell-sdk.js.
    return {
      type: "sourceFile",
      filePath: path.join(TOOLCHAIN, "agent-sdk.js"),
    };
  }
  if (moduleName === "@sevynos/shell") {
    // Shell-component SDK (useApps/useRunningApps/launchApp/...):
    // staged next to build-user-app.mjs in the toolchain, like
    // sevyn-renderer. Without this mapping a Metro/Fabric shell
    // component importing the SDK fails to bundle at all.
    return {
      type: "sourceFile",
      filePath: path.join(TOOLCHAIN, "shell-sdk.js"),
    };
  }
  if (moduleName === "sevyn-map-view") {
    // Sevyn Maps S5: the typed MapView wrapper over the host's
    // native SevynMapView component (renderer/ rides in the
    // toolchain staging, like sevyn-renderer).
    return {
      type: "sourceFile",
      filePath: path.join(TOOLCHAIN, "renderer", "sevyn-map-view.tsx"),
    };
  }
  if (
    moduleName === "@sevynos/react-native-maplibre" ||
    moduleName === "@maplibre/maplibre-react-native"
  ) {
    // One map platform slice 1: the RN MapLibre API over the
    // native SevynMapView engine — user apps import either name
    // and get the same wrapper Sevyn Maps' engine backs.
    return {
      type: "sourceFile",
      filePath: path.join(TOOLCHAIN, "renderer", "maplibre", "index.tsx"),
    };
  }
  if (moduleName === "@sevynos/game-engine") {
    // Sevyn game engine TS API (realkevonporter/sevyn-game-engine,
    // split from sevynos 2026-12-25): resolved from the pinned
    // fetched tree, never a vendored copy. The bundle builder
    // fetches it first (v2/image/fetch-game-engine.sh) and points
    // SEVYN_GAME_ENGINE_SRC at the tree; without it this import
    // fails loudly instead of bundling a stale copy.
    const engineTs = process.env.SEVYN_GAME_ENGINE_SRC
      ? path.join(process.env.SEVYN_GAME_ENGINE_SRC, "ts", "engine.ts")
      : null;
    if (!engineTs || !fs.existsSync(engineTs)) {
      throw new Error(
        "@sevynos/game-engine: SEVYN_GAME_ENGINE_SRC must point at the pinned sevyn-game-engine tree (fetch it with v2/image/fetch-game-engine.sh tree)",
      );
    }
    return { type: "sourceFile", filePath: engineTs };
  }
  if (moduleName === "sevyn-game-view") {
    // Engine slice 2: the typed SevynGameView wrapper over the
    // host's native game surface component (same staging).
    return {
      type: "sourceFile",
      filePath: path.join(TOOLCHAIN, "renderer", "sevyn-game-view.tsx"),
    };
  }
  if (moduleName === "sevyn-web-view") {
    // Sevyn Browser: the typed SevynWebView wrapper over the
    // host's native SevynWebView component (same staging).
    return {
      type: "sourceFile",
      filePath: path.join(TOOLCHAIN, "renderer", "sevyn-web-view.tsx"),
    };
  }
  if (DEDICATED[moduleName]) {
    return {
      type: "sourceFile",
      filePath: path.join(STUBS, DEDICATED[moduleName]),
    };
  }
  // Deep react-native paths: the real index.js imports these by
  // relative path too, so a bare-name check alone never matches
  // them — substitute after resolution, by the tail of the resolved
  // vendor path (same pattern as v2/tokrah/metro.config.js).
  // Bare 'react-native/<sub>' subpaths need the same treatment
  // BEFORE the default resolver: it only resolves them from files
  // inside the vendored package itself (Metro's self-reference
  // branch — the origin package's own exports map). Files in the
  // toolchain's node_modules (@react-native/virtualized-lists) have
  // no react-native package to resolve against, so hierarchical
  // lookup fails. Resolve the subpath against the vendored
  // package's exports map instead — the same file the
  // self-reference branch returns for a vendored importer. The
  // resolved path still runs through the tail substitution below.
  let vendorSubpathFile = null;
  if (moduleName.startsWith("react-native/")) {
    vendorSubpathFile = resolveVendorSubpath(moduleName.slice("react-native/".length));
  }
  const resolved = vendorSubpathFile
    ? { type: "sourceFile", filePath: vendorSubpathFile }
    : defaultResolve
      ? defaultResolve(context, moduleName, platform)
      : context.resolveRequest(context, moduleName, platform);
  const fp = resolved && resolved.filePath ? resolved.filePath : "";
  const tail = fp.startsWith(VENDOR + path.sep) ? fp.slice(VENDOR.length + 1) : "";
  // B1b: in fabric mode the REAL components are used (the adapters
  // produce v2-reconciler string types the Fabric host config cannot
  // use); in reconciler mode the adapters are substituted, as before.
  if (tail && COMPONENT_ADAPTERS[tail] && !IS_FABRIC) {
    return {
      type: "sourceFile",
      filePath: path.join(RN_ADAPTERS, COMPONENT_ADAPTERS[tail]),
    };
  }
  if (tail && P3_MODULES[tail]) {
    return { type: "sourceFile", filePath: path.join(STUBS, P3_MODULES[tail]) };
  }
  if (tail && MACHINERY[tail]) {
    return { type: "sourceFile", filePath: path.join(STUBS, MACHINERY[tail]) };
  }
  if (tail && !IS_FABRIC && MACHINERY_RECONCILER_ONLY[tail]) {
    return {
      type: "sourceFile",
      filePath: path.join(STUBS, MACHINERY_RECONCILER_ONLY[tail]),
    };
  }
  if (tail && IS_FABRIC && MACHINERY_FABRIC_ONLY[tail]) {
    return {
      type: "sourceFile",
      filePath: path.join(STUBS, MACHINERY_FABRIC_ONLY[tail]),
    };
  }
  // Browser-field remap for Node-variant files (same as Tokrah):
  // packages that ship a `.node.js` file declare the browser
  // sibling in their package.json `browser` field, but Metro does
  // not apply that mapping for the platform here — it bundles the
  // Node variant, whose XHR needs Node's `http`, absent in Hermes.
  // Prefer the `.js` sibling whenever one exists next to a `.node.js`
  // resolution.
  if (fp.endsWith(".node.js")) {
    const sibling = fp.slice(0, -".node.js".length) + ".js";
    try {
      fs.accessSync(sibling);
      return { type: "sourceFile", filePath: sibling };
    } catch (e) {
      // No browser sibling — keep the Node variant.
    }
  }
  return resolved;
};

module.exports = config;
