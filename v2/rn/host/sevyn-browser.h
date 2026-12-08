// SevynOS v2 — Edge-style native browser: the testable model.
//
// The browser is ONE native process (see sevyn-browser.cc): a Wayland
// window + Painter chrome + CompositorBridge adopt + `sevyn browser`
// CLI driver. This header holds everything that can be decided
// without a compositor, so the unit test (test-sevyn-browser.cc)
// covers it with no Wayland, no Chromium, no CLI:
//
//   - the #406 chrome palette (tokens.js + browser-palette.ts) and
//     geometry (toolbar 44 / tab strip 36 / status 28 — the pinned
//     harness geometry; content rect 0,80,800x392 at 800x500),
//   - URL normalization (the CLI's normalize_url + the WebView's
//     normalizeUrl guard: about:blank stays literal),
//   - tab-list parsing (`TAB id\ttitle\turl`, `tab: id\ttitle\turl`),
//   - the tab model: tabs array, active tab, per-tab history seeded
//     from the Start Page so Back returns to it, neighbour
//     activation on close (the CLI never auto-activates),
//   - the Start Page data (static, exactly as start-page.tsx: there
//     is no favorites store yet — edits are session-only) and its
//     layout + hit-testing,
//   - address-bar editing over evdev keycodes (the host reads no
//     xkb keymap, so the US-layout keycode->char table is the
//     inverse of the host's charToKey in sevyn-rn-host.cc),
//   - crash-recovery state (chromium_died -> structured recovery).
//
// What this model deliberately does NOT know: Chromium's internal
// history. Back/Forward walk the browser's own per-tab stack —
// in-page navigations (a link clicked inside Chromium) are invisible
// without a CDP WebSocket, so Back after one goes to the previous
// stack entry, not the previous page. The native CDP client (PR 2)
// closes that gap by observing navigations.
#pragma once

#include <cstdint>
#include <functional>
#include <string>
#include <vector>

#include "common.h"

