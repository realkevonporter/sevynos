# Sevyn Browser — Fabric RN shell

Safari-like shell for the WPE WebKit engine (`sevyn-webd`), Kevon
approved 2026-12-12. Scope: `../../SCOPE.md` · contract:
`../../CONTRACT.md` · mockup: `sevyn-browser-mockup`.

## What's here

| File             | Role                                                                                                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.tsx`      | Fabric entry (`AppRegistry`, appId `browser`) + error boundary                                                                                                         |
| `Browser.tsx`    | Shell: sidebar, toolbar-above-tabs, address/search pill, Start Page, Reader, Privacy Report, private tabs, PWA Add to Dock, extensions, downloads, find, zoom, history |
| `browser-lib.ts` | Pure logic (address-vs-search, tab neighbours, privacy aggregation, zoom/reader scales) — unit-tested                                                                  |
| `webd.ts`        | `WebdClient` interface + CLI transport (`sevyn web …`, JSON)                                                                                                           |
| `mock-webd.ts`   | Pre-spike in-process engine: fixture pages implementing the full contract; shell labels it "Engine preview"                                                            |
| `theme.ts`       | Light/dark palette pairs, mockup violet glass                                                                                                                          |
| `manifest.json`  | `renderer: "fabric"`, version 2.0.0, `cli.exec` only                                                                                                                   |

Boot behaviour: if `sevyn web status` answers, the shell uses the
daemon; otherwise the mock. No other code path changes when the spike
lands — the page rect becomes the `SevynWebView` DMA-BUF texture
(CONTRACT.md, page surface).

## Landing in the repo (after fresh-tree clearance)

1. Copy this dir to `v2/apps/src/browser/` (mirrors `settings/`,
   `maps/` Fabric layout; add `react-native.d.ts` used-surface decls
   like theirs).
2. `make-bundles.py`: browser bundle becomes Fabric v2.0.0 (like
   Maps/Messages standalone pattern) — replaces the Chromium-adoption
   `Browser.tsx`/`browser-main.tsx` path only once `sevyn-webd` is in
   the image; until then keep the stock browser and ship this as the
   Store preview **only if Kevon wants a mock-surface app in the
   Store** (default: no — publish when usable, i.e. engine spike
   proven on the GF65).
3. Tests: `test/browser-test.mjs` → `v2/apps/test/browser-test.mjs`,
   add to `package.json` test chain.
4. Harness markers already emitted: `BROWSER tabs/private/open/
activate/reader/pwa-install/engine`.

## Honest limits

- Mock surface proves shell flows + contract shape only. Rendering,
  input latency, real-site compat = Phase-0 spike gate on the GF65.
- No Widevine: Netflix-class DRM won't play (stated in UI + contract).
- Privacy numbers in mock mode are fixture-seeded; with the daemon
  they are daemon-counted (shell never invents them).
