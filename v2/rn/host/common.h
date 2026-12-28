// SevynOS v2 M2 — shared types for the RN host.
//
// The host paints a flat draw-op list per commit (see v2/rn/README.md).
// The renderer (JS) emits ops; the painter executes them. Ops are plain
// data — no JS values cross this boundary.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

namespace sevyn {


// 2D affine transform (RN transform: translate / scale / rotateZ /
// skew): screen = (a*x + c*y + tx, b*x + d*y + ty). Identity by
// default, so every existing producer paints exactly as before.
// The Fabric mount composes a view's own transform (about its
// centre / transformOrigin) under its ancestors' and stamps the
// result on every op in the subtree — ops keep LAYOUT coordinates
// (x/y/w/h) and painters apply this map, so clips, gradients and
// radius SDFs stay in layout space while pixels land transformed.
struct Affine {
  float a = 1, b = 0, c = 0, d = 1, tx = 0, ty = 0;
  bool isIdentity() const {
    return a == 1 && b == 0 && c == 0 && d == 1 && tx == 0 && ty == 0;
  }
  float det() const { return a * d - b * c; }
  // Uniform-ish scale factor (sqrt|det|): text size / radius scaling.
  float scale() const { return std::sqrt(std::fabs(det())); }
  void apply(float x, float y, float& ox, float& oy) const {
    ox = a * x + c * y + tx;
    oy = b * x + d * y + ty;
  }
  // (*this) after `inner`: apply inner first, then this.
  Affine compose(const Affine& inner) const {
    Affine r;
    r.a = a * inner.a + c * inner.b;
    r.b = b * inner.a + d * inner.b;
    r.c = a * inner.c + c * inner.d;
    r.d = b * inner.c + d * inner.d;
    r.tx = a * inner.tx + c * inner.ty + tx;
    r.ty = b * inner.tx + d * inner.ty + ty;
    return r;
  }
  bool inverse(Affine& out) const {
    float dt = det();
    if (!std::isfinite(dt) || std::fabs(dt) < 1e-12f)
      return false;
    out.a = d / dt;
    out.b = -b / dt;
    out.c = -c / dt;
    out.d = a / dt;
    out.tx = (c * ty - d * tx) / dt;
    out.ty = (b * tx - a * ty) / dt;
    return true;
  }
  bool operator==(const Affine& o) const {
    return a == o.a && b == o.b && c == o.c && d == o.d && tx == o.tx &&
        ty == o.ty;
  }
  static Affine translate(float x, float y) {
    Affine r; r.tx = x; r.ty = y; return r;
  }
  static Affine scaleXY(float x, float y) {
    Affine r; r.a = x; r.d = y; return r;
  }
  static Affine rotate(float radians) {
    Affine r;
    float cs = std::cos(radians), sn = std::sin(radians);
    r.a = cs; r.b = sn; r.c = -sn; r.d = cs;
    return r;
  }
  // Axis-aligned bounds of rect (x,y,w,h) under this map.
  void bounds(float x, float y, float w, float h, float& bx, float& by,
              float& bw, float& bh) const {
    float xs[4], ys[4];
    apply(x, y, xs[0], ys[0]);
    apply(x + w, y, xs[1], ys[1]);
    apply(x, y + h, xs[2], ys[2]);
    apply(x + w, y + h, xs[3], ys[3]);
    float x0 = xs[0], x1 = xs[0], y0 = ys[0], y1 = ys[0];
    for (int i = 1; i < 4; i++) {
      x0 = std::min(x0, xs[i]); x1 = std::max(x1, xs[i]);
      y0 = std::min(y0, ys[i]); y1 = std::max(y1, ys[i]);
    }
    bx = x0; by = y0; bw = x1 - x0; bh = y1 - y0;
  }
};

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
    GameFrame,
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
  float radius = 0;
  // Per-corner radii (P1): topLeft, topRight, bottomRight,
  // bottomLeft. -1 = use the uniform radius above (legacy ops);
  // producers that know per-corner values set all four, and
  // radius carries the max for older consumers. Painters clamp
  // each corner to half the smaller side.
  float radii[4] = {-1, -1, -1, -1};
  float cornerRadius(int i) const {
    return radii[i] >= 0 ? radii[i] : radius;
  }
  bool hasPerCornerRadii() const {
    return radii[0] >= 0 || radii[1] >= 0 || radii[2] >= 0 || radii[3] >= 0;
  }
  // Uniform solid border (RN borderWidth/borderColor): a ring
  // inside the rect edge, cut by the same corner radii (inner
  // radii shrink by the stroke width). Per-side/dashed/dotted
  // borders arrive as side rects from the producers instead.
  float strokeWidth = 0;
  uint32_t strokeColor = 0x000000ff; // 0xRRGGBBAA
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
  // Radial gradient (backgroundImage radial-gradient / SVG
  // RadialGradient / Skia RadialGradient): when gradientRadial is
  // set the stops sample by elliptical distance from the centre
  // (gradientCx/Cy as fractions of w/h) with radii gradientRx/Ry
  // as fractions of w/h — t=0 at the centre, t=1 on the ellipse.
  // gradientAngleDeg is unused for radial.
  bool gradientRadial = false;
  float gradientCx = 0.5f, gradientCy = 0.5f;
  float gradientRx = 0.5f, gradientRy = 0.5f;
  // Text.
  std::string text;
  // The system default is the macOS body size (13pt); the renderer
  // always sends an explicit size, this is only the fallback.
  float fontSize = 13;
  bool fontBold = false;
  // RN fontStyle italic/oblique. No oblique system face is staged
  // (fonts-dejavu-core ships none for Sans), so painters render a
  // synthetic oblique: the glyph outline sheared by tan(12deg),
  // the browser fallback. Advance is unchanged.
  bool fontItalic = false;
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
  // Image fit + position (RN resizeMode / expo-image contentFit +
  // contentPosition): 0 stretch (legacy), 1 cover, 2 contain,
  // 3 center/none (natural size), 4 scale-down (contain, never
  // upscale). imagePosX/Y are the object-position fractions
  // (0 = left/top edge aligned, 1 = right/bottom, 0.5 centred):
  // they place the crop window for cover and the letterbox /
  // natural-size rect for contain/center/scale-down. cover stays
  // as the legacy alias (cover == (imageFit == 1)); producers set
  // both so older consumers keep painting cover correctly.
  int imageFit = 0;
  float imagePosX = 0.5f, imagePosY = 0.5f;
  // RN Image tintColor / blurRadius: tint replaces RGB (alpha is
  // image alpha x tint alpha); blur is gaussian-ish radius in
  // destination px, sampled in both painters.
  bool hasImageTint = false;
  uint32_t imageTint = 0xffffffff;
  float imageBlurRadius = 0;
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
  // GameFrame: the same again for a native game frame (engine
  // slice 2) — the asset is the SHM name /sevyn-game-<id> (id
  // 1..4, v2/game/game-frame.h, magic SEVYNGAM), published by
  // sevyn-gamed rendering the app's draw-list with wgpu. The
  // Fabric SevynGameView mount emits the op; the painter/
  // presenter open ONLY /sevyn-game-<id> with id 1..4 and read
  // the segment at paint time, radius masking the corners. The
  // host re-presents whenever a game frame advances, so 60 fps
  // play lands without a JS re-render per frame (the app still
  // sends each draw-list; the present follows the segment).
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
  // Inherited opacity (RN opacity, static or Animated/Reanimated):
  // the product down the subtree, clamped 0..1 by the producer.
  // Painters multiply every alpha they emit by it. 1 = opaque
  // (the historical behaviour); 0 paints nothing (clips still push).
  float opacity = 1;
  // Inherited 2D transform (see Affine): layout coords -> screen.
  Affine transform;
};

