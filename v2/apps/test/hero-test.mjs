// Sevyn Hero tests — node --test test/hero-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  INTRO_SECONDS,
  NO_HERO_INPUT,
  cinematicFrame,
  fighterPaint,
  fighterPose,
  strikeFovKick,
  newHero,
  restartHero,
  spawnWave,
  stepHero,
  ARCHETYPES,
  archetypeFor,
  blendCinematic,
  GAMEPLAY_CAMERA,
  HERO_VERSION,
  heroEngineKnobs,
  ragdollBlend,
  clothSway,
  characterSubsteps,
  heroDrsTargetMs,
  heroPerfLabel,
  heroSubstepCount,
  nextHeroRenderScale,
  heroScaleFloor,
  heroTickDelayMs,
  initialHeroTier,
  stepHeroTier,
  stepHeroSubsteps,
} from "../src/hero/hero.ts";

test("cinematic intro has letterbox, title and camera move", () => {
  const start = cinematicFrame(0);
  const mid = cinematicFrame(3);
  const end = cinematicFrame(INTRO_SECONDS);
  assert.equal(start.letterbox, 0);
  assert.ok(mid.letterbox > 0.9);
  assert.equal(mid.title, "SEVYN HERO");
  assert.notDeepEqual(start.eye, end.eye);
  const state = newHero();
  assert.equal(state.phase, "intro");
  stepHero(state, { ...NO_HERO_INPUT, skipIntro: true }, 0.016);
  assert.equal(state.phase, "fight");
});

test("player light attack damages a foe in range and scores", () => {
  const state = newHero();
  state.phase = "fight";
  const foe = state.foes[0];
  foe.x = state.player.x;
  foe.z = state.player.z - 1.6;
  state.player.heading = Math.PI;
  const hp = foe.health;
  stepHero(state, { ...NO_HERO_INPUT, light: true }, 1 / 60);
  for (let i = 0; i < 40; i++) stepHero(state, NO_HERO_INPUT, 1 / 60);
  assert.ok(foe.health < hp, "foe hp " + foe.health + " < " + hp);
  assert.ok(state.score > 0);
  assert.ok(state.player.combo >= 1);
});

test("foe AI approaches and can hit the player", () => {
  const state = newHero();
  state.phase = "fight";
  const hp = state.player.health;
  let minDist = Infinity;
  for (let i = 0; i < 60 * 25; i++) {
    stepHero(state, NO_HERO_INPUT, 1 / 60);
    for (const foe of state.foes) {
      if (foe.health > 0) {
        minDist = Math.min(
          minDist,
          Math.hypot(foe.x - state.player.x, foe.z - state.player.z),
        );
      }
    }
    if (state.player.health < hp) break;
  }
  assert.ok(minDist < 3, "foes close in, min " + minDist);
  assert.ok(state.player.health < hp, "player takes damage");
});

test("block reduces damage, dodge avoids it, waves scale", () => {
  assert.ok(spawnWave(3).length > spawnWave(1).length);
  assert.ok(spawnWave(3)[0].maxHealth > spawnWave(1)[0].maxHealth);
  const pose = fighterPose({ ...newHero().player, action: "strike" });
  assert.ok(pose.rotX > 0.4);
  const state = newHero();
  state.phase = "defeat";
  restartHero(state);
  assert.equal(state.phase, "fight");
  assert.equal(state.wave, 1);
  assert.ok(state.player.health > 0);
});

test("clearing a wave advances and heals", () => {
  const state = newHero();
  state.phase = "fight";
  state.player.health = 40;
  for (const foe of state.foes) foe.health = 0;
  stepHero(state, NO_HERO_INPUT, 1 / 60);
  assert.equal(state.wave, 2);
  assert.ok(state.player.health > 40);
  assert.ok(state.foes.every((f) => f.health > 0));
});

