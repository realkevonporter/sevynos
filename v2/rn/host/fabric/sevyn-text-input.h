// SevynOS v2 W6 — Fabric TextInput host component (see sevyn-text-input.cc).
//
// Why a SevynOS descriptor (not a port): RN 0.88.1 ships no
// cross-platform TextInput descriptor. AndroidTextInput's descriptor
// calls JNI (fbjni, the FabricUIManager Java object for theme
// padding) and its state is Android-shaped (cached spannable ids,
// measureCachedSpannableById — which the SevynOS TextLayoutManager
// does not implement); the fabric CMake target already excludes the
// platform/android/ sources for exactly this reason. The iOS
// TextInput's props include <react/renderer/components/iostextinput/*.h>
// — paths that do not exist in the vendored tree — and its descriptor
// builds the vendored stub TextLayoutManager instead of the SevynOS
// one. Its C++ component name IS the bare string "TextInput" — and
// that is the right name: ComponentDescriptorRegistry::at() first
// runs componentNameByReactViewName(), which strips the "RCT" prefix
// and maps both "SinglelineTextInputView" and
// "MultilineTextInputView" to "TextInput", so the registry lookup is
// by the unified name "TextInput", never by the JS uiViewClassName
// ("RCTSinglelineTextInputView" / "RCTMultilineTextInputView") the
// Fabric renderer passes to UIManagerBinding::createNode. (Registering
// under the JS names was the #418 segfault: the lookup missed, and
// the miss called request() on makeRegistry's destroyed local provider
// registry.) The SevynOS variant reuses Meta's
// platform-agnostic pieces — BaseTextInputShadowNode (the exact
// template the iOS node instantiates), TextInputEventEmitter,
// TextInputState, BaseTextInputProps — and adds only the SevynOS
// parts: a descriptor that wires the SevynTextLayoutManager from the
// ContextContainer, a `secureTextEntry` prop, and the host-side
// editing sessions (the native text store).
//
// Component name: Metro builds Fabric bundles with platform "ios"
// (build-metro.mjs), so TextInput.js loads the iOS native components
// — `RCTSinglelineTextInputView` (single line) and
// `RCTMultilineTextInputView` (multiline). Both JS names unify to
// "TextInput" in componentNameByReactViewName(), so there is ONE
// SevynOS descriptor, named "TextInput" — exactly like Meta's iOS
// TextInputComponentName. A multiline field hits the same descriptor;
// the mount wraps its text and scrolls it vertically (Notes scroll
// fix, sevyn-multiline-text.h) — it rendered single-line before,
// which left long-note content unreachable.
//
// Editing sessions: Fabric's shadow tree is immutable and JS-owned;
// the editable text lives in the host (the "native view"), exactly
// as on iOS/Android. SevynTextInputSessions is that store: one entry
// per TextInput tag that has been focused/edited (text, cursor +
// anchor as UTF-8 byte offsets, mostRecentEventCount), plus the
// focused tag. The mount renders a session's text when one exists
// (so uncontrolled inputs — defaultValue, whose props never change —
// show typed text), the runtime mutates it on keys and commands, and
// the mount syncs it from props on each commit (controlled inputs:
// props win when their event count is at least the session's,
// mirroring Android's updateStateIfNeeded guard).
#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <unordered_map>

#include <react/renderer/components/textinput/BaseTextInputProps.h>
#include <react/renderer/components/textinput/BaseTextInputShadowNode.h>
#include <react/renderer/components/textinput/TextInputEventEmitter.h>
#include <react/renderer/components/textinput/TextInputState.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/core/PropsParserContext.h>
#include <react/renderer/core/RawProps.h>
#include <react/renderer/core/RawValue.h>
#include <react/renderer/textlayoutmanager/TextLayoutManager.h>

namespace sevyn::fabric {

// The component name the registry looks up: "TextInput" — the
// unified name componentNameByReactViewName() produces from both JS
// uiViewClassNames ("RCTSinglelineTextInputView" /
// "RCTMultilineTextInputView"). Same as Meta's iOS
// TextInputComponentName.
extern const char SevynTextInputComponentName[];

// Props for a SevynOS TextInput: Meta's BaseTextInputProps (text,
// placeholder, mostRecentEventCount, submitBehavior, multiline,
// maxLength, editable, colours, ...) plus the two iOS props the
// minimal host behaviour needs. The iOS TextInputTraits that carry
// these reference generated `components/iostextinput/` paths that do
// not exist in the vendored tree, so they are parsed here instead.
class SevynTextInputProps final : public facebook::react::BaseTextInputProps {
 public:
  SevynTextInputProps() = default;
  SevynTextInputProps(
      const facebook::react::PropsParserContext& context,
      const SevynTextInputProps& sourceProps,
      const facebook::react::RawProps& rawProps);

