// SevynOS v2 — Edge-style native browser (PR 1).
//
// A NATIVE C++ browser app that hosts Chromium directly: one process
// owns the Wayland window, draws its own chrome with the Painter,
// adopts Chromium's surface via CompositorBridge, and drives
// Chromium through the `sevyn browser` CLI (fork/exec). No RN host,
// no Hermes, no Yoga, no Fabric, no WebView, no Runtime control
// socket, no EGL — the CPU Painter path only (the Genesis presenter
// links as its no-EGL stub).
//
// Architecture (see SCOPE.md):
//   Wayland window (800x500 toplevel, "Sevyn Browser").
//   Chrome (Painter): toolbar 44px ABOVE the tab strip 36px, content
//   rect below (0,80,800x392), diagnostic status bar 28px at the
//   bottom. The content rect is computed from this window's own
//   geometry — there is no Yoga rect to measure and no frame to pop
//   out of.
//   Chromium: one --app instance per tab (the CLI's multi-tab
//   model), adopted by session "runtime:<pid>" via the bridge.
//   Adopt state machine mirrors RuntimeControlServer::embedLocked
//   (adopt + resize on first adoption, move/resize when adopted,
//   release + adopt on a new pid, move + resize recovery on
//   "already adopted").
//   Tabs: tabs array + active tab (Browser.tsx model); open-tab =
//   new --app instance, activate = switch + adopt, close = stop
//   instance + activate neighbour (the CLI never auto-activates).
//   Navigation: per-tab history seeded from the Start Page; Back /
//   Forward walk the stack via `browser open`; Reload re-opens the
//   current URL (the CLI's stop + relaunch is the reload).
//   Crash recovery: the bridge's chromium_died event (verified
//   against /proc — a relaunch's old pid dies too, so a stale event
//   must not blank a live tab) -> structured recovery card + Retry.
//
// Chromium pid discovery: /data/chromium.state ("pid=<n>",
// SEVYN_CHROMIUM_STATE override) — the state file the CLI writes on
// every launch/activation, so it always names the ACTIVE instance.
//
// CLI: fork/exec of `sevyn` (SEVYN_BROWSER_CLI override, else
// /usr/local/bin/sevyn, else PATH lookup). The browser never links
// sevyn.c and never re-implements the launch flags, the GPU
// fallback, or the CDP ports.
//
// Log markers (the check + GF65 proof read these off the serial
// log): BROWSER ready / BROWSER tabs N / BROWSER open title=.. url=..
// / BROWSER activate id=.. / BROWSER embedded yes <rect> /
// BROWSER embedded died / BROWSER embed failed <err> / BROWSER quit.
//
// Exit: closing the window (or SIGTERM/SIGINT) quits Chromium
// (`sevyn browser quit`, same as the RN Browser's close path) and
// exits 0.
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <string>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>

#include "compositor-bridge.h"
#include "key-modifiers.h"
#include "sevyn-browser.h"
#include "wayland.h"

namespace sevyn {
namespace {

// The browser's own exit request (SIGTERM/SIGINT, async-signal-safe).
volatile sig_atomic_t g_signalQuit = 0;
void onSignal(int) { g_signalQuit = 1; }

// --- `sevyn` CLI driver ---------------------------------------------
struct CliResult {
  int code = -1;
  std::string out;
};

// Where the CLI lives: SEVYN_BROWSER_CLI (the test affordance —
// the same env-override shape the CLI uses for its daemon paths),
// else /usr/local/bin/sevyn, else a PATH lookup ("sevyn").
std::string cliPath() {
  const char* env = getenv("SEVYN_BROWSER_CLI");
  if (env && *env) return env;
  if (access("/usr/local/bin/sevyn", X_OK) == 0)
    return "/usr/local/bin/sevyn";
  return "sevyn";
}

// Run `sevyn <args...>` synchronously, capturing stdout+stderr.
// Blocking: the CLI's own CDP waits bound it (a few seconds). The
// native CDP client (PR 2) removes the fork/exec round trip.
CliResult runCli(const std::vector<std::string>& args) {
  CliResult r;
  int pipefd[2];
  if (pipe(pipefd) != 0) return r;
  pid_t pid = fork();
  if (pid < 0) {
    close(pipefd[0]);
    close(pipefd[1]);
    return r;
  }
  if (pid == 0) {
    close(pipefd[0]);
    dup2(pipefd[1], STDOUT_FILENO);
    dup2(pipefd[1], STDERR_FILENO);
    close(pipefd[1]);
    std::string path = cliPath();
    std::vector<char*> argv;
    argv.push_back(const_cast<char*>(path.c_str()));
    for (const std::string& a : args)
      argv.push_back(const_cast<char*>(a.c_str()));
    argv.push_back(nullptr);
    execvp(path.c_str(), argv.data());
    _exit(127);
  }
  close(pipefd[1]);
  char buf[4096];
  ssize_t n;
  while ((n = read(pipefd[0], buf, sizeof(buf))) > 0)
    r.out.append(buf, (size_t)n);
  close(pipefd[0]);
  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {
    if (errno != EINTR) break;
  }
  r.code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
  return r;
}

// The Chromium state file (sevyn.c: "pid=<n>\ngpu=<yes|fallback>").
// SEVYN_CHROMIUM_STATE overrides the path (the host-test shape).
std::string chromiumStatePath() {
  const char* env = getenv("SEVYN_CHROMIUM_STATE");
  if (env && *env) return env;
  return "/data/chromium.state";
}

int readStatePid() {
  std::string path = chromiumStatePath();
  FILE* f = fopen(path.c_str(), "r");
  if (!f) return -1;
  char line[128];
  int pid = -1;
  while (fgets(line, sizeof(line), f)) {
    if (strncmp(line, "pid=", 4) == 0) pid = atoi(line + 4);
  }
  fclose(f);
  return pid > 0 ? pid : -1;
}

// True when pid is a live, non-zombie process (/proc is the
// arbiter: kill(pid, 0) still answers for a zombie — sevyn.c's
// browser_pid_gone).
bool pidAlive(int pid) {
  if (pid <= 0) return false;
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/stat", pid);
  FILE* f = fopen(path, "r");
  if (!f) return false;
  char buf[512];
  size_t n = fread(buf, 1, sizeof(buf) - 1, f);
  fclose(f);
  if (n == 0) return false;
  buf[n] = '\0';
  const char* closeParen = strrchr(buf, ')');
  if (!closeParen) return false;
  // After ") " comes the state char.
  return closeParen[2] != 'Z';
}

std::string parseField(const std::string& out, const std::string& key) {
  std::string prefix = key + ": ";
  size_t pos = 0;
  while (pos < out.size()) {
    size_t eol = out.find('\n', pos);
    std::string line = out.substr(
        pos, eol == std::string::npos ? std::string::npos : eol - pos);
    pos = eol == std::string::npos ? out.size() : eol + 1;
    if (line.compare(0, prefix.size(), prefix) == 0)
      return line.substr(prefix.size());
  }
  return "";
}

}  // namespace
}  // namespace sevyn

namespace sevyn {

// The native browser: one process owns the window, the chrome, the
// adopt, and the CDP driving. All bridge ops run on the main thread;
// the bridge's reader thread only sets the died/disconnect flags.
class Browser {
 public:
  Browser(int width, int height, const std::string& initialUrl,
          const std::string& headlessInput = "")
      : width_(width),
        height_(height),
        initialUrl_(initialUrl),
        headlessInput_(headlessInput) {}
  ~Browser() = default;
  Browser(const Browser&) = delete;
  Browser& operator=(const Browser&) = delete;

  // Read mode/accent, create the window + bridge, wire the
  // handlers, take the initial tabs. False when the window never
  // came up (no Wayland display / missing globals).
  bool init();
  // Main loop: dispatch + watchdog + died handling + repaint.
  // Returns when the window closes or a signal arrives.
  void run();
  // Close path: quit Chromium, release the bridge. Called once on
  // exit (the RN Browser's close path: Chromium dies with it).
  void shutdown();

 private:
  // --- Chromium control (CLI driver) -------------------------------
  void refreshTabs();
  void refreshStatus();
  Tab* activeTab();
  const Tab* activeTab() const;
  bool showStartPage() const;
  void navigateTo(const std::string& raw);
  void openTab(const std::string& rawUrl);
  void activateTab(const std::string& id);
  void closeTab(const std::string& id);
  void goBack();
  void goForward();
  void reload();
  bool share();
  // Poll `browser tabs` until the id appears (a "launched:" open
  // is still starting), or the deadline passes.
  bool waitForTab(const std::string& id, int timeoutMs);
  // Poll `browser status` until "running: yes", or the deadline.
  bool waitForCdp(int timeoutMs);

  // --- Adopt (mirrors RuntimeControlServer::embedLocked) -----------
  ContentRect contentRect() const;
  void ensureAdopted();
  void releaseAdoption();
  bool adoptAndConfigure(int chromiumPid, const ContentRect& rect,
                         std::string& error);
  // The bridge's chromium_died event, verified: a relaunch's old
  // pid dies too, so a stale event must not blank a live tab.
  void handleDiedEvent();
  void handleDisconnect();

