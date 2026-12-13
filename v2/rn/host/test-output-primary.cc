// SevynOS v2 — HDMI P4 (host binds primary): primary-output pick test.
//
// Drives the pure pick rule in output-primary.h with no Wayland
// display, no compositor, and no Hermes:
//
//   1. one output, no name -> it wins (single-output / Weston case).
//   2. HDMI (SEVYN-2) bound FIRST, primary (SEVYN-1) second -> the
//      primary wins, not the first global (the P4 bug case: the old
//      "first output wins" host would have sized the shell to the TV).
//   3. primary bound first -> it still wins.
//   4. no SEVYN-1 anywhere (SEVYN-2 only) -> first bound wins
//      (pre-P4 fallback, unchanged behaviour).
//   5. `SEVYN-10` is NOT the primary (the match is exact).
//   6. no outputs at all -> -1 (the caller keeps its size).
//   7. three outputs, primary last -> the primary wins.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I. -o /tmp/test-output-primary
//        test-output-primary.cc
#include <cstdio>
#include <string>
#include <vector>

#include "output-primary.h"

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

OutputInfo out(const std::string& name, int width = 1920, int height = 1080) {
  OutputInfo info;
  info.name = name;
  info.width = width;
  info.height = height;
  info.preferred = true;
  return info;
}

}  // namespace

int main() {
  check(pickPrimaryOutput({out("")}) == 0, "single unnamed output wins");
  check(pickPrimaryOutput({out("SEVYN-2", 3840, 2160), out("SEVYN-1")}) == 1,
        "HDMI first, primary second -> primary wins",
        "the P4 bug case");
  check(pickPrimaryOutput({out("SEVYN-1"), out("SEVYN-2", 3840, 2160)}) == 0,
        "primary first still wins");
  check(pickPrimaryOutput({out("SEVYN-2", 3840, 2160)}) == 0,
        "no SEVYN-1 -> first bound wins (fallback)");
  check(pickPrimaryOutput({out("SEVYN-10"), out("SEVYN-2")}) == 0,
        "SEVYN-10 is not the primary (exact match)");
  check(pickPrimaryOutput({}) == -1, "no outputs -> -1");
  check(pickPrimaryOutput({out("SEVYN-2"), out("SEVYN-3"), out("SEVYN-1")}) ==
            2,
        "primary last of three wins");
  // display-primary (Genesis pin 79f20e41): an explicit choice
  // beats the SEVYN-1 convention; a stale choice (unplugged)
  // falls back to it instead of picking nothing.
  check(pickPrimaryOutput({out("SEVYN-1"), out("SEVYN-2", 3840, 2160)},
                          "SEVYN-2") == 1,
        "explicit primary beats the SEVYN-1 convention");
  check(pickPrimaryOutput({out("SEVYN-2"), out("SEVYN-1")}, "SEVYN-9") == 1,
        "stale explicit primary falls back to SEVYN-1");
  check(pickPrimaryOutput({out("SEVYN-2")}, "SEVYN-9") == 0,
        "stale explicit primary, no SEVYN-1 -> first bound");
  check(pickPrimaryOutput({}, "SEVYN-2") == -1,
        "explicit primary with no outputs -> -1");

  if (failures != 0) {
    printf("FAILURES: %d\n", failures);
    return 1;
  }
  printf("all output-primary tests passed\n");
  return 0;
}
