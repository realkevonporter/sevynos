/* SevynOS v2 — audiod decode layer implementation. See audio-decode.h. */

#define _POSIX_C_SOURCE 200809L

#include "audio-decode.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>

#define MINIMP3_IMPLEMENTATION
#include "third_party/minimp3.h"
#define MINIMP3_IMPLEMENTATION
#include "third_party/minimp3_ex.h"
#define DR_FLAC_IMPLEMENTATION
#include "third_party/dr_flac.h"
/* stb_vorbis compiles as its own translation unit (its static
 * get_bits collides with minimp3's in this file); here we only need
 * the declarations. */
#define STB_VORBIS_HEADER_ONLY
#include "third_party/stb_vorbis.c"

/* AAC (.m4a / .aac) via the image build's own ffmpeg 8.1.2 (same
 * private prefix videod links — see v2/image/build-genesis-image.sh;
 * no sysroot -dev headers, no new staged libs: libavformat /
 * libavcodec / libswresample are already in the image for videod).
 * Only compiled when the build defines SEVYN_HAVE_FFMPEG (the
 * Genesis/M13 image builds and the CI audiod job do; the M9 image
 * has no ffmpeg, so there the AAC branch compiles out entirely and
 * .m4a/.aac keep refusing exactly as before). */
#ifdef SEVYN_HAVE_FFMPEG
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/avutil.h>
#include <libavutil/channel_layout.h>
#include <libavutil/samplefmt.h>
#include <libswresample/swresample.h>
#endif

/* ------------------------------------------------------------------ */
/* shared helpers                                                      */
/* ------------------------------------------------------------------ */

static void set_err(char *err, size_t cap, const char *msg) {
  if (err == NULL || cap == 0)
    return;
  snprintf(err, cap, "%s", msg);
}

static uint16_t rd_u16le(const uint8_t *p) {
  return (uint16_t)(p[0] | (p[1] << 8));
}

static uint32_t rd_u32le(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
         ((uint32_t)p[3] << 24);
}

static int has_ext(const char *path, const char *ext) {
  size_t plen = strlen(path);
  size_t elen = strlen(ext);
  if (plen < elen)
    return 0;
  return strcasecmp(path + plen - elen, ext) == 0;
}

int audio_decoder_is_audio_path(const char *path) {
  return has_ext(path, ".wav") || has_ext(path, ".mp3") || has_ext(path, ".flac") ||
         has_ext(path, ".ogg")
#ifdef SEVYN_HAVE_FFMPEG
         || has_ext(path, ".m4a") || has_ext(path, ".aac")
#endif
      ;
}

/* ------------------------------------------------------------------ */
/* WAV — own RIFF parser                                               */
/* ------------------------------------------------------------------ */

typedef struct wav_decoder {
  FILE *f;
  uint64_t data_start; /* file offset of the data chunk payload */
  uint64_t data_bytes;
  uint64_t frames_read; /* PCM frames delivered so far */
  uint16_t format_tag;  /* 1 = PCM, 3 = IEEE float */
  uint16_t bits;        /* 8 | 16 | 24 | 32 */
  uint16_t bytes_per_frame;
} wav_decoder_t;

/* Convert one raw frame (channels * bytes_per_sample) to s16. */
static void wav_frame_to_s16(const wav_decoder_t *w, const uint8_t *in, int16_t *out) {
  for (uint16_t c = 0; c < w->bytes_per_frame / (w->bits / 8); c++) {
    const uint8_t *s = in + c * (w->bits / 8);
    int32_t v = 0;
    switch (w->bits) {
    case 8:
      /* unsigned 8-bit: 128 is silence. */
      v = ((int32_t)s[0] - 128) << 8;
      break;
    case 16:
      v = (int16_t)rd_u16le(s);
      break;
    case 24: {
      int32_t x = (int32_t)(s[0] | (s[1] << 8) | (s[2] << 16));
      if (x & 0x800000)
        x -= 0x1000000;
      v = x >> 8;
      break;
    }
    case 32:
      if (w->format_tag == 3) {
        float fv;
        memcpy(&fv, s, sizeof(fv));
        if (fv > 1.0f)
          fv = 1.0f;
        if (fv < -1.0f)
          fv = -1.0f;
        v = (int32_t)(fv * 32767.0f);
      } else {
        v = (int32_t)rd_u32le(s) >> 16;
      }
      break;
    default:
      v = 0;
      break;
    }
    if (v > 32767)
      v = 32767;
    if (v < -32768)
      v = -32768;
    out[c] = (int16_t)v;
  }
}

static wav_decoder_t *wav_open(FILE *f, audio_format_info_t *info, char *err,
                               size_t err_cap) {
  /* The caller has consumed "RIFF" + size + "WAVE"; walk chunks until
   * fmt + data are both found. Unknown chunks are skipped (odd sizes
   * are word-padded per the RIFF spec). */
  uint8_t hdr[8];
  int have_fmt = 0, have_data = 0;
  uint16_t channels = 0;
  uint32_t sample_rate = 0;
  uint16_t bits = 0, format_tag = 0, block_align = 0;
  uint64_t data_start = 0, data_bytes = 0;

  for (;;) {
    if (fread(hdr, 1, 8, f) != 8) {
      set_err(err, err_cap, "truncated WAV file");
      return NULL;
    }
    uint32_t size = rd_u32le(hdr + 4);
    if (memcmp(hdr, "fmt ", 4) == 0) {
      if (size < 16) {
        set_err(err, err_cap, "WAV fmt chunk too small");
        return NULL;
      }
      uint8_t fmt[40];
      size_t want = size < sizeof(fmt) ? size : sizeof(fmt);
      if (fread(fmt, 1, want, f) != want) {
        set_err(err, err_cap, "truncated WAV fmt chunk");
        return NULL;
      }
      if (size > want && fseek(f, (long)(size - want), SEEK_CUR) != 0) {
        set_err(err, err_cap, "truncated WAV fmt chunk");
        return NULL;
      }
      format_tag = rd_u16le(fmt);
      channels = rd_u16le(fmt + 2);
      sample_rate = rd_u32le(fmt + 4);
      block_align = rd_u16le(fmt + 12);
      bits = rd_u16le(fmt + 14);
      have_fmt = 1;
    } else if (memcmp(hdr, "data", 4) == 0) {
      data_start = (uint64_t)ftell(f);
      data_bytes = size;
      have_data = 1;
      break; /* data is conventionally last; stop scanning here. */
    } else {
      /* Skip unknown chunk (word-aligned). */
      long skip = (long)(size + (size & 1u));
      if (fseek(f, skip, SEEK_CUR) != 0) {
        set_err(err, err_cap, "truncated WAV file");
        return NULL;
      }
    }
    if (have_fmt && have_data)
      break;
  }
  if (!have_fmt) {
    set_err(err, err_cap, "WAV file has no fmt chunk");
    return NULL;
  }
  if (!have_data) {
    set_err(err, err_cap, "WAV file has no data chunk");
    return NULL;
  }
  if (format_tag != 1 && format_tag != 3) {
    set_err(err, err_cap, "unsupported WAV encoding (only PCM and IEEE float)");
    return NULL;
  }
  if (channels == 0 || channels > 2 || sample_rate == 0 || sample_rate > 192000) {
    set_err(err, err_cap, "unsupported WAV channel count or sample rate");
    return NULL;
  }
  if (bits != 8 && bits != 16 && bits != 24 && bits != 32) {
    set_err(err, err_cap, "unsupported WAV bit depth");
    return NULL;
  }
  if (block_align != channels * (bits / 8)) {
    set_err(err, err_cap, "WAV block align does not match format");
    return NULL;
  }
  if (fseek(f, (long)data_start, SEEK_SET) != 0) {
    set_err(err, err_cap, "cannot seek in WAV file");
    return NULL;
  }
  /* A file whose data chunk promises more bytes than are actually
   * on disk IS truncated — refuse it outright instead of reporting
   * a duration for audio that is not there. (A 100-byte head of a
   * 4 MB WAV must fail the probe, not "play" 0.3 ms of it.) */
  struct stat st;
  if (fstat(fileno(f), &st) != 0 || (uint64_t)st.st_size < data_start ||
      data_start + data_bytes > (uint64_t)st.st_size) {
    set_err(err, err_cap, "truncated WAV file (data chunk is incomplete)");
    return NULL;
  }

  wav_decoder_t *w = calloc(1, sizeof(*w));
  if (w == NULL) {
    set_err(err, err_cap, "out of memory");
    return NULL;
  }
  w->f = f;
  w->data_start = data_start;
  w->data_bytes = data_bytes;
  w->format_tag = format_tag;
  w->bits = bits;
  w->bytes_per_frame = block_align;

  snprintf(info->format, sizeof(info->format), "wav");
  info->sample_rate = sample_rate;
  info->channels = channels;
  info->total_frames = data_bytes / block_align;
  info->duration_sec =
      info->total_frames == 0 ? 0.0 : (double)info->total_frames / (double)sample_rate;
  return w;
}

static int wav_read(wav_decoder_t *w, int16_t *out, size_t frames) {
  size_t got_frames = 0;
  uint8_t *raw = malloc(w->bytes_per_frame * frames);
  if (raw == NULL)
    return -1;
  size_t want_bytes = w->bytes_per_frame * frames;
  size_t got_bytes = fread(raw, 1, want_bytes, w->f);
  got_frames = got_bytes / w->bytes_per_frame;
  for (size_t i = 0; i < got_frames; i++)
    wav_frame_to_s16(w, raw + i * w->bytes_per_frame, out + i * (w->bytes_per_frame / (w->bits / 8)));
  free(raw);
  w->frames_read += got_frames;
  if (got_frames < frames && ferror(w->f))
    return -1;
  return (int)got_frames;
}

