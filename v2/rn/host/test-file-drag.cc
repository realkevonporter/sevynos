// SevynOS v2 — file-drag test (gap build unit 15; text drag added
// by gap build unit 16).
//
// Drives the URI-list build/parse and MIME negotiation
// (file-drag.h) with no Wayland, no compositor and no Hermes:
//   1. buildUriList encodes one file:// URI per line (spaces and
//      UTF-8 bytes percent-encoded, '/' untouched);
//   2. parseUriList recovers the paths (round-trip), skipping
//      comments, blanks, non-file URIs, relative paths, and lines
//      with malformed escapes;
//   3. selectFileMime accepts exactly "text/uri-list" and nothing else;
//   4. selectDragMime (unit 16) picks the drag MIME: files first,
//      then plain text, empty when the offer carries neither.
//
// The Wayland wiring (wayland.cc offers the source, receives the
// offer) is proven by the host-compile job and by the QEMU
// on-device proof in the PR body, not here — the same split as
// test-text-clipboard.cc.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        -o /tmp/test-file-drag v2/rn/host/test-file-drag.cc
//        && /tmp/test-file-drag
#include <cstdio>
#include <string>
#include <vector>

#include "file-drag.h"

using namespace sevyn;

namespace {

int failures = 0;

void check(bool ok, const std::string& name, const std::string& detail = "") {
  if (ok) {
    printf("ok - %s%s\n", name.c_str(),
           detail.empty() ? "" : (" (" + detail + ")").c_str());
  } else {
    printf("FAIL - %s%s\n", name.c_str(),
           detail.empty() ? "" : (" (" + detail + ")").c_str());
    failures++;
  }
}

} // namespace

