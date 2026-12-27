// SevynOS — multiline TextInput wrap/scroll unit test (Notes fix).
//
// Drives sevyn-multiline-text.h with a fixed-width fake font
// (10px per code point): word wrap, long-word break, paragraph
// breaks, caret line mapping, scroll clamping at both edges (the
// fall-through signal), and caret-reveal following. The mount /
// scrollAt wiring is proven by the headless Fabric TextInput probe
// and on-device, not here.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host
//        -o /tmp/test-multiline-text v2/rn/host/test-multiline-text.cc
//        && /tmp/test-multiline-text
#include <cstdio>
#include <string>
#include <string_view>
#include <vector>

#include "fabric/sevyn-multiline-text.h"

using namespace sevyn::fabric;

namespace {
int failures = 0;
void check(bool ok, const std::string& name) {
  printf("%s - %s\n", ok ? "ok" : "FAIL", name.c_str());
  if (!ok) failures++;
}
// 10px per code point.
float measure(std::string_view s) {
  float w = 0;
  for (size_t i = 0; i < s.size();)
    i += utf8SeqLen((unsigned char)s[i]), w += 10;
  return w;
}
std::string lineText(std::string_view t, const WrappedLine& l) {
  return std::string(t.substr(l.start, l.end - l.start));
}
} // namespace

int main() {
  // Word wrap: 50px = 5 chars per line.
  {
    std::string t = "aa bb cc dd";
    auto lines = wrapMultilineText(t, 50, measure);
    check(lines.size() == 2, "wrap: 2 lines");
    check(lineText(t, lines[0]) == "aa bb ", "wrap: line0 keeps trailing space");
    check(lineText(t, lines[1]) == "cc dd", "wrap: line1");
  }
  // Exact fit stays on one line; trailing space hangs.
  {
    std::string t = "abcde f";
    auto lines = wrapMultilineText(t, 50, measure);
    check(lines.size() == 2 && lineText(t, lines[0]) == "abcde ",
          "wrap: exact fit + hanging space");
  }
  // Long word breaks by code point, never splits UTF-8.
  {
    std::string t = "abcdefghij"; // 10 chars, 30px = 3/line
    auto lines = wrapMultilineText(t, 30, measure);
    check(lines.size() == 4, "long word: 4 lines");
    check(lineText(t, lines[3]) == "j", "long word: tail");
    std::string u = "\xC3\xA9\xC3\xA9\xC3\xA9\xC3\xA9"; // é×4
    auto ul = wrapMultilineText(u, 20, measure);
    check(ul.size() == 2 && ul[0].end == 4, "long word: UTF-8 intact");
  }
  // Paragraphs + empty lines + trailing newline.
  {
    std::string t = "one\n\nthree\n";
    auto lines = wrapMultilineText(t, 500, measure);
    check(lines.size() == 4, "paragraphs: 4 lines incl. empties");
    check(lineText(t, lines[1]).empty() && lineText(t, lines[3]).empty(),
          "paragraphs: empty lines present");
    check(caretLineIndex(lines, 3) == 0, "caret before \\n on its line");
    check(caretLineIndex(lines, 4) == 1, "caret after \\n on next line");
    check(caretLineIndex(lines, t.size()) == 3, "caret at end on last line");
  }
  // Caret at a soft-wrap point paints on the next line.
  {
    std::string t = "aa bb cc";
    auto lines = wrapMultilineText(t, 50, measure);
    check(caretLineIndex(lines, 6) == 1, "caret at wrap point -> next line");
    check(caretLineIndex(lines, 5) == 0, "caret in trailing space -> prev");
  }
  // Scroll math: clamp both edges, reveal caret minimally.
  {
    float maxOff = maxScrollOffset(20, 20, 100); // 400-100
    check(maxOff == 300, "maxOffset");
    check(maxScrollOffset(3, 20, 100) == 0, "fits: no scroll");
    check(applyScrollDelta(0, 120, maxOff) == 120, "wheel down");
    check(applyScrollDelta(290, 120, maxOff) == 300, "clamp bottom");
    check(applyScrollDelta(300, 120, maxOff) == 300,
          "at bottom: unchanged (fall-through)");
    check(applyScrollDelta(10, -120, maxOff) == 0, "clamp top");
    check(scrollOffsetToRevealCaret(0, 10, 20, 100, maxOff) == 120,
          "reveal caret below");
    check(scrollOffsetToRevealCaret(200, 2, 20, 100, maxOff) == 40,
          "reveal caret above");
    check(scrollOffsetToRevealCaret(100, 7, 20, 100, maxOff) == 100,
          "caret visible: offset untouched");
  }
  printf(failures ? "FAILURES: %d\n" : "PASS: multiline text\n", failures);
  return failures ? 1 : 0;
}