static int wav_seek(wav_decoder_t *w, uint64_t frame) {
  uint64_t off = w->data_start + frame * w->bytes_per_frame;
  if (off > w->data_start + w->data_bytes)
    return -1;
  if (fseek(w->f, (long)off, SEEK_SET) != 0)
    return -1;
  w->frames_read = frame;
  return 0;
}

/* ------------------------------------------------------------------ */
/* AAC — libavcodec (SEVYN_HAVE_FFMPEG only)                           */
/* ------------------------------------------------------------------ */
/* Demux with libavformat (MP4/M4A container, or raw ADTS for .aac),
 * decode AAC with libavcodec, convert to interleaved s16 at the
 * file's native rate/channels with libswresample (the decoder
 * normally emits planar float; swr is the one conversion for every
 * sample format the decoder can return, so read() never has a
 * per-format branch). Output contract matches the other decoders:
 * interleaved s16, native rate, 1-2 channels, total_frames from the
 * container duration (0 when the container does not know, same as
 * VBR mp3). A corrupt packet is skipped, never fatal: the demuxer
 * is bounded by the file, so a garbage file decodes to EOF instead
 * of hanging the playback thread. */
#ifdef SEVYN_HAVE_FFMPEG

typedef struct aac_decoder {
  AVFormatContext *fmt;
  AVCodecContext *dec;
  SwrContext *swr;
  int stream_idx;
  uint16_t channels;
  uint32_t sample_rate;
  uint64_t total_frames; /* 0 when the container duration is unknown */
  int demux_eof;         /* av_read_frame returned < 0 */
  int decoder_flushed;   /* NULL packet sent */
  int16_t *pending;      /* converted s16 frames not yet delivered */
  size_t pending_frames;
  size_t pending_pos;
  size_t pending_cap;
} aac_decoder_t;

static void aac_free_partially(aac_decoder_t *a) {
  if (a == NULL)
    return;
  free(a->pending);
  if (a->swr != NULL)
    swr_free(&a->swr);
  if (a->dec != NULL)
    avcodec_free_context(&a->dec);
  if (a->fmt != NULL)
    avformat_close_input(&a->fmt);
  free(a);
}

static int aac_swr_init(aac_decoder_t *a) {
  AVChannelLayout out_layout;
  av_channel_layout_default(&out_layout, (int)a->channels);
  int rc = swr_alloc_set_opts2(&a->swr, &out_layout, AV_SAMPLE_FMT_S16,
                               (int)a->sample_rate, &a->dec->ch_layout,
                               a->dec->sample_fmt, a->dec->sample_rate, 0, NULL);
  av_channel_layout_uninit(&out_layout);
  if (rc < 0 || a->swr == NULL)
    return -1;
  if (swr_init(a->swr) < 0)
    return -1;
  return 0;
}

/* Append converted s16 frames to the pending buffer (compacts +
 * grows as needed). Returns 0 on success, -1 on allocation failure. */
static int aac_pending_push(aac_decoder_t *a, const int16_t *data, size_t frames) {
  if (frames == 0)
    return 0;
  if (a->pending_pos > 0) {
    size_t kept = a->pending_frames - a->pending_pos;
    if (kept > 0)
      memmove(a->pending, a->pending + a->pending_pos * a->channels,
              kept * a->channels * sizeof(int16_t));
    a->pending_frames = kept;
    a->pending_pos = 0;
  }
  if (a->pending_frames + frames > a->pending_cap) {
    size_t want = a->pending_frames + frames;
    size_t cap = a->pending_cap == 0 ? 8192 : a->pending_cap;
    while (cap < want)
      cap *= 2;
    int16_t *grown = realloc(a->pending, cap * a->channels * sizeof(int16_t));
    if (grown == NULL)
      return -1;
    a->pending = grown;
    a->pending_cap = cap;
  }
  memcpy(a->pending + a->pending_frames * a->channels, data,
         frames * a->channels * sizeof(int16_t));
  a->pending_frames += frames;
  return 0;
}

/* Convert one decoded frame to s16 and append it to pending.
 * Returns 0 on success, -1 on failure. */
static int aac_convert_frame(aac_decoder_t *a, AVFrame *frame) {
  /* swr delay + this frame's samples, in frames. */
  int64_t delay = swr_get_delay(a->swr, (int64_t)a->sample_rate);
  int64_t want = delay + frame->nb_samples;
  if (want <= 0 || want > (int64_t)1 << 20)
    return -1;
  int16_t *tmp = malloc((size_t)want * a->channels * sizeof(int16_t));
  if (tmp == NULL)
    return -1;
  uint8_t *out = (uint8_t *)tmp;
  int got = swr_convert(a->swr, &out, (int)want, (const uint8_t **)frame->data,
                        frame->nb_samples);
  if (got < 0) {
    free(tmp);
    return -1;
  }
  int rc = aac_pending_push(a, tmp, (size_t)got);
  free(tmp);
  return rc;
}

/* Decode until one frame lands in pending, the stream drains, or a
 * hard error occurs. Returns 1 (frame converted), 0 (fully drained),
 * -1 (hard error). */
static int aac_decode_one(aac_decoder_t *a) {
  AVPacket *pkt = av_packet_alloc();
  AVFrame *frame = av_frame_alloc();
  if (pkt == NULL || frame == NULL) {
    av_packet_free(&pkt);
    av_frame_free(&frame);
    return -1;
  }
  int result = -1;
  for (;;) {
    int rc = avcodec_receive_frame(a->dec, frame);
    if (rc == 0) {
      result = aac_convert_frame(a, frame) == 0 ? 1 : -1;
      av_frame_unref(frame);
      break;
    }
    if (rc != AVERROR(EAGAIN)) {
      /* AVERROR_EOF: the decoder is drained. Any other error after
       * the demuxer is done is also the end, not a crash. */
      result = (rc == AVERROR_EOF || a->demux_eof) ? 0 : -1;
      break;
    }
    /* Need another packet (or a flush, once the demuxer is done). */
    if (a->demux_eof) {
      if (!a->decoder_flushed) {
        if (avcodec_send_packet(a->dec, NULL) < 0) {
          result = -1;
          break;
        }
        a->decoder_flushed = 1;
        continue;
      }
      result = 0;
      break;
    }
    if (av_read_frame(a->fmt, pkt) < 0) {
      a->demux_eof = 1;
      continue;
    }
    if (pkt->stream_index != a->stream_idx) {
      av_packet_unref(pkt);
      continue;
    }
    /* A corrupt packet is skipped (the demuxer is bounded by the
     * file, so this cannot loop forever); a clean stream never
     * takes this branch. */
    avcodec_send_packet(a->dec, pkt);
    av_packet_unref(pkt);
  }
  av_packet_free(&pkt);
  av_frame_free(&frame);
  return result;
}

static aac_decoder_t *aac_open(const char *path, audio_format_info_t *info, char *err,
                               size_t err_cap) {
  AVFormatContext *fmt = NULL;
  if (avformat_open_input(&fmt, path, NULL, NULL) < 0) {
    set_err(err, err_cap, "not a decodable AAC file");
    return NULL;
  }
  if (avformat_find_stream_info(fmt, NULL) < 0) {
    avformat_close_input(&fmt);
    set_err(err, err_cap, "not a decodable AAC file");
    return NULL;
  }
  int idx = av_find_best_stream(fmt, AVMEDIA_TYPE_AUDIO, -1, -1, NULL, 0);
  if (idx < 0) {
    avformat_close_input(&fmt);
    set_err(err, err_cap, "AAC file has no audio stream");
    return NULL;
  }
  AVStream *st = fmt->streams[idx];
  AVCodecParameters *par = st->codecpar;
  if (par->codec_id != AV_CODEC_ID_AAC) {
    avformat_close_input(&fmt);
    set_err(err, err_cap, "not an AAC audio stream");
    return NULL;
  }
  const AVCodec *codec = avcodec_find_decoder(AV_CODEC_ID_AAC);
  if (codec == NULL) {
    avformat_close_input(&fmt);
    set_err(err, err_cap, "AAC decoder unavailable");
    return NULL;
  }
  aac_decoder_t *a = calloc(1, sizeof(*a));
  if (a == NULL) {
    avformat_close_input(&fmt);
    set_err(err, err_cap, "out of memory");
    return NULL;
  }
  a->fmt = fmt;
  a->stream_idx = idx;
  a->dec = avcodec_alloc_context3(codec);
  if (a->dec == NULL) {
    aac_free_partially(a);
    set_err(err, err_cap, "out of memory");
    return NULL;
  }
  if (avcodec_parameters_to_context(a->dec, par) < 0) {
    aac_free_partially(a);
    set_err(err, err_cap, "not a decodable AAC file");
    return NULL;
  }
  if (avcodec_open2(a->dec, codec, NULL) < 0) {
    aac_free_partially(a);
    set_err(err, err_cap, "not a decodable AAC file");
    return NULL;
  }
  if (a->dec->ch_layout.nb_channels == 0 || a->dec->ch_layout.nb_channels > 2 ||
      a->dec->sample_rate == 0 || a->dec->sample_rate > 192000) {
    aac_free_partially(a);
    set_err(err, err_cap, "unsupported AAC channel count or sample rate");
    return NULL;
  }
  a->channels = (uint16_t)a->dec->ch_layout.nb_channels;
  a->sample_rate = (uint32_t)a->dec->sample_rate;
  if (aac_swr_init(a) != 0) {
    aac_free_partially(a);
    set_err(err, err_cap, "cannot initialise AAC sample conversion");
    return NULL;
  }
  double duration = 0.0;
  if (st->duration != AV_NOPTS_VALUE)
    duration = (double)st->duration * av_q2d(st->time_base);
  else if (fmt->duration != AV_NOPTS_VALUE)
    duration = (double)fmt->duration / (double)AV_TIME_BASE;
  snprintf(info->format, sizeof(info->format), "%s",
           has_ext(path, ".aac") ? "aac" : "m4a");
  info->sample_rate = a->sample_rate;
  info->channels = a->channels;
  info->duration_sec = duration;
  info->total_frames =
      duration > 0.0 ? (uint64_t)(duration * (double)a->sample_rate + 0.5) : 0;
  a->total_frames = info->total_frames;
  return a;
}

