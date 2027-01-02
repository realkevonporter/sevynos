// SevynOS v2 M12 — Genesis: the GPU present path for the RN host.
//
// The host renders the same DrawOp list two ways: the CPU Painter
// (raster into a SHM buffer, unchanged since M2) and — when EGL is
// available — this presenter, which draws the ops as GLES2 quads into
// an EGL window surface on the host's wl_surface. Text still rasterizes
// on the CPU (FreeType, once, into the painter's glyph cache); the
// presenter uploads each glyph bitmap to a texture atlas and draws
// textured quads, so font rendering stays pixel-identical and only the
// compositing moves to the GPU. Monochrome glyphs go to a coverage
// (GL_RGB, L3 — one texel per subpixel column) atlas and draw tinted;
// color emoji glyphs
// (Painter::GlyphBitmap::isColor) go to an RGBA atlas and draw
// untinted, so the emoji's own colors reach the screen. Images upload
// once per path to GL textures. Rounded rects are a signed-distance
// function in the rect shader; images carry the same SDF in the
// texture shader (borderRadius on an Image masks the quad), and a
// rounded clip (overflow:"hidden" on a rounded card) is an SDF
// coverage factor in both shaders on top of the glScissor rect
// intersection — the same shapes the CPU painter cuts.
//
// Compiled only when SEVYN_HAVE_EGL is defined (the image builder
// defines it when pkg-config finds egl + glesv2 + wayland-egl). Without
// it this is a stub whose init() always returns false, so every other
// image builder keeps linking and the CPU path is the only path.
// Any EGL failure at runtime (no GPU, no DRI driver, headless) also
// returns false and the host keeps the CPU painter for the life of the
// process — a GPU failure can never brick the desktop.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

#include <wayland-client.h>

#include "common.h"
#include "painter.h"

