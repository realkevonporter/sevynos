// SevynOS v2 — icon drag / dock reorder (gap build unit 17,
// audit #20).
//
// One local drag gesture, two surfaces (the dock and the desktop
// icons): a press arms it, moves past the threshold show the icon
// following the pointer while the others slide aside to the live
// insertion slot, and release commits the new order. The drag never
// leaves the shell window — unlike the file drag (unit 15) there is
// no Wayland DnD handoff, no cross-client drop: a dock tile dropped
// outside the dock cancels (there is no unpin concept — every
// installed app is always in the dock).
//
// The state machine is the file drag's (drag.ts): the row's onPress
// arms it, the click runs at release time through onClick when the
// press never became a drag, and a drag cannot start while a menu
// is open (canDrag). Keyboard activation has no position, so it is
// never a drag start — the caller's onPress runs as before.
//
// Pure helpers (the reorder op, the persisted-order application,
// the insertion math) are exported for the node tests; the hook
// itself is exercised by the shell e2e test through the mock host.
import * as React from "react";
import {
  subscribePointerMove,
  subscribePointerUp,
  type PressEvent,
} from "./sevyn-renderer";

/** A press becomes a drag after moving this far (px), so a click
 *  that jitters a pixel does not start one — same as the file drag
 *  and the marquee. */
export const ICON_DRAG_THRESHOLD_PX = 4;

/**
 * Move an item within a list: remove at `from`, insert at `to`
 * (clamped to the list). No-op when `from === to` or either index
 * is out of range — a drop back on its own slot changes nothing.
 */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length) return [...list];
  const clampedTo = Math.max(0, Math.min(list.length - 1, to));
  if (clampedTo === from) return [...list];
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(clampedTo, 0, item);
  return next;
}

/**
 * Apply a persisted order to items: the stored ids first, in
 * stored order (only those still present), then everything else in
 * its default order. A stale stored id is dropped; a new item
 * appends at the end. Null order (no file yet) is the default.
 */
export function applyOrder<T>(
  items: readonly T[],
  order: readonly string[] | null,
  key: (item: T) => string,
): T[] {
  if (!order) return [...items];
  const byKey = new Map(items.map((item) => [key(item), item]));
  const next: T[] = [];
  for (const id of order) {
    const item = byKey.get(id);
    if (item !== undefined) {
      next.push(item);
      byKey.delete(id);
    }
  }
  for (const item of items) {
    if (byKey.has(key(item))) next.push(item);
  }
  return next;
}

/**
 * The dock insertion index for a pointer x: the number of *other*
 * tiles whose resting center is left of the pointer. The boundary
 * is the neighbor's center — crossing it slides the dragged tile
 * past that tile. `centers` are the resting centers of all n tiles,
 * in order; `fromIndex` is the dragged tile's own slot (excluded
 * from the count, so dropping back on its own slot is index `from`).
 */
export function dockInsertionIndex(
  pointerX: number,
  fromIndex: number,
  centers: readonly number[],
): number {
  let index = 0;
  for (let i = 0; i < centers.length; i += 1) {
    if (i !== fromIndex && centers[i] < pointerX) index += 1;
  }
  return Math.max(0, Math.min(centers.length - 1, index));
}

export interface DesktopGrid {
  /** ICON_LEFT, in desktop coords. */
  readonly left: number;
  /** ICON_TOP, in desktop coords. */
  readonly top: number;
  /** ITEM_WIDTH + HORIZONTAL_GAP. */
  readonly cellWidth: number;
  /** ITEM_HEIGHT + VERTICAL_GAP. */
  readonly cellHeight: number;
}

/**
 * The desktop target cell for a pointer position (desktop coords —
 * the caller subtracts the top bar): the row-major cell under the
 * pointer, clamped to the last cell. Dropping on a cell puts the
 * dragged icon in that cell (the icon there shifts into the
 * dragged icon's old cell — the same swap the dock does).
 */
export function desktopTargetIndex(
  x: number,
  y: number,
  columns: number,
  count: number,
  grid: DesktopGrid,
): number {
  if (count <= 0) return 0;
  const col = Math.max(
    0,
    Math.min(columns - 1, Math.floor((x - grid.left) / grid.cellWidth)),
  );
  const rows = Math.max(1, Math.ceil(count / columns));
  const row = Math.max(
    0,
    Math.min(rows - 1, Math.floor((y - grid.top) / grid.cellHeight)),
  );
  return Math.max(0, Math.min(count - 1, row * columns + col));
}

