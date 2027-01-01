"use strict";
// SevynOS v2 M2 — React Native renderer for the Sevyn host.
//
// A react-reconciler host config (mutation mode, no hydration, no
// Suspense support) that turns a React tree into:
//   1. a Yoga layout tree (via the Sevyn.yoga* host functions), then
//   2. a flat draw-op list per commit (via Sevyn.present).
//
// Host component types: View, Text, Image, Pressable, ScrollView,
// TextInput (M4 — single-line text entry; see below), WebView (the
// browser primitive — a background rect + placeholder children; the
// adopted Chromium surface is composited on top by Genesis).
// The shell app is written against these; nothing else exists yet.
//
// Event flow (host -> JS):
//   Sevyn.onPointer(ev)  ev = {type:'move'|'button'|'axis', x, y,
//                               button, pressed, nodeId?,
//                               shift, ctrl, alt, super, meta}
//     nodeId is set on button-press only: the yoga id of the topmost
//     hit op (host hit-tests the last presented ops).
//     shift/ctrl/alt/super/meta are the modifier states at the moment
//     of the pointer event (the host attaches its live snapshot —
//     gap unit 13, audit #22: Shift is swallowed as a key event and
//     never reaches JS, so a click's modifiers can only arrive on
//     the pointer event itself). onPress receives them as
//     {nativeEvent:{shiftKey, ctrlKey, metaKey, altKey}} — the same
//     shape onSubmitEditing already uses for shiftKey.
//     Button codes are the Linux input codes (0x110 left, 0x111
//     right, 0x112 middle); the headless driver and the mock tests
//     send 1 for left, 2 for right. A right-button press dispatches
//     the hit view's onContextMenu({nativeEvent:{x, y, button}})
//     instead of onPress (gap unit 9, audit #12) — a right-click is
//     a menu gesture, never a tap, so it never fires onPress and
//     never starts a text drag-select. It still focuses the hit view
//     (a right-click on a TextInput puts the caret at the end —
//     pinned by the unit-3 test). A view without onContextMenu
//     ignores the gesture entirely — except a TextInput, which gets
//     the renderer's default Cut/Copy/Paste menu (clipboard fix 4a)
//     when the app declares no onContextMenu of its own. A
//     ScrollView with onContextMenu is hit-testable through its
//     background rect (emitInstance), so empty list space can open a
//     menu — without one it emits no hit rect at all (unit 10). A
//     plain View with onContextMenu is hit-testable the same way
//     (unit 11, audit #14: the shell desktop surface, which has no
//     background) — without one it still emits no hit rect.
//     A selectable Text (fix 4d) is the exception to the focus rule:
//     a right-click on it opens its Copy menu instead of focusing,
//     and never dispatches onContextMenu.
//     Context menus themselves are Genesis-drawn since M6: a
//     right-click calls Sevyn.openMenu with inline items and the
//     compositor draws the popup, picks, and dismisses it — no
//     shell-drawn popup exists any more (the old ContextMenu
//     component is deleted). Esc / Tab / click-away dismissal and
//     arrow-key navigation are the compositor's (M3), except the
//     Control Center panel, which still owns those keys through
//     the setContextMenuKeyHandler slot below.
//   Sevyn.onKey(ev)      ev = {key: <linux keycode>, pressed: bool,
//                               shift: bool, ctrl: bool, alt: bool,
//                               super: bool, meta: bool}
//     shift/ctrl/alt/super/meta are the modifier states at the moment
//     of the event (tracked by keycode in the host — it reads no xkb
//     keymap; unit 1 added ctrl/alt/super/meta next to shift).
//   Sevyn.onStatus(ev)   ev = {key, value} — statusd push.
//   Sevyn.onAppEvent(line) line = "EVENT LAUNCHED files" — appd push.
//   Sevyn.listApps()     -> [{id, name, version, color, glyph,
//                          system, protected, permissions}] — appd LIST.
//   Sevyn.launchApp(id[, filePath]) -> bool — appd LAUNCH. With a
//                          file path, the app opens that file (a fresh
//                          host starts with --open <path>; a running
//                          single-instance app gets EVENT OPEN).
//   Sevyn.openFile       the file this host was launched to open
//                          (--open <path>); "" when launched without one.
//   Sevyn.exec(cmdline)  -> "<exit-code>\n<output>" — one-shot run of
//                          /usr/local/bin/sevyn only; gated by the
//                          cli.exec permission (ERR string otherwise).
//
// TextInput (M4, caret + multiline in the GF65 fixes; selection model
// in gap unit 3, audit #9/#24): a controlled input, single-line by
// default. Props: value, onChangeText, onSubmitEditing, placeholder,
// autoFocus, multiline, secureTextEntry, onSelectionChange, selection,
// onFindRequest, onSaveRequest, onInterruptRequest, onEscape,
// onArrowUp, onArrowDown. The focused input eats printable keys (US
// keycode map below, Shift-aware), Backspace, Delete, and Enter (submit
// — or a newline when multiline); Tab moves focus, Escape blurs (or
// calls onEscape when the input has one — the app owns Escape then).
// The caret moves with
// Left/Right/Home/End and, when multiline, Up/Down between wrapped
// lines; Up/Down on a single-line input are swallowed unless the
// input opts in with onArrowUp/onArrowDown (P1 — the Terminal recalls
// command history); it is drawn from the value (masked when secure),
// never the placeholder. Selection: Shift+arrows/Home/End extend it from an
// anchor, Ctrl+arrows jump by word (Shift+Ctrl extends by word), and a
// left-button drag selects the text under the pointer; the range is
// drawn as a highlight and reported via onSelectionChange, and
// Backspace/Delete/typing replace it. Copy/paste/cut (gap unit 2):
// Ctrl+C/X/V through the host clipboard (Sevyn.clipboardRead/Write),
// operating on the selection — a collapsed selection copies/cuts the
// whole value. A right-click on the input opens the same three
// actions as a Genesis menu (clipboard fix 4a) when the app declares
// no onContextMenu of its own; the menu pick runs the same helpers
// as the keys, so the two paths can never disagree. An input with
// onInterruptRequest owns Ctrl+C instead (gap unit 8): the
// Terminal's prompt — Ctrl+C is interrupt there, not copy, so the
// callback fires and nothing is copied or typed. The menu is a
// cursor gesture, not a key, so it never fires the interrupt — the
// Terminal's menu Copy is the same action as its Ctrl+Shift+C.
// A Ctrl+letter that is not C/X/V/A/Z/Y/F/S is swallowed,
// never typed.
//
// Read-only selection (fix 4d): a Text opts into selection with
// the `selectable` prop. The unit-3 selection model (anchor +
// caret, drag-select, highlight, Ctrl+C, onSelectionChange) is
// shared by TextInput and selectable Text: a left-button drag
// selects the text under the pointer, Ctrl+C copies the selection
// (a collapsed caret falls through to the focused input's key
// handling, so plain Ctrl+C in the Terminal stays interrupt when
// nothing is selected), Ctrl+A selects the whole text, and a
// right-click opens a Copy menu through Sevyn.openMenu (the
// renderer-owned pending slot + onMenuPick chain below — the host
// holds one onMenuPick slot, and the shell/apps register their own
// handlers after boot, so the renderer chains instead of
// registering). A selectable Text never takes keyboard focus; the
// most recent selection gesture wins the Ctrl+C chord (a TextInput
// selection change retires the read-only selection). Text is never
// edited: Backspace/Delete/typing do not apply to it.
//
// Save (gap unit 6, audit #7): Ctrl+S on an input with
// onSaveRequest calls it (the app saves — Notes writes the note to
// /data/notes and shows "Saved."); without the prop it is swallowed
// like any other Ctrl+letter.
//
// Find in app (gap unit 5, audit #6): the app drives find through
// three props. Ctrl+F on an input with onFindRequest calls it (the app
// opens its find field); the app then selects each match by passing
// it as the controlled `selection` prop {start, end} — the renderer
// applies a changed selection on update, caret at the end of the
// range, and remembers the last applied pair so a later render never
// re-applies a stale match after the user moves the caret (the app
// must clear the prop when the selection diverges — see commitUpdate).
// onSubmitEditing receives {nativeEvent:{shiftKey}} so a find field
// can tell Enter (next match) from Shift+Enter (previous). autoFocus
// takes effect when the input mounts (commitMount), not only when
// nothing is focused — a find field mounting while the note is
// focused takes focus; the only other autoFocus inputs (Browser
// address bar, Terminal prompt) mount once with their app and never
// remount mid-session, so nothing else steals focus.
//
// The renderer keeps a yoga-id -> instance map for hit routing and a
// focus list for keyboard activation. ScrollView scrolls via
// scrollBy/scrollTo, driven by wheel/trackpad axis events from the
// host (Wayland onPointerAxis -> dispatchScroll -> scrollAt) and by
// the headless `scroll` input lines. A multiline TextInput is its
// own vertical scroll container (Notes scroll layer 2 — Notes is a
// reconciler app, so the Fabric host fix in #816 never ran for it):
// wheel/trackpad over it scrolls its wrapped text (scrollAt's
// innermost candidate, falling through to an enclosing ScrollView
// at its edge), a drag-select past its top/bottom edge autoscrolls,
// and typing/Enter/arrows reveal the caret. Its measure clamps to
// the Yoga height constraint, so a flex:1 editor keeps the frame
// its parent gave it instead of growing to the note's full height.
//
// ScrollView paging/snap (RN props): pagingEnabled stops at
// viewport multiples, snapToInterval at interval multiples
// (snapToAlignment start/center/end), snapToOffsets at the given
// offsets (snapToStart/snapToEnd, both default true, add the list
// edges as snap points; false leaves that edge free-scrolling).
// Precedence is RN's: snapToOffsets over snapToInterval over
// pagingEnabled. Momentum physics (Track A): a wheel/trackpad
// burst tracks velocity; when it goes idle the drag ends and a
// momentum glide carries the offset to its resting point —
// projected from velocity through decelerationRate ("normal"
// 0.998, "fast" 0.99, or numeric, RN's values), snapped when
// snap props name resting points, bouncing back from an edge
// overscroll when bounces is not false. A gesture that would
// snap back to where it started instead advances one snap point
// in the gesture's direction, so a small wheel tick still turns
// the page. Programmatic scrollTo is exact (never snapped), as
// in RN. Lifecycle: onScrollBeginDrag at burst start, onScroll
// during the burst and glide, onScrollEndDrag +
// onMomentumScrollBegin at idle, onMomentumScrollEnd at rest.
// contentOffset sets the starting
// offset only; later prop changes do not move the scroll position.
// showsVerticalScrollIndicator / showsHorizontalScrollIndicator
// (both default true, as in RN) paint a thumb on the scroll axis
// when the content overflows the viewport.
//
// P1 components (2026-12-27): nested Text runs paint per-run
// (inherited font props merge root->leaf, textAlign incl.
// center/right/justify positions each wrapped line, underline /
// line-through paint as rects; italic/oblique paint as synthetic
// oblique — the host shears the glyph outline, no oblique face is
// staged), inline View/Image inside Text lay out as unbreakable
// boxes in the line (explicit style width/height; baseline =
// line bottom), border width/color/style (uniform via
// the host stroke SDF, per-side/dashed/dotted as side rects),
// shadow/elevation/boxShadow (layered alpha rects), per-corner
// border radii (radii on every op; host painter+presenter cut
// each corner), and RefreshControl (the ScrollView refreshControl
// prop: pull past 64px at the top fires onRefresh once, the
// header spinner paints while refreshing/pulling).

const Reconciler = require("react-reconciler");
const { tokens } = require("./tokens");

// SyncLane in this reconciler build (lanes are shifted one bit from
// the React 18 layout: Sync=2, InputContinuous=8, Default=32).
// The shell is a sync renderer: every update (press, key, status) is
// requested at SyncLane so flushSyncWork() below can force it out
// before the next present. No transitions exist in the shell.
const DEFAULT_PRIORITY = 2;

let currentUpdatePriority = DEFAULT_PRIORITY;

// ---------------------------------------------------------------- styles
// Paint-time dynamic/platform colours (Track F): DynamicColorIOS /
// PlatformColor markers ({dynamic:{...}} / {semantic:[...]})
// resolve HERE, when style is read for paint/layout, against the
// live scheme — a light/dark flip recolours on the next present
// with no JS re-render (the Fabric mount does the same via its
// sentinel table). Semantic table mirrors rn-complete.js
// PLATFORM_COLORS/ANDROID_COLORS and sevyn-dynamic-color.h.
const PAINT_PLATFORM_COLORS = {
  label: ["#000000", "#ffffff"],
  secondaryLabel: ["#3c3c4399", "#ebebf599"],
  systemBackground: ["#ffffff", "#000000"],
  secondarySystemBackground: ["#f2f2f7", "#1c1c1e"],
  systemBlue: ["#007aff", "#0a84ff"],
  systemRed: ["#ff3b30", "#ff453a"],
  systemGreen: ["#34c759", "#30d158"],
  separator: ["#3c3c434a", "#54545899"],
  tertiaryLabel: ["#3c3c434d", "#ebebf54d"],
  quaternaryLabel: ["#3c3c432e", "#ebebf52e"],
  placeholderText: ["#3c3c434d", "#ebebf54d"],
  tertiarySystemBackground: ["#ffffff", "#2c2c2e"],
  systemGroupedBackground: ["#f2f2f7", "#000000"],
  secondarySystemGroupedBackground: ["#ffffff", "#1c1c1e"],
  tertiarySystemGroupedBackground: ["#f2f2f7", "#2c2c2e"],
  systemFill: ["#78788033", "#7878805c"],
  secondarySystemFill: ["#78788029", "#78788052"],
  tertiarySystemFill: ["#7676801f", "#7676803d"],
  quaternarySystemFill: ["#74748014", "#7676802e"],
  systemGray: ["#8e8e93", "#8e8e93"],
  systemGray2: ["#aeaeb2", "#636366"],
  systemGray3: ["#c7c7cc", "#48484a"],
  systemGray4: ["#d1d1d6", "#3a3a3c"],
  systemGray5: ["#e5e5ea", "#2c2c2e"],
  systemGray6: ["#f2f2f7", "#1c1c1e"],
  systemOrange: ["#ff9500", "#ff9f0a"],
  systemYellow: ["#ffcc00", "#ffd60a"],
  systemTeal: ["#5ac8fa", "#64d2ff"],
  systemIndigo: ["#5856d6", "#5e5ce6"],
  systemPurple: ["#af52de", "#bf5af2"],
  systemPink: ["#ff2d55", "#ff375f"],
  link: ["#007aff", "#0a84ff"],
  opaqueSeparator: ["#c6c6c8", "#38383a"],
  "@android:color/white": ["#ffffff", "#ffffff"],
  "@android:color/black": ["#000000", "#000000"],
  "@android:color/transparent": ["transparent", "transparent"],
  "@android:color/background_dark": ["#000000", "#000000"],
  "@android:color/background_light": ["#ffffff", "#ffffff"],
  "@android:color/primary_text_light": ["#000000", "#ffffff"],
  "@android:color/primary_text_dark": ["#ffffff", "#ffffff"],
  "@android:color/secondary_text_light": ["#3c3c4399", "#ebebf599"],
  "@android:color/holo_blue_bright": ["#00ddff", "#00ddff"],
  "@android:color/holo_blue_light": ["#33b5e5", "#33b5e5"],
  "@android:color/holo_blue_dark": ["#0099cc", "#0099cc"],
  "@android:color/holo_green_light": ["#99cc00", "#99cc00"],
  "@android:color/holo_green_dark": ["#669900", "#669900"],
  "@android:color/holo_red_light": ["#ff4444", "#ff4444"],
  "@android:color/holo_red_dark": ["#cc0000", "#cc0000"],
  "@android:color/holo_orange_light": ["#ffbb33", "#ffbb33"],
  "@android:color/holo_orange_dark": ["#ff8800", "#ff8800"],
};
let paintScheme = "light";
let paintHighContrast = false;
let paintSchemeCheckedAt = 0;
function paintDarkScheme() {
  const now = Date.now();
  if (now - paintSchemeCheckedAt < 1000) return paintScheme === "dark";
  paintSchemeCheckedAt = now;
  try {
    const h = typeof Sevyn !== "undefined" ? Sevyn : null;
    if (h && (h.colorScheme === "dark" || h.colorScheme === "light"))
      paintScheme = h.colorScheme;
    else if (h && typeof h.exec === "function") {
      const m = String(h.exec("sevyn settings get mode")).match(/mode=(dark|light)/);
      if (m) paintScheme = m[1];
    }
    if (h && typeof h.accessibilityHighContrast === "boolean")
      paintHighContrast = h.accessibilityHighContrast;
    else if (h && typeof h.exec === "function") {
      const m = String(h.exec("sevyn settings get accessibilityHighContrast")).match(
        /accessibilityHighContrast=([01])/,
      );
      if (m) paintHighContrast = m[1] === "1";
    }
  } catch (e) {}
  return paintScheme === "dark";
}
let paintSchemeTimer = null;
function watchPaintScheme() {
  // First dynamic colour arms a 1s scheme poll: a flip
  // re-presents the retained tree (presentRoot re-reads styles,
  // so markers resolve to the new scheme) with no JS re-render.
  if (paintSchemeTimer || typeof setInterval !== "function") return;
  let last = paintDarkScheme();
  paintSchemeTimer = setInterval(() => {
    paintSchemeCheckedAt = 0;
    const dark = paintDarkScheme();
    if (dark !== last) {
      last = dark;
      if (typeof presentRoot === "function") presentRoot();
    }
  }, 1000);
  if (paintSchemeTimer && typeof paintSchemeTimer.unref === "function")
    paintSchemeTimer.unref();
}
function resolvePaintColor(color) {
  if (!color || typeof color !== "object") return color;
  watchPaintScheme();
  const dark = paintDarkScheme();
  if (color.dynamic) {
    const d = color.dynamic;
    const chain = paintHighContrast
      ? dark
        ? [d.highContrastDark, d.dark, d.highContrastLight, d.light]
        : [d.highContrastLight, d.light, d.highContrastDark, d.dark]
      : dark
        ? [d.dark, d.light]
        : [d.light, d.dark];
    for (const pick of chain) if (pick != null) return resolvePaintColor(pick);
    return undefined;
  }
  const names = color.semantic || color.resource_paths;
  if (Array.isArray(names)) {
    for (const name of names) {
      const entry = PAINT_PLATFORM_COLORS[name];
      if (entry) return dark ? entry[1] : entry[0];
    }
    if (color.fallback != null) return resolvePaintColor(color.fallback);
    return undefined;
  }
  return color;
}
const PAINT_COLOR_KEYS = [
  "color",
  "backgroundColor",
  "borderColor",
  "borderTopColor",
  "borderBottomColor",
  "borderLeftColor",
  "borderRightColor",
  "borderStartColor",
  "borderEndColor",
  "shadowColor",
  "textShadowColor",
  "textDecorationColor",
  "tintColor",
  "overlayColor",
  "placeholderTextColor",
  "selectionColor",
  "cursorColor",
  "underlineColorAndroid",
];
function flattenStyle(style) {
  if (style == null) return {};
  if (Array.isArray(style)) {
    const out = {};
    for (const s of style) Object.assign(out, flattenStyle(s));
    return out;
  }
  // Resolve dynamic/platform colour markers at paint time; copy
  // only when a marker is present (the common path stays
  // allocation-free and identity-stable).
  let resolved = null;
  for (const key of PAINT_COLOR_KEYS) {
    const value = style[key];
    if (value && typeof value === "object") {
      if (!resolved) resolved = Object.assign({}, style);
      resolved[key] = resolvePaintColor(value);
    }
  }
  return resolved || style;
}

// ------------------------------------------------- Wave A prop parity
// (2026-12-30, GAP-AUDIT §2/§9.4) Host-component props that used to
// be silently ignored now behave, or warn once in dev when they are
// documented RN props this renderer still does not implement —
// loud, never a silent fake. Dev = __DEV__ not defined false
// (esbuild defines it false for production user apps; the shell
// bundle leaves it undefined, so shell dev builds warn).
const propWarningsSeen = new Set();
function isDevBuild() {
  return typeof __DEV__ === "undefined" || !!__DEV__;
}
function warnOnceProp(type, prop, detail) {
  const key = type + ":" + prop;
  if (propWarningsSeen.has(key)) return;
  propWarningsSeen.add(key);
  if (!isDevBuild()) return;
  const msg =
    "[SevynOS RN] " +
    type +
    " prop '" +
    prop +
    "' is not implemented on SevynOS" +
    (detail ? " (" + detail + ")" : "") +
    " — it will be ignored. See RN-GAP-AUDIT-20261230.md.";
  if (typeof console !== "undefined" && console.warn) console.warn(msg);
  else if (typeof Sevyn !== "undefined" && Sevyn.log) Sevyn.log(msg);
}
// Documented RN props per host type with no renderer behaviour yet.
// Value-gated entries warn only when the value would change
// behaviour (e.g. adjustsFontSizeToFit={false} is already the
// behaviour, so it stays quiet).
const UNIMPLEMENTED_PROPS = {
  View: [
    "delayPressIn",
    "delayPressOut",
    "android_ripple",
    "unstable_pressDelay",
    "needsOffscreenAlphaCompositing",
    "renderToHardwareTextureAndroid",
    "shouldRasterizeIOS",
    "hasTVPreferredFocus",
    "tvParallaxProperties",
  ],
  Pressable: [
    "delayPressIn",
    "delayPressOut",
    "android_ripple",
    "unstable_pressDelay",
    "needsOffscreenAlphaCompositing",
    "renderToHardwareTextureAndroid",
    "shouldRasterizeIOS",
    "hasTVPreferredFocus",
    "tvParallaxProperties",
  ],
  Text: [
    "adjustsFontSizeToFit",
    "minimumFontScale",
    "maxFontSizeMultiplier",
    "onTextLayout",
    "dataDetectorType",
    "textBreakStrategy",
    "suppressHighlighting",
    "android_hyphenationFrequency",
    "lineBreakMode",
  ],
  TextInput: [
    "autoComplete",
    "autoCompleteType",
    "textContentType",
    "clearButtonMode",
    "enablesReturnKeyAutomatically",
    "contextMenuHidden",
    "showSoftInputOnFocus",
    "passwordRules",
    "importantForAutofill",
    "dataDetectorTypes",
    "keyboardAppearance",
    "selectionState",
    "inlineImageLeft",
    "inlineImagePadding",
  ],
  ScrollView: [
    "nestedScrollEnabled",
    "contentInset",
    "contentInsetAdjustmentBehavior",
    "indicatorStyle",
    "pinchGestureEnabled",
    "zoomScale",
    "maximumZoomScale",
    "minimumZoomScale",
    "directionalLockEnabled",
    "alwaysBounceVertical",
    "alwaysBounceHorizontal",
    "overScrollMode",
    "fadingEdgeLength",
    "persistentScrollbar",
    "endFillColor",
    "scrollToOverflowEnabled",
    "automaticallyAdjustKeyboardInsets",
    "automaticallyAdjustContentInsets",
    "centerContent",
  ],
  Image: [
    "fadeDuration",
    "resizeMethod",
    "capInsets",
    "onPartialLoad",
    "progressiveRenderingEnabled",
  ],
};
function warnUnimplementedProps(inst) {
  const list = UNIMPLEMENTED_PROPS[inst.type];
  if (!list || !inst.props) return;
  for (const prop of list) {
    const value = inst.props[prop];
    if (value === undefined || value === false || value === null) continue;
    warnOnceProp(inst.type, prop);
  }
  // autoCorrect has no spellcheck engine on SevynOS yet: false is
  // honoured (nothing corrects), true warns loud instead of faking.
  if (inst.type === "TextInput" && inst.props.autoCorrect === true)
    warnOnceProp(
      "TextInput",
      "autoCorrect",
      "no autocorrect engine yet; text is never corrected",
    );
  if (inst.type === "TextInput" && inst.props.spellCheck === true)
    warnOnceProp("TextInput", "spellCheck", "no spellcheck engine yet");
  if (inst.type === "TextInput") {
    const p = inst.props;
    if (p.keyboardType !== undefined && !KEYBOARD_TYPES.has(p.keyboardType))
      warnOnceProp("TextInput", "keyboardType=" + p.keyboardType, "unknown value");
    if (p.inputMode !== undefined && !INPUT_MODES.has(p.inputMode))
      warnOnceProp("TextInput", "inputMode=" + p.inputMode, "unknown value");
    const rk = p.returnKeyType || p.enterKeyHint;
    if (rk !== undefined && !RETURN_KEY_TYPES.has(rk))
      warnOnceProp("TextInput", "returnKeyType=" + rk, "unknown value");
    if (
      p.autoCapitalize !== undefined &&
      !["none", "sentences", "words", "characters"].includes(p.autoCapitalize)
    )
      warnOnceProp("TextInput", "autoCapitalize=" + p.autoCapitalize, "unknown value");
  }
  if (
    inst.type === "Text" &&
    inst.props.ellipsizeMode !== undefined &&
    !["head", "middle", "tail", "clip"].includes(inst.props.ellipsizeMode)
  )
    warnOnceProp("Text", "ellipsizeMode=" + inst.props.ellipsizeMode, "unknown value");
  if (inst.type === "Text" && inst.props.allowFontScaling === false)
    warnOnceProp(
      "Text",
      "allowFontScaling",
      "system font scaling is not applied on SevynOS yet",
    );
}
// Pressable style may be a function of interaction state
// ({pressed, hovered, focused}); every style read for an instance
// goes through here so layout and paint agree.
function styleOf(inst) {
  const style = inst.props && inst.props.style;
  if (typeof style === "function") {
    let resolved = null;
    try {
      resolved = style({
        pressed: !!inst._pressed,
        hovered: !!inst._hovered,
        focused: focusedInstance === inst,
      });
    } catch (e) {
      Sevyn.log(
        "Pressable style function failed: " + (e && e.message ? e.message : String(e)),
      );
    }
    return flattenStyle(resolved);
  }
  return flattenStyle(style);
}
// pointerEvents (prop wins over style, RN's newer style form):
// auto | none | box-none | box-only. Effective mode inherits:
// a "none" ancestor silences the whole subtree, "box-only"
// silences descendants, "box-none" silences only itself.
function pointerEventsOf(inst) {
  const props = inst.props || {};
  const value = props.pointerEvents || styleOf(inst).pointerEvents;
  return value === "none" || value === "box-none" || value === "box-only"
    ? value
    : "auto";
}
// Combine the inherited mode with this instance's own: returns
// {self: bool hit-testable, children: inherited mode for children}.
function pointerEventsGate(inherited, own) {
  if (inherited === "none" || inherited === "box-only")
    return { self: false, children: "none" };
  if (own === "none") return { self: false, children: "none" };
  if (own === "box-none") return { self: false, children: "auto" };
  if (own === "box-only") return { self: true, children: "box-only" };
  return { self: true, children: "auto" };
}
// True when no ancestor (including self per `includeSelf`) blocks
// pointer input to this instance — for the JS hit walks
// (TextInput/selectable/scroll/hover) that bypass host op hits.
function pointerEventsAllow(inst, includeSelf) {
  let mode = "auto";
  const chain = [];
  for (let n = inst; n && n.type !== "#root"; n = n.parent) chain.unshift(n);
  for (let i = 0; i < chain.length; i++) {
    const isSelf = i === chain.length - 1;
    if (isSelf && !includeSelf) break;
    const gate = pointerEventsGate(mode, pointerEventsOf(chain[i]));
    if (isSelf) return gate.self;
    mode = gate.children;
    if (mode === "none") return false;
  }
  return true;
}
// hitSlop: number | {top,left,bottom,right} — expands the hit
// rect beyond the layout box (paint does not expand).
function hitSlopOf(inst) {
  const hs = inst.props && inst.props.hitSlop;
  if (hs == null) return null;
  if (typeof hs === "number")
    return hs > 0 ? { top: hs, left: hs, bottom: hs, right: hs } : null;
  if (typeof hs === "object") {
    const out = {
      top: Math.max(0, Number(hs.top) || 0),
      left: Math.max(0, Number(hs.left) || 0),
      bottom: Math.max(0, Number(hs.bottom) || 0),
      right: Math.max(0, Number(hs.right) || 0),
    };
    return out.top || out.left || out.bottom || out.right ? out : null;
  }
  return null;
}
function isDisabledProps(props) {
  return !!(
    props &&
    (props.disabled || (props.accessibilityState && props.accessibilityState.disabled))
  );
}

