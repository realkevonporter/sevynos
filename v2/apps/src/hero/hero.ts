// Sevyn Hero — arena melee (0.1.0 seed, 2026-12-26).
// Original arena melee vs AI on the current engine pin: wave
// combat in a ring arena, light/heavy strikes, block, dodge,
// stamina, combo scoring, and a cinematic intro timeline
// (camera keyframes + letterbox + title) that hands control to
// the player. Pure logic — no RN/engine imports — unit-tested
// in v2/apps/test/hero-test.mjs. Models are original procedural
// GLBs (assets/hero/). Honest limits: procedural fighters
// with pose animation (no skeletal animation clips yet);
// AI is a state machine, not behaviour trees. Labelled in-app.

export const HERO_VERSION = "0.10.0";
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
  /** 0.2.0: poise (stagger resistance), hit-reaction direction
   * (world heading the blow came from) + strength, parry window
   * timer, root-motion velocity during strike frames. */
  poise: number;
  hitFrom: number;
  hitStrength: number;
  parryTimer: number;
  rootVx: number;
  rootVz: number;
}

export type FoeArchetype = "duelist" | "brute" | "skirmisher";
export interface ArchetypeSpec {
  hpScale: number; speedScale: number; damageScale: number;
  poise: number; aggressionBonus: number; heavyChance: number;
  feintChance: number; label: string;
  /** 0.10.0 presentation: model scale (brute hulks, skirmisher slight). */
  scale: number;
}
export const ARCHETYPES: Record<FoeArchetype, ArchetypeSpec> = {
  duelist: { hpScale: 1, speedScale: 1.05, damageScale: 1, poise: 34, aggressionBonus: 0.08, heavyChance: 0.22, feintChance: 0.3, label: "Duelist", scale: 1 },
  brute: { hpScale: 1.85, speedScale: 0.72, damageScale: 1.55, poise: 95, aggressionBonus: -0.05, heavyChance: 0.55, feintChance: 0.05, label: "Brute", scale: 1.25 },
  skirmisher: { hpScale: 0.72, speedScale: 1.38, damageScale: 0.78, poise: 20, aggressionBonus: 0.16, heavyChance: 0.1, feintChance: 0.45, label: "Skirmisher", scale: 0.92 },
};
export function archetypeFor(wave: number, index: number): FoeArchetype {
  if (wave >= 2 && index % 4 === 3) return "brute";
  if (index % 3 === 2) return "skirmisher";
  return "duelist";
}
export interface Foe extends Fighter {
  id: number;
  archetype: FoeArchetype;
  aiState: "approach" | "strafe" | "windup" | "strike" | "recover" | "retreat" | "feint" | "parry";
  aiTimer: number;
  strafeDir: 1 | -1;
  aggression: number;
  feinted: boolean;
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
  /** 0.2.0 seamless intro: 0..1 blend from cinematic camera to
   * gameplay camera over the last 1.2 s (and on skip). */
  introBlend: number;
  parries: number;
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
    poise: 50,
    hitFrom: 0,
    hitStrength: 0,
    parryTimer: 0,
    rootVx: 0,
    rootVz: 0,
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
    foe.archetype = archetypeFor(wave, i);
    const spec = ARCHETYPES[foe.archetype];
    foe.maxHealth = Math.round(foe.maxHealth * spec.hpScale);
    foe.health = foe.maxHealth;
    foe.poise = spec.poise;
    foe.feinted = false;
    foe.aiState = "approach";
    foe.aiTimer = 0.4 + i * 0.35;
    foe.strafeDir = i % 2 === 0 ? 1 : -1;
    foe.aggression = Math.min(1, 0.42 + wave * 0.11 + spec.aggressionBonus);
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
    introBlend: 0,
    parries: 0,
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
    rootMotion: 1.15,
  },
  heavy: {
    windup: 0.38,
    strike: 0.2,
    recover: 0.46,
    range: 2.6,
    arc: 1.35,
    damage: 27,
    stamina: 30,
    rootMotion: 1.9,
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
    // Parry: blocking inside the parry window negates damage,
    // staggers the attacker and opens a counter window.
    if (blocking && target.parryTimer > 0) {
      attacker.action = "hit";
      attacker.actionTime = 0.55;
      attacker.attack = null;
      attacker.hitFrom = Math.atan2(target.x - attacker.x, target.z - attacker.z);
      attacker.hitStrength = 1;
      if (!isPlayer) { state.parries++; state.score += 120; state.notice = "Parried! +120"; }
      else state.notice = "Parried";
      continue;
    }
    let damage: number = spec.damage;
    const arch = (attacker as Foe).archetype;
    if (!isPlayer && arch) damage = Math.round(damage * ARCHETYPES[arch].damageScale);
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
      target.hitFrom = toTarget;
      target.hitStrength = attacker.attack === "heavy" ? 1 : 0.55;
      // Poise: heavy/brute blows break through; light hits on a
      // high-poise foe chip without interrupting its attack.
      const poiseDamage = damage * (attacker.attack === "heavy" ? 1.6 : 1);
      if (poiseDamage >= target.poise * 0.45 || target.action !== "windup") {
        target.action = "hit";
        target.actionTime = attacker.attack === "heavy" ? 0.42 : 0.26;
        target.attack = null;
      } else if (isPlayer) {
        state.notice = "Poise held — heavy attacks break it";
      }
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
  // Knockback friction + root-motion translation.
  f.x += (f.vx + f.rootVx) * dt;
  f.z += (f.vz + f.rootVz) * dt;
  f.parryTimer = Math.max(0, f.parryTimer - dt);
  f.hitStrength = Math.max(0, f.hitStrength - dt * 2.4);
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
        // Root motion: the strike carries the fighter forward
        // exactly ATTACKS.rootMotion metres over the strike
        // frames (integrated below, not a velocity impulse).
        const rootSpeed = ATTACKS[f.attack].rootMotion / ATTACKS[f.attack].strike;
        f.rootVx = Math.sin(f.heading) * rootSpeed;
        f.rootVz = Math.cos(f.heading) * rootSpeed;
      } else if (f.action === "strike" && f.attack) {
        f.rootVx = 0;
        f.rootVz = 0;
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
    // Seamless blend: last 1.2 s eases cinematic -> gameplay
    // camera (HeroApp lerps eye/target/fov by introBlend);
    // skipping jumps the blend, not the camera.
    const blendStart = INTRO_SECONDS - 1.2;
    state.introBlend = input.skipIntro
      ? 1
      : Math.min(1, Math.max(0, (state.introTime - blendStart) / 1.2));
    state.introBlend = state.introBlend * state.introBlend * (3 - 2 * state.introBlend);
    if (input.skipIntro || state.introTime >= INTRO_SECONDS) {
      state.phase = "fight";
      state.introBlend = 1;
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
      if (player.action !== "block") player.parryTimer = 0.22;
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
        const arch = ARCHETYPES[foe.archetype];
        if (dist > 2.1) foe.aiState = "approach";
        else if (roll < foe.aggression) {
          // Feint: show a windup, cancel into strafe, then the
          // next decision is a real attack (feinted flag).
          if (!foe.feinted && roll < arch.feintChance * foe.aggression) {
            foe.feinted = true;
            foe.aiState = "feint";
            foe.action = "windup";
            foe.actionTime = 0.18;
            foe.attack = "light";
            foe.aiTimer = 0.34;
          } else {
            foe.feinted = false;
            foe.aiState = "windup";
            startAttack(foe, roll < arch.heavyChance ? "heavy" : "light");
            foe.aiTimer = 0.9 + (1 - foe.aggression) * 1.1;
          }
        } else if (roll < foe.aggression + 0.24) {
          foe.aiState = "strafe";
          foe.strafeDir = foe.strafeDir === 1 ? -1 : 1;
          foe.aiTimer = 0.7;
        } else {
          foe.action = "block";
          foe.parryTimer = 0.2;
          foe.actionTime = 0.5;
          foe.aiTimer = 0.8;
        }
      }
      const speed = (3.1 + state.wave * 0.22) * ARCHETYPES[foe.archetype].speedScale;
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
    if (foe.aiState === "feint" && foe.action === "windup" && foe.actionTime <= dt + 0.001) {
      // Cancel the feint before the strike frame.
      foe.action = "idle";
      foe.attack = null;
      foe.actionTime = 0;
      foe.aiState = "strafe";
      foe.strafeDir = foe.strafeDir === 1 ? -1 : 1;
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

export const GAMEPLAY_CAMERA = { eye: [0, 7.5, 17.5] as [number, number, number], target: [0, 1.1, 2] as [number, number, number], fov: 60 };
/** Blend a cinematic frame toward the gameplay camera by
 * introBlend (0 = pure cinematic, 1 = gameplay, no cut). */
export function blendCinematic(frame: CinematicFrame, blend: number): CinematicFrame {
  const k = Math.min(1, Math.max(0, blend));
  const lerp3 = (u: [number, number, number], v: [number, number, number]): [number, number, number] =>
    [u[0] + (v[0] - u[0]) * k, u[1] + (v[1] - u[1]) * k, u[2] + (v[2] - u[2]) * k];
  return {
    ...frame,
    eye: lerp3(frame.eye, GAMEPLAY_CAMERA.eye),
    target: lerp3(frame.target, GAMEPLAY_CAMERA.target),
    fov: frame.fov + (GAMEPLAY_CAMERA.fov - frame.fov) * k,
    letterbox: frame.letterbox * (1 - k),
  };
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
    subtitle: t > 1.7 && t < 5.4 ? "Arena of the First Light" : "",
  };
}

/** 0.10.0 pose animation: pure procedural poses over the
 * existing MeshInstance protocol (rotX/rotZ/y/scale only —
 * the engine type has no emissive/alpha field, paint is the
 * only colour channel). `time` (s, desync per fighter) and
 * `speed` (m/s ground speed) drive idle breathing and walk
 * bob/lean; `downAge` (s since downed) drives the fall +
 * settle. All optional: omitted opts keep the old static
 * read (actionTime 0 = pose peak). */
export interface FighterPoseOpts {
  time?: number;
  speed?: number;
  downAge?: number;
}
export interface FighterPose { rotX: number; rotZ: number; y: number; scale: number }

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const easeOut = (t: number) => 1 - (1 - t) * (1 - t) * (1 - t);
const easeInOut = (t: number) => t * t * (3 - 2 * t);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Action progress 0..1 from remaining actionTime. Durations
 * mirror ATTACKS / stepHero timers; actionTime<=0 (or a
 * hand-built fighter in tests) reads as the pose peak. */
function actionProgress(f: Fighter): number {
  const dur =
    f.action === "windup" ? (f.attack === "heavy" ? 0.38 : 0.16)
    : f.action === "strike" ? (f.attack === "heavy" ? 0.2 : 0.14)
    : f.action === "recover" ? (f.attack === "heavy" ? 0.46 : 0.24)
    : f.action === "dodge" ? 0.34
    : f.action === "hit" ? 0.42
    : 0;
  if (dur <= 0) return 1;
  if (f.actionTime <= 0) return 1;
  return clamp01(1 - f.actionTime / dur);
}

export function fighterPose(f: Fighter, opts: FighterPoseOpts = {}): FighterPose {
  const time = opts.time ?? 0;
  const speed = Math.max(0, opts.speed ?? Math.hypot(f.vx, f.vz));
  const p = actionProgress(f);
  const heavy = f.attack === "heavy" ? 1 : 0;
  if (f.action === "down") {
    // Fall + settle: tip over fast, small bounce, then rest.
    const age = opts.downAge ?? 1;
    const fall = easeOut(clamp01(age / 0.45));
    const bounce = age > 0.45 && age < 0.9
      ? Math.sin(((age - 0.45) / 0.45) * Math.PI) * 0.05 : 0;
    return {
      rotX: lerp(-0.25, -Math.PI / 2 + 0.12, fall) + bounce,
      rotZ: 0.18 * fall,
      y: lerp(0, 0.28, fall) + bounce * 0.4,
      scale: 1,
    };
  }
  if (f.action === "windup") {
    // Anticipation: coil back + crouch, deeper for heavy.
    const k = easeInOut(p);
    return {
      rotX: -(0.3 + 0.28 * heavy) * k,
      rotZ: (0.16 + 0.16 * heavy) * k,
      y: -(0.05 + 0.07 * heavy) * k,
      scale: 1 - 0.025 * k,
    };
  }
  if (f.action === "strike") {
    // Snap from the coil through to follow-through.
    const k = easeOut(p);
    return {
      rotX: lerp(-(0.3 + 0.28 * heavy), 0.52 + 0.14 * heavy, k),
      rotZ: lerp(0.16 + 0.16 * heavy, -(0.3 + 0.14 * heavy), k),
      y: Math.sin(p * Math.PI) * (0.05 + 0.05 * heavy),
      scale: 1 + 0.03 * Math.sin(p * Math.PI) + 0.015 * heavy * k,
    };
  }
  if (f.action === "recover") {
    // Follow-through settles back toward guard.
    const k = easeInOut(p);
    return {
      rotX: lerp(0.52 + 0.14 * heavy, 0.06, k),
      rotZ: lerp(-(0.3 + 0.14 * heavy), 0, k),
      y: -0.04 * Math.sin(p * Math.PI),
      scale: lerp(1.02, 1, k),
    };
  }
  if (f.action === "hit") {
    // Directional recoil: sharp at impact, eases out.
    const rel = angleDiff(f.hitFrom, f.heading);
    const s = Math.max(0.25, Math.min(1, f.hitStrength));
    const env = s * (1 - 0.55 * easeInOut(p));
    return {
      rotX: -0.5 * env * Math.cos(rel),
      rotZ: 0.4 * env * Math.sin(rel),
      y: 0.03 * env * Math.sin(p * Math.PI),
      scale: 1 - 0.04 * env,
    };
  }
  if (f.action === "block") {
    // Brace: crouch behind guard, tremor while absorbing.
    const tremor = f.hitStrength > 0.05 ? Math.sin(time * 55) * 0.02 * f.hitStrength : 0;
    return { rotX: 0.18 + tremor, rotZ: tremor * 0.6, y: -0.09, scale: 0.96 };
  }
  if (f.action === "dodge") {
    // Whole-body roll in the dodge direction (velocity vs
    // heading signs it), lifted mid-roll to limit clipping.
    const fwd = f.vx * Math.sin(f.heading) + f.vz * Math.cos(f.heading);
    const dir = fwd < -0.5 ? -1 : 1;
    return {
      rotX: dir * easeInOut(p) * Math.PI * 2,
      rotZ: 0.12 * Math.sin(p * Math.PI),
      y: Math.sin(p * Math.PI) * 0.32 - 0.05,
      scale: 0.94,
    };
  }
  // Idle / moving: breathing at rest, bob + lean + sway walking.
  const breathe = Math.sin(time * 1.9);
  if (speed > 0.6) {
    const stride = time * (5.5 + speed * 1.6);
    const amp = Math.min(1, speed / 4.5);
    return {
      rotX: 0.05 + Math.min(0.16, speed * 0.028) + Math.sin(stride * 2) * 0.02 * amp,
      rotZ: Math.sin(stride) * 0.07 * amp,
      y: Math.abs(Math.sin(stride)) * 0.09 * amp,
      scale: 1 + breathe * 0.004,
    };
  }
  return {
    rotX: 0.025 * breathe,
    rotZ: 0.015 * Math.sin(time * 1.3),
    y: 0.018 * breathe,
    scale: 1 + 0.009 * breathe,
  };
}

/** 0.10.0 paint channel: hit flash (lerp toward white by
 * remaining hitStrength) and down fade (lerp toward dark
 * grey over ~1.2 s after downing). Paint is the only colour
 * channel in the MeshInstance protocol. Pure. */
export function fighterPaint(
  base: [number, number, number],
  f: Fighter,
  downAge?: number,
): [number, number, number] {
  let c: [number, number, number] = [base[0], base[1], base[2]];
  if (f.action === "down" || f.health <= 0) {
    const k = clamp01((downAge ?? 1.2) / 1.2) * 0.75;
    const grey: [number, number, number] = [0.22, 0.22, 0.25];
    c = [lerp(c[0], grey[0], k), lerp(c[1], grey[1], k), lerp(c[2], grey[2], k)];
    return c;
  }
  if (f.action === "hit" && f.hitStrength > 0) {
    const k = Math.min(0.85, f.hitStrength * 0.85);
    c = [lerp(c[0], 1, k), lerp(c[1], 0.95, k), lerp(c[2], 0.9, k)];
  } else if (f.action === "block" && f.hitStrength > 0.05) {
    const k = Math.min(0.35, f.hitStrength * 0.35);
    c = [lerp(c[0], 0.85, k), lerp(c[1], 0.9, k), lerp(c[2], 1, k)];
  }
  return c;
}

/** 0.10.0 camera: slight FOV kick while a heavy strike is
 * in flight (peak mid-strike, +4.5 deg; light +1.5). Pure;
 * HeroApp adds it to the gameplay FOV. */
export function strikeFovKick(f: Fighter): number {
  if (f.action !== "strike") return 0;
  const p = actionProgress(f);
  return Math.sin(p * Math.PI) * (f.attack === "heavy" ? 4.5 : 1.5);
}

/** Engine v0.13.0 character/ragdoll/cloth/cinematic knobs,
 * mirroring the Rust for_tier presets at pin 2da7f554
 * (character.rs CharacterKnobs, ragdoll.rs RagdollKnobs,
 * cloth.rs ClothKnobs, cinematic.rs CinematicConfig).
 * Game-side logic consumes them below (capsule step budget,
 * ragdoll blend, cape cloth sway, facial/cinematic rate);
 * the daemon protocol does not parse them yet. */
export function heroEngineKnobs(tier: number) {
  const t = tier <= 0 ? 0 : tier >= 2 ? 2 : 1;
  return [
    { character: { maxSubsteps: 4, slideIterations: 2, maxColliders: 64 },
      ragdoll: { substeps: 2, iterations: 4, maxSimulatedBones: 8 },
      cloth: { substeps: 4, iterations: 1, maxActiveStrands: 32 },
      cinematic: { facialUpdateHz: 15, maxMorphs: 16, coarticulation: 0.04 } },
    { character: { maxSubsteps: 8, slideIterations: 4, maxColliders: 512 },
      ragdoll: { substeps: 4, iterations: 8, maxSimulatedBones: 16 },
      cloth: { substeps: 8, iterations: 2, maxActiveStrands: 128 },
      cinematic: { facialUpdateHz: 30, maxMorphs: 32, coarticulation: 0.05 } },
    { character: { maxSubsteps: 16, slideIterations: 6, maxColliders: 4096 },
      ragdoll: { substeps: 8, iterations: 16, maxSimulatedBones: 64 },
      cloth: { substeps: 16, iterations: 4, maxActiveStrands: 1024 },
      cinematic: { facialUpdateHz: 0, maxMorphs: 64, coarticulation: 0.06 } },
  ][t];
}

/** Ragdoll blend weight 0..1 for a fighter: extremities hand
 * over first on a hit (ragdoll.rs policy), root recovers
 * first. `part` 0=root..1=extremity; down fighters go full. */
export function ragdollBlend(fighter: Fighter, part: number): number {
  const p = Math.min(1, Math.max(0, part));
  if (fighter.action === "down" || fighter.health <= 0) return 1;
  if (fighter.action !== "hit") return 0;
  const strength = Math.min(1, fighter.hitStrength);
  return Math.min(1, strength * (0.35 + 0.65 * p));
}

/** Cape/cloth sway angle (rad) from fighter velocity + time:
 * XPBD cloth preview driven by the tier substep budget —
 * more substeps, tighter tracking of the velocity target. */
export function clothSway(fighter: Fighter, timeS: number, tier: number): number {
  const speed = Math.hypot(fighter.vx, fighter.vz);
  const target = Math.min(0.9, speed * 0.12) + Math.sin(timeS * 3.1) * 0.05;
  const track = Math.min(1, heroEngineKnobs(tier).cloth.substeps / 16);
  return target * (0.55 + 0.45 * track);
}

/** Character-controller step budget: substeps needed so a
 * fast fighter cannot tunnel the arena wall in one step,
 * capped by the tier's maxSubsteps. */
export function characterSubsteps(fighter: Fighter, dt: number, tier: number): number {
  const speed = Math.hypot(fighter.vx, fighter.vz);
  const needed = Math.max(1, Math.ceil((speed * dt) / 0.08));
  return Math.min(heroEngineKnobs(tier).character.maxSubsteps, needed);
}

// --- Perf (0.9.0): app-level DRS + sim substeps + HUD label.
// Pure helpers, unit-tested. Engine adaptive/DRS still runs
// daemon-side; these cover the SHM/software path where the
// requested w/h itself is the readback cost, and low fps must
// not become slow motion.

/** Frame-time target from panel refresh: half refresh rate
 * (60Hz -> 33.3ms baseline, 120Hz -> 16.7ms), clamped
 * [16.7, 33.3]. Unknown refresh keeps 33.3. */
export function heroDrsTargetMs(refreshMhz: number | null): number {
  if (refreshMhz === null || !Number.isFinite(refreshMhz) || refreshMhz <= 0) return 33.3;
  const half = 2000000 / refreshMhz;
  return Math.round(Math.max(16.7, Math.min(33.3, half)) * 10) / 10;
}

/** Next app render scale from measured gameRender roundtrip
 * EMA vs target. 0.9.2 quality floor (GF65: fps good, picture
 * bad): scale never drops below 0.75 unless the roundtrip is
 * severe (>2.5x target -> 0.6 floor, >4x -> 0.5), drops are
 * gentler so one transient cannot crash resolution, and
 * recovery is faster. */
export function heroScaleFloor(emaMs: number, targetMs: number): number {
  if (!Number.isFinite(emaMs) || targetMs <= 0) return 0.75;
  if (emaMs > targetMs * 4) return 0.5;
  if (emaMs > targetMs * 2.5) return 0.6;
  return 0.75;
}
export function nextHeroRenderScale(scale: number, emaMs: number, targetMs: number): number {
  const cur = Math.max(0.5, Math.min(1, scale));
  if (!Number.isFinite(emaMs) || emaMs <= 0 || targetMs <= 0) return cur;
  const floor = heroScaleFloor(emaMs, targetMs);
  if (emaMs > targetMs * 1.15) {
    const factor = Math.max(0.85, Math.min(0.95, Math.sqrt(targetMs / emaMs)));
    return Math.max(floor, Math.round(cur * factor * 100) / 100);
  }
  if (cur < floor) return Math.min(floor, Math.round((cur + 0.05) * 100) / 100);
  if (emaMs < targetMs * 0.7 && cur < 1) return Math.min(1, Math.round((cur + 0.03) * 100) / 100);
  return cur;
}

/** Quality tier controller (0.9.2): ceiling tier 2 (was
 * hardcoded tier 1), dropping only on sustained slow
 * roundtrip (>50 ms for 90 frames) and recovering on
 * sustained headroom (<22 ms for 300 frames). Pure. */
export interface HeroTierState { tier: number; slowFrames: number; fastFrames: number }
export function initialHeroTier(): HeroTierState {
  return { tier: 2, slowFrames: 0, fastFrames: 0 };
}
export function stepHeroTier(state: HeroTierState, emaMs: number): HeroTierState {
  let { tier, slowFrames, fastFrames } = state;
  tier = Math.max(0, Math.min(2, tier));
  if (!Number.isFinite(emaMs) || emaMs <= 0) return { tier, slowFrames, fastFrames };
  if (emaMs > 50) {
    fastFrames = 0;
    slowFrames += 1;
    if (slowFrames >= 90 && tier > 0) { tier -= 1; slowFrames = 0; }
  } else if (emaMs < 22) {
    slowFrames = 0;
    if (tier < 2) {
      fastFrames += 1;
      if (fastFrames >= 300) { tier += 1; fastFrames = 0; }
    } else fastFrames = 0;
  } else { slowFrames = 0; fastFrames = 0; }
  return { tier, slowFrames, fastFrames };
}

/** Next-tick delay: period = max(frameMs, workMs). The old
 * fixed 16 ms sleep after the synchronous render added a
 * frame of latency to every frame. */
export function heroTickDelayMs(workMs: number, frameMs = 16): number {
  if (!Number.isFinite(workMs) || workMs <= 0) return frameMs;
  return Math.max(0, Math.round(frameMs - workMs));
}

/** Substep count for real dt: clamp to 0.1s, chunks <=1/30. */
export function heroSubstepCount(dt: number): number {
  if (!Number.isFinite(dt) || dt <= 0) return 1;
  return Math.max(1, Math.ceil(Math.min(0.1, dt) / (1 / 30)));
}

export function stepHeroSubsteps(state: HeroState, input: HeroInput, dt: number): void {
  const clamped = Math.max(0, Math.min(0.1, dt));
  const n = heroSubstepCount(dt);
  const chunk = clamped / n;
  for (let i = 0; i < n; i++) stepHero(state, input, chunk);
}

export function heroPerfLabel(o: {
  emaMs: number; scale: number; w: number; h: number;
  software?: boolean; present: string; tier?: number;
}): string {
  const fps = o.emaMs > 0 ? Math.round(1000 / Math.max(o.emaMs, 1)) : 0;
  return `Perf: tier ${o.tier ?? 1} · ${fps} fps · ${o.emaMs.toFixed(1)}ms roundtrip · scale ${o.scale.toFixed(2)} (${o.w}x${o.h}) · ${o.software ? "software" : "wgpu"} · ${o.present}`;
}
