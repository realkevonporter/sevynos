# Messages on Fabric

1.3.1 (build8, 2026-12-22): pin-to-newest like Tokrah chat —
the thread list is LegendList declaring
`maintainVisibleContentPosition` + `alignItemsAtEnd`
(list-scroll initial pin + content-size follow + host MVCP
near-bottom anchoring), explicit `scrollToEnd` stays, and only
a real scroll-up (offset moving up) unpins. The 1.3.0
explicit-only pin landed short while cells measured, its
onScroll unpinned, and follow never fired again.

1.3.0 (build7, 2026-12-22): attachments, voice notes, emoji
picker, explicit pin-to-newest. Attach opens a file-browser
sheet (`sevyn files list`, quick places under /data) and sends
via `sevyn comms send-file`; media bubbles download via
`sevyn comms download` — image preview (`file://` URI), audio /
voice playback via `sevyn music play/stop`, video/file taps
report the saved path (no in-thread player verb exists). The
mic records via `sevyn music record` to
`/data/Messages/voice-<epoch>.wav` (5:00 cap, preview before
send, Cancel/Delete trashes the recording). The emoji panel
(~130 emoji, `EMOJI_CATEGORIES` in messages-lib) appends to the
draft. Pin-to-newest was explicit `scrollToEnd` only (open /
growth / content-size / layout while pinned) — superseded by
1.3.1 above.

1.2.0 (build6, 2026-12-22): modernized with real RN modules only
— virtualized FlatList conversation/thread lists pinned to
newest, memoized rows/bubbles, @expo/vector-icons controls with
pressed states, grouped bubbles + date separators, multiline
composer, new-message overlay sheet (isolated entrance clock),
narrow list→thread navigation with back, scroll-to-bottom pill.
Pure logic in `messages-lib.ts`, unit-tested by
`v2/apps/test/messages-lib-test.mjs`. No shim imports
(reanimated/gesture-handler/bottom-sheet/safe-area/screens/svg/
skia/expo-blur) and no core Animated.

The Messages app, ported from `../Comms.tsx` to the real React
Native runtime under Fabric (Phase 1 of the Messages rebuild —
see `~/workspace/sevynos-messages-rebuild/SCOPE.md` §3/D3).

## Why this dir is self-contained

Metro's `watchFolders` are `[SRC_DIR, TOOLCHAIN, VENDOR]`
(`v2/app-build/metro.config.js`): a Fabric app source dir cannot
import shared modules from elsewhere in the repo tree (a relative
import out of the src dir fails to resolve — proven by Probe E1,
see `~/workspace/sevynos-messages-rebuild/phase1-fabric-port/VERIFICATION.md`).
So this dir carries the small shared modules it needs as local
files:

| file                        | canonical source                | sync                                                                                                                         |
| --------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `cli.ts`                    | `v2/apps/src/cli.ts`            | byte-identical                                                                                                               |
| `icons.ts`                  | `v2/apps/src/icons.ts`          | byte-identical                                                                                                               |
| `tokens.js` / `tokens.d.ts` | `v2/rn/renderer/tokens.*`       | byte-identical                                                                                                               |
| `sevyn-id-flow.ts`          | `v2/shell/src/sevyn-id-flow.ts` | byte-identical                                                                                                               |
| `theme.ts`                  | `v2/apps/src/theme.ts`          | identical except the two tokens import lines (`./tokens` instead of `../../rn/renderer/tokens`) + the copy notice at the top |

`v2/apps/test/messages-fabric-sync-test.js` pins the copies to
their canonicals and fails loudly on drift. Do NOT edit a copy's
logic here — edit the canonical file and re-sync.

## What is NOT in here

- `WebView`: the Fabric runtime has no WebView component (no
  descriptor in `v2/rn/host/fabric/sevyn-fabric.cc`, no WebView
  export in the vendored react-native 0.88). The Sevyn ID sign-in
  therefore uses the flow's own designed backup: the driver opens
  the authorize URL in the Browser app (`sevyn browser open`) and
  the tabs poll captures the redirect. Same driver, same
  begin/exchange, same PKCE; the app never sees the password.
- Any `sevyn-renderer` import: the reconciler renderer must not
  be bundled into a Fabric app. The notification open-room key is
  read through the host's own status store (`Sevyn.getStatus` +
  `Sevyn.onStatus`) instead of `useSyncExternalStore(subscribeStatus)`.
- `react-native.d.ts` is the ambient declaration for the RN
  surface this app uses (the v2/apps tsconfig has no react-native
  dependency). It declares the USED surface only — if the app
  grows a new RN import, declare it there with the real signature.

## Known gaps (missing assets/backends, not redesign choices)

- Avatar gradients: the host painter has no gradient fill, so the
  port uses each mockup gradient's first stop as a solid fill
  (deterministic per room).
- Video/file bubbles download and report the saved path; there
  is no in-thread video player verb, so none is faked. Voice
  waveform bars are decorative (deterministic per event id) —
  the daemon reports no audio peaks.
- The unread badge renders only when a room carries `unreadCount`;
  commsd does not report one yet.
- No typing indicator, reactions, or read receipts: the backend
  has no verbs for them, so none are fabricated (own messages
  read "Sent").
- There is no staged-text section (D1) and no Matrix branding in
  the signed-in surface.

## Build

From the repo root (see `v2/rn/host/test-fabric-hello.sh` for the
toolchain staging — the toolchain needs a real `node_modules`
copy, not a symlink):

```
SEVYN_RN_VENDOR=<repo>/v2/rn/vendor/react-native-0.88 \
node <toolchain>/build-user-app.mjs \
  --src v2/apps/src/messages --out messages.sevyn \
  --toolchain <toolchain> --bundler metro --renderer fabric
```

The output manifest carries `"renderer": "fabric"`, which is the
only selector the loader/host read at launch. The image build does
not package this bundle yet (Phase 3); until then Messages in the
image still comes from the reconciler `comms.hbc` via
`make-bundles.py` — and after this phase's `Comms.tsx` trim that
bundle shows only the login page + a "moved to the Store" note
when launched as Messages. Phase 3 (remove Messages from the
image + the `--messages-hbc` standalone block) should merge
before, or together with, this phase's nightly reaching users.
