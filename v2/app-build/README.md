# SevynOS — the user-app build toolchain

This directory is the on-device toolchain `sevyn app build` runs: esbuild
bundles the app's entry, `hermesc` compiles it to Hermes bytecode, and
the script writes the `.sevyn` zip the loader installs. The same layout
is staged into the image at `/usr/share/sevyn/app-build/` (see
`v2/image/build-genesis-image.sh`).

- `build-user-app.mjs` — the builder. Usage:
  `node build-user-app.mjs --src <dir> [--out <bundle.sevyn>]`.
  The source dir holds `manifest.json` + `index.tsx` (+ optional
  `assets/`). No typecheck on-device: esbuild strips types without
  checking.
- `react-native.js` — the `react-native` module user apps import (the
  Phase 1 bridge shim; see below). A file copy of
  `v2/tokrah/shim/react-native.js`, adapted for this layout.
- `stubs/` — the P1-B stub set: `react-native-reanimated`,
  `react-native-gesture-handler`, `react-native-safe-area-context`,
  `react-native-screens`, `@expo/vector-icons`. File copies of the
  Tokrah stubs, inert by design (they never throw at load).
- `renderer/`, `host.ts` — the renderer sources and the host module
  the builder aliases `sevyn-renderer` / `sevyn-host` to.
- `node_modules/` — esbuild, react, react-reconciler (frozen lockfile).

## The manifest `window` block — launch size and header opt-out

`manifest.json` may carry an optional `window` object:

```json
{ "window": { "width": 480, "height": 800, "header": false } }
```

- `width` / `height` — launch window size, integers 100–4096.
  appd applies them only as a pair; otherwise the window opens
  at the 800×500 default.
- `header` — boolean, default `true`. `false` opts out of the
  compositor-drawn window header (title bar): the host requests
  client-side decorations and draws none, so your app owns its
  whole window — including its own close/minimize/maximize
  controls and drag area. `Sevyn.windowHeader` is `false` only
  when the opt-out was honored; draw your controls only then
  (if the compositor keeps its header, the host logs it and
  `Sevyn.windowHeader` stays `true` — never duplicate controls).
  The verbs are `Sevyn.closeApp()`, `Sevyn.minimizeApp()`,
  `Sevyn.maximizeApp()`, `Sevyn.unmaximizeApp()`, and
  `Sevyn.startWindowMove()` (call it from a press handler on
  your toolbar/drag area; it starts the compositor's move
  grab). Falcon is the reference: traffic lights at the left of
  its toolbar, drag by the toolbar background.

A malformed `window` block (non-object, non-boolean `header`,
non-integer or out-of-range size, unknown field) fails the
build here and refuses install in the loader. Native apps do
not take the opt-out (appd logs it ignored and keeps the
header); shell components are layer surfaces and never had a
header.

## The import contract — `from "react-native"`

`from "react-native"` resolves to the v1 shim in this directory. The
shim is the **Phase 1 bridge**: it makes a React Native developer's
natural import work today, and it is deleted at the Shape B cutover,
when the real Meta runtime lands (see `~/workspace/sevynos-rn-compat/`
— the shim code itself does not transfer; the inventory, test apps,
m9 gate, staging path, and this doc do).

### Real — backed by the renderer or host

`View`, `Text`, `Pressable`, `ScrollView`, `TextInput`, `Image` (local
bundle assets), `StyleSheet`, `Platform` (`OS: "sevyn"`),
`Dimensions`, `PixelRatio`, `Appearance`, `useColorScheme`,
`useWindowDimensions`, `AppRegistry`, `TouchableOpacity`, `Switch`,
`ImageBackground`, `Easing`, `SafeAreaView` (32px top inset — see
below), `Button`.

### Partial — renders or answers, with known wrong behavior

`FlatList` / `SectionList` / `VirtualizedList` (render all items,
no virtualization); `Modal` (`visible` renders fullscreen, no
animation, no hardware-back handling); `KeyboardAvoidingView` (a
plain `View` — no keyboard avoidance, the host has no software
keyboard yet); `ActivityIndicator` (a `●` glyph, no spin); `Alert`
(logs via `Sevyn.log`, no on-screen dialog); `Animated` (values
resolve immediately — `timing`/`spring` set the end value and complete
synchronously; motion does not exist yet); `Image` with a remote URI
(a tinted placeholder rect — no image fetch in the host yet).

### Stub — never throws, does nothing (or returns a fixed value)

