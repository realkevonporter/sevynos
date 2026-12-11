# Music on Fabric (React Native)

The Music app rebuilt on the real React Native runtime under Fabric
(Kevon, 2026-12-11: "Rebuild the music app with react native"),
following the Messages Fabric template. The reconciler
`../Music.tsx` + `../music-main.tsx` are gone; the MiniPlayer
(`../MiniPlayer.tsx`) stays on the reconciler this PR — it shares
audiod and the `music.miniplayer` status key with this app, and its
Fabric port is a named follow-up.

## Why this dir is self-contained

Metro's `watchFolders` are `[SRC_DIR, TOOLCHAIN, VENDOR]`
(`v2/app-build/metro.config.js`): a Fabric app source dir cannot
import shared modules from elsewhere in the repo tree. So this dir
carries the small shared modules it needs as local files:

| file                        | canonical source               | sync                                                                                                                         |
| --------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `cli.ts`                    | `v2/apps/src/cli.ts`           | byte-identical                                                                                                               |
| `icons.ts`                  | `v2/apps/src/icons.ts`         | byte-identical                                                                                                               |
| `open-file.ts`              | `v2/apps/src/open-file.ts`     | byte-identical                                                                                                               |
| `sevyn-audio.js` / `.d.ts`  | `v2/rn/renderer/sevyn-audio.*` | byte-identical                                                                                                               |
| `tokens.js` / `tokens.d.ts` | `v2/rn/renderer/tokens.*`      | byte-identical                                                                                                               |
| `theme.ts`                  | `v2/apps/src/theme.ts`         | identical except the two tokens import lines (`./tokens` instead of `../../rn/renderer/tokens`) + the copy notice at the top |

`v2/apps/test/messages-fabric-sync-test.js` pins the copies (both
Fabric apps) to their canonicals and fails loudly on drift. Do NOT
edit a copy's logic here — edit the canonical file and re-sync.

`music-lib.ts` is this app's own pure library (queue order, shuffle
/ repeat, auto-advance decision, grouped search, playlist state) —
unit-tested by `v2/apps/test/music-lib-test.mjs` without a daemon.
`react-native.d.ts` declares the used RN surface for `tsc` (the
v2/apps tsconfig has no react-native dependency).

## Playback + state

- audiod through the `SevynAudio` adapter (`Sevyn.audio*`, ungated);
  `cli.exec` is for the files-list fallback, the mini-player close,
  and the state file; `status.read` lets the `music.miniplayer`
  key arrive (the old manifest lacked it, so the toggle label could
  go stale).
- Favorites, playlists, shuffle, and repeat persist to
  `/data/.music-state.json` via `sevyn files write` (the Video /
  Photos pattern; there is no `Sevyn.fs*`).
- End-of-track is `playing:false` at the duration; the 1 s status
  poll turns that into auto-advance (repeat one replays, repeat
  all wraps, repeat off stops at the queue end).
- The progress bar scrubs by tap segments (24 targets): a Fabric
  Pressable carries no `locationX`, so there is no drag position to
  read. Volume is the same segmented pattern in the expanded view,
  plus the ± buttons in the bar.

## Known gaps (named follow-ups, not silent drops)

- Embedded artwork / metadata tags: the audiod scan carries
  filename title/artist and album "Local Library" only; tiles are
  generated art, deterministic per album. Real art needs scan
  fields in audiod + a JPEG path in the painter.
- MiniPlayer on Fabric (see above).
- Recently Added is reverse scan order — the scan carries no
  added-date to sort by.

## Build

From the repo root (see `v2/rn/host/test-fabric-hello.sh` for the
toolchain staging — the toolchain needs a real `node_modules` copy,
not a symlink):

```
SEVYN_RN_VENDOR=<repo>/v2/rn/vendor/react-native-0.88 \
node <toolchain>/build-user-app.mjs \
  --src v2/apps/src/music --out music.sevyn \
  --toolchain <toolchain> --bundler metro --renderer fabric
```

The image builds (`build-genesis-image.sh`, `build-m13-image.sh`)
run exactly this, extract `app.hbc`, and pass it to
`make-bundles.py --music-hbc`; the music override there carries
`renderer:"fabric"`, version 2.0.0, and the permissions above, so
the pristine `music.sevyn` in the image is this app. Dock,
launcher, and the mp3/wav/flac/ogg/m4a/aac → music associations are
untouched. Headless proof: `v2/rn/host/test-fabric-music.sh`
(quality.yml host-compile) — real audiod on the null device,
fixture tracks, library + now-playing asserted in the ops dump.
