// Gamepad API for SevynOS apps — the typed wrapper over the host's
// Sevyn.gamepads / getGamepadState / subscribeGamepad /
// onGamepadButton bridges (sevyn-gamepadd via
// v2/rn/host/gamepad-client.{h,cc}).
//
// An app must declare the "gamepad" permission in its manifest;
// without it the calls throw. The shell is exempt (it always has
// every permission).
//
//   import { getGamepads, onGamepadButton, GamepadButton }
//     from "./gamepad";
//   const pads = getGamepads();        // sync snapshot; poll per frame
//   const off = onGamepadButton((ev) => {
//     if (ev.button === GamepadButton.A && ev.pressed) jump();
//   });
//
// Buttons use the standard (W3C) mapping order and axes are
// [LX, LY, RX, RY] in -1..1, whatever the physical pad — the
// daemon owns the per-device mapping. In Fabric/RN bundles the
// same events also arrive on the RN DeviceEventEmitter as
// "gamepadconnected" / "gamepaddisconnected" / "gamepadbutton"
// (plus "sevynGamepad" with the full event) while a
// subscribeGamepad/onGamepadButton subscription is live.

// SevynGamepad / SevynGamepadEvent / SevynGamepadButtonEvent are
// the global types declared in jsx.d.ts.

/** Standard-mapping button indices. */
export const GamepadButton = {
  A: 0,
  B: 1,
  X: 2,
  Y: 3,
  LeftBumper: 4,
  RightBumper: 5,
  LeftTrigger: 6,
  RightTrigger: 7,
  Back: 8,
  Start: 9,
  LeftStick: 10,
  RightStick: 11,
  DpadUp: 12,
  DpadDown: 13,
  DpadLeft: 14,
  DpadRight: 15,
  Guide: 16,
} as const;

/** Axis indices into SevynGamepad.axes. */
export const GamepadAxis = {
  LeftX: 0,
  LeftY: 1,
  RightX: 2,
  RightY: 3,
} as const;

/** True when this app may use the gamepad API (manifest declares
 * "gamepad" and the user has not revoked it; always true in the
 * shell). */
export function hasGamepadPermission(): boolean {
  return Sevyn.hasPermission("gamepad");
}

/** Snapshot of every pad the daemon knows about, with live
 * button/axis state. Synchronous (a local-socket roundtrip).
 * Throws when the permission is missing or sevyn-gamepadd cannot
 * be reached — an empty array means "daemon up, no pads", never a
 * failure in disguise. */
export function getGamepads(): SevynGamepad[] {
  return Sevyn.gamepads();
}

/** One pad's current state, or null when no pad sits at that
 * index. Throws on missing permission. */
export function getGamepadState(index: number): SevynGamepad | null {
  return Sevyn.getGamepadState(index);
}

/** Subscribe to every pad event: the initial "watch" snapshot,
 * then connected / disconnected / state (full button+axis state
 * per change). Returns an unsubscribe function. Throws when the
 * permission is missing or sevyn-gamepadd cannot be reached —
 * fall back to polling getGamepads(). Events sent while the
 * daemon restarts are missed; re-snapshot on reconnect-critical
 * paths. */
export function subscribeGamepad(onEvent: (ev: SevynGamepadEvent) => void): () => void {
  return Sevyn.subscribeGamepad(onEvent);
}

/** Subscribe to button press/release edges only. Same throw /
 * unsubscribe contract as subscribeGamepad. */
export function onGamepadButton(
  onButton: (ev: SevynGamepadButtonEvent) => void,
): () => void {
  return Sevyn.onGamepadButton(onButton);
}

/** Play force-feedback rumble on one pad (FF_RUMBLE via
 * sevyn-gamepadd): strong/weak magnitudes 0..1, duration ms.
 * Returns {ok:true} when the effect played, {ok:false,error}
 * when the pad has no rumble or the daemon refused — never a
 * fake success. Throws only on missing "gamepad" permission. */
export function rumbleGamepad(
  index: number,
  strong: number,
  weak: number,
  ms: number,
): { ok: boolean; error?: string } {
  return Sevyn.gamepadRumble(index, strong, weak, ms);
}
