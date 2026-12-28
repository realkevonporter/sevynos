// SevynOS v2 B1b — TextLayoutManager implementation.
//
// Re-expresses the painter's FreeType capability behind Fabric's
// TextLayoutManager interface (DESIGN.md §1.5): measure an attributed
// string (text + font size + weight + max width) → line breaks + the
// measured size, using the painter's measure + a greedy word wrap,
// with Fabric's TextMeasureCache in front. Lives in the host tree, NOT
// the vendor tree (vendored sources are never patched, W1 rule).
//
// The interface is the cxx platform TextLayoutManager (subclassed) +
// measureLines (so TextLayoutManagerExtended::supportsLineMeasurement()
// is true, and ParagraphShadowNode::baseline + onTextLayout work).
// prepareLayout / measurePreparedLayout are deliberately NOT provided:
// supportsPreparedTextLayout() is then false at compile time and
// ParagraphShadowNode::measureContent takes the measure() path.
// No new font code, no complex text shaping (W3 concern; the
// reconciler doesn't do it either, so parity not regression).
//
// HEADLESS: the host has no Wayland and no Painter in headless mode,
// so this class owns its OWN measurement Painter (1x1 — memfd + mmap
// work headless, no Wayland needed; the font faces load from the
// DejaVu paths, plus any bundled fonts the host loads with
// loadBundledFonts). It is never presented; it exists only to measure.
// The font MUST be present for a real wrap: without a font,
// measureTextWidth returns 0 for every word, so nothing wraps and the
// height is one line. (fonts-dejavu-core is installed in the
// host-compile CI job for exactly this reason.)
#pragma once

#include <memory>
#include <string>
#include <vector>

#include <react/renderer/attributedstring/AttributedStringBox.h>
#include <react/renderer/attributedstring/ParagraphAttributes.h>
#include <react/renderer/textlayoutmanager/TextLayoutManager.h>
#include <react/renderer/textlayoutmanager/TextMeasureCache.h>

#include "painter.h"

namespace sevyn::fabric {

class SevynTextLayoutManager final : public facebook::react::TextLayoutManager {
 public:
  explicit SevynTextLayoutManager(
      const std::shared_ptr<const facebook::react::ContextContainer>& contextContainer);
  ~SevynTextLayoutManager() override = default;

  SevynTextLayoutManager(const SevynTextLayoutManager&) = delete;
  SevynTextLayoutManager& operator=(const SevynTextLayoutManager&) = delete;

  // The primary measurement path (ParagraphShadowNode::measureContent).
  // Cached in the inherited TextMeasureCache.
  facebook::react::TextMeasurement measure(
      const facebook::react::AttributedStringBox& attributedStringBox,
      const facebook::react::ParagraphAttributes& paragraphAttributes,
      const facebook::react::TextLayoutContext& layoutContext,
      const facebook::react::LayoutConstraints& layoutConstraints) const override;

  // Line measurements (ParagraphShadowNode::baseline + onTextLayout).
  // Not cached in B1b (called once per layout, not on the hot path).
  facebook::react::LinesMeasurements measureLines(
      const facebook::react::AttributedStringBox& attributedStringBox,
      const facebook::react::ParagraphAttributes& paragraphAttributes,
      const facebook::react::Size& size) const;

  // One line as the mount paints it: text + frame + the exact font
  // metrics layout measured with (size after adjustsFontSizeToFit
  // scaling, weight, family, tracking). Paint and measure must agree
  // or small text overflows its frame.
  // One styled run inside a line (nested Text): its own font,
  // colour and decoration, positioned at x within the line.
  struct PaintSegment {
    std::string text;
    float x = 0, width = 0;
    float fontSize = 0;
    bool bold = false;
    bool italic = false;
    float letterSpacing = 0;
    std::string family;
    uint32_t color = 0x000000ff; // 0xRRGGBBAA
    bool hasColor = false;
    bool underline = false;
    bool strikethrough = false;
    uint32_t decorationColor = 0x000000ff;
  };
  struct PaintLine {
    std::string text;
    float x = 0, y = 0, width = 0, height = 0;
    float fontSize = 0;
    bool bold = false;
    bool italic = false;
    float letterSpacing = 0;
    std::string family;
    std::vector<PaintSegment> segments;
    // Inline attachments (View/Image children of Text) placed on
    // this line: index is the attachment ordinal in fragment order
    // (the order TextMeasurement.attachments expects), x is the
    // offset within the line. The box is bottom-aligned in the
    // line, matching the reconciler's inline boxes.
    struct Attachment {
      int index = 0;
      float x = 0, width = 0, height = 0;
      bool clipped = false;
    };
    std::vector<Attachment> attachments;
    // Attachment ordinals whose lines were dropped by
    // maximumNumberOfLines truncation (recorded on the last kept
    // line so measure() can report them clipped).
    std::vector<int> clippedAttachmentIndices;
  };
  std::vector<PaintLine> paintLines(
      const facebook::react::AttributedStringBox& attributedStringBox,
      const facebook::react::ParagraphAttributes& paragraphAttributes,
      const facebook::react::Size& size) const;

  // Direct text-width measurement (W6 TextInput cursor/selection):
  // the painter's exact width for one unwrapped string — no
  // word-wrap, so runs of spaces measure exactly (measure() goes
  // through wrapLines, which collapses them). family names a
  // registered face (see Painter::measureTextWidth); "" is the
  // system faces.
  float measureTextWidth(const std::string& text, float size, bool bold,
                         const std::string& family = "") const {
    return painter_->measureTextWidth(text, size, bold, 0, false, family);
  }

  // Load the bundle's fonts into the measurement painter's registry
  // (see Painter::loadBundledFonts). The host calls this once per
  // bundle, before it evaluates, so measure and paint agree on every
  // family.
  void loadBundledFonts(const std::string& bundleDir) {
    if (painter_)
      painter_->loadBundledFonts(bundleDir);
  }
  bool loadFontAs(const std::string& path, const std::string& family) {
    return painter_ && painter_->loadFontAs(path, family);
  }
  bool hasFont(const std::string& family) const {
    return painter_ && painter_->hasFont(family);
  }

 private:
  // One wrapped line: its text, its measured width, its line height,
  // and the largest font size on it (for the line metrics).
  struct Line {
    std::string text;
    float width = 0;
    float height = 0;
    float fontSize = 0;
    bool bold = false;
    bool italic = false;
    bool mono = false;
    float letterSpacing = 0;
    std::string family;
    std::vector<PaintSegment> segments;
    std::vector<PaintLine::Attachment> attachments;
    std::vector<int> clippedAttachmentIndices;
  };

  // Greedy word-wrap of the attributed string at maxWidth (<= 0 or
  // infinite = no wrap), honouring explicit newlines and truncating to
  // maxLines (0 = unlimited). Words are measured with their own
  // fragment's font (size/bold). Returns the lines in order.
  std::vector<Line> wrapLines(
      const facebook::react::AttributedString& attributedString,
      float maxWidth,
      const facebook::react::ParagraphAttributes& paragraphAttributes) const;
  std::vector<Line> wrapLinesScaled(
      const facebook::react::AttributedString& attributedString,
      float maxWidth,
      int maxLines,
      float scale) const;

  // The measurement Painter (owned; 1x1, never presented). Mutable so
  // the const measure()/measureLines() can use its (non-const) measure
  // methods, which mutate the glyph cache.
  mutable std::unique_ptr<sevyn::Painter> painter_;
};

} // namespace sevyn::fabric
