#!/usr/bin/env python3
"""City-twin fetch + cook-input builder (generic, any city).

Pipeline:
  cities/<city>.json   config: centre, bbox, clip, sources,
                       landmark height overrides + citations
  fetch-city.py        Overpass (OSM, ODbL) + USGS NED
                       bare-earth elevation (public domain
                       via OpenTopoData; SRTM surface model
                       rejected downtown — tower samples)
                       -> cache/<city>/raw-overpass.json (raw,
                       cached verbatim) + provenance.json
                       (query, URLs, hashes, licences, fetch time)
                       -> ../<city>.json cooked input in the
                       schema generate-hartford.py consumes
  ../generate-hartford.py  deterministic GLB cell cook (LOD0+LOD1)
  verify-city-twin.py  gates: attribution, licences, report,
                       GLB/manifest/runtime consistency

No Google data at any stage. OSM data is ODbL 1.0: attribution
is mandatory and derived databases are share-alike. SRTM is
public domain. Connecticut state open data (data.ct.gov / CT
GIS) is also public-domain-style open data, but nothing from it
is used until a source entry here verifies its licence terms
for the specific dataset — unverified sources do not enter.

Usage:
  fetch-city.py hartford --dry-run     print the Overpass query
  fetch-city.py hartford               fetch (or reuse cache),
                                       write provenance + cooked
  fetch-city.py hartford --offline     cache only; fail if absent
  fetch-city.py hartford --self-test   transform a synthetic
                                       Overpass payload, no network

The committed hartford.json predates this script (cooked
2026-12-26, raw response not retained — see provenance.json,
which says so honestly). Re-running fetch will produce a newer
OSM snapshot: counts will differ and that is a deliberate,
reviewed data update, never a silent side effect of a cook.
"""
import hashlib
import json
import math
import os
import sys
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import signs as sign_data  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
CITIES = os.path.join(HERE, "cities")
CACHE = os.path.join(HERE, "cache")
OUT_DIR = os.path.dirname(HERE)  # assets/underground/
OVERPASS = "https://overpass-api.de/api/interpreter"
ELEVATION = "https://api.opentopodata.org/v1/ned10m"
USER_AGENT = "SevynOS-city-twin/1.0 (open-source game map cook; ODbL attribution in-game)"


def load_config(city):
    with open(os.path.join(CITIES, city + ".json")) as f:
        return json.load(f)


def overpass_query(cfg):
    b = cfg["bbox"]
    bbox = "%s,%s,%s,%s" % (b["south"], b["west"], b["north"], b["east"])
    return """[out:json][timeout:180];
(
  way["highway"](%s);
  way["building"](%s);
  relation["building"](%s);
  way["leisure"~"park|garden"](%s);
  way["landuse"~"grass|cemetery"](%s);
  way["natural"="water"](%s);
  relation["natural"="water"](%s);
  node["name"]["tourism"](%s);
  node["name"]["historic"](%s);
  way["name"]["man_made"="bridge"](%s);
%s
);
out geom;
""" % ((bbox,) * 10 + ("\n".join(
        '  nwr["name"]["%s"](%s);' % (k, bbox)
        for k in sign_data.POI_KEYS),))


def project(cfg, lat, lon):
    """Local equirectangular tangent plane at the city centre:
    x = east metres, z = south metres (north = -z)."""
    lat0 = math.radians(cfg["center"]["lat"])
    x = math.radians(lon - cfg["center"]["lon"]) * 6371000.0 * math.cos(lat0)
    z = -math.radians(lat - cfg["center"]["lat"]) * 6371000.0
    return [round(x, 1), round(z, 1)]


