#!/usr/bin/env python3
"""Procedural Hero models for SevynOS (original geometry, deterministic).

Generates hero.glb / foe.glb / arena.glb beside this script and refreshes
asset-manifest.json. Conventions kept from the originals:
  * fighters ~1.8 m, origin at the feet, facing +Z (heading = rotY)
  * material named "paint" is the tintable armor (engine paint tints it)
  * arena playable radius ~15.2 m, floor top at y=0
No textures; PBR baseColorFactor + emissiveFactor only.

Usage:
  python3 generate-hero.py [--preview-dir DIR] [--before-dir DIR]
Preview renders (software rasterizer, painter sort + Lambert) are written
when --preview-dir is given; --before-dir renders the same shots from a
directory holding previous hero/foe/arena .glb files.
"""
import argparse
import hashlib
import json
import math
import struct
from pathlib import Path

HERE = Path(__file__).resolve().parent

# ---------------------------------------------------------------- vec math
def add(a, b): return (a[0] + b[0], a[1] + b[1], a[2] + b[2])
def sub(a, b): return (a[0] - b[0], a[1] - b[1], a[2] - b[2])
def mul(a, s): return (a[0] * s, a[1] * s, a[2] * s)
def dot(a, b): return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
def cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0])
def length(a): return math.sqrt(dot(a, a)) or 1.0
def norm(a): return mul(a, 1.0 / length(a))
def lerp(a, b, t): return add(a, mul(sub(b, a), t))

def rotate(v, rx=0.0, ry=0.0, rz=0.0):
    x, y, z = v
    if rx:
        c, s = math.cos(rx), math.sin(rx); y, z = y * c - z * s, y * s + z * c
    if ry:
        c, s = math.cos(ry), math.sin(ry); x, z = x * c + z * s, -x * s + z * c
    if rz:
        c, s = math.cos(rz), math.sin(rz); x, y = x * c - y * s, x * s + y * c
    return (x, y, z)

class Lcg:
    """Deterministic jitter source (same output every run)."""
    def __init__(self, seed): self.state = seed & 0x7FFFFFFF
    def next(self):
        self.state = (self.state * 1103515245 + 12345) & 0x7FFFFFFF
        return self.state / 0x7FFFFFFF
    def range(self, lo, hi): return lo + (hi - lo) * self.next()