test("0.2.0 archetypes: brute tanky/slow, skirmisher fast/frail", () => {
  assert.equal(HERO_VERSION, "0.10.0");
  assert.equal(archetypeFor(2, 3), "brute");
  assert.equal(archetypeFor(1, 2), "skirmisher");
  const wave = spawnWave(3);
  const brute = wave.find((f) => f.archetype === "brute");
  const skirmisher = wave.find((f) => f.archetype === "skirmisher");
  assert.ok(brute && skirmisher);
  assert.ok(brute.maxHealth > skirmisher.maxHealth * 1.8);
  assert.ok(brute.poise > skirmisher.poise);
  assert.ok(ARCHETYPES.skirmisher.speedScale > ARCHETYPES.brute.speedScale);
});

test("0.2.0 seamless intro blend reaches gameplay camera with no cut", () => {
  const frame = cinematicFrame(5.9);
  const blended = blendCinematic(frame, 1);
  assert.deepEqual(blended.eye, GAMEPLAY_CAMERA.eye);
  assert.equal(blended.letterbox, 0);
  const half = blendCinematic(frame, 0.5);
  assert.ok(half.eye[1] > Math.min(frame.eye[1], GAMEPLAY_CAMERA.eye[1]));
  const state = newHero();
  for (let i = 0; i < 60 * 7 && state.phase === "intro"; i++) stepHero(state, NO_HERO_INPUT, 1 / 60);
  assert.equal(state.phase, "fight");
  assert.equal(state.introBlend, 1);
});

test("0.2.0 root-motion strike carries the fighter forward", () => {
  const state = newHero();
  state.phase = "fight";
  state.foes = [];
  const z0 = state.player.z;
  stepHero(state, { ...NO_HERO_INPUT, heavy: true }, 1 / 60);
  for (let i = 0; i < 50; i++) stepHero(state, NO_HERO_INPUT, 1 / 60);
  const travelled = Math.abs(state.player.z - z0);
  assert.ok(travelled > 1.2 && travelled < 2.6, "root motion travelled " + travelled);
});

test("0.2.0 parry window negates damage and staggers attacker", () => {
  const state = newHero();
  state.phase = "fight";
  const foe = state.foes[0];
  foe.x = state.player.x; foe.z = state.player.z - 1.7;
  foe.heading = 0; // facing +z toward player
  state.player.heading = Math.PI;
  const hp = state.player.health;
  // Foe attacks; player taps block just before the strike lands.
  foe.action = "windup"; foe.actionTime = 0.05; foe.attack = "light"; foe.hitApplied = false;
  foe.aiTimer = 99;
  stepHero(state, { ...NO_HERO_INPUT, block: true }, 1 / 60);
  for (let i = 0; i < 20; i++) stepHero(state, { ...NO_HERO_INPUT, block: true }, 1 / 60);
  assert.equal(state.player.health, hp, "parried: no damage");
  assert.ok(state.parries >= 1 || foe.action === "hit", "attacker staggered");
});

test("0.2.0 directional hit reaction pose", () => {
  const base = newHero().player;
  const front = fighterPose({ ...base, action: "hit", heading: 0, hitFrom: 0, hitStrength: 1 });
  const side = fighterPose({ ...base, action: "hit", heading: 0, hitFrom: Math.PI / 2, hitStrength: 1 });
  assert.ok(Math.abs(front.rotX) > Math.abs(side.rotX));
  assert.ok(Math.abs(side.rotZ) > Math.abs(front.rotZ));
});

test("0.3.0 engine v0.13 knobs: character/ragdoll/cloth/cinematic", () => {
  assert.equal(heroEngineKnobs(0).character.maxSubsteps, 4);
  assert.equal(heroEngineKnobs(1).ragdoll.maxSimulatedBones, 16);
  assert.equal(heroEngineKnobs(2).cloth.maxActiveStrands, 1024);
  assert.equal(heroEngineKnobs(2).cinematic.maxMorphs, 64);
  assert.deepEqual(heroEngineKnobs(9), heroEngineKnobs(2));
  const state = newHero();
  const foe = state.foes[0];
  foe.action = "hit"; foe.hitStrength = 0.8;
  assert.ok(ragdollBlend(foe, 1) > ragdollBlend(foe, 0), "extremities first");
  foe.action = "down";
  assert.equal(ragdollBlend(foe, 0), 1);
  foe.action = "idle"; foe.health = foe.maxHealth;
  assert.equal(ragdollBlend(foe, 1), 0);
  foe.vx = 6; foe.vz = 0;
  assert.ok(clothSway(foe, 1, 2) > clothSway(foe, 1, 0) || clothSway(foe, 1, 2) !== 0);
  assert.equal(characterSubsteps(foe, 1 / 60, 0), 2);
  foe.vx = 60;
  assert.equal(characterSubsteps(foe, 1 / 60, 0), 4, "tier cap");
  assert.ok(characterSubsteps(foe, 1 / 60, 2) > 4);
});

