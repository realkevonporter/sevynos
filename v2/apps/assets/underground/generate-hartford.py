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

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, "models")
DATA_TS = os.path.join(HERE, "..", "..", "src", "underground", "hartford-data.ts")
CELL = 256.0
# Clip rect (metres from downtown centre): downtown + Capitol +
# riverfront + Colt. OSM ways crossing the source bbox carry full
# geometry kilometres out; the game map is this rect, labelled.
CLIP = (-1050.0, -1150.0, 1600.0, 1350.0)  # minx, minz, maxx, maxz
Y0 = 4.0  # river level: game y = elevation - Y0

# name -> (baseColor rgb, emissive rgb, metallic, roughness)
MATERIALS = [
    ("ground", (0.055, 0.065, 0.075), (0, 0, 0), 0.0, 1.0),
    ("asphalt", (0.045, 0.048, 0.058), (0, 0, 0), 0.0, 0.92),
    ("pavement", (0.16, 0.17, 0.19), (0, 0, 0), 0.0, 1.0),
    ("paint", (0.85, 0.78, 0.45), (0.25, 0.22, 0.10), 0.0, 0.8),
    ("park", (0.05, 0.16, 0.07), (0, 0, 0), 0.0, 1.0),
    ("water", (0.03, 0.10, 0.20), (0.01, 0.05, 0.12), 0.35, 0.25),
    ("roof", (0.07, 0.07, 0.09), (0, 0, 0), 0.0, 1.0),
    ("wall-brick", (0.30, 0.14, 0.10), (0, 0, 0), 0.0, 0.95),
    ("wall-stone", (0.42, 0.39, 0.34), (0, 0, 0), 0.0, 0.9),
    ("wall-concrete", (0.30, 0.31, 0.34), (0, 0, 0), 0.0, 0.95),
    ("wall-glass", (0.08, 0.14, 0.20), (0.01, 0.03, 0.05), 0.6, 0.3),
    ("wall-dark", (0.13, 0.13, 0.16), (0, 0, 0), 0.1, 0.9),
    ("wall-sand", (0.45, 0.36, 0.24), (0, 0, 0), 0.0, 0.95),
    ("wall-slate", (0.16, 0.20, 0.26), (0, 0, 0), 0.2, 0.8),
    ("wall-white", (0.55, 0.56, 0.58), (0, 0, 0), 0.0, 0.9),
    ("win-warm", (0.45, 0.30, 0.12), (1.0, 0.62, 0.25), 0.0, 0.6),
    ("win-cool", (0.20, 0.32, 0.45), (0.45, 0.70, 1.0), 0.0, 0.6),
    ("win-dark", (0.05, 0.08, 0.12), (0, 0, 0), 0.5, 0.35),
    ("gold", (0.55, 0.40, 0.10), (0.45, 0.30, 0.05), 0.7, 0.35),
    ("marble", (0.62, 0.60, 0.55), (0.04, 0.04, 0.03), 0.0, 0.85),
    ("lamp", (0.5, 0.4, 0.2), (1.0, 0.72, 0.38), 0.0, 0.5),
    ("pole", (0.10, 0.10, 0.12), (0, 0, 0), 0.6, 0.5),
]
MAT = {name: i for i, (name, *_rest) in enumerate(MATERIALS)}
WALLS = ["wall-brick", "wall-stone", "wall-concrete", "wall-glass",
         "wall-dark", "wall-sand", "wall-slate", "wall-white"]
DRIVABLE = {"motorway", "motorway_link", "trunk", "trunk_link", "primary",
            "primary_link", "secondary", "secondary_link", "tertiary",
            "tertiary_link", "residential", "unclassified", "service",
            "busway", "pedestrian", "construction", "track"}
