/* SevynOS v2 — videod: the native video-playback daemon.
 *
 * The first-party video service for the SevynOS React Native Video
 * component (v1). It demuxes + decodes local files, http(s) and HLS
 * with ffmpeg (8.1.2, LGPL build — decoders h264/hevc/vp8/vp9/aac/
 * opus/vorbis/mp3 only; no AV1, no DASH in v1; demuxers include
 * mpegts + aac (ADTS) for HLS segments) and serves
 * playback over a Unix socket (/run/sevyn-video.sock) to the RN
 * host. One line in, one JSON line out (aid-style, mirroring
 * camd/audiod):
 *
 *   OPEN <uri>          -> {ok, id, shm, width, height, duration,
 *                           hasAudio, muted, codec} or {ok:false, ...}
 *                           (first frame decoded + published, paused)
 *   SETMUTE <id> <0|1>  -> {ok, state, muted, ...status fields}
 *   PLAY <id>           -> {ok, state:"playing", ...status fields}
 *   PAUSE <id>          -> {ok, state:"paused", ...}
 *   SEEK <id> <seconds> -> {ok, state, currentTime, ...}
 *   STOP <id>           -> {ok} (stops decode, unlinks the segment,
 *                           frees the id)
 *   STATUS <id>         -> {ok, state, currentTime, duration, width,
 *                           height, fps, frames, audioFrames}
 *   LIST                -> {ok, videos:[...]}
 *   SHUTDOWN            -> {ok} then exits 0
 *
 * Error codes are stable strings the RN layer switches on:
 *   bad-argument | open-failed | no-video-stream | unsupported-codec |
 *   too-many-videos | no-such-video
 *
 * Video frames go to a per-video SHM segment /sevyn-video-<id>
 * (video-frame.h: cam_frame_header + RGBA, seqlock — the host
 * paints from it directly, exactly like the camera frame). Audio
 * is decoded, resampled to s16 48 kHz mono and written into the
 * single /sevyn-video-audio ring (aud_shm chunk protocol); audiod
 * plays it when videod asks: VIDEOSTART/VIDEOSTOP around use — the
 * camd lease pattern. The ring has ONE owner at a time: only the
 * unmuted playing video holding the audio lease writes chunks and
 * keeps audiod streaming; every other video (muted, or unmuted but
 * not the owner) decodes its audio for the A/V clock and drops the
 * samples, so it is effectively silent. The lease transfers on
 * PLAY and on unmute-while-playing (the newest claim wins; the
 * previous owner goes silent without a VIDEOSTOP/VIDEOSTART flap),
 * and is released on mute, PAUSE, STOP and END (VIDEOSTOP when the
 * owner lets go). The ring persists for the daemon's lifetime;
 * videod owns it.
 *
 * A/V sync: audio is the master clock when audio exists — a video
 * frame waits (bounded) for the audio clock to reach its pts and
 * is dropped when it is more than one frame late; video-only
 * playback paces to the monotonic clock from the first frame's
 * pts. A network stall (HLS) sets state "buffering" and holds the
 * last frame; it clears on the next frame. SEEK uses
 * av_seek_frame + decoder flush; a SEEK while paused decodes and
 * publishes the target frame immediately so the UI shows it.
 *
 * Limits (v1): max 4 concurrent videos (ids 1..4), a 1920x1080
 * pixel budget per frame (either dimension may reach 1920, so
 * 1080x1920 portrait fits; see video-frame.h), software decode.
 * No DRM, no fullscreen handling here — that is the Genesis
 * window path.
 *
 * Build (sandbox check):
 *   gcc -O2 -Wall -Wextra -Werror -I<ffmpeg-8.1.2> videod.c \
 *     -lavformat -lavcodec -lswscale -lswresample -lavutil -lpthread -lm
 * Run as root from the guest init script; log to
 * /data/logs/videod.log.
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/avutil.h>
#include <libavutil/channel_layout.h>
#include <libavutil/opt.h>
#include <libavutil/rational.h>
#include <libswresample/swresample.h>
#include <libswscale/swscale.h>

#include "../audio/audio-shm.h"
#include "../camera/camera-frame.h"
#include "video-frame.h"

#define DEFAULT_SOCK "/run/sevyn-video.sock"
#define DEFAULT_AUDIOD_SOCK "/run/sevyn-audio.sock"
#define MAX_LINE 8192
/* A video frame that is more than one frame late is dropped, never
 * queued behind: the player never falls behind the clock. */
#define MAX_VIDEO_WAIT_MS 300
/* A demux read slower than this while playing is a network stall. */
#define STALL_MS 1000
/* Paused SEEK decodes forward at most this many packets looking for
 * the target frame; a broken file must not spin the command loop. */
#define SEEK_MAX_PACKETS 600

static volatile sig_atomic_t g_stop = 0;
static const char *g_sock_path = DEFAULT_SOCK;
static const char *g_audiod_sock_path = DEFAULT_AUDIOD_SOCK;

static void on_signal(int sig)
{
    (void)sig;
    g_stop = 1;
}

static void log_msg(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "VIDEOD ");
    vfprintf(stderr, fmt, ap);
    fprintf(stderr, "\n");
    fflush(stderr);
    va_end(ap);
}

static int64_t now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int64_t wall_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void sleep_ms(int64_t ms)
{
    if (ms <= 0)
        return;
    struct timespec ts = {ms / 1000, (ms % 1000) * 1000000};
    nanosleep(&ts, NULL);
}

/* --- audiod one-shot client ------------------------------------------ */
/* VIDEOSTART / VIDEOSTOP are fire-and-forget: videod's playback must
 * never hang because audiod is down (in the sandbox test audiod may
 * not be running at all — the video still plays, silently). A
 * failure is logged, never fatal, and the reply is the audiod JSON
 * line when one arrives. */

static void audiod_call(const char *verb)
{
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0)
        return;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", g_audiod_sock_path);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        log_msg("audiod %s: cannot connect to %s (%s) — continuing silent",
                verb, g_audiod_sock_path, strerror(errno));
        close(fd);
        return;
    }
    char line[64];
    snprintf(line, sizeof(line), "%s\n", verb);
    if (write(fd, line, strlen(line)) < 0) {
        close(fd);
        return;
    }
    /* One reply line, bounded wait (audiod answers immediately; a
     * stuck audiod must not stall the decode thread). */
    struct pollfd pfd = {.fd = fd, .events = POLLIN};
    if (poll(&pfd, 1, 1000) > 0) {
        char reply[256];
        ssize_t n = read(fd, reply, sizeof(reply) - 1);
        if (n > 0) {
            reply[n] = '\0';
            if (strstr(reply, "\"ok\":true") == NULL)
                log_msg("audiod %s: unexpected reply: %s", verb, reply);
        }
    }
    close(fd);
}

/* --- video-audio ring (videod owns it) -------------------------------- */
/* One ring for all videos (videod writes, audiod reads). Created on
 * the first OPEN with audio, kept for the daemon's lifetime, unlinked
 * on exit. Chunks are 10 ms (480 s16 mono samples); the writer's
 * monotonic chunk index is the only ordering — a reader resyncs on
 * the sequence jump, per the aud_shm contract. */

static uint8_t *g_audio_shm = NULL;
static int g_audio_shm_fd = -1;
static uint64_t g_audio_next = 0; /* next chunk index to write */
static pthread_mutex_t g_audio_mu = PTHREAD_MUTEX_INITIALIZER;
/* Audio lease: id of the one video allowed to write the ring and
 * keep audiod streaming (0 = nobody). Atomic because decode threads
 * test it per audio frame (under their own v->mu) while the command
 * thread transfers it. g_audio_stream_on mirrors "VIDEOSTART sent,
 * VIDEOSTOP still owed" for the ring as a whole (not per video);
 * only the command thread and a decode thread reaching EOF change
 * it, serialised by g_audio_state_mu. */
