// SevynOS v2 M2 — CPU raster painter (see painter.h).
#include "painter.h"

#include <chrono>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#include <ft2build.h>
#include FT_FREETYPE_H
#include <freetype/ftlcdfil.h>
#include <freetype/ftoutln.h>
// B1d: PNG + JPEG decoding lives in image-decode.h (libpng for PNG,
// the vendored stb_image for JPEG) — shared with the RN ImageManager,
// so the painter and the manager never drift apart on what decodes.
#include "image-decode.h"

#include "../../camera/camera-frame.h"
// Video frame segments: the canonical constants live in
// v2/video/video-frame.h (same header videod uses) — one home for
// the segment names, magic and sizes, so the painter and the daemon
// can never drift apart.
#include "../../video/video-frame.h"
// Map frame segments: the canonical constants live in
// v2/map/map-frame.h (same header the MapLibre backend uses).
#include "../../map/map-frame.h"
// Web frame segments: the canonical constants live in
// v2/browser-webd/web-frame.h (same header the Fabric
// SevynWebView session uses).
#include "../../browser-webd/web-frame.h"
// Game frame segments: the canonical constants live in
// v2/game/game-frame.h (same header sevyn-gamed mirrors).
#include "../../game/game-frame.h"

namespace sevyn {

namespace {

// L2 text polish: gamma-correct blending. FreeType coverage is a
// linear quantity, but the framebuffer stores sRGB-encoded bytes, so
// blending coverage in encoded space (the old code) lands
// mid-coverage edge pixels far too dark: a 50%-coverage black-on-
// white edge renders at sRGB 127 instead of the gamma-correct ~187,
// which is the thin/washed half of the choppy look. The fix
// linearizes both sides with the exact sRGB transfer function,
// blends in linear light, and re-encodes. The tables are built once
// on first use; the per-pixel cost is two LUT lookups + a lerp per
// channel. The GPU presenter does the identical math in its shaders
// (linear offscreen target + encode blit), so the two paths stay
// pixel-identical (P8).
float gGammaSrgbToLin[256];
uint8_t gGammaLinToSrgb[4096];
bool gGammaTablesReady = false;

float gammaDecodeByte(int v) {
  float c = (float)v / 255.0f;
  return c <= 0.04045f ? c / 12.92f : powf((c + 0.055f) / 1.055f, 2.4f);
}

uint8_t gammaEncodeLin(float lin) {
  if (lin <= 0.0f)
    return 0;
  if (lin >= 1.0f)
    return 255;
  float c = lin <= 0.0031308f
                ? lin * 12.92f
                : 1.055f * powf(lin, 1.0f / 2.4f) - 0.055f;
  return (uint8_t)lroundf(c * 255.0f);
}

void initGammaTables() {
  if (gGammaTablesReady)
    return;
  for (int i = 0; i < 256; i++)
    gGammaSrgbToLin[i] = gammaDecodeByte(i);
  for (int i = 0; i < 4096; i++)
    gGammaLinToSrgb[i] = gammaEncodeLin((float)i / 4095.0f);
  gGammaTablesReady = true;
}

// Blend one channel: src over dst with weight w in [0, 1]
// (w = effective alpha / 255), computed in linear light.
inline uint8_t gammaBlendChannel(uint8_t src, uint8_t dst, float w) {
  float lin =
      gGammaSrgbToLin[dst] + (gGammaSrgbToLin[src] - gGammaSrgbToLin[dst]) * w;
  int idx = (int)(lin * 4095.0f + 0.5f);
  if (idx < 0)
    idx = 0;
  if (idx > 4095)
    idx = 4095;
  return gGammaLinToSrgb[idx];
}

// Rounded-rect coverage of a point (surface px) in the rect
// (x, y, w, h) with uniform corner radius: 1 well inside, 0 well
// outside, fractional across the ~1px AA band on the edge. The
// radius is clamped to half the smaller side (a pill / circle is
// the limit; beyond it the SDF inverts). This is the one SDF the
// CPU painter uses for rect fills, image masks, and rounded
// clips — the GPU presenter's shaders carry the identical math,
// so the two paths cut the same corners.
float roundedRectCoverage(float px, float py, float x, float y, float w,
                          float h, float radius) {
  if (w <= 0 || h <= 0)
    return 0.0f;
  float r = std::min(radius, std::min(w, h) * 0.5f);
  if (r < 0)
    r = 0;
  float cx = x + w * 0.5f, cy = y + h * 0.5f;
  float qx = std::fabs(px - cx) - (w * 0.5f - r);
  float qy = std::fabs(py - cy) - (h * 0.5f - r);
  float ax = std::max(qx, 0.0f), ay = std::max(qy, 0.0f);
  float d = sqrtf(ax * ax + ay * ay) + std::min(std::max(qx, qy), 0.0f) - r;
  float cov = 0.5f - d;
  return cov < 0.0f ? 0.0f : (cov > 1.0f ? 1.0f : cov);
}



// Per-corner radii: the corner radius is chosen by quadrant
// (topLeft, topRight, bottomRight, bottomLeft), then the same
// SDF. Identical math to the presenter's roundedCov vec4 form.
float roundedRectCoverage(float px, float py, float x, float y, float w,
                          float h, const float radii[4]) {
  int i = py < y + h * 0.5f ? (px < x + w * 0.5f ? 0 : 1)
                            : (px < x + w * 0.5f ? 3 : 2);
  return roundedRectCoverage(px, py, x, y, w, h, radii[i]);
}
void opRadii(const DrawOp& op, float out[4]) {
  for (int i = 0; i < 4; i++)
    out[i] = op.cornerRadius(i);
}

// Scale a 0xRRGGBBAA colour's alpha by opacity (0..1).
uint32_t withOpacity(uint32_t color, float opacity) {
  if (opacity >= 1.0f)
    return color;
  if (opacity <= 0.0f)
    return color & 0xffffff00u;
  uint32_t a = (uint32_t)lroundf((float)(color & 0xff) * opacity);
  return (color & 0xffffff00u) | a;
}

// Video frame segments (v2/video/video-frame.h): same 64-byte
// header + RGBA layout as the camera frame, magic SEVYNVID,
// 1920x1080 max. Segment size 64 + 1920*1080*4 = 8,294,464.
constexpr const char* kRemoteVideoShmName = "/sevyn-remote-video";

// A legal video SHM name: /sevyn-video-<id> with id 1..4 (videod's
// per-video segments), or /sevyn-remote-video (the calls
// remote-video segment). Anything else is not a video surface —
// the painter opens ONLY these names, plus the camera's canonical
// name, so a stale or hostile asset can never point it at a
// foreign segment.
bool isLiveVideoName(const std::string& name) {
  if (name == kRemoteVideoShmName)
    return true;
  const std::string prefix(VIDEO_SHM_PREFIX);
  if (name.rfind(prefix, 0) != 0)
    return false;
  std::string id = name.substr(prefix.size());
  if (id.size() != 1 || id[0] < '1' || id[0] > '4')
    return false;
  return true;
}

// A legal map SHM name: /sevyn-map-<id> with id 1..4 (the MapLibre
// backend's per-map segments). Same allow-list rule as video: the
// painter opens ONLY these names for a MapFrame op, so a stale or
// hostile asset can never point it at a foreign segment.
bool isLiveMapName(const std::string& name) {
  const std::string prefix(MAP_SHM_PREFIX);
  if (name.rfind(prefix, 0) != 0)
    return false;
  std::string id = name.substr(prefix.size());
  if (id.size() != 1 || id[0] < '1' || id[0] > '4')
    return false;
  return true;
}

// A legal web SHM name: /sevyn-web-<id> with id 1..4 (the Fabric
// SevynWebView sessions' per-view segments). Same allow-list rule
// as map: the painter opens ONLY these names for a WebFrame op,
// so a stale or hostile asset can never point it at a foreign
// segment.
bool isLiveWebName(const std::string& name) {
  const std::string prefix(WEB_SHM_PREFIX);
  if (name.rfind(prefix, 0) != 0)
    return false;
  std::string id = name.substr(prefix.size());
  if (id.size() != 1 || id[0] < '1' || id[0] > '4')
    return false;
  return true;
}

// A legal game SHM name: /sevyn-game-<id> with id 1..4
// (sevyn-gamed's per-surface segments). Same allow-list rule as
// web: the painter opens ONLY these names for a GameFrame op, so
// a stale or hostile asset can never point it at a foreign
// segment.
bool isLiveGameName(const std::string& name) {
  const std::string prefix(GAME_SHM_PREFIX);
  if (name.rfind(prefix, 0) != 0)
    return false;
  std::string id = name.substr(prefix.size());
  if (id.size() != 1 || id[0] < '1' || id[0] > '4')
    return false;
  return true;
}

// DejaVu ships in the M1 image (fonts-dejavu-core, staged by
// build-m1-image.sh). Same paths in the M2 image. The proportional
// face is the system face (no SF-like face is staged — see the
// tokens; sizing/weights/leading/tracking carry the macOS look until
// one is). The mono face is DejaVu Sans Mono from the same package.
//
// L3 text polish: subpixel LCD rendering. Coverage glyphs (DejaVu
// + bundled icon faces) render with the autohinter + TARGET_LCD:
// the bitmap is per-channel subpixel coverage (3 bytes per pixel
// column) instead of grayscale, which triples horizontal resolution
// at 13 px — the Apple-polished look. The LCD filter (default,
// library-wide, set in the ctor) low-passes the subpixel data so
// edges do not fringe. The load is two-step on purpose:
// FT_Load_Char loads + hints the outline WITHOUT rendering, then
// the caller translates the outline by the LCD phase
// (FT_Outline_Translate, see loadCoverageGlyph) and renders
// FT_RENDER_MODE_LCD — the phase is what makes fractional pen
// positions render at the right subpixel offset. The flags are a
// named constant so the glyph-cache key in glyphFor can encode the
// rasterization mode from the same value.
constexpr FT_Int32 kCoverageLoadFlags =
    FT_LOAD_FORCE_AUTOHINT | FT_LOAD_TARGET_LCD;
const char* kFontRegular = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const char* kFontBold = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const char* kFontMono = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf";
const char* kFontMonoBold =
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf";

// Default install location of the emoji face in the image. Overridable
// for development / verification: SEVYN_EMOJI_FONT=<path>.
const char* kFontEmoji =
    "/usr/share/fonts/truetype/emoji/FluentEmoji3D.ttf";

// Codepoints that default to emoji presentation (Unicode
// emoji-data.txt, Emoji_Presentation=Yes, Unicode 17). The painter
// consults the emoji face first for exactly these codepoints: the
// system face (DejaVu) also carries monochrome glyphs for some of
// them (the whole U+1F600 smiley block, U+1F601, ...), and rendering
// those instead of the color emoji would be wrong. Every other
// codepoint goes to the system face first, so text symbols the emoji
// font also covers (U+00A9, U+2600, U+2605, ...) keep rendering as
// text; they only reach the emoji face when the system face has no
// glyph for them. Codepoints omitted here default to text
// presentation.
struct CodepointRange {
  uint32_t lo, hi;
};
constexpr CodepointRange kEmojiPresentation[] = {
    {0x231A, 0x231B},
    {0x23E9, 0x23EC},
    {0x23F0, 0x23F0},
    {0x23F3, 0x23F3},
    {0x25FD, 0x25FE},
    {0x2614, 0x2615},
    {0x2648, 0x2653},
    {0x267F, 0x267F},
    {0x2693, 0x2693},
    {0x26A1, 0x26A1},
    {0x26AA, 0x26AB},
    {0x26BD, 0x26BE},
    {0x26C4, 0x26C5},
    {0x26CE, 0x26CE},
    {0x26D4, 0x26D4},
    {0x26EA, 0x26EA},
    {0x26F2, 0x26F3},
    {0x26F5, 0x26F5},
    {0x26FA, 0x26FA},
    {0x26FD, 0x26FD},
    {0x2705, 0x2705},
    {0x270A, 0x270B},
    {0x2728, 0x2728},
    {0x274C, 0x274C},
    {0x274E, 0x274E},
    {0x2753, 0x2755},
    {0x2757, 0x2757},
    {0x2795, 0x2797},
    {0x27B0, 0x27B0},
    {0x27BF, 0x27BF},
    {0x2B1B, 0x2B1C},
    {0x2B50, 0x2B50},
    {0x2B55, 0x2B55},
    {0x1F004, 0x1F004},
    {0x1F0CF, 0x1F0CF},
    {0x1F18E, 0x1F18E},
    {0x1F191, 0x1F19A},
    {0x1F1E6, 0x1F1FF},
    {0x1F201, 0x1F201},
    {0x1F21A, 0x1F21A},
    {0x1F22F, 0x1F22F},
    {0x1F232, 0x1F236},
    {0x1F238, 0x1F23A},
    {0x1F250, 0x1F251},
    {0x1F300, 0x1F320},
    {0x1F32D, 0x1F335},
    {0x1F337, 0x1F37C},
    {0x1F37E, 0x1F393},
    {0x1F3A0, 0x1F3CA},
    {0x1F3CF, 0x1F3D3},
    {0x1F3E0, 0x1F3F0},
    {0x1F3F4, 0x1F3F4},
    {0x1F3F8, 0x1F43E},
    {0x1F440, 0x1F440},
    {0x1F442, 0x1F4FC},
    {0x1F4FF, 0x1F53D},
    {0x1F54B, 0x1F54E},
    {0x1F550, 0x1F567},
    {0x1F57A, 0x1F57A},
    {0x1F595, 0x1F596},
    {0x1F5A4, 0x1F5A4},
    {0x1F5FB, 0x1F64F},
    {0x1F680, 0x1F6C5},
    {0x1F6CC, 0x1F6CC},
    {0x1F6D0, 0x1F6D2},
    {0x1F6D5, 0x1F6D9},
    {0x1F6DC, 0x1F6DF},
    {0x1F6EB, 0x1F6EC},
    {0x1F6F4, 0x1F6FC},
    {0x1F7E0, 0x1F7EB},
    {0x1F7F0, 0x1F7F0},
    {0x1F90C, 0x1F93A},
    {0x1F93C, 0x1F945},
    {0x1F947, 0x1F9FF},
    {0x1FA70, 0x1FA7C},
    {0x1FA80, 0x1FAC6},
    {0x1FAC8, 0x1FAC8},
    {0x1FACC, 0x1FADD},
    {0x1FADF, 0x1FAEB},
    {0x1FAEF, 0x1FAFA},
};

// Emoji sequence modifiers (blank-emoji hardening, 2026-12-14):
// codepoints that only modify a neighbouring base glyph and must
// never render (or advance) on their own — variation selectors
// (VS15 U+FE0E / VS16 U+FE0F and the rest of both VS blocks), the
// joiners (ZWJ U+200D / ZWNJ U+200C), skin-tone modifiers
// (U+1F3FB..U+1F3FF, which sit inside the emoji-presentation table
// above and used to render as a second colour blob after the base),
// the combining keycap (U+20E3), and tag characters
// (U+E0020..U+E007F, subdivision flags). The painter has no sequence
// shaping yet, so a sequence renders as its base glyph(s) —
// 👨‍👩‍👧 as three people, 👍🏽 as 👍, 1️⃣ as 1, 🏴󠁧󠁢󠁥󠁮󠁧󠁿 as 🏴 —
// which is non-blank and readable instead of blank or doubled.
// VS16/VS15 additionally steer the base glyph's face choice: the
// text loops (measureTextWidth / drawText) peek for them and pass
// the request to glyphFor in the phase argument's high bits
// (bit 2 = VS16, prefer the colour emoji face; bit 3 = VS15,
// prefer the monochrome text face) — the presenter path, which
// walks codepoints itself, does not peek yet, so ❤️ is the
// monochrome DejaVu heart there (non-blank) and the colour heart
// on the CPU path.
bool isEmojiSequenceModifier(uint32_t cp) {
  return cp == 0x200C || cp == 0x200D || cp == 0x20E3 ||
      (cp >= 0xFE00 && cp <= 0xFE0F) ||
      (cp >= 0x1F3FB && cp <= 0x1F3FF) ||
      (cp >= 0xE0020 && cp <= 0xE007F) ||
      (cp >= 0xE0100 && cp <= 0xE01EF);
}

// Regional indicators (U+1F1E6..U+1F1FF): flag sequences are pairs
// of these. The packaged emoji face carries no RI glyphs, so a flag
// used to render as two zero-width blanks. glyphFor falls back to
// the corresponding ASCII letter (U+1F1FA U+1F1F8 -> "US") — the
// country code, non-blank and unambiguous — unless the emoji face
// grows real RI glyphs, in which case those win.
bool isRegionalIndicator(uint32_t cp) {
  return cp >= 0x1F1E6 && cp <= 0x1F1FF;
}

// Bounded emoji-failure log. A glyph that fails to load is cached,
// so this fires at most once per (codepoint, size) — but a hostile
// or broken text run could still name thousands of distinct
// codepoints, so cap the total. The point is that an emoji failure
// is never silent again: the host log names the codepoint and the
// fallback that replaced it.
void logEmojiFailure(uint32_t cp, const char* what) {
  static int logged = 0;
  if (logged >= 64)
    return;
  logged++;
  logLine("PAINTER emoji U+%04X %s", cp, what);
}

// Binary search: true when cp defaults to emoji presentation.
bool isEmojiPresentation(uint32_t cp) {
  int lo = 0;
  int hi = (int)(sizeof(kEmojiPresentation) /
                 sizeof(kEmojiPresentation[0])) -
           1;
  while (lo <= hi) {
    int mid = (lo + hi) / 2;
    if (cp < kEmojiPresentation[mid].lo)
      hi = mid - 1;
    else if (cp > kEmojiPresentation[mid].hi)
      lo = mid + 1;
    else
      return true;
  }
  return false;
}

// Scale a bitmap by `factor` (target dims = round(src * factor)).
// channels is 1 (coverage) or 4 (BGRA, channel 3 = alpha). Downscale
// uses a box average (alpha-weighted for BGRA so translucent edges
// stay clean); upscale uses bilinear on premultiplied values. The
// source pitch is in bytes. Returns false when the target would be
// empty.
bool scaleBitmap(const uint8_t* src, int sw, int sh, int srcPitch,
                 int channels, float factor, std::vector<uint8_t>& dst,
                 int& dw, int& dh) {
  dw = (int)lroundf((float)sw * factor);
  dh = (int)lroundf((float)sh * factor);
  if (dw <= 0 || dh <= 0 || !src)
    return false;
  dst.assign((size_t)dw * (size_t)dh * (size_t)channels, 0);
  if (factor == 1.0f) {
    for (int r = 0; r < dh; r++)
      memcpy(dst.data() + (size_t)r * dw * channels,
             src + (size_t)r * srcPitch, (size_t)dw * channels);
    return true;
  }
  if (factor < 1.0f) {
    // Box average: each target pixel covers a (1/factor) x (1/factor)
    // source box. BGRA channels are averaged premultiplied by alpha,
    // then unpremultiplied by the averaged alpha.
    for (int y = 0; y < dh; y++) {
      const int y0 = (int)floorf((float)y / factor);
      const int y1 = std::min(sh, (int)ceilf((float)(y + 1) / factor));
      for (int x = 0; x < dw; x++) {
        const int x0 = (int)floorf((float)x / factor);
        const int x1 = std::min(sw, (int)ceilf((float)(x + 1) / factor));
        float sum[4] = {0, 0, 0, 0};
        float sumA = 0;
        const float n = (float)((y1 - y0) * (x1 - x0));
        for (int sy = y0; sy < y1; sy++) {
          for (int sx = x0; sx < x1; sx++) {
            const uint8_t* p =
                src + (size_t)sy * srcPitch + (size_t)sx * channels;
            const float a =
                channels == 4 ? (float)p[3] / 255.0f : 1.0f;
            for (int c = 0; c < channels; c++)
              sum[c] += (float)p[c] * (channels == 4 && c < 3 ? a : 1.0f);
            sumA += a;
          }
        }
        uint8_t* d = dst.data() + ((size_t)y * dw + x) * channels;
        if (channels == 4) {
          const float aAvg = n > 0 ? sumA / n : 0;
          d[3] = (uint8_t)lroundf(aAvg * 255.0f);
          for (int c = 0; c < 3; c++)
            d[c] = (uint8_t)(aAvg > 0
                                 ? lroundf((sum[c] / n) / aAvg)
                                 : 0);
        } else {
          d[0] = (uint8_t)lroundf(n > 0 ? sum[0] / n : 0);
        }
      }
    }
    return true;
  }
  // Upscale: bilinear on premultiplied values.
  for (int y = 0; y < dh; y++) {
    const float sy = ((float)y + 0.5f) / factor - 0.5f;
    const int y0 = std::max(0, (int)floorf(sy));
    const int y1 = std::min(sh - 1, y0 + 1);
    const float fy = std::min(1.0f, std::max(0.0f, sy - (float)y0));
    for (int x = 0; x < dw; x++) {
      const float sx = ((float)x + 0.5f) / factor - 0.5f;
      const int x0 = std::max(0, (int)floorf(sx));
      const int x1 = std::min(sw - 1, x0 + 1);
      const float fx = std::min(1.0f, std::max(0.0f, sx - (float)x0));
      float v[2][2][4] = {};
      for (int j = 0; j < 2; j++) {
        for (int i = 0; i < 2; i++) {
          const uint8_t* p = src + (size_t)(j ? y1 : y0) * srcPitch +
                             (size_t)(i ? x1 : x0) * channels;
          const float a =
              channels == 4 ? (float)p[3] / 255.0f : 1.0f;
          for (int c = 0; c < channels; c++)
            v[j][i][c] =
                (float)p[c] * (channels == 4 && c < 3 ? a : 1.0f);
          v[j][i][3] = channels == 4 ? a : v[j][i][3];
        }
      }
      // Interpolated alpha (0..1) first; RGB values are
      // premultiplied, so unpremultiply by it.
      const float aTop = channels == 4
                             ? v[0][0][3] * (1 - fx) + v[0][1][3] * fx
                             : 1.0f;
      const float aBot = channels == 4
                             ? v[1][0][3] * (1 - fx) + v[1][1][3] * fx
                             : 1.0f;
      const float aAvg = aTop * (1 - fy) + aBot * fy;
      uint8_t* d = dst.data() + ((size_t)y * dw + x) * channels;
      for (int c = 0; c < channels; c++) {
        const float top = v[0][0][c] * (1 - fx) + v[0][1][c] * fx;
        const float bot = v[1][0][c] * (1 - fx) + v[1][1][c] * fx;
        float val = top * (1 - fy) + bot * fy;
        if (channels == 4 && c < 3)
          val = aAvg > 0 ? val / aAvg : 0;
        if (channels == 4 && c == 3)
          val *= 255.0f;
        d[c] = (uint8_t)lroundf(std::min(255.0f, std::max(0.0f, val)));
      }
    }
  }
  return true;
}

// Decode one UTF-8 codepoint. Returns bytes consumed (1 on bad input).
size_t utf8Decode(const std::string& s, size_t i, uint32_t& cp) {
  unsigned char c = static_cast<unsigned char>(s[i]);
  if (c < 0x80) {
    cp = c;
    return 1;
  }
  if ((c & 0xE0) == 0xC0 && i + 1 < s.size()) {
    cp = ((c & 0x1F) << 6) |
        (static_cast<unsigned char>(s[i + 1]) & 0x3F);
    return 2;
  }
  if ((c & 0xF0) == 0xE0 && i + 2 < s.size()) {
    cp = ((c & 0x0F) << 12) |
        ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 6) |
        (static_cast<unsigned char>(s[i + 2]) & 0x3F);
    return 3;
  }
  if ((c & 0xF8) == 0xF0 && i + 3 < s.size()) {
    cp = ((c & 0x07) << 18) |
        ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 12) |
        ((static_cast<unsigned char>(s[i + 2]) & 0x3F) << 6) |
        (static_cast<unsigned char>(s[i + 3]) & 0x3F);
    return 4;
  }
  cp = '?';
  return 1;
}

} // namespace

