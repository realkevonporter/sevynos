// SevynOS M6 — Metro config for bundling Tokrah. (W6 adds Fabric mode.)
//
// Tokrah is consumed as-is from its own repo (never copied into this
// one): TOKRAH_SRC is the Tokrah repo root (the dir holding tokrah/ +
// api/). The SevynOS entry + shim live in v2/tokrah and are added as
// watch folders. The resolver aliases react-native to the SevynOS
// compat shim and native modules to stubs where the host has no
// adapter (see v2/tokrah/README.md for the full list and the rules
// for adding one).
//
// Two renderers (W6, 2026-12-08):
//   * SEVYN_RENDERER=reconciler (default): react-native resolves to
//     the v2 compat shim (string host components — the renderer that
//     proved the M6 live flow).
//   * SEVYN_RENDERER=fabric: react-native resolves to the vendored
//     real 0.88.1 (v2/rn/vendor/react-native-0.88), so the bundle
//     mounts through Fabric — the same renderer the test apps use
//     (see v2/app-build/metro.config.js, the Fabric-mode template
//     this mirrors). The shim's env.js globals still load (they are
//     renderer-agnostic), and the native-module stubs stay in place
//     in both modes — Fabric provides the host components, not the
//     Expo/native packages. Only the seams Fabric now provides
//     change: react-native itself, the deep machinery files
//     (RendererProxy / ReactFabric / setup-env — real in Fabric
//     mode), and expo-image (delegates to the real RN Image in
//     Fabric mode). InitializeCore / TurboModuleRegistry /
//     BatchedBridge are still substituted in both modes (the host
//     provides the registry through Sevyn.getTurboModule, not a
//     TurboModuleBinding), and the engine.io WebSocket stub stays
//     (Live works over XHR polling — proven M6).
//
// Dogfooding rule: Metro resolves against Tokrah's own node_modules
// plus the v2 renderer's react copies — nothing is hoisted into this
// repo.
const path = require("path");

const TOKRAH_SRC = process.env.TOKRAH_SRC;
if (!TOKRAH_SRC) {
  throw new Error(
    "v2/tokrah/metro.config.js needs TOKRAH_SRC (Tokrah repo root — " +
      "the dir holding tokrah/ + api/). CI clones realkevonporter/tokrah " +
      "with the TOKRAH_READ_TOKEN secret; locally point it at your checkout.",
  );
}
const TOKRAH_ROOT = path.join(TOKRAH_SRC, "tokrah");
// The sevynos repo root (two levels up from v2/tokrah).
const SEVYNOS_ROOT = path.resolve(__dirname, "../..");
const V2_DIR = path.join(SEVYNOS_ROOT, "v2");
const TOKRAH_DIR = __dirname;
// projectRoot is the common ancestor of the two checkouts (Metro joins
// the entry path to it); the crawl is limited to watchFolders below.
const WORKSPACE_ROOT = path.resolve(SEVYNOS_ROOT, "..");

const { getDefaultConfig } = require(
  path.join(TOKRAH_ROOT, "node_modules/@expo/metro-config"),
);

const SHIM_DIR = path.join(TOKRAH_DIR, "shim");
const SHIM = path.join(SHIM_DIR, "react-native.js");
const REACT = path.join(V2_DIR, "apps/node_modules/react");
const RECONCILER = path.join(V2_DIR, "apps/node_modules/react-reconciler");
const GENERIC = path.join(SHIM_DIR, "stub-generic.js");

