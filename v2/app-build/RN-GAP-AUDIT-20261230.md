# RN + Expo behavior-parity gap audit (beyond exports)

Repo: `~/workspace/sevyn-flatlist-complete-20261230/repo` @ `ae819425` (main).
Audit only — no code edited. Scope: `v2/app-build/react-native.js`,
`v2/app-build/stubs/rn-*.js`, `v2/app-build/stubs/stub-expo*.js`,
`v2/app-build/stubs/rn-inventory.js`, `v2/app-build/list-scroll.js`,
`v2/app-build/metro.config.js`, `v2/app-build/build-user-app.mjs`,
`v2/app-build/test-rn-*.js`, `test-expo-real.js`. Spot-checked
`v2/rn/renderer/sevyn-renderer.js` because the five core host components'
prop behavior lives there, not in the shim (see §2). Host C++/Fabric mount
behavior was not audited; where a claim depends on it, it is marked
host-dependent.

## 0. Verdict: the "98 real / 0 partial" claim does not survive a behavior audit

`rn-inventory.js` classifies all 98 RN exports `real` and the gate prints
`RN exports {"real":98}` (verified: `node test-rn-inventory.js` → 43 passed).
That count measures _classified + implemented + probe-tested_, not behavior
parity. 23 of the 98 carry the identical boilerplate limit
`"real implementation; semantic probes in conformance tests"` with no stated
limits at all, including FlatList, Modal, Pressable, Text, TextInput,
StyleSheet, VirtualizedList. Several "real" entries' own `limits` text
describes partial behavior (polling instead of events, JS instead of native
driver, "needs cli.exec", "GF65-unproven", "warns loud").

Honest recount under a behavior-parity bar (below), on the **default build
path** — esbuild + reconciler shim, which is the default
(`build-user-app.mjs:733` bundler default esbuild, `:746` renderer default
reconciler; Fabric/Metro is opt-in):

| Surface                                  | Claimed             | Audited real | Partial | Loud-unsupported |
| ---------------------------------------- | ------------------- | ------------ | ------- | ---------------- |
| RN public exports (98)                   | 98 real / 0 / 0     | **14**       | **78**  | **6**            |
| RN after Wave A (§10)                    | —                   | **15**       | **77**  | **6**            |
| Turbo native specs (63)                  | 36 / 6 / 21         | **16**       | **26**  | **21**           |
| Expo modules mapped (39 incl. expo-font) | "real shared layer" | **4**        | **30**  | **5**            |

Classification bar used here:

- **real** — documented props/events/methods behave equivalently on the
  default path; no known silently-ignored documented input.
- **partial** — works for a subset; some documented props/events/methods
  missing, ignored, approximated (polling, JS-per-frame), host-dependent,
  or silently fake in a corner.
- **loud** — primary function unavailable; throws/rejects/warns
  (`ERR_SEVYNOS_UNSUPPORTED`) instead of faking success. Loud is honest;
  the problem is only that inventory calls some of these "real".

The single most important structural finding: **unimplemented props on host
components are silently ignored, never loud.** The loud-or-real discipline
was applied to modules and exports, not to props. An app passing
`numberOfLines`, `keyboardType`, `scrollEnabled`, `hitSlop`, `onLayout`
gets no error and no behavior. That is the shim pattern Kevon's rule
targets, at prop granularity.

## 1. Six "real" RN exports do not exist on the default path

`exportsObj` in `react-native.js:2724-2833` has 92 RN keys (+BlurView,
`__sevynRenderer`). Six inventory-"real" exports are absent, so the Proxy
at `react-native.js:2835-2849` returns a function that throws
`ERR_SEVYNOS_UNSUPPORTED … unclassified` when rendered/called:

- `TouchableHighlight`, `TouchableWithoutFeedback` — rendering throws.
  (Metro/Fabric path serves the vendored JS, which likely works there;
  `react-native-adapter.js:18` maps TouchableHighlight→Pressable for one
  package. Default esbuild apps crash.)
- `VirtualizedSectionList` — throws on default path; Metro maps it to
  `rn/section-list.js` (`metro.config.js:177`), i.e. SectionList semantics
  under a VirtualizedSectionList name (different props: sections vs
  getItem/getItemCount — wrong component, silently).
- `ReactNativeVersion`, `RootTagContext`, `UTFSequence` — object/context
  exports replaced by a throwing function; property reads
  (`ReactNativeVersion.major`, `RootTagContext.Provider`) silently yield
  `undefined` instead of throwing, which is worse.

The inventory gate never checks that classified exports exist in the shim:
`test-rn-inventory.js` checks vendor→inventory classification and
app-build/Tokrah parity, not inventory→exportsObj presence. That is how
98/0 passed CI. **Feasible fix (small):** implement the six in the shim
(TouchableHighlight/WithoutFeedback over Pressable+Pressability like
TouchableOpacity but with underlay/no-feedback semantics;
VirtualizedSectionList over the section cell engine; the three objects are
trivial constants/context) and add an exportsObj-presence check to the gate.

## 2. Core host components: bare strings, props silently dropped in renderer

