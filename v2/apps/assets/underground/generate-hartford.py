#!/usr/bin/env python3
"""Generate Sevyn Underground "Hartford" free-roam assets from
hartford.json (real OpenStreetMap downtown Hartford + SRTM
elevation; see hartford.json meta.attribution, ODbL 1.0).

Outputs (all committed; rerun after replacing hartford.json):
  models/hartford-cell-<cx>-<cz>.glb  one streaming chunk per
      256 m cell: elevation ground, road ribbons + centre paint,
      extruded building footprints with lit windows, parks,
      Connecticut River, streetlights, landmark markers and
      simple original hand-modelled Capitol dome / Memorial
      Arch / Old State House cupola silhouettes.
  asset-manifest.json                 re-cooked entries for the
      new chunks (existing entries preserved verbatim).
  ../../src/underground/hartford-data.ts
      trimmed runtime data bundled in the app JS: attribution,
      elevation grid, landmarks, drivable roads (nearest-road
      label / reset), building collision AABBs, cell index.

Geometry is original procedural work from OSM shapes; no EA/NFS
assets. Building heights are real only where hartford.json says
hs starts with "tag:" (94/1142); the rest are labelled estimates
in the source data. Bridge decks are raised a flat +7 m over
local terrain (approximation, labelled in-game).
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
    ("paint", (0.85, 0.78, 0.45), (0.25, 0.22, 0.10), 0.0, 0.65),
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
    ("win-warm", (0.45, 0.30, 0.12), (1.0, 0.62, 0.25), 0.0, 0.35),
    ("win-cool", (0.20, 0.32, 0.45), (0.45, 0.70, 1.0), 0.0, 0.35),
    ("win-dark", (0.05, 0.08, 0.12), (0, 0, 0), 0.5, 0.18),
    ("gold", (0.55, 0.40, 0.10), (0.45, 0.30, 0.05), 0.9, 0.32),
    ("marble", (0.62, 0.60, 0.55), (0.04, 0.04, 0.03), 0.0, 0.55),
    ("lamp", (0.5, 0.4, 0.2), (1.0, 0.72, 0.38), 0.0, 0.4),
    ("pole", (0.10, 0.10, 0.12), (0, 0, 0), 0.7, 0.45),
]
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
}
# Albedo edge length (px, power of two). Normal/MR are half.
TEX_SIZE = {
    "asphalt": 128, "pavement": 128, "ground": 64, "park": 64,
    "water": 128, "roof": 64, "marble": 128,
    "wall-brick": 128, "wall-stone": 128, "wall-concrete": 128,
    "wall-glass": 128, "wall-dark": 128, "wall-sand": 128,
    "wall-slate": 128, "wall-white": 128,
    "paint": 64, "win-warm": 64, "win-cool": 64, "win-dark": 64,
    "gold": 64, "lamp": 64, "pole": 64,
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
    elif name == "paint":
        wear = _clamp01((grain - 0.45) / 0.3)
        col = tuple(c * (0.92 + fine * 0.14) for c in col)
        col = _blend3(col, (70, 68, 62), wear * 0.55)
        height = fine * 0.2
        rough = _lerp(166.0, 217.0, wear)
    elif name in ("win-warm", "win-cool", "win-dark"):
        frame = u < 0.07 or u > 0.93 or v < 0.06 or v > 0.94 or \
            abs(u - 0.5) < 0.025
        blinds = 0.55 + 0.45 * math.sin(v * 14 * 2 * math.pi)
        curtain = _clamp01((n1(u, v) - 0.5) / 0.25)
        col = tuple(c * (0.75 + blinds * 0.35) for c in col)
        col = _blend3(col, (150, 140, 124), curtain * 0.35)
        if frame:
            col = (44, 46, 52)
        height = 0.1 - (0.5 if frame else 0.0)
        if name == "win-dark":
            rough, metal = 46.0, 128.0
            shine = _clamp01(1.0 - abs((u + v * 0.7) % 0.6 - 0.3) * 5.0)
            col = tuple(c + shine * 30 for c in col)
        else:
            rough, metal = 89.0, 0.0
            glow = (0.35 + blinds * 0.55) * (1.0 - curtain * 0.4)
            emissive = (0, 0, 0) if frame else \
                tuple(255 * glow for _ in range(3))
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
    return col, height, rough, metal, emissive


_MAPS_CACHE = {}


def material_maps(name):
    """{base, normal, mr, emissive?} -> (png_name, png_bytes,
    size) plus raw roughness stats for tests/report. Cached:
    every cell embeds byte-identical maps for a material."""
    if name in _MAPS_CACHE:
        return _MAPS_CACHE[name]
    size = TEX_SIZE[name]
    seed = 0x5EED + MAT[name] * 0x1F3D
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
            col, hgt, rgh, met, emi = _surface_pixel(
                name, u, v, n1, n2, n3, speckle)
            i = (y * size + x) * 4
            albedo[i] = max(0, min(255, int(col[0])))
            albedo[i + 1] = max(0, min(255, int(col[1])))
            albedo[i + 2] = max(0, min(255, int(col[2])))
            albedo[i + 3] = 255
            height[y * size + x] = hgt
            rough[y * size + x] = rgh
            metal[y * size + x] = met
            if emi is not None:
                has_emissive = True
                emissive[i] = max(0, min(255, int(emi[0])))
                emissive[i + 1] = max(0, min(255, int(emi[1])))
                emissive[i + 2] = max(0, min(255, int(emi[2])))
                emissive[i + 3] = 255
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
                 _png_encode(size, size, bytes(albedo), 18), size),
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
                            _png_encode(size, size, bytes(emissive), 10),
                            size)
    _MAPS_CACHE[name] = maps
    return maps



def hash01(*vals):
    h = 2166136261
    for v in vals:
        h = ((h ^ (int(v * 10) & 0xFFFFFFFF)) * 16777619) & 0xFFFFFFFF
    return (h % 10000) / 10000.0


def processed_grid(grid):
    """SRTM downtown samples bounce off towers: the source grid
    has a fake 32 m plateau over Main St (real ~12 m). A 5x5
    median + 3x3 blur removes the spike cluster while keeping
    the real river-low / Capitol-terrace-high shape. Labelled
    in-game as smoothed SRTM."""
    v = [row[:] for row in grid["values_m"]]
    ny, nx = len(v), len(v[0])
    med = [[0.0] * nx for _ in range(ny)]
    for y in range(ny):
        for x in range(nx):
            vals = sorted(
                v[min(max(y + dy, 0), ny - 1)][min(max(x + dx, 0), nx - 1)]
                for dy in range(-2, 3) for dx in range(-2, 3))
            med[y][x] = vals[len(vals) // 2]
    out = [[0.0] * nx for _ in range(ny)]
    for y in range(ny):
        for x in range(nx):
            vals = [med[min(max(y + dy, 0), ny - 1)][min(max(x + dx, 0), nx - 1)]
                    for dy in range(-1, 2) for dx in range(-1, 2)]
            out[y][x] = round(sum(vals) / len(vals), 2)
    return {**grid, "values_m": out,
            "processed": "5x5 median + 3x3 blur over SRTM (tower spikes)"}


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


class Chunk:
    """Triangles grouped by material: mat -> (positions, normals, uvs, indices)."""

    def __init__(self):
        self.groups = {}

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


def build_chunks(data, elev):
    chunks = {}

    def chunk_for(x, z):
        return chunks.setdefault(cell_of(x, z), Chunk())

    # Parks + water (skip underground tunnel conduits).
    for park in data["parks"]:
        poly = park["p"]
        cxm = sum(p[0] for p in poly) / len(poly)
        czm = sum(p[1] for p in poly) / len(poly)
        ch = chunk_for(cxm, czm)
        tris, pts = earcut(poly)
        for ia, ib, ic in tris:
            tri = [(pts[k][0], elev.at(pts[k][0], pts[k][1]) + 0.03, pts[k][1])
                   for k in (ia, ib, ic)]
            ch.tri("park", tri[0], tri[2], tri[1])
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

    # Roads: ribbons. Drivable asphalt + centre paint; footways
    # as pavement detail; steps/cycleway/path skipped (labelled).
    for road in data["roads"]:
        cls = road["c"]
        if cls in ("steps", "cycleway", "path", "elevator"):
            continue
        mat = "pavement" if cls == "footway" else "asphalt"
        half = max(road["w"], 2.0) / 2.0
        pts = road["p"]
        bridge = bool(road.get("bridge"))
        for i in range(len(pts) - 1):
            (x0, z0), (x1, z1) = pts[i], pts[i + 1]
            dx, dz = x1 - x0, z1 - z0
            ln = math.hypot(dx, dz)
            if ln < 0.5:
                continue
            px, pz = -dz / ln * half, dx / ln * half
            y0 = elev.at(x0, z0) + 0.06 + (7.0 if bridge else 0.0)
            y1 = elev.at(x1, z1) + 0.06 + (7.0 if bridge else 0.0)
            ch = chunk_for((x0 + x1) / 2, (z0 + z1) / 2)
            ch.quad(mat,
                    (x0 - px, y0, z0 - pz), (x0 + px, y0, z0 + pz),
                    (x1 + px, y1, z1 + pz), (x1 - px, y1, z1 - pz))
            if bridge and i % 2 == 0:
                my = min(y0, y1)
                ch.box("pole", (x0 + x1) / 2, my / 2 - 0.5, (z0 + z1) / 2,
                       1.6, max(my, 1.0), 1.6)
            if cls in PAINTED:
                # Centre dashes every ~9 m.
                steps = max(1, int(ln // 9))
                for s in range(steps):
                    t0 = (s * 9 + 1.0) / ln
                    t1 = min((s * 9 + 4.0) / ln, 1.0)
                    if t1 <= t0:
                        continue
                    ax, az = x0 + dx * t0, z0 + dz * t0
                    bx, bz = x0 + dx * t1, z0 + dz * t1
                    ay = y0 + (y1 - y0) * t0 + 0.03
                    by = y0 + (y1 - y0) * t1 + 0.03
                    qx, qz = -dz / ln * 0.14, dx / ln * 0.14
                    ch.quad("paint",
                            (ax - qx, ay, az - qz), (ax + qx, ay, az + qz),
                            (bx + qx, by, bz + qz), (bx - qx, by, bz - qz))
            # Streetlights on bigger roads every ~36 m.
            if cls in ("primary", "secondary", "tertiary") and ln > 8:
                count = int(ln // 48)
                for s in range(count):
                    t = (s * 48 + 24) / ln
                    lx = x0 + dx * t + px * 1.05
                    lz = z0 + dz * t + pz * 1.05
                    ly = elev.at(lx, lz)
                    ch.box("pole", lx, ly + 3.0, lz, 0.18, 6.0, 0.18)
                    ch.box("lamp", lx, ly + 6.1, lz, 0.55, 0.22, 0.55)

    # Buildings: extruded footprints + seeded lit windows.
    for b in data["buildings"]:
        poly = b["p"]
        if len(poly) < 3:
            continue
        cxm = sum(p[0] for p in poly) / len(poly)
        czm = sum(p[1] for p in poly) / len(poly)
        ch = chunk_for(cxm, czm)
        base = elev.at(cxm, czm) - 0.4
        height = max(b["h"], 2.5)
        top = base + height
        seed = hash01(cxm, czm)
        wall = WALLS[int(seed * len(WALLS)) % len(WALLS)]
        if b.get("t") in ("office", "commercial") and height > 40:
            wall = "wall-glass"
        if b.get("n") and "Capitol" in b["n"]:
            wall = "marble"
        pts = poly[:-1] if len(poly) > 1 and poly[0] == poly[-1] else poly
        # Ensure CCW in xz (x east, z south) for outward walls.
        if signed_area(pts) < 0:
            pts = pts[::-1]
        windows = 0
        for i in range(len(pts)):
            x0, z0 = pts[i]
            x1, z1 = pts[(i + 1) % len(pts)]
            dx, dz = x1 - x0, z1 - z0
            ln = math.hypot(dx, dz)
            if ln < 0.3:
                continue
            # Outward normal for CCW (x,z-south) ring.
            nx, nz = dz / ln, -dx / ln
            ch.quad(wall, (x0, base, z0), (x1, base, z1),
                    (x1, top, z1), (x0, top, z0),
                    normal=(nx, 0, nz))
            # Windows.
            if height < 5 or ln < 5 or windows > 900:
                continue
            floors = int((height - 2.5) // 3.2)
            cols = int(ln // 4.4)
            for f in range(floors):
                wy = base + 2.2 + f * 3.2
                for cix in range(cols):
                    if windows > 900:
                        break
                    r = hash01(cxm + f * 7.1, czm + cix * 13.7 + i)
                    if r < 0.55:
                        continue  # unlit: wall shows through
                    mat = "win-warm" if r < 0.82 else (
                        "win-cool" if r < 0.94 else "win-dark")
                    t = (cix + 0.5) / cols
                    wx, wz = x0 + dx * t, z0 + dz * t
                    ux, uz = dx / ln * 0.75, dz / ln * 0.75
                    ox, oz = nx * 0.07, nz * 0.07
                    ch.quad(mat,
                            (wx - ux + ox, wy, wz - uz + oz),
                            (wx + ux + ox, wy, wz + uz + oz),
                            (wx + ux + ox, wy + 1.7, wz + uz + oz),
                            (wx - ux + ox, wy + 1.7, wz - uz + oz),
                            normal=(nx, 0, nz),
                            uvs=[(0, 1), (1, 1), (1, 0), (0, 0)])
                    windows += 1
        tris, rpts = earcut(pts)
        for ia, ib, ic in tris:
            tri = [(rpts[k][0], top, rpts[k][1]) for k in (ia, ib, ic)]
            ch.tri("roof", tri[0], tri[2], tri[1])
        # Parapet lip on taller blocks.
        if height > 12:
            for i in range(len(pts)):
                x0, z0 = pts[i]
                x1, z1 = pts[(i + 1) % len(pts)]
                if math.hypot(x1 - x0, z1 - z0) < 0.3:
                    continue
                ch.quad("roof", (x0, top, z0), (x1, top, z1),
                        (x1, top + 0.7, z1), (x0, top + 0.7, z0))

    # Landmark markers: gold diamond + pillar at every landmark.
    for lm in data["landmarks"]:
        x, z = lm["x"], lm["z"]
        ch = chunk_for(x, z)
        y = elev.at(x, z)
        ch.box("gold", x, y + 7.0, z, 0.28, 14.0, 0.28)
        cy = y + 15.2
        r = 1.15
        top_p, bot_p = (x, cy + r, z), (x, cy - r, z)
        ring = [(x + r, cy, z), (x, cy, z + r), (x - r, cy, z), (x, cy, z - r)]
        for i in range(4):
            ch.tri("gold", top_p, ring[i], ring[(i + 1) % 4])
            ch.tri("gold", bot_p, ring[(i + 1) % 4], ring[i])

    # Hand-modelled silhouettes (original, simple): Capitol dome,
    # Memorial Arch, Old State House cupola. Positions from OSM
    # landmarks; shapes are approximations, labelled in-game.
    def landmark(name):
        for lm in data["landmarks"]:
            if lm["n"] == name:
                return lm["x"], lm["z"]
        return None

    pos = landmark("Connecticut State Capitol")
    if pos:
        x, z = pos
        ch = chunk_for(x, z)
        y = elev.at(x, z)
        # Drum + gold dome (cone stack) above the extruded base.
        for i, (r, h) in enumerate([(11, 6), (9.5, 5), (7.5, 5), (5, 4.5), (2.6, 4)]):
            cy = y + 24 + i * 4.6
            seg = 14
            for s in range(seg):
                a0, a1 = s / seg * 2 * math.pi, (s + 1) / seg * 2 * math.pi
                ch.quad("gold" if i > 0 else "marble",
                        (x + r * math.cos(a0), cy, z + r * math.sin(a0)),
                        (x + r * math.cos(a1), cy, z + r * math.sin(a1)),
                        (x + r * 0.82 * math.cos(a1), cy + h, z + r * 0.82 * math.sin(a1)),
                        (x + r * 0.82 * math.cos(a0), cy + h, z + r * 0.82 * math.sin(a0)))
        ch.box("gold", x, y + 50, z, 0.7, 6.0, 0.7)
    pos = landmark("Soldiers and Sailors Memorial Arch")
    if pos:
        x, z = pos
        ch = chunk_for(x, z)
        y = elev.at(x, z)
        ch.box("marble", x - 5.5, y + 11, z, 3.2, 22, 3.2)
        ch.box("marble", x + 5.5, y + 11, z, 3.2, 22, 3.2)
        ch.box("marble", x, y + 24.5, z, 15.5, 5.0, 3.6)
        ch.box("gold", x, y + 28.2, z, 4.0, 2.4, 2.0)
    pos = landmark("Old State House")
    if pos:
        x, z = pos
        ch = chunk_for(x, z)
        y = elev.at(x, z)
        ch.box("marble", x, y + 17, z, 5.0, 6.0, 5.0)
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

    # Ground: elevation grid, only cells with content or next
    # to content (the map edge is labelled in-game; empty far
    # cells would bloat the bundle for nothing).
    content = set(chunks.keys())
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
        n = 8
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

    # Drop empty ground-only far cells with nothing else? Keep:
    # ground continuity matters when driving. But prune cells
    # whose ground is all water-level and no other geometry.
    return chunks


def write_glb(path, chunk, name):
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
        _n, _base, emissive, _metallic, _rough = \
            MATERIALS[MAT[mname]]
        maps = material_maps(mname)
        pbr = {
            # Texture carries colour/roughness/metallic; glTF
            # multiplies factor x texture, so factors are 1.
            "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
            "baseColorTexture": {"index": add_texture(*maps["base"][:2])},
            "metallicFactor": 1.0,
            "roughnessFactor": 1.0,
            "metallicRoughnessTexture": {
                "index": add_texture(*maps["mr"][:2])},
        }
        material = {
            "name": "hartford-" + mname, "doubleSided": True,
            "emissiveFactor": list(emissive),
            "normalTexture": {
                "index": add_texture(*maps["normal"][:2]),
                "scale": NORMAL_SCALE.get(mname, 0.55)},
            "pbrMetallicRoughness": pbr,
        }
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
    data = json.load(open(os.path.join(HERE, "hartford.json")))
    grid = processed_grid(data["elevation"]["grid"])
    elev = Elev(grid)
    chunks = build_chunks(data, elev)

    # Remove stale hartford chunks from a previous run.
    for f in os.listdir(MODELS):
        if f.startswith("hartford-cell-") and f.endswith(".glb"):
            os.remove(os.path.join(MODELS, f))

    cells = []
    total_bytes = 0
    for (cx, cz) in sorted(chunks):
        chunk = chunks[(cx, cz)]
        if chunk.tris() == 0:
            continue
        fname = "hartford-cell-%d-%d.glb" % (cx, cz)
        size, ntex = write_glb(os.path.join(MODELS, fname), chunk,
                               fname[:-4])
        total_bytes += size
        cells.append({"cx": cx, "cz": cz, "file": fname, "bytes": size,
                      "tris": chunk.tris(), "verts": chunk.verts(),
                      "textures": ntex})
    print("cells %d total %.2f MiB tris %d" % (
        len(cells), total_bytes / 1048576,
        sum(c["tris"] for c in cells)))

    # Re-cook asset-manifest.json: preserve non-hartford entries.
    manifest_path = os.path.join(HERE, "asset-manifest.json")
    manifest = json.load(open(manifest_path))
    kept = [a for a in manifest["assets"]
            if not os.path.basename(a["path"]).startswith("hartford-cell-")]
    for c in cells:
        raw = open(os.path.join(MODELS, c["file"]), "rb").read()
        kept.append({
            "bytes": len(raw), "kind": "model",
            "path": "assets/models/" + c["file"],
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

    # Trimmed runtime data for the app bundle.
    def inside(x, z):
        return CLIP[0] <= x <= CLIP[2] and CLIP[1] <= z <= CLIP[3]

    roads = []
    for r in data["roads"]:
        if r["c"] not in DRIVABLE:
            continue
        if not any(inside(x, z) for x, z in r["p"]):
            continue
        roads.append({
            "n": r["n"], "c": r["c"], "w": r["w"],
            "p": [[round(x, 1), round(z, 1)] for x, z in r["p"]],
            **({"bridge": True} if r.get("bridge") else {}),
        })
    boxes = []
    for b in data["buildings"]:
        if not inside(sum(p[0] for p in b["p"]) / len(b["p"]),
                      sum(p[1] for p in b["p"]) / len(b["p"])):
            continue
        xs = [p[0] for p in b["p"]]
        zs = [p[1] for p in b["p"]]
        boxes.append([round(min(xs), 1), round(min(zs), 1),
                      round(max(xs), 1), round(max(zs), 1),
                      round(b["h"], 1)])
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
        "cells": [{"cx": c["cx"], "cz": c["cz"], "file": c["file"],
                   "bytes": c["bytes"]} for c in cells],
    }
    ts = (
        "// GENERATED by v2/apps/assets/underground/generate-hartford.py\n"
        "// from hartford.json (real OpenStreetMap downtown Hartford +\n"
        "// SRTM elevation). Do not edit by hand; rerun the generator.\n"
        "// " + data["meta"]["attribution"] + "\n"
        "export const HARTFORD_DATA = "
        + json.dumps(runtime, separators=(",", ":"))
        + " as const;\n"
    )
    with open(DATA_TS, "w") as f:
        f.write(ts)
    print("hartford-data.ts %.0f KiB roads %d boxes %d landmarks %d" % (
        len(ts) / 1024, len(roads), len(boxes), len(runtime["landmarks"])))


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
    # Albedo is never flat colour.
    for mname, *_rest in MATERIALS:
        png = material_maps(mname)["base"][1]
        assert len(png) > 400, (mname, len(png))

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
        return ch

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
                assert "metallicRoughnessTexture" in pbr
                assert pbr["roughnessFactor"] == 1.0
                assert "normalTexture" in mat
            names = [m["name"] for m in doc["materials"]]
            assert "hartford-asphalt" in names
            assert "hartford-gold" not in names  # present-only
    assert hashes[0] == hashes[1], "generator must be deterministic"
    print("self-test ok: deterministic GLB sha256 %s" % hashes[0][:16])
    texture_report()


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        self_test()
    elif "--texture-report" in sys.argv:
        texture_report()
    else:
        main()