  // --- Chrome --------------------------------------------------------
  void paint();
  void requestPaint() { dirty_ = true; }
  std::vector<DrawOp> buildOps();
  void paintToolbar(std::vector<DrawOp>& ops, const ChromeLayout& l);
  void paintTabs(std::vector<DrawOp>& ops, const ChromeLayout& l);
  void paintContent(std::vector<DrawOp>& ops, const ChromeLayout& l);
  void paintStartPage(std::vector<DrawOp>& ops, const ChromeLayout& l);
  void paintCrashCard(std::vector<DrawOp>& ops, const ChromeLayout& l);
  void paintStatus(std::vector<DrawOp>& ops, const ChromeLayout& l);
  // The crash card + its Retry button, centred in the content rect
  // (one definition shared by paint and hit-test).
  Rect crashCardRect(const ChromeLayout& l) const;
  Rect crashRetryRect(const ChromeLayout& l) const;
  // Draw helpers: a 1px-bordered card (the host painter has no
  // stroke op — a border is an outer rect in the border colour
  // around an inner rect inset by 1px), centred text, wrapped text.
  void card(std::vector<DrawOp>& ops, const Rect& r, uint32_t fill,
            float radius);
  void text(std::vector<DrawOp>& ops, const std::string& s, float x,
            float y, float w, uint32_t color, float size, bool bold,
            int align = 0, float lineHeight = 0, float tracking = 0);
  std::vector<std::string> wrapText(const std::string& s, float maxW,
                                    float size, bool bold);
  float textW(const std::string& s, float size, bool bold,
              float tracking = 0);
  // Hit-testing: the hovered/pressed control id, or "".
  std::string hitTest(double x, double y, const ChromeLayout& l,
                      const StartPageLayout& sp);
  void click(const std::string& id);
  void setHover(const std::string& id);
  void setAddressFromActive();
  void clampScroll();

  // --- Handlers (Wayland) --------------------------------------------
  void onPointer(const std::string& type, double x, double y,
                 uint32_t button, bool pressed,
                 const KeyModifiers& modifiers);
  void onScroll(double x, double y, double dx, double dy);
  void onKey(uint32_t key, bool pressed, const KeyModifiers& modifiers);
  void onClose();
  void onSize(int w, int h);

  int width_, height_;
  std::string initialUrl_;
  std::string headlessInput_;
  std::unique_ptr<Wayland> wayland_;
  std::unique_ptr<CompositorBridge> bridge_;
  std::string session_;
  BrowserPalette palette_;
  bool dark_ = true;
  std::string accent_ = "violet";

  std::vector<Tab> tabs_;
  std::string activeId_;
  std::vector<Favorite> favorites_;
  bool editing_ = false;

  std::string addressText_;
  bool addressFocused_ = false;
  size_t addressCursor_ = 0;
  bool addressSelectAll_ = false;

  std::string hovered_;
  std::string pressed_;
  double pointerX_ = 0, pointerY_ = 0;
  int scrollOffset_ = 0;
  // The last painted layouts — paint computes them, input reads
  // them, so hit-testing can never drift from what is on screen.
  ChromeLayout lastLayout_;
  StartPageLayout lastStartPage_;
  long long copiedUntilMs_ = 0;

  bool embedded_ = false;
  int adoptedPid_ = -1;
  ContentRect adoptedRect_;
  std::string embedError_;
  CrashState crash_;
  std::string version_;
  std::string gpu_ = "unknown";

  std::atomic<bool> diedFlag_{false};
  std::atomic<bool> bridgeDead_{false};
  bool quitRequested_ = false;
  bool dirty_ = false;
  bool painted_ = false;
  long long lastWatchdogMs_ = 0;
  bool navigating_ = false;