namespace sevyn {

// ------------------------------------------------------------------
// Damage-limited present (dock-drag choppiness, 2026-12-14).
//
// The shell is one fullscreen layer surface, so a dock icon moving
// a few pixels used to cost a fullscreen clear, a full op replay, a
// fullscreen gamma blit and a fullscreen composite — in series with
// a vsync-blocking swap, on both the GF65 and the 2012 MacBook Pro.
// The fix is retained-frame damage tracking, the way every mature
// compositor client does it:
//
//   * Diff the new op list against the previously presented one.
//     Every changed op damages the union of its OLD and NEW bounds
//     (the icon's previous position must be repainted away, not
//     just its new one painted), expanded by kEffectPadPx so AA
//     fringes, focus rings, glow/shadow spill and any other paint
//     that reaches past the op's nominal box are inside the damage.
//     DrawOps carry final, already-transformed bounds (the renderer
//     bakes layout/transforms into x/y/w/h; there is no shadow or
//     transform field on the op), so the pad is the conservative
//     cover for everything that paints outside the box.
//   * Live-frame ops (camera/video/map/web) damage their bounds on
//     every present: their content changes without the op changing.
//   * ANY doubt is a full-damage frame: no previous frame, a
//     background change (theme/wallpaper base), a changed clip op
//     (content under a moved clip can change anywhere inside it),
//     a non-finite or negative-size op, or damage covering more
//     than kFullAreaPercent of the surface (a wallpaper/theme/
//     window/animation change that big is cheaper done whole, and
//     a diff that big usually means the index-wise diff lost sync
//     after an insertion/removal shifted the list).
//   * The retained linear FBO is then scissor-cleared and only the
//     ops intersecting the damage are replayed, in original order,
//     under a scissor equal to the damage — painter's algorithm
//     reproduced exactly inside the dirty rect, untouched pixels
//     outside it. The wl_surface damage is that same rect (the
//     region that changed against the last committed frame). The
//     gamma blit into the EGL back buffer is a different question:
//     that buffer may hold a frame several swaps old, so the blit
//     covers the ACCUMULATED damage for its buffer age (see
//     History below), and falls back to fullscreen whenever the
//     age is unknown or older than the recorded history.
//     eglSwapBuffersWithDamage is only a hint about which region
//     changed — it never guarantees the back buffer outside the
//     rect holds the previous frame, so it must never arm a
//     partial blit by itself (Mac cursor-trail/alternation bug,
//     2026-12-14: age 2-3 buffers kept frame N-2/N-3 pixels
//     outside the rect; the GF65's fast release gave age 1 and
//     was accidentally correct).
//
// This namespace is header-only and GL-free so the unit test
// (test-damage-present.cc) drives the exact code the presenter and
// the CPU painter path share.
namespace damage {

// Conservative expansion around every changed op's bounds: covers
// the ~1.5px SDF AA fringe, the 2px focus ring the renderer emits
// OUTSIDE a focused box (already its own ops, but cheap to cover),
// glyph bearing overhang, and glow/shadow spill from any future op
// that paints past its box. 16px keeps a dock tile's damage local
// while staying well clear of every effect the painters produce.
constexpr int kEffectPadPx = 16;
// Damage past this share of the surface presents as a full frame.
constexpr int kFullAreaPercent = 60;

struct Rect {
  int x = 0, y = 0, w = 0, h = 0;
  bool empty() const { return w <= 0 || h <= 0; }
  int x1() const { return x + w; }
  int y1() const { return y + h; }
  long long area() const { return empty() ? 0 : (long long)w * h; }
  bool operator==(const Rect& o) const {
    return x == o.x && y == o.y && w == o.w && h == o.h;
  }
  bool operator!=(const Rect& o) const { return !(*this == o); }
};

inline Rect clipRect(Rect r, int width, int height) {
  int x0 = std::max(0, r.x), y0 = std::max(0, r.y);
  int x1 = std::min(width, r.x1()), y1 = std::min(height, r.y1());
  if (x1 <= x0 || y1 <= y0)
    return Rect{};
  return Rect{x0, y0, x1 - x0, y1 - y0};
}

inline Rect unionRect(Rect a, Rect b) {
  if (a.empty())
    return b;
  if (b.empty())
    return a;
  int x0 = std::min(a.x, b.x), y0 = std::min(a.y, b.y);
  int x1 = std::max(a.x1(), b.x1()), y1 = std::max(a.y1(), b.y1());
  return Rect{x0, y0, x1 - x0, y1 - y0};
}

inline Rect expandRect(Rect r, int pad) {
  if (r.empty() || pad <= 0)
    return r;
  return Rect{r.x - pad, r.y - pad, r.w + 2 * pad, r.h + 2 * pad};
}

inline bool intersects(Rect a, Rect b) {
  return !a.empty() && !b.empty() && a.x < b.x1() && b.x < a.x1() &&
         a.y < b.y1() && b.y < a.y1();
}

inline bool isLive(DrawOp::Kind kind) {
  return kind == DrawOp::Kind::LiveImage ||
         kind == DrawOp::Kind::LiveVideoImage ||
         kind == DrawOp::Kind::MapFrame ||
         kind == DrawOp::Kind::WebFrame ||
         kind == DrawOp::Kind::GameFrame;
}

inline bool isClip(DrawOp::Kind kind) {
  return kind == DrawOp::Kind::PushClip ||
         kind == DrawOp::Kind::PopClip;
}

// The pixels an op can touch, expanded by `pad`. Text height takes
// the wrapped line count into account (the box height can be one
// line while the text paints several); text width is the box width
// (glyph overhang rides the pad). PopClip paints nothing.
inline Rect opBounds(const DrawOp& op, int pad) {
  if (op.kind == DrawOp::Kind::PopClip)
    return Rect{};
  float h = op.h;
  if (op.kind == DrawOp::Kind::Text) {
    float lineH = op.lineHeight > 0 ? op.lineHeight : op.fontSize * 1.25f;
    int lines = 1;
    for (char c : op.text)
      if (c == '\n')
        lines++;
    h = std::max(h, lineH * (float)lines);
  }
  // Transformed bounds: the op paints where its affine lands it.
  float bx, by, bw, bh;
  op.transform.bounds(op.x, op.y, op.w, h, bx, by, bw, bh);
  Rect r{(int)std::floor(bx), (int)std::floor(by),
         (int)std::ceil(bx + bw) - (int)std::floor(bx),
         (int)std::ceil(by + bh) - (int)std::floor(by)};
  if (r.w <= 0 || r.h <= 0)
    return Rect{};
  return expandRect(r, pad);
}

// Exact op equality: every field that can change a pixel. nodeId is
// hit-testing only and deliberately excluded — a re-tagged pressable
// paints identically.
inline bool opsEqual(const DrawOp& a, const DrawOp& b) {
  if (a.kind != b.kind || a.x != b.x || a.y != b.y || a.w != b.w ||
      a.h != b.h || a.color != b.color || a.radius != b.radius ||
      a.radii[0] != b.radii[0] || a.radii[1] != b.radii[1] ||
      a.radii[2] != b.radii[2] || a.radii[3] != b.radii[3] ||
      a.strokeWidth != b.strokeWidth || a.strokeColor != b.strokeColor ||
      a.gradientAngleDeg != b.gradientAngleDeg || a.text != b.text ||
      a.fontSize != b.fontSize || a.fontBold != b.fontBold ||
      a.fontItalic != b.fontItalic ||
      a.lineHeight != b.lineHeight ||
      a.letterSpacing != b.letterSpacing || a.fontMono != b.fontMono ||
      a.fontFamily != b.fontFamily || a.align != b.align ||
      a.asset != b.asset || a.cover != b.cover ||
      a.blurRadius != b.blurRadius || a.hasImageTint != b.hasImageTint ||
      a.imageTint != b.imageTint || a.imageBlurRadius != b.imageBlurRadius ||
      a.opacity != b.opacity ||
      !(a.transform == b.transform))
    return false;
  if (a.gradientStops.size() != b.gradientStops.size())
    return false;
  for (size_t i = 0; i < a.gradientStops.size(); i++) {
    if (a.gradientStops[i].color != b.gradientStops[i].color ||
        a.gradientStops[i].position != b.gradientStops[i].position)
      return false;
  }
  return true;
}

inline bool opValid(const DrawOp& op) {
  return std::isfinite(op.x) && std::isfinite(op.y) &&
         std::isfinite(op.w) && std::isfinite(op.h) &&
         std::isfinite(op.radius) && std::isfinite(op.fontSize) &&
         std::isfinite(op.lineHeight) && op.w >= 0 && op.h >= 0 &&
         std::isfinite(op.opacity) && std::isfinite(op.transform.a) &&
         std::isfinite(op.transform.b) && std::isfinite(op.transform.c) &&
         std::isfinite(op.transform.d) && std::isfinite(op.transform.tx) &&
         std::isfinite(op.transform.ty);
}

enum class FullReason {
  None,
  NoPrevious,   // first frame / after invalidation (resize, remap…)
  Background,   // bg colour changed (theme/wallpaper base)
  ClipChange,   // a clip op changed — anything under it may differ
  InvalidOp,    // non-finite / negative-size op — never guess
  AreaThreshold, // damage too big to be worth limiting
  Forced,       // caller demanded a full frame
};

inline const char* reasonName(FullReason r) {
  switch (r) {
    case FullReason::None: return "partial";
    case FullReason::NoPrevious: return "no-previous";
    case FullReason::Background: return "background";
    case FullReason::ClipChange: return "clip-change";
    case FullReason::InvalidOp: return "invalid-op";
    case FullReason::AreaThreshold: return "area-threshold";
    case FullReason::Forced: return "forced";
  }
  return "?";
}

struct Result {
  Rect rect; // clipped to the surface; the whole surface when full
  bool full = false;
  FullReason reason = FullReason::None;
  int changedOps = 0;
  bool empty() const { return !full && rect.empty(); }
};

// Diff `ops`/`bg` against the previously presented frame and return
// the damage. `hasPrev` false (or forceFull) is always full. An
// empty result means the frame is pixel-identical to the previous
// one and the present may be skipped entirely.
inline Result compute(const std::vector<DrawOp>& prevOps, bool hasPrev,
                      uint32_t prevBg, const std::vector<DrawOp>& ops,
                      uint32_t bg, int width, int height,
                      bool forceFull) {
  Result out;
  Rect surface{0, 0, width, height};
  auto full = [&](FullReason reason) {
    out.rect = surface;
    out.full = true;
    out.reason = reason;
    return out;
  };
  if (width <= 0 || height <= 0)
    return full(FullReason::InvalidOp);
  if (forceFull)
    return full(FullReason::Forced);
  if (!hasPrev)
    return full(FullReason::NoPrevious);
  if (bg != prevBg)
    return full(FullReason::Background);
  Rect dirty;
  size_t n = std::max(prevOps.size(), ops.size());
  for (size_t i = 0; i < n; i++) {
    const DrawOp* prev = i < prevOps.size() ? &prevOps[i] : nullptr;
    const DrawOp* next = i < ops.size() ? &ops[i] : nullptr;
    if ((prev && !opValid(*prev)) || (next && !opValid(*next)))
      return full(FullReason::InvalidOp);
    bool changed = !prev || !next || !opsEqual(*prev, *next);
    if (changed) {
      out.changedOps++;
      // A changed clip can alter every pixel under it, not just
      // its own bounds — never limit damage across a clip change.
      if ((prev && isClip(prev->kind)) || (next && isClip(next->kind)))
        return full(FullReason::ClipChange);
      if (prev)
        dirty = unionRect(dirty, opBounds(*prev, kEffectPadPx));
      if (next)
        dirty = unionRect(dirty, opBounds(*next, kEffectPadPx));
    } else if (next && isLive(next->kind)) {
      // Same op, new frame content underneath it.
      dirty = unionRect(dirty, opBounds(*next, kEffectPadPx));
    }
  }
  // BackdropBlur is a readback op: it samples the frame painted
  // BEFORE it, out to its kernel reach past its own rect. In a
  // partial present only the damage rect is cleared/replayed, so
  // taps reaching outside it would sample the retained FINAL
  // frame — foreground icons painted after the blur — and smear
  // their colour into the glass around the damage edge (the
  // dock-hover ghost band, 2026-12-20 "jumbled icons"). Union
  // the damage with every blur op it touches, expanded by the
  // kernel reach (CPU painter: 3 box passes of blurRadius; GPU
  // reach is smaller, this bound covers both), so everything
  // within tap reach is cleared and replayed as true backdrop.
  // Repeat: the grown rect may touch another blur op.
  if (!dirty.empty()) {
    bool grew = true;
    while (grew) {
      grew = false;
      for (const std::vector<DrawOp>* frame : {&prevOps, &ops}) {
        for (const DrawOp& op : *frame) {
          if (op.kind != DrawOp::Kind::BackdropBlur)
            continue;
          if (!intersects(opBounds(op, 0), dirty))
            continue;
          int reach = (int)std::ceil(3.0f * op.blurRadius) + 2;
          Rect grownRect = unionRect(dirty, opBounds(op, reach));
          if (grownRect != dirty) {
            dirty = grownRect;
            grew = true;
          }
        }
      }
    }
  }
  out.rect = clipRect(dirty, width, height);
  if (!out.rect.empty() &&
      out.rect.area() * 100 > surface.area() * kFullAreaPercent)
    return full(FullReason::AreaThreshold);
  return out;
}

// Should this op be replayed into the damage rect? Clip ops always
// replay (the clip stack must be reconstructed exactly); every
// other op replays when its expanded bounds reach the damage —
// an op that only spills into the damage via its AA/glow fringe
// still has to repaint that fringe.
inline bool opIntersectsDamage(const DrawOp& op, Rect dirty) {
  if (isClip(op.kind))
    return true;
  return intersects(opBounds(op, kEffectPadPx), dirty);
}

// ------------------------------------------------------------------
// Accumulated damage for the EGL back buffer (buffer-age ring).
//
// EGL_EXT_buffer_age reports how many presented frames ago the
// current back buffer's contents were drawn: age 1 = the previous
// frame, age 2 = the frame before that, and so on; age 0 (or no
// extension / a failed query) = contents undefined. To turn a
// back buffer holding frame N-age into frame N, the blit must
// repaint every pixel that changed in between — the union of the
// last `age` frame-to-frame damage rects (the current frame's
// damage plus the previous age-1 recorded ones). Anything less
// leaves stale pixels from the old frame standing outside the
// rect: alternating blank/content windows and a cursor trail
// that accumulates per rotating buffer.
//
// History is a fixed ring of the most recent swapped frames'
// damage rects. The plan is partial only when the age is known
// and the ring still holds every rect the union needs; unknown
// age, age 0, an age older than the ring, or an accumulated rect
// past the area threshold all plan a fullscreen blit from the
// retained FBO (the op replay into the FBO stays damage-limited
// either way — that is the expensive part the damage path saves).
// Invalidation (resize, remap, detach, context loss) clears the
// ring: rects from another size/surface say nothing about this
// back buffer.
constexpr int kDamageHistoryCapacity = 8;

struct BlitPlan {
  Rect rect;        // region of the retained FBO to blit
  bool partial = false; // false = fullscreen blit (rect = surface)
};

class History {
 public:
  void clear() {
    count_ = 0;
    next_ = 0;
  }
  int size() const { return count_; }

