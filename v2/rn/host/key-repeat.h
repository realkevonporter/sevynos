// SevynOS v2 — key repeat (press-and-hold).
//
// Wayland compositors do not repeat keys for clients: wl_keyboard
// sends one press and one release, plus a repeat_info event (rate
// in keys/second, delay in ms before repeating starts) and the
// CLIENT synthesizes the repeats. The host used to discard
// repeat_info in a no-op handler, so holding Backspace deleted
// exactly one character — Kevon, GF65 2026-12-21: "press-hold
// backspace should continue deleting like other OS".
//
// This is the pure state machine; wayland.cc owns one instance,
// feeds it every keyboard press/release and the repeat_info
// values, and fires the held key through the normal KeyHandler
// from dispatch() when a repeat comes due. Because the repeat
// re-enters the same key path as a physical press, every surface
// benefits with no per-app work: Terminal, TextInputs, the
// Browser address pill, and web page fields alike.
//
// Defaults match the common desktop feel (~450 ms delay, ~30/s)
// and apply until repeat_info arrives. A compositor rate of 0
// means "repeat disabled" in the protocol, but SevynOS has no
// repeat setting yet, so a 0 can only be an unconfigured
// compositor default — it falls back to the defaults instead of
// silently breaking press-and-hold. When a Settings toggle
// exists, it should drive setRepeatInfo explicitly. Positive
// compositor values are honored, clamped to sane bounds so a
// bogus rate cannot flood the JS thread.
//
// Modifier keys never repeat (holding Ctrl must not spam), and
// only the most recently pressed key repeats — pressing a second
// key takes over, releasing it stops repeat even if the first key
// is still physically down (the standard desktop behaviour).
// Dependency-free so it is unit-testable without a compositor —
// see test-key-repeat.cc.
#pragma once

#include <algorithm>
#include <cstdint>

#include "key-modifiers.h"

namespace sevyn {

class KeyRepeat {
 public:
  static constexpr int64_t kDefaultDelayMs = 450;
  static constexpr int64_t kDefaultRatePerSec = 30;

  // wl_keyboard repeat_info. rate <= 0 keeps the defaults (see
  // header); delay <= 0 keeps the default delay.
  void setRepeatInfo(int32_t rate, int32_t delayMs) {
    if (rate > 0) {
      int64_t clamped = std::clamp<int64_t>(rate, 1, 100);
      intervalMs_ = std::max<int64_t>(1, 1000 / clamped);
    }
    if (delayMs > 0)
      delayMs_ = std::clamp<int64_t>(delayMs, 100, 2000);
  }

  int64_t delayMs() const { return delayMs_; }
  int64_t intervalMs() const { return intervalMs_; }

  // Feed one physical key event at nowMs (monotonic). A press of
  // a non-modifier key arms repeat for that key (replacing any
  // previously held key); a release of the held key disarms; a
  // release of any other key, and modifier presses/releases,
  // leave the armed key untouched — holding Shift while a letter
  // repeats must keep repeating (with Shift in the snapshot the
  // Wayland layer attaches at fire time).
  void onKey(uint32_t key, bool pressed, int64_t nowMs) {
    if (modifiers_.isModifierKey(key))
      return;
    if (pressed) {
      heldKey_ = key;
      nextDueMs_ = nowMs + delayMs_;
    } else if (key == heldKey_) {
      heldKey_ = 0;
      nextDueMs_ = 0;
    }
  }

  // Keyboard focus lost: the release will never arrive, so a
  // repeat left armed would type into whatever regains focus.
  void cancel() {
    heldKey_ = 0;
    nextDueMs_ = 0;
  }

  bool armed() const { return heldKey_ != 0; }
  uint32_t heldKey() const { return heldKey_; }

  // Milliseconds until the next repeat is due, or -1 when not
  // armed. The Wayland dispatch loop clamps its poll timeout to
  // this so repeats fire on time even when no input arrives.
  int64_t msUntilDue(int64_t nowMs) const {
    if (!armed())
      return -1;
    return std::max<int64_t>(0, nextDueMs_ - nowMs);
  }

  // If a repeat is due at nowMs, returns the key to re-fire and
  // schedules the next one. Catch-up is capped: if the loop was
  // stalled (a long JS frame), missed repeats are dropped, not
  // burst-fired — the next due time is computed from now, so at
  // most one repeat fires per call and the cadence resumes.
  uint32_t pollDue(int64_t nowMs) {
    if (!armed() || nowMs < nextDueMs_)
      return 0;
    nextDueMs_ = nowMs + intervalMs_;
    return heldKey_;
  }

 private:
  KeyModifiers modifiers_; // classification only (isModifierKey)
  int64_t delayMs_ = kDefaultDelayMs;
  int64_t intervalMs_ = 1000 / kDefaultRatePerSec; // 33 ms ≈ 30/s
  uint32_t heldKey_ = 0;
  int64_t nextDueMs_ = 0;
};

} // namespace sevyn
