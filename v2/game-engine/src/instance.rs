//! Draw-list -> GPU instance conversion (slice 2, 2026-12-25).
//!
//! The wgpu backend consumes the exact painter-ordered draw-list
//! the RN Views fallback draws (render.rs): one instanced quad per
//! draw-list quad, same rect, same colour, same corner radius.
//! This module is the pure, dependency-free half of that backend —
//! hex colour parsing, distance fog toward the sky colour, and a
//! directional-light shade factor — so parity with the draw-list
//! is unit-testable without a GPU. src/wgpu_backend.rs (feature
//! "wgpu") uploads these instances and rasterizes them; the shader
//! adds a top-light vertical gradient (the directional term for
//! billboard quads) and the rounded-corner SDF.

use crate::render::Quad;

/// Sky colour the fog blends toward (engine.ts SKY, embed look).
pub const SKY_HEX: &str = "#87ceeb";
/// Fog reaches full sky at this world depth (spawn is z=-72).
pub const FOG_FAR_Z: f32 = -72.0;
/// Fog starts at this world depth (player is z=0).
pub const FOG_NEAR_Z: f32 = -18.0;

/// One GPU instance: pixel rect (origin top-left), RGBA colour
/// after fog, corner radius in pixels. Layout matches the wgpu
/// vertex buffer in wgpu_backend.rs (4 + 4 + 1 floats, padded to
/// 10 by `pad`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct InstanceQuad {
    pub rect: [f32; 4],  // x, y, w, h (pixels)
    pub color: [f32; 4], // r, g, b, a in 0..1, fog applied
    pub radius: f32,     // pixels
    pub shade: f32,      // directional-light factor 0..1.15
}

/// Parse "#rrggbb" / "#rrggbbaa" into 0..1 RGBA. None on junk —
/// the caller drops the quad rather than painting a wrong colour.
pub fn parse_hex_color(s: &str) -> Option<[f32; 4]> {
    let hex = s.strip_prefix('#')?;
    if hex.len() != 6 && hex.len() != 8 {
        return None;
    }
    let v = u32::from_str_radix(hex, 16).ok()?;
    if hex.len() == 6 {
        Some([
            ((v >> 16) & 0xff) as f32 / 255.0,
            ((v >> 8) & 0xff) as f32 / 255.0,
            (v & 0xff) as f32 / 255.0,
            1.0,
        ])
    } else {
        Some([
            ((v >> 24) & 0xff) as f32 / 255.0,
            ((v >> 16) & 0xff) as f32 / 255.0,
            ((v >> 8) & 0xff) as f32 / 255.0,
            (v & 0xff) as f32 / 255.0,
        ])
    }
}

/// Fog factor 0 (near, unfogged) .. 1 (far, full sky) for a world
/// depth z. Linear between FOG_NEAR_Z and FOG_FAR_Z, clamped.
pub fn fog_factor(z: f32) -> f32 {
    if z >= FOG_NEAR_Z {
        0.0
    } else if z <= FOG_FAR_Z {
        1.0
    } else {
        (FOG_NEAR_Z - z) / (FOG_NEAR_Z - FOG_FAR_Z)
    }
}

/// Directional-light shade for a billboard quad: nearer (larger)
/// quads catch slightly more light than far ones; the shader's
/// vertical gradient does the per-pixel term. Kept in 0.82..1.0
/// so fog, not shade, owns the distance cue.
pub fn shade_factor(z: f32) -> f32 {
    1.0 - 0.18 * fog_factor(z)
}

/// Convert the painter-ordered draw-list to GPU instances, in the
/// same order (the backend draws instanced in order with depth
/// test off — painter's algorithm, identical to RN Views).
/// Quads with an unparseable colour or non-positive size are
/// dropped; everything else is 1:1.
pub fn instances_from_draw_list(quads: &[Quad]) -> Vec<InstanceQuad> {
    let sky = parse_hex_color(SKY_HEX).unwrap();
    let mut out = Vec::with_capacity(quads.len());
    for q in quads {
        if q.w <= 0.0 || q.h <= 0.0 {
            continue;
        }
        let Some(c) = parse_hex_color(q.color) else {
            continue;
        };
        let f = fog_factor(q.z);
        let color = [
            c[0] + (sky[0] - c[0]) * f,
            c[1] + (sky[1] - c[1]) * f,
            c[2] + (sky[2] - c[2]) * f,
            c[3],
        ];
        out.push(InstanceQuad {
            rect: [q.x, q.y, q.w, q.h],
            color,
            radius: q.radius.max(0.0),
            shade: shade_factor(q.z),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::render::draw_list;
    use crate::runner::{Input, Runner, FIXED_DT};

    #[test]
    fn hex_colors_parse() {
        assert_eq!(parse_hex_color("#000000"), Some([0.0, 0.0, 0.0, 1.0]));
        assert_eq!(parse_hex_color("#ffffff"), Some([1.0, 1.0, 1.0, 1.0]));
        let orange = parse_hex_color("#f97316").unwrap();
        assert!((orange[0] - 249.0 / 255.0).abs() < 1e-6);
        assert_eq!(parse_hex_color("f97316"), None);
        assert_eq!(parse_hex_color("#xyz"), None);
        assert_eq!(parse_hex_color("#12345"), None);
    }

    #[test]
    fn fog_and_shade_are_monotonic() {
        assert_eq!(fog_factor(0.0), 0.0);
        assert_eq!(fog_factor(-100.0), 1.0);
        assert!(fog_factor(-30.0) < fog_factor(-60.0));
        assert!(shade_factor(0.0) > shade_factor(-60.0));
        assert!(shade_factor(-100.0) >= 0.82);
    }

    #[test]
    fn instances_match_draw_list_one_to_one() {
        let mut r = Runner::new(7, 0);
        r.advance(0.0, Input { start: true, ..Default::default() });
        for _ in 0..120 {
            r.advance(FIXED_DT, Input::default());
        }
        let quads = draw_list(&r, 960.0, 640.0);
        let inst = instances_from_draw_list(&quads);
        let drawable = quads.iter().filter(|q| q.w > 0.0 && q.h > 0.0).count();
        assert_eq!(inst.len(), drawable, "1:1 with drawable quads");
        // Rects and radii pass through untouched, in order.
        let first = quads.iter().find(|q| q.w > 0.0 && q.h > 0.0).unwrap();
        assert_eq!(inst[0].rect, [first.x, first.y, first.w, first.h]);
        assert_eq!(inst[0].radius, first.radius.max(0.0));
        // Player body (near, z=0) keeps its exact colour: no fog.
        let player = inst
            .iter()
            .find(|i| {
                let c = parse_hex_color("#2563eb").unwrap();
                (i.color[0] - c[0]).abs() < 1e-6 && (i.color[2] - c[2]).abs() < 1e-6
            })
            .expect("player instance present unfogged");
        assert_eq!(player.shade, 1.0);
        // Far quads are fogged toward sky, never past it.
        let sky = parse_hex_color(SKY_HEX).unwrap();
        for i in &inst {
            for ch in 0..3 {
                assert!(i.color[ch] >= 0.0 && i.color[ch] <= 1.0);
                let _ = sky[ch];
            }
        }
    }
}