  // Headless input (test affordance, mirroring the host's
  // loadHeadlessInput): a file of timed events the main loop fires
  // through the same handlers live input uses.
  struct HeadlessEvent {
    long long atMs = 0;
    bool isPointer = false;
    bool isScroll = false;
    std::string type;  // "button" | "motion"
    double x = 0, y = 0;
    double dx = 0, dy = 0;
    bool pressed = false;
    uint32_t key = 0;
    bool keyPressed = false;
  };
  std::vector<HeadlessEvent> headlessEvents_;
  size_t headlessIdx_ = 0;
  long long headlessStartMs_ = 0;
  KeyModifiers headlessMods_;
  void loadHeadlessInput(const std::string& path);
  void fireHeadlessDue();
};

Tab* Browser::activeTab() {
  for (Tab& t : tabs_) {
    if (t.id == activeId_) return &t;
  }
  // The local blank tab carries an empty id.
  for (Tab& t : tabs_) {
    if (t.id.empty() && activeId_.empty()) return &t;
  }
  return nullptr;
}

const Tab* Browser::activeTab() const {
  for (const Tab& t : tabs_) {
    if (t.id == activeId_) return &t;
  }
  for (const Tab& t : tabs_) {
    if (t.id.empty() && activeId_.empty()) return &t;
  }
  return nullptr;
}

bool Browser::showStartPage() const {
  const Tab* a = activeTab();
  return a == nullptr || isBlankUrl(a->url);
}

ContentRect Browser::contentRect() const {
  return ContentRect{0, kContentY, width_, height_ - kContentY - kStatusH};
}

void Browser::refreshTabs() {
  CliResult r = runCli({"browser", "tabs"});
  std::vector<TabInfo> fresh;
  if (r.code == 0) fresh = parseTabs(r.out);
  tabs_ = mergeTabLists(std::move(tabs_), fresh, activeId_);
  if (!tabs_.empty() && activeTab() == nullptr)
    activeId_ = tabs_[0].id;
  logLine("BROWSER tabs %d", (int)tabs_.size());
}

void Browser::refreshStatus() {
  CliResult r = runCli({"browser", "status"});
  if (r.code != 0) return;
  std::string v = parseField(r.out, "version");
  if (!v.empty()) version_ = v;
  std::string g = parseField(r.out, "gpu");
  if (!g.empty()) gpu_ = g;
}

bool Browser::waitForTab(const std::string& id, int timeoutMs) {
  long long deadline = nowMs() + timeoutMs;
  while (nowMs() < deadline) {
    CliResult r = runCli({"browser", "tabs"});
    if (r.code == 0) {
      for (const TabInfo& t : parseTabs(r.out)) {
        if (t.id == id) return true;
      }
    }
    usleep(250000);
  }
  return false;
}

bool Browser::waitForCdp(int timeoutMs) {
  long long deadline = nowMs() + timeoutMs;
  while (nowMs() < deadline) {
    CliResult r = runCli({"browser", "status"});
    if (r.code == 0 && parseField(r.out, "running") == "yes")
      return true;
    usleep(250000);
  }
  return false;
}

// --- Adopt -------------------------------------------------------------
bool Browser::adoptAndConfigure(int chromiumPid, const ContentRect& rect,
                                std::string& error) {
  if (!bridge_->adopt(session_, chromiumPid, rect, error)) return false;
  // Genesis sends no size in its initial toplevel configure, so
  // adopt alone leaves Chromium at its launch size, cropped to the
  // rect. resize is the only op that configures the surface to the
  // content size. A failed configure leaves a half-live adoption,
  // so release it instead of claiming an embedded rect Chromium
  // never sized to (RuntimeControlServer::adoptAndConfigureLocked).
  if (!bridge_->resizeAdoption(session_, rect, error)) {
    std::string releaseError;
    bridge_->releaseAdoption(session_, releaseError);
    return false;
  }
  return true;
}

void Browser::releaseAdoption() {
  if (!embedded_) return;
  std::string error;
  if (!bridge_->releaseAdoption(session_, error))
    logLine("BROWSER release failed: %s", error.c_str());
  embedded_ = false;
  adoptedPid_ = -1;
  logLine("BROWSER embedded no");
}

void Browser::ensureAdopted() {
  if (showStartPage()) {
    releaseAdoption();
    return;
  }
  ContentRect rect = contentRect();
  if (rect.w <= 0 || rect.h <= 0) return;
  int pid = readStatePid();
  if (pid <= 0 || !pidAlive(pid)) {
    embedded_ = false;
    adoptedPid_ = -1;
    embedError_ = "Chromium is not running";
    return;
  }
  if (embedded_) {
    if (pid == adoptedPid_) {
      std::string error;
      bool ok = rect.sameSizeAs(adoptedRect_)
                     ? bridge_->moveAdoption(session_, rect, error)
                     : bridge_->resizeAdoption(session_, rect, error);
      if (ok) {
        adoptedRect_ = rect;
        logLine("BROWSER embedded yes %s", rect.str().c_str());
        return;
      }
      // The compositor lost the adoption (or the window was
      // recreated under it): clear and re-adopt below.
      logLine("BROWSER embed %s failed, re-adopting: %s",
              rect.sameSizeAs(adoptedRect_) ? "move" : "resize",
              error.c_str());
      embedded_ = false;
    } else {
      // Chromium relaunched under a new pid: the old adoption
      // references a dead pid. Release it, then adopt fresh.
      releaseAdoption();
    }
  }
  std::string error;
  if (!adoptAndConfigure(pid, rect, error)) {
    if (error == "already adopted") {
      // The compositor still holds an adoption for this session
      // (e.g. the host restarted and the old record survived):
      // adopt refuses, but move/resize address the live record.
      std::string moveError;
      if (bridge_->moveAdoption(session_, rect, moveError) &&
          bridge_->resizeAdoption(session_, rect, error)) {
        embedded_ = true;
        adoptedRect_ = rect;
        adoptedPid_ = pid;
        crash_.clear();
        embedError_.clear();
        logLine("BROWSER embedded yes %s (recovered already-adopted)",
                rect.str().c_str());
        return;
      }
      error = moveError.empty() ? error : moveError;
    }
    logLine("BROWSER embed failed: %s", error.c_str());
    embedError_ = error;
    return;
  }
  embedded_ = true;
  adoptedRect_ = rect;
  adoptedPid_ = pid;
  crash_.clear();
  embedError_.clear();
  logLine("BROWSER embedded yes %s", rect.str().c_str());
}

void Browser::handleDiedEvent() {
  // A relaunch's old pid dies too: only crash when the ADOPTED pid
  // is gone (or nothing was adopted and Chromium is down).
  if (adoptedPid_ > 0 && pidAlive(adoptedPid_)) return;
  CliResult r = runCli({"browser", "status"});
  if (r.code == 0 && parseField(r.out, "running") == "yes") return;
  const Tab* a = activeTab();
  std::string url = a ? a->url : "";
  crash_.set(url);
  embedded_ = false;
  adoptedPid_ = -1;
  logLine("BROWSER embedded died");
  requestPaint();
}

void Browser::handleDisconnect() {
  // The compositor is gone: any adoption it recorded is gone with
  // it. The chrome keeps painting; the next ensureAdopted fails
  // fast with "compositor unavailable" instead of hanging.
  embedded_ = false;
  adoptedPid_ = -1;
  embedError_ = "compositor unavailable";
  logLine("BROWSER bridge disconnected");
  requestPaint();
}

// --- Navigation + tabs ---------------------------------------------------
void Browser::navigateTo(const std::string& raw) {
  std::string url = normalizeUrl(raw);
  if (url.empty()) return;
  Tab* active = activeTab();
  if (!active) {
    openTab(url);
    return;
  }
  crash_.clear();
  embedError_.clear();
  active->navigate(url);
  addressFocused_ = false;
  navigating_ = true;
  CliResult r = runCli({"browser", "open", url});
  navigating_ = false;
  if (r.code != 0) {
    logLine("BROWSER open failed %s", url.c_str());
    embedError_ = "could not open " + url;
    requestPaint();
    return;
  }
  TabInfo opened;
  bool haveOpened = parseTabLine(r.out, opened);
  refreshTabs();
  if (haveOpened) {
    // The open settled a tab id: make it active (the merge keeps
    // the local tab's history when the ids line up).
    for (Tab& t : tabs_) {
      if (t.id == opened.id) {
        activeId_ = t.id;
        t.title = opened.title;
        t.url = opened.url;
        break;
      }
    }
  }
  const Tab* a = activeTab();
  if (a && !a->id.empty() && !waitForTab(a->id, 10000)) {
    logLine("BROWSER open: tab %s never settled", a->id.c_str());
  }
  if (!waitForCdp(10000)) {
    embedError_ = "Chromium did not answer";
    requestPaint();
    return;
  }
  refreshTabs();
  refreshStatus();
  ensureAdopted();
  setAddressFromActive();
  const Tab* settled = activeTab();
  if (settled) {
    logLine("BROWSER open title=%s url=%s", settled->title.c_str(),
            settled->url.c_str());
  }
  requestPaint();
}

void Browser::openTab(const std::string& rawUrl) {
  std::string url = normalizeUrl(rawUrl);
  if (url.empty()) url = "about:blank";
  crash_.clear();
  // The ids before the open, to spot the new tab when the open
  // only prints "launched:" (still starting, no "tab:" line).
  std::vector<TabInfo> before;
  {
    CliResult t = runCli({"browser", "tabs"});
    if (t.code == 0) before = parseTabs(t.out);
  }
  CliResult r = runCli({"browser", "open-tab", url});
  if (r.code != 0) {
    logLine("BROWSER open-tab failed %s", url.c_str());
    embedError_ = "could not open a new tab";
    requestPaint();
    return;
  }
  TabInfo opened;
  std::string newId;
  if (parseTabLine(r.out, opened)) {
    newId = opened.id;
  } else {
    refreshTabs();
    for (const Tab& t : tabs_) {
      bool seen = false;
      for (const TabInfo& b : before) {
        if (b.id == t.id) seen = true;
      }
      if (!seen && !t.id.empty()) newId = t.id;
    }
  }
  refreshTabs();
  if (!newId.empty()) {
    activeId_ = newId;
    const Tab* a = activeTab();
    if (a && !a->id.empty()) waitForTab(a->id, 10000);
  }
  if (showStartPage()) {
    releaseAdoption();
  } else {
    waitForCdp(10000);
    ensureAdopted();
  }
  setAddressFromActive();
  const Tab* settled = activeTab();
  if (settled && !isBlankUrl(settled->url)) {
    logLine("BROWSER open title=%s url=%s", settled->title.c_str(),
            settled->url.c_str());
  }
  logLine("BROWSER tabs %d", (int)tabs_.size());
  requestPaint();
}

void Browser::activateTab(const std::string& id) {
  if (id.empty() || id == activeId_) return;
  crash_.clear();
  CliResult r = runCli({"browser", "activate", id});
  if (r.code != 0) {
    logLine("BROWSER activate failed %s", id.c_str());
    embedError_ = "could not activate tab";
    requestPaint();
    return;
  }
  activeId_ = id;
  refreshTabs();
  setAddressFromActive();
  if (showStartPage()) {
    releaseAdoption();
  } else {
    waitForCdp(5000);
    ensureAdopted();
  }
  logLine("BROWSER activate id=%s", id.c_str());
  requestPaint();
}

void Browser::closeTab(const std::string& id) {
  size_t idx = tabs_.size();
  for (size_t i = 0; i < tabs_.size(); ++i) {
    if (tabs_[i].id == id || (id.empty() && tabs_[i].id.empty())) {
      idx = i;
      break;
    }
  }
  if (idx == tabs_.size()) return;
  bool wasActive = (tabs_[idx].id == activeId_) ||
                   (tabs_[idx].id.empty() && activeId_.empty());
  // The neighbour: the tab that followed, else the previous
  // (the CLI never auto-activates — the app picks the next tab).
  std::string neighbour;
  if (wasActive) {
    if (idx + 1 < tabs_.size())
      neighbour = tabs_[idx + 1].id;
    else if (idx > 0)
      neighbour = tabs_[idx - 1].id;
  }
  if (!tabs_[idx].id.empty()) {
    CliResult r = runCli({"browser", "close", tabs_[idx].id});
    if (r.code != 0)
      logLine("BROWSER close failed %s", tabs_[idx].id.c_str());
  }
  tabs_.erase(tabs_.begin() + (long)idx);
  if (wasActive) {
    if (!neighbour.empty()) {
      activeId_ = neighbour;
      refreshTabs();
      setAddressFromActive();
      if (showStartPage())
        releaseAdoption();
      else
        ensureAdopted();
    } else {
      // No tabs left: a fresh local blank tab (Start Page), the
      // same state as launch with no Chromium running.
      activeId_.clear();
      tabs_.push_back(Tab());
      releaseAdoption();
      setAddressFromActive();
    }
  }
  logLine("BROWSER tabs %d", (int)tabs_.size());
  requestPaint();
}

void Browser::goBack() {
  Tab* a = activeTab();
  if (!a || !a->canGoBack()) return;
  std::string url;
  a->goBack(url);
  crash_.clear();
  navigating_ = true;
  CliResult r = runCli({"browser", "open", url});
  navigating_ = false;
  if (r.code != 0) {
    logLine("BROWSER back failed %s", url.c_str());
    return;
  }
  refreshTabs();
  setAddressFromActive();
  if (showStartPage())
    releaseAdoption();
  else
    ensureAdopted();
  const Tab* settled = activeTab();
  if (settled) {
    logLine("BROWSER open title=%s url=%s", settled->title.c_str(),
            settled->url.c_str());
  }
  requestPaint();
}

void Browser::goForward() {
  Tab* a = activeTab();
  if (!a || !a->canGoForward()) return;
  std::string url;
  a->goForward(url);
  crash_.clear();
  navigating_ = true;
  CliResult r = runCli({"browser", "open", url});
  navigating_ = false;
  if (r.code != 0) {
    logLine("BROWSER forward failed %s", url.c_str());
    return;
  }
  refreshTabs();
  setAddressFromActive();
  if (showStartPage())
    releaseAdoption();
  else
    ensureAdopted();
  const Tab* settled = activeTab();
  if (settled) {
    logLine("BROWSER open title=%s url=%s", settled->title.c_str(),
            settled->url.c_str());
  }
  requestPaint();
}

void Browser::reload() {
  Tab* a = activeTab();
  if (!a || showStartPage()) return;
  crash_.clear();
  navigating_ = true;
  CliResult r = runCli({"browser", "open", a->url});
  navigating_ = false;
  if (r.code != 0) {
    logLine("BROWSER reload failed %s", a->url.c_str());
    return;
  }
  refreshTabs();
  ensureAdopted();
  requestPaint();
}

bool Browser::share() {
  const Tab* a = activeTab();
  if (!a || isBlankUrl(a->url)) return false;
  // Safari's share sheet does not exist yet: copy the current URL
  // to the clipboard (Browser.tsx share()).
  if (!wayland_->setClipboardText(a->url)) {
    logLine("BROWSER share: clipboard unavailable");
    return false;
  }
  copiedUntilMs_ = nowMs() + 1500;
  logLine("BROWSER share copied %s", a->url.c_str());
  return true;
}

}  // namespace sevyn

