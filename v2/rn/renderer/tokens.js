"use strict";
// Design tokens — the ONE shared source (polish surface (a)).
//
// Values transcribed from layout-manifest/tokens.json (the SevynOS
// layout manifest, MANIFEST.md §2). That JSON is the human-readable
// authority; this file is the runnable one. test/tokens-test.js pins
// every value below to the manifest, so the two can never drift.
//
// Form: plain CommonJS, like the rest of this directory
// (sevyn-renderer.js). The mechanics force it:
//   - The renderer tests run under plain node
//     (node test/renderer-test.js, require("../sevyn-renderer")) —
//     a .ts source cannot be required there.
//   - The apps/shell tsconfigs use moduleResolution "bundler" with
//     allowJs false, noEmit, and NO resolveJsonModule — TS cannot
//     import the manifest JSON directly, and a .ts source would sit
//     outside their include: ["src"].
//   - The apps/shell builds are esbuild bundles over the .js files
//     (see v2/apps/build-app.mjs, v2/shell/build-shell.mjs), which
//     bundle a CJS require("./tokens") with no change.
// TS consumers import the shape from ./tokens.d.ts, the same
// JS + .d.ts split sevyn-renderer.js already uses.
//
// The object is deep-frozen: one source, read-only, shared by the
// renderer, the apps, and the shell. Later polish surfaces migrate
// their own files' literals to reads from here; this PR wires only
// the shared renderer layer itself (sevyn-renderer.js)
// and changes NO values — where the manifest's value differs from
// today's code (e.g. menu rowHeight 28 vs the old popup's 32), the
// literal stays until that surface's PR changes it.
//
//   const { tokens } = require("./tokens");
//   const { tokens } = require("../../rn/renderer/tokens"); // TSX

