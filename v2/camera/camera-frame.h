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

/* --- encoded stream ring (MJPEG) --------------------------------------
 *
 * camd's encoder path (ENC_START) publishes continuous MJPEG frames
 * into this segment: the record / upload / share stream, and the
 * encoder half of go-live piece 1. (Publish-grade H.264/VP8 lives
 * in the WebRTC stack, which encodes from the raw preview frames
 * above; MJPEG needs no codec dependency beyond the libjpeg camd
 * already links, and every frame is a keyframe.)
 *
 * Layout: a 64-byte header, then a fixed-size byte ring of records.
 * Each record is a 24-byte record header followed by one JPEG:
 *
 *   uint32 len          total record length (header + JPEG);
 *                       0 = wrap pad: skip to the ring start
 *   uint32 flags        CAM_ENC_FLAG_KEYFRAME (always set: MJPEG)
 *   uint64 frame_no     monotonic encoded-frame counter
 *   uint64 timestamp_ms wall clock of the frame
 *   uint8  jpeg[len-24]
 *
 * Records are 8-byte aligned and never split across the ring end:
 * when a record does not fit in the remaining tail, the writer
 * stamps a len==0 pad at the tail and writes at offset 0.
 *
 * Reader discipline (seqlock, same as the preview frame): read
 * header.seq; if odd, retry. Copy records from your saved read
 * offset up to header.write_pos (wrapping), then re-read seq: if
 * it changed, the writer lapped you mid-copy — discard and resync
 * to write_pos (frames were dropped for you; header.frame_no says
 * how many). A reader that keeps up never resyncs: the 8 MiB ring
 * holds well over a second of 720p MJPEG at publish quality.
 *
 * Lifetime mirrors the preview segment: created on first ENC_START,
 * kept for the daemon's lifetime, unlinked on exit.
 */
#define CAM_ENC_SHM_NAME "/sevyn-camera-enc"
#define CAM_ENC_MAGIC 0x5345565943414d45ULL /* "SEVYNCAME" */
#define CAM_ENC_HEADER_SIZE 64
#define CAM_ENC_RING_SIZE (8u * 1024u * 1024u)
#define CAM_ENC_SHM_SIZE (CAM_ENC_HEADER_SIZE + CAM_ENC_RING_SIZE)
#define CAM_ENC_RECORD_HEADER_SIZE 24
#define CAM_ENC_FLAG_KEYFRAME 1u

struct cam_enc_header {
  uint64_t magic;        /* 0: CAM_ENC_MAGIC */
  uint32_t seq;          /* 8: seqlock — odd = writer mid-record */
  uint32_t width;        /* 12 */
  uint32_t height;       /* 16 */
  uint32_t fps;          /* 20: target frames per second */
  uint32_t quality;      /* 24: JPEG quality 1..100 */
  uint32_t write_pos;    /* 28: ring offset of the next record */
  uint64_t frame_no;     /* 32: encoded frames published */
  uint64_t bytes;        /* 40: JPEG bytes published (payload only) */
  uint64_t timestamp_ms; /* 48: wall clock of the newest frame */
  uint8_t reserved[8];   /* 56..63 */
};

struct cam_enc_record {
  uint32_t len; /* total record length; 0 = wrap pad */
  uint32_t flags;
  uint64_t frame_no;
  uint64_t timestamp_ms;
};

/* Ring bytes follow the header. Const: readers never write. */
static inline const uint8_t *cam_enc_ring(const struct cam_enc_header *h)
{
  return (const uint8_t *)h + CAM_ENC_HEADER_SIZE;
}