// ------------------------------------------------------------ box paint
// Per-corner radii (RN borderTopLeftRadius etc., start/end are
// LTR here), border and shadow resolution shared by every paint
// branch. Ops carry BOTH radius (max corner, the legacy uniform
// field older consumers read) and radii (the per-corner truth
// the host painter/presenter cut with).
function radiiOf(st) {
  const base = Number(st.borderRadius) || 0;
  const pick = (...keys) => {
    for (const k of keys) if (st[k] != null) return Math.max(0, Number(st[k]) || 0);
    return base;
  };
  return {
    topLeft: pick("borderTopLeftRadius", "borderTopStartRadius"),
    topRight: pick("borderTopRightRadius", "borderTopEndRadius"),
    bottomRight: pick("borderBottomRightRadius", "borderBottomEndRadius"),
    bottomLeft: pick("borderBottomLeftRadius", "borderBottomStartRadius"),
  };
}
function maxRadiusOf(st) {
  const r = radiiOf(st);
  return Math.max(r.topLeft, r.topRight, r.bottomRight, r.bottomLeft);
}
function borderOf(st) {
  const side = (wKey, cKey) => ({
    width: Math.max(0, Number(st[wKey] != null ? st[wKey] : st.borderWidth) || 0),
    color: st[cKey] || st.borderColor || "#000000",
  });
  const sides = {
    top: side("borderTopWidth", "borderTopColor"),
    right: side("borderRightWidth", "borderRightColor"),
    bottom: side("borderBottomWidth", "borderBottomColor"),
    left: side("borderLeftWidth", "borderLeftColor"),
  };
  const style = st.borderStyle || "solid";
  const any = Object.values(sides).some((sd) => sd.width > 0);
  const uniform =
    any &&
    style === "solid" &&
    sides.top.width === sides.right.width &&
    sides.top.width === sides.bottom.width &&
    sides.top.width === sides.left.width &&
    sides.top.color === sides.right.color &&
    sides.top.color === sides.bottom.color &&
    sides.top.color === sides.left.color;
  return { sides, style, any, uniform };
}
// Colour with its alpha scaled (shadow layers). Handles the
// hex/rgba forms RN styles carry; anything else passes through.
function colorWithAlpha(color, factor) {
  const c = String(color || "#000000");
  const hex = /^#([0-9a-f]{3,8})$/i.exec(c);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4)
      h = h
        .split("")
        .map((ch) => ch + ch)
        .join("");
    if (h.length === 6) h += "ff";
    if (h.length === 8) {
      const a = Math.max(0, Math.min(255, Math.round(parseInt(h.slice(6), 16) * factor)));
      return "#" + h.slice(0, 6) + a.toString(16).padStart(2, "0");
    }
    return c;
  }
  const rgba =
    /^rgba?\(\s*([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[,/ ]+([\d.]+))?\s*\)$/i.exec(c);
  if (rgba) {
    const a = (rgba[4] != null ? Number(rgba[4]) : 1) * factor;
    return `rgba(${rgba[1]},${rgba[2]},${rgba[3]},${Math.max(0, Math.min(1, a))})`;
  }
  return c;
}
// Shadow specs from RN shadow* props, Android elevation, and
// boxShadow (string or array of {offsetX,offsetY,blurRadius,
// spreadDistance,color,inset}). Inset shadows paint as layered
// inner rings above the background; zero opacity/elevation paints
// nothing, as in RN.
function shadowsOf(st, insetWanted = false) {
  const out = [];
  const bs = st.boxShadow;
  const list = Array.isArray(bs) ? bs : bs ? [bs] : [];
  for (const item of list) {
    if (typeof item === "string") {
      if (/\binset\b/.test(item) !== insetWanted) continue;
      const nums = item.match(/-?[\d.]+(?:px)?/g) || [];
      const colorMatch = item.match(/#[0-9a-f]{3,8}|rgba?\([^)]*\)/i);
      if (nums.length >= 2)
        out.push({
          dx: parseFloat(nums[0]) || 0,
          dy: parseFloat(nums[1]) || 0,
          blur: Math.max(0, parseFloat(nums[2]) || 0),
          spread: parseFloat(nums[3]) || 0,
          color: colorMatch ? colorMatch[0] : "rgba(0,0,0,0.3)",
          opacity: 1,
        });
    } else if (item && typeof item === "object" && !!item.inset === insetWanted) {
      out.push({
        dx: Number(item.offsetX) || 0,
        dy: Number(item.offsetY) || 0,
        blur: Math.max(0, Number(item.blurRadius) || 0),
        spread: Number(item.spreadDistance) || 0,
        color: item.color || "rgba(0,0,0,0.3)",
        opacity: 1,
      });
    }
  }
  if (out.length || insetWanted) return out;
  const elev = Number(st.elevation) || 0;
  if (elev > 0)
    out.push({
      dx: 0,
      dy: elev / 2,
      blur: elev,
      spread: 0,
      color: st.shadowColor || "#000000",
      opacity: st.shadowOpacity != null ? Number(st.shadowOpacity) : 0.3,
    });
  else if (Number(st.shadowOpacity) > 0)
    out.push({
      dx: st.shadowOffset ? Number(st.shadowOffset.width) || 0 : 0,
      dy: st.shadowOffset ? Number(st.shadowOffset.height) || 0 : 0,
      blur: Math.max(0, Number(st.shadowRadius) || 0),
      spread: 0,
      color: st.shadowColor || "#000000",
      opacity: Number(st.shadowOpacity),
    });
  return out;
}
// Layered alpha rects approximating the blurred shadow: each
// layer expands by blur and fades, so the edge falls off
// instead of ending in a hard offset copy of the box.
function emitShadowOps(st, x, y, w, h, ops) {
  for (const sh of shadowsOf(st)) {
    const layers = sh.blur > 0 ? 8 : 1;
    for (let i = layers; i >= 1; i--) {
      const grow = sh.spread + (sh.blur * i) / layers;
      const alpha = (sh.opacity / layers) * (1 - (i - 1) / (layers + 1));
      ops.push({
        type: "rect",
        x: x + sh.dx - grow,
        y: y + sh.dy - grow,
        w: w + grow * 2,
        h: h + grow * 2,
        color: colorWithAlpha(sh.color, alpha),
        radius: maxRadiusOf(st) + grow,
        radii: {
          topLeft: radiiOf(st).topLeft + grow,
          topRight: radiiOf(st).topRight + grow,
          bottomRight: radiiOf(st).bottomRight + grow,
          bottomLeft: radiiOf(st).bottomLeft + grow,
        },
        nodeId: -1,
      });
    }
  }
}
// Inset boxShadow: layered inner stroke rings clipped to the box,
// offset/spread/blur honoured. Painted above background/gradient
// and below children (call sites), as CSS requires.
function emitInsetShadowOps(st, x, y, w, h, ops) {
  const shadows = shadowsOf(st, true);
  if (!shadows.length || w <= 0 || h <= 0) return;
  ops.push({ type: "pushClip", x, y, w, h, radius: maxRadiusOf(st), radii: radiiOf(st) });
  for (const sh of shadows) {
    const layers = sh.blur > 0 ? 5 : 1;
    for (let i = layers; i >= 1; i--) {
      const ring = Math.max(1, sh.spread + (sh.blur * i) / layers + (sh.blur ? 0 : 1));
      const alpha = (sh.opacity / layers) * (1 - (i - 1) / (layers + 1));
      ops.push({
        type: "rect",
        x: x + sh.dx,
        y: y + sh.dy,
        w,
        h,
        color: "#00000000",
        radius: maxRadiusOf(st),
        radii: radiiOf(st),
        strokeWidth: ring,
        strokeColor: colorWithAlpha(sh.color, alpha),
        nodeId: -1,
      });
    }
  }
  ops.push({ type: "popClip" });
}
// Per-side / dashed / dotted border as side rects (dashed and
// dotted segment along each side), clipped to the corner radii
// so dashed corners follow the rounded box.
function emitBorderSideOps(st, x, y, w, h, ops) {
  const { sides, style } = borderOf(st);
  const seg = (sx, sy, sw, sh, color, horizontal) => {
    if (style === "solid") {
      ops.push({ type: "rect", x: sx, y: sy, w: sw, h: sh, color, nodeId: -1 });
      return;
    }
    const dash = style === "dotted" ? Math.max(1, horizontal ? sh : sw) : 6;
    const gap = style === "dotted" ? dash : 4;
    const len = horizontal ? sw : sh;
    for (let at = 0; at < len; at += dash + gap) {
      const take = Math.min(dash, len - at);
      ops.push({
        type: "rect",
        x: horizontal ? sx + at : sx,
        y: horizontal ? sy : sy + at,
        w: horizontal ? take : sw,
        h: horizontal ? sh : take,
        color,
        nodeId: -1,
      });
    }
  };
  const t = sides.top,
    r = sides.right,
    b = sides.bottom,
    l = sides.left;
  const clipped = maxRadiusOf(st) > 0;
  if (clipped)
    ops.push({
      type: "pushClip",
      x,
      y,
      w,
      h,
      radius: maxRadiusOf(st),
      radii: radiiOf(st),
    });
  if (t.width > 0) seg(x, y, w, t.width, t.color, true);
  if (b.width > 0) seg(x, y + h - b.width, w, b.width, b.color, true);
  if (l.width > 0)
    seg(x, y + t.width, l.width, Math.max(0, h - t.width - b.width), l.color, false);
  if (r.width > 0)
    seg(
      x + w - r.width,
      y + t.width,
      r.width,
      Math.max(0, h - t.width - b.width),
      r.color,
      false,
    );
  if (clipped) ops.push({ type: "popClip" });
}
// Stroke fields for a uniform solid border, merged into the
// background rect op (host cuts the ring with the same radii).
function strokeFields(st) {
  const bd = borderOf(st);
  if (!bd.uniform) return {};
  return { strokeWidth: bd.sides.top.width, strokeColor: bd.sides.top.color };
}

// ---------------------------------------------------------------- scroll
// A ScrollView scrolls horizontally when it declares the RN
// `horizontal` prop, or (the shell's older spelling, e.g. the dock)
// when its style lays its children out in a row.
function isHorizontalScrollView(inst) {
  if (!inst || inst.type !== "ScrollView") return false;
  if (inst.props && inst.props.horizontal) return true;
  return styleOf(inst).flexDirection === "row";
}

// Pure snap math for one scroll axis. Given the raw (post-gesture)
// offset and the ScrollView's snap props, returns where the scroll
// stops: clamped to [0, maxOffset], then snapped to the nearest
// snap point when pagingEnabled / snapToInterval / snapToOffsets
// is set (RN precedence: offsets over interval over paging).
// snapToStart / snapToEnd (default true) make the list edges snap
// points alongside snapToOffsets; false leaves the stretch between
// that edge and the nearest listed offset free-scrolling.
// snapToAlignment shifts interval snap points so the snapped item
// aligns to the viewport start (default), center, or end; the
// edges 0 and maxOffset are always reachable under interval /
// paging snapping so the content end is never stranded.
// options.fromOffset + options.delta describe the gesture: when
// the nearest snap point is at or behind where the gesture
// started, the scroll advances one snap point in the gesture's
// direction instead of snapping back — a wheel tick smaller than
// half a page still turns the page. Without them, nearest wins.
function snapScrollOffset(offset, options) {
  const opts = options || {};
  const maxOffset = Number.isFinite(opts.maxOffset) ? Math.max(0, opts.maxOffset) : 0;
  const clamp = (v) => Math.max(0, Math.min(maxOffset, v));
  const clamped = Number.isFinite(offset) ? clamp(offset) : 0;
  if (maxOffset === 0) return 0;

  let points = null;
  const offsets = Array.isArray(opts.snapToOffsets)
    ? opts.snapToOffsets.filter((v) => Number.isFinite(v))
    : [];
  if (offsets.length) {
    const provided = offsets.map(clamp).sort((a, b) => a - b);
    // Free-scroll zones at an edge whose snap point is disabled.
    if (opts.snapToStart === false && clamped < provided[0]) return clamped;
    if (opts.snapToEnd === false && clamped > provided[provided.length - 1])
      return clamped;
    points = provided.slice();
    if (opts.snapToStart !== false) points.push(0);
    if (opts.snapToEnd !== false) points.push(maxOffset);
  } else {
    const viewport =
      Number.isFinite(opts.viewport) && opts.viewport > 0 ? opts.viewport : 0;
    const interval =
      Number.isFinite(opts.snapToInterval) && opts.snapToInterval > 0
        ? opts.snapToInterval
        : opts.pagingEnabled && viewport > 0
          ? viewport
          : 0;
    if (!interval) return clamped;
    // Alignment only applies to snapToInterval; paging stops at
    // viewport multiples from the start.
    let base = 0;
    if (interval === opts.snapToInterval) {
      if (opts.snapToAlignment === "center") base = -(viewport - interval) / 2;
      else if (opts.snapToAlignment === "end") base = -(viewport - interval);
    }
    points = [0, maxOffset];
    const from = Number.isFinite(opts.fromOffset) ? clamp(opts.fromOffset) : clamped;
    for (const anchor of [clamped, from]) {
      const k0 = Math.round((anchor - base) / interval);
      for (let k = k0 - 2; k <= k0 + 2; k++) {
        if (k >= 0) points.push(clamp(k * interval + base));
      }
    }
  }

  points = Array.from(new Set(points)).sort((a, b) => a - b);
  let nearest = points[0];
  for (const p of points) {
    if (Math.abs(p - clamped) < Math.abs(nearest - clamped)) nearest = p;
  }
  if (Number.isFinite(opts.fromOffset) && Number.isFinite(opts.delta)) {
    const from = clamp(opts.fromOffset);
    if (opts.delta > 0 && clamped > from && nearest <= from) {
      const next = points.find((p) => p > from);
      if (next != null) return next;
    }
    if (opts.delta < 0 && clamped < from && nearest >= from) {
      const prev = points.filter((p) => p < from).pop();
      if (prev != null) return prev;
    }
  }
  return nearest;
}

// Momentum physics (Track A). decelerationRate is RN's per-ms
// velocity retention: "normal" 0.998, "fast" 0.99, or a number.
function decelerationRateValue(rate) {
  if (rate === "fast") return 0.99;
  if (typeof rate === "number" && Number.isFinite(rate))
    return Math.max(0.9, Math.min(0.9999, rate));
  return 0.998;
}
// Resting offset projected from velocity (px/ms) under
// exponential decay: distance = v / -ln(rate).
function momentumProjectedOffset(offset, velocity, rate) {
  const lambda = -Math.log(decelerationRateValue(rate));
  return offset + velocity / lambda;
}
// RefreshControl rubber-band: pull past the threshold displays
// with resistance, capped, so the header stretches sublinearly.
function refreshDisplayedPull(rawPull) {
  const raw = Math.max(0, rawPull || 0);
  if (raw <= REFRESH_PULL_THRESHOLD) return raw;
  return Math.min(
    REFRESH_PULL_THRESHOLD + 46,
    REFRESH_PULL_THRESHOLD + (raw - REFRESH_PULL_THRESHOLD) * 0.35,
  );
}

// Scroll-indicator thumb geometry for one axis: length and
// position along the viewport, or null when the content fits.
// Mirrors the multiline TextInput thumb (min length 24).
function scrollIndicatorThumb(viewport, content, offset) {
  if (!(viewport > 0) || !(content > viewport)) return null;
  const maxOffset = content - viewport;
  const length = Math.min(viewport, Math.max(24, (viewport * viewport) / content));
  const ratio = Math.max(0, Math.min(1, (offset || 0) / maxOffset));
  return { length, position: (viewport - length) * ratio };
}

// ---------------------------------------------------------------- instances
// Instance: {type, props, yogaId, children, parent, text, hidden,
//            scrollX, scrollY, contentWidth, contentHeight}
const instancesByYogaId = new Map();
// Paper UIManager tags are caller-allocated and distinct from Yoga ids.
const paperInstancesByTag = new Map();
function resolveInstance(input) {
  if (input && typeof input === "object") {
    if (input.yogaId !== undefined) return input;
    if (typeof input._nativeTag === "number")
      return (
        paperInstancesByTag.get(input._nativeTag) ||
        instancesByYogaId.get(input._nativeTag) ||
        null
      );
    if (typeof input.nativeTag === "number")
      return (
        paperInstancesByTag.get(input.nativeTag) ||
        instancesByYogaId.get(input.nativeTag) ||
        null
      );
    if (input.current && input.current !== input) return resolveInstance(input.current);
    return null;
  }
  return paperInstancesByTag.get(input) || instancesByYogaId.get(input) || null;
}

function makeInstance(type, props) {
  const yogaId = Sevyn.yogaCreateNode();
  const inst = {
    type,
    props,
    yogaId,
    children: [],
    parent: null,
    text: "",
    hidden: false,
    // contentOffset is the starting offset only (RN): read once at
    // mount, never re-applied on prop updates. Paint clamps it to
    // the content extent once that is known.
    scrollX:
      type === "ScrollView" &&
      props &&
      props.contentOffset &&
      Number.isFinite(props.contentOffset.x)
        ? Math.max(0, props.contentOffset.x)
        : 0,
    scrollY:
      type === "ScrollView" &&
      props &&
      props.contentOffset &&
      Number.isFinite(props.contentOffset.y)
        ? Math.max(0, props.contentOffset.y)
        : 0,
    contentWidth: 0,
    contentHeight: 0,
  };
  instancesByYogaId.set(yogaId, inst);
  // RN host-component measurement API (UIManager.measure et al.).
  // expo-router's useFrameSize and several navigation/layout hooks call
  // ref.measure() in an effect after mount; without it the frame never
  // sizes and the navigator renders blank. Layout is computed in
  // presentRoot() at commit, so by effect time the box is real.
  inst.measure = (cb) => {
    const b = measureBox(inst);
    if (cb) cb(b.x, b.y, b.width, b.height, b.pageX, b.pageY);
  };
  inst.measureInWindow = (cb) => {
    // Scroll-corrected, like the positions emitInstance draws at:
    // a WebView inside a ScrollView measures its visible rect, not
    // its pre-scroll layout box (see absoluteBox).
    const b = absoluteBox(inst);
    if (cb) cb(b.x, b.y, b.width, b.height);
  };
  inst.measureLayout = (relativeTo, onSuccess, onFail) => {
    let node = inst;
    let x = 0;
    let y = 0;
    while (node && node !== relativeTo) {
      const l = Sevyn.yogaGetLayout(node.yogaId);
      x += l.x;
      y += l.y;
      node = node.parent;
    }
    if (node !== relativeTo) {
      if (onFail) onFail();
      return;
    }
    const l = Sevyn.yogaGetLayout(inst.yogaId);
    if (onSuccess) onSuccess(x, y, l.width, l.height);
  };
  // Wave A: uncontrolled TextInput value (defaultValue seeds it
  // once at mount; a controlled `value` prop always wins — see
  // textInputValue). Ref methods are the RN TextInput handle:
  // focus/blur/clear/isFocused on the host instance itself, so
  // ref.current.focus() works without a JS wrapper component.
  if (type === "TextInput") {
    inst._uncontrolledValue =
      props && typeof props.defaultValue === "string" ? props.defaultValue : "";
    inst.focus = () => {
      focusInstance(inst);
      presentRoot();
    };
    inst.blur = () => {
      if (focusedInstance === inst) {
        focusInstance(null);
        presentRoot();
      }
    };
    inst.isFocused = () => focusedInstance === inst;
    inst.clear = () => {
      if (inst.props && inst.props.editable === false) return;
      applyInputValue(inst, "", 0);
      SevynReconciler.flushSyncWork();
      presentRoot();
    };
  }
  // Wave A: ScrollView ref handle (scrollTo/scrollToEnd/
  // flashScrollIndicators) on the host instance. Programmatic
  // scrolling works even when scrollEnabled={false} (RN: that
  // prop gates the user gesture, not setContentOffset).
  if (type === "ScrollView") {
    inst.scrollTo = (options) => {
      const o = options || {};
      const x = typeof o.x === "number" ? o.x : inst.scrollX;
      const y = typeof o.y === "number" ? o.y : inst.scrollY;
      scrollTo(inst, x, y);
    };
    inst.scrollToEnd = (options) => {
      const max = maxScrollFor(inst);
      if (!max) return;
      if (isHorizontalScrollView(inst)) scrollTo(inst, max.x, inst.scrollY);
      else scrollTo(inst, inst.scrollX, max.y);
    };
    inst.flashScrollIndicators = () => {
      inst._flashIndicatorsUntil = Date.now() + 1200;
      presentRoot();
      const timer = setTimeout(() => presentRoot(), 1250);
      if (timer && typeof timer.unref === "function") timer.unref();
    };
  }
  warnUnimplementedProps(inst);
  return inst;
}

// Layout box of an instance: parent-relative (x, y) plus root-relative
// (pageX, pageY), matching RN's measure() callback order.
function measureBox(inst) {
  const l = Sevyn.yogaGetLayout(inst.yogaId);
  let pageX = 0;
  let pageY = 0;
  let n = inst;
  while (n) {
    const a = Sevyn.yogaGetLayout(n.yogaId);
    pageX += a.x;
    pageY += a.y;
    n = n.parent;
  }
  return { x: l.x, y: l.y, width: l.width, height: l.height, pageX, pageY };
}

function textContent(inst) {
  // Concatenated string children of a Text node (or a text leaf itself).
  if (inst.type === "#text") return inst.text;
  let s = "";
  for (const c of inst.children) s += textContent(c);
  return s;
}

// Nested-Text runs: each #text leaf with the font it inherits
// through its nested Text ancestors. Inline non-Text elements
// (View/Image) with explicit style width/height lay out as
// unbreakable boxes in the paragraph line; one without explicit
// size contributes its text instead (never silently dropped).
function inlineBoxOf(c) {
  const st = flattenStyle(c.props && c.props.style);
  const width = Number(st.width);
  const height = Number(st.height);
  if (!(width > 0) || !(height > 0)) return null;
  const rawSrc = c.props && c.props.source;
  const src =
    typeof rawSrc === "number"
      ? `asset:${rawSrc}`
      : Array.isArray(rawSrc)
        ? rawSrc[0] && typeof rawSrc[0] === "object"
          ? rawSrc[0].uri
          : rawSrc[0]
        : rawSrc && typeof rawSrc === "object"
          ? rawSrc.uri
          : rawSrc;
  return {
    box: true,
    text: "",
    font: fontOf(c),
    width,
    height,
    src: c.type === "Image" ? src : null,
    backgroundColor: st.backgroundColor || null,
    radius: maxRadiusOf(st),
  };
}
function textRuns(inst) {
  const runs = [];
  (function walk(node) {
    for (const c of node.children) {
      if (c.type === "#text") {
        if (c.text) {
          const font = fontOf(c);
          runs.push({ text: applyTextTransform(c.text, font.transform), font });
        }
      } else if (c.type === "Text") walk(c);
      else {
        const box = inlineBoxOf(c);
        if (box) runs.push(box);
        else {
          const t = textContent(c);
          if (t) {
            const font = fontOf(c);
            runs.push({ text: applyTextTransform(t, font.transform), font });
          }
        }
      }
    }
  })(inst);
  return runs;
}
function fontKey(font) {
  return [
    font.size,
    font.bold,
    font.italic,
    font.color,
    font.lineHeight,
    font.tracking,
    font.mono,
    font.family,
    font.decoration,
    font.decorationColor,
  ].join("|");
}
// textTransform style (Wave A): uppercase/lowercase/capitalize
// applied to the drawn+measured text. The raw value (selection,
// copy) is unchanged, matching RN where transform is paint-only.
function applyTextTransform(text, transform) {
  if (!text || !transform || transform === "none") return text;
  if (transform === "uppercase") return text.toUpperCase();
  if (transform === "lowercase") return text.toLowerCase();
  if (transform === "capitalize")
    return text.replace(/(^|[\s\-/("'])(\S)/g, (m, pre, ch) => pre + ch.toUpperCase());
  return text;
}
// Ellipsize one string to maxWidth (Wave A numberOfLines /
// ellipsizeMode): tail "abc…", head "…xyz", middle "ab…yz",
// clip hard-cuts with no ellipsis. Char-trimmed by measure so
// measure and paint agree.
function ellipsizeText(text, font, maxWidth, mode) {
  if (maxWidth <= 0 || measureFont(text, font, 0).width <= maxWidth) return text;
  const ell = mode === "clip" ? "" : "…";
  const ellW = ell ? measureFont(ell, font, 0).width : 0;
  const budget = Math.max(0, maxWidth - ellW);
  const fits = (s) => measureFont(s, font, 0).width <= budget;
  if (mode === "head") {
    let s = text;
    while (s && !fits(s)) s = s.slice(1);
    return ell + s.replace(/^\s+/, "");
  }
  if (mode === "middle") {
    let head = text;
    let tail = "";
    // Grow head/tail alternately from the full string ends.
    let lo = 0;
    let hi = text.length;
    head = "";
    while (lo < hi) {
      const nextHead = text.slice(0, lo + 1);
      if (!fits(nextHead + tail)) break;
      head = nextHead;
      lo++;
      if (lo >= hi) break;
      const nextTail = text[hi - 1] + tail;
      if (!fits(head + nextTail)) break;
      tail = nextTail;
      hi--;
    }
    return head.replace(/\s+$/, "") + ell + tail.replace(/^\s+/, "");
  }
  let s = text;
  while (s && !fits(s)) s = s.slice(0, -1);
  return s.replace(/\s+$/, "") + ell;
}
// Wrap runs into visual lines: [{segments:[{text,font,width}],
// width, height}]. Greedy word wrap across run boundaries — a
// bold word mid-sentence wraps with its neighbours, it does not
// get its own paragraph. Spaces at a wrap point are dropped;
// explicit newlines break lines.
// opts.numberOfLines / opts.ellipsizeMode (Wave A): cap the line
// count; overflow ellipsizes the last kept line (tail default,
// head/middle/clip per ellipsizeMode). A single-line cap
// ellipsizes the whole text so head/middle show the real end.
function layoutTextRuns(runs, maxWidth, opts) {
  const lines = [];
  let line = { segments: [], width: 0, height: 0 };
  const pushLine = () => {
    lines.push(line);
    line = { segments: [], width: 0, height: 0 };
  };
  const addSegment = (text, font) => {
    if (!text) return;
    const width = measureFont(text, font, 0).width;
    const last = line.segments[line.segments.length - 1];
    if (last && fontKey(last.font) === fontKey(font)) {
      last.text += text;
      last.width += width;
    } else line.segments.push({ text, font, width });
    line.width += width;
    line.height = Math.max(line.height, font.lineHeight);
  };
  for (const run of runs) {
    if (run.box) {
      if (maxWidth > 0 && line.width > 0 && line.width + run.width > maxWidth + 0.5)
        pushLine();
      line.segments.push({
        text: "",
        font: run.font,
        width: run.width,
        box: run,
      });
      line.width += run.width;
      line.height = Math.max(line.height, run.height, run.font.lineHeight);
      continue;
    }
    const parts = run.text.split(/(\n|\s+)/);
    for (const part of parts) {
      if (!part) continue;
      if (part === "\n") {
        pushLine();
        continue;
      }
      const isSpace = /^\s+$/.test(part);
      const w = measureFont(part, run.font, 0).width;
      if (maxWidth > 0 && line.width > 0 && line.width + w > maxWidth + 0.5) {
        pushLine();
        if (isSpace) continue;
      }
      if (isSpace && line.width === 0 && maxWidth > 0) continue;
      addSegment(part, run.font);
    }
  }
  if (line.segments.length || !lines.length) pushLine();
  for (const l of lines)
    if (!l.height)
      l.height = runs.length ? runs[0].font.lineHeight : tokens.type.body.size;
  const numberOfLines =
    opts && typeof opts.numberOfLines === "number" && opts.numberOfLines > 0
      ? Math.floor(opts.numberOfLines)
      : 0;
  if (!numberOfLines) return lines;
  const mode = (opts && opts.ellipsizeMode) || "tail";
  const hasBox = runs.some((r) => r.box);
  // Single-line cap over a width: ellipsize the full text (head/
  // middle need the real tail; tail fills the width by chars, not
  // by the wrap's word break). Mixed fonts collapse to the first
  // run's font on the truncated line — named limit.
  if (numberOfLines === 1 && maxWidth > 0 && !hasBox) {
    const full = runs.map((r) => r.text).join("");
    if (!full.includes("\n") && runs.length) {
      const font = runs[0].font;
      if (measureFont(full, font, 0).width > maxWidth) {
        const text = ellipsizeText(full, font, maxWidth, mode);
        return [
          {
            segments: [{ text, font, width: measureFont(text, font, 0).width }],
            width: measureFont(text, font, 0).width,
            height: font.lineHeight,
          },
        ];
      }
      return lines.slice(0, 1);
    }
  }
  if (lines.length <= numberOfLines) return lines;
  const kept = lines.slice(0, numberOfLines);
  const last = kept[kept.length - 1];
  if (mode !== "clip" && last.segments.length) {
    const font = last.segments[last.segments.length - 1].font;
    const ell = "…";
    const ellW = measureFont(ell, font, 0).width;
    if (maxWidth > 0) {
      // Trim trailing segments until the ellipsis fits the width.
      while (last.segments.length && last.width + ellW > maxWidth) {
        const seg = last.segments[last.segments.length - 1];
        if (seg.box || seg.text.length <= 1) {
          last.width -= seg.width;
          last.segments.pop();
        } else {
          seg.text = seg.text.slice(0, -1).replace(/\s+$/, "");
          const w = measureFont(seg.text, seg.font, 0).width;
          last.width += w - seg.width;
          seg.width = w;
          if (!seg.text) last.segments.pop();
        }
      }
    }
    const tail = last.segments[last.segments.length - 1];
    if (tail && !tail.box && fontKey(tail.font) === fontKey(font)) {
      tail.text += ell;
      tail.width += ellW;
    } else {
      last.segments.push({ text: ell, font, width: ellW });
    }
    last.width += ellW;
  }
  return kept;
}

// SF tracking (letter spacing) by point size, from Apple's HIG
// Typography tracking table (SF Pro; the same curve serves macOS):
// tight through the teens (17pt: -0.43), neutral at 12pt, opening
// again at small sizes (10pt: +0.12) and large ones (26pt: +0.22).
// Linear interpolation between the table's integer sizes; clamped
// outside it. The C++ twin lives in
// v2/rn/host/fabric/sevyn-typography.h — keep the anchors identical.
const SF_TRACKING_ANCHORS = [
  [6, 0.24],
  [10, 0.12],
  [12, 0],
  [13, -0.08],
  [14, -0.15],
  [15, -0.23],
  [16, -0.31],
  [17, -0.43],
  [20, -0.45],
  [22, -0.26],
  [26, 0.22],
  [28, 0.38],
  [34, 0.4],
];
function trackingForSize(size) {
  const pts = SF_TRACKING_ANCHORS;
  if (size <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (size <= pts[i][0]) {
      const [s0, t0] = pts[i - 1];
      const [s1, t1] = pts[i];
      return t0 + ((t1 - t0) * (size - s0)) / (s1 - s0);
    }
  }
  return pts[pts.length - 1][1];
}

// Font families that select the monospaced system face (SF Mono's
// stand-in: DejaVu Sans Mono, staged in the image). Anything else
// uses the proportional system face.
const MONO_FAMILIES = new Set([
  "monospace",
  "ui-monospace",
  "sf mono",
  "sfmono-regular",
  "menlo",
  "courier",
  "courier new",
  "dejavu sans mono",
]);

function fontOf(inst) {
  // Font for a text leaf: text style props INHERIT root->leaf
  // (RN nested-Text semantics): a nested Text that sets only
  // fontWeight keeps the parent color/size/align, and a style
  // carrying only textAlign still counts (the old nearest-style
  // walk required a font prop, so textAlign-only styles were
  // silently dropped — audit P1).
  const chain = [];
  for (let n = inst; n; n = n.parent) chain.unshift(n);
  const st = {};
  const TEXT_PROPS = [
    "fontSize",
    "fontWeight",
    "fontStyle",
    "color",
    "lineHeight",
    "letterSpacing",
    "fontFamily",
    "textAlign",
    "textDecorationLine",
    "textDecorationColor",
    "textTransform",
  ];
  for (const n of chain) {
    const ns = flattenStyle(n.props && n.props.style);
    for (const k of TEXT_PROPS) if (ns[k] != null) st[k] = ns[k];
  }
  const size = st.fontSize != null ? Number(st.fontSize) : tokens.type.body.size;
  return {
    size,
    bold:
      st.fontWeight != null &&
      (st.fontWeight === "bold" ||
        st.fontWeight === "semibold" ||
        Number(st.fontWeight) >= 600),
    italic: st.fontStyle === "italic" || st.fontStyle === "oblique",
    color: st.color || "#ffffff",
    align: st.textAlign || "left",
    decoration: st.textDecorationLine || "none",
    decorationColor: st.textDecorationColor || null,
    lineHeight:
      st.lineHeight != null ? Number(st.lineHeight) : size * tokens.type.body.lineHeight,
    tracking: st.letterSpacing != null ? Number(st.letterSpacing) : trackingForSize(size),
    mono: st.fontFamily != null && MONO_FAMILIES.has(String(st.fontFamily).toLowerCase()),
    family: st.fontFamily != null ? String(st.fontFamily) : "",
    transform: st.textTransform || "none",
  };
}

// One measure call for a resolved font: the host takes the font's
// line height (px), tracking (pt) and mono flag so measure and paint
// agree — the painter draws with exactly these values.
function measureFont(text, font, maxW) {
  return Sevyn.measureText(
    text,
    font.size,
    font.bold,
    maxW,
    font.lineHeight,
    font.tracking,
    font.mono,
    font.family,
  );
}

function applyStyleToNode(inst) {
  layoutDirty = true;
  let st = styleOf(inst);
  // RN `horizontal` arranges a ScrollView's children in a row; the
  // renderer has one node for the viewport and its content, so the
  // row direction goes on that node (without mutating the props).
  if (
    inst.type === "ScrollView" &&
    inst.props &&
    inst.props.horizontal &&
    st.flexDirection !== "row"
  ) {
    st = Object.assign({}, st, { flexDirection: "row" });
  }
  Sevyn.yogaSetStyle(inst.yogaId, st);
}

// Install the Yoga measure function for a Text node (or a text leaf).
// Yoga calls it with (width, widthMode, height, heightMode); the host
// expects {width, height} back. measureText wraps for us.
function installTextMeasure(inst) {
  Sevyn.yogaSetMeasureFunc(inst.yogaId, (w, wm, h, hm) => {
    const maxW = wm === 2 || wm === 1 ? w : 0;
    const lines = layoutTextRuns(textRuns(inst), maxW, inst.props);
    let width = 0;
    let height = 0;
    for (const l of lines) {
      width = Math.max(width, l.width);
      height += l.height;
    }
    if (wm === 1) width = w;
    else if (wm === 2) width = Math.min(width, w);
    return { width, height };
  });
}

function installImageMeasure(inst) {
  // Images have no intrinsic size in M2: they must carry width/height
  // in style. Without them the node measures 0x0.
  Sevyn.yogaSetMeasureFunc(inst.yogaId, () => ({ width: 0, height: 0 }));
}

// Install the Yoga measure function for a TextInput: one line, sized
// to the displayed text (value, or the placeholder when empty).
// Multiline grows with its wrapped lines instead.
function installTextInputMeasure(inst) {
  Sevyn.yogaSetMeasureFunc(inst.yogaId, (w, wm, h, hm) => {
    const font = fontOf(inst);
    const value = textInputValue(inst);
    const display =
      value ||
      (inst.props && typeof inst.props.placeholder === "string"
        ? inst.props.placeholder
        : "");
    const multiline = !!(inst.props && inst.props.multiline);
    const maxW = wm === 2 || wm === 1 ? w : 0;
    const wrapped = multiline ? wrapMultiline(display, font, maxW) : display;
    const lines = multiline ? wrapped.split("\n").length : 1;
    const m = measureFont(display, font, 0);
    // A multiline input sizes to its longest wrapped line, not its
    // unwrapped width — the same measure contract as Text. With no
    // width constraint the wrapped lines are the logical (\n) lines;
    // the old code returned the whole note's concatenated width
    // there. A single-line input sizes to its full text, as before.
    let width = m.width;
    if (multiline) {
      width = 0;
      for (const line of wrapped.split("\n")) {
        width = Math.max(width, measureFont(line, font, 0).width);
      }
    }
    if (wm === 1) width = w;
    else if (wm === 2) width = Math.min(width, w);
    // Clamp to the height constraint (Notes scroll layer 2): the
    // measure used to ignore h/hm and always report the full
    // wrapped height, so a flex:1 multiline editor could grow its
    // frame to the note's content height instead of keeping the
    // bounded frame its parent gave it — and a field whose frame
    // IS its content has nothing to scroll (maxOffset 0). Exactly
    // returns the constraint; at-most caps the intrinsic height.
    let height = font.lineHeight * lines;
    if (hm === 1) height = h;
    else if (hm === 2) height = Math.min(height, h);
    return { width, height };
  });
}

// ------------------------------------------------------------ draw emission
function wrapText(text, font, maxWidth) {
  // Greedy word wrap into \n-separated lines; the painter draws one
  // line per \n. Returns the wrapped string. Each \n-separated
  // logical line wraps on its own: the old space-only split packed
  // words across \n boundaries (measureTextWidth stops at \n, so the
  // trial undercounted), which under-wrapped multi-paragraph text —
  // the host's measureTextHeight counts the \n breaks but the paint
  // packed across them, so a row sized taller than its paint (and a
  // long post-\n segment could overflow the width un-wrapped).
  if (maxWidth <= 0) return text;
  return text
    .split("\n")
    .map((line) => wrapLogicalLine(line, font, maxWidth))
    .join("\n");
}

// Greedy word wrap of ONE logical (\n-free) line.
function wrapLogicalLine(line, font, maxWidth) {
  const words = line.split(" ");
  const lines = [];
  let cur = "";
  for (const word of words) {
    const trial = cur ? cur + " " + word : word;
    if (measureFont(trial, font, 0).width <= maxWidth + 0.5) {
      cur = trial;
    } else {
      if (cur) lines.push(cur);
      cur = word;
    }
  }
  if (cur) lines.push(cur);
  return lines.join("\n");
}

// Wrap a multiline value: each logical (\n-separated) line is wrapped
// with wrapText, and the lines are re-joined — the painter draws one
// line per \n, so explicit newlines survive the wrap. (wrapText is
// \n-aware itself now; this stays as the multiline entry point.)
function wrapMultiline(text, font, maxWidth) {
  return wrapText(text, font, maxWidth);
}

// Greedy wrap of ONE logical line, mirroring wrapText's splits exactly
// but tracking each visual line's character span [start, end) in the
// original line. The caret and Up/Down use these spans so the caret
// row matches the rows the display actually draws. maxWidth <= 0
// returns the whole line as one span (single-line inputs).
function wrapLineSpans(line, font, maxWidth) {
  if (maxWidth <= 0) return [{ text: line, start: 0, end: line.length }];
  const words = line.split(" ");
  const spans = [];
  let cur = "";
  let curStart = 0;
  let pos = 0; // offset of the next word in `line`
  for (const word of words) {
    const wordStart = pos;
    const trial = cur ? cur + " " + word : word;
    if (measureFont(trial, font, 0).width <= maxWidth) {
      if (!cur) curStart = wordStart;
      cur = trial;
    } else {
      if (cur) {
        spans.push({ text: cur, start: curStart, end: curStart + cur.length });
      }
      cur = word;
      curStart = wordStart;
    }
    pos = wordStart + word.length + 1; // +1 for the space after this word
  }
  if (cur || spans.length === 0) {
    spans.push({ text: cur, start: curStart, end: curStart + cur.length });
  }
  return spans;
}

// Visual (wrapped) lines of a multiline value, each with its character
// span [start, end) in the original text. \n boundaries are preserved
// (an empty logical line is one empty visual line), and the wrap space
// between two visual lines belongs to neither span — so a caret offset
// always belongs to exactly one visual line.
function visualLines(text, font, maxWidth) {
  const out = [];
  let base = 0; // offset of the current logical line in `text`
  for (const logical of text.split("\n")) {
    for (const s of wrapLineSpans(logical, font, maxWidth)) {
      out.push({ text: s.text, start: base + s.start, end: base + s.end });
    }
    base += logical.length + 1; // +1 for the \n
  }
  return out;
}

// Linear-gradient backgrounds (backgroundImage style — the same
// surface Fabric reads through the vendored props): parse the CSS
// string form ("linear-gradient(180deg, #f00 0%, #00f 100%)", the
// form the expo-linear-gradient shim emits) and the RN array form
// ([{type: "linear-gradient", direction, colorStops}]) into the
// structured gradients the host's op parser resolves
// ({angle, stops: [{color, position}]}, angle in CSS degrees,
// position a fraction of the gradient line or null = unspecified),
// in CSS layer order (first listed paints on top). Corner keywords
// resolve against the frame aspect, exactly as the Fabric mount
// resolves them. Radial layers parse too (S3).
function gradientsOf(style, w, h) {
  const bg = style && (style.backgroundImage ?? style.experimental_backgroundImage);
  if (!bg) return [];
  const corner = (Math.atan2(w, h) * 180) / Math.PI;
  const keywordAngle = (words) => {
    const vert = words.includes("top") ? -1 : words.includes("bottom") ? 1 : 0;
    const horiz = words.includes("left") ? -1 : words.includes("right") ? 1 : 0;
    if (vert === 0 && horiz === 0) return null;
    if (vert === 0) return horiz > 0 ? 90 : 270;
    if (horiz === 0) return vert > 0 ? 180 : 0;
    if (vert < 0) return horiz > 0 ? corner : 360 - corner;
    return horiz > 0 ? 180 - corner : 180 + corner;
  };
  // Split on commas at paren depth 0 (rgba() stops and gradient
  // layers both nest commas).
  const splitTopLevel = (text) => {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      else if (text[i] === "," && depth === 0) {
        parts.push(text.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(text.slice(start));
    return parts;
  };
  const finish = (angle, stops) => {
    if (!stops || stops.length === 0) return null;
    const rad = (angle * Math.PI) / 180;
    const lineLen = Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad));
    return {
      angle,
      stops: stops.map((stop) => ({
        color: stop.color,
        position:
          stop.positionPx !== undefined && lineLen > 0
            ? stop.positionPx / lineLen
            : stop.position,
      })),
    };
  };
  const parseStop = (text) => {
    // "<color> [<position>%|<position>px]" — the colour may itself
    // contain parens/spaces (rgb()/rgba()).
    const m = text.trim().match(/^(.*?)(?:\s+(-?[\d.]+)(%|px))?$/);
    if (!m || !m[1]) return null;
    if (m[2] === undefined) return { color: m[1].trim(), position: null };
    const value = parseFloat(m[2]);
    if (m[3] === "%") return { color: m[1].trim(), position: value / 100 };
    return { color: m[1].trim(), position: null, positionPx: value };
  };
  const parseRadial = (inner) => {
    // radial-gradient([circle|ellipse] [rx ry|closest-side|...]
    //   [at cx cy], stops...) — the form the SVG/Skia adapters
    // emit, plus plain CSS. Centre/radii resolve to fractions of
    // the frame; default is the CSS farthest-corner ellipse.
    const parts = splitTopLevel(inner).map((part) => part.trim());
    let cx = 0.5,
      cy = 0.5,
      rx = null,
      ry = null,
      circle = false,
      stopParts = parts;
    const head = parts[0].toLowerCase();
    if (
      /^(circle|ellipse|closest-|farthest-|at\b|[\d.]+(%|px))/.test(head) &&
      !/^(#|rgb|hsl|[a-z]+\s*$)/.test(head.replace(/^(circle|ellipse)\s*/, ""))
    ) {
      stopParts = parts.slice(1);
      const at = head.split(/\bat\b/);
      const sizePart = at[0].trim();
      circle = sizePart.startsWith("circle");
      const nums = sizePart.match(/-?[\d.]+(%|px)?/g) || [];
      const dim = (tok, ref) =>
        tok.endsWith("%") ? parseFloat(tok) / 100 : parseFloat(tok) / ref;
      if (nums.length >= 1 && /closest|farthest/.test(sizePart) === false) {
        rx = dim(nums[0], w);
        ry = circle || nums.length < 2 ? (rx * w) / h : dim(nums[1], h);
      } else if (/closest-side/.test(sizePart)) {
        rx = Math.min(cx, 1 - cx);
        ry = Math.min(cy, 1 - cy);
        if (circle) rx = ry = Math.min(rx * w, ry * h) / w;
      } else if (/farthest-side/.test(sizePart)) {
        rx = Math.max(cx, 1 - cx);
        ry = Math.max(cy, 1 - cy);
        if (circle) rx = ry = Math.max(rx * w, ry * h) / w;
      }
      if (at[1]) {
        const pos = at[1].trim().split(/\s+/);
        const coord = (tok, ref) => {
          if (tok === "left" || tok === "top") return 0;
          if (tok === "right" || tok === "bottom") return 1;
          if (tok === "center") return 0.5;
          return tok.endsWith("%") ? parseFloat(tok) / 100 : parseFloat(tok) / ref;
        };
        if (pos.length >= 1) cx = coord(pos[0], w);
        if (pos.length >= 2) cy = coord(pos[1], h);
        // Re-resolve keyword sizes against the real centre.
        if (/closest-side/.test(sizePart)) {
          rx = Math.min(cx, 1 - cx);
          ry = Math.min(cy, 1 - cy);
        } else if (/farthest-side/.test(sizePart)) {
          rx = Math.max(cx, 1 - cx);
          ry = Math.max(cy, 1 - cy);
        }
      }
    }
    if (rx === null) {
      // CSS default: farthest-corner ellipse through the farthest
      // corner, preserving the farthest-side aspect.
      const sx = Math.max(cx, 1 - cx),
        sy = Math.max(cy, 1 - cy);
      const k = Math.sqrt(2);
      rx = sx * k;
      ry = sy * k;
      if (circle) rx = ry = Math.hypot(sx * w, sy * h) / w;
    }
    const stops = stopParts.map(parseStop);
    if (stops.some((stop) => stop === null) || stops.length === 0) return null;
    const meanR = (rx * w + ry * h) / 2 || 1;
    return {
      radial: true,
      cx,
      cy,
      rx,
      ry,
      angle: 180,
      stops: stops.map((stop) => ({
        color: stop.color,
        position: stop.positionPx !== undefined ? stop.positionPx / meanR : stop.position,
      })),
    };
  };
  const parseLayer = (layerText) => {
    const rm = layerText.trim().match(/^radial-gradient\((.*)\)$/s);
    if (rm) return parseRadial(rm[1]);
    const m = layerText.trim().match(/^linear-gradient\((.*)\)$/s);
    if (!m) return null;
    const parts = splitTopLevel(m[1]).map((part) => part.trim());
    let angle = 180;
    let stopParts = parts;
    const first = parts[0].toLowerCase();
    const angleMatch = first.match(/^(-?[\d.]+)(deg|grad|rad|turn)$/);
    if (angleMatch) {
      const value = parseFloat(angleMatch[1]);
      angle =
        angleMatch[2] === "deg"
          ? value
          : angleMatch[2] === "grad"
            ? value * 0.9
            : angleMatch[2] === "rad"
              ? (value * 180) / Math.PI
              : value * 360;
      stopParts = parts.slice(1);
    } else if (first.startsWith("to ")) {
      const resolved = keywordAngle(first.slice(3).split(/\s+/));
      if (resolved === null) return null;
      angle = resolved;
      stopParts = parts.slice(1);
    }
    const stops = stopParts.map(parseStop);
    if (stops.some((stop) => stop === null)) return null;
    return finish(angle, stops);
  };
  if (typeof bg === "string") {
    const layers = [];
    for (const layerText of splitTopLevel(bg)) {
      const parsed = parseLayer(layerText);
      if (parsed) layers.push(parsed);
    }
    return layers;
  }
  if (Array.isArray(bg)) {
    const layers = [];
    for (const layer of bg) {
      if (layer && layer.type === "radial-gradient") {
        const stops = (layer.colorStops || []).map((stop) => {
          if (!stop || stop.color === undefined) return null;
          const positions = stop.positions;
          if (Array.isArray(positions) && positions.length > 0) {
            const pos = positions[0];
            if (typeof pos === "string" && pos.endsWith("%"))
              return { color: stop.color, position: parseFloat(pos) / 100 };
            if (typeof pos === "number")
              return { color: stop.color, position: null, positionPx: pos };
          }
          return { color: stop.color, position: null };
        });
        if (stops.some((stop) => stop === null) || stops.length === 0) continue;
        layers.push({
          radial: true,
          cx: 0.5,
          cy: 0.5,
          rx: Math.SQRT1_2,
          ry: Math.SQRT1_2,
          angle: 180,
          stops: stops.map((s) => ({
            color: s.color,
            position: s.position,
          })),
        });
        continue;
      }
      if (!layer || layer.type !== "linear-gradient") continue;
      let angle = 180;
      const dir = layer.direction;
      // RN canonical form: direction is a string ("90deg",
      // "to bottom right"); tolerate an object form too.
      const dirText =
        typeof dir === "string"
          ? dir
          : dir && typeof dir.value === "string"
            ? dir.value
            : null;
      if (dir && dir.type === "angle" && typeof dir.value === "number") angle = dir.value;
      else if (dirText) {
        const angleMatch = dirText.trim().match(/^(-?[\d.]+)(deg|grad|rad|turn)$/);
        if (angleMatch) {
          const value = parseFloat(angleMatch[1]);
          angle =
            angleMatch[2] === "deg"
              ? value
              : angleMatch[2] === "grad"
                ? value * 0.9
                : angleMatch[2] === "rad"
                  ? (value * 180) / Math.PI
                  : value * 360;
        } else {
          const resolved = keywordAngle(
            dirText
              .trim()
              .replace(/^to\s+/, "")
              .split(/\s+/),
          );
          if (resolved !== null) angle = resolved;
        }
      }
      const stops = (layer.colorStops || []).map((stop) => {
        if (!stop || stop.color === undefined) return null;
        const positions = stop.positions;
        if (Array.isArray(positions) && positions.length > 0) {
          const pos = positions[0];
          if (typeof pos === "number")
            return { color: stop.color, position: null, positionPx: pos };
          if (typeof pos === "string" && pos.endsWith("%"))
            return { color: stop.color, position: parseFloat(pos) / 100 };
        }
        return { color: stop.color, position: null };
      });
      if (stops.some((stop) => stop === null)) continue;
      const finished = finish(angle, stops);
      if (finished) layers.push(finished);
    }
    return layers;
  }
  return [];
}

// ------------------------------------------------- static-subtree op cache
// Damage-limited present, JS half (2026-12-14): presentRoot used to
// re-emit every op of the whole tree on every commit — text wrap +
// measure, gradient parsing, the lot — so a dock drag re-emitted
// the wallpaper, desktop icons and top bar at motion rate. A
// subtree whose inputs have not changed emits byte-identical ops,
// so cache them on the instance and replay the array.
//
// Validation is exact, never heuristic. A hit requires: same
// origin, same Yoga layout box for the subtree root, same clip
// context, same inherited font, and a snapshot of the whole
// subtree (every instance's props REFERENCE, text, hidden flag,
// scroll offset and children identity) still matching. Props are
// immutable by React convention and commitUpdate replaces the
// object, so a re-rendered subtree misses and re-emits; a subtree
// React bailed out on (memo / state isolated in a sibling, the
// dock-drag case) hits. Internal layout is a pure function of the
// subtree's props/text and its root box, both checked, so no
// descendant Yoga reads are needed on a hit.
//
// Volatile subtrees never cache: anything containing a TextInput
// (caret/selection/scroll state lives outside props), a ScrollView
// (content-size side effects + scroll), the focused instance
// (focus ring), a selectable Text (selection highlight), or the
// text-drag drop caret target. Those re-emit every present,
// exactly as before.
let opsCacheHits = 0;
let opsCacheMisses = 0;

// RN P3: Animated / opacity / transform paint. Style values may be
// Animated nodes (__getValue) — resolve them at emit time so a
// JS-driven animation paints per frame. Opacity inherits as a
// product down the subtree and rides each op (host parseOps reads
// it into DrawOp.opacity); translate offsets the emit origin;
// scale is recorded on ops for the host transform path. A subtree
// carrying any of these is volatile: it never enters the ops
// cache, or a cached frame would freeze the animation.
function resolveStyleNumber(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value.__getValue === "function") {
    const n = value.__getValue();
    if (typeof n === "number" && Number.isFinite(n)) return n;
  }
  return fallback;
}
function styleFx(inst) {
  const st = styleOf(inst);
  let dx = 0;
  let dy = 0;
  let scaleX = 1;
  let scaleY = 1;
  let animated = false;
  const opacity = resolveStyleNumber(st.opacity, 1);
  if (st.opacity && typeof st.opacity === "object") animated = true;
  if (Array.isArray(st.transform)) {
    for (const entry of st.transform) {
      if (!entry || typeof entry !== "object") continue;
      for (const key of Object.keys(entry)) {
        if (entry[key] && typeof entry[key] === "object") animated = true;
        const n = resolveStyleNumber(entry[key], NaN);
        if (!Number.isFinite(n)) continue;
        if (key === "translateX") dx += n;
        else if (key === "translateY") dy += n;
        else if (key === "scale") {
          scaleX *= n;
          scaleY *= n;
        } else if (key === "scaleX") scaleX *= n;
        else if (key === "scaleY") scaleY *= n;
      }
    }
  }
  // LayoutAnimation in flight: per-instance glide offset + fade.
  const layoutFx = layoutAnimationFxFor(inst);
  if (layoutFx) {
    dx += layoutFx.dx;
    dy += layoutFx.dy;
    scaleX *= layoutFx.scaleX;
    scaleY *= layoutFx.scaleY;
    animated = true;
  }
  return {
    opacity: Math.max(0, Math.min(1, opacity * (layoutFx ? layoutFx.opacity : 1))),
    dx,
    dy,
    scaleX,
    scaleY,
    animated,
    active:
      animated || opacity !== 1 || dx !== 0 || dy !== 0 || scaleX !== 1 || scaleY !== 1,
  };
}
function subtreeHasFx(inst) {
  if (styleFx(inst).active) return true;
  for (const c of inst.children) if (subtreeHasFx(c)) return true;
  return false;
}

function subtreeSnapshot(inst, out) {
  if (inst.type === "TextInput" || inst.type === "ScrollView") return false;
  if (styleFx(inst).active) return false;
  if (inst === focusedInstance) return false;
  if (textDropCaret && textDropCaret.inst === inst) return false;
  if (inst.props && inst.props.selectable) return false;
  out.push({
    inst,
    props: inst.props,
    text: inst.text,
    hidden: inst.hidden,
    pressed: !!inst._pressed,
    hovered: !!inst._hovered,
    scrollX: inst.scrollX,
    scrollY: inst.scrollY,
    kids: inst.children.slice(),
  });
  for (const c of inst.children) {
    if (!subtreeSnapshot(c, out)) return false;
  }
  return true;
}

function snapshotValid(snapshot) {
  for (const rec of snapshot) {
    const inst = rec.inst;
    if (
      inst.props !== rec.props ||
      inst.text !== rec.text ||
      inst.hidden !== rec.hidden ||
      !!inst._pressed !== rec.pressed ||
      !!inst._hovered !== rec.hovered ||
      inst.scrollX !== rec.scrollX ||
      inst.scrollY !== rec.scrollY ||
      inst.children.length !== rec.kids.length ||
      inst === focusedInstance ||
      (textDropCaret && textDropCaret.inst === inst)
    ) {
      return false;
    }
    for (let i = 0; i < rec.kids.length; i++) {
      if (inst.children[i] !== rec.kids[i]) return false;
    }
  }
  return true;
}

function fontKeyOf(inst) {
  const f = fontOf(inst);
  return [
    f.size,
    f.bold,
    f.color,
    f.align,
    f.lineHeight,
    f.tracking,
    f.mono,
    f.family,
    f.decoration,
  ].join("|");
}

// RefreshControl: the element passed as ScrollView's
// refreshControl prop (RN shape). Its props carry refreshing /
// onRefresh / enabled / tintColor / title / colors.
function refreshControlProps(inst) {
  const rc = inst.props && inst.props.refreshControl;
  if (!rc || typeof rc !== "object") return null;
  const p = rc.props || rc;
  if (!p || (p.onRefresh == null && p.refreshing == null)) return null;
  return p;
}
const REFRESH_PULL_THRESHOLD = 64;
const REFRESH_HEADER_H = 48;
// Spinner header: 8 dots fading around a circle (phase from
// pull distance, or wall clock while refreshing) + title.
function emitRefreshHeader(inst, rc, x, y, w, ops) {
  const pull = refreshDisplayedPull(inst._refreshPull || 0);
  const phase = rc.refreshing
    ? Math.floor(Date.now() / 100) % 8
    : Math.min(7, Math.floor((pull / REFRESH_PULL_THRESHOLD) * 8));
  const color = rc.tintColor || (Array.isArray(rc.colors) && rc.colors[0]) || "#8e8e93";
  const cx = x + w / 2;
  const cy = y + REFRESH_HEADER_H / 2 - (rc.title ? 8 : 0);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const fade = 1 - ((phase - i + 8) % 8) / 8;
    ops.push({
      type: "rect",
      x: cx + Math.cos(a) * 10 - 2,
      y: cy + Math.sin(a) * 10 - 2,
      w: 4,
      h: 4,
      radius: 2,
      color: colorWithAlpha(color, 0.25 + 0.75 * fade),
      nodeId: -1,
    });
  }
  if (rc.title)
    ops.push({
      type: "text",
      x,
      y: y + REFRESH_HEADER_H - 18,
      w,
      h: 16,
      text: String(rc.title),
      fontSize: 12,
      bold: false,
      lineHeight: 16,
      letterSpacing: 0,
      mono: false,
      family: "",
      color: rc.titleColor || color,
      align: "center",
      nodeId: -1,
    });
}

let presentRanges = null;
let lastPresentOps = null;
let lastPresentRanges = new Map();
function emitInstance(inst, ox, oy, ops, clip, fx, pe) {
  if (inst.hidden) return;
  const rangeStart = ops.length;
  const l = Sevyn.yogaGetLayout(inst.yogaId);
  // Viewport culling (scroll smoothness): a subtree more than
  // one clip-size outside the ScrollView/overflow clip cannot
  // paint visibly; skip its ops. Mirrors the Fabric mount.
  if (clip && typeof clip === "object" && !(fx && fx.active)) {
    const margin = Math.max(clip.w, clip.h);
    const ax = ox + l.x;
    const ay = oy + l.y;
    if (
      l.width > 0 &&
      l.height > 0 &&
      (ax + l.width < clip.x - margin ||
        ax > clip.x + clip.w + margin ||
        ay + l.height < clip.y - margin ||
        ay > clip.y + clip.h + margin)
    )
      return;
  }
  const cache = fx && fx.active ? null : inst._opsCache;
  if (
    cache &&
    cache.ox === ox &&
    cache.oy === oy &&
    cache.lx === l.x &&
    cache.ly === l.y &&
    cache.w === l.width &&
    cache.h === l.height &&
    (cache.clip === clip ||
      (cache.clip &&
        clip &&
        typeof clip === "object" &&
        cache.clip.x === clip.x &&
        cache.clip.y === clip.y &&
        cache.clip.w === clip.w &&
        cache.clip.h === clip.h)) &&
    cache.fontKey === fontKeyOf(inst) &&
    cache.pe === (pe || "auto") &&
    snapshotValid(cache.snapshot)
  ) {
    opsCacheHits++;
    for (const op of cache.ops) ops.push(op);
    if (presentRanges) presentRanges.set(inst, [rangeStart, ops.length]);
    return;
  }
  opsCacheMisses++;
  const start = ops.length;
  emitInstanceBody(inst, ox, oy, ops, clip, fx, pe);
  const snapshot = [];
  if (subtreeSnapshot(inst, snapshot)) {
    inst._opsCache = {
      ox,
      oy,
      lx: l.x,
      ly: l.y,
      w: l.width,
      h: l.height,
      clip,
      pe: pe || "auto",
      fontKey: fontKeyOf(inst),
      snapshot,
      ops: ops.slice(start),
    };
  } else {
    inst._opsCache = null;
  }
  if (presentRanges) presentRanges.set(inst, [rangeStart, ops.length]);
}

// Sibling paint order honours zIndex (RN: higher zIndex paints
// above, stable within equal zIndex) — the Fabric path gets this
// from the differentiator's orderIndex, the reconciler must do it
// itself or an absolute header overlay (zIndex 20) paints under
// whichever sibling follows it in the tree. Tokrah feed header,
// GF65 2026-12-28. Layout/hit order stay tree order; only paint
// reorders, exactly like RN.
function paintOrderedChildren(inst) {
  const kids = inst.children;
  let anyZ = false;
  for (const c of kids) {
    const z = styleOf(c).zIndex;
    if (typeof z === "number" && z !== 0) {
      anyZ = true;
      break;
    }
  }
  if (!anyZ) return kids;
  return kids
    .map((c, i) => [c, i, Number(styleOf(c).zIndex) || 0])
    .sort((a, b) => a[2] - b[2] || a[1] - b[1])
    .map((e) => e[0]);
}
function emitChildren(inst, x, y, ops, clip, fx, pe) {
  for (const c of paintOrderedChildren(inst)) emitInstance(c, x, y, ops, clip, fx, pe);
}
function emitInstanceBody(inst, ox, oy, ops, clip, fx, pe) {
  const own = styleFx(inst);
  const parentFx = fx || {
    opacity: 1,
    dx: 0,
    dy: 0,
    scaleX: 1,
    scaleY: 1,
    active: false,
  };
  const effective = {
    opacity: parentFx.opacity * own.opacity,
    dx: parentFx.dx + own.dx,
    dy: parentFx.dy + own.dy,
    scaleX: parentFx.scaleX * own.scaleX,
    scaleY: parentFx.scaleY * own.scaleY,
    active: parentFx.active || own.active,
  };
  const start = ops.length;
  emitInstanceBodyInner(inst, ox + own.dx, oy + own.dy, ops, clip, effective, pe);
  // Stamp this subtree's ops with the inherited opacity / scale.
  // Child wrappers already stamped theirs (with the same product),
  // so only unstamped ops — this instance's own — are filled here.
  if (effective.active) {
    for (let i = start; i < ops.length; i++) {
      if (ops[i].opacity === undefined) ops[i].opacity = effective.opacity;
      if (ops[i].scaleX === undefined && effective.scaleX !== 1)
        ops[i].scaleX = effective.scaleX;
      if (ops[i].scaleY === undefined && effective.scaleY !== 1)
        ops[i].scaleY = effective.scaleY;
    }
  }
}
function emitInstanceBodyInner(inst, ox, oy, ops, clip, fx, pe) {
  if (inst.hidden) return;
  const l = Sevyn.yogaGetLayout(inst.yogaId);
  const x = ox + l.x;
  const y = oy + l.y;
  const w = l.width;
  const h = l.height;
  const st = styleOf(inst);
  const pressable =
    inst.type === "Pressable" ||
    !!(inst.props && inst.props.onPress) ||
    hasResponderHandlers(inst);
  // pointerEvents gate (Wave A): self hit-testability + the mode
  // children inherit. nodeId -1 ops never hit on the host.
  const peGate = pointerEventsGate(pe || "auto", pointerEventsOf(inst));
  const selfHitId = peGate.self ? inst.yogaId : -1;
  const nodeId = pressable ? selfHitId : -1;
  // hitSlop (Wave A): a transparent expanded hit rect under the
  // paint, so the press area grows without growing the visual.
  // Emitted first in the subtree: children and later siblings
  // still win where they overlap.
  const slop = pressable || inst.type === "TextInput" ? hitSlopOf(inst) : null;
  if (slop && selfHitId >= 0 && inst.type !== "ScrollView") {
    ops.push({
      type: "rect",
      x: x - slop.left,
      y: y - slop.top,
      w: w + slop.left + slop.right,
      h: h + slop.top + slop.bottom,
      color: "#00000000",
      nodeId: selfHitId,
    });
  }

  if (inst.type === "ScrollView") {
    emitShadowOps(st, x, y, w, h, ops);
    // Clip to the viewport; children shift by the scroll offset.
    ops.push({ type: "pushClip", x, y, w, h, radius: st.borderRadius || 0 });
    if (st.backgroundColor) {
      // A ScrollView that declares onContextMenu (gap unit 10, audit
      // #13: the Files list) or onPress (gap unit 13: the Files list
      // clears the selection on an empty-space click) is hit-testable:
      // its background rect carries its yogaId, so a press on empty
      // list space dispatches the handler instead of hitting nothing
      // (only Pressable / onPress views emit hit rects, and a
      // ScrollView is neither). Without either the rect stays nodeId
      // -1, as before — no other ScrollView changes behaviour.
      // Children are emitted after this rect, so a row still wins
      // the hit-test where it overlaps the list surface.
      ops.push(
        Object.assign(
          {
            type: "rect",
            x,
            y,
            w,
            h,
            color: st.backgroundColor,
            radius: maxRadiusOf(st),
            radii: radiiOf(st),
            nodeId:
              inst.props && (inst.props.onContextMenu || inst.props.onPress)
                ? selfHitId
                : -1,
          },
          strokeFields(st),
        ),
      );
    } else if (borderOf(st).uniform) {
      ops.push(
        Object.assign(
          {
            type: "rect",
            x,
            y,
            w,
            h,
            color: "#00000000",
            radius: maxRadiusOf(st),
            radii: radiiOf(st),
            nodeId: -1,
          },
          strokeFields(st),
        ),
      );
    }
    // Gradient layers over the colour rect, CSS order (first
    // listed paints on top, so emit in reverse).
    for (const gradient of gradientsOf(st, w, h).reverse()) {
      ops.push({
        type: "rect",
        x,
        y,
        w,
        h,
        radius: maxRadiusOf(st),
        radii: radiiOf(st),
        gradient,
        nodeId:
          inst.props && (inst.props.onContextMenu || inst.props.onPress) ? selfHitId : -1,
      });
    }
    // Content size = max descendant extent (for scroll clamping).
    // Must walk ALL descendants, not just direct children: a
    // ScrollView often has a single wrapper child flex-constrained
    // to the viewport height, while the real content (grandchildren)
    // overflows it — Tokrah's Go Live screen's wrapper is 1200 tall
    // but its content reaches 1387, and the direct-children extent
    // clamped the scroll to 0. Stop at nested ScrollViews: their own
    // content is clipped by them and must not count toward this one.
    let cw = 0;
    let ch = 0;
    function contentExtent(node, oy2, ox2) {
      for (const c of node.children) {
        const cl = Sevyn.yogaGetLayout(c.yogaId);
        // Yoga returns NaN (YGUndefined) for unmeasured nodes; one
        // NaN would poison the whole extent via Math.max.
        const ex = ox2 + cl.x + cl.width;
        const ey = oy2 + cl.y + cl.height;
        if (Number.isFinite(ex)) cw = Math.max(cw, ex);
        if (Number.isFinite(ey)) ch = Math.max(ch, ey);
        if (c.type !== "ScrollView") contentExtent(c, oy2 + cl.y, ox2 + cl.x);
      }
    }
    contentExtent(inst, 0, 0);
    inst.contentWidth = cw;
    inst.contentHeight = ch;
    const horizontal = isHorizontalScrollView(inst);
    // Clamp the offset to the known content extent: an initial
    // contentOffset past the end (or content that shrank under a
    // scrolled position) must not paint blank space. Skipped while
    // the content extent is still 0 so a starting offset survives
    // until its content exists.
    if (!inst._physicsOverscroll) {
      if (horizontal && cw > 0)
        inst.scrollX = Math.max(0, Math.min(Math.max(0, cw - w), inst.scrollX));
      if (!horizontal && ch > 0)
        inst.scrollY = Math.max(0, Math.min(Math.max(0, ch - h), inst.scrollY));
    }
    const dx = horizontal ? -inst.scrollX : 0;
    let dy = horizontal ? 0 : -inst.scrollY;
    const rc = horizontal ? null : refreshControlProps(inst);
    if (
      rc &&
      inst._refreshWasRefreshing &&
      !rc.refreshing &&
      (inst._refreshPull || 0) > 0 &&
      !inst._refreshSpringTimer
    )
      scheduleRefreshSpring(inst);
    if (rc) inst._refreshWasRefreshing = !!rc.refreshing;
    if (rc && !rc.refreshing && inst.scrollY > 0) {
      inst._refreshPull = 0;
      inst._refreshFired = false;
    }
    const refreshShift = rc
      ? rc.refreshing
        ? REFRESH_HEADER_H
        : refreshDisplayedPull(inst._refreshPull || 0) * 0.75
      : 0;
    dy += refreshShift;
    emitInsetShadowOps(st, x, y, w, h, ops);
    emitChildren(inst, x + dx, y + dy, ops, { x, y, w, h }, fx, peGate.children);
    if (rc && (rc.refreshing || (inst._refreshPull || 0) > 0))
      emitRefreshHeader(inst, rc, x, y, w, ops);
    ops.push({ type: "popClip" });
    if (borderOf(st).any && !borderOf(st).uniform) emitBorderSideOps(st, x, y, w, h, ops);
    // Scroll indicator thumb on the scroll axis (RN defaults both
    // shows*ScrollIndicator props to true), painted over the
    // content edge like the multiline TextInput thumb and never
    // hit-testable.
    const p = inst.props || {};
    // flashScrollIndicators() temporarily shows the thumb even
    // when shows*ScrollIndicator is false (RN behaviour).
    const flashing = Date.now() < (inst._flashIndicatorsUntil || 0);
    const thumb = horizontal
      ? p.showsHorizontalScrollIndicator !== false || flashing
        ? scrollIndicatorThumb(w, cw, inst.scrollX)
        : null
      : p.showsVerticalScrollIndicator !== false || flashing
        ? scrollIndicatorThumb(h, ch, inst.scrollY)
        : null;
    if (thumb) {
      ops.push(
        horizontal
          ? {
              type: "rect",
              x: x + thumb.position,
              y: y + h - 6,
              w: thumb.length,
              h: 4,
              radius: 2,
              color: "#8e8e9388",
              nodeId: -1,
            }
          : {
              type: "rect",
              x: x + w - 6,
              y: y + thumb.position,
              w: 4,
              h: thumb.length,
              radius: 2,
              color: "#8e8e9388",
              nodeId: -1,
            },
      );
    }
    return;
  }

  if (inst.type === "BlurView") {
    // Real backdrop blur: the host painters blur what is already
    // painted under this rect (wallpaper under shell glass, post
    // content under a Crew veil), then mix the tint. Children
    // recurse after and stay sharp. Props mirror expo-blur:
    // intensity 0..100, tint light/dark/default; style may carry
    // an explicit tint colour via backgroundColor.
    const p = inst.props || {};
    const intensity = Math.max(
      0,
      Math.min(100, typeof p.intensity === "number" ? p.intensity : 50),
    );
    const dark = typeof p.tint === "string" && p.tint.indexOf("dark") !== -1;
    const alpha = Math.round(255 * (0.2 + 0.5 * (intensity / 100)));
    const tintHex =
      st.backgroundColor ||
      (dark ? "#000000" : "#ffffff") + alpha.toString(16).padStart(2, "0");
    ops.push({
      type: "backdropBlur",
      x,
      y,
      w,
      h,
      radius: maxRadiusOf(st),
      radii: radiiOf(st),
      blurRadius: 2 + intensity * 0.32,
      color: tintHex,
      nodeId,
    });
  } else if (inst.type === "View" || inst.type === "Pressable") {
    // A View that declares onContextMenu (gap unit 11, audit #14:
    // the shell desktop surface) is hit-testable: its rect carries
    // its yogaId, so a right-click on empty desktop space dispatches
    // onContextMenu instead of hitting nothing (only Pressable /
    // onPress views emit hit rects, and a plain View is neither).
    // Without onContextMenu the rect stays nodeId -1 — or is not
    // emitted at all when there is no background — as before, so no
    // other View changes behaviour. Children are emitted after this
    // rect, so an icon still wins the hit-test where it overlaps
    // the desktop surface.
    const menuId = inst.props && inst.props.onContextMenu ? selfHitId : -1;
    const hitId = nodeId >= 0 ? nodeId : menuId;
    emitShadowOps(st, x, y, w, h, ops);
    if (st.backgroundColor || borderOf(st).uniform) {
      ops.push(
        Object.assign(
          {
            type: "rect",
            x,
            y,
            w,
            h,
            color: st.backgroundColor || "#00000000",
            radius: maxRadiusOf(st),
            radii: radiiOf(st),
            nodeId: hitId,
          },
          strokeFields(st),
        ),
      );
    } else if (pressable || menuId >= 0) {
      // Pressable with no background still needs a hit rect — and
      // so does a View with onContextMenu and no background.
      ops.push({ type: "rect", x, y, w, h, color: "#00000000", nodeId: hitId });
    }
    // Linear-gradient background layers over the colour rect (CSS
    // order — first listed paints on top, so emit in reverse),
    // carrying the same hit id and corner radius.
    for (const gradient of gradientsOf(st, w, h).reverse()) {
      ops.push({
        type: "rect",
        x,
        y,
        w,
        h,
        radius: maxRadiusOf(st),
        radii: radiiOf(st),
        gradient,
        nodeId: hitId,
      });
    }
    if (borderOf(st).any && !borderOf(st).uniform) emitBorderSideOps(st, x, y, w, h, ops);
  } else if (inst.type === "WebView") {
    // A WebView paints its background rect like a View; the adopted
    // Chromium surface is composited on top of it by Genesis, so the
    // rect is the page's place in the window. Children (the
    // placeholder / failure text) recurse through the shared path
    // below. Never a hit rect: pointer input over the page goes to
    // Chromium through the compositor, not through the RN hit path.
    if (st.backgroundColor) {
      ops.push({
        type: "rect",
        x,
        y,
        w,
        h,
        color: st.backgroundColor,
        radius: maxRadiusOf(st),
        radii: radiiOf(st),
        nodeId: -1,
      });
    }
  } else if (inst.type === "Text") {
    const font = fontOf(inst);
    const raw = textContent(inst);
    // Read-only selection (fix 4d): a `selectable` Text is
    // hit-testable — a transparent rect carrying its yogaId, the
    // same pattern as a Pressable — so a press resolves to it, and
    // a non-collapsed selection paints the unit-3 highlight over
    // the wrapped lines, exactly like a TextInput's. Without the
    // prop nothing changes: no hit rect, no highlight, and the text
    // op below keeps nodeId -1 unless the Text has onPress.
    if (inst.props && inst.props.selectable) {
      ops.push({
        type: "rect",
        x,
        y,
        w,
        h,
        color: "#00000000",
        nodeId: selfHitId,
      });
      const { start, end } = selectionRangeFor(inst);
      if (raw && start !== end) {
        const hlLines = visualLines(raw, font, w);
        const lineH = font.lineHeight;
        hlLines.forEach((line, row) => {
          const s = Math.max(start, line.start);
          const e = Math.min(end, line.end);
          if (e <= s) return;
          const x0 = measureFont(raw.slice(line.start, s), font, 0).width;
          const x1 = measureFont(raw.slice(line.start, e), font, 0).width;
          ops.push({
            type: "rect",
            x: x + x0,
            y: y + row * lineH + 1,
            w: Math.max(0, x1 - x0),
            h: Math.max(1, lineH - 2),
            color: "#3b82f680",
            nodeId: -1,
          });
        });
      }
    }
    const runs0 = textRuns(inst);
    if (raw || runs0.some((r) => r.box)) {
      const runs = runs0;
      const uniform =
        !runs.some((r) => r.box) &&
        (runs.length <= 1 ||
          runs.every((r) => fontKey(r.font) === fontKey(runs[0].font)));
      const capped =
        inst.props &&
        typeof inst.props.numberOfLines === "number" &&
        inst.props.numberOfLines > 0;
      if (!capped && uniform && runs.every((r) => r.font.decoration === "none")) {
        // Legacy single-op path: one style for the whole
        // paragraph, host aligns within (x, w).
        ops.push({
          type: "text",
          x,
          y,
          w,
          h,
          text: wrapText(applyTextTransform(raw, font.transform), font, w),
          fontSize: font.size,
          bold: font.bold,
          italic: font.italic,
          lineHeight: font.lineHeight,
          letterSpacing: font.tracking,
          mono: font.mono,
          family: font.family,
          color: font.color,
          align: font.align,
          nodeId,
        });
      } else {
        // Per-run paint: each wrapped line is positioned by the
        // paragraph textAlign, each segment by its own font.
        const lines = layoutTextRuns(runs, w, inst.props);
        let ly = y;
        lines.forEach((line, row) => {
          let lx = x;
          let gap = 0;
          if (font.align === "center") lx = x + Math.max(0, (w - line.width) / 2);
          else if (font.align === "right") lx = x + Math.max(0, w - line.width);
          else if (
            font.align === "justify" &&
            row < lines.length - 1 &&
            line.segments.length > 1 &&
            line.width < w
          )
            gap = (w - line.width) / (line.segments.length - 1);
          for (const seg of line.segments) {
            if (seg.box) {
              const by = ly + line.height - seg.box.height;
              if (seg.box.src)
                ops.push({
                  type: "image",
                  x: lx,
                  y: by,
                  w: seg.box.width,
                  h: seg.box.height,
                  asset: seg.box.src,
                  radius: seg.box.radius,
                  nodeId: -1,
                });
              else if (seg.box.backgroundColor)
                ops.push({
                  type: "rect",
                  x: lx,
                  y: by,
                  w: seg.box.width,
                  h: seg.box.height,
                  color: seg.box.backgroundColor,
                  radius: seg.box.radius,
                  nodeId: -1,
                });
            } else if (seg.text.trim()) {
              ops.push({
                type: "text",
                x: lx,
                y: ly,
                w: seg.width,
                h: line.height,
                text: seg.text,
                fontSize: seg.font.size,
                bold: seg.font.bold,
                italic: seg.font.italic,
                lineHeight: seg.font.lineHeight,
                letterSpacing: seg.font.tracking,
                mono: seg.font.mono,
                family: seg.font.family,
                color: seg.font.color,
                align: "left",
                nodeId,
              });
            }
            const deco = seg.font.decoration || "none";
            if (deco.includes("underline") || deco.includes("line-through")) {
              const dy = deco.includes("underline")
                ? ly + line.height - 2
                : ly + line.height / 2;
              ops.push({
                type: "rect",
                x: lx,
                y: dy,
                w: seg.width,
                h: 1,
                color: seg.font.decorationColor || seg.font.color,
                nodeId: -1,
              });
            }
            lx += seg.width + gap;
          }
          ly += line.height;
        });
      }
    }
  } else if (inst.type === "Image") {
    emitShadowOps(st, x, y, w, h, ops);
    // RN source shapes: string path, {uri}, Metro asset number,
    // or an array of candidates (first wins here; the shim's
    // load-event path owns fallback selection).
    const rawSrc = inst.props && inst.props.source;
    const src =
      typeof rawSrc === "number"
        ? `asset:${rawSrc}`
        : Array.isArray(rawSrc)
          ? rawSrc[0] && typeof rawSrc[0] === "object"
            ? rawSrc[0].uri
            : rawSrc[0]
          : rawSrc && typeof rawSrc === "object"
            ? rawSrc.uri
            : rawSrc;
    // Cover-fit (CSS object-fit: cover): when the app asks for it,
    // the host crops the source to the target aspect instead of
    // stretching the full source onto the full target rect. Opt-in —
    // default (no resizeMode, or anything else) is the legacy
    // stretch, so dock icons and app art are unchanged.
    const cover = !!(inst.props && inst.props.resizeMode === "cover");
    const fitModes = {
      cover: 1,
      contain: 2,
      center: 3,
      none: 3,
      "scale-down": 4,
      stretch: 0,
      repeat: 0,
    };
    const fit =
      fitModes[inst.props && inst.props.resizeMode] ?? fitModes[st.objectFit] ?? 0;
    // objectPosition: "left top" / "25% 75%" / {x, y} fractions.
    let posX = 0.5,
      posY = 0.5;
    const op = st.objectPosition;
    if (op && typeof op === "object") {
      if (typeof op.x === "number") posX = op.x;
      if (typeof op.y === "number") posY = op.y;
    } else if (typeof op === "string") {
      const toks = op.trim().toLowerCase().split(/\s+/);
      const coord = (tok) =>
        tok === "left" || tok === "top"
          ? 0
          : tok === "right" || tok === "bottom"
            ? 1
            : tok === "center"
              ? 0.5
              : tok.endsWith("%")
                ? parseFloat(tok) / 100
                : 0.5;
      if (toks[0]) posX = coord(toks[0]);
      if (toks[1]) posY = coord(toks[1]);
    }
    const tintColor = (inst.props && inst.props.tintColor) || st.tintColor || undefined;
    const imageBlurRadius = Math.max(
      0,
      Number((inst.props && inst.props.blurRadius) ?? st.blurRadius) || 0,
    );
    if (src === "camera:live") {
      // Live camera preview: the host paints the current frame from
      // camd's shared-memory framebuffer at present time and
      // re-presents on every new frame — the app renders this once,
      // no per-frame re-render or PNG round-trip. The asset is the
      // SHM name (v2/camera/camera-frame.h); the painter opens the
      // canonical name and ignores anything else.
      ops.push({
        type: "liveImage",
        x,
        y,
        w,
        h,
        asset: "/sevyn-camera-frame",
        nodeId,
        cover,
        fit,
        posX,
        posY,
        radius: maxRadiusOf(st),
        radii: radiiOf(st),
        tintColor,
        imageBlurRadius,
      });
    } else if (src === "video:remote") {
      // Live remote-video frame (calls): the host paints the current
      // frame from the /sevyn-remote-video shared-memory segment at
      // present time and re-presents on every new frame — the same
      // machinery as camera:live, magic SEVYNVID.
      ops.push({
        type: "liveVideoImage",
        x,
        y,
        w,
        h,
        asset: "/sevyn-remote-video",
        nodeId,
        cover,
        fit,
        posX,
        posY,
        radius: maxRadiusOf(st),
        radii: radiiOf(st),
        tintColor,
        imageBlurRadius,
      });
    } else if (typeof src === "string" && src.startsWith("video:live:")) {
      // Live video frame (videod): the id is the part after the
      // prefix; the host paints the current frame from the
      // /sevyn-video-<id> segment. The painter opens only
      // /sevyn-video-<id> with id 1..4 (plus /sevyn-remote-video),
      // so an id outside that range paints nothing.
      ops.push({
        type: "liveVideoImage",
        x,
        y,
        w,
        h,
        asset: "/sevyn-video-" + src.slice("video:live:".length),
        nodeId,
        cover,
        fit,
        posX,
        posY,
        radius: maxRadiusOf(st),
        radii: radiiOf(st),
        tintColor,
        imageBlurRadius,
      });
    } else if (src) {
      ops.push({
        type: "image",
        x,
        y,
        w,
        h,
        asset: String(src),
        nodeId,
        cover,
        fit,
        posX,
        posY,
        radius: maxRadiusOf(st),
        radii: radiiOf(st),
        tintColor,
        imageBlurRadius,
      });
    }
    if (borderOf(st).uniform)
      ops.push(
        Object.assign(
          {
            type: "rect",
            x,
            y,
            w,
            h,
            color: "#00000000",
            radius: maxRadiusOf(st),
            radii: radiiOf(st),
            nodeId: -1,
          },
          strokeFields(st),
        ),
      );
    else if (borderOf(st).any) emitBorderSideOps(st, x, y, w, h, ops);
  } else if (inst.type === "TextInput") {
    const font = fontOf(inst);
    const value = textInputValue(inst);
    const showingPlaceholder =
      !value && inst.props && typeof inst.props.placeholder === "string";
    // secureTextEntry (M9 wifi password): the stored value stays
    // real — only the drawn text is masked. The caret measures the
    // masked text, so its position stays correct either way.
    const multiline = !!(inst.props && inst.props.multiline);
    // The drawn text: placeholder when empty, else the value (masked
    // when secure). Multiline wraps it at the box width, reusing the
    // Text branch's wrap; single-line draws un-wrapped, as before.
    const drawn = showingPlaceholder ? inst.props.placeholder : textInputValueText(inst);
    // The input's own padding insets the text: glyphs live in the
    // content box, never flush against the well's border and never
    // past it. Multiline wraps at the content width; single-line
    // scrolls horizontally so the caret stays visible.
    const { padL, padR, padT, padB } = textInputPadding(inst);
    const contentX = x + padL;
    const contentW = Math.max(0, w - padL - padR);
    const scrollX = textInputScrollX(inst, contentW);
    const display = multiline ? wrapMultiline(drawn, font, contentW) : drawn;
    // Multiline vertical scroll (Notes scroll layer 2): the field
    // is its own scroll container. scrollY is the instance offset
    // scrollAt writes on wheel/trackpad; paint clamps it to the
    // content and reveals the caret when an edit/caret move asked
    // (requestCaretReveal — never on a wheel scroll, so reading
    // away from the caret sticks). An external value change keeps
    // the offset (clamped): a toolbar edit must not jump to the
    // top — an app that swaps documents keys the field by session
    // (Notes does) to start the new one at the top. Single-line
    // fields keep their horizontal scroll and top-aligned paint
    // exactly as before (padT/padB only inset the multiline
    // viewport).
    let ml = null;
    let scrollY = 0;
    if (multiline) {
      ml = multilineTextMetrics(inst, w, h);
      inst.contentWidth = w;
      inst.contentHeight = ml.contentH + padT + padB;
      scrollY = Math.max(0, Math.min(ml.maxOffset, inst.scrollY || 0));
      if (inst._mlRevealCaret) {
        inst._mlRevealCaret = false;
        const row = caretRowInLines(ml.lines, caretOffsetFor(inst));
        const top = row * ml.lineHeight;
        const bottom = top + ml.lineHeight;
        if (top < scrollY) scrollY = top;
        else if (bottom > scrollY + ml.viewportH) scrollY = bottom - ml.viewportH;
        scrollY = Math.max(0, Math.min(ml.maxOffset, scrollY));
      }
      inst.scrollY = scrollY;
    }
    const textTop = multiline ? y + padT - scrollY : y;
    emitShadowOps(st, x, y, w, h, ops);
    // Hit rect (background or transparent) so a click focuses the input.
    ops.push(
      Object.assign(
        {
          type: "rect",
          x,
          y,
          w,
          h,
          color: st.backgroundColor || "#00000000",
          radius: maxRadiusOf(st),
          radii: radiiOf(st),
          nodeId: selfHitId,
        },
        strokeFields(st),
      ),
    );
    if (borderOf(st).any && !borderOf(st).uniform) emitBorderSideOps(st, x, y, w, h, ops);
    // Clip the text, highlight, and caret to the content box: long
    // single-line text must scroll inside the well, never paint past
    // it (the old code drew un-wrapped from the node's left edge with
    // no clip, so it spilled over the well's right border).
    ops.push(
      multiline
        ? { type: "pushClip", x: contentX, y: y + padT, w: contentW, h: ml.viewportH }
        : { type: "pushClip", x: contentX, y, w: contentW, h },
    );
    // Selection highlight (gap unit 3): the selected range, drawn
    // under the text so the glyphs stay readable — the painter
    // blends the alpha. One rect per visual line the range covers;
    // a range that ends exactly at a line break draws nothing on
    // the next line. The caret below still marks the focus end.
    // The highlight draws for ANY input with a non-collapsed
    // selection, not only the focused one (gap unit 5): a find match
    // is a selection the app set through the controlled `selection`
    // prop while the find field holds focus, and it must stay visible
    // while the user types the query. An input the user tabs away
    // from keeps its selection visible the same way a desktop field
    // does. The caret, below, stays focus-only.
    {
      const { start, end } = selectionRangeFor(inst);
      if (start !== end) {
        const hlText = textInputValueText(inst);
        const hlLines = visualLines(hlText, font, multiline ? contentW : 0);
        const lineH = font.lineHeight;
        hlLines.forEach((line, row) => {
          const s = Math.max(start, line.start);
          const e = Math.min(end, line.end);
          if (e <= s) return;
          const x0 = measureFont(hlText.slice(line.start, s), font, 0).width;
          const x1 = measureFont(hlText.slice(line.start, e), font, 0).width;
          ops.push({
            type: "rect",
            x: contentX + x0 - scrollX,
            y: textTop + row * lineH + 1,
            w: Math.max(0, x1 - x0),
            h: Math.max(1, lineH - 2),
            color: "#3b82f680",
            nodeId: -1,
          });
        });
      }
    }
    if (display) {
      ops.push({
        type: "text",
        x: contentX - scrollX,
        y: textTop,
        w: contentW,
        h: multiline ? ml.contentH : h,
        text: display,
        fontSize: font.size,
        bold: font.bold,
        lineHeight: font.lineHeight,
        letterSpacing: font.tracking,
        mono: font.mono,
        color: showingPlaceholder
          ? (inst.props && inst.props.placeholderTextColor) || "#6b7280"
          : font.color,
        align: font.align,
        nodeId: -1,
      });
    }
    // Caret: measured from the VALUE (masked when secure), never the
    // placeholder — an empty input's caret sits at the left edge, not
    // after the placeholder text. Multiline: the caret's visual row
    // and column come from the same wrapping the display uses.
    function caretRect(offset, color) {
      const caretText = textInputValueText(inst);
      const lines = visualLines(caretText, font, multiline ? contentW : 0);
      const row = caretRowInLines(lines, offset);
      const line = lines[row];
      const colText = caretText.slice(line.start, Math.min(offset, line.end));
      const colW = colText ? measureFont(colText, font, 0).width : 0;
      const lineH = font.lineHeight;
      return {
        type: "rect",
        x: contentX + colW - scrollX + 1,
        y: textTop + row * lineH + 1,
        w: 2,
        h: Math.max(1, lineH - 2),
        color,
        nodeId: -1,
      };
    }
    if (focusedInstance === inst && !(inst.props && inst.props.caretHidden)) {
      ops.push(caretRect(caretOffsetFor(inst), font.color));
    }
    // Text-drag drop caret (gap unit 16): the insertion point of an
    // in-flight text drag hovers this input — violet, so it reads as
    // "drop here" beside the text caret. It paints whether or not
    // the input is focused: the hover target is usually unfocused
    // (the source input holds focus until the drop).
    if (textDropCaret && textDropCaret.inst === inst) {
      ops.push(caretRect(textDropCaret.offset, "#5B5BD6"));
    }
    ops.push({ type: "popClip" });
    // Scrollbar thumb when the multiline content overflows: the
    // affordance that there is more below (and where you are in
    // it), matching the Fabric mount's thumb.
    if (multiline && ml.maxOffset > 0) {
      const thumbH = Math.max(24, (ml.viewportH * ml.viewportH) / ml.contentH);
      const thumbY = y + padT + (ml.viewportH - thumbH) * (scrollY / ml.maxOffset);
      ops.push({
        type: "rect",
        x: x + w - 6,
        y: thumbY,
        w: 4,
        h: thumbH,
        radius: 2,
        color: "#8e8e9388",
        nodeId: -1,
      });
    }
  }

  // Focus ring: a thin outline around the focused pressable / input.
  if (focusedInstance === inst) {
    const c = "#f5c518";
    const t = 2;
    ops.push({
      type: "rect",
      x: x - t,
      y: y - t,
      w: w + 2 * t,
      h: t,
      color: c,
      nodeId: -1,
    });
    ops.push({
      type: "rect",
      x: x - t,
      y: y + h,
      w: w + 2 * t,
      h: t,
      color: c,
      nodeId: -1,
    });
    ops.push({ type: "rect", x: x - t, y, w: t, h, color: c, nodeId: -1 });
    ops.push({ type: "rect", x: x + w, y, w: t, h, color: c, nodeId: -1 });
  }

  if (inst.type !== "ScrollView") emitInsetShadowOps(st, x, y, w, h, ops);
  // overflow:"hidden" clips children to this view's rounded
  // bounds (the Fabric mount does the same) — a square photo
  // inside a rounded card must not bleed over the card's corners.
  if (st.overflow === "hidden" && inst.children.length > 0) {
    ops.push({
      type: "pushClip",
      x,
      y,
      w,
      h,
      radius: maxRadiusOf(st),
      radii: radiiOf(st),
    });
    emitChildren(inst, x, y, ops, { x, y, w, h }, fx, peGate.children);
    ops.push({ type: "popClip" });
    return;
  }

  emitChildren(inst, x, y, ops, clip, fx, peGate.children);
}

// Free a Yoga node and its whole subtree (host deletions only — moves
// go through insertBefore/appendChild, never through removeChild).
// Idempotent: yogaFreeNode no-ops on an unknown id, so this is also
// safe alongside detachDeletedInstance.
function freeSubtree(inst) {
  for (const c of inst.children) freeSubtree(c);
  inst.children = [];
  if (inst.yogaId != null) {
    Sevyn.yogaFreeNode(inst.yogaId);
    instancesByYogaId.delete(inst.yogaId);
  }
  if (inst._paperTag != null && paperInstancesByTag.get(inst._paperTag) === inst)
    paperInstancesByTag.delete(inst._paperTag);
}

function detachFromParent(inst) {
  if (inst.parent) {
    const sibs = inst.parent.children;
    const i = sibs.indexOf(inst);
    if (i >= 0) sibs.splice(i, 1);
    inst.parent = null;
    return;
  }
  // Top-level children live on the root container (parent == null).
  if (rootContainer) {
    const i = rootContainer.children.indexOf(inst);
    if (i >= 0) rootContainer.children.splice(i, 1);
  }
}

// -------------------------------------------------------------------
// LayoutAnimation (RN P3): configureNext snapshots every instance's
// absolute box; the next present diffs boxes, moved instances glide
// from their old position, created instances fade/scale in per the
// config's create property, over config.duration with the config's
// easing. Deleted instances are already unmounted and cannot paint
// (named limit). Frames re-present on a 16ms timer; the completion
// callback fires once at the end (rn-p3.js also races a guarantee).
let pendingLayoutAnimation = null;
let activeLayoutAnimation = null;
function snapshotBoxes() {
  const boxes = new Map();
  function walk(inst) {
    if (inst.hidden) return;
    boxes.set(inst, absoluteBox(inst));
    for (const c of inst.children) walk(c);
  }
  if (rootContainer) for (const c of rootContainer.children) walk(c);
  return boxes;
}
function layoutEasing(type, t) {
  if (type === "linear") return t;
  if (type === "easeIn") return t * t;
  if (type === "easeOut") return 1 - (1 - t) * (1 - t);
  if (type === "spring") {
    // Damped spring approximation, settles at 1.
    return 1 - Math.exp(-6 * t) * Math.cos(10 * t);
  }
  // easeInEaseOut / keyboard / default
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}
function animateNextLayout(config, onEnd) {
  if (!rootContainer) return false;
  const before = snapshotBoxes();
  const beforeParents = new Map();
  before.forEach((_box, inst) => beforeParents.set(inst, inst.parent));
  pendingLayoutAnimation = {
    config: config || {},
    onEnd: typeof onEnd === "function" ? onEnd : null,
    before,
    beforeParents,
    beforeOps: lastPresentOps,
    beforeRanges: lastPresentRanges,
  };
  return true;
}
function layoutAnimationFxFor(inst) {
  const anim = activeLayoutAnimation;
  if (!anim) return null;
  const entry = anim.entries.get(inst);
  if (!entry) return null;
  const t = Math.min(1, (Date.now() - anim.startAt) / anim.duration);
  const eased = layoutEasing(anim.type, t);
  const scaleFor = (axis) =>
    entry.scale === axis || entry.scale === "scaleXY"
      ? entry.fromScale
        ? 1 - eased
        : eased
      : 1;
  return {
    dx: entry.dx * (1 - eased),
    dy: entry.dy * (1 - eased),
    opacity: entry.fade ? eased : 1,
    scaleX: scaleFor("scaleX"),
    scaleY: scaleFor("scaleY"),
  };
}
function startLayoutAnimationIfPending() {
  if (!pendingLayoutAnimation || activeLayoutAnimation) return;
  const pending = pendingLayoutAnimation;
  pendingLayoutAnimation = null;
  const duration =
    typeof pending.config.duration === "number" ? pending.config.duration : 300;
  const after = snapshotBoxes();
  const entries = new Map();
  const createProperty = pending.config.create && pending.config.create.property;
  const updateProperty = pending.config.update && pending.config.update.property;
  after.forEach((box, inst) => {
    const before = pending.before.get(inst);
    if (!before) {
      if (createProperty)
        entries.set(inst, {
          dx: 0,
          dy: 0,
          fade: createProperty === "opacity",
          scale:
            createProperty === "scaleX" ||
            createProperty === "scaleY" ||
            createProperty === "scaleXY"
              ? createProperty
              : null,
        });
      return;
    }
    const dx = before.x - box.x;
    const dy = before.y - box.y;
    if (dx !== 0 || dy !== 0)
      entries.set(inst, {
        dx,
        dy,
        fade: updateProperty === "opacity",
        scale:
          updateProperty === "scaleX" ||
          updateProperty === "scaleY" ||
          updateProperty === "scaleXY"
            ? updateProperty
            : null,
      });
  });
  // Deleted views: ghost-paint their last presented ops (cloned,
  // non-hit-testable) fading/scaling out per the delete config.
  const deleteProperty = pending.config.delete && pending.config.delete.property;
  const ghosts = [];
  if (deleteProperty && pending.beforeOps && pending.beforeRanges) {
    pending.before.forEach((_box, inst) => {
      if (after.has(inst)) return;
      const parent = pending.beforeParents.get(inst);
      if (parent && !after.has(parent) && pending.before.has(parent)) return; // nested under another deleted view: its ghost covers it
      const range = pending.beforeRanges.get(inst);
      if (!range || range[1] <= range[0]) return;
      ghosts.push({
        ops: pending.beforeOps.slice(range[0], range[1]),
        property: deleteProperty,
      });
    });
  }
  if ((entries.size === 0 && ghosts.length === 0) || duration <= 0) {
    if (pending.onEnd) pending.onEnd();
    return;
  }
  const updateType =
    (pending.config.update && pending.config.update.type) || "easeInEaseOut";
  activeLayoutAnimation = {
    entries,
    ghosts,
    duration,
    type: updateType,
    startAt: Date.now(),
    onEnd: pending.onEnd,
  };
  const tick = () => {
    if (!activeLayoutAnimation) return;
    if (Date.now() - activeLayoutAnimation.startAt >= duration) {
      const onEnd = activeLayoutAnimation.onEnd;
      activeLayoutAnimation = null;
      presentRoot();
      if (onEnd) onEnd();
      return;
    }
    presentRoot();
    const timer = setTimeout(tick, 16);
    if (timer && typeof timer.unref === "function") timer.unref();
  };
  const timer = setTimeout(tick, 16);
  if (timer && typeof timer.unref === "function") timer.unref();
}

// Rebuild the Yoga child lists from the instance tree, lay out, present.
let rootContainer = null;
let currentRoot = null;
let currentElement = null;
// Scroll smoothness (2026-12-30): presentRoot used to re-sync
// the whole Yoga tree and recalculate layout on EVERY present,
// including pure scroll frames where nothing laid out changed.
// Layout now recalculates only when a mutation/style/resize
// marked it dirty; scroll presents reuse the last layout.
let layoutDirty = true;
let rootWidth = 1024;
let rootHeight = 768;
let backgroundColor = "#0b0b0f";
// Last non-empty ops list, kept so a commit that empties the tree
// re-presents the last good frame instead of blanking the window
// (see presentRoot). Reset on mount/unmount so a fresh tree never
// inherits a previous app's frame.
let lastNonEmptyOps = null;

function syncYogaChildren(inst) {
  // Text is a MEASURED LEAF in Yoga: its measure function reads the
  // concatenated descendant text (installTextMeasure). Yoga forbids
  // children on measured nodes ("Cannot add child: Nodes with measure
  // functions cannot have children"), so a Text's instance children
  // (nested Text / #text leaves) are draw data only — never Yoga
  // children. The parent Text draws the concatenated text itself in
  // emitInstance; the #text leaves draw nothing. Same for #text
  // leaves themselves (they never have children).
  if (inst.type === "Text" || inst.type === "#text") return;
  Sevyn.yogaSetChildren(
    inst.yogaId,
    inst.children.map((c) => c.yogaId),
  );
  for (const c of inst.children) syncYogaChildren(c);
}

// onLayout + TextInput onContentSizeChange dispatch (Wave A):
// after a layout present, every instance whose parent-relative
// box changed fires onLayout {nativeEvent:{layout:{x,y,width,
// height},target}} (RN shape); multiline inputs whose content
// size changed fire onContentSizeChange. Handlers may setState —
// the flush below commits and re-presents, and only changed
// boxes fire again, so it converges like RN. Nested Text
// descendants have no Yoga box of their own and never fire.
let layoutDispatchDepth = 0;
function dispatchLayoutEvents() {
  if (!rootContainer || layoutDispatchDepth > 20) return;
  const events = [];
  function walk(inst) {
    if (inst.hidden) return;
    const props = inst.props || {};
    if (typeof props.onLayout === "function") {
      const l = Sevyn.yogaGetLayout(inst.yogaId);
      const box = { x: l.x, y: l.y, width: l.width, height: l.height };
      const prev = inst._lastLayout;
      if (
        !prev ||
        prev.x !== box.x ||
        prev.y !== box.y ||
        prev.width !== box.width ||
        prev.height !== box.height
      ) {
        inst._lastLayout = box;
        events.push(() =>
          props.onLayout({ nativeEvent: { layout: box, target: inst.yogaId } }),
        );
      }
    }
    if (
      inst.type === "TextInput" &&
      props.multiline &&
      typeof props.onContentSizeChange === "function"
    ) {
      const l = Sevyn.yogaGetLayout(inst.yogaId);
      const ml = multilineTextMetrics(inst, l.width, l.height);
      const size = { width: ml.contentW, height: ml.contentH };
      const prev = inst._lastContentSize;
      if (!prev || prev.width !== size.width || prev.height !== size.height) {
        inst._lastContentSize = size;
        events.push(() =>
          props.onContentSizeChange({
            nativeEvent: { contentSize: size, target: inst.yogaId },
          }),
        );
      }
    }
    if (inst.type === "Text" || inst.type === "#text") return;
    for (const c of inst.children) walk(c);
  }
  for (const c of rootContainer.children) walk(c);
  if (!events.length) return;
  layoutDispatchDepth++;
  try {
    for (const fire of events) {
      try {
        fire();
      } catch (e) {
        Sevyn.log("onLayout handler failed: " + (e && e.message ? e.message : String(e)));
      }
    }
    SevynReconciler.flushSyncWork();
  } finally {
    layoutDispatchDepth--;
  }
}

function presentRoot() {
  if (!rootContainer) return;
  // autoFocus: with nothing focused, the first autoFocus input takes
  // focus (the Terminal prompt). Once the user focuses anything else,
  // this never steals it back; Escape blurs, and the next present
  // re-focuses the input — that is the Terminal's home state.
  if (!focusedInstance) {
    const auto = firstAutoFocusInput();
    if (auto) focusInstance(auto);
  }
  const didLayout = layoutDirty;
  if (layoutDirty) {
    layoutDirty = false;
    syncYogaChildren(rootContainer);
    const rtl = getStatusSnapshot && getStatusSnapshot()["i18n.rtl"] === "1";
    Sevyn.yogaCalculateLayout(
      rootContainer.yogaId,
      rootWidth,
      rootHeight,
      rtl ? "rtl" : "ltr",
    );
  }
  startLayoutAnimationIfPending();
  const ops = [];
  presentRanges = new Map();
  for (const c of rootContainer.children) emitInstance(c, 0, 0, ops, false);
  lastPresentRanges = presentRanges;
  presentRanges = null;
  lastPresentOps = ops;
  if (activeLayoutAnimation && activeLayoutAnimation.ghosts) {
    const t = Math.min(
      1,
      (Date.now() - activeLayoutAnimation.startAt) / activeLayoutAnimation.duration,
    );
    const eased = layoutEasing(activeLayoutAnimation.type, t);
    for (const ghost of activeLayoutAnimation.ghosts) {
      for (const op of ghost.ops) {
        const clone = Object.assign({}, op, { nodeId: -1 });
        if (ghost.property === "opacity")
          clone.opacity = (op.opacity == null ? 1 : op.opacity) * (1 - eased);
        if (ghost.property === "scaleX" || ghost.property === "scaleXY")
          clone.scaleX = (op.scaleX == null ? 1 : op.scaleX) * (1 - eased);
        if (ghost.property === "scaleY" || ghost.property === "scaleXY")
          clone.scaleY = (op.scaleY == null ? 1 : op.scaleY) * (1 - eased);
        ops.push(clone);
      }
    }
  }
  // An empty ops list means the tree is gone — a render error with
  // no boundary unmounts the root (Music, 2026-12-04: the window
  // went blank on play). No app root legitimately renders nothing,
  // so re-present the last good frame instead of blanking the
  // window; the error itself is still logged by onUncaughtError.
  // (Unmount clears lastNonEmptyOps first, so closing an app still
  // presents empty, as before.)
  if (ops.length === 0) {
    Sevyn.present(lastNonEmptyOps !== null ? lastNonEmptyOps : ops, backgroundColor);
    return;
  }
  lastNonEmptyOps = ops;
  Sevyn.present(ops, backgroundColor);
  if (didLayout) dispatchLayoutEvents();
}

// ------------------------------------------------------------------- focus
let focusedInstance = null;
let accessibilityFocusedInstance = null;

// TextInput caret + selection state (gap unit 3, audit #9/#24). The
// caret offset (character index into the value) lives on the instance;
// it is (re)set to the end of the value on focus and clamped lazily to
// [0, value.length], so an external value change (e.g. Terminal
// clearing the input on submit) can never leave it out of range. A
// left-button press places the caret at the char under the pointer
// (click-to-place) and a drag from there selects; arrows move the
// caret, Shift+arrows extend a selection from an anchor.
function textInputValueText(inst) {
  const props = inst.props || {};
  const value = textInputValue(inst);
  return props.secureTextEntry ? "•".repeat(value.length) : value;
}

// Controlled `value` wins; without it the input is uncontrolled
// and defaultValue seeds the internal value edits mutate (Wave A).
function textInputValue(inst) {
  if (inst.props && typeof inst.props.value === "string") return inst.props.value;
  return typeof inst._uncontrolledValue === "string" ? inst._uncontrolledValue : "";
}
function isControlledInput(inst) {
  return !!(inst.props && typeof inst.props.value === "string");
}

function caretOffsetFor(inst) {
  const value = selectionTextValue(inst);
  const n = typeof inst.caretOffset === "number" ? inst.caretOffset : value.length;
  return Math.max(0, Math.min(value.length, n));
}

function setCaretOffset(inst, n) {
  // A plain caret move collapses the selection to the caret.
  setSelectionState(inst, n, null);
}

// Read-only selection (fix 4d): the text a selection reads from —
// a TextInput's value, or a selectable Text's concatenated
// content. The selection model below (range, anchor,
// onSelectionChange) is shared by both: a Text is a read-only
// selection source, never edited.
function selectionTextValue(inst) {
  if (inst.type === "Text") return textContent(inst);
  return textInputValue(inst);
}

// The active read-only selection (fix 4d): the selectable Text
// whose selection owns the Ctrl+C / Ctrl+A chords, or null. One at
// a time — a TextInput selection change retires it (see
// setSelectionState), so the most recent selection gesture wins.
let activeSelectableText = null;

// Retire the read-only selection: collapse its range to the caret
// and forget it. Direct field writes, not setSelectionState —
// that would re-enter the bookkeeping below.
function clearSelectableSelection() {
  const inst = activeSelectableText;
  activeSelectableText = null;
  if (!inst) return;
  const caret = caretOffsetFor(inst);
  inst.caretOffset = caret;
  inst.selectionAnchor = null;
  inst.selectionStart = caret;
  inst.selectionEnd = caret;
}

// Selection range for copy/cut/paste/delete (gap units 2 + 3):
// [start, end) into the value, clamped, start <= end. The range lives
// on the instance as [min(anchor, caret), max(anchor, caret)] and is
// collapsed at the caret when there is no anchor.
function selectionRangeFor(inst) {
  const value = selectionTextValue(inst);
  const caret = caretOffsetFor(inst);
  const start = typeof inst.selectionStart === "number" ? inst.selectionStart : caret;
  const end = typeof inst.selectionEnd === "number" ? inst.selectionEnd : caret;
  const lo = Math.max(0, Math.min(value.length, start));
  const hi = Math.max(0, Math.min(value.length, end));
  return { start: Math.min(lo, hi), end: Math.max(lo, hi) };
}

// The single mutation point for caret + selection. anchor === null
// collapses the selection to the caret; otherwise the selection is
// [min(anchor, caret), max(anchor, caret)]. Fires onSelectionChange
// (the RN shape) when the normalized range actually changes — a
// collapsed range moving with the caret counts, so a plain arrow key
// reports it too.
function setSelectionState(inst, caret, anchor) {
  const value = selectionTextValue(inst);
  const prev = selectionRangeFor(inst);
  const c = Math.max(0, Math.min(value.length, caret));
  const a = anchor == null ? null : Math.max(0, Math.min(value.length, anchor));
  inst.caretOffset = c;
  inst.selectionAnchor = a;
  inst.selectionStart = a == null ? c : Math.min(a, c);
  inst.selectionEnd = a == null ? c : Math.max(a, c);
  // Read-only selection bookkeeping (fix 4d): a selection change
  // on a TextInput retires any read-only selection — the most
  // recent selection gesture wins the Ctrl+C chord — while a change
  // on a selectable Text makes it the active read-only selection.
  // clearSelectableSelection writes the old instance's fields
  // directly, so this never re-enters.
  if (inst.type === "TextInput") {
    if (activeSelectableText) clearSelectableSelection();
  } else if (inst.type === "Text" && inst.props && inst.props.selectable) {
    activeSelectableText = inst;
  }
  notifySelectionChange(inst, prev);
}

function notifySelectionChange(inst, prev, next) {
  const range = next || selectionRangeFor(inst);
  if (prev && prev.start === range.start && prev.end === range.end) return;
  const props = inst.props || {};
  if (typeof props.onSelectionChange !== "function") return;
  try {
    props.onSelectionChange({
      nativeEvent: { selection: { start: range.start, end: range.end } },
    });
  } catch (e) {
    Sevyn.log("onSelectionChange failed: " + (e && e.message ? e.message : String(e)));
  }
}

// Controlled `selection` prop (gap unit 5, audit #6): the app selects
// a range by passing {start, end} — find-in-app selects each match
// this way. commitUpdate applies a pair it has not applied before
// (caret at the end of the range, through the unit-3 selection
// model); a pair already applied is left alone, so a later render
// never drags the caret back to a stale match after the user moves it
// by other means. The contract is on the app: when the user moves the
// caret (arrows, click, typing) the app must clear the prop —
// onSelectionChange tells it the selection diverged — or the next
// render with the same stale pair would re-apply it. An absent prop
// clears the remembered pair and leaves the instance selection alone
// (the app cannot clear a selection by removing the prop; it passes a
// collapsed {start, end} pair for that).
function selectionPropOf(props) {
  const s = props && props.selection;
  if (!s || typeof s.start !== "number" || typeof s.end !== "number") return null;
  return { start: s.start, end: s.end };
}

function applySelectionProp(inst) {
  const sel = selectionPropOf(inst.props);
  if (!sel) {
    inst.lastAppliedSelection = null;
    return;
  }
  const key = sel.start + ":" + sel.end;
  if (inst.lastAppliedSelection === key) return;
  inst.lastAppliedSelection = key;
  setSelectionState(inst, sel.end, sel.start);
  // A find jump must land visible: reveal the match in a
  // multiline field even though the find field holds focus.
  requestCaretReveal(inst);
}

// Move the caret, keeping (or starting) a selection: the anchor is
// the caret position where the selection started (Shift+arrows,
// Shift+Home/End, drag-select). When anchor and caret meet the range
// collapses but the anchor stays — it equals the caret then, so the
// next Shift+arrow re-opens the selection from the same place either
// way.
function extendCaretTo(inst, n) {
  const anchor =
    typeof inst.selectionAnchor === "number"
      ? inst.selectionAnchor
      : caretOffsetFor(inst);
  setSelectionState(inst, n, anchor);
}

// Undo/redo (gap unit 4, audit #4/#5): a per-input stack of
// pre-edit snapshots { value, caret, anchor }. Every edit through
// change() pushes the state before the edit and clears the redo
// stack; undo moves the current state onto the redo stack and
// applies the last snapshot, redo does the reverse. One entry per
// edit — each keystroke is its own step, no coalescing. Capped at
// UNDO_DEPTH entries; past the cap the oldest entry is dropped.
// Only edits made through the input itself are recorded (an
// external value change, e.g. Terminal clearing on submit, is not
// an undoable edit). Caret moves never touch the stacks.
const UNDO_DEPTH = 100;

function undoSnapshotFor(inst) {
  return {
    value: textInputValue(inst),
    caret: caretOffsetFor(inst),
    anchor: typeof inst.selectionAnchor === "number" ? inst.selectionAnchor : null,
  };
}

function pushUndo(inst) {
  if (!Array.isArray(inst.undoStack)) inst.undoStack = [];
  inst.undoStack.push(undoSnapshotFor(inst));
  if (inst.undoStack.length > UNDO_DEPTH) inst.undoStack.shift();
  inst.redoStack = [];
}

// Apply a snapshot without recording: like change() below, it
// notifies onChangeText and then sets caret/selection against the
// NEW value's length — props.value is still the old value until the
// state update flushes, so selectionRangeFor would clamp wrong.
function applyUndoSnapshot(inst, snap) {
  const prev = selectionRangeFor(inst);
  const props = inst.props || {};
  notifyTextChange(inst, snap.value);
  const caret = Math.max(0, Math.min(snap.value.length, snap.caret));
  const anchor =
    snap.anchor == null ? null : Math.max(0, Math.min(snap.value.length, snap.anchor));
  inst.caretOffset = caret;
  inst.selectionAnchor = anchor;
  inst.selectionStart = anchor == null ? caret : Math.min(anchor, caret);
  inst.selectionEnd = anchor == null ? caret : Math.max(anchor, caret);
  requestCaretReveal(inst);
  notifySelectionChange(inst, prev, {
    start: inst.selectionStart,
    end: inst.selectionEnd,
  });
}

function undoEdit(inst) {
  if (!isEditableInput(inst)) return;
  if (!Array.isArray(inst.undoStack) || inst.undoStack.length === 0) return;
  if (!Array.isArray(inst.redoStack)) inst.redoStack = [];
  inst.redoStack.push(undoSnapshotFor(inst));
  applyUndoSnapshot(inst, inst.undoStack.pop());
}

function redoEdit(inst) {
  if (!isEditableInput(inst)) return;
  if (!Array.isArray(inst.redoStack) || inst.redoStack.length === 0) return;
  if (!Array.isArray(inst.undoStack)) inst.undoStack = [];
  inst.undoStack.push(undoSnapshotFor(inst));
  if (inst.undoStack.length > UNDO_DEPTH) inst.undoStack.shift();
  applyUndoSnapshot(inst, inst.redoStack.pop());
}

// Word jumps (Ctrl+Left/Right): a word is a run of word characters
// ([A-Za-z0-9_]) or a run of punctuation — spaces are skipped first,
// so the caret never gets stuck on a punctuation boundary. Ctrl+Left
// from mid-word lands at that word's start; from a word start it
// lands at the previous word's start. Ctrl+Right is the mirror.
function isWordChar(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_"
  );
}

function isSpaceChar(ch) {
  return ch === " " || ch === "\t" || ch === "\n";
}

function wordStartBefore(value, pos) {
  let i = pos;
  while (i > 0 && isSpaceChar(value[i - 1])) i--;
  if (i <= 0) return i;
  const word = isWordChar(value[i - 1]);
  while (i > 0 && !isSpaceChar(value[i - 1]) && isWordChar(value[i - 1]) === word) i--;
  return i;
}

function wordEndAfter(value, pos) {
  const n = value.length;
  let i = pos;
  while (i < n && isSpaceChar(value[i])) i++;
  if (i >= n) return i;
  const word = isWordChar(value[i]);
  while (i < n && !isSpaceChar(value[i]) && isWordChar(value[i]) === word) i++;
  return i;
}

// Absolute box of an instance in root coordinates, matching the
// positions emitInstance draws at: Yoga layouts summed up the parent
// chain, minus each ancestor ScrollView's scroll offset (the Yoga
// layout alone is pre-scroll). measureBox cannot do this — it has no
// scroll correction. Shared by the TextInput caret math and by the
// WebView's embed rect (a WebView inside a ScrollView reports its
// visible position, not its pre-scroll box).
function absoluteBox(inst) {
  const l = Sevyn.yogaGetLayout(inst.yogaId);
  let pageX = 0;
  let pageY = 0;
  let n = inst;
  while (n) {
    const a = Sevyn.yogaGetLayout(n.yogaId);
    pageX += a.x;
    pageY += a.y;
    if (n.type === "ScrollView") {
      pageX -= n.scrollX || 0;
      pageY -= n.scrollY || 0;
    }
    n = n.parent;
  }
  return { x: pageX, y: pageY, width: l.width, height: l.height };
}

// A TextInput draws its own text, so its OWN padding insets the
// glyphs — unlike a Text child, whose position Yoga already insets by
// the parent's padding. Shared by the paint path (emitInstance) and
// the pointer path (offsetAtPoint) so a click lands on the glyph
// under it.
function textInputPadding(inst) {
  const st = styleOf(inst);
  const padL = st.paddingLeft || st.paddingHorizontal || st.padding || 0;
  const padR = st.paddingRight || st.paddingHorizontal || st.padding || 0;
  const padT = st.paddingTop || st.paddingVertical || st.padding || 0;
  const padB = st.paddingBottom || st.paddingVertical || st.padding || 0;
  return { padL, padR, padT, padB };
}

function isMultilineInput(inst) {
  return !!(inst && inst.type === "TextInput" && inst.props && inst.props.multiline);
}

// Multiline scroll metrics for a frame of w x h (Notes scroll
// layer 2): the wrapped visual lines at the content width, the
// viewport height inside the vertical padding, the full content
// height, and the max scroll offset. Paint, scrollAt, drag
// autoscroll, and caret reveal all read these, so they can never
// disagree about how far the field can scroll. The placeholder
// measures as its one line when the value is empty.
function multilineTextMetrics(inst, w, h) {
  const font = fontOf(inst);
  const { padL, padR, padT, padB } = textInputPadding(inst);
  const contentW = Math.max(0, w - padL - padR);
  const viewportH = Math.max(0, h - padT - padB);
  const value = textInputValue(inst);
  const shown =
    !value && inst.props && typeof inst.props.placeholder === "string"
      ? inst.props.placeholder
      : textInputValueText(inst);
  const lines = visualLines(shown, font, contentW);
  const lineHeight = font.lineHeight;
  const contentH = lines.length * lineHeight;
  return {
    font,
    padL,
    padR,
    padT,
    padB,
    contentW,
    viewportH,
    lines,
    lineHeight,
    contentH,
    maxOffset: Math.max(0, contentH - viewportH),
  };
}

// The visual row the caret paints on: the last line starting at or
// before the offset (a caret in the wrap space between two lines
// belongs to the line before it; a caret at a line start is on
// that line).
function caretRowInLines(lines, offset) {
  let row = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].start <= offset) row = i;
    else break;
  }
  return row;
}

