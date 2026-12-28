"use strict";
// RN conformance inventory (P0, 2026-12-27). Every vendored RN public
// export and every native spec name MUST be classified here:
//   real              — SevynOS-side implementation, semantics tested
//   partial           — works for named subset; limits stated, P1-P3 owns rest
//   loud-unsupported  — no real implementation; calls must fail loudly
//                       (ERR_SEVYNOS_UNSUPPORTED), never silent success
// Unclassified = CI failure (test-rn-inventory.js) and, for turbo
// modules, getEnforcing throws / get returns null at runtime.
// Identical copies: v2/app-build/stubs/ + v2/tokrah/shim/ (parity-tested).
// Update this file in the same PR that changes any surface's status.
const RN_EXPORTS = {
  AccessibilityInfo: {
    status: "partial",
    limits:
      "P3: persisted a11y settings queries + announce via status channel + renderer a11y tree/focus (S); no screen-reader engine yet, Fabric setAccessibilityFocus loud",
  },
  ActionSheetIOS: {
    status: "partial",
    limits:
      "P1: options render in the system alert dialog; share sheet targets are Copy/Open-in-Browser only; needs cli.exec",
  },
  ActivityIndicator: {
    status: "real",
    limits:
      "animated 8-dot spinner size/color/animating/hidesWhenStopped S/R + Fabric descriptor; semantic probes",
  },
  Alert: {
    status: "partial",
    limits:
      "P1: system dialog window (sevyn dialog request), buttons/prompt callbacks real; login-password is one secure field, keyboardType ignored, needs cli.exec; window close = cancel/onDismiss",
  },
  Animated: {
    status: "real",
    limits:
      "Track 3: full JS engine (timing/spring/decay vendored formulas, ValueXY/Color, add/subtract/multiply/divide/modulo/diffClamp, event/forkEvent, tracking toValue, parallel stopTogether, loop reset) + Fabric native AnimatedModule; useNativeDriver is JS-driven on reconciler, renderer paints resolved style values",
  },
  AppRegistry: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  AppState: {
    status: "partial",
    limits:
      "P1: currentState + change/focus/blur from windowState/shell.focusedApp poll 250ms; focus distinction needs status.read; memoryWarning never fires (no host signal)",
  },
  Appearance: {
    status: "partial",
    limits:
      "override + system scheme (host colorScheme/settings mode), change listeners notified on override and polled system flips; no host appearance event yet",
  },
  AssetRegistry: {
    status: "real",
    limits:
      "Track 3: registerAsset/getAssetByID 1-based Metro ids (+ register/getByID aliases), conformance-tested",
  },
  BackHandler: {
    status: "partial",
    limits:
      "P3: handler stack reverse-order, exitApp=Sevyn.closeApp, Escape dispatch in renderer / host onBackPress; no hardware back button on desktop",
  },
  Button: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  Clipboard: {
    status: "real",
    limits:
      "host TextClipboard/Wayland selection (F+S); S off-host in-process with loud warning; image clipboard loud-unsupported",
  },
  DevMenu: {
    status: "partial",
    limits: "real menu registry; show via host notify, loud without host",
  },
  DevSettings: {
    status: "partial",
    limits: "real addMenuItem registry; reload via host verb or loud",
  },
  DeviceEventEmitter: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  DeviceInfo: {
    status: "real",
    limits:
      "Track 3: getConstants live Dimensions window/screen from host, conformance-tested",
  },
  Dimensions: {
    status: "real",
    limits:
      "Track 3: window/screen host metrics, set() with physical-pixel conversion, change events (250ms host poll while subscribed, first set silent), unknown dim/event throws",
  },
  DrawerLayoutAndroid: {
    status: "real",
    limits:
      "ref open/close, edge-swipe gesture with slide/state callbacks, scrim, position/width, drawerLockMode, keyboardDismissMode on-drag, statusBarBackgroundColor",
  },
  DynamicColorIOS: {
    status: "partial",
    limits:
      "Track 3: light/dark/high-contrast fallback chain resolved eagerly to a color string; blocker: no paint-time dynamic color resolution in renderer, scheme flip needs re-render",
  },
  Easing: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  EventEmitter: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  FlatList: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  I18nManager: {
    status: "partial",
    limits:
      "P3: RTL state from force/allow + OS language setting, constants truthful; Yoga layout mirroring not flipped yet",
  },
  Image: {
    status: "partial",
    limits:
      "P1 S/R load events via host Sevyn.imageInfo decode probe (defaultSource); Fabric load events via ImageManager observer (onLoadStart/onLoad natural size/onError/onLoadEnd, live SHM sources fire no load cycle) + remote paint via disk cache; remote/data do not paint in reconciler (onError), numeric Metro assets do not paint; tintColor/blurRadius painted CPU+GPU (R+F)",
  },
  ImageBackground: {
    status: "partial",
    limits:
      "P1: forwards source/defaultSource/load events/resizeMode to Image; same limits as Image",
  },
  InputAccessoryView: {
    status: "real",
    limits:
      "toolbar above keyboard while visible, nativeID association honoured when keyboard signal names focused input",
  },
  InteractionManager: {
    status: "real",
    limits:
      "Track 3: handle queue, runAfterInteractions function/generator tasks, cancel, deadline, interactionStart/Complete listeners (vendored 0.88 removed it; classic semantics kept)",
  },
  Keyboard: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  KeyboardAvoidingView: {
    status: "real",
    limits:
      "padding/height/position by frame-relative keyboard overlap (layout frame vs keyboard screenY), keyboardVerticalOffset, enabled, contentContainerStyle for position",
  },
  LayoutAnimation: {
    status: "partial",
    limits:
      "P3 S: renderer glide/fade next-layout, onEnd guaranteed, delete cannot paint; F: vendor->FabricUIManager, onEnd race-guaranteed, visual GF65-unproven",
  },
  Linking: {
    status: "real",
    limits:
      "P1: sevyn open registry on Fabric + shim; url events/initial URL poll 3s; needs cli.exec on host; sendIntent rejects Unsupported (iOS semantics)",
  },
  LogBox: {
    status: "partial",
    limits:
      "real ignore patterns/all, console install filter with uninstall restoring console",
  },
  Modal: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  NativeAppEventEmitter: {
    status: "real",
    limits:
      "Track 3: shared device-event bus (addListener/once/emit/removeAllListeners/listenerCount), same bus NativeEventEmitter subscribes to",
  },
  NativeComponentRegistry: {
    status: "partial",
    limits:
      "P3 S: descriptor registry, hosted components render, unknown throws loud; F: vendored registry",
  },
  NativeEventEmitter: {
    status: "real",
    limits:
      "Track 3: native counting surface forwarded, shared-bus delivery, once/removeAllListeners/listenerCount, non-null module without addListener/removeListeners throws",
  },
  NativeModules: {
    status: "partial",
    limits:
      "Track 3: special modules real (DeviceInfo/PlatformConstants/UIManager/Networking/Clipboard/...), has/ownKeys truthful for specials; unknown modules are loud proxies (calls reject ERR_SEVYNOS_UNSUPPORTED, money/auth throw) where vendored returns undefined — deliberate load-crash avoidance",
  },
  Networking: {
    status: "partial",
    limits:
      "Track 3: RCTNetworking sendRequest/abort/clearCookies/events over env XHR, real staged upload/download progress, final redirect URL; limits: headers+incremental text arrive at transfer completion (CLI delivers together), blob response/body loud (no native blob store), no cookie jar",
  },
  PanResponder: {
    status: "real",
    limits:
      "Track 3: gesture-state machine, multi-touch centroid dx/dy/moveX/moveY, vx/vy px/ms, start/end, termination negotiation (renderer asks before ScrollView steal or move-claim steal, reject on refusal)",
  },
  PermissionsAndroid: {
    status: "partial",
    limits:
      "P3: Android names map to manifest grants (camera/microphone/location/notifications/photos/bluetooth/calendar/contacts), unmapped denied; no runtime prompt, request resolves manifest truth",
  },
  PixelRatio: {
    status: "real",
    limits:
      "Track 3: get/getFontScale/getPixelSizeForLayoutSize/roundToNearestPixel from live host scale/fontScale",
  },
  Platform: {
    status: "partial",
    limits:
      "Track 3: OS sevyn, select sevyn/native/default with ios fallback for ios-only specs (deliberate divergence), full constants shape, isPad/isTV/isTesting; blocker: OS is not ios/android, platform-branching libraries need the select fallback",
  },
  PlatformColor: {
    status: "partial",
    limits:
      "Track 3: system color table + @android:color names, variadic fallback list, resolved eagerly by scheme; blocker: paint-time resolution absent, unknown names loud",
  },
  Pressable: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  ProgressBarAndroid: {
    status: "real",
    limits:
      "styleAttr Horizontal bar + Normal/Small/Large/Inverse circular, determinate/indeterminate, animating, accessibilityValue",
  },
  PushNotificationIOS: {
    status: "partial",
    limits:
      "local via host notify, scheduled registry + cancel by userInfo, badge state, honest permissions; remote registration rejects loud (no push service)",
  },
  ReactNativeVersion: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  RefreshControl: {
    status: "real",
    limits:
      "P1 S/R + Fabric descriptor (PullToRefreshView/AndroidSwipeRefreshLayout): pull-past-64 fires onRefresh once, rubber-band resistance past threshold, release spring, refreshing header hold then spring closed, header spinner/title, setNativeRefreshing",
  },
  RootTagContext: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  SafeAreaView: {
    status: "partial",
    limits:
      "host insets live-polled in SafeAreaView, edges array/object additive/maximum/off, padding/margin; provider/hooks live subscription; Fabric SafeAreaView descriptor mounts as plain view",
  },
  ScrollView: {
    status: "real",
    limits:
      "paging/snapToInterval/snapToOffsets + momentum physics (burst velocity, decelerationRate projection, snap glide, edge bounce) in R and Fabric; semantic probes in conformance tests",
  },
  SectionList: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  Settings: {
    status: "partial",
    limits: "get/set/watchKeys/clearWatch store, host persist when verb present",
  },
  Share: {
    status: "partial",
    limits:
      "P1: system share dialog, Promise resolves sharedAction/dismissedAction; targets Copy/Open-in-Browser only; needs cli.exec; off-host rejects, never fake-dismissed",
  },
  StatusBar: {
    status: "real",
    limits:
      "stack push/pop/replace, setBarStyle/setBackgroundColor/setHidden animated args, translucent, networkActivity, currentHeight, phone shell consumes",
  },
  StyleSheet: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  Switch: {
    status: "real",
    limits:
      "P1 S/R + Fabric descriptor (Switch/AndroidSwitch): value/disabled/trackColor/thumbColor, tap and drag-to-toggle (midpoint/flick settle, fires once on change) + onChange {value,target}, setValue correction",
  },
  Systrace: {
    status: "partial",
    limits:
      "real in-memory trace ring begin/end/async/counter/measure/measureAsync + dump",
  },
  Text: {
    status: "partial",
    limits:
      "P1 nested runs paint per-run (inherited font props, decoration rects) + textAlign center/right/justify in R and Fabric Paragraph; italic/oblique synthetic-oblique host shear (R + Fabric), inline View/Image attachment boxes in paragraph line (R + Fabric, wrap/clip/alignment)",
  },
  TextInput: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  ToastAndroid: {
    status: "partial",
    limits:
      "P3: Sevyn.notify banner/inbox, status-channel fallback; gravity/offset recorded, shell does not position by gravity",
  },
  Touchable: {
    status: "partial",
    limits:
      "Track 3: Mixin over Pressability (touchableHandlePress/LongPress/ActivePressIn/Out, delay constants); blocker: vendored mixin press-rect tracking and responder-grant hooks not reproduced",
  },
  TouchableHighlight: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  TouchableNativeFeedback: {
    status: "real",
    limits:
      "Track 3: Pressable + JS ripple overlay at press point, Ripple/SelectableBackground/Borderless, useForeground above children, canUseNativeForeground true; ripple is a JS overlay, not a native drawable",
  },
  TouchableOpacity: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  TouchableWithoutFeedback: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  TurboModuleRegistry: {
    status: "partial",
    limits:
      "Track 3: get/getEnforcing semantics, unclassified get null + getEnforcing throws naming inventory, optional absent null; divergence: classified loud/partial getEnforcing returns loud proxy instead of throwing (load-crash avoidance)",
  },
  UIManager: {
    status: "partial",
    limits:
      "Track 3: measure/measureInWindow/measureLayout (real relative)/measureLayoutRelativeToParent/viewIsDescendantOf/findSubviewIn, view-manager config, JS responder, layout-animation forwarding, focus/blur; limits: paper mount APIs (createView/updateView/setChildren/manageChildren/lazilyLoadView) loud, sendAccessibilityEvent warns (no a11y sink)",
  },
  UTFSequence: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  Vibration: {
    status: "partial",
    limits:
      "P3: host Sevyn.vibrate or permitted gamepad rumble, pattern scheduling + cancel; desktop with neither warns loudly, no silent no-op",
  },
  View: {
    status: "partial",
    limits:
      "P1 border width/color/style (uniform host stroke SDF, per-side/dashed/dotted side rects), shadow/elevation/boxShadow layered alpha, per-corner radii in R+F mount and both painters; inset boxShadow layered inner rings R+F, dashed corners square",
  },
  VirtualViewMode: {
    status: "real",
    limits:
      "Visible=0 Prerender=1 Hidden=2 frozen, matches VirtualView onModeChange modes",
  },
  VirtualizedList: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  VirtualizedSectionList: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  codegenNativeCommands: {
    status: "partial",
    limits:
      "P3 S: dispatch to hosted instance/renderer command handler, unknown loud; F: vendored dispatchCommand",
  },
  codegenNativeComponent: {
    status: "partial",
    limits:
      "S: 27/28 vendored native components hosted on real SevynOS components (codegen names mapped, spec props translated; DebuggingOverlay/VirtualView/LayoutConformance/TextEffect implemented in rn-p3), UnimplementedNativeView loud by design, unknown third-party names throw loud on render, paperComponentNameDeprecated resolution; VirtualView viewport modes Visible/Prerender/Hidden from layout rect vs window (children unmount when Hidden), LayoutConformance strict/compatibility switched, named text effects loud; F: vendored requireNativeComponent + Fabric descriptors for core controls, Drawer/Progress/InputAccessory/DebuggingOverlay/VirtualView Fabric descriptors not yet registered",
  },
  experimental_LayoutConformance: {
    status: "real",
    limits: "strict display:contents, compatibility real box, unknown mode loud",
  },
  findNodeHandle: {
    status: "real",
    limits:
      "yogaId/nativeTag/tag/ref.current resolution, number passthrough, null otherwise",
  },
  processColor: {
    status: "real",
    limits: "hex/rgb/rgba to ARGB int; unparseable loud",
  },
  registerCallableModule: {
    status: "real",
    limits:
      "Track 3: bridgeless RN$registerCallableModule forwarding + local lazy registry, factory resolved once",
  },
  requireNativeComponent: {
    status: "partial",
    limits:
      "S: same hosted/loud registry as codegenNativeComponent; F: vendored requireNativeComponent",
  },
  unstable_DEFAULT_INITIAL_NUM_TO_RENDER: {
    status: "real",
    limits: "vendored constant 7, shared rn-virtual.js both copies",
  },
  unstable_VirtualArray: {
    status: "real",
    limits: "copied-array VirtualCollection {size, at}, RangeError out of bounds, input mutation isolated",
  },
  unstable_VirtualColumn: {
    status: "real",
    limits: "initial 7 + spacer estimate, paginates as spacer enters scroll-parent prerender threshold (window-rect poll, no native intersection signal yet)",
  },
  unstable_VirtualColumnGenerator: {
    status: "real",
    limits: "initial 7, spacer height window/7 fallback, next() fill/item-size from DOM siblings or measured item layout",
  },
  unstable_VirtualRow: {
    status: "real",
    limits: "initial 7 + spacer estimate, paginates as spacer enters scroll-parent prerender threshold (window-rect poll, no native intersection signal yet)",
  },
  unstable_createVirtualCollectionView: {
    status: "real",
    limits: "layout+generator contract, item memoization by identity, spacer refinement, Hidden ignored; pagination via spacer window-rect poll",
  },
  unstable_getScrollParent: {
    status: "real",
    limits: "nearest ScrollView ancestor incl. self over reconciler {type,parent} and DOM {nodeName,parentElement} shapes, null at root",
  },
  unstable_NativeText: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  unstable_NativeView: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  unstable_TextAncestorContext: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  unstable_VirtualView: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  useAnimatedColor: {
    status: "real",
    limits: "Track 3: stable Animated.Color per component, stopAnimation on unmount",
  },
  useAnimatedValue: {
    status: "real",
    limits: "Track 3: stable Animated.Value per component, stopAnimation on unmount",
  },
  useAnimatedValueXY: {
    status: "real",
    limits: "Track 3: stable Animated.ValueXY per component, stopAnimation on unmount",
  },
  useColorScheme: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  usePressability: {
    status: "partial",
    limits:
      "Track 3: Pressability state machine (delayPressIn/Out, minPressDuration, long press, terminate, cancelable); limits: press-rect move-out deactivation needs renderer coordinates, hover/focus handlers no-op",
  },
  useWindowDimensions: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
};