export interface ReorderDragOptions {
  // Whether a drag may start at all (false while a menu is open).
  canDrag?: () => boolean;
  // The live insertion index for a pointer position (window coords),
  // or null when the pointer is not over a commit zone. Called on
  // every move and once on release; read geometry from a ref at
  // call time, never from a captured value.
  insertionIndexAt: (x: number, y: number) => number | null;
  // Commit a drop: the dragged item moves from `fromIndex` to
  // `toIndex` in the caller's order.
  onDrop: (fromIndex: number, toIndex: number) => void;
  // The press turned out to be a click (released without dragging).
  // Receives the press event and the pressed item's index.
  onClick: (ev: PressEvent, fromIndex: number) => void;
}

export interface ReorderDragHandle {
  // The onPress a drag-source item installs: arms the drag and
  // returns true when the press is a drag start (the item's click
  // then moves to onClick at release time); false when no drag
  // started, so the item's onPress runs as before.
  beginDrag: (ev: PressEvent, fromIndex: number) => boolean;
  // True once the pointer crossed the threshold mid-drag.
  dragging: boolean;
  // The dragged item's index, or null when no drag is armed.
  dragFrom: number | null;
  // The pointer position while dragging, or null.
  dragPoint: { x: number; y: number } | null;
  // The live insertion index while dragging, or null.
  liveIndex: number | null;
}

interface DragSession {
  pressEv: PressEvent;
  fromIndex: number;
  pressX: number;
  pressY: number;
  // False until the pointer crosses the threshold (a click until
  // then); true once the icon is following the pointer.
  dragging: boolean;
}

