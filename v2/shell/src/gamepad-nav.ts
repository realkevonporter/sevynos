// SevynOS v2 — game-controller navigation for the shell.
//
// One hook, three possible host surfaces, all guarded so a build
// without controller support behaves exactly as before (no crash,
// no polling, no fake input):
//
//   1. `Sevyn.subscribeGamepad(fn)` — {type:"button", button,
//      pressed} events (plus connected/disconnected, which only
//      reset repeat state here). The shell is exempt from the
//      "gamepad" manifest permission.
//   2. DeviceEvents — the same events as "sevynGamepad" (and the
//      gamepadbutton/gamepadconnected/gamepaddisconnected names),
//      read off a global DeviceEventEmitter when the renderer
//      exposes one. The shell is a reconciler bundle and cannot
//      import react-native, so this is a guarded global lookup.
//   3. Polling `Sevyn.gamepads()` / `Sevyn.getGamepadState(i)`,
//      which resolve to one JSON line ({"gamepads":[{index, id,
//      connected, battery, buttons[17], axes[4]}]}) on a
//      self-rescheduling setTimeout — the shell has no
//      setInterval guarantee (see Shell.tsx).
//
// Events win over polling: when an event source subscribed, the
// poll loop never starts, so a press can never fire twice. When
// neither surface exists the subscription is a no-op.
//
// Button indices are the W3C standard mapping the RN API
// promises: 0 A, 1 B, 2 X, 3 Y, 4 LB, 5 RB, 6 LT, 7 RT,
// 8 Back, 9 Start, 10 L3, 11 R3, 12–15 dpad up/down/left/right,
// 16 Guide. Only dpad (+ left stick), A, B and Guide drive the
// shell; Start also opens the launcher because several pads never
// deliver Guide to the host (the OS grabs it). Everything else is
// left to apps.

import * as React from "react";

export type GamepadNavAction =
  "up" | "down" | "left" | "right" | "select" | "back" | "guide";

export const GAMEPAD_BUTTON = {
  a: 0,
  b: 1,
  x: 2,
  y: 3,
  lb: 4,
  rb: 5,
  lt: 6,
  rt: 7,
  back: 8,
  start: 9,
  l3: 10,
  r3: 11,
  dpadUp: 12,
  dpadDown: 13,
  dpadLeft: 14,
  dpadRight: 15,
  guide: 16,
} as const;

/** The shell action a standard-mapping button drives, or null. */
export function gamepadButtonAction(button: number): GamepadNavAction | null {
  switch (button) {
    case GAMEPAD_BUTTON.dpadUp:
      return "up";
    case GAMEPAD_BUTTON.dpadDown:
      return "down";
    case GAMEPAD_BUTTON.dpadLeft:
      return "left";
    case GAMEPAD_BUTTON.dpadRight:
      return "right";
    case GAMEPAD_BUTTON.a:
      return "select";
    case GAMEPAD_BUTTON.b:
      return "back";
    case GAMEPAD_BUTTON.guide:
    case GAMEPAD_BUTTON.start:
      return "guide";
    default:
      return null;
  }
}

function isDirection(action: GamepadNavAction): boolean {
  return action === "up" || action === "down" || action === "left" || action === "right";
}

// Dpad/stick auto-repeat, the keyboard model: first step at once,
// then a hold delay, then steady steps. A/B/Guide never repeat —
// holding A must not launch an app twice.
export const GAMEPAD_REPEAT_DELAY_MS = 400;
export const GAMEPAD_REPEAT_MS = 120;
export const GAMEPAD_POLL_MS = 50;
export const GAMEPAD_STICK_THRESHOLD = 0.6;

/** One pad's normalized state (buttons as pressed booleans). */
export interface GamepadPadState {
  index: number;
  id: string;
  connected: boolean;
  battery: number | null;
  buttons: boolean[];
  axes: number[];
}

function normalizeButtons(raw: unknown): boolean[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((b) => {
    if (typeof b === "boolean") return b;
    if (typeof b === "number") return b > 0.5;
    if (b !== null && typeof b === "object") {
      const o = b as { pressed?: unknown; value?: unknown };
      if (typeof o.pressed === "boolean") return o.pressed;
      if (typeof o.value === "number") return o.value > 0.5;
    }
    return false;
  });
}

