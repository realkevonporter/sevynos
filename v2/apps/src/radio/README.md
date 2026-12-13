# SevynMusic Radio (Fabric RN app)

Console + player for the hosted SevynMusic Radio backend
(https://music.sevynos.org) — free premium internet radio,
AzuraCast parity-plus direction. Store-distributed (not in the
image), per the all-apps-to-the-Store lock.

Views: Console (now playing, listeners, stats, AutoDJ
schedule/playlists), Library (station tracks + storage, local
/data/Music), Live DJ Mixer (decks + crossfader over local files,
live-key ingest info), Player (any station slug), Domain &
Security (station address, SSL/firewall status, sign out).

API rides `sevyn net fetch` via cli.exec (Store/Maps precedent);
pure logic in `radio-lib.ts`, tested by
`v2/apps/test/radio-lib-test.mjs`. Session persists in
`/data/.radio-state.json`.

Honest limits: track upload is web-console only until a binary
upload path exists (`net fetch --data` is percent-encoded text);
stream playback rides audiod's http(s) MP3 stream support
(PLAY <url>); on an older OS build the app surfaces the daemon's
error and the web player link.

Build: `node v2/app-build/build-user-app.mjs --src v2/apps/src/radio --bundler metro --out radio.sevyn`
