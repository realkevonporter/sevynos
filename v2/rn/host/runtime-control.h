// SevynOS v2 Stage 5 — Runtime control socket (see
// runtime-control.cc).
//
// The per-app Unix socket the host listens on
// (/run/sevyn-runtime-<appid>.sock, following the daemon pattern:
// appd/audiod/camd/commsd/statusd all have their own sockets).
// The Browser app and the `sevyn` CLI reach the host through it;
// the host is the ONLY process that issues bridge ops to the
// compositor, so the app and the CLI never talk to the compositor
// directly.
//
// Protocol: one text line per request, one line per reply.
//   browser-embed <chromium-pid> <x> <y> <w> <h>
//       -> "embedded: yes <x>,<y>,<w>x<h>" or "error: <msg>"
//   browser-embedded-status
//       -> "embedded: yes <x>,<y>,<w>x<h>" or "embedded: no"
//   browser-release
//       -> "ok released" or "ok not-embedded"
//
// The adopted state lives here (mutex-guarded): the Runtime is
// the source of truth `browser status` reports. `browser-embed`
// is idempotent: adopt when nothing is adopted, `move` when the
// same size is re-reported (a window move / re-render), `resize`
// when the size changed. A first adoption also sends `resize`
// with the same rect right after `adopt`: Genesis sends no size
// in its initial toplevel configure (xdg_shell.rs new_toplevel
// configures Activated only), so without the resize Chromium
// would keep its launch size and merely be cropped to the rect —
// `resize` is the only bridge op that configures Chromium's
// surface to the content size (adoption.rs resize_adoption).
//
// On `chromium_died` (or a dropped bridge connection) the adopted
// state is cleared, so `browser status` reports `embedded: no`
// and the Browser app empties its content area on its next
// refresh. No Hermes/JS dependency: the unit test
// (test-compositor-bridge.cc) drives this class against a fake
// compositor with no host binary.
//
// Menus (M4, design §6): the same bridge connection carries the
// menu ops (`menu-set` / `menu-clear` / `menu-open` / `menu-close`,
// one menu per op — the bridge's 4 KB line cap) and the menu
// events (`menu-picked` / `menu-dismissed`), plus the broadcast
// `focus-changed` event (M5: the active-app feed — every
// connection receives it, and onBridgeEvent forwards it without
// a session check), the broadcast `minimized-changed` event (gap
// unit 36: the dock's minimized-windows feed, same forwarding),
// and the broadcast `launcher-requested` /
// `lock-requested` events (the C10 global chords, Cmd+Space and
// the lock chords — every connection receives them, and
// onBridgeEvent forwards them without a session check).
// The JS side reaches them through the host's
// `Sevyn.setMenuBar` / `openMenu` / `closeMenu` / `onMenuPick` /
// `onFocusChanged` / `onLauncherRequested` / `onLockRequested`
// functions (sevyn-rn-host.cc), which call the menu methods
// below; picks, dismissals, focus changes, launcher requests,
// and lock requests arrive on the bridge reader thread and are
// handed to the menu event handler the host registered, which
// queues them for the JS thread. The
// connection is the owner: one host process per app, one bridge
// connection each, so Genesis routes the pick back to the process
// that registered the menu.
#pragma once

#include <atomic>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

#include "compositor-bridge.h"

namespace sevyn {

class RuntimeControlServer {
 public:
  // appId: the host's app id ("browser" for the Browser window,
  // "shell" for the shell host). socketPath: the control socket;
  // empty = defaultSocketPath(appId). sessionId: the bridge
  // session, "runtime:<host-pid>". compositorSockPath: the bridge
  // socket; empty = the bridge default (the test passes a fake).
  RuntimeControlServer(std::string appId, std::string socketPath,
                       std::string sessionId,
                       std::string compositorSockPath = "");
  ~RuntimeControlServer();

  RuntimeControlServer(const RuntimeControlServer&) = delete;
  RuntimeControlServer& operator=(const RuntimeControlServer&) = delete;

  // The control socket path: $SEVYN_RUNTIME_SOCK when set (the
  // test affordance — the same env-override shape the CLI uses
  // for its daemon sockets), else
  // $SEVYN_RUNTIME_SOCK_DIR/sevyn-runtime-<appid>.sock, else
  // /run/sevyn-runtime-<appid>.sock.
  static std::string defaultSocketPath(const std::string& appId);

