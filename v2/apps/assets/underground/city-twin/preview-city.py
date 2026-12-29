#!/usr/bin/env python3
"""Oblique massing preview from the cooked city data (the
screenshot gate that runs without a GPU): extrudes every
building footprint to its cooked height (landmark overrides
applied), painter-sorted, with parks/water/roads underneath.
This is a data-truth check — Travelers/Capitol/arena massing
and the Bushnell green must read at a glance — not a render
of the game scene. GF65 screenshots remain the real proof.

Usage: preview-city.py [out.png]   (default preview-hartford.png)
"""
import json
import math
import os
import sys

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.dirname(HERE)
W, H = 1600, 1000
# Oblique projection: screen x from world x/z, y lifted by height.
COS, SIN, SCALE, LIFT = 0.82, 0.42, 0.34, 1.55
OX, OY = W * 0.46, H * 0.62


def proj(x, z, y=0.0):
    return (OX + (x * COS - z * SIN) * SCALE,
            OY + (x * SIN + z * COS) * SCALE * 0.52 - y * LIFT)


def shade(base, f):
    return tuple(max(0, min(255, int(c * f))) for c in base)


WALL = {"office": (96, 128, 160), "apartments": (150, 96, 78),
        "church": (176, 164, 140), "civic": (200, 196, 184),
        "hotel": (130, 134, 146), "parking": (120, 122, 128),
        "stadium": (150, 156, 168), "house": (178, 150, 112)}


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        HERE, "preview-hartford.png")
    data = json.load(open(os.path.join(ASSETS, "hartford.json")))
    report = json.load(open(os.path.join(ASSETS, "city-twin-report.json")))
    heights = report["landmarkHeightsM"]
    img = Image.new("RGB", (W, H), (16, 22, 36))
    d = ImageDraw.Draw(img)
    for water in data["water"]:
        if water.get("closed"):
            d.polygon([proj(x, z) for x, z in water["p"]], fill=(24, 58, 96))
    for park in data["parks"]:
        d.polygon([proj(x, z) for x, z in park["p"]], fill=(34, 84, 44))
    for road in data["roads"]:
        if road["c"] in ("footway", "steps", "path", "cycleway"):
            continue
        pts = [proj(x, z) for x, z in road["p"]]
        if len(pts) > 1:
            d.line(pts, fill=(58, 62, 72), width=max(1, int(road["w"] * SCALE * 0.5)))
    # Painter: far (small x+z screen depth) first.
    buildings = []
    for b in data["buildings"]:
        pts = b["p"]
        cx = sum(p[0] for p in pts) / len(pts)
        cz = sum(p[1] for p in pts) / len(pts)
        h = heights.get(b.get("n") or "", b["h"])
        if b.get("n") == "Connecticut State Capitol":
            h = 24.0  # dome drawn separately below
        buildings.append((cx * SIN + cz * COS, b, h, cx, cz))
    for _depth, b, h, cx, cz in sorted(buildings, key=lambda t: t[0]):
        pts = b["p"][:-1] if b["p"][0] == b["p"][-1] else b["p"]
        base = WALL.get(b["t"], (128, 124, 118) if h < 20 else (104, 116, 140))
        if b.get("n") == "Travelers Tower":
            base = (186, 174, 150)
        for i in range(len(pts)):
            x0, z0 = pts[i]
            x1, z1 = pts[(i + 1) % len(pts)]
            # Taper Travelers tiers visually: scale top ring.
            taper = 0.45 if b.get("n") == "Travelers Tower" else 1.0
            tx0, tz0 = cx + (x0 - cx) * taper, cz + (z0 - cz) * taper
            tx1, tz1 = cx + (x1 - cx) * taper, cz + (z1 - cz) * taper
            d.polygon([proj(x0, z0), proj(x1, z1), proj(tx1, tz1, h),
                       proj(tx0, tz0, h)],
                      fill=shade(base, 0.72 + 0.28 * abs(math.sin(i))))
        top = [proj(cx + (x - cx) * (0.45 if b.get("n") == "Travelers Tower" else 1.0),
                    cz + (z - cz) * (0.45 if b.get("n") == "Travelers Tower" else 1.0), h)
               for x, z in pts]
        d.polygon(top, fill=shade(base, 1.18))
    # Capitol dome to 87 m, gold.
    for lm in data["landmarks"]:
        if lm["n"] == "Connecticut State Capitol":
            x, z = lm["x"], lm["z"]
            for (r, h0, h1) in [(11, 24, 50), (7.6, 50, 70), (3.0, 70, 84)]:
                d.polygon([proj(x - r, z, h0), proj(x + r, z, h0),
                           proj(x + r * 0.7, z, h1), proj(x - r * 0.7, z, h1)],
                          fill=(196, 152, 52))
            d.line([proj(x, z, 84), proj(x, z, 87)], fill=(230, 190, 80), width=3)
    d.text((18, 14), "Hartford city twin — massing preview from cooked OSM data "
                     "(not a game render; GF65 proof owed)", fill=(220, 226, 238))
    d.text((18, 34), "Travelers 161 m · Capitol 87 m · arena massing · "
                     "Bushnell Park green · © OpenStreetMap contributors (ODbL)",
           fill=(160, 170, 188))
    img.save(out)
    print("wrote %s (%d bytes)" % (out, os.path.getsize(out)))


if __name__ == "__main__":
    main()
