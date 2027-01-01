// SevynOS v2 M3 — Wayland client for the RN host.
//
// The shell is a layer-shell Background surface when the compositor
// offers zwlr_layer_shell_v1 (Genesis Stage 4+; the Shell must never
// be raisable above app windows, so it is not a toplevel at all —
// a click on the desktop reaches it without raising it). With no
// layer-shell global (e.g. Weston dev), the shell falls back to a
// fullscreen xdg_toplevel. An app runs windowed (800x500) with its
// own title and app id, and the compositor's close request ends the
// app (the shell is not closable). P9a: the AI overlay
// (`sevyn-rn-host --overlay`) is a layer-shell Overlay surface
// (namespace "sevyn-ai-overlay") instead — one 360px strip above the
// app windows, holding only the AI sidebar. It starts hidden and
// detaches its buffer while hidden (see setOverlayVisible): the
// painter is XRGB8888 (alpha ignored) and the GPU presenter clears
// opaque, so a transparent closed frame is impossible — detaching
// is the hide. Slot mode (`sevyn-rn-host --slot <slot>
// [--dock-position <bottom|left|right>]`, shell components): a
// layer-shell TOP surface, namespace "sevyn-slot-<slot>", sized
// and anchored per slot — dock is a 96px strip on its dock edge
// (exclusive zone 96), top-bar a 32px top strip (exclusive 32),
// launcher/control-center/notification-center/desktop-widget
// full-output (exclusive 0). No toplevel fallback: a missing
// layer-shell global fails setup, like overlay mode. After the
// first successful present commit, $SEVYN_SLOT_READY_FILE (when
// set) is written once as the first-frame proof appd/the shell
// wait on. M9: the toplevel configure is
// honored — a resize drag or an output mode change resizes the
// painters and fires the size handler; a left-button press in the
// title bar (minus the close-X zone) starts an interactive move, and
// in the 8px right/bottom edge strips an interactive resize.
// An app window may opt out of the compositor-drawn header
// (--no-window-header, manifest window.header=false): the host
// requests client-side decorations via zxdg_decoration_manager_v1
// and draws none. No manager global (or a server-side configure
// answer) keeps the header, logged loudly.
// Double-buffered SHM: two Painters, each with its own wl_buffer; a
// buffer is only reused after the compositor releases it, so frames
// never tear. Pointer, touch + keyboard events are forwarded to
// the host — touch (wl_touch) translated onto the pointer path by
// TouchTranslator (touch-input.h), so a tap presses like a click.
#pragma once

#include <functional>
#include <memory>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include <wayland-client.h>

#include "common.h"
#include "file-drag.h"
#include "genesis-presenter.h"
#include "key-modifiers.h"
#include "key-repeat.h"
#include "lock-client-state.h"
#include "output-primary.h"
#include "painter.h"
#include "resize-coalescer.h"
#include "text-clipboard.h"
#include "touch-input.h"

struct xdg_wm_base;
struct xdg_surface;
struct xdg_toplevel;
struct zwlr_layer_shell_v1;
struct zwlr_layer_surface_v1;
struct wl_data_device_manager;
struct wl_data_device;
struct wl_data_source;
struct wl_data_offer;
struct ext_session_lock_manager_v1;
struct ext_session_lock_v1;
struct ext_session_lock_surface_v1;
struct zxdg_output_manager_v1;
struct zxdg_output_v1;
struct zxdg_decoration_manager_v1;
struct zxdg_toplevel_decoration_v1;

namespace sevyn {

class Wayland {
 public:
  // Pointer event: type is "enter" | "leave" | "motion" | "button".
  // Touch arrives here too, translated by TouchTranslator
  // (touch-input.h): a tap is an enter + a left-button press and
  // release, a touch past the drag threshold is motion — so the
  // host and JS see one input path for click and tap alike.
  // button is the Linux input button code (0x110 left, 0x111 right…);
  // pressed is meaningful for button events. modifiers is the Ctrl /
  // Alt / Super(= Meta) / Shift state at the moment of the event
  // (gap unit 13, audit #22: the host's live snapshot — Shift keys
  // are swallowed as key events and never reach JS, so a click's
  // modifiers can only arrive on the pointer event itself).
  using PointerHandler = std::function<void(const std::string& type, double x,
                                            double y, uint32_t button, bool pressed,
                                            const KeyModifiers& modifiers)>;
  // Scroll event (GF65 fix, 2026-11-10): a wheel click or a
  // trackpad two-finger scroll, accumulated per pointer frame.
  // (x, y) is the pointer position; (dx, dy) is the scroll amount
  // in pixels — positive dy scrolls DOWN (content moves up),
  // positive dx scrolls RIGHT. Matches the renderer's scrollAt
  // convention (scrollY += dy), so the handler forwards as-is.
  using ScrollHandler =
      std::function<void(double x, double y, double dx, double dy)>;
  // Raw multi-touch point (nav slice): type "down"|"move"|"up"|
  // "cancel", wl_touch point id, surface-local position (up/cancel
  // carry the last known position for that id). Return true when
  // consumed (Fabric apps: real multi-touch TouchEvents); false
  // falls back to TouchTranslator tap-as-click (shell/reconciler).
  using TouchHandler = std::function<bool(const std::string& type, int id,
                                          double x, double y)>;
  // Key event: evdev keycode (28 Enter, 103 Up, 105 Left, 106 Right,
  // 108 Down, 15 Tab, 1 Esc…), pressed or released. modifiers is the
  // Ctrl / Alt / Super(= Meta) / Shift state at the moment of the
  // event (tracked in wayland.cc — the host reads no xkb keymap, so
  // modifiers are tracked by keycode, not by keysym). Modifier keys
  // themselves are forwarded like any other key (except Shift,
  // which is swallowed — pre-existing behaviour), so JS sees a
  // modifier's own press/release as well as the state it lends to
  // the next key: a Ctrl press arrives with ctrl already true, a
  // Ctrl release with ctrl already false.
  using KeyHandler = std::function<void(uint32_t key, bool pressed,
                                        const KeyModifiers& modifiers)>;
  // Frame callback: the compositor is ready for the next frame.
  using FrameHandler = std::function<void()>;
  // Close request from the compositor (window X / Alt-F4). Set for
  // app windows; the shell leaves it unset (not closable).
  using CloseHandler = std::function<void()>;
  // Surface size changed (M9): the compositor's configure gave the
  // surface a new size (app resize drag, or the fullscreen shell's
  // output mode). The painters are already resized when this fires;
  // the host re-lays out JS to the new size.
  using SizeHandler = std::function<void(int width, int height)>;