static int aac_read(aac_decoder_t *a, int16_t *out, size_t frames) {
  while (a->pending_frames - a->pending_pos < frames) {
    int rc = aac_decode_one(a);
    if (rc < 0)
      return -1;
    if (rc == 0)
      break; /* drained: deliver what is pending, then EOF */
  }
  size_t avail = a->pending_frames - a->pending_pos;
  size_t n = avail < frames ? avail : frames;
  if (n > 0) {
    memcpy(out, a->pending + a->pending_pos * a->channels,
           n * a->channels * sizeof(int16_t));
    a->pending_pos += n;
    if (a->pending_pos == a->pending_frames) {
      a->pending_pos = 0;
      a->pending_frames = 0;
    }
  }
  return (int)n; /* 0 only when drained with nothing pending: clean EOF */
}

static int aac_seek(aac_decoder_t *a, uint64_t frame) {
  if (a->total_frames != 0 && frame > a->total_frames)
    return -1;
  AVStream *st = a->fmt->streams[a->stream_idx];
  int64_t ts =
      av_rescale_q((int64_t)frame, (AVRational){1, (int)a->sample_rate}, st->time_base);
  if (avformat_seek_file(a->fmt, a->stream_idx, 0, ts, ts, 0) < 0)
    return -1;
  avcodec_flush_buffers(a->dec);
  /* Drop any resampler delay from before the seek (same-rate
   * conversion keeps it at zero in practice; the flush is hygiene). */
  swr_convert(a->swr, NULL, 0, NULL, 0);
  a->pending_frames = 0;
  a->pending_pos = 0;
  a->demux_eof = 0;
  a->decoder_flushed = 0;
  return 0;
}

static void aac_close(aac_decoder_t *a) {
  aac_free_partially(a);
}

#endif /* SEVYN_HAVE_FFMPEG */

/* ------------------------------------------------------------------ */
/* MP3 stream — http(s):// live radio                                  */
/* ------------------------------------------------------------------ */
/* Own HTTP/1.1 client (no libcurl in the image) over a plain socket
 * or OpenSSL TLS. TLS is fail-closed: peer verification against the
 * system CA bundle + hostname verification (SSL_set1_host), the
 * same model as sevyn.c's Sevyn ID client — never SNI-only.
 * SEVYN_AUDIO_CA_BUNDLE overrides the bundle path (tests point it at
 * a local CA; production uses /etc/ssl/certs/ca-certificates.crt,
 * which the image stages).
 *
 * Body framing: chunked, Content-Length (finite — clean EOF, no
 * reconnect), or identity-until-close (live). ICY metadata blocks
 * are stripped when the server announces icy-metaint (we never ask
 * for metadata, but some servers send it anyway; decoding it as MP3
 * would glitch every interval). Redirects (301/302/303/307/308) are
 * followed up to 5 hops, relative Locations resolved.
 *
 * Playback semantics: read() decodes minimp3 frames as bytes arrive
 * and returns as soon as it has PCM (short reads are fine — audiod
 * paces by frames written). A live connection that drops or stalls
 * reconnects with backoff (1s/2s/4s, at most 3 consecutive failures;
 * a connection that delivered >= 2 s of audio resets the streak).
 * Only then does read() return -1, with the reason in last_error.
 * Pause is audiod's job: it drains-and-discards while paused so
 * resume lands on the live edge instead of stale buffered audio.
 * audio_decoder_abort() shutdown()s the socket so STOP never waits
 * on a stalled network read. */

#include <ctype.h>
#include <fcntl.h>
#include <poll.h>
#include <errno.h>
#include <netdb.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#define STREAM_CONNECT_TIMEOUT_MS 2500
#define STREAM_OPEN_READ_TIMEOUT_MS 2500
#define STREAM_READ_TIMEOUT_MS 1000
#define STREAM_STALL_LIMIT 10 /* 10 x 1s timeouts with no data = dead */
#define STREAM_MAX_REDIRECTS 5
#define STREAM_MAX_HEADER_BYTES 32768
#define STREAM_CA_BUNDLE_DEFAULT "/etc/ssl/certs/ca-certificates.crt"

int audio_decoder_is_stream_url(const char *path) {
  if (path == NULL)
    return 0;
  return strncasecmp(path, "http://", 7) == 0 ||
         strncasecmp(path, "https://", 8) == 0;
}

typedef struct stream_url {
  int tls;
  char host[256];
  int port;
  char path[1024]; /* path + query, always starts with / */
} stream_url_t;

/* Parse scheme://host[:port][/path]. Userinfo is refused (a radio
 * URL never needs it, and silently dropping credentials would be a
 * lie). Returns 0 on success. */
static int stream_parse_url(const char *url, stream_url_t *out) {
  const char *p;
  if (strncasecmp(url, "https://", 8) == 0) {
    out->tls = 1;
    out->port = 443;
    p = url + 8;
  } else if (strncasecmp(url, "http://", 7) == 0) {
    out->tls = 0;
    out->port = 80;
    p = url + 7;
  } else {
    return -1;
  }
  for (const char *c = url; *c != '\0'; c++)
    if ((unsigned char)*c <= 0x20 || (unsigned char)*c == 0x7f)
      return -1;
  const char *slash = strchr(p, '/');
  const char *authority_end = slash != NULL ? slash : p + strlen(p);
  if (authority_end == p)
    return -1;
  for (const char *c = p; c < authority_end; c++)
    if (*c == '@')
      return -1;
  if (*p == '[') { /* IPv6 literal */
    const char *close = strchr(p, ']');
    if (close == NULL || close >= authority_end)
      return -1;
    size_t hlen = (size_t)(close - p - 1);
    if (hlen == 0 || hlen >= sizeof(out->host))
      return -1;
    memcpy(out->host, p + 1, hlen);
    out->host[hlen] = '\0';
    if (close + 1 < authority_end) {
      if (close[1] != ':')
        return -1;
      char *end = NULL;
      long port = strtol(close + 2, &end, 10);
      if (end != authority_end || port < 1 || port > 65535)
        return -1;
      out->port = (int)port;
    }
  } else {
    const char *colon = NULL;
    for (const char *c = p; c < authority_end; c++)
      if (*c == ':')
        colon = c;
    const char *host_end = colon != NULL ? colon : authority_end;
    size_t hlen = (size_t)(host_end - p);
    if (hlen == 0 || hlen >= sizeof(out->host))
      return -1;
    memcpy(out->host, p, hlen);
    out->host[hlen] = '\0';
    if (colon != NULL) {
      char *end = NULL;
      long port = strtol(colon + 1, &end, 10);
      if (end != authority_end || port < 1 || port > 65535)
        return -1;
      out->port = (int)port;
    }
  }
  const char *path = slash != NULL ? slash : "/";
  if (strlen(path) >= sizeof(out->path))
    return -1;
  snprintf(out->path, sizeof(out->path), "%s", path);
  return 0;
}

typedef struct stream_decoder {
  char *url; /* original URL, reconnects go here (redirects re-follow) */
  char *auth_token; /* bearer token for url's host only, or NULL;
                       never logged, dropped on cross-host redirect */
  char auth_host[256]; /* host the token may be sent to */
  uint16_t channels;
  uint32_t sample_rate;
  volatile int aborted;
  char last_error[192];
  /* Transport. */
  int fd;
  SSL *ssl;
  SSL_CTX *ctx;
  uint8_t *raw; /* recv buffer, not yet de-framed */
  size_t raw_len, raw_pos, raw_cap;
  /* Body framing. */
  int chunked;
  int64_t content_left; /* >= 0: finite body bytes left; -1: live */
  int64_t chunk_left;   /* bytes left in current chunk; 0 = read size */
  int body_eof;
  int64_t icy_interval; /* 0: no ICY metadata */
  int64_t icy_left;     /* audio bytes until next metadata block */
  int64_t icy_skip;     /* metadata bytes still to discard */
  int finite;           /* Content-Length body: EOF is the end */
  /* MP3 bytes awaiting minimp3 + decoded PCM awaiting delivery. */
  uint8_t *buf;
  size_t buf_len, buf_cap;
  mp3dec_t mp3;
  int16_t *pending;
  size_t pending_frames, pending_pos, pending_cap;
  /* Reconnect bookkeeping. */
  uint64_t frames_since_connect;
  int fail_streak;
} stream_decoder_t;

static void stream_set_error(stream_decoder_t *s, const char *msg) {
  snprintf(s->last_error, sizeof(s->last_error), "%s", msg);
}