  // Record one swapped frame's damage rect (already clipped to
  // the surface; a full frame records the whole surface).
  void record(Rect r) {
    ring_[next_] = r;
    next_ = (next_ + 1) % kDamageHistoryCapacity;
    if (count_ < kDamageHistoryCapacity)
      count_++;
  }

  // Plan the blit for a frame whose own damage is `current`,
  // into a back buffer of the given age (<= 0 = unknown).
  BlitPlan plan(Rect current, int age, int width, int height) const {
    Rect surface{0, 0, width, height};
    if (width <= 0 || height <= 0 || current.empty())
      return BlitPlan{surface, false};
    // Age k needs the previous k-1 rects; without them the union
    // would miss a frame's changes — fullscreen, never guess.
    if (age < 1 || age - 1 > count_)
      return BlitPlan{surface, false};
    Rect accumulated = current;
    for (int i = 1; i < age; i++) {
      int idx = (next_ - i + kDamageHistoryCapacity) %
                kDamageHistoryCapacity;
      accumulated = unionRect(accumulated, ring_[idx]);
    }
    accumulated = clipRect(accumulated, width, height);
    if (accumulated.empty() || accumulated == surface ||
        accumulated.area() * 100 > surface.area() * kFullAreaPercent)
      return BlitPlan{surface, false};
    return BlitPlan{accumulated, true};
  }

