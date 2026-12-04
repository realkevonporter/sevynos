/* SevynOS v2 — shared-memory live camera frame.
 *
 * camd publishes preview frames into this segment; the RN host reads
 * them at paint time. One writer (camd's stream pump thread), any
 * number of readers (the host painters). No per-frame file I/O, no
 * codec round-trip, no process spawn — that is what makes a 30 fps
 * preview possible where the PNG poll capped it at 1 fps.
 *
 * Layout: a 64-byte header, then width*height*4 straight-alpha RGBA
 * bytes (alpha is always 255 — the preview is opaque). The segment
 * is fixed-size (1280x720 max) so the reader never remaps; the
 * header's width/height say how much of it is valid.
 *
 * Torn-frame guard — seqlock: the writer publishes the sequence
 * number as odd before touching the frame and even once it is
 * complete. A reader that sees an odd sequence, or a sequence that
 * changed across its copy, discards the copy and keeps the last good
 * frame. The writer is the only process that ever writes the
 * header; readers never write.
 *
 * Lifetime: camd creates the segment on the first STREAM_START and
 * keeps it for the daemon's lifetime (it unlinks it on exit). A
 * stream stop only stops the pump — the segment stays mapped, so a
 * reader's mapping never goes stale across stop/start. The reader
 * still re-opens if the sequence has not advanced for a while, which
 * also recovers from a camd restart (a new segment under the same
 * name).
 *
 * Shared by camd (C) and the RN host (C++): plain C, __atomic
 * builtins only, no libc++ / no libstdc++ dependency.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define CAM_FRAME_SHM_NAME "/sevyn-camera-frame"
#define CAM_FRAME_MAX_W 1280
#define CAM_FRAME_MAX_H 720
#define CAM_FRAME_HEADER_SIZE 64
#define CAM_FRAME_SHM_SIZE \
  (CAM_FRAME_HEADER_SIZE + CAM_FRAME_MAX_W * CAM_FRAME_MAX_H * 4)
#define CAM_FRAME_MAGIC 0x5345565943414d46ULL /* "SEVYNCAMF" */

struct cam_frame_header {
  uint64_t magic;        /* 0: CAM_FRAME_MAGIC */
  uint32_t seq;          /* 8: seqlock — odd = writer mid-frame, even = complete */
  uint32_t width;        /* 12 */
  uint32_t height;       /* 16 */
  uint32_t reserved0;    /* 20 */
  uint64_t timestamp_ms; /* 24: wall clock of the frame */
  uint64_t frame_no;     /* 32: monotonic frame counter */
  uint8_t reserved[24];  /* 40..63 */
};

/* Pixel bytes follow the header. Const: readers never write. */
static inline const uint8_t *cam_frame_pixels(
    const struct cam_frame_header *h)
{
  return (const uint8_t *)h + CAM_FRAME_HEADER_SIZE;
}

/* Writer: publish `seq` as odd before touching the frame, even once
 * it is complete. The caller owns the counter (it advances by 2 per
 * frame, so the even values the reader sees are monotonic). */
static inline void cam_frame_begin_write(struct cam_frame_header *h,
                                         uint32_t seq)
{
  __atomic_store_n(&h->seq, seq | 1u, __ATOMIC_RELEASE);
}

static inline void cam_frame_end_write(struct cam_frame_header *h,
                                       uint32_t seq)
{
  __atomic_store_n(&h->seq, seq & ~1u, __ATOMIC_RELEASE);
}

/* Reader: the sequence number, or 0 when there is no segment. */
static inline uint32_t cam_frame_read_seq(const struct cam_frame_header *h)
{
  return __atomic_load_n(&h->seq, __ATOMIC_ACQUIRE);
}
