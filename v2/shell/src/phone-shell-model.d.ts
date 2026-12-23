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
  iconId: string;
}
export interface PasscodeEntry {
  readonly digits: string;
  readonly lockedUntil: number;
  readonly lastError: string | null;
  readonly available: boolean;
  press(d: string): { state: string; count?: number; retryAfter?: number; error?: string };
  delete(): number;
  clear(): void;
}
export interface PhoneShellState {
  readonly screen: "lock" | "onboarding" | "home" | "app";
  readonly app: string | null;
  unlock(): boolean;
  startOnboarding(): boolean;
  completeOnboarding(): boolean;
  lock(): boolean;
  openApp(id: string): boolean;
  goHome(): boolean;
}
export interface Telephony {
  readonly hasModem: boolean;
  readonly volteAudio: string;
  sendText(to: string, body: string): Promise<unknown>;
  placeCall(to: string): Promise<unknown>;
  answerCall(): Promise<unknown>;
  hangupCall(): Promise<unknown>;
  listConversations(): Promise<unknown>;
  listMessages(): Promise<unknown>;
  signalState(): Promise<unknown>;
}
export function formFactor(width: number, height: number): FormFactor;
export function phoneLayout(width: number, height: number): PhoneLayout;
export const PHONE_APPS: readonly PhoneApp[];
export const PHONE_DOCK_APPS: readonly string[];
export function formatPhoneClock(date: Date): string;
export function formatPhoneDate(date: Date): string;
export function batteryLabel(status: Record<string, string | undefined> | null | undefined): string | null;
export function createPasscodeEntry(
  verify: ((code: string) => { ok: boolean; retryAfter: number; error?: string }) | null | undefined,
  nowFn?: () => number,
): PasscodeEntry;
export type PasscodeStatus = "set" | "unset" | "corrupt" | "unknown";
export function parsePasscodeStatus(out: unknown): PasscodeStatus;
export function lockTapAction(
  passcodeStatus: PasscodeStatus,
  onboardingCompleted: string | null | undefined,
): "pad" | "onboarding" | "home" | "corrupt" | "unknown";
export function createPhoneShell(): PhoneShellState;
export function createTelephony(modem: unknown): Telephony;
export function createMmcliTelephony(run: unknown): Telephony;
export function validNumber(to: unknown): boolean;
