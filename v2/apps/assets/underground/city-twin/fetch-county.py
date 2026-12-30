#!/usr/bin/env python3
"""Hartford County fetch + cook (city-twin county tier).

Generic shape, one config today: cities/hartford-county.json
(county boundary relation, 29 towns, 7 inner towns, tiers,
highway refs, licences). Another county is a new config.

Stages:
  fetch   Overpass (OSM, ODbL): county + town boundary
          relations, county roads (motorway..tertiary + links),
          inner-town residential/unclassified streets, inner-town
          building footprints, places. Raw responses cached
          verbatim in cache/<city>/ (git-ignored); hashes,
          queries, counts and licences go to the committed
          provenance-county.json.
  cook    Clip to the real county polygon (not the bbox),
          simplify per class, delta-varint encode roads /
          buildings / boundaries, assign coverage counts per
          town, extract highway corridors + race checkpoints.
          Outputs:
            ../hartford-county.json        cooked data
            ../county-report.json          coverage/bundle report
            ../../src/underground/county-data.ts  runtime data
          Deterministic given the cache: sorted elements, no
          random, no wall clock in the cook (fetch time lives
          only in provenance).

Tiers (honest, labelled in-game): downtown Hartford keeps the
full GLB cells; the 7 inner towns get every street + building
massing; the outer county gets tertiary-and-up roads, places
and boundaries only. No Google data at any stage.

Usage:
  fetch-county.py                 fetch (or reuse cache) + cook
  fetch-county.py --offline       cache only; fail if absent
  fetch-county.py --dry-run       print the Overpass queries
  fetch-county.py --self-test     synthetic payload, no network
"""
import base64
import hashlib
import json
import math
import os
import sys
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.dirname(HERE)
CACHE = os.path.join(HERE, "cache", "hartford-county")
OVERPASS = "https://overpass-api.de/api/interpreter"
USER_AGENT = ("SevynOS-city-twin/1.0 (open-source game map cook; "
              "ODbL attribution in-game)")
ATTRIBUTION = ("© OpenStreetMap contributors — map data licensed "
               "under the Open Database Licence (ODbL) 1.0.")
CLASSES = ["motorway", "trunk", "primary", "secondary",
           "tertiary", "residential", "unclassified"]
SIMPLIFY_M = {"motorway": 12, "trunk": 12, "primary": 10,
              "secondary": 10, "tertiary": 8, "residential": 5,
              "unclassified": 5}
BUILDING_CLASSES = ["house", "apartments", "commercial",
                    "industrial", "civic", "other"]


def load_config():
    with open(os.path.join(HERE, "cities", "hartford-county.json")) as f:
        return json.load(f)


def queries(cfg):
    b = cfg["bbox"]
    bbox = "%s,%s,%s,%s" % (b["south"], b["west"], b["north"], b["east"])
    towns = "|".join(cfg["towns"])
    # Bbox-scoped: unscoped area[name=Windsor] also matches
    # Windsor VT/CA, Hartford WI, Bloomfield NJ, etc.
    inner = "\n".join(
        'area["name"="%s"]["admin_level"="8"]["boundary"="administrative"]'
        "(%s)->.a%d;" % (name, bbox, i)
        for i, name in enumerate(cfg["innerTowns"]))
    def area_union(selector):
        # Multiple (area.x) filters intersect; a union block is OR.
        return "(\n" + "".join(
            "  %s(area.a%d);\n" % (selector, i)
            for i in range(len(cfg["innerTowns"]))) + ");\n"
    return {
        "boundaries": (
            "[out:json][timeout:300];\n(\n"
            "  relation(%d);\n"
            '  relation["admin_level"="8"]["boundary"="administrative"]'
            '["name"~"^(%s)$"](%s);\n);\nout geom;\n'
            % (cfg["countyRelationId"], towns, bbox)),
        "roads-county": (
            "[out:json][timeout:300];\n"
            'way["highway"~"^(motorway|trunk|primary|secondary|tertiary)'
            '(_link)?$"](%s);\nout geom;\n' % bbox),
        "roads-inner": (
            "[out:json][timeout:300];\n%s\n%sout geom;\n" % (
                inner, area_union(
                    'way["highway"~"^(residential|unclassified'
                    '|living_street)$"]'))),
        "buildings-inner": (
            "[out:json][timeout:600];\n%s\n%sout geom;\n" % (
                inner, area_union('way["building"]'))),
        "places": (
            "[out:json][timeout:120];\n"
            'node["place"~"^(city|town|village|suburb)$"]'
            '["name"](%s);\nout;\n' % bbox),
    }