static int g_audio_lease_id = 0;
static bool g_audio_stream_on = false;
static pthread_mutex_t g_audio_state_mu = PTHREAD_MUTEX_INITIALIZER;

static int audio_lease_owner(void)
{
    return __atomic_load_n(&g_audio_lease_id, __ATOMIC_ACQUIRE);
}

static int audio_ring_create(void)
{
    pthread_mutex_lock(&g_audio_mu);
    if (g_audio_shm != NULL) {
        pthread_mutex_unlock(&g_audio_mu);
        return 0;
    }
    int fd = shm_open(VIDEO_AUDIO_SHM_NAME, O_CREAT | O_RDWR, 0600);
    if (fd < 0) {
        log_msg("cannot create audio ring %s: %s", VIDEO_AUDIO_SHM_NAME,
                strerror(errno));
        pthread_mutex_unlock(&g_audio_mu);
        return -1;
    }
    if (ftruncate(fd, AUD_SHM_SIZE) != 0) {
        log_msg("cannot size audio ring: %s", strerror(errno));
        close(fd);
        pthread_mutex_unlock(&g_audio_mu);
        return -1;
    }
    uint8_t *base =
        mmap(NULL, AUD_SHM_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) {
        log_msg("cannot map audio ring: %s", strerror(errno));
        close(fd);
        pthread_mutex_unlock(&g_audio_mu);
        return -1;
    }
    struct aud_shm_header *h = (struct aud_shm_header *)base;
    h->magic = VIDEO_AUDIO_SHM_MAGIC;
    h->sample_rate = AUD_SHM_SAMPLE_RATE;
    h->channels = AUD_SHM_CHANNELS;
    h->frame_samples = AUD_SHM_FRAME_SAMPLES;
    h->chunk_bytes = AUD_SHM_CHUNK_BYTES;
    h->chunk_count = AUD_SHM_CHUNK_COUNT;
    h->reserved0 = 0;
    memset(h->reserved, 0, sizeof(h->reserved));
    __atomic_store_n(&h->write_pos, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&h->read_pos, 0, __ATOMIC_RELEASE);
    g_audio_shm = base;
    g_audio_shm_fd = fd;
    g_audio_next = 0;
    pthread_mutex_unlock(&g_audio_mu);
    return 0;
}

/* Write exactly one 10 ms chunk (480 s16 samples). Caller holds no
 * lock; the ring mutex serialises the (rare) two-video case. */
static void audio_ring_write_chunk(const int16_t *samples)
{
    pthread_mutex_lock(&g_audio_mu);
    if (g_audio_shm == NULL) {
        pthread_mutex_unlock(&g_audio_mu);
        return;
    }
    uint64_t n = g_audio_next++;
    uint8_t *chunk = aud_shm_chunk(g_audio_shm, n);
    uint32_t seq = aud_shm_chunk_seq(n);
    aud_shm_begin_write(chunk, seq);
    memcpy(chunk + 4, samples, AUD_SHM_CHUNK_BYTES);
    aud_shm_end_write(chunk, seq);
    struct aud_shm_header *h = (struct aud_shm_header *)g_audio_shm;
    __atomic_store_n(&h->write_pos, n + 1, __ATOMIC_RELEASE);
    pthread_mutex_unlock(&g_audio_mu);
}

/* --- per-video state --------------------------------------------------- */

typedef enum {
    V_OPENED,  /* opened, paused at 0 (or at the seek target) */
    V_PLAYING,
    V_PAUSED,
    V_ENDED,   /* EOF; holds the last frame; PLAY restarts from 0 */
    V_UNUSED
} vstate_t;

typedef struct video {
    bool used;
    int id;
    char uri[1024];
    char shm_name[64];
    int shm_fd;
    struct cam_frame_header *shm; /* mapped frame header, NULL until OPEN */
    uint32_t seq;                 /* seqlock counter, +2 per frame */
    AVFormatContext *fmt;
    int vstream;
    int astream;
    AVCodecContext *vdec;
    AVCodecContext *adec;
    struct SwsContext *sws;
    SwrContext *swr;
    int width;
    int height;
    double duration; /* seconds, 0 when unknown */
    double fps;
    char codec[32];
    bool has_audio;
    bool muted; /* SETMUTE; muted = never claims the audio lease */
    bool is_network; /* http(s): no seek-back after the first frame */
    vstate_t state;
    bool buffering;      /* network stall: holds the last frame */
    bool audio_started;  /* this video owns the lease + stream is on */
    double position;     /* seconds of the last published frame / audio */
    double audio_clock;  /* pts (s) of the end of the last audio chunk */
    uint64_t frames;     /* video frames published */
    uint64_t audio_frames; /* audio chunks written */
    uint32_t fps_window_frames;
    int64_t fps_window_start_ms;
    uint32_t fps_val;
    /* Playback clock: monotonic ms at which position 0 would play.
     * Re-based on every PLAY so pause/resume/seek never jump. */
    int64_t clock_base_ms;
    pthread_t thread;
    bool thread_running;
    volatile sig_atomic_t stop_thread; /* ask the decode thread to exit */
    bool seek_req;                     /* pending seek while playing */
    double seek_target;
    /* Resampler spill: swr output is not a multiple of 480 samples,
     * so complete 10 ms chunks out of a per-video pending buffer. */
    int16_t pending[AUD_SHM_FRAME_SAMPLES];
    int pending_n;
    pthread_mutex_t mu;
} video_t;

static video_t g_videos[VIDEO_MAX_VIDEOS];

/* Claim the audio lease for v (PLAY / unmute-while-playing; newest
 * claim wins). The previous owner goes effectively silent at once —
 * its decode thread's next audio_feed sees it no longer owns the
 * lease and drops samples — and audiod keeps streaming across the
 * transfer, so there is no VIDEOSTOP/VIDEOSTART flap. Returns true
 * when the caller must send VIDEOSTART (stream was off). Caller
 * must NOT hold v->mu. Claims only come from the (single) command
 * thread; holding v->mu across the state check + exchange closes
 * the race with a decode thread reaching EOF — either the claim
 * lands first and EOF's release stops the stream, or EOF marks
 * the video ended first and the claim is refused. */
static bool audio_lease_claim(video_t *v)
{
    pthread_mutex_lock(&v->mu);
    if (v->state != V_PLAYING || v->muted || !v->has_audio) {
        pthread_mutex_unlock(&v->mu);
        return false;
    }
    int prev = __atomic_exchange_n(&g_audio_lease_id, v->id,
                                   __ATOMIC_ACQ_REL);
    if (prev >= 1 && prev <= VIDEO_MAX_VIDEOS && prev != v->id) {
        video_t *pv = &g_videos[prev - 1];
        pthread_mutex_lock(&pv->mu);
        pv->audio_started = false;
        pv->pending_n = 0; /* stale spill must not replay later */
        pthread_mutex_unlock(&pv->mu);
    }
    bool need_start = false;
    pthread_mutex_lock(&g_audio_state_mu);
    if (!g_audio_stream_on) {
        g_audio_stream_on = true;
        need_start = true;
    }
    pthread_mutex_unlock(&g_audio_state_mu);
    v->audio_started = true;
    pthread_mutex_unlock(&v->mu);
    return need_start;
}

/* Release the lease if v owns it (mute / PAUSE / STOP / END).
 * Returns true when the caller must send VIDEOSTOP. A non-owner
 * release is a no-op (another video's audio is never stopped by
 * this video pausing). Caller must NOT hold v->mu. */
static bool audio_lease_release(video_t *v)
{
    int expected = v->id;
    bool was_owner = __atomic_compare_exchange_n(
        &g_audio_lease_id, &expected, 0, false, __ATOMIC_ACQ_REL,
        __ATOMIC_ACQUIRE);
    bool need_stop = false;
    if (was_owner) {
        pthread_mutex_lock(&g_audio_state_mu);
        if (g_audio_stream_on) {
            g_audio_stream_on = false;
            need_stop = true;
        }
        pthread_mutex_unlock(&g_audio_state_mu);
    }
    pthread_mutex_lock(&v->mu);
    v->audio_started = false;
    if (was_owner)
        v->pending_n = 0;
    pthread_mutex_unlock(&v->mu);
    return need_stop;
}