namespace sevyn {

// --- Chrome painting ---------------------------------------------------
// The crash card + its Retry button, centred in the content rect.
Rect Browser::crashCardRect(const ChromeLayout& l) const {
  return {l.content.x + (l.content.w - 440) / 2,
          l.content.y + (l.content.h - 200) / 2, 440, 200};
}

Rect Browser::crashRetryRect(const ChromeLayout& l) const {
  Rect card = crashCardRect(l);
  return {card.x + (card.w - 96) / 2, card.y + card.h - 16 - 36, 96, 36};
}
void Browser::card(std::vector<DrawOp>& ops, const Rect& r, uint32_t fill,
                   float radius) {
  DrawOp border;
  border.kind = DrawOp::Kind::Rect;
  border.x = (float)r.x;
  border.y = (float)r.y;
  border.w = (float)r.w;
  border.h = (float)r.h;
  border.color = palette_.border;
  border.radius = radius + 1;
  ops.push_back(border);
  DrawOp inner;
  inner.kind = DrawOp::Kind::Rect;
  inner.x = (float)(r.x + 1);
  inner.y = (float)(r.y + 1);
  inner.w = (float)(r.w - 2);
  inner.h = (float)(r.h - 2);
  inner.color = fill;
  inner.radius = radius;
  ops.push_back(inner);
}

void Browser::text(std::vector<DrawOp>& ops, const std::string& s, float x,
                   float y, float w, uint32_t color, float size, bool bold,
                   int align, float lineHeight, float tracking) {
  if (s.empty()) return;
  DrawOp op;
  op.kind = DrawOp::Kind::Text;
  op.x = x;
  op.y = y;
  op.w = w;
  op.text = s;
  op.color = color;
  op.fontSize = size;
  op.fontBold = bold;
  op.lineHeight = lineHeight > 0 ? lineHeight : size * 1.25f;
  op.letterSpacing = tracking;
  op.align = align;
  ops.push_back(op);
}

float Browser::textW(const std::string& s, float size, bool bold,
                     float tracking) {
  return wayland_->painter().measureTextWidth(s, size, bold, tracking);
}

std::vector<std::string> Browser::wrapText(const std::string& s, float maxW,
                                           float size, bool bold) {
  std::vector<std::string> lines;
  std::string cur;
  size_t pos = 0;
  while (pos < s.size()) {
    size_t sp = s.find(' ', pos);
    std::string word =
        s.substr(pos, sp == std::string::npos ? std::string::npos : sp - pos);
    std::string next = cur.empty() ? word : cur + " " + word;
    if (!cur.empty() && textW(next, size, bold) > maxW) {
      lines.push_back(cur);
      cur = word;
    } else {
      cur = next;
    }
    pos = sp == std::string::npos ? s.size() : sp + 1;
  }
  if (!cur.empty()) lines.push_back(cur);
  if (lines.empty()) lines.push_back("");
  return lines;
}

void Browser::paint() {
  if (!wayland_ || !wayland_->ok()) return;
  std::vector<DrawOp> ops = buildOps();
  wayland_->present(ops, palette_.page);
  dirty_ = false;
  if (!painted_) {
    painted_ = true;
    logLine("BROWSER chrome painted %dx%d", width_, height_);
  }
}

std::vector<DrawOp> Browser::buildOps() {
  std::vector<DrawOp> ops;
  auto measure = [this](const std::string& s, float size, bool bold) {
    return textW(s, size, bold);
  };
  ChromeLayout l = layoutChrome(width_, height_, tabs_, measure);
  lastLayout_ = l;
  // Chrome surface: toolbar + tab strip on the toolbar tier, with
  // the 1px border under the strip (3-tier elevation: page ->
  // toolbar surface -> field).
  DrawOp chrome;
  chrome.kind = DrawOp::Kind::Rect;
  chrome.x = 0;
  chrome.y = 0;
  chrome.w = (float)width_;
  chrome.h = (float)kContentY;
  chrome.color = palette_.toolbar;
  ops.push_back(chrome);
  DrawOp chromeBorder;
  chromeBorder.kind = DrawOp::Kind::Rect;
  chromeBorder.x = 0;
  chromeBorder.y = (float)(kContentY - 1);
  chromeBorder.w = (float)width_;
  chromeBorder.h = 1;
  chromeBorder.color = palette_.border;
  ops.push_back(chromeBorder);
  paintToolbar(ops, l);
  paintTabs(ops, l);
  paintContent(ops, l);
  paintStatus(ops, l);
  return ops;
}

void Browser::paintToolbar(std::vector<DrawOp>& ops,
                           const ChromeLayout& l) {
  const Tab* a = activeTab();
  bool canBack = a && a->canGoBack();
  bool canFwd = a && a->canGoForward();
  bool canReload = a && !showStartPage();
  struct Btn {
    const char* id;
    Rect r;
    const char* glyph;
    bool enabled;
  };
  const Btn btns[] = {
      {"back", l.backBtn, "\xE2\x80\xB9", canBack},       // U+2039
      {"fwd", l.fwdBtn, "\xE2\x80\xBA", canFwd},          // U+203A
      {"reload", l.reloadBtn, "\xE2\x86\xBB", canReload},  // U+21BB
  };
  for (const Btn& b : btns) {
    if (hovered_ == b.id || pressed_ == b.id) {
      DrawOp hover;
      hover.kind = DrawOp::Kind::Rect;
      hover.x = (float)b.r.x;
      hover.y = (float)b.r.y;
      hover.w = (float)b.r.w;
      hover.h = (float)b.r.h;
      hover.color = palette_.hover;
      hover.radius = 6;
      ops.push_back(hover);
    }
    text(ops, b.glyph, (float)b.r.x, (float)(b.r.y + 6), (float)b.r.w,
         b.enabled ? palette_.textPrimary : palette_.textMuted, 13, true,
         1);
  }
  // Address pill: field fill + 1px border (radius 14), lock icon
  // for https/file, text clipped to the pill.
  card(ops, l.addressPill, palette_.field, 13);
  DrawOp clip;
  clip.kind = DrawOp::Kind::PushClip;
  clip.x = (float)(l.addressPill.x + 2);
  clip.y = (float)(l.addressPill.y + 2);
  clip.w = (float)(l.addressPill.w - 4);
  clip.h = (float)(l.addressPill.h - 4);
  ops.push_back(clip);
  float tx = (float)(l.addressPill.x + 12);
  bool showLock = a && !isBlankUrl(a->url) &&
                  (a->url.compare(0, 8, "https://") == 0 ||
                   a->url.compare(0, 7, "file://") == 0);
  if (showLock) {
    // A lock drawn from rects (the painter has no stroke op):
    // shackle + body + keyhole.
    float cy = (float)(l.addressPill.y + l.addressPill.h / 2);
    uint32_t lc = palette_.textSecondary;
    DrawOp sh;
    sh.kind = DrawOp::Kind::Rect;
    sh.color = lc;
    sh.x = tx;
    sh.y = cy - 8;
    sh.w = 2;
    sh.h = 6;
    ops.push_back(sh);
    sh.x = tx + 8;
    ops.push_back(sh);
    sh.x = tx;
    sh.y = cy - 8;
    sh.w = 10;
    sh.h = 2;
    ops.push_back(sh);
    DrawOp body;
    body.kind = DrawOp::Kind::Rect;
    body.x = tx - 1;
    body.y = cy - 2;
    body.w = 12;
    body.h = 9;
    body.color = lc;
    body.radius = 2;
    ops.push_back(body);
    DrawOp hole;
    hole.kind = DrawOp::Kind::Rect;
    hole.x = tx + 4;
    hole.y = cy + 1;
    hole.w = 2;
    hole.h = 2;
    hole.color = palette_.field;
    ops.push_back(hole);
    tx += 20;
  }
  std::string shown = addressText_;
  uint32_t tcolor = palette_.textPrimary;
  if (shown.empty() && !addressFocused_) {
    shown = "Search or enter address";
    tcolor = palette_.textMuted;
  }
  text(ops, shown, tx, (float)(l.addressPill.y + 6),
       (float)(l.addressPill.x + l.addressPill.w - 8 - (int)tx), tcolor,
       13, false);
  if (addressFocused_) {
    // Steady cursor at the edit point.
    std::string before = addressText_.substr(0, addressCursor_);
    float cx = tx + textW(before, 13, false);
    DrawOp cur;
    cur.kind = DrawOp::Kind::Rect;
    cur.x = cx;
    cur.y = (float)(l.addressPill.y + 6);
    cur.w = 2;
    cur.h = 16;
    cur.color = palette_.textPrimary;
    ops.push_back(cur);
  }
  DrawOp pop;
  pop.kind = DrawOp::Kind::PopClip;
  ops.push_back(pop);
  // Share + New tab (toolbar's "+").
  struct RBtn {
    const char* id;
    Rect r;
    const char* glyph;
    bool enabled;
  };
  const RBtn rbtns[] = {
      {"share", l.shareBtn, "\xE2\x86\x97", a && !isBlankUrl(a->url)},
      {"newtab", l.newTabBtn, "+", true},
  };
  for (const RBtn& b : rbtns) {
    if (hovered_ == b.id || pressed_ == b.id) {
      DrawOp hover;
      hover.kind = DrawOp::Kind::Rect;
      hover.x = (float)b.r.x;
      hover.y = (float)b.r.y;
      hover.w = (float)b.r.w;
      hover.h = (float)b.r.h;
      hover.color = palette_.hover;
      hover.radius = 6;
      ops.push_back(hover);
    }
    text(ops, b.glyph, (float)b.r.x, (float)(b.r.y + 6), (float)b.r.w,
         b.enabled ? palette_.textPrimary : palette_.textMuted, 13, true,
         1);
  }
}

void Browser::paintTabs(std::vector<DrawOp>& ops, const ChromeLayout& l) {
  for (size_t i = 0; i < tabs_.size(); ++i) {
    const Tab& t = tabs_[i];
    const Rect& r = l.tabs[i];
    bool active = (t.id == activeId_) ||
                  (t.id.empty() && activeId_.empty());
    std::string id = "tab:" + t.id;
    if (active) {
      card(ops, r, palette_.field, 7);
    } else if (hovered_ == id || pressed_ == id) {
      DrawOp hover;
      hover.kind = DrawOp::Kind::Rect;
      hover.x = (float)r.x;
      hover.y = (float)r.y;
      hover.w = (float)r.w;
      hover.h = (float)r.h;
      hover.color = palette_.hover;
      hover.radius = 8;
      ops.push_back(hover);
    }
    // Favicon dot (14px, radius 4).
    DrawOp dot;
    dot.kind = DrawOp::Kind::Rect;
    dot.x = (float)(r.x + 8);
    dot.y = (float)(r.y + 7);
    dot.w = 14;
    dot.h = 14;
    dot.color = faviconColorFor(t.url, palette_.accentText);
    dot.radius = 4;
    ops.push_back(dot);
    // Title, clipped to the tab (the close box takes the right 24px).
    DrawOp clip;
    clip.kind = DrawOp::Kind::PushClip;
    clip.x = (float)(r.x + 26);
    clip.y = (float)r.y;
    clip.w = (float)(r.w - 26 - 24);
    clip.h = (float)r.h;
    ops.push_back(clip);
    text(ops, shortTitle(t.title), (float)(r.x + 26),
         (float)(r.y + 6), (float)(r.w - 50),
         active ? palette_.textPrimary : palette_.textSecondary, 13,
         active);
    DrawOp pop;
    pop.kind = DrawOp::Kind::PopClip;
    ops.push_back(pop);
    // Close box (20x20 right of the title).
    const Rect& c = l.tabClose[i];
    std::string cid = "tabclose:" + t.id;
    if (hovered_ == cid || pressed_ == cid) {
      DrawOp hover;
      hover.kind = DrawOp::Kind::Rect;
      hover.x = (float)c.x;
      hover.y = (float)c.y;
      hover.w = (float)c.w;
      hover.h = (float)c.h;
      hover.color = palette_.hover;
      hover.radius = 4;
      ops.push_back(hover);
    }
    text(ops, "\xC3\x97", (float)c.x, (float)(c.y + 2), (float)c.w,  // U+00D7
         palette_.textSecondary, 13, true, 1);
  }
  // "+" at the end of the strip.
  if (hovered_ == "plus" || pressed_ == "plus") {
    DrawOp hover;
    hover.kind = DrawOp::Kind::Rect;
    hover.x = (float)l.tabPlus.x;
    hover.y = (float)l.tabPlus.y;
    hover.w = (float)l.tabPlus.w;
    hover.h = (float)l.tabPlus.h;
    hover.color = palette_.hover;
    hover.radius = 6;
    ops.push_back(hover);
  }
  text(ops, "+", (float)l.tabPlus.x, (float)(l.tabPlus.y + 6),
       (float)l.tabPlus.w, palette_.textPrimary, 13, true, 1);
}

void Browser::paintContent(std::vector<DrawOp>& ops,
                           const ChromeLayout& l) {
  if (crash_.crashed) {
    paintCrashCard(ops, l);
    return;
  }
  if (showStartPage()) {
    paintStartPage(ops, l);
    return;
  }
  if (!embedded_) {
    // A real page should be showing but nothing is adopted: say
    // so in the content area instead of a blank rect.
    std::string msg = embedError_.empty()
                          ? "Chromium isn't running"
                          : embedError_;
    text(ops, msg, (float)l.content.x, (float)(l.content.y + 120),
         (float)l.content.w, palette_.textSecondary, 13, true, 1);
    text(ops, "Open a page from the Start Page or the address bar.",
         (float)l.content.x, (float)(l.content.y + 142),
         (float)l.content.w, palette_.textMuted, 13, false, 1);
  }
  // Embedded: Chromium paints the content rect itself.
}

void Browser::paintCrashCard(std::vector<DrawOp>& ops,
                             const ChromeLayout& l) {
  Rect r = crashCardRect(l);
  card(ops, r, palette_.card, 11);
  // "!" in an accent circle.
  float cx = (float)(r.x + r.w / 2);
  DrawOp circle;
  circle.kind = DrawOp::Kind::Rect;
  circle.x = cx - 24;
  circle.y = (float)(r.y + 20);
  circle.w = 48;
  circle.h = 48;
  circle.color = palette_.accentText;
  circle.radius = 24;
  ops.push_back(circle);
  text(ops, "!", cx - 24, (float)(r.y + 28), 48, 0xffffffff, 22, true, 1);
  text(ops, "Chromium closed unexpectedly", (float)r.x,
       (float)(r.y + 84), (float)r.w, palette_.textPrimary, 13, true, 1);
  std::string diag = "The page at " +
                     (crash_.url.empty() ? std::string("this tab")
                                         : shortTitle(crash_.url)) +
                     " stopped responding.";
  text(ops, diag, (float)r.x, (float)(r.y + 106), (float)r.w,
       palette_.textSecondary, 13, false, 1);
  Rect btn = crashRetryRect(l);
  if (hovered_ == "retry" || pressed_ == "retry") {
    DrawOp hover;
    hover.kind = DrawOp::Kind::Rect;
    hover.x = (float)btn.x;
    hover.y = (float)btn.y;
    hover.w = (float)btn.w;
    hover.h = (float)btn.h;
    hover.color = palette_.hover;
    hover.radius = 6;
    ops.push_back(hover);
  } else {
    DrawOp fill;
    fill.kind = DrawOp::Kind::Rect;
    fill.x = (float)btn.x;
    fill.y = (float)btn.y;
    fill.w = (float)btn.w;
    fill.h = (float)btn.h;
    fill.color = palette_.field;
    fill.radius = 6;
    ops.push_back(fill);
  }
  text(ops, "Retry", (float)btn.x, (float)(btn.y + 10), (float)btn.w,
       palette_.textPrimary, 13, true, 1);
}

void Browser::paintStartPage(std::vector<DrawOp>& ops,
                             const ChromeLayout& l) {
  StartPageLayout sp = layoutStartPage(
      l.content.w, favorites_, defaultSuggestions());
  lastStartPage_ = sp;
  // Clip to the content rect: the page scrolls under the chrome.
  DrawOp clip;
  clip.kind = DrawOp::Kind::PushClip;
  clip.x = (float)l.content.x;
  clip.y = (float)l.content.y;
  clip.w = (float)l.content.w;
  clip.h = (float)l.content.h;
  ops.push_back(clip);
  auto sy = [&](int y) { return l.content.y + y - scrollOffset_; };
  text(ops, "Start Page", 16, (float)sy(16), (float)l.content.w,
       palette_.textPrimary, 22, true);
  time_t now = time(nullptr);
  struct tm tmv {};
  localtime_r(&now, &tmv);
  text(ops, dateLine(tmv.tm_wday, tmv.tm_mon, tmv.tm_mday), 16,
       (float)sy(46), (float)l.content.w, palette_.textSecondary, 13,
       false);
  // Favorites header: label + Edit pill.
  text(ops, "FAVORITES", 16, (float)sy(66), 200, palette_.textSecondary,
       12, true, 0, 0, 1);
  const Rect& edit = sp.editBtn;
  DrawOp editBg;
  editBg.kind = DrawOp::Kind::Rect;
  editBg.x = (float)edit.x;
  editBg.y = (float)sy(edit.y);
  editBg.w = (float)edit.w;
  editBg.h = (float)edit.h;
  editBg.color = palette_.editBg;
  editBg.radius = 14;
  ops.push_back(editBg);
  text(ops, editing_ ? "Done" : "Edit", (float)edit.x,
       (float)(sy(edit.y) + 6), (float)edit.w, palette_.accentText, 13,
       true, 1);
  // Favorites card (top + height from the layout, not re-derived).
  int cardTop = sp.favorites.empty() ? 98 : sp.favorites[0].y - 16;
  int cardBottom = sp.favorites.empty()
                       ? cardTop + 32
                       : sp.favorites.back().y + 78 + 16;
  card(ops, {16, sy(cardTop), l.content.w - 32, cardBottom - cardTop},
       palette_.card, 11);
  for (size_t i = 0; i < favorites_.size(); ++i) {
    const Favorite& f = favorites_[i];
    const Rect& icon = sp.favoriteIcons[i];
    const Rect& cell = sp.favorites[i];
    bool isImage = f.name == "Tokrah" &&
                   wayland_->painter().imagePixels(
                       "/usr/share/sevyn/shell/icons/tokrah.png") != nullptr;
    if (isImage) {
      DrawOp img;
      img.kind = DrawOp::Kind::Image;
      img.x = (float)icon.x;
      img.y = (float)sy(icon.y);
      img.w = (float)icon.w;
      img.h = (float)icon.h;
      img.asset = "/usr/share/sevyn/shell/icons/tokrah.png";
      ops.push_back(img);
    } else {
      DrawOp tile;
      tile.kind = DrawOp::Kind::Rect;
      tile.x = (float)icon.x;
      tile.y = (float)sy(icon.y);
      tile.w = (float)icon.w;
      tile.h = (float)icon.h;
      uint32_t bg = 0;
      parseColor(f.tileBg, bg);
      tile.color = bg;
      tile.radius = 9;
      ops.push_back(tile);
      bool word = f.tileLabel.size() > 1;
      text(ops, f.tileLabel, (float)icon.x, (float)(sy(icon.y) + 8),
           (float)icon.w, 0xffffffff, word ? 13 : 22, true, 1);
    }
    if (editing_) {
      const Rect& rm = sp.favoriteRemove[i];
      DrawOp badge;
      badge.kind = DrawOp::Kind::Rect;
      badge.x = (float)rm.x;
      badge.y = (float)sy(rm.y);
      badge.w = (float)rm.w;
      badge.h = (float)rm.h;
      badge.color = palette_.danger;
      badge.radius = 10;
      ops.push_back(badge);
      text(ops, "\xC3\x97", (float)rm.x, (float)(sy(rm.y) + 2),
           (float)rm.w, 0xffffffff, 13, true, 1);
    }
    text(ops, f.name, (float)cell.x, (float)(sy(cell.y + 44)),
         (float)cell.w, palette_.textSecondary, 13, false, 1);
    text(ops, domainOf(f.url), (float)cell.x,
         (float)(sy(cell.y + 64)), (float)cell.w, palette_.textMuted, 11,
         false, 1);
  }
  // Suggestions (label 28px above the first row, per the layout).
  int suggLabelY = sp.suggestions.empty() ? 0 : sp.suggestions[0].y - 28;
  text(ops, "SUGGESTIONS", 16, (float)sy(suggLabelY), 200,
       palette_.textSecondary, 12, true, 0, 0, 1);
  const std::vector<Suggestion>& suggs = defaultSuggestions();
  for (size_t i = 0; i < suggs.size(); ++i) {
    const Suggestion& s = suggs[i];
    const Rect& r = sp.suggestions[i];
    card(ops, {r.x, sy(r.y), r.w, r.h}, palette_.card, 11);
    // Thumbnail skeleton: dots + tinted hero bar + text line.
    int tx = r.x + 12, ty = sy(r.y) + 12;
    DrawOp thumb;
    thumb.kind = DrawOp::Kind::Rect;
    thumb.x = (float)tx;
    thumb.y = (float)ty;
    thumb.w = (float)(r.w - 24);
    thumb.h = 72;
    thumb.color = palette_.skeleton;
    thumb.radius = 8;
    ops.push_back(thumb);
    for (int d = 0; d < 3; ++d) {
      DrawOp dot;
      dot.kind = DrawOp::Kind::Rect;
      dot.x = (float)(tx + 10 + d * 10);
      dot.y = (float)(ty + 10);
      dot.w = 6;
      dot.h = 6;
      dot.color = palette_.skeletonLine;
      dot.radius = 3;
      ops.push_back(dot);
    }
    uint32_t tint = 0;
    parseColor(s.tint, tint);
    DrawOp hero;
    hero.kind = DrawOp::Kind::Rect;
    hero.x = (float)(tx + 10);
    hero.y = (float)(ty + 28);
    hero.w = (float)(r.w - 44);
    hero.h = 20;
    hero.color = tint;
    hero.radius = 4;
    ops.push_back(hero);
    DrawOp tline;
    tline.kind = DrawOp::Kind::Rect;
    tline.x = (float)(tx + 10);
    tline.y = (float)(ty + 56);
    tline.w = (float)(r.w - 44);
    tline.h = 6;
    tline.color = palette_.skeletonLine;
    tline.radius = 3;
    ops.push_back(tline);
    text(ops, s.title, (float)(r.x + 12), (float)(sy(r.y) + 94),
         (float)(r.w - 24), palette_.textPrimary, 13, true, 1);
    std::vector<std::string> lines =
        wrapText(s.subtitle, (float)(r.w - 24), 13, false);
    float ly = (float)(sy(r.y) + 114);
    for (size_t li = 0; li < lines.size() && li < 2; ++li) {
      text(ops, lines[li], (float)(r.x + 12), ly, (float)(r.w - 24),
           palette_.textSecondary, 13, false, 1);
      ly += 16;
    }
  }
  // Privacy Report (label 28px above the card, per the layout).
  text(ops, "PRIVACY REPORT", 16, (float)sy(sp.privacyCard.y - 28), 200,
       palette_.textSecondary, 12, true, 0, 0, 1);
  const Rect& pr = sp.privacyCard;
  card(ops, {pr.x, sy(pr.y), pr.w, pr.h}, palette_.card, 11);
  DrawOp shield;
  shield.kind = DrawOp::Kind::Rect;
  shield.x = (float)(pr.x + 16);
  shield.y = (float)(sy(pr.y) + 16);
  shield.w = 40;
  shield.h = 40;
  shield.color = palette_.accentText;
  shield.radius = 20;
  ops.push_back(shield);
  text(ops, "\xE2\x9C\x93", (float)(pr.x + 16),  // U+2713
       (float)(sy(pr.y) + 26), 40, 0xffffffff, 17, true, 1);
  text(ops, "Privacy Report", (float)(pr.x + 68),
       (float)(sy(pr.y) + 28), 300, palette_.textPrimary, 17, true);
  // Stats row: trackers prevented + websites contacted.
  text(ops, "Trackers prevented", (float)(pr.x + 16),
       (float)(sy(pr.y) + 68), 200, palette_.textSecondary, 12, false);
  text(ops, "93", (float)(pr.x + 16), (float)(sy(pr.y) + 84), 100,
       palette_.textPrimary, 22, true);
  int bx = pr.x + 220;
  const int barH[] = {8, 14, 20};
  for (int b = 0; b < 3; ++b) {
    DrawOp bar;
    bar.kind = DrawOp::Kind::Rect;
    bar.x = (float)(bx + b * 6);
    bar.y = (float)(sy(pr.y) + 68 + 20 - barH[b]);
    bar.w = 4;
    bar.h = (float)barH[b];
    bar.color = palette_.accentText;
    bar.radius = 2;
    ops.push_back(bar);
  }
  text(ops, "Websites that contacted", (float)(bx + 24),
       (float)(sy(pr.y) + 68), 250, palette_.textSecondary, 12, false);
  text(ops, "54%", (float)(bx + 24), (float)(sy(pr.y) + 84), 100,
       palette_.textPrimary, 22, true);
  text(ops, "Privacy protections are active \xE2\x80\xA2 Updated just now",
       16, (float)sy(pr.y + pr.h + 12), (float)l.content.w,
       palette_.textSecondary, 13, false, 1);
  DrawOp pop;
  pop.kind = DrawOp::Kind::PopClip;
  ops.push_back(pop);
}

void Browser::paintStatus(std::vector<DrawOp>& ops,
                          const ChromeLayout& l) {
  DrawOp bg;
  bg.kind = DrawOp::Kind::Rect;
  bg.x = 0;
  bg.y = (float)l.status.y;
  bg.w = (float)l.status.w;
  bg.h = (float)l.status.h;
  bg.color = palette_.statusBg;
  ops.push_back(bg);
  DrawOp border;
  border.kind = DrawOp::Kind::Rect;
  border.x = 0;
  border.y = (float)l.status.y;
  border.w = (float)l.status.w;
  border.h = 1;
  border.color = palette_.border;
  ops.push_back(border);
  const Tab* a = activeTab();
  std::string left;
  if (copiedUntilMs_ > 0 && nowMs() < copiedUntilMs_) {
    left = "Copied";
  } else if (showStartPage()) {
    left = "Start Page";
  } else if (a) {
    left = a->url;
  }
  std::string right;
  if (embedded_) {
    right = "embedded: yes " + adoptedRect_.str();
  } else if (crash_.crashed) {
    right = "embedded: died";
  } else if (!embedError_.empty()) {
    right = "embedded: failed: " + embedError_;
  } else {
    right = "embedded: no";
  }
  right += "  gpu: " + gpu_;
  DrawOp clip;
  clip.kind = DrawOp::Kind::PushClip;
  clip.x = 8;
  clip.y = (float)l.status.y;
  clip.w = (float)(l.status.w - 16);
  clip.h = (float)l.status.h;
  ops.push_back(clip);
  text(ops, left, 8, (float)(l.status.y + 6), (float)(l.status.w - 16),
       palette_.statusText, 13, false);
  float rw = textW(right, 13, false);
  text(ops, right, (float)(l.status.w - 8 - (int)rw),
       (float)(l.status.y + 6), rw, palette_.statusText, 13, false);
  DrawOp pop;
  pop.kind = DrawOp::Kind::PopClip;
  ops.push_back(pop);
}

}  // namespace sevyn