  // Bind + listen and start the accept thread. False when the
  // socket cannot be bound (logged, never fatal to the host: an
  // embed then fails with a clear error instead of the host
  // refusing to start). Idempotent.
  bool start();
  // Stop the accept thread and release any adoption (best effort:
  // the Browser window is going away, so the compositor drops
  // the record with it anyway). Idempotent.
  void stop();
  bool listening() const { return listening_; }

  // Called (on the bridge reader thread, never holding the state
  // lock) for each menu event line the compositor sends for this
  // session — `menu-picked` / `menu-dismissed` (design §5.5) — and
  // for each broadcast `focus-changed` line (M5's active-app feed:
  // no session filter, the line carries the focused session),
  // each broadcast `minimized-changed` line (gap unit 36: no
  // session filter, the line carries the minimized window's
  // session), and
  // each broadcast `launcher-requested` line (the C10 global
  // Cmd+Space chord: no session filter, the line carries no
  // session). The host (sevyn-rn-host.cc) registers a handler
  // that queues the line for the JS thread, the same
  // queue-and-drain pattern as appd's app events.
  using MenuEventHandler = std::function<void(const std::string& line)>;
  void setMenuEventHandler(MenuEventHandler h) {
    std::lock_guard<std::mutex> lk(stateMutex_);
    menuEventHandler_ = std::move(h);
  }

  // Menus (M4, design §6.1): the bridge menu ops, addressed to
  // this host's session. `menuJson` / `itemsJson` are the documents
  // the menu JSON writer (menu-json.h) builds. Same true/false +
  // `error` contract as the bridge (see compositor-bridge.h).
  // Serialised with the embed ops through bridgeMutex_: the bridge
  // client has a single-slot reply waiter, and menu ops arrive on
  // the JS thread while embed ops arrive on the accept thread.
  bool menuSet(const std::string& menuJson, std::string& error);
  bool menuClear(std::string& error);
  bool menuOpenById(const std::string& menuId, int x, int y,
                    std::string& error);
  bool menuOpenInline(const std::string& itemsJson, int x, int y,
                      std::string& error);
  bool menuClose(std::string& error);

  // Game adoption (engine completion): adopt sevyn-gamed's
  // direct-swapchain surface (kind=game) into this host window's
  // game-view rect, move/resize it with the view, release it on
  // stop. Same bridgeMutex_ serialisation as the menu ops.
  bool gameAdopt(int daemonPid, const ContentRect& rect,
                 std::string& error);
  bool gameMove(const ContentRect& rect, bool sizeChanged,
                std::string& error);
  bool gameRelease(std::string& error);

  // Displays (P5, design §6.1): the bridge display ops. The
  // status op returns the reply JSON itself (mode + outputs +
  // modes); the mode/output ops keep the true/false + `error`
  // contract. Serialised with the embed + menu ops through
  // bridgeMutex_ (the bridge client has a single-slot reply
  // waiter, and display ops arrive on the JS thread).
  bool displayStatus(std::string& statusJson, std::string& error);
  bool displayMode(const std::string& mode, const std::string& side,
                   std::string& error);
  bool displayOutput(const std::string& output, int w, int h,
                     std::string& error);

  // Lock (P4): the idle + locked-state queries (see
  // CompositorBridge::idleSecs / lockStatus).
  bool idleSecs(long long& secs, std::string& error);
  bool lockStatus(bool& locked, std::string& error);

  // Windows (P6, Genesis `window_ops.rs` + `always_on_top.rs`):
  // the bridge window ops, addressed to this host's own session.
  // windowAlwaysOnTop sets / clears the C8 always-on-top flag
  // (the window stays above normal windows, below Top layer
  // surfaces, without stealing focus); windowResize sets this
  // window's content size. Same true/false + `error` contract as
  // the display ops, serialised through bridgeMutex_ the same way.
  // The mini player uses both on mount (AOT + its compact size).
  bool windowAlwaysOnTop(bool alwaysOnTop, std::string& error);
  // Text input (gap unit 18): the bridge text-input-active op,
  // addressed to this host's own session. Same true/false +
  // `error` contract as the window ops, serialised through
  // bridgeMutex_ the same way.
  bool textInputActive(bool active, std::string& error);
  bool windowResize(int w, int h, std::string& error);
  // Window status / move (off-screen self-heal): the bridge
  // window-status / window-move ops, addressed to this host's
  // own session. Both return the reply JSON itself (the nested
  // "window" object — window-self-heal.h parses it). Serialised
  // through bridgeMutex_ the same way as the other window ops.
  bool windowStatus(std::string& replyJson, std::string& error);
  bool windowMove(int x, int y, std::string& replyJson,
                  std::string& error);