export function useReorderDrag(options: ReorderDragOptions): ReorderDragHandle {
  const [drag, setDrag] = React.useState<{
    from: number;
    point: { x: number; y: number };
    index: number;
  } | null>(null);
  const sessionRef = React.useRef<DragSession | null>(null);
  const optionsRef = React.useRef(options);
  optionsRef.current = options;

  // Synchronous motion throttle: pointer motion arrives faster than
  // a present completes (each present ends in a vsync-blocking
  // eglSwapBuffers, so one present costs up to a frame when motion
  // outruns the refresh rate), so rendering every motion renders
  // stale positions and the icon trails the pointer — the dispatch
  // loop falls behind by the queue depth. Render at most once per
  // ~16ms, synchronously in the move handler, with the freshest
  // recorded position: the handler returns true exactly when it
  // changed state, so the renderer flushes + presents in the same
  // dispatch. Motions inside the window only record the latest
  // position and return false, so no present is spent on them. This
  // must stay synchronous — the previous setTimeout(flushDrag, 0)
  // coalescing never presented on the real host (the float is the
  // only shell visual that depended on the async scheduler leg, and
  // it never landed), while the drop kept working on the synchronous
  // path. Only the render is throttled — the threshold math below
  // still runs per motion, and the drop still uses the live release
  // coordinates.
  //
  // Tail flush: a throttled motion is only rendered if a later
  // motion arrives past the window — the tail of a drag (the final
  // motion(s) of a burst, e.g. under TCG where the guest dispatches
  // queued motions in bursts) would otherwise never render, and the
  // drag visual freezes at the last committed motion while the
  // pointer has moved on (m9 dock-drag: the float sat one step
  // behind, the live index stayed one behind, and the neighbour
  // under the float read as undefined). So a throttled motion also
  // schedules a flush for the moment the window opens: the timer
  // commits the latest recorded position, and the commit presents
  // (the reconciler presents on every commit). The timer is only a
  // backstop — the synchronous commit above is still the primary
  // path, and a motion past the window commits synchronously and
  // drops the pending flush.
  const lastCommitMsRef = React.useRef(0);
  const latestRef = React.useRef<{ x: number; y: number } | null>(null);
  const flushTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  function commitDrag(x: number, y: number): void {
    const s = sessionRef.current;
    if (!s || !s.dragging) return;
    const index = optionsRef.current.insertionIndexAt(x, y);
    setDrag((prev) => {
      const nextIndex = index ?? prev?.index ?? s.fromIndex;
      if (
        prev &&
        prev.from === s.fromIndex &&
        prev.point.x === x &&
        prev.point.y === y &&
        prev.index === nextIndex
      ) {
        return prev;
      }
      return { from: s.fromIndex, point: { x, y }, index: nextIndex };
    });
  }

  function clearVisuals(): void {
    setDrag(null);
  }

  // Commit the latest recorded position, if the drag is still live
  // and a position is recorded. Idempotent: commitDrag dedupes
  // against the current drag state, so a flush after a synchronous
  // commit is a no-op. The flush is a commit, so it restarts the
  // throttle window from itself — otherwise a burst's tail could
  // present twice inside one frame.
  function flushDrag(): void {
    flushTimerRef.current = null;
    const latest = latestRef.current;
    if (!latest) return;
    lastCommitMsRef.current = Date.now();
    commitDrag(latest.x, latest.y);
  }

  function clearFlushTimer(): void {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }

  React.useEffect(() => {
    const unsubMove = subscribePointerMove((ev) => {
      const s = sessionRef.current;
      if (!s) return false;
      // A leave arrives as far-off motion before the up event; it
      // is not a position, so it must not move the icon or the
      // insertion slot — the last live slot stands until release.
      if (ev.x < 0 || ev.y < 0) return false;
      const dx = ev.x - s.pressX;
      const dy = ev.y - s.pressY;
      if (
        !s.dragging &&
        Math.abs(dx) <= ICON_DRAG_THRESHOLD_PX &&
        Math.abs(dy) <= ICON_DRAG_THRESHOLD_PX
      ) {
        return false;
      }
      // The arming motion always commits: the lift is a state
      // transition, and the recorded position has no deferred flush
      // — a throttled arming motion means the float never appears
      // for a short drag burst. Only position updates while already
      // dragging are throttled to one commit per ~16ms. (Captured
      // before the assignment below: armed is true exactly when
      // this motion is the one that starts the drag.)
      const armed = !s.dragging;
      s.dragging = true;
      // Record the latest position, then render at most once per
      // ~16ms, synchronously: the handler returns true only when it
      // changed state, so the renderer flushes + presents in the
      // same dispatch. Inside the window the motion only updates
      // the recorded position — the next motion past the throttle
      // renders that freshest position.
      latestRef.current = { x: ev.x, y: ev.y };
      const now = Date.now();
      if (!armed && now - lastCommitMsRef.current < 16) {
        // Throttled: schedule the tail flush (see above) so the
        // recorded position renders within ~one frame of the window
        // opening. Coalesced — one pending timer covers every
        // throttled motion; each one only refreshes latestRef.
        if (flushTimerRef.current === null) {
          const delay = Math.max(0, 16 - (now - lastCommitMsRef.current));
          flushTimerRef.current = setTimeout(flushDrag, delay);
        }
        return false;
      }
      // Past the window (or the arming motion): commit synchronously
      // and drop any pending flush — the freshest position is now
      // rendered.
      clearFlushTimer();
      lastCommitMsRef.current = now;
      const latest = latestRef.current;
      commitDrag(latest.x, latest.y);
      return true;
    });
    const unsubUp = subscribePointerUp((ev) => {
      const s = sessionRef.current;
      if (!s) return false;
      // The session ends here: drop any pending tail flush, and —
      // for a real release — commit the latest recorded position
      // before the drop, so the visual and the drop agree. (The
      // drop itself still uses the live release coordinates, which
      // are authoritative.) A leave cancels the drag, so there is
      // nothing to bring current.
      clearFlushTimer();
      if (s.dragging && !ev.left) {
        const latest = latestRef.current;
        if (latest) commitDrag(latest.x, latest.y);
      }
      sessionRef.current = null;
      // A leave is not a release — the pointer left the surface, so
      // a drag cancels and a press that never became a drag is not a
      // click (mouse-up outside the item is no click).
      if (ev.left) {
        // The session ends either way: a press that never crossed
        // the threshold just ends (it was never a drag), and a drag
        // that left is cancelled — a later release must not commit
        // it (the file drag clears its session here too).
        sessionRef.current = null;
        if (!s.dragging) return false;
        clearVisuals();
        return true;
      }
      if (!s.dragging) {
        optionsRef.current.onClick(s.pressEv, s.fromIndex);
        return true;
      }
      clearVisuals();
      const index = optionsRef.current.insertionIndexAt(ev.x, ev.y);
      // A release outside a commit zone cancels — the icon goes home.
      if (index === null) return true;
      optionsRef.current.onDrop(s.fromIndex, index);
      return true;
    });
    return () => {
      clearFlushTimer();
      unsubMove();
      unsubUp();
    };
  }, []);

  function beginDrag(ev: PressEvent, fromIndex: number): boolean {
    // Keyboard activation has no position (see pressEventFrom in
    // the renderer): a drag needs a pointer, so a keyboard press is
    // never a drag start — the item's onPress runs as before.
    if (typeof ev.nativeEvent.x !== "number" || typeof ev.nativeEvent.y !== "number")
      return false;
    if (optionsRef.current.canDrag && !optionsRef.current.canDrag()) return false;
    // A new session starts clean: a flush pending from a previous
    // drag must not commit its recorded position into this one.
    clearFlushTimer();
    sessionRef.current = {
      pressEv: ev,
      fromIndex,
      pressX: ev.nativeEvent.x,
      pressY: ev.nativeEvent.y,
      dragging: false,
    };
    return true;
  }

  return {
    beginDrag,
    dragging: drag !== null,
    dragFrom: drag !== null ? drag.from : null,
    dragPoint: drag !== null ? drag.point : null,
    liveIndex: drag !== null ? drag.index : null,
  };
}
