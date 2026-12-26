// Sevyn game engine — RN/TypeScript API (first slice, 2026-12-25).
//
// The native core is Rust (v2/game-engine: hand-rolled ECS, fixed
// 60 Hz sim, FOV-62 projection draw-list). This module is the
// developer-facing TS surface — Three.js-familiar Scene/Camera/
// Mesh shapes — plus a sim mirror implementing the identical
// constants and rules as the Rust crate, so the Runner Native
// screen plays the same game today while the wgpu surface
// plumbing lands. Keep constants in lockstep with
// v2/game-engine/src/runner.rs. No shims: rendering is the real
// projection draw-list drawn as native RN Views.

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Three.js-familiar declarative scene description. */
export interface Mesh {
  kind: "box" | "capsule" | "coin" | "tree";
  position: Vec3;
  size: { w: number; h: number };
  color: string;
}

export interface Scene {
  background: string;
  meshes: Mesh[];
}

export interface Camera {
  position: Vec3;
  fov: number;
}

export interface Quad {
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  radius: number;
  z: number;
}

export const FOV_DEGREES = 62;

export function project(
  cam: Camera,
  p: Vec3,
  width: number,
  height: number,
): { sx: number; sy: number; scale: number } | null {
  const dz = cam.position.z - p.z;
  if (dz <= 0.5) return null;
  const focal = height / 2 / Math.tan(((cam.fov * Math.PI) / 180 / 2) as number);
  return {
    sx: width / 2 + ((p.x - cam.position.x) * focal) / dz,
    sy: height * 0.58 - ((p.y - cam.position.y) * focal) / dz,
    scale: focal / dz,
  };
}

// ------------------------------------------------------------------
// Runner sim — mirror of v2/game-engine/src/runner.rs
// ------------------------------------------------------------------

export const LANE_X: readonly number[] = [-2.2, 0, 2.2];
export const START_SPEED = 14;
export const MAX_SPEED = 26;
export const SPEED_RAMP = 0.15;
export const SPAWN_Z = -72;
export const DESPAWN_Z = 9;
export const CLEAR_HEIGHT = 0.85;
export const GRAVITY = 22;
export const JUMP_VELOCITY = 9;
export const SLIDE_SECONDS = 0.6;
export const COIN_SCORE = 25;
export const FIXED_DT = 1 / 60;

export type NativeStatus = "ready" | "running" | "paused" | "over";
export type EntityKind =
  "player" | "obstacle-low" | "obstacle-high" | "obstacle-full" | "coin" | "tree";

export interface Entity {
  id: number;
  kind: EntityKind;
  x: number;
  y: number;
  z: number;
}

export interface NativeInput {
  steer: number;
  jump: boolean;
  slide: boolean;
  pause: boolean;
  start: boolean;
}

export const NO_INPUT: NativeInput = {
  steer: 0,
  jump: false,
  slide: false,
  pause: false,
  start: false,
};

export interface NativeRunner {
  status: NativeStatus;
  lane: number;
  playerX: number;
  playerY: number;
  vy: number;
  slideLeft: number;
  speed: number;
  distance: number;
  coins: number;
  best: number;
  entities: Entity[];
  nextId: number;
  rng: number;
  nextRowIn: number;
  nextTreeIn: number;
  accumulator: number;
  coinEvent: boolean;
  crashEvent: boolean;
}

function nextRandom(s: NativeRunner): number {
  s.rng = (s.rng * 1103515245 + 12345) & 0x7fffffff;
  return s.rng / 0x7fffffff;
}

export function newNativeRunner(seed = 7, best = 0): NativeRunner {
  return {
    status: "ready",
    lane: 1,
    playerX: 0,
    playerY: 0,
    vy: 0,
    slideLeft: 0,
    speed: START_SPEED,
    distance: 0,
    coins: 0,
    best,
    entities: [{ id: 0, kind: "player", x: 0, y: 0, z: 0 }],
    nextId: 1,
    rng: seed >>> 0 || 7,
    nextRowIn: 26,
    nextTreeIn: 4,
    accumulator: 0,
    coinEvent: false,
    crashEvent: false,
  };
}

export function nativeScore(s: NativeRunner): number {
  return Math.floor(s.distance) + s.coins * COIN_SCORE;
}

function spawnRow(s: NativeRunner): void {
  const two = nextRandom(s) < 0.45;
  const free = Math.floor(nextRandom(s) * 3) % 3;
  const kinds: EntityKind[] = ["obstacle-low", "obstacle-high", "obstacle-full"];
  for (let lane = 0; lane < 3; lane++) {
    if (lane === free) continue;
    if (!two && lane !== (free + 1) % 3) continue;
    s.entities.push({
      id: s.nextId++,
      kind: kinds[Math.floor(nextRandom(s) * 3) % 3],
      x: LANE_X[lane],
      y: 0,
      z: SPAWN_Z,
    });
  }
  for (let i = 0; i < 5; i++) {
    s.entities.push({
      id: s.nextId++,
      kind: "coin",
      x: LANE_X[free],
      y: 0.9,
      z: SPAWN_Z - i * 2,
    });
  }
}

