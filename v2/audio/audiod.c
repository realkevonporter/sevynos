/* SevynOS v2 — audiod: the native audio service.
 *
 * A C daemon that decodes local audio files and plays PCM straight
 * to the HDA device through ALSA — no sound server, no Chromium, no
 * media-player subprocess. The host's media adapter (PR 2) and the
 * Music app (PR 3) talk to it over a Unix socket; `sevyn music`
 * (v2/update/sevyn.c) speaks the same protocol from the Terminal.
 *
 * Protocol (aid-style line protocol, mirroring commsd): one line in,
 * one bare JSON line out, `{ok:true, ...}` or `{ok:false, error,
 * code}`. Commands:
 *   STATUS            current state (always answers, even idle)
 *   PLAY <path|url>   decode + play a file, or an http(s):// URL
 *                     (stops whatever is playing). A finite
 *                     Content-Length body is a file over HTTP: it
 *                     downloads to a temp file and plays through
 *                     the file decoders (real duration, seek,
 *                     pause — Tokrah music/voice notes). A live
 *                     (chunked/identity) body is an MP3 stream:
 *                     durationSec 0, cannot seek, and PAUSE
 *                     drains-and-discards so RESUME lands on the
 *                     live edge, not stale buffered audio. PLAY
 *                     re-probes the device when the startup probe
 *                     failed and re-unmutes the hardware playback
 *                     switches, so a transient boot failure or a
 *                     codec that re-muted itself never silences
 *                     the whole session.
 *   PAUSE | RESUME    pause / resume the current track
 *   STOP              stop playback (always ok, even when idle)
 *   SEEK <seconds>    seek inside the current track
 *   VOLUME <0..100>   set playback volume (clamped, amixer-style)
 *   MIXERVOLUME <0..100>
 *                     set the hardware Master level (clamped,
 *                     amixer-style) — the one system volume: it
 *                     scales Music (via audiod) and Chromium (which
 *                     bypasses audiod) alike, because both go
 *                     through the same hardware mixer. Also
 *                     re-unmutes the playback switches, so raising
 *                     the volume can never leave a muted codec
 *                     behind a nonzero slider. STATUS mixerVolume
 *                     is a hardware readback (cached 1 s), with
 *                     mixerMuted reporting the Master switch.
 *   SCAN [dir]        list playable files in dir (default /data)
 *                       with REAL probed durations and artworkPath
 *                       (cached embedded cover, "" when none)
 *   MICSTART          start mic capture into the /sevyn-mic-audio
 *                       SHM ring (48 kHz mono s16, 10 ms chunks;
 *                       see audio-shm.h). The capture thread owns
 *                       the ring; commsd reads it. Idempotent.
 *   MICSTOP           stop mic capture (the ring stays mapped)
 *   RECORD <abs .wav> record mic capture to a WAV file (mono s16le
 *                     at the negotiated capture rate, 48 kHz
 *                     normally; placeholder header written up front,
 *                     finalized on RECORDSTOP). The file must not
 *                     already exist — RECORD never overwrites.
 *                     Capture is single-consumer: RECORD while a
 *                     call holds the mic (MICSTART), MICSTART while
 *                     recording, and RECORD while recording all
 *                     fail cleanly with code "busy" rather than
 *                     sharing the device. A record-only capture
 *                     does NOT publish to the mic SHM ring, so a
 *                     recording never leaks into a call. STATUS
 *                     reports recording/recordPath/recordFrames/
 *                     recordSampleRate/recordError (recordPath and
 *                     recordFrames keep the last take after stop).
 *   RECORDSTOP        stop recording, finalize the WAV header,
 *                     reply {recording:false, path, frames,
 *                     durationSec, sampleRate, error} (error is ""
 *                     on a clean take; a mid-take write failure
 *                     keeps the partial file and names it there).
 *                     Not recording: clean "idle" error. SHUTDOWN
 *                     also finalizes an in-progress take.
 *   LIVESTART         start live playout from the
 *                       /sevyn-remote-audio SHM ring (commsd writes
 *                       peer PCM into it; audiod plays it through
 *                       the same ALSA device Music uses). Idempotent.
 *   LIVESTOP          stop live playout (the ring stays mapped)
 *   VIDEOSTART        start video playout from the
 *                       /sevyn-video-audio SHM ring (videod writes
 *                       decoded video audio into it; audiod plays
 *                       it through the same ALSA device). Idempotent.
 *                       The ring is videod-owned: audiod opens the
 *                       existing segment, never creates or unlinks it.
 *                       Every VIDEOSTART re-opens the name and
 *                       compares segment identity: after a videod
 *                       crash+respawn the name points at a NEW
 *                       segment, and audiod remaps onto it instead
 *                       of pumping the old unlinked ring forever.
 *   VIDEOSTOP         stop video playout and unmap the ring (the
 *                       next VIDEOSTART maps the current segment)
 *   OUTPUT <LOCAL|CAST|BOTH>
 *                     where decoded PCM goes: ALSA only (default),
 *                     cast tap only (local silent), or both.
 *                     CAST works with no audio device at all.
 *   TAP               subscribe to the cast PCM tap (castd): after
 *                     the JSON reply the connection carries framed
 *                     binary chunks [u32le len][u32le type]
 *                     [u64le positionFrames][payload]: type 0 PCM
 *                     (s16le, track rate/channels, pre-volume),
 *                     1 format (u32le rate, u32le channels, path),
 *                     2 flush (seek/track change), 3 EOF/stop,
 *                     4 paused, 5 resumed. One subscriber; a new
 *                     TAP replaces the old. A subscriber that
 *                     stops reading is dropped, never stalls
 *                     playback.
 *   ROUTE default     output to the built-in device
 *   ROUTE bluetooth <addr>
 *                     output to a paired A2DP sink (the bluealsa
 *                     ALSA device; `sevyn bt connect` drives this
 *                     when an audio sink connects, `sevyn bt
 *                     disconnect` routes back). Applies to the
 *                     next playback/live/video open — a track
 *                     already playing finishes on its device.
 *                     Mic capture always stays on the built-in
 *                     device (HFP headset mic is a follow-up).
 *                     STATUS reports outputRoute/outputDevice.
 *   SHUTDOWN          clean exit (tests)
 *
 * DJ engine (Sevyn Radio): two decks decoded to RAM at 48 kHz
 * stereo (15-minute cap per deck), rendered by a 10 ms mix thread to
 * the ALSA master and/or a broadcast chunk poster. Every DJ verb
 * replies {ok:true, dj:{...full state...}}; STATUS also carries the
 * same object under "dj". A successful DJLOAD stops normal PLAY
 * playback (DJ owns the output); PLAY stops the DJ engine (decks
 * stay loaded). Values clamp amixer-style; bad calls are clean
 * {ok:false, code} and never disturb the other deck.
 *   DJSTATUS          full DJ state
 *   DJLOAD <A|B> <abs path|http(s) URL> [token]
 *                     load a deck (local file, or finite file URL;
 *                     a live stream URL is refused stream-error).
 *                     The optional token (URL loads only) is sent
 *                     as Authorization: Bearer to the URL's host
 *                     only — the Radio station-track load — and is
 *                     never stored, logged, or reported in status
 *                     (the deck path is the bare URL).
 *   DJUNLOAD <A|B>    clear a deck
 *   DJPLAY <A|B>      play (from cue/end restarts at 0)
 *   DJPAUSE <A|B>     pause, position held
 *   DJCUE <A|B> [sec] set cue (default: current position)
 *   DJCUEPLAY <A|B>   jump to cue and play
 *   DJSEEK <A|B> <sec>
 *   DJPITCH <A|B> <-50..50>   tempo/pitch percent (varispeed)
 *   DJHOTCUE <A|B> <1..8> [set|jump|clear]
 *                     hot cues; no action = set when empty, jump
 *                     when set (jump keeps the transport state)
 *   DJLOOP <A|B> <off|0.5|1|2|4|8|16|in|out|reloop|move <beats>>
 *                     beat loop from the beat grid at/before the
 *                     playhead; needs a detected BPM (below).
 *                     in/out = manual loop points, reloop re-engages
 *                     the last loop, move shifts it by N beats.
 *   DJSYNC <A|B>      tempo-sync this deck to the other deck
 *                     (pitch match; phase-aligns when both play)
 *   DJWAVE <A|B>      waveform peaks for the loaded track:
 *                     {ok:true,wave:{deck,durationSec,bpm,peaks}}
 *                     (240 peak values, 0..100; empty deck = idle)
 *                     Load-time analysis (onset-envelope
 *                     autocorrelation, 60..180 BPM) reports bpm,
 *                     bpmConfidence and beatOffsetSec per deck in
 *                     DJSTATUS; bpm 0 = no confident tempo found
 *                     (sync/loop then refuse honestly, never guess).
 *                     Key analysis (chroma + Krumhansl profiles)
 *                     reports key/keyRoot/keyMode/camelot/
 *                     keyConfidence; key "" = no confident key.
 *   DJKEYLOCK <A|B> on|off|toggle
 *                     granular (WSOLA-style) time-stretch: tempo
 *                     changes hold pitch.
 *   DJKEYSHIFT <A|B> <-12..12>|up|down|reset
 *                     pitch-only shift in semitones (persisted).
 *   DJKEY <A|B> <root> <major|minor>   manual key override
 *   DJJOG <A|B> <sec -2..2>   jog throw (playing: rate bend that
 *                     lands ~sec ahead/behind; paused: scrub)
 *   DJNUDGE <A|B> <pct -25..25> [ms]   momentary tempo bend
 *   DJSLIP <A|B> on|off|toggle|return
 *                     slip mode: jumps/loops/reverse/scratch return
 *                     to where playback would have been.
 *   DJREVERSE <A|B> on|off|toggle   play backwards at tempo rate
 *   DJQUANTIZE <A|B> on|off|toggle  cue/hot-cue/loop-in snap to grid
 *   DJBEATJUMP <A|B> <beats>   jump by beats (needs BPM)
 *   DJBEATGRID <A|B> set <bpm> <offsetSec>|shift <sec>|halve|double
 *                     manual beat-grid edit (persisted)
 *   DJTRACK <A|B> save|forget  per-track state persistence control;
 *                     cues/hot cues/loop/grid/key/key-shift restore
 *                     automatically on load (SEVYN_DJ_STATE_DIR,
 *                     default /data/.sevyn/dj-tracks).
 *   DJCHANNEL <A|B> <0..100>  channel volume
 *   DJEQ <A|B> <lowDb> <midDb> <highDb>   each -24..12
 *   DJFILTER <A|B> <-100..100>  <0 lowpass sweep, >0 highpass, 0 off
 *   DJXFADER <-100..100> [smooth|sharp]   -100 = A, 100 = B;
 *                     smooth = equal-power, sharp = cut curve
 *   DJFX|DJFX2 <off|echo|reverb|flanger|phaser|gate|crush>
 *                     [A|B|BOTH] [wet 0..100] [param] [beat <div>]
 *                     Two independent units. Echo/reverb/flanger are
 *                     sends (wet post-crossfader); phaser/gate/crush
 *                     are inserts on the assigned decks. Param: echo
 *                     delay ms, reverb decay, flanger/phaser rate
 *                     Hz, gate chops/sec, crush bits. beat <div>
 *                     (0.125..4, or 1/4 form) locks echo/flanger/
 *                     phaser/gate timing to the assigned deck BPM.
 *   DJPAD <airhorn|siren|rewind|echo-out|scratch|shot> [A|B]
 *                     synth dubplate pads (no samples); rewind and
 *                     scratch act on the deck (default: playing
 *                     deck, else A); echo-out echoes both decks
 *                     while they fade out over 1.5 s and pause.
 *   DJMIC on|off|toggle | level <0..150> | duck <0..100> |
 *         talkover on|off|toggle
 *                     mic talkover channel into master/broadcast/
 *                     record; envelope follower ducks the music bus
 *                     by up to duck%. Shares the one capture device
 *                     with calls/RECORD (busy while either holds it).
 *   DJSAMPLER load <1..8> <path> | play <1..8> | stop <1..8>|all |
 *             clear <1..8> | gain <1..8> <0..150> |
 *             mode <1..8> oneshot|loop
 *                     user-sample cart pads (max 2 min each).
 *   DJAUTOQUEUE add <path|URL [token]>|clear|remove <index>
 *                     (URL token = Bearer auth on preload,
 *                     stored per item, never reported)
 *   DJAUTOMIX on|off|toggle|next | mode crossfade|fade|cut |
 *             crossfade <sec> | fade <sec> | jingle <path>|off |
 *             jingle-every <n>
 *                     automix: preloads the queue head on the idle
 *                     deck, transitions at track end (or next),
 *                     splices the jingle in every N tracks.
 *   DJRECORD <abs .wav>|off   stereo mix-bus WAV (never overwrites)
 *   DJHISTORY [clear] set history (status carries the last 20)
 *   DJLIMITER on|off|toggle [ceilingDb]   master limiter (default
 *                     on, -0.3 dB; off = legacy tanh soft clip)
 *   DJCOMP on|off|toggle [thresholdDb] [ratio]
 *   DJAGC on|off|toggle [targetDb]
 *   DJPFL <A|B|off>   pre-fade listen: monitor (ALSA) solos that
 *                     deck pre-crossfader; broadcast/record keep
 *                     the full mix (one output device, honest state
 *                     in dj.pfl).
 *   DJMASTER <0..100> master volume (ALSA + broadcast)
 *   DJBROADCAST <http(s) URL> <session> <token>
 *                     POST 250 ms s16le 48 kHz stereo PCM chunks to
 *                     the live-session endpoint with headers
 *                     Authorization: Bearer <token>,
 *                     X-Sevyn-Session: <session>, X-Sevyn-Seq: <n>,
 *                     Content-Type: audio/L16; rate=48000;
 *                     channels=2. Persistent connection, reconnect
 *                     with backoff; 3xx/401/403/404 stop broadcast
 *                     with the reason in dj.broadcast.error. The
 *                     token is never logged or reported.
 *   DJBROADCAST OFF   stop broadcasting
 *   DJSTOP            stop decks, pads, sampler, mic, automix and
 *                     broadcast; finalize mix record (decks stay
 *                     loaded)
 *
 * Error codes are stable strings the RN layer switches on:
 *   idle | not-found | unsupported-format | decode-error |
 *   out-of-range | bad-argument | no-audio-device |
 *   unsupported-sample-format | stream-error (stream connect /
 *   TLS / HTTP / stall failures; the message says which) |
 *   busy (capture already owned by a call or a recording) |
 *   already-exists (RECORD refuses to overwrite) | io-error
 *   (RECORD file create/write/finalize failure)
 * A bad call is always a clean {ok:false} reply — never a crash, never
 * a dropped connection. That is the whole point: the old Music rebuild
 * died because a volume-up rejection escaped into Genesis; here the
 * daemon owns every failure mode and the host only ever sees JSON.
 *
 * Position is REAL, not wall-clock: the playback thread counts PCM
 * frames handed to ALSA minus snd_pcm_delay() (frames still in the
 * hardware buffer). Pause freezes it; seek moves it; end-of-track
 * reports playing:false at position == duration.
 *
 * Playback is paced to real time: after each ALSA write the thread
 * waits until the written frames' play time has elapsed, so the null
 * PCM device (CI, no hardware) advances position at 1x instead of
 * racing to EOF. On real hardware the ALSA write blocks anyway and
 * the wait is ~0. Pause/stop/seek wake the wait at once via the
 * state condition variable.
 *
 * Usage: sevyn-audiod [--socket <path>] [--device <alsa device>]
 *   --socket: default /run/sevyn-audio.sock
 *   --device: ALSA device, default "default"; "null" is the null PCM
 *             (no hardware — what CI proves against).
 * Logs go to stderr (init redirects to /data/logs/audiod.log).
 */

#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <alsa/asoundlib.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <poll.h>
#include <netdb.h>
#include <openssl/ssl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#include "audio-decode.h"
#include "audio-shm.h"
#include "../video/video-frame.h"

#define DEFAULT_SOCK "/run/sevyn-audio.sock"
#define DEFAULT_DEVICE "default"
#define DEFAULT_SCAN_DIR "/data"
#define MAX_LINE 8192
#define CHUNK_FRAMES 4096
#define MAX_SCAN_TRACKS 512
/* How deep the scan recurses below the scan root (covers
 * /data/Music/Artist/Album/track.mp3 and deeper, without chasing a
 * pathological tree). */
#define MAX_SCAN_DEPTH 8

static const char *g_sock_path = DEFAULT_SOCK;
static const char *g_device = DEFAULT_DEVICE;
/* Output routing (Bluetooth A2DP): when g_route_bluetooth_addr is
 * non-empty, playback/live/video opens use the bluealsa ALSA device
 * for that sink instead of g_device. Guarded by g_route_mu; opens
 * copy the device string out under the lock. */
static pthread_mutex_t g_route_mu = PTHREAD_MUTEX_INITIALIZER;
static char g_route_bluetooth_addr[18] = "";

static void current_output_device(char *buf, size_t cap) {
  pthread_mutex_lock(&g_route_mu);
  if (g_route_bluetooth_addr[0] != '\0')
    snprintf(buf, cap, "bluealsa:DEV=%s,PROFILE=a2dp",
             g_route_bluetooth_addr);
  else
    snprintf(buf, cap, "%s", g_device);
  pthread_mutex_unlock(&g_route_mu);
}
static int g_card = -1;       /* probed card for g_device (-1: none) */
static volatile sig_atomic_t g_shutting_down = 0;
static int g_listen_fd = -1;

/* ------------------------------------------------------------------ */
/* logging                                                             */
/* ------------------------------------------------------------------ */

static void log_line(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  fprintf(stderr, "AUDIOD ");
  vfprintf(stderr, fmt, ap);
  fprintf(stderr, "\n");
  fflush(stderr);
  va_end(ap);
}

/* ------------------------------------------------------------------ */
/* playback state (guarded by g_mu; g_cond wakes the playback thread)  */
/* ------------------------------------------------------------------ */

typedef struct playback_state {
  pthread_mutex_t mu;
  pthread_cond_t cond;
  /* What is loaded. */
  char *path;                 /* owned, NULL when idle */
  char artwork_path[1024];    /* cached embedded cover, "" when none */
  audio_format_info_t info;   /* valid when path != NULL */
  audio_decoder_t *dec;       /* owned by the playback thread while running */
  snd_pcm_t *pcm;             /* owned by the playback thread while running */
  /* Transport. */
  bool playing;               /* a track is loaded and not finished */
  bool paused;
  bool stop_requested;        /* playback thread should exit */
  bool thread_running;
  pthread_t thread;
  uint64_t generation;        /* bumped on every PLAY/STOP */
  /* Position bookkeeping (frames). */
  uint64_t frames_written;    /* frames handed to ALSA for this track */
  uint64_t frames_played;     /* frames_written - delay, as last computed */
  uint64_t pause_frame;       /* position frozen at pause */
  bool ended;                 /* decoder hit EOF */
  char error[256];            /* last playback error, "" when none */
  int volume;                 /* 0..100, software (per-app) level */
  int mixer_volume;           /* 0..100, hardware Master level */
  bool device_available;      /* startup probe result */
  int output_mode;            /* 0 LOCAL, 1 CAST, 2 BOTH */
} playback_state_t;

static playback_state_t g_st;

/* Cast PCM tap (see TAP in the header). Guarded by g_tap_mu; sends
 * never hold g_st.mu and never block playback for long: a wedged
 * subscriber is dropped (castd sees EOF and reports it). */
static pthread_mutex_t g_tap_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_tap_fd = -1;

#define TAP_PCM 0
#define TAP_FORMAT 1
#define TAP_FLUSH 2
#define TAP_EOF 3
#define TAP_PAUSED 4
#define TAP_RESUMED 5

static void tap_drop_locked(void) {
  if (g_tap_fd >= 0)
    close(g_tap_fd);
  g_tap_fd = -1;
}

static void tap_send(uint32_t type, uint64_t position_frames,
                     const void *payload, uint32_t len) {
  pthread_mutex_lock(&g_tap_mu);
  if (g_tap_fd < 0) {
    pthread_mutex_unlock(&g_tap_mu);
    return;
  }
  uint8_t header[16];
  memcpy(header, &len, 4);
  memcpy(header + 4, &type, 4);
  memcpy(header + 8, &position_frames, 8);
  const uint8_t *parts[2] = {header, (const uint8_t *)payload};
  size_t part_len[2] = {sizeof(header), len};
  for (int part = 0; part < 2; part++) {
    size_t sent = 0;
    while (sent < part_len[part]) {
      struct pollfd pfd = {.fd = g_tap_fd, .events = POLLOUT};
      if (poll(&pfd, 1, 250) <= 0) {
        tap_drop_locked();
        pthread_mutex_unlock(&g_tap_mu);
        log_line("cast tap subscriber dropped (not reading)");
        return;
      }
      ssize_t n = send(g_tap_fd, parts[part] + sent, part_len[part] - sent,
                       MSG_NOSIGNAL);
      if (n <= 0) {
        if (errno == EINTR)
          continue;
        tap_drop_locked();
        pthread_mutex_unlock(&g_tap_mu);
        return;
      }
      sent += (size_t)n;
    }
  }
  pthread_mutex_unlock(&g_tap_mu);
}

static void tap_send_format(const audio_format_info_t *info, const char *path) {
  uint8_t payload[8 + 1024];
  uint32_t rate = info->sample_rate;
  uint32_t channels = info->channels;
  memcpy(payload, &rate, 4);
  memcpy(payload + 4, &channels, 4);
  size_t path_len = path ? strlen(path) : 0;
  if (path_len > 1024)
    path_len = 1024;
  memcpy(payload + 8, path ? path : "", path_len);
  tap_send(TAP_FORMAT, 0, payload, (uint32_t)(8 + path_len));
}

/* ------------------------------------------------------------------ */
/* live audio (calls) — mic capture + remote-audio playout            */
/*                                                                     */
/* Two SHM rings (audio-shm.h) move live PCM between audiod and       */
/* commsd without touching the line protocol: audiod WRITES the mic   */
/* ring (ALSA capture -> ring) and READS the remote ring (ring ->     */
/* ALSA playback); commsd does the opposite. The rings stay mapped   */
/* for the daemon's lifetime once created (camd's rule): a stop only  */
/* stops the pump thread, so a reader's mapping never goes stale.     */
/* Each direction has one pump thread; start/stop are idempotent     */
/* and guarded by g_live.mu. Counters are the STATUS evidence: the    */
/* mic reader (commsd) counts its own gaps; audiod counts what it     */
/* published and what the live thread consumed / underran.            */
/* ------------------------------------------------------------------ */

typedef struct live_state {
  pthread_mutex_t mu;
  /* Mic capture (audiod writes /sevyn-mic-audio). */
  bool mic_running;
  bool mic_thread_running;
  pthread_t mic_thread;
  volatile sig_atomic_t mic_stop;
  snd_pcm_t *mic_pcm;      /* owned by the mic thread while running */
  int mic_rate;            /* negotiated capture rate (48000 normally) */
  uint8_t *mic_shm;        /* mapped segment, NULL until first MICSTART */
  int mic_shm_fd;
  uint64_t mic_frames;     /* chunks published */
  /* Mic recording to file (RECORD). Mutually exclusive with the
   * call consumer above (mic_running): one capture thread, one
   * consumer, the other start verb answers "busy". record_fp is
   * written by the mic thread and finalized by RECORDSTOP, both
   * under mu, so the header rewrite never races a chunk write. */
  bool recording;
  bool dj_mic_running;     /* DJ talkover mic consumer (DJMIC) */
  FILE *record_fp;         /* open WAV, NULL when not recording */
  char record_path[1024];  /* current/last take, "" before the first */
  uint64_t record_frames;  /* sample frames written (not chunks) */
  int record_rate;         /* negotiated capture rate for the take */
  char record_error[256];  /* mid-take write failure, "" when clean */
  /* Remote playout (audiod reads /sevyn-remote-audio). */
  bool live_running;
  bool live_thread_running;
  pthread_t live_thread;
  volatile sig_atomic_t live_stop;
  snd_pcm_t *live_pcm;     /* owned by the live thread while running */
  uint8_t *live_shm;       /* mapped segment, NULL until first LIVESTART */
  int live_shm_fd;
  uint64_t live_frames;    /* chunks consumed */
  uint64_t live_underruns; /* chunks played as silence (ring empty) */
  /* Video playout (audiod reads /sevyn-video-audio). Same shape as
   * the remote consumer — one helper, two threads (see
   * live_playout_thread). videod OWNS the ring: audiod opens the
   * existing segment on VIDEOSTART and never creates, resets or
   * unlinks it (stop only unmaps). Unlike the audiod-owned rings
   * above, this mapping CAN go stale: videod unlinks and recreates
   * the segment on restart, so VIDEOSTART re-opens the name and
   * remaps when the segment identity changed, and VIDEOSTOP
   * unmaps. video_transition (with video_cond) serializes
   * start/stop/remap across client threads: the pump join happens
   * outside mu (the pump takes mu per chunk), and no other video
   * verb may interleave with that window. */
  bool video_transition;
  pthread_cond_t video_cond;
  bool video_running;
  bool video_thread_running;
  pthread_t video_thread;
  volatile sig_atomic_t video_stop;
  snd_pcm_t *video_pcm;    /* owned by the video thread while running */
  uint8_t *video_shm;      /* mapped segment, NULL until first VIDEOSTART */
  int video_shm_fd;
  uint64_t video_frames;    /* chunks consumed */
  uint64_t video_underruns; /* chunks played as silence (ring empty) */
} live_state_t;

static live_state_t g_live;

/* DJ engine (implemented below, after cmd_route). */
static void dj_init(void);
static void dj_stop_all(void);
static void dj_mic_push(const int16_t *mono, int frames, int rate);
static int dj_status_json(char *out, size_t cap);
static void cmd_dj(const char *cmd, const char *arg, char *out, size_t cap);

/* Must hold g_st.mu. */
static double state_position_sec_locked(void) {
  if (g_st.path == NULL || g_st.info.sample_rate == 0)
    return 0.0;
  uint64_t frames;
  if (g_st.paused)
    frames = g_st.pause_frame;
  else if (g_st.ended && g_st.info.total_frames != 0)
    frames = g_st.info.total_frames;
  else
    frames = g_st.frames_played;
  if (frames > g_st.info.total_frames && g_st.info.total_frames != 0)
    frames = g_st.info.total_frames;
  return (double)frames / (double)g_st.info.sample_rate;
}

static double state_duration_sec_locked(void) {
  if (g_st.path == NULL)
    return 0.0;
  return g_st.info.duration_sec;
}

/* ------------------------------------------------------------------ */
/* ALSA                                                                */
/* ------------------------------------------------------------------ */

static int alsa_open(snd_pcm_t **out, const audio_format_info_t *info, char *err,
                     size_t err_cap) {
  snd_pcm_t *pcm = NULL;
  char device[96];
  current_output_device(device, sizeof(device));
  int rc = snd_pcm_open(&pcm, device, SND_PCM_STREAM_PLAYBACK, 0);
  if (rc < 0) {
    snprintf(err, err_cap, "cannot open audio device %s: %s", device,
             snd_strerror(rc));
    return -1;
  }
  snd_pcm_hw_params_t *params = NULL;
  snd_pcm_hw_params_alloca(&params);
  snd_pcm_hw_params_any(pcm, params);
  snd_pcm_hw_params_set_access(pcm, params, SND_PCM_ACCESS_RW_INTERLEAVED);
  snd_pcm_hw_params_set_format(pcm, params, SND_PCM_FORMAT_S16_LE);
  snd_pcm_hw_params_set_channels(pcm, params, info->channels);
  unsigned int rate = info->sample_rate;
  rc = snd_pcm_hw_params_set_rate_near(pcm, params, &rate, 0);
  if (rc < 0 || rate != info->sample_rate) {
    snprintf(err, err_cap, "audio device refuses sample rate %u",
             info->sample_rate);
    snd_pcm_close(pcm);
    return -2; /* unsupported-sample-format */
  }
  rc = snd_pcm_hw_params(pcm, params);
  if (rc < 0) {
    snprintf(err, err_cap, "cannot configure audio device: %s", snd_strerror(rc));
    snd_pcm_close(pcm);
    return -2;
  }
  *out = pcm;
  return 0;
}

/* ------------------------------------------------------------------ */
/* playback thread                                                     */
/* ------------------------------------------------------------------ */

static void apply_volume(int16_t *buf, size_t samples, int volume) {
  if (volume >= 100)
    return;
  if (volume <= 0) {
    memset(buf, 0, samples * sizeof(int16_t));
    return;
  }
  for (size_t i = 0; i < samples; i++) {
    int32_t v = (int32_t)buf[i] * volume / 100;
    buf[i] = (int16_t)v;
  }
}

/* Re-base a pacing origin so that `frames` already played do not
 * count as time still to wait: origin = now - frames/rate. Used at
 * thread start (seek restarts mid-track) and while paused. */
static void rebase_origin(struct timespec *origin, uint64_t frames, uint32_t rate) {
  if (rate == 0 || frames == 0)
    return;
  double offset = (double)frames / (double)rate;
  time_t whole = (time_t)offset;
  long frac_nsec = (long)((offset - (double)whole) * 1e9);
  origin->tv_sec -= whole;
  origin->tv_nsec -= frac_nsec;
  if (origin->tv_nsec < 0) {
    origin->tv_sec -= 1;
    origin->tv_nsec += 1000000000L;
  }
}

/* Real-time pacing: sleep until the frames written so far have had
 * time to play. Returns false when the thread should exit. */
static bool pace_wait_locked(uint64_t frames_written, uint32_t rate,
                             struct timespec *started_at) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  double elapsed =
      (double)(now.tv_sec - started_at->tv_sec) +
      (double)(now.tv_nsec - started_at->tv_nsec) / 1e9;
  double due = rate == 0 ? 0.0 : (double)frames_written / (double)rate;
  double wait_sec = due - elapsed;
  if (wait_sec <= 0.0)
    return true;
  struct timespec until = now;
  until.tv_sec += (time_t)wait_sec;
  until.tv_nsec += (long)((wait_sec - (time_t)wait_sec) * 1e9);
  if (until.tv_nsec >= 1000000000L) {
    until.tv_sec += 1;
    until.tv_nsec -= 1000000000L;
  }
  /* Timed wait so pause/stop/seek wake us immediately. */
  int rc = pthread_cond_timedwait(&g_st.cond, &g_st.mu, &until);
  (void)rc;
  return !g_st.stop_requested;
}

static void *playback_thread(void *arg) {
  (void)arg;
  uint64_t generation;
  audio_decoder_t *dec;
  snd_pcm_t *pcm;
  audio_format_info_t info;
  char path_copy[1024];

  pthread_mutex_lock(&g_st.mu);
  generation = g_st.generation;
  dec = g_st.dec;
  pcm = g_st.pcm;
  info = g_st.info;
  uint64_t frames_at_start = g_st.frames_written;
  snprintf(path_copy, sizeof(path_copy), "%s", g_st.path ? g_st.path : "");
  pthread_mutex_unlock(&g_st.mu);

  int16_t *buf = malloc(CHUNK_FRAMES * info.channels * sizeof(int16_t));
  if (buf == NULL) {
    pthread_mutex_lock(&g_st.mu);
    snprintf(g_st.error, sizeof(g_st.error), "out of memory");
    g_st.playing = false;
    g_st.thread_running = false;
    pthread_mutex_unlock(&g_st.mu);
    return NULL;
  }

  struct timespec started_at;
  clock_gettime(CLOCK_MONOTONIC, &started_at);
  /* The track may already be part-played (seek restart, or resume):
   * the origin must account for frames already written, or pacing
   * would sleep for the whole played duration before the next chunk. */
  rebase_origin(&started_at, frames_at_start, info.sample_rate);

  for (;;) {
    pthread_mutex_lock(&g_st.mu);
    if (g_st.stop_requested || generation != g_st.generation) {
      pthread_mutex_unlock(&g_st.mu);
      break;
    }
    while (g_st.paused && !g_st.stop_requested && generation == g_st.generation) {
      /* Freeze the position clock while paused: re-base the origin
       * so pacing does not "catch up" on resume. */
      clock_gettime(CLOCK_MONOTONIC, &started_at);
      rebase_origin(&started_at, g_st.frames_written, info.sample_rate);
      if (!audio_decoder_is_stream_url(path_copy) || info.duration_sec > 0) {
        /* A file, or a finite URL body downloaded to a temp file
         * (real duration): pause freezes, resume continues where
         * it left off. Only a live stream (duration 0) drains. */
        pthread_cond_wait(&g_st.cond, &g_st.mu);
        continue;
      }
      /* Live stream: keep draining-and-discarding while paused so
       * RESUME lands on the live edge instead of playing minutes of
       * stale buffered radio (and the server never sees a wedged
       * client). Position stays frozen: discarded frames are not
       * counted. STOP aborts the decoder, which wakes the read. */
      pthread_mutex_unlock(&g_st.mu);
      int drained = audio_decoder_read(dec, buf, CHUNK_FRAMES);
      pthread_mutex_lock(&g_st.mu);
      if (drained < 0 && !g_st.stop_requested && generation == g_st.generation) {
        const char *why = audio_decoder_last_error(dec);
        snprintf(g_st.error, sizeof(g_st.error), "%s",
                 why[0] != '\0' ? why : "stream connection lost");
        log_line("stream error while paused: %s", g_st.error);
        g_st.playing = false;
        g_st.paused = false;
        g_st.ended = true;
        g_st.thread_running = false;
        pthread_mutex_unlock(&g_st.mu);
        free(buf);
        return NULL;
      }
      if (drained == 0 && !g_st.stop_requested && generation == g_st.generation) {
        /* Finite stream body ended while paused. */
        g_st.playing = false;
        g_st.paused = false;
        g_st.ended = true;
        g_st.thread_running = false;
        pthread_mutex_unlock(&g_st.mu);
        free(buf);
        return NULL;
      }
    }
    if (g_st.stop_requested || generation != g_st.generation) {
      pthread_mutex_unlock(&g_st.mu);
      break;
    }
    int volume = g_st.volume;
    pthread_mutex_unlock(&g_st.mu);

    int got = audio_decoder_read(dec, buf, CHUNK_FRAMES);
    if (got < 0) {
      pthread_mutex_lock(&g_st.mu);
      const char *why = audio_decoder_last_error(dec);
      if (why[0] != '\0')
        snprintf(g_st.error, sizeof(g_st.error), "%s", why);
      else
        snprintf(g_st.error, sizeof(g_st.error), "decode error in %.200s", path_copy);
      log_line("decode error in %s: %s", path_copy, g_st.error);
      g_st.playing = false;
      g_st.ended = true;
      g_st.thread_running = false;
      pthread_mutex_unlock(&g_st.mu);
      break;
    }
    if (got == 0) {
      /* Clean EOF: drain the hardware buffer, then report ended at
       * exactly duration. */
      if (pcm != NULL)
        snd_pcm_drain(pcm);
      tap_send(TAP_EOF, g_st.frames_written, NULL, 0);
      pthread_mutex_lock(&g_st.mu);
      if (info.total_frames != 0)
        g_st.frames_played = info.total_frames;
      else
        g_st.frames_played = g_st.frames_written;
      g_st.ended = true;
      g_st.playing = false;
      g_st.thread_running = false;
      pthread_mutex_unlock(&g_st.mu);
      log_line("ended %s", path_copy);
      break;
    }

    /* Cast tap gets pre-volume PCM (speaker volume is the
     * receiver's own); local volume scaling must not leak into it. */
    {
      pthread_mutex_lock(&g_st.mu);
      uint64_t tap_pos = g_st.frames_written;
      int output_mode = g_st.output_mode;
      pthread_mutex_unlock(&g_st.mu);
      tap_send(TAP_PCM, tap_pos, buf,
               (uint32_t)(got * info.channels * sizeof(int16_t)));
      if (output_mode == 1 || pcm == NULL) {
        /* CAST output: no ALSA write; pacing below still applies,
         * position is frames handed to the tap. */
        pthread_mutex_lock(&g_st.mu);
        g_st.frames_written += (uint64_t)got;
        g_st.frames_played = g_st.frames_written;
        bool stop = g_st.stop_requested || generation != g_st.generation;
        pthread_mutex_unlock(&g_st.mu);
        if (stop)
          break;
        pthread_mutex_lock(&g_st.mu);
        uint64_t written_cast = g_st.frames_written;
        bool keep = pace_wait_locked(written_cast, info.sample_rate, &started_at);
        pthread_mutex_unlock(&g_st.mu);
        if (!keep)
          break;
        continue;
      }
    }
    apply_volume(buf, (size_t)got * info.channels, volume);
    int16_t *p = buf;
    int remaining = got;
    bool write_failed = false;
    while (remaining > 0) {
      snd_pcm_sframes_t w = snd_pcm_writei(pcm, p, (snd_pcm_uframes_t)remaining);
      if (w == -EPIPE) {
        snd_pcm_prepare(pcm);
        continue;
      }
      if (w == -ESTRPIPE) {
        if (snd_pcm_resume(pcm) < 0)
          snd_pcm_prepare(pcm);
        continue;
      }
      if (w < 0) {
        pthread_mutex_lock(&g_st.mu);
        snprintf(g_st.error, sizeof(g_st.error), "audio device write failed: %s",
                 snd_strerror((int)w));
        log_line("ALSA write failed: %s", snd_strerror((int)w));
        g_st.playing = false;
        g_st.ended = true;
        g_st.thread_running = false;
        pthread_mutex_unlock(&g_st.mu);
        write_failed = true;
        break;
      }
      p += w * info.channels;
      remaining -= (int)w;
      pthread_mutex_lock(&g_st.mu);
      g_st.frames_written += (uint64_t)w;
      /* Position = written minus what is still buffered in hardware. */
      snd_pcm_sframes_t delay = 0;
      if (snd_pcm_delay(pcm, &delay) == 0 && delay > 0)
        g_st.frames_played = g_st.frames_written - (uint64_t)delay;
      else
        g_st.frames_played = g_st.frames_written;
      bool stop = g_st.stop_requested || generation != g_st.generation;
      pthread_mutex_unlock(&g_st.mu);
      if (stop)
        break;
    }
    if (write_failed)
      break;

    pthread_mutex_lock(&g_st.mu);
    if (g_st.stop_requested || generation != g_st.generation) {
      pthread_mutex_unlock(&g_st.mu);
      break;
    }
    uint64_t written = g_st.frames_written;
    bool keep_going = pace_wait_locked(written, info.sample_rate, &started_at);
    pthread_mutex_unlock(&g_st.mu);
    if (!keep_going)
      break;
  }

  free(buf);
  pthread_mutex_lock(&g_st.mu);
  /* The thread owns dec/pcm; the command side must not free them
   * while the thread runs — stop_playback_locked() joins first. */
  if (generation == g_st.generation) {
    g_st.thread_running = false;
  }
  pthread_mutex_unlock(&g_st.mu);
  return NULL;
}

/* Must hold g_st.mu. Stops the playback thread (if any), closes the
 * decoder + ALSA handle, and clears the loaded track. */
static void stop_playback_locked(void) {
  if (g_st.thread_running) {
    g_st.stop_requested = true;
    /* Wake a playback thread blocked in a stream network read so
     * the join below never waits on a stalled server (no-op for
     * files). The decoder is closed right after the join. */
    if (g_st.dec != NULL)
      audio_decoder_abort(g_st.dec);
    pthread_cond_broadcast(&g_st.cond);
    pthread_t th = g_st.thread;
    /* Drop the mutex while joining: the thread needs it to exit. */
    pthread_mutex_unlock(&g_st.mu);
    pthread_join(th, NULL);
    pthread_mutex_lock(&g_st.mu);
    g_st.thread_running = false;
    g_st.stop_requested = false;
  }
  if (g_st.pcm != NULL) {
    snd_pcm_drop(g_st.pcm);
    snd_pcm_close(g_st.pcm);
    g_st.pcm = NULL;
  }
  if (g_st.dec != NULL) {
    audio_decoder_close(g_st.dec);
    g_st.dec = NULL;
  }
  free(g_st.path);
  g_st.path = NULL;
  g_st.artwork_path[0] = '\0';
  g_st.playing = false;
  g_st.paused = false;
  g_st.ended = false;
  g_st.frames_written = 0;
  g_st.frames_played = 0;
  g_st.pause_frame = 0;
  g_st.error[0] = '\0';
  g_st.generation++;
}

/* ------------------------------------------------------------------ */
/* live audio (calls) — mic capture ring + remote-audio playout       */
/*                                                                     */
/* Two SHM rings (audio-shm.h). audiod WRITES the mic ring (ALSA     */
/* capture -> ring) and READS the remote ring (ring -> ALSA           */
/* playback); commsd does the opposite. The rings are created on     */
/* first use and kept mapped for the daemon's lifetime (camd's rule)  */
/* — a stop only stops the pump thread. Start/stop are idempotent.    */
/* The pump threads own their ALSA handles as locals; shared state    */
/* transitions happen only in the start/stop handlers (under          */
/* g_live.mu), so a stop racing a start cannot clobber a new          */
/* thread's handle. A stop waits at most one pump period (~10 ms):    */
/* the capture read returns each period and the playout loop sleeps   */
/* at most one chunk — no snd_pcm_drop cross-thread tricks.           */
/* ------------------------------------------------------------------ */

/* Create (or re-open) a SHM ring segment and (re)initialize its
 * header. The writer owns the header; re-init resets the positions
 * (a reader resyncs on the sequence jump, per the reader
 * contract). Returns 0 with the base and fd set, or -1 (logged). */
static int shm_ring_create(const char *name, uint64_t magic,
                           uint8_t **base_out, int *fd_out) {
  int fd = shm_open(name, O_CREAT | O_RDWR, 0600);
  if (fd < 0) {
    log_line("live: cannot create SHM ring %s: %s", name, strerror(errno));
    return -1;
  }
  if (ftruncate(fd, AUD_SHM_SIZE) != 0) {
    log_line("live: cannot size SHM ring %s: %s", name, strerror(errno));
    close(fd);
    return -1;
  }
  uint8_t *base =
      mmap(NULL, AUD_SHM_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (base == MAP_FAILED) {
    log_line("live: cannot map SHM ring %s: %s", name, strerror(errno));
    close(fd);
    return -1;
  }
  struct aud_shm_header *h = (struct aud_shm_header *)base;
  h->magic = magic;
  h->sample_rate = AUD_SHM_SAMPLE_RATE;
  h->channels = AUD_SHM_CHANNELS;
  h->frame_samples = AUD_SHM_FRAME_SAMPLES;
  h->chunk_bytes = AUD_SHM_CHUNK_BYTES;
  h->chunk_count = AUD_SHM_CHUNK_COUNT;
  h->reserved0 = 0;
  memset(h->reserved, 0, sizeof(h->reserved));
  __atomic_store_n(&h->write_pos, 0, __ATOMIC_RELEASE);
  __atomic_store_n(&h->read_pos, 0, __ATOMIC_RELEASE);
  *base_out = base;
  *fd_out = fd;
  return 0;
}

/* Reset a ring for a fresh run: positions back to zero and chunk
 * seqs cleared, so a reader opening after START sees chunk 0 next.
 * Without this, a restart reuses the previous run's tail: the
 * writer starts at chunk 0 while the header still says write_pos
 * N, so a reader opening at N waits until the writer laps N —
 * the mic stays dead for ~the previous call's length on the
 * second call (the §9 proof requires a second call to work
 * without a daemon restart). Called under g_live.mu, before the
 * pump thread starts (the old thread is joined by then, so no
 * writer is active). */
static void shm_ring_reset(uint8_t *base) {
  struct aud_shm_header *h = (struct aud_shm_header *)base;
  __atomic_store_n(&h->write_pos, 0, __ATOMIC_RELEASE);
  __atomic_store_n(&h->read_pos, 0, __ATOMIC_RELEASE);
  memset(base + AUD_SHM_HEADER_SIZE, 0,
         AUD_SHM_SIZE - AUD_SHM_HEADER_SIZE);
}

/* Open the capture device. Tries "default" first, then
 * "hw:<card>,0" (the probed card — "default" has no capture side
 * on some HDA setups). Negotiates S16_LE, mono, 48 kHz (or the
 * nearest rate — recorded in *rate_out; the reader resamples).
 * Returns 0 with *out set, or -1 with err filled. */
static int mic_open_capture(snd_pcm_t **out, int *rate_out, char *err,
                            size_t err_cap) {
  snd_pcm_t *pcm = NULL;
  int rc = snd_pcm_open(&pcm, g_device, SND_PCM_STREAM_CAPTURE, 0);
  if (rc < 0 && g_card >= 0) {
    char hw[32];
    snprintf(hw, sizeof(hw), "hw:%d,0", g_card);
    rc = snd_pcm_open(&pcm, hw, SND_PCM_STREAM_CAPTURE, 0);
  }
  if (rc < 0) {
    snprintf(err, err_cap, "cannot open capture device: %s",
             snd_strerror(rc));
    return -1;
  }
  snd_pcm_hw_params_t *params = NULL;
  snd_pcm_hw_params_alloca(&params);
  snd_pcm_hw_params_any(pcm, params);
  snd_pcm_hw_params_set_access(pcm, params, SND_PCM_ACCESS_RW_INTERLEAVED);
  snd_pcm_hw_params_set_format(pcm, params, SND_PCM_FORMAT_S16_LE);
  snd_pcm_hw_params_set_channels(pcm, params, AUD_SHM_CHANNELS);
  unsigned int rate = AUD_SHM_SAMPLE_RATE;
  rc = snd_pcm_hw_params_set_rate_near(pcm, params, &rate, 0);
  if (rc < 0) {
    snprintf(err, err_cap, "cannot set capture rate: %s", snd_strerror(rc));
    snd_pcm_close(pcm);
    return -1;
  }
  snd_pcm_uframes_t period = AUD_SHM_FRAME_SAMPLES;
  (void)snd_pcm_hw_params_set_period_size_near(pcm, params, &period, 0);
  snd_pcm_uframes_t buffer = AUD_SHM_FRAME_SAMPLES * 4;
  (void)snd_pcm_hw_params_set_buffer_size_near(pcm, params, &buffer);
  rc = snd_pcm_hw_params(pcm, params);
  if (rc < 0) {
    snprintf(err, err_cap, "cannot configure capture device: %s",
             snd_strerror(rc));
    snd_pcm_close(pcm);
    return -1;
  }
  *out = pcm;
  *rate_out = (int)rate;
  return 0;
}

/* Open the live-playback device: S16_LE, mono, exactly 48 kHz
 * (the ring's contract — the writer resamples, never audiod).
 * Returns 0 with *out set, or -1 with err filled. */
static int live_open_playback(snd_pcm_t **out, char *err, size_t err_cap) {
  snd_pcm_t *pcm = NULL;
  char device[96];
  current_output_device(device, sizeof(device));
  int rc = snd_pcm_open(&pcm, device, SND_PCM_STREAM_PLAYBACK, 0);
  if (rc < 0) {
    snprintf(err, err_cap, "cannot open audio device %s: %s", device,
             snd_strerror(rc));
    return -1;
  }
  snd_pcm_hw_params_t *params = NULL;
  snd_pcm_hw_params_alloca(&params);
  snd_pcm_hw_params_any(pcm, params);
  snd_pcm_hw_params_set_access(pcm, params, SND_PCM_ACCESS_RW_INTERLEAVED);
  snd_pcm_hw_params_set_format(pcm, params, SND_PCM_FORMAT_S16_LE);
  snd_pcm_hw_params_set_channels(pcm, params, AUD_SHM_CHANNELS);
  unsigned int rate = AUD_SHM_SAMPLE_RATE;
  rc = snd_pcm_hw_params_set_rate_near(pcm, params, &rate, 0);
  if (rc < 0 || rate != AUD_SHM_SAMPLE_RATE) {
    snprintf(err, err_cap, "audio device refuses sample rate %u",
             AUD_SHM_SAMPLE_RATE);
    snd_pcm_close(pcm);
    return -1;
  }
  rc = snd_pcm_hw_params(pcm, params);
  if (rc < 0) {
    snprintf(err, err_cap, "cannot configure audio device: %s",
             snd_strerror(rc));
    snd_pcm_close(pcm);
    return -1;
  }
  *out = pcm;
  return 0;
}

static void timespec_add_ms(struct timespec *ts, long ms);

static void *mic_thread_fn(void *arg) {
  (void)arg;
  snd_pcm_t *pcm;
  uint8_t *shm;
  pthread_mutex_lock(&g_live.mu);
  pcm = g_live.mic_pcm;
  shm = g_live.mic_shm;
  pthread_mutex_unlock(&g_live.mu);
  int16_t *buf = malloc(AUD_SHM_CHUNK_BYTES);
  if (buf == NULL) {
    log_line("live: mic thread cannot allocate chunk buffer");
    snd_pcm_close(pcm);
    return NULL;
  }
  uint64_t n = 0;
  /* Real-time pacing: a capture device that returns faster than
   * real time (the null PCM returns instantly; some virtual
   * devices do the same) must not let this thread spin and flood
   * the ring. On real hardware the read blocks a full period, so
   * the deadline is already past and the sleep costs nothing. */
  struct timespec deadline;
  clock_gettime(CLOCK_MONOTONIC, &deadline);
  while (!g_live.mic_stop) {
    /* Fill exactly one chunk, tolerating short reads. A partial
     * chunk at stop time is dropped, never published. */
    size_t got = 0;
    while (got < AUD_SHM_FRAME_SAMPLES && !g_live.mic_stop) {
      snd_pcm_sframes_t r = snd_pcm_readi(
          pcm, buf + got, AUD_SHM_FRAME_SAMPLES - got);
      if (r == -EPIPE) {
        snd_pcm_prepare(pcm);
        continue;
      }
      if (r < 0) {
        log_line("live: mic read error: %s", snd_strerror((int)r));
        snd_pcm_prepare(pcm);
        continue;
      }
      got += (size_t)r;
    }
    if (got < AUD_SHM_FRAME_SAMPLES)
      break; /* stopping mid-chunk */
    /* One consumer at a time (RECORD vs MICSTART answer "busy" to
     * each other), decided per chunk under mu: a call publishes to
     * the SHM ring, a recording writes the WAV file, never both —
     * so record-only audio cannot leak into the call ring. The
     * file write rides mu (960 bytes per 10 ms chunk): RECORDSTOP
     * finalizes the header under the same lock after joining this
     * thread, so a chunk write can never race the header rewrite. */
    pthread_mutex_lock(&g_live.mu);
    if (g_live.dj_mic_running) {
      /* DJ talkover consumer: hand the chunk to the DJ mix ring
       * (dj_mic_push takes g_dj.mu briefly; lock order is always
       * g_live.mu -> g_dj.mu, and DJMIC start/stop never holds
       * g_dj.mu while taking g_live.mu). */
      dj_mic_push(buf, AUD_SHM_FRAME_SAMPLES, g_live.mic_rate);
    } else if (g_live.mic_running && shm != NULL) {
      uint8_t *chunk = aud_shm_chunk(shm, n);
      uint32_t seq = aud_shm_chunk_seq(n);
      aud_shm_begin_write(chunk, seq);
      memcpy(chunk + 4, buf, AUD_SHM_CHUNK_BYTES);
      aud_shm_end_write(chunk, seq);
      struct aud_shm_header *h = (struct aud_shm_header *)shm;
      __atomic_store_n(&h->write_pos, n + 1, __ATOMIC_RELEASE);
      g_live.mic_frames++;
      n++;
    } else if (g_live.recording && g_live.record_fp != NULL &&
               g_live.record_error[0] == '\0') {
      /* RIFF sizes are u32: refuse to grow past what the header can
       * describe (~12 h of 48 kHz mono) instead of wrapping them. */
      uint64_t next = g_live.record_frames + AUD_SHM_FRAME_SAMPLES;
      if (next * 2 > 0xfffff000ULL) {
        snprintf(g_live.record_error, sizeof(g_live.record_error),
                 "recording reached the WAV size limit; take truncated");
        log_line("record: %s", g_live.record_error);
      } else if (fwrite(buf, 2, AUD_SHM_FRAME_SAMPLES,
                        g_live.record_fp) != AUD_SHM_FRAME_SAMPLES ||
                 fflush(g_live.record_fp) != 0) {
        snprintf(g_live.record_error, sizeof(g_live.record_error),
                 "cannot write recording file: %s", strerror(errno));
        log_line("record: %s", g_live.record_error);
      } else {
        g_live.record_frames = next;
      }
    }
    pthread_mutex_unlock(&g_live.mu);
    timespec_add_ms(&deadline, 10);
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    if (deadline.tv_sec < now.tv_sec ||
        (deadline.tv_sec == now.tv_sec && deadline.tv_nsec <= now.tv_nsec)) {
      deadline = now; /* behind schedule: reset, never catch up */
    } else {
      (void)clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &deadline, NULL);
    }
  }
  free(buf);
  snd_pcm_close(pcm);
  return NULL;
}

/* Add `ms` milliseconds to a monotonic timespec. */
static void timespec_add_ms(struct timespec *ts, long ms) {
  ts->tv_sec += ms / 1000;
  ts->tv_nsec += (ms % 1000) * 1000000L;
  if (ts->tv_nsec >= 1000000000L) {
    ts->tv_sec += 1;
    ts->tv_nsec -= 1000000000L;
  }
}

/* --- generic live playout (ONE helper, two consumers) ---------------- */
/* The remote-audio (calls) and video-audio consumers are the same
 * loop: read 10 ms chunks from an aud_shm ring and write them to
 * ALSA, paced to real time, silence on underrun, jump on overrun.
 * The only differences are which ring, which counters, and where
 * the reader starts: the remote ring is audiod-owned and reset on
 * LIVESTART, so the reader starts at chunk 0; the video ring is
 * videod-owned and already flowing when VIDEOSTART lands, so the
 * reader starts at the header's write_pos (from_write_pos) instead
 * of waiting for chunk 0 to lap around. The consumer struct is
 * heap-owned by the thread (freed on exit); the stop flag and
 * counters point into g_live (stable for the daemon's lifetime)
 * and the ALSA handle is set before the thread starts and cleared
 * only after the join, so the thread never races a stop. */

typedef struct live_consumer {
  volatile sig_atomic_t *stop; /* g_live.*_stop */
  snd_pcm_t *pcm;              /* owned by the thread while running */
  uint8_t *shm;                /* mapped ring */
  uint64_t *frames;            /* chunks consumed (g_live counter) */
  uint64_t *underruns;         /* chunks played as silence */
  pthread_mutex_t *mu;         /* g_live.mu */
  bool from_write_pos;         /* start at the ring's write_pos */
  const char *label;           /* "live" | "video", for logs */
} live_consumer_t;

static void *live_playout_thread(void *arg) {
  live_consumer_t *c = arg;
  snd_pcm_t *pcm = c->pcm;
  uint8_t *shm = c->shm;
  static const int16_t silence[AUD_SHM_FRAME_SAMPLES] = {0};
  int16_t *buf = malloc(AUD_SHM_CHUNK_BYTES);
  if (buf == NULL) {
    log_line("%s: playout thread cannot allocate chunk buffer", c->label);
    snd_pcm_close(pcm);
    free(c);
    return NULL;
  }
  /* Real-time pacing: one chunk per 10 ms from a monotonic
   * origin. A write that runs long (hardware buffer full) resets
   * the origin instead of trying to catch up — the source stream
   * is live, and late audio is worse than a gap. */
  struct timespec deadline;
  clock_gettime(CLOCK_MONOTONIC, &deadline);
  uint64_t n = 0;
  if (c->from_write_pos) {
    struct aud_shm_header *h0 = (struct aud_shm_header *)shm;
    n = __atomic_load_n(&h0->write_pos, __ATOMIC_ACQUIRE);
  }
  while (!*c->stop) {
    struct aud_shm_header *h = (struct aud_shm_header *)shm;
    uint8_t *chunk = aud_shm_chunk(shm, n);
    uint32_t seq = aud_shm_read_seq(chunk);
    uint32_t want = aud_shm_chunk_seq(n);
    const int16_t *samples = silence;
    if (seq == want) {
      memcpy(buf, chunk + 4, AUD_SHM_CHUNK_BYTES);
      samples = buf;
      n++;
      pthread_mutex_lock(c->mu);
      (*c->frames)++;
      pthread_mutex_unlock(c->mu);
    } else if ((seq & ~1u) > want) {
      /* Overrun: the writer lapped us by more than the ring
       * (the slot holds a later chunk — complete, or mid-write
       * with an even part ahead of ours). Jump to the freshest
       * chunk and wait for it; the gap is logged once per jump
       * (the counter in STATUS is the record). An odd seq whose
       * even part IS ours means the writer is mid-chunk on our
       * chunk — that waits below, it is not an overrun. */
      uint64_t wpos =
          __atomic_load_n(&h->write_pos, __ATOMIC_ACQUIRE);
      log_line("%s: playout overrun, jumping to chunk %llu", c->label,
               (unsigned long long)wpos);
      n = wpos;
      pthread_mutex_lock(c->mu);
      (*c->underruns)++;
      pthread_mutex_unlock(c->mu);
    } else {
      /* Ring empty (chunk not yet written, or the writer is
       * mid-chunk on ours): silence. */
      pthread_mutex_lock(c->mu);
      (*c->underruns)++;
      pthread_mutex_unlock(c->mu);
    }
    __atomic_store_n(&h->read_pos, n, __ATOMIC_RELEASE);
    /* Write the chunk, tolerating partial writes. */
    size_t written = 0;
    while (written < AUD_SHM_FRAME_SAMPLES && !*c->stop) {
      snd_pcm_sframes_t r = snd_pcm_writei(
          pcm, samples + written, AUD_SHM_FRAME_SAMPLES - written);
      if (r == -EPIPE) {
        snd_pcm_prepare(pcm);
        continue;
      }
      if (r < 0) {
        log_line("%s: playout write error: %s", c->label,
                 snd_strerror((int)r));
        snd_pcm_prepare(pcm);
        continue;
      }
      written += (size_t)r;
    }
    if (*c->stop)
      break;
    timespec_add_ms(&deadline, 10);
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    if (deadline.tv_sec < now.tv_sec ||
        (deadline.tv_sec == now.tv_sec && deadline.tv_nsec <= now.tv_nsec)) {
      deadline = now; /* behind schedule: reset, never catch up */
    } else {
      (void)clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &deadline, NULL);
    }
  }
  free(buf);
  snd_pcm_close(pcm);
  free(c);
  return NULL;
}

/* Start/stop helpers: shared state transitions happen here, under
 * g_live.mu; the threads own their ALSA handles as locals and
 * never write shared state on exit. */
static void fail_json(char *out, size_t cap, const char *code,
                      const char *msg);
static void json_escape_into(char *dst, size_t cap, const char *src);

/* --- WAV recording (RECORD / RECORDSTOP) --------------------------- */
/* Canonical 44-byte PCM WAV header, mono s16le. Written as a
 * placeholder (0 frames) before capture starts and rewritten with
 * the real frame count on stop, so a take is a valid WAV from the
 * first chunk on and an interrupted daemon leaves a parseable file
 * whose header under-reports rather than a corrupt one. */
static void wav_put_le16(uint8_t *p, uint16_t v) {
  p[0] = (uint8_t)(v & 0xff);
  p[1] = (uint8_t)((v >> 8) & 0xff);
}
static void wav_put_le32(uint8_t *p, uint32_t v) {
  p[0] = (uint8_t)(v & 0xff);
  p[1] = (uint8_t)((v >> 8) & 0xff);
  p[2] = (uint8_t)((v >> 16) & 0xff);
  p[3] = (uint8_t)((v >> 24) & 0xff);
}
static int wav_write_header(FILE *fp, int rate, uint64_t frames) {
  uint32_t data_bytes = (uint32_t)(frames * 2);
  uint8_t h[44];
  memcpy(h + 0, "RIFF", 4);
  wav_put_le32(h + 4, 36 + data_bytes);
  memcpy(h + 8, "WAVE", 4);
  memcpy(h + 12, "fmt ", 4);
  wav_put_le32(h + 16, 16);                    /* fmt chunk size */
  wav_put_le16(h + 20, 1);                     /* PCM */
  wav_put_le16(h + 22, 1);                     /* mono */
  wav_put_le32(h + 24, (uint32_t)rate);
  wav_put_le32(h + 28, (uint32_t)rate * 2);    /* byte rate */
  wav_put_le16(h + 32, 2);                     /* block align */
  wav_put_le16(h + 34, 16);                    /* bits per sample */
  memcpy(h + 36, "data", 4);
  wav_put_le32(h + 40, data_bytes);
  if (fseek(fp, 0, SEEK_SET) != 0)
    return -1;
  if (fwrite(h, 1, sizeof(h), fp) != sizeof(h))
    return -1;
  if (fflush(fp) != 0)
    return -1;
  /* Land back at EOF so a finalize-then-keep-writing mistake can
   * never scribble over samples (finalize is terminal today). */
  if (fseek(fp, 0, SEEK_END) != 0)
    return -1;
  return 0;
}

/* RECORD path rules: absolute, .wav (any case), a real basename,
 * no control characters, fits the STATUS buffer. Existence and
 * parent-directory checks happen at open (O_EXCL), not here, so
 * there is no check-then-create race. Returns NULL when valid. */
static const char *record_path_problem(const char *path) {
  if (path == NULL || path[0] == '\0')
    return "RECORD requires an absolute .wav path";
  if (path[0] != '/')
    return "RECORD requires an absolute .wav path";
  size_t len = strlen(path);
  if (len >= 1024)
    return "RECORD path is too long";
  if (len < 5 || strcasecmp(path + len - 4, ".wav") != 0)
    return "RECORD requires a .wav path";
  const char *base = strrchr(path, '/');
  if (base == NULL || strlen(base + 1) <= 4)
    return "RECORD requires a file name before .wav";
  for (const char *c = path; *c != '\0'; c++) {
    if ((unsigned char)*c < 0x20 || (unsigned char)*c == 0x7f)
      return "RECORD path contains control characters";
  }
  return NULL;
}

static void cmd_record(const char *path, char *out, size_t cap) {
  const char *problem = record_path_problem(path);
  if (problem != NULL) {
    fail_json(out, cap, "bad-argument", problem);
    return;
  }
  pthread_mutex_lock(&g_live.mu);
  if (g_live.recording) {
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "busy",
              "already recording; RECORDSTOP before starting another take");
    return;
  }
  if (g_live.mic_running || g_live.dj_mic_running) {
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "busy",
              "microphone is in use by a call (MICSTART) or the DJ "
              "talkover channel (DJMIC); recording cannot share it");
    return;
  }
  char err[256];
  snd_pcm_t *pcm = NULL;
  int rate = 0;
  if (mic_open_capture(&pcm, &rate, err, sizeof(err)) != 0) {
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "no-audio-device", err);
    return;
  }
  /* O_EXCL: a take never overwrites an existing file — the caller
   * picks a fresh name (Studio timestamps its takes). */
  int fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0644);
  if (fd < 0) {
    int e = errno;
    snd_pcm_close(pcm);
    pthread_mutex_unlock(&g_live.mu);
    if (e == EEXIST)
      fail_json(out, cap, "already-exists",
                "RECORD refuses to overwrite an existing file");
    else if (e == ENOENT || e == ENOTDIR)
      fail_json(out, cap, "not-found",
                "RECORD directory does not exist");
    else {
      char msg[256];
      snprintf(msg, sizeof(msg), "cannot create recording file: %s",
               strerror(e));
      fail_json(out, cap, "io-error", msg);
    }
    return;
  }
  FILE *fp = fdopen(fd, "wb");
  if (fp == NULL || wav_write_header(fp, rate, 0) != 0) {
    if (fp != NULL)
      fclose(fp);
    else
      close(fd);
    unlink(path);
    snd_pcm_close(pcm);
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "io-error", "cannot write recording file header");
    return;
  }
  snprintf(g_live.record_path, sizeof(g_live.record_path), "%s", path);
  g_live.record_fp = fp;
  g_live.record_frames = 0;
  g_live.record_rate = rate;
  g_live.record_error[0] = '\0';
  g_live.recording = true;
  g_live.mic_pcm = pcm;
  g_live.mic_rate = rate;
  g_live.mic_stop = 0;
  g_live.mic_thread_running = true;
  if (pthread_create(&g_live.mic_thread, NULL, mic_thread_fn, NULL) != 0) {
    fclose(fp);
    unlink(path);
    snd_pcm_close(pcm);
    g_live.record_fp = NULL;
    g_live.recording = false;
    g_live.mic_pcm = NULL;
    g_live.mic_thread_running = false;
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "no-audio-device", "cannot start mic thread");
    return;
  }
  pthread_mutex_unlock(&g_live.mu);
  log_line("record: recording started (%d Hz) -> %s", rate, path);
  char path_esc[2048];
  json_escape_into(path_esc, sizeof(path_esc), path);
  snprintf(out, cap,
           "{\"ok\":true,\"recording\":true,\"path\":\"%s\","
           "\"sampleRate\":%d,\"channels\":1,\"frames\":0}\n",
           path_esc, rate);
}

static void cmd_recordstop(char *out, size_t cap) {
  pthread_mutex_lock(&g_live.mu);
  if (!g_live.recording) {
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "idle", "not recording");
    return;
  }
  g_live.recording = false;
  g_live.mic_stop = 1;
  pthread_t th = g_live.mic_thread;
  pthread_mutex_unlock(&g_live.mu);
  pthread_join(th, NULL);
  pthread_mutex_lock(&g_live.mu);
  g_live.mic_pcm = NULL;
  g_live.mic_thread_running = false;
  FILE *fp = g_live.record_fp;
  g_live.record_fp = NULL;
  char path[1024];
  snprintf(path, sizeof(path), "%s", g_live.record_path);
  uint64_t frames = g_live.record_frames;
  int rate = g_live.record_rate;
  char rec_err[256];
  snprintf(rec_err, sizeof(rec_err), "%s", g_live.record_error);
  /* Finalize under mu: no new RECORD can start (and overwrite the
   * record_* fields) until the header is rewritten and closed.
   * record_path/record_frames stay set afterwards so STATUS keeps
   * reporting the last take. */
  int finalize_rc = fp != NULL ? wav_write_header(fp, rate, frames) : -1;
  if (fp != NULL) {
    if (finalize_rc == 0 && fsync(fileno(fp)) != 0)
      finalize_rc = -1;
    if (fclose(fp) != 0 && finalize_rc == 0)
      finalize_rc = -1;
  }
  pthread_mutex_unlock(&g_live.mu);
  if (finalize_rc != 0) {
    char msg[1200];
    snprintf(msg, sizeof(msg),
             "cannot finalize recording %s (%llu frames captured)",
             path, (unsigned long long)frames);
    log_line("record: %s", msg);
    fail_json(out, cap, "io-error", msg);
    return;
  }
  log_line("record: recording stopped -> %s (%llu frames)", path,
           (unsigned long long)frames);
  char path_esc[2048];
  json_escape_into(path_esc, sizeof(path_esc), path);
  char err_esc[512];
  json_escape_into(err_esc, sizeof(err_esc), rec_err);
  snprintf(out, cap,
           "{\"ok\":true,\"recording\":false,\"path\":\"%s\","
           "\"frames\":%llu,\"durationSec\":%.3f,\"sampleRate\":%d,"
           "\"channels\":1,\"error\":\"%s\"}\n",
           path_esc, (unsigned long long)frames,
           rate > 0 ? (double)frames / (double)rate : 0.0, rate, err_esc);
}

static void cmd_micstart(char *out, size_t cap) {
  pthread_mutex_lock(&g_live.mu);
  if (g_live.recording || g_live.dj_mic_running) {
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "busy",
              "microphone is recording to a file (RECORD) or feeding "
              "the DJ talkover channel (DJMIC); a call cannot share it");
    return;
  }
  if (g_live.mic_running) {
    int rate = g_live.mic_rate;
    pthread_mutex_unlock(&g_live.mu);
    snprintf(out, cap,
             "{\"ok\":true,\"streaming\":true,\"sampleRate\":%d,"
             "\"channels\":1,\"shm\":\"%s\"}\n",
             rate, AUD_SHM_MIC_NAME);
    return;
  }
  if (g_live.mic_shm == NULL) {
    if (shm_ring_create(AUD_SHM_MIC_NAME, AUD_SHM_MIC_MAGIC,
                        &g_live.mic_shm, &g_live.mic_shm_fd) != 0) {
      pthread_mutex_unlock(&g_live.mu);
      fail_json(out, cap, "no-audio-device", "cannot create mic SHM ring");
      return;
    }
  } else {
    /* Reuse: reset the ring so the new run starts at chunk 0 (a
     * stale write_pos would leave the mic dead until the writer
     * laps the previous run's tail). */
    shm_ring_reset(g_live.mic_shm);
  }
  char err[256];
  snd_pcm_t *pcm = NULL;
  int rate = 0;
  if (mic_open_capture(&pcm, &rate, err, sizeof(err)) != 0) {
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "no-audio-device", err);
    return;
  }
  struct aud_shm_header *h = (struct aud_shm_header *)g_live.mic_shm;
  h->sample_rate = (uint32_t)rate;
  g_live.mic_pcm = pcm;
  g_live.mic_rate = rate;
  g_live.mic_stop = 0;
  g_live.mic_running = true;
  g_live.mic_thread_running = true;
  if (pthread_create(&g_live.mic_thread, NULL, mic_thread_fn, NULL) != 0) {
    snd_pcm_close(pcm);
    g_live.mic_pcm = NULL;
    g_live.mic_running = false;
    g_live.mic_thread_running = false;
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "no-audio-device", "cannot start mic thread");
    return;
  }
  pthread_mutex_unlock(&g_live.mu);
  log_line("live: mic capture started (%d Hz)", rate);
  snprintf(out, cap,
           "{\"ok\":true,\"streaming\":true,\"sampleRate\":%d,"
           "\"channels\":1,\"shm\":\"%s\"}\n",
           rate, AUD_SHM_MIC_NAME);
}

static void cmd_micstop(char *out, size_t cap) {
  pthread_mutex_lock(&g_live.mu);
  if (!g_live.mic_running) {
    /* Idempotent, and never stops a recording: MICSTOP is the call
     * consumer's stop, RECORDSTOP is the file consumer's. */
    bool recording = g_live.recording;
    pthread_mutex_unlock(&g_live.mu);
    snprintf(out, cap,
             "{\"ok\":true,\"streaming\":false,\"recording\":%s}\n",
             recording ? "true" : "false");
    return;
  }
  g_live.mic_running = false;
  g_live.mic_stop = 1;
  pthread_t th = g_live.mic_thread;
  pthread_mutex_unlock(&g_live.mu);
  pthread_join(th, NULL);
  pthread_mutex_lock(&g_live.mu);
  g_live.mic_pcm = NULL;
  g_live.mic_thread_running = false;
  pthread_mutex_unlock(&g_live.mu);
  log_line("live: mic capture stopped");
  snprintf(out, cap,
           "{\"ok\":true,\"streaming\":false,\"recording\":false}\n");
}

static void cmd_livestart(char *out, size_t cap) {
  pthread_mutex_lock(&g_live.mu);
  if (g_live.live_running) {
    pthread_mutex_unlock(&g_live.mu);
    snprintf(out, cap, "{\"ok\":true,\"streaming\":true,\"shm\":\"%s\"}\n",
             AUD_SHM_REMOTE_NAME);
    return;
  }
  if (g_live.live_shm == NULL) {
    if (shm_ring_create(AUD_SHM_REMOTE_NAME, AUD_SHM_REMOTE_MAGIC,
                        &g_live.live_shm, &g_live.live_shm_fd) != 0) {
      pthread_mutex_unlock(&g_live.mu);
      fail_json(out, cap, "no-audio-device",
                "cannot create remote-audio SHM ring");
      return;
    }
  } else {
    /* Reuse: reset the ring so the new run starts at chunk 0. */
    shm_ring_reset(g_live.live_shm);
  }
  char err[256];
  snd_pcm_t *pcm = NULL;
  if (live_open_playback(&pcm, err, sizeof(err)) != 0) {
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "no-audio-device", err);
    return;
  }
  g_live.live_pcm = pcm;
  g_live.live_stop = 0;
  g_live.live_running = true;
  g_live.live_thread_running = true;
  live_consumer_t *consumer = calloc(1, sizeof(*consumer));
  if (consumer == NULL) {
    snd_pcm_close(pcm);
    g_live.live_pcm = NULL;
    g_live.live_running = false;
    g_live.live_thread_running = false;
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "no-audio-device", "out of memory");
    return;
  }
  consumer->stop = &g_live.live_stop;
  consumer->pcm = pcm;
  consumer->shm = g_live.live_shm;
  consumer->frames = &g_live.live_frames;
  consumer->underruns = &g_live.live_underruns;
  consumer->mu = &g_live.mu;
  consumer->from_write_pos = false; /* ring was just reset: chunk 0 */
  consumer->label = "live";
  if (pthread_create(&g_live.live_thread, NULL, live_playout_thread,
                     consumer) != 0) {
    free(consumer);
    snd_pcm_close(pcm);
    g_live.live_pcm = NULL;
    g_live.live_running = false;
    g_live.live_thread_running = false;
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "no-audio-device", "cannot start live thread");
    return;
  }
  pthread_mutex_unlock(&g_live.mu);
  log_line("live: remote-audio playout started");
  snprintf(out, cap, "{\"ok\":true,\"streaming\":true,\"shm\":\"%s\"}\n",
           AUD_SHM_REMOTE_NAME);
}

static void cmd_livestop(char *out, size_t cap) {
  pthread_mutex_lock(&g_live.mu);
  if (!g_live.live_running) {
    pthread_mutex_unlock(&g_live.mu);
    snprintf(out, cap, "{\"ok\":true,\"streaming\":false}\n");
    return;
  }
  g_live.live_running = false;
  g_live.live_stop = 1;
  pthread_t th = g_live.live_thread;
  pthread_mutex_unlock(&g_live.mu);
  pthread_join(th, NULL);
  pthread_mutex_lock(&g_live.mu);
  g_live.live_pcm = NULL;
  g_live.live_thread_running = false;
  pthread_mutex_unlock(&g_live.mu);
  log_line("live: remote-audio playout stopped");
  snprintf(out, cap, "{\"ok\":true,\"streaming\":false}\n");
}

/* Video playout (videod's audio). Same shape as cmd_livestart, one
 * difference: the ring is videod-owned, so audiod OPENS the existing
 * segment (never O_CREAT, never reset — videod is already writing
 * into it and owns write_pos) and verifies its magic. The reader
 * thread starts at the ring's write_pos (from_write_pos), so audio
 * already buffered by videod is not replayed from chunk 0.
 *
 * Segment identity is re-checked on EVERY VIDEOSTART (GF65
 * 2027-01-01: videod crashed, respawned, unlinked and recreated
 * /sevyn-video-audio; audiod kept pumping the old unlinked segment
 * — silence forever, ALSA held open writing it — while the new
 * videod wrote a segment nobody read). The name is re-opened and
 * fstat-compared (st_dev/st_ino) against the mapped fd: same
 * segment + running is the idempotent no-op; a different segment
 * stops the pump, unmaps the stale ring and remaps onto the live
 * one. A missing segment with a stale pump running stops and
 * unmaps it, then fails honestly. VIDEOSTOP unmaps too, so the
 * next start always maps the segment current at that moment. */

/* Mu held, pump NOT running. Unmap the video ring if mapped. */
static void video_unmap_locked(void) {
  if (g_live.video_shm != NULL) {
    munmap(g_live.video_shm, AUD_SHM_SIZE);
    close(g_live.video_shm_fd);
    g_live.video_shm = NULL;
    g_live.video_shm_fd = -1;
  }
}

/* Mu held, video_transition held by the caller, pump running.
 * Stops and joins the pump (join outside mu — the pump takes mu
 * per chunk), returns with mu held and the pump fully stopped. */
static void video_join_pump_locked(void) {
  g_live.video_running = false;
  g_live.video_stop = 1;
  pthread_t th = g_live.video_thread;
  pthread_mutex_unlock(&g_live.mu);
  pthread_join(th, NULL);
  pthread_mutex_lock(&g_live.mu);
  g_live.video_pcm = NULL;
  g_live.video_thread_running = false;
}

/* Mu + transition held. Release both, waking queued video verbs. */
static void video_transition_done_locked(void) {
  g_live.video_transition = false;
  pthread_cond_broadcast(&g_live.video_cond);
  pthread_mutex_unlock(&g_live.mu);
}

static void cmd_videostart(char *out, size_t cap) {
  pthread_mutex_lock(&g_live.mu);
  while (g_live.video_transition)
    pthread_cond_wait(&g_live.video_cond, &g_live.mu);
  g_live.video_transition = true;

  int fd = shm_open(VIDEO_AUDIO_SHM_NAME, O_RDWR, 0600);
  if (fd < 0) {
    /* No current segment. A pump still running is reading a stale
     * unlinked ring (videod died and has not recreated it yet):
     * stop and unmap it rather than holding ALSA open on silence. */
    if (g_live.video_running)
      video_join_pump_locked();
    video_unmap_locked();
    video_transition_done_locked();
    fail_json(out, cap, "no-audio-device",
              "video audio ring not present (open a video first)");
    return;
  }

  struct stat cur_st, map_st;
  bool same_segment =
      g_live.video_shm != NULL && fstat(fd, &cur_st) == 0 &&
      fstat(g_live.video_shm_fd, &map_st) == 0 &&
      cur_st.st_dev == map_st.st_dev && cur_st.st_ino == map_st.st_ino;
  if (same_segment) {
    close(fd);
    if (g_live.video_running) {
      video_transition_done_locked();
      snprintf(out, cap,
               "{\"ok\":true,\"streaming\":true,\"shm\":\"%s\"}\n",
               VIDEO_AUDIO_SHM_NAME);
      return;
    }
    /* Mapped, current, not running: fall through to pump start. */
  } else {
    uint8_t *base =
        mmap(NULL, AUD_SHM_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) {
      close(fd);
      video_transition_done_locked();
      fail_json(out, cap, "no-audio-device",
                "cannot map video audio ring");
      return;
    }
    struct aud_shm_header *h = (struct aud_shm_header *)base;
    if (h->magic != VIDEO_AUDIO_SHM_MAGIC) {
      munmap(base, AUD_SHM_SIZE);
      close(fd);
      video_transition_done_locked();
      fail_json(out, cap, "no-audio-device",
                "video audio ring has the wrong magic");
      return;
    }
    if (g_live.video_running) {
      log_line("live: video-audio segment replaced (videod restart); "
               "remapping pump onto the new ring");
      video_join_pump_locked();
    }
    video_unmap_locked();
    g_live.video_shm = base;
    g_live.video_shm_fd = fd;
  }

  char err[256];
  snd_pcm_t *pcm = NULL;
  if (live_open_playback(&pcm, err, sizeof(err)) != 0) {
    video_transition_done_locked();
    fail_json(out, cap, "no-audio-device", err);
    return;
  }
  g_live.video_pcm = pcm;
  g_live.video_stop = 0;
  g_live.video_running = true;
  g_live.video_thread_running = true;
  live_consumer_t *consumer = calloc(1, sizeof(*consumer));
  if (consumer == NULL) {
    snd_pcm_close(pcm);
    g_live.video_pcm = NULL;
    g_live.video_running = false;
    g_live.video_thread_running = false;
    video_transition_done_locked();
    fail_json(out, cap, "no-audio-device", "out of memory");
    return;
  }
  consumer->stop = &g_live.video_stop;
  consumer->pcm = pcm;
  consumer->shm = g_live.video_shm;
  consumer->frames = &g_live.video_frames;
  consumer->underruns = &g_live.video_underruns;
  consumer->mu = &g_live.mu;
  consumer->from_write_pos = true; /* videod-owned ring, already flowing */
  consumer->label = "video";
  if (pthread_create(&g_live.video_thread, NULL, live_playout_thread,
                     consumer) != 0) {
    free(consumer);
    snd_pcm_close(pcm);
    g_live.video_pcm = NULL;
    g_live.video_running = false;
    g_live.video_thread_running = false;
    video_transition_done_locked();
    fail_json(out, cap, "no-audio-device", "cannot start video thread");
    return;
  }
  video_transition_done_locked();
  log_line("live: video-audio playout started");
  snprintf(out, cap, "{\"ok\":true,\"streaming\":true,\"shm\":\"%s\"}\n",
           VIDEO_AUDIO_SHM_NAME);
}

static void cmd_videostop(char *out, size_t cap) {
  pthread_mutex_lock(&g_live.mu);
  while (g_live.video_transition)
    pthread_cond_wait(&g_live.video_cond, &g_live.mu);
  g_live.video_transition = true;
  if (g_live.video_running)
    video_join_pump_locked();
  /* Unmap on stop: the segment may be replaced before the next
   * start (videod restart), and a kept mapping would be stale. */
  video_unmap_locked();
  video_transition_done_locked();
  log_line("live: video-audio playout stopped");
  snprintf(out, cap, "{\"ok\":true,\"streaming\":false}\n");
}

/* Stop both live directions (shutdown path). Called from main()
 * after the accept loop exits; joins any running pump threads,
 * then unmaps + unlinks the rings. The video ring is videod-owned:
 * its thread is joined here but the segment is only unmapped, never
 * unlinked — videod unlinks it on its own exit. */
static void stop_live_all(void) {
  pthread_mutex_lock(&g_live.mu);
  /* Let any in-flight video start/stop/remap finish first, then
   * hold the transition for good (daemon is exiting): a queued
   * VIDEOSTART must not restart the pump behind shutdown. */
  while (g_live.video_transition)
    pthread_cond_wait(&g_live.video_cond, &g_live.mu);
  g_live.video_transition = true;
  pthread_t mic_th = 0, live_th = 0, video_th = 0;
  bool mic_run = g_live.mic_running || g_live.recording ||
                 g_live.dj_mic_running;
  bool rec_run = g_live.recording;
  bool live_run = g_live.live_running;
  bool video_run = g_live.video_running;
  if (mic_run) {
    g_live.mic_running = false;
    g_live.dj_mic_running = false;
    g_live.recording = false;
    g_live.mic_stop = 1;
    mic_th = g_live.mic_thread;
  }
  if (live_run) {
    g_live.live_running = false;
    g_live.live_stop = 1;
    live_th = g_live.live_thread;
  }
  if (video_run) {
    g_live.video_running = false;
    g_live.video_stop = 1;
    video_th = g_live.video_thread;
  }
  pthread_mutex_unlock(&g_live.mu);
  if (mic_run)
    pthread_join(mic_th, NULL);
  if (live_run)
    pthread_join(live_th, NULL);
  if (video_run)
    pthread_join(video_th, NULL);
  pthread_mutex_lock(&g_live.mu);
  g_live.mic_pcm = NULL;
  g_live.mic_thread_running = false;
  if (rec_run && g_live.record_fp != NULL) {
    /* Shutdown finalizes the take exactly like RECORDSTOP, so the
     * WAV on disk is valid even when the daemon exits mid-record. */
    if (wav_write_header(g_live.record_fp, g_live.record_rate,
                         g_live.record_frames) != 0)
      log_line("record: cannot finalize %s on shutdown",
               g_live.record_path);
    fclose(g_live.record_fp);
    g_live.record_fp = NULL;
    log_line("record: recording finalized on shutdown -> %s "
             "(%llu frames)",
             g_live.record_path,
             (unsigned long long)g_live.record_frames);
  }
  g_live.live_pcm = NULL;
  g_live.live_thread_running = false;
  g_live.video_pcm = NULL;
  g_live.video_thread_running = false;
  if (g_live.mic_shm != NULL) {
    munmap(g_live.mic_shm, AUD_SHM_SIZE);
    close(g_live.mic_shm_fd);
    shm_unlink(AUD_SHM_MIC_NAME);
    g_live.mic_shm = NULL;
  }
  if (g_live.live_shm != NULL) {
    munmap(g_live.live_shm, AUD_SHM_SIZE);
    close(g_live.live_shm_fd);
    shm_unlink(AUD_SHM_REMOTE_NAME);
    g_live.live_shm = NULL;
  }
  if (g_live.video_shm != NULL) {
    /* Videod owns this segment: unmap only, never unlink. */
    munmap(g_live.video_shm, AUD_SHM_SIZE);
    close(g_live.video_shm_fd);
    g_live.video_shm = NULL;
  }
  pthread_mutex_unlock(&g_live.mu);
}

/* ------------------------------------------------------------------ */
/* command handlers — each writes exactly one JSON line to `out`       */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* embedded album art (Kevon, 2026-12-16: a file that carries a cover */
/* shows the cover, not the generated tile)                           */
/*                                                                    */
/* SCAN and PLAY extract the embedded picture — ID3v2 APIC/PIC       */
/* (MP3), FLAC PICTURE block, MP4/M4A covr atom, Ogg Vorbis          */
/* METADATA_BLOCK_PICTURE — into a cache file under                  */
/* /data/.cache/music-art/ and report it as the track's              */
/* artworkPath ("" when the file carries none, or the picture is     */
/* not a JPEG/PNG/WebP the painter can decode). The cache name       */
/* hashes path + size + mtime, so a replaced file re-extracts and    */
/* an unchanged library re-scan is a stat, not a rewrite.            */
/* SEVYN_ART_CACHE_DIR overrides the cache dir (the host harness).   */
/* Extraction never fails a scan or a play: any parse problem is     */
/* simply "no artwork".                                             */
/* ------------------------------------------------------------------ */

#define MAX_ART_BYTES (8u * 1024u * 1024u)
#define ART_CACHE_DIR_DEFAULT "/data/.cache/music-art"

static uint32_t art_be32(const uint8_t *p) {
  return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
         ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static const char *art_image_ext(const uint8_t *d, size_t len) {
  if (len >= 3 && d[0] == 0xff && d[1] == 0xd8 && d[2] == 0xff)
    return "jpg";
  if (len >= 8 && memcmp(d, "\x89PNG\r\n\x1a\n", 8) == 0)
    return "png";
  if (len >= 12 && memcmp(d, "RIFF", 4) == 0 && memcmp(d + 8, "WEBP", 4) == 0)
    return "webp";
  return NULL;
}

/* Read exactly len bytes at offset; malloc'd, NULL on any failure. */
static uint8_t *art_read_at(FILE *f, uint64_t off, size_t len) {
  if (len == 0 || len > MAX_ART_BYTES)
    return NULL;
  if (fseeko(f, (off_t)off, SEEK_SET) != 0)
    return NULL;
  uint8_t *buf = malloc(len);
  if (buf == NULL)
    return NULL;
  if (fread(buf, 1, len, f) != len) {
    free(buf);
    return NULL;
  }
  return buf;
}

/* A FLAC PICTURE structure (also the payload of the Ogg Vorbis
 * METADATA_BLOCK_PICTURE comment): type, mime, description,
 * dimensions, then the image. Returns the image span inside `d`. */
static bool art_flac_picture_span(const uint8_t *d, size_t len,
                                  const uint8_t **img, size_t *img_len) {
  size_t o = 0;
  if (len < 4)
    return false;
  o += 4; /* picture type */
  for (int i = 0; i < 2; i++) { /* mime, description */
    if (o + 4 > len)
      return false;
    uint32_t n = art_be32(d + o);
    o += 4;
    if (o + n > len)
      return false;
    o += n;
  }
  if (o + 16 + 4 > len)
    return false;
  o += 16; /* width, height, depth, colours */
  uint32_t n = art_be32(d + o);
  o += 4;
  if (n == 0 || o + n > len)
    return false;
  *img = d + o;
  *img_len = n;
  return true;
}

/* ID3v2 APIC (v2.3/v2.4) / PIC (v2.2). Front cover (type 3) wins;
 * otherwise the first picture. */
static uint8_t *art_from_id3(FILE *f, const uint8_t hdr[10], size_t *out_len) {
  int major = hdr[3];
  if (major < 2 || major > 4)
    return NULL;
  uint32_t tag_size = ((uint32_t)(hdr[6] & 0x7f) << 21) |
                      ((uint32_t)(hdr[7] & 0x7f) << 14) |
                      ((uint32_t)(hdr[8] & 0x7f) << 7) | (hdr[9] & 0x7f);
  if (tag_size == 0 || tag_size > 32u * 1024u * 1024u)
    return NULL;
  uint8_t *tag = art_read_at(f, 10, tag_size);
  if (tag == NULL)
    return NULL;
  uint8_t *best = NULL;
  size_t best_len = 0;
  size_t o = 0;
  /* v2.3/v2.4 extended header: skip it when flagged. */
  if (major >= 3 && (hdr[5] & 0x40) && tag_size >= 4) {
    uint32_t ext = art_be32(tag);
    o = (major == 4) ? ext : ext + 4;
  }
  while (o < tag_size) {
    const char *want = major == 2 ? "PIC" : "APIC";
    size_t id_len = major == 2 ? 3 : 4;
    size_t head_len = major == 2 ? 6 : 10;
    if (o + head_len > tag_size || tag[o] == '\0')
      break;
    uint32_t frame_size;
    if (major == 2)
      frame_size = ((uint32_t)tag[o + 3] << 16) | ((uint32_t)tag[o + 4] << 8) |
                   tag[o + 5];
    else if (major == 4)
      frame_size = ((uint32_t)(tag[o + 4] & 0x7f) << 21) |
                   ((uint32_t)(tag[o + 5] & 0x7f) << 14) |
                   ((uint32_t)(tag[o + 6] & 0x7f) << 7) | (tag[o + 7] & 0x7f);
    else
      frame_size = art_be32(tag + o + 4);
    size_t body = o + head_len;
    if (frame_size == 0 || body + frame_size > tag_size)
      break;
    if (memcmp(tag + o, want, id_len) == 0 && frame_size > 4) {
      const uint8_t *p = tag + body;
      size_t left = frame_size;
      uint8_t encoding = p[0];
      p++;
      left--;
      bool bad = false;
      if (major == 2) {
        if (left < 4)
          bad = true;
        else {
          p += 3; /* format "JPG"/"PNG" */
          left -= 3;
        }
      } else {
        const uint8_t *nul = memchr(p, '\0', left);
        if (nul == NULL)
          bad = true;
        else {
          left -= (size_t)(nul - p) + 1;
          p = nul + 1;
        }
      }
      uint8_t pic_type = 0;
      if (!bad) {
        if (left < 1)
          bad = true;
        else {
          pic_type = p[0];
          p++;
          left--;
        }
      }
      /* Description, terminated per the text encoding. */
      if (!bad && (encoding == 1 || encoding == 2)) {
        size_t i = 0;
        while (i + 1 < left && !(p[i] == 0 && p[i + 1] == 0))
          i += 2;
        if (i + 1 >= left)
          bad = true;
        else {
          p += i + 2;
          left -= i + 2;
        }
      } else if (!bad) {
        const uint8_t *nul = memchr(p, '\0', left);
        if (nul == NULL)
          bad = true;
        else {
          left -= (size_t)(nul - p) + 1;
          p = nul + 1;
        }
      }
      if (!bad && left > 0 && left <= MAX_ART_BYTES &&
          art_image_ext(p, left) != NULL && (pic_type == 3 || best == NULL)) {
        uint8_t *copy = malloc(left);
        if (copy != NULL) {
          memcpy(copy, p, left);
          free(best);
          best = copy;
          best_len = left;
          if (pic_type == 3)
            break;
        }
      }
    }
    o = body + frame_size;
  }
  free(tag);
  *out_len = best_len;
  return best;
}

static uint8_t *art_from_flac(FILE *f, size_t *out_len) {
  uint64_t o = 4; /* past "fLaC" */
  for (int i = 0; i < 64; i++) {
    uint8_t head[4];
    if (fseeko(f, (off_t)o, SEEK_SET) != 0 || fread(head, 1, 4, f) != 4)
      return NULL;
    bool last = (head[0] & 0x80) != 0;
    int type = head[0] & 0x7f;
    uint32_t len = ((uint32_t)head[1] << 16) | ((uint32_t)head[2] << 8) | head[3];
    if (type == 6) { /* PICTURE */
      uint8_t *block = art_read_at(f, o + 4, len);
      if (block == NULL)
        return NULL;
      const uint8_t *img = NULL;
      size_t img_len = 0;
      uint8_t *copy = NULL;
      if (art_flac_picture_span(block, len, &img, &img_len) &&
          art_image_ext(img, img_len) != NULL) {
        copy = malloc(img_len);
        if (copy != NULL) {
          memcpy(copy, img, img_len);
          *out_len = img_len;
        }
      }
      free(block);
      return copy;
    }
    o += 4 + len;
    if (last)
      break;
  }
  return NULL;
}

/* MP4/M4A: walk container atoms to ilst/covr/data. The data atom's
 * payload (after type + locale) is the image. */
static uint8_t *art_mp4_walk(FILE *f, uint64_t start, uint64_t end, int depth,
                             size_t *out_len) {
  if (depth > 8)
    return NULL;
  uint64_t o = start;
  while (o + 8 <= end) {
    uint8_t head[16];
    if (fseeko(f, (off_t)o, SEEK_SET) != 0 || fread(head, 1, 8, f) != 8)
      return NULL;
    uint64_t size = art_be32(head);
    size_t head_len = 8;
    if (size == 1) {
      if (fread(head + 8, 1, 8, f) != 8)
        return NULL;
      size = ((uint64_t)art_be32(head + 8) << 32) | art_be32(head + 12);
      head_len = 16;
    } else if (size == 0) {
      size = end - o;
    }
    if (size < head_len || o + size > end)
      return NULL;
    const char *type = (const char *)head + 4;
    uint64_t body = o + head_len;
    uint64_t body_len = size - head_len;
    if (memcmp(type, "covr", 4) == 0) {
      /* covr holds one data atom: 8 head + 4 type + 4 locale + image. */
      uint8_t *inner = art_read_at(f, body, (size_t)body_len);
      if (inner == NULL)
        return NULL;
      uint8_t *copy = NULL;
      if (body_len > 16 && memcmp(inner + 4, "data", 4) == 0) {
        const uint8_t *img = inner + 16;
        size_t img_len = (size_t)body_len - 16;
        if (art_image_ext(img, img_len) != NULL) {
          copy = malloc(img_len);
          if (copy != NULL) {
            memcpy(copy, img, img_len);
            *out_len = img_len;
          }
        }
      }
      free(inner);
      if (copy != NULL)
        return copy;
    } else if (memcmp(type, "moov", 4) == 0 || memcmp(type, "udta", 4) == 0 ||
               memcmp(type, "ilst", 4) == 0) {
      uint8_t *found = art_mp4_walk(f, body, o + size, depth + 1, out_len);
      if (found != NULL)
        return found;
    } else if (memcmp(type, "meta", 4) == 0 && body_len > 4) {
      uint8_t *found = art_mp4_walk(f, body + 4, o + size, depth + 1, out_len);
      if (found != NULL)
        return found;
    }
    o += size;
  }
  return NULL;
}

/* Ogg Vorbis: METADATA_BLOCK_PICTURE=<base64 FLAC picture> in the
 * comment header, which lives at the head of the file. */
static uint8_t *art_from_ogg(FILE *f, uint64_t file_size, size_t *out_len) {
  size_t scan = file_size < 1024u * 1024u ? (size_t)file_size : 1024u * 1024u;
  uint8_t *buf = art_read_at(f, 0, scan);
  if (buf == NULL)
    return NULL;
  static const char marker[] = "METADATA_BLOCK_PICTURE=";
  const size_t marker_len = sizeof(marker) - 1;
  uint8_t *result = NULL;
  for (size_t i = 0; i + marker_len < scan && result == NULL; i++) {
    if (strncasecmp((const char *)buf + i, marker, marker_len) != 0)
      continue;
    const char *b64 = (const char *)buf + i + marker_len;
    size_t b64_len = 0;
    while (i + marker_len + b64_len < scan) {
      char c = b64[b64_len];
      bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                (c >= '0' && c <= '9') || c == '+' || c == '/' || c == '=';
      if (!ok)
        break;
      b64_len++;
    }
    if (b64_len < 16 || b64_len > MAX_ART_BYTES * 2)
      continue;
    uint8_t *decoded = malloc(b64_len * 3 / 4 + 3);
    if (decoded == NULL)
      continue;
    size_t dn = 0;
    int acc = 0, acc_bits = 0;
    bool bad = false;
    for (size_t j = 0; j < b64_len; j++) {
      char c = b64[j];
      int v;
      if (c >= 'A' && c <= 'Z') v = c - 'A';
      else if (c >= 'a' && c <= 'z') v = c - 'a' + 26;
      else if (c >= '0' && c <= '9') v = c - '0' + 52;
      else if (c == '+') v = 62;
      else if (c == '/') v = 63;
      else if (c == '=') break;
      else { bad = true; break; }
      acc = (acc << 6) | v;
      acc_bits += 6;
      if (acc_bits >= 8) {
        acc_bits -= 8;
        decoded[dn++] = (uint8_t)(acc >> acc_bits);
      }
    }
    if (!bad) {
      const uint8_t *img = NULL;
      size_t img_len = 0;
      if (art_flac_picture_span(decoded, dn, &img, &img_len) &&
          art_image_ext(img, img_len) != NULL) {
        result = malloc(img_len);
        if (result != NULL) {
          memcpy(result, img, img_len);
          *out_len = img_len;
        }
      }
    }
    free(decoded);
  }
  free(buf);
  return result;
}

/* Extract `path`'s embedded cover into the cache; writes the cache
 * path to `out` ("" when there is no usable cover). */
static void artwork_for(const char *path, char *out, size_t cap) {
  out[0] = '\0';
  struct stat st;
  if (stat(path, &st) != 0 || !S_ISREG(st.st_mode))
    return;
  FILE *f = fopen(path, "rb");
  if (f == NULL)
    return;
  uint8_t magic[12];
  size_t got = fread(magic, 1, sizeof(magic), f);
  uint8_t *img = NULL;
  size_t img_len = 0;
  if (got >= 10 && memcmp(magic, "ID3", 3) == 0)
    img = art_from_id3(f, magic, &img_len);
  else if (got >= 4 && memcmp(magic, "fLaC", 4) == 0)
    img = art_from_flac(f, &img_len);
  else if (got >= 8 && memcmp(magic + 4, "ftyp", 4) == 0)
    img = art_mp4_walk(f, 0, (uint64_t)st.st_size, 0, &img_len);
  else if (got >= 4 && memcmp(magic, "OggS", 4) == 0)
    img = art_from_ogg(f, (uint64_t)st.st_size, &img_len);
  fclose(f);
  if (img == NULL)
    return;
  const char *ext = art_image_ext(img, img_len);
  if (ext == NULL) {
    free(img);
    return;
  }
  const char *cache_dir = getenv("SEVYN_ART_CACHE_DIR");
  if (cache_dir == NULL || cache_dir[0] == '\0')
    cache_dir = ART_CACHE_DIR_DEFAULT;
  /* mkdir -p the cache dir (parents may not exist on a fresh /data). */
  char dir_copy[1024];
  snprintf(dir_copy, sizeof(dir_copy), "%s", cache_dir);
  for (char *p = dir_copy + 1; *p != '\0'; p++) {
    if (*p == '/') {
      *p = '\0';
      mkdir(dir_copy, 0755);
      *p = '/';
    }
  }
  mkdir(dir_copy, 0755);
  uint64_t hash = 1469598103934665603ull;
  for (const char *p = path; *p != '\0'; p++) {
    hash ^= (uint8_t)*p;
    hash *= 1099511628211ull;
  }
  hash ^= (uint64_t)st.st_size + ((uint64_t)st.st_mtime << 1);
  hash *= 1099511628211ull;
  char cache_path[1024];
  snprintf(cache_path, sizeof(cache_path), "%s/%016llx.%s", cache_dir,
           (unsigned long long)hash, ext);
  struct stat cached;
  if (stat(cache_path, &cached) != 0 || cached.st_size != (off_t)img_len) {
    char tmp_path[1056];
    snprintf(tmp_path, sizeof(tmp_path), "%s.tmp%ld", cache_path, (long)getpid());
    FILE *w = fopen(tmp_path, "wb");
    bool wrote = w != NULL && fwrite(img, 1, img_len, w) == img_len;
    if (w != NULL && fclose(w) != 0)
      wrote = false;
    if (!wrote || rename(tmp_path, cache_path) != 0) {
      unlink(tmp_path);
      free(img);
      return;
    }
  }
  free(img);
  snprintf(out, cap, "%s", cache_path);
}

static void json_escape_into(char *dst, size_t cap, const char *src) {
  size_t o = 0;
  for (size_t i = 0; src[i] != '\0' && o + 2 < cap; i++) {
    char c = src[i];
    if (c == '"' || c == '\\') {
      dst[o++] = '\\';
      dst[o++] = c;
    } else if (c == '\n') {
      dst[o++] = '\\';
      dst[o++] = 'n';
    } else if ((unsigned char)c < 0x20) {
      if (o + 6 < cap) {
        o += (size_t)snprintf(dst + o, cap - o, "\\u%04x", c);
      }
    } else {
      dst[o++] = c;
    }
  }
  dst[o] = '\0';
}

/* Mixer section, below: hardware readback for STATUS, the
 * re-probe/re-unmute helpers PLAY and MIXERVOLUME drive. */
static int read_hardware_master(int *percent_out, bool *muted_out);
static void ensure_playback_switches_unmuted(void);
static bool probe_device(int *card_out);
static void unmute_hardware_mixer(int card);

/* Hardware mixer readback, cached for 1 s: STATUS is polled (the
 * Tokrah shim polls at its updateInterval), and opening the ALSA
 * mixer on every poll is wasteful; 1 s still catches an external
 * mute/volume change promptly. Only touched under g_st.mu (every
 * status_json_locked caller holds it). Returns the percent to
 * report: the hardware Master level when readable, else the cached
 * g_st.mixer_volume (null device in CI has no mixer at all). */
static int mixer_readback_locked(bool *muted_out) {
  static struct timespec last_read = {0, 0};
  static int cached_percent = -1;
  static bool cached_muted = false;
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  double age = (double)(now.tv_sec - last_read.tv_sec) +
               (double)(now.tv_nsec - last_read.tv_nsec) / 1e9;
  if (cached_percent < 0 || age >= 1.0) {
    int percent = -1;
    bool muted = false;
    if (g_st.device_available && g_card >= 0 &&
        read_hardware_master(&percent, &muted) == 0) {
      cached_percent = percent;
      cached_muted = muted;
      /* Keep the cached variable in step with the hardware so a
       * later unreadable readback reports the last real level. */
      g_st.mixer_volume = percent;
    } else {
      cached_percent = g_st.mixer_volume;
      cached_muted = false;
    }
    last_read = now;
  }
  *muted_out = cached_muted;
  return cached_percent;
}

/* Must hold g_st.mu. */
static void status_json_locked(char *out, size_t cap) {
  char path_esc[1024];
  if (g_st.path != NULL)
    json_escape_into(path_esc, sizeof(path_esc), g_st.path);
  else
    path_esc[0] = '\0';
  char err_esc[256];
  json_escape_into(err_esc, sizeof(err_esc), g_st.error);
  char art_esc[1024];
  json_escape_into(art_esc, sizeof(art_esc), g_st.artwork_path);
  /* Live-audio snapshot (lock order: g_st.mu, then g_live.mu). */
  pthread_mutex_lock(&g_live.mu);
  bool mic_streaming = g_live.mic_running;
  int mic_rate = g_live.mic_rate;
  uint64_t mic_frames = g_live.mic_frames;
  bool recording = g_live.recording;
  char record_path[1024];
  snprintf(record_path, sizeof(record_path), "%s", g_live.record_path);
  uint64_t record_frames = g_live.record_frames;
  int record_rate = g_live.record_rate;
  char record_error[256];
  snprintf(record_error, sizeof(record_error), "%s", g_live.record_error);
  bool live_streaming = g_live.live_running;
  uint64_t live_frames = g_live.live_frames;
  uint64_t live_underruns = g_live.live_underruns;
  bool video_streaming = g_live.video_running;
  uint64_t video_frames = g_live.video_frames;
  uint64_t video_underruns = g_live.video_underruns;
  pthread_mutex_unlock(&g_live.mu);
  char record_path_esc[2048];
  json_escape_into(record_path_esc, sizeof(record_path_esc), record_path);
  char record_err_esc[512];
  json_escape_into(record_err_esc, sizeof(record_err_esc), record_error);
  char route_addr[18];
  pthread_mutex_lock(&g_route_mu);
  snprintf(route_addr, sizeof(route_addr), "%s", g_route_bluetooth_addr);
  pthread_mutex_unlock(&g_route_mu);
  const char *route_name = route_addr[0] != '\0' ? "bluetooth" : "default";
  char dj_json[49152];
  dj_status_json(dj_json, sizeof(dj_json));
  bool mixer_muted = false;
  int mixer_volume = mixer_readback_locked(&mixer_muted);
  if (g_st.path != NULL) {
    snprintf(out, cap,
             "{\"ok\":true,\"available\":%s,\"playing\":%s,\"paused\":%s,"
             "\"positionSec\":%.3f,\"durationSec\":%.3f,\"volume\":%d,"
             "\"mixerVolume\":%d,\"mixerMuted\":%s,"
             "\"track\":{\"path\":\"%s\",\"format\":\"%s\",\"durationSec\":%.3f,"
             "\"artworkPath\":\"%s\"},"
             "\"error\":\"%s\","
             "\"micStreaming\":%s,\"micRate\":%d,\"micFrames\":%llu,"
             "\"recording\":%s,\"recordPath\":\"%s\","
             "\"recordFrames\":%llu,\"recordSampleRate\":%d,"
             "\"recordError\":\"%s\","
             "\"liveStreaming\":%s,\"liveFrames\":%llu,\"liveUnderruns\":%llu,"
             "\"videoStreaming\":%s,\"videoFrames\":%llu,\"videoUnderruns\":%llu,"
             "\"output\":\"%s\",\"castTap\":%s,"
             "\"outputRoute\":\"%s\",\"outputDevice\":\"%s\",\"dj\":%s}\n",
             g_st.device_available ? "true" : "false",
             g_st.playing ? "true" : "false", g_st.paused ? "true" : "false",
             state_position_sec_locked(), state_duration_sec_locked(), g_st.volume,
             mixer_volume, mixer_muted ? "true" : "false",
             path_esc, g_st.info.format, g_st.info.duration_sec, art_esc, err_esc,
             mic_streaming ? "true" : "false", mic_rate,
             (unsigned long long)mic_frames,
             recording ? "true" : "false", record_path_esc,
             (unsigned long long)record_frames, record_rate,
             record_err_esc,
             live_streaming ? "true" : "false",
             (unsigned long long)live_frames,
             (unsigned long long)live_underruns,
             video_streaming ? "true" : "false",
             (unsigned long long)video_frames,
             (unsigned long long)video_underruns,
             g_st.output_mode == 1 ? "cast" : g_st.output_mode == 2 ? "both" : "local",
             g_tap_fd >= 0 ? "true" : "false", route_name, route_addr,
             dj_json);
  } else {
    snprintf(out, cap,
             "{\"ok\":true,\"available\":%s,\"playing\":false,\"paused\":false,"
             "\"positionSec\":0,\"durationSec\":0,\"volume\":%d,\"mixerVolume\":%d,"
             "\"mixerMuted\":%s,"
             "\"track\":null,\"error\":\"%s\","
             "\"micStreaming\":%s,\"micRate\":%d,\"micFrames\":%llu,"
             "\"recording\":%s,\"recordPath\":\"%s\","
             "\"recordFrames\":%llu,\"recordSampleRate\":%d,"
             "\"recordError\":\"%s\","
             "\"liveStreaming\":%s,\"liveFrames\":%llu,\"liveUnderruns\":%llu,"
             "\"videoStreaming\":%s,\"videoFrames\":%llu,\"videoUnderruns\":%llu,"
             "\"output\":\"%s\",\"castTap\":%s,"
             "\"outputRoute\":\"%s\",\"outputDevice\":\"%s\",\"dj\":%s}\n",
             g_st.device_available ? "true" : "false", g_st.volume,
             mixer_volume, mixer_muted ? "true" : "false", err_esc,
             mic_streaming ? "true" : "false", mic_rate,
             (unsigned long long)mic_frames,
             recording ? "true" : "false", record_path_esc,
             (unsigned long long)record_frames, record_rate,
             record_err_esc,
             live_streaming ? "true" : "false",
             (unsigned long long)live_frames,
             (unsigned long long)live_underruns,
             video_streaming ? "true" : "false",
             (unsigned long long)video_frames,
             (unsigned long long)video_underruns,
             g_st.output_mode == 1 ? "cast" : g_st.output_mode == 2 ? "both" : "local",
             g_tap_fd >= 0 ? "true" : "false", route_name, route_addr,
             dj_json);
  }
}

static void fail_json(char *out, size_t cap, const char *code, const char *msg) {
  char msg_esc[512];
  json_escape_into(msg_esc, sizeof(msg_esc), msg);
  snprintf(out, cap, "{\"ok\":false,\"error\":\"%s\",\"code\":\"%s\"}\n", msg_esc, code);
}

static void cmd_status(char *out, size_t cap) {
  pthread_mutex_lock(&g_st.mu);
  status_json_locked(out, cap);
  pthread_mutex_unlock(&g_st.mu);
}

static void cmd_play(const char *path, char *out, size_t cap) {
  if (path == NULL || path[0] == '\0') {
    fail_json(out, cap, "bad-argument", "PLAY requires a file path or stream URL");
    return;
  }
  int is_stream = audio_decoder_is_stream_url(path);
  if (!is_stream && path[0] != '/') {
    fail_json(out, cap, "bad-argument",
              "PLAY requires an absolute path or an http(s):// stream URL");
    return;
  }
  if (is_stream) {
    for (const char *c = path; *c != '\0'; c++) {
      if ((unsigned char)*c <= 0x20 || (unsigned char)*c == 0x7f) {
        fail_json(out, cap, "bad-argument", "stream URL contains whitespace");
        return;
      }
    }
  }
  /* Re-probe + re-unmute (2026-12-12 no-audio fix): the startup
   * probe/unmute are one-shot and fail-soft, so a transient boot
   * failure used to mean available:false (or a muted codec) for the
   * whole session. PLAY is the moment sound is actually wanted:
   * if the device was unavailable, probe again now (and unmute the
   * hardware mixer on success, exactly like startup); either way,
   * re-unmute the playback switches — switch only, never the
   * level, so a user's MIXERVOLUME choice is not blasted back to
   * 100. CAST-only output needs no local device. */
  pthread_mutex_lock(&g_st.mu);
  bool need_probe = !g_st.device_available && g_st.output_mode != 1;
  bool cast_only = g_st.output_mode == 1;
  pthread_mutex_unlock(&g_st.mu);
  if (need_probe) {
    int card = -1;
    if (probe_device(&card)) {
      pthread_mutex_lock(&g_st.mu);
      g_st.device_available = true;
      g_card = card;
      pthread_mutex_unlock(&g_st.mu);
      log_line("play: device re-probe succeeded (card %d)", card);
      unmute_hardware_mixer(card);
    } else {
      log_line("play: device re-probe still finds no audio device");
    }
  } else if (!cast_only) {
    ensure_playback_switches_unmuted();
  }
  char err[256];
  audio_decoder_t *dec = audio_decoder_open(path, err, sizeof(err));
  if (dec == NULL) {
    const char *code = "decode-error";
    if (strstr(err, "unsupported") != NULL)
      code = "unsupported-format";
    else if (is_stream)
      code = "stream-error";
    else if (strstr(err, "not found") != NULL)
      code = "not-found";
    fail_json(out, cap, code, err);
    return;
  }
  const audio_format_info_t *info = audio_decoder_info(dec);
  char artwork_path[1024] = "";
  if (!is_stream)
    artwork_for(path, artwork_path, sizeof(artwork_path));

  /* PLAY takes the output back from the DJ engine. */
  dj_stop_all();
  pthread_mutex_lock(&g_st.mu);
  if (!g_st.device_available && g_st.output_mode != 1) {
    pthread_mutex_unlock(&g_st.mu);
    audio_decoder_close(dec);
    fail_json(out, cap, "no-audio-device",
              "no audio output device is available on this machine");
    return;
  }
  stop_playback_locked();
  char aerr[256];
  snd_pcm_t *pcm = NULL;
  int arc = g_st.output_mode == 1 ? 0 : alsa_open(&pcm, info, aerr, sizeof(aerr));
  if (arc != 0) {
    pthread_mutex_unlock(&g_st.mu);
    audio_decoder_close(dec);
    fail_json(out, cap, arc == -2 ? "unsupported-sample-format" : "no-audio-device",
              aerr);
    return;
  }
  g_st.path = strdup(path);
  snprintf(g_st.artwork_path, sizeof(g_st.artwork_path), "%s", artwork_path);
  g_st.info = *info;
  g_st.dec = dec;
  g_st.pcm = pcm;
  g_st.playing = true;
  g_st.paused = false;
  g_st.ended = false;
  g_st.frames_written = 0;
  g_st.frames_played = 0;
  g_st.pause_frame = 0;
  g_st.error[0] = '\0';
  g_st.stop_requested = false;
  g_st.thread_running = true;
  if (pthread_create(&g_st.thread, NULL, playback_thread, NULL) != 0) {
    snd_pcm_close(pcm);
    audio_decoder_close(dec);
    free(g_st.path);
    g_st.path = NULL;
    g_st.dec = NULL;
    g_st.pcm = NULL;
    g_st.playing = false;
    g_st.thread_running = false;
    pthread_mutex_unlock(&g_st.mu);
    fail_json(out, cap, "decode-error", "cannot start playback thread");
    return;
  }
  log_line("play %s (%s, %u Hz, %u ch, %.1fs)", path, info->format,
           info->sample_rate, info->channels, info->duration_sec);
  {
    audio_format_info_t tap_info = *info;
    char tap_path[1024];
    snprintf(tap_path, sizeof(tap_path), "%s", path);
    pthread_mutex_unlock(&g_st.mu);
    tap_send(TAP_FLUSH, 0, NULL, 0);
    tap_send_format(&tap_info, tap_path);
    pthread_mutex_lock(&g_st.mu);
  }
  status_json_locked(out, cap);
  pthread_mutex_unlock(&g_st.mu);
}

static void cmd_pause(char *out, size_t cap) {
  pthread_mutex_lock(&g_st.mu);
  if (g_st.path == NULL || !g_st.playing) {
    pthread_mutex_unlock(&g_st.mu);
    fail_json(out, cap, "idle", "nothing is playing");
    return;
  }
  if (!g_st.paused) {
    g_st.pause_frame = g_st.frames_played;
    g_st.paused = true;
    pthread_cond_broadcast(&g_st.cond);
  }
  status_json_locked(out, cap);
  pthread_mutex_unlock(&g_st.mu);
  tap_send(TAP_PAUSED, 0, NULL, 0);
}

static void cmd_resume(char *out, size_t cap) {
  pthread_mutex_lock(&g_st.mu);
  if (g_st.path == NULL || !g_st.playing) {
    pthread_mutex_unlock(&g_st.mu);
    fail_json(out, cap, "idle", "nothing is playing");
    return;
  }
  if (g_st.paused) {
    g_st.paused = false;
    /* Re-base the pacing origin is handled by the playback thread
     * (it re-derives started_at from frames_written on wake). */
    pthread_cond_broadcast(&g_st.cond);
  }
  status_json_locked(out, cap);
  pthread_mutex_unlock(&g_st.mu);
  tap_send(TAP_RESUMED, 0, NULL, 0);
}

static void cmd_stop(char *out, size_t cap) {
  pthread_mutex_lock(&g_st.mu);
  stop_playback_locked();
  log_line("stop");
  status_json_locked(out, cap);
  pthread_mutex_unlock(&g_st.mu);
  tap_send(TAP_EOF, 0, NULL, 0);
}

static void cmd_output(const char *arg, char *out, size_t cap) {
  int mode;
  if (arg != NULL && strcmp(arg, "LOCAL") == 0)
    mode = 0;
  else if (arg != NULL && strcmp(arg, "CAST") == 0)
    mode = 1;
  else if (arg != NULL && strcmp(arg, "BOTH") == 0)
    mode = 2;
  else {
    fail_json(out, cap, "bad-argument", "OUTPUT requires LOCAL, CAST or BOTH");
    return;
  }
  pthread_mutex_lock(&g_st.mu);
  g_st.output_mode = mode;
  log_line("output %s", arg);
  status_json_locked(out, cap);
  pthread_mutex_unlock(&g_st.mu);
}

static void cmd_seek(const char *arg, char *out, size_t cap) {
  char *end = NULL;
  double seconds = strtod(arg ? arg : "", &end);
  if (arg == NULL || end == arg || *end != '\0' || !isfinite(seconds)) {
    fail_json(out, cap, "bad-argument", "SEEK requires a number of seconds");
    return;
  }
  pthread_mutex_lock(&g_st.mu);
  if (g_st.path == NULL || !g_st.playing) {
    pthread_mutex_unlock(&g_st.mu);
    fail_json(out, cap, "idle", "nothing is playing");
    return;
  }
  if (audio_decoder_is_stream_url(g_st.path) && g_st.info.duration_sec <= 0) {
    /* Live stream only: a finite URL body plays through the file
     * decoders (temp download) and seeks like any file. */
    pthread_mutex_unlock(&g_st.mu);
    fail_json(out, cap, "out-of-range", "a live stream cannot seek");
    return;
  }
  if (seconds < 0.0 || seconds > g_st.info.duration_sec) {
    char msg[128];
    snprintf(msg, sizeof(msg), "seek %.3f is outside 0..%.3f", seconds,
             g_st.info.duration_sec);
    pthread_mutex_unlock(&g_st.mu);
    fail_json(out, cap, "out-of-range", msg);
    return;
  }
  uint64_t frame = (uint64_t)(seconds * (double)g_st.info.sample_rate);
  if (frame > g_st.info.total_frames)
    frame = g_st.info.total_frames;
  /* Seek = stop the thread FIRST (it owns decoder reads), then seek
   * the decoder, then reopen ALSA at the new frame. Reopening the
   * device guarantees a half-fed hardware buffer can never play
   * stale audio after the seek. */
  audio_decoder_t *dec = g_st.dec;
  snd_pcm_t *pcm = g_st.pcm;
  char *path = g_st.path;
  audio_format_info_t info = g_st.info;
  int volume = g_st.volume;
  bool was_paused = g_st.paused;
  g_st.generation++;
  if (g_st.thread_running) {
    g_st.stop_requested = true;
    pthread_cond_broadcast(&g_st.cond);
    pthread_t th = g_st.thread;
    pthread_mutex_unlock(&g_st.mu);
    pthread_join(th, NULL);
    pthread_mutex_lock(&g_st.mu);
    g_st.thread_running = false;
    g_st.stop_requested = false;
  }
  if (audio_decoder_seek(dec, frame) != 0) {
    /* The decoder never moved: restart playback where it was instead
     * of leaving a dead thread behind a "playing" status. The old
     * ALSA handle is still open and valid, so only the thread restarts. */
    g_st.thread_running = true;
    g_st.stop_requested = false;
    if (pthread_create(&g_st.thread, NULL, playback_thread, NULL) != 0) {
      g_st.thread_running = false;
      g_st.playing = false;
      pthread_mutex_unlock(&g_st.mu);
      fail_json(out, cap, "decode-error", "cannot restart playback thread");
      return;
    }
    pthread_mutex_unlock(&g_st.mu);
    fail_json(out, cap, "decode-error", "decoder cannot seek to that position");
    return;
  }
  if (pcm != NULL) {
    snd_pcm_drop(pcm);
    snd_pcm_close(pcm);
  }
  char aerr[256];
  snd_pcm_t *new_pcm = NULL;
  int arc = g_st.output_mode == 1 ? 0 : alsa_open(&new_pcm, &info, aerr, sizeof(aerr));
  if (arc != 0) {
    /* Decoder is seeked; keep the track loaded but stopped so a
     * later PLAY is clean. */
    g_st.pcm = NULL;
    g_st.playing = false;
    pthread_mutex_unlock(&g_st.mu);
    fail_json(out, cap, arc == -2 ? "unsupported-sample-format" : "no-audio-device",
              aerr);
    return;
  }
  g_st.pcm = new_pcm;
  g_st.frames_written = frame;
  g_st.frames_played = frame;
  g_st.pause_frame = frame;
  g_st.ended = false;
  g_st.playing = true;
  g_st.paused = was_paused;
  g_st.thread_running = true;
  g_st.stop_requested = false;
  if (pthread_create(&g_st.thread, NULL, playback_thread, NULL) != 0) {
    g_st.playing = false;
    g_st.thread_running = false;
    pthread_mutex_unlock(&g_st.mu);
    fail_json(out, cap, "decode-error", "cannot restart playback thread");
    return;
  }
  (void)volume;
  log_line("seek %.3fs", seconds);
  {
    char tap_path[1024];
    snprintf(tap_path, sizeof(tap_path), "%s", path ? path : "");
    pthread_mutex_unlock(&g_st.mu);
    tap_send(TAP_FLUSH, frame, NULL, 0);
    tap_send_format(&info, tap_path);
    pthread_mutex_lock(&g_st.mu);
  }
  status_json_locked(out, cap);
  pthread_mutex_unlock(&g_st.mu);
}

/* Mixer section, below: the hardware Master setter the MIXERVOLUME
 * verb drives. */
static int set_hardware_master_volume(int percent);

static void cmd_volume(const char *arg, char *out, size_t cap) {
  char *end = NULL;
  double v = strtod(arg ? arg : "", &end);
  if (arg == NULL || end == arg || *end != '\0' || !isfinite(v)) {
    fail_json(out, cap, "bad-argument", "VOLUME requires a number 0..100");
    return;
  }
  /* Clamp, amixer-style: out-of-range volume is a user slip, not an
   * error — but it never crashes anything and the reply reports the
   * value actually applied. */
  int clamped = (int)v;
  if (clamped < 0)
    clamped = 0;
  if (clamped > 100)
    clamped = 100;
  pthread_mutex_lock(&g_st.mu);
  g_st.volume = clamped;
  status_json_locked(out, cap);
  pthread_mutex_unlock(&g_st.mu);
}

/* MIXERVOLUME — the one system volume. Unlike VOLUME (audiod's
 * software level, which only scales what audiod itself plays), this
 * sets the hardware Master level, so it scales Music AND Chromium
 * (which bypasses audiod and writes ALSA directly). Same parse +
 * clamp shape as cmd_volume; the reply is the status line, whose
 * mixerVolume is the level actually applied. */
static void cmd_mixervolume(const char *arg, char *out, size_t cap) {
  char *end = NULL;
  double v = strtod(arg ? arg : "", &end);
  if (arg == NULL || end == arg || *end != '\0' || !isfinite(v)) {
    fail_json(out, cap, "bad-argument", "MIXERVOLUME requires a number 0..100");
    return;
  }
  int clamped = (int)v;
  if (clamped < 0)
    clamped = 0;
  if (clamped > 100)
    clamped = 100;
  pthread_mutex_lock(&g_st.mu);
  bool available = g_st.device_available;
  pthread_mutex_unlock(&g_st.mu);
  if (!available || g_card < 0) {
    fail_json(out, cap, "no-audio-device",
              "no hardware mixer: audio device unavailable");
    return;
  }
  if (set_hardware_master_volume(clamped) != 0) {
    fail_json(out, cap, "no-audio-device", "hardware Master element unavailable");
    return;
  }
  pthread_mutex_lock(&g_st.mu);
  g_st.mixer_volume = clamped;
  status_json_locked(out, cap);
  pthread_mutex_unlock(&g_st.mu);
}

static int cmp_track(const void *a, const void *b) {
  const char *sa = (const char *)a;
  const char *sb = (const char *)b;
  return strcmp(sa, sb);
}

/* Recursively collect audio files under `dir` into `paths` (full paths,
 * bounded by MAX_SCAN_TRACKS). Returns 0 when `dir` opened, -1 when it
 * did not (only the top-level caller cares — an unreadable subdirectory
 * is skipped, never fatal). Skips dotfiles/dotdirs, symlinks (never
 * followed — a symlinked dir could loop), and non-regular files, and
 * stops recursing past MAX_SCAN_DEPTH. */
static int scan_dir_recursive(const char *dir, int depth,
                              char (*paths)[1024], size_t *count) {
  DIR *d = opendir(dir);
  if (d == NULL)
    return -1;
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (ent->d_name[0] == '.')
      continue;
    if (*count >= MAX_SCAN_TRACKS)
      break;
    char full[1024];
    snprintf(full, sizeof(full), "%s/%s", dir, ent->d_name);
    struct stat st;
    if (lstat(full, &st) != 0)
      continue;
    if (S_ISLNK(st.st_mode))
      continue; /* never follow a symlink */
    if (S_ISDIR(st.st_mode)) {
      if (depth < MAX_SCAN_DEPTH)
        scan_dir_recursive(full, depth + 1, paths, count);
      continue;
    }
    if (!S_ISREG(st.st_mode))
      continue;
    if (!audio_decoder_is_audio_path(ent->d_name))
      continue;
    snprintf(paths[*count], sizeof(paths[*count]), "%s", full);
    (*count)++;
  }
  closedir(d);
  return 0;
}

static void cmd_scan(const char *dir_arg, char *out, size_t cap) {
  const char *dir = (dir_arg != NULL && dir_arg[0] != '\0') ? dir_arg : DEFAULT_SCAN_DIR;
  /* Collect full paths first (bounded), sort, then probe — so the reply
   * order is stable and one bad file cannot reorder the library. The
   * scan is recursive: a track in /data/Music, /data/Desktop or any
   * subfolder is found, not just the top level of /data. */
  char (*paths)[1024] = calloc(MAX_SCAN_TRACKS, sizeof(*paths));
  if (paths == NULL) {
    fail_json(out, cap, "decode-error", "out of memory");
    return;
  }
  size_t count = 0;
  if (scan_dir_recursive(dir, 0, paths, &count) != 0) {
    free(paths);
    char msg[256];
    snprintf(msg, sizeof(msg), "cannot list %s: %s", dir, strerror(errno));
    fail_json(out, cap, "not-found", msg);
    return;
  }
  qsort(paths, count, sizeof(*paths), cmp_track);

  size_t used = 0;
  used += (size_t)snprintf(out + used, cap - used, "{\"ok\":true,\"tracks\":[");
  bool first = true;
  for (size_t i = 0; i < count; i++) {
    /* paths[i] is already a full path (the scan is recursive). */
    const char *full = paths[i];
    struct stat st;
    if (stat(full, &st) != 0 || !S_ISREG(st.st_mode))
      continue;
    audio_format_info_t info;
    char err[128];
    if (audio_decoder_probe(full, &info, err, sizeof(err)) != 0)
      continue; /* undecodable file: skipped, never fails the scan */
    /* Title from the file name (basename only — the path stays in the
     * track's path/id); "Artist - Title" splits like the host's media
     * scan does. Metadata tags are a follow-up. */
    const char *base_name = strrchr(full, '/');
    base_name = (base_name != NULL) ? base_name + 1 : full;
    char base[512];
    snprintf(base, sizeof(base), "%s", base_name);
    char *dot = strrchr(base, '.');
    if (dot != NULL)
      *dot = '\0';
    char title[512], artist[512];
    snprintf(artist, sizeof(artist), "Unknown Artist");
    snprintf(title, sizeof(title), "%s", base);
    char *sep = strstr(base, " - ");
    if (sep != NULL) {
      *sep = '\0';
      if (base[0] != '\0')
        snprintf(artist, sizeof(artist), "%s", base);
      if (sep[3] != '\0')
        snprintf(title, sizeof(title), "%s", sep + 3);
    }
    char artwork_path[1024];
    artwork_for(full, artwork_path, sizeof(artwork_path));
    char path_esc[1024], title_esc[512], artist_esc[512], art_esc[1024];
    json_escape_into(path_esc, sizeof(path_esc), full);
    json_escape_into(title_esc, sizeof(title_esc), title);
    json_escape_into(artist_esc, sizeof(artist_esc), artist);
    json_escape_into(art_esc, sizeof(art_esc), artwork_path);
    if (!first)
      used += (size_t)snprintf(out + used, cap - used, ",");
    first = false;
    used += (size_t)snprintf(
        out + used, cap - used,
        "{\"id\":\"%s\",\"title\":\"%s\",\"artist\":\"%s\",\"album\":\"Local Library\","
        "\"durationSec\":%.3f,\"path\":\"%s\",\"format\":\"%s\","
        "\"artworkPath\":\"%s\"}",
        path_esc, title_esc, artist_esc, info.duration_sec, path_esc, info.format,
        art_esc);
    if (used >= cap - 256)
      break; /* reply buffer guard: truncate the list, never overflow */
  }
  free(paths);
  snprintf(out + used, cap - used, "]}\n");
}

/* ROUTE — output routing (see the protocol comment). The address
 * is validated as a MAC here too: it lands in an ALSA device
 * string, so nothing but hex octets may pass. */
static void cmd_route(const char *arg, char *out, size_t cap) {
  if (arg != NULL && strcmp(arg, "default") == 0) {
    pthread_mutex_lock(&g_route_mu);
    g_route_bluetooth_addr[0] = '\0';
    pthread_mutex_unlock(&g_route_mu);
    log_line("route: output -> default (%s)", g_device);
    cmd_status(out, cap);
    return;
  }
  if (arg != NULL && strncmp(arg, "bluetooth ", 10) == 0) {
    const char *addr = arg + 10;
    bool valid = strlen(addr) == 17;
    for (int i = 0; valid && i < 17; i++) {
      if (i % 3 == 2)
        valid = addr[i] == ':';
      else
        valid = (addr[i] >= '0' && addr[i] <= '9') ||
                (addr[i] >= 'a' && addr[i] <= 'f') ||
                (addr[i] >= 'A' && addr[i] <= 'F');
    }
    if (!valid) {
      fail_json(out, cap, "bad-argument",
                "ROUTE bluetooth requires a MAC address");
      return;
    }
    pthread_mutex_lock(&g_route_mu);
    snprintf(g_route_bluetooth_addr, sizeof(g_route_bluetooth_addr), "%s",
             addr);
    pthread_mutex_unlock(&g_route_mu);
    log_line("route: output -> bluetooth %s (A2DP via bluealsa)", addr);
    cmd_status(out, cap);
    return;
  }
  fail_json(out, cap, "bad-argument",
            "ROUTE requires: default | bluetooth <addr>");
}


/* ------------------------------------------------------------------ */
/* DJ engine (Sevyn Radio live DJ)                                */
/*                                                                     */
/* Two decks (A/B) decoded fully into RAM at 48 kHz stereo s16 (cap   */
/* 15 minutes per deck — cue/pitch/scratch/rewind need random         */
/* access; a longer track is refused honestly, never truncated).     */
/* A 10 ms mix thread renders deck -> channel volume -> 3-band EQ ->  */
/* filter -> crossfader, plus one assignable FX unit (echo / reverb / */
/* flanger, wet return added post-crossfader so tails survive a cut)  */
/* and synth dubplate pads, to the ALSA master and/or the broadcast   */
/* PCM chunk poster. DJ takes over the output: a successful DJLOAD    */
/* stops normal PLAY playback, and PLAY stops the DJ engine (decks    */
/* stay loaded). If ALSA cannot open, the engine still renders for    */
/* broadcast and DJSTATUS says so (masterAvailable:false + error) —   */
/* never silent success.                                              */
/* ------------------------------------------------------------------ */

#define DJ_RATE 48000
#define DJ_BLOCK_FRAMES 480 /* 10 ms */
#define DJ_MAX_FRAMES (15u * 60u * DJ_RATE)
#define DJ_BC_CHUNK_FRAMES 12000 /* 250 ms of 48 kHz stereo s16 */
#define DJ_BC_QUEUE_MAX 16
#define DJ_ECHO_MAX_FRAMES (2 * DJ_RATE)
#define DJ_PEAKS 240    /* waveform buckets per deck (DJWAVE) */
#define DJ_HOT_CUES 8   /* hot-cue pads per deck */

typedef struct {
  double b0, b1, b2, a1, a2;
  double x1, x2, y1, y2;
} dj_biquad_t;

static double dj_biquad_run(dj_biquad_t *q, double x) {
  double y = q->b0 * x + q->b1 * q->x1 + q->b2 * q->x2 - q->a1 * q->y1 -
             q->a2 * q->y2;
  q->x2 = q->x1;
  q->x1 = x;
  q->y2 = q->y1;
  q->y1 = y;
  return y;
}

static void dj_biquad_clear_state(dj_biquad_t *q) {
  q->x1 = q->x2 = q->y1 = q->y2 = 0;
}

/* RBJ shelf (low/high) and peaking coefficients. */
static void dj_biquad_shelf(dj_biquad_t *q, double freq, double gain_db,
                            bool high) {
  double a = pow(10.0, gain_db / 40.0);
  double w = 2.0 * M_PI * freq / DJ_RATE;
  double cw = cos(w), sw = sin(w);
  double alpha = sw / 2.0 * sqrt(2.0);
  double sq = 2.0 * sqrt(a) * alpha;
  double b0, b1, b2, a0, a1, a2;
  if (!high) {
    b0 = a * ((a + 1) - (a - 1) * cw + sq);
    b1 = 2 * a * ((a - 1) - (a + 1) * cw);
    b2 = a * ((a + 1) - (a - 1) * cw - sq);
    a0 = (a + 1) + (a - 1) * cw + sq;
    a1 = -2 * ((a - 1) + (a + 1) * cw);
    a2 = (a + 1) + (a - 1) * cw - sq;
  } else {
    b0 = a * ((a + 1) + (a - 1) * cw + sq);
    b1 = -2 * a * ((a - 1) + (a + 1) * cw);
    b2 = a * ((a + 1) + (a - 1) * cw - sq);
    a0 = (a + 1) - (a - 1) * cw + sq;
    a1 = 2 * ((a - 1) - (a + 1) * cw);
    a2 = (a + 1) - (a - 1) * cw - sq;
  }
  q->b0 = b0 / a0; q->b1 = b1 / a0; q->b2 = b2 / a0;
  q->a1 = a1 / a0; q->a2 = a2 / a0;
}

static void dj_biquad_peaking(dj_biquad_t *q, double freq, double gain_db) {
  double a = pow(10.0, gain_db / 40.0);
  double w = 2.0 * M_PI * freq / DJ_RATE;
  double cw = cos(w), sw = sin(w);
  double alpha = sw / (2.0 * 0.9);
  double a0 = 1 + alpha / a;
  q->b0 = (1 + alpha * a) / a0;
  q->b1 = (-2 * cw) / a0;
  q->b2 = (1 - alpha * a) / a0;
  q->a1 = (-2 * cw) / a0;
  q->a2 = (1 - alpha / a) / a0;
}

static void dj_biquad_lp_hp(dj_biquad_t *q, double freq, bool highpass) {
  if (freq < 20.0) freq = 20.0;
  if (freq > 20000.0) freq = 20000.0;
  double w = 2.0 * M_PI * freq / DJ_RATE;
  double cw = cos(w), sw = sin(w);
  double alpha = sw / (2.0 * 0.7071);
  double a0 = 1 + alpha;
  if (!highpass) {
    q->b0 = ((1 - cw) / 2) / a0;
    q->b1 = (1 - cw) / a0;
    q->b2 = ((1 - cw) / 2) / a0;
  } else {
    q->b0 = ((1 + cw) / 2) / a0;
    q->b1 = (-(1 + cw)) / a0;
    q->b2 = ((1 + cw) / 2) / a0;
  }
  q->a1 = (-2 * cw) / a0;
  q->a2 = (1 - alpha) / a0;
}

#define DJ_SAMPLER_SLOTS 8
#define DJ_AUTO_QUEUE_MAX 64
#define DJ_HISTORY_MAX 100
#define DJ_OLA_FRAMES 16384 /* granular (key-lock) output ring/deck */
#define DJ_MIC_RING_FRAMES (2 * DJ_RATE)

typedef struct {
  bool loaded;
  bool playing;
  bool ended;
  char *path; /* owned */
  char format[8];
  int16_t *pcm; /* owned, stereo s16 at DJ_RATE */
  uint64_t frames;
  double pos; /* frames */
  double cue; /* frames */
  double pitch_pct; /* -50..50 */
  int channel;      /* 0..100 */
  double eq_db[3];  /* low, mid, high */
  dj_biquad_t eq[3][2];
  int filter; /* -100..100, 0 off, <0 lowpass, >0 highpass */
  dj_biquad_t filt[2];
  double rewind_t;  /* seconds remaining, 0 = inactive */
  double scratch_t;
  bool was_playing; /* transport state to restore after rewind/scratch */
  /* Load-time analysis (dj_analyze_track): tempo estimate + beat
   * grid + waveform peaks + musical key. bpm 0 = no confident tempo
   * (sync/loop refuse); peaks are 0..100 per bucket across the whole
   * track. key_root -1 = no confident key. */
  double bpm;
  double bpm_confidence; /* 0..1 */
  double beat_offset_sec;
  bool grid_manual; /* user-edited grid (DJBEATGRID), persisted */
  uint8_t peaks[DJ_PEAKS];
  int key_root;      /* 0=C .. 11=B, -1 unknown */
  int key_mode;      /* 0 major, 1 minor */
  double key_confidence; /* 0..1 */
  bool key_manual;   /* user-set key (DJKEY), persisted */
  double hot_cues[DJ_HOT_CUES]; /* frames, -1 = unset */
  bool loop_active;
  double loop_beats;
  double loop_start; /* frames */
  double loop_end;   /* frames */
  double loop_in;    /* manual loop-in point, -1 = unset */
  /* Performance state */
  bool keylock;       /* tempo changes hold pitch (granular) */
  int key_shift;      /* semitones -12..12, pitch-only shift */
  bool reverse;       /* playing backwards at tempo rate */
  bool quantize;      /* cue/hot-cue/loop snap to the beat grid */
  bool slip;          /* slip mode armed */
  bool slip_active;   /* diverted; slip_pos is where we'd have been */
  double slip_pos;    /* frames, advances while diverted */
  double nudge_pct;   /* temporary tempo bend, percent */
  double nudge_t;     /* seconds remaining */
  double jog_rate;    /* temporary extra rate from a jog throw */
  double jog_t;       /* seconds remaining */
  double auto_gain;   /* automix crossfade gain, 1 = full */
  double peak;        /* decaying per-deck meter, 0..1+ */
  double rms;         /* decaying per-deck RMS */
  bool persisted;     /* a saved per-track entry was restored */
  /* Granular time/pitch (WSOLA-ish) state: windowed grains read at
   * the pitch factor, grain starts advance at the tempo rate, each
   * start correlation-searched against the natural continuation. */
  float *ola;         /* stereo ring, DJ_OLA_FRAMES */
  uint64_t ola_r;     /* absolute read counter */
  uint64_t ola_w;     /* absolute write counter */
  double grain_pos;   /* next grain start, source frames */
  double grain_prev;  /* previous grain start (correlation target) */
  bool grain_primed;
} dj_deck_t;

typedef struct {
  int type; /* 0 airhorn, 1 siren, 2 shot */
  double t;
  double phase;
} dj_pad_voice_t;

typedef struct dj_bc_chunk {
  struct dj_bc_chunk *next;
  uint64_t seq;
  int16_t pcm[DJ_BC_CHUNK_FRAMES * 2];
} dj_bc_chunk_t;

/* One FX unit. Two of these run (fx + fx2), each with its own
 * type/assign/wet/param/beat-division. Send types (echo/reverb/
 * flanger) add wet to the dry mix; insert types (phaser/gate/crush)
 * replace the assigned decks' contribution with a wet/dry blend. */
typedef struct {
  int type; /* 0 off 1 echo 2 reverb 3 flanger 4 phaser 5 gate 6 crush */
  int assign; /* bit0 A, bit1 B */
  int wet;    /* 0..100 */
  double param;
  double feedback;
  double beat_div; /* 0 = free param; else beats (0.125..4) */
  int tail_blocks;
  float *echo_buf; /* stereo ring, DJ_ECHO_MAX_FRAMES */
  size_t echo_idx;
  float *flange_buf; /* stereo ring, 1024 frames */
  size_t flange_idx;
  double flange_phase;
  float *comb_buf[2][4];
  size_t comb_len[2][4];
  size_t comb_idx[2][4];
  double comb_lp[2][4];
  float *ap_buf[2][2];
  size_t ap_len[2][2];
  size_t ap_idx[2][2];
  /* Phaser: 4 first-order allpass stages per channel + LFO. */
  double ph_x[2][4], ph_y[2][4];
  double ph_phase;
  /* Gate: smoothed chop envelope + free-run phase. */
  double gate_env;
  double gate_phase;
  /* Crush: sample-and-hold decimation state. */
  double crush_hold[2];
  int crush_count;
} dj_fx_unit_t;

typedef struct {
  bool loaded;
  bool playing;
  bool loop;
  char *path; /* owned */
  int16_t *pcm; /* owned, stereo s16 at DJ_RATE */
  uint64_t frames;
  double pos;
  int gain; /* 0..150 */
} dj_sampler_slot_t;

typedef struct {
  char *path; /* owned */
  /* Owned auth token for URL items (station tracks); sent as
   * Authorization: Bearer on preload, never logged or reported. */
  char *token;
  bool jingle;
} dj_auto_item_t;

typedef struct {
  char *path; /* owned */
  int deck;
  int64_t started_at; /* epoch seconds */
  double bpm;
  int key_root;
  int key_mode;
} dj_history_entry_t;

typedef struct {
  pthread_mutex_t mu;
  pthread_cond_t cond;    /* wakes the mix thread on any DJ change */
  pthread_cond_t bc_cond; /* wakes the broadcast sender */
  bool inited;
  dj_deck_t deck[2];
  int xfader;       /* -100 (A) .. 100 (B) */
  bool xfader_sharp;
  int master;       /* 0..100 */
  double peak;      /* 0..1 decaying master peak */
  double rms;       /* decaying master RMS */
  double monitor_peak;
  char error[256];  /* last engine error (e.g. ALSA open), "" clean */
  bool master_available;
  dj_fx_unit_t fx[2];
  /* Pads */
  dj_pad_voice_t pads[8];
  uint32_t noise_state;
  double bus_fade;     /* 1 normal; echo-out ramps to 0 */
  double bus_fade_t;   /* seconds remaining of echo-out fade */
  /* Mic talkover channel */
  bool mic_on;
  int mic_level;       /* 0..150 */
  int mic_duck;        /* 0..100, percent the music ducks */
  bool mic_talkover;   /* ducking armed */
  double mic_env;      /* envelope follower */
  double duck_gain;    /* current music gain under ducking, 0..1 */
  double mic_peak;
  float *mic_ring;     /* mono ring, DJ_MIC_RING_FRAMES */
  uint64_t mic_ring_r, mic_ring_w;
  bool mic_primed;
  uint64_t mic_frames;   /* frames consumed by the mix */
  uint64_t mic_underruns;
  dj_biquad_t mic_hp;    /* 80 Hz rumble cut */
  char mic_error[256];
  /* Master dynamics */
  bool limiter_on;
  double limiter_ceiling_db; /* -12..0 */
  double limiter_gain;       /* current gain, linear */
  bool comp_on;
  double comp_threshold_db;
  double comp_ratio;
  double comp_env;
  double comp_gain_db; /* current gain reduction (<=0) */
  bool agc_on;
  double agc_target_db;
  double agc_gain_db;
  double agc_rms;
  /* PFL: monitor (ALSA) bus solos a deck pre-crossfader while the
   * mix bus (broadcast/record) keeps the full mix. -1 = off. */
  int pfl_deck;
  /* Sampler / cart pads */
  dj_sampler_slot_t sampler[DJ_SAMPLER_SLOTS];
  /* Mix recording (stereo WAV of the mix bus) */
  bool rec_active;
  FILE *rec_fp;
  char rec_path[1024];
  uint64_t rec_frames;
  char rec_error[256];
  /* Set history */
  dj_history_entry_t history[DJ_HISTORY_MAX];
  int history_len;
  /* Automix */
  bool auto_on;
  int auto_mode; /* 0 crossfade, 1 fade, 2 cut */
  double auto_crossfade_sec;
  double auto_fade_sec;
  char auto_state[16]; /* off|idle|loading|playing|transition|error */
  char auto_error[256];
  int auto_current;    /* deck index or -1 */
  int auto_next;       /* deck holding the preloaded next, or -1 */
  dj_auto_item_t auto_queue[DJ_AUTO_QUEUE_MAX];
  int auto_queue_len;
  char *auto_jingle_path; /* owned, NULL = none */
  int auto_jingle_every;  /* insert after every N tracks, 0 = never */
  int auto_tracks_played;
  int auto_since_jingle;
  bool auto_current_is_jingle;
  bool auto_next_is_jingle;
  double auto_trans_t;    /* seconds remaining in a transition */
  double auto_trans_total;
  bool auto_worker_running;
  bool auto_worker_joinable;
  bool auto_worker_stop;
  bool auto_skip;         /* DJAUTOMIX next requested */
  pthread_t auto_thread;
  char persist_error[256];
  /* Mix thread */
  bool thread_running;
  bool thread_joinable;
  pthread_t thread;
  /* Broadcast */
  bool bc_active;
  char bc_url[1024];
  char bc_session[128];
  char bc_token[512]; /* never logged, never in status */
  char bc_state[16];  /* off|connecting|live|error */
  char bc_error[256];
  uint64_t bc_seq;
  uint64_t bc_chunks_sent;
  uint64_t bc_drops;
  uint64_t bc_errors;
  dj_bc_chunk_t *bc_head;
  dj_bc_chunk_t *bc_tail;
  int bc_queue_len;
  int16_t bc_acc[DJ_BC_CHUNK_FRAMES * 2];
  size_t bc_acc_frames;
  bool bc_sender_running;
  bool bc_sender_joinable;
  bool bc_sender_stop;
  pthread_t bc_thread;
} dj_state_t;

static dj_state_t g_dj;

static void dj_deck_defaults(dj_deck_t *d) {
  d->pitch_pct = 0;
  d->channel = 100;
  d->eq_db[0] = d->eq_db[1] = d->eq_db[2] = 0;
  d->filter = 0;
  d->key_root = -1;
  d->loop_in = -1;
  d->auto_gain = 1.0;
  for (int i = 0; i < DJ_HOT_CUES; i++)
    d->hot_cues[i] = -1;
}

/* Clear everything that belongs to the loaded track (analysis, hot
 * cues, loop) — on load and unload. Mixer settings (pitch/channel/
 * EQ/filter/keylock/quantize/slip) survive a load, like a real deck. */
static void dj_deck_clear_track_locked(dj_deck_t *d) {
  d->bpm = 0;
  d->bpm_confidence = 0;
  d->beat_offset_sec = 0;
  d->grid_manual = false;
  memset(d->peaks, 0, sizeof(d->peaks));
  d->key_root = -1;
  d->key_mode = 0;
  d->key_confidence = 0;
  d->key_manual = false;
  d->key_shift = 0;
  for (int i = 0; i < DJ_HOT_CUES; i++)
    d->hot_cues[i] = -1;
  d->loop_active = false;
  d->loop_beats = 0;
  d->loop_start = 0;
  d->loop_end = 0;
  d->loop_in = -1;
  d->reverse = false;
  d->slip_active = false;
  d->nudge_t = 0;
  d->jog_t = 0;
  d->persisted = false;
  d->grain_primed = false;
  d->ola_r = d->ola_w = 0;
  if (d->ola)
    memset(d->ola, 0, DJ_OLA_FRAMES * 2 * sizeof(float));
}

/* A seek/jump landing outside an active loop exits the loop (the
 * playhead is no longer inside it; wrapping from outside would yank
 * it back). Must hold g_dj.mu. */
static void dj_loop_exit_if_outside_locked(dj_deck_t *d, double pos) {
  if (d->loop_active && (pos < d->loop_start || pos >= d->loop_end)) {
    d->loop_active = false;
    d->loop_beats = 0;
  }
}

/* Snap a position to the nearest beat when quantize is on and a grid
 * exists; identity otherwise. Must hold g_dj.mu. */
static double dj_quantize_pos_locked(dj_deck_t *d, double pos) {
  if (!d->quantize || d->bpm <= 0)
    return pos;
  double beat = 60.0 / d->bpm * DJ_RATE;
  double origin = d->beat_offset_sec * DJ_RATE;
  double snapped = origin + round((pos - origin) / beat) * beat;
  if (snapped < 0)
    snapped = 0;
  if (d->frames && snapped > (double)d->frames)
    snapped = (double)d->frames;
  return snapped;
}

/* Slip: a jump while slip is armed remembers where playback would
 * have been; slip_pos then advances in the background until return. */
static void dj_slip_capture_locked(dj_deck_t *d) {
  if (d->slip && !d->slip_active) {
    d->slip_active = true;
    d->slip_pos = d->pos;
  }
}

static void dj_deck_coeffs(dj_deck_t *d) {
  for (int ch = 0; ch < 2; ch++) {
    dj_biquad_shelf(&d->eq[0][ch], 200.0, d->eq_db[0], false);
    dj_biquad_peaking(&d->eq[1][ch], 1000.0, d->eq_db[1]);
    dj_biquad_shelf(&d->eq[2][ch], 4000.0, d->eq_db[2], true);
    if (d->filter < 0) {
      double f = 20000.0 * pow(100.0 / 20000.0, -d->filter / 100.0);
      dj_biquad_lp_hp(&d->filt[ch], f, false);
    } else if (d->filter > 0) {
      double f = 20.0 * pow(8000.0 / 20.0, d->filter / 100.0);
      dj_biquad_lp_hp(&d->filt[ch], f, true);
    }
  }
}

static void dj_fx_unit_init(dj_fx_unit_t *u, int seed) {
  u->assign = 3;
  u->wet = 50;
  u->param = 375;
  u->feedback = 0.45;
  u->echo_buf = calloc((size_t)DJ_ECHO_MAX_FRAMES * 2, sizeof(float));
  u->flange_buf = calloc(1024 * 2, sizeof(float));
  static const size_t comb_base[4] = {1557, 1617, 1491, 1422};
  static const size_t ap_base[2] = {225, 556};
  for (int ch = 0; ch < 2; ch++) {
    for (int i = 0; i < 4; i++) {
      size_t len = (comb_base[i] + (ch ? 23 : 0) + (size_t)seed * 31) *
                   DJ_RATE / 44100;
      u->comb_len[ch][i] = len;
      u->comb_buf[ch][i] = calloc(len, sizeof(float));
    }
    for (int i = 0; i < 2; i++) {
      size_t len = (ap_base[i] + (ch ? 17 : 0) + (size_t)seed * 13) *
                   DJ_RATE / 44100;
      u->ap_len[ch][i] = len;
      u->ap_buf[ch][i] = calloc(len, sizeof(float));
    }
  }
}

static void dj_init(void) {
  memset(&g_dj, 0, sizeof(g_dj));
  pthread_mutex_init(&g_dj.mu, NULL);
  pthread_condattr_t attr;
  pthread_condattr_init(&attr);
  pthread_condattr_setclock(&attr, CLOCK_MONOTONIC);
  pthread_cond_init(&g_dj.cond, &attr);
  pthread_cond_init(&g_dj.bc_cond, &attr);
  pthread_condattr_destroy(&attr);
  g_dj.master = 100;
  g_dj.xfader = 0;
  g_dj.bus_fade = 1.0;
  g_dj.noise_state = 0x9e3779b9u;
  g_dj.mic_level = 100;
  g_dj.mic_duck = 70;
  g_dj.mic_talkover = true;
  g_dj.duck_gain = 1.0;
  g_dj.mic_ring = calloc(DJ_MIC_RING_FRAMES, sizeof(float));
  dj_biquad_lp_hp(&g_dj.mic_hp, 80.0, true);
  g_dj.limiter_on = true;
  g_dj.limiter_ceiling_db = -0.3;
  g_dj.limiter_gain = 1.0;
  g_dj.comp_threshold_db = -18;
  g_dj.comp_ratio = 3;
  g_dj.agc_target_db = -14;
  g_dj.pfl_deck = -1;
  g_dj.auto_current = -1;
  g_dj.auto_next = -1;
  g_dj.auto_crossfade_sec = 8;
  g_dj.auto_fade_sec = 4;
  snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "off");
  for (int i = 0; i < DJ_SAMPLER_SLOTS; i++)
    g_dj.sampler[i].gain = 100;
  snprintf(g_dj.bc_state, sizeof(g_dj.bc_state), "off");
  for (int i = 0; i < 2; i++) {
    dj_deck_defaults(&g_dj.deck[i]);
    dj_deck_coeffs(&g_dj.deck[i]);
    g_dj.deck[i].ola = calloc(DJ_OLA_FRAMES * 2, sizeof(float));
    dj_fx_unit_init(&g_dj.fx[i], i);
  }
  g_dj.inited = true;
}

static void dj_fx_unit_clear_locked(dj_fx_unit_t *u) {
  if (u->echo_buf)
    memset(u->echo_buf, 0, (size_t)DJ_ECHO_MAX_FRAMES * 2 * sizeof(float));
  if (u->flange_buf)
    memset(u->flange_buf, 0, 1024 * 2 * sizeof(float));
  for (int ch = 0; ch < 2; ch++) {
    for (int i = 0; i < 4; i++)
      if (u->comb_buf[ch][i])
        memset(u->comb_buf[ch][i], 0, u->comb_len[ch][i] * sizeof(float));
    for (int i = 0; i < 2; i++)
      if (u->ap_buf[ch][i])
        memset(u->ap_buf[ch][i], 0, u->ap_len[ch][i] * sizeof(float));
    for (int i = 0; i < 4; i++)
      u->ph_x[ch][i] = u->ph_y[ch][i] = 0;
    u->crush_hold[ch] = 0;
  }
  u->gate_env = 0;
  u->crush_count = 0;
  u->tail_blocks = 0;
}

/* Must hold g_dj.mu. */
static bool dj_any_active_locked(void) {
  for (int i = 0; i < 2; i++) {
    dj_deck_t *d = &g_dj.deck[i];
    if (d->playing || d->rewind_t > 0 || d->scratch_t > 0)
      return true;
  }
  for (int i = 0; i < 8; i++)
    if (g_dj.pads[i].t > 0)
      return true;
  for (int i = 0; i < DJ_SAMPLER_SLOTS; i++)
    if (g_dj.sampler[i].playing)
      return true;
  if (g_dj.bc_active || g_dj.bus_fade_t > 0 || g_dj.mic_on ||
      g_dj.rec_active || g_dj.auto_on)
    return true;
  if (g_dj.fx[0].tail_blocks > 0 || g_dj.fx[1].tail_blocks > 0)
    return true;
  return false;
}

static void *dj_mix_thread(void *arg);
static void *dj_bc_sender_thread(void *arg);

/* Must hold g_dj.mu. Starts the mix thread if needed, wakes it. */
static void dj_ensure_thread_locked(void) {
  if (!g_dj.thread_running) {
    if (g_dj.thread_joinable) {
      pthread_t old = g_dj.thread;
      g_dj.thread_joinable = false;
      pthread_mutex_unlock(&g_dj.mu);
      pthread_join(old, NULL);
      pthread_mutex_lock(&g_dj.mu);
      if (g_dj.thread_running) {
        pthread_cond_broadcast(&g_dj.cond);
        return;
      }
    }
    if (pthread_create(&g_dj.thread, NULL, dj_mix_thread, NULL) == 0) {
      g_dj.thread_running = true;
      g_dj.thread_joinable = true;
    } else {
      snprintf(g_dj.error, sizeof(g_dj.error), "cannot start DJ mix thread");
    }
  }
  pthread_cond_broadcast(&g_dj.cond);
}

static double dj_noise_locked(void) {
  uint32_t x = g_dj.noise_state;
  x ^= x << 13;
  x ^= x >> 17;
  x ^= x << 5;
  g_dj.noise_state = x;
  return ((double)(x >> 8) / 8388608.0) - 1.0;
}

/* DJ mic capture feed: called by the mic thread (holding g_live.mu)
 * with 10 ms mono chunks at the negotiated capture rate. Resamples
 * to DJ_RATE into the mix ring; drops oldest on overrun so talkover
 * latency stays bounded. */
static void dj_mic_push(const int16_t *mono, int frames, int rate) {
  if (!g_dj.inited || g_dj.mic_ring == NULL || rate <= 0)
    return;
  pthread_mutex_lock(&g_dj.mu);
  if (g_dj.mic_on) {
    double step = (double)rate / DJ_RATE;
    for (double p = 0; p + 1 < frames; p += step) {
      size_t idx = (size_t)p;
      double frac = p - (double)idx;
      double s = (mono[idx] + (mono[idx + 1] - mono[idx]) * frac) / 32768.0;
      g_dj.mic_ring[g_dj.mic_ring_w % DJ_MIC_RING_FRAMES] = (float)s;
      g_dj.mic_ring_w++;
      if (g_dj.mic_ring_w - g_dj.mic_ring_r > DJ_MIC_RING_FRAMES)
        g_dj.mic_ring_r = g_dj.mic_ring_w - DJ_MIC_RING_FRAMES;
    }
  }
  pthread_mutex_unlock(&g_dj.mu);
}

static double dj_deck_tempo_locked(dj_deck_t *d) {
  double tempo = 1.0 + d->pitch_pct / 100.0;
  if (d->nudge_t > 0)
    tempo *= 1.0 + d->nudge_pct / 100.0;
  if (d->jog_t > 0)
    tempo += d->jog_rate;
  if (tempo < 0.05)
    tempo = 0.05;
  return tempo;
}

static double dj_deck_sample_locked(dj_deck_t *d, double pos, int ch) {
  if (d->loop_active && d->loop_end > d->loop_start) {
    double len = d->loop_end - d->loop_start;
    if (pos >= d->loop_end || pos < d->loop_start)
      pos = d->loop_start + fmod(pos - d->loop_start, len);
    if (pos < d->loop_start)
      pos += len;
  }
  if (pos < 0 || pos >= (double)d->frames - 1)
    return 0;
  uint64_t idx = (uint64_t)pos;
  double frac = pos - (double)idx;
  double s0 = d->pcm[idx * 2 + ch] / 32768.0;
  double s1 = d->pcm[(idx + 1) * 2 + ch] / 32768.0;
  return s0 + (s1 - s0) * frac;
}

/* Granular time/pitch: 2048-frame Hann grains, 512 synthesis hop.
 * Grain starts advance at the tempo rate (duration), samples inside
 * a grain are read at the pitch factor (pitch) — the two are
 * independent, which is what key-lock and key-shift need. Each new
 * grain start is correlation-searched (WSOLA-style) around the
 * nominal start against the previous grain's natural continuation,
 * which keeps periodic material phase-coherent instead of phasery.
 * Must hold g_dj.mu. */
#define DJ_GRAIN_FRAMES 2048
#define DJ_GRAIN_HOP 512
static void dj_granular_fill_locked(dj_deck_t *d, double tempo,
                                    double pitch_factor) {
  if (!d->grain_primed) {
    memset(d->ola, 0, DJ_OLA_FRAMES * 2 * sizeof(float));
    d->ola_r = d->ola_w = 0;
    d->grain_pos = d->pos;
    d->grain_prev = d->pos;
    d->grain_primed = true;
  }
  while (d->ola_w - d->ola_r < DJ_BLOCK_FRAMES + DJ_GRAIN_HOP) {
    if (d->loop_active && d->loop_end > d->loop_start &&
        d->grain_pos >= d->loop_end) {
      double len = d->loop_end - d->loop_start;
      d->grain_pos = d->loop_start + fmod(d->grain_pos - d->loop_start, len);
    }
    double start = d->grain_pos;
    if (d->ola_w > 0 && d->pcm != NULL) {
      /* WSOLA search: best-correlating start within +-192 frames. */
      double target = d->grain_prev + DJ_GRAIN_HOP * pitch_factor;
      double best = -1e30;
      for (int off = -192; off <= 192; off += 4) {
        double cand = d->grain_pos + off;
        if (cand < 0 || cand + 256 >= (double)d->frames)
          continue;
        double corr = 0, e1 = 0, e2 = 0;
        for (int i = 0; i < 256; i += 2) {
          double a = dj_deck_sample_locked(d, cand + i * pitch_factor, 0) +
                     dj_deck_sample_locked(d, cand + i * pitch_factor, 1);
          double b = dj_deck_sample_locked(d, target + i * pitch_factor, 0) +
                     dj_deck_sample_locked(d, target + i * pitch_factor, 1);
          corr += a * b;
          e1 += a * a;
          e2 += b * b;
        }
        double score = corr / sqrt(e1 * e2 + 1e-12);
        if (score > best) {
          best = score;
          start = cand;
        }
      }
    }
    for (int i = 0; i < DJ_GRAIN_FRAMES; i++) {
      double win = 0.5 - 0.5 * cos(2.0 * M_PI * i / (DJ_GRAIN_FRAMES - 1));
      double src = start + i * pitch_factor;
      size_t slot = (size_t)((d->ola_w + (uint64_t)i) % DJ_OLA_FRAMES);
      for (int ch = 0; ch < 2; ch++)
        d->ola[slot * 2 + ch] +=
            (float)(dj_deck_sample_locked(d, src, ch) * win);
    }
    d->grain_prev = start;
    d->grain_pos = start + DJ_GRAIN_HOP * tempo;
    d->ola_w += DJ_GRAIN_HOP;
  }
}

/* Render one deck into out (stereo float, DJ_BLOCK_FRAMES), advancing
 * its position. Must hold g_dj.mu. */
static void dj_render_deck_locked(dj_deck_t *d, float *out) {
  memset(out, 0, DJ_BLOCK_FRAMES * 2 * sizeof(float));
  bool scratching = d->scratch_t > 0;
  bool rewinding = d->rewind_t > 0;
  if (!d->loaded || (!d->playing && !scratching && !rewinding)) {
    d->peak *= 0.95;
    d->rms *= 0.95;
    return;
  }
  double tempo = dj_deck_tempo_locked(d);
  double gain = d->channel / 100.0;
  bool granular = (d->keylock || d->key_shift != 0) && d->playing &&
                  !scratching && !rewinding && !d->reverse && d->ola;
  double block_peak = 0, block_sq = 0;
  if (granular) {
    double pitch_factor = pow(2.0, d->key_shift / 12.0) *
                          (d->keylock ? 1.0 : tempo);
    dj_granular_fill_locked(d, tempo, pitch_factor);
    for (int i = 0; i < DJ_BLOCK_FRAMES; i++) {
      if (d->pos >= (double)d->frames && !d->loop_active) {
        d->pos = (double)d->frames;
        d->playing = false;
        d->ended = true;
        d->grain_primed = false;
        break;
      }
      size_t slot = (size_t)(d->ola_r % DJ_OLA_FRAMES);
      for (int ch = 0; ch < 2; ch++) {
        double s = d->ola[slot * 2 + ch] * gain;
        d->ola[slot * 2 + ch] = 0;
        for (int band = 0; band < 3; band++)
          s = dj_biquad_run(&d->eq[band][ch], s);
        if (d->filter != 0)
          s = dj_biquad_run(&d->filt[ch], s);
        out[i * 2 + ch] = (float)s;
        if (fabs(s) > block_peak) block_peak = fabs(s);
        block_sq += s * s;
      }
      d->ola_r++;
      d->pos += tempo;
      if (d->loop_active && d->pos >= d->loop_end &&
          d->loop_end > d->loop_start) {
        double len = d->loop_end - d->loop_start;
        d->pos = d->loop_start + fmod(d->pos - d->loop_start, len);
      }
      if (d->slip_active)
        d->slip_pos += tempo;
    }
  } else {
    d->grain_primed = false;
    double base_rate = d->reverse ? -tempo : tempo;
    for (int i = 0; i < DJ_BLOCK_FRAMES; i++) {
      double rate = base_rate;
      if (rewinding) {
        double elapsed = 0.7 - d->rewind_t;
        rate = -(1.0 + 4.0 * elapsed); /* spin back faster and faster */
      } else if (scratching) {
        double elapsed = 1.0 - d->scratch_t;
        rate = cos(2.0 * M_PI * 5.5 * elapsed) * 2.4;
      }
      /* Beat loop: wrap at the loop end, preserving the overshoot so
       * the grid stays sample-true across wraps. Rewind/scratch/
       * reverse own the playhead while they run, so they skip it. */
      if (d->loop_active && !rewinding && !scratching && rate > 0 &&
          d->pos >= d->loop_end && d->loop_end > d->loop_start) {
        double len = d->loop_end - d->loop_start;
        d->pos = d->loop_start + fmod(d->pos - d->loop_start, len);
      }
      if (d->pos < 0)
        d->pos = 0;
      if (d->pos >= (double)d->frames - 1) {
        if (rate > 0) {
          d->pos = (double)d->frames;
          d->playing = false;
          d->ended = true;
          d->rewind_t = 0;
          d->scratch_t = 0;
          break;
        }
        d->pos = (double)d->frames - 2;
      }
      if (d->reverse && d->pos <= 0 && rate < 0 && !rewinding &&
          !scratching) {
        d->pos = 0;
        d->playing = false;
        d->reverse = false;
        break;
      }
      uint64_t idx = (uint64_t)d->pos;
      double frac = d->pos - (double)idx;
      for (int ch = 0; ch < 2; ch++) {
        double s0 = d->pcm[idx * 2 + ch] / 32768.0;
        double s1 = d->pcm[(idx + 1) * 2 + ch] / 32768.0;
        double s = (s0 + (s1 - s0) * frac) * gain;
        for (int band = 0; band < 3; band++)
          s = dj_biquad_run(&d->eq[band][ch], s);
        if (d->filter != 0)
          s = dj_biquad_run(&d->filt[ch], s);
        out[i * 2 + ch] = (float)s;
        if (fabs(s) > block_peak) block_peak = fabs(s);
        block_sq += s * s;
      }
      d->pos += rate;
      if (d->slip_active && d->playing)
        d->slip_pos += tempo; /* where we'd have been, always forward */
      if (rewinding) {
        d->rewind_t -= 1.0 / DJ_RATE;
        if (d->rewind_t <= 0 || d->pos <= 0) {
          if (d->pos < 0)
            d->pos = 0;
          d->rewind_t = 0;
          d->playing = d->was_playing;
          d->ended = false;
          if (d->slip_active) { /* slip: land back on the timeline */
            d->pos = d->slip_pos;
            d->slip_active = false;
          }
        }
      } else if (scratching) {
        d->scratch_t -= 1.0 / DJ_RATE;
        if (d->scratch_t <= 0) {
          d->scratch_t = 0;
          d->playing = d->was_playing;
          if (d->slip_active) {
            d->pos = d->slip_pos;
            d->slip_active = false;
          }
        }
      }
      if (!d->playing && d->rewind_t <= 0 && d->scratch_t <= 0)
        break;
    }
  }
  if (d->nudge_t > 0)
    d->nudge_t -= DJ_BLOCK_FRAMES / (double)DJ_RATE;
  if (d->jog_t > 0)
    d->jog_t -= DJ_BLOCK_FRAMES / (double)DJ_RATE;
  if (d->slip_active && d->slip_pos >= (double)d->frames)
    d->slip_active = false;
  double block_rms = sqrt(block_sq / (DJ_BLOCK_FRAMES * 2));
  d->peak = block_peak > d->peak * 0.95 ? block_peak : d->peak * 0.95;
  d->rms = block_rms > d->rms * 0.95 ? block_rms : d->rms * 0.95;
}

static bool dj_fx_is_insert(int type) {
  return type == 4 || type == 5 || type == 6; /* phaser/gate/crush */
}

/* BPM of the first assigned deck that has one (beat-synced FX). */
static double dj_fx_bpm_locked(dj_fx_unit_t *u, dj_deck_t **deck_out) {
  for (int i = 0; i < 2; i++) {
    if ((u->assign & (1 << i)) && g_dj.deck[i].bpm > 0) {
      if (deck_out)
        *deck_out = &g_dj.deck[i];
      return g_dj.deck[i].bpm *
             (1.0 + g_dj.deck[i].pitch_pct / 100.0);
    }
  }
  if (deck_out)
    *deck_out = NULL;
  return 0;
}

/* One FX sample pair for a unit. Send types return wet-only; insert
 * types return the fully processed signal. Must hold g_dj.mu. */
static void dj_fx_run_locked(dj_fx_unit_t *u, double in_l, double in_r,
                             double *out_l, double *out_r) {
  *out_l = 0;
  *out_r = 0;
  dj_deck_t *sync_deck = NULL;
  double bpm = u->beat_div > 0 ? dj_fx_bpm_locked(u, &sync_deck) : 0;
  if (u->type == 1 && u->echo_buf) { /* echo */
    double delay_ms = u->param;
    if (bpm > 0)
      delay_ms = u->beat_div * 60.0 / bpm * 1000.0;
    size_t delay = (size_t)(delay_ms * DJ_RATE / 1000.0);
    if (delay < 1) delay = 1;
    if (delay >= DJ_ECHO_MAX_FRAMES) delay = DJ_ECHO_MAX_FRAMES - 1;
    size_t read = (u->echo_idx + DJ_ECHO_MAX_FRAMES - delay) %
                  DJ_ECHO_MAX_FRAMES;
    double dl = u->echo_buf[read * 2];
    double dr = u->echo_buf[read * 2 + 1];
    u->echo_buf[u->echo_idx * 2] = (float)(in_l + dl * u->feedback);
    u->echo_buf[u->echo_idx * 2 + 1] = (float)(in_r + dr * u->feedback);
    u->echo_idx = (u->echo_idx + 1) % DJ_ECHO_MAX_FRAMES;
    *out_l = dl;
    *out_r = dr;
  } else if (u->type == 2) { /* reverb */
    double in[2] = {in_l, in_r};
    double out[2] = {0, 0};
    double fb = 0.70 + 0.22 * (u->param / 100.0);
    if (fb > 0.92) fb = 0.92;
    for (int ch = 0; ch < 2; ch++) {
      double sum = 0;
      for (int i = 0; i < 4; i++) {
        float *buf = u->comb_buf[ch][i];
        if (!buf)
          continue;
        size_t idx = u->comb_idx[ch][i];
        double y = buf[idx];
        u->comb_lp[ch][i] = y * 0.7 + u->comb_lp[ch][i] * 0.3;
        buf[idx] = (float)(in[ch] * 0.25 + u->comb_lp[ch][i] * fb);
        u->comb_idx[ch][i] = (idx + 1) % u->comb_len[ch][i];
        sum += y;
      }
      double s = sum * 0.25;
      for (int i = 0; i < 2; i++) {
        float *buf = u->ap_buf[ch][i];
        if (!buf)
          continue;
        size_t idx = u->ap_idx[ch][i];
        double y = buf[idx];
        buf[idx] = (float)(s + y * 0.5);
        u->ap_idx[ch][i] = (idx + 1) % u->ap_len[ch][i];
        s = y - s * 0.5;
      }
      out[ch] = s;
    }
    *out_l = out[0];
    *out_r = out[1];
  } else if (u->type == 3 && u->flange_buf) { /* flanger */
    double rate_hz = u->param;
    if (bpm > 0)
      rate_hz = bpm / (60.0 * u->beat_div);
    if (rate_hz > 20) rate_hz = 20;
    u->flange_phase += 2.0 * M_PI * rate_hz / DJ_RATE;
    double delay_ms = 2.5 + 2.3 * sin(u->flange_phase);
    double delay = delay_ms * DJ_RATE / 1000.0;
    size_t d0 = (size_t)delay;
    double frac = delay - (double)d0;
    size_t r0 = (u->flange_idx + 1024 - d0) % 1024;
    size_t r1 = (r0 + 1023) % 1024;
    double dl = u->flange_buf[r0 * 2] * (1 - frac) +
                u->flange_buf[r1 * 2] * frac;
    double dr = u->flange_buf[r0 * 2 + 1] * (1 - frac) +
                u->flange_buf[r1 * 2 + 1] * frac;
    u->flange_buf[u->flange_idx * 2] = (float)(in_l + dl * 0.35);
    u->flange_buf[u->flange_idx * 2 + 1] = (float)(in_r + dr * 0.35);
    u->flange_idx = (u->flange_idx + 1) % 1024;
    *out_l = dl;
    *out_r = dr;
  } else if (u->type == 4) { /* phaser: 4 allpass stages, LFO sweep */
    double rate_hz = u->param;
    if (bpm > 0)
      rate_hz = bpm / (60.0 * u->beat_div);
    if (rate_hz > 20) rate_hz = 20;
    u->ph_phase += 2.0 * M_PI * rate_hz / DJ_RATE;
    double in[2] = {in_l, in_r};
    double out[2];
    for (int ch = 0; ch < 2; ch++) {
      /* Sweep the allpass coefficient; slight per-channel offset
       * gives stereo movement. */
      double lfo = sin(u->ph_phase + (ch ? 0.7 : 0.0));
      double coeff = 0.85 * lfo; /* -0.85..0.85, stable */
      double s = in[ch];
      for (int i = 0; i < 4; i++) {
        double y = -coeff * s + u->ph_x[ch][i] + coeff * u->ph_y[ch][i];
        u->ph_x[ch][i] = s;
        u->ph_y[ch][i] = y;
        s = y;
      }
      out[ch] = 0.5 * in[ch] + 0.5 * s;
    }
    *out_l = out[0];
    *out_r = out[1];
  } else if (u->type == 5) { /* gate: beat-synced or free chop */
    double phase;
    if (bpm > 0 && sync_deck != NULL) {
      double period_sec = u->beat_div * 60.0 / bpm;
      double t = sync_deck->pos / DJ_RATE - sync_deck->beat_offset_sec;
      phase = fmod(t / period_sec, 1.0);
      if (phase < 0)
        phase += 1;
    } else {
      double rate_hz = u->param; /* chops per second */
      if (rate_hz < 0.1) rate_hz = 0.1;
      if (rate_hz > 30) rate_hz = 30;
      u->gate_phase = fmod(u->gate_phase + rate_hz / DJ_RATE, 1.0);
      phase = u->gate_phase;
    }
    double target = phase < 0.5 ? 1.0 : 0.0;
    /* ~2 ms smoothing so the chop clicks like a gate, not a fault. */
    u->gate_env += (target - u->gate_env) * 0.01;
    *out_l = in_l * u->gate_env;
    *out_r = in_r * u->gate_env;
  } else if (u->type == 6) { /* crush: bit + sample-rate reduction */
    double bits = u->param;
    if (bits < 1) bits = 1;
    if (bits > 16) bits = 16;
    int hold = 1 + (int)((16.0 - bits) / 2.0); /* 1..8 frame hold */
    if (u->crush_count <= 0) {
      double levels = pow(2.0, bits - 1);
      u->crush_hold[0] = floor(in_l * levels) / levels;
      u->crush_hold[1] = floor(in_r * levels) / levels;
      u->crush_count = hold;
    }
    u->crush_count--;
    *out_l = u->crush_hold[0];
    *out_r = u->crush_hold[1];
  }
}

static double dj_pad_sample_locked(dj_pad_voice_t *v, double dt) {
  double t = v->t;
  double s = 0;
  if (v->type == 0) { /* airhorn: saw stack, 1.4 s */
    double env = t < 0.02 ? t / 0.02 : exp(-(t - 0.02) * 1.6);
    static const double freqs[3] = {370.0, 466.16, 554.37};
    for (int i = 0; i < 3; i++) {
      double ph = fmod(t * freqs[i], 1.0);
      s += (2.0 * ph - 1.0) * 0.16;
    }
    s = s * env + dj_noise_locked() * 0.02 * env;
    if (t >= 1.4)
      v->t = 0;
  } else if (v->type == 1) { /* siren: sweeping sine, 2.2 s */
    double env = t < 0.05 ? t / 0.05 : (t > 1.9 ? (2.2 - t) / 0.3 : 1.0);
    double freq = 750.0 + 450.0 * sin(2.0 * M_PI * 0.9 * t);
    v->phase += 2.0 * M_PI * freq * dt;
    s = sin(v->phase) * 0.45 * env;
    if (t >= 2.2)
      v->t = 0;
  } else { /* shot: noise burst + low thump, 0.6 s */
    s = dj_noise_locked() * exp(-18.0 * t) * 0.85 +
        sin(2.0 * M_PI * 55.0 * t) * exp(-10.0 * t) * 0.8;
    if (t >= 0.6)
      v->t = 0;
  }
  if (v->t > 0)
    v->t += dt;
  return s;
}

/* Render one 10 ms block. `out` is the monitor bus (ALSA): the full
 * mix, or the PFL deck soloed pre-crossfader. The mix bus (what
 * broadcast + mix-record capture) is rendered alongside and always
 * carries the full mix + mic. Must hold g_dj.mu. */
static void dj_render_block_locked(int16_t *out) {
  float deck_buf[2][DJ_BLOCK_FRAMES * 2];
  dj_render_deck_locked(&g_dj.deck[0], deck_buf[0]);
  dj_render_deck_locked(&g_dj.deck[1], deck_buf[1]);

  double ga, gb;
  if (g_dj.xfader_sharp) {
    ga = g_dj.xfader <= 80 ? 1.0 : (100 - g_dj.xfader) / 20.0;
    gb = g_dj.xfader >= -80 ? 1.0 : (100 + g_dj.xfader) / 20.0;
  } else {
    double angle = (g_dj.xfader + 100) / 200.0 * (M_PI / 2.0);
    ga = cos(angle);
    gb = sin(angle);
  }
  double xf_gain[2] = {ga * g_dj.deck[0].auto_gain,
                       gb * g_dj.deck[1].auto_gain};

  /* Automix transition ramp (worker starts/finalizes; render ramps). */
  if (g_dj.auto_on && g_dj.auto_trans_t > 0 &&
      g_dj.auto_trans_total > 0 && g_dj.auto_current >= 0 &&
      g_dj.auto_next >= 0) {
    double p = 1.0 - g_dj.auto_trans_t / g_dj.auto_trans_total;
    if (p < 0) p = 0;
    if (p > 1) p = 1;
    double cur_gain, next_gain;
    if (g_dj.auto_mode == 1) { /* fade: out, then in */
      cur_gain = p < 0.5 ? 1.0 - p * 2 : 0.0;
      next_gain = p < 0.5 ? 0.0 : (p - 0.5) * 2;
    } else { /* crossfade: equal power */
      cur_gain = cos(p * M_PI / 2.0);
      next_gain = sin(p * M_PI / 2.0);
    }
    g_dj.deck[g_dj.auto_current].auto_gain = cur_gain;
    g_dj.deck[g_dj.auto_next].auto_gain = next_gain;
    xf_gain[0] = ga * g_dj.deck[0].auto_gain;
    xf_gain[1] = gb * g_dj.deck[1].auto_gain;
    g_dj.auto_trans_t -= DJ_BLOCK_FRAMES / (double)DJ_RATE;
    if (g_dj.auto_trans_t < 0)
      g_dj.auto_trans_t = 0;
  }

  /* Echo-out bus fade: decks fade, FX tail keeps ringing. */
  if (g_dj.bus_fade_t > 0) {
    g_dj.bus_fade_t -= DJ_BLOCK_FRAMES / (double)DJ_RATE;
    g_dj.bus_fade = g_dj.bus_fade_t > 0 ? g_dj.bus_fade_t / 1.5 : 0.0;
    if (g_dj.bus_fade_t <= 0) {
      g_dj.bus_fade_t = 0;
      g_dj.bus_fade = 1.0;
      for (int i = 0; i < 2; i++)
        g_dj.deck[i].playing = false;
    }
  }

  double master_gain = g_dj.master / 100.0;
  double block_peak = 0, block_sq = 0, mon_peak = 0;
  bool fx_hot[2] = {false, false};
  int16_t mix_block[DJ_BLOCK_FRAMES * 2];
  double mic_block_peak = 0;
  if (!g_dj.mic_primed &&
      g_dj.mic_ring_w - g_dj.mic_ring_r >= 2 * DJ_BLOCK_FRAMES)
    g_dj.mic_primed = true;
  for (int i = 0; i < DJ_BLOCK_FRAMES; i++) {
    double deck_s[2][2] = {{deck_buf[0][i * 2], deck_buf[0][i * 2 + 1]},
                           {deck_buf[1][i * 2], deck_buf[1][i * 2 + 1]}};
    double l = (deck_s[0][0] * xf_gain[0] + deck_s[1][0] * xf_gain[1]) *
               g_dj.bus_fade;
    double r = (deck_s[0][1] * xf_gain[0] + deck_s[1][1] * xf_gain[1]) *
               g_dj.bus_fade;
    for (int unit = 0; unit < 2; unit++) {
      dj_fx_unit_t *u = &g_dj.fx[unit];
      if (u->type == 0)
        continue;
      double wet_gain = u->wet / 100.0;
      if (dj_fx_is_insert(u->type)) {
        double in_l = 0, in_r = 0;
        for (int dk = 0; dk < 2; dk++) {
          if (u->assign & (1 << dk)) {
            in_l += deck_s[dk][0] * xf_gain[dk];
            in_r += deck_s[dk][1] * xf_gain[dk];
          }
        }
        in_l *= g_dj.bus_fade;
        in_r *= g_dj.bus_fade;
        double wet_l = 0, wet_r = 0;
        dj_fx_run_locked(u, in_l, in_r, &wet_l, &wet_r);
        l += wet_gain * (wet_l - in_l);
        r += wet_gain * (wet_r - in_r);
      } else {
        double in_l = 0, in_r = 0;
        for (int dk = 0; dk < 2; dk++) {
          if (u->assign & (1 << dk)) {
            in_l += deck_s[dk][0];
            in_r += deck_s[dk][1];
          }
        }
        if (fabs(in_l) > 0.001 || fabs(in_r) > 0.001)
          fx_hot[unit] = true;
        double wet_l = 0, wet_r = 0;
        dj_fx_run_locked(u, in_l, in_r, &wet_l, &wet_r);
        l += wet_l * wet_gain;
        r += wet_r * wet_gain;
      }
    }
    double pad = 0;
    for (int p = 0; p < 8; p++)
      if (g_dj.pads[p].t > 0)
        pad += dj_pad_sample_locked(&g_dj.pads[p], 1.0 / DJ_RATE);
    l += pad;
    r += pad;
    /* Sampler/cart voices ride the music bus (ducked with it). */
    for (int s = 0; s < DJ_SAMPLER_SLOTS; s++) {
      dj_sampler_slot_t *slot = &g_dj.sampler[s];
      if (!slot->playing || !slot->loaded)
        continue;
      if (slot->pos >= (double)slot->frames) {
        if (slot->loop)
          slot->pos = 0;
        else {
          slot->playing = false;
          continue;
        }
      }
      uint64_t idx = (uint64_t)slot->pos;
      double g = slot->gain / 100.0;
      l += slot->pcm[idx * 2] / 32768.0 * g;
      r += slot->pcm[idx * 2 + 1] / 32768.0 * g;
      slot->pos += 1.0;
    }
    /* Mic talkover: envelope follower ducks the music bus, then the
     * mic itself is added unducked. */
    double mic = 0;
    if (g_dj.mic_on) {
      if (g_dj.mic_primed &&
          g_dj.mic_ring_r < g_dj.mic_ring_w) {
        mic = g_dj.mic_ring[g_dj.mic_ring_r % DJ_MIC_RING_FRAMES];
        g_dj.mic_ring_r++;
        g_dj.mic_frames++;
      } else if (g_dj.mic_primed) {
        g_dj.mic_underruns++;
      }
      mic = dj_biquad_run(&g_dj.mic_hp, mic) * (g_dj.mic_level / 100.0);
      double a = fabs(mic);
      double release = exp(-1.0 / (0.15 * DJ_RATE));
      g_dj.mic_env = a > g_dj.mic_env ? a : g_dj.mic_env * release;
      if (a > mic_block_peak)
        mic_block_peak = a;
    } else {
      g_dj.mic_env *= exp(-1.0 / (0.15 * DJ_RATE));
    }
    double duck_target = 1.0;
    if (g_dj.mic_on && g_dj.mic_talkover && g_dj.mic_env > 0.02) {
      double depth = (g_dj.mic_duck / 100.0) *
                     ((g_dj.mic_env - 0.02) / 0.2 > 1
                          ? 1
                          : (g_dj.mic_env - 0.02) / 0.2);
      duck_target = 1.0 - depth;
    }
    double duck_coeff = duck_target < g_dj.duck_gain
                            ? 1.0 - exp(-1.0 / (0.01 * DJ_RATE))
                            : 1.0 - exp(-1.0 / (0.25 * DJ_RATE));
    g_dj.duck_gain += (duck_target - g_dj.duck_gain) * duck_coeff;
    l = l * g_dj.duck_gain + mic;
    r = r * g_dj.duck_gain + mic;
    l *= master_gain;
    r *= master_gain;
    /* Master dynamics: compressor -> AGC -> limiter (or the legacy
     * tanh soft clip when the limiter is off). */
    double peak_in = fmax(fabs(l), fabs(r));
    if (g_dj.comp_on) {
      double coeff = peak_in > g_dj.comp_env
                         ? 1.0 - exp(-1.0 / (0.005 * DJ_RATE))
                         : 1.0 - exp(-1.0 / (0.12 * DJ_RATE));
      g_dj.comp_env += (peak_in - g_dj.comp_env) * coeff;
      double env_db = 20.0 * log10(g_dj.comp_env + 1e-9);
      double over = env_db - g_dj.comp_threshold_db;
      double gr = over > 0 ? -over * (1.0 - 1.0 / g_dj.comp_ratio) : 0;
      g_dj.comp_gain_db += (gr - g_dj.comp_gain_db) * 0.01;
      double g = pow(10.0, g_dj.comp_gain_db / 20.0);
      l *= g;
      r *= g;
      peak_in *= g;
    } else {
      g_dj.comp_gain_db *= 0.999;
    }
    if (g_dj.agc_on) {
      double sq = (l * l + r * r) / 2.0;
      g_dj.agc_rms += (sq - g_dj.agc_rms) * (1.0 / (2.0 * DJ_RATE));
      double rms_db = 10.0 * log10(g_dj.agc_rms + 1e-12);
      if (rms_db > -50.0) {
        double want = g_dj.agc_target_db - rms_db + g_dj.agc_gain_db;
        if (want > 12) want = 12;
        if (want < -12) want = -12;
        g_dj.agc_gain_db += (want - g_dj.agc_gain_db) / (3.0 * DJ_RATE);
      }
      double g = pow(10.0, g_dj.agc_gain_db / 20.0);
      l *= g;
      r *= g;
      peak_in *= g;
    }
    if (g_dj.limiter_on) {
      double ceiling = pow(10.0, g_dj.limiter_ceiling_db / 20.0);
      double want = peak_in > ceiling ? ceiling / peak_in : 1.0;
      if (want < g_dj.limiter_gain)
        g_dj.limiter_gain = want; /* instant attack: no overshoot */
      else
        g_dj.limiter_gain += (want - g_dj.limiter_gain) *
                             (1.0 - exp(-1.0 / (0.08 * DJ_RATE)));
      l *= g_dj.limiter_gain;
      r *= g_dj.limiter_gain;
    } else {
      g_dj.limiter_gain = 1.0;
      l = tanh(l);
      r = tanh(r);
    }
    if (fabs(l) > block_peak) block_peak = fabs(l);
    if (fabs(r) > block_peak) block_peak = fabs(r);
    block_sq += (l * l + r * r) / 2.0;
    double cl = l > 1 ? 1 : l < -1 ? -1 : l;
    double cr = r > 1 ? 1 : r < -1 ? -1 : r;
    mix_block[i * 2] = (int16_t)(cl * 32767.0);
    mix_block[i * 2 + 1] = (int16_t)(cr * 32767.0);
    /* Monitor bus: PFL solos a deck pre-crossfader (broadcast and
     * record keep the mix above); otherwise monitor = mix. */
    if (g_dj.pfl_deck >= 0) {
      double ml = tanh(deck_s[g_dj.pfl_deck][0] * master_gain);
      double mr = tanh(deck_s[g_dj.pfl_deck][1] * master_gain);
      if (fabs(ml) > mon_peak) mon_peak = fabs(ml);
      if (fabs(mr) > mon_peak) mon_peak = fabs(mr);
      out[i * 2] = (int16_t)(ml * 32767.0);
      out[i * 2 + 1] = (int16_t)(mr * 32767.0);
    } else {
      out[i * 2] = mix_block[i * 2];
      out[i * 2 + 1] = mix_block[i * 2 + 1];
    }
  }
  if (g_dj.pfl_deck < 0)
    mon_peak = block_peak;
  g_dj.peak = block_peak > g_dj.peak * 0.95 ? block_peak : g_dj.peak * 0.95;
  double block_rms = sqrt(block_sq / DJ_BLOCK_FRAMES);
  g_dj.rms = block_rms > g_dj.rms * 0.95 ? block_rms : g_dj.rms * 0.95;
  g_dj.monitor_peak =
      mon_peak > g_dj.monitor_peak * 0.95 ? mon_peak
                                          : g_dj.monitor_peak * 0.95;
  g_dj.mic_peak =
      mic_block_peak > g_dj.mic_peak * 0.95 ? mic_block_peak
                                            : g_dj.mic_peak * 0.95;
  for (int unit = 0; unit < 2; unit++) {
    dj_fx_unit_t *u = &g_dj.fx[unit];
    if (u->type != 0 && !dj_fx_is_insert(u->type) && fx_hot[unit])
      u->tail_blocks = 300; /* 3 s of tail after last input */
    else if (u->tail_blocks > 0)
      u->tail_blocks--;
  }

  /* Mix recording: the mix bus to a stereo WAV (header finalized on
   * stop; a write failure stops the take and is reported, never
   * silently dropped). */
  if (g_dj.rec_active && g_dj.rec_fp != NULL) {
    if (fwrite(mix_block, sizeof(int16_t), DJ_BLOCK_FRAMES * 2,
               g_dj.rec_fp) != DJ_BLOCK_FRAMES * 2) {
      snprintf(g_dj.rec_error, sizeof(g_dj.rec_error),
               "cannot write mix recording: %s", strerror(errno));
      log_line("dj: %s", g_dj.rec_error);
      fclose(g_dj.rec_fp);
      g_dj.rec_fp = NULL;
      g_dj.rec_active = false;
    } else {
      g_dj.rec_frames += DJ_BLOCK_FRAMES;
    }
  }

  /* Broadcast accumulator: enqueue full 250 ms chunks of the MIX bus,
   * drop oldest when the sender cannot keep up (counted, never
   * blocking). */
  if (g_dj.bc_active) {
    size_t done = 0;
    while (done < DJ_BLOCK_FRAMES) {
      size_t room = DJ_BC_CHUNK_FRAMES - g_dj.bc_acc_frames;
      size_t take = room < DJ_BLOCK_FRAMES - done ? room
                                                  : DJ_BLOCK_FRAMES - done;
      memcpy(g_dj.bc_acc + g_dj.bc_acc_frames * 2, mix_block + done * 2,
             take * 2 * sizeof(int16_t));
      g_dj.bc_acc_frames += take;
      done += take;
      if (g_dj.bc_acc_frames == DJ_BC_CHUNK_FRAMES) {
        g_dj.bc_acc_frames = 0;
        dj_bc_chunk_t *chunk = malloc(sizeof(*chunk));
        if (chunk == NULL) {
          g_dj.bc_drops++;
          continue;
        }
        chunk->next = NULL;
        chunk->seq = ++g_dj.bc_seq;
        memcpy(chunk->pcm, g_dj.bc_acc, sizeof(chunk->pcm));
        if (g_dj.bc_tail)
          g_dj.bc_tail->next = chunk;
        else
          g_dj.bc_head = chunk;
        g_dj.bc_tail = chunk;
        g_dj.bc_queue_len++;
        while (g_dj.bc_queue_len > DJ_BC_QUEUE_MAX && g_dj.bc_head) {
          dj_bc_chunk_t *old = g_dj.bc_head;
          g_dj.bc_head = old->next;
          if (g_dj.bc_head == NULL)
            g_dj.bc_tail = NULL;
          free(old);
          g_dj.bc_queue_len--;
          g_dj.bc_drops++;
        }
        pthread_cond_signal(&g_dj.bc_cond);
      }
    }
  }
}

static snd_pcm_t *dj_alsa_open(char *err, size_t err_cap) {
  char device[96];
  current_output_device(device, sizeof(device));
  snd_pcm_t *pcm = NULL;
  int rc = snd_pcm_open(&pcm, device, SND_PCM_STREAM_PLAYBACK, 0);
  if (rc < 0) {
    snprintf(err, err_cap, "DJ master cannot open audio device %s: %s",
             device, snd_strerror(rc));
    return NULL;
  }
  snd_pcm_hw_params_t *params = NULL;
  snd_pcm_hw_params_alloca(&params);
  snd_pcm_hw_params_any(pcm, params);
  snd_pcm_hw_params_set_access(pcm, params, SND_PCM_ACCESS_RW_INTERLEAVED);
  snd_pcm_hw_params_set_format(pcm, params, SND_PCM_FORMAT_S16_LE);
  snd_pcm_hw_params_set_channels(pcm, params, 2);
  unsigned int rate = DJ_RATE;
  rc = snd_pcm_hw_params_set_rate_near(pcm, params, &rate, 0);
  if (rc < 0 || rate != DJ_RATE) {
    snprintf(err, err_cap, "DJ master device refuses %d Hz", DJ_RATE);
    snd_pcm_close(pcm);
    return NULL;
  }
  /* ~40 ms buffer: tight enough for cue/pad response. */
  snd_pcm_uframes_t period = DJ_BLOCK_FRAMES;
  snd_pcm_uframes_t buffer = DJ_BLOCK_FRAMES * 4;
  snd_pcm_hw_params_set_period_size_near(pcm, params, &period, NULL);
  snd_pcm_hw_params_set_buffer_size_near(pcm, params, &buffer);
  rc = snd_pcm_hw_params(pcm, params);
  if (rc < 0) {
    snprintf(err, err_cap, "DJ master cannot configure device: %s",
             snd_strerror(rc));
    snd_pcm_close(pcm);
    return NULL;
  }
  return pcm;
}

static void *dj_mix_thread(void *arg) {
  (void)arg;
  snd_pcm_t *pcm = NULL;
  struct timespec deadline = {0, 0};
  struct timespec last_open_try = {0, 0};
  int16_t block[DJ_BLOCK_FRAMES * 2];
  for (;;) {
    pthread_mutex_lock(&g_dj.mu);
    while (!dj_any_active_locked()) {
      if (pcm != NULL) {
        snd_pcm_drop(pcm);
        snd_pcm_close(pcm);
        pcm = NULL;
        g_dj.master_available = false;
      }
      g_dj.peak = 0;
      pthread_cond_wait(&g_dj.cond, &g_dj.mu);
    }
    dj_render_block_locked(block);
    bool want_alsa = true;
    pthread_mutex_unlock(&g_dj.mu);

    if (want_alsa && pcm == NULL) {
      struct timespec now;
      clock_gettime(CLOCK_MONOTONIC, &now);
      double since = (now.tv_sec - last_open_try.tv_sec) +
                     (now.tv_nsec - last_open_try.tv_nsec) / 1e9;
      if (since >= 2.0 || last_open_try.tv_sec == 0) {
        last_open_try = now;
        char err[256];
        pcm = dj_alsa_open(err, sizeof(err));
        pthread_mutex_lock(&g_dj.mu);
        g_dj.master_available = pcm != NULL;
        if (pcm != NULL) {
          g_dj.error[0] = '\0';
          log_line("dj: master open at %d Hz stereo", DJ_RATE);
        } else {
          snprintf(g_dj.error, sizeof(g_dj.error), "%s", err);
          log_line("dj: %s (broadcast-only until it opens)", err);
        }
        pthread_mutex_unlock(&g_dj.mu);
        clock_gettime(CLOCK_MONOTONIC, &deadline);
      }
    }
    if (pcm != NULL) {
      int16_t *p = block;
      int remaining = DJ_BLOCK_FRAMES;
      while (remaining > 0) {
        snd_pcm_sframes_t w =
            snd_pcm_writei(pcm, p, (snd_pcm_uframes_t)remaining);
        if (w == -EPIPE) {
          snd_pcm_prepare(pcm);
          continue;
        }
        if (w == -ESTRPIPE) {
          if (snd_pcm_resume(pcm) < 0)
            snd_pcm_prepare(pcm);
          continue;
        }
        if (w < 0) {
          pthread_mutex_lock(&g_dj.mu);
          snprintf(g_dj.error, sizeof(g_dj.error),
                   "DJ master write failed: %s", snd_strerror((int)w));
          g_dj.master_available = false;
          pthread_mutex_unlock(&g_dj.mu);
          log_line("dj: ALSA write failed: %s", snd_strerror((int)w));
          snd_pcm_close(pcm);
          pcm = NULL;
          break;
        }
        p += w * 2;
        remaining -= (int)w;
      }
    }
    /* Pace to real time (null PCM / broadcast-only would race). */
    if (deadline.tv_sec == 0)
      clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_nsec += 10000000L; /* 10 ms */
    if (deadline.tv_nsec >= 1000000000L) {
      deadline.tv_sec += 1;
      deadline.tv_nsec -= 1000000000L;
    }
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    double behind = (now.tv_sec - deadline.tv_sec) +
                    (now.tv_nsec - deadline.tv_nsec) / 1e9;
    if (behind > 0.1) {
      deadline = now; /* resync after a stall, never burst-catch-up */
    } else if (behind < 0) {
      pthread_mutex_lock(&g_dj.mu);
      if (dj_any_active_locked())
        pthread_cond_timedwait(&g_dj.cond, &g_dj.mu, &deadline);
      pthread_mutex_unlock(&g_dj.mu);
    }
  }
  return NULL;
}

/* ------------------------------------------------------------------ */
/* DJ broadcast: POST 250 ms s16le PCM chunks to a live-session       */
/* endpoint. Headers: Authorization: Bearer <token>,                  */
/* X-Sevyn-Session: <session>, X-Sevyn-Seq: <n>, Content-Type:        */
/* audio/L16; rate=48000; channels=2. Persistent connection,          */
/* reconnect with backoff; 3xx/401/403/404 stop with an honest error  */
/* (wrong endpoint/credentials never hammer). Token is never logged   */
/* or reported.                                                       */
/* ------------------------------------------------------------------ */

typedef struct {
  bool tls;
  char host[256];
  int port;
  char path[768];
} dj_bc_url_t;

static bool dj_bc_parse_url(const char *url, dj_bc_url_t *out) {
  memset(out, 0, sizeof(*out));
  const char *p;
  if (strncmp(url, "https://", 8) == 0) {
    out->tls = true;
    out->port = 443;
    p = url + 8;
  } else if (strncmp(url, "http://", 7) == 0) {
    out->tls = false;
    out->port = 80;
    p = url + 7;
  } else {
    return false;
  }
  for (const char *c = url; *c; c++)
    if ((unsigned char)*c <= 0x20 || (unsigned char)*c == 0x7f)
      return false;
  if (strchr(p, '@') != NULL && (strchr(p, '/') == NULL ||
                                 strchr(p, '@') < strchr(p, '/')))
    return false; /* no userinfo: token travels in the header */
  const char *slash = strchr(p, '/');
  const char *auth_end = slash ? slash : p + strlen(p);
  if (auth_end == p)
    return false;
  if (*p == '[') { /* IPv6 literal */
    const char *close_b = strchr(p, ']');
    if (close_b == NULL || close_b >= auth_end)
      return false;
    size_t n = (size_t)(close_b - p - 1);
    if (n == 0 || n >= sizeof(out->host))
      return false;
    memcpy(out->host, p + 1, n);
    out->host[n] = '\0';
    if (close_b + 1 < auth_end) {
      if (close_b[1] != ':')
        return false;
      out->port = atoi(close_b + 2);
    }
  } else {
    const char *colon = NULL;
    for (const char *c = p; c < auth_end; c++)
      if (*c == ':')
        colon = c;
    const char *host_end = colon ? colon : auth_end;
    size_t n = (size_t)(host_end - p);
    if (n == 0 || n >= sizeof(out->host))
      return false;
    memcpy(out->host, p, n);
    out->host[n] = '\0';
    if (colon)
      out->port = atoi(colon + 1);
  }
  if (out->port <= 0 || out->port > 65535)
    return false;
  snprintf(out->path, sizeof(out->path), "%s", slash ? slash : "/");
  return true;
}

typedef struct {
  int fd;
  SSL *ssl;
  SSL_CTX *ctx;
  uint8_t rbuf[8192];
  size_t rlen;
  size_t rpos;
} dj_bc_conn_t;

static void dj_bc_conn_close(dj_bc_conn_t *c) {
  if (c->ssl) {
    SSL_shutdown(c->ssl);
    SSL_free(c->ssl);
    c->ssl = NULL;
  }
  if (c->ctx) {
    SSL_CTX_free(c->ctx);
    c->ctx = NULL;
  }
  if (c->fd >= 0)
    close(c->fd);
  c->fd = -1;
  c->rlen = c->rpos = 0;
}

/* Returns 0 on success, -1 with err filled. */
static int dj_bc_connect(dj_bc_conn_t *c, const dj_bc_url_t *u, char *err,
                         size_t err_cap) {
  c->fd = -1;
  c->ssl = NULL;
  c->ctx = NULL;
  c->rlen = c->rpos = 0;
  char port_str[8];
  snprintf(port_str, sizeof(port_str), "%d", u->port);
  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo *res = NULL;
  if (getaddrinfo(u->host, port_str, &hints, &res) != 0 || res == NULL) {
    snprintf(err, err_cap, "broadcast: cannot resolve host %.100s", u->host);
    return -1;
  }
  int fd = -1;
  for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
    fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (fd < 0)
      continue;
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0)
      fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    int rc = connect(fd, ai->ai_addr, ai->ai_addrlen);
    if (rc != 0 && errno == EINPROGRESS) {
      struct pollfd pfd = {.fd = fd, .events = POLLOUT};
      rc = poll(&pfd, 1, 3000);
      if (rc > 0) {
        int so_err = 0;
        socklen_t elen = sizeof(so_err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &elen) != 0 ||
            so_err != 0)
          rc = -1;
        else
          rc = 0;
      } else {
        rc = -1;
      }
    }
    if (flags >= 0)
      fcntl(fd, F_SETFL, flags);
    if (rc == 0)
      break;
    close(fd);
    fd = -1;
  }
  freeaddrinfo(res);
  if (fd < 0) {
    snprintf(err, err_cap, "broadcast: cannot connect to %.100s:%d", u->host,
             u->port);
    return -1;
  }
  struct timeval tv = {.tv_sec = 2, .tv_usec = 0};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  c->fd = fd;
  if (!u->tls)
    return 0;
  c->ctx = SSL_CTX_new(TLS_client_method());
  if (c->ctx == NULL) {
    snprintf(err, err_cap, "broadcast: cannot initialise TLS");
    dj_bc_conn_close(c);
    return -1;
  }
  SSL_CTX_set_verify(c->ctx, SSL_VERIFY_PEER, NULL);
  const char *ca = getenv("SEVYN_AUDIO_CA_BUNDLE");
  if (ca == NULL || ca[0] == '\0')
    ca = "/etc/ssl/certs/ca-certificates.crt";
  if (SSL_CTX_load_verify_locations(c->ctx, ca, NULL) != 1 &&
      SSL_CTX_set_default_verify_paths(c->ctx) != 1) {
    snprintf(err, err_cap, "broadcast: cannot load CA bundle for TLS");
    dj_bc_conn_close(c);
    return -1;
  }
  c->ssl = SSL_new(c->ctx);
  if (c->ssl == NULL) {
    snprintf(err, err_cap, "broadcast: cannot initialise TLS");
    dj_bc_conn_close(c);
    return -1;
  }
  SSL_set_fd(c->ssl, fd);
  SSL_set_tlsext_host_name(c->ssl, u->host);
  if (SSL_set1_host(c->ssl, u->host) != 1 || SSL_connect(c->ssl) != 1) {
    snprintf(err, err_cap, "broadcast: TLS handshake with %.100s failed",
             u->host);
    dj_bc_conn_close(c);
    return -1;
  }
  return 0;
}

static int dj_bc_send_all(dj_bc_conn_t *c, const void *data, size_t len) {
  const uint8_t *p = data;
  size_t off = 0;
  while (off < len) {
    int n;
    if (c->ssl)
      n = SSL_write(c->ssl, p + off, (int)(len - off));
    else {
      ssize_t r = send(c->fd, p + off, len - off, MSG_NOSIGNAL);
      n = r < 0 ? -1 : (int)r;
    }
    if (n <= 0)
      return -1;
    off += (size_t)n;
  }
  return 0;
}

/* Buffered read: returns bytes read, 0 EOF, -1 error/timeout. */
static int dj_bc_read(dj_bc_conn_t *c, uint8_t *out, size_t cap) {
  if (c->rpos < c->rlen) {
    size_t n = c->rlen - c->rpos;
    if (n > cap)
      n = cap;
    memcpy(out, c->rbuf + c->rpos, n);
    c->rpos += n;
    return (int)n;
  }
  int n;
  if (c->ssl)
    n = SSL_read(c->ssl, c->rbuf, (int)sizeof(c->rbuf));
  else {
    ssize_t r = recv(c->fd, c->rbuf, sizeof(c->rbuf), 0);
    n = r < 0 ? -1 : (int)r;
  }
  if (n <= 0)
    return n;
  c->rlen = (size_t)n;
  c->rpos = 0;
  return dj_bc_read(c, out, cap);
}

/* Read one CRLF/LF line (without terminator). -1 on error/EOF. */
static int dj_bc_read_line(dj_bc_conn_t *c, char *out, size_t cap) {
  size_t n = 0;
  while (n + 1 < cap) {
    uint8_t ch;
    int r = dj_bc_read(c, &ch, 1);
    if (r <= 0)
      return -1;
    if (ch == '\n') {
      if (n > 0 && out[n - 1] == '\r')
        n--;
      out[n] = '\0';
      return 0;
    }
    out[n++] = (char)ch;
  }
  return -1;
}

static int dj_bc_discard(dj_bc_conn_t *c, uint64_t bytes) {
  uint8_t sink[4096];
  while (bytes > 0) {
    size_t want = bytes > sizeof(sink) ? sizeof(sink) : (size_t)bytes;
    int r = dj_bc_read(c, sink, want);
    if (r <= 0)
      return -1;
    bytes -= (uint64_t)r;
  }
  return 0;
}

/* POST one chunk on an open connection. Returns HTTP status, or -1 on
 * transport error. Sets *close_after when the server will close. */
static int dj_bc_post(dj_bc_conn_t *c, const dj_bc_url_t *u,
                      const char *session, const char *token,
                      const dj_bc_chunk_t *chunk, bool *close_after) {
  *close_after = false;
  char host_hdr[320];
  if (strchr(u->host, ':') != NULL)
    snprintf(host_hdr, sizeof(host_hdr), "[%s]:%d", u->host, u->port);
  else
    snprintf(host_hdr, sizeof(host_hdr), "%s:%d", u->host, u->port);
  char header[2048];
  int hlen = snprintf(
      header, sizeof(header),
      "POST %s HTTP/1.1\r\nHost: %s\r\n"
      "Authorization: Bearer %s\r\n"
      "X-Sevyn-Session: %s\r\n"
      "X-Sevyn-Seq: %llu\r\n"
      "Content-Type: audio/L16; rate=%d; channels=2\r\n"
      "Content-Length: %zu\r\nConnection: keep-alive\r\n\r\n",
      u->path, host_hdr, token, session,
      (unsigned long long)chunk->seq, DJ_RATE, sizeof(chunk->pcm));
  if (hlen < 0 || (size_t)hlen >= sizeof(header))
    return -1;
  if (dj_bc_send_all(c, header, (size_t)hlen) != 0 ||
      dj_bc_send_all(c, chunk->pcm, sizeof(chunk->pcm)) != 0)
    return -1;
  char line[1024];
  if (dj_bc_read_line(c, line, sizeof(line)) != 0)
    return -1;
  int status = 0;
  if (sscanf(line, "HTTP/%*d.%*d %d", &status) != 1)
    return -1;
  int64_t content_length = -1;
  bool chunked = false;
  for (;;) {
    if (dj_bc_read_line(c, line, sizeof(line)) != 0)
      return -1;
    if (line[0] == '\0')
      break;
    if (strncasecmp(line, "content-length:", 15) == 0)
      content_length = strtoll(line + 15, NULL, 10);
    else if (strncasecmp(line, "transfer-encoding:", 18) == 0 &&
             strcasestr(line, "chunked") != NULL)
      chunked = true;
    else if (strncasecmp(line, "connection:", 11) == 0 &&
             strcasestr(line, "close") != NULL)
      *close_after = true;
  }
  if (chunked) {
    for (;;) {
      if (dj_bc_read_line(c, line, sizeof(line)) != 0)
        return -1;
      uint64_t size = strtoull(line, NULL, 16);
      if (size == 0) {
        /* Trailer lines until blank. */
        do {
          if (dj_bc_read_line(c, line, sizeof(line)) != 0)
            return -1;
        } while (line[0] != '\0');
        break;
      }
      if (dj_bc_discard(c, size + 2) != 0) /* body + CRLF */
        return -1;
    }
  } else if (content_length > 0) {
    if (dj_bc_discard(c, (uint64_t)content_length) != 0)
      return -1;
  } else if (content_length < 0) {
    *close_after = true; /* body delimited by close: do not reuse */
  }
  return status;
}

static void *dj_bc_sender_thread(void *arg) {
  (void)arg;
  /* Snapshot config: a re-DJBROADCAST stops and restarts this thread. */
  char url[1024], session[128], token[512];
  pthread_mutex_lock(&g_dj.mu);
  snprintf(url, sizeof(url), "%s", g_dj.bc_url);
  snprintf(session, sizeof(session), "%s", g_dj.bc_session);
  snprintf(token, sizeof(token), "%s", g_dj.bc_token);
  pthread_mutex_unlock(&g_dj.mu);
  dj_bc_url_t u;
  dj_bc_conn_t conn;
  conn.fd = -1;
  conn.ssl = NULL;
  conn.ctx = NULL;
  conn.rlen = conn.rpos = 0;
  bool have_conn = false;
  if (!dj_bc_parse_url(url, &u)) {
    pthread_mutex_lock(&g_dj.mu);
    snprintf(g_dj.bc_error, sizeof(g_dj.bc_error),
             "broadcast: invalid endpoint URL");
    snprintf(g_dj.bc_state, sizeof(g_dj.bc_state), "error");
    g_dj.bc_active = false;
    g_dj.bc_errors++;
    pthread_mutex_unlock(&g_dj.mu);
    return NULL;
  }
  for (;;) {
    pthread_mutex_lock(&g_dj.mu);
    while (g_dj.bc_head == NULL && !g_dj.bc_sender_stop)
      pthread_cond_wait(&g_dj.bc_cond, &g_dj.mu);
    if (g_dj.bc_sender_stop) {
      pthread_mutex_unlock(&g_dj.mu);
      break;
    }
    dj_bc_chunk_t *chunk = g_dj.bc_head;
    g_dj.bc_head = chunk->next;
    if (g_dj.bc_head == NULL)
      g_dj.bc_tail = NULL;
    g_dj.bc_queue_len--;
    pthread_mutex_unlock(&g_dj.mu);

    if (!have_conn) {
      char err[256];
      if (dj_bc_connect(&conn, &u, err, sizeof(err)) != 0) {
        pthread_mutex_lock(&g_dj.mu);
        snprintf(g_dj.bc_error, sizeof(g_dj.bc_error), "%s", err);
        snprintf(g_dj.bc_state, sizeof(g_dj.bc_state), "connecting");
        g_dj.bc_errors++;
        g_dj.bc_drops++;
        bool stop = g_dj.bc_sender_stop;
        pthread_mutex_unlock(&g_dj.mu);
        free(chunk);
        log_line("dj: %s", err);
        if (stop)
          break;
        struct timespec ts = {.tv_sec = 1, .tv_nsec = 0};
        nanosleep(&ts, NULL);
        continue;
      }
      have_conn = true;
    }
    bool close_after = false;
    int status = dj_bc_post(&conn, &u, session, token, chunk, &close_after);
    free(chunk);
    if (status >= 200 && status < 300) {
      pthread_mutex_lock(&g_dj.mu);
      g_dj.bc_chunks_sent++;
      g_dj.bc_error[0] = '\0';
      snprintf(g_dj.bc_state, sizeof(g_dj.bc_state), "live");
      pthread_mutex_unlock(&g_dj.mu);
      if (close_after) {
        dj_bc_conn_close(&conn);
        have_conn = false;
      }
      continue;
    }
    dj_bc_conn_close(&conn);
    have_conn = false;
    bool fatal = status == 401 || status == 403 || status == 404 ||
                 (status >= 300 && status < 400);
    pthread_mutex_lock(&g_dj.mu);
    g_dj.bc_errors++;
    if (status > 0)
      snprintf(g_dj.bc_error, sizeof(g_dj.bc_error),
               "broadcast endpoint returned HTTP %d%s", status,
               fatal ? " — broadcast stopped, check endpoint/session/token"
                     : "");
    else
      snprintf(g_dj.bc_error, sizeof(g_dj.bc_error),
               "broadcast connection lost mid-chunk");
    if (fatal) {
      snprintf(g_dj.bc_state, sizeof(g_dj.bc_state), "error");
      g_dj.bc_active = false;
      g_dj.bc_sender_stop = true;
    } else {
      snprintf(g_dj.bc_state, sizeof(g_dj.bc_state), "connecting");
    }
    bool stop = g_dj.bc_sender_stop;
    pthread_mutex_unlock(&g_dj.mu);
    log_line("dj: broadcast HTTP status %d%s", status,
             fatal ? " (fatal, stopped)" : "");
    if (stop)
      break;
    struct timespec ts = {.tv_sec = 0, .tv_nsec = 500000000L};
    nanosleep(&ts, NULL);
  }
  if (have_conn)
    dj_bc_conn_close(&conn);
  memset(token, 0, sizeof(token));
  return NULL;
}

/* Stop broadcast + sender thread. Safe when already off. */
static void dj_bc_stop(void) {
  pthread_t th;
  bool join = false;
  pthread_mutex_lock(&g_dj.mu);
  g_dj.bc_active = false;
  g_dj.bc_sender_stop = true;
  snprintf(g_dj.bc_state, sizeof(g_dj.bc_state), "off");
  g_dj.bc_acc_frames = 0;
  while (g_dj.bc_head) {
    dj_bc_chunk_t *c = g_dj.bc_head;
    g_dj.bc_head = c->next;
    free(c);
  }
  g_dj.bc_tail = NULL;
  g_dj.bc_queue_len = 0;
  if (g_dj.bc_sender_joinable) {
    th = g_dj.bc_thread;
    join = true;
    g_dj.bc_sender_joinable = false;
    g_dj.bc_sender_running = false;
  }
  pthread_cond_broadcast(&g_dj.bc_cond);
  pthread_cond_broadcast(&g_dj.cond);
  pthread_mutex_unlock(&g_dj.mu);
  if (join)
    pthread_join(th, NULL);
}

/* --- DJ mic channel start/stop (capture consumer plumbing) -------- */
/* The DJ mic shares the one capture thread with calls (MICSTART) and
 * file recording (RECORD): exactly one consumer at a time, the
 * others answer "busy". Never hold g_dj.mu while taking g_live.mu. */
static int dj_mic_start(char *err, size_t err_cap, const char **code) {
  pthread_mutex_lock(&g_live.mu);
  if (g_live.dj_mic_running) {
    pthread_mutex_unlock(&g_live.mu);
    return 0; /* idempotent */
  }
  if (g_live.mic_running || g_live.recording) {
    pthread_mutex_unlock(&g_live.mu);
    *code = "busy";
    snprintf(err, err_cap,
             "microphone is in use by a call or a recording; the DJ "
             "talkover channel cannot share it");
    return -1;
  }
  snd_pcm_t *pcm = NULL;
  int rate = 0;
  if (mic_open_capture(&pcm, &rate, err, err_cap) != 0) {
    pthread_mutex_unlock(&g_live.mu);
    *code = "no-audio-device";
    return -1;
  }
  g_live.mic_pcm = pcm;
  g_live.mic_rate = rate;
  g_live.mic_stop = 0;
  g_live.dj_mic_running = true;
  g_live.mic_thread_running = true;
  if (pthread_create(&g_live.mic_thread, NULL, mic_thread_fn, NULL) != 0) {
    snd_pcm_close(pcm);
    g_live.mic_pcm = NULL;
    g_live.dj_mic_running = false;
    g_live.mic_thread_running = false;
    pthread_mutex_unlock(&g_live.mu);
    *code = "no-audio-device";
    snprintf(err, err_cap, "cannot start mic thread");
    return -1;
  }
  pthread_mutex_unlock(&g_live.mu);
  pthread_mutex_lock(&g_dj.mu);
  g_dj.mic_on = true;
  g_dj.mic_primed = false;
  g_dj.mic_ring_r = g_dj.mic_ring_w = 0;
  g_dj.mic_error[0] = '\0';
  dj_biquad_clear_state(&g_dj.mic_hp);
  dj_ensure_thread_locked();
  pthread_mutex_unlock(&g_dj.mu);
  log_line("dj: mic talkover channel on (%d Hz capture)", rate);
  return 0;
}

static void dj_mic_stop(void) {
  pthread_mutex_lock(&g_dj.mu);
  bool was_on = g_dj.mic_on;
  g_dj.mic_on = false;
  g_dj.mic_primed = false;
  g_dj.duck_gain = 1.0;
  pthread_cond_broadcast(&g_dj.cond);
  pthread_mutex_unlock(&g_dj.mu);
  pthread_mutex_lock(&g_live.mu);
  if (!g_live.dj_mic_running) {
    pthread_mutex_unlock(&g_live.mu);
    return;
  }
  g_live.dj_mic_running = false;
  g_live.mic_stop = 1;
  pthread_t th = g_live.mic_thread;
  pthread_mutex_unlock(&g_live.mu);
  pthread_join(th, NULL);
  pthread_mutex_lock(&g_live.mu);
  g_live.mic_pcm = NULL;
  g_live.mic_thread_running = false;
  pthread_mutex_unlock(&g_live.mu);
  if (was_on)
    log_line("dj: mic talkover channel off");
}

/* --- Mix recording (DJRECORD): stereo WAV of the mix bus ---------- */
static int dj_wav_write_header_stereo(FILE *fp, uint64_t frames) {
  uint32_t data_bytes = (uint32_t)(frames * 4);
  uint8_t h[44];
  memcpy(h + 0, "RIFF", 4);
  wav_put_le32(h + 4, 36 + data_bytes);
  memcpy(h + 8, "WAVE", 4);
  memcpy(h + 12, "fmt ", 4);
  wav_put_le32(h + 16, 16);
  wav_put_le16(h + 20, 1); /* PCM */
  wav_put_le16(h + 22, 2); /* stereo */
  wav_put_le32(h + 24, DJ_RATE);
  wav_put_le32(h + 28, DJ_RATE * 4);
  wav_put_le16(h + 32, 4);
  wav_put_le16(h + 34, 16);
  memcpy(h + 36, "data", 4);
  wav_put_le32(h + 40, data_bytes);
  if (fseek(fp, 0, SEEK_SET) != 0)
    return -1;
  if (fwrite(h, 1, sizeof(h), fp) != sizeof(h))
    return -1;
  if (fflush(fp) != 0)
    return -1;
  if (fseek(fp, 0, SEEK_END) != 0)
    return -1;
  return 0;
}

/* Finalize + close the mix recording. Must hold g_dj.mu. */
static void dj_record_finalize_locked(void) {
  if (g_dj.rec_fp != NULL) {
    if (dj_wav_write_header_stereo(g_dj.rec_fp, g_dj.rec_frames) != 0 &&
        g_dj.rec_error[0] == '\0')
      snprintf(g_dj.rec_error, sizeof(g_dj.rec_error),
               "cannot finalize mix recording header");
    fsync(fileno(g_dj.rec_fp));
    fclose(g_dj.rec_fp);
    g_dj.rec_fp = NULL;
    log_line("dj: mix recording stopped -> %s (%llu frames)",
             g_dj.rec_path, (unsigned long long)g_dj.rec_frames);
  }
  g_dj.rec_active = false;
}

static void *dj_automix_worker(void *arg);

/* Stop the automix worker (join outside the lock; the worker may be
 * mid-decode, which finishes then sees the stop flag). */
static void dj_automix_stop(void) {
  pthread_t th;
  bool join = false;
  pthread_mutex_lock(&g_dj.mu);
  g_dj.auto_on = false;
  g_dj.auto_worker_stop = true;
  g_dj.auto_trans_t = 0;
  snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "off");
  for (int i = 0; i < 2; i++)
    g_dj.deck[i].auto_gain = 1.0;
  if (g_dj.auto_worker_joinable) {
    th = g_dj.auto_thread;
    join = true;
    g_dj.auto_worker_joinable = false;
    g_dj.auto_worker_running = false;
  }
  pthread_cond_broadcast(&g_dj.cond);
  pthread_mutex_unlock(&g_dj.mu);
  if (join)
    pthread_join(th, NULL);
}

/* Stop all DJ sound + broadcast + mic + automix; finalize any mix
 * recording. Decks stay loaded. Called by PLAY (takeover), DJSTOP
 * and shutdown. */
static void dj_stop_all(void) {
  if (!g_dj.inited)
    return;
  dj_bc_stop();
  dj_automix_stop();
  dj_mic_stop();
  pthread_mutex_lock(&g_dj.mu);
  for (int i = 0; i < 2; i++) {
    g_dj.deck[i].playing = false;
    g_dj.deck[i].rewind_t = 0;
    g_dj.deck[i].scratch_t = 0;
    g_dj.deck[i].reverse = false;
    g_dj.deck[i].auto_gain = 1.0;
  }
  for (int i = 0; i < 8; i++)
    g_dj.pads[i].t = 0;
  for (int i = 0; i < DJ_SAMPLER_SLOTS; i++)
    g_dj.sampler[i].playing = false;
  g_dj.bus_fade_t = 0;
  g_dj.bus_fade = 1.0;
  g_dj.fx[0].tail_blocks = 0;
  g_dj.fx[1].tail_blocks = 0;
  dj_record_finalize_locked();
  pthread_cond_broadcast(&g_dj.cond);
  pthread_mutex_unlock(&g_dj.mu);
}

/* ------------------------------------------------------------------ */
/* DJ track analysis: waveform peaks + BPM/beat grid at load           */
/* ------------------------------------------------------------------ */

/* Peaks: DJ_PEAKS buckets of max |mono| across the track, 0..100.
 * Tempo: onset-envelope autocorrelation. Energy is measured in
 * 512-frame hops (~10.7 ms); the onset signal is the positive
 * energy flux (log-compressed so a loud chorus does not drown the
 * beat), mean-removed, then autocorrelated over lags for
 * 60..180 BPM with a mild tempo prior centred on 120 (octave
 * guard). Confidence is the winning normalized autocorrelation;
 * below the floor the deck reports bpm 0 — sync/loop refuse rather
 * than guess. Beat offset is the grid phase whose beat positions
 * collect the most onset energy. This is a real estimate, not a
 * guarantee: rubato/ambient/broken-beat tracks can land on half or
 * double time, which is why confidence rides along in status. */
/* Musical key estimate: chroma via Goertzel filters at every
 * semitone from C2..C7 over up to 60 Hann windows spread across the
 * track, folded to 12 pitch classes, correlated against the
 * Krumhansl-Schmuckler major/minor profiles for all 24 keys.
 * Confidence is the winning correlation scaled by its margin over
 * the runner-up; silence / atonal material reports root -1 rather
 * than inventing a key. */
static void dj_detect_key(const int16_t *pcm, uint64_t frames,
                          int *root_out, int *mode_out, double *conf_out) {
  *root_out = -1;
  *mode_out = 0;
  *conf_out = 0;
  const int win = 8192;
  if (pcm == NULL || frames < (uint64_t)win * 2)
    return;
  double chroma[12] = {0};
  double hann[8192];
  for (int i = 0; i < win; i++)
    hann[i] = 0.5 - 0.5 * cos(2.0 * M_PI * i / (win - 1));
  int windows = 60;
  uint64_t span = frames - win;
  double total_energy = 0;
  for (int w = 0; w < windows; w++) {
    uint64_t start = span * (uint64_t)w / (uint64_t)windows;
    /* Skip near-silent windows (intros/breakdowns). */
    double e = 0;
    for (int i = 0; i < win; i += 16) {
      double m = (pcm[(start + i) * 2] + pcm[(start + i) * 2 + 1]) / 65536.0;
      e += m * m;
    }
    if (e < 0.02)
      continue;
    total_energy += e;
    for (int midi = 36; midi <= 84; midi++) {
      double freq = 440.0 * pow(2.0, (midi - 69) / 12.0);
      double omega = 2.0 * M_PI * freq / DJ_RATE;
      double coeff = 2.0 * cos(omega);
      double s1 = 0, s2 = 0;
      for (int i = 0; i < win; i++) {
        double x = (pcm[(start + i) * 2] + pcm[(start + i) * 2 + 1]) /
                   65536.0 * hann[i];
        double s = x + coeff * s1 - s2;
        s2 = s1;
        s1 = s;
      }
      double power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
      if (power < 0)
        power = 0;
      /* Weight down the extremes: bass fundamentals and high
       * harmonics both skew chroma if taken at face value. */
      double weight = midi < 48 ? 0.5 : midi > 72 ? 0.6 : 1.0;
      chroma[midi % 12] += sqrt(power) * weight;
    }
  }
  if (total_energy <= 0)
    return;
  double sum = 0;
  for (int i = 0; i < 12; i++)
    sum += chroma[i];
  if (sum <= 0)
    return;
  for (int i = 0; i < 12; i++)
    chroma[i] /= sum;
  static const double major_profile[12] = {6.35, 2.23, 3.48, 2.33,
                                           4.38, 4.09, 2.52, 5.19,
                                           2.39, 3.66, 2.29, 2.88};
  static const double minor_profile[12] = {6.33, 2.68, 3.52, 5.38,
                                           2.60, 3.53, 2.54, 4.75,
                                           3.98, 2.69, 3.34, 3.17};
  double best = -1, second = -1;
  int best_root = -1, best_mode = 0;
  for (int mode = 0; mode < 2; mode++) {
    const double *profile = mode ? minor_profile : major_profile;
    double pmean = 0;
    for (int i = 0; i < 12; i++)
      pmean += profile[i];
    pmean /= 12;
    double pvar = 0;
    for (int i = 0; i < 12; i++)
      pvar += (profile[i] - pmean) * (profile[i] - pmean);
    for (int root = 0; root < 12; root++) {
      double cmean = 1.0 / 12;
      double num = 0, cvar = 0;
      for (int i = 0; i < 12; i++) {
        double c = chroma[(root + i) % 12];
        num += (c - cmean) * (profile[i] - pmean);
        cvar += (c - cmean) * (c - cmean);
      }
      double corr = num / sqrt(cvar * pvar + 1e-18);
      if (corr > best) {
        second = best;
        best = corr;
        best_root = root;
        best_mode = mode;
      } else if (corr > second) {
        second = corr;
      }
    }
  }
  if (best_root < 0 || best < 0.35)
    return;
  double margin = second > 0 ? (best - second) / best : 1.0;
  *root_out = best_root;
  *mode_out = best_mode;
  *conf_out = best * (0.5 + 0.5 * margin);
  if (*conf_out > 1)
    *conf_out = 1;
}

static const char *dj_key_name(int root, int mode, char *buf, size_t cap) {
  static const char *names[12] = {"C",  "C#", "D",  "D#", "E",  "F",
                                  "F#", "G",  "G#", "A",  "A#", "B"};
  if (root < 0 || root > 11) {
    snprintf(buf, cap, "%s", "");
    return buf;
  }
  snprintf(buf, cap, "%s %s", names[root], mode ? "minor" : "major");
  return buf;
}

/* Camelot wheel code (harmonic mixing): 8B = C major, 8A = A minor,
 * fifths around the wheel. */
static const char *dj_camelot(int root, int mode, char *buf, size_t cap) {
  static const char *major[12] = {"8B", "3B", "10B", "5B", "12B", "7B",
                                  "2B", "9B", "4B",  "11B", "6B", "1B"};
  static const char *minor[12] = {"5A", "12A", "7A", "2A", "9A",  "4A",
                                  "11A", "6A", "1A", "8A", "3A",  "10A"};
  if (root < 0 || root > 11) {
    snprintf(buf, cap, "%s", "");
    return buf;
  }
  snprintf(buf, cap, "%s", mode ? minor[root] : major[root]);
  return buf;
}

static void dj_analyze_track(const int16_t *pcm, uint64_t frames,
                             double *bpm_out, double *conf_out,
                             double *beat_offset_out,
                             uint8_t peaks_out[DJ_PEAKS],
                             int *key_root_out, int *key_mode_out,
                             double *key_conf_out) {
  *bpm_out = 0;
  *conf_out = 0;
  *beat_offset_out = 0;
  *key_root_out = -1;
  *key_mode_out = 0;
  *key_conf_out = 0;
  memset(peaks_out, 0, DJ_PEAKS);
  if (pcm == NULL || frames == 0)
    return;
  for (int b = 0; b < DJ_PEAKS; b++) {
    uint64_t start = frames * (uint64_t)b / DJ_PEAKS;
    uint64_t end = frames * (uint64_t)(b + 1) / DJ_PEAKS;
    if (end <= start)
      end = start + 1;
    if (end > frames)
      end = frames;
    int peak = 0;
    for (uint64_t i = start; i < end; i++) {
      int l = pcm[i * 2], r = pcm[i * 2 + 1];
      int m = (l < 0 ? -l : l) + (r < 0 ? -r : r);
      if (m > peak)
        peak = m;
    }
    int v = peak * 100 / 65536;
    peaks_out[b] = (uint8_t)(v > 100 ? 100 : v);
  }
  dj_detect_key(pcm, frames, key_root_out, key_mode_out, key_conf_out);
  const int hop = 512;
  size_t hops = (size_t)(frames / (uint64_t)hop);
  if (hops < 400) /* under ~4.3 s: not enough beats to judge */
    return;
  double *onset = calloc(hops, sizeof(double));
  if (onset == NULL)
    return;
  double prev_energy = 0, onset_sum = 0;
  for (size_t h = 0; h < hops; h++) {
    double acc = 0;
    const int16_t *p = pcm + h * (size_t)hop * 2;
    for (int i = 0; i < hop; i++) {
      double m = ((double)p[i * 2] + (double)p[i * 2 + 1]) / 65536.0;
      acc += m * m;
    }
    double energy = log1p(acc / hop * 400.0);
    double flux = energy - prev_energy;
    prev_energy = energy;
    onset[h] = flux > 0 ? flux : 0;
    onset_sum += onset[h];
  }
  if (onset_sum <= 0.001) {
    free(onset);
    return;
  }
  double mean = onset_sum / (double)hops;
  double norm = 0;
  for (size_t h = 0; h < hops; h++) {
    onset[h] -= mean;
    norm += onset[h] * onset[h];
  }
  if (norm <= 0) {
    free(onset);
    return;
  }
  /* Lag range: 180 BPM (period 0.333 s) .. 60 BPM (1.0 s). */
  int lag_min = (int)(0.3333 * DJ_RATE / hop);
  int lag_max = (int)(1.0 * DJ_RATE / hop);
  double best_score = -1, best_corr = 0;
  int best_lag = 0;
  double scores[128];
  for (int lag = lag_min; lag <= lag_max && lag < 128; lag++) {
    double corr = 0;
    for (size_t h = 0; h + (size_t)lag < hops; h++)
      corr += onset[h] * onset[h + (size_t)lag];
    corr /= norm;
    double bpm = 60.0 * DJ_RATE / ((double)lag * hop);
    double prior = exp(-0.5 * pow((bpm - 120.0) / 70.0, 2.0));
    double score = corr * (0.55 + 0.45 * prior);
    scores[lag] = score;
    if (score > best_score) {
      best_score = score;
      best_corr = corr;
      best_lag = lag;
    }
  }
  if (best_lag == 0 || best_corr < 0.18) {
    free(onset);
    return;
  }
  /* Parabolic interpolation for a fractional lag (finer BPM). */
  double frac_lag = best_lag;
  if (best_lag > lag_min && best_lag < lag_max) {
    double a = scores[best_lag - 1], b = scores[best_lag],
           c = scores[best_lag + 1];
    double denom = a - 2 * b + c;
    if (denom != 0) {
      double shift = 0.5 * (a - c) / denom;
      if (shift > -1 && shift < 1)
        frac_lag = best_lag + shift;
    }
  }
  double bpm = 60.0 * DJ_RATE / (frac_lag * hop);
  /* Beat phase: offset (in hops) whose grid collects most onset. */
  int best_offset = 0;
  double best_phase = -1;
  for (int off = 0; off < best_lag; off++) {
    double sum = 0;
    for (size_t h = (size_t)off; h < hops; h += (size_t)best_lag)
      sum += onset[h] + mean;
    if (sum > best_phase) {
      best_phase = sum;
      best_offset = off;
    }
  }
  free(onset);
  *bpm_out = bpm;
  *conf_out = best_corr > 1 ? 1 : best_corr;
  *beat_offset_out = (double)best_offset * hop / DJ_RATE;
}

/* ------------------------------------------------------------------ */
/* DJ status JSON + command handlers                                   */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Per-track persistence: cues / hot cues / loop / grid / BPM / key    */
/* survive reloads and restarts. One small key=value file per track   */
/* under SEVYN_DJ_STATE_DIR (default /data/.sevyn/dj-tracks), named   */
/* by an FNV-1a hash of the path; the path itself is stored inside    */
/* and verified on load, so a hash collision can never restore the    */
/* wrong track's cues. Writes are tmp+rename (never a torn file).     */
/* ------------------------------------------------------------------ */

static uint64_t dj_path_hash(const char *path) {
  uint64_t h = 1469598103934665603ULL;
  for (const unsigned char *p = (const unsigned char *)path; *p; p++) {
    h ^= *p;
    h *= 1099511628211ULL;
  }
  return h;
}

static bool dj_state_dir(char *buf, size_t cap) {
  const char *env = getenv("SEVYN_DJ_STATE_DIR");
  if (env != NULL && env[0] != '\0') {
    if (snprintf(buf, cap, "%s", env) >= (int)cap)
      return false;
    return true;
  }
  if (snprintf(buf, cap, "/data/.sevyn/dj-tracks") >= (int)cap)
    return false;
  return true;
}

static bool dj_state_path(const char *track_path, char *buf, size_t cap) {
  char dir[512];
  if (!dj_state_dir(dir, sizeof(dir)))
    return false;
  return snprintf(buf, cap, "%s/%016llx.track", dir,
                  (unsigned long long)dj_path_hash(track_path)) < (int)cap;
}

static void dj_state_mkdir(void) {
  char dir[512];
  if (!dj_state_dir(dir, sizeof(dir)))
    return;
  /* mkdir -p for the (short, known) chain. */
  char tmp[512];
  snprintf(tmp, sizeof(tmp), "%s", dir);
  for (char *p = tmp + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      mkdir(tmp, 0755);
      *p = '/';
    }
  }
  mkdir(tmp, 0755);
}

/* Save a deck's per-track state. Must hold g_dj.mu. Failure is
 * recorded in persist_error and reported in status, never fatal. */
static void dj_track_save_locked(dj_deck_t *d) {
  if (!d->loaded || d->path == NULL)
    return;
  char file[640], tmp[672];
  if (!dj_state_path(d->path, file, sizeof(file)))
    return;
  dj_state_mkdir();
  snprintf(tmp, sizeof(tmp), "%s.tmp", file);
  FILE *fp = fopen(tmp, "w");
  if (fp == NULL) {
    snprintf(g_dj.persist_error, sizeof(g_dj.persist_error),
             "cannot save track state: %s", strerror(errno));
    return;
  }
  fprintf(fp, "path=%s\n", d->path);
  fprintf(fp, "bpm=%.3f\nbpm_confidence=%.3f\nbeat_offset=%.4f\n",
          d->bpm, d->bpm_confidence, d->beat_offset_sec);
  fprintf(fp, "grid_manual=%d\n", d->grid_manual ? 1 : 0);
  fprintf(fp, "key_root=%d\nkey_mode=%d\nkey_confidence=%.3f\n",
          d->key_root, d->key_mode, d->key_confidence);
  fprintf(fp, "key_manual=%d\nkey_shift=%d\n", d->key_manual ? 1 : 0,
          d->key_shift);
  fprintf(fp, "cue=%.4f\n", d->cue / DJ_RATE);
  fprintf(fp, "hot_cues=");
  for (int i = 0; i < DJ_HOT_CUES; i++)
    fprintf(fp, "%s%.4f", i ? "," : "",
            d->hot_cues[i] >= 0 ? d->hot_cues[i] / DJ_RATE : -1.0);
  fprintf(fp, "\nloop_active=%d\nloop_beats=%.2f\nloop_start=%.4f\n"
              "loop_end=%.4f\n",
          d->loop_active ? 1 : 0, d->loop_beats,
          d->loop_start / DJ_RATE, d->loop_end / DJ_RATE);
  bool ok = fclose(fp) == 0 && rename(tmp, file) == 0;
  if (!ok) {
    unlink(tmp);
    snprintf(g_dj.persist_error, sizeof(g_dj.persist_error),
             "cannot save track state: %s", strerror(errno));
  } else {
    g_dj.persist_error[0] = '\0';
    d->persisted = true;
  }
}

/* Restore saved state onto a freshly loaded deck. Manual grid/key
 * override the fresh analysis; cues/hot cues/loop/key-shift always
 * restore. Returns true when an entry matched. Must hold g_dj.mu. */
static bool dj_track_restore_locked(dj_deck_t *d) {
  if (d->path == NULL)
    return false;
  char file[640];
  if (!dj_state_path(d->path, file, sizeof(file)))
    return false;
  FILE *fp = fopen(file, "r");
  if (fp == NULL)
    return false;
  char line[4096];
  bool matched = false;
  double bpm = -1, bpm_conf = 0, offset = 0;
  int grid_manual = 0, key_root = -2, key_mode = 0, key_manual = 0;
  double key_conf = 0;
  while (fgets(line, sizeof(line), fp) != NULL) {
    char *eq = strchr(line, '=');
    if (eq == NULL)
      continue;
    *eq = '\0';
    char *val = eq + 1;
    val[strcspn(val, "\r\n")] = '\0';
    if (strcmp(line, "path") == 0) {
      matched = strcmp(val, d->path) == 0;
      if (!matched)
        break; /* hash collision: not this track's entry */
    } else if (strcmp(line, "bpm") == 0) {
      bpm = strtod(val, NULL);
    } else if (strcmp(line, "bpm_confidence") == 0) {
      bpm_conf = strtod(val, NULL);
    } else if (strcmp(line, "beat_offset") == 0) {
      offset = strtod(val, NULL);
    } else if (strcmp(line, "grid_manual") == 0) {
      grid_manual = atoi(val);
    } else if (strcmp(line, "key_root") == 0) {
      key_root = atoi(val);
    } else if (strcmp(line, "key_mode") == 0) {
      key_mode = atoi(val);
    } else if (strcmp(line, "key_confidence") == 0) {
      key_conf = strtod(val, NULL);
    } else if (strcmp(line, "key_manual") == 0) {
      key_manual = atoi(val);
    } else if (strcmp(line, "key_shift") == 0) {
      int ks = atoi(val);
      d->key_shift = ks < -12 ? -12 : ks > 12 ? 12 : ks;
    } else if (strcmp(line, "cue") == 0) {
      double cue = strtod(val, NULL);
      if (cue >= 0 && cue <= d->frames / (double)DJ_RATE)
        d->cue = cue * DJ_RATE;
    } else if (strcmp(line, "hot_cues") == 0) {
      char *save = NULL;
      int i = 0;
      for (char *t = strtok_r(val, ",", &save); t && i < DJ_HOT_CUES;
           t = strtok_r(NULL, ",", &save), i++) {
        double hc = strtod(t, NULL);
        d->hot_cues[i] =
            hc >= 0 && hc <= d->frames / (double)DJ_RATE ? hc * DJ_RATE
                                                          : -1;
      }
    } else if (strcmp(line, "loop_active") == 0) {
      d->loop_active = atoi(val) != 0;
    } else if (strcmp(line, "loop_beats") == 0) {
      d->loop_beats = strtod(val, NULL);
    } else if (strcmp(line, "loop_start") == 0) {
      d->loop_start = strtod(val, NULL) * DJ_RATE;
    } else if (strcmp(line, "loop_end") == 0) {
      d->loop_end = strtod(val, NULL) * DJ_RATE;
    }
  }
  fclose(fp);
  if (!matched)
    return false;
  if (grid_manual && bpm > 0) {
    d->bpm = bpm;
    d->bpm_confidence = bpm_conf;
    d->beat_offset_sec = offset;
    d->grid_manual = true;
  }
  if (key_manual && key_root >= 0 && key_root <= 11) {
    d->key_root = key_root;
    d->key_mode = key_mode ? 1 : 0;
    d->key_confidence = key_conf;
    d->key_manual = true;
  }
  if (d->loop_active &&
      (d->loop_end <= d->loop_start ||
       d->loop_end > (double)d->frames)) {
    d->loop_active = false;
    d->loop_beats = 0;
  }
  d->persisted = true;
  return true;
}

static void dj_track_forget_locked(dj_deck_t *d) {
  if (d->path == NULL)
    return;
  char file[640];
  if (dj_state_path(d->path, file, sizeof(file)))
    unlink(file);
  d->persisted = false;
}

/* Set history: every track that actually starts playing (manual play
 * from cue/top or an automix transition into it), newest last,
 * capped. Must hold g_dj.mu. */
static void dj_history_add_locked(int deck_idx) {
  dj_deck_t *d = &g_dj.deck[deck_idx];
  if (!d->loaded || d->path == NULL)
    return;
  if (g_dj.history_len > 0) {
    dj_history_entry_t *last = &g_dj.history[g_dj.history_len - 1];
    if (last->deck == deck_idx && last->path &&
        strcmp(last->path, d->path) == 0 &&
        time(NULL) - last->started_at < 5)
      return; /* same start reported twice */
  }
  if (g_dj.history_len == DJ_HISTORY_MAX) {
    free(g_dj.history[0].path);
    memmove(&g_dj.history[0], &g_dj.history[1],
            (DJ_HISTORY_MAX - 1) * sizeof(dj_history_entry_t));
    g_dj.history_len--;
  }
  dj_history_entry_t *e = &g_dj.history[g_dj.history_len++];
  e->path = strdup(d->path);
  e->deck = deck_idx;
  e->started_at = (int64_t)time(NULL);
  e->bpm = d->bpm;
  e->key_root = d->key_root;
  e->key_mode = d->key_mode;
}

static const char *dj_fx_name(int type) {
  switch (type) {
  case 1: return "echo";
  case 2: return "reverb";
  case 3: return "flanger";
  case 4: return "phaser";
  case 5: return "gate";
  case 6: return "crush";
  default: return "off";
  }
}

static int dj_fx_type_from_name(const char *name) {
  if (strcmp(name, "off") == 0) return 0;
  if (strcmp(name, "echo") == 0) return 1;
  if (strcmp(name, "reverb") == 0) return 2;
  if (strcmp(name, "flanger") == 0) return 3;
  if (strcmp(name, "phaser") == 0) return 4;
  if (strcmp(name, "gate") == 0) return 5;
  if (strcmp(name, "crush") == 0) return 6;
  return -1;
}

/* Append formatted text; returns new length (clamped to cap-1). */
static int dj_json_cat(char *out, size_t cap, int n, const char *fmt, ...) {
  if (n < 0)
    n = 0;
  if ((size_t)n >= cap)
    return (int)cap - 1;
  va_list ap;
  va_start(ap, fmt);
  int wrote = vsnprintf(out + n, cap - (size_t)n, fmt, ap);
  va_end(ap);
  if (wrote < 0)
    return n;
  n += wrote;
  if ((size_t)n >= cap)
    n = (int)cap - 1;
  return n;
}

static int dj_fx_json(char *out, size_t cap, dj_fx_unit_t *u) {
  const char *assign = u->assign == 1   ? "A"
                       : u->assign == 2 ? "B"
                                        : "BOTH";
  return snprintf(out, cap,
                  "{\"type\":\"%s\",\"assign\":\"%s\",\"wet\":%d,"
                  "\"param\":%.2f,\"beatDiv\":%.3f,\"insert\":%s}",
                  dj_fx_name(u->type), assign, u->wet, u->param,
                  u->beat_div, dj_fx_is_insert(u->type) ? "true" : "false");
}

/* Writes the dj object (no trailing newline). Returns length.
 * Additive over the original shape: every pre-existing field keeps
 * its name and meaning; new subsystems ride along as new fields. */
static int dj_status_json(char *out, size_t cap) {
  pthread_mutex_lock(&g_dj.mu);
  char deck_json[2][3600];
  for (int i = 0; i < 2; i++) {
    dj_deck_t *d = &g_dj.deck[i];
    dj_deck_t *other = &g_dj.deck[1 - i];
    char path_esc[1024] = "";
    if (d->path)
      json_escape_into(path_esc, sizeof(path_esc), d->path);
    char hot[256];
    int hn = snprintf(hot, sizeof(hot), "[");
    for (int h = 0; h < DJ_HOT_CUES; h++)
      hn += snprintf(hot + hn, sizeof(hot) - (size_t)hn, "%s%.3f",
                     h ? "," : "",
                     d->hot_cues[h] >= 0 ? d->hot_cues[h] / DJ_RATE : -1.0);
    snprintf(hot + hn, sizeof(hot) - (size_t)hn, "]");
    bool synced = d->loaded && other->loaded && d->bpm > 0 &&
                  other->bpm > 0 &&
                  fabs(d->bpm * (1 + d->pitch_pct / 100.0) -
                       other->bpm * (1 + other->pitch_pct / 100.0)) < 0.6;
    char key_buf[24], camelot_buf[8], eff_key_buf[24], eff_cam_buf[8];
    dj_key_name(d->key_root, d->key_mode, key_buf, sizeof(key_buf));
    dj_camelot(d->key_root, d->key_mode, camelot_buf, sizeof(camelot_buf));
    /* Effective key: key-shift always applies; varispeed pitch only
     * when key-lock is off. */
    int eff_root = -1;
    if (d->key_root >= 0) {
      double semis = d->key_shift +
                     (d->keylock
                          ? 0
                          : 12.0 * log2(1.0 + d->pitch_pct / 100.0));
      eff_root = ((d->key_root + (int)lround(semis)) % 12 + 12) % 12;
    }
    dj_key_name(eff_root, d->key_mode, eff_key_buf, sizeof(eff_key_buf));
    dj_camelot(eff_root, d->key_mode, eff_cam_buf, sizeof(eff_cam_buf));
    double beat_phase = 0;
    if (d->bpm > 0) {
      double beat = 60.0 / d->bpm;
      beat_phase = fmod(d->pos / DJ_RATE - d->beat_offset_sec, beat) / beat;
      if (beat_phase < 0)
        beat_phase += 1;
    }
    snprintf(deck_json[i], sizeof(deck_json[i]),
             "{\"loaded\":%s,\"playing\":%s,\"ended\":%s,\"path\":\"%s\","
             "\"format\":\"%s\",\"positionSec\":%.3f,\"durationSec\":%.3f,"
             "\"cueSec\":%.3f,\"pitchPct\":%.2f,\"channel\":%d,"
             "\"eqDb\":[%.1f,%.1f,%.1f],\"filter\":%d,"
             "\"bpm\":%.2f,\"bpmConfidence\":%.3f,\"beatOffsetSec\":%.3f,"
             "\"beatPhase\":%.3f,\"gridManual\":%s,"
             "\"synced\":%s,\"hotCues\":%s,"
             "\"loop\":{\"active\":%s,\"beats\":%.2f,\"startSec\":%.3f,"
             "\"endSec\":%.3f,\"inSec\":%.3f},"
             "\"key\":\"%s\",\"keyRoot\":%d,\"keyMode\":\"%s\","
             "\"camelot\":\"%s\",\"keyConfidence\":%.3f,\"keyManual\":%s,"
             "\"keyShift\":%d,\"keyLock\":%s,\"effectiveKey\":\"%s\","
             "\"effectiveCamelot\":\"%s\","
             "\"reverse\":%s,\"quantize\":%s,\"slip\":%s,"
             "\"slipActive\":%s,\"slipPositionSec\":%.3f,"
             "\"nudgePct\":%.2f,\"peak\":%.3f,\"rms\":%.3f,"
             "\"autoGain\":%.3f,\"persisted\":%s}",
             d->loaded ? "true" : "false", d->playing ? "true" : "false",
             d->ended ? "true" : "false", path_esc, d->format,
             d->frames ? d->pos / DJ_RATE : 0.0,
             d->frames / (double)DJ_RATE, d->cue / DJ_RATE, d->pitch_pct,
             d->channel, d->eq_db[0], d->eq_db[1], d->eq_db[2], d->filter,
             d->bpm, d->bpm_confidence, d->beat_offset_sec, beat_phase,
             d->grid_manual ? "true" : "false",
             synced ? "true" : "false", hot,
             d->loop_active ? "true" : "false", d->loop_beats,
             d->loop_start / DJ_RATE, d->loop_end / DJ_RATE,
             d->loop_in >= 0 ? d->loop_in / DJ_RATE : -1.0,
             key_buf, d->key_root, d->key_mode ? "minor" : "major",
             camelot_buf, d->key_confidence,
             d->key_manual ? "true" : "false", d->key_shift,
             d->keylock ? "true" : "false", eff_key_buf, eff_cam_buf,
             d->reverse ? "true" : "false",
             d->quantize ? "true" : "false", d->slip ? "true" : "false",
             d->slip_active ? "true" : "false",
             d->slip_active ? d->slip_pos / DJ_RATE : -1.0,
             d->nudge_t > 0 ? d->nudge_pct : 0.0, d->peak, d->rms,
             d->auto_gain, d->persisted ? "true" : "false");
  }
  int pads_active = 0;
  for (int i = 0; i < 8; i++)
    if (g_dj.pads[i].t > 0)
      pads_active++;
  char err_esc[512], bc_err_esc[512], bc_url_esc[2048], bc_sess_esc[256];
  json_escape_into(err_esc, sizeof(err_esc), g_dj.error);
  json_escape_into(bc_err_esc, sizeof(bc_err_esc), g_dj.bc_error);
  json_escape_into(bc_url_esc, sizeof(bc_url_esc), g_dj.bc_url);
  json_escape_into(bc_sess_esc, sizeof(bc_sess_esc), g_dj.bc_session);
  char fx_json[2][256];
  dj_fx_json(fx_json[0], sizeof(fx_json[0]), &g_dj.fx[0]);
  dj_fx_json(fx_json[1], sizeof(fx_json[1]), &g_dj.fx[1]);
  char mic_err_esc[512], rec_path_esc[2048], rec_err_esc[512];
  char auto_err_esc[512], persist_err_esc[512], jingle_esc[2048];
  json_escape_into(mic_err_esc, sizeof(mic_err_esc), g_dj.mic_error);
  json_escape_into(rec_path_esc, sizeof(rec_path_esc), g_dj.rec_path);
  json_escape_into(rec_err_esc, sizeof(rec_err_esc), g_dj.rec_error);
  json_escape_into(auto_err_esc, sizeof(auto_err_esc), g_dj.auto_error);
  json_escape_into(persist_err_esc, sizeof(persist_err_esc),
                   g_dj.persist_error);
  json_escape_into(jingle_esc, sizeof(jingle_esc),
                   g_dj.auto_jingle_path ? g_dj.auto_jingle_path : "");
  double limiter_gr_db = 20.0 * log10(g_dj.limiter_gain + 1e-9);
  int n = snprintf(
      out, cap,
      "{\"active\":%s,\"masterAvailable\":%s,\"master\":%d,\"peak\":%.3f,"
      "\"rms\":%.3f,\"error\":\"%s\",\"decks\":[%s,%s],"
      "\"xfader\":%d,\"xfaderCurve\":\"%s\","
      "\"fx\":%s,\"fx2\":%s,"
      "\"padsActive\":%d,"
      "\"mic\":{\"on\":%s,\"level\":%d,\"duck\":%d,\"talkover\":%s,"
      "\"ducking\":%.3f,\"peak\":%.3f,\"frames\":%llu,\"underruns\":%llu,"
      "\"error\":\"%s\"},"
      "\"meters\":{\"masterPeak\":%.3f,\"masterRms\":%.3f,"
      "\"monitorPeak\":%.3f,\"deckPeak\":[%.3f,%.3f],"
      "\"deckRms\":[%.3f,%.3f],\"micPeak\":%.3f,"
      "\"gainReductionDb\":%.2f},"
      "\"dynamics\":{\"limiter\":{\"on\":%s,\"ceilingDb\":%.2f,"
      "\"gainReductionDb\":%.2f},\"compressor\":{\"on\":%s,"
      "\"thresholdDb\":%.1f,\"ratio\":%.2f,\"gainReductionDb\":%.2f},"
      "\"agc\":{\"on\":%s,\"targetDb\":%.1f,\"gainDb\":%.2f}},"
      "\"pfl\":{\"deck\":%s,\"active\":%s,\"monitorOnly\":true,"
      "\"broadcastUnaffected\":true},"
      "\"record\":{\"active\":%s,\"path\":\"%s\",\"frames\":%llu,"
      "\"durationSec\":%.3f,\"error\":\"%s\"},"
      "\"persistError\":\"%s\",",
      dj_any_active_locked() ? "true" : "false",
      g_dj.master_available ? "true" : "false", g_dj.master, g_dj.peak,
      g_dj.rms, err_esc, deck_json[0], deck_json[1], g_dj.xfader,
      g_dj.xfader_sharp ? "sharp" : "smooth", fx_json[0], fx_json[1],
      pads_active, g_dj.mic_on ? "true" : "false", g_dj.mic_level,
      g_dj.mic_duck, g_dj.mic_talkover ? "true" : "false",
      1.0 - g_dj.duck_gain, g_dj.mic_peak,
      (unsigned long long)g_dj.mic_frames,
      (unsigned long long)g_dj.mic_underruns, mic_err_esc, g_dj.peak,
      g_dj.rms, g_dj.monitor_peak, g_dj.deck[0].peak, g_dj.deck[1].peak,
      g_dj.deck[0].rms, g_dj.deck[1].rms, g_dj.mic_peak,
      g_dj.comp_gain_db + limiter_gr_db,
      g_dj.limiter_on ? "true" : "false", g_dj.limiter_ceiling_db,
      limiter_gr_db, g_dj.comp_on ? "true" : "false",
      g_dj.comp_threshold_db, g_dj.comp_ratio, g_dj.comp_gain_db,
      g_dj.agc_on ? "true" : "false", g_dj.agc_target_db,
      g_dj.agc_gain_db,
      g_dj.pfl_deck == 0 ? "\"A\"" : g_dj.pfl_deck == 1 ? "\"B\"" : "null",
      g_dj.pfl_deck >= 0 ? "true" : "false",
      g_dj.rec_active ? "true" : "false", rec_path_esc,
      (unsigned long long)g_dj.rec_frames,
      g_dj.rec_frames / (double)DJ_RATE, rec_err_esc, persist_err_esc);
  /* Sampler slots */
  n = dj_json_cat(out, cap, n, "\"sampler\":{\"slots\":[");
  for (int i = 0; i < DJ_SAMPLER_SLOTS; i++) {
    dj_sampler_slot_t *s = &g_dj.sampler[i];
    char p_esc[1024] = "";
    if (s->path)
      json_escape_into(p_esc, sizeof(p_esc), s->path);
    n = dj_json_cat(out, cap, n,
                    "%s{\"loaded\":%s,\"playing\":%s,\"loop\":%s,"
                    "\"path\":\"%s\",\"gain\":%d,\"durationSec\":%.3f,"
                    "\"positionSec\":%.3f}",
                    i ? "," : "", s->loaded ? "true" : "false",
                    s->playing ? "true" : "false",
                    s->loop ? "true" : "false", p_esc, s->gain,
                    s->frames / (double)DJ_RATE,
                    s->loaded ? s->pos / DJ_RATE : 0.0);
  }
  n = dj_json_cat(out, cap, n, "]},");
  /* Automix + queue */
  double trans_progress = 0;
  if (g_dj.auto_trans_total > 0 && g_dj.auto_trans_t > 0)
    trans_progress = 1.0 - g_dj.auto_trans_t / g_dj.auto_trans_total;
  n = dj_json_cat(
      out, cap, n,
      "\"automix\":{\"on\":%s,\"mode\":\"%s\",\"state\":\"%s\","
      "\"crossfadeSec\":%.2f,\"fadeSec\":%.2f,\"currentDeck\":%s,"
      "\"nextDeck\":%s,\"queueLength\":%d,\"jinglePath\":\"%s\","
      "\"jingleEvery\":%d,\"tracksPlayed\":%d,"
      "\"transitionProgress\":%.3f,\"error\":\"%s\",\"queue\":[",
      g_dj.auto_on ? "true" : "false",
      g_dj.auto_mode == 1 ? "fade" : g_dj.auto_mode == 2 ? "cut"
                                                         : "crossfade",
      g_dj.auto_state, g_dj.auto_crossfade_sec, g_dj.auto_fade_sec,
      g_dj.auto_current == 0 ? "\"A\""
      : g_dj.auto_current == 1 ? "\"B\""
                               : "null",
      g_dj.auto_next == 0 ? "\"A\"" : g_dj.auto_next == 1 ? "\"B\"" : "null",
      g_dj.auto_queue_len, jingle_esc, g_dj.auto_jingle_every,
      g_dj.auto_tracks_played, trans_progress, auto_err_esc);
  for (int i = 0; i < g_dj.auto_queue_len; i++) {
    char p_esc[2048] = "";
    json_escape_into(p_esc, sizeof(p_esc), g_dj.auto_queue[i].path);
    n = dj_json_cat(out, cap, n, "%s{\"path\":\"%s\",\"jingle\":%s}",
                    i ? "," : "", p_esc,
                    g_dj.auto_queue[i].jingle ? "true" : "false");
  }
  n = dj_json_cat(out, cap, n, "]},");
  /* Set history (last 20 in status; DJHISTORY returns all) */
  n = dj_json_cat(out, cap, n, "\"history\":[");
  int hist_start = g_dj.history_len > 20 ? g_dj.history_len - 20 : 0;
  for (int i = hist_start; i < g_dj.history_len; i++) {
    dj_history_entry_t *e = &g_dj.history[i];
    char p_esc[2048] = "";
    if (e->path)
      json_escape_into(p_esc, sizeof(p_esc), e->path);
    char k_buf[24], c_buf[8];
    dj_key_name(e->key_root, e->key_mode, k_buf, sizeof(k_buf));
    dj_camelot(e->key_root, e->key_mode, c_buf, sizeof(c_buf));
    n = dj_json_cat(out, cap, n,
                    "%s{\"path\":\"%s\",\"deck\":\"%c\","
                    "\"startedAt\":%lld,\"bpm\":%.2f,\"key\":\"%s\","
                    "\"camelot\":\"%s\"}",
                    i > hist_start ? "," : "", p_esc, e->deck ? 'B' : 'A',
                    (long long)e->started_at, e->bpm, k_buf, c_buf);
  }
  n = dj_json_cat(out, cap, n, "],");
  n = dj_json_cat(
      out, cap, n,
      "\"broadcast\":{\"active\":%s,\"state\":\"%s\",\"url\":\"%s\","
      "\"session\":\"%s\",\"seq\":%llu,\"chunksSent\":%llu,\"drops\":%llu,"
      "\"errors\":%llu,\"error\":\"%s\"}}",
      g_dj.bc_active ? "true" : "false", g_dj.bc_state, bc_url_esc,
      bc_sess_esc, (unsigned long long)g_dj.bc_seq,
      (unsigned long long)g_dj.bc_chunks_sent,
      (unsigned long long)g_dj.bc_drops,
      (unsigned long long)g_dj.bc_errors, bc_err_esc);
  pthread_mutex_unlock(&g_dj.mu);
  return n;
}

static void dj_reply_ok(char *out, size_t cap) {
  char dj[49152];
  dj_status_json(dj, sizeof(dj));
  snprintf(out, cap, "{\"ok\":true,\"dj\":%s}\n", dj);
}

static int dj_parse_deck(const char *tok) {
  if (tok == NULL)
    return -1;
  if (strcmp(tok, "A") == 0 || strcmp(tok, "a") == 0)
    return 0;
  if (strcmp(tok, "B") == 0 || strcmp(tok, "b") == 0)
    return 1;
  return -1;
}

static bool dj_parse_double(const char *tok, double *out) {
  if (tok == NULL || tok[0] == '\0')
    return false;
  char *end = NULL;
  double v = strtod(tok, &end);
  if (end == tok || *end != '\0' || !isfinite(v))
    return false;
  *out = v;
  return true;
}

static double dj_clamp(double v, double lo, double hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/* Decode a whole file / finite URL into 48 kHz stereo s16 RAM.
 * Returns malloc'd PCM or NULL with code+err filled. */
static int16_t *dj_decode_track(const char *path, const char *auth_token,
                                uint64_t *frames_out, char *format_out,
                                const char **code_out, char *err,
                                size_t err_cap) {
  int is_stream = audio_decoder_is_stream_url(path);
  audio_decoder_t *dec =
      audio_decoder_open_auth(path, auth_token, err, err_cap);
  if (dec == NULL) {
    *code_out = "decode-error";
    if (strstr(err, "unsupported") != NULL)
      *code_out = "unsupported-format";
    else if (is_stream)
      *code_out = "stream-error";
    else if (strstr(err, "not found") != NULL)
      *code_out = "not-found";
    return NULL;
  }
  const audio_format_info_t *info = audio_decoder_info(dec);
  snprintf(format_out, 8, "%s", info->format);
  if (is_stream && info->duration_sec <= 0) {
    snprintf(err, err_cap,
             "live stream cannot load to a DJ deck (finite file or "
             "file URL only)");
    *code_out = "stream-error";
    audio_decoder_close(dec);
    return NULL;
  }
  if (info->duration_sec > 15.0 * 60.0) {
    snprintf(err, err_cap,
             "track is %.0f minutes; DJ decks hold at most 15 minutes",
             info->duration_sec / 60.0);
    *code_out = "out-of-range";
    audio_decoder_close(dec);
    return NULL;
  }
  uint32_t src_rate = info->sample_rate;
  uint16_t src_ch = info->channels;
  if (src_rate == 0 || src_ch == 0) {
    snprintf(err, err_cap, "decoder reported no sample rate/channels");
    *code_out = "decode-error";
    audio_decoder_close(dec);
    return NULL;
  }
  /* Staging buffer of native frames + resampled output, both grown
   * geometrically. Linear interpolation resample to DJ_RATE. */
  size_t stage_cap = 65536, stage_len = 0;
  int16_t *stage = malloc(stage_cap * src_ch * sizeof(int16_t));
  size_t out_cap = 1 << 20, out_len = 0;
  int16_t *out = malloc(out_cap * 2 * sizeof(int16_t));
  double src_pos = 0; /* fractional frame index into stage */
  bool eof = false, failed = false;
  if (stage == NULL || out == NULL)
    failed = true;
  while (!failed) {
    while (!eof && stage_len - (size_t)src_pos < 8192) {
      if (stage_len + 4096 > stage_cap) {
        /* Drop consumed frames before growing. */
        size_t consumed = (size_t)src_pos;
        if (consumed > 0) {
          memmove(stage, stage + consumed * src_ch,
                  (stage_len - consumed) * src_ch * sizeof(int16_t));
          stage_len -= consumed;
          src_pos -= (double)consumed;
        }
        if (stage_len + 4096 > stage_cap) {
          stage_cap *= 2;
          int16_t *grown = realloc(stage, stage_cap * src_ch * sizeof(int16_t));
          if (grown == NULL) { failed = true; break; }
          stage = grown;
        }
      }
      int got = audio_decoder_read(dec, stage + stage_len * src_ch, 4096);
      if (got < 0) {
        const char *why = audio_decoder_last_error(dec);
        snprintf(err, err_cap, "%s",
                 why[0] != '\0' ? why : "decode error while loading deck");
        *code_out = is_stream ? "stream-error" : "decode-error";
        failed = true;
        break;
      }
      if (got == 0) {
        eof = true;
        break;
      }
      stage_len += (size_t)got;
    }
    if (failed)
      break;
    double step = (double)src_rate / DJ_RATE;
    while (src_pos + 1 < (double)stage_len) {
      if (out_len >= DJ_MAX_FRAMES) {
        snprintf(err, err_cap,
                 "track exceeds the 15-minute DJ deck limit");
        *code_out = "out-of-range";
        failed = true;
        break;
      }
      if (out_len == out_cap) {
        out_cap *= 2;
        int16_t *grown = realloc(out, out_cap * 2 * sizeof(int16_t));
        if (grown == NULL) { failed = true; break; }
        out = grown;
      }
      size_t idx = (size_t)src_pos;
      double frac = src_pos - (double)idx;
      for (int ch = 0; ch < 2; ch++) {
        uint16_t sc = src_ch == 1 ? 0 : (uint16_t)ch;
        double s0 = stage[idx * src_ch + sc];
        double s1 = stage[(idx + 1) * src_ch + sc];
        out[out_len * 2 + ch] = (int16_t)(s0 + (s1 - s0) * frac);
      }
      out_len++;
      src_pos += step;
    }
    if (eof)
      break;
  }
  free(stage);
  audio_decoder_close(dec);
  if (failed) {
    free(out);
    if (*code_out == NULL) {
      *code_out = "decode-error";
      snprintf(err, err_cap, "out of memory loading DJ deck");
    }
    return NULL;
  }
  if (out_len < 2) {
    free(out);
    snprintf(err, err_cap, "track decoded to no audio frames");
    *code_out = "decode-error";
    return NULL;
  }
  *frames_out = out_len;
  return out;
}

/* Decode + analyse + install a track on a deck (shared by DJLOAD
 * and the automix worker). Decode/analysis run off the mix lock.
 * Returns 0 or -1 with code/err filled. */
static int dj_load_deck(int deck, const char *path, const char *auth_token,
                        const char **code_out, char *err, size_t err_cap) {
  char format[8] = "";
  uint64_t frames = 0;
  int16_t *pcm =
      dj_decode_track(path, auth_token, &frames, format, code_out, err,
                      err_cap);
  if (pcm == NULL)
    return -1;
  double bpm = 0, bpm_conf = 0, beat_offset = 0, key_conf = 0;
  int key_root = -1, key_mode = 0;
  uint8_t peaks[DJ_PEAKS];
  dj_analyze_track(pcm, frames, &bpm, &bpm_conf, &beat_offset, peaks,
                   &key_root, &key_mode, &key_conf);
  pthread_mutex_lock(&g_st.mu);
  stop_playback_locked();
  pthread_mutex_unlock(&g_st.mu);
  ensure_playback_switches_unmuted();
  pthread_mutex_lock(&g_dj.mu);
  dj_deck_t *d = &g_dj.deck[deck];
  free(d->pcm);
  free(d->path);
  d->pcm = pcm;
  d->path = strdup(path);
  snprintf(d->format, sizeof(d->format), "%s", format);
  d->frames = frames;
  d->pos = 0;
  d->cue = 0;
  d->loaded = true;
  d->playing = false;
  d->ended = false;
  d->rewind_t = 0;
  d->scratch_t = 0;
  d->auto_gain = 1.0;
  dj_deck_clear_track_locked(d);
  d->bpm = bpm;
  d->bpm_confidence = bpm_conf;
  d->beat_offset_sec = beat_offset;
  d->key_root = key_root;
  d->key_mode = key_mode;
  d->key_confidence = key_conf;
  memcpy(d->peaks, peaks, sizeof(d->peaks));
  dj_track_restore_locked(d);
  for (int band = 0; band < 3; band++)
    for (int ch = 0; ch < 2; ch++)
      dj_biquad_clear_state(&d->eq[band][ch]);
  for (int ch = 0; ch < 2; ch++)
    dj_biquad_clear_state(&d->filt[ch]);
  dj_ensure_thread_locked();
  pthread_mutex_unlock(&g_dj.mu);
  char key_buf[24];
  log_line("dj: deck %c loaded %s (%s, %.1fs, bpm %.1f conf %.2f, key %s)",
           deck ? 'B' : 'A', path, format, frames / (double)DJ_RATE, bpm,
           bpm_conf, dj_key_name(key_root, key_mode, key_buf,
                                 sizeof(key_buf)));
  return 0;
}

/* ------------------------------------------------------------------ */
/* Automix worker: owns deck loading + transitions while automix is   */
/* on. Polls state every 50 ms; decode happens off the mix lock.      */
/* Flow: load queue head onto the idle deck (next), start it when the */
/* current deck nears its end (or on skip), ramp auto_gain in the     */
/* render path, then pause the old deck and preload the next item.    */
/* Jingles are queue items too: every N tracks the jingle is spliced  */
/* in as the next item, so it crossfades in and out like a track.     */
/* ------------------------------------------------------------------ */

static void dj_auto_queue_pop_locked(void) {
  if (g_dj.auto_queue_len <= 0)
    return;
  free(g_dj.auto_queue[0].path);
  free(g_dj.auto_queue[0].token);
  memmove(&g_dj.auto_queue[0], &g_dj.auto_queue[1],
          (size_t)(g_dj.auto_queue_len - 1) * sizeof(dj_auto_item_t));
  g_dj.auto_queue_len--;
}

static bool dj_auto_queue_push_locked(const char *path,
                                      const char *token, bool jingle,
                                      bool front) {
  if (g_dj.auto_queue_len >= DJ_AUTO_QUEUE_MAX)
    return false;
  dj_auto_item_t *item;
  if (front) {
    memmove(&g_dj.auto_queue[1], &g_dj.auto_queue[0],
            (size_t)g_dj.auto_queue_len * sizeof(dj_auto_item_t));
    item = &g_dj.auto_queue[0];
  } else {
    item = &g_dj.auto_queue[g_dj.auto_queue_len];
  }
  item->path = strdup(path);
  item->token = token ? strdup(token) : NULL;
  item->jingle = jingle;
  g_dj.auto_queue_len++;
  return true;
}

static void *dj_automix_worker(void *arg) {
  (void)arg;
  for (;;) {
    pthread_mutex_lock(&g_dj.mu);
    if (g_dj.auto_worker_stop || !g_dj.auto_on) {
      pthread_mutex_unlock(&g_dj.mu);
      break;
    }
    /* Adopt a manually playing deck as current. */
    if (g_dj.auto_current < 0) {
      for (int i = 0; i < 2; i++)
        if (g_dj.deck[i].playing) {
          g_dj.auto_current = i;
          snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "playing");
          break;
        }
    }
    int current = g_dj.auto_current;
    int next = g_dj.auto_next;
    bool transitioning = g_dj.auto_trans_t > 0;
    bool cur_playing = current >= 0 && g_dj.deck[current].playing;
    double cur_remaining =
        current >= 0 && g_dj.deck[current].loaded
            ? (g_dj.deck[current].frames - g_dj.deck[current].pos) /
                  (double)DJ_RATE
            : 0;
    bool cur_ended = current >= 0 &&
                     (!g_dj.deck[current].loaded ||
                      g_dj.deck[current].ended ||
                      (!cur_playing && cur_remaining <= 0.05));
    double trans_len = g_dj.auto_mode == 1   ? g_dj.auto_fade_sec
                       : g_dj.auto_mode == 2 ? 0
                                             : g_dj.auto_crossfade_sec;
    bool finalize_transition =
        !transitioning && g_dj.auto_trans_total > 0 &&
        strcmp(g_dj.auto_state, "transition") == 0 && current >= 0 &&
        next >= 0;
    bool want_transition =
        !transitioning && !finalize_transition && next >= 0 &&
        g_dj.deck[next].loaded &&
        (g_dj.auto_skip || cur_ended ||
         (cur_playing && cur_remaining <= trans_len + 0.1));
    bool want_preload = !transitioning && !finalize_transition && next < 0 &&
                        g_dj.auto_queue_len > 0;
    bool want_first = current < 0 && next < 0 &&
                      g_dj.auto_queue_len > 0 &&
                      !g_dj.deck[0].playing && !g_dj.deck[1].playing;
    char *load_path = NULL;
    char *load_token = NULL;
    int load_deck = -1;
    bool load_is_jingle = false;
    if (want_first || want_preload) {
      /* Jingle insertion: after every N tracks, splice the jingle in
       * front of the queue (once — it is consumed as an item). */
      if (want_preload && g_dj.auto_jingle_path != NULL &&
          g_dj.auto_jingle_every > 0 &&
          g_dj.auto_since_jingle >= g_dj.auto_jingle_every &&
          !g_dj.auto_queue[0].jingle) {
        dj_auto_queue_push_locked(g_dj.auto_jingle_path, NULL, true, true);
        g_dj.auto_since_jingle = 0;
      }
      load_deck = want_first ? 0 : (current == 0 ? 1 : 0);
      load_path = strdup(g_dj.auto_queue[0].path);
      load_token = g_dj.auto_queue[0].token
                       ? strdup(g_dj.auto_queue[0].token)
                       : NULL;
      load_is_jingle = g_dj.auto_queue[0].jingle;
      dj_auto_queue_pop_locked();
      if (current < 0)
        snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "loading");
    }
    if (want_transition) {
      g_dj.auto_skip = false;
      dj_deck_t *nd = &g_dj.deck[next];
      nd->pos = nd->cue;
      nd->ended = false;
      nd->playing = true;
      dj_history_add_locked(next);
      if (trans_len <= 0.05 || current < 0 || cur_ended) {
        if (current >= 0) {
          g_dj.deck[current].playing = false;
          g_dj.deck[current].auto_gain = 1.0;
        }
        nd->auto_gain = 1.0;
        g_dj.auto_current = next;
        g_dj.auto_next = -1;
        g_dj.auto_tracks_played++;
        g_dj.auto_current_is_jingle = g_dj.auto_next_is_jingle;
        g_dj.auto_next_is_jingle = false;
        if (!g_dj.auto_current_is_jingle)
          g_dj.auto_since_jingle++;
        snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "playing");
      } else {
        g_dj.auto_trans_total = trans_len;
        g_dj.auto_trans_t = trans_len;
        snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "transition");
      }
      dj_ensure_thread_locked();
    } else if (transitioning) {
      /* Render ramps the gains; completion is finalized below when
       * the ramp timer reaches zero. */
    } else if (finalize_transition) {
      g_dj.deck[current].playing = false;
      g_dj.deck[current].auto_gain = 1.0;
      g_dj.deck[next].auto_gain = 1.0;
      g_dj.auto_current = next;
      g_dj.auto_next = -1;
      g_dj.auto_trans_total = 0;
      g_dj.auto_tracks_played++;
      g_dj.auto_current_is_jingle = g_dj.auto_next_is_jingle;
      g_dj.auto_next_is_jingle = false;
      if (!g_dj.auto_current_is_jingle)
        g_dj.auto_since_jingle++;
      snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "playing");
    } else if (current >= 0 && cur_ended && next < 0 &&
               g_dj.auto_queue_len == 0 && !want_preload) {
      snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "idle");
      g_dj.auto_current = -1;
    } else if (current < 0 && g_dj.auto_queue_len == 0 && next < 0) {
      snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "idle");
    }
    pthread_mutex_unlock(&g_dj.mu);

    if (load_path != NULL) {
      char err[256] = "";
      const char *code = NULL;
      int rc = dj_load_deck(load_deck, load_path, load_token, &code,
                            err, sizeof(err));
      pthread_mutex_lock(&g_dj.mu);
      if (!g_dj.auto_worker_stop && g_dj.auto_on) {
        if (rc != 0) {
          snprintf(g_dj.auto_error, sizeof(g_dj.auto_error),
                   "automix could not load %s: %s", load_path, err);
          snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "error");
          log_line("dj: %s", g_dj.auto_error);
        } else {
          g_dj.auto_error[0] = '\0';
          if (g_dj.auto_current < 0 &&
              !g_dj.deck[0].playing && !g_dj.deck[1].playing) {
            /* First track: start it now. */
            g_dj.deck[load_deck].playing = true;
            g_dj.auto_current = load_deck;
            g_dj.auto_tracks_played++;
            g_dj.auto_current_is_jingle = load_is_jingle;
            if (!load_is_jingle)
              g_dj.auto_since_jingle++;
            dj_history_add_locked(load_deck);
            snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "playing");
          } else {
            g_dj.auto_next = load_deck;
            g_dj.auto_next_is_jingle = load_is_jingle;
            if (strcmp(g_dj.auto_state, "loading") == 0)
              snprintf(g_dj.auto_state, sizeof(g_dj.auto_state),
                       g_dj.auto_current >= 0 ? "playing" : "idle");
          }
          dj_ensure_thread_locked();
        }
      }
      pthread_mutex_unlock(&g_dj.mu);
      free(load_path);
      free(load_token);
    }
    struct timespec ts = {0, 50 * 1000 * 1000};
    nanosleep(&ts, NULL);
  }
  return NULL;
}

static int dj_automix_start(char *err, size_t err_cap) {
  pthread_mutex_lock(&g_dj.mu);
  if (g_dj.auto_on) {
    pthread_mutex_unlock(&g_dj.mu);
    return 0;
  }
  g_dj.auto_on = true;
  g_dj.auto_worker_stop = false;
  g_dj.auto_error[0] = '\0';
  snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "idle");
  if (pthread_create(&g_dj.auto_thread, NULL, dj_automix_worker,
                     NULL) != 0) {
    g_dj.auto_on = false;
    snprintf(g_dj.auto_state, sizeof(g_dj.auto_state), "error");
    pthread_mutex_unlock(&g_dj.mu);
    snprintf(err, err_cap, "cannot start automix worker thread");
    return -1;
  }
  g_dj.auto_worker_running = true;
  g_dj.auto_worker_joinable = true;
  dj_ensure_thread_locked();
  pthread_mutex_unlock(&g_dj.mu);
  log_line("dj: automix on");
  return 0;
}

static void cmd_dj_load(const char *arg, char *out, size_t cap) {
  /* DJLOAD <A|B> <abs path|http(s) url> [token] — a local path may
   * contain spaces (the whole remainder is the path); a URL may
   * carry one trailing auth-token argument. */
  if (arg == NULL) {
    fail_json(out, cap, "bad-argument",
              "DJLOAD requires: DJLOAD <A|B> <absolute path|http(s) URL>");
    return;
  }
  char deck_tok[8];
  const char *sp = strchr(arg, ' ');
  if (sp == NULL || (size_t)(sp - arg) >= sizeof(deck_tok)) {
    fail_json(out, cap, "bad-argument",
              "DJLOAD requires: DJLOAD <A|B> <absolute path|http(s) URL>");
    return;
  }
  memcpy(deck_tok, arg, (size_t)(sp - arg));
  deck_tok[sp - arg] = '\0';
  const char *path = sp + 1;
  while (*path == ' ')
    path++;
  int deck = dj_parse_deck(deck_tok);
  if (deck < 0 || path[0] == '\0') {
    fail_json(out, cap, "bad-argument",
              "DJLOAD requires: DJLOAD <A|B> <absolute path|http(s) URL>");
    return;
  }
  int is_stream = audio_decoder_is_stream_url(path);
  if (!is_stream && path[0] != '/') {
    fail_json(out, cap, "bad-argument",
              "DJLOAD requires an absolute path or an http(s):// URL");
    return;
  }
  /* URL loads: "<url>" or "<url> <token>". The token is copied out
   * and the URL NUL-terminated before it, so neither the deck path
   * nor the log line below can ever contain it. */
  char url_buf[2048];
  char token_buf[512] = "";
  const char *auth_token = NULL;
  if (is_stream) {
    const char *sp2 = strchr(path, ' ');
    size_t url_len = sp2 ? (size_t)(sp2 - path) : strlen(path);
    if (url_len == 0 || url_len >= sizeof(url_buf)) {
      fail_json(out, cap, "bad-argument", "stream URL too long");
      return;
    }
    memcpy(url_buf, path, url_len);
    url_buf[url_len] = '\0';
    if (sp2) {
      const char *tok = sp2 + 1;
      while (*tok == ' ')
        tok++;
      if (tok[0] == '\0' || strlen(tok) >= sizeof(token_buf) ||
          strchr(tok, ' ') != NULL) {
        fail_json(out, cap, "bad-argument",
                  "DJLOAD token must be a single token");
        return;
      }
      for (const char *c = tok; *c; c++) {
        if ((unsigned char)*c <= 0x20 || (unsigned char)*c == 0x7f) {
          fail_json(out, cap, "bad-argument",
                    "DJLOAD token contains whitespace");
          return;
        }
      }
      snprintf(token_buf, sizeof(token_buf), "%s", tok);
      auth_token = token_buf;
    }
    path = url_buf;
  }
  char err[256] = "";
  const char *code = NULL;
  /* Takeover: DJ owns the output from the first successful load
   * (dj_load_deck stops plain playback on success). */
  int rc = dj_load_deck(deck, path, auth_token, &code, err, sizeof(err));
  memset(token_buf, 0, sizeof(token_buf));
  if (rc != 0) {
    fail_json(out, cap, code ? code : "decode-error", err);
    return;
  }
  dj_reply_ok(out, cap);
}

/* --- New DJ verb handlers (mic / automix / sampler / record / …) -- */

static bool dj_parse_onoff(const char *tok, bool current, bool *out) {
  if (strcmp(tok, "on") == 0) { *out = true; return true; }
  if (strcmp(tok, "off") == 0) { *out = false; return true; }
  if (strcmp(tok, "toggle") == 0) { *out = !current; return true; }
  return false;
}

/* DJMIC on|off|toggle | level <0..150> | duck <0..100> |
 * talkover on|off|toggle */
static void cmd_dj_mic(const char *arg, char *out, size_t cap) {
  char buf[256];
  snprintf(buf, sizeof(buf), "%s", arg ? arg : "");
  char *save = NULL;
  char *tok[4];
  int ntok = 0;
  for (char *t = strtok_r(buf, " ", &save); t && ntok < 4;
       t = strtok_r(NULL, " ", &save))
    tok[ntok++] = t;
  if (ntok >= 1 && (strcmp(tok[0], "on") == 0 ||
                    strcmp(tok[0], "off") == 0 ||
                    strcmp(tok[0], "toggle") == 0) && ntok == 1) {
    bool want;
    pthread_mutex_lock(&g_dj.mu);
    bool cur = g_dj.mic_on;
    pthread_mutex_unlock(&g_dj.mu);
    dj_parse_onoff(tok[0], cur, &want);
    if (want) {
      char err[256] = "";
      const char *code = NULL;
      if (dj_mic_start(err, sizeof(err), &code) != 0) {
        pthread_mutex_lock(&g_dj.mu);
        snprintf(g_dj.mic_error, sizeof(g_dj.mic_error), "%s", err);
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, code ? code : "no-audio-device", err);
        return;
      }
    } else {
      dj_mic_stop();
    }
    dj_reply_ok(out, cap);
    return;
  }
  double v;
  if (ntok == 2 && strcmp(tok[0], "level") == 0 &&
      dj_parse_double(tok[1], &v)) {
    pthread_mutex_lock(&g_dj.mu);
    g_dj.mic_level = (int)lround(dj_clamp(v, 0, 150));
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  if (ntok == 2 && strcmp(tok[0], "duck") == 0 &&
      dj_parse_double(tok[1], &v)) {
    pthread_mutex_lock(&g_dj.mu);
    g_dj.mic_duck = (int)lround(dj_clamp(v, 0, 100));
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  if (ntok == 2 && strcmp(tok[0], "talkover") == 0) {
    pthread_mutex_lock(&g_dj.mu);
    bool want;
    if (!dj_parse_onoff(tok[1], g_dj.mic_talkover, &want)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJMIC talkover requires on|off|toggle");
      return;
    }
    g_dj.mic_talkover = want;
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  fail_json(out, cap, "bad-argument",
            "DJMIC requires: DJMIC on|off|toggle | level <0..150> | "
            "duck <0..100> | talkover on|off|toggle");
}

/* DJAUTOMIX on|off|toggle|next | mode crossfade|fade|cut |
 * crossfade <sec> | fade <sec> | jingle <path...>|off |
 * jingle-every <n>
 * DJAUTOQUEUE add <path...> | clear | remove <index> */
static void cmd_dj_automix(const char *cmd, const char *arg, char *out,
                           size_t cap) {
  const char *a = arg ? arg : "";
  if (strcmp(cmd, "DJAUTOQUEUE") == 0) {
    if (strncmp(a, "add ", 4) == 0 && a[4] != '\0') {
      const char *path = a + 4;
      while (*path == ' ')
        path++;
      if (path[0] != '/' && !audio_decoder_is_stream_url(path)) {
        fail_json(out, cap, "bad-argument",
                  "DJAUTOQUEUE add requires an absolute path or URL");
        return;
      }
      /* URL items may carry a trailing auth token (station
       * tracks, like DJLOAD): split the last space. Local paths
       * keep the whole rest so spaces in filenames work. */
      char *path_copy = strdup(path);
      char *token = NULL;
      if (audio_decoder_is_stream_url(path_copy)) {
        char *sp = strrchr(path_copy, ' ');
        if (sp && sp[1] != '\0') {
          *sp = '\0';
          token = sp + 1;
        }
      }
      pthread_mutex_lock(&g_dj.mu);
      bool ok = dj_auto_queue_push_locked(path_copy, token, false,
                                          false);
      free(path_copy);
      pthread_cond_broadcast(&g_dj.cond);
      pthread_mutex_unlock(&g_dj.mu);
      if (!ok) {
        fail_json(out, cap, "busy", "automix queue is full (64 tracks)");
        return;
      }
      dj_reply_ok(out, cap);
      return;
    }
    if (strcmp(a, "clear") == 0) {
      pthread_mutex_lock(&g_dj.mu);
      for (int i = 0; i < g_dj.auto_queue_len; i++) {
        free(g_dj.auto_queue[i].path);
        free(g_dj.auto_queue[i].token);
      }
      g_dj.auto_queue_len = 0;
      pthread_mutex_unlock(&g_dj.mu);
      dj_reply_ok(out, cap);
      return;
    }
    double idx;
    if (strncmp(a, "remove ", 7) == 0 &&
        dj_parse_double(a + 7, &idx) && idx == (double)(int)idx) {
      pthread_mutex_lock(&g_dj.mu);
      int i = (int)idx;
      if (i < 0 || i >= g_dj.auto_queue_len) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "out-of-range",
                  "no automix queue entry at that index");
        return;
      }
      free(g_dj.auto_queue[i].path);
      free(g_dj.auto_queue[i].token);
      memmove(&g_dj.auto_queue[i], &g_dj.auto_queue[i + 1],
              (size_t)(g_dj.auto_queue_len - i - 1) *
                  sizeof(dj_auto_item_t));
      g_dj.auto_queue_len--;
      pthread_mutex_unlock(&g_dj.mu);
      dj_reply_ok(out, cap);
      return;
    }
    fail_json(out, cap, "bad-argument",
              "DJAUTOQUEUE requires: add <path> | clear | remove <index>");
    return;
  }
  /* DJAUTOMIX */
  if (strncmp(a, "jingle ", 7) == 0 && a[7] != '\0' &&
      strcmp(a + 7, "off") != 0) {
    const char *path = a + 7;
    while (*path == ' ')
      path++;
    if (path[0] != '/' && !audio_decoder_is_stream_url(path)) {
      fail_json(out, cap, "bad-argument",
                "DJAUTOMIX jingle requires an absolute path or URL");
      return;
    }
    pthread_mutex_lock(&g_dj.mu);
    free(g_dj.auto_jingle_path);
    g_dj.auto_jingle_path = strdup(path);
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  char buf[512];
  snprintf(buf, sizeof(buf), "%s", a);
  char *save = NULL;
  char *tok[4];
  int ntok = 0;
  for (char *t = strtok_r(buf, " ", &save); t && ntok < 4;
       t = strtok_r(NULL, " ", &save))
    tok[ntok++] = t;
  double v;
  if (ntok == 1 && (strcmp(tok[0], "on") == 0 ||
                    strcmp(tok[0], "off") == 0 ||
                    strcmp(tok[0], "toggle") == 0)) {
    pthread_mutex_lock(&g_dj.mu);
    bool cur = g_dj.auto_on;
    pthread_mutex_unlock(&g_dj.mu);
    bool want;
    dj_parse_onoff(tok[0], cur, &want);
    if (want) {
      char err[256] = "";
      if (dj_automix_start(err, sizeof(err)) != 0) {
        fail_json(out, cap, "io-error", err);
        return;
      }
    } else {
      dj_automix_stop();
    }
    dj_reply_ok(out, cap);
    return;
  }
  if (ntok == 1 && strcmp(tok[0], "next") == 0) {
    pthread_mutex_lock(&g_dj.mu);
    if (!g_dj.auto_on) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "automix is off");
      return;
    }
    g_dj.auto_skip = true;
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  if (ntok == 2 && strcmp(tok[0], "mode") == 0) {
    int mode = strcmp(tok[1], "crossfade") == 0 ? 0
               : strcmp(tok[1], "fade") == 0    ? 1
               : strcmp(tok[1], "cut") == 0     ? 2
                                                : -1;
    if (mode < 0) {
      fail_json(out, cap, "bad-argument",
                "DJAUTOMIX mode requires crossfade|fade|cut");
      return;
    }
    pthread_mutex_lock(&g_dj.mu);
    g_dj.auto_mode = mode;
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  if (ntok == 2 && strcmp(tok[0], "crossfade") == 0 &&
      dj_parse_double(tok[1], &v)) {
    pthread_mutex_lock(&g_dj.mu);
    g_dj.auto_crossfade_sec = dj_clamp(v, 0, 30);
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  if (ntok == 2 && strcmp(tok[0], "fade") == 0 &&
      dj_parse_double(tok[1], &v)) {
    pthread_mutex_lock(&g_dj.mu);
    g_dj.auto_fade_sec = dj_clamp(v, 0, 30);
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  if (ntok == 2 && strcmp(tok[0], "jingle") == 0 &&
      strcmp(tok[1], "off") == 0) {
    pthread_mutex_lock(&g_dj.mu);
    free(g_dj.auto_jingle_path);
    g_dj.auto_jingle_path = NULL;
    g_dj.auto_jingle_every = 0;
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  if (ntok == 2 && strcmp(tok[0], "jingle-every") == 0 &&
      dj_parse_double(tok[1], &v) && v == (double)(int)v) {
    pthread_mutex_lock(&g_dj.mu);
    g_dj.auto_jingle_every = (int)dj_clamp(v, 0, 100);
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  fail_json(out, cap, "bad-argument",
            "DJAUTOMIX requires: on|off|toggle|next | mode "
            "crossfade|fade|cut | crossfade <sec> | fade <sec> | "
            "jingle <path>|off | jingle-every <n>");
}

/* DJSAMPLER load <1..8> <path...> | play <1..8> | stop <1..8>|all |
 * clear <1..8> | gain <1..8> <0..150> | mode <1..8> oneshot|loop */
static void cmd_dj_sampler(const char *arg, char *out, size_t cap) {
  const char *a = arg ? arg : "";
  if (strncmp(a, "load ", 5) == 0) {
    const char *p = a + 5;
    char *end = NULL;
    long slot = strtol(p, &end, 10);
    if (end == p || slot < 1 || slot > DJ_SAMPLER_SLOTS || *end != ' ') {
      fail_json(out, cap, "bad-argument",
                "DJSAMPLER load requires: load <1..8> <absolute path>");
      return;
    }
    const char *path = end + 1;
    while (*path == ' ')
      path++;
    if (path[0] != '/' && !audio_decoder_is_stream_url(path)) {
      fail_json(out, cap, "bad-argument",
                "DJSAMPLER load requires an absolute path or URL");
      return;
    }
    char err[256] = "", format[8] = "";
    const char *code = NULL;
    uint64_t frames = 0;
    int16_t *pcm = dj_decode_track(path, NULL, &frames, format, &code,
                                   err, sizeof(err));
    if (pcm == NULL) {
      fail_json(out, cap, code ? code : "decode-error", err);
      return;
    }
    if (frames > 2u * 60u * DJ_RATE) {
      free(pcm);
      fail_json(out, cap, "out-of-range",
                "sampler slots hold at most 2 minutes");
      return;
    }
    pthread_mutex_lock(&g_dj.mu);
    dj_sampler_slot_t *s = &g_dj.sampler[slot - 1];
    free(s->pcm);
    free(s->path);
    s->pcm = pcm;
    s->path = strdup(path);
    s->frames = frames;
    s->pos = 0;
    s->loaded = true;
    s->playing = false;
    dj_ensure_thread_locked();
    pthread_mutex_unlock(&g_dj.mu);
    log_line("dj: sampler slot %ld loaded %s (%.1fs)", slot, path,
             frames / (double)DJ_RATE);
    dj_reply_ok(out, cap);
    return;
  }
  char buf[256];
  snprintf(buf, sizeof(buf), "%s", a);
  char *save = NULL;
  char *tok[4];
  int ntok = 0;
  for (char *t = strtok_r(buf, " ", &save); t && ntok < 4;
       t = strtok_r(NULL, " ", &save))
    tok[ntok++] = t;
  double slot_d, v;
  if (ntok == 2 && strcmp(tok[0], "stop") == 0 &&
      strcmp(tok[1], "all") == 0) {
    pthread_mutex_lock(&g_dj.mu);
    for (int i = 0; i < DJ_SAMPLER_SLOTS; i++)
      g_dj.sampler[i].playing = false;
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  if (ntok >= 2 && dj_parse_double(tok[1], &slot_d) &&
      slot_d >= 1 && slot_d <= DJ_SAMPLER_SLOTS &&
      slot_d == (double)(int)slot_d) {
    int idx = (int)slot_d - 1;
    pthread_mutex_lock(&g_dj.mu);
    dj_sampler_slot_t *s = &g_dj.sampler[idx];
    if (strcmp(tok[0], "play") == 0 && ntok == 2) {
      if (!s->loaded) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "idle", "that sampler slot is empty");
        return;
      }
      s->pos = 0;
      s->playing = true;
      dj_ensure_thread_locked();
    } else if (strcmp(tok[0], "stop") == 0 && ntok == 2) {
      s->playing = false;
    } else if (strcmp(tok[0], "clear") == 0 && ntok == 2) {
      free(s->pcm);
      free(s->path);
      s->pcm = NULL;
      s->path = NULL;
      s->loaded = false;
      s->playing = false;
      s->frames = 0;
      s->pos = 0;
    } else if (strcmp(tok[0], "gain") == 0 && ntok == 3 &&
               dj_parse_double(tok[2], &v)) {
      s->gain = (int)lround(dj_clamp(v, 0, 150));
    } else if (strcmp(tok[0], "mode") == 0 && ntok == 3 &&
               (strcmp(tok[2], "oneshot") == 0 ||
                strcmp(tok[2], "loop") == 0)) {
      s->loop = strcmp(tok[2], "loop") == 0;
    } else {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJSAMPLER requires: load <1..8> <path> | play <1..8> | "
                "stop <1..8>|all | clear <1..8> | gain <1..8> "
                "<0..150> | mode <1..8> oneshot|loop");
      return;
    }
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  fail_json(out, cap, "bad-argument",
            "DJSAMPLER requires: load <1..8> <path> | play <1..8> | "
            "stop <1..8>|all | clear <1..8> | gain <1..8> <0..150> | "
            "mode <1..8> oneshot|loop");
}

/* DJRECORD <abs .wav> | off | stop — stereo mix-bus WAV, never
 * overwrites (same rule as RECORD). */
static void cmd_dj_record(const char *arg, char *out, size_t cap) {
  const char *a = arg ? arg : "";
  if (strcmp(a, "off") == 0 || strcmp(a, "stop") == 0) {
    pthread_mutex_lock(&g_dj.mu);
    if (!g_dj.rec_active) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "mix recording is not running");
      return;
    }
    dj_record_finalize_locked();
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  const char *problem = record_path_problem(a);
  if (problem != NULL) {
    fail_json(out, cap, "bad-argument", problem);
    return;
  }
  pthread_mutex_lock(&g_dj.mu);
  if (g_dj.rec_active) {
    pthread_mutex_unlock(&g_dj.mu);
    fail_json(out, cap, "busy",
              "mix recording already running; DJRECORD off first");
    return;
  }
  int fd = open(a, O_WRONLY | O_CREAT | O_EXCL, 0644);
  if (fd < 0) {
    int e = errno;
    pthread_mutex_unlock(&g_dj.mu);
    if (e == EEXIST)
      fail_json(out, cap, "already-exists",
                "DJRECORD refuses to overwrite an existing file");
    else if (e == ENOENT || e == ENOTDIR)
      fail_json(out, cap, "not-found", "DJRECORD directory does not exist");
    else {
      char msg[256];
      snprintf(msg, sizeof(msg), "cannot create mix recording: %s",
               strerror(e));
      fail_json(out, cap, "io-error", msg);
    }
    return;
  }
  FILE *fp = fdopen(fd, "wb");
  if (fp == NULL || dj_wav_write_header_stereo(fp, 0) != 0) {
    if (fp != NULL)
      fclose(fp);
    else
      close(fd);
    unlink(a);
    pthread_mutex_unlock(&g_dj.mu);
    fail_json(out, cap, "io-error", "cannot write mix recording header");
    return;
  }
  snprintf(g_dj.rec_path, sizeof(g_dj.rec_path), "%s", a);
  g_dj.rec_fp = fp;
  g_dj.rec_frames = 0;
  g_dj.rec_error[0] = '\0';
  g_dj.rec_active = true;
  dj_ensure_thread_locked();
  pthread_mutex_unlock(&g_dj.mu);
  log_line("dj: mix recording started -> %s", a);
  dj_reply_ok(out, cap);
}

/* DJHISTORY [clear] — full set history (status carries the last 20). */
static void cmd_dj_history(const char *arg, char *out, size_t cap) {
  if (arg != NULL && strcmp(arg, "clear") == 0) {
    pthread_mutex_lock(&g_dj.mu);
    for (int i = 0; i < g_dj.history_len; i++)
      free(g_dj.history[i].path);
    g_dj.history_len = 0;
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  if (arg != NULL && arg[0] != '\0') {
    fail_json(out, cap, "bad-argument", "DJHISTORY takes no argument, or clear");
    return;
  }
  pthread_mutex_lock(&g_dj.mu);
  int n = snprintf(out, cap, "{\"ok\":true,\"history\":[");
  for (int i = 0; i < g_dj.history_len; i++) {
    dj_history_entry_t *e = &g_dj.history[i];
    char p_esc[2048] = "";
    if (e->path)
      json_escape_into(p_esc, sizeof(p_esc), e->path);
    char k_buf[24], c_buf[8];
    dj_key_name(e->key_root, e->key_mode, k_buf, sizeof(k_buf));
    dj_camelot(e->key_root, e->key_mode, c_buf, sizeof(c_buf));
    n = dj_json_cat(out, cap, n,
                    "%s{\"path\":\"%s\",\"deck\":\"%c\","
                    "\"startedAt\":%lld,\"bpm\":%.2f,\"key\":\"%s\","
                    "\"camelot\":\"%s\"}",
                    i ? "," : "", p_esc, e->deck ? 'B' : 'A',
                    (long long)e->started_at, e->bpm, k_buf, c_buf);
  }
  dj_json_cat(out, cap, n, "]}\n");
  pthread_mutex_unlock(&g_dj.mu);
}

/* DJLIMITER on|off|toggle [ceilingDb] · DJCOMP on|off|toggle
 * [thresholdDb] [ratio] · DJAGC on|off|toggle [targetDb] ·
 * DJPFL A|B|off */
static void cmd_dj_dynamics(const char *cmd, const char *arg, char *out,
                            size_t cap) {
  char buf[256];
  snprintf(buf, sizeof(buf), "%s", arg ? arg : "");
  char *save = NULL;
  char *tok[4];
  int ntok = 0;
  for (char *t = strtok_r(buf, " ", &save); t && ntok < 4;
       t = strtok_r(NULL, " ", &save))
    tok[ntok++] = t;
  if (strcmp(cmd, "DJPFL") == 0) {
    if (ntok != 1) {
      fail_json(out, cap, "bad-argument", "DJPFL requires: DJPFL <A|B|off>");
      return;
    }
    pthread_mutex_lock(&g_dj.mu);
    if (strcmp(tok[0], "off") == 0)
      g_dj.pfl_deck = -1;
    else if (dj_parse_deck(tok[0]) >= 0)
      g_dj.pfl_deck = dj_parse_deck(tok[0]);
    else {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument", "DJPFL requires: DJPFL <A|B|off>");
      return;
    }
    dj_ensure_thread_locked();
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }
  bool want;
  double v, v2;
  pthread_mutex_lock(&g_dj.mu);
  bool cur = strcmp(cmd, "DJLIMITER") == 0 ? g_dj.limiter_on
             : strcmp(cmd, "DJCOMP") == 0  ? g_dj.comp_on
                                           : g_dj.agc_on;
  if (ntok < 1 || !dj_parse_onoff(tok[0], cur, &want)) {
    pthread_mutex_unlock(&g_dj.mu);
    char msg[128];
    snprintf(msg, sizeof(msg), "%s requires on|off|toggle [value]", cmd);
    fail_json(out, cap, "bad-argument", msg);
    return;
  }
  if (strcmp(cmd, "DJLIMITER") == 0) {
    g_dj.limiter_on = want;
    if (ntok >= 2 && dj_parse_double(tok[1], &v))
      g_dj.limiter_ceiling_db = dj_clamp(v, -12, 0);
  } else if (strcmp(cmd, "DJCOMP") == 0) {
    g_dj.comp_on = want;
    if (ntok >= 2 && dj_parse_double(tok[1], &v))
      g_dj.comp_threshold_db = dj_clamp(v, -48, 0);
    if (ntok >= 3 && dj_parse_double(tok[2], &v2))
      g_dj.comp_ratio = dj_clamp(v2, 1, 20);
  } else { /* DJAGC */
    g_dj.agc_on = want;
    if (ntok >= 2 && dj_parse_double(tok[1], &v))
      g_dj.agc_target_db = dj_clamp(v, -30, -3);
  }
  pthread_mutex_unlock(&g_dj.mu);
  dj_reply_ok(out, cap);
}

static void cmd_dj(const char *cmd, const char *arg, char *out, size_t cap) {
  if (strcmp(cmd, "DJSTATUS") == 0) {
    dj_reply_ok(out, cap);
    return;
  }
  if (strcmp(cmd, "DJLOAD") == 0) {
    cmd_dj_load(arg, out, cap);
    return;
  }
  if (strcmp(cmd, "DJMIC") == 0) {
    cmd_dj_mic(arg, out, cap);
    return;
  }
  if (strcmp(cmd, "DJAUTOMIX") == 0 || strcmp(cmd, "DJAUTOQUEUE") == 0) {
    cmd_dj_automix(cmd, arg, out, cap);
    return;
  }
  if (strcmp(cmd, "DJSAMPLER") == 0) {
    cmd_dj_sampler(arg, out, cap);
    return;
  }
  if (strcmp(cmd, "DJRECORD") == 0) {
    cmd_dj_record(arg, out, cap);
    return;
  }
  if (strcmp(cmd, "DJHISTORY") == 0) {
    cmd_dj_history(arg, out, cap);
    return;
  }
  if (strcmp(cmd, "DJLIMITER") == 0 || strcmp(cmd, "DJCOMP") == 0 ||
      strcmp(cmd, "DJAGC") == 0 || strcmp(cmd, "DJPFL") == 0) {
    cmd_dj_dynamics(cmd, arg, out, cap);
    return;
  }
  if (strcmp(cmd, "DJSTOP") == 0) {
    dj_stop_all();
    log_line("dj: stop all");
    dj_reply_ok(out, cap);
    return;
  }
  /* Tokenize the rest (no token may contain spaces). */
  char buf[4096];
  snprintf(buf, sizeof(buf), "%s", arg ? arg : "");
  char *save = NULL;
  char *tok[8];
  int ntok = 0;
  for (char *t = strtok_r(buf, " ", &save); t && ntok < 8;
       t = strtok_r(NULL, " ", &save))
    tok[ntok++] = t;

  if (strcmp(cmd, "DJBROADCAST") == 0) {
    if (ntok == 1 && strcmp(tok[0], "OFF") == 0) {
      dj_bc_stop();
      log_line("dj: broadcast off");
      dj_reply_ok(out, cap);
      return;
    }
    if (ntok != 3) {
      fail_json(out, cap, "bad-argument",
                "DJBROADCAST requires: DJBROADCAST <http(s) endpoint URL> "
                "<session> <token> | DJBROADCAST OFF");
      return;
    }
    dj_bc_url_t u;
    if (!dj_bc_parse_url(tok[0], &u) || strlen(tok[0]) >= 1024 ||
        strlen(tok[1]) >= 128 || strlen(tok[2]) >= 512) {
      fail_json(out, cap, "bad-argument",
                "DJBROADCAST endpoint must be an http(s):// URL without "
                "userinfo; session/token are single tokens");
      return;
    }
    dj_bc_stop(); /* replace any running broadcast */
    pthread_mutex_lock(&g_dj.mu);
    snprintf(g_dj.bc_url, sizeof(g_dj.bc_url), "%s", tok[0]);
    snprintf(g_dj.bc_session, sizeof(g_dj.bc_session), "%s", tok[1]);
    snprintf(g_dj.bc_token, sizeof(g_dj.bc_token), "%s", tok[2]);
    g_dj.bc_active = true;
    g_dj.bc_sender_stop = false;
    g_dj.bc_error[0] = '\0';
    snprintf(g_dj.bc_state, sizeof(g_dj.bc_state), "connecting");
    if (pthread_create(&g_dj.bc_thread, NULL, dj_bc_sender_thread, NULL) != 0) {
      g_dj.bc_active = false;
      snprintf(g_dj.bc_state, sizeof(g_dj.bc_state), "error");
      snprintf(g_dj.bc_error, sizeof(g_dj.bc_error),
               "cannot start broadcast sender thread");
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "io-error", "cannot start broadcast sender thread");
      return;
    }
    g_dj.bc_sender_running = true;
    g_dj.bc_sender_joinable = true;
    dj_ensure_thread_locked();
    pthread_mutex_unlock(&g_dj.mu);
    log_line("dj: broadcast starting to %s (session %s)", tok[0], tok[1]);
    dj_reply_ok(out, cap);
    return;
  }

  if (strcmp(cmd, "DJXFADER") == 0) {
    double pos;
    if (ntok < 1 || ntok > 2 || !dj_parse_double(tok[0], &pos) ||
        (ntok == 2 && strcmp(tok[1], "smooth") != 0 &&
         strcmp(tok[1], "sharp") != 0)) {
      fail_json(out, cap, "bad-argument",
                "DJXFADER requires: DJXFADER <-100..100> [smooth|sharp]");
      return;
    }
    pthread_mutex_lock(&g_dj.mu);
    g_dj.xfader = (int)lround(dj_clamp(pos, -100, 100));
    if (ntok == 2)
      g_dj.xfader_sharp = strcmp(tok[1], "sharp") == 0;
    pthread_cond_broadcast(&g_dj.cond);
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }

  if (strcmp(cmd, "DJMASTER") == 0) {
    double v;
    if (ntok != 1 || !dj_parse_double(tok[0], &v)) {
      fail_json(out, cap, "bad-argument", "DJMASTER requires <0..100>");
      return;
    }
    pthread_mutex_lock(&g_dj.mu);
    g_dj.master = (int)lround(dj_clamp(v, 0, 100));
    pthread_cond_broadcast(&g_dj.cond);
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }

  if (strcmp(cmd, "DJFX") == 0 || strcmp(cmd, "DJFX2") == 0) {
    /* DJFX|DJFX2 <off|echo|reverb|flanger|phaser|gate|crush>
     * [A|B|BOTH] [wet 0..100] [param] [beat <div>|beat off]
     * Param by type: echo delay ms, reverb decay, flanger/phaser
     * rate Hz, gate chops/sec, crush bits. With a beat division the
     * timing locks to the assigned deck's BPM instead. */
    int unit = strcmp(cmd, "DJFX2") == 0 ? 1 : 0;
    int type = ntok >= 1 ? dj_fx_type_from_name(tok[0]) : -1;
    if (type < 0) {
      char msg[192];
      snprintf(msg, sizeof(msg),
               "%s requires: %s <off|echo|reverb|flanger|phaser|gate|"
               "crush> [A|B|BOTH] [wet 0..100] [param] [beat <div>]",
               cmd, cmd);
      fail_json(out, cap, "bad-argument", msg);
      return;
    }
    int assign = 3;
    double wet = 50, param = -1, beat_div = -1; /* -1 keep, 0 clear */
    int i = 1;
    if (i < ntok && (strcmp(tok[i], "A") == 0 || strcmp(tok[i], "B") == 0 ||
                     strcmp(tok[i], "BOTH") == 0)) {
      assign = strcmp(tok[i], "A") == 0 ? 1 : strcmp(tok[i], "B") == 0 ? 2 : 3;
      i++;
    }
    if (i < ntok && strcmp(tok[i], "beat") != 0) {
      if (!dj_parse_double(tok[i], &wet)) {
        fail_json(out, cap, "bad-argument", "FX wet must be 0..100");
        return;
      }
      i++;
    }
    if (i < ntok && strcmp(tok[i], "beat") != 0) {
      if (!dj_parse_double(tok[i], &param)) {
        fail_json(out, cap, "bad-argument", "FX param must be a number");
        return;
      }
      i++;
    }
    if (i < ntok && strcmp(tok[i], "beat") == 0) {
      i++;
      if (i >= ntok) {
        fail_json(out, cap, "bad-argument",
                  "FX beat requires a division (0.125|0.25|0.5|0.75|1|"
                  "1.5|2|4 or a fraction like 1/4) or off");
        return;
      }
      if (strcmp(tok[i], "off") == 0) {
        beat_div = 0;
      } else {
        const char *slash = strchr(tok[i], '/');
        if (slash != NULL) {
          char num[16], den[16];
          size_t nl = (size_t)(slash - tok[i]);
          if (nl >= sizeof(num) || strlen(slash + 1) >= sizeof(den)) {
            fail_json(out, cap, "bad-argument", "bad beat division");
            return;
          }
          memcpy(num, tok[i], nl);
          num[nl] = '\0';
          snprintf(den, sizeof(den), "%s", slash + 1);
          double nv, dv;
          if (!dj_parse_double(num, &nv) || !dj_parse_double(den, &dv) ||
              dv == 0) {
            fail_json(out, cap, "bad-argument", "bad beat division");
            return;
          }
          beat_div = nv / dv;
        } else if (!dj_parse_double(tok[i], &beat_div)) {
          fail_json(out, cap, "bad-argument", "bad beat division");
          return;
        }
        static const double allowed[] = {0.125, 0.25, 0.5, 0.75,
                                         1,     1.5,  2,   4};
        bool ok_div = false;
        for (size_t k = 0; k < sizeof(allowed) / sizeof(allowed[0]); k++)
          if (fabs(beat_div - allowed[k]) < 0.001)
            ok_div = true;
        if (!ok_div) {
          fail_json(out, cap, "bad-argument",
                    "beat division must be 0.125|0.25|0.5|0.75|1|1.5|2|4");
          return;
        }
      }
      i++;
    }
    if (i < ntok) {
      fail_json(out, cap, "bad-argument", "too many FX arguments");
      return;
    }
    pthread_mutex_lock(&g_dj.mu);
    dj_fx_unit_t *u = &g_dj.fx[unit];
    if (type != u->type)
      dj_fx_unit_clear_locked(u);
    u->type = type;
    u->assign = assign;
    u->wet = (int)lround(dj_clamp(wet, 0, 100));
    if (beat_div >= 0)
      u->beat_div = beat_div;
    switch (type) {
    case 1: /* echo delay ms */
      u->param = dj_clamp(param < 0 ? 375 : param, 50, 2000);
      u->feedback = 0.45;
      break;
    case 2: /* reverb decay */
      u->param = dj_clamp(param < 0 ? 50 : param, 0, 100);
      break;
    case 3: /* flanger rate Hz */
      u->param = dj_clamp(param < 0 ? 0.25 : param, 0.05, 5);
      break;
    case 4: /* phaser rate Hz */
      u->param = dj_clamp(param < 0 ? 0.5 : param, 0.05, 5);
      break;
    case 5: /* gate chops/sec (free-run; beat div locks to grid) */
      u->param = dj_clamp(param < 0 ? 4 : param, 0.5, 20);
      break;
    case 6: /* crush bits */
      u->param = dj_clamp(param < 0 ? 6 : param, 1, 16);
      break;
    default:
      break;
    }
    if (type != 0)
      dj_ensure_thread_locked();
    pthread_cond_broadcast(&g_dj.cond);
    pthread_mutex_unlock(&g_dj.mu);
    dj_reply_ok(out, cap);
    return;
  }

  if (strcmp(cmd, "DJPAD") == 0) {
    if (ntok < 1 || ntok > 2) {
      fail_json(out, cap, "bad-argument",
                "DJPAD requires: DJPAD "
                "<airhorn|siren|rewind|echo-out|scratch|shot> [A|B]");
      return;
    }
    int deck = ntok == 2 ? dj_parse_deck(tok[1]) : -1;
    if (ntok == 2 && deck < 0) {
      fail_json(out, cap, "bad-argument", "DJPAD deck must be A or B");
      return;
    }
    pthread_mutex_lock(&g_dj.mu);
    if (deck < 0)
      deck = g_dj.deck[1].playing && !g_dj.deck[0].playing ? 1 : 0;
    dj_deck_t *d = &g_dj.deck[deck];
    const char *pad = tok[0];
    if (strcmp(pad, "airhorn") == 0 || strcmp(pad, "siren") == 0 ||
        strcmp(pad, "shot") == 0) {
      int type = strcmp(pad, "airhorn") == 0 ? 0
                 : strcmp(pad, "siren") == 0 ? 1
                                             : 2;
      bool placed = false;
      for (int i = 0; i < 8; i++) {
        if (g_dj.pads[i].t <= 0) {
          g_dj.pads[i].type = type;
          g_dj.pads[i].t = 0.0001;
          g_dj.pads[i].phase = 0;
          placed = true;
          break;
        }
      }
      if (!placed) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "busy", "all dubplate pad voices are busy");
        return;
      }
    } else if (strcmp(pad, "rewind") == 0 || strcmp(pad, "scratch") == 0) {
      if (!d->loaded) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "idle", "no track loaded on that deck");
        return;
      }
      d->was_playing = d->playing;
      d->ended = false;
      dj_slip_capture_locked(d);
      if (strcmp(pad, "rewind") == 0)
        d->rewind_t = 0.7;
      else
        d->scratch_t = 1.0;
    } else if (strcmp(pad, "echo-out") == 0) {
      if (!g_dj.deck[0].playing && !g_dj.deck[1].playing) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "idle", "echo-out needs a playing deck");
        return;
      }
      if (g_dj.fx[0].type != 1)
        dj_fx_unit_clear_locked(&g_dj.fx[0]);
      g_dj.fx[0].type = 1;
      g_dj.fx[0].assign = 3;
      g_dj.fx[0].wet = 90;
      g_dj.fx[0].param = 375;
      g_dj.fx[0].feedback = 0.72;
      g_dj.fx[0].beat_div = 0;
      g_dj.bus_fade_t = 1.5;
      g_dj.bus_fade = 1.0;
    } else {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJPAD requires: DJPAD "
                "<airhorn|siren|rewind|echo-out|scratch|shot> [A|B]");
      return;
    }
    dj_ensure_thread_locked();
    pthread_mutex_unlock(&g_dj.mu);
    log_line("dj: pad %s (deck %c)", pad, deck ? 'B' : 'A');
    dj_reply_ok(out, cap);
    return;
  }

  /* Remaining verbs are per-deck: <verb> <A|B> [args] */
  int deck = ntok >= 1 ? dj_parse_deck(tok[0]) : -1;
  bool deck_verb = strcmp(cmd, "DJPLAY") == 0 || strcmp(cmd, "DJPAUSE") == 0 ||
                   strcmp(cmd, "DJCUE") == 0 ||
                   strcmp(cmd, "DJCUEPLAY") == 0 ||
                   strcmp(cmd, "DJSEEK") == 0 || strcmp(cmd, "DJPITCH") == 0 ||
                   strcmp(cmd, "DJCHANNEL") == 0 || strcmp(cmd, "DJEQ") == 0 ||
                   strcmp(cmd, "DJFILTER") == 0 ||
                   strcmp(cmd, "DJHOTCUE") == 0 ||
                   strcmp(cmd, "DJLOOP") == 0 ||
                   strcmp(cmd, "DJSYNC") == 0 ||
                   strcmp(cmd, "DJWAVE") == 0 ||
                   strcmp(cmd, "DJKEYLOCK") == 0 ||
                   strcmp(cmd, "DJKEYSHIFT") == 0 ||
                   strcmp(cmd, "DJKEY") == 0 ||
                   strcmp(cmd, "DJJOG") == 0 ||
                   strcmp(cmd, "DJNUDGE") == 0 ||
                   strcmp(cmd, "DJSLIP") == 0 ||
                   strcmp(cmd, "DJREVERSE") == 0 ||
                   strcmp(cmd, "DJQUANTIZE") == 0 ||
                   strcmp(cmd, "DJBEATGRID") == 0 ||
                   strcmp(cmd, "DJBEATJUMP") == 0 ||
                   strcmp(cmd, "DJTRACK") == 0 ||
                   strcmp(cmd, "DJUNLOAD") == 0;
  if (!deck_verb) {
    fail_json(out, cap, "bad-argument", "unknown command");
    return;
  }
  if (deck < 0) {
    char msg[96];
    snprintf(msg, sizeof(msg), "%s requires a deck: %s <A|B> ...", cmd, cmd);
    fail_json(out, cap, "bad-argument", msg);
    return;
  }
  pthread_mutex_lock(&g_dj.mu);
  dj_deck_t *d = &g_dj.deck[deck];
  double v;
  if (strcmp(cmd, "DJUNLOAD") == 0) {
    free(d->pcm);
    free(d->path);
    d->pcm = NULL;
    d->path = NULL;
    d->loaded = false;
    d->playing = false;
    d->ended = false;
    d->frames = 0;
    d->pos = 0;
    d->cue = 0;
    d->format[0] = '\0';
    d->rewind_t = 0;
    d->scratch_t = 0;
    dj_deck_clear_track_locked(d);
  } else if (strcmp(cmd, "DJWAVE") == 0) {
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    char wave[4096];
    int wn = snprintf(wave, sizeof(wave),
                      "{\"ok\":true,\"wave\":{\"deck\":\"%c\","
                      "\"durationSec\":%.3f,\"bpm\":%.2f,\"peaks\":[",
                      deck ? 'B' : 'A', d->frames / (double)DJ_RATE, d->bpm);
    for (int i = 0; i < DJ_PEAKS; i++)
      wn += snprintf(wave + wn, sizeof(wave) - (size_t)wn, "%s%u",
                     i ? "," : "", d->peaks[i]);
    snprintf(wave + wn, sizeof(wave) - (size_t)wn, "]}}\n");
    pthread_mutex_unlock(&g_dj.mu);
    snprintf(out, cap, "%s", wave);
    return;
  } else if (strcmp(cmd, "DJPLAY") == 0 || strcmp(cmd, "DJCUEPLAY") == 0) {
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    if (strcmp(cmd, "DJCUEPLAY") == 0) {
      dj_slip_capture_locked(d);
      d->pos = d->cue;
    } else if (d->ended || d->pos >= (double)d->frames)
      d->pos = 0; /* replay from the top */
    dj_loop_exit_if_outside_locked(d, d->pos);
    d->ended = false;
    d->grain_primed = false;
    if (!d->playing)
      dj_history_add_locked(deck);
    d->playing = true;
    dj_ensure_thread_locked();
  } else if (strcmp(cmd, "DJPAUSE") == 0) {
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    d->playing = false;
  } else if (strcmp(cmd, "DJCUE") == 0) {
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    if (ntok >= 2) {
      if (!dj_parse_double(tok[1], &v)) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "bad-argument",
                  "DJCUE requires: DJCUE <A|B> [seconds]");
        return;
      }
      if (v < 0 || v > d->frames / (double)DJ_RATE) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "out-of-range", "cue point outside the track");
        return;
      }
      d->cue = dj_quantize_pos_locked(d, v * DJ_RATE);
    } else {
      d->cue = dj_quantize_pos_locked(d, d->pos);
    }
    dj_track_save_locked(d);
  } else if (strcmp(cmd, "DJSEEK") == 0) {
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    if (ntok < 2 || !dj_parse_double(tok[1], &v)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJSEEK requires: DJSEEK <A|B> <seconds>");
      return;
    }
    if (v < 0 || v > d->frames / (double)DJ_RATE) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "out-of-range", "seek position outside the track");
      return;
    }
    d->pos = v * DJ_RATE;
    d->ended = false;
    d->grain_primed = false;
    dj_loop_exit_if_outside_locked(d, d->pos);
  } else if (strcmp(cmd, "DJHOTCUE") == 0) {
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    double n;
    if (ntok < 2 || !dj_parse_double(tok[1], &n) || n < 1 ||
        n > DJ_HOT_CUES || n != (double)(int)n) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJHOTCUE requires: DJHOTCUE <A|B> <1..8> [set|jump|clear]");
      return;
    }
    int idx = (int)n - 1;
    const char *action = ntok >= 3 ? tok[2] : NULL;
    if (action != NULL && strcmp(action, "set") != 0 &&
        strcmp(action, "jump") != 0 && strcmp(action, "clear") != 0) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJHOTCUE requires: DJHOTCUE <A|B> <1..8> [set|jump|clear]");
      return;
    }
    if (action != NULL && strcmp(action, "clear") == 0) {
      d->hot_cues[idx] = -1;
      dj_track_save_locked(d);
    } else if ((action != NULL && strcmp(action, "set") == 0) ||
               (action == NULL && d->hot_cues[idx] < 0)) {
      d->hot_cues[idx] = dj_quantize_pos_locked(d, d->pos);
      dj_track_save_locked(d);
    } else {
      if (d->hot_cues[idx] < 0) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "idle", "that hot cue is not set");
        return;
      }
      dj_slip_capture_locked(d);
      d->pos = d->hot_cues[idx];
      d->ended = false;
      d->grain_primed = false;
      dj_loop_exit_if_outside_locked(d, d->pos);
    }
  } else if (strcmp(cmd, "DJLOOP") == 0) {
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    if (ntok >= 2 && strcmp(tok[1], "off") == 0) {
      d->loop_active = false;
      d->loop_beats = 0;
      dj_track_save_locked(d);
    } else if (ntok >= 2 && strcmp(tok[1], "in") == 0) {
      /* Manual loop-in (quantized when quantize is on). */
      d->loop_in = dj_quantize_pos_locked(d, d->pos);
    } else if (ntok >= 2 && strcmp(tok[1], "out") == 0) {
      double end = dj_quantize_pos_locked(d, d->pos);
      if (d->loop_in < 0 || end <= d->loop_in) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "idle",
                  "loop-out needs a loop-in point before the playhead "
                  "(DJLOOP <deck> in first)");
        return;
      }
      dj_slip_capture_locked(d);
      d->loop_active = true;
      d->loop_start = d->loop_in;
      d->loop_end = end;
      d->loop_beats = d->bpm > 0
                          ? (end - d->loop_in) / (60.0 / d->bpm * DJ_RATE)
                          : 0;
      d->pos = d->loop_in;
      d->grain_primed = false;
      dj_track_save_locked(d);
    } else if (ntok >= 2 && strcmp(tok[1], "reloop") == 0) {
      if (d->loop_end <= d->loop_start) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "idle", "no loop set on that deck");
        return;
      }
      dj_slip_capture_locked(d);
      d->loop_active = true;
      d->pos = d->loop_start;
      d->ended = false;
      d->grain_primed = false;
      dj_track_save_locked(d);
    } else if (ntok >= 3 && strcmp(tok[1], "move") == 0) {
      /* Shift the loop window by N beats (playhead follows). */
      double beats_move;
      if (!dj_parse_double(tok[2], &beats_move) || d->bpm <= 0 ||
          d->loop_end <= d->loop_start) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "bad-argument",
                  "DJLOOP move requires an active/set loop, a BPM, "
                  "and a beat count");
        return;
      }
      double shift = beats_move * 60.0 / d->bpm * DJ_RATE;
      double len = d->loop_end - d->loop_start;
      double start = d->loop_start + shift;
      if (start < 0 || start + len > (double)d->frames) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "out-of-range",
                  "that loop move would run off the track");
        return;
      }
      d->loop_start = start;
      d->loop_end = start + len;
      if (d->loop_active)
        d->pos = dj_clamp(d->pos + shift, start, start + len - 1);
      d->grain_primed = false;
      dj_track_save_locked(d);
    } else {
      double beats;
      if (ntok < 2 || !dj_parse_double(tok[1], &beats) ||
          !(beats == 0.5 || beats == 1 || beats == 2 || beats == 4 ||
            beats == 8 || beats == 16)) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "bad-argument",
                  "DJLOOP requires: DJLOOP <A|B> "
                  "<off|0.5|1|2|4|8|16|in|out|reloop|move <beats>>");
        return;
      }
      if (d->bpm <= 0) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "unsupported",
                  "no confident BPM detected for this track, so a "
                  "beat loop cannot be placed honestly");
        return;
      }
      double beat_frames = 60.0 / d->bpm * DJ_RATE;
      double origin = d->beat_offset_sec * DJ_RATE;
      double start =
          origin + floor((d->pos - origin) / beat_frames) * beat_frames;
      if (start < 0)
        start = 0;
      double end = start + beats * beat_frames;
      if (end > (double)d->frames) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "out-of-range",
                  "that loop would run past the end of the track");
        return;
      }
      dj_slip_capture_locked(d);
      d->loop_active = true;
      d->loop_beats = beats;
      d->loop_start = start;
      d->loop_end = end;
      dj_track_save_locked(d);
    }
  } else if (strcmp(cmd, "DJSYNC") == 0) {
    dj_deck_t *other = &g_dj.deck[1 - deck];
    if (!d->loaded || !other->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle",
                "SYNC needs a track on both decks");
      return;
    }
    if (d->bpm <= 0 || other->bpm <= 0) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "unsupported",
                "no confident BPM on one of the decks, so SYNC "
                "cannot match tempo honestly - match pitch by ear");
      return;
    }
    double target_bpm = other->bpm * (1 + other->pitch_pct / 100.0);
    double need_pct = (target_bpm / d->bpm - 1.0) * 100.0;
    if (need_pct < -50 || need_pct > 50) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "out-of-range",
                "matching the other deck needs more than the "
                "+/-50% tempo range");
      return;
    }
    d->pitch_pct = need_pct;
    /* Phase-align when both decks are playing: shift this deck by
     * the smallest fraction of a beat that puts its beat phase on
     * the other deck's. Tempo-only when either deck is paused. */
    if (d->playing && other->playing) {
      double my_beat = 60.0 / d->bpm;
      double other_beat = 60.0 / other->bpm;
      double my_phase =
          fmod(d->pos / DJ_RATE - d->beat_offset_sec, my_beat) / my_beat;
      double other_phase =
          fmod(other->pos / DJ_RATE - other->beat_offset_sec, other_beat) /
          other_beat;
      if (my_phase < 0)
        my_phase += 1;
      if (other_phase < 0)
        other_phase += 1;
      double shift_frac = other_phase - my_phase;
      if (shift_frac > 0.5)
        shift_frac -= 1;
      if (shift_frac < -0.5)
        shift_frac += 1;
      double next = d->pos + shift_frac * my_beat * DJ_RATE;
      if (next >= 0 && next < (double)d->frames) {
        d->pos = next;
        dj_loop_exit_if_outside_locked(d, d->pos);
      }
    }
    dj_ensure_thread_locked();
  } else if (strcmp(cmd, "DJKEYLOCK") == 0 ||
             strcmp(cmd, "DJQUANTIZE") == 0 ||
             strcmp(cmd, "DJSLIP") == 0 ||
             strcmp(cmd, "DJREVERSE") == 0) {
    /* <verb> <A|B> on|off|toggle (DJSLIP also: return) */
    bool *field = strcmp(cmd, "DJKEYLOCK") == 0    ? &d->keylock
                  : strcmp(cmd, "DJQUANTIZE") == 0 ? &d->quantize
                  : strcmp(cmd, "DJSLIP") == 0     ? &d->slip
                                                   : &d->reverse;
    if (strcmp(cmd, "DJSLIP") == 0 && ntok >= 2 &&
        strcmp(tok[1], "return") == 0) {
      if (d->slip_active) {
        d->pos = d->slip_pos;
        d->slip_active = false;
        d->grain_primed = false;
        dj_loop_exit_if_outside_locked(d, d->pos);
      }
    } else {
      bool want;
      if (ntok < 2 || !dj_parse_onoff(tok[1], *field, &want)) {
        pthread_mutex_unlock(&g_dj.mu);
        char msg[128];
        snprintf(msg, sizeof(msg), "%s requires: %s <A|B> on|off|toggle%s",
                 cmd, cmd,
                 strcmp(cmd, "DJSLIP") == 0 ? "|return" : "");
        fail_json(out, cap, "bad-argument", msg);
        return;
      }
      if (strcmp(cmd, "DJREVERSE") == 0 && want && !d->loaded) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "idle", "no track loaded on that deck");
        return;
      }
      if (strcmp(cmd, "DJREVERSE") == 0 && want && !*field)
        dj_slip_capture_locked(d);
      if (strcmp(cmd, "DJREVERSE") == 0 && !want && *field &&
          d->slip_active) {
        d->pos = d->slip_pos;
        d->slip_active = false;
        d->grain_primed = false;
      }
      if (strcmp(cmd, "DJSLIP") == 0 && !want && d->slip_active) {
        d->pos = d->slip_pos;
        d->slip_active = false;
        d->grain_primed = false;
      }
      *field = want;
      if (want)
        dj_ensure_thread_locked();
    }
  } else if (strcmp(cmd, "DJKEYSHIFT") == 0) {
    /* DJKEYSHIFT <A|B> <semitones -12..12>|up|down|reset */
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    if (ntok >= 2 && strcmp(tok[1], "up") == 0)
      d->key_shift = d->key_shift >= 12 ? 12 : d->key_shift + 1;
    else if (ntok >= 2 && strcmp(tok[1], "down") == 0)
      d->key_shift = d->key_shift <= -12 ? -12 : d->key_shift - 1;
    else if (ntok >= 2 && strcmp(tok[1], "reset") == 0)
      d->key_shift = 0;
    else if (ntok >= 2 && dj_parse_double(tok[1], &v) &&
             v == (double)(int)v) {
      d->key_shift = (int)dj_clamp(v, -12, 12);
    } else {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJKEYSHIFT requires: DJKEYSHIFT <A|B> "
                "<semitones -12..12>|up|down|reset");
      return;
    }
    dj_track_save_locked(d);
    dj_ensure_thread_locked();
  } else if (strcmp(cmd, "DJKEY") == 0) {
    /* DJKEY <A|B> <root> <major|minor> — manual key override,
     * persisted. Root: C C# Db D … B. */
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    static const char *roots[12] = {"C", "C#", "D", "D#", "E", "F",
                                    "F#", "G", "G#", "A", "A#", "B"};
    static const char *flats[12] = {"", "Db", "", "Eb", "", "",
                                    "Gb", "", "Ab", "", "Bb", ""};
    int root = -1;
    if (ntok >= 3) {
      for (int i = 0; i < 12; i++)
        if (strcmp(tok[1], roots[i]) == 0 ||
            (flats[i][0] && strcmp(tok[1], flats[i]) == 0))
          root = i;
    }
    int mode = ntok >= 3 && strcmp(tok[2], "minor") == 0   ? 1
               : ntok >= 3 && strcmp(tok[2], "major") == 0 ? 0
                                                           : -1;
    if (root < 0 || mode < 0) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJKEY requires: DJKEY <A|B> <C|C#|Db|…|B> "
                "<major|minor>");
      return;
    }
    d->key_root = root;
    d->key_mode = mode;
    d->key_confidence = 1.0;
    d->key_manual = true;
    dj_track_save_locked(d);
  } else if (strcmp(cmd, "DJJOG") == 0) {
    /* DJJOG <A|B> <seconds -2..2>: a jog throw. Playing: temporary
     * rate bend that lands ~delta seconds ahead/behind over 0.25 s.
     * Paused: scrubs the playhead by delta. */
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    if (ntok < 2 || !dj_parse_double(tok[1], &v)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJJOG requires: DJJOG <A|B> <seconds -2..2>");
      return;
    }
    v = dj_clamp(v, -2, 2);
    if (d->playing) {
      d->jog_rate = v / 0.25;
      d->jog_t = 0.25;
    } else {
      d->pos = dj_clamp(d->pos + v * DJ_RATE, 0, (double)d->frames);
      d->ended = false;
      d->grain_primed = false;
      dj_loop_exit_if_outside_locked(d, d->pos);
    }
    dj_ensure_thread_locked();
  } else if (strcmp(cmd, "DJNUDGE") == 0) {
    /* DJNUDGE <A|B> <pct -25..25> [ms]: momentary tempo bend. */
    if (ntok < 2 || !dj_parse_double(tok[1], &v)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJNUDGE requires: DJNUDGE <A|B> <pct -25..25> [ms]");
      return;
    }
    double ms = 500;
    if (ntok >= 3 && !dj_parse_double(tok[2], &ms)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument", "DJNUDGE ms must be a number");
      return;
    }
    d->nudge_pct = dj_clamp(v, -25, 25);
    d->nudge_t = dj_clamp(ms, 10, 5000) / 1000.0;
    dj_ensure_thread_locked();
  } else if (strcmp(cmd, "DJBEATJUMP") == 0) {
    /* DJBEATJUMP <A|B> <beats -64..64> (fractional ok) */
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    if (ntok < 2 || !dj_parse_double(tok[1], &v)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJBEATJUMP requires: DJBEATJUMP <A|B> <beats>");
      return;
    }
    if (d->bpm <= 0) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "unsupported",
                "no confident BPM detected for this track, so a beat "
                "jump cannot be placed honestly");
      return;
    }
    dj_slip_capture_locked(d);
    double beat_frames = 60.0 / d->bpm * DJ_RATE;
    double next = d->pos + dj_clamp(v, -64, 64) * beat_frames;
    d->pos = dj_clamp(next, 0, (double)d->frames);
    d->ended = false;
    d->grain_primed = false;
    dj_loop_exit_if_outside_locked(d, d->pos);
  } else if (strcmp(cmd, "DJBEATGRID") == 0) {
    /* DJBEATGRID <A|B> set <bpm> <offsetSec> | shift <sec> |
     * halve | double — manual grid edit, persisted. */
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    double v2;
    if (ntok >= 4 && strcmp(tok[1], "set") == 0 &&
        dj_parse_double(tok[2], &v) && dj_parse_double(tok[3], &v2)) {
      if (v < 40 || v > 240) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "out-of-range", "BPM must be 40..240");
        return;
      }
      d->bpm = v;
      double beat = 60.0 / v;
      double off = fmod(v2, beat);
      if (off < 0)
        off += beat;
      d->beat_offset_sec = off;
      d->bpm_confidence = 1.0;
      d->grid_manual = true;
    } else if (ntok >= 3 && strcmp(tok[1], "shift") == 0 &&
               dj_parse_double(tok[2], &v)) {
      if (d->bpm <= 0) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "unsupported",
                  "no beat grid to shift; set one with DJBEATGRID "
                  "<deck> set <bpm> <offsetSec>");
        return;
      }
      double beat = 60.0 / d->bpm;
      double off = fmod(d->beat_offset_sec + v, beat);
      if (off < 0)
        off += beat;
      d->beat_offset_sec = off;
      d->grid_manual = true;
    } else if (ntok >= 2 && (strcmp(tok[1], "halve") == 0 ||
                             strcmp(tok[1], "double") == 0)) {
      if (d->bpm <= 0) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "unsupported",
                  "no detected BPM to halve/double");
        return;
      }
      double nb = strcmp(tok[1], "halve") == 0 ? d->bpm / 2 : d->bpm * 2;
      if (nb < 40 || nb > 240) {
        pthread_mutex_unlock(&g_dj.mu);
        fail_json(out, cap, "out-of-range",
                  "that would put BPM outside 40..240");
        return;
      }
      d->bpm = nb;
      d->grid_manual = true;
    } else {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJBEATGRID requires: DJBEATGRID <A|B> set <bpm> "
                "<offsetSec> | shift <sec> | halve | double");
      return;
    }
    dj_track_save_locked(d);
  } else if (strcmp(cmd, "DJTRACK") == 0) {
    /* DJTRACK <A|B> save|forget — per-track persistence control. */
    if (!d->loaded) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "idle", "no track loaded on that deck");
      return;
    }
    if (ntok >= 2 && strcmp(tok[1], "save") == 0) {
      dj_track_save_locked(d);
    } else if (ntok >= 2 && strcmp(tok[1], "forget") == 0) {
      dj_track_forget_locked(d);
    } else {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJTRACK requires: DJTRACK <A|B> save|forget");
      return;
    }
  } else if (strcmp(cmd, "DJPITCH") == 0) {
    if (ntok < 2 || !dj_parse_double(tok[1], &v)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJPITCH requires: DJPITCH <A|B> <percent -50..50>");
      return;
    }
    d->pitch_pct = dj_clamp(v, -50, 50);
  } else if (strcmp(cmd, "DJCHANNEL") == 0) {
    if (ntok < 2 || !dj_parse_double(tok[1], &v)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJCHANNEL requires: DJCHANNEL <A|B> <0..100>");
      return;
    }
    d->channel = (int)lround(dj_clamp(v, 0, 100));
  } else if (strcmp(cmd, "DJEQ") == 0) {
    double lo, mid, hi;
    if (ntok < 4 || !dj_parse_double(tok[1], &lo) ||
        !dj_parse_double(tok[2], &mid) || !dj_parse_double(tok[3], &hi)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJEQ requires: DJEQ <A|B> <lowDb> <midDb> <highDb> "
                "(each -24..12)");
      return;
    }
    d->eq_db[0] = dj_clamp(lo, -24, 12);
    d->eq_db[1] = dj_clamp(mid, -24, 12);
    d->eq_db[2] = dj_clamp(hi, -24, 12);
    dj_deck_coeffs(d);
  } else if (strcmp(cmd, "DJFILTER") == 0) {
    if (ntok < 2 || !dj_parse_double(tok[1], &v)) {
      pthread_mutex_unlock(&g_dj.mu);
      fail_json(out, cap, "bad-argument",
                "DJFILTER requires: DJFILTER <A|B> <-100..100> "
                "(negative lowpass, positive highpass, 0 off)");
      return;
    }
    d->filter = (int)lround(dj_clamp(v, -100, 100));
    dj_deck_coeffs(d);
    for (int ch = 0; ch < 2; ch++)
      dj_biquad_clear_state(&d->filt[ch]);
  }
  pthread_cond_broadcast(&g_dj.cond);
  pthread_mutex_unlock(&g_dj.mu);
  dj_reply_ok(out, cap);
}

/* Returns 1 when the daemon should exit after replying. */
static int dispatch_line(const char *line, char *out, size_t cap) {
  /* Split command + argument on the first space. */
  char cmd[32];
  const char *arg = NULL;
  const char *sp = strchr(line, ' ');
  if (sp != NULL) {
    size_t n = (size_t)(sp - line);
    if (n >= sizeof(cmd))
      n = sizeof(cmd) - 1;
    memcpy(cmd, line, n);
    cmd[n] = '\0';
    arg = sp + 1;
    while (*arg == ' ')
      arg++;
    if (*arg == '\0')
      arg = NULL;
  } else {
    snprintf(cmd, sizeof(cmd), "%s", line);
  }

  if (strcmp(cmd, "STATUS") == 0)
    cmd_status(out, cap);
  else if (strcmp(cmd, "PLAY") == 0)
    cmd_play(arg, out, cap);
  else if (strcmp(cmd, "PAUSE") == 0)
    cmd_pause(out, cap);
  else if (strcmp(cmd, "RESUME") == 0)
    cmd_resume(out, cap);
  else if (strcmp(cmd, "STOP") == 0)
    cmd_stop(out, cap);
  else if (strcmp(cmd, "SEEK") == 0)
    cmd_seek(arg, out, cap);
  else if (strcmp(cmd, "VOLUME") == 0)
    cmd_volume(arg, out, cap);
  else if (strcmp(cmd, "MIXERVOLUME") == 0)
    cmd_mixervolume(arg, out, cap);
  else if (strcmp(cmd, "OUTPUT") == 0)
    cmd_output(arg, out, cap);
  else if (strcmp(cmd, "SCAN") == 0)
    cmd_scan(arg, out, cap);
  else if (strcmp(cmd, "MICSTART") == 0)
    cmd_micstart(out, cap);
  else if (strcmp(cmd, "MICSTOP") == 0)
    cmd_micstop(out, cap);
  else if (strcmp(cmd, "RECORD") == 0)
    cmd_record(arg, out, cap);
  else if (strcmp(cmd, "RECORDSTOP") == 0)
    cmd_recordstop(out, cap);
  else if (strcmp(cmd, "LIVESTART") == 0)
    cmd_livestart(out, cap);
  else if (strcmp(cmd, "LIVESTOP") == 0)
    cmd_livestop(out, cap);
  else if (strcmp(cmd, "VIDEOSTART") == 0)
    cmd_videostart(out, cap);
  else if (strcmp(cmd, "VIDEOSTOP") == 0)
    cmd_videostop(out, cap);
  else if (strcmp(cmd, "ROUTE") == 0)
    cmd_route(arg, out, cap);
  else if (strncmp(cmd, "DJ", 2) == 0)
    cmd_dj(cmd, arg, out, cap);
  else if (strcmp(cmd, "SHUTDOWN") == 0) {
    snprintf(out, cap, "{\"ok\":true}\n");
    return 1;
  } else
    fail_json(out, cap, "bad-argument", "unknown command");
  return 0;
}

/* ------------------------------------------------------------------ */
/* socket server                                                       */
/* ------------------------------------------------------------------ */

static void *client_thread(void *arg) {
  int fd = *(int *)arg;
  free(arg);
  pthread_detach(pthread_self());
  FILE *in = fdopen(fd, "r");
  if (in == NULL) {
    close(fd);
    return NULL;
  }
  char *line = NULL;
  size_t line_cap = 0;
  ssize_t n;
  /* One reply per line. The reply buffer is 64 KiB (SCAN of a large
   * library truncates its list rather than growing unboundedly). */
  static _Thread_local char reply[65536];
  while ((n = getline(&line, &line_cap, in)) >= 0) {
    while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r'))
      line[--n] = '\0';
    if (n == 0)
      continue;
    if (n >= MAX_LINE) {
      const char *err = "{\"ok\":false,\"error\":\"command too long\","
                        "\"code\":\"bad-argument\"}\n";
      (void)!write(fd, err, strlen(err));
      continue;
    }
    if (strcmp(line, "TAP") == 0) {
      /* Cast PCM tap subscription: reply, register a dup of this
       * fd as the tap, then hold the connection until the
       * subscriber goes away. Playback data flows via tap_send. */
      const char *ok = "{\"ok\":true,\"tap\":true}\n";
      (void)!write(fd, ok, strlen(ok));
      int tap_fd = dup(fd);
      if (tap_fd >= 0) {
        pthread_mutex_lock(&g_tap_mu);
        tap_drop_locked();
        g_tap_fd = tap_fd;
        pthread_mutex_unlock(&g_tap_mu);
        log_line("cast tap subscribed");
        /* Announce the current track format, if any. */
        pthread_mutex_lock(&g_st.mu);
        bool have_track = g_st.path != NULL;
        audio_format_info_t tap_info = g_st.info;
        char tap_path[1024] = "";
        if (have_track)
          snprintf(tap_path, sizeof(tap_path), "%s", g_st.path);
        pthread_mutex_unlock(&g_st.mu);
        if (have_track)
          tap_send_format(&tap_info, tap_path);
      }
      /* Block until EOF (subscriber disconnect / drop). */
      char sink[256];
      while (read(fd, sink, sizeof(sink)) > 0) {
      }
      pthread_mutex_lock(&g_tap_mu);
      if (g_tap_fd == tap_fd)
        tap_drop_locked();
      pthread_mutex_unlock(&g_tap_mu);
      log_line("cast tap unsubscribed");
      break;
    }
    int should_exit = dispatch_line(line, reply, sizeof(reply));
    (void)!write(fd, reply, strlen(reply));
    if (should_exit) {
      g_shutting_down = 1;
      if (g_listen_fd >= 0) {
        shutdown(g_listen_fd, SHUT_RDWR);
        close(g_listen_fd);
        g_listen_fd = -1;
      }
      break;
    }
    if (g_shutting_down)
      break;
  }
  free(line);
  fclose(in); /* closes fd */
  return NULL;
}

static void handle_signal(int sig) {
  (void)sig;
  g_shutting_down = 1;
  if (g_listen_fd >= 0) {
    shutdown(g_listen_fd, SHUT_RDWR);
    close(g_listen_fd);
    g_listen_fd = -1;
  }
}

/* ------------------------------------------------------------------ */
/* hardware mixer (HDA Master/Speaker + Capture unmute at startup)     */
/*                                                                     */
/* The image stages the HDA kernel modules but no audio userspace:     */
/* no PipeWire, no PulseAudio, no alsactl/amixer, no alsactl restore   */
/* at boot (see v2/audio/README.md). On Intel HDA / Realtek codecs    */
/* the Master output switch powers up muted (or at 0) on a fresh      */
/* boot, and nothing ever unmutes it — so audiod can open "default",   */
/* decode, and write PCM while the codec gates everything to silence.  */
/* The UI volume is in-process PCM scaling only; it never touches the  */
/* codec. So audiod unmutes the hardware mixer itself at startup:     */
/* still ALSA-direct, still no sound server, no amixer dependency.    */
/* Missing elements are skipped (not every codec has "Speaker"); a     */
/* mixer failure never fails startup — it only logs.                   */
/*                                                                     */
/* The capture side has the same problem in reverse: the Capture /     */
/* Mic switch powers up muted, and nothing ever unmutes it — so       */
/* Chromium's getUserMedia opens the mic and captures silence (the     */
/* call connects with an audio track that carries nothing). audiod     */
/* unmutes the capture elements too, in the same function, same       */
/* fail-soft pattern. Capture-only controls are touched here — never   */
/* the "Mic" playback switch, which would route the mic to the        */
/* speakers and risk feedback.                                         */
/* ------------------------------------------------------------------ */

#define MIXER_UNMUTE_LEVEL_PERCENT 100
#define MIXER_CAPTURE_LEVEL_PERCENT 80

/* Open the mixer on `card` (hw:<card>). Returns 0 with *out set, or
 * -1 (logged, fail-soft — the caller leaves the hardware as-is).
 * Shared by the startup unmute and the MIXERVOLUME verb, so the
 * open/attach/register/load sequence lives in exactly one place. */
static int open_mixer_on_card(int card, snd_mixer_t **out) {
  snd_mixer_t *mixer = NULL;
  int rc = snd_mixer_open(&mixer, 0);
  if (rc < 0) {
    log_line("mixer: cannot open mixer: %s — hardware volume left as-is",
             snd_strerror(rc));
    return -1;
  }
  char card_name[32];
  snprintf(card_name, sizeof(card_name), "hw:%d", card);
  rc = snd_mixer_attach(mixer, card_name);
  if (rc < 0) {
    log_line("mixer: cannot attach to %s: %s — hardware volume left as-is",
             card_name, snd_strerror(rc));
    snd_mixer_close(mixer);
    return -1;
  }
  rc = snd_mixer_selem_register(mixer, NULL, NULL);
  if (rc < 0) {
    log_line("mixer: cannot register mixer: %s — hardware volume left as-is",
             snd_strerror(rc));
    snd_mixer_close(mixer);
    return -1;
  }
  rc = snd_mixer_load(mixer);
  if (rc < 0) {
    log_line("mixer: cannot load mixer for %s: %s — hardware volume left as-is",
             card_name, snd_strerror(rc));
    snd_mixer_close(mixer);
    return -1;
  }
  *out = mixer;
  return 0;
}

/* Find a playback element by name on an open mixer, or NULL (logged)
 * when the codec has no such element. */
static snd_mixer_elem_t *find_mixer_element_quiet(snd_mixer_t *mixer,
                                                  const char *name) {
  snd_mixer_selem_id_t *sid = NULL;
  snd_mixer_selem_id_alloca(&sid);
  snd_mixer_selem_id_set_index(sid, 0);
  snd_mixer_selem_id_set_name(sid, name);
  return snd_mixer_find_selem(mixer, sid);
}

static snd_mixer_elem_t *find_mixer_element(snd_mixer_t *mixer,
                                            const char *name) {
  snd_mixer_elem_t *elem = find_mixer_element_quiet(mixer, name);
  if (elem == NULL)
    log_line("mixer: no '%s' element, skipping", name);
  return elem;
}

/* Set one playback element's volume to `percent` (0..100) of its
 * range. `elem` is the element for `name` (found by the caller);
 * `name` is only for logging. Returns 0 on success, -1 when the
 * element has no playback volume or the set fails (logged,
 * fail-soft). */
static int set_mixer_element_volume(snd_mixer_elem_t *elem, const char *name,
                                    int percent) {
  if (!snd_mixer_selem_has_playback_volume(elem)) {
    log_line("mixer: '%s' has no playback volume, skipping", name);
    return -1;
  }
  long min = 0, max = 0;
  int rc = snd_mixer_selem_get_playback_volume_range(elem, &min, &max);
  if (rc < 0) {
    log_line("mixer: cannot read '%s' volume range: %s", name, snd_strerror(rc));
    return -1;
  }
  if (max <= min) {
    log_line("mixer: '%s' has a degenerate volume range, skipping", name);
    return -1;
  }
  long value = min + (max - min) * percent / 100;
  rc = snd_mixer_selem_set_playback_volume_all(elem, value);
  if (rc < 0) {
    log_line("mixer: cannot set '%s' volume: %s", name, snd_strerror(rc));
    return -1;
  }
  log_line("mixer: '%s' volume set to %d%% (%ld of %ld)", name, percent, value,
           max);
  return 0;
}

static void unmute_mixer_element(snd_mixer_t *mixer, const char *name) {
  snd_mixer_elem_t *elem = find_mixer_element(mixer, name);
  if (elem == NULL)
    return;
  if (snd_mixer_selem_has_playback_switch(elem)) {
    int rc = snd_mixer_selem_set_playback_switch_all(elem, 1);
    if (rc < 0)
      log_line("mixer: cannot unmute '%s': %s", name, snd_strerror(rc));
    else
      log_line("mixer: '%s' unmuted", name);
  }
  /* The level is the unmute level (100% — the 0 dB ceiling, Fix 1);
   * the shared setter logs the set line. */
  (void)set_mixer_element_volume(elem, name, MIXER_UNMUTE_LEVEL_PERCENT);
}

/* Set the hardware Master level to `percent` (0..100) on the probed
 * card (g_card — the card "default" resolves to, card 0 HDA Intel
 * PCH analog, not card 1 HDMI). The one system volume: it scales
 * audiod's PCM (Music) and Chromium's ALSA-direct output alike.
 * Returns 0 on success, -1 (logged) when there is no hardware card
 * or no Master element. */
static int set_hardware_master_volume(int percent) {
  if (g_card < 0) {
    log_line("mixer: no hardware card for device '%s', cannot set Master",
             g_device);
    return -1;
  }
  snd_mixer_t *mixer = NULL;
  if (open_mixer_on_card(g_card, &mixer) != 0)
    return -1;
  snd_mixer_elem_t *elem = find_mixer_element(mixer, "Master");
  int rc = -1;
  if (elem != NULL)
    rc = set_mixer_element_volume(elem, "Master", percent);
  snd_mixer_close(mixer);
  if (rc == 0)
    ensure_playback_switches_unmuted();
  return rc;
}

/* Re-unmute the hardware playback switches (Master / Speaker / PCM /
 * Headphone) — switch only, levels untouched. The startup unmute is
 * one-shot and fail-soft; a codec that powers up late, re-mutes on
 * jack events, or was muted after boot would otherwise gate every
 * PCM write to silence while STATUS reported a healthy volume.
 * PLAY and MIXERVOLUME both call this. Fail-soft: a missing element
 * or mixer only logs. */
static void ensure_playback_switches_unmuted(void) {
  if (g_card < 0)
    return;
  snd_mixer_t *mixer = NULL;
  if (open_mixer_on_card(g_card, &mixer) != 0)
    return;
  static const char *const elements[] = {"Master", "Speaker", "PCM",
                                         "Headphone"};
  for (size_t i = 0; i < sizeof(elements) / sizeof(elements[0]); i++) {
    /* Quiet find: this runs on every PLAY, and a codec without a
     * Speaker/Headphone element must not log-spam per track. */
    snd_mixer_elem_t *elem = find_mixer_element_quiet(mixer, elements[i]);
    if (elem == NULL)
      continue;
    if (snd_mixer_selem_has_playback_switch(elem)) {
      int rc = snd_mixer_selem_set_playback_switch_all(elem, 1);
      if (rc < 0)
        log_line("mixer: cannot unmute '%s' switch: %s", elements[i],
                 snd_strerror(rc));
    }
  }
  snd_mixer_close(mixer);
}

/* Read the hardware Master level + switch back from the codec.
 * Returns 0 with *percent_out (0..100 of the element's range, the
 * front-left channel) and *muted_out (switch off; false when the
 * element has no switch), -1 when unreadable. STATUS reports this
 * instead of the cached variable, which could claim 100 while the
 * codec sat muted. */
static int read_hardware_master(int *percent_out, bool *muted_out) {
  if (g_card < 0)
    return -1;
  snd_mixer_t *mixer = NULL;
  if (open_mixer_on_card(g_card, &mixer) != 0)
    return -1;
  /* Quiet find: STATUS readback runs ~1/s while polled. */
  snd_mixer_elem_t *elem = find_mixer_element_quiet(mixer, "Master");
  if (elem == NULL || !snd_mixer_selem_has_playback_volume(elem)) {
    snd_mixer_close(mixer);
    return -1;
  }
  long min = 0, max = 0, value = 0;
  int rc = snd_mixer_selem_get_playback_volume_range(elem, &min, &max);
  if (rc < 0 || max <= min) {
    snd_mixer_close(mixer);
    return -1;
  }
  rc = snd_mixer_selem_get_playback_volume(elem, SND_MIXER_SCHN_FRONT_LEFT,
                                           &value);
  if (rc < 0) {
    snd_mixer_close(mixer);
    return -1;
  }
  int percent = (int)((value - min) * 100 / (max - min));
  if (percent < 0)
    percent = 0;
  if (percent > 100)
    percent = 100;
  bool muted = false;
  if (snd_mixer_selem_has_playback_switch(elem)) {
    int sw = 1;
    if (snd_mixer_selem_get_playback_switch(elem, SND_MIXER_SCHN_FRONT_LEFT,
                                            &sw) == 0)
      muted = sw == 0;
  }
  snd_mixer_close(mixer);
  *percent_out = percent;
  *muted_out = muted;
  return 0;
}

static void unmute_capture_element(snd_mixer_t *mixer, const char *name) {
  snd_mixer_selem_id_t *sid = NULL;
  snd_mixer_selem_id_alloca(&sid);
  snd_mixer_selem_id_set_index(sid, 0);
  snd_mixer_selem_id_set_name(sid, name);
  snd_mixer_elem_t *elem = snd_mixer_find_selem(mixer, sid);
  if (elem == NULL) {
    log_line("mixer: no '%s' capture element, skipping", name);
    return;
  }
  /* Capture switch/volume only — never the playback switch, so the mic
   * is never routed to the speakers. */
  if (snd_mixer_selem_has_capture_switch(elem)) {
    int rc = snd_mixer_selem_set_capture_switch_all(elem, 1);
    if (rc < 0)
      log_line("mixer: cannot unmute '%s' capture: %s", name, snd_strerror(rc));
    else
      log_line("mixer: '%s' capture unmuted", name);
  }
  if (snd_mixer_selem_has_capture_volume(elem)) {
    long min = 0, max = 0;
    int rc = snd_mixer_selem_get_capture_volume_range(elem, &min, &max);
    if (rc < 0) {
      log_line("mixer: cannot read '%s' capture volume range: %s", name,
               snd_strerror(rc));
      return;
    }
    if (max > min) {
      long value = min + (max - min) * MIXER_CAPTURE_LEVEL_PERCENT / 100;
      rc = snd_mixer_selem_set_capture_volume_all(elem, value);
      if (rc < 0)
        log_line("mixer: cannot set '%s' capture volume: %s", name, snd_strerror(rc));
      else
        log_line("mixer: '%s' capture volume set to %d%% (%ld of %ld)", name,
                 MIXER_CAPTURE_LEVEL_PERCENT, value, max);
    }
  }
}

static void unmute_hardware_mixer(int card) {
  if (card < 0) {
    log_line("mixer: no hardware card for device '%s', skipping", g_device);
    return;
  }
  snd_mixer_t *mixer = NULL;
  if (open_mixer_on_card(card, &mixer) != 0)
    return;
  static const char *const elements[] = {"Master", "Speaker", "PCM", "Headphone"};
  for (size_t i = 0; i < sizeof(elements) / sizeof(elements[0]); i++)
    unmute_mixer_element(mixer, elements[i]);
  /* Capture side (Layer 1 mic fix): the playback unmute above never
   * touches these, and the image has no alsactl restore — so the HDA
   * capture switch powers up muted and Chromium's getUserMedia captures
   * silence. Same fail-soft pattern: missing elements are skipped. */
  static const char *const capture_elements[] = {"Capture", "Mic", "Mic Boost",
                                                 "Internal Mic"};
  for (size_t i = 0; i < sizeof(capture_elements) / sizeof(capture_elements[0]); i++)
    unmute_capture_element(mixer, capture_elements[i]);
  snd_mixer_close(mixer);
}

static bool probe_device(int *card_out) {
  *card_out = -1;
  /* Probe identity/config logging (2026-12-22 no-audio regression:
   * a global numeric ipc_gid made libasound reject the whole
   * config, so this open failed EINVAL for every app). Name uid/
   * gid and any ALSA_CONFIG_PATH leak into audiod — audiod must
   * use the global config; the web sandbox config is sevyn-web's
   * alone (sevyn-bwrap sets it inside the sandbox only). */
  const char *alsa_config = getenv("ALSA_CONFIG_PATH");
  log_line("audio probe: snd_pcm_open(%s) uid=%d gid=%d "
           "ALSA_CONFIG_PATH=%s",
           g_device, (int)getuid(), (int)getgid(),
           alsa_config ? alsa_config : "(unset, global config)");
  snd_pcm_t *pcm = NULL;
  int rc = snd_pcm_open(&pcm, g_device, SND_PCM_STREAM_PLAYBACK, 0);
  if (rc < 0) {
    log_line("no audio device (%s): rc=%d %s", g_device, rc,
             snd_strerror(rc));
    return false;
  }
  /* Log which hardware device "default" resolves to, so a silent
   * codec (muted mixer, HDMI routing) isn't blind to diagnose. */
  snd_pcm_info_t *info = NULL;
  snd_pcm_info_alloca(&info);
  if (snd_pcm_info(pcm, info) == 0) {
    *card_out = snd_pcm_info_get_card(info);
    char *card_name = NULL;
    if (*card_out >= 0 && snd_card_get_name(*card_out, &card_name) == 0 &&
        card_name != NULL) {
      log_line("audio device %s available (card %d: %s, device %d: %s)", g_device,
               *card_out, card_name, snd_pcm_info_get_device(info),
               snd_pcm_info_get_name(info));
      free(card_name);
    } else {
      log_line("audio device %s available (card %d, device %d: %s)", g_device,
               *card_out, snd_pcm_info_get_device(info),
               snd_pcm_info_get_name(info));
    }
  } else {
    log_line("audio device %s available", g_device);
  }
  snd_pcm_close(pcm);
  return true;
}

int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc)
      g_sock_path = argv[++i];
    else if (strcmp(argv[i], "--device") == 0 && i + 1 < argc)
      g_device = argv[++i];
    else {
      fprintf(stderr, "usage: sevyn-audiod [--socket <path>] [--device <alsa>]\n");
      return 2;
    }
  }

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = handle_signal;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  signal(SIGPIPE, SIG_IGN);

  memset(&g_st, 0, sizeof(g_st));
  pthread_mutex_init(&g_st.mu, NULL);
  memset(&g_live, 0, sizeof(g_live));
  pthread_mutex_init(&g_live.mu, NULL);
  pthread_cond_init(&g_live.video_cond, NULL);
  g_live.video_shm_fd = -1;
  dj_init();
  /* Pacing waits on this condition with CLOCK_MONOTONIC deadlines
   * (see pace_wait_locked): the default condition clock is
   * CLOCK_REALTIME, which would interpret a monotonic deadline as a
   * 1970 time — already past — and never wait at all. */
  pthread_condattr_t cond_attr;
  pthread_condattr_init(&cond_attr);
  pthread_condattr_setclock(&cond_attr, CLOCK_MONOTONIC);
  pthread_cond_init(&g_st.cond, &cond_attr);
  pthread_condattr_destroy(&cond_attr);
  g_st.volume = 100;
  /* The hardware Master starts at the unmute level (100% — the 0 dB
   * ceiling, Fix 1); MIXERVOLUME keeps this in step with the level
   * actually driven. */
  g_st.mixer_volume = MIXER_UNMUTE_LEVEL_PERCENT;
  int probe_card = -1;
  g_st.device_available = probe_device(&probe_card);
  g_card = probe_card;
  if (g_st.device_available)
    unmute_hardware_mixer(probe_card);

  unlink(g_sock_path);
  g_listen_fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (g_listen_fd < 0) {
    log_line("cannot create socket: %s", strerror(errno));
    return 1;
  }
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", g_sock_path);
  if (bind(g_listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    log_line("cannot bind %s: %s", g_sock_path, strerror(errno));
    return 1;
  }
  if (listen(g_listen_fd, 8) != 0) {
    log_line("cannot listen: %s", strerror(errno));
    return 1;
  }
  log_line("audiod listening on %s (device %s)", g_sock_path, g_device);

  for (;;) {
    if (g_shutting_down)
      break;
    int fd = accept(g_listen_fd, NULL, NULL);
    if (fd < 0) {
      if (g_shutting_down)
        break;
      if (errno == EINTR)
        continue;
      log_line("accept failed: %s", strerror(errno));
      continue;
    }
    int *pfd = malloc(sizeof(int));
    if (pfd == NULL) {
      close(fd);
      continue;
    }
    *pfd = fd;
    pthread_t th;
    if (pthread_create(&th, NULL, client_thread, pfd) != 0) {
      free(pfd);
      close(fd);
    }
  }

  /* Clean shutdown: stop playback + live pumps, close the decoder
   * + device, unmap + unlink the live-audio rings. */
  dj_stop_all();
  pthread_mutex_lock(&g_st.mu);
  stop_playback_locked();
  pthread_mutex_unlock(&g_st.mu);
  stop_live_all();
  if (g_listen_fd >= 0)
    close(g_listen_fd);
  unlink(g_sock_path);
  log_line("audiod stopped");
  return 0;
}
