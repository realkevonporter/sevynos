# SevynOS casting — AirPlay 2, RAOP, Chromecast, DLNA

Cast Music/Radio to speakers and TVs on the LAN, including
multi-room groups. Ordered by Kevon 2026-12-12 ("Don't do a v1.
Build the whole thing"). This is the whole sender stack, built
clean-room from the published/reverse-engineered protocol
behaviour every open sender implements — no FairPlay code or
keys, no badge claims, no GPL code copied (OwnTone/airplay-cli
were read as behaviour references only; pyatv/pychromecast are
MIT references).

## Shape

```
Music / Radio cast picker ─┐
sevyn cast (CLI) ──────────┴─> castd (/run/sevyn-cast.sock)
                                 ├─ discovery: mDNS + SSDP, registry
                                 ├─ AirPlay 2 sessions (HAP pairing,
                                 │   encrypted RTSP, buffered/realtime
                                 │   ALAC, PTP multi-room anchor)
                                 ├─ RAOP sessions (legacy, et=0/1)
                                 ├─ Chromecast sessions (Cast channel)
                                 ├─ DLNA sessions (SOAP)
                                 ├─ media server (local file -> LAN URL)
                                 └─ PTP engine (grandmaster/follower)
audiod ── TAP (framed PCM) ──────┘  OUTPUT CAST routes decoded PCM
                                    to castd instead of ALSA
```

castd is zero-dependency Node on the comms runtime, staged to
`/usr/share/sevyn/cast/` and started by init after audiod.
AirPlay audio is PCM: audiod decodes (WAV/MP3/FLAC/Ogg/AAC/radio
streams), castd conditions to 44.1 kHz stereo, encodes ALAC
verbatim frames, seals and paces them. Chromecast/DLNA are
URL-flinging: the receiver fetches from castd's media server
(local files) or the radio stream URL directly.

## What is implemented

- **Discovery**: mDNS `_airplay._tcp` / `_raop._tcp` /
  `_googlecast._tcp` wire parsing, SSDP MediaRenderer, registry
  merging a HomePod's AirPlay+RAOP sightings into one target.
- **AirPlay 2 sender** (`airplay2.mjs` + `hap.mjs` + `bplist.mjs`):
  transient pairing (HomePod, fixed PIN, feature bit 48), PIN
  pair-setup M1–M6 with stored Ed25519 credentials
  (`/data/cast-pairings.json`, 0600), pair-verify on reconnect,
  ChaCha20-Poly1305 encrypted RTSP, binary-plist SETUP (session +
  stream), buffered (type 103, TCP) and realtime (type 96,
  UDP+RTP) ALAC, `SETRATEANCHORTIME` anchors, FLUSH/
  FLUSHBUFFERED, `/feedback` keepalive, volume, DMAP metadata,
  artwork, event channel, teardown, reconnect with re-pair +
  re-anchor (3 attempts, then honest error state).
- **Multi-room**: one PLAY with comma-separated target ids =
  one group: shared `groupUUID`, one PTP engine (`ptp.mjs`:
  Announce/Sync/Follow_Up origination, Delay_Req/Resp, BMCA-lite
  election, min-filtered offset estimation for grandmasters that
  never answer Delay_Req — HomePods), one anchor instant for
  every AirPlay 2 session in the group. Per-target volume,
  pause/resume/stop. Partial group failure is reported
  per-target, never hidden.
- **RAOP sender** (`airplay.mjs`): OPTIONS/Apple-Challenge,
  ANNOUNCE ALAC SDP, SETUP, RECORD, RTP audio, sync packets,
  NTP timing exchange (both directions), retransmit answers,
  volume, DMAP metadata, FLUSH, TEARDOWN. Encryption et=0
  (clear) and et=1 (AES-128-CBC, key wrapped with the published
  AirPort Express RSA public key). et=3/5 FairPlay and et=4
  MFi-SAP receivers are refused with `unsupported-encryption`.
- **Chromecast sender** (`chromecast.mjs`): CastMessage protobuf
  from scratch, TLS 8009, CONNECT/LAUNCH/LOAD, heartbeat PING/
  PONG with dead-channel detection, receiver + media status,
  PLAY/PAUSE/SEEK/STOP, volume + mute, queue (queueData,
  QUEUE_INSERT/REMOVE/UPDATE, next/prev), metadata + artwork,
  reconnect with position restore.
- **DLNA sender** (`dlna.mjs`): SSDP, description XML (incl.
  ConnectionManager), AVTransport (SetAVTransportURI + DIDL-Lite
  with artist/album/artwork/duration, Play/Pause/Stop/Seek/
  Next/Previous, SetNextAVTransportURI queue, GetTransportInfo,
  GetPositionInfo), RenderingControl (Get/SetVolume, Get/SetMute),
  GetProtocolInfo format check with honest refusal.
- **audiod cast tap** (`v2/audio/audiod.c`): `OUTPUT
LOCAL|CAST|BOTH` + `TAP` framed PCM subscription (format/
  flush/EOF/pause/resume events). CAST works with no audio
  device; a wedged tap subscriber is dropped, never stalls
  playback; stopping cast restores LOCAL.
- **Picker** (`cast-picker.tsx` + `cast-lib.ts`): group
  multi-select, per-session state/volume/pause/stop, honest
  capability notes, daemon errors verbatim. Same sheet for Music
  (track path) and Radio (stream URL).

## What is proven (sandbox, mocks/loopback)

- `node v2/cast/test-cast.mjs` — 17 tests (discovery, DLNA mock
  renderer, Cast framing/session, RAOP negotiation, SRP math,
  castd over its socket, audiod-current-track).
- `node v2/cast/test-cast-full.mjs` — 12 tests: crypto vectors
  (Ed25519 RFC 8032, X25519 RFC 7748, ChaCha framing tamper),
  bplist round-trip (cross-checked vs Python plistlib in
  development), ALAC verbatim frames (cross-checked bit-exact
  against ffmpeg's ALAC decoder in development), RAOP AES/RSA,
  PTP codec/BMCA/offset/election, **AirPlay 2 transient pairing
  - buffered streaming against a mock HomePod** (independent
    server-side HAP; buffered packets decrypted with the negotiated
    `shk` and verified sample-exact), **PIN pair-setup M1–M6 +
    pair-verify reconnect**, RAOP RTP streaming et=0 and et=1,
    Chromecast seek/queue/mute/status, DLNA seek/position/mute/
    protocol-info, castd multi-target group with partial failure,
    tap parser, pairing store.
- `node v2/apps/test/cast-lib-test.mjs` — 6 tests (picker lib).
- audiod tap proven against the real audiod binary (null ALSA):
  2 s WAV → exactly 352800 PCM bytes + format/flush/pause/resume/
  EOF frames; `OUTPUT CAST` + STOP restores LOCAL.

## What is NOT proven — GF65/HomePod proof owed

Nothing here has touched a real receiver: the sandbox cannot
multicast or reach Kevon's LAN. The mock accessory proves wire
shape and state machines against our reading of the spec; Apple
firmware is the authority. In particular:

| Target              | State                           | Proof owed                                                                                                                                                                              |
| ------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HomePod (AirPlay 2) | Full sender implemented         | Audible playback on Kevon's HomePod from the GF65: transient pairing accepted, buffered audio renders (not silent), volume/pause/seek/track-change, 30-min soak, busy-HomePod behaviour |
| Multi-room          | PTP + shared anchor implemented | Two AirPlay speakers in sync to the ear; PTP privileged ports 319/320 bind on the GF65 image (status reports `ptp.privilegedPorts`; unprivileged fallback is ephemeral + unicast)       |
| RAOP speaker        | Full sender implemented         | Real legacy receiver (et=0 and et=1) audible + sync                                                                                                                                     |
| Chromecast          | Full sender implemented         | Real device LOAD/queue/seek; cert is accepted without Google CA pinning (LAN-only tradeoff, same as open senders)                                                                       |
| DLNA TV/AVR         | Full sender implemented         | Real renderer quirks (metadata strictness, format list) per device                                                                                                                      |
| Apple TV            | AP2 + /play URL paths           | Which path current tvOS accepts for audio                                                                                                                                               |

ALAC is verbatim (uncompressed) frames: legal ALAC, PCM-rate
bandwidth (~1.41 Mbps). A compressing encoder is a possible
follow-up, not a correctness gap.

## Protocol (castd line protocol)

```
LIST                    -> {ok, targets:[...]}
STATUS                  -> {ok, casting, sessions:[{targetId,name,
                              kind,source,state,volume,mode,error}],
                              targetCount, ptp:{...}|null}
PLAY <id[,id...]> [src] -> status   src: http(s) URL, absolute
                              path, or omitted = audiod current
PAUSE [id] | RESUME [id] | STOP [id]
VOLUME <0..100> | VOLUME <id> <0..100>
MUTE [id] on|off
SEEK <seconds>
NEXT | PREV
QUEUE <path|url>
PAIR <id> [pin] | FORGET <id>
REFRESH
SHUTDOWN                -> {ok}, clean exit (tests)
```

Error codes: `not-found | idle | bad-argument | unreachable |
renderer-error | unsupported | unsupported-encryption | pairing |
protocol | timeout | internal`. Receiver refusals carry the
receiver's own text.

## Files

- `cast-targets.mjs` — discovery model + registry.
- `hap.mjs` — TLV8, SRP-6a, pair-setup/verify, HKDF, ChaCha framing.
- `bplist.mjs` — binary plist codec.
- `alac.mjs` — ALAC verbatim, PCM conditioning, RTP, RAOP crypto,
  sync/timing packets.
- `ptp.mjs` — gPTP engine (grandmaster + follower).
- `airplay2.mjs` — AirPlay 2 session.
- `airplay.mjs` — RAOP session + /play URL + capability routing.
- `chromecast.mjs`, `dlna.mjs` — Cast / DLNA senders.
- `castd.mjs` — daemon: sessions, tap fan-out, media server.
- `test-cast.mjs`, `test-cast-full.mjs` — suites (CI `cast` job).

## GF65 proof steps (Kevon)

1. Nightly with this PR merged (after the merge hold lifts) →
   update GF65, same Wi-Fi as the HomePod.
2. Terminal: `sevyn cast list` → HomePod listed once as AirPlay.
3. `sevyn cast play <homepod-id> /data/<song>.mp3` → **audible**
   on the HomePod within ~2 s. Then `sevyn cast volume 30`,
   `pause`, `resume`, `seek 60`, `stop` — each must land.
4. Music app: Cast button → select HomePod (+ a second speaker
   for group sync) → Cast. Now-playing title on the speaker,
   per-speaker volume in the sheet.
5. Radio stream URL as source (picker or CLI) → plays; pause/
   resume returns to the live edge.
6. Chromecast/DLNA device if available: same play/volume/pause/
   seek/stop pass.
7. Anything silent-but-connected: `sevyn cast status` +
   `/data/logs/castd.log` + audiod log — report verbatim; that
   log pair is the debug surface.
