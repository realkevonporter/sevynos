// SevynOS v2 B1b — TextLayoutManager implementation (see the header).
#include "sevyn-text-layout-manager.h"

#include <cmath>
#include <limits>

#include <react/renderer/textlayoutmanager/TextMeasurementRounding.h>

#include "common.h"
#include "sevyn-dynamic-color.h"
#include "sevyn-typography.h"

namespace sevyn::fabric {

namespace {

// SevynOS system default font size (points) when a fragment names
// none: the macOS body size (13pt). RN's own default is 14 —
// SevynOS follows the macOS scale, not RN's.
constexpr float kDefaultFontSize = 13.0f;
// Line-height factor when a fragment names no explicit lineHeight:
// the painter's legacy factor. It sits inside the macOS leading band
// (1.18–1.33) and pins the B1b hello gate (a 20pt two-line Paragraph
// measures 51px); explicit lineHeights from the style win over it.
constexpr float kLineHeightFactor = 1.25f;
// The painter has a regular and a bold face only; semibold and above
// render bold (same threshold the reconciler's installTextMeasure
// uses via Sevyn.measureText's bold flag).
bool isItalic(const facebook::react::TextAttributes& attrs) {
  return attrs.fontStyle.has_value() &&
      attrs.fontStyle.value() != facebook::react::FontStyle::Normal;
}
bool isBold(const facebook::react::TextAttributes& attrs) {
  return attrs.fontWeight.has_value() &&
      static_cast<int>(attrs.fontWeight.value()) >=
      static_cast<int>(facebook::react::FontWeight::Weight600);
}

float fontSizeOf(const facebook::react::TextAttributes& attrs) {
  float size = attrs.fontSize;
  if (std::isnan(size) || size <= 0)
    size = kDefaultFontSize;
  return size;
}

// Explicit line height in points when the fragment names one, else
// the factor above times the size.
float lineHeightOf(const facebook::react::TextAttributes& attrs,
                   float size) {
  float lineHeight = attrs.lineHeight;
  if (!std::isnan(lineHeight) && lineHeight > 0)
    return lineHeight;
  return size * kLineHeightFactor;
}

// Tracking in points: the fragment's explicit letterSpacing, else
// the SF curve at the fragment's size.
float trackingOf(const facebook::react::TextAttributes& attrs, float size) {
  float tracking = attrs.letterSpacing;
  if (!std::isnan(tracking))
    return tracking;
  return systemTrackingForSize(size);
}


// UTF-8 boundary at or before byte offset n.
size_t utf8Floor(const std::string& text, size_t n) {
  if (n >= text.size())
    return text.size();
  while (n > 0 && (static_cast<unsigned char>(text[n]) & 0xC0) == 0x80)
    --n;
  return n;
}
uint32_t colorToRgba(facebook::react::Color color) {
  // Paint-time dynamic/platform colour resolution (see
  // sevyn-dynamic-color.h): text colour flips with the scheme.
  uint32_t argb = resolveDynamicColor(static_cast<uint32_t>(color));
  return (((argb >> 16) & 0xff) << 24) | (((argb >> 8) & 0xff) << 16) |
      ((argb & 0xff) << 8) | ((argb >> 24) & 0xff);
}
size_t utf8Ceil(const std::string& text, size_t n) {
  while (n < text.size() &&
         (static_cast<unsigned char>(text[n]) & 0xC0) == 0x80)
    ++n;
  return n;
}
} // namespace

SevynTextLayoutManager::SevynTextLayoutManager(
    const std::shared_ptr<const facebook::react::ContextContainer>& contextContainer)
    : facebook::react::TextLayoutManager(contextContainer),
      painter_(std::make_unique<sevyn::Painter>(1, 1)) {
  if (!painter_->fontReady())
    logLine("SEVYN_FABRIC_TEXT no usable font (DejaVu missing?) — text measures 0 wide");
}

std::vector<SevynTextLayoutManager::Line>
SevynTextLayoutManager::wrapLinesScaled(
    const facebook::react::AttributedString& attributedString,
    float maxWidth,
    int maxLines,
    float scale) const {
  std::vector<Line> lines;
  Line cur;
  // The largest font size on the current line (drives its height
  // when no fragment names a lineHeight) and the largest line height
  // on it (explicit lineHeights win over the factor).
  float curMaxFont = 0;
  float curMaxLineHeight = 0;

  auto flushLine = [&]() {
    cur.height = curMaxLineHeight > 0
        ? curMaxLineHeight
        : curMaxFont * kLineHeightFactor;
    cur.fontSize = curMaxFont;
    lines.push_back(cur);
    cur = Line{};
    curMaxFont = 0;
    curMaxLineHeight = 0;
  };

  // Append one word to the current line, wrapping first when it does
  // not fit. A word wider than maxWidth on its own still goes on a
  // line by itself (it overflows, matching the painter's wrap).
  auto addWord = [&](const std::string& word, float size, bool bold,
                     float lineHeight, float tracking, bool mono,
                     const std::string& family,
                     const PaintSegment& style) {
    float wordW =
        painter_->measureTextWidth(word, size, bold, tracking, mono, family);
    float spaceW = 0;
    if (!cur.text.empty())
      spaceW =
          painter_->measureTextWidth(" ", size, bold, tracking, mono, family);
    bool noWrap = maxWidth <= 0 || std::isinf(maxWidth);
    if (!noWrap && cur.width > 0 && cur.width + spaceW + wordW > maxWidth)
      flushLine();
    float segX = cur.width;
    std::string segText = word;
    if (!cur.text.empty()) {
      cur.text += " ";
      cur.width += spaceW;
      segText = " " + word;
      wordW += spaceW;
    }
    cur.text += word;
    cur.width = segX + wordW;
    // Styled run segment (nested Text paint): merge with the
    // previous segment when the style is identical.
    bool merged = false;
    if (!cur.segments.empty()) {
      PaintSegment& last = cur.segments.back();
      if (last.fontSize == style.fontSize && last.bold == style.bold &&
          last.italic == style.italic &&
          last.letterSpacing == style.letterSpacing &&
          last.family == style.family && last.color == style.color &&
          last.hasColor == style.hasColor &&
          last.underline == style.underline &&
          last.strikethrough == style.strikethrough) {
        last.text += segText;
        last.width += wordW;
        merged = true;
      }
    }
    if (!merged) {
      PaintSegment seg = style;
      seg.text = segText;
      seg.x = segX;
      seg.width = wordW;
      cur.segments.push_back(seg);
    }
    if (size > curMaxFont) {
      curMaxFont = size;
      cur.bold = bold;
      cur.italic = style.italic;
      cur.mono = mono;
      cur.letterSpacing = tracking;
      cur.family = family;
    }
    if (lineHeight > curMaxLineHeight)
      curMaxLineHeight = lineHeight;
  };

  int attachmentIndex = 0;
  for (const auto& fragment : attributedString.getFragments()) {
    if (fragment.isAttachment()) {
      // Inline attachment (View/Image child of Text): an
      // unbreakable box whose size ParagraphShadowNode measured
      // into parentShadowView before text measurement. It wraps
      // like a word, grows the line height to fit, and sits
      // bottom-aligned in the line (reconciler parity). The box
      // itself never shrinks under adjustsFontSizeToFit.
      const auto& frame = fragment.parentShadowView.layoutMetrics.frame;
      float aw = std::max(0.0f, (float)frame.size.width);
      float ah = std::max(0.0f, (float)frame.size.height);
      bool noWrap = maxWidth <= 0 || std::isinf(maxWidth);
      if (!noWrap && cur.width > 0 && cur.width + aw > maxWidth)
        flushLine();
      PaintLine::Attachment att;
      att.index = attachmentIndex++;
      att.x = cur.width;
      att.width = aw;
      att.height = ah;
      cur.attachments.push_back(att);
      cur.width += aw;
      float size = fontSizeOf(fragment.textAttributes) * scale;
      if (size > curMaxFont) {
        curMaxFont = size;
        cur.bold = isBold(fragment.textAttributes);
        cur.italic = isItalic(fragment.textAttributes);
        cur.family = fragment.textAttributes.fontFamily;
      }
      if (ah > curMaxLineHeight)
        curMaxLineHeight = ah;
      continue;
    }
    float size = fontSizeOf(fragment.textAttributes) * scale;
    bool bold = isBold(fragment.textAttributes);
    float lineHeight = lineHeightOf(fragment.textAttributes, size / scale) * scale;
    float tracking = trackingOf(fragment.textAttributes, size / scale) * scale;
    bool mono = isMonoFamily(fragment.textAttributes.fontFamily);
    const std::string& family = fragment.textAttributes.fontFamily;
    PaintSegment style;
    style.fontSize = size;
    style.bold = bold;
    style.italic = isItalic(fragment.textAttributes);
    style.letterSpacing = tracking;
    style.family = family;
    if (fragment.textAttributes.foregroundColor) {
      style.color = colorToRgba(*fragment.textAttributes.foregroundColor);
      style.hasColor = true;
    }
    using Deco = facebook::react::TextDecorationLineType;
    auto deco = fragment.textAttributes.textDecorationLineType;
    style.underline =
        deco && (*deco == Deco::Underline ||
                 *deco == Deco::UnderlineStrikethrough);
    style.strikethrough =
        deco && (*deco == Deco::Strikethrough ||
                 *deco == Deco::UnderlineStrikethrough);
    style.decorationColor =
        fragment.textAttributes.textDecorationColor
            ? colorToRgba(*fragment.textAttributes.textDecorationColor)
            : style.color;
    const std::string& text = fragment.string;
    std::string word;
    for (size_t i = 0; i < text.size(); i++) {
      char c = text[i];
      if (c == '\n') {
        // Explicit line break: flush the pending word, then the line
        // (even when empty — "a\n\nb" has an empty middle line).
        if (!word.empty()) {
          addWord(word, size, bold, lineHeight, tracking, mono, family, style);
          word.clear();
        }
        flushLine();
      } else if (c == ' ') {
        if (!word.empty()) {
          addWord(word, size, bold, lineHeight, tracking, mono, family, style);
          word.clear();
        }
        // Consecutive spaces collapse to one (the reconciler does not
        // preserve runs of spaces either).
      } else {
        word += c;
      }
    }
    if (!word.empty()) {
      addWord(word, size, bold, lineHeight, tracking, mono, family, style);
      word.clear();
    }
  }
  // The trailing line: push it unless the text ended with a newline
  // (whose flush already emitted the final empty line) — but an empty
  // string still measures as one (empty) line.
  if (!cur.text.empty() || !cur.attachments.empty() || lines.empty()) {
    if (curMaxFont == 0)
      curMaxFont = kDefaultFontSize;
    flushLine();
  }

  (void)maxLines; // truncation/ellipsization: wrapLines wrapper
  return lines;
}

// Wrap + ParagraphAttributes semantics: adjustsFontSizeToFit shrinks
// the font (to minimumFontScale) until the text fits maxWidth within
// maximumNumberOfLines; remaining overflow ellipsizes the last kept
// line (ellipsizeMode tail/head/middle; clip truncates silently) so
// painted text never exceeds its frame.
std::vector<SevynTextLayoutManager::Line> SevynTextLayoutManager::wrapLines(
    const facebook::react::AttributedString& attributedString,
    float maxWidth,
    const facebook::react::ParagraphAttributes& paragraphAttributes) const {
  int maxLines = paragraphAttributes.maximumNumberOfLines;
  bool bounded = maxWidth > 0 && !std::isinf(maxWidth);
  auto fits = [&](const std::vector<Line>& lines) {
    if (maxLines > 0 && (int)lines.size() > maxLines)
      return false;
    if (bounded)
      for (const auto& line : lines)
        if (line.width > maxWidth + 0.5f)
          return false;
    return true;
  };
  auto lines = wrapLinesScaled(attributedString, maxWidth, maxLines, 1.0f);
  if (paragraphAttributes.adjustsFontSizeToFit && bounded && !fits(lines)) {
    float minScale = paragraphAttributes.minimumFontScale;
    if (std::isnan(minScale) || minScale <= 0 || minScale > 1)
      minScale = 0.5f;
    // Binary search the largest scale that fits (widths scale
    // linearly; wrap points only improve as scale drops).
    float lo = minScale, hi = 1.0f;
    auto loLines = wrapLinesScaled(attributedString, maxWidth, maxLines, lo);
    if (fits(loLines)) {
      for (int i = 0; i < 12; i++) {
        float mid = (lo + hi) / 2;
        auto midLines =
            wrapLinesScaled(attributedString, maxWidth, maxLines, mid);
        if (fits(midLines)) {
          lo = mid;
          loLines = midLines;
        } else {
          hi = mid;
        }
      }
      lines = loLines;
    } else {
      lines = loLines; // smallest allowed; ellipsize the rest
    }
  }
  bool truncated = maxLines > 0 && (int)lines.size() > maxLines;
  if (truncated) {
    // Attachments on dropped lines are clipped, not placed.
    for (size_t i = (size_t)maxLines; i < lines.size(); i++)
      for (const auto& att : lines[i].attachments)
        lines[(size_t)maxLines - 1].clippedAttachmentIndices.push_back(att.index);
    lines.resize((size_t)maxLines);
  }
  if (!bounded || lines.empty())
    return lines;
  auto ellipsize = [&](Line& line, bool moreContent) {
    if (line.width <= maxWidth + 0.5f && !moreContent)
      return;
    using Mode = facebook::react::EllipsizeMode;
    Mode mode = paragraphAttributes.ellipsizeMode;
    // RN's JS default ellipsizeMode is "tail", but ParagraphAttributes
    // defaults to Clip and our renderer never sets it — truncated
    // text ellipsizes at the tail unless head/middle was named.
    const std::string dots = "\xE2\x80\xA6"; // U+2026
    auto widthOf = [&](const std::string& t) {
      return painter_->measureTextWidth(
          t, line.fontSize, line.bold, line.letterSpacing, line.mono,
          line.family);
    };
    std::string text = line.text;
    if (mode == Mode::Head) {
      while (!text.empty() && widthOf(dots + text) > maxWidth)
        text.erase(0, utf8Ceil(text, 1));
      text = dots + text;
    } else if (mode == Mode::Middle) {
      while (text.size() > 2 && widthOf(text) > maxWidth) {
        size_t mid = utf8Floor(text, text.size() / 2);
        size_t cut = utf8Ceil(text, mid + 1);
        if (cut <= mid)
          break;
        text.erase(mid, cut - mid);
      }
      if (widthOf(text) > maxWidth || moreContent) {
        size_t mid = utf8Floor(text, text.size() / 2);
        text = text.substr(0, mid) + dots + text.substr(utf8Ceil(text, mid));
        while (text.size() > dots.size() && widthOf(text) > maxWidth) {
          size_t m2 = utf8Floor(text, text.size() / 2);
          text.erase(m2, utf8Ceil(text, m2 + 1) - m2);
        }
      }
    } else { // Tail / Clip
      while (!text.empty() && widthOf(text + dots) > maxWidth) {
        size_t cut = utf8Floor(text, text.size() - 1);
        text.resize(cut);
        while (!text.empty() && text.back() == ' ')
          text.pop_back();
      }
      text += dots;
    }
    line.text = text;
    float textWidth = std::min(widthOf(text), maxWidth);
    float keptWidth = textWidth;
    for (auto& att : line.attachments) {
      if (att.x + att.width > maxWidth + 0.5f)
        att.clipped = true;
      else if (att.x + att.width > keptWidth)
        keptWidth = att.x + att.width;
    }
    line.width = keptWidth;
    // Ellipsized text no longer matches the run segments:
    // collapse to one segment in the line's dominant style.
    PaintSegment seg;
    seg.text = text;
    seg.width = line.width;
    seg.fontSize = line.fontSize;
    seg.bold = line.bold;
    seg.italic = line.italic;
    seg.letterSpacing = line.letterSpacing;
    seg.family = line.family;
    if (!line.segments.empty()) {
      seg.color = line.segments.front().color;
      seg.hasColor = line.segments.front().hasColor;
    }
    line.segments = {seg};
  };
  for (size_t i = 0; i < lines.size(); i++)
    ellipsize(lines[i], truncated && i + 1 == lines.size());
  return lines;
}

std::vector<SevynTextLayoutManager::PaintLine>
SevynTextLayoutManager::paintLines(
    const facebook::react::AttributedStringBox& attributedStringBox,
    const facebook::react::ParagraphAttributes& paragraphAttributes,
    const facebook::react::Size& size) const {
  std::vector<PaintLine> result;
  if (attributedStringBox.getMode() !=
      facebook::react::AttributedStringBox::Mode::Value)
    return result;
  const auto& attributed = attributedStringBox.getValue();
  auto lines = wrapLines(attributed, size.width, paragraphAttributes);
  // Paragraph alignment (textAlign) rides the fragments'
  // TextAttributes; the first fragment that names one wins.
  using Align = facebook::react::TextAlignment;
  Align align = Align::Natural;
  for (const auto& fragment : attributed.getFragments()) {
    if (fragment.textAttributes.alignment) {
      align = *fragment.textAttributes.alignment;
      break;
    }
  }
  float y = 0;
  for (size_t li = 0; li < lines.size(); li++) {
    const auto& line = lines[li];
    PaintLine out;
    out.text = line.text;
    out.y = y;
    out.width = line.width;
    out.height = line.height;
    out.fontSize = line.fontSize;
    out.bold = line.bold;
    out.italic = line.italic;
    out.letterSpacing = line.letterSpacing;
    out.family = line.family;
    out.segments = line.segments;
    out.attachments = line.attachments;
    float avail = size.width > 0 && !std::isinf(size.width)
        ? std::max(0.0f, size.width - line.width)
        : 0;
    if (align == Align::Center)
      out.x = avail / 2;
    else if (align == Align::Right || align == Align::End)
      out.x = avail;
    else if (align == Align::Justified && li + 1 < lines.size() &&
             out.segments.size() > 1 && avail > 0) {
      float gap = avail / (float)(out.segments.size() - 1);
      for (size_t si = 1; si < out.segments.size(); si++)
        out.segments[si].x += gap * (float)si;
    }
    for (auto& att : out.attachments)
      att.x += out.x;
    result.push_back(out);
    y += line.height;
  }
  return result;
}

facebook::react::TextMeasurement SevynTextLayoutManager::measure(
    const facebook::react::AttributedStringBox& attributedStringBox,
    const facebook::react::ParagraphAttributes& paragraphAttributes,
    const facebook::react::TextLayoutContext& layoutContext,
    const facebook::react::LayoutConstraints& layoutConstraints) const {
  if (attributedStringBox.getMode() != facebook::react::AttributedStringBox::Mode::Value) {
    // Opaque-pointer boxes carry no string to measure; the cxx stub
    // returns the minimum size for them.
    facebook::react::TextMeasurement measurement;
    measurement.size = layoutConstraints.minimumSize;
    return measurement;
  }

  facebook::react::TextMeasureCacheKey key{
      .attributedString = attributedStringBox.getValue(),
      .paragraphAttributes = paragraphAttributes,
      .layoutConstraints = layoutConstraints,
      .pointScaleFactor = layoutContext.pointScaleFactor,
  };
  return textMeasureCache_.get(key, [&]() {
    const auto& attributedString = attributedStringBox.getValue();
    float maxWidth = layoutConstraints.maximumSize.width;
    auto lines = wrapLines(attributedString, maxWidth, paragraphAttributes);
    facebook::react::Size size{.width = 0, .height = 0};
    for (const auto& line : lines) {
      if (line.width > size.width)
        size.width = line.width;
      size.height += line.height;
    }
    size = facebook::react::internal_roundTextMeasurementToPixelGrid(
        size, layoutContext.pointScaleFactor);
    size = layoutConstraints.clamp(size);

    facebook::react::TextMeasurement measurement;
    measurement.size = size;
    // Attachment frames in fragment order: bottom-aligned in
    // their line, shifted by the paragraph alignment within the
    // measured width. Anything not placed (dropped line,
    // ellipsized past the frame, clamped out) is clipped.
    int attachmentCount = 0;
    for (const auto& fragment : attributedString.getFragments())
      if (fragment.isAttachment())
        attachmentCount++;
    measurement.attachments.assign(
        (size_t)attachmentCount,
        facebook::react::TextMeasurement::Attachment{
            .frame = {.origin = {.x = 0, .y = 0},
                      .size = {.width = 0, .height = 0}},
            .isClipped = true});
    using Align = facebook::react::TextAlignment;
    Align align = Align::Natural;
    for (const auto& fragment : attributedString.getFragments()) {
      if (fragment.textAttributes.alignment) {
        align = *fragment.textAttributes.alignment;
        break;
      }
    }
    float lineY = 0;
    for (const auto& line : lines) {
      float avail = std::max(0.0f, size.width - line.width);
      float alignX = 0;
      if (align == Align::Center)
        alignX = avail / 2;
      else if (align == Align::Right || align == Align::End)
        alignX = avail;
      for (const auto& att : line.attachments) {
        if (att.index < 0 || att.index >= attachmentCount)
          continue;
        auto& out = measurement.attachments[(size_t)att.index];
        out.frame.origin.x = alignX + att.x;
        out.frame.origin.y = lineY + std::max(0.0f, line.height - att.height);
        out.frame.size.width = att.width;
        out.frame.size.height = att.height;
        out.isClipped = att.clipped ||
            out.frame.origin.x + att.width > size.width + 0.5f ||
            out.frame.origin.y + att.height > size.height + 0.5f;
      }
      lineY += line.height;
    }
    return measurement;
  });
}

facebook::react::LinesMeasurements SevynTextLayoutManager::measureLines(
    const facebook::react::AttributedStringBox& attributedStringBox,
    const facebook::react::ParagraphAttributes& paragraphAttributes,
    const facebook::react::Size& size) const {
  facebook::react::LinesMeasurements result;
  if (attributedStringBox.getMode() != facebook::react::AttributedStringBox::Mode::Value)
    return result;
  auto lines =
      wrapLines(attributedStringBox.getValue(), size.width, paragraphAttributes);
  float y = 0;
  for (const auto& line : lines) {
    float ascender = line.fontSize * 0.8f;
    float descender = line.fontSize * 0.2f;
    result.push_back(facebook::react::LineMeasurement(
        line.text,
        facebook::react::Rect{.origin = {.x = 0, .y = y},
                              .size = {.width = std::min(line.width, size.width > 0 ? size.width : line.width), .height = line.height}},
        descender, line.fontSize * 0.7f /* capHeight */, ascender,
        line.fontSize * 0.5f /* xHeight */));
    y += line.height;
  }
  return result;
}

} // namespace sevyn::fabric