  // fullscreen=false makes a windowed toplevel with the given title
  // and app id instead of a fullscreen shell surface. lockMode=true
  // (P3, `sevyn-rn-host --lock`) makes a session-lock surface
  // instead: the client asks the compositor to lock
  // (ext-session-lock-v1), immediately creates one fullscreen lock
  // surface for the output (before the `locked` confirmation —
  // see lock-client-state.h), and waits for that confirmation
  // (namespace `sevyn-lock` — the capture S3 token; the surface
  // itself carries no layer namespace, so the string is the lock
  // client's log label, not a protocol field). The renderer stays
  // single-root, unchanged: the lock bundle presents through the
  // same present() path as the shell. A lockMode client with no
  // session-lock global, or a lock refused by the compositor
  // (`finished` — already locked), fails setup (ok() false) instead
  // of running unlocked. overlayMode=true (P9a,
  // `sevyn-rn-host --overlay`) makes an Overlay layer surface
  // instead (namespace "sevyn-ai-overlay", 360px wide, full height
  // minus the 32px top bar): the AI sidebar floats above the app
  // windows on it. A missing layer-shell global fails setup (ok()
  // false) instead of falling back to a toplevel — a fullscreen
  // toplevel would be the wrong surface for a 360px strip.
  // slot non-empty (shell component, `sevyn-rn-host --slot`):
  // one of dock|top-bar|launcher|control-center|
  // notification-center|desktop-widget; the surface is a
  // layer-shell TOP surface (namespace "sevyn-slot-<slot>")
  // with the slot's anchor/size/exclusive-zone/keyboard
  // interactivity (see the file comment). dockPosition
  // (bottom|left|right, default bottom) picks the dock's edge
  // and is ignored by the other slots. An unknown slot or dock
  // position, or a missing layer-shell global, fails setup
  // (ok() false) instead of falling back to a toplevel — a
  // windowed dock would be the wrong surface entirely. The
  // initial size derives from the primary output + the slot's
  // strip (dock bottom Wx96, left/right 96xH, top-bar Wx32,
  // panels WxH), so JS lays out at the strip size from the
  // first frame; the layer configure then confirms/corrects it
  // through the existing resize path.
  // noWindowHeader=true (app windows only, `sevyn-rn-host
  // --no-window-header`, from manifest window.header=false): the
  // toplevel asks the compositor for client-side decorations
  // (zxdg_decoration_manager_v1) and the host draws none, so the
  // app owns its whole window — no compositor title bar, close
  // X, or frame drag. When the compositor does not advertise
  // the decoration manager, or answers the request with
  // server-side mode, the header stays and the host logs that
  // loudly (the opt-out is a request, never a fake). Ignored
  // for layer/lock surfaces, which have no window header.
  Wayland(int width, int height, bool fullscreen = true,
          const std::string& title = "SevynOS Shell",
          const std::string& appId = "sevyn-shell",
          bool lockMode = false, bool overlayMode = false,
          const std::string& slot = "",
          const std::string& dockPosition = "bottom",
          bool noWindowHeader = false);
  ~Wayland();

  Wayland(const Wayland&) = delete;
  Wayland& operator=(const Wayland&) = delete;

  bool ok() const { return ok_; }
  int width() const { return width_; }
  int height() const { return height_; }
  // True for the fullscreen shell surface (false for app windows).
  bool isFullscreen() const { return fullscreen_; }
  // True for the session-lock client (a lock surface, not a shell
  // surface and not an app window).
  bool isLockMode() const { return lockMode_; }
  // True for the AI overlay client (an Overlay layer surface, not
  // a shell surface and not an app window).
  bool isOverlayMode() const { return overlayMode_; }
  // True for a shell-component slot client (a TOP layer surface,
  // not a shell surface and not an app window). slot() is the
  // slot name ("" outside slot mode); dockPosition() the dock
  // edge ("bottom" outside slot mode / for non-dock slots).
  bool isSlotMode() const { return !slot_.empty(); }
  // True when this app window opted out of the compositor-drawn
  // header (--no-window-header); whether the compositor honored
  // it is in the log (decoration configure event).
  bool noWindowHeader() const { return noWindowHeader_; }
  const std::string& slot() const { return slot_; }
  const std::string& dockPosition() const { return dockPosition_; }

  // Overlay visibility (P9a, overlay mode only): show the sidebar
  // (the next present attaches a buffer) or hide it (detach the
  // buffer at once, so the surface renders nothing and hit-tests
  // to no leaf — clicks fall through to the windows below). A
  // no-op outside overlay mode, and a no-op when the state is
  // unchanged. The overlay starts hidden; the JS calls this when
  // the `ai.overlay` status flips.
  void setOverlayVisible(bool visible);
  // Overlay fullscreen (P9a, overlay mode only): resize the layer
  // surface between the 360px sidebar strip and the whole output
  // (the sidebar's Full screen toggle). The compositor's configure
  // that follows resizes the painters and re-lays out JS through
  // the existing layer-configure path. A no-op outside overlay
  // mode, and a no-op when the state is unchanged.
  void setOverlayFullscreen(bool fullscreen);

  // Unlock the session (P3): release the lock and destroy it, then
  // flush. The compositor restores the desktop and focus. A no-op
  // without a live lock. The caller exits right after — a lock
  // client that dies without unlocking leaves the session locked
  // (the protocol's fail-closed property), so unlock() is the only
  // way out. Only legal once the compositor sent `locked`; before
  // that unlock() is a no-op (see failOpenUnlock for the fatal
  // paths, which release by whichever request is legal).
  void unlock();

  // Fail-open release (lock blackout fix): the client is alive
  // but cannot paint the lock UI (bundle/Hermes failure after
  // engage, confirmation timeout, surface failure, an exit that
  // never unlocked). Release the lock by whichever request the
  // protocol allows at the stage reached — unlock_and_destroy
  // only after `locked`, destroy before it — and sync, so the
  // desktop is restored instead of a black locked session only
  // a reboot escapes. A no-op when no lock is held or it was
  // already released. This is NOT the crash path: a client that
  // dies outright (SIGKILL, --die-after-ms) still leaves the
  // session locked, by design.
  void failOpenUnlock(const char* reason);

  // True while this client owns the session lock (the compositor
  // sent `locked` and it has not been released).
  bool lockEngaged() const {
    return lockMode_ && lock_ != nullptr && lockState_.locked();
  }
  // Furthest lock stage reached, for LOCK STAGE log markers.
  const char* lockStage() const { return lockState_.stageName(); }

  // Painter used for text measurement (fonts are shared by both buffers).
  Painter& painter() { return *painters_[0]; }

  // Load the bundle's fonts into both painters' registries (see
  // Painter::loadBundledFonts). The host calls this once per bundle,
  // before it evaluates, so measure and paint agree on every family.
  void loadBundledFonts(const std::string& bundleDir);
  bool loadFontAs(const std::string& path, const std::string& family);
  bool hasFont(const std::string& family);

  // Paint ops into a free back buffer and present it. If both buffers
  // are busy, the frame is remembered and presented on the next frame
  // callback or buffer release instead.
  //
  // Drag-lag fix: present() only stashes the latest ops — it never
  // presents inline. The host main loop flushes once per tick
  // (flushPresent, below), so a burst of commits in one tick costs
  // one vsync-blocking swap instead of one per commit. A present
  // requested before the first configure is still remembered and
  // replayed by the configure, as before.
  void present(const std::vector<DrawOp>& ops, uint32_t bg);

  // Present the latest stashed frame, if any. Called once per host
  // main-loop tick (the backstop) and never from the dispatch path —
  // the frame callback and buffer release still flush earlier
  // through flushPending(), so a frame that lands while the
  // compositor is ready for it is not held for a whole tick.
  void flushPresent();

  // Re-commit the last presented frame as a full-damage present,
  // bypassing the identical-frame damage skip. The first frame of
  // a static stock app is its ONLY frame (Calculator/Settings
  // present exactly once at mount): if that commit lands while
  // Genesis is still running the open animation / placing the
  // window and the buffer never reaches the screen, every later
  // identical present is damage-skipped and the window stays
  // black forever (GF65 nightly e4067a75 — stock apps black,
  // Store apps that re-present with changed ops fine). The host
  // replays once after the first present settles (and after a
  // self-heal window-move), so a lost first frame self-recovers
  // instead of stranding a black window. No-op before any frame.
  void replayLastPresent(const char* reason);

