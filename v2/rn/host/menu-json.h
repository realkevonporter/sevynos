// SevynOS v2 — menus M4 (host side): the menu JSON writer.
//
// Genesis owns the menus (the compositor draws them); the host only
// supplies the menu trees as JSON documents over the runtime bridge
// (design ~/workspace/sevynos-genesis-menus/DESIGN.md §6.1). The
// host links no JSON parser and parses replies by substring
// (compositor-bridge.cc), so sending a nested menu tree needs a
// hand-rolled writer in the shape of the existing `rectJson`.
//
// The wire shape is Genesis `compositor/src/menu.rs` (M1): a menu is
// `{id, title, items:[...], width?}` and an item is
// `{id, label, icon?, shortcut?, checked?, disabled?, separator?,
// submenu?}`. The writer emits exactly those fields — optional
// fields only when set — so the line stays short (the bridge drops
// a connection whose incoming line exceeds 4 KB, and one menu per
// op is the shape that keeps every line well under the cap).
//
// Header-only and Hermes-free, so the unit test
// (test-compositor-bridge.cc) drives it against a fake compositor
// with no host binary. The JS -> struct translation lives in
// sevyn-rn-host.cc (menuFromJs / menuItemFromJs); this header only
// knows C++ structs.
#pragma once

#include <cstdio>
#include <string>
#include <vector>

namespace sevyn {

// One menu row (design §2.1). `onSelect` is JS-side only and never
// crosses the wire: the pick dispatches by `id` (§6.2).
struct MenuItem {
  // Stable id for the pick dispatch. Required unless `separator`.
  std::string id;
  // Display text, 14 primary.
  std::string label;
  // Glyph in the 20px icon slot, left of the label.
  std::string icon;
  bool hasIcon = false;
  // Right-aligned, 13 muted (e.g. "⌘S"). Display only — Genesis
  // never dispatches shortcuts.
  std::string shortcut;
  bool hasShortcut = false;
  // Checkmark in the 20px slot, accent text color.
  bool checked = false;
  // Muted text, never activates; keyboard skips it.
  bool disabled = false;
  // A divider row instead of an action; `label` ignored.
  bool separator = false;
  // Nested menu; rendered with a `›` arrow, opens on hover.
  std::vector<MenuItem> submenu;
  bool hasSubmenu = false;
};

// One top-level menu: a menu-bar menu ("file", "edit", …) or the
// shell's "system" menu. Registered with `menu-set`, opened by id
// with `menu-open` (design §2.2).
struct Menu {
  // Stable menu id. The open/pick reference.
  std::string id;
  // The menu-bar title ("File"). Empty for a context menu.
  std::string title;
  // The rows, in order.
  std::vector<MenuItem> items;
  // Width override; default 220, clamped to 200–320 by Genesis.
  int width = 0;
  bool hasWidth = false;
};

// Escape one string value for a JSON string literal: `"` and `\`
// plus the control characters (< 0x20) as \u00XX. UTF-8 bytes pass
// through untouched (labels carry "⌘" and other multibyte glyphs).
inline std::string jsonEscape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 2);
  for (size_t i = 0; i < s.size(); i++) {
    unsigned char c = static_cast<unsigned char>(s[i]);
    switch (c) {
      case '"':
        out += "\\\"";
        break;
      case '\\':
        out += "\\\\";
        break;
      case '\n':
        out += "\\n";
        break;
      case '\r':
        out += "\\r";
        break;
      case '\t':
        out += "\\t";
        break;
      case '\b':
        out += "\\b";
        break;
      case '\f':
        out += "\\f";
        break;
      default:
        if (c < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += static_cast<char>(c);
        }
    }
  }
  return out;
}

// A row is valid when it is a separator, or it carries a non-empty
// dispatch id. Submenu rows are validated recursively — the same
// rule as Genesis `MenuItem::validate` (menu.rs).
inline bool validateMenuItem(const MenuItem& item, std::string& error) {
  error.clear();
  if (item.separator)
    return true;
  if (item.id.empty()) {
    error = "menu item needs a non-empty id (unless separator)";
    return false;
  }
  if (item.hasSubmenu) {
    for (const MenuItem& sub : item.submenu) {
      if (!validateMenuItem(sub, error))
        return false;
    }
  }
  return true;
}

// A menu is valid when it has a non-empty id that is not the
// synthetic inline id, and at least one valid row — the same rule
// as Genesis `Menu::validate` (menu.rs). The host refuses an
// invalid menu before it ever reaches the wire, so a bad JS call
// is a `false` return, not a "malformed request" round trip.
inline bool validateMenu(const Menu& menu, std::string& error) {
  error.clear();
  if (menu.id.empty()) {
    error = "menu needs a non-empty id";
    return false;
  }
  if (menu.id == "inline") {
    error = "menu id \"inline\" is reserved for ad-hoc popups";
    return false;
  }
  if (menu.items.empty()) {
    error = "menu needs at least one item";
    return false;
  }
  for (const MenuItem& item : menu.items) {
    if (!validateMenuItem(item, error))
      return false;
  }
  return true;
}

// The same row rule, for an ad-hoc popup's inline items
// (`menu-open` with `items`): at least one row, each valid.
inline bool validateMenuItems(const std::vector<MenuItem>& items,
                              std::string& error) {
  error.clear();
  if (items.empty()) {
    error = "menu-open needs at least one item";
    return false;
  }
  for (const MenuItem& item : items) {
    if (!validateMenuItem(item, error))
      return false;
  }
  return true;
}

inline std::string menuItemJson(const MenuItem& item) {
  std::string out = "{\"id\":\"" + jsonEscape(item.id) +
                    "\",\"label\":\"" + jsonEscape(item.label) + "\"";
  if (item.hasIcon)
    out += ",\"icon\":\"" + jsonEscape(item.icon) + "\"";
  if (item.hasShortcut)
    out += ",\"shortcut\":\"" + jsonEscape(item.shortcut) + "\"";
  if (item.checked)
    out += ",\"checked\":true";
  if (item.disabled)
    out += ",\"disabled\":true";
  if (item.separator)
    out += ",\"separator\":true";
  if (item.hasSubmenu) {
    out += ",\"submenu\":[";
    bool first = true;
    for (const MenuItem& sub : item.submenu) {
      if (!first)
        out += ",";
      first = false;
      out += menuItemJson(sub);
    }
    out += "]";
  }
  out += "}";
  return out;
}

// The items array of an ad-hoc popup (`menu-open` with `items`).
inline std::string menuItemsJson(const std::vector<MenuItem>& items) {
  std::string out = "[";
  bool first = true;
  for (const MenuItem& item : items) {
    if (!first)
      out += ",";
    first = false;
    out += menuItemJson(item);
  }
  out += "]";
  return out;
}

// One menu document for `menu-set`.
inline std::string menuJson(const Menu& menu) {
  std::string out = "{\"id\":\"" + jsonEscape(menu.id) +
                    "\",\"title\":\"" + jsonEscape(menu.title) +
                    "\",\"items\":" + menuItemsJson(menu.items);
  if (menu.hasWidth) {
    char buf[32];
    snprintf(buf, sizeof(buf), ",\"width\":%d", menu.width);
    out += buf;
  }
  out += "}";
  return out;
}

} // namespace sevyn
