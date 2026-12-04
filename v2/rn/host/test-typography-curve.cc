// SevynOS system typography — SF tracking curve unit test.
// Compile: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host -o
//   /tmp/test-typography-curve v2/rn/host/test-typography-curve.cc
// (no Wayland, no Hermes — same pattern as test-key-modifiers.cc).
// Pins the Apple HIG SF tracking anchors and the interpolation
// between them, so the JS twin (sevyn-renderer.js trackingForSize)
// and the C++ one (fabric/sevyn-typography.h) cannot drift apart
// silently.
#include <cmath>
#include <cstdio>
#include <cstdlib>

#include "fabric/sevyn-typography.h"

namespace {

int failures = 0;

void checkNear(float actual, float expected, const char* what) {
  if (std::fabs(actual - expected) > 0.001f) {
    std::fprintf(stderr, "FAIL: %s: got %f, want %f\n", what, actual,
                 expected);
    failures++;
  }
}

} // namespace

int main() {
  using sevyn::fabric::isMonoFamily;
  using sevyn::fabric::systemTrackingForSize;

  // HIG anchors (points).
  checkNear(systemTrackingForSize(10), 0.12f, "10pt tracks +0.12");
  checkNear(systemTrackingForSize(12), 0.0f, "12pt tracks 0");
  checkNear(systemTrackingForSize(13), -0.08f, "13pt tracks -0.08");
  checkNear(systemTrackingForSize(14), -0.15f, "14pt tracks -0.15");
  checkNear(systemTrackingForSize(15), -0.23f, "15pt tracks -0.23");
  checkNear(systemTrackingForSize(17), -0.43f, "17pt tracks -0.43");
  checkNear(systemTrackingForSize(20), -0.45f, "20pt tracks -0.45");
  checkNear(systemTrackingForSize(22), -0.26f, "22pt tracks -0.26");
  checkNear(systemTrackingForSize(26), 0.22f, "26pt tracks +0.22");
  checkNear(systemTrackingForSize(34), 0.4f, "34pt tracks +0.40");
  // Interpolation: halfway between the 13pt (-0.08) and 14pt (-0.15)
  // anchors is -0.115; halfway between 20pt (-0.45) and 22pt (-0.26)
  // is -0.355.
  checkNear(systemTrackingForSize(13.5f), -0.115f, "13.5pt interpolates");
  checkNear(systemTrackingForSize(21), -0.355f, "21pt interpolates");
  // Clamped outside the table.
  checkNear(systemTrackingForSize(4), 0.24f, "below the table clamps");
  checkNear(systemTrackingForSize(96), 0.4f, "above the table clamps");

  // Mono family names (case-insensitive); anything else is proportional.
  if (!isMonoFamily("monospace") || !isMonoFamily("Menlo") ||
      !isMonoFamily("SF Mono") || !isMonoFamily("Courier New") ||
      !isMonoFamily("ui-monospace"))
    failures++, std::fprintf(stderr, "FAIL: mono family not recognised\n");
  if (isMonoFamily("System") || isMonoFamily("DejaVu Sans") ||
      isMonoFamily(""))
    failures++, std::fprintf(stderr, "FAIL: proportional family read as mono\n");

  if (failures != 0) {
    std::fprintf(stderr, "%d typography-curve check(s) failed\n", failures);
    return 1;
  }
  std::printf("PASS: typography curve (%d checks)\n", 16);
  return 0;
}
