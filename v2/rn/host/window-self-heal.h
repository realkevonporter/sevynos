// SevynOS v2 — window off-screen self-heal: the pure decision.
//
// Genesis places a new toplevel before the client's first buffer
// commit, when the window size is still 0x0 (window-placement
// audit): center/cascade math and the remembered-location clamp
// both run against a ~2x42 frame, so once the real buffer commits
// the window can sit mostly off-screen — marched to the
// bottom-right corner, restored at a remembered edge spot, or on
// a non-primary output the user is not looking at. Genesis has
// no first-commit re-place, so the host heals its own window:
// after the first present (and after an appd EVENT FOCUS remap
// settles) it asks the bridge for `window-status` +
// `display-status`, and when the frame is not substantially
// inside the primary output it issues one `window-move` to the
// centered position on the primary. Once per map — never a
// fight with the user dragging the window afterwards.
//
// Coordinates are Genesis's own (window_ops.rs WindowStatus):
// x/y is the SURFACE location in global compositor space, w/h
// the content size. The frame expands the surface by the frame
// insets (1 px border, 40 px title bar + 1 px border): frame
// origin (x-1, y-41), frame size (w+2, h+42). `window-move`
// takes the same surface location. Display outputs carry their
// global origin (x/y) + logical size + primary flag, so a
// primary that is not at (0,0) — extend with the panel on the
// right — centers correctly.
//
// This header is deliberately free of bridge/Wayland/Hermes
// types so the parse + decision are unit-testable with no
// compositor (see test-compositor-bridge.cc). Parsing is the
// bridge client's substring style: the reply shapes are fixed,
// and a reply that does not parse is "unknown" (no heal), never
// a guessed move.
#pragma once

#include <algorithm>
#include <cstdlib>
#include <string>

