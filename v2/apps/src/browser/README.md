# Sevyn Browser — Fabric RN shell

Safari-like shell for the WPE WebKit engine (`sevyn-webd`), Kevon
approved 2026-12-12. Scope: `../../SCOPE.md` · contract:
`../../CONTRACT.md` · mockup: `sevyn-browser-mockup`.

## What's here

| File                  | Role                                                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.tsx`           | Fabric entry (`AppRegistry`, appId `browser`) + error boundary                                                                                                         |
| `Browser.tsx`         | Shell: sidebar, toolbar-above-tabs, address/search pill, Start Page, Reader, Privacy Report, private tabs, PWA Add to Dock, extensions, downloads, find, zoom, history |
| `browser-lib.ts`      | Pure logic (address-vs-search, tab neighbours, privacy aggregation, zoom/reader scales)                                                                                |
| `webd.ts`             | `WebdClient` interface + CLI transport (`sevyn web …`, JSON; arguments double-quoted — the host bridge strips only double quotes)                                      |
| `mock-webd.ts`        | In-process fallback engine: fixture pages implementing the full contract; shell labels it "Engine preview"                                                             |
| `sevyn-web-view.d.ts` | Ambient decls for the bare module `sevyn-web-view` (wrapper in `v2/rn/renderer/sevyn-web-view.tsx`)                                                                    |
| `theme.ts`            | Light/dark palette pairs, mockup violet glass                                                                                                                          |
| `manifest.json`       | `renderer: "fabric"`, version 2.0.1, `cli.exec` only                                                                                                                   |

Boot behaviour: if `sevyn web status` answers, the shell uses the
daemon and the page surface is the `SevynWebView` native component
(tabId + zoom props; the daemon tab's texture), otherwise the mock
fixture surface. Reader still renders as JS over either engine.
Harness markers: `BROWSER tabs/private/open/activate/reader/
pwa-install/engine`. Transport quoting is unit-tested in
`v2/apps/test/browser-webd-test.mjs`.

## Honest limits

- Mock surface proves shell flows + contract shape only. Rendering,
  input latency, real-site compat are proven on the GF65, not here.
- No Widevine: Netflix-class DRM won't play (stated in UI + contract).
- Privacy numbers in mock mode are fixture-seeded; with the daemon
  they are daemon-counted (shell never invents them).
