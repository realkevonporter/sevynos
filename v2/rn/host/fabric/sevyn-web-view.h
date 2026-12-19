// Sevyn Browser — Fabric SevynWebView host component (see
// sevyn-web-view.cc).
//
// The SevynOS custom Fabric component for the native web surface,
// built the SevynMapView way (sevyn-map-view.h is the pattern): a
// SevynOS descriptor registered in makeRegistry, props parsed
// SevynOS-side, host-side sessions owning the native object per
// component tag, and a mount branch emitting a DrawOp. No vendored
// code is edited; the component is a ConcreteViewShadowNode (a
// View-like leaf: Yoga layout, BaseViewProps style surface) with
// SevynOS props on top and the plain ViewEventEmitter (the JS
// wrapper declares no direct events in v1 — navigation/tab state
// go through the `sevyn web …` CLI, not this component).
//
// Component name: "SevynWebView" — the JS uiViewClassName and the
// registry name are the same string (componentNameByReactViewName
// only rewrites Meta's own names; a custom name passes through).
// The JS side (v2/rn/renderer/sevyn-web-view.tsx) registers the
// view config through NativeComponentRegistry.get("SevynWebView",
// ...) with validAttributes for the props below.
//
// Sessions: Fabric's shadow tree is immutable and JS-owned; the
// page lives in sevyn-webd and its frame pipe lives in the host,
// exactly as a map's backend does. SevynWebSessions is that store:
// one entry per mounted SevynWebView tag, owning a frame-subscribe
// connection thread to the daemon socket ($SEVYN_WEBD_SOCKET, else
// /run/sevyn-webd/webd.sock, else $XDG_RUNTIME_DIR/sevyn-webd.sock —
// the daemon's own resolution order, with the init socket first
// because that is where the session init puts it) and its frame id
// (1..WEB_MAX_VIEWS, /sevyn-web-<id>). The mount syncs a session
// from props on each Create/Update (tab id / zoom / size), drops
// it on Delete, and emits a WebFrame DrawOp naming the SHM
// segment; the painter/presenter read the segment at paint time
// and the Wayland live-image repaint re-presents when its
// sequence advances, so page damage lands without a JS re-render.
//
// Threading: unlike a map backend, a web session is NOT
// single-threaded — frames arrive on the session's own connection
// thread, which copies pixels into the SHM segment (seqlock-
// guarded, the only cross-thread surface) and releases every
// daemon frame after the copy. Props sync, input, resize and
// focus run on the host's JS thread and send packets on the same
// connection under a send mutex (SEQPACKET keeps each packet
// whole). A tab-id change reconnects (the subscribe filter is
// fixed per connection); a daemon restart reconnects with
// backoff. Zoom is a props value the shell also drives through
// the daemon CLI; the session records it and the resize it sends
// carries scale 1 (logical pixels == device pixels on this host),
// so page zoom stays the daemon's own state, never double-applied
// here.
#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>

#include <react/renderer/components/view/ConcreteViewShadowNode.h>
#include <react/renderer/components/view/ViewEventEmitter.h>
#include <react/renderer/components/view/ViewProps.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/core/PropsParserContext.h>
#include <react/renderer/core/RawProps.h>
#include <react/renderer/core/RawValue.h>
#include <react/renderer/core/StateData.h>

namespace sevyn::fabric {

// The component name: JS uiViewClassName == registry name.
extern const char SevynWebViewComponentName[];

// Props for a SevynOS WebView: Meta's ViewProps (style, layout,
// background, border radius, pointer events, ...) plus the web
// props. Parsed here the MapView way (convertRawProp in the
// constructor, a setProp chaining to the parent for the
// iterator-setter path).
class SevynWebProps final : public facebook::react::ViewProps {
 public:
  SevynWebProps() = default;
  SevynWebProps(
      const facebook::react::PropsParserContext& context,
      const SevynWebProps& sourceProps,
      const facebook::react::RawProps& rawProps);

  // RN 0.88.1's Props::setProp is NON-virtual; this declares its
  // own (no `override`) so the iterator-setter path reaches the
  // web props. The body chains to ViewProps::setProp first.
  void setProp(
      const facebook::react::PropsParserContext& context,
      facebook::react::RawPropsPropNameHash hash,
      const char* propName,
      const facebook::react::RawValue& value);

