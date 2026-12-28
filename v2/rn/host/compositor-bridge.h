// SevynOS v2 Stage 5 — compositor bridge client (see
// compositor-bridge.cc).
//
// The RN host is the ONLY process that talks to the Genesis
// compositor: the Browser app and the `sevyn` CLI go through the
// host's Runtime control socket (runtime-control.h), never to the
// compositor directly. This client speaks bridge v1
// (newline-delimited JSON over
// $XDG_RUNTIME_DIR/sevyn-compositor.sock, ops ping/close/adopt/move/
// resize/release, SO_PEERCRED auth on the compositor side) as
// documented in Genesis compositor/src/runtime_bridge.rs and
// adoption.rs.
//
// One persistent connection, one reader thread: the compositor
// delivers the `chromium_died` event as an unsolicited line on the
// same connection, so a request/response client that only reads
// when it writes would miss it. The reader thread demuxes lines:
// replies (a line carrying `"op": "<op>"`) wake the op that is
// waiting for them; event lines (a line carrying `"event": ...`)
// go straight to the event handler. Ops that never get a reply
// time out after kReplyTimeoutMs and drop the connection, so a
// dead compositor fails an embed fast instead of hanging the
// host's control socket (and the CLI behind it).
//
// No Hermes/JS dependency: the unit test (test-compositor-bridge.cc)
// drives this class against a fake compositor with no host binary.
#pragma once

#include <atomic>
#include <condition_variable>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace sevyn {

// A content rect in Browser-window-local coordinates — the same
// shape the bridge sends in adopt/move/resize (adoption.rs
// ContentRect) and the control socket receives in browser-embed.
struct ContentRect {
  int x = 0;
  int y = 0;
  int w = 0;
  int h = 0;
  bool sameSizeAs(const ContentRect& o) const { return w == o.w && h == o.h; }
  bool operator==(const ContentRect& o) const {
    return x == o.x && y == o.y && w == o.w && h == o.h;
  }
  std::string str() const;
};

class CompositorBridge {
 public:
  // Called (on the reader thread, never holding the inbox lock)
  // for each unsolicited event line, e.g.
  // {"v":1,"event":"chromium_died","session":"runtime:123"}.
  using EventHandler = std::function<void(const std::string& line)>;
  // Called (on the reader thread) when the connection drops: the
  // compositor is gone, so any adoption it recorded is gone with
  // it and the caller must clear its adopted state.
  using DisconnectHandler = std::function<void()>;

  // socketPath: the bridge socket. Empty = defaultSocketPath().
  explicit CompositorBridge(std::string socketPath = "");
  ~CompositorBridge();

  CompositorBridge(const CompositorBridge&) = delete;
  CompositorBridge& operator=(const CompositorBridge&) = delete;

  void setEventHandler(EventHandler h) { eventHandler_ = std::move(h); }
  void setDisconnectHandler(DisconnectHandler h) {
    disconnectHandler_ = std::move(h);
  }

  // The bridge socket path: $SEVYN_COMPOSITOR_SOCK when set (the
  // test affordance — the same env-override shape the CLI uses for
  // its daemon sockets), else
  // $XDG_RUNTIME_DIR/sevyn-compositor.sock, else
  // /run/sevyn-compositor.sock.
  static std::string defaultSocketPath();

  bool connected() const {
    return fd_.load() >= 0;
  }