def fetch(name, query, offline):
    path = os.path.join(CACHE, name + ".json")
    if os.path.exists(path):
        with open(path, "rb") as f:
            return f.read(), True
    if offline:
        raise SystemExit("cache miss (offline): " + path)
    req = urllib.request.Request(
        OVERPASS, data=urllib.parse.urlencode({"data": query}).encode(),
        headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=900) as r:
        raw = r.read()
    os.makedirs(CACHE, exist_ok=True)
    with open(path, "wb") as f:
        f.write(raw)
    return raw, False


# ------------------------------------------------------------------
# Geometry helpers (local tangent plane, metres; x east, z south)
# ------------------------------------------------------------------

def project(cfg, lat, lon):
    lat0 = math.radians(cfg["center"]["lat"])
    x = math.radians(lon - cfg["center"]["lon"]) * 6371000.0 * math.cos(lat0)
    z = -math.radians(lat - cfg["center"]["lat"]) * 6371000.0
    return (x, z)


def simplify(pts, tol):
    """Douglas-Peucker, iterative."""
    if len(pts) <= 2:
        return list(pts)
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, az = pts[a]
        bx, bz = pts[b]
        dx, dz = bx - ax, bz - az
        ln = math.hypot(dx, dz) or 1.0
        worst, wi = tol, -1
        for i in range(a + 1, b):
            px, pz = pts[i]
            d = abs((px - ax) * dz - (pz - az) * dx) / ln
            if d > worst:
                worst, wi = d, i
        if wi >= 0:
            keep[wi] = True
            stack.append((a, wi))
            stack.append((wi, b))
    return [p for p, k in zip(pts, keep) if k]


def stitch_rings(members):
    """Relation outer/inner member ways -> closed rings.

    Members arrive as geometry lists; join end-to-end (either
    direction) until each ring closes. Unjoinable leftovers are
    returned as open chains and dropped by the caller if short.
    """
    chains = [[(g["lat"], g["lon"]) for g in m.get("geometry", [])]
              for m in members if m.get("geometry")]
    rings = []
    while chains:
        chain = chains.pop()
        grew = True
        while grew and chain[0] != chain[-1]:
            grew = False
            for i, other in enumerate(chains):
                if other[0] == chain[-1]:
                    chain += other[1:]
                elif other[-1] == chain[-1]:
                    chain += list(reversed(other))[1:]
                elif other[-1] == chain[0]:
                    chain = other[:-1] + chain
                elif other[0] == chain[0]:
                    chain = list(reversed(other))[:-1] + chain
                else:
                    continue
                chains.pop(i)
                grew = True
                break
        rings.append(chain)
    return rings


class Polygon:
    """Rings (outer + holes) with bbox prefilter point-in test."""

    def __init__(self, rings):
        self.rings = rings
        xs = [p[0] for r in rings for p in r]
        zs = [p[1] for r in rings for p in r]
        self.bbox = (min(xs), min(zs), max(xs), max(zs)) if xs else (0, 0, 0, 0)

    def contains(self, x, z):
        bx0, bz0, bx1, bz1 = self.bbox
        if x < bx0 or x > bx1 or z < bz0 or z > bz1:
            return False
        inside = False
        for ring in self.rings:
            n = len(ring)
            for i in range(n):
                x0, z0 = ring[i]
                x1, z1 = ring[(i + 1) % n]
                if (z0 > z) != (z1 > z):
                    if x < (x1 - x0) * (z - z0) / (z1 - z0) + x0:
                        inside = not inside
        return inside

    def centroid(self):
        ring = max(self.rings, key=len)
        return (sum(p[0] for p in ring) / len(ring),
                sum(p[1] for p in ring) / len(ring))