`react-native.js:2725-2730`: `View:"View"`, `Text:"Text"`,
`Pressable:"Pressable"`, `ScrollView:"ScrollView"`, `TextInput:"TextInput"`
— no JS wrapper, so no prop validation, defaults, or loud warnings. All
behavior is `v2/rn/renderer/sevyn-renderer.js` (6,930 lines). Grep evidence
(0 occurrences in renderer = prop never read = silently ignored):

**Text** — missing: `numberOfLines` (0), `ellipsizeMode` (0),
`adjustsFontSizeToFit`/`minimumFontScale` (0), `allowFontScaling`/
`maxFontSizeMultiplier` (0), `onTextLayout` (0), `dataDetectorType` (0),
`textBreakStrategy` (0), `suppressHighlighting` (0), `onPress` on nested
Text runs (only Pressable/View press path found), `disabled`. Stock apps
already pass `numberOfLines={1}` (e.g. `v2/apps/src/App.tsx:1174,1184`)
and get untruncated text. Style: `textTransform` (0), `fontVariant` (0),
`textAlignVertical` (0), `includeFontPadding` (0), `writingDirection` (0).
Present: selectable, selectionColor, nested runs, letterSpacing, lineHeight.

**TextInput** — present: value/onChangeText, placeholder(+color),
secureTextEntry, multiline, autoFocus, selection/onSelectionChange,
onSubmitEditing (with nonstandard `{shiftKey}`), onFocus/onBlur.
Missing (all grep 0): `keyboardType`, `inputMode`, `autoCapitalize`,
`autoCorrect`, `autoComplete`, `textContentType`, `returnKeyType`,
`enterKeyHint`, `maxLength`, `editable` (a read-only field is editable!),
`onEndEditing`, `onKeyPress`, `clearButtonMode`, `blurOnSubmit`/
`submitBehavior`, `enablesReturnKeyAutomatically`, `contextMenuHidden`,
`showSoftInputOnFocus`, `caretHidden`, `passwordRules`, `defaultValue`
(uncontrolled mode), ref methods `focus()/blur()/clear()/isFocused()`
(host string ref is a raw instance), `onContentSizeChange` for multiline
autogrow. This is the largest single-component parity hole after lists:
forms, OTP, search, and password fields all depend on these.

**ScrollView** — present: paging/snap/deceleration/bounce physics,
refreshControl, contentOffset, maintainVisibleContentPosition, indicators.
Missing (grep 0): `scrollEnabled` (cannot lock scrolling — modals/drawers
need it), `keyboardShouldPersistTaps`, `keyboardDismissMode`,
`nestedScrollEnabled`, `contentInset`/`contentInsetAdjustmentBehavior`,
`indicatorStyle`, `pinchGestureEnabled`/zoom (`zoomScale`,
`maximumZoomScale`, `minimumZoomScale`), `directionalLockEnabled`,
`alwaysBounceVertical/Horizontal`, `overScrollMode`, `fadingEdgeLength`,
`persistentScrollbar`, `endFillColor`, `scrollToOverflowEnabled`,
`automaticallyAdjustKeyboardInsets`, ref `scrollToEnd`/`flashScrollIndicators`
on the raw component (only via list handle), `onScroll` event shape
completeness unverified (velocity/zoomScale fields).

