# sevyn-webd — Sevyn Browser engine daemon

WPE WebKit 2.54 (WPEPlatform headless API) behind the contract in
`../CONTRACT.md`. Kevon picked "build WPE ourselves" 2026-12-12; the
engine builds on the KVM box with prefix `/usr/share/sevyn/wpe`
(`../wpe-build/configure-wpe.sh`: headless+wayland+drm platforms,
legacy libwpe API **off**). This directory is the daemon; it is not
in the repo tree yet (repo integration needs Kevon's clearance).

## Shape

```
RN shell (app/browser/)          Genesis/host (SevynWebView)
  │ sevyn web <verb> …             │ frame-subscribe + input/resize
  ▼                                ▼        (unix socket, SEQPACKET)
sevyn-web (CLI shim) ──► sevyn-webd supervisor ──► tab process (per tab)
                              │  store, tabs,        WebKitWebView on
                              │  frame forwarding    WPEDisplayHeadless
                              ▼                         │ buffer-rendered
                         state.json                     ▼ DMA-BUF / SHM fds
                                                   SCM_RIGHTS ──► host
```

- **Supervisor** (`src/supervisor.c`) never touches WPE. It owns the
  socket, the persistent store, the tab table and frame forwarding.
- **One process per tab** (contract invariant 2): the supervisor
  fork+execs itself `--tab-process <id>`; fd 3 is the control
  socketpair. A tab crash (including WebKit's own web-process
  termination, which makes the child exit) becomes `TabState.crashed`
  plus a `tab-crashed` host event; `reload` on a crashed tab respawns
  the process at the same URL. The shell and other tabs never die.
- **Control plane**: one JSON object per `SOCK_SEQPACKET` packet,
  `{"verb":"navigate","args":[…]}` →
  `{"code":0,"result":{…}}` / `{"code":1,"error":"…"}`. SEQPACKET is
  deliberate: frame packets carry their DMA-BUF fds in the same
  `sendmsg` as the JSON header, so header and fds cannot separate.
- **CLI shim** (`src/cli.c`, binary `sevyn-web`): prints exactly one
  JSON object, exit `0` ok / `1` daemon error / `2` usage / `3`
  daemon not running (pre-spike images; shell falls back to the mock
  and labels itself "Engine preview").

Socket: `$SEVYN_WEBD_SOCKET`, else `$XDG_RUNTIME_DIR/sevyn-webd.sock`.
State: `$SEVYN_WEBD_STATE_DIR`, else `~/.local/share/sevyn-webd/`
(`state.json` + WebKit `profile/` + `cache/` + `content-filters/`).

## Verbs

All CONTRACT.md verbs are implemented. Real: `status`, `tabs`,
`open-tab [--private]`, `close-tab`, `activate`, `navigate`,
`back|forward|reload|stop`, `zoom` (clamped 0.5–3 daemon-side),
`find` (WebKitFindController), `history [--limit n]`,
`clear-history`, `bookmarks` / `bookmark add|remove`,
`reading-list` / `reading add|remove`, `reader` (JS extraction),
`privacy-report`, `downloads` / `download cancel|reveal`,
`pwa-manifest` (fetched + normalized in-page), `pwa-install`
(Add to Dock: validates the tab's real manifest — https start_url
inside an https same-origin scope — and packages a real unsigned
`.sevyn` user bundle under `<state>/pwa/`, Browser `app.hbc` +
manifest `pwa` block + downloaded PNG icon when available; reply
`{bundle:{id,name,path,startUrl}}`. The Browser app installs it
through appd (`sevyn app install`), which owns the registry and
EVENT INSTALLED; webd never writes the registry. Private tabs
refuse. Re-adding the same scope replaces the same app id),
`permission`, `share`. Honest stubs, by design:
- `extensions` → `[]`; `extension …` → `no-such-extension`. WPE's
  GLib API has no WebExtensions engine; an empty list is the truth.
- `downloads[].scanned` stays `false` — no scanner hook exists yet,
  and the daemon does not claim a scan it did not run.
- `privacy-report.thirdPartyCookiesBlocked` is `0`: third-party
  cookies are blocked by policy in every tab process, but WebKit
  exposes no blocked-cookie count and the daemon does not invent one.
- `reading` items carry `minutes: 0` (unknown) until Reader
  extraction has run on the page.

Host-only extras (not shell verbs): `resize <id> <w> <h> [scale]`,
`input <id> <event-json>`, and the socket-only `frame-subscribe`.

## Frame path (host integration)

The host (Genesis/Fabric `SevynWebView`) connects to the same unix
socket and sends one packet `{"verb":"frame-subscribe","args":[]}`
(or `["tab-3"]` to filter). It then receives, per tab:

- `{"type":"tab-state","tab":{TabState}}` on every state change
  (derive `onNavigationStateChange`/`onProgress`/`onTitleChange`;
  `trackersBlocked` changes are `onTrackerBlocked`).
- `{"type":"event","event":"permission-request"|"download"|"tab-crashed",…}`
- `{"type":"frame","tabId":…,"seq":n,"kind":"dmabuf","width":w,
"height":h,"scale":s,"fourcc":…,"modifier":"0x…",
"planes":[{"stride":…,"offset":…}]}` **with the plane fds attached
  via SCM_RIGHTS**, or `"kind":"shm"` with one memfd (stride+format
  `argb8888`) when WPE software-renders.

Host obligations:

1. Import the DMA-BUF as an EGLImage on **Genesis's** EGL display
   (`EGL_EXT_image_dma_buf_import` + modifiers; same GPU as WPE —
   set `SEVYN_WEBD_DRM_DEVICE=/dev/dri/renderD128` for the daemon if
   the default pick is wrong). Do not use
   `wpe_buffer_import_to_egl_image` — that creates the image on
   WPE's display, not the host's.
2. **Release every frame**: send `{"type":"release","tabId":…,
"seq":n}` when the texture is no longer sampled (after the draw
   that used it completes; attach a release fence instead if/when
   explicit sync is wired). The tab holds the `WPEBuffer` ref until
   then. Never releasing stalls the tab once WPE's buffer pool
   drains — that backpressure is correct, not a bug. If the host
   disconnects, the supervisor force-releases everything it held.
   If nobody subscribes, frames are released immediately so pages
   keep rendering for CLI-only use.
3. Keep the last frame per tab and composite it in the RN rect;
   static pages render once. On subscribe the supervisor asks tabs
   to repaint (same-size resize nudge).
4. Input back on the same connection:
   `{"type":"input","tabId":…,"event":{"kind":"pointer-down"|"pointer-move"|
"pointer-up"|"scroll"|"key-down"|"key-up"|"touch-down"|…, "x":…,
"y":…,"button":1,"pressCount":1,"deltaX":…,"deltaY":…,"precise":true,
"keycode":<XKB keycode = evdev+8>,"keyval":<keysym>,
"modifiers":["control","shift","alt","meta","caps-lock"],
"sequenceId":n}}`, plus `{"type":"resize","tabId":…,"width":…,
"height":…,"scale":…}` (logical/CSS pixels; buffer comes back at
   logical × scale) and `{"type":"focus","tabId":…,"focused":bool}`.
   `pressCount` must be the real click count on down; the daemon
   forces 0 on up (WPE asserts otherwise and drops the release).


## Gamepads (navigator.getGamepads)

Real, through WebKit's own GamepadProvider — no JS injection, no
faked `getGamepads`, and the tab process never opens
`/dev/input/event*` (the input group inside the browser sandbox
would be a keylogger surface).

- `sevyn-gamepadd` owns evdev and serves standardized pads
  (W3C standard mapping, 17 buttons / 4 axes, deadzoned) on
  `/run/sevyn-gamepad.sock`: newline commands `LIST` /
  `STATE <index>` / `WATCH` / `RUMBLE <index> <strong> <weak> <ms>`,
  newline JSON replies. `WATCH` sends an initial
  `{"ok":true,"type":"watch","pads":[...]}` snapshot, then
  `connected` / `disconnected` / `state` event lines.
  Pad shape and tolerances: `src/gamepad_client.h`.
- `src/gamepad_wpe.c` is a custom `WPEGamepadManager` +
  `WPEGamepad` subclass pair fed by that socket (hotplug,
  button/axis events, held-state replay when a page starts
  monitoring, rumble back to the daemon → `vibrationActuator`).
  A missing/dead daemon means no pads and a 2s reconnect retry,
  never a tab failure; daemon death removes all pads.
- The seam: WebKit asks the `WPEDisplay` for a manager via the
  `WPEDisplayClass.create_gamepad_manager` vfunc. The headless
  display is a final class with no such vfunc, so
  `sevyn_gamepad_install()` (called in the tab process after
  display connect, before WebView creation) installs our factory
  into that one slot. Without it, WebKit falls back to its
  libmanette manager (evdev in-tab) when built with
  `ENABLE_MANETTE`, or gets NULL and pages see no gamepads.
- **WPE artifact requirement (verify before shipping):** the
  artifact must be built with `ENABLE_GAMEPAD=ON` (WPE default)
  or `navigator.getGamepads` does not exist in web content at
  all, however good this code is; `ENABLE_MANETTE` should be
  `OFF` so libmanette/evdev is not linked as the fallback. The
  repo does not record the current artifact's flags
  (`v2/image/wpe-pin.txt` pins 2.54.4; the artifact build script
  is not in the repo), so check the staged prefix:
  `grep -l WPEGamepadManager include/wpe-webkit-2.0/wpe/wpe-platform.h`
  and `nm -D lib/libWPEWebKit-2.0.so | grep wpe_gamepad_manager`,
  and confirm the build flags on the KVM box. If
  `ENABLE_GAMEPAD` was off, rebuild the artifact with it on
  (and `ENABLE_MANETTE=OFF`) and re-pin.
- Limit: WPE 2.54's `button-event` is digital (analog
  button events arrived in 2.56), so analog triggers report
  pressed/released at the daemon threshold, value 0/1 in the
  page. Axes are full analog. `$SEVYN_GAMEPAD_SOCK` overrides
  the socket path (tests).