def relation_polygon(cfg, el):
    rings = []
    for role in ("outer", "inner"):
        members = [m for m in el.get("members", [])
                   if m.get("role") == role and m.get("type") == "way"]
        if not members and role == "outer":
            members = [m for m in el.get("members", [])
                       if m.get("type") == "way"]
        for chain in stitch_rings(members):
            if len(chain) >= 4:
                rings.append([project(cfg, lat, lon) for lat, lon in chain])
    return Polygon(rings) if rings else None


# ------------------------------------------------------------------
# Encoding: delta zigzag varints, base64 (county.ts decodes)
# ------------------------------------------------------------------

def varint(out, n):
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return


def zigzag(n):
    return (n << 1) ^ (n >> 63) if n >= 0 else ((-n << 1) - 1)


def encode_points(out, pts):
    x = z = 0
    for px, pz in pts:
        ix, iz = int(round(px)), int(round(pz))
        varint(out, zigzag(ix - x))
        varint(out, zigzag(iz - z))
        x, z = ix, iz


def b64(raw):
    return base64.b64encode(bytes(raw)).decode()


# ------------------------------------------------------------------
# Cook
# ------------------------------------------------------------------

def building_class(tags):
    t = tags.get("building", "yes")
    if t in ("house", "detached", "residential", "bungalow", "cabin"):
        return 0
    if t in ("apartments", "dormitory", "hotel"):
        return 1
    if t in ("commercial", "retail", "office", "supermarket", "kiosk"):
        return 2
    if t in ("industrial", "warehouse", "manufacturing", "garages",
             "parking", "hangar"):
        return 3
    if t in ("civic", "school", "church", "hospital", "university",
             "public", "government", "train_station", "stadium",
             "religious", "chapel", "mosque", "synagogue"):
        return 4
    return 5


def building_height(tags, cls, area):
    h = tags.get("height")
    if h:
        try:
            return min(float(str(h).split()[0]), 120.0), "tag"
        except ValueError:
            pass
    levels = tags.get("building:levels")
    if levels:
        try:
            return min(float(levels) * 3.2, 120.0), "levels"
        except ValueError:
            pass
    base = {0: 7.0, 1: 14.0, 2: 9.0, 3: 9.0, 4: 12.0, 5: 8.0}[cls]
    return round(base * (1.0 + min(math.log10(max(area, 1) / 200.0), 1.0)
                           * 0.3), 1), "estimated"


