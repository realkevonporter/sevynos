#!/usr/bin/env python3
"""Enrich the committed hartford.json with vertical data
(Wave 1 terrain/I-84, 2026-12-30):

1. OSM `layer` / `bridge` / `tunnel` tags (Overpass, ODbL 1.0)
   matched onto the existing cooked roads by geometry (same
   highway class, polyline within 3 m), so the road snapshot
   itself does not churn — only vertical tags are added.
   `layer` is what separates the I-84/I-91 viaducts and the
   stacked interchange decks from the streets underneath.
2. A finer bare-earth elevation grid: 65x65 over the clip
   rect (~40 m spacing) replacing the old 16x16 (~166 m)
   SRTM grid. Source is USGS NED 10 m (3DEP bare-earth,
   public domain) via api.opentopodata.org/v1/ned10m —
   SRTM is a surface model and downtown Hartford's towers
   contaminate it (Main St sampled 32-37 m, above the
   Capitol terrace); NED gives Main St ~17 m, Capitol
   ~26 m, riverfront ~7 m, which is the real terrain.

Provenance (URLs, query, hashes, match rate, fetch time) is
written to provenance-vertical.json beside this script and
summarised into hartford.json meta. No Google data anywhere.

Usage: fetch-vertical.py [--offline-overpass <raw.json>]
After running: python3 ../generate-hartford.py
"""
import collections
import datetime
import hashlib
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.dirname(HERE)
USER_AGENT = ("SevynOS-city-twin/1.0 (open-source game map cook; "
              "ODbL attribution in-game)")
GRID_N = 65


def project(cfg, lat, lon):
    lat0 = math.radians(cfg["center"]["lat"])
    x = math.radians(lon - cfg["center"]["lon"]) * 6371000.0 * math.cos(lat0)
    z = -math.radians(lat - cfg["center"]["lat"]) * 6371000.0
    return [round(x, 1), round(z, 1)]


def dist_pt_seg(p, a, b):
    dx, dz = b[0] - a[0], b[1] - a[1]
    ln = dx * dx + dz * dz
    t = 0.0 if ln == 0 else max(0.0, min(1.0,
                                ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / ln))
    return math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dz * t)


