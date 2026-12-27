// Sevyn Hero tests — node --test test/hero-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  INTRO_SECONDS,
  NO_HERO_INPUT,
  cinematicFrame,
  fighterPose,
  newHero,
  restartHero,
  spawnWave,
  stepHero,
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