function normalizeAxes(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((a) => (typeof a === "number" && Number.isFinite(a) ? a : 0));
}

/** Normalize one raw pad object; null when it is not pad-shaped. */
export function normalizeGamepad(
  raw: unknown,
  fallbackIndex: number,
): GamepadPadState | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const batteryRaw =
    o.battery !== null && typeof o.battery === "object"
      ? (o.battery as { level?: unknown }).level
      : o.battery;
  const buttons = normalizeButtons(
    Array.isArray(o.button_values) ? o.button_values : o.buttons,
  );
  if (Array.isArray(o.button_pressed)) {
    o.button_pressed.forEach((pressed, i) => {
      if (pressed === true) buttons[i] = true;
    });
  }
  return {
    index: typeof o.index === "number" ? o.index : fallbackIndex,
    id:
      typeof o.name === "string" && o.name !== ""
        ? o.name
        : typeof o.id === "string"
          ? o.id
          : "",
    connected: o.connected !== false,
    battery:
      typeof batteryRaw === "number" && Number.isFinite(batteryRaw) ? batteryRaw : null,
    buttons,
    axes: normalizeAxes(Array.isArray(o.axis_values) ? o.axis_values : o.axes),
  };
}

/** The left-stick direction past the threshold, dominant axis. */
export function stickDirection(axes: number[]): GamepadNavAction | null {
  const x = axes[0] ?? 0;
  const y = axes[1] ?? 0;
  if (Math.abs(x) < GAMEPAD_STICK_THRESHOLD && Math.abs(y) < GAMEPAD_STICK_THRESHOLD) {
    return null;
  }
  if (Math.abs(x) >= Math.abs(y)) return x < 0 ? "left" : "right";
  return y < 0 ? "up" : "down";
}

/**
 * Edge + repeat tracker for polled state. Feed every pad's state
 * with a timestamp; it returns the actions that fire on this tick.
 * Pure (no timers, no host) so the node tests can drive it.
 */
export interface GamepadNavTracker {
  feed(pads: GamepadPadState[], now: number): GamepadNavAction[];
  reset(): void;
}

export function createGamepadNavTracker(): GamepadNavTracker {
  // Per pad+action: when the action last fired, and whether it is
  // currently held. A held direction re-fires on the repeat cadence.
  const held = new Map<string, { since: number; last: number }>();
  return {
    feed(pads, now) {
      const actions: GamepadNavAction[] = [];
      const seen = new Set<string>();
      for (const pad of pads) {
        if (!pad.connected) continue;
        const active = new Set<GamepadNavAction>();
        pad.buttons.forEach((pressed, button) => {
          if (!pressed) return;
          const action = gamepadButtonAction(button);
          if (action) active.add(action);
        });
        const stick = stickDirection(pad.axes);
        if (stick) active.add(stick);
        for (const action of active) {
          const key = pad.index + ":" + action;
          seen.add(key);
          const prev = held.get(key);
          if (!prev) {
            held.set(key, { since: now, last: now });
            actions.push(action);
          } else if (
            isDirection(action) &&
            now - prev.since >= GAMEPAD_REPEAT_DELAY_MS &&
            now - prev.last >= GAMEPAD_REPEAT_MS
          ) {
            prev.last = now;
            actions.push(action);
          }
        }
      }
      // Anything no longer held (released, or the pad vanished)
      // forgets its repeat state, so the next press is a fresh edge.
      for (const key of [...held.keys()]) {
        if (!seen.has(key)) held.delete(key);
      }
      return actions;
    },
    reset() {
      held.clear();
    },
  };
}

/** Clamped one-step move for a list/dock (no wrap: the ends stop). */
export function moveIndex(current: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, current + delta));
}

/** One dpad step inside a row-major grid, clamped to the tiles. */
export function gridMove(
  current: number,
  action: GamepadNavAction,
  perRow: number,
  count: number,
): number {
  if (count <= 0) return 0;
  const row = Math.max(1, perRow);
  switch (action) {
    case "left":
      return moveIndex(current, -1, count);
    case "right":
      return moveIndex(current, 1, count);
    case "up":
      return moveIndex(current, -row, count);
    case "down":
      return moveIndex(current, row, count);
    default:
      return moveIndex(current, 0, count);
  }
}