 private:
  Rect ring_[kDamageHistoryCapacity];
  int count_ = 0; // valid entries, capped at capacity
  int next_ = 0;  // next write slot; most recent is next_-1
};

} // namespace damage

class GenesisPresenter {
 public:
  GenesisPresenter();
  ~GenesisPresenter();

  GenesisPresenter(const GenesisPresenter&) = delete;
  GenesisPresenter& operator=(const GenesisPresenter&) = delete;

  // Create the EGL context + window surface on the given wl_surface.
  // Logs the EGL renderer string on success, the failing step on
  // failure. False = unavailable; the caller falls back to the CPU
  // painter and must not call present().
  bool init(wl_display* display, wl_surface* surface, int width,
            int height);
  bool ok() const { return ok_; }
  // Resize the EGL window surface + viewport (Wayland resize/remap).
  void resize(int width, int height);
  // Destroy the EGL surface/context (Wayland remap destroys the
  // wl_surface; a later present re-inits on the new one).
  void shutdown();

  // Render one frame, damage-limited: diff against the previous
  // frame (see the damage namespace above), scissor-clear and
  // replay only the dirty region of the retained linear FBO, blit
  // and damage only that region where the platform allows, then
  // swap. A pixel-identical frame skips GL and the swap entirely
  // (lastPresentSkipped()). Any doubt presents a full frame.
  // Returns false if the GL context is lost — the caller must fall
  // back to the CPU painter permanently.
  bool present(const std::vector<DrawOp>& ops, uint32_t bg,
               Painter& textSource);
  // The retained frame can no longer be trusted (surface detached,
  // remapped, resized, overlay hidden/shown): the next present is
  // a full frame even if the ops are unchanged. Without this an
  // identical-ops present after a detach would skip the swap and
  // the surface would stay buffer-less.
  void invalidateDamage();
  // Damage of the most recent present (for the caller's logging /
  // frame-callback pacing) and whether it was skipped as identical.
  const damage::Result& lastDamage() const { return lastDamage_; }
  bool lastPresentSkipped() const { return lastPresentSkipped_; }
  // Evaluate the fps sample window from the host main-loop tick.
  // The window's time bound is otherwise checked only inside
  // present(), and the shell presents on state changes only — on an
  // idle desktop the first present is also the last, so the window
  // never closes and the GENESIS fps sample never logs (M12 attempt
  // 2, 2026-11-14: first present + desktop paints, no fps sample in
  // 300 s). Evaluating here makes the time bound real: the sample
  // logs ~30 s after the first present even when nothing else
  // presents. The value stays honest — on an idle desktop it reads
  // ~0 fps, which is the truth for an event-driven presenter.
  void maybeLogFps();

