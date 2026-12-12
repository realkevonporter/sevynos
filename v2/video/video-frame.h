/* SevynOS v2 — shared-memory live video frame + video-audio ring.
 *
 * videod publishes decoded video frames into one segment per video
 * (/sevyn-video-<id>) and decoded audio into a single ring
 * (/sevyn-video-audio); the RN host paints frames from the segment
 * directly and audiod plays the ring. Layouts are reused, not
 * redefined: the video frame IS cam_frame_header
 * (v2/camera/camera-frame.h) with the same 64-byte header, RGBA
 * pixels and seqlock discipline, and the audio ring IS
 * aud_shm_header (v2/audio/audio-shm.h) with the same 10 ms chunk
 * protocol — only the segment names and magics differ, so one
 * reader implementation serves camera, calls remote-video and
 * local video alike.
 *
 * VIDEO_FRAME_MAGIC ("SEVYNVID") is deliberately the SAME magic
 * as the calls /sevyn-remote-video segment: one frame format, one
 * reader. The segment NAME distinguishes them.
 *
 * Lifetime: videod creates a video segment on OPEN and keeps it
 * for the video's lifetime (unlinked on STOP or daemon exit); the
 * audio ring is created on the first OPEN with audio and kept for
 * the daemon's lifetime (unlinked on exit). A reader re-opens if
 * the sequence has not advanced for a while, which also recovers
 * from a videod restart.
 *
 * Shared by videod (C) and the RN host (C++): plain C, __atomic
 * builtins only, no libc++ / no libstdc++ dependency.
 */
#pragma once

#include <stdint.h>

#include "../audio/audio-shm.h"
#include "../camera/camera-frame.h"

#define VIDEO_SHM_PREFIX "/sevyn-video-"
#define VIDEO_FRAME_MAGIC 0x534556594e564944ULL /* "SEVYNVID" */
/* Portrait-aware caps: each dimension may reach 1920 (so 1080x1920
 * portrait is allowed), but the TOTAL pixel count is capped at the
 * old 1920x1080 budget. The segment therefore does not grow:
 * 64-byte header + 1920*1080 RGBA = 8,294,464 bytes, exactly as
 * before. The painter (painter.cc liveVideoSurface) reads MAX_W /
 * MAX_H / SHM_SIZE from here, so raising MAX_H to 1920 is what lets
 * it accept portrait frames; videod enforces VIDEO_FRAME_MAX_PIXELS
 * on OPEN, which is what keeps every published frame inside the
 * unchanged segment. */
#define VIDEO_FRAME_MAX_W 1920
#define VIDEO_FRAME_MAX_H 1920
#define VIDEO_FRAME_MAX_PIXELS (1920 * 1080)
#define VIDEO_SHM_SIZE \
  (CAM_FRAME_HEADER_SIZE + VIDEO_FRAME_MAX_PIXELS * 4)
#define VIDEO_AUDIO_SHM_NAME "/sevyn-video-audio"
#define VIDEO_AUDIO_SHM_MAGIC 0x534556594e564155ULL /* "SEVYNVAU" */
#define VIDEO_MAX_VIDEOS 4