// Resolved image-fit geometry shared by the CPU painter and the
// GPU presenter so both place pixels identically: dst is the
// destination rect in layout space (may overflow the op box for
// center/none — painters clip to the op box), src is the source
// rect in image pixels.
struct ImageFitRect {
  float dstX = 0, dstY = 0, dstW = 0, dstH = 0;
  float srcX = 0, srcY = 0, srcW = 0, srcH = 0;
};
inline ImageFitRect resolveImageFit(float x, float y, float w, float h,
                                    int iw, int ih, int fit, float posX,
                                    float posY) {
  ImageFitRect r;
  r.dstX = x; r.dstY = y; r.dstW = w; r.dstH = h;
  r.srcW = (float)iw; r.srcH = (float)ih;
  if (w <= 0 || h <= 0 || iw <= 0 || ih <= 0)
    return r;
  if (posX < 0) posX = 0;
  if (posX > 1) posX = 1;
  if (posY < 0) posY = 0;
  if (posY > 1) posY = 1;
  if (fit == 1) { // cover: crop source, dst = box
    float targetAspect = w / h;
    float srcAspect = (float)iw / (float)ih;
    if (srcAspect > targetAspect) {
      r.srcW = (float)ih * targetAspect;
      r.srcX = ((float)iw - r.srcW) * posX;
    } else if (srcAspect < targetAspect) {
      r.srcH = (float)iw / targetAspect;
      r.srcY = ((float)ih - r.srcH) * posY;
    }
  } else if (fit == 2 || fit == 4) { // contain / scale-down
    float scale = w / (float)iw < h / (float)ih ? w / (float)iw
                                                : h / (float)ih;
    if (fit == 4 && scale > 1)
      scale = 1;
    r.dstW = (float)iw * scale;
    r.dstH = (float)ih * scale;
    r.dstX = x + (w - r.dstW) * posX;
    r.dstY = y + (h - r.dstH) * posY;
  } else if (fit == 3) { // center / none: natural size
    r.dstW = (float)iw;
    r.dstH = (float)ih;
    r.dstX = x + (w - r.dstW) * posX;
    r.dstY = y + (h - r.dstH) * posY;
  }
  return r;
}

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