  const std::string& renderer() const { return renderer_; }
  long long presents() const { return presents_; }
  // Rolling frames-per-second over the last sample window (10
  // presents, or 30 s — whichever comes first). Only meaningful on
  // hardware — under TCG/llvmpipe it is a liveness signal, never a bar.
  double fps() const { return fps_; }

 private:
  bool initGl();
  // L2 gamma target: compile the blit program + allocate the linear
  // offscreen FBO (init), rebuild the FBO texture at a new size
  // (resize), tear the target down (shutdown). allocGammaTarget
  // returns false when the target cannot be built (extension/format
  // missing, incomplete FBO) and clears gammaFboOk_ itself.
  bool initGammaTarget();
  bool allocGammaTarget();
  void destroyGammaTarget();
  // Log the fps sample for the current window and start a fresh one.
  void logFpsSample(long long now);
  // Upload one glyph bitmap into its atlas; returns its UV rect, or
  // false when the atlas is full (the caller clears it and retries
  // once). `color` reports which atlas the glyph landed in: a color
  // emoji glyph (Painter::GlyphBitmap::isColor — the bitmap is
  // width*height*4 BGRA bytes) goes to the RGBA atlas, swizzled to
  // RGBA on upload; a monochrome glyph goes to the coverage atlas.
  // The caller draws color glyphs through the mode-1 (untinted RGBA)
  // shader path and monochrome glyphs through mode 0 (tinted
  // coverage) — uploading BGRA bytes as GL_ALPHA coverage would
  // render the emoji as a tinted silhouette.
  // `family` names the registered face the glyph comes from (an
  // icon font such as "ionicons"); "" is the system faces. It is
  // part of the cache identity: the same codepoint in different
  // families is a different glyph, and dropping it here is what
  // blanked the Tokrah tab-bar icons — a PUA codepoint with no
  // family resolves to the painter's empty glyph, never tofu.
  bool atlasGlyph(uint32_t cp, float size, bool bold, bool mono,
                  const std::string& family, int phase, bool italic,
                  Painter& textSource, float& u0, float& v0, float& u1,
                  float& v1, int& w, int& h, int& bitmapLeft,
                  int& bitmapTop, int& advance26, bool& color,
                  bool& lcd);
  void clearAtlas();
  // GL texture for an image path (uploads on first use,
  // revalidates mtime/size on a cache hit — see ImageTex).
  uint32_t imageTexture(const std::string& path, Painter& textSource,
                        int& w, int& h);
  void clearImageTextures();
  void drawQuad(float x0, float y0, float x1, float y1, float u0, float v0,
                float u1, float v1);
  void applyClip();
  // One live-frame quad (camera / video / map): re-uploads the
  // frame into the shared live texture and draws it into the op's
  // box with the tex shader's rounded-rect mask. The frame changes
  // between presents, so it never goes through the path-keyed
  // image cache; re-uploading right before each quad means several
  // live ops in one present each show their own frame.
  void drawLiveQuad(const DrawOp& op, const Painter::ImagePixels* img,
                    const float* proj);