Painter::Painter(int width, int height) : width_(width), height_(height) {
  size_ = (size_t)stride() * (size_t)height_;
  shmFd_ = memfd_create("sevyn-shell-surface", MFD_CLOEXEC);
  if (shmFd_ < 0) {
    logLine("PAINTER memfd_create failed (%s)", strerror(errno));
    return;
  }
  if (ftruncate(shmFd_, (off_t)size_) != 0) {
    logLine("PAINTER ftruncate failed (%s)", strerror(errno));
    close(shmFd_);
    shmFd_ = -1;
    return;
  }
  pixels_ = static_cast<uint8_t*>(
      mmap(nullptr, size_, PROT_READ | PROT_WRITE, MAP_SHARED, shmFd_, 0));
  if (pixels_ == MAP_FAILED) {
    logLine("PAINTER mmap failed (%s)", strerror(errno));
    pixels_ = nullptr;
    close(shmFd_);
    shmFd_ = -1;
    return;
  }
  FT_Library lib = nullptr;
  if (FT_Init_FreeType(&lib) == 0) {
    ftLibrary_ = lib;
    // L3: the default LCD filter, library-wide — it low-passes the
    // subpixel coverage so LCD edges do not color-fringe. Without
    // it FreeType renders unfiltered LCD (harsh fringes).
    FT_Library_SetLcdFilter(lib, FT_LCD_FILTER_DEFAULT);
    FT_Face face = nullptr;
    if (FT_New_Face(lib, kFontRegular, 0, &face) == 0)
      ftFace_ = face;
    FT_Face bold = nullptr;
    if (FT_New_Face(lib, kFontBold, 0, &bold) == 0)
      ftFaceBold_ = bold;
    FT_Face mono = nullptr;
    if (FT_New_Face(lib, kFontMono, 0, &mono) == 0)
      ftFaceMono_ = mono;
    FT_Face monoBold = nullptr;
    if (FT_New_Face(lib, kFontMonoBold, 0, &monoBold) == 0)
      ftFaceMonoBold_ = monoBold;
    // Shared font registry (emoji + bundled app fonts): created on
    // the library the Painter owns. The emoji face loads through it
    // — optional, as before: its absence must not clear fontReady_
    // and must not fail the painter. The font file is staged by the
    // image build; until then (or when the override points at a
    // missing file) emoji codepoints render as today.
    registry_ = std::make_unique<FontRegistry>();
    registry_->init(lib);
    const char* emojiEnv = getenv("SEVYN_EMOJI_FONT");
    const char* emojiPath =
        (emojiEnv && *emojiEnv) ? emojiEnv : kFontEmoji;
    if (!registry_->loadFile(emojiPath, /*isEmoji=*/true)) {
      logLine("PAINTER no emoji face at %s (emoji fall back to "
              "DejaVu / .notdef box)",
              emojiPath);
    } else {
      // One-line settler for the blank/mono-emoji reports: prove at
      // startup that the colour face not only loads but DECODES a
      // CBDT glyph (U+1F600 at the strike size). A face that loads
      // while glyph decode fails (FreeType built without PNG, or a
      // second vendored FreeType interposing FT_* — the 2026-12-16
      // MapLibre merge bug) otherwise fails silently into the
      // monochrome fallback on every emoji. Logged once per process
      // (several Painters exist: shell, Fabric measurement, apps).
      static bool probed = false;
      if (!probed) {
        probed = true;
        FT_Face emoji =
            static_cast<FT_Face>(registry_->emojiFace());
        int strike = registry_->emojiStrikePpem();
        FT_Error err = FT_Set_Pixel_Sizes(
            emoji, 0, (FT_UInt)(strike > 0 ? strike : 32));
        if (err == 0)
          err = FT_Load_Char(emoji, 0x1F600,
                             FT_LOAD_RENDER | FT_LOAD_COLOR);
        if (err == 0 && emoji->glyph->bitmap.buffer &&
            emoji->glyph->bitmap.pixel_mode == FT_PIXEL_MODE_BGRA)
          logLine("PAINTER emoji face %s strike=%d colour probe "
                  "U+1F600 ok (%ux%u BGRA)",
                  emojiPath, strike, emoji->glyph->bitmap.width,
                  emoji->glyph->bitmap.rows);
        else
          logLine("PAINTER emoji face %s strike=%d colour probe "
                  "U+1F600 FAILED (FreeType error %d, pixel_mode %d) "
                  "— emoji will fall back to DejaVu / .notdef",
                  emojiPath, strike, (int)err,
                  (int)emoji->glyph->bitmap.pixel_mode);
      }
    }
    fontReady_ = ftFace_ != nullptr;
    if (!fontReady_)
      logLine("PAINTER no usable font (regular face failed to load)");
  } else {
    logLine("PAINTER FreeType init failed");
  }
}