## Privacy (daemon guarantees, not shell cosmetics)

- Tracker blocking: a WebKit content filter compiled from the seed
  domain list in `src/util.c` before the first navigation (3s
  timeout fallback, logged). Attempted third-party tracker loads are
  counted via `resource-load-started`; per-navigation totals feed
  `TabState.trackersBlocked` and the 7-day Privacy Report. The seed
  list is small and honest — integration should generate it from a
  pinned EasyPrivacy/Disconnect list at image build time.
- Third-party cookies blocked (`WEBKIT_COOKIE_POLICY_ACCEPT_NO_THIRD_PARTY`)
  - ITP enabled, every tab.
- Private tabs: ephemeral network session, per-process tmp filter
  store, and the supervisor refuses history/tracker records for them
  even if a child sent them. Closing the tab kills the process and
  its storage with it.
- Permissions default to **deny**. Unknown per-site asks are held
  and pushed to the host as `permission-request` events; the shell's
  answer (`sevyn web permission <host> <perm> grant|deny`) is
  persisted and pushed to all tabs, resolving the pending request.
- No Widevine: `status` reports `drm:"unavailable"`; Netflix-class
  DRM video will not play. The shell says so in plain words.
- `javascript:` navigations from the CLI are refused; the shell
  sends normalized URLs only. No Sevyn-ID identity headers are sent.