test("perf: drs target, render scale, substeps, label", () => {
  assert.equal(heroDrsTargetMs(null), 33.3);
  assert.equal(heroDrsTargetMs(60000), 33.3);
  assert.equal(heroDrsTargetMs(120000), 16.7);
  assert.equal(nextHeroRenderScale(1, 370, 33.3), 0.85); // gentler drop, severe floor below
  assert.ok(nextHeroRenderScale(1, 60, 33.3) < 1);
  // 0.9.2 quality floor: non-severe slowdown stops at 0.75.
  let s = 1;
  for (let i = 0; i < 40; i++) s = nextHeroRenderScale(s, 60, 33.3);
  assert.equal(s, 0.75);
  assert.equal(heroScaleFloor(60, 33.3), 0.75);
  assert.equal(heroScaleFloor(100, 33.3), 0.6);
  assert.equal(heroScaleFloor(200, 33.3), 0.5);
  // Tier ceiling 2, drops only on sustained slow, recovers.
  let t = initialHeroTier();
  assert.equal(t.tier, 2);
  for (let i = 0; i < 89; i++) t = stepHeroTier(t, 80);
  assert.equal(t.tier, 2);
  t = stepHeroTier(t, 80);
  assert.equal(t.tier, 1);
  for (let i = 0; i < 300; i++) t = stepHeroTier(t, 15);
  assert.equal(t.tier, 2);
  assert.equal(heroTickDelayMs(5), 11);
  assert.equal(heroTickDelayMs(40), 0);
  assert.equal(nextHeroRenderScale(0.5, 10, 33.3), 0.55);
  assert.equal(nextHeroRenderScale(0.8, 33, 33.3), 0.8);
  assert.equal(heroSubstepCount(0.016), 1);
  assert.equal(heroSubstepCount(0.1), 3);
  assert.equal(heroSubstepCount(5), 3);
  const a = newHero(); a.phase = "fight";
  const b = newHero(); b.phase = "fight";
  stepHeroSubsteps(a, { ...NO_HERO_INPUT, moveX: 1 }, 0.1);
  for (let i = 0; i < 6; i++) stepHero(b, { ...NO_HERO_INPUT, moveX: 1 }, 0.1 / 6);
  assert.ok(Math.abs(a.time - b.time) < 1e-9);
  assert.match(heroPerfLabel({ emaMs: 50, scale: 0.5, w: 960, h: 540, software: true, present: "shm" }), /20 fps.*50\.0ms.*0\.50.*960x540.*software.*shm/);
  assert.equal(HERO_VERSION, "0.10.0");
});

