/* SevynOS v2 — shared-memory web frame (Sevyn Browser).
 *
 * The Fabric SevynWebView session (v2/rn/host/fabric/
 * sevyn-web-view.cc) subscribes to sevyn-webd's frame channel,
 * copies each tab frame (SHM memfd or a CPU-mappable DMA-BUF) into
 * one segment per mounted web view (/sevyn-web-<id>), releases the
 * daemon frame, and the RN host paints frames from the segment
 * directly (a WebFrame DrawOp read at paint time, like MapFrame /
 * LiveVideoImage). Layout is reused, not redefined: the web frame
 * IS cam_frame_header (v2/camera/camera-frame.h) with the same
 * 64-byte header, straight-alpha RGBA pixels and seqlock discipline
 * as the camera, video and map frames — only the segment name and
 * magic differ, so one reader implementation serves all alike.
 *
 * Unlike a camera/video frame, a web frame may have ODD width or
 * height (a browser viewport is whatever Yoga laid out); the
 * painter's web surface opts out of the even-dimension rule the
 * codec-shaped surfaces keep.
 *
 * Lifetime: the session creates the segment when the web view
 * first mounts sized with a tab id and unlinks it when the view is
 * destroyed. A reader re-opens if the sequence has not advanced
 * for a while, which also recovers from a host restart (a new
 * segment under the same name) — the static-frame inode check the
 * map surface uses, because a still page is the normal state.
 *
 * Shared by the Fabric session (C++) and the RN host painter
 * (C++): plain C, __atomic builtins only.
 */
#pragma once

#include <stdint.h>

#include "../camera/camera-frame.h"

#define WEB_SHM_PREFIX "/sevyn-web-"
#define WEB_FRAME_MAGIC 0x534556594e574542ULL /* "SEVYNWEB" */
#define WEB_FRAME_MAX_W 1920
#define WEB_FRAME_MAX_H 1080
/* 64-byte header + 1920*1080 RGBA = 8,294,464 bytes. */
#define WEB_SHM_SIZE \
  (CAM_FRAME_HEADER_SIZE + WEB_FRAME_MAX_W * WEB_FRAME_MAX_H * 4)
#define WEB_MAX_VIEWS 4