static const char *state_name(vstate_t s)
{
    switch (s) {
    case V_OPENED:
        return "opened";
    case V_PLAYING:
        return "playing";
    case V_PAUSED:
        return "paused";
    case V_ENDED:
        return "ended";
    default:
        return "unknown";
    }
}

/* Must hold v->mu (or the video is single-threaded at OPEN/STOP). */
static void publish_frame(video_t *v, const uint8_t *rgba, double pts)
{
    struct cam_frame_header *h = v->shm;
    if (h == NULL)
        return;
    uint32_t seq = v->seq + 1; /* odd while writing */
    cam_frame_begin_write(h, seq);
    h->width = (uint32_t)v->width;
    h->height = (uint32_t)v->height;
    h->timestamp_ms = (uint64_t)wall_ms();
    h->frame_no = v->frames + 1;
    memcpy((uint8_t *)h + CAM_FRAME_HEADER_SIZE, rgba,
           (size_t)v->width * v->height * 4);
    cam_frame_end_write(h, seq + 1);
    v->seq = seq + 1;
    v->frames++;
    v->position = pts;
    v->buffering = false;
    int64_t now = now_ms();
    if (v->fps_window_start_ms == 0)
        v->fps_window_start_ms = now;
    if (now - v->fps_window_start_ms >= 1000) {
        v->fps_val = v->fps_window_frames;
        v->fps_window_frames = 0;
        v->fps_window_start_ms = now;
    }
    v->fps_window_frames++;
}

/* Caller holds v->mu. Audible = unmuted AND lease owner; anything
 * else decodes for the clock and drops the samples. */
static bool audio_audible_locked(video_t *v)
{
    return v->has_audio && !v->muted && audio_lease_owner() == v->id;
}

/* Feed resampled s16 mono 48 kHz samples into the audio ring, in
 * 10 ms chunks. The tail (< 480 samples) waits in v->pending for
 * the next audio frame; flush_audio() pads + publishes it on
 * pause/stop/seek/end so no partial chunk is ever lost mid-word. */

static void audio_feed(video_t *v, const int16_t *samples, int count,
                       double pts)
{
    if (!audio_audible_locked(v)) {
        /* Silent (muted or not the lease owner): drop the samples
         * and any spill, so an unmute / lease claim starts clean at
         * the current position instead of replaying stale audio.
         * The clock below still advances — A/V sync is unaffected. */
        v->pending_n = 0;
        double end_pts = pts + (double)count / (double)AUD_SHM_SAMPLE_RATE;
        if (end_pts > v->audio_clock)
            v->audio_clock = end_pts;
        if (end_pts > v->position && v->state == V_PLAYING)
            v->position = end_pts;
        return;
    }
    int off = 0;
    while (off < count) {
        int take = AUD_SHM_FRAME_SAMPLES - v->pending_n;
        if (take > count - off)
            take = count - off;
        memcpy(v->pending + v->pending_n, samples + off,
               (size_t)take * sizeof(int16_t));
        v->pending_n += take;
        off += take;
        if (v->pending_n == AUD_SHM_FRAME_SAMPLES) {
            audio_ring_write_chunk(v->pending);
            v->pending_n = 0;
            v->audio_frames++;
        }
    }
    /* The audio clock is the end of the last complete sample: the
     * video side waits on it, so it must advance with the audio
     * actually written, not with the resampler's spill. */
    double end_pts = pts + (double)count / (double)AUD_SHM_SAMPLE_RATE;
    if (end_pts > v->audio_clock)
        v->audio_clock = end_pts;
    if (end_pts > v->position && v->state == V_PLAYING)
        v->position = end_pts;
}

static void flush_audio(video_t *v)
{
    if (!audio_audible_locked(v)) {
        v->pending_n = 0; /* silent: never write the spill */
        return;
    }
    if (v->pending_n > 0) {
        memset(v->pending + v->pending_n, 0,
               (size_t)(AUD_SHM_FRAME_SAMPLES - v->pending_n) *
                   sizeof(int16_t));
        audio_ring_write_chunk(v->pending);
        v->pending_n = 0;
        v->audio_frames++;
    }
}

/* --- decode ------------------------------------------------------------ */
/* One decode thread per playing video. It owns the format context
 * and both decoders while it runs; the command thread only sets
 * stop_thread / seek_req (atomics + v->mu for the target) and joins
 * the thread before touching the decoders itself (paused SEEK,
 * STOP). Position/clock fields are written under v->mu by the
 * thread and read under v->mu by STATUS — the thread takes the
 * mutex only for those short updates, never across a blocking
 * read or a sleep, so STATUS never stalls behind a decode. */

static double frame_pts_sec(video_t *v, const AVFrame *frame)
{
    if (frame->best_effort_timestamp == AV_NOPTS_VALUE)
        return v->position;
    AVRational tb = v->fmt->streams[v->vstream]->time_base;
    return (double)frame->best_effort_timestamp * av_q2d(tb);
}

static double audio_pts_sec(video_t *v, const AVFrame *frame)
{
    if (frame->best_effort_timestamp == AV_NOPTS_VALUE)
        return v->audio_clock;
    AVRational tb = v->fmt->streams[v->astream]->time_base;
    return (double)frame->best_effort_timestamp * av_q2d(tb);
}

/* Decode + resample one audio frame into the ring. Returns 0. */
static int decode_audio_frame(video_t *v, AVFrame *frame)
{
    if (v->swr == NULL)
        return 0;
    double pts = audio_pts_sec(v, frame);
    int out_samples = swr_get_out_samples(v->swr, frame->nb_samples) + 256;
    int16_t *out = malloc((size_t)out_samples * sizeof(int16_t));
    if (out == NULL)
        return -1;
    uint8_t *out_ptr = (uint8_t *)out;
    int got = swr_convert(v->swr, &out_ptr, out_samples,
                          (const uint8_t **)frame->data, frame->nb_samples);
    if (got > 0) {
        pthread_mutex_lock(&v->mu);
        audio_feed(v, out, got, pts);
        pthread_mutex_unlock(&v->mu);
    }
    free(out);
    return 0;
}

/* Convert one decoded video frame to RGBA and publish it, paced to
 * its pts. Returns 0 (published), 1 (dropped — too late) or -1
 * (thread was asked to stop while waiting). */
static int publish_video_frame(video_t *v, AVFrame *frame)
{
    double pts = frame_pts_sec(v, frame);
    double frame_dur = v->fps > 0.0 ? 1.0 / v->fps : 0.04;
    int64_t due_ms;
    pthread_mutex_lock(&v->mu);
    due_ms = v->clock_base_ms + (int64_t)(pts * 1000.0);
    bool has_audio = v->has_audio;
    pthread_mutex_unlock(&v->mu);

    if (has_audio) {
        /* Audio is the master clock: wait (bounded) for the audio
         * clock to reach this frame's pts. If the audio clock is
         * already past pts + one frame, the frame is late — drop
         * it. The bound keeps a stalled audio side from freezing
         * video forever; past it, fall through to monotonic
         * pacing. */
        int64_t waited = 0;
        for (;;) {
            if (v->stop_thread)
                return -1;
            pthread_mutex_lock(&v->mu);
            double ac = v->audio_clock;
            pthread_mutex_unlock(&v->mu);
            if (ac >= pts)
                break;
            if (ac > pts + frame_dur) {
                return 1; /* audio already past us: late, drop */
            }
            if (waited >= MAX_VIDEO_WAIT_MS)
                break;
            sleep_ms(2);
            waited += 2;
        }
    }
    /* Monotonic pacing: sleep until the frame is due, drop it when
     * it is more than one frame late. */
    for (;;) {
        if (v->stop_thread)
            return -1;
        int64_t now = now_ms();
        if (now >= due_ms)
            break;
        if (due_ms - now > 1000) {
            /* Clock jumped (seek re-based while we waited): re-read. */
            pthread_mutex_lock(&v->mu);
            due_ms = v->clock_base_ms + (int64_t)(pts * 1000.0);
            pthread_mutex_unlock(&v->mu);
            if (due_ms - now > 1000)
                break; /* still far out: publish now, never sleep >1 s */
        }
        sleep_ms(due_ms - now > 10 ? 10 : due_ms - now);
    }
    if (now_ms() > due_ms + (int64_t)(frame_dur * 1000.0))
        return 1; /* more than one frame late: drop */

    if (v->sws == NULL)
        return 1;
    uint8_t *rgba = malloc((size_t)v->width * v->height * 4);
    if (rgba == NULL)
        return 1;
    uint8_t *dst[4] = {rgba, NULL, NULL, NULL};
    int stride[4] = {v->width * 4, 0, 0, 0};
    sws_scale(v->sws, (const uint8_t *const *)frame->data, frame->linesize,
              0, v->height, dst, stride);
    pthread_mutex_lock(&v->mu);
    publish_frame(v, rgba, pts);
    pthread_mutex_unlock(&v->mu);
    free(rgba);
    return 0;
}