bool Painter::resize(int width, int height) {
  if (width <= 0 || height <= 0)
    return false;
  if (width == width_ && height == height_)
    return true;
  if (pixels_) {
    munmap(pixels_, size_);
    pixels_ = nullptr;
  }
  if (shmFd_ >= 0) {
    close(shmFd_);
    shmFd_ = -1;
  }
  width_ = width;
  height_ = height;
  size_ = (size_t)stride() * (size_t)height_;
  shmFd_ = memfd_create("sevyn-shell-surface", MFD_CLOEXEC);
  if (shmFd_ < 0) {
    logLine("PAINTER resize memfd_create failed (%s)", strerror(errno));
    return false;
  }
  if (ftruncate(shmFd_, (off_t)size_) != 0) {
    logLine("PAINTER resize ftruncate failed (%s)", strerror(errno));
    close(shmFd_);
    shmFd_ = -1;
    return false;
  }
  pixels_ = static_cast<uint8_t*>(
      mmap(nullptr, size_, PROT_READ | PROT_WRITE, MAP_SHARED, shmFd_, 0));
  if (pixels_ == MAP_FAILED) {
    logLine("PAINTER resize mmap failed (%s)", strerror(errno));
    pixels_ = nullptr;
    close(shmFd_);
    shmFd_ = -1;
    return false;
  }
  return true;
}

Painter::~Painter() {
  liveSurfaceClose(liveCamera_);
  for (auto& kv : liveVideos_)
    liveSurfaceClose(kv.second);
  if (ftFaceBold_)
    FT_Done_Face(static_cast<FT_Face>(ftFaceBold_));
  if (ftFace_)
    FT_Done_Face(static_cast<FT_Face>(ftFace_));
  if (ftFaceMonoBold_)
    FT_Done_Face(static_cast<FT_Face>(ftFaceMonoBold_));
  if (ftFaceMono_)
    FT_Done_Face(static_cast<FT_Face>(ftFaceMono_));
  // The registry frees its faces first, while the library is alive.
  registry_.reset();
  if (ftLibrary_)
    FT_Done_FreeType(static_cast<FT_Library>(ftLibrary_));
  if (pixels_)
    munmap(pixels_, size_);
  if (shmFd_ >= 0)
    close(shmFd_);
}

void Painter::loadBundledFonts(const std::string& bundleDir) {
  if (!registry_ || bundleDir.empty())
    return;
  int n = registry_->loadDir(bundleDir + "/assets/fonts");
  if (n > 0)
    logLine("PAINTER loaded %d bundled font(s) from %s/assets/fonts", n,
            bundleDir.c_str());
}

bool Painter::loadFontAs(const std::string& path,
                         const std::string& family) {
  return registry_ && registry_->loadFileAs(path, family);
}

bool Painter::hasFont(const std::string& family) const {
  return registry_ && registry_->has(family);
}

float Painter::clipCoverage(int px, int py) const {
  float cov = 1.0f;
  for (const Clip& c : clips_) {
    // Destination pixel centre -> layout space (identity for the
    // historical untransformed clip).
    float lx, ly;
    c.inverse.apply(px + 0.5f, py + 0.5f, lx, ly);
    if (c.radius > 0 || c.radii[0] > 0 || c.radii[1] > 0 ||
        c.radii[2] > 0 || c.radii[3] > 0) {
      float radii[4];
      for (int i = 0; i < 4; i++)
        radii[i] = c.radii[i] >= 0 ? c.radii[i] : c.radius;
      cov *= roundedRectCoverage(lx, ly, c.x, c.y, c.w, c.h, radii);
    } else if (lx < c.x || ly < c.y || lx >= c.x + c.w ||
               ly >= c.y + c.h) {
      // Square clip: the historical hard pixel test, unchanged —
      // ScrollView / TextInput edges stay exactly where they were.
      return 0.0f;
    }
    if (cov <= 0.0f)
      return 0.0f;
  }
  return cov;
}

void Painter::blendPixel(int px, int py, uint32_t color, uint8_t coverage) {
  if (px < 0 || py < 0 || px >= width_ || py >= height_ || !pixels_)
    return;
  float clipCov = clips_.empty() ? 1.0f : clipCoverage(px, py);
  if (clipCov <= 0.0f)
    return;
  uint8_t ca = (uint8_t)(color & 0xff);
  uint32_t eff = (uint32_t)((float)ca * coverage * clipCov / 255.0f);
  if (eff == 0)
    return;
  uint32_t* dst = reinterpret_cast<uint32_t*>(pixels_ + (size_t)py * stride() +
                                               (size_t)px * 4);
  uint8_t sr = (uint8_t)((color >> 24) & 0xff);
  uint8_t sg = (uint8_t)((color >> 16) & 0xff);
  uint8_t sb = (uint8_t)((color >> 8) & 0xff);
  if (eff == 255) {
    *dst = ((uint32_t)sr << 16) | ((uint32_t)sg << 8) | sb;
    return;
  }
  uint32_t cur = *dst;
  uint8_t dr = (uint8_t)((cur >> 16) & 0xff);
  uint8_t dg = (uint8_t)((cur >> 8) & 0xff);
  uint8_t db = (uint8_t)(cur & 0xff);
  // L2: blend in linear light, not in encoded bytes.
  initGammaTables();
  float w = (float)eff / 255.0f;
  uint8_t r = gammaBlendChannel(sr, dr, w);
  uint8_t g = gammaBlendChannel(sg, dg, w);
  uint8_t b = gammaBlendChannel(sb, db, w);
  *dst = ((uint32_t)r << 16) | ((uint32_t)g << 8) | b;
}

void Painter::blendPixelRgba(int px, int py, uint8_t r, uint8_t g,
                             uint8_t b, uint8_t a) {
  if (px < 0 || py < 0 || px >= width_ || py >= height_ || !pixels_ ||
      a == 0)
    return;
  if (!clips_.empty()) {
    float clipCov = clipCoverage(px, py);
    if (clipCov <= 0.0f)
      return;
    a = (uint8_t)((float)a * clipCov);
    if (a == 0)
      return;
  }
  uint32_t* dst = reinterpret_cast<uint32_t*>(pixels_ + (size_t)py * stride() +
                                               (size_t)px * 4);
  if (a == 255) {
    *dst = ((uint32_t)r << 16) | ((uint32_t)g << 8) | b;
    return;
  }
  uint32_t cur = *dst;
  uint8_t dr = (uint8_t)((cur >> 16) & 0xff);
  uint8_t dg = (uint8_t)((cur >> 8) & 0xff);
  uint8_t db = (uint8_t)(cur & 0xff);
  // L2: blend in linear light, not in encoded bytes.
  initGammaTables();
  float w = (float)a / 255.0f;
  uint8_t nr = gammaBlendChannel(r, dr, w);
  uint8_t ng = gammaBlendChannel(g, dg, w);
  uint8_t nb = gammaBlendChannel(b, db, w);
  *dst = ((uint32_t)nr << 16) | ((uint32_t)ng << 8) | nb;
}

void Painter::blendPixelLcd(int px, int py, uint32_t color, uint8_t covR,
                            uint8_t covG, uint8_t covB) {
  if (px < 0 || py < 0 || px >= width_ || py >= height_ || !pixels_)
    return;
  float clipCov = clips_.empty() ? 1.0f : clipCoverage(px, py);
  if (clipCov <= 0.0f)
    return;
  uint8_t ca = (uint8_t)(color & 0xff);
  uint32_t effR = (uint32_t)((float)ca * covR * clipCov / 255.0f);
  uint32_t effG = (uint32_t)((float)ca * covG * clipCov / 255.0f);
  uint32_t effB = (uint32_t)((float)ca * covB * clipCov / 255.0f);
  if (effR == 0 && effG == 0 && effB == 0)
    return;
  uint32_t* dst = reinterpret_cast<uint32_t*>(pixels_ + (size_t)py * stride() +
                                               (size_t)px * 4);
  uint8_t sr = (uint8_t)((color >> 24) & 0xff);
  uint8_t sg = (uint8_t)((color >> 16) & 0xff);
  uint8_t sb = (uint8_t)((color >> 8) & 0xff);
  if (effR == 255 && effG == 255 && effB == 255) {
    *dst = ((uint32_t)sr << 16) | ((uint32_t)sg << 8) | sb;
    return;
  }
  uint32_t cur = *dst;
  uint8_t dr = (uint8_t)((cur >> 16) & 0xff);
  uint8_t dg = (uint8_t)((cur >> 8) & 0xff);
  uint8_t db = (uint8_t)(cur & 0xff);
  // L2: blend in linear light, not in encoded bytes — per channel
  // here, each with its own subpixel coverage weight.
  initGammaTables();
  uint8_t r = gammaBlendChannel(sr, dr, (float)effR / 255.0f);
  uint8_t g = gammaBlendChannel(sg, dg, (float)effG / 255.0f);
  uint8_t b = gammaBlendChannel(sb, db, (float)effB / 255.0f);
  *dst = ((uint32_t)r << 16) | ((uint32_t)g << 8) | b;
}

void Painter::fillRect(float fx, float fy, float fw, float fh, uint32_t color,
                       float radius) {
  if (fw <= 0 || fh <= 0 || !pixels_)
    return;
  int x0 = std::max(0, (int)floorf(fx));
  int y0 = std::max(0, (int)floorf(fy));
  int x1 = std::min(width_, (int)ceilf(fx + fw));
  int y1 = std::min(height_, (int)ceilf(fy + fh));
  if (radius <= 0) {
    for (int y = y0; y < y1; y++)
      for (int x = x0; x < x1; x++)
        blendPixel(x, y, color, 255);
    return;
  }
  for (int y = y0; y < y1; y++) {
    for (int x = x0; x < x1; x++) {
      float cov = roundedRectCoverage(x + 0.5f, y + 0.5f, fx, fy, fw, fh,
                                      radius);
      if (cov <= 0.0f)
        continue;
      blendPixel(x, y, color, (uint8_t)(cov * 255.0f));
    }
  }
}

void Painter::fillRectOp(const DrawOp& op) {
  if (op.w <= 0 || op.h <= 0 || !pixels_)
    return;
  float radii[4];
  opRadii(op, radii);
  uint32_t color = withOpacity(op.color, op.opacity);
  uint32_t stroke = withOpacity(op.strokeColor, op.opacity);
  int x0 = std::max(0, (int)floorf(op.x));
  int y0 = std::max(0, (int)floorf(op.y));
  int x1 = std::min(width_, (int)ceilf(op.x + op.w));
  int y1 = std::min(height_, (int)ceilf(op.y + op.h));
  for (int y = y0; y < y1; y++) {
    for (int x = x0; x < x1; x++) {
      float cov = roundedRectCoverage(x + 0.5f, y + 0.5f, op.x, op.y,
                                      op.w, op.h, radii);
      if (cov <= 0.0f)
        continue;
      if (op.strokeWidth > 0) {
        float inner[4];
        for (int i = 0; i < 4; i++)
          inner[i] = std::max(0.0f, radii[i] - op.strokeWidth);
        float innerCov = roundedRectCoverage(
            x + 0.5f, y + 0.5f, op.x + op.strokeWidth,
            op.y + op.strokeWidth, op.w - op.strokeWidth * 2,
            op.h - op.strokeWidth * 2, inner);
        float ring = std::max(0.0f, cov - innerCov);
        if (innerCov > 0.0f)
          blendPixel(x, y, color, (uint8_t)(innerCov * 255.0f));
        if (ring > 0.0f)
          blendPixel(x, y, stroke, (uint8_t)(ring * 255.0f));
      } else {
        blendPixel(x, y, color, (uint8_t)(cov * 255.0f));
      }
    }
  }
}

