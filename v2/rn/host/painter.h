// SevynOS v2 M2 — CPU raster painter for the RN host.
//
// Paints a flat draw-op list into a shared-memory ARGB8888 buffer that
// the Wayland client attaches to the shell surface. CPU only, by design
// (same as M1's pixman compositor); no GL in v1.
#pragma once

#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

#include "common.h"

namespace sevyn {

class Painter {
 public:
  Painter(int width, int height);
  ~Painter();

  Painter(const Painter&) = delete;
  Painter& operator=(const Painter&) = delete;

  int width() const { return width_; }
  int height() const { return height_; }
  int stride() const { return width_ * 4; }
  // Recreate the SHM backing at a new size (M9 window resize /
  // fullscreen output mode). Fonts survive; the pixel buffer does
  // not — the caller repaints after resizing.
  bool resize(int width, int height);
  // Anonymous SHM fd backing the pixel buffer (memfd).
  int shmFd() const { return shmFd_; }
  uint8_t* pixels() { return pixels_; }

  bool fontReady() const { return fontReady_; }

  // Fill the whole buffer with a background colour, reset the clip stack.
  void beginFrame(uint32_t bg);
  // Execute a draw-op list (see common.h).
  void paint(const std::vector<DrawOp>& ops);

  // FreeType text metrics: width of a UTF-8 string at the given size,
  // wrapping at maxWidth (<= 0 means no wrap). Height is the line height
  // for one line (or the wrapped height when wrapping). tracking is
  // added to every glyph's advance (SF tracking); mono selects the
  // monospaced face. lineHeight (px, 0 = the legacy 1.25 x size) is
  // the per-line height used for wrapping and drawing.
  float measureTextWidth(const std::string& text, float size, bool bold,
                         float tracking = 0, bool mono = false);
  float measureTextHeight(const std::string& text, float size, bool bold,
                          float maxWidth, float lineHeight = 0,
                          float tracking = 0, bool mono = false);

  // Genesis (M12): read-only access to the raster caches for the GPU
  // presenter. The returned pointers are valid only until the next
  // glyphFor/loadImage call for the same key (a cache clear may free
  // them); use immediately, never hold across presents.
  struct GlyphBitmap {
    int advance = 0;
    int bitmapLeft = 0;
    int bitmapTop = 0;
    int width = 0;
    int height = 0;
    const uint8_t* bitmap = nullptr; // width*height coverage bytes
  };
  const GlyphBitmap* glyphBitmap(uint32_t cp, float size, bool bold,
                                 bool mono = false);
  struct ImagePixels {
    int w = 0, h = 0;
    const uint8_t* rgba = nullptr; // w*h*4 straight-alpha RGBA bytes
  };
  const ImagePixels* imagePixels(const std::string& path);

  // Live camera frame (camd shared-memory framebuffer, see
  // v2/camera/camera-frame.h): the sequence number of the latest
  // complete frame (0 = no segment / no frame yet), and the current
  // frame's pixels. liveCameraPixels() copies the frame under the
  // seqlock into a scratch buffer (double-buffered, keyed by
  // sequence) and returns nullptr when no complete frame has ever
  // arrived — the caller draws nothing for that present. The
  // returned pointer is valid only until the next liveCameraPixels()
  // call for a newer frame; use immediately, never hold across
  // presents (same contract as imagePixels()).
  uint64_t liveCameraSeq();
  const ImagePixels* liveCameraPixels();

 private:
  void fillRect(float x, float y, float w, float h, uint32_t color,
                float radius);
  void drawText(const DrawOp& op);
  void drawImage(const DrawOp& op);
  void drawLiveImage(const DrawOp& op);
  // Bilinear blit of an in-memory RGBA buffer into the op's box
  // (premultiplied-alpha interpolation, same as drawImage). Shared
  // by the cached-image path and the live-frame path so the two
  // never drift apart.
  void blitRgba(const uint8_t* rgba, int iw, int ih, const DrawOp& op);
  // Blend one source pixel over the destination (both 0xAARRGGBB in
  // memory order B,G,R,A on little-endian — we store XRGB via SHM
  // format WL_SHM_FORMAT_XRGB8888, so alpha is ignored by the
  // compositor; we pre-multiply coverage into the colour channels).
  void blendPixel(int px, int py, uint32_t color, uint8_t coverage);