/* Seek + flush, then re-base the clocks. Caller holds v->mu when
 * called from the command thread (paused SEEK); the decode thread
 * calls it with the mutex held as well — never across a blocking
 * call. Audio spill is dropped: post-seek audio starts clean. */
static int do_seek_locked(video_t *v, double seconds)
{
    AVStream *st = v->fmt->streams[v->vstream];
    int64_t ts = av_rescale_q((int64_t)(seconds * AV_TIME_BASE), AV_TIME_BASE_Q,
                              st->time_base);
    if (av_seek_frame(v->fmt, v->vstream, ts, AVSEEK_FLAG_BACKWARD) < 0)
        return -1;
    avcodec_flush_buffers(v->vdec);
    if (v->adec != NULL)
        avcodec_flush_buffers(v->adec);
    v->pending_n = 0;
    v->position = seconds;
    v->audio_clock = seconds;
    v->clock_base_ms = now_ms() - (int64_t)(seconds * 1000.0);
    v->seek_req = false;
    return 0;
}

/* Decode forward from the current demux position until the first
 * video frame at/after `seconds` and publish it immediately (no
 * pacing). Audio frames met on the way are decoded and dropped
 * (nothing is written to the ring). Returns 0 when a frame was
 * published. Used for paused SEEK (after seeking) and for the
 * OPEN first frame (seconds = -inf: the first frame, whatever its
 * pts). Caller guarantees no decode thread is running. */
static int decode_forward_publish(video_t *v, double seconds)
{
    AVPacket *pkt = av_packet_alloc();
    AVFrame *frame = av_frame_alloc();
    if (pkt == NULL || frame == NULL) {
        av_packet_free(&pkt);
        av_frame_free(&frame);
        return -1;
    }
    int rc = -1;
    for (int i = 0; i < SEEK_MAX_PACKETS; i++) {
        if (av_read_frame(v->fmt, pkt) < 0)
            break; /* EOF before the target: keep the last frame */
        if (pkt->stream_index == v->vstream) {
            if (avcodec_send_packet(v->vdec, pkt) == 0) {
                while (avcodec_receive_frame(v->vdec, frame) == 0) {
                    double pts = frame_pts_sec(v, frame);
                    if (pts + 0.001 < seconds) {
                        av_frame_unref(frame);
                        continue;
                    }
                    /* Publish without pacing: the UI wants the
                     * target frame now, not at its wall time. */
                    uint8_t *rgba =
                        malloc((size_t)v->width * v->height * 4);
                    if (rgba != NULL) {
                        uint8_t *dst[4] = {rgba, NULL, NULL, NULL};
                        int stride[4] = {v->width * 4, 0, 0, 0};
                        sws_scale(v->sws,
                                  (const uint8_t *const *)frame->data,
                                  frame->linesize, 0, v->height, dst, stride);
                        pthread_mutex_lock(&v->mu);
                        publish_frame(v, rgba, pts);
                        pthread_mutex_unlock(&v->mu);
                        free(rgba);
                        rc = 0;
                    }
                    av_frame_unref(frame);
                    goto done;
                }
            }
        } else if (pkt->stream_index == v->astream && v->adec != NULL) {
            /* Drain the audio decoder so its buffers do not replay
             * pre-seek audio on the next PLAY. */
            if (avcodec_send_packet(v->adec, pkt) == 0) {
                while (avcodec_receive_frame(v->adec, frame) == 0)
                    av_frame_unref(frame);
            }
        }
        av_packet_unref(pkt);
    }
done:
    av_packet_free(&pkt);
    av_frame_free(&frame);
    return rc;
}

/* Paused SEEK: seek, then publish the target frame immediately so
 * the UI shows it instead of the old frame. */
static int seek_publish_frame(video_t *v, double seconds)
{
    pthread_mutex_lock(&v->mu);
    if (do_seek_locked(v, seconds) != 0) {
        pthread_mutex_unlock(&v->mu);
        return -1;
    }
    pthread_mutex_unlock(&v->mu);
    return decode_forward_publish(v, seconds);
}

static void video_end_locked(video_t *v)
{
    /* EOF: hold the last frame, report ended, stop the audio side.
     * Called from the decode thread with v->mu held for the state
     * change; the audiod call happens after, without the mutex. */
    flush_audio(v);
    v->state = V_ENDED;
    v->buffering = false;
    if (v->duration > 0.0)
        v->position = v->duration;
    log_msg("video %d ended (frames %llu, audio chunks %llu)", v->id,
            (unsigned long long)v->frames,
            (unsigned long long)v->audio_frames);
}

static void *decode_thread(void *arg)
{
    video_t *v = arg;
    AVPacket *pkt = av_packet_alloc();
    AVFrame *frame = av_frame_alloc();
    if (pkt == NULL || frame == NULL) {
        av_packet_free(&pkt);
        av_frame_free(&frame);
        pthread_mutex_lock(&v->mu);
        v->thread_running = false;
        pthread_mutex_unlock(&v->mu);
        return NULL;
    }
    bool ended = false;
    while (!v->stop_thread) {
        /* Pending seek while playing: the command thread only sets
         * the flag; the decode thread performs the seek so the
         * format context is never touched from two threads. */
        pthread_mutex_lock(&v->mu);
        bool seek = v->seek_req;
        double target = v->seek_target;
        pthread_mutex_unlock(&v->mu);
        if (seek) {
            pthread_mutex_lock(&v->mu);
            do_seek_locked(v, target);
            pthread_mutex_unlock(&v->mu);
        }
        int64_t t0 = now_ms();
        int r = av_read_frame(v->fmt, pkt);
        int64_t read_ms = now_ms() - t0;
        if (r < 0) {
            if (r == AVERROR_EOF || v->stop_thread) {
                ended = !v->stop_thread;
                break;
            }
            /* Transient read error (network hiccup): treat like a
             * stall, retry briefly, then end rather than spin. */
            pthread_mutex_lock(&v->mu);
            v->buffering = true;
            pthread_mutex_unlock(&v->mu);
            log_msg("video %d read error %d, retrying", v->id, r);
            sleep_ms(200);
            continue;
        }
        if (read_ms > STALL_MS) {
            pthread_mutex_lock(&v->mu);
            v->buffering = true;
            pthread_mutex_unlock(&v->mu);
            log_msg("video %d stalled %lld ms on read (buffering)", v->id,
                    (long long)read_ms);
        }
        if (pkt->stream_index == v->vstream) {
            if (avcodec_send_packet(v->vdec, pkt) == 0) {
                while (avcodec_receive_frame(v->vdec, frame) == 0) {
                    int pr = publish_video_frame(v, frame);
                    av_frame_unref(frame);
                    if (pr < 0)
                        break;
                    /* pr == 1 is a dropped frame: keep decoding,
                     * the next frame is due sooner. */
                }
            }
        } else if (pkt->stream_index == v->astream && v->adec != NULL) {
            if (avcodec_send_packet(v->adec, pkt) == 0) {
                while (avcodec_receive_frame(v->adec, frame) == 0) {
                    decode_audio_frame(v, frame);
                    av_frame_unref(frame);
                }
            }
        }
        av_packet_unref(pkt);
        if (v->stop_thread)
            break;
    }
    av_packet_free(&pkt);
    av_frame_free(&frame);
    pthread_mutex_lock(&v->mu);
    v->thread_running = false;
    if (ended)
        video_end_locked(v); /* flushes while still lease owner */
    pthread_mutex_unlock(&v->mu);
    if (ended && audio_lease_release(v))
        audiod_call("VIDEOSTOP");
    return NULL;
}

