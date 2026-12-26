# Sevyn game engine (native core, first slice 2026-12-25)

Rust + ECS core for native SevynOS games, exposed to developers
through an RN/TypeScript API (`v2/apps/src/runner/engine.ts` is the
first consumer). Three.js stays the web/embed layer.

## Why hand-rolled ECS, not Bevy (this slice)

Bevy is pre-1.0 (API breaks roughly every release) and pulls a
large wgpu/naga dependency tree into CI and the image. There is
also no Fabric native-surface path yet to present a wgpu
swapchain into an app window (SevynWebView/WPE and
GenesisPresenter are the existing surface patterns; neither hosts
an arbitrary wgpu surface today). So slice 1 is the real core with
zero dependencies:

- `src/lib.rs` — ECS world (entities, component stores, systems
  as plain deterministic functions).
- `src/runner.rs` — Sevyn Runner sim at fixed 60 Hz, embed parity
  (3 lanes, low/high/full rows, coin line in the free lane,
  +25/coin, speed 14 ramping, score = floor(distance)+coins*25).
- `src/render.rs` — FOV-62 camera projection to a painter-ordered
  draw-list. Today the RN Native screen draws it as native Views;
  the wgpu backend consumes the same list once surface plumbing
  lands. That is the honest limit of this slice — no WebView or
  canvas disguise.

The TypeScript mirror (`engine.ts`) implements the identical
constants/rules so the Store app plays the same game now; the
Rust crate is the canonical core the wgpu host will embed.

Run: `cargo test` in this directory (also a quality.yml job).
