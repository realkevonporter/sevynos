# Settings on Fabric (React Native)

The Settings app rebuilt on the real React Native runtime under
Fabric (S1 of the Settings RN rebuild, 2026-12-11; scope in
`~/workspace/sevynos-settings-rn/SCOPE.md`), following the
Messages/Music Fabric template and the approved mockup
(space `sevynos-settings-rn-mockup`).

S1 is a parity port: all 16 panes from the reconciler
`../Settings.tsx` (which stays until S3 proves parity), every CLI
verb unchanged, `settings.section` deep-link + `status.read`
preserved. Settings stays **in-image**, not Store — it is
system-critical (Wi-Fi, passcode, update channel, AI keys) and
must exist on a fresh install with no network. Packaging (the
make-bundles `renderer:"fabric"` override + the image Metro
build) is S3, not this PR.

## Secret fields

Every API-key/password field is `SecretField.tsx`: eye show/hide,
masked by default, per-field state, re-masked on pane switch.
Covers the Wi-Fi password, the relay auth key, the
Muse/ChatGPT/Gemini provider keys, and the passcode
current/new/confirm fields. No secret is rendered plain by
default and none is logged.

## Software Update

The channel pane is the Software Update pane (2026-12-11, update
UI PR2 rebased over the RN rebuild): check / download-and-install
/ cancel / restart-now-or-later over `sevyn update …`, progress
from the daemon status line (1 s poll while in flight, plus the
`update.available` / `update.phase` status keys), channel picker
inside it. Pane id stays `channel` for the deep-link. Logic is
`./update-ui.ts`, a synced copy of `../update-ui.ts`; the tray
notification is the shell overlay's, not this app's.

## Design

Mockup-exact as the Fabric surface allows: 252px glass sidebar
(232px ≤820px, overlay ≤640px), grouped nav with coloured
gradient pane tiles, glass-dark cards (radius 14), violet accent
`#8b5cf6`, Appearance theme cards + accent swatches + wallpaper
thumbnails, status toast pill. Theme/accent repaint this window
instantly; the shell-wide instant apply is S2.

Where the mockup invented controls/data with no backing setting
(dock size, reduce transparency, battery, HDR, fake networks and
keys, Software Update states), the real pane content wins —
parity over mockup fiction. Notifications is a real Focus pane (gap unit 28);
Accessibility is real since 2026-12-12 (six onboarding toggles),
with Language & Region and Keyboard panes, Privacy data toggles,
and battery level in Power — Settings 2.1.0. Window chrome (traffic lights, menu bar,
dock) is the shell's and is not duplicated. The profile row
names the device ("SevynOS / About this device"), not a person:
Settings has no identity read yet, and a hardcoded user would be
wrong on every other device.

Known visual gaps vs the mockup: tile/eye glyphs are drawn with
Views, staged symbol PNGs, or text glyphs (no SVG component and
no eye symbol is staged); the window fill is the mockup's solid
fallback with glass alphas stacked over it (a Fabric surface is
opaque); no hover/transition animation.

## Why this dir is self-contained

Metro's `watchFolders` are `[SRC_DIR, TOOLCHAIN, VENDOR]`
(`v2/app-build/metro.config.js`): a Fabric app source dir cannot
import shared modules from elsewhere in the repo tree. So this
dir carries the small shared modules it needs as local files:

| file                        | canonical source               | sync                                                                                                                         |
| --------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `cli.ts`                    | `v2/apps/src/cli.ts`           | byte-identical                                                                                                               |
| `icons.ts`                  | `v2/apps/src/icons.ts`         | byte-identical                                                                                                               |
| `sevyn-audio.js` / `.d.ts`  | `v2/rn/renderer/sevyn-audio.*` | byte-identical                                                                                                               |
| `tokens.js` / `tokens.d.ts` | `v2/rn/renderer/tokens.*`      | byte-identical                                                                                                               |
| `update-ui.ts`              | `v2/apps/src/update-ui.ts`     | byte-identical                                                                                                               |
| `theme.ts`                  | `v2/apps/src/theme.ts`         | identical except the two tokens import lines (`./tokens` instead of `../../rn/renderer/tokens`) + the copy notice at the top |

`v2/apps/test/messages-fabric-sync-test.js` pins the copies to
their canonicals and fails loudly on drift. Do NOT edit a copy's
logic here — edit the canonical file and re-sync.
`react-native.d.ts` declares the used RN surface for `tsc` (the
v2/apps tsconfig has no react-native dependency).
`v2/apps/test/settings-fabric-test.js` pins the manifest, the
21-pane nav, the deep-link key, and the secret-field coverage.

## Build

From the repo root (see `v2/rn/host/test-fabric-hello.sh` for the
toolchain staging):

```
SEVYN_RN_VENDOR=<repo>/v2/rn/vendor/react-native-0.88 \
node <toolchain>/build-user-app.mjs \
  --src v2/apps/src/settings --out settings.sevyn \
  --toolchain <toolchain> --bundler metro --renderer fabric
```
