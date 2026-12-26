//! Camera projection to a painter-ordered draw-list.
//!
//! This is the render contract every backend consumes: today the
//! RN Native screen draws these quads as native Views; the wgpu
//! backend (next slice, once a Fabric native surface exists to
//! present into) turns the same list into instanced geometry.
//! Camera matches the embed: FOV 62, behind/above the player.

use crate::runner::Runner;
use crate::Kind;

pub const FOV_DEGREES: f32 = 62.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Quad {
    /// Screen-space rect (pixels, origin top-left).
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub color: &'static str,
    /// Corner radius in pixels (coins/player read as round).
    pub radius: f32,
    /// Depth used for painter ordering (smaller = farther).
    pub z: f32,
}

pub struct Camera {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

impl Camera {
    pub fn follow(player_x: f32) -> Self {
        Camera { x: player_x * 0.45, y: 5.4, z: 8.6 }
    }

    /// Project a world point to screen; None when behind camera.
    pub fn project(&self, p: (f32, f32, f32), width: f32, height: f32) -> Option<(f32, f32, f32)> {
        let dz = self.z - p.2;
        if dz <= 0.5 {
            return None;
        }
        let focal = (height / 2.0) / (FOV_DEGREES.to_radians() / 2.0).tan();
        let sx = width / 2.0 + (p.0 - self.x) * focal / dz;
        let sy = height * 0.58 - (p.1 - self.y) * focal / dz;
        Some((sx, sy, focal / dz))
    }
}

fn push_box(
    out: &mut Vec<Quad>,
    cam: &Camera,
    center_x: f32,
    base_y: f32,
    z: f32,
    w: f32,
    h: f32,
    color: &'static str,
    radius: f32,
    width: f32,
    height: f32,
) {
    if let Some((sx, sy, scale)) = cam.project((center_x, base_y, z), width, height) {
        let qw = w * scale;
        let qh = h * scale;
        out.push(Quad {
            x: sx - qw / 2.0,
            y: sy - qh,
            w: qw,
            h: qh,
            color,
            radius: radius * scale,
            z,
        });
    }
}

/// Build the full frame: sky handled by the surface background,
/// then ground bands, lane dashes, trees, obstacles, coins and
/// the player — sorted far to near.
pub fn draw_list(runner: &Runner, width: f32, height: f32) -> Vec<Quad> {
    let cam = Camera::follow(runner.player_x);
    let mut out: Vec<Quad> = Vec::new();

    // Ground: alternating bands scrolling with distance, green
    // sides, dark track (embed look).
    let band = 4.0;
    let offset = runner.distance % (band * 2.0);
    for i in 0..18 {
        let z = 6.0 - i as f32 * band + offset;
        let shade = if i % 2 == 0 { "#2f9e44" } else { "#2b9340" };
        push_box(&mut out, &cam, 0.0, 0.0, z, 30.0, 0.02, shade, 0.0, width, height);
        // Track slab drawn as a flat band via a thin tall quad
        // anchored at its far edge (painter order does the rest).
        if let (Some((lx, ly, ls)), Some((rx, _, _))) = (
            cam.project((-3.9, 0.0, z), width, height),
            cam.project((3.9, 0.0, z), width, height),
        ) {
            let _ = ls;
            out.push(Quad {
                x: lx,
                y: ly,
                w: rx - lx,
                h: height * 0.09,
                color: if i % 2 == 0 { "#3a3f4a" } else { "#343945" },
                radius: 0.0,
                z: z + 0.01,
            });
        }
        // Lane dashes.
        for dash_x in [-1.1_f32, 1.1] {
            push_box(&mut out, &cam, dash_x, 0.02, z - 1.0, 0.14, 0.05, "#f8fafc", 0.0, width, height);
        }
    }

    for (_, kind, pos) in runner.world.iter() {
        match kind {
            Kind::Tree => {
                push_box(&mut out, &cam, pos.x, 0.0, pos.z, 0.35, 1.1, "#7c4a21", 0.0, width, height);
                push_box(&mut out, &cam, pos.x, 0.9, pos.z, 1.7, 2.6, "#1e7a34", 0.8, width, height);
            }
            Kind::ObstacleLow => {
                push_box(&mut out, &cam, pos.x, 0.0, pos.z, 1.9, 0.8, "#f97316", 0.08, width, height);
            }
            Kind::ObstacleHigh => {
                push_box(&mut out, &cam, pos.x, 1.05, pos.z, 1.9, 0.55, "#ef4444", 0.08, width, height);
                push_box(&mut out, &cam, pos.x - 0.85, 0.0, pos.z, 0.16, 1.6, "#991b1b", 0.0, width, height);
                push_box(&mut out, &cam, pos.x + 0.85, 0.0, pos.z, 0.16, 1.6, "#991b1b", 0.0, width, height);
            }
            Kind::ObstacleFull => {
                push_box(&mut out, &cam, pos.x, 0.0, pos.z, 1.9, 2.1, "#7c3aed", 0.08, width, height);
            }
            Kind::Coin => {
                push_box(&mut out, &cam, pos.x, pos.y - 0.32, pos.z, 0.64, 0.64, "#fbbf24", 0.32, width, height);
            }
            Kind::Player => {}
        }
    }

    // Player: capsule body + head + cap (embed silhouette); slide
    // squashes the capsule.
    let slide = runner.sliding();
    let body_h = if slide { 0.65 } else { 1.15 };
    push_box(
        &mut out, &cam, runner.player_x, runner.player_y, 0.0,
        0.72, body_h, "#2563eb", 0.36, width, height,
    );
    if !slide {
        push_box(
            &mut out, &cam, runner.player_x, runner.player_y + 1.12, 0.0,
            0.52, 0.52, "#f2c79b", 0.26, width, height,
        );
        push_box(
            &mut out, &cam, runner.player_x, runner.player_y + 1.48, 0.0,
            0.6, 0.2, "#f97316", 0.1, width, height,
        );
    }

    out.sort_by(|a, b| a.z.partial_cmp(&b.z).unwrap_or(std::cmp::Ordering::Equal));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::{Input, Runner, FIXED_DT};

    #[test]
    fn projection_centres_and_scales_with_depth() {
        let cam = Camera::follow(0.0);
        let (sx, _, near) = cam.project((0.0, 0.0, 0.0), 800.0, 600.0).unwrap();
        assert!((sx - 400.0).abs() < 0.01);
        let (_, _, far) = cam.project((0.0, 0.0, -40.0), 800.0, 600.0).unwrap();
        assert!(near > far * 3.0, "near scale {near} vs far {far}");
        assert!(cam.project((0.0, 0.0, 20.0), 800.0, 600.0).is_none());
    }

    #[test]
    fn draw_list_is_painter_sorted_and_has_player() {
        let mut r = Runner::new(7, 0);
        r.advance(0.0, Input { start: true, ..Default::default() });
        for _ in 0..120 {
            r.advance(FIXED_DT, Input::default());
        }
        let quads = draw_list(&r, 960.0, 640.0);
        assert!(quads.len() > 40, "track + entities drawn: {}", quads.len());
        for w in quads.windows(2) {
            assert!(w[0].z <= w[1].z, "far to near");
        }
        assert!(quads.iter().any(|q| q.color == "#2563eb"), "player body present");
    }
}
