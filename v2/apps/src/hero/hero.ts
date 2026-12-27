// Sevyn Hero — proof game seed (0.1.0, 2026-12-26).
// Original arena melee vs AI on the current engine pin: wave
// combat in a ring arena, light/heavy strikes, block, dodge,
// stamina, combo scoring, and a cinematic intro timeline
// (camera keyframes + letterbox + title) that hands control to
// the player. Pure logic — no RN/engine imports — unit-tested
// in v2/apps/test/hero-test.mjs. Models are original procedural
// GLBs (assets/hero/). Honest limits: fighters are low-poly
// box humanoids with procedural swing poses (no skeletal
// animation clips yet); AI is a state machine, not behaviour
// trees. Labelled in-app.

export const HERO_VERSION = "0.1.0";
export const ARENA_RADIUS = 15.2;

export interface Fighter {
  x: number;
  z: number;
  heading: number;
  health: number;
  maxHealth: number;
  stamina: number;
  /** Seconds remaining in the current action. */
  actionTime: number;
  action: "idle" | "windup" | "strike" | "recover" | "block" | "dodge" | "hit" | "down";
  /** Attack kind in flight. */
  attack: "light" | "heavy" | null;
  hitApplied: boolean;
  vx: number;
  vz: number;
  combo: number;
  comboTimer: number;
}

export interface Foe extends Fighter {
  id: number;
  aiState: "approach" | "strafe" | "windup" | "strike" | "recover" | "retreat";
  aiTimer: number;
  strafeDir: 1 | -1;
  aggression: number;
}

export type HeroPhase = "intro" | "fight" | "victory" | "defeat";

export interface HeroState {
  phase: HeroPhase;
  time: number;
  introTime: number;
  wave: number;
  score: number;
  player: Fighter;
  foes: Foe[];
  notice: string;
  shake: number;
}

export const INTRO_SECONDS = 6.5;

function newFighter(x: number, z: number, heading: number, hp: number): Fighter {
  return {
    x,
    z,
    heading,
    health: hp,
    maxHealth: hp,
    stamina: 100,
    actionTime: 0,
    action: "idle",
    attack: null,
    hitApplied: false,
    vx: 0,
    vz: 0,
    combo: 0,
    comboTimer: 0,
  };
}

export function spawnWave(wave: number): Foe[] {
  const count = Math.min(2 + wave, 6);
  const foes: Foe[] = [];
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2 + wave * 0.7;
    const r = 10.5;
    const foe = newFighter(
      Math.sin(angle) * r,
      Math.cos(angle) * r,
      angle + Math.PI,
      55 + wave * 14,
    ) as Foe;
    foe.id = i;
    foe.aiState = "approach";
    foe.aiTimer = 0.4 + i * 0.35;
    foe.strafeDir = i % 2 === 0 ? 1 : -1;
    foe.aggression = Math.min(1, 0.42 + wave * 0.11);
    foes.push(foe);
  }
  return foes;
}

export function newHero(): HeroState {
  return {
    phase: "intro",
    time: 0,
    introTime: 0,
    wave: 1,
    score: 0,
    player: newFighter(0, 7.5, Math.PI, 130),
    foes: spawnWave(1),
    notice: "",
    shake: 0,
  };
}

export interface HeroInput {
  moveX: number; // -1..1 strafe
  moveZ: number; // -1..1 forward
  light: boolean;
  heavy: boolean;
  block: boolean;
  dodge: boolean;
  skipIntro: boolean;
}

export const NO_HERO_INPUT: HeroInput = {
  moveX: 0,
  moveZ: 0,
  light: false,
  heavy: false,
  block: false,
  dodge: false,
  skipIntro: false,
};

const ATTACKS = {
  light: {
    windup: 0.16,
    strike: 0.14,
    recover: 0.24,
    range: 2.35,
    arc: 1.15,
    damage: 13,
    stamina: 12,
  },
  heavy: {
    windup: 0.38,
    strike: 0.2,
    recover: 0.46,
    range: 2.6,
    arc: 1.35,
    damage: 27,
    stamina: 30,
  },
} as const;

