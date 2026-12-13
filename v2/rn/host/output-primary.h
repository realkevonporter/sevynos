// SevynOS v2 — HDMI P4 (host binds primary): the primary-output pick.
//
// Genesis names its outputs `SEVYN-1` (primary, the internal panel),
// `SEVYN-2`, … for additional outputs, and advertises the name on
// each output's xdg-output object (zxdg_output_v1.name). The host
// binds every wl_output global and picks the primary by that name —
// NOT by registry order. Registry order is the compositor's choice:
// in mirror mode Genesis claims the internal panel first today, but
// nothing guarantees that order, and "first output wins" would size
// the shell to the TV the day HDMI is advertised first.
//
// The logical position cannot disambiguate instead: in mirror mode
// every output sits at (0, 0), so (0, 0) names all of them. The name
// is the only compositor-defined primary marker, and it works in
// both mirror and extend mode.
//
// Fallback: when no output carries a name (no xdg-output manager,
// e.g. an older compositor, or names not yet arrived), the first
// bound output wins — exactly the pre-P4 behaviour, so Weston dev
// and single-output sessions are unchanged.
//
// This header is deliberately free of Wayland types so the rule is
// unit-testable with no display, no compositor, and no Hermes
// (see test-output-primary.cc).
#pragma once

#include <string>
#include <vector>

namespace sevyn {

// One bound wl_output, as the host sees it: the xdg-output name
// ("" while unknown) plus the best mode the output reported.
struct OutputInfo {
  std::string name;
  int width = 0;
  int height = 0;
  // True once a PREFERRED mode event arrived: preferred always wins
  // over a merely CURRENT mode (they can differ).
  bool preferred = false;
};

// The output name Genesis gives its primary output (the internal
// panel). Additional outputs are `SEVYN-2`, `SEVYN-3`, … — the
// match below is exact, so `SEVYN-10` never counts as primary.
inline const char* kPrimaryOutputName = "SEVYN-1";

// Index into `outputs` (bind order) of the primary output, or -1
// when there is none. An explicitly chosen primary (`primaryName`,
// the `display-primary` switch — Genesis pin 79f20e41) wins over
// the naming convention: after the user makes the TV primary, the
// shell's layer surfaces re-home to it even though it is still
// named `SEVYN-2`. With no explicit choice (or a name no live
// output carries — unplugged since it was chosen), the first
// output named `SEVYN-1` wins; with no such name, the first bound
// output wins (pre-P4 behaviour).
inline int pickPrimaryOutput(const std::vector<OutputInfo>& outputs,
                             const std::string& primaryName = "") {
  if (!primaryName.empty()) {
    for (size_t i = 0; i < outputs.size(); ++i) {
      if (outputs[i].name == primaryName) return static_cast<int>(i);
    }
  }
  for (size_t i = 0; i < outputs.size(); ++i) {
    if (outputs[i].name == kPrimaryOutputName) return static_cast<int>(i);
  }
  if (!outputs.empty()) return 0;
  return -1;
}

}  // namespace sevyn
