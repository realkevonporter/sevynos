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
    LiveVideoImage,
    MapFrame,
    WebFrame,
    BackdropBlur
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
  // Rect linear-gradient fill (backgroundImage / expo-linear-
  // gradient): when gradientStops is non-empty the rect paints the
  // gradient instead of the solid colour, clipped by the same
  // corner radius. Stops are RESOLVED by the producer (mount /
  // reconciler op parser): positions as fractions of the CSS
  // gradient line (may lie outside [0, 1]), non-decreasing, first/
  // last anchored by CSS
  // fixup; at most kMaxGradientStops (producers resample beyond
  // that so the CPU painter and the GPU presenter — whose shader
  // stop array is fixed-size — paint identical stops). The angle
  // is CSS degrees: 0 = to top, 90 = to right, 180 = to bottom
  // (the default), clockwise. Interpolation is sRGB with
  // premultiplied alpha (CSS / RN platform semantics); the blend
  // onto the destination stays gamma-correct like every other op.
  // color remains the first stop colour so headless logs and the
  // hit-test list keep a representative colour for the rect.
  struct GradientStop {
    uint32_t color = 0x000000ff; // 0xRRGGBBAA
    float position = 0;          // 0..1 along the gradient line
  };
  static constexpr size_t kMaxGradientStops = 8;
  std::vector<GradientStop> gradientStops;
  float gradientAngleDeg = 180;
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
  // MapFrame: the same again for a native map frame (Sevyn Maps
  // S3/S4) — the asset is the SHM name /sevyn-map-<id> (id 1..4,
  // v2/map/map-frame.h, magic SEVYNMAP), published by the MapLibre
  // backend the Fabric MapView session owns. The mount emits the
  // op; the painter/presenter open ONLY /sevyn-map-<id> with id
  // 1..4 and read the segment at paint time, radius masking the
  // corners. The host re-presents whenever a map frame advances,
  // so tile loads and camera moves land without a JS re-render.
  // WebFrame: the same again for a native web page frame (Sevyn
  // Browser) — the asset is the SHM name /sevyn-web-<id> (id 1..4,
  // v2/browser-webd/web-frame.h, magic SEVYNWEB), published by the
  // Fabric SevynWebView session that copies sevyn-webd tab frames
  // into the segment. The mount emits the op; the painter/
  // presenter open ONLY /sevyn-web-<id> with id 1..4 and read the
  // segment at paint time, radius masking the corners. The host
  // re-presents whenever a web frame advances, so page damage
  // lands without a JS re-render. Web frames may be odd-sized
  // (a browser viewport is whatever Yoga laid out).
  // Hit-test id: the renderer tags pressable rects/texts so a pointer
  // event can be routed back to the JS node. -1 = not pressable.
  // BackdropBlur: blur what is already painted under the rect
  // (expo-blur BlurView — Crew privacy veil, frosted chrome).
  // color is the tint (rgb + mix alpha), radius the corner radius,
  // blurRadius the blur sigma-ish radius in px. Painters MUST
  // obscure: a backdrop that cannot be sampled falls back to the
  // tint at full alpha, never to transparency.
  float blurRadius = 0;
  int nodeId = -1;
};

// Parse "#RRGGBB" / "#RRGGBBAA" / "rgb(r,g,b)" into 0xRRGGBBAA.
// Returns false on parse failure (caller falls back to a default).
bool parseColor(const std::string& s, uint32_t& out);

// Resolve raw linear-gradient stops into the DrawOp form: a stop
// whose position is NaN is unspecified and gets CSS fixup (first
// defaults to 0, last to 1, runs between specified stops distribute
// evenly, positions clamp non-decreasing). Specified positions are
// fractions of the gradient line and may lie outside [0, 1] (CSS
// allows that; sampling clamps t). More than kMaxGradientStops
// stops are resampled to that many evenly spaced samples of the
// original gradient, so the CPU painter and the GPU presenter
// paint identical stops. Fewer than 2 stops pass through (a single
// stop paints solid; zero stops means no gradient).
std::vector<DrawOp::GradientStop> resolveGradientStops(
    std::vector<DrawOp::GradientStop> stops);

// Sample resolved stops at t (clamped to [0, 1]): sRGB interpolation
// with premultiplied alpha (CSS / RN platform semantics), returned
// as 0xRRGGBBAA. Empty stops sample as transparent black.
uint32_t sampleGradient(const std::vector<DrawOp::GradientStop>& stops,
                        float t);

// Monotonic-ms timestamp, for log prefixes (same shape as the M1 clients).
long long nowMs();

// Log to /dev/console (if open) and stderr. The QEMU harness reads the
// serial stream, so everything the check asserts on goes through here.
void logLine(const char* fmt, ...);

} // namespace sevyn