// Ask the next paint to reveal the caret (typing, Enter, arrows,
// undo, a controlled selection jump). Wheel scrolling never sets
// this, so reading away from the caret sticks — the paint only
// follows the caret when an edit or a caret move asked it to.
function requestCaretReveal(inst) {
  if (isMultilineInput(inst)) inst._mlRevealCaret = true;
}

// Horizontal scroll (px) for a single-line input: 0 while the caret
// fits inside the content width, then just enough that the caret
// stays visible at the right edge. Stateless — derived from the caret
// each present, so typing, arrows, Home/End, and deletes all
// re-scroll correctly. Unfocused inputs show their start (scroll 0);
// multiline inputs wrap instead of scrolling.
function textInputScrollX(inst, contentW) {
  if (!inst || focusedInstance !== inst) return 0;
  if (inst.props && inst.props.multiline) return 0;
  const font = fontOf(inst);
  const caretText = textInputValueText(inst);
  const offset = caretOffsetFor(inst);
  const lines = visualLines(caretText, font, 0);
  let line = lines.find((l) => offset >= l.start && offset <= l.end);
  if (!line) line = lines[lines.length - 1];
  const colText = caretText.slice(line.start, offset);
  const colW = colText ? measureFont(colText, font, 0).width : 0;
  // +3 keeps the 2px caret (drawn at +1) inside the content box.
  return Math.max(0, colW + 3 - contentW);
}

