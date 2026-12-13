// SevynOS v2 — touch-input test (tap/touch support).
//
// Drives TouchTranslator (touch-input.h) with no Wayland, no
// compositor and no Hermes:
//   1. a tap is enter + left-button press on down, release at the
//      down point on up — a click, on the pointer path;
//   2. sub-threshold motion (finger jitter, both axes within the
//      4px pointer-drag threshold) is suppressed and the release
//      still lands at the down point, so a tap cannot jitter off
//      a small target;
//   3. motion past the threshold on either axis becomes a drag:
//      that motion and every later one is delivered, and the
//      release lands at the last motion point (the drop point);
//   4. exactly at the threshold is still a tap (the drag.ts rule
//      is <=, per axis);
//   5. a second finger is ignored entirely — no second press, no
//      steal, and it does not become primary when the first
//      finger lifts; the next fresh down taps normally (id reuse
//      included);
//   6. stray motion/up with nothing active emit nothing;
//   7. cancel ends the gesture as a leave at the last point,
//      never as a release, and a cancel with nothing active
//      emits nothing; a tap after a cancel works.
//
// The Wayland wiring (seat-capability subscription, motion
// coalescing at the touch frame) is proven by the host-compile
// job, and a real tap is on-device only — nested mode never
// delivers touch events, so CI cannot prove one.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        -o /tmp/test-touch-input v2/rn/host/test-touch-input.cc
//        && /tmp/test-touch-input
#include <cstdio>
#include <string>
#include <vector>

#include "touch-input.h"

using namespace sevyn;

namespace {

int failures = 0;

void check(bool ok, const std::string& name) {
  printf("%s - %s\n", ok ? "ok" : "FAIL", name.c_str());
  if (!ok)
    failures++;
}

struct Recorder {
  std::vector<TouchTranslator::Event> events;
  void operator()(const TouchTranslator::Event& ev) { events.push_back(ev); }
  std::string types() const {
    std::string out;
    for (const auto& ev : events) {
      if (!out.empty())
        out += ",";
      out += ev.type;
      if (std::string(ev.type) == "button")
        out += ev.pressed ? ":down" : ":up";
    }
    return out;
  }
};

bool near(double a, double b) { return a == b; }

} // namespace

int main() {
  // 1. A tap is a click: enter, press, release at the down point.
  {
    TouchTranslator t;
    Recorder r;
    t.down(0, 100, 200, r);
    check(t.active() && !t.dragging(), "tap: active, not dragging");
    t.up(0, r);
    check(!t.active(), "tap: inactive after up");
    check(r.types() == "enter,button:down,button:up",
          "tap: enter, press, release");
    check(r.events.size() == 3 && r.events[1].button == 0x110 &&
              near(r.events[2].x, 100) && near(r.events[2].y, 200),
          "tap: left button, release at the down point");
  }

  // 2. Jitter within the threshold never reaches JS; the release
  // still lands at the down point.
  {
    TouchTranslator t;
    Recorder r;
    t.down(0, 100, 200, r);
    t.motion(0, 102, 198, r);
    t.motion(0, 97, 203, r);
    t.up(0, r);
    check(r.types() == "enter,button:down,button:up",
          "jitter: sub-threshold motion suppressed");
    check(near(r.events.back().x, 100) && near(r.events.back().y, 200),
          "jitter: release at the down point");
  }

  // 3. Past the threshold it is a drag: motions delivered, the
  // release lands at the last motion point.
  {
    TouchTranslator t;
    Recorder r;
    t.down(0, 100, 200, r);
    t.motion(0, 103, 200, r); // jitter, suppressed
    t.motion(0, 100, 206, r); // dy 6 > 4: drag starts
    check(t.dragging(), "drag: dragging past the threshold");
    t.motion(0, 100, 240, r);
    t.motion(0, 101, 241, r); // back near the anchor: still a drag
    t.up(0, r);
    check(r.types() == "enter,button:down,motion,motion,motion,button:up",
          "drag: every motion past the threshold delivered");
    check(near(r.events.back().x, 101) && near(r.events.back().y, 241),
          "drag: release at the last motion point");
  }

  // 4. Exactly at the threshold (either axis) is still a tap;
  // one px past it on one axis is a drag.
  {
    TouchTranslator t;
    Recorder r;
    t.down(0, 100, 200, r);
    t.motion(0, 104, 196, r);
    check(!t.dragging() && r.events.size() == 2,
          "threshold: exactly 4px on both axes is still a tap");
    t.motion(0, 105, 196, r);
    check(t.dragging() && r.events.size() == 3,
          "threshold: 5px on one axis is a drag");
    t.up(0, r);
  }

  // 5. A second finger is ignored entirely and never promoted.
  {
    TouchTranslator t;
    Recorder r;
    t.down(0, 100, 200, r);
    t.down(1, 300, 400, r);   // second finger: no press
    t.motion(1, 320, 420, r); // its motion: nothing
    t.up(1, r);               // its up: nothing
    check(r.types() == "enter,button:down",
          "second finger: no press, no motion, no release");
    t.motion(0, 100, 230, r); // the primary still owns the gesture
    t.up(0, r);
    check(r.types() == "enter,button:down,motion,button:up",
          "second finger: the primary drags and releases");
    // The second finger is still down in the compositor's eyes,
    // but it never becomes primary: its motion/up stay ignored,
    // and only a fresh down starts the next tap (id reuse ok).
    t.motion(1, 340, 440, r);
    t.up(1, r);
    check(r.events.size() == 4, "second finger: never promoted");
    t.down(1, 50, 60, r);
    t.up(1, r);
    check(r.types() ==
              "enter,button:down,motion,button:up,enter,button:down,button:up",
          "second finger: a fresh down taps normally");
  }

  // 6. Stray motion/up with nothing active emit nothing; a
  // re-sent down for the active id is ignored.
  {
    TouchTranslator t;
    Recorder r;
    t.motion(0, 10, 10, r);
    t.up(0, r);
    check(r.events.empty(), "stray: motion/up with nothing active");
    t.down(0, 100, 200, r);
    t.down(0, 100, 200, r);
    check(r.types() == "enter,button:down",
          "stray: re-sent down for the active id ignored");
    t.up(0, r);
  }

  // 7. Cancel is a leave, never a release.
  {
    TouchTranslator t;
    Recorder r;
    t.cancel(r);
    check(r.events.empty(), "cancel: nothing active, nothing emitted");
    t.down(0, 100, 200, r);
    t.motion(0, 100, 260, r); // dragging
    t.cancel(r);
    check(!t.active(), "cancel: inactive after cancel");
    check(r.types() == "enter,button:down,motion,leave",
          "cancel: leave, not a release");
    check(near(r.events.back().x, 100) && near(r.events.back().y, 260),
          "cancel: leave at the last known point");
    t.up(0, r); // the cancelled point's up never arrives; if it
                // did, it must not release a second time
    check(r.events.size() == 4, "cancel: a later up emits nothing");
    t.down(0, 10, 20, r);
    t.up(0, r);
    check(r.types() ==
              "enter,button:down,motion,leave,enter,button:down,button:up",
          "cancel: the next tap works");
  }

  if (failures) {
    printf("%d failure(s)\n", failures);
    return 1;
  }
  printf("all touch-input checks passed\n");
  return 0;
}