**View/Pressable** — missing (grep 0): `onLayout` (**never fires anywhere**
— grep 0 in renderer; layout-measured UIs, tooltips, and
`measure`-on-layout patterns silently never run; list-scroll.js:36-38
admits "the renderer never fires onLayout/onScroll/onContentSizeChange"
in reconciler mode), `hitSlop`, `pressRetentionOffset`, `delayLongPress`,
`delayPressIn/Out`, `android_ripple`, `unstable_pressDelay`, `onHoverIn/Out`
(desktop! hover is primary input), `pointerEvents` (0 — overlay
pass-through patterns break), `collapsable`, `needsOffscreenAlphaCompositing`,
`renderToHardwareTextureAndroid`, `shouldRasterizeIOS`, Pressable
`style` as function of `{pressed}` and `children` as function (unverified;
host string receives the function raw), `disabled` on Pressable (Button
comment at `react-native.js:1970` admits "the renderer has no disabled on
Pressable yet"), `accessibilityActions`/`onAccessibilityAction` present
but thin (2 refs). Style object is forwarded wholesale to host
`Sevyn.yogaSetStyle` (`sevyn-renderer.js:1136`), so flex/layout style
parity is host-side and unaudited here; paint-side gaps: `transformOrigin`
(0), per-side border style dashed/dotted is side-rects per inventory.

**Image** (`SevynImage`, `react-native.js:2603-2714`) — real load cycle,
but: array `source` picks `[0]` only, no scale/resolution selection
(`:2428`); `onProgress` fires once at completion with loaded=total, never
incrementally (`:2622`); no `onPartialLoad`; `fadeDuration`,
`resizeMethod`, `capInsets` ignored (passed to host, unread);
`accessibility*`/`testID` dropped while loading/error (placeholder View
keeps only style, `:2660`); children ignored; `Image.prefetch` resolves
`true` always on success path, no `prefetchWithMetadata`/`abortPrefetch`;
`resolveAssetSource` missing `__packager_asset` and returns width/height 0
for remote; cache hash is 32-bit djb2 (`:2454`) — collisions serve wrong
image; remote fetch has no timeout/abort; `defaultSource` paints only
after error, not during load (RN: during load too on iOS).

## 3. Shim components (JS-implemented) — prop/event gaps

- **FlatList/SectionList/VirtualizedList** (`react-native.js:2135-2315`,
  `list-scroll.js`): `separators` is literally `{}` (`:2163,2173,2271`) —
  `separators.highlight/unhighlight/updateProps` missing, separator
  highlight patterns crash. Default `keyExtractor` is index-only (`:2139`);
  RN default uses `item.key` then `item.id` — identity/reorder bugs.
  `listScrollViewProps` (`list-scroll.js:1196-1215`) is a whitelist: every
  other ScrollView prop (keyboardShouldPersistTaps, pagingEnabled,
  snapToInterval, scrollEnabled, bounces, decelerationRate, testID,
  accessibility*) is silently dropped for lists. No
  `CellRendererComponent`, no `renderScrollComponent` (VirtualizedList),
  sticky headers warn-once and don't stick (`list-scroll.js:231`),
  `viewabilityConfigCallbackPairs` honors only the first pair (`:567`),
  SectionList `inverted` silently stripped (`react-native.js:2220-2224`),
  SectionList `keyExtractor` ignored (keys are `i{si}-{index}`,
  `list-scroll.js:1297`), `stickySectionHeadersEnabled` unimplemented,
  `flashScrollIndicators` is a no-op (`list-scroll.js:825`),
  `getScrollResponder/getScrollableNode` return raw node without responder
  methods, `onEndReached` once-per-data-length (RN refires after scroll
  away/back), `extraData` unnecessary (full rerender) but cell memoization
  absent — perf parity gap. VirtualizedList materializes all data via
  getItem (`:2306`) defeating lazy data.
- **Modal** (`:1797-1887`): no `onRequestClose` (back/Escape does nothing),
  `presentationStyle`, `supportedOrientations`, `statusBarTranslucent`,
  `hardwareAccelerated`, `onOrientationChange` ignored; no focus trap /
  accessibility modal semantics; `onShow` fires after animation completes;
  nonstandard `backdropColor`; children of a never-visible Modal still
  mount once `mounted` latches.
- **TouchableOpacity** (`:1998-2000`): one-liner forwarding all props to
  Pressable — `activeOpacity` ignored, **no opacity feedback at all**,
  delay props depend on missing Pressable support.
- **Button** (`:1972-1997`): `testID`, `accessibilityState/Hint` dropped;
  `color` is background (iOS RN: text color); no pressed feedback.
- **Switch** (`:2010-2115`): drag+tap both wired (`onResponderRelease`
  fires and `onPress` fires, `:2070-2095`) — double-toggle risk depends on
  host Pressable dispatch; `onChange` event lacks `target`.
- **ActivityIndicator** (`:1752-1796`): `testID`/a11y props except label
  dropped; named colors don't alpha-fade; interval-driven (battery/perf).
- **RefreshControl** (`:2346-2385`): standalone only spinner+title;
  `progressViewOffset`, `size`, `enabled` ignored; gesture is renderer-side.
- **SafeAreaView** (`:1906-1971`): 1s poll for inset changes; additive mode
  replaces rather than adds to existing padding (`inset` applied under
  style, `:1968`) — `edges` additive semantics wrong when style has padding.
- **ImageBackground** (`:2317-2345`): drops `testID`, accessibility props,
  `onProgress`; no ref forwarding.
- **KeyboardAvoidingView / DrawerLayoutAndroid / ProgressBarAndroid /
  InputAccessoryView** (`rn-p3.js:2943-3270`): implemented, but drawer
  `drawerBackgroundColor`, `statusBarBackgroundColor` (claimed),
  `onDrawerSlide` state values, progress `styleAttr` variants beyond
  Horizontal/circular sizes, and InputAccessory `backgroundColor` are
  approximations; all host-gesture dependent.

## 4. RN modules — behavior gaps

- **AppRegistry** (`:70-102`): missing `registerRunnable`,
  `registerSection`, `getRunnable`, `getRegistry`, `setComponentProvider`,
  `unmountApplicationComponentAtRootTag`, `registerHeadlessTask` (loud
  elsewhere), `runApplication` ignores `rootTag`/fabric options, returns
  fake `{rootTag:1}`.
- **StyleSheet** (`:123-134`): `create` is identity (no validation, no
  freeze, no registered-style ids — `flatten(number)` returns the number);
  `hairlineWidth:1` not `1/scale`; missing
  `setStyleAttributePreprocessor`; `compose` flattens copies instead of
  returning refs (breaks identity memoization); no `absoluteFill` spread
  parity issue beyond that.
- **Platform** (`:170-250`): `OS:"sevyn"` is truthful but breaks every
  library branching `OS==='ios'|'android'` (inventory admits); `select`
  precedence sevyn>native>default>ios>android silently picks iOS over
  Android when both present; `constants` missing most iOS/Android fields
  (`Brand`, `Model`, `Release`, `Serial`, `Fingerprint`, `Manufacturer`);
  `isDisableAnimations` hardcoded false, ignores reduce-motion setting;
  `isTesting` hardcoded false.
- **Dimensions/PixelRatio/Appearance/useColorScheme/useWindowDimensions**:
  250ms/2s polling instead of events (resize/appearance lag, battery);
  `screen` falls back to window size; Appearance in app-build copy cannot
  share registry state, `setColorScheme` forwards nowhere (`:411-432`,
  duplicated dead code block); off-host defaults fabricate 800x500/light.
- **Alert/ActionSheetIOS/Share** (`:949-1247`): need `cli.exec` (loud
  off-host); Alert `cancelable` ignored, button `onPress` always receives
  `""`; ActionSheet `anchor`, `tintColor`, `disabledButtonIndices`
  partially; `dismissActionSheet` is a silent no-op (`:1246`); Share
  `excludedActivityTypes` passed to dialog unverified, only
  Copy/Open-in-Browser activities exist.
- **Linking** (`:1093-1149`): 3s poll for url events; `openSettings`
  swallows failure and resolves anyway (`:1140-1148` — silent fake);
  `canOpenURL` returns true for http(s) unconditionally; `getInitialURL`
  drains the queue (consumes events) and treats first-polled URL as
  initial even if it arrived later; `sendIntent` rejects (iOS semantics,
  honest).
- **AppState/Keyboard** (`:1300-1524`): 250ms polling; Keyboard will/did
  phases fabricated back-to-back with duration 0 (`:1398-1422`);
  `Keyboard.dismiss` fires transition locally whether or not host hid it;
  AppState `inactive` state distinction unverified, focus/blur need
  `status.read`.
- **StatusBar** (`:1549-1638`): stack semantics real, but painting is
  shell-dependent; desktop window has no status bar (`currentHeight` 0);
  animated transitions not animated.
- **Animated** (`rn-p3.js:1286-2178`): deep JS engine (timing/spring/decay/
  interpolation/composition/event all real), but `useNativeDriver` accepted
  and ignored (`:1284`) — every frame is JS + full subtree rerender via
  `createAnimatedComponent` (`:2010-2042`); missing `Animated.SectionList`,
  `attachNativeEvent`; `Animated.Image` wraps host string `"Image"`, not
  SevynImage, so load events/cache path differ.
- **LayoutAnimation** (`rn-p3.js:2337-2422`): renderer glide or instant
  with warning; Fabric visual unproven per inventory.
- **AccessibilityInfo** (`rn-p3.js:326-405`): queries/announce real;
  `isAccessibilityServiceEnabled`/`isTouchExplorationEnabled` alias
  screenReader; no real screen reader traversal on device yet (engine
  exists, shell consumer pending per `:388` comment).
- **Clipboard** (`rn-p3.js:1136-1192`): text real on host, in-process +
  warning off-host; image clipboard loud. **Vibration**: hardware-dependent,
  warns without motor. **PermissionsAndroid**: manifest ceiling + real
  prompt; Android permission names unmapped → never_ask_again.
  **BackHandler**: Escape only, no hardware back on desktop.
  **I18nManager**: RTL state real; layout mirroring host-dependent.
  **PanResponder**: real state machine; termination negotiation depends on
  renderer asking.
- **Networking/UIManager/TurboModuleRegistry/NativeModules** (`rn-core.js`,
  `rn-p3.js:3379+`): Networking staged transport delivers headers+body
  together on device (no streaming progress); UIManager measure family
  warns loud off-surface, `findSubviewIn` no hit-test (`rn-core.js:1943`),
  `configureNextLayoutAnimation` throws (`:1974`); NativeModules unknown =
  loud proxy where RN returns `undefined` (named divergence, breaks
  feature-detection `if (NativeModules.X)`); TurboModuleRegistry host-only
  partial returns loud proxy instead of throwing.
- **InteractionManager/Settings/LogBox/DevSettings/Systrace/
  PushNotificationIOS** (`rn-complete.js`): mostly real; LogBox has no
  on-screen surface (store only); DevSettings reload loud off-host,
  shake recorded not sensed; PushNotificationIOS remote depends on relay
  poll; Systrace is in-memory ring only, no perfetto export.
- **codegenNativeComponent/requireNativeComponent/NativeComponentRegistry**
  (`rn-p3.js:2515-2925`): 27/28 vendored components hosted; unknown
  third-party native components throw loud on render (honest, but means
  any library with a native view — maps, camera, webview, video — cannot
  render unless SevynOS hosts it); spec prop translation is per-component
  hand mapping, unlisted props dropped.
- **unstable_Virtual*** (`rn-virtual.js`): pagination via window-rect poll,
  no native intersection signal; Hidden mode ignored in collection view.

Turbo specs recount (63): loud 21 stands (CPUTimeCxx, Fantom×2,
SampleTurboModule, DevLoadingView, DialogManagerAndroid, FrameRateLogger,
HeadlessJsTaskSupport, IntentAndroid, JSCHeapCapture, LogBox,
NativeAnimatedTurboModule, Intersection/Mutation/ResizeObserver,
ViewTransition, ReactDevTools×2, RedBox, SoundManager, Timing).
Partial 26 = inventory's 6 (ImageEditingManager, NativeIdleCallbacksCxx,
NativePerformanceCxx, PermissionsAndroid, SegmentFetcher, SevynMaps) plus
20 downgraded "real": host-passthrough shape-validated only
(NativeDOMCxx, NativeAnimatedModule, NativeReactNativeFeatureFlagsCxx),
polling/approximated (AppState, Appearance, KeyboardObserver,
LinkingManager), dialog/exec-dependent (ActionSheetManager, AlertManager,
ShareModule, DevMenu), no-op corners (ExceptionsManager dismissRedbox,
SourceCode non-http scriptURL, BlobModule sendOverSocket loud),
shell-dependent (StatusBarManager HEIGHT 0 desktop, ToastAndroid,
PushNotificationManager relay poll, AccessibilityInfo/Manager renderer
hooks, I18nManager). Real 16: Clipboard, DevSettings,
DeviceInfo, FileReaderModule, ImageLoader, ImageStoreManager,
NativeDeviceInfo, NativeMicrotasksCxx, NativePermissionsAndroid,
PlatformConstants, SettingsManager, Vibration, WebSocketModule,
DeviceEventManager, plus Networking and UIManager at JS-surface level
(borderline — moving them to partial makes it 14/28/21).