  // Resize-lag fix (Option A): apply the latest recorded configure
  // size, once. Called once per host main-loop tick, right before
  // flushPresent() — the tick's one resize at the freshest size,
  // then the tick's one present. A one-off configure (maximize,
  // output mode change) lands on the next tick, promptly, never
  // behind a timer or a drag stream, so the first new-size commit
  // still repositions the window (M9). A no-op when no configure
  // arrived since the last tick. Never called from the dispatch
  // path: applying a resize inside dispatch is what made the
  // configure queue grow (a full re-layout + vsync-blocking
  // present per configure, inline).
  void flushPendingResize();

  // One input-region rect, in surface pixels.
  struct InputRect {
    int x, y, w, h;
    bool operator==(const InputRect& o) const {
      return x == o.x && y == o.y && w == o.w && h == o.h;
    }
  };

  // Restrict this surface's pointer input region to `rects`
  // (window-raise fix, #158 follow-up): with no layer-shell global
  // (Weston 13) the shell is a fullscreen xdg_toplevel, so any
  // pointer hit on it raises it above the app windows. The shell
  // host calls this on every present with the shell's interactive
  // rects (its Pressables + TextInputs only — the opaque top bar
  // is NOT added as a whole, only its own pressables such as the
  // tray Power button are in the list), so a click on empty
  // desktop or on the bar's empty stretch falls through to the
  // window below instead of raising the shell. App windows never call it — their
  // region stays the whole surface. A no-op when the rects are
  // unchanged since the last call (presents run every frame); an
  // empty list leaves the region untouched. No commit here: the
  // caller's present commits the surface in the same frame.
  void setInputRegion(const std::vector<InputRect>& rects);

  // Non-blocking dispatch round. Returns false if the display is gone.
  bool dispatch(int timeoutMs);

  // M12: evaluate the Genesis fps sample window on the host
  // main-loop tick (see GenesisPresenter::maybeLogFps). No-op when
  // Genesis is not live.
  void tickGenesis();

  // Live camera preview: re-present the last op list when camd has
  // published a newer frame into the shared-memory framebuffer.
  // Called from the host main-loop tick; a no-op when the last
  // present held no live-image op, or when no newer frame exists.
  // The re-present replays the last ops (the live op re-reads the
  // frame at paint time), so the preview moves at the stream rate
  // with no JS re-render per frame.
  void maybeRepaintLiveImage();

  void setPointerHandler(PointerHandler h) { pointerHandler_ = h; }
  void setTouchHandler(TouchHandler h) { touchHandler_ = h; }
  void setScrollHandler(ScrollHandler h) { scrollHandler_ = h; }
  void setKeyHandler(KeyHandler h) { keyHandler_ = h; }
  void setFrameHandler(FrameHandler h) { frameHandler_ = h; }
  void setCloseHandler(CloseHandler h) { closeHandler_ = h; }
  void setSizeHandler(SizeHandler h) { sizeHandler_ = h; }

  // Text clipboard (gap unit 2, wl_data_device): the compositor's
  // selection, bridged to JS as Sevyn.clipboardRead/Write. Copy
  // offers the text as "text/plain"; paste reads the compositor's
  // current selection into the cache (see onDataDeviceSelection).
  // Returns false when the copy did not land on the compositor
  // selection — no data-device manager (Weston dev does; Genesis
  // does since the clipboard build), or the surface is unfocused
  // (the compositor only accepts a selection from the focused
  // client) — instead of the old silent drop: the text stays in the
  // local cache only, so a paste in this process still works but no
  // other client can see it. A false return is logged with the
  // reason (clipboard fix 4b). Contents are never logged.
  bool setClipboardText(const std::string& text);
  std::string clipboardText() const { return clipboard_.get(); }
  bool clipboardAvailable() const { return dataDeviceManager_ != nullptr; }

  // File drag-and-drop (gap unit 15, audit #18): a Wayland
  // data-device drag carrying file paths as text/uri-list.
  // DragEvent: the host forwards data-device drag events to JS
  // through the drag handler — enter/motion/leave while another
  // client's drag hovers this surface, drop with the file paths
  // when it lands, dragend when a drag this client started
  // finishes. The handler returns true when JS consumed the
  // event: true on enter accepts the offer (and sets the move
  // action), true on drop means JS moved the files. `mimes` is
  // the offered MIME list (enter only); `paths` is the dropped
  // file paths (drop only); `dropped` says whether the drag this
  // client started landed on an accepting target (dragend only).
  // Paths are never logged — only the MIME type and the count.
  struct DragEvent {
    std::string type; // "enter" | "motion" | "leave" | "drop" | "dragend"
    double x = 0, y = 0;
    std::vector<std::string> mimes;
    std::vector<std::string> paths;
    // Text drag (gap unit 16): the dropped text, when the accepted
    // offer carried "text/plain".
    std::string text;
    bool dropped = false;
    // The action the target chose for a drag of ours ("move" |
    // "copy"; empty when unknown — the source treats unknown as a
    // copy and never deletes).
    std::string action;
  };
  using DragHandler = std::function<bool(const DragEvent&)>;
  void setDragHandler(DragHandler h) { dragHandler_ = h; }
  // Start a file drag carrying these absolute paths. False when
  // there is no compositor drag to start (no data device, no
  // surface, or an empty list) — the caller then just ends its
  // local drag session with no move. The drag offers text/uri-list
  // with MOVE|COPY actions and a drag-icon surface (PR 7): the
  // host paints a chip with the label ("" for no label) and
  // Genesis draws it at the drag position, so the drag stays
  // visible across windows. The target performs the move, this
  // client only serves the URI list.
  bool startFileDrag(const std::vector<std::string>& paths,
                     const std::string& label = "");
  // Start a text drag carrying this text (gap unit 16, audit #19).
  // Same return contract as startFileDrag. The drag offers
  // "text/plain" with MOVE|COPY actions and no icon (v1); the
  // target inserts the text, and deletes the source selection only
  // when the target chose MOVE (reported back in the dragend
  // event's action).
  bool startTextDrag(const std::string& text);

