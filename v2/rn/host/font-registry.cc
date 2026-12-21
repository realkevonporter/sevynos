// SevynOS v2 — shared host font registry (see font-registry.h).
#include "font-registry.h"

#include <algorithm>
#include <cctype>
#include <cstring>
#include <dirent.h>
#include <utility>

#include <ft2build.h>
#include FT_FREETYPE_H

#include "common.h"

namespace sevyn {

namespace {

// @expo/vector-icons family names (the fontName createIconSet passes
// as the Text fontFamily) -> bundled file stem (lowercased). Only the
// two that differ from their stem need the alias; 'ionicons' is
// listed too so the RN name each set uses is documented in one place.
const std::pair<const char*, const char*> kIconFamilyAliases[] = {
    {"ionicons", "ionicons"},
    {"material-community", "materialcommunityicons"},
    {"material", "materialicons"},
};

std::string lowercased(const std::string& s) {
  std::string out;
  out.reserve(s.size());
  for (char c : s)
    out += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  return out;
}

bool hasFontSuffix(const std::string& name) {
  std::string lower = lowercased(name);
  return (lower.size() > 4 &&
          (lower.compare(lower.size() - 4, 4, ".ttf") == 0 ||
           lower.compare(lower.size() - 4, 4, ".otf") == 0));
}

std::string fileStem(const std::string& path) {
  size_t slash = path.find_last_of('/');
  std::string base =
      slash == std::string::npos ? path : path.substr(slash + 1);
  size_t dot = base.find_last_of('.');
  return dot == std::string::npos ? base : base.substr(0, dot);
}

} // namespace

FontRegistry::~FontRegistry() {
  if (!ftLibrary_)
    return;
  for (auto& entry : entries_) {
    if (entry->face)
      FT_Done_Face(static_cast<FT_Face>(entry->face));
  }
  entries_.clear();
  keys_.clear();
  emojiFace_ = nullptr;
}

void FontRegistry::init(void* ftLibrary) { ftLibrary_ = ftLibrary; }

bool FontRegistry::loadFileAs(const std::string& path,
                              const std::string& alias) {
  if (!loadFile(path))
    return false;
  if (!alias.empty()) {
    // loadFile registered the new entry last; point the alias at it.
    keys_[lowercased(alias)] = entries_.back().get();
  }
  return true;
}

bool FontRegistry::loadFile(const std::string& path, bool isEmoji) {
  if (!ftLibrary_ || path.empty())
    return false;
  FT_Library lib = static_cast<FT_Library>(ftLibrary_);
  FT_Face face = nullptr;
  if (FT_New_Face(lib, path.c_str(), 0, &face) != 0)
    return false;
  if (nextId_ == 0) {
    // Id space exhausted (255 registered faces): refuse rather than
    // collide two families in the painter's glyph-cache key.
    logLine("FONTREG id space exhausted, refusing %s", path.c_str());
    FT_Done_Face(face);
    return false;
  }
  auto entry = std::make_unique<Entry>();
  entry->face = face;
  entry->id = nextId_++;
  if (FT_HAS_FIXED_SIZES(face) && face->num_fixed_sizes > 0) {
    // Bitmap (CBDT) face: remember the strike size — the face only
    // renders at exactly this ppem.
    int best = 0;
    for (int i = 0; i < face->num_fixed_sizes; i++) {
      int ppem = (int)(face->available_sizes[i].y_ppem >> 6);
      if (ppem > best)
        best = ppem;
    }
    entry->strikePpem = best;
  }
  if (face->family_name)
    keys_[lowercased(face->family_name)] = entry.get();
  keys_[lowercased(fileStem(path))] = entry.get();
  if (isEmoji) {
    emojiFace_ = face;
    emojiStrikePpem_ = entry->strikePpem;
  }
  entries_.push_back(std::move(entry));
  return true;
}

int FontRegistry::loadDir(const std::string& dir) {
  if (!ftLibrary_ || dir.empty())
    return 0;
  DIR* d = opendir(dir.c_str());
  if (!d)
    return 0;
  int loaded = 0;
  while (dirent* e = readdir(d)) {
    if (!hasFontSuffix(e->d_name))
      continue;
    std::string path = dir + "/" + e->d_name;
    if (loadFile(path))
      loaded++;
    else
      logLine("FONTREG cannot load bundled font %s", path.c_str());
  }
  closedir(d);
  return loaded;
}

void* FontRegistry::find(const std::string& family) const {
  if (family.empty())
    return nullptr;
  std::string key = lowercased(family);
  auto it = keys_.find(key);
  if (it != keys_.end())
    return it->second->face;
  for (const auto& alias : kIconFamilyAliases) {
    if (key == alias.first) {
      auto stem = keys_.find(alias.second);
      if (stem != keys_.end())
        return stem->second->face;
      return nullptr;
    }
  }
  return nullptr;
}

uint8_t FontRegistry::familyId(const std::string& family) const {
  if (family.empty())
    return 0;
  std::string key = lowercased(family);
  auto it = keys_.find(key);
  if (it != keys_.end())
    return it->second->id;
  for (const auto& alias : kIconFamilyAliases) {
    if (key == alias.first) {
      auto stem = keys_.find(alias.second);
      if (stem != keys_.end())
        return stem->second->id;
      return 0;
    }
  }
  return 0;
}

void* FontRegistry::emojiFace() const { return emojiFace_; }

int FontRegistry::emojiStrikePpem() const { return emojiStrikePpem_; }

size_t FontRegistry::count() const { return entries_.size(); }

} // namespace sevyn