## 5. Expo modules (39 mapped) — classification and gaps

Only 38 modules are mapped in both bundlers (`test-expo-real.js` list) +
expo-font. **Everything else fails at build time**: expo-camera, expo-av,
expo-sensors, expo-battery, expo-brightness, expo-calendar, expo-contacts,
expo-mail-composer, expo-print, expo-speech, expo-network, expo-cellular,
expo-application, expo-asset, expo-manifests, expo-router (as a package),
expo-navigation-bar, expo-system-ui, expo-task-manager is mapped but
expo-background-fetch is not, etc. There is no Expo inventory file at all —
no equivalent of rn-inventory.js for Expo, so unmapped = build error with
no classification, and mapped modules' limits live only in header comments.

**Real (4):** expo-blur (host BackdropBlur; drops non-style props other
than intensity/tint/pointerEvents — `stub-expo-blur.js:40-50`),
expo-linear-gradient (angle approximation on diagonals, `dither` ignored),
expo-crypto (loud without CSPRNG; MD5 listed but subtle rejects),
expo-font (host registry; `getLoadedFonts` missing).

**Loud (5):** expo-apple-authentication (isAvailable false, sign-in
rejects), expo-iap (connect/purchase reject; product/history warn+empty —
money, correctly stopped), expo-screen-capture (prevent rejects),
expo-splash-screen (resolve false + warn), expo-updates (disabled,
reload/check reject; `resetLatestContext` silent no-op).