def estimate_height(tags, footprint):
    """(height_m, source). Real only from OSM tags; estimates are
    documented rules by type/footprint, labelled 'estimated'."""
    h = tags.get("height")
    if h:
        try:
            return float(str(h).split()[0]), "tag:height"
        except ValueError:
            pass
    levels = tags.get("building:levels")
    if levels:
        try:
            return round(float(levels) * 3.2, 1), "tag:building:levels"
        except ValueError:
            pass
    t = tags.get("building", "yes")
    xs = [p[0] for p in footprint]
    zs = [p[1] for p in footprint]
    area = max((max(xs) - min(xs)) * (max(zs) - min(zs)), 1.0)
    base = {"house": 7.0, "apartments": 15.0, "office": 24.0,
            "commercial": 12.0, "church": 16.0, "hotel": 24.0,
            "parking": 12.0, "industrial": 10.0, "school": 12.0,
            "civic": 16.0, "stadium": 24.0}.get(t, 11.0)
    # Bigger downtown footprints skew taller; deterministic.
    return round(base * (1.0 + min(math.log10(area / 400.0), 1.2) * 0.35), 1), "estimated"


ROAD_WIDTHS = {"motorway": 15, "trunk": 13, "primary": 12, "secondary": 10,
               "tertiary": 9, "residential": 8, "unclassified": 8,
               "service": 5, "footway": 2.5, "pedestrian": 6,
               "cycleway": 3, "path": 2.5, "steps": 2.5, "busway": 8,
               "track": 4, "construction": 8, "elevator": 3}
LANDMARK_KINDS = ("tourism", "historic", "amenity", "man_made", "leisure")


def transform(cfg, raw):
    """Raw Overpass JSON -> cooked city schema. Deterministic:
    elements sorted by (type, id), coordinates rounded to 0.1 m."""
    roads, buildings, parks, water, landmarks = [], [], [], [], []
    elements = sorted(raw.get("elements", []),
                      key=lambda e: (e.get("type", ""), e.get("id", 0)))
    for el in elements:
        tags = el.get("tags", {})
        geom = el.get("geometry") or []
        pts = [project(cfg, g["lat"], g["lon"]) for g in geom]
        if el["type"] == "node" and tags.get("name"):
            kind = next((k + ":" + tags[k] for k in LANDMARK_KINDS
                         if k in tags), None)
            if kind:
                x, z = project(cfg, el["lat"], el["lon"])
                landmarks.append({"n": tags["name"], "k": kind, "x": x, "z": z})
            continue
        if len(pts) < 2:
            continue
        if "highway" in tags:
            cls = tags["highway"]
            road = {"n": tags.get("name"), "c": cls,
                    "w": ROAD_WIDTHS.get(cls, 7), "p": pts}
            if tags.get("bridge") and tags["bridge"] != "no":
                road["bridge"] = True
            if tags.get("tunnel") and tags["tunnel"] != "no":
                road["tunnel"] = True
            if tags.get("layer") not in (None, "0"):
                try:
                    road["layer"] = int(tags["layer"])
                except ValueError:
                    pass
            if tags.get("oneway") == "yes":
                road["oneway"] = True
            if tags.get("ref"):
                road["ref"] = tags["ref"]
            roads.append(road)
        elif "building" in tags and len(pts) >= 4:
            h, hs = estimate_height(tags, pts)
            b = {"t": tags["building"], "h": h, "hs": hs, "p": pts}
            if tags.get("name"):
                b["n"] = tags["name"]
                landmarks.append({
                    "n": tags["name"], "k": "building:" + tags["building"],
                    "x": round(sum(p[0] for p in pts) / len(pts), 1),
                    "z": round(sum(p[1] for p in pts) / len(pts), 1)})
            buildings.append(b)
        elif tags.get("natural") == "water":
            water.append({"n": tags.get("name"), "k": "water",
                          "closed": pts[0] == pts[-1], "p": pts})
        elif tags.get("leisure") in ("park", "garden") or \
                tags.get("landuse") in ("grass", "cemetery"):
            kind = tags.get("leisure") or tags.get("landuse")
            parks.append({"n": tags.get("name"), "k": kind, "p": pts})
            if tags.get("name"):
                landmarks.append({
                    "n": tags["name"], "k": "park",
                    "x": round(sum(p[0] for p in pts) / len(pts), 1),
                    "z": round(sum(p[1] for p in pts) / len(pts), 1)})
    landmarks.sort(key=lambda l: (l["n"], l["x"], l["z"]))
    return roads, buildings, parks, water, landmarks


