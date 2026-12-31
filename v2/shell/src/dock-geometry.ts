// SevynOS v2 — dock pill geometry (pure; no host, no React).
//
// Extracted from Dock.tsx so the shrink-to-fit math is node-testable
// (test/dock-geometry-test.js) without bundling the renderer. Dock.tsx
// re-exports everything here, so existing imports are unchanged.
//
// The guarantee this module owns: the centered pill NEVER eats into
// DOCK_SIDE_MARGIN, at any tile count. The old math floored the tile
// at 40px, so at 33 tiles on a 1920 surface the tile computed to 38,
// floored back up to 40, and the pill came out 1792 wide — a 64px
// margin, under the AI launcher (GF65, 2026-12-30). Now the margin
// wins over both the tile floor and the gap:
//   1. tiles shrink from DOCK_MAX_TILE toward DOCK_MIN_TILE at the
//      full DOCK_GAP;
//   2. past that, the gap shrinks toward DOCK_MIN_GAP so tiles can
//      hold DOCK_MIN_TILE;
//   3. past that, tiles shrink below DOCK_MIN_TILE (to 1px) rather
//      than widen the pill past the margin cap.
// Only a count so large that 1px tiles + 2px gaps + padding exceed
// the cap can break the margin — that is physical, not a floor bug.

export const DOCK_MAX_TILE = 56;
// The tile size the gap starts shrinking to defend. NOT a floor:
// restingTileSize may return less when even DOCK_MIN_GAP cannot fit
// this size inside the margin cap.
export const DOCK_MIN_TILE = 24;
// Gap 14 / pad 12 (2026-12-18, Kevon: "the apps has no space in
// between"): the icon face paints at 112% of the tile, so an 8px
// slot gap left only ~1px between icon faces. 14px leaves ~7px
// of visible glass between faces at the 56px resting tile.
export const DOCK_GAP = 14;
export const DOCK_MIN_GAP = 2;
export const DOCK_PAD_X = 12;
export const DOCK_PAD_Y = 8;
export const DOCK_BOTTOM_MARGIN = 8;
// Side margin (2026-12-30, Kevon: dock needs a wider horizontal
// margin so the AI launcher doesn't overlap it): the AI button
// sits bottom-right at tokens.chat.buttonOffset (16) with size
// tokens.chat.buttonSize (56), so its left edge is 72px from the
// right edge. Reserving 88px on each side keeps the centered
// bottom pill's right edge 16px clear of the button at every
// width (tiles shrink to fit the narrower cap), and the same
// reserve on the vertical axis keeps a left/right pill's ends
// clear of the button and the top bar.
export const DOCK_SIDE_MARGIN = 88;
export const DOCK_DOT = 4;
export const DOCK_DOT_GAP = 4;
// The minimized-section separator (gap unit 36): a 1px rule with a
// normal tile gap on each side, so it costs gap + 1 beyond the
// tiles themselves.
export const DOCK_SEPARATOR_W = 1;
export const DOCK_SEPARATOR_COLOR = "#ffffff33";

// Extra fixed pill length the minimized section costs beyond its
// tiles (gap unit 36): the separator rule plus one gap. Zero when
// nothing is minimized — the apps-only geometry is unchanged.
export function minimizedExtraWidth(
  minimizedCount: number,
  gap: number = DOCK_GAP,
): number {
  return minimizedCount > 0 ? gap + DOCK_SEPARATOR_W : 0;
}

// The gap for n tiles on an axis of axisLength: DOCK_GAP while tiles
// can hold DOCK_MIN_TILE at that gap, shrinking toward DOCK_MIN_GAP
// past that. extraFixed is minimizedExtraWidth's separator cost at
// the returned gap (restingGeometry solves the two together).
export function restingGap(
  n: number,
  axisLength: number,
  extraFixed: number = 0,
): number {
  if (n <= 1) return DOCK_GAP;
  const cap = axisLength - 2 * DOCK_SIDE_MARGIN;
  const gapFit = Math.floor(
    (cap - 2 * DOCK_PAD_X - extraFixed - n * DOCK_MIN_TILE) / (n - 1),
  );
  return Math.max(DOCK_MIN_GAP, Math.min(DOCK_GAP, gapFit));
}

