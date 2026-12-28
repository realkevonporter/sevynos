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
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  ActionSheetIOS: {
    status: "partial",
    limits:
      "P1: options render in the system alert dialog; share sheet targets are Copy/Open-in-Browser only; needs cli.exec",
  },
  ActivityIndicator: {
    status: "partial",
    limits:
      "P1 S/R: animated 8-dot spinner, size/color/animating/hidesWhenStopped; Fabric descriptor not built (empty box there)",
  },
  Alert: {
    status: "partial",
    limits:
      "P1: system dialog window (sevyn dialog request), buttons/prompt callbacks real; login-password is one secure field, keyboardType ignored, needs cli.exec; window close = cancel/onDismiss",
  },
  Animated: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  AppRegistry: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  AppState: {
    status: "partial",
    limits:
      "P1: currentState + change/focus/blur from windowState/shell.focusedApp poll 250ms; focus distinction needs status.read; memoryWarning never fires (no host signal)",
  },
  Appearance: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  AssetRegistry: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  BackHandler: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  Button: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  Clipboard: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  DevMenu: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  DevSettings: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  DeviceEventEmitter: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  DeviceInfo: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  Dimensions: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  DrawerLayoutAndroid: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  DynamicColorIOS: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  Easing: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  EventEmitter: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  FlatList: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  I18nManager: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  Image: {
    status: "partial",
    limits:
      "P1 S/R load events via host Sevyn.imageInfo decode probe (onLoadStart/onLoad/onError/onLoadEnd, defaultSource, getSize/prefetch); remote/data do not paint in reconciler (onError), numeric Metro assets do not paint; Fabric paints remote via disk cache but emits no load events yet; tintColor/blurRadius not painted",
  },
  ImageBackground: {
    status: "partial",
    limits:
      "P1: forwards source/defaultSource/load events/resizeMode to Image; same limits as Image",
  },
  InputAccessoryView: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  InteractionManager: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  Keyboard: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  KeyboardAvoidingView: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  LayoutAnimation: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  Linking: {
    status: "real",
    limits:
      "P1: sevyn open registry on Fabric + shim; url events/initial URL poll 3s; needs cli.exec on host; sendIntent rejects Unsupported (iOS semantics)",
  },
  LogBox: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  Modal: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  NativeAppEventEmitter: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  NativeComponentRegistry: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  NativeEventEmitter: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  NativeModules: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  Networking: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  PanResponder: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  PermissionsAndroid: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  PixelRatio: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  Platform: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  PlatformColor: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  Pressable: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  ProgressBarAndroid: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  PushNotificationIOS: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  ReactNativeVersion: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  RefreshControl: {
    status: "partial",
    limits:
      "P1 S/R: ScrollView pull-past-64 fires onRefresh once, header spinner/title; Fabric descriptor not built, no drag physics",
  },
  RootTagContext: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  SafeAreaView: {
    status: "partial",
    limits:
      "P1 both shim copies: host Sevyn.safeAreaInsets truth table (window mode), edges/mode padding/margin; insets refresh on re-render, no live subscription (single host metrics slot owned by safe-area-context); Fabric SafeAreaView descriptor mounts as plain view",
  },
  ScrollView: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  SectionList: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  Settings: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  Share: {
    status: "partial",
    limits:
      "P1: system share dialog, Promise resolves sharedAction/dismissedAction; targets Copy/Open-in-Browser only; needs cli.exec; off-host rejects, never fake-dismissed",
  },
  StatusBar: {
    status: "partial",
    limits:
      "P2: state recorded + Sevyn.setStatus forwarded; shell does not consume statusBar.* keys yet, no stack-entry API",
  },
  StyleSheet: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  Switch: {
    status: "partial",
    limits:
      "P1 S/R: value/disabled/trackColor/thumbColor/onValueChange/onChange; Fabric descriptor not built",
  },
  Systrace: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  Text: {
    status: "partial",
    limits:
      "P1 nested runs paint per-run (inherited font props, decoration rects) + textAlign center/right/justify in R and Fabric Paragraph; italic has no host face (upright), inline View/Image in paragraph not laid out",
  },
  TextInput: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  ToastAndroid: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  Touchable: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  TouchableHighlight: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  TouchableNativeFeedback: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  TouchableOpacity: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  TouchableWithoutFeedback: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  TurboModuleRegistry: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  UIManager: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  UTFSequence: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  Vibration: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  View: {
    status: "partial",
    limits:
      "P1 border width/color/style (uniform host stroke SDF, per-side/dashed/dotted side rects), shadow/elevation/boxShadow layered alpha, per-corner radii in R+F mount and both painters; inset boxShadow not painted, dashed corners square",
  },
  VirtualViewMode: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  VirtualizedList: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  VirtualizedSectionList: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  codegenNativeCommands: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  codegenNativeComponent: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; must fail loudly, never silent success",
  },
  experimental_LayoutConformance: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  findNodeHandle: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  processColor: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  registerCallableModule: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  requireNativeComponent: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  unstable_DEFAULT_INITIAL_NUM_TO_RENDER: {
    status: "partial",
    limits: "unstable vendor export; named limits in AUDIT P1-P3",
  },
  unstable_VirtualArray: {
    status: "partial",
    limits: "unstable vendor export; named limits in AUDIT P1-P3",
  },
  unstable_VirtualColumn: {
    status: "partial",
    limits: "unstable vendor export; named limits in AUDIT P1-P3",
  },
  unstable_VirtualColumnGenerator: {
    status: "partial",
    limits: "unstable vendor export; named limits in AUDIT P1-P3",
  },
  unstable_VirtualRow: {
    status: "partial",
    limits: "unstable vendor export; named limits in AUDIT P1-P3",
  },
  unstable_createVirtualCollectionView: {
    status: "partial",
    limits: "unstable vendor export; named limits in AUDIT P1-P3",
  },
  unstable_getScrollParent: {
    status: "partial",
    limits: "unstable vendor export; named limits in AUDIT P1-P3",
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
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  useAnimatedValue: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  useAnimatedValueXY: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  useColorScheme: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  usePressability: {
    status: "partial",
    limits: "named limits in AUDIT P1-P3; semantics not fully conformant",
  },
  useWindowDimensions: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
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
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  Clipboard: { status: "real", limits: "host TextClipboard/Wayland selection" },
  DevMenu: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  DevSettings: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  DeviceInfo: { status: "partial", limits: "Dimensions constants only" },
  ExceptionsManager: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  FileReaderModule: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  ImageEditingManager: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  ImageLoader: {
    status: "partial",
    limits:
      "P1: host Sevyn.imageInfo decode probe backs Image load events/getSize/prefetch in S/R; Fabric ImageManager decodes/fetches but emits no load events",
  },
  ImageStoreManager: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  NativeAnimatedModule: {
    optional: true,
    status: "real",
    limits: "host AnimatedModule passthrough",
  },
  NativeDeviceInfo: {
    status: "partial",
    limits: "Dimensions constants only (alias of DeviceInfo)",
  },
  NativeDOMCxx: { optional: true, status: "partial", limits: "host passthrough" },
  NativeFantomCxx: { status: "loud-unsupported", limits: "test-only" },
  NativeFantomTestSpecificMethodsCxx: { status: "loud-unsupported", limits: "test-only" },
  NativeIdleCallbacksCxx: {
    status: "partial",
    limits: "setTimeout fallback, IdleDeadline shape",
  },
  NativeMicrotasksCxx: {
    status: "partial",
    limits: "setTimeout queueMicrotask fallback",
  },
  NativePerformanceCxx: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  NativePermissionsAndroid: { status: "partial", limits: "manifest grants" },
  NativeReactNativeFeatureFlagsCxx: {
    optional: true,
    status: "partial",
    limits: "two flags",
  },
  Networking: {
    status: "partial",
    limits:
      "P2 env fetch/XHR binary/Abort/Headers; CLI transport 64KiB, no NUL, binary response UTF-8-bound",
  },
  PermissionsAndroid: { optional: true, status: "partial", limits: "manifest grants" },
  PlatformConstants: {
    status: "partial",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  SampleTurboModule: { status: "loud-unsupported", limits: "sample only" },
  SegmentFetcher: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  SettingsManager: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  SevynMaps: { status: "partial", limits: "host maps module" },
  SourceCode: {
    status: "loud-unsupported",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  StatusBarManager: {
    status: "partial",
    limits: "P2 JS StatusBar state/setStatus; no Fabric native module",
  },
  ToastAndroid: { status: "loud-unsupported", limits: "P3" },
  UIManager: {
    status: "partial",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  Vibration: { status: "loud-unsupported", limits: "P3" },
  WebSocketModule: {
    status: "real",
    limits: "no real SevynOS implementation yet; calls fail loudly",
  },
  AccessibilityInfo: {
    optional: true,
    status: "loud-unsupported",
    limits: "P3 a11y; optional get returns null, vendor fallback runs",
  },
  AccessibilityManager: {
    optional: true,
    status: "loud-unsupported",
    limits: "P3 a11y; optional get returns null, vendor fallback runs",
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
    status: "loud-unsupported",
    limits: "no host device-event manager; optional get returns null",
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
    status: "loud-unsupported",
    limits: "P3 i18n; optional get returns null, vendor defaults run",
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
