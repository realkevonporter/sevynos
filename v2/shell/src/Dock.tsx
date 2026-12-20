// SevynOS v2 — the dock, macOS 27 "Golden Gate" Liquid Glass style.
//
// A floating glass pill — centered at the bottom of the screen by
// default, or a vertical pill centered on the left/right edge
// (position prop, dock fix slice C) — not a full-width bar. Translucent white over the dark desktop reads as
// frosted glass; a 1px edge ring and bottom shade give it the
// Liquid Glass edge. (No top highlight strip: on the GF65 it read
// as a bright line along the pill's top edge — removed
// 2026-12-18 at Kevon's word, same for the top bar.) The pill
// is a BlurView: the host painter
// blurs the wallpaper painted under it in this surface (real
// backdrop blur, vibrancy included). No compositor backdrop blur: the
// shell is ONE Background layer surface (wallpaper + top bar +
// dock in a single surface), so a Genesis blur region cannot
// sit between the wallpaper and the dock icons — on the GF65
// (2026-12-13, nightly b8befc3) the blurred snapshot composited
// OVER the icons (rainbow-smeared dock) and its 100ms
// full-screen capture/readback stalled the cursor. The dock
// keeps its frosted glass tint until dock/top bar split into
// their own layer surfaces; only then re-register blur regions
// (helpers kept in genesis-shell.ts, host API kept).
//
// Behaviour (macOS 27):
//   - icons shrink to fit the surface (no chevron scrolling);
//   - magnification (RN shell slice 1, mockup): tiles grow by
//     pointer distance, face-only inside fixed slots — the pill
//     and every neighbour stay put, the magnified face is
//     absolutely positioned bottom-anchored/centered over its
//     slot (2026-12-18: the size-step version widened the pill
//     and shifted the whole dock, Kevon's report). Sizes are
//     continuous (no integer rounding, no radius-bucket flip)
//     and the displayed pointer axis/amplitude are smoothed on
//     a 16ms loop toward the real pointer, so crossing icons
//     glides instead of stepping and leaving the band deflates
//     instead of snapping flat (2026-12-20 GF65 video: jitter
//     as the cursor crossed icons — 4px pointer quantization +
//     rounded sizes/offsets + instant snap-off). The host has
//     no transform style, so this is the transform-only
//     equivalent available: only the absolutely-positioned
//     face's size/offset change, never layout of slots/pill.
//     Hit areas stay the fixed slots — stable under the face;
//   - a 4px dot under each running app, accent when focused;
//   - right-clicking a tile opens a context menu for that app (M6:
//     a Genesis-drawn menu): the menu itself lives in Shell.tsx —
//     the dock only forwards the tile's onContextMenu event,
//     because Genesis opens the menu from the shell's openMenu
//     call. A right-click never fires the tile's onPress, so it
//     never launches.
//   - icons come from /usr/share/sevyn/shell/icons/<id>.png (the icons
//     PR's contract), stacked over the monogram tile — a missing file
//     draws nothing, so the monogram shows. The icon PNGs carry their
//     own rounded corners (transparent corners); the Image op draws
//     them square.
//
// Minimized windows (gap unit 36): macOS separates apps from
// minimized windows with a separator — SevynOS does the same. When
// a window is minimized (Genesis `minimized-changed`, folded by
// minimized.ts), its tile appears right of a separator in this
// pill; clicking it restores the window (Sevyn.focusApp — Genesis
// unminimizes on activate), and the tile disappears on restore or
// close. No minimized windows, no separator: the pill is exactly
// the apps-only pill the m-checks measure.

import * as React from "react";
import { View, Text, Pressable, Image, BlurView } from "./host";
import { type ShellApp } from "./apps";
import type { ContextMenuEvent, PressEvent } from "../../rn/renderer/sevyn-renderer";
import {
  subscribeSurfaceSize,
  getSurfaceSizeSnapshot,
  subscribePointerMove,
} from "../../rn/renderer/sevyn-renderer";
import { dockInsertionIndex, useReorderDrag } from "../../rn/renderer/icon-drag";
import { tokens } from "../../rn/renderer/tokens";
import { appIconSizeFor, resolveAccent, type ThemeMode } from "./theme";
import type { MinimizedWindow } from "./minimized";
import { dockDragItems } from "./genesis-shell";

// Where the pill anchors (dock fix slice C): the bottom edge
// (the measured m-check geometry, unchanged), or a vertical pill
// centered on the left/right edge. The shell reads it from
// `sevyn shell dock-position` and passes it down.
export type DockPosition = "bottom" | "left" | "right";

export interface DockProps {
  position?: DockPosition;
  apps: ShellApp[];
  running: Set<string>;
  onLaunch(appId: string): void;
  // Right-click on a tile (gap unit 12): the shell opens the dock
  // context menu for that app. The dock does not own the menu —
  // see the header comment — it only forwards the event.
  onTileContextMenu(appId: string, ev: ContextMenuEvent): void;
  // Drag reorder (gap unit 17, audit #20): the dragged app's id and
  // the index it lands at in the dock order. The shell persists it.
  onReorder(appId: string, toIndex: number): void;
  // Whether a drag may start at all (false while the shell's dock
  // menu is open — a drag must not start under a menu).
  canDrag?: () => boolean;
  // Notification badges (mockup): per-app unread counts, rendered
  // as a red count circle on the tile's top-right (cap "99+").
  // The shell passes { messages: unread } from the overlay-owned
  // store's `notifications.unread` key.
  badges?: Record<string, number>;
  // Minimized windows (gap unit 36): one tile per minimized window,
  // right of a separator. Empty/absent = no separator, apps-only
  // pill. Clicking a tile calls onRestoreMinimized with its app id
  // (the shell focuses the app; Genesis unminimizes on activate).
  minimized?: MinimizedWindow[];
  onRestoreMinimized?(appId: string): void;
  // RN shell slice 1: glass follows the shell mode (mockup
  // re-themes bar + dock together); the focused app's running
  // dot takes the accent. Absent = dark glass, no focused dot
  // (the pre-slice behaviour).
  mode?: ThemeMode;
  accent?: string | null;
  focusedAppId?: string | null;
}

