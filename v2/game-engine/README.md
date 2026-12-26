# Sevyn game engine (native core + wgpu backend, slice 2 2026-12-25)

Rust + ECS core for native SevynOS games, exposed to developers
through an RN/TypeScript API (`v2/apps/src/runner/engine.ts` is
the first consumer). Three.js stays the web/embed layer.

## Why hand-rolled ECS, not Bevy

Bevy is pre-1.0 (API breaks roughly every release) and pulls a
large dependency tree into CI and the image. The core is
hand-rolled and zero-dependency; wgpu itself is the one real
dependency, behind the optional `wgpu` feature so the core
still builds/tests alone.

- `src/lib.rs` — ECS world (entities, component stores, systems
  as plain deterministic functions).
- `src/runner.rs` — Sevyn Runner sim at fixed 60 Hz, embed parity
  (3 lanes, low/high/full rows, coin line in the free lane,
  +25/coin, speed 14 ramping, score = floor(distance)+coins*25).
- `src/render.rs` — FOV-62 camera projection to a painter-ordered
  draw-list: the render contract every backend consumes.
- `src/instance.rs` — draw-list -> GPU instances (colour parse,
  distance fog to sky, directional shade), pure + unit-tested
  for 1:1 parity with the draw-list.
- `src/wgpu_backend.rs` (feature `wgpu`) — instanced-quad wgpu
  renderer: rounded-corner SDF, top-light gradient, painter
  order. Adapter selection is Vulkan where an ICD exists, GL
  (Mesa EGL/GLES — what the image stages today) otherwise,
  software adapter last and reported as software, never dressed
  as GPU.
- `src/bin/sevyn-gamed.rs` — the surface host daemon the image
  stages (`/usr/local/bin/sevyn-gamed`, socket
  `/run/sevyn-game.sock`). Apps with the `game` permission send
  a draw-list via `Sevyn.gameRender`; the daemon renders it
  with wgpu into `/sevyn-game-<id>` SHM
  (`v2/game/game-frame.h`) and the Fabric `SevynGameView`
  composites it — the MapFrame/WebFrame pattern. Honest limit:
  the frame renders to an offscreen wgpu texture published via
  SHM, not a direct wl_subsurface swapchain (Genesis does not
  expose subsurface placement to app windows yet); no WebView
  or canvas anywhere. `sevyn-gamed --selftest` renders one
  Runner frame and prints the adapter + checksum.

The TypeScript mirror (`engine.ts`) implements the identical
sim; the Runner Native screen sends its draw-list to the wgpu
surface each frame and falls back to drawing the same list as
RN Views — labeled with the reason — when no adapter answers.

Run: `cargo test` (core) and `cargo test --features wgpu`
(backend; renders a real frame when an adapter exists, skips
honestly when none does). Both are quality.yml jobs.
