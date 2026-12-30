#!/usr/bin/env python3
"""Business + highway-guide sign data from OpenStreetMap.

Wave 4 (2026-12-30): Kevon asked for signs populated with actual
businesses from the map data. The committed hartford.json had
roads/buildings/landmarks but no shop/amenity POIs and no
destination tags, so this module extends the city-twin fetch:

- POIs: named amenity/shop/leisure/tourism/office/craft/
  healthcare elements (node/way/relation, centre point) become
  storefront/blade text signs near their real locations.
- Guide signs: motorway/trunk ways carrying OSM `destination`
  (+ `destination:ref`, `junction:ref`) tags become green
  highway guide signs with the real exit destinations
  (I-84/I-91/CT 2/US 44 around downtown Hartford).

Names are rendered as plain text in original Sevyn styling
(neon palette / warm fascia / green guide panel). No logos, no
trade dress, no brand colours are copied from any business.
Map data is © OpenStreetMap contributors, ODbL 1.0: attribution
is mandatory and derived datasets stay share-alike.

Used by fetch-signs.py (signs-only refresh merged into the
committed <city>.json, raw response cached + provenance) and by
fetch-city.py (full refresh cooks pois/guides in one pass).
"""
import math

# Tag keys that mark a named place worth a sign, in priority
# order when an element carries several (a pharmacy is both
# amenity=pharmacy and healthcare=pharmacy; amenity wins).
POI_KEYS = ("amenity", "shop", "leisure", "tourism", "office",
            "craft", "healthcare")

# Named things that are not businesses/institutions with a
# storefront: artwork, parks, parking furniture and the like
# already have landmark/park treatment in the cook.
EXCLUDE_KINDS = {
    "tourism:artwork", "tourism:information",
    "leisure:park", "leisure:garden", "leisure:pitch",
    "leisure:playground", "leisure:nature_reserve",
    "amenity:parking", "amenity:parking_entrance",
    "amenity:parking_space", "amenity:bicycle_parking",
    "amenity:charging_station", "amenity:fountain",
    "amenity:clock", "amenity:public_bookcase",
    "amenity:bench", "amenity:waste_basket", "amenity:atm",
    "amenity:vending_machine", "amenity:recycling",
    "amenity:grave_yard", "amenity:shower", "amenity:toilets",
    "shop:vacant", "office:vacant",
}

GUIDE_HIGHWAYS = ("motorway", "motorway_link", "trunk",
                  "trunk_link")


def sign_query(bbox):
    """Overpass query for sign data only (POIs + destinations).

    POIs come back with `out center tags` (one point per named
    place); destination ways come back with full geometry so the
    guide sign can sit beside the ramp facing traffic."""
    b = "%s,%s,%s,%s" % (bbox["south"], bbox["west"],
                         bbox["north"], bbox["east"])
    poi = "\n".join(
        '  nwr["name"]["%s"](%s);' % (k, b) for k in POI_KEYS)
    return """[out:json][timeout:180];
(
%s
);
out center tags;
way["destination"]["highway"~"motorway|motorway_link|trunk|trunk_link"](%s);
out geom tags;
""" % (poi, b)


def poi_kind(tags):
    for k in POI_KEYS:
        if k in tags:
            return k + ":" + tags[k]
    return None


def _element_point(el):
    if el["type"] == "node":
        return el.get("lat"), el.get("lon")
    centre = el.get("center") or {}
    if centre.get("lat") is not None:
        return centre["lat"], centre["lon"]
    geom = el.get("geometry") or []
    if geom:  # full-fetch shape: centroid of the outline
        return (sum(g["lat"] for g in geom) / len(geom),
                sum(g["lon"] for g in geom) / len(geom))
    return None, None


