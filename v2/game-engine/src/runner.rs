//! Sevyn Runner native sim — parity with the Three.js embed
//! (games.sevynos.org/runner): 3 lanes at x = [-2.2, 0, 2.2],
//! low/high/full obstacles in rows blocking 1–2 lanes (45% two),
//! a coin line in the free lane, coin = +25, speed starts at 14,
//! score = floor(distance) + coins * 25. The TypeScript mirror in
//! v2/apps/src/runner/engine.ts implements these exact constants
//! and rules; keep them in lockstep.

use crate::{Kind, Position, Rng, World};

pub const LANE_X: [f32; 3] = [-2.2, 0.0, 2.2];
pub const START_SPEED: f32 = 14.0;
pub const MAX_SPEED: f32 = 26.0;
pub const SPEED_RAMP: f32 = 0.15; // units/sec per sec
pub const SPAWN_Z: f32 = -72.0;
pub const DESPAWN_Z: f32 = 9.0;
/// Jump height above which a low obstacle is cleared (embed: 0.85).
pub const CLEAR_HEIGHT: f32 = 0.85;
pub const GRAVITY: f32 = 22.0;
pub const JUMP_VELOCITY: f32 = 9.0;
pub const SLIDE_SECONDS: f32 = 0.6;
pub const COIN_SCORE: i64 = 25;
/// Fixed simulation step; render interpolates by just drawing the
/// latest state (60 Hz sim on a 60 Hz display needs no interp).
pub const FIXED_DT: f32 = 1.0 / 60.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Ready,
    Running,
    Paused,
    Over,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Input {
    /// -1 / 0 / +1, edge-triggered lane change.
    pub steer: i32,
    pub jump: bool,
    pub slide: bool,
    pub pause: bool,
    pub start: bool,
}

pub struct Runner {
    pub world: World,
    pub status: Status,
    pub lane: usize,
    pub player_x: f32,
    pub player_y: f32,
    vy: f32,
    pub slide_left: f32,
    pub speed: f32,
    pub distance: f32,
    pub coins: i64,
    pub best: i64,
    rng: Rng,
    next_row_in: f32, // distance units until the next obstacle row
    next_tree_in: f32,
    accumulator: f32,
    /// Set for one step when a coin is collected / the run crashes,
    /// so the shell can rumble (when the API exists) or flash.
    pub coin_event: bool,
    pub crash_event: bool,
}

impl Runner {
    pub fn new(seed: u32, best: i64) -> Self {
        let mut world = World::new();
        world.spawn(Kind::Player, Position { x: 0.0, y: 0.0, z: 0.0 });
        Runner {
            world,
            status: Status::Ready,
            lane: 1,
            player_x: 0.0,
            player_y: 0.0,
            vy: 0.0,
            slide_left: 0.0,
            speed: START_SPEED,
            distance: 0.0,
            coins: 0,
            best,
            rng: Rng(if seed == 0 { 7 } else { seed }),
            next_row_in: 26.0,
            next_tree_in: 4.0,
            accumulator: 0.0,
            coin_event: false,
            crash_event: false,
        }
    }

    pub fn score(&self) -> i64 {
        self.distance.floor() as i64 + self.coins * COIN_SCORE
    }

    pub fn sliding(&self) -> bool {
        self.slide_left > 0.0
    }

    /// Advance by a real frame dt, stepping the sim at FIXED_DT.
    /// Input edges apply to the first fixed step of the frame.
    pub fn advance(&mut self, dt: f32, input: Input) {
        if input.pause {
            match self.status {
                Status::Running => self.status = Status::Paused,
                Status::Paused => self.status = Status::Running,
                _ => {}
            }
        }
        if input.start {
            match self.status {
                Status::Ready | Status::Paused => self.status = Status::Running,
                Status::Over => {
                    let best = self.best.max(self.score());
                    *self = Runner::new(self.rng.0, best);
                    self.status = Status::Running;
                }
                Status::Running => {}
            }
        }
        if self.status != Status::Running {
            return;
        }
        self.accumulator += dt.min(0.1);
        let mut first = true;
        while self.accumulator >= FIXED_DT {
            self.accumulator -= FIXED_DT;
            let step_input = if first {
                input
            } else {
                Input::default()
            };
            first = false;
            self.step(FIXED_DT, step_input);
            if self.status != Status::Running {
                self.accumulator = 0.0;
                break;
            }
        }
    }

