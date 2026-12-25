// Sevyn Runner — pure game + gamepad-tester logic (no host calls).
//
// The UI (Runner.tsx) feeds this module snapshots from the real
// Sevyn.gamepads API (gamepad.ts); everything here is deterministic
// and unit-tested in test/runner-test.js. No simulated pad lives
// here: tester states are honest mappings of permission / error /
// empty / connected, exactly as the daemon reported them.

export const LANES = 3;
export const DEADZONE = 0.35;
/** Jump height (0..1) above which an obstacle is cleared. */
export const CLEAR_HEIGHT = 0.45;

export const BUTTON_LABELS: readonly string[] = [
  "A",
  "B",
  "X",
  "Y",
  "LB",
  "RB",
  "LT",
  "RT",
  "Back",
  "Start",
  "L3",
  "R3",
  "D-Up",
  "D-Down",
  "D-Left",
  "D-Right",
  "Guide",
];

export const AXIS_LABELS: readonly string[] = ["LX", "LY", "RX", "RY"];

// Standard-mapping indices (mirror gamepad.ts GamepadButton).
export const BTN = {
  A: 0,
  B: 1,
  Start: 9,
  DpadLeft: 14,
  DpadRight: 15,
} as const;

export interface PadLike {
  index: number;
  name?: string;
  id?: string;
  connected?: boolean;
  battery?: number | null;
  buttons: boolean[];
  buttonValues?: number[];
  axes: number[];
}

export type TesterStatus =
  | { kind: "no-permission"; message: string }
  | { kind: "error"; message: string }
  | { kind: "no-pads"; message: string }
  | { kind: "connected"; message: string };

/** Honest tester headline: never invents a pad. */
export function testerStatus(
  hasPermission: boolean,
  error: string | null,
  pads: readonly PadLike[],
): TesterStatus {
  if (!hasPermission) {
    return {
      kind: "no-permission",
      message:
        'No "gamepad" permission — the manifest must declare it ' +
        "and it must not be revoked in Settings.",
    };
  }
  if (error) {
    return {
      kind: "error",
      message: "Gamepad daemon unreachable: " + error,
    };
  }
  if (pads.length === 0) {
    return {
      kind: "no-pads",
      message:
        "Daemon is up, no controller connected. Pair or plug in " +
        "a pad and it will appear here live.",
    };
  }
  return {
    kind: "connected",
    message:
      pads.length +
      (pads.length === 1 ? " controller connected" : " controllers connected"),
  };
}

export function formatAxis(value: number | undefined): string {
  const v = typeof value === "number" && isFinite(value) ? value : 0;
  const clamped = Math.max(-1, Math.min(1, v));
  return (clamped >= 0 ? "+" : "") + clamped.toFixed(2);
}

/** -1 / 0 / +1 steer from D-pad or left stick (deadzone applied). */
export function steerFromPad(pad: PadLike | null | undefined): number {
  if (!pad) return 0;
  if (pad.buttons[BTN.DpadLeft]) return -1;
  if (pad.buttons[BTN.DpadRight]) return 1;
  const lx = pad.axes[0] ?? 0;
  if (lx <= -DEADZONE) return -1;
  if (lx >= DEADZONE) return 1;
  return 0;
}

export interface PadInput {
  steer: number;
  /** Edge-triggered (press, not hold). */
  jump: boolean;
  pause: boolean;
  back: boolean;
}

/** Edge-detect A / Start / B against the previous button snapshot. */
export function inputFromPad(
  pad: PadLike | null | undefined,
  prevButtons: readonly boolean[] | null,
): PadInput {
  if (!pad) return { steer: 0, jump: false, pause: false, back: false };
  const edge = (i: number) => !!pad.buttons[i] && !(prevButtons && prevButtons[i]);
  return {
    steer: steerFromPad(pad),
    jump: edge(BTN.A),
    pause: edge(BTN.Start),
    back: edge(BTN.B),
  };
}

/**
 * Merge one subscribeGamepad event into the pad list. "watch" is
 * the authoritative snapshot; connected/disconnected/state patch
 * the one pad. Unknown shapes leave the list untouched (the poll
 * fallback re-snapshots), never fabricate a pad.
 */
export function applyPadEvent<T extends PadLike>(
  pads: readonly T[],
  ev: {
    type: string;
    index?: number;
    pad?: T;
    pads?: T[];
    buttonPressed?: boolean[];
    buttons?: number[];
    axes?: number[];
  },
): T[] {
  if (ev.type === "watch" && ev.pads) return ev.pads.slice();
  if (ev.type === "connected" && ev.pad) {
    const rest = pads.filter((p) => p.index !== ev.pad!.index);
    return [...rest, ev.pad].sort((a, b) => a.index - b.index);
  }
  if (ev.type === "disconnected") {
    const idx = ev.index ?? ev.pad?.index;
    return pads.filter((p) => p.index !== idx);
  }
  if (ev.type === "state") {
    const idx = ev.index ?? ev.pad?.index;
    return pads.map((p) => {
      if (p.index !== idx) return p;
      if (ev.pad) return ev.pad;
      return {
        ...p,
        buttons: ev.buttonPressed ? ev.buttonPressed.slice() : p.buttons,
        buttonValues: ev.buttons ? ev.buttons.slice() : p.buttonValues,
        axes: ev.axes ? ev.axes.slice() : p.axes,
      };
    });
  }
  return pads.slice();
}