// Character offset under a pointer point, for click-to-place and
// drag-select. The row comes from the wrapped visual lines (the same
// wrapping the display uses); within the row the caret goes to the
// nearest char boundary. Points outside the box clamp to the nearest
// edge, so dragging past an end extends the selection to it.
// Left-aligned text is assumed, matching the caret math in
// emitInstance.
function offsetAtPoint(inst, px, py) {
  const box = absoluteBox(inst);
  const font = fontOf(inst);
  // A Text always wraps at its box width (it has no single-line
  // mode, no padding inset, no horizontal scroll); a TextInput
  // wraps only when multiline and insets by its own padding.
  const isText = inst.type === "Text";
  const multiline = isText || !!(inst.props && inst.props.multiline);
  const text = isText ? textContent(inst) : textInputValueText(inst);
  const { padL, padR, padT } = isText
    ? { padL: 0, padR: 0, padT: 0 }
    : textInputPadding(inst);
  const contentW = Math.max(0, box.width - padL - padR);
  const lines = visualLines(text, font, multiline ? contentW : 0);
  const lineH = font.lineHeight;
  // A multiline field paints inside its vertical padding, shifted
  // by its scroll offset — the click row must use the same origin
  // or a click after scrolling lands lines away from the glyph
  // under the pointer. Single-line/Text keep the frame origin.
  const originY =
    !isText && inst.props && inst.props.multiline
      ? box.y + padT - (inst.scrollY || 0)
      : box.y;
  let row = Math.floor((py - originY) / lineH);
  row = Math.max(0, Math.min(lines.length - 1, row));
  const line = lines[row];
  // The glyphs start at the content box's left edge, shifted by the
  // single-line scroll — the same origin the paint path uses. A Text
  // never scrolls.
  const scrollX = isText ? 0 : textInputScrollX(inst, contentW);
  const localX = px - box.x - padL + scrollX;
  let best = line.start;
  let bestDist = Infinity;
  for (let i = line.start; i <= line.end; i++) {
    const w =
      i === line.start ? 0 : measureFont(text.slice(line.start, i), font, 0).width;
    const d = Math.abs(localX - w);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

// Text copy/cut read: the selection, or the whole field value when
// the selection is collapsed — with a selection model the range is
// what gets copied; with no selection, copying the whole field is
// the deliberate fallback (an API key field is copied whole, not
// left empty, when nothing is selected). The same fallback covers a
// selectable Text: a right-click Copy with a collapsed caret copies
// the whole line (fix 4d).
function selectionTextFor(inst) {
  const value = selectionTextValue(inst);
  const { start, end } = selectionRangeFor(inst);
  if (start === end) return value;
  return value.slice(start, end);
}

// Host clipboard (gap unit 2): Sevyn.clipboardRead/Write are the
// host functions (the Wayland selection in the real host, an
// in-memory string in the mock/headless host). Guarded: an older
// host without them pastes nothing instead of throwing.
function clipboardRead() {
  if (typeof Sevyn.clipboardRead === "function") {
    const text = Sevyn.clipboardRead();
    return typeof text === "string" ? text : "";
  }
  return "";
}

function clipboardWrite(text) {
  if (typeof Sevyn.clipboardWrite === "function") Sevyn.clipboardWrite(text);
}

// Text input (gap unit 18): tell the compositor whether this
// window has a focused text field, so Ctrl+arrows word-jump
// instead of snapping the window (Genesis `text-input-active`).
// Guarded: an older host without it keeps the old behaviour
// instead of throwing. The host dedups, so a redundant call is a
// no-op on the bridge.
function notifyTextInputActive() {
  if (typeof Sevyn.textInputActive === "function")
    Sevyn.textInputActive(
      focusedInstance != null && focusedInstance.type === "TextInput",
    );
}

// RN P3 focus + accessibility. Focusable: Pressable / TextInput
// (as before), plus any node that opts in with tabIndex >= 0,
// accessible + an interactive role, or onKeyDown. A plain View
// with onPress stays a pointer affordance, not a Tab stop (gap
// unit 13/14 — the shell's first Tab must land on the first dock
// tile). Disabled / hidden / accessibilityElementsHidden nodes
// are skipped. Order: positive tabIndex first (ascending), then
// tree order. onFocus/onBlur fire on transitions; a focus-change
// handler (AccessibilityInfo announce) observes every move.
let focusChangeHandler = null;
function setFocusChangeHandler(fn) {
  focusChangeHandler = typeof fn === "function" ? fn : null;
}
function isDisabled(inst) {
  const props = inst.props || {};
  return !!(
    props.disabled ||
    (props.accessibilityState && props.accessibilityState.disabled)
  );
}
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "search",
  "adjustable",
]);
function isFocusable(inst) {
  if (!inst || inst.hidden || isDisabled(inst)) return false;
  const props = inst.props || {};
  if (props.accessibilityElementsHidden) return false;
  if (
    props.importantForAccessibility === "no" ||
    props.importantForAccessibility === "no-hide-descendants"
  )
    return false;
  if (typeof props.tabIndex === "number") return props.tabIndex >= 0;
  if (inst.type === "Pressable" || inst.type === "TextInput") return true;
  if (props.accessible && INTERACTIVE_ROLES.has(props.accessibilityRole)) return true;
  if (typeof props.onKeyDown === "function") return true;
  return false;
}
function focusInstance(inst) {
  const previous = focusedInstance;
  focusedInstance = inst;
  notifyTextInputActive();
  if (inst && inst.type === "TextInput") {
    // Focus puts the caret at the end of the value with no selection;
    // a pointer press on the input re-places it (click-to-place) right
    // after this, and a keyboard focus keeps the end position.
    setSelectionState(inst, textInputValue(inst).length, null);
  }
  if (previous !== inst) {
    if (previous && previous.props && typeof previous.props.onBlur === "function") {
      try {
        previous.props.onBlur({ nativeEvent: { target: previous.yogaId } });
      } catch {}
    }
    // onEndEditing (Wave A): editing ended — blur for any reason
    // (tap away, Tab, blurOnSubmit, ref.blur()).
    if (
      previous &&
      previous.type === "TextInput" &&
      previous.props &&
      typeof previous.props.onEndEditing === "function"
    ) {
      try {
        previous.props.onEndEditing({
          nativeEvent: { text: textInputValue(previous), target: previous.yogaId },
        });
      } catch {}
    }
    if (inst && inst.props && typeof inst.props.onFocus === "function") {
      try {
        inst.props.onFocus({ nativeEvent: { target: inst.yogaId } });
      } catch {}
    }
    if (focusChangeHandler) {
      try {
        focusChangeHandler(inst, previous);
      } catch {}
    }
  }
}
function blurFocused() {
  if (focusedInstance) focusInstance(null);
}

