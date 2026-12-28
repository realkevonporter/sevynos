/* SevynOS v2 — shared-memory game frame (engine slice 2).
 *
 * sevyn-gamed (realkevonporter/sevyn-game-engine, wgpu backend) renders a game's
 * draw-list into an offscreen wgpu texture and publishes each
 * frame into one segment per surface (/sevyn-game-<id>); the
 * Fabric SevynGameView emits a GameFrame DrawOp naming the
 * segment and the RN host painters read it at paint time — the
 * MapFrame/WebFrame pattern exactly. Layout is reused, not
 * redefined: the game frame IS cam_frame_header
 * (v2/camera/camera-frame.h) with the same 64-byte header,
 * straight-alpha RGBA pixels (alpha 255) and seqlock discipline
 * as the camera/video/map/web frames — only the segment name
 * and magic differ, so one reader implementation serves all.
 *
 * Lifetime: sevyn-gamed creates the segment on the first RENDER
 * for that id and keeps it for the daemon's lifetime (unlinks on
 * exit). A reader re-opens if the sequence stalls, which also
 * recovers from a daemon restart.
 *
 * Shared by sevyn-gamed (Rust, mirrors these constants) and the
 * RN host (C++): plain C, __atomic builtins only.
 */
#pragma once

#include <stdint.h>

#include "../camera/camera-frame.h"

#define GAME_SHM_PREFIX "/sevyn-game-"
#define GAME_FRAME_MAGIC 0x534556594e47414dULL /* "SEVYNGAM" */
#define GAME_FRAME_MAX_W 1920
#define GAME_FRAME_MAX_H 1080
/* 64-byte header + 1920*1080 RGBA = 8,294,464 bytes. */
#define GAME_SHM_SIZE \
  (CAM_FRAME_HEADER_SIZE + GAME_FRAME_MAX_W * GAME_FRAME_MAX_H * 4)
#define GAME_MAX_SURFACES 4
