// SevynOS — paint-time dynamic / platform colours for Fabric.
//
// RN's DynamicColorIOS / PlatformColor are opaque native colour
// objects: JS hands the platform {dynamic:{light,dark,...}} or
// {semantic:[names]} and the PLATFORM resolves them when painting,
// so a light/dark flip recolours without a JS re-render (iOS does
// this with a dynamic UIColor provider). Fabric's SharedColor is a
// plain 32-bit ARGB value, and the vendored cxx
// parsePlatformColor() collapses every such object to transparent
// black — dynamic colours painted as nothing.
//
// The SevynOS platform parser (include/react/renderer/graphics/
// PlatformColorParser.h, shadowing the cxx header the same way
// sevyn-modal.cc replaces the cxx ModalHostViewUtils) registers
// each distinct spec in the table below and returns a sentinel
// ARGB encoding the table index. The mount's colour funnel
// (colorToRgba in sevyn-mount.cc / sevyn-text-layout-manager.cc)
// resolves the sentinel against the CURRENT scheme at paint time,
// and the delegate tick re-presents when the scheme flips while
// dynamic colours are registered — so the flip recolours with no
// commit, exactly the iOS contract.
//
// Sentinel shape: A=0x01, R=0xD7, G/B = index (<= 65535 specs,
// deduplicated by value). A literal style colour of
// rgba(215, g, b, 1/255) would collide; it is near-invisible and
// no RN colour API produces it except by writing that exact value.
// Alpha is 1, not 0, so "has a colour" checks that test alpha
// before the funnel still see a colour.
#pragma once

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

