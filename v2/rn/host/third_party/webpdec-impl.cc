// SevynOS v2 M2 — the single implementation TU for the vendored WebP
// decoder (webpdec.h, libwebp 1.6.0 — see README.md in this dir).
//
// webpdec.h is written for exactly one implementation TU: its public
// API has external linkage, including the VP8GetCPUInfo dispatch
// variable, so the implementation cannot live in the header-only
// image-decode.h (included by painter.cc, sevyn-image-manager.cc and
// the unit test — every one of those would define the same symbols).
// This file is that one TU. It is compiled into libfabric.a (see
// v2/rn/host/fabric/CMakeLists.txt); the host binary resolves its
// WebP calls from the archive, and the unit test compiles this file
// directly (see quality.yml). The 11 inline image builds compile
// neither this file nor define SEVYN_HAVE_WEBP, so they build
// without WebP (see image-decode.h).
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wall"
#pragma GCC diagnostic ignored "-Wextra"
#pragma GCC diagnostic ignored "-Wunused-function"
#define WEBPDEC_IMPLEMENTATION
#include "webpdec.h"
#pragma GCC diagnostic pop