  // Workspaces (gap unit 34): the bridge workspace ops, for the
  // shell's top-bar indicator. Both return the reply JSON itself
  // (workspace list + current index). Serialised through
  // bridgeMutex_ the same way as the display ops.
  bool workspaceList(std::string& listJson, std::string& error);
  bool workspaceSwitch(int index, std::string& listJson,
                       std::string& error);

  // Genesis shell follow-ups (pin 79f20e41): one bridge op each,
  // serialised through bridgeMutex_ like the ops above. The
  // session-addressed ones (drag is press-bound, shortcuts bind
  // to this host's session) use sessionId_; the shell-wide ones
  // (appearance, placement, blur, primary, tiling) name no
  // session — Genesis applies them compositor-wide. Shortcut
  // list/unbind take an explicit session so the shell's consent
  // surface can list every binding and revoke another app's.
  bool menuAppearance(const std::string& mode, const std::string& accent,
                      std::string& error);
  bool placementPolicy(const std::string& policy, std::string& error);
  bool backdropBlur(const std::string& id, const std::string& output, int x,
                    int y, int w, int h, double radius, std::string& error);
  bool backdropBlurClear(const std::string& id, std::string& error);
  bool displayPrimary(const std::string& output, std::string& error);
  bool lockSubscribe(bool& locked, std::string& error);
  bool tilingMode(int enabled, int index, std::string& replyJson,
                  std::string& error);
  bool tilingState(int index, std::string& replyJson, std::string& error);
  bool dragStart(
      const std::vector<std::pair<std::string, std::string>>& items,
      const std::vector<std::string>& actions, std::string& replyJson,
      std::string& error);
  bool dragState(std::string& replyJson, std::string& error);
  bool globalShortcutsBind(
      const std::vector<std::vector<std::string>>& shortcuts,
      std::string& replyJson, std::string& error);
  bool globalShortcutsList(const std::string& session,
                           std::string& replyJson, std::string& error);
  bool globalShortcutsUnbind(const std::string& session,
                             const std::string& id, std::string& replyJson,
                             std::string& error);
  std::string sessionId() const { return sessionId_; }

  // The current adopted state as one status line ("embedded: yes
  // <x>,<y>,<w>x<h>" / "embedded: no"). Thread-safe.
  std::string embeddedStatus();

 private:
  // Idempotent embed, called with stateMutex_ held by handleLine
  // (the accept thread handles one connection at a time, so ops
  // are serialised and the bridge's single-slot waiter is safe).
  // Fills `reply` with the "embedded: ..." / "error: ..." line.
  void embedLocked(int chromiumPid, const ContentRect& rect,
                   std::string& reply);
  // One adopt attempt, including the configure resize. True when
  // the adoption is live AND Chromium's surface is the rect size.
  bool adoptAndConfigureLocked(int chromiumPid, const ContentRect& rect,
                               std::string& error);
  // Release the live adoption, if any. Best effort; clears the
  // state either way (a failed release leaves a record the
  // compositor drops when the Browser surface goes away).
  void releaseLocked();
  // One control-socket request line -> its reply line.
  std::string handleLine(const std::string& line);
  // Accept thread: one connection at a time, lines until EOF.
  void acceptLoop();
  // Bridge event callback (reader thread): chromium_died clears
  // the adopted state; menu-picked / menu-dismissed, focus-changed,
  // launcher-requested, and lock-requested go to the menu event
  // handler (the host queues them for JS). Bridge disconnect
  // callback: the compositor is gone, so the adoption is gone with
  // it.
  void onBridgeEvent(const std::string& line);
  void onBridgeDisconnected();

  std::string appId_;
  std::string socketPath_;
  std::string sessionId_;
  std::unique_ptr<CompositorBridge> bridge_;
  MenuEventHandler menuEventHandler_;

  // Serialises all bridge ops (embed + menu): the bridge client
  // has a single-slot reply waiter, and menu ops arrive on the JS
  // thread while embed ops arrive on the accept thread. Recursive:
  // embedLocked calls adoptAndConfigureLocked and releaseLocked,
  // which take it again. Lock order is always stateMutex_ (when
  // held) -> bridgeMutex_, never the reverse.
  std::recursive_mutex bridgeMutex_;

  std::atomic<int> listenFd_{-1};
  std::thread acceptThread_;
  std::atomic<bool> stopping_{false};
  bool listening_ = false;

  std::mutex stateMutex_;
  bool embedded_ = false;
  ContentRect rect_;
  int chromiumPid_ = 0;
};

} // namespace sevyn