  bool ok_ = false;
  wl_display* display_ = nullptr;
  wl_surface* surface_ = nullptr;
  int width_ = 0, height_ = 0;
  std::string renderer_;

  // EGL/GL handles are void* so this header needs no EGL headers —
  // the .cc includes them only under SEVYN_HAVE_EGL.
  void* eglDisplay_ = nullptr;
  void* eglSurface_ = nullptr;
  void* eglContext_ = nullptr;
  void* eglWindow_ = nullptr;
  uint32_t progRect_ = 0;
  uint32_t progTex_ = 0;
  uint32_t vbo_ = 0;
  // Uniform/attribute locations, -1 until the programs compile.
  int rectProj_ = -1, rectColor_ = -1, rectRect_ = -1, rectRadius_ = -1;
  int rectStrokeWidth_ = -1, rectStrokeColor_ = -1;
  int rectPos_ = -1;
  // Linear-gradient rect fill (backgroundImage / expo-linear-
  // gradient): stop count (0 = solid u_color), axis (dir x/y +
  // gradient-line length), stop colours and positions — the fixed
  // kMaxGradientStops arrays the DrawOp contract resolves to.
  int rectGradCount_ = -1, rectGradAxis_ = -1, rectGradRadial_ = -1;
  int rectGradStops_ = -1, rectGradPos_ = -1;
  int texProj_ = -1, texTint_ = -1, texMode_ = -1;
  int texRect_ = -1, texRadius_ = -1;
  int texBlurStep_ = -1;
  int texBlurBias_ = -1, texBlurTexSize_ = -1, texBlurCopy_ = -1;
  // GL_OES_texture_npot present: NPOT textures may carry mip
  // chains (the backdrop-blur copy is exact-size then; without
  // it the copy texture is padded to the next power of two).
  bool npotOk_ = false;
  int texImageTint_ = -1, texImageTintOn_ = -1;
  uint32_t blurTex_ = 0;
  // Allocated size of blurTex_ (sized to the backdrop copy, POT
  // padded without NPOT support); 0 = not allocated yet. The
  // shader maps screen px into it via u_blur_copy/u_blur_tex_size
  // (see present() BackdropBlur).
  int blurTexW_ = 0, blurTexH_ = 0;
  // Rounded-clip uniforms (both programs): up to kMaxRoundedClips
  // rounded clips as SDF coverage; square clips ride the scissor.
  static constexpr int kMaxRoundedClips = 8;
  int rectClipRect_ = -1, rectClipRadius_ = -1, rectClipCount_ = -1;
  int texClipRect_ = -1, texClipRadius_ = -1, texClipCount_ = -1;
  int texPos_ = -1, texUv_ = -1;
  int rectLinear_ = -1, texLinear_ = -1;
  // Opacity/transform: vertex-shader affine (u_affine/u_affine_t,
  // identity for the blit) + tex u_opacity (blur taps sample the
  // backdrop in screen space via v_screen).
  int rectAffine_ = -1, rectAffineT_ = -1;
  int texAffine_ = -1, texAffineT_ = -1;
  int blitAffine_ = -1, blitAffineT_ = -1;
  int texOpacity_ = -1;
  // L2 gamma: linear-light offscreen target + encode blit. Text (and
  // rects/images) blend in linear light in the FBO, then one blit
  // encodes the frame back to sRGB for the window surface — the only
  // way to blend gamma-correctly in ES 2.0, where the fragment
  // shader cannot read the destination pixel and no sRGB framebuffer
  // exists. When the target cannot be built, gammaFboOk_ stays false
  // and present() uses the legacy direct path (u_linear = 0).
  uint32_t progBlit_ = 0;
  int blitProj_ = -1, blitTex_ = -1;
  int blitPos_ = -1, blitUv_ = -1;
  uint32_t gammaFbo_ = 0, gammaTex_ = 0;
  bool gammaFboOk_ = false;
  bool gammaFboHalfFloat_ = false;