  // RN 0.88.1's Props::setProp is NON-virtual (Props.h: "setProp is
  // non-virtual; subclasses chain explicitly via Parent::setProp").
  // This declares its own setProp (no `override`) so the iterator-
  // setter path reaches secureTextEntry/caretHidden; the body chains
  // to BaseTextInputProps::setProp first.
  void setProp(
      const facebook::react::PropsParserContext& context,
      facebook::react::RawPropsPropNameHash hash,
      const char* propName,
      const facebook::react::RawValue& value);

  // Password masking: the mount renders bullets instead of the text
  // (basic masking only — the real text still flows to JS through
  // onChangeText, as on every platform).
  bool secureTextEntry{false};
  // Hide the caret (JS sets this while testing; the mount skips the
  // caret rect when it is true).
  bool caretHidden{false};
};

// The SevynOS TextInput shadow node: Meta's platform-agnostic base,
// instantiated exactly the way the iOS node is (same template, same
// emitter, same state, same component name "TextInput").
class SevynTextInputShadowNode final
    : public facebook::react::BaseTextInputShadowNode<
          SevynTextInputComponentName,
          SevynTextInputProps,
          facebook::react::TextInputEventEmitter,
          facebook::react::TextInputState> {
 public:
  using BaseTextInputShadowNode::BaseTextInputShadowNode;
};

// Descriptor for a SevynOS TextInput shadow node. Mirrors
// ParagraphComponentDescriptor: the TextLayoutManager comes from the
// ContextContainer under "TextLayoutManager" (the SHARED
// SevynTextLayoutManager the bootstrap registered — never a fresh
// stub, or text measures 0 wide) and is wired into every node in
// adopt().
template <typename ShadowNodeT>
class SevynTextInputComponentDescriptorBase final
    : public facebook::react::ConcreteComponentDescriptor<ShadowNodeT> {
 public:
  SevynTextInputComponentDescriptorBase(
      const facebook::react::ComponentDescriptorParameters& parameters)
      : facebook::react::ConcreteComponentDescriptor<ShadowNodeT>(parameters),
        textLayoutManager_(facebook::react::getManagerByName<
                           facebook::react::TextLayoutManager>(
            this->contextContainer_, "TextLayoutManager")) {}

 protected:
  void adopt(facebook::react::ShadowNode& shadowNode) const override {
    facebook::react::ConcreteComponentDescriptor<ShadowNodeT>::adopt(shadowNode);
    auto& node = static_cast<ShadowNodeT&>(shadowNode);
    node.setTextLayoutManager(textLayoutManager_);
  }

 private:
  const std::shared_ptr<const facebook::react::TextLayoutManager>
      textLayoutManager_;
};

using SevynTextInputComponentDescriptor =
    SevynTextInputComponentDescriptorBase<SevynTextInputShadowNode>;

// One field's editable state (the "native view" contents).
struct TextInputSession {
  std::string text;
  // Caret + selection anchor as UTF-8 byte offsets into `text`.
  // Equal = collapsed caret; different = a selected range.
  size_t cursor = 0;
  size_t anchor = 0;
  // The eventCount of the last native change (onChange). JS echoes
  // it back as mostRecentEventCount; props with a count below this
  // are stale and must not overwrite the session.
  int eventCount = 0;
};

// The host-side editing store, shared by the runtime (mutates it on
// keys, taps and commands), the mount (renders from it, syncs it
// from props on each commit) and the delegate (re-presents after
// command-driven changes). Single-threaded by construction: every
// caller runs on the host's JS thread, like the rest of Fabric.
class SevynTextInputSessions {
 public:
  SevynTextInputSessions() = default;
  SevynTextInputSessions(const SevynTextInputSessions&) = delete;
  SevynTextInputSessions& operator=(const SevynTextInputSessions&) = delete;

