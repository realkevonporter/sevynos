"use strict";
// RN conformance inventory (P0, 2026-12-27). Every vendored RN public
// export and every native spec name MUST be classified here:
//   real              — SevynOS-side implementation, semantics tested
//   partial           — works for named subset; limits stated, P1-P3 owns rest
//   loud-unsupported  — no real implementation; calls must fail loudly
//                       (ERR_SEVYNOS_UNSUPPORTED), never silent success
// HONESTY CORRECTION (2026-12-30, Kevon): "real" here means
// classified + probe-tested, NOT full behavior parity. Behavior-
// parity audit (v2/app-build/RN-GAP-AUDIT-20261230.md): RN 18 real /
// 80 partial / 0 loud after Wave D modules (2026-12-30:
// StyleSheet/NativeModules/TurboModuleRegistry promoted with
// behavior tests; Image/AppRegistry/Platform/Dimensions/
// Appearance/Alert/ActionSheet/Share/Linking/AppState/Keyboard/
// Animated/UIManager/LogBox narrowed but still partial), turbo
// 16/26/21, Expo 4/30/5. Do not quote
// 98/0 as full RN support.
// Unclassified = CI failure (test-rn-inventory.js) and, for turbo
// modules, getEnforcing throws / get returns null at runtime.
// Identical copies: v2/app-build/stubs/ + v2/tokrah/shim/ (parity-tested).
// Update this file in the same PR that changes any surface's status.
const RN_EXPORTS = {
  AccessibilityInfo: {
    status: "real",
    limits:
      "Track P: settings queries + events, announce queue (host speak/tts when present, else status+log), screen-reader engine traversal/describe/activate over renderer a11y tree, setAccessibilityFocus/sendAccessibilityEvent reconciler + native specs via registered renderer hooks; Fabric-only surface with no renderer tree warns loud",
  },
  ActionSheetIOS: {
    status: "real",
    limits:
      "Wave D: system dialog options sheet (cancel/destructive/disabled indices forwarded, tintColor applied), dismissal reports cancel index, dismissActionSheet kills the dialog process (sevyn dialog dismiss); anchor loud-warned (dialog is a window, not an anchored popover); needs cli.exec; GF65 proof owed",
  },
  ActivityIndicator: {
    status: "real",
    limits:
      "animated 8-dot spinner size/color/animating/hidesWhenStopped S/R + Fabric descriptor; semantic probes",
  },
  Alert: {
    status: "real",
    limits:
      "Wave D: system dialog window, buttons/prompt (plain-text default)/login-password two fields/keyboardType filtering, cancelable:false re-presents until a button is chosen, plain button callback receives no argument, prompt string, login-password {login,password}; cancel/onDismiss on window close; needs cli.exec; GF65 proof owed",
  },
  Animated: {
    status: "real",
    limits:
      "Track 3 + Wave D: full JS engine (timing/spring/decay vendored formulas, ValueXY/Color, arithmetic nodes, event/forkEvent, tracking, parallel/loop) + Fabric native AnimatedModule; Animated.SectionList wired, Animated.Image wraps SevynImage, attachNativeEvent wraps the JS handler (detach restores); useNativeDriver on the reconciler path loud-warns once per kind and runs JS-driven (never silently ignored); Fabric native-driver frames coalesce to latest present ~60Hz",
  },
  AppRegistry: {
    status: "real",
    limits:
      "Wave D: registerComponent/Runnable/Section/Config, getComponent/getRunnable/getAppKeys/getSectionKeys/getSections/getRegistry, wrapper/root-view-style/component-provider hooks, headless tasks run in-process (no OS headless scheduler), runApplication honours+returns rootTag and throws unregistered like vendored, unmount only live roots; one live root surface per process",
  },
  AppState: {
    status: "real",
    limits:
      "Wave D: currentState unknown off-host (no fabricated active), event-driven via renderer window-state channel when present (poll fallback), minimized=background/inactive from snapshot, memoryWarning from host counter; focus distinction needs status.read",
  },
  Appearance: {
    status: "real",
    limits:
      "Wave D: override + system scheme (host colorScheme/settings mode), null off-host (no fabricated light), setColorScheme forwards to shared appearance state + host verb, event-driven refresh via renderer status channel (poll fallback), Fabric native module forwards appearanceChanged",
  },
  AssetRegistry: {
    status: "real",
    limits:
      "Track 3: registerAsset/getAssetByID 1-based Metro ids (+ register/getByID aliases), conformance-tested",
  },
  BackHandler: {
    status: "real",
    limits:
      "handler stack reverse-order, exitApp=Sevyn.closeApp, Escape dispatch in renderer / host onBackPress",
  },
  Button: {
    status: "real",
    limits:
      "Wave A: testID/accessibilityRole/Label/Hint/State/Actions forwarded, disabled gates, pressed opacity feedback; color is background (RN iOS: text colour — named divergence), touchSoundDisabled/TV props unimplemented",
  },
  Clipboard: {
    status: "real",
    limits:
      "host TextClipboard/Wayland selection (F+S); S off-host in-process with loud warning; image clipboard loud-unsupported",
  },
  DevMenu: {
    status: "real",
    limits:
      "registered menu items presented in system dialog, chosen handler runs; loud without host",
  },
  DevSettings: {
    status: "real",
    limits:
      "Track 1: addMenuItem registry + DevMenu dialog, reload/reloadWithReason via host Sevyn.reload (host re-execs same argv, app restarts in place; loud off-host), onFastRefresh, setProfilingEnabled via Systrace, toggleElementInspector status, shake-to-show recorded (no desktop shake sensor)",
  },
  DeviceEventEmitter: {
    status: "real",
    limits:
      "addListener/emit/removeAllListeners EventEmitter semantics; no native device-event source beyond host emitter bridge",
  },
  DeviceInfo: {
    status: "real",
    limits:
      "Track 3: getConstants live Dimensions window/screen from host, conformance-tested",
  },
  Dimensions: {
    status: "real",
    limits:
      "Track 3 + Wave D: window/screen host metrics, set() physical-pixel conversion, change events event-driven via renderer surface-size channel (poll fallback only without it), off-host 800x500 default loud-warned as not measured, screen falls back to window when host publishes no screen metrics, unknown dim/event throws",
  },
  DrawerLayoutAndroid: {
    status: "real",
    limits:
      "ref open/close, edge-swipe gesture with slide/state callbacks, scrim, position/width, drawerLockMode, keyboardDismissMode on-drag, statusBarBackgroundColor",
  },
  DynamicColorIOS: {
    status: "real",
    limits:
      "vendored {dynamic:{light,dark,highContrastLight,highContrastDark}} marker; paint-time resolution in reconciler renderer (flattenStyle + scheme-flip re-present) and Fabric (SevynOS PlatformColorParser sentinel table + mount resolution + scheme-flip re-present); high-contrast from accessibilityHighContrast setting; fallback chain HC/scheme/other-scheme",
  },
  Easing: {
    status: "real",
    limits:
      "vendored easing formulas (linear/quad/cubic/bezier/elastic/bounce etc); pure JS, no native driver",
  },
  EventEmitter: {
    status: "real",
    limits:
      "addListener/once/removeListener/listenerCount JS semantics; no native emitter backing",
  },
  FlatList: {
    status: "real",
    limits:
      "VirtualizedList model: windowed, stickyHeaderIndices overlay, viewability pairs, separators highlight/updateProps, CellRendererComponent, batching; no native cell recycling (that is LegendList), Fabric-mode vendored path sticky unproven GF65",
  },
  I18nManager: {
    status: "real",
    limits:
      "Track R: RTL state from force/allow + OS language, constants truthful, i18n.rtl/swap published; reconciler Yoga root RTL + start/end edges + per-node direction, Fabric surface LayoutDirection RTL",
  },
  Image: {
    status: "real",
    limits:
      "Track R + Wave D: array source scale selection (smallest >= display, else largest), incremental onProgress/onPartialLoad from streamed fetch (loud once when transport cannot stream), fadeDuration opacity animation, resizeMethod resize/capInsets loud-warned, placeholder preserves testID/a11y, defaultSource paints during load+after error, real prefetch/prefetchWithMetadata/abortPrefetch, resolveAssetSource pickScale+__packager_asset, SHA-256 cache key (uri+headers), 30s fetch timeout/abort; remote defaultSource does not paint during load; GF65 proof owed",
  },
  ImageBackground: {
    status: "real",
    limits:
      "Wave D: forwards source/defaultSource/loadingIndicatorSource, load/progress/partial events, resizeMode/resizeMethod/capInsets/fadeDuration/blurRadius/tintColor to SevynImage; identity/a11y/layout props on outer View, children over image",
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
    status: "real",
    limits:
      "Wave D: Did-only show/hide/changeFrame from host keyboard signal (no fabricated Will phase; Will listeners never fire), dismiss requests host blur and transitions only on host confirmation, metrics/isVisible read host, scheduleLayoutAnimation via LayoutAnimation",
  },
  KeyboardAvoidingView: {
    status: "real",
    limits:
      "padding/height/position by frame-relative keyboard overlap (layout frame vs keyboard screenY), keyboardVerticalOffset, enabled, contentContainerStyle for position",
  },
  LayoutAnimation: {
    status: "real",
    limits:
      "Track R S: renderer glide/fade/scale next-layout incl. delete ghost paint + create/update scale, onEnd guaranteed; F vendor FabricUIManager onEnd race-guaranteed, visual GF65-unproven",
  },
  Linking: {
    status: "real",
    limits:
      "Wave D: sevyn open registry; canOpenURL host-checks every scheme incl http(s) (off-host false), openSettings propagates launch failure, initial URL is first drained URL and is not emitted as a url event, later URLs emit or buffer until first listener, getInitialURL non-draining; url poll 3s; needs cli.exec; sendIntent rejects unsupported",
  },
  LogBox: {
    status: "real",
    limits:
      "Wave D: ignore patterns/all, install captures warn/error into the store (uninstall restores console), addLog/addConsoleLog/addException/clearAllLogs + listeners/getLogs, LogBox.Surface on-screen component (SevynOS extension, not auto-mounted by shell/apps)",
  },
  Modal: {
    status: "real",
    limits:
      "Wave A: onRequestClose on Escape/hardware-back while visible, visible/animationType/transparent/onShow/onDismiss; presentationStyle/supportedOrientations/statusBarTranslucent/hardwareAccelerated/onOrientationChange ignored (warn-once dev for host props), no focus trap",
  },
  NativeAppEventEmitter: {
    status: "real",
    limits:
      "Track 3: shared device-event bus (addListener/once/emit/removeAllListeners/listenerCount), same bus NativeEventEmitter subscribes to",
  },
  NativeComponentRegistry: {
    status: "real",
    limits:
      "Track 4 S: descriptor registry with stable component identity across get/getWithFallback(+_DEPRECATED alias)/codegen/requireNativeComponent, runtime-config provider (first wins), unstable_hasStaticViewConfig, hosted render + unknown loud on render, fallback renders null; F: vendored registry over SevynOS Fabric descriptors",
  },
  NativeEventEmitter: {
    status: "real",
    limits:
      "Track 3: native counting surface forwarded, shared-bus delivery, once/removeAllListeners/listenerCount, non-null module without addListener/removeListeners throws",
  },
  NativeModules: {
    status: "real",
    limits:
      "Wave D: specials resolve through the turbo registry (NativeModules.X agrees with TurboModuleRegistry.get), has/ownKeys/descriptor truthful over provided specials; unknown modules return undefined exactly like RN (feature detection works; documented divergence removed)",
  },
  Networking: {
    status: "real",
    limits:
      "final-4: RCTNetworking sendRequest/abort/events over env XHR, staged progress, headers emitted at HEADERS_RECEIVED when transport exposes them, final redirect URL, RFC6265 cookie jar, blob request/response via real blob store; limit: staged CLI transport delivers headers+body together at completion on-device",
  },
  PanResponder: {
    status: "real",
    limits:
      "Track 3: gesture-state machine, multi-touch centroid dx/dy/moveX/moveY, vx/vy px/ms, start/end, termination negotiation (renderer asks before ScrollView steal or move-claim steal, reject on refusal)",
  },
  PermissionsAndroid: {
    status: "real",
    limits:
      "Track 1: Android names map to SevynOS permissions, manifest is ceiling (undeclared/unmapped never_ask_again), declared-but-revoked prompts real system dialog via host Sevyn.requestPermission (Allow/Deny/Don't ask again persisted in permissions.json), rationale true when revoked, requestMultiple sequential",
  },
  PixelRatio: {
    status: "real",
    limits:
      "Track 3: get/getFontScale/getPixelSizeForLayoutSize/roundToNearestPixel from live host scale/fontScale",
  },
  Platform: {
    status: "real",
    limits:
      "Wave D: OS sevyn (truthful identity), select precedence sevyn>native>default>ios>android documented (ios tail is iOS-shaped-API compatibility, not identity), Version/constants real-or-null (Brand/Model/Manufacturer/Release/Serial/Fingerprint from host, null when unpublished), isDisableAnimations from host reduce-motion, isPad/isTV/isTesting host-derived; direct OS-branching libraries need sevyn/select support",
  },
  PlatformColor: {
    status: "real",
    limits:
      "vendored {semantic:[names],fallback?} marker; expanded SevynOS system color table + @android:color names identical in JS resolver, reconciler renderer, and Fabric parser; variadic fallback list + {fallback} arg; paint-time scheme resolution both renderers; unknown name loud at call time",
  },
  Pressable: {
    status: "real",
    limits:
      "Wave A renderer: disabled, pressed/hovered/focused style+children functions, onPressIn/Out, onHoverIn/Out, onLongPress+delayLongPress, hitSlop/pressRetentionOffset, pointerEvents, onLayout; onPress fires on button-down (RN: release — named divergence), delayPressIn/Out/android_ripple warn-once unimplemented",
  },
  ProgressBarAndroid: {
    status: "real",
    limits:
      "styleAttr Horizontal bar + Normal/Small/Large/Inverse circular, determinate/indeterminate, animating, accessibilityValue",
  },
  PushNotificationIOS: {
    status: "real",
    limits:
      "Track P: local + scheduled persisted/re-armed, cancel, Dock badge, CLI permissions; remote registration mints persisted per-app device token (sevyn notify register, 0600 registry), register/registrationError events, delivery via sevyn notify push --token to banner + remote event queue (poll/dedupe, initial notification), abandon unregisters; external Sevyn push relay at push.sevynos.org (SEVYN_PUSH_RELAY_URL override, sevyn notify relay reports it): expo-notifications getExpoPushTokenAsync registers the device token for ExponentPushToken[sevyn-...] (loud reject if relay unreachable), relay poll (app JS + overlay sevyn notify relay-poll tick) drains queued remote notifications through sevyn notify push to banner + received listeners",
  },
  ReactNativeVersion: {
    status: "real",
    limits: "{major:0,minor:88,patch:1,prerelease:null} constant matching vendored RN",
  },
  RefreshControl: {
    status: "real",
    limits:
      "P1 S/R + Fabric descriptor (PullToRefreshView/AndroidSwipeRefreshLayout): pull-past-64 fires onRefresh once, rubber-band resistance past threshold, release spring, refreshing header hold then spring closed, header spinner/title, setNativeRefreshing",
  },
  RootTagContext: {
    status: "real",
    limits: "React context default 0; host does not provide per-root tag values",
  },
  SafeAreaView: {
    status: "real",
    limits:
      "host insets live-polled in SafeAreaView, edges array/object additive/maximum/off, padding/margin; provider/hooks live subscription; Fabric vendored descriptor + mount pads children by host-published insets (window mode, env override for probe)",
  },
  ScrollView: {
    status: "real",
    limits:
      "paging/snapToInterval/snapToOffsets + momentum physics (burst velocity, decelerationRate projection, snap glide, edge bounce) in R and Fabric; Wave A: scrollEnabled, keyboardShouldPersistTaps (explicit prop), keyboardDismissMode on-drag/interactive, pointerEvents, onLayout, ref scrollTo/scrollToEnd/flashScrollIndicators; zoom/contentInset/nestedScrollEnabled etc warn-once unimplemented",
  },
  SectionList: {
    status: "real",
    limits:
      "section windowed engine, keyExtractor(item,index,section), inverted, CellRenderer, SectionSeparator, sticky default; JS sticky overlay jitter possible, no native recycling",
  },
  Settings: {
    status: "real",
    limits:
      "get/set/watchKeys/clearWatch persisted in app files dir (rn-settings.json) + host settingsSet when present",
  },
  Share: {
    status: "real",
    limits:
      "system share dialog Copy/Open-in-Falcon only (no other activity types exist), Promise sharedAction/dismissedAction, excludedActivityTypes forwarded to shell; needs cli.exec, off-host rejects; GF65 proof owed",
  },
  StatusBar: {
    status: "real",
    limits:
      "stack push/pop/replace, setBarStyle/setBackgroundColor/setHidden animated params, translucent, networkActivity, currentHeight, Sevyn.setStatus forwarded, phone shell consumes hidden/backgroundColor/barStyle/translucent",
  },
  StyleSheet: {
    status: "real",
    limits:
      "Wave D: create validates plain-object styles, loud-errors unknown attributes, applies preprocessors, freezes sheet+styles, registers numeric ids (non-enumerable __sevynStyleId); flatten resolves ids/arrays/preprocessors, compose vendored identity semantics, hairlineWidth scale-derived round(0.4*scale)/scale, setStyleAttributePreprocessor validated",
  },
  Switch: {
    status: "real",
    limits:
      "P1 S/R + Fabric descriptor (Switch/AndroidSwitch): value/disabled/trackColor/thumbColor/ios_backgroundColor, tap and drag-to-toggle (midpoint/flick settle, fires once on change — Wave A responder/onPress double-fire guard), onChange {value,target}, testID/onLayout/hitSlop/a11y forwarded, setValue correction",
  },
  Systrace: {
    status: "real",
    limits:
      "in-memory trace ring begin/end/async/counter/trace/measure/measureAsync + dump",
  },
  Text: {
    status: "real",
    limits:
      "nested runs per-run paint, textAlign center/right/justify R+Fabric Paragraph, synthetic-oblique italic R+F, inline View/Image attachments R+F; Wave A: numberOfLines + ellipsizeMode head/middle/tail/clip, textTransform, onLayout, pointerEvents; adjustsFontSizeToFit/allowFontScaling/onTextLayout/dataDetectorType warn-once unimplemented, Fabric numberOfLines host-dependent",
  },
  TextInput: {
    status: "real",
    limits:
      "Wave A: keyboardType/inputMode insert filtering, maxLength, editable, autoCapitalize (explicit only; mobile sentences default not applied to physical keyboard), autoCorrect=true warn-once (no engine), returnKeyType/enterKeyHint on submit event, defaultValue uncontrolled, onEndEditing, onKeyPress, onChange, blurOnSubmit/submitBehavior (explicit; desktop default keeps focus), ref focus/blur/clear/isFocused, placeholderTextColor, caretHidden, onContentSizeChange; autoComplete/textContentType/clearButtonMode etc warn-once unimplemented",
  },
  ToastAndroid: {
    status: "real",
    limits:
      "Track R: shell toast pill (desktop+phone ToastOverlay) positioned by gravity TOP/CENTER/BOTTOM + offsets, SHORT/LONG duration, transient — never notification inbox",
  },
  Touchable: {
    status: "real",
    limits:
      "Track 1: Mixin full touchableHandle*/touchableGet* contract over Pressability — press-rect tracking (hitSlop+pressRetentionOffset), highlight/long-press/press-out delays, focus/blur defaults + withoutDefaultFocusAndBlur, responder grant/move/release/terminate/start/termination-request",
  },
  TouchableHighlight: {
    status: "real",
    limits:
      "Wave A: underlayColor pressed feedback + onShow/HideUnderlay via renderer onPressIn/Out, disabled/delayLongPress/hitSlop forwarded; delayPressIn/Out warn-once unimplemented",
  },
  TouchableNativeFeedback: {
    status: "real",
    limits:
      "Track 3: Pressable + JS ripple overlay at press point, Ripple/SelectableBackground/Borderless, useForeground above children, canUseNativeForeground true; ripple is a JS overlay, not a native drawable",
  },
  TouchableOpacity: {
    status: "real",
    limits:
      "Wave A: activeOpacity pressed feedback via renderer onPressIn/Out, disabled/delayLongPress/hitSlop/onLayout forwarded to Pressable host; delayPressIn/Out warn-once unimplemented",
  },
  TouchableWithoutFeedback: {
    status: "real",
    limits:
      "Pressable passthrough, no feedback; single-child/accessibility semantics partial",
  },
  TurboModuleRegistry: {
    status: "real",
    limits:
      "Wave D: get returns provider or null (classified or not), getEnforcing throws for absent loud/host-only-partial/unclassified modules naming inventory classification; host/special providers shape-validated; no loud-proxy divergence remains",
  },
  UIManager: {
    status: "real",
    limits:
      "Track U + Wave D: measure family, view-manager config/constants, JS responder, paper mount APIs against real renderer tree, findSubviewIn hit-testing with pointerEvents none/box-none/box-only (paper + renderer), configureNextLayoutAnimation forwards to renderer animator or reports via onFail/throws loud, sendAccessibilityEvent focus/click sink",
  },
  UTFSequence: {
    status: "real",
    limits:
      "frozen Unicode sequence constants matching vendored RN (deprecated upstream)",
  },
  Vibration: {
    status: "real",
    limits:
      "host Sevyn.vibrate or permitted gamepad rumble, pattern scheduling + cancel stops rumble, capability preflight; hardware without a motor warns loudly (delivery is hardware-dependent)",
  },
  View: {
    status: "real",
    limits:
      "border width/color/style (uniform host stroke SDF, per-side/dashed/dotted side rects clipped to corner radii R+F), shadow/elevation/boxShadow layered alpha + inset rings (Fabric: SevynViewProps parses elevation, shadow-only wrappers form views; reconciler: zIndex sibling paint order), per-corner radii R+F; Wave A: onLayout, pointerEvents, hitSlop (pressable views); delayPressIn/Out/android_ripple warn-once unimplemented",
  },
  VirtualViewMode: {
    status: "real",
    limits:
      "Visible=0 Prerender=1 Hidden=2 frozen, matches VirtualView onModeChange modes",
  },
  VirtualizedList: {
    status: "real",
    limits:
      "lazy getItem (rendered cells only), renderScrollComponent, separators trailing/highlight, denylist ScrollView forwarding; no native recycling",
  },
  VirtualizedSectionList: {
    status: "real",
    limits:
      "lazy section getItem, section cell engine; JS sticky overlay, no native recycling",
  },
  codegenNativeCommands: {
    status: "real",
    limits:
      "Track 4 S: dispatch to hosted instance (dispatchCommand or command method), ref-object unwrapping, renderer command handler for tags/instances, validated supportedCommands, unknown loud; F: vendored dispatchCommand routed to mount commands (drawer/overlay/switch/refresh/scroll/textinput/map)",
  },
  codegenNativeComponent: {
    status: "real",
    limits:
      "Track 4 S: 27/28 vendored native components hosted on real SevynOS components (codegen names mapped, spec props translated; DebuggingOverlay/VirtualView/LayoutConformance/TextEffect in rn-p3), stable identity, paperComponentName/Deprecated resolution, interfaceOnly/excludedPlatforms recorded, UnimplementedNativeView + unknown third-party names loud by design on render, named text effects loud; VirtualView viewport modes, LayoutConformance strict/compatibility; F: vendored requireNativeComponent + SevynOS Fabric descriptors for Switch/Activity/Refresh/Drawer/Progress/InputAccessory/DebuggingOverlay/VirtualView(+Experimental) with mount paint/events/commands, drawer edge-swipe + scrim drag/tap + lock-mode transitions (gesture blocked while locked, commands still work), ProgressBar intrinsic measure (Horizontal 200x12, Small 20, Normal 36, Large 48; style/flex win)",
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
    status: "real",
    limits:
      "Track 4 S: same hosted/loud registry + stable identity as codegenNativeComponent, legacy view-config argument recorded, name validated; F: vendored requireNativeComponent",
  },
  unstable_DEFAULT_INITIAL_NUM_TO_RENDER: {
    status: "real",
    limits: "vendored constant 7, shared rn-virtual.js both copies",
  },
  unstable_VirtualArray: {
    status: "real",
    limits:
      "copied-array VirtualCollection {size, at}, RangeError out of bounds, input mutation isolated",
  },
  unstable_VirtualColumn: {
    status: "real",
    limits:
      "initial 7 + spacer estimate, paginates as spacer enters scroll-parent prerender threshold (window-rect poll, no native intersection signal yet)",
  },
  unstable_VirtualColumnGenerator: {
    status: "real",
    limits:
      "initial 7, spacer height window/7 fallback, next() fill/item-size from DOM siblings or measured item layout",
  },
  unstable_VirtualRow: {
    status: "real",
    limits:
      "initial 7 + spacer estimate, paginates as spacer enters scroll-parent prerender threshold (window-rect poll, no native intersection signal yet)",
  },
  unstable_createVirtualCollectionView: {
    status: "real",
    limits:
      "layout+generator contract, item memoization by identity, spacer refinement, Hidden ignored; pagination via spacer window-rect poll",
  },
  unstable_getScrollParent: {
    status: "real",
    limits:
      "nearest ScrollView ancestor incl. self over reconciler {type,parent} and DOM {nodeName,parentElement} shapes, null at root",
  },
  unstable_NativeText: {
    status: "real",
    limits: "Track R: host Text component export",
  },
  unstable_NativeView: {
    status: "real",
    limits: "Track R: host View component export",
  },
  unstable_TextAncestorContext: {
    status: "real",
    limits: "Track R: React context default false, displayName TextAncestorContext",
  },
  unstable_VirtualView: {
    status: "real",
    limits: "Track R: codegen VirtualView native component (hosted descriptor)",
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
    limits: "Appearance scheme hook; system flips polled, off-host defaults light",
  },
  usePressability: {
    status: "real",
    limits:
      "Track 1: Pressability state machine with press-rect move-out deactivation/re-entry (renderer target size + hitSlop/pressRectOffset vendored defaults), long-press 10px deactivation, delayPressIn/Out, minPressDuration, hover delayHoverIn/Out, focus/blur forwarding, terminate/cancelable",
  },
  useWindowDimensions: {
    status: "real",
    limits: "Dimensions hook; resize via 250ms host poll while subscribed",
  },
};