void Painter::fillRectAffine(const DrawOp& op) {
  if (op.w <= 0 || op.h <= 0 || !pixels_ || op.opacity <= 0)
    return;
  Affine inv;
  if (!op.transform.inverse(inv))
    return; // singular (scale 0): paints nothing
  float bx, by, bw, bh;
  op.transform.bounds(op.x, op.y, op.w, op.h, bx, by, bw, bh);
  int x0 = std::max(0, (int)floorf(bx));
  int y0 = std::max(0, (int)floorf(by));
  int x1 = std::min(width_, (int)ceilf(bx + bw));
  int y1 = std::min(height_, (int)ceilf(by + bh));
  uint32_t color = withOpacity(op.color, op.opacity);
  for (int y = y0; y < y1; y++) {
    for (int x = x0; x < x1; x++) {
      float lx, ly;
      inv.apply(x + 0.5f, y + 0.5f, lx, ly);
      float radii[4];
      opRadii(op, radii);
      float cov = roundedRectCoverage(lx, ly, op.x, op.y, op.w, op.h, radii);
      if (cov <= 0.0f)
        continue;
      if (op.strokeWidth > 0) {
        float inner[4];
        for (int i = 0; i < 4; i++)
          inner[i] = std::max(0.0f, radii[i] - op.strokeWidth);
        float innerCov = roundedRectCoverage(
            lx, ly, op.x + op.strokeWidth, op.y + op.strokeWidth,
            op.w - op.strokeWidth * 2, op.h - op.strokeWidth * 2, inner);
        if (innerCov > 0.0f)
          blendPixel(x, y, color, (uint8_t)(innerCov * 255.0f));
        float ring = std::max(0.0f, cov - innerCov);
        if (ring > 0.0f)
          blendPixel(x, y, withOpacity(op.strokeColor, op.opacity),
                     (uint8_t)(ring * 255.0f));
      } else {
        blendPixel(x, y, color, (uint8_t)(cov * 255.0f));
      }
    }
  }
}

void Painter::fillGradientRect(const DrawOp& op) {
  if (op.w <= 0 || op.h <= 0 || !pixels_ || op.gradientStops.empty() ||
      op.opacity <= 0)
    return;
  // CSS gradient line: direction (sin, -cos) in y-down pixels for
  // an angle measured clockwise from "to top"; the line through the
  // centre with length |w*sin| + |h*cos| makes t = 0 / 1 land on
  // the two supporting lines tangent to the rect's corners. All in
  // LAYOUT space: destination pixels inverse-map through the op
  // transform first (identity = the historical loop).
  Affine inv;
  if (!op.transform.inverse(inv))
    return;
  const float rad = op.gradientAngleDeg * 3.14159265358979f / 180.0f;
  const float dx = sinf(rad), dy = -cosf(rad);
  const float len = fabsf(op.w * dx) + fabsf(op.h * dy);
  if (len <= 0)
    return;
  const float cx = op.x + op.w / 2, cy = op.y + op.h / 2;
  float bx, by, bw, bh;
  op.transform.bounds(op.x, op.y, op.w, op.h, bx, by, bw, bh);
  int x0 = std::max(0, (int)floorf(bx));
  int y0 = std::max(0, (int)floorf(by));
  int x1 = std::min(width_, (int)ceilf(bx + bw));
  int y1 = std::min(height_, (int)ceilf(by + bh));
  for (int y = y0; y < y1; y++) {
    for (int x = x0; x < x1; x++) {
      float px, py;
      inv.apply(x + 0.5f, y + 0.5f, px, py);
      float radii[4];
      opRadii(op, radii);
      float cov = roundedRectCoverage(px, py, op.x, op.y, op.w, op.h, radii);
      if (cov <= 0.0f)
        continue;
      float t;
      if (op.gradientRadial) {
        float rx = op.gradientRx * op.w;
        float ry = op.gradientRy * op.h;
        float nx = rx > 0 ? (px - (op.x + op.gradientCx * op.w)) / rx : 0;
        float ny = ry > 0 ? (py - (op.y + op.gradientCy * op.h)) / ry : 0;
        t = sqrtf(nx * nx + ny * ny);
      } else {
        t = 0.5f + ((px - cx) * dx + (py - cy) * dy) / len;
      }
      blendPixel(x, y,
                 withOpacity(sampleGradient(op.gradientStops, t),
                             op.opacity),
                 (uint8_t)(cov * 255.0f));
    }
  }
}

void Painter::beginFrame(uint32_t bg) {
  clips_.clear();
  if (!pixels_)
    return;
  uint8_t r = (uint8_t)((bg >> 24) & 0xff);
  uint8_t g = (uint8_t)((bg >> 16) & 0xff);
  uint8_t b = (uint8_t)((bg >> 8) & 0xff);
  uint32_t px = ((uint32_t)r << 16) | ((uint32_t)g << 8) | b;
  for (int y = 0; y < height_; y++) {
    uint32_t* row =
        reinterpret_cast<uint32_t*>(pixels_ + (size_t)y * stride());
    for (int x = 0; x < width_; x++)
      row[x] = px;
  }
}

const Painter::Glyph* Painter::glyphFor(uint32_t cp, float size,
                                        bool bold, bool mono,
                                        const std::string& family,
                                        int phase, bool italic) {
  // VS16/VS15 face steering rides in the phase argument's high
  // bits (see isEmojiSequenceModifier): bit 2 = the next codepoint
  // was VS16, prefer the colour emoji face for this base; bit 3 =
  // VS15, prefer the monochrome text face. The low bits stay the
  // LCD subpixel phase. The glyph cache already distinguishes the
  // outcomes through its fromEmoji bit, so no key change is needed.
  const bool vs16Emoji = (phase & 4) != 0;
  const bool vs15Text = (phase & 8) != 0;
  phase &= 3;
  // Face selection: (mono, bold) picks one of four faces, falling
  // back toward the proportional regular face when a face failed to
  // load — mono text never measures 0 wide for a missing mono face.
  FT_Face face = nullptr;
  if (mono) {
    face = static_cast<FT_Face>(bold ? ftFaceMonoBold_ : ftFaceMono_);
    if (!face)
      face = static_cast<FT_Face>(ftFaceMono_);
  }
  if (!face)
    face = static_cast<FT_Face>(bold ? ftFaceBold_ : ftFace_);
  if (!face)
    face = static_cast<FT_Face>(ftFace_);
  if (!face)
    return nullptr;
  const bool isBold = face == static_cast<FT_Face>(ftFaceBold_) ||
      face == static_cast<FT_Face>(ftFaceMonoBold_);
  const bool isMono = face == static_cast<FT_Face>(ftFaceMono_) ||
      face == static_cast<FT_Face>(ftFaceMonoBold_);
  float px = ceilf(size);
  // Registered-family face (icon fonts): chosen when the family names
  // a loaded face that covers the codepoint. Icon glyphs are
  // monochrome PUA glyphs in the text color (the coverage path), so
  // the face needs no color handling — and a family face that lacks
  // the codepoint falls through to the system faces below instead of
  // rendering DejaVu's .notdef box.
  FT_Face famFace = nullptr;
  uint8_t famId = 0;
  if (!family.empty() && registry_) {
    famFace = static_cast<FT_Face>(registry_->find(family));
    if (famFace && FT_Get_Char_Index(famFace, cp) == 0)
      famFace = nullptr;
    else if (famFace)
      famId = registry_->familyId(family);
  }
  // Emoji face choice. DejaVu carries monochrome glyphs for a
  // surprising number of emoji codepoints (the whole U+1F600 smiley
  // block, U+2764, ... — ~180 of the Fluent set), so "system face
  // first, emoji on miss" would render those as monochrome outlines
  // instead of color emoji. The rule is the platform one: a
  // codepoint that defaults to emoji presentation (Unicode
  // Emoji_Presentation) goes to the emoji face first when the face
  // has it; everything else goes to the system face first, and only
  // falls back to the emoji face when the system face has no glyph —
  // so text symbols the emoji font also covers (U+00A9, U+2600,
  // U+2605, ...) keep rendering as text. A codepoint neither face
  // has renders as DejaVu's .notdef box (logged) when it is an
  // emoji codepoint — never a silent blank — and as the old empty
  // glyph otherwise. A VS16 after the base (vs16Emoji) promotes it
  // to the emoji face even when it defaults to text presentation
  // (❤️); a VS15 demotes it to DejaVu when DejaVu has it.
  FT_Face emojiFace =
      registry_ ? static_cast<FT_Face>(registry_->emojiFace()) : nullptr;
  const bool emojiHas =
      emojiFace != nullptr && FT_Get_Char_Index(emojiFace, cp) != 0;
  // Sequence modifiers render as nothing and advance nothing; the
  // base glyph carries the sequence (see isEmojiSequenceModifier).
  const bool sequenceModifier = isEmojiSequenceModifier(cp);
  // A regional indicator with no emoji glyph renders as its ASCII
  // letter, so a flag reads as its country code instead of blank.
  const uint32_t renderCp =
      (isRegionalIndicator(cp) && !emojiHas)
          ? (uint32_t)('A' + (cp - 0x1F1E6))
          : cp;
  const bool dejaVuHas = FT_Get_Char_Index(face, renderCp) != 0;
  const bool fromEmoji = !sequenceModifier && emojiHas &&
      ((isEmojiPresentation(cp) && !vs15Text) || vs16Emoji ||
       !dejaVuHas);
  // The emoji rule wins over the family face: an icon family naming
  // an emoji-presentation codepoint is a data error, and the emoji
  // face is the platform rule. In practice icon families only ever
  // carry PUA codepoints, which DejaVu lacks, so the family branch is
  // what renders them.
  const bool fromFamily =
      famFace != nullptr && !fromEmoji && !sequenceModifier;
  // Cache key: (bold, mono, fromEmoji) in bits 56-58, the raster
  // mode (load target in bits 59-61, FORCE_AUTOHINT in bit 62) in
  // bits 59-62, the LCD phase (L3, 0..2) in bits 46-47, the family
  // id in bits 48-55, px in bits 32-45 (a font size, never ≥ 16384),
  // cp in bits 0-31. The raster-mode bits mean a load-flag change
  // cannot serve stale glyphs; the phase bits mean a glyph rendered
  // at one subpixel offset cannot serve another — the rasterization
  // depends on the phase (loadCoverageGlyph translates the outline
  // by it), while the fractional advance does not.
  uint64_t key = ((uint64_t)(isBold ? 1 : 0) << 56) |
      ((uint64_t)(isMono ? 1 : 0) << 57) |
      ((uint64_t)(fromEmoji ? 1 : 0) << 58) |
      ((uint64_t)((kCoverageLoadFlags >> 16) & 0x7) << 59) |
      ((uint64_t)((kCoverageLoadFlags & FT_LOAD_FORCE_AUTOHINT) ? 1 : 0)
       << 62) |
      ((uint64_t)(italic && !fromEmoji ? 1 : 0) << 63) |
      ((uint64_t)(phase & 0x3) << 46) | ((uint64_t)famId << 48) |
      ((uint64_t)((uint32_t)px & 0x3FFF) << 32) | cp;
  auto it = glyphCache_.find(key);
  if (it != glyphCache_.end())
    return &it->second;
  // Bound the cache: the working set is tiny (ASCII x 2 faces x a
  // handful of sizes), so clearing on overflow is safe and keeps
  // memory bounded if an app ever renders unbounded codepoints.
  if (glyphCache_.size() >= 8192)
    glyphCache_.clear();
  Glyph g;
  // Ink test: a glyph with no bitmap, no advance, or an all-zero
  // bitmap is a blank, whatever the load returned. Emoji must
  // never silently cache as one (the 2026-12-14 blank-emoji
  // report: face present, glyph load failing, empty glyph cached,
  // no fallback, no log — uniform blank including U+1F600).
  auto hasInk = [](const Glyph& glyph) {
    if (glyph.bitmap.empty() || glyph.advance26 <= 0)
      return false;
    for (uint8_t byte : glyph.bitmap)
      if (byte != 0)
        return true;
    return false;
  };
  if (sequenceModifier) {
    // Empty zero-advance glyph, cached like any other.
  } else if (fromEmoji) {
    g = loadEmojiGlyph(cp, px);
    if (!hasInk(g)) {
      // loadEmojiGlyph already logged the failure; fall back to
      // the monochrome DejaVu glyph when there is one, else to
      // DejaVu's .notdef box (charcode 0 loads glyph 0) — visible
      // either way, never blank.
      if (dejaVuHas)
        g = loadCoverageGlyph(face, renderCp, px, phase, italic);
      if (!hasInk(g)) {
        logEmojiFailure(cp, "no DejaVu fallback glyph; rendering "
                            ".notdef box");
        g = loadCoverageGlyph(face, 0, px, phase, italic);
      }
    }
  } else if (fromFamily) {
    g = loadCoverageGlyph(famFace, cp, px, phase, italic);
  } else if (dejaVuHas) {
    g = loadCoverageGlyph(face, renderCp, px, phase, italic);
    if (!hasInk(g) && isEmojiPresentation(cp)) {
      logEmojiFailure(cp, "DejaVu glyph load failed; rendering "
                          ".notdef box");
      g = loadCoverageGlyph(face, 0, px, phase, italic);
    }
  } else if (isEmojiPresentation(cp) || vs16Emoji) {
    // Neither face covers this emoji codepoint (or the emoji face
    // is missing entirely): the .notdef box with a real advance,
    // logged — not a zero-width blank. Non-emoji uncovered
    // codepoints keep the old empty glyph.
    logEmojiFailure(cp, emojiFace ? "in neither emoji nor DejaVu "
                                    "face; rendering .notdef box"
                                  : "emoji face missing and not in "
                                    "DejaVu; rendering .notdef box");
    g = loadCoverageGlyph(face, 0, px, phase, italic);
  }
  // A failed load caches as an empty zero-advance glyph, so a missing
  // codepoint is not re-loaded on every present. (Emoji codepoints
  // reach the cache only through the fallbacks above, so what
  // caches for them is never the silent blank.)
  auto inserted = glyphCache_.emplace(key, std::move(g));
  return &inserted.first->second;
}