// W6: the renderer. "reconciler" is the M6 shim path (default — the
// m9 image and the nightly only switch to "fabric" once the W5/WebSocket
// PRs have merged and the TextInput PR is in). "fabric" resolves
// react-native to the vendored real 0.88.1 and lets the deep machinery
// files resolve for real.
const RENDERER = process.env.SEVYN_RENDERER || "reconciler";
if (RENDERER !== "reconciler" && RENDERER !== "fabric") {
  throw new Error(
    `SEVYN_RENDERER must be "reconciler" or "fabric", got ${JSON.stringify(RENDERER)}`,
  );
}
const IS_FABRIC = RENDERER === "fabric";
// The vendored real React Native 0.88.1 (Fabric mode only).
const RN_VENDOR = path.join(SEVYNOS_ROOT, "v2", "rn", "vendor", "react-native-0.88");
// The vendored package's exports map (Fabric mode only): bare
// `react-native/<sub>` specifiers resolve against it, so a Tokrah or
// @expo file importing `react-native/Libraries/...` gets the vendored
// 0.88.1 file and not Tokrah's own 0.86.2. Mirrors the app-build
// config's resolveVendorSubpath. Read lazily — reconciler mode never
// touches the vendor tree.
let vendorExports = null;
function getVendorExports() {
  if (vendorExports === null) {
    const pkg = JSON.parse(
      require("fs").readFileSync(path.join(RN_VENDOR, "package.json"), "utf8"),
    );
    vendorExports = pkg.exports || {};
  }
  return vendorExports;
}
// Resolve a bare `react-native/<sub>` specifier against the vendored
// package's exports map. Returns an absolute file path, or null when
// the exports map has no entry for it (the caller then falls through
// to default resolution + the post-resolution substitution).
// Resolve a bare `react-native/<sub>` specifier against the vendored
// package's exports map. Returns an absolute file path, or null when
// the exports map has no entry for it (the caller then falls through
// to default resolution + the post-resolution substitution).
// The exports values are conditional objects ({"types": null,
// "default": "./Libraries/*.js"}) as often as plain strings, so the
// "default" condition is the resolution — the same condition Metro
// uses for a plain require.
function resolveVendorTarget(target) {
  if (typeof target === "string") return target;
  if (target && typeof target === "object") {
    if (typeof target.default === "string") return target.default;
  }
  return null;
}
function resolveVendorSubpath(subpath) {
  const exportsMap = getVendorExports();
  const key = "./" + subpath;
  // Exact key, e.g. "./asset-registry" or "./setup-env".
  const exact = resolveVendorTarget(exportsMap[key]);
  if (exact) {
    return path.join(RN_VENDOR, exact);
  }
  // Wildcard keys, e.g. "./Libraries/*" -> "./Libraries/*.js".
  for (const [pattern, target] of Object.entries(exportsMap)) {
    if (!pattern.includes("*")) continue;
    const resolved = resolveVendorTarget(target);
    if (!resolved) continue;
    const [prefix, suffix] = pattern.split("*");
    if (!key.startsWith(prefix)) continue;
    if (suffix && !key.endsWith(suffix)) continue;
    const middle = key.slice(prefix.length, suffix ? -suffix.length : undefined);
    return path.join(RN_VENDOR, resolved.replace("*", middle));
  }
  return null;
}
// Deep react-native machinery substituted in BOTH renderers (the host
// provides the registry through Sevyn.getTurboModule, not a
// TurboModuleBinding): these bare specifiers must NOT resolve through
// the vendored exports map — they fall through to default resolution
// + the post-resolution substitution, which returns the stub.
function isBothModesMachinery(moduleName) {
  const tail = moduleName.split("/").slice(-2).join("/");
  return (
    tail === "Libraries/Core/InitializeCore" ||
    tail === "Libraries/TurboModule/TurboModuleRegistry" ||
    tail === "Libraries/BatchedBridge/BatchedBridge" ||
    tail === "Libraries/BatchedBridge/NativeModules" ||
    tail === "Libraries/BatchedBridge/MessageQueue"
  );
}
// expo-image: reconciler mode keeps the M6 placeholder (the shim's
// Image renders remote URIs as a tinted placeholder, so a View is the
// same visual result). Fabric mode delegates to the real RN Image —
// remote URIs work via B2 #413 — with a contentFit -> resizeMode
// adapter (see shim/stub-expo-image-fabric.js). The real expo-image
// package cannot be used (it needs a native ExpoImage module that
// does not exist on SevynOS).
function expoImageStub() {
  return IS_FABRIC ? "stub-expo-image-fabric.js" : "stub-expo-image.js";
}

