// SevynOS v2 — workspace indicator model (gap unit 34).
//
// Genesis owns dynamic Spaces (workspaces.rs): the bridge ops
// `workspace-list` / `workspace-switch` reply with
// {"ok":true,"op":...,"workspaces":{"workspaces":[{"index":0,
// "windows":[ids...]},...],"current":0},"current":0}. Genesis
// broadcasts no workspace-changed event, so the shell polls
// Sevyn.getWorkspaces() and renders current/total from the reply.
// This module is the pure parse/format half (unit-tested); the
// polling + rendering live in WorkspaceIndicator.tsx.

export interface WorkspaceState {
  /** 0-based index of the current workspace. */
  current: number;
  /** Total workspaces (always >= 1). */
  total: number;
  /** Window count per workspace, in index order. */
  windowCounts: number[];
}

/** Parse a workspace-list / workspace-switch reply. Null when the
 *  reply is empty, unparseable, not ok, or carries no list — the
 *  indicator hides instead of guessing. */
export function parseWorkspaces(raw: string): WorkspaceState | null {
  if (!raw) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null) return null;
  const reply = doc as {
    ok?: unknown;
    current?: unknown;
    workspaces?: { workspaces?: unknown; current?: unknown };
  };
  if (reply.ok !== true) return null;
  const list = reply.workspaces?.workspaces;
  if (!Array.isArray(list) || list.length === 0) return null;
  const windowCounts: number[] = [];
  for (const entry of list) {
    const windows = (entry as { windows?: unknown })?.windows;
    windowCounts.push(Array.isArray(windows) ? windows.length : 0);
  }
  const rawCurrent =
    typeof reply.current === "number" ? reply.current : reply.workspaces?.current;
  if (typeof rawCurrent !== "number" || !Number.isFinite(rawCurrent)) {
    return null;
  }
  const current = Math.max(0, Math.min(windowCounts.length - 1, Math.floor(rawCurrent)));
  return { current, total: windowCounts.length, windowCounts };
}

/** "2 / 3" — the 1-based current/total label. */
export function workspaceLabel(state: WorkspaceState): string {
  return state.current + 1 + " / " + state.total;
}

/** Same visible state? The poll dedupes re-renders with this. */
export function sameWorkspaces(
  a: WorkspaceState | null,
  b: WorkspaceState | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.current === b.current &&
    a.total === b.total &&
    a.windowCounts.length === b.windowCounts.length &&
    a.windowCounts.every((n, i) => n === b.windowCounts[i])
  );
}