/* Ask the decode thread to exit and wait for it. Idempotent; safe
 * to call with the video idle (no thread). */
static void stop_thread_join(video_t *v)
{
    v->stop_thread = 1;
    if (v->thread_running) {
        pthread_join(v->thread, NULL);
        v->thread_running = false;
    }
    v->stop_thread = 0;
}

/* Start the decode thread (video must be in PLAYING state with the
 * clock already re-based). Returns 0 on success. */
static int start_thread(video_t *v)
{
    v->stop_thread = 0;
    v->thread_running = true;
    if (pthread_create(&v->thread, NULL, decode_thread, v) != 0) {
        v->thread_running = false;
        return -1;
    }
    return 0;
}

/* --- lifecycle --------------------------------------------------------- */

static void teardown_video(video_t *v)
{
    /* Caller guarantees no decode thread is running. */
    if (v->sws != NULL) {
        sws_freeContext(v->sws);
        v->sws = NULL;
    }
    if (v->swr != NULL) {
        swr_free(&v->swr);
        v->swr = NULL;
    }
    if (v->vdec != NULL) {
        avcodec_free_context(&v->vdec);
        v->vdec = NULL;
    }
    if (v->adec != NULL) {
        avcodec_free_context(&v->adec);
        v->adec = NULL;
    }
    if (v->fmt != NULL) {
        avformat_close_input(&v->fmt);
        v->fmt = NULL;
    }
    if (v->shm != NULL) {
        munmap(v->shm, VIDEO_SHM_SIZE);
        v->shm = NULL;
    }
    if (v->shm_fd >= 0) {
        close(v->shm_fd);
        v->shm_fd = -1;
    }
    if (v->shm_name[0] != '\0') {
        shm_unlink(v->shm_name);
        v->shm_name[0] = '\0';
    }
    v->used = false;
    v->state = V_UNUSED;
    v->uri[0] = '\0';
    v->has_audio = false;
    v->muted = false;
    v->is_network = false;
    v->audio_started = false;
    v->pending_n = 0;
}

static bool codec_supported_video(enum AVCodecID id)
{
    return id == AV_CODEC_ID_H264 || id == AV_CODEC_ID_HEVC ||
           id == AV_CODEC_ID_VP8 || id == AV_CODEC_ID_VP9;
}

static bool codec_supported_audio(enum AVCodecID id)
{
    return id == AV_CODEC_ID_AAC || id == AV_CODEC_ID_OPUS ||
           id == AV_CODEC_ID_VORBIS || id == AV_CODEC_ID_MP3;
}

/* --- JSON -------------------------------------------------------------- */

static void json_escape(FILE *f, const char *s)
{
    for (const char *p = s; *p; p++) {
        if (*p == '"' || *p == '\\')
            fputc('\\', f);
        else if (*p == '\n')
            fputs("\\n", f);
        else
            fputc(*p, f);
    }
}

static void reply_err(FILE *out, const char *code, const char *message)
{
    fprintf(out, "{\"ok\":false,\"code\":\"%s\",\"message\":\"", code);
    json_escape(out, message);
    fprintf(out, "\"}\n");
}

/* Status fields shared by PLAY/PAUSE/SEEK/STATUS replies. Caller
 * holds v->mu. */
static void status_fields_locked(FILE *out, video_t *v)
{
    const char *state = v->buffering && v->state == V_PLAYING
                            ? "buffering"
                            : state_name(v->state);
    fprintf(out,
            "\"id\":%d,\"state\":\"%s\",\"currentTime\":%.3f,"
            "\"duration\":%.3f,\"width\":%d,\"height\":%d,\"fps\":%u,"
            "\"frames\":%llu,\"audioFrames\":%llu,\"hasAudio\":%s,"
            "\"muted\":%s,\"codec\":\"%s\",\"shm\":\"%s\"",
            v->id, state, v->position, v->duration, v->width, v->height,
            v->fps_val, (unsigned long long)v->frames,
            (unsigned long long)v->audio_frames, v->has_audio ? "true" : "false",
            v->muted ? "true" : "false",
            v->codec, v->shm_name);
}

static video_t *find_video(int id)
{
    if (id < 1 || id > VIDEO_MAX_VIDEOS)
        return NULL;
    video_t *v = &g_videos[id - 1];
    return v->used ? v : NULL;
}

/* --- OPEN -------------------------------------------------------------- */