  // Glyph atlases. One texture cannot hold both formats, so the
  // two pack independently and the entry records which atlas holds
  // the glyph: the coverage atlas (GL_RGB, one texel per subpixel
  // column — L3) for monochrome glyphs, and the color atlas
  // (GL_RGBA) for color emoji glyphs, whose BGRA bitmap is swizzled
  // to RGBA on upload.
  static constexpr int kAtlasSize = 1024;
  uint32_t atlasTex_ = 0;
  int atlasX_ = 0, atlasY_ = 0, atlasRowH_ = 0;
  uint32_t atlasColorTex_ = 0;
  int atlasColorX_ = 0, atlasColorY_ = 0, atlasColorRowH_ = 0;
  struct AtlasEntry {
    float u0, v0, u1, v1;
    int w, h, bitmapLeft, bitmapTop, advance26;
    bool color = false;
    // True when the atlas holds per-channel LCD coverage (L3): w
    // is the pixel width and each texel is one subpixel column
    // (R,G,B = the three subpixel coverages of that pixel).
    bool lcd = false;
    // The registered family the glyph was rasterized from ("" =
    // the system faces). Part of the cache identity alongside the
    // key below: the same codepoint in "ionicons" and in "material"
    // is two different glyphs and must never share an entry.
    std::string family;
  };
  // Key: (bold << 56) | (mono << 57) | (phase << 58) |
  // (ceil(size) << 32) | codepoint — same key shape as
  // Painter::glyphFor, so the two caches agree. The family is NOT
  // folded into the key: it is matched on the entry
  // (AtlasEntry::family) so no hash collision can alias two
  // families' glyphs.
  std::vector<std::pair<uint64_t, AtlasEntry>> atlas_;
  // Image textures, keyed by absolute path. The mtime/size let
  // imageTexture revalidate (mirroring Painter::CachedImage): a
  // file rewritten under the same path — the emulator's rotating
  // frame PNGs, a remote re-fetch — must upload the new pixels,
  // not serve the first texture cached for that path forever.
  struct ImageTex {
    std::string path;
    uint32_t tex = 0;
    int w = 0, h = 0;
    long long mtimeSec = 0;
    long long mtimeNsec = 0;
    long long size = 0;
  };
  std::vector<ImageTex> images_;
  // Live frame texture (camera/video/map/web): one dedicated
  // texture. Storage is allocated once per size — glTexImage2D
  // reallocates on every call, and doing that per present was a
  // full-frame GPU realloc + upload even for a still page (the
  // Browser lag). Same-size frames upload with glTexSubImage2D,
  // and a frame whose staging pointer is unchanged since the
  // last upload (the painter double-buffers staging, so pointer
  // equality means the identical cached frame) skips the upload
  // entirely. 0 = not created yet; deleted in shutdown().
  uint32_t liveTex_ = 0;
  int liveTexW_ = 0;
  int liveTexH_ = 0;
  const uint8_t* liveTexSrc_ = nullptr;
  uint64_t liveTexSeq_ = 0;