function focusables() {
  const out = [];
  function walk(inst, hiddenByAncestor) {
    if (inst.hidden) return;
    const props = inst.props || {};
    const hidden =
      hiddenByAncestor ||
      props.accessibilityElementsHidden ||
      props.importantForAccessibility === "no-hide-descendants";
    if (!hidden && isFocusable(inst)) out.push(inst);
    for (const c of inst.children) walk(c, hidden);
  }
  if (rootContainer) for (const c of rootContainer.children) walk(c, false);
  const tabIndexOf = (inst) =>
    inst.props && typeof inst.props.tabIndex === "number" && inst.props.tabIndex > 0
      ? inst.props.tabIndex
      : 0;
  return out
    .map((inst, index) => ({ inst, index }))
    .sort((a, b) => {
      const ta = tabIndexOf(a.inst);
      const tb = tabIndexOf(b.inst);
      if (ta !== tb) return ta === 0 ? 1 : tb === 0 ? -1 : ta - tb;
      return a.index - b.index;
    })
    .map((entry) => entry.inst);
}

// Accessibility tree (RN P3): role / label / hint / value / state /
// bounds / focusable per node, for AccessibilityInfo and the
// future shell screen reader. An accessible node groups its
// descendants (label falls back to descendant text); hidden
// subtrees are omitted.
function descendantText(inst) {
  let out = "";
  function walk(node) {
    if (node.type === "#text") out += node.text || "";
    for (const c of node.children) walk(c);
  }
  walk(inst);
  return out.trim();
}
function accessibilityRoleOf(inst) {
  const props = inst.props || {};
  if (props.accessibilityRole) return props.accessibilityRole;
  if (inst.type === "Pressable") return "button";
  if (inst.type === "TextInput") return props.secureTextEntry ? "text" : "search";
  if (inst.type === "Image") return "image";
  if (inst.type === "Text") return "text";
  if (inst.type === "ScrollView") return "scrollbar";
  return "none";
}
function accessibilityLabelOf(inst) {
  const props = inst.props || {};
  if (typeof props.accessibilityLabel === "string" && props.accessibilityLabel)
    return props.accessibilityLabel;
  if (inst.type === "Text") return descendantText(inst);
  if (inst.type === "TextInput") return props.placeholder || textInputValue(inst) || "";
  if (typeof props.title === "string") return props.title;
  if (props.accessible) return descendantText(inst);
  return "";
}
function getAccessibilityTree() {
  function build(inst, hiddenByAncestor) {
    if (inst.hidden || inst.type === "#text") return null;
    const props = inst.props || {};
    const hidden =
      hiddenByAncestor ||
      props.accessibilityElementsHidden ||
      props.importantForAccessibility === "no-hide-descendants";
    if (hidden) return null;
    const grouped = !!props.accessible;
    const children = [];
    if (!grouped) {
      for (const c of inst.children) {
        const node = build(c, hidden);
        if (node) children.push(node);
      }
    }
    const label = accessibilityLabelOf(inst);
    const role = accessibilityRoleOf(inst);
    const focusable = isFocusable(inst);
    // Prune pure layout nodes with no semantics and no children.
    if (!label && role === "none" && !focusable && children.length === 0) return null;
    if (!label && role === "none" && !focusable && !grouped) {
      return children.length === 1 ? children[0] : { children };
    }
    const state = props.accessibilityState || {};
    return {
      tag: inst.yogaId,
      type: inst.type,
      role,
      label,
      hint: props.accessibilityHint || "",
      value: props.accessibilityValue || null,
      state: {
        disabled: isDisabled(inst),
        selected: !!state.selected,
        checked: state.checked === undefined ? undefined : !!state.checked,
        expanded: state.expanded === undefined ? undefined : !!state.expanded,
        busy: !!state.busy,
      },
      bounds: absoluteBox(inst),
      focusable,
      focused: focusedInstance === inst || accessibilityFocusedInstance === inst,
      children,
    };
  }
  const roots = [];
  if (rootContainer) {
    for (const c of rootContainer.children) {
      const node = build(c, false);
      if (node) {
        if (node.children && !node.tag) roots.push(...node.children);
        else roots.push(node);
      }
    }
  }
  return roots;
}
function readableAccessibilityNodes() {
  const out = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      const readable =
        node.tag != null && (node.label || node.role !== "none" || node.focusable);
      if (readable) out.push(node);
      // A labelled interactive element groups its descendants (its
      // Text child is the same stop, not a second one).
      if (!(readable && node.label && (node.focusable || node.role !== "none")))
        walk(node.children);
    }
  };
  walk(getAccessibilityTree());
  return out;
}
function setAccessibilityFocus(tag) {
  const inst = resolveInstance(tag);
  if (!inst || inst.hidden || isDisabled(inst)) return false;
  const readable = readableAccessibilityNodes().some((n) => n.tag === inst.yogaId);
  if (!readable && !isFocusable(inst)) return false;
  accessibilityFocusedInstance = inst;
  if (isFocusable(inst)) focusInstance(inst);
  else if (focusChangeHandler) {
    try {
      focusChangeHandler(inst, null);
    } catch {}
  }
  presentRoot();
  return true;
}
function getAccessibilityFocus() {
  const tag = accessibilityFocusedInstance && accessibilityFocusedInstance.yogaId;
  if (tag == null) return null;
  return readableAccessibilityNodes().find((n) => n.tag === tag) || null;
}
function moveAccessibilityFocus(dir) {
  const nodes = readableAccessibilityNodes();
  if (nodes.length === 0) return null;
  const currentTag = accessibilityFocusedInstance && accessibilityFocusedInstance.yogaId;
  let i = nodes.findIndex((n) => n.tag === currentTag);
  if (i < 0) i = dir < 0 ? 0 : -1;
  const next = nodes[(i + (dir < 0 ? -1 : 1) + nodes.length) % nodes.length];
  return setAccessibilityFocus(next.tag) ? getAccessibilityFocus() : null;
}
function activateAccessibilityFocus() {
  const inst = accessibilityFocusedInstance || focusedInstance;
  if (!inst || isDisabled(inst)) return false;
  const props = inst.props || {};
  try {
    if (typeof props.onAccessibilityTap === "function") {
      props.onAccessibilityTap({ nativeEvent: { target: inst.yogaId } });
      return true;
    }
    if (
      Array.isArray(props.accessibilityActions) &&
      props.accessibilityActions.some((a) => a && a.name === "activate") &&
      typeof props.onAccessibilityAction === "function"
    ) {
      props.onAccessibilityAction({
        nativeEvent: { actionName: "activate", target: inst.yogaId },
      });
      return true;
    }
    if (typeof props.onPress === "function") {
      props.onPress({ nativeEvent: { target: inst.yogaId } });
      return true;
    }
  } catch {}
  return false;
}
// -------------------------------------------------------------------
// Paper UIManager mount APIs against the real reconciler tree.
// createView allocates a real Yoga-backed instance under the
// caller tag; setChildren/manageChildren mutate that same tree and
// present. This is not a parallel fake tree: paper views paint,
// measure, hit-test and focus through the renderer paths above.
const PAPER_TYPE_ALIASES = {
  RCTView: "View",
  RCTText: "Text",
  RCTVirtualText: "Text",
  RCTImageView: "Image",
  RCTScrollView: "ScrollView",
  AndroidHorizontalScrollView: "ScrollView",
  RCTTextField: "TextInput",
  RCTTextView: "TextInput",
  AndroidTextInput: "TextInput",
  RCTModalHostView: "View",
  ModalHostView: "View",
};
function paperProps(props) {
  const out = Object.assign({}, props || {});
  if (!out.style) {
    const style = {};
    for (const k of Object.keys(out)) {
      if (
        /^(width|height|minWidth|maxWidth|minHeight|maxHeight|flex|flexDirection|flexWrap|alignItems|alignSelf|alignContent|justifyContent|position|left|right|top|bottom|margin|marginTop|marginBottom|marginLeft|marginRight|marginHorizontal|marginVertical|padding|paddingTop|paddingBottom|paddingLeft|paddingRight|paddingHorizontal|paddingVertical|backgroundColor|opacity|borderRadius|borderWidth|borderColor|overflow|gap|rowGap|columnGap|aspectRatio|zIndex|display)$/.test(
          k,
        )
      )
        style[k] = out[k];
    }
    if (Object.keys(style).length) out.style = style;
  }
  if (typeof out.text === "string" && out.children == null) out.children = out.text;
  return out;
}
function paperInstall(inst) {
  applyStyleToNode(inst);
  if (inst.type === "Text") installTextMeasure(inst);
  if (inst.type === "Image") installImageMeasure(inst);
  if (inst.type === "TextInput") installTextInputMeasure(inst);
}
function paperCreateView(tag, viewName, rootTag, props) {
  if (typeof tag !== "number")
    throw new TypeError("UIManager.createView: reactTag must be a number");
  const existing = paperInstancesByTag.get(tag);
  if (existing) {
    paperUpdateView(tag, viewName, props);
    return existing;
  }
  const type = PAPER_TYPE_ALIASES[viewName] || String(viewName || "View");
  const inst = makeInstance(type, paperProps(props));
  inst._paperTag = tag;
  inst._paperRootTag = rootTag;
  inst._paperViewName = viewName;
  if (typeof inst.props.text === "string") inst.text = inst.props.text;
  paperInstancesByTag.set(tag, inst);
  paperInstall(inst);
  return inst;
}
function paperUpdateView(tag, viewName, props) {
  const inst = resolveInstance(tag);
  if (!inst) throw new Error("UIManager.updateView: unknown reactTag " + tag);
  inst.props = Object.assign({}, inst.props, paperProps(props));
  if (typeof inst.props.text === "string") inst.text = inst.props.text;
  paperInstall(inst);
  if (rootContainer) presentRoot();
  return inst;
}
function paperDetach(inst) {
  detachFromParent(inst);
}
function paperAttach(parent, child, index) {
  paperDetach(child);
  const at =
    typeof index === "number"
      ? Math.max(0, Math.min(index, parent.children.length))
      : parent.children.length;
  parent.children.splice(at, 0, child);
  child.parent = parent === rootContainer ? null : parent;
}
function paperSetChildren(containerTag, reactTags) {
  const parent = resolveInstance(containerTag) || rootContainer;
  if (!parent) throw new Error("UIManager.setChildren: no root container");
  const next = (reactTags || []).map((tag) => {
    const child = resolveInstance(tag);
    if (!child) throw new Error("UIManager.setChildren: unknown reactTag " + tag);
    return child;
  });
  for (const child of Array.from(parent.children))
    if (!next.includes(child)) paperDetach(child);
  parent.children = [];
  next.forEach((child, i) => paperAttach(parent, child, i));
  presentRoot();
  return true;
}
function paperManageChildren(containerTag, moveFrom, moveTo, addTags, addAt, removeAt) {
  const parent = resolveInstance(containerTag) || rootContainer;
  if (!parent) throw new Error("UIManager.manageChildren: no root container");
  const removed = [];
  // Removals first, descending so indices stay valid; removed paper
  // views are freed (paper semantics), moves keep identity.
  for (const i of Array.from(removeAt || []).sort((a, b) => b - a)) {
    const child = parent.children[i];
    if (child) {
      parent.children.splice(i, 1);
      child.parent = null;
      removed.push(child);
    }
  }
  const moves = (moveFrom || [])
    .map((from, i) => ({ child: parent.children[from], to: (moveTo || [])[i] }))
    .filter((m) => m.child);
  for (const m of moves) {
    const i = parent.children.indexOf(m.child);
    if (i >= 0) parent.children.splice(i, 1);
  }
  for (const m of moves.sort((a, b) => a.to - b.to)) paperAttach(parent, m.child, m.to);
  (addTags || []).forEach((tag, i) => {
    const child = resolveInstance(tag);
    if (!child) throw new Error("UIManager.manageChildren: unknown reactTag " + tag);
    paperAttach(parent, child, (addAt || [])[i]);
  });
  for (const child of removed) freeSubtree(child);
  presentRoot();
  return true;
}
function paperSendAccessibilityEvent(tag, eventType) {
  const inst = resolveInstance(tag);
  if (!inst) return false;
  // Android AccessibilityEvent types: viewClicked=1, viewFocused=8,
  // viewAccessibilityFocused=32768. Focus events take real focus;
  // click activates onPress; others publish on the status channel
  // via present (tree state) and are recorded on the instance.
  inst._lastAccessibilityEvent = eventType;
  if (eventType === 8 || eventType === 32768) {
    if (isFocusable(inst)) focusInstance(inst);
  } else if (eventType === 1 && inst.props && typeof inst.props.onPress === "function")
    inst.props.onPress(pressEventFrom(null));
  presentRoot();
  return true;
}

function measureInstance(input, callback) {
  const inst = resolveInstance(input);
  if (!inst || typeof callback !== "function") return false;
  const box = absoluteBox(inst);
  const layout = Sevyn.yogaGetLayout(inst.yogaId);
  callback(layout.x, layout.y, box.width, box.height, box.x, box.y);
  return true;
}
function dispatchCommand(inst, command, args) {
  const target = resolveInstance(inst);
  if (!target) return false;
  if (command === "focus") {
    focusInstance(target);
    presentRoot();
    return true;
  }
  if (command === "blur") {
    if (focusedInstance === target) blurFocused();
    presentRoot();
    return true;
  }
  if (command === "measure") {
    return measureInstance(target, args && args[0]);
  }
  return false;
}

// First autoFocus TextInput in tree order, if any.
function firstAutoFocusInput() {
  let found = null;
  function walk(inst) {
    if (found || inst.hidden) return;
    if (inst.type === "TextInput" && inst.props && inst.props.autoFocus) {
      found = inst;
      return;
    }
    for (const c of inst.children) walk(c);
  }
  if (rootContainer) for (const c of rootContainer.children) walk(c);
  return found;
}

// A Text opts into read-only selection with the `selectable` prop
// (fix 4d): drag-select + Ctrl+C + right-click Copy. Nested Text is
// part of its parent's text, never a selection of its own.
function isSelectableText(inst) {
  return !!inst && inst.type === "Text" && !!(inst.props && inst.props.selectable);
}

// The topmost selectable Text containing the surface point (x, y),
// or null. Tree order is paint order, so the last match wins — the
// same walk textInputAtPoint uses. The walk does not descend into a
// selectable Text: its descendants are its text, and a nested
// selectable Text inside one is unreachable (its parent's hit rect
// is emitted first, but the child ops come after — the parent still
// wins here because the walk records the parent and stops).
function selectableTextAtPoint(x, y) {
  let found = null;
  function walk(inst) {
    if (!inst || inst.hidden) return;
    if (isSelectableText(inst)) {
      const box = absoluteBox(inst);
      if (x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height)
        found = inst;
      return;
    }
    for (const c of inst.children) walk(c);
  }
  if (rootContainer) for (const c of rootContainer.children) walk(c);
  return found;
}

function moveFocus(dir) {
  const list = focusables();
  if (list.length === 0) return;
  const i = list.indexOf(focusedInstance);
  const next = list[(i + dir + list.length) % list.length];
  focusInstance(next);
  presentRoot();
}

function activateFocused(ev) {
  const inst = focusedInstance;
  if (!inst || isDisabled(inst)) return;
  const props = inst.props || {};
  // Keyboard activation is a full press cycle (Wave A):
  // onPressIn -> onPress -> onPressOut, modifiers carried like a
  // modified click (gap unit 13).
  if (typeof props.onPressIn === "function") props.onPressIn(pressEventFor(inst, ev));
  if (typeof props.onPress === "function") props.onPress(pressEventFor(inst, ev));
  if (typeof props.onPressOut === "function") props.onPressOut(pressEventFor(inst, ev));
}

// The press event an onPress handler receives: the modifier keys held
// at the moment of the press. `ev` is a pointer event (host snapshot)
// or a key event (the activating key's own flags); either may omit
// the flags, which then read as unheld.
function pressEventFrom(ev) {
  const nativeEvent = {
    shiftKey: !!(ev && ev.shift),
    ctrlKey: !!(ev && ev.ctrl),
    metaKey: !!((ev && ev.meta) || (ev && ev.super)),
    altKey: !!(ev && ev.alt),
  };
  // A pointer press carries its position, so the handler can tell
  // where the press started (gap unit 14, audit #23: the marquee
  // starts from an onPress). Keyboard activation has no position —
  // the keys are left off entirely, so a handler can tell the two
  // apart by their presence.
  if (ev && typeof ev.x === "number") nativeEvent.x = ev.x;
  if (ev && typeof ev.y === "number") nativeEvent.y = ev.y;
  return { nativeEvent };
}

// US keycode map (evdev codes -> [plain, shift]). Space is 57.
// Letters, digits, and the punctuation row a terminal needs for paths
// and flags. Keypad / function / media keys are intentionally absent.
const KEYMAP = {
  2: ["1", "!"],
  3: ["2", "@"],
  4: ["3", "#"],
  5: ["4", "$"],
  6: ["5", "%"],
  7: ["6", "^"],
  8: ["7", "&"],
  9: ["8", "*"],
  10: ["9", "("],
  11: ["0", ")"],
  12: ["-", "_"],
  13: ["=", "+"],
  16: ["q", "Q"],
  17: ["w", "W"],
  18: ["e", "E"],
  19: ["r", "R"],
  20: ["t", "T"],
  21: ["y", "Y"],
  22: ["u", "U"],
  23: ["i", "I"],
  24: ["o", "O"],
  25: ["p", "P"],
  26: ["[", "{"],
  27: ["]", "}"],
  30: ["a", "A"],
  31: ["s", "S"],
  32: ["d", "D"],
  33: ["f", "F"],
  34: ["g", "G"],
  35: ["h", "H"],
  36: ["j", "J"],
  37: ["k", "K"],
  38: ["l", "L"],
  39: [";", ":"],
  40: ["'", '"'],
  41: ["`", "~"],
  43: ["\\", "|"],
  44: ["z", "Z"],
  45: ["x", "X"],
  46: ["c", "C"],
  47: ["v", "V"],
  48: ["b", "B"],
  49: ["n", "N"],
  50: ["m", "M"],
  51: [",", "<"],
  52: [".", ">"],
  53: ["/", "?"],
  57: [" ", " "],
};