Painter::Glyph Painter::loadCoverageGlyph(void* facePtr, uint32_t cp,
                                         float px, int phase,
                                         bool italic) {
  Glyph g;
  FT_Face face = static_cast<FT_Face>(facePtr);
  if (!face)
    return g;
  float& lastSize = glyphSizeFaces_[facePtr];
  if (lastSize != px) {
    FT_Set_Pixel_Sizes(face, 0, (FT_UInt)px);
    lastSize = px;
  }
  // L3: two-step load. FT_Load_Char loads + hints the outline
  // WITHOUT rendering (no FT_LOAD_RENDER in the flags); the outline
  // is then translated by the LCD phase — the pen's fractional
  // position quantized to 1/3 px, in 26.6 units (phase 1 = 21 =
  // 0.328 px, phase 2 = 43 = 0.672 px) — and rendered
  // FT_RENDER_MODE_LCD. This is the FreeType fractional-positioning
  // recipe (freetype.h, FT_GlyphSlotRec docs): the translate is what
  // puts the glyph at the right subpixel offset, and the
  // lsb_delta/rsb_delta below are what keep the pen advancing
  // fractionally. The translate is undone by the next load (each
  // load replaces the outline), so no state leaks between glyphs.
  if (FT_Load_Char(face, cp, kCoverageLoadFlags) != 0)
    return g;
  FT_GlyphSlot s = face->glyph;
  if (italic) {
    // Synthetic oblique (no staged oblique Sans face): shear the
    // outline x += tan(12deg) * y (y up in outline space, so tops
    // lean right). Advance/bearings from the load are untouched;
    // bitmap_left/top come from the sheared outline at render.
    FT_Matrix shear;
    shear.xx = 1 << 16;
    shear.xy = (FT_Fixed)(0.2126 * 65536);
    shear.yx = 0;
    shear.yy = 1 << 16;
    FT_Outline_Transform(&s->outline, &shear);
  }
  if (phase != 0)
    FT_Outline_Translate(&s->outline, (FT_Pos)(phase * 64 / 3), 0);
  if (FT_Render_Glyph(s, FT_RENDER_MODE_LCD) != 0)
    return g;
  // Fractional advance (26.6): the hinted advance plus the
  // left/right side-bearing deltas. With strong auto-hinting the
  // deltas are what keep inter-glyph spacing from ballooning at
  // small sizes (freetype.h: "If you use strong auto-hinting, you
  // MUST apply these delta values!"). The deltas are computed at
  // load, before the translate, so they do not depend on the phase.
  g.advance26 = (int)(s->advance.x + s->lsb_delta - s->rsb_delta);
  g.advance = g.advance26 >> 6;
  g.bitmapLeft = s->bitmap_left;
  g.bitmapTop = s->bitmap_top;
  g.width = (int)s->bitmap.width;
  g.height = (int)s->bitmap.rows;
  g.isLcd = s->bitmap.pixel_mode == FT_PIXEL_MODE_LCD;
  g.pixelWidth = g.isLcd ? g.width / 3 : g.width;
  // Copy the bitmap now: the glyph slot is reused by the next load.
  const uint8_t* src = s->bitmap.buffer;
  if (src && g.width > 0 && g.height > 0) {
    g.bitmap.resize((size_t)g.width * (size_t)g.height);
    for (int r = 0; r < g.height; r++)
      memcpy(g.bitmap.data() + (size_t)r * g.width,
             src + (size_t)r * s->bitmap.pitch, (size_t)g.width);
  }
  return g;
}

Painter::Glyph Painter::loadEmojiGlyph(uint32_t cp, float px) {
  Glyph g;
  FT_Face emoji =
      registry_ ? static_cast<FT_Face>(registry_->emojiFace()) : nullptr;
  if (!emoji) {
    logEmojiFailure(cp, "glyph load attempted with no emoji face; "
                        "falling back");
    return g;
  }
  const int emojiStrikePpem_ =
      registry_ ? registry_->emojiStrikePpem() : 0;
  if (emojiStrikePpem_ > 0) {
    // Bitmap face: only the strike size renders. Set it once, then
    // scale the strike bitmap to the requested size.
    if (glyphSizeEmoji_ != (float)emojiStrikePpem_) {
      if (FT_Set_Pixel_Sizes(emoji, 0, (FT_UInt)emojiStrikePpem_) != 0) {
        logEmojiFailure(cp, "FT_Set_Pixel_Sizes(strike) failed; "
                            "falling back");
        return g;
      }
      glyphSizeEmoji_ = (float)emojiStrikePpem_;
    }
  } else if (glyphSizeEmoji_ != px) {
    // Outline face: render at the requested size directly.
    if (FT_Set_Pixel_Sizes(emoji, 0, (FT_UInt)px) != 0) {
      logEmojiFailure(cp, "FT_Set_Pixel_Sizes failed; falling back");
      return g;
    }
    glyphSizeEmoji_ = px;
  }
  // Every failure below logs (bounded, see logEmojiFailure) and
  // returns the empty glyph; glyphFor then substitutes the DejaVu
  // glyph or the .notdef box. Before this, a failed load cached
  // silently as a zero-width blank.
  const FT_Error loadErr =
      FT_Load_Char(emoji, cp, FT_LOAD_RENDER | FT_LOAD_COLOR);
  if (loadErr != 0) {
    char what[96];
    snprintf(what, sizeof(what),
             "FT_Load_Char failed (FreeType error %d); falling back",
             (int)loadErr);
    logEmojiFailure(cp, what);
    return g;
  }
  FT_GlyphSlot s = emoji->glyph;
  const float factor =
      emojiStrikePpem_ > 0 ? px / (float)emojiStrikePpem_ : 1.0f;
  const int srcW = (int)s->bitmap.width;
  const int srcH = (int)s->bitmap.rows;
  if (srcW <= 0 || srcH <= 0 || !s->bitmap.buffer) {
    logEmojiFailure(cp, "loaded with an empty bitmap; falling back");
    return g;
  }
  const bool isBgra = s->bitmap.pixel_mode == FT_PIXEL_MODE_BGRA;
  const int channels = isBgra ? 4 : 1;
  int dw = 0, dh = 0;
  std::vector<uint8_t> scaled;
  if (!scaleBitmap(s->bitmap.buffer, srcW, srcH, (int)s->bitmap.pitch,
                   channels, factor, scaled, dw, dh)) {
    logEmojiFailure(cp, "bitmap scale failed; falling back");
    return g;
  }
  g.advance26 = (int)lroundf((float)s->advance.x * factor);
  g.advance = g.advance26 >> 6;
  g.pixelWidth = dw;
  g.bitmapLeft = (int)lroundf((float)s->bitmap_left * factor);
  g.bitmapTop = (int)lroundf((float)s->bitmap_top * factor);
  g.width = dw;
  g.height = dh;
  g.bitmap = std::move(scaled);
  g.isColor = isBgra;
  return g;
}

const Painter::GlyphBitmap* Painter::glyphBitmap(uint32_t cp, float size,
                                                 bool bold, bool mono,
                                                 const std::string& family,
                                                 int phase, bool italic) {
  const Glyph* g = glyphFor(cp, size, bold, mono, family, phase, italic);
  if (!g)
    return nullptr;
  glyphBitmapScratch_.advance = g->advance;
  glyphBitmapScratch_.advance26 = g->advance26;
  glyphBitmapScratch_.bitmapLeft = g->bitmapLeft;
  glyphBitmapScratch_.bitmapTop = g->bitmapTop;
  glyphBitmapScratch_.width = g->width;
  glyphBitmapScratch_.height = g->height;
  glyphBitmapScratch_.bitmap =
      g->bitmap.empty() ? nullptr : g->bitmap.data();
  glyphBitmapScratch_.isColor = g->isColor;
  glyphBitmapScratch_.isLcd = g->isLcd;
  glyphBitmapScratch_.pixelWidth = g->pixelWidth;
  return &glyphBitmapScratch_;
}

const Painter::ImagePixels* Painter::imagePixels(const std::string& path) {
  auto img = loadImage(path);
  if (!img || img->w <= 0 || img->h <= 0)
    return nullptr;
  imagePixelsScratch_.w = img->w;
  imagePixelsScratch_.h = img->h;
  imagePixelsScratch_.rgba = img->rgba.data();
  return &imagePixelsScratch_;
}

void Painter::liveSurfaceClose(LiveSurface& s) {
  if (s.map)
    munmap(s.map, s.shmSize);
  if (s.fd >= 0)
    close(s.fd);
  s.map = nullptr;
  s.fd = -1;
}

bool Painter::liveSurfaceOpen(LiveSurface& s) {
  if (s.map != nullptr)
    return true;
  long long now = nowMs();
  if (now < s.nextRetryMs)
    return false;
  int fd = shm_open(s.name.c_str(), O_RDONLY, 0);
  if (fd < 0) {
    // No segment yet (stream not started): retry at most twice a
    // second instead of on every present.
    s.nextRetryMs = now + 500;
    return false;
  }
  void* map = mmap(nullptr, s.shmSize, PROT_READ, MAP_SHARED, fd, 0);
  if (map == MAP_FAILED) {
    close(fd);
    s.nextRetryMs = now + 500;
    return false;
  }
  s.fd = fd;
  s.map = map;
  return true;
}

uint64_t Painter::liveSurfaceSeq(LiveSurface& s) {
  if (!liveSurfaceOpen(s))
    return 0;
  const cam_frame_header* h = static_cast<const cam_frame_header*>(s.map);
  if (h->magic != s.magic)
    return 0;
  uint32_t seq = cam_frame_read_seq(h);
  long long now = nowMs();
  if (seq != s.seqSeen) {
    s.seqSeen = seq;
    s.lastAdvanceMs = now;
    s.lastSeqAdvanceMs = now;
  } else if (s.lastAdvanceMs != 0 && now - s.lastAdvanceMs > 1000) {
    if (s.staticFrame) {
      // A still map is the normal state, not a stall: dropping the
      // mapping here would blank/repaint a static map every second.
      // The one real hazard is a replaced segment (MapView unmount
      // unlinks, remount recreates under the same name) leaving this
      // mapping on the old, unlinked segment painting a stale map
      // forever. Inode-check instead: same segment, keep painting
      // and check again in a second; a different segment, adopt it
      // in place (no seq-0 blip, no blank present).
      s.lastAdvanceMs = now;
      int fd = shm_open(s.name.c_str(), O_RDONLY, 0);
      if (fd < 0) {
        if (s.expireStale && s.lastSeqAdvanceMs != 0 &&
            now - s.lastSeqAdvanceMs > 2000) {
          s.current = -1;
          s.seq = 0;
          s.mountBaselineSet = false;
          return 0;
        }
        return seq; // unmounted, not yet remounted: keep last frame
      }
      struct stat cur {};
      struct stat nxt {};
      bool same = s.fd >= 0 && fstat(s.fd, &cur) == 0 &&
                  fstat(fd, &nxt) == 0 && cur.st_dev == nxt.st_dev &&
                  cur.st_ino == nxt.st_ino;
      if (same) {
        close(fd);
        return seq;
      }
      void* map = mmap(nullptr, s.shmSize, PROT_READ, MAP_SHARED, fd, 0);
      if (map == MAP_FAILED) {
        close(fd);
        return seq;
      }
      liveSurfaceClose(s);
      s.fd = fd;
      s.map = map;
      s.seqSeen = 0;
      s.seq = 0;
      s.current = -1;
      s.mountBaselineSet = false;
      s.lastSeqAdvanceMs = 0;
      return liveSurfaceSeq(s);
    }
    // No new frame for a second: the segment may have been replaced
    // (daemon restart) while this mapping points at the old, unlinked
    // one. Drop it and re-open on the next call; the cached frame
    // stays usable until the new segment's first frame lands.
    liveSurfaceClose(s);
    s.nextRetryMs = now;
    s.seqSeen = 0;
    s.lastAdvanceMs = 0;
    s.seq = 0;
    s.current = -1;
    return 0;
  }
  return seq;
}

const Painter::ImagePixels* Painter::liveSurfaceScratch(LiveSurface& s) {
  Image& img = s.staging[s.current];
  liveImageScratch_.w = img.w;
  liveImageScratch_.h = img.h;
  liveImageScratch_.rgba = img.rgba.data();
  liveImageScratch_.seq = s.seq;
  return &liveImageScratch_;
}