static void handle_open(FILE *out, const char *uri)
{
    if (uri == NULL || uri[0] == '\0') {
        reply_err(out, "bad-argument", "OPEN requires a URI");
        return;
    }
    /* Reject control characters / overlong URIs before ffmpeg sees
     * them; a plain path, file:// URL or http(s)/HLS URL is valid. */
    if (strlen(uri) >= sizeof(((video_t *)0)->uri) || strchr(uri, '\n') != NULL) {
        reply_err(out, "bad-argument", "URI too long or invalid");
        return;
    }
    video_t *v = NULL;
    for (int i = 0; i < VIDEO_MAX_VIDEOS; i++) {
        if (!g_videos[i].used) {
            v = &g_videos[i];
            break;
        }
    }
    if (v == NULL) {
        reply_err(out, "too-many-videos",
                  "maximum 4 concurrent videos are already open");
        return;
    }
    int id = (int)(v - g_videos) + 1;

    char path[1024];
    const char *input = uri;
    if (strncmp(uri, "file://", 7) == 0)
        input = uri + 7;
    snprintf(path, sizeof(path), "%s", input);
    bool is_network = strncmp(input, "http://", 7) == 0 ||
                      strncmp(input, "https://", 8) == 0;

    AVFormatContext *fmt = NULL;
    AVDictionary *opts = NULL;
    if (is_network) {
        /* Bound the demuxer's network waits so a dead HLS URL
         * fails OPEN instead of hanging the command loop. */
        av_dict_set(&opts, "timeout", "5000000", 0);
        av_dict_set(&opts, "rw_timeout", "5000000", 0);
    }
    if (avformat_open_input(&fmt, path, NULL, &opts) != 0) {
        av_dict_free(&opts);
        reply_err(out, "open-failed", "cannot open URI (demux failed)");
        return;
    }
    av_dict_free(&opts);
    if (avformat_find_stream_info(fmt, NULL) < 0) {
        avformat_close_input(&fmt);
        reply_err(out, "open-failed", "cannot probe streams");
        return;
    }
    const AVCodec *vcodec = NULL;
    int vstream = av_find_best_stream(fmt, AVMEDIA_TYPE_VIDEO, -1, -1, &vcodec, 0);
    if (vstream < 0 || vcodec == NULL) {
        avformat_close_input(&fmt);
        reply_err(out, "no-video-stream", "no video stream in URI");
        return;
    }
    if (!codec_supported_video(vcodec->id)) {
        avformat_close_input(&fmt);
        reply_err(out, "unsupported-codec",
                  "video codec is not supported in v1 (h264/hevc/vp8/vp9 only)");
        return;
    }
    AVStream *vs = fmt->streams[vstream];
    AVCodecParameters *par = vs->codecpar;
    /* Pixel-budget cap, not separate W/H caps: 1080x1920 portrait
     * fits the same segment as 1920x1080 (video-frame.h). Each
     * dimension is still capped at 1920 (the painter's per-axis
     * bound), and the product at the 1920x1080 budget. */
    if (par->width <= 0 || par->height <= 0 || par->width > VIDEO_FRAME_MAX_W ||
        par->height > VIDEO_FRAME_MAX_H ||
        (int64_t)par->width * par->height > VIDEO_FRAME_MAX_PIXELS) {
        avformat_close_input(&fmt);
        reply_err(out, "unsupported-codec",
                  "video exceeds the 1920x1080 pixel budget");
        return;
    }
    AVCodecContext *vdec = avcodec_alloc_context3(vcodec);
    if (vdec == NULL ||
        avcodec_parameters_to_context(vdec, par) < 0 ||
        avcodec_open2(vdec, vcodec, NULL) < 0) {
        avcodec_free_context(&vdec);
        avformat_close_input(&fmt);
        reply_err(out, "open-failed", "cannot open video decoder");
        return;
    }
    /* Audio is optional: a stream with an unsupported codec is
     * ignored (silent video) rather than failing the OPEN — the
     * video is still watchable and hasAudio says so. */
    const AVCodec *acodec = NULL;
    int astream =
        av_find_best_stream(fmt, AVMEDIA_TYPE_AUDIO, -1, -1, &acodec, 0);
    AVCodecContext *adec = NULL;
    bool has_audio = false;
    if (astream >= 0 && acodec != NULL && codec_supported_audio(acodec->id)) {
        AVCodecContext *ac = avcodec_alloc_context3(acodec);
        if (ac != NULL &&
            avcodec_parameters_to_context(
                ac, fmt->streams[astream]->codecpar) == 0 &&
            avcodec_open2(ac, acodec, NULL) == 0) {
            adec = ac;
            has_audio = true;
        } else {
            avcodec_free_context(&ac);
        }
    } else {
        astream = -1;
    }

    struct SwsContext *sws = sws_getContext(
        par->width, par->height, (enum AVPixelFormat)par->format, par->width,
        par->height, AV_PIX_FMT_RGBA, SWS_BILINEAR, NULL, NULL, NULL);
    if (sws == NULL) {
        avcodec_free_context(&adec);
        avcodec_free_context(&vdec);
        avformat_close_input(&fmt);
        reply_err(out, "open-failed", "cannot create scaler");
        return;
    }
    SwrContext *swr = NULL;
    if (has_audio) {
        AVChannelLayout out_layout;
        av_channel_layout_default(&out_layout, 1);
        AVChannelLayout in_layout = adec->ch_layout;
        if (swr_alloc_set_opts2(&swr, &out_layout, AV_SAMPLE_FMT_S16,
                                AUD_SHM_SAMPLE_RATE, &in_layout,
                                adec->sample_fmt, adec->sample_rate, 0,
                                NULL) != 0 ||
            swr_init(swr) != 0) {
            swr_free(&swr);
            swr = NULL;
            avcodec_free_context(&adec);
            adec = NULL;
            astream = -1;
            has_audio = false;
            log_msg("video %d: resampler failed, continuing silent", id);
        }
    }
    if (has_audio && audio_ring_create() != 0) {
        /* The ring is the only way audio reaches audiod; without
         * it the video plays silent rather than failing OPEN. */
        log_msg("video %d: audio ring unavailable, continuing silent", id);
        swr_free(&swr);
        swr = NULL;
        avcodec_free_context(&adec);
        adec = NULL;
        astream = -1;
        has_audio = false;
    }

    /* Create the frame segment (per-video lifetime: unlinked on
     * STOP or daemon exit). */
    char shm_name[64];
    snprintf(shm_name, sizeof(shm_name), "%s%d", VIDEO_SHM_PREFIX, id);
    int shm_fd = shm_open(shm_name, O_CREAT | O_RDWR, 0600);
    if (shm_fd < 0) {
        swr_free(&swr);
        avcodec_free_context(&adec);
        avcodec_free_context(&vdec);
        avformat_close_input(&fmt);
        reply_err(out, "open-failed", "cannot create video frame segment");
        return;
    }
    if (ftruncate(shm_fd, (off_t)VIDEO_SHM_SIZE) != 0) {
        close(shm_fd);
        shm_unlink(shm_name);
        swr_free(&swr);
        avcodec_free_context(&adec);
        avcodec_free_context(&vdec);
        avformat_close_input(&fmt);
        reply_err(out, "open-failed", "cannot size video frame segment");
        return;
    }
    void *map = mmap(NULL, VIDEO_SHM_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED,
                     shm_fd, 0);
    if (map == MAP_FAILED) {
        close(shm_fd);
        shm_unlink(shm_name);
        swr_free(&swr);
        avcodec_free_context(&adec);
        avcodec_free_context(&vdec);
        avformat_close_input(&fmt);
        reply_err(out, "open-failed", "cannot map video frame segment");
        return;
    }
    struct cam_frame_header *hdr = map;
    hdr->magic = VIDEO_FRAME_MAGIC;
    hdr->seq = 0;
    hdr->width = 0;
    hdr->height = 0;
    hdr->timestamp_ms = 0;
    hdr->frame_no = 0;

    double duration = 0.0;
    if (fmt->duration != AV_NOPTS_VALUE && fmt->duration > 0)
        duration = (double)fmt->duration / (double)AV_TIME_BASE;
    double fps = 0.0;
    if (vs->avg_frame_rate.num > 0 && vs->avg_frame_rate.den > 0)
        fps = av_q2d(vs->avg_frame_rate);
    else if (vs->r_frame_rate.num > 0 && vs->r_frame_rate.den > 0)
        fps = av_q2d(vs->r_frame_rate);

    memset(v, 0, sizeof(*v));
    pthread_mutex_init(&v->mu, NULL);
    v->used = true;
    v->id = id;
    snprintf(v->uri, sizeof(v->uri), "%s", uri);
    snprintf(v->shm_name, sizeof(v->shm_name), "%s", shm_name);
    v->shm_fd = shm_fd;
    v->shm = hdr;
    v->fmt = fmt;
    v->vstream = vstream;
    v->astream = astream;
    v->vdec = vdec;
    v->adec = adec;
    v->sws = sws;
    v->swr = swr;
    v->width = par->width;
    v->height = par->height;
    v->duration = duration;
    v->fps = fps;
    snprintf(v->codec, sizeof(v->codec), "%s", avcodec_get_name(vcodec->id));
    v->has_audio = has_audio;
    v->muted = false;
    v->is_network = is_network;
    v->state = V_OPENED;
    v->clock_base_ms = now_ms();
    /* First frame on OPEN: decode one frame and publish it paused,
     * so the UI shows a poster instead of a blank surface before
     * PLAY. Best-effort — a stream whose first frame cannot be
     * decoded yet (live edge, broken GOP) still opens; PLAY then
     * publishes as before. For a local file, seek back to 0 after
     * publishing so PLAY starts exactly at the beginning (the
     * packets consumed here are re-read); for http(s)/HLS do NOT
     * seek — on a live playlist that could jump to the DVR start —
     * playback simply continues from just after the first frame. */
    if (decode_forward_publish(v, -1e30) != 0)
        log_msg("video %d: no first frame on OPEN (continuing)", id);
    if (!is_network) {
        pthread_mutex_lock(&v->mu);
        do_seek_locked(v, 0.0); /* best-effort; position 0 either way */
        v->position = 0.0;
        v->audio_clock = 0.0;
        pthread_mutex_unlock(&v->mu);
    } else {
        pthread_mutex_lock(&v->mu);
        v->position = 0.0;
        v->audio_clock = 0.0;
        pthread_mutex_unlock(&v->mu);
    }
    log_msg("open video %d: %s %dx%d %.3fs fps %.2f audio %s", id, v->codec,
            v->width, v->height, duration, fps, has_audio ? "yes" : "no");
    fprintf(out,
            "{\"ok\":true,\"id\":%d,\"shm\":\"%s\",\"width\":%d,\"height\":%d,"
            "\"duration\":%.3f,\"hasAudio\":%s,\"muted\":%s,\"codec\":\"%s\"}\n",
            id, shm_name, v->width, v->height, duration,
            has_audio ? "true" : "false", v->muted ? "true" : "false",
            v->codec);
}

