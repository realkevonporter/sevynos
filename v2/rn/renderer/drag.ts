// SevynOS v2 — file drag between folders/apps (gap build unit 15,
// audit #18).
//
// One drag gesture, two paths. While the pointer stays inside the
// source window the renderer owns the drag (like the marquee, and
// node-testable): the row's onPress arms it, moves past the
// threshold show a drag chip, and release commits the move into
// the folder under the pointer. When the pointer leaves the source
// window mid-drag, the session hands off to a Wayland DnD drag
// owned by the compositor (Sevyn.startFileDrag, text/uri-list,
// MOVE|COPY — the host paints a drag-icon surface carrying the
// dragged label, so the icon follows the cursor across windows)
// and the target client performs the move. The target performs the move in both paths; the source
// never deletes — on drag end it just refreshes.
//
// The handoff trigger is the bounds crossing in the move handler,
// not the pointer leave: Weston never delivers a leave while a
// button is held (Wayland implicit grab — the pressed surface
// keeps pointer focus until release), so a leave-triggered
// handoff can never fire mid-drag there and the drag would end at
// release with no drop. The leave branch in the up handler stays
// for compositors that do deliver it mid-drag (Genesis); either
// path hands off once, guarded by handedOff.
//
// The hook also owns the INCOMING side: while another client's
// drag hovers this window, drag-drop enter/motion/leave/drop
// events arrive through subscribeDragDrop; the hook resolves the
// hover target (via the caller's targetAt) and commits the drop
// through the same onDrop the local path uses.
//
// A press that never crosses the threshold is a click: the row's
// click behaviour runs at release time through onClick, so a
// drag-source row never selects-again-to-open a directory by
// accident. A drag cannot start while a context menu is open
// (canDrag) — a drag must not start under a menu.
//
// Pure helpers (the MIME, the threshold, the hover fill) are
// exported for the node tests; the hook itself is exercised by the
// Files app's node tests through the mock host.
import * as React from "react";
import {
  getSurfaceSizeSnapshot,
  subscribeDragDrop,
  subscribePointerMove,
  subscribePointerUp,
  startFileDrag,
  startServerDrag,
  subscribeServerDrag,
  type DragDropEvent,
  type PressEvent,
} from "./sevyn-renderer";
import { baseName, dirName, joinPath } from "./file-ops";

/** The MIME a file drag offers (and accepts on drop). */
export const FILE_DRAG_MIME = "text/uri-list";
/** A press becomes a drag after moving this far (px), so a click
 *  that jitters a pixel does not start one. */
export const DRAG_THRESHOLD_PX = 4;
/** Hover fill for the drop target under the pointer (violet 15%
 *  — the same accent tint the selection uses in the manifest). */
export const DRAG_HOVER_FILL = "#5B5BD626";

/** One dragged entry: its name, its kind, and the directory it
 *  came from (each entry carries its own source dir — an incoming
 *  drop's paths may come from different folders). */
export interface FileDragEntry {
  name: string;
  kind: "directory" | "file";
  sourceDir: string;
}

/** A drop target: the absolute directory a drop lands in, the
 *  label for the status line, and whether it is a folder or a
 *  volume (the status reads "into <folder>" / "to <volume>"). */
export interface FileDragTarget {
  dir: string;
  label: string;
  kind: "folder" | "volume";
}

export interface FileDragOptions {
  // The drag payload for the pressed row: the selection when the
  // pressed row is in it, else the pressed row alone. Null when
  // no drag may start from this row.
  payloadForPress: (name: string) => FileDragEntry[] | null;
  // Where a drop at window position (x, y) would land, or null
  // when the position is not a drop target.
  targetAt: (x: number, y: number) => FileDragTarget | null;
  // Commit a drop: move the session's entries into the target's
  // directory, and set the status line. The target performs the
  // move in both paths.
  onDrop: (entries: FileDragEntry[], target: FileDragTarget) => void;
  // The row's click behaviour, run at release time when the press
  // never became a drag. Receives the press event (for its
  // modifiers) and the pressed row's name.
  onClick: (ev: PressEvent, name: string) => void;
  // A drag this client started ended: dropped is true when it
  // landed on an accepting target. The source just refreshes.
  onDragEnd?: (dropped: boolean) => void;
  // The drag handed off to the compositor (Wayland DnD): the
  // source stops owning the gesture. The caller clears its
  // local-drag state (e.g. a desktop suppresses its drop tint
  // while its own drag is local, and shows it again once the
  // drag is the compositor's — a handed-off drag re-entering
  // this window is an incoming drop like any other).
  onHandOff?: () => void;
  // Whether a drag may start at all (false while a menu is open).
  canDrag?: () => boolean;
}