function angleDiff(a: number, b: number): number {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function clampArena(f: Fighter): void {
  const d = Math.hypot(f.x, f.z);
  if (d > ARENA_RADIUS) {
    f.x *= ARENA_RADIUS / d;
    f.z *= ARENA_RADIUS / d;
  }
}

function startAttack(f: Fighter, kind: "light" | "heavy"): boolean {
  const spec = ATTACKS[kind];
  if (f.action !== "idle" && f.action !== "block") return false;
  if (f.stamina < spec.stamina) return false;
  f.stamina -= spec.stamina;
  f.action = "windup";
  f.actionTime = spec.windup;
  f.attack = kind;
  f.hitApplied = false;
  return true;
}

function applyStrike(
  state: HeroState,
  attacker: Fighter,
  targets: Fighter[],
  isPlayer: boolean,
): void {
  if (!attacker.attack || attacker.hitApplied) return;
  const spec = ATTACKS[attacker.attack];
  for (const target of targets) {
    if (target.health <= 0 || target.action === "down") continue;
    const dx = target.x - attacker.x;
    const dz = target.z - attacker.z;
    const dist = Math.hypot(dx, dz);
    if (dist > spec.range) continue;
    const toTarget = Math.atan2(dx, dz);
    if (Math.abs(angleDiff(toTarget, attacker.heading)) > spec.arc) continue;
    attacker.hitApplied = true;
    const blocking =
      target.action === "block" &&
      Math.abs(angleDiff(target.heading, toTarget + Math.PI)) < 1.2;
    const dodging = target.action === "dodge";
    if (dodging) {
      if (isPlayer) state.notice = "Dodged";
      continue;
    }
    let damage: number = spec.damage;
    if (blocking) damage = Math.round(damage * 0.18);
    target.health = Math.max(0, target.health - damage);
    const knock = blocking ? 1.2 : attacker.attack === "heavy" ? 5.2 : 2.6;
    target.vx += Math.sin(toTarget) * knock;
    target.vz += Math.cos(toTarget) * knock;
    if (target.health <= 0) {
      target.action = "down";
      target.actionTime = 999;
      if (isPlayer) {
        state.score += 250;
        state.notice = "Foe down +250";
      }
    } else if (!blocking) {
      target.action = "hit";
      target.actionTime = attacker.attack === "heavy" ? 0.42 : 0.26;
      target.attack = null;
    }
    if (isPlayer) {
      attacker.combo++;
      attacker.comboTimer = 2.2;
      state.score += damage * 4 + attacker.combo * 6;
      state.shake = Math.min(
        1,
        state.shake + (attacker.attack === "heavy" ? 0.55 : 0.28),
      );
    } else {
      state.shake = Math.min(1, state.shake + 0.4);
      state.notice = blocking ? "Blocked" : "Hit taken";
    }
  }
}

function stepFighterTimers(
  state: HeroState,
  f: Fighter,
  targets: Fighter[],
  isPlayer: boolean,
  dt: number,
): void {
  f.stamina = Math.min(100, f.stamina + dt * (f.action === "block" ? 7 : 17));
  if (f.comboTimer > 0) {
    f.comboTimer -= dt;
    if (f.comboTimer <= 0) f.combo = 0;
  }
  // Knockback friction.
  f.x += f.vx * dt;
  f.z += f.vz * dt;
  f.vx *= Math.max(0, 1 - dt * 7);
  f.vz *= Math.max(0, 1 - dt * 7);
  clampArena(f);
  if (f.actionTime > 0 && f.action !== "down") {
    f.actionTime -= dt;
    if (f.action === "strike") applyStrike(state, f, targets, isPlayer);
    if (f.actionTime <= 0) {
      if (f.action === "windup" && f.attack) {
        f.action = "strike";
        f.actionTime = ATTACKS[f.attack].strike;
        // Lunge into the strike.
        f.vx += Math.sin(f.heading) * (f.attack === "heavy" ? 3.4 : 2.2);
        f.vz += Math.cos(f.heading) * (f.attack === "heavy" ? 3.4 : 2.2);
      } else if (f.action === "strike" && f.attack) {
        f.action = "recover";
        f.actionTime = ATTACKS[f.attack].recover;
      } else {
        f.action = "idle";
        f.attack = null;
        f.actionTime = 0;
      }
    }
  }
}

export function stepHero(state: HeroState, input: HeroInput, dt: number): void {
  state.time += dt;
  state.shake = Math.max(0, state.shake - dt * 2.6);
  if (state.phase === "intro") {
    state.introTime += dt;
    if (input.skipIntro || state.introTime >= INTRO_SECONDS) {
      state.phase = "fight";
      state.notice = "Wave 1 — fight";
    }
    return;
  }
  if (state.phase !== "fight") return;
  const player = state.player;
  const alive = state.foes.filter((f) => f.health > 0);
  // Player movement (camera-relative: forward = -z at spawn).
  if (player.action === "idle" || player.action === "block") {
    if (input.dodge && player.stamina >= 18) {
      player.stamina -= 18;
      player.action = "dodge";
      player.actionTime = 0.34;
      const dx = input.moveX !== 0 ? input.moveX : Math.sin(player.heading);
      const dz = input.moveZ !== 0 ? -input.moveZ : Math.cos(player.heading);
      const len = Math.hypot(dx, dz) || 1;
      player.vx += (dx / len) * 8.5;
      player.vz += (dz / len) * 8.5;
    } else if (input.light) {
      startAttack(player, "light");
    } else if (input.heavy) {
      startAttack(player, "heavy");
    } else if (input.block) {
      player.action = "block";
      player.actionTime = 0.12;
    } else {
      const speed = 4.6;
      const mx = input.moveX * speed;
      const mz = -input.moveZ * speed;
      player.x += mx * dt;
      player.z += mz * dt;
      if (Math.abs(mx) + Math.abs(mz) > 0.4) {
        player.heading = Math.atan2(mx, mz);
      }
      clampArena(player);
    }
  }
  // Face the nearest foe while attacking/blocking (soft lock).
  if (alive.length > 0 && player.action !== "idle") {
    let nearest = alive[0];
    let best = Infinity;
    for (const foe of alive) {
      const d = Math.hypot(foe.x - player.x, foe.z - player.z);
      if (d < best) {
        best = d;
        nearest = foe;
      }
    }
    if (best < 5) {
      player.heading = Math.atan2(nearest.x - player.x, nearest.z - player.z);
    }
  }
  stepFighterTimers(state, player, state.foes, true, dt);
  // Foe AI.
  for (const foe of state.foes) {
    if (foe.health <= 0) continue;
    const dx = player.x - foe.x;
    const dz = player.z - foe.z;
    const dist = Math.hypot(dx, dz);
    const toPlayer = Math.atan2(dx, dz);
    foe.heading += Math.max(
      -3.4 * dt,
      Math.min(3.4 * dt, angleDiff(toPlayer, foe.heading) * 6 * dt),
    );
    foe.aiTimer -= dt;
    if (foe.action === "idle" || foe.action === "block") {
      if (foe.aiTimer <= 0) {
        const roll = Math.abs(Math.sin(state.time * 12.9 + foe.id * 78.2)) % 1;
        if (dist > 2.1) foe.aiState = "approach";
        else if (roll < foe.aggression) {
          foe.aiState = "windup";
          startAttack(foe, roll < 0.22 ? "heavy" : "light");
          foe.aiTimer = 0.9 + (1 - foe.aggression) * 1.1;
        } else if (roll < foe.aggression + 0.24) {
          foe.aiState = "strafe";
          foe.strafeDir = foe.strafeDir === 1 ? -1 : 1;
          foe.aiTimer = 0.7;
        } else {
          foe.action = "block";
          foe.actionTime = 0.5;
          foe.aiTimer = 0.8;
        }
      }
      const speed = 3.1 + state.wave * 0.22;
      if (foe.aiState === "approach" && dist > 1.85) {
        foe.x += Math.sin(toPlayer) * speed * dt;
        foe.z += Math.cos(toPlayer) * speed * dt;
      } else if (foe.aiState === "strafe") {
        foe.x += Math.cos(toPlayer) * foe.strafeDir * speed * 0.75 * dt;
        foe.z += -Math.sin(toPlayer) * foe.strafeDir * speed * 0.75 * dt;
        if (dist < 1.6) {
          foe.x -= Math.sin(toPlayer) * speed * 0.5 * dt;
          foe.z -= Math.cos(toPlayer) * speed * 0.5 * dt;
        }
      }
      clampArena(foe);
    }
    stepFighterTimers(state, foe, [player], false, dt);
  }
  // Separation so fighters do not stack.
  const all: Fighter[] = [player, ...alive];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i];
      const b = all[j];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const d = Math.hypot(dx, dz);
      if (d > 0.001 && d < 0.85) {
        const push = ((0.85 - d) / 2) * 0.8;
        a.x -= (dx / d) * push;
        a.z -= (dz / d) * push;
        b.x += (dx / d) * push;
        b.z += (dz / d) * push;
      }
    }
  }
  if (player.health <= 0) {
    state.phase = "defeat";
    state.notice = "Defeated — press Enter to retry";
    return;
  }
  if (state.foes.every((f) => f.health <= 0)) {
    state.wave++;
    state.score += 500;
    player.health = Math.min(player.maxHealth, player.health + 34);
    state.foes = spawnWave(state.wave);
    state.notice = `Wave ${state.wave} — +500, health restored`;
  }
}