const tokens = {
  accent: {
    accents: {
      coral: {
        dark: "#FF8563",
        light: "#FF6B4A",
        name: "Coral",
        onFill: { dark: "#14141A", light: "#000000" },
        textLight: "#B24B34",
      },
      neutral: {
        dark: "#FAFAFA",
        light: "#14141A",
        name: "Neutral",
        onFill: { dark: "#14141A", light: "#FFFFFF" },
        textLight: "#14141A",
      },
      rose: {
        dark: "#F472A0",
        light: "#E84A7A",
        name: "Rose",
        onFill: { dark: "#14141A", light: "#000000" },
        textLight: "#A23455",
      },
      sky: {
        dark: "#38BDF8",
        light: "#0284C7",
        name: "Sky",
        onFill: { dark: "#14141A", light: "#000000" },
        textLight: "#015C8B",
      },
      teal: {
        dark: "#2EC4C4",
        light: "#0EA5A5",
        name: "Teal",
        onFill: { dark: "#14141A", light: "#000000" },
        textLight: "#0A7373",
      },
      violet: {
        dark: "#8B8BFF",
        light: "#5B5BD6",
        name: "Violet",
        onFill: { dark: "#14141A", light: "#FFFFFF" },
        textLight: "#5B5BD6",
      },
    },
    appliesTo: [
      "selection highlight",
      "focus rings",
      "active controls",
      "toggles/switches",
      "progress",
      "links",
      "AI button",
    ],
    default: "violet",
    neverAppliesTo: ["window chrome", "body text", "app icon colors", "wallpaper"],
    note: "Same six accents as Tokrah (utils/accent.ts), same light/dark fills and text variants. SevynOS default is violet; Tokrah default is neutral. Contrast ratios verified against SevynOS surfaces — see MANIFEST.md § Accent system.",
    perAppOverride: false,
  },
  color: {
    danger: {
      dark: "#EF4444",
      light: "#DC2626",
      textDark: "#F87171",
      textLight: "#B91C1C",
    },
    dark: {
      appBody: "#111827",
      background: "#06080F",
      border: "#4B5563",
      borderHairline: "#FFFFFF14",
      elevated: "#1F2937",
      hover: "#374151",
      sunken: "#111827",
      surface: "#1F2937",
      textMuted: "#9CA3AF",
      textPrimary: "#FAFAFA",
      textSecondary: "#D1D5DB",
    },
    fixed: {
      godBackground: "#B45309",
      godText: "#FEF3C7",
      relayBackground: "#1E40AF",
      relayText: "#DBEAFE",
      screenBackground: "#991B1B",
      screenText: "#FEE2E2",
    },
    light: {
      appBody: "#F9FAFB",
      background: "#F2F2F7",
      border: "#E5E7EB",
      borderHairline: "#00000014",
      elevated: "#FFFFFF",
      hover: "#F3F4F6",
      sunken: "#F2F2F7",
      surface: "#FFFFFF",
      textMuted: "#9CA3AF",
      textPrimary: "#14141A",
      textSecondary: "#6B7280",
    },
  },
  chat: {
    // The AI sidebar + button (P9e): the mockup's 6/10/14 geometry,
    // snapped up to the next 4pt step (6→8, 10→12, 14→16) — the
    // manifest's 4pt scale has no 6/10/14. The rest is measured
    // from AiSidebar.tsx / AiButton.tsx. Redesign (app-redesign
    // report §8): the GOD pill is 20px (the redesign's number, not
    // a 4pt step); full-screen centres a 680px column with bubbles
    // capped at 520px; the builder preview tile is 48px; Quick Ask
    // is a 320×160 popover above the disc, opened by a 500ms hold.
    aiGap: 12,
    bubbleMaxWidth: 280,
    bubblePadX: 12,
    bubblePadY: 12,
    bubbleTintAlpha: { dark: 0.2, light: 0.15 },
    buttonHeight: 32,
    buttonOffset: 16,
    buttonSize: 56,
    fullscreenBubbleMaxWidth: 520,
    fullscreenColumnWidth: 680,
    godPillHeight: 20,
    godPillPadX: 8,
    headerHeight: 48,
    monogramSize: 24,
    previewTileSize: 48,
    quickAskBottom: 96,
    quickAskHeight: 160,
    quickAskHoldMs: 500,
    quickAskRight: 24,
    quickAskWidth: 320,
    receiptCheckGap: 4,
    receiptGap: 8,
    sendHeight: 32,
    sendPadX: 16,
    wellHeight: 40,
    width: 360,
  },
  controlCenter: {
    anchorRight: 16,
    anchorTop: 40,
    iconHitArea: 28,
    iconSize: 20,
    padding: 12,
    radius: 12,
    rowGap: 8,
    segmentedHeight: 32,
    sliderKnob: 20,
    sliderRowHeight: 56,
    sliderTrackHeight: 4,
    toggleHeight: 24,
    toggleKnob: 20,
    toggleRowHeight: 44,
    toggleWidth: 44,
    width: 320,
  },
  desktopIcons: {
    labelShadow: "0 1px 3px rgba(0,0,0,0.45)",
    marginLeft: 24,
    marginTop: 22,
    selectionAlpha: { dark: 0.2, light: 0.15 },
    sizes: {
      large: {
        gapX: 24,
        gapY: 20,
        icon: 64,
        iconRadius: 10,
        labelSize: 13,
        tileHeight: 112,
        tileWidth: 128,
      },
      medium: {
        gapX: 18,
        gapY: 16,
        icon: 48,
        iconRadius: 8,
        labelSize: 12,
        tileHeight: 92,
        tileWidth: 104,
      },
      small: {
        gapX: 14,
        gapY: 12,
        icon: 36,
        iconRadius: 6,
        labelSize: 11,
        tileHeight: 72,
        tileWidth: 80,
      },
    },
  },
  dialog: {
    alertIconSize: 48,
    alertPadding: 20,
    alertRadius: 12,
    alertWidth: 360,
    buttonGap: 12,
    buttonHeight: 36,
    buttonMinWidth: 96,
    buttonOrder: "cancel-leading",
    buttonRadius: 6,
    maxButtons: 3,
    sheetMarginX: 24,
    sheetMaxWidth: 640,
    sheetRadius: 12,
  },
  files: {
    gridCellHeight: 108,
    gridCellWidth: 96,
    gridIcon: 64,
    gridIconRadius: 10,
    gridLabelSize: 13,
    gridPitch: 12,
    listMetaSize: 13,
    listModifiedWidth: 96,
    listRowHeight: 36,
    listSizeWidth: 80,
    listTile: 24,
    listTileRadius: 6,
    selectionAlpha: { dark: 0.2, light: 0.12 },
    toggleHeight: 28,
    toggleWidth: 64,
  },
  menu: {
    iconSlot: 20,
    labelPadX: 10,
    maxHeightFraction: 0.7,
    maxWidth: 320,
    minWidth: 200,
    padding: 4,
    radius: 8,
    rowHeight: 28,
    rowRadius: 6,
    separatorHeight: 9,
    width: 220,
  },
  motion: {
    easing: "cubic-bezier(0.2, 0, 0, 1)",
    hover: 120,
    menuOpen: 180,
    modeSwitch: 200,
    sheetSlide: 280,
    wallpaperChange: 200,
    windowOpen: 240,
  },
  radii: {
    button: 6,
    card: 12,
    control: 6,
    dialog: 12,
    dock: 24,
    input: 6,
    menu: 8,
    menuRow: 6,
    pill: 999,
    topbar: 0,
    window: 10,
  },
  shadow: {
    dark: {
      dialog: "0 12px 32px rgba(0,0,0,0.45)",
      menu: "0 8px 24px rgba(0,0,0,0.35)",
      window: "0 16px 48px rgba(0,0,0,0.45)",
    },
    light: {
      dialog: "0 12px 32px rgba(0,0,0,0.18)",
      menu: "0 8px 24px rgba(0,0,0,0.15)",
      window: "0 16px 48px rgba(0,0,0,0.20)",
    },
  },
  spacing: {
    buttonGap: 12,
    controlGap: 8,
    groupGap: 20,
    scale: [0, 4, 8, 12, 16, 20, 24, 32, 48],
    sectionGap: 24,
    windowMargin: 20,
  },
  topbar: {
    glass: {
      edge: { dark: "#ffffff14", light: "#00000014" },
      fill: { dark: "#ffffff1f", light: "#ffffffb3" },
      highlight: { dark: "#ffffff40", light: "#ffffff" },
      shade: { dark: "#00000033", light: "#00000033" },
    },
    height: 32,
    itemGap: 16,
    labelSize: 13,
    padX: 16,
    pillHeight: 28,
    pillRadius: 6,
  },
  type: {
    // macOS text styles (HIG Typography, verified 2026-12-02):
    // size in pt (= px at 1x), lineHeight as leading/size, tracking
    // in pt from Apple's SF tracking table, weight per the macOS
    // column. body 13 / minimum 10 supersede the manifest's earlier
    // deliberate 14/11 (see MANIFEST.md §2). The renderer turns these
    // into real metrics (sevyn-renderer.js fontOf): a style's own
    // lineHeight/letterSpacing wins, else the body ratio / the SF
    // tracking curve at the text's size. "semibold"/"medium" render
    // on the bold / regular face until a matching face is staged —
    // the stack today is DejaVu regular + bold only.
    body: { lineHeight: 1.23, size: 13, tracking: -0.08, weight: "regular" },
    callout: { lineHeight: 1.25, size: 12, tracking: 0, weight: "regular" },
    caption: { lineHeight: 1.3, size: 10, tracking: 0.12, weight: "regular" },
    caption1: { lineHeight: 1.3, size: 10, tracking: 0.12, weight: "regular" },
    caption2: { lineHeight: 1.3, size: 10, tracking: 0.12, weight: "medium" },
    dialogMessage: { lineHeight: 1.23, size: 13, tracking: -0.08, weight: "regular" },
    dialogTitle: { lineHeight: 1.23, size: 13, tracking: -0.08, weight: "bold" },
    footnote: { lineHeight: 1.3, size: 10, tracking: 0.12, weight: "regular" },
    headline: { lineHeight: 1.23, size: 13, tracking: -0.08, weight: "bold" },
    largeTitle: { lineHeight: 1.23, size: 26, tracking: 0.22, weight: "regular" },
    // Lock clock (P4, SCOPE.md §2): the Apple-style lock time —
    // ~96 px at 1920x1080, light weight, tight tracking. The stack
    // is DejaVu regular + bold only, so "light" renders on the
    // regular face until a light face is staged (the same
    // semibold/medium note as the other weights above).
    lockClock: { lineHeight: 1.0, size: 96, tracking: -0.5, weight: "light" },
    menuLabel: { lineHeight: 1.23, size: 13, tracking: -0.08, weight: "regular" },
    menuShortcut: { lineHeight: 1.23, size: 13, tracking: -0.08, weight: "regular" },
    minimum: 10,
    secondary: { lineHeight: 1.25, size: 12, tracking: 0, weight: "regular" },
    subhead: { lineHeight: 1.27, size: 11, tracking: 0.06, weight: "regular" },
    title1: { lineHeight: 1.18, size: 22, tracking: -0.26, weight: "regular" },
    title2: { lineHeight: 1.29, size: 17, tracking: -0.43, weight: "regular" },
    title3: { lineHeight: 1.33, size: 15, tracking: -0.23, weight: "regular" },
    windowTitle: { lineHeight: 1.23, size: 13, tracking: -0.08, weight: "semibold" },
  },
  wallpaper: {
    hoverPreview: true,
    modeFallback: {
      cosmic: "macos-light",
      default: "macos-light",
      frost: "frost",
      glow: "glow",
      macos: "macos-light",
      "macos-light": "default",
      minimal: "macos-light",
      solid: "macos-light",
    },
    modeSwitch: "auto",
    modeTag: {
      cosmic: "dark",
      default: "dark",
      frost: "both",
      glow: "both",
      macos: "dark",
      "macos-light": "light",
      minimal: "by-color",
      solid: "by-color",
    },
    pickerWidth: 420,
    styles: [
      "default",
      "solid",
      "cosmic",
      "minimal",
      "macos",
      "macos-light",
      "frost",
      "glow",
    ],
    swatchRadius: 8,
    swatchSize: 44,
    thumbnailGap: 12,
    thumbnailHeight: 88,
    thumbnailRadius: 8,
    thumbnailWidth: 160,
  },
  window: {
    controlRadius: 6,
    controlSize: 28,
    controlZoneWidth: 100,
    controlsSide: "right",
    cornerRadius: 10,
    cornerRadiusMechanism: "compositor",
    defaultHeight: 600,
    defaultWidth: 960,
    minHeight: 320,
    minWidth: 480,
    resizeEdge: 8,
    titleBarHeight: 40,
    titleBarPadLeft: 16,
    titleBarPadRight: 12,
    titleIconGap: 8,
    titleIconSize: 20,
  },
  zOrder: {
    aiButton: 400,
    aiSidebar: 600,
    appWindows: 100,
    contextMenus: 700,
    desktopIcons: 10,
    dialogs: 800,
    dock: 300,
    lockScreen: 900,
    panels: 500,
    topbar: 200,
    wallpaper: 0,
    wallpaperPicker: 650,
  },
};

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

module.exports = { tokens: deepFreeze(tokens) };
