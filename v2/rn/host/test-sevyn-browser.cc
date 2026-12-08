// SevynOS v2 — native browser model unit test (no Wayland, no
// Chromium, no CLI).
//
// Covers the whole model the unit can reach: URL normalization,
// tab-list parsing, per-tab history, the tab-list merge, chrome
// geometry, Start Page layout + data, the keycode table, the
// palette, and crash-recovery state. The Wayland/bridge/CLI wiring
// in sevyn-browser.cc is covered by the Weston smoke test
// (test-sevyn-browser.mjs) and by the GF65 proof, not here.
//
// Build + run (see quality.yml host-compile):
//   g++ -O2 -std=c++17 -Wall -Wextra -I v2/rn/host -o /tmp/test-sevyn-browser
//   v2/rn/host/test-sevyn-browser.cc v2/rn/host/common.cc
//   && /tmp/test-sevyn-browser
#include <cstdio>
#include <string>
#include <vector>

#include "sevyn-browser.h"

using namespace sevyn;

static int failures = 0;
static int checks = 0;

#define CHECK(cond)                                                     \
  do {                                                                  \
    ++checks;                                                           \
    if (!(cond)) {                                                      \
      ++failures;                                                       \
      printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);            \
    }                                                                   \
  } while (0)

static float stubMeasure(const std::string& s, float /*size*/,
                         bool /*bold*/) {
  return (float)s.size() * 7.0f;
}