  // Resize the surface to a new size (M9): destroy both wl_buffers
  // (doPresent recreates them at the new size), resize both
  // painters, and fire the size handler. A no-op for the current
  // size. The output mode is the shell's size — see outputWidth().
  // Never called from a configure handler: the handlers record the
  // size in resizeCoalescer_ and the main-loop tick applies it once
  // via flushPendingResize (the resize-lag fix, Option A). This
  // function itself never presents — the tick's flushPresent()
  // presents the frame it forces (see below).
  void resize(int width, int height);
  // Remap (window-focus fix): destroy the wl_surface/xdg_toplevel
  // and create a fresh one (same title/app id/size). Weston's
  // desktop-shell activates a newly mapped toplevel and raises it
  // above the fullscreen shell — Weston 13 does NOT implement
  // xdg_activation_v1 (verified: the global is never advertised),
  // so re-creating the surface is the only Wayland-correct way to
  // raise a covered window. The painters survive (their SHM fds are
  // independent of the surface); a pending present is flushed by
  // the new surface's first configure. A maximized window is
  // re-maximized on the new surface.
  void remap();
  // Window state (xdg_toplevel): after S1 the host initiates no
  // window management for headered windows — the compositor frame
  // owns minimize, maximize and fullscreen entry. A headerless
  // window (--no-window-header) has no frame, so the app's own
  // controls drive these verbs instead (Sevyn.minimizeApp /
  // maximizeApp / unmaximizeApp / startWindowMove): each sends
  // the real xdg_toplevel request and returns false when there
  // is no app toplevel to act on (shell/layer/lock/headless).
  // The compositor confirms maximize state through the configure
  // states array; minimize is fire-and-forget per protocol.
  // startWindowMove begins an interactive move grab with the
  // seat + the last press serial (the toolbar drag); false when
  // no press serial is known. The fullscreen EXIT stays as it
  // was: Esc and the top-edge reveal's exit button both call
  // unsetFullscreen().
  bool setMinimized();
  bool setMaximized(bool maximized);
  bool startWindowMove();
  void setFullscreen();
  void unsetFullscreen();
  // True when the header opt-out was requested AND the
  // compositor has not answered server-side (client-side
  // confirmed, or no answer yet — the request went out before
  // the first commit, so the header is already gone or going).
  // False when no opt-out was requested, the decoration global
  // was missing, or the compositor kept its header.
  bool windowHeaderRemoved() const {
    return noWindowHeader_ && decoration_ != nullptr &&
           decorationMode_ != 2 /* server-side */;
  }
  bool maximized() const { return maximized_; }
  bool appFullscreen() const { return appFullscreen_; }
  // Fired when the compositor's configure changes the maximized or
  // fullscreen flag (a title-bar drag that restores a maximized
  // window, or the compositor's own frame actions), when keyboard
  // focus enters/leaves the window (the active flag), and when the
  // top-edge reveal arms or disarms while fullscreen (the topEdge
  // flag — see kTopEdgeRevealArmY). The host forwards the full
  // 4-tuple to JS, which renders the title bar from it (glyph,
  // fullscreen, dimming, and whether the window controls are
  // revealed). fullscreen_ (the shell's own fullscreen surface) is
  // a different flag: this handler never fires for the shell.
  using WindowStateHandler = std::function<void(bool maximized, bool fullscreen,
                                                bool active, bool topEdge)>;
  void setWindowStateHandler(WindowStateHandler h) {
    windowStateHandler_ = h;
  }
  // Notify JS of the current window state (maximized / fullscreen /
  // active / top-edge reveal). The RnHost side dedupes, so calling
  // this on every pointer motion while fullscreen is cheap and
  // self-healing (a remap that suppressed the configure notify
  // re-syncs on the next motion).
  void notifyWindowState();
  // Top-edge reveal arm/disarm evaluation (S1 fix, 2026-11-30):
  // called from both onPointerMotion and onPointerEnter, after the
  // pointer position is updated. The enter path is required: when
  // the pointer's focus changes, the compositor sends
  // wl_pointer.enter with no motion event, so a motion-only
  // trigger never arms the reveal for a pointer that was over the
  // compositor frame (the QMP tablet's first abs move enters the
  // surface at the target point). No-op unless fullscreen.
  void updateTopEdgeReveal();
  // Preferred output mode (0,0 when no wl_output mode arrived).
  int outputWidth() const { return outputWidth_; }
  int outputHeight() const { return outputHeight_; }

  // Primary-output switch (Genesis `display-primary`, pin
  // 79f20e41): record `name` as the chosen primary and re-home
  // this client's layer surface onto that output — the shell's
  // Background surface and the overlay's Overlay surface are
  // created against an explicit wl_output (not null), so a
  // primary switch recreates the surface on the new output at
  // its size and re-presents. App windows (toplevels) only
  // record the choice: Genesis moves windows itself. False when
  // no bound output carries the name yet (hotplug: the choice is
  // still recorded, and the name event re-homes when it lands).
  bool setPrimaryOutput(const std::string& name);
  std::string primaryOutputName() const { return primaryName_; }

 private:
  // Create the wl_surface for the current width_/height_/title_/
  // appId_/fullscreen_ and collect the initial configure. Used by
  // the constructor and by remap(). The fullscreen shell prefers a
  // layer-shell Background surface (namespace "sevyn-shell") when
  // the compositor offers zwlr_layer_shell_v1, and falls back to a
  // fullscreen xdg_toplevel otherwise; the overlay prefers an
  // Overlay layer surface (namespace "sevyn-ai-overlay") and fails
  // setup without one (no toplevel fallback); a slot component
  // takes a TOP layer surface (namespace "sevyn-slot-<slot>") and
  // likewise fails setup without one; app windows always use the
  // toplevel path.
  void createSurface();

  // Input-region plumbing for setInputRegion (see above): applies
  // `rects` to the current surface, clamping each rect to the
  // surface and dropping zero-area ones. A no-op on an empty list
  // (the region stays as it was) and without a surface/compositor.
  void applyInputRegion(const std::vector<InputRect>& rects);

  // Text clipboard (gap unit 2): bind the seat's data device once
  // both the manager global and the seat exist. A no-op when either
  // is missing or the device already exists.
  void maybeCreateDataDevice();

  // HDMI P4 — bind the primary output: ask the xdg-output manager
  // for one zxdg_output_v1 per bound wl_output (a no-op without a
  // manager), then pick the primary from the records (see
  // selectPrimaryOutput) and point output_/outputWidth_/
  // outputHeight_/outputPreferred_ at it. requestXdgOutputs runs
  // between the constructor's two roundtrips (the manager is bound
  // in the first), selectPrimaryOutput after the second (the name
  // events arrive in it).
  void requestXdgOutputs();
  void selectPrimaryOutput();
  // Recreate the layer surface on the current primary output
  // (see setPrimaryOutput). A no-op without a live layer
  // surface; the painters survive, the last frame re-presents.
  void rehomeLayerSurface();

  void onFrameDone();
  void onBufferRelease(int index);
  void doPresent();
  // Overlay geometry (P9a): apply the current overlay size/anchor/
  // margin to the layer surface — the 360px sidebar strip, or the
  // whole output when overlayFullscreen_. Called by createSurface()
  // and by setOverlayFullscreen(); the compositor's configure that
  // follows resizes the painters. A no-op without a layer surface.
  void applyOverlayGeometry();
  // Slot geometry: apply slot_/dockPosition_'s anchor, size,
  // exclusive zone and keyboard interactivity to the layer
  // surface. Called by createSurface() (construction and the
  // primary-output re-home both go through it). A no-op without
  // a layer surface or outside slot mode.
  void applySlotGeometry();
  // First-frame proof: after the first successful present
  // commit, write $SEVYN_FIRST_FRAME_FILE (any mode, when set)
  // or $SEVYN_SLOT_READY_FILE (slot mode) once
  // ("slot=<slot>\nposition=<pos>\nwidth=<w>\nheight=<h>\n
  // frame=1\n", via a temp file + rename so a reader never sees
  // a partial file). A no-op when neither env var is set, and
  // after the write lands; a failed
  // write is logged once and retried on the next present.
  void writeSlotReadyFile();
  // Overlay hide (P9a): detach the layer surface's buffer and clear
  // its input region (an empty region, not NULL — NULL would restore
  // the whole surface). Called by setOverlayVisible(false) and by
  // the doPresent() gate while hidden.
  void detachOverlay();
  // Genesis (M12): create the GPU presenter on first use (or return
  // false forever once it has failed / been disabled via
  // SEVYN_GENESIS=0). True means the GPU path is live.
  bool ensureGenesis();
  void requestFrame();
  void flushPending();