def enrich_layers(cfg, doc, raw):
    """Match fetched highway ways onto cooked roads; copy
    layer/bridge/tunnel tags. Returns (matched, total)."""
    ways = []
    for el in raw.get("elements", []):
        tags = el.get("tags", {})
        geom = el.get("geometry") or []
        if "highway" not in tags or len(geom) < 2:
            continue
        pts = [project(cfg, g["lat"], g["lon"]) for g in geom]
        ways.append((tags, pts))
    index = collections.defaultdict(list)
    for tags, pts in ways:
        for p in (pts[0], pts[-1]):
            index[(tags["highway"], round(p[0] / 5), round(p[1] / 5))].append(
                (tags, pts))
    matched = 0
    for road in doc["roads"]:
        cand, seen = [], set()
        for p in (road["p"][0], road["p"][-1]):
            for gx in range(round(p[0] / 5) - 1, round(p[0] / 5) + 2):
                for gz in range(round(p[1] / 5) - 1, round(p[1] / 5) + 2):
                    for tags, pts in index.get((road["c"], gx, gz), ()):
                        if id(pts) in seen:
                            continue
                        seen.add(id(pts))
                        sample = road["p"][::max(1, len(road["p"]) // 8)]
                        score = max(
                            min(dist_pt_seg(q, a, b)
                                for a, b in zip(pts, pts[1:]))
                            for q in sample)
                        cand.append((score, tags))
        if not cand:
            continue
        cand.sort(key=lambda c: c[0])
        if cand[0][0] >= 3.0:
            continue
        matched += 1
        tags = cand[0][1]
        for key in ("layer", "bridge", "tunnel"):
            road.pop(key, None)
        if tags.get("layer") not in (None, "0"):
            try:
                road["layer"] = int(tags["layer"])
            except ValueError:
                pass
        if tags.get("bridge") and tags["bridge"] != "no":
            road["bridge"] = True
        if tags.get("tunnel") and tags["tunnel"] != "no":
            road["tunnel"] = True
    return matched, len(doc["roads"])


def fetch_elevation(cfg):
    """65x65 SRTM grid over the clip rect (public domain).
    OpenTopoData free tier: 100 locations/request, 1 req/s."""
    clip = cfg["clipM"]
    lat0, lon0 = cfg["center"]["lat"], cfg["center"]["lon"]
    pts = []
    for iz in range(GRID_N):
        for ix in range(GRID_N):
            x = clip[0] + (clip[2] - clip[0]) * ix / (GRID_N - 1)
            z = clip[1] + (clip[3] - clip[1]) * iz / (GRID_N - 1)
            lat = lat0 - math.degrees(z / 6371000.0)
            lon = lon0 + math.degrees(
                x / (6371000.0 * math.cos(math.radians(lat0))))
            pts.append((lat, lon))
    values = []
    for i in range(0, len(pts), 100):
        batch = pts[i:i + 100]
        q = urllib.parse.urlencode(
            {"locations": "|".join("%.6f,%.6f" % p for p in batch)})
        req = urllib.request.Request(
            "https://api.opentopodata.org/v1/ned10m?" + q,
            headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=60) as r:
            doc = json.load(r)
        values.extend(float(d["elevation"] or 0) for d in doc["results"])
        print("elevation %d/%d" % (len(values), len(pts)), flush=True)
        time.sleep(1.1)
    grid = {"nx": GRID_N, "ny": GRID_N,
            "x_min": clip[0], "x_max": clip[2],
            "z_min": clip[1], "z_max": clip[3],
            "row_order": "values[0] is the NORTH edge; each row runs "
                         "west->east; rows run north->south",
            "values_m": [values[i * GRID_N:(i + 1) * GRID_N]
                         for i in range(GRID_N)]}
    return {"is_real": True,
            "source": "USGS NED 10m bare-earth DEM (3DEP, public "
                      "domain) via api.opentopodata.org/v1/ned10m, "
                      "%dx%d grid "
                      "over the clip rect (~40 m spacing)" % (GRID_N, GRID_N),
            "units": "metres above sea level",
            "grid": grid,
            "min_m": min(values), "max_m": max(values),
            "note": "Bilinear-interpolate for terrain height y(x,z). "
                    "Bare-earth: buildings/bridges removed by "
                    "USGS; deck heights come from OSM layer tags "
                    "in the generator. Captures the river valley "
                    "and Capitol terrace, not kerbs."}


def main(argv):
    cfg = json.load(open(os.path.join(HERE, "cities", "hartford.json")))
    doc_path = os.path.join(ASSETS, "hartford.json")
    doc = json.load(open(doc_path))
    b = cfg["bbox"]
    query = ('[out:json][timeout:180];way["highway"](%s,%s,%s,%s);'
             'out geom;' % (b["south"], b["west"], b["north"], b["east"]))
    if "--offline-overpass" in argv:
        raw_bytes = open(argv[argv.index("--offline-overpass") + 1], "rb").read()
    else:
        req = urllib.request.Request(
            "https://overpass-api.de/api/interpreter",
            data=urllib.parse.urlencode({"data": query}).encode(),
            headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=300) as r:
            raw_bytes = r.read()
    raw = json.loads(raw_bytes)
    matched, total = enrich_layers(cfg, doc, raw)
    layers = collections.Counter(r.get("layer") for r in doc["roads"]
                                 if "layer" in r)
    print("layer enrich: matched %d/%d roads, layers %s"
          % (matched, total, dict(layers)))
    if "--skip-elevation" not in argv:
        doc["elevation"] = fetch_elevation(cfg)
        print("elevation grid %dx%d min %.0f max %.0f m"
              % (GRID_N, GRID_N, doc["elevation"]["min_m"],
                 doc["elevation"]["max_m"]))
    doc["meta"]["attribution"] = doc["meta"]["attribution"].replace(
        "Elevation: NASA/USGS SRTM via OpenTopoData.",
        "Elevation: USGS NED 10m bare-earth DEM (public domain) "
        "via OpenTopoData.")
    fetched = datetime.datetime.now(datetime.timezone.utc).isoformat()
    doc["meta"]["vertical"] = {
        "fetched_utc": fetched,
        "layer_tags": "OSM layer/bridge/tunnel via Overpass, "
                      "geometry-matched %d/%d roads (ODbL 1.0)"
                      % (matched, total),
        "elevation_grid": "%dx%d USGS NED 10m bare-earth (public domain) "
                          "via OpenTopoData" % (GRID_N, GRID_N),
    }
    doc["meta"]["field_legend"]["layer"] = \
        "OSM layer tag (vertical stacking; absent = 0)"
    doc["meta"]["field_legend"]["bridge"] = "OSM bridge tag"
    doc["meta"]["field_legend"]["tunnel"] = "OSM tunnel tag"
    with open(doc_path, "w") as f:
        json.dump(doc, f, separators=(",", ":"))
        f.write("\n")
    provenance = {
        "fetchedUtc": fetched,
        "overpassUrl": "https://overpass-api.de/api/interpreter",
        "overpassQuery": query,
        "overpassRawSha256": hashlib.sha256(raw_bytes).hexdigest(),
        "overpassRawBytes": len(raw_bytes),
        "roadsMatched": matched, "roadsTotal": total,
        "layerHistogram": {str(k): v for k, v in sorted(layers.items())},
        "elevationUrl": "https://api.opentopodata.org/v1/ned10m",
        "elevationDataset": "USGS NED 10m bare-earth DEM (3DEP, public domain)",
        "elevationGrid": "%dx%d over clip %s" % (GRID_N, GRID_N, cfg["clipM"]),
        "attribution": doc["meta"]["attribution"],
        "license": doc["meta"]["license"],
    }
    with open(os.path.join(HERE, "provenance-vertical.json"), "w") as f:
        json.dump(provenance, f, indent=1)
        f.write("\n")
    print("wrote hartford.json + provenance-vertical.json")
    print("next: python3 ../generate-hartford.py")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
