# City-twin pipeline

Generic, documented, reproducible pipeline that turns open map
data into a streaming free-roam city for Sevyn Underground.
Hartford is the first city; another city is a new config file,
not new code.

## Stages

1. **Config** — `cities/<city>.json`: centre, bbox, clip rect,
   cell size, sources with licences, landmark height overrides
   with citations, honesty notes.
2. **Fetch** — `fetch-city.py <city>`: Overpass API query for
   roads / buildings / parks / water / landmarks plus a 16×16
   SRTM elevation grid. The raw Overpass response is cached
   verbatim in `cache/<city>/raw-overpass.json` and
   `cache/<city>/provenance.json` records the query, URLs,
   SHA-256 hashes, counts, licences and fetch time. Output is
   the cooked input `../<city>.json` (local tangent-plane
   metres, x east / z south). `--dry-run` prints the query,
   `--offline` reuses the cache, `--self-test` exercises the
   transform on a synthetic payload with no network.
3. **Cook** — `../generate-hartford.py`: deterministic GLB
   streaming cells (256 m), LOD0 full detail + LOD1 massing
   twin per cell, runtime data (`hartford-data.ts`),
   `asset-manifest.json`, and `../city-twin-report.json`
   (facade histogram, landmark heights, tree/bridge counts,
   LOD tris/bytes, source hash, attribution). Same input →
   byte-identical output; there is no `random` module and no
   wall clock anywhere in the cook.
4. **Gates** — `verify-city-twin.py` (attribution, provenance,
   scene load, manifest agreement, landmark geometry, streaming
   budget simulation; `--recook` proves determinism) and
   `preview-city.py` (oblique massing preview PNG from the
   cooked data — a data-truth check, not a game render).

## Licences (verified per source, in the config)

- **OpenStreetMap via Overpass — ODbL 1.0.** Attribution
  ("© OpenStreetMap contributors") is mandatory, shown in-game,
  in the cooked data, the report and the runtime bundle.
  Derived databases are share-alike under ODbL.
- **SRTM elevation (NASA/USGS) via OpenTopoData — public
  domain.**
- **No Google data** (Maps, Street View, Earth) at any stage.
- Connecticut state open data (data.ct.gov / CT GIS) is not
  used yet: a dataset enters only after its specific licence
  terms are verified and recorded in the city config.

## What the cook builds

- **Per-type procedural facades**: OSM `building=*` type picks
  the recipe (palette, floor height, window grid, lit ratio,
  window size, tone) — glass-curtain offices, punched-window
  brick apartments, tall church windows, marble civic,
  open-deck parking bands, storefront glazing, no-window
  sheds/roofs. `building=yes` falls back by height band.
  Palette choice within a type is a seeded hash of the
  footprint, so a building looks the same on every cook.
- **Landmark massing at documented heights** (Hartford):
  Travelers Tower tapered tiers to 161 m, Connecticut State
  Capitol walls + gold dome/cupola to 87 m, PeoplesBank Arena
  panelled bowl + concourse band + inset roof, Memorial Arch,
  Old State House cupola, Colt Armory onion dome. Silhouettes
  are original procedural massing, not surveyed models.
- **Parks**: deterministic tree scatter + radiating paths on
  sizeable greens, densest in Bushnell Park / Capitol grounds /
  riverfront. No park is a flat decal.
- **Bridges**: deck + edge girder/parapet, paired piers every
  ~42 m to water/ground, towers + cable stays on long river
  spans (generic procedural structure, labelled as such).
- **No floating markers.** The old 170 gold diamond markers
  are gone; landmarks are the buildings themselves. Discovery
  is HUD/minimap; night floodlights cover only major landmarks.
- **LOD1 twins**: same cells/footprints, massing only (no
  windows/paint/lights/trees, coarse ground, half-resolution
  maps). Runtime picks LOD0 within 380 m, LOD1 beyond (40 m
  hysteresis), load radius 700 m, inside the 26 MiB streaming
  budget (worst simulated resident set ≈ 5.4 MiB).

## Honest limits

- Heights are real only where OSM tags them (Hartford:
  94/1142) or a cited landmark override applies; the rest are
  documented estimates (`hs: "estimated"` in the cooked data).
- The committed `hartford.json` snapshot predates
  `fetch-city.py` (cooked 2026-12-26; raw response not
  retained — `provenance.json` records this). It is fully
  reproducible from the committed file; a fetch refresh is a
  deliberate, reviewed data update with new counts.
- Facades/trees/bridge structure are procedural, not
  photogrammetry. Elevation is coarse SRTM 30 m, smoothed.
- Nothing here is GF65-proven until it runs on the GF65:
  cell streaming, LOD swaps, landmark scale and night
  floodlights all need device proof.
