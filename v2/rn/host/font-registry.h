// SevynOS v2 — shared host font registry.
//
// The single runtime font-loading mechanism for the RN host. It loads
// .ttf/.otf faces with FT_New_Face, registers them by family name, and
// resolves RN fontFamily strings to faces. It serves BOTH the system
// emoji face (loaded from its image path at Painter construction) and
// any bundled app fonts (loaded from <bundleDir>/assets/fonts at app
// start) — one registry, not two.
//
// Faces are owned here; the FT_Library stays owned by the Painter and
// must outlive the registry (the Painter resets the registry before
// freeing the library). The header stays FreeType-free (void* faces),
// the same pattern as Painter.
#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

namespace sevyn {

class FontRegistry {
 public:
  FontRegistry() = default;
  ~FontRegistry();

  FontRegistry(const FontRegistry&) = delete;
  FontRegistry& operator=(const FontRegistry&) = delete;

  // Attach the FreeType library the Painter owns. Must be called
  // before any load; the library must outlive this registry.
  void init(void* ftLibrary);

  // Load one font file, registering it under its internal family name
  // (lowercased) and its file stem (lowercased). When isEmoji is set
  // the face is also remembered as the emoji face. Returns false when
  // the file cannot be loaded; never throws.
  bool loadFile(const std::string& path, bool isEmoji = false);

  // Load one font file and also register it under `alias` (the family
  // name JS asked for, e.g. expo-font loadAsync({'MyFont': asset})).
  // Internal family + file stem register as in loadFile. False when
  // the file cannot be loaded.
  bool loadFileAs(const std::string& path, const std::string& alias);

  // True when `family` resolves to a registered face (aliases incl.).
  bool has(const std::string& family) const { return find(family) != nullptr; }

  // Load every .ttf/.otf in dir (non-recursive). A missing dir is a
  // no-op — most bundles ship no fonts. Returns faces loaded.
  int loadDir(const std::string& dir);

  // Resolve an RN fontFamily to a face (nullptr when unknown).
  // Case-insensitive. @expo/vector-icons families resolve through
  // the alias table below: createIconSet passes 'ionicons',
  // 'material-community' and 'material' as the Text fontFamily, and
  // none of those matches the bundled file's internal family name
  // ("Ionicons", "Material Design Icons", "Material Icons").
  void* find(const std::string& family) const;
  // Small id for the family (0 = no registered family), for the
  // painter's glyph-cache key. Stable per face: the family name and
  // the file stem of one face share its id.
  uint8_t familyId(const std::string& family) const;
  // The emoji face (nullptr when not loaded) and its CBDT strike size
  // in ppem (0 for an outline face or no face).
  void* emojiFace() const;
  int emojiStrikePpem() const;
  // Faces loaded (emoji face included when present).
  size_t count() const;

 private:
  struct Entry {
    void* face = nullptr;
    int strikePpem = 0;
    uint8_t id = 0;
  };

  // Lowercased lookup key -> entry. One face registers under two
  // keys (internal family name + file stem) sharing one Entry.
  std::unordered_map<std::string, Entry*> keys_;
  std::vector<std::unique_ptr<Entry>> entries_;
  void* ftLibrary_ = nullptr;
  void* emojiFace_ = nullptr;
  int emojiStrikePpem_ = 0;
  uint8_t nextId_ = 1;
};

} // namespace sevyn
