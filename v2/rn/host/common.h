// SevynOS v2 M2 — shared types for the RN host.
//
// The host paints a flat draw-op list per commit (see v2/rn/README.md).
// The renderer (JS) emits ops; the painter executes them. Ops are plain
// data — no JS values cross this boundary.
#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace sevyn {

// One draw operation. Coordinates are in shell pixels (1024x768 surface).
struct DrawOp {
  enum class Kind {
    Rect,
    Text,
    Image,
    PushClip,
    PopClip,
    LiveImage,
    LiveVideoImage
  };
  Kind kind = Kind::Rect;
  // Rect / clip / image box.
  float x = 0, y = 0, w = 0, h = 0;
  // Rect: fill colour. Text: glyph colour. 0xRRGGBBAA.
  uint32_t color = 0x000000ff;
  // Corner radius (px), uniform on all four corners. Rect: the
  // fill's rounded corners. Image / LiveImage / LiveVideoImage:
  // the image is masked to the rounded rect (avatars, post photos
  // — borderRadius on an Image). PushClip: the clip itself is a
  // rounded rect (overflow:"hidden" on a rounded card clips its
  // children to the card's corners, not to a square). Text
  // ignores it. Painters clamp it to half the smaller side, so an
  // oversized radius (borderRadius: 999 on a 40px avatar, already
  // clamped by Fabric's ensureNoOverlap) can never invert the SDF.
  // Per-corner radii are not carried yet: the mount collapses to
  // the top-left corner (see sevyn-mount.cc).
  float radius = 0;
  // Text.
  std::string text;
  // The system default is the macOS body size (13pt); the renderer
  // always sends an explicit size, this is only the fallback.
  float fontSize = 13;
  bool fontBold = false;
  // Line height in px (0 = the legacy 1.25 x fontSize fallback the
  // C++ paths use when no height is supplied — the JS renderer always
  // sends one, from the style or the token body ratio). Letter
  // spacing in pt (SF tracking; 0 = none). fontMono selects the
  // monospaced system face (DejaVu Sans Mono, staged in the image).
  float lineHeight = 0;
  float letterSpacing = 0;
  bool fontMono = false;
  // RN fontFamily for this text ("" = the system faces). When it
  // names a face the host registry loaded — a bundled app font such
  // as "ionicons" — glyphs come from that face (coverage-checked, so
  // an unknown family or a codepoint the face lacks falls back to
  // the system faces, never tofu). The emoji face is NOT selected
  // this way: emoji codepoints are routed by the painter's
  // emoji-presentation rule, not by fontFamily.
  std::string fontFamily;
  // Text alignment within (x, y, w): 0 left, 1 centre, 2 right.
  int align = 0;
  // Image: absolute path in the image (assets are staged under /usr/share/sevyn/shell/).
  std::string asset;
  // Image / LiveImage / LiveVideoImage: cover-fit (CSS object-fit:
  // cover). When true the painter crops the source to the target
  // aspect (center-crop the overflow) instead of stretching the
  // full source onto the full target rect. Opt-in — default false
  // keeps the legacy stretch, so dock icons and app art are
  // unchanged.
  bool cover = false;
  // LiveImage: the live camera frame from camd's shared-memory
  // framebuffer (v2/camera/camera-frame.h). The painter reads the
  // current frame at paint time from the segment — the asset is the
  // SHM name, kept for debuggability; the painter always opens the
  // canonical CAM_FRAME_SHM_NAME, so a stale asset cannot point it
  // at a foreign segment. The host re-presents the last op list
  // whenever a new frame lands, so the app renders the live image
  // once and the frame moves without a JS re-render per frame.
  // LiveVideoImage: the same, for a videod video frame (or the
  // calls remote-video frame) — the same 64-byte header + RGBA
  // layout, magic SEVYNVID (v2/video/video-frame.h). The asset IS
  // the SHM name, and the painter opens ONLY /sevyn-camera-frame
  // (camera), /sevyn-video-<id> with id 1..4, and
  // /sevyn-remote-video — any other asset paints nothing. This
  // allow-list is the safety rule that replaces the camera's
  // canonical-name rule: a stale or hostile asset can never point
  // the painter at a foreign segment.
  // Hit-test id: the renderer tags pressable rects/texts so a pointer
  // event can be routed back to the JS node. -1 = not pressable.
  int nodeId = -1;
};

// Parse "#RRGGBB" / "#RRGGBBAA" / "rgb(r,g,b)" into 0xRRGGBBAA.
// Returns false on parse failure (caller falls back to a default).
bool parseColor(const std::string& s, uint32_t& out);

// Monotonic-ms timestamp, for log prefixes (same shape as the M1 clients).
long long nowMs();

// Log to /dev/console (if open) and stderr. The QEMU harness reads the
// serial stream, so everything the check asserts on goes through here.
void logLine(const char* fmt, ...);

} // namespace sevyn