/* --- verbs ------------------------------------------------------------- */

static void handle_play(FILE *out, int id)
{
    video_t *v = find_video(id);
    if (v == NULL) {
        reply_err(out, "no-such-video", "no video with that id");
        return;
    }
    bool claim_audio = false;
    pthread_mutex_lock(&v->mu);
    if (v->state == V_PLAYING) {
        /* PLAY on a playing video is idempotent for playback, but
         * it re-claims the audio lease when unmuted: PLAY is one of
         * the two lease-transfer triggers (with unmute). */
        claim_audio = v->has_audio && !v->muted &&
                      audio_lease_owner() != v->id;
        pthread_mutex_unlock(&v->mu);
        if (claim_audio && audio_lease_claim(v))
            audiod_call("VIDEOSTART");
        pthread_mutex_lock(&v->mu);
        fprintf(out, "{\"ok\":true,");
        status_fields_locked(out, v);
        fprintf(out, "}\n");
        pthread_mutex_unlock(&v->mu);
        return;
    }
    if (v->state == V_ENDED) {
        /* PLAY after ended restarts from 0 (decode thread is gone,
         * so seeking here is safe). */
        do_seek_locked(v, 0.0);
    }
    v->state = V_PLAYING;
    v->buffering = false;
    v->clock_base_ms = now_ms() - (int64_t)(v->position * 1000.0);
    v->audio_clock = v->position;
    /* Muted videos never claim the lease and never VIDEOSTART:
     * they play silent and leave any other owner's audio alone. */
    claim_audio = v->has_audio && !v->muted;
    int rc = start_thread(v);
    if (rc != 0) {
        v->state = V_PAUSED;
        pthread_mutex_unlock(&v->mu);
        reply_err(out, "open-failed", "cannot start decode thread");
        return;
    }
    pthread_mutex_unlock(&v->mu);
    if (claim_audio && audio_lease_claim(v))
        audiod_call("VIDEOSTART");
    /* Rebuild the full reply (state may already have advanced). */
    pthread_mutex_lock(&v->mu);
    fprintf(out, "{\"ok\":true,");
    status_fields_locked(out, v);
    fprintf(out, "}\n");
    pthread_mutex_unlock(&v->mu);
}

static void handle_pause(FILE *out, int id)
{
    video_t *v = find_video(id);
    if (v == NULL) {
        reply_err(out, "no-such-video", "no video with that id");
        return;
    }
    pthread_mutex_lock(&v->mu);
    bool was_playing = v->state == V_PLAYING;
    pthread_mutex_unlock(&v->mu);
    if (was_playing) {
        stop_thread_join(v);
        pthread_mutex_lock(&v->mu);
        flush_audio(v); /* while still owner, so the spill plays */
        v->state = V_PAUSED;
        v->buffering = false;
        pthread_mutex_unlock(&v->mu);
        /* Release after the flush; a non-owner pause stops nothing. */
        if (audio_lease_release(v))
            audiod_call("VIDEOSTOP");
    }
    pthread_mutex_lock(&v->mu);
    fprintf(out, "{\"ok\":true,");
    status_fields_locked(out, v);
    fprintf(out, "}\n");
    pthread_mutex_unlock(&v->mu);
}

static void handle_seek(FILE *out, int id, const char *arg)
{
    video_t *v = find_video(id);
    if (v == NULL) {
        reply_err(out, "no-such-video", "no video with that id");
        return;
    }
    char *end = NULL;
    double seconds = strtod(arg ? arg : "", &end);
    if (arg == NULL || end == arg || *end != '\0' || !isfinite(seconds)) {
        reply_err(out, "bad-argument", "SEEK requires a number of seconds");
        return;
    }
    if (seconds < 0.0 || (v->duration > 0.0 && seconds > v->duration)) {
        char msg[128];
        snprintf(msg, sizeof(msg), "seek %.3f is outside 0..%.3f", seconds,
                 v->duration);
        reply_err(out, "bad-argument", msg);
        return;
    }
    pthread_mutex_lock(&v->mu);
    vstate_t state = v->state;
    pthread_mutex_unlock(&v->mu);
    if (state == V_PLAYING) {
        /* The decode thread performs the seek (it owns the format
         * context); the reply reports the target immediately. */
        pthread_mutex_lock(&v->mu);
        v->seek_req = true;
        v->seek_target = seconds;
        v->position = seconds;
        v->audio_clock = seconds;
        v->clock_base_ms = now_ms() - (int64_t)(seconds * 1000.0);
        fprintf(out, "{\"ok\":true,");
        status_fields_locked(out, v);
        fprintf(out, "}\n");
        pthread_mutex_unlock(&v->mu);
        return;
    }
    /* Paused / opened / ended: seek + publish the target frame now. */
    if (seek_publish_frame(v, seconds) != 0) {
        /* No frame published (EOF before target, or a broken
         * file): still report the seek — the position moved, the
         * last frame holds. */
        pthread_mutex_lock(&v->mu);
        v->position = seconds;
        pthread_mutex_unlock(&v->mu);
    }
    pthread_mutex_lock(&v->mu);
    if (v->state == V_ENDED)
        v->state = V_PAUSED; /* a seek off the end re-opens playback */
    fprintf(out, "{\"ok\":true,");
    status_fields_locked(out, v);
    fprintf(out, "}\n");
    pthread_mutex_unlock(&v->mu);
}

static void handle_stop(FILE *out, int id)
{
    video_t *v = find_video(id);
    if (v == NULL) {
        reply_err(out, "no-such-video", "no video with that id");
        return;
    }
    /* Release first: the decode thread goes silent at once (its
     * audio_feed gate closes), then join it. */
    bool need_audio_stop = audio_lease_release(v);
    stop_thread_join(v);
    if (need_audio_stop)
        audiod_call("VIDEOSTOP");
    pthread_mutex_lock(&v->mu);
    pthread_mutex_unlock(&v->mu);
    pthread_mutex_destroy(&v->mu);
    teardown_video(v);
    fprintf(out, "{\"ok\":true,\"id\":%d}\n", id);
    log_msg("stop video %d", id);
}

static void handle_setmute(FILE *out, int id, const char *arg)
{
    video_t *v = find_video(id);
    if (v == NULL) {
        reply_err(out, "no-such-video", "no video with that id");
        return;
    }
    if (arg == NULL || (strcmp(arg, "0") != 0 && strcmp(arg, "1") != 0)) {
        reply_err(out, "bad-argument", "SETMUTE requires <id> <0|1>");
        return;
    }
    bool muted = arg[0] == '1';
    bool playing = false;
    bool has_audio = false;
    pthread_mutex_lock(&v->mu);
    v->muted = muted;
    if (muted)
        v->pending_n = 0; /* spill must not replay on unmute */
    playing = v->state == V_PLAYING;
    has_audio = v->has_audio;
    pthread_mutex_unlock(&v->mu);
    if (muted) {
        /* Muting the owner releases the lease and stops audiod;
         * muting anyone else touches nothing. The decode thread
         * keeps decoding (clock) and drops samples from here on. */
        if (audio_lease_release(v))
            audiod_call("VIDEOSTOP");
    } else if (playing && has_audio) {
        /* Unmute while playing starts audio now: claim the lease
         * (transferring it from any current owner, who goes
         * silent) and start audiod if the stream was off. Unmute
         * while paused/opened only clears the flag — PLAY claims. */
        if (audio_lease_claim(v))
            audiod_call("VIDEOSTART");
    }
    pthread_mutex_lock(&v->mu);
    fprintf(out, "{\"ok\":true,");
    status_fields_locked(out, v);
    fprintf(out, "}\n");
    pthread_mutex_unlock(&v->mu);
}

