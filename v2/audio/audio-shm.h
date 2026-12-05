/* SevynOS v2 — live-audio shared-memory rings (mic + remote audio).
 *
 * audiod publishes mic PCM into one ring; commsd publishes remote
 * (peer) PCM into the other. The layout is the camd pattern exactly:
 * a 64-byte header, then fixed-size chunks, each with a seqlock
 * sequence number (odd while the writer is filling it, even when
 * complete). Readers never write the header fields they don't own:
 * `write_pos` is writer-owned, `read_pos` is reader-owned (the
 * writer reads it only to see how far behind the reader is).
 *
 * Format is fixed: S16_LE, 48 000 Hz, mono, 480 frames (10 ms)
 * per chunk. 48 kHz is LiveKit's native rate and the mic's native
 * rate on HDA; when hardware refuses 48 kHz, audiod captures at
 * the nearest rate and records it in the header — the reader
 * resamples (rtc-node's AudioResampler) instead of assuming.
 *
 * Lifetime mirrors camd's frame segment: the writer creates the
 * segment on the first START and keeps it mapped for the daemon's
 * lifetime (unlinked on exit). A stop only stops the pump thread —
 * the segment stays mapped, so a reader's mapping never goes stale
 * across stop/start. The reader re-opens if the sequence has not
 * advanced for a while, which also recovers from an audiod
 * restart (a new segment under the same name).
 *
 * Shared by audiod (C) and commsd (JS, which reads/writes the
 * segment as a /dev/shm file with plain fs calls): plain C,
 * __atomic builtins only, no libc++ / no libstdc++ dependency.
 * The JS reader mirrors these constants in
 * v2/comms/native-media.mjs — keep the two in step.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define AUD_SHM_SAMPLE_RATE 48000
#define AUD_SHM_CHANNELS 1
#define AUD_SHM_FRAME_SAMPLES 480 /* 10 ms @ 48 kHz */
#define AUD_SHM_CHUNK_BYTES (AUD_SHM_FRAME_SAMPLES * 2) /* s16 mono = 960 */
#define AUD_SHM_CHUNK_COUNT 128   /* ~1.28 s of audio */
#define AUD_SHM_CHUNK_SIZE (4 + AUD_SHM_CHUNK_BYTES) /* seq + samples = 964 */
#define AUD_SHM_HEADER_SIZE 64
#define AUD_SHM_SIZE \
  (AUD_SHM_HEADER_SIZE + AUD_SHM_CHUNK_COUNT * AUD_SHM_CHUNK_SIZE)

#define AUD_SHM_MIC_NAME "/sevyn-mic-audio"
#define AUD_SHM_MIC_MAGIC 0x534556594e4d4943ULL /* "SEVYNMIC" */
#define AUD_SHM_REMOTE_NAME "/sevyn-remote-audio"
#define AUD_SHM_REMOTE_MAGIC 0x534556594e524155ULL /* "SEVYNRAU" */

struct aud_shm_header {
  uint64_t magic;        /* 0: AUD_SHM_*_MAGIC */
  uint32_t sample_rate;  /* 8: negotiated rate (48000 normally) */
  uint32_t channels;     /* 12: 1 */
  uint32_t frame_samples; /* 16: 480 */
  uint32_t chunk_bytes;  /* 20: 960 */
  uint32_t chunk_count;  /* 24: 128 */
  uint32_t reserved0;    /* 28 */
  uint64_t write_pos;    /* 32: chunk index the writer will write next */
  uint64_t read_pos;     /* 40: chunk index the reader will read next */
  uint8_t reserved[16];  /* 48..63 */
};

/* Chunk n (monotonic, 0-based) lives at slot n % chunk_count.
 * Its complete sequence number is (n + 1) * 2; odd while the
 * writer is filling it. */
static inline uint8_t *aud_shm_chunk(uint8_t *base, uint64_t n) {
  return base + AUD_SHM_HEADER_SIZE +
         (size_t)(n % AUD_SHM_CHUNK_COUNT) * AUD_SHM_CHUNK_SIZE;
}

static inline uint32_t aud_shm_chunk_seq(uint64_t n) {
  return (uint32_t)((n + 1) * 2);
}

/* Writer: publish `seq` as odd before touching the samples and
 * even once the chunk is complete. */
static inline void aud_shm_begin_write(uint8_t *chunk, uint32_t seq) {
  __atomic_store_n((uint32_t *)chunk, seq | 1u, __ATOMIC_RELEASE);
}

static inline void aud_shm_end_write(uint8_t *chunk, uint32_t seq) {
  __atomic_store_n((uint32_t *)chunk, seq, __ATOMIC_RELEASE);
}

/* Reader: the chunk's sequence number, or 0 when the segment is
 * not mapped yet. */
static inline uint32_t aud_shm_read_seq(const uint8_t *chunk) {
  return __atomic_load_n((const uint32_t *)chunk, __ATOMIC_ACQUIRE);
}