**Partial (30), worst first:**

- **expo-image** (`stub-expo-image.js`, the one wired for user apps in
  both bundlers, `build-user-app.mjs:866`, `metro.config.js:114`): remote,
  data, and file URIs render a **grey placeholder rect**; only numeric
  Metro assets paint. `prefetch/clearMemoryCache/clearDiskCache/loadAsync`
  resolve `true`/undefined without doing anything (`:31-34`) — silent
  fakes. The real Fabric adapter (`stub-expo-image-fabric.js`, 331 lines)
  is wired only in Tokrah's metro config, not the user-app toolchain.
  Any .sevyn app using expo-image (the standard Expo image component)
  shows grey boxes for network images on the default path.
- **expo-file-system** (`stub-expo-file-system.js`): `downloadAsync`
  resolves `{status:200, headers:{}, md5:""}` **without downloading**
  (`:281-282`) — silent fake success. `readDirectoryAsync` always `[]`
  (`:280`), `makeDirectoryAsync` no-op resolve (`:279`),
  `Directory.create/delete` no-ops, `Directory.list()` always `[]`,
  `exists` always true (`:212-233`), `getFreeDiskStorageAsync`/
  `getTotalDiskCapacityAsync` resolve 0 (`:284-285`), legacy
  read/write ignore `encoding` (base64 read returns raw), `position`/
  `length` ignored, base64 writes not byte-exact (host UTF-8, `:159-168`),
  `uploadAsync`/`createDownloadResumable`/SAF missing entirely,
  `Paths.bundle` null.
- **expo-video**: reconciler VideoView keeps placeholder (live paint is
  Fabric-only, `stub-expo-video.js:85-90`) — default-path apps get black/
  poster; `nativeControls`, fullscreen, PiP props ignored (`:1175`);
  partial volume/playbackRate loud-warn and snap; thumbnails reject;
  headers/DRM dropped from source; 4-slot cap queues players.
- **expo-audio**: single-track daemon — simultaneous players collapse to
  last-started (mixing impossible, `:25-30`); recording inert
  (`prepareToRecordAsync` rejects, record/pause silent no-ops `:543-547`);
  `setAudioModeAsync`/`setIsAudioActiveAsync` silent resolve, all options
  ignored (`:594-595`); `AudioModule:{}` empty; playbackRate loud, stays 1.
- **expo-sqlite** (`stub-expo-sqlite.js`): hand-rolled SQL subset over JSON
  file. No JOIN, OR, IN, LIKE, GROUP BY, ALTER, CREATE INDEX, foreign
  keys, column types/defaults/unique (except assumed `id` PK); duplicate
  INSERT without OR REPLACE silently pushes a duplicate; INSERT OR IGNORE
  reports `changes:1`; `BEGIN/COMMIT/ROLLBACK` via execAsync are no-ops
  (not atomic); named params unsupported; `getEachAsync`,
  serialize/deserialize, backup missing; `SQLiteProvider` renders children
  without providing context and `useSQLiteContext` throws. Unsupported SQL
  throws loud (good), but supported-looking SQL can silently misbehave
  (duplicates, changes count).
