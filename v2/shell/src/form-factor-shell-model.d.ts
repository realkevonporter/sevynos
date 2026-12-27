// TS shape for form-factor-shell-model.js (JS + .d.ts split).
export interface TvItem { id: string; label: string; iconId: string }
export interface TvLayout {
  width: number; height: number; overscanX: number; overscanY: number;
  railWidth: number; gap: number; columns: number;
  tileWidth: number; tileHeight: number; radius: number;
  focusRing: number; titleSize: number; bodySize: number;
}
export interface TvFocus {
  readonly zone: "rail" | "grid";
  readonly rail: number;
  readonly index: number;
  move(dir: "up" | "down" | "left" | "right"): { zone: string; rail: number; index: number };
  select(): { kind: string; id: string | null };
}
export interface TabletLayout {
  width: number; height: number; margin: number; gap: number;
  columns: number; iconSize: number; touchTarget: number;
  dockHeight: number; statusBarHeight: number; radius: number;
  splitView: boolean; splitMinPane: number; keyboardHeight: number;
  bodySize: number;
}
export interface TabletSplit {
  readonly primary: string | null;
  readonly secondary: string | null;
  open(id: string): boolean;
  openSplit(id: string): boolean;
  closeSplit(): void;
  goHome(): void;
}
export interface KeyboardHook {
  readonly visible: boolean;
  readonly field: string | null;
  focus(fieldId: string): boolean;
  blur(): void;
}
export const TV_RAIL: readonly TvItem[];
export const TV_APPS: readonly TvItem[];
export const TABLET_APPS: readonly TvItem[];
export function tvLayout(width: number, height: number): TvLayout;
export function createTvFocus(railCount: number, appCount: number, columns: number): TvFocus;
export function tabletLayout(width: number, height: number): TabletLayout;
export function createTabletSplit(layout: TabletLayout): TabletSplit;
export function createKeyboardHook(): KeyboardHook;

export interface QuickResume {
  launch(id: string): string;
  suspend(id: string): { state: string; evicted: string[] } | null;
  resume(id: string): string;
  markDead(id: string): void;
  stateOf(id: string): string;
  suspendedIds(): string[];
}
export interface SaveBackups {
  write(payload: string): number;
  restore(): string | null;
  corruptNewestForTest(): void;
  count(): number;
}
export const CONSOLE_GAMES: readonly TvItem[];
export const CONSOLE_PROFILE: {
  id: string; label: string; controllerFirst: boolean;
  overscanSafe: boolean; quickResumeSlots: number; saveBackups: number;
  buttons: Readonly<Record<number, string>>;
};
export function consoleButtonAction(buttonIndex: number): string | null;
export function consoleStickDirection(x: number, y: number, deadzone?: number): string | null;
export function createQuickResume(slots?: number): QuickResume;
export function saveChecksum(text: string): string;
export function wrapSave(payload: string): string;
export function unwrapSave(wrapped: string): string | null;
export function createSaveBackups(cap?: number): SaveBackups;