  // Listener entry points (static so they can be C callbacks).
  static void onRegistryGlobal(void* data, wl_registry* registry,
                               uint32_t name, const char* interface,
                               uint32_t version);
  static void onRegistryGlobalRemove(void* data, wl_registry* registry,
                                     uint32_t name);
  // wl_output events: the mode events carry the output's preferred
  // (native) mode, which sizes the fullscreen shell (M9). Every
  // bound output is tracked (P4), not just the first: the mode
  // events update the record for the output they arrived on.
  static void onOutputGeometry(void* data, wl_output* output, int32_t x,
                               int32_t y, int32_t physicalWidth,
                               int32_t physicalHeight, int32_t subpixel,
                               const char* make, const char* model,
                               int32_t transform);
  static void onOutputMode(void* data, wl_output* output, uint32_t flags,
                           int32_t width, int32_t height, int32_t refresh);
  static void onOutputDone(void* data, wl_output* output);
  static void onOutputScale(void* data, wl_output* output, int32_t factor);
  // xdg-output events (P4): the compositor's per-output name is
  // the primary marker — Genesis names its primary `SEVYN-1`
  // (see output-primary.h). The name/description events update the
  // record for that output; logical position/size are ignored (in
  // mirror mode every output is at (0, 0), so position cannot pick
  // the primary). `done` carries nothing the host needs.
  static void onXdgOutputLogicalPosition(void* data, zxdg_output_v1* xdgOutput,
                                         int32_t x, int32_t y);
  static void onXdgOutputLogicalSize(void* data, zxdg_output_v1* xdgOutput,
                                     int32_t width, int32_t height);
  static void onXdgOutputDone(void* data, zxdg_output_v1* xdgOutput);
  static void onXdgOutputName(void* data, zxdg_output_v1* xdgOutput,
                              const char* name);
  static void onXdgOutputDescription(void* data, zxdg_output_v1* xdgOutput,
                                     const char* description);
  static void onSeatCapabilities(void* data, wl_seat* seat,
                                 uint32_t capabilities);
  static void onSeatName(void* data, wl_seat* seat, const char* name);
  static void onXdgWmBasePing(void* data, xdg_wm_base* base,
                              uint32_t serial);
  static void onXdgSurfaceConfigure(void* data, xdg_surface* surface,
                                    uint32_t serial);
  static void onXdgToplevelConfigure(void* data, xdg_toplevel* toplevel,
                                     int32_t width, int32_t height,
                                     wl_array* states);
  static void onXdgToplevelClose(void* data, xdg_toplevel* toplevel);
  // xdg-decoration configure: the mode the compositor chose for
  // this toplevel. Client-side confirms the header opt-out;
  // server-side means the compositor kept its header despite
  // the request — logged loudly, never silently claimed.
  static void onDecorationConfigure(
      void* data, zxdg_toplevel_decoration_v1* decoration,
      uint32_t mode);
  // Layer-shell surface events (shell only): the configure carries
  // the size the background must paint at — ack it, resize when it
  // differs (the first configure can carry the compositor's fallback
  // size; the corrected one follows the first commit), and flush
  // any pending present. Closed means the compositor killed the
  // background; the shell logs it (it has no close handler).
  static void onLayerSurfaceConfigure(void* data,
                                      zwlr_layer_surface_v1* layerSurface,
                                      uint32_t serial, uint32_t width,
                                      uint32_t height);
  static void onLayerSurfaceClosed(void* data,
                                   zwlr_layer_surface_v1* layerSurface);
  // Session-lock events (lock client only): `locked` confirms the
  // lock; `finished` refuses it (or ends it after `locked`); the
  // lock-surface configure carries the output size — ack it
  // (attaching before the first ack_configure is a fatal protocol
  // error), resize when it differs, and flush any pending present.
  // The surface is created immediately after the lock request,
  // before either event: serializing it on `locked` deadlocks
  // against a compositor that confirms only once a lock frame
  // has presented (the GF65 blackout).
  static void onLockLocked(void* data, ext_session_lock_v1* lock);
  static void onLockFinished(void* data, ext_session_lock_v1* lock);
  static void onLockSurfaceConfigure(
      void* data, ext_session_lock_surface_v1* lockSurface, uint32_t serial,
      uint32_t width, uint32_t height);
  // Bounded wait for the compositor's `locked` / `finished` answer
  // to the lock request (P1's test client waits the same way, 15 s):
  // a compositor that never confirms the lock is a failure, not a
  // hang. Dispatches Wayland events with a poll deadline, like the
  // test client's lock_dispatch_for_ms. True when the compositor
  // answered either way (lockState_.answered()).
  bool waitForLockEvent(int timeoutMs);
  static void onBufferReleaseCb(void* data, wl_buffer* buffer);
  static void onFrameDoneCb(void* data, wl_callback* callback,
                            uint32_t time);
  static void onPointerEnter(void* data, wl_pointer* pointer,
                             uint32_t serial, wl_surface* surface,
                             wl_fixed_t sx, wl_fixed_t sy);
  static void onPointerLeave(void* data, wl_pointer* pointer,
                             uint32_t serial, wl_surface* surface);
  static void onPointerMotion(void* data, wl_pointer* pointer,
                              uint32_t time, wl_fixed_t sx, wl_fixed_t sy);
  static void onPointerButton(void* data, wl_pointer* pointer,
                              uint32_t serial, uint32_t time,
                              uint32_t button, uint32_t state);
  static void onPointerAxis(void* data, wl_pointer* pointer, uint32_t time,
                            uint32_t axis, wl_fixed_t value);
  static void onPointerFrame(void* data, wl_pointer* pointer);
  // Deliver the latest coalesced pointer motion, if one is pending
  // (see motionPending_). Called at the pointer frame, before any
  // button/leave/enter event in the same frame group, and at the
  // end of dispatch() — so a motion is delivered at most once per
  // frame group, with the freshest position, and never after the
  // button it precedes.
  void flushPendingMotion();
  static void onPointerAxisSource(void* data, wl_pointer* pointer,
                                  uint32_t axis_source);
  static void onPointerAxisStop(void* data, wl_pointer* pointer,
                                uint32_t time, uint32_t axis);
  static void onPointerAxisDiscrete(void* data, wl_pointer* pointer,
                                    uint32_t axis, int32_t discrete);
  // Touch (tap support): wl_touch down/motion/up/frame/cancel,
  // fed through touchTranslator_ and re-emitted on the pointer
  // path by emitTouchEvent. The frame event flushes the coalesced
  // motion, exactly as onPointerFrame does for the pointer.
  static void onTouchDown(void* data, wl_touch* touch, uint32_t serial,
                          uint32_t time, wl_surface* surface, int32_t id,
                          wl_fixed_t x, wl_fixed_t y);
  static void onTouchUp(void* data, wl_touch* touch, uint32_t serial,
                        uint32_t time, int32_t id);
  static void onTouchMotion(void* data, wl_touch* touch, uint32_t time,
                            int32_t id, wl_fixed_t x, wl_fixed_t y);
  static void onTouchFrame(void* data, wl_touch* touch);
  static void onTouchCancel(void* data, wl_touch* touch);
  // Deliver one translated touch event on the pointer path:
  // motion coalesces like pointer motion (motionPending_, flushed
  // at the touch frame / before a button or leave / at the
  // dispatch backstop); enter/button/leave first flush any
  // pending motion so they never overtake it. The pointer
  // position and the top-edge reveal track the finger, so a tap
  // at the fullscreen top edge reveals the window controls the
  // way a pointer move there does.
  void emitTouchEvent(const TouchTranslator::Event& ev);
  static void onKeyboardKeymap(void* data, wl_keyboard* keyboard,
                               uint32_t format, int32_t fd, uint32_t size);
  static void onKeyboardEnter(void* data, wl_keyboard* keyboard,
                              uint32_t serial, wl_surface* surface,
                              wl_array* keys);
  static void onKeyboardLeave(void* data, wl_keyboard* keyboard,
                              uint32_t serial, wl_surface* surface);
  static void onKeyboardKey(void* data, wl_keyboard* keyboard,
                            uint32_t serial, uint32_t time, uint32_t key,
                            uint32_t state);
  static void onKeyboardModifiers(void* data, wl_keyboard* keyboard,
                                  uint32_t serial, uint32_t mods_depressed,
                                  uint32_t mods_latched, uint32_t mods_locked,
                                  uint32_t group);
  static void onKeyboardRepeatInfo(void* data, wl_keyboard* keyboard,
                                   int32_t rate, int32_t delay);
  // Text clipboard (gap unit 2, wl_data_device): the source side
  // serves our copy on request; the offer/device side receives the
  // compositor's current selection. Contents are never logged.
  static void onDataSourceTarget(void* data, wl_data_source* source,
                                 const char* mime_type);
  static void onDataSourceSend(void* data, wl_data_source* source,
                               const char* mime_type, int32_t fd);
  static void onDataSourceCancelled(void* data, wl_data_source* source);
  static void onDataSourceDndDropPerformed(void* data,
                                           wl_data_source* source);
  static void onDataSourceDndFinished(void* data, wl_data_source* source);
  static void onDataSourceAction(void* data, wl_data_source* source,
                                 uint32_t dnd_action);
  static void onDataOfferOffer(void* data, wl_data_offer* offer,
                               const char* mime_type);
  static void onDataOfferSourceActions(void* data, wl_data_offer* offer,
                                       uint32_t actions);
  static void onDataOfferAction(void* data, wl_data_offer* offer,
                                uint32_t dnd_action);
  static void onDataDeviceDataOffer(void* data, wl_data_device* device,
                                    wl_data_offer* offer);
  static void onDataDeviceEnter(void* data, wl_data_device* device,
                                uint32_t serial, wl_surface* surface,
                                wl_fixed_t x, wl_fixed_t y,
                                wl_data_offer* offer);
  static void onDataDeviceLeave(void* data, wl_data_device* device);
  static void onDataDeviceMotion(void* data, wl_data_device* device,
                                 uint32_t time, wl_fixed_t x, wl_fixed_t y);
  static void onDataDeviceDrop(void* data, wl_data_device* device);
  static void onDataDeviceSelection(void* data, wl_data_device* device,
                                    wl_data_offer* offer);