- **expo-notifications**: no categories (`setNotificationCategoryAsync`
  missing), no `useLastNotificationResponse`, no push-token listener,
  calendar/daily/weekly/location triggers unsupported, content
  attachments/categoryId/threadId/sound dropped, handler
  shouldShowBanner/List behavior unverified, channels warn+null.
- **expo-media-library**: permissions always granted (no manifest gate —
  privacy model differs from location), `addListener` never fires silently
  (`:257`), delete/remove return false, albums are directories.
- **expo-image-picker**: single-select only (`selectionLimit`,
  `allowsMultipleSelection` ignored), `allowsEditing`/aspect ignored,
  `quality` ignored, `base64:true` returns `base64:null`, exif null,
  camera options ignored. **expo-document-picker**: `multiple` and
  `copyToCacheDirectory` ignored, only media roots scanned (no arbitrary
  filesystem), filename-menu UI.
- **expo-location**: IP-based fix only (accuracy honest), no GPS/compass/
  background/geofencing (loud), reverse geocode loud without host.
- **expo-constants**: fabricated `deviceYearClass` = current year,
  `installationId` = appId (not per-install), `expoConfig` minimal (no
  `extra`, `scheme`, `android`/`ios` blocks — apps reading
  `Constants.expoConfig.extra` crash/misbehave), `systemFonts:[]`,
  `manifest:{}`. **expo-device**: uptime is app uptime, year class
  fabricated, brand/model hardcoded "SevynOS", `totalMemory:null`.
  **expo-localization**: hardcoded decimal/grouping separators,
  measurementSystem, temperatureUnit, `uses24hourClock:true`,
  `firstWeekday:1`, currency null — wrong for most locales.
- **expo-auth-session**: PKCE verifier/state fall back to `Math.random`
  when CSPRNG absent (`stub-expo-auth-session.js:5`) — security-relevant,
  contradicts expo-crypto's loud stance; uses `Buffer` (may not exist in
  Hermes env); `useAuthRequest` recreates request every render; no
  refresh/revoke; discovery errors swallowed in `useAutoDiscovery`.
- **expo-secure-store**: options silently ignored — `requireAuthentication`
  (biometric gate) dropped without warning, `keychainService`/
  `accessGroup` ignored; `canUseBiometricAuthentication` missing; off-host
  in-memory fallback.
- **expo-sharing**: `isAvailableAsync` always true; shares file URL as
  message+url; `mimeType`/UTI ignored; clipboard fallback resolves as if
  shared. **expo-web-browser**: dismiss/warmUp/coolDown silent resolve,
  browser options ignored. **expo-status-bar**: applies on every render,
  no unmount restore, always calls setHidden. **expo-keep-awake**:
  `useKeepAwake` swallows rejection. **expo-tracking-transparency**:
  get=undetermined but request=denied with no prompt; permission shape
  missing granted/canAskAgain. **expo-glass-effect**: plain Views,
  availability false (honest-ish, visual only). **expo-symbols**: ~50
  glyph subset incl. emoji, unknown name renders "•" silently, tintColor/
  weight/animation ignored. **@expo/ui**: Toggle/Slider/TextField/List/
  Section/Image/ProgressView are plain Views — non-functional controls,
  silent; DateTimePicker is +/- stepper. **expo-widgets**: `reload()`
  silent no-op, no shell widget host proof. **expo-task-manager/
  background-task**: interval-only while app lives, no OS scheduling,
  `getStatusAsync` always AVAILABLE, `triggerTaskWorkerForTestingAsync`
  resolves true without running task. **expo-linking**: 3s poll,
  `openSettings` resolves even if launch fails. **expo-clipboard**:
  image/url clipboard null/false, listener never fires (warned).
  **expo-haptics**: real only with motor/gamepad, rejects otherwise.
  **expo** (core): `requireNativeView` renders children in plain View
  (warned), `requireOptionalNativeModule` always null.

## 6. Tests: what the gates actually prove

- `test-rn-inventory.js` (43 checks, CI quality.yml:931): classification
  completeness + parity + loud-proxy semantics. Does **not** check exports
  exist in shim (§1), prop coverage, or that "real" limits are accurate.
- `test-rn-*.js` (~660 assert/check lines total): semantic probes with fake
  hosts. Good module-logic coverage; no renderer prop coverage (renderer
  is stubbed), no GF65/device proof, no prop-whitelist tests for lists.
- `test-expo-real.js` (127 checks): mostly mapping-presence string checks
  in the two bundler configs + byte-parity + a few functional probes
  (sqlite round-trip, haptics, tasks, push relay). No expo-image,
  file-system download, picker, or constants-shape tests. Its name
  ("expo-real") overstates: it proves modules are _mapped_, not real.
- No test anywhere references `numberOfLines`, `keyboardType`,
  `downloadAsync`, or TouchableHighlight rendering.

## 7. Recount tables

RN exports — real (14): AssetRegistry, DeviceEventEmitter, Easing,
EventEmitter, NativeAppEventEmitter, VirtualViewMode, findNodeHandle,
processColor, registerCallableModule, unstable_DEFAULT_INITIAL_NUM_TO_RENDER,
unstable_VirtualArray, useAnimatedColor, useAnimatedValue,
useAnimatedValueXY.
Loud (6): ReactNativeVersion, RootTagContext, TouchableHighlight,
TouchableWithoutFeedback, UTFSequence, VirtualizedSectionList.
Partial (78): everything else, per §2–§4.