  int width_, height_;
  int shmFd_ = -1;
  uint8_t* pixels_ = nullptr;
  size_t size_ = 0;

  // Clip stack: each entry is {x, y, w, h} in surface pixels.
  struct Clip {
    float x, y, w, h;
  };
  std::vector<Clip> clips_;

  void* ftLibrary_ = nullptr; // FT_Library (void* to keep freetype out of the header)
  void* ftFace_ = nullptr;    // FT_Face regular
  void* ftFaceBold_ = nullptr; // FT_Face bold
  // Monospaced system face (SF Mono's stand-in): DejaVu Sans Mono is
  // staged in the image by the same fonts-dejavu-core directory as
  // the proportional face, so loading it costs no new package. Both
  // are optional — when missing, mono text falls back to the
  // proportional face rather than measuring 0 wide.
  void* ftFaceMono_ = nullptr;     // FT_Face monospace regular
  void* ftFaceMonoBold_ = nullptr; // FT_Face monospace bold
  bool fontReady_ = false;

  // Rasterized glyph cache, keyed by (face, pixel size, codepoint).
  // Without it every present re-rasterizes every glyph of every text
  // line (drawText) and re-loads every glyph for measuring
  // (measureTextWidth) — O(total characters) FreeType work per
  // present. That made Terminal typing slow down linearly with
  // scrollback lines under TCG (PR #98: hundreds of ms native per
  // present at 100 lines, seconds under TCG, one present per
  // keystroke), which timed out the M7/M9 QEMU checks. Distinct
  // glyphs are few (ASCII x 4 faces x a handful of sizes), so the
  // cache stays tiny.
  struct Glyph {
    int advance = 0;    // advance.x >> 6, pixels
    int bitmapLeft = 0; // bitmap_left
    int bitmapTop = 0;  // bitmap_top
    int width = 0;      // bitmap.width
    int height = 0;     // bitmap.rows
    std::vector<uint8_t> bitmap; // width*height coverage bytes, row-major
  };
  std::unordered_map<uint64_t, Glyph> glyphCache_;
  // Pixel size last set on each face; FT_Set_Pixel_Sizes runs only
  // when the size changes for that face.
  float glyphSizeRegular_ = -1;
  float glyphSizeBold_ = -1;
  float glyphSizeMono_ = -1;
  float glyphSizeMonoBold_ = -1;
  // Rasterized glyph for (codepoint, size, bold, mono), loading it on
  // first use. The returned pointer is valid only until the next
  // glyphFor call (a cache insert may rehash); use it immediately.
  // Returns nullptr only when no font is available.
  const Glyph* glyphFor(uint32_t cp, float size, bool bold,
                        bool mono = false);

  // Genesis (M12) scratch for the glyphBitmap/imagePixels accessors:
  // filled per call, valid only until the next accessor call.
  mutable GlyphBitmap glyphBitmapScratch_;
  mutable ImagePixels imagePixelsScratch_;

  struct Image {
    int w = 0, h = 0;
    std::vector<uint8_t> rgba; // 4 bytes/px
  };
  // Decoded image cache, keyed by absolute path.
  std::vector<std::pair<std::string, std::shared_ptr<Image>>> imageCache_;
  std::shared_ptr<Image> loadImage(const std::string& path);

  // Live camera frame client (camd SHM segment, see
  // v2/camera/camera-frame.h). The mapping is opened lazily and
  // re-opened if the sequence has not advanced for a while — a camd
  // restart replaces the segment under the same name, and a mapping
  // to the old (unlinked) segment would otherwise freeze on the
  // last frame forever. The two staging images hold the last good
  // frame and the copy in flight, so a torn read never overwrites
  // the good one; liveCurrent_ is -1 until the first good frame.
  struct LiveFrame {
    int fd = -1;
    void* map = nullptr; // cam_frame_header* + pixels
    long long nextRetryMs = 0;
  };
  LiveFrame liveFrame_;
  Image liveImages_[2];
  int liveCurrent_ = -1;
  uint64_t liveSeq_ = 0;      // sequence of the last copied frame
  uint64_t liveSeqSeen_ = 0;  // sequence last observed (stale check)
  long long liveLastAdvanceMs_ = 0;
  mutable ImagePixels liveImageScratch_;
  bool liveCameraOpen();
};

} // namespace sevyn