def fetch_elevation(cfg):
    """65x65 USGS NED bare-earth grid over the clip rect
    (~40 m spacing, public domain)."""
    clip = cfg["clipM"]
    lat0, lon0 = cfg["center"]["lat"], cfg["center"]["lon"]
    pts = []
    for iz in range(65):
        for ix in range(65):
            x = clip[0] + (clip[2] - clip[0]) * ix / 64
            z = clip[1] + (clip[3] - clip[1]) * iz / 64
            lat = lat0 - math.degrees(z / 6371000.0)
            lon = lon0 + math.degrees(
                x / (6371000.0 * math.cos(math.radians(lat0))))
            pts.append((lat, lon))
    values = []
    for i in range(0, len(pts), 100):  # OpenTopoData batch limit
        batch = pts[i:i + 100]
        q = urllib.parse.urlencode(
            {"locations": "|".join("%.6f,%.6f" % p for p in batch)})
        req = urllib.request.Request(ELEVATION + "?" + q,
                                     headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=60) as r:
            doc = json.load(r)
        values.extend(float(d["elevation"] or 0) for d in doc["results"])
        import time
        time.sleep(1.1)  # OpenTopoData free tier: 1 req/s
    grid = {"nx": 65, "ny": 65, "x_min": clip[0], "x_max": clip[2],
            "z_min": clip[1], "z_max": clip[3],
            "row_order": "values[0] is the NORTH edge; each row runs "
                         "west->east; rows run north->south",
            "values_m": [values[i * 65:(i + 1) * 65] for i in range(65)]}
    return {"is_real": True,
            "source": "USGS NED 10m bare-earth DEM (3DEP, public "
                      "domain) via api.opentopodata.org/v1/ned10m, "
                      "65x65 grid over the clip rect (~40 m spacing)",
            "units": "metres above sea level", "grid": grid,
            "min_m": min(values), "max_m": max(values)}


def cooked_document(cfg, raw, elevation, fetched_utc):
    roads, buildings, parks, water, landmarks = transform(cfg, raw)
    # Business POIs + highway guide destinations (signs.py):
    # destination tags ride along on the highway ways already
    # fetched; POI elements come from the added query lines.
    pois, guides = sign_data.transform_signs(
        raw, lambda lat, lon: project(cfg, lat, lon))
    attribution = " ".join(s["attribution"] for s in cfg["sources"])
    return {
        "meta": {
            "title": cfg["title"] + " — Sevyn Underground map data",
            "generated_utc": fetched_utc,
            "generator": "city-twin/fetch-city.py",
            "center": cfg["center"], "bbox": cfg["bbox"],
            "units": "metres",
            "axes": "x = east of centre, z = south of centre (north = -z), y = up. Points are [x, z] pairs.",
            "projection": "local equirectangular tangent plane at centre",
            "counts": {"roads": len(roads), "buildings": len(buildings),
                       "landmarks": len(landmarks), "water": len(water),
                       "parks": len(parks), "pois": len(pois),
                       "guides": len(guides)},
            "attribution": attribution,
            "license": "https://opendatacommons.org/licenses/odbl/1-0/",
            "sources": [s["url"] for s in cfg["sources"]],
            "honesty_notes": cfg.get("honestyNotes", []),
        },
        "roads": roads, "buildings": buildings,
        "landmarks": landmarks, "water": water, "parks": parks,
        "pois": pois, "guides": guides,
        "elevation": elevation,
    }