static void stream_close_transport(stream_decoder_t *s) {
  if (s->ssl != NULL) {
    SSL_shutdown(s->ssl);
    SSL_free(s->ssl);
    s->ssl = NULL;
  }
  if (s->ctx != NULL) {
    SSL_CTX_free(s->ctx);
    s->ctx = NULL;
  }
  if (s->fd >= 0) {
    close(s->fd);
    s->fd = -1;
  }
  s->raw_len = 0;
  s->raw_pos = 0;
  s->chunked = 0;
  s->content_left = -1;
  s->chunk_left = 0;
  s->body_eof = 0;
  s->icy_interval = 0;
  s->icy_left = 0;
  s->icy_skip = 0;
  s->finite = 0;
  s->buf_len = 0;
}

static void stream_free(stream_decoder_t *s) {
  if (s == NULL)
    return;
  stream_close_transport(s);
  free(s->raw);
  free(s->buf);
  free(s->pending);
  free(s->url);
  if (s->auth_token != NULL) {
    memset(s->auth_token, 0, strlen(s->auth_token));
    free(s->auth_token);
  }
  free(s);
}

static void stream_set_timeouts(stream_decoder_t *s, int read_ms) {
  struct timeval tv;
  tv.tv_sec = read_ms / 1000;
  tv.tv_usec = (read_ms % 1000) * 1000;
  setsockopt(s->fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(s->fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
}

/* One recv into the raw buffer. Returns >0 bytes, 0 on clean EOF,
 * -1 on error, -2 on read timeout (no data yet — caller decides
 * whether that is a stall). */
static int stream_recv(stream_decoder_t *s) {
  if (s->raw_pos > 0) {
    size_t kept = s->raw_len - s->raw_pos;
    if (kept > 0)
      memmove(s->raw, s->raw + s->raw_pos, kept);
    s->raw_len = kept;
    s->raw_pos = 0;
  }
  if (s->raw_len == s->raw_cap) {
    size_t cap = s->raw_cap == 0 ? 16384 : s->raw_cap * 2;
    uint8_t *grown = realloc(s->raw, cap);
    if (grown == NULL)
      return -1;
    s->raw = grown;
    s->raw_cap = cap;
  }
  int want = (int)(s->raw_cap - s->raw_len);
  int n;
  if (s->ssl != NULL) {
    n = SSL_read(s->ssl, s->raw + s->raw_len, want);
    if (n <= 0) {
      int e = SSL_get_error(s->ssl, n);
      if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE)
        return -2;
      if (e == SSL_ERROR_ZERO_RETURN)
        return 0;
      if (e == SSL_ERROR_SYSCALL && (errno == EAGAIN || errno == EWOULDBLOCK))
        return -2;
      return -1;
    }
  } else {
    ssize_t r = recv(s->fd, s->raw + s->raw_len, (size_t)want, 0);
    if (r < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK)
        return -2;
      if (errno == EINTR)
        return -2;
      return -1;
    }
    n = (int)r;
    if (n == 0)
      return 0;
  }
  s->raw_len += (size_t)n;
  return n;
}

/* Transport read: copy up to `cap` raw bytes. Same return contract
 * as stream_recv, except a short copy from the buffer is >0. */
static int stream_tp_read(stream_decoder_t *s, uint8_t *dst, size_t cap) {
  if (s->raw_len == s->raw_pos) {
    int rc = stream_recv(s);
    if (rc <= 0)
      return rc;
  }
  size_t avail = s->raw_len - s->raw_pos;
  size_t n = avail < cap ? avail : cap;
  memcpy(dst, s->raw + s->raw_pos, n);
  s->raw_pos += n;
  return (int)n;
}

/* Read one CRLF/LF-terminated line (headers, chunk sizes, trailers).
 * Returns line length without terminator, -1 error/EOF, -2 timeout. */
static int stream_tp_line(stream_decoder_t *s, char *dst, size_t cap) {
  size_t len = 0;
  int stalls = 0;
  for (;;) {
    uint8_t c;
    int rc = stream_tp_read(s, &c, 1);
    if (rc == -2 && len > 0 && ++stalls <= STREAM_STALL_LIMIT)
      continue; /* mid-line timeout: the line is still coming */
    if (rc <= 0)
      return rc == -2 ? -2 : -1;
    if (c == '\n') {
      if (len > 0 && dst[len - 1] == '\r')
        len--;
      dst[len] = '\0';
      return (int)len;
    }
    if (len + 1 >= cap)
      return -1;
    dst[len++] = (char)c;
  }
}

static int stream_send_all(stream_decoder_t *s, const char *data, size_t len) {
  size_t off = 0;
  while (off < len) {
    int n;
    if (s->ssl != NULL) {
      n = SSL_write(s->ssl, data + off, (int)(len - off));
      if (n <= 0)
        return -1;
    } else {
      ssize_t r = send(s->fd, data + off, len - off, MSG_NOSIGNAL);
      if (r <= 0)
        return -1;
      n = (int)r;
    }
    off += (size_t)n;
  }
  return 0;
}

/* Connect TCP (+TLS) to `u`. On failure last_error says why. */
static int stream_connect(stream_decoder_t *s, const stream_url_t *u) {
  char port_str[8];
  snprintf(port_str, sizeof(port_str), "%d", u->port);
  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo *res = NULL;
  if (getaddrinfo(u->host, port_str, &hints, &res) != 0 || res == NULL) {
    char msg[192];
    snprintf(msg, sizeof(msg), "cannot resolve stream host %.100s", u->host);
    stream_set_error(s, msg);
    return -1;
  }
  int fd = -1;
  for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
    fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (fd < 0)
      continue;
    /* Non-blocking connect with a deadline: a firewalled host must
     * fail PLAY inside the host client's timeout, not hang it. */
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0)
      fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    int rc = connect(fd, ai->ai_addr, ai->ai_addrlen);
    if (rc != 0 && errno == EINPROGRESS) {
      struct pollfd pfd;
      pfd.fd = fd;
      pfd.events = POLLOUT;
      rc = poll(&pfd, 1, STREAM_CONNECT_TIMEOUT_MS);
      if (rc > 0) {
        int so_err = 0;
        socklen_t elen = sizeof(so_err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &elen) != 0 || so_err != 0)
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
    char msg[192];
    snprintf(msg, sizeof(msg), "cannot connect to stream host %.100s", u->host);
    stream_set_error(s, msg);
    return -1;
  }
  s->fd = fd;
  stream_set_timeouts(s, STREAM_OPEN_READ_TIMEOUT_MS);
  if (!u->tls)
    return 0;
  s->ctx = SSL_CTX_new(TLS_client_method());
  if (s->ctx == NULL) {
    stream_set_error(s, "cannot initialise TLS for stream");
    return -1;
  }
  SSL_CTX_set_verify(s->ctx, SSL_VERIFY_PEER, NULL);
  const char *ca = getenv("SEVYN_AUDIO_CA_BUNDLE");
  if (ca == NULL || ca[0] == '\0')
    ca = STREAM_CA_BUNDLE_DEFAULT;
  if (SSL_CTX_load_verify_locations(s->ctx, ca, NULL) != 1 &&
      SSL_CTX_set_default_verify_paths(s->ctx) != 1) {
    stream_set_error(s, "cannot load CA bundle for stream TLS");
    return -1;
  }
  s->ssl = SSL_new(s->ctx);
  if (s->ssl == NULL) {
    stream_set_error(s, "cannot initialise TLS for stream");
    return -1;
  }
  SSL_set_fd(s->ssl, fd);
  SSL_set_tlsext_host_name(s->ssl, u->host);
  if (SSL_set1_host(s->ssl, u->host) != 1 || SSL_connect(s->ssl) != 1) {
    char msg[192];
    snprintf(msg, sizeof(msg), "TLS handshake with %.100s failed", u->host);
    stream_set_error(s, msg);
    return -1;
  }
  return 0;
}

/* Resolve a redirect Location against the current URL. Writes the
 * absolute URL to `out`. Returns 0 on success. */
static int stream_resolve_redirect(const stream_url_t *cur, const char *loc,
                                   char *out, size_t cap) {
  if (audio_decoder_is_stream_url(loc)) {
    if (strlen(loc) >= cap)
      return -1;
    snprintf(out, cap, "%s", loc);
    return 0;
  }
  const char *scheme = cur->tls ? "https" : "http";
  int default_port = cur->tls ? 443 : 80;
  char authority[320];
  if (strchr(cur->host, ':') != NULL)
    snprintf(authority, sizeof(authority), "[%s]", cur->host);
  else
    snprintf(authority, sizeof(authority), "%s", cur->host);
  if (cur->port != default_port) {
    size_t l = strlen(authority);
    snprintf(authority + l, sizeof(authority) - l, ":%d", cur->port);
  }
  if (strncmp(loc, "//", 2) == 0)
    return snprintf(out, cap, "%s:%s", scheme, loc) < (int)cap ? 0 : -1;
  if (loc[0] == '/')
    return snprintf(out, cap, "%s://%s%s", scheme, authority, loc) < (int)cap ? 0 : -1;
  /* Relative to the current path's directory. */
  char dir[1024];
  snprintf(dir, sizeof(dir), "%s", cur->path);
  char *q = strchr(dir, '?');
  if (q != NULL)
    *q = '\0';
  char *slash = strrchr(dir, '/');
  if (slash != NULL)
    slash[1] = '\0';
  else
    snprintf(dir, sizeof(dir), "/");
  return snprintf(out, cap, "%s://%s%s%s", scheme, authority, dir, loc) < (int)cap
             ? 0
             : -1;
}