function stepNative(s: NativeRunner, dt: number, input: NativeInput): void {
  s.coinEvent = false;
  s.crashEvent = false;
  if (input.steer < 0) s.lane = Math.max(0, s.lane - 1);
  if (input.steer > 0) s.lane = Math.min(2, s.lane + 1);
  const dx = LANE_X[s.lane] - s.playerX;
  const moveMax = 14 * dt;
  s.playerX += Math.max(-moveMax, Math.min(moveMax, dx));

  if (input.jump && s.playerY <= 0 && s.vy === 0) {
    s.vy = JUMP_VELOCITY;
    s.slideLeft = 0;
  }
  if (input.slide && s.playerY <= 0) s.slideLeft = SLIDE_SECONDS;
  if (s.vy !== 0 || s.playerY > 0) {
    s.playerY += s.vy * dt;
    s.vy -= GRAVITY * dt;
    if (s.playerY <= 0) {
      s.playerY = 0;
      s.vy = 0;
    }
  }
  if (s.slideLeft > 0) s.slideLeft = Math.max(0, s.slideLeft - dt);

  s.speed = Math.min(MAX_SPEED, s.speed + SPEED_RAMP * dt);
  const travel = s.speed * dt;
  s.distance += travel;

  s.nextRowIn -= travel;
  if (s.nextRowIn <= 0) {
    spawnRow(s);
    s.nextRowIn = 17 + nextRandom(s) * 9;
  }
  s.nextTreeIn -= travel;
  if (s.nextTreeIn <= 0) {
    for (const side of [-6.4, 6.4]) {
      s.entities.push({ id: s.nextId++, kind: "tree", x: side, y: 0, z: SPAWN_Z });
    }
    s.nextTreeIn = 7 + nextRandom(s) * 6;
  }

  const dead = new Set<number>();
  for (const e of s.entities) {
    if (e.kind === "player") continue;
    e.z += travel;
    if (e.z > DESPAWN_Z) {
      dead.add(e.id);
      continue;
    }
    const sameLane = Math.abs(s.playerX - e.x) < 1.1;
    if (e.kind === "coin") {
      if (sameLane && Math.abs(e.z) < 0.9 && s.playerY < 1.7) {
        s.coins += 1;
        s.coinEvent = true;
        dead.add(e.id);
      }
    } else if (e.kind !== "tree" && sameLane && Math.abs(e.z) < 0.6) {
      const crash =
        e.kind === "obstacle-low"
          ? s.playerY <= CLEAR_HEIGHT
          : e.kind === "obstacle-high"
            ? s.slideLeft <= 0
            : true;
      if (crash) {
        s.status = "over";
        s.crashEvent = true;
        s.best = Math.max(s.best, nativeScore(s));
      }
    }
  }
  if (dead.size > 0) s.entities = s.entities.filter((e) => !dead.has(e.id));
}

/** Advance by a real frame dt at fixed 60 Hz steps. Mutates and
 * returns the state (game loop owns it; tests clone via seed). */
export function advanceNative(
  s: NativeRunner,
  dt: number,
  input: NativeInput,
): NativeRunner {
  if (input.pause) {
    if (s.status === "running") s.status = "paused";
    else if (s.status === "paused") s.status = "running";
  }
  if (input.start) {
    if (s.status === "ready" || s.status === "paused") s.status = "running";
    else if (s.status === "over") {
      const fresh = newNativeRunner(s.rng, Math.max(s.best, nativeScore(s)));
      fresh.status = "running";
      return fresh;
    }
  }
  if (s.status !== "running") return s;
  s.accumulator += Math.min(dt, 0.1);
  let first = true;
  while (s.accumulator >= FIXED_DT) {
    s.accumulator -= FIXED_DT;
    stepNative(s, FIXED_DT, first ? input : NO_INPUT);
    first = false;
    if (s.status !== "running") {
      s.accumulator = 0;
      break;
    }
  }
  return s;
}

// ------------------------------------------------------------------
// Draw-list — mirror of v2/game-engine/src/render.rs
// ------------------------------------------------------------------

export const SKY = "#87ceeb";