// Dedicated stubs (the mount path calls these for real).
const DEDICATED = {
  "react-native-reanimated": "stub-reanimated.js",
  "react-native-gesture-handler": "stub-gesture-handler.js",
  "react-native-safe-area-context": "stub-safe-area.js",
  // The tab navigator drives the pager for real (initialPage, the
  // controlled page prop, setPage on the ref): the generic stub
  // rendered all seven pages at once, stacked and overlapping.
  "react-native-pager-view": "stub-pager-view.js",
  // The native-stack's presentation lives in react-native-screens:
  // the generic stub rendered every route as a Fragment, dropping
  // absoluteFill/activityState/stackPresentation, so all screens
  // stacked as in-flow flex siblings (Tokrah Kickbacks panel +
  // Create composer on the GF65, build18). The dedicated stub gives
  // each screen a full-screen overlay and hides the ones below.
  "react-native-screens": "stub-screens.js",
  // W7 Wave B: real SevynOS-side svg (shape/path rendering over
  // Fabric Views) and webview (SevynWebView WPE texture + sevyn
  // web CLI) — were generic stubs rendering children only.
  "react-native-svg": "stub-svg.js",
  "react-native-webview": "stub-webview.js",
  "expo-image": "stub-expo-image.js",
  "@gorhom/bottom-sheet": "stub-bottom-sheet.js",
  "@legendapp/list": "legend-list.js",
  // Real slider (2026-12-20): was a generic inert stub, so every
  // Tokrah slider was dead on SevynOS. Dedicated implementation
  // claims the responder + refuses termination (drag wins inside
  // ScrollView), same file as v2/app-build/stubs (byte-identical).
  "@ptomasroos/react-native-multi-slider": "stub-multi-slider.js",
  // Discover's card deck: the generic stub rendered children only,
  // but Swiper takes data/renderCard — blank card, dead X/heart
  // (2026-12-12 GF65). Dedicated stub renders the deck + ref verbs.
  "rn-swiper-list": "stub-swiper-list.js",
  // Events map: the generic stub painted no tiles and positioned
  // no markers (2026-12-12 GF65). Dedicated raster-tile stub —
  // reconciler mode only; Fabric mode resolves the native
  // @sevynos/react-native-maplibre wrapper instead (one map
  // platform slice 1, checked before DEDICATED below).
  "@maplibre/maplibre-react-native": "stub-maplibre.js",
  "expo-secure-store": "stub-expo-secure-store.js",
  "expo-constants": "stub-expo-constants.js",
  "expo-linking": "stub-expo-linking.js",
  "expo-widgets": "stub-expo-widgets.js",
  "react-native-vision-camera": "stub-vision-camera.js",
  // Tokrah's camera/live/call Effects pickers map over the real
  // catalogue data. The generic stub made CATALOGUE_FILTERS a
  // callable proxy, so `.map` returned undefined and the drawer
  // rendered no filters; the dedicated stub exposes the catalogue.
  "react-native-ar-effects": "stub-ar-effects.js",
  // The real Skia package throws at module scope (no native JSI
  // bindings on SevynOS); Tokrah's CreateFlow always mounts the
  // Skia editor loader, so the unmapped import crashed every /post
  // open. Stub until the W7 Skia port (finish-line, 2026-12-10).
  "@shopify/react-native-skia": "stub-skia.js",
  "expo-glass-effect": "stub-expo-glass-effect.js",
  // Real expo-font (2026-12-21): host-registry backed, not a stub.
  "expo-font": "expo-font.js",
  "expo-splash-screen": "stub-expo-splash-screen.js",
  "expo-haptics": "stub-expo-haptics.js",
  "expo-crypto": "stub-expo-crypto.js",
  "expo-clipboard": "stub-expo-clipboard.js",
  "expo-device": "stub-expo-device.js",
  "expo-location": "stub-expo-location.js",
  "expo-file-system": "stub-expo-file-system.js",
  "expo-file-system/legacy": "stub-expo-file-system.js",
  "expo-media-library": "stub-expo-media-library.js",
  "expo-media-library/legacy": "stub-expo-media-library.js",
  "expo-image-picker": "stub-expo-image-picker.js",
  "expo-document-picker": "stub-expo-document-picker.js",
  "expo-notifications": "stub-expo-notifications.js",
  "expo-blur": "stub-expo-blur.js",
  "expo-linear-gradient": "stub-expo-linear-gradient.js",
  "expo-symbols": "stub-expo-symbols.js",
  "expo-status-bar": "stub-expo-status-bar.js",
  "expo-video": "stub-expo-video.js",
  "expo-audio": "stub-expo-audio.js",
  "expo-task-manager": "stub-expo-task-manager.js",
  "expo-sharing": "stub-expo-sharing.js",
  "expo-background-task": "stub-expo-background-task.js",
  "expo-tracking-transparency": "stub-expo-tracking-transparency.js",
  "expo-iap": "stub-expo-iap.js",
  "expo-web-browser": "stub-expo-web-browser.js",
  "expo-screen-capture": "stub-expo-screen-capture.js",
  "expo-keep-awake": "stub-expo-keep-awake.js",
  // Real expo-updates throws at module scope (no ExpoUpdates native
  // module); Tokrah ErrorBoundary imports it in _layout — unmapped
  // was a fatal black window (build46). Disabled/embedded stub.
  "expo-localization": "stub-expo-localization.js",
  "expo-sqlite": "stub-expo-sqlite.js",
  "expo-auth-session": "stub-expo-auth-session.js",
  "expo-apple-authentication": "stub-expo-apple-authentication.js",
  "expo-updates": "stub-expo-updates.js",
  // NOTE (emoji + tab-icons integration): "@expo/vector-icons" is
  // deliberately NOT stubbed. The real createIconSet runs and renders
  // font glyphs; the icon .ttfs ride in the .sevyn
  // (assets/fonts/, packed by make-tokrah-bundle.py --fonts-dir) and
  // the host font registry loads them at app start. The stub used to
  // render each icon name's first letter; un-stubbing it before the
  // fonts were bundled would have turned the letters into tofu boxes.
  "@expo/ui": "stub-expo-ui.js",
  "@expo/ui/swift-ui": "stub-expo-ui.js",
  "@expo/ui/swift-ui/modifiers": "stub-expo-ui.js",
  "@expo/ui/community/datetime-picker": "stub-expo-ui.js",
  "@livekit/react-native": "stub-livekit.js",
  "@livekit/react-native-webrtc": "stub-livekit.js",
  "react-native-callkeep": "stub-callkeep.js",
  "react-native-toast-message": "stub-toast-message.js",
  "react-native-google-mobile-ads": "stub-google-mobile-ads.js",
  expo: "stub-expo.js",
  "@react-native-firebase/messaging": "stub-firebase-messaging.js",
  // Dedicated since 2026-11-22 (M6/M7/M9 harness fix): the mount
  // path calls fetch() for real (Tokrah offline layer) and the
  // generic stub's undefined return broke `.then` on it.
  "@react-native-community/netinfo": "stub-netinfo.js",
};

