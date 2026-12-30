#!/usr/bin/env python3
"""Hartford County gates (run after fetch-county.py).

  attribution  ODbL in cooked data + report + provenance; no
               Google source anywhere
  provenance   provenance-county.json cooked hash matches
               hartford-county.json; every query recorded with
               hash/elements/licence-bearing source config
  coverage     29 towns, 7 inner with buildings, outer tier
               honestly building-free; every town has roads
  highways     I-84/I-91/I-291/CT 2/US 5/US 44 corridors with
               km + race checkpoints
  bundle       encoded sizes reported; runtime county-data.ts
               agrees with the cooked JSON counts
  boundary     places inside the county polygon; boundary
               ring decodes to a real county-scale extent

Exit 0 = all gates pass. Resident-instance simulation lives
in v2/apps/test/county-test.js (countyResidentEstimate).
"""
import base64
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.dirname(HERE)
failures = []


def check(name, ok, detail=""):
    print(("ok   " if ok else "FAIL ") + name
          + ((" — " + detail) if detail else ""))
    if not ok:
        failures.append(name)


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


def point_in_rings(rings, x, z):
    inside = False
    for ring in rings:
        for i in range(len(ring)):
            x0, z0 = ring[i]
            x1, z1 = ring[(i + 1) % len(ring)]
            if (z0 > z) != (z1 > z):
                if x < (x1 - x0) * (z - z0) / (z1 - z0) + x0:
                    inside = not inside
    return inside


def main():
    cooked_path = os.path.join(ASSETS, "hartford-county.json")
    cooked = json.load(open(cooked_path))
    report = json.load(open(os.path.join(ASSETS, "county-report.json")))
    prov = json.load(open(os.path.join(HERE, "provenance-county.json")))
    cfg = json.load(open(os.path.join(
        HERE, "cities", "hartford-county.json")))

    for label, text in (("cooked", cooked["meta"]["attribution"]),
                        ("report", report["attribution"]),
                        ("provenance", prov["attribution"])):
        check("attribution ODbL in " + label,
              "OpenStreetMap" in text and "ODbL" in text)
    blob = json.dumps([cooked["meta"]["sources"],
                       [s["url"] for s in cfg["sources"]]]).lower()
    check("no Google source", "google" not in blob)
    check("config sources licensed",
          all(s.get("license") and s.get("attribution")
              for s in cfg["sources"]))

    digest = hashlib.sha256(open(cooked_path, "rb").read()).hexdigest()
    check("provenance cooked hash matches",
          prov.get("cookedSha256") == digest)
    check("provenance queries recorded",
          len(prov.get("queries", {})) >= 5 and all(
              q.get("sha256") and q.get("elements", 0) > 0
              for q in prov["queries"].values()))

    counts = cooked["meta"]["counts"]
    check("counts agree cooked/report/provenance",
          counts == report["counts"] == prov["counts"],
          str(counts))
    check("29 towns", counts["towns"] == 29
          and len(cooked["towns"]) == 29)
    inner = [t for t in cooked["towns"] if t.get("tier") == "inner"]
    outer = [t for t in cooked["towns"] if t.get("tier") == "outer"]
    check("7 inner towns with buildings",
          len(inner) == 7 and all(t["buildings"] > 5000 for t in inner),
          ", ".join("%s %d" % (t["n"], t["buildings"]) for t in inner))
    check("outer tier building-free (honest tier)",
          len(outer) == 22 and all(t["buildings"] < 100 for t in outer))
    check("every town has roads",
          all(t["roads"] > 0 and t["roadKm"] > 0
              for t in cooked["towns"]))
    check("residential streets cooked (inner)",
          cooked["meta"]["roadsByClass"]["residential"] > 3000)

    for ref in cfg["highwayRefs"]:
        h = next((h for h in cooked["highways"] if h["ref"] == ref), None)
        check("highway " + ref,
              bool(h) and h["km"] > 10 and len(h["checkpoints"]) >= 3,
              ("%s km, %d checkpoints" % (h["km"], len(h["checkpoints"])))
              if h else "missing")

    rings = decode_polygons(cooked["boundaryEncoded"])
    xs = [p[0] for r in rings for p in r]
    zs = [p[1] for r in rings for p in r]
    check("county boundary extent county-scale",
          max(xs) - min(xs) > 40000 and max(zs) - min(zs) > 40000,
          "%.0f x %.0f m" % (max(xs) - min(xs), max(zs) - min(zs)))
    outside = [p["n"] for p in cooked["places"]
               if not point_in_rings(rings, p["x"], p["z"])]
    check("all places inside county polygon", not outside, str(outside))

    ts = open(os.path.join(ASSETS, "..", "..", "src", "underground",
                           "county-data.ts")).read()
    runtime = json.loads(ts[ts.index("{"):ts.rindex("}") + 1])
    check("runtime county-data counts agree",
          runtime["meta"]["counts"] == counts)
    check("encoded sizes sane",
          report["encodedBytes"]["buildings"] < 1024 * 1024
          and report["encodedBytes"]["roads"] < 512 * 1024,
          str(report["encodedBytes"]))

    print("FAILURES: %d" % len(failures) if failures else "all gates pass")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