namespace sevyn {

// Genesis frame insets (server.rs FRAME_BORDER_WIDTH /
// FRAME_TOP_INSET): the title bar + borders around the client
// surface.
inline constexpr int kFrameBorderPx = 1;
inline constexpr int kFrameTopInsetPx = 41;
// The shell top bar's exclusive zone: the work area a centered
// window centers in starts below it (the same 32 px the
// safe-area truth table uses).
inline constexpr int kShellTopBarPx = 32;

// One window's geometry + state, from a `window-status` reply's
// nested "window" object.
struct WindowGeometry {
  int x = 0;  // surface location, global compositor coords
  int y = 0;
  int w = 0;  // content size
  int h = 0;
  bool minimized = false;
  bool maximized = false;
  bool fullscreen = false;
  bool tiled = false;
};

// One output's global rect, from a `display-status` reply.
struct OutputRect {
  int x = 0;
  int y = 0;
  int w = 0;
  int h = 0;
  bool primary = false;
  bool enabled = true;
};

namespace self_heal_detail {

// The integer value of "key":<int> at or after `from`, or false
// when absent / not a number. Negative values parse (a window
// can sit at negative global coords).
inline bool jsonIntField(const std::string& line, size_t from,
                         const char* key, int& value) {
  std::string pat = std::string("\"") + key + "\":";
  size_t at = line.find(pat, from);
  if (at == std::string::npos)
    return false;
  const char* p = line.c_str() + at + pat.size();
  while (*p == ' ' || *p == '\t')
    p++;
  char* end = nullptr;
  long v = strtol(p, &end, 10);
  if (end == p)
    return false;
  value = (int)v;
  return true;
}

// The bool value of "key":true/false at or after `from`; false
// when absent (the flags this reads are always present in a
// Genesis reply, and absent reads as the safe "not set").
inline bool jsonBoolField(const std::string& line, size_t from,
                          const char* key) {
  std::string pat = std::string("\"") + key + "\":";
  size_t at = line.find(pat, from);
  if (at == std::string::npos)
    return false;
  size_t p = at + pat.size();
  while (p < line.size() && (line[p] == ' ' || line[p] == '\t'))
    p++;
  return line.compare(p, 4, "true") == 0;
}

} // namespace self_heal_detail

// Parse a `window-status` (or any window-op) reply line into
// `out`. False when the reply carries no window object or no
// geometry — the caller treats that as unknown and does not
// move anything.
inline bool parseWindowStatus(const std::string& reply,
                              WindowGeometry& out) {
  size_t at = reply.find("\"window\":{");
  if (at == std::string::npos)
    return false;
  WindowGeometry g;
  if (!self_heal_detail::jsonIntField(reply, at, "x", g.x) ||
      !self_heal_detail::jsonIntField(reply, at, "y", g.y) ||
      !self_heal_detail::jsonIntField(reply, at, "w", g.w) ||
      !self_heal_detail::jsonIntField(reply, at, "h", g.h))
    return false;
  g.minimized = self_heal_detail::jsonBoolField(reply, at, "minimized");
  g.maximized = self_heal_detail::jsonBoolField(reply, at, "maximized");
  g.fullscreen = self_heal_detail::jsonBoolField(reply, at, "fullscreen");
  g.tiled = self_heal_detail::jsonBoolField(reply, at, "tiled");
  out = g;
  return true;
}

// Parse the primary output's rect out of a `display-status`
// reply. The outputs array holds one object per output (name,
// global x/y, logical w/h, primary, mode fields, modes list);
// each object is scanned as the segment up to the next output's
// "name", and the first x/y/w/h in a segment are the output's
// own (they precede the nested modes). A disabled primary
// (powered off, stored geometry) is not a heal target: the
// first enabled output wins instead. False when no usable
// output is present.
inline bool parsePrimaryOutput(const std::string& reply, OutputRect& out) {
  size_t outputsAt = reply.find("\"outputs\":[");
  if (outputsAt == std::string::npos)
    return false;
  bool haveFallback = false;
  OutputRect fallback;
  size_t at = outputsAt;
  while (true) {
    size_t nameAt = reply.find("\"name\":\"", at);
    if (nameAt == std::string::npos)
      break;
    size_t nextName = reply.find("\"name\":\"", nameAt + 8);
    std::string seg = reply.substr(
        nameAt, nextName == std::string::npos ? std::string::npos
                                              : nextName - nameAt);
    OutputRect o;
    if (self_heal_detail::jsonIntField(seg, 0, "x", o.x) &&
        self_heal_detail::jsonIntField(seg, 0, "y", o.y) &&
        self_heal_detail::jsonIntField(seg, 0, "w", o.w) &&
        self_heal_detail::jsonIntField(seg, 0, "h", o.h) && o.w > 0 &&
        o.h > 0) {
      o.primary = self_heal_detail::jsonBoolField(seg, 0, "primary");
      // "enabled" is absent on older replies: absent = enabled.
      o.enabled = seg.find("\"enabled\":false") == std::string::npos;
      if (o.enabled && o.primary) {
        out = o;
        return true;
      }
      if (o.enabled && !haveFallback) {
        fallback = o;
        haveFallback = true;
      }
    }
    if (nextName == std::string::npos)
      break;
    at = nextName;
  }
  if (haveFallback) {
    out = fallback;
    return true;
  }
  return false;
}

// The heal decision: move to (x, y) — a SURFACE location for
// `window-move` — or skip, with the reason for the log line.
struct SelfHealDecision {
  bool move = false;
  int x = 0;
  int y = 0;
  const char* skipReason = "";
};

// Decide whether `win` needs centering on `primary`.
// `force` (Sevyn.centerWindow) centers even a window that is
// already substantially on the primary; the state skips
// (minimized / maximized / fullscreen / tiled) apply either
// way — Genesis refuses a move of a maximized/fullscreen
// window, a tiled window's cell is the tiling grid's to own,
// and a minimized window's saved location is where the user
// left it (an EVENT FOCUS remap unminimizes before the check).
// "Substantially inside" is at least half the frame's area
// intersecting the primary rect: a window hanging halfway off
// the edge the user can still grab and read stays put; the
// audit's marched-to-the-corner windows (a sliver visible)
// heal.
inline SelfHealDecision decideWindowSelfHeal(const WindowGeometry& win,
                                             const OutputRect& primary,
                                             bool force = false) {
  SelfHealDecision d;
  if (win.w <= 0 || win.h <= 0) {
    d.skipReason = "no-size";
    return d;
  }
  if (win.minimized) {
    d.skipReason = "minimized";
    return d;
  }
  if (win.maximized) {
    d.skipReason = "maximized";
    return d;
  }
  if (win.fullscreen) {
    d.skipReason = "fullscreen";
    return d;
  }
  if (win.tiled) {
    d.skipReason = "tiled";
    return d;
  }
  const int frameX = win.x - kFrameBorderPx;
  const int frameY = win.y - kFrameTopInsetPx;
  const int frameW = win.w + 2 * kFrameBorderPx;
  const int frameH = win.h + kFrameTopInsetPx + kFrameBorderPx;
  if (!force) {
    long long ix = std::min(frameX + frameW, primary.x + primary.w) -
                   std::max(frameX, primary.x);
    long long iy = std::min(frameY + frameH, primary.y + primary.h) -
                   std::max(frameY, primary.y);
    long long visible = (ix > 0 && iy > 0) ? ix * iy : 0;
    long long frameArea = (long long)frameW * frameH;
    if (visible * 2 >= frameArea) {
      d.skipReason = "on-screen";
      return d;
    }
  }
  // Center the FRAME in the primary's work area (below the
  // shell top bar), pinning an oversized frame to the work
  // area's origin — Genesis centered_location's shape — then
  // convert back to the surface location window-move takes.
  const int workY = primary.y + kShellTopBarPx;
  const int workH = std::max(0, primary.h - kShellTopBarPx);
  const int centeredFrameX =
      primary.x + std::max(0, (primary.w - frameW) / 2);
  const int centeredFrameY = workY + std::max(0, (workH - frameH) / 2);
  d.move = true;
  d.x = centeredFrameX + kFrameBorderPx;
  d.y = centeredFrameY + kFrameTopInsetPx;
  return d;
}

} // namespace sevyn