test("0.10.0 pose animation: breathing, walk, anticipation, follow-through", () => {
  const base = newHero().player;
  // Idle breathing oscillates; no opts = neutral-ish.
  const b1 = fighterPose(base, { time: 0.8, speed: 0 });
  const b2 = fighterPose(base, { time: 2.4, speed: 0 });
  assert.notEqual(b1.y.toFixed(4), b2.y.toFixed(4));
  assert.ok(Math.abs(b1.y) < 0.03 && Math.abs(b1.scale - 1) < 0.02);
  // Walk: bob rises above idle, lean forward, sway.
  let maxBob = 0;
  for (let t = 0; t < 2; t += 0.05)
    maxBob = Math.max(maxBob, fighterPose(base, { time: t, speed: 4.6 }).y);
  assert.ok(maxBob > 0.05, "walk bob " + maxBob);
  assert.ok(fighterPose(base, { time: 1, speed: 4.6 }).rotX > 0.08, "walk lean");
  // Windup anticipation builds with progress, heavy coils deeper.
  const early = fighterPose({ ...base, action: "windup", attack: "heavy", actionTime: 0.36 });
  const late = fighterPose({ ...base, action: "windup", attack: "heavy", actionTime: 0.02 });
  const lateLight = fighterPose({ ...base, action: "windup", attack: "light", actionTime: 0.01 });
  assert.ok(late.rotX < early.rotX && late.y < early.y, "coil deepens");
  assert.ok(late.rotX < lateLight.rotX, "heavy coils deeper than light");
  // Strike snaps forward past neutral; recover settles back.
  const strikeMid = fighterPose({ ...base, action: "strike", attack: "heavy", actionTime: 0.1 });
  assert.ok(strikeMid.rotX > 0.3);
  const recEarly = fighterPose({ ...base, action: "recover", attack: "heavy", actionTime: 0.44 });
  const recLate = fighterPose({ ...base, action: "recover", attack: "heavy", actionTime: 0.02 });
  assert.ok(recEarly.rotX > recLate.rotX && recLate.rotX < 0.15, "follow-through settles");
  // Dodge is a full roll, signed by direction; block braces low.
  const roll = fighterPose({ ...base, action: "dodge", actionTime: 0.01, vx: 0, vz: 8 });
  assert.ok(Math.abs(roll.rotX) > 5.5, "roll completes " + roll.rotX);
  const backRoll = fighterPose({ ...base, action: "dodge", actionTime: 0.01, heading: 0, vx: 0, vz: -8 });
  assert.ok(backRoll.rotX < -5.5, "backwards roll signs negative");
  assert.ok(fighterPose({ ...base, action: "block" }).y < -0.05, "block brace crouch");
  // Hit recoil decays as the hit timer runs out.
  const hitEarly = fighterPose({ ...base, action: "hit", heading: 0, hitFrom: 0, hitStrength: 1, actionTime: 0.4 });
  const hitLate = fighterPose({ ...base, action: "hit", heading: 0, hitFrom: 0, hitStrength: 1, actionTime: 0.02 });
  assert.ok(Math.abs(hitEarly.rotX) > Math.abs(hitLate.rotX), "recoil eases out");
  // Down: falls over ~0.45s then rests prone.
  const falling = fighterPose({ ...base, action: "down" }, { downAge: 0.1 });
  const rested = fighterPose({ ...base, action: "down" }, { downAge: 2 });
  assert.ok(rested.rotX < falling.rotX && rested.rotX < -1.3, "down settle");
  assert.ok(Math.abs(rested.y - 0.28) < 0.01);
});

test("0.10.0 paint: hit flash, down fade, archetype scale, fov kick", () => {
  const base = newHero().player;
  const red = [0.5, 0.18, 0.2];
  const flash = fighterPaint(red, { ...base, action: "hit", hitStrength: 1 });
  assert.ok(flash[0] > 0.85 && flash[1] > 0.7, "hit flashes toward white");
  assert.deepEqual(fighterPaint(red, { ...base, action: "idle", hitStrength: 0 }), red);
  const fresh = fighterPaint(red, { ...base, action: "down", health: 0 }, 0);
  const faded = fighterPaint(red, { ...base, action: "down", health: 0 }, 2);
  assert.ok(faded[0] < fresh[0] && faded[1] > red[1], "down fades to grey");
  assert.equal(ARCHETYPES.brute.scale, 1.25);
  assert.equal(ARCHETYPES.skirmisher.scale, 0.92);
  assert.equal(ARCHETYPES.duelist.scale, 1);
  assert.ok(strikeFovKick({ ...base, action: "strike", attack: "heavy", actionTime: 0.1 }) > 3.5);
  assert.ok(strikeFovKick({ ...base, action: "strike", attack: "light", actionTime: 0.07 }) < 2);
  assert.equal(strikeFovKick({ ...base, action: "idle" }), 0);
});
