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
 *   VIDEOSTOP         stop video playout (the ring stays mapped)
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
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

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
   * unlinks it (stop only unmaps). */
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
    if (g_live.mic_running && shm != NULL) {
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
  if (g_live.mic_running) {
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "busy",
              "microphone is in use by a call (MICSTART); "
              "recording cannot share it");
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
  if (g_live.recording) {
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "busy",
              "microphone is recording to a file (RECORD); "
              "a call cannot share it");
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
 * already buffered by videod is not replayed from chunk 0. */
static void cmd_videostart(char *out, size_t cap) {
  pthread_mutex_lock(&g_live.mu);
  if (g_live.video_running) {
    pthread_mutex_unlock(&g_live.mu);
    snprintf(out, cap, "{\"ok\":true,\"streaming\":true,\"shm\":\"%s\"}\n",
             VIDEO_AUDIO_SHM_NAME);
    return;
  }
  if (g_live.video_shm == NULL) {
    int fd = shm_open(VIDEO_AUDIO_SHM_NAME, O_RDWR, 0600);
    if (fd < 0) {
      pthread_mutex_unlock(&g_live.mu);
      fail_json(out, cap, "no-audio-device",
                "video audio ring not present (open a video first)");
      return;
    }
    uint8_t *base =
        mmap(NULL, AUD_SHM_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) {
      close(fd);
      pthread_mutex_unlock(&g_live.mu);
      fail_json(out, cap, "no-audio-device",
                "cannot map video audio ring");
      return;
    }
    struct aud_shm_header *h = (struct aud_shm_header *)base;
    if (h->magic != VIDEO_AUDIO_SHM_MAGIC) {
      munmap(base, AUD_SHM_SIZE);
      close(fd);
      pthread_mutex_unlock(&g_live.mu);
      fail_json(out, cap, "no-audio-device",
                "video audio ring has the wrong magic");
      return;
    }
    g_live.video_shm = base;
    g_live.video_shm_fd = fd;
  }
  char err[256];
  snd_pcm_t *pcm = NULL;
  if (live_open_playback(&pcm, err, sizeof(err)) != 0) {
    pthread_mutex_unlock(&g_live.mu);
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
    pthread_mutex_unlock(&g_live.mu);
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
    pthread_mutex_unlock(&g_live.mu);
    fail_json(out, cap, "no-audio-device", "cannot start video thread");
    return;
  }
  pthread_mutex_unlock(&g_live.mu);
  log_line("live: video-audio playout started");
  snprintf(out, cap, "{\"ok\":true,\"streaming\":true,\"shm\":\"%s\"}\n",
           VIDEO_AUDIO_SHM_NAME);
}

static void cmd_videostop(char *out, size_t cap) {
  pthread_mutex_lock(&g_live.mu);
  if (!g_live.video_running) {
    pthread_mutex_unlock(&g_live.mu);
    snprintf(out, cap, "{\"ok\":true,\"streaming\":false}\n");
    return;
  }
  g_live.video_running = false;
  g_live.video_stop = 1;
  pthread_t th = g_live.video_thread;
  pthread_mutex_unlock(&g_live.mu);
  pthread_join(th, NULL);
  pthread_mutex_lock(&g_live.mu);
  g_live.video_pcm = NULL;
  g_live.video_thread_running = false;
  pthread_mutex_unlock(&g_live.mu);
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
  pthread_t mic_th = 0, live_th = 0, video_th = 0;
  bool mic_run = g_live.mic_running || g_live.recording;
  bool rec_run = g_live.recording;
  bool live_run = g_live.live_running;
  bool video_run = g_live.video_running;
  if (mic_run) {
    g_live.mic_running = false;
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
             "\"outputRoute\":\"%s\",\"outputDevice\":\"%s\"}\n",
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
             g_tap_fd >= 0 ? "true" : "false", route_name, route_addr);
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
             "\"outputRoute\":\"%s\",\"outputDevice\":\"%s\"}\n",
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
             g_tap_fd >= 0 ? "true" : "false", route_name, route_addr);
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
  snd_pcm_t *pcm = NULL;
  int rc = snd_pcm_open(&pcm, g_device, SND_PCM_STREAM_PLAYBACK, 0);
  if (rc < 0) {
    log_line("no audio device (%s): %s", g_device, snd_strerror(rc));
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