const Painter::ImagePixels* Painter::liveSurfacePixels(LiveSurface& s) {
  if (!liveSurfaceOpen(s)) {
    if (s.expireStale && s.lastSeqAdvanceMs != 0 &&
        nowMs() - s.lastSeqAdvanceMs > 2000) {
      s.current = -1;
      s.seq = 0;
      s.mountBaselineSet = false;
    }
    return s.current >= 0 ? liveSurfaceScratch(s) : nullptr;
  }
  const cam_frame_header* h = static_cast<const cam_frame_header*>(s.map);
  uint32_t s1 = cam_frame_read_seq(h);
  if (s.expireStale && h->magic == s.magic && (s1 & 1u) == 0) {
    long long now = nowMs();
    if (!s.mountBaselineSet) {
      // First frame seen on this mount may predate the app
      // (previous game, same surface id): baseline it, paint
      // only once seq advances past it.
      s.mountBaselineSet = true;
      s.mountSeq = s1;
      if (s1 != 0 && s.current < 0)
        return nullptr;
    } else if (s1 == s.mountSeq && s.current < 0) {
      return nullptr;
    }
    // Remount after an absence (app switch, same surface id):
    // a seq that has not moved since the last request >1s ago
    // is the previous game's frame, not this app's.
    if (s.lastRequestMs != 0 && now - s.lastRequestMs > 1000 &&
        s1 != 0 && s1 == s.lastRequestSeq) {
      s.current = -1;
      s.seq = 0;
      s.mountBaselineSet = true;
      s.mountSeq = s1;
      s.lastRequestMs = now;
      return nullptr;
    }
    s.lastRequestMs = now;
    s.lastRequestSeq = s1;
    if (s1 != s.seq && s.current >= 0)
      s.lastSeqAdvanceMs = now;
    if (s.current >= 0 && s1 == s.seq && s.lastSeqAdvanceMs != 0 &&
        now - s.lastSeqAdvanceMs > 2000) {
      s.current = -1;
      s.seq = 0;
      s.mountBaselineSet = true;
      s.mountSeq = s1;
      return nullptr;
    }
  }
  if ((s1 & 1u) != 0)
    return s.current >= 0 ? liveSurfaceScratch(s) : nullptr;
  if (s1 == s.seq && s.current >= 0)
    return liveSurfaceScratch(s);
  if (h->magic != s.magic || s1 == 0)
    return s.current >= 0 ? liveSurfaceScratch(s) : nullptr;
  uint32_t w = h->width, hh = h->height;
  if (w < 16 || hh < 16 || w > (uint32_t)s.maxW || hh > (uint32_t)s.maxH ||
      (!s.allowOddDims && ((w % 2) != 0 || (hh % 2) != 0)))
    return s.current >= 0 ? liveSurfaceScratch(s) : nullptr;
  // Copy into the non-current staging buffer: a torn read must
  // never overwrite the last good frame.
  int next = s.current < 0 ? 0 : 1 - s.current;
  Image& dst = s.staging[next];
  dst.w = (int)w;
  dst.h = (int)hh;
  dst.rgba.resize((size_t)w * hh * 4);
  memcpy(dst.rgba.data(), cam_frame_pixels(h), (size_t)w * hh * 4);
  __atomic_thread_fence(__ATOMIC_ACQUIRE);
  uint32_t s2 = cam_frame_read_seq(h);
  if (s1 != s2)
    return s.current >= 0 ? liveSurfaceScratch(s) : nullptr;
  s.current = next;
  s.seq = s1;
  s.lastSeqAdvanceMs = nowMs();
  return liveSurfaceScratch(s);
}

uint64_t Painter::liveCameraSeq() { return liveSurfaceSeq(liveCamera_); }

const Painter::ImagePixels* Painter::liveCameraPixels() {
  return liveSurfacePixels(liveCamera_);
}

Painter::LiveSurface* Painter::liveVideoSurface(const std::string& name) {
  auto it = liveVideos_.find(name);
  if (it != liveVideos_.end())
    return &it->second;
  if (!isLiveVideoName(name))
    return nullptr;
  if (liveVideos_.size() >= VIDEO_MAX_VIDEOS)
    return nullptr;
  auto inserted = liveVideos_.emplace(
      name, LiveSurface(name, VIDEO_FRAME_MAGIC, VIDEO_FRAME_MAX_W,
                        VIDEO_FRAME_MAX_H, VIDEO_SHM_SIZE));
  return &inserted.first->second;
}

uint64_t Painter::liveVideoSeq(const std::string& name) {
  LiveSurface* s = liveVideoSurface(name);
  if (!s)
    return 0;
  return liveSurfaceSeq(*s);
}

const Painter::ImagePixels* Painter::liveVideoPixels(
    const std::string& name) {
  LiveSurface* s = liveVideoSurface(name);
  if (!s)
    return nullptr;
  return liveSurfacePixels(*s);
}

std::unordered_map<std::string, uint64_t> Painter::liveVideoSeqs() {
  std::unordered_map<std::string, uint64_t> out;
  for (auto& kv : liveVideos_)
    out[kv.first] = liveSurfaceSeq(kv.second);
  return out;
}

Painter::LiveSurface* Painter::liveMapSurface(const std::string& name) {
  auto it = liveMaps_.find(name);
  if (it != liveMaps_.end())
    return &it->second;
  if (!isLiveMapName(name))
    return nullptr;
  if (liveMaps_.size() >= MAP_MAX_MAPS)
    return nullptr;
  auto inserted = liveMaps_.emplace(
      name, LiveSurface(name, MAP_FRAME_MAGIC, MAP_FRAME_MAX_W,
                        MAP_FRAME_MAX_H, MAP_SHM_SIZE,
                        /*staticFrame=*/true));
  return &inserted.first->second;
}

uint64_t Painter::liveMapSeq(const std::string& name) {
  LiveSurface* s = liveMapSurface(name);
  if (!s)
    return 0;
  return liveSurfaceSeq(*s);
}

const Painter::ImagePixels* Painter::liveMapPixels(
    const std::string& name) {
  LiveSurface* s = liveMapSurface(name);
  if (!s)
    return nullptr;
  return liveSurfacePixels(*s);
}

std::unordered_map<std::string, uint64_t> Painter::liveMapSeqs() {
  std::unordered_map<std::string, uint64_t> out;
  for (auto& kv : liveMaps_)
    out[kv.first] = liveSurfaceSeq(kv.second);
  return out;
}

Painter::LiveSurface* Painter::liveWebSurface(const std::string& name) {
  auto it = liveWebs_.find(name);
  if (it != liveWebs_.end())
    return &it->second;
  if (!isLiveWebName(name))
    return nullptr;
  if (liveWebs_.size() >= WEB_MAX_VIEWS)
    return nullptr;
  auto inserted = liveWebs_.emplace(
      name, LiveSurface(name, WEB_FRAME_MAGIC, WEB_FRAME_MAX_W,
                        WEB_FRAME_MAX_H, WEB_SHM_SIZE,
                        /*staticFrame=*/true, /*allowOddDims=*/true));
  return &inserted.first->second;
}

uint64_t Painter::liveWebSeq(const std::string& name) {
  LiveSurface* s = liveWebSurface(name);
  if (!s)
    return 0;
  return liveSurfaceSeq(*s);
}

const Painter::ImagePixels* Painter::liveWebPixels(
    const std::string& name) {
  LiveSurface* s = liveWebSurface(name);
  if (!s)
    return nullptr;
  return liveSurfacePixels(*s);
}

std::unordered_map<std::string, uint64_t> Painter::liveWebSeqs() {
  std::unordered_map<std::string, uint64_t> out;
  for (auto& kv : liveWebs_)
    out[kv.first] = liveSurfaceSeq(kv.second);
  return out;
}

Painter::LiveSurface* Painter::liveGameSurface(const std::string& name) {
  auto it = liveGames_.find(name);
  if (it != liveGames_.end())
    return &it->second;
  if (!isLiveGameName(name))
    return nullptr;
  if (liveGames_.size() >= GAME_MAX_SURFACES)
    return nullptr;
  auto inserted = liveGames_.emplace(
      name, LiveSurface(name, GAME_FRAME_MAGIC, GAME_FRAME_MAX_W,
                        GAME_FRAME_MAX_H, GAME_SHM_SIZE,
                        /*staticFrame=*/true, /*allowOddDims=*/true,
                        /*expireStale=*/true));
  return &inserted.first->second;
}

uint64_t Painter::liveGameSeq(const std::string& name) {
  LiveSurface* s = liveGameSurface(name);
  if (!s)
    return 0;
  return liveSurfaceSeq(*s);
}

const Painter::ImagePixels* Painter::liveGamePixels(
    const std::string& name) {
  LiveSurface* s = liveGameSurface(name);
  if (!s)
    return nullptr;
  return liveSurfacePixels(*s);
}

std::unordered_map<std::string, uint64_t> Painter::liveGameSeqs() {
  std::unordered_map<std::string, uint64_t> out;
  for (auto& kv : liveGames_)
    out[kv.first] = liveSurfaceSeq(kv.second);
  return out;
}

float Painter::measureTextWidth(const std::string& text, float size,
                                bool bold, float tracking, bool mono,
                                const std::string& family) {
  float w = 0;
  size_t i = 0;
  while (i < text.size()) {
    uint32_t cp = 0;
    i += utf8Decode(text, i, cp);
    if (cp == '\n')
      break;
    // VS16/VS15 steering: a variation selector after the base is
    // consumed here (it adds no advance and no tracking of its
    // own) and steers the base glyph's face via the phase high
    // bits — ❤️ measures as the colour heart, ☀︎ as the text sun.
    int steer = 0;
    if (i < text.size()) {
      uint32_t next = 0;
      const size_t n = utf8Decode(text, i, next);
      if (next == 0xFE0F) {
        steer = 4;
        i += n;
      } else if (next == 0xFE0E) {
        steer = 8;
        i += n;
      }
    }
    // L3: fractional advances (26.6) — the pen accumulates
    // advance26, so spacing is subpixel. Phase 0 here: the
    // fractional advance does not depend on the LCD phase.
    const Glyph* g = glyphFor(cp, size, bold, mono, family, steer);
    if (g) {
      w += (float)g->advance26 / 64.0f;
      // Tracking is per grapheme: sequence modifiers (ZWJ, skin
      // tones, keycap, tags) add neither advance nor tracking.
      if (!isEmojiSequenceModifier(cp))
        w += tracking;
    }
  }
  return w;
}

float Painter::measureTextHeight(const std::string& text, float size,
                                 bool bold, float maxWidth,
                                 float lineHeight, float tracking,
                                 bool mono, const std::string& family) {
  // One line height, or the wrapped height when maxWidth wraps.
  // lineHeight is the caller's per-line height (px); 0 keeps the
  // legacy 1.25 x size factor the C++ paths used before the system
  // type scale existed.
  float lineH = lineHeight > 0 ? lineHeight : size * 1.25f;
  if (maxWidth <= 0)
    return lineH;
  // Greedy word wrap count.
  float w = 0;
  int lines = 1;
  size_t i = 0;
  std::string word;
  auto flushWord = [&](bool last) {
    float ww = measureTextWidth(word, size, bold, tracking, mono, family);
    if (w > 0 && w + ww > maxWidth) {
      lines++;
      w = ww;
    } else {
      w += ww;
    }
    word.clear();
    (void)last;
  };
  while (i < text.size()) {
    uint32_t cp = 0;
    size_t n = utf8Decode(text, i, cp);
    if (cp == '\n') {
      flushWord(false);
      lines++;
      w = 0;
      i += n;
      continue;
    }
    if (cp == ' ') {
      flushWord(false);
      w += measureTextWidth(" ", size, bold, tracking, mono, family);
      i += n;
      continue;
    }
    word.append(text, i, n);
    i += n;
  }
  flushWord(true);
  return lineH * lines;
}

void Painter::drawText(const DrawOp& op) {
  if ((!ftFace_ && !ftFaceMono_) || !pixels_)
    return;
  float lineH = op.lineHeight > 0 ? op.lineHeight : op.fontSize * 1.25f;
  // Split into lines on \n.
  std::vector<std::string> lines;
  {
    size_t start = 0;
    for (size_t i = 0; i <= op.text.size(); i++) {
      if (i == op.text.size() || op.text[i] == '\n') {
        lines.push_back(op.text.substr(start, i - start));
        start = i + 1;
      }
    }
  }
  for (size_t li = 0; li < lines.size(); li++) {
    const std::string& line = lines[li];
    float lw = measureTextWidth(line, op.fontSize, op.fontBold,
                                op.letterSpacing, op.fontMono,
                                op.fontFamily);
    float lx = op.x;
    if (op.align == 1)
      lx = op.x + (op.w - lw) / 2;
    else if (op.align == 2)
      lx = op.x + op.w - lw;
    float baseline = op.y + li * lineH + op.fontSize; // approx ascent
    // L3: the pen is 26.6 fixed point (1/64 px), seeded from the
    // measured line origin — the same seed the presenter uses, so
    // the two paths place glyphs identically (P8). The fractional
    // part of the pen selects the LCD subpixel phase (0..2, one
    // third of a pixel each); a glyph whose pen sits at 2/3 px
    // renders its outline shifted 2/3 px right, so the text no
    // longer snaps to whole-pixel columns.
    FT_Pos pen26 = (FT_Pos)lroundf(lx * 64.0f);
    const FT_Pos tracking26 = (FT_Pos)lroundf(op.letterSpacing * 64.0f);
    size_t i = 0;
    while (i < line.size()) {
      uint32_t cp = 0;
      i += utf8Decode(line, i, cp);
      // VS16/VS15 steering, consumed exactly as in
      // measureTextWidth so measure and draw agree (❤️ colour,
      // ☀︎ text); the selector itself never draws or advances.
      int steer = 0;
      if (i < line.size()) {
        uint32_t next = 0;
        const size_t n = utf8Decode(line, i, next);
        if (next == 0xFE0F) {
          steer = 4;
          i += n;
        } else if (next == 0xFE0E) {
          steer = 8;
          i += n;
        }
      }
      // LCD phase from the pen's fractional part, rounded to the
      // nearest third: phase 3 wraps to phase 0 of the next pixel.
      FT_Pos penInt = pen26 >> 6;
      int phase = (int)(((pen26 & 63) * 3 + 32) >> 6);
      if (phase == 3) {
        phase = 0;
        penInt += 1;
      }
      // Blit the cached rasterization: glyphFor loads + renders only
      // on first use of this (face, size, codepoint, phase).
      const Glyph* g = glyphFor(cp, op.fontSize, op.fontBold, op.fontMono,
                                op.fontFamily, phase | steer,
                                op.fontItalic);
      if (!g)
        continue;
      int gx = (int)penInt + g->bitmapLeft;
      int gy = (int)floorf(baseline) - g->bitmapTop;
      if (g->isColor) {
        // Color glyph: blit the stored BGRA bytes directly with no
        // text-color tint — the bitmap's own colors are the output.
        // BGRA byte order: [B, G, R, A].
        for (int row = 0; row < g->height; row++) {
          for (int col = 0; col < g->width; col++) {
            const uint8_t* px4 =
                g->bitmap.data() + ((size_t)row * g->width + col) * 4;
            if (px4[3])
              blendPixelRgba(gx + col, gy + row, px4[2], px4[1], px4[0],
                             (uint8_t)(px4[3] * op.opacity));
          }
        }
      } else if (g->isLcd) {
        // LCD glyph: the bitmap is width = 3*pixelWidth bytes per
        // row, one per subpixel channel (R,G,B per pixel column).
        // Blend each channel with its own coverage, gamma-correct
        // per L2 — this is what makes the stem solid without
        // color fringing.
        for (int row = 0; row < g->height; row++) {
          for (int col = 0; col < g->pixelWidth; col++) {
            const uint8_t* px3 =
                g->bitmap.data() + (size_t)row * g->width + col * 3;
            if (px3[0] || px3[1] || px3[2])
              blendPixelLcd(gx + col, gy + row, op.color, px3[0], px3[1],
                            px3[2]);
          }
        }
      } else {
        for (int row = 0; row < g->height; row++) {
          for (int col = 0; col < g->width; col++) {
            uint8_t cov = g->bitmap[(size_t)row * g->width + col];
            if (cov)
              blendPixel(gx + col, gy + row, op.color, cov);
          }
        }
      }
      // Tracking per grapheme, matching measureTextWidth:
      // sequence modifiers advance the pen by nothing at all.
      pen26 += g->advance26 +
          (isEmojiSequenceModifier(cp) ? 0 : tracking26);
    }
  }
}