  // The sevyn-webd tab whose frames this view presents (e.g.
  // "tab-3"). Empty = no tab adopted yet: the session exists, no
  // connection is made, nothing is painted.
  std::string tabId;
  // Page zoom factor (1 = 100%). Recorded by the session; the
  // daemon owns applying it (the shell's `sevyn web zoom` verb),
  // so this is the controlled value, not a second zoom path.
  double zoom = 1.0;
};

// The SevynOS WebView shadow node: a View-like leaf (Yoga layout,
// FormsView/FormsStackingContext traits from
// ConcreteViewShadowNode) with the web props and the plain view
// emitter. No shadow state — the page and its frame pipe are
// host-side session state, not shadow-tree state.
class SevynWebShadowNode final
    : public facebook::react::ConcreteViewShadowNode<
          SevynWebViewComponentName,
          SevynWebProps,
          facebook::react::ViewEventEmitter,
          facebook::react::StateData> {
 public:
  using ConcreteViewShadowNode::ConcreteViewShadowNode;
};

using SevynWebComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<SevynWebShadowNode>;

// One mounted web view's native state (the "native view"). The
// connection thread and SHM segment live behind the pimpl in the
// .cc; the fields here are the JS-thread view the mount and the
// runtime read (frame id / SHM name for the WebFrame op, tab id
// for input routing).
struct SevynWebSession {
  // Frame id 1..WEB_MAX_VIEWS (0 = no frame allocated yet: every
  // id was in use, or the view has no size/tab yet). The SHM
  // segment is /sevyn-web-<frameId> once allocated.
  int frameId = 0;
  std::string shmName;
  std::string tabId;
  int width = 0;
  int height = 0;
  double zoom = 1.0;

  SevynWebSession();
  ~SevynWebSession();
  SevynWebSession(const SevynWebSession&) = delete;
  SevynWebSession& operator=(const SevynWebSession&) = delete;

  struct Impl;
  std::unique_ptr<Impl> impl;
};

// The host-side web store, shared by the mount (syncs sessions
// from props on Create/Update, drops them on Delete, reads the
// frame id to emit the WebFrame op) and the runtime (pointer /
// scroll / key forwarding, focus). Session bookkeeping runs on
// the host's JS thread; each session's connection thread only
// touches its SHM segment and the daemon socket.
class SevynWebSessions {
 public:
  SevynWebSessions() = default;
  SevynWebSessions(const SevynWebSessions&) = delete;
  SevynWebSessions& operator=(const SevynWebSessions&) = delete;

  // The session for `tag`, or nullptr when no SevynWebView with
  // that tag is mounted.
  const SevynWebSession* sessionFor(facebook::react::Tag tag) const;

  // Mount Create/Update sync: ensure the session for `tag`
  // matches `props` at `width`x`height` device pixels — allocate
  // a frame id + SHM segment and start the connection thread on
  // first sized mount with a tab id, reconnect on a tab change,
  // send resize on a size/tab change. A zero size or empty tabId
  // keeps the session connection-less (no frame).
  void syncFromProps(
      facebook::react::Tag tag,
      const SevynWebProps& props,
      int width,
      int height);

  // --- Input forwarding (the runtime's pointer/scroll/key feed) --
  // Coordinates are web-view-local logical pixels. `button` is the
  // daemon's numbering (1 primary, 2 middle, 3 secondary);
  // `pressCount` is the real click count on down (the daemon
  // forces 0 on up). Modifiers are the host snapshot. Each
  // returns false when no live session/tab exists for the tag
  // (the packet is dropped, never queued — stale input into a
  // reconnected tab would be worse than a lost click).
  bool pointerDown(
      facebook::react::Tag tag, double x, double y, int button,
      int pressCount, bool shift, bool ctrl, bool alt, bool meta);
  bool pointerMove(
      facebook::react::Tag tag, double x, double y, bool shift, bool ctrl,
      bool alt, bool meta);
  bool pointerUp(
      facebook::react::Tag tag, double x, double y, int button, bool shift,
      bool ctrl, bool alt, bool meta);
  // Wheel/trackpad scroll at local (x, y); deltas are pixel deltas
  // (dy > 0 scrolls down — the host axis convention).
  bool scroll(
      facebook::react::Tag tag, double x, double y, double deltaX,
      double deltaY, bool shift, bool ctrl, bool alt, bool meta);
  // Keyboard: `keycode` is the XKB hardware keycode (evdev + 8),
  // `keyval` the keysym (0 when the host could not translate —
  // the daemon/WPE still gets the keycode). Both down and up are
  // forwarded; the page owns key handling from there.
  bool key(
      facebook::react::Tag tag, bool pressed, uint32_t keycode,
      uint32_t keyval, bool shift, bool ctrl, bool alt, bool meta);
  // Focus the tab (a pointer down on the view) or blur it (a down
  // elsewhere / unmount). Sent on change only.
  bool setFocused(facebook::react::Tag tag, bool focused);

  // Drop the session for `tag` (unmount): stops the connection
  // thread (the daemon force-releases any frame it still held for
  // us), unlinks the SHM segment and frees the frame id.
  void eraseSession(facebook::react::Tag tag);

 private:
  std::unordered_map<facebook::react::Tag, std::unique_ptr<SevynWebSession>>
      sessions_;
};

// Component-name check shared by the runtime and the mount.
bool isWebViewComponentName(facebook::react::ComponentName name);

} // namespace sevyn::fabric