/* Connect + GET + headers for `url`, following redirects. On success
 * the body framing state is set and raw holds any body bytes that
 * arrived with the headers. Returns 0 on success. */
static int stream_http_open(stream_decoder_t *s, const char *url) {
  char current[1400];
  if (strlen(url) >= sizeof(current)) {
    stream_set_error(s, "stream URL too long");
    return -1;
  }
  snprintf(current, sizeof(current), "%s", url);
  for (int hop = 0; hop <= STREAM_MAX_REDIRECTS; hop++) {
    stream_url_t u;
    if (stream_parse_url(current, &u) != 0) {
      stream_set_error(s, "invalid stream URL");
      return -1;
    }
    stream_close_transport(s);
    if (stream_connect(s, &u) != 0)
      return -1;
    char host_hdr[320];
    if (strchr(u.host, ':') != NULL)
      snprintf(host_hdr, sizeof(host_hdr), "[%s]", u.host);
    else
      snprintf(host_hdr, sizeof(host_hdr), "%s", u.host);
    int default_port = u.tls ? 443 : 80;
    if (u.port != default_port) {
      size_t l = strlen(host_hdr);
      snprintf(host_hdr + l, sizeof(host_hdr) - l, ":%d", u.port);
    }
    /* Bearer token only to the host it was issued for: a redirect
     * elsewhere (CDN, attacker) must not receive it. */
    const char *auth =
        (s->auth_token != NULL && s->auth_host[0] != '\0' &&
         strcasecmp(u.host, s->auth_host) == 0)
            ? s->auth_token
            : NULL;
    char req[2560];
    int req_len = snprintf(req, sizeof(req),
                           "GET %s HTTP/1.1\r\n"
                           "Host: %s\r\n"
                           "User-Agent: SevynOS audiod\r\n"
                           "Accept: audio/mpeg, */*\r\n"
                           "%s%s%s"
                           "Connection: close\r\n"
                           "\r\n",
                           u.path, host_hdr,
                           auth ? "Authorization: Bearer " : "",
                           auth ? auth : "", auth ? "\r\n" : "");
    if (req_len < 0 || req_len >= (int)sizeof(req) ||
        stream_send_all(s, req, (size_t)req_len) != 0) {
      stream_set_error(s, "cannot send stream request");
      return -1;
    }
    char line[1024];
    int llen = stream_tp_line(s, line, sizeof(line));
    if (llen < 0) {
      stream_set_error(s, "stream server did not answer");
      return -1;
    }
    int status = 0;
    if (sscanf(line, "HTTP/%*d.%*d %d", &status) != 1 &&
        sscanf(line, "ICY %d", &status) != 1) {
      stream_set_error(s, "stream server sent a bad response");
      return -1;
    }
    char location[1400] = {0};
    int64_t content_length = -1;
    int chunked = 0;
    int64_t icy_metaint = 0;
    size_t header_bytes = (size_t)llen;
    for (;;) {
      llen = stream_tp_line(s, line, sizeof(line));
      if (llen < 0) {
        stream_set_error(s, "stream server sent truncated headers");
        return -1;
      }
      header_bytes += (size_t)llen + 2;
      if (header_bytes > STREAM_MAX_HEADER_BYTES) {
        stream_set_error(s, "stream server sent oversized headers");
        return -1;
      }
      if (llen == 0)
        break;
      char *colon = strchr(line, ':');
      if (colon == NULL)
        continue;
      *colon = '\0';
      char *value = colon + 1;
      while (*value == ' ' || *value == '\t')
        value++;
      if (strcasecmp(line, "location") == 0)
        snprintf(location, sizeof(location), "%s", value);
      else if (strcasecmp(line, "content-length") == 0)
        content_length = strtoll(value, NULL, 10);
      else if (strcasecmp(line, "transfer-encoding") == 0) {
        /* Case-insensitive "chunked" substring, no _GNU_SOURCE. */
        for (const char *v = value; *v != '\0'; v++)
          if (strncasecmp(v, "chunked", 7) == 0)
            chunked = 1;
      }
      else if (strcasecmp(line, "icy-metaint") == 0)
        icy_metaint = strtoll(value, NULL, 10);
    }
    if (status == 301 || status == 302 || status == 303 || status == 307 ||
        status == 308) {
      if (location[0] == '\0') {
        stream_set_error(s, "stream redirect without a location");
        return -1;
      }
      char next[1400];
      if (stream_resolve_redirect(&u, location, next, sizeof(next)) != 0) {
        stream_set_error(s, "stream redirect location is invalid");
        return -1;
      }
      snprintf(current, sizeof(current), "%s", next);
      continue;
    }
    if (status != 200 && status != 206) {
      char msg[192];
      snprintf(msg, sizeof(msg), "stream server returned HTTP %d", status);
      stream_set_error(s, msg);
      return -1;
    }
    s->chunked = chunked;
    s->finite = !chunked && content_length >= 0;
    s->content_left = s->finite ? content_length : -1;
    s->chunk_left = 0;
    s->body_eof = 0;
    s->icy_interval = icy_metaint > 0 ? icy_metaint : 0;
    s->icy_left = s->icy_interval;
    s->icy_skip = 0;
    s->frames_since_connect = 0;
    stream_set_timeouts(s, STREAM_READ_TIMEOUT_MS);
    return 0;
  }
  stream_set_error(s, "stream redirected too many times");
  return -1;
}

static int stream_body_read_raw(stream_decoder_t *s, uint8_t *dst, size_t cap);

/* Body read: de-framed (chunked / length / identity) and ICY-stripped
 * MP3 bytes. Returns >0 bytes, 0 clean body EOF, -1 error, -2 timeout
 * with no data. Short reads are normal. */
static int stream_body_read(stream_decoder_t *s, uint8_t *dst, size_t cap) {
  if (s->body_eof)
    return 0;
  for (;;) {
    if (s->icy_skip > 0) {
      uint8_t scratch[256];
      size_t want = s->icy_skip < (int64_t)sizeof(scratch)
                        ? (size_t)s->icy_skip
                        : sizeof(scratch);
      int rc = stream_body_read_raw(s, scratch, want);
      if (rc <= 0)
        return rc;
      s->icy_skip -= rc;
      continue;
    }
    size_t want = cap;
    if (s->icy_interval > 0 && s->icy_left == 0) {
      uint8_t meta_len;
      int rc = stream_body_read_raw(s, &meta_len, 1);
      if (rc <= 0)
        return rc;
      s->icy_skip = (int64_t)meta_len * 16;
      s->icy_left = s->icy_interval;
      continue;
    }
    if (s->icy_interval > 0 && (int64_t)want > s->icy_left)
      want = (size_t)s->icy_left;
    int rc = stream_body_read_raw(s, dst, want);
    if (rc > 0 && s->icy_interval > 0)
      s->icy_left -= rc;
    return rc;
  }
}

/* Body read without ICY handling (chunked/length/identity only).
 * Defined via a forward declaration above stream_body_read. */
static int stream_body_read_raw(stream_decoder_t *s, uint8_t *dst, size_t cap) {
  if (s->body_eof)
    return 0;
  if (s->chunked) {
    if (s->chunk_left == 0) {
      char line[128];
      int llen = stream_tp_line(s, line, sizeof(line));
      if (llen == -2)
        return -2;
      if (llen < 0)
        return -1;
      char *end = NULL;
      long size = strtol(line, &end, 16);
      if (end == line || size < 0)
        return -1;
      if (size == 0) {
        /* Terminal chunk: swallow trailers up to the empty line. */
        for (;;) {
          llen = stream_tp_line(s, line, sizeof(line));
          if (llen <= 0)
            break;
        }
        s->body_eof = 1;
        return 0;
      }
      s->chunk_left = size;
    }
    size_t want = cap;
    if ((int64_t)want > s->chunk_left)
      want = (size_t)s->chunk_left;
    int rc = stream_tp_read(s, dst, want);
    if (rc > 0) {
      s->chunk_left -= rc;
      if (s->chunk_left == 0) {
        /* Consume the CRLF after the chunk data. It may not have
         * arrived yet; read it byte-wise, tolerating timeouts. */
        char crlf[4];
        size_t got = 0;
        int crlf_stalls = 0;
        while (got < 2) {
          int r2 = stream_tp_read(s, (uint8_t *)crlf + got, 1);
          if (r2 == -2 && ++crlf_stalls <= STREAM_STALL_LIMIT)
            continue;
          if (r2 <= 0)
            return -1;
          if (crlf[got] == '\n')
            break;
          got++;
        }
      }
    }
    return rc;
  }
  if (s->finite) {
    if (s->content_left == 0) {
      s->body_eof = 1;
      return 0;
    }
    size_t want = cap;
    if ((int64_t)want > s->content_left)
      want = (size_t)s->content_left;
    int rc = stream_tp_read(s, dst, want);
    if (rc > 0)
      s->content_left -= rc;
    if (rc == 0)
      return -1; /* closed before Content-Length bytes: truncated */
    return rc;
  }
  int rc = stream_tp_read(s, dst, cap);
  if (rc == 0)
    s->body_eof = 1;
  return rc;
}