export interface FileDragChip {
  label: string;
  x: number;
  y: number;
}

export interface FileDragHandle {
  // The onPress a drag-source row installs: arms the drag and
  // returns true when the press is a drag start (the row's click
  // then moves to onClick at release time); false when no drag
  // started, so the row's onPress runs as before.
  beginDrag: (ev: PressEvent, name: string) => boolean;
  // The drag chip to draw at the root level while a local drag is
  // active (null after the handoff — the compositor owns the drag
  // then, and the target's hover highlight is the feedback).
  dragChip: FileDragChip | null;
  // The drop target currently hovered, or null.
  hoverTarget: FileDragTarget | null;
  // The display name of the active drag session ("photo.png" or
  // "3 items"), or null when no drag is active. The status line
  // reads "Dragging <label>" from this, and "Drop to move …"
  // from hoverTarget.
  dragLabel: string | null;
}

interface DragSession {
  entries: FileDragEntry[];
  pressEv: PressEvent;
  name: string;
  pressX: number;
  pressY: number;
  // False until the pointer crosses the threshold (a click until
  // then); true once the chip is showing.
  dragging: boolean;
  // True once the drag handed off to the compositor.
  handedOff: boolean;
}

function displayNameFor(entries: FileDragEntry[]): string {
  return entries.length === 1 ? entries[0].name : entries.length + " items";
}

/** Same drop target by value (dir + label + kind): targetAt
 *  builds a fresh object per call, so reference equality would
 *  report a change on every motion over the same folder. */
function sameTarget(a: FileDragTarget | null, b: FileDragTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.dir === b.dir && a.label === b.label && a.kind === b.kind;
}

function pathsFor(entries: FileDragEntry[]): string[] {
  return entries.map((e) => joinPath(e.sourceDir, e.name));
}

/**
 * The text/uri-list body for a server drag (Genesis drag-start):
 * one file:// URI per line, CRLF-separated with a trailing CRLF
 * (RFC 2483). Percent-encoding mirrors the host's fileUriForPath
 * (v2/rn/host/file-drag.h): only the RFC 3986 unreserved set and
 * "/" ride unencoded, everything else (spaces, UTF-8, #, ?) is
 * percent-encoded so the list stays one URI per line.
 */
export function uriListForPaths(paths: readonly string[]): string {
  const encode = (path: string): string => {
    let out = "file://";
    for (const byte of new TextEncoder().encode(path)) {
      const c = String.fromCharCode(byte);
      if (/[A-Za-z0-9\-_.~/]/.test(c)) {
        out += c;
      } else {
        out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
      }
    }
    return out;
  };
  return paths.map((p) => encode(p) + "\r\n").join("");
}

/**
 * Build a drag session from dropped paths (the incoming side):
 * each path becomes one entry, its name from the path, its source
 * dir from the path's parent. The kind is "file" — the move
 * resolution uses only the name and the path, and the CLI move
 * handles directories either way.
 */
export function entriesForDroppedPaths(paths: readonly string[]): FileDragEntry[] {
  return paths.map((p) => ({
    name: baseName(p),
    kind: "file" as const,
    sourceDir: dirName(p),
  }));
}