// optional: true = the vendored spec is only ever reached via
// TurboModuleRegistry.get() (never getEnforcing); get() returns
// null for it unless host/special provides it, so vendor null
// fallbacks run. KeyboardObserver is optional in the vendor but
// provided for real (vendored Keyboard assumes it on 'ios').
const TURBO_SPECS = {
  AppState: {
    status: "real",
    limits:
      "windowState/shell.focusedApp poll emits appStateDidChange/FocusChange + memoryWarning counter; initialAppState unknown off-host (Wave D)",
  },
  Appearance: {
    optional: true,
    status: "real",
    limits:
      "shared appearance state, override + system scheme (null off-host, Wave D), appearanceChanged forwarded to device emitter",
  },
  CPUTimeCxx: {
    status: "loud-unsupported",
    limits: "no host CPU-time module; optional get returns null, dev/profiling only",
  },
  Clipboard: { status: "real", limits: "host TextClipboard/Wayland selection" },
  DevMenu: {
    status: "real",
    limits: "menu registry presented in system dialog, chosen handler runs",
  },
  DevSettings: {
    status: "real",
    limits:
      "Track 1: addMenuItem, reload/reloadWithReason host re-exec, onFastRefresh, setProfilingEnabled, toggleElementInspector, shake recorded",
  },
  DeviceInfo: {
    status: "real",
    limits: "Track 3: getConstants live Dimensions window/screen",
  },
  ExceptionsManager: {
    status: "real",
    limits:
      "reportException/reportFatal/reportSoft log message+stack via Sevyn.log; dismissRedbox no-op (no redbox surface)",
  },
  FileReaderModule: {
    status: "real",
    limits:
      "readAsDataURL/readAsText over env Blob _bytes/arrayBuffer/text/base64 + blob-store blobId + utf8/utf16/latin1 decode; unknown blobId rejects loud",
  },
  ImageEditingManager: {
    status: "partial",
    limits:
      "cropImage PNG decode/crop/displaySize resize/re-encode via stub-skia codec, result in image store; non-PNG/interlaced/16-bit and non-data/store/http uris error via callback",
  },
  ImageLoader: {
    status: "real",
    limits:
      "Track R: getSize/getSizeWithHeaders/prefetchImage/queryCache over SevynImageManager + reconciler probe; headers forwarded to host fetch (validated, cross-origin redirect strips Authorization/Cookie), remote/data warm header-keyed disk cache",
  },
  ImageStoreManager: {
    status: "real",
    limits:
      "in-memory addImageFromBase64/getBase64ForTag/hasImageForTag/removeImageForTag, data: uri passthrough, unknown tag error callback",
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
    status: "real",
    limits:
      "host Meta NativeDOM passthrough, full Spec shape-validated (19 required + optional getElementById/linkRootNode); off-host optional get null per vendored contract, no JS DOM implementation",
  },
  NativeFantomCxx: {
    status: "loud-unsupported",
    limits:
      "test-only Fantom harness spec; optional get returns null, never in production bundles",
  },
  NativeFantomTestSpecificMethodsCxx: {
    status: "loud-unsupported",
    limits:
      "test-only Fantom harness spec; optional get returns null, never in production bundles",
  },
  NativeIdleCallbacksCxx: {
    status: "partial",
    limits:
      "host Meta NativeIdleCallbacks on RuntimeScheduler idle queue (50ms deadline, didTimeout); off-host JS FIFO next-macrotask fallback with same deadline semantics — blocker: no idle signal off-host, runs even when busy",
  },
  NativeMicrotasksCxx: {
    status: "real",
    limits:
      "host Meta NativeMicrotasks (Hermes job queue); off-host captured native queueMicrotask/Promise channel, FIFO before timers, poison-guarded setTimeout degradation only when no native channel (never delegates to live global — build46 recursion)",
  },
  NativePerformanceCxx: {
    status: "partial",
    limits:
      "now/timeOrigin/reportMark/reportMeasure/getMarkTime/clearMarks/clearMeasures/entries/observers real (mark+measure); event/longtask/resource entries, event counts and memory info have no host source (supported types [mark,measure], empty counts/memory), ms resolution",
  },
  NativePermissionsAndroid: {
    status: "real",
    limits:
      "Track 1: same runtime-prompt core as PermissionsAndroid (manifest ceiling, revoked prompts, never_ask_again)",
  },
  NativeReactNativeFeatureFlagsCxx: {
    optional: true,
    status: "real",
    limits:
      "full 88-getter vendored surface: host live C++ values per-flag (87 getters; commonTestFlagWithoutNativeImplementation has no native impl by design) merged over conformance-tested vendored defaults table; animated flags live",
  },
  Networking: {
    status: "real",
    limits:
      "final-4: spec sendRequest(query,callback)/abort/clearCookies/counting over env XHR, progress + headers + final URL + cookie jar + blob store; staged transport delivers headers at completion on-device",
  },
  PermissionsAndroid: {
    optional: true,
    status: "partial",
    limits: "P3: manifest-grant mapping, unmapped denied, no runtime prompt",
  },
  PlatformConstants: {
    status: "real",
    limits:
      "Track 3 + Wave D: PlatformConstants shape from host, Brand/Model/Manufacturer/Release/Serial/Fingerprint real-or-null, osVersion null when unpublished, isDisableAnimations from reduce-motion",
  },
  SampleTurboModule: {
    status: "loud-unsupported",
    limits:
      "sample turbo module from vendored RN; optional get returns null, not a real surface",
  },
  SegmentFetcher: {
    status: "partial",
    limits:
      "load-safe spec; fetchSegment/getSegment callback ERR_SEVYNOS_UNSUPPORTED (no segment server/split bundles on SevynOS), never fake success",
  },
  SettingsManager: {
    status: "real",
    limits:
      "Track 2: shared defaults database persisted rn-settings.json in app files (registry + Settings export one store), setValues/deleteValues really delete, settingsUpdated observations, host defaults seed missing keys; off-host in-process",
  },
  SevynMaps: {
    status: "partial",
    limits:
      "host maps commands module passthrough, full 6-method shape-validated; absent/half-built off-host loud proxy — blocker: no JS maps implementation (map sessions are host-only)",
  },
  SourceCode: {
    status: "real",
    limits:
      "getConstants scriptURL host bundle URL or sevyn://bundle/app.hbc (non-http, no dev server; resolveAssetSource uses AssetRegistry)",
  },
  StatusBarManager: {
    status: "real",
    limits:
      "Track 2: native spec module (iOS+Android shapes) getConstants HEIGHT/getHeight/setStyle/setHidden/setColor/setTranslucent forwarding to shell status channel PhoneShell consumes, statusBarFrameDidChange on frame change; HEIGHT 0 in desktop window",
  },
  ToastAndroid: {
    status: "real",
    limits:
      "Track R: shell toast pill positioned by gravity + offsets, SHORT/LONG, transient",
  },
  UIManager: {
    status: "real",
    limits:
      "Track U: same factory as JS UIManager incl. paper mount APIs and accessibility-event sink",
  },
  Vibration: {
    status: "real",
    limits: "Track R: host vibrate / gamepad rumble / loud warning; pattern + cancel",
  },
  WebSocketModule: {
    status: "real",
    limits:
      "env WebSocket transport over host networking; binary frames and close codes tested",
  },
  AccessibilityInfo: {
    optional: true,
    status: "real",
    limits:
      "Track P: settings queries, announce, recommended timeout, setAccessibilityFocus via registered renderer hooks (loud with no renderer tree)",
  },
  AccessibilityManager: {
    optional: true,
    status: "real",
    limits:
      "Track P: state queries, announce + options, setAccessibilityFocus via registered renderer hooks, content-size multipliers stored/read back",
  },
  ActionSheetManager: {
    optional: true,
    status: "real",
    limits:
      "Wave D: share + action sheet via system dialog, disabled/tintColor/userInterfaceStyle forwarded, anchor loud-warned, dismissActionSheet real dialog dismiss; needs cli.exec",
  },
  AlertManager: {
    optional: true,
    status: "real",
    limits:
      "Wave D: alertWithArgs via system dialog, cancelable:false re-presents, userInterfaceStyle forwarded, callback index/value, login-password/keyboardType; needs cli.exec",
  },
  BlobModule: {
    optional: true,
    status: "real",
    limits:
      "final-4: real blob store createFromParts/release, Networking blob req/resp, FileReader blobId; sendOverSocket needs host socket sender (loud without)",
  },
  DevLoadingView: {
    optional: true,
    status: "loud-unsupported",
    limits: "dev-only; optional get returns null",
  },
  DeviceEventManager: {
    optional: true,
    status: "real",
    limits:
      "Track 2: spec is invokeDefaultBackPressHandler only — exits via shared BackHandler/Sevyn.closeApp; singleton with real listener counting",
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
    status: "real",
    limits:
      "Track R: RTL constants + i18n.rtl publish; Yoga root RTL + Fabric LayoutDirection RTL",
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
      "Wave D: sevyn open registry, canOpenURL host-checks all schemes, openSettings propagates failure, initial URL non-draining/not emitted, later url events buffered until listener; needs cli.exec",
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
    status: "real",
    limits:
      "Track P: local/schedule/badge + remote device-token registration/delivery via on-device push registry + Sevyn push relay (push.sevynos.org) drain poll",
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
    status: "real",
    limits: "share via system dialog Copy/Open-in-Falcon only; needs cli.exec",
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
    status: "real",
    limits:
      "Track 2 + Wave D: addListener/removeListeners singleton; Did-only events from host keyboard signal (250ms poll, no host Will phase — Will never fires), start/end coordinates, height change is frame-change only",
  },
};