  // Clip stack (surface pixels, y-down). The scissor is the
  // intersection of every entry's rect; entries with radius > 0
  // additionally cut their corners via the shader SDF. The stack
  // is kept whole so rounded corners survive nesting (a rounded
  // card inside a ScrollView).
  struct Clip {
    float x, y, w, h; // layout rect (shader SDF, layout space)
    float radius = 0;
    float radii[4] = {-1, -1, -1, -1}; // per-corner, -1 = radius
    float sx, sy, sw, sh; // screen bounds (scissor)
  };
  std::vector<Clip> clips_;

  long long presents_ = 0;
  long long fpsWindowStartMs_ = 0;
  long long fpsWindowPresents_ = 0;
  double fps_ = 0;
  bool fpsLogged_ = false;

  // Damage-limited present state. prevOps_/prevBg_ are the last
  // frame actually swapped; retainedValid_ says the gamma FBO
  // still holds that frame pixel-for-pixel (only then may a
  // partial present scissor-clear/replay into it — the legacy
  // direct path has no retained surface, so it always redraws
  // whole and only the wl_surface damage is limited).
  // damageClip_ is the active damage scissor applyClip() must
  // intersect every clip with, so a replayed op can never paint
  // (or double-blend a translucent fringe) outside the dirty rect.
  std::vector<DrawOp> prevOps_;
  uint32_t prevBg_ = 0;
  bool hasPrev_ = false;
  bool retainedValid_ = false;
  bool forceFullNext_ = true;
  damage::Rect damageClip_;
  bool damageClipActive_ = false;
  damage::Result lastDamage_;
  bool lastPresentSkipped_ = false;
  // Partial-blit capability, probed at init. Buffer-age
  // (EGL_EXT_buffer_age) is the ONLY thing that may arm a partial
  // gamma blit: it says which presented frame the back buffer
  // still holds, and damageHistory_ turns that age into the
  // accumulated rect that must be repainted (damage::History).
  // Swap-with-damage (EGL_KHR/EXT_swap_buffers_with_damage) is
  // used only to TELL the driver the blitted region once a
  // partial blit is already proven safe by age — as a hint it
  // guarantees nothing about the pixels outside the rect, and
  // arming a partial blit on it alone was the Mac trail bug.
  // Unknown age (no extension, query failure, age 0) or an age
  // older than the ring keeps the blit fullscreen from the
  // retained FBO; the op replay — the expensive part — is still
  // damage-limited, and the wl_surface damage still tells the
  // compositor the truth.
  void* swapWithDamageFn_ = nullptr;
  void* bufferAgeFn_ = nullptr;
  damage::History damageHistory_;
  // Bounded damage/frame-timing logging: aggregates since the
  // last log line, emitted at most every 5 s while frames flow.
  // The age histogram (0/1/2/3/4+/unknown) and partial-vs-full
  // blit counts are what prove on device which swapchain depth a
  // machine actually runs (GF65 age 1 vs Mac age 2-3).
  long long damageLogLastMs_ = 0;
  long long statPartial_ = 0, statFull_ = 0, statSkipped_ = 0;
  long long statDamageArea_ = 0, statPresentMs_ = 0, statFrames_ = 0;
  long long statAge0_ = 0, statAge1_ = 0, statAge2_ = 0;
  long long statAge3_ = 0, statAge4Plus_ = 0, statAgeUnknown_ = 0;
  long long statBlitPartial_ = 0, statBlitFull_ = 0;
};

} // namespace sevyn