static int stream_pending_push(stream_decoder_t *s, const int16_t *data,
                               size_t frames) {
  if (frames == 0)
    return 0;
  if (s->pending_pos > 0) {
    size_t kept = s->pending_frames - s->pending_pos;
    if (kept > 0)
      memmove(s->pending, s->pending + s->pending_pos * s->channels,
              kept * s->channels * sizeof(int16_t));
    s->pending_frames = kept;
    s->pending_pos = 0;
  }
  if (s->pending_frames + frames > s->pending_cap) {
    size_t want = s->pending_frames + frames;
    size_t cap = s->pending_cap == 0 ? 8192 : s->pending_cap;
    while (cap < want)
      cap *= 2;
    int16_t *grown = realloc(s->pending, cap * s->channels * sizeof(int16_t));
    if (grown == NULL)
      return -1;
    s->pending = grown;
    s->pending_cap = cap;
  }
  memcpy(s->pending + s->pending_frames * s->channels, data,
         frames * s->channels * sizeof(int16_t));
  s->pending_frames += frames;
  return 0;
}

/* Pull more MP3 bytes into s->buf. Same return contract as
 * stream_body_read. */
static int stream_fill(stream_decoder_t *s) {
  if (s->buf_len + 16384 > s->buf_cap) {
    size_t cap = s->buf_cap == 0 ? 32768 : s->buf_cap;
    while (cap < s->buf_len + 16384)
      cap *= 2;
    uint8_t *grown = realloc(s->buf, cap);
    if (grown == NULL)
      return -1;
    s->buf = grown;
    s->buf_cap = cap;
  }
  int rc = stream_body_read(s, s->buf + s->buf_len, 16384);
  if (rc > 0)
    s->buf_len += (size_t)rc;
  return rc;
}

/* minimp3 must never be handed a buffer that ends mid-frame with
 * nothing after it: its frame finder reports the partial frame as
 * skippable garbage, and discarding those bytes breaks the bit
 * reservoir for many following frames (measured: 20 frames lost at
 * a 16 KB fill boundary). So decode only runs with at least this
 * many bytes buffered (a max-size MP3 frame is ~1.5 KB) or at body
 * EOF, where a partial tail really is garbage. The extra ~0.25 s
 * of buffering at 128 kbps is radio-appropriate. */
#define STREAM_DECODE_MIN_BYTES 4096

/* Try to decode one MP3 frame from s->buf into pending.
 * Returns 1 decoded, 2 consumed garbage (retry), 0 need more
 * bytes, -1 hard error. */
static int stream_decode_one(stream_decoder_t *s, int priming) {
  if (s->buf_len == 0)
    return 0;
  int16_t pcm[MINIMP3_MAX_SAMPLES_PER_FRAME];
  mp3dec_frame_info_t info;
  memset(&info, 0, sizeof(info));
  int samples = mp3dec_decode_frame(&s->mp3, s->buf, (int)s->buf_len, pcm, &info);
  if (info.frame_bytes > 0) {
    size_t consumed = (size_t)info.frame_bytes;
    if (consumed > s->buf_len)
      consumed = s->buf_len;
    memmove(s->buf, s->buf + consumed, s->buf_len - consumed);
    s->buf_len -= consumed;
  }
  if (samples <= 0)
    return info.frame_bytes > 0 ? 2 : 0;
  if (info.hz <= 0 || info.hz > 192000 || info.channels < 1 || info.channels > 2) {
    stream_set_error(s, "stream has an unsupported sample rate or channel count");
    return -1;
  }
  if (priming) {
    s->sample_rate = (uint32_t)info.hz;
    s->channels = (uint16_t)info.channels;
  } else if ((uint32_t)info.hz != s->sample_rate ||
             (uint16_t)info.channels != s->channels) {
    /* ALSA is already open at the primed rate; a mid-stream format
     * change cannot be played honestly, so it ends playback. */
    stream_set_error(s, "stream format changed mid-playback");
    return -1;
  }
  if (stream_pending_push(s, pcm, (size_t)samples) != 0) {
    stream_set_error(s, "out of memory");
    return -1;
  }
  s->frames_since_connect += (uint64_t)samples;
  return 1;
}

static int stream_sleep_interruptible(stream_decoder_t *s, int ms) {
  for (int waited = 0; waited < ms; waited += 50) {
    if (s->aborted)
      return -1;
    struct timespec ts = {0, 50 * 1000 * 1000};
    nanosleep(&ts, NULL);
  }
  return s->aborted ? -1 : 0;
}

/* Reconnect after a dropped live stream. Returns 0 when reconnected,
 * -1 when the streak is exhausted or aborted (last_error set). */
static int stream_reconnect(stream_decoder_t *s) {
  if (s->sample_rate > 0 &&
      s->frames_since_connect >= (uint64_t)s->sample_rate * 2)
    s->fail_streak = 0;
  s->frames_since_connect = 0;
  s->fail_streak++;
  if (s->aborted || s->fail_streak > 3) {
    if (!s->aborted && s->last_error[0] == '\0')
      stream_set_error(s, "stream connection lost");
    return -1;
  }
  int backoff_ms = 1000 << (s->fail_streak - 1); /* 1s, 2s, 4s */
  if (stream_sleep_interruptible(s, backoff_ms) != 0)
    return -1;
  stream_close_transport(s);
  mp3dec_init(&s->mp3);
  if (stream_http_open(s, s->url) != 0) {
    /* Count this as another failure and retry within the streak. */
    return stream_reconnect(s);
  }
  return 0;
}

/* Connect + HTTP-open a URL (redirects followed, headers parsed).
 * On success the body framing is known: s->finite/content_left say
 * whether this is a file over HTTP (Content-Length) or a live
 * stream (chunked/identity). The caller then either downloads the
 * finite body (audio_decoder_open) or primes the MP3 stream. */
static stream_decoder_t *stream_connect_new(const char *url,
                                            const char *bearer_token,
                                            char *err, size_t err_cap) {
  stream_decoder_t *s = calloc(1, sizeof(*s));
  if (s == NULL) {
    set_err(err, err_cap, "out of memory");
    return NULL;
  }
  s->fd = -1;
  s->content_left = -1;
  s->url = strdup(url);
  if (s->url == NULL) {
    free(s);
    set_err(err, err_cap, "out of memory");
    return NULL;
  }
  if (bearer_token != NULL && bearer_token[0] != '\0') {
    stream_url_t u;
    if (stream_parse_url(url, &u) == 0) {
      s->auth_token = strdup(bearer_token);
      snprintf(s->auth_host, sizeof(s->auth_host), "%s", u.host);
    }
  }
  mp3dec_init(&s->mp3);
  if (stream_http_open(s, url) != 0) {
    set_err(err, err_cap, s->last_error[0] ? s->last_error : "cannot open stream");
    stream_free(s);
    return NULL;
  }
  return s;
}

/* Prime a connected live stream: decode the first MP3 frame so PLAY
 * reports the real rate/channels and fails fast on a non-MP3 body.
 * Returns 0 on success (info filled, duration 0 = live), -1 with
 * err filled (the caller frees s). */
static int stream_prime(stream_decoder_t *s, audio_format_info_t *info,
                        char *err, size_t err_cap) {
  /* Prime: decode the first frame so PLAY reports the real rate /
   * channels and fails fast on a non-MP3 body (an HTML error page
   * with HTTP 200, an AAC stream, ...). The decoded PCM stays in
   * pending for the first read. Bounded: give up after ~64 KB of
   * undecodable bytes or a stall. */
  int stalls = 0;
  for (;;) {
    int rc = (s->buf_len >= STREAM_DECODE_MIN_BYTES || s->body_eof)
                 ? stream_decode_one(s, 1)
                 : 0;
    if (rc == 1)
      break;
    if (rc == 2)
      continue;
    if (rc < 0) {
      set_err(err, err_cap, s->last_error);
      return -1;
    }
    if (s->buf_len > 65536) {
      set_err(err, err_cap, "unsupported stream format (only MP3 streams play)");
      return -1;
    }
    int frc = stream_fill(s);
    if (frc == -2) {
      if (++stalls > 3) {
        set_err(err, err_cap, "stream stalled before sending audio");
        return -1;
      }
      continue;
    }
    if (frc <= 0) {
      set_err(err, err_cap,
              frc == 0 ? "stream ended before sending audio"
                       : "stream connection lost before sending audio");
      return -1;
    }
  }
  snprintf(info->format, sizeof(info->format), "mp3");
  info->sample_rate = s->sample_rate;
  info->channels = s->channels;
  info->total_frames = 0; /* live */
  info->duration_sec = 0.0;
  s->last_error[0] = '\0';
  return 0;
}

/* Finite remote file (Tokrah music / voice notes / gift sounds): a
 * Content-Length body is a file over HTTP, not radio. Download it
 * to a temp file and play it through the file decoders, so every
 * format works (m4a included — the live path is MP3-only) with a
 * real duration, seek, and pause-freeze. Bounded: at most 64 MiB,
 * at most ~25 s (inside the host client's 30 s PLAY timeout), a
 * 10 s stall fails cleanly. On success returns 0 and path_out
 * holds the temp path (caller unlinks after close); the transport
 * is consumed either way. */
#define FINITE_DOWNLOAD_MAX_BYTES (64 * 1024 * 1024)
#define FINITE_DOWNLOAD_DEADLINE_SEC 25

