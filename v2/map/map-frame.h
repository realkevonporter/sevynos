/* SevynOS v2 — shared-memory map frame (Sevyn Maps S2).
 *
 * The native MapLibre backend (v2/rn/host/fabric/sevyn-map-backend.cc)
 * renders in its own surfaceless EGL context and publishes each frame
 * into one segment per map (/sevyn-map-<id>); the RN host will paint
 * frames from the segment directly (S3/S4: a MapFrame DrawOp read at
 * paint time, like LiveVideoImage). Layout is reused, not redefined:
 * the map frame IS cam_frame_header (v2/camera/camera-frame.h) with
 * the same 64-byte header, straight-alpha RGBA pixels and seqlock
 * discipline as the camera and video frames — only the segment name
 * and magic differ, so one reader implementation serves camera,
 * video and map alike.
 *
 * Lifetime: the backend creates the segment when the map starts and
 * unlinks it when the map is destroyed. A reader re-opens if the
 * sequence has not advanced for a while, which also recovers from a
 * host restart (a new segment under the same name).
 *
 * Shared by the backend (C++) and the RN host (C++): plain C,
 * __atomic builtins only, no libc++ / no libstdc++ dependency.
 */
#pragma once

#include <stdint.h>

#include "../camera/camera-frame.h"

#define MAP_SHM_PREFIX "/sevyn-map-"
#define MAP_FRAME_MAGIC 0x534556594e4d4150ULL /* "SEVYNMAP" */
#define MAP_FRAME_MAX_W 1920
#define MAP_FRAME_MAX_H 1080
/* 64-byte header + 1920*1080 RGBA = 8,294,464 bytes. */
#define MAP_SHM_SIZE \
  (CAM_FRAME_HEADER_SIZE + MAP_FRAME_MAX_W * MAP_FRAME_MAX_H * 4)
#define MAP_MAX_MAPS 4