// Behavior-parity reclassification (Wave D, 2026-12-30; audit
// RN-GAP-AUDIT-20261230.md). status above = classified/probe-tested;
// parity below = documented props/events/methods behave equivalently
// on the default path. Gate: test-rn-inventory.js partitions every
// export/spec exactly once and prints parity counts — quote those,
// never the status counts, as support level. Wave D promotes
// StyleSheet, NativeModules and TurboModuleRegistry (behavior
// tests: test-rn-wave-d-modules.js). RN parity is 18 real /
// 80 partial / 0 loud.
const RN_PARITY = {
  real: [
    "AssetRegistry",
    "DeviceEventEmitter",
    "Easing",
    "FlatList",
    "EventEmitter",
    "NativeAppEventEmitter",
    "NativeModules",
    "StyleSheet",
    "SectionList",
    "Switch",
    "TurboModuleRegistry",
    "VirtualViewMode",
    "VirtualizedList",
    "VirtualizedSectionList",
    "findNodeHandle",
    "processColor",
    "registerCallableModule",
    "unstable_DEFAULT_INITIAL_NUM_TO_RENDER",
    "unstable_VirtualArray",
    "useAnimatedColor",
    "useAnimatedValue",
    "useAnimatedValueXY",
  ],
  loud: [],
};
const TURBO_PARITY = {
  real: [
    "Clipboard",
    "DevSettings",
    "DeviceInfo",
    "FileReaderModule",
    "ImageLoader",
    "ImageStoreManager",
    "NativeDeviceInfo",
    "NativeMicrotasksCxx",
    "NativePermissionsAndroid",
    "PlatformConstants",
    "SettingsManager",
    "Vibration",
    "WebSocketModule",
    "DeviceEventManager",
    "Networking",
    "UIManager",
  ],
  loud: [
    "CPUTimeCxx",
    "NativeFantomCxx",
    "NativeFantomTestSpecificMethodsCxx",
    "SampleTurboModule",
    "DevLoadingView",
    "DialogManagerAndroid",
    "FrameRateLogger",
    "HeadlessJsTaskSupport",
    "IntentAndroid",
    "JSCHeapCapture",
    "LogBox",
    "NativeAnimatedTurboModule",
    "NativeIntersectionObserverCxx",
    "NativeMutationObserverCxx",
    "NativeResizeObserverCxx",
    "NativeViewTransitionCxx",
    "ReactDevToolsRuntimeSettingsModule",
    "ReactDevToolsSettingsManager",
    "RedBox",
    "SoundManager",
    "Timing",
  ],
};

module.exports = { RN_EXPORTS, TURBO_SPECS, RN_PARITY, TURBO_PARITY };
