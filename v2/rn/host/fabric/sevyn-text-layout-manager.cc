// SevynOS v2 B1b — TextLayoutManager implementation (see the header).
#include "sevyn-text-layout-manager.h"

#include <cmath>
#include <limits>

#include <react/renderer/textlayoutmanager/TextMeasurementRounding.h>

#include "common.h"

namespace sevyn::fabric {

namespace {

// RN's default font size (points) when a fragment names none.
constexpr float kDefaultFontSize = 14.0f;
// The painter's line-height factor (painter.cc measureTextHeight).
constexpr float kLineHeightFactor = 1.25f;
// The painter has a regular and a bold face only; semibold and above
// render bold (same threshold the reconciler's installTextMeasure
// uses via Sevyn.measureText's bold flag).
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

} // namespace

SevynTextLayoutManager::SevynTextLayoutManager(
    const std::shared_ptr<const facebook::react::ContextContainer>& contextContainer)
    : facebook::react::TextLayoutManager(contextContainer),
      painter_(std::make_unique<sevyn::Painter>(1, 1)) {
  if (!painter_->fontReady())
    logLine("SEVYN_FABRIC_TEXT no usable font (DejaVu missing?) — text measures 0 wide");
}

std::vector<SevynTextLayoutManager::Line> SevynTextLayoutManager::wrapLines(
    const facebook::react::AttributedString& attributedString,
    float maxWidth,
    int maxLines) const {
  std::vector<Line> lines;
  Line cur;
  // The largest font size on the current line (drives its height).
  float curMaxFont = 0;

  auto flushLine = [&]() {
    cur.height = curMaxFont * kLineHeightFactor;
    lines.push_back(cur);
    cur = Line{};
    curMaxFont = 0;
  };

  // Append one word to the current line, wrapping first when it does
  // not fit. A word wider than maxWidth on its own still goes on a
  // line by itself (it overflows, matching the painter's wrap).
  auto addWord = [&](const std::string& word, float size, bool bold) {
    float wordW = painter_->measureTextWidth(word, size, bold);
    float spaceW = 0;
    if (!cur.text.empty())
      spaceW = painter_->measureTextWidth(" ", size, bold);
    bool noWrap = maxWidth <= 0 || std::isinf(maxWidth);
    if (!noWrap && !cur.text.empty() && cur.width + spaceW + wordW > maxWidth)
      flushLine();
    if (!cur.text.empty()) {
      cur.text += " ";
      cur.width += spaceW;
    }
    cur.text += word;
    cur.width += wordW;
    if (size > curMaxFont)
      curMaxFont = size;
  };

  for (const auto& fragment : attributedString.getFragments()) {
    if (fragment.isAttachment()) {
      // Attachments (inline images) are measured by the ImageManager
      // (B1d); B1b gives them a zero-size frame, as the cxx stub does.
      continue;
    }
    float size = fontSizeOf(fragment.textAttributes);
    bool bold = isBold(fragment.textAttributes);
    const std::string& text = fragment.string;
    std::string word;
    for (size_t i = 0; i < text.size(); i++) {
      char c = text[i];
      if (c == '\n') {
        // Explicit line break: flush the pending word, then the line
        // (even when empty — "a\n\nb" has an empty middle line).
        if (!word.empty()) {
          addWord(word, size, bold);
          word.clear();
        }
        flushLine();
      } else if (c == ' ') {
        if (!word.empty()) {
          addWord(word, size, bold);
          word.clear();
        }
        // Consecutive spaces collapse to one (the reconciler does not
        // preserve runs of spaces either).
      } else {
        word += c;
      }
    }
    if (!word.empty()) {
      addWord(word, size, bold);
      word.clear();
    }
  }
  // The trailing line: push it unless the text ended with a newline
  // (whose flush already emitted the final empty line) — but an empty
  // string still measures as one (empty) line.
  if (!cur.text.empty() || lines.empty()) {
    if (curMaxFont == 0)
      curMaxFont = kDefaultFontSize;
    flushLine();
  }

  if (maxLines > 0 && (int)lines.size() > maxLines)
    lines.resize((size_t)maxLines);
  return lines;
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
    auto lines = wrapLines(attributedString, maxWidth,
                           paragraphAttributes.maximumNumberOfLines);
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
    for (const auto& fragment : attributedString.getFragments()) {
      if (fragment.isAttachment()) {
        measurement.attachments.push_back(
            facebook::react::TextMeasurement::Attachment{
                .frame = {.origin = {.x = 0, .y = 0},
                          .size = {.width = 0, .height = 0}},
                .isClipped = false});
      }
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
  auto lines = wrapLines(attributedStringBox.getValue(), size.width,
                         paragraphAttributes.maximumNumberOfLines);
  float y = 0;
  for (const auto& line : lines) {
    float ascender = line.fontSize * 0.8f;
    float descender = line.fontSize * 0.2f;
    result.push_back(facebook::react::LineMeasurement(
        line.text,
        facebook::react::Rect{.origin = {.x = 0, .y = y},
                              .size = {.width = line.width, .height = line.height}},
        descender, line.fontSize * 0.7f /* capHeight */, ascender,
        line.fontSize * 0.5f /* xHeight */));
    y += line.height;
  }
  return result;
}

} // namespace sevyn::fabric