def cook(cfg, raw_by_name):
    data = {k: json.loads(v) for k, v in raw_by_name.items()}
    # --- boundaries -------------------------------------------------
    county_poly = None
    town_polys = {}
    for el in data["boundaries"]["elements"]:
        if el["type"] != "relation":
            continue
        name = el.get("tags", {}).get("name")
        if el["id"] == cfg["countyRelationId"]:
            county_poly = relation_polygon(cfg, el)
        elif name in cfg["towns"]:
            poly = relation_polygon(cfg, el)
            if poly:
                town_polys[name] = poly
    assert county_poly, "county boundary relation did not stitch"
    missing = [t for t in cfg["towns"] if t not in town_polys]
    town_list = [(t, town_polys[t]) for t in cfg["towns"] if t in town_polys]

    def town_at(x, z):
        for name, poly in town_list:
            if poly.contains(x, z):
                return name
        return None

    # --- roads ------------------------------------------------------
    roads = []
    seen_ids = set()
    for src in ("roads-county", "roads-inner"):
        for el in data[src]["elements"]:
            if el["type"] != "way" or el["id"] in seen_ids:
                continue
            seen_ids.add(el["id"])
            tags = el.get("tags", {})
            hw = tags.get("highway", "")
            cls = hw.replace("_link", "")
            if cls == "living_street":
                cls = "residential"
            if cls not in CLASSES:
                continue
            pts = [project(cfg, g["lat"], g["lon"])
                   for g in el.get("geometry", [])]
            if len(pts) < 2:
                continue
            # Keep ways touching the county (border stubs stay so
            # highways do not dead-end); counts use the midpoint.
            if not any(county_poly.contains(x, z) for x, z in
                       (pts[0], pts[len(pts) // 2], pts[-1])):
                continue
            pts = simplify(pts, SIMPLIFY_M[cls])
            if len(pts) < 2:
                continue
            length = sum(math.hypot(pts[i + 1][0] - pts[i][0],
                                    pts[i + 1][1] - pts[i][1])
                         for i in range(len(pts) - 1))
            if length < 8:
                continue
            mx, mz = pts[len(pts) // 2]
            roads.append({
                "cls": cls, "name": tags.get("name"),
                "ref": tags.get("ref"),
                "oneway": tags.get("oneway") in ("yes", "1", "-1")
                          or hw.endswith("_link") or cls == "motorway",
                "pts": pts, "length": length,
                "town": town_at(mx, mz) if county_poly.contains(mx, mz)
                        else None,
                "id": el["id"],
            })
    roads.sort(key=lambda r: (CLASSES.index(r["cls"]), r["id"]))

    # --- buildings (inner towns, outside downtown clip) -------------
    clip = cfg["downtownClipM"]
    buildings = []
    height_sources = {"tag": 0, "levels": 0, "estimated": 0}
    for el in data["buildings-inner"]["elements"]:
        if el["type"] != "way":
            continue
        tags = el.get("tags", {})
        pts = [project(cfg, g["lat"], g["lon"])
               for g in el.get("geometry", [])]
        if len(pts) < 4:
            continue
        xs = [p[0] for p in pts]
        zs = [p[1] for p in pts]
        w, d = max(xs) - min(xs), max(zs) - min(zs)
        area = w * d
        if area < 30 or w < 3 or d < 3:
            continue
        cx, cz = (min(xs) + max(xs)) / 2, (min(zs) + max(zs)) / 2
        if clip[0] <= cx <= clip[2] and clip[1] <= cz <= clip[3]:
            continue  # downtown GLB cells already carry these
        town = town_at(cx, cz)
        if town not in cfg["innerTowns"]:
            continue  # same-named towns in other states / border spill
        # Orientation from the longest footprint edge.
        best_len, angle = 0.0, 0.0
        for i in range(len(pts) - 1):
            dx, dz = pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]
            ln = math.hypot(dx, dz)
            if ln > best_len:
                best_len, angle = ln, math.atan2(dx, dz)
        cls = building_class(tags)
        height, hsrc = building_height(tags, cls, area)
        height_sources[hsrc] += 1
        buildings.append({
            "x": cx, "z": cz, "w": min(w, 140.0), "d": min(d, 140.0),
            "h": height, "cls": cls, "rot": angle,
            "town": town, "id": el["id"],
        })
    # Sort by 1 km cell then position: delta encoding stays small
    # and the runtime cell index is a contiguous slice.
    buildings.sort(key=lambda b: (math.floor(b["x"] / 1024),
                                  math.floor(b["z"] / 1024),
                                  b["x"], b["z"], b["id"]))

    # --- places -----------------------------------------------------
    places = []
    seen_places = set()
    for el in data["places"]["elements"]:
        tags = el.get("tags", {})
        x, z = project(cfg, el["lat"], el["lon"])
        if not county_poly.contains(x, z):
            continue
        if tags.get("place") not in ("city", "town", "village", "suburb"):
            continue
        key = (tags["name"], round(x / 500), round(z / 500))
        if key in seen_places:
            continue
        seen_places.add(key)
        places.append({"n": tags["name"], "k": tags.get("place", "village"),
                       "x": int(round(x)), "z": int(round(z))})
    rank = {"city": 0, "town": 1, "village": 2, "suburb": 3}
    places.sort(key=lambda p: (rank.get(p["k"], 4), p["n"], p["x"], p["z"]))

    # --- encode -----------------------------------------------------
    road_bytes = bytearray()
    for r in roads:
        varint(road_bytes, CLASSES.index(r["cls"])
               | (8 if r["oneway"] else 0))
        varint(road_bytes, len(r["pts"]))
        encode_points(road_bytes, r["pts"])
    road_names = [((r["name"] or "") + "|" + (r["ref"] or ""))
                  if (r["name"] or r["ref"]) else None for r in roads]

    bld_bytes = bytearray()
    bx = bz = 0
    for b in buildings:
        ix, iz = int(round(b["x"])), int(round(b["z"]))
        varint(bld_bytes, zigzag(ix - bx))
        varint(bld_bytes, zigzag(iz - bz))
        bx, bz = ix, iz
        varint(bld_bytes, int(round(b["w"] * 2)))
        varint(bld_bytes, int(round(b["d"] * 2)))
        varint(bld_bytes, int(round(b["h"] * 2)))
        rot_q = int(round((b["rot"] % math.pi) / math.pi * 36)) % 36
        varint(bld_bytes, b["cls"] | (rot_q << 3))

    def simplify_ring(ring, tol):
        pts = ring[:-1] if len(ring) > 1 and ring[0] == ring[-1] else ring
        if len(pts) <= 4:
            return list(pts)
        # Anchor at the point farthest from pts[0] so Douglas-
        # Peucker does not collapse the closed ring to a segment.
        far = max(range(len(pts)),
                  key=lambda i: (pts[i][0] - pts[0][0]) ** 2
                  + (pts[i][1] - pts[0][1]) ** 2)
        a = simplify(pts[:far + 1], tol)
        b = simplify(pts[far:] + [pts[0]], tol)
        return a[:-1] + b[:-1]

    def encode_poly(poly, tol):
        out = bytearray()
        rings = [simplify_ring(r, tol) for r in poly.rings if len(r) >= 4]
        varint(out, len(rings))
        for ring in rings:
            varint(out, len(ring))
            encode_points(out, ring)
        return b64(out), sum(len(r) for r in rings)

    boundary_enc, boundary_pts = encode_poly(county_poly, 60)
    towns_out = []
    for name in cfg["towns"]:
        poly = town_polys.get(name)
        if not poly:
            towns_out.append({"n": name, "missing": True})
            continue
        enc, npts = encode_poly(poly, 80)
        cx, cz = poly.centroid()
        towns_out.append({
            "n": name, "x": int(round(cx)), "z": int(round(cz)),
            "tier": "inner" if name in cfg["innerTowns"] else "outer",
            "poly": enc, "polyPoints": npts,
            "roads": sum(1 for r in roads if r["town"] == name),
            "roadKm": round(sum(r["length"] for r in roads
                                if r["town"] == name) / 1000, 1),
            "buildings": sum(1 for b in buildings if b["town"] == name),
        })

    # --- highways + race checkpoints --------------------------------
    highways = []
    for ref in cfg["highwayRefs"]:
        ways = [r for r in roads if r["ref"]
                and ref in [s.strip() for s in r["ref"].split(";")]]
        total_km = sum(r["length"] for r in ways) / 1000
        # Checkpoint chain: nearest-neighbour walk over way
        # midpoints, sampled every ~1.5 km of corridor travel.
        mids = [(r["pts"][len(r["pts"]) // 2], r) for r in ways]
        checkpoints = []
        if mids:
            # Start at the westernmost/southernmost extreme.
            mids.sort(key=lambda m: (m[0][0] + m[0][1]))
            cur = mids.pop(0)
            checkpoints.append([int(round(cur[0][0])),
                                int(round(cur[0][1]))])
            travelled = 0.0
            while mids:
                nxt = min(mids, key=lambda m: (m[0][0] - cur[0][0]) ** 2
                          + (m[0][1] - cur[0][1]) ** 2)
                travelled += math.hypot(nxt[0][0] - cur[0][0],
                                        nxt[0][1] - cur[0][1])
                mids.remove(nxt)
                cur = nxt
                if travelled >= 1500:
                    checkpoints.append([int(round(cur[0][0])),
                                        int(round(cur[0][1]))])
                    travelled = 0.0
            last = [int(round(cur[0][0])), int(round(cur[0][1]))]
            if checkpoints[-1] != last:
                checkpoints.append(last)
        highways.append({"ref": ref, "ways": len(ways),
                         "km": round(total_km, 1),
                         "checkpoints": checkpoints})

    counts = {
        "roads": len(roads),
        "roadPoints": sum(len(r["pts"]) for r in roads),
        "buildings": len(buildings),
        "places": len(places),
        "towns": len(town_list),
        "boundaryPoints": boundary_pts,
    }
    by_class = {c: sum(1 for r in roads if r["cls"] == c) for c in CLASSES}
    cooked = {
        "meta": {
            "title": "Hartford County, CT — Sevyn Underground county map data",
            "center": cfg["center"], "bbox": cfg["bbox"],
            "units": "metres from downtown Hartford centre; x east, z south",
            "scope": ("Clipped to the OSM Hartford County boundary "
                      "(relation %d). County: motorway..tertiary roads. "
                      "Inner towns (%s): + residential/unclassified "
                      "streets and building footprint massing. Outer "
                      "towns: no residential streets/buildings (tier, "
                      "labelled in-game). Downtown clip keeps the "
                      "detailed GLB cells."
                      % (cfg["countyRelationId"],
                         ", ".join(cfg["innerTowns"]))),
            "counts": counts, "roadsByClass": by_class,
            "buildingHeightSources": height_sources,
            "attribution": ATTRIBUTION,
            "license": "https://opendatacommons.org/licenses/odbl/1-0/",
            "sources": ["https://www.openstreetmap.org (via Overpass API)"],
            "honestyNotes": cfg["honestyNotes"],
        },
        "classes": CLASSES,
        "roadsEncoded": b64(road_bytes),
        "roadNames": road_names,
        "buildingClasses": BUILDING_CLASSES,
        "buildingsEncoded": b64(bld_bytes),
        "boundaryEncoded": boundary_enc,
        "towns": towns_out,
        "highways": highways,
        "places": places,
    }
    report = {
        "city": "hartford-county",
        "attribution": ATTRIBUTION,
        "license": "https://opendatacommons.org/licenses/odbl/1-0/",
        "missingTownBoundaries": missing,
        "counts": counts, "roadsByClass": by_class,
        "buildingHeightSources": height_sources,
        "towns": [{k: t.get(k) for k in
                   ("n", "tier", "roads", "roadKm", "buildings")}
                  for t in towns_out],
        "highways": [{k: h[k] for k in ("ref", "ways", "km")}
                     | {"checkpoints": len(h["checkpoints"])}
                     for h in highways],
        "encodedBytes": {
            "roads": len(road_bytes), "buildings": len(bld_bytes),
            "boundary": len(base64.b64decode(boundary_enc)),
        },
        "tiers": cfg["tiers"],
    }
    return cooked, report


def write_outputs(cfg, cooked, report):
    county_json = os.path.join(ASSETS, "hartford-county.json")
    with open(county_json, "w") as f:
        json.dump(cooked, f, separators=(",", ":"), sort_keys=False)
        f.write("\n")
    report["bundleBytes"] = {
        "hartfordCountyJson": len(json.dumps(
            cooked, separators=(",", ":")).encode()) + 1,
    }
    with open(os.path.join(ASSETS, "county-report.json"), "w") as f:
        json.dump(report, f, indent=1)
        f.write("\n")
    ts_path = os.path.join(ASSETS, "..", "..", "src", "underground",
                           "county-data.ts")
    with open(ts_path, "w") as f:
        f.write("// GENERATED by city-twin/fetch-county.py from real\n"
                "// OpenStreetMap Hartford County data (ODbL 1.0 — see\n"
                "// COUNTY_ATTRIBUTION): county-clipped roads (inner\n"
                "// towns full streets + building massing, outer\n"
                "// tertiary-and-up), town/county boundaries, places,\n"
                "// highway corridors. Delta-varint encoded; county.ts\n"
                "// decodes. Do not edit by hand.\n")
        f.write("export const COUNTY_DATA = ")
        json.dump(cooked, f, separators=(",", ":"))
        f.write(";\n")
    return county_json, ts_path


def self_test():
    cfg = load_config()
    # Synthetic square county + one town, one road, one building.
    def ring(lat0, lon0, lat1, lon1):
        return [{"lat": lat0, "lon": lon0}, {"lat": lat0, "lon": lon1},
                {"lat": lat1, "lon": lon1}, {"lat": lat1, "lon": lon0},
                {"lat": lat0, "lon": lon0}]

    def rel(rid, name, geom):
        return {"type": "relation", "id": rid, "tags": {"name": name},
                "members": [{"type": "way", "role": "outer",
                             "geometry": geom}]}
    boundaries = {"elements": [
        rel(cfg["countyRelationId"], "Hartford County",
            ring(41.6, -72.9, 41.9, -72.4)),
        rel(1, "Hartford", ring(41.7, -72.75, 41.82, -72.6)),
        rel(2, "Windsor", ring(41.82, -72.75, 41.9, -72.6)),
    ]}
    road = {"type": "way", "id": 10,
            "tags": {"highway": "primary", "name": "Main Street",
                     "ref": "US 5"},
            "geometry": [{"lat": 41.65, "lon": -72.67},
                         {"lat": 41.85, "lon": -72.67}]}
    outside = {"type": "way", "id": 11,
               "tags": {"highway": "primary"},
               "geometry": [{"lat": 41.4, "lon": -72.67},
                            {"lat": 41.45, "lon": -72.67}]}
    bld = {"type": "way", "id": 20, "tags": {"building": "house"},
           "geometry": ring(41.86, -72.68, 41.8602, -72.6797)}
    raw = {k: json.dumps(v).encode() for k, v in {
        "boundaries": boundaries,
        "roads-county": {"elements": [road, outside]},
        "roads-inner": {"elements": []},
        "buildings-inner": {"elements": [bld]},
        "places": {"elements": [
            {"type": "node", "id": 30, "lat": 41.7658, "lon": -72.6734,
             "tags": {"name": "Hartford", "place": "city"}}]},
    }.items()}
    cooked, report = cook(cfg, raw)
    assert cooked["meta"]["counts"]["roads"] == 1, cooked["meta"]["counts"]
    assert cooked["meta"]["counts"]["buildings"] == 1
    assert cooked["meta"]["counts"]["places"] == 1
    assert report["highways"][4]["ref"] == "US 5"
    assert report["highways"][4]["ways"] == 1
    windsor = [t for t in report["towns"] if t["n"] == "Windsor"][0]
    assert windsor["buildings"] == 1, windsor
    print("self-test ok:", cooked["meta"]["counts"])


def main():
    cfg = load_config()
    qs = queries(cfg)
    if "--dry-run" in sys.argv:
        for name, q in qs.items():
            print("== %s ==\n%s" % (name, q))
        return
    if "--self-test" in sys.argv:
        self_test()
        return
    offline = "--offline" in sys.argv
    raw_by_name = {}
    provenance = {"city": "hartford-county", "sources": cfg["sources"],
                  "attribution": ATTRIBUTION, "queries": {}}
    for name, q in qs.items():
        raw, cached = fetch(name, q, offline)
        raw_by_name[name] = raw
        doc = json.loads(raw)
        provenance["queries"][name] = {
            "query": q, "cached": cached, "bytes": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
            "elements": len(doc.get("elements", [])),
            "osmBaseTimestamp": doc.get("osm3s", {}).get(
                "timestamp_osm_base"),
        }
        print("%s: %d elements, %d bytes%s" % (
            name, len(doc.get("elements", [])), len(raw),
            " (cache)" if cached else ""))
    cooked, report = cook(cfg, raw_by_name)
    county_json, ts_path = write_outputs(cfg, cooked, report)
    provenance["counts"] = cooked["meta"]["counts"]
    provenance["cookedSha256"] = hashlib.sha256(
        open(county_json, "rb").read()).hexdigest()
    with open(os.path.join(HERE, "provenance-county.json"), "w") as f:
        json.dump(provenance, f, indent=1)
        f.write("\n")
    print("cooked:", cooked["meta"]["counts"])
    print("roadsByClass:", cooked["meta"]["roadsByClass"])
    print("encodedBytes:", report["encodedBytes"])
    print("wrote", county_json, "and", ts_path)


if __name__ == "__main__":
    main()