int main() {
  // 1. Build: one URI per line, trailing newline.
  {
    check(buildUriList({"/data/photo.png"}) ==
              "file:///data/photo.png\n",
          "build: single path");
    check(buildUriList({"/data/a.txt", "/data/b.txt"}) ==
              "file:///data/a.txt\nfile:///data/b.txt\n",
          "build: two paths, one per line");
    check(buildUriList({}).empty(), "build: empty list is empty");
    check(buildUriList({"/data/My File.txt"}) ==
              "file:///data/My%20File.txt\n",
          "build: space percent-encoded");
    check(buildUriList({"/data/a#b.txt"}) ==
              "file:///data/a%23b.txt\n",
          "build: hash percent-encoded (else it would start a comment)");
    check(fileUriForPath("/data/Photos") == "file:///data/Photos",
          "build: no trailing newline on the single-URI helper");
  }

  // 2. Parse: the round-trip, plus hostile input.
  {
    const std::vector<std::string> paths = {"/data/photo.png",
                                             "/data/My File.txt",
                                             "/data/a#b.txt"};
    check(parseUriList(buildUriList(paths)) == paths,
          "parse: round-trip recovers the paths");
    check(parseUriList("file:///data/a.txt\n# a comment\n\n"
                       "file:///data/b.txt\n") ==
              std::vector<std::string>({"/data/a.txt", "/data/b.txt"}),
          "parse: comments and blank lines skipped");
    check(parseUriList("file:///data/a.txt\r\nfile:///data/b.txt\r\n") ==
              std::vector<std::string>({"/data/a.txt", "/data/b.txt"}),
          "parse: CRLF line endings tolerated");
    check(parseUriList("https://example.com/x\nfile:///data/a.txt\n") ==
              std::vector<std::string>({"/data/a.txt"}),
          "parse: non-file URIs dropped");
    check(parseUriList("file://relative/path\nfile:///data/a.txt\n") ==
              std::vector<std::string>({"/data/a.txt"}),
          "parse: relative paths dropped");
    check(parseUriList("file:///data/a%2Fb.txt\n") ==
              std::vector<std::string>({"/data/a/b.txt"}),
          "parse: %2F decodes to a slash");
    check(parseUriList("file:///data/a%ZZb.txt\nfile:///data/ok.txt\n") ==
              std::vector<std::string>({"/data/ok.txt"}),
          "parse: malformed escape drops that line only");
    check(parseUriList("file:///data/a%.txt\n") ==
              std::vector<std::string>{},
          "parse: truncated escape drops the line");
    check(parseUriList("").empty(), "parse: empty input is empty");
    check(parseUriList(buildUriList({"/data/caf\xC3\xA9.txt"})) ==
              std::vector<std::string>({"/data/caf\xC3\xA9.txt"}),
          "parse: UTF-8 bytes round-trip through percent-encoding");
  }

  // 3. MIME negotiation.
  {
    check(selectFileMime({"text/uri-list"}) == "text/uri-list",
          "mime: exact text/uri-list accepted");
    check(selectFileMime({"image/png", "text/uri-list", "text/plain"}) ==
              "text/uri-list",
          "mime: file MIME wins over the other offers");
    check(selectFileMime({"text/plain", "text/html"}).empty(),
          "mime: no file MIME offered -> empty");
    check(selectFileMime({}).empty(), "mime: empty offer list -> empty");
    check(selectFileMime({"text/uri-list;charset=utf-8"}).empty(),
          "mime: suffixed variant is not the file MIME");
  }

  // 4. Drag MIME negotiation (gap unit 16, audit #19).
  {
    check(selectDragMime({"text/plain"}) == "text/plain",
          "drag mime: plain text accepted");
    check(selectDragMime({"text/plain;charset=utf-8"}) ==
              "text/plain;charset=utf-8",
          "drag mime: Chromium's suffixed text variant accepted");
    check(selectDragMime({"text/uri-list", "text/plain"}) ==
              "text/uri-list",
          "drag mime: files win when an offer carries both");
    check(selectDragMime({"image/png", "text/plain", "text/html"}) ==
              "text/plain",
          "drag mime: text picked out of a mixed offer");
    check(selectDragMime({"image/png", "text/html"}).empty(),
          "drag mime: neither files nor text -> empty");
    check(selectDragMime({}).empty(), "drag mime: empty offer list -> empty");
  }

  // 5. Drag icon (PR 4+7): label truncation, geometry, chip paint.
  {
    // Truncation: short labels pass through; a long one caps at
    // 28 codepoints + "…"; multi-byte codepoints are never split.
    check(truncateDragLabel("photo.png") == "photo.png",
          "icon: short label kept");
    check(truncateDragLabel("") == "", "icon: empty label kept");
    check(truncateDragLabel(std::string(28, 'b')) == std::string(28, 'b'),
          "icon: 28 codepoints need no ellipsis");
    check(truncateDragLabel(std::string(40, 'a')) ==
              std::string(28, 'a') + "\xE2\x80\xA6",
          "icon: long label capped at 28 + ellipsis");
    std::string utf8;
    for (int i = 0; i < 30; ++i)
      utf8 += "\xC3\xA9";
    check(truncateDragLabel(utf8).size() == 28 * 2 + 3,
          "icon: utf-8 truncation is codepoint-safe");
    // Codepoint walk: ASCII, a 2-byte codepoint, a 4-byte emoji,
    // and an invalid byte (U+FFFD, consumes 1).
    uint32_t cp = 0;
    const std::string mixed = "a\xC3\xA9\xF0\x9F\x98\x80\xFF";
    check(nextDragLabelCodepoint(mixed, 0, cp) == 1 && cp == 'a',
          "icon: walk ascii");
    check(nextDragLabelCodepoint(mixed, 1, cp) == 2 && cp == 0xE9,
          "icon: walk 2-byte");
    check(nextDragLabelCodepoint(mixed, 3, cp) == 4 && cp == 0x1F600,
          "icon: walk 4-byte");
    check(nextDragLabelCodepoint(mixed, 7, cp) == 1 && cp == 0xFFFD,
          "icon: walk invalid byte");
    check(nextDragLabelCodepoint(mixed, 8, cp) == 0, "icon: walk ends");
    // Geometry: the chip trails the pointer by the offset; the
    // buffer holds chip + offset; no text means glyph only.
    const DragIconGeometry g0 = dragIconGeometry(0);
    check(g0.chipX == kDragIconOffset && g0.chipY == kDragIconOffset,
          "icon: chip offset 12");
    check(g0.bufferWidth == g0.chipX + g0.chipWidth &&
              g0.bufferHeight == g0.chipY + g0.chipHeight,
          "icon: buffer fits chip + offset");
    check(g0.chipWidth == 12 + kDragIconGlyphWidth + 12,
          "icon: glyph-only chip width");
    const DragIconGeometry g1 = dragIconGeometry(100);
    check(g1.chipWidth == 12 + kDragIconGlyphWidth + 8 + 100 + 14,
          "icon: chip grows with text");
    check(g1.textX == g1.glyphX + kDragIconGlyphWidth + 8,
          "icon: text starts after glyph");
    // Paint: corners transparent, chip centre translucent violet
    // (premultiplied: 0x5B*235/255 = 83, 0xD6*235/255 = 197),
    // the top rim white, the glyph white, the fold violet.
    const DragIconGeometry g = dragIconGeometry(80);
    std::vector<uint32_t> px((size_t)g.bufferWidth * g.bufferHeight,
                             0xDEADBEEF);
    paintDragIconChip(px.data(), g.bufferWidth, g.bufferHeight, g);
    auto at = [&](int x, int y) {
      return px[(size_t)y * g.bufferWidth + x];
    };
    check(at(0, 0) == 0, "icon: corner transparent");
    check(at(g.bufferWidth - 1, g.bufferHeight - 1) == 0,
          "icon: far corner transparent");
    const uint32_t centre = at(g.chipX + g.chipWidth / 2,
                               g.chipY + g.chipHeight / 2);
    check(((centre >> 24) & 0xff) == 235 &&
              ((centre >> 16) & 0xff) == 83 && ((centre >> 8) & 0xff) == 83 &&
              (centre & 0xff) == 197,
          "icon: chip centre translucent violet");
    check(at(g.chipX + g.chipWidth / 2, g.chipY - 1) == 0xFFFFFFFF,
          "icon: top rim white");
    check(at(g.glyphX + 8, g.glyphY + 10) == 0xFFFFFFFF,
          "icon: glyph white");
    check(at(g.glyphX + kDragIconGlyphWidth - 1, g.glyphY) == 0xFF5B5BD6,
          "icon: fold violet");
    // Null pixels are a no-op, never a crash.
    paintDragIconChip(nullptr, 10, 10, g);
    check(true, "icon: null buffer tolerated");
  }

  // 6. Drag-label glyph blit: a color emoji glyph (BGRA bytes)
  // lands in its own colors, never as a white silhouette; a
  // monochrome glyph still blits white by coverage.
  {
    // 2x2 color glyph: opaque red, half-alpha green, transparent,
    // opaque blue — BGRA byte order, as Painter::GlyphBitmap
    // carries it for isColor glyphs.
    const uint8_t colorGlyph[16] = {
        0, 0, 255, 255,  // red, opaque
        0, 255, 0, 128,  // green, half alpha
        0, 0, 0, 0,      // transparent: untouched
        255, 0, 0, 255,  // blue, opaque
    };
    std::vector<uint32_t> px(4 * 4, 0);
    detail::blitDragLabelGlyph(px.data(), 4, 4, colorGlyph, 2, 2, true, 1,
                               1);
    // Opaque source-over onto transparent black keeps the source.
    check(px[1 * 4 + 1] == 0xFFFF0000, "blit: color glyph red opaque");
    // Half-alpha green over transparent black: 0, 128, 0 at alpha 128.
    check(px[1 * 4 + 2] == 0x80008000, "blit: color glyph green half");
    check(px[2 * 4 + 1] == 0, "blit: color glyph transparent untouched");
    check(px[2 * 4 + 2] == 0xFF0000FF, "blit: color glyph blue opaque");
    check(px[0] == 0, "blit: color glyph outside untouched");
    // The old bug read the blue channel as white coverage: a red
    // pixel (blue byte 0) would vanish and a blue pixel (blue byte
    // 255) would come out white. Neither happens here.
    check(px[1 * 4 + 1] != 0 && px[2 * 4 + 2] != 0xFFFFFFFF,
          "blit: color glyph is not a white silhouette");
    // Monochrome glyph: coverage bytes blit white.
    const uint8_t monoGlyph[4] = {255, 128, 0, 255};
    std::vector<uint32_t> mq(4 * 4, 0);
    detail::blitDragLabelGlyph(mq.data(), 4, 4, monoGlyph, 2, 2, false, 1,
                               1);
    check(mq[1 * 4 + 1] == 0xFFFFFFFF, "blit: mono glyph full white");
    check(mq[1 * 4 + 2] == 0x80808080, "blit: mono glyph half white");
    check(mq[2 * 4 + 1] == 0, "blit: mono glyph zero untouched");
    check(mq[2 * 4 + 2] == 0xFFFFFFFF, "blit: mono glyph full white 2");
    // Clipping: a glyph half off the buffer's top-left only paints
    // the in-bounds pixels; null/empty inputs are no-ops.
    std::vector<uint32_t> cq(2 * 2, 0);
    detail::blitDragLabelGlyph(cq.data(), 2, 2, monoGlyph, 2, 2, false, -1,
                               -1);
    check(cq[0] == 0xFFFFFFFF && cq[1] == 0 && cq[2] == 0 && cq[3] == 0,
          "blit: clipped to bounds");
    detail::blitDragLabelGlyph(nullptr, 2, 2, monoGlyph, 2, 2, false, 0, 0);
    detail::blitDragLabelGlyph(cq.data(), 2, 2, nullptr, 2, 2, false, 0, 0);
    detail::blitDragLabelGlyph(cq.data(), 2, 2, monoGlyph, 0, 0, false, 0, 0);
    check(true, "blit: null/empty tolerated");
  }

  if (failures != 0) {
    printf("%d FAILURES\n", failures);
    return 1;
  }
  printf("all file-drag checks passed\n");
  return 0;
}