  int width_, height_;
  bool fullscreen_;
  // Last input region applied by setInputRegion (empty until the
  // first present): re-applied when the surface is recreated, and
  // compared against so a present that changes nothing re-applies
  // nothing. Only ever non-empty for the shell surface.
  std::vector<InputRect> lastInputRects_;
  std::string title_;
  std::string appId_;
  bool ok_ = false;
  wl_display* display_ = nullptr;
  wl_registry* registry_ = nullptr;
  wl_compositor* compositor_ = nullptr;
  wl_shm* shm_ = nullptr;
  wl_output* output_ = nullptr;
  // HDMI P4 — every bound wl_output, in bind order. output_ above
  // is the SELECTED primary (the one selectPrimaryOutput picked),
  // used for the lock surface and destroyed with the rest here;
  // the shell sizes itself to the primary's mode (outputWidth_ /
  // outputHeight_ below), never to the first global that happened
  // to arrive. registryName_ is the wl_registry global id, so a
  // global-remove can find (and drop) the record it names.
  struct TrackedOutput {
    uint32_t registryName = 0;
    wl_output* output = nullptr;
    zxdg_output_v1* xdgOutput = nullptr;
    OutputInfo info;
  };
  std::vector<TrackedOutput> outputs_;
  zxdg_output_manager_v1* xdgOutputManager_ = nullptr;
  // The explicitly chosen primary output's name (display-primary;
  // empty = the SEVYN-1 convention). Recorded even before the
  // output binds, so a hotplugged chosen primary re-homes the
  // layer surface when its name event lands.
  std::string primaryName_;
  // Preferred output mode from the PRIMARY wl_output (M9
  // fullscreen): 0,0 until a mode event arrives on the primary.
  // The shell sizes its painters to this when known, so the
  // desktop fills the panel at native resolution.
  int outputWidth_ = 0;
  int outputHeight_ = 0;
  // True once a PREFERRED mode event arrived on the primary:
  // preferred always wins over a merely CURRENT mode (they can
  // differ).
  bool outputPreferred_ = false;
  wl_seat* seat_ = nullptr;
  // Text clipboard (gap unit 2): the data-device manager global +
  // this seat's data device, created once both are bound (see
  // maybeCreateDataDevice — registry order is the compositor's
  // choice, so either bind can come first). dataSource_ is our
  // current copy offer (null when nothing copied); dataOffer_ is
  // the compositor's current selection offer (null when the
  // selection is clear); offerMimes_ is its MIME list, collected
  // from the offer events that precede the selection event.
  // clipboard_ is the cache: the last copied text, or the last
  // selection read from another client. lastInputSerial_ is the
  // most recent key/pointer serial — set_selection carries it
  // (Smithay ignores it, but the protocol asks for an input
  // serial, and a future compositor may check it).
  wl_data_device_manager* dataDeviceManager_ = nullptr;
  wl_data_device* dataDevice_ = nullptr;
  wl_data_source* dataSource_ = nullptr;
  wl_data_offer* dataOffer_ = nullptr;
  wl_data_offer* pendingOffer_ = nullptr;
  std::vector<std::string> pendingMimes_;
  std::vector<std::string> offerMimes_;
  TextClipboard clipboard_;
  uint32_t lastInputSerial_ = 0;