std::shared_ptr<Painter::Image> Painter::loadImage(const std::string& path) {
  // Revalidate a cached entry against the file: a remote re-fetch
  // (Reload) rewrites the cache file under the same path, so the
  // painter must serve the new bytes, not the stale decode. A
  // deleted file drops the entry (paints nothing). A miss is never
  // cached, so a file that lands after the mount (the fetch
  // completing) is picked up on the next paint. Revalidation is
  // throttled to once a second per entry — stat() per image per
  // scroll frame was measurable frame cost in photo/feed lists.
  const long long nowMs = (long long)std::chrono::duration_cast<
      std::chrono::milliseconds>(
      std::chrono::steady_clock::now().time_since_epoch())
      .count();
  for (size_t i = 0; i < imageCache_.size(); i++) {
    if (imageCache_[i].path != path)
      continue;
    CachedImage entry = imageCache_[i];
    if (nowMs - entry.lastCheckMs >= 1000) {
      struct stat st {};
      bool haveStat = ::stat(path.c_str(), &st) == 0;
      if (!haveStat ||
          entry.mtimeSec != static_cast<long long>(st.st_mtim.tv_sec) ||
          entry.mtimeNsec != static_cast<long long>(st.st_mtim.tv_nsec) ||
          entry.size != static_cast<long long>(st.st_size)) {
        imageCacheBytes_ -= entry.image ? entry.image->rgba.size() : 0;
        imageCache_.erase(imageCache_.begin() + (long)i);
        break;
      }
      entry.lastCheckMs = nowMs;
    }
    // LRU: move hit to the back.
    imageCache_.erase(imageCache_.begin() + (long)i);
    imageCache_.push_back(entry);
    return entry.image;
  }
  struct stat st {};
  bool haveStat = ::stat(path.c_str(), &st) == 0;
  auto img = std::make_shared<Image>();
  DecodedImage decoded;
  if (!decodeImageFile(path, decoded))
    return nullptr;
  img->w = decoded.w;
  img->h = decoded.h;
  img->rgba = std::move(decoded.rgba);
  CachedImage entry;
  entry.path = path;
  entry.image = img;
  entry.lastCheckMs = nowMs;
  if (haveStat) {
    entry.mtimeSec = static_cast<long long>(st.st_mtim.tv_sec);
    entry.mtimeNsec = static_cast<long long>(st.st_mtim.tv_nsec);
    entry.size = static_cast<long long>(st.st_size);
  }
  imageCacheBytes_ += img->rgba.size();
  imageCache_.push_back(std::move(entry));
  // Byte cap 128 MiB + entry cap: evict least-recently-used.
  while (imageCache_.size() > 1 &&
         (imageCacheBytes_ > 128u * 1024 * 1024 ||
          imageCache_.size() > 256)) {
    imageCacheBytes_ -=
        imageCache_.front().image ? imageCache_.front().image->rgba.size() : 0;
    imageCache_.erase(imageCache_.begin());
  }
  return img;
}

void Painter::blitRgba(const uint8_t* rgba, int iw, int ih,
                       const DrawOp& op) {
  if (!rgba || iw <= 0 || ih <= 0 || !pixels_)
    return;
  // Cover-fit (opt-in via op.cover, CSS object-fit: cover): crop the
  // source to the target aspect — center-crop the overflow — instead
  // of stretching the full source onto the full target rect. The
  // cropped rect is what the target maps onto, so the image fills
  // the box edge to edge with its aspect preserved. Default (cover
  // off) is the legacy stretch.
  // Fit + position (cover/contain/center/scale-down/stretch with
  // object-position): shared geometry with the GPU presenter.
  // Legacy ops that only set cover map to fit 1 centred.
  int fit = op.imageFit != 0 ? op.imageFit : (op.cover ? 1 : 0);
  ImageFitRect fr = resolveImageFit(op.x, op.y, op.w, op.h, iw, ih, fit,
                                    op.imagePosX, op.imagePosY);
  float srcX = fr.srcX, srcY = fr.srcY, srcW = fr.srcW, srcH = fr.srcH;
  if (fr.dstW <= 0 || fr.dstH <= 0)
    return;
  // Bilinear sampling (dock redesign: icons magnify, so icon art is
  // drawn at non-native sizes — nearest-neighbour would crunch it).
  // Premultiplied-alpha interpolation keeps transparent edges clean.
  // At exactly 1:1 scale the sample lands on texel centres, so
  // unmagnified art reproduces the source pixels exactly.
  auto texel = [&](int ix, int iy) {
    ix = std::min(std::max(ix, 0), iw - 1);
    iy = std::min(std::max(iy, 0), ih - 1);
    return rgba + ((size_t)iy * iw + ix) * 4;
  };
  if (op.opacity <= 0 || op.w <= 0 || op.h <= 0)
    return;
  // Image blur taps area-average (integral image, premultiplied):
  // point taps spaced radius/2 apart alias detail into visible
  // squares — the CPU twin of the presenter mip-bias fix
  // (2027-01-01). Built once per blurred blit; each tap is then
  // an O(1) box average over a radius-sized footprint.
  std::vector<double> blurIntegral;
  if (op.imageBlurRadius > 0) {
    blurIntegral.assign((size_t)(iw + 1) * (ih + 1) * 4, 0.0);
    for (int yy = 0; yy < ih; yy++) {
      double run[4] = {0, 0, 0, 0};
      for (int xx = 0; xx < iw; xx++) {
        const uint8_t* px = rgba + ((size_t)yy * iw + xx) * 4;
        double pa = px[3] / 255.0;
        run[0] += px[0] * pa;
        run[1] += px[1] * pa;
        run[2] += px[2] * pa;
        run[3] += pa;
        double* dst = &blurIntegral[((size_t)(yy + 1) * (iw + 1) + xx + 1) * 4];
        const double* above =
            &blurIntegral[((size_t)yy * (iw + 1) + xx + 1) * 4];
        for (int k = 0; k < 4; k++)
          dst[k] = above[k] + run[k];
      }
    }
  }
  auto blurBoxAvg = [&](float cx, float cy, float boxW, float boxH,
                        float& outR, float& outG, float& outB,
                        float& outA) {
    int xLo = std::min(iw - 1, std::max(0, (int)lroundf(cx + 0.5f - boxW / 2)));
    int xHi = std::min(iw, std::max(1, (int)lroundf(cx + 0.5f + boxW / 2)));
    int yLo = std::min(ih - 1, std::max(0, (int)lroundf(cy + 0.5f - boxH / 2)));
    int yHi = std::min(ih, std::max(1, (int)lroundf(cy + 0.5f + boxH / 2)));
    if (xHi <= xLo)
      xHi = std::min(iw, xLo + 1);
    if (yHi <= yLo)
      yHi = std::min(ih, yLo + 1);
    const double* d = &blurIntegral[((size_t)yHi * (iw + 1) + xHi) * 4];
    const double* b = &blurIntegral[((size_t)yLo * (iw + 1) + xHi) * 4];
    const double* c = &blurIntegral[((size_t)yHi * (iw + 1) + xLo) * 4];
    const double* a = &blurIntegral[((size_t)yLo * (iw + 1) + xLo) * 4];
    double area = (double)(xHi - xLo) * (yHi - yLo);
    outR = (float)((d[0] - b[0] - c[0] + a[0]) / area);
    outG = (float)((d[1] - b[1] - c[1] + a[1]) / area);
    outB = (float)((d[2] - b[2] - c[2] + a[2]) / area);
    outA = (float)((d[3] - b[3] - c[3] + a[3]) / area);
  };
  Affine inv;
  if (!op.transform.inverse(inv))
    return;
  float bx, by, bw, bh;
  op.transform.bounds(op.x, op.y, op.w, op.h, bx, by, bw, bh);
  int x0 = std::max(0, (int)floorf(bx));
  int y0 = std::max(0, (int)floorf(by));
  int x1 = std::min(width_, (int)ceilf(bx + bw));
  int y1 = std::min(height_, (int)ceilf(by + bh));
  for (int y = y0; y < y1; y++) {
    for (int x = x0; x < x1; x++) {
      // Destination centre -> layout space; outside the op rect
      // (rotated corners) paints nothing.
      float lx, ly;
      inv.apply(x + 0.5f, y + 0.5f, lx, ly);
      if (lx < op.x || ly < op.y || lx >= op.x + op.w ||
          ly >= op.y + op.h)
        continue;
      if (lx < fr.dstX || ly < fr.dstY || lx >= fr.dstX + fr.dstW ||
          ly >= fr.dstY + fr.dstH)
        continue;
      float sx = srcX + (lx - fr.dstX) / fr.dstW * srcW - 0.5f;
      float sy = srcY + (ly - fr.dstY) / fr.dstH * srcH - 0.5f;
      float a = 0, r = 0, g = 0, b = 0;
      // Minification AA: one destination pixel covers footX x footY
      // source texels (a 256px icon in a 56px dock tile covers
      // ~4.6). Point/bilinear sampling there aliases — detail
      // crunches and shimmers while magnifying. Integrate the
      // footprint area (premultiplied) instead; sub-sample stride
      // caps the cost at 8x8 taps for huge photos.
      float invScale = inv.scale();
      float footX = srcW / fr.dstW * invScale;
      float footY = srcH / fr.dstH * invScale;
      if (footX > 1.25f || footY > 1.25f) {
        float xLo = sx + 0.5f - footX / 2, xHi = sx + 0.5f + footX / 2;
        float yLo = sy + 0.5f - footY / 2, yHi = sy + 0.5f + footY / 2;
        int stepX = std::max(1, (int)ceilf(footX / 8.0f));
        int stepY = std::max(1, (int)ceilf(footY / 8.0f));
        float wSum = 0;
        for (int iy = (int)floorf(yLo); iy < (int)ceilf(yHi); iy += stepY) {
          float wy = std::min(yHi, iy + (float)stepY) -
                     std::max(yLo, (float)iy);
          if (wy <= 0)
            continue;
          for (int ix = (int)floorf(xLo); ix < (int)ceilf(xHi);
               ix += stepX) {
            float wx = std::min(xHi, ix + (float)stepX) -
                       std::max(xLo, (float)ix);
            if (wx <= 0)
              continue;
            const uint8_t* px = texel(ix, iy);
            float w = wx * wy;
            float pa = px[3] / 255.0f;
            wSum += w;
            a += w * pa;
            r += w * px[0] * pa;
            g += w * px[1] * pa;
            b += w * px[2] * pa;
          }
        }
        if (wSum > 0) {
          a /= wSum;
          r /= wSum;
          g /= wSum;
          b /= wSum;
        }
      } else {
        int ix = (int)floorf(sx);
        int iy = (int)floorf(sy);
        float fx = sx - (float)ix;
        float fy = sy - (float)iy;
        const uint8_t* ps[4] = {texel(ix, iy), texel(ix + 1, iy),
                                texel(ix, iy + 1), texel(ix + 1, iy + 1)};
        float ws[4] = {(1 - fx) * (1 - fy), fx * (1 - fy),
                       (1 - fx) * fy, fx * fy};
        for (int k = 0; k < 4; k++) {
          float pa = ps[k][3] / 255.0f;
          a += ws[k] * pa;
          r += ws[k] * ps[k][0] * pa;
          g += ws[k] * ps[k][1] * pa;
          b += ws[k] * ps[k][2] * pa;
        }
      }
      if (op.imageBlurRadius > 0) {
        // RN blurRadius: 5x5 gaussian taps in source space, radius
        // converted from destination px, each tap area-averaged
        // over a radius-sized box (integral image above) instead
        // of point-sampled. Premultiplied like above.
        float brx = op.imageBlurRadius * srcW / std::max(1.0f, fr.dstW);
        float bry = op.imageBlurRadius * srcH / std::max(1.0f, fr.dstH);
        float ba=0,br=0,bg=0,bb=0,wsum=0;
        for(int j=-2;j<=2;j++) for(int i=-2;i<=2;i++){
          float gw=expf(-(float)(i*i+j*j)/2.0f);
          float tr,tg,tb,ta;
          blurBoxAvg(sx+i*brx/2, sy+j*bry/2, std::max(1.0f,brx),
                     std::max(1.0f,bry), tr, tg, tb, ta);
          wsum+=gw; ba+=gw*ta; br+=gw*tr; bg+=gw*tg; bb+=gw*tb;
        }
        a=ba/wsum; r=br/wsum; g=bg/wsum; b=bb/wsum;
      }
      if (a <= 0.001f)
        continue;
      uint8_t cr = (uint8_t)std::min(255.0f, r / a + 0.5f);
      uint8_t cg = (uint8_t)std::min(255.0f, g / a + 0.5f);
      uint8_t cb = (uint8_t)std::min(255.0f, b / a + 0.5f);
      float tintAlpha = 1.0f;
      if (op.hasImageTint) {
        cr = (op.imageTint >> 24) & 0xff;
        cg = (op.imageTint >> 16) & 0xff;
        cb = (op.imageTint >> 8) & 0xff;
        tintAlpha = (op.imageTint & 0xff) / 255.0f;
      }
      uint8_t ca = (uint8_t)std::min(255.0f, a * 255.0f * op.opacity * tintAlpha + 0.5f);
      uint32_t color = ((uint32_t)cr << 24) | ((uint32_t)cg << 16) |
                       ((uint32_t)cb << 8) | ca;
      // borderRadius on the Image (op.radius): mask the blit to
      // the rounded rect, AA on the edge — an avatar with radius
      // = half its size paints as a circle, not a square. Radius
      // 0 keeps the historical full-rect blit.
      uint8_t cov = 255;
      if (op.radius > 0 || op.hasPerCornerRadii()) {
        float radii[4];
        opRadii(op, radii);
        float rc = roundedRectCoverage(lx, ly, op.x, op.y, op.w, op.h, radii);
        if (rc <= 0.0f)
          continue;
        cov = (uint8_t)(rc * 255.0f);
      }
      blendPixel(x, y, color, cov);
    }
  }
}

