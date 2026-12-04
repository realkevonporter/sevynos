// SevynOS v2 M5 — the system menu (the SevynOS-logo menu, the
// macOS Apple-menu model: MANIFEST.md §5a, M5-ABOUT-DECISION.md).
//
// The shell registers this one menu at mount (the shell's whole
// menu bar is this menu — its trigger is the logo, not a text
// title, so the title is empty). Genesis draws it; the pick
// dispatches by item id in Shell.tsx (onMenuPick). The menu is
// 220 wide, 28px rows (tokens.menu) — no width override.
//
// Contents (Kevon, 2026-12-04 ~10:07–10:09 EST): the macOS Apple
// menu's structure and grouping — About + Settings + App Store,
// then Force Quit, then Restart + Shut Down, then Lock Screen,
// with separators between the groups as in the photo. The menu
// has FOUR groups where the (d) recon's ≤3-group guidance says
// three: the Apple menu itself has five, and Kevon's decision is
// the Apple menu's shape — the guidance is for app menus, not
// this one.
//
// NOT in the menu, deliberately:
// - Recent Items: SevynOS has no recents source (no recent-apps /
//   recent-documents store anywhere in the tree) — do not invent
//   one. A recents system is a follow-up, not a menu item.
// - Update badges ("1 update" / "2 updates"): no update-count
//   source exists (`sevyn update status` shows version/channel/
//   slots, not a count; the Store has no update-count API).
// - Sleep + Log Out: PENDING — Kevon was asked whether they
//   belong in the menu (reversing the Tweaks round's "no Sleep,
//   no Log Out"); do NOT build them until he answers.

import { tokens } from "../../rn/renderer/tokens";
// SevynMenu is the global menu type (jsx.d.ts, M4) — no import.

export const SYSTEM_MENU_ID = "system";

// The logo's position (MANIFEST.md §5a: the trigger is the mark
// at the top-left; the menu opens below the bar, left-aligned).
// x is the bar's left padding; y is the bar's bottom edge.
export const SYSTEM_MENU_ANCHOR = {
  x: tokens.topbar.padX,
  y: tokens.topbar.height,
} as const;

// Item ids — the pick dispatch keys (Shell.tsx switches on these).
export const SYSTEM_MENU_ITEMS = {
  about: "about",
  settings: "settings",
  appStore: "app-store",
  forceQuit: "force-quit",
  restart: "restart",
  shutdown: "shutdown",
  lock: "lock",
} as const;

export const SYSTEM_MENU: SevynMenu = {
  id: SYSTEM_MENU_ID,
  // No text title: the trigger is the logo mark, not a title.
  title: "",
  items: [
    { id: SYSTEM_MENU_ITEMS.about, label: "About This SevynOS" },
    { id: SYSTEM_MENU_ITEMS.settings, label: "System Settings…" },
    { id: SYSTEM_MENU_ITEMS.appStore, label: "App Store…" },
    { separator: true, id: "", label: "" },
    { id: SYSTEM_MENU_ITEMS.forceQuit, label: "Force Quit…" },
    { separator: true, id: "", label: "" },
    { id: SYSTEM_MENU_ITEMS.restart, label: "Restart" },
    { id: SYSTEM_MENU_ITEMS.shutdown, label: "Shut Down" },
    { separator: true, id: "", label: "" },
    { id: SYSTEM_MENU_ITEMS.lock, label: "Lock Screen" },
  ],
};
