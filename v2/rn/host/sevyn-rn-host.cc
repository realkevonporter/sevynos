// SevynOS v2 M3 — the React Native host (sevyn-rn-host).
//
// One process, one app: the shell (fullscreen, --bundle defaults to
// the shell) or a sandboxed app window (--app <id>, 800x500, its own
// Hermes runtime — a crashing app never takes down the shell).
// Embeds Hermes, lays out with Yoga, paints to a Wayland surface,
// forwards pointer/keyboard input and statusd broadcasts to JS, and
// talks to sevyn-appd for the app list, launching, and app events.
// See v2/rn/README.md for the host ↔ JS contract.
//
// Usage: sevyn-rn-host [--bundle <path>] [--width <px>] [--height <px>]
//                      [--app <id>] [--name <name>] [--color <#rrggbb>]
//                      [--glyph <letter>] [--permissions <csv>]
//                      [--headless] [--headless-seconds <n>]
//                      [--headless-out <path>] [--headless-input <path>]
//                      [--lock [--die-after-ms <n>]]
//                      [--overlay]
//                      [--slot <dock|top-bar|launcher|control-center|
//                               notification-center|desktop-widget>
//                       [--dock-position <bottom|left|right>]]
//                      [--no-window-header]
//   bundle default: /usr/share/sevyn/shell/shell.hbc
//   (lock default: /usr/share/sevyn/shell/lock.hbc)
//   (overlay default: /usr/share/sevyn/shell/ai-overlay.hbc)
//   size default: 1024x768 (the Weston output mode); apps use 800x500
//   headless (M6): no Wayland surface — the bundle still runs and
//   presents, but ops go to a JSON dump (--headless-out) and input
//   arrives from a timed event file (--headless-input); the run ends
//   after --headless-seconds (exit 0).
//   lock (P3): a short-lived session-lock client — binds
//   ext-session-lock-v1, renders the lock bundle on the one lock
//   surface, verifies the entered code through `sevyn lock
//   verify-code`, and releases the lock + exits on success. A
//   client that is alive but cannot paint the lock UI (bundle /
//   Hermes failure after engage) fail-open releases the lock
//   instead of stranding a black locked session; only a true
//   process death stays locked. A --die-after-ms <n> (test hook
//   only) exits without unlocking n ms after engaging, so the
//   check can prove the session stays locked when the client
//   dies.
//   overlay (P9a): the AI sidebar client — renders the overlay
//   bundle on one Overlay layer surface (namespace
//   "sevyn-ai-overlay", 360px strip above the app windows) and
//   shows/hides it on the `ai.overlay` status key. It starts
//   hidden and detached; a dead overlay never blanks the desktop.
//   slot (shell components): appd launches a shell-component
//   bundle with --app <id> plus --slot <slot> (and
//   --dock-position for the dock, default bottom); the bundle
//   renders on a layer-shell TOP surface (namespace
//   "sevyn-slot-<slot>") instead of a window — dock/top-bar
//   strips reserve their exclusive zone, the panels are
//   full-output. App identity, permissions and the secure store
//   stay the component's own; only the surface differs. After
//   the first frame commits, $SEVYN_SLOT_READY_FILE is written
//   once (appd sets it to /run/sevyn-shell/<slot>.ready) so the
//   shell can prove the component actually painted before it
//   hides the stock surface. An unknown slot/position, or
//   --slot with --lock/--overlay, exits 2 before any surface.
//   no-window-header (manifest window.header=false; appd passes
//   it for RN app windows only): the toplevel requests
//   client-side decorations (zxdg_decoration_manager_v1) and
//   the host draws none, so the app owns its whole window. A
//   compositor without the decoration global, or one that
//   answers server-side, keeps its header — logged loudly.
//   --no-window-header with --lock/--overlay/--slot, or without
//   --app (the shell), exits 2 before any surface: those
//   surfaces have no window header to opt out of.
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <csignal>
#include <cstring>
#include <dirent.h>
#include <execinfo.h>
#include <fcntl.h>
#include <fstream>
#include <functional>
#include <limits>
#include <utility>
#include <memory>
#include <mutex>
#include <optional>
#include <poll.h>
#include <queue>
#include <set>
#include <sstream>
#include <string>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#include <unordered_map>
#include <vector>

#include <hermes/hermes.h>
#include <jsi/jsi.h>

#include "appclient.h"
#include "audiod-client.h"
#include "camd-client.h"
#include "comms-client.h"
#include "common.h"
#include "compositor-bridge.h"
#include "fabric/sevyn-fabric.h"
#include "game-client.h"
#include "gamepad-client.h"
#include "image-decode.h"
#include "media-ownership.h"
#include "menu-json.h"
#include "painter.h"
#include "runtime-control.h"
#include "secure-store.h"
#include "sevyn-websocket.h"
#include "status.h"
#include "videod-client.h"
#include "wayland.h"
#include "window-self-heal.h"
#include "yoga-bridge.h"

namespace {

using namespace sevyn;
using namespace facebook;

constexpr int kDefaultWidth = 1024;
constexpr int kDefaultHeight = 768;
constexpr const char* kDefaultBundle = "/usr/share/sevyn/shell/shell.hbc";
// The lock client's bundle (P3): the minimal proof bundle
// (LockMinimal), not the P4 Lock.tsx — see v2/shell/src/lock-main.tsx.
constexpr const char* kLockBundle = "/usr/share/sevyn/shell/lock.hbc";
// The overlay client's bundle (P9a): the AI sidebar root — see
// v2/shell/src/ai-overlay-main.tsx.
constexpr const char* kOverlayBundle = "/usr/share/sevyn/shell/ai-overlay.hbc";

// --- small JSI helpers ---
std::string jsString(jsi::Runtime& rt, const jsi::Value& v) {
  if (v.isString())
    return v.asString(rt).utf8(rt);
  return "";
}

double jsNumber(jsi::Runtime& rt, const jsi::Value& v, double fallback = 0) {
  (void)rt;
  if (v.isNumber())
    return v.asNumber();
  return fallback;
}

bool jsBool(jsi::Runtime& rt, const jsi::Value& v, bool fallback = false) {
  (void)rt;
  if (v.isBool())
    return v.asBool();
  return fallback;
}

jsi::Value jsProp(jsi::Runtime& rt, const jsi::Object& obj, const char* name) {
  return obj.getProperty(rt, name);
}

bool hasProp(jsi::Runtime& rt, const jsi::Object& obj, const char* name) {
  jsi::Value v = obj.getProperty(rt, name);
  return !v.isUndefined() && !v.isNull();
}

// Forward declaration: defined with the other JSON helpers near the
// bottom of the file (used by Sevyn.notify below).
static std::string jsonEscape(const std::string& s);

// Truncate a UTF-8 string to at most maxBytes bytes without
// splitting a multi-byte sequence: when the byte at the cut is a
// continuation byte, the character starting before the cut runs
// past it, so back off to that character's lead byte and drop it.
std::string truncateUtf8(const std::string& s, size_t maxBytes) {
  if (s.size() <= maxBytes)
    return s;
  size_t n = maxBytes;
  while (n > 0 && ((unsigned char)s[n] & 0xC0) == 0x80)
    n--;
  return s.substr(0, n);
}

// --- Menus (M4, design §6.1): JS menu objects -> the wire structs -
// The JS side keeps the ContextMenuItem shape (plus `shortcut` /
// `checked` / `submenu`); the host translates it to the menu JSON
// writer's structs and validates before anything reaches the wire
// — a bad JS call is a `false` return, never a malformed line.
// Throws jsi::JSError on a non-object value; callers catch it the
// same way the other host functions' JS errors are caught.
bool menuItemFromJs(jsi::Runtime& rt, const jsi::Value& v, MenuItem& out) {
  if (!v.isObject())
    return false;
  jsi::Object o = v.asObject(rt);
  out.id = jsString(rt, jsProp(rt, o, "id"));
  out.label = jsString(rt, jsProp(rt, o, "label"));
  if (hasProp(rt, o, "icon")) {
    out.icon = jsString(rt, jsProp(rt, o, "icon"));
    out.hasIcon = true;
  }
  if (hasProp(rt, o, "shortcut")) {
    out.shortcut = jsString(rt, jsProp(rt, o, "shortcut"));
    out.hasShortcut = true;
  }
  out.checked = jsBool(rt, jsProp(rt, o, "checked"));
  out.disabled = jsBool(rt, jsProp(rt, o, "disabled"));
  out.separator = jsBool(rt, jsProp(rt, o, "separator"));
  if (hasProp(rt, o, "submenu")) {
    jsi::Value sub = jsProp(rt, o, "submenu");
    if (!sub.isObject())
      return false;
    jsi::Array arr = sub.asObject(rt).asArray(rt);
    out.hasSubmenu = true;
    for (size_t i = 0; i < arr.size(rt); i++) {
      MenuItem child;
      if (!menuItemFromJs(rt, arr.getValueAtIndex(rt, i), child))
        return false;
      out.submenu.push_back(std::move(child));
    }
  }
  return true;
}

bool menuFromJs(jsi::Runtime& rt, const jsi::Value& v, Menu& out) {
  if (!v.isObject())
    return false;
  jsi::Object o = v.asObject(rt);
  out.id = jsString(rt, jsProp(rt, o, "id"));
  out.title = jsString(rt, jsProp(rt, o, "title"));
  if (hasProp(rt, o, "width")) {
    out.width = (int)jsNumber(rt, jsProp(rt, o, "width"), 0);
    out.hasWidth = true;
  }
  jsi::Value items = jsProp(rt, o, "items");
  if (!items.isObject())
    return false;
  jsi::Array arr = items.asObject(rt).asArray(rt);
  for (size_t i = 0; i < arr.size(rt); i++) {
    MenuItem item;
    if (!menuItemFromJs(rt, arr.getValueAtIndex(rt, i), item))
      return false;
    out.items.push_back(std::move(item));
  }
  return true;
}

// The string value of "key":"..." in a flat bridge event line, or
// "" when absent — the same minimal parse the bridge client uses
// (compositor-bridge.cc). Event lines are flat (`menu-picked`
// carries only `menu` + `item` strings), so no JSON library is
// needed to dispatch them.
std::string menuEventField(const std::string& line, const char* key) {
  std::string pat = std::string("\"") + key + "\"";
  size_t at = line.find(pat);
  if (at == std::string::npos)
    return "";
  size_t colon = line.find(':', at + pat.size());
  if (colon == std::string::npos)
    return "";
  size_t q1 = line.find('"', colon + 1);
  if (q1 == std::string::npos)
    return "";
  size_t q2 = line.find('"', q1 + 1);
  if (q2 == std::string::npos)
    return "";
  return line.substr(q1 + 1, q2 - q1 - 1);
}

// A boolean field of a bridge event line (`"minimized":true`,
// gap unit 36), menuEventField's sibling for non-string values.
// False when the field is absent or not literally true — a
// malformed line never invents a minimized window.
// An integer field of a bridge event line (`"x":120`, the
// context-menu-requested anchor). 0 when absent/unparseable.
int menuEventInt(const std::string& line, const char* key) {
  std::string pat = std::string("\"") + key + "\"";
  size_t at = line.find(pat);
  if (at == std::string::npos)
    return 0;
  size_t colon = line.find(':', at + pat.size());
  if (colon == std::string::npos)
    return 0;
  return atoi(line.c_str() + colon + 1);
}

bool menuEventBool(const std::string& line, const char* key) {
  std::string pat = std::string("\"") + key + "\"";
  size_t at = line.find(pat);
  if (at == std::string::npos)
    return false;
  size_t colon = line.find(':', at + pat.size());
  if (colon == std::string::npos)
    return false;
  size_t v = colon + 1;
  while (v < line.size() && (line[v] == ' ' || line[v] == '\t'))
    v++;
  return line.compare(v, 4, "true") == 0;
}

// --- Sevyn.exec: one-shot fork/exec of /usr/local/bin/sevyn only ---
// The Terminal app's only way to run commands: the host forks, the
// child execs the CLI (no shell, no pipes, no other binaries), the
// parent reads stdout+stderr with a 10 s timeout. Runs synchronously
// on the JS thread — commands are fast; a hung command blocks the UI
// for at most the timeout. The command line is split on whitespace
// with a 64-token cap; a double-quoted span is one token with the
// quotes stripped and \" / \\ unescaped (M9 — wifi SSIDs and
// passwords with spaces: `sevyn net wifi connect "My Network"
// "my pass"`). Unquoted input tokenizes exactly as before. Returns
// "<exit-code>\n<output>" (output capped at 64 KiB). Logs EXEC
// <cmdline> -> <code> to serial, which is what the M4 harness
// asserts on. P9b: runSevynStreaming is the same run with live
// output — each stdout read is handed to onChunk as it arrives, so
// execStream can deliver tokens while the CLI is still running;
// runSevyn is the accumulate-only wrapper, unchanged.
constexpr const char* kSevynCli = "/usr/local/bin/sevyn";

std::string runSevynStreaming(
    const std::string& cmdline,
    std::function<void(const std::string&)> onChunk) {
  std::vector<std::string> tokens;
  {
    std::string cur;
    bool inQuotes = false;
    bool haveToken = false;
    for (size_t i = 0; i < cmdline.size() && tokens.size() < 64; i++) {
      char c = cmdline[i];
      if (inQuotes && c == '\\' && i + 1 < cmdline.size() &&
          (cmdline[i + 1] == '"' || cmdline[i + 1] == '\\')) {
        cur += cmdline[i + 1];
        i++;
        haveToken = true;
        continue;
      }
      if (c == '"') {
        inQuotes = !inQuotes;
        haveToken = true;
        continue;
      }
      if (!inQuotes &&
          (c == ' ' || c == '\t' || c == '\n' || c == '\r')) {
        if (haveToken) {
          tokens.push_back(cur);
          cur.clear();
          haveToken = false;
        }
        continue;
      }
      cur += c;
      haveToken = true;
    }
    // 64 tokens: the M6 check writes long headless input files
    // through `sevyn files write` (18+ whitespace-separated tokens);
    // a 16-token cap silently dropped the last tap's coordinates, so
    // the login submit never fired and the failure looked like a dead
    // button.
    if (haveToken && tokens.size() < 64)
      tokens.push_back(cur);
  }
  if (tokens.empty() || tokens[0] != "sevyn")
    return "ERR only the sevyn command is allowed";
  // `sevyn install install` copies ~400 MiB (kernel + initramfs) onto
  // the new ESP and builds the data partition — a legitimate
  // long-running disk operation. Under TCG it takes well over the
  // 10 s exec deadline (on KVM it is ~5 s), so the host would SIGKILL
  // it with exit 124 and the install would never complete. Give the
  // install verb a 300 s deadline (matching the M11 check's termCmd
  // timeout); every other command keeps the 10 s limit so a hung
  // command still cannot block the UI for long.
  const bool isInstall =
      tokens.size() >= 3 && tokens[1] == "install" && tokens[2] == "install";
  // `sevyn net wifi connect` associates with the AP (up to a 30 s poll
  // for wpa_supplicant COMPLETED) and then brings up DHCP via udhcpc
  // (20 s cap) plus wpa_cli calls and save_config — on real hardware
  // association alone takes ~10 s, so the 10 s exec deadline SIGKILLs
  // it mid-association with exit 124 and Settings reports "Could not
  // connect" for secured and open networks alike. Scan takes ~4-5 s
  // and stays under the deadline, so it needs no carve-out. Give
  // connect a 150 s deadline: AKM scan (~5 s) + the M3-stall retry
  // ladder (3 rungs x 20 s waits + per-call wpa_cli timeouts) +
  // DHCP (20 s) + margin. 90 s was too tight — Jamaica 2026-12-16,
  // a wedged wpa_cli call inside rung 2 ate the whole budget and
  // the kill landed before rung 3 or any final error printed.
  const bool isWifiConnect = tokens.size() >= 4 && tokens[1] == "net" &&
                             tokens[2] == "wifi" && tokens[3] == "connect";
  // `sevyn ai ask` / `sevyn ai session` / `sevyn ai chat` wait on the
  // model: a round-trip routinely exceeds the 10 s exec deadline, so
  // the host would SIGKILL it with exit 124 and the ask would never
  // return (this hit the AI sidebar's one-shot asks, and Terminal
  // asks too — only fast-failing asks ever returned). Give the AI
  // verbs a 300 s deadline (matching muse-ai's own per-action
  // budget, D8); every other command keeps the 10 s limit.
  const bool isAi = tokens.size() >= 3 && tokens[1] == "ai" &&
                    (tokens[2] == "ask" || tokens[2] == "session" ||
                     tokens[2] == "chat");
  // `sevyn net download` streams a bundle to a file — a multi-MB
  // download over real Wi-Fi will not finish in the 10 s exec
  // deadline, so the host would SIGKILL it with exit 124 and the
  // download would never complete. Give the download verb a 90 s
  // deadline (the wifi-connect precedent); the verb itself enforces
  // 8 s per-operation socket timeouts.
  const bool isNetDownload = tokens.size() >= 3 && tokens[1] == "net" &&
                             tokens[2] == "download";
  // `sevyn net fetch --out-stage/--data-stage` is the staged-file
  // fetch/XHR transport: a multi-MB upload/download over real
  // Wi-Fi exceeds the 10 s exec deadline the same way download
  // does, so staged fetches share its 90 s deadline. Plain
  // (unstaged) net fetch keeps 10 s — socket.io long-polls are
  // held ~5 s by the server and must still die if truly hung.
  bool isStagedFetch = false;
  if (tokens.size() >= 3 && tokens[1] == "net" && tokens[2] == "fetch")
    for (const auto& t : tokens)
      if (t == "--out-stage" || t == "--data-stage")
        isStagedFetch = true;
  // `sevyn music dj load` downloads (station track over Wi-Fi) and
  // decodes the WHOLE track to RAM in audiod before it replies —
  // a multi-MB track routinely exceeds the 10 s exec deadline, so
  // the host SIGKILLed the CLI with exit 124 and the deck never
  // loaded (GF65 2026-12-20). audiod serves each client on its own
  // thread, so the long load blocks nothing else. Give dj load a
  // 180 s deadline (the wifi-connect precedent).
  const bool isDjLoad = tokens.size() >= 5 && tokens[1] == "music" &&
                        tokens[2] == "dj" && tokens[3] == "load";
  // `sevyn emulator install-pack` downloads the ~310 MB ARM
  // Emulator pack and extracts it — far past the 10 s deadline
  // (Kevon one-tap install, 2026-12-22). 900 s covers slow
  // Wi-Fi; the verb verifies sha256 before extracting, and a
  // hung download still dies at the deadline. `start` waits up
  // to 30 s for QEMU's VNC socket, so it gets 60 s.
  const bool isEmulatorInstall =
      tokens.size() >= 3 && tokens[1] == "emulator" &&
      tokens[2] == "install-pack";
  const bool isEmulatorStart =
      tokens.size() >= 3 && tokens[1] == "emulator" &&
      tokens[2] == "start";
  // `sevyn flash auto-flash/auto-restore` downloads + verifies
  // images then flashes over USB — minutes, far past 10 s; killing
  // mid-flash is the worst outcome. 900 s like emulator install.
  const bool isFlash = tokens.size() >= 3 && tokens[1] == "flash" &&
                       (tokens[2] == "auto-flash" ||
                        tokens[2] == "auto-restore");
  const int execTimeoutSec =
      (isEmulatorInstall || isFlash)
          ? 900
          : (isInstall
                 ? 300
                 : (isAi ? 300
                         : (isDjLoad
                                ? 180
                                : (isWifiConnect
                                       ? 150
                                       : (isNetDownload || isStagedFetch
                                              ? 90
                                              : (isEmulatorStart
                                                     ? 60
                                                     : 10))))));
  std::vector<char*> argv;
  for (auto& t : tokens)
    argv.push_back(t.data());
  argv.push_back(nullptr);
  int pipefd[2];
  if (pipe(pipefd) != 0)
    return "ERR cannot create pipe";
  pid_t pid = fork();
  if (pid < 0) {
    close(pipefd[0]);
    close(pipefd[1]);
    return "ERR fork failed";
  }
  if (pid == 0) {
    // Child: async-signal-safe calls only, then exec.
    close(pipefd[0]);
    int nullfd = open("/dev/null", O_RDONLY);
    if (nullfd >= 0)
      dup2(nullfd, STDIN_FILENO);
    dup2(pipefd[1], STDOUT_FILENO);
    dup2(pipefd[1], STDERR_FILENO);
    if (pipefd[1] > STDERR_FILENO)
      close(pipefd[1]);
    execv(kSevynCli, argv.data());
    const char* msg = "ERR cannot exec the sevyn CLI\n";
    (void)!write(STDERR_FILENO, msg, strlen(msg));
    _exit(127);
  }
  close(pipefd[1]);
  std::string out;
  char buf[4096];
  auto deadline = std::chrono::steady_clock::now() +
                  std::chrono::seconds(execTimeoutSec);
  int status = 0;
  bool timedOut = false;
  while (out.size() < 65536) {
    struct pollfd pfd = { .fd = pipefd[0], .events = POLLIN };
    auto now = std::chrono::steady_clock::now();
    if (now >= deadline) {
      timedOut = true;
      break;
    }
    int timeoutMs =
        (int)std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline - now)
            .count();
    int pr = poll(&pfd, 1, timeoutMs);
    if (pr < 0) {
      if (errno == EINTR)
        continue;
      break;
    }
    if (pr == 0) {
      timedOut = true;
      break;
    }
    ssize_t r = read(pipefd[0], buf, sizeof(buf));
    if (r < 0) {
      if (errno == EINTR)
        continue;
      break;
    }
    if (r == 0)
      break;
    out.append(buf, (size_t)r);
    // P9b: live output — hand each read to the caller as it arrives
    // (a raw pipe read, not a line). NULL keeps the old accumulate-
    // only behaviour.
    if (onChunk)
      onChunk(std::string(buf, (size_t)r));
  }
  if (timedOut)
    kill(pid, SIGKILL);
  while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
  }
  close(pipefd[0]);
  int code = 124;
  if (!timedOut) {
    if (WIFEXITED(status))
      code = WEXITSTATUS(status);
    else if (WIFSIGNALED(status))
      code = 128 + WTERMSIG(status);
  }
  // P4 passcode: the argv form of `lock set-passcode` carries the
  // codes on the command line (the Terminal app and Settings call
  // it because the child gets stdin /dev/null and no prompt can be
  // read there). The lock contract forbids the codes ever reaching
  // a log, and this EXEC line is the host log — so redact the
  // arguments here. The line shape is unchanged, so the harness's
  // EXEC assertions keep matching; only this verb is redacted
  // (other secrets-in-argv — Wi-Fi PSK, comms password — predate
  // this and still appear in the log). The child wipes its own
  // argv copy as well, so `ps` never shows the codes either.
  std::string logCmdline = cmdline;
  if (tokens.size() >= 3 && tokens[1] == "lock" &&
      tokens[2] == "set-passcode")
    logCmdline = "sevyn lock set-passcode <redacted>";
  // Passkey ceremonies: `passkey create|get|remove <passcode> …`
  // carries the device passcode in argv (Falcon consent prompt /
  // Settings removal, same stdin /dev/null constraint); redact it
  // the same way. `passkey status|list` carry no secret.
  if (tokens.size() >= 3 && tokens[1] == "passkey" &&
      (tokens[2] == "create" || tokens[2] == "get" ||
       tokens[2] == "remove"))
    logCmdline = "sevyn passkey " + tokens[2] + " <redacted>";
  // W7 Wave D: `comms livekit join <url> <token>` carries a
  // LiveKit JWT in argv; redact it from the EXEC log the same way.
  if (tokens.size() >= 4 && tokens[1] == "comms" &&
      tokens[2] == "livekit" && tokens[3] == "join")
    logCmdline = "sevyn comms livekit join <redacted>";
  // Matrix crypto setup: `comms crypto setup [recovery key...]`
  // carries the recovery key in argv; redact it the same way.
  if (tokens.size() >= 4 && tokens[1] == "comms" &&
      tokens[2] == "crypto" && tokens[3] == "setup")
    logCmdline = "sevyn comms crypto setup <redacted>";
  // Sevyn ID sign-in: `id exchange <code> <state>` and
  // `comms sevynid exchange <code> <state>` carry the single-use
  // authorization code in argv; redact both the same way.
  if (tokens.size() >= 3 && tokens[1] == "id" && tokens[2] == "exchange")
    logCmdline = "sevyn id exchange <redacted>";
  if (tokens.size() >= 4 && tokens[1] == "comms" &&
      tokens[2] == "sevynid" && tokens[3] == "exchange")
    logCmdline = "sevyn comms sevynid exchange <redacted>";
  // Sevyn Radio: `music dj load <deck> <url> <token>` carries the
  // account login token in argv; redact it the same way.
  if (isDjLoad && tokens.size() >= 7)
    logCmdline = "sevyn music dj load " + tokens[4] + " " + tokens[5] +
                 " <redacted>";
  logLine("EXEC %s -> %d", logCmdline.c_str(), code);
  return std::to_string(code) + "\n" + out;
}

// The one-shot run: the same CLI run with no live output.
std::string runSevyn(const std::string& cmdline) {
  return runSevynStreaming(cmdline, nullptr);
}

// --- Lock verification (P3): `sevyn lock verify-code` --------------------
// The lock client never sees the passcode record's salt or hash: it
// forks the sevyn CLI, writes the entered code to the child's stdin,
// and reads only the exit code (0 match, 1 mismatch, 2 no/corrupt
// record). The code never appears in argv (ps), in any log line, or
// in the child's output (verify-code prints nothing). The local
// copy is wiped before returning. Runs synchronously on the JS
// thread — one check costs ~100 ms (50,000 hash iterations), fast
// enough that the pad never feels stuck. Returns 0 (match),
// 1 (mismatch), 2 (no/corrupt record, or the child could not run —
// fail closed, never a match).
int runLockVerify(std::string code) {
  int result = 2;
  int inPipe[2];
  if (pipe(inPipe) != 0) {
    std::fill(code.begin(), code.end(), '\0');
    return 2;
  }
  pid_t pid = fork();
  if (pid < 0) {
    close(inPipe[0]);
    close(inPipe[1]);
    std::fill(code.begin(), code.end(), '\0');
    return 2;
  }
  if (pid == 0) {
    // Child: async-signal-safe calls only, then exec. stdin is the
    // pipe (the code); stdout/stderr go to /dev/null — verify-code
    // prints nothing, and a secret must never reach a log even by
    // accident.
    close(inPipe[1]);
    int nullfd = open("/dev/null", O_WRONLY);
    if (nullfd >= 0) {
      dup2(nullfd, STDOUT_FILENO);
      dup2(nullfd, STDERR_FILENO);
    }
    dup2(inPipe[0], STDIN_FILENO);
    if (inPipe[0] > STDERR_FILENO)
      close(inPipe[0]);
    execl(kSevynCli, "sevyn", "lock", "verify-code", (char*)nullptr);
    _exit(127);
  }
  close(inPipe[0]);
  std::string input = code + "\n";
  std::fill(code.begin(), code.end(), '\0');
  size_t off = 0;
  while (off < input.size()) {
    ssize_t w = write(inPipe[1], input.data() + off, input.size() - off);
    if (w < 0) {
      if (errno == EINTR)
        continue;
      break;
    }
    off += (size_t)w;
  }
  std::fill(input.begin(), input.end(), '\0');
  close(inPipe[1]);
  // The hash costs ~100 ms; 10 s is the same backstop runSevyn
  // gives a fast command. A wedged child is killed and reported
  // as an error (fail closed), never as a match.
  int status = 0;
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::seconds(10);
  bool done = false;
  while (!done) {
    pid_t r = waitpid(pid, &status, WNOHANG);
    if (r == pid) {
      done = true;
    } else if (r < 0 && errno != EINTR) {
      break;
    } else if (std::chrono::steady_clock::now() >= deadline) {
      kill(pid, SIGKILL);
      while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
      }
      break;
    } else {
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
  }
  if (done) {
    if (WIFEXITED(status)) {
      int c = WEXITSTATUS(status);
      result = (c == 0 || c == 1 || c == 2) ? c : 2;
    } else {
      result = 2;
    }
  }
  return result;
}

// Escalating wrong-code delays (D-L3, iOS shape, seconds): after the
// 1st wrong code 1 s, 2nd 5 s, 3rd 15 s, 4th 1 min, 5th+ 5 min. No
// erase, ever. Enforced in the client (see Sevyn.verifyPasscode), so
// a second attempt inside the window never reaches `sevyn lock
// verify-code` at all — the QEMU check observes exactly that: no
// fresh verify line for the refused attempt.
constexpr int kLockDelaysSec[] = {1, 5, 15, 60, 300};

// --- Sevyn.execAsync: the same CLI run, off the JS thread ---------
// Sevyn.exec is synchronous: a 5 s socket.io long-poll blocks the JS
// thread for 5 s, and back-to-back polls starve the app (the feed
// never paints, taps land on stale layouts). execAsync returns a JS
// Promise instead: a worker thread runs runSevyn (self-contained,
// fork/exec/wait) and posts {resolve, result} to a completion queue
// the main loop drains on the JS thread, where resolve is called.
// The resolve function stays alive via the Promise the JS side holds
// (the shim's request chain), so the C++ copy is only an alias.
// The queue is file-static (one host per process) so a worker never
// captures the RnHost — a detached thread must not dangle `this` if
// the host exits while a command is still running.
struct ExecCompletion {
  // P9b: one FIFO queue carries both event kinds, in order. A
  // resolve event calls fn (the Promise resolve) with the final
  // "<exit-code>\n<output>"; a chunk event calls fn (the
  // execStream onChunk) with one stdout read. The worker pushes
  // chunks in read order and the resolve last, so a chunk can never
  // land after the resolve. The jsi::Function handles are only ever
  // called on the JS thread, never on the worker — the worker only
  // moves them into the queue. fn is shared, not owned: a
  // jsi::Function is move-only, but one onChunk is called once
  // per chunk, so it must survive across many queue entries —
  // a shared_ptr is copied per event, never the function
  // itself. (A resolve is moved in once, so it never shares.)
  // Same pattern as measureFuncs_ below.
  std::shared_ptr<jsi::Function> fn;
  std::string data;
  bool isChunk = false;
};
std::mutex g_execMutex;
std::queue<ExecCompletion> g_execCompletions;

// --- Sevyn.subscribeComms: commsd push events, off the JS thread ----
// Like the exec completion queue above: the CommsClient reader thread
// only moves events into this queue (never touches the runtime); the
// main loop drains it on the JS thread (drainCommsEvents) and calls
// the subscriber's onEvent with one object per event. Each queue
// entry carries its subscription's callback (shared_ptr — the
// jsi::Function is move-only, the #364 execStream lesson) plus an
// `active` flag the unsubscribe function clears, so events queued
// before the unsubscribe never call a dead callback.
struct CommsQueueEvent {
  std::shared_ptr<jsi::Function> fn;
  std::shared_ptr<std::atomic<bool>> active;
  CommsEvent event;
};
std::mutex g_commsMutex;
std::queue<CommsQueueEvent> g_commsQueue;

// --- Sevyn.subscribeGamepad: sevyn-gamepadd WATCH events ----------
// Same shape as the comms queue above: the GamepadWatchClient reader
// thread only moves events into this queue (never touches the
// runtime); the main loop drains it on the JS thread
// (drainGamepadEvents), calls the subscriber's onEvent, and also
// emits the event on the RN DeviceEventEmitter as "sevynGamepad"
// when the bundle has one. Button/axis events can arrive at pad
// rate, so the queue is capped: past the cap the oldest events are
// dropped (a stalled JS thread must not grow memory without bound;
// the app re-snapshots with Sevyn.gamepads()).
struct GamepadQueueEvent {
  std::shared_ptr<jsi::Function> fn;
  std::shared_ptr<std::atomic<bool>> active;
  GamepadEvent event;
  // onGamepadButton subscriptions get derived button edges only.
  bool buttonOnly = false;
};
std::mutex g_gamepadMutex;
std::queue<GamepadQueueEvent> g_gamepadQueue;
constexpr size_t kMaxQueuedGamepadEvents = 1024;

// SevynOS v2 — the JS `WebSocket` global for the RN runtime.
//
// Inserted into v2/rn/host/sevyn-rn-host.cc (anonymous namespace,
// after the comms queue) by the websocket PR. The host WebSocket
// client (sevyn-websocket.{h,cc}) does the network on its own reader
// thread and pushes WsEvents into g_wsQueue; the main loop drains
// them on the JS thread (RnHost::drainWsEvents, next to
// drainCommsEvents) and calls the socket's on* handler. The reader
// thread never touches the JS runtime — the same rule as the comms
// queue.
//
// Mirrors React Native's WebSocket API (the shape socket.io-client
// and livekit-client use): new WebSocket(url[, protocols]), send,
// close, onopen/onmessage/onerror/onclose, readyState, binaryType,
// addEventListener/removeEventListener. The readyState constants
// (CONNECTING 0, OPEN 1, CLOSING 2, CLOSED 3) are set on the
// constructor, as in browsers / RN.
//
// GC note (same alias pattern as the comms/exec queues): the on*
// handlers are stored as jsi::Value in the C++ state, and the JS
// side (socket.io-client / the app) holds the real reference — the
// C++ copy is only an alias, read on the JS thread at drain time.
// The JS WebSocket object itself is likewise an alias (jsObject),
// rooted by the user's `ws` variable. When the JS object is
// collected, the HostObject is destroyed, which aborts the socket
// and drops any queued events (the drain's weak_ptr has expired).

// One WebSocket's JS-side state. Only ever touched on the JS thread
// (set, the methods, the drain) — the reader thread's
// callback only captures a weak_ptr to it and pushes to g_wsQueue.
struct WsJsState {
  std::weak_ptr<WsClient> client;
  // Alias to the JS WebSocket object (rooted by the user's `ws`).
  // Used for the event objects' `target`. A Value, not an Object:
  // jsi::Object has no default ctor, so an Object member would make
  // WsJsState non-default-constructible — and the state must be
  // make_shared before the JS object exists.
  jsi::Value jsObject;
  std::string url;
  std::string protocol;  // the accepted subprotocol ("" until open)
  std::string binaryType = "arraybuffer";
  int readyState = 0;  // 0 CONNECTING, 1 OPEN, 2 CLOSING, 3 CLOSED
  jsi::Value onopen = jsi::Value::undefined();
  jsi::Value onmessage = jsi::Value::undefined();
  jsi::Value onerror = jsi::Value::undefined();
  jsi::Value onclose = jsi::Value::undefined();
};

// The pending events for all WebSockets, queued by the reader
// threads and drained on the JS thread (same shape as g_commsQueue).
struct WsQueueEvent {
  std::weak_ptr<WsJsState> state;
  WsEvent event;
};
std::mutex g_wsMutex;
std::queue<WsQueueEvent> g_wsQueue;

// An ArrayBuffer's backing store for a received binary message
// (jsi::ArrayBuffer only takes a MutableBuffer).
class WsArrayBuffer : public jsi::MutableBuffer {
 public:
  explicit WsArrayBuffer(std::vector<uint8_t> data)
      : data_(std::move(data)) {}
  size_t size() const override { return data_.size(); }
  uint8_t* data() override { return data_.data(); }

 private:
  std::vector<uint8_t> data_;
};

// The HostObject behind one JS WebSocket. get returns the
// live values (url/protocol/binaryType/readyState/on*) and a fresh
// host function for each method; set stores the on*
// handlers and binaryType. Anything else is ignored (a HostObject
// has no property bag).
class WsHostObject : public jsi::HostObject {
 public:
  explicit WsHostObject(std::shared_ptr<WsJsState> state)
      : state_(std::move(state)) {}

  ~WsHostObject() override {
    // The socket is closed when the JS object is collected: the
    // client aborts (hard close, no events — the drain's weak_ptr
    // has expired by then, so nothing would be delivered anyway).
    if (auto client = state_->client.lock())
      client->abort();
  }

  std::vector<jsi::PropNameID> getPropertyNames(
      jsi::Runtime& rt) override {
    std::vector<jsi::PropNameID> names;
    for (const char* n :
         {"url", "protocol", "binaryType", "readyState", "onopen",
          "onmessage", "onerror", "onclose", "send", "close",
          "addEventListener", "removeEventListener"})
      names.push_back(jsi::PropNameID::forAscii(rt, n));
    return names;
  }

  jsi::Value get(jsi::Runtime& rt,
                 const jsi::PropNameID& name) override {
    std::string n = name.utf8(rt);
    if (n == "url")
      return jsi::String::createFromUtf8(rt, state_->url);
    if (n == "protocol")
      return jsi::String::createFromUtf8(rt, state_->protocol);
    if (n == "binaryType")
      return jsi::String::createFromUtf8(rt, state_->binaryType);
    if (n == "readyState")
      return jsi::Value(state_->readyState);
    if (n == "onopen")
      return jsi::Value(rt, state_->onopen);
    if (n == "onmessage")
      return jsi::Value(rt, state_->onmessage);
    if (n == "onerror")
      return jsi::Value(rt, state_->onerror);
    if (n == "onclose")
      return jsi::Value(rt, state_->onclose);
    if (n == "send")
      return makeSend(rt);
    if (n == "close")
      return makeClose(rt);
    if (n == "addEventListener")
      return makeAddEventListener(rt);
    if (n == "removeEventListener")
      return makeRemoveEventListener(rt);
    return jsi::Value::undefined();
  }

  void set(jsi::Runtime& rt, const jsi::PropNameID& name,
           const jsi::Value& value) override {
    std::string n = name.utf8(rt);
    if (n == "onopen")
      state_->onopen = jsi::Value(rt, value);
    else if (n == "onmessage")
      state_->onmessage = jsi::Value(rt, value);
    else if (n == "onerror")
      state_->onerror = jsi::Value(rt, value);
    else if (n == "onclose")
      state_->onclose = jsi::Value(rt, value);
    else if (n == "binaryType" && value.isString()) {
      std::string t = value.asString(rt).utf8(rt);
      if (t == "arraybuffer" || t == "blob")
        state_->binaryType = t;
    }
  }

 private:
  // send(data): string → text frame; ArrayBuffer → binary frame.
  // Throws InvalidStateError before open (RN's behaviour); a send
  // after close is a no-op. Blob / TypedArray are follow-ups (see
  // NOTES.md) — they are silently ignored, never a crash.
  jsi::Function makeSend(jsi::Runtime& rt) {
    std::weak_ptr<WsJsState> weakState = state_;
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "send"), 1,
        [weakState](jsi::Runtime& rt2, const jsi::Value&,
                    const jsi::Value* args, size_t count) {
          auto state = weakState.lock();
          if (!state)
            return jsi::Value::undefined();
          auto client = state->client.lock();
          if (!client || count < 1)
            return jsi::Value::undefined();
          if (state->readyState == 0)
            throw jsi::JSError(rt2, "WebSocket is not open");
          if (state->readyState != 1)
            return jsi::Value::undefined();
          if (args[0].isString()) {
            client->sendText(args[0].asString(rt2).utf8(rt2));
          } else if (args[0].isObject()) {
            jsi::Object obj = args[0].asObject(rt2);
            if (obj.isArrayBuffer(rt2)) {
              jsi::ArrayBuffer buf = obj.getArrayBuffer(rt2);
              client->sendBinary(buf.data(rt2), buf.size(rt2));
            }
          }
          return jsi::Value::undefined();
        });
  }

  // close(code, reason): starts the close handshake and moves to
  // CLOSING; the Close event moves to CLOSED. A second close() is a
  // no-op (the client guards it too).
  jsi::Function makeClose(jsi::Runtime& rt) {
    std::weak_ptr<WsJsState> weakState = state_;
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "close"), 2,
        [weakState](jsi::Runtime& rt2, const jsi::Value&,
                    const jsi::Value* args, size_t count) {
          auto state = weakState.lock();
          if (!state)
            return jsi::Value::undefined();
          auto client = state->client.lock();
          if (!client || state->readyState == 3)
            return jsi::Value::undefined();
          uint16_t code = 1000;
          std::string reason;
          if (count >= 1 && args[0].isNumber())
            code = static_cast<uint16_t>(args[0].asNumber());
          if (count >= 2 && args[1].isString())
            reason = args[1].asString(rt2).utf8(rt2);
          state->readyState = 2;  // CLOSING
          client->close(code, reason);
          return jsi::Value::undefined();
        });
  }

  // addEventListener(type, listener): sets the on* property for the
  // type. One handler per type — the DOM multi-listener model is a
  // follow-up (socket.io-client and livekit-client use the on*
  // properties, so this is a bonus, not the critical path).
  jsi::Function makeAddEventListener(jsi::Runtime& rt) {
    std::weak_ptr<WsJsState> weakState = state_;
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "addEventListener"), 2,
        [weakState](jsi::Runtime& rt2, const jsi::Value&,
                    const jsi::Value* args, size_t count) {
          auto state = weakState.lock();
          if (!state || count < 2 || !args[0].isString())
            return jsi::Value::undefined();
          std::string type = args[0].asString(rt2).utf8(rt2);
          if (type == "open")
            state->onopen = jsi::Value(rt2, args[1]);
          else if (type == "message")
            state->onmessage = jsi::Value(rt2, args[1]);
          else if (type == "error")
            state->onerror = jsi::Value(rt2, args[1]);
          else if (type == "close")
            state->onclose = jsi::Value(rt2, args[1]);
          return jsi::Value::undefined();
        });
  }

  // removeEventListener(type, listener): clears the on* property
  // only when the stored handler is strictly equal to `listener`.
  jsi::Function makeRemoveEventListener(jsi::Runtime& rt) {
    std::weak_ptr<WsJsState> weakState = state_;
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "removeEventListener"), 2,
        [weakState](jsi::Runtime& rt2, const jsi::Value&,
                    const jsi::Value* args, size_t count) {
          auto state = weakState.lock();
          if (!state || count < 2 || !args[0].isString())
            return jsi::Value::undefined();
          std::string type = args[0].asString(rt2).utf8(rt2);
          jsi::Value* slot = nullptr;
          if (type == "open")
            slot = &state->onopen;
          else if (type == "message")
            slot = &state->onmessage;
          else if (type == "error")
            slot = &state->onerror;
          else if (type == "close")
            slot = &state->onclose;
          if (slot != nullptr &&
              jsi::Value::strictEquals(rt2, *slot, args[1]))
            *slot = jsi::Value::undefined();
          return jsi::Value::undefined();
        });
  }

  std::shared_ptr<WsJsState> state_;
};

// Install the `WebSocket` global on the runtime. The constructor
// takes (url[, protocols]) — protocols as a string or an array of
// strings. A bad URL does not throw here: the client fails
// asynchronously (Error + Close 1006), so the socket is born
// CONNECTING and the app sees the failure through onerror/onclose,
// like the browser. The Origin header is the platform's
// ("https://sevynos.local") — socket.io and LiveKit servers accept
// any Origin by default; a server that validates Origin sees a
// SevynOS client, not a missing header.
void installWebSocketApi(jsi::Runtime& rt) {
  auto websocketCtor = jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, "WebSocket"), 1,
      [](jsi::Runtime& rt2, const jsi::Value& thisValue,
         const jsi::Value* args, size_t count) {
        if (count < 1 || !args[0].isString())
          throw jsi::JSError(
              rt2, "WebSocket constructor requires a URL string");
        std::string url = args[0].asString(rt2).utf8(rt2);
        std::vector<std::string> protocols;
        if (count >= 2) {
          if (args[1].isString()) {
            protocols.push_back(args[1].asString(rt2).utf8(rt2));
          } else if (args[1].isObject() &&
                     args[1].asObject(rt2).isArray(rt2)) {
            jsi::Array arr = args[1].asObject(rt2).asArray(rt2);
            for (size_t i = 0; i < arr.size(rt2); i++) {
              jsi::Value v = arr.getValueAtIndex(rt2, i);
              if (v.isString())
                protocols.push_back(v.asString(rt2).utf8(rt2));
            }
          }
        }
        auto state = std::make_shared<WsJsState>();
        state->url = url;
        auto hostObj = std::make_shared<WsHostObject>(state);
        jsi::Object jsObj =
            jsi::Object::createFromHostObject(rt2, hostObj);
        // `new` gives a fresh `this` whose prototype is
        // WebSocket.prototype — transfer it to the HostObject-backed
        // object so `ws instanceof WebSocket` is true (without this,
        // the object has Object.prototype). Called without `new`,
        // `this` is not an object (strict mode) and the wiring is
        // skipped.
        if (thisValue.isObject()) {
          jsi::Object objectCtor =
              rt2.global().getPropertyAsObject(rt2, "Object");
          jsi::Function getProto = objectCtor.getPropertyAsFunction(
              rt2, "getPrototypeOf");
          jsi::Function setProto = objectCtor.getPropertyAsFunction(
              rt2, "setPrototypeOf");
          jsi::Value proto = getProto.call(rt2, thisValue);
          setProto.call(rt2, jsObj, proto);
        }
        state->jsObject = std::move(jsObj);
        std::vector<std::pair<std::string, std::string>> headers;
        headers.push_back({"Origin", "https://sevynos.local"});
        std::weak_ptr<WsJsState> weakState = state;
        auto client = WsClient::connect(
            url, protocols, headers, [weakState](WsEvent event) {
              std::lock_guard<std::mutex> lk(g_wsMutex);
              g_wsQueue.push(
                  WsQueueEvent{weakState, std::move(event)});
            });
        state->client = client;
        // #417 probe observability: the host constructor is the only
        // WebSocket constructor that logs here — if this line never
        // appears, `new WebSocket` never reached the host client.
        // (RN's class would throw on require instead and fail the
        // mount loudly, so a silent run with no line here means the
        // render never constructed a socket at all.)
        logLine("HOST WebSocket created url=%s", url.c_str());
        return jsi::Value(rt2, state->jsObject);
      });
  // readyState constants on the constructor, as in browsers / RN.
  websocketCtor.setProperty(rt, "CONNECTING", jsi::Value(0));
  websocketCtor.setProperty(rt, "OPEN", jsi::Value(1));
  websocketCtor.setProperty(rt, "CLOSING", jsi::Value(2));
  websocketCtor.setProperty(rt, "CLOSED", jsi::Value(3));
  rt.global().setProperty(rt, "WebSocket", websocketCtor);
}

// Build a Promise<string> whose executor runs `work` on a detached
// thread and resolves with its result through the completion queue
// above (drained on the JS thread by drainExecCompletions). Used by
// the Sevyn.audio* host functions: a socket roundtrip must never
// block the JS thread. `work` runs off the JS thread and must not
// touch the runtime or capture `this` — capture plain values only
// (the audio client is copied, not shared).
jsi::Value makeAsyncPromise(jsi::Runtime& rt,
                            std::function<std::string()> work) {
  auto promiseCtor = rt.global().getPropertyAsFunction(rt, "Promise");
  auto executor = jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, "sevynAsyncExecutor"), 2,
      [work](jsi::Runtime& rt2, const jsi::Value&,
             const jsi::Value* eargs, size_t ecount) {
        if (ecount < 1)
          return jsi::Value::undefined();
        jsi::Function resolve = eargs[0].asObject(rt2).asFunction(rt2);
        // Detached worker: the work blocks (socket roundtrip, up to
        // the client timeout). It never touches the runtime, and the
        // completion queue is file-static, so nothing here can dangle.
        std::thread([work, resolve = std::move(resolve)]() mutable {
          std::string result = work();
          std::lock_guard<std::mutex> lk(g_execMutex);
          g_execCompletions.push(
              ExecCompletion{std::make_shared<jsi::Function>(std::move(resolve)), std::move(result)});
        }).detach();
        return jsi::Value::undefined();
      });
  // Construct (not call): Promise(...) without `new` throws
  // "Promises must be constructed via new" in Hermes.
  jsi::Value executorValue(std::move(executor));
  return promiseCtor.callAsConstructor(rt, {std::move(executorValue)});
}

// appd CLOSE is SIGTERM: route it through the same clean exit
// as the window X so media cleanup runs (default SIGTERM killed
// the host outright and left daemon playback running). Apps only;
// the shell/lock keep default signal behavior.
std::atomic<bool>* g_appExitRequested = nullptr;
void onAppTerminateSignal(int) {
  if (g_appExitRequested != nullptr)
    g_appExitRequested->store(true);
}

// --- Gamepad JS shaping -------------------------------------------------
// sevyn-gamepadd replies are JSON lines; the host parses them with
// the runtime's own JSON.parse (no JSON parser in C++ — the same
// reason the manifest is string-scanned) and reshapes daemon pads
// into the RN API shape the shell/settings/apps consume:
//   {index, id, name, connected, battery (percent|null),
//    batteryCharging, buttons: boolean[17], buttonValues: number[17],
//    axes: number[4], mapping, rumble, vendor, product, timestamp}
// Daemon pads carry counts in buttons/axes and the live state in
// button_values/button_pressed/axis_values (LIST has no state;
// STATE and WATCH pads do) — normalizeGamepadPad hides that split.
jsi::Value parseJsonLine(jsi::Runtime& rt, const std::string& line) {
  jsi::Object json = rt.global().getPropertyAsObject(rt, "JSON");
  jsi::Function parse = json.getPropertyAsFunction(rt, "parse");
  return parse.call(rt, jsi::String::createFromUtf8(rt, line));
}

// The daemon's {ok:false,error} message, or "" when the reply is
// not an error reply.
std::string gamepadReplyError(jsi::Runtime& rt, const jsi::Value& v) {
  if (!v.isObject())
    return "bad reply";
  jsi::Object o = v.asObject(rt);
  jsi::Value ok = o.getProperty(rt, "ok");
  if (!ok.isBool() || ok.getBool())
    return "";
  jsi::Value err = o.getProperty(rt, "error");
  return err.isString() ? err.asString(rt).utf8(rt) : "gamepad error";
}

jsi::Array gamepadNumberArray(jsi::Runtime& rt, const jsi::Value& v,
                              size_t count) {
  jsi::Array out(rt, count);
  for (size_t i = 0; i < count; i++) {
    double n = 0;
    if (v.isObject() && v.asObject(rt).isArray(rt)) {
      jsi::Array arr = v.asObject(rt).getArray(rt);
      if (i < arr.size(rt)) {
        jsi::Value e = arr.getValueAtIndex(rt, i);
        if (e.isNumber())
          n = e.asNumber();
      }
    }
    out.setValueAtIndex(rt, i, jsi::Value(n));
  }
  return out;
}

// One daemon pad object -> the RN API pad shape. `state` (the STATE
// reply's pad, when gamepads() merged it in) wins for the live
// fields; pass the same object twice when it already has state.
jsi::Object normalizeGamepadPad(jsi::Runtime& rt, const jsi::Object& pad,
                                const jsi::Object& state) {
  jsi::Object o(rt);
  auto numProp = [&](const jsi::Object& src, const char* name,
                     double fallback) {
    jsi::Value v = src.getProperty(rt, name);
    return v.isNumber() ? v.asNumber() : fallback;
  };
  auto strProp = [&](const jsi::Object& src, const char* name) {
    jsi::Value v = src.getProperty(rt, name);
    return v.isString() ? v.asString(rt).utf8(rt) : std::string();
  };
  o.setProperty(rt, "index", numProp(pad, "index", -1));
  std::string name = strProp(pad, "name");
  std::string id = strProp(pad, "id");
  o.setProperty(rt, "id", (name.empty() ? id : name).c_str());
  o.setProperty(rt, "name", name.c_str());
  jsi::Value connected = pad.getProperty(rt, "connected");
  o.setProperty(rt, "connected",
                !connected.isBool() || connected.getBool());
  // Battery: daemon {level: 0..1, charging, status} | null ->
  // percent | null (+ charging when known).
  jsi::Value battery = state.getProperty(rt, "battery");
  if (!battery.isObject())
    battery = pad.getProperty(rt, "battery");
  if (battery.isObject()) {
    jsi::Object b = battery.asObject(rt);
    jsi::Value level = b.getProperty(rt, "level");
    if (level.isNumber())
      o.setProperty(rt, "battery", level.asNumber() * 100.0);
    else
      o.setProperty(rt, "battery", jsi::Value::null());
    jsi::Value charging = b.getProperty(rt, "charging");
    if (charging.isBool())
      o.setProperty(rt, "batteryCharging", charging.getBool());
  } else {
    o.setProperty(rt, "battery", jsi::Value::null());
  }
  // Buttons: boolean[17] for consumers that only care pressed/not,
  // buttonValues keeps the analog 0..1 (triggers).
  jsi::Value values = state.getProperty(rt, "button_values");
  jsi::Value pressed = state.getProperty(rt, "button_pressed");
  o.setProperty(rt, "buttonValues", gamepadNumberArray(rt, values, 17));
  jsi::Array buttons(rt, 17);
  for (size_t i = 0; i < 17; i++) {
    bool down = false;
    if (pressed.isObject() && pressed.asObject(rt).isArray(rt)) {
      jsi::Array arr = pressed.asObject(rt).getArray(rt);
      if (i < arr.size(rt)) {
        jsi::Value e = arr.getValueAtIndex(rt, i);
        down = e.isBool() && e.getBool();
      }
    } else if (values.isObject() && values.asObject(rt).isArray(rt)) {
      jsi::Array arr = values.asObject(rt).getArray(rt);
      if (i < arr.size(rt)) {
        jsi::Value e = arr.getValueAtIndex(rt, i);
        down = e.isNumber() && e.asNumber() > 0.5;
      }
    }
    buttons.setValueAtIndex(rt, i, jsi::Value(down));
  }
  o.setProperty(rt, "buttons", buttons);
  o.setProperty(rt, "axes",
                gamepadNumberArray(
                    rt, state.getProperty(rt, "axis_values"), 4));
  o.setProperty(rt, "mapping", strProp(pad, "mapping").c_str());
  jsi::Value rumble = pad.getProperty(rt, "rumble");
  o.setProperty(rt, "rumble", rumble.isBool() && rumble.getBool());
  o.setProperty(rt, "vendor", numProp(pad, "vendor", 0));
  o.setProperty(rt, "product", numProp(pad, "product", 0));
  o.setProperty(rt, "timestamp", numProp(state, "timestamp_ms", 0));
  return o;
}

class RnHost {
 public:
  RnHost(int width, int height, std::string bundle, std::string appId,
         std::string appName, std::string appColor, std::string appGlyph,
         std::set<std::string> permissions, bool headless = false,
         int headlessSeconds = 0, std::string headlessOut = "",
         std::string headlessInput = "", std::string openFile = "",
         std::string rendererOverride = "", bool lockMode = false,
         int lockDieAfterMs = 0, bool overlayMode = false,
         std::string slot = "", std::string dockPosition = "bottom",
         bool noWindowHeader = false)
      : width_(width),
        height_(height),
        bundle_(std::move(bundle)),
        appId_(std::move(appId)),
        appName_(std::move(appName)),
        appColor_(std::move(appColor)),
        appGlyph_(std::move(appGlyph)),
        permissions_(std::move(permissions)),
        headless_(headless),
        headlessSeconds_(headlessSeconds),
        headlessOut_(std::move(headlessOut)),
        headlessInput_(std::move(headlessInput)),
        openFile_(std::move(openFile)),
        rendererOverride_(std::move(rendererOverride)),
        lockMode_(lockMode),
        lockDieAfterMs_(lockDieAfterMs),
        overlayMode_(overlayMode),
        slot_(std::move(slot)),
        dockPosition_(std::move(dockPosition)),
        noWindowHeader_(noWindowHeader) {}

  // Stop the subscriber threads FIRST, while every member their
  // handlers touch (statusMutex_/statusQueue_/statusSnapshot_,
  // appEventMutex_/appEventQueue_) is still alive. Members are
  // destroyed in reverse declaration order, so without this a thread
  // could fire its handler on already destroyed members during
  // teardown — seen in CI as a segfault when a STATUS broadcast
  // arrived while the host was exiting.
  ~RnHost() {
    // Stop the comms subscribers FIRST: their reader threads only
    // queue events, but a queued event's callback must never fire
    // into a destroyed runtime. Clearing joins every reader thread.
    commsClients_.clear();
    gamepadWatchers_.clear();
    // Gap unit 18: clear the text-input flag before the control
    // server stops — the compositor's record-removal on disconnect
    // is the backstop, not the mechanism.
    setTextInputActive(false);
    if (runtimeControl_)
      runtimeControl_->stop();
    if (appClient_)
      appClient_->stop();
    if (status_)
      status_->stop();
    // Free the Yoga tree and the Wayland display BEFORE the Hermes
    // runtime is destroyed (it is a later member, so implicit
    // destruction would free them after it). Yoga nodes hold measure
    // lambdas capturing shared_ptr<jsi::Function>; releasing the last
    // copy into a dead runtime segfaults — seen in CI run 42362676981
    // as a browser segfault on window-close exit (the only path that
    // runs a clean teardown; SIGTERM kills never reach this code).
    yoga_.reset();
    wayland_.reset();
    // The Fabric runtime holds a RuntimeExecutor into the Hermes
    // runtime; destroy it first too (it is a later member than
    // runtime_, so implicit destruction already does this — the
    // explicit reset is for the same reason as above: be explicit
    // about the order the teardown depends on).
    fabric_.reset();
  }

  int run();
  void stopOwnedMediaOnExit();
  bool reloadRequested() const { return reloadRequested_.load(); }

 private:
  // Lock blackout fix: a fatal exit after the lock engaged must
  // release it (fail open) instead of stranding a black locked
  // session. Logs the stage, releases via Wayland::failOpenUnlock
  // (a no-op outside lock mode / when already released), and
  // returns the exit code so call sites read
  // `return failOpenLock(1, "...");`.
  int failOpenLock(int code, const char* reason);
  void installSevyn(jsi::Runtime& rt);
  void installTimers(jsi::Runtime& rt);
  void fireDueTimers(jsi::Runtime& rt);
  double nowMs() const;
  void installYoga(jsi::Runtime& rt, jsi::Object& sevyn);
  void applyStyle(jsi::Runtime& rt, int nodeId, const jsi::Object& style);
  void applyDimension(jsi::Runtime& rt, int nodeId, const char* key,
                      const jsi::Value& v,
                      void (YogaBridge::*point)(int, float),
                      void (YogaBridge::*percent)(int, float),
                      void (YogaBridge::*autoFn)(int) = nullptr);
  void applyEdge(jsi::Runtime& rt, int nodeId, const char* key,
                 const jsi::Value& v, bool isMargin);
  std::vector<DrawOp> parseOps(jsi::Runtime& rt, const jsi::Value& opsValue);
  // Present one DrawOp list (B1c): rebuild the hit-test list from the
  // ops, restrict the shell input region when fullscreen, then dump /
  // log headless or present on Wayland. Shared by the reconciler's
  // Sevyn.present host function and the Fabric mount's present
  // callback — one present path for both renderers.
  void doPresent(const std::vector<DrawOp>& ops, uint32_t bg);
  void dispatchPointer(const std::string& type, double x, double y,
                       uint32_t button, bool pressed,
                       const KeyModifiers& modifiers);
  // File drag (gap unit 15): forward a Wayland drag event to the
  // renderer's onDragDrop handler; returns whether JS consumed it
  // (the host uses it for the protocol replies).
  bool dispatchDragDrop(const Wayland::DragEvent& ev);
  void dispatchScroll(double x, double y, double dx, double dy);
  // Raw multi-touch (nav slice): one wl_touch point change. Fabric
  // apps get real multi-touch TouchEvents (pinch/rotation can
  // finally fire); reconciler/shell keep the tap-as-click pointer
  // translation in the Wayland layer and never see this.
  void dispatchTouch(const std::string& type, int id, double x, double y);
  void dispatchKey(uint32_t key, bool pressed,
                   const KeyModifiers& modifiers);
  // M9 surface resize: update the host size, Sevyn.width/height,
  // and the JS size handler (the renderer re-lays out + presents).
  void dispatchSize(int width, int height);
  // Dimensions update path (resize fix): emit the vendored Dimensions
  // module's 'didUpdateDimensions' device event so useWindowDimensions
  // subscribers re-render at the new size. A no-op when the emitter
  // global is absent (bundle not evaluated yet).
  void emitDimensionsUpdate(jsi::Runtime& rt, int width, int height);
  // Window-state change: update windowState_, the Sevyn.windowState
  // property, and the JS onWindowState handler (the renderer's
  // window-state store re-renders the title bar). emitWindowStateEvent
  // fires the handler with the full triple (state + fullscreen +
  // active), deduped; setWindowState calls it after any string change.
  void setWindowState(const std::string& state);
  void emitWindowStateEvent();
  // Safe-area / window metrics (real-not-shims nav slice): the host
  // is the only side that knows the window mode, so it computes the
  // insets and publishes them as Sevyn.safeAreaInsets +
  // Sevyn.topBarHeight + Sevyn.windowFullscreen/windowActive, and
  // pushes every change to the JS Sevyn.onWindowMetrics handler.
  // Insets truth table (32px shell top bar, exclusive zone 32):
  //   app normal/maximized: zero — a maximized window fills the
  //     work area BELOW the top bar, a normal window owns its
  //     chrome; nothing overlaps the content.
  //   app fullscreen: zero, except top=32 while the top-edge
  //     reveal shows the bar over the content.
  //   shell: top=32 (its surface is full-screen under its own bar).
  //   lock/overlay: zero (lock owns the screen; the overlay's
  //     margin-top already clears the bar).
  struct SafeAreaInsets { double top = 0, bottom = 0, left = 0, right = 0; };
  SafeAreaInsets safeAreaInsets() const;
  double topBarHeight() const;
  // Refresh the Sevyn.* metric properties from current state.
  void publishWindowMetrics(jsi::Runtime& rt);
  // Deduped push to the onWindowMetrics handler (resize + state).
  void emitWindowMetrics();
  // Gap unit 18: report whether this window has a focused text
  // field to the compositor (`text-input-active`). Sends only on a
  // change; true when the state was already that value or the op
  // was sent, false when the bridge op failed (or there is no
  // control server — headless mode). Called by the reconciler's
  // Sevyn.textInputActive hostFn, by the Fabric runtime's focus
  // callback, on window blur, and on exit.
  bool setTextInputActive(bool active);
  // Window off-screen self-heal (window-self-heal.h): Genesis
  // places a toplevel before its first commit (size 0x0), so a
  // window can map mostly off-screen. armWindowSelfHeal
  // schedules one check ~350 ms out — after the first present
  // (the first commit gives Genesis the real size) and after an
  // EVENT FOCUS remap settles (the remap re-places the surface)
  // — and maybeWindowSelfHeal runs it from the main loop, once
  // per map, never fighting a later user drag. App windows
  // only: the shell/lock/overlay/slot surfaces are layer
  // surfaces Genesis positions itself. healWindowOffScreen is
  // the check itself (window-status + display-status, then one
  // window-move to centered-on-primary when the frame is not
  // substantially on the primary); Sevyn.centerWindow runs it
  // forced. True when the window ends up on the primary (moved
  // or already there), false on a skip or a bridge failure.
  void armWindowSelfHeal(const char* reason);
  void maybeWindowSelfHeal();
  bool healWindowOffScreen(bool force, const char* reason);
  void drainStatusQueue();
  void drainAppEventQueue();
  void drainMenuEventQueue();
  void drainExecCompletions(jsi::Runtime& rt);
  void drainCommsEvents(jsi::Runtime& rt);
  void drainGamepadEvents(jsi::Runtime& rt);
  void drainWsEvents(jsi::Runtime& rt);
  // Headless helpers: write the latest present's ops as JSON, log the
  // compact ops (texts + pressable rects) when the screen changes,
  // load the timed input file, fire the events whose time has come.
  void dumpHeadlessOps(const std::vector<DrawOp>& ops, uint32_t bg);
  void logHeadlessOps(const std::vector<DrawOp>& ops);
  void loadHeadlessInput();
  void fireDueHeadlessInput();
  // B1b (Fabric dispatch): read the bundle's renderer — the
  // --renderer flag (when given) overrides the manifest.json
  // `renderer` field in the bundle's dir; absent / unreadable /
  // invalid reads as "reconciler" (the default — a bundle that does
  // not name a renderer runs the reconciler, exactly as today). The
  // manifest is read with a minimal string scan (no JSON parser in
  // the host). induceFabricBeat forwards one beat to the Fabric
  // runtime (a no-op when there is none); called each main-loop tick.
  // drainAnimationFrames forwards one pending animation frame to the
  // native Animated backend (W5 — the present path records frames,
  // the main loop drains them outside any present); also a no-op
  // when there is no fabric runtime.
  std::string readRenderer() const;
  // The bundle's dir (dirname of the .hbc path — the loader extracts
  // the whole bundle tree into the app dir, so the manifest and the
  // bundled fonts live here). "" when the bundle path has no slash.
  std::string bundleDir() const;
  void induceFabricBeat();
  void drainAnimationFrames();
  // Sevyn Maps S5: render dirty map sessions on the tick (gesture
  // frames), next to drainAnimationFrames in both loops.
  void tickFabricMaps();
  bool hasPermission(const std::string& name) const {
    // The shell is trusted: it always has every permission. An app
    // has only what its manifest granted (passed on the command line
    // by appd from the registry), minus any per-app revocation the
    // user set in Settings Privacy (`sevyn perm set`, stored in
    // /data/permissions.json as {"<appId>.<name>": "0"}).
    if (appId_.empty())
      return true;
    if (permissions_.count(name) == 0)
      return false;
    const char* env = std::getenv("SEVYN_PERMISSIONS_PATH");
    std::ifstream in(env && *env ? env : "/data/permissions.json");
    if (!in)
      return true;
    std::string text((std::istreambuf_iterator<char>(in)),
                     std::istreambuf_iterator<char>());
    std::string key = "\"" + appId_ + "." + name + "\"";
    size_t at = text.find(key);
    if (at == std::string::npos)
      return true;
    size_t colon = text.find(':', at + key.size());
    if (colon == std::string::npos)
      return true;
    size_t vstart = text.find('"', colon);
    if (vstart == std::string::npos)
      return true;
    // "0" = revoked, "never" = revoked + don't ask again; both deny.
    size_t vend = text.find('"', vstart + 1);
    if (vend == std::string::npos)
      return true;
    std::string value = text.substr(vstart + 1, vend - vstart - 1);
    return value != "0" && value != "never";
  }
  // Declared-but-revoked vs never-ask vs undeclared, for the
  // PermissionsAndroid runtime prompt. The manifest (permissions_)
  // is the ceiling: undeclared can never be granted at runtime.
  std::string permissionOverride(const std::string& name) const {
    const char* env = std::getenv("SEVYN_PERMISSIONS_PATH");
    std::ifstream in(env && *env ? env : "/data/permissions.json");
    if (!in)
      return "";
    std::string text((std::istreambuf_iterator<char>(in)),
                     std::istreambuf_iterator<char>());
    std::string key = "\"" + appId_ + "." + name + "\"";
    size_t at = text.find(key);
    if (at == std::string::npos)
      return "";
    size_t colon = text.find(':', at + key.size());
    if (colon == std::string::npos)
      return "";
    size_t vstart = text.find('"', colon);
    if (vstart == std::string::npos)
      return "";
    size_t vend = text.find('"', vstart + 1);
    if (vend == std::string::npos)
      return "";
    return text.substr(vstart + 1, vend - vstart - 1);
  }
  std::string permissionState(const std::string& name) const {
    if (appId_.empty())
      return "granted";
    if (permissions_.count(name) == 0)
      return "undeclared";
    std::string override_ = permissionOverride(name);
    if (override_ == "never")
      return "never";
    if (override_ == "0")
      return "revoked";
    return "granted";
  }

  int width_, height_;
  std::string bundle_;
  // App identity: empty for the shell. appd launches apps with
  // --app <id> --name <name> --color <#rrggbb> --glyph <letter>
  // --permissions <csv> [--open <path>].
  std::string appId_;
  std::string appName_;
  std::string appColor_;
  std::string appGlyph_;
  // The file this host was launched to open (--open <path> from
  // appd); empty when the app was launched without a file. Exposed
  // to JS as Sevyn.openFile.
  std::string openFile_;
  std::set<std::string> permissions_;
  // Headless mode (M6): no Wayland surface at all. The bundle still
  // executes, the reconciler still commits, and present() still runs —
  // but the ops go to a JSON dump (--headless-out) instead of a
  // window, and input arrives from a timed event file
  // (--headless-input) instead of a compositor. The M6 check drives
  // Tokrah end to end through this mode: the check reads the ops dump
  // to find buttons, writes the next input file, and runs again.
  bool headless_ = false;
  int headlessSeconds_ = 0;
  std::string headlessOut_;
  std::string headlessInput_;
  // --renderer <reconciler|fabric> override (empty = read the
  // manifest). For testing / the headless probe; appd never passes it
  // (the manifest is the source of truth at launch).
  std::string rendererOverride_;
  // Lock mode (P3, `sevyn-rn-host --lock`): a short-lived
  // session-lock client, not a shell and not an app. lockStartMs_
  // is set in run() once the lock is engaged (the Wayland
  // constructor waits for the compositor's `locked`); the
  // --die-after-ms test hook counts from there. wrongAttempts_ /
  // lockDelayUntilMs_ are the D-L3 escalating-delay state: the
  // count lives in this process only (a new lock session starts
  // at zero), and the delay is enforced in Sevyn.verifyPasscode
  // below, never in JS alone.
  bool lockMode_ = false;
  int lockDieAfterMs_ = 0;
  long long lockStartMs_ = 0;
  int wrongAttempts_ = 0;
  long long lockDelayUntilMs_ = 0;
  // Overlay mode (P9a, `sevyn-rn-host --overlay`): the AI sidebar
  // client, not a shell and not an app. The Wayland surface is an
  // Overlay layer surface; the bundle renders only the sidebar.
  bool overlayMode_ = false;
  // Slot mode (shell components, `sevyn-rn-host --slot <slot>
  // [--dock-position <bottom|left|right>]`): slot_ is "" for
  // every other mode. The component keeps its app identity
  // (appId_, permissions, secure store, SIGTERM handling); only
  // the Wayland surface is a TOP layer surface instead of a
  // window, and the quit shortcut is swallowed like the shell's
  // (Super+Q on a focused dock must not kill the dock).
  std::string slot_;
  std::string dockPosition_ = "bottom";
  // Window-header opt-out (--no-window-header, manifest
  // window.header=false): app windows only (main validates);
  // passed to the Wayland constructor, which requests
  // client-side decorations and draws none.
  bool noWindowHeader_ = false;
  // One timed input event from the headless input file. Events are
  // separated by ';' (the file is written through the Terminal's
  // single-line input, so it is one line):
  //   <ms> pointer <down|up|move> <x> <y> [shift|ctrl|meta|alt ...]
  //   <ms> tap <x> <y> [shift|ctrl|meta|alt ...]  (down + up 120 ms apart)
  //   <ms> key <evdev-code> <down|up> <shift 0|1>
  //   <ms> type <text>   (expands to key down/up pairs, 30 ms/char)
  //   <ms> size <width> <height>  (resize the window — drives dispatchSize,
  //     the headless stand-in for a Wayland configure)
  //   <ms> state <normal|maximized> [fullscreen] [topedge] [inactive]
  //     (window-state stand-in: drives setWindowState + the metrics
  //     emit, so safe-area insets are provable headless)
  //   <ms> touch <down|move|up|cancel> <id> <x> <y>
  //     (raw multi-touch point — drives dispatchTouch, the headless
  //     stand-in for wl_touch; two ids = a pinch)
  // The trailing modifier tokens on pointer/tap lines (gap unit 13)
  // are optional and backward compatible: a bare `tap x y` is a
  // plain click, `tap x y ctrl` a Ctrl-click, `tap x y shift` a
  // Shift-click — the modifiers a check holds for the press.
  struct HeadlessEvent {
    long long atMs = 0;
    bool isPointer = true;
    bool isScroll = false;
    bool isSize = false;  // size event (resize)
    bool isState = false;  // window-state event (maximized/fullscreen)
    bool isTouch = false;  // raw multi-touch point event
    int touchId = 0;
    std::string type;  // down/up/move (pointer) — key uses pressed
    double x = 0, y = 0;
    double dx = 0, dy = 0;  // scroll delta (scroll events)
    uint32_t code = 0;
    bool pressed = false;
    bool shift = false;
    bool ctrl = false;
    bool meta = false;
    bool alt = false;
  };
  std::vector<HeadlessEvent> headlessEvents_;
  // Trailing modifier tokens on a headless `pointer`/`tap` line
  // (gap unit 13): `shift`, `ctrl`, `meta` (or `super`), `alt` —
  // any combination, any order; unknown tokens are ignored so a
  // typo never breaks the event. A bare line holds no modifiers.
  static void parsePointerModifiers(std::istringstream& es, HeadlessEvent& hev);
  size_t headlessEventIdx_ = 0;
  long long headlessStartMs_ = 0;
  long long headlessPresents_ = 0;
  // Signature of the last logged compact ops (the texts, joined): the
  // host logs the compact ops only when the screen's text changes, so
  // a steady screen does not spam the console once per commit.
  std::string headlessLastOpsSig_;
  std::unique_ptr<Wayland> wayland_;
  std::unique_ptr<YogaBridge> yoga_;
  std::unique_ptr<StatusClient> status_;
  std::unique_ptr<AppClient> appClient_;
  // Stage 5: the Runtime control socket + compositor bridge
  // client. One per host process (one bundle, one Wayland
  // connection, one pid), so the bridge session
  // "runtime:<own-pid>" is unambiguous. The control server owns
  // the bridge client and the adopted state; the Browser app and
  // the CLI reach it through the control socket, never directly.
  std::unique_ptr<RuntimeControlServer> runtimeControl_;
  // Gap unit 18: whether this window currently has a focused text
  // field, as last reported to the compositor (setTextInputActive
  // dedups on it — the bridge op only goes out on a change).
  bool textInputActive_ = false;
  // Window off-screen self-heal state: firstPresentSeen_ arms
  // the initial check exactly once; selfHealDueMs_ is the
  // pending check's deadline (0 = none armed — a re-arm while
  // one is pending just pushes the deadline to settle after
  // the latest map, so coalesced maps cost one check).
  std::atomic<bool> firstPresentSeen_{false};
  // Black-window watchdog: a detached thread (NOT the main loop —
  // a JS tick blocked in synchronous cli.exec starves the loop,
  // which is exactly the black-stock case, so a loop-top check
  // never fired) logs once if no first present lands within 5 s
  // of main-loop start and asks the loop to paint a native
  // error surface instead of silent black. The real first
  // present, whenever it lands, overwrites it and still arms
  // self-heal/replay (firstPresentSeen_ stays false until then).
  long long mainLoopStartMs_ = 0;
  std::atomic<bool> noPresentErrorDue_{false};
  bool noPresentErrorShown_ = false;
  long long selfHealDueMs_ = 0;
  std::string selfHealReason_;
  // First-present settle replay: deadline (0 = none armed) for
  // re-committing the last frame full-damage after the open
  // animation / self-heal move settles, so a first frame lost
  // during window placement cannot strand a static app black
  // (Wayland::replayLastPresent). Armed on the first present and
  // after a self-heal window-move; runs once per arm.
  long long presentReplayDueMs_ = 0;
  // The audiod client for the RN audio module (Sevyn.audio*): one
  // client per host process, stateless (one short-lived socket
  // connection per call). Copied — never shared — into the worker
  // threads that run the calls.
  AudiodClient audiod_;
  // The videod client for the RN video module (Sevyn.video*): one
  // client per host process, stateless (one short-lived socket
  // connection per call). Copied — never shared — into the worker
  // threads that run the calls.
  VideodClient videod_;
  // Media this app instance started in the daemons (video ids /
  // audiod track), stopped on every exit path — window close
  // exits the host without unmounting React, so app cleanup
  // never runs (media-ownership.h). Shared so the async worker
  // lambdas that record ownership never capture a dying host.
  std::shared_ptr<MediaOwnership> media_ =
      std::make_shared<MediaOwnership>();
  // The camd client for the RN camera module (Sevyn.camera*): one
  // client per host process, stateless (one short-lived socket
  // connection per call). Copied — never shared — into the worker
  // threads that run the calls.
  CamdClient camd_;
  // The gamepad client for Sevyn.gamepads/getGamepadState: one
  // client per host process, stateless (one short-lived socket
  // connection per call). Copied — never shared — into the worker
  // threads that run the calls.
  GamepadClient gamepad_;
  // The game client for Sevyn.gameRender/gameSurfaceStatus
  // (engine slice 2): sevyn-gamed renders the app's draw-list
  // with wgpu into /sevyn-game-<id> SHM. Stateless, one
  // short-lived socket per call, like gamepad_ above.
  GameClient game_;
  std::unique_ptr<jsi::Runtime> runtime_;
  // The Fabric runtime (B1b), for fabric-marked bundles. Declared
  // after runtime_ so it is destroyed BEFORE the runtime (the
  // Scheduler holds a RuntimeExecutor that calls into it). Null for
  // reconciler bundles (the default) and for the shell.
  std::unique_ptr<sevyn::fabric::FabricRuntime> fabric_;
  // P4 Messages — live commsd subscriptions (Sevyn.subscribeComms):
  // one CommsClient per subscribeComms call, each with its own
  // socket + reader thread. Declared after fabric_ (destroyed before
  // the Hermes runtime, like the other clients) — the destructor
  // stops them explicitly first, so no reader thread can outlive
  // the runtime its callbacks call into.
  std::vector<std::unique_ptr<CommsClient>> commsClients_;
  // Gamepad WATCH subscriptions (Sevyn.subscribeGamepad): one
  // GamepadWatchClient per call, same lifecycle as commsClients_
  // (the destructor stops them first).
  std::vector<std::unique_ptr<GamepadWatchClient>> gamepadWatchers_;
  // Last pressed[17] seen per pad index (drainGamepadEvents diffs
  // WATCH state events into button edges for onGamepadButton /
  // the gamepadbutton DeviceEvent).
  std::unordered_map<int, std::vector<bool>> gamepadPrevPressed_;
  std::unordered_map<std::string, std::string> statusSnapshot_;
  std::mutex statusMutex_;
  std::queue<std::pair<std::string, std::string>> statusQueue_;
  // App events (EVENT lines from appd), queued by the subscriber
  // thread and drained on the main loop like the status queue.
  std::mutex appEventMutex_;
  std::queue<std::string> appEventQueue_;
  // Menu events (menu-picked / menu-dismissed / launcher-requested
  // lines from the compositor bridge), queued by the bridge reader
  // thread via RuntimeControlServer and drained on the main loop
  // like the app events (M4, design §6.2).
  std::mutex menuEventMutex_;
  std::queue<std::string> menuEventQueue_;
  // Set by the window close handler / Sevyn.closeApp(): the main loop
  // exits cleanly (code 0) on the next tick.
  std::atomic<bool> exitRequested_{false};
  std::atomic<bool> reloadRequested_{false};

  // Last presented hit-test list, in draw order.
  struct Hit {
    int nodeId;
    float x, y, w, h;
    bool hasClip;
    float cx, cy, cw, ch;
  };
  std::vector<Hit> hits_;

  std::optional<jsi::Function> pointerHandler_;
  std::optional<jsi::Function> keyHandler_;
  std::optional<jsi::Function> statusHandler_;
  std::optional<jsi::Function> appEventHandler_;
  std::optional<jsi::Function> menuPickHandler_;
  std::optional<jsi::Function> menuDismissHandler_;
  std::optional<jsi::Function> focusChangedHandler_;
  std::optional<jsi::Function> minimizedChangedHandler_;
  std::optional<jsi::Function> launcherRequestedHandler_;
  std::optional<jsi::Function> lockRequestedHandler_;
  std::optional<jsi::Function> screenshotRequestedHandler_;
  std::optional<jsi::Function> volumeKeyHandler_;
  std::optional<jsi::Function> brightnessKeyHandler_;
  // Genesis shell follow-ups (pin 79f20e41): context-menu
  // requests, lock-state transitions, global-shortcut
  // activations (this app's own chords), server-drag outcomes.
  std::optional<jsi::Function> contextMenuRequestedHandler_;
  std::optional<jsi::Function> lockStateChangedHandler_;
  std::optional<jsi::Function> globalShortcutHandler_;
  std::optional<jsi::Function> serverDragEventHandler_;
  std::optional<jsi::Function> scrollHandler_;
  std::optional<jsi::Function> sizeHandler_;
  std::optional<jsi::Function> windowStateHandler_;
  std::optional<jsi::Function> windowMetricsHandler_;
  std::optional<jsi::Function> dragDropHandler_;
  bool hasPointerHandler_ = false;
  bool hasKeyHandler_ = false;
  bool hasStatusHandler_ = false;
  bool hasAppEventHandler_ = false;
  bool hasMenuPickHandler_ = false;
  bool hasMenuDismissHandler_ = false;
  bool hasFocusChangedHandler_ = false;
  bool hasMinimizedChangedHandler_ = false;
  bool hasLauncherRequestedHandler_ = false;
  bool hasLockRequestedHandler_ = false;
  bool hasScreenshotRequestedHandler_ = false;
  bool hasVolumeKeyHandler_ = false;
  bool hasBrightnessKeyHandler_ = false;
  bool hasContextMenuRequestedHandler_ = false;
  bool hasLockStateChangedHandler_ = false;
  bool hasGlobalShortcutHandler_ = false;
  bool hasServerDragEventHandler_ = false;
  bool hasScrollHandler_ = false;
  bool hasSizeHandler_ = false;
  bool hasWindowStateHandler_ = false;
  bool hasWindowMetricsHandler_ = false;
  std::string lastEmittedMetricsSig_;
  bool hasDragDropHandler_ = false;
  // Window state ("normal" | "maximized"), tracked by the host:
  // maximized comes from the compositor's configure states
  // (Wayland state handler). Published to JS as Sevyn.windowState
  // and to the renderer's window-state store via onWindowState.
  // "minimized" is unreachable in this string (minimize unmaps
  // the window, frame- or app-initiated, and never touches it).
  std::string windowState_ = "normal";
  // Fullscreen + keyboard-focus + top-edge-reveal flags, from the
  // same Wayland state handler (configure states + keyboard
  // enter/leave + pointer motion while fullscreen). They ride along
  // with windowState_ in the onWindowState event (see
  // emitWindowStateEvent) — the string alone cannot express them.
  bool windowFullscreen_ = false;
  bool windowActive_ = true;
  bool windowTopEdge_ = false;
  // Last window-state event emitted to JS, for dedupe (the Wayland
  // handler fires on any flag change; setWindowState fires on a
  // string change; both funnel through emitWindowStateEvent).
  std::string lastEmittedWindowState_ = "normal";
  bool lastEmittedWindowFullscreen_ = false;
  bool lastEmittedWindowActive_ = true;
  bool lastEmittedWindowTopEdge_ = false;
  // Text clipboard (gap unit 2): the headless-mode clipboard. With
  // no Wayland connection there is no compositor selection, so the
  // clipboard is just this string; in Wayland mode the Wayland layer
  // owns the cache instead (see Sevyn.clipboardRead/Write below).
  // Never logged: it holds the user's text.
  std::string headlessClipboard_;
  // The Sevyn host object, kept so dispatchSize can update
  // Sevyn.width/Sevyn.height when the surface resizes (M9).
  jsi::Value sevynValue_;

  // setTimeout/clearTimeout timers. Hermes has no timers of its own,
  // and React's scheduler falls back to setTimeout when neither
  // setImmediate nor MessageChannel exists — without it the first
  // commit dies calling a null localSetTimeout (verified locally:
  // the bundle fails in a no-setTimeout vm). Timers fire on the
  // host's main-loop tick; the JS function is kept alive in the list
  // until it fires or is cleared.
  //
  // setImmediate is the SAME function: Hermes's own Promise
  // implementation (lib/InternalBytecode/01-Promise.js handleResolved)
  // schedules already-resolved reactions via the global `setImmediate`
  // when the engine queue is off, and Hermes's own ConsoleHost does
  // exactly this ("Define `setImmediate` to be the same as
  // `setTimeout`"). Without it, `Promise.resolve().then(fn)` throws
  // ReferenceError 'setImmediate' (verified in CI run 42340892796).
  struct Timer {
    uint32_t id;
    double fireAtMs;  // steady_clock ms
    // shared_ptr: jsi::Function is move-only, and a repeating
    // timer must be rescheduled (same fn) before its callback
    // runs so clearInterval inside the callback still cancels it.
    std::shared_ptr<jsi::Function> fn;
    double intervalMs = 0;  // >0: setInterval, reschedule on fire
  };
  std::vector<Timer> timers_;
  uint32_t nextTimerId_ = 1;

  // Yoga measure callbacks, by node id (JS functions). shared_ptr
  // because jsi::Function is move-only and the Yoga measure lambda
  // (held in a std::function) must be copyable.
  std::unordered_map<int, std::shared_ptr<jsi::Function>> measureFuncs_;
};

void RnHost::applyDimension(jsi::Runtime& rt, int nodeId, const char* key,
                            const jsi::Value& v,
                            void (YogaBridge::*point)(int, float),
                            void (YogaBridge::*percent)(int, float),
                            void (YogaBridge::*autoFn)(int)) {
  (void)rt;
  (void)key;
  if (v.isNumber()) {
    (yoga_.get()->*point)(nodeId, (float)v.asNumber());
  } else if (v.isString()) {
    std::string s = v.asString(rt).utf8(rt);
    if (s == "auto") {
      // min/max have no auto in Yoga; autoFn is null there (ignored).
      if (autoFn)
        (yoga_.get()->*autoFn)(nodeId);
    } else if (!s.empty() && s.back() == '%') {
      try {
        (yoga_.get()->*percent)(nodeId, std::stof(s.substr(0, s.size() - 1)));
      } catch (...) {
      }
    }
  }
}

void RnHost::applyEdge(jsi::Runtime& rt, int nodeId, const char* key,
                       const jsi::Value& v, bool isMargin) {
  // key is padding/margin (number -> all edges) or a per-edge key.
  auto setOne = [&](int edge, float val) {
    if (isMargin)
      yoga_->setMargin(nodeId, edge, val);
    else
      yoga_->setPadding(nodeId, edge, val);
  };
  auto setOnePercent = [&](int edge, float val) {
    if (isMargin)
      yoga_->setMarginPercent(nodeId, edge, val);
    else
      yoga_->setPaddingPercent(nodeId, edge, val);
  };
  if (v.isNumber()) {
    setOne(8 /* YGEdgeAll */, (float)v.asNumber());
    return;
  }
  if (v.isString()) {
    std::string s = v.asString(rt).utf8(rt);
    if (!s.empty() && s.back() == '%') {
      try {
        setOnePercent(8, std::stof(s.substr(0, s.size() - 1)));
      } catch (...) {
      }
    }
    return;
  }
  if (!v.isObject())
    return;
  jsi::Object o = v.asObject(rt);
  static const struct {
    const char* key;
    int edge;
  } kEdges[] = {{"left", 0}, {"top", 1}, {"right", 2}, {"bottom", 3},
                {"horizontal", 6}, {"vertical", 7}};
  for (auto& e : kEdges) {
    if (!hasProp(rt, o, e.key))
      continue;
    jsi::Value ev = jsProp(rt, o, e.key);
    if (ev.isNumber())
      setOne(e.edge, (float)ev.asNumber());
    else if (ev.isString()) {
      std::string s = ev.asString(rt).utf8(rt);
      if (!s.empty() && s.back() == '%') {
        try {
          setOnePercent(e.edge, std::stof(s.substr(0, s.size() - 1)));
        } catch (...) {
        }
      }
    }
  }
  (void)key;
}

void RnHost::applyStyle(jsi::Runtime& rt, int nodeId,
                        const jsi::Object& style) {
  auto enumVal = [&](const char* key, const std::vector<const char*>& names,
                     int fallback) {
    if (!hasProp(rt, style, key))
      return fallback;
    std::string s = jsString(rt, jsProp(rt, style, key));
    for (size_t i = 0; i < names.size(); i++)
      if (s == names[i])
        return (int)i;
    return fallback;
  };
  // Enum lists below MUST be in Yoga's declaration order (YGEnums.h,
  // pinned Yoga 41118bd: YG_ENUM_DECL lists values from 0 up), because
  // enumVal returns the list index as the Yoga enum value. The old
  // flexDirection list {"row", ...} mapped row->0 (Yoga Column) and
  // column->2 (Yoga Row): every direction in the shell was swapped,
  // so the root laid out as a row, the top bar measured 112px wide,
  // the dock stacked at the top-right, and nothing was where the
  // check looks for it (CI failure #18). Same off-by-one in
  // justifyContent (the list omitted "auto") and position (omitted
  // "static"): "center" mapped to FlexStart, "absolute" to Relative.
  // flexDirection: column, column-reverse, row, row-reverse
  yoga_->setDirection(
      nodeId, enumVal("direction", {"inherit", "ltr", "rtl"}, 0));
  yoga_->setFlexDirection(
      nodeId, enumVal("flexDirection", {"column", "column-reverse", "row",
                                        "row-reverse"},
                      0));
  yoga_->setJustifyContent(
      nodeId, enumVal("justifyContent",
                      {"auto", "flex-start", "center", "flex-end",
                       "space-between", "space-around", "space-evenly"},
                      1));
  auto alignEnum = [&](const char* key, int fallback) {
    return enumVal(key,
                   {"auto", "flex-start", "center", "flex-end", "stretch",
                    "baseline", "space-between", "space-around"},
                   fallback);
  };
  yoga_->setAlignItems(nodeId, alignEnum("alignItems", 4)); // stretch
  yoga_->setAlignSelf(nodeId, alignEnum("alignSelf", 0));   // auto
  yoga_->setAlignContent(nodeId, alignEnum("alignContent", 0));
  yoga_->setFlexWrap(nodeId, enumVal("flexWrap", {"nowrap", "wrap",
                                                  "wrap-reverse"},
                                     0));
  yoga_->setPositionType(nodeId, enumVal("position", {"static", "relative",
                                                      "absolute"},
                                         1));
  yoga_->setDisplay(nodeId, enumVal("display", {"flex", "none"}, 0));
  yoga_->setOverflow(nodeId,
                     enumVal("overflow", {"visible", "hidden", "scroll"}, 0));
  if (hasProp(rt, style, "flex"))
    yoga_->setFlex(nodeId, (float)jsNumber(rt, jsProp(rt, style, "flex")));
  if (hasProp(rt, style, "flexGrow"))
    yoga_->setFlexGrow(nodeId,
                       (float)jsNumber(rt, jsProp(rt, style, "flexGrow")));
  if (hasProp(rt, style, "flexShrink"))
    yoga_->setFlexShrink(
        nodeId, (float)jsNumber(rt, jsProp(rt, style, "flexShrink")));
  if (hasProp(rt, style, "flexBasis"))
    applyDimension(rt, nodeId, "flexBasis", jsProp(rt, style, "flexBasis"),
                   &YogaBridge::setFlexBasisPoint,
                   &YogaBridge::setFlexBasisPercent,
                   &YogaBridge::setFlexBasisAuto);
  if (hasProp(rt, style, "width"))
    applyDimension(rt, nodeId, "width", jsProp(rt, style, "width"),
                   &YogaBridge::setWidthPoint, &YogaBridge::setWidthPercent,
                   &YogaBridge::setWidthAuto);
  if (hasProp(rt, style, "height"))
    applyDimension(rt, nodeId, "height", jsProp(rt, style, "height"),
                   &YogaBridge::setHeightPoint, &YogaBridge::setHeightPercent,
                   &YogaBridge::setHeightAuto);
  if (hasProp(rt, style, "minWidth"))
    applyDimension(rt, nodeId, "minWidth", jsProp(rt, style, "minWidth"),
                   &YogaBridge::setMinWidthPoint,
                   &YogaBridge::setMinWidthPercent, nullptr);
  if (hasProp(rt, style, "minHeight"))
    applyDimension(rt, nodeId, "minHeight", jsProp(rt, style, "minHeight"),
                   &YogaBridge::setMinHeightPoint,
                   &YogaBridge::setMinHeightPercent, nullptr);
  if (hasProp(rt, style, "maxWidth"))
    applyDimension(rt, nodeId, "maxWidth", jsProp(rt, style, "maxWidth"),
                   &YogaBridge::setMaxWidthPoint,
                   &YogaBridge::setMaxWidthPercent, nullptr);
  if (hasProp(rt, style, "maxHeight"))
    applyDimension(rt, nodeId, "maxHeight", jsProp(rt, style, "maxHeight"),
                   &YogaBridge::setMaxHeightPoint,
                   &YogaBridge::setMaxHeightPercent, nullptr);
  // Padding / margin: number, "n%", or {left, top, right, bottom,
  // horizontal, vertical}.
  if (hasProp(rt, style, "padding"))
    applyEdge(rt, nodeId, "padding", jsProp(rt, style, "padding"), false);
  if (hasProp(rt, style, "margin"))
    applyEdge(rt, nodeId, "margin", jsProp(rt, style, "margin"), true);
  // Per-edge padding/margin keys.
  static const char* kPadKeys[] = {"paddingLeft", "paddingTop",
                                   "paddingRight", "paddingBottom",
                                   "paddingHorizontal", "paddingVertical",
                                   "paddingStart", "paddingEnd"};
  static const int kPadEdges[] = {0, 1, 2, 3, 6, 7, 4, 5};
  for (size_t i = 0; i < 8; i++) {
    if (hasProp(rt, style, kPadKeys[i])) {
      jsi::Value v = jsProp(rt, style, kPadKeys[i]);
      if (v.isNumber())
        yoga_->setPadding(nodeId, kPadEdges[i], (float)v.asNumber());
    }
  }
  static const char* kMarKeys[] = {"marginLeft", "marginTop", "marginRight",
                                   "marginBottom", "marginHorizontal",
                                   "marginVertical", "marginStart",
                                   "marginEnd"};
  static const int kMarEdges[] = {0, 1, 2, 3, 6, 7, 4, 5};
  for (size_t i = 0; i < 8; i++) {
    if (hasProp(rt, style, kMarKeys[i])) {
      jsi::Value v = jsProp(rt, style, kMarKeys[i]);
      if (v.isNumber())
        yoga_->setMargin(nodeId, kMarEdges[i], (float)v.asNumber());
    }
  }
  // Position offsets (top/left/bottom/right) for absolute and
  // relative nodes. These were never applied: an absolute node kept
  // its static position, so floating buttons (Tokrah's Go Live
  // button, bottom:92 right:24) landed on top of the first story
  // tile instead of bottom-right.
  static const char* kPosKeys[] = {"top", "left", "bottom", "right",
                                   "start", "end"};
  // YGEdgeTop/Left/Bottom/Right/Start/End
  static const int kPosEdges[] = {1, 0, 3, 2, 4, 5};
  for (size_t i = 0; i < 6; i++) {
    if (!hasProp(rt, style, kPosKeys[i]))
      continue;
    jsi::Value v = jsProp(rt, style, kPosKeys[i]);
    if (v.isNumber())
      yoga_->setPosition(nodeId, kPosEdges[i], (float)v.asNumber());
    else if (v.isString()) {
      std::string s = v.asString(rt).utf8(rt);
      if (!s.empty() && s.back() == '%') {
        try {
          yoga_->setPositionPercent(
              nodeId, kPosEdges[i],
              std::stof(s.substr(0, s.size() - 1)));
        } catch (...) {
        }
      }
    }
  }
}

void RnHost::installYoga(jsi::Runtime& rt, jsi::Object& sevyn) {
  // Contract (v2/rn/README.md): FLAT `yoga*` functions on `Sevyn`
  // itself — not a nested `Sevyn.Yoga` object. The renderer calls
  // Sevyn.yogaCreateNode() etc.; installing them nested (as this
  // function used to) leaves every one undefined and the shell dies
  // at the first render with "undefined is not a function"
  // (verified in CI run 42339511336, stack shell.js:10369).
  auto hostFn = [&](const char* name, unsigned params,
                    jsi::HostFunctionType fn) {
    sevyn.setProperty(
        rt, name,
        jsi::Function::createFromHostFunction(
            rt, jsi::PropNameID::forAscii(rt, name), params, fn));
  };
  hostFn("yogaCreateNode", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           (void)rt;
           return jsi::Value(yoga_->createNode());
         });
  hostFn("yogaFreeNode", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1)
             yoga_->freeNode((int)args[0].asNumber());
           (void)rt;
           return jsi::Value::undefined();
         });
  hostFn("yogaSetChildren", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 2) {
             int id = (int)args[0].asNumber();
             std::vector<int> kids;
             jsi::Array arr = args[1].asObject(rt).getArray(rt);
             for (size_t i = 0; i < arr.size(rt); i++)
               kids.push_back(
                   (int)arr.getValueAtIndex(rt, i).asNumber());
             yoga_->setChildren(id, kids);
           }
           return jsi::Value::undefined();
         });
  hostFn("yogaSetStyle", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 2 && args[1].isObject())
             applyStyle(rt, (int)args[0].asNumber(), args[1].asObject(rt));
           return jsi::Value::undefined();
         });
  hostFn("yogaSetMeasureFunc", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 2 && args[1].isObject()) {
             int id = (int)args[0].asNumber();
             auto fn = std::make_shared<jsi::Function>(
                 args[1].asObject(rt).asFunction(rt));
             measureFuncs_[id] = fn;
             // The Yoga measure callback runs on this thread during
             // calculateLayout; it calls back into the stored JS fn.
             yoga_->setMeasureFunc(
                 id,
                 [this, id, fn](float w, int wm, float h, int hm, float& outW,
                                float& outH) mutable {
                   jsi::Runtime& r = *runtime_;
                   try {
                     jsi::Value res = fn->call(
                         r, {(double)w, (double)wm, (double)h, (double)hm});
                     if (res.isObject()) {
                       jsi::Object o = res.asObject(r);
                       outW = (float)jsNumber(r, jsProp(r, o, "width"));
                       outH = (float)jsNumber(r, jsProp(r, o, "height"));
                     }
                   } catch (const jsi::JSError& e) {
                     logLine("YOGA measure failed for node %d: %s", id,
                             e.getMessage().c_str());
                     outW = 0;
                     outH = 0;
                   }
                 });
           }
           return jsi::Value::undefined();
         });
  hostFn("yogaClearMeasureFunc", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1) {
             int id = (int)args[0].asNumber();
             measureFuncs_.erase(id);
             yoga_->clearMeasureFunc(id);
           }
           (void)rt;
           return jsi::Value::undefined();
         });
  hostFn("yogaCalculateLayout", 4,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 3)
             yoga_->calculateLayout(
                 (int)args[0].asNumber(), (float)args[1].asNumber(),
                 (float)args[2].asNumber(),
                 count >= 4 && args[3].isString() &&
                         args[3].asString(rt).utf8(rt) == "rtl"
                     ? 2
                     : 1);
           (void)rt;
           return jsi::Value::undefined();
         });
  hostFn("yogaGetLayout", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           jsi::Object o(rt);
           float x = 0, y = 0, w = 0, h = 0;
           if (count >= 1)
             yoga_->getLayout((int)args[0].asNumber(), x, y, w, h);
           o.setProperty(rt, "x", x);
           o.setProperty(rt, "y", y);
           o.setProperty(rt, "width", w);
           o.setProperty(rt, "height", h);
           return o;
         });
}

std::vector<DrawOp> RnHost::parseOps(jsi::Runtime& rt,
                                     const jsi::Value& opsValue) {
  std::vector<DrawOp> ops;
  if (!opsValue.isObject())
    return ops;
  jsi::Array arr = opsValue.asObject(rt).getArray(rt);
  for (size_t i = 0; i < arr.size(rt); i++) {
    jsi::Value v = arr.getValueAtIndex(rt, i);
    if (!v.isObject())
      continue;
    jsi::Object o = v.asObject(rt);
    DrawOp op;
    std::string type = jsString(rt, jsProp(rt, o, "type"));
    auto num = [&](const char* k, float dflt = 0) {
      return (float)jsNumber(rt, jsProp(rt, o, k), dflt);
    };
    if (type == "rect") {
      op.kind = DrawOp::Kind::Rect;
    } else if (type == "text") {
      op.kind = DrawOp::Kind::Text;
    } else if (type == "image") {
      op.kind = DrawOp::Kind::Image;
    } else if (type == "liveImage") {
      op.kind = DrawOp::Kind::LiveImage;
    } else if (type == "liveVideoImage") {
      op.kind = DrawOp::Kind::LiveVideoImage;
    } else if (type == "pushClip") {
      op.kind = DrawOp::Kind::PushClip;
    } else if (type == "popClip") {
      op.kind = DrawOp::Kind::PopClip;
    } else if (type == "backdropBlur") {
      // Reconciler BlurView (shell glass, expo-blur reconciler):
      // same DrawOp the Fabric SevynBlurView mount emits.
      op.kind = DrawOp::Kind::BackdropBlur;
    } else {
      continue;
    }
    op.x = num("x");
    op.y = num("y");
    op.w = num("w");
    op.h = num("h");
    op.radius = num("radius");
    // Per-corner radii + uniform border (P1): radii object
    // {topLeft,topRight,bottomRight,bottomLeft}, strokeWidth /
    // strokeColor on rect ops.
    if (hasProp(rt, o, "radii")) {
      jsi::Value rv = jsProp(rt, o, "radii");
      if (rv.isObject()) {
        jsi::Object radii = rv.asObject(rt);
        const char* keys[4] = {"topLeft", "topRight", "bottomRight",
                               "bottomLeft"};
        for (int i = 0; i < 4; i++)
          if (hasProp(rt, radii, keys[i]))
            op.radii[i] =
                (float)jsNumber(rt, jsProp(rt, radii, keys[i]), -1);
      }
    }
    if (op.kind == DrawOp::Kind::Rect && hasProp(rt, o, "strokeWidth")) {
      op.strokeWidth = num("strokeWidth");
      uint32_t c = 0x000000ff;
      if (hasProp(rt, o, "strokeColor"))
        parseColor(jsString(rt, jsProp(rt, o, "strokeColor")), c);
      op.strokeColor = c;
    }
    op.nodeId = (int)num("nodeId", -1);
    // RN P3: inherited opacity / scale from the reconciler
    // renderer's Animated + LayoutAnimation paint (styleFx). The
    // painters already honour DrawOp.opacity / transform (the
    // Fabric mount emits them); the JS op path now carries them
    // too. Scale is about the op centre, matching RN transform
    // origin. Absent fields keep the identity defaults.
    op.opacity = std::max(0.0f, std::min(1.0f, num("opacity", 1)));
    {
      const float scaleX = num("scaleX", 1);
      const float scaleY = num("scaleY", 1);
      if (scaleX != 1 || scaleY != 1) {
        const float cx = op.x + op.w / 2;
        const float cy = op.y + op.h / 2;
        op.transform.a = scaleX;
        op.transform.d = scaleY;
        op.transform.tx = cx - scaleX * cx;
        op.transform.ty = cy - scaleY * cy;
      }
    }
    if (op.kind == DrawOp::Kind::BackdropBlur) {
      op.blurRadius = num("blurRadius", 18);
      uint32_t c = 0xffffff80;
      if (hasProp(rt, o, "color"))
        parseColor(jsString(rt, jsProp(rt, o, "color")), c);
      op.color = c;
    }
    if (op.kind == DrawOp::Kind::Rect || op.kind == DrawOp::Kind::Text) {
      uint32_t c = 0x000000ff;
      if (hasProp(rt, o, "color"))
        parseColor(jsString(rt, jsProp(rt, o, "color")), c);
      op.color = c;
    }
    if (op.kind == DrawOp::Kind::Rect && hasProp(rt, o, "gradient")) {
      // Linear-gradient fill (backgroundImage style through the
      // reconciler renderer): {angle, stops: [{color, position}]}
      // with angle in CSS degrees and position a fraction of the
      // gradient line (absent/null = unspecified, CSS fixup in
      // resolveGradientStops). op.color becomes the first stop
      // colour, matching the Fabric mount's gradient rects.
      jsi::Value gv = jsProp(rt, o, "gradient");
      if (gv.isObject()) {
        jsi::Object g = gv.asObject(rt);
        op.gradientAngleDeg =
            (float)jsNumber(rt, jsProp(rt, g, "angle"), 180);
        op.gradientRadial = jsBool(rt, jsProp(rt, g, "radial"), false);
        op.gradientCx = (float)jsNumber(rt, jsProp(rt, g, "cx"), 0.5);
        op.gradientCy = (float)jsNumber(rt, jsProp(rt, g, "cy"), 0.5);
        op.gradientRx = (float)jsNumber(rt, jsProp(rt, g, "rx"), 0.5);
        op.gradientRy = (float)jsNumber(rt, jsProp(rt, g, "ry"), 0.5);
        jsi::Value sv = jsProp(rt, g, "stops");
        if (sv.isObject() && sv.asObject(rt).isArray(rt)) {
          jsi::Array stops = sv.asObject(rt).getArray(rt);
          std::vector<DrawOp::GradientStop> raw;
          for (size_t k = 0; k < stops.size(rt); k++) {
            jsi::Value stopV = stops.getValueAtIndex(rt, k);
            if (!stopV.isObject())
              continue;
            jsi::Object stop = stopV.asObject(rt);
            uint32_t c = 0x000000ff;
            if (!hasProp(rt, stop, "color") ||
                !parseColor(jsString(rt, jsProp(rt, stop, "color")), c))
              continue;
            float position =
                std::numeric_limits<float>::quiet_NaN();
            jsi::Value posV = jsProp(rt, stop, "position");
            if (posV.isNumber())
              position = (float)posV.asNumber();
            raw.push_back({c, position});
          }
          if (!raw.empty()) {
            op.gradientStops = resolveGradientStops(std::move(raw));
            op.color = op.gradientStops.front().color;
          }
        }
      }
    }
    if (op.kind == DrawOp::Kind::Text) {
      op.text = jsString(rt, jsProp(rt, o, "text"));
      op.fontSize = num("fontSize", 13);
      op.fontBold = jsBool(rt, jsProp(rt, o, "bold"), false);
      op.fontItalic = jsBool(rt, jsProp(rt, o, "italic"), false);
      // 0 = the legacy 1.25 x size factor (the painter's fallback);
      // the renderer always sends the resolved line height.
      op.lineHeight = num("lineHeight", 0);
      op.letterSpacing = num("letterSpacing", 0);
      op.fontMono = jsBool(rt, jsProp(rt, o, "mono"), false);
      op.fontFamily = jsString(rt, jsProp(rt, o, "family"));
      std::string a = jsString(rt, jsProp(rt, o, "align"));
      op.align = a == "center" ? 1 : (a == "right" ? 2 : 0);
    }
    if (op.kind == DrawOp::Kind::Image ||
        op.kind == DrawOp::Kind::LiveImage ||
        op.kind == DrawOp::Kind::LiveVideoImage) {
      op.asset = jsString(rt, jsProp(rt, o, "asset"));
      op.cover = jsBool(rt, jsProp(rt, o, "cover"), false);
      op.imageFit = (int)jsNumber(rt, jsProp(rt, o, "fit"),
                                  op.cover ? 1 : 0);
      op.imagePosX = (float)jsNumber(rt, jsProp(rt, o, "posX"), 0.5);
      op.imagePosY = (float)jsNumber(rt, jsProp(rt, o, "posY"), 0.5);
      op.imageBlurRadius = std::max(0.0f, num("imageBlurRadius", 0));
      if (hasProp(rt, o, "tintColor")) {
        uint32_t c = 0xffffffff;
        if (parseColor(jsString(rt, jsProp(rt, o, "tintColor")), c)) {
          op.hasImageTint = true;
          op.imageTint = c;
        }
      }
    }
    ops.push_back(op);
  }
  return ops;
}

// Present one DrawOp list (B1c — extracted verbatim from the
// Sevyn.present host function so the Fabric mount presents through
// the same path; see the declaration for the contract).
void RnHost::doPresent(const std::vector<DrawOp>& ops, uint32_t bg) {
  // Rebuild the hit-test list from the ops (draw order).
  hits_.clear();
  struct Clip {
    float x, y, w, h;
    bool on = false;
  };
  std::vector<Clip> stack;
  for (const auto& op : ops) {
    if (op.kind == DrawOp::Kind::PushClip) {
      Clip c{op.x, op.y, op.w, op.h, true};
      if (!stack.empty() && stack.back().on) {
        const Clip& t = stack.back();
        float x0 = std::max(c.x, t.x), y0 = std::max(c.y, t.y);
        float x1 = std::min(c.x + c.w, t.x + t.w);
        float y1 = std::min(c.y + c.h, t.y + t.h);
        c = {x0, y0, std::max(0.0f, x1 - x0), std::max(0.0f, y1 - y0), true};
      }
      stack.push_back(c);
    } else if (op.kind == DrawOp::Kind::PopClip) {
      if (!stack.empty())
        stack.pop_back();
    } else if (op.nodeId >= 0) {
      Hit hit{op.nodeId, op.x, op.y, op.w, op.h, false, 0, 0, 0, 0};
      if (!stack.empty() && stack.back().on) {
        hit.hasClip = true;
        hit.cx = stack.back().x;
        hit.cy = stack.back().y;
        hit.cw = stack.back().w;
        hit.ch = stack.back().h;
      }
      hits_.push_back(hit);
    }
  }
  // Shell input region (window-raise fix, #158 follow-up):
  // with no layer-shell global (Weston 13) the shell is a
  // fullscreen xdg_toplevel, so any pointer hit on it
  // raises it above the app windows. Restrict its input
  // region to the shell's own interactive rects — the
  // hit-test list just rebuilt (every Pressable and
  // TextInput; the renderer already marks exactly those
  // with a nodeId, sevyn-renderer.js emitInstance) — and
  // nothing else. The glass top bar (Shell.tsx, 32px)
  // is NOT added as a whole: its only pressable, the
  // tray Power button, is already in the hit list, and
  // the bar's empty stretch is non-interactive chrome,
  // so a click there falls through like a desktop click
  // instead of raising the shell. (Adding the whole bar
  // was the M9 top-bar failure: a click at (960,24)
  // still reached the shell and raised it over the app
  // window.) A click on empty
  // desktop then falls through to the window below
  // instead of raising the shell. App windows keep the
  // default whole-surface region; headless runs have no
  // surface. No commit here — the present below commits
  // the surface in the same frame. The region is
  // re-derived on every present, so the dock, the AI
  // sidebar, the power-menu backdrop (a fullscreen
  // Pressable while open) and the desktop icons are all
  // covered as they appear and disappear; the region
  // rects round outward so no pressable loses its edge
  // pixel. Known gap, by design: clicks on the shell's
  // non-interactive chrome (dock gaps, sidebar message
  // area) still fall through to the app behind it — they
  // can never raise or hide a window, only deliver a
  // stray click to the app.
  // Slot surfaces take the same restriction: a full-output
  // desktop-widget (or a dock strip's empty gaps) must not eat
  // clicks meant for the windows/desktop below — only its own
  // pressables are input. The modal panels keep working: their
  // backdrop is a fullscreen Pressable, so it is in the list.
  if (!headless_ && wayland_ &&
      (wayland_->isFullscreen() || wayland_->isSlotMode())) {
    std::vector<Wayland::InputRect> region;
    for (const auto& hit : hits_) {
      float x0 = hit.x, y0 = hit.y;
      float x1 = hit.x + hit.w, y1 = hit.y + hit.h;
      if (hit.hasClip) {
        x0 = std::max(x0, hit.cx);
        y0 = std::max(y0, hit.cy);
        x1 = std::min(x1, hit.cx + hit.cw);
        y1 = std::min(y1, hit.cy + hit.ch);
      }
      if (x1 <= x0 || y1 <= y0)
        continue;
      Wayland::InputRect r;
      r.x = (int)std::floor(x0);
      r.y = (int)std::floor(y0);
      r.w = (int)std::ceil(x1) - r.x;
      r.h = (int)std::ceil(y1) - r.y;
      region.push_back(r);
    }
    wayland_->setInputRegion(region);
  }
  // B1e: the present timestamp — captured as the frame is handed to
  // the surface, so the clock W5 drives on is the present time, not
  // the time the (possibly slow) present returned.
  double presentTimestampMs = nowMs();
  if (headless_) {
    // No surface: the ops go to the JSON dump for the
    // check harness instead of a window. Log only the
    // first present (every commit would spam the console);
    // the compact ops log below fires once per screen.
    headlessPresents_++;
    if (headlessPresents_ == 1)
      logLine("HOST headless first present: %zu ops", ops.size());
    dumpHeadlessOps(ops, bg);
    logHeadlessOps(ops);
  } else {
    wayland_->present(ops, bg);
    // Off-screen self-heal: the first present is the first
    // commit — the moment Genesis learns the window's real
    // size (it placed the toplevel at 0x0). Arm the one check
    // for this map; it runs from the main loop once the frame
    // has settled (see armWindowSelfHeal).
    if (!firstPresentSeen_) {
      firstPresentSeen_ = true;
      armWindowSelfHeal("first-present");
      // Settle replay (black stock apps, GF65 e4067a75): a static
      // app presents exactly once, during Genesis's open
      // animation / placement. If that buffer never reaches the
      // screen, the identical-frame damage skip blocks every
      // recovery present. Re-commit the same frame full-damage
      // once the window has settled (~800 ms: past the 350 ms
      // self-heal check and the open animation).
      if (!appId_.empty() && !lockMode_ && !overlayMode_ &&
          slot_.empty())
        presentReplayDueMs_ = (long long)nowMs() + 800;
    }
  }
  // B1e: tick the frame clock from the present path — one tick per
  // presented frame, headless included (a headless present is a frame
  // too, and W5's animations must advance under the check harness).
  // NOT the EventBeat: the beat stays on the main loop's 16ms
  // induction (induceFabricBeat) because event dispatch must flow
  // even when nothing presents — a tap that produces no commit would
  // never reach JS if the beat only fired on present (no present
  // without a commit, no commit without JS handling the event). The
  // clock is the animation cadence; the beat is event dispatch; they
  // are different concerns, driven from different paths.
  if (fabric_)
    fabric_->onFramePresented(presentTimestampMs);
}

void RnHost::installSevyn(jsi::Runtime& rt) {
  jsi::Object sevyn(rt);
  installYoga(rt, sevyn);
  auto hostFn = [&](const char* name, unsigned params,
                    jsi::HostFunctionType fn) {
    sevyn.setProperty(
        rt, name,
        jsi::Function::createFromHostFunction(
            rt, jsi::PropNameID::forAscii(rt, name), params, fn));
  };
  hostFn("log", 1,
         [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
            size_t count) {
           if (count >= 1)
             logLine("JS %s", jsString(rt, args[0]).c_str());
           return jsi::Value::undefined();
         });
  hostFn("measureText", 8,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           jsi::Object o(rt);
           float w = 0, h = 0;
           if (count >= 2) {
             std::string text = jsString(rt, args[0]);
             float size = (float)args[1].asNumber();
             bool bold = count >= 3 && jsBool(rt, args[2], false);
             float maxW = count >= 4 ? (float)args[3].asNumber() : 0;
             // Optional: the caller's resolved line height (px, 0 =
             // legacy factor), tracking (pt) and mono flag. Older
             // callers pass 4 args and get the old behaviour.
             float lineH = count >= 5 && args[4].isNumber()
                 ? (float)args[4].asNumber()
                 : 0;
             float tracking = count >= 6 && args[5].isNumber()
                 ? (float)args[5].asNumber()
                 : 0;
             bool mono = count >= 7 && jsBool(rt, args[6], false);
             // Optional: the resolved fontFamily ("": system faces).
             std::string family =
                 count >= 8 && args[7].isString() ? jsString(rt, args[7]) : "";
             if (headless_ || !wayland_) {
               // No painter without a surface: approximate with the
               // average glyph width the mock harness uses (0.6em).
               // Headless text is measured for layout, never drawn.
               // Tracking widens/narrows every glyph the same way
               // the painter does.
               w = (float)text.size() * (size * 0.6f + tracking);
               if (maxW > 0 && w > maxW)
                 w = maxW;
               h = lineH > 0 ? lineH : size * 1.2f;
             } else {
               w = wayland_->painter().measureTextWidth(text, size, bold,
                                                        tracking, mono, family);
               h = wayland_->painter().measureTextHeight(
                   text, size, bold, maxW, lineH, tracking, mono, family);
             }
           }
           o.setProperty(rt, "width", w);
           o.setProperty(rt, "height", h);
           return o;
         });
  // Sevyn.fontLoad(family, bundleRelativePath) / fontIsLoaded(family):
  // the real expo-font backing. Registration goes to every painter
  // registry (Wayland paint + Fabric measure) so they agree. Paths
  // are bundle-relative only: absolute paths, ".." components and
  // non-font suffixes refuse. An empty path means "the bundled asset
  // for this family" (Metro asset ids carry no path): true only when
  // the family already resolves or a matching file sits in
  // assets/fonts. Returns truthful success — never fake-loaded.
  hostFn("fontIsLoaded", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1)
             return jsi::Value(false);
           std::string family = jsString(rt, args[0]);
           bool ok = (wayland_ && wayland_->hasFont(family)) ||
                     (fabric_ && fabric_->hasFont(family));
           return jsi::Value(ok);
         });
  hostFn("fontLoad", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1)
             return jsi::Value(false);
           std::string family = jsString(rt, args[0]);
           std::string rel = count >= 2 ? jsString(rt, args[1]) : "";
           if (family.empty())
             return jsi::Value(false);
           auto has = [&] {
             return (wayland_ && wayland_->hasFont(family)) ||
                    (fabric_ && fabric_->hasFont(family));
           };
           auto loadAs = [&](const std::string& path) {
             bool ok = false;
             if (wayland_)
               ok = wayland_->loadFontAs(path, family) || ok;
             if (fabric_)
               ok = fabric_->loadFontAs(path, family) || ok;
             return ok && has();
           };
           std::string dir = bundleDir();
           if (rel.empty()) {
             if (has())
               return jsi::Value(true);
             // Bundled-asset form: find assets/fonts/<stem>.ttf|otf
             // whose stem matches the family (case-insensitive, icon
             // aliases included via the registry's own resolution
             // after load).
             std::string fontsDir = dir + "/assets/fonts";
             DIR* d = dir.empty() ? nullptr : opendir(fontsDir.c_str());
             if (!d)
               return jsi::Value(false);
             auto lower = [](std::string s) {
               for (char& c : s)
                 c = (char)std::tolower((unsigned char)c);
               return s;
             };
             std::string want = lower(family);
             if (want == "material-community")
               want = "materialcommunityicons";
             if (want == "material")
               want = "materialicons";
             bool ok = false;
             while (dirent* e = readdir(d)) {
               std::string name = e->d_name;
               size_t dot = name.find_last_of('.');
               if (dot == std::string::npos)
                 continue;
               std::string ext = lower(name.substr(dot));
               if (ext != ".ttf" && ext != ".otf")
                 continue;
               if (lower(name.substr(0, dot)) == want) {
                 ok = loadAs(fontsDir + "/" + name);
                 break;
               }
             }
             closedir(d);
             return jsi::Value(ok);
           }
           // Bundle-relative confinement.
           if (rel[0] == '/' || dir.empty())
             return jsi::Value(false);
           for (size_t i = 0; i <= rel.size();) {
             size_t slash = rel.find('/', i);
             std::string part = rel.substr(
                 i, slash == std::string::npos ? slash : slash - i);
             if (part == ".." || part.empty())
               return jsi::Value(false);
             if (slash == std::string::npos)
               break;
             i = slash + 1;
           }
           std::string lowerRel = rel;
           for (char& c : lowerRel)
             c = (char)std::tolower((unsigned char)c);
           if (lowerRel.size() <= 4 ||
               (lowerRel.compare(lowerRel.size() - 4, 4, ".ttf") != 0 &&
                lowerRel.compare(lowerRel.size() - 4, 4, ".otf") != 0))
             return jsi::Value(false);
           return jsi::Value(loadAs(dir + "/" + rel));
         });
  // Sevyn.imageInfo(uri) -> {ok, width, height, error}: the
  // Image load-event probe (P1). Same decode the painter uses
  // (decodeImageFile), same path rules (the asset string IS a
  // filesystem path; file:// strips). Live sources paint from
  // SHM and report ok. asset:<id> (Metro numeric require) has
  // no reconciler paint path yet and reports that honestly
  // instead of a fake load.
  hostFn("imageInfo", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           jsi::Object o(rt);
           std::string uri = count >= 1 ? jsString(rt, args[0]) : "";
           auto fail = [&](const std::string& why) {
             o.setProperty(rt, "ok", false);
             o.setProperty(rt, "width", 0.0);
             o.setProperty(rt, "height", 0.0);
             o.setProperty(rt, "error", why.c_str());
             return jsi::Value(rt, o);
           };
           if (uri.empty())
             return fail("no image source");
           if (uri == "camera:live" || uri == "video:remote" ||
               uri.rfind("video:live:", 0) == 0) {
             o.setProperty(rt, "ok", true);
             o.setProperty(rt, "width", 0.0);
             o.setProperty(rt, "height", 0.0);
             return jsi::Value(rt, o);
           }
           if (uri.rfind("asset:", 0) == 0)
             return fail("numeric Metro assets do not paint in the "
                         "reconciler renderer yet");
           std::string path = uri;
           if (path.rfind("file://", 0) == 0) {
             path = path.substr(7);
             if (path.rfind("localhost/", 0) == 0)
               path = path.substr(9);
           }
           DecodedImage decoded;
           if (!decodeImageFile(path, decoded))
             return fail("image failed to decode: " + uri);
           o.setProperty(rt, "ok", true);
           o.setProperty(rt, "width", (double)decoded.w);
           o.setProperty(rt, "height", (double)decoded.h);
           return jsi::Value(rt, o);
         });
  hostFn("present", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1) {
             std::vector<DrawOp> ops = parseOps(rt, args[0]);
             uint32_t bg = 0x0b0b0fff;
             if (count >= 2)
               parseColor(jsString(rt, args[1]), bg);
             doPresent(ops, bg);
           }
           return jsi::Value::undefined();
         });
  // Contract (v2/rn/README.md): the renderer registers handlers as
  // Sevyn.onPointer/onKey/onStatus — not set*Handler.
  hostFn("onPointer", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             pointerHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasPointerHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  hostFn("onKey", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             keyHandler_ = std::move(args[0].asObject(rt).asFunction(rt));
             hasKeyHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  hostFn("onScroll", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             scrollHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasScrollHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  hostFn("onStatus", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             statusHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasStatusHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // M9 surface resize: the renderer subscribes in render() and
  // re-lays out the root at the new size (see dispatchSize).
  hostFn("onWindowResize", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             sizeHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasSizeHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Text clipboard (gap unit 2): the compositor selection, bridged
  // to the renderer's TextInput copy/paste/cut. clipboardRead
  // returns the current selection ("" when empty or clear);
  // clipboardWrite copies text onto the selection and returns true
  // when the copy landed (in headless mode the clipboard is the
  // in-memory string above, so it always lands). No permission gate:
  // the clipboard is the user's own text, and the compositor only
  // lets the focused client set the selection. The text itself is
  // never logged here or anywhere else in the host.
  hostFn("clipboardRead", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (wayland_)
             return jsi::String::createFromUtf8(rt,
                                                wayland_->clipboardText());
           return jsi::String::createFromUtf8(rt, headlessClipboard_);
         });
  hostFn("clipboardWrite", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isString())
             return jsi::Value(false);
           const std::string text = jsString(rt, args[0]);
           if (wayland_) {
             // The copy lands only when the compositor accepts the
             // offer: setClipboardText reports false (and logs why)
             // when there is no data device or the surface is
             // unfocused, instead of the old unconditional true
             // that made a dropped selection invisible (fix 4b).
             return jsi::Value(wayland_->setClipboardText(text));
           }
           headlessClipboard_ = text;
           return jsi::Value(true);
         });
  // TurboModule registry (B2, clipboard fix 4c): the host side of
  // react-native's TurboModuleRegistry. Metro substitutes the
  // registry with stub-turbo-module-registry.js, which consults
  // Sevyn.getTurboModule(name) and shapes the returned object into
  // the vendored spec. Unknown names return undefined and the stub
  // falls back to its no-op Proxy, so modules the host does not
  // provide yet keep today's behaviour. Clipboard is served here
  // (C++17 host); the Fabric native modules (W5: NativeAnimatedModule
  // + NativeReactNativeFeatureFlagsCxx) are served by the
  // FabricRuntime below, which owns the C++20 Fabric types.
  hostFn("getTurboModule", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isString())
             return jsi::Value::undefined();
           const std::string name = jsString(rt, args[0]);
           if (name != "Clipboard") {
             // W5: the Fabric runtime serves the native TurboModules
             // (NativeAnimatedModule + NativeReactNativeFeatureFlagsCxx).
             // The host is C++17 and cannot instantiate them itself —
             // the FabricRuntime (C++20) owns them. Unknown names still
             // return undefined and the stub falls back to its no-op
             // Proxy.
             if (fabric_)
               return fabric_->getTurboModule(rt, name);
             return jsi::Value::undefined();
           }
           jsi::Object mod(rt);
           auto modFn = [&](const char* name, unsigned params,
                            jsi::HostFunctionType fn) {
             mod.setProperty(
                 rt, name,
                 jsi::Function::createFromHostFunction(
                     rt, jsi::PropNameID::forAscii(rt, name), params, fn));
           };
           modFn("getConstants", 0,
                 [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                    size_t) { return jsi::Object(rt); });
           modFn("getString", 0,
                 [this](jsi::Runtime& rt, const jsi::Value&,
                        const jsi::Value*, size_t) {
                   if (wayland_)
                     return jsi::String::createFromUtf8(
                         rt, wayland_->clipboardText());
                   return jsi::String::createFromUtf8(rt,
                                                      headlessClipboard_);
                 });
           modFn("setString", 1,
                 [this](jsi::Runtime& rt, const jsi::Value&,
                        const jsi::Value* args, size_t count) {
                   if (count < 1 || !args[0].isString())
                     return jsi::Value::undefined();
                   const std::string text = jsString(rt, args[0]);
                   if (wayland_)
                     wayland_->setClipboardText(text);
                   else
                     headlessClipboard_ = text;
                   return jsi::Value::undefined();
                 });
            return jsi::Value(rt, mod);
         });
  // Secure store + per-app document files (login persistence):
  // the host side of expo-secure-store / expo-file-system. The
  // appId is the host's own --app argument, never JS-supplied, so
  // a bundle can only ever reach its own sealed store and its own
  // files/ directory on the data disk (see secure-store.h). The
  // lock and overlay clients get no store at all — fail closed.
  // Errors throw with the status name only; keys and values are
  // never logged. Sync by design: expo-secure-store has sync
  // get/set, and the blob is small.
  auto secureStoreAppId = [this]() {
    return appId_.empty() ? std::string("sevyn-shell") : appId_;
  };
  auto requireStore = [this]() {
    return !lockMode_ && !overlayMode_;
  };
  hostFn("secureStoreGet", 1,
         [this, secureStoreAppId, requireStore](
             jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) {
           if (!requireStore() || count < 1 || !args[0].isString())
             throw jsi::JSError(rt, "SecureStore unavailable");
           AppSecureStore store(appDataRoot(), secureStoreAppId());
           std::string value;
           const SecureStoreStatus s = store.get(jsString(rt, args[0]), &value);
           if (s == SecureStoreStatus::kNotFound)
             return jsi::Value::null();
           if (s != SecureStoreStatus::kOk)
             throw jsi::JSError(
                 rt, std::string("SecureStore get failed: ") +
                         secureStoreStatusName(s));
           return jsi::Value(jsi::String::createFromUtf8(rt, value));
         });
  hostFn("secureStoreSet", 2,
         [this, secureStoreAppId, requireStore](
             jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) {
           if (!requireStore() || count < 2 || !args[0].isString() ||
               !args[1].isString())
             throw jsi::JSError(rt, "SecureStore unavailable");
           AppSecureStore store(appDataRoot(), secureStoreAppId());
           const SecureStoreStatus s =
               store.set(jsString(rt, args[0]), jsString(rt, args[1]));
           if (s != SecureStoreStatus::kOk)
             throw jsi::JSError(
                 rt, std::string("SecureStore set failed: ") +
                         secureStoreStatusName(s));
           return jsi::Value(true);
         });
  hostFn("secureStoreDelete", 1,
         [this, secureStoreAppId, requireStore](
             jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) {
           if (!requireStore() || count < 1 || !args[0].isString())
             throw jsi::JSError(rt, "SecureStore unavailable");
           AppSecureStore store(appDataRoot(), secureStoreAppId());
           const SecureStoreStatus s = store.erase(jsString(rt, args[0]));
           if (s != SecureStoreStatus::kOk)
             throw jsi::JSError(
                 rt, std::string("SecureStore delete failed: ") +
                         secureStoreStatusName(s));
           return jsi::Value(true);
         });
  // Document files: relative paths inside the app's files/ dir.
  // The shim strips its sevyn-app://documents/ uri prefix; the
  // host re-validates every path (no escape, see AppFiles).
  hostFn("appFileRead", 1,
         [this, secureStoreAppId, requireStore](
             jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) {
           if (!requireStore() || count < 1 || !args[0].isString())
             throw jsi::JSError(rt, "AppFiles unavailable");
           AppFiles files(appDataRoot(), secureStoreAppId());
           std::string data;
           const SecureStoreStatus s =
               files.read(jsString(rt, args[0]), &data);
           if (s == SecureStoreStatus::kNotFound)
             return jsi::Value::null();
           if (s != SecureStoreStatus::kOk)
             throw jsi::JSError(rt, std::string("AppFiles read failed: ") +
                                        secureStoreStatusName(s));
           return jsi::Value(jsi::String::createFromUtf8(rt, data));
         });
  hostFn("appFileWrite", 2,
         [this, secureStoreAppId, requireStore](
             jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) {
           if (!requireStore() || count < 2 || !args[0].isString() ||
               !args[1].isString())
             throw jsi::JSError(rt, "AppFiles unavailable");
           AppFiles files(appDataRoot(), secureStoreAppId());
           const SecureStoreStatus s =
               files.write(jsString(rt, args[0]), jsString(rt, args[1]));
           if (s != SecureStoreStatus::kOk)
             throw jsi::JSError(rt, std::string("AppFiles write failed: ") +
                                        secureStoreStatusName(s));
           return jsi::Value(true);
         });
  hostFn("appFileDelete", 1,
         [this, secureStoreAppId, requireStore](
             jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) {
           if (!requireStore() || count < 1 || !args[0].isString())
             throw jsi::JSError(rt, "AppFiles unavailable");
           AppFiles files(appDataRoot(), secureStoreAppId());
           const SecureStoreStatus s = files.erase(jsString(rt, args[0]));
           if (s != SecureStoreStatus::kOk &&
               s != SecureStoreStatus::kNotFound)
             throw jsi::JSError(rt, std::string("AppFiles delete failed: ") +
                                        secureStoreStatusName(s));
           return jsi::Value(true);
         });
  hostFn("appFileInfo", 1,
         [this, secureStoreAppId, requireStore](
             jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) {
           jsi::Object o(rt);
           o.setProperty(rt, "exists", false);
           o.setProperty(rt, "size", 0.0);
           o.setProperty(rt, "modificationTime", 0.0);
           if (!requireStore() || count < 1 || !args[0].isString())
             return jsi::Value(rt, o);
           AppFiles files(appDataRoot(), secureStoreAppId());
           bool exists = false;
           uint64_t size = 0;
           int64_t mtime = 0;
           if (files.info(jsString(rt, args[0]), &exists, &size, &mtime) ==
               SecureStoreStatus::kOk) {
             o.setProperty(rt, "exists", exists);
             o.setProperty(rt, "size", static_cast<double>(size));
             o.setProperty(rt, "modificationTime",
                           static_cast<double>(mtime));
           }
           return jsi::Value(rt, o);
         });
  // Byte-exact device-media copy into the app files dir
  // (media picker finish path): appFileCopyFrom(absSrc, relDest)
  // -> {size}. Host allowlists media roots and rejects traversal
  // (AppFiles::copyFrom); no 16 MiB text cap.
  hostFn("appFileCopyFrom", 2,
         [this, secureStoreAppId, requireStore](
             jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) {
           if (!requireStore() || count < 2 || !args[0].isString() ||
               !args[1].isString())
             throw jsi::JSError(rt, "AppFiles unavailable");
           AppFiles files(appDataRoot(), secureStoreAppId());
           uint64_t size = 0;
           const SecureStoreStatus s =
               files.copyFrom(jsString(rt, args[0]), jsString(rt, args[1]),
                              &size);
           if (s != SecureStoreStatus::kOk)
             throw jsi::JSError(rt, std::string("AppFiles copyFrom failed: ") +
                                        secureStoreStatusName(s));
           jsi::Object o(rt);
           o.setProperty(rt, "size", static_cast<double>(size));
           return jsi::Value(rt, o);
         });
  // WebSocket (host global): the `WebSocket` constructor
  // and the drain live in installWebSocketApi /
  // drainWsEvents (above); the global is installed here
  // so every bundle (shell, app, lock, overlay) sees it.
  // Nothing in a bundle shadows it — the InitializeCore
  // stub is empty and the Tokrah shim only documents
  // the absence (now updated: the host provides it).
  installWebSocketApi(rt);
  // File drag (gap unit 15): start a Wayland DnD drag carrying the
  // given absolute paths. Returns false when there is no compositor
  // drag to start (headless mode, or no data device) — the caller
  // then just ends its local drag session with no move. The paths
  // themselves are never logged. The optional second argument is
  // the drag's display name, painted on the drag-icon surface
  // (PR 7).
  hostFn("startFileDrag", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isObject())
             return jsi::Value(false);
           jsi::Array arr = args[0].asObject(rt).asArray(rt);
           std::vector<std::string> paths;
           for (size_t i = 0; i < arr.size(rt); ++i) {
             jsi::Value v = arr.getValueAtIndex(rt, i);
             if (v.isString())
               paths.push_back(jsString(rt, v));
           }
           std::string label;
           if (count >= 2 && args[1].isString())
             label = jsString(rt, args[1]);
           if (wayland_)
             return jsi::Value(wayland_->startFileDrag(paths, label));
           return jsi::Value(false);
         });
  // Text drag (gap unit 16): start a Wayland DnD drag carrying the
  // given text. Same return contract as startFileDrag. The text
  // itself is never logged.
  hostFn("startTextDrag", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isString())
             return jsi::Value(false);
           if (wayland_)
             return jsi::Value(
                 wayland_->startTextDrag(jsString(rt, args[0])));
           return jsi::Value(false);
         });
  // The renderer subscribes in render() (see sevyn-renderer.js
  // handleDragDrop); the Wayland drag handler below forwards the
  // events through it.
  hostFn("onDragDrop", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             dragDropHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasDragDropHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  hostFn("getStatus", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           jsi::Object o(rt);
           // Permission gate: without status.read an app sees an
           // empty status object (and no subscriber ever runs, so
           // onStatus never fires either).
           if (!hasPermission("status.read"))
             return o;
           std::lock_guard<std::mutex> lk(statusMutex_);
           for (auto& kv : statusSnapshot_)
             o.setProperty(rt, kv.first.c_str(), kv.second.c_str());
           return o;
         });
  hostFn("hasPermission", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1)
             return jsi::Value(hasPermission(jsString(rt, args[0])));
           return jsi::Value(false);
         });
  hostFn("permissionState", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           std::string state =
               count >= 1 ? permissionState(jsString(rt, args[0]))
                          : "undeclared";
           return jsi::String::createFromUtf8(rt, state);
         });
  // Sevyn.requestPermission(name, title, message): the runtime
  // consent prompt behind PermissionsAndroid.request. Granted
  // resolves immediately; undeclared/never resolves
  // never_ask_again (manifest is the ceiling); declared-but-
  // revoked presents the system dialog (Allow / Deny / Don't ask
  // again) off the JS thread and persists the answer through
  // `sevyn perm set`, so hasPermission reflects it at once.
  hostFn("requestPermission", 3,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           std::string name = count >= 1 ? jsString(rt, args[0]) : "";
           std::string title =
               count >= 2 ? jsString(rt, args[1]) : "Permission request";
           std::string message =
               count >= 3 ? jsString(rt, args[2])
                          : "Allow this app to use " + name + "?";
           std::string state = permissionState(name);
           std::string appId = appId_;
           return makeAsyncPromise(rt, [name, title, message, state, appId] {
             if (state == "granted")
               return std::string("granted");
             if (state != "revoked")
               return std::string("never_ask_again");
             auto validToken = [](const std::string& v) {
               if (v.empty())
                 return false;
               for (char c : v)
                 if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                       (c >= '0' && c <= '9') || c == '-' || c == '_' ||
                       c == '.'))
                   return false;
               return true;
             };
             if (!validToken(appId) || !validToken(name))
               return std::string("denied");
             auto jsonEscape = [](const std::string& v) {
               std::string out;
               for (char c : v) {
                 if (c == '"' || c == '\\')
                   out += '\\';
                 if ((unsigned char)c >= 0x20)
                   out += c;
               }
               return out;
             };
             std::string payload =
                 "{\"title\":\"" + jsonEscape(title.substr(0, 120)) +
                 "\",\"message\":\"" + jsonEscape(message.substr(0, 300)) +
                 "\",\"buttons\":[{\"text\":\"Allow\"},{\"text\":\"Deny\","
                 "\"style\":\"cancel\"},{\"text\":\"Don't ask again\"}],"
                 "\"type\":\"default\"}";
             static const char* kB64 =
                 "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
                 "0123456789+/";
             std::string encoded;
             for (size_t i = 0; i < payload.size(); i += 3) {
               unsigned a = (unsigned char)payload[i];
               unsigned b = i + 1 < payload.size()
                                ? (unsigned char)payload[i + 1]
                                : 0;
               unsigned c = i + 2 < payload.size()
                                ? (unsigned char)payload[i + 2]
                                : 0;
               encoded += kB64[a >> 2];
               encoded += kB64[((a & 3) << 4) | (b >> 4)];
               encoded +=
                   i + 1 < payload.size() ? kB64[((b & 15) << 2) | (c >> 6)]
                                          : '=';
               encoded += i + 2 < payload.size() ? kB64[c & 63] : '=';
             }
             std::string id = "perm-" + std::to_string((long long)getpid()) +
                              "-" + name;
             for (int attempt = 0; attempt < 120; attempt++) {
               std::string reply = runSevyn("sevyn dialog request alert " +
                                            id + " " + encoded);
               size_t nl = reply.find('\n');
               std::string code = reply.substr(0, nl);
               std::string out =
                   nl == std::string::npos ? "" : reply.substr(nl + 1);
               if (code == "3" || out.find("busy") != std::string::npos) {
                 std::this_thread::sleep_for(std::chrono::milliseconds(500));
                 continue;
               }
               if (code != "0")
                 return std::string("denied");
               break;
             }
             for (int poll = 0; poll < 600; poll++) {
               std::string reply =
                   runSevyn("sevyn dialog poll alert " + id);
               size_t nl = reply.find('\n');
               std::string code = reply.substr(0, nl);
               std::string out =
                   nl == std::string::npos ? "" : reply.substr(nl + 1);
               while (!out.empty() &&
                      (out.back() == '\n' || out.back() == '\r' ||
                       out.back() == ' '))
                 out.pop_back();
               if (code != "0")
                 return std::string("denied");
               if (out == "pending") {
                 std::this_thread::sleep_for(std::chrono::milliseconds(300));
                 continue;
               }
               if (out.empty() || out == "dismissed")
                 return std::string("denied");
               // Answer is base64 JSON {"index":N,...}.
               std::string decoded;
               int acc = 0, accBits = 0;
               for (char ch : out) {
                 if (ch == '=')
                   break;
                 const char* at = strchr(kB64, ch);
                 if (!at)
                   continue;
                 acc = (acc << 6) | (int)(at - kB64);
                 accBits += 6;
                 if (accBits >= 8) {
                   accBits -= 8;
                   decoded += (char)((acc >> accBits) & 0xff);
                 }
               }
               int index = -1;
               size_t keyAt = decoded.find("\"index\"");
               if (keyAt != std::string::npos) {
                 size_t colon = decoded.find(':', keyAt);
                 if (colon != std::string::npos)
                   index = atoi(decoded.c_str() + colon + 1);
               }
               if (index == 0) {
                 runSevyn("sevyn perm set " + appId + " " + name + " 1");
                 return std::string("granted");
               }
               if (index == 2) {
                 runSevyn("sevyn perm set " + appId + " " + name + " never");
                 return std::string("never_ask_again");
               }
               return std::string("denied");
             }
             return std::string("denied");
           });
         });
  // Sevyn.reload(): DevSettings.reload — re-exec this host with
  // the same argv after the main loop exits cleanly, so the app
  // restarts in place (same window lifecycle via appd pid). The
  // shell/lock/overlay never reload this way.
  hostFn("reload", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*, size_t) {
           if (!appId_.empty() && !lockMode_ && !overlayMode_) {
             reloadRequested_.store(true);
             exitRequested_.store(true);
             return jsi::Value(true);
           }
           return jsi::Value(false);
         });
  hostFn("exec", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           // Permission gate: only apps with cli.exec may run the CLI.
           // The shell (empty appId) is always allowed.
           if (!hasPermission("cli.exec"))
             return jsi::String::createFromUtf8(
                 rt, "ERR permission denied: cli.exec");
           if (count < 1)
             return jsi::String::createFromUtf8(
                 rt, "ERR usage: exec(cmdline)");
           return jsi::String::createFromUtf8(
               rt, runSevyn(jsString(rt, args[0])));
         });
  // Sevyn.execAsync: the same CLI run, off the JS thread (see the
  // comment above the ExecCompletion queue). The network path (the
  // shim's XHR/fetch) uses this; the Terminal keeps the synchronous
  // exec above. Returns a Promise<string> with the same
  // "<exit-code>\n<output>" shape.
  hostFn("execAsync", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           auto promiseCtor =
               rt.global().getPropertyAsFunction(rt, "Promise");
           if (!hasPermission("cli.exec")) {
             auto rejectFn = promiseCtor.getPropertyAsFunction(rt, "reject");
             return rejectFn.call(
                 rt, jsi::String::createFromUtf8(
                         rt, "ERR permission denied: cli.exec"));
           }
           if (count < 1) {
             auto rejectFn = promiseCtor.getPropertyAsFunction(rt, "reject");
             return rejectFn.call(
                 rt, jsi::String::createFromUtf8(
                         rt, "ERR usage: execAsync(cmdline)"));
           }
           std::string cmdline = jsString(rt, args[0]);
           auto executor = jsi::Function::createFromHostFunction(
               rt, jsi::PropNameID::forAscii(rt, "sevynExecAsyncExecutor"), 2,
               [cmdline](jsi::Runtime& rt2, const jsi::Value&,
                         const jsi::Value* eargs, size_t ecount) {
                 if (ecount < 1)
                   return jsi::Value::undefined();
                 jsi::Function resolve =
                     eargs[0].asObject(rt2).asFunction(rt2);
                 // Detached worker: runSevyn blocks up to 10 s. It
                 // never touches the runtime, and the completion
                 // queue is file-static, so nothing here can dangle.
                 std::thread([cmdline, resolve = std::move(resolve)]() mutable {
                   std::string result = runSevyn(cmdline);
                   std::lock_guard<std::mutex> lk(g_execMutex);
                   g_execCompletions.push(
                       ExecCompletion{std::make_shared<jsi::Function>(std::move(resolve)), std::move(result)});
                 }).detach();
                 return jsi::Value::undefined();
               });
           // Construct (not call): Promise(...) without `new` throws
           // "Promises must be constructed via new" in Hermes.
           jsi::Value executorValue(std::move(executor));
           return promiseCtor.callAsConstructor(rt, {std::move(executorValue)});
         });
  // Sevyn.execStream(cmdline, onChunk): execAsync with live output
  // (P9b). The worker runs runSevynStreaming and pushes each stdout
  // read to the completion queue as a chunk event, so the JS thread
  // calls onChunk(chunk) while the CLI is still running; the promise
  // still resolves with the same "<exit-code>\n<output>" shape when
  // the CLI exits. Chunks are raw pipe reads (up to 4 KiB), not
  // lines — the caller reassembles lines. Same permission gate and
  // same timeouts as execAsync (runSevynStreaming shares runSevyn's
  // carve-outs, including 300 s for `ai chat`); a missing onChunk
  // rejects like a missing cmdline. The shell's AI sidebar uses it
  // for chat turns so tokens render as they arrive; anything
  // without a streaming need keeps execAsync.
  hostFn("execStream", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           auto promiseCtor =
               rt.global().getPropertyAsFunction(rt, "Promise");
           if (!hasPermission("cli.exec")) {
             auto rejectFn = promiseCtor.getPropertyAsFunction(rt, "reject");
             return rejectFn.call(
                 rt, jsi::String::createFromUtf8(
                         rt, "ERR permission denied: cli.exec"));
           }
           if (count < 2 || !args[1].isObject()) {
             auto rejectFn = promiseCtor.getPropertyAsFunction(rt, "reject");
             return rejectFn.call(
                 rt, jsi::String::createFromUtf8(
                         rt, "ERR usage: execStream(cmdline, onChunk)"));
           }
           std::string cmdline = jsString(rt, args[0]);
           jsi::Function onChunk = args[1].asObject(rt).asFunction(rt);
           // onChunk is a move-only jsi::Function, but the
           // executor lambda must be CopyConstructible
           // (createFromHostFunction stores it in a std::function)
           // and one onChunk is called once per chunk — share it.
           // The worker only copies the pointer; the function is
           // only ever called on the JS thread (drainExecCompletions).
           auto onChunkShared =
               std::make_shared<jsi::Function>(std::move(onChunk));
           auto executor = jsi::Function::createFromHostFunction(
               rt, jsi::PropNameID::forAscii(rt, "sevynExecStreamExecutor"),
               2,
               [cmdline, onChunkShared](
                   jsi::Runtime& rt2, const jsi::Value&,
                   const jsi::Value* eargs, size_t ecount) mutable {
                 if (ecount < 1)
                   return jsi::Value::undefined();
                 jsi::Function resolve =
                     eargs[0].asObject(rt2).asFunction(rt2);
                 // Detached worker: runSevynStreaming blocks up to
                 // 300 s for an AI turn. It never touches the
                 // runtime, and the completion queue is file-static,
                 // so nothing here can dangle. Chunks push in read
                 // order and the resolve pushes last.
                 std::thread([cmdline, resolve = std::move(resolve),
                              onChunkShared]() mutable {
                   std::string result = runSevynStreaming(
                       cmdline, [onChunkShared](const std::string& chunk) {
                         std::lock_guard<std::mutex> lk(g_execMutex);
                         g_execCompletions.push(ExecCompletion{
                             onChunkShared, chunk, true});
                       });
                   std::lock_guard<std::mutex> lk(g_execMutex);
                   g_execCompletions.push(ExecCompletion{
                       std::make_shared<jsi::Function>(std::move(resolve)),
                       std::move(result), false});
                 }).detach();
                 return jsi::Value::undefined();
               });
           // Construct (not call): Promise(...) without `new` throws
           // "Promises must be constructed via new" in Hermes.
           jsi::Value executorValue(std::move(executor));
           return promiseCtor.callAsConstructor(rt, {std::move(executorValue)});
         });
  // Sevyn.subscribeComms(onEvent): P4 Messages — the true host push
  // API. commsd pushes timeline message events to subscribed clients
  // as they arrive (SUBSCRIBE verb); this holds the commsd socket
  // open on a reader thread and calls onEvent({roomId, eventId,
  // type, sender, body, ts}) on the JS thread per event, via the
  // comms queue the main loop drains — never on the reader thread,
  // never blocking the JS thread (the socket read blocks in the
  // reader thread only). Returns an unsubscribe function; calling
  // it stops delivery (the client disconnects, queued events for
  // it are dropped). Gated by cli.exec — the same trust boundary
  // as `sevyn comms`: the app already reaches commsd through the
  // CLI, and no new permission is introduced. A subscribe that
  // cannot reach commsd throws (fail cleanly — the app falls back
  // to its Refresh poll); a socket that drops AFTER a successful
  // subscribe reconnects in the background (CommsClient) — events
  // sent while disconnected are missed, and the app re-fetches
  // with MESSAGES on its next Refresh. One subscription per call;
  // each has its own socket. The callback is shared (shared_ptr),
  // not copied — a jsi::Function is move-only (the #364 execStream
  // lesson: never copy it into a std::function).
  hostFn("subscribeComms", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (!hasPermission("cli.exec"))
             throw jsi::JSError(
                 rt, "subscribeComms: permission denied: cli.exec");
           if (count < 1 || !args[0].isObject())
             throw jsi::JSError(rt, "ERR usage: subscribeComms(onEvent)");
           jsi::Function onEvent = args[0].asObject(rt).asFunction(rt);
           auto onEventShared =
               std::make_shared<jsi::Function>(std::move(onEvent));
           auto active = std::make_shared<std::atomic<bool>>(true);
           auto client = std::make_unique<CommsClient>();
           client->setHandler(
               [onEventShared, active](const CommsEvent& ev) {
                 std::lock_guard<std::mutex> lk(g_commsMutex);
                 g_commsQueue.push(
                     CommsQueueEvent{onEventShared, active, ev});
               });
           if (!client->start()) {
             throw jsi::JSError(
                 rt, "subscribeComms: cannot reach the comms daemon");
           }
           // Keep the client alive in the host; the unsubscribe
           // function below finds it by pointer and stops it.
           CommsClient* raw = client.get();
           commsClients_.push_back(std::move(client));
           // The unsubscribe function: a host function closing over
           // the raw client pointer + the active flag. It must be
           // CopyConstructible (createFromHostFunction stores it in
           // a std::function), so it captures by value (pointers +
           // shared_ptr), never the unique_ptr.
           jsi::Function unsubscribe =
               jsi::Function::createFromHostFunction(
                   rt, jsi::PropNameID::forAscii(rt, "sevynCommsUnsubscribe"),
                   0,
                   [this, raw, active](jsi::Runtime&, const jsi::Value&,
                                       const jsi::Value*, size_t) {
                 active->store(false);
                 // Erase + stop the client: stopping joins its
                 // reader thread, so no event can be queued after
                 // this returns. Erasing from the vector while the
                 // main loop is NOT draining is safe — this runs
                 // on the JS thread, and the drain runs on the
                 // same thread.
                 auto it = std::find_if(
                     commsClients_.begin(), commsClients_.end(),
                     [raw](const std::unique_ptr<CommsClient>& c) {
                       return c.get() == raw;
                     });
                 if (it != commsClients_.end())
                   commsClients_.erase(it);
                 return jsi::Value::undefined();
               });
           // Construct the Value explicitly (the same wrap the
           // Promise executor uses above) — a bare Function return
           // does not convert implicitly.
           return jsi::Value(std::move(unsubscribe));
         });
  // Sevyn.gamepads / getGamepadState / subscribeGamepad /
  // onGamepadButton: controller state + events from sevyn-gamepadd
  // (gamepad-client.h). Gated by the "gamepad" manifest permission
  // (the shell, empty appId, is exempt — hasPermission's standing
  // rule). The snapshot verbs are SYNCHRONOUS, like getStatus /
  // listApps: a local-socket roundtrip is sub-millisecond when the
  // daemon is up and an instant refusal when it is not, and the
  // shell's nav poll + Settings pane read them inline. The client
  // timeout (500 ms) bounds a wedged daemon. gamepads() throws on
  // permission-denied / daemon-unavailable (callers distinguish
  // "unavailable" from "no pads" that way); getGamepadState(i)
  // returns null when no pad sits at that index. Pad shape:
  // normalizeGamepadPad above; typed wrapper v2/apps/src/gamepad.ts.
  hostFn("gamepads", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!hasPermission("gamepad"))
             throw jsi::JSError(rt, "gamepads: permission denied: gamepad");
           jsi::Value reply = parseJsonLine(rt, gamepad_.list());
           std::string error = gamepadReplyError(rt, reply);
           if (!error.empty())
             throw jsi::JSError(rt, "gamepads: " + error);
           jsi::Value padsValue =
               reply.asObject(rt).getProperty(rt, "pads");
           if (!padsValue.isObject() ||
               !padsValue.asObject(rt).isArray(rt))
             return jsi::Value(jsi::Array(rt, 0));
           jsi::Array pads = padsValue.asObject(rt).getArray(rt);
           jsi::Array out(rt, pads.size(rt));
           for (size_t i = 0; i < pads.size(rt); i++) {
             jsi::Object pad =
                 pads.getValueAtIndex(rt, i).asObject(rt);
             // LIST carries no live state; merge STATE per pad so
             // buttons/axes are real, not zeros. A pad that
             // vanished between the two calls keeps its LIST shape
             // (zeroed state) rather than failing the snapshot.
             // jsi::Object is move-only; hold the STATE pad in an
             // optional and fall back to the LIST pad below.
             std::optional<jsi::Object> state;
             jsi::Value indexValue = pad.getProperty(rt, "index");
             if (indexValue.isNumber()) {
               try {
                 jsi::Value stateReply = parseJsonLine(
                     rt, gamepad_.state((int)indexValue.asNumber()));
                 if (gamepadReplyError(rt, stateReply).empty()) {
                   jsi::Value statePad =
                       stateReply.asObject(rt).getProperty(rt, "pad");
                   if (statePad.isObject())
                     state = statePad.asObject(rt);
                 }
               } catch (const jsi::JSError&) {
                 // Keep the LIST shape for this pad.
               }
             }
             out.setValueAtIndex(
                 rt, i,
                 normalizeGamepadPad(rt, pad, state ? *state : pad));
           }
           return jsi::Value(std::move(out));
         });
  hostFn("getGamepadState", 1,
         [this](jsi::Runtime& rt, const jsi::Value&,
                const jsi::Value* args, size_t count) {
           if (!hasPermission("gamepad"))
             throw jsi::JSError(
                 rt, "getGamepadState: permission denied: gamepad");
           if (count < 1 || !args[0].isNumber())
             return jsi::Value::null();
           jsi::Value reply = parseJsonLine(
               rt, gamepad_.state((int)args[0].asNumber()));
           if (!gamepadReplyError(rt, reply).empty())
             return jsi::Value::null();
           jsi::Value pad = reply.asObject(rt).getProperty(rt, "pad");
           if (!pad.isObject())
             return jsi::Value::null();
           jsi::Object padObj = pad.asObject(rt);
           return jsi::Value(normalizeGamepadPad(rt, padObj, padObj));
         });
  // Sevyn.subscribeGamepad(onEvent) / Sevyn.onGamepadButton(onButton):
  // the WATCH push API, mirroring subscribeComms — holds the
  // gamepadd socket open on a reader thread and delivers on the JS
  // thread via the gamepad queue (drainGamepadEvents).
  // subscribeGamepad gets every event ({type: watch|connected|
  // disconnected|state, index?, id?, pad?, pads?, buttons?,
  // buttonPressed?, axes?, timestamp?, raw}); onGamepadButton gets
  // only derived button edges ({index, button, pressed, value}) —
  // the shell nav surface. Drain also emits DeviceEvents
  // "gamepadconnected" / "gamepaddisconnected" / "gamepadbutton"
  // (and "sevynGamepad" with the full event) when the bundle has an
  // emitter. Both return an unsubscribe function and throw when the
  // permission is missing or sevyn-gamepadd cannot be reached (the
  // caller falls back to polling gamepads()); a socket that drops
  // after subscribing reconnects in the background — events sent
  // while disconnected are missed, never invented.
  auto subscribeGamepadImpl = [this](jsi::Runtime& rt,
                                     const jsi::Value* args, size_t count,
                                     bool buttonOnly) {
    if (!hasPermission("gamepad"))
      throw jsi::JSError(rt, "subscribeGamepad: permission denied: gamepad");
    if (count < 1 || !args[0].isObject())
      throw jsi::JSError(rt, "ERR usage: subscribeGamepad(onEvent)");
    jsi::Function onEvent = args[0].asObject(rt).asFunction(rt);
    auto onEventShared =
        std::make_shared<jsi::Function>(std::move(onEvent));
    auto active = std::make_shared<std::atomic<bool>>(true);
    auto client = std::make_unique<GamepadWatchClient>();
    client->setHandler([onEventShared, active, buttonOnly](
                           const GamepadEvent& ev) {
      std::lock_guard<std::mutex> lk(g_gamepadMutex);
      while (g_gamepadQueue.size() >= kMaxQueuedGamepadEvents)
        g_gamepadQueue.pop();
      g_gamepadQueue.push(
          GamepadQueueEvent{onEventShared, active, ev, buttonOnly});
    });
    if (!client->start()) {
      throw jsi::JSError(
          rt, "subscribeGamepad: cannot reach the gamepad daemon");
    }
    GamepadWatchClient* raw = client.get();
    gamepadWatchers_.push_back(std::move(client));
    jsi::Function unsubscribe = jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "sevynGamepadUnsubscribe"), 0,
        [this, raw, active](jsi::Runtime&, const jsi::Value&,
                            const jsi::Value*, size_t) {
          active->store(false);
          auto it = std::find_if(
              gamepadWatchers_.begin(), gamepadWatchers_.end(),
              [raw](const std::unique_ptr<GamepadWatchClient>& c) {
                return c.get() == raw;
              });
          if (it != gamepadWatchers_.end())
            gamepadWatchers_.erase(it);
          return jsi::Value::undefined();
        });
    return jsi::Value(std::move(unsubscribe));
  };
  hostFn("subscribeGamepad", 1,
         [subscribeGamepadImpl](jsi::Runtime& rt, const jsi::Value&,
                                const jsi::Value* args, size_t count) {
           return subscribeGamepadImpl(rt, args, count, false);
         });
  hostFn("onGamepadButton", 1,
         [subscribeGamepadImpl](jsi::Runtime& rt, const jsi::Value&,
                                const jsi::Value* args, size_t count) {
           return subscribeGamepadImpl(rt, args, count, true);
         });
  // Sevyn.gamepadRumble(index, strong, weak, ms): force-feedback
  // rumble through sevyn-gamepadd (FF_RUMBLE). Gated by the
  // "gamepad" permission like the snapshot verbs. Synchronous
  // (local-socket roundtrip, 500 ms bound). Returns the daemon's
  // reply as an object {ok, ...} — a pad without FF_RUMBLE is
  // {ok:false, error}, never a fake success; throws only on
  // permission denied (the gamepads() contract).
  hostFn("gamepadRumble", 4,
         [this](jsi::Runtime& rt, const jsi::Value&,
                const jsi::Value* args, size_t count) {
           if (!hasPermission("gamepad"))
             throw jsi::JSError(
                 rt, "gamepadRumble: permission denied: gamepad");
           if (count < 4 || !args[0].isNumber() || !args[1].isNumber() ||
               !args[2].isNumber() || !args[3].isNumber())
             return parseJsonLine(
                 rt, GamepadClient::errorJson(
                         "bad-argument",
                         "gamepadRumble(index, strong, weak, ms) "
                         "needs four numbers."));
           return parseJsonLine(
               rt, gamepad_.rumble((int)args[0].asNumber(),
                                   args[1].asNumber(), args[2].asNumber(),
                                   (int)args[3].asNumber()));
         });
  // Sevyn.gameRender(surfaceId, drawListJson) /
  // Sevyn.gameSurfaceStatus(): the wgpu game surface (engine
  // slice 2). Gated by the "game" manifest permission (shell
  // exempt). gameRender forwards the app's painter-ordered
  // draw-list ({"w":W,"h":H,"quads":[[x,y,w,h,"#rrggbb",radius,
  // z],...]}) to sevyn-gamed, which renders it with wgpu into
  // /sevyn-game-<id> SHM for the SevynGameView surface to
  // composite. Both return the daemon's reply object {ok,
  // backend, device, deviceType, software, ...} — software:true
  // means a CPU adapter (llvmpipe class), labeled honestly;
  // {ok:false,error} means no adapter/daemon and the app falls
  // back to RN Views. Synchronous; the client timeout (1 s)
  // bounds a wedged daemon, a real frame is a few ms.
  hostFn("gameSurfaceStatus", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!hasPermission("game"))
             throw jsi::JSError(
                 rt, "gameSurfaceStatus: permission denied: game");
           return parseJsonLine(rt, game_.status());
         });
  hostFn("gameRender", 2,
         [this](jsi::Runtime& rt, const jsi::Value&,
                const jsi::Value* args, size_t count) {
           if (!hasPermission("game"))
             throw jsi::JSError(rt, "gameRender: permission denied: game");
           if (count < 2 || !args[0].isNumber() || !args[1].isString())
             return parseJsonLine(
                 rt, GameClient::errorJson(
                         "bad-argument",
                         "gameRender(surfaceId, drawListJson) needs "
                         "a number and a JSON string."));
           return parseJsonLine(
               rt, game_.render((int)args[0].asNumber(),
                                jsString(rt, args[1])));
         });
  // Sevyn.gameNet(json): multiplayer session verbs forwarded
  // to sevyn-gamed (host/join/start/snapshot/poll/leave).
  // LAN/direct only — the daemon reply labels no-NAT/no-
  // matchmaking. Same "game" permission as gameRender.
  hostFn("gameNet", 1,
         [this](jsi::Runtime& rt, const jsi::Value&,
                const jsi::Value* args, size_t count) {
           if (!hasPermission("game"))
             throw jsi::JSError(rt, "gameNet: permission denied: game");
           if (count < 1 || !args[0].isString())
             return parseJsonLine(
                 rt, GameClient::errorJson(
                         "bad-argument", "gameNet(json) needs a JSON string."));
           return parseJsonLine(rt, game_.net(jsString(rt, args[0])));
         });
  // Sevyn.gamePresent(json): direct swapchain. json is
  // {"action":"start","rect":{"x":..,"y":..,"w":..,"h":..}} /
  // {"action":"move","rect":{...},"sizeChanged":bool} /
  // {"action":"stop"} / {"action":"status"}. Start asks the
  // daemon to create its Wayland toplevel, then adopts it into
  // this window's game-view rect via Genesis (kind=game,
  // pixels only). Any failure returns the daemon/bridge error
  // and the app keeps the SHM path, labeled — never a fake
  // direct-present claim.
  hostFn("gamePresent", 1,
         [this](jsi::Runtime& rt, const jsi::Value&,
                const jsi::Value* args, size_t count) {
           if (!hasPermission("game"))
             throw jsi::JSError(rt, "gamePresent: permission denied: game");
           if (count < 1 || !args[0].isString())
             return parseJsonLine(
                 rt, GameClient::errorJson(
                         "bad-argument",
                         "gamePresent(json) needs a JSON string."));
           std::string json = jsString(rt, args[0]);
           std::string action = menuEventField(json, "action");
           if (action == "status" || action == "stop") {
             if (action == "stop" && runtimeControl_) {
               std::string error;
               runtimeControl_->gameRelease(error);
             }
             return parseJsonLine(
                 rt, game_.present("{\"op\":\"" + action + "\"}"));
           }
           ContentRect rect{menuEventInt(json, "x"), menuEventInt(json, "y"),
                            menuEventInt(json, "w"), menuEventInt(json, "h")};
           if (rect.w <= 0 || rect.h <= 0)
             return parseJsonLine(
                 rt, GameClient::errorJson(
                         "bad-argument",
                         "gamePresent rect needs positive w/h."));
           if (action == "move") {
             if (!runtimeControl_)
               return parseJsonLine(
                   rt, GameClient::errorJson(
                           "game-unavailable", "No compositor bridge."));
             std::string error;
             bool sizeChanged = menuEventBool(json, "sizeChanged");
             if (!runtimeControl_->gameMove(rect, sizeChanged, error))
               return parseJsonLine(
                   rt, GameClient::errorJson("adopt-failed", error));
             return parseJsonLine(rt, "{\"ok\":true,\"present\":\"direct\"}");
           }
           if (action != "start")
             return parseJsonLine(
                 rt, GameClient::errorJson(
                         "bad-argument", "gamePresent action must be "
                                         "start/move/stop/status."));
           std::string startJson = "{\"op\":\"start\",\"width\":" +
                                   std::to_string(rect.w) + ",\"height\":" +
                                   std::to_string(rect.h) + "}";
           std::string reply = game_.present(startJson);
           if (reply.find("\"ok\":true") == std::string::npos)
             return parseJsonLine(rt, reply);
           int pid = menuEventInt(reply, "pid");
           if (pid <= 0 || !runtimeControl_) {
             game_.present("{\"op\":\"stop\"}");
             return parseJsonLine(
                 rt, GameClient::errorJson(
                         "game-unavailable",
                         "Daemon present started but no compositor "
                         "bridge to adopt it; SHM fallback."));
           }
           std::string error;
           if (!runtimeControl_->gameAdopt(pid, rect, error)) {
             game_.present("{\"op\":\"stop\"}");
             return parseJsonLine(
                 rt, GameClient::errorJson(
                         "adopt-failed",
                         error + " (SHM fallback)"));
           }
           return parseJsonLine(rt, reply);
         });
  // Sevyn.audio*: the RN audio module (port of PR #129) — async audiod
  // calls, off the JS thread via makeAsyncPromise (a dead daemon must
  // never block the UI). Each returns a Promise<string> resolving to
  // the daemon's JSON reply line (or a synthesized {ok:false,...} line
  // on validation/transport failure); the JS adapter
  // (v2/rn/renderer/sevyn-audio.js) parses the line and rejects with
  // an AudiodError carrying the stable code. Argument shape is
  // checked on the JS thread first (a non-number seek/volume or a
  // non-string scan dir is a bad-argument reply, never a throw); the
  // client validates values before any I/O.
  hostFn("audioPlay", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           std::string path = count >= 1 ? jsString(rt, args[0]) : "";
           AudiodClient client = audiod_;
           auto media = media_;
           return makeAsyncPromise(rt, [client, path, media] {
             std::string reply = client.play(path);
             media->noteAudioStarted(reply);
             return reply;
           });
         });
  hostFn("audioPause", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           AudiodClient client = audiod_;
           return makeAsyncPromise(rt, [client] { return client.pause(); });
         });
  hostFn("audioResume", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           AudiodClient client = audiod_;
           auto media = media_;
           return makeAsyncPromise(rt, [client, media] {
             std::string reply = client.resume();
             media->noteAudioStarted(reply);
             return reply;
           });
         });
  hostFn("audioStop", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           AudiodClient client = audiod_;
           auto media = media_;
           return makeAsyncPromise(rt, [client, media] {
             std::string reply = client.stop();
             media->noteAudioStopped(reply);
             return reply;
           });
         });
  hostFn("audioSeek", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isNumber())
             return makeAsyncPromise(rt, [] {
               return AudiodClient::errorJson(
                   "bad-argument", "Seek requires a number of seconds.");
             });
           double seconds = args[0].asNumber();
           AudiodClient client = audiod_;
           return makeAsyncPromise(rt, [client, seconds] {
             return client.seek(seconds);
           });
         });
  hostFn("audioVolume", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isNumber())
             return makeAsyncPromise(rt, [] {
               return AudiodClient::errorJson(
                   "bad-argument", "Volume requires a finite number 0..100.");
             });
           double volume = args[0].asNumber();
           AudiodClient client = audiod_;
           return makeAsyncPromise(rt, [client, volume] {
             return client.setVolume(volume);
           });
         });
  hostFn("audioMixerVolume", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isNumber())
             return makeAsyncPromise(rt, [] {
               return AudiodClient::errorJson(
                   "bad-argument",
                   "Mixer volume requires a finite number 0..100.");
             });
           double volume = args[0].asNumber();
           AudiodClient client = audiod_;
           return makeAsyncPromise(rt, [client, volume] {
             return client.setMixerVolume(volume);
           });
         });
  hostFn("audioStatus", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           AudiodClient client = audiod_;
           auto media = media_;
           std::string appId = appId_;
           return makeAsyncPromise(rt, [client, media, appId] {
             std::string reply = client.status();
             media->noteAudioStatus(appId, reply);
             return reply;
           });
         });
  hostFn("audioScan", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && !args[0].isString())
             return makeAsyncPromise(rt, [] {
               return AudiodClient::errorJson(
                   "bad-argument", "Scan requires a directory path.");
             });
           std::optional<std::string> dir;
           if (count >= 1)
             dir = jsString(rt, args[0]);
           AudiodClient client = audiod_;
           return makeAsyncPromise(rt, [client, dir] {
             return client.scan(dir);
           });
         });
  // Sevyn.video*: the RN video module — async videod calls, off the
  // JS thread via makeAsyncPromise (same pattern as Sevyn.audio*:
  // a socket roundtrip must never block the UI). Each returns a
  // Promise<string> resolving to the daemon's JSON reply line (or a
  // synthesized {ok:false,...} line on validation/transport
  // failure); the JS adapter parses the line and rejects with an
  // error carrying the stable code. videoOpen takes a URI (file,
  // http(s), or HLS); the id verbs take the small integer id
  // videoOpen returned. Argument shape is checked on the JS thread
  // first (a non-number id or seek is a bad-argument reply, never a
  // throw); the client validates values before any I/O.
  // Video id from a JS arg: a finite integral number >= 1, else -1.
  auto videoId = [](const jsi::Value* args, size_t count) {
    if (count < 1 || !args[0].isNumber())
      return -1;
    double d = args[0].asNumber();
    if (!std::isfinite(d) || d < 1 || std::floor(d) != d)
      return -1;
    return (int)d;
  };
  hostFn("videoOpen", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           std::string uri = count >= 1 ? jsString(rt, args[0]) : "";
           VideodClient client = videod_;
           auto media = media_;
           return makeAsyncPromise(rt, [client, uri, media] {
             std::string reply = client.open(uri);
             media->noteVideoOpen(reply);
             return reply;
           });
         });
  hostFn("videoPlay", 1,
         [this, videoId](jsi::Runtime& rt, const jsi::Value&,
                         const jsi::Value* args, size_t count) {
           int id = videoId(args, count);
           if (id < 1)
             return makeAsyncPromise(rt, [] {
               return VideodClient::errorJson(
                   "bad-argument", "Video play requires a video id.");
             });
           VideodClient client = videod_;
           return makeAsyncPromise(rt, [client, id] {
             return client.play(id);
           });
         });
  hostFn("videoPause", 1,
         [this, videoId](jsi::Runtime& rt, const jsi::Value&,
                         const jsi::Value* args, size_t count) {
           int id = videoId(args, count);
           if (id < 1)
             return makeAsyncPromise(rt, [] {
               return VideodClient::errorJson(
                   "bad-argument", "Video pause requires a video id.");
             });
           VideodClient client = videod_;
           return makeAsyncPromise(rt, [client, id] {
             return client.pause(id);
           });
         });
  hostFn("videoSeek", 2,
         [this, videoId](jsi::Runtime& rt, const jsi::Value&,
                         const jsi::Value* args, size_t count) {
           int id = videoId(args, count);
           if (id < 1)
             return makeAsyncPromise(rt, [] {
               return VideodClient::errorJson(
                   "bad-argument", "Video seek requires a video id.");
             });
           if (count < 2 || !args[1].isNumber())
             return makeAsyncPromise(rt, [] {
               return VideodClient::errorJson(
                   "bad-argument", "Seek requires a number of seconds.");
             });
           double seconds = args[1].asNumber();
           VideodClient client = videod_;
           return makeAsyncPromise(rt, [client, id, seconds] {
             return client.seek(id, seconds);
           });
         });
  hostFn("videoStop", 1,
         [this, videoId](jsi::Runtime& rt, const jsi::Value&,
                         const jsi::Value* args, size_t count) {
           int id = videoId(args, count);
           if (id < 1)
             return makeAsyncPromise(rt, [] {
               return VideodClient::errorJson(
                   "bad-argument", "Video stop requires a video id.");
             });
           VideodClient client = videod_;
           auto media = media_;
           return makeAsyncPromise(rt, [client, id, media] {
             std::string reply = client.stop(id);
             media->noteVideoStop(id, reply);
             return reply;
           });
         });
  hostFn("videoStatus", 1,
         [this, videoId](jsi::Runtime& rt, const jsi::Value&,
                         const jsi::Value* args, size_t count) {
           int id = videoId(args, count);
           if (id < 1)
             return makeAsyncPromise(rt, [] {
               return VideodClient::errorJson(
                   "bad-argument", "Video status requires a video id.");
             });
           VideodClient client = videod_;
           return makeAsyncPromise(rt, [client, id] {
             return client.status(id);
           });
         });
  hostFn("videoSetMuted", 2,
         [this, videoId](jsi::Runtime& rt, const jsi::Value&,
                         const jsi::Value* args, size_t count) {
           int id = videoId(args, count);
           if (id < 1)
             return makeAsyncPromise(rt, [] {
               return VideodClient::errorJson(
                   "bad-argument", "Video setMuted requires a video id.");
             });
           if (count < 2 || !args[1].isBool())
             return makeAsyncPromise(rt, [] {
               return VideodClient::errorJson(
                   "bad-argument",
                   "Video setMuted requires a boolean muted flag.");
             });
           bool muted = args[1].getBool();
           VideodClient client = videod_;
           return makeAsyncPromise(rt, [client, id, muted] {
             return client.setMuted(id, muted);
           });
         });
  // Sevyn.camera*: the RN camera module — async camd calls, off the
  // JS thread via makeAsyncPromise (same pattern as Sevyn.video*).
  // Each returns a Promise<string> resolving to the daemon's JSON
  // reply line (or a synthesized {ok:false,...} line on validation/
  // transport failure); the JS adapter parses the line and rejects
  // with an error carrying the stable code. Every verb is gated on
  // the `camera` permission: an app without it gets a
  // permission-denied reply and camd never sees the call. The
  // picture is not part of this surface: preview frames paint
  // through the "camera:live" image source, encoded MJPEG records
  // land in the /sevyn-camera-enc ring (camera-frame.h). Leases
  // live in camd — a status poll renews them, so an app that stops
  // polling stops the camera.
  auto cameraDenied = [](jsi::Runtime& rt) {
    return makeAsyncPromise(rt, [] {
      return CamdClient::errorJson(
          "permission-denied",
          "This app does not have the camera permission.");
    });
  };
  // A camera numeric arg: a finite integral number, else fallback.
  auto cameraInt = [](const jsi::Value* args, size_t count, size_t i,
                      int fallback) {
    if (count <= i || !args[i].isNumber())
      return fallback;
    double d = args[i].asNumber();
    if (!std::isfinite(d) || std::floor(d) != d)
      return fallback;
    return (int)d;
  };
  hostFn("cameraStatus", 0,
         [this, cameraDenied](jsi::Runtime& rt, const jsi::Value&,
                              const jsi::Value*, size_t) {
           if (!hasPermission("camera"))
             return cameraDenied(rt);
           CamdClient client = camd_;
           return makeAsyncPromise(rt, [client] { return client.status(); });
         });
  hostFn("cameraList", 0,
         [this, cameraDenied](jsi::Runtime& rt, const jsi::Value&,
                              const jsi::Value*, size_t) {
           if (!hasPermission("camera"))
             return cameraDenied(rt);
           CamdClient client = camd_;
           return makeAsyncPromise(rt, [client] { return client.list(); });
         });
  hostFn("cameraStreamStart", 2,
         [this, cameraDenied, cameraInt](jsi::Runtime& rt,
                                         const jsi::Value&,
                                         const jsi::Value* args,
                                         size_t count) {
           if (!hasPermission("camera"))
             return cameraDenied(rt);
           int w = cameraInt(args, count, 0, 0);
           int h = cameraInt(args, count, 1, 0);
           CamdClient client = camd_;
           return makeAsyncPromise(
               rt, [client, w, h] { return client.streamStart(w, h); });
         });
  hostFn("cameraStreamStop", 0,
         [this, cameraDenied](jsi::Runtime& rt, const jsi::Value&,
                              const jsi::Value*, size_t) {
           if (!hasPermission("camera"))
             return cameraDenied(rt);
           CamdClient client = camd_;
           return makeAsyncPromise(
               rt, [client] { return client.streamStop(); });
         });
  hostFn("cameraStreamStatus", 0,
         [this, cameraDenied](jsi::Runtime& rt, const jsi::Value&,
                              const jsi::Value*, size_t) {
           if (!hasPermission("camera"))
             return cameraDenied(rt);
           CamdClient client = camd_;
           return makeAsyncPromise(
               rt, [client] { return client.streamStatus(); });
         });
  hostFn("cameraCapture", 1,
         [this, cameraDenied](jsi::Runtime& rt, const jsi::Value&,
                              const jsi::Value* args, size_t count) {
           if (!hasPermission("camera"))
             return cameraDenied(rt);
           std::string path =
               count >= 1 && args[0].isString() ? jsString(rt, args[0]) : "";
           CamdClient client = camd_;
           return makeAsyncPromise(
               rt, [client, path] { return client.capture(path); });
         });
  hostFn("cameraEncStart", 4,
         [this, cameraDenied, cameraInt](jsi::Runtime& rt,
                                         const jsi::Value&,
                                         const jsi::Value* args,
                                         size_t count) {
           if (!hasPermission("camera"))
             return cameraDenied(rt);
           int w = cameraInt(args, count, 0, 0);
           int h = cameraInt(args, count, 1, 0);
           int fps = cameraInt(args, count, 2, 30);
           int quality = cameraInt(args, count, 3, 80);
           CamdClient client = camd_;
           return makeAsyncPromise(rt, [client, w, h, fps, quality] {
             return client.encStart(w, h, fps, quality);
           });
         });
  hostFn("cameraEncStop", 0,
         [this, cameraDenied](jsi::Runtime& rt, const jsi::Value&,
                              const jsi::Value*, size_t) {
           if (!hasPermission("camera"))
             return cameraDenied(rt);
           CamdClient client = camd_;
           return makeAsyncPromise(rt, [client] { return client.encStop(); });
         });
  hostFn("cameraEncStatus", 0,
         [this, cameraDenied](jsi::Runtime& rt, const jsi::Value&,
                              const jsi::Value*, size_t) {
           if (!hasPermission("camera"))
             return cameraDenied(rt);
           CamdClient client = camd_;
           return makeAsyncPromise(
               rt, [client] { return client.encStatus(); });
         });
  hostFn("listApps", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           std::vector<AppInfo> apps =
               appClient_ ? appClient_->listApps() : std::vector<AppInfo>{};
           // Diagnostic (icons PR #102): the dock showed 15 apps
           // while appd lists 16 — log what the host returns so the
           // next CI run pins the gap to the host or the shell.
           std::string ids;
           for (const auto& a : apps) {
             if (!ids.empty())
               ids += ",";
             ids += a.id;
           }
           logLine("HOST listApps %zu apps: %s", apps.size(), ids.c_str());
           jsi::Array arr(rt, apps.size());
           for (size_t i = 0; i < apps.size(); i++) {
             jsi::Object o(rt);
             o.setProperty(rt, "id", apps[i].id.c_str());
             o.setProperty(rt, "name", apps[i].name.c_str());
             o.setProperty(rt, "version", apps[i].version.c_str());
             o.setProperty(rt, "build", (double)apps[i].build);
             o.setProperty(rt, "color", apps[i].color.c_str());
             o.setProperty(rt, "glyph", apps[i].glyph.c_str());
             o.setProperty(rt, "system", apps[i].system);
             o.setProperty(rt, "protected", apps[i].protected_);
             o.setProperty(rt, "singleInstance", apps[i].singleInstance);
             jsi::Array perms(rt, apps[i].permissions.size());
             for (size_t j = 0; j < apps[i].permissions.size(); j++)
               perms.setValueAtIndex(rt, j,
                                     apps[i].permissions[j].c_str());
             o.setProperty(rt, "permissions", perms);
             if (!apps[i].iconLight.empty())
               o.setProperty(rt, "iconLight", apps[i].iconLight.c_str());
             if (!apps[i].iconDark.empty())
               o.setProperty(rt, "iconDark", apps[i].iconDark.c_str());
             arr.setValueAtIndex(rt, i, o);
           }
           return arr;
         });
  hostFn("launchApp", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           // M3: the real app runtime — appd spawns a sandboxed host
           // for the app in its own window. The shell shows
           // "Starting…" until the LAUNCHED/STOPPED event arrives.
           // The optional second argument is the file to open: appd
           // starts the host with --open <path>, or delivers it to
           // the running instance as EVENT OPEN.
           if (count >= 1) {
             std::string id = jsString(rt, args[0]);
             std::string path;
             if (count >= 2 && args[1].isString())
               path = jsString(rt, args[1]);
             bool ok = appClient_ && appClient_->launchApp(id, path);
             logLine("LAUNCH %s %s%s", id.c_str(), ok ? "ok" : "failed",
                     path.empty() ? "" : " (open file)");
             return jsi::Value(ok);
           }
           return jsi::Value(false);
         });
  hostFn("focusApp", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           // Window-focus fix: ask appd to focus a running app
           // (EVENT FOCUS to its most recent instance; the target
           // host raises its window). False when not running.
           if (count >= 1) {
             std::string id = jsString(rt, args[0]);
             bool ok = appClient_ && appClient_->focusApp(id);
             logLine("FOCUS %s %s", id.c_str(), ok ? "ok" : "failed");
             return jsi::Value(ok);
           }
           return jsi::Value(false);
         });
  hostFn("onAppEvent", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             appEventHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasAppEventHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Menus (M4, design §6.1): the app/shell registers its menu bar
  // and opens popups; Genesis draws them and returns the pick as a
  // bridge event (§6.2). No UI change lands here — the shell's menu
  // bar and system menu are M5; this is the host side M5 builds on.
  // setMenuBar replaces the whole bar: menu-clear first (a
  // re-registration that dropped a menu must not leave it
  // registered), then one menu-set per menu. False when the bar is
  // invalid (see menu-json.h) or a bridge op fails; the failure is
  // logged with the compositor's error. A menu-set that fails
  // part-way leaves the earlier menus registered — the caller
  // re-calls setMenuBar to repair the bar, the same way it
  // re-registers after any state change.
  hostFn("setMenuBar", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isObject() || !runtimeControl_)
             return jsi::Value(false);
           std::vector<Menu> menus;
           try {
             jsi::Array arr = args[0].asObject(rt).asArray(rt);
             for (size_t i = 0; i < arr.size(rt); i++) {
               Menu menu;
               if (!menuFromJs(rt, arr.getValueAtIndex(rt, i), menu)) {
                 logLine("MENU setMenuBar: menu %zu is not a menu object",
                         i);
                 return jsi::Value(false);
               }
               std::string error;
               if (!validateMenu(menu, error)) {
                 logLine("MENU setMenuBar: menu \"%s\" invalid: %s",
                         menu.id.c_str(), error.c_str());
                 return jsi::Value(false);
               }
               menus.push_back(std::move(menu));
             }
           } catch (const jsi::JSError& e) {
             logLine("MENU setMenuBar: bad menu array: %s",
                     e.getMessage().c_str());
             return jsi::Value(false);
           }
           std::string error;
           if (!runtimeControl_->menuClear(error)) {
             logLine("MENU setMenuBar: menu-clear failed: %s",
                     error.c_str());
             return jsi::Value(false);
           }
           for (const Menu& menu : menus) {
             if (!runtimeControl_->menuSet(menuJson(menu), error)) {
               logLine("MENU setMenuBar: menu-set \"%s\" failed: %s",
                       menu.id.c_str(), error.c_str());
               return jsi::Value(false);
             }
           }
           return jsi::Value(true);
         });
  // openMenu({menu, x, y}) opens a registered menu by id; openMenu
  // ({items, x, y}) opens an ad-hoc popup with inline items (a
  // context menu — the items are not registered). Exactly one of
  // `menu` / `items` must be present. False when the shape is bad,
  // the items are invalid, or the bridge op fails ("unknown menu"
  // for an id this session never registered).
  hostFn("openMenu", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isObject() || !runtimeControl_)
             return jsi::Value(false);
           jsi::Object opts = args[0].asObject(rt);
           int x = (int)jsNumber(rt, jsProp(rt, opts, "x"), 0);
           int y = (int)jsNumber(rt, jsProp(rt, opts, "y"), 0);
           std::string error;
           bool hasMenu = hasProp(rt, opts, "menu");
           bool hasItems = hasProp(rt, opts, "items");
           if (hasMenu == hasItems) {
             logLine("MENU openMenu: pass exactly one of menu / items");
             return jsi::Value(false);
           }
           if (hasMenu) {
             std::string id = jsString(rt, jsProp(rt, opts, "menu"));
             if (id.empty()) {
               logLine("MENU openMenu: empty menu id");
               return jsi::Value(false);
             }
             if (!runtimeControl_->menuOpenById(id, x, y, error)) {
               logLine("MENU openMenu \"%s\" failed: %s", id.c_str(),
                       error.c_str());
               return jsi::Value(false);
             }
             return jsi::Value(true);
           }
           std::vector<MenuItem> items;
           try {
             jsi::Value v = jsProp(rt, opts, "items");
             if (!v.isObject())
               return jsi::Value(false);
             jsi::Array arr = v.asObject(rt).asArray(rt);
             for (size_t i = 0; i < arr.size(rt); i++) {
               MenuItem item;
               if (!menuItemFromJs(rt, arr.getValueAtIndex(rt, i), item)) {
                 logLine("MENU openMenu: item %zu is not a menu item", i);
                 return jsi::Value(false);
               }
               items.push_back(std::move(item));
             }
           } catch (const jsi::JSError& e) {
             logLine("MENU openMenu: bad items array: %s",
                     e.getMessage().c_str());
             return jsi::Value(false);
           }
           if (!validateMenuItems(items, error)) {
             logLine("MENU openMenu: items invalid: %s", error.c_str());
             return jsi::Value(false);
           }
           if (!runtimeControl_->menuOpenInline(menuItemsJson(items), x, y,
                                                error)) {
             logLine("MENU openMenu inline failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  // Explicit dismiss: closes the open menu without a pick (the
  // click-away / Esc paths close it without an op). False when
  // there is no compositor to ask.
  hostFn("closeMenu", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!runtimeControl_)
             return jsi::Value(false);
           std::string error;
           if (!runtimeControl_->menuClose(error)) {
             logLine("MENU closeMenu failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  // Pick dispatch (design §6.2): the host calls the handler with
  // {menu, item} when Genesis reports a pick. The JS that owns the
  // menu maps the item id to its action and runs it. A picked item
  // the owner no longer recognizes (stale id — the menu was
  // re-registered between open and pick) is a no-op in JS.
  hostFn("onMenuPick", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             menuPickHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasMenuPickHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Dismiss dispatch: the host calls the handler with {menu} when
  // the open menu closes without a pick (click-away, Esc, Tab).
  // The shell needs it to clear its "a dropdown is open" state
  // (M5's title switching tracks exactly that).
  hostFn("onMenuDismiss", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             menuDismissHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasMenuDismissHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Focus dispatch (M5, design §5.5): the host calls the handler
  // with {appId, title} when Genesis reports a focus change. The
  // event is broadcast to every bridge connection, so an app host
  // receives it too — only the shell subscribes (its top bar
  // shows the active app's name). Empty appId/title means no
  // focused window (the desktop). The handler is called on the
  // same drain as the menu picks above; a throwing handler is
  // logged, not fatal.
  hostFn("onFocusChanged", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             focusChangedHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasFocusChangedHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Minimized dispatch (gap unit 36): the host calls the handler
  // with {session, appId, title, minimized} when Genesis reports
  // a window minimizing, restoring, or closing while minimized
  // (minimized:false covers restore and close). Broadcast to
  // every bridge connection like focus-changed, so an app host
  // receives it too — only the shell subscribes (its dock shows
  // a tile per minimized window right of a separator). Same
  // drain as the menu picks; a throwing handler is logged.
  hostFn("onMinimizedChanged", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             minimizedChangedHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasMinimizedChangedHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Launcher dispatch (C10 follow-up, Genesis #64): the host calls
  // the handler when Genesis reports a launcher-requested event —
  // the user pressed Cmd+Space anywhere (the compositor swallows
  // the chord, so the focused app never sees it). The event is
  // broadcast to every bridge connection, so an app host receives
  // it too — only the shell subscribes (it toggles the Launcher).
  // The event carries no payload; the handler takes no argument.
  // The handler is called on the same drain as the menu picks
  // above; a throwing handler is logged, not fatal.
  hostFn("onLauncherRequested", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             launcherRequestedHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasLauncherRequestedHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Lock dispatch (gap unit 19): the host calls the handler when
  // Genesis reports a lock-requested event — the user pressed a
  // lock chord anywhere (Ctrl-Cmd-Q or Super+L; the compositor
  // swallows the chord, so the focused app never sees it). The
  // event is broadcast to every bridge connection, so an app host
  // receives it too — only the shell subscribes (it logs until the
  // lock screen lands in unit 33). The event carries no payload;
  // the handler takes no argument. The handler is called on the
  // same drain as the menu picks above; a throwing handler is
  // logged, not fatal.
  hostFn("onLockRequested", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             lockRequestedHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasLockRequestedHandler_ = true;
           }
           return jsi::Value::undefined();
         });

  // Screenshot dispatch (gap unit 24): the host calls the handler
  // when Genesis reports a screenshot-requested event — the user
  // pressed Print anywhere (the compositor swallows the key, so
  // the focused app never sees it). Broadcast like the launcher;
  // only the shell subscribes (it runs `sevyn screenshot`). No
  // payload; the handler takes no argument.
  hostFn("onScreenshotRequested", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             screenshotRequestedHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasScreenshotRequestedHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Volume-key dispatch (gap unit 25): the host calls the handler
  // with "up" / "down" / "mute" when Genesis reports a volume-key
  // event — the user pressed an XF86 volume key anywhere. The
  // keys fire even while locked (Genesis-side); the shell commits
  // the step to the existing volume backend. Only the shell
  // subscribes.
  hostFn("onVolumeKey", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             volumeKeyHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasVolumeKeyHandler_ = true;
           }
           return jsi::Value::undefined();
         });

  // Brightness-key dispatch (gap unit 27): the host calls the
  // handler with "up" / "down" when Genesis reports a
  // brightness-key event — the user pressed an XF86 brightness
  // key anywhere. The keys fire even while locked (Genesis-side);
  // the shell commits the step to statusd's backlight (unit 26).
  // Only the shell subscribes.
  hostFn("onBrightnessKey", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             brightnessKeyHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasBrightnessKeyHandler_ = true;
           }
           return jsi::Value::undefined();
         });

  // Displays (P5, design §6.1): the bridge display ops, for the
  // Settings Displays section. getDisplayStatus returns the
  // compositor's `display-status` reply JSON as a string (mode +
  // outputs + modes); "" when the compositor cannot be reached.
  // setDisplayMode(mode, side) arms mirror/extend (side "left" /
  // "right", extend only); setDisplayOutput(output, w, h) sets a
  // secondary output's mode. Both return false when the shape is
  // bad or the bridge op fails ("unknown output", "primary output
  // mode is fixed", "no mode at that size"). The ops only arm the
  // change — the compositor applies it on its next round.
  hostFn("getDisplayStatus", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!runtimeControl_)
             return jsi::String::createFromUtf8(rt, "");
           std::string statusJson;
           std::string error;
           if (!runtimeControl_->displayStatus(statusJson, error)) {
             logLine("DISPLAY getDisplayStatus failed: %s", error.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           return jsi::String::createFromUtf8(rt, statusJson);
         });
  hostFn("setDisplayMode", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 2 || !args[0].isString() || !args[1].isString() ||
               !runtimeControl_)
             return jsi::Value(false);
           std::string mode = jsString(rt, args[0]);
           std::string side = jsString(rt, args[1]);
           if (mode != "mirror" && mode != "extend")
             return jsi::Value(false);
           if (side != "left" && side != "right")
             return jsi::Value(false);
           std::string error;
           if (!runtimeControl_->displayMode(mode, side, error)) {
             logLine("DISPLAY setDisplayMode failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  hostFn("setDisplayOutput", 3,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 3 || !args[0].isString() || !args[1].isNumber() ||
               !args[2].isNumber() || !runtimeControl_)
             return jsi::Value(false);
           std::string output = jsString(rt, args[0]);
           int w = (int)jsNumber(rt, args[1], 0);
           int h = (int)jsNumber(rt, args[2], 0);
           if (output.empty() || w <= 0 || h <= 0)
             return jsi::Value(false);
           std::string error;
           if (!runtimeControl_->displayOutput(output, w, h, error)) {
             logLine("DISPLAY setDisplayOutput failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  // Workspaces (gap unit 34): the bridge workspace ops, for the
  // shell's top-bar indicator. getWorkspaces returns the
  // compositor's `workspace-list` reply JSON as a string
  // (workspaces + current); "" when the compositor cannot be
  // reached. switchWorkspace(index) switches (creating
  // workspaces up to index — dynamic Spaces) and returns the
  // resulting reply JSON, "" on a bad shape or bridge failure.
  // Genesis broadcasts no workspace-changed event, so the shell
  // polls getWorkspaces; only the shell calls either.
  hostFn("getWorkspaces", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!runtimeControl_)
             return jsi::String::createFromUtf8(rt, "");
           std::string listJson;
           std::string error;
           if (!runtimeControl_->workspaceList(listJson, error)) {
             logLine("WORKSPACE getWorkspaces failed: %s", error.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           return jsi::String::createFromUtf8(rt, listJson);
         });
  hostFn("switchWorkspace", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isNumber() || !runtimeControl_)
             return jsi::String::createFromUtf8(rt, "");
           int index = (int)jsNumber(rt, args[0], -1);
           if (index < 0 || index > 63)
             return jsi::String::createFromUtf8(rt, "");
           std::string listJson;
           std::string error;
           if (!runtimeControl_->workspaceSwitch(index, listJson, error)) {
             logLine("WORKSPACE switchWorkspace %d failed: %s", index,
                     error.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           logLine("WORKSPACE switch index=%d", index);
           return jsi::String::createFromUtf8(rt, listJson);
         });
  // Lock (P4): the idle auto-lock trigger's clock and its guard.
  // getIdleSecs returns the longest idle time across outputs, in
  // seconds (the compositor's last-activity clock — every pointer,
  // key, and touch input resets it, so typing in an app counts as
  // activity). -1 when the compositor cannot be reached: the caller
  // treats that as "unknown", never as idle. isLocked returns the
  // live session-locked state from the bridge lock-status op —
  // `sevyn lock status` cannot answer it (it only reads the
  // passcode record). Tri-state: true/false when the bridge
  // answers, null when unreachable — unknown must never be
  // conflated with unlocked, or a boot/idle trigger engages blind
  // (the black-screen class: lock engaged, no surface painted).
  hostFn("getIdleSecs", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!runtimeControl_)
             return jsi::Value(-1.0);
           long long secs = -1;
           std::string error;
           if (!runtimeControl_->idleSecs(secs, error)) {
             logLine("LOCK getIdleSecs failed: %s", error.c_str());
             return jsi::Value(-1.0);
           }
           return jsi::Value((double)secs);
         });
  hostFn("isLocked", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!runtimeControl_)
             return jsi::Value::null();
           bool locked = false;
           std::string error;
           if (!runtimeControl_->lockStatus(locked, error)) {
             logLine("LOCK isLocked failed: %s", error.c_str());
             return jsi::Value::null();
           }
           return jsi::Value(locked);
         });
  // Windows (P6, mini player): setWindowAlwaysOnTop(true) sets
  // the C8 always-on-top flag on this window (stays above normal
  // windows, below Top layer surfaces, without stealing focus);
  // setWindowSize(w, h) sets this window's content size through
  // the C5 window-resize op. Both are addressed to this host's own
  // bridge session (runtime:<pid>), so a window can only ever act
  // on itself. Both return false when the shape is bad or the
  // bridge op fails (no compositor — the Weston CI guests — is a
  // false, never a throw; the caller renders at the default size
  // instead).
  hostFn("setWindowAlwaysOnTop", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isBool() || !runtimeControl_)
             return jsi::Value(false);
           std::string error;
           if (!runtimeControl_->windowAlwaysOnTop(args[0].getBool(), error)) {
             logLine("WINDOW setWindowAlwaysOnTop failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  // Text input (gap unit 18): Sevyn.textInputActive(true/false)
  // records whether this window has a focused text field, so the
  // compositor's conflict rule forwards Ctrl+arrows to the client
  // (word jump) instead of snapping the window. Deduped in C++
  // (setTextInputActive sends only on a change); the Fabric
  // runtime reports through the same helper, so reconciler and
  // Fabric apps signal through one path. Returns false when the
  // shape is bad, there is no control server, or the bridge op
  // fails (no compositor — the Weston CI guests — is a false,
  // never a throw; the caller renders as before).
  hostFn("textInputActive", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isBool() || !runtimeControl_)
             return jsi::Value(false);
           return jsi::Value(setTextInputActive(args[0].getBool()));
         });
  hostFn("setWindowSize", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 2 || !args[0].isNumber() || !args[1].isNumber() ||
               !runtimeControl_)
             return jsi::Value(false);
           int w = (int)jsNumber(rt, args[0], 0);
           int h = (int)jsNumber(rt, args[1], 0);
           if (w <= 0 || h <= 0)
             return jsi::Value(false);
           std::string error;
           if (!runtimeControl_->windowResize(w, h, error)) {
             logLine("WINDOW setWindowSize failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  // Sevyn.centerWindow(): center this window on the primary
  // output now (the forced form of the off-screen self-heal —
  // window-self-heal.h). App windows only; a maximized /
  // fullscreen / tiled / minimized window is left alone.
  // Returns false when the heal was skipped or the bridge op
  // failed (no compositor is a false, never a throw — the
  // setWindowSize rule).
  hostFn("centerWindow", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           (void)rt;
           (void)args;
           (void)count;
           return jsi::Value(healWindowOffScreen(true, "centerWindow"));
         });
  // Genesis shell follow-ups (pin 79f20e41): the shell/app
  // consumers for the compositor capabilities merged in Genesis
  // #76/#78/#80/#81/#83/#84. Every op is a bridge round trip
  // through RuntimeControlServer; false / "" when the shape is
  // bad or the compositor cannot be reached (never a throw).
  // Menu appearance (instant-apply): the shell sends mode +
  // accent on every theme change; Genesis re-renders even an
  // open menu in the new palette.
  hostFn("setMenuAppearance", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 2 || !args[0].isString() || !args[1].isString() ||
               !runtimeControl_)
             return jsi::Value(false);
           std::string error;
           if (!runtimeControl_->menuAppearance(jsString(rt, args[0]),
                                                jsString(rt, args[1]),
                                                error)) {
             logLine("MENU setMenuAppearance failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  // Placement policy: where new windows land. The shell sends
  // "center" at startup (remembered per-app locations still
  // restore regardless of policy).
  hostFn("setPlacementPolicy", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isString() || !runtimeControl_)
             return jsi::Value(false);
           std::string error;
           if (!runtimeControl_->placementPolicy(jsString(rt, args[0]),
                                                 error)) {
             logLine("WINDOW setPlacementPolicy failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  // Context-menu registration: register this session's
  // right-click menu under Genesis's "context" id (menu-set
  // without the menu-clear setMenuBar does — the bar survives).
  // Genesis opens it at the pointer on a frame/desktop
  // right-click; with none registered it broadcasts
  // context-menu-requested instead (onContextMenuRequested).
  hostFn("registerContextMenu", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isObject() || !runtimeControl_)
             return jsi::Value(false);
           std::vector<MenuItem> items;
           try {
             jsi::Array arr = args[0].asObject(rt).asArray(rt);
             for (size_t i = 0; i < arr.size(rt); i++) {
               MenuItem item;
               if (!menuItemFromJs(rt, arr.getValueAtIndex(rt, i), item)) {
                 logLine("MENU registerContextMenu: item %zu is not a menu "
                         "item",
                         i);
                 return jsi::Value(false);
               }
               items.push_back(std::move(item));
             }
           } catch (const jsi::JSError& e) {
             logLine("MENU registerContextMenu: bad items array: %s",
                     e.getMessage().c_str());
             return jsi::Value(false);
           }
           Menu menu;
           menu.id = "context";
           menu.title = "";
           menu.items = std::move(items);
           std::string error;
           if (!validateMenu(menu, error)) {
             logLine("MENU registerContextMenu invalid: %s", error.c_str());
             return jsi::Value(false);
           }
           if (!runtimeControl_->menuSet(menuJson(menu), error)) {
             logLine("MENU registerContextMenu failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  hostFn("onContextMenuRequested", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             contextMenuRequestedHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasContextMenuRequestedHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Backdrop blur regions for shell surfaces (dock pill, top
  // bar): Genesis blurs what is behind the named output-space
  // rect. setBackdropBlur(id, x, y, w, h, radius[, output]);
  // clearBackdropBlur(id) removes it.
  hostFn("setBackdropBlur", 6,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 6 || !args[0].isString() || !runtimeControl_)
             return jsi::Value(false);
           std::string output =
               count >= 7 && args[6].isString() ? jsString(rt, args[6]) : "";
           std::string error;
           if (!runtimeControl_->backdropBlur(
                   jsString(rt, args[0]), output,
                   (int)jsNumber(rt, args[1], 0),
                   (int)jsNumber(rt, args[2], 0),
                   (int)jsNumber(rt, args[3], 0),
                   (int)jsNumber(rt, args[4], 0), jsNumber(rt, args[5], 16),
                   error)) {
             logLine("BLUR setBackdropBlur failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  hostFn("clearBackdropBlur", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isString() || !runtimeControl_)
             return jsi::Value(false);
           std::string error;
           if (!runtimeControl_->backdropBlurClear(jsString(rt, args[0]),
                                                   error)) {
             logLine("BLUR clearBackdropBlur failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  // Primary-output switch: Genesis re-homes its primary
  // (display-primary), then this host re-homes its layer
  // surface onto the same output (wayland.cc) so the shell /
  // overlay follow the switch instead of painting on the old
  // display. False when Genesis refuses (unknown output); the
  // local re-home is best-effort after a successful switch (a
  // not-yet-bound output re-homes on its name event).
  hostFn("setDisplayPrimary", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isString() || !runtimeControl_)
             return jsi::Value(false);
           std::string output = jsString(rt, args[0]);
           std::string error;
           if (!runtimeControl_->displayPrimary(output, error)) {
             logLine("DISPLAY setDisplayPrimary %s failed: %s",
                     output.c_str(), error.c_str());
             return jsi::Value(false);
           }
           if (wayland_) wayland_->setPrimaryOutput(output);
           logLine("DISPLAY primary=%s", output.c_str());
           return jsi::Value(true);
         });
  // Lock subscription: subscribeLockState() sends lock-subscribe
  // and returns the current locked state (false also when
  // unreachable — the snapshot event that follows is the
  // truth); onLockStateChanged receives {locked, reason} for
  // the snapshot and every later transition.
  hostFn("subscribeLockState", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!runtimeControl_)
             return jsi::Value(false);
           bool locked = false;
           std::string error;
           if (!runtimeControl_->lockSubscribe(locked, error)) {
             logLine("LOCK subscribeLockState failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(locked);
         });
  hostFn("onLockStateChanged", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             lockStateChangedHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasLockStateChangedHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Tiling mode (persistent, per workspace): setTilingMode
  // (enabled[, index]) / getTilingState([index]) return the
  // bridge reply JSON (tiling + current + windows), "" on
  // failure. The shell's workspace indicator is the surface.
  hostFn("setTilingMode", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isBool() || !runtimeControl_)
             return jsi::String::createFromUtf8(rt, "");
           int index =
               count >= 2 && args[1].isNumber()
                   ? (int)jsNumber(rt, args[1], -1)
                   : -1;
           std::string reply;
           std::string error;
           if (!runtimeControl_->tilingMode(args[0].getBool() ? 1 : 0, index,
                                            reply, error)) {
             logLine("TILING setTilingMode failed: %s", error.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           return jsi::String::createFromUtf8(rt, reply);
         });
  hostFn("getTilingState", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (!runtimeControl_)
             return jsi::String::createFromUtf8(rt, "");
           int index =
               count >= 1 && args[0].isNumber()
                   ? (int)jsNumber(rt, args[0], -1)
                   : -1;
           std::string reply;
           std::string error;
           if (!runtimeControl_->tilingState(index, reply, error)) {
             logLine("TILING getTilingState failed: %s", error.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           return jsi::String::createFromUtf8(rt, reply);
         });
  // Server-initiated drag (drag-start): drag an item OUT of
  // this surface while the press is held — the dock tile
  // drag-out and the Files drag-out. Genesis owns the payload
  // and reports the outcome through onServerDragEvent
  // ({event, mime?, action?}); payload bytes never come back.
  hostFn("startServerDrag", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 2 || !args[0].isObject() || !args[1].isObject() ||
               !runtimeControl_)
             return jsi::Value(false);
           std::vector<std::pair<std::string, std::string>> items;
           std::vector<std::string> actions;
           try {
             jsi::Array arr = args[0].asObject(rt).asArray(rt);
             for (size_t i = 0; i < arr.size(rt); i++) {
               jsi::Value v = arr.getValueAtIndex(rt, i);
               if (!v.isObject())
                 return jsi::Value(false);
               jsi::Object item = v.asObject(rt);
               items.push_back({jsString(rt, jsProp(rt, item, "mime")),
                                jsString(rt, jsProp(rt, item, "data"))});
             }
             jsi::Array act = args[1].asObject(rt).asArray(rt);
             for (size_t i = 0; i < act.size(rt); i++)
               actions.push_back(jsString(rt, act.getValueAtIndex(rt, i)));
           } catch (const jsi::JSError& e) {
             logLine("DRAG startServerDrag: bad args: %s",
                     e.getMessage().c_str());
             return jsi::Value(false);
           }
           std::string reply;
           std::string error;
           if (!runtimeControl_->dragStart(items, actions, reply, error)) {
             logLine("DRAG startServerDrag failed: %s", error.c_str());
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  hostFn("onServerDragEvent", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             serverDragEventHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasServerDragEventHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // App global shortcuts (portal shape): bind replaces this
  // app's set and returns the per-shortcut results JSON (""
  // when refused). Consent is the manifest permission: an app
  // must declare "global-shortcuts" (shown at install, like
  // camera/notifications) or the bind never reaches Genesis.
  // Activations forward only to the owning app
  // (onGlobalShortcut {id, trigger, activated}).
  hostFn("bindGlobalShortcuts", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isObject() || !runtimeControl_)
             return jsi::String::createFromUtf8(rt, "");
           if (!hasPermission("global-shortcuts")) {
             logLine("SHORTCUTS bind refused: no global-shortcuts "
                     "permission (app %s)",
                     appId_.empty() ? "shell" : appId_.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           std::vector<std::vector<std::string>> shortcuts;
           try {
             jsi::Array arr = args[0].asObject(rt).asArray(rt);
             for (size_t i = 0; i < arr.size(rt); i++) {
               jsi::Value v = arr.getValueAtIndex(rt, i);
               if (!v.isObject())
                 return jsi::String::createFromUtf8(rt, "");
               jsi::Object s = v.asObject(rt);
               std::string trigger = jsString(rt, jsProp(rt, s, "trigger"));
               if (trigger.empty())
                 trigger = jsString(rt, jsProp(rt, s, "preferredTrigger"));
               shortcuts.push_back({jsString(rt, jsProp(rt, s, "id")),
                                    jsString(rt, jsProp(rt, s, "description")),
                                    trigger});
             }
           } catch (const jsi::JSError& e) {
             logLine("SHORTCUTS bindGlobalShortcuts: bad args: %s",
                     e.getMessage().c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           std::string reply;
           std::string error;
           if (!runtimeControl_->globalShortcutsBind(shortcuts, reply,
                                                     error)) {
             logLine("SHORTCUTS bindGlobalShortcuts failed: %s",
                     error.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           return jsi::String::createFromUtf8(rt, reply);
         });
  // The shell's consent surface: list every binding (all
  // sessions) and revoke one. Revoke is shell-only (empty
  // appId — an app unbinds its own set below); an app calling
  // list sees the same list Genesis reports, which is the
  // portal's model (bindings are not secret).
  hostFn("listGlobalShortcuts", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!runtimeControl_)
             return jsi::String::createFromUtf8(rt, "");
           std::string reply;
           std::string error;
           if (!runtimeControl_->globalShortcutsList("", reply, error)) {
             logLine("SHORTCUTS listGlobalShortcuts failed: %s",
                     error.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           return jsi::String::createFromUtf8(rt, reply);
         });
  hostFn("unbindGlobalShortcuts", 0,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (!runtimeControl_)
             return jsi::String::createFromUtf8(rt, "");
           std::string id =
               count >= 1 && args[0].isString() ? jsString(rt, args[0]) : "";
           std::string reply;
           std::string error;
           if (!runtimeControl_->globalShortcutsUnbind(
                   runtimeControl_->sessionId(), id, reply, error)) {
             logLine("SHORTCUTS unbindGlobalShortcuts failed: %s",
                     error.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           return jsi::String::createFromUtf8(rt, reply);
         });
  hostFn("revokeGlobalShortcut", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 2 || !args[0].isString() || !args[1].isString() ||
               !runtimeControl_)
             return jsi::String::createFromUtf8(rt, "");
           if (!appId_.empty()) {
             logLine("SHORTCUTS revoke refused: shell only (app %s)",
                     appId_.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           std::string reply;
           std::string error;
           if (!runtimeControl_->globalShortcutsUnbind(
                   jsString(rt, args[0]), jsString(rt, args[1]), reply,
                   error)) {
             logLine("SHORTCUTS revokeGlobalShortcut failed: %s",
                     error.c_str());
             return jsi::String::createFromUtf8(rt, "");
           }
           return jsi::String::createFromUtf8(rt, reply);
         });
  hostFn("onGlobalShortcut", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             globalShortcutHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasGlobalShortcutHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  hostFn("setStatus", 2,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           // P9a: publish one statusd key (SET <key> <value>,
           // fire-and-forget — statusd broadcasts the new value to
           // every subscriber, including this process). The shell
           // opens the AI overlay with setStatus("ai.overlay",
           // "open") and the overlay closes itself with
           // setStatus("ai.overlay", "closed"). False when a key or
           // value is not a string, or when statusd cannot be
           // reached.
           if (count < 2 || !args[0].isString() || !args[1].isString())
             return jsi::Value(false);
           return jsi::Value(StatusClient::setValue(jsString(rt, args[0]),
                                                    jsString(rt, args[1])));
         });
  // Sevyn.notify(payload): developer push notifications — the app
  // posts a notification through the same pipeline the overlay
  // drains (inbox file + `notifications.post` status key; see
  // NOTIFICATIONS.md). Payload: {title, body, appId?, icon?,
  // actions?} where actions is an array of {type: "open-app",
  // appId} / {type: "open-url", url} / {type: "open-room", roomId}
  // (open-app covers "open a deep link" via the app's own link
  // handling). Gated by the "notifications" manifest permission
  // (appd passes --permissions from the registry; the shell and
  // overlay hosts have an empty appId_ so they always pass). No
  // permission -> false + a NOTIFY denied log line, no banner, no
  // crash. On allow: the title is truncated to 48 chars, the body
  // to 120, the post JSON is written to
  // /data/.sevyn/notifications-inbox/<postId>.json (postId
  // `n_<epochMs>_<4 hex>`), then `notifications.post` is SET to
  // the post id via the same statusd client Sevyn.setStatus uses.
  // Only the short post id ever goes in a status value — the
  // 64-char statusd value buffer must never carry JSON; the
  // payload lives in the inbox file. The sender is always the
  // caller's own app id for app hosts (a payload appId is
  // ignored there); the shell/overlay hosts must name the appId
  // in the payload, and a post with no attributable app is
  // dropped. Returns true when the post was written and the key
  // SET; false on any failure (bad payload, denied, unwritable
  // inbox, unreachable statusd).
  hostFn("notify", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count < 1 || !args[0].isObject())
             return jsi::Value(false);
           if (!hasPermission("notifications")) {
             logLine("NOTIFY denied: app %s lacks the notifications "
                     "permission",
                     appId_.empty() ? "shell" : appId_.c_str());
             return jsi::Value(false);
           }
           jsi::Object payload = args[0].asObject(rt);
           std::string title = truncateUtf8(
               jsString(rt, jsProp(rt, payload, "title")), 48);
           std::string body = truncateUtf8(
               jsString(rt, jsProp(rt, payload, "body")), 120);
           if (title.empty() || body.empty()) {
             logLine("NOTIFY dropped: app %s posted without title/body",
                     appId_.empty() ? "shell" : appId_.c_str());
             return jsi::Value(false);
           }
           std::string senderAppId;
           if (!appId_.empty()) {
             senderAppId = appId_;
           } else {
             senderAppId = jsString(rt, jsProp(rt, payload, "appId"));
           }
           if (senderAppId.empty()) {
             logLine("NOTIFY dropped: no appId to attribute the post to");
             return jsi::Value(false);
           }
           std::string icon = jsString(rt, jsProp(rt, payload, "icon"));
           // Actions: keep only well-formed entries (a known type
           // with its target field present); unknown or incomplete
           // entries are dropped, never delivered.
           std::string actionsJson;
           jsi::Value av = jsProp(rt, payload, "actions");
           if (av.isObject()) {
             jsi::Array arr = av.asObject(rt).asArray(rt);
             std::ostringstream aj;
             aj << "[";
             bool first = true;
             for (size_t i = 0; i < arr.size(rt); ++i) {
               jsi::Value ev = arr.getValueAtIndex(rt, i);
               if (!ev.isObject())
                 continue;
               jsi::Object eo = ev.asObject(rt);
               std::string type = jsString(rt, jsProp(rt, eo, "type"));
               std::string key;
               std::string target;
               if (type == "open-app") {
                 key = "appId";
                 target = jsString(rt, jsProp(rt, eo, "appId"));
               } else if (type == "open-url") {
                 key = "url";
                 target = jsString(rt, jsProp(rt, eo, "url"));
               } else if (type == "open-room") {
                 key = "roomId";
                 target = jsString(rt, jsProp(rt, eo, "roomId"));
               } else {
                 continue;
               }
               if (target.empty())
                 continue;
               if (!first)
                 aj << ",";
               first = false;
               aj << "{\"type\":\"" << type << "\",\"" << key << "\":\""
                  << jsonEscape(target) << "\"}";
             }
             aj << "]";
             if (!first)
               actionsJson = aj.str();
           }
           using namespace std::chrono;
           const long long epochMs =
               duration_cast<milliseconds>(system_clock::now()
                                               .time_since_epoch())
                   .count();
           static std::atomic<unsigned> postCounter{0};
           const unsigned tag =
               (unsigned)((epochMs & 0xffff) ^ ((unsigned)getpid() << 4) ^
                          postCounter.fetch_add(1));
           char postId[64];
           snprintf(postId, sizeof(postId), "n_%lld_%04x", epochMs,
                    tag & 0xffff);
           // Best-effort mkdir -p of the inbox (the parent may not
           // exist on first use); the file open below is the real
           // check.
           mkdir("/data/.sevyn", 0755);
           mkdir("/data/.sevyn/notifications-inbox", 0755);
           const std::string path =
               std::string("/data/.sevyn/notifications-inbox/") + postId +
               ".json";
           std::ofstream out(path, std::ios::trunc);
           if (!out) {
             logLine("NOTIFY failed: cannot write inbox file %s: %s",
                     path.c_str(), strerror(errno));
             return jsi::Value(false);
           }
           out << "{\"v\":1,\"id\":\"" << postId << "\",\"appId\":\""
               << jsonEscape(senderAppId) << "\",\"title\":\""
               << jsonEscape(title) << "\",\"body\":\"" << jsonEscape(body)
               << "\",\"ts\":" << epochMs;
           if (!icon.empty())
             out << ",\"icon\":\"" << jsonEscape(icon) << "\"";
           if (!actionsJson.empty())
             out << ",\"actions\":" << actionsJson;
           out << "}\n";
           out.flush();
           if (!out) {
             logLine("NOTIFY failed: cannot finish inbox file %s",
                     path.c_str());
             return jsi::Value(false);
           }
           out.close();
           if (!StatusClient::setValue("notifications.post", postId)) {
             // The file is written but the overlay will never see
             // it (it drains on the key change) — remove the orphan
             // rather than leaving a post that can never arrive.
             unlink(path.c_str());
             logLine("NOTIFY failed: statusd unreachable for post %s",
                     postId);
             return jsi::Value(false);
           }
           return jsi::Value(true);
         });
  hostFn("setOverlayVisible", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           // P9a: show/hide the AI overlay surface (overlay mode
           // only — a no-op that returns false anywhere else).
           // Hiding detaches the buffer at once; showing lets the
           // next present attach again.
           if (count < 1 || !args[0].isBool() || !wayland_ ||
               !wayland_->isOverlayMode())
             return jsi::Value(false);
           wayland_->setOverlayVisible(args[0].getBool());
           return jsi::Value(true);
         });
  hostFn("setOverlayFullscreen", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           // P9a: resize the AI overlay surface between the 360px
           // sidebar strip and the whole output (the sidebar's Full
           // screen toggle). Overlay mode only — a no-op that
           // returns false anywhere else.
           if (count < 1 || !args[0].isBool() || !wayland_ ||
               !wayland_->isOverlayMode())
             return jsi::Value(false);
           wayland_->setOverlayFullscreen(args[0].getBool());
           return jsi::Value(true);
         });
  hostFn("closeApp", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           // Apps close themselves (window X button does the same).
           // The shell is not closable.
           if (!appId_.empty()) {
             exitRequested_.store(true);
             return jsi::Value(true);
           }
           return jsi::Value(false);
         });
  // Lock (P3): verify the entered 6-digit code against the
  // passcode record, through `sevyn lock verify-code` (see
  // runLockVerify above — the client never sees the salt or the
  // hash, and the code is never logged). Returns
  // {ok, retryAfter} — retryAfter is seconds to wait before the
  // next attempt is accepted (0 when a fresh attempt is allowed).
  // The D-L3 escalating delay is enforced HERE, not in JS: while
  // now < lockDelayUntilMs_ the attempt is refused without forking
  // sevyn at all (logged as LOCK DELAY; no fresh LOCK VERIFY
  // line). The bundle disables its own pad for exactly the
  // window, so through the bundle no verify is ever attempted
  // inside it — this branch is defence-in-depth for a client that
  // ignores the pad state, and the QEMU check proves the delay
  // behaviourally (no fresh verify, no unlock, dots stay empty).
  // A wrong code counts one attempt and
  // arms the next delay (1 s, 5 s, 15 s, 1 min, 5 min); a right
  // code resets the count; a record error (no/corrupt record, or
  // the child could not run) counts nothing — it is not a wrong
  // code — and stays locked (fail closed). The JS lock bundle
  // disables the pad for retryAfter seconds; that is UX, this is
  // the enforcement.
  hostFn("verifyPasscode", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           jsi::Object o(rt);
           std::string code = count >= 1 ? jsString(rt, args[0]) : "";
           const long long now = (long long)nowMs();
           if (now < lockDelayUntilMs_) {
             const long long retryAfter =
                 (lockDelayUntilMs_ - now + 999) / 1000;
             logLine("LOCK DELAY retry_after=%lld (attempt refused inside the delay window)",
                     retryAfter);
             std::fill(code.begin(), code.end(), '\0');
             o.setProperty(rt, "ok", false);
             o.setProperty(rt, "retryAfter", (double)retryAfter);
             return o;
           }
           const int v = runLockVerify(code);
           std::fill(code.begin(), code.end(), '\0');
           if (v == 0) {
             wrongAttempts_ = 0;
             lockDelayUntilMs_ = 0;
             logLine("LOCK VERIFY result=ok");
             o.setProperty(rt, "ok", true);
             o.setProperty(rt, "retryAfter", 0.0);
             return o;
           }
           if (v == 1) {
             wrongAttempts_++;
             int idx = wrongAttempts_ - 1;
             if (idx > 4)
               idx = 4;
             const int delaySec = kLockDelaysSec[idx];
             lockDelayUntilMs_ = now + (long long)delaySec * 1000;
             logLine("LOCK VERIFY result=wrong delay=%ds", delaySec);
             o.setProperty(rt, "ok", false);
             o.setProperty(rt, "retryAfter", (double)delaySec);
             return o;
           }
           logLine("LOCK VERIFY result=error (no/corrupt record or verify failed)");
           o.setProperty(rt, "ok", false);
           o.setProperty(rt, "retryAfter", 0.0);
           o.setProperty(rt, "error", "record");
           return o;
         });
  // Lock (P3): release the session lock and exit. Only meaningful
  // in --lock mode (a shell or an app has no lock to release); the
  // JS lock bundle calls this after verifyPasscode says ok. The
  // main loop exits 0 on the next tick, after Wayland::unlock()
  // has told the compositor to restore the desktop and focus.
  hostFn("unlock", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (!lockMode_ || !wayland_)
             return jsi::Value(false);
           wayland_->unlock();
           logLine("HOST lock unlocked by client");
           exitRequested_.store(true);
           return jsi::Value(true);
         });
  // Window state (app windows only — the fullscreen shell has no
  // minimize/maximize/fullscreen). After S1 the compositor frame
  // owns minimize, maximize and fullscreen entry for headered
  // windows; a headerless window (--no-window-header) has no
  // frame, so its own traffic-light controls drive
  // minimizeApp/maximizeApp/unmaximizeApp and its toolbar drag
  // drives startWindowMove — each sends the real xdg_toplevel
  // request through the Wayland layer and returns false when
  // there is no app toplevel (or, for the move, no press
  // serial). The fullscreen EXIT stays as it was — Esc and the
  // top-edge reveal's exit button both come here. Maximize
  // state is confirmed through the configure states array (see
  // setWindowState / emitWindowStateEvent).
  hostFn("minimizeApp", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (appId_.empty() || !wayland_)
             return jsi::Value(false);
           return jsi::Value(wayland_->setMinimized());
         });
  hostFn("maximizeApp", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (appId_.empty() || !wayland_)
             return jsi::Value(false);
           return jsi::Value(wayland_->setMaximized(true));
         });
  hostFn("unmaximizeApp", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (appId_.empty() || !wayland_)
             return jsi::Value(false);
           return jsi::Value(wayland_->setMaximized(false));
         });
  hostFn("startWindowMove", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (appId_.empty() || !wayland_)
             return jsi::Value(false);
           return jsi::Value(wayland_->startWindowMove());
         });
  hostFn("fullscreenApp", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (appId_.empty() || !wayland_)
             return jsi::Value(false);
           wayland_->setFullscreen();
           return jsi::Value(true);
         });
  hostFn("unfullscreenApp", 0,
         [this](jsi::Runtime&, const jsi::Value&, const jsi::Value*,
                size_t) {
           if (appId_.empty() || !wayland_)
             return jsi::Value(false);
           wayland_->unsetFullscreen();
           return jsi::Value(true);
         });
  hostFn("onWindowState", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             windowStateHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasWindowStateHandler_ = true;
           }
           return jsi::Value::undefined();
         });
  // Window metrics subscription (safe-area): one handler slot, the
  // JS shim fans out to its subscribers. Registration immediately
  // delivers the current metrics so a late subscriber never waits
  // for the next resize/state change to learn the truth.
  hostFn("onWindowMetrics", 1,
         [this](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
                size_t count) {
           if (count >= 1 && args[0].isObject()) {
             windowMetricsHandler_ =
                 std::move(args[0].asObject(rt).asFunction(rt));
             hasWindowMetricsHandler_ = true;
             lastEmittedMetricsSig_.clear();
             emitWindowMetrics();
           }
           return jsi::Value::undefined();
         });
  // App identity, for the app template (the shell reads these too;
  // its own values are the defaults below).
  sevyn.setProperty(rt, "appId",
                    appId_.empty() ? "shell" : appId_.c_str());
  // Lock mode (P3): true for `sevyn-rn-host --lock`, false for the
  // shell and apps. The lock bundle is a dedicated bundle, so it
  // never branches on this — P4's Lock.tsx may share code with the
  // shell and need to know.
  sevyn.setProperty(rt, "isLock", lockMode_);
  sevyn.setProperty(rt, "appName",
                    appName_.empty() ? "SevynOS" : appName_.c_str());
  sevyn.setProperty(rt, "appColor",
                    appColor_.empty() ? "#111827" : appColor_.c_str());
  sevyn.setProperty(rt, "appGlyph",
                    appGlyph_.empty() ? "S" : appGlyph_.c_str());
  // The file this host was launched to open (--open <path>); empty
  // when the app was launched without a file.
  sevyn.setProperty(rt, "openFile", openFile_.c_str());
  // Window size, so apps lay out to the real window: the headless
  // Tokrah runs use a taller window so the login screen fits
  // without scrolling; the default app window is 800x500.
  sevyn.setProperty(rt, "width", (double)width_);
  sevyn.setProperty(rt, "height", (double)height_);
  // Window state (see setWindowState): "normal" at startup; the
  // renderer subscribes via Sevyn.onWindowState.
  sevyn.setProperty(rt, "windowState", windowState_.c_str());
  // Window header: false only when this app opted out
  // (--no-window-header) and the compositor honored it (or has
  // not refused yet) — the app then draws its own window
  // controls. True for headered windows, the shell, and when
  // the compositor kept its header despite the opt-out.
  // Headless has no compositor: the requested opt-out stands,
  // so headerless UI is provable in headless checks.
  sevyn.setProperty(
      rt, "windowHeader",
      wayland_ ? !wayland_->windowHeaderRemoved() : !noWindowHeader_);
  // Safe-area metrics, initial values (publishWindowMetrics keeps
  // them current on resize/state change; see the truth table at
  // the declaration). topBarHeight is the shell bar's real height
  // for surfaces it can overlap, 0 where it cannot.
  sevyn.setProperty(rt, "topBarHeight", topBarHeight());
  {
    SafeAreaInsets insets = safeAreaInsets();
    jsi::Object io(rt);
    io.setProperty(rt, "top", insets.top);
    io.setProperty(rt, "bottom", insets.bottom);
    io.setProperty(rt, "left", insets.left);
    io.setProperty(rt, "right", insets.right);
    sevyn.setProperty(rt, "safeAreaInsets", io);
  }
  sevyn.setProperty(rt, "windowFullscreen", windowFullscreen_);
  sevyn.setProperty(rt, "windowActive", windowActive_);
  // Kept so dispatchSize can update width/height on resize (M9).
  sevynValue_ = jsi::Value(rt, sevyn);
  rt.global().setProperty(rt, "Sevyn", sevyn);
}

double RnHost::nowMs() const {
  using namespace std::chrono;
  return duration<double, std::milli>(steady_clock::now().time_since_epoch())
      .count();
}

void RnHost::installTimers(jsi::Runtime& rt) {
  auto hostFn = [&](const char* name, unsigned params,
                    jsi::HostFunctionType fn) {
    rt.global().setProperty(
        rt, name,
        jsi::Function::createFromHostFunction(
            rt, jsi::PropNameID::forAscii(rt, name), params, fn));
  };
  auto makeSetTimer = [this](bool repeat) {
    return jsi::HostFunctionType(
        [this, repeat](jsi::Runtime& rt, const jsi::Value&,
                       const jsi::Value* args, size_t count) {
          if (count < 1 || !args[0].isObject())
            return jsi::Value::undefined();
          double ms = count >= 2 ? jsNumber(rt, args[1], 0) : 0;
          if (ms < 0)
            ms = 0;
          // A repeating timer with a 0 ms period would spin the
          // main loop; browsers clamp nested intervals to 1 ms+.
          if (repeat && ms < 1)
            ms = 1;
          uint32_t id = nextTimerId_++;
          timers_.push_back(Timer{
              id, nowMs() + ms,
              std::make_shared<jsi::Function>(
                  args[0].asObject(rt).asFunction(rt)),
              repeat ? ms : 0});
          return jsi::Value((double)id);
        });
  };
  jsi::HostFunctionType setTimer = makeSetTimer(false);
  jsi::HostFunctionType setIntervalTimer = makeSetTimer(true);
  jsi::HostFunctionType clearTimer =
      [this](jsi::Runtime&, const jsi::Value&, const jsi::Value* args,
             size_t count) {
        if (count >= 1 && args[0].isNumber()) {
          uint32_t id = (uint32_t)args[0].asNumber();
          timers_.erase(std::remove_if(timers_.begin(), timers_.end(),
                                       [id](const Timer& t) {
                                         return t.id == id;
                                       }),
                        timers_.end());
        }
        return jsi::Value::undefined();
      };
  hostFn("setTimeout", 2, setTimer);
  hostFn("setImmediate", 1, setTimer);
  hostFn("clearTimeout", 1, clearTimer);
  hostFn("clearImmediate", 1, clearTimer);
  // setInterval/clearInterval: RN and shell code reasonably expect
  // them, and their absence was a live outage — nightly 7f8f426's
  // shell called setInterval in a mount effect, threw
  // ReferenceError with no error boundary above it, and every
  // click on the GF65 went dead while the cursor still moved.
  // The shell no longer depends on this, but the host providing
  // the standard timer surface means the next caller cannot
  // repeat the crash. clearInterval is clearTimer: ids share one
  // space, as in browsers.
  hostFn("setInterval", 2, setIntervalTimer);
  hostFn("clearInterval", 1, clearTimer);
}

void RnHost::fireDueTimers(jsi::Runtime& rt) {
  double now = nowMs();
  std::vector<Timer> due;
  auto it = timers_.begin();
  while (it != timers_.end()) {
    if (it->fireAtMs <= now) {
      due.push_back(std::move(*it));
      it = timers_.erase(it);
    } else {
      ++it;
    }
  }
  for (auto& t : due) {
    if (t.intervalMs > 0) {
      // Reschedule BEFORE the callback so clearInterval inside it
      // still cancels the next tick. Skip missed periods instead
      // of bursting to catch up.
      double next = t.fireAtMs + t.intervalMs;
      if (next <= now)
        next = now + t.intervalMs;
      timers_.push_back(Timer{t.id, next, t.fn, t.intervalMs});
    }
    try {
      t.fn->call(rt);
    } catch (const jsi::JSError& e) {
      logLine("HOST timer callback failed: %s", e.getMessage().c_str());
      logLine("HOST timer stack: %s", e.getStack().c_str());
    }
  }
  if (!due.empty())
    rt.drainMicrotasks();
}

void RnHost::dispatchPointer(const std::string& type, double x, double y,
                             uint32_t button, bool pressed,
                             const KeyModifiers& modifiers) {
  // B1c (Fabric): a fabric-marked bundle has no reconciler pointer
  // handler — its input goes to Fabric's event dispatch instead
  // (PointerEventsProcessor + the responder system via
  // TouchEventEmitter), fed from the same Wayland / headless-input
  // calls that reach this function. A Fabric dispatch failure is
  // logged, never fatal: the app stays up and the next event can
  // still land.
  if (fabric_) {
    try {
      fabric_->dispatchPointer(
          type, x, y, button, pressed, modifiers.shift(), modifiers.ctrl(),
          modifiers.alt(), modifiers.meta() || modifiers.super());
    } catch (const std::exception& e) {
      logLine("HOST Fabric pointer dispatch failed: %s", e.what());
    }
    return;
  }
  if (!hasPointerHandler_ || !runtime_)
    return;
  jsi::Runtime& rt = *runtime_;
  try {
    jsi::Object ev(rt);
    ev.setProperty(rt, "type", type.c_str());
    ev.setProperty(rt, "x", x);
    ev.setProperty(rt, "y", y);
    ev.setProperty(rt, "button", (double)button);
    ev.setProperty(rt, "pressed", pressed);
    // Modifier snapshot at the moment of the pointer event (gap unit
    // 13, audit #22): the renderer forwards these to onPress, so a
    // Ctrl/Cmd-click or Shift-click is distinguishable from a plain
    // click. Same field names as dispatchKey below.
    ev.setProperty(rt, "shift", modifiers.shift());
    ev.setProperty(rt, "ctrl", modifiers.ctrl());
    ev.setProperty(rt, "alt", modifiers.alt());
    ev.setProperty(rt, "super", modifiers.super());
    ev.setProperty(rt, "meta", modifiers.meta());
    if (type == "button" && pressed) {
      // Hit-test the last presented tree, topmost first.
      int hit = -1;
      for (auto it = hits_.rbegin(); it != hits_.rend(); ++it) {
        if (x < it->x || y < it->y || x >= it->x + it->w ||
            y >= it->y + it->h)
          continue;
        if (it->hasClip &&
            (x < it->cx || y < it->cy || x >= it->cx + it->cw ||
             y >= it->cy + it->ch))
          continue;
        hit = it->nodeId;
        break;
      }
      ev.setProperty(rt, "nodeId", hit);
      // The hit result is the only evidence a tap landed where the
      // driver aimed (M6: a tap on Tokrah's Sign In button silently
      // missed until the viewport grew past the button).
      logLine("HOST pointer down (%.0f,%.0f) -> nodeId %d", x, y, hit);
    }
    pointerHandler_->call(rt, ev);
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("JS pointer handler failed: %s", e.getMessage().c_str());
  }
}

// File drag (gap unit 15): forward a Wayland drag event to the
// renderer's onDragDrop handler and return whether JS consumed it —
// the host uses the answer for the protocol replies (accept on
// enter, finish on drop). The paths are passed through to JS
// untouched and never logged.
bool RnHost::dispatchDragDrop(const Wayland::DragEvent& ev) {
  if (!hasDragDropHandler_ || !runtime_)
    return false;
  jsi::Runtime& rt = *runtime_;
  try {
    jsi::Object o(rt);
    o.setProperty(rt, "type", ev.type.c_str());
    o.setProperty(rt, "x", ev.x);
    o.setProperty(rt, "y", ev.y);
    if (ev.type == "enter") {
      jsi::Array mimes(rt, ev.mimes.size());
      for (size_t i = 0; i < ev.mimes.size(); ++i)
        mimes.setValueAtIndex(rt, i,
                              jsi::String::createFromUtf8(rt, ev.mimes[i]));
      o.setProperty(rt, "mimes", mimes);
    }
    if (ev.type == "drop") {
      jsi::Array paths(rt, ev.paths.size());
      for (size_t i = 0; i < ev.paths.size(); ++i)
        paths.setValueAtIndex(rt, i,
                              jsi::String::createFromUtf8(rt, ev.paths[i]));
      o.setProperty(rt, "paths", paths);
      // Text drag (gap unit 16): the dropped text rides alongside
      // the paths (empty for a file drop). Set only when non-empty —
      // an empty text is "no text offered", not an empty drop.
      if (!ev.text.empty())
        o.setProperty(rt, "text",
                      jsi::String::createFromUtf8(rt, ev.text));
    }
    if (ev.type == "dragend") {
      o.setProperty(rt, "dropped", ev.dropped);
      // The target's chosen action ("move" | "copy"; empty when it
      // never chose — JS treats that as a copy and never deletes
      // the source selection).
      if (!ev.action.empty())
        o.setProperty(rt, "action",
                      jsi::String::createFromUtf8(rt, ev.action));
    }
    jsi::Value result = dragDropHandler_->call(rt, o);
    rt.drainMicrotasks();
    return result.isBool() && result.getBool();
  } catch (const jsi::JSError& e) {
    logLine("JS drag-drop handler failed: %s", e.getMessage().c_str());
    return false;
  }
}

void RnHost::dispatchSize(int width, int height) {
  if (!runtime_)
    return;
  // A resize that changes nothing must not re-emit Dimensions (the
  // vendored module fires 'change' on every set after init, even for
  // identical values); the Fabric re-layout is idempotent on its own
  // (constraintLayout early-returns on identical constraints).
  bool changed = (width != width_ || height != height_);
  width_ = width;
  height_ = height;
  // Fabric resize path: re-constrain the root surface so Yoga re-lays
  // out at the new size. The pre-fix host never touched fabric_ here,
  // so the app stayed frozen at its launch size. This rides the
  // existing once-per-tick coalescing — never inline in the configure
  // handler, which would reintroduce the drag lag Option A fixed.
  if (fabric_)
    fabric_->resizeSurface(width, height);
  jsi::Runtime& rt = *runtime_;
  try {
    if (!sevynValue_.isUndefined()) {
      jsi::Object sevyn = sevynValue_.asObject(rt);
      sevyn.setProperty(rt, "width", (double)width);
      sevyn.setProperty(rt, "height", (double)height);
    }
    if (changed) {
      emitDimensionsUpdate(rt, width, height);
      publishWindowMetrics(rt);
      emitWindowMetrics();
    }
    if (hasSizeHandler_) {
      jsi::Object ev(rt);
      ev.setProperty(rt, "width", (double)width);
      ev.setProperty(rt, "height", (double)height);
      sizeHandler_->call(rt, ev);
      rt.drainMicrotasks();
    }
  } catch (const jsi::JSError& e) {
    logLine("JS size handler failed: %s", e.getMessage().c_str());
  }
}

void RnHost::emitDimensionsUpdate(jsi::Runtime& rt, int width, int height) {
  // `useWindowDimensions` subscribers re-render only when the vendored
  // Dimensions module emits 'change', which it does when native code
  // sends the 'didUpdateDimensions' device event (Dimensions.set's own
  // doc comment says so). The host never sent one, so every Dimensions
  // value was frozen at the stub's hardcoded 800x500 — wrong at a
  // portrait launch and stale after any resize. RCTDeviceEventEmitter
  // is exposed as global.__rctDeviceEventEmitter by the vendored
  // module; when it is absent (bundle not evaluated yet) there is
  // nothing to update. The emit is synchronous; the setState it
  // schedules commits through the normal async-commit path.
  try {
    jsi::Value emitter = rt.global().getProperty(rt, "__rctDeviceEventEmitter");
    if (emitter.isUndefined() || emitter.isNull())
      return;
    jsi::Object emitterObj = emitter.asObject(rt);
    // emit() reads this.#registry, so `this` must be the emitter —
    // callWithThis, not a bare call.
    jsi::Function emitFn = emitterObj.getPropertyAsFunction(rt, "emit");
    jsi::Object window(rt);
    window.setProperty(rt, "width", (double)width);
    window.setProperty(rt, "height", (double)height);
    window.setProperty(rt, "scale", 1.0);
    window.setProperty(rt, "fontScale", 1.0);
    jsi::Object screen(rt);
    screen.setProperty(rt, "width", (double)width);
    screen.setProperty(rt, "height", (double)height);
    screen.setProperty(rt, "scale", 1.0);
    screen.setProperty(rt, "fontScale", 1.0);
    jsi::Object dims(rt);
    dims.setProperty(rt, "window", window);
    dims.setProperty(rt, "screen", screen);
    emitFn.callWithThis(
        rt, emitterObj,
        jsi::String::createFromUtf8(rt, "didUpdateDimensions"), dims);
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("JS didUpdateDimensions emit failed: %s", e.getMessage().c_str());
  }
}

// Gap unit 18: the one reporting path for the text-input flag
// (see the declaration). The flag is recorded even when the op
// cannot be sent (headless mode, or a dead compositor): there is
// no later send to miss — the compositor's record dies with the
// connection, and the next focus change re-reports.
bool RnHost::setTextInputActive(bool active) {
  if (active == textInputActive_)
    return true;
  textInputActive_ = active;
  if (!runtimeControl_)
    return false;
  std::string error;
  if (!runtimeControl_->textInputActive(active, error)) {
    logLine("TEXTINPUT text-input-active(%s) failed: %s",
            active ? "true" : "false", error.c_str());
    return false;
  }
  return true;
}

RnHost::SafeAreaInsets RnHost::safeAreaInsets() const {
  SafeAreaInsets insets;
  if (lockMode_ || overlayMode_)
    return insets;
  if (appId_.empty()) {
    insets.top = 32;  // shell surface runs under its own top bar
    return insets;
  }
  if (windowFullscreen_ && windowTopEdge_)
    insets.top = 32;  // revealed bar overlaps fullscreen content
  return insets;
}

double RnHost::topBarHeight() const {
  if (lockMode_ || overlayMode_)
    return 0;
  return 32;  // shell top bar (exclusive zone 32 in wayland.cc)
}

void RnHost::publishWindowMetrics(jsi::Runtime& rt) {
  if (sevynValue_.isUndefined())
    return;
  try {
    jsi::Object sevyn = sevynValue_.asObject(rt);
    sevyn.setProperty(rt, "topBarHeight", topBarHeight());
    SafeAreaInsets insets = safeAreaInsets();
    jsi::Object io(rt);
    io.setProperty(rt, "top", insets.top);
    io.setProperty(rt, "bottom", insets.bottom);
    io.setProperty(rt, "left", insets.left);
    io.setProperty(rt, "right", insets.right);
    sevyn.setProperty(rt, "safeAreaInsets", io);
    // Fabric SafeAreaView pads children in the mount (Track F).
    if (fabric_)
      fabric_->setSafeAreaInsets(
          (float)insets.top, (float)insets.right, (float)insets.bottom,
          (float)insets.left);
    sevyn.setProperty(rt, "windowFullscreen", windowFullscreen_);
    sevyn.setProperty(rt, "windowActive", windowActive_);
  } catch (const jsi::JSError& e) {
    logLine("JS window-metrics publish failed: %s", e.getMessage().c_str());
  }
}

void RnHost::emitWindowMetrics() {
  if (!runtime_ || !hasWindowMetricsHandler_)
    return;
  SafeAreaInsets insets = safeAreaInsets();
  std::string sig = std::to_string(width_) + "x" + std::to_string(height_) +
                    "|" + windowState_ + "|" +
                    (windowFullscreen_ ? "1" : "0") +
                    (windowActive_ ? "1" : "0") +
                    (windowTopEdge_ ? "1" : "0") + "|" +
                    std::to_string((int)insets.top) + "," +
                    std::to_string((int)insets.bottom) + "," +
                    std::to_string((int)insets.left) + "," +
                    std::to_string((int)insets.right);
  if (sig == lastEmittedMetricsSig_)
    return;
  lastEmittedMetricsSig_ = sig;
  jsi::Runtime& rt = *runtime_;
  try {
    jsi::Object ev(rt);
    ev.setProperty(rt, "width", (double)width_);
    ev.setProperty(rt, "height", (double)height_);
    ev.setProperty(rt, "state", windowState_.c_str());
    ev.setProperty(rt, "fullscreen", windowFullscreen_);
    ev.setProperty(rt, "active", windowActive_);
    ev.setProperty(rt, "topEdge", windowTopEdge_);
    ev.setProperty(rt, "topBarHeight", topBarHeight());
    jsi::Object io(rt);
    io.setProperty(rt, "top", insets.top);
    io.setProperty(rt, "bottom", insets.bottom);
    io.setProperty(rt, "left", insets.left);
    io.setProperty(rt, "right", insets.right);
    ev.setProperty(rt, "insets", io);
    jsi::Object frame(rt);
    frame.setProperty(rt, "x", 0.0);
    frame.setProperty(rt, "y", 0.0);
    frame.setProperty(rt, "width", (double)width_);
    frame.setProperty(rt, "height", (double)height_);
    ev.setProperty(rt, "frame", frame);
    windowMetricsHandler_->call(rt, ev);
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("JS window-metrics handler failed: %s", e.getMessage().c_str());
  }
}

void RnHost::dispatchTouch(const std::string& type, int id, double x,
                           double y) {
  // Fabric only: reconciler/shell surfaces keep the Wayland layer's
  // tap-as-click translation (their pointer handler is the input
  // path), so a raw touch here would double every tap.
  if (!fabric_)
    return;
  try {
    fabric_->dispatchTouch(type, id, x, y);
  } catch (const std::exception& e) {
    logLine("HOST Fabric touch dispatch failed: %s", e.what());
  }
}

void RnHost::setWindowState(const std::string& state) {
  if (state != windowState_) {
    windowState_ = state;
    if (runtime_ && !sevynValue_.isUndefined()) {
      jsi::Runtime& rt = *runtime_;
      try {
        jsi::Object sevyn = sevynValue_.asObject(rt);
        sevyn.setProperty(rt, "windowState", state.c_str());
      } catch (const jsi::JSError& e) {
        logLine("JS window-state handler failed: %s", e.getMessage().c_str());
      }
    }
  }
  emitWindowStateEvent();
}

// The onWindowState event carries the full 4-tuple: the "normal" |
// "maximized" string (the renderer's initial value) plus fullscreen
// + active + topEdge, which the string alone cannot express.
// Deduped on the 4-tuple — a fullscreen toggle with no string
// change still emits, and a repeated identical event never does.
void RnHost::emitWindowStateEvent() {
  if (!runtime_)
    return;
  // Metrics ride every state change (fullscreen/topEdge move the
  // top inset); emitWindowMetrics dedupes on its own signature.
  publishWindowMetrics(*runtime_);
  emitWindowMetrics();
  if (!hasWindowStateHandler_)
    return;
  if (windowState_ == lastEmittedWindowState_ &&
      windowFullscreen_ == lastEmittedWindowFullscreen_ &&
      windowActive_ == lastEmittedWindowActive_ &&
      windowTopEdge_ == lastEmittedWindowTopEdge_)
    return;
  lastEmittedWindowState_ = windowState_;
  lastEmittedWindowFullscreen_ = windowFullscreen_;
  lastEmittedWindowActive_ = windowActive_;
  lastEmittedWindowTopEdge_ = windowTopEdge_;
  jsi::Runtime& rt = *runtime_;
  try {
    jsi::Object ev(rt);
    ev.setProperty(rt, "state", windowState_.c_str());
    ev.setProperty(rt, "fullscreen", windowFullscreen_);
    ev.setProperty(rt, "active", windowActive_);
    ev.setProperty(rt, "topEdge", windowTopEdge_);
    windowStateHandler_->call(rt, ev);
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("JS window-state handler failed: %s", e.getMessage().c_str());
  }
}

void RnHost::dispatchKey(uint32_t key, bool pressed,
                         const KeyModifiers& modifiers) {
  // Quit shortcut (gap unit 7, audit #8): Alt+F4 / Super+Q quits
  // the focused app through the same close path the title-bar X
  // uses (exitRequested_ — the main loop exits 0, appd reports
  // STOPPED; closeApp() above refuses exactly when appId_ is
  // empty, and the same condition gates the quit here, so the
  // terminal quits like its X and the shell refuses like its
  // missing X). Intercepted here, before the key reaches JS: a
  // focused TextInput would otherwise swallow Super+Q as a typed
  // 'q' (the renderer types any KEYMAP key when only Super is held
  // — sevyn-renderer.js handleTextInputKey), and Alt+F4 would be
  // ignored entirely. The shell swallows the chord too, never
  // forwarding it, so it cannot type into a focused shell input.
  // A slot component swallows it the same way: it carries an app
  // id, but Super+Q on a focused dock/top-bar must not kill the
  // component (appd/shell own its lifecycle).
  const QuitAction quit = quitShortcutAction(
      key, pressed, modifiers, !appId_.empty() && slot_.empty());
  if (quit == QuitAction::kQuit) {
    logLine("HOST quit shortcut: %s (app %s)",
            key == kQuitF4Key ? "Alt+F4" : "Super+Q", appId_.c_str());
    exitRequested_.store(true);
    return;
  }
  if (quit == QuitAction::kSwallow)
    return;
  // Fullscreen exit (S1, Kevon's ruling 2026-11-30): Esc leaves
  // fullscreen. Intercepted here, before the key reaches JS, like
  // the quit shortcut above. Rule: when fullscreen is active, Esc
  // exits fullscreen and the app never sees it — the press exits,
  // and the release is swallowed with it (windowFullscreen_ is
  // still true until the restore configure lands). Otherwise Esc
  // flows to the app normally, so app-level Esc use (closing a
  // dialog) is untouched. The shell never takes this branch: its
  // windowFullscreen_ stays false (the Wayland handler never fires
  // for the shell). A bare Esc only — Esc with modifiers is not an
  // exit (an app may bind it), so it falls through to JS.
  if (key == kEscKey && windowFullscreen_ && !modifiers.any()) {
    if (pressed && wayland_) {
      logLine("HOST Esc exits fullscreen (app %s)", appId_.c_str());
      wayland_->unsetFullscreen();
    }
    return;
  }
  // W6 (Fabric TextInput): a fabric-marked bundle has no reconciler
  // key handler — its input goes to Fabric instead (the focused
  // TextInput consumes the key; with no field focused it is a
  // no-op). Mirrors the dispatchPointer fabric branch above. A
  // Fabric dispatch failure is logged, never fatal.
  if (fabric_) {
    bool consumed = true;
    try {
      consumed = fabric_->dispatchKey(
          key, pressed, modifiers.shift(), modifiers.ctrl(), modifiers.alt(),
          modifiers.meta() || modifiers.super());
    } catch (const std::exception& e) {
      logLine("HOST Fabric key dispatch failed: %s", e.what());
    }
    if (consumed)
      return;
    // Engine slice 2 (arrow keys): a key Fabric did not consume
    // (no focused TextInput, no focused web view, no modal) is
    // delivered to the app's Sevyn.onKey handler with the same
    // event shape the reconciler path below sends — evdev key
    // code + pressed + modifiers. Before this, Fabric apps got
    // no arrow keys at all (games used a WASD capture field).
    // A focused field still owns every key, arrows included
    // (caret movement), so typing never leaks to the app.
    if (!hasKeyHandler_ || !runtime_)
      return;
    jsi::Runtime& rt = *runtime_;
    try {
      jsi::Object ev(rt);
      ev.setProperty(rt, "key", (double)key);
      ev.setProperty(rt, "pressed", pressed);
      ev.setProperty(rt, "shift", modifiers.shift());
      ev.setProperty(rt, "ctrl", modifiers.ctrl());
      ev.setProperty(rt, "alt", modifiers.alt());
      ev.setProperty(rt, "super", modifiers.super());
      ev.setProperty(rt, "meta", modifiers.meta());
      keyHandler_->call(rt, ev);
      rt.drainMicrotasks();
    } catch (const jsi::JSError& e) {
      logLine("JS key handler failed: %s", e.getMessage().c_str());
    }
    return;
  }
  if (!hasKeyHandler_ || !runtime_)
    return;
  jsi::Runtime& rt = *runtime_;
  try {
    jsi::Object ev(rt);
    ev.setProperty(rt, "key", (double)key);
    ev.setProperty(rt, "pressed", pressed);
    ev.setProperty(rt, "shift", modifiers.shift());
    ev.setProperty(rt, "ctrl", modifiers.ctrl());
    ev.setProperty(rt, "alt", modifiers.alt());
    ev.setProperty(rt, "super", modifiers.super());
    ev.setProperty(rt, "meta", modifiers.meta());
    keyHandler_->call(rt, ev);
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("JS key handler failed: %s", e.getMessage().c_str());
  }
}

void RnHost::dispatchScroll(double x, double y, double dx, double dy) {
  // Fix 1 (Fabric): the ScrollView scrolls natively — the
  // reconciler's JS scrollHandler_ is never registered in Fabric
  // mode, so without this branch wheel/trackpad/headless-scroll
  // events went nowhere. Mirrors the dispatchPointer fabric branch.
  if (fabric_) {
    try {
      fabric_->dispatchScroll(x, y, dx, dy);
    } catch (const std::exception& e) {
      logLine("HOST Fabric scroll dispatch failed: %s", e.what());
    }
    return;
  }
  if (!hasScrollHandler_ || !runtime_)
    return;
  jsi::Runtime& rt = *runtime_;
  try {
    jsi::Object ev(rt);
    ev.setProperty(rt, "x", x);
    ev.setProperty(rt, "y", y);
    ev.setProperty(rt, "dx", dx);
    ev.setProperty(rt, "dy", dy);
    scrollHandler_->call(rt, ev);
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("JS scroll handler failed: %s", e.getMessage().c_str());
  }
}

void RnHost::drainStatusQueue() {
  if (!hasStatusHandler_ || !runtime_)
    return;
  std::queue<std::pair<std::string, std::string>> q;
  {
    std::lock_guard<std::mutex> lk(statusMutex_);
    q.swap(statusQueue_);
  }
  if (q.empty())
    return;
  jsi::Runtime& rt = *runtime_;
  try {
    while (!q.empty()) {
      auto [key, value] = q.front();
      q.pop();
      jsi::Object ev(rt);
      ev.setProperty(rt, "key", key.c_str());
      ev.setProperty(rt, "value", value.c_str());
      statusHandler_->call(rt, ev);
    }
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("JS status handler failed: %s", e.getMessage().c_str());
  }
}

// Window off-screen self-heal (window-self-heal.h). App windows
// only: the shell is a fullscreen surface, lock/overlay/slot
// are layer surfaces — Genesis positions all of those itself,
// and window-status would not resolve them as windows anyway.
void RnHost::armWindowSelfHeal(const char* reason) {
  if (headless_ || appId_.empty() || lockMode_ || overlayMode_ ||
      !slot_.empty() || !wayland_ || wayland_->isFullscreen() ||
      wayland_->isSlotMode())
    return;
  // ~350 ms settle: the first commit / remap configure round
  // trip and Genesis's placement (plus any open animation's
  // first frames) land well inside it, and the check still
  // feels instant next to the launch it corrects.
  selfHealDueMs_ = (long long)nowMs() + 350;
  selfHealReason_ = reason;
}

void RnHost::maybeWindowSelfHeal() {
  if (selfHealDueMs_ == 0 || (long long)nowMs() < selfHealDueMs_)
    return;
  selfHealDueMs_ = 0;
  healWindowOffScreen(false, selfHealReason_.c_str());
}

bool RnHost::healWindowOffScreen(bool force, const char* reason) {
  if (headless_ || appId_.empty() || lockMode_ || overlayMode_ ||
      !slot_.empty() || !wayland_ || wayland_->isFullscreen() ||
      wayland_->isSlotMode() || !runtimeControl_)
    return false;
  std::string error;
  std::string windowJson;
  if (!runtimeControl_->windowStatus(windowJson, error)) {
    logLine("HOST window self-heal (%s): window-status failed: %s", reason,
            error.c_str());
    return false;
  }
  WindowGeometry win;
  if (!parseWindowStatus(windowJson, win)) {
    logLine("HOST window self-heal (%s): unparseable window-status", reason);
    return false;
  }
  std::string displayJson;
  if (!runtimeControl_->displayStatus(displayJson, error)) {
    logLine("HOST window self-heal (%s): display-status failed: %s", reason,
            error.c_str());
    return false;
  }
  OutputRect primary;
  if (!parsePrimaryOutput(displayJson, primary)) {
    logLine("HOST window self-heal (%s): no primary output in "
            "display-status",
            reason);
    return false;
  }
  SelfHealDecision decision = decideWindowSelfHeal(win, primary, force);
  if (!decision.move) {
    logLine("HOST window self-heal (%s): surface %d,%d %dx%d primary "
            "%d,%d %dx%d -> %s",
            reason, win.x, win.y, win.w, win.h, primary.x, primary.y,
            primary.w, primary.h, decision.skipReason);
    // Already on-screen counts as healed; a state skip
    // (maximized & friends) is not a failure to center, it is
    // the window legitimately owning its geometry — but
    // centerWindow's caller asked for a move that did not
    // happen, so only "on-screen" reads true.
    return std::string(decision.skipReason) == "on-screen";
  }
  std::string moveJson;
  if (!runtimeControl_->windowMove(decision.x, decision.y, moveJson,
                                   error)) {
    logLine("HOST window self-heal (%s): window-move to %d,%d failed: %s",
            reason, decision.x, decision.y, error.c_str());
    return false;
  }
  logLine("HOST window self-heal (%s): surface %d,%d %dx%d not "
          "substantially on primary %d,%d %dx%d -> centered %d,%d",
          reason, win.x, win.y, win.w, win.h, primary.x, primary.y,
          primary.w, primary.h, decision.x, decision.y);
  // The move animates the window; a static app's only frame was
  // committed before it. Replay full-damage once the move
  // settles so the moved window cannot sit black on a lost
  // first frame (same settle replay as the first present).
  presentReplayDueMs_ = (long long)nowMs() + 800;
  return true;
}

void RnHost::drainAppEventQueue() {
  // Always drain — app hosts never register a JS onAppEvent handler,
  // so an early return here would let the queue grow forever and the
  // FOCUS interception below would never run. EVENT FOCUS lines are
  // handled in C++ (the target host raises its window by remapping
  // its surface); every other line goes to JS only when a handler
  // exists (the shell's app store).
  if (!runtime_)
    return;
  std::queue<std::string> q;
  {
    std::lock_guard<std::mutex> lk(appEventMutex_);
    q.swap(appEventQueue_);
  }
  if (q.empty())
    return;
  jsi::Runtime& rt = *runtime_;
  try {
    while (!q.empty()) {
      std::string line = q.front();
      q.pop();
      // "EVENT FOCUS <id> <pid>" — only the host whose app id AND
      // pid match raises its window (multi-instance: appd targets
      // the most recently launched instance). The shell and other
      // apps ignore it.
      if (line.rfind("EVENT FOCUS ", 0) == 0 && !appId_.empty() &&
          wayland_) {
        std::string rest = line.substr(12);
        size_t sp = rest.find(' ');
        if (sp != std::string::npos) {
          std::string id = rest.substr(0, sp);
          std::string pidStr = rest.substr(sp + 1);
          long pid = -1;
          try {
            pid = std::stol(pidStr);
          } catch (...) {
            pid = -1;
          }
          if (id == appId_ && pid == (long)getpid()) {
            logLine("HOST FOCUS remap %s (pid %ld)", id.c_str(), pid);
            wayland_->remap();
            // A minimized window comes back as a normal window
            // (remap re-applies maximized when it was maximized).
            if (windowState_ == "minimized")
              setWindowState("normal");
            // Off-screen self-heal: the remap re-places the
            // surface (cascade / remembered location, again at
            // whatever size Genesis has), so re-check once it
            // settles — a FOCUS that lands off-screen brings
            // the app back onto the primary instead.
            armWindowSelfHeal("focus-remap");
            continue;
          }
        }
      }
      if (hasAppEventHandler_)
        appEventHandler_->call(rt, jsi::String::createFromUtf8(rt, line));
    }
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("JS app-event handler failed: %s", e.getMessage().c_str());
  }
}

void RnHost::drainMenuEventQueue() {
  // Menu picks and dismissals, plus the broadcast focus-changed
  // feed and the broadcast launcher-requested / lock-requested
  // chords, queued by the bridge reader thread and delivered to
  // the JS handlers (design §6.2, M5; launcher-requested is the
  // C10 global Cmd+Space chord, Genesis #64; lock-requested is
  // the C10 global lock chord, gap unit 19). A pick carries
  // {menu, item};
  // a dismissal carries {menu}; a focus change carries {appId,
  // title} (empty when no window is focused); a minimized change
  // carries {session, appId, title, minimized} (gap unit 36); a
  // launcher request
  // carries no payload (the handler takes no argument). Lines for
  // another event kind never reach this queue
  // (RuntimeControlServer filters them), but a defensive check
  // keeps a stray line from calling a handler with an empty menu.
  // A throwing handler is logged, not fatal — the same guard as
  // the app-event drain above.
  if (!runtime_)
    return;
  std::queue<std::string> q;
  {
    std::lock_guard<std::mutex> lk(menuEventMutex_);
    q.swap(menuEventQueue_);
  }
  if (q.empty())
    return;
  jsi::Runtime& rt = *runtime_;
  try {
    while (!q.empty()) {
      std::string line = q.front();
      q.pop();
      std::string event = menuEventField(line, "event");
      if (event == "focus-changed") {
        if (hasFocusChangedHandler_) {
          jsi::Object ev(rt);
          ev.setProperty(rt, "appId",
                         menuEventField(line, "app_id").c_str());
          ev.setProperty(rt, "title",
                         menuEventField(line, "title").c_str());
          focusChangedHandler_->call(rt, ev);
        }
        continue;
      }
      if (event == "minimized-changed") {
        if (hasMinimizedChangedHandler_) {
          jsi::Object ev(rt);
          ev.setProperty(rt, "session",
                         menuEventField(line, "session").c_str());
          ev.setProperty(rt, "appId",
                         menuEventField(line, "app_id").c_str());
          ev.setProperty(rt, "title",
                         menuEventField(line, "title").c_str());
          ev.setProperty(rt, "minimized",
                         menuEventBool(line, "minimized"));
          minimizedChangedHandler_->call(rt, ev);
        }
        continue;
      }
      if (event == "launcher-requested") {
        // No payload (no menu, no session) — the handler takes no
        // argument. A line that reaches here is always a genuine
        // chord press: RuntimeControlServer forwards only the
        // exact event name.
        if (hasLauncherRequestedHandler_)
          launcherRequestedHandler_->call(rt);
        continue;
      }
      if (event == "lock-requested") {
        // No payload (no menu, no session) — the handler takes no
        // argument. A line that reaches here is always a genuine
        // chord press: RuntimeControlServer forwards only the
        // exact event name.
        if (hasLockRequestedHandler_)
          lockRequestedHandler_->call(rt);
        continue;
      }
      if (event == "screenshot-requested") {
        // No payload — Print was pressed (gap unit 24); the shell
        // runs `sevyn screenshot`.
        if (hasScreenshotRequestedHandler_)
          screenshotRequestedHandler_->call(rt);
        continue;
      }
      if (event == "volume-key") {
        // The direction rides in the line's `key` field ("up" /
        // "down" / "mute", gap unit 25); anything else is not a
        // genuine press and is dropped, never guessed.
        std::string key = menuEventField(line, "key");
        if ((key == "up" || key == "down" || key == "mute") &&
            hasVolumeKeyHandler_)
          volumeKeyHandler_->call(
              rt, jsi::String::createFromUtf8(rt, key));
        continue;
      }
      if (event == "brightness-key") {
        // The direction rides in the line's `key` field ("up" /
        // "down", gap unit 27); anything else is dropped, never
        // guessed (the volume-key rule).
        std::string key = menuEventField(line, "key");
        if ((key == "up" || key == "down") && hasBrightnessKeyHandler_)
          brightnessKeyHandler_->call(
              rt, jsi::String::createFromUtf8(rt, key));
        continue;
      }
      // Genesis shell follow-ups (pin 79f20e41).
      if (event == "context-menu-requested") {
        if (hasContextMenuRequestedHandler_) {
          jsi::Object ev(rt);
          ev.setProperty(rt, "session",
                         menuEventField(line, "session").c_str());
          ev.setProperty(rt, "appId",
                         menuEventField(line, "app_id").c_str());
          ev.setProperty(rt, "x", menuEventInt(line, "x"));
          ev.setProperty(rt, "y", menuEventInt(line, "y"));
          contextMenuRequestedHandler_->call(rt, ev);
        }
        continue;
      }
      if (event == "locked" || event == "unlocked") {
        if (hasLockStateChangedHandler_) {
          jsi::Object ev(rt);
          ev.setProperty(rt, "locked", event == "locked");
          ev.setProperty(rt, "reason",
                         menuEventField(line, "reason").c_str());
          lockStateChangedHandler_->call(rt, ev);
        }
        continue;
      }
      if (event == "global-shortcut-activated" ||
          event == "global-shortcut-deactivated") {
        if (hasGlobalShortcutHandler_) {
          jsi::Object ev(rt);
          ev.setProperty(rt, "id", menuEventField(line, "id").c_str());
          ev.setProperty(rt, "trigger",
                         menuEventField(line, "trigger").c_str());
          ev.setProperty(rt, "activated",
                         event == "global-shortcut-activated");
          globalShortcutHandler_->call(rt, ev);
        }
        continue;
      }
      if (event.rfind("drag-", 0) == 0) {
        if (hasServerDragEventHandler_) {
          jsi::Object ev(rt);
          ev.setProperty(rt, "event", event.c_str());
          std::string mime = menuEventField(line, "mime");
          if (!mime.empty())
            ev.setProperty(rt, "mime", mime.c_str());
          std::string action = menuEventField(line, "action");
          if (!action.empty())
            ev.setProperty(rt, "action", action.c_str());
          serverDragEventHandler_->call(rt, ev);
        }
        continue;
      }
      std::string menu = menuEventField(line, "menu");
      if (menu.empty())
        continue;
      if (event == "menu-picked" && fabric_ &&
          fabric_->handleTextMenuPick(menu, menuEventField(line, "item"))) {
        // Consumed by the Fabric TextInput context menu.
      } else if (event == "menu-picked" && hasMenuPickHandler_) {
        jsi::Object ev(rt);
        ev.setProperty(rt, "menu", menu.c_str());
        ev.setProperty(rt, "item", menuEventField(line, "item").c_str());
        menuPickHandler_->call(rt, ev);
      } else if (event == "menu-dismissed" && fabric_ &&
                 fabric_->handleTextMenuDismiss(menu)) {
        // Consumed by the Fabric TextInput context menu.
      } else if (event == "menu-dismissed" && hasMenuDismissHandler_) {
        jsi::Object ev(rt);
        ev.setProperty(rt, "menu", menu.c_str());
        menuDismissHandler_->call(rt, ev);
      }
    }
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("JS menu handler failed: %s", e.getMessage().c_str());
  }
}

void RnHost::drainExecCompletions(jsi::Runtime& rt) {
  std::queue<ExecCompletion> done;
  {
    std::lock_guard<std::mutex> lk(g_execMutex);
    done.swap(g_execCompletions);
  }
  while (!done.empty()) {
    ExecCompletion c = std::move(done.front());
    done.pop();
    try {
      c.fn->call(rt, jsi::String::createFromUtf8(rt, c.data));
      rt.drainMicrotasks();
    } catch (const jsi::JSError& e) {
      logLine("HOST execAsync %s failed: %s",
              c.isChunk ? "chunk" : "resolve", e.getMessage().c_str());
    }
  }
}

void RnHost::drainCommsEvents(jsi::Runtime& rt) {
  std::queue<CommsQueueEvent> done;
  {
    std::lock_guard<std::mutex> lk(g_commsMutex);
    done.swap(g_commsQueue);
  }
  while (!done.empty()) {
    CommsQueueEvent c = std::move(done.front());
    done.pop();
    // Unsubscribed while this event was queued: drop it, never call
    // a dead callback.
    if (!c.active->load())
      continue;
    try {
      jsi::Object ev(rt);
      ev.setProperty(rt, "roomId", c.event.roomId.c_str());
      ev.setProperty(rt, "eventId", c.event.eventId.c_str());
      ev.setProperty(rt, "type", c.event.type.c_str());
      ev.setProperty(rt, "sender", c.event.sender.c_str());
      ev.setProperty(rt, "body", c.event.body.c_str());
      ev.setProperty(rt, "ts", (double)c.event.ts);
      c.fn->call(rt, ev);
      rt.drainMicrotasks();
    } catch (const jsi::JSError& e) {
      logLine("HOST subscribeComms handler failed: %s",
              e.getMessage().c_str());
    }
  }
}

void RnHost::drainGamepadEvents(jsi::Runtime& rt) {
  std::queue<GamepadQueueEvent> done;
  {
    std::lock_guard<std::mutex> lk(g_gamepadMutex);
    done.swap(g_gamepadQueue);
  }
  while (!done.empty()) {
    GamepadQueueEvent c = std::move(done.front());
    done.pop();
    if (!c.active->load())
      continue;
    try {
      // Enrich from the raw line: state events carry the live
      // buttons/pressed/axes arrays, watch/connected carry pad
      // objects — all normalized to the RN API shape here, where
      // JSON.parse is available. Derived button edges come from
      // diffing pressed[] against the last state seen for that
      // index; a duplicate subscription's copy of the same state
      // diffs to nothing, so edges (and the gamepadbutton
      // DeviceEvent) fire once.
      struct ButtonEdge {
        int button;
        bool pressed;
        double value;
      };
      std::vector<ButtonEdge> edges;
      jsi::Value parsed = jsi::Value::null();
      try {
        parsed = parseJsonLine(rt, c.event.raw);
      } catch (const jsi::JSError&) {
        parsed = jsi::Value::null();
      }
      if (c.event.type == "state" && c.event.hasIndex &&
          parsed.isObject()) {
        jsi::Object o = parsed.asObject(rt);
        jsi::Value pressedValue = o.getProperty(rt, "pressed");
        jsi::Value buttonsValue = o.getProperty(rt, "buttons");
        std::vector<bool>& prev = gamepadPrevPressed_[c.event.index];
        if (prev.size() != 17)
          prev.assign(17, false);
        for (size_t i = 0; i < 17; i++) {
          bool down = false;
          double value = 0;
          if (pressedValue.isObject() &&
              pressedValue.asObject(rt).isArray(rt)) {
            jsi::Array arr = pressedValue.asObject(rt).getArray(rt);
            if (i < arr.size(rt)) {
              jsi::Value e = arr.getValueAtIndex(rt, i);
              down = e.isBool() && e.getBool();
            }
          }
          if (buttonsValue.isObject() &&
              buttonsValue.asObject(rt).isArray(rt)) {
            jsi::Array arr = buttonsValue.asObject(rt).getArray(rt);
            if (i < arr.size(rt)) {
              jsi::Value e = arr.getValueAtIndex(rt, i);
              if (e.isNumber())
                value = e.asNumber();
            }
          }
          if (down != prev[i])
            edges.push_back(ButtonEdge{(int)i, down, value});
          prev[i] = down;
        }
      }
      if (c.event.type == "disconnected" && c.event.hasIndex)
        gamepadPrevPressed_.erase(c.event.index);

      auto makeEvent = [&]() {
        jsi::Object ev(rt);
        ev.setProperty(rt, "type", c.event.type.c_str());
        if (c.event.hasIndex)
          ev.setProperty(rt, "index", (double)c.event.index);
        if (c.event.hasId)
          ev.setProperty(rt, "id", c.event.id.c_str());
        if (parsed.isObject()) {
          jsi::Object o = parsed.asObject(rt);
          jsi::Value pad = o.getProperty(rt, "pad");
          if (pad.isObject()) {
            jsi::Object padObj = pad.asObject(rt);
            ev.setProperty(rt, "pad",
                           normalizeGamepadPad(rt, padObj, padObj));
          }
          jsi::Value pads = o.getProperty(rt, "pads");
          if (pads.isObject() && pads.asObject(rt).isArray(rt)) {
            jsi::Array arr = pads.asObject(rt).getArray(rt);
            jsi::Array out(rt, arr.size(rt));
            for (size_t i = 0; i < arr.size(rt); i++) {
              jsi::Object padObj =
                  arr.getValueAtIndex(rt, i).asObject(rt);
              out.setValueAtIndex(
                  rt, i, normalizeGamepadPad(rt, padObj, padObj));
            }
            ev.setProperty(rt, "pads", out);
          }
          if (c.event.type == "state") {
            ev.setProperty(
                rt, "buttons",
                gamepadNumberArray(rt, o.getProperty(rt, "buttons"),
                                   17));
            jsi::Value pressedValue = o.getProperty(rt, "pressed");
            jsi::Array pressed(rt, 17);
            for (size_t i = 0; i < 17; i++) {
              bool down = false;
              if (pressedValue.isObject() &&
                  pressedValue.asObject(rt).isArray(rt)) {
                jsi::Array arr =
                    pressedValue.asObject(rt).getArray(rt);
                if (i < arr.size(rt)) {
                  jsi::Value e = arr.getValueAtIndex(rt, i);
                  down = e.isBool() && e.getBool();
                }
              }
              pressed.setValueAtIndex(rt, i, jsi::Value(down));
            }
            ev.setProperty(rt, "buttonPressed", pressed);
            ev.setProperty(
                rt, "axes",
                gamepadNumberArray(rt, o.getProperty(rt, "axes"), 4));
            jsi::Value ts = o.getProperty(rt, "timestamp_ms");
            if (ts.isNumber())
              ev.setProperty(rt, "timestamp", ts.asNumber());
          }
        }
        ev.setProperty(rt, "raw", c.event.raw.c_str());
        return ev;
      };

      if (c.buttonOnly) {
        for (const ButtonEdge& edge : edges) {
          jsi::Object ev(rt);
          if (c.event.hasIndex)
            ev.setProperty(rt, "index", (double)c.event.index);
          ev.setProperty(rt, "button", (double)edge.button);
          ev.setProperty(rt, "pressed", edge.pressed);
          ev.setProperty(rt, "value", edge.value);
          c.fn->call(rt, ev);
        }
      } else {
        c.fn->call(rt, makeEvent());
      }

      // DeviceEvents (the emitDimensionsUpdate mechanism), for
      // bundles that listen the RN way. Absent emitter = no-op.
      // gamepadconnected/disconnected fire once per live
      // subscription; gamepadbutton edges fire once total (the
      // diff above dedupes duplicate subscriptions).
      jsi::Value emitter =
          rt.global().getProperty(rt, "__rctDeviceEventEmitter");
      if (!emitter.isUndefined() && !emitter.isNull()) {
        jsi::Object emitterObj = emitter.asObject(rt);
        jsi::Function emitFn =
            emitterObj.getPropertyAsFunction(rt, "emit");
        auto emit = [&](const char* name, jsi::Object ev) {
          emitFn.callWithThis(
              rt, emitterObj, jsi::String::createFromUtf8(rt, name),
              std::move(ev));
        };
        if (!c.buttonOnly) {
          emit("sevynGamepad", makeEvent());
          if (c.event.type == "connected")
            emit("gamepadconnected", makeEvent());
          else if (c.event.type == "disconnected")
            emit("gamepaddisconnected", makeEvent());
        }
        for (const ButtonEdge& edge : edges) {
          jsi::Object ev(rt);
          if (c.event.hasIndex)
            ev.setProperty(rt, "index", (double)c.event.index);
          ev.setProperty(rt, "button", (double)edge.button);
          ev.setProperty(rt, "pressed", edge.pressed);
          ev.setProperty(rt, "value", edge.value);
          emit("gamepadbutton", std::move(ev));
        }
      }
      rt.drainMicrotasks();
    } catch (const jsi::JSError& e) {
      logLine("HOST subscribeGamepad handler failed: %s",
              e.getMessage().c_str());
    }
  }
}

// Build one WebSocket event object ({type, target, ...}) for a
// queued event. `target` is the JS WebSocket object (the jsObject
// alias in the state).
jsi::Object makeWsEvent(jsi::Runtime& rt, const char* type,
                        const std::shared_ptr<WsJsState>& state) {
  jsi::Object ev(rt);
  ev.setProperty(rt, "type", jsi::String::createFromUtf8(rt, type));
  ev.setProperty(rt, "target", state->jsObject);
  return ev;
}

// Call one on* handler with an event object. A throwing handler
// must not break the drain (or the host): log it and keep draining
// (same rule as the comms drain).
void callWsHandler(jsi::Runtime& rt, const jsi::Value& handler,
                   jsi::Object& event) {
  // #417 probe observability: a missing handler is a silent drop
  // (the drain delivers the event and nothing happens) — log it so
  // the next CI run shows whether the probe's on* assignment landed.
  if (!handler.isObject()) {
    logLine("HOST WebSocket handler missing (not an object)");
    return;
  }
  jsi::Object obj = handler.asObject(rt);
  if (!obj.isFunction(rt)) {
    logLine("HOST WebSocket handler missing (not a function)");
    return;
  }
  jsi::Function fn = obj.asFunction(rt);
  try {
    fn.call(rt, event);
  } catch (const jsi::JSError& e) {
    logLine("HOST WebSocket handler failed: %s", e.getMessage().c_str());
  }
}

// Drain queued WebSocket events on the JS thread (called from the
// main loop, next to drainCommsEvents). A drain that finds the
// socket already CLOSING drops the Open event — close() was called
// before the handshake finished, so the app must never see onopen,
// only the Close that follows (the WebSocket spec's rule).
void RnHost::drainWsEvents(jsi::Runtime& rt) {
  std::queue<WsQueueEvent> done;
  {
    std::lock_guard<std::mutex> lk(g_wsMutex);
    done.swap(g_wsQueue);
  }
  // #417 probe observability: the drain is the only delivery path
  // from the reader thread to JS — log when events arrive so the
  // next CI run shows whether the socket opened / errored / closed
  // at all, and whether the JS state was still alive to receive it.
  if (!done.empty())
    logLine("HOST WebSocket drain: %zu queued", done.size());
  while (!done.empty()) {
    WsQueueEvent qe = std::move(done.front());
    done.pop();
    // The JS object was collected while this event was queued:
    // drop it, never call a dead handler.
    auto state = qe.state.lock();
    if (!state) {
      logLine("HOST WebSocket drain: dropped event (state gone)");
      continue;
    }
    switch (qe.event.type) {
      case WsEvent::Type::Open: {
        if (state->readyState == 2)
          break;  // close() already called — no onopen
        state->readyState = 1;
        state->protocol = qe.event.protocol;
        jsi::Object ev = makeWsEvent(rt, "open", state);
        callWsHandler(rt, state->onopen, ev);
        break;
      }
      case WsEvent::Type::MessageText: {
        jsi::Object ev = makeWsEvent(rt, "message", state);
        ev.setProperty(rt, "data",
                       jsi::String::createFromUtf8(rt, qe.event.text));
        callWsHandler(rt, state->onmessage, ev);
        break;
      }
      case WsEvent::Type::MessageBinary: {
        jsi::Object ev = makeWsEvent(rt, "message", state);
        // binaryType "blob": no Blob global exists in this runtime
        // — deliver the bytes as an ArrayBuffer (the documented
        // fallback; socket.io uses arraybuffer).
        jsi::ArrayBuffer buf(
            rt, std::make_shared<WsArrayBuffer>(
                    std::move(qe.event.data)));
        ev.setProperty(rt, "data", buf);
        callWsHandler(rt, state->onmessage, ev);
        break;
      }
      case WsEvent::Type::Error: {
        jsi::Object ev = makeWsEvent(rt, "error", state);
        ev.setProperty(rt, "message",
                       jsi::String::createFromUtf8(rt, qe.event.text));
        callWsHandler(rt, state->onerror, ev);
        break;
      }
      case WsEvent::Type::Close: {
        state->readyState = 3;
        jsi::Object ev = makeWsEvent(rt, "close", state);
        ev.setProperty(rt, "code", jsi::Value(qe.event.code));
        ev.setProperty(rt, "reason",
                       jsi::String::createFromUtf8(rt, qe.event.text));
        ev.setProperty(rt, "wasClean", jsi::Value(qe.event.wasClean));
        callWsHandler(rt, state->onclose, ev);
        break;
      }
    }
  }
}

static std::string jsonEscape(const std::string& s) {
  std::string out;
  for (char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if ((unsigned char)c < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}

void RnHost::dumpHeadlessOps(const std::vector<DrawOp>& ops, uint32_t bg) {
  if (headlessOut_.empty())
    return;
  std::ostringstream j;
  j << "{\"width\":" << width_ << ",\"height\":" << height_ << ",\"bg\":\"#";
  char bgbuf[16];
  snprintf(bgbuf, sizeof(bgbuf), "%02x%02x%02x", (bg >> 24) & 0xff,
           (bg >> 16) & 0xff, (bg >> 8) & 0xff);
  j << bgbuf << "\",\"ops\":[";
  bool first = true;
  for (const auto& op : ops) {
    if (!first)
      j << ",";
    first = false;
    const char* kind = "rect";
    if (op.kind == DrawOp::Kind::Text)
      kind = "text";
    else if (op.kind == DrawOp::Kind::Image)
      kind = "image";
    else if (op.kind == DrawOp::Kind::PushClip)
      kind = "pushClip";
    else if (op.kind == DrawOp::Kind::PopClip)
      kind = "popClip";
    else if (op.kind == DrawOp::Kind::MapFrame)
      kind = "mapFrame";
    else if (op.kind == DrawOp::Kind::WebFrame)
      kind = "webFrame";
    else if (op.kind == DrawOp::Kind::GameFrame)
      kind = "gameFrame";
    j << "{\"type\":\"" << kind << "\",\"x\":" << op.x << ",\"y\":" << op.y
      << ",\"w\":" << op.w << ",\"h\":" << op.h << ",\"nodeId\":" << op.nodeId;
    if (op.kind == DrawOp::Kind::Rect || op.kind == DrawOp::Kind::Text) {
      char cbuf[16];
      snprintf(cbuf, sizeof(cbuf), "%02x%02x%02x", (op.color >> 24) & 0xff,
               (op.color >> 16) & 0xff, (op.color >> 8) & 0xff);
      // alpha/radius/opacity: shadow layers are black rects whose
      // whole signal is alpha + geometry (tab-bar/header probe).
      j << ",\"color\":\"#" << cbuf << "\""
        << ",\"alpha\":" << (op.color & 0xff) << ",\"radius\":" << op.radius
        << ",\"opacity\":" << op.opacity;
    }
    if (op.kind == DrawOp::Kind::Text) {
      j << ",\"text\":\"" << jsonEscape(op.text)
        << "\",\"fontSize\":" << op.fontSize
        << ",\"lineHeight\":" << op.lineHeight
        << ",\"letterSpacing\":" << op.letterSpacing
        << ",\"mono\":" << (op.fontMono ? "true" : "false")
        << ",\"family\":\"" << jsonEscape(op.fontFamily) << "\"";
    }
    if (op.kind == DrawOp::Kind::Image ||
        op.kind == DrawOp::Kind::MapFrame ||
        op.kind == DrawOp::Kind::WebFrame ||
        op.kind == DrawOp::Kind::GameFrame)
      j << ",\"asset\":\"" << jsonEscape(op.asset) << "\"";
    if (!op.gradientStops.empty()) {
      j << ",\"gradient\":{\"angle\":" << op.gradientAngleDeg
        << ",\"stops\":[";
      bool firstStop = true;
      for (const auto& stop : op.gradientStops) {
        if (!firstStop)
          j << ",";
        firstStop = false;
        char sbuf[16];
        snprintf(sbuf, sizeof(sbuf), "%02x%02x%02x%02x",
                 (stop.color >> 24) & 0xff, (stop.color >> 16) & 0xff,
                 (stop.color >> 8) & 0xff, stop.color & 0xff);
        j << "{\"color\":\"#" << sbuf
          << "\",\"position\":" << stop.position << "}";
      }
      j << "]}";
    }
    j << "}";
  }
  j << "]}";
  std::ofstream out(headlessOut_, std::ios::trunc);
  if (out)
    out << j.str() << "\n";
}

void RnHost::logHeadlessOps(const std::vector<DrawOp>& ops) {
  // Compact ops for the check harness: every text (string + box),
  // every pressable rect (nodeId + box + colour), and every visible
  // coloured rect that is NOT a pressable (a button's colour often
  // lives on an outer View while its Pressable is transparent — the
  // go-live button's #E52B42 is on the Animated.View wrapping the
  // Pressable, so the press list alone never shows it; the check
  // clicks the rect's centre and the hit-test resolves to the
  // Pressable on top). Logged only when the screen's text changes,
  // so the serial log carries one line per screen instead of one
  // per commit. Rects are capped: the log line buffer is 32 KB.
  std::string sig;
  for (const auto& op : ops) {
    if (op.kind == DrawOp::Kind::Text) {
      sig += op.text;
      sig += '\n';
    }
  }
  if (sig == headlessLastOpsSig_)
    return;
  headlessLastOpsSig_ = sig;
  std::ostringstream j;
  j << "{\"texts\":[";
  bool first = true;
  for (const auto& op : ops) {
    if (op.kind != DrawOp::Kind::Text)
      continue;
    if (!first)
      j << ",";
    first = false;
    j << "{\"t\":\"" << jsonEscape(op.text) << "\",\"x\":" << (int)op.x
      << ",\"y\":" << (int)op.y << ",\"w\":" << (int)op.w
      << ",\"h\":" << (int)op.h << ",\"fs\":" << op.fontSize << "}";
  }
  j << "],\"press\":[";
  first = true;
  for (const auto& op : ops) {
    if (op.nodeId < 0)
      continue;
    if (!first)
      j << ",";
    first = false;
    char cbuf[16];
    snprintf(cbuf, sizeof(cbuf), "%02x%02x%02x", (op.color >> 24) & 0xff,
             (op.color >> 16) & 0xff, (op.color >> 8) & 0xff);
    j << "{\"nodeId\":" << op.nodeId << ",\"x\":" << (int)op.x
      << ",\"y\":" << (int)op.y << ",\"w\":" << (int)op.w
      << ",\"h\":" << (int)op.h << ",\"color\":\"#" << cbuf << "\"}";
  }
  j << "],\"rects\":[";
  first = true;
  int rectCount = 0;
  for (const auto& op : ops) {
    if (op.kind != DrawOp::Kind::Rect || op.nodeId >= 0)
      continue;
    if (((op.color >> 0) & 0xff) == 0)
      continue; // fully transparent
    if (rectCount >= 48)
      break;
    rectCount++;
    if (!first)
      j << ",";
    first = false;
    char cbuf[16];
    snprintf(cbuf, sizeof(cbuf), "%02x%02x%02x", (op.color >> 24) & 0xff,
             (op.color >> 16) & 0xff, (op.color >> 8) & 0xff);
    j << "{\"x\":" << (int)op.x << ",\"y\":" << (int)op.y
      << ",\"w\":" << (int)op.w << ",\"h\":" << (int)op.h
      << ",\"color\":\"#" << cbuf << "\"}";
  }
  j << "]}";
  logLine("HOST headless ops %s", j.str().c_str());
}

// US-layout char -> (evdev keycode, shift). The renderer's key handler
// maps evdev codes back to characters with the same table.
static bool charToKey(char c, uint32_t& code, bool& shift) {
  shift = false;
  if (c >= 'a' && c <= 'z') {
    static const uint32_t map[26] = {30, 48, 46, 32, 18, 33, 34, 35, 23, 36,
                                     37, 38, 50, 49, 24, 25, 16, 19, 31, 20,
                                     22, 47, 17, 45, 21, 44};
    code = map[c - 'a'];
    return true;
  }
  if (c >= 'A' && c <= 'Z') {
    if (!charToKey((char)(c - 'A' + 'a'), code, shift))
      return false;
    shift = true;
    return true;
  }
  if (c >= '1' && c <= '9') {
    code = (uint32_t)(c - '1' + 2);
    return true;
  }
  switch (c) {
    case '0': code = 11; return true;
    case ' ': code = 57; return true;
    case '.': code = 52; return true;
    case ',': code = 51; return true;
    case '/': code = 53; return true;
    case '-': code = 12; return true;
    case '=': code = 13; return true;
    case ';': code = 39; return true;
    case '\'': code = 40; return true;
    case '[': code = 26; return true;
    case ']': code = 27; return true;
    case '\\': code = 43; return true;
    case '`': code = 41; return true;
    case '!': shift = true; code = 2; return true;
    case '@': shift = true; code = 3; return true;
    case '#': shift = true; code = 4; return true;
    case '$': shift = true; code = 5; return true;
    case '%': shift = true; code = 6; return true;
    case '^': shift = true; code = 7; return true;
    case '&': shift = true; code = 8; return true;
    case '*': shift = true; code = 9; return true;
    case '(': shift = true; code = 10; return true;
    case ')': shift = true; code = 11; return true;
    case '_': shift = true; code = 12; return true;
    case '+': shift = true; code = 13; return true;
    case ':': shift = true; code = 39; return true;
    case '"': shift = true; code = 40; return true;
    case '?': shift = true; code = 53; return true;
    case '<': shift = true; code = 51; return true;
    case '>': shift = true; code = 52; return true;
    default: return false;
  }
}

void RnHost::parsePointerModifiers(std::istringstream& es, HeadlessEvent& hev) {
  std::string token;
  while (es >> token) {
    if (token == "shift") hev.shift = true;
    if (token == "ctrl") hev.ctrl = true;
    if (token == "meta" || token == "super") hev.meta = true;
    if (token == "alt") hev.alt = true;
    if (token == "right") hev.code = 3;
    if (token == "middle") hev.code = 2;
  }
}

void RnHost::loadHeadlessInput() {
  headlessEvents_.clear();
  headlessEventIdx_ = 0;
  if (headlessInput_.empty())
    return;
  std::ifstream in(headlessInput_);
  if (!in) {
    logLine("HOST cannot open headless input %s", headlessInput_.c_str());
    return;
  }
  // The file is one line per `sevyn files write` (the check writes it
  // through the Terminal, which is single-line): events are separated
  // by ';' (and newlines). A `type` event expands into key down/up
  // pairs, one char per 30 ms, so the check types whole strings in a
  // single event instead of one event per key.
  std::stringstream ss;
  ss << in.rdbuf();
  std::string content = ss.str();
  size_t pos = 0;
  while (pos < content.size()) {
    size_t end = content.find_first_of(";\n", pos);
    std::string ev = content.substr(
        pos, end == std::string::npos ? std::string::npos : end - pos);
    pos = end == std::string::npos ? content.size() : end + 1;
    // Trim leading whitespace.
    size_t first = ev.find_first_not_of(" \t\r");
    if (first == std::string::npos)
      continue;
    ev = ev.substr(first);
    std::istringstream es(ev);
    HeadlessEvent hev;
    std::string kind;
    if (!(es >> hev.atMs >> kind))
      continue;
    if (kind == "pointer") {
      std::string action;
      if (!(es >> action >> hev.x >> hev.y))
        continue;
      hev.isPointer = true;
      // The renderer's pointer handler expects type "button" with
      // pressed=true for a tap; "move" for motion.
      hev.type = action == "move" ? "move" : "button";
      hev.pressed = action == "down";
      parsePointerModifiers(es, hev);
      headlessEvents_.push_back(hev);
    } else if (kind == "tap") {
      // A tap is a down + an up 120 ms apart (one event, not two).
      double x = 0, y = 0;
      if (!(es >> x >> y))
        continue;
      HeadlessEvent down, up;
      down.atMs = hev.atMs;
      down.isPointer = true;
      down.type = "button";
      down.x = x;
      down.y = y;
      down.pressed = true;
      up.atMs = hev.atMs + 120;
      up.isPointer = true;
      up.type = "button";
      up.x = x;
      up.y = y;
      up.pressed = false;
      // The same modifiers hold for the down and the up.
      parsePointerModifiers(es, down);
      up.shift = down.shift;
      up.ctrl = down.ctrl;
      up.meta = down.meta;
      up.alt = down.alt;
      up.code = down.code;
      headlessEvents_.push_back(down);
      headlessEvents_.push_back(up);
    } else if (kind == "scroll") {
      // Scroll the ScrollView under (x, y) by (dx, dy) — the driver's
      // way to reach below-the-fold controls (Tokrah's Go Live
      // screen flexes its preview, so its Start button is always
      // below the fold). The renderer clamps at the content edge.
      if (!(es >> hev.x >> hev.y >> hev.dx >> hev.dy))
        continue;
      hev.isPointer = false;
      hev.isScroll = true;
      headlessEvents_.push_back(hev);
    } else if (kind == "size") {
      // Resize the window: drives RnHost::dispatchSize with the new
      // size, the headless stand-in for a Wayland configure (there is
      // no compositor in headless mode). Width/height are logical px.
      if (!(es >> hev.x >> hev.y))
        continue;
      hev.isPointer = false;
      hev.isSize = true;
      headlessEvents_.push_back(hev);
    } else if (kind == "state") {
      // Window-state stand-in: `state maximized`, `state normal
      // fullscreen topedge`, `state normal inactive`. Drives the
      // same setWindowState/emit path a Wayland configure does.
      std::string state;
      if (!(es >> state))
        continue;
      hev.isPointer = false;
      hev.isState = true;
      hev.type = state;
      std::string token;
      while (es >> token) {
        if (token == "fullscreen") hev.shift = true;
        if (token == "topedge") hev.ctrl = true;
        if (token == "inactive") hev.alt = true;
      }
      headlessEvents_.push_back(hev);
    } else if (kind == "touch") {
      // Raw multi-touch point: `touch down 1 100 200`,
      // `touch move 2 300 200`, `touch up 1 100 200`.
      std::string action;
      if (!(es >> action >> hev.touchId >> hev.x >> hev.y))
        continue;
      hev.isPointer = false;
      hev.isTouch = true;
      hev.type = action;
      headlessEvents_.push_back(hev);
    } else if (kind == "key") {
      std::string action;
      int shift = 0;
      if (!(es >> hev.code >> action >> shift))
        continue;
      hev.isPointer = false;
      hev.pressed = action == "down";
      hev.shift = shift != 0;
      // Optional trailing modifier tokens: `key 30 down 0 ctrl`.
      std::string token;
      while (es >> token) {
        if (token == "shift") hev.shift = true;
        if (token == "ctrl") hev.ctrl = true;
        if (token == "meta" || token == "super") hev.meta = true;
        if (token == "alt") hev.alt = true;
      }
      headlessEvents_.push_back(hev);
    } else if (kind == "type") {
      // The rest of the event (up to ';' or end of line) is the text.
      std::string text;
      std::getline(es, text);
      size_t tfirst = text.find_first_not_of(" \t\r");
      if (tfirst != std::string::npos)
        text = text.substr(tfirst);
      long long t = hev.atMs;
      for (char c : text) {
        uint32_t code = 0;
        bool shift = false;
        if (!charToKey(c, code, shift)) {
          logLine("HOST headless input: no key for %c, skipping", c);
          continue;
        }
        HeadlessEvent down, up;
        down.atMs = t;
        down.isPointer = false;
        down.code = code;
        down.pressed = true;
        down.shift = shift;
        up.atMs = t + 15;
        up.isPointer = false;
        up.code = code;
        up.pressed = false;
        up.shift = shift;
        headlessEvents_.push_back(down);
        headlessEvents_.push_back(up);
        t += 30;
      }
    }
  }
  std::sort(headlessEvents_.begin(), headlessEvents_.end(),
            [](const HeadlessEvent& a, const HeadlessEvent& b) {
              return a.atMs < b.atMs;
            });
  logLine("HOST headless input: %zu events from %s", headlessEvents_.size(),
          headlessInput_.c_str());
}

void RnHost::fireDueHeadlessInput() {
  if (headlessEvents_.empty())
    return;
  long long elapsed = nowMs() - headlessStartMs_;
  while (headlessEventIdx_ < headlessEvents_.size() &&
         headlessEvents_[headlessEventIdx_].atMs <= elapsed) {
    const HeadlessEvent& ev = headlessEvents_[headlessEventIdx_++];
    if (ev.isSize) {
      dispatchSize((int)ev.x, (int)ev.y);
    } else if (ev.isState) {
      windowFullscreen_ = ev.shift;
      windowTopEdge_ = ev.ctrl;
      windowActive_ = !ev.alt;
      setWindowState(ev.type);
      emitWindowStateEvent();
    } else if (ev.isTouch) {
      dispatchTouch(ev.type, ev.touchId, ev.x, ev.y);
    } else if (ev.isScroll) {
      dispatchScroll(ev.x, ev.y, ev.dx, ev.dy);
    } else if (ev.isPointer) {
      // A tap is a down + an up; the file carries both lines. The
      // modifier snapshot comes from the line's trailing tokens
      // (gap unit 13) — a bare line is a plain click.
      KeyModifiers modifiers;
      modifiers.setShift(ev.shift);
      modifiers.onKey(29, ev.ctrl);   // KEY_LEFTCTRL
      modifiers.onKey(56, ev.alt);    // KEY_LEFTALT
      modifiers.onKey(125, ev.meta);  // KEY_LEFTMETA (Super / Cmd)
      dispatchPointer(ev.type, ev.x, ev.y, ev.code ? ev.code : 1, ev.pressed, modifiers);
    } else {
      KeyModifiers modifiers;
      modifiers.setShift(ev.shift);
      modifiers.onKey(29, ev.ctrl);
      modifiers.onKey(56, ev.alt);
      modifiers.onKey(125, ev.meta);
      dispatchKey(ev.code, ev.pressed, modifiers);
    }
  }
}

std::string RnHost::bundleDir() const {
  size_t slash = bundle_.find_last_of('/');
  return slash == std::string::npos ? std::string()
                                    : bundle_.substr(0, slash);
}

std::string RnHost::readRenderer() const {
  if (!rendererOverride_.empty()) {
    if (rendererOverride_ == "reconciler" || rendererOverride_ == "fabric")
      return rendererOverride_;
    logLine("HOST --renderer %s is not reconciler|fabric, ignoring",
            rendererOverride_.c_str());
  }
  // The manifest sits alongside app.hbc in the bundle's dir (the
  // loader extracts the whole bundle tree into the app dir). A minimal
  // string scan: find `"renderer"` then the quoted value after it.
  // Anything absent / unreadable / invalid reads as the default.
  std::string dir = bundle_;
  size_t slash = dir.find_last_of('/');
  std::string manifestPath =
      (slash == std::string::npos) ? "manifest.json" : dir.substr(0, slash + 1) + "manifest.json";
  std::ifstream in(manifestPath);
  if (!in)
    return "reconciler";
  std::stringstream ss;
  ss << in.rdbuf();
  std::string json = ss.str();
  size_t key = json.find("\"renderer\"");
  if (key == std::string::npos)
    return "reconciler";
  size_t colon = json.find(':', key + 10);
  if (colon == std::string::npos)
    return "reconciler";
  size_t open = json.find('"', colon + 1);
  if (open == std::string::npos)
    return "reconciler";
  size_t close = json.find('"', open + 1);
  if (close == std::string::npos)
    return "reconciler";
  std::string value = json.substr(open + 1, close - open - 1);
  if (value == "reconciler" || value == "fabric")
    return value;
  logLine("HOST manifest renderer %s is not reconciler|fabric, ignoring", value.c_str());
  return "reconciler";
}

void RnHost::induceFabricBeat() {
  if (fabric_)
    fabric_->induceBeat();
}

// W5: drain one pending animation frame to the native Animated
// backend. The present path records frames (B1e clock); the drain
// delivers them outside any present, on the main-loop tick — next to
// induceFabricBeat in both loops below. A no-op with no fabric
// runtime (reconciler apps never touch the clock).
void RnHost::drainAnimationFrames() {
  if (fabric_)
    fabric_->drainAnimationFrames();
}

void RnHost::tickFabricMaps() {
  if (fabric_) {
    fabric_->tickMaps();
    bool rtl = false;
    {
      std::lock_guard<std::mutex> lk(statusMutex_);
      auto it = statusSnapshot_.find("i18n.rtl");
      rtl = it != statusSnapshot_.end() && it->second == "1";
    }
    fabric_->setLayoutDirectionRtl(rtl);
  }
}

int RnHost::failOpenLock(int code, const char* reason) {
  if (lockMode_ && wayland_) {
    logLine("HOST LOCK STAGE fail-open reason=%s stage=%s", reason,
            wayland_->lockStage());
    wayland_->failOpenUnlock(reason);
  }
  return code;
}

// Stop daemon playback this app instance started (media-
// ownership.h). Synchronous daemon roundtrips with their client
// timeouts: a wedged daemon delays exit by at most the timeout,
// never forever. Music/MiniPlayer sibling-open keeps playing.
void RnHost::stopOwnedMediaOnExit() {
  if (appId_.empty() || lockMode_ || overlayMode_)
    return;
  bool miniPlayerOpen = false;
  bool musicOpen = false;
  {
    std::lock_guard<std::mutex> lk(statusMutex_);
    auto mini = statusSnapshot_.find("music.miniplayer");
    miniPlayerOpen = mini != statusSnapshot_.end() && mini->second == "open";
    auto music = statusSnapshot_.find("music.open");
    musicOpen = music != statusSnapshot_.end() && music->second == "open";
  }
  MediaOwnership::ExitPlan plan =
      media_->takeExitPlan(appId_, miniPlayerOpen, musicOpen);
  for (int id : plan.videoIds) {
    logLine("HOST exit: stopping owned video %d (app %s)", id, appId_.c_str());
    videod_.stop(id);
  }
  if (plan.stopAudio) {
    logLine("HOST exit: stopping owned audio (app %s)", appId_.c_str());
    audiod_.stop();
  }
}

int RnHost::run() {
  const bool isApp = !appId_.empty() && !lockMode_ && !overlayMode_;
  if (isApp) {
    g_appExitRequested = &exitRequested_;
    struct sigaction sa {};
    sa.sa_handler = onAppTerminateSignal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, nullptr);
    sigaction(SIGINT, &sa, nullptr);
  }
  if (headless_) {
    logLine("HOST headless mode: no Wayland surface");
  } else {
  // Slot mode keeps isApp (app identity/permissions/store) but
  // the Wayland surface is the slot's TOP layer surface, sized
  // from the output by the Wayland constructor — width_/height_
  // sync from it below, so JS lays out at the strip size.
  wayland_ = std::make_unique<Wayland>(
      width_, height_, /*fullscreen=*/!isApp,
      overlayMode_ ? "SevynOS AI Overlay"
                   : (lockMode_ ? "SevynOS Lock"
                                : (isApp ? appName_ : "SevynOS Shell")),
      overlayMode_ ? "sevyn-ai-overlay"
                   : (lockMode_ ? "sevyn-lock"
                                : (isApp ? appId_ : "sevyn-shell")),
      lockMode_, overlayMode_, slot_, dockPosition_, noWindowHeader_);
  if (!wayland_->ok()) {
    logLine("HOST Wayland setup failed");
    // Belt and braces: createSurface already fail-open released
    // a lock that engaged then failed; this covers any setup
    // path that engaged without going through it.
    return failOpenLock(1, "wayland setup failed");
  }
  // M9: the Wayland constructor sizes the fullscreen shell to the
  // output's preferred mode (1920x1080 in QEMU, panel native on
  // hardware) — the constructor path never fires the size handler,
  // so sync the host size here, before installSevyn publishes
  // Sevyn.width/height to JS. Without this the shell laid out at
  // the 1024x768 default inside a 1920-wide buffer (top bar 1024
  // wide, desktop colour beyond). App windows keep their
  // --width/--height; headless keeps its --width/--height.
  width_ = wayland_->width();
  height_ = wayland_->height();
  }
  // Bundled fonts: the Wayland painters (both buffers) load the
  // bundle's assets/fonts/*.ttf into their registries now, before
  // any measure or paint — so the first commit already renders
  // icon glyphs instead of blank. Headless has no Wayland; the
  // Fabric measurement painter loads the same dir below.
  if (wayland_)
    wayland_->loadBundledFonts(bundleDir());
  // P3: the lock is engaged by now (the Wayland constructor waits
  // for the compositor's `locked`) — the --die-after-ms test hook
  // counts from here. Everything below (Hermes, bundle load/eval)
  // runs AFTER engage, so every fatal return from here on must
  // failOpenLock instead of stranding a black locked session.
  if (lockMode_ && !headless_) {
    lockStartMs_ = (long long)nowMs();
    logLine("HOST LOCK STAGE engaged stage=%s", wayland_->lockStage());
  }
  if (isApp && !headless_) {
    // The compositor's close request ends the app (the shell is not
    // closable). Exit code 0: appd reports STOPPED, not CRASHED.
    wayland_->setCloseHandler(
        [this] { exitRequested_.store(true); });
  }
  yoga_ = std::make_unique<YogaBridge>();
  // Status is permission-gated: an app without status.read gets no
  // subscriber, so no broadcasts ever reach it and getStatus() stays
  // empty. The shell always has the permission.
  if (hasPermission("status.read")) {
    status_ = std::make_unique<StatusClient>();
    status_->setHandler([this](const std::string& key,
                               const std::string& value) {
      std::lock_guard<std::mutex> lk(statusMutex_);
      statusSnapshot_[key] = value;
      statusQueue_.push({key, value});
    });
    status_->start();
  }
  // The appd subscriber runs for the shell (dock list + events) and
  // for apps too (an app sees other apps' events; harmless, and the
  // template never subscribes). It retries its connect, so a slow
  // appd start does not fail the host.
  appClient_ = std::make_unique<AppClient>();
  appClient_->setEventHandler([this](const std::string& line) {
    std::lock_guard<std::mutex> lk(appEventMutex_);
    appEventQueue_.push(line);
  });
  appClient_->start();

  // Stage 5: the Runtime control socket (per-app,
  // /run/sevyn-runtime-<appid>.sock) and the compositor bridge
  // client. Started for the shell too (as "shell") — the shape
  // is per-process, not per-app, and a failed bind is soft
  // (logged inside start(); an embed then fails with a clear
  // error instead of the host refusing to start). The session
  // is "runtime:<own-pid>": one bundle, one Wayland connection,
  // one pid, so the compositor's registry.by_session is
  // unambiguous. Runs in headless mode as well, so `sevyn app
  // run browser --headless` can be driven through it. The lock
  // client runs as "lock", not "shell": an empty appId would bind
  // the shell's own runtime socket (defaultSocketPath("") is
  // "shell") and clash with the live shell behind the lock.
  const std::string rtAppId = lockMode_ ? "lock" : appId_;
  runtimeControl_ = std::make_unique<RuntimeControlServer>(
      rtAppId, RuntimeControlServer::defaultSocketPath(rtAppId),
      "runtime:" + std::to_string(getpid()));
  // Menus (M4, design §6.2): the control server forwards this
  // session's menu-picked / menu-dismissed lines here, plus the
  // broadcast focus-changed and launcher-requested lines; the
  // queue is drained on the main loop into the JS handlers, the
  // same pattern as the appd events above.
  runtimeControl_->setMenuEventHandler([this](const std::string& line) {
    std::lock_guard<std::mutex> lk(menuEventMutex_);
    menuEventQueue_.push(line);
  });
  runtimeControl_->start();

  if (!headless_) {
  wayland_->setPointerHandler(
      [this](const std::string& type, double x, double y, uint32_t button,
             bool pressed, const KeyModifiers& modifiers) {
        dispatchPointer(type, x, y, button, pressed, modifiers);
      });
  // Raw multi-touch (nav slice): Fabric apps consume wl_touch as
  // real multi-touch TouchEvents; shell/reconciler decline and
  // the Wayland layer falls back to tap-as-click translation.
  wayland_->setTouchHandler(
      [this](const std::string& type, int id, double x, double y) {
        if (!fabric_)
          return false;
        dispatchTouch(type, id, x, y);
        return true;
      });
  // GF65 scroll fix: wheel/trackpad axis events reach the
  // renderer's scrollAt through the existing dispatchScroll (the
  // same path the headless `scroll` input lines use).
  wayland_->setScrollHandler(
      [this](double x, double y, double dx, double dy) {
        dispatchScroll(x, y, dx, dy);
      });
  wayland_->setKeyHandler(
      [this](uint32_t key, bool pressed, const KeyModifiers& modifiers) {
        dispatchKey(key, pressed, modifiers);
      });
  // File drag (gap unit 15): forward Wayland data-device drag
  // events to the renderer's onDragDrop handler; the return value
  // decides the protocol replies (accept on enter, finish on drop).
  wayland_->setDragHandler(
      [this](const Wayland::DragEvent& ev) { return dispatchDragDrop(ev); });
  // M9: a configure with a new size (resize drag, output mode)
  // re-lays out JS at the new size.
  wayland_->setSizeHandler(
      [this](int w, int h) { dispatchSize(w, h); });
  // Window-focus fix: a configure that flips the maximized or
  // fullscreen flag (frame actions, or the host's unsetFullscreen)
  // updates the window state for the title bar; a keyboard
  // enter/leave updates the active flag the same way; pointer
  // motion while fullscreen updates the top-edge reveal flag.
  wayland_->setWindowStateHandler(
      [this](bool maximized, bool fullscreen, bool active, bool topEdge) {
        windowFullscreen_ = fullscreen;
        windowActive_ = active;
        windowTopEdge_ = topEdge;
        // Gap unit 18: losing keyboard focus clears the text-input
        // flag — a background window's field must never keep the
        // foreground window's Ctrl+arrows from snapping. A no-op
        // when the flag is already clear (dedup in
        // setTextInputActive).
        if (!active)
          setTextInputActive(false);
        if (maximized)
          setWindowState("maximized");
        else
          setWindowState("normal");
        emitWindowStateEvent();
      });
  }

  try {
    runtime_ = facebook::hermes::makeHermesRuntime();
  } catch (const std::exception& e) {
    logLine("HOST Hermes runtime creation failed: %s", e.what());
    return failOpenLock(1, "hermes runtime creation failed");
  }
  if (lockMode_)
    logLine("HOST LOCK STAGE hermes-created");
  jsi::Runtime& rt = *runtime_;
  installSevyn(rt);
  installTimers(rt);

  // B1b (Fabric dispatch): a fabric-marked bundle runs the Fabric
  // runtime (bootstrap + TextLayoutManager + bundle dispatch); a
  // reconciler bundle (the default — including the shell, which has
  // no manifest) runs the v2 reconciler exactly as today. The
  // bootstrap installs UIManagerBinding + RuntimeSchedulerBinding
  // into the runtime and registers the single root surface, so it
  // must happen before the bundle is evaluated. The surface itself
  // starts AFTER the bundle evaluates: starting it invokes the
  // bundle's runApplication (AppRegistryBinding::startSurface reads
  // the RN$AppRegistry global, installed only by the bundle), and
  // starting it first aborts inside Meta's noexcept functions. A null
  // createFabricRuntime means this host was built without libfabric.a
  // (an inline image build) — a fabric bundle fails loudly there
  // instead of silently running as reconciler.
  if (isApp && readRenderer() == "fabric") {
#ifdef SEVYN_HAVE_FABRIC
    // Force the linker to extract sevyn-fabric.cc.o from libfabric.a:
    // a weak reference alone never triggers archive extraction.
    sevyn::fabric::fabricLinkAnchor();
#endif
    if (!sevyn::fabric::createFabricRuntime) {
      logLine("HOST fabric bundle requested but this host was built "
              "without libfabric.a (fabric runtime not linked)");
      return failOpenLock(1, "fabric runtime not linked");
    }
    // PWA bundles clone Browser's app.hbc under a pwa-<host>-<hash>
    // id, but the bundle registers its root as "browser" — starting
    // the surface under the pwa id asks RN for an unregistered
    // component, so nothing mounts and the watchdog fires (GF65
    // 03bef5ec: YouTube PWA installs, never paints). Map pwa-* to
    // the registered name so already-installed PWAs heal with no
    // reinstall; identity (Sevyn.appId, stores, permissions) stays
    // the pwa id everywhere else.
    const std::string moduleName =
        appId_.rfind("pwa-", 0) == 0 ? "browser" : appId_;
    if (moduleName != appId_)
      logLine("HOST pwa moduleName %s -> browser", appId_.c_str());
    try {
      fabric_ =
          sevyn::fabric::createFabricRuntime(rt, width_, height_, moduleName);
    } catch (const std::exception& e) {
      logLine("HOST Fabric bootstrap failed: %s", e.what());
      return failOpenLock(1, "fabric bootstrap failed");
    }
    // B1c: the mount presents through the host's present path
    // (doPresent — the same path the reconciler's Sevyn.present
    // uses), so a Fabric commit lands on the surface / in the
    // headless ops dump exactly like a reconciler commit.
    fabric_->setPresentCallback(
        [this](const std::vector<DrawOp>& ops, uint32_t bg) { doPresent(ops, bg); });
    // Gap unit 18: the Fabric runtime reports text-input focus
    // through the same helper the reconciler's hostFn uses, so a
    // Fabric app's focused field (Tokrah, Messages) keeps
    // Ctrl+arrows word-jumping instead of snapping the window.
    fabric_->setTextInputActiveCallback(
        [this](bool active) { setTextInputActive(active); });
    // Fabric TextInput clipboard: the same Wayland selection /
    // headless string as Sevyn.clipboardRead/Write, so copy/paste
    // round-trips across Fabric, legacy, Browser and other apps.
    fabric_->setClipboardCallbacks(
        [this]() {
          return wayland_ ? wayland_->clipboardText() : headlessClipboard_;
        },
        [this](const std::string& text) {
          if (wayland_)
            return wayland_->setClipboardText(text);
          headlessClipboard_ = text;
          return true;
        });
    // Right-click TextInput menu via the Genesis inline popup;
    // picks route back through Fabric before JS onMenuPick.
    fabric_->setTextMenuCallback(
        [this](int x, int y,
               const std::vector<sevyn::fabric::FabricRuntime::TextMenuItem>&
                   items) {
          if (!runtimeControl_)
            return false;
          std::vector<MenuItem> menuItems;
          for (const auto& item : items) {
            MenuItem mi;
            mi.id = item.id;
            mi.label = item.label;
            mi.disabled = item.disabled;
            menuItems.push_back(std::move(mi));
          }
          std::string error;
          if (!runtimeControl_->menuOpenInline(
                  menuItemsJson(menuItems), x, y, error)) {
            logLine("MENU text-input inline failed: %s", error.c_str());
            return false;
          }
          return true;
        });
    // Bundled fonts for the Fabric measurement painter (the Wayland
    // painters loaded the same dir above, or — headless — there are
    // no Wayland painters and this is the only load). Before the
    // bundle evaluates, so the first measure already resolves icon
    // families.
    fabric_->loadBundledFonts(bundleDir());
  }

  // Load the bundle (Hermes bytecode). A throwing bundle fails here
  // with exit 1: for an app that is the sandbox working — appd reaps
  // it as APP CRASHED and the shell keeps running. For the lock
  // client the same failure must fail open (release the lock):
  // the session is already locked, and exiting without
  // unlock_and_destroy leaves a black screen only a reboot
  // escapes.
  if (lockMode_)
    logLine("HOST LOCK STAGE bundle-load");
  std::ifstream in(bundle_, std::ios::binary);
  if (!in) {
    logLine("HOST cannot open bundle %s", bundle_.c_str());
    return failOpenLock(1, "cannot open lock bundle");
  }
  std::stringstream ss;
  ss << in.rdbuf();
  std::string bytes = ss.str();
  logLine("HOST loading bundle %s (%zu bytes)", bundle_.c_str(),
          bytes.size());
  try {
    auto buf = std::make_shared<jsi::StringBuffer>(bytes);
    auto prepared = rt.prepareJavaScript(buf, bundle_);
    rt.evaluatePreparedJavaScript(prepared);
    rt.drainMicrotasks();
  } catch (const jsi::JSError& e) {
    logLine("HOST bundle failed: %s", e.getMessage().c_str());
    logLine("HOST bundle stack: %s", e.getStack().c_str());
    return failOpenLock(1, "lock bundle failed");
  }

  // Re-install the WebSocket global: the bundle's react-native
  // InitializeCore (setUpXHR) replaces global.WebSocket with RN's
  // own WebSocket class via polyfillGlobal — and RN's class needs
  // the native WebSocketModule TurboModule, which SevynOS does not
  // provide (no __turboModuleProxy), so `new WebSocket` would throw
  // instead of reaching the host client. Re-installing here restores
  // the host constructor before the app runs. Nothing accesses
  // WebSocket during bundle eval (setUpXHR only defines the lazy
  // getter), so the re-install lands before any app code reads it.
  if (lockMode_)
    logLine("HOST LOCK STAGE bundle-evaluated");
  installWebSocketApi(rt);

  // Fabric surface start: after the bundle evaluates, so the
  // RN$AppRegistry global exists. This invokes the bundle's
  // runApplication (the native side owns it — the bundle entry only
  // registers the component). A failure here is catchable: the
  // pre-check in FabricRuntime::startSurface throws before entering
  // Meta's noexcept functions.
  if (isApp && readRenderer() == "fabric" && fabric_) {
    try {
      fabric_->startSurface(rt);
    } catch (const std::exception& e) {
      logLine("HOST Fabric surface start failed: %s", e.what());
      return failOpenLock(1, "fabric surface start failed");
    }
    logLine("HOST fabric runtime started (SEVYN_FABRIC_BOOTSTRAP) %s", appId_.c_str());
  }

  if (lockMode_)
    logLine("HOST lock running (SEVYNOS_LOCK_READY)");
  else if (isApp)
    logLine("HOST app running (SEVYNOS_M3_APP_READY) %s", appId_.c_str());
  else
    logLine("HOST shell running (SEVYNOS_M2_READY)");

  if (headless_) {
    // Headless main loop: no compositor to drive us. Timers, status
    // and app-event updates drain each tick; input arrives from the
    // timed event file. With --headless-seconds the run ends on
    // schedule (exit 0); without it the host runs until killed or the
    // bundle closes itself via Sevyn.closeApp().
    headlessStartMs_ = nowMs();
    loadHeadlessInput();
    // Heartbeat every 5 s: proves the loop is alive even when the app
    // logs nothing. If it stops, the loop is blocked inside a JS call
    // (a spinning microtask/timer) or the process is dead — the two
    // failure modes the navigate flake kept conflating.
    long long lastBeatMs = 0;
    while (true) {
      if (exitRequested_.load()) {
        logLine("HOST %s exiting (close requested)",
                isApp ? "app" : "shell");
        stopOwnedMediaOnExit();
        return 0;
      }
      if (headlessSeconds_ > 0 &&
          nowMs() - headlessStartMs_ >= (long long)headlessSeconds_ * 1000) {
        logLine("HOST headless run complete (%d seconds, %lld presents)",
                headlessSeconds_, headlessPresents_);
        stopOwnedMediaOnExit();
        return 0;
      }
      // A throwing microtask (e.g. an unhandled promise rejection
      // from a navigation) must not kill the host: drainMicrotasks
      // propagates it, and an uncaught JSError aborts the process
      // with no log. Log it and keep the loop alive instead — the
      // app stays up and the next input event can still land.
      // Isolated phases: a throw in timers/microtasks must not
      // starve the animated present (black window) or the queues
      // behind it, tick after tick. Each phase logs and the loop
      // continues with the next.
      try {
        fireDueHeadlessInput();
        fireDueTimers(rt);
        rt.drainMicrotasks();
        if (fabric_)
          fabric_->drainExecutorQueue(rt);
        induceFabricBeat();
      } catch (const jsi::JSError& e) {
        logLine("HOST headless tick failed: %s", e.getMessage().c_str());
        logLine("HOST headless tick stack: %s", e.getStack().c_str());
      }
      try {
        drainAnimationFrames();
      } catch (const jsi::JSError& e) {
        logLine("HOST headless animation drain failed: %s",
                e.getMessage().c_str());
      }
      try {
        tickFabricMaps();
        drainStatusQueue();
        drainAppEventQueue();
        drainMenuEventQueue();
        drainExecCompletions(rt);
        drainCommsEvents(rt);
        drainGamepadEvents(rt);
        drainWsEvents(rt);
        if (fabric_)
          fabric_->drainExecutorQueue(rt);
      } catch (const jsi::JSError& e) {
        logLine("HOST headless tick failed: %s", e.getMessage().c_str());
        logLine("HOST headless tick stack: %s", e.getStack().c_str());
      }
      long long elapsed = nowMs() - headlessStartMs_;
      if (elapsed - lastBeatMs >= 5000) {
        lastBeatMs = elapsed;
        logLine("HOST headless beat %llds (%lld presents)", elapsed / 1000,
                headlessPresents_);
      }
      // Animation pacing (header-lag fix): while a native animation
      // runs, sleep only to its next 60Hz frame deadline — a flat
      // 16ms stacked on the tick's work halves the frame rate.
      int animTimeout = fabric_ ? fabric_->animationFrameTimeoutMs() : -1;
      std::this_thread::sleep_for(
          std::chrono::milliseconds(animTimeout >= 0 ? animTimeout : 16));
    }
    return 0;
  }

  // Main loop: Wayland events drive JS; status + app-event updates
  // drain each tick. A close request (window X or Sevyn.closeApp())
  // exits cleanly with code 0.
  mainLoopStartMs_ = (long long)nowMs();
  if (isApp && !lockMode_ && !overlayMode_ && slot_.empty()) {
    // Detached: logs even while the main loop is blocked inside
    // a JS tick (sync cli.exec startup reads), and flags the
    // loop to paint the native error surface below. Captures
    // only atomics by reference — the host outlives the thread
    // (process exit ends both; the sleep is bounded).
    std::thread([this, fabric = fabric_ != nullptr] {
      std::this_thread::sleep_for(std::chrono::seconds(5));
      if (!firstPresentSeen_.load() && !exitRequested_.load()) {
        logLine("HOST no first present after 5s (black window?) "
                "fabric=%d app=1",
                fabric ? 1 : 0);
        noPresentErrorDue_.store(true);
      }
    }).detach();
  }
  while (true) {
    if (noPresentErrorDue_.load() && !noPresentErrorShown_ &&
        !firstPresentSeen_.load()) {
      // Native error surface instead of silent black: proves the
      // present path, names the failure, and is overwritten by
      // the app's real first present whenever it lands.
      noPresentErrorShown_ = true;
      std::vector<DrawOp> ops;
      DrawOp bg;
      bg.kind = DrawOp::Kind::Rect;
      bg.x = 0;
      bg.y = 0;
      bg.w = (float)width_;
      bg.h = (float)height_;
      bg.color = 0x111827ff;
      ops.push_back(bg);
      DrawOp title;
      title.kind = DrawOp::Kind::Text;
      title.x = 32;
      title.y = 48;
      title.text = appName_.empty() ? "This app is not responding"
                                    : appName_ + " is not responding";
      title.fontSize = 20;
      title.fontBold = true;
      title.color = 0xfafafaff;
      ops.push_back(title);
      DrawOp body;
      body.kind = DrawOp::Kind::Text;
      body.x = 32;
      body.y = 84;
      body.text = "It has not drawn its first frame. Close and "
                  "reopen it; if it stays like this, reinstall "
                  "it from the Store.";
      body.fontSize = 14;
      body.color = 0xd1d5dbff;
      ops.push_back(body);
      wayland_->present(ops, 0x111827ff);
      wayland_->flushPresent();
      logLine("HOST no-first-present error surface presented app=%s",
              appId_.c_str());
    }
    if (exitRequested_.load()) {
      logLine("HOST %s exiting (close requested)",
              lockMode_ ? "lock" : (isApp ? "app" : "shell"));
      // The JS unlock path releases the lock before requesting
      // exit, so an engaged lock here means the client is
      // leaving without unlocking — fail open rather than
      // strand a black locked session.
      if (lockMode_ && wayland_->lockEngaged())
        return failOpenLock(0, "exit requested without unlock");
      stopOwnedMediaOnExit();
      return 0;
    }
    // P3 --die-after-ms (test hook only): a real process death.
    // _exit closes the Wayland connection without
    // unlock_and_destroy, so the session stays locked (the
    // protocol's fail-closed property — the P3 check's case d).
    // logLine writes with raw write(), so the line above is
    // already on the console before _exit.
    if (lockMode_ && lockDieAfterMs_ > 0 &&
        (long long)nowMs() - lockStartMs_ >= lockDieAfterMs_) {
      logLine("HOST lock die-after (test hook): exiting without unlock after %d ms",
              lockDieAfterMs_);
      _exit(1);
    }
    // Animation pacing (header-lag fix): while a native animation
    // runs, poll only to its next 60Hz frame deadline. A flat 16ms
    // poll stacked on the tick's work + the vsync-blocking swap made
    // a ~32ms period — animations at half rate. -1 = no animation,
    // keep the idle 16ms cadence.
    int animTimeout = fabric_ ? fabric_->animationFrameTimeoutMs() : -1;
    if (!wayland_->dispatch(animTimeout >= 0 ? animTimeout : 16)) {
      logLine("HOST Wayland display lost, exiting");
      stopOwnedMediaOnExit();
      return failOpenLock(1, "wayland display lost");
    }
    // M12: the Genesis fps sample window's time bound is evaluated
    // on this tick (see GenesisPresenter::maybeLogFps) — the shell
    // presents on state changes only, so without this an idle
    // desktop never logs a sample.
    wayland_->tickGenesis();
    // Live camera preview: re-present when camd publishes a new
    // frame into the shared-memory framebuffer (no-op without a
    // live-image op in the last present, or without a newer frame).
    wayland_->maybeRepaintLiveImage();
    // Same guard as the headless loop: a throwing microtask must not
    // kill the shell.
    // Isolated phases, same as the headless loop: a throw in
    // timers/microtasks must not starve the animated present
    // (black window) or the queues behind it, tick after tick.
    try {
      fireDueTimers(rt);
      rt.drainMicrotasks();
      if (fabric_)
        fabric_->drainExecutorQueue(rt);
      induceFabricBeat();
    } catch (const jsi::JSError& e) {
      logLine("HOST tick failed: %s", e.getMessage().c_str());
      logLine("HOST tick stack: %s", e.getStack().c_str());
    }
    try {
      drainAnimationFrames();
    } catch (const jsi::JSError& e) {
      logLine("HOST animation drain failed: %s", e.getMessage().c_str());
    }
    try {
      tickFabricMaps();
      drainStatusQueue();
      drainAppEventQueue();
      drainMenuEventQueue();
      drainExecCompletions(rt);
      drainCommsEvents(rt);
      drainGamepadEvents(rt);
      drainWsEvents(rt);
      if (fabric_)
        fabric_->drainExecutorQueue(rt);
    } catch (const jsi::JSError& e) {
      logLine("HOST tick failed: %s", e.getMessage().c_str());
      logLine("HOST tick stack: %s", e.getStack().c_str());
    }
    // Resize-lag fix (Option A): a resize drag records only the
    // latest configure size during dispatch — apply it once here,
    // with the freshest size, before the tick's present. A one-off
    // configure (maximize, output mode change) lands on the next
    // tick, promptly, never behind a timer or a drag stream, so
    // the first new-size commit still repositions the window (M9).
    wayland_->flushPendingResize();
    // Drag-lag fix: Wayland::present() only stashes the latest
    // frame — present it once per tick, here, after every commit
    // source in this tick (dispatch, timers, drains) has run. A
    // burst of commits in one tick therefore costs one
    // vsync-blocking swap instead of one per commit, and the
    // dispatch thread is never stalled inside a swap while new
    // motions queue behind it. The frame callback flushes a
    // pending frame earlier when one is outstanding, so this is
    // the backstop for compositors that stop sending callbacks
    // (Weston) as well as the once-per-tick bound.
    wayland_->flushPresent();
    // Off-screen self-heal: run the armed check (first present
    // / FOCUS remap) once its settle deadline passes — after
    // the tick's present, so the commit it judges has landed.
    maybeWindowSelfHeal();
    // First-present settle replay: re-commit the last frame
    // full-damage once, after the open animation / self-heal
    // move settles (see doPresent). A static app whose only
    // frame was lost during placement recovers here instead of
    // staying black behind the identical-frame damage skip.
    if (presentReplayDueMs_ != 0 &&
        (long long)nowMs() >= presentReplayDueMs_) {
      presentReplayDueMs_ = 0;
      wayland_->replayLastPresent("first-present-settle");
    }
  }
  return 0;
}

} // namespace

// Crash diagnostics (W6 TextInput segfault): a native crash in the host
// leaves only "Segmentation fault (core dumped)" in the CI log and the
// core is discarded, so the faulting site is unknowable from the log.
// Print the signal, the faulting address and a backtrace to stderr,
// then re-raise so the process still dies on the same signal (CI sees
// the same failure mode). Best-effort on a dying process: backtrace +
// backtrace_symbols_fd write straight to the fd. The host links with
// -rdynamic (build-host.sh) so the frames resolve to function names.
namespace {
void crashHandler(int sig, siginfo_t* info, void*) {
  const char* name = "???";
  if (sig == SIGSEGV)
    name = "SIGSEGV";
  else if (sig == SIGABRT)
    name = "SIGABRT";
  else if (sig == SIGBUS)
    name = "SIGBUS";
  else if (sig == SIGFPE)
    name = "SIGFPE";
  else if (sig == SIGILL)
    name = "SIGILL";
  char header[128];
  int len = snprintf(header, sizeof(header), "HOST CRASH %s fault-addr=%p\n",
                     name, info ? info->si_addr : nullptr);
  if (len > 0) {
    // Best-effort: the process is dying; a short/failed write is fine.
    if (write(STDERR_FILENO, header, (size_t)len) < 0) {
    }
  }
  void* frames[64];
  int count = backtrace(frames, 64);
  backtrace_symbols_fd(frames, count, STDERR_FILENO);
  // Die on the same signal (same exit status CI already sees).
  signal(sig, SIG_DFL);
  raise(sig);
}

void installCrashHandlers() {
  struct sigaction sa {};
  sa.sa_sigaction = crashHandler;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = SA_SIGINFO | SA_RESETHAND;
  sigaction(SIGSEGV, &sa, nullptr);
  sigaction(SIGABRT, &sa, nullptr);
  sigaction(SIGBUS, &sa, nullptr);
  sigaction(SIGFPE, &sa, nullptr);
  sigaction(SIGILL, &sa, nullptr);
}
} // namespace

int main(int argc, char** argv) {
  // A peer closing a socket must never kill the shell (or an app):
  // socket writes then fail with EPIPE and the client's retry /
  // reconnect logic handles it. appd and statusd already do this;
  // the host was the one process that did not, and a write to appd
  // during first contact could kill the shell silently (SIGPIPE
  // leaves no kernel log). See v2-m3 CI run 42360955143.
  signal(SIGPIPE, SIG_IGN);
  // Crash diagnostics (see crashHandler above): install before any
  // host work so a native fault prints its address + backtrace.
  installCrashHandlers();
  // M9: logLine writes every line to stderr as well as /dev/console.
  // For the shell host stderr is a regular file (never blocks), but
  // for a detached headless host stderr is /dev/console — a tty
  // whose output drains through the serial to the harness. When the
  // serial backlogs, a blocking stderr write stalls the host: the
  // main loop blocks inside logLine on its first beat/ops line and
  // the run never presents, never logs ops, never completes (the
  // M9 Tokrah headless hang — the loop stopped right after the
  // bundle mounted, with the guest otherwise idle). Make stderr
  // non-blocking: a write that would block is dropped (logging is
  // best-effort) instead of stalling the host. On a regular file
  // O_NONBLOCK is a no-op, so the shell host's /tmp/sevyn-host.log
  // (which init greps for SEVYNOS_M2_READY) is unaffected.
  {
    int flags = fcntl(STDERR_FILENO, F_GETFL, 0);
    if (flags >= 0)
      (void)fcntl(STDERR_FILENO, F_SETFL, flags | O_NONBLOCK);
  }
  std::string bundle = kDefaultBundle;
  bool bundleGiven = false;
  int width = kDefaultWidth, height = kDefaultHeight;
  std::string appId, appName, appColor, appGlyph, permissionsCsv;
  std::string renderer;
  bool headless = false;
  int headlessSeconds = 0;
  std::string headlessOut, headlessInput;
  std::string openFile;
  // P3 lock mode: a short-lived session-lock client (see the usage
  // comment at the top of this file). --die-after-ms arms the test
  // hook only in lock mode; 0 (or an unparseable value) leaves it
  // off. An explicit --bundle wins over the lock default.
  bool lockMode = false;
  int lockDieAfterMs = 0;
  // P9a overlay mode: the AI sidebar client (see the usage comment
  // at the top of this file). An explicit --bundle wins over the
  // overlay default.
  bool overlayMode = false;
  // Slot mode: a shell component (see the usage comment). appd
  // passes --app/--bundle as for any app, plus these two.
  std::string slot;
  std::string dockPosition = "bottom";
  // Window-header opt-out: appd passes it when the manifest
  // declares window.header=false (RN app windows only).
  bool noWindowHeader = false;
  for (int i = 1; i < argc; i++) {
    std::string a = argv[i];
    if (a == "--bundle" && i + 1 < argc) {
      bundle = argv[++i];
      bundleGiven = true;
    } else if (a == "--width" && i + 1 < argc)
      width = atoi(argv[++i]);
    else if (a == "--height" && i + 1 < argc)
      height = atoi(argv[++i]);
    else if (a == "--app" && i + 1 < argc)
      appId = argv[++i];
    else if (a == "--name" && i + 1 < argc)
      appName = argv[++i];
    else if (a == "--color" && i + 1 < argc)
      appColor = argv[++i];
    else if (a == "--glyph" && i + 1 < argc)
      appGlyph = argv[++i];
    else if (a == "--permissions" && i + 1 < argc)
      permissionsCsv = argv[++i];
    else if (a == "--renderer" && i + 1 < argc)
      renderer = argv[++i];
    else if (a == "--headless")
      headless = true;
    else if (a == "--headless-seconds" && i + 1 < argc)
      headlessSeconds = atoi(argv[++i]);
    else if (a == "--headless-out" && i + 1 < argc)
      headlessOut = argv[++i];
    else if (a == "--headless-input" && i + 1 < argc)
      headlessInput = argv[++i];
    else if (a == "--open" && i + 1 < argc)
      openFile = argv[++i];
    else if (a == "--lock")
      lockMode = true;
    else if (a == "--overlay")
      overlayMode = true;
    else if (a == "--slot" && i + 1 < argc)
      slot = argv[++i];
    else if (a == "--dock-position" && i + 1 < argc)
      dockPosition = argv[++i];
    else if (a == "--no-window-header")
      noWindowHeader = true;
    else if (a == "--die-after-ms" && i + 1 < argc)
      lockDieAfterMs = atoi(argv[++i]);
    else if (a == "--help" || a == "-h") {
      fprintf(stderr,
              "usage: sevyn-rn-host [--bundle <path>] [--width <px>] "
              "[--height <px>] [--app <id>] [--name <name>] "
              "[--color <#rrggbb>] [--glyph <letter>] "
              "[--permissions <csv>] [--renderer <reconciler|fabric>] "
              "[--headless] "
              "[--headless-seconds <n>] [--headless-out <path>] "
              "[--headless-input <path>] [--open <path>] [--lock [--die-after-ms <n>]] [--overlay] "
              "[--slot <dock|top-bar|launcher|control-center|notification-center|desktop-widget> "
              "[--dock-position <bottom|left|right>]] "
              "[--no-window-header]\n");
      return 0;
    }
  }
  // Slot validation, before any surface or pid file: an unknown
  // slot/position (the lock slot included — never replaceable)
  // or a slot combined with the lock/overlay clients is a
  // launch error, exit 2, never a guessed surface. The Wayland
  // constructor re-checks the same rules.
  if (!slot.empty() || dockPosition != "bottom") {
    const bool slotOk =
        slot == "dock" || slot == "top-bar" || slot == "launcher" ||
        slot == "control-center" || slot == "notification-center" ||
        slot == "desktop-widget";
    const bool positionOk = dockPosition == "bottom" ||
                            dockPosition == "left" ||
                            dockPosition == "right";
    if (!slotOk || !positionOk || lockMode || overlayMode) {
      fprintf(stderr,
              "sevyn-rn-host: invalid --slot '%s' / --dock-position "
              "'%s'%s\n",
              slot.c_str(), dockPosition.c_str(),
              (lockMode || overlayMode)
                  ? " (--slot cannot combine with --lock/--overlay)"
                  : "");
      return 2;
    }
    sevyn::logLine("HOST slot %s position=%s", slot.c_str(),
                   dockPosition.c_str());
  }
  // Window-header opt-out validation, before any surface: only
  // an app window has a compositor header to opt out of. The
  // shell (no --app), lock, overlay, and slot surfaces are
  // layer/lock surfaces — combining the flag with them is a
  // launch error, exit 2, never a silently ignored flag.
  if (noWindowHeader) {
    if (appId.empty() || lockMode || overlayMode || !slot.empty()) {
      fprintf(stderr,
              "sevyn-rn-host: --no-window-header requires an app "
              "window (--app) and cannot combine with "
              "--lock/--overlay/--slot\n");
      return 2;
    }
    sevyn::logLine("HOST no-window-header app=%s", appId.c_str());
  }
  if (lockMode && !bundleGiven)
    bundle = kLockBundle;
  if (overlayMode && !bundleGiven)
    bundle = kOverlayBundle;
  if (lockDieAfterMs < 0)
    lockDieAfterMs = 0;
  std::set<std::string> permissions;
  size_t start = 0;
  while (start < permissionsCsv.size()) {
    size_t comma = permissionsCsv.find(',', start);
    if (comma == std::string::npos) {
      permissions.insert(permissionsCsv.substr(start));
      break;
    }
    permissions.insert(permissionsCsv.substr(start, comma - start));
    start = comma + 1;
  }
  // Shell mode (no --app) writes its pid file so `sevyn shell
  // kill|status` can find it. App hosts do not: their lifecycle is
  // appd's job. A stale file (dead pid) counts as not running — the
  // CLI checks liveness, not just the file. The lock client never
  // writes it either: it would clobber the live shell's pid while
  // the shell runs behind the lock, and `sevyn shell kill` would
  // then kill the lock client instead of the shell. The overlay
  // client never writes it either, for the same reason (it runs
  // alongside the shell for the whole session). A slot component
  // never writes it either: appd launches it with --app, and a
  // manual --slot launch without one must not clobber the
  // shell's pid file.
  if (appId.empty() && !lockMode && !overlayMode && slot.empty()) {
    std::ofstream pidFile("/run/sevyn-shell.pid");
    if (pidFile)
      pidFile << getpid() << "\n";
  }
  int exitCode;
  bool reload;
  {
    RnHost host(width, height, bundle, appId, appName, appColor, appGlyph,
                permissions, headless, headlessSeconds, headlessOut,
                headlessInput, openFile, renderer, lockMode, lockDieAfterMs,
                overlayMode, slot, dockPosition, noWindowHeader);
    exitCode = host.run();
    reload = host.reloadRequested();
  }
  if (reload) {
    // DevSettings.reload: same argv, fresh process image. The host
    // object is destroyed first (Wayland/runtime teardown done).
    sevyn::logLine("HOST reloading (DevSettings.reload) %s", appId.c_str());
    execv("/proc/self/exe", argv);
    sevyn::logLine("HOST reload exec failed: %s", strerror(errno));
    return 1;
  }
  return exitCode;
}
