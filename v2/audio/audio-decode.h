/* SevynOS v2 — audiod decode layer.
 *
 * One decoder interface over every format audiod plays. Output is
 * always interleaved signed 16-bit PCM at the file's native sample
 * rate and channel count; audiod opens ALSA at that rate, so there is
 * no resampler in v1 (HDA accepts 8-192 kHz; a file the hardware
 * rejects fails PLAY with a clean `unsupported-sample-format`).
 *
 * Formats (chosen in v2/audio/README.md — no system -dev headers are
 * needed for the four vendored formats, so the image build cannot
 * fail on a missing sysroot package):
 *   wav  — own RIFF parser below (PCM 8/16/24/32-bit + IEEE float).
 *   mp3  — minimp3 (third_party/minimp3.h, CC0).
 *   flac — dr_flac (third_party/dr_flac.h, public domain / MIT-0).
 *   ogg  — stb_vorbis (third_party/stb_vorbis.c, public domain / MIT).
 *   m4a/aac — AAC via libavcodec, ONLY when the build defines
 *     SEVYN_HAVE_FFMPEG: the headers + libs come from the image
 *     build's own ffmpeg 8.1.2 prefix (the one videod already
 *     links), never the sysroot. Builds without the define (the M9
 *     image) keep the four formats above and refuse .m4a/.aac.
 * Anything else (opus, ...) is refused with
 * `unsupported-format` — never guessed at, never half-played.
 *
 * Streams: an http:// or https:// URL opens a live MP3 stream
 * (internet radio) instead of a file — own HTTP/1.1 client over a
 * socket, TLS via OpenSSL with peer + hostname verification against
 * the system CA bundle (libssl is already in the image for sevyn /
 * muse-ai; audiod just links it too), chunked + Content-Length +
 * identity bodies, ICY metadata stripping, redirects, and minimp3
 * decoding the byte stream as it arrives. A stream's total_frames /
 * duration_sec are 0 (live: no end), seek always fails, and a
 * dropped live connection reconnects (bounded, with backoff) before
 * read() reports an error. A finite Content-Length body (<= 64 MiB)
 * is a file over HTTP — Tokrah music/voice notes: it downloads to a
 * temp file and plays through the file decoders above, so m4a/wav/
 * flac/ogg remote files work with a real duration, seek, and
 * pause-freeze (the live path stays MP3-only). The temp file is
 * unlinked on close.
 *
 * Every function fails cleanly: open() returns NULL with a human
 * readable reason in `err`; read() returns <0 only on a decode error
 * (0 is a clean EOF). A corrupt file can never crash the caller —
 * the decoders run on bounded buffers and every allocation is checked.
 */

#ifndef SEVYN_AUDIO_DECODE_H
#define SEVYN_AUDIO_DECODE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct audio_decoder audio_decoder_t;

typedef struct audio_format_info {
  /* "wav" | "mp3" | "flac" | "ogg" | "m4a" | "aac" ("m4a"/"aac" only
   * in SEVYN_HAVE_FFMPEG builds). */
  char format[8];
  uint32_t sample_rate;
  uint16_t channels;
  /* Total PCM frames, or 0 when the container does not know (VBR mp3
   * without a Xing header). duration_sec is 0 in that case too. */
  uint64_t total_frames;
  double duration_sec;
} audio_format_info_t;

/* Open + probe `path`. Returns NULL on any failure (missing file,
 * unsupported format, corrupt header) with `err` filled in.
 * `err` is always NUL-terminated. */
audio_decoder_t *audio_decoder_open(const char *path, char *err, size_t err_cap);

/* Same, with an optional bearer token for an http(s) URL (the Radio
 * DJ station-track load): sent as `Authorization: Bearer <token>`
 * only to the URL's own host — a redirect to another host drops it.
 * The token is never logged or stored in the decoder's error text.
 * NULL/"" behaves exactly like audio_decoder_open. */
audio_decoder_t *audio_decoder_open_auth(const char *path,
                                         const char *bearer_token,
                                         char *err, size_t err_cap);

/* Read up to `frames` PCM frames into `out` (interleaved s16).
 * Returns frames read, 0 on clean EOF, <0 on decode error. */
int audio_decoder_read(audio_decoder_t *d, int16_t *out, size_t frames);

/* Seek to an absolute PCM frame. Returns 0 on success, -1 when the
 * decoder cannot seek there (frame past EOF, unseekable stream). */
int audio_decoder_seek(audio_decoder_t *d, uint64_t frame);

/* Current position in PCM frames (frames already delivered by read,
 * adjusted by the last seek). */
uint64_t audio_decoder_tell(const audio_decoder_t *d);

const audio_format_info_t *audio_decoder_info(const audio_decoder_t *d);

void audio_decoder_close(audio_decoder_t *d);

/* Probe only: open, read the header, close. Returns 0 and fills
 * `info` when the file is a playable format, -1 otherwise (with `err`
 * filled in). Used by SCAN so one bad file never fails the library. */
int audio_decoder_probe(const char *path, audio_format_info_t *info, char *err,
                        size_t err_cap);

/* True when `path` is an http:// or https:// stream URL (the only
 * non-file source PLAY accepts). */
int audio_decoder_is_stream_url(const char *path);

/* Interrupt a blocking read (stream decoders only; a no-op for
 * files). audiod calls this before joining the playback thread on
 * STOP so a stalled stream can never wedge the join — the read
 * returns an error and the thread exits. The decoder must not be
 * reused after abort; close it. */
void audio_decoder_abort(audio_decoder_t *d);

/* Human-readable reason for the last read() error, or "" when the
 * decoder has none (files report the generic decode error). */
const char *audio_decoder_last_error(const audio_decoder_t *d);

/* True when `path` names a file audiod even attempts to decode
 * (extension allow-list: wav/mp3/flac/ogg, plus m4a/aac in
 * SEVYN_HAVE_FFMPEG builds). The probe is what decides;
 * this only keeps SCAN from opening every file on disk. */
int audio_decoder_is_audio_path(const char *path);

#ifdef __cplusplus
}
#endif

#endif /* SEVYN_AUDIO_DECODE_H */