# ---------------------------------------------------------------- builder
class Builder:
    """Accumulates triangles grouped by material name."""
    def __init__(self, materials):
        self.materials = materials          # name -> dict(color, emissive, ...)
        self.pos = {n: [] for n in materials}
        self.nor = {n: [] for n in materials}
        self.idx = {n: [] for n in materials}
        self._vcache = {n: {} for n in materials}

    def vert(self, mat, p, n):
        n = norm(n)
        key = tuple(round(c, 5) for c in p) + tuple(round(c, 4) for c in n)
        hit = self._vcache[mat].get(key)
        if hit is not None:
            return hit
        self.pos[mat].append(p); self.nor[mat].append(n)
        idx = len(self.pos[mat]) - 1
        self._vcache[mat][key] = idx
        return idx

    def tri(self, mat, a, b, c, na=None, nb=None, nc=None):
        if na is None:
            n = norm(cross(sub(b, a), sub(c, a))); na = nb = nc = n
        i = self.vert(mat, a, na); j = self.vert(mat, b, nb); k = self.vert(mat, c, nc)
        self.idx[mat] += [i, j, k]

    def quad(self, mat, a, b, c, d, normals=None):
        if normals:
            self.tri(mat, a, b, c, *normals[:3])
            self.tri(mat, a, c, d, normals[0], normals[2], normals[3])
        else:
            self.tri(mat, a, b, c); self.tri(mat, a, c, d)

    # -- primitives ------------------------------------------------------
    def hexa(self, mat, corners):
        """8 corners: 0..3 bottom ring (-x-z,+x-z,+x+z,-x+z order pairs),
        indexed as (-,-,-),(+,-,-),(+,+,-),(-,+,-),(-,-,+),(+,-,+),(+,+,+),(-,+,+)."""
        faces = [(4, 5, 6, 7), (1, 0, 3, 2), (5, 1, 2, 6),
                 (0, 4, 7, 3), (7, 6, 2, 3), (0, 1, 5, 4)]
        for f in faces:
            self.quad(mat, *[corners[i] for i in f])

    def box(self, mat, center, size, rx=0.0, ry=0.0, rz=0.0):
        hx, hy, hz = size[0] / 2, size[1] / 2, size[2] / 2
        local = [(-hx, -hy, -hz), (hx, -hy, -hz), (hx, hy, -hz), (-hx, hy, -hz),
                 (-hx, -hy, hz), (hx, -hy, hz), (hx, hy, hz), (-hx, hy, hz)]
        self.hexa(mat, [add(center, rotate(p, rx, ry, rz)) for p in local])

    def tapered_box(self, mat, center, height, bottom, top, top_off=(0.0, 0.0),
                    rx=0.0, ry=0.0, rz=0.0):
        """center = middle of the box; bottom/top = (width, depth)."""
        hb, ht, hh = bottom, top, height / 2
        local = [(-hb[0]/2, -hh, -hb[1]/2), (hb[0]/2, -hh, -hb[1]/2),
                 (ht[0]/2 + top_off[0], hh, -ht[1]/2 + top_off[1]),
                 (-ht[0]/2 + top_off[0], hh, -ht[1]/2 + top_off[1]),
                 (-hb[0]/2, -hh, hb[1]/2), (hb[0]/2, -hh, hb[1]/2),
                 (ht[0]/2 + top_off[0], hh, ht[1]/2 + top_off[1]),
                 (-ht[0]/2 + top_off[0], hh, ht[1]/2 + top_off[1])]
        self.hexa(mat, [add(center, rotate(p, rx, ry, rz)) for p in local])

    def _basis(self, axis):
        w = norm(axis)
        seed = (0.0, 1.0, 0.0) if abs(w[1]) < 0.9 else (1.0, 0.0, 0.0)
        u = norm(sub(seed, mul(w, dot(seed, w))))
        return u, cross(w, u), w

    def cylinder(self, mat, p0, p1, r0, r1=None, seg=14, caps=True,
                 ellipse=(1.0, 1.0)):
        seg = min(seg, 8)
        if r1 is None: r1 = r0
        u, v, w = self._basis(sub(p1, p0))
        rings = []
        for p, r in ((p0, r0), (p1, r1)):
            ring = []
            for i in range(seg):
                t = 2 * math.pi * i / seg
                d = add(mul(u, math.cos(t) * ellipse[0]),
                        mul(v, math.sin(t) * ellipse[1]))
                ring.append((add(p, mul(d, r)), norm(d)))
            rings.append(ring)
        for i in range(seg):
            j = (i + 1) % seg
            a, na = rings[0][i]; b, nb = rings[0][j]
            c, nc = rings[1][j]; d, nd = rings[1][i]
            self.quad(mat, a, b, c, d, (na, nb, nc, nd))
        if caps:
            for i in range(seg):
                j = (i + 1) % seg
                self.tri(mat, p0, rings[0][j][0], rings[0][i][0],
                         mul(w, -1), mul(w, -1), mul(w, -1))
                self.tri(mat, p1, rings[1][i][0], rings[1][j][0], w, w, w)

    def sphere(self, mat, center, radii, seg=14, rings=10, rx=0.0, ry=0.0, rz=0.0):
        seg, rings = min(seg, 10), min(rings, 6)
        rx_, ry_, rz_ = radii
        grid = []
        for j in range(rings + 1):
            phi = -math.pi / 2 + math.pi * j / rings
            row = []
            for i in range(seg):
                t = 2 * math.pi * i / seg
                p = (rx_ * math.cos(phi) * math.sin(t), ry_ * math.sin(phi),
                     rz_ * math.cos(phi) * math.cos(t))
                n = (p[0] / (rx_ * rx_), p[1] / (ry_ * ry_), p[2] / (rz_ * rz_))
                row.append((add(center, rotate(p, rx, ry, rz)),
                            rotate(norm(n), rx, ry, rz)))
            grid.append(row)
        # pole fans (grid rows 0 / -1 collapse to a point) + middle quads
        bot_p, bot_n = grid[0][0]; top_p, top_n = grid[-1][0]
        for i in range(seg):
            k = (i + 1) % seg
            a, na = grid[1][i]; b, nb = grid[1][k]
            self.tri(mat, bot_p, b, a, bot_n, nb, na)
            a, na = grid[-2][i]; b, nb = grid[-2][k]
            self.tri(mat, top_p, a, b, top_n, na, nb)
        for j in range(1, rings - 1):
            for i in range(seg):
                k = (i + 1) % seg
                a, na = grid[j][i]; b, nb = grid[j][k]
                c, nc = grid[j + 1][k]; d, nd = grid[j + 1][i]
                self.quad(mat, a, b, c, d, (na, nb, nc, nd))

    def cone(self, mat, base, tip, r, seg=12, cap=True):
        seg = min(seg, 8)
        u, v, w = self._basis(sub(tip, base))
        ring = []
        for i in range(seg):
            t = 2 * math.pi * i / seg
            d = add(mul(u, math.cos(t)), mul(v, math.sin(t)))
            ring.append((add(base, mul(d, r)), d))
        for i in range(seg):
            j = (i + 1) % seg
            a, na = ring[i]; b, nb = ring[j]
            self.tri(mat, a, b, tip, na, nb, norm(add(na, nb)))
        if cap:
            for i in range(seg):
                j = (i + 1) % seg
                self.tri(mat, base, ring[j][0], ring[i][0],
                         mul(w, -1), mul(w, -1), mul(w, -1))

    def octa(self, mat, center, radii, rx=0.0, ry=0.0, rz=0.0):
        pts = [(radii[0], 0, 0), (-radii[0], 0, 0), (0, radii[1], 0),
               (0, -radii[1], 0), (0, 0, radii[2]), (0, 0, -radii[2])]
        pts = [add(center, rotate(p, rx, ry, rz)) for p in pts]
        for f in [(2, 4, 0), (2, 0, 5), (2, 5, 1), (2, 1, 4),
                  (3, 0, 4), (3, 5, 0), (3, 1, 5), (3, 4, 1)]:
            self.tri(mat, *[pts[i] for i in f])

    def torus(self, mat, center, radius, tube, u=(1, 0, 0), v=(0, 0, 1),
              seg=20, tseg=8, scale=(1.0, 1.0)):
        seg, tseg = min(seg, 10), min(tseg, 3)
        u, v = norm(u), norm(v)
        w = cross(u, v)
        grid = []
        for i in range(seg):
            t = 2 * math.pi * i / seg
            radial = add(mul(u, math.cos(t) * scale[0]), mul(v, math.sin(t) * scale[1]))
            row = []
            for j in range(tseg):
                ph = 2 * math.pi * j / tseg
                off = add(mul(norm(radial), tube * math.cos(ph)),
                          mul(w, tube * math.sin(ph)))
                p = add(center, add(mul(radial, radius), off))
                row.append((p, norm(off)))
            grid.append(row)
        for i in range(seg):
            i2 = (i + 1) % seg
            for j in range(tseg):
                j2 = (j + 1) % tseg
                a, na = grid[i][j]; b, nb = grid[i2][j]
                c, nc = grid[i2][j2]; d, nd = grid[i][j2]
                self.quad(mat, a, b, c, d, (na, nb, nc, nd))

    def lathe(self, mat, center_xz, profile, seg=18, scale=(1.0, 1.0),
              smooth=True, cap_bottom=False, cap_top=False):
        seg = min(seg, 16)
        """profile = [(radius, y), ...] bottom to top, revolved about Y."""
        cx, cz = center_xz
        grid = []
        for k, (r, y) in enumerate(profile):
            # profile tangent -> outward normal (dr, dy) -> (dy, -dr)
            r_prev, y_prev = profile[max(0, k - 1)]
            r_next, y_next = profile[min(len(profile) - 1, k + 1)]
            dr, dy = r_next - r_prev, y_next - y_prev
            row = []
            for i in range(seg):
                t = 2 * math.pi * i / seg
                sx, cz_ = math.sin(t), math.cos(t)
                p = (cx + r * scale[0] * sx, y, cz + r * scale[1] * cz_)
                n = norm((dy * sx / max(scale[0], 1e-6), -dr,
                          dy * cz_ / max(scale[1], 1e-6)))
                row.append((p, n))
            grid.append(row)
        for k in range(len(profile) - 1):
            for i in range(seg):
                j = (i + 1) % seg
                a, na = grid[k][i]; b, nb = grid[k][j]
                c, nc = grid[k + 1][j]; d, nd = grid[k + 1][i]
                if smooth:
                    self.quad(mat, a, b, c, d, (na, nb, nc, nd))
                else:
                    self.quad(mat, a, b, c, d)
        if cap_bottom:
            r, y = profile[0]
            for i in range(seg):
                j = (i + 1) % seg
                self.tri(mat, (cx, y, cz), grid[0][j][0], grid[0][i][0],
                         (0, -1, 0), (0, -1, 0), (0, -1, 0))
        if cap_top:
            r, y = profile[-1]
            for i in range(seg):
                j = (i + 1) % seg
                self.tri(mat, (cx, y, cz), grid[-1][i][0], grid[-1][j][0],
                         (0, 1, 0), (0, 1, 0), (0, 1, 0))

    def annulus(self, mat, r0, r1, y0, y1, seg=64, a0=0.0, a1=2 * math.pi,
                center=(0.0, 0.0), top=True, bottom=False, sides=True):
        cx, cz = center
        def pt(r, y, t): return (cx + r * math.sin(t), y, cz + r * math.cos(t))
        steps = max(1, int(round(seg * abs(a1 - a0) / (2 * math.pi))))
        for i in range(steps):
            ta = a0 + (a1 - a0) * i / steps
            tb = a0 + (a1 - a0) * (i + 1) / steps
            if top:
                self.quad(mat, pt(r0, y1, ta), pt(r1, y1, ta),
                          pt(r1, y1, tb), pt(r0, y1, tb))
            if bottom:
                self.quad(mat, pt(r0, y0, ta), pt(r0, y0, tb),
                          pt(r1, y0, tb), pt(r1, y0, ta))
            if sides:
                self.quad(mat, pt(r1, y0, ta), pt(r1, y0, tb),
                          pt(r1, y1, tb), pt(r1, y1, ta))          # outer
                if r0 > 0:
                    self.quad(mat, pt(r0, y0, ta), pt(r0, y1, ta),
                              pt(r0, y1, tb), pt(r0, y0, tb))      # inner
        if sides and abs(abs(a1 - a0) - 2 * math.pi) > 1e-6:
            for t, flip in ((a0, False), (a1, True)):
                q = [pt(r0, y0, t), pt(r1, y0, t), pt(r1, y1, t), pt(r0, y1, t)]
                if flip: q = [q[1], q[0], q[3], q[2]]
                self.quad(mat, *q)

    def extrude_poly(self, mat, poly, center, depth, rx=0.0, ry=0.0, rz=0.0,
                     front_scale=1.0):
        """poly = CCW [(x, y), ...] in local XY, extruded along local Z."""
        back = [add(center, rotate((x, y, -depth / 2), rx, ry, rz)) for x, y in poly]
        front = [add(center, rotate((x * front_scale, y * front_scale, depth / 2),
                                    rx, ry, rz)) for x, y in poly]
        cb = add(center, rotate((0, 0, -depth / 2), rx, ry, rz))
        cf = add(center, rotate((0, 0, depth / 2), rx, ry, rz))
        n = len(poly)
        for i in range(n):
            j = (i + 1) % n
            self.tri(mat, cf, front[i], front[j])
            self.tri(mat, cb, back[j], back[i])
            self.quad(mat, back[i], back[j], front[j], front[i])

    def blade(self, mat, base, direction, length_, width, thick, stations=5):
        d = norm(direction)
        u, v, _ = self._basis(d)
        rings = []
        for s in range(stations + 1):
            t = s / stations
            wdt = width * (1 - 0.75 * t) if t < 1 else 0.001
            th = thick * (1 - 0.7 * t) if t < 1 else 0.001
            c = add(base, mul(d, length_ * t))
            rings.append([add(c, mul(u, wdt)), add(c, mul(v, th)),
                          add(c, mul(u, -wdt)), add(c, mul(v, -th))])
        for s in range(stations):
            for i in range(4):
                j = (i + 1) % 4
                self.quad(mat, rings[s][i], rings[s][j],
                          rings[s + 1][j], rings[s + 1][i])

    def tube(self, mat, points, radii, seg=10):
        for i in range(len(points) - 1):
            self.cylinder(mat, points[i], points[i + 1], radii[i], radii[i + 1],
                          seg=seg, caps=False)
            self.sphere(mat, points[i + 1], (radii[i + 1],) * 3,
                        seg=seg, rings=max(4, seg // 2))

    def panel(self, mat, rows):
        """rows = list of (left_point, right_point) top to bottom; one surface."""
        for i in range(len(rows) - 1):
            l0, r0 = rows[i]; l1, r1 = rows[i + 1]
            self.quad(mat, r0, l0, l1, r1)

    def counts(self):
        tris = sum(len(v) // 3 for v in self.idx.values())
        verts = sum(len(v) for v in self.pos.values())
        return tris, verts

    def bounds(self):
        pts = [p for v in self.pos.values() for p in v]
        lo = tuple(min(p[i] for p in pts) for i in range(3))
        hi = tuple(max(p[i] for p in pts) for i in range(3))
        return lo, hi

# ---------------------------------------------------------------- glTF out
def write_glb(builder, path):
    mats = [n for n in builder.materials if builder.idx[n]]
    bin_parts, views, accessors, meshes, nodes = [], [], [], [], []
    offset = 0
    def push(data, target):
        nonlocal offset
        pad = (-len(data)) % 4
        bin_parts.append(data + b"\x00" * pad)
        views.append({"buffer": 0, "byteOffset": offset,
                      "byteLength": len(data), "target": target})
        offset += len(data) + pad
        return len(views) - 1
    for mi, name in enumerate(mats):
        pos, nor, idx = builder.pos[name], builder.nor[name], builder.idx[name]
        flat = [c for p in pos for c in p]
        pv = push(struct.pack("<%df" % len(flat), *flat), 34962)
        lo = [min(p[i] for p in pos) for i in range(3)]
        hi = [max(p[i] for p in pos) for i in range(3)]
        accessors.append({"bufferView": pv, "componentType": 5126,
                          "count": len(pos), "type": "VEC3", "min": lo, "max": hi})
        flat = [c for p in nor for c in p]
        nv = push(struct.pack("<%df" % len(flat), *flat), 34962)
        accessors.append({"bufferView": nv, "componentType": 5126,
                          "count": len(nor), "type": "VEC3"})
        iv = push(struct.pack("<%dI" % len(idx), *idx), 34963)
        accessors.append({"bufferView": iv, "componentType": 5125,
                          "count": len(idx), "type": "SCALAR"})
        meshes.append({"name": name, "primitives": [{
            "attributes": {"POSITION": mi * 3, "NORMAL": mi * 3 + 1},
            "indices": mi * 3 + 2, "material": mi, "mode": 4}]})
        nodes.append({"mesh": mi, "name": name})
    materials = []
    for name in mats:
        m = builder.materials[name]
        mat = {"name": name,
               "pbrMetallicRoughness": {
                   "baseColorFactor": list(m["color"]) + [1.0],
                   "metallicFactor": m.get("metallic", 0.0),
                   "roughnessFactor": m.get("roughness", 0.8)},
               "emissiveFactor": list(m.get("emissive", (0.0, 0.0, 0.0)))}
        if m.get("double_sided"):
            mat["doubleSided"] = True
        materials.append(mat)
    gltf = {"asset": {"version": "2.0", "generator": "sevynos generate-hero.py"},
            "scene": 0, "scenes": [{"nodes": list(range(len(nodes)))}],
            "nodes": nodes, "meshes": meshes, "materials": materials,
            "accessors": accessors, "bufferViews": views,
            "buffers": [{"byteLength": offset}]}
    js = json.dumps(gltf, separators=(",", ":"), sort_keys=True).encode()
    js += b" " * ((-len(js)) % 4)
    blob = b"".join(bin_parts)
    total = 12 + 8 + len(js) + 8 + len(blob)
    out = struct.pack("<III", 0x46546C67, 2, total)
    out += struct.pack("<II", len(js), 0x4E4F534A) + js
    out += struct.pack("<II", len(blob), 0x004E4942) + blob
    path.write_bytes(out)
    return len(out)

# ---------------------------------------------------------------- fighters
def leg(b, side, mats, bulk=1.0, spiked=False):
    paint, trim, cloth, dark = mats
    sx = side
    hip = (0.13 * sx * bulk, 0.92, 0.0)
    knee = (0.185 * sx * bulk, 0.50, 0.045)
    ankle = (0.17 * sx * bulk, 0.14, 0.0)
    # thigh (cloth) + cuisse plate
    b.cylinder(cloth, hip, knee, 0.115 * bulk, 0.09 * bulk, seg=14)
    b.sphere(paint, lerp(hip, knee, 0.38), (0.115 * bulk, 0.19, 0.115 * bulk),
             seg=14, rings=10, rz=0.10 * sx)
    b.torus("leather", lerp(hip, knee, 0.72), 0.098 * bulk, 0.016,
            u=(1, 0, 0), v=(0, 0.25, 1), seg=16, tseg=6)
    # knee cop + trim stud
    b.sphere(paint, knee, (0.095 * bulk, 0.095, 0.10 * bulk), seg=14, rings=10)
    b.octa(trim, add(knee, (0, 0, 0.105 * bulk)), (0.028, 0.04, 0.02))
    if spiked:
        b.cone(trim, add(knee, (0, 0, 0.07)), add(knee, (0, 0.02, 0.20)), 0.035, seg=8)
    # greave: tapered shin shell, front ridge, calf
    b.cylinder(paint, knee, ankle, 0.095 * bulk, 0.068 * bulk, seg=16)
    b.sphere(paint, (ankle[0], 0.30, 0.055), (0.075 * bulk, 0.17, 0.06),
             seg=12, rings=9)
    b.sphere(cloth, (ankle[0], 0.34, -0.045), (0.08 * bulk, 0.15, 0.07),
             seg=12, rings=9)
    for t in (0.25, 0.55, 0.85):
        p = lerp(knee, ankle, t)
        b.torus(trim, p, (0.092 - 0.022 * t) * bulk, 0.011,
                u=(1, 0, 0), v=(0, 0.18, 1), seg=16, tseg=6)
    # boot: sole, tapered foot, toe cap, heel, ankle cuff
    foot_c = (0.17 * sx * bulk, 0.055, 0.055)
    b.box(dark, (foot_c[0], 0.018, 0.05), (0.15 * bulk, 0.036, 0.34))
    b.tapered_box(paint, foot_c, 0.11, (0.145 * bulk, 0.32), (0.125 * bulk, 0.24),
                  top_off=(0, -0.035))
    b.sphere(paint, (foot_c[0], 0.05, 0.20), (0.072 * bulk, 0.05, 0.075),
             seg=12, rings=8)
    b.box(dark, (foot_c[0], 0.045, -0.115), (0.13 * bulk, 0.09, 0.05))
    b.cylinder(paint, (ankle[0], 0.10, 0), (ankle[0], 0.20, 0),
               0.085 * bulk, 0.095 * bulk, seg=14)
    b.torus(trim, (ankle[0], 0.20, 0), 0.095 * bulk, 0.013, seg=16, tseg=6)
    if spiked:
        b.cone(trim, (foot_c[0], 0.05, 0.24), (foot_c[0], 0.05, 0.36), 0.03, seg=8)

def arm(b, shoulder, elbow, wrist, mats, bulk=1.0, bare=False, spiked=False):
    paint, trim, cloth, dark = mats
    upper_mat = "skin" if bare else paint
    b.cylinder(upper_mat, shoulder, elbow, 0.085 * bulk, 0.07 * bulk, seg=14)
    b.sphere(upper_mat, lerp(shoulder, elbow, 0.35),
             (0.095 * bulk, 0.13, 0.095 * bulk), seg=12, rings=9)
    b.sphere(paint, elbow, (0.075 * bulk,) * 3, seg=12, rings=9)
    b.octa(trim, add(elbow, (0.06 * (1 if elbow[0] > 0 else -1), 0, 0)),
           (0.03, 0.045, 0.045))
    if spiked:
        out = 1 if elbow[0] > 0 else -1
        b.cone(trim, elbow, add(elbow, (0.16 * out, 0.05, -0.04)), 0.035, seg=8)
    # gauntlet forearm, flared cuff, hand
    b.cylinder(paint, elbow, wrist, 0.068 * bulk, 0.088 * bulk, seg=16)
    b.sphere(paint, lerp(elbow, wrist, 0.45), (0.082 * bulk, 0.11, 0.082 * bulk),
             seg=12, rings=9)
    for t in (0.3, 0.62):
        b.torus(trim, lerp(elbow, wrist, t), (0.074 + 0.012 * t) * bulk, 0.010,
                u=(1, 0, 0), v=(0, 0.4, 1), seg=14, tseg=6)
    b.sphere(dark, wrist, (0.055 * bulk, 0.065, 0.055 * bulk), seg=10, rings=8)

def pauldron(b, side, mats, spiked=False):
    paint, trim = mats[0], mats[1]
    cx = 0.335 * side
    b.sphere(paint, (cx, 1.415, 0), (0.175, 0.145, 0.175), seg=16, rings=11)
    for i, (dy, r) in enumerate((( -0.085, 0.16), (-0.145, 0.145))):
        b.sphere(paint, (cx + 0.018 * side * (i + 1), 1.415 + dy, 0),
                 (r, 0.075, r), seg=14, rings=8)
        b.torus(trim, (cx + 0.018 * side * (i + 1), 1.36 + dy, 0), r * 0.97,
                0.012, seg=18, tseg=6)
    b.torus(trim, (cx, 1.345, 0), 0.168, 0.014, seg=20, tseg=6)
    b.octa(trim, (cx + 0.10 * side, 1.50, 0.10), (0.03, 0.045, 0.03))
    b.octa("neon", (cx, 1.46, 0.165), (0.022, 0.035, 0.018))
    if spiked:
        for dx, dz, h in ((0.10, 0.06, 0.24), (0.02, -0.08, 0.30), (-0.07, 0.09, 0.20)):
            base = (cx + dx * side, 1.50, dz)
            b.cone(trim, base, add(base, (0.10 * side, h, dz * 0.4)), 0.045, seg=9)
    else:
        # small wing fin sweeping back
        b.tapered_box(trim, (cx + 0.05 * side, 1.52, -0.10), 0.16,
                      (0.03, 0.20), (0.015, 0.05), top_off=(0, -0.08),
                      rz=-0.35 * side)

def torso(b, mats, bulk=1.0, foe=False):
    paint, trim, cloth, dark = mats
    # pelvis + belt
    b.sphere(cloth, (0, 0.95, 0), (0.21 * bulk, 0.14, 0.15 * bulk), seg=16, rings=11)
    b.lathe("leather", (0, 0), [(0.225, 0.965), (0.245, 1.005), (0.235, 1.045)],
            seg=20, scale=(bulk, 0.70 * bulk))
    b.box(trim, (0, 1.005, 0.165 * bulk), (0.11, 0.075, 0.03))
    b.octa("neon", (0, 1.005, 0.185 * bulk), (0.028, 0.038, 0.016))
    for sx in (-1, 1):
        b.box("leather", (0.20 * sx * bulk, 0.965, 0.07), (0.09, 0.12, 0.06),
              rz=0.12 * sx)
        b.box(trim, (0.20 * sx * bulk, 1.015, 0.105), (0.095, 0.025, 0.02),
              rz=0.12 * sx)
    # tassets / skirt panels all round
    for i in range(8):
        t = 2 * math.pi * i / 8 + math.pi / 8
        px, pz = 0.225 * bulk * math.sin(t), 0.16 * bulk * math.cos(t)
        b.tapered_box(paint, (px, 0.885, pz), 0.19, (0.115, 0.028), (0.135, 0.034),
                      ry=t, rx=0.16 * math.cos(t), rz=-0.16 * math.sin(t))
        b.box(trim, (px * 1.04, 0.80, pz * 1.04), (0.12, 0.02, 0.032),
              ry=t, rx=0.16 * math.cos(t), rz=-0.16 * math.sin(t))
    # cuirass: elliptical lathe, waist -> chest -> shoulders
    b.lathe(paint, (0, 0),
            [(0.205, 1.02), (0.225, 1.10), (0.255, 1.20), (0.275, 1.30),
             (0.265, 1.38), (0.215, 1.445), (0.13, 1.475)],
            seg=24, scale=(1.12 * bulk, 0.74 * bulk), cap_top=True)
    # pectorals, abs, sternum
    for sx in (-1, 1):
        b.sphere(paint, (0.125 * sx * bulk, 1.315, 0.135 * bulk),
                 (0.125 * bulk, 0.105, 0.075), seg=14, rings=10)
        b.box(trim, (0.115 * sx * bulk, 1.235, 0.175 * bulk), (0.20, 0.022, 0.03),
              rz=0.38 * sx, ry=-0.25 * sx)
    for i, y in enumerate((1.16, 1.10, 1.045)):
        b.sphere(paint, (0, y, 0.145 * bulk), (0.13 * bulk, 0.038, 0.055),
                 seg=12, rings=8)
    b.box(trim, (0, 1.30, 0.20 * bulk), (0.035, 0.24, 0.03))
    b.octa("neon", (0, 1.345, 0.215 * bulk), (0.035, 0.055, 0.025))
    # back plate + spine ridge
    b.sphere(paint, (0, 1.27, -0.14 * bulk), (0.20 * bulk, 0.19, 0.07),
             seg=14, rings=10)
    for y in (1.38, 1.28, 1.18, 1.08):
        b.octa(trim, (0, y, -0.205 * bulk), (0.03, 0.04, 0.025))
    if foe:
        for sx in (-1, 1):
            for k in range(3):
                base = (0.13 * sx * bulk, 1.40 - 0.11 * k, -0.17 * bulk)
                b.cone(trim, base, add(base, (0.05 * sx, 0.10, -0.16)), 0.035, seg=8)
    # gorget + neck
    b.cylinder("skin", (0, 1.42, 0), (0, 1.54, 0), 0.065, seg=12)
    b.lathe(paint, (0, 0), [(0.16, 1.435), (0.145, 1.475), (0.115, 1.51)],
            seg=20, scale=(1.1 * bulk, 0.85 * bulk))
    b.torus(trim, (0, 1.505, 0), 0.118, 0.013, seg=20, tseg=6,
            scale=(1.1 * bulk, 0.85 * bulk))

def helmet_hero(b, mats):
    paint, trim = mats[0], mats[1]
    # dome + face
    b.sphere(paint, (0, 1.615, -0.01), (0.125, 0.145, 0.135), seg=18, rings=12)
    b.sphere("skin", (0, 1.565, 0.055), (0.095, 0.115, 0.09), seg=14, rings=10)
    b.tapered_box(paint, (0, 1.52, 0.085), 0.20, (0.13, 0.10), (0.19, 0.12),
                  top_off=(0, -0.02))
    for sx in (-1, 1):  # cheek guards
        b.tapered_box(paint, (0.105 * sx, 1.535, 0.045), 0.19,
                      (0.045, 0.13), (0.055, 0.16), rz=0.08 * sx)
        b.box(trim, (0.125 * sx, 1.60, 0.10), (0.02, 0.10, 0.03), rz=0.08 * sx)
    # brow band + visor glow (3 segments following the curve)
    b.torus(trim, (0, 1.645, -0.005), 0.128, 0.016, seg=22, tseg=6,
            scale=(1.0, 1.06))
    for k, ang in enumerate((-0.55, 0.0, 0.55)):
        px, pz = 0.115 * math.sin(ang), 0.115 * math.cos(ang) + 0.012
        b.box("neon", (px, 1.612, pz), (0.075, 0.020, 0.018), ry=ang)
    b.box(trim, (0, 1.565, 0.145), (0.030, 0.11, 0.025))          # nasal
    for i in range(3):                                            # breath slits
        b.box("dark", (-0.04 + 0.04 * i, 1.50, 0.132), (0.016, 0.05, 0.012))
    b.tapered_box(paint, (0, 1.455, 0.06), 0.07, (0.10, 0.09), (0.15, 0.12))
    # crest fin (cape-red) arcing front to back + gold spine
    for i in range(9):
        t = i / 8
        ang = math.radians(55 - 125 * t)
        cy, cz = 1.615 + 0.165 * math.cos(ang), -0.01 + 0.165 * math.sin(ang)
        h = 0.10 + 0.075 * math.sin(math.pi * min(1.0, t * 1.15))
        b.tapered_box("cape", (0, cy + h / 2 - 0.02, cz), h,
                      (0.028, 0.085), (0.018, 0.05), rx=-ang + 0.35)
    b.octa(trim, (0, 1.70, 0.115), (0.025, 0.04, 0.025))

def helmet_foe(b, mats):
    paint, trim = mats[0], mats[1]
    b.sphere(paint, (0, 1.615, -0.01), (0.135, 0.15, 0.145), seg=18, rings=12)
    b.sphere("skin", (0, 1.555, 0.06), (0.10, 0.12, 0.095), seg=14, rings=10)
    b.tapered_box(paint, (0, 1.50, 0.09), 0.22, (0.11, 0.10), (0.21, 0.13),
                  top_off=(0, -0.02))
    for sx in (-1, 1):
        b.tapered_box(paint, (0.115 * sx, 1.52, 0.04), 0.21,
                      (0.05, 0.14), (0.06, 0.17), rz=0.10 * sx)
        # curved horn: tube of shrinking segments sweeping out and up
        pts = [(0.11 * sx, 1.66, 0.0), (0.22 * sx, 1.70, -0.02),
               (0.30 * sx, 1.79, -0.03), (0.335 * sx, 1.90, -0.02)]
        b.tube(trim, pts, [0.045, 0.036, 0.024, 0.006], seg=10)
        # tusk from jaw guard
        b.cone(trim, (0.085 * sx, 1.46, 0.10), (0.10 * sx, 1.56, 0.14),
               0.020, seg=8)
        b.box("neon", (0.048 * sx, 1.605, 0.135), (0.045, 0.016, 0.016),
              rz=-0.35 * sx)                                     # angry eyes
    b.torus(trim, (0, 1.655, -0.005), 0.137, 0.018, seg=22, tseg=6,
            scale=(1.0, 1.06))
    for i in range(5):  # crown spikes
        t = i / 4 - 0.5
        base = (0.09 * t, 1.73 - 0.05 * abs(t), -0.03 - 0.05 * abs(t))
        b.cone(trim, base, add(base, (0.05 * t, 0.17, -0.05)), 0.030, seg=8)
    for i in range(4):  # fanged grille
        b.cone(trim, (-0.045 + 0.03 * i, 1.52, 0.145),
               (-0.045 + 0.03 * i, 1.455, 0.15), 0.011, seg=6)

def cape(b, mat, top_y=1.44, length_=1.12, width=0.46, tattered=False):
    panels = 5
    for p in range(panels):
        u0 = p / panels - 0.5
        u1 = (p + 1) / panels - 0.5
        rows = []
        steps = 6
        for s in range(steps + 1):
            t = s / steps
            y = top_y - length_ * t * (0.88 if tattered and p % 2 else 1.0)
            z = -0.17 - 0.20 * t - 0.05 * math.sin(math.pi * t)
            w = width * (0.82 + 0.45 * t)
            wave = 0.035 * math.sin(t * 5 + p * 1.7)
            rows.append(((u0 * w, y, z + wave * (1 - abs(u0) * 2)),
                         (u1 * w, y, z + wave * (1 - abs(u1) * 2))))
        b.panel(mat, rows)
    # shoulder mantle
    b.sphere(mat, (0, top_y + 0.01, -0.10), (0.27, 0.09, 0.16), seg=16, rings=9)

def sword(b, hand, direction):
    d = norm(direction)
    u, v, _ = b._basis(d)
    grip0 = add(hand, mul(d, -0.05)); grip1 = add(hand, mul(d, 0.10))
    b.cylinder("leather", grip0, grip1, 0.026, seg=10)
    for t in (0.25, 0.55, 0.85):
        b.torus("gold", lerp(grip0, grip1, t), 0.028, 0.007,
                u=u, v=v, seg=12, tseg=6)
    b.sphere("gold", add(hand, mul(d, -0.085)), (0.042,) * 3, seg=12, rings=9)
    b.octa("neon", add(hand, mul(d, -0.085)), (0.02, 0.02, 0.02))
    guard_c = add(hand, mul(d, 0.12))
    b.box("gold", guard_c, (0.24, 0.035, 0.055),
          ry=math.atan2(d[0], d[2]), rz=0.0, rx=-math.asin(max(-1, min(1, d[1]))))
    for sx in (-1, 1):
        tip = add(guard_c, mul(u, 0.16 * sx))
        b.octa("gold", tip, (0.03, 0.03, 0.03))
    blade_base = add(hand, mul(d, 0.14))
    b.blade("steel", blade_base, d, 0.82, 0.042, 0.011, stations=6)
    # glowing fuller strip along the blade
    fuller = add(blade_base, mul(v, 0.012))
    b.blade("neon", fuller, d, 0.72, 0.008, 0.004, stations=4)

def shield(b, center, foe=False):
    poly = [(-0.26, 0.30), (0.26, 0.30), (0.27, 0.05), (0.20, -0.22),
            (0.0, -0.38), (-0.20, -0.22), (-0.27, 0.05)]
    tilt = dict(rx=-0.10, ry=0.18)
    b.extrude_poly("gold" if not foe else "steel", poly,
                   add(center, (0, 0, -0.012)), 0.035, front_scale=1.0, **tilt)
    inner = [(x * 0.88, y * 0.90) for x, y in poly]
    b.extrude_poly("paint", inner, add(center, (0, 0, 0.012)), 0.04,
                   front_scale=0.94, **tilt)
    b.sphere("gold" if not foe else "steel", add(center, (0, 0.02, 0.055)),
             (0.075, 0.075, 0.045), seg=14, rings=10)
    b.octa("neon", add(center, (0, 0.02, 0.10)), (0.032, 0.05, 0.025))
    # emblem: vertical + horizontal bars
    b.box("gold" if not foe else "neon", add(center, (0, 0.02, 0.045)),
          (0.055, 0.52, 0.02), **tilt)
    b.box("gold" if not foe else "neon", add(center, (0, 0.13, 0.045)),
          (0.34, 0.055, 0.02), **tilt)
    for i in range(10):  # rivets around the rim
        t = 2 * math.pi * i / 10
        p = add(center, (0.225 * math.sin(t), 0.02 + 0.30 * math.cos(t), 0.04))
        b.octa("steel", p, (0.016, 0.016, 0.012))
    if foe:
        for dx, dy in ((-0.24, 0.26), (0.24, 0.26), (0, -0.34)):
            base = add(center, (dx, dy, 0.03))
            b.cone("steel", base, add(base, (dx * 0.3, dy * 0.3, 0.16)), 0.035, seg=8)

def axe(b, hand, direction):
    d = norm(direction)
    butt = add(hand, mul(d, -0.28)); top = add(hand, mul(d, 0.62))
    b.cylinder("leather", butt, top, 0.030, 0.026, seg=10)
    b.cone("steel", butt, add(butt, mul(d, -0.12)), 0.032, seg=8)
    head_c = add(hand, mul(d, 0.48))
    for sx in (-1, 1):  # twin crescent blades
        poly = [(0.0, 0.16), (0.20 * sx, 0.20), (0.27 * sx, 0.02),
                (0.20 * sx, -0.18), (0.0, -0.14)]
        if sx < 0: poly = list(reversed(poly))
        b.extrude_poly("steel", poly, head_c, 0.035,
                       rx=-math.asin(max(-1, min(1, d[1]))),
                       ry=math.atan2(d[0], d[2]))
    b.sphere("steel", head_c, (0.055,) * 3, seg=12, rings=9)
    b.cone("steel", top, add(top, mul(d, 0.18)), 0.035, seg=8)
    b.octa("neon", head_c, (0.03, 0.045, 0.03))

def build_hero():
    mats = {
        "paint":   dict(color=(0.16, 0.42, 0.72), metallic=0.35, roughness=0.42),
        "steel":   dict(color=(0.72, 0.76, 0.82), metallic=0.85, roughness=0.30),
        "gold":    dict(color=(0.85, 0.62, 0.22), metallic=0.85, roughness=0.32),
        "skin":    dict(color=(0.72, 0.52, 0.38), roughness=0.65),
        "pants":   dict(color=(0.13, 0.15, 0.24), roughness=0.85),
        "leather": dict(color=(0.32, 0.20, 0.12), roughness=0.85),
        "dark":    dict(color=(0.08, 0.09, 0.12), roughness=0.9),
        "cape":    dict(color=(0.55, 0.12, 0.20), roughness=0.92, double_sided=True),
        "neon":    dict(color=(0.25, 0.90, 1.0), roughness=0.4,
                        emissive=(0.20, 0.75, 0.90)),
    }
    b = Builder(mats)
    m = ("paint", "gold", "pants", "dark")
    leg(b, -1, m); leg(b, 1, m)
    torso(b, m)
    pauldron(b, -1, m); pauldron(b, 1, m)
    arm(b, (-0.36, 1.37, 0), (-0.50, 1.13, 0.07), (-0.43, 0.94, 0.27), m)
    arm(b, (0.36, 1.37, 0), (0.49, 1.11, 0.09), (0.39, 0.97, 0.29), m)
    helmet_hero(b, m)
    cape(b, "cape")
    for sx in (-1, 1):  # cape clasps + chain
        b.sphere("gold", (0.17 * sx, 1.42, 0.155), (0.035, 0.035, 0.02),
                 seg=10, rings=8)
    b.torus("gold", (0, 1.40, 0.13), 0.17, 0.008, u=(1, 0, 0), v=(0, 1, 0.35),
            seg=20, tseg=5)
    sword(b, (-0.43, 0.94, 0.27), (-0.25, 0.55, 0.80))
    shield(b, (0.43, 1.04, 0.40))
    return b

def build_foe():
    mats = {
        "paint":   dict(color=(0.42, 0.14, 0.16), metallic=0.30, roughness=0.5),
        "steel":   dict(color=(0.45, 0.47, 0.52), metallic=0.8, roughness=0.45),
        "gold":    dict(color=(0.55, 0.42, 0.20), metallic=0.7, roughness=0.5),
        "skin":    dict(color=(0.55, 0.42, 0.34), roughness=0.75),
        "pants":   dict(color=(0.16, 0.13, 0.12), roughness=0.9),
        "leather": dict(color=(0.24, 0.15, 0.09), roughness=0.9),
        "dark":    dict(color=(0.07, 0.07, 0.08), roughness=0.92),
        "cape":    dict(color=(0.16, 0.10, 0.14), roughness=0.95, double_sided=True),
        "bone":    dict(color=(0.82, 0.78, 0.66), roughness=0.8),
        "neon":    dict(color=(1.0, 0.45, 0.15), roughness=0.4,
                        emissive=(0.90, 0.38, 0.10)),
    }
    b = Builder(mats)
    m = ("paint", "steel", "pants", "dark")
    bulk = 1.12
    leg(b, -1, m, bulk=bulk, spiked=True); leg(b, 1, m, bulk=bulk, spiked=True)
    torso(b, m, bulk=bulk, foe=True)
    pauldron(b, -1, m, spiked=True); pauldron(b, 1, m, spiked=True)
    arm(b, (-0.40, 1.37, 0), (-0.56, 1.14, 0.06), (-0.50, 0.96, 0.26), m,
        bulk=1.15, bare=True, spiked=True)
    arm(b, (0.40, 1.37, 0), (0.55, 1.12, 0.08), (0.45, 0.98, 0.28), m,
        bulk=1.15, bare=True, spiked=True)
    helmet_foe(b, m)
    cape(b, "cape", top_y=1.42, length_=0.95, width=0.52, tattered=True)
    # bone necklace + skull-ish pendant
    for i in range(9):
        t = math.pi * (i / 8 - 0.5)
        p = (0.20 * math.sin(t) * 1.4, 1.40 - 0.10 * math.cos(t),
             0.16 * math.cos(t) + 0.04)
        b.octa("bone", p, (0.022, 0.034, 0.022))
    b.sphere("bone", (0, 1.27, 0.23), (0.05, 0.06, 0.05), seg=10, rings=8)
    b.box("dark", (-0.02, 1.28, 0.275), (0.018, 0.022, 0.01))
    b.box("dark", (0.02, 1.28, 0.275), (0.018, 0.022, 0.01))
    axe(b, (-0.50, 0.96, 0.26), (-0.42, 0.82, 0.38))
    shield(b, (0.49, 1.03, 0.40), foe=True)
    return b

# ---------------------------------------------------------------- arena
def statue(b, center, facing):
    """Stone hero on a plinth, facing the arena centre (facing = yaw)."""
    cx, cz = center
    def P(x, y, z):
        return add((cx, 0, cz), rotate((x, y, z), ry=facing))
    b.box("arena-pillar", P(0, 0.55, 0), (1.5, 1.1, 1.5), ry=facing)
    b.box("arena-ring", P(0, 1.18, 0), (1.7, 0.18, 1.7), ry=facing)
    b.box("arena-pillar", P(0, 0.10, 0), (1.9, 0.2, 1.9), ry=facing)
    s = 1.55  # statue scale vs fighter
    for sx in (-1, 1):
        b.cylinder("statue", P(0.16 * sx * s, 1.27, 0), P(0.15 * sx * s, 2.05, 0.03),
                   0.13 * s, 0.10 * s, seg=10)
        b.box("statue", P(0.16 * sx * s, 1.32, 0.10), (0.20, 0.12, 0.42), ry=facing)
    b.lathe("statue", (cx, cz),
            [(0.30, 2.0), (0.36, 2.35), (0.40, 2.75), (0.34, 3.05), (0.18, 3.2)],
            seg=14, scale=(1.15, 0.78))
    # rotate lathe ellipse toward centre is approximated: statues sit on
    # diagonals, ellipse mismatch is minor at this scale.
    for sx in (-1, 1):
        b.sphere("statue", P(0.52 * sx, 3.02, 0), (0.24, 0.20, 0.24), seg=12, rings=9)
        b.cylinder("statue", P(0.55 * sx, 2.95, 0), P(0.68 * sx, 2.45, 0.10),
                   0.11, 0.09, seg=10)
    # raised sword arm (right) + shield (left)
    b.cylinder("statue", P(-0.68, 2.45, 0.10), P(-0.62, 3.05, 0.22), 0.09, 0.08, seg=10)
    b.blade("statue", P(-0.62, 3.05, 0.22),
            rotate((0, 1, 0.25), ry=facing), 1.15, 0.07, 0.02, stations=3)
    b.box("statue", P(-0.62, 3.10, 0.24), (0.42, 0.06, 0.09), ry=facing)
    b.cylinder("statue", P(0.68, 2.45, 0.10), P(0.60, 2.30, 0.38), 0.09, 0.08, seg=10)
    poly = [(-0.34, 0.40), (0.34, 0.40), (0.35, 0.05), (0.24, -0.30),
            (0.0, -0.50), (-0.24, -0.30), (-0.35, 0.05)]
    b.extrude_poly("statue", poly, P(0.60, 2.35, 0.48), 0.09, ry=facing,
                   front_scale=0.95)
    b.sphere("statue", P(0, 3.42, 0), (0.19, 0.23, 0.20), seg=14, rings=10)
    b.torus("statue", P(0, 3.52, 0), 0.20, 0.035, seg=16, tseg=6)
    for i in range(7):  # crest
        t = i / 6
        ang = math.radians(50 - 110 * t)
        b.box("statue", P(0, 3.42 + 0.30 * math.cos(ang), 0.30 * math.sin(ang)),
              (0.05, 0.22, 0.12), ry=facing, rx=-ang + 0.3)
    b.octa("neon", P(0, 2.85, 0.34), (0.06, 0.09, 0.04))

def pillar(b, cx, cz, height=6.4):
    b.box("arena-pillar", (cx, 0.35, cz), (1.35, 0.7, 1.35),
          ry=math.atan2(cx, cz))
    b.box("arena-ring", (cx, 0.78, cz), (1.15, 0.18, 1.15), ry=math.atan2(cx, cz))
    b.lathe("arena-pillar", (cx, cz),
            [(0.52, 0.85), (0.46, 1.05), (0.40, 1.30), (0.385, 2.6),
             (0.37, 4.2), (0.385, height - 0.75), (0.44, height - 0.45),
             (0.54, height - 0.28), (0.56, height - 0.12)],
            seg=16, smooth=True)
    # fluting ribs
    for i in range(8):
        t = 2 * math.pi * i / 8
        px, pz = cx + 0.395 * math.sin(t), cz + 0.395 * math.cos(t)
        b.cylinder("arena-ring", (px, 1.35, pz), (px, height - 0.8, pz),
                   0.045, seg=6, caps=False)
    b.box("arena-pillar", (cx, height + 0.02, cz), (1.25, 0.28, 1.25),
          ry=math.atan2(cx, cz))
    b.box("arena-ring", (cx, height + 0.24, cz), (1.0, 0.18, 1.0),
          ry=math.atan2(cx, cz))
    b.octa("neon", (cx, height + 0.48, cz), (0.14, 0.20, 0.14))
    # torch on the inner face
    inward = norm((-cx, 0, -cz))
    base = add((cx, 3.1, cz), mul(inward, 0.48))
    tip = add(base, mul(inward, 0.22)); tip = (tip[0], 3.55, tip[2])
    b.cylinder("dark", base, tip, 0.035, seg=8)
    b.lathe("dark", (tip[0], tip[2]),
            [(0.05, 3.52), (0.16, 3.66), (0.19, 3.78)], seg=12)
    b.cone("flame", (tip[0], 3.74, tip[2]), (tip[0], 4.22, tip[2]), 0.13, seg=10)
    b.cone("neon", (tip[0], 3.76, tip[2]), (tip[0], 4.05, tip[2]), 0.07, seg=8)

def brazier(b, cx, cz):
    b.lathe("dark", (cx, cz),
            [(0.42, 0.0), (0.30, 0.12), (0.16, 0.55), (0.14, 0.95),
             (0.30, 1.12), (0.52, 1.30), (0.58, 1.45), (0.52, 1.52)],
            seg=16)
    for i in range(3):
        t = 2 * math.pi * i / 3 + 0.5
        foot = (cx + 0.48 * math.sin(t), 0.0, cz + 0.48 * math.cos(t))
        b.cylinder("dark", (cx, 0.75, cz), foot, 0.05, 0.04, seg=8)
    b.sphere("dark", (cx, 1.48, cz), (0.42, 0.14, 0.42), seg=14, rings=8)
    rng = Lcg(int(abs(cx * 100 + cz * 10)) + 7)
    for i in range(5):
        dx, dz = rng.range(-0.18, 0.18), rng.range(-0.18, 0.18)
        h = rng.range(0.55, 0.95)
        b.cone("flame", (cx + dx, 1.55, cz + dz),
               (cx + dx * 1.6, 1.55 + h, cz + dz * 1.6), 0.16, seg=9)
    b.cone("neon", (cx, 1.58, cz), (cx, 2.25, cz), 0.13, seg=9)

def banner(b, p0, p1, top_y=5.9):
    mid = lerp(p0, p1, 0.5)
    yaw = math.atan2(p1[0] - p0[0], p1[2] - p0[2])
    width = length(sub(p1, p0)) * 0.40
    # hanging rod
    d = norm(sub(p1, p0))
    b.cylinder("dark", add(mid, mul(d, -width / 2 - 0.15)),
               add(mid, mul(d, width / 2 + 0.15)), 0.035, seg=8)
    # cloth panel with a pointed tail, slight billow toward centre
    inward = norm((-mid[0], 0, -mid[2]))
    rows = []
    steps = 6
    for s in range(steps + 1):
        t = s / steps
        y = top_y - 2.5 * t
        w = width / 2 * (1 - 0.12 * t)
        billow = mul(inward, 0.16 * math.sin(math.pi * t))
        rows.append((add(add(mid, mul(d, -w)), add(billow, (0, y - top_y, 0))),
                     add(add(mid, mul(d, w)), add(billow, (0, y - top_y, 0)))))
    # rows are built around mid at top_y; fix y
    rows = [((l[0], top_y - 2.5 * i / steps, l[2]),
             (r[0], top_y - 2.5 * i / steps, r[2]))
            for i, (l, r) in enumerate(rows)]
    b.panel("banner", rows)
    tail_y = top_y - 2.5
    b.tri("banner", rows[-1][0], rows[-1][1],
          add(mid, add(mul(inward, 0.05), (0, tail_y - top_y - 0.55, 0))) )
    # emblem disc + diamond, proud of the cloth
    for side_off in (0.21, 0.10):  # emblem on both faces of the cloth
        ec = add(mid, add(mul(inward, side_off), (0, -1.05, 0)))
        b.cylinder("gold", add(ec, mul(inward, -0.03)),
                   add(ec, mul(inward, 0.03)), 0.42, seg=20)
        out = 0.06 if side_off > 0.15 else -0.06
        b.octa("neon", add(ec, mul(inward, out)), (0.16, 0.24, 0.16))
    b.box("gold", add(mid, add(mul(inward, 0.16), (0, -0.18, 0))),
          (width, 0.14, 0.05), ry=yaw + math.pi / 2)

def mountain(b, cx, cz, radius, height, seed, mat="mountain"):
    rng = Lcg(seed)
    seg = 11
    rings = []
    for level, (rf, yf) in enumerate(((1.0, 0.0), (0.68, 0.38), (0.38, 0.68), (0.0, 1.0))):
        ring = []
        for i in range(seg):
            t = 2 * math.pi * i / seg + level * 0.22
            r = radius * rf * rng.range(0.82, 1.18) if rf else 0.0
            y = height * yf + (rng.range(-0.06, 0.06) * height if 0 < yf < 1 else 0)
            ring.append((cx + r * math.sin(t), y, cz + r * math.cos(t)))
        rings.append(ring)
    for level in range(3):
        for i in range(seg):
            j = (i + 1) % seg
            if level == 2:
                b.tri(mat, rings[level][i], rings[level][j], rings[3][0])
            else:
                b.quad(mat, rings[level][i], rings[level][j],
                       rings[level + 1][j], rings[level + 1][i])
    if height > 11:  # snow cap
        cap_y = height * 0.80
        b.cone("snow", (cx, cap_y, cz), (cx, height, cz),
               radius * 0.20, seg=seg)

def build_arena():
    mats = {
        "arena-floor":  dict(color=(0.20, 0.21, 0.26), roughness=0.92),
        "arena-floor2": dict(color=(0.26, 0.27, 0.33), roughness=0.92),
        "arena-ring":   dict(color=(0.36, 0.38, 0.45), metallic=0.1, roughness=0.8),
        "arena-pillar": dict(color=(0.50, 0.47, 0.41), roughness=0.85),
        "statue":       dict(color=(0.44, 0.46, 0.52), roughness=0.8),
        "dark":         dict(color=(0.10, 0.10, 0.12), roughness=0.9),
        "gold":         dict(color=(0.85, 0.62, 0.22), metallic=0.8, roughness=0.35),
        "banner":       dict(color=(0.42, 0.10, 0.22), roughness=0.95,
                             double_sided=True),
        "mountain":     dict(color=(0.16, 0.19, 0.30), roughness=1.0),
        "mountain2":    dict(color=(0.22, 0.25, 0.38), roughness=1.0),
        "snow":         dict(color=(0.82, 0.86, 0.95), roughness=0.9),
        "flame":        dict(color=(1.0, 0.50, 0.14), roughness=0.5,
                             emissive=(0.95, 0.42, 0.08)),
        "neon":         dict(color=(1.0, 0.62, 0.20), roughness=0.4,
                             emissive=(0.95, 0.50, 0.12)),
        "rune":         dict(color=(0.30, 0.85, 1.0), roughness=0.4,
                             emissive=(0.18, 0.65, 0.90)),
    }
    b = Builder(mats)
    R = 15.2  # playable radius
    # --- floor: checker of stone sectors, top at y=0
    b.cylinder("arena-floor", (0, -0.55, 0), (0, -0.02, 0), R + 0.4, seg=72)
    ring_edges = [0.0, 3.2, 6.4, 9.6, 12.4, R]
    for ri in range(len(ring_edges) - 1):
        sectors = 24 + ri * 12
        for s in range(sectors):
            a0 = 2 * math.pi * s / sectors
            a1 = 2 * math.pi * (s + 1) / sectors
            mat = "arena-floor" if (s + ri) % 2 == 0 else "arena-floor2"
            if ring_edges[ri] == 0:
                # centre disc sectors via annulus with tiny inner radius
                b.annulus(mat, 0.01, ring_edges[ri + 1], -0.03, 0.0, seg=sectors,
                          a0=a0, a1=a1, sides=False)
            else:
                b.annulus(mat, ring_edges[ri] + 0.03, ring_edges[ri + 1] - 0.03,
                          -0.03, 0.0, seg=sectors, a0=a0, a1=a1, sides=False)
    # centre emblem: gold ring + rune diamond + spokes
    b.annulus("gold", 1.55, 1.80, 0.0, 0.025, seg=48, sides=False)
    b.annulus("rune", 2.05, 2.18, 0.0, 0.02, seg=48, sides=False)
    b.octa("rune", (0, 0.03, 0), (0.85, 0.035, 0.85))
    b.octa("gold", (0, 0.045, 0), (0.45, 0.04, 0.45))
    for i in range(8):
        t = 2 * math.pi * i / 8
        cx, cz = 2.65 * math.sin(t), 2.65 * math.cos(t)
        b.box("gold", (cx, 0.012, cz), (0.16, 0.025, 1.1), ry=t)
    # --- inlaid emissive rune ring near the edge + glyph blocks
    b.annulus("rune", 13.55, 13.78, 0.0, 0.022, seg=64, sides=False)
    b.annulus("gold", 14.55, 14.75, 0.0, 0.025, seg=64, sides=False)
    b.annulus("arena-ring", 14.85, R, -0.05, 0.06, seg=64)
    for i in range(36):
        t = 2 * math.pi * i / 36
        cx, cz = 14.16 * math.sin(t), 14.16 * math.cos(t)
        # glyph = 1-3 bars, deterministic pattern
        bars = 1 + (i * 7) % 3
        for k in range(bars):
            off = (k - (bars - 1) / 2) * 0.22
            px = cx + off * math.cos(t); pz = cz - off * math.sin(t)
            b.box("rune", (px, 0.016, pz), (0.09, 0.032, 0.42), ry=t)
        if i % 3 == 0:
            b.octa("rune", (cx, 0.03, cz), (0.09, 0.03, 0.09))
    # radial paving seams
    for i in range(24):
        t = 2 * math.pi * i / 24
        cx, cz = 8.2 * math.sin(t), 8.2 * math.cos(t)
        b.box("dark", (cx, 0.004, cz), (0.07, 0.01, 11.5), ry=t)
    # --- tiered stone ring (steps / seating) outside the playable disc
    tiers = [(R, 16.6, 0.38), (16.6, 18.0, 0.78), (18.0, 19.5, 1.20),
             (19.5, 21.1, 1.64), (21.1, 22.8, 2.10)]
    for ri, (r0, r1, h) in enumerate(tiers):
        mat = "arena-ring" if ri % 2 == 0 else "arena-pillar"
        b.annulus(mat, r0, r1, -0.4, h, seg=64, bottom=False)
        b.annulus("gold" if ri == len(tiers) - 1 else "dark",
                  r1 - 0.14, r1, h, h + 0.05, seg=64, sides=False)
    # seat blocks on the tiers
    for ri, (r0, r1, h) in enumerate(tiers[1:]):
        count = 30 + ri * 6
        for i in range(count):
            t = 2 * math.pi * (i + 0.5 * (ri % 2)) / count
            if i % 10 == 5:
                continue  # aisle gaps
            rr = (r0 + r1) / 2
            b.box("arena-floor2" if (i + ri) % 2 else "arena-floor",
                  (rr * math.sin(t), h + 0.16, rr * math.cos(t)),
                  (1.15, 0.32, 0.85), ry=t)
    # outer wall + crenellations
    b.annulus("arena-pillar", 22.8, 23.6, -0.4, 3.1, seg=64, bottom=False)
    for i in range(64):
        t = 2 * math.pi * i / 64
        b.box("arena-pillar", (23.2 * math.sin(t), 3.45, 23.2 * math.cos(t)),
              (1.15, 0.7, 0.7), ry=t)
    b.annulus("neon", 22.82, 22.95, 2.55, 2.72, seg=64, sides=False)
    # --- pillars, banners, statues, braziers
    pillar_pts = []
    for i in range(10):
        t = 2 * math.pi * i / 10 + math.pi / 10
        cx, cz = 17.3 * math.sin(t), 17.3 * math.cos(t)
        pillar_pts.append((cx, cz))
        pillar(b, cx, cz)
    for i in range(10):
        p0 = pillar_pts[i]; p1 = pillar_pts[(i + 1) % 10]
        banner(b, (p0[0], 5.9, p0[1]), (p1[0], 5.9, p1[1]))
    for i in range(4):
        t = math.pi / 4 + i * math.pi / 2
        cx, cz = 20.2 * math.sin(t), 20.2 * math.cos(t)
        statue(b, (cx, cz), math.atan2(-cx, -cz))
    for i in range(4):
        t = i * math.pi / 2 + math.pi / 4
        brazier(b, 14.35 * math.sin(t), 14.35 * math.cos(t))
    # gate arch on -Z (behind the foes' side) and +Z
    for gz, flip in ((-21.5, 0.0), (21.5, math.pi)):
        for sx in (-1, 1):
            b.box("arena-pillar", (2.6 * sx, 2.6, gz), (1.1, 5.2, 1.1))
            b.box("arena-ring", (2.6 * sx, 5.35, gz), (1.4, 0.35, 1.4))
            b.octa("neon", (2.6 * sx, 5.85, gz), (0.18, 0.26, 0.18))
        b.box("arena-pillar", (0, 5.9, gz), (6.6, 0.85, 1.25))
        b.box("gold", (0, 5.42, gz), (6.6, 0.14, 1.3))
        b.octa("rune", (0, 6.65, gz), (0.30, 0.42, 0.30))
        b.cone("arena-ring", (0, 6.32, gz), (0, 7.15, gz), 0.55, seg=4)
    # --- outer mountains + skyline silhouette
    rng = Lcg(1234)
    for i in range(16):
        t = 2 * math.pi * i / 16 + rng.range(-0.08, 0.08)
        dist = rng.range(36, 50)
        cx, cz = dist * math.sin(t), dist * math.cos(t)
        mountain(b, cx, cz, rng.range(7, 13), rng.range(8, 17),
                 500 + i * 37, mat="mountain" if i % 2 else "mountain2")
    for i in range(14):  # distant towers between mountains
        t = 2 * math.pi * (i + 0.5) / 14
        dist = rng.range(30, 36)
        cx, cz = dist * math.sin(t), dist * math.cos(t)
        h = rng.range(5, 10)
        b.tapered_box("mountain2", (cx, h / 2 - 0.5, cz), h,
                      (rng.range(2.4, 3.6), rng.range(2.4, 3.6)), (1.8, 1.8),
                      ry=t)
        b.cone("mountain", (cx, h - 0.5, cz), (cx, h + rng.range(1.6, 2.8), cz),
               1.7, seg=4)
        b.octa("neon", (cx, h * 0.62, cz), (0.16, 0.22, 0.16))
    # ground apron so the arena sits on something
    b.cylinder("mountain", (0, -1.6, 0), (0, -0.42, 0), 58, seg=48)
    return b

# ---------------------------------------------------------------- preview
def read_glb(path):
    data = Path(path).read_bytes()
    clen, _ = struct.unpack("<II", data[12:20])
    gltf = json.loads(data[20:20 + clen])
    off = 20 + clen
    blen, _ = struct.unpack("<II", data[off:off + 8])
    blob = data[off + 8:off + 8 + blen]
    tris = []  # (points, color, emissive)
    for mesh in gltf["meshes"]:
        prim = mesh["primitives"][0]
        mat = gltf["materials"][prim["material"]]
        color = mat["pbrMetallicRoughness"]["baseColorFactor"][:3]
        emis = mat.get("emissiveFactor", [0, 0, 0])
        def acc(i, fmt, n):
            a = gltf["accessors"][i]; v = gltf["bufferViews"][a["bufferView"]]
            start = v.get("byteOffset", 0) + a.get("byteOffset", 0)
            vals = struct.unpack_from("<%d%s" % (a["count"] * n, fmt), blob, start)
            return [vals[k:k + n] for k in range(0, len(vals), n)] if n > 1 else list(vals)
        pos = acc(prim["attributes"]["POSITION"], "f", 3)
        nor = acc(prim["attributes"]["NORMAL"], "f", 3)
        idx = acc(prim["indices"], "I", 1)
        for k in range(0, len(idx), 3):
            ii = idx[k:k + 3]
            tris.append(([pos[i] for i in ii], [nor[i] for i in ii], color, emis))
    return tris

def render(scene, eye, target, size, fov_deg=50, paint_override=None):
    """scene = [(tris, offset, rotY, scale)] ; painter-sorted Lambert."""
    from PIL import Image, ImageDraw
    w, h = size
    img = Image.new("RGB", size, (16, 20, 38))
    dr = ImageDraw.Draw(img)
    for y in range(h):  # sky gradient
        t = y / h
        dr.line([(0, y), (w, y)],
                fill=(int(14 + 26 * t), int(18 + 30 * t), int(40 + 42 * t)))
    fwd = norm(sub(target, eye))
    right = norm(cross(fwd, (0, 1, 0)))
    up = cross(right, fwd)
    focal = (h / 2) / math.tan(math.radians(fov_deg) / 2)
    light = norm((0.45, 0.8, 0.4))
    projected = []
    for tris, offset, rot_y, scale in scene:
        cy, sy = math.cos(rot_y), math.sin(rot_y)
        for pts, nors, color, emis in tris:
            if paint_override and color == paint_override[0]:
                color = paint_override[1]
            cam = []
            for p in pts:
                x, y, z = p[0] * scale, p[1] * scale, p[2] * scale
                x, z = x * cy + z * sy, -x * sy + z * cy
                rel = sub(add((x, y, z), offset), eye)
                cam.append((dot(rel, right), dot(rel, up), dot(rel, fwd)))
            if min(c[2] for c in cam) < 0.3:
                continue
            depth = sum(c[2] for c in cam) / 3
            n = norm(tuple(sum(nn[i] for nn in nors) for i in range(3)))
            nx, nz = n[0] * cy + n[2] * sy, -n[0] * sy + n[2] * cy
            diff = max(0.0, dot((nx, n[1], nz), light))
            shade = 0.34 + 0.78 * diff
            rgb = tuple(max(0, min(255, int(255 * (color[i] * shade + emis[i] * 0.85))))
                        for i in range(3))
            poly = [(w / 2 + c[0] * focal / c[2], h / 2 - c[1] * focal / c[2])
                    for c in cam]
            projected.append((depth, poly, rgb))
    for depth, poly, rgb in sorted(projected, key=lambda e: -e[0]):
        dr.polygon(poly, fill=rgb)
    return img

def previews(model_dir, out_dir, suffix):
    model_dir, out_dir = Path(model_dir), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    hero = read_glb(model_dir / "hero.glb")
    foe = read_glb(model_dir / "foe.glb")
    arena = read_glb(model_dir / "arena.glb")
    img = render([(hero, (-0.55, 0, 0), 0.35, 1.0),
                  (foe, (0.62, 0, -0.15), -0.30, 1.0)],
                 eye=(0.4, 1.55, 4.4), target=(0, 0.95, 0),
                 size=(960, 720), fov_deg=46)
    img.save(out_dir / f"hero-{suffix}.png")
    img = render([(arena, (0, 0, 0), 0.0, 1.0),
                  (hero, (-1.6, 0, 1.2), 0.5, 1.0),
                  (foe, (1.8, 0, -1.4), -2.6, 1.0)],
                 eye=(17.5, 12.5, 24.5), target=(0, 1.6, 0),
                 size=(1100, 760), fov_deg=52)
    img.save(out_dir / f"arena-{suffix}.png")

# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--preview-dir")
    ap.add_argument("--before-dir")
    args = ap.parse_args()
    builders = {"hero": build_hero(), "foe": build_foe(), "arena": build_arena()}
    assets = []
    for name in ("arena", "foe", "hero"):  # manifest order kept from original
        b = builders[name]
        path = HERE / f"{name}.glb"
        nbytes = write_glb(b, path)
        tris, verts = b.counts()
        lo, hi = b.bounds()
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        assets.append({"bytes": nbytes, "kind": "model",
                       "path": f"assets/models/{name}.glb", "sha256": digest,
                       "textures": 0, "triangles": tris, "vertices": verts})
        print(f"{name}.glb: {nbytes} bytes, {tris} tris, {verts} verts, "
              f"bounds lo={tuple(round(v,2) for v in lo)} "
              f"hi={tuple(round(v,2) for v in hi)} sha256={digest[:12]}")
    manifest = {"assets": assets}
    (HERE / "asset-manifest.json").write_text(
        json.dumps(manifest, separators=(",", ":"), sort_keys=True) + "\n")
    print("asset-manifest.json updated")
    if args.preview_dir:
        previews(HERE, args.preview_dir, "after")
        print(f"previews written to {args.preview_dir}")
    if args.before_dir and args.preview_dir:
        previews(args.before_dir, args.preview_dir, "before")
        print("before previews written")

if __name__ == "__main__":
    main()
