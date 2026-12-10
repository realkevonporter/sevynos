// SevynOS v2 — file-drag plumbing (gap build unit 15, audit #18).
//
// Dependency-free (no Wayland headers), so the URI-list build/parse
// and the MIME negotiation are unit-testable without a compositor —
// see test-file-drag.cc. The Wayland layer (wayland.cc) owns the
// data source / data offer; the host (sevyn-rn-host.cc) owns the
// JS bridge (Sevyn.startFileDrag / onDragDrop).
//
// The drag carries absolute file paths as a `text/uri-list` body
// (one `file://` URI per line). The bytes are the user's file paths
// — the host never logs them, only the MIME type and the count, the
// same rule as the text clipboard.
//
// The drag icon (PR 4+7) is painted here too: the geometry,
// label truncation, and chip raster are pure functions of the
// label's measured width, so they are unit-tested with the rest
// of this header (test-file-drag.cc). The Wayland side
// (wayland.cc) only measures the text through the Painter,
// allocates the SHM buffer, and blits the glyphs on top.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#include "text-clipboard.h"

namespace sevyn {

// MIME type offered for a file drag, and accepted on drop. The
// standard URI list — any Wayland file manager speaks it.
inline constexpr const char* kFileDragMime = "text/uri-list";
// Drop cap: a URI list larger than this is truncated. A drag of a
// hundred files is a few KB; a hostile source cannot OOM the host
// through a drop.
inline constexpr size_t kFileDragMaxBytes = 1024 * 1024;

namespace detail {

// Percent-encode one byte (uppercase hex, the URI-list convention).
inline std::string percentEncodeByte(unsigned char c) {
  static constexpr char kHex[] = "0123456789ABCDEF";
  std::string out;
  out += '%';
  out += kHex[(c >> 4) & 0xF];
  out += kHex[c & 0xF];
  return out;
}

// True for a byte that rides unencoded in a file URI: the RFC 3986
// unreserved set, plus '/' (the path separator — encodeURI leaves
// it alone, and so do we).
inline bool isUriSafe(unsigned char c) {
  if (c >= 'A' && c <= 'Z')
    return true;
  if (c >= 'a' && c <= 'z')
    return true;
  if (c >= '0' && c <= '9')
    return true;
  switch (c) {
    case '-':
    case '_':
    case '.':
    case '~':
    case '/':
      return true;
    default:
      return false;
  }
}

inline int hexValue(char c) {
  if (c >= '0' && c <= '9')
    return c - '0';
  if (c >= 'A' && c <= 'F')
    return c - 'A' + 10;
  if (c >= 'a' && c <= 'f')
    return c - 'a' + 10;
  return -1;
}

} // namespace detail

// `file://` URI for one absolute path. Only the unreserved set and
// '/' ride unencoded; everything else (spaces, UTF-8 bytes, '#',
// '?') is percent-encoded, so the URI list stays one URI per line.
inline std::string fileUriForPath(const std::string& path) {
  std::string uri = "file://";
  for (char ch : path) {
    auto c = static_cast<unsigned char>(ch);
    if (detail::isUriSafe(c)) {
      uri += ch;
    } else {
      uri += detail::percentEncodeByte(c);
    }
  }
  return uri;
}

// The `text/uri-list` body for a set of absolute paths: one URI per
// line, trailing newline (the RFC 2483 convention).
inline std::string buildUriList(const std::vector<std::string>& paths) {
  std::string out;
  for (const std::string& path : paths) {
    out += fileUriForPath(path);
    out += '\n';
  }
  return out;
}

// Parse a `text/uri-list` body back into absolute paths. Comment
// lines (`#...`) and blank lines are skipped; only `file://` URIs
// with an absolute path survive — anything else is dropped, never
// trusted, because the bytes come from another client. A malformed
// percent-escape drops that line, not the whole list.
inline std::vector<std::string> parseUriList(const std::string& text) {
  std::vector<std::string> paths;
  size_t pos = 0;
  while (pos <= text.size()) {
    size_t end = text.find('\n', pos);
    if (end == std::string::npos)
      end = text.size();
    std::string line = text.substr(pos, end - pos);
    if (!line.empty() && line.back() == '\r')
      line.pop_back();
    // Trim leading/trailing spaces (a sloppy source may pad lines).
    size_t first = line.find_first_not_of(" \t");
    size_t last = line.find_last_not_of(" \t");
    if (first != std::string::npos)
      line = line.substr(first, last - first + 1);
    else
      line.clear();
    if (!line.empty() && line[0] != '#' &&
        line.rfind("file://", 0) == 0) {
      std::string raw = line.substr(strlen("file://"));
      std::string decoded;
      bool ok = true;
      for (size_t i = 0; i < raw.size(); ++i) {
        if (raw[i] == '%') {
          if (i + 2 >= raw.size()) {
            ok = false;
            break;
          }
          int hi = detail::hexValue(raw[i + 1]);
          int lo = detail::hexValue(raw[i + 2]);
          if (hi < 0 || lo < 0) {
            ok = false;
            break;
          }
          decoded += static_cast<char>((hi << 4) | lo);
          i += 2;
        } else {
          decoded += raw[i];
        }
      }
      if (ok && !decoded.empty() && decoded[0] == '/')
        paths.push_back(decoded);
    }
    if (end == text.size())
      break;
    pos = end + 1;
  }
  return paths;
}

// The file MIME from an offer's list: exact "text/uri-list" only —
// a suffixed variant would be a different type. "" when the offer
// carries no files.
inline std::string selectFileMime(const std::vector<std::string>& mimes) {
  for (const std::string& mime : mimes) {
    if (mime == kFileDragMime)
      return mime;
  }
  return "";
}

// The drag MIME from an offer's list (gap unit 16): files first
// (text/uri-list), then plain text — an offer carrying both is a
// file drag, and the file hook owns it. "" when the offer carries
// neither a file list nor text.
inline std::string selectDragMime(const std::vector<std::string>& mimes) {
  std::string mime = selectFileMime(mimes);
  if (!mime.empty())
    return mime;
  return selectTextMime(mimes);
}

// --- Drag icon (PR 4+7) -------------------------------------------
//
// The icon surface Genesis draws at the drag position (its
// top-left at the pointer, the chip trailing bottom-right like
// the in-window chip's +12,+12). One chip: a violet rounded
// rect with a white rim, a white file glyph, and the drag label
// in white. The pixels are ARGB8888, premultiplied (uint32_t
// 0xAARRGGBB) — the buffer's alpha is real, so the margin around
// the chip stays transparent on the compositor.

// The chip trails the pointer by this offset inside the buffer
// (the Files chip sits at +12,+12 from the pointer).
inline constexpr int kDragIconOffset = 12;
// Chip geometry (px): 40 tall, radius 8, a 16x20 file glyph.
inline constexpr int kDragIconChipHeight = 40;
inline constexpr int kDragIconRadius = 8;
inline constexpr int kDragIconGlyphWidth = 16;
inline constexpr int kDragIconGlyphHeight = 20;
// The label is capped at this many codepoints — the chip stays
// bounded no matter how long the filename is.
inline constexpr int kDragIconMaxLabelCodepoints = 28;
// The label's font size (px) — the Wayland side measures and
// blits at this size through the Painter.
inline constexpr float kDragIconFontSize = 14.0f;

struct DragIconGeometry {
  int bufferWidth = 0, bufferHeight = 0;
  int chipX = 0, chipY = 0, chipWidth = 0, chipHeight = 0;
  int glyphX = 0, glyphY = 0;
  int textX = 0, textBaseline = 0;
};

// The icon geometry for a label measured at textWidthPx wide
// (0 when there is no label to draw — no font, or an empty
// label — the chip then carries the glyph alone).
inline DragIconGeometry dragIconGeometry(int textWidthPx) {
  DragIconGeometry g;
  g.chipX = kDragIconOffset;
  g.chipY = kDragIconOffset;
  g.chipHeight = kDragIconChipHeight;
  g.glyphX = g.chipX + 12;
  g.glyphY = g.chipY + (kDragIconChipHeight - kDragIconGlyphHeight) / 2;
  g.textX = g.glyphX + kDragIconGlyphWidth + 8;
  // The 14px line centers in the chip; the baseline sits one
  // font size below the line's top (the Painter's convention).
  g.textBaseline =
      g.chipY + (kDragIconChipHeight - (int)kDragIconFontSize) / 2 + (int)kDragIconFontSize;
  const int textW = textWidthPx > 0 ? textWidthPx : 0;
  g.chipWidth = textW > 0 ? 12 + kDragIconGlyphWidth + 8 + textW + 14
                          : 12 + kDragIconGlyphWidth + 12;
  g.bufferWidth = g.chipX + g.chipWidth;
  g.bufferHeight = g.chipY + g.chipHeight;
  return g;
}

// Decode one UTF-8 codepoint at pos: the codepoint in cp, the
// bytes consumed (1..4) returned. 0 at the end; an invalid byte
// decodes as U+FFFD and consumes 1, so a hostile label can never
// stall the walk.
inline size_t nextDragLabelCodepoint(const std::string& s, size_t pos,
                                     uint32_t& cp) {
  if (pos >= s.size())
    return 0;
  const auto c = static_cast<unsigned char>(s[pos]);
  if (c < 0x80) {
    cp = c;
    return 1;
  }
  const int len = (c >= 0xF0) ? 4 : (c >= 0xE0) ? 3 : (c >= 0xC0) ? 2 : 0;
  if (len == 0 || pos + static_cast<size_t>(len) > s.size()) {
    cp = 0xFFFD;
    return 1;
  }
  uint32_t v = c & (0x7F >> len);
  for (int i = 1; i < len; ++i) {
    const auto cc = static_cast<unsigned char>(s[pos + i]);
    if ((cc & 0xC0) != 0x80) {
      cp = 0xFFFD;
      return 1;
    }
    v = (v << 6) | (cc & 0x3F);
  }
  cp = v;
  return static_cast<size_t>(len);
}

// Cap a drag label at kDragIconMaxLabelCodepoints codepoints,
// appending "…" when truncated.
inline std::string truncateDragLabel(const std::string& label) {
  size_t pos = 0;
  int count = 0;
  size_t cut = std::string::npos;
  uint32_t cp = 0;
  while (true) {
    const size_t n = nextDragLabelCodepoint(label, pos, cp);
    if (n == 0)
      break;
    if (count == kDragIconMaxLabelCodepoints) {
      cut = pos;
      break;
    }
    pos += n;
    ++count;
  }
  if (cut == std::string::npos)
    return label;
  return label.substr(0, cut) + "\xE2\x80\xA6";
}

namespace detail {

// Source-over for a straight-alpha source colour onto a
// premultiplied-alpha destination pixel (both 0xAARRGGBB).
inline uint32_t blendSrcOver(uint32_t dst, uint8_t sr, uint8_t sg, uint8_t sb,
                             uint8_t sa) {
  if (sa == 0)
    return dst;
  const uint8_t da = static_cast<uint8_t>(dst >> 24);
  const uint8_t dr = static_cast<uint8_t>(dst >> 16);
  const uint8_t dg = static_cast<uint8_t>(dst >> 8);
  const uint8_t db = static_cast<uint8_t>(dst);
  const uint8_t oa = static_cast<uint8_t>(sa + da * (255 - sa) / 255);
  const uint8_t r = static_cast<uint8_t>((sr * sa + dr * (255 - sa)) / 255);
  const uint8_t g = static_cast<uint8_t>((sg * sa + dg * (255 - sa)) / 255);
  const uint8_t b = static_cast<uint8_t>((sb * sa + db * (255 - sa)) / 255);
  return (static_cast<uint32_t>(oa) << 24) | (static_cast<uint32_t>(r) << 16) |
         (static_cast<uint32_t>(g) << 8) | b;
}

// Blit one drag-label glyph over the icon buffer (premultiplied
// ARGB8888, row-major). Monochrome glyphs are coverage bytes:
// white at the given coverage, the Painter's drawText convention.
// Color glyphs (isColor — Painter::GlyphBitmap::isColor) are
// width*height*4 BGRA bytes: each pixel blends source-over in its
// own color, with no white tint — the same branch the Painter's
// drawText takes, so an emoji in a dragged file's name renders in
// color, not as a white silhouette. Reading the BGRA bytes as
// coverage (the old inline loop) would paint the blue channel as
// white coverage. Out-of-bounds pixels are skipped; a null bitmap
// or empty glyph is a no-op, never a crash.
inline void blitDragLabelGlyph(uint32_t* pixels, int width, int height,
                               const uint8_t* bitmap, int gw, int gh,
                               bool isColor, int gx, int gy) {
  if (!pixels || !bitmap || gw <= 0 || gh <= 0)
    return;
  for (int row = 0; row < gh; ++row) {
    for (int col = 0; col < gw; ++col) {
      const int x = gx + col;
      const int y = gy + row;
      if (x < 0 || y < 0 || x >= width || y >= height)
        continue;
      uint32_t& dst = pixels[(size_t)y * width + x];
      if (isColor) {
        const uint8_t* px = bitmap + ((size_t)row * gw + col) * 4;
        // BGRA byte order (FreeType CBDT).
        const uint8_t b = px[0], g = px[1], r = px[2], a = px[3];
        if (a == 0)
          continue;
        dst = blendSrcOver(dst, r, g, b, a);
      } else {
        const uint8_t cov = bitmap[(size_t)row * gw + col];
        if (cov == 0)
          continue;
        dst = blendSrcOver(dst, 255, 255, 255, cov);
      }
    }
  }
}

// Coverage of a pixel centre against a rounded rect (the
// Painter's fillRect SDF): 255 inside, 0 outside, feathered
// across the 1px edge.
inline uint8_t roundedRectCoverage(float px, float py, float fx, float fy,
                                   float fw, float fh, float radius) {
  const float cx = fx + fw / 2, cy = fy + fh / 2;
  const float rx = fw / 2 - radius, ry = fh / 2 - radius;
  const float dx = std::max(std::fabs(px - cx) - rx, 0.0f);
  const float dy = std::max(std::fabs(py - cy) - ry, 0.0f);
  const float d = std::sqrt(dx * dx + dy * dy) - radius;
  if (d >= 0.5f)
    return 0;
  if (d <= -0.5f)
    return 255;
  return static_cast<uint8_t>((0.5f - d) * 255.0f);
}

} // namespace detail

// Paint the icon's chip into an ARGB8888 premultiplied buffer
// (width x height, row-major): transparent everywhere except the
// violet rounded rect with its white rim and the white file
// glyph with its folded corner. The label text is NOT painted
// here — the Wayland side blits the glyphs over this chip.
inline void paintDragIconChip(uint32_t* pixels, int width, int height,
                              const DragIconGeometry& g) {
  if (!pixels || width <= 0 || height <= 0)
    return;
  for (int i = 0; i < width * height; ++i)
    pixels[i] = 0;
  // The chip + rim, one pass: the rim is the inflated rect minus
  // the chip (painting the inflated rect white first and the
  // chip over it would leave opaque white under the chip's
  // 235-alpha fill, and the chip would come out opaque and
  // lightened instead of translucent violet).
  {
    const float fx = static_cast<float>(g.chipX);
    const float fy = static_cast<float>(g.chipY);
    const float fw = static_cast<float>(g.chipWidth);
    const float fh = static_cast<float>(g.chipHeight);
    const int x0 = std::max(0, static_cast<int>(std::floor(fx)) - 1);
    const int y0 = std::max(0, static_cast<int>(std::floor(fy)) - 1);
    const int x1 =
        std::min(width, static_cast<int>(std::ceil(fx + fw)) + 1);
    const int y1 =
        std::min(height, static_cast<int>(std::ceil(fy + fh)) + 1);
    for (int y = y0; y < y1; ++y) {
      for (int x = x0; x < x1; ++x) {
        const float px = static_cast<float>(x) + 0.5f;
        const float py = static_cast<float>(y) + 0.5f;
        const uint8_t covChip = detail::roundedRectCoverage(
            px, py, fx, fy, fw, fh, static_cast<float>(kDragIconRadius));
        const uint8_t covInf = detail::roundedRectCoverage(
            px, py, fx - 1, fy - 1, fw + 2, fh + 2,
            static_cast<float>(kDragIconRadius + 1));
        // The rim band only: where the inflated rect covers and
        // the chip does not.
        const uint8_t covWhite =
            static_cast<uint8_t>(covInf * (255 - covChip) / 255);
        uint32_t& dst = pixels[static_cast<size_t>(y) * width + x];
        if (covWhite != 0)
          dst = detail::blendSrcOver(dst, 255, 255, 255, covWhite);
        if (covChip != 0) {
          const uint8_t sa =
              static_cast<uint8_t>(235 * static_cast<int>(covChip) / 255);
          dst = detail::blendSrcOver(dst, 0x5B, 0x5B, 0xD6, sa);
        }
      }
    }
  }
  // File glyph: a white page with a folded top-right corner (the
  // fold is the violet chip showing through).
  auto paintRounded = [&](float fx, float fy, float fw, float fh, float radius,
                          uint8_t r, uint8_t gg, uint8_t b, uint8_t a) {
    const int x0 = std::max(0, static_cast<int>(std::floor(fx)));
    const int y0 = std::max(0, static_cast<int>(std::floor(fy)));
    const int x1 = std::min(width, static_cast<int>(std::ceil(fx + fw)));
    const int y1 = std::min(height, static_cast<int>(std::ceil(fy + fh)));
    for (int y = y0; y < y1; ++y) {
      for (int x = x0; x < x1; ++x) {
        const uint8_t cov = detail::roundedRectCoverage(
            static_cast<float>(x) + 0.5f, static_cast<float>(y) + 0.5f, fx, fy, fw,
            fh, radius);
        if (cov == 0)
          continue;
        const uint8_t sa = static_cast<uint8_t>(static_cast<int>(a) * cov / 255);
        pixels[static_cast<size_t>(y) * width + x] = detail::blendSrcOver(
            pixels[static_cast<size_t>(y) * width + x], r, gg, b, sa);
      }
    }
  };
  paintRounded(static_cast<float>(g.glyphX), static_cast<float>(g.glyphY),
               static_cast<float>(kDragIconGlyphWidth),
               static_cast<float>(kDragIconGlyphHeight), 2, 255, 255, 255, 255);
  const int fold = 6;
  for (int row = 0; row < fold; ++row) {
    for (int col = 0; col < fold - row; ++col) {
      const int x = g.glyphX + kDragIconGlyphWidth - 1 - col;
      const int y = g.glyphY + row;
      if (x >= 0 && x < width && y >= 0 && y < height)
        pixels[static_cast<size_t>(y) * width + x] = detail::blendSrcOver(
            pixels[static_cast<size_t>(y) * width + x], 0x5B, 0x5B, 0xD6, 255);
    }
  }
}

} // namespace sevyn