// Resting tile size for n tiles (apps + minimized) on an axis of
// axisLength: as large as possible up to DOCK_MAX_TILE, shrinking so
// the whole pill fits between the side margins. No minimum floor —
// the margin cap is the hard constraint (see the header).
export function restingTileSize(
  n: number,
  axisLength: number,
  extraFixed: number = 0,
  gap: number = restingGap(n, axisLength, extraFixed),
): number {
  if (n <= 0) return DOCK_MAX_TILE;
  const cap = axisLength - 2 * DOCK_SIDE_MARGIN;
  const fixed = 2 * DOCK_PAD_X + (n - 1) * gap + extraFixed;
  return Math.max(1, Math.min(DOCK_MAX_TILE, Math.floor((cap - fixed) / n)));
}

export function restingPillWidth(
  n: number,
  tile: number,
  extraFixed: number = 0,
  gap: number = DOCK_GAP,
): number {
  if (n <= 0) return 2 * DOCK_PAD_X;
  return 2 * DOCK_PAD_X + n * tile + (n - 1) * gap + extraFixed;
}

export function restingPillHeight(tile: number): number {
  return 2 * DOCK_PAD_Y + tile + DOCK_DOT_GAP + DOCK_DOT;
}

export interface DockGeometry {
  tile: number;
  gap: number;
  extraFixed: number;
  pillLength: number;
}

// Tile + gap + separator cost solved together for totalTiles tiles
// (apps + minimizedCount minimized) on an axis of axisLength. This
// is what Dock renders with; the single-value helpers above are the
// same math for callers that only need one number. The separator
// costs one extra gap slot, so the gap fit counts it.
export function restingGeometry(
  totalTiles: number,
  axisLength: number,
  minimizedCount: number = 0,
): DockGeometry {
  if (totalTiles <= 0) {
    return {
      tile: DOCK_MAX_TILE,
      gap: DOCK_GAP,
      extraFixed: 0,
      pillLength: 2 * DOCK_PAD_X,
    };
  }
  const cap = axisLength - 2 * DOCK_SIDE_MARGIN;
  const separator = minimizedCount > 0 ? DOCK_SEPARATOR_W : 0;
  const gapSlots = totalTiles - 1 + (minimizedCount > 0 ? 1 : 0);
  const gap =
    gapSlots <= 0
      ? DOCK_GAP
      : Math.max(
          DOCK_MIN_GAP,
          Math.min(
            DOCK_GAP,
            Math.floor(
              (cap - 2 * DOCK_PAD_X - separator - totalTiles * DOCK_MIN_TILE) /
                gapSlots,
            ),
          ),
        );
  const extraFixed = minimizedExtraWidth(minimizedCount, gap);
  const tile = restingTileSize(totalTiles, axisLength, extraFixed, gap);
  return {
    tile,
    gap,
    extraFixed,
    pillLength: restingPillWidth(totalTiles, tile, extraFixed, gap),
  };
}

// Resting centers of the app tiles, left to right, for a surface of
// width surfaceWidth: the pill is centered, so the first tile's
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
  gap: number = DOCK_GAP,
): number[] {
  const pillLeft =
    (surfaceWidth - restingPillWidth(totalTiles, tile, extraFixed, gap)) / 2;
  const centers: number[] = [];
  for (let i = 0; i < appCount; i += 1) {
    centers.push(pillLeft + DOCK_PAD_X + tile / 2 + i * (tile + gap));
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
  gap: number = restingGap(n, surfaceHeight, extraFixed),
): number {
  return restingTileSize(n, surfaceHeight, extraFixed, gap);
}

// Pill length along the edge (its height when vertical).
export function restingPillHeightVertical(
  n: number,
  tile: number,
  extraFixed: number = 0,
  gap: number = DOCK_GAP,
): number {
  return restingPillWidth(n, tile, extraFixed, gap);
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
  gap: number = DOCK_GAP,
): number[] {
  const pillTop =
    (surfaceHeight - restingPillHeightVertical(totalTiles, tile, extraFixed, gap)) /
    2;
  const centers: number[] = [];
  for (let i = 0; i < appCount; i += 1) {
    centers.push(pillTop + DOCK_PAD_X + tile / 2 + i * (tile + gap));
  }
  return centers;
}
