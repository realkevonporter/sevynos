#!/usr/bin/env python3
"""City-twin gates (run after generate-hartford.py):

  attribution  ODbL attribution present in source, report and
               runtime data; no Google source anywhere
  provenance   provenance.json exists and its cooked hash either
               matches hartford.json or honestly records that the
               committed snapshot predates the fetch script
  scene load   every runtime cell (LOD0 + LOD1) exists, parses as
               GLB, matches asset-manifest bytes/sha256, and the
               LOD1 twin is smaller than LOD0
  signs        real OSM business POIs + guide destinations in
               source/runtime/report, sign atlas material baked
               into cells, raw Overpass cache hash matches
               provenance (Wave 4)
  landmarks    documented heights in the cook report
               (Travelers 161 m, Capitol 87 m, arena massing),
               zero gold markers, trees/piers/towers present
  budget       simulated resident set at spawn + downtown drive
               points under the 26 MiB streaming budget with the
               runtime LOD policy (LOD0 <= 380 m, else LOD1,
               load radius 700 m)
  determinism  --recook reruns the generator and requires
               byte-identical GLBs + report (slow, ~20 s)

Exit 0 = all gates pass. Screenshot gate: preview-city.py
renders an oblique massing preview from the cooked data.
"""
import hashlib
import json
import math
import os
import struct
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.dirname(HERE)
MODELS = os.path.join(ASSETS, "models")
DATA_TS = os.path.join(ASSETS, "..", "..", "src", "underground",
                       "hartford-data.ts")
failures = []


def check(name, ok, detail=""):
    print(("ok   " if ok else "FAIL ") + name + ((" — " + detail) if detail else ""))
    if not ok:
        failures.append(name)


def glb_max_y(path):
    raw = open(path, "rb").read()
    assert raw[:4] == b"glTF", path
    jlen = struct.unpack("<I", raw[12:16])[0]
    doc = json.loads(raw[20:20 + jlen])
    ymax = -1e9
    for acc in doc["accessors"]:
        if acc.get("type") == "VEC3" and "max" in acc:
            ymax = max(ymax, acc["max"][1])
    return doc, ymax