static int stream_download_finite(stream_decoder_t *s, char *path_out,
                                  size_t path_cap, char *err, size_t err_cap) {
  const char *tmpdir = getenv("TMPDIR");
  if (tmpdir == NULL || tmpdir[0] == '\0')
    tmpdir = "/tmp";
  if (snprintf(path_out, path_cap, "%s/sevyn-audio-XXXXXX", tmpdir) >=
      (int)path_cap) {
    set_err(err, err_cap, "temp path too long for remote audio download");
    return -1;
  }
  int fd = mkstemp(path_out);
  if (fd < 0) {
    set_err(err, err_cap, "cannot create temp file for remote audio");
    return -1;
  }
  FILE *f = fdopen(fd, "wb");
  if (f == NULL) {
    close(fd);
    unlink(path_out);
    set_err(err, err_cap, "cannot create temp file for remote audio");
    return -1;
  }
  struct timespec started;
  clock_gettime(CLOCK_MONOTONIC, &started);
  uint8_t buf[32768];
  int stalls = 0;
  for (;;) {
    int rc = stream_body_read(s, buf, sizeof(buf));
    if (rc == 0)
      break; /* clean end of the finite body */
    if (rc == -2) {
      if (++stalls > STREAM_STALL_LIMIT) {
        set_err(err, err_cap, "remote audio download stalled");
        fclose(f);
        unlink(path_out);
        return -1;
      }
      continue;
    }
    if (rc < 0) {
      set_err(err, err_cap, "remote audio download failed");
      fclose(f);
      unlink(path_out);
      return -1;
    }
    stalls = 0;
    if (fwrite(buf, 1, (size_t)rc, f) != (size_t)rc) {
      set_err(err, err_cap, "cannot write temp file for remote audio");
      fclose(f);
      unlink(path_out);
      return -1;
    }
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    if (now.tv_sec - started.tv_sec > FINITE_DOWNLOAD_DEADLINE_SEC) {
      set_err(err, err_cap, "remote audio download timed out");
      fclose(f);
      unlink(path_out);
      return -1;
    }
  }
  if (fclose(f) != 0) {
    unlink(path_out);
    set_err(err, err_cap, "cannot write temp file for remote audio");
    return -1;
  }
  return 0;
}

static int stream_read(stream_decoder_t *s, int16_t *out, size_t frames) {
  int stalls = 0;
  while (s->pending_frames - s->pending_pos < frames) {
    if (s->aborted)
      return -1;
    int rc = (s->buf_len >= STREAM_DECODE_MIN_BYTES || s->body_eof)
                 ? stream_decode_one(s, 0)
                 : 0;
    if (rc < 0)
      return -1;
    if (rc == 1 || rc == 2) {
      stalls = 0;
      continue;
    }
    if (s->body_eof && s->buf_len == 0 && s->finite)
      break; /* finite body fully decoded */
    /* Need more bytes. Deliver what we have rather than blocking
     * for a full chunk when the network is pacing slower than
     * real time — audiod's pacing handles short reads. */
    int frc = stream_fill(s);
    if (frc > 0) {
      stalls = 0;
      continue;
    }
    if (s->pending_frames - s->pending_pos > 0)
      break;
    if (frc == -2) {
      if (++stalls > STREAM_STALL_LIMIT) {
        stream_set_error(s, "stream stalled (no data for 10 seconds)");
        if (s->finite)
          return -1;
        if (stream_reconnect(s) != 0)
          return -1;
        stalls = 0;
      }
      continue;
    }
    /* EOF or transport error. */
    if (s->finite && frc == 0)
      break; /* clean end of a finite body */
    if (frc == 0)
      stream_set_error(s, "stream connection closed");
    else if (s->last_error[0] == '\0')
      stream_set_error(s, "stream connection lost");
    if (s->finite)
      return -1;
    if (stream_reconnect(s) != 0)
      return -1;
    stalls = 0;
  }
  size_t avail = s->pending_frames - s->pending_pos;
  size_t n = avail < frames ? avail : frames;
  if (n > 0) {
    memcpy(out, s->pending + s->pending_pos * s->channels,
           n * s->channels * sizeof(int16_t));
    s->pending_pos += n;
    if (s->pending_pos == s->pending_frames) {
      s->pending_pos = 0;
      s->pending_frames = 0;
    }
  }
  return (int)n; /* 0 only at clean finite EOF with nothing pending */
}

/* ------------------------------------------------------------------ */
/* unified decoder                                                     */
/* ------------------------------------------------------------------ */

typedef enum decoder_kind {
  DEC_WAV,
  DEC_MP3,
  DEC_FLAC,
  DEC_OGG,
  DEC_AAC, /* .m4a / .aac — only ever constructed with SEVYN_HAVE_FFMPEG */
  DEC_STREAM, /* http(s):// MP3 stream (live radio) */
} decoder_kind_t;

struct audio_decoder {
  decoder_kind_t kind;
  audio_format_info_t info;
  uint64_t frames_read;
  union {
    wav_decoder_t *wav;
    mp3dec_ex_t *mp3;
    drflac *flac;
    stb_vorbis *ogg;
#ifdef SEVYN_HAVE_FFMPEG
    aac_decoder_t *aac;
#endif
    stream_decoder_t *stream;
  } u;
  FILE *f; /* owned by wav only; others use their own handle */
  char *temp_path; /* downloaded finite remote file; unlinked on close */
};

static int sniff_format(FILE *f, char *format_out) {
  uint8_t magic[12];
  size_t n = fread(magic, 1, sizeof(magic), f);
  rewind(f);
  if (n >= 12 && memcmp(magic, "RIFF", 4) == 0 && memcmp(magic + 8, "WAVE", 4) == 0) {
    strcpy(format_out, "wav");
    return 0;
  }
  if (n >= 4 && memcmp(magic, "fLaC", 4) == 0) {
    strcpy(format_out, "flac");
    return 0;
  }
  if (n >= 4 && memcmp(magic, "OggS", 4) == 0) {
    strcpy(format_out, "ogg");
    return 0;
  }
  /* MP4/M4A: the ftyp box starts at offset 4 ("....ftyp..."). */
  if (n >= 8 && memcmp(magic + 4, "ftyp", 4) == 0) {
#ifdef SEVYN_HAVE_FFMPEG
    strcpy(format_out, "m4a");
    return 0;
#endif
  }
  /* Raw AAC (ADTS sync 0xFFF1 / 0xFFF9) — check BEFORE the MP3
   * bare-sync sniff below: 0xF1/0xF9 also match the MP3 sync mask,
   * and a real MP3 frame never starts 0xFFF1/0xFFF9. */
  if (n >= 2 && magic[0] == 0xFF && (magic[1] == 0xF1 || magic[1] == 0xF9)) {
#ifdef SEVYN_HAVE_FFMPEG
    strcpy(format_out, "aac");
    return 0;
#endif
  }
  if (n >= 3 && memcmp(magic, "ID3", 3) == 0) {
    strcpy(format_out, "mp3");
    return 0;
  }
  /* Bare MPEG frame sync (0xFF 0xFB/0xF3/0xF2) — the common
   * no-ID3-tag case. A false positive here only costs a failed
   * minimp3 open, which reports a clean error. */
  if (n >= 2 && magic[0] == 0xFF && (magic[1] & 0xE0) == 0xE0) {
    strcpy(format_out, "mp3");
    return 0;
  }
  return -1;
}

static audio_decoder_t *open_file_decoder(const char *path, char *err,
                                          size_t err_cap);

audio_decoder_t *audio_decoder_open(const char *path, char *err, size_t err_cap) {
  return audio_decoder_open_auth(path, NULL, err, err_cap);
}

audio_decoder_t *audio_decoder_open_auth(const char *path,
                                         const char *bearer_token,
                                         char *err, size_t err_cap) {
  if (audio_decoder_is_stream_url(path)) {
    stream_decoder_t *s = stream_connect_new(path, bearer_token, err, err_cap);
    if (s == NULL)
      return NULL;
    if (s->finite && s->content_left > 0 &&
        s->content_left <= FINITE_DOWNLOAD_MAX_BYTES) {
      /* A file over HTTP: download + file decoders (see
       * stream_download_finite). */
      char temp_path[512];
      int rc = stream_download_finite(s, temp_path, sizeof(temp_path), err,
                                      err_cap);
      stream_free(s);
      if (rc != 0)
        return NULL;
      audio_decoder_t *d = open_file_decoder(temp_path, err, err_cap);
      if (d == NULL) {
        unlink(temp_path);
        return NULL;
      }
      d->temp_path = strdup(temp_path);
      if (d->temp_path == NULL)
        unlink(temp_path); /* plays, but the temp file leaks until reboot */
      return d;
    }
    audio_decoder_t *d = calloc(1, sizeof(*d));
    if (d == NULL) {
      stream_free(s);
      set_err(err, err_cap, "out of memory");
      return NULL;
    }
    d->kind = DEC_STREAM;
    d->u.stream = s;
    if (stream_prime(s, &d->info, err, err_cap) != 0) {
      stream_free(s);
      free(d);
      return NULL;
    }
    return d;
  }
  return open_file_decoder(path, err, err_cap);
}

