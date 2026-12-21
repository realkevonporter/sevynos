// TS shape for phone-shell-model.js (JS + .d.ts split, like tokens).
export type FormFactor = "phone" | "tablet" | "desktop";
export interface PhoneLayout {
  width: number;
  height: number;
  margin: number;
  gap: number;
  columns: number;
  iconSize: number;
  touchTarget: number;
  statusBarHeight: number;
  homeIndicatorHeight: number;
  dockHeight: number;
  radius: number;
  titleSize: number;
  bodySize: number;
}
export interface PhoneApp {
  id: string;
  label: string;
  core: boolean;
}
export interface PhoneShellState {
  readonly screen: "lock" | "home" | "app";
  readonly app: string | null;
  unlock(): boolean;
  lock(): boolean;
  openApp(id: string): boolean;
  goHome(): boolean;
}
export interface Telephony {
  readonly hasModem: boolean;
  sendText(to: string, body: string): Promise<unknown>;
  placeCall(to: string): Promise<unknown>;
  listConversations(): Promise<unknown>;
}
export function formFactor(width: number, height: number): FormFactor;
export function phoneLayout(width: number, height: number): PhoneLayout;
export const PHONE_APPS: readonly PhoneApp[];
export function createPhoneShell(): PhoneShellState;
export function createTelephony(modem: unknown): Telephony;