int main() {
  // --- URLs ------------------------------------------------------------
  CHECK(normalizeUrl("") == "");
  CHECK(normalizeUrl("   ") == "");
  CHECK(normalizeUrl("about:blank") == "about:blank");
  CHECK(normalizeUrl("example.com") == "https://example.com");
  CHECK(normalizeUrl("https://example.com/x") == "https://example.com/x");
  CHECK(normalizeUrl("file:///tmp/a.html") == "file:///tmp/a.html");
  CHECK(normalizeUrl("  tokrah.app  ") == "https://tokrah.app");
  CHECK(isBlankUrl(""));
  CHECK(isBlankUrl("about:blank"));
  CHECK(isBlankUrl("chrome://newtab/"));
  CHECK(!isBlankUrl("https://example.com"));
  CHECK(domainOf("https://www.github.com/realkevonporter/sevynos") ==
        "github.com");
  CHECK(domainOf("https://tokrah.app") == "tokrah.app");
  CHECK(domainOf("https://example.com") == "example.com");

  // --- Tab-list parsing --------------------------------------------------
  {
    std::string out =
        "TAB abc123\tGitHub\thttps://github.com\n"
        "noise\n"
        "TAB def456\t\t\n"
        "TAB ghi789\tTokrah\thttps://tokrah.app\n";
    std::vector<TabInfo> tabs = parseTabs(out);
    CHECK(tabs.size() == 3);
    CHECK(tabs[0].id == "abc123");
    CHECK(tabs[0].title == "GitHub");
    CHECK(tabs[0].url == "https://github.com");
    CHECK(tabs[1].id == "def456");
    CHECK(tabs[1].title.empty());
    CHECK(tabs[2].url == "https://tokrah.app");
    TabInfo one;
    CHECK(parseTabLine("opened: https://example.com\n"
                       "tab: z9\tExample\thttps://example.com\n",
                       one));
    CHECK(one.id == "z9");
    CHECK(one.title == "Example");
    CHECK(!parseTabLine("launched: https://example.com\n", one));
  }

  // --- Titles -------------------------------------------------------------
  CHECK(shortTitle("") == "(untitled)");
  CHECK(shortTitle("GitHub") == "GitHub");
  CHECK(shortTitle("123456789012345678") == "123456789012345678");
  CHECK(shortTitle("1234567890123456789") == "12345678901234567\xE2\x80\xA6");
  {
    // 20 multi-byte chars: truncation keeps 17 whole code points.
    std::string many;
    for (int i = 0; i < 20; ++i) many += "\xC3\xA9";  // é
    std::string shorted = shortTitle(many);
    CHECK(shorted.size() == 17 * 2 + 3);  // 17 é + U+2026
  }

  // --- Favicon colours -----------------------------------------------------
  {
    uint32_t accent = accentFillFor("violet", true);
    CHECK(faviconColorFor("about:blank", accent) == accent);
    CHECK(faviconColorFor("", accent) == accent);
    uint32_t a = faviconColorFor("https://github.com", accent);
    uint32_t b = faviconColorFor("https://github.com", accent);
    CHECK(a == b);
    CHECK(a != accent);  // one of the six brand colours, not the accent
  }

  // --- Per-tab history -------------------------------------------------------
  {
    Tab t;
    CHECK(t.url == "");
    CHECK(t.history.size() == 1);
    CHECK(t.history[0] == "about:blank");
    CHECK(!t.canGoBack());
    CHECK(!t.canGoForward());
    t.navigate("https://example.com");
    CHECK(t.canGoBack());
    CHECK(!t.canGoForward());
    CHECK(t.url == "https://example.com");
    t.navigate("https://example.com/page");
    std::string u;
    CHECK(t.goBack(u));
    CHECK(u == "https://example.com");
    CHECK(t.canGoForward());
    CHECK(t.goBack(u));
    CHECK(u == "about:blank");  // Back returns to the Start Page entry.
    CHECK(!t.canGoBack());
    CHECK(t.goForward(u));
    CHECK(u == "https://example.com");
    // A fresh navigation drops the forward entries.
    t.navigate("https://other.com");
    CHECK(!t.canGoForward());
    CHECK(t.history.size() == 3);
  }

  // --- Tab-list merge ---------------------------------------------------------
  {
    // A local blank tab adopts the tab it navigated to, keeping its
    // seeded history.
    std::vector<Tab> model;
    Tab local;
    local.url = "https://example.com";
    local.history = {"about:blank", "https://example.com"};
    local.histIdx = 1;
    model.push_back(local);
    std::string active;
    std::vector<TabInfo> fresh = {{"id1", "Example", "https://example.com"}};
    std::vector<Tab> merged = mergeTabLists(model, fresh, active);
    CHECK(merged.size() == 1);
    CHECK(merged[0].id == "id1");
    CHECK(merged[0].history.size() == 2);
    CHECK(merged[0].history[0] == "about:blank");
    CHECK(active == "id1");
  }
  {
    // Dropped ids vanish; fresh ids append with seeded history;
    // the active id repairs to the first tab when its tab is gone.
    std::vector<Tab> model;
    Tab a;
    a.id = "gone";
    a.url = "https://gone.com";
    model.push_back(a);
    std::string active = "gone";
    std::vector<TabInfo> fresh = {{"n1", "One", "https://one.com"},
                                  {"n2", "Two", "about:blank"}};
    std::vector<Tab> merged = mergeTabLists(model, fresh, active);
    CHECK(merged.size() == 2);
    CHECK(merged[0].id == "n1");
    CHECK(merged[0].history.size() == 2);
    CHECK(merged[0].history[1] == "https://one.com");
    CHECK(merged[1].history.size() == 1);
    CHECK(active == "n1");
  }
  {
    // A blank local tab adopts the single fresh tab (relaunch into
    // a running Chromium).
    std::vector<Tab> model;
    model.push_back(Tab());
    std::string active;
    std::vector<TabInfo> fresh = {{"only", "", "about:blank"}};
    std::vector<Tab> merged = mergeTabLists(model, fresh, active);
    CHECK(merged.size() == 1);
    CHECK(merged[0].id == "only");
    CHECK(active == "only");
  }

  // --- Chrome geometry ---------------------------------------------------------
  {
    std::vector<Tab> tabs;
    Tab t1;
    t1.id = "a";
    t1.title = "GitHub";
    t1.url = "https://github.com";
    tabs.push_back(t1);
    Tab t2;
    t2.id = "b";
    t2.title = "Tokrah";
    t2.url = "https://tokrah.app";
    tabs.push_back(t2);
    ChromeLayout l = layoutChrome(800, 500, tabs, stubMeasure);
    // The pinned harness geometry: content 0,80,800x392.
    CHECK(l.content.x == 0 && l.content.y == 80);
    CHECK(l.content.w == 800 && l.content.h == 392);
    CHECK(l.status.y == 472 && l.status.h == 28);
    CHECK(l.tabStrip.y == 44 && l.tabStrip.h == 36);
    // Address pill centred, max 480 wide: x160..640 at 800px.
    CHECK(l.addressPill.x == 160 && l.addressPill.w == 480);
    CHECK(l.addressPill.y == 8 && l.addressPill.h == 28);
    // Toolbar buttons: Back/Fwd/Reload, 28px, 8px from the left.
    CHECK(l.backBtn.x == 8 && l.backBtn.y == 8);
    CHECK(l.fwdBtn.x == 40 && l.reloadBtn.x == 72);
    CHECK(l.shareBtn.x == 800 - 72 && l.newTabBtn.x == 800 - 36);
    // Tabs: 28px tall in the strip, max 150px, "+" follows them.
    CHECK(l.tabs.size() == 2);
    CHECK(l.tabs[0].x == 8 && l.tabs[0].y == 48);
    CHECK(l.tabs[0].w <= 150 && l.tabs[0].w >= 60);
    CHECK(l.tabs[1].x == l.tabs[0].x + l.tabs[0].w + 8);
    CHECK(l.tabPlus.x == l.tabs[1].x + l.tabs[1].w + 8);
    CHECK(l.tabClose[0].x == l.tabs[0].x + l.tabs[0].w - 24);
    // A very long title clamps the tab to 150px.
    Tab wide;
    wide.id = "w";
    wide.title = "A very long page title that keeps going";
    wide.url = "https://example.com";
    std::vector<Tab> oneTab{wide};
    ChromeLayout lw = layoutChrome(800, 500, oneTab, stubMeasure);
    CHECK(lw.tabs[0].w == 150);
  }

  // --- Start Page layout + data --------------------------------------------------
  {
    CHECK(defaultFavorites().size() == 5);
    CHECK(defaultFavorites()[0].name == "SevynOS");
    CHECK(defaultFavorites()[1].url == "https://tokrah.app");
    CHECK(defaultSuggestions().size() == 4);
    CHECK(defaultSuggestions()[0].title ==
          "SevynOS — The Operating System");
    CHECK(kPrivacyTrackersPrevented == 93);
    CHECK(kPrivacyWebsitesContactedPct == 54);
    CHECK(dateLine(1, 11, 7) == "Monday, December 7");
    StartPageLayout sp = layoutStartPage(800, defaultFavorites(),
                                         defaultSuggestions());
    CHECK(sp.favorites.size() == 5);
    CHECK(sp.favoriteIcons.size() == 5);
    CHECK(sp.suggestions.size() == 4);
    // 4-across wrapping: the 5th favorite is on the second row.
    CHECK(sp.favorites[4].y > sp.favorites[0].y);
    CHECK(sp.favorites[3].y == sp.favorites[0].y);
    // Suggestions: two per row, second row below the first.
    CHECK(sp.suggestions[1].x > sp.suggestions[0].x);
    CHECK(sp.suggestions[2].y > sp.suggestions[0].y);
    CHECK(sp.suggestions[2].x == sp.suggestions[0].x);
    // Privacy card below the suggestions.
    CHECK(sp.privacyCard.y > sp.suggestions[2].y);
    // The page scrolls: the content is taller than the 392px area.
    CHECK(sp.contentH > 392);
    // Edit pill sits in the favorites header row.
    CHECK(sp.editBtn.y == 62 && sp.editBtn.h == 28);
  }

  // --- Keycode table -------------------------------------------------------------
  {
    char ch = 0;
    CHECK(keyToChar(30, false, ch) && ch == 'a');   // KEY_A
    CHECK(keyToChar(30, true, ch) && ch == 'A');
    CHECK(keyToChar(44, false, ch) && ch == 'z');
    CHECK(keyToChar(2, false, ch) && ch == '1');
    CHECK(keyToChar(2, true, ch) && ch == '!');
    CHECK(keyToChar(11, false, ch) && ch == '0');
    CHECK(keyToChar(11, true, ch) && ch == ')');
    CHECK(keyToChar(57, false, ch) && ch == ' ');
    CHECK(keyToChar(52, false, ch) && ch == '.');
    CHECK(keyToChar(52, true, ch) && ch == '>');
    CHECK(keyToChar(53, false, ch) && ch == '/');
    CHECK(keyToChar(53, true, ch) && ch == '?');
    CHECK(keyToChar(12, false, ch) && ch == '-');
    CHECK(keyToChar(12, true, ch) && ch == '_');
    CHECK(!keyToChar(28, false, ch));   // Enter types nothing
    CHECK(!keyToChar(105, false, ch));  // Left types nothing
    CHECK(!keyToChar(14, false, ch));   // Backspace types nothing
    CHECK(!keyToChar(1, false, ch));    // Esc types nothing
  }

  // --- Palette ---------------------------------------------------------------------
  {
    BrowserPalette dark = paletteFor(true, "violet");
    BrowserPalette light = paletteFor(false, "violet");
    CHECK(dark.toolbar == 0x111827ff);
    CHECK(light.toolbar == 0xF2F2F7ff);
    CHECK(dark.field == 0x1F2937ff);
    CHECK(light.field == 0xFFFFFFFF);
    CHECK(dark.textPrimary == 0xFAFAFAff);
    CHECK(light.textPrimary == 0x14141Aff);
    CHECK(dark.accentText == 0x8B8BFFff);
    CHECK(light.accentText == 0x5B5BD6ff);
    CHECK(accentFillFor("unknown-accent", true) == 0x8B8BFFff);
    CHECK(accentFillFor("rose", false) == 0xE84A7Aff);
    CHECK(accentFillFor("teal", true) == 0x2EC4C4ff);
  }

  // --- Crash recovery ------------------------------------------------------------------
  {
    CrashState c;
    CHECK(!c.crashed);
    c.set("https://example.com");
    CHECK(c.crashed);
    CHECK(c.url == "https://example.com");
    c.clear();
    CHECK(!c.crashed);
    CHECK(c.url.empty());
  }

  if (failures == 0) {
    printf("PASS test-sevyn-browser (%d checks)\n", checks);
    return 0;
  }
  printf("FAIL test-sevyn-browser: %d/%d checks failed\n", failures, checks);
  return 1;
}
