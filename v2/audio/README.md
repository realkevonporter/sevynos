# SevynOS native audio — audiod

The real audio service. A C daemon (`audiod.c`) that decodes local
audio files in-process and plays PCM straight to the HDA device
through ALSA. No sound server, no Chromium, no media-player
subprocess: the Music app and the host media adapter talk to it over
a Unix socket, and `sevyn music` speaks the same protocol from the
Terminal.

## Why this stack

| Decision        | Choice                                           | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Output          | ALSA-direct (`libasound`)                        | The image stages the HDA kernel modules but **no audio userspace** — no PipeWire, no PulseAudio. A sound server would be a whole new subsystem (daemon + config + policy) for a single-user OS whose only writer is audiod. ALSA-direct owns the device exclusively, is the leanest path to sound, and the volume surface is in-process PCM scaling plus the hardware Master via the same libasound handle (no `amixer` dependency, no process restart on volume change). |
| Daemon language | C                                                | It owns a real-time-ish write loop, ALSA hw params, and decoder state. A Node daemon would still need a native helper for ALSA (Hermes/Node have no ALSA binding) and would add a ~30 MB runtime to a 236 KB job. C also matches the other system daemons (`statusd`, `appd`, `sevyn-aid` are all C; only `commsd` is Node, because the Matrix SDK needs it).                                                                                                             |
| Decode          | Vendored single-header decoders + WAV + AAC (M4) | The runner has **no `-dev` headers** for mpg123/FLAC/Vorbis/Opus, and staging their runtime closures would couple the image to whatever the sysroot happens to ship. Vendored decoders are deterministic, ~100 KB total, and need nothing from the sysroot beyond `libasound.so.2`. See `third_party/README.md` for provenance. AAC is the exception (M4): libavcodec from the image's ffmpeg prefix (videod's, staged) — no new sysroot dependency, no new library.      |
| Position        | Frames written − `snd_pcm_delay()`               | Real, not wall-clock. Pause freezes it, seek moves it, end-of-track reports `playing:false` at exactly `duration`. The old Music rebuild faked position from a clock; that failure mode is gone by construction.                                                                                                                                                                                                                                                          |
| Pacing          | Real-time wait per chunk                         | The ALSA null device (CI) accepts writes instantly, so without pacing a track would "play" in milliseconds. The playback thread waits until the written frames' play time has elapsed; on real hardware the ALSA write blocks anyway and the wait is ~0.                                                                                                                                                                                                                  |

## Formats

| Format                               | Decoder                            | Duration                                           |
| ------------------------------------ | ---------------------------------- | -------------------------------------------------- |
| WAV (PCM 8/16/24/32-bit, IEEE float) | own RIFF parser (`audio-decode.c`) | exact, from data chunk                             |
| MP3                                  | minimp3 (`minimp3_ex.h`)           | exact when a Xing/LAME header exists, else scanned |
| FLAC                                 | dr_flac                            | exact, from STREAMINFO                             |
| Ogg Vorbis                           | stb_vorbis                         | exact, from stream length                          |
| M4A (AAC in MP4)                     | libavcodec (ffmpeg 8.1.2, M4)      | exact, from stream duration                        |
| AAC (raw ADTS)                       | libavcodec (ffmpeg 8.1.2, M4)      | estimated from bitrate (ADTS carries no duration)  |

Anything else — Opus, WMA — is refused with a clean
`unsupported-format`. That is deliberate, not a TODO left vague:
Opus needs libopusfile headers the runner lacks. AAC used to be
on that list too; M4 took it off it — the ffmpeg 8.1.2 libs
(libavformat/libavcodec/libswresample/libavutil) already ship in
the image for videod, so AAC adds no new staged library (see the
image build's ffmpeg block; the audiod build links the same
private prefix). Builds without ffmpeg (the M9 image) compile
the AAC branch out via `SEVYN_HAVE_FFMPEG` and keep refusing
.m4a/.aac exactly as before.

## Streams (internet radio)

`PLAY https://music.sevynos.org/stream/<slug>` plays a live MP3
stream: audiod's own HTTP/1.1 client (no libcurl in the image) over
a socket, TLS via OpenSSL with peer + hostname verification against
`/etc/ssl/certs/ca-certificates.crt` (libssl already ships for
`sevyn`/muse-ai; audiod links it too — `SEVYN_AUDIO_CA_BUNDLE`
overrides the bundle for tests). Chunked, Content-Length (finite:
clean EOF, never reconnects) and identity bodies, ICY metadata
stripping, up to 5 redirects, minimp3 decoding as bytes arrive.
Live semantics: `durationSec` 0, SEEK is `out-of-range`, PAUSE
drains-and-discards so RESUME lands on the live edge, a dropped
connection reconnects with backoff (1s/2s/4s, 3 consecutive
failures) before playback ends with `stream-error` and the reason
in `error`. Only MP3 streams play; anything else is refused at
PLAY, never half-played.