  // One bridge op each. True on {"ok":true}; false fills `error`
  // with "compositor unavailable" (no socket / connect failed),
  // "compositor timeout" (no reply in time), or the compositor's
  // own error string ("unknown session", "already adopted",
  // "dead chromium pid", "rect outside browser window",
  // "runtime disconnected", "malformed request").
  bool ping(std::string& error);
  bool adopt(const std::string& session, int chromiumPid,
             const ContentRect& rect, std::string& error);
  bool moveAdoption(const std::string& session, const ContentRect& rect,
                    std::string& error);
  bool resizeAdoption(const std::string& session, const ContentRect& rect,
                      std::string& error);
  bool releaseAdoption(const std::string& session, std::string& error);
  // Game-kind adoption (engine completion): sevyn-gamed's
  // direct-swapchain surface into the app window's game-view
  // rect. Pixels only — Genesis keeps input with the host app.
  bool adoptGame(const std::string& session, int daemonPid,
                 const ContentRect& rect, std::string& error);
  bool moveGameAdoption(const std::string& session,
                        const ContentRect& rect, std::string& error);
  bool resizeGameAdoption(const std::string& session,
                          const ContentRect& rect, std::string& error);
  bool releaseGameAdoption(const std::string& session,
                           std::string& error);

  // Menus (M4, Genesis `menu.rs` + design §5.4): one menu per op —
  // the bridge's 4 KB incoming-line cap forces one `menu-set` per
  // top-level menu. `menuJson` / `itemsJson` are the documents the
  // menu JSON writer (menu-json.h) builds. A line that would exceed
  // the cap is refused client-side ("menu exceeds bridge line cap")
  // instead of sent: Genesis drops a connection whose incoming
  // buffer exceeds 4096 bytes, and a dropped connection loses the
  // menus with it. Same true/false + `error` contract as the other
  // ops ("compositor unavailable" / "compositor timeout" / the
  // compositor's own error: "malformed request", "unknown menu").
  bool menuSet(const std::string& session, const std::string& menuJson,
               std::string& error);
  bool menuClear(const std::string& session, std::string& error);
  bool menuOpenById(const std::string& session, const std::string& menuId,
                    int x, int y, std::string& error);
  bool menuOpenInline(const std::string& session,
                      const std::string& itemsJson, int x, int y,
                      std::string& error);
  bool menuClose(const std::string& session, std::string& error);

  // Displays (P5, Genesis `display.rs`): the mode the compositor
  // is in, the extend side, and the per-output mode list. The
  // status op is the only one that needs its reply line (the
  // outputs + modes are in it), so it returns the reply JSON
  // itself; the mode/output ops keep the true/false + `error`
  // contract ("compositor unavailable" / "compositor timeout" /
  // the compositor's own error: "malformed request", "unknown
  // output", "primary output mode is fixed", "no mode at that
  // size"). `mode` is "mirror" / "extend"; `side` is "left" /
  // "right" (extend only, defaults to "right"). The mode/output
  // ops only arm the change — the compositor applies it on its
  // next round (extend applies it; mirror remembers it for
  // extend).
  bool displayStatus(std::string& statusJson, std::string& error);
  bool displayMode(const std::string& mode, const std::string& side,
                   std::string& error);
  bool displayOutput(const std::string& output, int w, int h,
                     std::string& error);

  // Lock (P4, Genesis `idle.rs` + `session_lock.rs`): idleSecs
  // returns the longest idle time across outputs, in seconds (-1
  // when the reply carries no output); lockStatus returns the live
  // locked state. Both return false + `error` ("compositor
  // unavailable" / "compositor timeout" / the compositor's own
  // error) when the bridge op fails — the caller treats that as
  // "unknown", never as idle or unlocked.
  bool idleSecs(long long& secs, std::string& error);
  bool lockStatus(bool& locked, std::string& error);