namespace sevyn::fabric {

struct DynamicColorSpec {
  // ARGB values; has* false = variant absent (fallback chain
  // picks the next present variant, mirroring the JS resolver).
  uint32_t light = 0, dark = 0, highContrastLight = 0, highContrastDark = 0;
  bool hasLight = false, hasDark = false;
  bool hasHighContrastLight = false, hasHighContrastDark = false;
  bool operator==(const DynamicColorSpec& o) const {
    return light == o.light && dark == o.dark &&
        highContrastLight == o.highContrastLight &&
        highContrastDark == o.highContrastDark && hasLight == o.hasLight &&
        hasDark == o.hasDark &&
        hasHighContrastLight == o.hasHighContrastLight &&
        hasHighContrastDark == o.hasHighContrastDark;
  }
};

inline std::vector<DynamicColorSpec>& dynamicColorTable() {
  static std::vector<DynamicColorSpec> table;
  return table;
}
inline std::mutex& dynamicColorMutex() {
  static std::mutex mutex;
  return mutex;
}

constexpr uint32_t kDynamicSentinelAlpha = 0x01;
constexpr uint32_t kDynamicSentinelRed = 0xd7;

// Register (or find) a spec; returns the sentinel ARGB. Returns 0
// (transparent) when the table is full — loud in the log is the
// caller's job; 65535 distinct dynamic specs in one process is
// beyond any real app.
inline uint32_t registerDynamicColor(const DynamicColorSpec& spec) {
  std::lock_guard<std::mutex> lock(dynamicColorMutex());
  auto& table = dynamicColorTable();
  for (size_t i = 0; i < table.size(); i++) {
    if (table[i] == spec)
      return (kDynamicSentinelAlpha << 24) | (kDynamicSentinelRed << 16) |
          (uint32_t)i;
  }
  if (table.size() >= 0x10000)
    return 0;
  table.push_back(spec);
  return (kDynamicSentinelAlpha << 24) | (kDynamicSentinelRed << 16) |
      (uint32_t)(table.size() - 1);
}

inline bool isDynamicColorSentinel(uint32_t argb) {
  return ((argb >> 24) & 0xff) == kDynamicSentinelAlpha &&
      ((argb >> 16) & 0xff) == kDynamicSentinelRed;
}

inline bool hasDynamicColors() {
  std::lock_guard<std::mutex> lock(dynamicColorMutex());
  return !dynamicColorTable().empty();
}

// Current scheme: SEVYN_COLOR_SCHEME env override (probe /
// headless), else the shell's persisted mode in
// /data/settings.json (the file `sevyn settings get mode` reads),
// else light — the same default the JS Appearance stub uses.
// Cached for one second: paint resolves many colours per frame.
inline bool dynamicColorDarkScheme() {
  static std::mutex cacheMutex;
  static long long checkedAtMs = -100000;
  static bool dark = false;
  std::lock_guard<std::mutex> lock(cacheMutex);
  struct timespec ts {};
  clock_gettime(CLOCK_MONOTONIC, &ts);
  long long nowMs = (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
  if (nowMs - checkedAtMs < 1000)
    return dark;
  checkedAtMs = nowMs;
  if (const char* env = std::getenv("SEVYN_COLOR_SCHEME")) {
    dark = std::strcmp(env, "dark") == 0;
    return dark;
  }
  dark = false;
  if (FILE* f = std::fopen("/data/settings.json", "r")) {
    char buf[8192];
    size_t n = std::fread(buf, 1, sizeof(buf) - 1, f);
    std::fclose(f);
    buf[n] = '\0';
    // Flat "key":"value" pairs; find "mode" then its value.
    if (const char* mode = std::strstr(buf, "\"mode\"")) {
      if (const char* colon = std::strchr(mode, ':')) {
        const char* p = colon + 1;
        while (*p == ' ' || *p == '\t' || *p == '\n')
          p++;
        dark = std::strncmp(p, "\"dark\"", 6) == 0;
      }
    }
  }
  return dark;
}

inline bool dynamicColorHighContrast() {
  if (const char* env = std::getenv("SEVYN_HIGH_CONTRAST"))
    return std::strcmp(env, "1") == 0 || std::strcmp(env, "true") == 0;
  // Persisted a11y toggle in the same settings file as the mode.
  static long long checkedAtMs = -100000;
  static bool hc = false;
  struct timespec ts {};
  clock_gettime(CLOCK_MONOTONIC, &ts);
  long long nowMs = (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
  if (nowMs - checkedAtMs < 1000)
    return hc;
  checkedAtMs = nowMs;
  hc = false;
  if (FILE* f = std::fopen("/data/settings.json", "r")) {
    char buf[8192];
    size_t n = std::fread(buf, 1, sizeof(buf) - 1, f);
    std::fclose(f);
    buf[n] = '\0';
    if (const char* key = std::strstr(buf, "\"accessibilityHighContrast\"")) {
      if (const char* colon = std::strchr(key, ':')) {
        const char* p = colon + 1;
        while (*p == ' ' || *p == '\t' || *p == '\n')
          p++;
        hc = std::strncmp(p, "\"1\"", 3) == 0 ||
            std::strncmp(p, "true", 4) == 0;
      }
    }
  }
  return hc;
}

// Resolve an ARGB that may be a dynamic sentinel to the concrete
// ARGB for the current scheme. Non-sentinels pass through.
inline uint32_t resolveDynamicColor(uint32_t argb) {
  if (!isDynamicColorSentinel(argb))
    return argb;
  DynamicColorSpec spec;
  {
    std::lock_guard<std::mutex> lock(dynamicColorMutex());
    size_t index = argb & 0xffff;
    if (index >= dynamicColorTable().size())
      return 0;
    spec = dynamicColorTable()[index];
  }
  bool dark = dynamicColorDarkScheme();
  bool hc = dynamicColorHighContrast();
  // Fallback chain mirrors rn-complete.js DynamicColorIOS.
  struct Pick { bool has; uint32_t value; };
  Pick chain[4];
  if (hc && dark) {
    chain[0] = {spec.hasHighContrastDark, spec.highContrastDark};
    chain[1] = {spec.hasDark, spec.dark};
    chain[2] = {spec.hasHighContrastLight, spec.highContrastLight};
    chain[3] = {spec.hasLight, spec.light};
  } else if (hc) {
    chain[0] = {spec.hasHighContrastLight, spec.highContrastLight};
    chain[1] = {spec.hasLight, spec.light};
    chain[2] = {spec.hasHighContrastDark, spec.highContrastDark};
    chain[3] = {spec.hasDark, spec.dark};
  } else if (dark) {
    chain[0] = {spec.hasDark, spec.dark};
    chain[1] = {spec.hasLight, spec.light};
    chain[2] = {false, 0};
    chain[3] = {false, 0};
  } else {
    chain[0] = {spec.hasLight, spec.light};
    chain[1] = {spec.hasDark, spec.dark};
    chain[2] = {false, 0};
    chain[3] = {false, 0};
  }
  for (const auto& pick : chain)
    if (pick.has)
      return pick.value;
  return 0;
}

// SevynOS system colour table for PlatformColor semantic names —
// the same values as rn-complete.js PLATFORM_COLORS /
// ANDROID_COLORS (keep in sync; the JS resolver and this parser
// must agree or reconciler and Fabric paint different colours).
// Returns false for an unknown name.
inline bool platformColorSpec(const std::string& name, DynamicColorSpec& out) {
  struct Entry { const char* name; uint32_t light; uint32_t dark; };
  static const Entry kEntries[] = {
      {"label", 0xff000000, 0xffffffff},
      {"secondaryLabel", 0x993c3c43, 0x99ebebf5},
      {"systemBackground", 0xffffffff, 0xff000000},
      {"secondarySystemBackground", 0xfff2f2f7, 0xff1c1c1e},
      {"systemBlue", 0xff007aff, 0xff0a84ff},
      {"systemRed", 0xffff3b30, 0xffff453a},
      {"systemGreen", 0xff34c759, 0xff30d158},
      {"separator", 0x4a3c3c43, 0x99545458},
      {"tertiaryLabel", 0x4d3c3c43, 0x4debebf5},
      {"quaternaryLabel", 0x2e3c3c43, 0x2eebebf5},
      {"placeholderText", 0x4d3c3c43, 0x4debebf5},
      {"tertiarySystemBackground", 0xffffffff, 0xff2c2c2e},
      {"systemGroupedBackground", 0xfff2f2f7, 0xff000000},
      {"secondarySystemGroupedBackground", 0xffffffff, 0xff1c1c1e},
      {"tertiarySystemGroupedBackground", 0xfff2f2f7, 0xff2c2c2e},
      {"systemFill", 0x33787880, 0x5c787880},
      {"secondarySystemFill", 0x29787880, 0x52787880},
      {"tertiarySystemFill", 0x1f767680, 0x3d767680},
      {"quaternarySystemFill", 0x14747480, 0x2e767680},
      {"systemGray", 0xff8e8e93, 0xff8e8e93},
      {"systemGray2", 0xffaeaeb2, 0xff636366},
      {"systemGray3", 0xffc7c7cc, 0xff48484a},
      {"systemGray4", 0xffd1d1d6, 0xff3a3a3c},
      {"systemGray5", 0xffe5e5ea, 0xff2c2c2e},
      {"systemGray6", 0xfff2f2f7, 0xff1c1c1e},
      {"systemOrange", 0xffff9500, 0xffff9f0a},
      {"systemYellow", 0xffffcc00, 0xffffd60a},
      {"systemTeal", 0xff5ac8fa, 0xff64d2ff},
      {"systemIndigo", 0xff5856d6, 0xff5e5ce6},
      {"systemPurple", 0xffaf52de, 0xffbf5af2},
      {"systemPink", 0xffff2d55, 0xffff375f},
      {"link", 0xff007aff, 0xff0a84ff},
      {"opaqueSeparator", 0xffc6c6c8, 0xff38383a},
      {"@android:color/white", 0xffffffff, 0xffffffff},
      {"@android:color/black", 0xff000000, 0xff000000},
      {"@android:color/transparent", 0x00000000, 0x00000000},
      {"@android:color/background_dark", 0xff000000, 0xff000000},
      {"@android:color/background_light", 0xffffffff, 0xffffffff},
      {"@android:color/primary_text_light", 0xff000000, 0xffffffff},
      {"@android:color/primary_text_dark", 0xffffffff, 0xffffffff},
      {"@android:color/secondary_text_light", 0x993c3c43, 0x99ebebf5},
      {"@android:color/holo_blue_bright", 0xff00ddff, 0xff00ddff},
      {"@android:color/holo_blue_light", 0xff33b5e5, 0xff33b5e5},
      {"@android:color/holo_blue_dark", 0xff0099cc, 0xff0099cc},
      {"@android:color/holo_green_light", 0xff99cc00, 0xff99cc00},
      {"@android:color/holo_green_dark", 0xff669900, 0xff669900},
      {"@android:color/holo_red_light", 0xffff4444, 0xffff4444},
      {"@android:color/holo_red_dark", 0xffcc0000, 0xffcc0000},
      {"@android:color/holo_orange_light", 0xffffbb33, 0xffffbb33},
      {"@android:color/holo_orange_dark", 0xffff8800, 0xffff8800},
  };
  for (const auto& entry : kEntries) {
    if (name == entry.name) {
      out.light = entry.light;
      out.dark = entry.dark;
      out.hasLight = out.hasDark = true;
      out.hasHighContrastLight = out.hasHighContrastDark = false;
      return true;
    }
  }
  return false;
}

} // namespace sevyn::fabric