void Painter::drawImage(const DrawOp& op) {
  auto img = loadImage(op.asset);
  if (!img || img->w <= 0 || img->h <= 0 || !pixels_)
    return;
  blitRgba(img->rgba.data(), img->w, img->h, op);
}

void Painter::drawLiveImage(const DrawOp& op) {
  // No frame yet (stream not started, or the first frame has not
  // landed): draw nothing — the app's placeholder behind it stays
  // visible instead of a stale or half-written frame.
  const ImagePixels* img = liveCameraPixels();
  if (!img || img->w <= 0 || img->h <= 0 || img->rgba == nullptr ||
      !pixels_)
    return;
  blitRgba(img->rgba, img->w, img->h, op);
}

void Painter::drawLiveVideoImage(const DrawOp& op) {
  // Same contract as drawLiveImage: no frame yet (video not opened,
  // or the first frame has not landed) draws nothing — the app's
  // placeholder behind it stays visible. An asset that is not a
  // legal video segment name paints nothing: liveVideoPixels()
  // returns nullptr for it, so a stale asset can never point the
  // painter at a foreign segment.
  const ImagePixels* img = liveVideoPixels(op.asset);
  if (!img || img->w <= 0 || img->h <= 0 || img->rgba == nullptr ||
      !pixels_)
    return;
  blitRgba(img->rgba, img->w, img->h, op);
}

void Painter::drawMapFrame(const DrawOp& op) {
  // Same contract as drawLiveVideoImage: no frame yet (map not
  // started, or the first render has not landed) draws nothing —
  // the app's placeholder behind it stays visible. An asset that
  // is not a legal map segment name paints nothing:
  // liveMapPixels() returns nullptr for it, so a stale asset can
  // never point the painter at a foreign segment. The op radius
  // masks the corners in blitRgba, like every live surface.
  const ImagePixels* img = liveMapPixels(op.asset);
  if (!img || img->w <= 0 || img->h <= 0 || img->rgba == nullptr ||
      !pixels_)
    return;
  blitRgba(img->rgba, img->w, img->h, op);
}

void Painter::drawWebFrame(const DrawOp& op) {
  // Same contract as drawMapFrame: no frame yet (web view not
  // connected, or the tab's first frame has not landed) draws
  // nothing — the app's placeholder behind it stays visible. An
  // asset that is not a legal web segment name paints nothing:
  // liveWebPixels() returns nullptr for it, so a stale asset can
  // never point the painter at a foreign segment. The op radius
  // masks the corners in blitRgba, like every live surface.
  const ImagePixels* img = liveWebPixels(op.asset);
  if (!img || img->w <= 0 || img->h <= 0 || img->rgba == nullptr ||
      !pixels_)
    return;
  blitRgba(img->rgba, img->w, img->h, op);
}

void Painter::drawGameFrame(const DrawOp& op) {
  // Same contract as drawWebFrame: no frame yet (sevyn-gamed not
  // started, or the first wgpu frame has not landed) draws
  // nothing — the app's placeholder behind it stays visible. An
  // asset that is not a legal game segment name paints nothing:
  // liveGamePixels() returns nullptr for it, so a stale asset
  // can never point the painter at a foreign segment.
  const ImagePixels* img = liveGamePixels(op.asset);
  if (!img || img->w <= 0 || img->h <= 0 || img->rgba == nullptr ||
      !pixels_)
    return;
  blitRgba(img->rgba, img->w, img->h, op);
}

void Painter::drawBackdropBlur(const DrawOp& op) {
  // expo-blur BlurView: blur the already-painted backdrop under
  // the rect, then mix the tint over it. Three separable box
  // passes approximate a gaussian; the source region is expanded
  // by the radius so edges blur against real neighbours, not a
  // clamped smear. Privacy contract (Crew veil): the result must
  // obscure — radius is floored when intensity asked for blur,
  // and the tint mix never drops below the op alpha.
  if (op.w <= 0 || op.h <= 0 || !pixels_)
    return;
  int rad = (int)std::lround(op.blurRadius);
  if (rad < 1)
    rad = 1;
  if (rad > 64)
    rad = 64;
  int x0 = std::max(0, (int)floorf(op.x));
  int y0 = std::max(0, (int)floorf(op.y));
  int x1 = std::min(width_, (int)ceilf(op.x + op.w));
  int y1 = std::min(height_, (int)ceilf(op.y + op.h));
  if (x1 <= x0 || y1 <= y0)
    return;
  int sx0 = std::max(0, x0 - rad), sy0 = std::max(0, y0 - rad);
  int sx1 = std::min(width_, x1 + rad), sy1 = std::min(height_, y1 + rad);
  int sw = sx1 - sx0, sh = sy1 - sy0;
  blurScratchA_.resize((size_t)sw * sh * 3);
  blurScratchB_.resize((size_t)sw * sh * 3);
  std::vector<float>& a = blurScratchA_;
  std::vector<float>& b = blurScratchB_;
  for (int y = 0; y < sh; y++)
    for (int x = 0; x < sw; x++) {
      uint32_t cur = *reinterpret_cast<uint32_t*>(
          pixels_ + (size_t)(sy0 + y) * stride() + (size_t)(sx0 + x) * 4);
      float* d = &a[((size_t)y * sw + x) * 3];
      d[0] = (float)((cur >> 16) & 0xff);
      d[1] = (float)((cur >> 8) & 0xff);
      d[2] = (float)(cur & 0xff);
    }
  auto boxPass = [&](std::vector<float>& src, std::vector<float>& dst,
                     bool horiz) {
    int n = horiz ? sw : sh;
    int lines = horiz ? sh : sw;
    for (int line = 0; line < lines; line++) {
      // Sliding window with edge clamp.
      float sum[3] = {0, 0, 0};
      auto at = [&](int i) -> float* {
        i = std::max(0, std::min(n - 1, i));
        return horiz ? &src[((size_t)line * sw + i) * 3]
                     : &src[((size_t)i * sw + line) * 3];
      };
      for (int i = -rad; i <= rad; i++) {
        float* p = at(i);
        sum[0] += p[0]; sum[1] += p[1]; sum[2] += p[2];
      }
      float inv = 1.0f / (float)(2 * rad + 1);
      for (int i = 0; i < n; i++) {
        float* d = horiz ? &dst[((size_t)line * sw + i) * 3]
                         : &dst[((size_t)i * sw + line) * 3];
        d[0] = sum[0] * inv; d[1] = sum[1] * inv; d[2] = sum[2] * inv;
        float* out = at(i - rad);
        float* in = at(i + rad + 1);
        sum[0] += in[0] - out[0];
        sum[1] += in[1] - out[1];
        sum[2] += in[2] - out[2];
      }
    }
  };
  for (int pass = 0; pass < 3; pass++) {
    boxPass(a, b, true);
    boxPass(b, a, false);
  }
  uint8_t tr = (uint8_t)((op.color >> 24) & 0xff);
  uint8_t tg = (uint8_t)((op.color >> 16) & 0xff);
  uint8_t tb = (uint8_t)((op.color >> 8) & 0xff);
  float ta = (float)(op.color & 0xff) / 255.0f;
  for (int y = y0; y < y1; y++) {
    for (int x = x0; x < x1; x++) {
      float radii[4];
      opRadii(op, radii);
      float cov = (op.radius > 0 || op.hasPerCornerRadii())
          ? roundedRectCoverage(x + 0.5f, y + 0.5f, op.x, op.y, op.w,
                                op.h, radii)
          : 1.0f;
      if (cov <= 0.0f)
        continue;
      float* s = &a[((size_t)(y - sy0) * sw + (x - sx0)) * 3];
      // Vibrancy: glass saturates what shows through it (matches
      // the GPU presenter's mode-4 shader).
      float lum = 0.299f * s[0] + 0.587f * s[1] + 0.114f * s[2];
      float sat[3];
      for (int c = 0; c < 3; c++)
        sat[c] = std::max(0.0f, std::min(255.0f, lum + (s[c] - lum) * 1.25f));
      s = sat;
      uint8_t r = (uint8_t)std::lround(s[0] + (tr - s[0]) * ta);
      uint8_t g = (uint8_t)std::lround(s[1] + (tg - s[1]) * ta);
      uint8_t bl = (uint8_t)std::lround(s[2] + (tb - s[2]) * ta);
      blendPixelRgba(x, y, r, g, bl,
                     (uint8_t)(cov * 255.0f * op.opacity));
    }
  }
}

void Painter::paint(const std::vector<DrawOp>& ops) {
  if (!pixels_)
    return;
  for (const auto& op : ops) {
    switch (op.kind) {
      case DrawOp::Kind::Rect:
        if (!op.gradientStops.empty())
          fillGradientRect(op);
        else if (op.transform.isIdentity())
          fillRectOp(op);
        else
          fillRectAffine(op);
        break;
      case DrawOp::Kind::Text: {
        if (op.opacity <= 0)
          break;
        if (op.transform.isIdentity() && op.opacity >= 1.0f) {
          drawText(op);
          break;
        }
        // CPU text: origin through the transform, size scaled by
        // sqrt|det|, alpha by opacity. Glyph bitmaps themselves do
        // not rotate on the CPU path (the GPU presenter rotates
        // the quad exactly) — a rotated label stays upright at the
        // rotated position, the documented CPU limit.
        DrawOp t = op;
        float ox, oy;
        op.transform.apply(op.x, op.y, ox, oy);
        float sc = op.transform.scale();
        if (sc <= 0)
          break;
        t.x = ox;
        t.y = oy;
        t.w = op.w * sc;
        t.h = op.h * sc;
        t.fontSize = op.fontSize * sc;
        if (t.lineHeight > 0)
          t.lineHeight = op.lineHeight * sc;
        t.letterSpacing = op.letterSpacing * sc;
        t.color = withOpacity(op.color, op.opacity);
        t.opacity = op.opacity; // colour glyphs read it in drawText
        t.transform = Affine{};
        drawText(t);
        break;
      }
      case DrawOp::Kind::Image:
        drawImage(op);
        break;
      case DrawOp::Kind::LiveImage:
        drawLiveImage(op);
        break;
      case DrawOp::Kind::LiveVideoImage:
        drawLiveVideoImage(op);
        break;
      case DrawOp::Kind::MapFrame:
        drawMapFrame(op);
        break;
      case DrawOp::Kind::WebFrame:
        drawWebFrame(op);
        break;
      case DrawOp::Kind::GameFrame:
        drawGameFrame(op);
        break;
      case DrawOp::Kind::BackdropBlur: {
        if (op.opacity <= 0)
          break;
        if (op.transform.isIdentity()) {
          drawBackdropBlur(op);
          break;
        }
        // Blur samples the screen-space backdrop: paint the
        // transformed bounds (exact for translate/scale, the
        // bounding box for rotate).
        DrawOp t = op;
        float bx, by, bw, bh;
        op.transform.bounds(op.x, op.y, op.w, op.h, bx, by, bw, bh);
        float sc = op.transform.scale();
        t.x = bx;
        t.y = by;
        t.w = bw;
        t.h = bh;
        t.radius = op.radius * sc;
        for (int i = 0; i < 4; i++)
          if (t.radii[i] >= 0) t.radii[i] *= sc;
        t.blurRadius = op.blurRadius * sc;
        t.transform = Affine{};
        drawBackdropBlur(t);
        break;
      }
      case DrawOp::Kind::PushClip: {
        // Keep the whole stack: clipCoverage intersects every
        // entry (rounded entries by SDF, in layout space via the
        // inverse transform), so nesting a rounded card inside a
        // ScrollView clips to both shapes. A singular transform
        // clips everything (inverse stays identity but the rect
        // collapses — use an empty rect).
        Clip clip{op.x, op.y, op.w, op.h, op.radius,
                  {op.radii[0], op.radii[1], op.radii[2], op.radii[3]},
                  Affine{}};
        if (!op.transform.inverse(clip.inverse)) {
          clip.w = 0;
          clip.h = 0;
          clip.inverse = Affine{};
        }
        clips_.push_back(clip);
        break;
      }
      case DrawOp::Kind::PopClip:
        if (!clips_.empty())
          clips_.pop_back();
        break;
    }
  }
}

} // namespace sevyn
