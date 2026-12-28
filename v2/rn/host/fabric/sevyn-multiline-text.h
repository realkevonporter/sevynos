// SevynOS — multiline TextInput layout + scroll math (Notes scroll fix).
//
// A multiline TextInput is its own scroll container (RN/iOS/Android
// semantics): text wraps to the content width, paints top-aligned,
// and a vertical scroll offset moves the wrapped lines under the
// field's clip. Before this, the mount rendered every TextInput
// single-line (vertically centred, no wrap) and scrollAt only knew
// ScrollViews — so a long note's content below the fold was
// unreachable by wheel, trackpad, drag, or touch.
//
// Pure header math (measure is injected) so the unit test drives the
// exact wrap/caret/scroll rules with a fixed-width fake font, no
// Fabric/Hermes/Wayland. Byte offsets throughout (UTF-8); wrapping
// never splits a code point.
#pragma once

#include <algorithm>
#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

namespace sevyn::fabric {

// One wrapped visual line: byte range [start, end) of the source
// text. Lines are contiguous within a paragraph (the next line's
// start == this line's end, trailing spaces included in the range
// so caret mapping is total); a paragraph break (\n) belongs to no
// line — the next paragraph's first line starts after it. An empty
// paragraph (or trailing \n) yields one empty line start == end.
struct WrappedLine {
  size_t start = 0;
  size_t end = 0;
};

inline size_t utf8SeqLen(unsigned char c) {
  if (c < 0x80) return 1;
  if ((c & 0xE0) == 0xC0) return 2;
  if ((c & 0xF0) == 0xE0) return 3;
  if ((c & 0xF8) == 0xF0) return 4;
  return 1; // stray continuation byte counts as one
}

// Greedy word wrap of `text` to `maxWidth`. `measure(sv)` returns
// the painted width of a byte range. Words longer than a line break
// by code point. A line's painted width excludes its trailing
// spaces (they hang past the wrap point, like every text engine),
// so a word that fits once its trailing space is ignored stays.
template <typename Measure>
std::vector<WrappedLine> wrapMultilineText(std::string_view text,
                                           float maxWidth,
                                           Measure&& measure) {
  std::vector<WrappedLine> lines;
  if (maxWidth <= 0) maxWidth = 1;
  size_t paraStart = 0;
  while (true) {
    size_t paraEnd = text.find('\n', paraStart);
    if (paraEnd == std::string_view::npos) paraEnd = text.size();
    // Wrap one paragraph [paraStart, paraEnd).
    size_t lineStart = paraStart;
    size_t i = paraStart;
    auto paintedWidth = [&](size_t from, size_t to) {
      while (to > from && text[to - 1] == ' ') to--;
      return measure(text.substr(from, to - from));
    };
    while (i < paraEnd) {
      // Next word: [i, wordEnd), plus its trailing spaces.
      size_t wordEnd = i;
      while (wordEnd < paraEnd && text[wordEnd] != ' ')
        wordEnd += utf8SeqLen((unsigned char)text[wordEnd]);
      size_t afterSpaces = wordEnd;
      while (afterSpaces < paraEnd && text[afterSpaces] == ' ')
        afterSpaces++;
      if (paintedWidth(lineStart, wordEnd) <= maxWidth) {
        i = afterSpaces; // word fits; keep going
        continue;
      }
      if (i > lineStart) {
        // Wrap before this word; the spaces before it end the line.
        lines.push_back(WrappedLine{lineStart, i});
        lineStart = i;
        continue; // retry the same word on the fresh line
      }
      // One word wider than the line: break by code point, at
      // least one code point per line so progress is guaranteed.
      size_t cut = i;
      while (cut < wordEnd) {
        size_t next = cut + utf8SeqLen((unsigned char)text[cut]);
        if (cut > i && paintedWidth(i, next) > maxWidth) break;
        cut = next;
      }
      lines.push_back(WrappedLine{i, cut});
      lineStart = cut;
      i = cut;
    }
    lines.push_back(WrappedLine{lineStart, paraEnd});
    if (paraEnd >= text.size()) break;
    paraStart = paraEnd + 1;
  }
  return lines;
}

// The visual line the caret paints on: the last line starting at or
// before `byteOffset` (soft-wrap affinity is downstream — a caret
// exactly at a wrap point paints at the next line's start; a caret
// before a \n paints at its paragraph's last line end).
inline size_t caretLineIndex(const std::vector<WrappedLine>& lines,
                             size_t byteOffset) {
  size_t idx = 0;
  for (size_t i = 0; i < lines.size(); i++) {
    if (lines[i].start <= byteOffset) idx = i;
    else break;
  }
  return idx;
}

inline float maxScrollOffset(size_t lineCount, float lineHeight,
                             float viewportHeight) {
  float content = (float)lineCount * lineHeight;
  return std::max(0.0f, content - viewportHeight);
}

inline float clampScrollOffset(float offset, float maxOffset) {
  return std::clamp(offset, 0.0f, std::max(0.0f, maxOffset));
}

// Apply a wheel/drag delta (dy > 0 scrolls down). Returns the new
// offset; unchanged at the edges, which is scrollAt's fall-through
// signal to an enclosing ScrollView.
inline float applyScrollDelta(float offset, float dy, float maxOffset) {
  return clampScrollOffset(offset + dy, maxOffset);
}

// The offset that keeps the caret line fully visible, moving as
// little as possible (typing/arrowing follows the caret; a wheel
// scroll does not call this, so reading away from the caret works).
inline float scrollOffsetToRevealCaret(float offset, size_t caretLine,
                                       float lineHeight,
                                       float viewportHeight,
                                       float maxOffset) {
  float top = (float)caretLine * lineHeight;
  float bottom = top + lineHeight;
  if (top < offset) offset = top;
  else if (bottom > offset + viewportHeight) offset = bottom - viewportHeight;
  return clampScrollOffset(offset, maxOffset);
}

} // namespace sevyn::fabric