export function nativeDrawList(s: NativeRunner, width: number, height: number): Quad[] {
  const cam: Camera = {
    position: { x: s.playerX * 0.45, y: 5.4, z: 8.6 },
    fov: FOV_DEGREES,
  };
  const out: Quad[] = [];
  const box = (
    cx: number,
    baseY: number,
    z: number,
    w: number,
    h: number,
    color: string,
    radius: number,
  ): void => {
    const p = project(cam, { x: cx, y: baseY, z }, width, height);
    if (!p) return;
    out.push({
      x: p.sx - (w * p.scale) / 2,
      y: p.sy - h * p.scale,
      w: w * p.scale,
      h: h * p.scale,
      color,
      radius: radius * p.scale,
      z,
    });
  };

  const band = 4;
  const offset = s.distance % (band * 2);
  for (let i = 0; i < 18; i++) {
    const z = 6 - i * band + offset;
    box(0, 0, z, 30, 0.02, i % 2 === 0 ? "#2f9e44" : "#2b9340", 0);
    const l = project(cam, { x: -3.9, y: 0, z }, width, height);
    const r = project(cam, { x: 3.9, y: 0, z }, width, height);
    if (l && r) {
      out.push({
        x: l.sx,
        y: l.sy,
        w: r.sx - l.sx,
        h: height * 0.09,
        color: i % 2 === 0 ? "#3a3f4a" : "#343945",
        radius: 0,
        z: z + 0.01,
      });
    }
    for (const dashX of [-1.1, 1.1]) box(dashX, 0.02, z - 1, 0.14, 0.05, "#f8fafc", 0);
  }

  for (const e of s.entities) {
    switch (e.kind) {
      case "tree":
        box(e.x, 0, e.z, 0.35, 1.1, "#7c4a21", 0);
        box(e.x, 0.9, e.z, 1.7, 2.6, "#1e7a34", 0.8);
        break;
      case "obstacle-low":
        box(e.x, 0, e.z, 1.9, 0.8, "#f97316", 0.08);
        break;
      case "obstacle-high":
        box(e.x, 1.05, e.z, 1.9, 0.55, "#ef4444", 0.08);
        box(e.x - 0.85, 0, e.z, 0.16, 1.6, "#991b1b", 0);
        box(e.x + 0.85, 0, e.z, 0.16, 1.6, "#991b1b", 0);
        break;
      case "obstacle-full":
        box(e.x, 0, e.z, 1.9, 2.1, "#7c3aed", 0.08);
        break;
      case "coin":
        box(e.x, e.y - 0.32, e.z, 0.64, 0.64, "#fbbf24", 0.32);
        break;
      case "player":
        break;
    }
  }

  const sliding = s.slideLeft > 0;
  box(s.playerX, s.playerY, 0, 0.72, sliding ? 0.65 : 1.15, "#2563eb", 0.36);
  if (!sliding) {
    box(s.playerX, s.playerY + 1.12, 0, 0.52, 0.52, "#f2c79b", 0.26);
    box(s.playerX, s.playerY + 1.48, 0, 0.6, 0.2, "#f97316", 0.1);
  }

  out.sort((a, b) => a.z - b.z);
  return out;
}

// ------------------------------------------------------------------
// Slice 2: wgpu surface payload + keyboard map (pure, tested)
// ------------------------------------------------------------------

/** Serialize a draw-list for Sevyn.gameRender (sevyn-gamed):
 * {"w":W,"h":H,"quads":[[x,y,w,h,"#rrggbb",radius,z],...]} in
 * painter order. Coordinates rounded to 0.1px — the payload is
 * per-frame, precision past that is invisible. */
export function drawListJson(quads: Quad[], width: number, height: number): string {
  const r1 = (v: number): number => Math.round(v * 10) / 10;
  return JSON.stringify({
    w: Math.round(width),
    h: Math.round(height),
    quads: quads.map((q) => [
      r1(q.x),
      r1(q.y),
      r1(q.w),
      r1(q.h),
      q.color,
      r1(q.radius),
      r1(q.z),
    ]),
  });
}

/** Evdev keycode -> Runner input (Sevyn.onKey delivery, engine
 * slice 2: Fabric delivers unconsumed keys to the app — arrows
 * included, no capture field). Left/Right or A/D steer, Up/W/
 * Space/Enter jump+start, Down/S slide, P/Esc pause. Null for
 * keys the game does not use. */
export function keyToInput(key: number): Partial<NativeInput> | null {
  switch (key) {
    case 105: // KEY_LEFT
    case 30: // KEY_A
      return { steer: -1 };
    case 106: // KEY_RIGHT
    case 32: // KEY_D
      return { steer: 1 };
    case 103: // KEY_UP
    case 17: // KEY_W
    case 57: // KEY_SPACE
    case 28: // KEY_ENTER
      return { jump: true, start: true };
    case 108: // KEY_DOWN
    case 31: // KEY_S
      return { slide: true };
    case 25: // KEY_P
    case 1: // KEY_ESC
      return { pause: true };
    default:
      return null;
  }
}

/** Honest surface label from a gameSurfaceStatus/gameRender
 * reply: wgpu backend + device, software called software. */
export function surfaceLabel(reply: {
  ok: boolean;
  backend?: string;
  device?: string;
  software?: boolean;
  error?: string;
}): string {
  if (!reply.ok)
    return "RN Views fallback (wgpu unavailable: " + (reply.error ?? "unknown") + ")";
  const kind = reply.software ? "software" : "GPU";
  return (
    "wgpu " +
    (reply.backend ?? "?") +
    " · " +
    (reply.device ?? "unknown device") +
    " (" +
    kind +
    ")"
  );
}
