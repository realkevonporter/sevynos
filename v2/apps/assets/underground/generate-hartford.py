#!/usr/bin/env python3
"""Generate Sevyn Underground "Hartford" free-roam assets from
hartford.json (real OpenStreetMap downtown Hartford + USGS
NED bare-earth elevation; see hartford.json meta.attribution,
ODbL 1.0).

Outputs (all committed; rerun after replacing hartford.json):
  models/hartford-cell-<cx>-<cz>.glb  one streaming chunk per
      256 m cell (LOD0) plus a -lod1.glb twin (massing only:
      no windows/paint/lights/trees, coarse ground) selected
      by distance at runtime within the streaming budget:
      elevation ground, road ribbons + centre paint, extruded
      building footprints with per-type procedural facades,
      parks with trees/paths, Connecticut River, bridges with
      piers/parapets/towers, streetlights, and original
      landmark massing (Capitol dome to 87 m, Travelers Tower
      tapered to 161 m, PeoplesBank Arena, Memorial Arch,
      Old State House cupola). No floating landmark markers:
      landmarks are the buildings themselves; discovery is a
      HUD/minimap concern, not 3D geometry.
  city-twin-report.json               deterministic cook report
      (facade histogram, landmark heights, bridge/tree counts,
      LOD0/LOD1 tris+bytes, source hash, attribution) checked
      by city-twin/verify-city-twin.py.
  Pipeline (fetch/config/provenance/licences): city-twin/.
  asset-manifest.json                 re-cooked entries for the
      new chunks (existing entries preserved verbatim).
  ../../src/underground/hartford-data.ts
      trimmed runtime data bundled in the app JS: attribution,
      elevation grid, landmarks, drivable roads (nearest-road
      label / reset), building collision AABBs, cell index.

Real-name signs (Wave 4): OSM POI names (amenity/shop/leisure/
tourism/office/craft/healthcare) baked as fascia/blade text
signs at their real locations, and OSM destination tags as
green I-84/I-91 guide panels, via a per-cell sign atlas.
Plain text in original styling; no logos/trade dress.
Geometry is original procedural work from OSM shapes; no EA/NFS
assets. Building heights are real only where hartford.json says
hs starts with "tag:" (94/1142); the rest are labelled estimates
in the source data. Deck heights are solved from OSM
layer/bridge/tunnel tags (deck_offsets): I-84/I-91/CT-2 run on
a ~7 m viaduct (layer 2/3 stacks higher), ramps grade between
deck and street, bridges arch between their approaches, and
the same per-vertex offsets are exported to the runtime so
the car drives the exact surface that is drawn.
"""
import hashlib
import json
import math
import os
import struct
import sys
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, "models")
DATA_TS = os.path.join(HERE, "..", "..", "src", "underground", "hartford-data.ts")
CELL = 256.0
# Clip rect (metres from downtown centre): downtown + Capitol +
# riverfront + Colt. OSM ways crossing the source bbox carry full
# geometry kilometres out; the game map is this rect, labelled.
CLIP = (-1050.0, -1150.0, 1600.0, 1350.0)  # minx, minz, maxx, maxz
Y0 = 4.0  # river level: game y = elevation - Y0

# name -> (baseColor rgb, emissive rgb, metallic, roughness).
# Roughness here is the DRY value; the baked metallic-roughness
# maps carry it per-texel (plus the puddle mask at ~0.05) and
# the shader lerps dry->wet (0.2..0.55) by scene wetness.
# When a material has maps, baseColorFactor is white and
# metallic/roughness factors are 1.0 (glTF multiplies factor x
# texture), so the values below document the dry targets the
# maps are baked to.
MATERIALS = [
    ("ground", (0.055, 0.065, 0.075), (0, 0, 0), 0.0, 0.95),
    ("asphalt", (0.045, 0.048, 0.058), (0, 0, 0), 0.0, 0.85),
    ("pavement", (0.16, 0.17, 0.19), (0, 0, 0), 0.0, 0.90),
    ("paint", (0.60, 0.53, 0.28), (0.04, 0.035, 0.015), 0.0, 0.65),
    ("park", (0.05, 0.16, 0.07), (0, 0, 0), 0.0, 0.96),
    ("water", (0.03, 0.10, 0.20), (0.01, 0.05, 0.12), 0.0, 0.08),
    ("roof", (0.07, 0.07, 0.09), (0, 0, 0), 0.0, 0.92),
    ("wall-brick", (0.30, 0.14, 0.10), (0, 0, 0), 0.0, 0.88),
    ("wall-stone", (0.42, 0.39, 0.34), (0, 0, 0), 0.0, 0.86),
    ("wall-concrete", (0.30, 0.31, 0.34), (0, 0, 0), 0.0, 0.90),
    ("wall-glass", (0.08, 0.14, 0.20), (0.01, 0.03, 0.05), 0.65, 0.14),
    ("wall-dark", (0.13, 0.13, 0.16), (0, 0, 0), 0.35, 0.62),
    ("wall-sand", (0.45, 0.36, 0.24), (0, 0, 0), 0.0, 0.92),
    ("wall-slate", (0.16, 0.20, 0.26), (0, 0, 0), 0.1, 0.78),
    ("wall-white", (0.55, 0.56, 0.58), (0, 0, 0), 0.0, 0.86),
    ("win-warm", (0.45, 0.30, 0.12), (1.45, 0.90, 0.38), 0.0, 0.35),
    ("win-cool", (0.20, 0.32, 0.45), (0.65, 1.0, 1.45), 0.0, 0.35),
    ("win-dark", (0.05, 0.08, 0.12), (0, 0, 0), 0.5, 0.18),
    ("gold", (0.62, 0.44, 0.12), (0.16, 0.11, 0.02), 0.9, 0.30),
    ("marble", (0.66, 0.63, 0.57), (0.10, 0.09, 0.07), 0.0, 0.52),
    ("lamp", (0.5, 0.4, 0.2), (1.9, 1.35, 0.70), 0.0, 0.4),
    ("pole", (0.10, 0.10, 0.12), (0, 0, 0), 0.7, 0.45),
    ("tree-canopy", (0.05, 0.17, 0.06), (0, 0, 0), 0.0, 0.96),
    ("tree-trunk", (0.16, 0.10, 0.06), (0, 0, 0), 0.0, 0.95),
    ("bridge-steel", (0.20, 0.26, 0.30), (0, 0, 0), 0.65, 0.45),
    ("arena-panel", (0.34, 0.36, 0.40), (0, 0, 0), 0.25, 0.60),
    ("path", (0.42, 0.36, 0.27), (0, 0, 0), 0.0, 0.94),
    # Scene-leap detail materials (2026-12-29): facade trim
    # (sills/lintels/cornices/string courses), striped shop
    # awnings, emissive sign bands, white road paint, and the
    # two painted-metal prop colours (hydrants / bins).
    ("trim", (0.58, 0.54, 0.47), (0, 0, 0), 0.0, 0.82),
    ("awning", (0.42, 0.16, 0.14), (0, 0, 0), 0.0, 0.88),
    ("signage", (0.10, 0.12, 0.16), (2.6, 1.65, 0.65), 0.0, 0.45),
    ("paint-white", (0.62, 0.64, 0.66), (0.03, 0.03, 0.035), 0.0, 0.62),
    ("prop-red", (0.48, 0.08, 0.07), (0, 0, 0), 0.25, 0.55),
    ("prop-green", (0.10, 0.26, 0.16), (0, 0, 0), 0.35, 0.60),
    # Neon overhaul (2026-12-30): six emissive sign colours
    # (factor > 1 so letter texels clear the 1.25 bloom
    # threshold), three lit shop-interior glazing variants,
    # two extra awning colours, and alpha-blended light-spill
    # tints. Neon/spill families share one baked map set each
    # (see material_maps) -- colour lives in the factors, so a
    # cell embeds each family once however many tints it uses.
    ("neon-pink", (0.10, 0.03, 0.07), (3.2, 0.35, 1.5), 0.0, 0.45),
    ("neon-cyan", (0.02, 0.09, 0.11), (0.25, 2.4, 3.2), 0.0, 0.45),
    ("neon-amber", (0.11, 0.06, 0.02), (3.2, 1.7, 0.30), 0.0, 0.45),
    ("neon-green", (0.02, 0.11, 0.04), (0.35, 3.0, 0.9), 0.0, 0.45),
    ("neon-violet", (0.07, 0.03, 0.13), (1.7, 0.5, 3.2), 0.0, 0.45),
    ("neon-red", (0.13, 0.02, 0.02), (3.4, 0.25, 0.18), 0.0, 0.45),
    ("shop-glass-0", (0.42, 0.28, 0.14), (1.55, 1.02, 0.58), 0.0, 0.30),
    ("shop-glass-1", (0.40, 0.33, 0.22), (1.30, 1.12, 0.82), 0.0, 0.30),
    ("shop-glass-2", (0.34, 0.36, 0.34), (1.05, 1.22, 1.05), 0.0, 0.30),
    ("awning-teal", (0.05, 0.30, 0.32), (0, 0, 0), 0.0, 0.88),
    ("awning-navy", (0.06, 0.10, 0.34), (0, 0, 0), 0.0, 0.88),
    # Spill: base = tint (alpha in the radial map), emissive =
    # tint x ~0.9. alphaMode BLEND in write_glb.
    ("spill-warm", (1.0, 0.72, 0.42), (0.90, 0.60, 0.32), 0.0, 1.0),
    ("spill-pink", (1.0, 0.30, 0.62), (0.95, 0.26, 0.55), 0.0, 1.0),
    ("spill-cyan", (0.30, 0.85, 1.0), (0.24, 0.72, 0.90), 0.0, 1.0),
    ("spill-amber", (1.0, 0.62, 0.22), (0.92, 0.52, 0.16), 0.0, 1.0),
    ("spill-green", (0.35, 1.0, 0.55), (0.26, 0.88, 0.42), 0.0, 1.0),
    ("spill-violet", (0.62, 0.38, 1.0), (0.52, 0.30, 0.92), 0.0, 1.0),
    ("spill-red", (1.0, 0.28, 0.22), (0.94, 0.22, 0.16), 0.0, 1.0),
    # Real-name sign atlas (Wave 4): per-cell texture with the
    # actual OSM business names / guide destinations; colour is
    # in the atlas, emissive factor >1 clears the bloom gate.
    ("biz-sign", (0.04, 0.04, 0.06), (2.2, 2.2, 2.2), 0.0, 0.45),
]
NEON = ["neon-pink", "neon-cyan", "neon-amber", "neon-green",
        "neon-violet", "neon-red"]
SPILL_FOR_NEON = ["spill-pink", "spill-cyan", "spill-amber",
                  "spill-green", "spill-violet", "spill-red"]
SHOP_GLASS = ["shop-glass-0", "shop-glass-1", "shop-glass-2"]
AWNINGS = ["awning", "awning-teal", "awning-navy"]
MAT = {name: i for i, (name, *_rest) in enumerate(MATERIALS)}
WALLS = ["wall-brick", "wall-stone", "wall-concrete", "wall-glass",
         "wall-dark", "wall-sand", "wall-slate", "wall-white"]
DRIVABLE = {"motorway", "motorway_link", "trunk", "trunk_link", "primary",
            "primary_link", "secondary", "secondary_link", "tertiary",
            "tertiary_link", "residential", "unclassified", "service",
            "busway", "pedestrian", "construction", "track"}
PAINTED = {"motorway", "trunk", "primary", "secondary", "tertiary"}

# ---------------------------------------------------------------------
# Procedural PBR maps (slice D, 2026-12-26): every Hartford
# material gets a tileable albedo (layered fbm, no flat colour),
# a tangent-space normal map from a height field, and a
# metallic-roughness map (G=roughness, B=metallic per glTF).
# Roughness is baked DRY (asphalt 0.85, pavement 0.90, walls
# 0.86..0.92, park 0.96) with a puddle mask at ~0.05 in the
# same channel, so the shader can lerp dry->wet (0.2..0.55)
# by scene wetness while standing water stays near-mirror.
# This ports the engine generator's approach
# (underground_models.rs road_maps / facade fbm + puddle_mask)
# to deterministic, seeded, tileable Python. All textures are
# power-of-two (mip-friendly); normal/MR are half the albedo
# size. Only materials present in a cell are embedded in that
# cell's GLB, and identical PNG bytes are stored once per GLB.
# UVs are world-scale (metres per tile below) so texel density
# is consistent across cells and across material boundaries.
# ---------------------------------------------------------------------

# Metres of world covered by one texture tile, per material.
UV_SCALE = {
    "ground": 16.0, "asphalt": 8.0, "pavement": 4.0, "paint": 2.0,
    "park": 8.0, "water": 16.0, "roof": 8.0,
    "wall-brick": 6.0, "wall-stone": 6.0, "wall-concrete": 6.0,
    "wall-glass": 6.0, "wall-dark": 6.0, "wall-sand": 6.0,
    "wall-slate": 6.0, "wall-white": 6.0,
    "win-warm": 1.5, "win-cool": 1.5, "win-dark": 1.5,
    "gold": 4.0, "marble": 6.0, "lamp": 1.0, "pole": 2.0,
    "tree-canopy": 3.0, "tree-trunk": 1.5, "bridge-steel": 4.0,
    "arena-panel": 6.0, "path": 3.0,
    "trim": 3.0, "awning": 1.6, "signage": 2.4,
    "paint-white": 2.0, "prop-red": 0.8, "prop-green": 0.8,
    "neon-pink": 3.6, "neon-cyan": 3.6, "neon-amber": 3.6,
    "neon-green": 3.6, "neon-violet": 3.6, "neon-red": 3.6,
    "shop-glass-0": 3.2, "shop-glass-1": 3.2, "shop-glass-2": 3.2,
    "awning-teal": 1.6, "awning-navy": 1.6,
    "spill-warm": 8.0, "spill-pink": 8.0, "spill-cyan": 8.0,
    "spill-amber": 8.0, "spill-green": 8.0, "spill-violet": 8.0,
    "spill-red": 8.0, "biz-sign": 8.0,
}
# Albedo edge length (px, power of two). Normal/MR are half.
TEX_SIZE = {
    "asphalt": 128, "pavement": 128, "ground": 64, "park": 64,
    "water": 128, "roof": 64, "marble": 128,
    "wall-brick": 128, "wall-stone": 128, "wall-concrete": 128,
    "wall-glass": 128, "wall-dark": 128, "wall-sand": 128,
    "wall-slate": 128, "wall-white": 128,
    "paint": 64, "win-warm": 128, "win-cool": 128, "win-dark": 128,
    "gold": 64, "lamp": 64, "pole": 64,
    "tree-canopy": 64, "tree-trunk": 64, "bridge-steel": 64,
    "arena-panel": 128, "path": 64,
    "trim": 64, "awning": 64, "signage": 64,
    "paint-white": 64, "prop-red": 64, "prop-green": 64,
    "neon-pink": 128, "neon-cyan": 128, "neon-amber": 128,
    "neon-green": 128, "neon-violet": 128, "neon-red": 128,
    "shop-glass-0": 128, "shop-glass-1": 128, "shop-glass-2": 128,
    "awning-teal": 64, "awning-navy": 64,
    "spill-warm": 64, "spill-pink": 64, "spill-cyan": 64,
    "spill-amber": 64, "spill-green": 64, "spill-violet": 64,
    "spill-red": 64, "biz-sign": 64,
}
NORMAL_SCALE = {
    "asphalt": 0.7, "pavement": 0.8, "ground": 0.6, "park": 0.7,
    "water": 1.2, "roof": 0.8,
}


def _hash_lattice(x, y, seed):
    h = (seed ^ (x * 0x9E3779B1) ^ (y * 0x85EBCA6B)) & 0xFFFFFFFF
    h ^= h >> 13
    h = (h * 0xC2B2AE35) & 0xFFFFFFFF
    h ^= h >> 16
    return (h & 0xFFFF) / 65535.0


class _Noise:
    """Tileable value-noise fbm over u,v in [0,1). Octave
    lattice periods are integers, so the field wraps exactly
    at the tile edge (no seams under Repeat sampling)."""

    def __init__(self, seed, base_period=4):
        self.octaves = []
        period = base_period
        amp = 0.55
        for i in range(4):
            grid = [[_hash_lattice(x, y, seed ^ (i * 0x51F7))
                     for x in range(period)] for y in range(period)]
            self.octaves.append((period, grid, amp))
            period *= 2
            amp *= 0.55
        total = sum(a for _, _, a in self.octaves)
        self.octaves = [(p, g, a / total) for p, g, a in self.octaves]

    def __call__(self, u, v):
        out = 0.0
        for period, grid, amp in self.octaves:
            x = (u % 1.0) * period
            y = (v % 1.0) * period
            xi, yi = int(x) % period, int(y) % period
            xf, yf = x - int(x), y - int(y)
            su = xf * xf * (3.0 - 2.0 * xf)
            sv = yf * yf * (3.0 - 2.0 * yf)
            a = grid[yi][xi]
            b = grid[yi][(xi + 1) % period]
            c = grid[(yi + 1) % period][xi]
            d = grid[(yi + 1) % period][(xi + 1) % period]
            out += amp * (a + (b - a) * su + (c - a) * sv
                          + (a - b - c + d) * su * sv)
        return out


def _clamp01(t):
    return 0.0 if t < 0.0 else 1.0 if t > 1.0 else t


def _lerp(a, b, t):
    return a + (b - a) * t


def _blend3(a, b, t):
    return tuple(_lerp(a[i], b[i], t) for i in range(3))


def _puddle(noise, u, v, threshold=0.565):
    """Standing-water mask 0..1 (thresholded fbm blobs), the
    same construction as the engine's puddle_mask."""
    # fbm contrast is low (sd ~0.08); threshold/width are
    # tuned so blobs reach full standing water (~0.05 rough)
    # over a few percent of the tile, not a grey wash.
    return _clamp01((noise(u, v) - threshold) / 0.05)


def _srgb(linear):
    """Linear base colour -> sRGB byte (albedo textures are
    decoded sRGB->linear in the shader, factor is white)."""
    c = _clamp01(linear)
    s = c * 12.92 if c <= 0.0031308 else 1.055 * c ** (1.0 / 2.4) - 0.055
    return s * 255.0


def _png_encode(w, h, rgba, quant_step):
    """Deterministic PNG: RGB quantized to `quant_step` (kills
    deflate-defeating noise, invisible at night), per-row
    filter chosen by minimum absolute signed-byte sum, zlib
    level 9. Same input -> same bytes on the same zlib."""
    rows = []
    prev = bytearray(w * 4)
    for y in range(h):
        row = bytearray(rgba[y * w * 4:(y + 1) * w * 4])
        if quant_step > 1:
            for i in range(0, len(row), 4):
                for c in range(3):
                    row[i + c] = (row[i + c] // quant_step) * quant_step
        best = None
        for ftype in (0, 1, 2, 4):
            out = bytearray(len(row))
            score = 0
            for i, val in enumerate(row):
                left = row[i - 4] if i >= 4 else 0
                up = prev[i]
                up_left = prev[i - 4] if i >= 4 else 0
                if ftype == 0:
                    pred = 0
                elif ftype == 1:
                    pred = left
                elif ftype == 2:
                    pred = up
                else:
                    p = left + up - up_left
                    pa, pb, pc = abs(p - left), abs(p - up), abs(p - up_left)
                    pred = left if (pa <= pb and pa <= pc) else (
                        up if pb <= pc else up_left)
                d = (val - pred) & 0xFF
                out[i] = d
                score += d if d < 128 else 256 - d
            if best is None or score < best[0]:
                best = (score, ftype, bytes(out))
        rows.append(bytes([best[1]]) + best[2])
        prev = row
    raw = b"".join(rows)

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b""))


def _normal_png(height, w, h, strength, name):
    """Height field -> tangent-space normal PNG (wrapping)."""
    rgba = bytearray(w * h * 4)
    for y in range(h):
        for x in range(w):
            dx = (height[y * w + (x + 1) % w]
                  - height[y * w + (x - 1) % w]) * strength
            dy = (height[((y + 1) % h) * w + x]
                  - height[((y - 1) % h) * w + x]) * strength
            inv = 1.0 / math.sqrt(dx * dx + dy * dy + 1.0)
            i = (y * w + x) * 4
            rgba[i] = int((-dx * inv * 0.5 + 0.5) * 255)
            rgba[i + 1] = int((dy * inv * 0.5 + 0.5) * 255)
            rgba[i + 2] = int((inv * 0.5 + 0.5) * 255)
            rgba[i + 3] = 255
    return _png_encode(w, h, bytes(rgba), 14)