static audio_decoder_t *open_file_decoder(const char *path, char *err,
                                          size_t err_cap) {
  FILE *f = fopen(path, "rb");
  if (f == NULL) {
    set_err(err, err_cap, "audio file not found");
    return NULL;
  }
  char fmt[8] = {0};
  if (sniff_format(f, fmt) != 0) {
    /* Magic sniffing failed: fall back to the extension so a file
     * with an unusual header still gets a real attempt. A wrong
     * guess fails in the format open below with a clean error. */
    if (has_ext(path, ".wav"))
      strcpy(fmt, "wav");
    else if (has_ext(path, ".mp3"))
      strcpy(fmt, "mp3");
    else if (has_ext(path, ".flac"))
      strcpy(fmt, "flac");
    else if (has_ext(path, ".ogg"))
      strcpy(fmt, "ogg");
#ifdef SEVYN_HAVE_FFMPEG
    else if (has_ext(path, ".m4a"))
      strcpy(fmt, "m4a");
    else if (has_ext(path, ".aac"))
      strcpy(fmt, "aac");
#endif
    else {
      fclose(f);
      set_err(err, err_cap, "unsupported audio format");
      return NULL;
    }
  }

  audio_decoder_t *d = calloc(1, sizeof(*d));
  if (d == NULL) {
    fclose(f);
    set_err(err, err_cap, "out of memory");
    return NULL;
  }

  if (strcmp(fmt, "wav") == 0) {
    /* Consume the RIFF header the parser expects to have read. */
    uint8_t riff[12];
    if (fread(riff, 1, 12, f) != 12) {
      free(d);
      fclose(f);
      set_err(err, err_cap, "truncated WAV file");
      return NULL;
    }
    d->kind = DEC_WAV;
    d->u.wav = wav_open(f, &d->info, err, err_cap);
    if (d->u.wav == NULL) {
      free(d);
      fclose(f);
      return NULL;
    }
    d->f = f;
    return d;
  }

  if (strcmp(fmt, "mp3") == 0) {
    fclose(f);
    d->kind = DEC_MP3;
    d->u.mp3 = calloc(1, sizeof(mp3dec_ex_t));
    if (d->u.mp3 == NULL) {
      free(d);
      set_err(err, err_cap, "out of memory");
      return NULL;
    }
    if (mp3dec_ex_open(d->u.mp3, path, MP3D_SEEK_TO_SAMPLE) != 0) {
      free(d->u.mp3);
      free(d);
      set_err(err, err_cap, "not a decodable MP3 file");
      return NULL;
    }
    mp3dec_ex_t *e = d->u.mp3;
    snprintf(d->info.format, sizeof(d->info.format), "mp3");
    d->info.sample_rate = (uint32_t)e->info.hz;
    d->info.channels = (uint16_t)e->info.channels;
    d->info.total_frames = e->samples / (uint64_t)(e->info.channels > 0 ? e->info.channels : 1);
    d->info.duration_sec = d->info.sample_rate == 0
                               ? 0.0
                               : (double)d->info.total_frames / (double)d->info.sample_rate;
    if (d->info.sample_rate == 0 || d->info.channels == 0 ||
        d->info.channels > 2) {
      mp3dec_ex_close(e);
      free(e);
      free(d);
      set_err(err, err_cap, "unsupported MP3 channel count or sample rate");
      return NULL;
    }
    return d;
  }

  if (strcmp(fmt, "flac") == 0) {
    fclose(f);
    d->kind = DEC_FLAC;
    d->u.flac = drflac_open_file(path, NULL);
    if (d->u.flac == NULL) {
      free(d);
      set_err(err, err_cap, "not a decodable FLAC file");
      return NULL;
    }
    drflac *fl = d->u.flac;
    snprintf(d->info.format, sizeof(d->info.format), "flac");
    d->info.sample_rate = fl->sampleRate;
    d->info.channels = (uint16_t)fl->channels;
    d->info.total_frames = fl->totalPCMFrameCount;
    d->info.duration_sec = d->info.sample_rate == 0
                               ? 0.0
                               : (double)d->info.total_frames / (double)d->info.sample_rate;
    if (d->info.sample_rate == 0 || d->info.channels == 0 ||
        d->info.channels > 2) {
      drflac_close(fl);
      free(d);
      set_err(err, err_cap, "unsupported FLAC channel count or sample rate");
      return NULL;
    }
    return d;
  }

#ifdef SEVYN_HAVE_FFMPEG
  if (strcmp(fmt, "m4a") == 0 || strcmp(fmt, "aac") == 0) {
    fclose(f);
    d->kind = DEC_AAC;
    d->u.aac = aac_open(path, &d->info, err, err_cap);
    if (d->u.aac == NULL) {
      free(d);
      return NULL;
    }
    return d;
  }
#endif

  /* ogg */
  fclose(f);
  d->kind = DEC_OGG;
  int ogg_err = 0;
  d->u.ogg = stb_vorbis_open_filename(path, &ogg_err, NULL);
  if (d->u.ogg == NULL) {
    free(d);
    set_err(err, err_cap, "not a decodable Ogg Vorbis file");
    return NULL;
  }
  stb_vorbis_info ogg_info = stb_vorbis_get_info(d->u.ogg);
  snprintf(d->info.format, sizeof(d->info.format), "ogg");
  d->info.sample_rate = ogg_info.sample_rate;
  d->info.channels = (uint16_t)ogg_info.channels;
  d->info.total_frames = stb_vorbis_stream_length_in_samples(d->u.ogg);
  d->info.duration_sec =
      d->info.sample_rate == 0
          ? 0.0
          : (double)d->info.total_frames / (double)d->info.sample_rate;
  if (d->info.sample_rate == 0 || d->info.channels == 0 || d->info.channels > 2) {
    stb_vorbis_close(d->u.ogg);
    free(d);
    set_err(err, err_cap, "unsupported Ogg Vorbis channel count or sample rate");
    return NULL;
  }
  return d;
}

int audio_decoder_read(audio_decoder_t *d, int16_t *out, size_t frames) {
  int got = 0;
  switch (d->kind) {
  case DEC_WAV:
    got = wav_read(d->u.wav, out, frames);
    break;
  case DEC_MP3: {
    size_t n = mp3dec_ex_read(d->u.mp3, out, frames * d->info.channels);
    got = (int)(n / d->info.channels);
    break;
  }
  case DEC_FLAC: {
    uint64_t n = drflac_read_pcm_frames_s16(d->u.flac, frames, out);
    got = (int)n;
    break;
  }
  case DEC_OGG: {
    int n = stb_vorbis_get_samples_short_interleaved(d->u.ogg, d->info.channels, out,
                                                     (int)frames);
    got = n;
    break;
  }
#ifdef SEVYN_HAVE_FFMPEG
  case DEC_AAC:
    got = aac_read(d->u.aac, out, frames);
    break;
#else
  case DEC_AAC:
    break; /* unreachable: no AAC decoder exists without the define */
#endif
  case DEC_STREAM:
    got = stream_read(d->u.stream, out, frames);
    break;
  }
  if (got > 0)
    d->frames_read += (uint64_t)got;
  return got;
}

int audio_decoder_seek(audio_decoder_t *d, uint64_t frame) {
  int rc = -1;
  switch (d->kind) {
  case DEC_WAV:
    rc = wav_seek(d->u.wav, frame);
    break;
  case DEC_MP3:
    rc = mp3dec_ex_seek(d->u.mp3, frame * d->info.channels) == 0 ? 0 : -1;
    break;
  case DEC_FLAC:
    rc = drflac_seek_to_pcm_frame(d->u.flac, frame) == DRFLAC_TRUE ? 0 : -1;
    break;
  case DEC_OGG:
    rc = stb_vorbis_seek_frame(d->u.ogg, (unsigned int)frame) ? 0 : -1;
    break;
#ifdef SEVYN_HAVE_FFMPEG
  case DEC_AAC:
    rc = aac_seek(d->u.aac, frame);
    break;
#else
  case DEC_AAC:
    rc = -1; /* unreachable: no AAC decoder exists without the define */
    break;
#endif
  case DEC_STREAM:
    rc = -1; /* live stream: no seeking, ever */
    break;
  }
  if (rc == 0)
    d->frames_read = frame;
  return rc;
}

uint64_t audio_decoder_tell(const audio_decoder_t *d) {
  return d->frames_read;
}

const audio_format_info_t *audio_decoder_info(const audio_decoder_t *d) {
  return &d->info;
}

void audio_decoder_close(audio_decoder_t *d) {
  if (d == NULL)
    return;
  switch (d->kind) {
  case DEC_WAV:
    if (d->f != NULL)
      fclose(d->f);
    free(d->u.wav);
    break;
  case DEC_MP3:
    mp3dec_ex_close(d->u.mp3);
    free(d->u.mp3);
    break;
  case DEC_FLAC:
    drflac_close(d->u.flac);
    break;
  case DEC_OGG:
    stb_vorbis_close(d->u.ogg);
    break;
#ifdef SEVYN_HAVE_FFMPEG
  case DEC_AAC:
    aac_close(d->u.aac);
    break;
#else
  case DEC_AAC:
    break; /* unreachable: no AAC decoder exists without the define */
#endif
  case DEC_STREAM:
    stream_free(d->u.stream);
    break;
  }
  if (d->temp_path != NULL) {
    unlink(d->temp_path);
    free(d->temp_path);
  }
  free(d);
}

void audio_decoder_abort(audio_decoder_t *d) {
  if (d == NULL || d->kind != DEC_STREAM)
    return;
  d->u.stream->aborted = 1;
  if (d->u.stream->fd >= 0)
    shutdown(d->u.stream->fd, SHUT_RDWR);
}

const char *audio_decoder_last_error(const audio_decoder_t *d) {
  if (d == NULL || d->kind != DEC_STREAM)
    return "";
  return d->u.stream->last_error;
}

int audio_decoder_probe(const char *path, audio_format_info_t *info, char *err,
                        size_t err_cap) {
  audio_decoder_t *d = audio_decoder_open(path, err, err_cap);
  if (d == NULL)
    return -1;
  *info = d->info;
  audio_decoder_close(d);
  return 0;
}