export function useFileDrag(options: FileDragOptions): FileDragHandle {
  const [chip, setChip] = React.useState<FileDragChip | null>(null);
  const [hover, setHover] = React.useState<FileDragTarget | null>(null);
  const [label, setLabel] = React.useState<string | null>(null);
  const sessionRef = React.useRef<DragSession | null>(null);
  // The hover target, mirrored in a ref so the drag-drop listener
  // can report whether the hover actually changed (the listener
  // contract: true only when state changed — a motion over the same
  // folder must not re-present).
  const hoverRef = React.useRef<FileDragTarget | null>(null);
  const optionsRef = React.useRef(options);
  optionsRef.current = options;

  // Clear the local drag visuals (chip + hover), keeping the
  // session itself — the dragend event ends the session.
  function clearVisuals(): void {
    setChip(null);
    setHover(null);
    hoverRef.current = null;
  }

  function endSession(): void {
    sessionRef.current = null;
    clearVisuals();
    setLabel(null);
  }

  // Hand the active drag to the compositor (Wayland DnD): the
  // source stops owning the gesture, the chip clears, and the
  // dragend event ends the session (the source just refreshes).
  // False from startFileDrag (headless, no data device) ends the
  // session at once — there is no drag to finish. The display
  // label rides along so the host can paint the drag icon (PR 7):
  // without it the compositor renders no icon at all.
  function handOff(s: DragSession): void {
    // Genesis server drag first (drag-start): Genesis owns the
    // payload and reports the outcome through subscribeServerDrag
    // (below). A refusal (locked, no press held, payload over
    // the bridge cap) falls back to the Wayland file drag.
    const paths = pathsFor(s.entries);
    const started =
      startServerDrag(
        [{ mime: FILE_DRAG_MIME, data: uriListForPaths(paths) }],
        ["copy", "move"],
      ) || startFileDrag(paths, displayNameFor(s.entries));
    s.handedOff = true;
    clearVisuals();
    if (optionsRef.current.onHandOff) optionsRef.current.onHandOff();
    if (!started) endSession();
  }

  React.useEffect(() => {
    const unsubMove = subscribePointerMove((ev) => {
      const s = sessionRef.current;
      if (!s || s.handedOff) return false;
      const dx = ev.x - s.pressX;
      const dy = ev.y - s.pressY;
      if (!s.dragging) {
        if (Math.abs(dx) <= DRAG_THRESHOLD_PX && Math.abs(dy) <= DRAG_THRESHOLD_PX)
          return false;
        s.dragging = true;
        setLabel(displayNameFor(s.entries));
      }
      // Weston never delivers a pointer leave while a button is
      // held (Wayland implicit grab): the pressed surface keeps
      // pointer focus until release, so the leave-triggered
      // handoff in the up handler below can never fire mid-drag —
      // the drag would end at release with no drop (m9, five
      // runs: press confirmed delivered, no startFileDrag, no
      // drop). Hand off here instead, the moment the pointer
      // leaves the surface bounds. On Genesis the leave arrives
      // mid-drag and hands off there; handedOff guards the second
      // path either way.
      const { width, height } = getSurfaceSizeSnapshot();
      if (ev.x < 0 || ev.y < 0 || ev.x >= width || ev.y >= height) {
        handOff(s);
        return true;
      }
      const nextHover = optionsRef.current.targetAt(ev.x, ev.y);
      setChip({ label: displayNameFor(s.entries), x: ev.x, y: ev.y });
      setHover(nextHover);
      return true;
    });
    const unsubUp = subscribePointerUp((ev) => {
      const s = sessionRef.current;
      if (!s || s.handedOff) return false;
      // A leave is not a release — the pointer left the surface
      // mid-drag, so hand the drag to the compositor (when it
      // started) instead of committing a drop at the last known
      // position. On Weston this branch never fires mid-drag (the
      // implicit grab holds the leave until release); the move
      // handler above hands off on the bounds crossing instead.
      // A press that never crossed the threshold just ends: it
      // was never a drag.
      if (ev.left) {
        if (!s.dragging) {
          sessionRef.current = null;
          return false;
        }
        handOff(s);
        return true;
      }
      // A release: a drag commits into the folder under the
      // pointer (or cancels over empty space — a cancelled drag
      // is not a refusal, so no status); a press that never
      // crossed the threshold is the row's click, at release time.
      if (!s.dragging) {
        sessionRef.current = null;
        optionsRef.current.onClick(s.pressEv, s.name);
        // The click changed state (selection + status), so the
        // renderer must re-present — the marquee's up handler
        // returns true on its click path for the same reason.
        return true;
      }
      const target = optionsRef.current.targetAt(ev.x, ev.y);
      sessionRef.current = null;
      clearVisuals();
      setLabel(null);
      if (target) optionsRef.current.onDrop(s.entries, target);
      return true;
    });
    const unsubDrop = subscribeDragDrop((ev: DragDropEvent) => {
      const opts = optionsRef.current;
      const s = sessionRef.current;
      // The end of a drag this client started: the compositor
      // owns the drag now, so the session ends here. Dropped
      // means it landed on an accepting target — the source just
      // refreshes (the target performed the move).
      if (ev.type === "dragend") {
        if (!s) return false;
        const dropped = ev.dropped === true;
        endSession();
        if (opts.onDragEnd) opts.onDragEnd(dropped);
        return true;
      }
      // Our own handed-off drag re-entering this window: the
      // drop commits through the same onDrop as a local drag.
      // Any other client's drag hovers here the same way.
      // Enter always consumes (the host accepts the offer on a
      // true return, even over a non-target position — the drop
      // itself is what needs a target); motion consumes only
      // when the hover target changed, so a motion over the same
      // folder costs no present.
      if (ev.type === "enter" || ev.type === "motion") {
        if (ev.type === "enter" && ev.mimes && !ev.mimes.includes(FILE_DRAG_MIME))
          return false;
        const target = opts.targetAt(ev.x, ev.y);
        const changed = !sameTarget(target, hoverRef.current);
        hoverRef.current = target;
        if (changed) setHover(target);
        return ev.type === "enter" ? true : changed;
      }
      if (ev.type === "leave") {
        const changed = hoverRef.current !== null;
        hoverRef.current = null;
        setHover(null);
        return changed;
      }
      if (ev.type === "drop") {
        const paths = ev.paths ?? [];
        hoverRef.current = null;
        setHover(null);
        if (paths.length === 0) return true;
        const target = opts.targetAt(ev.x, ev.y);
        if (!target) return true;
        const entries = s && s.handedOff ? s.entries : entriesForDroppedPaths(paths);
        opts.onDrop(entries, target);
        return true;
      }
      return false;
    });
    // Server-drag outcome (Genesis drag-start): dropped/finished
    // end the session as a drop, cancelled as a cancel — the
    // same onDragEnd contract as the Wayland dragend above.
    // Only a handed-off session listens; accepted/action are
    // progress, not ends.
    const unsubServerDrag = subscribeServerDrag((ev) => {
      const s = sessionRef.current;
      if (!s || !s.handedOff) return;
      if (ev.event === "drag-dropped" || ev.event === "drag-finished") {
        endSession();
        if (optionsRef.current.onDragEnd) optionsRef.current.onDragEnd(true);
      } else if (ev.event === "drag-cancelled") {
        endSession();
        if (optionsRef.current.onDragEnd) optionsRef.current.onDragEnd(false);
      }
    });
    return () => {
      unsubMove();
      unsubUp();
      unsubDrop();
      unsubServerDrag();
    };
  }, []);

  function beginDrag(ev: PressEvent, name: string): boolean {
    // Keyboard activation has no position (see pressEventFrom in
    // the renderer): a drag needs a pointer, so a keyboard press is
    // never a drag start — the row's onPress runs as before.
    if (typeof ev.nativeEvent.x !== "number" || typeof ev.nativeEvent.y !== "number")
      return false;
    if (optionsRef.current.canDrag && !optionsRef.current.canDrag()) return false;
    const entries = optionsRef.current.payloadForPress(name);
    if (!entries || entries.length === 0) return false;
    sessionRef.current = {
      entries,
      pressEv: ev,
      name,
      pressX: ev.nativeEvent.x,
      pressY: ev.nativeEvent.y,
      dragging: false,
      handedOff: false,
    };
    return true;
  }

  return { beginDrag, dragChip: chip, hoverTarget: hover, dragLabel: label };
}