// --- geometry (pure; exercised by the shell e2e test) ---

export const DOCK_MAX_TILE = 56;
export const DOCK_MIN_TILE = 40;
// Gap 14 / pad 12 (2026-12-18, Kevon: "the apps has no space in
// between"): the icon face paints at 112% of the tile, so an 8px
// slot gap left only ~1px between icon faces. 14px leaves ~7px
// of visible glass between faces at the 56px resting tile.
export const DOCK_GAP = 14;
export const DOCK_PAD_X = 12;
export const DOCK_PAD_Y = 8;
export const DOCK_BOTTOM_MARGIN = 8;
export const DOCK_SIDE_MARGIN = 24;
export const DOCK_DOT = 4;
export const DOCK_DOT_GAP = 4;
// The minimized-section separator (gap unit 36): a 1px rule with a
// normal tile gap on each side, so it costs DOCK_GAP + 1 beyond
// the tiles themselves.
export const DOCK_SEPARATOR_W = 1;
export const DOCK_SEPARATOR_COLOR = "#ffffff33";
export const DOCK_RADIUS = tokens.radii.dock;

// Glass (P2: the token values, dark glass — the dock keeps its
// dark glass in v1, like the shell's mode comment in Shell.tsx:
// a light-mode dock glass is a follow-up, not this pass. The
// values below are tokens.topbar.glass.dark, so the dock and the
// top bar share one glass definition). The pill's fill composites
// over the desktop — but the edge ring is a slightly larger View
// BEHIND the pill, so its fill paints under the pill too and
// tints the interior a second time. The desktop under the dock
// is the default wallpaper's flat base #06080F (6,8,15), so with
// the 2026-12-18 transparency pass (Kevon: "Make the dock and
// top bar more transparent" — dark fill #ffffff1f 12% ->
// #ffffff12 7%, edge #ffffff14 8% -> #ffffff0d 5%; light fill
// #ffffffb3 70% -> #ffffff85 52%) the dark interior reads
// (34,36,43): ring 5% over #06080F is (18,20,27), then fill 7%
// over that is (34,36,43). The bottom shade black at 20% reads
// (27,28,34). (Same floor-truncating blend as the measured
// (52,54,59)-era values; the m-checks assert the (34,36,43)
// interior.)
export const DOCK_GLASS = tokens.topbar.glass.fill.dark;
export const DOCK_GLASS_EDGE = tokens.topbar.glass.edge.dark;
export const DOCK_GLASS_HIGHLIGHT = tokens.topbar.glass.highlight.dark;
export const DOCK_GLASS_SHADE = tokens.topbar.glass.shade.dark;

// Mode-aware glass (slice 1): same token set the top bar reads,
// picked by mode. DOCK_GLASS* above stay as the dark defaults.
export function dockGlassFor(mode: ThemeMode): {
  fill: string;
  edge: string;
  highlight: string;
  shade: string;
} {
  return {
    fill: tokens.topbar.glass.fill[mode],
    edge: tokens.topbar.glass.edge[mode],
    highlight: tokens.topbar.glass.highlight[mode],
    shade: tokens.topbar.glass.shade[mode],
  };
}

// Magnification (slice 1): peak tile under the pointer and the
// falloff radius in resting-tile pitches. Cosine falloff so
// neighbours grow smoothly; at/after the radius, resting size.
// Peak/radius are capped so magnified faces never overlap a
// neighbour's face (2026-12-20 GF65: "icons are jumbled" —
// slots are fixed, so a 72px peak with a 2.5-pitch radius grew
// five faces at once and each painted over the next in slot
// order). At 68px / 1.8 pitches the peak face (68) and its
// neighbour (~61) sum to less than twice the 70px pitch, so a
// clear gap survives at full magnification and paint order
// cannot jumble the row.
export const DOCK_MAGNIFIED_TILE = 68;
export const DOCK_MAGNIFY_RADIUS_PITCHES = 1.8;
export function magnifiedTileSize(
  distance: number,
  resting: number,
  amp: number = 1,
): number {
  const pitch = resting + DOCK_GAP;
  const radius = DOCK_MAGNIFY_RADIUS_PITCHES * pitch;
  const d = Math.abs(distance);
  if (d >= radius || amp <= 0) return resting;
  const peak = Math.max(resting, (resting * DOCK_MAGNIFIED_TILE) / DOCK_MAX_TILE);
  const t = (1 + Math.cos((Math.PI * d) / radius)) / 2;
  // Continuous, never rounded: integer steps (plus rounded
  // centering offsets) read as jitter while the cursor crosses
  // icons. Yoga and the painter both take fractional sizes.
  return resting + (peak - resting) * t * Math.min(1, amp);
}

export function iconPath(appId: string, mode: ThemeMode = "dark"): string {
  return "/usr/share/sevyn/shell/icons/" + mode + "/" + appId + ".png";
}

// Installed bundle icon for the theme, when the app declares one.
// Rendered OVER the staged image icon: a missing bundle file draws
// nothing and the image icon shows; both missing, the monogram.
export function bundleIconPath(
  app: ShellApp,
  mode: ThemeMode = "dark",
): string | null {
  const p = mode === "light" ? app.iconLight : app.iconDark;
  return p && p.startsWith("/") ? p : null;
}