  // The session for `tag`, or nullptr when the field was never
  // focused/edited (the mount then renders the shadow state's text).
  const TextInputSession* sessionFor(facebook::react::Tag tag) const;
  TextInputSession* sessionFor(facebook::react::Tag tag);

  // Create the session for `tag` (or return the existing one),
  // seeded from the field's current props text.
  TextInputSession& ensureSession(
      facebook::react::Tag tag, const std::string& initialText, int eventCount);

  // Drop the session for `tag` (unmount). Clears focus when the
  // dropped field was focused.
  void eraseSession(facebook::react::Tag tag);

  // Controlled-input sync (mount, per commit): adopt the props text
  // when its event count is at least the session's — a JS clear or
  // reset lands; a stale props update (count below the session's)
  // never clobbers newer native text. No-op when no session exists.
  void syncFromProps(
      facebook::react::Tag tag, const std::string& text, int mostRecentEventCount);

  std::optional<facebook::react::Tag> focusedTag() const { return focusedTag_; }
  bool isFocused(facebook::react::Tag tag) const {
    return focusedTag_.has_value() && *focusedTag_ == tag;
  }
  // Focus-change hook (gap unit 18): fired with the new active
  // state whenever the focused field changes — setFocusedTag,
  // clearFocus, and eraseSession (when it drops the focused field).
  // The Fabric runtime wires it to the host's text-input-active
  // report; a null hook is a no-op. Only real changes fire (a
  // repeat focus / a clear with nothing focused stays silent), so
  // the host's dedup never sees a redundant op from here.
  using FocusChangeCallback = std::function<void(bool)>;
  void setFocusChangeCallback(FocusChangeCallback cb) {
    focusChangeCallback_ = std::move(cb);
  }
  void setFocusedTag(facebook::react::Tag tag) {
    if (focusedTag_.has_value() && *focusedTag_ == tag)
      return;
    focusedTag_ = tag;
    if (focusChangeCallback_)
      focusChangeCallback_(true);
  }
  void clearFocus() {
    if (!focusedTag_.has_value())
      return;
    focusedTag_.reset();
    if (focusChangeCallback_)
      focusChangeCallback_(false);
  }

 private:
  std::unordered_map<facebook::react::Tag, TextInputSession> sessions_;
  std::optional<facebook::react::Tag> focusedTag_;
  FocusChangeCallback focusChangeCallback_;
};

// --- UTF-8 helpers (cursor math is code-point based) --------------------
// Number of code points in `text` (valid UTF-8; a stray continuation
// byte counts as one).
size_t utf8CodePointCount(const std::string& text);
// Byte offset of the code point at index `cpIndex` (clamped to the
// string's end).
size_t utf8ByteOffsetForCodePoint(const std::string& text, size_t cpIndex);
// Code-point index of the byte offset `byteOffset` (clamped).
size_t utf8CodePointIndexForByteOffset(const std::string& text, size_t byteOffset);
// Byte offset one code point before `byteOffset` (the start of the
// code point ending at `byteOffset`; 0 when already at the start).
size_t utf8PrevCodePoint(const std::string& text, size_t byteOffset);
// Byte offset one code point after `byteOffset` (the end of the code
// point starting at `byteOffset`; size() when already at the end).
size_t utf8NextCodePoint(const std::string& text, size_t byteOffset);
// Byte offset of the JS UTF-16 code-unit index `utf16Index` in
// `text` (astral code points count as two units, per UTF-16).
size_t utf8ByteOffsetForUtf16Index(const std::string& text, size_t utf16Index);
// JS UTF-16 code-unit index of the byte offset `byteOffset`.
size_t utf8Utf16IndexForByteOffset(const std::string& text, size_t byteOffset);

// US-layout evdev keycode -> printable ASCII char (shift-aware).
// False when the key types nothing (arrows, modifiers, function
// keys, ...). The reverse of the host's `charToKey` (sevyn-rn-host.cc,
// static to that file) — the two tables must stay in sync.
bool evdevKeyToChar(uint32_t code, bool shift, char& out);

// Component-name check shared by the runtime and the mount: true for
// a TextInput node ("TextInput" — the unified name both JS
// uiViewClassNames map to).
bool isTextInputComponentName(facebook::react::ComponentName name);

} // namespace sevyn::fabric