// ------------------------------------------------------------------
// Runner game
// ------------------------------------------------------------------

export type RunnerStatus = "ready" | "running" | "paused" | "over";

export interface Obstacle {
  id: number;
  lane: number;
  /** 0 = far away, 1 = at the player, >1 = behind. */
  z: number;
  passed: boolean;
}

export interface RunnerState {
  status: RunnerStatus;
  /** Target lane 0..2. */
  lane: number;
  /** Smoothed lane position 0..2 (what is drawn / collided). */
  playerX: number;
  /** Jump height 0..~1. */
  jumpY: number;
  vy: number;
  score: number;
  distance: number;
  speed: number;
  obstacles: Obstacle[];
  nextSpawnIn: number;
  nextId: number;
  rng: number;
  /** Seconds since start (drives spawn cadence checks in tests). */
  elapsed: number;
}

export interface RunnerInput {
  steer: number;
  jump: boolean;
}

function nextRandom(state: RunnerState): number {
  // Deterministic LCG so tests (and replays) are exact.
  state.rng = (state.rng * 1103515245 + 12345) & 0x7fffffff;
  return state.rng / 0x7fffffff;
}

export function newRunner(seed = 7): RunnerState {
  return {
    status: "ready",
    lane: 1,
    playerX: 1,
    jumpY: 0,
    vy: 0,
    score: 0,
    distance: 0,
    speed: 0.55,
    obstacles: [],
    nextSpawnIn: 0.9,
    nextId: 1,
    rng: seed >>> 0 || 7,
    elapsed: 0,
  };
}

export function startRunner(state: RunnerState): RunnerState {
  if (state.status === "over") return { ...newRunner(state.rng), status: "running" };
  return { ...state, status: "running" };
}

export function togglePause(state: RunnerState): RunnerState {
  if (state.status === "running") return { ...state, status: "paused" };
  if (state.status === "paused") return { ...state, status: "running" };
  return state;
}

const GRAVITY = 5.2;
const JUMP_VELOCITY = 2.6;
const LANE_SPEED = 7; // lanes per second toward the target lane

/**
 * Advance the game dt seconds. Pure: returns a new state, the
 * input state is not mutated. Steer is edge-ish by design — the UI
 * sends -1/+1 on a fresh press (or a held direction re-armed after
 * each lane change); here a nonzero steer moves the target lane by
 * one, clamped to the track.
 */
export function stepRunner(
  prev: RunnerState,
  dt: number,
  input: RunnerInput,
): RunnerState {
  if (prev.status !== "running" || dt <= 0) return prev;
  const s: RunnerState = {
    ...prev,
    obstacles: prev.obstacles.map((o) => ({ ...o })),
  };
  const step = Math.min(dt, 0.1);
  s.elapsed += step;

  if (input.steer < 0) s.lane = Math.max(0, s.lane - 1);
  if (input.steer > 0) s.lane = Math.min(LANES - 1, s.lane + 1);

  // Smooth toward the target lane.
  const dx = s.lane - s.playerX;
  const move = Math.sign(dx) * Math.min(Math.abs(dx), LANE_SPEED * step);
  s.playerX += move;

  // Jump physics.
  if (input.jump && s.jumpY <= 0 && s.vy === 0) s.vy = JUMP_VELOCITY;
  if (s.vy !== 0 || s.jumpY > 0) {
    s.jumpY += s.vy * step;
    s.vy -= GRAVITY * step;
    if (s.jumpY <= 0) {
      s.jumpY = 0;
      s.vy = 0;
    }
  }

  // World scroll: speed ramps slowly, score follows distance.
  s.speed = Math.min(1.6, s.speed + step * 0.012);
  s.distance += s.speed * step;
  s.score += s.speed * step * 10;

  // Spawning.
  s.nextSpawnIn -= step;
  if (s.nextSpawnIn <= 0) {
    const lane = Math.floor(nextRandom(s) * LANES) % LANES;
    s.obstacles.push({ id: s.nextId++, lane, z: 0, passed: false });
    // Cadence tightens as speed rises; never two walls at once —
    // one obstacle per spawn always leaves a free lane.
    s.nextSpawnIn = Math.max(0.55, 1.15 / s.speed) * (0.8 + nextRandom(s) * 0.5);
  }

  // Obstacles approach; collision in the player's z-window when
  // sharing a lane (by smoothed position) and not jumping clear.
  for (const o of s.obstacles) {
    o.z += s.speed * step;
    if (!o.passed && o.z > 1.08) {
      o.passed = true;
      s.score += 25;
    }
    if (
      o.z >= 0.92 &&
      o.z <= 1.08 &&
      Math.abs(s.playerX - o.lane) < 0.45 &&
      s.jumpY < CLEAR_HEIGHT
    ) {
      s.status = "over";
      s.score = Math.floor(s.score);
      return s;
    }
  }
  s.obstacles = s.obstacles.filter((o) => o.z < 1.35);
  return s;
}