// Extra fixed pill width the minimized section costs beyond its
// tiles (gap unit 36): the separator rule plus one gap. Zero when
// nothing is minimized — the apps-only geometry is unchanged.
export function minimizedExtraWidth(minimizedCount: number): number {
  return minimizedCount > 0 ? DOCK_GAP + DOCK_SEPARATOR_W : 0;
}

// Resting tile size for n tiles (apps + minimized) on a surface of
// width surfaceWidth: as large as possible up to DOCK_MAX_TILE,
// shrinking so the whole pill fits between the side margins.
// extraFixed is minimizedExtraWidth's separator cost. Magnified
// faces overflow their fixed slots; the pill never widens, so
// resting size reserves no headroom.
export function restingTileSize(
  n: number,
  surfaceWidth: number,
  extraFixed: number = 0,
): number {
  if (n <= 0) return DOCK_MAX_TILE;
  const cap = surfaceWidth - 2 * DOCK_SIDE_MARGIN;
  const fixed = 2 * DOCK_PAD_X + (n - 1) * DOCK_GAP + extraFixed;
  return Math.max(DOCK_MIN_TILE, Math.min(DOCK_MAX_TILE, Math.floor((cap - fixed) / n)));
}

export function restingPillWidth(
  n: number,
  tile: number,
  extraFixed: number = 0,
): number {
  if (n <= 0) return 2 * DOCK_PAD_X;
  return 2 * DOCK_PAD_X + n * tile + (n - 1) * DOCK_GAP + extraFixed;
}

export function restingPillHeight(tile: number): number {
  return 2 * DOCK_PAD_Y + tile + DOCK_DOT_GAP + DOCK_DOT;
}

// Resting centers of the app tiles, left to right, for a surface
// of width surfaceWidth: the pill is centered, so the first tile's
// center sits a pad + half a tile right of the pill's left edge.
// totalTiles counts apps + minimized (the pill is wider than the
// app section when minimized tiles sit right of the separator);
// the centers returned are the appCount app tiles only — the drag
// reorder only ever targets those. (Pure; exercised by the node
// tests.)
export function dockTileCenters(
  appCount: number,
  tile: number,
  surfaceWidth: number,
  totalTiles: number = appCount,
  extraFixed: number = 0,
): number[] {
  const pillLeft = (surfaceWidth - restingPillWidth(totalTiles, tile, extraFixed)) / 2;
  const centers: number[] = [];
  for (let i = 0; i < appCount; i += 1) {
    centers.push(pillLeft + DOCK_PAD_X + tile / 2 + i * (tile + DOCK_GAP));
  }
  return centers;
}

// --- vertical geometry (left/right pill; pure, e2e-exercised) ---
// The bottom pill mirrored: the tile axis runs down the surface
// height, the dot sits beside the tile on the screen-edge side
// (the macOS model), and the pill centers vertically on its
// edge. The axis length is restingPillWidth's formula and the
// cross-axis thickness is restingPillHeight's — the same numbers,
// swapped — so only the shrink-to-fit cap and the centers need
// their own helpers.

// Resting tile size for n tiles on a surface of height
// surfaceHeight: restingTileSize with the height as the cap.
export function restingTileSizeVertical(
  n: number,
  surfaceHeight: number,
  extraFixed: number = 0,
): number {
  if (n <= 0) return DOCK_MAX_TILE;
  const cap = surfaceHeight - 2 * DOCK_SIDE_MARGIN;
  const fixed = 2 * DOCK_PAD_X + (n - 1) * DOCK_GAP + extraFixed;
  return Math.max(DOCK_MIN_TILE, Math.min(DOCK_MAX_TILE, Math.floor((cap - fixed) / n)));
}

// Pill length along the edge (its height when vertical).
export function restingPillHeightVertical(
  n: number,
  tile: number,
  extraFixed: number = 0,
): number {
  return restingPillWidth(n, tile, extraFixed);
}

// Pill thickness across the edge (its width when vertical): tile
// plus the dot beside it, padded like the bottom pill's height.
export function restingPillWidthVertical(tile: number): number {
  return restingPillHeight(tile);
}

// Resting centers of the app tiles, top to bottom, for a surface
// of height surfaceHeight: the pill is centered vertically, so
// the first tile's center sits a pad + half a tile below the
// pill's top edge. totalTiles/extraFixed as in dockTileCenters.
export function dockTileCentersVertical(
  appCount: number,
  tile: number,
  surfaceHeight: number,
  totalTiles: number = appCount,
  extraFixed: number = 0,
): number[] {
  const pillTop =
    (surfaceHeight - restingPillHeightVertical(totalTiles, tile, extraFixed)) / 2;
  const centers: number[] = [];
  for (let i = 0; i < appCount; i += 1) {
    centers.push(pillTop + DOCK_PAD_X + tile / 2 + i * (tile + DOCK_GAP));
  }
  return centers;
}