`Linking`, `Share`, `BackHandler`, `AppState` (`currentState:
"active"`), `Keyboard`, `I18nManager`, `LogBox`, `AccessibilityInfo`,
`PanResponder` (empty `panHandlers`), `NativeModules` (any module, any
method → a no-op), `TurboModuleRegistry` (the same no-op proxy),
`NativeEventEmitter`, `DeviceEventEmitter`, `UIManager`
(`hasViewManagerConfig: false`, `measure*` call back zeros),
`findNodeHandle` (`null`), `RefreshControl` (renders `null`),
`StatusBar`, `Vibration`, `PermissionsAndroid`, `Clipboard`,
`LayoutAnimation`, `InteractionManager`, `Systrace`, `DevSettings`.
The five third-party stubs in `stubs/` are inert the same way:
reanimated animations complete instantly, gestures do nothing,
safe-area insets are zero (see below), screens is generic.

Anything else the shim does not export resolves through its Proxy to
a null-rendering component — a visible gap, never a load failure.

### Fails loudly — by design, with the name in the error

- An import the builder cannot resolve (any module outside the alias
  list above) fails the build with esbuild's "could not resolve"
  error naming the module.
- A missing stub file fails the build in the toolchain completeness
  check (`toolchain incomplete: ... not found`), instead of at app
  load.
- A manifest claiming `system: true` or `protected: true` is refused
  here (the loader would refuse the install anyway); unknown manifest
  fields, bad ids, bad versions, and unknown permissions are refused
  the same way.

## SafeAreaView vs safe-area-context: which inset is correct

The core shim's `SafeAreaView` applies a **32px top inset — and that
is correct**. The shell's top bar is always 32px (design manifest)
and always present; every app's content starts below it. The constant
is hardcoded only because the host publishes no top-bar height yet
(the shim already honors `Sevyn.topBarHeight` if the host ever sets
it). Bottom/left/right insets are 0: SevynOS has no home indicator,
and window content never extends under the dock. The inset applies
whether the window is maximized or not (RN's always-apply contract).

The `react-native-safe-area-context` stub's `useSafeAreaInsets()`
returns **all zeros — and that is the stub's contract, not the truth
about the screen**. The stub reports what the host reports, and the
host reports zero insets because no inset-reporting host function
exists yet. Its own header says so: "No insets on the SevynOS host
yet … insets are zero, so content lays out against the full window."

The two disagree because they are different layers: `SafeAreaView`
(from `react-native`) is a **real component** with a true constant;
`safe-area-context` is an **inert stub** whose job is to never throw
at load. The m9 check proves both at once: the stubs test app's title
sits at y=32 (the inset is applied) while its status line reads
"top inset 0" (the stub reports zero).

Guidance: **use `SafeAreaView` from `react-native` for layout.**
Do not trust `useSafeAreaInsets()` for the top inset until a real
inset host function lands — that is a follow-up, not this bridge.
Sharp edge: the stub package also exports its own `SafeAreaView`,
which is a plain `View` with **no** inset — importing `SafeAreaView`
from `react-native-safe-area-context` instead of `react-native` gets
no inset at all.

## Hermes notes

Hermes 0.13.0 has **no `class` syntax at all** — the shim's classes
became function constructors in this copy (the Tokrah original keeps
its classes and stays the source of truth). Do not write `class` in
app code that runs through this toolchain; `hermesc` rejects it.
esbuild's `__copyProps` helper is rewritten Hermes-safe by the
builder (a getter closing over a loop variable would read the last
export on Hermes).

## The CI gate

Two gates prove this toolchain, and both must stay green:

- **Host:** `node test/app-build-test.js` (from `v2/apps`) — 20
  cases, including full builds of the two RN test apps in
  `v2/apps/test/rn-tictactoe/` and `v2/apps/test/rn-stubs/`. The
  full-build cases need `hermesc` (`SEVYN_HERMESC` or on `PATH`);
  without one they skip loudly.
- **Headless runtime:** the `rn:` checks in `v2/image/m9-check.mjs`
  — the two test apps are built at image-build time from the same
  source dirs, staged into `test-bundles/`, installed with
  `sevyn app install`, and run headlessly: Tic Tac Toe mounts and
  one tap marks X and passes the turn; the stubs app mounts, the
  SafeAreaView title sits at y=32, and the Button tap counts. This
  is the gate the shim lacked since the M6 job was deleted — a Phase
  1 that shipped without it would repeat the failure mode that let
  the Tic Tac Toe import fail silently.
