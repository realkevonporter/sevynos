// SevynOS v2 — dock minimized windows (gap unit 36).
//
// Genesis broadcasts `minimized-changed` ({session, appId, title,
// minimized}) to every bridge connection; the host forwards it to
// Sevyn.onMinimizedChanged and the shell folds it into this list.
// One entry per minimized WINDOW, keyed by the bridge session
// (`runtime:<pid>` — one host process per window instance, so a
// multi-instance app minimizing two windows gets two tiles), with
// the app id as the fallback key when a line carries no session.
// `minimized: false` covers both restore and close-while-minimized
// (Genesis emits it for both), so the tile disappears either way.
//
// Pure: no React, no host calls — the shell e2e test exercises the
// fold through the handler, and the shape stays unit-testable.

export interface MinimizedWindow {
  // Tile identity: the bridge session, else the app id.
  key: string;
  appId: string;
  title: string;
}

export interface MinimizedChangedEvent {
  session: string;
  appId: string;
  title: string;
  minimized: boolean;
}

// Fold one event into the list. Returns the SAME array when nothing
// changed (a duplicate minimize, a restore for an unknown window, an
// event with no app id — a retained-state restore can announce
// before the identity arrives, and Genesis re-announces with the
// real app id once metadata lands), so the shell can skip a render.
export function applyMinimizedChanged(
  current: MinimizedWindow[],
  ev: MinimizedChangedEvent,
): MinimizedWindow[] {
  if (ev.appId === "") return current;
  const key = ev.session !== "" ? ev.session : ev.appId;
  const index = current.findIndex((w) => w.key === key);
  if (!ev.minimized) {
    if (index < 0) return current;
    return current.filter((_, i) => i !== index);
  }
  if (index >= 0) {
    const existing = current[index];
    if (existing.appId === ev.appId && existing.title === ev.title) {
      return current;
    }
    const next = current.slice();
    next[index] = { key, appId: ev.appId, title: ev.title };
    return next;
  }
  return [...current, { key, appId: ev.appId, title: ev.title }];
}
