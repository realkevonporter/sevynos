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
   roads / buildings / parks / water / landmarks / business
   POIs / highway destinations plus a 65×65
   USGS NED bare-earth elevation grid. `fetch-vertical.py`
   enriches an existing snapshot with OSM layer/bridge/tunnel
   tags (geometry-matched) + the NED grid without churning
   the road snapshot; provenance in `provenance-vertical.json`.
   `fetch-signs.py` merges named POIs + guide destinations
   (cache in `cache/<city>-signs/`). The raw Overpass response is cached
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
- **USGS NED 10 m bare-earth DEM (3DEP) via OpenTopoData —
  public domain.** SRTM was replaced 2026-12-30: its surface
  model sampled downtown towers (Main St 32–37 m, above the
  Capitol terrace); NED gives Main St ~17 m, Capitol ~25 m.
- **No Google data** (Maps, Street View, Earth) at any stage.
- Connecticut state open data (data.ct.gov / CT GIS) is not
  used yet: a dataset enters only after its specific licence
  terms are verified and recorded in the city config.

## Real-name signs (Wave 4, 2026-12-30)

Kevon: "use the info from the map data to populate the signs
with actual businesses." `signs.py` + `fetch-signs.py` fetch
named OSM POIs (amenity/shop/leisure/tourism/office/craft/
healthcare) and motorway/trunk `destination` tags, cache the
raw Overpass response in `cache/<city>-signs/` with provenance
(query, SHA-256, ODbL licence, fetch time), and merge
`pois`/`guides` into `<city>.json` without churning the rest
of the snapshot. A full `fetch-city.py` refresh cooks the same
keys in one pass. The cook bakes a per-cell sign-texture atlas
(1024×1024; 512×48 business tiles, 512×96 guide tiles) into
the LOD0 streaming cells: fascia + blade text signs at the
real POI locations facing the nearest street, and green
I-84/I-91 guide panels beside the ramps facing traffic with
the real exit destinations. Names are plain text in original
Sevyn styling (hashed neon for food/shops, warm fascia for
institutions, cool white for banks/offices) — no logos, brand
colours or trade dress. Runtime data carries the POI/guide
lists for HUD/minimap; attribution stays in-game.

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
  photogrammetry. Elevation is NED bare-earth, 65×65 grid
  (~40 m), lightly smoothed. Deck heights are solved from
  OSM layer/bridge/tunnel tags in the generator (I-84/I-91
  viaduct ~7 m, stacks higher, ramps grade); tunnels stay
  at terrain, labelled in-game.
- Nothing here is GF65-proven until it runs on the GF65:
  cell streaming, LOD swaps, landmark scale and night
  floodlights all need device proof.

## County tier (wave 3, 2026-12-30)

`fetch-county.py` + `cities/hartford-county.json` extend the
twin from downtown Hartford to Hartford County, clipped to
the OSM county boundary polygon (relation 1839541, historic
geographic county), not a bbox:

- **Downtown clip** — unchanged full GLB cells.
- **Inner towns** (Hartford, West/East Hartford, Wethersfield,
  Windsor, Bloomfield, Newington) — every residential street
  in the lane graph + 108,580 building footprints as instanced
  massing (real centroid/bbox; heights OSM-tagged where
  available, else documented estimates; shared procedural
  archetype facades, axis-aligned to the footprint bbox).
- **Outer county** (22 towns) — motorway..tertiary roads,
  places, town boundaries. No residential streets or
  buildings; labelled "outer tier" in the HUD. Full-county
  residential+buildings was rejected for this cook: it would
  multiply encoded data and instance load for towns reached
  rarely, while the inner ring is where suburb driving happens.

Runtime (`county.ts`): 1 km streaming cells, class-based
ribbon LOD radii (motorway 1500 m … residential 650 m),
capped instance sets (≤1400 ribbons, ≤800 buildings within
750 m), typed-array building store, town-at-point from real
boundaries, per-town spawns snapped to surface streets,
highway race checkpoints (I-84/I-91/I-291/CT 2/US 5/US 44),
reset-to-road that stays in the suburb. Gates:
`verify-county.py` + county/underground tests;
`preview-county.py` renders the county + a suburb zoom from
the cooked data. Raw Overpass cache lives in `cache/`
(git-ignored); hashes/queries/counts are committed in
`provenance-county.json`, coverage per town in
`../county-report.json`.