# Per-material surface recipe. Returns
# (albedo rgb bytes-ish, height, roughness byte, metallic byte,
#  emissive rgb or None) at tile coords (u, v).
def _surface_pixel(name, u, v, n1, n2, n3, speckle):
    base = {m[0]: m[1] for m in MATERIALS}[name]
    col = tuple(_srgb(c) for c in base)
    grain = n1(u, v)
    fine = n2(u, v)
    height = grain * 0.6 + fine * 0.3
    rough = 230.0
    metal = 0.0
    emissive = None
    alpha = 255.0

    if name == "asphalt":
        agg = grain
        puddle = _puddle(n3, u, v) ** 0.85
        oil = _clamp01((n2(u + 0.37, v + 0.11) - 0.58) / 0.12)
        ridge = abs(n1(u + 0.53, v + 0.29) - 0.5)
        crack = 0.55 if ridge < 0.012 else 0.0
        col = (46 + agg * 26 + speckle * 10,
               48 + agg * 26 + speckle * 10,
               56 + agg * 30 + speckle * 12)
        col = _blend3(col, (22, 23, 28), oil * 0.7)
        col = _blend3(col, (16, 19, 26), puddle * 0.70)
        col = _blend3(col, (14, 14, 16), crack)
        if (v * 2.0) % 1.0 < 0.012:  # tar seam every 4 m
            col = _blend3(col, (18, 18, 22), 0.8)
        height = agg * 0.35 + speckle * 0.12 - puddle * 0.5 - crack * 0.3
        # Dry 0.85 (217) -> puddle 0.05 (13); oil sheen between.
        rough = _lerp(217.0 - oil * 60.0, 13.0, puddle)
    elif name == "pavement":
        # Pavement's seed sits high; a higher threshold
        # keeps standing water to slab low spots (~3%).
        puddle = _puddle(n3, u + 0.21, v + 0.47, 0.625) ** 1.5
        slab = (int(u * 4) + int(v * 4)) % 2
        col = tuple(c * (0.82 + grain * 0.36 + slab * 0.05)
                    + speckle * 8 for c in col)
        joint = (u * 4) % 1.0 < 0.035 or (v * 4) % 1.0 < 0.035
        stain = _clamp01((n2(u, v) - 0.55) / 0.15)
        col = _blend3(col, (52, 54, 60), stain * 0.5)
        col = _blend3(col, (40, 44, 54), puddle * 0.6)
        if joint:
            col = _blend3(col, (34, 36, 42), 0.9)
        height = grain * 0.5 + speckle * 0.2 - (0.9 if joint else 0.0) \
            - puddle * 0.5
        rough = _lerp(230.0, 20.0, puddle)  # dry 0.90, puddle ~0.08
    elif name == "ground":
        # River-bank / verge earth: damp soil, scrub patches,
        # gravel speckle. Damp patches drop roughness (wet bank).
        damp = _clamp01((n3(u, v) - 0.55) / 0.15)
        scrub = _clamp01((n2(u + 0.61, v) - 0.52) / 0.16)
        col = (58 + grain * 30, 60 + grain * 28, 52 + grain * 22)
        col = _blend3(col, (38, 62, 36), scrub * 0.65)
        col = _blend3(col, (30, 32, 34), damp * 0.38)
        col = tuple(c + speckle * 9 for c in col)
        height = grain * 0.8 + fine * 0.4
        rough = _lerp(242.0, 165.0, damp)
    elif name == "park":
        worn = _clamp01((n2(u + 0.17, v + 0.71) - 0.58) / 0.14)
        damp = _clamp01((n3(u, v) - 0.60) / 0.14)
        col = (34 + grain * 26 + speckle * 14,
               78 + grain * 44 + speckle * 18,
               38 + grain * 26 + speckle * 10)
        col = _blend3(col, (92, 76, 48), worn * 0.55)
        col = _blend3(col, (24, 44, 30), damp * 0.5)
        height = grain * 0.7 + speckle * 0.35
        rough = _lerp(245.0, 190.0, damp)
    elif name == "water":
        wave = 0.5 + 0.5 * math.sin((u * 6 + v * 2) * 2 * math.pi
                                    + grain * 6.0)
        col = (16 + wave * 14 + grain * 10,
               42 + wave * 26 + grain * 16,
               72 + wave * 34 + grain * 20)
        height = wave * 0.8 + fine * 0.3
        rough = 13.0 + wave * 18.0  # 0.05..0.12 open water
        metal = 0.0
    elif name == "roof":
        puddle = _puddle(n3, u + 0.43, v + 0.19) ** 1.6
        col = tuple(c * (0.8 + grain * 0.45) + speckle * 12 for c in col)
        seam = (u * 4) % 1.0 < 0.02 or (v * 4) % 1.0 < 0.02
        if seam:
            col = _blend3(col, (26, 26, 30), 0.85)
        col = _blend3(col, (18, 21, 28), puddle * 0.8)
        height = grain * 0.4 + speckle * 0.3 - (0.7 if seam else 0.0) \
            - puddle * 0.4
        rough = _lerp(235.0, 18.0, puddle)
    elif name.startswith("wall-"):
        kind = name[5:]
        streak = _clamp01((n2(u * 1.0, v * 0.125) - 0.55) / 0.2)
        grime = _clamp01((0.12 - v) / 0.12) if v < 0.12 else 0.0
        if kind == "brick":
            row = int(v * 32)
            col_idx = int(u * 12 + (0.5 if row % 2 else 0.0))
            mortar = (v * 32) % 1.0 < 0.20 or \
                (u * 12 + (0.5 if row % 2 else 0.0)) % 1.0 < 0.07
            vary = _hash_lattice(col_idx, row, 0xB21C)
            col = tuple(c * (0.78 + vary * 0.4 + grain * 0.18)
                        for c in col)
            if mortar:
                col = _blend3(col, (112, 104, 96), 0.85)
            height = grain * 0.3 - (0.8 if mortar else 0.0)
            rough = 224.0
        elif kind == "stone":
            row = int(v * 8)
            col_idx = int(u * 4 + (0.5 if row % 2 else 0.0))
            mortar = (v * 8) % 1.0 < 0.06 or \
                (u * 4 + (0.5 if row % 2 else 0.0)) % 1.0 < 0.04
            vary = _hash_lattice(col_idx, row, 0x5709)
            col = tuple(c * (0.84 + vary * 0.3 + grain * 0.2)
                        for c in col)
            if mortar:
                col = _blend3(col, (84, 80, 74), 0.85)
            height = grain * 0.35 - (0.7 if mortar else 0.0)
            rough = 219.0
        elif kind == "concrete":
            seam = (u * 3) % 1.0 < 0.025 or (v * 2) % 1.0 < 0.04
            tie = ((u * 3) % 1.0 - 0.5) ** 2 + \
                ((v * 2) % 1.0 - 0.5) ** 2 < 0.002
            col = tuple(c * (0.86 + grain * 0.28) for c in col)
            if seam or tie:
                col = _blend3(col, (62, 64, 70), 0.85)
            height = grain * 0.3 - (0.8 if seam else 0.0)
            rough = 230.0
        elif kind == "glass":
            pane_x, pane_y = int(u * 6), int(v * 4)
            mullion = (u * 6) % 1.0 < 0.08 or (v * 4) % 1.0 < 0.10
            vary = _hash_lattice(pane_x, pane_y, 0x61A5)
            streak_glass = _clamp01(1.0 - abs((u + v * 0.6) % 0.5 - 0.25)
                                    * 6.0)
            col = tuple(c * (0.7 + vary * 0.7) + streak_glass * 36
                        for c in col)
            if mullion:
                col = (38, 42, 48)
            height = 0.2 - (0.6 if mullion else 0.0)
            rough = 150.0 if mullion else 36.0
            metal = 120.0 if mullion else 165.0
        elif kind == "dark":
            seam = (u * 6) % 1.0 < 0.03
            col = tuple(c * (0.85 + grain * 0.3) for c in col)
            if seam:
                col = _blend3(col, (30, 32, 38), 0.85)
            height = grain * 0.2 - (0.7 if seam else 0.0)
            rough = 158.0
            metal = 90.0
        elif kind == "sand":
            band = (v * 6) % 1.0 < 0.05
            col = tuple(c * (0.88 + grain * 0.26 + fine * 0.1)
                        for c in col)
            if band:
                col = _blend3(col, (120, 98, 70), 0.6)
            height = grain * 0.45 + fine * 0.25 - (0.4 if band else 0.0)
            rough = 235.0
        elif kind == "slate":
            row = int(v * 12)
            seam = (v * 12) % 1.0 < 0.10 or \
                (u * 8 + (0.5 if row % 2 else 0.0)) % 1.0 < 0.05
            vary = _hash_lattice(int(u * 8), row, 0x51A7)
            col = tuple(c * (0.8 + vary * 0.45 + grain * 0.15)
                        for c in col)
            if seam:
                col = _blend3(col, (40, 48, 60), 0.8)
            height = grain * 0.3 - (0.6 if seam else 0.0)
            rough = 199.0
            metal = 26.0
        else:  # white painted brick
            mortar = (v * 32) % 1.0 < 0.16
            col = tuple(c * (0.9 + grain * 0.18) for c in col)
            if mortar:
                col = _blend3(col, (150, 152, 156), 0.7)
            height = grain * 0.25 - (0.5 if mortar else 0.0)
            rough = 219.0
        col = _blend3(col, (36, 38, 42), streak * 0.28 + grime * 0.35)
    elif name in ("paint", "paint-white"):
        # Worn road paint, not a fresh slab: broad fbm wear
        # through to asphalt, per-pixel chips, tyre-polish
        # streaks. Albedo/emissive factors are already dimmed
        # in MATERIALS; this breaks the surface up.
        wear = _clamp01((grain - 0.36) / 0.28)
        chip = 1.0 if speckle > 0.90 else 0.0
        streak = _clamp01((n2(u * 0.25, v) - 0.58) / 0.16)
        col = tuple(c * (0.88 + fine * 0.18) for c in col)
        col = _blend3(col, (52, 52, 56), wear * 0.72)
        col = _blend3(col, (38, 39, 44), chip * 0.85)
        col = _blend3(col, (64, 62, 58), streak * 0.35)
        height = fine * 0.2 - chip * 0.3
        rough = _lerp(166.0, 224.0, max(wear, chip))
    elif name in ("win-warm", "win-cool", "win-dark"):
        # Room-depth window (scene leap): deep frame + transom
        # bar, ceiling-light falloff, back-wall gradient,
        # furniture/plant silhouettes along the sill, curtain
        # edge. Zero extra tris -- the depth is in the map.
        frame = u < 0.08 or u > 0.92 or v < 0.05 or v > 0.95 or \
            abs(u - 0.5) < 0.028 or abs(v - 0.78) < 0.022
        reveal = u < 0.14 or u > 0.86 or v > 0.89  # jamb shadow
        blinds = 0.55 + 0.45 * math.sin(v * 14 * 2 * math.pi)
        curtain = _clamp01((n1(u, v) - 0.5) / 0.25)
        ceiling = _clamp01((v - 0.55) / 0.4)  # bright at top
        sill_dark = _clamp01((0.22 - v) / 0.22)
        # Silhouettes: lamp shade, plant, chair back (fixed
        # shapes in window space, softened by the quantizer).
        lamp = (u - 0.72) ** 2 / 0.006 + (v - 0.34) ** 2 / 0.02 < 1.0
        plant = (u - 0.20) ** 2 / 0.004 + (v - 0.18) ** 2 / 0.012 < 1.0
        chair = 0.34 < u < 0.56 and v < 0.30
        col = tuple(c * (0.62 + blinds * 0.28 + ceiling * 0.45)
                    for c in col)
        col = _blend3(col, (150, 140, 124), curtain * 0.30)
        col = _blend3(col, (52, 44, 38), sill_dark * 0.45)
        if chair or plant:
            col = _blend3(col, (30, 26, 24), 0.75)
        if reveal and not frame:
            col = _blend3(col, (40, 40, 46), 0.55)
        if frame:
            col = (40, 42, 48)
        height = 0.1 - (0.6 if frame else 0.25 if reveal else 0.0)
        if name == "win-dark":
            rough, metal = 46.0, 128.0
            shine = _clamp01(1.0 - abs((u + v * 0.7) % 0.6 - 0.3) * 5.0)
            col = tuple(c + shine * 30 for c in col)
        else:
            rough, metal = 89.0, 0.0
            glow = (0.30 + blinds * 0.35 + ceiling * 0.45) * \
                (1.0 - curtain * 0.35) * (1.0 - sill_dark * 0.5)
            if lamp:
                glow = 1.15
            if chair or plant or reveal:
                glow *= 0.25
            emissive = (0, 0, 0) if frame else \
                tuple(min(255, 255 * glow) for _ in range(3))
    elif name == "gold":
        brush = 0.5 + 0.5 * math.sin(u * 48 * 2 * math.pi + grain * 4)
        col = tuple(c * (0.85 + brush * 0.3) for c in col)
        height = brush * 0.15
        rough, metal = 82.0, 230.0
    elif name == "marble":
        vein = 1.0 - _clamp01(abs(n1(u, v) - 0.5) * 14.0)
        col = tuple(c * (0.92 + grain * 0.14) for c in col)
        col = _blend3(col, (96, 98, 104), vein * 0.55)
        height = grain * 0.2 - vein * 0.15
        rough = 140.0
    elif name == "lamp":
        grid = (u * 6) % 1.0 < 0.08 or (v * 4) % 1.0 < 0.10
        col = tuple(c * (0.9 + grain * 0.2) for c in col)
        if grid:
            col = (52, 48, 40)
        height = grain * 0.15 - (0.4 if grid else 0.0)
        rough = 102.0
        emissive = (0, 0, 0) if grid else (235, 235, 235)
    elif name == "pole":
        rust = _clamp01((n2(u, v) - 0.62) / 0.16)
        col = tuple(c * (0.85 + grain * 0.3) for c in col)
        col = _blend3(col, (104, 62, 38), rust * 0.6)
        height = grain * 0.3 + rust * 0.2
        rough = _lerp(115.0, 210.0, rust)
        metal = _lerp(178.0, 40.0, rust)
    elif name == "tree-canopy":
        leaf = _hash_lattice(int(u * 24), int(v * 24), 0x7EEE)
        col = (26 + leaf * 30 + grain * 16, 74 + leaf * 52 + grain * 22,
               30 + leaf * 26)
        height = leaf * 0.8 + grain * 0.4
        rough = 245.0
    elif name == "tree-trunk":
        bark = 0.5 + 0.5 * math.sin(u * 18 * 2 * math.pi + grain * 5)
        col = tuple(c * (0.7 + bark * 0.5) for c in col)
        height = bark * 0.6
        rough = 242.0
    elif name == "bridge-steel":
        seam = (u * 8) % 1.0 < 0.05
        col = tuple(c * (0.85 + grain * 0.3) for c in col)
        if seam:
            col = _blend3(col, (34, 40, 46), 0.8)
        height = grain * 0.2 - (0.6 if seam else 0.0)
        rough, metal = 115.0, 165.0
    elif name == "arena-panel":
        panel = (u * 6) % 1.0 < 0.04 or (v * 3) % 1.0 < 0.05
        col = tuple(c * (0.88 + grain * 0.24) for c in col)
        if panel:
            col = _blend3(col, (70, 74, 82), 0.8)
        height = grain * 0.2 - (0.6 if panel else 0.0)
        rough, metal = 153.0, 64.0
    elif name == "path":
        col = tuple(c * (0.85 + grain * 0.3) + speckle * 10 for c in col)
        height = grain * 0.35 + speckle * 0.15
        rough = 240.0
    elif name == "trim":
        # Cut-stone trim: fine grain, tooling lines, drip stain.
        tool = 0.5 + 0.5 * math.sin(u * 40 * 2 * math.pi)
        col = tuple(c * (0.88 + grain * 0.22 + tool * 0.05)
                    for c in col)
        col = _blend3(col, (70, 66, 60),
                      _clamp01((n2(u, v) - 0.62) / 0.15) * 0.4)
        height = grain * 0.25
        rough = 209.0
    elif name.startswith("awning"):
        # Striped canvas: alternating bands + seam + sag shading.
        band = int(u * 6) % 2
        seam = (u * 6) % 1.0 < 0.06
        col = tuple(c * (0.50 + band * 0.72 + grain * 0.34
                         + fine * 0.14 + speckle * 0.06)
                    for c in col)
        if band:
            col = _blend3(col, (214, 200, 178), 0.72)
        if seam:
            col = _blend3(col, (40, 34, 32), 0.7)
        height = band * 0.15 - (0.4 if seam else 0.0)
        rough = 224.0
    elif name == "signage":
        # Sign band: dark cabinet, lit letter-block rows (abstract
        # blocks, no real business names), border tube glow.
        border = u < 0.04 or u > 0.96 or v < 0.08 or v > 0.92
        cell = int(u * 14)
        letter = 0.30 < v < 0.72 and (u * 14) % 1.0 > 0.22 and \
            _hash_lattice(cell, 7, 0x516E) > 0.28
        col = tuple(c * (0.8 + grain * 0.3) for c in col)
        if letter:
            col = (232, 196, 140)
        if border:
            col = (120, 84, 44)
        height = 0.3 if letter or border else 0.0
        rough = 115.0
        emissive = (255, 255, 255) if letter else \
            (150, 150, 150) if border else (24, 24, 24)
    elif name.startswith("neon-"):
        # Neon sign cabinet: near-black box, bright border tube
        # and abstract tube-glyph letter blocks (segment bars
        # hashed per cell -- no real business names). Maps are
        # greyscale and shared by all six colours; the tint and
        # >1 intensity live in emissiveFactor, so letter texels
        # land at ~3x and clear the bloom threshold.
        border = u < 0.025 or u > 0.975 or v < 0.07 or v > 0.93
        cell = int(u * 12)
        cu, cv = (u * 12) % 1.0, (v - 0.24) / 0.52
        bits = int(_hash_lattice(cell, 11, 0x9E04) * 127)
        letter = False
        if 0.0 <= cv <= 1.0 and 0.18 < cu < 0.82:
            bar_x = cu < 0.34 or cu > 0.66
            bar_y = cv < 0.16 or cv > 0.84 or abs(cv - 0.5) < 0.09
            seg = (0 if cv < 0.5 else 1) + (0 if cu < 0.5 else 2)
            letter = (bar_x and (bits >> seg) & 1) or \
                (bar_y and (bits >> (4 + (0 if cv < 0.33 else
                                          1 if cv < 0.66 else 2))) & 1)
        col = (20 + grain * 10, 22 + grain * 10, 30 + grain * 12)
        glow = 26.0
        if border:
            col, glow = (210, 215, 225), 190.0
        if letter:
            col, glow = (245, 248, 255), 255.0
        height = 0.35 if letter or border else 0.0
        rough = 115.0
        emissive = (glow, glow, glow)
    elif name.startswith("shop-glass-"):
        # Lit shop interior behind glazing (one bay per tile,
        # v=0 is the top of the glass): warm back wall, hanging
        # lamps, shelf rows with product blocks, counter and
        # silhouettes, poster/menu boards. Three layout variants
        # (diner / boutique / grocery) by suffix.
        var = int(name[-1])
        back = _blend3((196, 138, 82), (120, 76, 44), v)
        col = tuple(c * (0.82 + grain * 0.30) for c in back)
        glow = 150.0 - v * 55.0
        # Shelf rows: uprights + product blocks.
        rows = (0.34, 0.52, 0.70) if var != 1 else (0.40, 0.62)
        for ri, ry in enumerate(rows):
            if abs(v - ry) < 0.018:
                col, glow = (58, 42, 32), 40.0  # shelf board
            if ry - 0.13 < v < ry - 0.02:
                blk = int(u * 18)
                if (u * 18) % 1.0 > 0.16 and \
                        _hash_lattice(blk, ri * 7 + var, 0x5409) > 0.30:
                    vary = _hash_lattice(blk, ri + var * 3, 0xB10C)
                    col = _blend3((150, 96, 58), (216, 176, 120), vary)
                    glow = 95.0 + vary * 55.0
        if var == 2:  # grocery fridge doors: bright verticals
            if (u * 5) % 1.0 < 0.07 and 0.25 < v < 0.82:
                col, glow = (196, 214, 208), 185.0
        if var == 0 and 0.08 < u < 0.42 and 0.14 < v < 0.30:
            col, glow = (52, 44, 40), 55.0  # menu board
            if (v * 40) % 1.0 < 0.35 and (u * 30) % 1.0 > 0.3:
                col, glow = (228, 214, 190), 170.0  # chalk lines
        if var == 1 and 0.62 < u < 0.88 and 0.16 < v < 0.52:
            col, glow = (172, 96, 84), 120.0  # poster
            if (u - 0.75) ** 2 / 0.006 + (v - 0.30) ** 2 / 0.012 < 1.0:
                col, glow = (238, 220, 196), 190.0
        # Hanging lamps: bright discs + shade, top of bay.
        for lx in (0.22, 0.55, 0.85):
            d2 = (u - lx) ** 2 / 0.004 + (v - 0.16) ** 2 / 0.006
            if d2 < 1.0:
                col, glow = (255, 240, 210), 255.0
            elif d2 < 2.6 and v < 0.16:
                col, glow = (66, 50, 40), 45.0  # shade
        # Counter + floor + silhouettes along the bottom.
        if v > 0.80:
            col, glow = (74, 54, 40), 52.0
        if v > 0.93:
            col, glow = (44, 36, 32), 30.0
        person = (u - 0.36) ** 2 / 0.0022 + (v - 0.66) ** 2 / 0.030 < 1.0
        plant = (u - 0.90) ** 2 / 0.003 + (v - 0.76) ** 2 / 0.014 < 1.0
        if person or plant:
            col, glow = (34, 28, 26), 22.0
        # Glass frame / transom / reflection streak.
        if u < 0.02 or u > 0.98 or v < 0.03 or v > 0.97 or \
                abs(v - 0.24) < 0.012:
            col, glow = (36, 38, 44), 8.0
        shine = _clamp01(1.0 - abs((u + v * 0.55) % 0.7 - 0.35) * 7.0)
        col = tuple(min(255, c + shine * 26) for c in col)
        height = 0.05
        rough, metal = 64.0, 40.0
        emissive = (glow, glow, glow)
    elif name.startswith("spill-"):
        # Radial light pool: white falloff in RGB + alpha, tint
        # in the factors. Slight speckle dither so the pool
        # reads as wet-asphalt scatter, not a decal disc.
        r = math.hypot(u - 0.5, v - 0.5) * 2.0
        fall = _clamp01(1.0 - r) ** 1.7
        level = 255.0 * fall * (0.94 + speckle * 0.06)
        col = (level, level, level)
        alpha = 255.0 * fall
        height = 0.0
        rough = 255.0
        emissive = (level, level, level)
    elif name == "biz-sign":
        # Real atlas is per-cell (build_sign_atlases); this
        # procedural stand-in only serves texture_report().
        col = (16, 16, 24)
        height = 0.1
        rough = 115.0
        emissive = (40, 40, 48)
    elif name in ("prop-red", "prop-green"):
        # Painted cast metal: chips, rust bleed, worn highlights.
        chip = _clamp01((n2(u, v) - 0.66) / 0.12)
        col = tuple(c * (0.82 + grain * 0.34) for c in col)
        col = _blend3(col, (96, 62, 40), chip * 0.65)
        height = grain * 0.3 - chip * 0.4
        rough = _lerp(140.0, 215.0, chip)
        metal = _lerp(64.0, 20.0, chip)
    return col, height, rough, metal, emissive, alpha


_MAPS_CACHE = {}