def main():
    report = json.load(open(os.path.join(ASSETS, "city-twin-report.json")))
    source = json.load(open(os.path.join(ASSETS, "hartford.json")))
    manifest = json.load(open(os.path.join(ASSETS, "asset-manifest.json")))
    ts = open(DATA_TS).read()
    runtime = json.loads(ts[ts.index("{"):ts.rindex("}") + 1])
    cfg = json.load(open(os.path.join(HERE, "cities", "hartford.json")))

    # Attribution / licences.
    for label, text in (("source", source["meta"]["attribution"]),
                        ("report", report["attribution"]),
                        ("runtime", runtime["attribution"])):
        check("attribution ODbL in " + label,
              "OpenStreetMap" in text and "ODbL" in text)
    blob = json.dumps([source["meta"]["sources"],
                       [x["url"] for x in cfg["sources"]]]).lower()
    check("no Google source", "google" not in blob)
    check("config sources licensed",
          all(s.get("license") and s.get("attribution")
              for s in cfg["sources"]))

    # Provenance.
    prov_path = os.path.join(HERE, "provenance.json")
    check("provenance.json exists", os.path.exists(prov_path))
    if os.path.exists(prov_path):
        prov = json.load(open(prov_path))
        cooked_hash = hashlib.sha256(
            open(os.path.join(ASSETS, "hartford.json"), "rb").read()
        ).hexdigest()
        check("provenance matches cooked source or records legacy snapshot",
              prov.get("cookedSha256") == cooked_hash
              or prov.get("legacySnapshot") is True,
              prov.get("note", "")[:80])
        check("report source hash matches hartford.json",
              report["sourceSha256"] == cooked_hash)

    # Landmarks / content.
    heights = report["landmarkHeightsM"]
    check("Travelers Tower 161 m", heights.get("Travelers Tower") == 161.0)
    check("Capitol 87 m", heights.get("Connecticut State Capitol") == 87.0)
    check("arena massing present", heights.get("PeoplesBank Arena", 0) > 20)
    check("zero gold markers", report["goldMarkers"] == 0)
    check("trees planted", report["trees"] > 800, str(report["trees"]))
    # Scene-leap street/facade detail (2026-12-29).
    for key, floor in (("streetTrees", 400), ("streetProps", 400),
                       ("acUnits", 800), ("fireEscapes", 40),
                       ("storefronts", 300), ("crosswalks", 150),
                       ("manholes", 400), ("rooftopProps", 200)):
        check("scene detail " + key, report.get(key, 0) > floor,
              str(report.get(key)))
    check("park paths", report["parkPaths"] > 20, str(report["parkPaths"]))
    # Collision export: exact footprints + cook ground solids,
    # so every visible solid collides and no collider is
    # invisible (wave 2, 2026-12-30).
    check("cook colliders exported", report.get("colliders", 0) > 4000,
          str(report.get("colliders")))
    check("building footprint polygons exported",
          len(runtime.get("buildingPolys", [])) == len(runtime["buildingBoxes"])
          and len(runtime.get("colliders", [])) == report.get("colliders"),
          "%d polys, %d colliders" % (len(runtime.get("buildingPolys", [])),
                                      len(runtime.get("colliders", []))))
    check("bridge piers", report["bridgePiers"] > 100,
          str(report["bridgePiers"]))
    check("bridge towers+cables",
          report["bridgeTowers"] >= 2 and report["bridgeCables"] > 0,
          "%d towers %d cables" % (report["bridgeTowers"],
                                   report["bridgeCables"]))
    # Wave 1 terrain/I-84: NED elevation + solved decks.
    deck = report.get("deck", {})
    check("elevated deck kilometres", deck.get("elevatedKm", 0) > 10,
          str(deck))
    check("deck max offset sane", 10 < deck.get("deckMaxM", 0) < 25,
          str(deck.get("deckMaxM")))
    check("NED elevation grid 65x65",
          report.get("elevation", {}).get("grid") == "65x65"
          and "NED" in report.get("elevation", {}).get("source", ""),
          str(report.get("elevation")))
    check("provenance-vertical exists",
          os.path.exists(os.path.join(HERE, "provenance-vertical.json")))
    for ref in ("I 84", "I 91"):
        offs = sorted(o for r in runtime["roads"]
                      if r.get("ref", "").startswith(ref) and r.get("deck")
                      for o in r["deck"])
        check(ref + " deck median elevated",
              bool(offs) and offs[len(offs) // 2] > 5.5,
              "median %.1f m over %d verts"
              % (offs[len(offs) // 2] if offs else -1, len(offs)))
    check("per-type facades",
          len([k for k in report["facades"] if ":" not in k]) >= 10,
          ", ".join(sorted(report["facades"])))

    # Real-name signs (Wave 4).
    pois = source.get("pois", [])
    guides = source.get("guides", [])
    check("business POIs in source", len(pois) >= 180, str(len(pois)))
    check("guide destinations in source", len(guides) >= 40,
          str(len(guides)))
    check("runtime pois/guides agree with source (clip)",
          len(runtime.get("pois", [])) >= 180
          and len(runtime.get("guides", [])) >= 40,
          "%d pois %d guides" % (len(runtime.get("pois", [])),
                                 len(runtime.get("guides", []))))
    check("business signs baked", report.get("businessSigns", 0) >= 150,
          str(report.get("businessSigns")))
    check("blade text signs baked",
          report.get("bladeTextSigns", 0) >= 30,
          str(report.get("bladeTextSigns")))
    check("guide signs baked", report.get("guideSigns", 0) >= 40,
          str(report.get("guideSigns")))
    check("sign atlas dropped none",
          report.get("signAtlasDropped") == 0,
          str(report.get("signAtlasDropped")))
    dests = [d for g in guides for d in g["dest"]]
    check("I-84/I-91 destinations present",
          all(d in dests for d in ("Boston", "Waterbury",
                                   "Springfield", "New Haven")))
    sign_prov = os.path.join(HERE, "cache", "hartford-signs",
                             "provenance.json")
    check("sign provenance exists", os.path.exists(sign_prov))
    if os.path.exists(sign_prov):
        sp = json.load(open(sign_prov))
        raw_path = os.path.join(HERE, sp["rawCache"])
        check("sign raw cache hash matches provenance",
              os.path.exists(raw_path)
              and hashlib.sha256(open(raw_path, "rb").read()).hexdigest()
              == sp["rawSha256"])
        check("sign provenance ODbL",
              "ODbL" in sp.get("attribution", "")
              and sp.get("license") == "ODbL-1.0")

    # Scene load: cells, GLB parse, manifest agreement, LOD size.
    by_path = {a["path"]: a for a in manifest["assets"]}
    cells = runtime["cells"]
    check("cells registered", len(cells) == report["lods"]["lod0"]["cells"]
          == report["lods"]["lod1"]["cells"], str(len(cells)))
    bad = []
    lod1_bigger = 0
    for c in cells:
        for fname in (c["file"], c["lod1File"]):
            path = os.path.join(MODELS, fname)
            if not os.path.exists(path):
                bad.append(fname + " missing")
                continue
            raw = open(path, "rb").read()
            entry = by_path.get("assets/models/" + fname)
            if not entry or entry["bytes"] != len(raw) or \
                    entry["sha256"] != hashlib.sha256(raw).hexdigest():
                bad.append(fname + " manifest mismatch")
            try:
                glb_max_y(path)
            except Exception as e:  # noqa: BLE001
                bad.append(fname + " GLB parse: " + str(e))
        if c["lod1Bytes"] >= c["bytes"]:
            lod1_bigger += 1
    check("all cell GLBs load + manifest agrees", not bad, "; ".join(bad[:4]))
    atlas_cells = 0
    for c in cells:
        doc, _y = glb_max_y(os.path.join(MODELS, c["file"]))
        if any(m["name"] == "hartford-biz-sign"
               for m in doc["materials"]):
            atlas_cells += 1
    check("sign atlas material in LOD0 cells", atlas_cells >= 20,
          "%d cells" % atlas_cells)
    check("LOD1 smaller than LOD0 (all but tiny ground cells)",
          lod1_bigger <= 4, "%d cells not smaller" % lod1_bigger)
    check("LOD1 tris << LOD0 tris",
          report["lods"]["lod1"]["tris"] < report["lods"]["lod0"]["tris"] * 0.35,
          "%d vs %d" % (report["lods"]["lod1"]["tris"],
                         report["lods"]["lod0"]["tris"]))

    # Geometry truth: the Travelers cell really reaches ~161 m
    # above its base, the Capitol cell ~87 m above the terrace.
    def cell_at(x, z):
        cx, cz = math.floor(x / 256), math.floor(z / 256)
        return next(c for c in cells if c["cx"] == cx and c["cz"] == cz)
    _doc, ymax = glb_max_y(os.path.join(
        MODELS, cell_at(42, 133)["file"]))
    check("Travelers cell geometry reaches tower height",
          ymax > 150, "maxY %.1f" % ymax)
    _doc, ymax = glb_max_y(os.path.join(
        MODELS, cell_at(-738, 185)["file"]))
    check("Capitol cell geometry reaches dome height",
          ymax > 95, "maxY %.1f (terrace + 87 m)" % ymax)

    # Streaming budget simulation with the runtime LOD policy.
    policy = report["lodPolicy"]
    worst = 0
    for (px, pz) in [(10, -10), (-300, -300), (-738, 185), (500, 0),
                     (0, 600), (-600, 300)]:
        resident = 0
        for c in cells:
            ccx, ccz = (c["cx"] + 0.5) * 256, (c["cz"] + 0.5) * 256
            d = math.hypot(ccx - px, ccz - pz)
            if d <= policy["loadRadiusM"]:
                resident += c["bytes"] if d <= policy["lod0MaxDistM"] \
                    else c["lod1Bytes"]
        worst = max(worst, resident)
    check("resident set within streaming budget",
          worst <= policy["budgetBytes"],
          "worst %.1f MiB of %.0f MiB" % (worst / 1048576,
                                          policy["budgetBytes"] / 1048576))

    if "--recook" in sys.argv:
        def hashes():
            out = {}
            for f in sorted(os.listdir(MODELS)):
                if f.startswith("hartford-cell-"):
                    out[f] = hashlib.sha256(
                        open(os.path.join(MODELS, f), "rb").read()
                    ).hexdigest()
            out["report"] = hashlib.sha256(open(
                os.path.join(ASSETS, "city-twin-report.json"), "rb").read()
            ).hexdigest()
            return out
        before = hashes()
        subprocess.run([sys.executable,
                        os.path.join(ASSETS, "generate-hartford.py")],
                       check=True, capture_output=True)
        after = hashes()
        check("recook byte-identical (deterministic)", before == after)

    print("verify-city-twin: %s" % ("ALL GATES PASS" if not failures
                                    else "FAILED: " + ", ".join(failures)))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