// One tile's face (monogram + real icon). Module-level so the
// memoized DockTile below can reuse it; the corner radius is
// the desktop-icon bucket's radius scaled from the RESTING
// tile (bucketing by the magnified size flipped medium->large
// at 57px mid-hover, a visible corner jump).
function TileFace(props: {
  app: ShellApp;
  ts: number;
  tile: number;
  mode: ThemeMode;
}): React.ReactElement {
  const { app, ts, tile, mode } = props;
  const radius = (appIconSizeFor(tile).iconRadius * ts) / tile;
  return (
    <View
      style={{
        width: ts,
        height: ts,
        backgroundColor: app.color,
        borderRadius: radius,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Text
        style={{
          fontSize: Math.max(16, ts * 0.44),
          fontWeight: "bold",
          color: "#ffffff",
          textAlign: "center",
        }}
      >
        {app.glyph}
      </Text>
      {/* Real icon over the monogram: a missing file
          draws nothing, so the monogram shows. */}
      <Image
        source={iconPath(app.id, mode)}
        style={{
          position: "absolute",
          left: -ts * 0.06,
          top: -ts * 0.06,
          width: ts * 1.12,
          height: ts * 1.12,
        }}
      />
      {/* Bundle icon at the SAME 112% box as the staged icon
          under it: at 100% the staged artwork peeked out on
          every side as a misaligned double image (the other
          half of the 2026-12-20 "jumbled icons" report).
          Aligned, the bundle artwork covers the staged one
          exactly; a missing bundle file still draws nothing
          and the staged icon shows. */}
      {bundleIconPath(app, mode) ? (
        <Image
          source={bundleIconPath(app, mode) as string}
          style={{
            position: "absolute",
            left: -ts * 0.06,
            top: -ts * 0.06,
            width: ts * 1.12,
            height: ts * 1.12,
          }}
        />
      ) : null}
    </View>
  );
}

interface DockTileProps {
  app: ShellApp;
  appIndex: number;
  index: number;
  // Face size, quantized to 0.05px by the parent so unchanged
  // tiles compare equal and memo skips them.
  ts: number;
  tile: number;
  position: DockPosition;
  mode: ThemeMode;
  badgeCount: number;
  badgeSize: number;
  dotColor: string;
  onPressTile(app: ShellApp, appIndex: number, ev: PressEvent): void;
  onContextTile(appId: string, ev: ContextMenuEvent): void;
}

// Memoized tile (2026-12-20 hover perf): magnification state
// lives in Dock, so every easing frame re-rendered every tile
// (face + monogram text + two images + badge + dot) even
// though only the ~5 faces inside the falloff radius change.
// With ts quantized, far tiles' props are identical frame to
// frame and React skips them entirely — only changed faces
// repaint. Slot/dot/face geometry is exactly the pre-memo
// inline JSX.
const DockTile = React.memo(function DockTile(
  props: DockTileProps,
): React.ReactElement {
  const { app, ts, tile, position, index } = props;
  const vertical = position !== "bottom";
  const slotStyle = vertical
    ? {
        height: tile,
        marginTop: index === 0 ? 0 : DOCK_GAP,
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
      }
    : {
        width: tile,
        marginLeft: index === 0 ? 0 : DOCK_GAP,
        flexDirection: "column",
        alignItems: "center",
        flexShrink: 0,
      };
  const dotStyle =
    position === "left"
      ? {
          width: DOCK_DOT,
          height: DOCK_DOT,
          marginRight: DOCK_DOT_GAP,
          marginLeft: 0,
          borderRadius: DOCK_DOT / 2,
          backgroundColor: props.dotColor,
        }
      : position === "right"
        ? {
            width: DOCK_DOT,
            height: DOCK_DOT,
            marginRight: 0,
            marginLeft: DOCK_DOT_GAP,
            borderRadius: DOCK_DOT / 2,
            backgroundColor: props.dotColor,
          }
        : {
            width: DOCK_DOT,
            height: DOCK_DOT,
            marginTop: DOCK_DOT_GAP,
            borderRadius: DOCK_DOT / 2,
            backgroundColor: props.dotColor,
          };
  const faceStyle =
    position === "left"
      ? { position: "absolute", left: 0, top: (tile - ts) / 2, width: ts, height: ts }
      : position === "right"
        ? {
            position: "absolute",
            right: 0,
            top: (tile - ts) / 2,
            width: ts,
            height: ts,
          }
        : {
            position: "absolute",
            left: (tile - ts) / 2,
            bottom: 0,
            width: ts,
            height: ts,
          };
  const badgeRight =
    position === "left" ? tile - ts - 3 : position === "right" ? -3 : (tile - ts) / 2 - 3;
  const badgeTop = vertical ? (tile - ts) / 2 - 3 : tile - ts - 3;
  const badgeSize = props.badgeSize;
  return (
    <View style={slotStyle}>
      {position === "left" ? <View style={dotStyle} /> : null}
      <Pressable
        onPress={(ev: PressEvent) => props.onPressTile(app, props.appIndex, ev)}
        onContextMenu={(ev: ContextMenuEvent) => props.onContextTile(app.id, ev)}
        style={{ width: tile, height: tile }}
      >
        <View style={faceStyle}>
          <TileFace app={app} ts={ts} tile={tile} mode={props.mode} />
        </View>
        {props.badgeCount > 0 ? (
          <View
            style={{
              position: "absolute",
              right: badgeRight,
              top: badgeTop,
              minWidth: badgeSize,
              height: badgeSize,
              borderRadius: badgeSize / 2,
              backgroundColor: "#ff3b30",
              justifyContent: "center",
              alignItems: "center",
              paddingLeft: 4,
              paddingRight: 4,
            }}
          >
            <Text
              style={{
                fontSize: badgeSize === 22 ? 13 : 11,
                fontWeight: "bold",
                color: "#ffffff",
                textAlign: "center",
              }}
            >
              {props.badgeCount > 99 ? "99+" : String(props.badgeCount)}
            </Text>
          </View>
        ) : null}
      </Pressable>
      {position === "left" ? null : <View style={dotStyle} />}
    </View>
  );
});

export function Dock(props: DockProps): React.ReactElement {
  const size = React.useSyncExternalStore(subscribeSurfaceSize, getSurfaceSizeSnapshot);
  const surfaceWidth = size.width;
  const position = props.position ?? "bottom";
  const vertical = position !== "bottom";
  const n = props.apps.length;
  const minimized = props.minimized ?? [];
  const totalTiles = n + minimized.length;
  const extraFixed = minimizedExtraWidth(minimized.length);
  // Bottom geometry is the measured m-check geometry, untouched;
  // left/right mirror it onto the surface height.
  const tile = vertical
    ? restingTileSizeVertical(totalTiles, size.height, extraFixed)
    : restingTileSize(totalTiles, surfaceWidth, extraFixed);
  const pillHeight = vertical
    ? restingPillHeightVertical(totalTiles, tile, extraFixed)
    : restingPillHeight(tile);
  const pillWidth = vertical
    ? restingPillWidthVertical(tile)
    : restingPillWidth(totalTiles, tile, extraFixed);
  const pillLeft = vertical
    ? position === "left"
      ? DOCK_BOTTOM_MARGIN
      : surfaceWidth - DOCK_BOTTOM_MARGIN - pillWidth
    : (surfaceWidth - pillWidth) / 2;
  const pillTop = vertical
    ? (size.height - pillHeight) / 2
    : size.height - DOCK_BOTTOM_MARGIN - pillHeight;
  // The root View's origin on the surface: the bottom dock's root
  // spans the full width above its bottom margin; a vertical
  // dock's root is absolutely positioned at the pill. The
  // floating dragged tile positions against this.
  const rootLeft = vertical ? pillLeft : 0;
  const rootTop = vertical
    ? pillTop
    : size.height - DOCK_BOTTOM_MARGIN - pillHeight;
  const glass = dockGlassFor(props.mode ?? "dark");
  const accentFill = resolveAccent(props.accent ?? null, props.mode ?? "dark").fill;
  // Magnification pointer (slice 1, smoothed 2026-12-20): the
  // real pointer only sets a target (axis coordinate + amplitude
  // 1 inside the band, 0 outside); a self-rescheduling 16ms loop
  // eases the displayed axis/amplitude toward it and presents
  // each step (resetAfterCommit presents timer setState, the
  // badge-pop path). No 4px quantization, no snap-flat on exit,
  // and the loop stops once settled — no idle presents.
  const [mag, setMag] = React.useState<{ axis: number; amp: number } | null>(
    null,
  );
  const magRef = React.useRef<{ axis: number; amp: number } | null>(null);
  const magTargetRef = React.useRef<{ axis: number; amp: number }>({
    axis: 0,
    amp: 0,
  });
  const magTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const bandRef = React.useRef({
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    vertical: false,
    position: "bottom" as DockPosition,
    overflow: 0,
  });
  bandRef.current = {
    left: pillLeft - DOCK_GAP,
    right: pillLeft + pillWidth + DOCK_GAP,
    top: vertical ? pillTop - DOCK_GAP : pillTop - 24,
    bottom: pillTop + pillHeight + DOCK_GAP,
    vertical,
    position,
    // How far a peak face reaches past the pill toward the
    // screen centre: the exit band must cover it, or hovering
    // the magnified tip (vertical docks) drops magnification,
    // the face shrinks back under the cursor, and the next
    // move re-enters — a visible oscillation.
    overflow: Math.max(0, (tile * DOCK_MAGNIFIED_TILE) / DOCK_MAX_TILE - tile) + 8,
  };
  const stepMag = React.useCallback(() => {
    magTimerRef.current = null;
    const cur = magRef.current;
    const target = magTargetRef.current;
    if (!cur) return;
    // Snappy (2026-12-20 GF65: slow + fans): the old 0.55/0.5
    // coefficients lagged the pointer by several frames once
    // present cost is counted, and the 0.05px/0.002 settle
    // thresholds kept the loop presenting an invisible tail.
    // 0.72/0.62 reaches the pointer in ~3 frames; settling at
    // 0.2px/0.008 is sub-pixel on every face.
    const axis = cur.axis + (target.axis - cur.axis) * 0.72;
    const amp = cur.amp + (target.amp - cur.amp) * 0.62;
    const settled =
      Math.abs(target.axis - axis) < 0.2 && Math.abs(target.amp - amp) < 0.008;
    const next = settled
      ? target.amp <= 0
        ? null
        : { axis: target.axis, amp: target.amp }
      : { axis, amp };
    magRef.current = next;
    // Present only when a face would visibly change: quantize
    // the displayed axis to 0.25px and amplitude to 0.01 (peak
    // face step ~0.16px) and skip the state update when the
    // quantized value is unchanged — a slow pointer creep no
    // longer re-renders/re-presents the whole shell surface
    // for sub-pixel motion. The settled frame always presents
    // exact, so resting/peak geometry is unchanged.
    setMag((prev) => {
      if (settled || next === null || prev === null) return next;
      const qAxis = Math.round(next.axis * 4) / 4;
      const qAmp = Math.round(next.amp * 100) / 100;
      if (prev.axis === qAxis && prev.amp === qAmp) return prev;
      return { axis: qAxis, amp: qAmp };
    });
    if (!settled) magTimerRef.current = setTimeout(stepMag, 16);
  }, []);
  React.useEffect(
    () =>
      subscribePointerMove((ev: { x: number; y: number }) => {
        const band = bandRef.current;
        // Hysteresis: once magnifying, the exit band is the
        // enter band widened past the magnified face's reach,
        // so the band edge cannot oscillate under the cursor.
        const active = magTargetRef.current.amp > 0;
        const grow = active ? band.overflow : 0;
        const left =
          band.position === "right" ? band.left - grow : band.left;
        const right =
          band.position === "left" ? band.right + grow : band.right;
        const top = band.vertical ? band.top : band.top - grow;
        const inside = band.vertical
          ? ev.x >= left && ev.x <= right && ev.y >= band.top && ev.y <= band.bottom
          : ev.x >= band.left && ev.x <= band.right && ev.y >= top;
        const axis = band.vertical ? ev.y : ev.x;
        const prev = magTargetRef.current;
        magTargetRef.current = inside
          ? { axis, amp: 1 }
          : { axis: prev.axis, amp: 0 };
        if (inside && magRef.current === null) {
          // Enter at the real axis (no sweep-in from a stale
          // position); amplitude eases up from flat.
          magRef.current = { axis, amp: 0 };
          setMag(magRef.current);
        }
        if (magRef.current !== null && magTimerRef.current === null) {
          magTimerRef.current = setTimeout(stepMag, 16);
        }
        // The smoothing loop presents; the move itself must not
        // (returning true re-presents at pointer rate).
        return false;
      }),
    [stepMag],
  );
  React.useEffect(
    () => () => {
      if (magTimerRef.current !== null) clearTimeout(magTimerRef.current);
    },
    [],
  );
  const centers = vertical
    ? dockTileCentersVertical(n, tile, size.height, totalTiles, extraFixed)
    : dockTileCenters(n, tile, surfaceWidth, totalTiles, extraFixed);
  // The pressed tile's id, captured at press time: the click and the
  // drop resolve through it, never through a possibly stale index
  // (the app list can only change on an app event mid-drag).
  const pressedIdRef = React.useRef<string | null>(null);
  // No backdrop-blur registration (see header): a blur region
  // over this single-surface shell covers the icons and stalls
  // the cursor. Re-register only after the dock is its own
  // layer surface above the wallpaper surface.
  // Notification badge pop (mockup): a two-step size bump when a
  // count increases — the shell renderer has no animation framework,
  // so a brief larger render is the honest approximation.
  const prevBadgesRef = React.useRef<Record<string, number>>({});
  const [popApp, setPopApp] = React.useState<string | null>(null);
  const popTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => {
    const badges = props.badges ?? {};
    for (const id of Object.keys(badges)) {
      const prev = prevBadgesRef.current[id] ?? 0;
      if (badges[id] > prev) {
        setPopApp(id);
        if (popTimerRef.current !== null) clearTimeout(popTimerRef.current);
        popTimerRef.current = setTimeout(() => {
          popTimerRef.current = null;
          setPopApp(null);
        }, 180);
        break;
      }
    }
    prevBadgesRef.current = { ...badges };
  }, [props.badges]);

  // Drag reorder (gap unit 17): the tile follows the pointer, the
  // others slide to the live insertion slot. The commit zone is the
  // pill expanded a little (8px sideways, 32px above) — a release
  // outside it cancels, the tile goes home.
  const reorder = useReorderDrag({
    canDrag: props.canDrag,
    insertionIndexAt: (x, y) => {
      // The commit zone is the pill expanded a little (a gap
      // across the axis, 32px along it at the bottom); a release
      // outside it cancels, the tile goes home.
      if (vertical) {
        if (
          y < pillTop - DOCK_GAP ||
          y > pillTop + pillHeight + DOCK_GAP ||
          x < pillLeft - 32 ||
          x > pillLeft + pillWidth + 32
        ) {
          return null;
        }
      } else if (
        x < pillLeft - DOCK_GAP ||
        x > pillLeft + pillWidth + DOCK_GAP ||
        y < pillTop - 32 ||
        y > size.height
      ) {
        return null;
      }
      const from = reorder.dragFrom;
      if (from === null) return null;
      return dockInsertionIndex(
        vertical ? y : x,
        from,
        vertical
          ? dockTileCentersVertical(n, tile, size.height, totalTiles, extraFixed)
          : dockTileCenters(n, tile, surfaceWidth, totalTiles, extraFixed),
      );
    },
    onDrop: (from, to) => {
      const id = pressedIdRef.current;
      if (id) props.onReorder(id, to);
    },
    onClick: () => {
      const id = pressedIdRef.current;
      if (id) props.onLaunch(id);
    },
    // Drag-out (Genesis drag-start): dragging a tile up out of
    // the pill hands Genesis a server drag carrying the app
    // identity (copy only — the tile stays in the dock). The
    // press is still held here, which drag-start requires; a
    // refused start keeps the local reorder drag alive.
    onDragOut: (from, x, y) => {
      // Out = away from the anchored edge, past the commit zone.
      const out =
        position === "left"
          ? x > pillLeft + pillWidth + 32
          : position === "right"
            ? x < pillLeft - 32
            : y < pillTop - 32;
      if (!out) return false;
      const app = props.apps[from];
      if (!app || typeof Sevyn.startServerDrag !== "function") return false;
      const ok = Sevyn.startServerDrag(dockDragItems(app.id, app.name), ["copy"]);
      Sevyn.log("DRAG dock-out " + app.id + " " + (ok ? "ok" : "failed"));
      return ok;
    },
  });
  const dragging = reorder.dragging;
  const dragFrom = reorder.dragFrom;
  const liveIndex =
    dragging && dragFrom !== null ? (reorder.liveIndex ?? dragFrom) : null;
  // The preview order: the others in order, with the dragged tile's
  // slot left open at the live insertion index. The pill keeps its
  // size — the spacer holds the slot — so nothing else shifts.
  const preview: (ShellApp | null)[] =
    dragging && dragFrom !== null && liveIndex !== null
      ? (() => {
          const others = props.apps.filter((_, i) => i !== dragFrom);
          return [...others.slice(0, liveIndex), null, ...others.slice(liveIndex)];
        })()
      : props.apps;

  // Stable tile handlers for the memoized DockTile: identity
  // must not change across magnification frames or memo never
  // hits. The ref always holds the latest closures.
  const tileHandlersRef = React.useRef({
    onLaunch: props.onLaunch,
    onTileContextMenu: props.onTileContextMenu,
    beginDrag: reorder.beginDrag,
  });
  tileHandlersRef.current = {
    onLaunch: props.onLaunch,
    onTileContextMenu: props.onTileContextMenu,
    beginDrag: reorder.beginDrag,
  };
  const onPressTile = React.useCallback(
    (app: ShellApp, appIndex: number, ev: PressEvent) => {
      pressedIdRef.current = app.id;
      if (!tileHandlersRef.current.beginDrag(ev, appIndex))
        tileHandlersRef.current.onLaunch(app.id);
    },
    [],
  );
  const onContextTile = React.useCallback(
    (appId: string, ev: ContextMenuEvent) =>
      tileHandlersRef.current.onTileContextMenu(appId, ev),
    [],
  );

  // One tile's face (monogram + real icon), shared by the tile in
  // the row and the floating tile mid-drag. The corner radius is
  // the desktop-icon bucket's radius (theme.appIconSizeFor), so a
  // 64px tile rounds like a large desktop icon (10), a 40px tile
  // like a small one (6). The accent never colours the tile: the
  // tile is the app's own flat colour (the fallback) under its
  // real icon PNG.
  function tileFace(app: ShellApp, ts: number): React.ReactElement {
    return <TileFace app={app} ts={ts} tile={tile} mode={props.mode ?? "dark"} />;
  }

  // Axis-aware slot/dot/face shapes. Bottom values are exactly
  // the pre-position ones (the m-checks measure them); vertical
  // mirrors them: the slot is a row (dot on the screen-edge side,
  // tile beside it), the magnified face anchors to the edge side
  // and grows toward the screen center, vertically centered on
  // its slot.
  const slotStyle = (i: number) =>
    vertical
      ? {
          height: tile,
          marginTop: i === 0 ? 0 : DOCK_GAP,
          flexDirection: "row",
          alignItems: "center",
          flexShrink: 0,
        }
      : {
          width: tile,
          marginLeft: i === 0 ? 0 : DOCK_GAP,
          flexDirection: "column",
          alignItems: "center",
          flexShrink: 0,
        };
  const dotStyle = (color: string) =>
    vertical
      ? {
          width: DOCK_DOT,
          height: DOCK_DOT,
          marginRight: position === "left" ? DOCK_DOT_GAP : 0,
          marginLeft: position === "right" ? DOCK_DOT_GAP : 0,
          borderRadius: DOCK_DOT / 2,
          backgroundColor: color,
        }
      : {
          width: DOCK_DOT,
          height: DOCK_DOT,
          marginTop: DOCK_DOT_GAP,
          borderRadius: DOCK_DOT / 2,
          backgroundColor: color,
        };
  const runningDot = (color: string) => <View style={dotStyle(color)} />;
  return (
    <View
      style={
        vertical
          ? {
              // Anchored to the edge, centered vertically; out of
              // the shell column's flow so the desktop keeps the
              // full height and the pill overlays it.
              position: "absolute",
              left: pillLeft,
              top: pillTop,
            }
          : {
              flexDirection: "row",
              justifyContent: "center",
              paddingBottom: DOCK_BOTTOM_MARGIN,
              // No background: the desktop shows through around the pill.
            }
      }
    >
      {/* Glass edge: a 1px ring behind the pill. */}
      <View
        style={{
          backgroundColor: glass.edge,
          borderRadius: DOCK_RADIUS + 1,
          padding: 1,
        }}
      >
        <BlurView
          intensity={60}
          tint={props.mode === "light" ? "light" : "dark"}
          style={{
            flexDirection: vertical ? "column" : "row",
            alignItems: vertical ? "flex-start" : "flex-end",
            backgroundColor: glass.fill,
            borderRadius: DOCK_RADIUS,
            paddingLeft: vertical ? DOCK_PAD_Y : DOCK_PAD_X,
            paddingRight: vertical ? DOCK_PAD_Y : DOCK_PAD_X,
            paddingTop: vertical ? DOCK_PAD_X : DOCK_PAD_Y,
            paddingBottom: vertical ? DOCK_PAD_X : DOCK_PAD_Y,
          }}
        >
          {/* The preview order mid-drag: the others in order, with
              the dragged tile's slot held open at the live insertion
              index — the pill keeps its size, so nothing else
              shifts. Outside a drag this is the app order. */}
          {preview.map((entry, i) => {
            // Quantized to 0.05px: unchanged faces compare
            // equal in DockTile's memo and skip re-render.
            const ts =
              mag !== null && !dragging
                ? Math.round(
                    magnifiedTileSize(
                      mag.axis - (centers[i] ?? mag.axis),
                      tile,
                      mag.amp,
                    ) * 20,
                  ) / 20
                : tile;
            if (entry === null) {
              return (
                <View
                  key="drag-slot"
                  style={
                    vertical
                      ? {
                          height: tile,
                          width: tile + DOCK_DOT_GAP + DOCK_DOT,
                          marginTop: i === 0 ? 0 : DOCK_GAP,
                        }
                      : {
                          width: tile,
                          marginLeft: i === 0 ? 0 : DOCK_GAP,
                        }
                  }
                />
              );
            }
            const app = entry;
            // The index in the full app list (the drag hook resolves
            // through it): the preview order and the app order agree
            // outside a drag, and findIndex keeps it right for a
            // tile pressed mid-drag too.
            const appIndex = props.apps.findIndex((a) => a.id === app.id);
            // Notification badge (mockup): the red count circle at
            // the tile's top-right. It sits inside the tile's
            // Pressable, so tapping it launches the app — the badge
            // is the tile's, not a separate control.
            const badgeCount = props.badges?.[app.id] ?? 0;
            const badgeSize = popApp === app.id ? 22 : 18;
            const dotColor = props.running.has(app.id)
              ? props.focusedAppId === app.id
                ? accentFill
                : "#ffffff"
              : "#00000000";
            return (
              <DockTile
                key={app.id}
                app={app}
                appIndex={appIndex}
                index={i}
                ts={ts}
                tile={tile}
                position={position}
                mode={props.mode ?? "dark"}
                badgeCount={badgeCount}
                badgeSize={badgeSize}
                dotColor={dotColor}
                onPressTile={onPressTile}
                onContextTile={onContextTile}
              />
            );
          })}
          {/* Minimized windows (gap unit 36): a separator, then one
              tile per minimized window. The tile face is the app's
              (looked up in the dock list; an app the dock does not
              carry gets a grey monogram from its title), with the
              window title on a strip across the tile's bottom —
              two minimized windows of one app stay tellable apart.
              A click restores (focusApp; Genesis unminimizes on
              activate); a right-click opens the same dock menu as
              the app tile. Not draggable: minimized tiles are not
              part of the dock order. */}
          {minimized.length > 0 ? (
            <View
              key="minimized-separator"
              style={
                vertical
                  ? {
                      // Horizontal rule across the tile column,
                      // offset past the dot on a left dock.
                      height: DOCK_SEPARATOR_W,
                      width: tile,
                      marginTop: DOCK_GAP,
                      marginLeft:
                        position === "left" ? DOCK_DOT_GAP + DOCK_DOT : 0,
                      backgroundColor: DOCK_SEPARATOR_COLOR,
                    }
                  : {
                      width: DOCK_SEPARATOR_W,
                      height: tile,
                      marginLeft: DOCK_GAP,
                      marginBottom: DOCK_DOT_GAP + DOCK_DOT,
                      backgroundColor: DOCK_SEPARATOR_COLOR,
                    }
              }
            />
          ) : null}
          {minimized.map((win) => {
            const app: ShellApp = props.apps.find((a) => a.id === win.appId) ?? {
              id: win.appId,
              name: win.title || win.appId,
              color: "#6b7280",
              glyph: (win.title || win.appId).charAt(0).toUpperCase() || "?",
              singleInstance: true,
            };
            const radius = appIconSizeFor(tile).iconRadius;
            return (
              <View key={"minimized-" + win.key} style={slotStyle(1)}>
                {position === "left" ? runningDot("#ffffff") : null}
                <Pressable
                  onPress={() => {
                    if (props.onRestoreMinimized) props.onRestoreMinimized(win.appId);
                    else props.onLaunch(win.appId);
                  }}
                  onContextMenu={(ev: ContextMenuEvent) =>
                    props.onTileContextMenu(win.appId, ev)
                  }
                  style={{
                    width: tile,
                    height: tile,
                  }}
                >
                  {tileFace(app, tile)}
                  {win.title !== "" ? (
                    <View
                      style={{
                        position: "absolute",
                        left: 0,
                        right: 0,
                        bottom: 0,
                        backgroundColor: "#00000088",
                        borderBottomLeftRadius: radius,
                        borderBottomRightRadius: radius,
                        paddingLeft: 3,
                        paddingRight: 3,
                        paddingTop: 1,
                        paddingBottom: 1,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 9,
                          color: "#ffffff",
                          textAlign: "center",
                        }}
                      >
                        {win.title}
                      </Text>
                    </View>
                  ) : null}
                </Pressable>
                {/* The window exists, so the running dot shows —
                    same spacer as the app tiles, keeping the slots
                    aligned. */}
                {position === "left" ? null : runningDot("#ffffff")}
              </View>
            );
          })}
        </BlurView>
        {/* No top highlight strip — it read as a bright line along
            the pill's top edge on the GF65 (removed 2026-12-18). */}
        {/* Edge shade, same shape, for depth: along the bottom
            at the bottom, along the anchored edge on a side. */}
        <View
          style={
            position === "left"
              ? {
                  position: "absolute",
                  left: 1,
                  top: 1,
                  bottom: 1,
                  width: 1,
                  backgroundColor: glass.shade,
                  borderRadius: DOCK_RADIUS,
                }
              : position === "right"
                ? {
                    position: "absolute",
                    right: 1,
                    top: 1,
                    bottom: 1,
                    width: 1,
                    backgroundColor: glass.shade,
                    borderRadius: DOCK_RADIUS,
                  }
                : {
                    position: "absolute",
                    left: 1,
                    right: 1,
                    bottom: 1,
                    height: 1,
                    backgroundColor: glass.shade,
                    borderRadius: DOCK_RADIUS,
                  }
          }
        />
      </View>
      {/* The dragged tile, floating at the pointer mid-drag: a plain
          View, never a Pressable, so it cannot swallow a press — and
          mid-drag all pointer handling is host-level anyway (motion /
          release never hit-test), like the marquee band. */}
      {dragging && dragFrom !== null && reorder.dragPoint
        ? (() => {
            const dragged = props.apps.find((a) => a.id === pressedIdRef.current);
            if (!dragged) return null;
            return (
              <View
                style={{
                  position: "absolute",
                  left: reorder.dragPoint.x - rootLeft - tile / 2,
                  top: reorder.dragPoint.y - rootTop - tile / 2,
                  width: tile,
                  height: tile,
                }}
              >
                {tileFace(dragged, tile)}
              </View>
            );
          })()
        : null}
    </View>
  );
}