def transform_pois(raw, project):
    """Named POIs -> [{n, k, x, z, osm, street?}] sorted by
    name/position. Node+way duplicates of the same place (same
    name and kind within 30 m) collapse to one sign."""
    pois = []
    elements = sorted(
        raw.get("elements", []),
        key=lambda e: ({"node": 0, "way": 1, "relation": 2}
                       .get(e.get("type"), 3), e.get("id", 0)))
    for el in elements:
        tags = el.get("tags", {})
        name = (tags.get("name") or "").strip()
        kind = poi_kind(tags)
        if not name or not kind or kind in EXCLUDE_KINDS:
            continue
        lat, lon = _element_point(el)
        if lat is None or lon is None:
            continue
        x, z = project(lat, lon)
        if any(p["n"] == name and p["k"] == kind
               and math.hypot(p["x"] - x, p["z"] - z) < 30.0
               for p in pois):
            continue
        poi = {"n": name, "k": kind, "x": x, "z": z,
               "osm": "%s/%d" % (el["type"], el["id"])}
        if tags.get("addr:street"):
            poi["street"] = tags["addr:street"]
        pois.append(poi)
    pois.sort(key=lambda p: (p["n"].lower(), p["x"], p["z"]))
    return pois


def _point_along(pts, dist):
    """Point + unit direction `dist` metres along a polyline
    (clamped to the last segment)."""
    walked = 0.0
    for i in range(len(pts) - 1):
        (x0, z0), (x1, z1) = pts[i], pts[i + 1]
        ln = math.hypot(x1 - x0, z1 - z0)
        if ln < 0.5:
            continue
        if walked + ln >= dist:
            t = (dist - walked) / ln
            return (x0 + (x1 - x0) * t, z0 + (z1 - z0) * t,
                    (x1 - x0) / ln, (z1 - z0) / ln)
        walked += ln
    (x0, z0), (x1, z1) = pts[-2], pts[-1]
    ln = math.hypot(x1 - x0, z1 - z0) or 1.0
    return x1, z1, (x1 - x0) / ln, (z1 - z0) / ln


def transform_guides(raw, project):
    """Destination-tagged motorway/trunk ways -> guide signs
    [{exit, ref, dest[], x, z, dx, dz, bridge, osm}].

    The sign sits beside the ramp ~35 m along the way (past the
    gore), offset to the right of travel, facing oncoming
    traffic (dx/dz is the travel direction; the panel normal is
    its negation). Chained segments of one ramp repeat the same
    destination tags, so identical (exit, ref, dest) signs
    within 150 m collapse to one. Tunnel ways are skipped: a
    guide sign underground helps nobody."""
    guides = []
    for el in sorted(raw.get("elements", []),
                     key=lambda e: e.get("id", 0)):
        tags = el.get("tags", {})
        if el["type"] != "way" or "destination" not in tags:
            continue
        if tags.get("highway") not in GUIDE_HIGHWAYS:
            continue
        if tags.get("tunnel") and tags["tunnel"] != "no":
            continue
        geom = el.get("geometry") or []
        if len(geom) < 2:
            continue
        pts = [project(g["lat"], g["lon"]) for g in geom]
        x, z, dx, dz = _point_along(pts, 35.0)
        # Right of travel in x-east/z-south space (travelling
        # north, dz=-1, the right side is east, +x).
        rx, rz = -dz, dx
        sx, sz = round(x + rx * 7.5, 1), round(z + rz * 7.5, 1)
        dest = [d.strip() for d in tags["destination"].split(";")
                if d.strip()][:3]
        if not dest:
            continue
        guide = {
            "exit": tags.get("junction:ref"),
            "ref": tags.get("destination:ref"),
            "dest": dest,
            "x": sx, "z": sz,
            "dx": round(dx, 3), "dz": round(dz, 3),
            "osm": "way/%d" % el["id"],
        }
        if tags.get("bridge") and tags["bridge"] != "no":
            guide["bridge"] = True
        key = (guide["exit"], guide["ref"], tuple(dest))
        if any((g["exit"], g["ref"], tuple(g["dest"])) == key
               and math.hypot(g["x"] - sx, g["z"] - sz) < 150.0
               for g in guides):
            continue
        guides.append(guide)
    guides.sort(key=lambda g: (g["exit"] or "", g["ref"] or "",
                               g["dest"], g["x"], g["z"]))
    return guides


def transform_signs(raw, project):
    return transform_pois(raw, project), transform_guides(raw, project)
