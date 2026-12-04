// SevynOS v2 M6 — context menus are Genesis menus now (menus M6,
// SCOPE.md §4 B2). The shell-drawn ContextMenu primitive (gap unit
// 9) is gone: a right-click calls Sevyn.openMenu with inline items
// and Genesis draws the popup, picks, and dismisses it (the M3
// protocol: menu-open / menu-picked / menu-dismissed). The pick
// comes back through the shell's single onMenuPick subscription
// (Shell.tsx) as {menu: "inline", item} — the host has ONE
// menu-pick slot, so the opener registers its dispatch here and
// Shell routes the pick to it. DesktopIcons opens through this
// module; Shell routes. (Files is a separate JS context with its
// own Sevyn object, so it carries the same shape inline in
// Files.tsx instead of importing across packages.)
//
// The pending slot holds at most one menu: Genesis grabs input
// while a menu is open, so the shell's onContextMenu cannot fire
// for a second menu until the first dismisses — a second open
// overwriting the slot cannot happen through the UI. A pick or a
// dismiss settles the slot (onSettled runs either way, so the
// opener's open-flag clears on both paths).

// The Genesis id for an ad-hoc popup (menu-open with inline
// items): the host refuses "inline" as a registered menu id, and
// the pick/dismiss events for an inline popup carry it.
export const INLINE_MENU_ID = "inline";

interface PendingContextMenu {
  name: string;
  onPick: (item: string) => void;
  onSettled: () => void;
}

let pending: PendingContextMenu | null = null;

// Open a Genesis inline context menu at (x, y). The open attempt
// is logged (the m9-check proves it from the guest log — no menu
// paints under Weston — and the shell e2e test asserts the call).
// Returns true when the compositor accepted the open; on false
// nothing is pending and the opener must not set its open-flag.
export function openContextMenu(
  name: string,
  x: number,
  y: number,
  items: SevynMenuItem[],
  onPick: (item: string) => void,
  onSettled: () => void,
): boolean {
  const ok = Sevyn.openMenu({ items, x, y });
  Sevyn.log("MENU open " + name + " " + (ok ? "ok" : "failed"));
  if (ok) pending = { name, onPick, onSettled };
  return ok;
}

// Route an inline pick to the pending menu's dispatch. Returns
// false when no context menu is pending (a stale pick — Genesis
// already dismissed, or a pick for a menu this shell never
// opened); the caller ignores those.
export function dispatchContextMenuPick(item: string): boolean {
  const p = pending;
  pending = null;
  if (!p) return false;
  p.onPick(item);
  p.onSettled();
  return true;
}

// Clear a pending menu without a pick (Genesis dismissed it —
// click-away, Esc, Tab — or the shell closed it via closeMenu).
// A no-op when nothing is pending.
export function dismissContextMenu(): void {
  const p = pending;
  pending = null;
  if (p) p.onSettled();
}