Expo — real (4): blur, linear-gradient, crypto, font.
Loud (5): apple-authentication, iap, screen-capture, splash-screen, updates.
Partial (30): audio, auth-session, background-task, clipboard, constants,
device, document-picker, file-system, glass-effect, haptics, image,
image-picker, keep-awake, linking, localization, location, media-library,
notifications, secure-store, sharing, status-bar, symbols, task-manager,
tracking-transparency, ui, video, web-browser, widgets, expo core,
expo-image-fabric is not counted (unwired for user apps; partial where wired).

## 8. Top gaps ranked by app-breaking impact

1. **expo-image grey placeholders + fake prefetch/cache** on default path.
2. **TextInput missing keyboardType/maxLength/editable/returnKeyType/
   autoCapitalize/defaultValue/ref methods** — forms broken silently.
3. **onLayout never fires; pointerEvents/hitSlop/scrollEnabled ignored** —
   layout-measured and overlay UIs silently wrong.
4. **Six missing RN exports throw** (TouchableHighlight etc.) while
   inventory says real.
5. **expo-file-system downloadAsync fake-200, readDirectory always []**.
6. **Text numberOfLines/ellipsize ignored** (stock apps already hit this).
7. **List separators {}, index-only default keys, ScrollView prop
   whitelist** on FlatList/SectionList.
8. **TouchableOpacity no feedback; Pressable disabled/pressed-style;
   Modal onRequestClose**.
9. **Unmapped Expo modules fail build** (camera/sensors/asset/router…);
   no Expo inventory.
10. **Silent-fake corners**: Linking.openSettings, Share clipboard
    fallback, setAudioModeAsync, widgets reload, @expo/ui controls,
    constants/device/localization fabricated fields, auth-session
    Math.random PKCE fallback, secure-store requireAuthentication dropped.

## 9. Feasible fixes (ordered, smallest first; none done — audit only)

1. Inventory honesty: add exportsObj-presence + boilerplate-limits ban to
   `test-rn-inventory.js`; reclassify per §7; create `expo-inventory.js`
   with same gate over both bundler maps. (Gate-only, no behavior change.)
2. Implement the 6 missing exports in shim; wire
   `stub-expo-image-fabric.js` (or SevynImage-backed expo-image) into
   user-app toolchain; make expo-image statics loud until real.
3. Kill silent fakes: downloadAsync real fetch+write or reject;
   readDirectory/makeDirectory via host file verbs or reject;
   openSettings propagate failure; setAudioModeAsync warn; widgets reload
   warn; auth-session CSPRNG-or-throw; secure-store warn on
   requireAuthentication.
4. Renderer prop wave: onLayout dispatch, pointerEvents, hitSlop,
   scrollEnabled, keyboardShouldPersistTaps; Text numberOfLines/
   ellipsizeMode; TextInput keyboardType/maxLength/editable/
   autoCapitalize/returnKeyType/defaultValue/onEndEditing + ref methods.
   Add warn-once for unknown documented props in dev builds so future
   gaps are loud, not silent.
5. Lists: real separators object, RN default keyExtractor, forward
   ScrollView props instead of whitelist, SectionList keyExtractor +
   inverted, sticky headers.
6. TouchableOpacity opacity feedback, Button testID/a11y, Modal
   onRequestClose + presentationStyle, Switch double-fire guard.
7. Constants/device/localization: read real host values or null, never
   fabricated year/uptime/separators.
8. Expo coverage: map or explicitly loud-stub the common missing modules
   (asset, application, network, battery, brightness, sensors, speech,
   navigation-bar, system-ui) so builds fail with a named reason instead
   of a resolver error; camera is the big one (host camera exists for
   stock app — needs its own wave).

## 10. Wave A update (2026-12-30, renderer props — §9.4 + §9.6 items)

Implemented on the default reconciler path, behavior-tested
(`v2/rn/renderer/test/renderer-props-test.js` 41 checks,
`v2/app-build/test-rn-wave-a-props.js` 38 checks both shim copies;
GF65 proof still owed — merged/CI is not device proof):

- **onLayout** fires after layout presents when the parent-relative
  box changes (RN event shape); TextInput `onContentSizeChange`
  for multiline.
- **pointerEvents** none/box-none/box-only (prop or style) gate
  host hit ops and the JS hit walks; **hitSlop** expands the hit
  rect without expanding paint; pressRetentionOffset honoured on
  press move-out.
- **ScrollView**: `scrollEnabled={false}` blocks the user gesture
  (programmatic scroll still works), `keyboardShouldPersistTaps`
  always/never/handled (explicit prop only), `keyboardDismissMode`
  on-drag/interactive blur on gesture, ref
  scrollTo/scrollToEnd/flashScrollIndicators.
- **Text**: `numberOfLines` + `ellipsizeMode`
  head/middle/tail/clip in measure and paint, `textTransform`.
