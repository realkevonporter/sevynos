# Maps on Fabric (React Native, native MapLibre)

The Maps app rebuilt on the real React Native runtime under Fabric
over the native MapLibre surface (S6 of the Maps RN rebuild,
2026-12-11; scope R1 in
`~/workspace/sevynos-maps-app/rn-rebuild/SCOPE.md`). The reconciler
WebView shell (`../Maps.tsx`, `../maps-main.tsx`, `../maps-url.ts`)
is gone — WebView does not mount under Fabric, and the map is now
the host's `SevynMapView` component (S3–S5) through the typed
`sevyn-map-view` wrapper: native vector tiles (OpenFreeMap Liberty,
style URL as config in `maps-lib.ts`), host-owned pan / zoom /
rotate / tilt gestures, native markers, native route polyline.
Attribution `© OpenStreetMap contributors` is on the map at all
times.

## What v1 does

- **Search + places** — Photon autocomplete (interim public
  instance, labelled in the panel): debounced, throttled, cached,
  biased to the camera centre. A result moves the camera and drops
  a pin.
- **Pins** — tap the map to drop a pin; Nominatim reverse geocode
  names it (serialised at ≤1 req/s per its usage policy, cached).
- **Saved places** — Home / Work / favourites + recents + manual
  My Location, persisted to `/data/.maps-state.json`, rendered as
  native markers.
- **Directions** — OSRM demo car / bike / foot (interim, labelled):
  native route polyline, duration/distance summary, step list,
  camera fitted to the route.
- **Turn-by-turn navigation** (Kevon, 2026-12-11) — Start from a
  route: next-turn banner, remaining distance + ETA, camera
  following at heading with tilt, off-route recalculation. The
  engine sits behind a location-provider interface; SevynOS
  hardware has no GPS yet, so V1 providers are simulated (drive
  the route, speed multiplier) and manual (tap to place yourself),
  labelled in the banner. Voice prompts need a speech service
  SevynOS does not have yet — visual only, named follow-up.
- **Honest location** — "Use Current Location" asks
  sevyn-locationd (`sevyn location get --app maps`; GPS/manual/IP
  with source + accuracy labelled, Location Services master
  switch in Settings > Privacy), plus manual set + saved places
  as the fallback. No fix is faked.
- Light/dark + user accent through the shared theme, like
  Music/Messages. Map chrome: zoom, compass (bearing readout +
  reset), 3D tilt toggle, My Location, scale bar.

Named follow-on phases (scope R2, not v1, not dropped): 3D +
satellite, voice guidance, traffic, transit, offline maps.
Self-hosting the interim services (Photon / Valhalla) is the
production follow-up; endpoints are config in `maps-lib.ts`.

## Permissions

`["cli.exec"]` only. The native surface fetches tiles host-side
(no Chromium, so `browser` is dropped), and the interim service
calls ride `sevyn net fetch` through the CLI bridge (the Store
download precedent — a Fabric app has no JS `fetch`). Tile cache:
the host defaults `SEVYN_MAP_CACHE_DIR` to `/data/maps-cache`
(env override retained for tests).

## Why this dir is self-contained

Metro's `watchFolders` are `[SRC_DIR, TOOLCHAIN, VENDOR]`
(`v2/app-build/metro.config.js`): a Fabric app source dir cannot
import shared modules from elsewhere in the repo tree. So this dir
carries the small shared modules it needs as local files:

| file                  | canonical source          | sync                                                                                                                         |
| --------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `cli.ts`              | `v2/apps/src/cli.ts`      | byte-identical                                                                                                               |
| `icons.ts`            | `v2/apps/src/icons.ts`    | byte-identical                                                                                                               |
| `tokens.js` / `.d.ts` | `v2/rn/renderer/tokens.*` | byte-identical                                                                                                               |
| `theme.ts`            | `v2/apps/src/theme.ts`    | identical except the two tokens import lines (`./tokens` instead of `../../rn/renderer/tokens`) + the copy notice at the top |

`v2/apps/test/messages-fabric-sync-test.js` pins the copies (all
three Fabric apps) to their canonicals and fails loudly on drift.
Do NOT edit a copy's logic here — edit the canonical file and
re-sync.

`maps-lib.ts` is this app's own pure library (persisted state,
saved places, Photon/Nominatim/OSRM contracts, camera fitting,
formatters) — unit-tested by `v2/apps/test/maps-lib-test.mjs`
without a daemon. `react-native.d.ts` and `sevyn-map-view.d.ts`
declare the used surfaces for `tsc` (the v2/apps tsconfig has no
react-native dependency and cannot see the wrapper).

## Build

From the repo root (see `v2/rn/host/test-fabric-hello.sh` for the
toolchain staging — the toolchain needs a real `node_modules` copy,
not a symlink):

```
SEVYN_RN_VENDOR=<repo>/v2/rn/vendor/react-native-0.88 \
node <toolchain>/build-user-app.mjs \
  --src v2/apps/src/maps --out maps.sevyn \
  --toolchain <toolchain> --bundler metro --renderer fabric
```

Maps is a standalone Store app (D4, the Solitaire/Messages model):
not in `apps.ts`, no dock/launcher entry, no image bake. The Store
bundle is the Metro bundle above, or equivalently the extracted
`app.hbc` fed to `make-bundles.py --maps-hbc` (whose maps block
carries renderer `"fabric"`, version 2.0.0, permissions
`["cli.exec"]`, colour/glyph matching the Store listing, category
Navigation in the catalog). Store publish is S7. Headless proof:
`v2/rn/host/test-fabric-maps.sh` (quality.yml host-compile) — the
app mounts, a real map frame paints, chrome + attribution render,
a map tap drops a pin, zoom moves the camera.