  // File drag (gap unit 15): dragSource_ is our in-flight drag
  // offer (null when no drag of ours is active) and dragUris_ is
  // the URI list it serves; dragOffer_ is the in-flight offer from
  // another client's drag hovering this surface (null when no drag
  // hovers us) and dragOfferMimes_ is its MIME list;
  // dragDropPerformed_ records whether the source was told a drop
  // happened (for the dragend report). The offer object dies with
  // the drag on the compositor side — the host never destroys
  // dragOffer_ itself, it only clears the pointer on leave/drop,
  // so a stale pointer is never dereferenced.
  //
  // Text drag (gap unit 16): dragText_ is the text a drag of ours
  // serves (served alongside the URI list from the same source
  // object — a drag offers one MIME or the other, never both at
  // once in practice, but the send handler answers whichever MIME
  // the target asked for); dragAction_ is the action the target
  // chose for a drag of ours ("move" | "copy", empty until the
  // compositor reports it — the source deletes its selection only
  // on "move").
  //
  // Drag icon (PR 7): dragIconSurface_ is the chip surface handed
  // to start_drag (null when the drag has no icon), dragIconBuffer_
  // its SHM buffer, dragIconFd_/dragIconPixels_/dragIconSize_ the
  // mapping that backs it. All die with the drag (finished,
  // cancelled, or the next startFileDrag) — never while the drag
  // is still active.
  wl_surface* dragIconSurface_ = nullptr;
  wl_buffer* dragIconBuffer_ = nullptr;
  int dragIconFd_ = -1;
  void* dragIconPixels_ = nullptr;
  size_t dragIconSize_ = 0;
  wl_surface* createDragIcon(const std::string& label);
  void destroyDragIcon();
  DragHandler dragHandler_;
  wl_data_source* dragSource_ = nullptr;
  std::string dragUris_;
  std::string dragText_;
  std::string dragAction_;
  wl_data_offer* dragOffer_ = nullptr;
  std::vector<std::string> dragOfferMimes_;
  bool dragDropPerformed_ = false;
  // Last drag position (from the enter/motion events): the drop
  // event carries no coordinates, so the drop position is the last
  // motion before it. The pointer position is NOT updated during a
  // drag — the grab consumes the motion — so pointerX_/pointerY_
  // would be stale.
  double dragX_ = 0, dragY_ = 0;
  xdg_wm_base* xdgWmBase_ = nullptr;
  wl_surface* surface_ = nullptr;
  xdg_surface* xdgSurface_ = nullptr;
  xdg_toplevel* xdgToplevel_ = nullptr;
  // Window-header opt-out (--no-window-header): the decoration
  // manager global (null when the compositor does not advertise
  // zxdg_decoration_manager_v1 — the header then stays, logged)
  // and this toplevel's decoration object (created with the
  // toplevel in createSurface, destroyed before it on remap /
  // teardown; a recreated toplevel re-requests client-side).
  bool noWindowHeader_ = false;
  zxdg_decoration_manager_v1* decorationManager_ = nullptr;
  zxdg_toplevel_decoration_v1* decoration_ = nullptr;
  // Last decoration configure mode (1 client-side, 2
  // server-side; 0 = no answer yet). Reset when a new
  // decoration object is created (remap re-requests).
  uint32_t decorationMode_ = 0;
  // Serial of the last pointer-button / touch press: the
  // implicit-grab serial xdg_toplevel_move requires.
  uint32_t lastPressSerial_ = 0;
  // Layer-shell (shell only): the zwlr_layer_shell_v1 global and
  // the Background layer surface, when the compositor offers it.
  // layerMode_ is true while the surface is a layer surface (never
  // for app windows); xdgSurface_/xdgToplevel_ stay null then.
  zwlr_layer_shell_v1* layerShell_ = nullptr;
  zwlr_layer_surface_v1* layerSurface_ = nullptr;
  bool layerMode_ = false;
  // Session lock (P3 lock client only): the ext_session_lock_manager_v1
  // global, the lock object, and its one fullscreen lock surface.
  // lockMode_ is true while the surface is a lock surface (never
  // for the shell or app windows); layerSurface_/xdgSurface_/
  // xdgToplevel_ stay null then. lockState_ tracks how far the
  // lock got (requested -> surface-created -> configured ->
  // locked / finished -> released) and which release request a
  // fatal path may legally send (lock-client-state.h).
  // lockFailed_ marks a lock that never engaged (no manager
  // global, `finished`, confirmation timeout), so the constructor
  // can fail setup instead of running unlocked.
  bool lockMode_ = false;
  ext_session_lock_manager_v1* lockManager_ = nullptr;
  ext_session_lock_v1* lock_ = nullptr;
  ext_session_lock_surface_v1* lockSurface_ = nullptr;
  LockClientState lockState_;
  bool lockFailed_ = false;
  // AI overlay (P9a): the Overlay layer surface the sidebar floats
  // on. overlayMode_ is true while the surface is an Overlay layer
  // surface (never for the shell, lock, or app windows);
  // overlayVisible_ is false until JS shows it (the surface starts
  // hidden and detached — see setOverlayVisible); overlayFullscreen_
  // is the sidebar's Full screen state (whole output vs the 360px
  // strip); overlayFullWidth_/overlayFullHeight_ are the output size
  // the fullscreen geometry uses (the requested size when no output
  // mode arrived). The sidebar strip is kOverlayWidth wide and
  // kOverlayTopMargin below the top edge (the sidebar's own top is
  // the top bar's height — see AiSidebar.tsx AI_SIDEBAR_WIDTH).
  static constexpr int kOverlayWidth = 360;
  static constexpr int kOverlayTopMargin = 32;
  bool overlayMode_ = false;
  bool overlayVisible_ = false;
  bool overlayFullscreen_ = false;
  int overlayFullWidth_ = 0;
  int overlayFullHeight_ = 0;
  // Shell-component slot: slot_ is "" outside slot mode, else
  // the validated slot name; dockPosition_ the validated dock
  // edge (bottom|left|right). slotReadyWritten_ latches once
  // the first-frame ready file lands (writeSlotReadyFile);
  // slotReadyFailLogged_ keeps a failing write to one log line
  // while later presents retry it. The strip sizes are the
  // contract geometry: dock 96px on its edge, top-bar 32px.
  static constexpr int kDockStrip = 96;
  static constexpr int kTopBarStrip = 32;
  std::string slot_;
  std::string dockPosition_ = "bottom";
  bool slotReadyWritten_ = false;
  bool slotReadyFailLogged_ = false;
  // Genesis (M12): the GPU present path. Created lazily on the first
  // present; null means "not attempted yet" (CPU painter in use) and
  // genesisDead_ means "attempted and unavailable — never retry".
  // Declared after surface_ so it is destroyed before the surface
  // (its wl_egl_window hangs off the surface).
  std::unique_ptr<GenesisPresenter> genesis_;
  bool genesisDead_ = false;
  wl_pointer* pointer_ = nullptr;
  wl_keyboard* keyboard_ = nullptr;
  // Touch (tap support): the seat's wl_touch, created when the
  // seat advertises WL_SEAT_CAPABILITY_TOUCH, and the translator
  // that turns its events into pointer events (touch-input.h).
  wl_touch* touch_ = nullptr;
  TouchTranslator touchTranslator_;

  std::unique_ptr<Painter> painters_[2];
  wl_buffer* buffers_[2] = {nullptr, nullptr};
  bool busy_[2] = {false, false};
  int back_ = 0;
  // Index of the most recently committed buffer (-1 if none). A frame
  // callback proves the compositor presented a frame, which always
  // shows the latest committed buffer — so on frame-done the OTHER
  // buffer is off-screen and reusable. This is the release path the
  // client can rely on: Weston does not send wl_buffer.release for
  // these SHM buffers in this guest (verified: zero releases across
  // a whole M2 run while presents stalled), so depending on releases
  // alone freezes the screen after two frames.
  int lastCommitted_ = -1;

  bool havePending_ = false;
  std::vector<DrawOp> pendingOps_;
  uint32_t pendingBg_ = 0;
  // Damage-limited present (2026-12-14): the last frame actually
  // committed, whichever path presented it, so doPresent can diff
  // the next frame against it (damage::compute in
  // genesis-presenter.h). forceFullPresent_ is set whenever the
  // committed-buffer truth breaks — detach, remap, re-home,
  // resize — so an identical-ops present after one of those still
  // commits a full frame instead of being skipped as unchanged.
  // bufferDamage_[i] accumulates the damage a CPU SHM buffer has
  // missed since it was last painted (the buffers alternate, and
  // GPU presents skip them entirely); bufferValid_[i] is false
  // until the buffer has been painted at the current size.
  std::vector<DrawOp> prevPresentedOps_;
  uint32_t prevPresentedBg_ = 0;
  bool hasPrevPresented_ = false;
  bool forceFullPresent_ = true;
  damage::Rect bufferDamage_[2];
  bool bufferValid_[2] = {false, false};
  // Live camera preview: whether the last present held a
  // live-frame op (camera or video), and the frame sequence it was
  // painted with (0 = none yet). maybeRepaintLiveImage() re-presents
  // only when a newer frame has landed.
  bool liveImagePresent_ = false;
  uint64_t liveSeq_ = 0;
  // Live video surfaces: the last sequence seen per SHM name (the
  // camera has its own liveSeq_ above). maybeRepaintLiveImage()
  // re-presents when any video surface advances, same as the camera.
  std::unordered_map<std::string, uint64_t> liveVideoSeqs_;
  // Live map surfaces (Sevyn Maps S4): the last sequence seen per
  // SHM name. maybeRepaintLiveImage() re-presents when any map
  // frame advances (camera move, tile load), same as video. A
  // still map never advances, so it costs one seq read per tick
  // and no repaints.
  std::unordered_map<std::string, uint64_t> liveMapSeqs_;
  // Live web surfaces (Sevyn Browser): the last sequence seen per
  // SHM name. maybeRepaintLiveImage() re-presents when any web
  // frame advances (page damage), same as map. A still page never
  // advances, so it costs one seq read per tick and no repaints.
  std::unordered_map<std::string, uint64_t> liveWebSeqs_;
  // Live game surfaces (engine slice 2): the last sequence seen
  // per SHM name. maybeRepaintLiveImage() re-presents when any
  // game frame advances (sevyn-gamed wgpu frame), same as web.
  std::unordered_map<std::string, uint64_t> liveGameSeqs_;