def main(argv):
    city = argv[1] if len(argv) > 1 else "hartford"
    cfg = load_config(city)
    query = overpass_query(cfg)
    if "--dry-run" in argv:
        print(query)
        return 0
    if "--self-test" in argv:
        raw = {"elements": [
            {"type": "way", "id": 2, "tags": {"highway": "primary",
             "name": "Main Street", "bridge": "yes", "layer": "1"},
             "geometry": [{"lat": 41.7658, "lon": -72.6734},
                          {"lat": 41.7668, "lon": -72.6634}]},
            {"type": "way", "id": 1, "tags": {"building": "office",
             "name": "Test Tower", "height": "50"},
             "geometry": [{"lat": 41.7658, "lon": -72.6734},
                          {"lat": 41.7658, "lon": -72.6724},
                          {"lat": 41.7668, "lon": -72.6724},
                          {"lat": 41.7668, "lon": -72.6734},
                          {"lat": 41.7658, "lon": -72.6734}]},
            {"type": "node", "id": 3, "lat": 41.7658, "lon": -72.6734,
             "tags": {"name": "Old Thing", "historic": "memorial"}},
            {"type": "node", "id": 4, "lat": 41.7668, "lon": -72.6734,
             "tags": {"name": "Test Cafe", "amenity": "cafe"}},
            {"type": "way", "id": 5,
             "tags": {"highway": "motorway_link",
                      "destination": "Boston",
                      "destination:ref": "I 84 East",
                      "junction:ref": "30"},
             "geometry": [{"lat": 41.7658, "lon": -72.6734},
                          {"lat": 41.7658, "lon": -72.6634}]},
        ]}
        doc = cooked_document(cfg, raw, {"is_real": False, "grid": {}},
                              "self-test")
        assert doc["meta"]["counts"] == {"roads": 2, "buildings": 1,
                                         "landmarks": 3, "water": 0,
                                         "parks": 0, "pois": 1,
                                         "guides": 1}, doc["meta"]["counts"]
        assert doc["pois"][0]["n"] == "Test Cafe"
        assert doc["guides"][0]["dest"] == ["Boston"]
        assert doc["buildings"][0]["hs"] == "tag:height"
        assert doc["roads"][0]["bridge"] is True
        assert doc["roads"][0]["layer"] == 1
        assert "ODbL" in doc["meta"]["attribution"]
        assert "google" not in json.dumps(doc["meta"]["sources"]).lower()
        # Deterministic: same input, byte-identical output.
        again = cooked_document(cfg, raw, {"is_real": False, "grid": {}},
                                "self-test")
        assert json.dumps(doc, sort_keys=True) == json.dumps(again, sort_keys=True)
        print("fetch-city self-test ok")
        return 0

    cache_dir = os.path.join(CACHE, city)
    os.makedirs(cache_dir, exist_ok=True)
    raw_path = os.path.join(cache_dir, "raw-overpass.json")
    if os.path.exists(raw_path):
        raw_bytes = open(raw_path, "rb").read()
        print("using cached raw Overpass response (%d bytes)" % len(raw_bytes))
    elif "--offline" in argv:
        print("no cache at %s and --offline given" % raw_path)
        return 1
    else:
        body = urllib.parse.urlencode({"data": query}).encode()
        req = urllib.request.Request(OVERPASS, data=body,
                                     headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=300) as r:
            raw_bytes = r.read()
        with open(raw_path, "wb") as f:
            f.write(raw_bytes)
        print("fetched %d bytes -> %s" % (len(raw_bytes), raw_path))
    raw = json.loads(raw_bytes)
    import datetime
    fetched = datetime.datetime.now(datetime.timezone.utc).isoformat()
    elevation = fetch_elevation(cfg)
    doc = cooked_document(cfg, raw, elevation, fetched)
    out_path = os.path.join(OUT_DIR, city + ".json")
    with open(out_path, "w") as f:
        json.dump(doc, f, separators=(",", ":"))
        f.write("\n")
    provenance = {
        "city": city, "fetchedUtc": fetched,
        "overpassUrl": OVERPASS, "overpassQuery": query,
        "overpassQuerySha256": hashlib.sha256(query.encode()).hexdigest(),
        "rawCache": os.path.relpath(raw_path, HERE),
        "rawSha256": hashlib.sha256(raw_bytes).hexdigest(),
        "rawBytes": len(raw_bytes),
        "cooked": os.path.relpath(out_path, HERE),
        "cookedSha256": hashlib.sha256(open(out_path, "rb").read()).hexdigest(),
        "counts": doc["meta"]["counts"],
        "sources": cfg["sources"],
        "attribution": doc["meta"]["attribution"],
    }
    with open(os.path.join(cache_dir, "provenance.json"), "w") as f:
        json.dump(provenance, f, indent=1)
        f.write("\n")
    print("cooked %s counts %s" % (out_path, doc["meta"]["counts"]))
    print("next: python3 ../generate-hartford.py && python3 verify-city-twin.py")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
