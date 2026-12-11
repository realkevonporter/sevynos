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

#include <cstdint>
#include <string>
#include <vector>

#include <wayland-client.h>

#include "common.h"
#include "painter.h"

namespace sevyn {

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

  // Render one frame: clear to bg, draw ops, eglSwapBuffers.
  // Returns false if the GL context is lost — the caller must fall
  // back to the CPU painter permanently.
  bool present(const std::vector<DrawOp>& ops, uint32_t bg,
               Painter& textSource);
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
                  const std::string& family, int phase,
                  Painter& textSource, float& u0, float& v0, float& u1,
                  float& v1, int& w, int& h, int& bitmapLeft,
                  int& bitmapTop, int& advance26, bool& color,
                  bool& lcd);
  void clearAtlas();
  // GL texture for an image path (uploads on first use).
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
  int rectPos_ = -1;
  // Linear-gradient rect fill (backgroundImage / expo-linear-
  // gradient): stop count (0 = solid u_color), axis (dir x/y +
  // gradient-line length), stop colours and positions — the fixed
  // kMaxGradientStops arrays the DrawOp contract resolves to.
  int rectGradCount_ = -1, rectGradAxis_ = -1;
  int rectGradStops_ = -1, rectGradPos_ = -1;
  int texProj_ = -1, texTint_ = -1, texMode_ = -1;
  int texRect_ = -1, texRadius_ = -1;
  // Rounded-clip uniforms (both programs): up to kMaxRoundedClips
  // rounded clips as SDF coverage; square clips ride the scissor.
  static constexpr int kMaxRoundedClips = 8;
  int rectClipRect_ = -1, rectClipRadius_ = -1, rectClipCount_ = -1;
  int texClipRect_ = -1, texClipRadius_ = -1, texClipCount_ = -1;
  int texPos_ = -1, texUv_ = -1;
  int rectLinear_ = -1, texLinear_ = -1;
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
  // Image textures, keyed by absolute path.
  struct ImageTex {
    std::string path;
    uint32_t tex = 0;
    int w = 0, h = 0;
  };
  std::vector<ImageTex> images_;
  // Live camera frame texture: one dedicated texture, re-uploaded
  // on every present that draws a live frame (the frame changes, so
  // it must never go through the path-keyed cache above). 0 = not
  // created yet; deleted in shutdown().
  uint32_t liveTex_ = 0;

  // Clip stack (surface pixels, y-down). The scissor is the
  // intersection of every entry's rect; entries with radius > 0
  // additionally cut their corners via the shader SDF. The stack
  // is kept whole so rounded corners survive nesting (a rounded
  // card inside a ScrollView).
  struct Clip {
    float x, y, w, h;
    float radius = 0;
  };
  std::vector<Clip> clips_;

  long long presents_ = 0;
  long long fpsWindowStartMs_ = 0;
  long long fpsWindowPresents_ = 0;
  double fps_ = 0;
  bool fpsLogged_ = false;
};

} // namespace sevyn