A truncated file is refused, not half-played: the WAV parser
rejects a data chunk that promises more bytes than are on disk
(the 100-byte head of a 4 MB WAV fails the probe), and every
decoder failure is a clean error, never a crash.

## Protocol

Aid-style line protocol, mirroring `commsd`: one line in, one bare
JSON line out, `{ok:true, ...}` or `{ok:false, error, code}`.
Socket: `/run/sevyn-audio.sock` (override with `--socket`).
Device: ALSA device, default `default` (`--device null` is the null
PCM — no hardware, what CI proves against).

```
STATUS            -> {ok, available, playing, paused, positionSec,
                      durationSec, volume, mixerVolume, track|null, error}
PLAY <abs path>   -> status (stops whatever is playing first)
PLAY <http(s)://…> -> status (live MP3 stream, see below)
PAUSE | RESUME    -> status (idle when nothing is playing)
STOP              -> status (always ok, even when idle)
SEEK <seconds>    -> status (out-of-range past the end / below 0)
VOLUME <0..100>   -> status (clamped, amixer-style; NaN rejected)
MIXERVOLUME <0..100>
                  -> status (the hardware Master level — the one
                     system volume, Music + Chromium; clamped,
                     amixer-style; no-audio-device with no hardware)
MICSTART          -> {ok, streaming, sampleRate, channels, shm}
                     (mic capture into the /sevyn-mic-audio SHM
                     ring for commsd; idempotent; busy while
                     recording)
MICSTOP           -> {ok, streaming:false, recording} (idempotent;
                     never stops a recording)
RECORD <abs .wav> -> {ok, recording:true, path, sampleRate,
                     channels:1, frames:0} — record the mic to a
                     mono s16le WAV at the negotiated capture rate
                     (48 kHz normally). Placeholder header up
                     front, finalized on RECORDSTOP; the file must
                     not exist (already-exists — never overwrites);
                     busy while a call holds the mic or another
                     take is running. Record-only audio is NOT
                     published to the mic SHM ring. STATUS carries
                     recording / recordPath / recordFrames (sample
                     frames) / recordSampleRate / recordError;
                     recordPath+recordFrames keep the last take.
                     Terminal: `sevyn music record <path>`.
RECORDSTOP        -> {ok, recording:false, path, frames,
                     durationSec, sampleRate, channels, error}
                     (error "" on a clean take; a mid-take write
                     failure keeps the partial WAV and names it).
                     Not recording: idle. SHUTDOWN finalizes too.
                     Terminal: `sevyn music record-stop`.
SCAN [dir]        -> {ok, tracks:[{id, title, artist, album,
                      durationSec, path, format}]} (default /data;
                      undecodable files skipped, never fail the scan)
OUTPUT LOCAL|CAST|BOTH
                  -> status (where decoded PCM goes; CAST = cast
                     tap only, works with no audio device)
TAP               -> {ok,tap:true}, then framed binary PCM chunks
                     [u32le len][u32le type][u64le pos][payload]
                     (0 PCM s16le pre-volume, 1 format, 2 flush,
                     3 EOF, 4 paused, 5 resumed) — castd's feed
                     for AirPlay; one subscriber, dropped if it
                     stops reading
SHUTDOWN          -> {ok}, then a clean exit (tests)
```

Stable error codes: `idle | not-found | unsupported-format |
decode-error | out-of-range | bad-argument | no-audio-device |
unsupported-sample-format | stream-error | busy` (capture owned by
a call or a recording) `| already-exists` (RECORD refuses to
overwrite) `| io-error` (RECORD create/write/finalize failure). A bad call is always a clean
`{ok:false}` reply — the daemon never drops a connection and never
dies on input. That is the guard the old volume-up bug needed: the
host only ever sees JSON.

## Files

- `audiod.c` — daemon: socket server, playback thread, ALSA, volume
  scaling, real-time pacing, SCAN.
- `audio-decode.{h,c}` — one decoder interface over WAV/MP3/FLAC/OGG.
- `third_party/` — vendored decoders (see its README for sources +
  hashes). `stb_vorbis.c` compiles as its own translation unit: its
  static `get_bits` collides with minimp3's in one file.
- `test-audiod.mjs` — host harness (see below).
- `test/fixtures/` — 2 s mp3/flac/ogg/wav clips (generated from the
  01 test WAV with ffmpeg) + `not-audio.*` / `truncated.wav` negatives.

## Build + stage

Image build (`v2/image/build-m13-image.sh`, audiod section):

```
gcc -O2 -Wall -Wextra -o "$BUILD_TMP/sevyn-audiod" \
  "$ROOT/audio/audiod.c" "$ROOT/audio/audio-decode.c" \
  "$ROOT/audio/third_party/stb_vorbis.c" -lasound -lssl -lcrypto -lm -lpthread
python3 copy-closure.py "$SYSROOT" "$STAGE" \
  "$BUILD_TMP/sevyn-audiod:/usr/local/bin/sevyn-audiod"
```