export function restartHero(state: HeroState): void {
  const fresh = newHero();
  fresh.phase = "fight";
  Object.assign(state, fresh);
}

// ------------------------------------------------------------------
// Cinematic intro: camera keyframes + letterbox + title beats.
// ------------------------------------------------------------------

export interface CinematicFrame {
  eye: [number, number, number];
  target: [number, number, number];
  fov: number;
  letterbox: number; // 0..1 fraction of half-height
  title: string;
  subtitle: string;
}

const INTRO_KEYS: {
  t: number;
  eye: [number, number, number];
  target: [number, number, number];
  fov: number;
}[] = [
  { t: 0, eye: [26, 15, 26], target: [0, 1, 0], fov: 46 },
  { t: 2.2, eye: [-14, 6, 18], target: [0, 1.2, 4], fov: 52 },
  { t: 4.2, eye: [4.5, 2.2, 13.5], target: [0, 1.3, 7.5], fov: 58 },
  { t: INTRO_SECONDS, eye: [0, 7.5, 17.5], target: [0, 1.1, 2], fov: 60 },
];

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

export function cinematicFrame(introTime: number): CinematicFrame {
  const t = Math.min(INTRO_SECONDS, Math.max(0, introTime));
  let a = INTRO_KEYS[0];
  let b = INTRO_KEYS[INTRO_KEYS.length - 1];
  for (let i = 0; i < INTRO_KEYS.length - 1; i++) {
    if (t >= INTRO_KEYS[i].t && t <= INTRO_KEYS[i + 1].t) {
      a = INTRO_KEYS[i];
      b = INTRO_KEYS[i + 1];
      break;
    }
  }
  const span = Math.max(0.001, b.t - a.t);
  const k = smooth(Math.min(1, Math.max(0, (t - a.t) / span)));
  const lerp3 = (
    u: [number, number, number],
    v: [number, number, number],
  ): [number, number, number] => [
    u[0] + (v[0] - u[0]) * k,
    u[1] + (v[1] - u[1]) * k,
    u[2] + (v[2] - u[2]) * k,
  ];
  const letterbox =
    t < 0.7 ? t / 0.7 : t > INTRO_SECONDS - 0.8 ? (INTRO_SECONDS - t) / 0.8 : 1;
  return {
    eye: lerp3(a.eye, b.eye),
    target: lerp3(a.target, b.target),
    fov: a.fov + (b.fov - a.fov) * k,
    letterbox: Math.max(0, Math.min(1, letterbox)),
    title: t > 1.1 && t < 5.4 ? "SEVYN HERO" : "",
    subtitle: t > 1.7 && t < 5.4 ? "Arena of the First Light — proof build" : "",
  };
}

/** Procedural swing pose: rotX/rotZ + height for a fighter. */
export function fighterPose(f: Fighter): {
  rotX: number;
  rotZ: number;
  y: number;
  scale: number;
} {
  if (f.action === "down")
    return { rotX: -Math.PI / 2 + 0.12, rotZ: 0, y: 0.28, scale: 1 };
  if (f.action === "windup") return { rotX: -0.34, rotZ: 0.16, y: 0, scale: 1 };
  if (f.action === "strike") return { rotX: 0.52, rotZ: -0.3, y: 0.05, scale: 1.03 };
  if (f.action === "hit") return { rotX: -0.42, rotZ: 0.1, y: 0, scale: 0.98 };
  if (f.action === "block") return { rotX: 0.14, rotZ: 0, y: -0.06, scale: 0.97 };
  if (f.action === "dodge") return { rotX: 0.3, rotZ: 0.44, y: -0.18, scale: 0.94 };
  return { rotX: 0, rotZ: 0, y: 0, scale: 1 };
}