// Keys for the focused TextInput. Returns true when the key is
// consumed (no focus movement), false for Tab/Escape, which fall
// through to the focus handling below. Typing, Backspace, and Delete
// edit at the caret offset, replacing the selection when one exists;
// Left/Right/Home/End move it (Shift extends the selection,
// Ctrl+Left/Right jump by word, Shift+Ctrl extends by word);
// Up/Down move between visual lines when multiline (single-line:
// swallowed, never a focus move — the M4 behaviour, kept). Ctrl+C/X/V
// copy, cut, and paste through the host clipboard (gap unit 2),
// operating on the selection; Ctrl+A selects the whole value and
// Ctrl+Z / Ctrl+Y undo and redo through the per-input stack
// (gap unit 4); Ctrl+F calls props.onFindRequest when the input has
// one (gap unit 5 — the app opens its find field); Ctrl+S calls
// props.onSaveRequest when the input has one (gap unit 6 — the app
// saves); Ctrl+C calls props.onInterruptRequest when the input has
// one (gap unit 8 — the Terminal owns Ctrl+C as interrupt, not copy);
// Up/Down on a single-line input call props.onArrowUp/onArrowDown
// when the input has them (P1 — the Terminal recalls history),
// otherwise they are swallowed exactly as before (the M4 behaviour,
// kept); any other Ctrl+printable is swallowed, never typed.
// Wave A TextInput prop pipeline. Desktop has a physical
// keyboard, so keyboardType/inputMode filter inserted characters
// (the soft-keyboard layout they name on mobile), autoCapitalize
// transforms inserts when explicitly set (the mobile "sentences"
// default is NOT applied to a physical keyboard — Terminal and
// password fields must type what was pressed; named divergence),
// maxLength caps inserts, editable={false} blocks every edit
// path (selection/copy still work).
const KEYBOARD_TYPES = new Set([
  "default",
  "email-address",
  "numeric",
  "phone-pad",
  "number-pad",
  "decimal-pad",
  "ascii-capable",
  "numbers-and-punctuation",
  "url",
  "name-phone-pad",
  "twitter",
  "web-search",
  "visible-password",
  "ascii-capable-number-pad",
]);
const INPUT_MODES = new Set([
  "none",
  "text",
  "decimal",
  "numeric",
  "tel",
  "search",
  "email",
  "url",
]);
const RETURN_KEY_TYPES = new Set([
  "done",
  "go",
  "next",
  "search",
  "send",
  "default",
  "emergency-call",
  "google",
  "join",
  "route",
  "yahoo",
  "continue",
  "previous",
]);
function inputFilterKind(inst) {
  const props = inst.props || {};
  if (props.inputMode && INPUT_MODES.has(props.inputMode)) return props.inputMode;
  switch (props.keyboardType) {
    case "number-pad":
    case "ascii-capable-number-pad":
      return "digits";
    case "numeric":
      return "numeric";
    case "decimal-pad":
      return "decimal";
    case "phone-pad":
      return "tel";
    case "email-address":
      return "email";
    case "url":
      return "url";
    default:
      return "text";
  }
}
function filterInsertText(inst, insert, contextBefore, contextAfter) {
  const kind = inputFilterKind(inst);
  if (kind === "none") return "";
  if (kind === "text" || kind === "search") return insert;
  let out = "";
  for (const ch of insert) {
    if (kind === "digits") {
      if (ch >= "0" && ch <= "9") out += ch;
    } else if (kind === "numeric" || kind === "decimal") {
      if (ch >= "0" && ch <= "9") out += ch;
      else if (ch === "." && !(contextBefore + out + contextAfter).includes("."))
        out += ch;
      else if (ch === "-" && kind === "numeric" && contextBefore === "" && out === "")
        out += ch;
    } else if (kind === "tel") {
      if ((ch >= "0" && ch <= "9") || ch === "+" || ch === "*" || ch === "#") out += ch;
    } else if (kind === "email" || kind === "url") {
      if (!/\s/.test(ch)) out += ch;
    } else out += ch;
  }
  return out;
}
function capitalizeInsert(inst, insert, contextBefore) {
  const mode = inst.props && inst.props.autoCapitalize;
  if (!mode || mode === "none" || !insert) return insert;
  if (mode === "characters") return insert.toUpperCase();
  if (mode === "words") {
    let prev = contextBefore ? contextBefore[contextBefore.length - 1] : "";
    let out = "";
    for (const ch of insert) {
      const wordStart = prev === "" || /[\s\-/("']/.test(prev);
      out += wordStart ? ch.toUpperCase() : ch;
      prev = ch;
    }
    return out;
  }
  if (mode === "sentences") {
    const before = contextBefore.replace(/\s+$/, "");
    const sentenceStart = before === "" || /[.!?]$/.test(before);
    let done = false;
    return insert.replace(/(\S)/g, (ch) => {
      if (!done && sentenceStart && /[a-z]/i.test(ch)) {
        done = true;
        return ch.toUpperCase();
      }
      return ch;
    });
  }
  return insert;
}
// Prepare an insertion: filter, capitalize, cap to maxLength.
// replacedLength is the selection length being replaced.
function prepareInsert(inst, insert, contextBefore, contextAfter, replacedLength) {
  let out = filterInsertText(inst, insert, contextBefore, contextAfter);
  out = capitalizeInsert(inst, out, contextBefore);
  const maxLength = inst.props && inst.props.maxLength;
  if (typeof maxLength === "number" && maxLength >= 0) {
    const current = textInputValue(inst).length;
    const room = Math.max(0, maxLength - (current - (replacedLength || 0)));
    out = out.slice(0, room);
  }
  return out;
}
function isEditableInput(inst) {
  return !(inst.props && inst.props.editable === false);
}
// Single notify point for value changes: uncontrolled state,
// onChangeText, and onChange {nativeEvent:{text,target}}.
function notifyTextChange(inst, next) {
  if (!isControlledInput(inst)) inst._uncontrolledValue = next;
  const props = inst.props || {};
  if (typeof props.onChangeText === "function") props.onChangeText(next);
  if (typeof props.onChange === "function")
    props.onChange({ nativeEvent: { text: next, target: inst.yogaId } });
}
// Insert text at the selection through the prop pipeline.
function insertTextAtSelection(inst, rawInsert) {
  const value = textInputValue(inst);
  const { start, end } = selectionRangeFor(inst);
  const insert = prepareInsert(
    inst,
    rawInsert,
    value.slice(0, start),
    value.slice(end),
    end - start,
  );
  if (!insert && start === end) return false;
  textInputChanger(inst)(
    value.slice(0, start) + insert + value.slice(end),
    start + insert.length,
  );
  return true;
}
// The edit closure for a TextInput: records one undo step, calls
// onChangeText, and collapses the selection to the new caret.
// Hoisted out of handleTextInputKey so the text context menu's
// Cut/Paste (clipboard fix 4a) edits through the exact same step —
// the two paths can never drift apart. It reads nothing from the
// key handler's scope (value/multiline are not used — the caller
// passes the next value explicitly), so the move is behaviour-
// preserving for every existing call site.
function textInputChanger(inst) {
  const props = inst.props || {};
  return (next, nextOffset) => {
    // editable={false}: no edit path mutates (Wave A).
    if (!isEditableInput(inst)) return;
    // maxLength safety net for any insert site that did not cap
    // through prepareInsert: growth past the cap truncates.
    const maxLength = props.maxLength;
    if (
      typeof maxLength === "number" &&
      maxLength >= 0 &&
      next.length > maxLength &&
      next.length > textInputValue(inst).length
    )
      next = next.slice(0, maxLength);
    const prev = selectionRangeFor(inst);
    // Record the pre-edit state first: every edit through here is
    // one undo step, and a new edit clears the redo stack.
    pushUndo(inst);
    notifyTextChange(inst, next);
    // Clamp against the NEW value's length: props.value is still the
    // old value until the state update flushes.
    const caret = Math.max(0, Math.min(next.length, nextOffset));
    // An edit collapses the selection to the new caret. The notified
    // range uses the new length explicitly — selectionRangeFor would
    // clamp against the still-old props.value.
    inst.caretOffset = caret;
    inst.selectionAnchor = null;
    inst.selectionStart = caret;
    inst.selectionEnd = caret;
    // Typing/Enter/paste/cut keep the caret visible in a
    // multiline field (the paint reveals it).
    requestCaretReveal(inst);
    notifySelectionChange(inst, prev, { start: caret, end: caret });
  };
}

// Copy/cut/paste for a TextInput (gap unit 2), shared by Ctrl+C/X/V
// in handleTextInputKey and the default text context menu
// (clipboard fix 4a). Copy/cut operate on the selection — the whole
// value when it is collapsed (selectionTextFor). Paste replaces the
// selection with the clipboard text; a single-line input strips
// newlines, a multiline one keeps them.
function copyTextInput(inst) {
  clipboardWrite(selectionTextFor(inst));
}

function cutTextInput(inst) {
  const value = textInputValue(inst);
  clipboardWrite(selectionTextFor(inst));
  const change = textInputChanger(inst);
  const { start, end } = selectionRangeFor(inst);
  if (start !== end) {
    change(value.slice(0, start) + value.slice(end), start);
  } else if (value !== "") {
    change("", 0);
  }
}

function pasteTextInput(inst) {
  const props = inst.props || {};
  const multiline = !!props.multiline;
  const value = textInputValue(inst);
  const text = clipboardRead();
  if (text === "") {
    // Diagnostic, never contents: the clipboard text is
    // never logged (gap unit 2). On-device this line says
    // the key reached the app but there was nothing to
    // paste — its absence says the key never arrived.
    Sevyn.log("paste: clipboard empty");
  }
  if (text !== "") {
    // A single-line input cannot hold a newline: strip it (a
    // pasted key never has one; a pasted paragraph stays one
    // line). Multiline keeps newlines. The insert then runs the
    // Wave A pipeline (keyboardType filter, autoCapitalize,
    // maxLength, editable).
    const insert = multiline ? text : text.replace(/[\r\n]+/g, "");
    insertTextAtSelection(inst, insert);
  }
}

function handleTextInputKey(inst, ev) {
  const props = inst.props || {};
  const value = textInputValue(inst);
  const multiline = !!props.multiline;
  const offset = caretOffsetFor(inst);
  const change = textInputChanger(inst);
  // onKeyPress (Wave A): every pressed key, RN shape
  // {nativeEvent:{key}} — printable keys carry the character,
  // named keys their RN names. Fires before the edit it causes;
  // there is no preventDefault in RN, so it cannot veto.
  if (typeof props.onKeyPress === "function") {
    const pair = KEYMAP[ev.key];
    const keyName =
      ev.key === 14
        ? "Backspace"
        : ev.key === 28
          ? "Enter"
          : pair
            ? ev.shift
              ? pair[1]
              : pair[0]
            : KEY_NAMES[ev.key] || "";
    if (keyName) {
      try {
        props.onKeyPress({ nativeEvent: { key: keyName, target: inst.yogaId } });
      } catch (e) {
        Sevyn.log("onKeyPress failed: " + (e && e.message ? e.message : String(e)));
      }
    }
  }
  // Copy/paste/cut (gap unit 2) and select-all / undo / redo
  // (gap unit 4): Ctrl+A/Z/Y, using the modifier state unit 1 puts
  // on the event. A Ctrl+letter that is not C/X/V/A/Z/Y/F/S is
  // swallowed — it is a shortcut, not text (without this Ctrl+C
  // would also type a 'c'). Other Ctrl keys (arrows, Home/End, ...)
  // fall through to the switch below, unchanged.
  if (ev.ctrl) {
    switch (ev.key) {
      case 31: // S — save (gap unit 6): the app owns the save,
        // so this only fires when the input opts in with
        // onSaveRequest. Without the prop it is swallowed like any
        // other Ctrl+letter (returning true here, not breaking —
        // a break would fall through to the switch below and type
        // an 's').
        if (typeof props.onSaveRequest === "function") {
          props.onSaveRequest();
        }
        return true;
      case 33: // F — find in app (gap unit 5): the app owns the
        // find UI, so this only fires when the input opts in with
        // onFindRequest. Without the prop it is swallowed like any
        // other Ctrl+letter (returning true here, not breaking —
        // a break would fall through to the switch below and type
        // an 'f').
        if (typeof props.onFindRequest === "function") {
          props.onFindRequest();
        }
        return true;
      case 30: // A — select all, through the unit-3 selection model.
        setSelectionState(inst, value.length, 0);
        return true;
      case 44: // Z — undo, or redo with Shift (Ctrl+Shift+Z).
        if (ev.shift) redoEdit(inst);
        else undoEdit(inst);
        return true;
      case 21: // Y — redo.
        redoEdit(inst);
        return true;
      case 46: // C — interrupt (gap unit 8) when the input opts in
        // with onInterruptRequest: the Terminal owns plain Ctrl+C
        // as interrupt, so the callback fires and nothing is
        // copied or typed. Ctrl+Shift+C is copy even there — the
        // Terminal has no other copy chord (and on-device its
        // clipboard is otherwise never filled, so paste can never
        // work from it), and Shift is the standard modifier that
        // keeps Ctrl+C free, as in every terminal. Without the
        // prop it is copy (gap unit 2): the selection (whole value
        // when collapsed). The context menu's Copy (fix 4a) is a
        // cursor gesture, not a key, so it never fires the
        // interrupt either.
        if (typeof props.onInterruptRequest === "function" && !ev.shift) {
          props.onInterruptRequest();
          return true;
        }
        copyTextInput(inst);
        return true;
      case 45: {
        // X — cut: copy, then delete the selection (or the whole value).
        cutTextInput(inst);
        return true;
      }
      case 47: {
        // V — paste: replace the selection with the clipboard text.
        pasteTextInput(inst);
        return true;
      }
      default:
        // An unhandled Ctrl+letter is NOT typed here — but it is
        // not swallowed either: return false so handleKey offers
        // it to the app key handler (Browser Ctrl+T/L/W). Without
        // an app handler the key is a no-op, as before (handleKey's
        // switch ignores it). A Ctrl+key with no letter in the
        // keymap breaks to the switch below, unchanged (Ctrl+Tab
        // still moves focus, Ctrl+Enter still submits).
        if (KEYMAP[ev.key]) return false;
        break;
    }
  }
  switch (ev.key) {
    case 15: // Tab — move focus.
      return false;
    case 1: // Escape — blur, unless the input owns Escape through
      // onEscape (gap unit 5: a find field closes itself). The
      // callback replaces the blur — the key is consumed either way
      // the app handles it, so focus stays unless the app moves it.
      if (typeof props.onEscape === "function") {
        props.onEscape();
        return true;
      }
      return false;
    case 28: {
      // Enter — submit, or a newline when multiline.
      // submitBehavior (Wave A): "submit" submits even when
      // multiline, "blurAndSubmit" submits then blurs, "newline"
      // is the multiline default. blurOnSubmit blurs after submit
      // when explicitly true — the desktop default keeps focus
      // (Terminal/find fields submit repeatedly; RN mobile blurs
      // by default — named divergence, explicit prop wins).
      const behavior = props.submitBehavior;
      const wantsNewline =
        multiline && behavior !== "submit" && behavior !== "blurAndSubmit";
      if (wantsNewline) {
        insertTextAtSelection(inst, "\n");
      } else {
        if (typeof props.onSubmitEditing === "function") {
          // The submit event carries the Shift state (gap unit 5)
          // plus the RN text + returnKeyType/enterKeyHint label
          // (Wave A — the label has no soft keyboard to paint on
          // desktop, so it rides the event instead).
          props.onSubmitEditing({
            nativeEvent: {
              text: textInputValue(inst),
              shiftKey: !!ev.shift,
              returnKeyType: props.returnKeyType || props.enterKeyHint || "default",
              target: inst.yogaId,
            },
          });
        }
        if (props.blurOnSubmit === true || behavior === "blurAndSubmit") {
          focusInstance(null);
        }
      }
      return true;
    }
    case 14: {
      // Backspace — delete the selection, else the char
      // before the caret.
      const { start, end } = selectionRangeFor(inst);
      if (start !== end) {
        change(value.slice(0, start) + value.slice(end), start);
      } else if (offset > 0) {
        change(value.slice(0, offset - 1) + value.slice(offset), offset - 1);
      }
      return true;
    }
    case 111: {
      // Delete — delete the selection, else the char at the
      // caret.
      const { start, end } = selectionRangeFor(inst);
      if (start !== end) {
        change(value.slice(0, start) + value.slice(end), start);
      } else if (offset < value.length) {
        change(value.slice(0, offset) + value.slice(offset + 1), offset);
      }
      return true;
    }
    case 105: // Left — plain: move the caret; Shift: extend the
      // selection; Ctrl: jump by word (Shift+Ctrl extends by word).
      if (ev.ctrl) {
        const target = wordStartBefore(value, offset);
        if (ev.shift) extendCaretTo(inst, target);
        else setCaretOffset(inst, target);
      } else if (ev.shift) {
        extendCaretTo(inst, offset - 1);
      } else {
        setCaretOffset(inst, offset - 1);
      }
      return true;
    case 106: // Right — mirror of Left.
      if (ev.ctrl) {
        const target = wordEndAfter(value, offset);
        if (ev.shift) extendCaretTo(inst, target);
        else setCaretOffset(inst, target);
      } else if (ev.shift) {
        extendCaretTo(inst, offset + 1);
      } else {
        setCaretOffset(inst, offset + 1);
      }
      return true;
    case 102: // Home — start of the line (Ctrl: start of the value,
      // the same for a single line).
      if (ev.shift) extendCaretTo(inst, 0);
      else setCaretOffset(inst, 0);
      return true;
    case 107: // End — end of the line (Ctrl: end of the value).
      if (ev.shift) extendCaretTo(inst, value.length);
      else setCaretOffset(inst, value.length);
      return true;
    case 103: // Up
    case 108: // Down
    case 104: // PageUp (multiline: ten visual lines, Fabric parity)
    case 109: // PageDown
      if (!multiline) {
        // P1 (Terminal history): a single-line input that opts in
        // with onArrowUp/onArrowDown owns the arrow — the app
        // recalls instead of the key being swallowed. Without the
        // prop the key is swallowed exactly as before (the M4
        // behaviour, kept).
        const arrowCb =
          ev.key === 103 ? props.onArrowUp : ev.key === 108 ? props.onArrowDown : null;
        if (typeof arrowCb === "function") {
          arrowCb();
          return true;
        }
      }
      if (multiline) {
        const font = fontOf(inst);
        const box = measureBox(inst);
        // Wrap at the content width the paint uses (padding
        // insets), not the frame width, or Up/Down rows drift
        // from the painted rows in a padded editor.
        const { padL, padR } = textInputPadding(inst);
        const lines = visualLines(
          textInputValueText(inst),
          font,
          Math.max(0, box.width - padL - padR),
        );
        const i = caretRowInLines(lines, offset);
        const col = offset - lines[i].start;
        const delta =
          ev.key === 103 ? -1 : ev.key === 108 ? 1 : ev.key === 104 ? -10 : 10;
        const j = Math.max(0, Math.min(lines.length - 1, i + delta));
        if (j !== i) {
          const target = lines[j];
          const next = Math.min(target.start + col, target.end);
          if (ev.shift) extendCaretTo(inst, next);
          else setCaretOffset(inst, next);
        }
      }
      return true;
    default: {
      const pair = KEYMAP[ev.key];
      if (pair) {
        // Insert at the caret through the Wave A pipeline
        // (keyboardType/inputMode filter, autoCapitalize,
        // maxLength, editable, uncontrolled defaultValue) —
        // replacing the selection when one exists.
        insertTextAtSelection(inst, ev.shift ? pair[1] : pair[0]);
      }
      return true;
    }
  }
}

// Context-menu key handler (gap unit 9, audit #12): at most one
// menu is open at a time, so this is a single slot, not a listener
// set. The open Control Center panel registers a handler that owns
// Up/Down/Left/Right, Enter/Space, Tab, and Escape while it is
// mounted; handleKey offers the event to it before the TextInput /
// focus keys, so arrows navigate the panel instead of moving the
// caret or the focus ring. A handler returns true when it consumed
// the key. Unregister with null (or a non-function) on
// dismiss/unmount. (Genesis menus own their own keys since M6 —
// this slot is the Control Center's only.)
let contextMenuKeyHandler = null;
function setContextMenuKeyHandler(fn) {
  contextMenuKeyHandler = typeof fn === "function" ? fn : null;
}

// Renderer-owned context menus (fix 4d): the host holds ONE
// onMenuPick slot, and the shell (Shell.tsx) and Files register
// their own handlers after the renderer boots — a renderer menu
// (the selectable-Text Copy menu here; fix 4a's TextInput menu
// after it) cannot register its own handler directly, because the
// app's later registration would overwrite it. So the renderer
// chains: installMenuPickChain wraps Sevyn.onMenuPick /
// onMenuDismiss so later app registrations are captured as the
// latest app handler (last-wins, matching the host's single-slot
// semantics) while the single host slot dispatches to the
// renderer's pending menu first, then the app handler. At most one
// renderer menu is pending (Genesis grabs input while a menu is
// open). A pick for a renderer menu is consumed here; anything
// else falls through to the app handler, exactly as before.
let rendererMenuPickInstalled = false;
let appMenuPickHandler = null;
let appMenuDismissHandler = null;
let pendingRendererMenu = null;

// Route a menu pick to the pending renderer menu. Returns true
// when the pick was consumed. The Genesis id for an ad-hoc popup is
// "inline" (menu-json.h refuses it as a registered menu id, so the
// pick/dismiss events for an inline popup carry it). A pick for
// another inline menu while
// a renderer menu was pending means the renderer menu is gone
// (dismissed/replaced) — the slot clears and the pick falls
// through to the app handler.
function dispatchRendererMenuPick(ev) {
  const p = pendingRendererMenu;
  if (!p) return false;
  if (!ev || ev.menu !== "inline") return false;
  pendingRendererMenu = null;
  if (p.kind === "selectable-copy" && ev.item === "copy") {
    clipboardWrite(selectionTextFor(p.inst));
    return true;
  }
  if (p.kind === "text-input" && typeof ev.item === "string") {
    dispatchTextMenuPick(p.inst, ev.item);
    return true;
  }
  return false;
}

// A dismiss clears the pending renderer menu. Returns true when
// there was one (the chained dispatcher still calls the app
// handler after this — a dismiss is not exclusive).
function dispatchRendererMenuDismiss(ev) {
  if (!pendingRendererMenu) return false;
  if (ev && ev.menu && ev.menu !== "inline") return false;
  pendingRendererMenu = null;
  return true;
}

// Install the onMenuPick / onMenuDismiss chain (called once from
// render() boot). If the host object rejects the patch (frozen /
// non-writable — strict mode throws, a silent failure is caught by
// the identity check), the chain stays uninstalled and
// openSelectableTextMenu refuses to open: a menu whose picks can
// never arrive is worse than no menu. The failure is logged, and
// boot continues — nothing else depends on the chain.
function installMenuPickChain() {
  if (rendererMenuPickInstalled) return;
  if (typeof Sevyn.onMenuPick !== "function" || typeof Sevyn.openMenu !== "function") {
    return;
  }
  try {
    const origOnMenuPickFn = Sevyn.onMenuPick;
    const origOnMenuPick = origOnMenuPickFn.bind(Sevyn);
    const origOnMenuDismissFn =
      typeof Sevyn.onMenuDismiss === "function" ? Sevyn.onMenuDismiss : null;
    const origOnMenuDismiss = origOnMenuDismissFn
      ? origOnMenuDismissFn.bind(Sevyn)
      : null;
    const pickWrapper = (fn) => {
      if (typeof fn === "function") appMenuPickHandler = fn;
    };
    Sevyn.onMenuPick = pickWrapper;
    if (Sevyn.onMenuPick !== pickWrapper) {
      Sevyn.log("menu pick chain unavailable: host Sevyn object is not patchable");
      return;
    }
    if (origOnMenuDismiss) {
      const dismissWrapper = (fn) => {
        if (typeof fn === "function") appMenuDismissHandler = fn;
      };
      Sevyn.onMenuDismiss = dismissWrapper;
      if (Sevyn.onMenuDismiss !== dismissWrapper) {
        Sevyn.log("menu dismiss chain unavailable: host Sevyn object is not patchable");
        Sevyn.onMenuPick = origOnMenuPickFn;
        return;
      }
    }
    origOnMenuPick((ev) => {
      if (dispatchRendererMenuPick(ev)) return;
      if (appMenuPickHandler) {
        try {
          appMenuPickHandler(ev);
        } catch (e) {
          Sevyn.log(
            "app menu pick handler failed: " + (e && e.message ? e.message : String(e)),
          );
        }
      }
    });
    if (origOnMenuDismiss) {
      origOnMenuDismiss((ev) => {
        dispatchRendererMenuDismiss(ev);
        if (appMenuDismissHandler) {
          try {
            appMenuDismissHandler(ev);
          } catch (e) {
            Sevyn.log(
              "app menu dismiss handler failed: " +
                (e && e.message ? e.message : String(e)),
            );
          }
        }
      });
    }
    rendererMenuPickInstalled = true;
  } catch (e) {
    Sevyn.log(
      "menu pick chain install failed: " + (e && e.message ? e.message : String(e)),
    );
  }
}

// Open the Copy menu for a selectable Text at (x, y) (fix 4d).
// Returns true when the compositor accepted the open; on false
// (or when the pick chain is unavailable) nothing is pending and
// the right-click degrades to whole-line select + Ctrl+C.
function openSelectableTextMenu(inst, x, y) {
  if (!rendererMenuPickInstalled) return false;
  if (typeof Sevyn.openMenu !== "function") return false;
  const ok = Sevyn.openMenu({
    items: [{ id: "copy", label: "Copy" }],
    x,
    y,
  });
  Sevyn.log("MENU open selectable-copy " + (ok ? "ok" : "failed"));
  if (ok) pendingRendererMenu = { kind: "selectable-copy", inst };
  return ok;
}

// App key handler (Browser redesign, 2026-12-07): at most one app
// registers at a time, so this is a single slot, not a listener
// set — the same shape as the context-menu handler above. The app
// owns its own shortcuts (Browser Ctrl+T new tab, Ctrl+L focus
// address, Ctrl+W close tab, Ctrl+C copy URL); handleKey offers
// each pressed key to it AFTER the focused TextInput had its
// chance, so Ctrl+C/X/V/A/Z/Y keep their text meaning in an input
// and the app only sees what the input did not consume (an
// unhandled Ctrl+letter falls through from handleTextInputKey
// instead of being swallowed). A handler returns true when it
// consumed the key. Unregister with null (or a non-function) on
// unmount. An app must NEVER call Sevyn.onKey itself: the host
// holds ONE key handler (this renderer's), so a second onKey call
// would replace it and break focus + TextInput keys.
let appKeyHandler = null;
function setAppKeyHandler(fn) {
  appKeyHandler = typeof fn === "function" ? fn : null;
}
// BackHandler (RN P3): Escape is the desktop back press when no
// text field owns it. The handler returns true when an app
// BackHandler consumed the press; otherwise Escape blurs as before.
let backPressHandler = null;
function setBackPressHandler(fn) {
  backPressHandler = typeof fn === "function" ? fn : null;
}
const KEY_NAMES = {
  1: "Escape",
  15: "Tab",
  28: "Enter",
  57: "Space",
  14: "Backspace",
  111: "Delete",
  105: "ArrowLeft",
  106: "ArrowRight",
  103: "ArrowUp",
  108: "ArrowDown",
  102: "Home",
  107: "End",
  104: "PageUp",
  109: "PageDown",
};

// Linux keycodes (evdev): Enter 28, Space 57, Tab 15, Left 105,
// Right 106, Up 103, Down 108, Escape 1, Home 102, End 107,
// Delete 111.
function handleKey(ev) {
  if (!ev.pressed) return;
  // An open context menu owns the navigation keys first: without
  // this, Down would move the focus ring (and, in a focused input,
  // the caret) while the menu is up.
  if (contextMenuKeyHandler && contextMenuKeyHandler(ev)) {
    SevynReconciler.flushSyncWork();
    presentRoot();
    return;
  }
  // Typing into the focused TextInput takes precedence over the
  // focus keys below (Space types a space here; Enter submits).
  // Read-only selection (fix 4d) comes first, though: a
  // non-collapsed selection on a selectable Text owns Ctrl+C (copy)
  // and Ctrl+A (select all) even though the keyboard focus sits
  // elsewhere — the Terminal prompt keeps focus while scrollback is
  // selected, and its plain Ctrl+C is interrupt, so without this
  // the scrollback selection could never be copied. A collapsed
  // caret falls through to the TextInput path below, so plain
  // Ctrl+C in the Terminal stays interrupt when nothing is
  // selected (the unit-8 sentinel). The TextInput path clears the
  // read-only selection whenever its own selection moves, so the
  // two can never fight over the chord.
  if (ev.ctrl && activeSelectableText) {
    const { start, end } = selectionRangeFor(activeSelectableText);
    if (start !== end && (ev.key === 46 || ev.key === 30)) {
      if (ev.key === 46) {
        clipboardWrite(selectionTextFor(activeSelectableText));
      } else {
        const len = selectionTextValue(activeSelectableText).length;
        setSelectionState(activeSelectableText, len, 0);
      }
      SevynReconciler.flushSyncWork();
      presentRoot();
      return;
    }
  }
  if (focusedInstance && focusedInstance.type === "TextInput") {
    const input = focusedInstance;
    const caretBefore = caretOffsetFor(input);
    if (handleTextInputKey(input, ev)) {
      // A keyboard caret move (arrows/Home/End/Ctrl+A) reveals
      // the caret in a multiline field; edits already asked via
      // textInputChanger. A wheel scroll never reaches here, so
      // it never fights the reader. (blurOnSubmit may have
      // blurred the field inside the handler — read the captured
      // instance, not focusedInstance.)
      if (caretOffsetFor(input) !== caretBefore) requestCaretReveal(input);
      SevynReconciler.flushSyncWork();
      presentRoot();
      return;
    }
  }
  // App shortcuts (see setAppKeyHandler above): after the input,
  // before the focus keys — so Ctrl+T/L/W work even with the
  // address field focused, and Ctrl+C with nothing focused reaches
  // the app instead of falling through to the switch below.
  if (appKeyHandler && appKeyHandler(ev)) {
    SevynReconciler.flushSyncWork();
    presentRoot();
    return;
  }
  // onKeyDown on the focused node (RN P3): a focusable View can
  // handle keys directly; returning true consumes the key.
  if (
    focusedInstance &&
    focusedInstance.props &&
    typeof focusedInstance.props.onKeyDown === "function" &&
    ev.key !== 15
  ) {
    let consumed = false;
    try {
      consumed =
        focusedInstance.props.onKeyDown({
          nativeEvent: {
            key: KEY_NAMES[ev.key] || KEYMAP[ev.key]?.[ev.shift ? 1 : 0] || "",
            keyCode: ev.key,
            shiftKey: !!ev.shift,
            ctrlKey: !!ev.ctrl,
            altKey: !!ev.alt,
            metaKey: !!(ev.meta || ev.super),
            target: focusedInstance.yogaId,
          },
        }) === true;
    } catch {}
    if (consumed) {
      SevynReconciler.flushSyncWork();
      presentRoot();
      return;
    }
  }
  switch (ev.key) {
    case 28: // Enter
    case 57: // Space
      activateFocused(ev);
      break;
    case 15: // Tab
    case 106: // Right
    case 108: // Down
      moveFocus(1);
      break;
    case 105: // Left
    case 103: // Up
      moveFocus(-1);
      break;
    case 1: // Escape
      // BackHandler (RN P3): an app handler gets the press first.
      if (backPressHandler && backPressHandler()) break;
      // Read-only selection (fix 4d): Escape clears it (and blurs,
      // as before). A TextInput that owns Escape through onEscape
      // never reaches this switch — its selection stays.
      clearSelectableSelection();
      focusedInstance = null;
      notifyTextInputActive();
      break;
    default:
      return;
  }
  // State updates from the handler are SyncLane; force them out now so
  // the focus ring / activation is visible on the next present.
  SevynReconciler.flushSyncWork();
  presentRoot();
}

// Drag-select state (gap unit 3): { inst, anchor } while a
// left-button drag on a TextInput is active, null otherwise.
let textDrag = null;

// Text-drag state (gap unit 16, audit #19): a press inside an
// existing non-collapsed selection arms a drag of the selected text
// instead of collapsing it + drag-selecting. { inst, text, start,
// end } is the source range; pressX/pressY is where the press
// landed; dragging turns true past the threshold; handedOff turns
// true once the drag leaves this surface for the compositor.
let textDragSource = null;

// A press becomes a text drag after moving this far (px) — the same
// value as DRAG_THRESHOLD_PX in drag.ts (the file-drag hook), so a
// click that jitters a pixel never starts a drag.
const TEXT_DRAG_THRESHOLD_PX = 4;

// The MIME a text drag offers (and accepts on drop): plain text,
// the same MIME the clipboard uses (text-clipboard.h).
const TEXT_DRAG_MIME = "text/plain";

// True when the offered MIME list carries text: exact "text/plain"
// first, then any "text/plain;..." variant (Chromium's
// "text/plain;charset=utf-8") — the same rule as selectTextMime in
// text-clipboard.h.
function hasTextMime(mimes) {
  if (!Array.isArray(mimes)) return false;
  for (const m of mimes) if (m === TEXT_DRAG_MIME) return true;
  for (const m of mimes)
    if (typeof m === "string" && m.indexOf("text/plain;") === 0) return true;
  return false;
}

// The topmost visible TextInput containing the surface point (x, y),
// or null. Tree order is paint order, so the last match wins — the
// same walk focusables() uses, restricted to TextInputs.
function textInputAtPoint(x, y) {
  let found = null;
  function walk(inst) {
    if (!inst || inst.hidden) return;
    if (inst.type === "TextInput") {
      const box = absoluteBox(inst);
      if (x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height)
        found = inst;
    }
    for (const c of inst.children) walk(c);
  }
  if (rootContainer) for (const c of rootContainer.children) walk(c);
  return found;
}

// Replace the range [start, end) of a TextInput's value with
// `insert` — the single mutation point for drop insertions and the
// dragend source deletion, mirroring the change() closure in
// handleTextInputKey exactly (one undo step, a new edit clears the
// redo stack, onChangeText, caret clamped to the new value,
// selection collapsed, onSelectionChange notified). Returns the caret
// after the edit (start + the inserted length). A single-line input
// cannot hold a newline: strip it (a pasted key never has one; a
// dropped paragraph stays one line) — the same rule as paste.
// Multiline keeps newlines.
// A single-line input never holds a newline — the strip applied to
// a dropped or dragged-in text.
function stripNewlinesFor(inst, text) {
  const multiline = !!(inst.props && inst.props.multiline);
  return multiline ? text : text.replace(/[\r\n]+/g, "");
}

// Apply a computed value to an input: one undo step, one
// onChangeText, caret collapsed to `caret`, onSelectionChange.
// replaceRange's single-mutation point — the drag commit uses it
// directly so a same-input move is one mutation, not two.
function applyInputValue(inst, next, caret) {
  if (!isEditableInput(inst)) return caretOffsetFor(inst);
  const prev = selectionRangeFor(inst);
  pushUndo(inst);
  notifyTextChange(inst, next);
  const c = Math.max(0, Math.min(next.length, caret));
  inst.caretOffset = c;
  inst.selectionAnchor = null;
  inst.selectionStart = c;
  inst.selectionEnd = c;
  requestCaretReveal(inst);
  notifySelectionChange(inst, prev, { start: c, end: c });
  return c;
}

function replaceRange(inst, start, end, insert) {
  const value = textInputValue(inst);
  const text = prepareInsert(
    inst,
    stripNewlinesFor(inst, insert),
    value.slice(0, start),
    value.slice(end),
    end - start,
  );
  const next = value.slice(0, start) + text + value.slice(end);
  return applyInputValue(inst, next, start + text.length);
}

// The insertion caret of an in-flight text drag: { inst, offset }
// while a dragged text hovers a TextInput, null otherwise. Painted
// by emitInstance (violet, beside the text caret) — the drop
// feedback. The target's own caret/selection is never moved for
// feedback: moving it would collapse the dragged selection when the
// target is the source input.
let textDropCaret = null;

// Left button: the Wayland host forwards the Linux input code
// (0x110 left, 0x111 right — wayland.h); the headless event-file
// driver and the mock tests send 1. Anything else (right, middle)
// is not a drag-select button. An event with no button at all is
// treated as a left press, matching the old tap behaviour.
function isLeftButton(ev) {
  return ev.button === 0x110 || ev.button === 1 || ev.button === undefined;
}

// Right button (gap unit 9, audit #12): Linux 0x111, or 2 in the
// headless/mock convention (1 is left there). A right press is a
// context-menu gesture, not a tap — see handlePointer.
function isRightButton(ev) {
  return ev.button === 0x111 || ev.button === 2;
}

// Default text context menu (clipboard fix 4a): a right-click on a
// TextInput that declares no onContextMenu of its own opens a
// Genesis inline menu with Cut / Copy / Paste — the cursor path the
// keyboard chords (Ctrl+C/X/V) never had. The items mirror the
// keyboard actions exactly (the same copy/cut/paste helpers, the
// same whole-value fallback for a collapsed selection), so the menu
// can never disagree with the keys. Cut/Copy disable when there is
// nothing to copy (empty value); Paste disables when the clipboard
// is empty. The menu is a cursor gesture, not a key: it never fires
// onInterruptRequest — the Terminal keeps plain Ctrl+C as interrupt
// (gap unit 8) and its menu Copy is the same action as its
// Ctrl+Shift+C.
//
// The host holds ONE menu-pick slot (see installMenuPickChain
// below): the pick arrives through the renderer's dispatcher, which
// consumes it when this menu is pending and forwards everything
// else to the app's own onMenuPick handler (Files / Shell), so the
// text menu and the app's menus share the slot without clobbering
// each other. A pick or a dismiss settles the pending menu; a
// second open cannot happen through the UI while one is pending
// (Genesis grabs input while a menu is open).

function textMenuItems(inst) {
  const hasText = selectionTextFor(inst) !== "";
  return [
    { id: "cut", label: "Cut", disabled: !hasText },
    { id: "copy", label: "Copy", disabled: !hasText },
    { id: "", label: "", separator: true },
    { id: "paste", label: "Paste", disabled: clipboardRead() === "" },
  ];
}

function openTextContextMenu(inst, x, y) {
  if (!rendererMenuPickInstalled) return false;
  if (typeof Sevyn.openMenu !== "function") return false;
  const ok = Sevyn.openMenu({ items: textMenuItems(inst), x, y });
  Sevyn.log("MENU open text " + (ok ? "ok" : "failed"));
  if (ok) pendingRendererMenu = { kind: "text-input", inst };
  return ok;
}

// Run one text-menu pick for the pending text-input menu. The
// dispatcher (dispatchRendererMenuPick) already cleared the pending
// slot and verified kind === "text-input", so this always consumes
// the pick (returns true). The input must still be the focused one:
// Genesis grabs input while the menu is open, so focus cannot have
// moved — if it did (an unmount mid-menu), the pick is stale and
// runs nothing, but it is still consumed: it was this menu's pick,
// not the app's.
function dispatchTextMenuPick(inst, item) {
  if (inst === focusedInstance) {
    switch (item) {
      case "cut":
        cutTextInput(inst);
        break;
      case "copy":
        copyTextInput(inst);
        break;
      case "paste":
        pasteTextInput(inst);
        break;
      default:
        break;
    }
    SevynReconciler.flushSyncWork();
    presentRoot();
  }
  return true;
}

// -------------------------------------------------------------------
// Responder system (RN P3, PanResponder): instances carrying
// panHandlers props (onStartShouldSetResponder /
// onMoveShouldSetResponder / onResponderGrant|Move|Release|
// Terminate) claim the pointer. Capture handlers run root->target,
// bubble handlers target->root; the first claim wins and receives
// grant, then move events while the button is held, then release
// (or terminate on leave). A claimed responder suppresses onPress
// for that press. Events are RN-shaped for PanResponder.create.
const RESPONDER_PROPS = [
  "onStartShouldSetResponder",
  "onStartShouldSetResponderCapture",
  "onMoveShouldSetResponder",
  "onMoveShouldSetResponderCapture",
  "onResponderGrant",
  "onResponderMove",
  "onResponderRelease",
  "onResponderTerminate",
  "onResponderTerminationRequest",
  "onResponderStart",
  "onResponderEnd",
  "onResponderReject",
];
function hasResponderHandlers(inst) {
  const props = inst && inst.props;
  if (!props) return false;
  return RESPONDER_PROPS.some((name) => typeof props[name] === "function");
}
let responderInstance = null;
let pointerButtonHeld = false;
let pointerPressPoint = null;
function responderEvent(inst, ev) {
  const box = inst ? absoluteBox(inst) : { x: 0, y: 0 };
  const nativeEvent = {
    pageX: ev.x,
    pageY: ev.y,
    locationX: ev.x - box.x,
    locationY: ev.y - box.y,
    // Responder size so Pressability press-rect tracking can tell
    // inside from outside (vendored measures the responder node).
    targetWidth: box.width || 0,
    targetHeight: box.height || 0,
    timestamp: Date.now(),
    target: inst ? inst.yogaId : -1,
    touches: [
      {
        pageX: ev.x,
        pageY: ev.y,
        locationX: ev.x - box.x,
        locationY: ev.y - box.y,
        identifier: 0,
        target: inst ? inst.yogaId : -1,
      },
    ],
    changedTouches: [],
  };
  nativeEvent.changedTouches = nativeEvent.touches;
  return { nativeEvent, touchHistory: { touchBank: [] } };
}
function ancestorChain(inst) {
  const chain = [];
  let node = inst;
  while (node && node !== rootContainer) {
    chain.push(node);
    node = node.parent;
  }
  return chain;
}
// Termination negotiation (RN responder system): a ScrollView
// scroll gesture or another view's move-claim asks the current
// responder via onResponderTerminationRequest (default: allow).
// Refusal keeps the responder and suppresses the steal; the
// would-be claimant gets onResponderReject.
function requestResponderTermination(ev) {
  const inst = responderInstance;
  if (!inst) return true;
  const handler = inst.props && inst.props.onResponderTerminationRequest;
  let allowed = true;
  if (typeof handler === "function") {
    try {
      allowed = handler(responderEvent(inst, ev)) !== false;
    } catch {
      allowed = true;
    }
  }
  if (!allowed) return false;
  endResponder(ev, true);
  return true;
}
function claimResponder(inst, ev, phase) {
  if (!inst) return false;
  const chain = ancestorChain(inst);
  const captureName =
    phase === "start"
      ? "onStartShouldSetResponderCapture"
      : "onMoveShouldSetResponderCapture";
  const bubbleName =
    phase === "start" ? "onStartShouldSetResponder" : "onMoveShouldSetResponder";
  const ordered = [
    ...chain
      .slice()
      .reverse()
      .map((node) => [node, captureName]),
    ...chain.map((node) => [node, bubbleName]),
  ];
  for (const [node, name] of ordered) {
    const handler = node.props && node.props[name];
    if (typeof handler !== "function") continue;
    let claimed = false;
    try {
      claimed = handler(responderEvent(node, ev)) === true;
    } catch (e) {
      Sevyn.log("responder claim failed: " + (e && e.message ? e.message : e));
    }
    if (claimed) {
      if (responderInstance && responderInstance !== node) {
        if (!requestResponderTermination(ev)) {
          const reject = node.props && node.props.onResponderReject;
          if (typeof reject === "function") {
            try {
              reject(responderEvent(node, ev));
            } catch {}
          }
          return false;
        }
      }
      responderInstance = node;
      const grant = node.props && node.props.onResponderGrant;
      if (typeof grant === "function") {
        try {
          grant(responderEvent(node, pointerPressPoint || ev));
        } catch {}
      }
      const start = node.props && node.props.onResponderStart;
      if (typeof start === "function") {
        try {
          start(responderEvent(node, pointerPressPoint || ev));
        } catch {}
      }
      return true;
    }
  }
  return false;
}
function endResponder(ev, terminated) {
  const inst = responderInstance;
  responderInstance = null;
  if (!inst) return;
  const handler =
    inst.props &&
    (terminated ? inst.props.onResponderTerminate : inst.props.onResponderRelease);
  if (typeof handler === "function") {
    try {
      handler(responderEvent(inst, ev));
    } catch {}
  }
  const end = inst.props && inst.props.onResponderEnd;
  if (typeof end === "function") {
    try {
      end(responderEvent(inst, ev));
    } catch {}
  }
}

// Press/hover state (Wave A Pressable parity): pressed between
// button-down and release (onPressIn/onPressOut/onLongPress with
// delayLongPress, default 500ms), hovered from pointer motion
// (onHoverIn/onHoverOut + style/children function state).
// onPress itself still fires on button-down — the shell's
// drag-from-press patterns depend on it (named divergence from
// RN's release-time onPress; onPressIn precedes it, onPressOut
// follows on release).
let pressedInstance = null;
let pressInside = false;
let longPressTimer = null;
let hoveredInstances = new Set();
let hoverTrackingNeeded = false;
function noteHoverInterest(inst) {
  const p = inst.props || {};
  if (
    typeof p.onHoverIn === "function" ||
    typeof p.onHoverOut === "function" ||
    typeof p.style === "function"
  )
    hoverTrackingNeeded = true;
}
function isPressableInst(inst) {
  const p = inst.props || {};
  return (
    inst.type === "Pressable" ||
    typeof p.onPress === "function" ||
    typeof p.onPressIn === "function" ||
    typeof p.onPressOut === "function" ||
    typeof p.onLongPress === "function"
  );
}
function pressEventFor(inst, ev) {
  const event = pressEventFrom(ev);
  event.nativeEvent.target = inst.yogaId;
  if (ev && typeof ev.x === "number") {
    const box = absoluteBox(inst);
    event.nativeEvent.locationX = ev.x - box.x;
    event.nativeEvent.locationY = ev.y - box.y;
    event.nativeEvent.pageX = ev.x;
    event.nativeEvent.pageY = ev.y;
  }
  return event;
}
function cancelLongPress() {
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
}
function beginPress(inst, ev) {
  if (!isPressableInst(inst) || isDisabled(inst)) return false;
  pressedInstance = inst;
  pressInside = true;
  inst._pressed = true;
  applyStyleToNode(inst);
  const p = inst.props || {};
  if (typeof p.onPressIn === "function") {
    try {
      p.onPressIn(pressEventFor(inst, ev));
    } catch (e) {
      Sevyn.log("onPressIn failed: " + (e && e.message ? e.message : String(e)));
    }
  }
  cancelLongPress();
  if (typeof p.onLongPress === "function") {
    const delay =
      typeof p.delayLongPress === "number" && p.delayLongPress >= 0
        ? p.delayLongPress
        : 500;
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      if (pressedInstance === inst && pressInside && !isDisabled(inst)) {
        try {
          p.onLongPress(pressEventFor(inst, ev));
        } catch (e) {
          Sevyn.log("onLongPress failed: " + (e && e.message ? e.message : String(e)));
        }
        SevynReconciler.flushSyncWork();
        presentRoot();
      }
    }, delay);
    if (longPressTimer && typeof longPressTimer.unref === "function")
      longPressTimer.unref();
  }
  return true;
}
function endPress(ev) {
  const inst = pressedInstance;
  if (!inst) return false;
  pressedInstance = null;
  pressInside = false;
  cancelLongPress();
  if (inst._pressed) {
    inst._pressed = false;
    applyStyleToNode(inst);
    const p = inst.props || {};
    if (typeof p.onPressOut === "function") {
      try {
        p.onPressOut(pressEventFor(inst, ev || { x: 0, y: 0 }));
      } catch (e) {
        Sevyn.log("onPressOut failed: " + (e && e.message ? e.message : String(e)));
      }
    }
  }
  return true;
}
// Deepest hover-interested instance under the point (+ its
// hover-interested ancestors). Walk mirrors emit coordinates,
// including ScrollView offsets/clips and pointerEvents.
function hoverChainAt(x, y) {
  if (!rootContainer) return [];
  let best = null;
  let bestDepth = -1;
  function walk(inst, ox, oy, clip, depth) {
    if (inst.hidden) return;
    const l = Sevyn.yogaGetLayout(inst.yogaId);
    const bx = ox + l.x;
    const by = oy + l.y;
    const slop = hitSlopOf(inst);
    const inBox =
      x >= bx - (slop ? slop.left : 0) &&
      x < bx + l.width + (slop ? slop.right : 0) &&
      y >= by - (slop ? slop.top : 0) &&
      y < by + l.height + (slop ? slop.bottom : 0);
    const inClip =
      !clip || (x >= clip.x && x < clip.x + clip.w && y >= clip.y && y < clip.y + clip.h);
    if (!inBox && inst.type !== "ScrollView") {
      // Children can overflow a non-clipping parent; only prune
      // when this subtree cannot contain the point is unknowable,
      // so keep walking (trees here are UI-sized).
    }
    const p = inst.props || {};
    const interested =
      typeof p.onHoverIn === "function" ||
      typeof p.onHoverOut === "function" ||
      typeof p.style === "function";
    if (interested && inBox && inClip && pointerEventsAllow(inst, true)) {
      if (depth >= bestDepth) {
        best = inst;
        bestDepth = depth;
      }
    }
    let childClip = clip;
    let dx = 0;
    let dy = 0;
    if (inst.type === "ScrollView") {
      childClip = { x: bx, y: by, w: l.width, h: l.height };
      const horizontal = isHorizontalScrollView(inst);
      dx = horizontal ? -inst.scrollX : 0;
      dy = horizontal ? 0 : -inst.scrollY;
    }
    if (inst.type === "Text" || inst.type === "#text") return;
    for (const c of inst.children) walk(c, bx + dx, by + dy, childClip, depth + 1);
  }
  for (const c of rootContainer.children) walk(c, 0, 0, null, 0);
  if (!best) return [];
  const chain = [];
  for (let n = best; n && n.type !== "#root"; n = n.parent) {
    const p = n.props || {};
    if (
      typeof p.onHoverIn === "function" ||
      typeof p.onHoverOut === "function" ||
      typeof p.style === "function"
    )
      chain.push(n);
  }
  return chain;
}
function updateHover(ev) {
  if (!hoverTrackingNeeded && hoveredInstances.size === 0) return false;
  const next = new Set(hoverChainAt(ev.x, ev.y));
  let changed = false;
  for (const inst of Array.from(hoveredInstances)) {
    if (!next.has(inst)) {
      hoveredInstances.delete(inst);
      inst._hovered = false;
      applyStyleToNode(inst);
      changed = true;
      const p = inst.props || {};
      if (typeof p.onHoverOut === "function") {
        try {
          p.onHoverOut(pressEventFor(inst, ev));
        } catch {}
      }
    }
  }
  for (const inst of next) {
    if (!hoveredInstances.has(inst)) {
      hoveredInstances.add(inst);
      inst._hovered = true;
      applyStyleToNode(inst);
      changed = true;
      const p = inst.props || {};
      if (typeof p.onHoverIn === "function") {
        try {
          p.onHoverIn(pressEventFor(inst, ev));
        } catch {}
      }
    }
  }
  return changed;
}
// Press move in/out of the press rect (box + hitSlop +
// pressRetentionOffset): leaving fires onPressOut and cancels
// the long press; re-entering while held fires onPressIn again.
function updatePressInside(ev) {
  const inst = pressedInstance;
  if (!inst || !pointerButtonHeld) return false;
  const box = absoluteBox(inst);
  const slop = hitSlopOf(inst) || { top: 0, left: 0, bottom: 0, right: 0 };
  const retention =
    inst.props && typeof inst.props.pressRetentionOffset === "object"
      ? inst.props.pressRetentionOffset
      : null;
  const extra = retention
    ? {
        top: Number(retention.top) || 0,
        left: Number(retention.left) || 0,
        bottom: Number(retention.bottom) || 0,
        right: Number(retention.right) || 0,
      }
    : slop;
  const inside =
    ev.x >= box.x - extra.left &&
    ev.x < box.x + box.width + extra.right &&
    ev.y >= box.y - extra.top &&
    ev.y < box.y + box.height + extra.bottom;
  if (inside === pressInside) return false;
  pressInside = inside;
  const p = inst.props || {};
  if (!inside) {
    cancelLongPress();
    if (inst._pressed) {
      inst._pressed = false;
      applyStyleToNode(inst);
      if (typeof p.onPressOut === "function") {
        try {
          p.onPressOut(pressEventFor(inst, ev));
        } catch {}
      }
    }
  } else if (!inst._pressed) {
    inst._pressed = true;
    applyStyleToNode(inst);
    if (typeof p.onPressIn === "function") {
      try {
        p.onPressIn(pressEventFor(inst, ev));
      } catch {}
    }
  }
  return true;
}