## Build & test

```sh
make test                      # stub-engine daemon + unit/integration tests
make syntax                    # tab_wpe.c vs stub-headers/ (no WPE needed)
make WPE_PREFIX=/usr/share/sevyn/wpe   # real sevyn-webd + sevyn-web
```

`make test` builds `build/sevyn-webd-test` (stub tab engine,
`status` reports `engine:"stub-test"` — never package it as the
daemon), runs unit tests (JSON/util/store/gamepad client), a gamepad
WPE-glue test against fake WPE base types, and an integration suite
driving every verb through the CLI shim, the frame channel
(subscribe → SHM frame + fd → release + input), private-tab history
exclusion, and crash isolation (kill -9 a tab, daemon survives,
reload respawns). ASan/UBSan clean:
`make test CFLAGS="-O1 -g -fsanitize=address,undefined"`.

The real build needs pkg-config modules `wpe-webkit-2.0`,
`wpe-platform-2.0`, `wpe-platform-headless-2.0` under the prefix and
fails with a clear message when they are absent. `stub-headers/`
mirrors the 2.54 API subset used here for local syntax checking
only; installed headers always win — if they disagree, fix the stub.

## Integration steps (repo, needs Kevon's clearance)

1. Image: ship the pinned WPE tarball to `/usr/share/sevyn/wpe`
   (closure-copy like the Chromium snapshot), build `sevyn-webd` +
   `sevyn-web` against it, install to the SevynOS bin path with an
   rpath or loader path to the prefix lib dir. LGPL: dynamic link,
   ship license texts + source offer for the exact WPE build.
2. Service: run `sevyn-webd --foreground` under the session service
   manager (one per user session; socket in `XDG_RUNTIME_DIR`).
   Bubblewrap sandbox stays on in the WPE build; the tab processes
   inherit it — verify WebKit's sandbox helpers resolve inside the
   image (`WEBKIT_EXEC_PATH` / libexec path under the prefix).
3. `sevyn` CLI: add `web` subcommand exec'ing `sevyn-web "$@"`,
   preserving stdout and exit code exactly (the shell's
   `Sevyn.execAsync` wrapper prepends the code line `webd.ts`
   expects). No shell changes beyond the client constructor.
4. Host: `SevynWebView` Fabric component speaking the frame path
   above; markers `BROWSER engine wpe` once `status` exits 0.
5. GF65 proof gate: real page → DMA-BUF → Genesis texture, input +
   resize + scroll at 60fps, mirror/extend unaffected, then Store
   publish ("publish when usable").

## Open questions / GF65 checks

- **Shared profile across tab processes**: each tab process runs its
  own NetworkProcess over the same `profile/` directory. Concurrent
  cookie/cache access may conflict; if it does, options are a
  network broker process or per-tab profiles with cookie sync —
  decide from GF65 behaviour, not theory.
- `buffer-rendered` + `wpe_view_buffer_released` pairing on the
  headless view (release-every-buffer is the documented embedder
  obligation; verify no double-release assert on device).
- Content-filter compile time on GF65 and whether the 3s first-
  navigation gate is felt; filter identifier versioning when the
  tracker list updates.
- Download destination collisions, `decide-policy` for
  navigation-triggered downloads (currently `download-started`
  only), favicon surface event, context menus, script dialogs,
  file chooser, IME/clipboard sync, cursor shape — host surfaces
  WPE does not provide; each needs a shell/host decision.
- Video: GStreamer plugin subset + H.264 codec licensing decision
  (from `../spike/REPORT.md`); DRM stays unavailable regardless.