PAINTED = {"motorway", "trunk", "primary", "secondary", "tertiary"}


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

    def _vert(self, mat, p, normal):
        pos, nor, uv, idx, cache = self._g(mat)
        key = (round(p[0], 2), round(p[1], 2), round(p[2], 2),
               round(normal[0], 2), round(normal[1], 2), round(normal[2], 2))
        hit = cache.get(key)
        if hit is not None:
            return hit
        pos.extend(p)
        nor.extend(normal)
        uv.extend((p[0] * 0.05, p[2] * 0.05))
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

    def tri(self, mat, a, b, c, normal=None):
        if self._clipped(a, b, c):
            return
        if normal is None:
            normal = self._normal(a, b, c)
        idx = self._g(mat)[3]
        idx.extend((self._vert(mat, a, normal), self._vert(mat, b, normal),
                    self._vert(mat, c, normal)))

    def quad(self, mat, a, b, c, d, normal=None):
        # a-b-c-d around the perimeter, shared vertices
        if self._clipped(a, b, c, d):
            return
        if normal is None:
            normal = self._normal(a, b, c)
        idx = self._g(mat)[3]
        ia, ib, ic, idd = (self._vert(mat, p, normal) for p in (a, b, c, d))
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
                            normal=(nx, 0, nz))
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
    pos_all, nor_all, uv_all, idx_all = [], [], [], []
    primitives = []
    accessors = []
    buffer_views = []
    bin_parts = []
    offset = 0

    def add_accessor(data, comp_type, typ, with_minmax=False):
        nonlocal offset
        raw = data
        pad = (4 - len(raw) % 4) % 4
        raw = raw + b"\x00" * pad
        buffer_views.append({"buffer": 0, "byteOffset": offset,
                             "byteLength": len(data)})
        bin_parts.append(raw)
        offset += len(raw)
        elem = {5126: 4, 5125: 4, 5123: 2}[comp_type]
        count = len(data) // (elem * (3 if typ == "VEC3" else 2 if typ == "VEC2" else 1))
        acc = {"bufferView": len(buffer_views) - 1,
               "componentType": comp_type, "count": count, "type": typ}
        accessors.append(acc)
        return len(accessors) - 1

    for mat_name in sorted(chunk.groups, key=lambda m: MAT[m]):
        pos, nor, uv, idx, _cache = chunk.groups[mat_name]
        if not idx:
            continue
        p_acc = add_accessor(struct.pack("<%df" % len(pos), *pos), 5126, "VEC3")
        xs, ys, zs = pos[0::3], pos[1::3], pos[2::3]
        accessors[p_acc]["min"] = [min(xs), min(ys), min(zs)]
        accessors[p_acc]["max"] = [max(xs), max(ys), max(zs)]
        n_acc = add_accessor(struct.pack("<%df" % len(nor), *nor), 5126, "VEC3")
        # No TEXCOORD_0: Hartford materials are untextured.
        if len(pos) // 3 < 65536:
            i_acc = add_accessor(struct.pack("<%dH" % len(idx), *idx), 5123, "SCALAR")
        else:
            i_acc = add_accessor(struct.pack("<%dI" % len(idx), *idx), 5125, "SCALAR")
        primitives.append({
            "attributes": {"POSITION": p_acc, "NORMAL": n_acc},
            "indices": i_acc, "material": MAT[mat_name], "mode": 4,
        })
    materials = []
    for mname, base, emissive, metallic, rough in MATERIALS:
        materials.append({
            "name": "hartford-" + mname, "doubleSided": True,
            "emissiveFactor": list(emissive),
            "pbrMetallicRoughness": {
                "baseColorFactor": [base[0], base[1], base[2], 1.0],
                "metallicFactor": metallic, "roughnessFactor": rough,
            },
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
    return os.path.getsize(path)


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
        size = write_glb(os.path.join(MODELS, fname), chunk, fname[:-4])
        total_bytes += size
        cells.append({"cx": cx, "cz": cz, "file": fname, "bytes": size,
                      "tris": chunk.tris(), "verts": chunk.verts()})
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
            "textures": 0, "triangles": c["tris"], "vertices": c["verts"],
        })
    kept.sort(key=lambda a: a["path"])
    manifest["assets"] = kept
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


if __name__ == "__main__":
    main()