// --- host surfaces (all guarded; absence is a quiet no-op) ---

interface GamepadHost {
  gamepads?: unknown;
  getGamepadState?: unknown;
  subscribeGamepad?: unknown;
  onGamepadButton?: unknown;
}

function gamepadHost(): GamepadHost | null {
  try {
    const host = (globalThis as { Sevyn?: unknown }).Sevyn;
    return host !== null && typeof host === "object" ? (host as GamepadHost) : null;
  } catch {
    return null;
  }
}

/** Parse one API/daemon JSON reply into connected pads. Accepts
 * {"gamepads":[...]} (RN API), {"pads":[...]} (daemon LIST), a
 * bare array, {"pad": {...}}, and a bare pad. */
export function parseGamepadReply(raw: unknown): GamepadPadState[] {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) {
    return value
      .map((p, i) => normalizeGamepad(p, i))
      .filter((p): p is GamepadPadState => p !== null && p.connected);
  }
  if (value === null || typeof value !== "object") return [];
  const o = value as Record<string, unknown>;
  if (o.ok === false) return [];
  if (Array.isArray(o.gamepads)) return parseGamepadReply(o.gamepads);
  if (Array.isArray(o.pads)) return parseGamepadReply(o.pads);
  if (o.pad !== undefined) return parseGamepadReply([o.pad]);
  return parseGamepadReply([o]);
}

/** Every connected pad the host reports right now ([] = none/absent). */
export async function readGamepads(): Promise<GamepadPadState[]> {
  const host = gamepadHost();
  if (!host) return [];
  try {
    if (typeof host.gamepads === "function") {
      return parseGamepadReply(await (host.gamepads as () => unknown)());
    }
    if (typeof host.getGamepadState === "function") {
      const pads: GamepadPadState[] = [];
      for (let i = 0; i < 4; i += 1) {
        pads.push(
          ...parseGamepadReply(
            await (host.getGamepadState as (index: number) => unknown)(i),
          ),
        );
      }
      return pads;
    }
  } catch {
    // A host without controller support must never take the shell
    // down with it — no pads is the honest answer.
    return [];
  }
  return [];
}

interface GamepadButtonEvent {
  type?: unknown;
  button?: unknown;
  buttonIndex?: unknown;
  pressed?: unknown;
  value?: unknown;
}

/**
 * Subscribe to shell navigation actions. Returns the unsubscribe.
 * Event surfaces are tried first; polling only runs when no event
 * source exists but a state reader does.
 */
