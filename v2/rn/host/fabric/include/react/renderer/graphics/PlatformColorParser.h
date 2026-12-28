// SevynOS platform colour parser — shadows the vendored
// platform/cxx PlatformColorParser.h (which returns transparent
// black for every platform colour object) via include-path order
// in v2/rn/host/fabric/CMakeLists.txt. No vendored file is edited;
// this is the platform layer RN expects each OS to provide (iOS
// and Android ship their own PlatformColorParser.h the same way).
//
// Handles the opaque colour objects JS produces:
//   DynamicColorIOS  {dynamic:{light,dark,highContrastLight,
//                     highContrastDark}} (values already
//                     processColor'd to ARGB ints by vendored JS,
//                     or raw strings when unprocessed)
//   PlatformColor    {semantic:[names...], fallback?} (iOS shape)
//                    {resource_paths:[names...], fallback?}
//                     (Android shape)
// Each spec registers in sevyn-dynamic-color.h's table and the
// returned SharedColor is the sentinel the mount resolves against
// the current scheme at paint time. Unknown semantic names with
// no fallback resolve transparent (the JS stub throws loud for
// unknown names before they reach here; a vendored-JS caller that
// bypasses the stub gets the cxx behaviour, never a crash).
#pragma once

#include <cstdint>
#include <cstdlib>
#include <string>

#include <folly/dynamic.h>
#include <react/renderer/core/RawValue.h>
#include <react/renderer/graphics/Color.h>
#include <react/renderer/graphics/fromRawValueShared.h>
#include <react/utils/ContextContainer.h>

#include "sevyn-dynamic-color.h"

namespace facebook::react {

namespace sevyn_platform_color {

// One dynamic variant value -> ARGB. Ints are processColor output
// (ARGB); strings are raw colour strings (#rgb/#rrggbb/#rrggbbaa,
// rgb()/rgba(), transparent). False when absent/unparseable.
inline bool variantToArgb(const folly::dynamic& value, uint32_t& out) {
  if (value.isNull())
    return false;
  if (value.isInt()) {
    out = (uint32_t)value.asInt();
    return true;
  }
  if (value.isDouble()) {
    out = (uint32_t)(int64_t)value.asDouble();
    return true;
  }
  if (!value.isString())
    return false;
  std::string s = value.asString();
  if (s == "transparent") {
    out = 0;
    return true;
  }
  if (!s.empty() && s[0] == '#') {
    std::string hex = s.substr(1);
    auto expand = [](std::string h) {
      std::string r;
      for (char c : h) {
        r += c;
        r += c;
      }
      return r;
    };
    if (hex.size() == 3)
      hex = expand(hex) + "ff";
    else if (hex.size() == 4)
      hex = expand(hex);
    else if (hex.size() == 6)
      hex += "ff";
    if (hex.size() != 8)
      return false;
    char* end = nullptr;
    unsigned long rgba = std::strtoul(hex.c_str(), &end, 16);
    if (end == hex.c_str() || *end != '\0')
      return false;
    uint32_t r = (rgba >> 24) & 0xff, g = (rgba >> 16) & 0xff;
    uint32_t b = (rgba >> 8) & 0xff, a = rgba & 0xff;
    out = (a << 24) | (r << 16) | (g << 8) | b;
    return true;
  }
  // rgb(r,g,b) / rgba(r,g,b,a)
  int r = 0, g = 0, b = 0;
  double a = 1.0;
  if (std::sscanf(s.c_str(), "rgba(%d,%d,%d,%lf)", &r, &g, &b, &a) == 4 ||
      std::sscanf(s.c_str(), "rgb(%d,%d,%d)", &r, &g, &b) == 3) {
    auto clamp = [](int v) { return v < 0 ? 0 : (v > 255 ? 255 : v); };
    uint32_t alpha = (uint32_t)(a * 255.0 + 0.5);
    if (alpha > 255)
      alpha = 255;
    out = (alpha << 24) | ((uint32_t)clamp(r) << 16) |
        ((uint32_t)clamp(g) << 8) | (uint32_t)clamp(b);
    return true;
  }
  return false;
}

} // namespace sevyn_platform_color

inline SharedColor parsePlatformColor(
    const ContextContainer& /*contextContainer*/,
    int32_t /*surfaceId*/,
    const RawValue& value) {
  folly::dynamic dyn = (folly::dynamic)value;
  if (dyn.isObject()) {
    // DynamicColorIOS {dynamic:{...}}
    auto dynamicIt = dyn.find("dynamic");
    if (dynamicIt != dyn.items().end() && dynamicIt->second.isObject()) {
      const folly::dynamic& spec = dynamicIt->second;
      sevyn::fabric::DynamicColorSpec out;
      auto read = [&](const char* key, uint32_t& slot, bool& has) {
        auto it = spec.find(key);
        has = it != spec.items().end() &&
            sevyn_platform_color::variantToArgb(it->second, slot);
      };
      read("light", out.light, out.hasLight);
      read("dark", out.dark, out.hasDark);
      read("highContrastLight", out.highContrastLight,
           out.hasHighContrastLight);
      read("highContrastDark", out.highContrastDark,
           out.hasHighContrastDark);
      if (out.hasLight || out.hasDark || out.hasHighContrastLight ||
          out.hasHighContrastDark) {
        return {(Color)sevyn::fabric::registerDynamicColor(out)};
      }
      return {colorFromComponents({0, 0, 0, 0})};
    }
    // PlatformColor {semantic:[...]} / {resource_paths:[...]}
    for (const char* key : {"semantic", "resource_paths"}) {
      auto namesIt = dyn.find(key);
      if (namesIt == dyn.items().end() || !namesIt->second.isArray())
        continue;
      for (const auto& name : namesIt->second) {
        if (!name.isString())
          continue;
        sevyn::fabric::DynamicColorSpec spec;
        if (sevyn::fabric::platformColorSpec(name.asString(), spec))
          return {(Color)sevyn::fabric::registerDynamicColor(spec)};
      }
      // No name resolved: the raw fallback, when present, is the
      // colour (vendored parsePlatformColorArgs contract).
      auto fallbackIt = dyn.find("fallback");
      uint32_t argb = 0;
      if (fallbackIt != dyn.items().end() &&
          sevyn_platform_color::variantToArgb(fallbackIt->second, argb))
        return {(Color)argb};
      return {colorFromComponents({0, 0, 0, 0})};
    }
  }
  // A bare string the CSS parser could not read (or CSS parsing
  // disabled): parse the simple forms rather than painting
  // transparent.
  uint32_t argb = 0;
  if (sevyn_platform_color::variantToArgb(dyn, argb))
    return {(Color)argb};
  return {colorFromComponents({0, 0, 0, 0})};
}

inline void fromRawValue(
    const ContextContainer& contextContainer,
    int32_t surfaceId,
    const RawValue& value,
    SharedColor& result) {
  fromRawValueShared(contextContainer, surfaceId, value, result,
                     parsePlatformColor);
}

} // namespace facebook::react
