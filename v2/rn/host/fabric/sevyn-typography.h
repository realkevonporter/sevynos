// SevynOS system typography — the SF tracking curve.
//
// Apple's HIG Typography tracking table (SF Pro; the same curve serves
// macOS): tight through the teens (17pt: -0.43), neutral at 12pt,
// opening again at small sizes (10pt: +0.12) and large ones (26pt:
// +0.22). Linear interpolation between the table's integer sizes;
// clamped outside it. Header-only (no RN includes) so the
// TextLayoutManager and the standalone unit test
// (test-typography-curve.cc) can both use it. The JS twin lives in
// v2/rn/renderer/sevyn-renderer.js (trackingForSize) — keep the
// anchors identical.
#pragma once

#include <cctype>
#include <string>

namespace sevyn::fabric {

// Tracking in points for a given point size.
inline float systemTrackingForSize(float size) {
  // {size, tracking} anchors from the HIG table.
  static constexpr float kAnchors[][2] = {
      {6, 0.24f}, {10, 0.12f}, {12, 0.0f}, {13, -0.08f}, {14, -0.15f},
      {15, -0.23f}, {16, -0.31f}, {17, -0.43f}, {20, -0.45f}, {22, -0.26f},
      {26, 0.22f}, {28, 0.38f}, {34, 0.4f},
  };
  constexpr int kCount = sizeof(kAnchors) / sizeof(kAnchors[0]);
  if (size <= kAnchors[0][0])
    return kAnchors[0][1];
  for (int i = 1; i < kCount; i++) {
    if (size <= kAnchors[i][0]) {
      float s0 = kAnchors[i - 1][0], t0 = kAnchors[i - 1][1];
      float s1 = kAnchors[i][0], t1 = kAnchors[i][1];
      return t0 + (t1 - t0) * (size - s0) / (s1 - s0);
    }
  }
  return kAnchors[kCount - 1][1];
}

// Font families that select the monospaced system face (SF Mono's
// stand-in: DejaVu Sans Mono, staged in the image alongside the
// proportional face). Case-insensitive; anything else uses the
// proportional face.
inline bool isMonoFamily(const std::string& family) {
  std::string lower;
  lower.reserve(family.size());
  for (char c : family)
    lower += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  return lower == "monospace" || lower == "ui-monospace" ||
      lower == "sf mono" || lower == "sfmono-regular" || lower == "menlo" ||
      lower == "courier" || lower == "courier new" ||
      lower == "dejavu sans mono";
}

} // namespace sevyn::fabric