def material_maps(name, size=None):
    """{base, normal, mr, emissive?} -> (png_name, png_bytes,
    size) plus raw roughness stats for tests/report. Cached:
    every cell embeds byte-identical maps for a material."""
    if size is None:
        size = TEX_SIZE[name]
    if (name, size) in _MAPS_CACHE:
        return _MAPS_CACHE[(name, size)]
    # Neon/spill families bake ONE shared map set (greyscale /
    # radial); colour is in the material factors, so write_glb
    # dedups the PNG bytes across tints within a cell.
    family = name
    for prefix in ("neon-", "spill-"):
        if name.startswith(prefix):
            family = next(m for m, *_r in MATERIALS
                          if m.startswith(prefix))
    seed = 0x5EED + MAT[family] * 0x1F3D
    n1 = _Noise(seed, 4)
    n2 = _Noise(seed ^ 0x9E37, 8)
    n3 = _Noise(seed ^ 0x51F7, 3)
    albedo = bytearray(size * size * 4)
    height = [0.0] * (size * size)
    rough = [0.0] * (size * size)
    metal = [0.0] * (size * size)
    emissive = bytearray(size * size * 4)
    has_emissive = False
    for y in range(size):
        v = y / size
        for x in range(size):
            u = x / size
            speckle = _hash_lattice(x, y, seed ^ 0x59EC)
            col, hgt, rgh, met, emi, alp = _surface_pixel(
                name, u, v, n1, n2, n3, speckle)
            i = (y * size + x) * 4
            albedo[i] = max(0, min(255, int(col[0])))
            albedo[i + 1] = max(0, min(255, int(col[1])))
            albedo[i + 2] = max(0, min(255, int(col[2])))
            albedo[i + 3] = max(0, min(255, int(alp)))
            height[y * size + x] = hgt
            rough[y * size + x] = rgh
            metal[y * size + x] = met
            if emi is not None:
                has_emissive = True
                emissive[i] = max(0, min(255, int(emi[0])))
                emissive[i + 1] = max(0, min(255, int(emi[1])))
                emissive[i + 2] = max(0, min(255, int(emi[2])))
                # Spill: emissive alpha = base alpha so the two
                # PNGs are byte-identical and dedup to one image.
                emissive[i + 3] = max(0, min(255, int(alp))) \
                    if name.startswith("spill-") else 255
    half = max(32, size // 2)
    step = size // half
    h_half = [0.0] * (half * half)
    mr = bytearray(half * half * 4)
    for y in range(half):
        for x in range(half):
            vals = [height[(y * step + dy) * size + x * step + dx]
                    for dy in range(step) for dx in range(step)]
            h_half[y * half + x] = sum(vals) / len(vals)
            # Puddle mask wins the downsample (min roughness),
            # metallic averages.
            rvals = [rough[(y * step + dy) * size + x * step + dx]
                     for dy in range(step) for dx in range(step)]
            mvals = [metal[(y * step + dy) * size + x * step + dx]
                     for dy in range(step) for dx in range(step)]
            i = (y * half + x) * 4
            mr[i] = 0
            mr[i + 1] = max(0, min(255, int(min(rvals))))
            mr[i + 2] = max(0, min(255, int(sum(mvals) / len(mvals))))
            mr[i + 3] = 255
    maps = {
        "base": ("hartford-%s.png" % name,
                 _png_encode(size, size, bytes(albedo),
                             6 if name.startswith("spill-") else 18),
                 size),
        "normal": ("hartford-%s-normal.png" % name,
                   _normal_png(h_half, half, half, 1.6,
                               "hartford-%s-normal.png" % name), half),
        "mr": ("hartford-%s-mr.png" % name,
               _png_encode(half, half, bytes(mr), 4), half),
        "rough_min": min(rough),
        "rough_max": max(rough),
        "rough_mean": sum(rough) / len(rough),
        "puddle_frac": sum(1 for r in rough if r < 30) / len(rough),
    }
    if has_emissive:
        maps["emissive"] = ("hartford-%s-lit.png" % name,
                            _png_encode(size, size, bytes(emissive),
                                        6 if name.startswith("spill-")
                                        else 10),
                            size)
    _MAPS_CACHE[(name, size)] = maps
    return maps



def hash01(*vals):
    h = 2166136261
    for v in vals:
        h = ((h ^ (int(v * 10) & 0xFFFFFFFF)) * 16777619) & 0xFFFFFFFF
    return (h % 10000) / 10000.0


def processed_grid(grid):
    """USGS NED bare-earth grid (65x65, ~40 m): buildings and
    bridges are already removed by USGS, so only a light
    3x3 median (outliers) + 3x3 blur (bilinear facets) is
    applied. The old SRTM surface model sampled downtown
    towers (Main St 32-37 m, above the Capitol terrace) and
    was replaced 2026-12-30; NED gives Main St ~17 m,
    Capitol ~25 m, riverfront ~7 m. Labelled in-game."""
    v = [row[:] for row in grid["values_m"]]
    ny, nx = len(v), len(v[0])
    med = [[0.0] * nx for _ in range(ny)]
    for y in range(ny):
        for x in range(nx):
            vals = sorted(
                v[min(max(y + dy, 0), ny - 1)][min(max(x + dx, 0), nx - 1)]
                for dy in range(-1, 2) for dx in range(-1, 2))
            med[y][x] = vals[len(vals) // 2]
    out = [[0.0] * nx for _ in range(ny)]
    for y in range(ny):
        for x in range(nx):
            vals = [med[min(max(y + dy, 0), ny - 1)][min(max(x + dx, 0), nx - 1)]
                    for dy in range(-1, 2) for dx in range(-1, 2)]
            out[y][x] = round(sum(vals) / len(vals), 2)
    return {**grid, "values_m": out,
            "processed": "3x3 median + 3x3 blur over USGS NED bare-earth"}


class Elev:
    def __init__(self, grid):
        self.g = grid
        self.v = grid["values_m"]

    def at(self, x, z):
        g = self.g
        fx = (x - g["x_min"]) / (g["x_max"] - g["x_min"]) * (g["nx"] - 1)
        fz = (z - g["z_min"]) / (g["z_max"] - g["z_min"]) * (g["ny"] - 1)
        fx = min(max(fx, 0.0), g["nx"] - 1.001)
        fz = min(max(fz, 0.0), g["ny"] - 1.001)
        ix, iz = int(fx), int(fz)
        tx, tz = fx - ix, fz - iz
        a = self.v[iz][ix] * (1 - tx) + self.v[iz][ix + 1] * tx
        b = self.v[iz + 1][ix] * (1 - tx) + self.v[iz + 1][ix + 1] * tx
        return a * (1 - tz) + b * tz - Y0


def _deck_target(road):
    """(target offset m above terrain, anchor weight) from OSM
    vertical tags. Layer 1 = one deck over the street (~7 m
    clearance), each further layer +6.5 m (stacked
    interchange), capped. Motorway/trunk mainline through the
    clip is the I-84/I-91/CT-2 viaduct even where OSM omits
    layer/bridge. Links are free: the solver grades them
    between the deck and street they connect (the ramps).
    Tunnels stay at terrain (covered/depressed mainline,
    labelled in-game)."""
    if road.get("tunnel"):
        return 0.0, 4.0
    layer = road.get("layer", 0)
    if layer >= 1:
        return min(7.0 + (layer - 1) * 6.5, 22.0), 3.0
    if road["c"] in ("motorway", "trunk"):
        return 7.0, 3.0
    if road.get("bridge"):
        return 7.0, 1.2
    if road["c"] in ("motorway_link", "trunk_link"):
        return 0.0, 0.0
    return 0.0, 4.0


def deck_offsets(data):
    """Solve per-vertex deck offset (m above terrain) for
    every road: harmonic relaxation over the road graph
    (vertices merged at 1 m, edge stiffness 30/length, SOR
    1.7) between anchored targets. Mainline plateaus at its
    layer height, ramps grade smoothly, bridge decks taper
    into their approaches — no 7 m cliffs at way joins, and
    streets under the viaduct stay at 0 (correct vertical
    separation). Deterministic; ~100 sweeps on Hartford.
    Returns (offsets per road, stats dict)."""
    node_id = {}
    nodes = []

    def nid(p):
        k = (round(p[0]), round(p[1]))
        if k not in node_id:
            node_id[k] = len(nodes)
            nodes.append(k)
        return node_id[k]

    road_nodes = [[nid(p) for p in r["p"]] for r in data["roads"]]
    anchor_w = [0.0] * len(nodes)
    anchor_v = [0.0] * len(nodes)
    edges = [[] for _ in nodes]
    for road, ns in zip(data["roads"], road_nodes):
        tv, tw = _deck_target(road)
        for n in ns:
            anchor_w[n] += tw
            anchor_v[n] += tw * tv
        for (a, b), (pa, pb) in zip(zip(ns, ns[1:]),
                                    zip(road["p"], road["p"][1:])):
            ln = max(math.hypot(pb[0] - pa[0], pb[1] - pa[1]), 1.0)
            w = 30.0 / ln
            edges[a].append((b, w))
            edges[b].append((a, w))
    val = [anchor_v[i] / anchor_w[i] if anchor_w[i] else 0.0
           for i in range(len(nodes))]
    for _ in range(400):
        delta = 0.0
        for i in range(len(nodes)):
            num, den = anchor_v[i], anchor_w[i]
            for j, w in edges[i]:
                num += w * val[j]
                den += w
            if den:
                nv = val[i] + 1.7 * (num / den - val[i])
                delta = max(delta, abs(nv - val[i]))
                val[i] = nv
        if delta < 1e-4:
            break
    offsets = [[round(max(val[n], 0.0), 2) for n in ns]
               for ns in road_nodes]
    elevated_m = 0.0
    max_grade = 0.0
    for road, offs in zip(data["roads"], offsets):
        for (pa, pb), (oa, ob) in zip(zip(road["p"], road["p"][1:]),
                                      zip(offs, offs[1:])):
            ln = math.hypot(pb[0] - pa[0], pb[1] - pa[1])
            if max(oa, ob) > 2.2:
                elevated_m += ln
            if ln > 5 and road["c"] not in ("footway", "path",
                                            "steps", "cycleway"):
                max_grade = max(max_grade, abs(ob - oa) / ln)
    stats = {"elevatedKm": round(elevated_m / 1000.0, 2),
             "deckMaxM": round(max(val), 2) if val else 0.0,
             "deckMaxGrade": round(max_grade, 3)}
    return offsets, stats


class Chunk:
    """Triangles grouped by material: mat -> (positions, normals, uvs, indices)."""

    def __init__(self):
        self.groups = {}
        self.sign_atlas = None  # (png_name, png_bytes) Wave 4

    def _g(self, mat):
        return self.groups.setdefault(mat, ([], [], [], [], {}))

    @staticmethod
    def _world_uv(mat, p, normal):
        """World-scale UVs: one texture tile per UV_SCALE[mat]
        metres, projected on the surface's dominant plane, so
        texel density is identical in every cell. Horizontal
        surfaces use (x, z); walls use (distance along the
        wall, height)."""
        scale = UV_SCALE[mat]
        if abs(normal[1]) > 0.65:
            return (p[0] / scale, p[2] / scale)
        tx, tz = -normal[2], normal[0]
        ln = math.hypot(tx, tz)
        if ln < 1e-6:
            return (p[0] / scale, p[1] / scale)
        return ((p[0] * tx + p[2] * tz) / ln / scale, p[1] / scale)

    def _vert(self, mat, p, normal, uv=None):
        pos, nor, uvs, idx, cache = self._g(mat)
        if uv is None:
            uv = self._world_uv(mat, p, normal)
        key = (round(p[0], 2), round(p[1], 2), round(p[2], 2),
               round(normal[0], 2), round(normal[1], 2), round(normal[2], 2),
               round(uv[0], 3), round(uv[1], 3))
        hit = cache.get(key)
        if hit is not None:
            return hit
        pos.extend(p)
        nor.extend(normal)
        uvs.extend(uv)
        cache[key] = len(pos) // 3 - 1
        return cache[key]

    @staticmethod
    def _normal(a, b, c):
        ux, uy, uz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
        vx, vy, vz = c[0] - a[0], c[1] - a[1], c[2] - a[2]
        nx, ny, nz = uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx
        ln = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
        return (nx / ln, ny / ln, nz / ln)

    @staticmethod
    def _clipped(*pts):
        mx = sum(p[0] for p in pts) / len(pts)
        mz = sum(p[2] for p in pts) / len(pts)
        return not (CLIP[0] <= mx <= CLIP[2] and CLIP[1] <= mz <= CLIP[3])

    def tri(self, mat, a, b, c, normal=None, uvs=None):
        if self._clipped(a, b, c):
            return
        if normal is None:
            normal = self._normal(a, b, c)
        idx = self._g(mat)[3]
        pts = (a, b, c)
        idx.extend(tuple(
            self._vert(mat, pts[i], normal, uvs[i] if uvs else None)
            for i in range(3)))

    def quad(self, mat, a, b, c, d, normal=None, uvs=None):
        # a-b-c-d around the perimeter, shared vertices
        if self._clipped(a, b, c, d):
            return
        if normal is None:
            normal = self._normal(a, b, c)
        idx = self._g(mat)[3]
        pts = (a, b, c, d)
        ia, ib, ic, idd = tuple(
            self._vert(mat, pts[i], normal, uvs[i] if uvs else None)
            for i in range(4))
        idx.extend((ia, ib, ic, ia, ic, idd))

    def box(self, mat, cx, cy, cz, sx, sy, sz, rot=0.0):
        cs, sn = math.cos(rot), math.sin(rot)
        corners = []
        for dx, dy, dz in [(-1, -1, -1), (1, -1, -1), (1, -1, 1), (-1, -1, 1),
                           (-1, 1, -1), (1, 1, -1), (1, 1, 1), (-1, 1, 1)]:
            lx, lz = dx * sx / 2, dz * sz / 2
            corners.append((cx + lx * cs + lz * sn, cy + dy * sy / 2,
                            cz - lx * sn + lz * cs))
        faces = [(0, 1, 2, 3), (4, 7, 6, 5), (0, 4, 5, 1),
                 (1, 5, 6, 2), (2, 6, 7, 3), (3, 7, 4, 0)]
        for f in faces:
            self.quad(mat, *[corners[i] for i in f])

    def tris(self):
        return sum(len(g[3]) // 3 for g in self.groups.values())

    def verts(self):
        return sum(len(g[0]) // 3 for g in self.groups.values())


def signed_area(poly):
    return sum(poly[i][0] * poly[(i + 1) % len(poly)][1]
               - poly[(i + 1) % len(poly)][0] * poly[i][1]
               for i in range(len(poly))) / 2.0


def earcut(poly):
    """Triangulate a simple polygon [(x,z),...] -> index triples.
    Returns [] for degenerate input. Winding-agnostic."""
    pts = [(float(x), float(z)) for x, z in poly]
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts.pop()
    # Drop consecutive duplicates.
    pts = [p for i, p in enumerate(pts) if i == 0 or p != pts[i - 1]]
    if len(pts) < 3:
        return [], pts
    idx = list(range(len(pts)))
    if signed_area(pts) < 0:
        idx.reverse()

    def cross(a, b, c):
        return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

    def in_tri(p, a, b, c):
        return cross(a, b, p) >= -1e-9 and cross(b, c, p) >= -1e-9 \
            and cross(c, a, p) >= -1e-9

    out = []
    guard = 0
    while len(idx) > 3 and guard < 20000:
        guard += 1
        clipped = False
        for i in range(len(idx)):
            ia, ib, ic = idx[i - 1], idx[i], idx[(i + 1) % len(idx)]
            a, b, c = pts[ia], pts[ib], pts[ic]
            if cross(a, b, c) <= 1e-9:
                continue
            if any(in_tri(pts[j], a, b, c) for j in idx
                   if j not in (ia, ib, ic)):
                continue
            out.append((ia, ib, ic))
            idx.pop(i)
            clipped = True
            break
        if not clipped:
            break
    if len(idx) == 3:
        out.append(tuple(idx))
    elif len(idx) > 3:  # fallback fan (concave leftovers)
        for i in range(1, len(idx) - 1):
            out.append((idx[0], idx[i], idx[i + 1]))
    return out, pts


def cell_of(x, z):
    return (math.floor(x / CELL), math.floor(z / CELL))


# ---------------------------------------------------------------------
# City-twin cook (2026-12-29): per-type procedural facades,
# landmark massing at documented heights, park trees/paths,
# bridge structure, LOD1 massing twins. Deterministic: every
# choice is a seeded hash of stable inputs (footprint centroid,
# building type, grid cell) -- no random module, no wall clock.
# Generic over the cooked-city schema (city-twin/): another city
# supplies its own <city>.json + landmark overrides and reuses
# this cook unchanged.
# ---------------------------------------------------------------------

# Documented architectural heights (metres) overriding OSM tags
# that are wrong/partial for these landmarks. Sources are cited
# in city-twin/cities/hartford.json; silhouettes are original
# procedural massing, not surveyed models.
LANDMARK_HEIGHTS = {
    "Travelers Tower": 161.0,          # 527 ft, tapered tiers
    "Connecticut State Capitol": 87.0,  # 287 ft incl. dome/cupola
    "City Place I": 164.0,             # 537 ft (OSM tag 179 = antenna)
    "PeoplesBank Arena": 26.0,         # arena massing (approx.)
}

# Per-type facade recipe: palette (seed picks within the type's
# own palette, never across types), floor height, window column
# spacing, lit ratio at night, window size, tone. Types not
# listed fall back by height (see facade_for).
#   wall palette, floor_m, col_m, lit, win_w, win_h, tone
FACADE_BY_TYPE = {
    "office":      (["wall-glass", "wall-dark", "wall-concrete"], 3.6, 3.0, 0.58, 1.9, 2.2, "cool"),
    "commercial":  (["wall-stone", "wall-sand", "wall-concrete"], 3.4, 3.6, 0.54, 2.0, 2.0, "warm"),
    "retail":      (["wall-brick", "wall-stone"], 3.4, 3.6, 0.62, 2.2, 2.2, "warm"),
    "apartments":  (["wall-brick", "wall-stone", "wall-sand"], 3.1, 3.4, 0.62, 1.4, 1.7, "warm"),
    "house":       (["wall-sand", "wall-white", "wall-brick"], 2.9, 3.8, 0.56, 1.2, 1.5, "warm"),
    "semidetached_house": (["wall-sand", "wall-white"], 2.9, 3.8, 0.50, 1.2, 1.5, "warm"),
    "church":     (["wall-stone", "wall-sand"], 6.0, 5.0, 0.30, 1.6, 3.6, "warm"),
    "civic":      (["marble", "wall-stone"], 4.2, 2.6, 0.35, 1.2, 2.8, "warm"),
    "public":     (["wall-stone", "wall-concrete"], 4.0, 3.2, 0.40, 1.5, 2.4, "warm"),
    "hotel":      (["wall-concrete", "wall-dark", "wall-stone"], 3.2, 3.2, 0.68, 1.6, 1.9, "warm"),
    "hospital":   (["wall-white", "wall-concrete"], 3.6, 3.4, 0.50, 1.7, 2.0, "cool"),
    "school":     (["wall-brick", "wall-sand"], 3.6, 3.6, 0.35, 1.8, 2.2, "warm"),
    "university": (["wall-brick", "wall-stone"], 3.6, 3.6, 0.40, 1.7, 2.2, "warm"),
    "college":    (["wall-brick", "wall-stone"], 3.6, 3.6, 0.40, 1.7, 2.2, "warm"),
    "industrial": (["wall-dark", "wall-concrete"], 4.5, 6.0, 0.20, 3.0, 2.4, "cool"),
    "train_station": (["wall-stone", "wall-brick"], 5.0, 4.0, 0.45, 2.0, 3.0, "warm"),
    "parking":    (["wall-concrete"], 3.0, 4.0, 0.0, 0.0, 0.0, "cool"),  # open decks
    "stadium":    (["arena-panel"], 4.0, 4.0, 0.0, 0.0, 0.0, "cool"),   # arena massing
}
NO_WINDOW_TYPES = {"roof", "shed", "garage", "service", "boathouse",
                   "deck", "bridge", "skybridge", "construction"}


def facade_for(b, height, seed):
    """(wall, floor_m, col_m, lit, win_w, win_h, tone, label).
    Deterministic per building: palette choice is seeded by the
    footprint, recipe by OSM building type (height fallback for
    the 882 building=yes footprints)."""
    t = b.get("t") or "yes"
    if t in NO_WINDOW_TYPES:
        return ("wall-concrete" if t != "roof" else "roof",
                3.2, 4.0, 0.0, 0.0, 0.0, "cool", t + ":no-windows")
    if t in FACADE_BY_TYPE:
        palette, fl, col, lit, ww, wh, tone = FACADE_BY_TYPE[t]
        if t == "office" and height > 45:
            palette = ["wall-glass", "wall-dark"]
        wall = palette[int(seed * len(palette)) % len(palette)]
        return (wall, fl, col, lit, ww, wh, tone, t)
    # building=yes / unknown: height-banded downtown recipe.
    if height > 45:
        palette, label = ["wall-glass", "wall-dark", "wall-slate"], "yes:tower"
        return (palette[int(seed * 3) % 3], 3.6, 3.0, 0.57, 1.9, 2.2, "cool", label)
    if height > 18:
        palette = ["wall-concrete", "wall-brick", "wall-stone", "wall-slate"]
        return (palette[int(seed * 4) % 4], 3.3, 3.4, 0.58, 1.6, 1.9, "warm", "yes:midrise")
    palette = ["wall-brick", "wall-sand", "wall-white", "wall-concrete"]
    return (palette[int(seed * 4) % 4], 3.1, 3.6, 0.58, 1.4, 1.7, "warm", "yes:lowrise")


def _point_in_poly(x, z, poly):
    inside = False
    n = len(poly)
    for i in range(n):
        x0, z0 = poly[i]
        x1, z1 = poly[(i + 1) % n]
        if (z0 > z) != (z1 > z):
            if x < (x1 - x0) * (z - z0) / (z1 - z0) + x0:
                inside = not inside
    return inside


def _poly_area(poly):
    return abs(signed_area(poly))



# ---------------------------------------------------------------------
# Real-name business + highway guide signs (Wave 4, 2026-12-30).
# Kevon: "use the info from the map data to populate the signs
# with actual businesses." hartford.json now carries `pois`
# (named OSM amenity/shop/leisure/tourism/office/craft/healthcare)
# and `guides` (OSM destination/destination:ref/junction:ref on
# motorway/trunk ramps) from city-twin/fetch-signs.py. The cook
# bakes one sign-texture atlas per streaming cell (1024x1024,
# 512x64 business tiles, 512x192 guide tiles) and places fascia +
# blade text signs at the real POI locations facing the nearest
# street, plus green guide panels beside the ramps facing
# traffic. Names are plain text in original Sevyn styling --
# no logos, brand colours or trade dress. Map data ODbL 1.0,
# attribution in the runtime data and in-game.
# ---------------------------------------------------------------------

# 5x7 bitmap font, same glyphs as the engine sign generator
# (sevyn-game-engine underground_models::glyph).
SIGN_GLYPHS = {
    "A": (0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11),
    "B": (0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E),
    "C": (0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E),
    "D": (0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C),
    "E": (0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F),
    "F": (0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10),
    "G": (0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F),
    "H": (0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11),
    "I": (0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E),
    "J": (0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C),
    "K": (0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11),
    "L": (0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F),
    "M": (0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11),
    "N": (0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11),
    "O": (0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E),
    "P": (0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10),
    "Q": (0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D),
    "R": (0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11),
    "S": (0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E),
    "T": (0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04),
    "U": (0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E),
    "V": (0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04),
    "W": (0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11),
    "X": (0x11, 0x0A, 0x04, 0x04, 0x04, 0x0A, 0x11),
    "Y": (0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04),
    "Z": (0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F),
    "0": (0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E),
    "1": (0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E),
    "2": (0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F),
    "3": (0x0E, 0x11, 0x01, 0x06, 0x01, 0x11, 0x0E),
    "4": (0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02),
    "5": (0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E),
    "6": (0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E),
    "7": (0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08),
    "8": (0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E),
    "9": (0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C),
    "'": (0x04, 0x04, 0x08, 0, 0, 0, 0),
    "&": (0x0C, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0D),
    ".": (0, 0, 0, 0, 0, 0x0C, 0x0C),
    ",": (0, 0, 0, 0, 0x0C, 0x04, 0x08),
    "-": (0, 0, 0, 0x1F, 0, 0, 0),
    "/": (0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10),
    "(": (0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02),
    ")": (0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08),
    ":": (0, 0x0C, 0x0C, 0, 0x0C, 0x0C, 0),
    "+": (0, 0x04, 0x04, 0x1F, 0x04, 0x04, 0),
    "!": (0x04, 0x04, 0x04, 0x04, 0x04, 0, 0x04),
    "?": (0x0E, 0x11, 0x01, 0x06, 0x04, 0, 0x04),
}
SIGN_NEON_RGB = [(255, 92, 168), (92, 225, 255), (255, 176, 64),
                 (52, 255, 170), (167, 139, 250), (255, 110, 64)]
SIGN_WARM = (255, 214, 150)   # civic / worship / education
SIGN_COOL = (190, 222, 255)   # banks / offices
SIGN_GUIDE_BG = (8, 74, 44)   # highway green (generic MUTCD)
SIGN_GUIDE_FG = (245, 248, 245)
SIGN_CABINET = (10, 10, 16)
ATLAS_W = ATLAS_H = 1024
TILE_W, TILE_H, GUIDE_TILE_H = 512, 64, 192


def _sign_clean(text):
    return "".join(c if c.upper() in SIGN_GLYPHS or c == " " else " "
                   for c in text.upper()).strip()


def sign_name_lines(name):
    """Wrap a business name to at most two sign lines."""
    text = _sign_clean(name)
    if len(text) <= 26:
        return [text]
    words, lines, cur = text.split(), [], ""
    for word in words:
        trial = (cur + " " + word).strip()
        if len(trial) <= 34 or not cur:
            cur = trial
        else:
            lines.append(cur)
            cur = word
    if cur:
        lines.append(cur)
    if len(lines) > 2:
        lines = [lines[0], " ".join(lines[1:])[:32] + ".."]
    return [line[:36] for line in lines]


def sign_color(kind, x, z):
    """Original styling by category -- never the business's own
    brand colour. Food/shops/entertainment get hashed neon;
    institutions get a warm fascia; banks/offices cool white."""
    cat = kind.split(":", 1)[-1]
    if cat in ("bank",) or kind.startswith("office:"):
        return SIGN_COOL
    if cat in ("place_of_worship", "school", "university", "college",
               "library", "post_office", "police", "fire_station",
               "hospital", "clinic", "courthouse", "townhall",
               "social_facility", "social_centre", "museum"):
        return SIGN_WARM
    return SIGN_NEON_RGB[int(hash01(x * 1.7, z * 2.3) * 6) % 6]


def _png_encode_fast(w, h, rgba):
    """Filter-0 PNG for the flat-colour sign atlas: the scored
    filter search in _png_encode is O(pixels x filters) in
    Python and far too slow at 1024x1024; deflate alone crushes
    flat tiles. Deterministic for a given zlib."""
    stride = w * 4
    raw = b"".join(b"\x00" + bytes(rgba[y * stride:(y + 1) * stride])
                   for y in range(h))

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b""))


def _draw_sign_tile(rgba, tx, ty, tw, th, lines, fg, bg, align="center"):
    def px(x, y, col):
        if 0 <= x < ATLAS_W and 0 <= y < ATLAS_H:
            i = (y * ATLAS_W + x) * 4
            rgba[i:i + 4] = bytes((col[0], col[1], col[2], 255))

    for y in range(ty, ty + th):
        base = (y * ATLAS_W + tx) * 4
        row = bytes((bg[0], bg[1], bg[2], 255)) * tw
        rgba[base:base + tw * 4] = row
    # Border tube, dimmed foreground.
    border = tuple(int(c * 0.55) + 18 for c in fg)
    for x in range(tx + 2, tx + tw - 2):
        px(x, ty + 2, border)
        px(x, ty + th - 3, border)
    for y in range(ty + 2, ty + th - 2):
        px(tx + 2, y, border)
        px(tx + tw - 3, y, border)
    cols = max(len(line) for line in lines)
    # Largest integer scale that fits width and height.
    scale = 3
    while scale > 1 and (cols * 6 * scale > tw - 36
                         or len(lines) * 9 * scale > th - 10):
        scale -= 1
    line_h = 9 * scale
    y0 = ty + (th - len(lines) * line_h) // 2 + scale
    dim = tuple(int(c * 0.30) + bg[i] // 2 for i, c in enumerate(fg))

    def draw_text(col, ox, oy):
        for li, line in enumerate(lines):
            text_w = len(line) * 6 * scale - scale
            x0 = tx + (18 if align == "left"
                       else (tw - text_w) // 2) + ox
            for ci, ch in enumerate(line):
                glyph = SIGN_GLYPHS.get(ch)
                if not glyph:
                    continue
                for gy in range(7):
                    bits = glyph[gy]
                    for gx in range(5):
                        if bits & (0x10 >> gx):
                            for dy in range(scale):
                                for dx in range(scale):
                                    px(x0 + ci * 6 * scale + gx * scale + dx,
                                       y0 + li * line_h + gy * scale + dy + oy,
                                       col)

    # Glow halo under the bright core (bloom picks the core up).
    for ox, oy in ((-2, 0), (2, 0), (0, -2), (0, 2)):
        draw_text(dim, ox, oy)
    draw_text(fg, 0, 0)


def guide_sign_lines(guide):
    lines = []
    if guide.get("exit"):
        lines.append("EXIT " + _sign_clean(str(guide["exit"])))
    if guide.get("ref"):
        lines.append(_sign_clean(str(guide["ref"]).replace(";", " / ")))
    lines.extend(_sign_clean(d) for d in guide.get("dest", [])[:3])
    return [line for line in lines if line] or ["EXIT"]


def build_sign_atlases(data):
    """Per-cell sign atlas: {cell: {"png": (name, bytes),
    "tiles": {sign_id: (u0, v0, u1, v1)}, "dropped": n}}.
    Guides allocate first (taller tiles), then businesses in
    name order; a cell that overflows drops the overflow and
    counts it -- never silently."""
    def inside(x, z):
        return CLIP[0] <= x <= CLIP[2] and CLIP[1] <= z <= CLIP[3]

    per_cell = {}
    for g in data.get("guides", []):
        if inside(g["x"], g["z"]):
            per_cell.setdefault(cell_of(g["x"], g["z"]), []).append(
                ("g:" + g["osm"], GUIDE_TILE_H, guide_sign_lines(g),
                 SIGN_GUIDE_FG, SIGN_GUIDE_BG, "left"))
    for p in data.get("pois", []):
        if inside(p["x"], p["z"]):
            per_cell.setdefault(cell_of(p["x"], p["z"]), []).append(
                ("b:" + p["osm"], TILE_H, sign_name_lines(p["n"]),
                 sign_color(p["k"], p["x"], p["z"]), SIGN_CABINET,
                 "center"))
    atlases = {}
    for cell, tiles in sorted(per_cell.items()):
        rgba = bytearray(ATLAS_W * ATLAS_H * 4)
        placed, dropped = {}, 0
        # Shelf pack: two 512-wide columns, rows of TILE_H units.
        shelves = [0, 0]  # next free y per column
        for sign_id, th, lines, fg, bg, align in tiles:
            col = 0 if shelves[0] <= shelves[1] else 1
            if shelves[col] + th > ATLAS_H:
                col = 1 - col
            if shelves[col] + th > ATLAS_H:
                dropped += 1
                continue
            tx, ty = col * TILE_W, shelves[col]
            shelves[col] += th
            _draw_sign_tile(rgba, tx, ty, TILE_W, th, lines, fg, bg,
                            align)
            # Inset UVs by 2px so mip bleed never pulls the
            # neighbouring tile's text into this sign.
            placed[sign_id] = ((tx + 2) / ATLAS_W, (ty + 2) / ATLAS_H,
                               (tx + TILE_W - 2) / ATLAS_W,
                               (ty + th - 2) / ATLAS_H)
        atlases[cell] = {
            "png": ("hartford-sign-atlas-%d-%d.png" % cell,
                    _png_encode_fast(ATLAS_W, ATLAS_H, rgba)),
            "tiles": placed,
            "dropped": dropped,
        }
    return atlases



def build_chunks(data, elev, lod=0, stats=None, extra_cells=None,
                 deck=None):
    """lod 0 = full detail; lod 1 = massing twin (extrusions,
    decks, silhouettes; no windows/paint/lights/trees/parapets,
    coarse ground). Same cells, same footprints, so LOD swap
    never moves a wall."""
    detail = lod == 0
    if deck is None:
        deck, _deck_stats = deck_offsets(data)
    if stats is None:
        stats = {}
    # Ground-solid colliders [x, z, radius, topY] for everything
    # the cook bakes at street level (trees, lamps, props,
    # piers, arch legs, canopy posts): exported to the runtime
    # so a visible solid always collides. topY is the solid's
    # top in game y (integration, Wave 1+2): a car on the
    # viaduct deck must not hit the piers/street props below
    # it, and a car under the deck still hits the piers.
    # Default top is terrain + 4 m (street props); piers top
    # out at deck underside, towers/arch legs stay tall.
    # LOD1 bakes none of these (massing only beyond 380 m; the
    # cell upgrades to LOD0 long before contact range).
    stats.setdefault("colliders", [])

    def add_collider(x, z, radius, top=None):
        if detail:
            if top is None:
                top = elev.at(x, z) + 4.0
            stats["colliders"].append(
                [round(x, 1), round(z, 1), radius, round(top, 1)])
    for k in ("trees", "park_paths", "bridge_piers", "bridge_towers",
              "bridge_cables", "windows", "facades", "landmarks",
              "street_trees", "street_props", "ac_units",
              "fire_escapes", "storefronts", "crosswalks",
              "manholes", "rooftop_props", "neon_signs",
              "blade_signs", "rooftop_signs", "spill_quads",
              "business_signs", "blade_text_signs", "guide_signs",
              "business_signs_skipped", "guide_signs_skipped",
              "sign_atlas_cells", "sign_atlas_dropped",
              "sign_atlas_bytes"):
        stats.setdefault(k, {} if k in ("facades", "landmarks") else 0)
    chunks = {}

    def chunk_for(x, z):
        return chunks.setdefault(cell_of(x, z), Chunk())

    # Building AABBs (expanded) so street trees/props never
    # plant inside a footprint that fronts the road.
    bldg_grid = {}
    for b in data["buildings"]:
        xs = [p[0] for p in b["p"]]
        zs = [p[1] for p in b["p"]]
        box = (min(xs) - 1.2, min(zs) - 1.2, max(xs) + 1.2, max(zs) + 1.2)
        for gx in range(int(box[0] // 64), int(box[2] // 64) + 1):
            for gz in range(int(box[1] // 64), int(box[3] // 64) + 1):
                bldg_grid.setdefault((gx, gz), []).append(box)

    def in_building(x, z):
        for box in bldg_grid.get((int(x // 64), int(z // 64)), ()):
            if box[0] <= x <= box[2] and box[1] <= z <= box[3]:
                return True
        return False

    def canopy_blob(ch, cx, cy, cz, r, squash=0.82):
        seg = 6
        top = (cx, cy + r * squash, cz)
        bot = (cx, cy - r * squash * 0.72, cz)
        ring = []
        for s in range(seg):
            a = s / seg * 2 * math.pi
            wob = 0.86 + 0.28 * hash01(cx + s * 3.1, cz - s * 1.7)
            ring.append((cx + r * wob * math.cos(a),
                         cy + (hash01(s * 7.3, cx) - 0.5) * r * 0.3,
                         cz + r * wob * math.sin(a)))
        for s in range(seg):
            ch.tri("tree-canopy", top, ring[s], ring[(s + 1) % seg])
            ch.tri("tree-canopy", bot, ring[(s + 1) % seg], ring[s])

    def tree(ch, x, z, seed, street=False):
        y = elev.at(x, z)
        h = 4.5 + seed * 3.5
        r = 1.7 + seed * 1.3
        # Tapered trunk (two stacked boxes) + 3 branch boxes
        # reaching into the canopy blobs.
        for (ax, az) in ((0.19, 0.0), (0.0, 0.19)):
            ch.quad("tree-trunk",
                    (x - ax, y, z - az), (x + ax, y, z + az),
                    (x + ax * 0.55, y + h * 0.62, z + az * 0.55),
                    (x - ax * 0.55, y + h * 0.62, z - az * 0.55))
        if street:
            # Tree grate: dark square at the pit.
            ch.quad("pole", (x - 0.85, y + 0.16, z - 0.85),
                    (x + 0.85, y + 0.16, z - 0.85),
                    (x + 0.85, y + 0.16, z + 0.85),
                    (x - 0.85, y + 0.16, z + 0.85))
        cy = y + h * 0.66
        for k in range(2):
            a = seed * 6.28 + k * 3.14
            bx, bz = x + math.cos(a) * r * 0.58, z + math.sin(a) * r * 0.58
            canopy_blob(ch, bx, cy + (k % 2) * r * 0.35, bz, r * 0.74)
        canopy_blob(ch, x, cy + r * 0.55, z, r * 0.85)
        add_collider(x, z, 0.28, top=y + h)
        stats["trees"] += 1
        if street:
            stats["street_trees"] += 1

    # Parks + water (skip underground tunnel conduits).
    for park in data["parks"]:
        poly = park["p"]
        cxm = sum(p[0] for p in poly) / len(poly)
        czm = sum(p[1] for p in poly) / len(poly)
        ch = chunk_for(cxm, czm)
        tris, pts = earcut(poly)
        # Subdivide: raw earcut slivers ran 300 m+ long and
        # tilted/floating over terrain -- the dark-green
        # diagonal beam in Kevon's Capitol photo. Split until
        # edges < 24 m, sample elevation per vertex, up normal.
        def park_tri(a, b, c, depth=0):
            mx = max(math.hypot(a[0]-b[0], a[1]-b[1]),
                     math.hypot(b[0]-c[0], b[1]-c[1]),
                     math.hypot(c[0]-a[0], c[1]-a[1]))
            if mx > (64.0 if detail else 128.0) and depth < 6:
                ab = ((a[0]+b[0])/2, (a[1]+b[1])/2)
                bc = ((b[0]+c[0])/2, (b[1]+c[1])/2)
                ca = ((c[0]+a[0])/2, (c[1]+a[1])/2)
                park_tri(a, ab, ca, depth+1); park_tri(ab, b, bc, depth+1)
                park_tri(ca, bc, c, depth+1); park_tri(ab, bc, ca, depth+1)
                return
            tri = [(q[0], elev.at(q[0], q[1]) + 0.03, q[1]) for q in (a, b, c)]
            chunk_for((a[0]+b[0]+c[0])/3, (a[1]+b[1]+c[1])/3).tri(
                "park", tri[0], tri[2], tri[1], normal=(0, 1, 0))
        for ia, ib, ic in tris:
            park_tri(pts[ia], pts[ib], pts[ic])
        if not detail or park.get("k") in ("cemetery",):
            continue
        area = _poly_area(poly)
        name = park.get("n") or ""
        # Bushnell Park / Capitol grounds / riverfront get the
        # dense treatment; every sizeable green gets trees so no
        # park reads as a flat decal.
        hero = any(k in name for k in ("Bushnell", "Capitol", "Riverfront",
                                       "Riverside", "Great River", "Colt Park"))
        if area < 2500 and not hero:
            continue
        spacing = 18.0 if hero else 26.0
        xs = [p[0] for p in poly]
        zs = [p[1] for p in poly]
        gx = math.floor(min(xs) / spacing) * spacing
        placed = 0
        while gx <= max(xs) and placed < 420:
            gz = math.floor(min(zs) / spacing) * spacing
            while gz <= max(zs) and placed < 420:
                seed = hash01(gx * 0.37, gz * 0.53)
                x = gx + (seed - 0.5) * spacing * 0.7
                z = gz + (hash01(gz * 0.41, gx * 0.29) - 0.5) * spacing * 0.7
                if seed > 0.22 and _point_in_poly(x, z, poly):
                    tree(chunk_for(x, z), x, z, seed)
                    placed += 1
                gz += spacing
            gx += spacing
        # Park paths: spokes from the centroid to boundary
        # points (Bushnell's real paths radiate from the Arch /
        # fountain; generic parks get the same readable layout).
        if hero or area > 12000:
            step = max(1, len(poly) // 7)
            for i in range(0, len(poly), step):
                x1, z1 = poly[i]
                # Stop short of the boundary (path stays in park).
                ex, ez = cxm + (x1 - cxm) * 0.92, czm + (z1 - czm) * 0.92
                ln = math.hypot(ex - cxm, ez - czm)
                if ln < 18:
                    continue
                px, pz = -(ez - czm) / ln * 1.6, (ex - cxm) / ln * 1.6
                y0 = elev.at(cxm, czm) + 0.09
                y1 = elev.at(ex, ez) + 0.09
                chunk_for((cxm + ex) / 2, (czm + ez) / 2).quad(
                    "path",
                    (cxm - px, y0, czm - pz), (cxm + px, y0, czm + pz),
                    (ex + px, y1, ez + pz), (ex - px, y1, ez - pz))
                stats["park_paths"] += 1
    for water in data["water"]:
        if water.get("tunnel"):
            continue
        poly = water["p"]
        if not water.get("closed"):
            continue
        cxm = sum(p[0] for p in poly) / len(poly)
        czm = sum(p[1] for p in poly) / len(poly)
        ch = chunk_for(cxm, czm)
        tris, pts = earcut(poly)
        for ia, ib, ic in tris:
            tri = [(pts[k][0], 0.12, pts[k][1]) for k in (ia, ib, ic)]
            ch.tri("water", tri[0], tri[2], tri[1])

    # Street-prop helpers (scene leap, LOD0 only): hydrants,
    # litter bins, sign posts, manholes. All original low-poly
    # procedural forms, placed by seeded hash along real OSM
    # road centrelines, skipped inside building footprints.
    def hydrant(x, z):
        y = elev.at(x, z)
        ch = chunk_for(x, z)
        ch.box("prop-red", x, y + 0.32, z, 0.34, 0.64, 0.34)
        ch.box("prop-red", x, y + 0.72, z, 0.26, 0.18, 0.26)
        ch.box("trim", x, y + 0.86, z, 0.16, 0.12, 0.16)
        ch.box("prop-red", x, y + 0.45, z, 0.58, 0.2, 0.2)
        add_collider(x, z, 0.3, top=y + 0.9)
        stats["street_props"] += 1

    def litter_bin(x, z):
        y = elev.at(x, z)
        ch = chunk_for(x, z)
        ch.box("prop-green", x, y + 0.42, z, 0.52, 0.84, 0.52)
        ch.box("pole", x, y + 0.88, z, 0.58, 0.09, 0.58)
        ch.box("pole", x, y + 0.62, z + 0.27, 0.34, 0.1, 0.03)
        add_collider(x, z, 0.32, top=y + 0.9)
        stats["street_props"] += 1

    def sign_post(x, z, rot):
        y = elev.at(x, z)
        ch = chunk_for(x, z)
        ch.box("pole", x, y + 1.5, z, 0.09, 3.0, 0.09)
        neon = NEON[int(hash01(x * 1.3, z * 0.7) * 6) % 6]
        ch.box(neon, x, y + 2.75, z, 0.95, 0.62, 0.06, rot=rot)
        add_collider(x, z, 0.12, top=y + 3.0)
        stats["neon_signs"] += 1
        stats["street_props"] += 1

    def manhole(x, z):
        y = elev.at(x, z) + 0.10
        ch = chunk_for(x, z)
        seg = 8
        c = (x, y, z)
        ring = [(x + 0.42 * math.cos(s / seg * 2 * math.pi), y,
                 z + 0.42 * math.sin(s / seg * 2 * math.pi))
                for s in range(seg)]
        for s in range(seg):
            ch.tri("pole", c, ring[(s + 1) % seg], ring[s])
        stats["manholes"] += 1

    # Junction nodes (shared road endpoints) for crosswalks.
    junction_deg = {}
    for road in data["roads"]:
        if road["c"] in ("footway", "path", "cycleway", "steps",
                         "elevator"):
            continue
        for p in (road["p"][0], road["p"][-1]):
            key = (round(p[0]), round(p[1]))
            junction_deg[key] = junction_deg.get(key, 0) + 1

    # Roads: ribbons following terrain + solved deck offset,
    # subdivided to <=20 m so long segments hug slopes instead
    # of chording across them. Drivable asphalt + centre paint;
    # footways as pavement detail; steps/cycleway/path skipped
    # (labelled). Any elevated deck (viaduct, ramp, bridge)
    # gets parapets + paired piers; long river spans also
    # towers + cable stays (procedural, labelled).
    for road, offs in zip(data["roads"], deck):
        cls = road["c"]
        if cls in ("steps", "cycleway", "path", "elevator"):
            continue
        mat = "pavement" if cls == "footway" else "asphalt"
        half = max(road["w"], 2.0) / 2.0
        pts = road["p"]
        bridge = bool(road.get("bridge"))
        total_len = sum(math.hypot(pts[i + 1][0] - pts[i][0],
                                   pts[i + 1][1] - pts[i][1])
                        for i in range(len(pts) - 1))
        river_span = (bridge and total_len > 240
                      and min(p[0] for p in pts) < 430
                      and max(p[0] for p in pts) > 560)
        dist_along = 0.0
        next_pier = 21.0
        tower_at = [total_len / 3.0, 2.0 * total_len / 3.0] if river_span else []
        tower_tops = []
        deck_points = []  # (dist, x, y, z) for cables
        for i in range(len(pts) - 1):
            (x0, z0), (x1, z1) = pts[i], pts[i + 1]
            dx, dz = x1 - x0, z1 - z0
            ln = math.hypot(dx, dz)
            if ln < 0.5:
                continue
            px, pz = -dz / ln * half, dx / ln * half
            o0, o1 = offs[i], offs[i + 1]
            elevated = max(o0, o1) > 2.2
            y0 = elev.at(x0, z0) + 0.06 + o0
            y1 = elev.at(x1, z1) + 0.06 + o1
            ch = chunk_for((x0 + x1) / 2, (z0 + z1) / 2)
            # Ribbon subdivided <=20 m: each sub-vertex sits on
            # terrain + interpolated deck offset, the exact
            # surface the runtime drives (hartfordSurfaceY).
            nsub = max(1, int(math.ceil(ln / 20.0)))
            for sub in range(nsub):
                ta, tb = sub / nsub, (sub + 1) / nsub
                ax, az = x0 + dx * ta, z0 + dz * ta
                bx, bz = x0 + dx * tb, z0 + dz * tb
                ay = elev.at(ax, az) + 0.06 + o0 + (o1 - o0) * ta
                by = elev.at(bx, bz) + 0.06 + o0 + (o1 - o0) * tb
                sch = chunk_for((ax + bx) / 2, (az + bz) / 2)
                sch.quad(mat,
                         (ax - px, ay, az - pz), (ax + px, ay, az + pz),
                         (bx + px, by, bz + pz), (bx - px, by, bz - pz))
                # Parapet + girder on elevated decks (LOD0):
                # concrete wall to +1.05 m with a pale top rail
                # line, so the viaduct edge reads at night and
                # matches the runtime guardrail clamp.
                if detail and max(o0 + (o1 - o0) * ta,
                                  o0 + (o1 - o0) * tb) > 2.2:
                    for sgn in (-1, 1):
                        sch.quad("wall-concrete",
                                 (ax + px * sgn, ay - 0.9, az + pz * sgn),
                                 (bx + px * sgn, by - 0.9, bz + pz * sgn),
                                 (bx + px * sgn, by + 1.05, bz + pz * sgn),
                                 (ax + px * sgn, ay + 1.05, az + pz * sgn))
                        ux2, uz2 = px / half, pz / half
                        sch.quad("paint-white",
                                 (ax + px * sgn - ux2 * 0.14 * sgn,
                                  ay + 1.06, az + pz * sgn - uz2 * 0.14 * sgn),
                                 (ax + px * sgn + ux2 * 0.14 * sgn,
                                  ay + 1.06, az + pz * sgn + uz2 * 0.14 * sgn),
                                 (bx + px * sgn + ux2 * 0.14 * sgn,
                                  by + 1.06, bz + pz * sgn + uz2 * 0.14 * sgn),
                                 (bx + px * sgn - ux2 * 0.14 * sgn,
                                  by + 1.06, bz + pz * sgn - uz2 * 0.14 * sgn))
            # Sidewalks + curbs (scene leap): raised pavement
            # ribbon and curb face on both sides of surface
            # streets, so the road edge reads as built street,
            # not a decal on grass. LOD0 only.
            if detail and not elevated and cls in (
                    "primary", "secondary", "tertiary",
                    "pedestrian") and half >= 3.0:
                ux, uz = px / half, pz / half
                for sgn in (-1, 1):
                    ix0, iz0 = x0 + ux * half * sgn, z0 + uz * half * sgn
                    ix1, iz1 = x1 + ux * half * sgn, z1 + uz * half * sgn
                    ox0 = ix0 + ux * 2.3 * sgn
                    oz0 = iz0 + uz * 2.3 * sgn
                    ox1 = ix1 + ux * 2.3 * sgn
                    oz1 = iz1 + uz * 2.3 * sgn
                    walk = [(ix0, y0 + 0.14, iz0), (ox0, y0 + 0.14, oz0),
                            (ox1, y1 + 0.14, oz1), (ix1, y1 + 0.14, iz1)]
                    if sgn < 0:
                        walk = [walk[1], walk[0], walk[3], walk[2]]
                    ch.quad("pavement", *walk)
                    ch.quad("trim",
                            (ix0, y0 - 0.02, iz0), (ix1, y1 - 0.02, iz1),
                            (ix1, y1 + 0.14, iz1), (ix0, y0 + 0.14, iz0))
                # Edge lines just inside the curb.
                for sgn in (-1, 1):
                    ex, ez = ux * (half - 0.35) * sgn, uz * (half - 0.35) * sgn
                    wx, wz = ux * 0.07 * sgn, uz * 0.07 * sgn
                    ch.quad("paint-white",
                            (x0 + ex - wx, y0 + 0.035, z0 + ez - wz),
                            (x0 + ex + wx, y0 + 0.035, z0 + ez + wz),
                            (x1 + ex + wx, y1 + 0.035, z1 + ez + wz),
                            (x1 + ex - wx, y1 + 0.035, z1 + ez - wz))
            if elevated or bridge:
                # Paired piers every ~42 m down to terrain
                # (viaduct + ramps + bridges alike).
                while next_pier <= dist_along + ln:
                    t = (next_pier - dist_along) / ln
                    mx, mz = x0 + dx * t, z0 + dz * t
                    my = y0 + (y1 - y0) * t
                    foot = elev.at(mx, mz) - 1.2
                    pch = chunk_for(mx, mz)
                    for sgn in (-1, 1):
                        ox, oz = px * 0.72 * sgn, pz * 0.72 * sgn
                        pch.box("wall-concrete", mx + ox, (my + foot) / 2,
                                mz + oz, 1.7, max(my - foot, 1.0), 1.7)
                        add_collider(mx + ox, mz + oz, 0.8, top=my)
                        stats["bridge_piers"] += 1
                    # Cross beam under the deck.
                    pch.box("wall-concrete", mx, my - 1.1, mz,
                            max(half * 1.6, 2.0), 1.1, 1.4,
                            rot=math.atan2(dx, dz))
                    next_pier += 42.0
                if river_span:
                    step = 14.0
                    d = math.ceil(dist_along / step) * step
                    while d <= dist_along + ln:
                        t = (d - dist_along) / ln
                        deck_points.append((d, x0 + dx * t,
                                            y0 + (y1 - y0) * t, z0 + dz * t))
                        d += step
                for td in list(tower_at):
                    if dist_along <= td <= dist_along + ln:
                        t = (td - dist_along) / ln
                        mx, mz = x0 + dx * t, z0 + dz * t
                        my = y0 + (y1 - y0) * t
                        tch = chunk_for(mx, mz)
                        for sgn in (-1, 1):
                            ox, oz = px * 0.95 * sgn, pz * 0.95 * sgn
                            tch.box("bridge-steel", mx + ox, my + 13.0,
                                    mz + oz, 1.5, 27.0, 1.5)
                            add_collider(mx + ox, mz + oz, 0.72,
                                         top=my + 26.5)
                        tch.box("bridge-steel", mx, my + 24.5, mz,
                                max(half * 2.1, 3.0), 1.6, 1.6,
                                rot=math.atan2(dx, dz))
                        tower_tops.append((td, mx, my + 26.5, mz))
                        stats["bridge_towers"] += 1
                        tower_at.remove(td)
            dist_along += ln
            if detail and cls in PAINTED:
                # Centre dashes (yellow) + lane dashes (white)
                # on wide streets, worn by hash gaps.
                steps = max(1, int(ln // 9))
                for s in range(steps):
                    if hash01(x0 + s * 9.0, z0 - s * 3.0) < 0.12:
                        continue  # worn away
                    t0 = (s * 9 + 1.0) / ln
                    t1 = min((s * 9 + 4.0) / ln, 1.0)
                    if t1 <= t0:
                        continue
                    ax, az = x0 + dx * t0, z0 + dz * t0
                    bx, bz = x0 + dx * t1, z0 + dz * t1
                    ay = y0 + (y1 - y0) * t0 + 0.03
                    by = y0 + (y1 - y0) * t1 + 0.03
                    qx, qz = -dz / ln * 0.11, dx / ln * 0.11
                    ch.quad("paint",
                            (ax - qx, ay, az - qz), (ax + qx, ay, az + qz),
                            (bx + qx, by, bz + qz), (bx - qx, by, bz - qz))
                    if half >= 5.5:
                        for sgn in (-1, 1):
                            ox, oz = px * 0.5 * sgn, pz * 0.5 * sgn
                            ch.quad("paint-white",
                                    (ax + ox - qx, ay, az + oz - qz),
                                    (ax + ox + qx, ay, az + oz + qz),
                                    (bx + ox + qx, by, bz + oz + qz),
                                    (bx + ox - qx, by, bz + oz - qz))
                # Crosswalk zebra + stop bar where this segment
                # ends at a junction (shared OSM endpoint).
                for (ex, ez, fx, fz) in ((x0, z0, dx / ln, dz / ln),
                                         (x1, z1, -dx / ln, -dz / ln)):
                    if junction_deg.get((round(ex), round(ez)), 0) < 3:
                        continue
                    if cls not in ("primary", "secondary", "tertiary",
                                   "residential") or elevated:
                        continue
                    ux, uz = -fz, fx
                    cy = (y0 if ex == x0 and ez == z0 else y1) + 0.04
                    stripes = max(3, int(half * 2 / 1.1))
                    for si in range(stripes):
                        off = -half + 0.7 + si * 1.1
                        cxp = ex + fx * 2.6 + ux * off
                        czp = ez + fz * 2.6 + uz * off
                        # 0.45 m stripes in 3 segments with
                        # seeded wear gaps (not white slabs).
                        for seg in (-1, 0, 1):
                            if hash01(cxp + seg * 3.7, czp - seg) < 0.16:
                                continue
                            sxp, szp = cxp + fx * seg * 1.0, \
                                czp + fz * seg * 1.0
                            ch.quad("paint-white",
                                    (sxp - fx * 0.46 - ux * 0.225, cy,
                                     szp - fz * 0.46 - uz * 0.225),
                                    (sxp - fx * 0.46 + ux * 0.225, cy,
                                     szp - fz * 0.46 + uz * 0.225),
                                    (sxp + fx * 0.46 + ux * 0.225, cy,
                                     szp + fz * 0.46 + uz * 0.225),
                                    (sxp + fx * 0.46 - ux * 0.225, cy,
                                     szp + fz * 0.46 - uz * 0.225))
                    stats["crosswalks"] += 1
            if detail and cls in (
                    "primary", "secondary", "tertiary", "residential",
                    "motorway", "trunk", "motorway_link", "trunk_link"):
                # Along-road detail by distance-along hash grid:
                # manholes, wear patches, drains, street trees,
                # hydrants/bins/signs, lamps both sides with arms.
                ux, uz = px / half, pz / half
                base = dist_along - ln
                for step_m, kind in ((37.0, "manhole"), (53.0, "wear"),
                                     (34.0, "tree"), (71.0, "prop"),
                                     (72.0, "lamp")):
                    d = math.ceil(base / step_m) * step_m
                    while d < base + ln:
                        t = (d - base) / ln
                        mx, mz = x0 + dx * t, z0 + dz * t
                        seed = hash01(mx * 0.31 + step_m, mz * 0.47)
                        sgn = 1 if seed > 0.5 else -1
                        if kind != "lamp" and (elevated or cls in (
                                "motorway", "trunk", "motorway_link",
                                "trunk_link")):
                            pass  # no manholes/trees/props on deck
                        elif kind == "manhole" and seed > 0.35:
                            manhole(mx + ux * (seed - 0.5) * half,
                                    mz + uz * (seed - 0.5) * half)
                        elif kind == "wear" and seed > 0.3:
                            wy = elev.at(mx, mz) + 0.085
                            wlen = 2.5 + seed * 4.0
                            wwid = 1.2 + seed * 1.6
                            fx, fz = dx / ln, dz / ln
                            ox, oz = ux * (seed - 0.5) * half * 0.8, \
                                uz * (seed - 0.5) * half * 0.8
                            ch.quad("ground",
                                    (mx + ox - fx * wlen - ux * wwid, wy,
                                     mz + oz - fz * wlen - uz * wwid),
                                    (mx + ox - fx * wlen + ux * wwid, wy,
                                     mz + oz - fz * wlen + uz * wwid),
                                    (mx + ox + fx * wlen + ux * wwid, wy,
                                     mz + oz + fz * wlen + uz * wwid),
                                    (mx + ox + fx * wlen - ux * wwid, wy,
                                     mz + oz + fz * wlen - uz * wwid))
                            # Drain grate at the curb.
                            gx = mx + ux * (half - 0.45) * sgn
                            gz = mz + uz * (half - 0.45) * sgn
                            gy = elev.at(gx, gz) + 0.09
                            ch.quad("pole",
                                    (gx - ux * 0.3, gy, gz - uz * 0.3),
                                    (gx + ux * 0.3, gy, gz + uz * 0.3),
                                    (gx + ux * 0.3 + dx / ln * 0.9, gy,
                                     gz + uz * 0.3 + dz / ln * 0.9),
                                    (gx - ux * 0.3 + dx / ln * 0.9, gy,
                                     gz - uz * 0.3 + dz / ln * 0.9))
                        elif kind == "tree" and seed > 0.50 and half >= 3.5:
                            tx = mx + ux * (half + 1.25) * sgn
                            tz = mz + uz * (half + 1.25) * sgn
                            if not in_building(tx, tz):
                                tree(chunk_for(tx, tz), tx, tz, seed,
                                     street=True)
                        elif kind == "prop" and half >= 3.5:
                            tx = mx + ux * (half + 1.0) * sgn
                            tz = mz + uz * (half + 1.0) * sgn
                            if not in_building(tx, tz):
                                pick = seed * 3 % 1.0
                                if pick < 0.34:
                                    hydrant(tx, tz)
                                elif pick < 0.72:
                                    litter_bin(tx, tz)
                                else:
                                    sign_post(tx, tz,
                                              math.atan2(dx, dz))
                        elif kind == "lamp" and cls in (
                                "primary", "secondary", "tertiary",
                                "motorway", "trunk", "motorway_link",
                                "trunk_link"):
                            for lsgn in (-1, 1):
                                if hash01(mx + lsgn * 9.0, mz) < 0.30:
                                    continue
                                lx = mx + ux * (half + 0.55) * lsgn
                                lz = mz + uz * (half + 0.55) * lsgn
                                if in_building(lx, lz) and not elevated:
                                    continue
                                # Deck lamps stand on the parapet
                                # line at deck height; street lamps
                                # on terrain.
                                ly = (y0 + (y1 - y0) * t - 0.06
                                      if elevated else elev.at(lx, lz))
                                lch = chunk_for(lx, lz)
                                lch.box("pole", lx, ly + 3.1, lz,
                                        0.17, 6.2, 0.17)
                                add_collider(lx, lz, 0.14, top=ly + 6.2)
                                # Arm reaching over the road + head.
                                ax = lx - ux * 1.15 * lsgn
                                az = lz - uz * 1.15 * lsgn
                                arm_rot = math.atan2(-uz * lsgn,
                                                     ux * lsgn)
                                lch.box("pole", (lx + ax) / 2, ly + 6.15,
                                        (lz + az) / 2, 2.3, 0.13, 0.13,
                                        rot=arm_rot)
                                lch.box("lamp", ax, ly + 6.02, az,
                                        0.72, 0.18, 0.34, rot=arm_rot)
                                # Warm spill pool on the asphalt
                                # under the head, ~0.12 m above
                                # the paint layer (no z-fight),
                                # radial alpha falloff.
                                fx2, fz2 = dx / ln, dz / ln
                                sy = (y0 + (y1 - y0) * t + 0.16
                                      if elevated
                                      else elev.at(ax, az) + 0.22)
                                corners = [
                                    (ax - fx2 * 4.4 - ux * 3.4, sy,
                                     az - fz2 * 4.4 - uz * 3.4),
                                    (ax + fx2 * 4.4 - ux * 3.4, sy,
                                     az + fz2 * 4.4 - uz * 3.4),
                                    (ax + fx2 * 4.4 + ux * 3.4, sy,
                                     az + fz2 * 4.4 + uz * 3.4),
                                    (ax - fx2 * 4.4 + ux * 3.4, sy,
                                     az - fz2 * 4.4 + uz * 3.4)]
                                if not elevated:
                                    corners = [(cx2,
                                                elev.at(cx2, cz2) + 0.22,
                                                cz2)
                                               for (cx2, _y, cz2)
                                               in corners]
                                lch.quad("spill-warm", *corners,
                                         normal=(0, 1, 0),
                                         uvs=[(0, 0), (1, 0),
                                              (1, 1), (0, 1)])
                                stats["spill_quads"] += 1
                        d += step_m
        # Cable stays from tower tops to deck anchor points.
        if detail:
            for (td, tx, ty, tz) in tower_tops:
                for (dd, ddx, ddy, ddz) in deck_points:
                    if abs(dd - td) < 24 or abs(dd - td) > 120:
                        continue
                    if int(dd) % 28 >= 14:
                        continue
                    cch = chunk_for((tx + ddx) / 2, (tz + ddz) / 2)
                    # Thin vertical ribbon along the cable line.
                    cch.quad("bridge-steel",
                             (tx, ty, tz), (ddx, ddy + 1.0, ddz),
                             (ddx, ddy + 1.35, ddz), (tx, ty + 0.35, tz))
                    stats["bridge_cables"] += 1

    # Buildings: extruded footprints, per-type facades.
    def extrude(ch, pts, base, top, wall, facade, seed, cxm, czm,
                roof=True, parapet=True, btype="yes"):
        _w, floor_m, col_m, lit, win_w, win_h, tone, _label = facade
        height = top - base
        windows = 0
        masonry = wall in ("wall-brick", "wall-stone", "wall-sand",
                           "wall-white", "marble")
        # Longest edge carries the fire escape (brick/stone
        # mid-rise) -- chosen once per building, seeded.
        fe_edge = -1
        if detail and masonry and 11 <= height <= 34 and \
                btype in ("apartments", "yes", "commercial", "hotel") and \
                hash01(cxm * 1.7, czm * 2.3) < 0.55:
            best = 13.0
            for i in range(len(pts)):
                x0, z0 = pts[i]
                x1, z1 = pts[(i + 1) % len(pts)]
                ln0 = math.hypot(x1 - x0, z1 - z0)
                if ln0 > best:
                    best, fe_edge = ln0, i
        for i in range(len(pts)):
            x0, z0 = pts[i]
            x1, z1 = pts[(i + 1) % len(pts)]
            dx, dz = x1 - x0, z1 - z0
            ln = math.hypot(dx, dz)
            if ln < 0.3:
                continue
            nx, nz = dz / ln, -dx / ln
            ch.quad(wall, (x0, base, z0), (x1, base, z1),
                    (x1, top, z1), (x0, top, z0), normal=(nx, 0, nz))
            if parapet and detail and height > 12:
                ch.quad("roof", (x0, top, z0), (x1, top, z1),
                        (x1, top + 0.7, z1), (x0, top + 0.7, z0))
            if detail and ln >= 4 and height >= 8:
                # Facade depth (scene leap): dark plinth band,
                # projecting cornice under the parapet, string
                # courses at each floor line on masonry.
                ox, oz = nx * 0.06, nz * 0.06
                ch.quad("wall-dark",
                        (x0 + ox, base, z0 + oz), (x1 + ox, base, z1 + oz),
                        (x1 + ox, base + 0.95, z1 + oz),
                        (x0 + ox, base + 0.95, z0 + oz),
                        normal=(nx, 0, nz))
                if masonry:
                    cx2, cz2 = nx * 0.22, nz * 0.22
                    ch.quad("trim",
                            (x0 + cx2, top - 0.55, z0 + cz2),
                            (x1 + cx2, top - 0.55, z1 + cz2),
                            (x1 + cx2, top - 0.08, z1 + cz2),
                            (x0 + cx2, top - 0.08, z0 + cz2),
                            normal=(nx, 0, nz))
                if masonry and height <= 24:
                    fy = base + floor_m
                    while fy < top - 1.2:
                        ch.quad("trim",
                                (x0 + ox, fy, z0 + oz),
                                (x1 + ox, fy, z1 + oz),
                                (x1 + ox, fy + 0.20, z1 + oz),
                                (x0 + ox, fy + 0.20, z0 + oz),
                                normal=(nx, 0, nz))
                        fy += floor_m * 2
                if i == fe_edge:
                    # Fire escape: grated platforms, railings,
                    # diagonal stair flights, support brackets.
                    ux, uz = dx / ln, dz / ln
                    fx0 = x0 + dx * 0.30
                    fz0 = z0 + dz * 0.30
                    fw = min(ln * 0.42, 7.5)
                    fy = base + floor_m + 0.4
                    while fy < top - 1.0:
                        px0, pz0 = fx0 + nx * 0.12, fz0 + nz * 0.12
                        px1 = fx0 + ux * fw + nx * 1.15
                        pz1 = fz0 + uz * fw + nz * 1.15
                        # Platform deck.
                        ch.quad("pole",
                                (px0, fy, pz0),
                                (fx0 + ux * fw + nx * 0.12, fy,
                                 fz0 + uz * fw + nz * 0.12),
                                (px1, fy, pz1),
                                (fx0 + nx * 1.15, fy, fz0 + nz * 1.15))
                        # Front railing (two rails + posts read
                        # as one band at street distance).
                        rx0, rz0 = fx0 + nx * 1.15, fz0 + nz * 1.15
                        rx1 = fx0 + ux * fw + nx * 1.15
                        rz1 = fz0 + uz * fw + nz * 1.15
                        ch.quad("pole",
                                (rx0, fy + 0.55, rz0), (rx1, fy + 0.55, rz1),
                                (rx1, fy + 1.02, rz1), (rx0, fy + 1.02, rz0),
                                normal=(nx, 0, nz))
                        # Diagonal stair to the next platform.
                        if fy + floor_m < top - 0.6:
                            sx0 = fx0 + ux * fw * 0.15 + nx * 0.65
                            sz0 = fz0 + uz * fw * 0.15 + nz * 0.65
                            sx1 = fx0 + ux * fw * 0.85 + nx * 0.65
                            sz1 = fz0 + uz * fw * 0.85 + nz * 0.65
                            ch.quad("pole",
                                    (sx0, fy + 0.1, sz0),
                                    (sx1, fy + floor_m + 0.1, sz1),
                                    (sx1 + nx * 0.45,
                                     fy + floor_m + 0.1, sz1 + nz * 0.45),
                                    (sx0 + nx * 0.45, fy + 0.1,
                                     sz0 + nz * 0.45))
                        fy += floor_m
                    stats["fire_escapes"] += 1
            if not detail or lit <= 0 or height < 5 or ln < 5:
                continue
            floors = int((height - 2.2) // floor_m)
            cols = max(1, int(ln // col_m))
            for f in range(floors):
                wy = base + 1.6 + f * floor_m
                if wy + win_h > top - 0.4:
                    break
                for cix in range(cols):
                    if windows > 1400:
                        break
                    r = hash01(cxm + f * 7.1 + seed * 31.0,
                               czm + cix * 13.7 + i * 3.3)
                    if r > lit + 0.22:
                        continue  # dark floor: wall/curtain shows
                    if r <= lit:
                        mat = "win-warm" if tone == "warm" else "win-cool"
                        if r > lit * 0.78:
                            mat = "win-cool" if tone == "warm" else "win-warm"
                    else:
                        mat = "win-dark"
                    t = (cix + 0.5) / cols
                    wx, wz = x0 + dx * t, z0 + dz * t
                    ux, uz = dx / ln * win_w / 2, dz / ln * win_w / 2
                    ox, oz = nx * 0.07, nz * 0.07
                    ch.quad(mat,
                            (wx - ux + ox, wy, wz - uz + oz),
                            (wx + ux + ox, wy, wz + uz + oz),
                            (wx + ux + ox, wy + win_h, wz + uz + oz),
                            (wx - ux + ox, wy + win_h, wz - uz + oz),
                            normal=(nx, 0, nz),
                            uvs=[(0, 1), (1, 1), (1, 0), (0, 0)])
                    windows += 1
                    # Sill + lintel geometry on street-visible
                    # floors (the texture frame carries the rest);
                    # window AC units on a seeded subset.
                    if masonry and wy - base < 10.0:
                        sx, sz = ux * 1.18, uz * 1.18
                        ch.quad("trim",
                                (wx - sx + nx * 0.16, wy - 0.09,
                                 wz - sz + nz * 0.16),
                                (wx + sx + nx * 0.16, wy - 0.09,
                                 wz + sz + nz * 0.16),
                                (wx + sx + nx * 0.16, wy + 0.03,
                                 wz + sz + nz * 0.16),
                                (wx - sx + nx * 0.16, wy + 0.03,
                                 wz - sz + nz * 0.16),
                                normal=(nx, 0, nz))
                    if wy - base < 26.0 and \
                            hash01(wx * 3.7 + f, wz * 2.9 - cix) < 0.03:
                        # AC box proud of the wall under the sash.
                        ax, az = wx + nx * 0.30, wz + nz * 0.30
                        rot = math.atan2(-nz, nx)
                        ch.box("trim", ax, wy + 0.32, az,
                               0.62, 0.52, win_w * 0.72, rot=rot)
                        stats["ac_units"] += 1
        if roof:
            tris, rpts = earcut(pts)
            for ia, ib, ic in tris:
                tri = [(rpts[k][0], top, rpts[k][1]) for k in (ia, ib, ic)]
                ch.tri("roof", tri[0], tri[2], tri[1])
            if detail and height >= 9:
                # Rooftop life (scene leap): HVAC boxes, vents,
                # and water towers on seeded brick mid-rise --
                # the skyline silhouette from the street.
                rseed = hash01(cxm * 0.93, czm * 1.31)
                if rseed < 0.62:
                    ch.box("pole", cxm + (rseed - 0.3) * 6, top + 0.75,
                           czm + (rseed - 0.5) * 6, 2.6, 1.5, 1.9,
                           rot=rseed * 3.1)
                    ch.box("pole", cxm - (rseed - 0.3) * 7, top + 0.55,
                           czm - (rseed - 0.5) * 7, 1.7, 1.1, 1.4,
                           rot=rseed * 5.3)
                    stats["rooftop_props"] += 2
                if masonry and 12 <= height <= 38 and rseed > 0.72:
                    tx, tz = cxm, czm
                    for lx, lz in ((-1.1, -1.1), (1.1, -1.1),
                                   (-1.1, 1.1), (1.1, 1.1)):
                        ch.box("pole", tx + lx, top + 1.6, tz + lz,
                               0.16, 3.2, 0.16)
                    seg = 9
                    for s in range(seg):
                        a0 = s / seg * 2 * math.pi
                        a1 = (s + 1) / seg * 2 * math.pi
                        ch.quad("wall-sand",
                                (tx + 1.9 * math.cos(a0), top + 3.2,
                                 tz + 1.9 * math.sin(a0)),
                                (tx + 1.9 * math.cos(a1), top + 3.2,
                                 tz + 1.9 * math.sin(a1)),
                                (tx + 1.9 * math.cos(a1), top + 6.1,
                                 tz + 1.9 * math.sin(a1)),
                                (tx + 1.9 * math.cos(a0), top + 6.1,
                                 tz + 1.9 * math.sin(a0)))
                        ch.tri("roof",
                               (tx, top + 7.6, tz),
                               (tx + 2.15 * math.cos(a0), top + 6.1,
                                tz + 2.15 * math.sin(a0)),
                               (tx + 2.15 * math.cos(a1), top + 6.1,
                                tz + 2.15 * math.sin(a1)))
                    stats["rooftop_props"] += 1
        stats["windows"] += windows
        return windows

    for b in data["buildings"]:
        poly = b["p"]
        if len(poly) < 3:
            continue
        cxm = sum(p[0] for p in poly) / len(poly)
        czm = sum(p[1] for p in poly) / len(poly)
        ch = chunk_for(cxm, czm)
        base = elev.at(cxm, czm) - 0.4
        name = b.get("n") or ""
        height = max(b["h"], 2.5)
        if name in LANDMARK_HEIGHTS and name != "Connecticut State Capitol":
            height = LANDMARK_HEIGHTS[name]
            stats["landmarks"].setdefault(name, height)
        seed = hash01(cxm, czm)
        facade = facade_for(b, height, seed)
        wall = facade[0]
        if "Capitol" in name and "Hotel" not in name:
            wall = "marble"
            height = 24.0  # walls; dome stack reaches 87 m total
        stats["facades"][facade[7]] = stats["facades"].get(facade[7], 0) + 1
        pts = poly[:-1] if len(poly) > 1 and poly[0] == poly[-1] else poly
        if signed_area(pts) < 0:
            pts = pts[::-1]

        if name == "Soldiers and Sailors Memorial Arch":
            continue  # rebuilt as twin round towers below
        if name == "City Place I":
            # Pink granite stepped crown, 164 m, 38 storeys.
            tiers = [(0.0, 118.0, 1.00), (118.0, 142.0, 0.88),
                     (142.0, 156.0, 0.72), (156.0, 164.0, 0.55)]
            for (h0, h1, scale) in tiers:
                tpts = [(cxm + (x - cxm) * scale, czm + (z - czm) * scale)
                        for (x, z) in pts]
                extrude(ch, tpts, base + h0, base + h1, "wall-sand",
                        facade, seed, cxm, czm,
                        roof=(h1 >= 164.0), parapet=False)
            stats["landmarks"]["City Place I"] = 164.0
            continue
        if name == "Travelers Tower" and len(pts) and \
                max(p_[0] for p_ in pts) - min(p_[0] for p_ in pts) < 40:
            height = 30.0  # small duplicate entry = base massing only
        if name == "Travelers Tower" and height > 100:
            # Tapered stepped tiers to the documented 161 m:
            # stone podium/shaft, setbacks, crown + beacon.
            tiers = [(0.0, 41.0, 1.00), (41.0, 95.0, 0.86),
                     (95.0, 132.0, 0.68), (132.0, 152.0, 0.52),
                     (152.0, 159.0, 0.38)]
            for (h0, h1, scale) in tiers:
                tpts = [(cxm + (x - cxm) * scale, czm + (z - czm) * scale)
                        for (x, z) in pts]
                extrude(ch, tpts, base + h0, base + h1, "wall-stone",
                        facade, seed, cxm, czm,
                        roof=(h1 >= 159.0), parapet=False)
            ch.box("wall-stone", cxm, base + 160.0, czm, 3.2, 2.0, 3.2)
            ch.box("lamp", cxm, base + 161.0, czm, 0.8, 1.2, 0.8)
            stats["landmarks"]["Travelers Tower"] = 161.0
            continue
        if name == "PeoplesBank Arena" or b.get("t") == "stadium":
            # Arena massing: panelled bowl wall, lit concourse
            # band, inset raised roof slab, entrance canopy.
            extrude(ch, pts, base, base + height, "arena-panel",
                    facade, seed, cxm, czm, roof=True, parapet=False)
            if detail:
                for i in range(len(pts)):
                    x0, z0 = pts[i]
                    x1, z1 = pts[(i + 1) % len(pts)]
                    ln = math.hypot(x1 - x0, z1 - z0)
                    if ln < 4:
                        continue
                    nx, nz = (z1 - z0) / ln, -(x1 - x0) / ln
                    ox, oz = nx * 0.12, nz * 0.12
                    ch.quad("win-cool",
                            (x0 + ox, base + height * 0.68, z0 + oz),
                            (x1 + ox, base + height * 0.68, z1 + oz),
                            (x1 + ox, base + height * 0.80, z1 + oz),
                            (x0 + ox, base + height * 0.80, z0 + oz),
                            normal=(nx, 0, nz))
            rpts = [(cxm + (x - cxm) * 0.80, czm + (z - czm) * 0.80)
                    for (x, z) in pts]
            extrude(ch, rpts, base + height, base + height + 3.5,
                    "arena-panel", facade, seed, cxm, czm,
                    roof=True, parapet=False)
            ch.box("signage", cxm, base + height * 0.88, czm,
                   14.0, 1.6, 0.6)  # entrance sign band
            stats["landmarks"]["PeoplesBank Arena"] = height + 3.5
            continue

        extrude(ch, pts, base, base + height, wall, facade, seed, cxm, czm,
                btype=b.get("t") or "yes")
        if detail and b.get("t") == "parking":
            # Open-deck bands instead of windows.
            deck = 3.0
            while deck < height - 0.5:
                for i in range(len(pts)):
                    x0, z0 = pts[i]
                    x1, z1 = pts[(i + 1) % len(pts)]
                    ln = math.hypot(x1 - x0, z1 - z0)
                    if ln < 1:
                        continue
                    nx, nz = (z1 - z0) / ln, -(x1 - x0) / ln
                    ox, oz = nx * 0.09, nz * 0.09
                    ch.quad("win-dark",
                            (x0 + ox, base + deck, z0 + oz),
                            (x1 + ox, base + deck, z1 + oz),
                            (x1 + ox, base + deck + 1.1, z1 + oz),
                            (x0 + ox, base + deck + 1.1, z0 + oz),
                            normal=(nx, 0, nz))
                deck += 3.0
        # Storefronts (scene leap + neon overhaul): commercial/
        # retail plus a seeded 35% of low-rise building=yes
        # frontages get lit-interior glazing with mullions, a
        # coloured striped awning, a neon sign band (hashed
        # colour per shop), blade signs, sign-tinted spill on
        # the pavement and a recessed door -- the ground floor
        # is what the driver actually reads.
        shop = b.get("t") in ("commercial", "retail") or (
            (b.get("t") or "yes") == "yes" and height <= 16
            and hash01(cxm * 2.1, czm * 1.3) < 0.35)
        neon_i = int(hash01(cxm * 3.7, czm * 2.9) * 6) % 6
        shop_glass = SHOP_GLASS[int(hash01(cxm * 1.9, czm * 4.3) * 3) % 3]
        awning_mat = AWNINGS[int(hash01(cxm * 5.1, czm * 1.1) * 3) % 3]
        if detail and shop and height >= 5:
            for i in range(len(pts)):
                x0, z0 = pts[i]
                x1, z1 = pts[(i + 1) % len(pts)]
                ln = math.hypot(x1 - x0, z1 - z0)
                if ln < 7:
                    continue
                nx, nz = (z1 - z0) / ln, -(x1 - x0) / ln
                ux, uz = (x1 - x0) / ln, (z1 - z0) / ln
                ox, oz = nx * 0.10, nz * 0.10
                # Lit-interior glazing (one shop bay per 3.2 m
                # tile, explicit UVs so the interior sits
                # upright in the band) + bulkhead.
                bays = max(1.0, ln / 3.2)
                ch.quad(shop_glass,
                        (x0 + ox, base + 0.55, z0 + oz),
                        (x1 + ox, base + 0.55, z1 + oz),
                        (x1 + ox, base + 3.05, z1 + oz),
                        (x0 + ox, base + 3.05, z0 + oz),
                        normal=(nx, 0, nz),
                        uvs=[(0, 1), (bays, 1), (bays, 0), (0, 0)])
                ch.quad("wall-dark",
                        (x0 + ox, base + 0.05, z0 + oz),
                        (x1 + ox, base + 0.05, z1 + oz),
                        (x1 + ox, base + 0.55, z1 + oz),
                        (x0 + ox, base + 0.55, z0 + oz),
                        normal=(nx, 0, nz))
                # Mullions every ~2.4 m.
                mull = int(ln // 3.2)
                for mi in range(1, mull):
                    t = mi / mull
                    mx, mz = x0 + (x1 - x0) * t, z0 + (z1 - z0) * t
                    ch.quad("pole",
                            (mx - ux * 0.05 + nx * 0.14, base + 0.5,
                             mz - uz * 0.05 + nz * 0.14),
                            (mx + ux * 0.05 + nx * 0.14, base + 0.5,
                             mz + uz * 0.05 + nz * 0.14),
                            (mx + ux * 0.05 + nx * 0.14, base + 3.1,
                             mz + uz * 0.05 + nz * 0.14),
                            (mx - ux * 0.05 + nx * 0.14, base + 3.1,
                             mz - uz * 0.05 + nz * 0.14),
                            normal=(nx, 0, nz))
                # Neon sign band above the glazing (hashed
                # colour per shop; explicit UVs = full-height
                # tube glyphs every ~3.6 m).
                signs = max(1.0, ln / 3.6)
                ch.quad(NEON[neon_i],
                        (x0 + nx * 0.16, base + 3.25, z0 + nz * 0.16),
                        (x1 + nx * 0.16, base + 3.25, z1 + nz * 0.16),
                        (x1 + nx * 0.16, base + 4.05, z1 + nz * 0.16),
                        (x0 + nx * 0.16, base + 4.05, z0 + nz * 0.16),
                        normal=(nx, 0, nz),
                        uvs=[(0, 1), (signs, 1), (signs, 0), (0, 0)])
                stats["neon_signs"] += 1
                # Blade sign perpendicular to the facade on a
                # hashed ~50% of commercial edges: pole cabinet
                # + neon faces both ways + bracket, so the sign
                # reads down the street, not just across it.
                if ln >= 9 and hash01(cxm + i * 7.3, czm - i * 3.1) < 0.5:
                    bt = 0.22 if hash01(cxm - i, czm + i) < 0.5 else 0.78
                    bx, bz = x0 + (x1 - x0) * bt, z0 + (z1 - z0) * bt
                    bmat = NEON[(neon_i + (1 if bt > 0.5 else 0)) % 6]
                    for sgn in (-1, 1):
                        fx3 = bx + ux * 0.045 * sgn
                        fz3 = bz + uz * 0.045 * sgn
                        ch.quad(bmat,
                                (fx3 + nx * 0.38, base + 2.55,
                                 fz3 + nz * 0.38),
                                (fx3 + nx * 1.62, base + 2.55,
                                 fz3 + nz * 1.62),
                                (fx3 + nx * 1.62, base + 4.35,
                                 fz3 + nz * 1.62),
                                (fx3 + nx * 0.38, base + 4.35,
                                 fz3 + nz * 0.38),
                                normal=(ux * sgn, 0, uz * sgn),
                                uvs=[(0, 1), (1, 1), (1, 0), (0, 0)])
                    # box local x runs along the facade normal
                    # at this rot: sx = outward depth, sz = thin.
                    ch.box("pole", bx + nx * 1.0, base + 3.45,
                           bz + nz * 1.0, 1.30, 1.86, 0.07,
                           rot=math.atan2(-nz, nx))
                    ch.box("pole", bx + nx * 0.75, base + 4.52,
                           bz + nz * 0.75, 1.55, 0.06, 0.06,
                           rot=math.atan2(-nz, nx))
                    stats["blade_signs"] += 1
                    stats["neon_signs"] += 1
                # Sign-tinted spill pool on the pavement in
                # front of the glazing (~0.12 m above paint).
                sp = [(x0 + nx * 0.25, z0 + nz * 0.25),
                      (x1 + nx * 0.25, z1 + nz * 0.25),
                      (x1 + nx * 3.4, z1 + nz * 3.4),
                      (x0 + nx * 3.4, z0 + nz * 3.4)]
                ch.quad(SPILL_FOR_NEON[neon_i],
                        *[(px2, elev.at(px2, pz2) + 0.22, pz2)
                          for (px2, pz2) in sp],
                        normal=(0, 1, 0),
                        uvs=[(0, 0.18), (1, 0.18), (1, 0.82),
                             (0, 0.82)])
                stats["spill_quads"] += 1
                # Sloped striped awning + valance (hashed colour).
                ch.quad(awning_mat,
                        (x0 + nx * 0.12, base + 3.18, z0 + nz * 0.12),
                        (x1 + nx * 0.12, base + 3.18, z1 + nz * 0.12),
                        (x1 + nx * 1.55, base + 2.62, z1 + nz * 1.55),
                        (x0 + nx * 1.55, base + 2.62, z0 + nz * 1.55))
                ch.quad(awning_mat,
                        (x0 + nx * 1.55, base + 2.30, z0 + nz * 1.55),
                        (x1 + nx * 1.55, base + 2.30, z1 + nz * 1.55),
                        (x1 + nx * 1.55, base + 2.62, z1 + nz * 1.55),
                        (x0 + nx * 1.55, base + 2.62, z0 + nz * 1.55),
                        normal=(nx, 0, nz))
                # Recessed door at a seeded bay.
                dt = 0.25 + 0.5 * hash01(cxm + i, czm - i)
                dxx, dzz = x0 + (x1 - x0) * dt, z0 + (z1 - z0) * dt
                ch.quad("win-dark",
                        (dxx - ux * 0.55 + nx * 0.15, base + 0.05,
                         dzz - uz * 0.55 + nz * 0.15),
                        (dxx + ux * 0.55 + nx * 0.15, base + 0.05,
                         dzz + uz * 0.55 + nz * 0.15),
                        (dxx + ux * 0.55 + nx * 0.15, base + 2.45,
                         dzz + uz * 0.55 + nz * 0.15),
                        (dxx - ux * 0.55 + nx * 0.15, base + 2.45,
                         dzz - uz * 0.55 + nz * 0.15),
                        normal=(nx, 0, nz))
                stats["storefronts"] += 1
        # Rooftop neon band on some midrise commercial blocks:
        # longest edge, just under the parapet, on posts.
        if detail and 12 <= height <= 38 and (
                b.get("t") in ("commercial", "retail", "hotel") or
                ((b.get("t") or "yes") == "yes"
                 and hash01(cxm * 0.7, czm * 1.9) < 0.30)) and \
                hash01(cxm * 2.3, czm * 3.9) < 0.45:
            best_i, best_ln = -1, 10.0
            for i in range(len(pts)):
                x0, z0 = pts[i]
                x1, z1 = pts[(i + 1) % len(pts)]
                ln = math.hypot(x1 - x0, z1 - z0)
                if ln > best_ln:
                    best_i, best_ln = i, ln
            if best_i >= 0:
                x0, z0 = pts[best_i]
                x1, z1 = pts[(best_i + 1) % len(pts)]
                nx, nz = (z1 - z0) / best_ln, -(x1 - x0) / best_ln
                rmat = NEON[(neon_i + 3) % 6]
                ch.quad(rmat,
                        (x0 + nx * 0.22, base + height - 1.55,
                         z0 + nz * 0.22),
                        (x1 + nx * 0.22, base + height - 1.55,
                         z1 + nz * 0.22),
                        (x1 + nx * 0.22, base + height - 0.35,
                         z1 + nz * 0.22),
                        (x0 + nx * 0.22, base + height - 0.35,
                         z0 + nz * 0.22),
                        normal=(nx, 0, nz),
                        uvs=[(0, 1), (max(1.0, best_ln / 4.5), 1),
                             (max(1.0, best_ln / 4.5), 0), (0, 0)])
                for t in (0.15, 0.5, 0.85):
                    px2 = x0 + (x1 - x0) * t + nx * 0.14
                    pz2 = z0 + (z1 - z0) * t + nz * 0.14
                    ch.box("pole", px2, base + height - 1.75, pz2,
                           0.09, 0.55, 0.09)
                stats["rooftop_signs"] += 1
                stats["neon_signs"] += 1
        if detail and b.get("t") in ("office", "hotel") and height >= 12:
            # Entrance canopy on the longest edge.
            best_i, best_ln = -1, 10.0
            for i in range(len(pts)):
                x0, z0 = pts[i]
                x1, z1 = pts[(i + 1) % len(pts)]
                ln = math.hypot(x1 - x0, z1 - z0)
                if ln > best_ln:
                    best_i, best_ln = i, ln
            if best_i >= 0:
                x0, z0 = pts[best_i]
                x1, z1 = pts[(best_i + 1) % len(pts)]
                nx, nz = (z1 - z0) / best_ln, -(x1 - x0) / best_ln
                mx, mz = (x0 + x1) / 2, (z0 + z1) / 2
                rot = math.atan2(-nz, nx)
                ch.box("pole", mx + nx * 1.5, base + 3.6, mz + nz * 1.5,
                       3.0, 0.22, 7.0, rot=rot)
                ch.box("lamp", mx + nx * 1.5, base + 3.42, mz + nz * 1.5,
                       2.6, 0.08, 6.4, rot=rot)
                for sgn in (-1, 1):
                    px2 = mx + nx * 2.8 + (x1 - x0) / best_ln * 3.2 * sgn
                    pz2 = mz + nz * 2.8 + (z1 - z0) / best_ln * 3.2 * sgn
                    ch.box("pole", px2, base + 1.8, pz2, 0.14, 3.6, 0.14)
                    add_collider(px2, pz2, 0.12, top=base + 3.6)

    # Landmark silhouettes (original, simple). Positions from OSM
    # landmarks; heights documented in LANDMARK_HEIGHTS / config.
    # NOTE: no floating gold markers -- removed 2026-12-29; the
    # landmarks themselves are the geometry.
    def landmark(name):
        for lm in data["landmarks"]:
            if lm["n"] == name:
                return lm["x"], lm["z"]
        return None

    pos = landmark("Connecticut State Capitol")
    if pos:
        x, z = pos
        ch = chunk_for(x, z)
        y = elev.at(x, z) - 0.4
        # Faithful Capitol rebuild (2026-12-30, Kevon GF65
        # photo vs real): NOT a cone. Local frame from the OSM
        # footprint PCA: u = long axis, n = east front normal
        # (Bushnell Park side). Real building: marble Gothic/
        # Renaissance Revival, arched ground loggia, twin dark
        # slate spires flanking a gold dome on a columned drum,
        # gabled wings, 87 m to finial. Original geometry.
        ux, uz = 0.884, 0.467
        nx, nz = 0.467, -0.884
        rot = -0.487  # box local +x -> u
        def P(uu, nn, h):
            return (x + ux * uu + nx * nn, y + h, z + uz * uu + nz * nn)
        def lbox(mat, uu, nn, h, su, sh, sn):
            c = P(uu, nn, h)
            ch.box(mat, c[0], c[1], c[2], su, sh, sn, rot=rot)
        def arch(mat, uu, nn, h0, w, hgt):
            # Dark arched opening proud of facade plane nn:
            # rectangle + semicircular head (tri fan).
            hw = w / 2.0
            spring = h0 + hgt - hw
            ch.quad(mat, P(uu - hw, nn, h0), P(uu + hw, nn, h0),
                    P(uu + hw, nn, spring), P(uu - hw, nn, spring),
                    normal=(nx, 0, nz))
            seg = 8
            for i in range(seg):
                a0 = math.pi * i / seg
                a1 = math.pi * (i + 1) / seg
                ch.tri(mat, P(uu, nn, spring),
                       P(uu + hw * math.cos(a0), nn,
                         spring + hw * math.sin(a0)),
                       P(uu + hw * math.cos(a1), nn,
                         spring + hw * math.sin(a1)),
                       normal=(nx, 0, nz))
        if detail:
            # Terrace + broad front steps + floodlight uplights.
            lbox("pavement", 0, 31.0, 0.5, 56.0, 1.0, 10.0)
            for i in range(3):
                lbox("trim", 0, 36.5 - i * 1.6, 0.25 + i * 0.3,
                     30.0 - i * 4.0, 0.5, 1.8)
            for uu in (-26, -13, 0, 13, 26):
                lbox("lamp", uu, 33.0, 0.7, 1.6, 0.5, 0.8)
            # Central pavilion proud of the wall plane, string
            # courses / cornices, slate mansard roof band.
            lbox("marble", 0, 25.2, 12.0, 44.0, 24.0, 3.2)
            for h in (8.6, 16.4, 23.6):
                lbox("trim", 0, 27.0, h, 45.0, 0.9, 1.2)
            lbox("wall-slate", 0, 24.6, 25.6, 44.0, 3.2, 4.6)
            # Arched ground loggia: 5 dark arches + columns.
            for i, uu in enumerate((-16, -8, 0, 8, 16)):
                arch("win-dark", uu, 26.95, 0.8, 5.2, 7.6)
                arch("shop-glass-1", uu, 27.02, 1.1, 3.6, 6.4)
            for uu in (-20, -12, -4, 4, 12, 20):
                lbox("trim", uu, 27.1, 4.4, 1.1, 8.0, 0.9)
            # Upper floors: tall arched windows + statue niches.
            for uu in range(-18, 19, 6):
                arch("win-warm", uu, 26.95, 10.2, 2.6, 5.4)
                arch("win-cool", uu, 26.95, 17.6, 2.4, 4.8)
            for uu in (-15, -9, -3, 3, 9, 15):
                lbox("trim", uu, 27.05, 13.2, 1.0, 3.4, 0.7)
            # Gabled wings: gable triangle + slate slopes +
            # arched windows, recessed behind central pavilion.
            for sgn in (-1, 1):
                cu = sgn * 35.0
                lbox("marble", cu, 15.4, 10.0, 20.0, 20.0, 3.0)
                lbox("trim", cu, 17.1, 20.2, 21.0, 0.9, 1.1)
                ch.tri("marble", P(cu - 10, 17.0, 20.6),
                       P(cu + 10, 17.0, 20.6), P(cu, 17.0, 27.5),
                       normal=(nx, 0, nz))
                for s2 in (-1, 1):
                    ch.quad("wall-slate",
                            P(cu + s2 * 10.4, 17.4, 20.4),
                            P(cu, 17.4, 27.9), P(cu, 6.0, 27.9),
                            P(cu + s2 * 10.4, 6.0, 20.4))
                arch("win-dark", cu, 17.05, 15.5, 3.0, 6.0)
                for du in (-6, 0, 6):
                    arch("win-warm", cu + du, 17.05, 3.0, 2.4, 5.0)
                    arch("win-cool", cu + du, 17.05, 10.5, 2.2, 4.2)
            # Twin slate spires flanking the dome (the real
            # silhouette): marble tower, corner turrets, steep
            # pyramidal slate cap, gold finial.
            for sgn in (-1, 1):
                tu = sgn * 24.5
                lbox("marble", tu, 19.0, 17.0, 10.5, 34.0, 10.5)
                lbox("trim", tu, 19.0, 34.4, 11.6, 1.2, 11.6)
                for du in (-4.6, 4.6):
                    for dn in (-4.6, 4.6):
                        lbox("marble", tu + du, 19.0 + dn, 36.5,
                             1.7, 5.0, 1.7)
                        c = P(tu + du, 19.0 + dn, 39.0)
                        ch.box("wall-slate", c[0], c[1] + 1.6, c[2],
                               0.1, 0.1, 0.1)
                apex = P(tu, 19.0, 50.0)
                corners = [P(tu - 5.9, 13.1, 35.0), P(tu + 5.9, 13.1, 35.0),
                           P(tu + 5.9, 24.9, 35.0), P(tu - 5.9, 24.9, 35.0)]
                for i in range(4):
                    ch.tri("wall-slate", corners[i],
                           corners[(i + 1) % 4], apex)
                lbox("gold", tu, 19.0, 51.2, 0.45, 2.6, 0.45)
                for h in (8.0, 17.0, 26.0):
                    arch("win-warm", tu, 24.35, h, 2.4, 5.2)
        # Columned drum + true gold dome (lathe profile, not
        # stacked cones) + lantern + finial to 87 m.
        seg = 24 if detail else 14
        def lathe(profile, mat):
            for (r0, h0), (r1, h1) in zip(profile, profile[1:]):
                for s_ in range(seg):
                    a0 = s_ / seg * 2 * math.pi
                    a1 = (s_ + 1) / seg * 2 * math.pi
                    ch.quad(mat,
                            (x + r0 * math.cos(a0), y + h0,
                             z + r0 * math.sin(a0)),
                            (x + r0 * math.cos(a1), y + h0,
                             z + r0 * math.sin(a1)),
                            (x + r1 * math.cos(a1), y + h1,
                             z + r1 * math.sin(a1)),
                            (x + r1 * math.cos(a0), y + h1,
                             z + r1 * math.sin(a0)))
        lathe([(12.6, 23.5), (12.6, 25.5)], "trim")
        lathe([(11.4, 25.5), (11.4, 39.0)], "marble")
        if detail:
            for i in range(16):
                a = i / 16 * 2 * math.pi
                px, pz = x + 11.75 * math.cos(a), z + 11.75 * math.sin(a)
                ch.box("trim", px, y + 32.2, pz, 0.85, 13.0, 0.85)
                a2 = (i + 0.5) / 16 * 2 * math.pi
                wx, wz = x + 11.55 * math.cos(a2), z + 11.55 * math.sin(a2)
                ch.box("win-warm", wx, y + 32.0, wz, 1.7, 8.5, 0.35,
                       rot=-a2)
        lathe([(12.3, 39.0), (12.3, 41.0), (11.2, 42.0)], "trim")
        lathe([(11.2, 42.0), (11.0, 45.0), (10.2, 49.0),
               (8.8, 53.0), (6.8, 56.8), (4.4, 59.8),
               (2.4, 61.8), (1.9, 63.0)], "gold")
        lathe([(2.6, 63.0), (2.6, 64.2)], "trim")
        lathe([(2.0, 64.2), (2.0, 71.0)], "marble")
        if detail:
            for i in range(8):
                a = i / 8 * 2 * math.pi
                ch.box("trim", x + 2.25 * math.cos(a), y + 67.6,
                       z + 2.25 * math.sin(a), 0.4, 6.4, 0.4)
        lathe([(2.7, 71.0), (2.7, 72.2), (1.9, 73.2),
               (1.5, 76.0), (0.8, 79.0), (0.35, 81.5)], "gold")
        ch.box("gold", x, y + 84.2, z, 0.55, 5.6, 0.55)  # finial -> 87 m
        stats["landmarks"]["Connecticut State Capitol"] = 87.0
    pos = landmark("Soldiers and Sailors Memorial Arch")
    if pos:
        # Real: 35.4 m, twin ROUND brownstone towers (r 3.25),
        # 9.1 m pointed-arch span, frieze, conical roofs.
        x, z = pos
        ch = chunk_for(x, z)
        y = elev.at(x, z)
        seg = 14 if detail else 10
        for sgn in (-1, 1):
            tx = x + sgn * 6.2
            for (r0, h0, r1, h1, mat) in [
                    (3.6, 0, 3.4, 3, "wall-brick"), (3.25, 3, 3.25, 24, "wall-brick"),
                    (3.6, 24, 3.6, 25.5, "trim"), (3.5, 25.5, 0.4, 34.0, "wall-slate")]:
                for i in range(seg):
                    a0, a1 = i/seg*2*math.pi, (i+1)/seg*2*math.pi
                    ch.quad(mat, (tx+r0*math.cos(a0), y+h0, z+r0*math.sin(a0)),
                            (tx+r0*math.cos(a1), y+h0, z+r0*math.sin(a1)),
                            (tx+r1*math.cos(a1), y+h1, z+r1*math.sin(a1)),
                            (tx+r1*math.cos(a0), y+h1, z+r1*math.sin(a0)))
            ch.box("gold", tx, y + 34.7, z, 0.5, 1.6, 0.5)
            if detail:
                stats["colliders"].append([round(tx,1), round(z,1), 3.3, round(y+26,1)])
        # Arch band between towers with real opening below 12 m.
        ch.box("wall-brick", x, y + 15.5, z, 12.6, 7.0, 3.4)
        ch.box("trim", x, y + 19.4, z, 13.2, 0.9, 3.9)
        ch.box("trim", x, y + 11.8, z, 13.2, 0.9, 3.9)
        stats["landmarks"]["Soldiers and Sailors Memorial Arch"] = 35.4
    pos = landmark("Old State House")
    if pos:
        x, z = pos
        ch = chunk_for(x, z)
        y = elev.at(x, z)
        ch.box("wall-white", x, y + 12.5, z, 5.0, 5.0, 5.0)  # seated on ~10 m roof
        for i, r in enumerate([3.4, 2.4, 1.3]):
            cy = y + 20 + i * 2.4
            seg = 10
            for s in range(seg):
                a0, a1 = s / seg * 2 * math.pi, (s + 1) / seg * 2 * math.pi
                ch.quad("gold",
                        (x + r * math.cos(a0), cy, z + r * math.sin(a0)),
                        (x + r * math.cos(a1), cy, z + r * math.sin(a1)),
                        (x + r * 0.7 * math.cos(a1), cy + 2.4, z + r * 0.7 * math.sin(a1)),
                        (x + r * 0.7 * math.cos(a0), cy + 2.4, z + r * 0.7 * math.sin(a0)))
        stats["landmarks"]["Old State House cupola"] = 27.2
    pos = landmark("Colt Armory")
    if pos:
        # Colt blue onion dome: white column ring on roof,
        # bulged onion profile, gold ball. Deep blue via
        # wall-glass; gold star speckle boxes.
        x, z = pos
        ch = chunk_for(x, z)
        y = elev.at(x, z) + 18.0
        seg = 16 if detail else 10
        ch.box("wall-brick", x, y - 2.0, z, 11.0, 4.0, 11.0)
        if detail:
            for i in range(10):
                a = i / 10 * 2 * math.pi
                ch.box("wall-white", x + 5.2*math.cos(a), y + 1.8,
                       z + 5.2*math.sin(a), 0.55, 3.6, 0.55)
        prof = [(5.6,3.6),(5.9,5.2),(5.4,7.4),(4.0,9.8),(2.2,11.8),(0.9,13.2)]
        for (r0,h0),(r1,h1) in zip(prof, prof[1:]):
            for i in range(seg):
                a0,a1 = i/seg*2*math.pi,(i+1)/seg*2*math.pi
                ch.quad("wall-glass",(x+r0*math.cos(a0),y+h0,z+r0*math.sin(a0)),
                        (x+r0*math.cos(a1),y+h0,z+r0*math.sin(a1)),
                        (x+r1*math.cos(a1),y+h1,z+r1*math.sin(a1)),
                        (x+r1*math.cos(a0),y+h1,z+r1*math.sin(a0)))
        if detail:
            for i in range(14):
                a = i * 2.39996; hh = 5.0 + (i % 5) * 1.5
                rr = 5.9 - (hh - 5.0) * 0.42
                ch.box("gold", x + rr*math.cos(a), y + hh, z + rr*math.sin(a),
                       0.42, 0.42, 0.42)
        ch.box("gold", x, y + 14.2, z, 1.1, 1.6, 1.1)
        stats["landmarks"]["Colt Armory dome"] = 34.0

    # Real-name signs (Wave 4): fascia + blade text signs at
    # OSM POI locations facing the nearest street, and green
    # guide panels beside motorway ramps facing traffic. LOD0
    # only -- LOD1 is massing, signs return with detail.
    if detail and (data.get("pois") or data.get("guides")):
        atlases = build_sign_atlases(data)
        stats["sign_atlas_cells"] = len(atlases)
        stats["sign_atlas_dropped"] = sum(
            a["dropped"] for a in atlases.values())
        stats["sign_atlas_bytes"] = sum(
            len(a["png"][1]) for a in atlases.values())

        def panel(ch, cx, cy, cz, nx, nz, width, height, uv):
            """Textured panel centred at (cx,cy,cz) facing
            (nx,nz); uv = atlas tile rect. Right vector for a
            viewer in front of the panel is (nz,-nx) in
            x-east/z-south space, so text reads correctly."""
            rx, rz = nz, -nx
            hw, hh = width / 2.0, height / 2.0
            u0, v0, u1, v1 = uv
            ch.quad("biz-sign",
                    (cx - rx * hw, cy - hh, cz - rz * hw),
                    (cx + rx * hw, cy - hh, cz + rz * hw),
                    (cx + rx * hw, cy + hh, cz + rz * hw),
                    (cx - rx * hw, cy + hh, cz - rz * hw),
                    normal=(nx, 0, nz),
                    uvs=[(u0, v1), (u1, v1), (u1, v0), (u0, v0)])

        # Nearest-street segments for fascia orientation.
        # Motorway/trunk ramps are excluded: a shop sign faces
        # its street, not the interstate behind it.
        street_segs = []
        for road in data["roads"]:
            if road["c"] not in ("primary", "secondary", "tertiary",
                                 "residential", "unclassified",
                                 "service", "pedestrian"):
                continue
            pts = road["p"]
            for i in range(len(pts) - 1):
                street_segs.append((pts[i][0], pts[i][1],
                                    pts[i + 1][0], pts[i + 1][1]))

        def nearest_street(x, z):
            best = (1e18, x, z)
            for (x0, z0, x1, z1) in street_segs:
                dx, dz = x1 - x0, z1 - z0
                ln2 = dx * dx + dz * dz
                if ln2 < 0.25:
                    continue
                t = max(0.0, min(1.0, ((x - x0) * dx
                                       + (z - z0) * dz) / ln2))
                px, pz = x0 + dx * t, z0 + dz * t
                d2 = (x - px) ** 2 + (z - pz) ** 2
                if d2 < best[0]:
                    best = (d2, px, pz)
            return math.sqrt(best[0]), best[1], best[2]

        blade_kinds = ("restaurant", "fast_food", "cafe", "bar",
                       "pub", "hotel", "cinema", "theatre")
        for poi in data.get("pois", []):
            x, z = poi["x"], poi["z"]
            if not (CLIP[0] <= x <= CLIP[2]
                    and CLIP[1] <= z <= CLIP[3]):
                continue
            cell = cell_of(x, z)
            atlas = atlases.get(cell)
            uv = atlas["tiles"].get("b:" + poi["osm"]) if atlas else None
            if uv is None:
                stats["business_signs_skipped"] += 1
                continue
            dist, rxp, rzp = nearest_street(x, z)
            if dist > 90.0 or dist < 0.5:
                stats["business_signs_skipped"] += 1
                continue
            nx, nz = (rxp - x) / dist, (rzp - z) / dist
            # Sit on the frontage: move toward the street,
            # stopping short of the roadway, and step out of
            # the building footprint AABB when the POI point
            # is deep inside it.
            step = max(0.0, min(dist - 7.0, 16.0))
            sx, sz = x + nx * step, z + nz * step
            while in_building(sx, sz) and step < dist - 3.0:
                step += 1.0
                sx, sz = x + nx * step, z + nz * step
            lines = sign_name_lines(poi["n"])
            cols = max(len(line) for line in lines)
            width = max(3.4, min(10.5, cols * 0.42))
            height = 1.35 if len(lines) > 1 else 1.1
            cy = elev.at(sx, sz) + 4.5
            # Geometry stays in the POI's cell chunk: that is
            # the chunk carrying this sign's atlas texture.
            ch = chunk_for(x, z)
            # Cabinet back + mounts, then the text face.
            ch.box("pole", sx - nx * 0.14, cy, sz - nz * 0.14,
                   width + 0.25, height + 0.25, 0.22,
                   rot=math.atan2(nx, nz))
            panel(ch, sx, cy, sz, nx, nz, width, height, uv)
            stats["business_signs"] += 1
            stats["neon_signs"] += 1
            # Blade sign perpendicular at the fascia edge for
            # food/drink/shop/hotel frontages, readable along
            # the street in both directions.
            cat = poi["k"].split(":", 1)[-1]
            if (cat in blade_kinds or poi["k"].startswith("shop:")
                    ) and hash01(x * 3.1, z * 1.9) < 0.65:
                tx, tz = nz, -nx  # panel right vector
                ex = sx + tx * (width / 2.0 - 0.2)
                ez = sz + tz * (width / 2.0 - 0.2)
                bx, bz = ex + nx * 0.95, ez + nz * 0.95
                bch = ch
                bch.box("pole", bx, cy, bz, 1.35, 1.15, 0.10,
                        rot=math.atan2(-nz, nx))
                panel(bch, bx + tx * 0.07, cy, bz + tz * 0.07,
                      tx, tz, 1.25, 1.05, uv)
                panel(bch, bx - tx * 0.07, cy, bz - tz * 0.07,
                      -tx, -tz, 1.25, 1.05, uv)
                stats["blade_text_signs"] += 1
                stats["blade_signs"] += 1
                stats["neon_signs"] += 1

        for guide in data.get("guides", []):
            x, z = guide["x"], guide["z"]
            if not (CLIP[0] <= x <= CLIP[2]
                    and CLIP[1] <= z <= CLIP[3]):
                continue
            cell = cell_of(x, z)
            atlas = atlases.get(cell)
            uv = atlas["tiles"].get("g:" + guide["osm"]) if atlas else None
            if uv is None:
                stats["guide_signs_skipped"] += 1
                continue
            # Face oncoming traffic: normal against travel dir.
            nx, nz = -guide["dx"], -guide["dz"]
            lines = guide_sign_lines(guide)
            cols = max(len(line) for line in lines)
            width = max(4.6, min(9.5, cols * 0.50))
            height = 1.0 + len(lines) * 0.75
            ground = elev.at(x, z) + (7.0 if guide.get("bridge")
                                      else 0.0)
            cy = ground + 3.6 + height / 2.0
            ch = chunk_for(x, z)
            tx, tz = nz, -nx
            for sgn in (-1, 1):
                px2 = x + tx * sgn * (width / 2.0 - 0.8) - nx * 0.25
                pz2 = z + tz * sgn * (width / 2.0 - 0.8) - nz * 0.25
                ch.box("pole", px2, ground + (cy - ground) / 2.0, pz2,
                       0.22, cy - ground, 0.22)
            ch.box("pole", x - nx * 0.16, cy, z - nz * 0.16,
                   width + 0.25, height + 0.25, 0.24,
                   rot=math.atan2(nx, nz))
            panel(ch, x, cy, z, nx, nz, width, height, uv)
            stats["guide_signs"] += 1
        # Attach atlases to their chunks for write_glb.
        for cell, atlas in atlases.items():
            if cell in chunks:
                chunks[cell].sign_atlas = atlas["png"]


    # Ground: elevation grid, only cells with content or next
    # to content. LOD1 ground is coarse (2x2 per cell).
    content = set(chunks.keys())
    if extra_cells:
        # LOD1 must cover exactly the LOD0 cell set (tree/path-only
        # cells would otherwise fall back to full-detail files).
        content |= set(extra_cells)
    ground_cells = set()
    for (cx, cz) in content:
        for dx in (-1, 0, 1):
            for dz in (-1, 0, 1):
                ground_cells.add((cx + dx, cz + dz))
    for (cx, cz) in sorted(ground_cells):
        if not (CLIP[0] - CELL <= cx * CELL <= CLIP[2]
                and CLIP[1] - CELL <= cz * CELL <= CLIP[3]):
            continue
        ch = chunks.setdefault((cx, cz), Chunk())
        # Coarse LOD1 ground, except at the clip boundary where
        # 2x2 sub-quads would all clip away and hole the edge.
        interior = (CLIP[0] <= cx * CELL and (cx + 1) * CELL <= CLIP[2]
                    and CLIP[1] <= cz * CELL and (cz + 1) * CELL <= CLIP[3])
        n = 8 if detail or not interior else 2
        for i in range(n):
            for j in range(n):
                x0 = cx * CELL + i * CELL / n
                z0 = cz * CELL + j * CELL / n
                x1, z1 = x0 + CELL / n, z0 + CELL / n
                a = (x0, elev.at(x0, z0) - 0.08, z0)
                b = (x1, elev.at(x1, z0) - 0.08, z0)
                c = (x1, elev.at(x1, z1) - 0.08, z1)
                d = (x0, elev.at(x0, z1) - 0.08, z1)
                ch.quad("ground", a, d, c, b)
    return chunks

def write_glb(path, chunk, name, lod=0):
    """GLB with embedded PBR maps. Only materials actually
    present in the chunk are emitted (with their albedo /
    normal / metallic-roughness / emissive PNGs); identical
    PNG bytes are stored once. Returns (bytes, texture_count)."""
    present = [m for m in sorted(chunk.groups, key=lambda m: MAT[m])
               if chunk.groups[m][3]]
    mat_index = {m: i for i, m in enumerate(present)}
    primitives = []
    accessors = []
    buffer_views = []
    bin_parts = []
    offset = 0
    images = []
    textures = []
    image_by_hash = {}

    def add_view(data):
        nonlocal offset
        pad = (4 - len(data) % 4) % 4
        buffer_views.append({"buffer": 0, "byteOffset": offset,
                             "byteLength": len(data)})
        bin_parts.append(data + b"\x00" * pad)
        offset += len(data) + pad
        return len(buffer_views) - 1

    def add_accessor(data, comp_type, typ):
        view = add_view(data)
        elem = {5126: 4, 5125: 4, 5123: 2}[comp_type]
        count = len(data) // (elem * (3 if typ == "VEC3"
                                       else 2 if typ == "VEC2" else 1))
        accessors.append({"bufferView": view, "componentType": comp_type,
                          "count": count, "type": typ})
        return len(accessors) - 1

    def add_texture(png_name, png_bytes):
        digest = hashlib.sha256(png_bytes).digest()
        if digest in image_by_hash:
            return image_by_hash[digest]
        view = add_view(png_bytes)
        images.append({"name": png_name, "mimeType": "image/png",
                       "bufferView": view})
        textures.append({"source": len(images) - 1, "sampler": 0})
        image_by_hash[digest] = len(textures) - 1
        return len(textures) - 1

    materials = []
    for mname in present:
        _n, base_col, emissive, _metallic, _rough = \
            MATERIALS[MAT[mname]]
        if mname == "biz-sign" and chunk.sign_atlas is not None:
            # Per-cell real-name atlas: same PNG as base colour
            # (readable by day) and emissive (blooms at night,
            # factor 2.2). No normal/MR maps -- flat cabinet.
            atlas_tex = add_texture(*chunk.sign_atlas)
            materials.append({
                "name": "hartford-biz-sign", "doubleSided": True,
                "emissiveFactor": list(emissive),
                "emissiveTexture": {"index": atlas_tex},
                "pbrMetallicRoughness": {
                    "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
                    "baseColorTexture": {"index": atlas_tex},
                    "metallicFactor": 0.0, "roughnessFactor": 0.45,
                },
            })
            continue
        spill = mname.startswith("spill-")
        # LOD1 embeds half-resolution maps: at 380 m+ the texel
        # density loss is invisible and the twin stays smaller
        # than LOD0 even in texture-dominated ground cells.
        maps = material_maps(
            mname, max(32, TEX_SIZE[mname] // 2) if lod else None)
        pbr = {
            # Texture carries colour/roughness/metallic; glTF
            # multiplies factor x texture, so factors are 1.
            # Spill is the exception: its map is a white radial
            # falloff (RGB + alpha), tint lives in the factor.
            "baseColorFactor": ([base_col[0], base_col[1],
                                 base_col[2], 0.55] if spill
                                else [1.0, 1.0, 1.0, 1.0]),
            "baseColorTexture": {"index": add_texture(*maps["base"][:2])},
            "metallicFactor": 0.0 if spill else 1.0,
            "roughnessFactor": 1.0,
        }
        if not spill:
            pbr["metallicRoughnessTexture"] = {
                "index": add_texture(*maps["mr"][:2])}
        material = {
            "name": "hartford-" + mname, "doubleSided": True,
            "emissiveFactor": list(emissive),
            "pbrMetallicRoughness": pbr,
        }
        if spill:
            # Additive-ish light pool: alpha-blended radial
            # falloff over the road/pavement, no normal/MR maps
            # (a glow quad has no surface to shade).
            material["alphaMode"] = "BLEND"
        else:
            material["normalTexture"] = {
                "index": add_texture(*maps["normal"][:2]),
                "scale": NORMAL_SCALE.get(mname, 0.55)}
        if "emissive" in maps:
            material["emissiveTexture"] = {
                "index": add_texture(*maps["emissive"][:2])}
        materials.append(material)

    for mat_name in present:
        pos, nor, uv, idx, _cache = chunk.groups[mat_name]
        p_acc = add_accessor(struct.pack("<%df" % len(pos), *pos),
                             5126, "VEC3")
        xs, ys, zs = pos[0::3], pos[1::3], pos[2::3]
        accessors[p_acc]["min"] = [min(xs), min(ys), min(zs)]
        accessors[p_acc]["max"] = [max(xs), max(ys), max(zs)]
        n_acc = add_accessor(struct.pack("<%df" % len(nor), *nor),
                             5126, "VEC3")
        uv_acc = add_accessor(struct.pack("<%df" % len(uv), *uv),
                              5126, "VEC2")
        if len(pos) // 3 < 65536:
            i_acc = add_accessor(struct.pack("<%dH" % len(idx), *idx),
                                 5123, "SCALAR")
        else:
            i_acc = add_accessor(struct.pack("<%dI" % len(idx), *idx),
                                 5125, "SCALAR")
        primitives.append({
            "attributes": {"POSITION": p_acc, "NORMAL": n_acc,
                           "TEXCOORD_0": uv_acc},
            "indices": i_acc, "material": mat_index[mat_name],
            "mode": 4,
        })
    doc = {
        "asset": {"version": "2.0",
                  "generator": "sevynos generate-hartford.py (OSM ODbL data)"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": name, "translation": [0, 0, 0],
                   "rotation": [0, 0, 0, 1], "scale": [1, 1, 1], "mesh": 0}],
        "meshes": [{"name": name, "primitives": primitives}],
        "materials": materials,
        "textures": textures,
        "images": images,
        # Repeat wrap: world-scale UVs tile past 1.0 by design.
        "samplers": [{"magFilter": 9729, "minFilter": 9987,
                      "wrapS": 10497, "wrapT": 10497}],
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": offset}],
    }
    js = json.dumps(doc, separators=(",", ":")).encode()
    js += b" " * ((4 - len(js) % 4) % 4)
    bin_data = b"".join(bin_parts)
    total = 12 + 8 + len(js) + 8 + len(bin_data)
    with open(path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total))
        f.write(struct.pack("<II", len(js), 0x4E4F534A))
        f.write(js)
        f.write(struct.pack("<II", len(bin_data), 0x004E4942))
        f.write(bin_data)
    return os.path.getsize(path), len(images)

def main():
    raw_source = open(os.path.join(HERE, "hartford.json"), "rb").read()
    data = json.loads(raw_source)
    grid = processed_grid(data["elevation"]["grid"])
    elev = Elev(grid)
    deck, deck_stats = deck_offsets(data)
    print("deck: elevated %.2f km, max %.1f m, max grade %.3f"
          % (deck_stats["elevatedKm"], deck_stats["deckMaxM"],
             deck_stats["deckMaxGrade"]))

    # Remove stale hartford chunks (both LODs) from a previous run.
    for f in os.listdir(MODELS):
        if f.startswith("hartford-cell-") and f.endswith(".glb"):
            os.remove(os.path.join(MODELS, f))

    cells = []
    report_lods = {}
    stats0 = {}
    lod0_coords = []
    for lod in (0, 1):
        stats = stats0 if lod == 0 else {}
        chunks = build_chunks(data, elev, lod=lod, stats=stats,
                              extra_cells=lod0_coords if lod == 1 else None,
                              deck=deck)
        if lod == 0:
            lod0_coords = [(c["cx"], c["cz"]) for c in
                           [{"cx": k[0], "cz": k[1]} for k in chunks]]
        suffix = "" if lod == 0 else "-lod1"
        total_bytes = 0
        lod_cells = []
        for (cx, cz) in sorted(chunks):
            chunk = chunks[(cx, cz)]
            if chunk.tris() == 0:
                continue
            fname = "hartford-cell-%d-%d%s.glb" % (cx, cz, suffix)
            size, ntex = write_glb(os.path.join(MODELS, fname), chunk,
                                   fname[:-4], lod=lod)
            total_bytes += size
            entry = {"cx": cx, "cz": cz, "file": fname, "bytes": size,
                     "tris": chunk.tris(), "verts": chunk.verts(),
                     "textures": ntex, "lod": lod}
            lod_cells.append(entry)
            if lod == 0:
                cells.append(entry)
            else:
                for c in cells:
                    if c["cx"] == cx and c["cz"] == cz:
                        c["lod1File"] = fname
                        c["lod1Bytes"] = size
                        c["lod1Tris"] = entry["tris"]
                        c["lod1Verts"] = entry["verts"]
                        c["lod1Textures"] = entry["textures"]
                        break
                else:
                    # LOD1-only cell (ground ring): register it so
                    # the far field has no holes.
                    cells.append({"cx": cx, "cz": cz, "file": fname,
                                  "bytes": size, "tris": entry["tris"],
                                  "verts": entry["verts"],
                                  "textures": ntex, "lod": 1,
                                  "lod1File": fname, "lod1Bytes": size,
                                  "lod1Tris": entry["tris"]})
        report_lods["lod%d" % lod] = {
            "cells": len(lod_cells), "bytes": total_bytes,
            "tris": sum(c["tris"] for c in lod_cells),
            "verts": sum(c["verts"] for c in lod_cells),
        }
        print("lod%d cells %d total %.2f MiB tris %d" % (
            lod, len(lod_cells), total_bytes / 1048576,
            report_lods["lod%d" % lod]["tris"]))
    cells.sort(key=lambda c: (c["cx"], c["cz"]))

    # Re-cook asset-manifest.json: preserve non-hartford
    # entries, but refresh their bytes/sha256 from disk —
    # engine models are re-synced from gen_underground between
    # cooks, and a stale hash fails make-bundles loudly
    # (build29 integration, 2026-12-30).
    manifest_path = os.path.join(HERE, "asset-manifest.json")
    manifest = json.load(open(manifest_path))
    kept = [a for a in manifest["assets"]
            if not os.path.basename(a["path"]).startswith("hartford-cell-")]
    for a in kept:
        raw = open(os.path.join(
            MODELS, os.path.basename(a["path"])), "rb").read()
        a["bytes"] = len(raw)
        a["sha256"] = hashlib.sha256(raw).hexdigest()
    manifest_cells = []
    for c in cells:
        manifest_cells.append((c["file"], c))
        if c.get("lod1File") and c["lod1File"] != c["file"]:
            manifest_cells.append((c["lod1File"],
                                   {"bytes": c["lod1Bytes"],
                                    "tris": c["lod1Tris"],
                                    "verts": c.get("lod1Verts", 0),
                                    "textures": c.get("lod1Textures", 0)}))
    for fname, c in manifest_cells:
        raw = open(os.path.join(MODELS, fname), "rb").read()
        kept.append({
            "bytes": len(raw), "kind": "model",
            "path": "assets/models/" + fname,
            "sha256": hashlib.sha256(raw).hexdigest(),
            "textures": c["textures"], "triangles": c["tris"],
            "vertices": c["verts"],
        })
    kept.sort(key=lambda a: a["path"])
    manifest["assets"] = kept
    manifest["totalBytes"] = sum(a["bytes"] for a in kept)
    with open(manifest_path, "w") as f:
        json.dump(manifest, f, separators=(",", ":"))
        f.write("\n")
    print("manifest assets %d" % len(kept))

    # Deterministic cook report (no timestamps): the gate in
    # city-twin/verify-city-twin.py asserts against this.
    report = {
        "city": "hartford",
        "source": "hartford.json",
        "sourceSha256": hashlib.sha256(raw_source).hexdigest(),
        "attribution": data["meta"]["attribution"],
        "license": data["meta"]["license"],
        "counts": data["meta"]["counts"],
        "cellSize": CELL,
        "clip": list(CLIP),
        "lods": report_lods,
        "facades": dict(sorted(stats0["facades"].items())),
        "windows": stats0["windows"],
        "trees": stats0["trees"],
        "streetTrees": stats0["street_trees"],
        "streetProps": stats0["street_props"],
        "colliders": len(stats0["colliders"]),
        "acUnits": stats0["ac_units"],
        "fireEscapes": stats0["fire_escapes"],
        "storefronts": stats0["storefronts"],
        "crosswalks": stats0["crosswalks"],
        "manholes": stats0["manholes"],
        "rooftopProps": stats0["rooftop_props"],
        "neonSigns": stats0["neon_signs"],
        "bladeSigns": stats0["blade_signs"],
        "rooftopSigns": stats0["rooftop_signs"],
        "spillQuads": stats0["spill_quads"],
        "businessSigns": stats0["business_signs"],
        "bladeTextSigns": stats0["blade_text_signs"],
        "guideSigns": stats0["guide_signs"],
        "businessSignsSkipped": stats0["business_signs_skipped"],
        "guideSignsSkipped": stats0["guide_signs_skipped"],
        "signAtlasCells": stats0["sign_atlas_cells"],
        "signAtlasDropped": stats0["sign_atlas_dropped"],
        "signAtlasBytes": stats0["sign_atlas_bytes"],
        "signData": data["meta"].get("signs"),
        "parkPaths": stats0["park_paths"],
        "bridgePiers": stats0["bridge_piers"],
        "deck": deck_stats,
        "elevation": {
            "source": data["elevation"]["source"],
            "grid": "%dx%d" % (grid["nx"], grid["ny"]),
            "processed": grid.get("processed", ""),
        },
        "bridgeTowers": stats0["bridge_towers"],
        "bridgeCables": stats0["bridge_cables"],
        "landmarkHeightsM": dict(sorted(stats0["landmarks"].items())),
        "goldMarkers": 0,
        "lodPolicy": {
            "lod0MaxDistM": 380, "loadRadiusM": 700,
            "unloadRadiusM": 850, "budgetBytes": 26 * 1024 * 1024,
            "note": "runtime picks LOD1 beyond lod0MaxDistM (hysteresis 40 m); "
                    "resident bytes charged at the selected LOD",
        },
    }
    with open(os.path.join(HERE, "city-twin-report.json"), "w") as f:
        json.dump(report, f, indent=1, sort_keys=True)
        f.write("\n")
    print("city-twin-report.json trees %d piers %d towers %d windows %d" % (
        report["trees"], report["bridgePiers"],
        report["bridgeTowers"], report["windows"]))

    # Trimmed runtime data for the app bundle.
    def inside(x, z):
        return CLIP[0] <= x <= CLIP[2] and CLIP[1] <= z <= CLIP[3]

    roads = []
    for r, offs in zip(data["roads"], deck):
        if r["c"] not in DRIVABLE:
            continue
        if not any(inside(x, z) for x, z in r["p"]):
            continue
        roads.append({
            "n": r["n"], "c": r["c"], "w": r["w"],
            "p": [[round(x, 1), round(z, 1)] for x, z in r["p"]],
            **({"bridge": True} if r.get("bridge") else {}),
            **({"tunnel": True} if r.get("tunnel") else {}),
            **({"ref": r["ref"]} if r.get("ref") else {}),
            **({"layer": r["layer"]} if r.get("layer") else {}),
            # Per-vertex deck offset (m above terrain): the
            # runtime drives terrain+offset, the drawn surface.
            **({"deck": offs} if max(offs) > 0.05 else {}),
        })
    boxes = []
    polys = []
    for b in data["buildings"]:
        if not inside(sum(p[0] for p in b["p"]) / len(b["p"]),
                      sum(p[1] for p in b["p"]) / len(b["p"])):
            continue
        xs = [p[0] for p in b["p"]]
        zs = [p[1] for p in b["p"]]
        h = LANDMARK_HEIGHTS.get(b.get("n") or "", b["h"])
        boxes.append([round(min(xs), 1), round(min(zs), 1),
                      round(max(xs), 1), round(max(zs), 1),
                      round(h, 1)])
        # Exact footprint outline for collision: the AABB of a
        # rotated footprint swallows the street beside it
        # (invisible wall), and insetting it lets the car drive
        # metres into the facade. The polygon is the wall.
        pts = b["p"][:-1] if len(b["p"]) > 1 and b["p"][0] == b["p"][-1] else b["p"]
        polys.append([[round(x, 1), round(z, 1)] for x, z in pts])
    runtime = {
        "attribution": data["meta"]["attribution"],
        "counts": data["meta"]["counts"],
        "cellSize": CELL,
        "clip": list(CLIP),
        "y0": Y0,
        "elevation": grid,
        "landmarks": [{"n": lm["n"], "k": lm["k"],
                       "x": round(lm["x"], 1), "z": round(lm["z"], 1)}
                      for lm in data["landmarks"]
                      if inside(lm["x"], lm["z"])],
        "roads": roads,
        "buildingBoxes": boxes,
        "buildingPolys": polys,
        "colliders": stats0["colliders"],
        "cells": [{"cx": c["cx"], "cz": c["cz"], "file": c["file"],
                   "bytes": c["bytes"],
                   "lod1File": c.get("lod1File", c["file"]),
                   "lod1Bytes": c.get("lod1Bytes", c["bytes"])}
                  for c in cells],
        "landmarkHeightsM": report["landmarkHeightsM"],
        # Real OSM businesses + guide destinations (Wave 4):
        # names/kinds/positions for HUD/minimap/nearest-place;
        # the 3D text signs are baked into the cells above.
        "pois": [{"n": p["n"], "k": p["k"],
                  "x": round(p["x"], 1), "z": round(p["z"], 1),
                  **({"street": p["street"]} if p.get("street")
                     else {})}
                 for p in data.get("pois", [])
                 if inside(p["x"], p["z"])],
        "guides": [{"exit": g.get("exit"), "ref": g.get("ref"),
                    "dest": g["dest"],
                    "x": round(g["x"], 1), "z": round(g["z"], 1)}
                   for g in data.get("guides", [])
                   if inside(g["x"], g["z"])],
    }
    ts = (
        "// GENERATED by v2/apps/assets/underground/generate-hartford.py\n"
        "// from hartford.json (real OpenStreetMap downtown Hartford +\n"
        "// USGS NED elevation + OSM layer decks). Do not edit by\n"
        "// hand; rerun the generator.\n"
        "// " + data["meta"]["attribution"] + "\n"
        "export const HARTFORD_DATA = "
        + json.dumps(runtime, separators=(",", ":"))
        + " as const;\n"
    )
    with open(DATA_TS, "w") as f:
        f.write(ts)
    print("hartford-data.ts %.0f KiB roads %d boxes %d landmarks %d "
          "pois %d guides %d" % (
              len(ts) / 1024, len(roads), len(boxes),
              len(runtime["landmarks"]), len(runtime["pois"]),
              len(runtime["guides"])))
    print("signs: %d business + %d blade + %d guide "
          "(skipped %d/%d, atlas %d cells %.0f KiB, dropped %d)" % (
              stats0["business_signs"], stats0["blade_text_signs"],
              stats0["guide_signs"],
              stats0["business_signs_skipped"],
              stats0["guide_signs_skipped"],
              stats0["sign_atlas_cells"],
              stats0["sign_atlas_bytes"] / 1024,
              stats0["sign_atlas_dropped"]))

def texture_report():
    total = 0
    for mname, *_rest in MATERIALS:
        maps = material_maps(mname)
        parts = []
        subtotal = 0
        for kind in ("base", "normal", "mr", "emissive"):
            if kind in maps:
                png_name, png_bytes, size = maps[kind]
                parts.append("%s %dpx %dB" % (kind, size, len(png_bytes)))
                subtotal += len(png_bytes)
        total += subtotal
        print("%-14s tile %4.1fm  %-52s set %6dB  rough "
              "min %.0f mean %.0f max %.0f puddle %.3f" % (
                  mname, UV_SCALE[mname], " ".join(parts), subtotal,
                  maps["rough_min"], maps["rough_mean"],
                  maps["rough_max"], maps["puddle_frac"]))
    print("all %d material sets: %d bytes (%.1f KiB); a cell "
          "embeds only the materials it uses" % (
              len(MATERIALS), total, total / 1024))
    return total


def self_test():
    """Determinism + PBR contract without hartford.json:
    synthetic chunk with road/wall/park/water geometry, GLB
    written twice must be byte-identical, carry TEXCOORD_0 +
    embedded textures, and baked roughness must sit in the
    dry/wet/puddle spec."""
    import tempfile
    # Roughness spec (dry bake + puddle mask).
    spec = {
        # name: (dry mean range, puddle must exist)
        "asphalt": ((190, 220), True),    # dry 0.85, puddle 0.05
        "pavement": ((205, 235), True),   # dry 0.90
        "roof": ((205, 240), True),
        "park": ((225, 250), False),
        "ground": ((215, 248), False),
        "wall-brick": ((215, 232), False),
        "wall-glass": ((30, 90), False),
        "water": ((10, 35), False),
    }
    for mname, ((lo, hi), puddle) in spec.items():
        maps = material_maps(mname)
        assert lo <= maps["rough_mean"] <= hi, \
            (mname, maps["rough_mean"])
        if puddle:
            assert maps["rough_min"] <= 20, (mname, maps["rough_min"])
            assert 0.005 < maps["puddle_frac"] < 0.35, \
                (mname, maps["puddle_frac"])
        for kind in ("base", "normal", "mr"):
            size = maps[kind][2]
            assert size & (size - 1) == 0, (mname, kind, size)
    # Albedo is never flat colour (spill radial is exempt: a
    # smooth falloff legitimately compresses small).
    for mname, *_rest in MATERIALS:
        png = material_maps(mname)["base"][1]
        # biz-sign's procedural stand-in is flat by design;
        # the real per-cell atlas carries the text.
        floor = 120 if mname.startswith("spill-") \
            or mname == "biz-sign" else 400
        assert len(png) > floor, (mname, len(png))
    assert max(MATERIALS[MAT["paint-white"]][2]) <= 0.05
    assert max(MATERIALS[MAT["paint"]][2]) <= 0.05
    for mname in NEON:
        assert max(MATERIALS[MAT[mname]][2]) > 1.25, mname

    def build():
        ch = Chunk()
        ch.quad("asphalt", (0, 0, 0), (16, 0, 0), (16, 0, 16),
                (0, 0, 16))
        ch.quad("pavement", (16, 0.1, 0), (20, 0.1, 0),
                (20, 0.1, 16), (16, 0.1, 16))
        ch.box("wall-brick", 8, 6, 24, 16, 12, 10)
        ch.box("wall-glass", 28, 10, 24, 12, 20, 12)
        ch.quad("park", (24, 0, 0), (40, 0, 0), (40, 0, 16),
                (24, 0, 16))
        ch.quad("water", (44, 0, 0), (76, 0, 0), (76, 0, 32),
                (44, 0, 32))
        ch.quad("win-warm", (4, 4, 18.9), (5.5, 4, 18.9),
                (5.5, 5.7, 18.9), (4, 5.7, 18.9),
                normal=(0, 0, -1), uvs=[(0, 1), (1, 1), (1, 0), (0, 0)])
        ch.quad("neon-pink", (6, 4, 18.9), (9.6, 4, 18.9),
                (9.6, 4.8, 18.9), (6, 4.8, 18.9),
                normal=(0, 0, -1), uvs=[(0, 1), (1, 1), (1, 0), (0, 0)])
        ch.quad("shop-glass-0", (10, 0.5, 18.9), (13.2, 0.5, 18.9),
                (13.2, 3.0, 18.9), (10, 3.0, 18.9),
                normal=(0, 0, -1), uvs=[(0, 1), (1, 1), (1, 0), (0, 0)])
        # Real-name sign atlas (Wave 4): synthetic POI + guide.
        atlases = build_sign_atlases({
            "pois": [{"n": "Dunkin'", "k": "amenity:fast_food",
                      "x": 10.0, "z": 10.0, "osm": "node/1"},
                     {"n": "Barnes & Noble", "k": "shop:books",
                      "x": 30.0, "z": 10.0, "osm": "node/2"}],
            "guides": [{"exit": "30", "ref": "I 84 East",
                        "dest": ["East Hartford", "Boston"],
                        "x": 60.0, "z": 10.0, "dx": 1.0, "dz": 0.0,
                        "osm": "way/3"}],
        })
        atlas = atlases[(0, 0)]
        assert atlas["dropped"] == 0 and len(atlas["tiles"]) == 3
        assert atlas["png"][1][:8] == b"\x89PNG\r\n\x1a\n"
        ch.sign_atlas = atlas["png"]
        uv = atlas["tiles"]["b:node/1"]
        ch.quad("biz-sign", (14, 4, 18.9), (20, 4, 18.9),
                (20, 5.1, 18.9), (14, 5.1, 18.9),
                normal=(0, 0, -1),
                uvs=[(uv[0], uv[3]), (uv[2], uv[3]),
                     (uv[2], uv[1]), (uv[0], uv[1])])
        ch.quad("spill-warm", (2, 0.22, 2), (10, 0.22, 2),
                (10, 0.22, 10), (2, 0.22, 10),
                normal=(0, 1, 0), uvs=[(0, 0), (1, 0), (1, 1), (0, 1)])
        return ch

    assert sign_name_lines("Dunkin'") == ["DUNKIN'"]
    assert len(sign_name_lines(
        "Abraham A. Ribicoff Federal Building and U.S. Courthouse")) == 2
    assert sign_color("amenity:place_of_worship", 0, 0) == SIGN_WARM
    assert sign_color("amenity:bank", 0, 0) == SIGN_COOL
    assert guide_sign_lines({"exit": "30", "ref": "I 84 East",
                             "dest": ["Boston"]}) == \
        ["EXIT 30", "I 84 EAST", "BOSTON"]
    hashes = []
    with tempfile.TemporaryDirectory() as td:
        for i in range(2):
            path = os.path.join(td, "cell-%d.glb" % i)
            size, ntex = write_glb(path, build(), "self-test-cell")
            raw = open(path, "rb").read()
            hashes.append(hashlib.sha256(raw).hexdigest())
            assert size == len(raw) and ntex >= 7 * 3, (size, ntex)
            jlen = struct.unpack("<I", raw[12:16])[0]
            doc = json.loads(raw[20:20 + jlen])
            assert len(doc["images"]) == ntex
            assert doc["samplers"][0]["wrapS"] == 10497
            for prim in doc["meshes"][0]["primitives"]:
                assert "TEXCOORD_0" in prim["attributes"]
            for mat in doc["materials"]:
                pbr = mat["pbrMetallicRoughness"]
                assert "baseColorTexture" in pbr
                if mat["name"] == "hartford-biz-sign":
                    # Atlas cabinet: emissive = base atlas, no
                    # normal/MR maps, factor clears bloom.
                    assert "emissiveTexture" in mat
                    assert max(mat["emissiveFactor"]) > 1.25
                    continue
                assert pbr["roughnessFactor"] == 1.0
                if mat["name"].startswith("hartford-spill-"):
                    assert mat.get("alphaMode") == "BLEND", mat
                    assert pbr["baseColorFactor"][3] < 1.0
                else:
                    assert "metallicRoughnessTexture" in pbr
                    assert "normalTexture" in mat
                    assert "alphaMode" not in mat
            by_name = {m["name"]: m for m in doc["materials"]}
            # Neon clears the 1.25 bloom threshold; road paint
            # no longer glows like a slab.
            assert max(by_name["hartford-neon-pink"]
                       ["emissiveFactor"]) > 1.25
            assert "hartford-shop-glass-0" in by_name
            names = [m["name"] for m in doc["materials"]]
            assert "hartford-asphalt" in names
            assert "hartford-gold" not in names  # present-only
    assert hashes[0] == hashes[1], "generator must be deterministic"
    # Facade recipes are per-type and deterministic.
    f_office = facade_for({"t": "office"}, 80.0, 0.1)
    f_house = facade_for({"t": "house"}, 7.0, 0.1)
    f_church = facade_for({"t": "church"}, 20.0, 0.1)
    assert f_office[7] == "office" and f_house[7] == "house"
    assert f_church[4] != f_house[4]  # tall church windows
    assert facade_for({"t": "office"}, 80.0, 0.1) == f_office
    assert facade_for({"t": "parking"}, 12.0, 0.5)[3] == 0.0
    # LOD1 is a strict massing subset; no gold markers anywhere.
    synth = {
        "roads": [{"n": "Main", "c": "primary", "w": 12,
                   "p": [[-100, 0], [100, 0]]}],
        "buildings": [{"t": "office", "h": 60, "n": "Tower",
                       "p": [[-20, -60], [20, -60], [20, -30], [-20, -30],
                             [-20, -60]]}],
        "landmarks": [{"n": "Nowhere", "k": "park", "x": 0, "z": 80}],
        "water": [], "parks": [{"n": "Bushnell Park", "k": "park",
                                "p": [[-90, 40], [90, 40], [90, 160],
                                      [-90, 160], [-90, 40]]}],
    }
    flat = Elev({"nx": 2, "ny": 2, "x_min": -500, "x_max": 500,
                 "z_min": -500, "z_max": 500,
                 "values_m": [[10, 10], [10, 10]]})
    st0, st1 = {}, {}
    c0 = build_chunks(synth, flat, lod=0, stats=st0)
    c1 = build_chunks(synth, flat, lod=1, stats=st1)
    t0 = sum(c.tris() for c in c0.values())
    t1 = sum(c.tris() for c in c1.values())
    assert 0 < t1 < t0, (t0, t1)
    assert st0["trees"] > 0 and st1["trees"] == 0
    assert st0["windows"] > 0 and st1["windows"] == 0
    for chunks in (c0, c1):
        for c in chunks.values():
            assert "gold" not in c.groups or not c.groups["gold"][3], \
                "gold landmark markers must not be cooked"
    # Deck solver: mainline plateaus, ramp grades, street stays.
    deck_data = {"roads": [
        {"n": None, "c": "motorway", "w": 14, "ref": "I 84",
         "p": [[-400, 0], [-200, 0], [0, 0], [200, 0]]},
        {"n": None, "c": "motorway_link", "w": 7,
         "p": [[0, 0], [60, 60], [120, 140], [160, 240]]},
        {"n": "Main", "c": "primary", "w": 12,
         "p": [[160, 240], [160, 400]]},
        {"n": None, "c": "primary", "w": 12, "bridge": True,
         "layer": 1, "p": [[-300, -200], [-300, 0], [-300, 200]]},
    ]}
    offs, dstats = deck_offsets(deck_data)
    assert offs[0][1] > 5.5 and offs[0][2] > 5.5, offs[0]
    assert 0.5 < offs[1][1] < 6.5, offs[1]  # ramp mid-grade
    assert offs[1][-1] < 1.5 and offs[2][-1] < 0.5, (offs[1], offs[2])
    assert offs[3][1] > 4.5, offs[3]  # bridge over mainline level
    assert dstats["elevatedKm"] > 0.5, dstats
    print("self-test ok: deterministic GLB sha256 %s" % hashes[0][:16])
    texture_report()


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        self_test()
    elif "--texture-report" in sys.argv:
        texture_report()
    else:
        main()