  bool framePending_ = false;
  // The pending frame callback (owned here so remap() can destroy
  // it: destroying the surface leaves the callback orphaned, and a
  // stale framePending_ would block every later frame request).
  wl_callback* frameCallback_ = nullptr;
  bool configured_ = false;
  // One loud log when a present is gated on !configured_ (black
  // stock apps round 2: the gate returned silently, so a GF65
  // log could not distinguish "JS never presented" from
  // "presented, configure never arrived").
  bool loggedPresentNotConfigured_ = false;

  // Maximized state from the compositor's configure states array
  // (xdg_toplevel state MAXIMIZED). Set only by the configure
  // handler — never assumed from a request (the host initiates no
  // window management after S1; the compositor frame owns it).
  bool maximized_ = false;
  // Fullscreen state of an APP window, from the configure states
  // array (xdg_toplevel state FULLSCREEN). Set only by the configure
  // handler — never assumed from a request. Distinct from
  // fullscreen_ above, which marks the SHELL's own fullscreen
  // surface (an app window is never fullscreen_).
  bool appFullscreen_ = false;
  // Keyboard focus: true while the compositor has given this window
  // keyboard focus (onKeyboardEnter), false on leave. App windows
  // only — the shell's focus never reaches JS. Starts true: a newly
  // launched window is the foreground window, and a Leave dims it;
  // starting false would render every title bar dimmed until the
  // first Enter arrives.
  bool active_ = true;
  // Top-edge reveal (S1, Kevon's ruling 2026-11-30): while an app
  // window is fullscreen, the window controls are hidden until the
  // pointer goes to the top edge — the macOS pattern. The host owns
  // the trigger (it sees every pointer enter and motion); JS only renders the
  // revealed controls. Armed when the pointer is in the top
  // kTopEdgeRevealArmY px, disarmed when it drops below
  // kTopEdgeRevealHideY (the 40px RN title bar + 4px slack, so the
  // pointer can travel from the edge down to the revealed buttons
  // without disarming), on pointer-leave, and on fullscreen exit.
  // Reported to JS through the window-state handler's topEdge flag.
  bool topEdgeReveal_ = false;
  static constexpr double kTopEdgeRevealArmY = 6;
  static constexpr double kTopEdgeRevealHideY = 44;
  // While remap() recreates the surface, the new surface's initial
  // configure carries no states — suppress the state handler there
  // so a maximized window does not flicker to "restored" mid-remap.
  bool suppressWindowState_ = false;
  // While a fullscreen exit is in flight (unsetFullscreen sent,
  // configure not yet processed), presents are deferred (see
  // doPresent). A commit at the OLD size after the request but
  // before the configure poisons the compositor's reposition: Weston
  // applies the maximized position only on the first post-configure
  // commit at the new size, and an old-size commit in between leaves
  // the window at its cascade position at the new size (verified
  // against Weston 13 with a minimal client: an old-size commit
  // 2ms after set_maximized breaks it; a second new-size commit
  // 250ms later is harmless). The button-press release re-render
  // presents exactly such an old-size frame, so the gate has to live
  // here, not in the JS.
  //
  // The same gate covers a recorded-but-unapplied resize (the
  // resize-lag fix, Option A): the configure handlers set it when
  // they record a new size, so no commit lands at the old size
  // while the resize waits for the tick. Cleared by
  // flushPendingResize when the resize runs, or by
  // onXdgToplevelConfigure when the configure carries no new size
  // and no resize is pending.
  bool sizeChangePending_ = false;
  // Restore sizes are the compositor's job now (S1): on unmaximize /
  // unfullscreen the compositor sends the restored size (or a
  // sizeless configure the host honors by keeping its size — the
  // compositor repositions on the ack). No saved-size machinery.
  WindowStateHandler windowStateHandler_;

  // Modifier state (Ctrl / Alt / Super / Shift), tracked by evdev
  // keycode in onKeyboardKey and forwarded with every key event
  // (see KeyHandler). Per-key booleans inside KeyModifiers, so
  // holding both keys of a pair and releasing one still counts as
  // held. The host reads no xkb keymap, so the wl_keyboard
  // modifiers event is not used for this: its bitmask needs the
  // keymap to interpret, and the keymap fd is closed unread.
  KeyModifiers modifiers_;

  // Press-and-hold key repeat (key-repeat.h): armed by
  // onKeyboardKey, timed by the compositor's repeat_info (stored
  // in onKeyboardRepeatInfo — it used to be discarded, so holding
  // Backspace deleted one character), fired through keyHandler_
  // from dispatch() so a repeat is indistinguishable from a
  // physical press downstream (Terminal, TextInputs, Browser).
  KeyRepeat keyRepeat_;

  PointerHandler pointerHandler_;
  TouchHandler touchHandler_;
  // Last known position per raw touch id (wl_touch up/cancel carry
  // no coordinates) + whether the raw path consumed this gesture.
  std::unordered_map<int, std::pair<double, double>> rawTouchPoints_;
  bool rawTouchConsumed_ = false;
  ScrollHandler scrollHandler_;
  KeyHandler keyHandler_;
  FrameHandler frameHandler_;
  CloseHandler closeHandler_;
  SizeHandler sizeHandler_;

  double pointerX_ = 0, pointerY_ = 0;

  // GF65 scroll fix: wheel/trackpad axis events accumulate here
  // between pointer frames and flush as one scroll event in
  // onPointerFrame (Weston groups one gesture's axis events into a
  // frame). axisAccum_ is the wl_fixed value sum (pixels for smooth
  // trackpad scrolling); axisDiscrete_ counts wheel clicks — when a
  // frame has discrete steps, the click count wins over the axis
  // value for that axis, because libinput reports ~10 axis units
  // per click alongside the discrete event and using both would
  // double-scroll.
  double axisAccumX_ = 0, axisAccumY_ = 0;
  int axisDiscreteX_ = 0, axisDiscreteY_ = 0;
  bool axisPending_ = false;
  // Drag-lag fix: motion coalescing. onPointerMotion records only
  // the latest position (pointerX_/pointerY_) and sets this flag;
  // flushPendingMotion() delivers one motion event with that
  // position. Intermediate positions are never delivered — the
  // shell never draws the pointer path, and the drag threshold
  // math still sees the latest position. Same shape as the axis
  // accumulation above (axisPending_ / onPointerFrame).
  bool motionPending_ = false;
  // Resize-lag fix (Option A): configure coalescing. The
  // configure handlers record only the latest target size here;
  // flushPendingResize() (once per main-loop tick, before the
  // tick's present) applies it once with the freshest size.
  // Intermediate sizes are never applied — a resize drag's
  // configure storm costs one re-layout + one present per tick
  // instead of one per configure, inline in dispatch. While a
  // resize is pending, sizeChangePending_ (below) is set, so no
  // commit lands at the old size before the resize runs.
  ResizeCoalescer resizeCoalescer_;
  // One wheel click moves this many pixels. A click is a coarse
  // gesture — the raw ~10 axis units per click would crawl.
  static constexpr double kWheelStepPx = 48;
};

} // namespace sevyn