namespace sevyn {

// --- Input ---------------------------------------------------------------
void Browser::setHover(const std::string& id) {
  if (hovered_ == id) return;
  hovered_ = id;
  requestPaint();
}

void Browser::setAddressFromActive() {
  const Tab* a = activeTab();
  // A blank tab shows the placeholder, not "about:blank" (the RN
  // address state is "" until a navigation sets it).
  addressText_ = (a && !isBlankUrl(a->url)) ? a->url : "";
  addressCursor_ = addressText_.size();
  addressFocused_ = false;
  addressSelectAll_ = false;
}

void Browser::clampScroll() {
  int maxOff = 0;
  if (showStartPage()) {
    StartPageLayout sp = layoutStartPage(contentRect().w, favorites_,
                                         defaultSuggestions());
    maxOff = sp.contentH - contentRect().h;
    if (maxOff < 0) maxOff = 0;
  }
  if (scrollOffset_ < 0) scrollOffset_ = 0;
  if (scrollOffset_ > maxOff) scrollOffset_ = maxOff;
}

std::string Browser::hitTest(double x, double y, const ChromeLayout& l,
                             const StartPageLayout& sp) {
  if (l.backBtn.contains(x, y)) return "back";
  if (l.fwdBtn.contains(x, y)) return "fwd";
  if (l.reloadBtn.contains(x, y)) return "reload";
  if (l.addressPill.contains(x, y)) return "addr";
  if (l.shareBtn.contains(x, y)) return "share";
  if (l.newTabBtn.contains(x, y)) return "newtab";
  for (size_t i = 0; i < l.tabClose.size(); ++i) {
    if (l.tabClose[i].contains(x, y))
      return "tabclose:" + tabs_[i].id;
  }
  for (size_t i = 0; i < l.tabs.size(); ++i) {
    if (l.tabs[i].contains(x, y)) return "tab:" + tabs_[i].id;
  }
  if (l.tabPlus.contains(x, y)) return "plus";
  if (crash_.crashed) {
    if (crashRetryRect(l).contains(x, y)) return "retry";
    return "";
  }
  if (showStartPage()) {
    int cy = (int)y - l.content.y + scrollOffset_;
    if (sp.editBtn.contains(x, cy)) return "edit";
    for (size_t i = 0; i < sp.favoriteRemove.size(); ++i) {
      if (editing_ && sp.favoriteRemove[i].contains(x, cy))
        return "favremove:" + std::to_string(i);
    }
    for (size_t i = 0; i < sp.favorites.size(); ++i) {
      if (sp.favorites[i].contains(x, cy))
        return "fav:" + std::to_string(i);
    }
    for (size_t i = 0; i < sp.suggestions.size(); ++i) {
      if (sp.suggestions[i].contains(x, cy))
        return "sugg:" + std::to_string(i);
    }
  }
  return "";
}

void Browser::click(const std::string& id) {
  if (id == "back") {
    goBack();
    return;
  }
  if (id == "fwd") {
    goForward();
    return;
  }
  if (id == "reload") {
    reload();
    return;
  }
  if (id == "share") {
    share();
    requestPaint();
    return;
  }
  if (id == "newtab" || id == "plus") {
    openTab("about:blank");
    return;
  }
  if (id == "addr") {
    // Focus the address bar; place the cursor from the click x.
    addressFocused_ = true;
    addressSelectAll_ = false;
    ChromeLayout l = lastLayout_;
    float tx = (float)(l.addressPill.x + 12);
    const Tab* a = activeTab();
    if (a && !isBlankUrl(a->url) &&
        (a->url.compare(0, 8, "https://") == 0 ||
         a->url.compare(0, 7, "file://") == 0))
      tx += 20;
    size_t best = 0;
    float bestDist = 1e9f;
    for (size_t i = 0; i <= addressText_.size(); ++i) {
      float cx = tx + textW(addressText_.substr(0, i), 13, false);
      float d = cx - (float)pointerX_;
      if (d < 0) d = -d;
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    addressCursor_ = best;
    requestPaint();
    return;
  }
  if (id.compare(0, 4, "tab:") == 0) {
    activateTab(id.substr(4));
    return;
  }
  if (id.compare(0, 9, "tabclose:") == 0) {
    closeTab(id.substr(9));
    return;
  }
  if (id == "edit") {
    editing_ = !editing_;
    requestPaint();
    return;
  }
  if (id.compare(0, 4, "fav:") == 0) {
    size_t i = (size_t)atoi(id.c_str() + 4);
    if (!editing_ && i < favorites_.size()) navigateTo(favorites_[i].url);
    return;
  }
  if (id.compare(0, 10, "favremove:") == 0) {
    size_t i = (size_t)atoi(id.c_str() + 10);
    if (editing_ && i < favorites_.size()) {
      // Session-only (start-page.tsx: there is no favorites store
      // yet — a remove lasts until relaunch).
      favorites_.erase(favorites_.begin() + (long)i);
      clampScroll();
      requestPaint();
    }
    return;
  }
  if (id.compare(0, 5, "sugg:") == 0) {
    size_t i = (size_t)atoi(id.c_str() + 5);
    const std::vector<Suggestion>& s = defaultSuggestions();
    if (i < s.size()) navigateTo(s[i].url);
    return;
  }
  if (id == "retry") {
    std::string url = crash_.url;
    crash_.clear();
    if (!url.empty() && !isBlankUrl(url))
      navigateTo(url);
    else
      requestPaint();
    return;
  }
  // A click anywhere else blurs the address bar.
  if (addressFocused_) {
    setAddressFromActive();
    requestPaint();
  }
}

void Browser::onPointer(const std::string& type, double x, double y,
                        uint32_t button, bool pressed,
                        const KeyModifiers& modifiers) {
  (void)modifiers;
  pointerX_ = x;
  pointerY_ = y;
  if (type == "motion") {
    setHover(hitTest(x, y, lastLayout_, lastStartPage_));
    return;
  }
  if (type != "button" || button != 0x110) return;  // left only
  if (pressed) {
    pressed_ = hitTest(x, y, lastLayout_, lastStartPage_);
    requestPaint();
    return;
  }
  std::string released = hitTest(x, y, lastLayout_, lastStartPage_);
  std::string was = pressed_;
  pressed_.clear();
  if (!was.empty() && was == released) click(was);
  requestPaint();
}

void Browser::onScroll(double x, double y, double dx, double dy) {
  (void)x;
  (void)y;
  (void)dx;
  if (!showStartPage() || crash_.crashed) return;
  scrollOffset_ += (int)dy;
  clampScroll();
  requestPaint();
}

void Browser::onKey(uint32_t key, bool pressed,
                    const KeyModifiers& modifiers) {
  if (!pressed) return;
  if (quitShortcutAction(key, pressed, modifiers, true) ==
      QuitAction::kQuit) {
    quitRequested_ = true;
    return;
  }
  if (modifiers.ctrl()) {
    if (key == kKeyT) {
      openTab("about:blank");
      return;
    }
    if (key == kKeyL) {
      // Focus the address bar with the whole address selected
      // (Browser.tsx: Ctrl+L remounts the field, selected).
      setAddressFromActive();
      addressFocused_ = true;
      addressSelectAll_ = true;
      addressCursor_ = addressText_.size();
      requestPaint();
      return;
    }
    if (key == kKeyW) {
      const Tab* a = activeTab();
      if (a) closeTab(a->id);
      return;
    }
    if (key == kKeyC) {
      if (addressFocused_) {
        if (!addressText_.empty())
          wayland_->setClipboardText(addressText_);
      } else {
        share();
      }
      return;
    }
    return;
  }
  if (!addressFocused_) return;
  // Address-bar editing (ASCII URLs; cursor moves by code point).
  auto prevCp = [&](size_t pos) {
    if (pos == 0) return (size_t)0;
    size_t p = pos - 1;
    while (p > 0 && (addressText_[p] & 0xC0) == 0x80) --p;
    return p;
  };
  auto nextCp = [&](size_t pos) {
    if (pos >= addressText_.size()) return addressText_.size();
    unsigned char ch = (unsigned char)addressText_[pos];
    size_t len = (ch & 0x80) == 0 ? 1 : (ch & 0xE0) == 0xC0 ? 2
                 : (ch & 0xF0) == 0xE0  ? 3
                                        : 4;
    return std::min(addressText_.size(), pos + len);
  };
  if (key == kKeyEnter) {
    std::string url = addressText_;
    addressFocused_ = false;
    navigateTo(url);
    return;
  }
  if (key == kKeyEsc) {
    setAddressFromActive();
    requestPaint();
    return;
  }
  if (key == kKeyBackspace) {
    if (addressSelectAll_) {
      addressText_.clear();
      addressCursor_ = 0;
      addressSelectAll_ = false;
    } else if (addressCursor_ > 0) {
      size_t p = prevCp(addressCursor_);
      addressText_.erase(p, addressCursor_ - p);
      addressCursor_ = p;
    }
    requestPaint();
    return;
  }
  if (key == kKeyDelete) {
    if (addressSelectAll_) {
      addressText_.clear();
      addressCursor_ = 0;
      addressSelectAll_ = false;
    } else if (addressCursor_ < addressText_.size()) {
      addressText_.erase(addressCursor_,
                         nextCp(addressCursor_) - addressCursor_);
    }
    requestPaint();
    return;
  }
  if (key == kKeyLeft) {
    addressCursor_ = prevCp(addressCursor_);
    addressSelectAll_ = false;
    requestPaint();
    return;
  }
  if (key == kKeyRight) {
    addressCursor_ = nextCp(addressCursor_);
    addressSelectAll_ = false;
    requestPaint();
    return;
  }
  if (key == kKeyHome) {
    addressCursor_ = 0;
    addressSelectAll_ = false;
    requestPaint();
    return;
  }
  if (key == kKeyEnd) {
    addressCursor_ = addressText_.size();
    addressSelectAll_ = false;
    requestPaint();
    return;
  }
  char ch = 0;
  if (keyToChar(key, modifiers.shift(), ch)) {
    if (addressSelectAll_) {
      addressText_.clear();
      addressCursor_ = 0;
      addressSelectAll_ = false;
    }
    addressText_.insert(addressCursor_, 1, ch);
    addressCursor_ += 1;
    requestPaint();
  }
}

void Browser::onClose() { quitRequested_ = true; }

// --- Headless input ------------------------------------------------------
// The file is one event per line (the check writes it directly):
//   <atMs> pointer down|up|move <x> <y>
//   <atMs> tap <x> <y>            (down now, up 120 ms later)
//   <atMs> key <code> down|up    (modifier keys update the shared
//                                  modifier state, like Wayland)
//   <atMs> type <text>           (one key down/up pair per char,
//                                  30 ms apart, shift per char)
//   <atMs> scroll <dx> <dy>
// `type` needs char -> (keycode, shift): the inverse of keyToChar,
// found by brute force over the 127 keycodes — no second table to
// drift from the header's.
void Browser::loadHeadlessInput(const std::string& path) {
  headlessEvents_.clear();
  headlessIdx_ = 0;
  if (path.empty()) return;
  FILE* f = fopen(path.c_str(), "r");
  if (!f) {
    logLine("BROWSER cannot open headless input %s", path.c_str());
    return;
  }
  char line[4096];
  auto charToKey = [](char c, uint32_t& code, bool& shift) {
    for (uint32_t k = 1; k < 128; ++k) {
      char out = 0;
      if (keyToChar(k, false, out) && out == c) {
        code = k;
        shift = false;
        return true;
      }
      if (keyToChar(k, true, out) && out == c) {
        code = k;
        shift = true;
        return true;
      }
    }
    return false;
  };
  while (fgets(line, sizeof(line), f)) {
    std::string s = line;
    while (!s.empty() && (s.back() == '\n' || s.back() == '\r'))
      s.pop_back();
    if (s.empty()) continue;
    // Split on whitespace; `type` keeps the rest as one string.
    std::vector<std::string> toks;
    size_t pos = 0;
    while (pos < s.size()) {
      size_t sp = s.find(' ', pos);
      toks.push_back(s.substr(
          pos, sp == std::string::npos ? std::string::npos : sp - pos));
      pos = sp == std::string::npos ? s.size() : sp + 1;
      while (pos < s.size() && s[pos] == ' ') ++pos;
    }
    if (toks.size() < 2) continue;
    long long at = atoll(toks[0].c_str());
    HeadlessEvent base;
    base.atMs = at;
    if (toks[1] == "pointer" && toks.size() >= 5) {
      base.isPointer = true;
      base.type = toks[2] == "move" ? "motion" : "button";
      base.pressed = toks[2] == "down";
      base.x = atof(toks[3].c_str());
      base.y = atof(toks[4].c_str());
      headlessEvents_.push_back(base);
    } else if (toks[1] == "tap" && toks.size() >= 4) {
      HeadlessEvent down = base, up = base;
      down.isPointer = true;
      down.type = "button";
      down.pressed = true;
      down.x = atof(toks[2].c_str());
      down.y = atof(toks[3].c_str());
      up = down;
      up.atMs = at + 120;
      up.pressed = false;
      headlessEvents_.push_back(down);
      headlessEvents_.push_back(up);
    } else if (toks[1] == "key" && toks.size() >= 4) {
      base.key = (uint32_t)atoi(toks[2].c_str());
      base.keyPressed = toks[3] == "down";
      headlessEvents_.push_back(base);
    } else if (toks[1] == "type" && toks.size() >= 3) {
      // The text is everything after "type " (spaces included).
      size_t textAt = s.find("type ") + 5;
      std::string text = s.substr(textAt);
      long long t = at;
      for (char c : text) {
        uint32_t code = 0;
        bool shift = false;
        if (!charToKey(c, code, shift)) continue;
        if (shift) {
          HeadlessEvent sh;
          sh.atMs = t;
          sh.key = 42;
          sh.keyPressed = true;
          headlessEvents_.push_back(sh);
          t += 5;
        }
        HeadlessEvent dn, up;
        dn.atMs = t;
        dn.key = code;
        dn.keyPressed = true;
        up.atMs = t + 15;
        up.key = code;
        up.keyPressed = false;
        headlessEvents_.push_back(dn);
        headlessEvents_.push_back(up);
        t += 30;
        if (shift) {
          HeadlessEvent sh;
          sh.atMs = t;
          sh.key = 42;
          sh.keyPressed = false;
          headlessEvents_.push_back(sh);
          t += 5;
        }
      }
    } else if (toks[1] == "scroll" && toks.size() >= 4) {
      base.isScroll = true;
      base.dx = atof(toks[2].c_str());
      base.dy = atof(toks[3].c_str());
      headlessEvents_.push_back(base);
    }
  }
  fclose(f);
  // `tap` inserts its up event after later lines' downs: sort by
  // time, stable, so the sequence stays chronological.
  std::stable_sort(headlessEvents_.begin(), headlessEvents_.end(),
                   [](const HeadlessEvent& a, const HeadlessEvent& b) {
                     return a.atMs < b.atMs;
                   });
}

void Browser::fireHeadlessDue() {
  if (headlessIdx_ >= headlessEvents_.size()) return;
  long long now = nowMs() - headlessStartMs_;
  while (headlessIdx_ < headlessEvents_.size() &&
         headlessEvents_[headlessIdx_].atMs <= now) {
    const HeadlessEvent& ev = headlessEvents_[headlessIdx_++];
    if (ev.isPointer) {
      onPointer(ev.type, ev.x, ev.y, 0x110, ev.pressed, headlessMods_);
    } else if (ev.isScroll) {
      onScroll(pointerX_, pointerY_, ev.dx, ev.dy);
    } else {
      headlessMods_.onKey(ev.key, ev.keyPressed);
      onKey(ev.key, ev.keyPressed, headlessMods_);
    }
  }
}

void Browser::onSize(int w, int h) {
  width_ = w;
  height_ = h;
  clampScroll();
  ensureAdopted();
  requestPaint();
}

// --- Lifecycle -----------------------------------------------------------
bool Browser::init() {
  // Mode + accent, read once at launch (browser-palette.ts
  // readBrowserMode / theme.ts readAccentSetting); a mode change
  // in Settings applies on the next launch.
  CliResult mode = runCli({"settings", "get", "mode"});
  if (mode.code == 0 && parseField(mode.out, "mode") == "light")
    dark_ = false;
  CliResult accent = runCli({"settings", "get", "accent"});
  if (accent.code == 0) {
    std::string a = parseField(accent.out, "accent");
    if (!a.empty()) accent_ = a;
  }
  palette_ = paletteFor(dark_, accent_);
  favorites_ = defaultFavorites();
  session_ = "runtime:" + std::to_string((long long)getpid());

  wayland_ = std::make_unique<Wayland>(width_, height_, false,
                                       "Sevyn Browser", "sevyn-browser");
  if (!wayland_->ok()) {
    logLine("BROWSER Wayland setup failed");
    return false;
  }
  bridge_ = std::make_unique<CompositorBridge>();
  bridge_->setEventHandler([this](const std::string& line) {
    if (line.find("chromium_died") != std::string::npos)
      diedFlag_.store(true);
  });
  bridge_->setDisconnectHandler([this]() { bridgeDead_.store(true); });
  // Connect first: the bridge connect is the association step if
  // Genesis associates a session on first bridge contact rather
  // than on toplevel creation (SCOPE unknown 1 — either way the
  // ping is harmless, and the SESSION ASSOCIATED marker in the
  // compositor log names this pid either way).
  std::string error;
  if (!bridge_->ping(error))
    logLine("BROWSER bridge unavailable: %s", error.c_str());

  wayland_->setPointerHandler(
      [this](const std::string& type, double x, double y, uint32_t b,
             bool p, const KeyModifiers& m) {
        onPointer(type, x, y, b, p, m);
      });
  wayland_->setScrollHandler(
      [this](double x, double y, double dx, double dy) {
        onScroll(x, y, dx, dy);
      });
  wayland_->setKeyHandler(
      [this](uint32_t k, bool p, const KeyModifiers& m) { onKey(k, p, m); });
  wayland_->setCloseHandler([this]() { onClose(); });
  wayland_->setSizeHandler(
      [this](int w, int h) { onSize(w, h); });
  wayland_->setFrameHandler([this]() {
    if (dirty_) paint();
  });

  refreshTabs();
  if (!initialUrl_.empty()) {
    navigateTo(initialUrl_);
  } else if (tabs_.empty()) {
    tabs_.push_back(Tab());
    activeId_.clear();
  } else if (!showStartPage()) {
    refreshStatus();
    ensureAdopted();
  }
  setAddressFromActive();
  logLine("BROWSER ready session=%s tabs=%d", session_.c_str(),
          (int)tabs_.size());
  paint();
  return true;
}

void Browser::run() {
  lastWatchdogMs_ = nowMs();
  headlessStartMs_ = nowMs();
  loadHeadlessInput(headlessInput_);
  while (!quitRequested_ && !g_signalQuit) {
    fireHeadlessDue();
    if (diedFlag_.exchange(false)) handleDiedEvent();
    if (bridgeDead_.exchange(false)) handleDisconnect();
    // Watchdog (the WebView's 2 s poll, event-driven here with a
    // 10 s backstop): a dead adopted pid the bridge never reported
    // still lands on the crash card.
    long long now = nowMs();
    if (now - lastWatchdogMs_ >= 10000) {
      lastWatchdogMs_ = now;
      if (embedded_ && adoptedPid_ > 0 && !pidAlive(adoptedPid_)) {
        const Tab* a = activeTab();
        crash_.set(a ? a->url : "");
        embedded_ = false;
        adoptedPid_ = -1;
        logLine("BROWSER embedded died (watchdog)");
        requestPaint();
      } else if (embedded_) {
        refreshStatus();
      }
    }
    if (!wayland_->dispatch(50)) break;
    wayland_->tickGenesis();
    if (dirty_) paint();
  }
}

void Browser::shutdown() {
  releaseAdoption();
  CliResult r = runCli({"browser", "quit"});
  logLine("BROWSER quit (browser quit -> %d)", r.code);
  if (bridge_) bridge_->stop();
  logLine("BROWSER quit");
}

}  // namespace sevyn

int main(int argc, char** argv) {
  using namespace sevyn;
  signal(SIGTERM, onSignal);
  signal(SIGINT, onSignal);
  signal(SIGPIPE, SIG_IGN);
  int width = kBrowserWindowWidth;
  int height = kBrowserWindowHeight;
  std::string url;
  std::string headlessInput;
  for (int i = 1; i < argc; ++i) {
    std::string arg = argv[i];
    if (arg == "--help" || arg == "-h") {
      fprintf(stderr,
              "usage: sevyn-browser [--width N] [--height N] "
              "[--url URL] [--headless-input FILE] [URL]\n");
      return 0;
    } else if (arg == "--width" && i + 1 < argc) {
      width = atoi(argv[++i]);
    } else if (arg == "--height" && i + 1 < argc) {
      height = atoi(argv[++i]);
    } else if (arg == "--url" && i + 1 < argc) {
      url = argv[++i];
    } else if (arg == "--headless-input" && i + 1 < argc) {
      headlessInput = argv[++i];
    } else if (!arg.empty() && arg[0] != '-') {
      url = arg;
    } else {
      fprintf(stderr, "sevyn-browser: unknown option %s\n", arg.c_str());
      return 2;
    }
  }
  if (width < 400) width = 400;
  if (height < 300) height = 300;
  Browser browser(width, height, url, headlessInput);
  if (!browser.init()) return 1;
  browser.run();
  browser.shutdown();
  return 0;
}
