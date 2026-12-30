#!/usr/bin/env python3
"""County map preview PNG from the cooked data (data-truth
check, not a game render): county boundary, town boundaries,
roads by class, inner-town building density, highway
corridors, town labels. Second panel zooms a suburb street
(West Hartford centre) with buildings + residential streets.

Usage: preview-county.py [out.png]   (default preview-county.png)
"""
import base64
import json
import os
import sys

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.dirname(HERE)


def decode_roads(cooked):
    raw = base64.b64decode(cooked["roadsEncoded"])
    pos = [0]

    def varint():
        result = shift = 0
        while True:
            b = raw[pos[0]]
            pos[0] += 1
            result |= (b & 0x7F) << shift
            if not b & 0x80:
                return result
            shift += 7

    def zigzag(n):
        return (n >> 1) ^ -(n & 1)

    roads = []
    names = cooked["roadNames"]
    for i in range(cooked["meta"]["counts"]["roads"]):
        head = varint()
        count = varint()
        pts, x, z = [], 0, 0
        for _ in range(count):
            x += zigzag(varint())
            z += zigzag(varint())
            pts.append((x, z))
        label = names[i] or ""
        ref = label.split("|")[1] if "|" in label else ""
        roads.append((cooked["classes"][head & 7], ref, pts))
    return roads


def decode_buildings(cooked):
    raw = base64.b64decode(cooked["buildingsEncoded"])
    pos = [0]

    def varint():
        result = shift = 0
        while True:
            b = raw[pos[0]]
            pos[0] += 1
            result |= (b & 0x7F) << shift
            if not b & 0x80:
                return result
            shift += 7

    def zigzag(n):
        return (n >> 1) ^ -(n & 1)

    out, x, z = [], 0, 0
    for _ in range(cooked["meta"]["counts"]["buildings"]):
        x += zigzag(varint())
        z += zigzag(varint())
        w, d, h = varint() / 2, varint() / 2, varint() / 2
        varint()
        out.append((x, z, w, d, h))
    return out


def decode_polygons(encoded):
    raw = base64.b64decode(encoded)
    pos = [0]

    def varint():
        result = shift = 0
        while True:
            b = raw[pos[0]]
            pos[0] += 1
            result |= (b & 0x7F) << shift
            if not b & 0x80:
                return result
            shift += 7

    def zigzag(n):
        return (n >> 1) ^ -(n & 1)

    rings = []
    for _ in range(varint()):
        ring, x, z = [], 0, 0
        for _ in range(varint()):
            x += zigzag(varint())
            z += zigzag(varint())
            ring.append((x, z))
        rings.append(ring)
    return rings


CLASS_COLOR = {
    "motorway": (255, 90, 60), "trunk": (255, 140, 60),
    "primary": (255, 200, 80), "secondary": (200, 200, 120),
    "tertiary": (140, 150, 140), "residential": (90, 110, 130),
    "unclassified": (80, 90, 110),
}
HIGHWAY_REFS = {"I 84", "I 91", "I 291", "CT 2", "US 5", "US 44"}


def main():
    out_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        HERE, "preview-county.png")
    cooked = json.load(open(os.path.join(ASSETS, "hartford-county.json")))
    roads = decode_roads(cooked)
    buildings = decode_buildings(cooked)
    boundary = decode_polygons(cooked["boundaryEncoded"])

    W, H = 1600, 1000
    img = Image.new("RGB", (W, H), (10, 14, 20))
    draw = ImageDraw.Draw(img)

    # Left panel: whole county.
    xs = [p[0] for r in boundary for p in r]
    zs = [p[1] for r in boundary for p in r]
    minx, maxx, minz, maxz = min(xs), max(xs), min(zs), max(zs)
    panel_w = 980
    scale = min((panel_w - 40) / (maxx - minx), (H - 90) / (maxz - minz))

    def proj(x, z):
        return (20 + (x - minx) * scale, 50 + (z - minz) * scale)

    for x, z, w, d, h in buildings:
        px, py = proj(x, z)
        draw.point((px, py), fill=(70, 90, 120))
    for cls, ref, pts in roads:
        color = CLASS_COLOR[cls]
        width = 2 if cls in ("motorway", "trunk") else 1
        draw.line([proj(x, z) for x, z in pts], fill=color, width=width)
    for cls, ref, pts in roads:
        refs = {s.strip() for s in ref.split(";")}
        if refs & HIGHWAY_REFS and cls in ("motorway", "trunk", "primary"):
            draw.line([proj(x, z) for x, z in pts],
                      fill=(255, 60, 200), width=1)
    for ring in boundary:
        draw.line([proj(x, z) for x, z in ring] + [proj(*ring[0])],
                  fill=(240, 240, 240), width=2)
    for town in cooked["towns"]:
        if "poly" not in town:
            continue
        for ring in decode_polygons(town["poly"]):
            draw.line([proj(x, z) for x, z in ring] + [proj(*ring[0])],
                      fill=(60, 70, 85), width=1)
        px, py = proj(town["x"], town["z"])
        draw.ellipse([px - 2, py - 2, px + 2, py + 2], fill=(255, 255, 255))
        draw.text((px + 4, py - 5), town["n"], fill=(220, 228, 240))
    draw.text((20, 14),
              "Hartford County — Sevyn Underground wave 3 "
              "(OSM ODbL; magenta = I-84/I-91/I-291/CT 2/US 5/US 44)",
              fill=(255, 255, 255))
    counts = cooked["meta"]["counts"]
    draw.text((20, H - 26),
              "%d roads · %d inner-town buildings · %d towns · "
              "outer tier tertiary-and-up" % (
                  counts["roads"], counts["buildings"], counts["towns"]),
              fill=(180, 190, 205))

    # Right panel: West Hartford suburb zoom (2.4 km across).
    wh = next(t for t in cooked["towns"] if t["n"] == "West Hartford")
    cx, cz, span = wh["x"], wh["z"], 2400
    ox, oy, pw, ph = panel_w + 20, 50, W - panel_w - 40, H - 110
    zscale = pw / span

    def zproj(x, z):
        return (ox + (x - cx + span / 2) * zscale,
                oy + (z - cz + span / 2) * zscale)

    draw.rectangle([ox, oy, ox + pw, oy + ph], outline=(90, 100, 120))
    for x, z, w, d, h in buildings:
        if abs(x - cx) > span / 2 or abs(z - cz) > span / 2:
            continue
        x0, y0 = zproj(x - w / 2, z - d / 2)
        x1, y1 = zproj(x + w / 2, z + d / 2)
        shade = min(200, 90 + int(h * 6))
        draw.rectangle([x0, y0, max(x1, x0 + 1), max(y1, y0 + 1)],
                       fill=(shade, shade - 20, 70))
    for cls, ref, pts in roads:
        if all(abs(x - cx) > span / 2 or abs(z - cz) > span / 2
               for x, z in pts):
            continue
        draw.line([zproj(x, z) for x, z in pts],
                  fill=CLASS_COLOR[cls],
                  width=3 if cls in ("primary", "secondary") else 2)
    draw.text((ox, 14), "West Hartford suburb zoom (2.4 km):",
              fill=(255, 255, 255))
    draw.text((ox, 30), "residential streets + building massing",
              fill=(180, 190, 205))
    draw.text((ox, H - 26), "© OpenStreetMap contributors (ODbL 1.0)",
              fill=(180, 190, 205))

    img.save(out_path)
    print("wrote", out_path)


if __name__ == "__main__":
    main()
