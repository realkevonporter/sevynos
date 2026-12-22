// SevynOS v2 — key-repeat state machine test.
//
// Drives the real KeyRepeat (key-repeat.h) with a fake clock,
// proving, with no Wayland and no compositor:
//   1. defaults: nothing before ~450 ms, then repeats every
//      ~33 ms (30/s) while held — hold-Backspace keeps deleting.
//   2. release stops repeat; releasing a different key does not.
//   3. modifier keys never arm; pressing Shift mid-hold does not
//      disturb the armed key.
//   4. a second key press takes over; releasing it stops repeat
//      even though the first key was never released.
//   5. focus-loss cancel() disarms immediately.
//   6. repeat_info: positive rate/delay honored and clamped;
//      rate 0 (unconfigured compositor) keeps the defaults.
//   7. a stalled loop drops missed repeats instead of bursting:
//      one fire per pollDue, cadence resumes from now.
//   8. msUntilDue drives the dispatch poll clamp.
//
// The Wayland wiring (repeat_info stored, repeats fired through
// the KeyHandler from dispatch()) is proven by the host-compile
// job and the GF65 on-device proof in the PR body, not here.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        -o /tmp/test-key-repeat v2/rn/host/test-key-repeat.cc
//        && /tmp/test-key-repeat
#include <cstdio>
#include <string>

#include "key-repeat.h"

using namespace sevyn;

namespace {

int failures = 0;

void check(bool ok, const std::string& name) {
  printf("%s - %s\n", ok ? "ok" : "FAIL", name.c_str());
  if (!ok)
    failures++;
}

constexpr uint32_t kBackspace = 14; // KEY_BACKSPACE
constexpr uint32_t kA = 30;         // KEY_A
constexpr uint32_t kShift = 42;
constexpr uint32_t kCtrl = 29;

} // namespace

int main() {
  // 1. Defaults: delay then cadence.
  {
    KeyRepeat r;
    r.onKey(kBackspace, true, 1000);
    check(r.armed() && r.heldKey() == kBackspace, "press arms repeat");
    check(r.pollDue(1000) == 0, "no repeat at press time");
    check(r.pollDue(1449) == 0, "no repeat before the 450ms delay");
    check(r.pollDue(1450) == kBackspace, "first repeat at 450ms");
    check(r.pollDue(1482) == 0, "no repeat inside the 33ms interval");
    check(r.pollDue(1483) == kBackspace, "second repeat 33ms later");
    check(r.pollDue(1516) == kBackspace, "third repeat keeps cadence");
  }

  // 2. Release stops; other-key release does not.
  {
    KeyRepeat r;
    r.onKey(kBackspace, true, 0);
    r.onKey(kA, false, 100); // stray release of a key never held
    check(r.armed(), "releasing another key keeps repeat armed");
    check(r.pollDue(450) == kBackspace, "repeat still fires");
    r.onKey(kBackspace, false, 460);
    check(!r.armed(), "release disarms");
    check(r.pollDue(10000) == 0, "no repeat after release");
    check(r.msUntilDue(10000) == -1, "msUntilDue -1 when disarmed");
  }

  // 3. Modifiers never arm and never disturb.
  {
    KeyRepeat r;
    r.onKey(kCtrl, true, 0);
    r.onKey(kShift, true, 0);
    check(!r.armed(), "modifier presses do not arm repeat");
    r.onKey(kA, true, 0);
    r.onKey(kShift, false, 200);
    r.onKey(kShift, true, 300);
    check(r.pollDue(450) == kA,
          "shift press/release mid-hold keeps the armed key");
  }

  // 4. Second key takes over.
  {
    KeyRepeat r;
    r.onKey(kA, true, 0);
    r.onKey(kBackspace, true, 100);
    check(r.pollDue(450) == 0, "takeover restarts the delay");
    check(r.pollDue(550) == kBackspace, "newest key repeats");
    r.onKey(kBackspace, false, 560);
    check(!r.armed(), "releasing the newest key stops repeat");
    check(r.pollDue(5000) == 0,
          "first key does not resume after takeover release");
  }

  // 5. Focus-loss cancel.
  {
    KeyRepeat r;
    r.onKey(kBackspace, true, 0);
    r.cancel();
    check(!r.armed() && r.pollDue(10000) == 0, "cancel disarms");
  }

  // 6. repeat_info handling.
  {
    KeyRepeat r;
    r.setRepeatInfo(0, 0);
    check(r.delayMs() == 450 && r.intervalMs() == 33,
          "rate 0 keeps defaults (unconfigured compositor)");
    r.setRepeatInfo(25, 200);
    check(r.delayMs() == 200 && r.intervalMs() == 40,
          "positive rate/delay honored");
    r.setRepeatInfo(100000, 100000);
    check(r.delayMs() == 2000 && r.intervalMs() == 10,
          "absurd values clamped");
    r.onKey(kA, true, 0);
    check(r.pollDue(1999) == 0 && r.pollDue(2000) == kA,
          "clamped delay drives firing");
  }

  // 7. Stall: no burst catch-up.
  {
    KeyRepeat r;
    r.onKey(kBackspace, true, 0);
    check(r.pollDue(10000) == kBackspace,
          "one repeat after a 10s stall, not ~290");
    check(r.pollDue(10000) == 0, "no second burst fire at same instant");
    check(r.pollDue(10033) == kBackspace, "cadence resumes from now");
  }

  // 8. msUntilDue.
  {
    KeyRepeat r;
    check(r.msUntilDue(0) == -1, "msUntilDue -1 before any press");
    r.onKey(kA, true, 1000);
    check(r.msUntilDue(1000) == 450, "msUntilDue counts the delay");
    check(r.msUntilDue(2000) == 0, "msUntilDue floors at 0 when overdue");
  }

  printf(failures == 0 ? "ALL PASS\n" : "%d FAILURES\n", failures);
  return failures == 0 ? 0 : 1;
}
