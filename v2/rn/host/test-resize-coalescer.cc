// SevynOS v2 — resize-coalescer test (window-resize lag fix,
// Option A).
//
// Drives ResizeCoalescer (resize-coalescer.h) with no Wayland, no
// compositor and no Hermes:
//   1. a burst of records yields exactly one take, at the latest
//      size — intermediate sizes are never applied;
//   2. a second take without a new record is empty — one resize
//      per burst, not one per configure;
//   3. a record after a take is pending again — a one-off
//      configure (maximize, output mode change) is never held
//      past the tick that takes it;
//   4. the slot starts empty.
//
// The Wayland wiring (which handlers record, the size-change gate
// while a resize is pending, the tick drain in flushPendingResize)
// is proven by the host-compile job and by the genesis/m9 checks'
// maximize + resize-drag verdicts, not here — the same split as
// test-file-drag.cc.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        -o /tmp/test-resize-coalescer v2/rn/host/test-resize-coalescer.cc
//        && /tmp/test-resize-coalescer
#include <cstdio>
#include <string>

#include "resize-coalescer.h"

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
  // 1. A burst yields one take, at the latest size.
  {
    ResizeCoalescer c;
    c.record(800, 600);
    c.record(801, 600);
    c.record(900, 700);
    c.record(1200, 800);
    check(c.pending(), "burst: pending after records");
    int w = 0, h = 0;
    bool took = c.take(w, h);
    check(took && w == 1200 && h == 800,
          "burst: one take at the latest size",
          "took " + std::to_string(w) + "x" + std::to_string(h));
  }
  // 2. A second take without a new record is empty.
  {
    ResizeCoalescer c;
    c.record(800, 600);
    c.record(1200, 800);
    int w = 0, h = 0;
    check(c.take(w, h), "second-take: first take succeeds");
    check(!c.pending(), "second-take: not pending after take");
    check(!c.take(w, h),
          "second-take: no second resize for the same burst");
  }
  // 3. A record after a take is pending again (one-off promptness).
  {
    ResizeCoalescer c;
    c.record(800, 600);
    int w = 0, h = 0;
    check(c.take(w, h), "one-off: first take succeeds");
    c.record(1920, 1080);
    check(c.pending(), "one-off: pending again after a new record");
    bool took = c.take(w, h);
    check(took && w == 1920 && h == 1080,
          "one-off: take returns the new size promptly",
          "took " + std::to_string(w) + "x" + std::to_string(h));
    check(!c.take(w, h), "one-off: slot empty after the take");
  }
  // 4. The slot starts empty.
  {
    ResizeCoalescer c;
    int w = 0, h = 0;
    check(!c.pending(), "fresh: not pending");
    check(!c.take(w, h), "fresh: take is empty");
  }

  if (failures == 0) {
    printf("test-resize-coalescer: all checks passed\n");
    return 0;
  }
  printf("test-resize-coalescer: %d check(s) FAILED\n", failures);
  return 1;
}
