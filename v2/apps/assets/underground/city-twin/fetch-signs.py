#!/usr/bin/env python3
"""Fetch business POIs + highway destinations and merge them
into the committed <city>.json as `pois` / `guides`.

The committed hartford.json predates sign data (roads/buildings/
landmarks only). A full fetch-city.py refresh would also churn
every road/building count, so signs refresh on their own: the
raw Overpass response is cached verbatim in
cache/<city>-signs/raw-overpass.json with provenance.json
(query, URLs, SHA-256, counts, licence, fetch time), and only
the pois/guides keys (plus meta counts/signs provenance) of
../<city>.json change. generate-hartford.py then bakes text
signs into the streaming cells.

Usage:
  fetch-signs.py hartford --dry-run   print the Overpass query
  fetch-signs.py hartford             fetch (or reuse cache),
                                      merge pois/guides
  fetch-signs.py hartford --offline   cache only; fail if absent
  fetch-signs.py hartford --self-test synthetic payload, no network

OSM data is ODbL 1.0: © OpenStreetMap contributors, attribution
in-game and in the cooked data; no Google data at any stage.
"""
import datetime
import hashlib
import json
import os
import sys
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import signs as sign_data  # noqa: E402

CITIES = os.path.join(HERE, "cities")
CACHE = os.path.join(HERE, "cache")
OUT_DIR = os.path.dirname(HERE)  # assets/underground/
OVERPASS = "https://overpass-api.de/api/interpreter"
USER_AGENT = ("SevynOS-city-twin/1.0 (open-source game map cook; "
              "ODbL attribution in-game)")
ATTRIBUTION = ("© OpenStreetMap contributors — map data licensed "
               "under the Open Database Licence (ODbL) 1.0.")


def load_config(city):
    with open(os.path.join(CITIES, city + ".json")) as f:
        return json.load(f)


def projector(cfg):
    # Same local tangent plane as fetch-city.project.
    import math
    lat0 = math.radians(cfg["center"]["lat"])

    def project(lat, lon):
        x = math.radians(lon - cfg["center"]["lon"]) * 6371000.0 \
            * math.cos(lat0)
        z = -math.radians(lat - cfg["center"]["lat"]) * 6371000.0
        return [round(x, 1), round(z, 1)]

    return project


def merge_into_cooked(city, pois, guides, provenance_note):
    path = os.path.join(OUT_DIR, city + ".json")
    with open(path) as f:
        doc = json.load(f)
    doc["pois"] = pois
    doc["guides"] = guides
    doc["meta"]["counts"]["pois"] = len(pois)
    doc["meta"]["counts"]["guides"] = len(guides)
    doc["meta"]["signs"] = provenance_note
    with open(path, "w") as f:
        json.dump(doc, f, separators=(",", ":"))
        f.write("\n")
    return path