// optional: true = the vendored spec is only ever reached via
// TurboModuleRegistry.get() (never getEnforcing); get() returns
// null for it unless host/special provides it, so vendor null
// fallbacks run. KeyboardObserver is optional in the vendor but
// provided for real (vendored Keyboard assumes it on 'ios').
const TURBO_SPECS = {
  AppState: {
    status: "partial",
    limits:
      "P1: windowState/shell.focusedApp poll 250ms emits appStateDidChange/FocusChange; focus needs status.read; no memoryWarning signal",
  },
  Appearance: {
    optional: true,
    status: "partial",
    limits:
      "P2 JS: OS mode setting + override + change polling; Fabric native module system scheme not fed yet",
  },
  CPUTimeCxx: {
    status: "loud-unsupported",
    limits: "real implementation; semantic probes in conformance tests",
  },
  Clipboard: { status: "real", limits: "host TextClipboard/Wayland selection" },
  DevMenu: {
    status: "partial",
    limits: "real menu registry; show via host notify, loud without host",
  },
  DevSettings: {
    status: "partial",
    limits: "real addMenuItem registry; reload via host verb or loud",
  },
  DeviceInfo: {
    status: "real",
    limits: "Track 3: getConstants live Dimensions window/screen",
  },
  ExceptionsManager: {
    status: "loud-unsupported",
    limits: "real implementation; semantic probes in conformance tests",
  },
  FileReaderModule: {
    status: "loud-unsupported",
    limits: "real implementation; semantic probes in conformance tests",
  },
  ImageEditingManager: {
    status: "loud-unsupported",
    limits: "real implementation; semantic probes in conformance tests",
  },
  ImageLoader: {
    status: "partial",
    limits:
      "P1: S/R host Sevyn.imageInfo probe; Fabric ImageLoader TurboModule over SevynImageManager (getSize/getSizeWithHeaders/prefetchImage/queryCache, remote fetch warms disk cache; headers ignored)",
  },
  ImageStoreManager: {
    status: "loud-unsupported",
    limits: "real implementation; semantic probes in conformance tests",
  },
  NativeAnimatedModule: {
    optional: true,
    status: "real",
    limits: "host AnimatedModule passthrough",
  },
  NativeDeviceInfo: {
    status: "real",
    limits: "Track 3: alias of DeviceInfo, live Dimensions constants",
  },
  NativeDOMCxx: {
    optional: true,
    status: "partial",
    limits:
      "Track 3: host NativeDOM JSI passthrough shape-validated; absent off-host (optional get null), no JS DOM implementation",
  },
  NativeFantomCxx: { status: "loud-unsupported", limits: "test-only" },
  NativeFantomTestSpecificMethodsCxx: { status: "loud-unsupported", limits: "test-only" },
  NativeIdleCallbacksCxx: {
    status: "partial",
    limits:
      "Track 3: requestIdleCallback/cancel with IdleDeadline shape and timeout; blocker: no host idle signal, runs next macrotask with 50ms budget",
  },
  NativeMicrotasksCxx: {
    status: "partial",
    limits:
      "Track 3: host queueMicrotask when present, else setTimeout fallback (promise path recurses through setImmediate); blocker: macrotask ordering without host microtask queue",
  },
  NativePerformanceCxx: {
    status: "loud-unsupported",
    limits: "real implementation; semantic probes in conformance tests",
  },
  NativePermissionsAndroid: {
    status: "partial",
    limits: "P3: manifest-grant mapping, unmapped denied, no runtime prompt",
  },
  NativeReactNativeFeatureFlagsCxx: {
    optional: true,
    status: "partial",
    limits:
      "Track 3: host flags passthrough; off-host cxxNativeAnimatedEnabled/useSharedAnimatedBackend answer, other flags absent so vendored JS defaults run",
  },
  Networking: {
    status: "partial",
    limits:
      "Track 3: spec sendRequest(query,callback)/abort/clearCookies/counting surface over env XHR, progress + final URL; limits: headers at completion, blob loud, no cookie jar",
  },
  PermissionsAndroid: {
    optional: true,
    status: "partial",
    limits: "P3: manifest-grant mapping, unmapped denied, no runtime prompt",
  },
  PlatformConstants: {
    status: "real",
    limits:
      "Track 3: full PlatformConstants shape from host (osVersion/systemName/interfaceIdiom/reactNativeVersion)",
  },
  SampleTurboModule: { status: "loud-unsupported", limits: "sample only" },
  SegmentFetcher: {
    status: "loud-unsupported",
    limits: "real implementation; semantic probes in conformance tests",
  },
  SettingsManager: {
    status: "loud-unsupported",
    limits: "real implementation; semantic probes in conformance tests",
  },
  SevynMaps: {
    status: "partial",
    limits:
      "Track 3: host maps commands module passthrough shape-validated; absent off-host loud proxy, no JS maps implementation",
  },
  SourceCode: {
    status: "loud-unsupported",
    limits: "real implementation; semantic probes in conformance tests",
  },
  StatusBarManager: {
    status: "partial",
    limits:
      "paint: JS StatusBar stack/setStatus + phone shell consumption; no Fabric native module",
  },
  ToastAndroid: {
    status: "partial",
    limits: "P3: Sevyn.notify/status toast, constants real; gravity not positioned",
  },
  UIManager: {
    status: "partial",
    limits:
      "Track 3: same factory as JS UIManager (measure family, config, JS responder); paper mount APIs loud",
  },
  Vibration: {
    status: "partial",
    limits: "P3: host vibrate / gamepad rumble / loud warning; pattern + cancel",
  },
  WebSocketModule: {
    status: "real",
    limits: "real implementation; semantic probes in conformance tests",
  },
  AccessibilityInfo: {
    optional: true,
    status: "partial",
    limits:
      "P3: provided for real (settings queries, announce, recommended timeout); vendor get() no longer null",
  },
  AccessibilityManager: {
    optional: true,
    status: "partial",
    limits:
      "P3: provided for real (state queries, announce); Fabric setAccessibilityFocus loud",
  },
  ActionSheetManager: {
    optional: true,
    status: "partial",
    limits: "P1: share + action sheet via system dialog window; needs cli.exec",
  },
  AlertManager: {
    optional: true,
    status: "partial",
    limits:
      "P1: alertWithArgs via system dialog window, callback index/value real; needs cli.exec",
  },
  BlobModule: {
    optional: true,
    status: "loud-unsupported",
    limits:
      "env Blob/File are JS; native blob store absent, optional get returns null (BlobManager.isAvailable false)",
  },
  DevLoadingView: {
    optional: true,
    status: "loud-unsupported",
    limits: "dev-only; optional get returns null",
  },
  DeviceEventManager: {
    optional: true,
    status: "partial",
    limits: "P3: invokeDefaultBackPressHandler exits via Sevyn.closeApp",
  },
  DialogManagerAndroid: {
    optional: true,
    status: "loud-unsupported",
    limits: "Android dialog absent; optional get returns null",
  },
  FrameRateLogger: {
    optional: true,
    status: "loud-unsupported",
    limits: "dev perf logger absent; optional get returns null",
  },
  HeadlessJsTaskSupport: {
    optional: true,
    status: "loud-unsupported",
    limits: "no headless tasks; optional get returns null",
  },
  I18nManager: {
    optional: true,
    status: "partial",
    limits:
      "P3: provided for real (RTL constants from OS language); layout mirroring not flipped",
  },
  IntentAndroid: {
    optional: true,
    status: "loud-unsupported",
    limits: "Android intents absent; optional get returns null",
  },
  JSCHeapCapture: {
    optional: true,
    status: "loud-unsupported",
    limits: "dev-only; optional get returns null",
  },
  LinkingManager: {
    optional: true,
    status: "real",
    limits:
      "P1: sevyn open registry, Promise shapes + url events poll 3s; needs cli.exec",
  },
  LogBox: {
    optional: true,
    status: "loud-unsupported",
    limits: "dev-only; optional get returns null",
  },
  NativeAnimatedTurboModule: {
    optional: true,
    status: "loud-unsupported",
    limits:
      "host provides NativeAnimatedModule, not the turbo variant; optional get returns null",
  },
  NativeIntersectionObserverCxx: {
    optional: true,
    status: "loud-unsupported",
    limits: "no host observer; optional get returns null",
  },
  NativeMutationObserverCxx: {
    optional: true,
    status: "loud-unsupported",
    limits: "no host observer; optional get returns null",
  },
  NativeResizeObserverCxx: {
    optional: true,
    status: "loud-unsupported",
    limits: "no host observer; optional get returns null",
  },
  NativeViewTransitionCxx: {
    optional: true,
    status: "loud-unsupported",
    limits: "no host view transitions; optional get returns null",
  },
  PushNotificationManager: {
    optional: true,
    status: "loud-unsupported",
    limits: "no push service; optional get returns null",
  },
  ReactDevToolsRuntimeSettingsModule: {
    optional: true,
    status: "loud-unsupported",
    limits: "dev-only; optional get returns null",
  },
  ReactDevToolsSettingsManager: {
    optional: true,
    status: "loud-unsupported",
    limits: "dev-only; optional get returns null",
  },
  RedBox: {
    optional: true,
    status: "loud-unsupported",
    limits: "dev-only; optional get returns null",
  },
  ShareModule: {
    optional: true,
    status: "partial",
    limits: "P1: share via system dialog, Copy/Open-in-Browser targets; needs cli.exec",
  },
  SoundManager: {
    optional: true,
    status: "loud-unsupported",
    limits: "no host sound manager module; optional get returns null",
  },
  Timing: {
    optional: true,
    status: "loud-unsupported",
    limits: "env timers are JS; native timing absent, optional get returns null",
  },
  KeyboardObserver: {
    optional: true,
    status: "partial",
    limits:
      "real addListener/removeListeners module; events poll host keyboard signal 250ms, Will fires with Did (no host will phase), no changeFrame events",
  },
};

module.exports = { RN_EXPORTS, TURBO_SPECS };