  // Windows (P6, Genesis `window_ops.rs` + `always_on_top.rs`):
  // the programmatic window ops, addressed by session (the first
  // registry record for it — this host's own window, when the
  // caller passes its own session). The reply carries the window's
  // resulting state, so the caller needs no second roundtrip. Same
  // true/false + `error` contract as the other ops ("compositor
  // unavailable" / "compositor timeout" / the compositor's own
  // error: "malformed request", "unknown window", "window
  // maximized", "adopted surface"). windowResize sets the content
  // size (w / h); a maximized / fullscreen window is refused
  // (restore first).
  bool windowAlwaysOnTop(const std::string& session, bool alwaysOnTop,
                         std::string& error);
  // Text input (gap unit 18, Genesis `window_ops.rs` +
  // `shortcuts.rs`): records whether this window currently has a
  // focused text field, so the compositor's conflict rule forwards
  // Ctrl+arrows to the client (word jump) instead of snapping the
  // window. Same true/false + `error` contract as the other window
  // ops ("compositor unavailable" / "compositor timeout" / the
  // compositor's own error: "malformed request", "unknown window").
  bool textInputActive(const std::string& session, bool active,
                       std::string& error);
  bool windowResize(const std::string& session, int w, int h,
                    std::string& error);
  // Window status / move (off-screen self-heal, Genesis
  // `window_ops.rs`): windowStatus returns the reply JSON itself
  // (the nested "window" object carries the surface location,
  // content size, and minimized/maximized/fullscreen/tiled
  // flags — window-self-heal.h parses it); windowMove moves the
  // window to the surface location (x, y) in global compositor
  // coords and likewise returns the reply (the resulting state).
  // Same true/false + `error` contract as the other window ops
  // ("window maximized" / "window fullscreen" refuse a move;
  // restore first). A move does not raise or focus the window.
  bool windowStatus(const std::string& session, std::string& replyJson,
                    std::string& error);
  bool windowMove(const std::string& session, int x, int y,
                  std::string& replyJson, std::string& error);

  // Workspaces (gap unit 34, Genesis `workspaces.rs`): the dynamic
  // Spaces list and switch. Both return the reply JSON itself (the
  // workspace list + current index are in it, like displayStatus);
  // workspaceSwitch creates workspaces up to `index` (dynamic
  // Spaces — creating is the point). Same true/false + `error`
  // contract ("compositor unavailable" / "compositor timeout" /
  // "malformed request"). Genesis broadcasts no workspace-changed
  // event, so the shell polls workspaceList for its indicator.
  bool workspaceList(std::string& listJson, std::string& error);
  bool workspaceSwitch(int index, std::string& listJson,
                       std::string& error);

  // Genesis shell follow-ups (pin 79f20e41: menus #76, display
  // #78, global-shortcuts #80, lock #81, tiling #83, DnD #84).
  // Same true/false + `error` contract as the ops above; the ops
  // whose reply carries state (tiling, drag, shortcuts) return
  // the reply JSON itself, like displayStatus.
  //
  // Menu appearance: the Shell sends the user's light/dark mode
  // and accent so Genesis-drawn menus match instantly (including
  // an open menu). Either field may be empty (omitted — Genesis
  // keeps its current value); both empty, an unknown mode, or a
  // non-`#RRGGBB` accent is refused client-side as
  // "malformed request" and nothing is sent.
  bool menuAppearance(const std::string& mode, const std::string& accent,
                      std::string& error);
  // Placement policy: where new windows land ("cascade" /
  // "center"). Remembered per-app locations restore regardless.
  bool placementPolicy(const std::string& policy, std::string& error);
  // Backdrop blur: set/replace one named region (output-space
  // rect + radius, clamped by Genesis to 1..64) or remove it.
  // `output` empty = the primary output. A zero-size rect is
  // refused client-side; an unknown output is Genesis's error.
  bool backdropBlur(const std::string& id, const std::string& output, int x,
                    int y, int w, int h, double radius, std::string& error);
  bool backdropBlurClear(const std::string& id, std::string& error);
  // Primary-output switch: Genesis re-homes its primary; the
  // host re-homes its layer surfaces to match (wayland.cc).
  // "unknown output" when the name is not a live output.
  bool displayPrimary(const std::string& output, std::string& error);
  // Lock subscription: the reply carries the current locked
  // state; a `reason:"snapshot"` event follows on the event
  // stream and every later locked/unlocked transition arrives
  // unsolicited. Subscribe once instead of polling lockStatus.
  bool lockSubscribe(bool& locked, std::string& error);
  // Persistent tiling mode: `enabled` < 0 toggles, 0/1 sets;
  // `index` < 0 is the current workspace. The reply carries
  // `tiling` + `current` + the workspace's window states.
  bool tilingMode(int enabled, int index, std::string& replyJson,
                  std::string& error);
  bool tilingState(int index, std::string& replyJson, std::string& error);
  // Server-initiated drag: the caller drags an item OUT of its
  // own surface while its press is held. `items` is
  // (mime, data) pairs (Genesis bounds: 1..8 items, <= 3 KB
  // total); `actions` names copy/move/ask. Genesis owns the
  // payload and reports drag-accepted/-action/-dropped/
  // -cancelled/-finished as unsolicited events. A line over the
  // 4 KB cap is refused client-side, like an oversize menu.
  bool dragStart(const std::vector<std::pair<std::string, std::string>>& items,
                 const std::vector<std::string>& actions,
                 std::string& replyJson, std::string& error);
  bool dragState(std::string& replyJson, std::string& error);
  // App global shortcuts (portal shape): bind replaces the
  // session's set; the reply carries per-shortcut results
  // (bound, or the refusal — system chords are reserved, one
  // owner per trigger). `shortcuts` is (id, description,
  // trigger) triples. List with an empty session lists every
  // binding (the shell's consent surface); unbind with an empty
  // id removes the session's whole set.
  bool globalShortcutsBind(
      const std::string& session,
      const std::vector<std::vector<std::string>>& shortcuts,
      std::string& replyJson, std::string& error);
  bool globalShortcutsList(const std::string& session,
                           std::string& replyJson, std::string& error);
  bool globalShortcutsUnbind(const std::string& session,
                             const std::string& id, std::string& replyJson,
                             std::string& error);