function handlePointer(ev) {
  // Responder (RN P3): release/leave ends a claimed gesture before
  // the drag-select bookkeeping below; motion while held feeds it.
  if (ev.type === "button" && ev.pressed) {
    pointerButtonHeld = true;
    pointerPressPoint = ev;
  }
  if (ev.type === "leave" && responderInstance) {
    endResponder(ev, true);
    SevynReconciler.flushSyncWork();
    presentRoot();
  }
  // Wave A: release/leave ends the press (onPressOut, pressed
  // style clears) — the release path otherwise returns without
  // presenting, so flush+present here when a press was active.
  if (ev.type === "leave" || (ev.type === "button" && !ev.pressed)) {
    if (endPress(ev)) {
      SevynReconciler.flushSyncWork();
      presentRoot();
    }
  }
  if (ev.type === "button" && !ev.pressed) {
    pointerButtonHeld = false;
    if (responderInstance) {
      endResponder(ev, false);
      SevynReconciler.flushSyncWork();
      presentRoot();
    }
    pointerPressPoint = null;
  }
  // Drag-select (gap unit 3): a left-button press on a TextInput
  // starts a drag; motion extends the selection from the press
  // anchor; release (or the pointer leaving the surface) ends it.
  // The host forwards motion whether or not a button is held, so
  // the drag flag — not the motion event — decides whether motion
  // selects. A "leave" arrives as a far-off motion below; ending
  // the drag here keeps it from dragging the selection to an edge.
  if (ev.type === "leave") textDrag = null;
  if (ev.type === "button" && !ev.pressed) textDrag = null;
  // Text drag (gap unit 16): release commits or cancels the local
  // drop; the pointer leaving the surface hands the drag to the
  // compositor instead. (Weston's implicit grab means no leave
  // arrives while a button is held, so the move handler hands off on
  // the bounds crossing — the leave here is the belt and braces.)
  if (ev.type === "leave" && textDragSource) {
    if (!textDragSource.dragging) textDragSource = null;
    else if (!textDragSource.handedOff) handOffTextDrag(textDragSource);
  }
  if (ev.type === "button" && !ev.pressed && textDragSource) {
    const s = textDragSource;
    if (s.handedOff) {
      // The compositor owns the drag now; its dragend event ends the
      // session (and deletes the source selection on a MOVE drop). A
      // stray button-up here must not clear the session first.
    } else {
      textDragSource = null;
      textDropCaret = null;
      if (s.dragging) {
        // The drop mutated input values through onChangeText — flush
        // the state update out now (the release path returns below
        // without presenting, like the press branch's flush).
        if (commitLocalTextDrop(s, ev.x, ev.y)) {
          SevynReconciler.flushSyncWork();
          presentRoot();
        }
      }
      // Armed but never dragged: a click — the selection stays as it
      // was (the press inside it did not collapse it).
    }
  }
  // Pointer-up subscribers (gap unit 14, audit #23): a drag started
  // from an onPress (the marquee) ends on release — or on the pointer
  // leaving the surface — and the app must commit then. Button-up
  // returns early below without presenting, so a listener that changed
  // state returns true and the renderer flushes + presents here, the
  // same contract as the move listeners.
  if (ev.type === "leave" || (ev.type === "button" && !ev.pressed)) {
    let upChanged = false;
    for (const fn of Array.from(pointerUpListeners)) {
      try {
        // `left` (gap unit 15, audit #18): a leave is not a release —
        // the file-drag hook hands the drag to the compositor instead
        // of committing a drop at the last known position. A release
        // carries left=false; the marquee ignores the field.
        if (fn({ x: ev.x, y: ev.y, left: ev.type === "leave" }) === true)
          upChanged = true;
      } catch (e) {
        Sevyn.log(
          "pointer-up listener failed: " + (e && e.message ? e.message : String(e)),
        );
      }
    }
    if (upChanged) {
      SevynReconciler.flushSyncWork();
      presentRoot();
    }
  }
  // Motion arrives under three type strings, and pointer-move
  // listeners need all of them. The real Wayland host forwards
  // pointer motion as "motion" (wayland.cc onPointerMotion) and the
  // headless event-file driver uses "move" (sevyn-rn-host.cc
  // loadHeadlessInput) — accepting only "move" silently dropped
  // every real hover.
  // The third string is "enter": the pointer's FIRST contact with
  // the surface arrives as wl_pointer.enter, not motion — the QMP
  // tablet's first abs move enters the surface at the target point
  // and Weston sends no motion for it (verified in QEMU: the hover
  // move to the Calculator tile produced only an enter). An enter
  // carries the real position, so it is a motion event for the
  // listeners. A "leave" is forwarded as a far-off motion so
  // listeners see the pointer leave the surface.
  let moveEv = null;
  if (ev.type === "move" || ev.type === "motion" || ev.type === "enter") {
    moveEv = ev;
  } else if (ev.type === "leave") {
    moveEv = { type: "motion", x: -10000, y: -10000 };
  }
  if (moveEv) {
    let changed = false;
    // Text drag (gap unit 16): motion while a text drag is armed
    // either starts it (past the threshold) or tracks the drop
    // target. The drag-select branch below never runs for an armed
    // drag — arming leaves textDrag null, so motion cannot extend
    // the selection while a text drag is in flight. The drop caret
    // is the feedback (textDropCaret, painted violet) — the target's
    // own caret and selection are never moved for it, so the dragged
    // selection stays highlighted when the target is the source.
    if (textDragSource && !textDragSource.handedOff) {
      const s = textDragSource;
      const dx = moveEv.x - s.pressX;
      const dy = moveEv.y - s.pressY;
      if (!s.dragging) {
        if (
          Math.abs(dx) > TEXT_DRAG_THRESHOLD_PX ||
          Math.abs(dy) > TEXT_DRAG_THRESHOLD_PX
        ) {
          s.dragging = true;
        }
      }
      if (s.dragging) {
        // Weston never delivers a pointer leave while a button is
        // held (implicit grab — the file-drag hook hands off on the
        // bounds crossing for the same reason): hand the drag to the
        // compositor the moment the pointer leaves the surface
        // bounds.
        const { width, height } = getSurfaceSizeSnapshot();
        if (moveEv.x < 0 || moveEv.y < 0 || moveEv.x >= width || moveEv.y >= height) {
          handOffTextDrag(s);
          changed = true;
        } else {
          const target = textInputAtPoint(moveEv.x, moveEv.y);
          if (!target) {
            if (textDropCaret !== null) {
              textDropCaret = null;
              changed = true;
            }
          } else {
            const off = offsetAtPoint(target, moveEv.x, moveEv.y);
            if (
              !textDropCaret ||
              textDropCaret.inst !== target ||
              textDropCaret.offset !== off
            ) {
              textDropCaret = { inst: target, offset: off };
              changed = true;
            }
          }
        }
      }
    }
    // Drag-select: motion while a TextInput drag is active extends
    // the selection from the press anchor to the char under the
    // pointer. Only a moved caret re-presents — motion that stays
    // inside the same char is a no-op. Dragging past a multiline
    // field's top/bottom edge autoscrolls it a line per motion
    // event (Notes scroll layer 2 — the touch-drag path into
    // below-the-fold text), then the offset is read through the
    // new scroll position.
    if (textDrag) {
      if (isMultilineInput(textDrag.inst)) {
        const box = absoluteBox(textDrag.inst);
        const ml = multilineTextMetrics(textDrag.inst, box.width, box.height);
        let next = textDrag.inst.scrollY || 0;
        if (moveEv.y > box.y + box.height - ml.padB)
          next = Math.min(ml.maxOffset, next + ml.lineHeight);
        else if (moveEv.y < box.y + ml.padT) next = Math.max(0, next - ml.lineHeight);
        if (next !== (textDrag.inst.scrollY || 0)) {
          textDrag.inst.scrollY = next;
          changed = true;
        }
      }
      const off = offsetAtPoint(textDrag.inst, moveEv.x, moveEv.y);
      if (off !== caretOffsetFor(textDrag.inst)) {
        setSelectionState(textDrag.inst, off, textDrag.anchor);
        changed = true;
      }
    }
    for (const fn of Array.from(pointerMoveListeners)) {
      try {
        if (fn(moveEv) === true) changed = true;
      } catch (e) {
        Sevyn.log(
          "pointer-move listener failed: " + (e && e.message ? e.message : String(e)),
        );
      }
    }
    if (pointerButtonHeld && moveEv.type !== "leave") {
      if (responderInstance) {
        const move = responderInstance.props && responderInstance.props.onResponderMove;
        if (typeof move === "function") {
          try {
            move(responderEvent(responderInstance, moveEv));
          } catch {}
          changed = true;
        }
      } else if (pointerPressPoint) {
        // Move-claim: a drag that starts on a panHandlers view
        // claims on movement (PanResponder's common shape).
        const hit = instancesByYogaId.get(pointerPressPoint.nodeId);
        if (hit && claimResponder(hit, moveEv, "move")) changed = true;
      }
      // A different view under the pointer may steal on move:
      // claimResponder asks the current responder to terminate.
      if (responderInstance && pointerPressPoint) {
        const hit = instancesByYogaId.get(moveEv.nodeId);
        if (
          hit &&
          hit !== responderInstance &&
          hasResponderHandlers(hit) &&
          claimResponder(hit, moveEv, "move")
        )
          changed = true;
      }
    }
    // Wave A hover + press-rect tracking on motion.
    if (updateHover(moveEv)) changed = true;
    if (updatePressInside(moveEv)) changed = true;
    if (changed) {
      SevynReconciler.flushSyncWork();
      presentRoot();
    }
    return;
  }
  if (ev.type !== "button" || !ev.pressed) return;
  const inst = instancesByYogaId.get(ev.nodeId);
  // Pointer debug: which instance a tap resolved to (testID +
  // accessibilityLabel disambiguate overlapping pressables). Kept
  // permanently; one line per tap, headless runs only.
  Sevyn.log(
    "POINTER nodeId " +
      ev.nodeId +
      " inst " +
      (inst ? inst.type : "none") +
      " onPress " +
      !!(inst && inst.props && inst.props.onPress) +
      " testID " +
      (inst && inst.props ? inst.props.testID || "" : "") +
      " label " +
      (inst && inst.props ? inst.props.accessibilityLabel || "" : ""),
  );
  if (!inst) {
    textDrag = null;
    textDragSource = null;
    return;
  }
  // disabled (Wave A): no focus, no press/responder/menu.
  if (isDisabled(inst)) {
    textDrag = null;
    textDragSource = null;
    SevynReconciler.flushSyncWork();
    presentRoot();
    return;
  }
  // keyboardShouldPersistTaps (Wave A, explicit prop only — the
  // desktop default keeps today's focus behaviour): with a field
  // focused ("keyboard open"), a tap inside a ScrollView that
  // sets the prop either keeps the field focused while the tap
  // lands ("always", or "handled" when a child handles it),
  // dismisses it ("handled" unhandled), or dismisses and
  // swallows the tap ("never", RN semantics).
  let suppressPress = false;
  let keepKeyboardFocus = false;
  let blurKeyboard = false;
  if (
    isLeftButton(ev) &&
    focusedInstance &&
    focusedInstance.type === "TextInput" &&
    inst !== focusedInstance &&
    inst.type !== "TextInput"
  ) {
    let scrollAncestor = null;
    for (let n = inst; n && n.type !== "#root"; n = n.parent) {
      if (
        n.type === "ScrollView" &&
        n.props &&
        n.props.keyboardShouldPersistTaps !== undefined
      ) {
        scrollAncestor = n;
        break;
      }
    }
    if (scrollAncestor) {
      const mode = scrollAncestor.props.keyboardShouldPersistTaps;
      if (mode === "always") keepKeyboardFocus = true;
      else if (mode === "never") {
        blurKeyboard = true;
        suppressPress = true;
      } else if (mode === "handled") {
        let handled = false;
        for (let n = inst; n && n !== scrollAncestor.parent; n = n.parent) {
          if (
            n.type === "Pressable" ||
            (n.props && typeof n.props.onPress === "function") ||
            hasResponderHandlers(n)
          ) {
            handled = true;
            break;
          }
          if (n === scrollAncestor) break;
        }
        if (handled) keepKeyboardFocus = true;
        else blurKeyboard = true;
      }
    }
  }
  if (isRightButton(ev)) {
    // Read-only selection (fix 4d): a right-click on a selectable
    // Text opens its Copy menu instead of focusing — the selection
    // under the menu is the text being copied. A click inside an
    // existing non-collapsed selection keeps it; anywhere else
    // selects the whole line first, so Copy always has something
    // to copy. Without a menu host (the pick chain uninstalled)
    // the right-click just selects the line; Ctrl+C still copies
    // it. The Text's own onContextMenu, if any, is superseded by
    // the Copy menu — the app opts out by not marking it selectable.
    // A TextInput hit or a view with its own onContextMenu wins
    // over a selectable Text under it (mirrors the left-press
    // guard below): the input still focuses, the view's menu still
    // opens.
    let selText = null;
    if (isSelectableText(inst)) {
      selText = inst;
    } else if (inst.type !== "TextInput" && !(inst.props && inst.props.onContextMenu)) {
      selText = selectableTextAtPoint(ev.x, ev.y);
    }
    if (selText) {
      textDrag = null;
      textDragSource = null;
      const { start, end } = selectionRangeFor(selText);
      const off = offsetAtPoint(selText, ev.x, ev.y);
      if (!(start !== end && off >= start && off <= end)) {
        if (activeSelectableText && activeSelectableText !== selText) {
          clearSelectableSelection();
        }
        setSelectionState(selText, selectionTextValue(selText).length, 0);
      }
      openSelectableTextMenu(selText, ev.x, ev.y);
    } else {
      // Right-click (gap unit 9, audit #12): dispatch the hit view's
      // onContextMenu with the pointer position instead of firing
      // onPress — the menu consumer anchors on (x, y). It still
      // focuses the hit view (the unit-3 test pins this: a right-click
      // on a TextInput puts the caret at the end) but it never starts
      // a text drag-select and never fires onPress. Before this, a
      // right-click acted as a left-click. A view without
      // onContextMenu ignores the gesture entirely — except a
      // TextInput, which gets the default Cut/Copy/Paste menu
      // (clipboard fix 4a) when the app declares no onContextMenu
      // of its own.
      focusInstance(inst);
      textDrag = null;
      textDragSource = null;
      if (inst.props && inst.props.onContextMenu) {
        inst.props.onContextMenu({
          nativeEvent: { x: ev.x, y: ev.y, button: ev.button },
        });
      } else if (inst.type === "TextInput") {
        openTextContextMenu(inst, ev.x, ev.y);
      }
    }
  } else {
    // Read-only selection (fix 4d): a press on a selectable Text
    // starts a drag-select on it — the hit instance itself when it
    // is one, else the topmost selectable Text under the point (the
    // press may have resolved to a parent View). A Pressable or
    // TextInput hit wins over a selectable Text under it, so a row
    // tap still fires and an input still focuses. The press never
    // takes keyboard focus (the Terminal prompt keeps it) and never
    // arms a text drag — a press with no motion leaves a collapsed
    // caret, a drag extends the range. The previous read-only
    // selection (another Text) is retired first: one at a time. A
    // selectable Text with onPress keeps its tap below.
    let selText = null;
    if (isSelectableText(inst)) {
      selText = inst;
    } else if (inst.type !== "TextInput" && !(inst.props && inst.props.onPress)) {
      selText = selectableTextAtPoint(ev.x, ev.y);
    }
    if (selText && isLeftButton(ev)) {
      if (activeSelectableText && activeSelectableText !== selText) {
        clearSelectableSelection();
      }
      const off = offsetAtPoint(selText, ev.x, ev.y);
      textDragSource = null;
      textDrag = { inst: selText, anchor: off };
      setSelectionState(selText, off, off);
    } else {
      // The selection is read BEFORE focusInstance: focusing a
      // TextInput puts the caret at the end with no selection, which
      // would hide the range this press is supposed to drag.
      const preRange = inst.type === "TextInput" ? selectionRangeFor(inst) : null;
      const preCaret = inst.type === "TextInput" ? caretOffsetFor(inst) : 0;
      if (keepKeyboardFocus) {
        // Tap lands, field keeps focus (persist-taps above).
      } else if (blurKeyboard) {
        focusInstance(null);
      } else {
        focusInstance(inst);
      }
      if (inst.type === "TextInput" && isLeftButton(ev)) {
        // Left press on a TextInput starts a drag-select: the anchor is
        // the char under the pointer (click-to-place — a press with no
        // motion leaves the caret there, replacing the old tap-focus
        // behaviour that always put the caret at the end).
        const off = offsetAtPoint(inst, ev.x, ev.y);
        // Text drag (gap unit 16, audit #19): a press INSIDE a
        // non-collapsed selection arms a drag of the selected text
        // instead of collapsing it + drag-selecting. A secure (password)
        // input never arms — its contents are not shown, let alone
        // dragged (the clipboard rule, unit 2).
        const range = preRange;
        const secure = !!(inst.props && inst.props.secureTextEntry);
        if (
          !secure &&
          range.end > range.start &&
          off >= range.start &&
          off <= range.end
        ) {
          textDrag = null;
          textDragSource = {
            inst,
            text: textInputValue(inst).slice(range.start, range.end),
            start: range.start,
            end: range.end,
            pressX: ev.x,
            pressY: ev.y,
            dragging: false,
            handedOff: false,
          };
          // focusInstance collapsed the selection to the end above;
          // the dragged range stays highlighted while the drag is
          // armed (a click without motion keeps it — the arming
          // press must not collapse what it is about to drag).
          setSelectionState(
            inst,
            preCaret,
            preCaret === range.start ? range.end : range.start,
          );
        } else {
          textDragSource = null;
          textDrag = { inst, anchor: off };
          setSelectionState(inst, off, off);
        }
      } else {
        textDrag = null;
      }
    }
    if (isLeftButton(ev) && !suppressPress) beginPress(inst, ev);
    const responderClaimed =
      isLeftButton(ev) && !suppressPress && claimResponder(inst, ev, "start");
    if (inst.props && inst.props.onPress && !responderClaimed && !suppressPress) {
      // A press carries the modifiers held at the moment of the
      // click (gap unit 13) — Ctrl/Cmd-click and Shift-click in the
      // Files list read them here.
      inst.props.onPress(pressEventFor(inst, ev));
      // Pinpoint a stuck tap: if the loop wedges inside the navigation,
      // the "onPress returned" line never appears; if it wedges in the
      // flush (the go-live mount render), only that line appears.
      Sevyn.log("POINTER onPress returned nodeId " + ev.nodeId);
    }
  }
  // Force the state update out now (see handleKey) and present, so the
  // press result is visible on the very next frame.
  SevynReconciler.flushSyncWork();
  Sevyn.log("POINTER flush returned nodeId " + ev.nodeId);
  presentRoot();
}

