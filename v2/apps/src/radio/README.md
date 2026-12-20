# Sevyn Radio (Fabric RN app)

Console + player for the hosted Sevyn Radio backend
(https://music.sevynos.org) — free premium internet radio,
AzuraCast parity-plus direction. Store-distributed (not in the
image), per the all-apps-to-the-Store lock.

Views: Console (now playing, listeners, stats, AutoDJ
schedule/playlists), Library (station tracks + storage, local
/data/Music), Live DJ Mixer (twin decks over station tracks +
local files, ON AIR broadcast), Player (any station slug), Domain &
Security (station address, SSL/firewall status, sign out).

API rides `sevyn net fetch` via cli.exec (Store/Maps precedent);
pure logic in `radio-lib.ts`, tested by
`v2/apps/test/radio-lib-test.mjs`. Session persists in
`/data/.radio-state.json`.

Live DJ flow: decks drive audiod via `sevyn music dj …` (the CLI
translates to audiod DJ* verbs; contract in radio-lib.ts). Station
tracks load from the authenticated `/api/tracks/<id>/file` URL with
the login token as a Bearer header in audiod (never in status/logs).
ON AIR opens a PCM live session (`POST /api/live/start`,
pcm_s16le/48000/2) and points audiod's chunk poster at
`/api/live/chunk?session=…`; off air stops the poster and ends the
session, handing back to AutoDJ. SYNC/LOOP (no BPM analysis) and
phaser/gate/crush FX are refused honestly by the CLI.

Honest limits: BPM is a load-time estimate (onset autocorrelation,
60–180 BPM) — it can land half/double-time on rubato/ambient/
broken-beat material, the confidence % shows on each deck, and
loops/SYNC refuse when no confident BPM exists rather than faking a
grid. Tempo is varispeed (pitch moves with tempo, like vinyl) —
there is no key-lock/time-stretch. Track upload is web-console only
until a binary upload path exists (`net fetch --data` is
percent-encoded text); stream playback rides audiod's http(s) MP3
stream support (PLAY <url>); on an older OS build the app surfaces
the daemon's error and the web player link.

Build: `node v2/app-build/build-user-app.mjs --src v2/apps/src/radio --bundler metro --out radio.sevyn`