def main(argv):
    city = argv[1] if len(argv) > 1 else "hartford"
    cfg = load_config(city)
    query = sign_data.sign_query(cfg["bbox"])
    if "--dry-run" in argv:
        print(query)
        return 0
    if "--self-test" in argv:
        raw = {"elements": [
            {"type": "node", "id": 10, "lat": 41.7658,
             "lon": -72.6734,
             "tags": {"name": "Test Diner", "amenity": "restaurant",
                      "addr:street": "Main Street"}},
            # Same place as a way: must dedupe against the node.
            {"type": "way", "id": 11,
             "center": {"lat": 41.7659, "lon": -72.6734},
             "tags": {"name": "Test Diner", "amenity": "restaurant"}},
            {"type": "node", "id": 12, "lat": 41.7668,
             "lon": -72.6734,
             "tags": {"name": "Test Art", "tourism": "artwork"}},
            {"type": "way", "id": 13,
             "tags": {"highway": "motorway_link",
                      "destination": "Boston;East Hartford",
                      "destination:ref": "I 84 East",
                      "junction:ref": "30", "bridge": "yes"},
             "geometry": [{"lat": 41.7658, "lon": -72.6734},
                          {"lat": 41.7658, "lon": -72.6634}]},
            {"type": "way", "id": 14,
             "tags": {"highway": "motorway_link",
                      "destination": "Boston;East Hartford",
                      "destination:ref": "I 84 East",
                      "junction:ref": "30", "tunnel": "yes"},
             "geometry": [{"lat": 41.7658, "lon": -72.6734},
                          {"lat": 41.7658, "lon": -72.6634}]},
        ]}
        pois, guides = sign_data.transform_signs(raw, projector(cfg))
        assert [p["n"] for p in pois] == ["Test Diner"], pois
        assert pois[0]["street"] == "Main Street"
        assert len(guides) == 1, guides
        g = guides[0]
        assert g["exit"] == "30" and g["ref"] == "I 84 East"
        assert g["dest"] == ["Boston", "East Hartford"]
        assert g["bridge"] is True
        # Travelling east (+x): sign sits south (+z) of the ramp.
        assert g["dx"] > 0.99 and g["z"] > 0, g
        print("fetch-signs self-test ok")
        return 0

    cache_dir = os.path.join(CACHE, city + "-signs")
    os.makedirs(cache_dir, exist_ok=True)
    raw_path = os.path.join(cache_dir, "raw-overpass.json")
    if os.path.exists(raw_path):
        raw_bytes = open(raw_path, "rb").read()
        print("using cached raw Overpass response (%d bytes)"
              % len(raw_bytes))
    elif "--offline" in argv:
        print("no cache at %s and --offline given" % raw_path)
        return 1
    else:
        body = urllib.parse.urlencode({"data": query}).encode()
        req = urllib.request.Request(
            OVERPASS, data=body,
            headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=300) as r:
            raw_bytes = r.read()
        with open(raw_path, "wb") as f:
            f.write(raw_bytes)
        print("fetched %d bytes -> %s" % (len(raw_bytes), raw_path))
    raw = json.loads(raw_bytes)
    pois, guides = sign_data.transform_signs(raw, projector(cfg))
    fetched = datetime.datetime.now(
        datetime.timezone.utc).isoformat()
    # Offline re-merge from cache must be byte-stable: reuse the
    # recorded fetch time when the raw cache is unchanged, or
    # hartford.json churns and the cook report hash breaks.
    prov_path = os.path.join(cache_dir, "provenance.json")
    if os.path.exists(prov_path):
        prev = json.load(open(prov_path))
        if prev.get("rawSha256") == hashlib.sha256(raw_bytes).hexdigest():
            fetched = prev["fetchedUtc"]
    note = {
        "source": "OpenStreetMap via Overpass API (signs.py query)",
        "attribution": ATTRIBUTION,
        "license": "https://opendatacommons.org/licenses/odbl/1-0/",
        "fetchedUtc": fetched,
        "osmBaseTimestamp": (raw.get("osm3s") or {})
        .get("timestamp_osm_base"),
        "rawCache": "city-twin/cache/%s-signs/raw-overpass.json" % city,
        "rawSha256": hashlib.sha256(raw_bytes).hexdigest(),
        "note": ("Business names are OSM name tags rendered as "
                 "plain text in original Sevyn styling; no logos "
                 "or trade dress. Guide destinations are OSM "
                 "destination/destination:ref/junction:ref tags."),
    }
    out_path = merge_into_cooked(city, pois, guides, note)
    provenance = {
        "city": city, "fetchedUtc": fetched,
        "overpassUrl": OVERPASS, "overpassQuery": query,
        "overpassQuerySha256":
            hashlib.sha256(query.encode()).hexdigest(),
        "rawCache": os.path.relpath(raw_path, HERE),
        "rawSha256": hashlib.sha256(raw_bytes).hexdigest(),
        "rawBytes": len(raw_bytes),
        "osmBaseTimestamp": note["osmBaseTimestamp"],
        "cooked": os.path.relpath(out_path, HERE),
        "counts": {"pois": len(pois), "guides": len(guides)},
        "license": "ODbL-1.0",
        "licenseUrl": "https://opendatacommons.org/licenses/odbl/1-0/",
        "attribution": ATTRIBUTION,
    }
    with open(os.path.join(cache_dir, "provenance.json"), "w") as f:
        json.dump(provenance, f, indent=1)
        f.write("\n")
    print("merged %d pois + %d guides into %s"
          % (len(pois), len(guides), out_path))
    print("next: python3 ../generate-hartford.py && "
          "python3 verify-city-twin.py")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
