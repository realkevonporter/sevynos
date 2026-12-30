// SevynOS v2 M2 — CPU raster painter for the RN host.
//
// Paints a flat draw-op list into a shared-memory ARGB8888 buffer that
// the Wayland client attaches to the shell surface. CPU only, by design
// (same as M1's pixman compositor); no GL in v1.
#pragma once

#include <memory>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include "../../camera/camera-frame.h"
#include "common.h"
#include "font-registry.h"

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

  // Load the bundle's fonts (assets/fonts/*.ttf in the bundle's dir)
  // into the shared registry, so text naming those families renders
  // from them. A no-op when the dir has no fonts (most bundles).
  // Called by the host once per bundle, before it evaluates — the
  // Wayland painters (both buffers) and the Fabric TextLayoutManager's
  // measurement painter each load the same dir, so measure and paint
  // agree on every family.
  void loadBundledFonts(const std::string& bundleDir);
  // Runtime registration (real expo-font): load `path` and register
  // under `family`; hasFont is host-truthful isLoaded.
  bool loadFontAs(const std::string& path, const std::string& family);
  bool hasFont(const std::string& family) const;
  // Faces in the registry (emoji face included when loaded).
  size_t registeredFontCount() const {
    return registry_ ? registry_->count() : 0;
  }

  // Fill the whole buffer with a background colour, reset the clip stack.
  void beginFrame(uint32_t bg);
  // Execute a draw-op list (see common.h).
  void paint(const std::vector<DrawOp>& ops);

  // FreeType text metrics: width of a UTF-8 string at the given size,
  // wrapping at maxWidth (<= 0 means no wrap). Height is the line height
  // for one line (or the wrapped height when wrapping). tracking is
  // added to every glyph's advance (SF tracking); mono selects the
  // monospaced face. family names a registered face (see
  // FontRegistry::find — e.g. "Ionicons"); empty means the system
  // faces. lineHeight (px, 0 = the legacy 1.25 x size) is
  // the per-line height used for wrapping and drawing.
  float measureTextWidth(const std::string& text, float size, bool bold,
                         float tracking = 0, bool mono = false,
                         const std::string& family = "");
  float measureTextHeight(const std::string& text, float size, bool bold,
                          float maxWidth, float lineHeight = 0,
                          float tracking = 0, bool mono = false,
                          const std::string& family = "");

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
    const uint8_t* bitmap = nullptr; // width*height coverage bytes,
                                     // or width*height*4 BGRA bytes
                                     // when isColor is set. For an LCD
                                     // glyph (isLcd) the bitmap holds
                                     // width(= 3*pixelWidth)*height
                                     // bytes, one per subpixel channel
                                     // (R,G,B per pixel column).
    // True when bitmap holds BGRA color bytes (an emoji glyph).
    // Callers that tint coverage (the Genesis presenter atlas) must
    // branch on this — treating BGRA bytes as coverage renders a
    // tinted silhouette. The CPU drawText path handles color glyphs
    // itself.
    bool isColor = false;
    // True when bitmap holds per-channel LCD coverage (L3): width is
    // 3*pixelWidth bytes per row, one byte per subpixel channel.
    // Callers must use pixelWidth (not width) for the glyph's pixel
    // extent and blend each channel separately — treating the bytes
    // as grayscale renders the glyph 3x too wide.
    bool isLcd = false;
    int pixelWidth = 0; // glyph width in pixels (width/3 when isLcd)
    // Fractional advance in 26.6 fixed point (advance.x +
    // lsb_delta - rsb_delta, L3): inter-glyph spacing accumulates
    // fractionally instead of quantizing to whole pixels. advance
    // (above) is advance26 >> 6, kept for integer callers.
    int advance26 = 0;
  };
  const GlyphBitmap* glyphBitmap(uint32_t cp, float size, bool bold,
                                 bool mono = false,
                                 const std::string& family = "",
                                 int phase = 0, bool italic = false);
  struct ImagePixels {
    int w = 0, h = 0;
    const uint8_t* rgba = nullptr; // w*h*4 straight-alpha RGBA bytes
    // Live surfaces only: the frame sequence this staging buffer
    // holds (0 for static images). Lets the presenter skip
    // re-uploading the identical frame without trusting pointer
    // equality alone (a freed staging buffer can be realloc'd at
    // the same address with different pixels).
    uint64_t seq = 0;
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
  // Live video frames (videod shared-memory framebuffers, same
  // 64-byte header + RGBA layout as the camera frame, magic
  // SEVYNVID — see v2/video/video-frame.h): one surface per SHM
  // name, at most 4. liveVideoSeq(name) / liveVideoPixels(name)
  // mirror the camera pair for the named segment; an unknown name
  // (anything but /sevyn-video-<id> with id 1..4, or
  // /sevyn-remote-video) returns 0 / nullptr and opens nothing.
  // liveVideoSeqs() reports the current sequence of every video
  // surface opened so far, keyed by SHM name — the Wayland client
  // polls it to re-present when any video frame advances.
  uint64_t liveVideoSeq(const std::string& name);
  const ImagePixels* liveVideoPixels(const std::string& name);
  std::unordered_map<std::string, uint64_t> liveVideoSeqs();
  // Live map frames (Sevyn Maps S4: the MapLibre backend's SHM
  // framebuffers, same 64-byte header + RGBA layout, magic
  // SEVYNMAP — see v2/map/map-frame.h): one surface per SHM name,
  // at most 4. liveMapSeq(name) / liveMapPixels(name) mirror the
  // video pair for the named segment; an unknown name (anything
  // but /sevyn-map-<id> with id 1..4) returns 0 / nullptr and
  // opens nothing. A map frame is static between camera moves, so
  // its surface does not take the video stall path (which would
  // drop the mapping and force a repaint every second on a still
  // map): on a stall it inode-checks the segment instead — same
  // segment, keep painting; replaced segment (MapView remount),
  // adopt the new one. liveMapSeqs() reports the current sequence
  // of every map surface opened so far, keyed by SHM name — the
  // Wayland client polls it to re-present when a map frame
  // advances (camera move, tile load).
  uint64_t liveMapSeq(const std::string& name);
  const ImagePixels* liveMapPixels(const std::string& name);
  std::unordered_map<std::string, uint64_t> liveMapSeqs();
  // Live web frames (Sevyn Browser: the Fabric SevynWebView
  // session's SHM framebuffers, same 64-byte header + RGBA
  // layout, magic SEVYNWEB — see v2/browser-webd/web-frame.h):
  // one surface per SHM name, at most 4. liveWebSeq(name) /
  // liveWebPixels(name) mirror the map pair for the named
  // segment; an unknown name (anything but /sevyn-web-<id> with
  // id 1..4) returns 0 / nullptr and opens nothing. A still page
  // is the normal state, so the surface takes the map's
  // static-frame inode check, not the video stall path; unlike
  // the codec-shaped surfaces its frames may be odd-sized (a
  // browser viewport is whatever Yoga laid out). liveWebSeqs()
  // reports the current sequence of every web surface opened so
  // far, keyed by SHM name — the Wayland client polls it to
  // re-present when a web frame advances (page damage).
  uint64_t liveWebSeq(const std::string& name);
  const ImagePixels* liveWebPixels(const std::string& name);
  std::unordered_map<std::string, uint64_t> liveWebSeqs();
  // Live game frames (engine slice 2: sevyn-gamed's wgpu SHM
  // framebuffers, same 64-byte header + RGBA layout, magic
  // SEVYNGAM — see v2/game/game-frame.h): one surface per SHM
  // name, at most 4. liveGameSeq(name) / liveGamePixels(name)
  // mirror the web pair; an unknown name (anything but
  // /sevyn-game-<id> with id 1..4) returns 0 / nullptr and opens
  // nothing. Frames advance at play rate, so the surface takes
  // the static-frame inode check (a paused game is a still
  // frame, not a stall); dims may be odd (a game viewport is
  // whatever Yoga laid out). liveGameSeqs() reports every game
  // surface opened so far — the Wayland client polls it to
  // re-present when a game frame advances.
  uint64_t liveGameSeq(const std::string& name);
  const ImagePixels* liveGamePixels(const std::string& name);
  std::unordered_map<std::string, uint64_t> liveGameSeqs();

 private:
  void fillRect(float x, float y, float w, float h, uint32_t color,
                float radius);
  // Rect op fill + uniform border ring (per-corner radii).
  void fillRectOp(const DrawOp& op);
  // Linear-gradient rect fill (backgroundImage / expo-linear-
  // gradient): CSS gradient-line geometry — the line runs through
  // the rect centre at gradientAngleDeg (0 = to top, clockwise),
  // length |w*sin| + |h*cos| — with the same SDF corner-radius
  // coverage and gamma-correct blend as fillRect. Stops arrive
  // resolved (see resolveGradientStops in common.h).
  void fillGradientRect(const DrawOp& op);
  // Transformed rect fill: inverse-map each destination pixel in
  // the transformed bounds to layout space, SDF coverage there.
  void fillRectAffine(const DrawOp& op);
  void drawText(const DrawOp& op);
  void drawImage(const DrawOp& op);
  void drawLiveImage(const DrawOp& op);
  void drawLiveVideoImage(const DrawOp& op);
  void drawMapFrame(const DrawOp& op);
  void drawWebFrame(const DrawOp& op);
  void drawGameFrame(const DrawOp& op);
  void drawBackdropBlur(const DrawOp& op);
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
  // Per-channel blend for LCD glyphs (L3): each channel blends with
  // its own subpixel coverage, still gamma-correct per L2 (the color
  // alpha applies to all three channels equally). Same clip/bounds
  // checks as blendPixel.
  void blendPixelLcd(int px, int py, uint32_t color, uint8_t covR,
                     uint8_t covG, uint8_t covB);
  // Source-over blend of one straight-alpha RGB pixel over the
  // destination (same clip/bounds checks as blendPixel). Used by the
  // color-glyph branch of drawText; color glyphs are never tinted
  // with the text color.
  void blendPixelRgba(int px, int py, uint8_t r, uint8_t g, uint8_t b,
                      uint8_t a);

  int width_, height_;
  // Reused backdrop-blur scratch (drawBackdropBlur): allocating
  // two float planes per blur per present churned megabytes at
  // frame rate during dock hover on the CPU path.
  std::vector<float> blurScratchA_, blurScratchB_;
  int shmFd_ = -1;
  uint8_t* pixels_ = nullptr;
  size_t size_ = 0;

  // Clip stack: each entry is {x, y, w, h, radius} in surface
  // pixels. Entries compose by intersection — every entry on the
  // stack must contain the pixel (rounded entries by their SDF,
  // square entries by the plain rect test), so a rounded card
  // inside a ScrollView clips to both shapes. The stack is kept
  // whole (not collapsed to one intersected rect) precisely so
  // rounded corners survive nesting.
  struct Clip {
    float x, y, w, h; // layout-space rect
    float radius = 0;
    float radii[4] = {-1, -1, -1, -1}; // per-corner, -1 = radius
    // Inverse of the clip op's inherited transform: clipCoverage
    // maps each destination pixel back to layout space and tests
    // the rect there, so a translated/scaled/rotated clip cuts
    // exactly (identity = the historical test).
    Affine inverse;
  };
  std::vector<Clip> clips_;
  // Coverage of pixel (px, py) under the whole clip stack, 0..1
  // (1 = fully inside; fractional on a rounded clip's AA edge).
  float clipCoverage(int px, int py) const;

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
  // Shared font registry: owns the optional color emoji face (loaded
  // from its image path in the ctor, overridable for verification:
  // SEVYN_EMOJI_FONT=<path>) and every bundled app font
  // (loadBundledFonts). The emoji face is resolved through the
  // registry, never loaded directly — one font-loading mechanism for
  // emoji and icon fonts. Reset in the dtor before the FreeType
  // library is freed (the registry frees its faces first).
  std::unique_ptr<FontRegistry> registry_;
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
    // Bitmap bytes, row-major. Grayscale glyphs hold width*height
    // coverage bytes; color glyphs (isColor) hold width*height*4
    // BGRA bytes; LCD glyphs (isLcd, L3) hold width*height bytes
    // where width = 3*pixelWidth — one byte per subpixel channel
    // (R,G,B per pixel column), pixelWidth = width/3.
    std::vector<uint8_t> bitmap;
    bool isColor = false; // true when bitmap holds BGRA color bytes
    bool isLcd = false;   // true when bitmap holds LCD subpixel bytes
    int pixelWidth = 0;   // glyph width in pixels (width/3 when isLcd)
    // Fractional advance in 26.6 fixed point (advance.x +
    // lsb_delta - rsb_delta, L3): the pen accumulates this, so
    // inter-glyph spacing stops quantizing to whole pixels. advance
    // (above) is advance26 >> 6.
    int advance26 = 0;
  };
  std::unordered_map<uint64_t, Glyph> glyphCache_;
  // Pixel size last set on each outline face (keyed by FT_Face);
  // FT_Set_Pixel_Sizes runs only when the size changes for that face.
  // 0 means never set. One map serves the DejaVu faces and every
  // registered face, so the icon path sets sizes exactly like text.
  std::unordered_map<void*, float> glyphSizeFaces_;
  // Pixel size last set on the emoji face. For a bitmap (CBDT) face
  // this is the strike size (the registry's emojiStrikePpem_), not
  // the requested size — the strike bitmap is scaled to the requested
  // size in glyphFor. For an outline (COLR) face it tracks the
  // requested size like the other faces.
  float glyphSizeEmoji_ = -1;
  // Rasterized glyph for (codepoint, size, bold, mono, family),
  // loading it on first use. The returned pointer is valid only until
  // the next glyphFor call (a cache insert may rehash); use it
  // immediately. Returns nullptr only when no font is available.
  // phase is the LCD subpixel phase (L3, 0..2 = the pen's fractional
  // position quantized to 1/3 px); the rasterization depends on it,
  // so it is part of the cache key. measureTextWidth callers pass
  // phase 0 — the fractional advance does not depend on phase.
  const Glyph* glyphFor(uint32_t cp, float size, bool bold,
                        bool mono = false,
                        const std::string& family = "", int phase = 0,
                        bool italic = false);
  // Load one glyph from an outline face as a coverage (monochrome)
  // glyph, setting the face's pixel size when it changed. Shared by
  // the DejaVu branch and the registered-family (icon) branch — icon
  // glyphs are monochrome PUA glyphs in the text color, never color.
  // L3: loads the outline, translates it by the LCD phase
  // (phase*64/3 in 26.6 units), then renders FT_RENDER_MODE_LCD —
  // the bitmap is per-channel subpixel coverage, not grayscale.
  // Returns an empty glyph when the load fails.
  Glyph loadCoverageGlyph(void* face, uint32_t cp, float px, int phase,
                          bool italic = false);
  // Load one glyph from the emoji face at the requested pixel size,
  // scaling the strike bitmap when the face is a bitmap (CBDT) face.
  // Returns an empty glyph when the load fails.
  Glyph loadEmojiGlyph(uint32_t cp, float px);

  // Genesis (M12) scratch for the glyphBitmap/imagePixels accessors:
  // filled per call, valid only until the next accessor call.
  mutable GlyphBitmap glyphBitmapScratch_;
  mutable ImagePixels imagePixelsScratch_;

  struct Image {
    int w = 0, h = 0;
    std::vector<uint8_t> rgba; // 4 bytes/px
  };
  // Decoded image cache, keyed by absolute path. The mtime/size let
  // loadImage revalidate: a remote re-fetch (Reload) rewrites the
  // cache file under the same path, and the painter must serve the
  // new bytes, not the stale decode.
  struct CachedImage {
    std::string path;
    std::shared_ptr<Image> image;
    long long mtimeSec = 0;
    long long mtimeNsec = 0;
    long long size = 0;
    long long lastCheckMs = 0;
  };
  // LRU (front = least recent), byte-capped: an unbounded decode
  // cache made long photo/feed scrolls grow memory and the
  // linear lookup + stat per image per paint cost frame time.
  std::vector<CachedImage> imageCache_;
  size_t imageCacheBytes_ = 0;
  std::shared_ptr<Image> loadImage(const std::string& path);

  // Live-frame client: one per SHM segment (camd's camera frame,
  // videod's per-video frames, the calls remote-video frame). The
  // mapping is opened lazily and re-opened if the sequence has not
  // advanced for a while — a daemon restart replaces the segment
  // under the same name, and a mapping to the old (unlinked)
  // segment would otherwise freeze on the last frame forever. The
  // two staging images hold the last good frame and the copy in
  // flight, so a torn read never overwrites the good one; current
  // is -1 until the first good frame.
  struct LiveSurface {
    LiveSurface() = default;
    LiveSurface(std::string name, uint64_t magic, int maxW, int maxH,
                size_t shmSize, bool staticFrame = false,
                bool allowOddDims = false, bool expireStale = false)
        : name(std::move(name)),
          magic(magic),
          maxW(maxW),
          maxH(maxH),
          shmSize(shmSize),
          staticFrame(staticFrame),
          allowOddDims(allowOddDims),
          expireStale(expireStale) {}
    std::string name; // SHM name, e.g. "/sevyn-camera-frame"
    uint64_t magic = 0;
    int maxW = 0, maxH = 0;
    size_t shmSize = 0;
    int fd = -1;
    void* map = nullptr; // cam_frame_header* + pixels
    long long nextRetryMs = 0;
    Image staging[2];
    int current = -1;
    uint64_t seq = 0;      // sequence of the last copied frame
    uint64_t seqSeen = 0;  // sequence last observed (stale check)
    long long lastAdvanceMs = 0;
    // Static-frame surface (map): a still frame is the normal
    // state, not a stall. On the 1 s no-advance check the segment
    // is inode-compared instead of dropped (see liveSurfaceSeq).
    bool staticFrame = false;
    // Odd-sized frames are legal (web): the camera/video/map
    // surfaces keep the even-dimension rule their producers
    // guarantee; a browser viewport has no such guarantee.
    bool allowOddDims = false;
    // Game surfaces: a frame already in the segment at mount is
    // a previous game's/session's (ids are shared, segment has
    // no owner) — never paint it; require seq to advance past
    // the mount baseline. Staging also expires after 2s with no
    // seq advance, so a dead daemon cannot leave a stale frame
    // up forever (2026-12-27 flash->dark). Map/web keep the
    // static-frame behaviour above.
    bool expireStale = false;
    bool mountBaselineSet = false;
    uint64_t mountSeq = 0;
    long long lastSeqAdvanceMs = 0;
    long long lastRequestMs = 0;
    uint64_t lastRequestSeq = 0;
  };
  // The camera is one instance (behaviour unchanged from the old
  // single LiveFrame client: same lazy open, same <=2/s retry,
  // same 1 s stall re-open, same two-staging torn-read guard, same
  // magic SEVYNCAMF, same 1280x720 max).
  LiveSurface liveCamera_{CAM_FRAME_SHM_NAME, CAM_FRAME_MAGIC,
                         CAM_FRAME_MAX_W, CAM_FRAME_MAX_H,
                         CAM_FRAME_SHM_SIZE};
  // Video surfaces, keyed by SHM name (at most 4 — videod serves
  // ids 1..4 plus the calls remote-video segment; a 5th distinct
  // name never opens).
  std::unordered_map<std::string, LiveSurface> liveVideos_;
  // Map surfaces, keyed by SHM name (at most 4 — the backend
  // serves ids 1..4; a 5th distinct name never opens).
  std::unordered_map<std::string, LiveSurface> liveMaps_;
  // Web surfaces, keyed by SHM name (at most 4 — the Fabric
  // SevynWebView sessions serve ids 1..4; a 5th distinct name
  // never opens).
  std::unordered_map<std::string, LiveSurface> liveWebs_;
  // Game surfaces, keyed by SHM name (at most 4 — sevyn-gamed
  // serves ids 1..4; a 5th distinct name never opens).
  std::unordered_map<std::string, LiveSurface> liveGames_;
  mutable ImagePixels liveImageScratch_;
  bool liveSurfaceOpen(LiveSurface& s);
  void liveSurfaceClose(LiveSurface& s);
  uint64_t liveSurfaceSeq(LiveSurface& s);
  const ImagePixels* liveSurfacePixels(LiveSurface& s);
  // Fill liveImageScratch_ from a surface's current staging image
  // (the scratch is shared by the camera and video paths, so it is
  // re-filled on every return, never assumed to still hold this
  // surface's frame).
  const ImagePixels* liveSurfaceScratch(LiveSurface& s);
  // Look up a video surface by SHM name, creating it when the name
  // is a legal video segment and the map has room; nullptr when the
  // name is not a video segment or the map is full (max 4).
  LiveSurface* liveVideoSurface(const std::string& name);
  // Look up a map surface by SHM name, creating it when the name
  // is a legal map segment and the map has room; nullptr when the
  // name is not a map segment or the map is full (max 4).
  LiveSurface* liveMapSurface(const std::string& name);
  // Look up a web surface by SHM name, creating it when the name
  // is a legal web segment and the map has room; nullptr when the
  // name is not a web segment or the map is full (max 4).
  LiveSurface* liveWebSurface(const std::string& name);
  // Look up a game surface by SHM name, creating it when the name
  // is a legal game segment and the map has room; nullptr when
  // the name is not a game segment or the map is full (max 4).
  LiveSurface* liveGameSurface(const std::string& name);
};

} // namespace sevyn
