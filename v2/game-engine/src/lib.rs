//! SevynOS native game engine core (first slice, 2026-12-25).
//!
//! Hand-rolled ECS + fixed-timestep simulation + a projection
//! draw-list, zero dependencies. Bevy was the candidate foundation
//! (brief: ~/workspace/proactivity/sevyn-game-engine) but it is
//! pre-1.0, breaks its API roughly every release, and pulls a large
//! wgpu/naga dependency tree into CI and the image — while there is
//! not yet a Fabric native-surface path to present a wgpu swapchain
//! into. So this slice builds the real core (ECS world, sim,
//! camera projection to a painter-ordered draw-list) and the wgpu
//! backend lands behind the same draw-list when the surface
//! plumbing exists. Nothing here is a shim: every system below runs
//! the actual Runner game, and the TypeScript mirror in
//! v2/apps/src/runner/engine.ts implements the identical sim so the
//! RN Native screen plays the same game today.

pub mod instance;
pub mod render;
pub mod runner;
#[cfg(feature = "wgpu")]
pub mod wgpu_backend;

/// Entity handle: index into the component stores.
pub type Entity = u32;

/// Minimal ECS world: entities are ids, components live in dense
/// stores keyed by entity index. Systems are plain functions over
/// the world (see runner.rs) — no scheduler magic, deterministic
/// order, fixed timestep.
pub struct World {
    next: Entity,
    alive: Vec<bool>,
    pub positions: Vec<Option<Position>>,
    pub kinds: Vec<Option<Kind>>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Position {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Player,
    /// Jump it: crashes only when player height <= CLEAR_HEIGHT.
    ObstacleLow,
    /// Slide under it: crashes unless sliding.
    ObstacleHigh,
    /// Dodge it: always crashes on contact.
    ObstacleFull,
    Coin,
    Tree,
}

impl World {
    pub fn new() -> Self {
        World {
            next: 0,
            alive: Vec::new(),
            positions: Vec::new(),
            kinds: Vec::new(),
        }
    }

    pub fn spawn(&mut self, kind: Kind, pos: Position) -> Entity {
        // Reuse a dead slot so long runs don't grow the stores.
        if let Some(i) = self.alive.iter().position(|a| !a) {
            self.alive[i] = true;
            self.positions[i] = Some(pos);
            self.kinds[i] = Some(kind);
            return i as Entity;
        }
        let id = self.next;
        self.next += 1;
        self.alive.push(true);
        self.positions.push(Some(pos));
        self.kinds.push(Some(kind));
        id
    }

    pub fn despawn(&mut self, e: Entity) {
        let i = e as usize;
        if i < self.alive.len() {
            self.alive[i] = false;
            self.positions[i] = None;
            self.kinds[i] = None;
        }
    }

    pub fn is_alive(&self, e: Entity) -> bool {
        self.alive.get(e as usize).copied().unwrap_or(false)
    }

    /// Iterate live (entity, kind, position) in id order —
    /// deterministic, which the sim tests rely on.
    pub fn iter(&self) -> impl Iterator<Item = (Entity, Kind, Position)> + '_ {
        self.alive.iter().enumerate().filter_map(move |(i, alive)| {
            if !alive {
                return None;
            }
            match (self.kinds[i], self.positions[i]) {
                (Some(k), Some(p)) => Some((i as Entity, k, p)),
                _ => None,
            }
        })
    }

    pub fn count_kind(&self, kind: Kind) -> usize {
        self.iter().filter(|(_, k, _)| *k == kind).count()
    }
}

impl Default for World {
    fn default() -> Self {
        Self::new()
    }
}

/// Deterministic LCG (same constants as the TS mirror) so a seed
/// replays the identical track in Rust, TypeScript and tests.
pub struct Rng(pub u32);

impl Rng {
    pub fn next_f32(&mut self) -> f32 {
        self.0 = (self.0.wrapping_mul(1103515245).wrapping_add(12345)) & 0x7fff_ffff;
        self.0 as f32 / 0x7fff_ffff as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawn_despawn_reuses_slots() {
        let mut w = World::new();
        let a = w.spawn(Kind::Coin, Position { x: 0.0, y: 0.0, z: -5.0 });
        let b = w.spawn(Kind::Tree, Position { x: 4.0, y: 0.0, z: -9.0 });
        assert_eq!(w.iter().count(), 2);
        w.despawn(a);
        assert!(!w.is_alive(a));
        let c = w.spawn(Kind::ObstacleLow, Position { x: 0.0, y: 0.0, z: -20.0 });
        assert_eq!(c, a, "dead slot reused");
        assert!(w.is_alive(b));
        assert_eq!(w.count_kind(Kind::ObstacleLow), 1);
    }

    #[test]
    fn rng_is_deterministic() {
        let mut a = Rng(7);
        let mut b = Rng(7);
        for _ in 0..100 {
            assert_eq!(a.next_f32(), b.next_f32());
        }
    }
}