// Status store for useSyncExternalStore. The snapshot is cached and
// only replaced (new object identity) when a push arrives, so the
// tray re-renders exactly when status changes. Re-rendering the tree
// with the identical element would be a React no-op (bailout), so the
// store — not a whole-tree update — is the status trigger.
let statusSnapshot = null;
const statusListeners = new Set();
function getStatusSnapshot() {
  if (!statusSnapshot) statusSnapshot = Sevyn.getStatus();
  return statusSnapshot;
}
function subscribeStatus(fn) {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

function handleStatus(ev) {
  // Status pushes arrive as {key, value}. Refresh the cached snapshot
  // (new identity) and notify subscribers; the tray re-renders through
  // useSyncExternalStore. (The host exposes a single onStatus handler,
  // owned by the renderer — the shell must not register its own.)
  statusSnapshot = Sevyn.getStatus();
  for (const fn of Array.from(statusListeners)) {
    try {
      fn();
    } catch (e) {
      Sevyn.log("status listener failed: " + (e && e.message ? e.message : String(e)));
    }
  }
  // Subscriber setStates are SyncLane; force them out now so the tray
  // shows the new status on the very next present.
  SevynReconciler.flushSyncWork();
  presentRoot();
}

// App store for useSyncExternalStore. The snapshot is {apps, running,
// lastEvent, seq} — replaced (new object identity) on every appd
// event, so the shell re-renders exactly when the app set or a
// running state changes. apps comes from Sevyn.listApps() (the host
// asks appd); running tracks LAUNCHED/STOPPED/CRASHED ids; lastEvent
// is the most recent parsed event, for the shell's "Starting…" logic.
let appsSnapshot = null;
const appsListeners = new Set();
// First-boot race (M9): appd seeds the registry before its socket is
// listening, so the shell's first listApps() can return [] while appd
// is still seeding. An empty snapshot must never be memoized —
// re-LIST on a short timer until appd answers with the real list,
// then replace the snapshot and notify so the shell re-renders with
// all apps. The shell mounts with the 15-app fallback meanwhile and
// corrects itself seconds later; first render is never blocked.
let appsRetryTimer = null;
function notifyAppsListeners() {
  for (const fn of Array.from(appsListeners)) {
    try {
      fn();
    } catch (e) {
      Sevyn.log("apps listener failed: " + (e && e.message ? e.message : String(e)));
    }
  }
  SevynReconciler.flushSyncWork();
  presentRoot();
}
// Re-LIST from appd and replace the snapshot, preserving the running
// set and last event. Returns true once the list is non-empty.
function refreshAppsSnapshot() {
  let apps = [];
  try {
    apps = Sevyn.listApps() || [];
  } catch (e) {
    apps = [];
  }
  // Diagnostic (icons PR #102): the dock showed 15 apps while
  // appd lists 16 — log what the shell's snapshot holds so the
  // next CI run pins the gap to the host, the bridge, or the shell.
  try {
    Sevyn.log(
      "apps snapshot " + apps.length + " apps: " + apps.map((a) => a.id).join(","),
    );
  } catch (e) {
    // Logging must never break the snapshot.
  }
  const prev = appsSnapshot;
  appsSnapshot = {
    apps,
    running: prev ? prev.running : [],
    lastEvent: prev ? prev.lastEvent : null,
    seq: prev ? prev.seq + 1 : 0,
  };
  if (!apps.length) return false;
  notifyAppsListeners();
  return true;
}
function scheduleAppsRetry() {
  if (appsRetryTimer) return;
  appsRetryTimer = setTimeout(() => {
    appsRetryTimer = null;
    // Another path (e.g. handleAppEvent's backstop) may already have
    // filled the snapshot — only keep retrying while it is empty.
    if (appsSnapshot && appsSnapshot.apps.length) return;
    if (!refreshAppsSnapshot()) scheduleAppsRetry();
  }, 1000);
}
function getAppsSnapshot() {
  if (!appsSnapshot) {
    appsSnapshot = { apps: [], running: [], lastEvent: null, seq: 0 };
    if (!refreshAppsSnapshot()) scheduleAppsRetry();
  }
  return appsSnapshot;
}
function subscribeApps(fn) {
  appsListeners.add(fn);
  return () => appsListeners.delete(fn);
}
function handleAppEvent(line) {
  // "EVENT <KIND> <id> [rest]" — the host owns the single onAppEvent
  // handler, like onStatus; the shell must not register its own.
  const parts = String(line).split(" ");
  const kind = parts[1] || "";
  const id = parts[2] || "";
  const prev = getAppsSnapshot();
  let { apps, running } = prev;
  // Backstop for the first-boot race (M9): if the snapshot is still
  // empty, appd was seeding when the shell first asked. Re-LIST on
  // any event kind — the first event after boot refreshes the dock
  // before the icons check runs.
  let backstopRefilled = false;
  if (!apps.length) {
    try {
      apps = Sevyn.listApps() || [];
      backstopRefilled = apps.length > 0;
    } catch (e) {
      apps = prev.apps;
    }
  }
  if (kind === "LAUNCHED") {
    if (!running.includes(id)) running = [...running, id];
  } else if (kind === "STOPPED" || kind === "CRASHED") {
    // "EVENT STOPPED <id> <exit> <remaining>" — remaining is the
    // instances of this id still running (multi-instance apps).
    // Keep the dock dot while any instance is alive; the field is
    // absent on old event lines, which behave as before (0). The
    // signal form carries an extra word ("EVENT STOPPED <id> signal
    // <n> <remaining>"), so the index depends on parts[3].
    const remIdx = parts[3] === "signal" ? 5 : 4;
    const remaining = parts.length > remIdx ? Number(parts[remIdx]) || 0 : 0;
    if (remaining <= 0) running = running.filter((r) => r !== id);
  } else if (kind === "INSTALLED" || kind === "UNINSTALLED") {
    try {
      apps = Sevyn.listApps() || [];
    } catch (e) {
      apps = prev.apps;
    }
  } else if (!backstopRefilled) {
    return; // Unknown event: no re-render (unless the backstop just filled the snapshot).
  }
  appsSnapshot = {
    apps,
    running,
    lastEvent: { kind, id },
    seq: prev.seq + 1,
  };
  notifyAppsListeners();
}

// Window state store for useSyncExternalStore. The snapshot is
// {maximized, fullscreen, active, topEdge} — an app's title bar
// shows ▢ or ❐ from maximized/fullscreen (either expanded state
// shows ❐) and dims the title + controls when !active. While
// fullscreen the window controls are hidden until the pointer goes
// to the top edge (topEdge — the S1 reveal); the revealed middle
// button exits fullscreen. The host reports changes via
// Sevyn.onWindowState (frame actions, Esc / reveal exits, and
// keyboard focus enter/leave); Sevyn.windowState ("normal" |
// "maximized") is the initial value for maximized. Active starts
// true: a newly launched window is the foreground window, and a
// Leave dims it; the host tracks the same initial value.
let windowStateSnapshot = null;
const windowStateListeners = new Set();
function getWindowStateSnapshot() {
  if (!windowStateSnapshot) {
    windowStateSnapshot = {
      maximized: Sevyn.windowState === "maximized",
      // Wave D: raw state + minimized ride the snapshot so
      // AppState can distinguish background (minimized) from
      // inactive (unfocused) on the event channel.
      state: typeof Sevyn.windowState === "string" ? Sevyn.windowState : "normal",
      minimized: Sevyn.windowState === "minimized",
      fullscreen: false,
      active: true,
      topEdge: false,
    };
  }
  return windowStateSnapshot;
}
function subscribeWindowState(fn) {
  installWindowStateChain();
  windowStateListeners.add(fn);
  return () => windowStateListeners.delete(fn);
}
// The host holds ONE onWindowState slot. The renderer needs it
// for this store, but apps register their own handler too
// (Falcon's fullscreen-exit sync) — a direct registration by
// either side overwrites the other. In the Fabric/Metro bundle
// render() never runs, so the store was never fed at all, and
// Falcon's own registration would have overwritten it anyway:
// the headerless traffic lights read a snapshot frozen at
// launch, so green maximized once and could never restore
// (Kevon GF65 2027-01-01). Chain instead, the onMenuPick
// pattern: wrap Sevyn.onWindowState so later app registrations
// are captured (last-wins, the host's single-slot semantics)
// while the one host slot dispatches to the store first, then
// the app handler. Installed from subscribeWindowState (first
// render, before app effects register) and from render() boot.
// An app that registered before either ran cannot be recovered
// — the host slot's previous handler is not readable — so
// subscribing early is the contract.
let windowStateChainInstalled = false;
let appWindowStateHandler = null;
function installWindowStateChain() {
  if (windowStateChainInstalled) return;
  if (typeof Sevyn === "undefined" || typeof Sevyn.onWindowState !== "function")
    return;
  try {
    const origFn = Sevyn.onWindowState;
    const orig = origFn.bind(Sevyn);
    const wrapper = (fn) => {
      if (typeof fn === "function") appWindowStateHandler = fn;
    };
    Sevyn.onWindowState = wrapper;
    if (Sevyn.onWindowState !== wrapper) {
      // Host object not patchable: feed the store directly. An
      // app registration can still overwrite it — logged, never
      // silent.
      Sevyn.log(
        "window state chain unavailable: host Sevyn object is not patchable",
      );
      orig(handleWindowState);
      windowStateChainInstalled = true;
      return;
    }
    orig((ev) => {
      handleWindowState(ev);
      if (appWindowStateHandler) {
        try {
          appWindowStateHandler(ev);
        } catch (e) {
          Sevyn.log(
            "app window state handler failed: " +
              (e && e.message ? e.message : String(e)),
          );
        }
      }
    });
    windowStateChainInstalled = true;
  } catch (e) {
    try {
      Sevyn.log(
        "window state chain install failed: " +
          (e && e.message ? e.message : String(e)),
      );
    } catch {}
  }
}
function handleWindowState(ev) {
  const maximized = !!(ev && ev.state === "maximized");
  const fullscreen = !!(ev && ev.fullscreen);
  // No active field (an older host, or a test mock) means active:
  // only an explicit false dims the title bar.
  const active = !ev || ev.active !== false;
  // No topEdge field (an older host, or a test mock) means the
  // controls are not revealed — same rule as active above.
  const topEdge = !!(ev && ev.topEdge);
  const prev = getWindowStateSnapshot();
  const state = ev && typeof ev.state === "string" ? ev.state : prev.state || "normal";
  const minimized = state === "minimized";
  if (
    prev.maximized === maximized &&
    prev.state === state &&
    prev.minimized === minimized &&
    prev.fullscreen === fullscreen &&
    prev.active === active &&
    prev.topEdge === topEdge
  )
    return;
  windowStateSnapshot = { maximized, state, minimized, fullscreen, active, topEdge };
  // Gap unit 18: regaining keyboard focus re-reports the
  // text-input flag — the host clears it on blur, and the renderer
  // is the only side that still knows a TextInput is focused.
  // Without this, a refocused window with a focused field would
  // keep snapping. The host dedups, so a re-report with no focused
  // field is a no-op on the bridge.
  if (active && !prev.active) notifyTextInputActive();
  for (const fn of Array.from(windowStateListeners)) {
    try {
      fn();
    } catch (e) {
      Sevyn.log(
        "window-state listener failed: " + (e && e.message ? e.message : String(e)),
      );
    }
  }
  SevynReconciler.flushSyncWork();
  presentRoot();
}
// Pointer-move subscribers. Move events
// arrive at pointer rate, so a listener must return true only when it
// changed state — the renderer re-presents only then, never once per
// motion event. The host forwards motion to the single onPointer
// handler (see handlePointer); the shell must not register its own.
const pointerMoveListeners = new Set();
function subscribePointerMove(fn) {
  pointerMoveListeners.add(fn);
  return () => pointerMoveListeners.delete(fn);
}
// Drag-and-drop subscribers (gap unit 15, audit #18). The host
// forwards Wayland data-device drag events through the single
// onDragDrop handler (see handleDragDrop): enter/motion/leave while
// another client's drag hovers this surface, drop with the file
// paths when it lands, dragend when a drag this client started
// finishes. A listener receives the event and returns true only when
// it changed state — the renderer re-presents only then, the same
// contract as the move/up listeners. handleDragDrop returns whether
// any listener consumed the event, which the host uses for the
// protocol replies (accept on enter, finish on drop).
const dragDropListeners = new Set();
function subscribeDragDrop(fn) {
  dragDropListeners.add(fn);
  return () => dragDropListeners.delete(fn);
}
function handleDragDrop(ev) {
  let consumed = false;
  for (const fn of Array.from(dragDropListeners)) {
    try {
      if (fn(ev) === true) consumed = true;
    } catch (e) {
      Sevyn.log("drag-drop listener failed: " + (e && e.message ? e.message : String(e)));
    }
  }
  if (consumed) {
    SevynReconciler.flushSyncWork();
    presentRoot();
  }
  return consumed;
}
// File drag handoff (gap unit 15, audit #18): start a Wayland DnD
// drag carrying the given absolute paths. The host returns false
// when there is no compositor drag to start (headless runs, or no
// data device); the caller then just ends its local drag session
// with no move. The optional label is the drag's display name
// ("photo.png" / "3 items") — the host paints it on the drag-icon
// surface, so the icon follows the cursor across windows.
function startFileDrag(paths, label) {
  if (typeof Sevyn.startFileDrag === "function") {
    try {
      return Sevyn.startFileDrag(paths, label) === true;
    } catch (e) {
      Sevyn.log("startFileDrag failed: " + (e && e.message ? e.message : String(e)));
    }
  }
  return false;
}

// Server drag (Genesis drag-start, pin 79f20e41): hand Genesis
// the payload while the press is held; Genesis owns the drag
// and serves the data to the drop target. Outcome events
// (drag-accepted/action/dropped/cancelled/finished) fan out to
// subscribers — the host slot is single-owner, so the renderer
// registers once and multiplexes. False when Genesis refuses
// (no press held, locked, another drag) or is unreachable; the
// caller falls back to the Wayland file drag.
const serverDragListeners = new Set();
let serverDragWired = false;
function subscribeServerDrag(fn) {
  serverDragListeners.add(fn);
  if (!serverDragWired && typeof Sevyn.onServerDragEvent === "function") {
    serverDragWired = true;
    Sevyn.onServerDragEvent((ev) => {
      for (const listener of Array.from(serverDragListeners)) {
        try {
          listener(ev);
        } catch (e) {
          Sevyn.log(
            "server-drag listener failed: " + (e && e.message ? e.message : String(e)),
          );
        }
      }
    });
  }
  return () => serverDragListeners.delete(fn);
}
function startServerDrag(items, actions) {
  if (typeof Sevyn.startServerDrag === "function") {
    try {
      return Sevyn.startServerDrag(items, actions) === true;
    } catch (e) {
      Sevyn.log("startServerDrag failed: " + (e && e.message ? e.message : String(e)));
    }
  }
  return false;
}

// Text drag handoff (gap unit 16, audit #19): start a Wayland DnD
// drag carrying the given text. The host returns false when there is
// no compositor drag to start (headless runs, or no data device);
// the caller then just ends its local drag session with no move.
function startTextDrag(text) {
  if (typeof Sevyn.startTextDrag === "function") {
    try {
      return Sevyn.startTextDrag(text) === true;
    } catch (e) {
      Sevyn.log("startTextDrag failed: " + (e && e.message ? e.message : String(e)));
    }
  }
  return false;
}

// Hand an in-flight text drag to the compositor (Wayland DnD): the
// source stops owning the gesture and the dragend event ends the
// session (the source deletes its selection only on a MOVE drop).
// False from startTextDrag (headless, no data device) ends the
// session at once — there is no drag to finish.
function handOffTextDrag(s) {
  const started = startTextDrag(s.text);
  s.handedOff = true;
  textDropCaret = null;
  if (!started) textDragSource = null;
}

// Commit a local (same-window) text drop: insert the dragged text at
// the drop caret, delete it from the source (a move — the local path
// is always a move, the same input or another one in this window).
// Dropping back inside the dragged range is a no-op. Returns true
// when text was inserted. Contents are never logged — only the
// length (clipboard rule, unit 2).
function commitLocalTextDrop(s, x, y) {
  const target = textInputAtPoint(x, y);
  textDropCaret = null;
  if (!target) return false; // cancelled over empty space
  const off = offsetAtPoint(target, x, y);
  if (target === s.inst && off >= s.start && off <= s.end) return false;
  if (target === s.inst) {
    let dropOff = off;
    if (off > s.end) dropOff = off - (s.end - s.start);
    // One mutation, not two: a controlled input's props only update
    // on re-render, so a delete followed by an insert would read the
    // pre-delete value for the insert and duplicate the word.
    const text = stripNewlinesFor(target, s.text);
    const value = textInputValue(s.inst);
    const afterDelete = value.slice(0, s.start) + value.slice(s.end);
    const next = afterDelete.slice(0, dropOff) + text + afterDelete.slice(dropOff);
    const caret = applyInputValue(s.inst, next, dropOff + text.length);
    Sevyn.log("TEXT drop inserted " + (caret - dropOff) + " chars");
  } else {
    const caret = replaceRange(target, off, off, s.text);
    replaceRange(s.inst, s.start, s.end, "");
    Sevyn.log("TEXT drop inserted " + (caret - off) + " chars");
  }
  return true;
}

// True while an incoming drag offering text is over this surface
// (set on enter, cleared on leave/drop/dragend) — motion carries no
// MIME list, so the enter has to remember it.
let incomingTextDrag = false;

// The renderer's own drag-drop listener (gap unit 16): incoming
// text drags from another client. It participates in the same
// consumed contract as the app hooks — true on enter accepts the
// offer (the host checks the MIME too), true on drop means the text
// landed. The file-drag hook ignores text offers (it checks for its
// own MIME), so the two listeners never fight over an event.
function handleTextDragDrop(ev) {
  // The end of a drag this client started. Delete the source
  // selection only on a MOVE drop — a copy (or an unknown action)
  // leaves the source text in place, the safe default.
  if (ev.type === "dragend") {
    const s = textDragSource;
    if (!s || !s.handedOff) return false;
    textDragSource = null;
    textDropCaret = null;
    if (ev.dropped === true && ev.action === "move") {
      replaceRange(s.inst, s.start, s.end, "");
      Sevyn.log("TEXT drag source cleared " + (s.end - s.start) + " chars");
    }
    return true;
  }
  if (ev.type === "enter" || ev.type === "motion") {
    // Motion carries no MIME list (enter does) — the enter already
    // recorded that this drag offers text, so motion only tracks the
    // caret.
    if (ev.type === "enter") {
      if (!hasTextMime(ev.mimes)) return false;
      textDropCaret = null;
      incomingTextDrag = true;
    }
    if (!incomingTextDrag) return false;
    const target = textInputAtPoint(ev.x, ev.y);
    if (!target) {
      textDropCaret = null;
      return ev.type === "enter";
    }
    const off = offsetAtPoint(target, ev.x, ev.y);
    if (!textDropCaret || textDropCaret.inst !== target || textDropCaret.offset !== off) {
      textDropCaret = { inst: target, offset: off };
      return true;
    }
    return ev.type === "enter";
  }
  if (ev.type === "leave") {
    incomingTextDrag = false;
    textDropCaret = null;
    return false;
  }
  if (ev.type === "drop") {
    incomingTextDrag = false;
    textDropCaret = null;
    const text = typeof ev.text === "string" ? ev.text : "";
    if (text === "") return false;
    const target = textInputAtPoint(ev.x, ev.y);
    if (!target) return false;
    const off = offsetAtPoint(target, ev.x, ev.y);
    const caret = replaceRange(target, off, off, text);
    focusInstance(target);
    Sevyn.log("TEXT drop inserted " + (caret - off) + " chars");
    return true;
  }
  return false;
}

// Pointer-up subscribers. Release (and pointer-leave, which ends a
// drag off-surface) notifies here; a listener returns true only when
// it changed state — the renderer re-presents only then, the same
// contract as the move listeners. The host forwards the release to
// the single onPointer handler (see handlePointer); the shell must
// not register its own.
const pointerUpListeners = new Set();
function subscribePointerUp(fn) {
  pointerUpListeners.add(fn);
  return () => pointerUpListeners.delete(fn);
}

// Surface-size store for useSyncExternalStore. The snapshot is cached
// and only replaced (new object identity) when the host reports a
// resize — the resize handler re-presents but does not re-render
// React, so without this the dock would keep its old tile size after
// a resize. Refreshed on first mount in render().
let surfaceSizeSnapshot = { width: rootWidth, height: rootHeight };
const surfaceSizeListeners = new Set();
function getSurfaceSizeSnapshot() {
  return surfaceSizeSnapshot;
}
function subscribeSurfaceSize(fn) {
  surfaceSizeListeners.add(fn);
  return () => surfaceSizeListeners.delete(fn);
}

// ------------------------------------------------------------- host config
const hostConfig = {
  isPrimaryRenderer: true,
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,

  // The reconciler reads these once at init; the host's own
  // default-lane value is 32 (see DEFAULT_PRIORITY above).
  getCurrentUpdatePriority() {
    return currentUpdatePriority;
  },
  setCurrentUpdatePriority(priority) {
    currentUpdatePriority = priority;
  },
  resolveUpdatePriority() {
    return currentUpdatePriority;
  },
  // Event time/type: no DOM event system; updates are stamped with the
  // wall clock. resolveEventType returns null (no event in flight).
  resolveEventTimeStamp() {
    return Date.now();
  },
  resolveEventType() {
    return null;
  },
  // Scheduler bookkeeping hooks; no-ops for this renderer.
  trackSchedulerEvent() {},
  shouldAttemptEagerTransition() {
    return false;
  },
  warnsIfNotActing: false,
  supportsMicrotasks: true,
  scheduleMicrotask(fn) {
    if (typeof queueMicrotask === "function") queueMicrotask(fn);
    else Promise.resolve().then(fn);
  },

  getRootHostContext() {
    return {};
  },
  getChildHostContext(parentHostContext) {
    return parentHostContext;
  },
  getPublicInstance(instance) {
    return instance;
  },
  getInstanceFromNode(node) {
    return node;
  },
  beforeActiveInstanceBlur() {},
  afterActiveInstanceBlur() {},
  preparePortalMount() {},

  prepareForCommit() {
    return null;
  },
  resetAfterCommit(container) {
    presentRoot();
  },

  createInstance(type, props, rootContainerInstance, hostContext, internalHandle) {
    const inst = makeInstance(type, props);
    noteHoverInterest(inst);
    applyStyleToNode(inst);
    if (type === "Text") installTextMeasure(inst);
    if (type === "Image") installImageMeasure(inst);
    if (type === "TextInput") installTextInputMeasure(inst);
    return inst;
  },
  createTextInstance(text, rootContainerInstance, hostContext, internalHandle) {
    const inst = makeInstance("#text", {});
    inst.text = text;
    installTextMeasure(inst);
    return inst;
  },
  appendInitialChild(parentInstance, child) {
    detachFromParent(child);
    parentInstance.children.push(child);
    child.parent = parentInstance;
  },
  finalizeInitialChildren(instance, type, props, hostContext) {
    // autoFocus takes effect on mount (gap unit 5): returning true
    // runs commitMount, which focuses the input. A find field
    // mounting while the note is focused takes focus this way; the
    // presentRoot branch still covers the nothing-focused case
    // (Terminal prompt, Browser address bar — the bar remounts
    // mid-session on Ctrl+L, so commitMount also applies its
    // `selection` prop after focusing; see commitMount).
    return type === "TextInput" && !!(props && props.autoFocus);
  },
  // NOTE: react-reconciler 0.34 has NO prepareUpdate / updatePayload —
  // updateHostComponent marks a host fiber for update whenever
  // memoizedProps !== newProps (reference inequality), and commitUpdate
  // then receives (instance, type, oldProps, newProps, handle) with no
  // payload. A prepareUpdate entry here would simply never be called.
  // (This cost a real bug: the old 6-arg commitUpdate read the Fiber
  // as nextProps and wiped every style to {} on the first re-render.)
  shouldSetTextContent(type, props) {
    return false;
  },

  appendChild(parentInstance, child) {
    layoutDirty = true;
    detachFromParent(child);
    parentInstance.children.push(child);
    child.parent = parentInstance;
  },
  appendChildToContainer(container, child) {
    layoutDirty = true;
    detachFromParent(child);
    container.children.push(child);
    child.parent = null;
  },
  insertBefore(parentInstance, child, beforeChild) {
    layoutDirty = true;
    detachFromParent(child);
    const i = parentInstance.children.indexOf(beforeChild);
    if (i >= 0) parentInstance.children.splice(i, 0, child);
    else parentInstance.children.push(child);
    child.parent = parentInstance;
  },
  insertInContainerBefore(container, child, beforeChild) {
    layoutDirty = true;
    detachFromParent(child);
    const i = container.children.indexOf(beforeChild);
    if (i >= 0) container.children.splice(i, 0, child);
    else container.children.push(child);
    child.parent = null;
  },
  removeChild(parentInstance, child) {
    layoutDirty = true;
    const i = parentInstance.children.indexOf(child);
    if (i >= 0) parentInstance.children.splice(i, 1);
    child.parent = null;
    freeSubtree(child);
  },
  removeChildFromContainer(container, child) {
    layoutDirty = true;
    const i = container.children.indexOf(child);
    if (i >= 0) container.children.splice(i, 1);
    child.parent = null;
    freeSubtree(child);
  },

  commitTextUpdate(textInstance, oldText, newText) {
    layoutDirty = true;
    textInstance.text = newText;
  },
  commitMount(instance, type, props, internalInstanceHandle) {
    // autoFocus on mount (gap unit 5 — see finalizeInitialChildren).
    // focusInstance puts the caret at the end of the value with no
    // selection: an empty find field starts at 0, a note opened
    // fresh starts at the end.
    if (type === "TextInput" && props && props.autoFocus) {
      focusInstance(instance);
      // A `selection` prop present at mount wins over that
      // default: without this, a remount with a selection (the
      // Browser address bar's Ctrl+L select-all, which remounts
      // the field with {start: 0, end: value.length}) silently
      // drops the selection — applySelectionProp only ran in
      // commitUpdate, never on a fresh mount. The key is cleared
      // first because the mount sequence already applied it once
      // (commitUpdate in the mutation phase) and presentRoot's
      // focus then collapsed it — the keyed dedup would make this
      // re-apply a no-op. Clearing is mount-only: the key still
      // guards later renders against dragging the caret back to a
      // stale pair (see applySelectionProp).
      instance.lastAppliedSelection = null;
      applySelectionProp(instance);
    }
  },
  commitUpdate(instance, type, prevProps, nextProps, internalInstanceHandle) {
    instance.props = nextProps;
    noteHoverInterest(instance);
    warnUnimplementedProps(instance);
    applyStyleToNode(instance);
    // A value change must re-measure the input: re-installing the
    // measure function marks the Yoga node dirty, so the next layout
    // reads the new value (style re-application alone may not dirty
    // it when the style itself is unchanged).
    if (type === "TextInput") {
      installTextInputMeasure(instance);
      // Controlled selection (gap unit 5): apply a changed
      // `selection` prop through the unit-3 model. Props are already
      // the new ones, so onSelectionChange fires with the new
      // handler and a range the app just asked for.
      applySelectionProp(instance);
    }
  },

  hideInstance(instance) {
    layoutDirty = true;
    instance.hidden = true;
  },
  hideTextInstance(textInstance) {
    textInstance.hidden = true;
  },
  unhideInstance(instance, props) {
    layoutDirty = true;
    instance.hidden = false;
  },
  unhideTextInstance(textInstance, text) {
    textInstance.hidden = false;
  },
  clearContainer(container) {
    layoutDirty = true;
    for (const c of container.children) freeSubtree(c);
    container.children = [];
  },
  detachDeletedInstance(node) {
    if (node.yogaId != null) {
      Sevyn.yogaFreeNode(node.yogaId);
      instancesByYogaId.delete(node.yogaId);
    }
    // A deleted node cannot stay focused — otherwise a tree swap
    // leaves focus pointing at a dead instance and autoFocus never
    // engages for the new tree. The same for the active read-only
    // selection (fix 4d): a deleted Text cannot own the Ctrl+C chord.
    if (focusedInstance === node) {
      focusedInstance = null;
      notifyTextInputActive();
    }
    if (activeSelectableText === node) activeSelectableText = null;
    if (pressedInstance === node) {
      pressedInstance = null;
      pressInside = false;
      cancelLongPress();
    }
    hoveredInstances.delete(node);
  },

  scheduleTimeout(fn, delay) {
    return setTimeout(fn, delay);
  },
  cancelTimeout(id) {
    clearTimeout(id);
  },
  noTimeout: -1,

  // React 19 reads these for the commit phase; a no-op is correct here
  // (the host presents synchronously in resetAfterCommit).
  requestPostPaintCallback() {},
};

const SevynReconciler = Reconciler(hostConfig);

// ------------------------------------------------------------------- API
// Render a React element into the host. The root is a Yoga node sized to
// the surface; the shell calls this once with <Shell />.
function render(element, options) {
  const opts = options || {};
  rootWidth = opts.width || 1024;
  rootHeight = opts.height || 768;
  backgroundColor = opts.backgroundColor || "#0b0b0f";
  surfaceSizeSnapshot = { width: rootWidth, height: rootHeight };
  lastNonEmptyOps = null;

  rootContainer = {
    type: "#root",
    props: {},
    yogaId: Sevyn.yogaCreateNode(),
    children: [],
    parent: null,
    text: "",
    hidden: false,
    scrollX: 0,
    scrollY: 0,
    contentWidth: 0,
    contentHeight: 0,
  };
  instancesByYogaId.set(rootContainer.yogaId, rootContainer);
  Sevyn.yogaSetStyle(rootContainer.yogaId, {
    width: rootWidth,
    height: rootHeight,
    flexDirection: "column",
  });

  Sevyn.onPointer(handlePointer);
  Sevyn.onKey(handleKey);
  Sevyn.onStatus(handleStatus);
  // Menu picks (clipboard fix 4a): chain the host's single
  // onMenuPick / onMenuDismiss slots so the renderer's text menu
  // and the app's own menus share them (installMenuPickChain).
  // Renderer-owned menus (fix 4d): chain the single onMenuPick /
  // onMenuDismiss slot so the selectable-Text Copy menu (and fix
  // 4a's TextInput menu after it) routes picks without overwriting
  // the shell/app handlers registered later. A failed install only
  // disables the renderer menus — boot continues.
  installMenuPickChain();
  if (typeof Sevyn.onDragDrop === "function") Sevyn.onDragDrop(handleDragDrop);
  // The renderer's own text-drag listener joins the same fan-out
  // handleDragDrop runs (the host holds ONE drag-drop handler, so a
  // second onDragDrop call would overwrite the file-drag hook). The
  // Set dedupes, so re-rendering re-subscribes the same function.
  subscribeDragDrop(handleTextDragDrop);
  if (typeof Sevyn.onScroll === "function") Sevyn.onScroll(scrollAt);
  if (typeof Sevyn.onAppEvent === "function") Sevyn.onAppEvent(handleAppEvent);
  installWindowStateChain();
  // M9 surface resize: the host resized the painters already; re-size
  // the root Yoga node and re-present at the new size. The event
  // carries the new size (Sevyn.width/height are updated too).
  if (typeof Sevyn.onWindowResize === "function") {
    Sevyn.onWindowResize((ev) => {
      const w = ev && ev.width ? ev.width : rootWidth;
      const h = ev && ev.height ? ev.height : rootHeight;
      if (w === rootWidth && h === rootHeight) return;
      rootWidth = w;
      rootHeight = h;
      layoutDirty = true;
      surfaceSizeSnapshot = { width: w, height: h };
      for (const fn of Array.from(surfaceSizeListeners)) {
        try {
          fn();
        } catch (e) {
          Sevyn.log(
            "surface-size listener failed: " + (e && e.message ? e.message : String(e)),
          );
        }
      }
      if (rootContainer) {
        Sevyn.yogaSetStyle(rootContainer.yogaId, {
          width: rootWidth,
          height: rootHeight,
          flexDirection: "column",
        });
      }
      SevynReconciler.flushSyncWork();
      presentRoot();
    });
  }

  // NOTE: the onUncaughtError handler must log — a no-op here would
  // silently swallow render throws and mount an empty tree. Log the
  // stack too: on-device the message alone rarely names the thrower
  // (e.g. a missing native global referenced by a real-RN module).
  const onUncaughtError = (error) => {
    Sevyn.log(
      "render error: " +
        (error && error.message ? error.message : String(error)) +
        (error && error.stack ? "\n" + error.stack : ""),
    );
  };
  // onCaughtError MUST be a function, not null: the reconciler calls
  // it unconditionally when an error boundary catches (logCaughtError
  // in react-reconciler), so a null here crashes the host the moment
  // any boundary catches anything — the boundary would be worse
  // than useless. Same for onRecoverableError, which the reconciler
  // calls for recoverable errors. Both just log; the boundary itself
  // renders the fallback.
  const onCaughtError = (error, errorInfo) => {
    Sevyn.log(
      "render error (caught): " +
        (error && error.message ? error.message : String(error)) +
        (errorInfo && errorInfo.componentStack ? "\n" + errorInfo.componentStack : "") +
        (error && error.stack ? "\n" + error.stack : ""),
    );
  };
  const root = SevynReconciler.createContainer(
    rootContainer,
    0,
    null,
    false,
    null,
    "",
    onUncaughtError,
    onCaughtError,
    onCaughtError,
  );
  currentRoot = root;
  currentElement = element;
  // updateContainerSync requests the Sync lane, but the reconciler
  // still flushes through the Scheduler (microtask) in this build — so
  // a mount would not present in the same tick. The shell is a sync
  // renderer: force the flush here. (State updates from event handlers
  // flush the same way via the host's drainMicrotasks after each event.)
  SevynReconciler.updateContainerSync(element, root, null, () => {
    Sevyn.log("shell mounted");
  });
  SevynReconciler.flushSyncWork();
  return root;
}

// Re-render into the existing root (shell updates / tests).
function update(element) {
  if (!currentRoot) return render(element);
  currentElement = element;
  SevynReconciler.updateContainerSync(element, currentRoot, null, null);
  SevynReconciler.flushSyncWork();
  return currentRoot;
}

// Unmount the tree (frees Yoga nodes via detachDeletedInstance).
function unmount() {
  if (!currentRoot) return;
  // Clear first: the unmount commit presents empty, and it must
  // stay empty (closing an app blanks its surface, as before) —
  // not re-present the last frame.
  lastNonEmptyOps = null;
  SevynReconciler.updateContainerSync(null, currentRoot, null, null);
  SevynReconciler.flushSyncWork();
  focusedInstance = null;
  notifyTextInputActive();
  activeSelectableText = null;
  if (rootContainer && rootContainer.yogaId != null) {
    Sevyn.yogaFreeNode(rootContainer.yogaId);
    instancesByYogaId.delete(rootContainer.yogaId);
  }
  paperInstancesByTag.clear();
  currentRoot = null;
  rootContainer = null;
  currentElement = null;
}

// ScrollView imperative API (called through refs from the shell).
// Dispatch the RN onScroll event after any offset change (user
// gesture via scrollAt, or programmatic scrollBy/scrollTo):
// virtualized lists window from these events, and pagination /
// viewability depend on them. Previously the reconciler never
// fired onScroll, so a windowed list could not follow scrolling.
// One RN scroll event (onScroll and the drag/momentum lifecycle
// share the nativeEvent shape). axisOffset, when given, replaces
// the scroll-axis component of contentOffset — onScrollBeginDrag
// reports where the gesture started, not where it landed.
function emitScrollEvent(instance, propName, axisOffset) {
  const handler = instance.props && instance.props[propName];
  if (typeof handler !== "function") return;
  const l = Sevyn.yogaGetLayout(instance.yogaId);
  const contentOffset = { x: instance.scrollX, y: instance.scrollY };
  if (axisOffset != null) {
    if (isHorizontalScrollView(instance)) contentOffset.x = axisOffset;
    else contentOffset.y = axisOffset;
  }
  handler({
    nativeEvent: {
      contentOffset,
      contentSize: {
        width: instance.contentWidth,
        height: instance.contentHeight,
      },
      layoutMeasurement: { width: l.width, height: l.height },
    },
  });
}

function emitScroll(instance) {
  emitScrollEvent(instance, "onScroll");
}

// Max scroll offsets for a scroll container: a ScrollView clamps
// against its content extent; a multiline TextInput against its
// wrapped content (fresh metrics, so a value change since the
// last paint cannot clamp against a stale height). Null for
// anything that does not scroll.
function maxScrollFor(instance) {
  if (!instance) return null;
  const l = Sevyn.yogaGetLayout(instance.yogaId);
  if (instance.type === "ScrollView") {
    return {
      x: Math.max(0, instance.contentWidth - l.width),
      y: Math.max(0, instance.contentHeight - l.height),
    };
  }
  if (isMultilineInput(instance)) {
    const ml = multilineTextMetrics(instance, l.width, l.height);
    instance.contentWidth = l.width;
    instance.contentHeight = ml.contentH + ml.padT + ml.padB;
    return { x: 0, y: ml.maxOffset };
  }
  return null;
}

// --- Scroll physics (Track A): momentum glide + refresh spring ---
// A gesture burst (wheel/trackpad deltas) tracks velocity; 90ms
// after the last delta the drag ends and momentum glides the
// offset to its resting point (projected through
// decelerationRate, snapped when snap props apply, sprung back
// from edge overscroll when bounces). Frames run on 16ms timers;
// _flushScrollPhysics runs the same steps synchronously so tests
// are deterministic. A new gesture or programmatic scroll
// cancels the glide.
function cancelScrollPhysics(instance) {
  const phys = instance._scrollPhysics;
  if (phys) {
    if (phys.timer) clearTimeout(phys.timer);
    if (phys.frameTimer) clearTimeout(phys.frameTimer);
    instance._scrollPhysics = null;
  }
  instance._physicsOverscroll = false;
}
function scheduleRefreshSpring(instance) {
  if (instance._refreshSpringTimer) clearTimeout(instance._refreshSpringTimer);
  instance._refreshSpringTimer = setTimeout(() => {
    instance._refreshSpringTimer = null;
    stepRefreshSpring(instance, false);
  }, 90);
}
function stepRefreshSpring(instance, synchronous) {
  const rc = refreshControlProps(instance);
  if (rc && rc.refreshing) {
    // Hold the header while refreshing. The paint pass watches
    // the refreshing -> false transition and schedules the
    // spring then (no polling timer to leak).
    return;
  }
  let guard = 0;
  const step = () => {
    const pull = instance._refreshPull || 0;
    if (pull <= 0.5) {
      instance._refreshPull = 0;
      instance._refreshFired = false;
      presentRoot();
      return;
    }
    instance._refreshPull = pull * 0.65;
    presentRoot();
    if (synchronous) {
      if (++guard < 100) step();
    } else {
      instance._refreshSpringTimer = setTimeout(step, 16);
    }
  };
  step();
}
function settleScrollMomentum(instance, synchronous) {
  const phys = instance._scrollPhysics;
  if (!phys || phys.phase !== "burst") return;
  phys.phase = "momentum";
  if (phys.timer) clearTimeout(phys.timer);
  const horizontal = isHorizontalScrollView(instance);
  const max = maxScrollFor(instance);
  const maxOffset = horizontal ? max.x : max.y;
  const l = Sevyn.yogaGetLayout(instance.yogaId);
  const viewport = horizontal ? l.width : l.height;
  const offset = horizontal ? instance.scrollX : instance.scrollY;
  const p = instance.props || {};
  emitScrollEvent(instance, "onScrollEndDrag");
  emitScrollEvent(instance, "onMomentumScrollBegin");
  const projected = momentumProjectedOffset(offset, phys.velocity, p.decelerationRate);
  const clampedProjected = Math.max(
    offset - viewport,
    Math.min(offset + viewport, projected),
  );
  let target = snapScrollOffset(clampedProjected, {
    pagingEnabled: p.pagingEnabled,
    snapToInterval: p.snapToInterval,
    snapToOffsets: p.snapToOffsets,
    snapToStart: p.snapToStart,
    snapToEnd: p.snapToEnd,
    snapToAlignment: p.snapToAlignment,
    viewport,
    maxOffset,
    fromOffset: phys.startOffset,
    delta: phys.totalDelta,
  });
  target = Math.max(0, Math.min(maxOffset, target));
  const hasSnap = !!(
    p.pagingEnabled ||
    p.snapToInterval ||
    (Array.isArray(p.snapToOffsets) && p.snapToOffsets.length)
  );
  if (!hasSnap && Math.abs(phys.velocity) < 0.05 && !instance._physicsOverscroll)
    target = Math.max(0, Math.min(maxOffset, offset));
  // Glide time constant from decelerationRate: fast settles
  // quickly, normal glides.
  const rate = decelerationRateValue(p.decelerationRate);
  const tau = Math.max(40, Math.min(400, 0.24 / -Math.log(rate) / 10));
  let guard = 0;
  const finish = () => {
    if (horizontal) instance.scrollX = target;
    else instance.scrollY = target;
    instance._physicsOverscroll = false;
    instance._scrollPhysics = null;
    presentRoot();
    emitScroll(instance);
    emitScrollEvent(instance, "onMomentumScrollEnd");
  };
  const step = () => {
    const current = horizontal ? instance.scrollX : instance.scrollY;
    const remaining = target - current;
    if (Math.abs(remaining) < 0.5 || ++guard > 240) {
      finish();
      return;
    }
    const next = current + remaining * (1 - Math.exp(-16 / tau));
    if (horizontal) instance.scrollX = next;
    else instance.scrollY = next;
    presentRoot();
    emitScroll(instance);
    if (synchronous) step();
    else phys.frameTimer = setTimeout(step, 16);
  };
  step();
}
function flushScrollPhysics(instance) {
  const targets = instance
    ? [instance]
    : Array.from(instancesByYogaId.values()).filter(
        (inst) => inst._scrollPhysics || (inst._refreshPull || 0) > 0,
      );
  for (const inst of targets) {
    if (inst._refreshSpringTimer) {
      clearTimeout(inst._refreshSpringTimer);
      inst._refreshSpringTimer = null;
    }
    if (inst._scrollPhysics) settleScrollMomentum(inst, true);
    if ((inst._refreshPull || 0) > 0) stepRefreshSpring(inst, true);
  }
}

// Move a scroll container by (dx, dy) on its scroll axis. A user
// gesture on a ScrollView runs the burst/momentum physics
// above; a programmatic scrollBy snaps immediately and fires
// onScroll only; a multiline TextInput keeps the discrete path.
function scrollByGesture(instance, dx, dy, gesture) {
  // scrollEnabled={false} (Wave A): the user gesture does not
  // scroll (programmatic scrollTo/scrollBy still do, as in RN).
  if (
    gesture &&
    instance.type === "ScrollView" &&
    instance.props &&
    instance.props.scrollEnabled === false
  )
    return;
  // keyboardDismissMode (Wave A): "on-drag"/"interactive" blur
  // the focused field when a scroll gesture starts ("interactive"
  // has no drag-tracking surface on desktop, so it dismisses at
  // gesture start like on-drag — named limit).
  if (
    gesture &&
    instance.type === "ScrollView" &&
    instance.props &&
    (instance.props.keyboardDismissMode === "on-drag" ||
      instance.props.keyboardDismissMode === "interactive") &&
    focusedInstance &&
    focusedInstance.type === "TextInput" &&
    (dx || dy)
  ) {
    focusInstance(null);
  }
  // Pull-to-refresh: a user gesture pulling down at the top of
  // a vertical ScrollView with a refreshControl accumulates
  // raw pull (painted with rubber-band resistance); crossing
  // the threshold fires onRefresh once. Pulling back up reduces
  // the pull; going idle springs it closed (or holds while
  // refreshing, then springs when refreshing ends).
  if (
    gesture &&
    instance.type === "ScrollView" &&
    !isHorizontalScrollView(instance) &&
    instance.scrollY <= 0 &&
    dy !== 0
  ) {
    const rc = refreshControlProps(instance);
    if (rc && rc.enabled !== false && !rc.refreshing) {
      if (dy < 0) {
        cancelScrollPhysics(instance);
        instance._refreshPull = (instance._refreshPull || 0) + -dy;
        if (instance._refreshPull >= REFRESH_PULL_THRESHOLD && !instance._refreshFired) {
          instance._refreshFired = true;
          if (rc.onRefresh) rc.onRefresh();
        }
        presentRoot();
        scheduleRefreshSpring(instance);
        return;
      }
      if ((instance._refreshPull || 0) > 0) {
        instance._refreshPull = Math.max(0, instance._refreshPull - dy);
        if (instance._refreshPull === 0) instance._refreshFired = false;
        presentRoot();
        scheduleRefreshSpring(instance);
        return;
      }
    }
  }
  const max = maxScrollFor(instance);
  if (!max) return;
  const horizontal = isHorizontalScrollView(instance);
  const delta = horizontal ? dx : dy;
  const maxOffset = horizontal ? max.x : max.y;
  const start = horizontal ? instance.scrollX : instance.scrollY;
  const p = instance.props || {};
  if (gesture && instance.type === "ScrollView" && delta) {
    // Burst path: raw delta now, momentum at idle.
    let phys = instance._scrollPhysics;
    const now = Date.now();
    if (!phys || phys.phase !== "burst") {
      cancelScrollPhysics(instance);
      phys = {
        phase: "burst",
        startOffset: Math.max(0, Math.min(maxOffset, start)),
        totalDelta: 0,
        velocity: 0, // one delta carries no velocity; the burst builds it
        lastT: now,
        timer: null,
        frameTimer: null,
      };
      instance._scrollPhysics = phys;
      emitScrollEvent(instance, "onScrollBeginDrag", phys.startOffset);
    } else {
      const dt = Math.max(16, now - phys.lastT);
      const sample = delta / dt;
      phys.velocity = phys.velocity * 0.6 + sample * 0.4;
      phys.lastT = now;
    }
    phys.totalDelta += delta;
    let next = start + delta;
    const bounces = p.bounces !== false;
    if (next < 0 || next > maxOffset) {
      if (bounces) {
        const edge = next < 0 ? 0 : maxOffset;
        const over = next - edge;
        next = edge + Math.sign(over) * Math.min(60, Math.abs(over) * 0.35);
        instance._physicsOverscroll = true;
      } else {
        next = Math.max(0, Math.min(maxOffset, next));
      }
    }
    if (horizontal) instance.scrollX = next;
    else instance.scrollY = next;
    presentRoot();
    emitScroll(instance);
    if (phys.timer) clearTimeout(phys.timer);
    phys.timer = setTimeout(() => settleScrollMomentum(instance, false), 90);
    return;
  }
  let next = Math.max(0, Math.min(maxOffset, start + delta));
  if (instance.type === "ScrollView" && delta) {
    const l = Sevyn.yogaGetLayout(instance.yogaId);
    next = snapScrollOffset(next, {
      pagingEnabled: p.pagingEnabled,
      snapToInterval: p.snapToInterval,
      snapToOffsets: p.snapToOffsets,
      snapToStart: p.snapToStart,
      snapToEnd: p.snapToEnd,
      snapToAlignment: p.snapToAlignment,
      viewport: horizontal ? l.width : l.height,
      maxOffset,
      fromOffset: start,
      delta,
    });
  }
  if (horizontal) instance.scrollX = next;
  else instance.scrollY = next;
  presentRoot();
  emitScroll(instance);
}

function scrollBy(instance, dx, dy) {
  scrollByGesture(instance, dx, dy, false);
}

// Programmatic scroll to an exact offset: clamped, never snapped
// and no drag/momentum lifecycle, as in RN.
function scrollTo(instance, x, y) {
  const max = maxScrollFor(instance);
  if (!max) return;
  cancelScrollPhysics(instance);
  if (isHorizontalScrollView(instance)) {
    instance.scrollX = Math.max(0, Math.min(max.x, x));
  } else {
    instance.scrollY = Math.max(0, Math.min(max.y, y));
  }
  presentRoot();
  emitScroll(instance);
}

// Scroll the innermost scroll container containing (ev.x, ev.y) —
// a ScrollView, or a multiline TextInput scrolling its own text
// (Notes scroll layer 2: scrollAt only knew ScrollViews, so the
// wheel over a note went nowhere). Also the headless driver's way
// to reach below-the-fold controls (Tokrah's Go Live screen flexes
// its preview with the viewport, so its Start button is always
// below the fold). Walk mirrors emitInstance's coordinate math;
// the last (topmost) match wins.
function scrollAt(ev) {
  if (!rootContainer) return;
  // Collect every scroll container containing the point, outermost
  // first. The gesture goes to the INNERMOST one that can actually
  // move in the requested direction: a nested scroller whose
  // content fits (Tokrah's Go Live screen has a 740x549 nested
  // ScrollView under the point) or that already sits at its edge
  // must not swallow the gesture — it bubbles to the outer
  // scroller that can scroll. If none can move, the innermost
  // still gets the (no-op) event.
  const candidates = [];
  function walk(inst, ox, oy) {
    if (inst.hidden) return;
    const l = Sevyn.yogaGetLayout(inst.yogaId);
    const x = ox + l.x;
    const y = oy + l.y;
    if (ev.x < x || ev.y < y || ev.x >= x + l.width || ev.y >= y + l.height) return;
    if (inst.type === "ScrollView") {
      if (pointerEventsAllow(inst, true)) candidates.push(inst);
      const horizontal = isHorizontalScrollView(inst);
      const dx = horizontal ? -inst.scrollX : 0;
      const dy = horizontal ? 0 : -inst.scrollY;
      for (const c of inst.children) walk(c, x + dx, y + dy);
    } else {
      if (isMultilineInput(inst)) candidates.push(inst);
      for (const c of inst.children) walk(c, x, y);
    }
  }
  for (const c of rootContainer.children) walk(c, 0, 0);
  if (!candidates.length) return;
  const dx = ev.dx || 0;
  const dy = ev.dy || 0;
  // Debug: which scrollers contain the point, and can they scroll?
  // (One line per scroll event; the Go Live screen has a nested
  // 740x549 scroller that must not swallow the outer gesture.)
  const candStr = candidates
    .map((inst) => {
      const l = Sevyn.yogaGetLayout(inst.yogaId);
      return (
        inst.contentWidth + "x" + inst.contentHeight + "/" + l.width + "x" + l.height
      );
    })
    .join(" ");
  Sevyn.log("SCROLL candidates (" + ev.x + "," + ev.y + "): " + candStr);
  let target = candidates[candidates.length - 1];
  for (let i = candidates.length - 1; i >= 0; i--) {
    const inst = candidates[i];
    const max = maxScrollFor(inst);
    const horizontal = isHorizontalScrollView(inst);
    const rc = horizontal ? null : refreshControlProps(inst);
    const canRefresh =
      !!rc && rc.enabled !== false && !rc.refreshing && dy < 0 && inst.scrollY <= 0;
    const enabled = !(inst.props && inst.props.scrollEnabled === false);
    const canScroll =
      enabled &&
      (horizontal
        ? (dx > 0 && inst.scrollX < max.x) || (dx < 0 && inst.scrollX > 0)
        : (dy > 0 && inst.scrollY < max.y) || (dy < 0 && inst.scrollY > 0) || canRefresh);
    if (canScroll) {
      target = inst;
      break;
    }
  }
  // ScrollView termination negotiation: a scroll gesture while a
  // PanResponder holds the pointer asks it to terminate first;
  // refusal suppresses the scroll (the gesture stays with the
  // responder, RN semantics).
  if (responderInstance && pointerButtonHeld) {
    if (!requestResponderTermination(ev)) return;
  }
  const before = target.scrollY;
  // A wheel/trackpad axis event is a user gesture: snap applies
  // as it ends and the drag/momentum lifecycle fires (scrollBy
  // alone is the programmatic path).
  scrollByGesture(target, ev.dx || 0, ev.dy || 0, true);
  Sevyn.log(
    "SCROLL (" +
      ev.x +
      "," +
      ev.y +
      ") by (" +
      (ev.dx || 0) +
      "," +
      (ev.dy || 0) +
      ") -> scrollY " +
      before +
      " -> " +
      target.scrollY +
      " (content " +
      target.contentWidth +
      "x" +
      target.contentHeight +
      ")",
  );
}

module.exports = {
  render,
  update,
  unmount,
  scrollBy,
  scrollTo,
  subscribeStatus,
  getStatusSnapshot,
  subscribeApps,
  getAppsSnapshot,
  subscribeWindowState,
  getWindowStateSnapshot,
  subscribePointerMove,
  subscribePointerUp,
  subscribeDragDrop,
  startFileDrag,
  startServerDrag,
  subscribeServerDrag,
  startTextDrag,
  subscribeSurfaceSize,
  getSurfaceSizeSnapshot,
  setContextMenuKeyHandler,
  setAppKeyHandler,
  setBackPressHandler,
  setFocusChangeHandler,
  getAccessibilityTree,
  setAccessibilityFocus,
  getAccessibilityFocus,
  moveAccessibilityFocus,
  activateAccessibilityFocus,
  animateNextLayout,
  dispatchCommand,
  measureInstance,
  paperCreateView,
  paperUpdateView,
  paperSetChildren,
  paperManageChildren,
  paperSendAccessibilityEvent,
  _paperInstancesByTag: paperInstancesByTag,
  _resolveInstance: resolveInstance,
  findSubviewIn(inst, point, callback) {
    const target = resolveInstance(inst);
    if (!target || typeof callback !== "function") return false;
    const box = absoluteBox(target);
    const px = box.x + (point && point[0] ? point[0] : 0);
    const py = box.y + (point && point[1] ? point[1] : 0);
    let found = null;
    function walk(node, ox, oy) {
      if (node.hidden) return;
      const l = Sevyn.yogaGetLayout(node.yogaId);
      const x = ox + l.x;
      const y = oy + l.y;
      if (px < x || py < y || px >= x + l.width || py >= y + l.height) return;
      // pointerEvents hit-test semantics (Wave D): "none"
      // removes the subtree, "box-none" skips self, "box-only"
      // hits self and stops descending.
      const pe = node.props && node.props.pointerEvents;
      if (pe === "none") return;
      if (node !== target && pe !== "box-none")
        found = { node, x, y, width: l.width, height: l.height };
      if (pe === "box-only") return;
      for (const c of node.children) walk(c, x, y);
    }
    const targetLayout = Sevyn.yogaGetLayout(target.yogaId);
    walk(target, box.x - targetLayout.x, box.y - targetLayout.y);
    if (found) callback(found.node.yogaId, found.x, found.y, found.width, found.height);
    else callback(null, 0, 0, 0, 0);
    return true;
  },
  setJSResponder(tag) {
    if (tag == null) {
      if (responderInstance) endResponder(pointerPressPoint || { x: 0, y: 0 }, true);
      return;
    }
    const inst = resolveInstance(tag);
    if (inst) responderInstance = inst;
  },
  blurFocused,
  _focusables: focusables,
  _focusedInstance: () => focusedInstance,
  // Exposed for tests: the live instance map, present pass, and
  // the pure scroll snap / indicator geometry helpers.
  _snapScrollOffset: snapScrollOffset,
  _momentumProjectedOffset: momentumProjectedOffset,
  _refreshDisplayedPull: refreshDisplayedPull,
  _flushScrollPhysics: flushScrollPhysics,
  _scrollIndicatorThumb: scrollIndicatorThumb,
  _radiiOf: radiiOf,
  _borderOf: borderOf,
  _shadowsOf: shadowsOf,
  _layoutTextRuns: layoutTextRuns,
  _textRuns: textRuns,
  _refreshControlProps: refreshControlProps,
  _instancesByYogaId: instancesByYogaId,
  _presentRoot: presentRoot,
  _opsCacheStats: () => ({ hits: opsCacheHits, misses: opsCacheMisses }),
  _propWarnings: () => Array.from(propWarningsSeen),
  _resetPropWarnings: () => propWarningsSeen.clear(),
  _ellipsizeText: ellipsizeText,
  _applyTextTransform: applyTextTransform,
  _resetOpsCacheStats: () => {
    opsCacheHits = 0;
    opsCacheMisses = 0;
  },
};