static void handle_status(FILE *out, int id)
{
    video_t *v = find_video(id);
    if (v == NULL) {
        reply_err(out, "no-such-video", "no video with that id");
        return;
    }
    pthread_mutex_lock(&v->mu);
    fprintf(out, "{\"ok\":true,");
    status_fields_locked(out, v);
    fprintf(out, "}\n");
    pthread_mutex_unlock(&v->mu);
}

static void handle_list(FILE *out)
{
    fprintf(out, "{\"ok\":true,\"videos\":[");
    bool first = true;
    for (int i = 0; i < VIDEO_MAX_VIDEOS; i++) {
        video_t *v = &g_videos[i];
        if (!v->used)
            continue;
        pthread_mutex_lock(&v->mu);
        fprintf(out, "%s{\"id\":%d,\"state\":\"%s\",\"uri\":\"", first ? "" : ",",
                v->id, state_name(v->state));
        json_escape(out, v->uri);
        fprintf(out,
                "\",\"width\":%d,\"height\":%d,\"duration\":%.3f,"
                "\"currentTime\":%.3f,\"muted\":%s}",
                v->width, v->height, v->duration, v->position,
                v->muted ? "true" : "false");
        pthread_mutex_unlock(&v->mu);
        first = false;
    }
    fprintf(out, "]}\n");
}

/* One client connection: lines until EOF. Returns true on SHUTDOWN. */
static bool handle_client(int fd)
{
    FILE *in = fdopen(fd, "r");
    FILE *out = fdopen(dup(fd), "w");
    if (!in || !out) {
        if (in)
            fclose(in);
        if (out)
            fclose(out);
        return false;
    }
    char line[MAX_LINE];
    bool shutdown = false;
    while (fgets(line, sizeof(line), in) != NULL) {
        size_t n = strlen(line);
        while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r'))
            line[--n] = '\0';
        if (n == 0)
            continue;
        char verb[32];
        if (sscanf(line, "%31s", verb) != 1) {
            reply_err(out, "bad-argument", "empty command");
            fflush(out);
            continue;
        }
        if (strcmp(verb, "OPEN") == 0) {
            const char *arg = line + 4;
            while (*arg == ' ')
                arg++;
            handle_open(out, *arg ? arg : NULL);
        } else if (strcmp(verb, "PLAY") == 0) {
            int id = 0;
            if (sscanf(line, "%*s %d", &id) != 1)
                reply_err(out, "bad-argument", "PLAY requires a video id");
            else
                handle_play(out, id);
        } else if (strcmp(verb, "PAUSE") == 0) {
            int id = 0;
            if (sscanf(line, "%*s %d", &id) != 1)
                reply_err(out, "bad-argument", "PAUSE requires a video id");
            else
                handle_pause(out, id);
        } else if (strcmp(verb, "SEEK") == 0) {
            int id = 0;
            char arg[64];
            if (sscanf(line, "%*s %d %63s", &id, arg) != 2)
                reply_err(out, "bad-argument", "SEEK requires id + seconds");
            else
                handle_seek(out, id, arg);
        } else if (strcmp(verb, "STOP") == 0) {
            int id = 0;
            if (sscanf(line, "%*s %d", &id) != 1)
                reply_err(out, "bad-argument", "STOP requires a video id");
            else
                handle_stop(out, id);
        } else if (strcmp(verb, "SETMUTE") == 0) {
            int id = 0;
            char arg[16];
            if (sscanf(line, "%*s %d %15s", &id, arg) != 2)
                reply_err(out, "bad-argument", "SETMUTE requires <id> <0|1>");
            else
                handle_setmute(out, id, arg);
        } else if (strcmp(verb, "STATUS") == 0) {
            int id = 0;
            if (sscanf(line, "%*s %d", &id) != 1)
                reply_err(out, "bad-argument", "STATUS requires a video id");
            else
                handle_status(out, id);
        } else if (strcmp(verb, "LIST") == 0) {
            handle_list(out);
        } else if (strcmp(verb, "SHUTDOWN") == 0) {
            fprintf(out, "{\"ok\":true}\n");
            fflush(out);
            shutdown = true;
            break;
        } else {
            reply_err(out, "bad-argument", "unknown command");
        }
        fflush(out);
        if (g_stop)
            break;
    }
    fclose(in);
    fclose(out);
    return shutdown;
}

static void usage(void)
{
    fprintf(stderr,
            "usage: sevyn-videod [--socket <path>] [--audiod-socket <path>]\n");
}

int main(int argc, char **argv)
{
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc)
            g_sock_path = argv[++i];
        else if (strcmp(argv[i], "--audiod-socket") == 0 && i + 1 < argc)
            g_audiod_sock_path = argv[++i];
        else {
            usage();
            return 2;
        }
    }
    memset(g_videos, 0, sizeof(g_videos));
    for (int i = 0; i < VIDEO_MAX_VIDEOS; i++) {
        g_videos[i].shm_fd = -1;
        g_videos[i].vstream = -1;
        g_videos[i].astream = -1;
        g_videos[i].state = V_UNUSED;
    }
    avformat_network_init();
    /* A previous daemon that died without unlinking leaves stale
     * segments under the same names; drop them so the first OPEN
     * starts from a clean header instead of a dead frame. */
    for (int i = 1; i <= VIDEO_MAX_VIDEOS; i++) {
        char name[64];
        snprintf(name, sizeof(name), "%s%d", VIDEO_SHM_PREFIX, i);
        shm_unlink(name);
    }
    shm_unlink(VIDEO_AUDIO_SHM_NAME);
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
    signal(SIGPIPE, SIG_IGN);

    int srv = socket(AF_UNIX, SOCK_STREAM, 0);
    if (srv < 0) {
        perror("socket");
        return 1;
    }
    struct sockaddr_un addr;
    if (strlen(g_sock_path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "VIDEOD error: socket path too long: %s\n", g_sock_path);
        close(srv);
        return 1;
    }
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", g_sock_path);
    unlink(g_sock_path);
    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        perror("bind");
        close(srv);
        return 1;
    }
    if (listen(srv, 8) != 0) {
        perror("listen");
        close(srv);
        return 1;
    }
    log_msg("listening on %s (audiod %s)", g_sock_path, g_audiod_sock_path);
    bool shutdown = false;
    while (!g_stop && !shutdown) {
        struct pollfd pfd = {.fd = srv, .events = POLLIN};
        int r = poll(&pfd, 1, 1000);
        if (r < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (r == 0)
            continue;
        int fd = accept(srv, NULL, NULL);
        if (fd < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        shutdown = handle_client(fd);
        close(fd);
    }
    /* Stop every decode thread first (a thread holds its video's
     * format context), then tear the videos down and drop the
     * segments so no reader keeps a stale mapping to a dead
     * daemon's frames. */
    for (int i = 0; i < VIDEO_MAX_VIDEOS; i++) {
        video_t *v = &g_videos[i];
        if (!v->used)
            continue;
        if (audio_lease_release(v))
            audiod_call("VIDEOSTOP");
        stop_thread_join(v);
        pthread_mutex_destroy(&v->mu);
        teardown_video(v);
    }
    pthread_mutex_lock(&g_audio_mu);
    if (g_audio_shm != NULL) {
        munmap(g_audio_shm, AUD_SHM_SIZE);
        g_audio_shm = NULL;
    }
    if (g_audio_shm_fd >= 0) {
        close(g_audio_shm_fd);
        g_audio_shm_fd = -1;
    }
    pthread_mutex_unlock(&g_audio_mu);
    shm_unlink(VIDEO_AUDIO_SHM_NAME);
    close(srv);
    unlink(g_sock_path);
    avformat_network_deinit();
    log_msg("stopped");
    return 0;
}