  // Close the connection and stop the reader thread. Idempotent.
  void stop();

 private:
  // The bridge's incoming-line cap (Genesis runtime_bridge.rs):
  // a line longer than this drops the connection. The check counts
  // the trailing newline the client appends.
  static constexpr size_t kMaxBridgeLineBytes = 4096;
  // How long one op waits for its reply before giving up (and
  // dropping the connection). The compositor flushes its reply in
  // the same poll that handles the request, so a healthy round
  // trip is milliseconds; 3 s is a dead compositor, not a slow one.
  static constexpr int kReplyTimeoutMs = 3000;

  // Connect (and start the reader thread on first connect).
  // Returns false when the socket cannot be reached.
  bool ensureConnected();
  // Send one JSON line and wait for the reply line whose "op"
  // matches `op`. False on connect/timeout/write failure, with
  // `error` filled. The caller holds no lock.
  bool sendOp(const std::string& op, const std::string& json,
              std::string& error);
  // Same as `sendOp`, but also returns the reply line itself in
  // `reply` (empty on connect/timeout/write failure). The display
  // status op needs the line — the outputs + modes are in it, not
  // in the ok/error shape `sendOp` reduces to.
  bool sendOpReply(const std::string& op, const std::string& json,
                   std::string& reply, std::string& error);
  // sendOpReply + the ok check the state-carrying ops share:
  // true with the reply line in `replyJson` on {"ok":true};
  // false with the compositor's error otherwise.
  bool replyOp(const std::string& op, const std::string& json,
               std::string& replyJson, std::string& error);
  // Reader thread: split the stream into lines; replies go to the
  // inbox (waking sendOp), events go to the event handler.
  void readLoop();
  // Drop the connection (called with inboxMutex_ held, or from
  // stop()). Wakes any waiting sendOp with an empty reply.
  void dropLocked();

  std::string socketPath_;
  EventHandler eventHandler_;
  DisconnectHandler disconnectHandler_;

  std::atomic<int> fd_{-1};
  std::thread reader_;
  bool readerStarted_ = false;
  bool stopping_ = false;
  std::mutex inboxMutex_;
  std::condition_variable inboxCv_;
  // The reply line for the op currently waiting, if one arrived.
  std::string pendingReply_;
  bool replyReady_ = false;
  // The op the current waiter is waiting for ("" = none).
  std::string waitingOp_;
};

} // namespace sevyn
