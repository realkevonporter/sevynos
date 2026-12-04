// SevynOS v2 — Files grid-view geometry (macOS-look program, Files grid/list toggle).
//
// Pure layout math for the grid (icon) view, shared by the Files
// render and its marquee/drag hit-tests so the two cannot drift
// apart (the same pattern as the list constants at the top of
// Files.tsx and desktopColumns in DesktopIcons.tsx). All sizes come
// from tokens.files (layout manifest §3b): cell 96×108, pitch 12,
// icon 64, label 13.
//
// Coordinates are ScrollView border-box coords — the frame
// indicesInListRect already uses: the list content starts
// GRID_PAD_X in from the ScrollView's left edge and GRID_PAD_TOP
// below its top edge (the list's LIST_PAD_X / LIST_PAD_TOP — the
// grid keeps the list's content padding). The render positions
// cells inside a wrapper View that starts at that content origin,
// so a cell's wrapper-local left/top is its rect minus the pads.
//
// Slots count the ".." cell as slot 0 when the path is not the
// root; entries start at slot 1 then (slot 0 at the root). A slot
// is navigation ("..") or an entry — the caller maps a slot to an
// entry index by subtracting the ".." offset, and never selects
// the ".." slot.

import { tokens } from "../../rn/renderer/tokens";
import type { MarqueeRect } from "../../rn/renderer/marquee";

export type FilesView = "list" | "grid";

/** The stored view, repaired to list when unknown (a fresh system has no key). */
export function normalizeFilesView(value: string | null): FilesView {
  return value === "grid" ? "grid" : "list";
}

const CELL_WIDTH = tokens.files.gridCellWidth;
const CELL_HEIGHT = tokens.files.gridCellHeight;
const PITCH = tokens.files.gridPitch;
/** The list's content padding, shared by the grid. */
export const GRID_PAD_X = 12;
export const GRID_PAD_TOP = 8;
/** One cell plus its pitch — the grid's column/row step. */
const CELL_STEP_X = CELL_WIDTH + PITCH;
const CELL_STEP_Y = CELL_HEIGHT + PITCH;

/**
 * Columns in the grid for a list of width listWidth (the
 * ScrollView's width: surface minus the sidebar). A row of N cells
 * spans N*96 + (N−1)*12 inside the padded content width, so N is
 * the largest fit — one more than floor(content/108) when 96–107px
 * remain, because the last cell needs no trailing pitch (the
 * manifest's floor((contentWidth − 24) / 108) under-counts by one
 * in that band; the absolute layout is the exact fit).
 */
export function filesGridColumns(listWidth: number): number {
  const contentWidth = listWidth - 2 * GRID_PAD_X;
  return Math.max(1, Math.floor((contentWidth + PITCH) / CELL_STEP_X));
}

/** Rows for slots cells in columns columns (0 when there are no cells). */
export function filesGridRows(slots: number, columns: number): number {
  if (slots <= 0) return 0;
  return Math.ceil(slots / columns);
}

/**
 * The wrapper height for rows rows of cells: the cells sit at
 * row*120, the last one 108 tall, so the wrapper ends 12px short
 * of a full pitch (0 when there are no rows — the empty-directory
 * text follows as a normal child).
 */
export function filesGridWrapperHeight(rows: number): number {
  if (rows <= 0) return 0;
  return rows * CELL_STEP_Y - PITCH;
}

/** The rect of cell slot in columns columns, in ScrollView coords. */
export function filesGridCellRect(slot: number, columns: number): MarqueeRect {
  const row = Math.floor(slot / columns);
  const column = slot % columns;
  return {
    x: GRID_PAD_X + column * CELL_STEP_X,
    y: GRID_PAD_TOP + row * CELL_STEP_Y,
    width: CELL_WIDTH,
    height: CELL_HEIGHT,
  };
}

/**
 * The slot at content point (x, y), or null when the point lands
 * in the pitch gutter between cells, past the last column, or past
 * the last slot. A point on a cell's edge belongs to that cell
 * (the rects are half-open, like indicesInRect).
 */
export function filesGridSlotAt(
  x: number,
  y: number,
  columns: number,
  slots: number,
): number | null {
  const column = Math.floor((x - GRID_PAD_X) / CELL_STEP_X);
  const row = Math.floor((y - GRID_PAD_TOP) / CELL_STEP_Y);
  if (column < 0 || column >= columns || row < 0) return null;
  if (x - GRID_PAD_X - column * CELL_STEP_X >= CELL_WIDTH) return null;
  if (y - GRID_PAD_TOP - row * CELL_STEP_Y >= CELL_HEIGHT) return null;
  const slot = row * columns + column;
  return slot < slots ? slot : null;
}

/**
 * An accent fill at the given alpha, as an rgba() string — the
 * format the shell already uses (Wallpaper.tsx). The grid's
 * selection tint is the accent's light fill at
 * tokens.files.selectionAlpha.light.
 */
export function accentTint(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return "rgba(" + r + ", " + g + ", " + b + ", " + alpha + ")";
}