// Native packages the mount path only touches at load time (or not
// at all): the generic stub (renders children, no-ops calls).
const GENERIC_PKGS = [
  "react-native-qrcode-svg",
  "@stripe/stripe-react-native",
  "react-native-voip-push-notification",
  "react-native-video-trim",
  "react-native-wallet-manager",
  "react-native-view-shot",
  "react-native-sortables",
  "react-native-image-viewing",
  "@react-native-firebase/app",
  "@bsky.app/expo-image-crop-tool",
];

const config = getDefaultConfig(WORKSPACE_ROOT);
// The Expo config pre-runs react-native's InitializeCore and ships
// the @react-native/js-polyfills — both assume a native bridge
// (__fbBatchedBridgeConfig) and throw at load on the SevynOS host.
// The shim's env.js replaces them: no pre-modules, no RN polyfills.
// (Metro's own module system polyfill still prepends; that one is
// bridge-free.)
config.serializer.getModulesRunBeforeMainModule = () => [];
config.serializer.getPolyfills = () => [];
config.watchFolders = [
  TOKRAH_ROOT,
  TOKRAH_DIR,
  // The shim requires the v2 renderer + the react/react-reconciler
  // copies the renderer was built against — they must be watched too.
  V2_DIR,
];
config.resolver = config.resolver || {};
config.resolver.platforms = ["sevyn", "native"];
// Files outside the Tokrah tree (the shim, the v2 renderer) resolve
// their deps by walking up from their own location — which never
// reaches Tokrah's node_modules. These extra lookup paths fix that
// (they are also where @babel/runtime's helpers come from).
config.resolver.nodeModulesPaths = [
  path.join(TOKRAH_ROOT, "node_modules"),
  path.join(V2_DIR, "apps/node_modules"),
  // W6 (Fabric mode only): the vendored RN 0.88.1 tree's JS requires
  // the 0.88.1 runtime deps (@react-native/asset-utils, ...), which
  // live in the app-build toolchain's node_modules
  // (v2/app-build/package.json declares exactly that set). Tokrah's
  // own node_modules (RN 0.86.2) lacks @react-native/asset-utils
  // (0.86.2 depends on @react-native/assets-registry instead).
  // Appended last so Tokrah's own deps take precedence and nothing
  // that currently resolves changes.
  ...(IS_FABRIC ? [path.join(V2_DIR, "app-build", "node_modules")] : []),
];
// RN P3 modules: same substitution as v2/app-build/metro.config.js
// (platform 'ios' makes these vendored files no-ops / empty boxes).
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
const defaultResolve = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  // Tokrah's tsconfig maps `@/*` -> `./*` (project root). Metro has
  // no tsconfig-paths support and neither the Expo config nor the
  // preset rewrites the specifier, so the SevynOS resolver applies
  // the alias itself — the same mapping the typechecker uses.
  if (moduleName === "@" || moduleName.startsWith("@/")) {
    const rel = moduleName === "@" ? "" : moduleName.slice(2);
    const candidate = path.join(TOKRAH_ROOT, rel);
    const resolved = defaultResolve
      ? defaultResolve(context, candidate, platform)
      : context.resolveRequest(context, candidate, platform);
    return resolved;
  }
  if (moduleName === "react-native") {
    // W6 (Fabric mode): react-native resolves to the vendored real
    // 0.88.1. In reconciler mode it resolves to the shim (unchanged).
    if (IS_FABRIC) {
      return {
        type: "sourceFile",
        filePath: path.join(RN_VENDOR, "index.js"),
      };
    }
    return { type: "sourceFile", filePath: SHIM };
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
  // Deep react-native core-setup paths: @expo/metro-runtime imports
  // 'react-native/Libraries/Core/InitializeCore' explicitly (it does
  // not trust getModulesRunBeforeMainModule). On real RN that runs the
  // bridge setup; on SevynOS it throws (__fbBatchedBridgeConfig) and
  // drags in 200+ real-RN files. The shim provides the environment.
  // NOTE: relative imports (e.g. TurboModuleRegistry's
  // require('../BatchedBridge/NativeModules')) arrive here as relative
  // specifiers, so the substitution happens AFTER resolution below —
  // this bare-name check is only the fast path.
  if (moduleName === "react-native/Libraries/Core/InitializeCore") {
    return {
      type: "sourceFile",
      filePath: path.join(SHIM_DIR, "stub-empty.js"),
    };
  }
  // W6 (Fabric mode): bare `react-native/<sub>` specifiers resolve
  // against the vendored package's exports map, so they land in
  // 0.88.1 and not in Tokrah's own 0.86.2. The both-modes machinery
  // (InitializeCore / TurboModuleRegistry / BatchedBridge) is
  // excluded — it falls through to default resolution + the
  // post-resolution substitution, which returns the stub.
  if (IS_FABRIC && moduleName.startsWith("react-native/")) {
    if (!isBothModesMachinery(moduleName)) {
      const vendored = resolveVendorSubpath(moduleName.slice("react-native/".length));
      if (vendored) {
        return { type: "sourceFile", filePath: vendored };
      }
    }
  }
  // expo-image is renderer-dependent (Fabric delegates to the real RN
  // Image; reconciler keeps the M6 placeholder). Checked before
  // DEDICATED, whose expo-image entry is only the deep-subpath
  // fallback.
  // One map platform slice 1: in Fabric mode Tokrah's RN
  // MapLibre import resolves to the native-engine wrapper
  // (v2/rn/renderer/maplibre) — vector OpenFreeMap tiles, the
  // same engine Sevyn Maps uses. Reconciler mode has no Fabric
  // surface, so it keeps the raster stub via DEDICATED.
  if (
    IS_FABRIC &&
    (moduleName === "@maplibre/maplibre-react-native" ||
      moduleName === "@sevynos/react-native-maplibre")
  ) {
    return {
      type: "sourceFile",
      filePath: path.join(V2_DIR, "rn", "renderer", "maplibre", "index.tsx"),
    };
  }
  if (moduleName === "expo-image") {
    return {
      type: "sourceFile",
      filePath: path.join(SHIM_DIR, expoImageStub()),
    };
  }
  if (DEDICATED[moduleName]) {
    return {
      type: "sourceFile",
      filePath: path.join(SHIM_DIR, DEDICATED[moduleName]),
    };
  }
  if (GENERIC_PKGS.includes(moduleName)) {
    return { type: "sourceFile", filePath: GENERIC };
  }
  // Resolve, then substitute deep native-module machinery files:
  // real packages import these by relative path too, so a specifier
  // check alone never matches them. On the host there is no bridge —
  // serve no-op module Proxies so the load never throws
  // (__fbBatchedBridgeConfig) and calls return undefined instead of
  // crashing the mount.
  const resolved = defaultResolve
    ? defaultResolve(context, moduleName, platform)
    : context.resolveRequest(context, moduleName, platform);
  const fp = resolved && resolved.filePath ? resolved.filePath : "";
  const rn = "/node_modules/react-native/";
  // W6: the vendored tree is a second react-native root — a relative
  // import from inside it (e.g. TurboModuleRegistry's
  // require('../BatchedBridge/NativeModules')) resolves under
  // v2/rn/vendor/react-native-0.88/, not node_modules. Compute the
  // tail from either root so the machinery substitution below applies
  // to vendored files too.
  const vendorPrefix = RN_VENDOR + "/";
  const tail = fp.includes(rn)
    ? fp.slice(fp.indexOf(rn) + rn.length)
    : fp.startsWith(vendorPrefix)
      ? fp.slice(vendorPrefix.length)
      : "";
  if (P3_MODULES[tail]) {
    return {
      type: "sourceFile",
      filePath: path.join(SHIM_DIR, P3_MODULES[tail]),
    };
  }
  if (tail === "Libraries/Core/InitializeCore.js") {
    return {
      type: "sourceFile",
      filePath: path.join(SHIM_DIR, "stub-empty.js"),
    };
  }
  // Modal: Fabric bundles use the REAL vendored Modal — the host
  // implements ModalHostView natively (sevyn-modal.cc + mount
  // overlay, 2026-12-18). Only the reconciler renderer, which has
  // no Fabric mount, keeps the JS overlay substitute.
  if (!IS_FABRIC && tail === "Libraries/Modal/Modal.js") {
    return {
      type: "sourceFile",
      filePath: path.join(SHIM_DIR, "stub-modal.js"),
    };
  }
  if (tail === "Libraries/TurboModule/TurboModuleRegistry.js") {
    return {
      type: "sourceFile",
      filePath: path.join(SHIM_DIR, "stub-turbo-module-registry.js"),
    };
  }
  // The real Fabric renderer: its host config dereferences the
  // `nativeFabricUIManager` global at load, which does not exist on
  // the SevynOS host (the v2 renderer is the only renderer). Any
  // real-RN module that reaches for it gets a no-op stand-in.
  // W6: in Fabric mode these resolve for real (the vendored files
  // are the Fabric renderer), so the substitution only applies in
  // reconciler mode. setup-env is the same shape: substituted with
  // the empty stub in reconciler mode (it registers the bridge and
  // throws in bridgeless mode), real (vendored) in Fabric mode.
  if (!IS_FABRIC) {
    if (
      tail === "Libraries/ReactNative/RendererProxy.js" ||
      tail === "Libraries/ReactNative/RendererImplementation.js" ||
      tail === "Libraries/Renderer/shims/ReactFabric.js"
    ) {
      return {
        type: "sourceFile",
        filePath: path.join(SHIM_DIR, "stub-renderer-proxy.js"),
      };
    }
    if (tail === "src/setup-env.js" || tail === "setup-env.js") {
      return {
        type: "sourceFile",
        filePath: path.join(SHIM_DIR, "stub-empty.js"),
      };
    }
  }
  if (
    tail === "Libraries/BatchedBridge/NativeModules.js" ||
    tail === "Libraries/BatchedBridge/BatchedBridge.js" ||
    tail === "Libraries/BatchedBridge/MessageQueue.js"
  ) {
    return {
      type: "sourceFile",
      filePath: path.join(SHIM_DIR, "stub-native-module.js"),
    };
  }
  // engine.io-client WebSocket transport: the host provides
  // a real `WebSocket` global (sevyn-rn-host.cc, host
  // WebSocket client), so the browser transport
  // (websocket.js, which uses the global) is bundled as-is
  // — the .node.js remap below maps websocket.node.js ->
  // websocket.js. engine.io starts on polling (the shim's
  // XHR) and upgrades to WebSocket when the server supports
  // it; when it does not, it stays on polling, which is the
  // pre-WebSocket behaviour.
  // Browser-field remap for Node-variant files: packages that ship a
  // `.node.js` file (engine.io-client's polling-xhr.node.js,
  // websocket.node.js, globals.node.js) declare the browser sibling
  // in their package.json `browser` field, but Metro does not apply
  // that mapping for the platform here — it bundles the Node variant,
  // whose XHR is xmlhttprequest-ssl (needs Node's `http`, absent in
  // Hermes), so the socket.io handshake never fires and the client
  // times out after 20s with no request ever leaving the host. The
  // SevynOS host is a browser-like environment: prefer the `.js`
  // sibling whenever one exists next to a `.node.js` resolution.
  if (fp.endsWith(".node.js")) {
    const sibling = fp.slice(0, -".node.js".length) + ".js";
    try {
      require("fs").accessSync(sibling);
      return { type: "sourceFile", filePath: sibling };
    } catch (e) {
      // No browser sibling — keep the Node variant.
    }
  }
  return resolved;
};

module.exports = config;