namespace sevyn {

// --- Geometry (pinned: Browser.tsx; the m5/m13 harness pins the
// --- 0,80,800x392 content rect at 800x500) -----------------------
inline constexpr int kBrowserWindowWidth = 800;
inline constexpr int kBrowserWindowHeight = 500;
inline constexpr int kToolbarH = 44;
inline constexpr int kTabStripH = 36;
inline constexpr int kStatusH = 28;
inline constexpr int kContentY = kToolbarH + kTabStripH;  // 80
inline constexpr int kControlSize = 28;  // toolbar buttons, tab height
inline constexpr int kTabMaxW = 150;
inline constexpr int kTabMinW = 60;
inline constexpr int kAddressPillMaxW = 480;

struct Rect {
  int x = 0, y = 0, w = 0, h = 0;
  bool contains(double px, double py) const {
    return px >= x && px < x + w && py >= y && py < y + h;
  }
  bool operator==(const Rect& o) const {
    return x == o.x && y == o.y && w == o.w && h == o.h;
  }
};

// --- Palette (tokens.js color pairs + browser-palette.ts) --------
struct BrowserPalette {
  uint32_t toolbar = 0, field = 0, page = 0, card = 0, panel = 0;
  uint32_t statusBg = 0, border = 0, hover = 0;
  uint32_t textPrimary = 0, textSecondary = 0, textMuted = 0, statusText = 0;
  uint32_t accentText = 0, editBg = 0, danger = 0;
  uint32_t skeleton = 0, skeletonLine = 0;
};

// The accent fill for the mode (tokens.js accent.accents; violet is
// the SevynOS default). Unknown names repair to violet.
uint32_t accentFillFor(const std::string& accent, bool dark);
// The full chrome palette for the mode + accent. Dark is the system
// default (sevyn settings get mode); light is the paired set.
BrowserPalette paletteFor(bool dark, const std::string& accent);

// --- URLs ----------------------------------------------------------
// Bare-host normalization (the CLI's normalize_url): a URL with a
// scheme stays as-is, about:blank stays literal (mangling it to
// https://about:blank would navigate to a dead host), anything else
// gains https://. Empty input stays empty.
std::string normalizeUrl(const std::string& raw);
// True for the blank-page URLs the Start Page shows for.
bool isBlankUrl(const std::string& url);
// "github.com" from "https://www.github.com/x" (start-page.tsx
// domainOf).
std::string domainOf(const std::string& url);

// --- Tabs ----------------------------------------------------------
// One CDP page tab: `TAB <id>\t<title>\t<url>` from
// `sevyn browser tabs`, or `tab: <id>\t<title>\t<url>` from
// `browser open[-tab]` output.
struct TabInfo {
  std::string id, title, url;
};
std::vector<TabInfo> parseTabs(const std::string& out);
bool parseTabLine(const std::string& out, TabInfo& tab);

// The strip title: "(untitled)" when empty, truncated to 18 chars
// with an ellipsis (Browser.tsx shortTitle). UTF-8 safe: never
// splits a multi-byte sequence.
std::string shortTitle(const std::string& title);

// The favicon dot's colour: a deterministic stand-in for the site's
// favicon (there is no favicon fetch yet) — the hostname hashes
// into six brand-ish colours; a blank tab takes the accent fill
// (Browser.tsx faviconColor).
uint32_t faviconColorFor(const std::string& url, uint32_t accentFill);

// One browser tab: its CDP id + the per-tab history. History is
// seeded with the Start Page entry ("about:blank"), so Back on a
// first navigation returns to the Start Page (Browser.tsx: the
// WebView seeds its history with the start-page entry).
struct Tab {
  std::string id;
  std::string title;
  std::string url;
  std::vector<std::string> history{"about:blank"};
  size_t histIdx = 0;
  bool canGoBack() const { return histIdx > 0; }
  bool canGoForward() const { return histIdx + 1 < history.size(); }
  // A fresh navigation: drop the forward entries, push, advance.
  void navigate(const std::string& u) {
    history.erase(history.begin() + (long)histIdx + 1, history.end());
    history.push_back(u);
    histIdx = history.size() - 1;
    url = u;
  }
  bool goBack(std::string& u) {
    if (!canGoBack()) return false;
    u = history[--histIdx];
    url = u;
    return true;
  }
  bool goForward(std::string& u) {
    if (!canGoForward()) return false;
    u = history[++histIdx];
    url = u;
    return true;
  }
};

// --- Start Page data (start-page.tsx: static, no store yet) -------
struct Favorite {
  std::string name, url, tileLabel, tileBg;
};
struct Suggestion {
  std::string title, subtitle, url, tint;
};
const std::vector<Favorite>& defaultFavorites();
const std::vector<Suggestion>& defaultSuggestions();
// Privacy Report numbers are ILLUSTRATIVE display content
// (start-page.tsx header): tracker prevention is a separate build
// decision, not part of this look.
inline constexpr int kPrivacyTrackersPrevented = 93;
inline constexpr int kPrivacyWebsitesContactedPct = 54;

// The date line under the heading ("Monday, December 7") — built
// from name tables, not toLocaleDateString (start-page.tsx dateLine).
std::string dateLine(int weekday, int month, int day);

// --- Address-bar editing (evdev keycodes, US layout) -------------
// KEY_* from linux/input-event-codes.h, as the host tracks them.
inline constexpr uint32_t kKeyEsc = 1;
inline constexpr uint32_t kKeyBackspace = 14;
inline constexpr uint32_t kKeyTab = 15;
inline constexpr uint32_t kKeyEnter = 28;
inline constexpr uint32_t kKeyLeftCtrl = 29;
inline constexpr uint32_t kKeyT = 20;
inline constexpr uint32_t kKeyL = 38;
inline constexpr uint32_t kKeyW = 17;
inline constexpr uint32_t kKeyC = 46;
inline constexpr uint32_t kKeyLeft = 105;
inline constexpr uint32_t kKeyRight = 106;
inline constexpr uint32_t kKeyHome = 102;
inline constexpr uint32_t kKeyEnd = 107;
inline constexpr uint32_t kKeyDelete = 111;

// US-layout keycode -> char (shift-aware). The inverse of the
// host's charToKey (sevyn-rn-host.cc); the host reads no xkb keymap,
// so this table is the layout. False when the key types nothing
// (modifiers, arrows, function keys). ASCII only: URLs are ASCII.
bool keyToChar(uint32_t key, bool shift, char& out);

// --- Chrome layout -------------------------------------------------
// Every hit-testable rect, computed from the window size + tabs.
// The .cc paints from this same layout, so paint and hit-test can
// never drift apart. Tab widths come from the measurer (the
// Painter's measureTextWidth in the .cc; a stub in the test).
struct ChromeLayout {
  Rect backBtn, fwdBtn, reloadBtn, addressPill, shareBtn, newTabBtn;
  Rect tabStrip;             // the whole 36px row
  std::vector<Rect> tabs;    // one per tab, strip order
  std::vector<Rect> tabClose;  // the 20x20 close box per tab
  Rect tabPlus;              // "+" at the end of the strip
  Rect content;              // the Chromium adopt rect
  Rect status;               // the 28px diagnostic bar
};

// Tab widths: measured title + favicon dot + close box, clamped to
// [kTabMinW, kTabMaxW]. The measurer is (text, size, bold) -> px.
using TextMeasurer =
    std::function<float(const std::string&, float, bool)>;
ChromeLayout layoutChrome(int w, int h, const std::vector<Tab>& tabs,
                          const TextMeasurer& measure);

// --- Start Page layout ---------------------------------------------
// Card rects in content-local coordinates (y from the content top,
// before the scroll offset — the .cc subtracts scrollOffset when
// painting and hit-testing). contentH is the total scrollable height.
struct StartPageLayout {
  std::vector<Rect> favorites;  // one cell per favorite, card order
  std::vector<Rect> favoriteIcons;  // the 38x38 tile per favorite
  std::vector<Rect> favoriteRemove;  // the x badge per tile (edit mode)
  Rect editBtn;
  std::vector<Rect> suggestions;  // one card per suggestion
  Rect privacyCard;
  int contentH = 0;
};
StartPageLayout layoutStartPage(int contentW,
                                const std::vector<Favorite>& favorites,
                                const std::vector<Suggestion>& suggestions);

// --- Crash recovery ------------------------------------------------
// Structured recovery state (Browser.tsx embedDied + the WebView's
// fallback): the URL whose embed died, shown with a diagnostic +
// retry in the content area. Clears on the next confirmed embed or
// navigation.
struct CrashState {
  bool crashed = false;
  std::string url;
  void set(const std::string& u) {
    crashed = true;
    url = u;
  }
  void clear() {
    crashed = false;
    url.clear();
  }
};

// --- Palette -------------------------------------------------------
inline uint32_t accentFillFor(const std::string& accent, bool dark) {
  // tokens.js accent.accents fills (light / dark).
  struct Accent {
    const char* name;
    const char* light;
    const char* dark;
  };
  static const Accent kAccents[] = {
      {"violet", "#5B5BD6", "#8B8BFF"}, {"neutral", "#14141A", "#FAFAFA"},
      {"coral", "#FF6B4A", "#FF8563"},  {"teal", "#0EA5A5", "#2EC4C4"},
      {"rose", "#E84A7A", "#F472A0"},   {"sky", "#0284C7", "#38BDF8"},
  };
  const char* hex = dark ? "#8B8BFF" : "#5B5BD6";  // unknown -> violet
  for (const Accent& a : kAccents) {
    if (accent == a.name) {
      hex = dark ? a.dark : a.light;
      break;
    }
  }
  uint32_t out = 0;
  return parseColor(hex, out) ? out : 0x5b5bd6ff;
}

inline BrowserPalette paletteFor(bool dark, const std::string& accent) {
  BrowserPalette p;
  auto c = [&p](const char* hex, uint32_t& slot) {
    uint32_t v = 0;
    if (parseColor(hex, v)) slot = v;
  };
  if (dark) {
    // tokens.js color.dark + browser-palette.ts darkPalette.
    c("#111827", p.toolbar);  // sunken
    c("#1F2937", p.field);    // elevated
    c("#111827", p.page);     // appBody
    c("#1F2937", p.card);     // surface
    c("#111827", p.panel);    // sunken
    c("#1F2937", p.statusBg); // surface
    c("#4B5563", p.border);
    c("#374151", p.hover);
    c("#FAFAFA", p.textPrimary);
    c("#D1D5DB", p.textSecondary);
    c("#9CA3AF", p.textMuted);
    c("#D1D5DB", p.statusText);
    c("#EF4444", p.danger);
    c("#374151", p.skeleton);  // hover
    c("#4B5563", p.skeletonLine);
  } else {
    c("#F2F2F7", p.toolbar);
    c("#FFFFFF", p.field);
    c("#F2F2F7", p.page);
    c("#FFFFFF", p.card);
    c("#F2F2F7", p.panel);
    c("#E5E7EB", p.statusBg);  // border
    c("#E5E7EB", p.border);
    c("#F3F4F6", p.hover);
    c("#14141A", p.textPrimary);
    c("#6B7280", p.textSecondary);
    c("#9CA3AF", p.textMuted);
    c("#6B7280", p.statusText);
    c("#DC2626", p.danger);
    c("#F2F2F7", p.skeleton);
    c("#E5E7EB", p.skeletonLine);
  }
  p.accentText = accentFillFor(accent, dark);
  // selectionTint (theme.ts): violet at 0.12 light / 0.2 dark.
  uint32_t edit = 0;
  parseColor(dark ? "#8B8BFF33" : "#5B5BD61F", edit);
  p.editBg = edit;
  return p;
}

// --- URLs ----------------------------------------------------------
inline std::string normalizeUrl(const std::string& raw) {
  size_t first = raw.find_first_not_of(" \t\r\n");
  if (first == std::string::npos) return "";
  size_t last = raw.find_last_not_of(" \t\r\n");
  std::string url = raw.substr(first, last - first + 1);
  if (url.empty()) return "";
  if (url == "about:blank") return url;
  if (url.find("://") != std::string::npos) return url;
  return "https://" + url;
}

inline bool isBlankUrl(const std::string& url) {
  return url.empty() || url == "about:blank" ||
         url == "chrome://newtab/";
}

inline std::string domainOf(const std::string& url) {
  std::string d = url;
  const std::string http = "http://", https = "https://";
  if (d.compare(0, https.size(), https) == 0)
    d = d.substr(https.size());
  else if (d.compare(0, http.size(), http) == 0)
    d = d.substr(http.size());
  if (d.compare(0, 4, "www.") == 0) d = d.substr(4);
  size_t slash = d.find('/');
  if (slash != std::string::npos) d = d.substr(0, slash);
  return d;
}

// --- Tabs ----------------------------------------------------------
inline std::vector<TabInfo> parseTabs(const std::string& out) {
  std::vector<TabInfo> tabs;
  size_t pos = 0;
  while (pos < out.size()) {
    size_t eol = out.find('\n', pos);
    std::string line = out.substr(
        pos, eol == std::string::npos ? std::string::npos : eol - pos);
    pos = eol == std::string::npos ? out.size() : eol + 1;
    if (line.compare(0, 4, "TAB ") != 0) continue;
    std::string rest = line.substr(4);
    size_t t1 = rest.find('\t');
    if (t1 == std::string::npos) continue;
    size_t t2 = rest.find('\t', t1 + 1);
    if (t2 == std::string::npos) continue;
    tabs.push_back({rest.substr(0, t1), rest.substr(t1 + 1, t2 - t1 - 1),
                    rest.substr(t2 + 1)});
  }
  return tabs;
}

inline bool parseTabLine(const std::string& out, TabInfo& tab) {
  size_t pos = 0;
  while (pos < out.size()) {
    size_t eol = out.find('\n', pos);
    std::string line = out.substr(
        pos, eol == std::string::npos ? std::string::npos : eol - pos);
    pos = eol == std::string::npos ? out.size() : eol + 1;
    if (line.compare(0, 5, "tab: ") != 0) continue;
    std::string rest = line.substr(5);
    size_t t1 = rest.find('\t');
    if (t1 == std::string::npos) continue;
    size_t t2 = rest.find('\t', t1 + 1);
    if (t2 == std::string::npos) continue;
    tab = {rest.substr(0, t1), rest.substr(t1 + 1, t2 - t1 - 1),
           rest.substr(t2 + 1)};
    return true;
  }
  return false;
}

inline std::string shortTitle(const std::string& title) {
  if (title.empty()) return "(untitled)";
  // Count code points (a lead byte is not a continuation byte).
  size_t cps = 0;
  for (unsigned char ch : title)
    if ((ch & 0xC0) != 0x80) ++cps;
  if (cps <= 18) return title;
  // Keep 17 code points, then the ellipsis.
  size_t kept = 0, bytes = 0;
  while (bytes < title.size() && kept < 17) {
    unsigned char ch = (unsigned char)title[bytes];
    size_t len = (ch & 0x80) == 0 ? 1 : (ch & 0xE0) == 0xC0 ? 2
                 : (ch & 0xF0) == 0xE0  ? 3
                                        : 4;
    bytes += len;
    ++kept;
  }
  return title.substr(0, bytes) + "\xE2\x80\xA6";  // U+2026
}

inline uint32_t faviconColorFor(const std::string& url,
                                uint32_t accentFill) {
  if (isBlankUrl(url)) return accentFill;
  static const char* kColors[] = {"#5B5BD6", "#0EA5E9", "#0EA5A5",
                                  "#FF6B4A", "#E84A7A", "#22C55E"};
  uint32_t h = 0;
  for (unsigned char ch : url) h = h * 31 + ch;
  uint32_t out = 0;
  parseColor(kColors[h % 6], out);
  return out;
}

// --- Start Page data -------------------------------------------------
inline const std::vector<Favorite>& defaultFavorites() {
  static const std::vector<Favorite> kFavorites = {
      {"SevynOS", "https://github.com/realkevonporter/sevynos", "S",
       "#5B5BD6"},
      {"Tokrah", "https://tokrah.app", "T", "#0EA5E9"},
      {"Google", "https://www.google.com", "G", "#4285F4"},
      {"GitHub", "https://github.com", "G", "#24292F"},
      {"Lyft", "https://www.lyft.com", "lyft", "#FF00BF"},
  };
  return kFavorites;
}

inline const std::vector<Suggestion>& defaultSuggestions() {
  static const std::vector<Suggestion> kSuggestions = {
      {"SevynOS — The Operating System",
       "Learn about SevynOS features, downloads, and updates",
       "https://github.com/realkevonporter/sevynos", "#5B5BD6"},
      {"Tokrah Console", "Cloud platform dashboard and management tools",
       "https://tokrah.app", "#0EA5E9"},
      {"Tradersyntax", "Market analysis and trading resources",
       "https://tradersyntax.com", "#22C55E"},
      {"Apple Developer", "Docs, resources, and developer tools",
       "https://developer.apple.com", "#6B7280"},
  };
  return kSuggestions;
}

inline std::string dateLine(int weekday, int month, int day) {
  static const char* kWeekdays[] = {"Sunday",   "Monday", "Tuesday",
                                    "Wednesday", "Thursday", "Friday",
                                    "Saturday"};
  static const char* kMonths[] = {"January",   "February", "March",
                                  "April",     "May",      "June",
                                  "July",      "August",   "September",
                                  "October",   "November", "December"};
  if (weekday < 0 || weekday > 6 || month < 0 || month > 11) return "";
  return std::string(kWeekdays[weekday]) + ", " + kMonths[month] + " " +
         std::to_string(day);
}

// --- Address-bar editing ---------------------------------------------
inline bool keyToChar(uint32_t key, bool shift, char& out) {
  // Letters (evdev codes from the host's charToKey table).
  static const uint32_t kLetters[26] = {30, 48, 46, 32, 18, 33, 34, 35,
                                        23, 36, 37, 38, 50, 49, 24, 25,
                                        16, 19, 31, 20, 22, 47, 17, 45,
                                        21, 44};
  for (int i = 0; i < 26; ++i) {
    if (key == kLetters[i]) {
      out = (char)(shift ? ('A' + i) : ('a' + i));
      return true;
    }
  }
  if (key >= 2 && key <= 10) {  // 1..9
    static const char kPlain[] = "123456789";
    static const char kShift[] = "!@#$%^&*(";
    out = shift ? kShift[key - 2] : kPlain[key - 2];
    return true;
  }
  struct KeyChar {
    uint32_t key;
    char plain, shifted;
  };
  static const KeyChar kPunct[] = {
      {11, '0', ')'}, {57, ' ', ' '}, {52, '.', '>'}, {51, ',', '<'},
      {53, '/', '?'}, {12, '-', '_'}, {13, '=', '+'}, {39, ';', ':'},
      {40, '\'', '"'}, {26, '[', '{'}, {27, ']', '}'}, {43, '\\', '|'},
      {41, '`', '~'},
  };
  for (const KeyChar& kc : kPunct) {
    if (key == kc.key) {
      out = shift ? kc.shifted : kc.plain;
      return true;
    }
  }
  return false;
}

// --- Chrome layout -----------------------------------------------------
inline ChromeLayout layoutChrome(int w, int h,
                                 const std::vector<Tab>& tabs,
                                 const TextMeasurer& measure) {
  ChromeLayout l;
  const int y8 = (kToolbarH - kControlSize) / 2;  // 8
  l.backBtn = {8, y8, kControlSize, kControlSize};
  l.fwdBtn = {40, y8, kControlSize, kControlSize};
  l.reloadBtn = {72, y8, kControlSize, kControlSize};
  // The address pill is centred, max 480 wide: at the 800px launch
  // width it spans x160..640 (the m5/m13 harness pin).
  int pillW = w - 320 < kAddressPillMaxW ? w - 320 : kAddressPillMaxW;
  if (pillW < 200) pillW = 200;
  l.addressPill = {(w - pillW) / 2, y8, pillW, kControlSize};
  l.shareBtn = {w - 72, y8, kControlSize, kControlSize};
  l.newTabBtn = {w - 36, y8, kControlSize, kControlSize};
  l.tabStrip = {0, kToolbarH, w, kTabStripH};
  // Tabs: 28px tall, radius 8, max 150px, 8px from the strip's left
  // edge and from each other; "+" follows the last tab.
  const int tabY = kToolbarH + (kTabStripH - kControlSize) / 2;
  int x = 8;
  for (const Tab& t : tabs) {
    float tw = measure(shortTitle(t.title), 13, true);
    int tabW = (int)(tw + 8 + 14 + 8 + 20 + 8);  // pad + dot + gaps + close
    if (tabW < kTabMinW) tabW = kTabMinW;
    if (tabW > kTabMaxW) tabW = kTabMaxW;
    l.tabs.push_back({x, tabY, tabW, kControlSize});
    l.tabClose.push_back({x + tabW - 24, tabY + 4, 20, 20});
    x += tabW + 8;
  }
  l.tabPlus = {x, tabY, kControlSize, kControlSize};
  l.content = {0, kContentY, w, h - kContentY - kStatusH};
  l.status = {0, h - kStatusH, w, kStatusH};
  return l;
}

// --- Start Page layout ---------------------------------------------------
// Content-local coordinates: heading 16px margin, title1 22px,
// favorites card, two suggestion rows, privacy card. The favorites
// tiles are 25% columns (4 across, wrapping); suggestions are two
// per row.
inline StartPageLayout layoutStartPage(
    int contentW, const std::vector<Favorite>& favorites,
    const std::vector<Suggestion>& suggestions) {
  StartPageLayout l;
  const int margin = 16;
  const int innerW = contentW - 2 * margin;
  // Vertical accounting (start-page.tsx margins, in order):
  //   margin 16 | title1 26 | date 4+16 | favorites header 28 |
  //   gap 8 | favorites card 16+108+16 | label 20+8 |
  //   suggestion rows (158 each, 16 gap) | label 20+8 |
  //   privacy card 118 | footer 12+16.
  int y = margin;             // 16
  y += 26;                    // title1 -> 42
  y += 4 + 16;                // date line -> 62
  // Favorites header row (28px): label left, Edit pill right.
  l.editBtn = {margin + innerW - 64, y, 64, 28};
  y += 28;                    // -> 90
  y += 8;                     // -> 98
  // Favorites card: padding 16; tiles are 25% columns (4 across,
  // wrapping — start-page.tsx), each cell 78 tall (icon 38 + 6 +
  // name 16 + 4 + domain 14) with a 12px marginBottom between rows.
  const int cols = 4;
  const int tileH = 38 + 6 + 16 + 4 + 14;
  const int colW = innerW / cols;
  const int rows = (int)(favorites.size() + cols - 1) / cols;
  const int cardH = 16 + rows * tileH + (rows - 1) * 12 + 16;
  for (size_t i = 0; i < favorites.size(); ++i) {
    size_t col = i % (size_t)cols, row = i / (size_t)cols;
    Rect cell = {(int)(margin + col * colW),
                 y + 16 + (int)row * (tileH + 12), colW, tileH};
    l.favorites.push_back(cell);
    Rect icon = {cell.x + (colW - 38) / 2, cell.y, 38, 38};
    l.favoriteIcons.push_back(icon);
    l.favoriteRemove.push_back({icon.x + 38 - 14, icon.y - 6, 20, 20});
  }
  y += cardH;                 // -> 238
  // Suggestions: label + two rows of cards (8px between cards in a
  // row, 16px between rows). Card: pad 12 + thumb 72 + 10 + title
  // 16 + 4 + subtitle (up to 2 lines x 16) + pad 12 = 158.
  y += 20 + 8;                // section label -> 266
  const int cardGap = 8, rowGap = 16;
  const int suggW = (innerW - cardGap) / 2;
  const int suggH = 12 + 72 + 10 + 16 + 4 + 32 + 12;
  for (size_t i = 0; i < suggestions.size(); ++i) {
    size_t row = i / 2, col = i % 2;
    l.suggestions.push_back({margin + (int)col * (suggW + cardGap),
                             y + (int)row * (suggH + rowGap), suggW, suggH});
  }
  y += (int)((suggestions.size() + 1) / 2) * (suggH + rowGap) - rowGap;
  // Privacy Report card: label + card (pad 16 + shield row 40 +
  // 12 + stats row 34 + pad 16 = 118).
  y += 20 + 8;                // section label
  l.privacyCard = {margin, y, innerW, 16 + 40 + 12 + 34 + 16};
  y += l.privacyCard.h;
  y += 12 + 16;               // footer line + bottom margin
  l.contentH = y;
  return l;
}

// --- Tab-list merge ------------------------------------------------
// Reconcile the model tabs with a fresh `browser tabs` listing.
//   - A model tab with an empty id is a local blank tab (no Chromium
//     instance yet): when the listing gains a tab for the URL it
//     navigated to (or exactly one tab when it is blank), the local
//     tab adopts that tab's id/title — its seeded history survives.
//   - Model tabs whose id vanished from the listing are dropped
//     (their instance died or was closed elsewhere).
//   - Fresh ids are appended with seeded history.
// Returns the merged list; `activeId` is repaired to the first tab
// when the active tab is gone.
inline std::vector<Tab> mergeTabLists(std::vector<Tab> model,
                                      const std::vector<TabInfo>& fresh,
                                      std::string& activeId) {
  std::vector<Tab> merged;
  std::vector<bool> used(fresh.size(), false);
  bool activeWasLocalBlank = activeId.empty();
  for (Tab& t : model) {
    if (t.id.empty()) {
      // Local blank tab: adopt a matching fresh tab, if any.
      size_t match = fresh.size();
      for (size_t i = 0; i < fresh.size(); ++i) {
        if (used[i]) continue;
        if (!t.url.empty() && !isBlankUrl(t.url) &&
            fresh[i].url == t.url) {
          match = i;
          break;
        }
      }
      if (match == fresh.size() && fresh.size() == 1 && !used[0] &&
          isBlankUrl(t.url)) {
        match = 0;
      }
      if (match < fresh.size()) {
        t.id = fresh[match].id;
        t.title = fresh[match].title;
        t.url = fresh[match].url;
        used[match] = true;
        if (activeWasLocalBlank) activeId = t.id;
      }
      merged.push_back(std::move(t));
      continue;
    }
    bool found = false;
    for (size_t i = 0; i < fresh.size(); ++i) {
      if (fresh[i].id == t.id) {
        t.title = fresh[i].title;
        t.url = fresh[i].url;
        used[i] = true;
        found = true;
        break;
      }
    }
    if (found) merged.push_back(std::move(t));
  }
  for (size_t i = 0; i < fresh.size(); ++i) {
    if (used[i]) continue;
    Tab nt;
    nt.id = fresh[i].id;
    nt.title = fresh[i].title;
    nt.url = fresh[i].url;
    if (!isBlankUrl(nt.url)) {
      // A tab that arrived already navigated (a relaunch into a
      // running Chromium): seed its history with the Start Page
      // entry + the current URL, so Back still returns to it.
      nt.history = {"about:blank", nt.url};
      nt.histIdx = 1;
    }
    merged.push_back(std::move(nt));
  }
  if (merged.empty()) {
    activeId.clear();
    return merged;
  }
  bool activeOk = false;
  for (const Tab& t : merged) {
    if (t.id == activeId ||
        (activeId.empty() && t.id.empty())) {
      activeOk = true;
      break;
    }
  }
  if (!activeOk) activeId = merged[0].id;
  return merged;
}

}  // namespace sevyn