- **TextInput**: keyboardType/inputMode insert filtering,
  maxLength, editable, autoCapitalize (explicit only — the mobile
  "sentences" default is not applied to a physical keyboard),
  autoCorrect={true} warn-once loud (no engine; false honoured),
  returnKeyType/enterKeyHint on the submit event, defaultValue
  uncontrolled, onEndEditing, onKeyPress, onChange,
  blurOnSubmit/submitBehavior (explicit; desktop default keeps
  focus), ref focus/blur/clear/isFocused, placeholderTextColor,
  caretHidden.
- **Pressable**: disabled, pressed/hovered/focused style and
  children functions, onPressIn/onPressOut, onHoverIn/onHoverOut,
  onLongPress + delayLongPress. onPress still fires on
  button-down (RN: release) — named divergence the shell's
  drag-from-press patterns depend on.
- **Modal** onRequestClose (Escape/back while visible);
  **TouchableOpacity/Highlight** pressed feedback now actually
  fires (renderer onPressIn/Out); **Button** testID/a11y
  forwarding + pressed feedback; **Switch** responder/onPress
  double-fire guard + onChange target + testID/onLayout/hitSlop.
- **Warn-once in dev** for documented-but-unimplemented host
  props (adjustsFontSizeToFit, zoomScale, autoComplete,
  delayPressIn, android_ripple, …) and unknown enum values —
  future gaps are loud, not silent.

Recount under the §0 behavior bar: RN **15 real / 77 partial /
6 loud** (was 14/78/6). Only Switch moves to real — its full
documented surface now behaves. Pressable/Text/TextInput/
ScrollView/Modal/Button/Touchable* narrowed substantially but
remain partial (named limits in rn-inventory.js: delayPressIn/Out,
adjustsFontSizeToFit, autoComplete/textContentType, zoom/
contentInset, presentationStyle, Button color semantics).
Turbo 16/26/21 and Expo 4/30/5 unchanged. Fabric/Metro path
prop parity was not audited here and remains host-dependent.

## Wave B (2026-12-30, Expo parity)

Fixed: expo-image real rendering (remote/data/file/sevyn-app via SevynImage,
real prefetch/loadAsync, clear-cache honest false+warn); expo-file-system
real download/upload/resumable, byte-exact base64/position/length, real
directories/disk (loud without CLI); auth-session PKCE CSPRNG-or-throw;
constants/device/localization real-or-null (no fabricated values);
secure-store requireAuthentication loud; linking openSettings propagates;
sqlite constraints/transactions/named params/getEach/provider real
(JOIN/FK still loud); notifications categories/hooks/triggers loud;
sharing/web-browser/widgets/tasks/tracking/media-library honest-or-loud.
Tests: test-expo-wave-b-{image-fs 72,identity 92,data 115} + expo-real 127.
Parity count unchanged Expo 4 real / 30 partial / 5 loud: touched modules
remain partial (named limits), but silent fakes in them are killed.
GF65 proof owed. AuthRequest throws loud until host gains real CSPRNG.

## Wave D (2026-12-30, RN modules: audit §2 Image + §4)

Fixed: Image array-source scale selection, incremental
onProgress/onPartialLoad from streamed fetch (loud once when the
transport cannot stream), fadeDuration animation,
resizeMethod/capInsets loud, placeholder testID/a11y preserved,
defaultSource during load, real prefetch/prefetchWithMetadata/
abortPrefetch, resolveAssetSource pickScale + __packager_asset,
SHA-256 cache key, 30s fetch timeout/abort. AppRegistry full
surface (Runnable/Section/Config/headless in-process, honest
runApplication rootTag/unregistered/unmount). StyleSheet
validation/freeze/registered ids/flatten/preprocessors,
scale-derived hairlineWidth, compose identity. Platform
constants real-or-null, documented select precedence,
isDisableAnimations from reduce-motion. Dimensions/Appearance
event-driven via renderer channels, null off-host (no fabricated
light/800x500 silence), setColorScheme forwards. Alert
cancelable re-presentation + button argument shapes;
ActionSheet disabled/tint forwarded, anchor loud,
dismissActionSheet real (`sevyn dialog dismiss`, SIGTERM in
sevyn.c, tintColor in shell dialog); Share Copy/Open-in-Falcon
only, honest dismissed. Linking canOpenURL host-checks all
schemes, openSettings propagates, initial URL non-draining and
not emitted, later url events buffered. AppState unknown
off-host, window-state event channel. Keyboard Did-only (no
fabricated Will), dismiss only on host confirmation. Animated
SectionList, Animated.Image via SevynImage, attachNativeEvent,
useNativeDriver loud-warn. NativeModules unknown returns
undefined (divergence removed); TurboModuleRegistry get null /
getEnforcing throws naming classification; BlobModule real in
shim registry. UIManager findSubviewIn pointerEvents hit-test
(paper + renderer), configureNextLayoutAnimation onFail/loud.
LogBox captures console into store + LogBox.Surface on-screen
component (not auto-mounted).
Tests: test-rn-wave-d-modules.js 202 checks, both shim copies +
both registries; existing RN/Expo suites updated to honest
semantics and green.
Recount: RN **18 real / 80 partial / 0 loud** (was 15/83/0;
StyleSheet, NativeModules, TurboModuleRegistry promoted with
tests). Turbo 16/26/21, Expo 4/30/5 unchanged. GF65 proof owed
for dialog dismiss/cancelable, Image streaming/fade, appearance
null on host, keyboard Did-only consumers.