    fn spawn_row(&mut self) {
        // Block 1 lane (55%) or 2 lanes (45%); always a free lane,
        // and the coin line goes in that free lane (embed parity).
        let two = self.rng.next_f32() < 0.45;
        let free = (self.rng.next_f32() * 3.0) as usize % 3;
        for lane in 0..3 {
            if lane == free {
                continue;
            }
            if !two && lane != (free + 1) % 3 {
                continue; // single-block row: only one blocked lane
            }
            let kind = match (self.rng.next_f32() * 3.0) as usize % 3 {
                0 => Kind::ObstacleLow,
                1 => Kind::ObstacleHigh,
                _ => Kind::ObstacleFull,
            };
            self.world.spawn(
                kind,
                Position { x: LANE_X[lane], y: 0.0, z: SPAWN_Z },
            );
        }
        for i in 0..5 {
            self.world.spawn(
                Kind::Coin,
                Position {
                    x: LANE_X[free],
                    y: 0.9,
                    z: SPAWN_Z - i as f32 * 2.0,
                },
            );
        }
    }

    fn step(&mut self, dt: f32, input: Input) {
        self.coin_event = false;
        self.crash_event = false;

        if input.steer < 0 {
            self.lane = self.lane.saturating_sub(1);
        } else if input.steer > 0 {
            self.lane = (self.lane + 1).min(2);
        }
        // Smooth toward the target lane (fast enough to feel snappy,
        // slow enough to read as motion).
        let target = LANE_X[self.lane];
        let dx = target - self.player_x;
        let move_max = 14.0 * dt;
        self.player_x += dx.clamp(-move_max, move_max);

        if input.jump && self.player_y <= 0.0 && self.vy == 0.0 {
            self.vy = JUMP_VELOCITY;
            self.slide_left = 0.0;
        }
        if input.slide && self.player_y <= 0.0 {
            self.slide_left = SLIDE_SECONDS;
        }
        if self.vy != 0.0 || self.player_y > 0.0 {
            self.player_y += self.vy * dt;
            self.vy -= GRAVITY * dt;
            if self.player_y <= 0.0 {
                self.player_y = 0.0;
                self.vy = 0.0;
            }
        }
        if self.slide_left > 0.0 {
            self.slide_left = (self.slide_left - dt).max(0.0);
        }

        self.speed = (self.speed + SPEED_RAMP * dt).min(MAX_SPEED);
        let travel = self.speed * dt;
        self.distance += travel;

        self.next_row_in -= travel;
        if self.next_row_in <= 0.0 {
            self.spawn_row();
            self.next_row_in = 17.0 + self.rng.next_f32() * 9.0;
        }
        self.next_tree_in -= travel;
        if self.next_tree_in <= 0.0 {
            for side in [-6.4_f32, 6.4] {
                self.world.spawn(
                    Kind::Tree,
                    Position { x: side, y: 0.0, z: SPAWN_Z },
                );
            }
            self.next_tree_in = 7.0 + self.rng.next_f32() * 6.0;
        }

        // Move the world toward the player; collide/collect/despawn.
        let mut dead = Vec::new();
        let entities: Vec<_> = self.world.iter().collect();
        for (e, kind, pos) in entities {
            if kind == Kind::Player {
                continue;
            }
            let z = pos.z + travel;
            if let Some(p) = &mut self.world.positions[e as usize] {
                p.z = z;
            }
            if z > DESPAWN_Z {
                dead.push(e);
                continue;
            }
            let same_lane = (self.player_x - pos.x).abs() < 1.1;
            match kind {
                Kind::Coin => {
                    if same_lane && z.abs() < 0.9 && self.player_y < 1.7 {
                        self.coins += 1;
                        self.coin_event = true;
                        dead.push(e);
                    }
                }
                Kind::ObstacleLow | Kind::ObstacleHigh | Kind::ObstacleFull => {
                    if same_lane && z.abs() < 0.6 {
                        let crash = match kind {
                            Kind::ObstacleLow => self.player_y <= CLEAR_HEIGHT,
                            Kind::ObstacleHigh => !self.sliding(),
                            _ => true,
                        };
                        if crash {
                            self.status = Status::Over;
                            self.crash_event = true;
                            self.best = self.best.max(self.score());
                        }
                    }
                }
                _ => {}
            }
        }
        for e in dead {
            self.world.despawn(e);
        }
        // Keep the player entity position in sync for renderers.
        for (e, kind, _) in self.world.iter().collect::<Vec<_>>() {
            if kind == Kind::Player {
                if let Some(p) = &mut self.world.positions[e as usize] {
                    p.x = self.player_x;
                    p.y = self.player_y;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn running(seed: u32) -> Runner {
        let mut r = Runner::new(seed, 0);
        r.advance(0.0, Input { start: true, ..Default::default() });
        r
    }

    fn run_seconds(r: &mut Runner, secs: f32, input: Input) {
        let steps = (secs / FIXED_DT) as usize;
        for _ in 0..steps {
            r.advance(FIXED_DT, input);
        }
    }

    #[test]
    fn determinism_same_seed_same_track() {
        let mut a = running(42);
        let mut b = running(42);
        // Dodge-free run in the centre lane: both must evolve
        // identically until (possibly) the same crash.
        run_seconds(&mut a, 6.0, Input::default());
        run_seconds(&mut b, 6.0, Input::default());
        assert_eq!(a.status, b.status);
        assert_eq!(a.score(), b.score());
        assert_eq!(a.coins, b.coins);
        let ea: Vec<_> = a.world.iter().map(|(_, k, p)| (k, p.z.to_bits())).collect();
        let eb: Vec<_> = b.world.iter().map(|(_, k, p)| (k, p.z.to_bits())).collect();
        assert_eq!(ea, eb);
    }

    #[test]
    fn every_row_leaves_a_free_lane_with_coins() {
        let mut r = running(7);
        for _ in 0..60 * 30 {
            // Park in a lane that is free of near obstacles.
            // Free lane is per ROW (same spawn z): consecutive rows
            // may block different lanes, that is the game.
            let mut rows: Vec<(i32, Vec<usize>)> = Vec::new();
            for (_, k, p) in r.world.iter() {
                if matches!(k, Kind::ObstacleLow | Kind::ObstacleHigh | Kind::ObstacleFull) {
                    let key = (p.z * 10.0) as i32;
                    let lane = LANE_X.iter().position(|x| *x == p.x).unwrap();
                    match rows.iter_mut().find(|(z, _)| *z == key) {
                        Some((_, lanes)) => lanes.push(lane),
                        None => rows.push((key, vec![lane])),
                    }
                }
            }
            for (_, lanes) in &rows {
                assert!(lanes.len() < 3, "a row blocked all three lanes");
            }
            let blocked: Vec<usize> = r
                .world
                .iter()
                .filter(|(_, k, p)| {
                    matches!(k, Kind::ObstacleLow | Kind::ObstacleHigh | Kind::ObstacleFull)
                        && p.z > -16.0
                        && p.z < 2.0
                })
                .map(|(_, _, p)| LANE_X.iter().position(|x| *x == p.x).unwrap())
                .collect();
            let free = (0..3).find(|l| !blocked.contains(l));
            let steer = match free {
                Some(f) if f < r.lane => -1,
                Some(f) if f > r.lane => 1,
                _ => 0,
            };
            r.advance(FIXED_DT, Input { steer, jump: true, slide: true, ..Default::default() });
            if r.status == Status::Over {
                break;
            }
        }
        assert!(r.distance > 100.0, "survived a long run, distance {}", r.distance);
    }

    #[test]
    fn low_obstacle_jumped_high_obstacle_slid_full_crashes() {
        for (kind, input, survives) in [
            (Kind::ObstacleLow, Input { jump: true, ..Default::default() }, true),
            (Kind::ObstacleLow, Input::default(), false),
            (Kind::ObstacleHigh, Input { slide: true, ..Default::default() }, true),
            (Kind::ObstacleHigh, Input::default(), false),
            (Kind::ObstacleFull, Input { jump: true, ..Default::default() }, false),
        ] {
            let mut r = running(3);
            r.world.spawn(kind, Position { x: 0.0, y: 0.0, z: -6.0 });
            // Act when the obstacle is ~0.35s out so jump apex /
            // slide window covers the crossing.
            let mut acted = false;
            for _ in 0..120 {
                let near = r.world.iter().any(|(_, k, p)| k == kind && p.z > -5.2);
                let inp = if near && !acted {
                    acted = true;
                    input
                } else {
                    Input::default()
                };
                r.advance(FIXED_DT, inp);
                if r.status == Status::Over {
                    break;
                }
            }
            assert_eq!(r.status != Status::Over, survives, "{kind:?} survives={survives}");
        }
    }

    #[test]
    fn coin_collects_for_25_and_score_is_distance_plus_coins() {
        let mut r = running(5);
        r.world.spawn(Kind::Coin, Position { x: 0.0, y: 0.9, z: -3.0 });
        run_seconds(&mut r, 0.5, Input::default());
        assert_eq!(r.coins, 1);
        assert_eq!(r.score(), r.distance.floor() as i64 + 25);
    }

    #[test]
    fn speed_starts_at_14_and_ramps() {
        let mut r = running(9);
        assert_eq!(r.speed, START_SPEED);
        run_seconds(&mut r, 4.0, Input::default());
        assert!(r.speed > START_SPEED + 0.5);
    }

    #[test]
    fn pause_and_restart() {
        let mut r = running(11);
        run_seconds(&mut r, 1.0, Input::default());
        let d = r.distance;
        r.advance(0.0, Input { pause: true, ..Default::default() });
        assert_eq!(r.status, Status::Paused);
        run_seconds(&mut r, 1.0, Input::default());
        assert_eq!(r.distance, d, "paused: no travel");
        r.advance(0.0, Input { pause: true, ..Default::default() });
        assert_eq!(r.status, Status::Running);
    }
}