Needs `libasound2-dev` on the build host (added to the
`v2-m13.yml` / `public-build.yml` apt lists; the build fails loudly
— a gcc error — if the header is missing). Image cost: the 236 KB
binary + the `libasound.so.2` closure (~1 MB). No ffmpeg, no
decoder libraries, no sound server.

`init` starts it after commsd, logging to `/data/logs/audiod.log`:

```
/usr/local/bin/sevyn-audiod >/data/logs/audiod.log 2>&1 &
```

## DJ engine (Sevyn Radio decks)

Two decks decoded to RAM at 48 kHz stereo (15-minute cap), mixed in
the render path: `DJLOAD/DJPLAY/DJPAUSE/DJCUE/DJCUEPLAY/DJSEEK/
DJPITCH` (varispeed ±50%), `DJCHANNEL/DJEQ` (3-band, kill at
−24 dB)`/DJFILTER/DJXFADER` (smooth equal-power or sharp cut)`/
DJFX` (echo/reverb/flanger + parameter)`/DJPAD/DJMASTER/
DJBROADCAST` (250 ms s16le PCM chunk POSTs)`/DJSTOP/DJUNLOAD`.
`DJLOAD` also analyses the decoded PCM: 240 waveform peaks
(`DJWAVE`) and a BPM/beat-grid estimate (onset-envelope
autocorrelation, 60–180 BPM, confidence reported in `DJSTATUS`;
0 = no confident grid). On that grid: `DJLOOP` (½–16 beats,
grid-quantized, wraps preserving overshoot; seek/cue/hot-cue jumps
outside exit the loop), `DJHOTCUE` (8 pads/deck, set/jump/clear),
`DJSYNC` (tempo-match to the other deck, beat-phase align when both
play; refuses without BPM on either deck or beyond ±50% pitch).
Honest limits: the BPM estimate can land half/double-time on
rubato/ambient material; tempo is varispeed — no key-lock/
time-stretch. The `sevyn music dj …` CLI is the app-facing
translator (`v2/update/sevyn.c`, pinned by
`v2/update/test-music-dj.py`).

## Tests

`node test-audiod.mjs` — exit 0 on pass. Spawns
audiod with `--device null` and drives the socket: idle-state guards,
bad calls (missing file, non-audio file, garbage/NaN seek + volume,
idle pause/resume/seek), all 7 test WAVs (real durations + real-time
position advance), pause-freeze / resume / seek / volume edges,
track switching, mp3/flac/ogg clips to clean end-of-track, SCAN
(real durations, bad files skipped), mic ring + RECORD to a WAV
file on the null capture device (silent samples, real frame flow:
busy/already-exists/bad-path guards, finalized header checked
byte-for-byte against the reported frame count), clean SHUTDOWN +
exit 0.
Runs in CI as the `audiod` job in `.github/workflows/quality.yml`.

What the harness **cannot** prove: audible output on real hardware
— only the GF65 (device `default`) proves sound comes out. It also
cannot prove the HDA device accepts 44.1 kHz on the GF65's codec;
the daemon reports that as `unsupported-sample-format` if it ever
happens.

## GF65 test

1. Boot the nightly, Terminal: `sevyn music status` →
   `available:true`.
2. Copy the 7 test WAVs to `/data` (USB or `sevyn files`).
3. `sevyn music scan /data` → 7 tracks with the real durations
   (21.5 / 25.5 / 24.8 / 27.75 / 22.8 / 22.9 / 29.5 s).
4. `sevyn music play /data/01-sunrise-acoustic.wav` → sound from the
   speakers/headphones; `status` twice, 2 s apart → position
   advances ~2 s.
5. `sevyn music pause` → sound stops, position frozen;
   `resume` → sound + position resume; `seek 10` → position 10;
   `volume 50` → quieter; `volume 150` → still 100, no crash;
   `stop` → silence.
6. `sevyn music play /data/not-audio.wav` → clean
   `{ok:false}` + exit 1, daemon still answers `status`.
7. Check `/data/logs/audiod.log` for `play …` / `ended …` lines.

## Deliberately left out (follow-ups)

- Opus decode (needs libopusfile + a size justification against
  the 2 GiB cap).
- Metadata tags (ID3/Vorbis comments) — titles come from file
  names today (`Artist - Title` split); real tags need a tag
  reader in the decode layer.
- Resampling — a file whose rate the hardware rejects fails with
  `unsupported-sample-format`; HDA accepts 8–192 kHz so this should
  not trigger on real files, but a resampler is the fix if it does.
- Playlists, shuffle, repeat, artwork, search — Music-app work
  (PR 3 follow-ups), not daemon work.
- Multi-client arbitration (two apps playing at once) — last PLAY
  wins today; a focus policy is follow-up work.
