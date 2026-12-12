// SevynOS v2 W6 — Fabric TextInput host component (see sevyn-text-input.h).
#include "sevyn-text-input.h"

#include <algorithm>
#include <cstring>

#include <react/renderer/core/PropsMacros.h>
#include <react/renderer/core/propsConversions.h>

namespace sevyn::fabric {

namespace {

// Decode one UTF-8 code point starting at byte `i` (valid UTF-8
// assumed; a stray continuation byte decodes as one code point of
// itself so the walk always advances). Returns the code point and
// writes its byte length to `len`.
uint32_t decodeUtf8(const std::string& text, size_t i, size_t& len) {
  unsigned char c = static_cast<unsigned char>(text[i]);
  if (c < 0x80) {
    len = 1;
    return c;
  }
  if ((c & 0xe0) == 0xc0 && i + 1 < text.size()) {
    len = 2;
    return ((c & 0x1f) << 6) |
        (static_cast<unsigned char>(text[i + 1]) & 0x3f);
  }
  if ((c & 0xf0) == 0xe0 && i + 2 < text.size()) {
    len = 3;
    return ((c & 0x0f) << 12) |
        ((static_cast<unsigned char>(text[i + 1]) & 0x3f) << 6) |
        (static_cast<unsigned char>(text[i + 2]) & 0x3f);
  }
  if ((c & 0xf8) == 0xf0 && i + 3 < text.size()) {
    len = 4;
    return ((c & 0x07) << 18) |
        ((static_cast<unsigned char>(text[i + 1]) & 0x3f) << 12) |
        ((static_cast<unsigned char>(text[i + 2]) & 0x3f) << 6) |
        (static_cast<unsigned char>(text[i + 3]) & 0x3f);
  }
  // Stray continuation byte or truncated sequence: one code point.
  len = 1;
  return c;
}

} // namespace

// The unified registry name — see sevyn-text-input.h. Both JS
// uiViewClassNames ("RCTSinglelineTextInputView" /
// "RCTMultilineTextInputView") map to this in
// componentNameByReactViewName(); registering under either JS name
// makes the lookup miss (the #418 segfault).
const char SevynTextInputComponentName[] = "TextInput";

SevynTextInputProps::SevynTextInputProps(
    const facebook::react::PropsParserContext& context,
    const SevynTextInputProps& sourceProps,
    const facebook::react::RawProps& rawProps)
    : facebook::react::BaseTextInputProps(context, sourceProps, rawProps),
      secureTextEntry(facebook::react::convertRawProp(
          context,
          rawProps,
          "secureTextEntry",
          sourceProps.secureTextEntry,
          {})),
      caretHidden(facebook::react::convertRawProp(
          context,
          rawProps,
          "caretHidden",
          sourceProps.caretHidden,
          {})) {}

void SevynTextInputProps::setProp(
    const facebook::react::PropsParserContext& context,
    facebook::react::RawPropsPropNameHash hash,
    const char* propName,
    const facebook::react::RawValue& value) {
  // The RAW_SET_PROP_SWITCH_CASE macros are written for use inside
  // facebook::react: CONSTEXPR_RAW_PROPS_KEY_HASH names the bare type
  // RawPropsPropNameHash, and the case bodies read `defaults.field`.
  // This setProp lives in sevyn::fabric, so both names need bringing
  // into scope (the vendored BaseTextInputProps::setProp, inside
  // facebook::react, gets both for free).
  using facebook::react::RawPropsPropNameHash;
  static auto defaults = SevynTextInputProps{};
  facebook::react::BaseTextInputProps::setProp(context, hash, propName, value);
  switch (hash) {
    RAW_SET_PROP_SWITCH_CASE_BASIC(secureTextEntry);
    RAW_SET_PROP_SWITCH_CASE_BASIC(caretHidden);
  }
}

const TextInputSession* SevynTextInputSessions::sessionFor(
    facebook::react::Tag tag) const {
  auto it = sessions_.find(tag);
  return it == sessions_.end() ? nullptr : &it->second;
}

TextInputSession* SevynTextInputSessions::sessionFor(facebook::react::Tag tag) {
  auto it = sessions_.find(tag);
  return it == sessions_.end() ? nullptr : &it->second;
}

TextInputSession& SevynTextInputSessions::ensureSession(
    facebook::react::Tag tag, const std::string& initialText, int eventCount) {
  auto it = sessions_.find(tag);
  if (it != sessions_.end())
    return it->second;
  TextInputSession session;
  session.text = initialText;
  session.cursor = initialText.size();
  session.anchor = initialText.size();
  session.eventCount = eventCount;
  auto inserted = sessions_.emplace(tag, std::move(session));
  return inserted.first->second;
}

void SevynTextInputSessions::eraseSession(facebook::react::Tag tag) {
  sessions_.erase(tag);
  if (focusedTag_.has_value() && *focusedTag_ == tag) {
    focusedTag_.reset();
    if (focusChangeCallback_)
      focusChangeCallback_(false);
  }
}

void SevynTextInputSessions::syncFromProps(
    facebook::react::Tag tag, const std::string& text, int mostRecentEventCount) {
  auto* session = sessionFor(tag);
  if (session == nullptr)
    return;
  // The Android guard (BaseTextInputShadowNode::updateStateIfNeeded):
  // a props update older than the last native event is stale — the
  // native text wins. Otherwise the JS value (a clear, a reset, a
  // programmatic set) is authoritative.
  if (mostRecentEventCount < session->eventCount)
    return;
  if (session->text == text)
    return;
  session->text = text;
  session->cursor = std::min(session->cursor, text.size());
  session->anchor = std::min(session->anchor, text.size());
}

size_t utf8CodePointCount(const std::string& text) {
  size_t count = 0;
  size_t i = 0;
  while (i < text.size()) {
    size_t len = 1;
    decodeUtf8(text, i, len);
    i += len;
    ++count;
  }
  return count;
}

size_t utf8ByteOffsetForCodePoint(const std::string& text, size_t cpIndex) {
  size_t i = 0;
  size_t cp = 0;
  while (i < text.size() && cp < cpIndex) {
    size_t len = 1;
    decodeUtf8(text, i, len);
    i += len;
    ++cp;
  }
  return i;
}

size_t utf8CodePointIndexForByteOffset(const std::string& text, size_t byteOffset) {
  size_t i = 0;
  size_t cp = 0;
  byteOffset = std::min(byteOffset, text.size());
  while (i < byteOffset) {
    size_t len = 1;
    decodeUtf8(text, i, len);
    i += len;
    ++cp;
  }
  return cp;
}

size_t utf8PrevCodePoint(const std::string& text, size_t byteOffset) {
  if (byteOffset == 0)
    return 0;
  size_t i = byteOffset - 1;
  // Step back over continuation bytes (10xxxxxx) to the lead byte.
  while (i > 0 && (static_cast<unsigned char>(text[i]) & 0xc0) == 0x80)
    --i;
  return i;
}

size_t utf8NextCodePoint(const std::string& text, size_t byteOffset) {
  if (byteOffset >= text.size())
    return text.size();
  size_t len = 1;
  decodeUtf8(text, byteOffset, len);
  return std::min(text.size(), byteOffset + len);
}

size_t utf8ByteOffsetForUtf16Index(const std::string& text, size_t utf16Index) {
  size_t i = 0;
  size_t units = 0;
  while (i < text.size() && units < utf16Index) {
    size_t len = 1;
    uint32_t cp = decodeUtf8(text, i, len);
    // Astral code points are a surrogate pair: two UTF-16 units.
    units += cp >= 0x10000 ? 2 : 1;
    i += len;
  }
  return i;
}

size_t utf8Utf16IndexForByteOffset(const std::string& text, size_t byteOffset) {
  size_t i = 0;
  size_t units = 0;
  byteOffset = std::min(byteOffset, text.size());
  while (i < byteOffset) {
    size_t len = 1;
    uint32_t cp = decodeUtf8(text, i, len);
    units += cp >= 0x10000 ? 2 : 1;
    i += len;
  }
  return units;
}

bool evdevKeyToChar(uint32_t code, bool shift, char& out) {
  // Letters (evdev codes are the US-layout positions; the host's
  // charToKey in sevyn-rn-host.cc is this table in reverse — keep
  // the two in sync).
  static const char kLetters[26] = {'q', 'w', 'e', 'r', 't', 'y', 'u', 'i',
                                    'o', 'p', 'a', 's', 'd', 'f', 'g', 'h',
                                    'j', 'k', 'l', 'z', 'x', 'c', 'v', 'b',
                                    'n', 'm'};
  static const uint32_t kLetterCodes[26] = {16, 17, 18, 19, 20, 21, 22, 23,
                                            24, 25, 30, 31, 32, 33, 34, 35,
                                            36, 37, 38, 44, 45, 46, 47, 48,
                                            49, 50};
  for (int i = 0; i < 26; ++i) {
    if (code == kLetterCodes[i]) {
      char c = kLetters[i];
      if (shift && c >= 'a' && c <= 'z')
        c = static_cast<char>(c - 'a' + 'A');
      out = c;
      return true;
    }
  }
  // Digits (shifted: the US-layout symbols).
  static const char kDigits[10] = {'1', '2', '3', '4', '5',
                                   '6', '7', '8', '9', '0'};
  static const char kShiftDigits[10] = {'!', '@', '#', '$', '%',
                                        '^', '&', '*', '(', ')'};
  static const uint32_t kDigitCodes[10] = {2, 3, 4, 5, 6, 7, 8, 9, 10, 11};
  for (int i = 0; i < 10; ++i) {
    if (code == kDigitCodes[i]) {
      out = shift ? kShiftDigits[i] : kDigits[i];
      return true;
    }
  }
  // Punctuation (unshifted, shifted).
  switch (code) {
    case 57: out = ' '; return true;
    case 52: out = shift ? '>' : '.'; return true;
    case 51: out = shift ? '<' : ','; return true;
    case 53: out = shift ? '?' : '/'; return true;
    case 12: out = shift ? '_' : '-'; return true;
    case 13: out = shift ? '+' : '='; return true;
    case 39: out = shift ? ':' : ';'; return true;
    case 40: out = shift ? '"' : '\''; return true;
    case 26: out = shift ? '{' : '['; return true;
    case 27: out = shift ? '}' : ']'; return true;
    case 43: out = shift ? '|' : '\\'; return true;
    case 41: out = shift ? '~' : '`'; return true;
    default: return false;
  }
}

bool isTextInputComponentName(facebook::react::ComponentName name) {
  if (name == nullptr)
    return false;
  return std::strcmp(name, SevynTextInputComponentName) == 0;
}

} // namespace sevyn::fabric