export function subscribeGamepadNav(
  onAction: (action: GamepadNavAction) => void,
): () => void {
  let stopped = false;
  const emit = (action: GamepadNavAction | null): void => {
    if (!stopped && action) onAction(action);
  };

  // Direction repeat for the event path. Repeat only arms once a
  // release event has been seen: a host that sends press-only
  // events would otherwise repeat forever after one tap.
  let sawRelease = false;
  const repeatTimers = new Map<GamepadNavAction, ReturnType<typeof setTimeout>>();
  const stopRepeat = (action: GamepadNavAction): void => {
    const timer = repeatTimers.get(action);
    if (timer !== undefined) clearTimeout(timer);
    repeatTimers.delete(action);
  };
  const startRepeat = (action: GamepadNavAction): void => {
    if (!sawRelease || !isDirection(action)) return;
    stopRepeat(action);
    const step = (delay: number): void => {
      repeatTimers.set(
        action,
        setTimeout(() => {
          if (stopped) return;
          emit(action);
          step(GAMEPAD_REPEAT_MS);
        }, delay),
      );
    };
    step(GAMEPAD_REPEAT_DELAY_MS);
  };
  const onButtonEvent = (ev: GamepadButtonEvent): void => {
    if (stopped || ev === null || typeof ev !== "object") return;
    if (ev.type === "disconnected" || ev.type === "connected") {
      for (const action of [...repeatTimers.keys()]) stopRepeat(action);
      return;
    }
    if (ev.type !== undefined && ev.type !== "button") return;
    const button =
      typeof ev.button === "number"
        ? ev.button
        : typeof ev.buttonIndex === "number"
          ? ev.buttonIndex
          : null;
    if (button === null) return;
    const action = gamepadButtonAction(button);
    if (!action) return;
    const pressed =
      typeof ev.pressed === "boolean"
        ? ev.pressed
        : typeof ev.value === "number"
          ? ev.value > 0.5
          : true; // press-only event shape
    if (pressed) {
      emit(action);
      startRepeat(action);
    } else {
      sawRelease = true;
      stopRepeat(action);
    }
  };

  const cleanups: Array<() => void> = [];
  let eventSource = false;

  // 1. The host subscription.
  try {
    const host = gamepadHost();
    if (host && typeof host.subscribeGamepad === "function") {
      const off = (
        host.subscribeGamepad as (fn: (ev: GamepadButtonEvent) => void) => unknown
      )(onButtonEvent);
      eventSource = true;
      if (typeof off === "function") {
        cleanups.push(() => {
          try {
            (off as () => void)();
          } catch {
            // Already gone; unsubscribing must not throw.
          }
        });
      }
    }
  } catch {
    // Daemon unreachable / no permission surface — fall through.
  }

  // 2. DeviceEventEmitter, when the renderer exposes one globally.
  if (!eventSource) {
    try {
      const emitter = (globalThis as { DeviceEventEmitter?: unknown })
        .DeviceEventEmitter as { addListener?: unknown } | undefined;
      if (emitter && typeof emitter.addListener === "function") {
        const add = emitter.addListener as (
          name: string,
          fn: (ev: GamepadButtonEvent) => void,
        ) => { remove?: () => void } | undefined;
        const subs = [
          add("sevynGamepad", onButtonEvent),
          add("gamepadbutton", onButtonEvent),
          add("gamepaddisconnected", () => {
            for (const action of [...repeatTimers.keys()]) stopRepeat(action);
          }),
        ];
        eventSource = true;
        cleanups.push(() => {
          for (const sub of subs) {
            try {
              sub?.remove?.();
            } catch {
              // Already gone; unsubscribing must not throw.
            }
          }
        });
      }
    } catch {
      // No emitter on this build — fall through to the next surface.
    }
  }

  // 3. A host button callback, when provided.
  if (!eventSource) {
    try {
      const host = gamepadHost();
      if (host && typeof host.onGamepadButton === "function") {
        (host.onGamepadButton as (fn: (ev: GamepadButtonEvent) => void) => void)(
          onButtonEvent,
        );
        eventSource = true;
      }
    } catch {
      // Same: fall through.
    }
  }

  // 4. Polling, only with no event source. The loop stops itself
  // when the host has no reader at all, so a controller-less
  // build pays one check, not a 50 ms timer forever.
  if (!eventSource) {
    const host = gamepadHost();
    const canPoll =
      host !== null &&
      (typeof host.gamepads === "function" || typeof host.getGamepadState === "function");
    if (canPoll) {
      const tracker = createGamepadNavTracker();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = (): void => {
        if (stopped) return;
        void readGamepads().then((pads) => {
          if (stopped) return;
          for (const action of tracker.feed(pads, Date.now())) emit(action);
          timer = setTimeout(tick, GAMEPAD_POLL_MS);
        });
      };
      timer = setTimeout(tick, GAMEPAD_POLL_MS);
      cleanups.push(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
    }
  }

  return () => {
    stopped = true;
    for (const action of [...repeatTimers.keys()]) stopRepeat(action);
    for (const cleanup of cleanups) cleanup();
  };
}

/**
 * Shell hook: the handler identity may change every render (it
 * closes over live shell state) — a ref carries the latest, the
 * subscription itself is made once.
 */
export function useGamepadNav(handler: (action: GamepadNavAction) => void): void {
  const handlerRef = React.useRef(handler);
  handlerRef.current = handler;
  React.useEffect(() => subscribeGamepadNav((action) => handlerRef.current(action)), []);
}
