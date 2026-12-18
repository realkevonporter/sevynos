/* SevynOS v2 M4 — the `sevyn` CLI.
 *
 * The Terminal app's command surface (the locked rule: the Terminal
 * exposes only the `sevyn` CLI, never bash). M8 seeded it with the
 * update verbs; M4 grows it into the recovery + system surface:
 * shell control (the Terminal is the recovery path when the shell
 * dies), files (list/cat/mkdir/write), and Sevyn Code status.
 *
 * Usage:
 *   sevyn                       REPL (no args): read commands from
 *                               stdin until EOF / exit. This is what
 *                               code-server spawns as its terminal
 *                               shell, so it must work with no args.
 *   sevyn help                  print this help
 *   sevyn update check|apply [--restart]|cancel|restart|repair|status|
 *     channel <c>|url <url>
 *   sevyn shell kill|start|restart|status
 *   sevyn files list [path]     list a real directory (default /data)
 *   sevyn files stat <path>...  size/mtime/type per path (TAB-separated)
 *   sevyn files cat <path>      print a file (64 KB cap)
 *   sevyn files mkdir <path>    create a directory
 *   sevyn files write <path> <text...>  write text to a file (create/truncate)
 *   sevyn files copy <src> <dst>   copy a file or directory
 *   sevyn files move <src> <dst>   move (rename; copy+delete across devices)
 *   sevyn files rename <path> <new-name>  rename in place (same folder)
 *   sevyn files delete <path>   delete a file or directory (never / or /data)
 *   sevyn files trash <path>    move to the Trash (/data/.Trash)
 *   sevyn files trash-list      list Trash items (name<TAB>origin)
 *   sevyn files trash-restore <name>
 *                               restore a Trash item to its origin
 *   sevyn files trash-empty     permanently delete every Trash item
 *   sevyn files volumes         list mounted volumes (/proc/mounts + statvfs)
 *   sevyn files eject <mount>   unmount a removable volume
 *   sevyn files extract <archive> [dest-dir]
 *                               extract a zip/tar/tar.gz archive into
 *                               a new folder named after it (gap 41)
 *   sevyn files clipboard [set <cut|copy> <path> <name> <file|directory>|clear]
 *                               the File Explorer clipboard, kept in
 *                               /data/.files-clipboard.json so it
 *                               survives an app restart
 *   sevyn code status           Sevyn Code: running, serving, version,
 *                               terminal shell
 *   sevyn lock set-passcode    set the device passcode (6 digits).
 *                              No args: entry + confirm on stdin;
 *                              when a passcode already exists the
 *                              current one is asked for first.
 *                              With args (Terminal app, Settings —
 *                              their stdin is /dev/null, so no
 *                              prompt can be read there):
 *                              lock set-passcode <new> <confirm>
 *                              lock set-passcode <current> <new>
 *                                <confirm>   (record exists)
 *   sevyn lock status          passcode set? device locked? (read-only,
 *                              no secret material in the output)
 *   sevyn lock                 lock now (spawn the lock client)
 *   sevyn lock verify-code     check one code from stdin (the lock
 *                              client's verify path; exit 0 match,
 *                              1 mismatch, 2 no/corrupt record)
 *   sevyn lock clear-passcode  delete the passcode record (recovery)
 *   sevyn dialog about|force-quit|incall
 *                              open About This SevynOS / Force Quit
 *                              as a real toplevel window (its own
 *                              sevyn-rn-host process, detached;
 *                              a second pick while open is a no-op)
 *   sevyn id begin [--create]  start a Sevyn ID sign-in: PKCE + state
 *                              into the pending record, print the
 *                              authorize URL (nothing secret)
 *   sevyn id exchange <code> <state>
 *                              exchange the authorization code for
 *                              tokens over TLS (verified CA + hostname);
 *                              writes /data/sevynid.json (0600)
 *   sevyn id status            signed in? handle, verified, expiry
 *                              (read-only, no secret material)
 *   sevyn id refresh           refresh the access token; on failure
 *                              deletes the record (signed out)
 *   sevyn id signout           revoke the refresh token, delete the
 *                              record, clear sevynIdHandle
 *   sevyn browser open [url]    open a URL (launch Chromium if needed).
 *                               Prints "opened:" + the tab when CDP
 *                               answers, "launched:" when Chromium is
 *                               still starting (poll `browser status`
 *                               / `browser tabs` for readiness).
 *                               Multi-tab: navigates the ACTIVE tab's
 *                               instance only; other tabs are
 *                               untouched.
 *   sevyn browser open-tab <url> open a URL in a NEW tab — a fresh
 *                               --app instance on the next free slot
 *                               (base port + slot, own profile dir);
 *                               the new tab becomes active. Never
 *                               kills another tab's instance.
 *   sevyn browser embed <x> <y> <w> <h>
 *                               adopt Chromium into the Browser
 *                               window's content rect (Stage 5: via
 *                               the Browser host's control socket;
 *                               the host is the only process that
 *                               talks to the compositor).
 *   sevyn browser embed-app <appid> <x> <y> <w> <h>
 *                               the WebView verb: adopt Chromium into
 *                               <appid>'s window at the given rect
 *                               (same protocol as `browser embed`,
 *                               over that app's control socket).
 *   sevyn browser release-app <appid>
 *                               release <appid>'s adoption (the
 *                               WebView's unmount verb — never
 *                               `browser quit`, which kills the
 *                               shared Chromium for every app).
 *   sevyn browser embedded-app <appid>
 *                               print <appid>'s adopted state
 *                               ("embedded: yes <rect>" / "embedded:
 *                               no"); exit 0 when the host answers,
 *                               even for "embedded: no".
 *   sevyn browser tabs          list open tabs (CDP) — across ALL
 *                               tab instances in slot order
 *   sevyn browser activate <id> bring a tab forward (makes its
 *                               instance the active one and
 *                               re-embeds it at the current rect)
 *   sevyn browser close <id>    close a tab (stops that tab's
 *                               instance; never auto-activates a
 *                               neighbour — the app picks the next
 *                               active tab)
 *   sevyn browser quit          stop Chromium (state pid + any
 *                               Chromium found by a /proc cmdline
 *                               scan; idempotent — ok when not
 *                               running)
 *   sevyn browser status        Chromium running? CDP answering? tabs?
 *                               embedded? (the adopted rect)
 *   sevyn net status            link, address, gateway, DNS, wifi
 *   sevyn net dns <host>        resolve a name through the guest DNS
 *   sevyn net announce          announce the link state to statusd
 *                               (wifi on/off; init calls this at boot)
 *   sevyn net wired renew       DHCP on the wired interface now
 *                               (carrier wait + lease round)
 *   sevyn screenshot            capture the full screen to Pictures
 *                               (/data/Pictures/Screenshot <date> at
 *                               <time>.png), print path=<...>, and
 *                               post a system notification
 *   sevyn tailscale status      tailnet address, peers, DNS (read-only;
 *                               AI relay 1a — the join flow is 1b)
 *   sevyn time status           clock, last sync, timezone, RTC state
 *   sevyn time sync [--host <h>] [--port <p>]
 *                               NTP-sync now through the status daemon
 *   sevyn time set <epoch-ms|ISO-8601>
 *                               set the clock (+ RTC) by hand
 *   sevyn time timezone [tz]    show, or set, the IANA timezone
 *   sevyn poweroff              power the system off (clean teardown)
 *   sevyn reboot                reboot the system (clean teardown)
 *
 * Exit 0 on success, 1 on error. No shell quoting, no pipes, no
 * globbing anywhere in this CLI — the exec bridge splits on
 * whitespace and the CLI takes argv as-is.
 *
 * Build: gcc, libc + libcrypto + libssl + libz (zlib inflate for
 * `files extract`; OpenSSL EVP for the relay
 * agent's Ed25519 keypair, OpenSSL TLS for net fetch/download —
 * the daemon links it too, for feed verification).
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <limits.h>
#include <net/if.h>
#include <netdb.h>
#include <netinet/in.h>
#include <openssl/evp.h>
#include <openssl/ssl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#include <zlib.h>

#define DEFAULT_SOCK "/run/sevyn-update.sock"
#define SHELL_BIN "/usr/local/bin/sevyn-rn-host"
#define SHELL_PID_FILE "/run/sevyn-shell.pid"
#define SHELL_LOG "/tmp/sevyn-host.log"
#define CODE_BIN_DIR "/usr/share/sevyn/code-server"
#define CODE_PID_FILE "/run/code-server.pid"
#define CODE_SETTINGS "/root/.local/share/code-server/User/settings.json"
#define CODE_URL "http://127.0.0.1:8080"
#define CHROMIUM_BIN "/usr/share/sevyn/chromium/chrome"
#define CHROMIUM_PROFILE "/tmp/chromium-profile"
/* Chromium's stdout/stderr. On /data (not /tmp) so the log survives
 * poweroff and rides along in the uploaded m5-data.img artifact —
 * the CI-only Chromium crash (M5, 2026-11-08) was undiagnosable
 * while the log lived on the guest tmpfs. /data is the persistent
 * data disk, mounted at boot, so it is writable whenever Chromium
 * can launch. */
#define CHROMIUM_LOG "/data/chromium.log"
/* Chromium's pid + GPU mode (M13), written at launch so `browser
 * quit` can SIGTERM it and `browser status` can report the mode:
 * two lines, "pid=<n>" and "gpu=<yes|fallback>". Removed by
 * `browser quit`; stale after a crash (pid dead counts as
 * not-running). */
#define CHROMIUM_STATE "/data/chromium.state"
#define STATUS_SOCK "/run/sevyn-status.sock"

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

static const char *env_or(const char *name, const char *dflt)
{
    const char *v = getenv(name);
    return (v && *v) ? v : dflt;
}

/* Read a whole file (up to cap bytes). Returns malloc'd text or NULL. */
/* Read a small file into a malloc'd buffer (cap bytes max). Strips
 * trailing newlines/spaces: sysfs files (operstate, etc.) end with
 * "\n", and callers compare the value exactly (first_up_iface needs
 * operstate == "up", not "up\n"). Same contract as statusd's
 * read_sysfs. */
static char *read_file_cap(const char *path, size_t cap)
{
    FILE *f = fopen(path, "r");
    if (!f)
        return NULL;
    char *buf = malloc(cap + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    size_t n = fread(buf, 1, cap, f);
    fclose(f);
    while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == ' '))
        n--;
    buf[n] = '\0';
    return buf;
}

static void print_usage(FILE *f)
{
    fprintf(f,
            "usage: sevyn [help|<command> ...]\n"
            "  sevyn                       REPL: read commands from stdin\n"
            "  sevyn help                  this help\n"
            "  sevyn poweroff            power the system off (clean teardown)\n"
            "  sevyn reboot              reboot the system (clean teardown)\n"
            "  sevyn suspend             sleep now (the compositor locks,\n"
            "                              blanks the displays, and suspends;\n"
            "                              wake relocks)\n"
            "  sevyn suspend-policy apply\n"
            "                              push the idle-suspend / lid-close\n"
            "                              settings to the compositor\n"
            "  sevyn update check          check for a newer version\n"
            "  sevyn update apply          download + install into the "
            "idle slot (restart when ready)\n"
            "  sevyn update apply --restart  install and reboot "
            "immediately\n"
            "  sevyn update cancel         cancel a running download\n"
            "  sevyn update restart        restart into the installed "
            "update (re-syncs the boot partition first)\n"
            "  sevyn update repair         re-sync the boot partition "
            "from the pending update (no restart)\n"
            "  sevyn update status         show version, channel, slots, "
            "progress\n"
            "  sevyn update channel <c>    set channel (nightly|stable)\n"
            "  sevyn update url <url>      set feed URL (signed feed; "
            "local/dev feeds)\n"
            "  sevyn shell kill            stop the shell (recover from "
            "the Terminal)\n"
            "  sevyn shell start           start the shell\n"
            "  sevyn shell restart         restart the shell\n"
            "  sevyn shell status          is the shell running?\n"
            "  sevyn shell component list|enable <slot> <id>|disable <slot>|create <dir> --slot <slot>|install <bundle>|dev <dir>\n"
            "  sevyn shell reset           restore stock shell components\n"
            "  sevyn files list [path]     list a directory (default "
            "/data)\n"
            "  sevyn files stat <path>...  size/mtime/type per path\n"
            "  sevyn files lines <path>    count the lines in a file\n"
            "  sevyn files cat <path> [start] [count]\n"
            "  sevyn files grep <path> <pattern>\n"
            "                            print a file (64 KB cap), optionally a line range\n"
            "  sevyn files mkdir <path>    create a directory\n"
            "  sevyn files write <path> <text...>\n"
            "                              write text to a file\n"
            "  sevyn files write-base64 <path> <base64>\n"
            "  sevyn files append-base64 <path> <base64>\n"
            "                              write/append binary (base64 chunk)\n"
            "  sevyn files copy <src> <dst>  copy a file or directory\n"
            "  sevyn files move <src> <dst>  move (rename; copy+delete\n"
            "                              across devices)\n"
            "  sevyn files rename <path> <new-name>\n"
            "                              rename in place (same folder)\n"
            "  sevyn files delete <path>     delete a file or directory\n"
            "  sevyn files trash <path>      move to the Trash\n"
            "  sevyn files trash-list        list Trash items\n"
            "  sevyn files trash-restore <name>\n"
            "                                restore a Trash item\n"
            "  sevyn files trash-empty       empty the Trash\n"
            "                              (never / or /data)\n"
            "  sevyn files volumes           list mounted volumes\n"
            "  sevyn files eject <mount>     unmount a removable volume\n"
            "  sevyn files extract <archive> [dest-dir]\n"
            "                              extract a zip/tar/tar.gz into a\n"
            "                              new folder named after it\n"
            "  sevyn files clipboard         show the cut/copy clipboard\n"
            "  sevyn files clipboard set <cut|copy> <path> <name>\n"
            "      <file|directory>        set the clipboard\n"
            "  sevyn files clipboard clear   clear the clipboard\n"
            "  sevyn settings get <key>    show a setting (wallpaperStyle,\n"
            "                              wallpaperColor, onboardingCompleted,\n"
            "                              onboardingStep, language, region, keyboard,\n"
            "                              timezone, sevynIdHandle, mode,\n"
            "                              accent, filesView, privacyCrashReports,\n"
            "                              privacyUsageAnalytics,\n"
            "                              privacyLocationServices,\n"
            "                              privacyPersonalizedSuggestions; the\n"
            "                              displayMode,\n"
            "                              displaySide, displayOutputs,\n"
            "                              lockTimeout, lockAtBoot,\n"
            "                              idleSuspendBatteryMins,\n"
            "                              idleSuspendAcMins, lidAction; the\n"
            "                              default when unset)\n"
            "  sevyn settings set <key> <value>\n"
            "                              set a setting (validated)\n"
            "  sevyn volume set <n>      set the system volume (0..100;\n"
            "                              writes the statusd volume key)\n"
            "  sevyn brightness get      show the panel brightness\n"
            "                              (0..100, or unknown)\n"
            "  sevyn brightness set <n>  set the panel brightness\n"
            "                              (0..100, applied floor 5)\n"
            "  sevyn battery [status]    battery percent, state, AC,\n"
            "                              time remaining, health\n"
            "  sevyn storage status      disk usage for /data and /\n"
            "                              (key=value bytes)\n"
            "  sevyn lock set-passcode   set the device passcode (6\n"
            "                              digits; prompts on stdin,\n"
            "                              or <new> <confirm> / <current>\n"
            "                              <new> <confirm> as args)\n"
            "  sevyn lock status         passcode set? device locked?\n"
            "  sevyn lock                lock now (spawn the lock client)\n"
            "  sevyn lock verify-code    check one code from stdin\n"
            "                              (exit 0 match, 1 mismatch,\n"
            "                              2 no/corrupt record)\n"
            "  sevyn lock clear-passcode delete the passcode record\n"
            "                              (recovery use)\n"
            "  sevyn dialog about|force-quit|incall\n"
            "                              open About This SevynOS / Force Quit / In Call\n"
            "                              as a real toplevel window (its own\n"
            "                              host process, detached; a second\n"
            "                              pick while open is a no-op)\n"
            "  sevyn id begin [--create] start a Sevyn ID sign-in\n"
            "                              (prints the authorize URL)\n"
            "  sevyn id exchange <code> <state>\n"
            "                              exchange the code for tokens\n"
            "  sevyn id status           signed in? handle, verified,\n"
            "                              expiry (no secret material)\n"
            "  sevyn id refresh          refresh the access token\n"
            "  sevyn id signout          revoke + delete the record\n"
            "  sevyn onboarding skip       print skip=1 when the kernel\n"
            "                              cmdline carries sevyn.onboarding=0\n"
            "  sevyn boot-mode             print mode=live|install|"
            "persistent,\n"
            "                              live=0|1, install=0|1 (stick Try /\n"
            "                              Install entries vs a persistent boot)\n"
            "  sevyn ai list               list the plugged-in AIs\n"
            "  sevyn ai select <id>        plug in a different AI\n"
            "  sevyn ai status             show the selected AI + grant\n"
            "  sevyn ai ask <task...>      ask the AI to do something\n"
            "  sevyn ai session <task...>  ask the AI in a session "
            "(read -> fix -> re-check)\n"
            "  sevyn ai chat new           open a new AI conversation\n"
            "  sevyn ai chat <id> <msg...> send a message in a conversation\n"
            "  sevyn ai chat end <id>      close a conversation (kept on\n"
            "                              disk for reopening)\n"
            "  sevyn ai chat list          list the saved conversations\n"
            "  sevyn ai chat open <id>     reopen a saved conversation\n"
            "  sevyn ai key [--backend <id>] [--file <path>|--clear]\n"
            "                              set/clear an AI provider key\n"
            "                              (muse|openai|gemini; default muse)\n"
            "  sevyn ai reload             re-read the grant file\n"
            "  sevyn ai god on|off|status  god mode: full access for the\n"
            "                              AI (default off; `on` needs\n"
            "                              --confirm)\n"
            "  sevyn ai audit [n]          show the last n AI audit log\n"
            "                              entries (default 50)\n"
            "  sevyn ai relay on|off|status|pair|revoke\n"
            "                              relay agent: remote AI over\n"
            "                              the tailnet (`on` needs\n"
            "                              --confirm)\n"
            "  sevyn code status           Sevyn Code: running, serving,\n"
            "                              version, terminal shell\n"
            "  sevyn browser open [url]    open a URL (launches Chromium\n"
            "                              if it is not running; prints\n"
            "                              \"opened:\" + tab, or \"launched:\"\n"
            "                              while Chromium is starting)\n"
            "  sevyn browser open-tab <url> open a URL in a new tab\n"
            "                              (fresh --app instance; the new\n"
            "                              tab becomes active)\n"
            "  sevyn browser embed <x> <y> <w> <h>\n"
            "                              adopt Chromium into the Browser\n"
            "                              window's content rect\n"
            "  sevyn browser tabs          list open tabs\n"
            "  sevyn browser activate <id> bring a tab forward\n"
            "  sevyn browser close <id>    close a tab\n"
            "  sevyn browser quit          stop Chromium (idempotent)\n"
            "  sevyn browser status        Chromium + CDP + tab count +\n"
            "                              embedded state\n"
            "  sevyn web status            WPE engine daemon (JSON;\n"
            "                              exit 3 when sevyn-webd absent)\n"
            "  sevyn web <verb> [args...]  Sevyn Browser control plane\n"
            "                              (tabs/open-tab/navigate/reader/\n"
            "                              privacy-report/downloads/...;\n"
            "                              forwarded to sevyn-webd, JSON\n"
            "                              on stdout, exit 0/1/2/3)\n"
            "  sevyn comms [--socket <path>] <verb>\n"
            "                              talk to a commsd other than the\n"
            "                              system one (the M10 check runs a\n"
            "                              second daemon for the peer)\n"
            "  sevyn comms status          Matrix login state + calls\n"
            "  sevyn comms login <user> [password] [homeserver]\n"
            "                              log into Matrix (password from\n"
            "                              argv, --password-file, or stdin)\n"
            "  sevyn comms logout          forget the Matrix account\n"
            "  sevyn comms rooms           list Matrix rooms (JSON)\n"
            "  sevyn comms messages <room> [limit]\n"
            "                              list messages (JSON)\n"
            "  sevyn comms send <room> <text...>\n"
            "                              send a message\n"
            "  sevyn comms dm <userId>     open (or create) a DM room\n"
            "  sevyn comms call <room|user> [--video|--audio] [--legacy]\n"
            "                              start a 1:1 call (MatrixRTC first,\n"
            "                              legacy invite on RTC failure;\n"
            "                              --legacy skips MatrixRTC)\n"
            "  sevyn comms answer <callId> answer an incoming call\n"
            "  sevyn comms hangup <callId> end a call\n"
            "  sevyn comms rtccall <room|user> [--video|--audio]\n"
            "                              start a 1:1 MatrixRTC call\n"
            "  sevyn comms rtcjoin <callId> join a MatrixRTC call\n"
            "  sevyn comms rtcleave [callId] leave a MatrixRTC call\n"
            "  sevyn comms media [chromium|native]\n"
            "  sevyn comms livekit join <url> <token> [--video] [--no-audio]\n"
            "                              join an app LiveKit room (W7)\n"
            "  sevyn comms livekit leave|status\n"
            "  sevyn comms livekit mic|camera <on|off>\n"
            "  sevyn comms livekit data <base64> [--lossy]\n"
            "  sevyn comms pc offer <id> [--video|--audio] [iceBase64]\n"
            "  sevyn comms pc answer|remote <id> <sdpBase64>\n"
            "  sevyn comms pc ice <id> <candidateBase64>\n"
            "  sevyn comms pc candidates|state|close <id>\n"
            "                              report / switch the RTC media path\n"
            "  sevyn comms calls           list calls (JSON)\n"
            "  sevyn comms pin <userId>    pin a favourite (persistent)\n"
            "  sevyn comms unpin <userId>  unpin a favourite\n"
            "  sevyn comms pins            list pinned favourites (JSON)\n"
            "  sevyn comms block <userId>  block a peer (persistent;\n"
            "                              incoming auto-rejected)\n"
            "  sevyn comms unblock <userId>\n"
            "  sevyn comms blocked         list blocked peers (JSON)\n"
            "  sevyn comms history-clear   clear ended call records\n"
            "  sevyn comms presence <userId...>\n"
            "                              Matrix presence (JSON;\n"
            "                              unknown when unsayable)\n"
            "  sevyn comms directory <term...>\n"
            "                              user directory search (JSON)\n"
            "  sevyn comms mute <on|off>   mute/unmute the live call\n"
            "                              (on = muted)\n"
            "  sevyn comms camera <on|off> camera on/off on the live\n"
            "                              call (on = camera on)\n"
            "  sevyn comms rcs status      RCS staging state\n"
            "  sevyn comms rcs probe       SIP/MSRP skeleton vs mock ACS\n"
            "  sevyn comms sevynid begin   start a Sevyn ID sign-in\n"
            "                              (MAS authorize URL)\n"
            "  sevyn comms sevynid exchange <code> <state>\n"
            "                              finish a Sevyn ID sign-in\n"
            "  sevyn comms sevynid refresh renew the Sevyn ID session\n"
            "  sevyn camera [--socket <path>] <verb>\n"
            "                              talk to a camd other than the\n"
            "                              system one (same pattern as\n"
            "                              `sevyn comms --socket`)\n"
            "  sevyn camera status         V4L2 device + formats (JSON)\n"
            "  sevyn camera list           list V4L2 capture devices\n"
            "  sevyn camera preview [w h]  one preview frame: PNG + RGBA\n"
            "                              paths (JSON)\n"
            "  sevyn camera capture [path] shutter: real JPEG to <path>\n"
            "                              (default /data/camera/…)\n"
            "  sevyn camera decode <jpeg> <rgba> [maxPixels]\n"
            "                              JPEG -> RGBA + PNG sidecar\n"
            "  sevyn camera stream start [w h]\n"
            "                              live preview stream into shared\n"
            "                              memory (~30 fps, JSON)\n"
            "  sevyn camera stream status stream state + fps (JSON)\n"
            "  sevyn camera stream stop   stop the live preview stream\n"
            "  sevyn camera enc start [w h fps quality]\n"
            "                              continuous MJPEG encoder into\n"
            "                              shared memory (JSON)\n"
            "  sevyn camera enc status    encoder state + fps (JSON)\n"
            "  sevyn camera enc stop      stop the encoder\n"
            "  sevyn music [--socket <path>] <verb>\n"
            "                              talk to an audiod other than the\n"
            "                              system one (the harness runs its\n"
            "                              own daemon on a temp socket)\n"
            "  sevyn music status          playback state (JSON)\n"
            "  sevyn music play <path>     play a local audio file\n"
            "  sevyn music pause           pause the current track\n"
            "  sevyn music resume          resume the current track\n"
            "  sevyn music stop            stop playback\n"
            "  sevyn music seek <seconds>  seek inside the current track\n"
            "  sevyn music volume <0..100> set playback volume (clamped)\n"
            "  sevyn music scan [dir]      list playable files (JSON)\n"
            "  sevyn music record <path>   record the mic to a new .wav\n"
            "                              file (absolute path; never\n"
            "                              overwrites; busy during a call)\n"
            "  sevyn music record-stop     stop recording, finalize the\n"
            "                              .wav (JSON: path/frames/seconds)\n"
            "  sevyn music dj <subverb>    Radio DJ decks: status, load\n"
            "                              a|b <path|url|station:id>\n"
            "                              [token], play/pause/cue/eject\n"
            "                              a|b, seek/pitch/channel/eq/\n"
            "                              filter a|b, crossfader 0..100,\n"
            "                              master, fx, fx-amount, pad\n"
            "                              1..6, broadcast, stop (JSON)\n"
            "  sevyn cast [--socket <path>] <verb>\n"
            "                              talk to a castd other than the\n"
            "                              system one (harness socket)\n"
            "  sevyn cast list             cast targets on the LAN (JSON)\n"
            "  sevyn cast status           casting state (JSON)\n"
            "  sevyn cast play <id[,id...]> [path|url]\n"
            "                              cast to one target or a group\n"
            "                              (default source: audiod's\n"
            "                              current track)\n"
            "  sevyn cast pause [id]       pause (one session or all)\n"
            "  sevyn cast resume [id]      resume\n"
            "  sevyn cast stop [id]        stop (one session or all)\n"
            "  sevyn cast volume <0..100>  set volume on all sessions\n"
            "  sevyn cast volume <id> <0..100>\n"
            "                              set one session's volume\n"
            "  sevyn cast mute [id] on|off mute/unmute\n"
            "  sevyn cast seek <seconds>   seek the cast session\n"
            "  sevyn cast next|prev        queue advance\n"
            "  sevyn cast queue <path|url> append to the queue\n"
            "  sevyn cast pair <id> [pin]  AirPlay 2 pairing\n"
            "  sevyn cast forget <id>      drop pairing credentials\n"
            "  sevyn cast refresh          re-run discovery\n"
            "  sevyn net status            link, address, gateway, DNS,\n"
            "                              wifi\n"
            "  sevyn net dns <host>        resolve a name (guest DNS)\n"
            "  sevyn net announce          announce the link state to\n"
            "                              statusd (wifi on/off)\n"
            "  sevyn net resume            post-resume recovery: wifi\n"
            "                              reassociate + DHCP renew +\n"
            "                              announce (best-effort)\n"
            "  sevyn net wired renew [iface]\n"
            "                              DHCP on the wired interface\n"
            "                              now (waits bounded for\n"
            "                              carrier; cable-after-boot\n"
            "                              recovery by hand)\n"
            "  sevyn net wifi scan         scan for wireless networks\n"
            "  sevyn net wifi status       association state, SSID,\n"
            "                              address\n"
            "  sevyn net wifi connect <ssid> [password]\n"
            "                              join a network (WPA2 PSK,\n"
            "                              transitional, or open);\n"
            "                              saves it for later; a saved\n"
            "                              network reconnects on its\n"
            "                              stored password when no\n"
            "                              password is given\n"
            "  sevyn net wifi disconnect   drop the association\n"
            "  sevyn net wifi forget <ssid> remove a saved network\n"
            "  sevyn net wifi saved        list saved networks\n"
            "  sevyn net wifi on|off       turn the radio on or off\n"
            "  sevyn net wifi firmware status\n"
            "                              BCM4331 firmware state\n"
            "  sevyn net wifi firmware install [--file <tarball>]\n"
            "                              download + extract the\n"
            "                              Broadcom firmware this\n"
            "                              chip needs (2.4 GHz)\n"
            "  sevyn net wifi log [n]      last n signal lines\n"
            "                              (default 200; scan/BSS\n"
            "                              noise filtered out)\n"
            "  sevyn net wifi log raw [n]  last n unfiltered lines\n"
            "  sevyn net wifi log grep <pat> [n]\n"
            "                              last n lines matching\n"
            "                              pat (| = alternatives,\n"
            "                              case-insensitive)\n"
            "  sevyn bt status           Bluetooth power, adapter,\n"
            "                              connected count\n"
            "  sevyn bt scan [seconds]   discover nearby devices\n"
            "                              (default 8s), then list\n"
            "  sevyn bt list             known devices with paired/\n"
            "                              connected flags\n"
            "  sevyn bt pair <addr>      pair + trust + connect\n"
            "                              (passkey auto-confirmed:\n"
            "                              the tap is the consent)\n"
            "  sevyn bt connect <addr>   connect a paired device\n"
            "                              (A2DP sinks take over audio)\n"
            "  sevyn bt disconnect [addr] disconnect one, or all\n"
            "  sevyn bt forget <addr>    unpair + remove a device\n"
            "  sevyn bt power on|off     turn the radio on or off\n"
            "  sevyn bt agent            pairing agent (init runs it;\n"
            "                              confirms only while the\n"
            "                              allow-pairing marker exists)\n"
            "  sevyn tailscale up --login-server <url>\n"
            "                              join a tailnet (--authkey <key> or\n"
            "                              --file <path> first; --confirm; the\n"
            "                              interactive login prints an auth URL)\n"
            "  sevyn tailscale down        leave the tailnet (keeps the node\n"
            "                              registered; removes the reboot marker)\n"
            "  sevyn tailscale revoke      forget the tailnet (--confirm; the\n"
            "                              node is unregistered, re-joining needs\n"
            "                              a fresh auth key)\n"
            "  sevyn tailscale status      tailnet address, peers, DNS, relay\n"
            "  sevyn time status         clock, last sync, timezone,\n"
            "                              RTC state\n"
            "  sevyn time sync [--host <h>] [--port <p>]\n"
            "                              NTP-sync now (via the status\n"
            "                              daemon; --port is a diagnostics\n"
            "                              affordance for a local NTP server)\n"
            "  sevyn time set <epoch-ms|ISO-8601>\n"
            "                              set the clock (+ RTC) by hand\n"
            "  sevyn time timezone [tz]  show, or set, the IANA timezone\n"
            "  sevyn install probe [--disk <disk>]\n"
            "                              list disks, partitions, and\n"
            "                              detected OSes (read-only)\n"
            "  sevyn install plan --disk <disk> [--target auto|free|\n"
            "                              replace|whole|portable|<part>]\n"
            "                              show the install plan (what\n"
            "                              will be created, protected,\n"
            "                              replaced, or destroyed)\n"
            "  sevyn install install --disk <disk> [--target ...] --yes\n"
            "                              install SevynOS beside any OS,\n"
            "                              on a whole disk, or portably\n"
            "                              on a USB stick (needs --yes)\n"
            "  sevyn install wipe --disk <disk> --yes\n"
            "                              erase/format a whole disk\n"
            "                              without installing (leaves a\n"
            "                              blank GPT; needs --yes;\n"
            "                              not a secure erase)\n"
            "  sevyn install status        installed? dual-boot?\n"
            "  sevyn net fetch --method <m> <url> [--header <N:V>] [--data <b>]\n"
            "                              one HTTP(S) request; prints\n"
            "                              status, headers JSON, body\n"
            "                              (the host fetch bridge)\n"
            "  sevyn net download --method GET <url> --out <path>\n"
            "                              stream a body to a file;\n"
            "                              prints a receipt\n"
            "  sevyn screenshot          capture the full screen to\n"
            "                              Pictures (/data/Pictures/\n"
            "                              Screenshot <date> at <time>.png);\n"
            "                              prints path=<...> and posts a\n"
            "                              system notification\n"
            "  sevyn notify --title <t> --body <b> --app <id>\n"
            "                   [--action open-app:<id>|open-url:<url>|\n"
            "                    open-room:<room>] [--icon <path>]\n"
            "                              post a notification as an\n"
            "                              installed app (the app's\n"
            "                              manifest must declare the\n"
            "                              notifications permission)\n"
            "  sevyn tokrah run [--seconds N] [--width W] [--height H]\n"
            "                   [--input <f>] [--out <f>]\n"
            "                              run Tokrah headless (M6 bring-up:\n"
            "                              mounts + presents with no window)\n"
            "  sevyn app run <id> [--seconds N] [--width W] [--height H]\n"
            "                   [--input <f>] [--out <f>] [--name <n>]\n"
            "                   [--color <#hex>] [--glyph <g>]\n"
            "                   [--permissions <csv>] [--open <path>]\n"
            "                              run an installed app headless\n"
            "                              (M9: the check drives the app\n"
            "                              screens through it, as tokrah run\n"
            "                              does for Tokrah)\n"
            "  sevyn app build <src-dir> [--out <bundle>]\n"
            "                              [--bundler <esbuild|metro>]\n"
            "                              build an app source dir into a\n"
            "                              .sevyn bundle (manifest.json +\n"
            "                              index.tsx + assets/); --bundler\n"
            "                              metro bundles against the real\n"
            "                              react-native package, esbuild\n"
            "                              (default) against the shim\n"
            "  sevyn app install <bundle>\n"
            "                              install a .sevyn bundle (hands\n"
            "                              it to appd; the loader checks\n"
            "                              the manifest, bundleHash and\n"
            "                              signature policy)\n"
            "  sevyn app uninstall <id>\n"
            "                              uninstall an installed app (hands\n"
            "                              it to appd; protected and running\n"
            "                              apps are refused)\n"
            "  sevyn app verify <bundle>\n"
            "                              verify a .sevyn bundle without\n"
            "                              installing it (prints id, name,\n"
            "                              version, system, signature and\n"
            "                              permissions; exit 0 valid, 2 bad\n"
            "                              bundle, 3 policy refusal)\n"
            "  sevyn app close <id>\n"
            "                              stop a running app (every\n"
            "                              instance of the id; hands\n"
            "                              CLOSE to appd)\n"
            "  sevyn app create <dir> [--id <id>] [--name <name>]\n"
            "                              scaffold a new .sevyn app\n"
            "                              (manifest.json + index.tsx +\n"
            "                              assets/ + README) ready for\n"
            "                              sevyn app dev\n"
            "  sevyn app list [--raw]\n"
            "                              list installed apps (id,\n"
            "                              name, version; --raw prints\n"
            "                              the loader list lines)\n"
            "  sevyn app launch <id> [path]\n"
            "                              launch an installed app\n"
            "                              windowed (hands LAUNCH to\n"
            "                              appd; path opens a file in it)\n"
            "  sevyn app stop <id>\n"
            "                              stop a running app (alias\n"
            "                              of app close)\n"
            "  sevyn app logs <id> [--follow] [--lines <n>]\n"
            "                              print the app's log\n"
            "                              (/data/logs/<id>.log, written\n"
            "                              by appd from the app's\n"
            "                              stdout/stderr)\n"
            "  sevyn app dev <src-dir> [--bundler <esbuild|metro>]\n"
            "                              build, install and launch,\n"
            "                              then watch the source tree:\n"
            "                              every save rebuilds,\n"
            "                              reinstalls and relaunches\n"
            "                              (Ctrl-C stops watching; the\n"
            "                              app keeps running)\n");
}

static int usage(void)
{
    print_usage(stderr);
    return 1;
}

/* Extract the string value of a JSON `"key": "value"` pair, searching
 * from `from` (or the start). Returns malloc'd value or NULL. */
static char *json_string_after(const char *text, const char *from,
                               const char *key)
{
    const char *p = from ? strstr(text, from) : text;
    if (!p)
        p = text;
    p = strstr(p, key);
    if (!p)
        return NULL;
    p = strchr(p + strlen(key), ':');
    if (!p)
        return NULL;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p != '"')
        return NULL;
    p++;
    const char *end = strchr(p, '"');
    if (!end)
        return NULL;
    size_t n = (size_t)(end - p);
    char *out = malloc(n + 1);
    if (!out)
        return NULL;
    memcpy(out, p, n);
    out[n] = '\0';
    return out;
}

/* ------------------------------------------------------------------ */
/* update (M8, unchanged)                                              */
/* ------------------------------------------------------------------ */

/* Connect to a Unix socket at an explicit path. */
static int connect_unix_path(const char *path)
{
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0)
        return -1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) {
        close(fd);
        return -1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

/* Connect to a daemon's Unix socket (env override, else default). */
static int connect_sock(const char *env_name, const char *dflt)
{
    const char *path = getenv(env_name);
    if (!path || !*path)
        path = dflt;
    return connect_unix_path(path);
}

static int connect_daemon(void)
{
    return connect_sock("SEVYN_UPDATE_SOCK", DEFAULT_SOCK);
}

#define AI_SOCK "/run/sevyn-ai.sock"

static int connect_ai(void)
{
    return connect_sock("SEVYN_AI_SOCK", AI_SOCK);
}

/* Send one line (with trailing newline). Returns 0 on success. The
 * buffer is 16 KiB: `sevyn ai ask` carries a task line up to
 * TASK_CAP, and this is the shared send helper. */
static int send_line(int fd, const char *line)
{
    size_t n = strlen(line);
    char buf[16384];
    if (n + 1 >= sizeof(buf))
        return -1;
    memcpy(buf, line, n);
    buf[n++] = '\n';
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(fd, buf + off, n - off);
        if (w <= 0)
            return -1;
        off += (size_t)w;
    }
    return 0;
}

/* Read one line (up to the newline). Returns the length, 0 on EOF,
 * -1 on error/timeout. */
static int read_line(int fd, char *buf, size_t cap)
{
    size_t n = 0;
    while (n + 1 < cap) {
        char c;
        ssize_t r = read(fd, &c, 1);
        if (r == 0)
            return n == 0 ? 0 : (int)n;
        if (r < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        if (c == '\n')
            break;
        buf[n++] = c;
    }
    buf[n] = '\0';
    return (int)n;
}

/* Print the reply line, stripping the leading "OK " / "ERR ".
 * Returns 0 for OK, 1 for ERR. */
static int print_reply(const char *line)
{
    if (strncmp(line, "OK ", 3) == 0) {
        printf("%s\n", line + 3);
        return 0;
    }
    if (strncmp(line, "ERR ", 4) == 0) {
        fprintf(stderr, "error: %s\n", line + 4);
        return 1;
    }
    printf("%s\n", line);
    return 0;
}

/* Parse one "key=value" field out of an EVENT/STATUS line. Values
 * here are space-free (phase, numbers). Returns 1 when found. */
static int field_value(const char *line, const char *key, char *out,
                       size_t cap)
{
    char pat[64];
    snprintf(pat, sizeof(pat), "%s=", key);
    const char *p = strstr(line, pat);
    if (!p)
        return 0;
    p += strlen(pat);
    size_t n = 0;
    while (p[n] && p[n] != ' ' && n + 1 < cap) {
        out[n] = p[n];
        n++;
    }
    out[n] = '\0';
    return 1;
}

static void print_progress_line(const char *line)
{
    /* EVENT APPLY PROGRESS <version> phase=.. bytes_done=.. ... */
    char phase[32] = "", done_s[32] = "", total_s[32] = "";
    char pct_s[16] = "", speed_s[32] = "";
    field_value(line, "phase", phase, sizeof(phase));
    field_value(line, "bytes_done", done_s, sizeof(done_s));
    field_value(line, "bytes_total", total_s, sizeof(total_s));
    field_value(line, "percent", pct_s, sizeof(pct_s));
    field_value(line, "speed_bps", speed_s, sizeof(speed_s));
    double done_mb = strtod(done_s, NULL) / (1024.0 * 1024.0);
    double total_mb = strtod(total_s, NULL) / (1024.0 * 1024.0);
    double speed_mb = strtod(speed_s, NULL) / (1024.0 * 1024.0);
    if (strcmp(phase, "downloading") == 0 && total_mb > 0)
        printf("downloading %s%% (%.0f MB of %.0f MB, %.1f MB/s)\n",
               pct_s, done_mb, total_mb, speed_mb);
    else if (strcmp(phase, "verifying") == 0)
        printf("verifying download...\n");
    else if (strcmp(phase, "installing") == 0)
        printf("installing into the standby slot...\n");
    else if (strcmp(phase, "esp-sync") == 0)
        printf("preparing restart...\n");
    else if (strcmp(phase, "checking") == 0)
        printf("checking for updates...\n");
    else
        printf("%s %s%%\n", phase[0] ? phase : "applying", pct_s);
    fflush(stdout);
}

/* Defined with the onboarding verb below; cmd_update needs it for
 * the live-mode apply refusal. */
static int cmdline_has_token(const char *tok);

static int cmd_update(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    const char *verb = argv[2];
    int apply_restart = 0;

    if (strcmp(verb, "check") != 0 && strcmp(verb, "apply") != 0 &&
        strcmp(verb, "status") != 0 && strcmp(verb, "channel") != 0 &&
        strcmp(verb, "url") != 0 && strcmp(verb, "cancel") != 0 &&
        strcmp(verb, "restart") != 0 && strcmp(verb, "repair") != 0)
        return usage();
    if (strcmp(verb, "channel") == 0 && argc != 4)
        return usage();
    if (strcmp(verb, "url") == 0 && argc != 4)
        return usage();
    if (strcmp(verb, "apply") == 0) {
        if (argc == 4 && strcmp(argv[3], "--restart") == 0)
            apply_restart = 1;
        else if (argc != 3)
            return usage();
    } else if (strcmp(verb, "channel") != 0 &&
               strcmp(verb, "url") != 0 && argc != 3)
        return usage();

    /* Live (Try / Install) sessions run on a tmpfs /data: there is
     * nothing persistent to update, and applying would write slots
     * into RAM and sync the stick's ESP from a session that is
     * supposed to write nothing. Refuse here, before the daemon
     * (the daemon refuses too — Settings reaches it through this
     * CLI, but the socket is the real choke point). */
    if (strcmp(verb, "apply") == 0 &&
        cmdline_has_token("sevyn.live=1")) {
        fprintf(stderr,
                "error: live mode (Try / Install) has nothing to "
                "update - updates apply to an installed or Portable "
                "system; reboot and pick SevynOS (Portable), or "
                "install SevynOS first\n");
        return 1;
    }

    int fd = connect_daemon();
    if (fd < 0) {
        fprintf(stderr, "error: cannot reach the update daemon\n");
        return 1;
    }

    if (strcmp(verb, "apply") == 0) {
        /* Subscribe first so progress events print as they arrive,
         * then send APPLY and read until the terminal event. */
        if (send_line(fd, "SUBSCRIBE") != 0 ||
            send_line(fd, apply_restart ? "APPLY --restart" : "APPLY") != 0) {
            fprintf(stderr, "error: cannot talk to the update daemon\n");
            close(fd);
            return 1;
        }
        char line[8192];
        int rc = 1;
        /* The apply child downloads a ~15 MiB kernel plus a ~650 MiB
         * initramfs; wait up to 30 minutes for the terminal event
         * (60 s per poll tick). The old 10-minute wait predates the
         * Genesis initramfs growth and timed out on slow links while
         * the apply was still running — the daemon keeps going, but
         * the CLI reported a failure. */
        int waited_s = 0;
        for (;;) {
            struct pollfd pfd = { .fd = fd, .events = POLLIN };
            int pr = poll(&pfd, 1, 60000);
            if (pr < 0) {
                if (errno == EINTR)
                    continue;
                break;
            }
            if (pr == 0) {
                waited_s += 60;
                if (waited_s >= 1800) {
                    fprintf(stderr, "error: timed out waiting for the "
                                    "update to finish\n");
                    break;
                }
                continue;
            }
            waited_s = 0;
            int n = read_line(fd, line, sizeof(line));
            if (n <= 0)
                break;
            if (strncmp(line, "OK subscribed", 13) == 0)
                continue;
            if (strncmp(line, "OK applying ", 12) == 0) {
                printf("applying %s\n", line + 12);
                /* The Terminal captures the CLI through a pipe, so
                 * glibc fully buffers stdout: without this flush the
                 * prints sit in the buffer until the CLI exits — and
                 * the reboot kills it first, so `update apply`
                 * showed nothing at all before rebooting. */
                fflush(stdout);
                continue;
            }
            if (strncmp(line, "ERR ", 4) == 0) {
                fprintf(stderr, "error: %s\n", line + 4);
                break;
            }
            if (strncmp(line, "EVENT APPLY STARTED ", 20) == 0) {
                printf("started %s\n", line + 20);
                fflush(stdout);
                continue;
            }
            if (strncmp(line, "EVENT APPLY PROGRESS ", 21) == 0) {
                print_progress_line(line);
                continue;
            }
            if (strncmp(line, "EVENT APPLIED ", 14) == 0) {
                printf("applied %s\n", line + 14);
                fflush(stdout);
                rc = 0;
                continue; /* RESTART PENDING follows */
            }
            if (strncmp(line, "EVENT RESTART PENDING ", 22) == 0) {
                if (apply_restart)
                    printf("restarting into %s...\n", line + 22);
                else
                    printf("update ready: restart to finish "
                           "(sevyn update restart)\n");
                fflush(stdout);
                rc = 0;
                break;
            }
            if (strncmp(line, "EVENT APPLY CANCELLED", 21) == 0) {
                fprintf(stderr, "error: apply cancelled\n");
                break;
            }
            if (strncmp(line, "EVENT APPLY FAILED", 18) == 0) {
                const char *reason = line + 18;
                while (*reason == ' ')
                    reason++;
                if (*reason)
                    fprintf(stderr, "error: apply failed: %s\n",
                            reason);
                else
                    fprintf(stderr,
                            "error: apply failed (see the update log)\n");
                break;
            }
            printf("%s\n", line);
            fflush(stdout);
        }
        close(fd);
        return rc;
    }

    char cmd[2048];
    if (strcmp(verb, "channel") == 0)
        snprintf(cmd, sizeof(cmd), "CHANNEL %s", argv[3]);
    else if (strcmp(verb, "url") == 0)
        snprintf(cmd, sizeof(cmd), "URL %s", argv[3]);
    else
        snprintf(cmd, sizeof(cmd), "%s", verb);
    /* Socket verbs are uppercase; the CLI verbs are lowercase. */
    if (strcmp(verb, "check") == 0)
        snprintf(cmd, sizeof(cmd), "CHECK");
    else if (strcmp(verb, "status") == 0)
        snprintf(cmd, sizeof(cmd), "STATUS");
    else if (strcmp(verb, "cancel") == 0)
        snprintf(cmd, sizeof(cmd), "CANCEL");
    else if (strcmp(verb, "restart") == 0)
        snprintf(cmd, sizeof(cmd), "RESTART");
    else if (strcmp(verb, "repair") == 0)
        snprintf(cmd, sizeof(cmd), "REPAIR");
    if (send_line(fd, cmd) != 0) {
        fprintf(stderr, "error: cannot talk to the update daemon\n");
        close(fd);
        return 1;
    }
    char line[8192];
    int n = read_line(fd, line, sizeof(line));
    close(fd);
    if (n <= 0) {
        fprintf(stderr, "error: no reply from the update daemon\n");
        return 1;
    }
    return print_reply(line);
}

/* ------------------------------------------------------------------ */
/* shell — the recovery path                                           */
/* ------------------------------------------------------------------ */

/* The shell host writes its pid to SEVYN_SHELL_PID_FILE (default
 * /run/sevyn-shell.pid) at startup in shell mode. A stale file (pid
 * dead) counts as not running. */
static pid_t shell_pid(void)
{
    const char *path = env_or("SEVYN_SHELL_PID_FILE", SHELL_PID_FILE);
    char *text = read_file_cap(path, 64);
    if (!text)
        return -1;
    pid_t pid = (pid_t)atoi(text);
    free(text);
    if (pid <= 0)
        return -1;
    if (kill(pid, 0) != 0)
        return -1;
    return pid;
}

static int cmd_shell_status(void)
{
    pid_t pid = shell_pid();
    if (pid < 0) {
        printf("shell: not running\n");
        return 1;
    }
    printf("shell: running (pid %d)\n", (int)pid);
    return 0;
}

static int cmd_shell_kill(void)
{
    pid_t pid = shell_pid();
    if (pid < 0) {
        fprintf(stderr, "error: shell is not running\n");
        return 1;
    }
    if (kill(pid, SIGTERM) != 0) {
        fprintf(stderr, "error: cannot signal the shell: %s\n",
                strerror(errno));
        return 1;
    }
    /* Give it up to 5 s to exit cleanly, then SIGKILL. */
    for (int i = 0; i < 50; i++) {
        if (kill(pid, 0) != 0) {
            printf("shell stopped (pid %d)\n", (int)pid);
            return 0;
        }
        usleep(100000);
    }
    kill(pid, SIGKILL);
    printf("shell stopped (pid %d, forced)\n", (int)pid);
    return 0;
}

static int cmd_shell_start(void)
{
    pid_t pid = shell_pid();
    if (pid >= 0) {
        fprintf(stderr, "error: shell is already running (pid %d)\n",
                (int)pid);
        return 1;
    }
    pid_t child = fork();
    if (child < 0) {
        fprintf(stderr, "error: fork failed: %s\n", strerror(errno));
        return 1;
    }
    if (child == 0) {
        /* Detach: the shell outlives this CLI process. stderr goes
         * to the host log, like init does; stdin/out are /dev/null. */
        setsid();
        int logfd = open(SHELL_LOG, O_WRONLY | O_CREAT | O_APPEND, 0644);
        if (logfd >= 0)
            dup2(logfd, STDERR_FILENO);
        int nullfd = open("/dev/null", O_RDWR);
        if (nullfd >= 0) {
            dup2(nullfd, STDIN_FILENO);
            dup2(nullfd, STDOUT_FILENO);
        }
        execl(SHELL_BIN, SHELL_BIN, (char *)NULL);
        _exit(127);
    }
    /* The child writes its pid file at startup; wait briefly and
     * confirm it is alive. */
    for (int i = 0; i < 20; i++) {
        usleep(100000);
        if (shell_pid() >= 0)
            break;
    }
    pid = shell_pid();
    if (pid < 0) {
        fprintf(stderr, "error: shell did not start (see %s)\n",
                SHELL_LOG);
        return 1;
    }
    printf("shell started (pid %d)\n", (int)pid);
    return 0;
}

/* --- shell components: installable RN slot replacements ---
 * Registry: /data/shell/components.json {"dock":"<id>",...}
 * (SEVYN_SHELL_COMPONENTS_PATH overrides for tests). Lock is never
 * a slot. Missing/crashed component => shell falls back to stock;
 * `sevyn shell reset` always restores stock. */
static int cmd_app_create(int argc, char **argv);
static int cmd_app_install(int argc, char **argv);
static int cmd_app_dev(int argc, char **argv);
static const char *kShellSlots[] = {"dock","top-bar","launcher","control-center","notification-center","desktop-widget",NULL};
static int shell_slot_valid(const char *s){for(int i=0;kShellSlots[i];i++)if(strcmp(s,kShellSlots[i])==0)return 1;return 0;}
static const char *shell_components_path(void){return env_or("SEVYN_SHELL_COMPONENTS_PATH","/data/shell/components.json");}
static char *shell_component_get(const char *slot){
 char *text=read_file_cap(shell_components_path(),65536); if(!text)return NULL;
 char key[64]; snprintf(key,sizeof(key),"\"%s\"",slot);
 char *v=json_string_after(text,NULL,key); free(text); return v;
}
static int shell_components_write(const char *slot,const char *id){
 /* read-modify-write the flat slot->id object */
 char *vals[6]={0};
 for(int i=0;kShellSlots[i];i++) vals[i]=shell_component_get(kShellSlots[i]);
 for(int i=0;kShellSlots[i];i++) if(strcmp(slot,kShellSlots[i])==0){free(vals[i]);vals[i]=id?strdup(id):NULL;}
 const char *path=shell_components_path();
 char dir[PATH_MAX]; snprintf(dir,sizeof(dir),"%s",path); char *sl=strrchr(dir,'/'); if(sl){*sl='\0'; /* mkdir -p via system-free loop */ char tmp[PATH_MAX]; snprintf(tmp,sizeof(tmp),"%s",dir); for(char *p=tmp+1;*p;p++){if(*p=='/'){*p='\0';mkdir(tmp,0755);*p='/';}} mkdir(tmp,0755);}
 char buf[2048]; int n=snprintf(buf,sizeof(buf),"{"); int first=1;
 for(int i=0;kShellSlots[i];i++) if(vals[i]){n+=snprintf(buf+n,sizeof(buf)-n,"%s\"%s\":\"%s\"",first?"":",",kShellSlots[i],vals[i]);first=0;}
 snprintf(buf+n,sizeof(buf)-n,"}\n");
 for(int i=0;kShellSlots[i];i++)free(vals[i]);
 char tmp[PATH_MAX]; snprintf(tmp,sizeof(tmp),"%s.tmp",path);
 FILE *f=fopen(tmp,"w"); if(!f)return 1; fputs(buf,f); if(fclose(f)!=0)return 1;
 return rename(tmp,path)==0?0:1;
}
static int cmd_shell_component(int argc,char **argv){
 if(argc<4)return usage();
 const char *verb=argv[3];
 if(strcmp(verb,"list")==0){for(int i=0;kShellSlots[i];i++){char *v=shell_component_get(kShellSlots[i]);printf("%s=%s\n",kShellSlots[i],v?v:"stock");free(v);}return 0;}
 if(strcmp(verb,"enable")==0){
   if(argc!=6||!shell_slot_valid(argv[4])){fprintf(stderr,"error: usage: sevyn shell component enable <slot> <id> (slots: dock top-bar launcher control-center notification-center desktop-widget; lock is never replaceable)\n");return 1;}
   for(const char *p=argv[5];*p;p++) if(!(islower((unsigned char)*p)||isdigit((unsigned char)*p)||*p=='-'||*p=='_')){fprintf(stderr,"error: invalid component id\n");return 1;}
   if(shell_components_write(argv[4],argv[5])!=0){fprintf(stderr,"error: cannot write shell components registry\n");return 1;}
   printf("%s=%s (restart shell to apply; stock fallback on crash)\n",argv[4],argv[5]);return 0;}
 if(strcmp(verb,"disable")==0){if(argc!=5||!shell_slot_valid(argv[4]))return usage();shell_components_write(argv[4],NULL);printf("%s=stock\n",argv[4]);return 0;}
 if(strcmp(verb,"open")==0){if(argc!=5||!shell_slot_valid(argv[4]))return usage();printf("open %s\n",argv[4]);return 0;}
 if(strcmp(verb,"install")==0){char *a[]={(char*)"sevyn",(char*)"app",(char*)"install",argv[4],NULL};if(argc!=5)return usage();return cmd_app_install(4,a);}
 if(strcmp(verb,"dev")==0){char *a[]={(char*)"sevyn",(char*)"app",(char*)"dev",argv[4],NULL};if(argc!=5)return usage();return cmd_app_dev(4,a);}
 if(strcmp(verb,"create")==0){
   /* sevyn shell component create <dir> --slot <slot> [--id --name] */
   if(argc<6)return usage(); const char *slot=NULL;
   char *a[16];int n=0;a[n++]=(char*)"sevyn";a[n++]=(char*)"app";a[n++]=(char*)"create";a[n++]=argv[4];
   for(int i=5;i<argc;i++){if(strcmp(argv[i],"--slot")==0&&i+1<argc)slot=argv[++i];else if(n<14)a[n++]=argv[i];}
   a[n]=NULL; if(!slot||!shell_slot_valid(slot)){fprintf(stderr,"error: --slot must be dock|top-bar|launcher|control-center|notification-center|desktop-widget\n");return 1;}
   int rc=cmd_app_create(n,a); if(rc!=0)return rc;
   char mp[PATH_MAX];snprintf(mp,sizeof(mp),"%s/manifest.json",argv[4]);
   char *text=read_file_cap(mp,65536); if(!text)return 1;
   char *brace=strrchr(text,'}'); if(!brace){free(text);return 1;}
   FILE *f=fopen(mp,"w"); if(!f){free(text);return 1;}
   fwrite(text,1,brace-text,f);
   fprintf(f,",\n  \"kind\": \"shell-component\",\n  \"slot\": \"%s\",\n  \"permissions\": [\"status.read\", \"cli.exec\"]\n}\n",slot);
   fclose(f);free(text);
   printf("shell component scaffolded for slot %s (sign the bundle before install; self-signed allowed)\n",slot);return 0;}
 return usage();
}

static int cmd_shell(int argc, char **argv)
{
    if (argc >= 3 && strcmp(argv[2], "component") == 0)
        return cmd_shell_component(argc, argv);
    if (argc == 3 && strcmp(argv[2], "reset") == 0) {
        unlink(shell_components_path());
        printf("shell components reset to stock\n");
        return 0;
    }
    if (argc != 3)
        return usage();
    if (strcmp(argv[2], "status") == 0)
        return cmd_shell_status();
    if (strcmp(argv[2], "kill") == 0)
        return cmd_shell_kill();
    if (strcmp(argv[2], "start") == 0)
        return cmd_shell_start();
    if (strcmp(argv[2], "restart") == 0) {
        int rc = cmd_shell_kill();
        if (rc != 0)
            return rc;
        return cmd_shell_start();
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* files — real directories, through the CLI only                      */
/* ------------------------------------------------------------------ */

struct entry {
    char *name;
    char type; /* d = directory, f = file, l = link, ? = other */
};

static int cmp_entry(const void *a, const void *b)
{
    return strcmp(((const struct entry *)a)->name,
                  ((const struct entry *)b)->name);
}

static int cmd_files_list(const char *path)
{
    DIR *d = opendir(path);
    if (!d) {
        fprintf(stderr, "error: cannot list %s: %s\n", path,
                strerror(errno));
        return 1;
    }
    struct entry *list = NULL;
    size_t n = 0, cap = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (strcmp(de->d_name, ".") == 0 ||
            strcmp(de->d_name, "..") == 0)
            continue;
        if (n == cap) {
            cap = cap ? cap * 2 : 32;
            list = realloc(list, cap * sizeof(*list));
            if (!list) {
                closedir(d);
                return 1;
            }
        }
        char type = '?';
        if (de->d_type == DT_DIR)
            type = 'd';
        else if (de->d_type == DT_REG)
            type = 'f';
        else if (de->d_type == DT_LNK)
            type = 'l';
        else if (de->d_type == DT_UNKNOWN) {
            char full[4096];
            snprintf(full, sizeof(full), "%s/%s", path, de->d_name);
            struct stat st;
            if (stat(full, &st) == 0) {
                if (S_ISDIR(st.st_mode))
                    type = 'd';
                else if (S_ISREG(st.st_mode))
                    type = 'f';
                else if (S_ISLNK(st.st_mode))
                    type = 'l';
            }
        }
        list[n].name = strdup(de->d_name);
        list[n].type = type;
        n++;
    }
    closedir(d);
    qsort(list, n, sizeof(*list), cmp_entry);
    for (size_t i = 0; i < n; i++) {
        printf("%c %s\n", list[i].type, list[i].name);
        free(list[i].name);
    }
    free(list);
    return 0;
}

/* Stat one or more paths: one line per path,
 * "<size>\t<mtime-epoch>\t<type>\t<path>" (type as in list:
 * f/d/l/?). Missing paths print size -1 and still exit 0 when at
 * least one path statted, so a batched media scan can ask about
 * a whole page at once and tolerate races. The Tokrah media
 * shims parse exactly this format (media-scan.js). */
static int cmd_files_stat(int argc, char **argv)
{
    int ok = 0;
    for (int i = 3; i < argc; i++) {
        struct stat st;
        if (lstat(argv[i], &st) != 0) {
            printf("-1\t0\t?\t%s\n", argv[i]);
            continue;
        }
        char type = '?';
        if (S_ISDIR(st.st_mode))
            type = 'd';
        else if (S_ISREG(st.st_mode))
            type = 'f';
        else if (S_ISLNK(st.st_mode))
            type = 'l';
        printf("%lld\t%lld\t%c\t%s\n", (long long)st.st_size,
               (long long)st.st_mtime, type, argv[i]);
        ok++;
    }
    return ok ? 0 : 1;
}

/* Print a file, optionally a line range: cat <path> [start] [count]
 * (start is 1-based; count defaults to the rest of the file). The
 * Terminal only shows the last 21 lines, so a range is the only way
 * to page through a long file (e.g. /data/chromium.log). */
static int cmd_files_cat(const char *path, long start, long count)
{
    char *text = read_file_cap(path, 65536);
    if (!text) {
        fprintf(stderr, "error: cannot read %s: %s\n", path,
                strerror(errno));
        return 1;
    }
    if (start < 0) {
        /* Negative start = the last -start lines (a tail). Count the
         * lines, then print from (total + start + 1). */
        long total = 0;
        for (const char *q = text; *q; q++)
            if (*q == 10) total++;
        if (text[0] && text[strlen(text) - 1] != 10)
            total++;
        long from = total + start + 1;
        if (from < 1) from = 1;
        start = from;
        /* Keep an explicit count (e.g. -42 21 = 21 lines ending 21
         * before the end); only default to the rest of the file when
         * no count was given. */
        if (count < 0)
            count = -1;
    }
    if (start <= 1 && count < 0) {
        fputs(text, stdout);
        free(text);
        return 0;
    }
    long line = 1;
    const char *p = text;
    const char *line_start = text;
    while (*p) {
        if (*p == '\n') {
            if (line >= start && (count < 0 || line < start + count))
                fwrite(line_start, 1, (size_t)(p - line_start + 1),
                       stdout);
            line++;
            line_start = p + 1;
        }
        p++;
    }
    if (*line_start && line >= start &&
        (count < 0 || line < start + count))
        fputs(line_start, stdout);
    free(text);
    return 0;
}

/* ------------------------------------------------------------------ */
/* files copy/move/delete — the #122 File Explorer port                */
/* ------------------------------------------------------------------ */

/* Copy one regular file, preserving its mode bits. */
static int copy_file_contents(const char *src, const char *dst, mode_t mode)
{
    int in = open(src, O_RDONLY);
    if (in < 0)
        return -1;
    int out = open(dst, O_WRONLY | O_CREAT | O_TRUNC, mode);
    if (out < 0) {
        close(in);
        return -1;
    }
    char buf[65536];
    ssize_t n;
    int rc = 0;
    while ((n = read(in, buf, sizeof(buf))) > 0) {
        ssize_t off = 0;
        while (off < n) {
            ssize_t w = write(out, buf + off, (size_t)(n - off));
            if (w < 0) {
                rc = -1;
                break;
            }
            off += w;
        }
        if (rc != 0)
            break;
    }
    if (n < 0)
        rc = -1;
    if (close(out) != 0)
        rc = -1;
    close(in);
    return rc;
}

/* Recursively copy a file, directory, or symlink. */
static int copy_tree(const char *src, const char *dst)
{
    struct stat st;
    if (lstat(src, &st) != 0)
        return -1;
    if (S_ISLNK(st.st_mode)) {
        char target[4096];
        ssize_t n = readlink(src, target, sizeof(target) - 1);
        if (n < 0)
            return -1;
        target[n] = '\0';
        if (symlink(target, dst) != 0)
            return -1;
        return 0;
    }
    if (S_ISDIR(st.st_mode)) {
        if (mkdir(dst, st.st_mode & 0777) != 0 && errno != EEXIST)
            return -1;
        DIR *d = opendir(src);
        if (!d)
            return -1;
        struct dirent *de;
        int rc = 0;
        while ((de = readdir(d)) != NULL) {
            if (strcmp(de->d_name, ".") == 0 ||
                strcmp(de->d_name, "..") == 0)
                continue;
            char s[4096], t[4096];
            snprintf(s, sizeof(s), "%s/%s", src, de->d_name);
            snprintf(t, sizeof(t), "%s/%s", dst, de->d_name);
            if (copy_tree(s, t) != 0) {
                rc = -1;
                break;
            }
        }
        closedir(d);
        return rc;
    }
    if (S_ISREG(st.st_mode))
        return copy_file_contents(src, dst, st.st_mode & 0777);
    fprintf(stderr, "error: cannot copy %s: unsupported file type\n", src);
    return -1;
}

/* Recursively delete a file, directory, or symlink. */
static int delete_tree(const char *path)
{
    struct stat st;
    if (lstat(path, &st) != 0)
        return -1;
    if (S_ISDIR(st.st_mode)) {
        DIR *d = opendir(path);
        if (!d)
            return -1;
        struct dirent *de;
        int rc = 0;
        while ((de = readdir(d)) != NULL) {
            if (strcmp(de->d_name, ".") == 0 ||
                strcmp(de->d_name, "..") == 0)
                continue;
            char child[4096];
            snprintf(child, sizeof(child), "%s/%s", path, de->d_name);
            if (delete_tree(child) != 0) {
                rc = -1;
                break;
            }
        }
        closedir(d);
        if (rc != 0)
            return -1;
        if (rmdir(path) != 0)
            return -1;
        return 0;
    }
    if (unlink(path) != 0)
        return -1;
    return 0;
}

/* True for the two paths delete must never touch, trailing slashes
 * aside. The File Explorer delete button refuses these. */
static int is_protected_delete_path(const char *path)
{
    char buf[4096];
    snprintf(buf, sizeof(buf), "%s", path);
    size_t len = strlen(buf);
    while (len > 1 && buf[len - 1] == '/')
        buf[--len] = '\0';
    return strcmp(buf, "/") == 0 || strcmp(buf, "/data") == 0;
}

static int cmd_files_move(const char *src, const char *dst)
{
    if (rename(src, dst) == 0) {
        printf("moved %s to %s\n", src, dst);
        return 0;
    }
    if (errno != EXDEV) {
        fprintf(stderr, "error: cannot move %s to %s: %s\n", src, dst,
                strerror(errno));
        return 1;
    }
    /* Cross-device move: copy + delete (the #122 EXDEV fallback). */
    if (copy_tree(src, dst) != 0) {
        fprintf(stderr, "error: cannot move %s to %s: %s\n", src, dst,
                strerror(errno));
        return 1;
    }
    if (delete_tree(src) != 0) {
        fprintf(stderr,
                "error: moved %s to %s but could not remove the source: %s\n",
                src, dst, strerror(errno));
        return 1;
    }
    printf("moved %s to %s\n", src, dst);
    return 0;
}

/* Rename one file or directory within its own folder: `sevyn files
 * rename <path> <new-name>`. Same-directory only (no cross-folder
 * move — that is `move`'s job), so the new name is a bare name, not a
 * path: it must not be empty, "." or "..", and must not contain "/".
 * Refuses an existing target and protected paths (the same / and
 * /data guard as delete). The desktop Rename button (#398) calls
 * this; until it landed, that button was a dead end. */
static int cmd_files_rename(const char *path, const char *new_name)
{
    if (!new_name || new_name[0] == '\0') {
        fprintf(stderr, "error: rename needs a new name\n");
        return 1;
    }
    if (strcmp(new_name, ".") == 0 || strcmp(new_name, "..") == 0) {
        fprintf(stderr, "error: %s is not a valid name\n", new_name);
        return 1;
    }
    if (strchr(new_name, '/') != NULL) {
        fprintf(stderr, "error: new name %s must not contain '/'\n",
                new_name);
        return 1;
    }
    if (is_protected_delete_path(path)) {
        fprintf(stderr, "error: refusing to rename %s\n", path);
        return 1;
    }
    /* Same-directory target: parent of <path> + "/" + <new-name>. */
    char target[4096];
    const char *slash = strrchr(path, '/');
    if (!slash) {
        snprintf(target, sizeof(target), "%s", new_name);
    } else if (slash == path) {
        /* Parent is "/": "/old" -> "/new". */
        snprintf(target, sizeof(target), "/%s", new_name);
    } else {
        size_t parent_len = (size_t)(slash - path);
        if (parent_len + 1 + strlen(new_name) + 1 > sizeof(target)) {
            fprintf(stderr, "error: new name %s is too long\n", new_name);
            return 1;
        }
        memcpy(target, path, parent_len);
        target[parent_len] = '/';
        strcpy(target + parent_len + 1, new_name);
    }
    if (access(target, F_OK) == 0) {
        fprintf(stderr, "error: %s already exists\n", target);
        return 1;
    }
    if (rename(path, target) != 0) {
        fprintf(stderr, "error: cannot rename %s to %s: %s\n", path,
                target, strerror(errno));
        return 1;
    }
    printf("renamed %s to %s\n", path, target);
    return 0;
}


/* ------------------------------------------------------------------ */
/* files trash — gap unit 39. Delete in Files moves here instead of   */
/* destroying: /data/.Trash (SEVYN_TRASH_DIR overrides for tests).    */
/* Origins are recorded in <trash>/.origins.tsv (name<TAB>origin) so  */
/* restore puts the item back where it came from. Collision names    */
/* get a Finder-style " 2" suffix before the extension.               */
/* ------------------------------------------------------------------ */

static const char *trash_dir(void)
{
    return env_or("SEVYN_TRASH_DIR", "/data/.Trash");
}

static int move_path_quiet(const char *src, const char *dst)
{
    if (rename(src, dst) == 0)
        return 0;
    if (errno != EXDEV)
        return -1;
    if (copy_tree(src, dst) != 0)
        return -1;
    return delete_tree(src);
}

/* First free "<dir>/<name>", then "<stem> 2<ext>", " 3", ... */
static int free_trash_name(const char *dir, const char *name, char *out,
                           size_t out_size)
{
    snprintf(out, out_size, "%s/%s", dir, name);
    if (access(out, F_OK) != 0)
        return 0;
    const char *dot = strrchr(name, '.');
    if (dot == name)
        dot = NULL;
    for (int i = 2; i < 1000; i++) {
        if (dot)
            snprintf(out, out_size, "%s/%.*s %d%s", dir,
                     (int)(dot - name), name, i, dot);
        else
            snprintf(out, out_size, "%s/%s %d", dir, name, i);
        if (access(out, F_OK) != 0)
            return 0;
    }
    return -1;
}

static void trash_record_origin(const char *trashed_name, const char *origin)
{
    char path[4096];
    snprintf(path, sizeof(path), "%s/.origins.tsv", trash_dir());
    FILE *f = fopen(path, "a");
    if (!f)
        return;
    fprintf(f, "%s\t%s\n", trashed_name, origin);
    fclose(f);
}

/* Look up (and optionally drop) the origin recorded for a trashed
 * name. Returns 1 when found, filling origin_out. */
static int trash_origin_for(const char *name, char *origin_out,
                            size_t origin_size, int drop)
{
    char path[4096];
    snprintf(path, sizeof(path), "%s/.origins.tsv", trash_dir());
    FILE *f = fopen(path, "r");
    if (!f)
        return 0;
    char kept[65536];
    size_t kept_len = 0;
    kept[0] = '\0';
    int found = 0;
    char line[8192];
    while (fgets(line, sizeof(line), f)) {
        char *tab = strchr(line, '\t');
        if (!tab)
            continue;
        *tab = '\0';
        char *origin = tab + 1;
        origin[strcspn(origin, "\n")] = '\0';
        if (!found && strcmp(line, name) == 0) {
            snprintf(origin_out, origin_size, "%s", origin);
            found = 1;
            if (drop)
                continue;
        }
        size_t add = strlen(line) + 1 + strlen(origin) + 1;
        if (kept_len + add < sizeof(kept)) {
            kept_len += (size_t)snprintf(kept + kept_len,
                                         sizeof(kept) - kept_len,
                                         "%s\t%s\n", line, origin);
        }
    }
    fclose(f);
    if (drop && found) {
        FILE *w = fopen(path, "w");
        if (w) {
            fputs(kept, w);
            fclose(w);
        }
    }
    return found;
}

static int cmd_files_trash(const char *path)
{
    if (is_protected_delete_path(path)) {
        fprintf(stderr, "error: refusing to trash %s\n", path);
        return 1;
    }
    const char *dir = trash_dir();
    size_t dir_len = strlen(dir);
    if (strncmp(path, dir, dir_len) == 0 && path[dir_len] == '/') {
        fprintf(stderr, "error: %s is already in the Trash\n", path);
        return 1;
    }
    if (access(path, F_OK) != 0) {
        fprintf(stderr, "error: cannot trash %s: %s\n", path,
                strerror(errno));
        return 1;
    }
    if (mkdir(dir, 0755) != 0 && errno != EEXIST) {
        fprintf(stderr, "error: cannot create %s: %s\n", dir,
                strerror(errno));
        return 1;
    }
    const char *slash = strrchr(path, '/');
    const char *name = slash ? slash + 1 : path;
    char dest[4096];
    if (free_trash_name(dir, name, dest, sizeof(dest)) != 0) {
        fprintf(stderr, "error: no free Trash name for %s\n", name);
        return 1;
    }
    if (move_path_quiet(path, dest) != 0) {
        fprintf(stderr, "error: cannot trash %s: %s\n", path,
                strerror(errno));
        return 1;
    }
    const char *trashed_name = strrchr(dest, '/') + 1;
    trash_record_origin(trashed_name, path);
    printf("trashed %s to %s\n", path, dest);
    return 0;
}

static int cmd_files_trash_list(void)
{
    const char *dir = trash_dir();
    DIR *d = opendir(dir);
    if (!d)
        return 0; /* no Trash yet: empty, not an error */
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.')
            continue;
        char origin[4096] = "";
        trash_origin_for(de->d_name, origin, sizeof(origin), 0);
        printf("%s\t%s\n", de->d_name, origin);
    }
    closedir(d);
    return 0;
}

static int cmd_files_trash_restore(const char *name)
{
    if (!name || !name[0] || strchr(name, '/') ||
        strcmp(name, ".") == 0 || strcmp(name, "..") == 0) {
        fprintf(stderr, "error: restore needs a Trash item name\n");
        return 1;
    }
    char src[4096];
    snprintf(src, sizeof(src), "%s/%s", trash_dir(), name);
    if (access(src, F_OK) != 0) {
        fprintf(stderr, "error: %s is not in the Trash\n", name);
        return 1;
    }
    char origin[4096];
    if (!trash_origin_for(name, origin, sizeof(origin), 0) ||
        origin[0] == '\0') {
        fprintf(stderr,
                "error: no origin recorded for %s; move it out manually\n",
                name);
        return 1;
    }
    char dest[4096];
    snprintf(dest, sizeof(dest), "%s", origin);
    if (access(dest, F_OK) == 0) {
        /* The original spot is taken again: restore beside it. */
        char parent[4096];
        snprintf(parent, sizeof(parent), "%s", origin);
        char *slash = strrchr(parent, '/');
        const char *base = slash ? slash + 1 : parent;
        char base_copy[4096];
        snprintf(base_copy, sizeof(base_copy), "%s", base);
        if (slash)
            *slash = '\0';
        else
            snprintf(parent, sizeof(parent), ".");
        if (free_trash_name(parent, base_copy, dest, sizeof(dest)) != 0) {
            fprintf(stderr, "error: no free name beside %s\n", origin);
            return 1;
        }
    }
    if (move_path_quiet(src, dest) != 0) {
        fprintf(stderr, "error: cannot restore %s to %s: %s\n", name,
                dest, strerror(errno));
        return 1;
    }
    char dropped[4096];
    trash_origin_for(name, dropped, sizeof(dropped), 1);
    printf("restored %s to %s\n", name, dest);
    return 0;
}

static int cmd_files_trash_empty(void)
{
    const char *dir = trash_dir();
    DIR *d = opendir(dir);
    if (!d) {
        printf("emptied Trash (0 items)\n");
        return 0;
    }
    int removed = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0)
            continue;
        char child[4096];
        snprintf(child, sizeof(child), "%s/%s", dir, de->d_name);
        if (delete_tree(child) == 0 && de->d_name[0] != '.')
            removed++;
    }
    closedir(d);
    printf("emptied Trash (%d items)\n", removed);
    return 0;
}

/* ------------------------------------------------------------------ */
/* files volumes/eject — /proc/mounts + statvfs                       */
/* ------------------------------------------------------------------ */

struct volume_entry {
    char mount[4096];
    char label[256];
    int removable;
    unsigned long long size;
    unsigned long long avail;
};

static int cmp_volume(const void *a, const void *b)
{
    const struct volume_entry *va = a, *vb = b;
    if (strcmp(va->mount, "/") == 0)
        return -1;
    if (strcmp(vb->mount, "/") == 0)
        return 1;
    return strcmp(va->mount, vb->mount);
}

/* Decode the \040-style escapes /proc/mounts uses in mount points. */
static void unescape_mount(char *s)
{
    char *r = s, *w = s;
    while (*r) {
        if (r[0] == '\\' && r[1] >= '0' && r[1] <= '7' && r[2] >= '0' &&
            r[2] <= '7' && r[3] >= '0' && r[3] <= '7') {
            *w++ = (char)((r[1] - '0') * 64 + (r[2] - '0') * 8 +
                          (r[3] - '0'));
            r += 4;
        } else {
            *w++ = *r++;
        }
    }
    *w = '\0';
}

/* Base block device for a /dev source: vda1 -> vda, sda1 -> sda,
 * nvme0n1p2 -> nvme0n1, mmcblk0p1 -> mmcblk0. */
static void block_device_for(const char *source, char *out, size_t out_size)
{
    const char *base = source;
    if (strncmp(source, "/dev/", 5) == 0)
        base = source + 5;
    snprintf(out, out_size, "%s", base);
    size_t len = strlen(out);
    if (strncmp(out, "nvme", 4) == 0 || strncmp(out, "mmcblk", 6) == 0) {
        /* Strip a trailing p<digits> partition suffix. */
        while (len > 0 && out[len - 1] >= '0' && out[len - 1] <= '9')
            out[--len] = '\0';
        if (len > 0 && out[len - 1] == 'p')
            out[--len] = '\0';
        return;
    }
    if (strncmp(out, "dm-", 3) == 0)
        return;
    while (len > 0 && out[len - 1] >= '0' && out[len - 1] <= '9')
        out[--len] = '\0';
}

/* True when the block device behind a /dev source is removable
 * (/sys/block/<dev>/removable == 1). Unknown devices are not removable. */
static int device_is_removable(const char *source)
{
    char dev[256];
    block_device_for(source, dev, sizeof(dev));
    char path[512];
    snprintf(path, sizeof(path), "/sys/block/%s/removable", dev);
    char *value = read_file_cap(path, 16);
    if (!value)
        return 0;
    int removable = strcmp(value, "1") == 0;
    free(value);
    return removable;
}

static void fill_volume(struct volume_entry *v, const char *mount,
                        const char *source)
{
    snprintf(v->mount, sizeof(v->mount), "%s", mount);
    if (strcmp(mount, "/") == 0) {
        snprintf(v->label, sizeof(v->label), "Internal Drive");
    } else {
        const char *base = strrchr(mount, '/');
        snprintf(v->label, sizeof(v->label), "%s",
                 base && base[1] ? base + 1 : "Drive");
    }
    v->removable = source ? device_is_removable(source) : 0;
    v->size = 0;
    v->avail = 0;
    struct statvfs sv;
    if (statvfs(mount, &sv) == 0) {
        v->size = (unsigned long long)sv.f_blocks * sv.f_frsize;
        v->avail = (unsigned long long)sv.f_bavail * sv.f_frsize;
    }
}

/* Real disk mounts from /proc/mounts (sources under /dev/), with /
 * always present first. Pseudo-filesystems (proc, sysfs, tmpfs,
 * devtmpfs, cgroup, …) are skipped. */
static int collect_volumes(struct volume_entry **out, size_t *out_n)
{
    struct volume_entry *list = NULL;
    size_t n = 0, cap = 0;
    FILE *f = fopen("/proc/mounts", "r");
    if (f) {
        char line[8192];
        while (fgets(line, sizeof(line), f)) {
            char source[4096], mount[4096], fstype[64];
            if (sscanf(line, "%4095s %4095s %63s", source, mount, fstype) !=
                3)
                continue;
            if (strncmp(source, "/dev/", 5) != 0)
                continue;
            unescape_mount(mount);
            /* Bind-mounted files (e.g. /etc/hosts) are not volumes. */
            struct stat ms;
            if (stat(mount, &ms) != 0 || !S_ISDIR(ms.st_mode))
                continue;
            int seen = 0;
            for (size_t i = 0; i < n; i++)
                if (strcmp(list[i].mount, mount) == 0)
                    seen = 1;
            if (seen)
                continue;
            if (n == cap) {
                cap = cap ? cap * 2 : 8;
                list = realloc(list, cap * sizeof(*list));
                if (!list) {
                    fclose(f);
                    return -1;
                }
            }
            fill_volume(&list[n], mount, source);
            n++;
        }
        fclose(f);
    }
    int have_root = 0;
    for (size_t i = 0; i < n; i++)
        if (strcmp(list[i].mount, "/") == 0)
            have_root = 1;
    if (!have_root) {
        if (n == cap) {
            cap = cap ? cap * 2 : 8;
            list = realloc(list, cap * sizeof(*list));
            if (!list)
                return -1;
        }
        fill_volume(&list[n], "/", NULL);
        n++;
    }
    qsort(list, n, sizeof(*list), cmp_volume);
    *out = list;
    *out_n = n;
    return 0;
}

static int cmd_files_volumes(void)
{
    struct volume_entry *list = NULL;
    size_t n = 0;
    if (collect_volumes(&list, &n) != 0) {
        fprintf(stderr, "error: cannot read volumes\n");
        return 1;
    }
    for (size_t i = 0; i < n; i++) {
        printf("%s\t%s\t%d\t%llu\t%llu\n", list[i].mount, list[i].label,
               list[i].removable, list[i].size, list[i].avail);
    }
    free(list);
    return 0;
}

static int cmd_files_eject(const char *mount)
{
    struct volume_entry *list = NULL;
    size_t n = 0;
    if (collect_volumes(&list, &n) != 0) {
        fprintf(stderr, "error: cannot read volumes\n");
        return 1;
    }
    const struct volume_entry *found = NULL;
    for (size_t i = 0; i < n; i++)
        if (strcmp(list[i].mount, mount) == 0)
            found = &list[i];
    if (!found) {
        fprintf(stderr, "error: no such volume %s\n", mount);
        free(list);
        return 1;
    }
    if (!found->removable) {
        fprintf(stderr, "error: %s is not removable\n", mount);
        free(list);
        return 1;
    }
    if (umount(mount) != 0) {
        fprintf(stderr, "error: cannot eject %s: %s\n", mount,
                strerror(errno));
        free(list);
        return 1;
    }
    printf("ejected %s\n", mount);
    free(list);
    return 0;
}

/* ------------------------------------------------------------------ */
/* files clipboard — /data/.files-clipboard.json                      */
/*                                                                    */
/* The File Explorer clipboard lives in a per-user file (not in       */
/* memory) so it survives an app restart and is testable from the     */
/* Terminal. SEVYN_FILES_CLIPBOARD overrides the path for host-side   */
/* tests. Format is one JSON object: {"kind","sourcePath","sourceName", */
/* "sourceKind"}.                                                      */
/* ------------------------------------------------------------------ */

#define FILES_CLIPBOARD_PATH "/data/.files-clipboard.json"

static const char *clipboard_path(void)
{
    return env_or("SEVYN_FILES_CLIPBOARD", FILES_CLIPBOARD_PATH);
}

static void fprint_json_escaped(FILE *f, const char *s)
{
    for (const char *p = s; *p; p++) {
        unsigned char c = (unsigned char)*p;
        if (c == '"')
            fputs("\\\"", f);
        else if (c == '\\')
            fputs("\\\\", f);
        else if (c < 0x20)
            fprintf(f, "\\u%04x", c);
        else
            fputc(c, f);
    }
}

static int cmd_files_clipboard_get(void)
{
    char *text = read_file_cap(clipboard_path(), 4096);
    if (!text) {
        printf("empty\n");
        return 0;
    }
    printf("%s\n", text);
    free(text);
    return 0;
}

static int cmd_files_clipboard_set(const char *kind, const char *source_path,
                                   const char *source_name,
                                   const char *source_kind)
{
    if (strcmp(kind, "cut") != 0 && strcmp(kind, "copy") != 0) {
        fprintf(stderr, "error: clipboard kind must be cut or copy\n");
        return 1;
    }
    if (strcmp(source_kind, "file") != 0 &&
        strcmp(source_kind, "directory") != 0) {
        fprintf(stderr, "error: clipboard source kind must be file or directory\n");
        return 1;
    }
    FILE *f = fopen(clipboard_path(), "w");
    if (!f) {
        fprintf(stderr, "error: cannot write %s: %s\n", clipboard_path(),
                strerror(errno));
        return 1;
    }
    fputs("{\"kind\":\"", f);
    fprint_json_escaped(f, kind);
    fputs("\",\"sourcePath\":\"", f);
    fprint_json_escaped(f, source_path);
    fputs("\",\"sourceName\":\"", f);
    fprint_json_escaped(f, source_name);
    fputs("\",\"sourceKind\":\"", f);
    fprint_json_escaped(f, source_kind);
    fputs("\"}\n", f);
    fclose(f);
    printf("clipboard set: %s %s\n", kind, source_name);
    return 0;
}

static int cmd_files_clipboard_clear(void)
{
    if (unlink(clipboard_path()) != 0 && errno != ENOENT) {
        fprintf(stderr, "error: cannot clear %s: %s\n", clipboard_path(),
                strerror(errno));
        return 1;
    }
    printf("clipboard cleared\n");
    return 0;
}

/* ------------------------------------------------------------------ */
/* files extract — gap unit 41. Archive extraction (.zip, .tar,       */
/* .tar.gz/.tgz) implemented natively over zlib inflate — never a     */
/* shell-out to busybox tar/unzip, so traversal safety is ours:       */
/* every entry name is validated (no absolute paths, no "..", no      */
/* backslashes) before anything is written under a freshly created    */
/* destination folder, files open O_CREAT|O_EXCL|O_NOFOLLOW, link     */
/* entries refuse the whole archive, and total size / entry count     */
/* are capped against zip bombs. On any failure the destination       */
/* folder we created is removed — no half-extracted litter.           */
/* ------------------------------------------------------------------ */

#define EXTRACT_MAX_TOTAL_BYTES (4ULL << 30)
#define EXTRACT_MAX_ENTRIES 100000L

struct extract_ctx {
    char dest[4096];
    unsigned long long total_bytes;
    long entries;
};

static unsigned rd16le(const unsigned char *p)
{
    return (unsigned)p[0] | ((unsigned)p[1] << 8);
}

static unsigned long rd32le(const unsigned char *p)
{
    return (unsigned long)p[0] | ((unsigned long)p[1] << 8) |
           ((unsigned long)p[2] << 16) | ((unsigned long)p[3] << 24);
}

/* Validate one archive entry name and normalize it to a relative
 * path under the destination. Returns a malloc'd normalized path,
 * "" for a name that denotes the destination itself ("." / "./"),
 * or NULL when the name is unsafe: absolute, any ".." component, a
 * backslash (Windows traversal), or empty. "." and empty components
 * are dropped (GNU tar writes "./file"). */
static char *extract_normalize_name(const char *name)
{
    if (!name || name[0] == '\0' || name[0] == '/')
        return NULL;
    if (strchr(name, '\\') != NULL)
        return NULL;
    char *out = malloc(strlen(name) + 1);
    if (!out)
        return NULL;
    size_t out_len = 0;
    const char *p = name;
    while (*p) {
        const char *slash = strchr(p, '/');
        size_t comp_len = slash ? (size_t)(slash - p) : strlen(p);
        if (comp_len == 2 && p[0] == '.' && p[1] == '.') {
            free(out);
            return NULL;
        }
        if (comp_len > 0 && !(comp_len == 1 && p[0] == '.')) {
            if (out_len > 0)
                out[out_len++] = '/';
            memcpy(out + out_len, p, comp_len);
            out_len += comp_len;
        }
        if (!slash)
            break;
        p = slash + 1;
    }
    out[out_len] = '\0';
    return out;
}

/* Join dest + normalized relative path; -1 when it would not fit. */
static int extract_join(const struct extract_ctx *ctx, const char *rel,
                        char *out, size_t out_size)
{
    int n = snprintf(out, out_size, "%s/%s", ctx->dest, rel);
    return (n < 0 || (size_t)n >= out_size) ? -1 : 0;
}

/* mkdir every parent component of dest/rel (rel itself excluded when
 * include_self is 0). Existing components must be real directories —
 * never a symlink — so extraction cannot be redirected out of dest. */
static int extract_make_dirs(struct extract_ctx *ctx, const char *rel,
                             int include_self)
{
    char path[4096];
    if (extract_join(ctx, rel, path, sizeof(path)) != 0)
        return -1;
    size_t dest_len = strlen(ctx->dest);
    for (char *p = path + dest_len + 1;; p++) {
        if (*p == '/' || *p == '\0') {
            int last = (*p == '\0');
            if (last && !include_self)
                break;
            *p = '\0';
            if (mkdir(path, 0755) != 0) {
                if (errno != EEXIST)
                    return -1;
                struct stat st;
                if (lstat(path, &st) != 0 || !S_ISDIR(st.st_mode))
                    return -1;
            }
            if (last)
                break;
            *p = '/';
        }
    }
    return 0;
}

static int extract_write_all(struct extract_ctx *ctx, int fd,
                             const unsigned char *buf, size_t len)
{
    ctx->total_bytes += len;
    if (ctx->total_bytes > EXTRACT_MAX_TOTAL_BYTES) {
        fprintf(stderr, "error: archive extracts to more than %llu bytes; "
                        "refusing\n",
                EXTRACT_MAX_TOTAL_BYTES);
        return -1;
    }
    while (len > 0) {
        ssize_t w = write(fd, buf, len);
        if (w < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        buf += (size_t)w;
        len -= (size_t)w;
    }
    return 0;
}

/* Open dest/rel for a new regular file: parents created, O_EXCL so
 * an existing file (or a duplicate entry) is never overwritten,
 * O_NOFOLLOW so a planted symlink is never followed. */
static int extract_open_file(struct extract_ctx *ctx, const char *rel,
                             mode_t mode)
{
    if (extract_make_dirs(ctx, rel, 0) != 0)
        return -1;
    char path[4096];
    if (extract_join(ctx, rel, path, sizeof(path)) != 0)
        return -1;
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (fd < 0)
        return -1;
    if (fchmod(fd, mode) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static int extract_count_entry(struct extract_ctx *ctx)
{
    ctx->entries++;
    if (ctx->entries > EXTRACT_MAX_ENTRIES) {
        fprintf(stderr, "error: archive has more than %ld entries; "
                        "refusing\n",
                EXTRACT_MAX_ENTRIES);
        return -1;
    }
    return 0;
}

/* ---------------- ZIP ---------------- */

struct zip_entry {
    char *name; /* normalized */
    int is_dir;
    unsigned method;
    unsigned long crc;
    unsigned long comp_size;
    unsigned long size;
    unsigned long local_offset;
    mode_t mode;
};

/* Inflate (raw deflate, method 8) or copy (stored, method 0) one
 * zip entry's compressed region into fd, verifying size + CRC32. */
static int zip_extract_entry_data(struct extract_ctx *ctx, FILE *f,
                                  const struct zip_entry *e, int fd)
{
    unsigned char in[16384], out[16384];
    unsigned long remaining = e->comp_size;
    unsigned long produced = 0;
    uLong crc = crc32(0L, Z_NULL, 0);
    z_stream zs;
    memset(&zs, 0, sizeof(zs));
    int inflating = (e->method == 8);
    if (inflating && inflateInit2(&zs, -15) != Z_OK)
        return -1;
    int rc = -1;
    while (remaining > 0) {
        size_t want = remaining > sizeof(in) ? sizeof(in) : (size_t)remaining;
        size_t got = fread(in, 1, want, f);
        if (got == 0)
            goto done;
        remaining -= (unsigned long)got;
        if (!inflating) {
            crc = crc32(crc, in, (uInt)got);
            produced += (unsigned long)got;
            if (produced > e->size ||
                extract_write_all(ctx, fd, in, got) != 0)
                goto done;
            continue;
        }
        zs.next_in = in;
        zs.avail_in = (uInt)got;
        while (zs.avail_in > 0) {
            zs.next_out = out;
            zs.avail_out = sizeof(out);
            int zr = inflate(&zs, Z_NO_FLUSH);
            size_t have = sizeof(out) - zs.avail_out;
            if (have > 0) {
                crc = crc32(crc, out, (uInt)have);
                produced += (unsigned long)have;
                if (produced > e->size ||
                    extract_write_all(ctx, fd, out, have) != 0)
                    goto done;
            }
            if (zr == Z_STREAM_END)
                goto stream_done;
            if (zr != Z_OK)
                goto done;
            if (have == 0 && zs.avail_in > 0)
                goto done; /* no progress: corrupt stream */
        }
    }
stream_done:
    if (inflating) {
        /* Drain any output the final input chunk still holds. */
        for (;;) {
            zs.next_out = out;
            zs.avail_out = sizeof(out);
            zs.avail_in = 0;
            int zr = inflate(&zs, Z_NO_FLUSH);
            size_t have = sizeof(out) - zs.avail_out;
            if (have > 0) {
                crc = crc32(crc, out, (uInt)have);
                produced += (unsigned long)have;
                if (produced > e->size ||
                    extract_write_all(ctx, fd, out, have) != 0)
                    goto done;
            }
            if (zr == Z_STREAM_END)
                break;
            if (zr != Z_OK || have == 0)
                break;
        }
    }
    if (produced != e->size) {
        fprintf(stderr, "error: %s: extracted %lu of %lu bytes\n", e->name,
                produced, e->size);
        goto done;
    }
    if (crc != (uLong)e->crc) {
        fprintf(stderr, "error: %s: CRC32 mismatch (corrupt archive)\n",
                e->name);
        goto done;
    }
    rc = 0;
done:
    if (inflating)
        inflateEnd(&zs);
    return rc;
}

static int extract_zip(struct extract_ctx *ctx, FILE *f, long file_size)
{
    /* Locate the End Of Central Directory record: scan the tail
     * backwards for its signature with a matching comment length. */
    long tail_len = file_size < 65557L ? file_size : 65557L;
    unsigned char *tail = malloc((size_t)tail_len);
    if (!tail)
        return -1;
    if (fseek(f, file_size - tail_len, SEEK_SET) != 0 ||
        fread(tail, 1, (size_t)tail_len, f) != (size_t)tail_len) {
        free(tail);
        fprintf(stderr, "error: cannot read archive\n");
        return -1;
    }
    long eocd = -1;
    for (long i = tail_len - 22; i >= 0; i--) {
        if (rd32le(tail + i) == 0x06054b50UL &&
            i + 22 + (long)rd16le(tail + i + 20) == tail_len) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) {
        free(tail);
        fprintf(stderr, "error: not a zip archive (no end-of-directory)\n");
        return -1;
    }
    unsigned disk = rd16le(tail + eocd + 4);
    unsigned cd_disk = rd16le(tail + eocd + 6);
    unsigned entries_disk = rd16le(tail + eocd + 8);
    unsigned entries_total = rd16le(tail + eocd + 10);
    unsigned long cd_size = rd32le(tail + eocd + 12);
    unsigned long cd_offset = rd32le(tail + eocd + 16);
    free(tail);
    if (entries_total == 0xFFFF || cd_size == 0xFFFFFFFFUL ||
        cd_offset == 0xFFFFFFFFUL) {
        fprintf(stderr, "error: zip64 archives are not supported\n");
        return -1;
    }
    if (disk != 0 || cd_disk != 0 || entries_disk != entries_total) {
        fprintf(stderr, "error: multi-disk zip archives are not supported\n");
        return -1;
    }
    if ((long)entries_total > EXTRACT_MAX_ENTRIES) {
        fprintf(stderr, "error: archive has more than %ld entries; "
                        "refusing\n",
                EXTRACT_MAX_ENTRIES);
        return -1;
    }
    if (cd_offset > (unsigned long)file_size ||
        cd_size > (unsigned long)file_size - cd_offset) {
        fprintf(stderr, "error: corrupt zip central directory\n");
        return -1;
    }

    /* Parse + validate the whole central directory before writing
     * anything, so a hostile entry refuses the archive up front. */
    struct zip_entry *entries = calloc(entries_total ? entries_total : 1,
                                       sizeof(*entries));
    if (!entries)
        return -1;
    int rc = -1;
    unsigned long long declared_total = 0;
    if (fseek(f, (long)cd_offset, SEEK_SET) != 0)
        goto done;
    for (unsigned i = 0; i < entries_total; i++) {
        unsigned char hdr[46];
        if (fread(hdr, 1, sizeof(hdr), f) != sizeof(hdr) ||
            rd32le(hdr) != 0x02014b50UL) {
            fprintf(stderr, "error: corrupt zip central directory\n");
            goto done;
        }
        unsigned flags = rd16le(hdr + 8);
        unsigned method = rd16le(hdr + 10);
        unsigned name_len = rd16le(hdr + 28);
        unsigned extra_len = rd16le(hdr + 30);
        unsigned comment_len = rd16le(hdr + 32);
        unsigned disk_start = rd16le(hdr + 34);
        unsigned long ext_attr = rd32le(hdr + 38);
        struct zip_entry *e = &entries[i];
        e->method = method;
        e->crc = rd32le(hdr + 16);
        e->comp_size = rd32le(hdr + 20);
        e->size = rd32le(hdr + 24);
        e->local_offset = rd32le(hdr + 42);
        char *raw = malloc(name_len + 1);
        if (!raw)
            goto done;
        if (fread(raw, 1, name_len, f) != name_len) {
            free(raw);
            fprintf(stderr, "error: corrupt zip central directory\n");
            goto done;
        }
        raw[name_len] = '\0';
        if (fseek(f, (long)(extra_len + comment_len), SEEK_CUR) != 0) {
            free(raw);
            fprintf(stderr, "error: corrupt zip central directory\n");
            goto done;
        }
        e->is_dir = name_len > 0 && raw[name_len - 1] == '/';
        e->name = extract_normalize_name(raw);
        if (!e->name) {
            fprintf(stderr, "error: refusing unsafe path in archive: %s\n",
                    raw);
            free(raw);
            goto done;
        }
        free(raw);
        if (flags & 0x1) {
            fprintf(stderr, "error: %s: encrypted zip entries are not "
                            "supported\n",
                    e->name);
            goto done;
        }
        if (method != 0 && method != 8) {
            fprintf(stderr, "error: %s: unsupported zip compression "
                            "method %u\n",
                    e->name, method);
            goto done;
        }
        if (e->comp_size == 0xFFFFFFFFUL || e->size == 0xFFFFFFFFUL ||
            e->local_offset == 0xFFFFFFFFUL) {
            fprintf(stderr, "error: zip64 archives are not supported\n");
            goto done;
        }
        if (disk_start != 0) {
            fprintf(stderr, "error: multi-disk zip archives are not "
                            "supported\n");
            goto done;
        }
        /* Unix mode lives in the high half of the external attrs
         * when the creator was Unix; 0 means "no mode recorded". */
        mode_t unix_mode = (mode_t)(ext_attr >> 16);
        if ((unix_mode & S_IFMT) != 0 && !S_ISREG(unix_mode) &&
            !S_ISDIR(unix_mode)) {
            fprintf(stderr, "error: refusing link/device entry in "
                            "archive: %s\n",
                    e->name);
            goto done;
        }
        e->mode = 0644 | (unix_mode & 0111);
        declared_total += e->size;
        if (declared_total > EXTRACT_MAX_TOTAL_BYTES) {
            fprintf(stderr, "error: archive extracts to more than %llu "
                            "bytes; refusing\n",
                    EXTRACT_MAX_TOTAL_BYTES);
            goto done;
        }
    }

    for (unsigned i = 0; i < entries_total; i++) {
        struct zip_entry *e = &entries[i];
        if (e->name[0] == '\0')
            continue; /* "./" — the destination itself */
        if (extract_count_entry(ctx) != 0)
            goto done;
        if (e->is_dir) {
            if (extract_make_dirs(ctx, e->name, 1) != 0) {
                fprintf(stderr, "error: cannot create folder %s: %s\n",
                        e->name, strerror(errno));
                goto done;
            }
            continue;
        }
        unsigned char lhdr[30];
        if (fseek(f, (long)e->local_offset, SEEK_SET) != 0 ||
            fread(lhdr, 1, sizeof(lhdr), f) != sizeof(lhdr) ||
            rd32le(lhdr) != 0x04034b50UL) {
            fprintf(stderr, "error: %s: corrupt local file header\n",
                    e->name);
            goto done;
        }
        long data_at = (long)e->local_offset + 30 +
                       (long)rd16le(lhdr + 26) + (long)rd16le(lhdr + 28);
        if (data_at < 0 || data_at > file_size ||
            e->comp_size > (unsigned long)(file_size - data_at) ||
            fseek(f, data_at, SEEK_SET) != 0) {
            fprintf(stderr, "error: %s: entry data out of bounds\n",
                    e->name);
            goto done;
        }
        int fd = extract_open_file(ctx, e->name, e->mode);
        if (fd < 0) {
            fprintf(stderr, "error: cannot create %s: %s\n", e->name,
                    strerror(errno));
            goto done;
        }
        int erc = zip_extract_entry_data(ctx, f, e, fd);
        if (close(fd) != 0 && erc == 0)
            erc = -1;
        if (erc != 0) {
            fprintf(stderr, "error: failed to extract %s\n", e->name);
            goto done;
        }
    }
    rc = 0;
done:
    for (unsigned i = 0; i < entries_total; i++)
        free(entries[i].name);
    free(entries);
    return rc;
}

/* ---------------- TAR (plain or gzip) ---------------- */

struct tar_src {
    FILE *f;
    int gz;
    int stream_end;
    z_stream zs;
    unsigned char in[16384];
};

/* Read exactly len bytes unless EOF/stream-end comes first; returns
 * the byte count read (short only at the end). */
static size_t tar_read(struct tar_src *src, unsigned char *buf, size_t len)
{
    if (!src->gz) {
        size_t got = 0;
        while (got < len) {
            size_t n = fread(buf + got, 1, len - got, src->f);
            if (n == 0)
                break;
            got += n;
        }
        return got;
    }
    size_t got = 0;
    while (got < len && !src->stream_end) {
        if (src->zs.avail_in == 0) {
            size_t n = fread(src->in, 1, sizeof(src->in), src->f);
            if (n == 0) {
                src->stream_end = 1;
                break;
            }
            src->zs.next_in = src->in;
            src->zs.avail_in = (uInt)n;
        }
        src->zs.next_out = buf + got;
        src->zs.avail_out = (uInt)(len - got);
        int zr = inflate(&src->zs, Z_NO_FLUSH);
        got += (len - got) - src->zs.avail_out;
        if (zr == Z_STREAM_END)
            src->stream_end = 1;
        else if (zr != Z_OK)
            src->stream_end = 1; /* corrupt: short read, caller errors */
    }
    return got;
}

static int tar_skip(struct tar_src *src, unsigned long long len)
{
    unsigned char buf[16384];
    while (len > 0) {
        size_t want = len > sizeof(buf) ? sizeof(buf) : (size_t)len;
        if (tar_read(src, buf, want) != want)
            return -1;
        len -= want;
    }
    return 0;
}

/* Octal field, or GNU base-256 when the high bit is set. */
static unsigned long long tar_number(const unsigned char *p, size_t len)
{
    if (len > 0 && (p[0] & 0x80)) {
        unsigned long long v = p[0] & 0x7F;
        for (size_t i = 1; i < len; i++)
            v = (v << 8) | p[i];
        return v;
    }
    unsigned long long v = 0;
    size_t i = 0;
    while (i < len && (p[i] == ' ' || p[i] == '\0'))
        i++;
    while (i < len && p[i] >= '0' && p[i] <= '7') {
        v = v * 8 + (unsigned long long)(p[i] - '0');
        i++;
    }
    return v;
}

static int tar_header_checksum_ok(const unsigned char hdr[512])
{
    unsigned long stored = (unsigned long)tar_number(hdr + 148, 8);
    unsigned long sum = 0;
    long signed_sum = 0;
    for (int i = 0; i < 512; i++) {
        unsigned char c = (i >= 148 && i < 156) ? ' ' : hdr[i];
        sum += c;
        signed_sum += (signed char)c;
    }
    return stored == sum || (long)stored == signed_sum;
}

/* Parse pax extended-header records for path= / size= overrides. */
static void tar_parse_pax(char *data, size_t len, char **path_out,
                          unsigned long long *size_out, int *have_size)
{
    size_t pos = 0;
    while (pos < len) {
        char *sp = memchr(data + pos, ' ', len - pos);
        if (!sp)
            return;
        long rec_len = strtol(data + pos, NULL, 10);
        if (rec_len <= 0 || pos + (size_t)rec_len > len)
            return;
        char *rec = sp + 1;
        size_t rec_text_len = (size_t)rec_len - (size_t)(rec - (data + pos));
        if (rec_text_len > 0 && rec[rec_text_len - 1] == '\n')
            rec_text_len--;
        if (rec_text_len > 5 && memcmp(rec, "path=", 5) == 0) {
            free(*path_out);
            *path_out = strndup(rec + 5, rec_text_len - 5);
        } else if (rec_text_len > 5 && memcmp(rec, "size=", 5) == 0) {
            char tmp[32];
            size_t n = rec_text_len - 5 < sizeof(tmp) - 1
                           ? rec_text_len - 5
                           : sizeof(tmp) - 1;
            memcpy(tmp, rec + 5, n);
            tmp[n] = '\0';
            *size_out = strtoull(tmp, NULL, 10);
            *have_size = 1;
        }
        pos += (size_t)rec_len;
    }
}

static int extract_tar(struct extract_ctx *ctx, FILE *f, int gz)
{
    struct tar_src src;
    memset(&src, 0, sizeof(src));
    src.f = f;
    src.gz = gz;
    if (gz && inflateInit2(&src.zs, 15 + 16) != Z_OK)
        return -1;
    int rc = -1;
    char *pending_name = NULL; /* GNU longname / pax path for next entry */
    unsigned long long pending_size = 0;
    int have_pending_size = 0;
    for (;;) {
        unsigned char hdr[512];
        size_t got = tar_read(&src, hdr, sizeof(hdr));
        if (got == 0) {
            rc = 0; /* clean EOF (some tars omit the zero blocks) */
            break;
        }
        if (got != sizeof(hdr)) {
            fprintf(stderr, "error: truncated tar archive\n");
            break;
        }
        int all_zero = 1;
        for (int i = 0; i < 512; i++) {
            if (hdr[i] != 0) {
                all_zero = 0;
                break;
            }
        }
        if (all_zero) {
            rc = 0;
            break;
        }
        if (!tar_header_checksum_ok(hdr)) {
            fprintf(stderr, "error: corrupt tar header (bad checksum)\n");
            break;
        }
        char type = (char)hdr[156];
        unsigned long long size = tar_number(hdr + 124, 12);
        unsigned long long padded = (size + 511) & ~511ULL;
        mode_t mode = (mode_t)tar_number(hdr + 100, 8);

        if (type == 'L' || type == 'x' || type == 'g') {
            if (size > 1024 * 1024) {
                fprintf(stderr, "error: tar metadata entry too large\n");
                break;
            }
            char *data = malloc((size_t)size + 1);
            if (!data)
                break;
            if (tar_read(&src, (unsigned char *)data, (size_t)size) !=
                    (size_t)size ||
                tar_skip(&src, padded - size) != 0) {
                free(data);
                fprintf(stderr, "error: truncated tar archive\n");
                break;
            }
            data[size] = '\0';
            if (type == 'L') {
                free(pending_name);
                pending_name = data;
            } else if (type == 'x') {
                tar_parse_pax(data, (size_t)size, &pending_name,
                              &pending_size, &have_pending_size);
                free(data);
            } else {
                free(data); /* global pax header: nothing we apply */
            }
            continue;
        }
        if (type == '1' || type == '2' || type == 'K') {
            fprintf(stderr, "error: refusing link entry in archive\n");
            break;
        }
        if (type != '0' && type != '\0' && type != '5' && type != '7') {
            fprintf(stderr, "error: refusing unsupported tar entry type "
                            "'%c'\n",
                    type ? type : '?');
            break;
        }
        if (have_pending_size) {
            size = pending_size;
            padded = (size + 511) & ~511ULL;
            have_pending_size = 0;
        }
        char raw_name[4096];
        if (pending_name) {
            snprintf(raw_name, sizeof(raw_name), "%s", pending_name);
            free(pending_name);
            pending_name = NULL;
        } else if (memcmp(hdr + 257, "ustar", 5) == 0 && hdr[345] != '\0') {
            char prefix[156], name[101];
            memcpy(prefix, hdr + 345, 155);
            prefix[155] = '\0';
            memcpy(name, hdr, 100);
            name[100] = '\0';
            snprintf(raw_name, sizeof(raw_name), "%s/%s", prefix, name);
        } else {
            memcpy(raw_name, hdr, 100);
            raw_name[100] = '\0';
        }
        char *rel = extract_normalize_name(raw_name);
        if (!rel) {
            fprintf(stderr, "error: refusing unsafe path in archive: %s\n",
                    raw_name);
            break;
        }
        if (rel[0] == '\0') { /* "./" root entry */
            free(rel);
            if (tar_skip(&src, padded) != 0) {
                fprintf(stderr, "error: truncated tar archive\n");
                break;
            }
            continue;
        }
        if (extract_count_entry(ctx) != 0) {
            free(rel);
            break;
        }
        if (type == '5') {
            int drc = extract_make_dirs(ctx, rel, 1);
            free(rel);
            if (drc != 0) {
                fprintf(stderr, "error: cannot create folder: %s\n",
                        strerror(errno));
                break;
            }
            if (tar_skip(&src, padded) != 0) {
                fprintf(stderr, "error: truncated tar archive\n");
                break;
            }
            continue;
        }
        int fd = extract_open_file(ctx, rel, 0644 | (mode & 0111));
        if (fd < 0) {
            fprintf(stderr, "error: cannot create %s: %s\n", rel,
                    strerror(errno));
            free(rel);
            break;
        }
        free(rel);
        unsigned long long remaining = size;
        int wrc = 0;
        while (remaining > 0) {
            unsigned char buf[16384];
            size_t want = remaining > sizeof(buf) ? sizeof(buf)
                                                  : (size_t)remaining;
            if (tar_read(&src, buf, want) != want) {
                fprintf(stderr, "error: truncated tar archive\n");
                wrc = -1;
                break;
            }
            if (extract_write_all(ctx, fd, buf, want) != 0) {
                wrc = -1;
                break;
            }
            remaining -= want;
        }
        if (close(fd) != 0)
            wrc = -1;
        if (wrc != 0)
            break;
        if (tar_skip(&src, padded - size) != 0) {
            fprintf(stderr, "error: truncated tar archive\n");
            break;
        }
    }
    free(pending_name);
    if (gz)
        inflateEnd(&src.zs);
    return rc;
}

/* Archive stem for the destination folder: foo.tar.gz -> foo,
 * foo.tgz -> foo, foo.zip -> foo, anything else drops its last
 * extension. Empty / "." / ".." stems fall back to "archive". */
static void extract_stem(const char *archive_path, char *out, size_t out_size)
{
    const char *base = strrchr(archive_path, '/');
    base = base ? base + 1 : archive_path;
    snprintf(out, out_size, "%s", base);
    size_t len = strlen(out);
    static const char *const suffixes[] = {".tar.gz", ".tgz", ".tar", ".zip"};
    for (size_t i = 0; i < sizeof(suffixes) / sizeof(suffixes[0]); i++) {
        size_t slen = strlen(suffixes[i]);
        if (len > slen && strcasecmp(out + len - slen, suffixes[i]) == 0) {
            out[len - slen] = '\0';
            len -= slen;
            break;
        }
    }
    if (len == strlen(base)) {
        char *dot = strrchr(out, '.');
        if (dot && dot != out)
            *dot = '\0';
    }
    if (out[0] == '\0' || strcmp(out, ".") == 0 || strcmp(out, "..") == 0)
        snprintf(out, out_size, "archive");
}

static int cmd_files_extract(const char *archive, const char *dest_dir)
{
    FILE *f = fopen(archive, "rb");
    if (!f) {
        fprintf(stderr, "error: cannot open %s: %s\n", archive,
                strerror(errno));
        return 1;
    }
    struct stat st;
    if (fstat(fileno(f), &st) != 0 || !S_ISREG(st.st_mode)) {
        fprintf(stderr, "error: %s is not a regular file\n", archive);
        fclose(f);
        return 1;
    }
    /* Format by magic bytes, never by extension alone. */
    unsigned char magic[512];
    size_t magic_len = fread(magic, 1, sizeof(magic), f);
    enum { FMT_ZIP, FMT_TAR, FMT_TAR_GZ } fmt;
    if (magic_len >= 4 && magic[0] == 'P' && magic[1] == 'K' &&
        ((magic[2] == 3 && magic[3] == 4) ||
         (magic[2] == 5 && magic[3] == 6))) {
        fmt = FMT_ZIP;
    } else if (magic_len >= 2 && magic[0] == 0x1f && magic[1] == 0x8b) {
        fmt = FMT_TAR_GZ;
    } else if (magic_len == 512 &&
               (memcmp(magic + 257, "ustar", 5) == 0 ||
                tar_header_checksum_ok(magic))) {
        fmt = FMT_TAR;
    } else {
        fprintf(stderr, "error: %s: unsupported archive format (expected "
                        "zip, tar, or tar.gz)\n",
                archive);
        fclose(f);
        return 1;
    }
    rewind(f);

    /* Destination parent: the explicit dest-dir, else the archive's
     * own folder. The stem folder inside it is created fresh —
     * "foo", then "foo 2", "foo 3", ... on collision (macOS style),
     * so extraction never overwrites anything that already exists. */
    char parent[4096];
    if (dest_dir) {
        snprintf(parent, sizeof(parent), "%s", dest_dir);
    } else {
        const char *slash = strrchr(archive, '/');
        if (!slash)
            snprintf(parent, sizeof(parent), ".");
        else if (slash == archive)
            snprintf(parent, sizeof(parent), "/");
        else
            snprintf(parent, sizeof(parent), "%.*s",
                     (int)(slash - archive), archive);
    }
    struct stat pst;
    if (stat(parent, &pst) != 0 || !S_ISDIR(pst.st_mode)) {
        fprintf(stderr, "error: %s is not a directory\n", parent);
        fclose(f);
        return 1;
    }
    char stem[1024];
    extract_stem(archive, stem, sizeof(stem));
    struct extract_ctx ctx;
    memset(&ctx, 0, sizeof(ctx));
    int created = 0;
    for (int i = 1; i < 10000 && !created; i++) {
        int n;
        if (i == 1)
            n = snprintf(ctx.dest, sizeof(ctx.dest), "%s/%s", parent, stem);
        else
            n = snprintf(ctx.dest, sizeof(ctx.dest), "%s/%s %d", parent,
                         stem, i);
        if (n < 0 || (size_t)n >= sizeof(ctx.dest)) {
            fprintf(stderr, "error: destination path too long\n");
            fclose(f);
            return 1;
        }
        if (mkdir(ctx.dest, 0755) == 0)
            created = 1;
        else if (errno != EEXIST) {
            fprintf(stderr, "error: cannot create %s: %s\n", ctx.dest,
                    strerror(errno));
            fclose(f);
            return 1;
        }
    }
    if (!created) {
        fprintf(stderr, "error: no free destination folder for %s\n", stem);
        fclose(f);
        return 1;
    }
    int rc;
    if (fmt == FMT_ZIP)
        rc = extract_zip(&ctx, f, (long)st.st_size);
    else
        rc = extract_tar(&ctx, f, fmt == FMT_TAR_GZ);
    fclose(f);
    if (rc != 0) {
        /* Remove only the folder we created above. */
        delete_tree(ctx.dest);
        return 1;
    }
    printf("extracted %s to %s\n", archive, ctx.dest);
    printf("entries=%ld\n", ctx.entries);
    return 0;
}


/* Binary write for apps (Sevyn Studio renders a WAV in JS and must
 * land it as a file audiod can play; `files write` is text-only and
 * exec argv cannot carry NUL bytes). One base64 chunk per call:
 * write-base64 truncates, append-base64 appends, so a large file is
 * a sequence of bounded calls. Strict decode: bad input writes
 * nothing and fails, never a partial chunk. */
static int files_b64_val(unsigned char c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static int cmd_files_write_base64(const char *path, const char *b64,
                                  int append)
{
    size_t ilen = strlen(b64);
    if (ilen == 0 || ilen % 4 != 0 || ilen > 1048576) {
        fprintf(stderr, "error: base64 chunk must be 4..1048576 chars, "
                        "multiple of 4\n");
        return 1;
    }
    size_t cap = ilen / 4 * 3;
    unsigned char *out = malloc(cap);
    if (!out) {
        fprintf(stderr, "error: out of memory\n");
        return 1;
    }
    size_t n = 0;
    for (size_t i = 0; i < ilen; i += 4) {
        int v[4], pad = 0;
        for (int j = 0; j < 4; j++) {
            char c = b64[i + (size_t)j];
            if (c == '=') {
                if (i + 4 != ilen) { free(out); goto bad; }
                v[j] = 0;
                pad++;
            } else {
                if (pad > 0) { free(out); goto bad; }
                v[j] = files_b64_val((unsigned char)c);
                if (v[j] < 0) { free(out); goto bad; }
            }
        }
        if (pad > 2) { free(out); goto bad; }
        out[n++] = (unsigned char)((v[0] << 2) | (v[1] >> 4));
        if (pad < 2)
            out[n++] = (unsigned char)(((v[1] & 0xf) << 4) | (v[2] >> 2));
        if (pad < 1)
            out[n++] = (unsigned char)(((v[2] & 0x3) << 6) | v[3]);
    }
    {
        FILE *f = fopen(path, append ? "ab" : "wb");
        if (!f) {
            fprintf(stderr, "error: cannot write %s: %s\n", path,
                    strerror(errno));
            free(out);
            return 1;
        }
        size_t wrote = fwrite(out, 1, n, f);
        int close_rc = fclose(f);
        free(out);
        if (wrote != n || close_rc != 0) {
            fprintf(stderr, "error: short write to %s\n", path);
            return 1;
        }
    }
    printf("%s %zu bytes to %s\n", append ? "appended" : "wrote", n, path);
    return 0;
bad:
    fprintf(stderr, "error: invalid base64 chunk\n");
    return 1;
}

static int cmd_files(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "list") == 0) {
        if (argc != 3 && argc != 4)
            return usage();
        return cmd_files_list(argc == 4 ? argv[3] : "/data");
    }
    if (strcmp(argv[2], "stat") == 0) {
        if (argc < 4)
            return usage();
        return cmd_files_stat(argc, argv);
    }
    if (strcmp(argv[2], "lines") == 0) {
        if (argc != 4)
            return usage();
        char *text = read_file_cap(argv[3], 65536);
        if (!text) {
            fprintf(stderr, "error: cannot read %s: %s\n", argv[3],
                    strerror(errno));
            return 1;
        }
        long total = 0;
        for (const char *q = text; *q; q++)
            if (*q == 10) total++;
        if (text[0] && text[strlen(text) - 1] != 10)
            total++;
        printf("%ld\n", total);
        free(text);
        return 0;
    }
    if (strcmp(argv[2], "grep") == 0) {
        if (argc != 5)
            return usage();
        char *text = read_file_cap(argv[3], 65536);
        if (!text) {
            fprintf(stderr, "error: cannot read %s: %s\n", argv[3],
                    strerror(errno));
            return 1;
        }
        const char *needle = argv[4];
        long line = 1;
        const char *p = text;
        const char *line_start = text;
        for (;;) {
            if (*p == 10 || *p == 0) {
                size_t len = (size_t)(p - line_start);
                char *buf = malloc(len + 1);
                if (!buf) {
                    free(text);
                    return 1;
                }
                memcpy(buf, line_start, len);
                buf[len] = 0;
                if (strstr(buf, needle)) {
                    /* Truncate to 100 chars: the Terminal wraps long
                     * lines and the wrap overlaps, making them unreadable. */
                    if (len > 100)
                        buf[100] = 0;
                    printf("%ld: %s\n", line, buf);
                }
                free(buf);
                if (*p == 0)
                    break;
                line++;
                line_start = p + 1;
            }
            p++;
        }
        free(text);
        return 0;
    }
    if (strcmp(argv[2], "cat") == 0) {
        if (argc < 4 || argc > 6)
            return usage();
        long start = argc > 4 ? strtol(argv[4], NULL, 10) : 1;
        long count = argc > 5 ? strtol(argv[5], NULL, 10) : -1;
        return cmd_files_cat(argv[3], start, count);
    }
    if (strcmp(argv[2], "mkdir") == 0) {
        if (argc != 4)
            return usage();
        if (mkdir(argv[3], 0755) != 0 && errno != EEXIST) {
            fprintf(stderr, "error: cannot create %s: %s\n", argv[3],
                    strerror(errno));
            return 1;
        }
        printf("created %s\n", argv[3]);
        return 0;
    }
    if (strcmp(argv[2], "write") == 0) {
        if (argc < 5)
            return usage();
        FILE *f = fopen(argv[3], "w");
        if (!f) {
            fprintf(stderr, "error: cannot write %s: %s\n", argv[3],
                    strerror(errno));
            return 1;
        }
        size_t total = 0;
        for (int i = 4; i < argc; i++) {
            if (i > 4)
                fputc(' ', f);
            fputs(argv[i], f);
            total += strlen(argv[i]) + (i > 4 ? 1 : 0);
        }
        fputc('\n', f);
        total += 1;
        fclose(f);
        printf("wrote %zu bytes to %s\n", total, argv[3]);
        return 0;
    }

    if (strcmp(argv[2], "write-base64") == 0 ||
        strcmp(argv[2], "append-base64") == 0) {
        if (argc != 5)
            return usage();
        return cmd_files_write_base64(
            argv[3], argv[4], strcmp(argv[2], "append-base64") == 0);
    }
    if (strcmp(argv[2], "copy") == 0) {
        if (argc != 5)
            return usage();
        if (copy_tree(argv[3], argv[4]) != 0) {
            fprintf(stderr, "error: cannot copy %s to %s: %s\n", argv[3],
                    argv[4], strerror(errno));
            return 1;
        }
        printf("copied %s to %s\n", argv[3], argv[4]);
        return 0;
    }
    if (strcmp(argv[2], "move") == 0) {
        if (argc != 5)
            return usage();
        return cmd_files_move(argv[3], argv[4]);
    }
    if (strcmp(argv[2], "rename") == 0) {
        if (argc != 5)
            return usage();
        return cmd_files_rename(argv[3], argv[4]);
    }
    if (strcmp(argv[2], "delete") == 0) {
        if (argc != 4)
            return usage();
        if (is_protected_delete_path(argv[3])) {
            fprintf(stderr, "error: refusing to delete %s\n", argv[3]);
            return 1;
        }
        if (delete_tree(argv[3]) != 0) {
            fprintf(stderr, "error: cannot delete %s: %s\n", argv[3],
                    strerror(errno));
            return 1;
        }
        printf("deleted %s\n", argv[3]);
        return 0;
    }
    if (strcmp(argv[2], "trash") == 0) {
        if (argc != 4)
            return usage();
        return cmd_files_trash(argv[3]);
    }
    if (strcmp(argv[2], "trash-list") == 0) {
        if (argc != 3)
            return usage();
        return cmd_files_trash_list();
    }
    if (strcmp(argv[2], "trash-restore") == 0) {
        if (argc != 4)
            return usage();
        return cmd_files_trash_restore(argv[3]);
    }
    if (strcmp(argv[2], "trash-empty") == 0) {
        if (argc != 3)
            return usage();
        return cmd_files_trash_empty();
    }
    if (strcmp(argv[2], "volumes") == 0) {
        if (argc != 3)
            return usage();
        return cmd_files_volumes();
    }
    if (strcmp(argv[2], "eject") == 0) {
        if (argc != 4)
            return usage();
        return cmd_files_eject(argv[3]);
    }
    if (strcmp(argv[2], "extract") == 0) {
        if (argc != 4 && argc != 5)
            return usage();
        return cmd_files_extract(argv[3], argc == 5 ? argv[4] : NULL);
    }
    if (strcmp(argv[2], "clipboard") == 0) {
        if (argc == 3)
            return cmd_files_clipboard_get();
        if (argc == 4 && strcmp(argv[3], "clear") == 0)
            return cmd_files_clipboard_clear();
        if (argc == 8 && strcmp(argv[3], "set") == 0)
            return cmd_files_clipboard_set(argv[4], argv[5], argv[6],
                                           argv[7]);
        return usage();
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* settings — plain /data/settings.json (no daemon)                     */
/* ------------------------------------------------------------------ */

/* Desktop wallpaper settings (port of #123): wallpaperStyle and
 * wallpaperColor, read by the shell on render and written by the
 * Settings app. A missing file — or a missing key — falls back to
 * the defaults (default / #090b11), so a fresh system just works.
 * `get` prints `key=value` so the apps' parseField reads it, the
 * same shape as `sevyn update status`. The path honours
 * SEVYN_SETTINGS_PATH (same env_or pattern as the shell pid file)
 * so the verbs are testable off-device.
 *
 * Onboarding keys (first-boot setup): onboardingCompleted ("1"
 * when the user finished setup), onboardingStep (the step the user
 * is on — a step ID from the locked 11-step order: hello,
 * language, region, accessibility, wifi, terms, sevynid,
 * passcode, appearance, privacy, ready — for mid-flow resume;
 * the legacy single digits 0-9 stay valid on read so a device
 * mid-flow when the IDs landed does not restart setup, and the
 * shell maps them to their step), language (BCP 47,
 * "en" in v1), region (ISO country, "US"), keyboard (layout id,
 * "us" — QWERTY US; "uk", "dvorak", "colemak" — a persisted
 * preference only, nothing applies it yet: the host has no path to
 * the compositor's xkb-layout op and ignores the keymap fd, see
 * OnboardingRegion.tsx), timezone (IANA,
 * "UTC"), sevynIdHandle (display only — the OIDC tokens live in
 * the root-only account record, never here), mode ("dark" |
 * "light"), accessibilityScreenReader / accessibilityMagnifier /
 * accessibilityHighContrast / accessibilityStickyKeys /
 * accessibilitySlowKeys / accessibilityBounceKeys (the six OB-4
 * onboarding toggles, "0" | "1", default "0" — persisted
 * preferences only: no SevynOS-side path to the Genesis C14
 * backend exists yet, so nothing enforces them), sessionRestore ("0" | "1", default "1" —
 * reopen open apps on boot, gap unit 35; appd reads it), filesView
 * ("list" | "grid", the Files listing, picked in the Files
 * toolbar). Every value validates to a
 * charset with no '"' or '\\', so the writer interpolates plain
 * %s into the JSON. Writes
 * are atomic (temp file + rename): a torn settings file used to
 * re-open onboarding on every boot — the same torn-write family
 * as the slot-state.json readState flake. */

#define DEFAULT_WALLPAPER_STYLE "default"
#define DEFAULT_WALLPAPER_COLOR "#090b11"
#define DEFAULT_ONBOARDING_COMPLETED "0"
#define DEFAULT_ONBOARDING_STEP "hello"
#define DEFAULT_TERMS_ACCEPTED "0"
#define DEFAULT_LANGUAGE "en"
#define DEFAULT_REGION "US"
#define DEFAULT_KEYBOARD "us"
#define DEFAULT_TIMEZONE "UTC"
#define DEFAULT_SEVYN_ID_HANDLE ""
#define DEFAULT_MODE "dark"
#define DEFAULT_ACCENT "violet"
#define DEFAULT_A11Y_TOGGLE "0"
#define DEFAULT_FILESVIEW "list"
#define DEFAULT_DISPLAY_MODE "mirror"
#define DEFAULT_DISPLAY_SIDE "right"
#define DEFAULT_DISPLAY_OUTPUTS ""
#define DEFAULT_PRIVACY_CRASH_REPORTS "0"
#define DEFAULT_PRIVACY_USAGE_ANALYTICS "0"
#define DEFAULT_PRIVACY_LOCATION_SERVICES "0"
#define DEFAULT_PRIVACY_PERSONALIZED_SUGGESTIONS "0"
#define DEFAULT_VOLUME_MUTED_FROM "0"
#define DEFAULT_SESSION_RESTORE "1"
/* Lock screen (P4, D-L1/D-L2): lockTimeout is the idle auto-lock
 * delay in minutes (0 = never auto-lock); lockAtBoot is whether a
 * passcode, once set, locks the device at every boot. */
#define DEFAULT_LOCK_TIMEOUT "7"
#define DEFAULT_LOCK_AT_BOOT "1"
/* Suspend (2026-12-14): idle auto-suspend delay in minutes on
 * battery / on AC (0 = never), and what closing the lid does.
 * Defaults match the compositor's own (900 s / 1800 s / suspend),
 * so applying them on a compositor that already defaults the same
 * way changes nothing. The shell applies them at boot and Settings
 * re-applies on every change (`sevyn suspend-policy apply`). */
#define DEFAULT_IDLE_SUSPEND_BATTERY_MINS "15"
#define DEFAULT_IDLE_SUSPEND_AC_MINS "30"
#define DEFAULT_LID_ACTION "suspend"

static const char *settings_path(void)
{
    return env_or("SEVYN_SETTINGS_PATH", "/data/settings.json");
}

static int valid_wallpaper_style(const char *v)
{
    return strcmp(v, "default") == 0 || strcmp(v, "solid") == 0 ||
           strcmp(v, "cosmic") == 0 || strcmp(v, "minimal") == 0 ||
           strcmp(v, "macos") == 0 || strcmp(v, "macos-light") == 0 ||
           strcmp(v, "frost") == 0 || strcmp(v, "glow") == 0;
}

static int valid_wallpaper_color(const char *v)
{
    if (strlen(v) != 7 || v[0] != '#')
        return 0;
    for (int i = 1; i < 7; i++) {
        char c = v[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
              (c >= 'A' && c <= 'F')))
            return 0;
    }
    return 1;
}

static int valid_onboarding_completed(const char *v)
{
    return strcmp(v, "0") == 0 || strcmp(v, "1") == 0;
}

/* Privacy opt-ins (OB-10): "0" | "1", all default "0". Persisted
 * preferences awaiting consumers — no crash reporter, analytics
 * pipeline, location service, or suggestion engine reads them
 * yet. */
static int valid_privacy_toggle(const char *v)
{
    return strcmp(v, "0") == 0 || strcmp(v, "1") == 0;
}

/* Volume keys (gap unit 25): the level mute stored, "0" (none) ..
 * "100". The shell writes it on mute/unmute so the restore level
 * survives a shell restart; statusd's `volume` stays the truth
 * for the current level. */
static int valid_volume_muted_from(const char *v)
{
    if (!*v)
        return 0;
    long n = 0;
    for (const char *p = v; *p; p++) {
        if (*p < '0' || *p > '9')
            return 0;
        n = n * 10 + (*p - '0');
        if (n > 100)
            return 0;
    }
    return 1;
}

static int valid_onboarding_step(const char *v)
{
    /* Step IDs (the locked 11-step order, SPEC.md). The legacy
     * single digits stay valid: read_settings repairs anything
     * the validator rejects to the default, so rejecting the
     * digits would restart a device that was mid-flow when the
     * IDs landed. The shell maps the digits to their step on
     * read and never writes them. */
    if (strlen(v) == 1 && v[0] >= '0' && v[0] <= '9')
        return 1;
    return strcmp(v, "hello") == 0 || strcmp(v, "language") == 0 ||
           strcmp(v, "region") == 0 || strcmp(v, "accessibility") == 0 ||
           strcmp(v, "wifi") == 0 || strcmp(v, "terms") == 0 ||
           strcmp(v, "sevynid") == 0 || strcmp(v, "passcode") == 0 ||
           strcmp(v, "appearance") == 0 || strcmp(v, "privacy") == 0 ||
           strcmp(v, "ready") == 0;
}

static int valid_terms_accepted(const char *v)
{
    /* The Terms agree switch (OB-6): 0 = not agreed, 1 = agreed. */
    return strcmp(v, "0") == 0 || strcmp(v, "1") == 0;
}

static int valid_language(const char *v)
{
    /* BCP 47, v1 is "en": 2-3 lowercase letters, optional -XX. */
    size_t n = strlen(v);
    if (n < 2 || n > 5)
        return 0;
    size_t i = 0;
    while (i < n && v[i] >= 'a' && v[i] <= 'z')
        i++;
    if (i < 2 || i > 3)
        return 0;
    if (i == n)
        return 1;
    return n - i == 3 && v[i] == '-' && v[i + 1] >= 'A' &&
           v[i + 1] <= 'Z' && v[i + 2] >= 'A' && v[i + 2] <= 'Z';
}

static int valid_region(const char *v)
{
    return strlen(v) == 2 && v[0] >= 'A' && v[0] <= 'Z' &&
           v[1] >= 'A' && v[1] <= 'Z';
}

static int valid_keyboard(const char *v)
{
    return strcmp(v, "us") == 0 || strcmp(v, "uk") == 0 ||
           strcmp(v, "dvorak") == 0 || strcmp(v, "colemak") == 0;
}

static int valid_timezone(const char *v)
{
    /* IANA name: letters, digits, /, _, +, -, . — no spaces. */
    size_t n = strlen(v);
    if (n == 0 || n > 64)
        return 0;
    for (size_t i = 0; i < n; i++) {
        char c = v[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '/' || c == '_' ||
              c == '+' || c == '-' || c == '.'))
            return 0;
    }
    return 1;
}

static int valid_sevyn_id_handle(const char *v)
{
    /* Display only ("kevon@sevynid.com"): printable, no spaces,
       no '"' or '\\' (the JSON writer interpolates plain %s).
       Empty is allowed: "" is the default and the signed-out
       value — sign-out cannot clear the display handle until the
       validator allows it (Sevyn ID PR 1). */
    size_t n = strlen(v);
    if (n > 128)
        return 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)v[i];
        if (c < 0x21 || c > 0x7e || c == '"' || c == '\\')
            return 0;
    }
    return 1;
}

static int valid_mode(const char *v)
{
    return strcmp(v, "dark") == 0 || strcmp(v, "light") == 0;
}

static int valid_accent(const char *v)
{
    /* The six accents (v2/rn/renderer/tokens.js, accent.accents):
       the folder/file icon colour, chosen in Settings → Appearance. */
    return strcmp(v, "neutral") == 0 || strcmp(v, "violet") == 0 ||
           strcmp(v, "coral") == 0 || strcmp(v, "teal") == 0 ||
           strcmp(v, "rose") == 0 || strcmp(v, "sky") == 0;
}

static int valid_a11y_toggle(const char *v)
{
    /* One Accessibility toggle (OB-4): off "0" or on "1". */
    return strcmp(v, "0") == 0 || strcmp(v, "1") == 0;
}

static int valid_files_view(const char *v)
{
    /* The Files listing: list rows or the grid (icon) view, picked
       in the Files toolbar (layout manifest §3b). */
    return strcmp(v, "list") == 0 || strcmp(v, "grid") == 0;
}

static int valid_display_mode(const char *v)
{
    /* The display arrangement (HDMI P5): mirror (one logical
       output, the same scene everywhere) or extend (a wide desktop,
       secondaries beside the primary). Picked in Settings →
       Displays. */
    return strcmp(v, "mirror") == 0 || strcmp(v, "extend") == 0;
}

static int valid_display_side(const char *v)
{
    /* The extend side (HDMI P5): which side of the primary a
       secondary output sits on. Picked in Settings → Displays. */
    return strcmp(v, "left") == 0 || strcmp(v, "right") == 0;
}

static int valid_lock_timeout(const char *v)
{
    /* Lock screen (P4, D-L2): the idle auto-lock delay in whole
     * minutes, 0..120 — 0 means never auto-lock. Digits only, no
     * sign, no spaces: the writer interpolates plain %s. */
    if (v[0] == '\0')
        return 0;
    char *end = NULL;
    long n = strtol(v, &end, 10);
    if (end == v || *end != '\0')
        return 0;
    return n >= 0 && n <= 120;
}

static int valid_lock_at_boot(const char *v)
{
    /* Lock screen (P4, D-L1): "1" locks at every boot when a
     * passcode exists, "0" boots straight to the desktop. */
    return strcmp(v, "0") == 0 || strcmp(v, "1") == 0;
}

static int valid_idle_suspend_mins(const char *v)
{
    /* Idle auto-suspend delay in whole minutes, 0..1440 — 0 means
     * never auto-suspend. Digits only, no sign, no spaces (the
     * valid_lock_timeout shape; the writer interpolates plain %s). */
    if (v[0] == '\0')
        return 0;
    char *end = NULL;
    long n = strtol(v, &end, 10);
    if (end == v || *end != '\0')
        return 0;
    return n >= 0 && n <= 1440;
}

static int valid_lid_action(const char *v)
{
    /* What closing the lid does: suspend the machine, lock only,
     * or ignore the lid switch entirely. */
    return strcmp(v, "suspend") == 0 || strcmp(v, "lock") == 0 ||
           strcmp(v, "ignore") == 0;
}

static int valid_display_outputs(const char *v)
{
    /* The per-output remembered modes (HDMI P5): a comma-separated
       list of NAME=WxH pairs, e.g. "SEVYN-2=1920x1080" — one pair
       per secondary output, applied when the output is present.
       Empty means no mode remembered. The value carries no quotes
       or spaces: write_settings writes values unescaped, so a
       JSON object here would corrupt /data/settings.json. Each
       name is an output name (letters, digits, '-' and '_'); each
       size is two positive integers in a sane range. */
    if (v[0] == '\0')
        return 1;
    const char *p = v;
    for (;;) {
        /* NAME= */
        const char *eq = strchr(p, '=');
        if (!eq || eq == p)
            return 0;
        for (const char *c = p; c < eq; c++) {
            if (!((*c >= 'A' && *c <= 'Z') || (*c >= 'a' && *c <= 'z') ||
                  (*c >= '0' && *c <= '9') || *c == '-' || *c == '_'))
                return 0;
        }
        /* WxH */
        char *end = NULL;
        long w = strtol(eq + 1, &end, 10);
        if (end == eq + 1 || w < 1 || w > 16384 || *end != 'x')
            return 0;
        const char *hstart = end + 1;
        long h = strtol(hstart, &end, 10);
        if (end == hstart || h < 1 || h > 16384)
            return 0;
        if (*end == '\0')
            return 1;
        if (*end != ',')
            return 0;
        p = end + 1;
        if (*p == '\0')
            return 0;
    }
}

typedef int (*settings_validator)(const char *v);

typedef struct {
    const char *key;
    const char *def;
    settings_validator valid;
} settings_key_def;

static const settings_key_def SETTINGS_KEYS[] = {
    {"wallpaperStyle", DEFAULT_WALLPAPER_STYLE, valid_wallpaper_style},
    {"wallpaperColor", DEFAULT_WALLPAPER_COLOR, valid_wallpaper_color},
    {"onboardingCompleted", DEFAULT_ONBOARDING_COMPLETED,
     valid_onboarding_completed},
    {"onboardingStep", DEFAULT_ONBOARDING_STEP, valid_onboarding_step},
    {"termsAccepted", DEFAULT_TERMS_ACCEPTED, valid_terms_accepted},
    {"language", DEFAULT_LANGUAGE, valid_language},
    {"region", DEFAULT_REGION, valid_region},
    {"keyboard", DEFAULT_KEYBOARD, valid_keyboard},
    {"timezone", DEFAULT_TIMEZONE, valid_timezone},
    {"sevynIdHandle", DEFAULT_SEVYN_ID_HANDLE, valid_sevyn_id_handle},
    {"mode", DEFAULT_MODE, valid_mode},
    {"accent", DEFAULT_ACCENT, valid_accent},
    {"accessibilityScreenReader", DEFAULT_A11Y_TOGGLE, valid_a11y_toggle},
    {"accessibilityMagnifier", DEFAULT_A11Y_TOGGLE, valid_a11y_toggle},
    {"accessibilityHighContrast", DEFAULT_A11Y_TOGGLE, valid_a11y_toggle},
    {"accessibilityStickyKeys", DEFAULT_A11Y_TOGGLE, valid_a11y_toggle},
    {"accessibilitySlowKeys", DEFAULT_A11Y_TOGGLE, valid_a11y_toggle},
    {"accessibilityBounceKeys", DEFAULT_A11Y_TOGGLE, valid_a11y_toggle},
    {"filesView", DEFAULT_FILESVIEW, valid_files_view},
    {"displayMode", DEFAULT_DISPLAY_MODE, valid_display_mode},
    {"displaySide", DEFAULT_DISPLAY_SIDE, valid_display_side},
    {"displayOutputs", DEFAULT_DISPLAY_OUTPUTS, valid_display_outputs},
    {"privacyCrashReports", DEFAULT_PRIVACY_CRASH_REPORTS,
     valid_privacy_toggle},
    {"privacyUsageAnalytics", DEFAULT_PRIVACY_USAGE_ANALYTICS,
     valid_privacy_toggle},
    {"privacyLocationServices", DEFAULT_PRIVACY_LOCATION_SERVICES,
     valid_privacy_toggle},
    {"privacyPersonalizedSuggestions",
     DEFAULT_PRIVACY_PERSONALIZED_SUGGESTIONS, valid_privacy_toggle},
    {"volumeMutedFrom", DEFAULT_VOLUME_MUTED_FROM,
     valid_volume_muted_from},
    {"sessionRestore", DEFAULT_SESSION_RESTORE, valid_privacy_toggle},
    {"lockTimeout", DEFAULT_LOCK_TIMEOUT, valid_lock_timeout},
    {"lockAtBoot", DEFAULT_LOCK_AT_BOOT, valid_lock_at_boot},
    {"idleSuspendBatteryMins", DEFAULT_IDLE_SUSPEND_BATTERY_MINS,
     valid_idle_suspend_mins},
    {"idleSuspendAcMins", DEFAULT_IDLE_SUSPEND_AC_MINS,
     valid_idle_suspend_mins},
    {"lidAction", DEFAULT_LID_ACTION, valid_lid_action},
};
#define SETTINGS_NKEYS (sizeof(SETTINGS_KEYS) / sizeof(SETTINGS_KEYS[0]))

static int valid_settings_key(const char *key)
{
    for (size_t i = 0; i < SETTINGS_NKEYS; i++) {
        if (strcmp(key, SETTINGS_KEYS[i].key) == 0)
            return 1;
    }
    return 0;
}

static const settings_key_def *settings_key_def_for(const char *key)
{
    for (size_t i = 0; i < SETTINGS_NKEYS; i++) {
        if (strcmp(key, SETTINGS_KEYS[i].key) == 0)
            return &SETTINGS_KEYS[i];
    }
    return NULL;
}

/* Current settings from disk (defaults for anything absent or
 * invalid, so a hand-edited file can never wedge the shell).
 * values[] parallels SETTINGS_KEYS; the caller frees each entry
 * with free_settings(). */
typedef struct {
    char *values[SETTINGS_NKEYS];
} settings_t;

static void free_settings(settings_t *s)
{
    for (size_t i = 0; i < SETTINGS_NKEYS; i++)
        free(s->values[i]);
}

static void read_settings(settings_t *s)
{
    for (size_t i = 0; i < SETTINGS_NKEYS; i++)
        s->values[i] = strdup(SETTINGS_KEYS[i].def);
    char *text = read_file_cap(settings_path(), 8192);
    if (!text)
        return;
    for (size_t i = 0; i < SETTINGS_NKEYS; i++) {
        char pattern[64];
        snprintf(pattern, sizeof(pattern), "\"%s\"", SETTINGS_KEYS[i].key);
        char *v = json_string_after(text, NULL, pattern);
        if (v) {
            if (SETTINGS_KEYS[i].valid(v)) {
                free(s->values[i]);
                s->values[i] = v;
            } else {
                free(v);
            }
        }
    }
    free(text);
}

/* Atomic write: temp file in the same directory + rename, so a
 * kill mid-write leaves either the old file or the new one, never
 * a torn half. The completion flag is the write that must never
 * tear — a torn file re-opens onboarding on every boot. */
static int write_settings(const settings_t *s)
{
    const char *path = settings_path();
    char tmp[512];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp", path) >= (int)sizeof(tmp))
        return -1;
    FILE *f = fopen(tmp, "w");
    if (!f) {
        fprintf(stderr, "error: cannot write %s: %s\n", tmp,
                strerror(errno));
        return -1;
    }
    fprintf(f, "{");
    for (size_t i = 0; i < SETTINGS_NKEYS; i++) {
        fprintf(f, "%s\"%s\": \"%s\"", i == 0 ? "" : ", ",
                SETTINGS_KEYS[i].key, s->values[i]);
    }
    fprintf(f, "}\n");
    if (fclose(f) != 0) {
        fprintf(stderr, "error: cannot write %s: %s\n", tmp,
                strerror(errno));
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, path) != 0) {
        fprintf(stderr, "error: cannot write %s: %s\n", path,
                strerror(errno));
        unlink(tmp);
        return -1;
    }
    return 0;
}

static const char *settings_get_value(const settings_t *s, const char *key)
{
    for (size_t i = 0; i < SETTINGS_NKEYS; i++) {
        if (strcmp(key, SETTINGS_KEYS[i].key) == 0)
            return s->values[i];
    }
    return NULL;
}

static int cmd_settings_get(const char *key)
{
    settings_t s;
    read_settings(&s);
    printf("%s=%s\n", key, settings_get_value(&s, key));
    free_settings(&s);
    return 0;
}

/* Quiet write: read-modify-write of one key, no stdout. The
 * `sevyn id` verbs use this to set sevynIdHandle — their stdout
 * contract is a single `handle=…` line, so they cannot go through
 * cmd_settings_set (which prints `key=value`). The caller must
 * have validated the value already (settings_set_value trusts it
 * the way write_settings trusts read_settings: values are
 * validated at the boundary, never here). */
static int settings_set_value(const char *key, const char *value)
{
    settings_t s;
    read_settings(&s);
    for (size_t i = 0; i < SETTINGS_NKEYS; i++) {
        if (strcmp(key, SETTINGS_KEYS[i].key) == 0) {
            free(s.values[i]);
            s.values[i] = strdup(value);
        }
    }
    int rc = write_settings(&s);
    free_settings(&s);
    return rc;
}

static int cmd_settings_set(const char *key, const char *value)
{
    const settings_key_def *def = settings_key_def_for(key);
    if (!def || !def->valid(value)) {
        /* Keep the wallpaper errors word-for-word: the settings
           tests assert the accepted-styles list. */
        if (strcmp(key, "wallpaperStyle") == 0) {
            fprintf(stderr,
                    "error: wallpaperStyle must be default|solid|cosmic|minimal|macos|macos-light|frost|glow\n");
        } else if (strcmp(key, "wallpaperColor") == 0) {
            fprintf(stderr,
                    "error: wallpaperColor must be a #rrggbb hex color\n");
        } else if (strcmp(key, "accent") == 0) {
            fprintf(stderr,
                    "error: accent must be neutral|violet|coral|teal|rose|sky\n");
        } else if (strcmp(key, "filesView") == 0) {
            fprintf(stderr, "error: filesView must be list|grid\n");
        } else {
            fprintf(stderr, "error: invalid value for %s\n", key);
        }
        return 1;
    }
    if (settings_set_value(key, value) != 0)
        return 1;
    printf("%s=%s\n", key, value);
    return 0;
}

static int cmd_settings(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "get") == 0) {
        if (argc != 4 || !valid_settings_key(argv[3]))
            return usage();
        return cmd_settings_get(argv[3]);
    }
    if (strcmp(argv[2], "set") == 0) {
        if (argc != 5 || !valid_settings_key(argv[3]))
            return usage();
        return cmd_settings_set(argv[3], argv[4]);
    }
    return usage();
}


/* ------------------------------------------------------------------ */
/* perm — per-app permission overrides (`sevyn perm get|set`)          */
/*                                                                    */
/* The manifest grant is the ceiling: an app only ever has what it    */
/* declared. /data/permissions.json holds user revocations as         */
/* {"<appId>.<permission>": "0"|"1"} — absent means granted (the      */
/* install consent), "0" revokes. The RN host reads the same file in  */
/* hasPermission(), so Settings Privacy toggles take effect on the   */
/* app's next permission check, no relaunch needed for camera/mic.    */
/* ------------------------------------------------------------------ */

static const char *permissions_path(void)
{
    return env_or("SEVYN_PERMISSIONS_PATH", "/data/permissions.json");
}

static int valid_perm_token(const char *s)
{
    if (!s || !*s)
        return 0;
    for (const char *c = s; *c; c++) {
        if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') ||
              (*c >= '0' && *c <= '9') || *c == '-' || *c == '_' ||
              *c == '.'))
            return 0;
    }
    return 1;
}

/* Read one override: 1 granted (default), 0 revoked. */
static int perm_override(const char *app, const char *name)
{
    char pattern[160];
    snprintf(pattern, sizeof(pattern), "\"%s.%s\"", app, name);
    char *text = read_file_cap(permissions_path(), 16384);
    if (!text)
        return 1;
    char *v = json_string_after(text, NULL, pattern);
    int granted = !(v && strcmp(v, "0") == 0);
    free(v);
    free(text);
    return granted;
}

static int cmd_perm(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "get") == 0) {
        if (argc != 5 || !valid_perm_token(argv[3]) ||
            !valid_perm_token(argv[4]))
            return usage();
        printf("%s.%s=%d\n", argv[3], argv[4],
               perm_override(argv[3], argv[4]));
        return 0;
    }
    if (strcmp(argv[2], "set") == 0) {
        if (argc != 6 || !valid_perm_token(argv[3]) ||
            !valid_perm_token(argv[4]) ||
            (strcmp(argv[5], "0") != 0 && strcmp(argv[5], "1") != 0))
            return usage();
        /* Read-modify-write preserving other entries: scan the
         * flat {"k": "v", ...} object we ourselves write. */
        char *text = read_file_cap(permissions_path(), 16384);
        char keys[128][160];
        char vals[128][8];
        size_t n = 0;
        if (text) {
            const char *p = text;
            while (n < 128 && (p = strchr(p, '"')) != NULL) {
                const char *kend = strchr(p + 1, '"');
                if (!kend)
                    break;
                const char *colon = strchr(kend, ':');
                if (!colon)
                    break;
                const char *vstart = strchr(colon, '"');
                if (!vstart)
                    break;
                const char *vend = strchr(vstart + 1, '"');
                if (!vend)
                    break;
                size_t klen = (size_t)(kend - (p + 1));
                size_t vlen = (size_t)(vend - (vstart + 1));
                if (klen < sizeof(keys[0]) && vlen < sizeof(vals[0])) {
                    memcpy(keys[n], p + 1, klen);
                    keys[n][klen] = '\0';
                    memcpy(vals[n], vstart + 1, vlen);
                    vals[n][vlen] = '\0';
                    n++;
                }
                p = vend + 1;
            }
            free(text);
        }
        char target[160];
        snprintf(target, sizeof(target), "%s.%s", argv[3], argv[4]);
        size_t i;
        for (i = 0; i < n; i++)
            if (strcmp(keys[i], target) == 0)
                break;
        if (i == n) {
            if (n >= 128) {
                fprintf(stderr, "error: too many permission overrides\n");
                return 1;
            }
            snprintf(keys[n], sizeof(keys[n]), "%s", target);
            n++;
        }
        snprintf(vals[i], sizeof(vals[i]), "%s", argv[5]);
        const char *path = permissions_path();
        char tmp[512];
        if (snprintf(tmp, sizeof(tmp), "%s.tmp", path) >= (int)sizeof(tmp))
            return 1;
        FILE *f = fopen(tmp, "w");
        if (!f) {
            fprintf(stderr, "error: cannot write %s: %s\n", tmp,
                    strerror(errno));
            return 1;
        }
        fprintf(f, "{");
        for (size_t j = 0; j < n; j++)
            fprintf(f, "%s\"%s\": \"%s\"", j == 0 ? "" : ", ", keys[j],
                    vals[j]);
        fprintf(f, "}\n");
        if (fclose(f) != 0 || rename(tmp, path) != 0) {
            fprintf(stderr, "error: cannot write %s: %s\n", path,
                    strerror(errno));
            unlink(tmp);
            return 1;
        }
        printf("%s=%s\n", target, argv[5]);
        return 0;
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* lock — device passcode record + `sevyn lock` verbs (P2)            */
/* ------------------------------------------------------------------ */

/* The passcode record lives OUTSIDE /data/settings.json (world-
 * readable plain JSON): a root-only record at /data/lock/passcode,
 * mode 0600. Format (4 lines, nothing else):
 *   v=1
 *   iterations=<n>
 *   salt=<32 hex chars: 16 random bytes>
 *   hash=<64 hex chars: the iterated hash>
 * Never the passcode, never an unsalted hash. The version field is
 * what lets the hash upgrade later without a format break.
 * The hash is salted, iterated SHA-256 via the existing EVP helper
 * (ai_relay_sha256): d = SHA256(salt || passcode), then SHA256(d)
 * repeated (iterations - 1) times. Iterations are in the tens of
 * thousands so one check costs ~100 ms on target hardware — slow
 * enough to blunt guessing, fast enough that unlock feels instant.
 * Verification ALWAYS runs the full iteration count and compares
 * in constant time, so a wrong code costs the same as a right code
 * (no timing oracle). The passcode, the salt, and the hash are
 * NEVER logged, not even in debug logs.
 *
 * Writes are atomic temp + rename in the same directory (the torn-
 * write lesson from the slot-state.json readState flake): a reader
 * only ever sees the old record or the new one, never a half-
 * written file. Reads retry a few times and then fail CLOSED: an
 * unreadable or corrupt record is "locked, recovery console",
 * never "unlocked". The lock client (P3, `sevyn-rn-host --lock`)
 * reads this same record and checks the entered code; Genesis
 * never sees the passcode, the salt, or the hash.
 *
 * Contract for callers (P4 Settings, P6 onboarding step):
 * `set-passcode` reads the codes from stdin (entry + confirm, one
 * per line; echo is off when stdin is a TTY). When a record already
 * exists it first asks for the CURRENT passcode and verifies it —
 * changing a passcode without knowing the old one is not possible
 * through this verb. `status` prints only `passcode:` + `locked:`
 * (no secret material). `lock` refuses when no record exists: the
 * lock cannot engage before setup creates a passcode. `verify-code`
 * is the lock client's check (P3): one code on stdin, exit 0/1/2,
 * so the client never sees the salt or the hash. */

/* Forward declarations: the EVP helpers live further down in this
 * file (the AI relay section); the lock section uses them. */
static int ai_relay_sha256(const unsigned char *data, size_t len,
                           unsigned char out[32]);
static void ai_relay_hex(const unsigned char *in, size_t len, char *out);

#define LOCK_RECORD_DEFAULT "/data/lock/passcode"
#define LOCK_RECORD_VERSION 1
/* Iterations for the hash. Tuned so one check costs ~100 ms on
 * target hardware (see the timing test in test-lock.py). */
#define LOCK_ITERATIONS 50000
#define LOCK_ITERATIONS_MIN 1000
#define LOCK_ITERATIONS_MAX 1000000
#define LOCK_SALT_BYTES 16
#define LOCK_READ_RETRIES 3

static const char *lock_record_path(void)
{
    return env_or("SEVYN_LOCK_RECORD_PATH", LOCK_RECORD_DEFAULT);
}

/* The lock client binary (sevyn-rn-host --lock, lands in P3).
 * Env override exists so the spawn is testable off-device. */
static const char *lock_client_path(void)
{
    return env_or("SEVYN_LOCK_CLIENT", SHELL_BIN);
}

/* Wipe a secret buffer (volatile so the store is not optimised
 * away). Call on every passcode buffer as soon as it is done. */
static void lock_wipe(void *p, size_t n)
{
    volatile unsigned char *v = (volatile unsigned char *)p;
    while (n--)
        *v++ = 0;
}

typedef struct {
    int version;
    int iterations;
    unsigned char salt[LOCK_SALT_BYTES];
    unsigned char hash[32];
} lock_record_t;

/* Strict hex decode: exactly 2*len chars, [0-9a-fA-F] only. */
static int lock_hex_decode(const char *hex, unsigned char *out, size_t len)
{
    if (strlen(hex) != 2 * len)
        return -1;
    for (size_t i = 0; i < len; i++) {
        int hi = -1, lo = -1;
        char a = hex[2 * i], b = hex[2 * i + 1];
        if (a >= '0' && a <= '9')
            hi = a - '0';
        else if (a >= 'a' && a <= 'f')
            hi = a - 'a' + 10;
        else if (a >= 'A' && a <= 'F')
            hi = a - 'A' + 10;
        if (b >= '0' && b <= '9')
            lo = b - '0';
        else if (b >= 'a' && b <= 'f')
            lo = b - 'a' + 10;
        else if (b >= 'A' && b <= 'F')
            lo = b - 'A' + 10;
        if (hi < 0 || lo < 0)
            return -1;
        out[i] = (unsigned char)((hi << 4) | lo);
    }
    return 0;
}

/* The iterated hash: d = SHA256(salt || passcode), then SHA256(d)
 * (iterations - 1) more times. Always the full count — the caller
 * never short-circuits, so right and wrong codes cost the same. */
static int lock_derive(const unsigned char *salt, const char *code,
                       int iterations, unsigned char out[32])
{
    size_t code_len = strlen(code);
    unsigned char *first = malloc(LOCK_SALT_BYTES + code_len);
    if (!first)
        return -1;
    memcpy(first, salt, LOCK_SALT_BYTES);
    memcpy(first + LOCK_SALT_BYTES, code, code_len);
    int rc = ai_relay_sha256(first, LOCK_SALT_BYTES + code_len, out);
    lock_wipe(first, LOCK_SALT_BYTES + code_len);
    free(first);
    if (rc != 0)
        return -1;
    for (int i = 1; i < iterations; i++) {
        if (ai_relay_sha256(out, 32, out) != 0)
            return -1;
    }
    return 0;
}

/* Constant-time compare: no early exit on the first differing byte. */
static int lock_ct_equal(const unsigned char *a, const unsigned char *b,
                         size_t len)
{
    unsigned char diff = 0;
    for (size_t i = 0; i < len; i++)
        diff |= (unsigned char)(a[i] ^ b[i]);
    return diff == 0;
}

static int lock_random_salt(unsigned char salt[LOCK_SALT_BYTES])
{
    FILE *f = fopen("/dev/urandom", "r");
    if (!f)
        return -1;
    size_t n = fread(salt, 1, LOCK_SALT_BYTES, f);
    fclose(f);
    return n == LOCK_SALT_BYTES ? 0 : -1;
}

/* Parse the record text. Strict: exactly the four lines, in order,
 * version 1, iterations in range, well-formed hex. Anything else
 * is corrupt — a torn or hand-edited record must never parse into
 * a "valid" record with a different hash. */
static int lock_parse_record(const char *text, lock_record_t *rec)
{
    char v[16], iter[16], salt_hex[33], hash_hex[65];
    char extra = '\0';
    /* sscanf %s fields cap each line; the trailing %c catches any
     * fifth line or trailing junk. */
    int n = sscanf(text, "v=%15s\niterations=%15s\nsalt=%32s\nhash=%64s%c",
                   v, iter, salt_hex, hash_hex, &extra);
    if (n != 4)
        return -1;
    if (strcmp(v, "1") != 0)
        return -1;
    char *end = NULL;
    long it = strtol(iter, &end, 10);
    if (!end || *end != '\0' || it < LOCK_ITERATIONS_MIN ||
        it > LOCK_ITERATIONS_MAX)
        return -1;
    if (lock_hex_decode(salt_hex, rec->salt, LOCK_SALT_BYTES) != 0)
        return -1;
    if (lock_hex_decode(hash_hex, rec->hash, 32) != 0)
        return -1;
    rec->version = LOCK_RECORD_VERSION;
    rec->iterations = (int)it;
    return 0;
}

/* Read the record. Returns 0 and fills *rec when a valid record
 * exists; 1 when there is no record (missing file — not an error);
 * -1 when the file exists but cannot be read or parsed, after
 * retries (fail closed: the caller treats this as locked, never
 * as "no passcode"). A stale temp file is ignored — only the
 * record path itself is ever read. */
static int lock_read_record(lock_record_t *rec)
{
    const char *path = lock_record_path();
    for (int attempt = 0; attempt < LOCK_READ_RETRIES; attempt++) {
        char *text = read_file_cap(path, 1024);
        if (!text) {
            if (errno == ENOENT || access(path, F_OK) != 0)
                return 1;
            /* Transient read failure: retry briefly, then fail. */
            struct timespec nap = { .tv_sec = 0, .tv_nsec = 20000000L };
            nanosleep(&nap, NULL);
            continue;
        }
        int rc = lock_parse_record(text, rec);
        free(text);
        if (rc == 0)
            return 0;
        /* Present but unparseable: a torn write cannot produce
         * this (writes are atomic rename), so it is corruption,
         * not a race — retry once in case a rename landed mid-
         * read, then fail closed. */
        struct timespec nap = { .tv_sec = 0, .tv_nsec = 20000000L };
        nanosleep(&nap, NULL);
    }
    return -1;
}

/* mkdir -p for the record's parent directory (0700: the record
 * inside it is 0600, and the directory must not let anyone else
 * list or replace it). */
static int lock_mkdir_p(const char *dir)
{
    char tmp[PATH_MAX];
    if (strlen(dir) >= sizeof(tmp))
        return -1;
    strcpy(tmp, dir);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0700) != 0 && errno != EEXIST)
                return -1;
            *p = '/';
        }
    }
    if (mkdir(tmp, 0700) != 0 && errno != EEXIST)
        return -1;
    return 0;
}

/* Atomic write: temp file (0600 from creation) in the same
 * directory, fsync, rename over the record, fsync the directory.
 * A crash mid-write leaves the old record or no record — never a
 * half-written one. */
static int lock_write_record(const lock_record_t *rec)
{
    const char *path = lock_record_path();
    char dir[PATH_MAX];
    const char *slash = strrchr(path, '/');
    if (!slash)
        snprintf(dir, sizeof(dir), ".");
    else if (slash == path)
        snprintf(dir, sizeof(dir), "/");
    else
        snprintf(dir, sizeof(dir), "%.*s", (int)(slash - path), path);
    if (lock_mkdir_p(dir) != 0) {
        fprintf(stderr, "error: cannot create %s: %s\n", dir,
                strerror(errno));
        return -1;
    }
    char tmp_path[PATH_MAX + 32];
    snprintf(tmp_path, sizeof(tmp_path), "%s/.passcode.tmp.%ld", dir,
             (long)getpid());
    int fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) {
        fprintf(stderr, "error: cannot write %s: %s\n", tmp_path,
                strerror(errno));
        return -1;
    }
    char salt_hex[2 * LOCK_SALT_BYTES + 1];
    char hash_hex[65];
    ai_relay_hex(rec->salt, LOCK_SALT_BYTES, salt_hex);
    ai_relay_hex(rec->hash, 32, hash_hex);
    char text[256];
    int len = snprintf(text, sizeof(text),
                       "v=%d\niterations=%d\nsalt=%s\nhash=%s\n",
                       rec->version, rec->iterations, salt_hex, hash_hex);
    if (len < 0 || (size_t)len >= sizeof(text)) {
        close(fd);
        unlink(tmp_path);
        return -1;
    }
    /* The hash hex is derived from the record, never logged: this
     * write is the only place the record bytes leave memory, and
     * they go to the 0600 file, never to any log. */
    ssize_t w = write(fd, text, (size_t)len);
    if (w != len || fsync(fd) != 0 || fchmod(fd, 0600) != 0 ||
        close(fd) != 0) {
        close(fd);
        unlink(tmp_path);
        fprintf(stderr, "error: cannot write %s: %s\n", tmp_path,
                strerror(errno));
        return -1;
    }
    if (rename(tmp_path, path) != 0) {
        unlink(tmp_path);
        fprintf(stderr, "error: cannot write %s: %s\n", path,
                strerror(errno));
        return -1;
    }
    int dfd = open(dir, O_RDONLY);
    if (dfd >= 0) {
        (void)fsync(dfd);
        close(dfd);
    }
    return 0;
}

/* Check a candidate code against the record. Returns 1 on match,
 * 0 on mismatch, -1 when no record exists, -2 when the record is
 * unreadable/corrupt (fail closed). The full iteration count runs
 * on every path that has a readable record, so a wrong code costs
 * the same as a right one. */
static int lock_verify_code(const char *code)
{
    lock_record_t rec;
    int rc = lock_read_record(&rec);
    if (rc == 1)
        return -1;
    if (rc != 0)
        return -2;
    unsigned char digest[32];
    if (lock_derive(rec.salt, code, rec.iterations, digest) != 0) {
        lock_wipe(&rec, sizeof(rec));
        return -2;
    }
    int match = lock_ct_equal(digest, rec.hash, 32);
    lock_wipe(digest, sizeof(digest));
    lock_wipe(&rec, sizeof(rec));
    return match ? 1 : 0;
}

static int valid_passcode(const char *s)
{
    if (strlen(s) != 6)
        return 0;
    for (int i = 0; i < 6; i++) {
        if (s[i] < '0' || s[i] > '9')
            return 0;
    }
    return 1;
}

/* Read one secret line from stdin. Prompts go to stderr so stdout
 * stays machine-clean; echo is off while reading from a TTY so a
 * shoulder-surfer cannot read the code off the screen. */
static int lock_read_secret(const char *prompt, char *buf, size_t cap)
{
    int tty = isatty(STDIN_FILENO);
    struct termios oldt;
    int have_oldt = 0;
    if (tty) {
        fprintf(stderr, "%s", prompt);
        fflush(stderr);
        if (tcgetattr(STDIN_FILENO, &oldt) == 0) {
            struct termios newt = oldt;
            newt.c_lflag &= (tcflag_t)~ECHO;
            if (tcsetattr(STDIN_FILENO, TCSANOW, &newt) == 0)
                have_oldt = 1;
        }
    }
    char *r = fgets(buf, (int)cap, stdin);
    if (tty) {
        if (have_oldt)
            tcsetattr(STDIN_FILENO, TCSANOW, &oldt);
        fprintf(stderr, "\n");
    }
    if (!r)
        return -1;
    size_t n = strlen(buf);
    while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == '\r'))
        buf[--n] = '\0';
    return 0;
}

/* Shared tail of set-passcode: validate the two codes, derive and
 * write the record, read it back. Returns 0 after printing
 * "passcode set", 1 with the plain error already printed. The
 * caller owns wiping its buffers. */
static int lock_set_passcode_write(const char *entry, const char *confirm)
{
    if (!valid_passcode(entry) || !valid_passcode(confirm)) {
        fprintf(stderr,
                "error: passcode must be exactly 6 digits\n");
        return 1;
    }
    if (strcmp(entry, confirm) != 0) {
        fprintf(stderr, "error: passcodes do not match\n");
        return 1;
    }
    lock_record_t rec;
    rec.version = LOCK_RECORD_VERSION;
    rec.iterations = LOCK_ITERATIONS;
    if (lock_random_salt(rec.salt) != 0) {
        fprintf(stderr, "error: cannot generate a salt\n");
        return 1;
    }
    if (lock_derive(rec.salt, entry, rec.iterations, rec.hash) != 0) {
        fprintf(stderr, "error: cannot hash the passcode\n");
        lock_wipe(&rec, sizeof(rec));
        return 1;
    }
    if (lock_write_record(&rec) != 0) {
        lock_wipe(&rec, sizeof(rec));
        return 1;
    }
    /* Read-back: the freshly written record must verify against
     * the code just entered, or the write did not land. */
    int v = lock_verify_code(entry);
    lock_wipe(&rec, sizeof(rec));
    if (v != 1) {
        fprintf(stderr,
                "error: passcode record did not verify after writing\n");
        return 1;
    }
    printf("passcode set\n");
    return 0;
}

/* set-passcode — one backend, three frontends:
 *
 *   stdin form (real terminals, scripts, code-server REPL):
 *     lock set-passcode
 *   argv form (Terminal app, Settings — the host's exec bridge
 *     gives the child stdin /dev/null, so no prompt can be read
 *     there; the Terminal app drives the prompts itself and the
 *     Settings screen calls this form):
 *     lock set-passcode <new> <confirm>
 *     lock set-passcode <current> <new> <confirm>   (record exists)
 *
 * The argv strings are copied into locals and wiped at once, so
 * the codes never linger in argv (ps) — and the host redacts
 * `lock set-passcode` from its EXEC log, the Terminal excludes
 * it from history, and neither frontend ever prints a code. */
static int cmd_lock_set_passcode(int argc, char **argv)
{
    if (argc != 3 && argc != 5 && argc != 6) {
        usage();
        return 1;
    }
    lock_record_t existing;
    int read_rc = lock_read_record(&existing);
    if (read_rc == -1) {
        fprintf(stderr,
                "error: passcode record is unreadable; clear it from "
                "the recovery console first\n");
        return 1;
    }
    if (argc == 5 || argc == 6) {
        /* argv form: <new> <confirm>, or <current> <new>
         * <confirm> when a record exists. */
        const char *current = argc == 6 ? argv[3] : NULL;
        const char *entry_arg = argc == 6 ? argv[4] : argv[3];
        const char *confirm_arg = argc == 6 ? argv[5] : argv[4];
        char cur[64] = "", ent[64] = "", con[64] = "";
        if (current) {
            snprintf(cur, sizeof(cur), "%s", current);
            lock_wipe((void *)current, strlen(current));
        }
        snprintf(ent, sizeof(ent), "%s", entry_arg);
        lock_wipe((void *)entry_arg, strlen(entry_arg));
        snprintf(con, sizeof(con), "%s", confirm_arg);
        lock_wipe((void *)confirm_arg, strlen(confirm_arg));
        if (read_rc == 0 && argc == 5) {
            /* A record exists and no current code was given. */
            fprintf(stderr,
                    "error: a passcode is already set — pass the "
                    "current code: lock set-passcode <current> "
                    "<6-digit code> <confirm>\n");
            lock_wipe(cur, sizeof(cur));
            lock_wipe(ent, sizeof(ent));
            lock_wipe(con, sizeof(con));
            return 1;
        }
        if (read_rc == 0 && argc == 6) {
            int v = lock_verify_code(cur);
            lock_wipe(&existing, sizeof(existing));
            if (v != 1) {
                fprintf(stderr,
                        "error: current passcode is incorrect\n");
                lock_wipe(cur, sizeof(cur));
                lock_wipe(ent, sizeof(ent));
                lock_wipe(con, sizeof(con));
                return 1;
            }
        }
        /* No record: a third arg is ignored (the stdin form never
         * asks for the current code then either). */
        lock_wipe(cur, sizeof(cur));
        int rc = lock_set_passcode_write(ent, con);
        lock_wipe(ent, sizeof(ent));
        lock_wipe(con, sizeof(con));
        return rc;
    }
    if (read_rc == 0) {
        /* A record exists: the current passcode must verify first.
         * Changing a passcode without knowing the old one is not
         * possible through this verb. */
        char current[64];
        if (lock_read_secret("Enter current passcode: ", current,
                             sizeof(current)) != 0) {
            /* The Terminal app's exec bridge gives the child
             * stdin /dev/null, so the prompt can never be read
             * there — name the working alternatives instead of
             * the bare failure. */
            fprintf(stderr,
                    "error: could not read the current passcode — "
                    "use: lock set-passcode <current> <6-digit "
                    "code> <confirm>, or Settings > Privacy & "
                    "Security\n");
            lock_wipe(current, sizeof(current));
            lock_wipe(&existing, sizeof(existing));
            return 1;
        }
        int v = lock_verify_code(current);
        lock_wipe(current, sizeof(current));
        lock_wipe(&existing, sizeof(existing));
        if (v != 1) {
            fprintf(stderr, "error: current passcode is incorrect\n");
            return 1;
        }
    }
    char entry[64], confirm[64];
    if (lock_read_secret("Enter new passcode: ", entry,
                         sizeof(entry)) != 0 ||
        lock_read_secret("Confirm new passcode: ", confirm,
                         sizeof(confirm)) != 0) {
        fprintf(stderr,
                "error: could not read passcode — use: lock "
                "set-passcode <6-digit code> <confirm>, or "
                "Settings > Privacy & Security\n");
        lock_wipe(entry, sizeof(entry));
        lock_wipe(confirm, sizeof(confirm));
        return 1;
    }
    int rc = lock_set_passcode_write(entry, confirm);
    lock_wipe(entry, sizeof(entry));
    lock_wipe(confirm, sizeof(confirm));
    return rc;
}

/* The live locked state (P5, lock-screen program): the lock lives
 * in Genesis (P1), and the bridge op `lock-status` is the only
 * query for it — the passcode record says whether a lock CAN
 * engage, the compositor says whether one IS engaged. The query
 * is one JSON line over the bridge socket
 * ($XDG_RUNTIME_DIR/sevyn-compositor.sock, /run/ fallback — the
 * same rule the host's compositor-bridge and the AI daemon use),
 * answered immediately with
 * `{"ok":true,"op":"lock-status","locked":<bool>}`.
 *
 * Returns 1 when the session is locked, 0 when it is not, -1
 * when the state cannot be determined (no compositor socket, no
 * reply, malformed reply). -1 is NOT locked: there is no session
 * lock without a live compositor, and callers treat it as "not
 * locked" — a lock is only ever asserted on a positive reply.
 * SEVYN_COMPOSITOR_SOCK overrides the socket path (host tests
 * point it at a fake bridge). */
#define LOCK_BRIDGE_SOCK_NAME "sevyn-compositor.sock"
#define LOCK_STATUS_TIMEOUT_MS 2000

static const char *lock_bridge_sock_path(void)
{
    const char *override = getenv("SEVYN_COMPOSITOR_SOCK");
    if (override && *override)
        return override;
    static char path[4096];
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    if (runtime && *runtime)
        snprintf(path, sizeof(path), "%s/%s", runtime,
                 LOCK_BRIDGE_SOCK_NAME);
    else
        snprintf(path, sizeof(path), "/run/%s",
                 LOCK_BRIDGE_SOCK_NAME);
    return path;
}

static int lock_reply_locked(const char *line)
{
    const char *p = strstr(line, "\"locked\"");
    if (!p)
        return -1;
    p += 8;
    while (*p == ' ' || *p == '\t' || *p == ':')
        p++;
    if (strncmp(p, "true", 4) == 0)
        return 1;
    if (strncmp(p, "false", 5) == 0)
        return 0;
    return -1;
}

static int lock_is_locked(void)
{
    const char *path = lock_bridge_sock_path();
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0)
        return -1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) {
        close(fd);
        return -1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }
    static const char req[] = "{\"v\":1,\"op\":\"lock-status\"}\n";
    size_t off = 0;
    while (off < sizeof(req) - 1) {
        ssize_t w = write(fd, req + off, sizeof(req) - 1 - off);
        if (w <= 0) {
            close(fd);
            return -1;
        }
        off += (size_t)w;
    }
    /* Read lines until the lock-status reply arrives (other
     * lines, if any, are skipped). Bounded by one deadline, not
     * per read: a compositor that dribbles lines forever must
     * not wedge the CLI. */
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += LOCK_STATUS_TIMEOUT_MS / 1000;
    char buf[4096];
    size_t len = 0;
    for (;;) {
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        long remain_ms =
            (long)(deadline.tv_sec - now.tv_sec) * 1000 +
            (long)(deadline.tv_nsec - now.tv_nsec) / 1000000;
        if (remain_ms <= 0) {
            close(fd);
            return -1;
        }
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int pr = poll(&pfd, 1, (int)remain_ms);
        if (pr <= 0) {
            close(fd);
            return -1;
        }
        if (len >= sizeof(buf) - 1) {
            close(fd);
            return -1;
        }
        ssize_t n = read(fd, buf + len, sizeof(buf) - 1 - len);
        if (n <= 0) {
            close(fd);
            return -1;
        }
        len += (size_t)n;
        buf[len] = '\0';
        char *nl;
        while ((nl = strchr(buf, '\n')) != NULL) {
            *nl = '\0';
            if (strstr(buf, "\"lock-status\"") != NULL) {
                int locked = lock_reply_locked(buf);
                close(fd);
                return locked;
            }
            size_t rest = len - (size_t)(nl - buf) - 1;
            memmove(buf, nl + 1, rest);
            len = rest;
            buf[len] = '\0';
        }
    }
}

static int cmd_lock_status(void)
{
    lock_record_t rec;
    int rc = lock_read_record(&rec);
    if (rc == 1) {
        printf("passcode: no\nlocked: no\n");
        return 0;
    }
    if (rc == -1) {
        /* Corrupt record: fail closed — report it, do not claim
         * "no passcode". (locked: no here means no live lock
         * session was confirmed; the live state comes from the
         * compositor, and a corrupt record never reports one.) */
        printf("passcode: corrupt\nlocked: no\n");
        return 1;
    }
    lock_wipe(&rec, sizeof(rec));
    /* Live state (P5): the compositor's lock-status op says
     * whether a lock session is engaged right now. An
     * unanswerable query means no live lock (no compositor, no
     * session), so it reports no — the P2 host tests, with no
     * compositor, keep their exact output. */
    printf("passcode: yes\nlocked: %s\n",
           lock_is_locked() == 1 ? "yes" : "no");
    return 0;
}

/* Check one candidate code, read as a single line from stdin.
 * The lock client's verify path (P3): the client holds the code
 * the user typed and asks here, so the salt and the hash never
 * leave this process and the code never appears in argv (ps) or
 * any log. Exit 0 on match, 1 on mismatch (including a malformed
 * code — a non-6-digit candidate cannot match), 2 when there is
 * no record or it is unreadable/corrupt (fail closed). Nothing
 * about the candidate is ever printed. */
static int cmd_lock_verify_code(void)
{
    char code[64];
    if (!fgets(code, (int)sizeof(code), stdin))
        return 2;
    size_t n = strlen(code);
    while (n > 0 && (code[n - 1] == '\n' || code[n - 1] == '\r'))
        code[--n] = '\0';
    if (!valid_passcode(code)) {
        lock_wipe(code, sizeof(code));
        return 1;
    }
    int v = lock_verify_code(code);
    lock_wipe(code, sizeof(code));
    if (v == 1)
        return 0;
    if (v == 0)
        return 1;
    return 2;
}

static int cmd_lock_engage(const char *die_after_ms)
{
    lock_record_t rec;
    int rc = lock_read_record(&rec);
    if (rc == 1) {
        fprintf(stderr,
                "error: no passcode set (run 'sevyn lock "
                "set-passcode' first)\n");
        return 1;
    }
    if (rc == -1) {
        fprintf(stderr, "error: passcode record is unreadable\n");
        return 1;
    }
    lock_wipe(&rec, sizeof(rec));
    const char *client = lock_client_path();
    if (access(client, X_OK) != 0) {
        fprintf(stderr,
                "error: lock client not available (%s --lock)\n",
                client);
        return 1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        fprintf(stderr, "error: cannot spawn the lock client: %s\n",
                strerror(errno));
        return 1;
    }
    if (pid == 0) {
        if (die_after_ms) {
            execl(client, client, "--lock", "--die-after-ms",
                  die_after_ms, (char *)NULL);
        } else {
            execl(client, client, "--lock", (char *)NULL);
        }
        _exit(127);
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR)
        ;
    if (WIFEXITED(status) && WEXITSTATUS(status) == 127) {
        fprintf(stderr,
                "error: lock client not available (%s --lock)\n",
                client);
        return 1;
    }
    if (WIFEXITED(status))
        return WEXITSTATUS(status) == 0 ? 0 : 1;
    return 1;
}

static int cmd_lock_clear_passcode(void)
{
    const char *path = lock_record_path();
    if (unlink(path) != 0 && errno != ENOENT) {
        fprintf(stderr, "error: cannot delete %s: %s\n", path,
                strerror(errno));
        return 1;
    }
    printf("passcode cleared\n");
    return 0;
}

static int cmd_lock(int argc, char **argv)
{
    if (argc == 2)
        return cmd_lock_engage(NULL);
    if ((argc == 3 || argc == 5 || argc == 6) &&
        strcmp(argv[2], "set-passcode") == 0)
        return cmd_lock_set_passcode(argc, argv);
    if (argc == 3 && strcmp(argv[2], "status") == 0)
        return cmd_lock_status();
    if (argc == 3 && strcmp(argv[2], "verify-code") == 0)
        return cmd_lock_verify_code();
    if (argc == 3 && strcmp(argv[2], "clear-passcode") == 0)
        return cmd_lock_clear_passcode();
    if (argc == 4 && strcmp(argv[2], "--die-after-ms") == 0) {
        /* Test hook (P3 lock check, case d): the client exits
         * without unlocking this many ms after engaging, so the
         * check can prove the session stays locked when the
         * client dies. Inert unless passed; a dead client leaves
         * the session locked by protocol design (see P1
         * session_lock.rs — recovery is a reboot). The value is
         * digits only, 1..600000 ms. */
        const char *v = argv[3];
        if (!*v)
            return usage();
        for (const char *p = v; *p; p++) {
            if (*p < '0' || *p > '9')
                return usage();
        }
        long ms = strtol(v, NULL, 10);
        if (ms < 1 || ms > 600000)
            return usage();
        return cmd_lock_engage(v);
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* dialog — About / Force Quit as real toplevel windows (PR 6)        */
/*                                                                    */
/* `sevyn dialog about` / `sevyn dialog force-quit` / `sevyn dialog incall`
 * opens the dialog in its own sevyn-rn-host process: a windowed
 * xdg-toplevel (--app sevyn-about / sevyn-force-quit / sevyn-incall,
 * the dialog bundle), so Genesis raises it above the app windows like
 * any app window — the in-shell popup it replaces sat in the shell's
 * Background layer surface and could never rise above a focused app
 * (Issue 5). No host change was needed: a host with --app is already
 * a windowed toplevel (closeable, raisable, minimizable), and the
 * dialog bundle branches on Sevyn.appId. The bundle is a shell bundle,
 * staged with shell.hbc; the host gets cli.exec (About reads the
 * machine through the CLI; Force Quit runs `sevyn app close`; the
 * in-call dialog runs `sevyn comms hangup` and reads the call's
 * room) — plus status.read for the incall kind, which reads the
 * call id from the `calls.activeCall` status key (the host returns
 * an empty status snapshot without it).
 * The host runs DETACHED, as in cmd_tokrah: a dialog outlives the
 * exec bridge's 10 s synchronous window, so the CLI forks and the
 * parent returns at once. Single-instance per kind, by pidfile: a
 * second pick while the window is open is a no-op (the window stays
 * where it is) instead of a second window. The parent owns the
 * pidfile — the dialog host never learns it is a dialog (it is a
 * plain --app host), so it writes no pidfile of its own. A stale
 * pidfile (dead pid) counts as closed, like the shell pidfile. */

#define DIALOG_BUNDLE "/usr/share/sevyn/shell/dialog.hbc"

static int dialog_pid_file(const char *kind, char *out, size_t out_size)
{
    if (snprintf(out, out_size, "/run/sevyn-dialog-%s.pid", kind) >=
        (int)out_size)
        return -1;
    return 0;
}

static pid_t dialog_pid(const char *kind)
{
    char path[64];
    if (dialog_pid_file(kind, path, sizeof(path)) != 0)
        return -1;
    char *text = read_file_cap(path, 64);
    if (!text)
        return -1;
    pid_t pid = (pid_t)atoi(text);
    free(text);
    if (pid <= 0)
        return -1;
    if (kill(pid, 0) != 0)
        return -1;
    return pid;
}

static int cmd_dialog(int argc, char **argv)
{
    if (argc != 3)
        return usage();
    const char *kind;
    const char *app_id;
    const char *name;
    const char *permissions = "cli.exec";
    if (strcmp(argv[2], "about") == 0) {
        kind = "about";
        app_id = "sevyn-about";
        name = "About This SevynOS";
    } else if (strcmp(argv[2], "force-quit") == 0) {
        kind = "force-quit";
        app_id = "sevyn-force-quit";
        name = "Force Quit";
    } else if (strcmp(argv[2], "incall") == 0) {
        // Notifications: the centred in-call card. The dialog reads
        // the call id from the `calls.activeCall` status key (read on
        // mount, subscribed for changes), and the host gates status
        // reads on `status.read` — without it the snapshot is empty,
        // the call id is "", and every effect early-returns (no
        // timer, no caller name, no call-ended handling). So the
        // incall kind spawns with cli.exec,status.read; the other
        // dialogs stay cli.exec only. The overlay answers before
        // launching; End runs `sevyn comms hangup`.
        kind = "incall";
        app_id = "sevyn-incall";
        name = "In Call";
        permissions = "cli.exec,status.read";
    } else {
        return usage();
    }
    if (access(DIALOG_BUNDLE, R_OK) != 0) {
        fprintf(stderr,
                "error: dialog bundle not installed (%s)\n",
                DIALOG_BUNDLE);
        return 1;
    }
    pid_t pid = dialog_pid(kind);
    if (pid >= 0) {
        printf("dialog already open (pid %d)\n", (int)pid);
        return 0;
    }
    pid_t child = fork();
    if (child < 0) {
        fprintf(stderr, "error: cannot fork for the dialog host: %s\n",
                strerror(errno));
        return 1;
    }
    if (child == 0) {
        setsid();
        int nullfd = open("/dev/null", O_RDONLY);
        if (nullfd >= 0)
            dup2(nullfd, STDIN_FILENO);
        int consolefd = open("/dev/console", O_WRONLY);
        if (consolefd >= 0) {
            dup2(consolefd, STDOUT_FILENO);
            dup2(consolefd, STDERR_FILENO);
        }
        execl(SHELL_BIN, SHELL_BIN,
              "--bundle", DIALOG_BUNDLE,
              "--width", "400", "--height", "560",
              "--app", app_id,
              "--name", name,
              "--permissions", permissions,
              (char *)NULL);
        _exit(127);
    }
    {
        char path[64];
        if (dialog_pid_file(kind, path, sizeof(path)) == 0) {
            FILE *f = fopen(path, "w");
            if (f) {
                fprintf(f, "%d\n", (int)child);
                fclose(f);
            }
        }
    }
    printf("dialog %s started (pid %d, detached)\n", kind, (int)child);
    return 0;
}

/* ------------------------------------------------------------------ */
/* id — Sevyn ID account record + `sevyn id` verbs (Sevyn ID PR 1)   */
/* ------------------------------------------------------------------ */

/* The account record lives OUTSIDE /data/settings.json (world-
 * readable plain JSON): a root-only record at /data/sevynid.json,
 * mode 0600, JSON, v=1. Format:
 *   {"v":1,"handle":"…","email":"…","email_verified":true,
 *    "access_token":"…","refresh_token":"…","id_token":"…",
 *    "expires_at":<unix>,"token_type":"Bearer",
 *    "scope":"openid profile email offline_access"}
 * expires_at is now + expires_in − 60 s (skew margin). Only the
 * `sevyn id` verbs read or write it; the shell/Settings call
 * `sevyn id status` + `sevyn settings get sevynIdHandle` and never
 * read the file. Writes are atomic temp + rename in the same
 * directory (the lock record's pattern); reads retry and fail
 * CLOSED (unreadable/corrupt/expired → signed-out, never a crash).
 * Every string field is charset-validated before it reaches the
 * writer (tokens: printable, no '"' or '\\', no spaces; email /
 * scope: printable, spaces allowed, no '"' or '\\'; handle: the
 * settings validator), so the writer interpolates plain %s into
 * the JSON — the same invariant as the settings writer.
 *
 * The pending login (PKCE verifier + state + created-at) lives in
 * /data/sevynid-pending, mode 0600, 10-minute expiry, single
 * pending login (a second `begin` overwrites). It is deleted on a
 * successful exchange and on a state mismatch; on any other
 * exchange failure it is kept when the code was never delivered
 * (transport failure — retry is possible) and deleted once the
 * server answered (the code is spent either way).
 *
 * The exchange does not happen in JS: the shell has no fetch/XHR
 * and `sevyn net fetch` now speaks HTTPS too (TLS transport,
 * 2026-12-06), while Zitadel's token endpoint is HTTPS-only.
 * The verbs below own PKCE, the TLS POST,
 * and the record. TLS is OpenSSL with CA + hostname verification
 * mandatory (SSL_set1_host — SNI alone does not verify the name);
 * there is no insecure mode. Plain http:// is the loopback mock
 * only (plus the QEMU host gateway 10.0.2.2, the m-onboarding ID
 * walk's mock address): the mock is reachable only when
 * SEVYN_ID_ISSUER points at it, so a user device can never
 * accidentally hit the mock, and an http:// URL to a real host is
 * refused rather than sending the code and the tokens in the clear.
 *
 * Env overrides (the SEVYN_SETTINGS_PATH / SEVYN_LOCK_RECORD_PATH
 * pattern): SEVYN_ID_ISSUER (default https://auth.sevynid.com, no
 * trailing slash), SEVYN_ID_CA_BUNDLE (default
 * /etc/ssl/certs/ca-certificates.crt), SEVYN_ID_CLIENT_ID (default
 * the registered SevynOS client — a public client ID, not a
 * secret; the env override is the test hook),
 * SEVYN_ID_RECORD_PATH, SEVYN_ID_PENDING_PATH (tests).
 *
 * Never log a secret: the verbs print handle=/verified=/
 * expires_in= only. The exchange takes the code as an argument and
 * never logs it; the verifier lives only in the pending record. */

/* Forward declaration: the base64 decoder lives in the AI relay
 * section further down (the lock section forward-declares
 * ai_relay_sha256 / ai_relay_hex the same way). */
static int ai_relay_b64_decode(const char *in, unsigned char *out,
                               size_t cap, size_t *out_len);

#define SEVYN_ID_RECORD_DEFAULT "/data/sevynid.json"
#define SEVYN_ID_PENDING_DEFAULT "/data/sevynid-pending"
#define SEVYN_ID_ISSUER_DEFAULT "https://auth.sevynid.com"
#define SEVYN_ID_CA_BUNDLE_DEFAULT "/etc/ssl/certs/ca-certificates.crt"
/* The registered SevynOS client (Zitadel project "SevynOS ID",
 * registered 2026-12-02, DESIGN.md §7.2). A public client ID is
 * not a secret — it is the build constant `begin` builds its
 * authorize URL with; the env override stays as the test hook
 * (test-sevynid.py / the flow test use mock clients). */
#define SEVYN_ID_CLIENT_ID_DEFAULT "402176150371041283"
#define SEVYN_ID_REDIRECT_URI "http://127.0.0.1:8765/callback"
#define SEVYN_ID_RECORD_VERSION 1
#define SEVYN_ID_PENDING_TTL 600
#define SEVYN_ID_SKEW_MARGIN 60
#define SEVYN_ID_READ_RETRIES 3
#define SEVYN_ID_RESP_CAP 32768
/* A stored token is at most 8191 chars; percent-encoding can
 * triple it, so encoded-token buffers are 3x + 1. */
#define SEVYN_ID_TOKEN_ENC_CAP 24576
/* Zitadel client IDs are ~18 digits; 128 is generous headroom. */
#define SEVYN_ID_CLIENT_ID_MAX 128

static const char *sevyn_id_record_path(void)
{
    return env_or("SEVYN_ID_RECORD_PATH", SEVYN_ID_RECORD_DEFAULT);
}

static const char *sevyn_id_pending_path(void)
{
    return env_or("SEVYN_ID_PENDING_PATH", SEVYN_ID_PENDING_DEFAULT);
}

static const char *sevyn_id_issuer(void)
{
    return env_or("SEVYN_ID_ISSUER", SEVYN_ID_ISSUER_DEFAULT);
}

static const char *sevyn_id_ca_bundle(void)
{
    return env_or("SEVYN_ID_CA_BUNDLE", SEVYN_ID_CA_BUNDLE_DEFAULT);
}

static const char *sevyn_id_client_id(void)
{
    return env_or("SEVYN_ID_CLIENT_ID", SEVYN_ID_CLIENT_ID_DEFAULT);
}

/* The client ID, validated: non-empty and within the cap (Zitadel
 * IDs are ~18 digits). Returns NULL when too long (the registered
 * default keeps it non-empty). */
static const char *sevyn_id_client_id_checked(void)
{
    const char *id = sevyn_id_client_id();
    if (!*id || strlen(id) > SEVYN_ID_CLIENT_ID_MAX)
        return NULL;
    return id;
}

/* Issuer with trailing slashes stripped (an env override with one
 * must not produce a double slash in the endpoint URLs). */
static int sevyn_id_issuer_trimmed(char *out, size_t cap)
{
    const char *issuer = sevyn_id_issuer();
    size_t n = strlen(issuer);
    while (n > 0 && issuer[n - 1] == '/')
        n--;
    if (n == 0 || n >= cap)
        return -1;
    memcpy(out, issuer, n);
    out[n] = '\0';
    return 0;
}

/* Full endpoint URL: <issuer><path>. The paths are the standard
 * Zitadel paths (DESIGN.md §2.4) — confirmed against discovery at
 * registration time; the build follows discovery, not this list,
 * if a path ever differs. */
static int sevyn_id_endpoint(const char *path, char *out, size_t cap)
{
    char issuer[512];
    if (sevyn_id_issuer_trimmed(issuer, sizeof(issuer)) != 0)
        return -1;
    if (strncmp(issuer, "https://", 8) != 0 &&
        strncmp(issuer, "http://", 7) != 0)
        return -1;
    if (snprintf(out, cap, "%s%s", issuer, path) >= (int)cap)
        return -1;
    return 0;
}

/* Random bytes from /dev/urandom (the lock salt's source). */
static int sevyn_id_random_bytes(unsigned char *buf, size_t n)
{
    FILE *f = fopen("/dev/urandom", "r");
    if (!f)
        return -1;
    size_t got = fread(buf, 1, n, f);
    fclose(f);
    return got == n ? 0 : -1;
}

/* Base64url encode, no padding (32 bytes -> 43 chars, 16 -> 22).
 * Returns 0 on success, -1 when the output does not fit. */
static int sevyn_id_b64url_encode(const unsigned char *in, size_t len,
                                  char *out, size_t cap)
{
    static const char tbl[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    size_t pad = (3 - (len % 3)) % 3;
    size_t need = ((len + 2) / 3) * 4 - pad;
    if (cap < need + 1)
        return -1;
    size_t o = 0;
    for (size_t i = 0; i < len; i += 3) {
        unsigned int v = (unsigned int)in[i] << 16;
        if (i + 1 < len)
            v |= (unsigned int)in[i + 1] << 8;
        if (i + 2 < len)
            v |= in[i + 2];
        out[o++] = tbl[(v >> 18) & 63];
        out[o++] = tbl[(v >> 12) & 63];
        if (i + 1 < len)
            out[o++] = tbl[(v >> 6) & 63];
        if (i + 2 < len)
            out[o++] = tbl[v & 63];
    }
    out[o] = '\0';
    return 0;
}

/* Base64url decode (translates -_ to +/, pads, reuses the relay's
 * strict base64 decoder). Returns 0 and sets *out_len, or -1. */
static int sevyn_id_b64url_decode(const char *in, unsigned char *out,
                                  size_t cap, size_t *out_len)
{
    size_t ilen = strlen(in);
    if (ilen == 0 || ilen > 8192)
        return -1;
    size_t padded = ((ilen + 3) / 4) * 4;
    char *tmp = malloc(padded + 1);
    if (!tmp)
        return -1;
    for (size_t i = 0; i < ilen; i++) {
        char c = in[i];
        if (c == '-')
            tmp[i] = '+';
        else if (c == '_')
            tmp[i] = '/';
        else
            tmp[i] = c;
    }
    for (size_t i = ilen; i < padded; i++)
        tmp[i] = '=';
    tmp[padded] = '\0';
    int rc = ai_relay_b64_decode(tmp, out, cap, out_len);
    free(tmp);
    return rc;
}

/* Percent-encode for application/x-www-form-urlencoded bodies and
 * authorize-query values: everything outside the unreserved set
 * becomes %XX. Returns 0, or -1 when the output does not fit. */
static int sevyn_id_url_encode(const char *src, char *dst, size_t cap)
{
    static const char hexd[] = "0123456789ABCDEF";
    size_t o = 0;
    for (const unsigned char *p = (const unsigned char *)src; *p; p++) {
        unsigned char c = *p;
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
            (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' ||
            c == '~') {
            if (o + 1 >= cap)
                return -1;
            dst[o++] = (char)c;
        } else {
            if (o + 3 >= cap)
                return -1;
            dst[o++] = '%';
            dst[o++] = hexd[(c >> 4) & 0xf];
            dst[o++] = hexd[c & 0xf];
        }
    }
    if (o >= cap)
        return -1;
    dst[o] = '\0';
    return 0;
}

/* JSON number / boolean after a "key": (the record and the token
 * response are both flat JSON the verbs write themselves, so a
 * small scanner is enough — the same shape as json_string_after). */
static int sevyn_id_json_long(const char *text, const char *key, long *out)
{
    const char *p = strstr(text, key);
    if (!p)
        return -1;
    p = strchr(p + strlen(key), ':');
    if (!p)
        return -1;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    char *end = NULL;
    long v = strtol(p, &end, 10);
    if (end == p)
        return -1;
    *out = v;
    return 0;
}

static int sevyn_id_json_bool(const char *text, const char *key, int *out)
{
    const char *p = strstr(text, key);
    if (!p)
        return -1;
    p = strchr(p + strlen(key), ':');
    if (!p)
        return -1;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    if (strncmp(p, "true", 4) == 0) {
        *out = 1;
        return 0;
    }
    if (strncmp(p, "false", 5) == 0) {
        *out = 0;
        return 0;
    }
    return -1;
}

/* Directory part of a path (".", "/" or the prefix before the
 * last '/'). */
static int sevyn_id_dir_of(const char *path, char *dir, size_t cap)
{
    const char *slash = strrchr(path, '/');
    if (!slash)
        return snprintf(dir, cap, ".") >= (int)cap ? -1 : 0;
    if (slash == path)
        return snprintf(dir, cap, "/") >= (int)cap ? -1 : 0;
    if ((size_t)(slash - path) >= cap)
        return -1;
    snprintf(dir, cap, "%.*s", (int)(slash - path), path);
    return 0;
}

/* Atomic write of `text` (NUL-terminated) to `path`: temp file
 * (0600 from creation) in the same directory, fsync, rename over
 * the record, fsync the directory. A crash mid-write leaves the
 * old record or no record — never a half-written one. Shared by
 * the pending record and the token record. */
static int sevyn_id_atomic_write(const char *path, const char *tmp_name,
                                 const char *text)
{
    char dir[PATH_MAX];
    if (sevyn_id_dir_of(path, dir, sizeof(dir)) != 0)
        return -1;
    if (lock_mkdir_p(dir) != 0) {
        fprintf(stderr, "error: cannot create %s: %s\n", dir,
                strerror(errno));
        return -1;
    }
    char tmp_path[PATH_MAX + 32];
    snprintf(tmp_path, sizeof(tmp_path), "%s/%s.%ld", dir, tmp_name,
             (long)getpid());
    int fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) {
        fprintf(stderr, "error: cannot write %s: %s\n", tmp_path,
                strerror(errno));
        return -1;
    }
    size_t len = strlen(text);
    ssize_t w = write(fd, text, len);
    if (w != (ssize_t)len || fsync(fd) != 0 || fchmod(fd, 0600) != 0 ||
        close(fd) != 0) {
        close(fd);
        unlink(tmp_path);
        fprintf(stderr, "error: cannot write %s: %s\n", tmp_path,
                strerror(errno));
        return -1;
    }
    if (rename(tmp_path, path) != 0) {
        unlink(tmp_path);
        fprintf(stderr, "error: cannot write %s: %s\n", path,
                strerror(errno));
        return -1;
    }
    int dfd = open(dir, O_RDONLY);
    if (dfd >= 0) {
        (void)fsync(dfd);
        close(dfd);
    }
    return 0;
}

/* --- pending login record ----------------------------------------- */

typedef struct {
    long created_at;
    char state[24];    /* 16 random bytes, base64url, 22 chars */
    char verifier[44]; /* 32 random bytes, base64url, 43 chars */
} sevyn_id_pending_t;

static int sevyn_id_b64url_chars(const char *s)
{
    for (const char *p = s; *p; p++) {
        char c = *p;
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '-' || c == '_'))
            return 0;
    }
    return 1;
}

/* Strict parse: exactly the four lines, in order, version 1, exact
 * field lengths. Anything else is corrupt. */
static int sevyn_id_parse_pending(const char *text,
                                  sevyn_id_pending_t *pend)
{
    char v[16], created[32], state[32], verifier[64];
    char extra = '\0';
    int n = sscanf(text,
                   "v=%15s\ncreated_at=%31s\nstate=%31s\nverifier=%63s%c",
                   v, created, state, verifier, &extra);
    if (n != 4)
        return -1;
    if (strcmp(v, "1") != 0)
        return -1;
    char *end = NULL;
    long ts = strtol(created, &end, 10);
    if (!end || *end != '\0' || ts <= 0)
        return -1;
    if (strlen(state) != 22 || !sevyn_id_b64url_chars(state))
        return -1;
    if (strlen(verifier) != 43 || !sevyn_id_b64url_chars(verifier))
        return -1;
    pend->created_at = ts;
    snprintf(pend->state, sizeof(pend->state), "%s", state);
    snprintf(pend->verifier, sizeof(pend->verifier), "%s", verifier);
    return 0;
}

/* Read the pending record. Returns 0 and fills *pend when a valid
 * record exists; 1 when there is no record (missing file — not an
 * error); -1 when the file exists but cannot be read or parsed,
 * after retries; -2 when the record is past its 10-minute expiry. */
static int sevyn_id_read_pending(sevyn_id_pending_t *pend)
{
    const char *path = sevyn_id_pending_path();
    for (int attempt = 0; attempt < SEVYN_ID_READ_RETRIES; attempt++) {
        char *text = read_file_cap(path, 1024);
        if (!text) {
            if (errno == ENOENT || access(path, F_OK) != 0)
                return 1;
            struct timespec nap = { .tv_sec = 0, .tv_nsec = 20000000L };
            nanosleep(&nap, NULL);
            continue;
        }
        int rc = sevyn_id_parse_pending(text, pend);
        free(text);
        if (rc == 0) {
            if (pend->created_at + SEVYN_ID_PENDING_TTL <=
                (long)time(NULL))
                return -2;
            return 0;
        }
        /* Present but unparseable: a torn write cannot produce
         * this (writes are atomic rename), so it is corruption,
         * not a race — retry once in case a rename landed mid-
         * read, then fail closed. */
        struct timespec nap = { .tv_sec = 0, .tv_nsec = 20000000L };
        nanosleep(&nap, NULL);
    }
    return -1;
}

static int sevyn_id_write_pending(const sevyn_id_pending_t *pend)
{
    char text[256];
    int len = snprintf(text, sizeof(text),
                       "v=%d\ncreated_at=%ld\nstate=%s\nverifier=%s\n",
                       SEVYN_ID_RECORD_VERSION, pend->created_at,
                       pend->state, pend->verifier);
    if (len < 0 || (size_t)len >= sizeof(text))
        return -1;
    return sevyn_id_atomic_write(sevyn_id_pending_path(),
                                 ".sevynid-pending.tmp", text);
}

/* --- token record --------------------------------------------------- */

typedef struct {
    char *handle;
    char *email;
    int email_verified;
    char *access_token;
    char *refresh_token;
    char *id_token;
    long expires_at;
    char *token_type;
    char *scope;
} sevyn_id_record_t;

/* Wipe the secrets before freeing: the tokens must not linger in
 * freed heap. */
static void sevyn_id_free_record(sevyn_id_record_t *rec)
{
    if (rec->access_token) {
        lock_wipe(rec->access_token, strlen(rec->access_token));
        free(rec->access_token);
    }
    if (rec->refresh_token) {
        lock_wipe(rec->refresh_token, strlen(rec->refresh_token));
        free(rec->refresh_token);
    }
    if (rec->id_token) {
        lock_wipe(rec->id_token, strlen(rec->id_token));
        free(rec->id_token);
    }
    free(rec->handle);
    free(rec->email);
    free(rec->token_type);
    free(rec->scope);
    memset(rec, 0, sizeof(*rec));
}

/* Token charset: printable, no '"' or '\\' (the writer
 * interpolates plain %s), no spaces. Covers JWTs and Zitadel's
 * opaque refresh tokens; anything else is refused at the write. */
static int sevyn_id_token_chars(const char *s, size_t max_len)
{
    size_t n = strlen(s);
    if (n == 0 || n > max_len)
        return 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x21 || c > 0x7e || c == '"' || c == '\\')
            return 0;
    }
    return 1;
}

/* Printable string, spaces allowed (email / scope — the scope
 * "openid profile email offline_access" has spaces), no '"' or
 * '\\'. Empty is allowed (an absent email claim stores as ""). */
static int sevyn_id_printable_chars(const char *s, size_t max_len)
{
    size_t n = strlen(s);
    if (n > max_len)
        return 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x20 || c > 0x7e || c == '"' || c == '\\')
            return 0;
    }
    return 1;
}

/* Strict parse: version 1, handle + all three tokens present and
 * well-formed, expires_at present. email / token_type / scope
 * default when absent. Anything else is corrupt. */
static int sevyn_id_parse_record(const char *text, sevyn_id_record_t *rec)
{
    long v = 0, expires_at = 0;
    if (sevyn_id_json_long(text, "\"v\"", &v) != 0 ||
        v != SEVYN_ID_RECORD_VERSION)
        return -1;
    rec->handle = json_string_after(text, NULL, "\"handle\"");
    rec->email = json_string_after(text, NULL, "\"email\"");
    rec->access_token = json_string_after(text, NULL, "\"access_token\"");
    rec->refresh_token =
        json_string_after(text, NULL, "\"refresh_token\"");
    rec->id_token = json_string_after(text, NULL, "\"id_token\"");
    rec->token_type = json_string_after(text, NULL, "\"token_type\"");
    rec->scope = json_string_after(text, NULL, "\"scope\"");
    if (!rec->handle || !*rec->handle ||
        !valid_sevyn_id_handle(rec->handle))
        goto fail;
    if (!rec->access_token ||
        !sevyn_id_token_chars(rec->access_token, 8191))
        goto fail;
    if (!rec->refresh_token ||
        !sevyn_id_token_chars(rec->refresh_token, 8191))
        goto fail;
    if (!rec->id_token || !sevyn_id_token_chars(rec->id_token, 8191))
        goto fail;
    if (sevyn_id_json_long(text, "\"expires_at\"", &expires_at) != 0 ||
        expires_at <= 0)
        goto fail;
    rec->expires_at = expires_at;
    if (!rec->email)
        rec->email = strdup("");
    if (!rec->token_type)
        rec->token_type = strdup("Bearer");
    if (!rec->scope)
        rec->scope = strdup("");
    int verified = 0;
    if (sevyn_id_json_bool(text, "\"email_verified\"", &verified) == 0)
        rec->email_verified = verified;
    else
        rec->email_verified = 0;
    return 0;
fail:
    sevyn_id_free_record(rec);
    return -1;
}

/* Read the record. Returns 0 and fills *rec when a valid record
 * exists; 1 when there is no record (missing file — not an error);
 * -1 when the file exists but cannot be read or parsed, after
 * retries (fail closed: the caller treats this as signed-out). */
static int sevyn_id_read_record(sevyn_id_record_t *rec)
{
    const char *path = sevyn_id_record_path();
    memset(rec, 0, sizeof(*rec));
    for (int attempt = 0; attempt < SEVYN_ID_READ_RETRIES; attempt++) {
        char *text = read_file_cap(path, 32768);
        if (!text) {
            if (errno == ENOENT || access(path, F_OK) != 0)
                return 1;
            struct timespec nap = { .tv_sec = 0, .tv_nsec = 20000000L };
            nanosleep(&nap, NULL);
            continue;
        }
        int rc = sevyn_id_parse_record(text, rec);
        free(text);
        if (rc == 0)
            return 0;
        struct timespec nap = { .tv_sec = 0, .tv_nsec = 20000000L };
        nanosleep(&nap, NULL);
    }
    return -1;
}

/* Write the record (atomic). Every field is length- and charset-
 * checked first, so the plain-%s interpolation cannot break the
 * JSON — the same invariant as the settings writer. */
static int sevyn_id_write_record(const sevyn_id_record_t *rec)
{
    if (!rec->handle || !valid_sevyn_id_handle(rec->handle))
        return -1;
    if (!rec->email || !sevyn_id_printable_chars(rec->email, 256))
        return -1;
    if (!rec->access_token ||
        !sevyn_id_token_chars(rec->access_token, 8191))
        return -1;
    if (!rec->refresh_token ||
        !sevyn_id_token_chars(rec->refresh_token, 8191))
        return -1;
    if (!rec->id_token || !sevyn_id_token_chars(rec->id_token, 8191))
        return -1;
    if (!rec->token_type || strlen(rec->token_type) > 32 ||
        !sevyn_id_token_chars(rec->token_type, 32))
        return -1;
    if (!rec->scope || !sevyn_id_printable_chars(rec->scope, 256))
        return -1;
    if (rec->expires_at <= 0)
        return -1;
    char *text = malloc(32768);
    if (!text)
        return -1;
    int len = snprintf(text, 32768,
                       "{\"v\":%d,\"handle\":\"%s\",\"email\":\"%s\","
                       "\"email_verified\":%s,"
                       "\"access_token\":\"%s\",\"refresh_token\":\"%s\","
                       "\"id_token\":\"%s\",\"expires_at\":%ld,"
                       "\"token_type\":\"%s\",\"scope\":\"%s\"}\n",
                       SEVYN_ID_RECORD_VERSION, rec->handle, rec->email,
                       rec->email_verified ? "true" : "false",
                       rec->access_token, rec->refresh_token,
                       rec->id_token, rec->expires_at, rec->token_type,
                       rec->scope);
    if (len < 0 || len >= 32768) {
        free(text);
        return -1;
    }
    int rc = sevyn_id_atomic_write(sevyn_id_record_path(),
                                   ".sevynid.json.tmp", text);
    free(text);
    return rc;
}

/* --- ID token claims -------------------------------------------------- */

/* The handle comes from the ID token's `preferred_username` claim
 * (Stalwart directory: claimUsername preferred_username,
 * usernameDomain sevynid.com) — never a hardcoded handle. The
 * signature is not verified here: the token arrives over a
 * CA+hostname-verified TLS POST to the token endpoint, which is
 * the trust anchor for this exchange (the same trust model as the
 * token endpoint itself). */
static int sevyn_id_jwt_claims(const char *id_token, char *handle,
                               size_t handle_cap, char *email,
                               size_t email_cap, int *email_verified)
{
    const char *dot1 = strchr(id_token, '.');
    if (!dot1)
        return -1;
    const char *dot2 = strchr(dot1 + 1, '.');
    if (!dot2)
        return -1;
    size_t plen = (size_t)(dot2 - (dot1 + 1));
    if (plen == 0 || plen > 4096)
        return -1;
    char seg[4097];
    memcpy(seg, dot1 + 1, plen);
    seg[plen] = '\0';
    unsigned char json[4096];
    size_t jlen = 0;
    if (sevyn_id_b64url_decode(seg, json, sizeof(json) - 1, &jlen) != 0)
        return -1;
    json[jlen] = '\0';
    char *h = json_string_after((const char *)json, NULL,
                                "\"preferred_username\"");
    if (!h || !*h || !valid_sevyn_id_handle(h)) {
        free(h);
        return -1;
    }
    if (strlen(h) >= handle_cap) {
        free(h);
        return -1;
    }
    snprintf(handle, handle_cap, "%s", h);
    free(h);
    char *e = json_string_after((const char *)json, NULL, "\"email\"");
    if (e) {
        /* Printable, no '"' or '\\' — the record writer
         * interpolates plain %s. Anything else stores as "". */
        int ok = strlen(e) < email_cap;
        for (const char *p = e; ok && *p; p++) {
            unsigned char c = (unsigned char)*p;
            if (c < 0x21 || c > 0x7e || c == '"' || c == '\\')
                ok = 0;
        }
        if (ok)
            snprintf(email, email_cap, "%s", e);
        else
            email[0] = '\0';
        free(e);
    } else {
        email[0] = '\0';
    }
    int verified = 0;
    if (sevyn_id_json_bool((const char *)json, "\"email_verified\"",
                           &verified) == 0)
        *email_verified = verified;
    else
        *email_verified = 0;
    return 0;
}

/* --- HTTP(S) POST ------------------------------------------------------- */

/* Write the whole buffer over the plain socket or the TLS session. */
static int sevyn_id_conn_write(SSL *ssl, int fd, const char *buf,
                               size_t len)
{
    size_t off = 0;
    while (off < len) {
        ssize_t n;
        if (ssl)
            n = SSL_write(ssl, buf + off, (int)(len - off));
        else
            n = send(fd, buf + off, len - off, 0);
        if (n <= 0)
            return -1;
        off += (size_t)n;
    }
    return 0;
}

/* POST a form body to an http(s) URL; the response BODY lands in
 * resp (cap bytes). Returns 0 with *status_out set on any HTTP
 * response (even 4xx/5xx — the caller decides); -1 on transport
 * or TLS failure, with the reason in errbuf (never any secret).
 * The response cap is 32 KB: token responses are a few KB, and a
 * body over the cap fails rather than truncating into a
 * half-parsed JSON. A chunked body is refused rather than
 * mis-decoded (the token endpoint sends Content-Length). */
static int sevyn_id_post(const char *url, const char *body, char *resp,
                         size_t cap, int *status_out, char *errbuf,
                         size_t errcap)
{
    int use_tls = 0;
    const char *rest = NULL;
    if (strncmp(url, "https://", 8) == 0) {
        use_tls = 1;
        rest = url + 8;
    } else if (strncmp(url, "http://", 7) == 0) {
        use_tls = 0;
        rest = url + 7;
    } else {
        snprintf(errbuf, errcap, "unsupported URL scheme");
        return -1;
    }
    const char *slash = strchr(rest, '/');
    char hostport[256];
    const char *path = "/";
    if (slash) {
        size_t hlen = (size_t)(slash - rest);
        if (hlen >= sizeof(hostport)) {
            snprintf(errbuf, errcap, "host too long");
            return -1;
        }
        memcpy(hostport, rest, hlen);
        hostport[hlen] = '\0';
        path = slash;
    } else {
        if (strlen(rest) >= sizeof(hostport)) {
            snprintf(errbuf, errcap, "host too long");
            return -1;
        }
        snprintf(hostport, sizeof(hostport), "%s", rest);
    }
    char host[256];
    char portstr[16];
    snprintf(portstr, sizeof(portstr), "%s", use_tls ? "443" : "80");
    const char *colon = strrchr(hostport, ':');
    if (colon && colon != hostport) {
        size_t hlen = (size_t)(colon - hostport);
        if (hlen >= sizeof(host)) {
            snprintf(errbuf, errcap, "host too long");
            return -1;
        }
        memcpy(host, hostport, hlen);
        host[hlen] = '\0';
        snprintf(portstr, sizeof(portstr), "%s", colon + 1);
    } else {
        snprintf(host, sizeof(host), "%s", hostport);
    }
    /* Plain HTTP is the loopback mock only: the live IdP is HTTPS,
     * and an http:// URL to a real host would send the code and
     * the tokens in the clear. The one exception is 10.0.2.2 — the
     * QEMU user-networking host gateway (slirp): the m-onboarding
     * ID walk points SEVYN_ID_ISSUER at the host mock there
     * (sevyn.idissuer= on the kernel cmdline, check-only). The
     * issuer must still explicitly point at it — a production
     * issuer is https://auth.sevynid.com, never http://10.0.2.2 —
     * so no device can accidentally cleartext to a real host. */
    if (!use_tls && strcmp(host, "127.0.0.1") != 0 &&
        strcmp(host, "localhost") != 0 && strcmp(host, "::1") != 0 &&
        strcmp(host, "10.0.2.2") != 0) {
        snprintf(errbuf, errcap, "http:// is for the loopback mock only");
        return -1;
    }
    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    struct addrinfo *res = NULL;
    if (getaddrinfo(host, portstr, &hints, &res) != 0 || !res) {
        snprintf(errbuf, errcap, "cannot resolve %.100s", host);
        return -1;
    }
    int fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd < 0) {
        freeaddrinfo(res);
        snprintf(errbuf, errcap, "socket failed");
        return -1;
    }
    struct timeval tv = { .tv_sec = 8, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(fd, res->ai_addr, res->ai_addrlen) != 0) {
        snprintf(errbuf, errcap, "cannot connect to %.100s:%.10s", host,
                 portstr);
        close(fd);
        freeaddrinfo(res);
        return -1;
    }
    freeaddrinfo(res);
    SSL_CTX *ctx = NULL;
    SSL *ssl = NULL;
    if (use_tls) {
        ctx = SSL_CTX_new(TLS_client_method());
        if (!ctx) {
            snprintf(errbuf, errcap, "cannot create TLS context");
            close(fd);
            return -1;
        }
        /* CA + hostname verification, mandatory, no insecure mode:
         * the CA bundle is loaded explicitly (OpenSSL's
         * compiled-in default paths do not exist in the image —
         * the same lesson as muse-ai.c), and SSL_set1_host makes
         * verification check the hostname against the certificate
         * (muse-ai sets SNI only, which does not verify the name).
         * A failure aborts the handshake — fail-closed, never an
         * unverified POST. */
        SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
        if (SSL_CTX_load_verify_locations(ctx, sevyn_id_ca_bundle(),
                                          NULL) != 1) {
            snprintf(errbuf, errcap, "cannot load CA bundle %s",
                     sevyn_id_ca_bundle());
            SSL_CTX_free(ctx);
            close(fd);
            return -1;
        }
        ssl = SSL_new(ctx);
        if (!ssl) {
            snprintf(errbuf, errcap, "cannot create TLS session");
            SSL_CTX_free(ctx);
            close(fd);
            return -1;
        }
        SSL_set_fd(ssl, fd);
        SSL_set_tlsext_host_name(ssl, host);
        if (SSL_set1_host(ssl, host) != 1) {
            snprintf(errbuf, errcap, "cannot set TLS hostname");
            SSL_free(ssl);
            SSL_CTX_free(ctx);
            close(fd);
            return -1;
        }
        if (SSL_connect(ssl) != 1) {
            snprintf(errbuf, errcap, "TLS handshake failed");
            SSL_free(ssl);
            SSL_CTX_free(ctx);
            close(fd);
            return -1;
        }
    }
    char req[8192];
    int reqlen = snprintf(
        req, sizeof(req),
        "POST %s HTTP/1.1\r\nHost: %s\r\n"
        "Content-Type: application/x-www-form-urlencoded\r\n"
        "Content-Length: %zu\r\nConnection: close\r\n\r\n%s",
        path, hostport, strlen(body), body);
    if (reqlen < 0 || (size_t)reqlen >= sizeof(req)) {
        snprintf(errbuf, errcap, "request too long");
        if (ssl) {
            SSL_shutdown(ssl);
            SSL_free(ssl);
            SSL_CTX_free(ctx);
        }
        close(fd);
        return -1;
    }
    if (sevyn_id_conn_write(ssl, fd, req, (size_t)reqlen) != 0) {
        snprintf(errbuf, errcap, "cannot send request");
        if (ssl) {
            SSL_shutdown(ssl);
            SSL_free(ssl);
            SSL_CTX_free(ctx);
        }
        close(fd);
        return -1;
    }
    size_t got = 0;
    for (;;) {
        if (got >= cap - 1) {
            snprintf(errbuf, errcap, "response over the cap");
            if (ssl) {
                SSL_shutdown(ssl);
                SSL_free(ssl);
                SSL_CTX_free(ctx);
            }
            close(fd);
            return -1;
        }
        ssize_t n;
        if (ssl)
            n = SSL_read(ssl, resp + got, (int)(cap - 1 - got));
        else
            n = recv(fd, resp + got, cap - 1 - got, 0);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (n == 0)
            break;
        got += (size_t)n;
    }
    if (ssl) {
        SSL_shutdown(ssl);
        SSL_free(ssl);
        SSL_CTX_free(ctx);
    }
    close(fd);
    resp[got] = '\0';
    int status = 0;
    if (sscanf(resp, "HTTP/%*d.%*d %d", &status) != 1 &&
        sscanf(resp, "HTTP %d", &status) != 1) {
        snprintf(errbuf, errcap, "malformed HTTP response");
        return -1;
    }
    *status_out = status;
    char *hdr_end = strstr(resp, "\r\n\r\n");
    if (!hdr_end) {
        snprintf(errbuf, errcap,
                 "malformed HTTP response (no header/body split)");
        return -1;
    }
    /* Chunked transfer: the token endpoint (Zitadel, and the mock)
     * sends Content-Length; a chunked body is refused rather than
     * mis-decoded (net fetch now decodes chunked; this POST
     * keeps refusing it — the token endpoint sends
     * Content-Length, and the refusal is the honest shape
     * for a fixed-shape token response).
     * The search is bounded to the headers (NUL at hdr_end, then
     * restored) so a "chunked" in the body cannot false-positive. */
    {
        char save = *hdr_end;
        *hdr_end = '\0';
        int chunked =
            strcasestr(resp, "transfer-encoding: chunked") != NULL;
        *hdr_end = save;
        if (chunked) {
            snprintf(errbuf, errcap, "chunked responses unsupported");
            return -1;
        }
    }
    char *body_start = hdr_end + 4;
    size_t body_len = got - (size_t)(body_start - resp);
    memmove(resp, body_start, body_len);
    resp[body_len] = '\0';
    return 0;
}

/* --- verbs ------------------------------------------------------------ */

/* `sevyn id begin [--create]`: generate the PKCE verifier (32
 * random bytes -> 43-char base64url) + S256 challenge + state (16
 * random bytes, base64url), write the pending record, print the
 * authorize URL and nothing secret. `--create` adds prompt=create
 * (the registration entry). A second `begin` overwrites the
 * pending record (single pending login). */
static int cmd_id_begin(int argc, char **argv)
{
    int create = 0;
    if (argc == 4 && strcmp(argv[3], "--create") == 0) {
        create = 1;
    } else if (argc != 3) {
        return usage();
    }
    const char *client_id = sevyn_id_client_id_checked();
    if (!client_id) {
        /* The client ID comes from the registered default
         * (DESIGN.md §7.2) unless the env override replaces it; an
         * overlong effective ID still fails loudly rather than
         * printing a URL that can never work. */
        fprintf(stderr,
                "error: Sevyn ID client ID is invalid "
                "(SEVYN_ID_CLIENT_ID overlong)\n");
        return 1;
    }
    unsigned char vbytes[32], sbytes[16];
    if (sevyn_id_random_bytes(vbytes, sizeof(vbytes)) != 0 ||
        sevyn_id_random_bytes(sbytes, sizeof(sbytes)) != 0) {
        fprintf(stderr, "error: cannot generate PKCE values\n");
        return 1;
    }
    char verifier[44], state[24], challenge[44];
    if (sevyn_id_b64url_encode(vbytes, sizeof(vbytes), verifier,
                               sizeof(verifier)) != 0 ||
        sevyn_id_b64url_encode(sbytes, sizeof(sbytes), state,
                               sizeof(state)) != 0) {
        fprintf(stderr, "error: cannot encode PKCE values\n");
        return 1;
    }
    unsigned char digest[32];
    if (ai_relay_sha256((const unsigned char *)verifier,
                        strlen(verifier), digest) != 0 ||
        sevyn_id_b64url_encode(digest, sizeof(digest), challenge,
                               sizeof(challenge)) != 0) {
        fprintf(stderr, "error: cannot compute PKCE challenge\n");
        return 1;
    }
    sevyn_id_pending_t pend;
    pend.created_at = (long)time(NULL);
    snprintf(pend.state, sizeof(pend.state), "%s", state);
    snprintf(pend.verifier, sizeof(pend.verifier), "%s", verifier);
    if (sevyn_id_write_pending(&pend) != 0) {
        lock_wipe(vbytes, sizeof(vbytes));
        lock_wipe(sbytes, sizeof(sbytes));
        lock_wipe(digest, sizeof(digest));
        lock_wipe(verifier, sizeof(verifier));
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    lock_wipe(vbytes, sizeof(vbytes));
    lock_wipe(sbytes, sizeof(sbytes));
    lock_wipe(digest, sizeof(digest));
    char issuer[512];
    if (sevyn_id_issuer_trimmed(issuer, sizeof(issuer)) != 0) {
        fprintf(stderr, "error: bad issuer\n");
        lock_wipe(verifier, sizeof(verifier));
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    char redirect_enc[128], client_enc[512], scope_enc[128];
    if (sevyn_id_url_encode(SEVYN_ID_REDIRECT_URI, redirect_enc,
                            sizeof(redirect_enc)) != 0 ||
        sevyn_id_url_encode(client_id, client_enc,
                            sizeof(client_enc)) != 0 ||
        sevyn_id_url_encode("openid profile email offline_access",
                            scope_enc, sizeof(scope_enc)) != 0) {
        fprintf(stderr, "error: cannot build the authorize URL\n");
        lock_wipe(verifier, sizeof(verifier));
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    char url[1024];
    int n = snprintf(url, sizeof(url),
                     "%s/oauth/v2/authorize?response_type=code"
                     "&client_id=%s&redirect_uri=%s&scope=%s"
                     "&state=%s&code_challenge=%s"
                     "&code_challenge_method=S256%s",
                     issuer, client_enc, redirect_enc, scope_enc, state,
                     challenge, create ? "&prompt=create" : "");
    if (n < 0 || (size_t)n >= sizeof(url)) {
        fprintf(stderr, "error: authorize URL too long\n");
        lock_wipe(verifier, sizeof(verifier));
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    /* The challenge and the state are in the URL by design (PKCE);
     * the verifier never leaves the pending record. */
    printf("authorize_url=%s\n", url);
    lock_wipe(verifier, sizeof(verifier));
    lock_wipe(&pend, sizeof(pend));
    return 0;
}

/* `sevyn id exchange <code> <state>`: verify `state` against the
 * pending record (mismatch fails closed and deletes the record),
 * POST the code + verifier to the token endpoint, write the token
 * record atomically, delete the pending record, set the display
 * handle from the ID token's preferred_username claim. Prints
 * `handle=… verified=…` only — never a token, never the code. */
static int cmd_id_exchange(const char *code, const char *state)
{
    if (strlen(code) == 0 || strlen(code) > 512 || strlen(state) == 0 ||
        strlen(state) > 64) {
        fprintf(stderr, "error: bad code or state\n");
        return 1;
    }
    for (const char *p = code; *p; p++) {
        unsigned char c = (unsigned char)*p;
        if (c <= 0x20 || c >= 0x7f) {
            fprintf(stderr, "error: bad code or state\n");
            return 1;
        }
    }
    sevyn_id_pending_t pend;
    int prc = sevyn_id_read_pending(&pend);
    if (prc == 1) {
        fprintf(stderr,
                "error: no pending login (run 'sevyn id begin' first)\n");
        return 1;
    }
    if (prc == -1) {
        fprintf(stderr, "error: pending login record is unreadable\n");
        return 1;
    }
    if (prc == -2) {
        unlink(sevyn_id_pending_path());
        fprintf(stderr,
                "error: pending login expired "
                "(run 'sevyn id begin' again)\n");
        return 1;
    }
    if (strlen(state) != strlen(pend.state) ||
        !lock_ct_equal((const unsigned char *)state,
                       (const unsigned char *)pend.state,
                       strlen(state))) {
        /* Mismatch fails closed and deletes the record; the user
         * restarts the flow (the code is single-use, so retrying
         * the same code is never the right recovery). */
        unlink(sevyn_id_pending_path());
        lock_wipe(&pend, sizeof(pend));
        fprintf(stderr,
                "error: state mismatch — restart the flow "
                "(run 'sevyn id begin' again)\n");
        return 1;
    }
    char token_url[1024];
    if (sevyn_id_endpoint("/oauth/v2/token", token_url,
                          sizeof(token_url)) != 0) {
        fprintf(stderr, "error: bad issuer\n");
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    char code_enc[2048], redirect_enc[128], client_enc[512],
        verifier_enc[128];
    const char *client_id = sevyn_id_client_id_checked();
    if (!client_id) {
        fprintf(stderr, "error: bad client ID\n");
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    if (sevyn_id_url_encode(code, code_enc, sizeof(code_enc)) != 0 ||
        sevyn_id_url_encode(SEVYN_ID_REDIRECT_URI, redirect_enc,
                            sizeof(redirect_enc)) != 0 ||
        sevyn_id_url_encode(client_id, client_enc,
                            sizeof(client_enc)) != 0 ||
        sevyn_id_url_encode(pend.verifier, verifier_enc,
                            sizeof(verifier_enc)) != 0) {
        fprintf(stderr, "error: cannot build the token request\n");
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    char body[4096];
    int blen = snprintf(body, sizeof(body),
                        "grant_type=authorization_code&code=%s"
                        "&redirect_uri=%s&client_id=%s&code_verifier=%s",
                        code_enc, redirect_enc, client_enc, verifier_enc);
    if (blen < 0 || (size_t)blen >= sizeof(body)) {
        fprintf(stderr, "error: token request too long\n");
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    char *resp = malloc(SEVYN_ID_RESP_CAP);
    if (!resp) {
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    char errbuf[256];
    int status = 0;
    if (sevyn_id_post(token_url, body, resp, SEVYN_ID_RESP_CAP, &status,
                      errbuf, sizeof(errbuf)) != 0) {
        /* Transport failure: the code was never delivered, so the
         * pending record is kept and the exchange can be retried. */
        fprintf(stderr, "error: token exchange failed: %s\n", errbuf);
        free(resp);
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    /* The server answered: the code is spent either way, so the
     * pending record goes now, before the status is even read. */
    unlink(sevyn_id_pending_path());
    if (status != 200) {
        fprintf(stderr, "error: token exchange failed (HTTP %d)\n",
                status);
        free(resp);
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    char *access = json_string_after(resp, NULL, "\"access_token\"");
    char *refresh = json_string_after(resp, NULL, "\"refresh_token\"");
    char *idtok = json_string_after(resp, NULL, "\"id_token\"");
    long expires_in = 0;
    if (!access || !*access || !refresh || !*refresh || !idtok ||
        !*idtok ||
        sevyn_id_json_long(resp, "\"expires_in\"", &expires_in) != 0 ||
        expires_in <= 0) {
        fprintf(stderr, "error: token response is missing fields\n");
        free(access);
        free(refresh);
        free(idtok);
        free(resp);
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    char handle[129], email[256];
    int verified = 0;
    if (sevyn_id_jwt_claims(idtok, handle, sizeof(handle), email,
                            sizeof(email), &verified) != 0) {
        fprintf(stderr,
                "error: cannot read the handle from the ID token\n");
        free(access);
        free(refresh);
        free(idtok);
        free(resp);
        lock_wipe(&pend, sizeof(pend));
        return 1;
    }
    sevyn_id_record_t rec;
    memset(&rec, 0, sizeof(rec));
    rec.handle = strdup(handle);
    rec.email = strdup(email);
    rec.email_verified = verified;
    rec.access_token = access;
    rec.refresh_token = refresh;
    rec.id_token = idtok;
    rec.expires_at = (long)time(NULL) + expires_in -
                     (expires_in > SEVYN_ID_SKEW_MARGIN
                          ? SEVYN_ID_SKEW_MARGIN
                          : 0);
    char *tt = json_string_after(resp, NULL, "\"token_type\"");
    if (tt && *tt) {
        rec.token_type = tt;
    } else {
        free(tt);
        rec.token_type = strdup("Bearer");
    }
    char *sc = json_string_after(resp, NULL, "\"scope\"");
    if (sc && *sc) {
        rec.scope = sc;
    } else {
        free(sc);
        rec.scope = strdup("");
    }
    free(resp);
    lock_wipe(&pend, sizeof(pend));
    if (sevyn_id_write_record(&rec) != 0) {
        fprintf(stderr, "error: cannot write the token record\n");
        sevyn_id_free_record(&rec);
        return 1;
    }
    if (settings_set_value("sevynIdHandle", handle) != 0)
        fprintf(stderr,
                "warning: could not save the display handle\n");
    printf("handle=%s verified=%d\n", handle, verified);
    sevyn_id_free_record(&rec);
    return 0;
}

/* `sevyn id status`: read the record, fail-closed. Unreadable /
 * corrupt / expired / missing all print the same signed-out line —
 * the shell polls this, so the shape never changes and no secret
 * material ever appears in it. */
static int cmd_id_status(void)
{
    sevyn_id_record_t rec;
    int rc = sevyn_id_read_record(&rec);
    if (rc != 0) {
        printf("signed_in=0 handle= verified=0 expires_in=0\n");
        return 0;
    }
    long now = (long)time(NULL);
    if (rec.expires_at <= now) {
        sevyn_id_free_record(&rec);
        printf("signed_in=0 handle= verified=0 expires_in=0\n");
        return 0;
    }
    printf("signed_in=1 handle=%s verified=%d expires_in=%ld\n",
           rec.handle, rec.email_verified, rec.expires_at - now);
    sevyn_id_free_record(&rec);
    return 0;
}

/* Sign out locally: delete the record and clear the display
 * handle. Used on every refresh failure path. */
static void sevyn_id_sign_out_local(void)
{
    unlink(sevyn_id_record_path());
    settings_set_value("sevynIdHandle", "");
}

/* `sevyn id refresh`: refresh-token grant, atomic rewrite of the
 * record. The server may rotate the refresh token and may return
 * a new ID token — both replace the stored values when present,
 * otherwise the old ones are kept. On any failure the record is
 * deleted and the display handle cleared: the user is signed out
 * and re-signs in from Settings, never stuck in an error loop. */
static int cmd_id_refresh(void)
{
    sevyn_id_record_t rec;
    int rc = sevyn_id_read_record(&rec);
    if (rc == 1) {
        fprintf(stderr, "error: not signed in\n");
        return 1;
    }
    if (rc != 0) {
        sevyn_id_sign_out_local();
        fprintf(stderr,
                "error: token record is unreadable; signed out\n");
        return 1;
    }
    char token_url[1024];
    if (sevyn_id_endpoint("/oauth/v2/token", token_url,
                          sizeof(token_url)) != 0) {
        fprintf(stderr, "error: bad issuer\n");
        sevyn_id_free_record(&rec);
        return 1;
    }
    char refresh_enc[SEVYN_ID_TOKEN_ENC_CAP], client_enc[512];
    const char *client_id = sevyn_id_client_id_checked();
    if (!client_id) {
        fprintf(stderr, "error: bad client ID\n");
        sevyn_id_free_record(&rec);
        return 1;
    }
    if (sevyn_id_url_encode(rec.refresh_token, refresh_enc,
                            sizeof(refresh_enc)) != 0 ||
        sevyn_id_url_encode(client_id, client_enc,
                            sizeof(client_enc)) != 0) {
        fprintf(stderr, "error: cannot build the refresh request\n");
        sevyn_id_free_record(&rec);
        return 1;
    }
    char *body = malloc(SEVYN_ID_TOKEN_ENC_CAP + 512);
    if (!body) {
        sevyn_id_free_record(&rec);
        return 1;
    }
    int blen = snprintf(body, SEVYN_ID_TOKEN_ENC_CAP + 512,
                        "grant_type=refresh_token&refresh_token=%s"
                        "&client_id=%s",
                        refresh_enc, client_enc);
    if (blen < 0 || blen >= SEVYN_ID_TOKEN_ENC_CAP + 512) {
        fprintf(stderr, "error: refresh request too long\n");
        free(body);
        sevyn_id_free_record(&rec);
        return 1;
    }
    char *resp = malloc(SEVYN_ID_RESP_CAP);
    if (!resp) {
        free(body);
        sevyn_id_free_record(&rec);
        return 1;
    }
    char errbuf[256];
    int status = 0;
    int post_rc = sevyn_id_post(token_url, body, resp, SEVYN_ID_RESP_CAP,
                                &status, errbuf, sizeof(errbuf));
    free(body);
    if (post_rc != 0) {
        fprintf(stderr, "error: refresh failed (%s); signed out\n",
                errbuf);
        free(resp);
        sevyn_id_free_record(&rec);
        sevyn_id_sign_out_local();
        return 1;
    }
    if (status != 200) {
        fprintf(stderr, "error: refresh failed (HTTP %d); signed out\n",
                status);
        free(resp);
        sevyn_id_free_record(&rec);
        sevyn_id_sign_out_local();
        return 1;
    }
    char *access = json_string_after(resp, NULL, "\"access_token\"");
    long expires_in = 0;
    if (!access || !*access ||
        sevyn_id_json_long(resp, "\"expires_in\"", &expires_in) != 0 ||
        expires_in <= 0) {
        fprintf(stderr,
                "error: refresh response is missing fields; signed out\n");
        free(access);
        free(resp);
        sevyn_id_free_record(&rec);
        sevyn_id_sign_out_local();
        return 1;
    }
    free(rec.access_token);
    rec.access_token = access;
    char *new_refresh =
        json_string_after(resp, NULL, "\"refresh_token\"");
    if (new_refresh && *new_refresh) {
        free(rec.refresh_token);
        rec.refresh_token = new_refresh;
    } else {
        free(new_refresh);
    }
    char *new_idtok = json_string_after(resp, NULL, "\"id_token\"");
    if (new_idtok && *new_idtok) {
        char handle[129], email[256];
        int verified = 0;
        if (sevyn_id_jwt_claims(new_idtok, handle, sizeof(handle),
                                email, sizeof(email), &verified) == 0) {
            free(rec.handle);
            rec.handle = strdup(handle);
            free(rec.email);
            rec.email = strdup(email);
            rec.email_verified = verified;
        }
        free(rec.id_token);
        rec.id_token = new_idtok;
    } else {
        free(new_idtok);
    }
    char *tt = json_string_after(resp, NULL, "\"token_type\"");
    if (tt && *tt) {
        free(rec.token_type);
        rec.token_type = tt;
    } else {
        free(tt);
    }
    char *sc = json_string_after(resp, NULL, "\"scope\"");
    if (sc && *sc) {
        free(rec.scope);
        rec.scope = sc;
    } else {
        free(sc);
    }
    rec.expires_at = (long)time(NULL) + expires_in -
                     (expires_in > SEVYN_ID_SKEW_MARGIN
                          ? SEVYN_ID_SKEW_MARGIN
                          : 0);
    free(resp);
    if (sevyn_id_write_record(&rec) != 0) {
        /* The disk still holds the old record (atomic write
         * failed before the rename); the new tokens are lost,
         * so the next refresh will fail server-side if the old
         * token was rotated — that path signs out cleanly. */
        fprintf(stderr, "error: cannot rewrite the token record\n");
        sevyn_id_free_record(&rec);
        return 1;
    }
    if (settings_set_value("sevynIdHandle", rec.handle) != 0)
        fprintf(stderr,
                "warning: could not save the display handle\n");
    printf("handle=%s verified=%d expires_in=%ld\n", rec.handle,
           rec.email_verified, rec.expires_at - (long)time(NULL));
    sevyn_id_free_record(&rec);
    return 0;
}

/* `sevyn id signout`: revoke the refresh token at the IdP, then
 * delete the record and clear the display handle. A revocation
 * failure does not block local sign-out — the record is deleted
 * regardless and the failure is reported, not hidden. */
static int cmd_id_signout(void)
{
    sevyn_id_record_t rec;
    int rc = sevyn_id_read_record(&rec);
    if (rc == 1) {
        settings_set_value("sevynIdHandle", "");
        printf("signed_out=1\n");
        return 0;
    }
    if (rc != 0) {
        sevyn_id_sign_out_local();
        printf("signed_out=1\n");
        return 0;
    }
    char revoke_url[1024];
    if (sevyn_id_endpoint("/oauth/v2/revoke", revoke_url,
                          sizeof(revoke_url)) == 0) {
        char token_enc[SEVYN_ID_TOKEN_ENC_CAP];
        if (sevyn_id_url_encode(rec.refresh_token, token_enc,
                                sizeof(token_enc)) == 0) {
            char *body = malloc(SEVYN_ID_TOKEN_ENC_CAP + 64);
            if (body) {
                snprintf(body, SEVYN_ID_TOKEN_ENC_CAP + 64,
                         "token=%s&token_type_hint=refresh_token",
                         token_enc);
                char resp[4096];
                char errbuf[256];
                int status = 0;
                if (sevyn_id_post(revoke_url, body, resp, sizeof(resp),
                                  &status, errbuf,
                                  sizeof(errbuf)) != 0) {
                    fprintf(stderr,
                            "warning: refresh-token revocation failed "
                            "(%s); signed out locally anyway\n",
                            errbuf);
                } else if (status != 200) {
                    fprintf(stderr,
                            "warning: refresh-token revocation failed "
                            "(HTTP %d); signed out locally anyway\n",
                            status);
                }
                free(body);
            }
        }
    }
    sevyn_id_free_record(&rec);
    sevyn_id_sign_out_local();
    printf("signed_out=1\n");
    return 0;
}

static int cmd_id(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "begin") == 0)
        return cmd_id_begin(argc, argv);
    if (strcmp(argv[2], "exchange") == 0) {
        if (argc != 5)
            return usage();
        return cmd_id_exchange(argv[3], argv[4]);
    }
    if (strcmp(argv[2], "status") == 0) {
        if (argc != 3)
            return usage();
        return cmd_id_status();
    }
    if (strcmp(argv[2], "refresh") == 0) {
        if (argc != 3)
            return usage();
        return cmd_id_refresh();
    }
    if (strcmp(argv[2], "signout") == 0) {
        if (argc != 3)
            return usage();
        return cmd_id_signout();
    }
    return usage();
}

/* onboarding — first-boot setup skip                                  */
/* ------------------------------------------------------------------ */

/* `sevyn onboarding skip` prints skip=1 when the kernel cmdline
 * carries sevyn.onboarding=0 (check boots, which pass it in
 * -append; UEFI boots cannot carry -append, so test images seed
 * the flag in /data/settings.json instead — see
 * v2/image/test-seed/). The shell gate asks here because
 * Sevyn.exec runs only the sevyn CLI: it cannot read
 * /proc/cmdline or env vars itself. The cmdline path honours
 * SEVYN_CMDLINE_PATH so the verb is testable off-device (same
 * pattern as SEVYN_SETTINGS_PATH). */
static const char *cmdline_path(void)
{
    return env_or("SEVYN_CMDLINE_PATH", "/proc/cmdline");
}

static int cmdline_has_token(const char *tok)
{
    char *text = read_file_cap(cmdline_path(), 4096);
    if (!text)
        return 0;
    /* Token match with boundaries: the token at the start or
       after whitespace, followed by whitespace or end (so
       xsevyn.live=1 and sevyn.live=10 never match sevyn.live=1). */
    size_t n = strlen(tok);
    int found = 0;
    for (char *p = text; (p = strstr(p, tok)) != NULL; p++) {
        int before_ok = (p == text) || p[-1] == ' ' || p[-1] == '\t' ||
                        p[-1] == '\n';
        char after = p[n];
        int after_ok =
            after == '\0' || after == ' ' || after == '\t' || after == '\n';
        if (before_ok && after_ok) {
            found = 1;
            break;
        }
    }
    free(text);
    return found;
}

static int cmdline_has_onboarding_skip(void)
{
    return cmdline_has_token("sevyn.onboarding=0");
}

static int cmd_onboarding(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "skip") == 0) {
        if (argc != 3)
            return usage();
        printf("skip=%d\n", cmdline_has_onboarding_skip());
        return 0;
    }
    return usage();
}

/* `sevyn boot-mode` prints how this session booted, from the
 * kernel cmdline (same SEVYN_CMDLINE_PATH test hook as onboarding):
 *   mode=live|install|persistent
 *   live=0|1
 *   install=0|1
 * live = the stick's "Try SevynOS" entry (sevyn.live=1, tmpfs
 * /data, nothing saved); install = "Install SevynOS" (live plus
 * sevyn.install=1 — the shell auto-opens the Installer on this);
 * persistent = an installed disk or "SevynOS (Portable)". The
 * shell asks here because Sevyn.exec cannot read /proc/cmdline. */
static int cmd_boot_mode(int argc, char **argv)
{
    (void)argv;
    if (argc != 2)
        return usage();
    int live = cmdline_has_token("sevyn.live=1");
    int install = live && cmdline_has_token("sevyn.install=1");
    printf("mode=%s\n", install ? "install"
                         : live  ? "live"
                                 : "persistent");
    printf("live=%d\n", live);
    printf("install=%d\n", install);
    return 0;
}

/* ------------------------------------------------------------------ */
/* code — Sevyn Code (code-server) status                              */
/* ------------------------------------------------------------------ */

/* HTTP GET / on 127.0.0.1:8080; true when the workbench HTML carries
 * the codeServerVersion marker (i.e. the IDE is really serving, not
 * just a process sitting there). */
static int code_serving(void)
{
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0)
        return 0;
    struct timeval tv = { .tv_sec = 5, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(8080);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return 0;
    }
    const char *req = "GET / HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n";
    if (send(fd, req, strlen(req), 0) < 0) {
        close(fd);
        return 0;
    }
    char buf[65536];
    size_t n = 0;
    for (;;) {
        ssize_t r = recv(fd, buf + n, sizeof(buf) - n - 1, 0);
        if (r <= 0)
            break;
        n += (size_t)r;
        buf[n] = '\0';
        if (strstr(buf, "codeServerVersion"))
            break;
        if (n + 1 >= sizeof(buf))
            break;
    }
    close(fd);
    buf[n] = '\0';
    return strstr(buf, "codeServerVersion") != NULL;
}

static int cmd_code(int argc, char **argv)
{
    if (argc != 3 || strcmp(argv[2], "status") != 0)
        return usage();
    const char *pid_path = env_or("SEVYN_CODE_PID_FILE", CODE_PID_FILE);
    const char *settings_path =
        env_or("SEVYN_CODE_SETTINGS", CODE_SETTINGS);
    const char *root = env_or("SEVYN_CODE_ROOT", CODE_BIN_DIR);

    int running = 0;
    char *pid_text = read_file_cap(pid_path, 64);
    if (pid_text) {
        pid_t pid = (pid_t)atoi(pid_text);
        free(pid_text);
        if (pid > 0 && kill(pid, 0) == 0)
            running = 1;
    }
    int serving = code_serving();

    char pkg[4096];
    snprintf(pkg, sizeof(pkg), "%s/package.json", root);
    char *pkg_text = read_file_cap(pkg, 65536);
    char *version = NULL;
    if (pkg_text) {
        version = json_string_after(pkg_text, NULL, "\"version\"");
        free(pkg_text);
    }
    char *settings = read_file_cap(settings_path, 65536);
    char *profile = NULL;
    char *term_shell = NULL;
    if (settings) {
        profile = json_string_after(
            settings, NULL,
            "\"terminal.integrated.defaultProfile.linux\"");
        /* The profile's path: find the profile object, then its path. */
        const char *prof_at = profile ? strstr(settings, profile) : NULL;
        if (prof_at)
            term_shell =
                json_string_after(settings, prof_at, "\"path\"");
        free(settings);
    }
    printf("running: %s\n", running ? "yes" : "no");
    printf("serving: %s\n", serving ? "yes" : "no");
    printf("url: %s\n", CODE_URL);
    printf("version: %s\n", version ? version : "unknown");
    printf("terminal-profile: %s\n", profile ? profile : "unknown");
    printf("terminal-shell: %s\n", term_shell ? term_shell : "unknown");
    free(version);
    free(profile);
    free(term_shell);
    return running ? 0 : 1;
}

/* ------------------------------------------------------------------ */
/* ai (M4.5) — the AI connector CLI                                    */
/* ------------------------------------------------------------------ */

/* Talk to sevyn-aid (the AI daemon). list/select/status/ask map
 * straight onto the daemon's socket verbs; ask joins the task words
 * with spaces (no quoting — same rule as the exec bridge). */
/* The AI provider key files (P0, P9f): /data/ai/<backend>-key, mode
 * 0600, root-only — one per backend (muse, openai, gemini). Env
 * overrides SEVYN_AI_KEY_FILE / SEVYN_OPENAI_KEY_FILE /
 * SEVYN_GEMINI_KEY_FILE for the host tests. The key is never
 * printed, never logged, never in the image. */
#define AI_KEY_FILE "/data/ai/muse-key"
#define AI_KEY_FILE_OPENAI "/data/ai/openai-key"
#define AI_KEY_FILE_GEMINI "/data/ai/gemini-key"
#define AI_KEY_MAX 512

/* Defined in the comms section below: read a file and unlink it
 * right after (the file must not linger). */
static int read_password_file(const char *path, char *out, size_t cap);

/* The key file for one provider backend (P9f): "muse", "openai",
 * or "gemini". Any other id is rejected by the caller before this
 * is reached. */
static const char *ai_key_path_for(const char *backend)
{
    if (strcmp(backend, "openai") == 0)
        return env_or("SEVYN_OPENAI_KEY_FILE", AI_KEY_FILE_OPENAI);
    if (strcmp(backend, "gemini") == 0)
        return env_or("SEVYN_GEMINI_KEY_FILE", AI_KEY_FILE_GEMINI);
    return env_or("SEVYN_AI_KEY_FILE", AI_KEY_FILE);
}

/* The provider's display name, for the save/clear messages. */
static const char *ai_key_label(const char *backend)
{
    if (strcmp(backend, "openai") == 0)
        return "ChatGPT";
    if (strcmp(backend, "gemini") == 0)
        return "Gemini";
    return "Muse";
}

/* Write the key atomically (tmp file in the same directory +
 * rename), mode 0600. Creates the key directory if needed. The
 * temp file is unlinked on any failure, so a half-written key never
 * lands. Returns 0 on success. */
static int write_key_file(const char *key, const char *backend)
{
    const char *path = ai_key_path_for(backend);
    /* The directory is everything before the last '/'. It is capped
     * well below the temp-path buffer so the temp path below can
     * never truncate. */
    char dir[4000];
    const char *slash = strrchr(path, '/');
    if (!slash || slash == path) {
        snprintf(dir, sizeof(dir), "/");
    } else {
        size_t n = (size_t)(slash - path);
        if (n >= sizeof(dir))
            return -1;
        memcpy(dir, path, n);
        dir[n] = '\0';
    }
    if (mkdir(dir, 0700) != 0 && errno != EEXIST)
        return -1;
    char tmp[4096];
    snprintf(tmp, sizeof(tmp), "%s/.%s-key.tmp.%d", dir, backend,
             getpid());
    FILE *f = fopen(tmp, "w");
    if (!f)
        return -1;
    if (fputs(key, f) == EOF || fputc('\n', f) == EOF) {
        fclose(f);
        unlink(tmp);
        return -1;
    }
    if (fclose(f) != 0) {
        unlink(tmp);
        return -1;
    }
    if (chmod(tmp, 0600) != 0) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, path) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

/* `sevyn ai key`: set or clear one provider's API key (P0, P9f).
 * A local file operation — it does NOT go through the daemon
 * socket, and no daemon restart is needed: the backend is spawned
 * per ASK and reads the key fresh each time.
 *   sevyn ai key [--backend <muse|openai|gemini>]
 *                                which provider's key (default muse)
 *   sevyn ai key                 read the key from stdin
 *   sevyn ai key --file <path>   read the key from a file (the file
 *                                is unlinked right after, like the
 *                                comms password file)
 *   sevyn ai key --clear         revoke the key (delete the file)
 * The key is never printed. */
static int cmd_ai_key(int argc, char **argv)
{
    /* P9f: --backend <id> comes first, before --file / --clear /
     * stdin. An unknown id is a usage error, not a silent muse. */
    const char *backend = "muse";
    int i = 3;
    if (argc >= 5 && strcmp(argv[3], "--backend") == 0) {
        backend = argv[4];
        if (strcmp(backend, "muse") != 0 &&
            strcmp(backend, "openai") != 0 &&
            strcmp(backend, "gemini") != 0) {
            fprintf(stderr,
                    "error: unknown AI backend %s (want muse, openai, "
                    "or gemini)\n",
                    backend);
            return 1;
        }
        i = 5;
    }
    if (argc == i + 1 && strcmp(argv[i], "--clear") == 0) {
        const char *path = ai_key_path_for(backend);
        if (unlink(path) != 0 && errno != ENOENT) {
            fprintf(stderr, "error: cannot clear the %s API key: %s\n",
                    ai_key_label(backend), strerror(errno));
            return 1;
        }
        printf("%s API key cleared\n", ai_key_label(backend));
        return 0;
    }
    char key[AI_KEY_MAX + 1];
    if (argc == i + 2 && strcmp(argv[i], "--file") == 0) {
        if (read_password_file(argv[i + 1], key, sizeof(key)) != 0) {
            fprintf(stderr,
                    "error: cannot read the %s API key from %s\n",
                    ai_key_label(backend), argv[i + 1]);
            return 1;
        }
    } else if (argc == i) {
        if (isatty(STDIN_FILENO)) {
            fprintf(stderr,
                    "error: pass the key via stdin or --file <path>\n");
            return 1;
        }
        size_t n = fread(key, 1, sizeof(key) - 1, stdin);
        key[n] = '\0';
        while (n > 0 && (key[n - 1] == '\n' || key[n - 1] == '\r' ||
                         key[n - 1] == ' ' || key[n - 1] == '\t'))
            key[--n] = '\0';
        char *p = key;
        while (*p == ' ' || *p == '\t')
            p++;
        if (p != key)
            memmove(key, p, strlen(p) + 1);
        if (key[0] == '\0') {
            fprintf(stderr, "error: empty %s API key\n",
                    ai_key_label(backend));
            return 1;
        }
    } else {
        return usage();
    }
    if (write_key_file(key, backend) != 0) {
        fprintf(stderr, "error: cannot save the %s API key: %s\n",
                ai_key_label(backend), strerror(errno));
        return 1;
    }
    /* Scrub the key from this process's memory before returning. */
    memset(key, 0, sizeof(key));
    printf("%s API key saved\n", ai_key_label(backend));
    return 0;
}

/* God mode paths (P2, design §2.4). The god grant template ships
 * in the image (/usr/share/sevyn/ai/grant-god.json); the runtime god
 * grant + marker live on /data. Env overrides for the host tests. */
#define AI_GOD_GRANT_FILE "/data/ai/grant-god.json"
#define AI_GOD_MARKER_FILE "/data/ai/god-mode.json"
#define AI_GOD_TEMPLATE_FILE "/usr/share/sevyn/ai/grant-god.json"
#define AI_AUDIT_FILE "/data/logs/ai-audit.log"
/* Relay 1b: the persisted join intent (R6) and the pending
 * interactive-login URL (shown in Settings while `tailscale up`
 * waits for approval on another device). */
#define AI_RELAY_MARKER_FILE "/data/ai/relay.json"
#define AI_RELAY_AUTH_URL_FILE "/data/ai/relay-auth-url"

static const char *ai_god_grant_path(void)
{
    return env_or("SEVYN_AI_GOD_GRANT", AI_GOD_GRANT_FILE);
}

static const char *ai_god_marker_path(void)
{
    return env_or("SEVYN_AI_GOD_MARKER", AI_GOD_MARKER_FILE);
}

static const char *ai_god_template_path(void)
{
    return env_or("SEVYN_AI_GOD_GRANT_TEMPLATE", AI_GOD_TEMPLATE_FILE);
}

static const char *ai_audit_path(void)
{
    return env_or("SEVYN_AI_AUDIT_LOG", AI_AUDIT_FILE);
}

static const char *ai_relay_marker_path(void)
{
    return env_or("SEVYN_AI_RELAY_MARKER", AI_RELAY_MARKER_FILE);
}

static const char *ai_relay_auth_url_path(void)
{
    return env_or("SEVYN_AI_RELAY_AUTH_URL", AI_RELAY_AUTH_URL_FILE);
}

/* Relay agent (Phase 2): the enable marker, the device Ed25519
 * keypair (raw 32-byte seed / pubkey), the pinned cloud-agent
 * pubkey, and the pending pairing — all under /data/ai. The agent
 * pidfile lives on /run, the agent binary in /usr/local/bin. Env
 * overrides for the host tests (the env_or pattern). */
#define AI_RELAY_AGENT_MARKER_FILE "/data/ai/relay-agent.json"
#define AI_RELAY_KEY_FILE "/data/ai/relay-key"
#define AI_RELAY_KEY_PUB_FILE "/data/ai/relay-key.pub"
#define AI_RELAY_PEER_PUB_FILE "/data/ai/relay-peer.pub"
#define AI_RELAY_PENDING_FILE "/data/ai/relay-pending.json"
/* Screen state (relay frames, R8/S2): written by the agent on the
 * first delivered frame of a session, removed when the session
 * ends. `status` reads it for the banner line; `off`/`revoke`
 * remove it (the kill switch must clear the mark even if the
 * agent is already dead). */
#define AI_RELAY_SCREEN_STATE_FILE "/data/ai/relay-screen.json"
#define RELAY_AGENT_BIN "/usr/local/bin/sevyn-relay"
#define RELAY_PID_FILE "/run/sevyn-relay.pid"
#define RELAY_AGENT_PORT 17893
/* The relay agent's log, shared with the init-at-boot redirect
 * (build-m13-image.sh): the agent's session/refusal lines land
 * here no matter how it was started, so the log is readable after
 * shutdown (the m13 check's debugfs read) and on-device. */
#define AI_RELAY_AGENT_LOG "/data/logs/sevyn-relay.log"

static const char *ai_relay_agent_marker_path(void)
{
    return env_or("SEVYN_AI_RELAY_AGENT_MARKER",
                  AI_RELAY_AGENT_MARKER_FILE);
}

static const char *ai_relay_key_path(void)
{
    return env_or("SEVYN_AI_RELAY_KEY", AI_RELAY_KEY_FILE);
}

static const char *ai_relay_key_pub_path(void)
{
    return env_or("SEVYN_AI_RELAY_KEY_PUB", AI_RELAY_KEY_PUB_FILE);
}

static const char *ai_relay_peer_pub_path(void)
{
    return env_or("SEVYN_AI_RELAY_PEER_PUB", AI_RELAY_PEER_PUB_FILE);
}

static const char *ai_relay_pending_path(void)
{
    return env_or("SEVYN_AI_RELAY_PENDING", AI_RELAY_PENDING_FILE);
}

static const char *ai_relay_screen_state_path(void)
{
    return env_or("SEVYN_AI_RELAY_SCREEN_STATE",
                  AI_RELAY_SCREEN_STATE_FILE);
}

static const char *relay_pid_path(void)
{
    return env_or("SEVYN_RELAY_PIDFILE", RELAY_PID_FILE);
}

static const char *relay_agent_bin(void)
{
    return env_or("SEVYN_RELAY_AGENT_BIN", RELAY_AGENT_BIN);
}

/* UTC ISO-8601 timestamp for the marker. */
static void ai_iso_now(char *out, size_t cap)
{
    time_t now = time(NULL);
    struct tm tmv;
    if (gmtime_r(&now, &tmv) == NULL) {
        snprintf(out, cap, "1970-01-01T00:00:00Z");
        return;
    }
    strftime(out, cap, "%Y-%m-%dT%H:%M:%SZ", &tmv);
}

/* Copy a small file byte-exact (the template -> the runtime god
 * grant). tmp + rename, like the atomic writers. */
static int copy_file_atomic(const char *src, const char *dst)
{
    FILE *in = fopen(src, "rb");
    if (!in)
        return -1;
    char tmp[4096];
    size_t dlen = strlen(dst);
    if (dlen + 5 > sizeof(tmp)) {
        fclose(in);
        return -1;
    }
    memcpy(tmp, dst, dlen);
    memcpy(tmp + dlen, ".tmp", 5);
    FILE *out = fopen(tmp, "wb");
    if (!out) {
        fclose(in);
        return -1;
    }
    char buf[8192];
    size_t n;
    int rc = 0;
    while ((n = fread(buf, 1, sizeof(buf), in)) > 0) {
        if (fwrite(buf, 1, n, out) != n) {
            rc = -1;
            break;
        }
    }
    if (ferror(in))
        rc = -1;
    if (fclose(out) != 0)
        rc = -1;
    fclose(in);
    if (rc != 0) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, dst) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

/* mkdir -p one directory path. */
static int ai_mkdir_p(const char *dir)
{
    char buf[4000];
    size_t n = strlen(dir);
    if (n == 0 || n >= sizeof(buf))
        return -1;
    memcpy(buf, dir, n + 1);
    for (char *p = buf + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(buf, 0755) != 0 && errno != EEXIST)
                return -1;
            *p = '/';
        }
    }
    if (mkdir(buf, 0755) != 0 && errno != EEXIST)
        return -1;
    return 0;
}

/* The directory part of a path (everything before the last '/'). */
static int ai_dirname(const char *path, char *out, size_t cap)
{
    const char *slash = strrchr(path, '/');
    if (!slash || slash == path) {
        snprintf(out, cap, "/");
        return 0;
    }
    size_t n = (size_t)(slash - path);
    if (n >= cap)
        return -1;
    memcpy(out, path, n);
    out[n] = '\0';
    return 0;
}

/* The powers god mode grants, in plain language (D1: the confirm
 * dialog in Settings lists these; the CLI prints them when a bare
 * `god on` refuses). */
static void print_god_powers(FILE *f)
{
    fprintf(f,
            "God mode gives the AI full access to this device:\n"
            "  - install and uninstall apps\n"
            "  - reboot the device\n"
            "  - apply system updates\n"
            "  - read and write your files\n"
            "  - run any sevyn command\n"
            "Every action is logged to the AI audit log.\n");
}

/* Ask the daemon to re-read its grants (RELOAD). Returns 0 when the
 * daemon reloaded, -1 when it could not be reached or refused. */
static int ai_reload_daemon(void)
{
    int fd = connect_ai();
    if (fd < 0)
        return -1;
    if (send_line(fd, "RELOAD") != 0) {
        close(fd);
        return -1;
    }
    char line[2048];
    int n = read_line(fd, line, sizeof(line));
    close(fd);
    if (n <= 0)
        return -1;
    return strncmp(line, "OK ", 3) == 0 ? 0 : -1;
}

/* `sevyn ai god on|off|status` (P2, design §2.3-2.4). Enabling is a
 * two-step confirm (D1): a bare `god on` prints the powers and
 * refuses — only `god on --confirm` writes the marker. The marker
 * is the persistent intent; the daemon is the live authority, so
 * every enable/disable ends with a RELOAD. The god grant file is
 * copied from the image template on enable; the marker is deleted
 * on disable (the god grant file is left in place, inert). */
static int cmd_ai_god(int argc, char **argv)
{
    if (argc < 4)
        return usage();
    const char *action = argv[3];
    if (strcmp(action, "status") == 0) {
        if (argc != 4)
            return usage();
        /* Live state comes from the daemon (STATUS carries
         * god_mode=on|off). */
        int fd = connect_ai();
        if (fd < 0) {
            fprintf(stderr, "error: cannot reach the AI daemon\n");
            return 1;
        }
        if (send_line(fd, "STATUS") != 0) {
            fprintf(stderr, "error: cannot talk to the AI daemon\n");
            close(fd);
            return 1;
        }
        char line[2048];
        int n = read_line(fd, line, sizeof(line));
        close(fd);
        if (n <= 0) {
            fprintf(stderr, "error: no reply from the AI daemon\n");
            return 1;
        }
        return print_reply(line);
    }
    if (strcmp(action, "off") == 0) {
        if (argc != 4)
            return usage();
        const char *marker = ai_god_marker_path();
        if (unlink(marker) != 0 && errno != ENOENT) {
            fprintf(stderr, "error: cannot turn god mode off: %s\n",
                    strerror(errno));
            return 1;
        }
        if (ai_reload_daemon() != 0) {
            fprintf(stderr,
                    "warning: god mode marker removed, but the AI "
                    "daemon did not reload — it takes effect when the "
                    "daemon next starts\n");
            return 1;
        }
        printf("God mode off.\n");
        return 0;
    }
    if (strcmp(action, "on") != 0)
        return usage();
    /* `god on [--confirm] [--via <source>]`. */
    int confirm = 0;
    const char *via = "cli";
    for (int i = 4; i < argc; i++) {
        if (strcmp(argv[i], "--confirm") == 0) {
            confirm = 1;
        } else if (strcmp(argv[i], "--via") == 0 && i + 1 < argc &&
                   (strcmp(argv[i + 1], "cli") == 0 ||
                    strcmp(argv[i + 1], "settings") == 0)) {
            via = argv[++i];
        } else {
            return usage();
        }
    }
    if (!confirm) {
        /* Step one of the two-step confirm: show the powers and
         * refuse. A bare non-interactive enable never turns god
         * mode on (D1). */
        print_god_powers(stderr);
        fprintf(stderr,
                "To enable god mode, run: sevyn ai god on --confirm\n");
        return 1;
    }
    /* Lock gate (P5): god mode is never enabled while the device
     * is locked. The confirm UI lives in the shell, behind the
     * lock by protocol, so it cannot appear while locked; this
     * CLI path checks first too, so no confirm is ever queued or
     * completed on a locked device. Turning god mode OFF (above)
     * is a revocation and is always allowed. */
    if (lock_is_locked() == 1) {
        fprintf(stderr, "error: device locked\n");
        return 1;
    }
    /* Step two: copy the template to the runtime god grant, write
     * the marker, reload the daemon. */
    const char *grant = ai_god_grant_path();
    const char *marker = ai_god_marker_path();
    const char *templ = ai_god_template_path();
    char dir[4000];
    if (ai_dirname(grant, dir, sizeof(dir)) != 0 ||
        ai_mkdir_p(dir) != 0) {
        fprintf(stderr, "error: cannot create the god-mode directory\n");
        return 1;
    }
    if (copy_file_atomic(templ, grant) != 0) {
        fprintf(stderr,
                "error: cannot install the god-mode grant from %s: %s\n",
                templ, strerror(errno));
        return 1;
    }
    char now[32];
    ai_iso_now(now, sizeof(now));
    char marker_json[512];
    snprintf(marker_json, sizeof(marker_json),
             "{\"god_mode\": true, \"enabled_at\": \"%s\", "
             "\"enabled_by\": \"%s\"}\n",
             now, via);
    /* Atomic marker write (tmp + rename). The marker is state, not
     * a secret (the tray shows it), so 0644 is fine. */
    if (strlen(marker) + 16 > 4096) {
        fprintf(stderr, "error: god-mode marker path too long\n");
        return 1;
    }
    char mtmp[4096];
    snprintf(mtmp, sizeof(mtmp), "%s.tmp.%d", marker, getpid());
    FILE *f = fopen(mtmp, "w");
    if (!f) {
        fprintf(stderr, "error: cannot write the god-mode marker: %s\n",
                strerror(errno));
        return 1;
    }
    int wrc = 0;
    if (fputs(marker_json, f) == EOF)
        wrc = -1;
    if (fclose(f) != 0)
        wrc = -1;
    if (wrc != 0) {
        unlink(mtmp);
        fprintf(stderr, "error: cannot write the god-mode marker: %s\n",
                strerror(errno));
        return 1;
    }
    if (rename(mtmp, marker) != 0) {
        unlink(mtmp);
        fprintf(stderr, "error: cannot write the god-mode marker: %s\n",
                strerror(errno));
        return 1;
    }
    if (ai_reload_daemon() != 0) {
        fprintf(stderr,
                "warning: god mode is set, but the AI daemon did not "
                "reload — it takes effect when the daemon next starts\n");
        return 1;
    }
    printf("God mode on — the AI now has full access to this device. "
           "Every action is logged.\n");
    return 0;
}

/* `sevyn ai audit [n]` (P2, design §2.5): print the last n entries
 * of the audit log (default 50). A local file read — the daemon
 * owns the log, but the CLI (root, like the daemon) may read it;
 * there is no verb that writes to it. */
static int cmd_ai_audit(int argc, char **argv)
{
    long n = 50;
    if (argc == 4) {
        char *end = NULL;
        n = strtol(argv[3], &end, 10);
        if (end == argv[3] || *end != '\0' || n < 0)
            return usage();
    } else if (argc != 3) {
        return usage();
    }
    if (n == 0)
        return 0;
    const char *path = ai_audit_path();
    FILE *f = fopen(path, "r");
    if (!f) {
        if (errno == ENOENT) {
            printf("No AI activity yet.\n");
            return 0;
        }
        fprintf(stderr, "error: cannot read the audit log: %s\n",
                strerror(errno));
        return 1;
    }
    /* Keep the last n lines in a ring; the log rotates at 1 MB, so
     * the line count is bounded in practice. */
    size_t cap = (size_t)n;
    char **lines = calloc(cap, sizeof(char *));
    if (!lines) {
        fclose(f);
        fprintf(stderr, "error: out of memory\n");
        return 1;
    }
    char buf[2048];
    size_t idx = 0, total = 0;
    while (fgets(buf, sizeof(buf), f)) {
        free(lines[idx]);
        lines[idx] = strdup(buf);
        idx = (idx + 1) % cap;
        total++;
    }
    fclose(f);
    if (total == 0) {
        free(lines);
        printf("No AI activity yet.\n");
        return 0;
    }
    size_t count = total < cap ? total : cap;
    size_t start = total < cap ? 0 : idx;
    for (size_t i = 0; i < count; i++) {
        char *line = lines[(start + i) % cap];
        if (line) {
            fputs(line, stdout);
            free(line);
        }
    }
    free(lines);
    return 0;
}

/* Forward declarations: defined later in the file, in the
 * tailscale section (run_capture is the generic spawn helper). */
static int run_capture(char *const argv[], char **out);
static int tailscale_parse_peer(const char *line, char *ip, size_t ip_cap,
                                char *host, size_t host_cap);
static int statusd_set_relay(const char *value);
static int statusd_set_screen(const char *value);
static int statusd_set_key(const char *key, const char *value);

/* ------------------------------------------------------------------ */
/* `sevyn ai relay ...` — the relay agent (AI relay Phase 2,          */
/* INTERFACES.md). Local file operations + agent spawn, like `god` —  */
/* not a daemon verb.                                                  */
/*                                                                      */
/*   on [--confirm] [--via cli|settings] [--bind <ip>] — two-step      */
/*     confirm (D1): a bare `on` prints the exposure and refuses.      */
/*     --confirm generates the device Ed25519 keypair when absent,     */
/*     starts the agent (--bind <tailnet-ip> --port 17893), then       */
/*     writes the agent marker. Without --bind the tailnet address     */
/*     is auto-detected from `tailscale status` and `on` refuses       */
/*     when the device is not joined — the agent has no transport      */
/*     without the mesh, and `on` does NOT join it. --bind skips       */
/*     that check (the guest mock check binds loopback, 127.0.0.1 —    */
/*     only local processes can reach it, so it is not a hole — and    */
/*     the check needs `on` to generate the keypair). When the agent   */
/*     binary cannot be started, `on` fails and does NOT write the     */
/*     marker: a missing agent is a broken image, not a state to       */
/*     persist.                                                         */
/*   off — stop the agent (SIGTERM via the pidfile), remove the        */
/*     marker, SET ai.relay off. Works even when the agent is          */
/*     already dead (the kill switch). The screen state file goes      */
/*     too, so the SCREEN mark clears even if the agent died.          */
/*   status — one line per fact: marker, agent alive, device           */
/*     fingerprint, paired fingerprint (or "unpaired"), pending        */
/*     pairing (when one exists), screen state (live since + frames,   */
/*     or "off"), daemon relay= (via STATUS).                          */
/*   revoke [--confirm] — forget the pairing: keypair + peer pin +     */
/*     pending + marker deleted, agent stopped, SET ai.relay off.      */
/*   pair [--confirm] — approve a pending pairing: pin the peer key,   */
/*     delete the pending file.                                        */
/*                                                                      */
/* Fingerprint = SHA-256(public key), lowercase hex; display = first   */
/* 16 hex chars, full fingerprint via `status`. Pairing code = first   */
/* 6 hex chars of SHA-256(device_pub || peer_pub).                     */
/* ------------------------------------------------------------------ */

/* Hex-encode `len` bytes into `out` (needs 2*len+1 bytes). */
static void ai_relay_hex(const unsigned char *in, size_t len, char *out)
{
    static const char hexd[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        out[2 * i] = hexd[(in[i] >> 4) & 0xf];
        out[2 * i + 1] = hexd[in[i] & 0xf];
    }
    out[2 * len] = '\0';
}

/* SHA-256 of `len` bytes, via EVP (the low-level SHA256() one-shot
 * is deprecated in OpenSSL 3). Returns 0 on success. */
static int ai_relay_sha256(const unsigned char *data, size_t len,
                           unsigned char out[32])
{
    unsigned int dlen = 0;
    if (EVP_Digest(data, len, out, &dlen, EVP_sha256(), NULL) != 1 ||
        dlen != 32)
        return -1;
    return 0;
}

/* The fingerprint of a 32-byte public key: SHA-256, hex. `out`
 * needs 65 bytes. Returns 0 on success. */
static int ai_relay_fingerprint(const unsigned char pub[32], char *out,
                                size_t cap)
{
    unsigned char digest[32];
    if (cap < 65 || ai_relay_sha256(pub, 32, digest) != 0)
        return -1;
    ai_relay_hex(digest, 32, out);
    return 0;
}

/* The pairing code: first 6 hex chars of SHA-256(device_pub ||
 * peer_pub). Both sides compute it from the exchanged keys. `out`
 * needs 7 bytes. Returns 0 on success. */
static int ai_relay_pairing_code(const unsigned char dev[32],
                                 const unsigned char peer[32], char *out,
                                 size_t cap)
{
    unsigned char both[64];
    memcpy(both, dev, 32);
    memcpy(both + 32, peer, 32);
    unsigned char digest[32];
    if (cap < 7 || ai_relay_sha256(both, sizeof(both), digest) != 0)
        return -1;
    char hex[65];
    ai_relay_hex(digest, 32, hex);
    memcpy(out, hex, 6);
    out[6] = '\0';
    return 0;
}

/* One base64 digit. Returns -1 for anything outside the alphabet. */
static int ai_relay_b64_val(int c)
{
    if (c >= 'A' && c <= 'Z')
        return c - 'A';
    if (c >= 'a' && c <= 'z')
        return c - 'a' + 26;
    if (c >= '0' && c <= '9')
        return c - '0' + 52;
    if (c == '+')
        return 62;
    if (c == '/')
        return 63;
    return -1;
}

/* Minimal base64 decoder (the pending file stores the peer key
 * base64). Returns 0 and sets *out_len, or -1 on bad input. */
static int ai_relay_b64_decode(const char *in, unsigned char *out,
                               size_t cap, size_t *out_len)
{
    size_t ilen = strlen(in);
    if (ilen % 4 != 0)
        return -1;
    size_t n = 0;
    for (size_t i = 0; i < ilen; i += 4) {
        int v[4];
        int pad = 0;
        for (int j = 0; j < 4; j++) {
            char c = in[i + (size_t)j];
            if (c == '=') {
                v[j] = 0;
                pad++;
            } else {
                if (pad > 0)
                    return -1;
                v[j] = ai_relay_b64_val((unsigned char)c);
                if (v[j] < 0)
                    return -1;
            }
        }
        if (pad > 2 || n + 3 - (size_t)pad > cap)
            return -1;
        out[n++] = (unsigned char)((v[0] << 2) | (v[1] >> 4));
        if (pad < 2)
            out[n++] =
                (unsigned char)(((v[1] & 0xf) << 4) | (v[2] >> 2));
        if (pad < 1)
            out[n++] = (unsigned char)(((v[2] & 0x3) << 6) | v[3]);
    }
    *out_len = n;
    return 0;
}

/* Extract the "..." value of "key" from a flat JSON object.
 * Returns 1 and fills `out`, 0 when the key is absent. */
static int ai_relay_json_string(const char *json, const char *key,
                                char *out, size_t cap)
{
    size_t klen = strlen(key);
    char pat[64];
    if (klen + 2 >= sizeof(pat))
        return 0;
    pat[0] = '"';
    memcpy(pat + 1, key, klen);
    pat[klen + 1] = '"';
    pat[klen + 2] = '\0';
    const char *p = strstr(json, pat);
    if (!p)
        return 0;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p != ':')
        return 0;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p != '"')
        return 0;
    p++;
    size_t i = 0;
    while (p[i] && p[i] != '"' && i + 1 < cap) {
        out[i] = p[i];
        i++;
    }
    out[i] = '\0';
    return i > 0;
}

/* Write `len` bytes to `path` atomically (tmp + rename, like the
 * god marker). The tmp file is created with `mode` so a secret
 * (the relay seed, 0600) is never briefly world-readable.
 * Returns 0 on success, -1 on failure. */
static int ai_relay_write_atomic(const char *path, const void *data,
                                 size_t len, mode_t mode)
{
    char dir[4000];
    if (ai_dirname(path, dir, sizeof(dir)) != 0 ||
        ai_mkdir_p(dir) != 0)
        return -1;
    if (strlen(path) + 16 > 4096)
        return -1;
    char tmp[4096];
    snprintf(tmp, sizeof(tmp), "%s.tmp.%d", path, getpid());
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, mode);
    if (fd < 0)
        return -1;
    /* open() honours mode only at creation; fchmod pins it even
     * when the tmp file already existed. */
    if (fchmod(fd, mode) != 0) {
        close(fd);
        unlink(tmp);
        return -1;
    }
    const unsigned char *p = data;
    size_t off = 0;
    while (off < len) {
        ssize_t w = write(fd, p + off, len - off);
        if (w <= 0) {
            close(fd);
            unlink(tmp);
            return -1;
        }
        off += (size_t)w;
    }
    if (close(fd) != 0) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, path) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

/* Read a 32-byte raw key file. Returns 0 on success. */
static int ai_relay_read_raw32(const char *path, unsigned char out[32])
{
    FILE *f = fopen(path, "rb");
    if (!f)
        return -1;
    size_t n = fread(out, 1, 32, f);
    int extra = fgetc(f);
    fclose(f);
    return (n == 32 && extra == EOF) ? 0 : -1;
}

/* Generate a fresh Ed25519 keypair (OpenSSL EVP). The seed is the
 * raw 32-byte private key. Returns 0 on success. */
static int ai_relay_gen_keypair(unsigned char seed[32],
                                unsigned char pub[32])
{
    EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_id(EVP_PKEY_ED25519, NULL);
    if (!ctx)
        return -1;
    EVP_PKEY *pkey = NULL;
    int rc = -1;
    if (EVP_PKEY_keygen_init(ctx) == 1 &&
        EVP_PKEY_keygen(ctx, &pkey) == 1 && pkey) {
        size_t slen = 32, plen = 32;
        if (EVP_PKEY_get_raw_private_key(pkey, seed, &slen) == 1 &&
            slen == 32 &&
            EVP_PKEY_get_raw_public_key(pkey, pub, &plen) == 1 &&
            plen == 32)
            rc = 0;
    }
    EVP_PKEY_free(pkey);
    EVP_PKEY_CTX_free(ctx);
    return rc;
}

/* Re-derive the public key from a raw 32-byte seed. Returns 0 on
 * success. */
static int ai_relay_pub_from_seed(const unsigned char seed[32],
                                  unsigned char pub[32])
{
    EVP_PKEY *pkey =
        EVP_PKEY_new_raw_private_key(EVP_PKEY_ED25519, NULL, seed, 32);
    if (!pkey)
        return -1;
    size_t plen = 32;
    int rc = EVP_PKEY_get_raw_public_key(pkey, pub, &plen) == 1 &&
                     plen == 32
                 ? 0
                 : -1;
    EVP_PKEY_free(pkey);
    return rc;
}

/* Load the device keypair when it exists; generate + store it when
 * it does not (seed 0600, pub 0644). Fills `pub` either way. A seed
 * with a missing pubkey is re-derived from the seed rather than
 * rekeyed — rekeying would orphan the pairing. Returns 0 on
 * success, -1 when no usable keypair could be produced. */
static int ai_relay_ensure_keypair(unsigned char pub[32])
{
    unsigned char seed[32];
    int have_seed = ai_relay_read_raw32(ai_relay_key_path(), seed) == 0;
    int have_pub = ai_relay_read_raw32(ai_relay_key_pub_path(), pub) == 0;
    int rc = -1;
    if (have_seed && have_pub) {
        rc = 0;
        goto out;
    }
    if (have_seed && !have_pub) {
        if (ai_relay_pub_from_seed(seed, pub) == 0 &&
            ai_relay_write_atomic(ai_relay_key_pub_path(), pub, 32,
                                  0644) == 0)
            rc = 0;
        goto out;
    }
    if (ai_relay_gen_keypair(seed, pub) != 0)
        goto out;
    if (ai_relay_write_atomic(ai_relay_key_path(), seed, 32, 0600) != 0)
        goto out;
    if (ai_relay_write_atomic(ai_relay_key_pub_path(), pub, 32, 0644) !=
        0)
        goto out;
    rc = 0;
out:
    memset(seed, 0, sizeof(seed));
    return rc;
}

/* Read the pending pairing: the peer's raw pubkey, the pairing code
 * the agent stored, and the peer fingerprint. Returns 1 when a
 * well-formed pending file exists, 0 when there is none, -1 when
 * it exists but is malformed (bad base64, wrong length, or a
 * pairing code that does not match the device + peer keys — a
 * stale pending file after a rekey). */
static int ai_relay_read_pending(unsigned char peer[32], char *code,
                                 size_t code_cap, char *peer_fp,
                                 size_t fp_cap)
{
    char *json = read_file_cap(ai_relay_pending_path(), 4096);
    if (!json)
        return 0;
    char b64[128];
    char stored_code[16];
    int ok = ai_relay_json_string(json, "peer_key", b64, sizeof(b64)) &&
             ai_relay_json_string(json, "pairing_code", stored_code,
                                  sizeof(stored_code));
    size_t plen = 0;
    if (ok && ai_relay_b64_decode(b64, peer, 32, &plen) != 0)
        ok = 0;
    if (ok && plen != 32)
        ok = 0;
    if (ok && ai_relay_fingerprint(peer, peer_fp, fp_cap) != 0)
        ok = 0;
    if (ok) {
        size_t clen = strlen(stored_code);
        if (clen == 0 || clen + 1 > code_cap)
            ok = 0;
        else
            memcpy(code, stored_code, clen + 1);
    }
    if (ok) {
        /* When the device key exists, the stored code must be the
         * one the device + peer keys produce — otherwise the
         * pending file predates a rekey and the code on screen
         * would not match the cloud agent's. */
        unsigned char dev[32];
        if (ai_relay_read_raw32(ai_relay_key_pub_path(), dev) == 0) {
            char expect[7];
            if (ai_relay_pairing_code(dev, peer, expect,
                                      sizeof(expect)) != 0 ||
                strcmp(expect, stored_code) != 0)
                ok = 0;
        }
    }
    free(json);
    return ok ? 1 : -1;
}

/* True when `pid` is certainly gone (kill says "no such process").
 * Anything else (alive, or no permission to signal it) counts as
 * still there. */
static int ai_relay_pid_gone(pid_t pid)
{
    return kill(pid, 0) != 0 && errno == ESRCH;
}

static void ai_relay_sleep_ms(long ms)
{
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (ms % 1000) * 1000 * 1000;
    nanosleep(&ts, NULL);
}

/* The agent's pid from its pidfile. Returns the pid, or -1 when
 * there is none / it is not a number. */
static pid_t ai_relay_agent_pid(void)
{
    char *text = read_file_cap(relay_pid_path(), 64);
    if (!text)
        return -1;
    char *end = NULL;
    long pid = strtol(text, &end, 10);
    free(text);
    if (end == text || pid <= 0 || pid > INT_MAX)
        return -1;
    return (pid_t)pid;
}

/* Is the agent alive (pidfile + kill(pid, 0))? Fills *pid_out
 * when non-NULL. */
static int ai_relay_agent_alive(pid_t *pid_out)
{
    pid_t pid = ai_relay_agent_pid();
    if (pid_out)
        *pid_out = pid;
    return pid >= 0 && !ai_relay_pid_gone(pid);
}

/* Stop the agent (SIGTERM via the pidfile, best-effort wait, then
 * SIGKILL when it will not die — the kill switch must work).
 * Tolerates a dead or missing agent. Returns 0 when no agent is
 * left running, -1 when one survived SIGKILL or could not be
 * signalled. */
static int ai_relay_stop_agent(void)
{
    pid_t pid = ai_relay_agent_pid();
    if (pid < 0 || ai_relay_pid_gone(pid))
        return 0;
    if (kill(pid, SIGTERM) != 0 && errno != ESRCH)
        return -1;
    for (int i = 0; i < 40 && !ai_relay_pid_gone(pid); i++)
        ai_relay_sleep_ms(50);
    if (ai_relay_pid_gone(pid))
        return 0;
    if (kill(pid, SIGKILL) != 0 && errno != ESRCH)
        return -1;
    for (int i = 0; i < 20 && !ai_relay_pid_gone(pid); i++)
        ai_relay_sleep_ms(50);
    return ai_relay_pid_gone(pid) ? 0 : -1;
}

/* This device's tailnet address, from `tailscale status` (the
 * local node is the first peer line — the cmd_tailscale_status
 * parser's contract). Returns 1 and fills `out`, 0 when the
 * device is not on a tailnet (daemon stopped, logged out, or the
 * binary missing). */
static int ai_relay_tailnet_ip(char *out, size_t cap)
{
    char *const targv[] = { (char *)"tailscale", (char *)"status", NULL };
    char *res = NULL;
    int rc = run_capture(targv, &res);
    if (!res || rc != 0) {
        free(res);
        return 0;
    }
    int found = 0;
    char *save = NULL;
    char *line = strtok_r(res, "\n", &save);
    while (line) {
        while (*line == ' ' || *line == '\t')
            line++;
        if (*line && *line != '#' && strncmp(line, "Warning:", 8) != 0) {
            char ip[64], host[64];
            if (tailscale_parse_peer(line, ip, sizeof(ip), host,
                                     sizeof(host))) {
                if (strlen(ip) + 1 <= cap) {
                    snprintf(out, cap, "%s", ip);
                    found = 1;
                }
                break;
            }
        }
        line = strtok_r(NULL, "\n", &save);
    }
    free(res);
    return found;
}

/* Start the agent detached (fork, setsid, exec the agent binary
 * with --bind <ip> --port 17893). The parent confirms the exec
 * through a CLOEXEC error pipe — EOF means the exec succeeded —
 * and treats a child that exits non-zero inside the first second
 * as a failed start (a bad bind, a missing key dir). A child that
 * exits 0 or is still running counts as started; `status` is the
 * liveness truth after that (the agent writes its own pidfile).
 * Returns 0 on success, -1 on failure (errno is the exec errno
 * when the exec itself failed). */
static int ai_relay_start_agent(const char *bind_ip)
{
    int errpipe[2];
    if (pipe(errpipe) != 0)
        return -1;
    /* The write end closes on a successful exec — the parent reads
     * EOF then; an exec failure writes errno first. */
    int flags = fcntl(errpipe[1], F_GETFD);
    if (flags < 0 || fcntl(errpipe[1], F_SETFD, flags | FD_CLOEXEC) != 0) {
        close(errpipe[0]);
        close(errpipe[1]);
        return -1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(errpipe[0]);
        close(errpipe[1]);
        return -1;
    }
    if (pid == 0) {
        close(errpipe[0]);
        if (setsid() < 0)
            _exit(127);
        /* Stdin is /dev/null; stdout/stderr go to the agent log
         * (AI_RELAY_AGENT_LOG, the same file init redirects to at
         * boot), appended so a CLI start never clobbers the
         * boot-time log. When the log cannot be opened (no
         * /data/logs — the test sandbox), stdout/stderr fall back
         * to /dev/null, the previous behaviour. */
        int dn = open("/dev/null", O_RDWR);
        int lg = open(AI_RELAY_AGENT_LOG,
                      O_WRONLY | O_CREAT | O_APPEND, 0644);
        if (dn >= 0)
            dup2(dn, STDIN_FILENO);
        if (lg >= 0) {
            dup2(lg, STDOUT_FILENO);
            dup2(lg, STDERR_FILENO);
        } else if (dn >= 0) {
            dup2(dn, STDOUT_FILENO);
            dup2(dn, STDERR_FILENO);
        }
        if (dn > STDERR_FILENO)
            close(dn);
        if (lg > STDERR_FILENO)
            close(lg);
        char port[16];
        snprintf(port, sizeof(port), "%d", RELAY_AGENT_PORT);
        const char *bin = relay_agent_bin();
        char *aargv[7];
        int ai = 0;
        aargv[ai++] = (char *)bin;
        aargv[ai++] = (char *)"--bind";
        aargv[ai++] = (char *)bind_ip;
        aargv[ai++] = (char *)"--port";
        aargv[ai++] = port;
        aargv[ai++] = NULL;
        execvp(bin, aargv);
        /* exec failed — report errno to the parent. */
        int e = errno;
        ssize_t w = write(errpipe[1], &e, sizeof(e));
        (void)w;
        _exit(127);
    }
    close(errpipe[1]);
    /* Read the error pipe to EOF: any bytes mean exec failed. */
    size_t got = 0;
    char ebuf[sizeof(int)];
    for (;;) {
        ssize_t r = read(errpipe[0], ebuf + got, sizeof(ebuf) - got);
        if (r <= 0)
            break;
        got += (size_t)r;
        if (got >= sizeof(ebuf))
            break;
    }
    close(errpipe[0]);
    if (got == sizeof(int)) {
        int child_errno = 0;
        memcpy(&child_errno, ebuf, sizeof(child_errno));
        int status = 0;
        while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
        }
        errno = child_errno;
        return -1;
    }
    /* Exec succeeded. Watch briefly: a non-zero exit inside the
     * first second is a failed start (bad bind, bad key dir). */
    for (int i = 0; i < 20; i++) {
        int status = 0;
        pid_t w = waitpid(pid, &status, WNOHANG);
        if (w == pid) {
            if (WIFEXITED(status) && WEXITSTATUS(status) == 0)
                return 0;
            return -1;
        }
        if (w < 0 && errno != EINTR)
            return 0;
        ai_relay_sleep_ms(50);
    }
    return 0;
}

/* What enabling the relay agent exposes, in plain language (the
 * two-step confirm: the CLI prints this when a bare `relay on`
 * refuses; the Settings dialog lists it). */
static void print_relay_agent_powers(FILE *f)
{
    fprintf(f,
            "Enabling the relay agent lets your cloud AI reach this "
            "device over the tailnet:\n"
            "  - the paired cloud agent can ask this device's AI to "
            "run tasks, with the same grant as the on-device AI\n"
            "  - every remote action is logged to the AI audit log "
            "with via=relay\n"
            "  - the agent only listens on this device's tailnet "
            "address — never the open internet\n"
            "  - only the cloud agent you pair with can connect; "
            "an unknown key has to be approved on this device first\n"
            "The agent stays enabled across reboots until you turn "
            "it off (`sevyn ai relay off`).\n");
}

/* Write the agent marker atomically (tmp + rename, like the god
 * marker). State, not a secret, so 0644. Returns 0 on success. */
static int ai_relay_write_agent_marker(const char *via)
{
    const char *marker = ai_relay_agent_marker_path();
    char now[32];
    ai_iso_now(now, sizeof(now));
    char json[512];
    if (snprintf(json, sizeof(json),
                 "{\"relay_agent\": true, \"enabled_at\": \"%s\", "
                 "\"enabled_by\": \"%s\"}\n",
                 now, via) >= (int)sizeof(json))
        return -1;
    return ai_relay_write_atomic(marker, json, strlen(json), 0644);
}

/* `sevyn ai relay on|off|status|pair|revoke` (AI relay Phase 2). */
static int cmd_ai_relay(int argc, char **argv)
{
    if (argc < 4)
        return usage();
    const char *action = argv[3];

    if (strcmp(action, "status") == 0) {
        if (argc != 4)
            return usage();
        printf("relay agent: %s\n",
               access(ai_relay_agent_marker_path(), F_OK) == 0
                   ? "enabled"
                   : "disabled");
        pid_t pid = -1;
        if (ai_relay_agent_alive(&pid))
            printf("agent: running (pid %d)\n", (int)pid);
        else
            printf("agent: not running\n");
        unsigned char pub[32];
        if (ai_relay_read_raw32(ai_relay_key_pub_path(), pub) == 0) {
            char fp[65];
            if (ai_relay_fingerprint(pub, fp, sizeof(fp)) == 0)
                printf("fingerprint: %s\n", fp);
        }
        unsigned char peer[32];
        if (ai_relay_read_raw32(ai_relay_peer_pub_path(), peer) == 0) {
            char fp[65];
            if (ai_relay_fingerprint(peer, fp, sizeof(fp)) == 0) {
                char short_fp[17];
                memcpy(short_fp, fp, 16);
                short_fp[16] = '\0';
                printf("paired: %s\n", short_fp);
            }
        } else {
            printf("paired: unpaired\n");
        }
        unsigned char pend_peer[32];
        char code[16];
        char peer_fp[65];
        int pend = ai_relay_read_pending(pend_peer, code, sizeof(code),
                                         peer_fp, sizeof(peer_fp));
        if (pend == 1) {
            char short_fp[17];
            memcpy(short_fp, peer_fp, 16);
            short_fp[16] = '\0';
            printf("pairing: pending %s code %s\n", short_fp, code);
        }
        /* Screen state (relay frames, R8/S2): the agent writes
         * /data/ai/relay-screen.json on the first delivered frame
         * of a session and removes it at session end, so this line
         * is the Settings banner's source (paired agent + session
         * start + frame count). A missing file means no frames are
         * flowing. A corrupt file reads as off — the agent's next
         * delivery rewrites it. */
        {
            char *screen_json = read_file_cap(ai_relay_screen_state_path(), 512);
            char since[64] = "";
            char frames[32] = "";
            if (screen_json != NULL) {
                ai_relay_json_string(screen_json, "session_start",
                                     since, sizeof(since));
                /* "frames" is a number, not a string — parse it
                 * out of the JSON by hand. */
                const char *p = strstr(screen_json, "\"frames\"");
                if (p != NULL) {
                    p = strchr(p + 8, ':');
                    if (p != NULL) {
                        p++;
                        while (*p == ' ' || *p == '\t')
                            p++;
                        size_t i = 0;
                        while (p[i] >= '0' && p[i] <= '9' &&
                               i + 1 < sizeof(frames)) {
                            frames[i] = p[i];
                            i++;
                        }
                        frames[i] = '\0';
                    }
                }
                free(screen_json);
            }
            if (since[0] != '\0' && frames[0] != '\0')
                printf("screen: live since %s frames=%s\n", since, frames);
            else
                printf("screen: off\n");
        }
        /* Daemon relay= (via STATUS, the cmd_ai_god status
         * pattern). The daemon may be down — the local facts above
         * are still true, so report that and exit 0. */
        int fd = connect_ai();
        if (fd < 0) {
            printf("daemon: unreachable\n");
            return 0;
        }
        char line[2048];
        int n = -1;
        if (send_line(fd, "STATUS") == 0)
            n = read_line(fd, line, sizeof(line));
        close(fd);
        if (n > 0) {
            const char *p = strstr(line, " relay=");
            if (p) {
                p += 7;
                char val[32];
                size_t i = 0;
                while (p[i] && p[i] != ' ' && i + 1 < sizeof(val)) {
                    val[i] = p[i];
                    i++;
                }
                val[i] = '\0';
                printf("daemon relay: %s\n", val);
                return 0;
            }
        }
        printf("daemon relay: unknown\n");
        return 0;
    }

    if (strcmp(action, "off") == 0) {
        if (argc != 4)
            return usage();
        /* The kill switch: stop the agent, drop the marker, SET
         * ai.relay off. Works even when the agent is already dead. */
        if (ai_relay_stop_agent() != 0)
            fprintf(stderr,
                    "warning: the relay agent did not stop — it may "
                    "still be running\n");
        const char *marker = ai_relay_agent_marker_path();
        if (unlink(marker) != 0 && errno != ENOENT) {
            fprintf(stderr, "error: cannot remove the relay-agent "
                    "marker: %s\n",
                    strerror(errno));
            return 1;
        }
        /* The kill switch clears the SCREEN mark too (the agent
         * never runs its teardown on SIGTERM) and drops the screen
         * state file, so `status` reads off afterwards. The SET is
         * best-effort like the relay SET below, but a failed SET
         * warns — a silent failure would leave the SCREEN pill
         * stuck with no trace. */
        unlink(ai_relay_screen_state_path());
        if (statusd_set_screen("off") != 0)
            fprintf(stderr,
                    "warning: relay agent off, but statusd could not "
                    "be reached — the SCREEN pill will not clear\n");
        if (statusd_set_relay("off") != 0)
            fprintf(stderr,
                    "warning: relay agent off, but statusd could not "
                    "be reached — the tray pill will not clear\n");
        printf("Relay agent off.\n");
        return 0;
    }

    if (strcmp(action, "on") == 0) {
        /* `relay on [--confirm] [--via <source>] [--bind <ip>]`. */
        int confirm = 0;
        const char *via = "cli";
        const char *bind_ip = NULL;
        for (int i = 4; i < argc; i++) {
            if (strcmp(argv[i], "--confirm") == 0) {
                confirm = 1;
            } else if (strcmp(argv[i], "--via") == 0 && i + 1 < argc &&
                       (strcmp(argv[i + 1], "cli") == 0 ||
                        strcmp(argv[i + 1], "settings") == 0)) {
                via = argv[++i];
            } else if (strcmp(argv[i], "--bind") == 0 && i + 1 < argc) {
                bind_ip = argv[++i];
            } else {
                return usage();
            }
        }
        if (!confirm) {
            /* Step one of the two-step confirm: show the exposure
             * and refuse. A bare non-interactive enable never
             * turns the relay agent on (D1). */
            print_relay_agent_powers(stderr);
            fprintf(stderr,
                    "To enable the relay agent, run: sevyn ai relay "
                    "on --confirm\n");
            return 1;
        }
        /* Already on and the agent is alive: nothing to do. */
        if (access(ai_relay_agent_marker_path(), F_OK) == 0 &&
            ai_relay_agent_alive(NULL)) {
            printf("Relay agent is already on.\n");
            return 0;
        }
        /* The bind address: --bind wins (the guest mock check
         * binds loopback); otherwise the tailnet address, which
         * needs a joined tailnet — without one the agent has no
         * transport, so refuse instead of joining here. */
        char auto_ip[64] = "";
        if (!bind_ip) {
            if (!ai_relay_tailnet_ip(auto_ip, sizeof(auto_ip))) {
                fprintf(stderr,
                        "error: not joined to a tailnet — the relay "
                        "agent has no transport. Join one first:\n"
                        "  sevyn tailscale up --login-server <url> "
                        "--confirm\n");
                return 1;
            }
            bind_ip = auto_ip;
        } else {
            struct in_addr v4;
            if (inet_pton(AF_INET, bind_ip, &v4) != 1) {
                fprintf(stderr,
                        "error: --bind needs an IPv4 address\n");
                return 1;
            }
        }
        /* The keypair first: the agent needs it to identify
         * itself, and `status` prints its fingerprint. */
        unsigned char pub[32];
        if (ai_relay_ensure_keypair(pub) != 0) {
            fprintf(stderr,
                    "error: cannot generate or store the relay "
                    "keypair\n");
            return 1;
        }
        /* Start the agent before writing the marker: a missing or
         * broken agent binary is a broken image, not a state to
         * persist (INTERFACES.md). */
        if (ai_relay_start_agent(bind_ip) != 0) {
            fprintf(stderr,
                    "error: cannot start the relay agent (%s) — the "
                    "agent was not enabled\n",
                    relay_agent_bin());
            return 1;
        }
        if (ai_relay_write_agent_marker(via) != 0) {
            fprintf(stderr,
                    "error: cannot write the relay-agent marker: %s\n",
                    strerror(errno));
            /* The agent is running without its marker — stop it so
             * the device is not left half-enabled. */
            ai_relay_stop_agent();
            return 1;
        }
        char fp[65];
        if (ai_relay_fingerprint(pub, fp, sizeof(fp)) != 0) {
            fprintf(stderr,
                    "error: cannot fingerprint the relay key\n");
            return 1;
        }
        printf("Relay agent on — listening on %s:%d.\n", bind_ip,
               RELAY_AGENT_PORT);
        printf("fingerprint: %s\n", fp);
        printf("Waiting for the cloud agent to pair — approve the "
               "pairing on this device when it connects.\n");
        return 0;
    }

    if (strcmp(action, "revoke") == 0) {
        int confirm = 0;
        for (int i = 4; i < argc; i++) {
            if (strcmp(argv[i], "--confirm") == 0) {
                confirm = 1;
            } else {
                return usage();
            }
        }
        if (!confirm) {
            fprintf(stderr,
                    "Revoke forgets the relay pairing: the device "
                    "keypair, the pinned cloud-agent key, any pending "
                    "pairing, and the agent marker are all deleted, "
                    "and the agent is stopped. Re-enabling needs a "
                    "fresh pairing.\n"
                    "To revoke, run: sevyn ai relay revoke "
                    "--confirm\n");
            return 1;
        }
        if (ai_relay_stop_agent() != 0)
            fprintf(stderr,
                    "warning: the relay agent did not stop — it may "
                    "still be running\n");
        unlink(ai_relay_key_path());
        unlink(ai_relay_key_pub_path());
        unlink(ai_relay_peer_pub_path());
        unlink(ai_relay_pending_path());
        unlink(ai_relay_screen_state_path());
        if (statusd_set_screen("off") != 0)
            fprintf(stderr,
                    "warning: relay pairing revoked, but statusd "
                    "could not be reached — the SCREEN pill will not "
                    "clear\n");
        const char *marker = ai_relay_agent_marker_path();
        if (unlink(marker) != 0 && errno != ENOENT) {
            fprintf(stderr, "error: cannot remove the relay-agent "
                    "marker: %s\n",
                    strerror(errno));
            return 1;
        }
        if (statusd_set_relay("off") != 0)
            fprintf(stderr,
                    "warning: relay pairing revoked, but statusd "
                    "could not be reached — the tray pill will not "
                    "clear\n");
        printf("Relay pairing revoked.\n");
        return 0;
    }

    if (strcmp(action, "pair") == 0) {
        int confirm = 0;
        for (int i = 4; i < argc; i++) {
            if (strcmp(argv[i], "--confirm") == 0) {
                confirm = 1;
            } else {
                return usage();
            }
        }
        unsigned char peer[32];
        char code[16];
        char peer_fp[65];
        int pend = ai_relay_read_pending(peer, code, sizeof(code),
                                         peer_fp, sizeof(peer_fp));
        if (pend == 0) {
            fprintf(stderr, "nothing to pair\n");
            return 1;
        }
        if (pend < 0) {
            fprintf(stderr,
                    "error: the pending pairing is malformed — "
                    "delete %s and let the cloud agent reconnect\n",
                    ai_relay_pending_path());
            return 1;
        }
        if (!confirm) {
            printf("Pending pairing:\n");
            printf("peer fingerprint: %s\n", peer_fp);
            printf("pairing code: %s\n", code);
            fprintf(stderr,
                    "To approve this pairing, run: sevyn ai relay "
                    "pair --confirm\n");
            return 1;
        }
        if (ai_relay_write_atomic(ai_relay_peer_pub_path(), peer, 32,
                                  0644) != 0) {
            fprintf(stderr, "error: cannot pin the peer key: %s\n",
                    strerror(errno));
            return 1;
        }
        if (unlink(ai_relay_pending_path()) != 0 && errno != ENOENT) {
            fprintf(stderr, "error: cannot clear the pending pairing: "
                    "%s\n",
                    strerror(errno));
            return 1;
        }
        char short_fp[17];
        memcpy(short_fp, peer_fp, 16);
        short_fp[16] = '\0';
        printf("Paired with %s.\n", short_fp);
        return 0;
    }

    return usage();
}

static int cmd_ai(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    const char *verb = argv[2];

    /* `key`, `god`, `relay`, and `audit` are local file operations,
     * not daemon verbs (god writes the marker + grant and then asks
     * the daemon to RELOAD; relay writes the agent marker and spawns
     * the agent; audit reads the daemon's log). */
    if (strcmp(verb, "key") == 0)
        return cmd_ai_key(argc, argv);
    if (strcmp(verb, "god") == 0)
        return cmd_ai_god(argc, argv);
    if (strcmp(verb, "relay") == 0)
        return cmd_ai_relay(argc, argv);
    if (strcmp(verb, "audit") == 0)
        return cmd_ai_audit(argc, argv);

    if (strcmp(verb, "list") != 0 && strcmp(verb, "select") != 0 &&
        strcmp(verb, "status") != 0 && strcmp(verb, "ask") != 0 &&
        strcmp(verb, "session") != 0 && strcmp(verb, "chat") != 0 &&
        strcmp(verb, "reload") != 0)
        return usage();
    if (strcmp(verb, "select") == 0 && argc != 4)
        return usage();
    if ((strcmp(verb, "ask") == 0 || strcmp(verb, "session") == 0) &&
        argc < 4)
        return usage();
    /* `chat new` opens a conversation; `chat end <id>` closes one;
     * `chat list` lists the saved conversations; `chat open <id>`
     * reopens one; `chat <id> <message...>` sends a turn. Anything
     * else is usage — a bare `chat`, or a turn with no message.
     * P9c: END keeps the persisted file (the conversation survives
     * for reopening); LIST / OPEN read it back. */
    if (strcmp(verb, "chat") == 0) {
        if (argc >= 4 && strcmp(argv[3], "new") == 0) {
            if (argc != 4)
                return usage();
        } else if (argc >= 4 && strcmp(argv[3], "list") == 0) {
            if (argc != 4)
                return usage();
        } else if (argc >= 4 && strcmp(argv[3], "end") == 0) {
            if (argc != 5)
                return usage();
        } else if (argc >= 4 && strcmp(argv[3], "open") == 0) {
            if (argc != 5)
                return usage();
        } else if (argc < 5) {
            return usage();
        }
    }
    if ((strcmp(verb, "list") == 0 || strcmp(verb, "status") == 0 ||
         strcmp(verb, "reload") == 0) &&
        argc != 3)
        return usage();

    int fd = connect_ai();
    if (fd < 0) {
        fprintf(stderr, "error: cannot reach the AI daemon\n");
        return 1;
    }

    /* 16 KiB: the ASK task line grows to TASK_CAP (P0). SESSION
     * (P1) carries the same task line, under the SESSION verb. */
    char cmd[16384];
    if (strcmp(verb, "select") == 0)
        snprintf(cmd, sizeof(cmd), "SELECT %s", argv[3]);
    else if (strcmp(verb, "ask") == 0) {
        size_t n = 0;
        n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, "ASK");
        for (int i = 3; i < argc && n < sizeof(cmd) - 1; i++)
            n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " %s",
                                  argv[i]);
    } else if (strcmp(verb, "session") == 0) {
        size_t n = 0;
        n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, "SESSION");
        for (int i = 3; i < argc && n < sizeof(cmd) - 1; i++)
            n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " %s",
                                  argv[i]);
    } else if (strcmp(verb, "chat") == 0) {
        /* The daemon's CHAT subcommands are uppercase (NEW / END);
         * the CLI spells them lowercase, so they are mapped here. A
         * turn joins the message words after the id, like
         * ask/session. */
        size_t n = 0;
        n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, "CHAT");
        if (strcmp(argv[3], "new") == 0) {
            n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " NEW");
        } else if (strcmp(argv[3], "list") == 0) {
            n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " LIST");
        } else if (strcmp(argv[3], "end") == 0) {
            n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " END %s",
                                  argv[4]);
        } else if (strcmp(argv[3], "open") == 0) {
            n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " OPEN %s",
                                  argv[4]);
        } else {
            for (int i = 3; i < argc && n < sizeof(cmd) - 1; i++)
                n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " %s",
                                      argv[i]);
        }
    } else if (strcmp(verb, "list") == 0)
        snprintf(cmd, sizeof(cmd), "LIST");
    else if (strcmp(verb, "reload") == 0)
        snprintf(cmd, sizeof(cmd), "RELOAD");
    else
        snprintf(cmd, sizeof(cmd), "STATUS");
    if (send_line(fd, cmd) != 0) {
        fprintf(stderr, "error: cannot talk to the AI daemon\n");
        close(fd);
        return 1;
    }
    /* 16 KiB: the CHAT reply carries the TEXT (up to 8 KiB) plus the
     * counts. ASK/SESSION replies stay short, but they share this
     * buffer. */
    char line[16384];
    /* P9b: a CHAT turn streams — the daemon writes PART lines while
     * the model is still answering, then the final OK line. Print
     * each PART the moment it arrives (flushed, so a streaming host
     * exec delivers it) and keep reading until the final line; the
     * exit code still follows the final line. P9d: the daemon writes
     * PROGRESS lines the same way, while a build runs — they print
     * the moment they arrive, exactly like PART lines. P9c: `chat list` and
     * `chat open` are multi-line the same way — the daemon writes
     * one CHAT / HISTORY line per entry, then the final OK line —
     * so they share the loop. Every other verb (including CHAT NEW
     * / END) gets exactly one reply line. The final line is the one
     * starting with "OK " or "ERR ": a data line never does (PART,
     * PROGRESS, CHAT, and HISTORY lines all carry their own prefix). */
    int is_chat_multi = strcmp(verb, "chat") == 0 &&
                        strcmp(argv[3], "new") != 0 &&
                        strcmp(argv[3], "end") != 0;
    if (is_chat_multi) {
        for (;;) {
            int n = read_line(fd, line, sizeof(line));
            if (n <= 0) {
                close(fd);
                fprintf(stderr, "error: no reply from the AI daemon\n");
                return 1;
            }
            if (strncmp(line, "OK ", 3) == 0 ||
                strncmp(line, "ERR ", 4) == 0) {
                close(fd);
                return print_reply(line);
            }
            printf("%s\n", line);
            fflush(stdout);
        }
    }
    int n = read_line(fd, line, sizeof(line));
    close(fd);
    if (n <= 0) {
        fprintf(stderr, "error: no reply from the AI daemon\n");
        return 1;
    }
    return print_reply(line);
}

/* ------------------------------------------------------------------ */
/* comms (M10) — Matrix messaging + 1:1 calls via commsd               */
/* ------------------------------------------------------------------ */

/* Talk to commsd (the Matrix daemon). One line out, one (possibly
 * long — rooms/messages are JSON arrays) line back. The daemon's
 * replies are a single bare JSON line ({ok:true,...} or
 * {ok:false,error:...}); print_reply prints it verbatim, so the RN
 * apps JSON.parse the payload — and the exit code follows the
 * payload's ok flag, so a failed verb (bad login, failed RCS probe)
 * exits 1 instead of silently succeeding. */
#define COMMS_SOCK "/run/sevyn-comms.sock"

static int connect_comms(void)
{
    return connect_sock("SEVYN_COMMS_SOCK", COMMS_SOCK);
}

/* send_line's 2048 cap is too small for a message; this one takes
 * up to 16384 bytes (room id + text, or a base64 SDP for the W7
 * pc verbs). */
static int comms_send(int fd, const char *line)
{
    size_t n = strlen(line);
    char buf[16384];
    if (n + 1 >= sizeof(buf))
        return -1;
    memcpy(buf, line, n);
    buf[n++] = '\n';
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(fd, buf + off, n - off);
        if (w <= 0)
            return -1;
        off += (size_t)w;
    }
    return 0;
}

static int comms_roundtrip(const char *cmd)
{
    int fd = connect_comms();
    if (fd < 0) {
        fprintf(stderr, "error: cannot reach the comms daemon\n");
        return 1;
    }
    if (comms_send(fd, cmd) != 0) {
        fprintf(stderr, "error: cannot talk to the comms daemon\n");
        close(fd);
        return 1;
    }
    static char reply[65536];
    int n = read_line(fd, reply, sizeof(reply));
    close(fd);
    if (n <= 0) {
        fprintf(stderr, "error: no reply from the comms daemon\n");
        return 1;
    }
    /* The daemon answers bare JSON, not the "OK "/"ERR " lines the
     * other daemons speak — print_reply prints it verbatim (the RN
     * apps parse it), but its fallthrough returns 0 even for
     * {ok:false,...}. The exit code must follow the payload: a failed
     * verb exits 1. (ok is always the daemon's first key.) */
    int rc = print_reply(reply);
    if (rc == 0 && strncmp(reply, "{\"ok\":false", 11) == 0)
        return 1;
    return rc;
}

/* Read a password from a file (and unlink it right after — the file
 * must not linger). Returns 0 on success. */
static int read_password_file(const char *path, char *out, size_t cap)
{
    FILE *f = fopen(path, "r");
    if (!f)
        return -1;
    size_t n = fread(out, 1, cap - 1, f);
    fclose(f);
    unlink(path);
    while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == '\r'))
        n--;
    out[n] = '\0';
    return n > 0 ? 0 : -1;
}

static int cmd_comms(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    /* --socket <path> talks to a commsd other than the system one.
     * (The M10 check runs a second daemon for the peer user, and the
     * Terminal has no shell env assignment, so the socket must ride
     * on the command line. setenv is safe here: this process runs
     * one command, then exits.) */
    if (strcmp(argv[2], "--socket") == 0) {
        if (argc < 5)
            return usage();
        setenv("SEVYN_COMMS_SOCK", argv[3], 1);
        argv += 2;
        argc -= 2;
    }
    const char *verb = argv[2];

    if (strcmp(verb, "login") == 0) {
        /* login <user> [--password-file <path> | <password>]
         *        [homeserver]
         * The password comes from argv (the RN apps have no stdin —
         * same root-only visibility as `sevyn files write`), from a
         * --password-file (read + unlinked at once), or from stdin
         * (the Terminal). It travels to the daemon over the local
         * socket only, and is never logged. Passwords with spaces
         * are not supported (the daemon's protocol is whitespace
         * separated). */
        if (argc < 4 || argc > 7)
            return usage();
        const char *user = argv[3];
        const char *homeserver = NULL;
        char password[1024];
        if (argc >= 5 && strcmp(argv[4], "--password-file") == 0) {
            if (argc < 6)
                return usage();
            if (read_password_file(argv[5], password, sizeof(password)) != 0) {
                fprintf(stderr, "error: cannot read password file\n");
                return 1;
            }
            if (argc >= 7)
                homeserver = argv[6];
        } else if (argc >= 5 && strncmp(argv[4], "--", 2) != 0) {
            if (strlen(argv[4]) >= sizeof(password)) {
                fprintf(stderr, "error: password too long\n");
                return 1;
            }
            strcpy(password, argv[4]);
            if (argc >= 6)
                homeserver = argv[5];
        } else if (argc == 4) {
            /* Password from stdin; homeserver is the default. (A
             * homeserver with a stdin password needs --password-file
             * or the argv form — the two are ambiguous otherwise.) */
            if (!fgets(password, (int)sizeof(password), stdin)) {
                fprintf(stderr, "error: no password on stdin\n");
                return 1;
            }
            size_t n = strlen(password);
            while (n > 0 && (password[n - 1] == '\n' || password[n - 1] == '\r'))
                password[--n] = '\0';
            if (n == 0) {
                fprintf(stderr, "error: empty password\n");
                return 1;
            }
        } else {
            return usage();
        }
        char cmd[2048];
        if (homeserver)
            snprintf(cmd, sizeof(cmd), "LOGIN %s %s %s", user, password, homeserver);
        else
            snprintf(cmd, sizeof(cmd), "LOGIN %s %s", user, password);
        memset(password, 0, sizeof(password));
        return comms_roundtrip(cmd);
    }

    if (strcmp(verb, "status") == 0 && argc == 3)
        return comms_roundtrip("STATUS");
    if (strcmp(verb, "logout") == 0 && argc == 3)
        return comms_roundtrip("LOGOUT");
    if (strcmp(verb, "rooms") == 0 && argc == 3)
        return comms_roundtrip("ROOMS");
    if (strcmp(verb, "calls") == 0 && argc == 3)
        return comms_roundtrip("CALLS");
    if (strcmp(verb, "messages") == 0 && (argc == 4 || argc == 5)) {
        char cmd[512];
        if (argc == 5)
            snprintf(cmd, sizeof(cmd), "MESSAGES %s %s", argv[3], argv[4]);
        else
            snprintf(cmd, sizeof(cmd), "MESSAGES %s", argv[3]);
        return comms_roundtrip(cmd);
    }
    if (strcmp(verb, "send") == 0 && argc >= 5) {
        char cmd[8192];
        size_t n = (size_t)snprintf(cmd, sizeof(cmd), "SEND %s", argv[3]);
        for (int i = 4; i < argc && n < sizeof(cmd) - 1; i++)
            n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " %s", argv[i]);
        if (n >= sizeof(cmd) - 1) {
            fprintf(stderr, "error: message too long\n");
            return 1;
        }
        return comms_roundtrip(cmd);
    }
    if (strcmp(verb, "call") == 0 && (argc >= 4 && argc <= 6)) {
        /* RTC-first is the daemon default since 2026-12-08 (CALL
         * tries MatrixRTC, then the legacy invite). --legacy rides
         * last and skips RTC for a legacy-only peer:
         * `call <target> --video|--audio [--legacy]`. */
        char cmd[512];
        const char *flag = "--video";
        int legacy = 0;
        if (argc >= 5) {
            if (strcmp(argv[4], "--video") == 0) flag = "--video";
            else if (strcmp(argv[4], "--audio") == 0) flag = "--audio";
            else return usage();
        }
        if (argc == 6) {
            if (strcmp(argv[5], "--legacy") == 0) legacy = 1;
            else return usage();
        }
        snprintf(cmd, sizeof(cmd), "CALL %s %s%s", argv[3], flag,
                 legacy ? " --legacy" : "");
        return comms_roundtrip(cmd);
    }
    if (strcmp(verb, "answer") == 0 && (argc == 3 || argc == 4)) {
        char cmd[512];
        if (argc == 4)
            snprintf(cmd, sizeof(cmd), "ANSWER %s", argv[3]);
        else
            snprintf(cmd, sizeof(cmd), "ANSWER");
        return comms_roundtrip(cmd);
    }
    if (strcmp(verb, "hangup") == 0 && (argc == 3 || argc == 4)) {
        char cmd[512];
        if (argc == 4)
            snprintf(cmd, sizeof(cmd), "HANGUP %s", argv[3]);
        else
            snprintf(cmd, sizeof(cmd), "HANGUP");
        return comms_roundtrip(cmd);
    }
    /* MatrixRTC (P5): the daemon's RTCCALL/RTCJOIN/RTCLEAVE verbs
     * were never forwarded — `sevyn comms rtccall` fell through to
     * usage(), so the app showed "Could not start the call" before
     * the daemon ever saw the verb. Mirror `call`/`answer`/
     * `hangup`: rtccall takes the same target + --video/--audio
     * (defaulting to --video, like `call`); rtcjoin needs the
     * call id (the daemon throws without one); rtcleave takes an
     * optional id (the daemon leaves the single live RTC call
     * without one). The UI answers and hangs up RTC calls through
     * `answer`/`hangup` (the daemon routes on the call's rtc flag),
     * so rtcjoin/rtcleave are the Terminal/manual forms. */
    if (strcmp(verb, "rtccall") == 0 && (argc == 4 || argc == 5)) {
        char cmd[512];
        if (argc == 5 && strcmp(argv[4], "--video") == 0)
            snprintf(cmd, sizeof(cmd), "RTCCALL %s --video", argv[3]);
        else if (argc == 5 && strcmp(argv[4], "--audio") == 0)
            snprintf(cmd, sizeof(cmd), "RTCCALL %s --audio", argv[3]);
        else if (argc == 4)
            snprintf(cmd, sizeof(cmd), "RTCCALL %s --video", argv[3]);
        else
            return usage();
        return comms_roundtrip(cmd);
    }
    if (strcmp(verb, "rtcjoin") == 0 && argc == 4) {
        char cmd[512];
        snprintf(cmd, sizeof(cmd), "RTCJOIN %s", argv[3]);
        return comms_roundtrip(cmd);
    }
    if (strcmp(verb, "rtcleave") == 0 && (argc == 3 || argc == 4)) {
        char cmd[512];
        if (argc == 4)
            snprintf(cmd, sizeof(cmd), "RTCLEAVE %s", argv[3]);
        else
            snprintf(cmd, sizeof(cmd), "RTCLEAVE");
        return comms_roundtrip(cmd);
    }
    /* Native media path (DESIGN.md §6–§7): `sevyn comms media`
     * reports the RTC media path, `sevyn comms media native |
     * chromium` switches it live for the NEXT RTC call (a call
     * already in progress keeps the implementation it joined
     * with). The daemon owns the mode; this CLI never sees media.
     * An unknown mode is a usage error, like `frobnicate`. */
    if (strcmp(verb, "media") == 0 && (argc == 3 || argc == 4)) {
        if (argc == 3) return comms_roundtrip("MEDIA");
        if (strcmp(argv[3], "chromium") == 0 || strcmp(argv[3], "native") == 0) {
            char cmd[64];
            snprintf(cmd, sizeof(cmd), "MEDIA %s", argv[3]);
            return comms_roundtrip(cmd);
        }
        return usage();
    }
    /* New message flow (#295): `sevyn comms dm <userId>` resolves
     * (or creates) the DM room — same missing-forwarder gap as
     * rtccall, same file. */
    if (strcmp(verb, "dm") == 0 && argc == 4) {
        char cmd[512];
        snprintf(cmd, sizeof(cmd), "DM %s", argv[3]);
        return comms_roundtrip(cmd);
    }
    if (strcmp(verb, "rcs") == 0 && argc == 4 &&
        (strcmp(argv[3], "status") == 0 || strcmp(argv[3], "probe") == 0)) {
        char cmd[64];
        snprintf(cmd, sizeof(cmd), "RCS %s", argv[3]);
        return comms_roundtrip(cmd);
    }
    /* W7 Wave D app media: thin forwarders to commsd's LK and PC
     * verbs. The LiveKit token rides argv like the comms password
     * (root-only ps visibility); the host redacts the EXEC log
     * line for `comms livekit join` and commsd never logs it.
     * SDP/candidates/data are base64 (whitespace-free). */
    if (strcmp(verb, "livekit") == 0 && argc >= 4) {
        char cmd[8192];
        if (strcmp(argv[3], "join") == 0 && argc >= 6 && argc <= 8) {
            int n = snprintf(cmd, sizeof(cmd), "LKJOIN %s %s", argv[4], argv[5]);
            for (int i = 6; i < argc; i++) {
                if (strcmp(argv[i], "--video") != 0 &&
                    strcmp(argv[i], "--no-audio") != 0)
                    return usage();
                n += snprintf(cmd + n, sizeof(cmd) - (size_t)n, " %s", argv[i]);
            }
            if (n >= (int)sizeof(cmd)) return usage();
            return comms_roundtrip(cmd);
        }
        if (strcmp(argv[3], "leave") == 0 && argc == 4)
            return comms_roundtrip("LKLEAVE");
        if (strcmp(argv[3], "status") == 0 && argc == 4)
            return comms_roundtrip("LKSTATUS");
        if ((strcmp(argv[3], "mic") == 0 || strcmp(argv[3], "camera") == 0) &&
            argc == 5 &&
            (strcmp(argv[4], "on") == 0 || strcmp(argv[4], "off") == 0)) {
            snprintf(cmd, sizeof(cmd), "%s %s",
                     strcmp(argv[3], "mic") == 0 ? "LKMIC" : "LKCAM", argv[4]);
            return comms_roundtrip(cmd);
        }
        if (strcmp(argv[3], "data") == 0 && (argc == 5 || argc == 6)) {
            if (argc == 6 && strcmp(argv[5], "--lossy") != 0)
                return usage();
            snprintf(cmd, sizeof(cmd), "LKDATA %s%s", argv[4],
                     argc == 6 ? " --lossy" : "");
            return comms_roundtrip(cmd);
        }
        return usage();
    }
    if (strcmp(verb, "pc") == 0 && argc >= 5) {
        char cmd[16384];
        const char *sub = argv[3];
        if (strcmp(sub, "offer") == 0 && argc >= 5 && argc <= 7) {
            int n = snprintf(cmd, sizeof(cmd), "PCOFFER %s", argv[4]);
            for (int i = 5; i < argc; i++)
                n += snprintf(cmd + n, sizeof(cmd) - (size_t)n, " %s", argv[i]);
            if (n >= (int)sizeof(cmd)) return usage();
            return comms_roundtrip(cmd);
        }
        if ((strcmp(sub, "answer") == 0 || strcmp(sub, "remote") == 0 ||
             strcmp(sub, "ice") == 0) &&
            argc == 6) {
            const char *daemon_verb = strcmp(sub, "answer") == 0  ? "PCANSWER"
                                      : strcmp(sub, "remote") == 0 ? "PCREMOTE"
                                                                   : "PCICE";
            int n = snprintf(cmd, sizeof(cmd), "%s %s %s", daemon_verb,
                             argv[4], argv[5]);
            if (n >= (int)sizeof(cmd)) return usage();
            return comms_roundtrip(cmd);
        }
        if ((strcmp(sub, "candidates") == 0 || strcmp(sub, "state") == 0 ||
             strcmp(sub, "close") == 0) &&
            argc == 5) {
            const char *daemon_verb = strcmp(sub, "candidates") == 0 ? "PCCANDS"
                                      : strcmp(sub, "state") == 0    ? "PCSTATE"
                                                                     : "PCCLOSE";
            snprintf(cmd, sizeof(cmd), "%s %s", daemon_verb, argv[4]);
            return comms_roundtrip(cmd);
        }
        return usage();
    }
    /* Calls finish: pins/blocked (persistent in commsd), history
     * clear, presence, directory, and live-call mute/camera.
     * Thin forwarders like the rest — the daemon owns the state
     * and the media routing; mute on = muted, camera on = camera
     * on (the daemon's CALLMUTE/CALLCAM contract). */
    if ((strcmp(verb, "pin") == 0 || strcmp(verb, "unpin") == 0 ||
         strcmp(verb, "block") == 0 || strcmp(verb, "unblock") == 0) &&
        argc == 4) {
        const char *daemon_verb = strcmp(verb, "pin") == 0    ? "PIN"
                                  : strcmp(verb, "unpin") == 0  ? "UNPIN"
                                  : strcmp(verb, "block") == 0  ? "BLOCK"
                                                                : "UNBLOCK";
        char cmd[512];
        snprintf(cmd, sizeof(cmd), "%s %s", daemon_verb, argv[3]);
        return comms_roundtrip(cmd);
    }
    if (strcmp(verb, "pins") == 0 && argc == 3)
        return comms_roundtrip("PINS");
    if (strcmp(verb, "blocked") == 0 && argc == 3)
        return comms_roundtrip("BLOCKED");
    if (strcmp(verb, "history-clear") == 0 && argc == 3)
        return comms_roundtrip("HISTORYCLEAR");
    if (strcmp(verb, "presence") == 0 && argc >= 4) {
        char cmd[4096];
        size_t n = (size_t)snprintf(cmd, sizeof(cmd), "PRESENCE");
        for (int i = 3; i < argc && n < sizeof(cmd) - 1; i++)
            n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " %s", argv[i]);
        if (n >= sizeof(cmd) - 1) {
            fprintf(stderr, "error: presence list too long\n");
            return 1;
        }
        return comms_roundtrip(cmd);
    }
    if (strcmp(verb, "directory") == 0 && argc >= 4) {
        char cmd[1024];
        size_t n = (size_t)snprintf(cmd, sizeof(cmd), "DIRECTORY");
        for (int i = 3; i < argc && n < sizeof(cmd) - 1; i++)
            n += (size_t)snprintf(cmd + n, sizeof(cmd) - n, " %s", argv[i]);
        if (n >= sizeof(cmd) - 1) {
            fprintf(stderr, "error: directory term too long\n");
            return 1;
        }
        return comms_roundtrip(cmd);
    }
    if ((strcmp(verb, "mute") == 0 || strcmp(verb, "camera") == 0) &&
        argc == 4 &&
        (strcmp(argv[3], "on") == 0 || strcmp(argv[3], "off") == 0)) {
        char cmd[64];
        snprintf(cmd, sizeof(cmd), "%s %s",
                 strcmp(verb, "mute") == 0 ? "CALLMUTE" : "CALLCAM", argv[3]);
        return comms_roundtrip(cmd);
    }
    /* Sevyn ID sign-in via MAS (P3): thin forwarders to the
     * daemon's SEVYNID verbs — the daemon owns the PKCE, the
     * token exchange, and the account record; this CLI never sees
     * a token. The code/state are single-use argv tokens (the
     * daemon enforces the shape); the authorize URL comes back as
     * the daemon's JSON reply. */
    if (strcmp(verb, "sevynid") == 0 && argc >= 4) {
        if (strcmp(argv[3], "begin") == 0 && argc == 4)
            return comms_roundtrip("SEVYNID BEGIN");
        if (strcmp(argv[3], "exchange") == 0 && argc == 6) {
            char cmd[1200];
            snprintf(cmd, sizeof(cmd), "SEVYNID EXCHANGE %s %s", argv[4], argv[5]);
            return comms_roundtrip(cmd);
        }
        if (strcmp(argv[3], "refresh") == 0 && argc == 4)
            return comms_roundtrip("SEVYNID REFRESH");
        return usage();
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* music — native audio service via audiod (v2/audio)                 */
/* ------------------------------------------------------------------ */

/* Talk to audiod (the native audio daemon). One line out, one bare
 * JSON line back ({ok:true,...} or {ok:false,error,code}); print_reply
 * prints it verbatim (the RN apps JSON.parse the payload), and the
 * exit code follows the payload's ok flag. The reply buffer is 64 KiB
 * like comms_roundtrip's — a SCAN of a large library is a long line. */
#define AUDIO_SOCK "/run/sevyn-audio.sock"

static int connect_audio(void)
{
    return connect_sock("SEVYN_AUDIO_SOCK", AUDIO_SOCK);
}

/* One audiod line out, reply into `reply` (not printed). Returns 0
 * when a reply line was read — even an {ok:false} one — and 1 on
 * transport failure (reply set to ""). The DJ translator below
 * needs silent DJSTATUS reads (EQ band form, FX wet/type, cue
 * point) before it can build the real verb. */
static int audio_query(const char *cmd, char *reply, size_t cap)
{
    reply[0] = '\0';
    int fd = connect_audio();
    if (fd < 0)
        return 1;
    if (comms_send(fd, cmd) != 0) {
        close(fd);
        return 1;
    }
    int n = read_line(fd, reply, cap);
    close(fd);
    return n > 0 ? 0 : 1;
}

static int audio_print_reply(const char *reply)
{
    int rc = print_reply(reply);
    if (rc == 0 && strncmp(reply, "{\"ok\":false", 11) == 0)
        return 1;
    return rc;
}

static int audio_roundtrip(const char *cmd)
{
    static char reply[65536];
    if (audio_query(cmd, reply, sizeof(reply)) != 0) {
        fprintf(stderr, "error: cannot reach the audio daemon\n");
        return 1;
    }
    return audio_print_reply(reply);
}

/* ------------------------------------------------------------------ */
/* music dj — Radio DJ decks: CLI subverbs -> audiod DJ* verbs        */
/* ------------------------------------------------------------------ */

/* The Radio app (and the Terminal) speak friendly subverbs; audiod
 * speaks DJSTATUS/DJLOAD/… with its own ranges. This translator is
 * the one place the two meet:
 *   status                       -> DJSTATUS
 *   load a|b <path>              -> DJLOAD A|B <path> (spaces ok)
 *   load a|b <url> [token]       -> DJLOAD A|B <url> [token]
 *                                   (token = Authorization: Bearer
 *                                   in audiod; never in status/logs)
 *   load a|b station:<id> <tok>  -> DJLOAD A|B
 *                                   https://music.sevynos.org/api/
 *                                   tracks/<id>/file <tok>
 *   play|pause|eject a|b         -> DJPLAY|DJPAUSE|DJUNLOAD
 *   cue a|b                      -> DJSEEK to the deck's cueSec
 *                                   (read via DJSTATUS) + DJPAUSE
 *                                   (audiod DJCUE only *sets* a cue)
 *   seek|pitch|filter a|b <v>    -> DJSEEK|DJPITCH|DJFILTER
 *   channel a|b <0..100>         -> DJCHANNEL (channel volume)
 *   gain a|b <dB -24..+6>        -> DJCHANNEL, linear map
 *                                   (0 dB = 80, +6 = 100, -24 = 0)
 *   eq a|b <low> <mid> <high>    -> DJEQ (all three bands)
 *   eq a|b <low|mid|high> <dB>   -> DJEQ with the other bands read
 *                                   from DJSTATUS first
 *   crossfader <0..100>          -> DJXFADER <-100..100>
 *                                   (0 = A, 50 = center, 100 = B)
 *   master <0..100>              -> DJMASTER
 *   fx <echo|reverb|flanger> on|off [wet]
 *                                -> DJFX <type> BOTH <wet>, or
 *                                   DJFX off BOTH <wet> (off only
 *                                   when that FX is the active one;
 *                                   otherwise a no-op status reply)
 *   fx <phaser|gate|crush> …     -> honest unsupported error (the
 *                                   engine has no such effect)
 *   fx-amount <0..100>           -> DJFX <current type> BOTH <wet>
 *                                   (type read via DJSTATUS; wet is
 *                                   stored even while FX is off)
 *   pad <1..6|name>              -> DJPAD airhorn|siren|rewind|
 *                                   scratch|shot|echo-out
 *   broadcast <url> <sess> <tok> -> DJBROADCAST <url> <sess> <tok>
 *   broadcast off                -> DJBROADCAST OFF
 *   sync|loop …                  -> honest unsupported error (no
 *                                   BPM analysis in the engine, so
 *                                   sync/beat-loop cannot be faked)
 *   stop                         -> DJSTOP
 * Every reply is audiod's own JSON ({ok:true,dj:{…}} /
 * {ok:false,code,error}); translator refusals use the same shape
 * so the app surfaces them verbatim. */

static int dj_fail(const char *code, const char *msg)
{
    printf("{\"ok\":false,\"code\":\"%s\",\"error\":\"%s\"}\n", code, msg);
    return 1;
}

static int dj_deck(const char *s, char *out)
{
    if (s && (strcmp(s, "a") == 0 || strcmp(s, "A") == 0)) {
        *out = 'A';
        return 0;
    }
    if (s && (strcmp(s, "b") == 0 || strcmp(s, "B") == 0)) {
        *out = 'B';
        return 1;
    }
    return -1;
}

static int dj_parse_num(const char *s, double *out)
{
    if (!s || !*s)
        return 0;
    char *end = NULL;
    double v = strtod(s, &end);
    if (end == s || *end != '\0')
        return 0;
    *out = v;
    return 1;
}

static int dj_round(double v)
{
    return (int)(v + (v >= 0 ? 0.5 : -0.5));
}

/* nth occurrence of `needle` in `hay`, or NULL. */
static const char *dj_nth(const char *hay, const char *needle, int nth)
{
    const char *p = hay;
    for (int i = 0; i <= nth; i++) {
        p = strstr(p, needle);
        if (!p)
            return NULL;
        if (i < nth)
            p += strlen(needle);
    }
    return p;
}

/* Silent DJSTATUS into a caller buffer. 0 on a reply, 1 when the
 * daemon is unreachable (caller reports that, not a guess). */
static int dj_status(char *reply, size_t cap)
{
    return audio_query("DJSTATUS", reply, cap);
}

/* Current FX type ("off"/"echo"/…) + wet from a DJSTATUS reply. */
static int dj_status_fx(const char *reply, char *type, size_t cap, int *wet)
{
    const char *fx = strstr(reply, "\"fx\":");
    const char *p = fx ? strstr(fx, "\"type\":") : NULL;
    if (!p)
        return 0;
    p = strchr(p + strlen("\"type\":"), '"');
    if (!p)
        return 0;
    p++;
    const char *q = strchr(p, '"');
    if (!q || (size_t)(q - p) >= cap)
        return 0;
    memcpy(type, p, (size_t)(q - p));
    type[q - p] = '\0';
    const char *w = strstr(q, "\"wet\":");
    *wet = w ? atoi(w + strlen("\"wet\":")) : 50;
    return 1;
}

static int cmd_music_dj(int argc, char **argv)
{
    /* argv[2] = "dj", argv[3] = subverb, argv[4..] = its args. */
    const char *sub = argv[3];
    char cmd[8192];
    char deck;
    int deck_idx;

    if (strcmp(sub, "status") == 0 && argc == 4)
        return audio_roundtrip("DJSTATUS");
    if (strcmp(sub, "stop") == 0 && argc == 4)
        return audio_roundtrip("DJSTOP");

    if (strcmp(sub, "sync") == 0)
        return dj_fail("unsupported",
                       "SYNC needs BPM analysis, which the DJ engine "
                       "does not do yet - match pitch by ear");
    if (strcmp(sub, "loop") == 0)
        return dj_fail("unsupported",
                       "Beat loops need BPM analysis, which the DJ "
                       "engine does not do yet");

    if (strcmp(sub, "load") == 0) {
        if (argc < 6 || (deck_idx = dj_deck(argv[4], &deck)) < 0)
            return dj_fail("bad-argument",
                           "usage: sevyn music dj load a|b "
                           "<path|url|station:id> [token]");
        const char *src = argv[5];
        if (strncmp(src, "station:", 8) == 0) {
            const char *id = src + 8;
            if (!*id || argc != 7)
                return dj_fail("bad-argument",
                               "station tracks load with your login "
                               "token: sevyn music dj load a|b "
                               "station:<id> <token>");
            for (const char *c = id; *c; c++)
                if (!isdigit((unsigned char)*c))
                    return dj_fail("bad-argument",
                                   "station:<id> needs a numeric track id");
            snprintf(cmd, sizeof(cmd),
                     "DJLOAD %c https://music.sevynos.org/api/tracks/%s/file %s",
                     deck, id, argv[6]);
            return audio_roundtrip(cmd);
        }
        if (strncasecmp(src, "http://", 7) == 0 ||
            strncasecmp(src, "https://", 8) == 0) {
            if (argc == 6)
                snprintf(cmd, sizeof(cmd), "DJLOAD %c %s", deck, src);
            else if (argc == 7)
                snprintf(cmd, sizeof(cmd), "DJLOAD %c %s %s", deck, src,
                         argv[6]);
            else
                return dj_fail("bad-argument",
                               "usage: sevyn music dj load a|b <url> [token]");
            return audio_roundtrip(cmd);
        }
        /* Local path: rejoin the rest so paths with spaces work. */
        size_t off = (size_t)snprintf(cmd, sizeof(cmd), "DJLOAD %c", deck);
        for (int i = 5; i < argc; i++) {
            if (off + strlen(argv[i]) + 2 >= sizeof(cmd))
                return dj_fail("bad-argument", "path too long");
            off += (size_t)snprintf(cmd + off, sizeof(cmd) - off, " %s",
                                    argv[i]);
        }
        return audio_roundtrip(cmd);
    }

    if ((strcmp(sub, "play") == 0 || strcmp(sub, "pause") == 0 ||
         strcmp(sub, "eject") == 0) &&
        argc == 5 && (deck_idx = dj_deck(argv[4], &deck)) >= 0) {
        const char *verb = strcmp(sub, "play") == 0    ? "DJPLAY"
                           : strcmp(sub, "pause") == 0 ? "DJPAUSE"
                                                       : "DJUNLOAD";
        snprintf(cmd, sizeof(cmd), "%s %c", verb, deck);
        return audio_roundtrip(cmd);
    }

    if (strcmp(sub, "cue") == 0 && argc == 5 &&
        (deck_idx = dj_deck(argv[4], &deck)) >= 0) {
        static char reply[65536];
        if (dj_status(reply, sizeof(reply)) != 0)
            return dj_fail("unavailable", "cannot reach the audio daemon");
        const char *p = dj_nth(reply, "\"cueSec\":", deck_idx);
        double cue = p ? strtod(p + strlen("\"cueSec\":"), NULL) : 0;
        snprintf(cmd, sizeof(cmd), "DJSEEK %c %.3f", deck, cue);
        if (audio_query(cmd, reply, sizeof(reply)) != 0)
            return dj_fail("unavailable", "cannot reach the audio daemon");
        if (strncmp(reply, "{\"ok\":false", 11) == 0)
            return audio_print_reply(reply);
        snprintf(cmd, sizeof(cmd), "DJPAUSE %c", deck);
        return audio_roundtrip(cmd);
    }

    if ((strcmp(sub, "seek") == 0 || strcmp(sub, "pitch") == 0 ||
         strcmp(sub, "filter") == 0 || strcmp(sub, "channel") == 0) &&
        argc == 6 && (deck_idx = dj_deck(argv[4], &deck)) >= 0) {
        const char *verb = strcmp(sub, "seek") == 0     ? "DJSEEK"
                           : strcmp(sub, "pitch") == 0  ? "DJPITCH"
                           : strcmp(sub, "filter") == 0 ? "DJFILTER"
                                                        : "DJCHANNEL";
        snprintf(cmd, sizeof(cmd), "%s %c %s", verb, deck, argv[5]);
        return audio_roundtrip(cmd);
    }

    if (strcmp(sub, "gain") == 0 && argc == 6 &&
        (deck_idx = dj_deck(argv[4], &deck)) >= 0) {
        double db;
        if (!dj_parse_num(argv[5], &db))
            return dj_fail("bad-argument",
                           "usage: sevyn music dj gain a|b <dB -24..+6>");
        if (db < -24)
            db = -24;
        if (db > 6)
            db = 6;
        snprintf(cmd, sizeof(cmd), "DJCHANNEL %c %d", deck,
                 dj_round((db + 24) / 30 * 100));
        return audio_roundtrip(cmd);
    }

    if (strcmp(sub, "eq") == 0 && argc >= 6 &&
        (deck_idx = dj_deck(argv[4], &deck)) >= 0) {
        if (argc == 8) { /* all three bands, the app's form */
            snprintf(cmd, sizeof(cmd), "DJEQ %c %s %s %s", deck, argv[5],
                     argv[6], argv[7]);
            return audio_roundtrip(cmd);
        }
        if (argc == 7) { /* one band: keep the other two */
            int band = strcmp(argv[5], "low") == 0   ? 0
                       : strcmp(argv[5], "mid") == 0 ? 1
                       : strcmp(argv[5], "high") == 0 ? 2
                                                       : -1;
            double db;
            if (band < 0 || !dj_parse_num(argv[6], &db))
                return dj_fail("bad-argument",
                               "usage: sevyn music dj eq a|b "
                               "<low|mid|high> <dB> or eq a|b "
                               "<lowDb> <midDb> <highDb>");
            static char reply[65536];
            if (dj_status(reply, sizeof(reply)) != 0)
                return dj_fail("unavailable",
                               "cannot reach the audio daemon");
            const char *p = dj_nth(reply, "\"eqDb\":", deck_idx);
            double eq[3] = {0, 0, 0};
            if (p && (p = strchr(p, '[')) != NULL) {
                const char *v = p + 1;
                for (int i = 0; i < 3; i++) {
                    eq[i] = strtod(v, (char **)&v);
                    if (*v == ',')
                        v++;
                }
            }
            eq[band] = db;
            snprintf(cmd, sizeof(cmd), "DJEQ %c %.1f %.1f %.1f", deck,
                     eq[0], eq[1], eq[2]);
            return audio_roundtrip(cmd);
        }
        return dj_fail("bad-argument",
                       "usage: sevyn music dj eq a|b <lowDb> <midDb> "
                       "<highDb>");
    }

    if (strcmp(sub, "crossfader") == 0 && argc == 5) {
        double v;
        if (!dj_parse_num(argv[4], &v))
            return dj_fail("bad-argument",
                           "usage: sevyn music dj crossfader <0..100> "
                           "(0 = deck A, 50 = center, 100 = deck B)");
        if (v < 0)
            v = 0;
        if (v > 100)
            v = 100;
        snprintf(cmd, sizeof(cmd), "DJXFADER %d", dj_round(v * 2 - 100));
        return audio_roundtrip(cmd);
    }

    if (strcmp(sub, "master") == 0 && argc == 5) {
        snprintf(cmd, sizeof(cmd), "DJMASTER %s", argv[4]);
        return audio_roundtrip(cmd);
    }

    if (strcmp(sub, "fx") == 0 && (argc == 6 || argc == 7)) {
        const char *name = argv[4];
        if (strcmp(name, "phaser") == 0 || strcmp(name, "gate") == 0 ||
            strcmp(name, "crush") == 0) {
            char msg[128];
            snprintf(msg, sizeof(msg),
                     "The DJ engine has no %s effect yet - echo, "
                     "reverb and flanger are the real ones",
                     name);
            return dj_fail("unsupported", msg);
        }
        if (strcmp(name, "echo") != 0 && strcmp(name, "reverb") != 0 &&
            strcmp(name, "flanger") != 0)
            return dj_fail("bad-argument",
                           "usage: sevyn music dj fx "
                           "<echo|reverb|flanger> <on|off> [wet 0..100]");
        int on = strcmp(argv[5], "on") == 0;
        if (!on && strcmp(argv[5], "off") != 0)
            return dj_fail("bad-argument",
                           "usage: sevyn music dj fx "
                           "<echo|reverb|flanger> <on|off> [wet 0..100]");
        static char reply[65536];
        char type[16] = "off";
        int wet = 50;
        int have_status = dj_status(reply, sizeof(reply)) == 0 &&
                          dj_status_fx(reply, type, sizeof(type), &wet);
        if (argc == 7) {
            double w;
            if (!dj_parse_num(argv[6], &w))
                return dj_fail("bad-argument", "fx wet must be 0..100");
            wet = dj_round(w < 0 ? 0 : w > 100 ? 100 : w);
        }
        if (on) {
            snprintf(cmd, sizeof(cmd), "DJFX %s BOTH %d", name, wet);
            return audio_roundtrip(cmd);
        }
        /* Off: only kill the unit when this FX is the active one;
         * turning off an inactive FX is a no-op status reply. */
        if (have_status && strcmp(type, name) != 0)
            return audio_print_reply(reply);
        snprintf(cmd, sizeof(cmd), "DJFX off BOTH %d", wet);
        return audio_roundtrip(cmd);
    }

    if (strcmp(sub, "fx-amount") == 0 && argc == 5) {
        double w;
        if (!dj_parse_num(argv[4], &w))
            return dj_fail("bad-argument",
                           "usage: sevyn music dj fx-amount <0..100>");
        int wet = dj_round(w < 0 ? 0 : w > 100 ? 100 : w);
        static char reply[65536];
        char type[16] = "off";
        int cur_wet = 50;
        if (dj_status(reply, sizeof(reply)) != 0 ||
            !dj_status_fx(reply, type, sizeof(type), &cur_wet))
            return dj_fail("unavailable", "cannot reach the audio daemon");
        snprintf(cmd, sizeof(cmd), "DJFX %s BOTH %d", type, wet);
        return audio_roundtrip(cmd);
    }

    if (strcmp(sub, "pad") == 0 && argc == 5) {
        static const char *pads[] = {"airhorn", "siren",  "rewind",
                                     "scratch", "shot",   "echo-out"};
        const char *name = NULL;
        if (strlen(argv[4]) == 1 && argv[4][0] >= '1' &&
            argv[4][0] <= '6')
            name = pads[argv[4][0] - '1'];
        else
            for (int i = 0; i < 6; i++)
                if (strcmp(argv[4], pads[i]) == 0)
                    name = pads[i];
        if (!name)
            return dj_fail("bad-argument",
                           "usage: sevyn music dj pad <1..6> (airhorn, "
                           "siren, rewind, scratch, shot, echo-out)");
        snprintf(cmd, sizeof(cmd), "DJPAD %s", name);
        return audio_roundtrip(cmd);
    }

    if (strcmp(sub, "broadcast") == 0) {
        if (argc == 5 && strcmp(argv[4], "off") == 0)
            return audio_roundtrip("DJBROADCAST OFF");
        if (argc == 7) {
            snprintf(cmd, sizeof(cmd), "DJBROADCAST %s %s %s", argv[4],
                     argv[5], argv[6]);
            return audio_roundtrip(cmd);
        }
        return dj_fail("bad-argument",
                       "usage: sevyn music dj broadcast <chunk-url> "
                       "<session> <token> | broadcast off");
    }

    if (strcmp(sub, "on-air") == 0) {
        if (argc == 5 && strcmp(argv[4], "off") == 0)
            return audio_roundtrip("DJBROADCAST OFF");
        return dj_fail("unsupported",
                       "Going ON AIR needs a live session from the "
                       "Radio app (it signs in and opens one) - use "
                       "the mixer's ON AIR button");
    }

    {
        char msg[160];
        snprintf(msg, sizeof(msg),
                 "unknown dj subverb - status, load, play, pause, "
                 "cue, eject, seek, pitch, channel, eq, filter, "
                 "crossfader, master, fx, fx-amount, pad, "
                 "broadcast, stop");
        return dj_fail("bad-argument", msg);
    }
}


static int cmd_music(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    /* --socket <path> talks to an audiod other than the system one
     * (the harness runs its own daemon on a temp socket; the
     * Terminal has no shell env assignment, so the socket rides on
     * the command line — same convention as `sevyn comms`). */
    if (strcmp(argv[2], "--socket") == 0) {
        if (argc < 5)
            return usage();
        setenv("SEVYN_AUDIO_SOCK", argv[3], 1);
        argv += 2;
        argc -= 2;
    }
    const char *verb = argv[2];

    if (strcmp(verb, "status") == 0 && argc == 3)
        return audio_roundtrip("STATUS");
    if (strcmp(verb, "pause") == 0 && argc == 3)
        return audio_roundtrip("PAUSE");
    if (strcmp(verb, "resume") == 0 && argc == 3)
        return audio_roundtrip("RESUME");
    if (strcmp(verb, "stop") == 0 && argc == 3)
        return audio_roundtrip("STOP");
    if (strcmp(verb, "play") == 0 && argc == 4) {
        char cmd[4096];
        snprintf(cmd, sizeof(cmd), "PLAY %s", argv[3]);
        return audio_roundtrip(cmd);
    }
    if (strcmp(verb, "seek") == 0 && argc == 4) {
        char cmd[64];
        snprintf(cmd, sizeof(cmd), "SEEK %s", argv[3]);
        return audio_roundtrip(cmd);
    }
    if (strcmp(verb, "volume") == 0 && argc == 4) {
        char cmd[64];
        snprintf(cmd, sizeof(cmd), "VOLUME %s", argv[3]);
        return audio_roundtrip(cmd);
    }
    if (strcmp(verb, "record") == 0 && argc == 4) {
        char cmd[4096];
        snprintf(cmd, sizeof(cmd), "RECORD %s", argv[3]);
        return audio_roundtrip(cmd);
    }
    if (strcmp(verb, "record-stop") == 0 && argc == 3)
        return audio_roundtrip("RECORDSTOP");
    if (strcmp(verb, "dj") == 0 && argc >= 4)
        return cmd_music_dj(argc, argv);
    if (strcmp(verb, "scan") == 0 && (argc == 3 || argc == 4)) {
        char cmd[4096];
        if (argc == 4)
            snprintf(cmd, sizeof(cmd), "SCAN %s", argv[3]);
        else
            snprintf(cmd, sizeof(cmd), "SCAN");
        return audio_roundtrip(cmd);
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* cast — AirPlay / Chromecast / DLNA via castd (v2/cast)             */
/* ------------------------------------------------------------------ */

/* Talk to castd (the cast daemon). Same line protocol + reply shape
 * as audiod: one line out, one bare JSON line back, exit code follows
 * the payload's ok flag. Discovery, senders, and the media server
 * live in the daemon; this is only the Terminal surface. */
#define CAST_SOCK "/run/sevyn-cast.sock"

static int cast_roundtrip(const char *cmd)
{
    int fd = connect_sock("SEVYN_CAST_SOCK", CAST_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: cannot reach the cast daemon\n");
        return 1;
    }
    if (comms_send(fd, cmd) != 0) {
        fprintf(stderr, "error: cannot talk to the cast daemon\n");
        close(fd);
        return 1;
    }
    static char reply[65536];
    int n = read_line(fd, reply, sizeof(reply));
    close(fd);
    if (n <= 0) {
        fprintf(stderr, "error: no reply from the cast daemon\n");
        return 1;
    }
    int rc = print_reply(reply);
    if (rc == 0 && strncmp(reply, "{\"ok\":false", 11) == 0)
        return 1;
    return rc;
}

static int cmd_cast(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "--socket") == 0) {
        if (argc < 5)
            return usage();
        setenv("SEVYN_CAST_SOCK", argv[3], 1);
        argv += 2;
        argc -= 2;
    }
    const char *verb = argv[2];

    if (strcmp(verb, "list") == 0 && argc == 3)
        return cast_roundtrip("LIST");
    if (strcmp(verb, "status") == 0 && argc == 3)
        return cast_roundtrip("STATUS");
    if (strcmp(verb, "refresh") == 0 && argc == 3)
        return cast_roundtrip("REFRESH");
    if (strcmp(verb, "next") == 0 && argc == 3)
        return cast_roundtrip("NEXT");
    if (strcmp(verb, "prev") == 0 && argc == 3)
        return cast_roundtrip("PREV");
    if ((strcmp(verb, "pause") == 0 || strcmp(verb, "resume") == 0 ||
         strcmp(verb, "stop") == 0) &&
        (argc == 3 || argc == 4)) {
        char cmd[512];
        const char *wire = strcmp(verb, "pause") == 0    ? "PAUSE"
                           : strcmp(verb, "resume") == 0 ? "RESUME"
                                                         : "STOP";
        if (argc == 4)
            snprintf(cmd, sizeof(cmd), "%s %s", wire, argv[3]);
        else
            snprintf(cmd, sizeof(cmd), "%s", wire);
        return cast_roundtrip(cmd);
    }
    if (strcmp(verb, "volume") == 0 && (argc == 4 || argc == 5)) {
        char cmd[512];
        if (argc == 5)
            snprintf(cmd, sizeof(cmd), "VOLUME %s %s", argv[3], argv[4]);
        else
            snprintf(cmd, sizeof(cmd), "VOLUME %s", argv[3]);
        return cast_roundtrip(cmd);
    }
    if (strcmp(verb, "mute") == 0 && (argc == 4 || argc == 5)) {
        char cmd[512];
        if (argc == 5)
            snprintf(cmd, sizeof(cmd), "MUTE %s %s", argv[3], argv[4]);
        else
            snprintf(cmd, sizeof(cmd), "MUTE %s", argv[3]);
        return cast_roundtrip(cmd);
    }
    if (strcmp(verb, "seek") == 0 && argc == 4) {
        char cmd[64];
        snprintf(cmd, sizeof(cmd), "SEEK %s", argv[3]);
        return cast_roundtrip(cmd);
    }
    if (strcmp(verb, "forget") == 0 && argc == 4) {
        char cmd[512];
        snprintf(cmd, sizeof(cmd), "FORGET %s", argv[3]);
        return cast_roundtrip(cmd);
    }
    if (strcmp(verb, "pair") == 0 && (argc == 4 || argc == 5)) {
        char cmd[512];
        if (argc == 5)
            snprintf(cmd, sizeof(cmd), "PAIR %s %s", argv[3], argv[4]);
        else
            snprintf(cmd, sizeof(cmd), "PAIR %s", argv[3]);
        return cast_roundtrip(cmd);
    }
    if (strcmp(verb, "queue") == 0 && argc >= 4) {
        char cmd[8192];
        int n = snprintf(cmd, sizeof(cmd), "QUEUE");
        for (int i = 3; i < argc && n > 0 && (size_t)n < sizeof(cmd); i++)
            n += snprintf(cmd + n, sizeof(cmd) - (size_t)n, " %s", argv[i]);
        return cast_roundtrip(cmd);
    }
    if (strcmp(verb, "play") == 0 && argc >= 4) {
        /* Source may be a path with spaces: join the remaining argv
         * (castd splits target-id from source at the first space). */
        char cmd[8192];
        int n = snprintf(cmd, sizeof(cmd), "PLAY %s", argv[3]);
        for (int i = 4; i < argc && n > 0 && (size_t)n < sizeof(cmd); i++)
            n += snprintf(cmd + n, sizeof(cmd) - (size_t)n, " %s", argv[i]);
        return cast_roundtrip(cmd);
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* browser (M5) — Chromium over CDP                                    */
/* ------------------------------------------------------------------ */

/* Chromium runs as a real Wayland client (--ozone-platform=wayland)
 * with its DevTools port on 127.0.0.1:9222. The CLI drives it over
 * plain CDP HTTP: GET /json/version (is it up?), GET /json/list
 * (tabs), GET /json/activate/<id>, GET /json/close/<id>. PUT
 * /json/new is NOT used: it opens the new tab in a NEW top-level
 * normal Chrome window, not inside the --app window (probe
 * 2026-11-29, Chrome 159 + the GF65 observation at 6b3689a) — so
 * multi-tab is one --app instance per tab instead (see
 * browser_find_chromium_instances): each tab is its own Chromium
 * process on its own CDP port (base + slot) with its own profile
 * dir, and the Browser adopts the active tab's instance. Env
 * overrides exist so the host-side test can point at a stub:
 * SEVYN_CDP_PORT, SEVYN_CHROMIUM_BIN, SEVYN_CDP_WAIT_S. */

static int cdp_port(void)
{
    const char *v = getenv("SEVYN_CDP_PORT");
    if (v && *v) {
        int p = atoi(v);
        if (p > 0 && p < 65536)
            return p;
    }
    return 9222;
}

/* One CDP HTTP request with an explicit socket timeout. Returns
 * the HTTP status code (0 on transport failure); body_out gets the
 * response body, NUL-terminated (up to cap-1 bytes). Reads
 * Content-Length bytes of body, then returns — it must NOT wait for
 * EOF (see the read loop). The _port form talks to an explicit CDP
 * port (a multi-tab instance); the plain form uses cdp_port(). */
static int cdp_request_timeout_port(const char *method, const char *path,
                                    char *body_out, size_t cap,
                                    int timeout_s, int port)
{
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0)
        return 0;
    struct timeval tv = { .tv_sec = timeout_s, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return 0;
    }
    char req[4096];
    /* HTTP/1.1 + Connection: close. Chromium's DevTools server
     * silently drops HTTP/1.0 requests (closes without responding),
     * so the CLI could never see CDP — every browser status/tabs
     * call reported "not running" even with Chromium up and curl
     * answering (diagnosed 2026-11-08 against the real server; the
     * unit test's fake Python CDP server accepted 1.0, hiding it). */
    int rn = snprintf(req, sizeof(req),
                      "%s %s HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                      "Connection: close\r\n\r\n", method,
                      path);
    if (rn < 0 || (size_t)rn >= sizeof(req)) {
        close(fd);
        return 0;
    }
    if (send(fd, req, (size_t)rn, 0) < 0) {
        close(fd);
        return 0;
    }
    /* Read headers + body. We send HTTP/1.1, so the server may keep
     * the connection open after the body (keep-alive) instead of
     * closing it; reading until EOF would burn the whole 5 s socket
     * timeout on EVERY request, and browser status (3 requests)
     * would exceed the host's 10 s exec limit under TCG. Parse
     * Content-Length and stop once the full body has arrived. */
    char *buf = malloc(cap + 4096);
    if (!buf) {
        close(fd);
        return 0;
    }
    size_t n = 0;
    size_t want = (size_t)-1; /* total bytes wanted (headers + body) */
    for (;;) {
        if (n >= cap + 4095)
            break;
        if (want != (size_t)-1 && n >= want)
            break;
        ssize_t r = recv(fd, buf + n, cap + 4095 - n, 0);
        if (r <= 0)
            break;
        n += (size_t)r;
        if (want == (size_t)-1) {
            /* Look for the end of headers, then Content-Length. */
            buf[n] = 0;
            const char *hdr_end = strstr(buf, "\r\n\r\n");
            if (hdr_end) {
                size_t hlen = (size_t)(hdr_end + 4 - buf);
                long clen = -1;
                const char *cl = strcasestr(buf, "Content-Length:");
                if (cl && cl < hdr_end)
                    clen = strtol(cl + 15, NULL, 10);
                if (clen >= 0)
                    want = hlen + (size_t)clen;
                else
                    want = n; /* no length: take what we have */
            }
        }
    }
    close(fd);
    buf[n] = '\0';
    /* HTTP status line: "HTTP/1.1 200 OK". */
    int status = 0;
    if (n >= 12 && strncmp(buf, "HTTP/", 5) == 0)
        status = atoi(buf + 9);
    const char *body = strstr(buf, "\r\n\r\n");
    if (body)
        body += 4;
    else
        body = buf + n;
    size_t blen = (size_t)(buf + n - body);
    if (blen >= cap)
        blen = cap - 1;
    memcpy(body_out, body, blen);
    body_out[blen] = '\0';
    free(buf);
    return status;
}

/* The normal CDP request: a 5 s socket timeout. The wait path
 * (wait_for_cdp) uses cdp_request_timeout directly with ~1 s —
 * a 5 s probe there would blow the wait budget (see below). */
static int cdp_request_timeout(const char *method, const char *path,
                               char *body_out, size_t cap, int timeout_s)
{
    return cdp_request_timeout_port(method, path, body_out, cap, timeout_s,
                                    cdp_port());
}

static int cdp_request(const char *method, const char *path, char *body_out,
                       size_t cap)
{
    return cdp_request_timeout(method, path, body_out, cap, 5);
}

static int cdp_request_port(const char *method, const char *path,
                            char *body_out, size_t cap, int port)
{
    return cdp_request_timeout_port(method, path, body_out, cap, 5, port);
}

/* Is Chromium up and answering CDP? The probe timeout is explicit:
 * the wait path probes with ~1 s (a bound-but-silent port must not
 * eat the whole wait budget on one recv), everything else uses
 * the normal 5 s. */
static int browser_running_timeout_port(int timeout_s, int port)
{
    char body[4096];
    return cdp_request_timeout_port("GET", "/json/version", body,
                                    sizeof(body), timeout_s, port) == 200;
}

static int browser_running_timeout(int timeout_s)
{
    return browser_running_timeout_port(timeout_s, cdp_port());
}

static int browser_running(void)
{
    return browser_running_timeout(5);
}

/* Chromium state file (M13): "pid=<n>" + "gpu=<yes|fallback>".
 * SEVYN_CHROMIUM_STATE overrides the path for the host-side test
 * (the guest default is /data/chromium.state). A write failure
 * (no /data yet) is ignored — the launch still proceeds; `quit`
 * and the gpu line in `status` then report not-running/unknown. */
static const char *chromium_state_path(void)
{
    return env_or("SEVYN_CHROMIUM_STATE", CHROMIUM_STATE);
}

static void browser_write_state(pid_t pid, const char *gpu)
{
    const char *path = chromium_state_path();
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0)
        return;
    dprintf(fd, "pid=%d\ngpu=%s\n", (int)pid, gpu);
    close(fd);
}

/* Pid recorded in the state file, or -1 when there is none / the
 * file is unreadable / the pid is not positive. */
static pid_t browser_state_pid(void)
{
    char *text = read_file_cap(chromium_state_path(), 128);
    if (!text)
        return -1;
    const char *p = strstr(text, "pid=");
    pid_t pid = p ? (pid_t)atoi(p + 4) : -1;
    free(text);
    return pid > 0 ? pid : -1;
}

/* True when pid is not a live process: no /proc entry, or a zombie
 * (dead but not yet reaped by init — kill(pid, 0) still answers
 * for a zombie, so /proc is the arbiter). A zombie has already
 * released the profile lock and the CDP port, so it counts as gone
 * for the stop/launch decisions: waiting on kill(pid, 0) alone
 * burns the whole wait budget on a process that is already dead
 * (the warm-open stop did exactly that on every relaunch). */
static int browser_pid_gone(pid_t pid)
{
    char path[64];
    char *text;
    char *close;
    int gone;
    if (pid <= 0)
        return 1;
    snprintf(path, sizeof(path), "/proc/%d/stat", (int)pid);
    text = read_file_cap(path, 1024);
    if (!text)
        return 1;
    /* stat is "pid (comm) state ...": the state is the first field
     * after the closing paren. The comm may contain spaces or
     * parens, so find the LAST ')'. */
    close = strrchr(text, ')');
    gone = 1;
    if (close && close[1] == ' ' && close[2] != '\0')
        gone = (close[2] == 'Z');
    free(text);
    return gone;
}

/* GPU mode recorded in the state file ("yes"/"fallback"), or
 * "unknown" when the file is absent / has no gpu= line. The
 * returned pointer is buf when a value was found. */
static const char *browser_state_gpu(char *buf, size_t cap)
{
    char *text = read_file_cap(chromium_state_path(), 128);
    if (!text)
        return "unknown";
    const char *p = strstr(text, "gpu=");
    if (!p) {
        free(text);
        return "unknown";
    }
    snprintf(buf, cap, "%s", p + 4);
    for (char *q = buf; *q; q++) {
        if (*q == '\n' || *q == ' ' || *q == '\r') {
            *q = '\0';
            break;
        }
    }
    free(text);
    return buf[0] ? buf : "unknown";
}

/* Append a "BROWSER gpu=<mode>" marker to the chromium log — the
 * marker the harness reads to tell which launch path was taken
 * (same marker style as the Browser app's BROWSER lines). */
static void browser_log_gpu(const char *mode)
{
    int fd = open(CHROMIUM_LOG, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0)
        return;
    dprintf(fd, "BROWSER gpu=%s\n", mode);
    close(fd);
}

/* Wait a BOUNDED time for CDP to answer (wait_s seconds, default
 * 6). Returns 1 when Chromium is answering by the end.
 *
 * Wall-clock bounded, NOT iteration bounded. The old loop polled
 * wait_s*5 times with a 200 ms sleep, but each poll was a
 * cdp_request() with a 5 s socket timeout — once Chromium has bound
 * port 9222 but its DevTools HTTP server is not answering yet, a
 * single poll blocks up to 5 s on recv(), so wait_for_cdp(3) could
 * take ~15 s and the host's 10 s exec kill fired on a cold
 * `browser open` (m13(a)). The loop now checks a deadline, polls
 * every 200 ms with a ~1 s probe timeout, and does one final probe
 * at/after the deadline — so a 3 s wait costs at most ~3 s plus
 * two short probes, and the 3 s + 3 s split in `browser open`
 * stays well under the 10 s host kill. The _port form waits on an
 * explicit CDP port (a multi-tab instance). */
static int wait_for_cdp_port(int wait_s, int port)
{
    if (wait_s <= 0)
        wait_s = 6;
    time_t deadline = time(NULL) + wait_s;
    while (time(NULL) < deadline) {
        if (browser_running_timeout_port(1, port))
            return 1;
        usleep(200000);
    }
    return browser_running_timeout_port(1, port);
}

static int wait_for_cdp(int wait_s)
{
    return wait_for_cdp_port(wait_s, cdp_port());
}

/* Launch Chromium detached and return immediately. The caller must
 * NOT wait for CDP here: the host exec kills this CLI after 10 s,
 * and Chromium's cold start (a 365 MB binary) is slower than that
 * under TCG — the old code waited up to 60 s for CDP and was killed
 * at 10 s on every cold start (M5 local run, 2026-11-07). Double
 * fork: the intermediate child exits at once (the CLI reaps it),
 * the grandchild setsid + execs Chromium and re-parents to init.
 * The old single fork also blocked the CLI in waitpid until
 * Chromium exited — a healthy launch hung the CLI forever.
 * Returns 0 when the launch was attempted (the fork succeeded), 1
 * when even the fork failed. Whether Chromium actually came up is
 * observable via `browser status` (running: yes + cdp: yes) and
 * via /data/chromium.log (Chromium's stdout/stderr).
 * Stage 5: NO --window-size is passed any more. Chromium's initial
 * size is whatever the compositor configures on first map — the
 * M13 guess (800x348 with a URL, 800x500 without) is gone, and
 * the content rect is set by `browser embed` after launch: the
 * host adopts Chromium into the Browser window's content rect
 * (0, 152, W, H-152) and configures its surface to that size
 * through the compositor. The URL is never passed positionally
 * with --app. The intermediate child records the grandchild pid
 * + gpu mode in /data/chromium.state ("yes" here, "fallback"
 * when disable_gpu is set — the fallback relaunch in
 * `browser open`).
 * Live resize sync is out of scope for M13 (it would need a CDP
 * WebSocket in this CLI): the window keeps its launch size. The
 * _port form launches on an explicit CDP port with an explicit
 * profile dir (a multi-tab instance); the plain form uses
 * cdp_port() + CHROMIUM_PROFILE. */
static int browser_launch_port(const char *url, int disable_gpu, int port,
                               const char *profile)
{
    const char *bin = env_or("SEVYN_CHROMIUM_BIN", CHROMIUM_BIN);
    pid_t child = fork();
    if (child < 0) {
        fprintf(stderr, "error: fork failed: %s\n", strerror(errno));
        return 1;
    }
    if (child == 0) {
        /* Intermediate child: fork once more and exit, so the CLI
         * parent reaps this child immediately and the grandchild
         * (Chromium) is re-parented to init. */
        pid_t grand = fork();
        if (grand < 0)
            _exit(127);
        if (grand > 0) {
            /* Record the Chromium pid + gpu mode for `browser quit`
             * and `browser status` before exiting. */
            browser_write_state(grand, disable_gpu ? "fallback" : "yes");
            _exit(0);
        }
        /* Grandchild: Chromium. Detach, point it at the compositor
         * and the staged CA bundle, send its output to the
         * chromium log, stdin from /dev/null. */
        setsid();
        if (!getenv("WAYLAND_DISPLAY"))
            setenv("WAYLAND_DISPLAY", "wayland-0", 1);
        if (!getenv("XDG_RUNTIME_DIR"))
            setenv("XDG_RUNTIME_DIR", "/run", 1);
        /* System CA bundle for TLS (the image stages
         * /etc/ssl/certs; Chromium honours SSL_CERT_FILE). */
        if (!getenv("SSL_CERT_FILE"))
            setenv("SSL_CERT_FILE", "/etc/ssl/certs/ca-certificates.crt",
                   1);
        int logfd = open(CHROMIUM_LOG, O_WRONLY | O_CREAT | O_APPEND, 0644);
        if (logfd >= 0) {
            dup2(logfd, STDOUT_FILENO);
            dup2(logfd, STDERR_FILENO);
        } else {
            /* The log path is on /data; if it cannot be opened (no data
             * disk, or a host-side run with no /data), send output to
             * /dev/null rather than inheriting the caller's pipes —
             * otherwise the caller blocks on the pipes until Chromium
             * exits, and the host exec would hang past its timeout. */
            int devnull = open("/dev/null", O_WRONLY);
            if (devnull >= 0) {
                dup2(devnull, STDOUT_FILENO);
                dup2(devnull, STDERR_FILENO);
            }
        }
        int nullfd = open("/dev/null", O_RDWR);
        if (nullfd >= 0)
            dup2(nullfd, STDIN_FILENO);
        char port_arg[32];
        snprintf(port_arg, sizeof(port_arg), "--remote-debugging-port=%d",
                 port);
        char datadir[512];
        snprintf(datadir, sizeof(datadir), "--user-data-dir=%s", profile);
        /* Stage 5: no --window-size. The compositor configures
         * Chromium's size on first map, and `browser embed`
         * configures it to the content rect after launch — the
         * CLI no longer guesses the geometry. */
        /* GPU (M13): the first attempt runs WITHOUT --disable-gpu —
         * Weston now uses the GL renderer and Mesa DRI drivers are
         * staged, so the GPU process may start. The M5 --disable-gpu
         * was for the old pixman CPU compositor with no DRI driver
         * in the image; both halves of that justification are stale
         * post-M12. If CDP never answers, `browser open` kills this
         * Chromium and relaunches with --disable-gpu (software
         * rendering fallback) — see cmd_browser. */
        /* DBUS_SESSION_BUS_ADDRESS=/dev/null: the image runs no
         * D-Bus daemon, so Chromium's startup D-Bus calls (session
         * bus) otherwise block on a ~25s connect timeout each and
         * the browser never reaches CDP in time (diagnosed
         * 2026-11-07 via /data/chromium.log — the log was full of
         * dbus/object_proxy "Failed to call method" + "Failed to
         * connect to the bus" lines). /dev/null makes those calls
         * fail fast. The system bus already fails fast (its socket
         * does not exist). */
        setenv("DBUS_SESSION_BUS_ADDRESS", "/dev/null", 1);
        /* --app=<url>: chromeless content window — no Chromium tabs
         * or omnibox; the SevynOS Browser app is the only chrome.
         * The URL is never passed positionally with --app.
         * about:blank is passed too (it used to be excluded): an
         * explicit blank open must still be chromeless, and the
         * tab it creates reports chrome://newtab/ (see
         * browser_url_equal). `browser open` with no URL still
         * passes NULL here, so that path is unchanged. */
        int has_url = url && *url;
        char app[2048];
        const char *args[16];
        int n = 0;
        args[n++] = bin;
        args[n++] = "--no-sandbox";
        if (disable_gpu)
            args[n++] = "--disable-gpu";
        args[n++] = "--disable-dev-shm-usage";
        args[n++] = "--disable-crash-reporter";
        args[n++] = "--disable-component-update";
        args[n++] = "--no-first-run";
        args[n++] = "--ozone-platform=wayland";
        /* --disable-features=WaylandWindowDecorations: Chromium must
         * not draw its own window buttons (minimise/maximise/close).
         * Genesis does not implement xdg-decoration, so it never asks
         * Chromium for server-side decorations — and Chromium's
         * WaylandWindowDecorations CSD feature then draws its own
         * title-bar buttons, which appear inside the adopted content
         * (above the page's Sign in button) as a second set of window
         * controls next to the SevynOS traffic lights. Disabling the
         * feature makes Chromium frameless; the SevynOS compositor
         * frame (traffic lights) is the only chrome. */
        args[n++] = "--disable-features=WaylandWindowDecorations";
        if (has_url) {
            snprintf(app, sizeof(app), "--app=%s", url);
            args[n++] = app;
        }
        args[n++] = port_arg;
        args[n++] = datadir;
        args[n] = NULL;
        execv(bin, (char *const *)args);
        /* execv failed: stderr is the chromium log, so the reason
         * lands there for `sevyn files cat /data/chromium.log`. */
        fprintf(stderr, "error: exec %s failed: %s\n", bin,
                strerror(errno));
        _exit(127);
    }
    /* Reap the intermediate child (it exits at once); Chromium
     * outlives us. */
    int st;
    while (waitpid(child, &st, 0) < 0 && errno == EINTR) {
    }
    return 0;
}

static int browser_launch(const char *url, int disable_gpu)
{
    return browser_launch_port(url, disable_gpu, cdp_port(),
                               CHROMIUM_PROFILE);
}

/* Prepend https:// when the URL has no scheme (the address bar and
 * the CLI both accept bare hostnames). */
static void normalize_url(const char *url, char *out, size_t cap)
{
    if (strstr(url, "://") != NULL) {
        snprintf(out, cap, "%s", url);
        return;
    }
    snprintf(out, cap, "https://%s", url);
}

/* Tab-identity URL equality (M13 round 12): Chromium canonicalizes
 * a bare-host URL — the tab for `browser open http://example.com`
 * reports its URL as "http://example.com/" (trailing slash), while
 * the CLI keeps the URL as typed ("http://example.com"). An exact
 * strcmp therefore treated the just-opened tab as an "extra" and
 * browser_enforce_single_tab closed it, leaving zero tabs — every
 * example.com open stalled with `browser tabs n=0` (M5/M13 round
 * 11, runs 45385937670/45385937623; the CLI's own log proves it:
 * "BROWSER closed 1 extra tab(s) after open http://example.com").
 * Local pages (paths) and the IDE URL (typed with its slash)
 * matched exactly, which is why only bare-host URLs failed — and
 * why example.com passed on #155/#156/#133 heads, whose old CDP
 * PUT /json/new path never ran the single-tab enforcement. Compare
 * with one trailing '/' ignored on either side. about:blank
 * reaches this helper (its chrome://newtab/ twin is handled
 * above); devtools URLs never do (their callers exempt them
 * first).
 *
 * A server redirect may also add (or drop) the www. subdomain:
 * `browser open https://google.com` reports its tab as
 * "https://www.google.com/" — without the www. tolerance the
 * just-opened tab never matched the requested URL, so the app
 * never found the tab it had just opened and never called
 * `browser embed` (the detached-window report, 2026-11-29: the
 * Browser showed the Google tab with "embedded: no" and no
 * failure detail, because no embed was ever attempted). Compare
 * again with a leading "www." ignored on either host. */
static int browser_url_equal(const char *a, const char *b)
{
    if (strcmp(a, b) == 0)
        return 1;
    /* A blank tab reports its URL as chrome://newtab/ (Chromium's
     * new-tab page), while the CLI asks for about:blank — the two
     * are the same blank page for every tab lookup (idempotent
     * open, enforcement, the sole-tab fallback). Without this, a
     * blank tab never matches its own URL and every Go on it
     * relaunches the instance. */
    if ((strcmp(a, "about:blank") == 0 &&
         strcmp(b, "chrome://newtab/") == 0) ||
        (strcmp(a, "chrome://newtab/") == 0 &&
         strcmp(b, "about:blank") == 0))
        return 1;
    size_t la = strlen(a), lb = strlen(b);
    if (la > 0 && a[la - 1] == '/')
        la--;
    if (lb > 0 && b[lb - 1] == '/')
        lb--;
    if (la == lb && strncmp(a, b, la) == 0)
        return 1;
    /* The www. redirect: compare the hosts with a leading "www."
     * ignored on either side. The host starts after "://" (or at
     * the string start for a bare host). Lengths are measured from
     * the slash-stripped ends so the comparison stays exact. */
    const char *ha = strstr(a, "://");
    const char *hb = strstr(b, "://");
    ha = ha ? ha + 3 : a;
    hb = hb ? hb + 3 : b;
    const char *ea = a + la;
    const char *eb = b + lb;
    if (ha > ea || hb > eb)
        return 0;
    if (ha + 4 <= ea && strncmp(ha, "www.", 4) == 0)
        ha += 4;
    if (hb + 4 <= eb && strncmp(hb, "www.", 4) == 0)
        hb += 4;
    size_t ra = (size_t)(ea - ha);
    size_t rb = (size_t)(eb - hb);
    if (ra == 0 || rb == 0)
        return 0;
    return ra == rb && strncmp(ha, hb, ra) == 0;
}

/* Extract one page target's id/title/url from a /json/list body.
 * Targets are flat objects; find each `"type": "page"`, take the
 * enclosing { ... } slice, and pull the three fields out of it. The
 * callback gets (id, title, url) per page tab. */
static void for_each_page_tab(const char *body,
                              void (*fn)(const char *, const char *,
                                         const char *, void *),
                              void *ctx)
{
    const char *p = body;
    for (;;) {
        const char *type = strstr(p, "\"type\": \"page\"");
        if (!type)
            return;
        /* Enclosing object: last '{' before the type, first '}'
         * after it. */
        const char *open = type;
        while (open > body && *open != '{')
            open--;
        const char *close = strchr(type, '}');
        if (!close || *open != '{') {
            p = type + 1;
            continue;
        }
        size_t n = (size_t)(close - open + 1);
        char *obj = malloc(n + 1);
        if (!obj) {
            p = type + 1;
            continue;
        }
        memcpy(obj, open, n);
        obj[n] = '\0';
        char *id = json_string_after(obj, NULL, "\"id\"");
        char *title = json_string_after(obj, NULL, "\"title\"");
        char *url = json_string_after(obj, NULL, "\"url\"");
        if (id && title && url)
            fn(id, title, url, ctx);
        free(id);
        free(title);
        free(url);
        free(obj);
        p = close + 1;
    }
}

struct tab_count {
    int n;
};

static void count_tab(const char *id, const char *title, const char *url,
                      void *ctx)
{
    (void)id;
    (void)title;
    (void)url;
    ((struct tab_count *)ctx)->n++;
}

static void print_tab(const char *id, const char *title, const char *url,
                      void *ctx)
{
    (void)ctx;
    printf("TAB %s\t%s\t%s\n", id, title, url);
}

/* Find the first page tab whose URL equals `want` (the tab Chromium
 * opens with when it is launched with a URL). Captures id/title/url
 * into the context; the caller frees them. */
struct tab_by_url {
    const char *want;
    char *id;
    char *title;
    char *url;
};

static void find_tab_by_url(const char *id, const char *title,
                            const char *url, void *ctx)
{
    struct tab_by_url *t = (struct tab_by_url *)ctx;
    if (t->id)
        return;
    if (!browser_url_equal(url, t->want))
        return;
    t->id = strdup(id);
    t->title = strdup(title);
    t->url = strdup(url);
}

/* The single page tab, when the list holds exactly one: the
 * fallback for print_opened_tab when the URL lookup misses. */
struct sole_tab {
    int count;
    char *id;
    char *title;
    char *url;
};

static void find_sole_tab(const char *id, const char *title,
                          const char *url, void *ctx)
{
    struct sole_tab *s = (struct sole_tab *)ctx;
    s->count++;
    if (s->count == 1) {
        s->id = strdup(id);
        s->title = strdup(title);
        s->url = strdup(url);
    } else {
        /* A second tab: not sole any more — drop the first. */
        free(s->id);
        free(s->title);
        free(s->url);
        s->id = NULL;
        s->title = NULL;
        s->url = NULL;
    }
}

/* CDP is answering and the launched URL should be the first tab:
 * print "opened:" + the tab line for it. The tab is found by URL
 * — except when the server redirected (google.com ->
 * www.google.com/, short links, http -> https): then no tab's URL
 * equals the requested one. M13 is single-tab by design, so when
 * exactly one page tab is listed it IS the opened tab — report it
 * by identity instead of by URL, so the caller (the Browser app)
 * can track it and the embed can be attempted. Without the tab
 * line the app never finds the tab it just opened and the page
 * stays detached (2026-11-29). The _port form reads the list from
 * an explicit CDP port (a multi-tab instance). */
static void print_opened_tab_port(const char *url, int port)
{
    char body[262144];
    struct tab_by_url t = { .want = url };
    int listed =
        cdp_request_port("GET", "/json/list", body, sizeof(body), port) ==
        200;
    if (listed)
        for_each_page_tab(body, find_tab_by_url, &t);
    if (!t.id && listed) {
        struct sole_tab s = { .count = 0 };
        for_each_page_tab(body, find_sole_tab, &s);
        if (s.count == 1) {
            t.id = s.id;
            t.title = s.title;
            t.url = s.url;
        } else {
            free(s.id);
            free(s.title);
            free(s.url);
        }
    }
    printf("opened: %s\n", url);
    if (t.id)
        printf("tab: %s\t%s\t%s\n", t.id, t.title ? t.title : "",
               t.url ? t.url : url);
    free(t.id);
    free(t.title);
    free(t.url);
}

static void print_opened_tab(const char *url)
{
    print_opened_tab_port(url, cdp_port());
}

/* Multi-tab instances (2026-11-29, bug 4). PUT /json/new opens a
 * new tab in a NEW top-level normal Chrome window, not inside the
 * --app window — so a tab is its own Chromium --app instance:
 * slot k runs on CDP port base+k with profile CHROMIUM_PROFILE
 * (slot 0) or CHROMIUM_PROFILE-tab<k> (k>0). Instances are
 * discovered, never registered: the CLI scans /proc for
 * --remote-debugging-port=<any> and reads each instance's port +
 * profile dir from its cmdline. A dead instance vanishes from the
 * scan on its own (a zombie's cmdline is empty), so there is no
 * registry file to go stale and no prune logic. The active
 * instance is the one whose pid the state file names. When the
 * scan finds zero instances the CLI behaves exactly as before
 * (legacy mode — every existing check runs there). */

/* Hard cap on tab slots (ports base..base+63). The slot window is
 * what keeps a stray Chromium on an unrelated port out of this
 * browser's tab list (the host test's silent fake, on its own
 * free port, is the proof); `browser open-tab` refuses past it
 * rather than launching a tab the CLI could never see again. */
#define BROWSER_MAX_SLOTS 64

struct chromium_instance {
    pid_t pid;
    int port;
    char profile[512];
    /* Set when this pid's cmdline carries --app= — the main
     * browser process. Its renderer/utility children inherit
     * --remote-debugging-port= (and --user-data-dir=) in their
     * cmdlines, so one instance looks like many pids; the dedup
     * below keeps one entry per port, preferring the --app= pid. */
    int main;
};

/* Profile dir for a tab slot: the shared profile for slot 0, a
 * per-tab dir after that. A fresh profile per tab is what keeps
 * Chromium from handing a launch off to the other tab's instance
 * (same profile + same port would hand off; a different port
 * alone is not enough — Chromium still hands off to a running
 * instance that owns the profile). */
static void browser_profile_for_slot(int slot, char *buf, size_t cap)
{
    if (slot <= 0)
        snprintf(buf, cap, "%s", CHROMIUM_PROFILE);
    else
        snprintf(buf, cap, "%s-tab%d", CHROMIUM_PROFILE, slot);
}

/* Scan /proc for Chromium processes carrying
 * --remote-debugging-port=<N> for ANY N (not just the base port),
 * and fill instances[] with up to cap of them, sorted by port
 * ascending (slot order — the tab list is printed in slot order).
 * Returns how many were found. */
static int browser_find_chromium_instances(struct chromium_instance *inst,
                                           int cap)
{
    DIR *d;
    struct dirent *de;
    int n = 0;
    int i;
    int j;
    if (cap <= 0)
        return 0;
    d = opendir("/proc");
    if (!d)
        return 0;
    while ((de = readdir(d)) != NULL) {
        char path[128];
        char buf[4096];
        int fd;
        ssize_t r;
        ssize_t k;
        pid_t pid;
        char *end;
        char *flag;
        char *prof;
        if (n >= cap)
            break;
        pid = (pid_t)strtol(de->d_name, &end, 10);
        if (end == de->d_name || *end != '\0' || pid <= 0)
            continue;
        if (pid == getpid())
            continue;
        snprintf(path, sizeof(path), "/proc/%d/cmdline", (int)pid);
        fd = open(path, O_RDONLY);
        if (fd < 0)
            continue;
        r = read(fd, buf, sizeof(buf) - 1);
        close(fd);
        if (r <= 0)
            continue;
        /* cmdline is NUL-separated argv: flatten it so the flags
         * (never argv[0]) are searchable. */
        for (k = 0; k < r; k++) {
            if (buf[k] == '\0')
                buf[k] = ' ';
        }
        buf[r] = '\0';
        flag = strstr(buf, "--remote-debugging-port=");
        if (!flag)
            continue;
        /* Multi-tab identity: an instance belongs to this browser
         * only when its (port, profile) pair is a slot — port
         * base+k with profile CHROMIUM_PROFILE[-tab<k>]. A
         * Chromium on an unrelated port (a stray from another
         * run, or the host test's silent fake on its own free
         * port) is not one of our tabs, even when it carries the
         * shared profile: the pair is the identity, not either
         * half alone. */
        int port = atoi(flag + strlen("--remote-debugging-port="));
        int slot = port - cdp_port();
        char profile[512];
        profile[0] = '\0';
        prof = strstr(buf, "--user-data-dir=");
        if (prof) {
            prof += strlen("--user-data-dir=");
            size_t m = 0;
            while (prof[m] && prof[m] != ' ' &&
                   m < sizeof(profile) - 1) {
                profile[m] = prof[m];
                m++;
            }
            profile[m] = '\0';
        }
        if (slot < 0 || slot >= BROWSER_MAX_SLOTS)
            continue;
        char expect[512];
        browser_profile_for_slot(slot, expect, sizeof(expect));
        if (strcmp(profile, expect) != 0)
            continue;
        /* One instance per port. A Chromium's renderer/utility
         * children inherit --remote-debugging-port= (and
         * --user-data-dir=) in their cmdlines, so without this a
         * single `browser open` lists the same tab once per
         * child — M5 on #225 showed n=4 with one tab id repeated
         * 4 times, and step 7's n=1 assertion failed on it. The
         * main browser process is the pid whose cmdline carries
         * --app= (children never do); without one, keep the
         * lowest pid. Killing / embedding that pid is what stops
         * or adopts the instance; a renderer pid would do
         * neither. */
        int has_app = strstr(buf, "--app=") != NULL;
        int dup;
        for (dup = 0; dup < n; dup++) {
            if (inst[dup].port != port)
                continue;
            if ((has_app && !inst[dup].main) ||
                (!has_app && !inst[dup].main && pid < inst[dup].pid)) {
                inst[dup].pid = pid;
                inst[dup].main = has_app;
            }
            break;
        }
        if (dup < n)
            continue;
        inst[n].pid = pid;
        inst[n].port = port;
        inst[n].main = has_app;
        snprintf(inst[n].profile, sizeof(inst[n].profile), "%s", profile);
        n++;
    }
    closedir(d);
    /* Insertion sort by port (n is small — a handful of tabs). */
    for (i = 1; i < n; i++) {
        struct chromium_instance tmp = inst[i];
        for (j = i - 1; j >= 0 && inst[j].port > tmp.port; j--)
            inst[j + 1] = inst[j];
        inst[j + 1] = tmp;
    }
    return n;
}

/* The instance (if any) listening on `port`, by /proc scan.
 * Returns its index into inst[], or -1. */
static int browser_find_instance_on_port(struct chromium_instance *inst,
                                         int n, int port)
{
    int i;
    for (i = 0; i < n; i++) {
        if (inst[i].port == port)
            return i;
    }
    return -1;
}

/* Lowest free tab slot: the first k whose port has no live
 * instance on it AND no CDP answer on it (a bound-but-silent port
 * — a starting instance, or a stray server — is skipped, so a new
 * tab never collides with a port something already owns). The
 * probe uses the 1 s timeout: a silent port must not eat the
 * whole allocation budget on one recv. Returns -1 when every slot
 * is taken (the caller refuses rather than launching a tab the
 * CLI could never see again). */
static int browser_allocate_slot(struct chromium_instance *inst, int n)
{
    int slot = 0;
    for (;;) {
        int port = cdp_port() + slot;
        if (slot >= BROWSER_MAX_SLOTS)
            return -1;
        if (browser_find_instance_on_port(inst, n, port) < 0 &&
            !browser_running_timeout_port(1, port))
            return slot;
        slot++;
    }
}

struct tab_id_found {
    const char *want;
    int found;
};

static void find_tab_by_id(const char *id, const char *title,
                           const char *url, void *ctx)
{
    struct tab_id_found *f = (struct tab_id_found *)ctx;
    (void)title;
    (void)url;
    if (strcmp(id, f->want) == 0)
        f->found = 1;
}

/* The instance (if any) whose /json/list holds the page tab `id`.
 * Returns its index into inst[], or -1 when no live instance
 * lists that tab. */
static int browser_find_tab_owner(struct chromium_instance *inst, int n,
                                  const char *id)
{
    int i;
    for (i = 0; i < n; i++) {
        char body[262144];
        struct tab_id_found f = { .want = id, .found = 0 };
        if (cdp_request_port("GET", "/json/list", body, sizeof(body),
                             inst[i].port) != 200)
            continue;
        for_each_page_tab(body, find_tab_by_id, &f);
        if (f.found)
            return i;
    }
    return -1;
}

/* camera — native V4L2 capture via camd (no Chromium, no ffmpeg)   */
/* ------------------------------------------------------------------ */

/* Talk to camd (the camera daemon). One line out, one JSON line
 * back — the same shape as comms_roundtrip: the daemon answers bare
 * JSON ({ok:true,...} or {ok:false,error:...}); print_reply prints
 * it verbatim, and the exit code follows the payload's ok flag. */
#define CAMERA_SOCK "/run/sevyn-camera.sock"

static int connect_camera(void)
{
    return connect_sock("SEVYN_CAMERA_SOCK", CAMERA_SOCK);
}

/* comms_send's 8192 cap, reused shape: a camera command is short
 * (verb + two paths at most), so 4096 is plenty. */
static int camera_send(int fd, const char *line)
{
    size_t n = strlen(line);
    char buf[4096];
    if (n + 1 >= sizeof(buf))
        return -1;
    memcpy(buf, line, n);
    buf[n++] = '\n';
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(fd, buf + off, n - off);
        if (w <= 0)
            return -1;
        off += (size_t)w;
    }
    return 0;
}

static int camera_roundtrip(const char *cmd)
{
    int fd = connect_camera();
    if (fd < 0) {
        fprintf(stderr, "error: cannot reach the camera daemon\n");
        return 1;
    }
    if (camera_send(fd, cmd) != 0) {
        fprintf(stderr, "error: cannot talk to the camera daemon\n");
        close(fd);
        return 1;
    }
    static char reply[65536];
    int n = read_line(fd, reply, sizeof(reply));
    close(fd);
    if (n <= 0) {
        fprintf(stderr, "error: no reply from the camera daemon\n");
        return 1;
    }
    int rc = print_reply(reply);
    if (rc == 0 && strncmp(reply, "{\"ok\":false", 11) == 0)
        return 1;
    return rc;
}

static int cmd_camera(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    /* --socket <path> talks to a camd other than the system one
     * (same pattern as `sevyn comms --socket`: the check runs a
     * synthetic daemon on a temp socket, and the Terminal has no
     * shell env assignment, so the socket rides on the command
     * line). */
    if (strcmp(argv[2], "--socket") == 0) {
        if (argc < 5)
            return usage();
        setenv("SEVYN_CAMERA_SOCK", argv[3], 1);
        argv += 2;
        argc -= 2;
    }
    const char *verb = argv[2];

    if (strcmp(verb, "status") == 0) {
        if (argc != 3)
            return usage();
        return camera_roundtrip("STATUS");
    }
    if (strcmp(verb, "list") == 0) {
        if (argc != 3)
            return usage();
        return camera_roundtrip("LIST");
    }
    if (strcmp(verb, "preview") == 0) {
        if (argc != 3 && argc != 5)
            return usage();
        char cmd[128];
        if (argc == 5)
            snprintf(cmd, sizeof(cmd), "PREVIEW %s %s", argv[3], argv[4]);
        else
            snprintf(cmd, sizeof(cmd), "PREVIEW");
        return camera_roundtrip(cmd);
    }
    if (strcmp(verb, "capture") == 0) {
        if (argc != 3 && argc != 4)
            return usage();
        char cmd[2048];
        if (argc == 4)
            snprintf(cmd, sizeof(cmd), "CAPTURE %s", argv[3]);
        else
            snprintf(cmd, sizeof(cmd), "CAPTURE");
        return camera_roundtrip(cmd);
    }
    if (strcmp(verb, "decode") == 0) {
        if (argc != 5 && argc != 6)
            return usage();
        char cmd[4096];
        if (argc == 6)
            snprintf(cmd, sizeof(cmd), "DECODE %s %s %s", argv[3], argv[4],
                     argv[5]);
        else
            snprintf(cmd, sizeof(cmd), "DECODE %s %s", argv[3], argv[4]);
        return camera_roundtrip(cmd);
    }
    if (strcmp(verb, "stream") == 0) {
        if (argc < 4)
            return usage();
        if (strcmp(argv[3], "start") == 0) {
            if (argc != 4 && argc != 6)
                return usage();
            char cmd[128];
            if (argc == 6)
                snprintf(cmd, sizeof(cmd), "STREAM_START %s %s", argv[4],
                         argv[5]);
            else
                snprintf(cmd, sizeof(cmd), "STREAM_START");
            return camera_roundtrip(cmd);
        }
        if (strcmp(argv[3], "stop") == 0) {
            if (argc != 4)
                return usage();
            return camera_roundtrip("STREAM_STOP");
        }
        if (strcmp(argv[3], "status") == 0) {
            if (argc != 4)
                return usage();
            return camera_roundtrip("STREAM_STATUS");
        }
        return usage();
    }
    if (strcmp(verb, "enc") == 0) {
        if (argc < 4)
            return usage();
        if (strcmp(argv[3], "start") == 0) {
            if (argc != 4 && argc != 8)
                return usage();
            char cmd[128];
            if (argc == 8) {
                /* Numbers only, parsed here: argv must never reach
                 * the daemon line raw (a newline in an argument
                 * would be a second command on the socket). */
                long v[4];
                for (int i = 0; i < 4; i++) {
                    char *end = NULL;
                    v[i] = strtol(argv[4 + i], &end, 10);
                    if (end == argv[4 + i] || *end != '\0')
                        return usage();
                }
                snprintf(cmd, sizeof(cmd), "ENC_START %ld %ld %ld %ld",
                         v[0], v[1], v[2], v[3]);
            } else {
                snprintf(cmd, sizeof(cmd), "ENC_START");
            }
            return camera_roundtrip(cmd);
        }
        if (strcmp(argv[3], "stop") == 0) {
            if (argc != 4)
                return usage();
            return camera_roundtrip("ENC_STOP");
        }
        if (strcmp(argv[3], "status") == 0) {
            if (argc != 4)
                return usage();
            return camera_roundtrip("ENC_STATUS");
        }
        return usage();
    }
    return usage();
}

/* Stop Chromium (M13): SIGTERM the pid in /data/chromium.state and
 * remove the state file. Idempotent — "quit: not-running" when
 * there is no state file, no live pid, or the pid is already dead;
 * exit 0 either way (the Browser app calls this on close
 * unconditionally). */

/* Runtime control socket (Stage 5): the Browser host listens on
 * /run/sevyn-runtime-browser.sock (see v2/rn/host/runtime-control.h).
 * The CLI never talks to the compositor directly — the host is the
 * only process that issues bridge ops, so `browser embed` and the
 * `embedded:` line in `browser status` both go through this socket.
 * SEVYN_RUNTIME_SOCK overrides the path for the host-side test
 * (the same env-override shape as SEVYN_CHROMIUM_STATE). */
#define RUNTIME_SOCK "/run/sevyn-runtime-browser.sock"

/* Connect to one app host's control socket. The path mirrors the
 * host's RuntimeControlServer::defaultSocketPath
 * (v2/rn/host/runtime-control.cc): SEVYN_RUNTIME_SOCK overrides the
 * whole path (the host-side test uses it for a fake runtime);
 * otherwise the directory is SEVYN_RUNTIME_SOCK_DIR or /run and the
 * socket is sevyn-runtime-<appid>.sock inside it. */
static int connect_runtime_path(const char *path)
{
    return connect_sock("SEVYN_RUNTIME_SOCK", path);
}

static int runtime_socket_path_for(const char *appid, char *buf, size_t cap)
{
    const char *dir = getenv("SEVYN_RUNTIME_SOCK_DIR");
    if (!dir || !*dir)
        dir = "/run";
    if (snprintf(buf, cap, "%s/sevyn-runtime-%s.sock", dir, appid) >=
        (int)cap)
        return 0;
    return 1;
}

/* An app id as it appears in a runtime socket path: the
 * build-user-app validId shape ([a-z0-9_-], 1..64 chars, alnum
 * first) — a slash or ".." in argv must never reach the path.
 * Returns 1 when the id is safe to interpolate. */
static int valid_runtime_appid(const char *id)
{
    size_t n;
    size_t i;
    if (!id)
        return 0;
    n = strlen(id);
    if (n < 1 || n > 64)
        return 0;
    if (!((id[0] >= 'a' && id[0] <= 'z') ||
          (id[0] >= '0' && id[0] <= '9')))
        return 0;
    for (i = 0; i < n; i++) {
        char c = id[i];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' ||
              c == '-'))
            return 0;
    }
    return 1;
}

/* One control-socket round-trip: send one line, read one reply
 * line. Returns 1 when a reply line arrived, 0 on connect/send/
 * read failure. The 5 s receive timeout bounds a host that
 * accepted and never replies — the host's bridge op itself times
 * out at 3 s, so a healthy round-trip is far under this, and the
 * CLI stays well inside the host exec's 10 s kill. */
static int runtime_roundtrip_path(const char *path, const char *cmd,
                                  char *reply, size_t cap)
{
    int fd = connect_runtime_path(path);
    if (fd < 0)
        return 0;
    struct timeval tv;
    tv.tv_sec = 5;
    tv.tv_usec = 0;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    int ok = 0;
    if (send_line(fd, cmd) == 0 && read_line(fd, reply, cap) > 0)
        ok = 1;
    close(fd);
    return ok;
}

static int runtime_roundtrip(const char *cmd, char *reply, size_t cap)
{
    return runtime_roundtrip_path(RUNTIME_SOCK, cmd, reply, cap);
}

/* The Runtime's adopted state as one line ("embedded: yes
 * <x>,<y>,<w>x<h>" / "embedded: no"). Best effort: when the
 * Browser host is not listening (app not running) the answer is
 * "embedded: no" — the CLI reports the state, it does not fail
 * the whole status over it. Returns 1 when the host answered. */
static int browser_embedded_line(char *buf, size_t cap)
{
    if (runtime_roundtrip("browser-embedded-status", buf, cap) &&
        strncmp(buf, "embedded:", 9) == 0)
        return 1;
    snprintf(buf, cap, "embedded: no");
    return 0;
}

/* Strict decimal parse: the whole token must be a number. */
static int parse_cli_int(const char *s, int *out)
{
    char *end;
    long v;
    if (!s || !*s)
        return 0;
    v = strtol(s, &end, 10);
    if (end == s || *end != '\0' || v > 2147483647L || v < -2147483648L)
        return 0;
    *out = (int)v;
    return 1;
}

/* `browser embed <x> <y> <w> <h>` (Stage 5): adopt Chromium into
 * the Browser window's content rect. Reads the Chromium pid from
 * /data/chromium.state, sends the embed to the Browser host's
 * control socket, and prints the host's answer ("embedded: yes
 * <rect>" / "error: <msg>"). Idempotent in the host: adopt when
 * nothing is adopted, `move` for the same size, `resize` for a
 * new size. Exit 0 only when the host confirms the adoption —
 * the app treats any other outcome as a failure to show, not a
 * blank content area. */
static int cmd_browser_embed(int argc, char **argv)
{
    int x, y, w, h;
    pid_t pid;
    char cmd[128];
    char reply[256];
    if (argc != 7 || !parse_cli_int(argv[3], &x) ||
        !parse_cli_int(argv[4], &y) || !parse_cli_int(argv[5], &w) ||
        !parse_cli_int(argv[6], &h) || x < 0 || y < 0 || w <= 0 || h <= 0) {
        fprintf(stderr,
                "error: usage: sevyn browser embed <x> <y> <w> <h>\n");
        return 1;
    }
    pid = browser_state_pid();
    if (pid <= 0 || browser_pid_gone(pid)) {
        fprintf(stderr, "error: Chromium is not running\n");
        return 1;
    }
    snprintf(cmd, sizeof(cmd), "browser-embed %d %d %d %d %d", (int)pid, x,
             y, w, h);
    if (!runtime_roundtrip(cmd, reply, sizeof(reply))) {
        fprintf(stderr,
                "error: Browser app is not running (no runtime socket)\n");
        return 1;
    }
    printf("%s\n", reply);
    return strncmp(reply, "embedded: yes", 13) == 0 ? 0 : 1;
}

/* `browser embed-app <appid> <x> <y> <w> <h>` (WebView): adopt
 * Chromium into <appid>'s window at the given rect. The same
 * protocol as `browser embed`, over that app's control socket — the
 * WebView passes Sevyn.appId. Reads the Chromium pid from
 * /data/chromium.state, like `browser embed`. Exit 0 only when the
 * host confirms the adoption. */
static int cmd_browser_embed_app(int argc, char **argv)
{
    int x, y, w, h;
    pid_t pid;
    char cmd[128];
    char reply[256];
    char path[256];
    if (argc != 8 || !valid_runtime_appid(argv[3]) ||
        !parse_cli_int(argv[4], &x) || !parse_cli_int(argv[5], &y) ||
        !parse_cli_int(argv[6], &w) || !parse_cli_int(argv[7], &h) ||
        x < 0 || y < 0 || w <= 0 || h <= 0) {
        fprintf(stderr,
                "error: usage: sevyn browser embed-app <appid> <x> <y> <w> <h>\n");
        return 1;
    }
    if (!runtime_socket_path_for(argv[3], path, sizeof(path))) {
        fprintf(stderr, "error: bad app id %s\n", argv[3]);
        return 1;
    }
    pid = browser_state_pid();
    if (pid <= 0 || browser_pid_gone(pid)) {
        fprintf(stderr, "error: Chromium is not running\n");
        return 1;
    }
    snprintf(cmd, sizeof(cmd), "browser-embed %d %d %d %d %d", (int)pid, x,
             y, w, h);
    if (!runtime_roundtrip_path(path, cmd, reply, sizeof(reply))) {
        fprintf(stderr,
                "error: app %s is not running (no runtime socket)\n",
                argv[3]);
        return 1;
    }
    printf("%s\n", reply);
    return strncmp(reply, "embedded: yes", 13) == 0 ? 0 : 1;
}

/* `browser release-app <appid>` (WebView): release <appid>'s
 * adoption. Exit 0 when the host answers ("ok released" / "ok
 * not-embedded" both print and succeed — releasing something that
 * was never adopted is not an error). */
static int cmd_browser_release_app(int argc, char **argv)
{
    char reply[256];
    char path[256];
    if (argc != 4 || !valid_runtime_appid(argv[3])) {
        fprintf(stderr, "error: usage: sevyn browser release-app <appid>\n");
        return 1;
    }
    if (!runtime_socket_path_for(argv[3], path, sizeof(path))) {
        fprintf(stderr, "error: bad app id %s\n", argv[3]);
        return 1;
    }
    if (!runtime_roundtrip_path(path, "browser-release", reply,
                                sizeof(reply))) {
        fprintf(stderr,
                "error: app %s is not running (no runtime socket)\n",
                argv[3]);
        return 1;
    }
    printf("%s\n", reply);
    return 0;
}

/* `browser embedded-app <appid>` (WebView): print <appid>'s adopted
 * state ("embedded: yes <rect>" / "embedded: no"). Exit 0 when the
 * host answers, even for "embedded: no" — the same best-effort
 * shape as browser_embedded_line. */
static int cmd_browser_embedded_app(int argc, char **argv)
{
    char reply[256];
    char path[256];
    if (argc != 4 || !valid_runtime_appid(argv[3])) {
        fprintf(stderr, "error: usage: sevyn browser embedded-app <appid>\n");
        return 1;
    }
    if (!runtime_socket_path_for(argv[3], path, sizeof(path))) {
        fprintf(stderr, "error: bad app id %s\n", argv[3]);
        return 1;
    }
    if (!runtime_roundtrip_path(path, "browser-embedded-status", reply,
                                sizeof(reply)) ||
        strncmp(reply, "embedded:", 9) != 0) {
        fprintf(stderr,
                "error: app %s is not running (no runtime socket)\n",
                argv[3]);
        return 1;
    }
    printf("%s\n", reply);
    return 0;
}

static int cmd_browser_status(void)
{
    struct chromium_instance inst[BROWSER_MAX_SLOTS];
    int ninst = browser_find_chromium_instances(inst, BROWSER_MAX_SLOTS);
    if (ninst == 0) {
        /* Legacy mode: no instance at all — the exact old
         * behaviour. */
        if (!browser_running()) {
            char embedded[128];
            browser_embedded_line(embedded, sizeof(embedded));
            printf("running: no\n");
            printf("%s\n", embedded);
            return 1;
        }
        char body[262144];
        char ver[4096];
        char gpu[32];
        char embedded[128];
        int tabs = 0;
        char *version = NULL;
        if (cdp_request("GET", "/json/list", body, sizeof(body)) == 200) {
            struct tab_count c = { 0 };
            for_each_page_tab(body, count_tab, &c);
            tabs = c.n;
        }
        if (cdp_request("GET", "/json/version", ver, sizeof(ver)) == 200)
            version = json_string_after(ver, NULL, "\"Browser\"");
        browser_embedded_line(embedded, sizeof(embedded));
        printf("running: yes\n");
        printf("cdp: yes\n");
        printf("tabs: %d\n", tabs);
        printf("version: %s\n", version ? version : "unknown");
        printf("gpu: %s\n", browser_state_gpu(gpu, sizeof(gpu)));
        printf("%s\n", embedded);
        free(version);
        return 0;
    }
    /* Multi-tab mode: aggregate across the live instances. The
     * running=yes entailment is load-bearing (m5/m13 poll
     * `browser status` for running=yes as the "CDP answers"
     * signal, and a dead CDP must never produce it): running=yes
     * is printed only when at least one instance answers CDP.
     * Instances that are still starting contribute no tabs and
     * no version; when none answers, the answer is running=no,
     * exit 1 — exactly the legacy CDP-down shape. */
    char body[262144];
    char ver[4096];
    char gpu[32];
    char embedded[128];
    int tabs = 0;
    int any_cdp = 0;
    char *version = NULL;
    pid_t state_pid = browser_state_pid();
    int i;
    for (i = 0; i < ninst; i++) {
        if (cdp_request_port("GET", "/json/list", body, sizeof(body),
                             inst[i].port) == 200) {
            struct tab_count c = { 0 };
            for_each_page_tab(body, count_tab, &c);
            tabs += c.n;
            any_cdp = 1;
        }
    }
    if (!any_cdp) {
        browser_embedded_line(embedded, sizeof(embedded));
        printf("running: no\n");
        printf("%s\n", embedded);
        return 1;
    }
    /* Version from the active instance when it answers, else the
     * first answering one. */
    for (i = 0; i < ninst && !version; i++) {
        if (inst[i].pid != state_pid)
            continue;
        if (cdp_request_port("GET", "/json/version", ver, sizeof(ver),
                             inst[i].port) == 200)
            version = json_string_after(ver, NULL, "\"Browser\"");
    }
    for (i = 0; i < ninst && !version; i++) {
        if (cdp_request_port("GET", "/json/version", ver, sizeof(ver),
                             inst[i].port) == 200)
            version = json_string_after(ver, NULL, "\"Browser\"");
    }
    browser_embedded_line(embedded, sizeof(embedded));
    printf("running: yes\n");
    printf("cdp: yes\n");
    printf("tabs: %d\n", tabs);
    printf("version: %s\n", version ? version : "unknown");
    printf("gpu: %s\n", browser_state_gpu(gpu, sizeof(gpu)));
    printf("%s\n", embedded);
    free(version);
    return 0;
}

/* Kill one pid and wait until it is gone (zombie-aware): SIGTERM,
 * wait up to term_s, then SIGKILL and wait up to kill_s. Returns 1
 * when the pid is gone by the end, 0 when it is still alive
 * (essentially only when it is stuck in uninterruptible sleep —
 * SIGKILL cannot be ignored, and a zombie counts as gone). Polls
 * every 100 ms and returns early as soon as the pid is gone, so a
 * fast death costs almost nothing. */
static int browser_kill_pid(pid_t pid, int term_s, int kill_s)
{
    int i;
    if (pid <= 0 || browser_pid_gone(pid))
        return 1;
    kill(pid, SIGTERM);
    for (i = 0; i < term_s * 10; i++) {
        if (browser_pid_gone(pid))
            return 1;
        usleep(100000);
    }
    if (browser_pid_gone(pid))
        return 1;
    kill(pid, SIGKILL);
    for (i = 0; i < kill_s * 10; i++) {
        if (browser_pid_gone(pid))
            return 1;
        usleep(100000);
    }
    return browser_pid_gone(pid);
}

/* Find Chromium processes by their command line: every pid whose
 * argv carries --remote-debugging-port=<port> — the main browser
 * process AND its renderer/utility children (they inherit the
 * flag). The CLI itself never carries that flag, so it never
 * matches itself; the Chromium binary does (see browser_launch).
 * Fills pids[] with up to cap pids and returns how many were
 * found. A zombie's cmdline is empty, so a dead-but-unreaped
 * Chromium is not found — which is correct, it holds no lock and
 * no port. This is the kill list for stopping an instance: the
 * children die with the main process in real Chromium, but the
 * stop must not rely on that (and the re-scan right after would
 * still see a lingering child as a live instance on the port).
 * Counting / listing uses browser_find_chromium_instances (one
 * entry per port) instead. */
static int browser_find_chromium_pids_port(pid_t *pids, int cap, int port)
{
    DIR *d;
    struct dirent *de;
    char flag[64];
    int n = 0;
    if (cap <= 0)
        return 0;
    snprintf(flag, sizeof(flag), "--remote-debugging-port=%d", port);
    d = opendir("/proc");
    if (!d)
        return 0;
    while ((de = readdir(d)) != NULL) {
        char path[128];
        char buf[4096];
        int fd;
        ssize_t r;
        ssize_t i;
        pid_t pid;
        char *end;
        if (n >= cap)
            break;
        pid = (pid_t)strtol(de->d_name, &end, 10);
        if (end == de->d_name || *end != '\0' || pid <= 0)
            continue;
        if (pid == getpid())
            continue;
        snprintf(path, sizeof(path), "/proc/%d/cmdline", (int)pid);
        fd = open(path, O_RDONLY);
        if (fd < 0)
            continue;
        r = read(fd, buf, sizeof(buf) - 1);
        close(fd);
        if (r <= 0)
            continue;
        /* cmdline is NUL-separated argv: flatten it so the flag
         * (which is never argv[0]) is searchable. */
        for (i = 0; i < r; i++) {
            if (buf[i] == '\0')
                buf[i] = ' ';
        }
        buf[r] = '\0';
        if (strstr(buf, flag) != NULL)
            pids[n++] = pid;
    }
    closedir(d);
    return n;
}

/* Base-port wrapper for the legacy callers (liveness, relaunch). */
static int browser_find_chromium_pids(pid_t *pids, int cap)
{
    return browser_find_chromium_pids_port(pids, cap, cdp_port());
}

/* True when any Chromium process is alive right now: the state
 * pid, or any pid found by a cmdline scan. The scan matters when
 * the state pid is stale (see browser_stop_for_relaunch): a live
 * Chromium can be running under a pid the state file does not
 * name. */
static int browser_chromium_process_alive(void)
{
    pid_t pids[64];
    if (!browser_pid_gone(browser_state_pid()))
        return 1;
    return browser_find_chromium_pids(pids, 64) > 0;
}


struct tab_url_found {
    const char *want;
    int found;
};

static void find_tab_by_url_flag(const char *id, const char *title,
                                 const char *url, void *ctx)
{
    struct tab_url_found *f = (struct tab_url_found *)ctx;
    (void)id;
    (void)title;
    if (browser_url_equal(url, f->want))
        f->found = 1;
}

/* True when CDP is answering AND it lists a page tab whose URL is
 * `want` (trailing-slash-insensitive — see browser_url_equal).
 * Used for the idempotent open: a re-go / retry for a URL that is
 * already the running tab must return that tab, not launch a
 * duplicate Chromium. False when CDP is down or the URL is not
 * open. The _port form checks an explicit CDP port (a multi-tab
 * instance). */
static int browser_opened_tab_is_port(const char *url, int port)
{
    char body[262144];
    struct tab_url_found f = { .want = url, .found = 0 };
    if (cdp_request_port("GET", "/json/list", body, sizeof(body), port) !=
        200)
        return 0;
    for_each_page_tab(body, find_tab_by_url_flag, &f);
    return f.found;
}

static int browser_opened_tab_is(const char *url)
{
    return browser_opened_tab_is_port(url, cdp_port());
}

struct close_extras {
    const char *keep_url;
    int port;
    int closed;
};

static void close_extra_tab(const char *id, const char *title,
                            const char *url, void *ctx)
{
    struct close_extras *c = (struct close_extras *)ctx;
    char path[4096];
    char body[4096];
    (void)title;
    if (browser_url_equal(url, c->keep_url))
        return;
    if (strcmp(url, "about:blank") == 0 ||
        strncmp(url, "chrome://newtab", 16) == 0 ||
        strncmp(url, "chrome-devtools://", 18) == 0 ||
        strncmp(url, "devtools://", 11) == 0)
        return;
    snprintf(path, sizeof(path), "/json/close/%s", id);
    if (cdp_request_port("GET", path, body, sizeof(body), c->port) == 200)
        c->closed++;
}

/* Single-tab safety net, run after a launch that reached CDP: an
 * instance must hold exactly one page tab — the requested URL. If
 * a handoff somehow still happened (an old instance survived the
 * stop and the new launch handed its URL to it), the list holds
 * the old tabs too; close every page tab except the requested URL
 * to restore the contract. Best-effort: a failed close is
 * ignored, the open itself already succeeded. The contract is
 * PER INSTANCE now (multi-tab: each instance holds one tab, and
 * the Browser holds one instance per tab) — the _port form
 * enforces on one instance only, never across tabs. */
static void browser_enforce_single_tab_port(const char *url, int port)
{
    char body[262144];
    struct close_extras c = { .keep_url = url, .port = port, .closed = 0 };
    if (cdp_request_port("GET", "/json/list", body, sizeof(body), port) !=
        200)
        return;
    for_each_page_tab(body, close_extra_tab, &c);
    if (c.closed > 0) {
        int fd = open(CHROMIUM_LOG, O_WRONLY | O_CREAT | O_APPEND, 0644);
        if (fd >= 0) {
            dprintf(fd, "BROWSER closed %d extra tab(s) after open %s\n",
                    c.closed, url);
            close(fd);
        }
    }
}

static void browser_enforce_single_tab(const char *url)
{
    browser_enforce_single_tab_port(url, cdp_port());
}

/* Stop the running Chromium for a warm-open relaunch: SIGTERM the
 * pid in the state file, wait up to ~2 s for it to exit and release
 * the profile lock / CDP port, then escalate to SIGKILL and wait up
 * to ~2 s more. Best-effort: a stale or already-dead pid is a
 * no-op, and the state file is removed either way so the relaunch
 * records a fresh pid. */
static int cmd_browser_quit(void)
{
    /* Stop every Chromium: the state pid, and any Chromium found
     * by a /proc cmdline scan — on ANY CDP port, not just the base
     * one (multi-tab: each tab is an instance on base+slot, and
     * quit must stop them all). The state pid goes stale when a
     * launch hands off — the state file then names a dead pid
     * while the real Chromium keeps running — and killing only the
     * state pid is a no-op in that state (m13 lifecycle: `browser
     * quit` killed nobody and Chromium outlived the app). Each pid
     * gets the reliable kill (SIGTERM, then SIGKILL;
     * zombie-aware); the state file is removed and "quit: ok" is
     * printed whether or not a Chromium was found, so closing the
     * app never hangs on a stale state file. Fire-and-forget: the
     * app closes regardless. */
    const char *path = chromium_state_path();
    pid_t pids[64];
    pid_t state_pid;
    struct chromium_instance inst[BROWSER_MAX_SLOTS];
    int ninst = 0;
    int n = 0;
    int i;
    int j;
    state_pid = browser_state_pid();
    if (state_pid > 0)
        pids[n++] = state_pid;
    ninst = browser_find_chromium_instances(inst, BROWSER_MAX_SLOTS);
    /* Kill list is pid-level: every pid on each instance's port
     * (the main process AND its renderer/utility children, which
     * inherit the flag) — killing only the main pid would leave a
     * lingering child holding the port in the re-scan's eyes. */
    for (i = 0; i < ninst && n < 64; i++)
        n += browser_find_chromium_pids_port(pids + n, 64 - n,
                                            inst[i].port);
    /* Dedupe: the state pid is usually also found by the scan. */
    for (i = 0; i < n; i++) {
        for (j = i + 1; j < n; j++) {
            if (pids[j] == pids[i]) {
                pids[j] = pids[--n];
                j--;
            }
        }
    }
    if (n == 0) {
        unlink(path);
        printf("quit: not-running\n");
        return 0;
    }
    for (i = 0; i < n; i++)
        browser_kill_pid(pids[i], 1, 1);
    unlink(path);
    printf("quit: ok\n");
    return 0;
}

/* Stop every running Chromium for a warm-open relaunch and verify
 * it is actually gone before the relaunch. The pid in the state
 * file is killed, AND any Chromium found by a /proc cmdline scan:
 * the state pid goes stale when a launch hands off — the handed-off
 * launcher exits at once, so the state file then names a dead pid
 * while the real Chromium keeps running under the old pid. Killing
 * only the state pid is a no-op in that state, and the relaunch
 * hands off again, accumulating a tab per open (m13: tabs 1→2→3→4
 * across warm opens, three Chromium windows on screen, `browser
 * quit` unable to kill anything because the state pid was dead).
 * Each pid gets the reliable kill (SIGTERM, up to ~2 s, then
 * SIGKILL, up to ~2 s more; zombie-aware). Returns 1 when every
 * pid was killed AND a re-scan finds no Chromium process left; 0
 * when something is still alive — the caller must NOT launch then
 * (a launch would hand off to the survivor and corrupt the
 * single-tab contract); it returns an error instead. The state
 * file is removed on success so the relaunch records a fresh pid. */
static int browser_stop_for_relaunch(void)
{
    pid_t pids[64];
    pid_t state_pid;
    int n = 0;
    int i;
    int j;
    int ok = 1;
    state_pid = browser_state_pid();
    if (state_pid > 0)
        pids[n++] = state_pid;
    n += browser_find_chromium_pids(pids + n, 64 - n);
    /* Dedupe: the state pid is usually also found by the scan. */
    for (i = 0; i < n; i++) {
        for (j = i + 1; j < n; j++) {
            if (pids[j] == pids[i]) {
                pids[j] = pids[--n];
                j--;
            }
        }
    }
    for (i = 0; i < n; i++) {
        if (!browser_kill_pid(pids[i], 2, 2))
            ok = 0;
    }
    /* Verify, don't assume: a Chromium the scan missed (or one
     * that survived the kill) must block the relaunch. The scan is
     * the arbiter — every real Chromium carries the CDP port flag
     * in its cmdline, so a live instance is always found. (CDP
     * quiet is NOT checked here: the test harness serves CDP from
     * a separate fake server that never dies, and in the guest a
     * live Chromium is exactly what the scan finds.) */
    if (browser_find_chromium_pids(pids, 64) > 0)
        ok = 0;
    if (ok)
        unlink(chromium_state_path());
    return ok;
}

/* Stop ONE Chromium instance (one tab's process) for a warm-open
 * relaunch of that tab: SIGTERM the pid and any Chromium found
 * on `port`, wait up to ~2 s each, then SIGKILL and wait ~2 s
 * more. The other tabs' instances are untouched — this is the
 * multi-tab counterpart of browser_stop_for_relaunch, which
 * stops everything. The scan is the arbiter (CDP quiet is NOT
 * checked: the host test serves CDP from a separate fake server
 * that never dies). Returns 1 when the pid is gone AND no
 * instance is left on the port; 0 when something is still alive
 * — the caller must NOT launch then. The state file is removed
 * on success so the relaunch records a fresh pid. */
static int browser_stop_instance(pid_t pid, int port)
{
    struct chromium_instance inst[BROWSER_MAX_SLOTS];
    pid_t pids[64];
    int n = 0;
    int i;
    int j;
    int ok = 1;
    /* The kill list is pid-level, not instance-level: every pid
     * carrying this port's flag — the main browser process AND
     * its renderer/utility children (they inherit the flag). The
     * deduped instance scan would give only the main pid, and a
     * lingering child would make the re-scan below report the
     * port still live. */
    if (pid > 0 && !browser_pid_gone(pid))
        pids[n++] = pid;
    n += browser_find_chromium_pids_port(pids + n, 64 - n, port);
    /* Dedupe: the pid is usually also found by the scan. */
    for (i = 0; i < n; i++) {
        for (j = i + 1; j < n; j++) {
            if (pids[j] == pids[i]) {
                pids[j] = pids[--n];
                j--;
            }
        }
    }
    for (i = 0; i < n; i++) {
        if (!browser_kill_pid(pids[i], 2, 2))
            ok = 0;
    }
    if (pid > 0 && !browser_pid_gone(pid))
        ok = 0;
    int ninst = browser_find_chromium_instances(inst, BROWSER_MAX_SLOTS);
    if (browser_find_instance_on_port(inst, ninst, port) >= 0)
        ok = 0;
    if (ok)
        unlink(chromium_state_path());
    return ok;
}

/* (Re-)launch Chromium for `browser open` and wait a BOUNDED time
 * for CDP so a fast start returns the tab synchronously. The wait
 * must stay well under the host's 10 s exec timeout (default 6 s)
 * — a slow start under TCG returns "launched" and the caller polls
 * `browser status` / `browser tabs` for readiness (the URL opens as
 * Chromium's first tab once it is up). SEVYN_CDP_WAIT_S overrides
 * the wait. The first attempt runs with the GPU enabled. If CDP
 * still does not answer, kill that Chromium (pid from the state
 * file) and relaunch with --disable-gpu (software fallback), then
 * wait again. The kill is the reliable one (SIGTERM, then SIGKILL;
 * zombie-aware): the old SIGTERM-only 1 s grace let a starting
 * Chromium under TCG survive, so the fallback launched while the
 * first was still alive and handed off to it. If the kill fails
 * the fallback is NOT launched — the first attempt is still there
 * and may come up, and a duplicate launch would hand off. The
 * requested wait is SPLIT across the two attempts
 * (first half, then the rest), so the total stays at
 * SEVYN_CDP_WAIT_S (default 6 s) plus up to ~3 s of kill grace — still
 * under the host's 10 s exec timeout. Two full waits would exceed
 * it and the CLI could be killed before printing "launched:" (the
 * fallback Chromium still comes up and the caller polls for it, but
 * the Browser app would show an error on a slow fallback start).
 * On either success the single-tab contract is enforced (a handoff
 * that somehow still happened is repaired by closing the extra
 * tabs) before the tab is printed.
 * Returns 0 on opened/launched, 1 when even the launch fork
 * failed. */
static int browser_open_launch(const char *url, const char *launch_url)
{
    const char *wait_s = env_or("SEVYN_CDP_WAIT_S", "6");
    int wait = atoi(wait_s);
    if (wait <= 0)
        wait = 6;
    /* Split the budget: first attempt gets the larger half. */
    int wait1 = (wait + 1) / 2;
    int wait2 = wait - wait1;
    if (browser_launch(launch_url, 0) != 0)
        return 1;
    if (wait_for_cdp(wait1)) {
        browser_log_gpu("yes");
        browser_enforce_single_tab(url);
        print_opened_tab(url);
        return 0;
    }
    pid_t old = browser_state_pid();
    if (old > 0 && !browser_kill_pid(old, 1, 2)) {
        /* The GPU attempt would not die: do not launch a duplicate
         * on top of it (it would hand off). It is still starting
         * and may come up; the caller polls for readiness. */
        printf("launched: %s\n", url);
        return 0;
    }
    if (browser_launch(launch_url, 1) != 0)
        return 1;
    browser_log_gpu("fallback");
    if (wait_for_cdp(wait2)) {
        browser_enforce_single_tab(url);
        print_opened_tab(url);
        return 0;
    }
    printf("launched: %s\n", url);
    return 0;
}

/* The _port form of browser_open_launch: (re-)launch Chromium on
 * an explicit CDP port with an explicit profile dir, with the
 * same split-wait + GPU fallback shape. The fallback kill targets
 * the state pid — the launch writes it, so it names the instance
 * this function just started. */
static int browser_open_launch_port(const char *url, const char *launch_url,
                                    int port, const char *profile)
{
    const char *wait_s = env_or("SEVYN_CDP_WAIT_S", "6");
    int wait = atoi(wait_s);
    if (wait <= 0)
        wait = 6;
    /* Split the budget: first attempt gets the larger half. */
    int wait1 = (wait + 1) / 2;
    int wait2 = wait - wait1;
    if (browser_launch_port(launch_url, 0, port, profile) != 0)
        return 1;
    if (wait_for_cdp_port(wait1, port)) {
        browser_log_gpu("yes");
        browser_enforce_single_tab_port(url, port);
        print_opened_tab_port(url, port);
        return 0;
    }
    pid_t old = browser_state_pid();
    if (old > 0 && !browser_kill_pid(old, 1, 2)) {
        /* The GPU attempt would not die: do not launch a duplicate
         * on top of it (it would hand off). It is still starting
         * and may come up; the caller polls for readiness. */
        printf("launched: %s\n", url);
        return 0;
    }
    if (browser_launch_port(launch_url, 1, port, profile) != 0)
        return 1;
    browser_log_gpu("fallback");
    if (wait_for_cdp_port(wait2, port)) {
        browser_enforce_single_tab_port(url, port);
        print_opened_tab_port(url, port);
        return 0;
    }
    printf("launched: %s\n", url);
    return 0;
}

/* Best-effort re-embed after `browser activate`: the host may
 * still have the old tab's instance adopted; sending
 * browser-embed for the new active pid at the current rect
 * re-aligns it (the host releases a dead-pid adoption and adopts
 * fresh — runtime-control.cc embedLocked). When nothing is
 * embedded (no socket, or "embedded: no") this is a silent no-op:
 * the WebView re-embeds anyway on its next syncEmbed, so a failed
 * re-embed here must never fail the activate. */
static void browser_reembed_active(void)
{
    char embedded[128];
    char cmd[128];
    char reply[256];
    pid_t pid;
    int x, y, w, h;
    pid = browser_state_pid();
    if (pid <= 0 || browser_pid_gone(pid))
        return;
    if (!runtime_roundtrip("browser-embedded-status", embedded,
                           sizeof(embedded)))
        return;
    if (sscanf(embedded, "embedded: yes %d,%d,%dx%d", &x, &y, &w, &h) != 4)
        return;
    snprintf(cmd, sizeof(cmd), "browser-embed %d %d %d %d %d", (int)pid, x,
             y, w, h);
    runtime_roundtrip(cmd, reply, sizeof(reply));
}

/* `browser activate <id>` / `browser close <id>` in multi-tab
 * mode (at least one instance is live). The tab is found by id
 * across the instances' /json/list; the owning instance is the
 * one acted on. Activate makes that instance the active one
 * (state file to its pid, gpu preserved) and re-embeds it at the
 * current rect; close asks its CDP to close the tab, then kills
 * the instance — a tab IS its instance, so closing the tab stops
 * the process. Close does NOT auto-activate a neighbour: picking
 * the next active tab is the app's job (the Browser does it). No
 * browser-release is sent from the CLI on close: the next embed
 * releases a dead-pid adoption on its own. Unknown id ->
 * exit 1. */
static int cmd_browser_activate_close(const char *verb, const char *id,
                                      struct chromium_instance *inst, int n)
{
    int owner = browser_find_tab_owner(inst, n, id);
    char path[4096];
    char body[4096];
    if (owner < 0) {
        fprintf(stderr, "error: no such tab %s\n", id);
        return 1;
    }
    if (strcmp(verb, "activate") == 0) {
        char gpu[32];
        snprintf(path, sizeof(path), "/json/activate/%s", id);
        if (cdp_request_port("GET", path, body, sizeof(body),
                             inst[owner].port) != 200) {
            fprintf(stderr, "error: no such tab %s\n", id);
            return 1;
        }
        browser_state_gpu(gpu, sizeof(gpu));
        browser_write_state(inst[owner].pid, gpu);
        browser_reembed_active();
        printf("activated: %s\n", id);
        return 0;
    }
    /* close */
    snprintf(path, sizeof(path), "/json/close/%s", id);
    cdp_request_port("GET", path, body, sizeof(body), inst[owner].port);
    browser_kill_pid(inst[owner].pid, 1, 1);
    printf("closed: %s\n", id);
    return 0;
}

/* `browser open <url>` in multi-tab mode (at least one instance
 * is live): navigate the ACTIVE instance only — the other tabs'
 * instances are untouched. The active instance is the one whose
 * pid the state file names; with no active instance (stale state
 * pid, e.g. after the active tab was closed from the CLI) the
 * open cold-launches a fresh instance on a free slot. The shape
 * mirrors the legacy warm path (idempotent check, stop +
 * relaunch, starting-instance wait) but scoped to the active
 * instance's port and profile, so a navigation never kills
 * another tab. */
static int cmd_browser_open_multitab(const char *url, const char *launch_url,
                                     struct chromium_instance *inst, int n)
{
    pid_t state_pid = browser_state_pid();
    int active = -1;
    int i;
    for (i = 0; i < n; i++) {
        if (inst[i].pid == state_pid)
            active = i;
    }
    if (active < 0) {
        /* No active instance: cold-launch a fresh one on the
         * lowest free slot — the stale state pid names nothing
         * live. */
        int slot = browser_allocate_slot(inst, n);
        if (slot < 0) {
            fprintf(stderr, "error: too many tabs (max %d)\n",
                    BROWSER_MAX_SLOTS);
            return 1;
        }
        char profile[512];
        browser_profile_for_slot(slot, profile, sizeof(profile));
        return browser_open_launch_port(url, launch_url, cdp_port() + slot,
                                        profile);
    }
    int port = inst[active].port;
    /* Idempotent open on the active instance — but only when CDP
     * is answering: the tab lookup is a 5 s request, and probing
     * a starting instance with it would burn the whole budget on
     * one recv (see wait_for_cdp). */
    if (browser_running_timeout_port(1, port)) {
        if (browser_opened_tab_is_port(url, port)) {
            browser_enforce_single_tab_port(url, port);
            print_opened_tab_port(url, port);
            return 0;
        }
    } else if (!wait_for_cdp_port(2, port)) {
        /* Still starting: return "launched:" and let the caller
         * poll — do NOT kill it and do NOT launch a duplicate. */
        printf("launched: %s\n", url);
        return 0;
    } else if (browser_opened_tab_is_port(url, port)) {
        browser_enforce_single_tab_port(url, port);
        print_opened_tab_port(url, port);
        return 0;
    }
    if (!browser_stop_instance(inst[active].pid, port)) {
        fprintf(stderr, "error: could not stop Chromium for relaunch\n");
        return 1;
    }
    return browser_open_launch_port(url, launch_url, port,
                                    inst[active].profile);
}

static int cmd_browser(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    const char *verb = argv[2];

    if (strcmp(verb, "status") == 0) {
        if (argc != 3)
            return usage();
        return cmd_browser_status();
    }
    if (strcmp(verb, "embed") == 0) {
        return cmd_browser_embed(argc, argv);
    }
    if (strcmp(verb, "embed-app") == 0) {
        return cmd_browser_embed_app(argc, argv);
    }
    if (strcmp(verb, "release-app") == 0) {
        return cmd_browser_release_app(argc, argv);
    }
    if (strcmp(verb, "embedded-app") == 0) {
        return cmd_browser_embedded_app(argc, argv);
    }
    if (strcmp(verb, "tabs") == 0) {
        if (argc != 3)
            return usage();
        struct chromium_instance inst[BROWSER_MAX_SLOTS];
        int ninst = browser_find_chromium_instances(inst, BROWSER_MAX_SLOTS);
        if (ninst == 0) {
            if (!browser_running()) {
                fprintf(stderr, "error: Chromium is not running\n");
                return 1;
            }
            char body[262144];
            if (cdp_request("GET", "/json/list", body, sizeof(body)) !=
                200) {
                fprintf(stderr, "error: CDP /json/list failed\n");
                return 1;
            }
            for_each_page_tab(body, print_tab, NULL);
            return 0;
        }
        /* Multi-tab mode: one TAB line per page tab, across all
         * instances in slot (port) order. An instance that is
         * still starting contributes nothing; when no instance
         * answers, exit 1 like the legacy CDP-down shape (the
         * WebView's settle poll retries on it). */
        char body[262144];
        int listed = 0;
        int i;
        for (i = 0; i < ninst; i++) {
            if (cdp_request_port("GET", "/json/list", body, sizeof(body),
                                 inst[i].port) != 200)
                continue;
            struct tab_count c = { 0 };
            for_each_page_tab(body, count_tab, &c);
            if (c.n > 0)
                listed = 1;
            for_each_page_tab(body, print_tab, NULL);
        }
        if (!listed) {
            fprintf(stderr, "error: Chromium is not running\n");
            return 1;
        }
        return 0;
    }
    if (strcmp(verb, "quit") == 0) {
        if (argc != 3)
            return usage();
        return cmd_browser_quit();
    }
    if (strcmp(verb, "open-tab") == 0) {
        if (argc != 4)
            return usage();
        /* `browser open-tab <url>`: open the URL in a NEW tab — a
         * fresh --app instance on the lowest free slot — and make
         * it the active tab. Never kills another instance and
         * never enforces across tabs: the other tabs' pages stay
         * exactly where they were. The launch writes the state
         * file, so the new tab is active when it returns. */
        char url[2048];
        if (strcmp(argv[3], "about:blank") == 0)
            snprintf(url, sizeof(url), "about:blank");
        else
            normalize_url(argv[3], url, sizeof(url));
        struct chromium_instance inst[BROWSER_MAX_SLOTS];
        int ninst = browser_find_chromium_instances(inst, BROWSER_MAX_SLOTS);
        int slot = browser_allocate_slot(inst, ninst);
        if (slot < 0) {
            fprintf(stderr, "error: too many tabs (max %d)\n",
                    BROWSER_MAX_SLOTS);
            return 1;
        }
        char profile[512];
        browser_profile_for_slot(slot, profile, sizeof(profile));
        return browser_open_launch_port(url, url, cdp_port() + slot,
                                        profile);
    }
    if (strcmp(verb, "open") == 0) {
        if (argc != 3 && argc != 4)
            return usage();
        /* No URL, or an explicit about:blank: about:blank stays
         * literal (normalize_url would turn it into
         * "https://about:blank"); the launch then takes the plain
         * path and the tab lookup matches. */
        char url[2048];
        if (argc == 4 && strcmp(argv[3], "about:blank") == 0)
            snprintf(url, sizeof(url), "about:blank");
        else if (argc == 4)
            normalize_url(argv[3], url, sizeof(url));
        else
            snprintf(url, sizeof(url), "about:blank");
        const char *launch_url = argc == 4 ? url : NULL;
        /* Multi-tab mode: navigate the active instance only. */
        struct chromium_instance inst[BROWSER_MAX_SLOTS];
        int ninst = browser_find_chromium_instances(inst, BROWSER_MAX_SLOTS);
        if (ninst > 0)
            return cmd_browser_open_multitab(url, launch_url, inst, ninst);
        if (browser_running()) {
            /* Warm open: relaunch chromeless. PUT /json/new opens
             * the new tab in a NEW top-level window, and Chrome
             * makes that window a NORMAL browser window (tab strip
             * + omnibox) — not an --app window. The old --app
             * window was then closed, so after one navigation the
             * user had a full second Chrome instead of the paired
             * chromeless content window (GF65, 6b3689a). Relaunching
             * with --app=<url> keeps every navigation chromeless.
             * (Stage 5: the fresh Chromium is adopted into the
             * Browser window's content rect by `browser embed`
             * after launch, so the pair DOES re-align on every Go
             * — the compositor places the adopted window at the
             * Browser window's live position plus the rect, in the
             * same frame. The pre-Stage-5 limitation — windows
             * not following live while dragging — is gone under
             * Genesis; under Weston there is no adoption and the
             * content window still cascades.) A WebSocket
             * Page.navigate would avoid the restart — and is the
             * follow-up for instant navigation — but the CLI
             * speaks CDP over HTTP only. The single-tab contract
             * is per-instance now (multi-tab: one tab per
             * instance): the relaunch leaves exactly ONE tab on
             * the active instance, the new one. */
            /* Idempotent open: the running tab already shows this
             * URL — return it. A re-go / retry must not relaunch:
             * the tab is already there, and a relaunch while the
             * instance is up just churns the window (and, if the
             * instance is still starting, a duplicate launch hands
             * off and accumulates a tab). Enforce the single-tab
             * contract first, in case a previous open left extras. */
            if (browser_opened_tab_is(url)) {
                browser_enforce_single_tab(url);
                print_opened_tab(url);
                return 0;
            }
            /* The stop is fallible now: if the old Chromium cannot
             * be verified dead, launching would hand off to the
             * survivor and corrupt the single-tab contract — fail
             * loudly instead so the caller can retry. */
            if (!browser_stop_for_relaunch()) {
                fprintf(stderr,
                        "error: could not stop Chromium for relaunch\n");
                return 1;
            }
            return browser_open_launch(url, launch_url);
        }
        /* CDP is down: is a Chromium still starting? A launch is
         * already in flight when a Chromium process is alive but
         * CDP is not answering yet (cold start under TCG takes
         * ~13 s). Launching a duplicate here hands off to the
         * in-flight instance and accumulates a tab per open (m13:
         * tabs 1→2→3→4 across warm opens, each `browser open`
         * adding one). Do not launch: wait briefly for CDP; if it
         * answers, the in-flight instance is up — return its tab
         * when it is this URL, else fall through to the warm path.
         * If CDP stays down, the instance is still starting:
         * return "launched:" and let the caller poll — the tab
         * appears when the instance finishes starting. */
        if (browser_chromium_process_alive()) {
            if (wait_for_cdp(2)) {
                if (browser_opened_tab_is(url)) {
                    browser_enforce_single_tab(url);
                    print_opened_tab(url);
                    return 0;
                }
                if (!browser_stop_for_relaunch()) {
                    fprintf(stderr,
                            "error: could not stop Chromium for relaunch\n");
                    return 1;
                }
                return browser_open_launch(url, launch_url);
            }
            printf("launched: %s\n", url);
            return 0;
        }
        return browser_open_launch(url, launch_url);
    }
    if (strcmp(verb, "activate") == 0 || strcmp(verb, "close") == 0) {
        if (argc != 4)
            return usage();
        struct chromium_instance inst[BROWSER_MAX_SLOTS];
        int ninst = browser_find_chromium_instances(inst, BROWSER_MAX_SLOTS);
        if (ninst > 0)
            return cmd_browser_activate_close(verb, argv[3], inst, ninst);
        if (!browser_running()) {
            fprintf(stderr, "error: Chromium is not running\n");
            return 1;
        }
        char path[4096];
        snprintf(path, sizeof(path), "/json/%s/%s", verb, argv[3]);
        if (cdp_request("GET", path, (char[4096]){ 0 }, 4096) != 200) {
            fprintf(stderr, "error: no such tab %s\n", argv[3]);
            return 1;
        }
        printf("%s: %s\n", strcmp(verb, "activate") == 0 ? "activated" : "closed",
               argv[3]);
        return 0;
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* net (M5) — link state, DNS, and the wifi announce                   */
/* ------------------------------------------------------------------ */

/* First non-loopback interface that is usable: administratively up
 * (IFF_UP) with an IPv4 address, and a link that is up or
 * unreported (operstate "up" or "unknown"). IFF_RUNNING is NOT
 * required — it is a legacy flag modern drivers do not set: the
 * guest's virtio-net eth0 shows <BROADCAST,MULTICAST,UP,LOWER_UP>
 * and the sandbox veth shows flags 0x1003 (UP only), yet both have
 * a working link (operstate "up"). Requiring IFF_RUNNING made
 * `net status` report "interface: none" on a live link (M5 local
 * run, 2026-11-07). operstate is the link signal now: "up" means
 * the link is up, "unknown" means the driver does not report it
 * (common for virtual devices), anything else means no link. */
static int first_up_iface(char *name, size_t name_cap, char *addr,
                          size_t addr_cap)
{
    struct ifaddrs *ifa = NULL;
    if (getifaddrs(&ifa) != 0)
        return 0;
    int found = 0;
    for (struct ifaddrs *p = ifa; p; p = p->ifa_next) {
        if (!p->ifa_name || !p->ifa_addr)
            continue;
        if (strcmp(p->ifa_name, "lo") == 0)
            continue;
        /* Relay 1a: the tailnet is not the physical link. Once
         * tailscale0 is up with a 100.x address, getifaddrs
         * returns it first and `net status` would report the
         * tailnet instead of the physical interface — and `net
         * announce` would SET wifi off the tailnet's liveness
         * rather than the physical link's. Any tailscale*
         * interface is skipped, so both keep reporting the
         * physical interface once the tailnet is up. */
        if (strncmp(p->ifa_name, "tailscale", 9) == 0)
            continue;
        if (p->ifa_addr->sa_family != AF_INET)
            continue;
        if (!(p->ifa_flags & IFF_UP))
            continue;
        char state_path[256];
        /* Test hook (same pattern as the SEVYN_*_SOCK overrides):
         * the host test points this at a fake tree so
         * first_up_iface can be driven in a user namespace,
         * where the namespace's interfaces are invisible to the
         * host's /sys. Unset in the image. */
        snprintf(state_path, sizeof(state_path),
                 "%s/%s/operstate",
                 env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"),
                 p->ifa_name);
        char *state = read_file_cap(state_path, 32);
        if (!state || (strcmp(state, "up") != 0 &&
                       strcmp(state, "unknown") != 0)) {
            free(state);
            continue;
        }
        free(state);
        snprintf(name, name_cap, "%s", p->ifa_name);
        struct sockaddr_in *sin = (struct sockaddr_in *)p->ifa_addr;
        inet_ntop(AF_INET, &sin->sin_addr, addr, (socklen_t)addr_cap);
        found = 1;
        break;
    }
    freeifaddrs(ifa);
    return found;
}

/* Default gateway from /proc/net/route (first 00000000 destination). */
static int default_gateway(char *out, size_t cap)
{
    FILE *f = fopen("/proc/net/route", "r");
    if (!f)
        return 0;
    char line[512];
    /* Skip the header. */
    if (!fgets(line, sizeof(line), f)) {
        fclose(f);
        return 0;
    }
    while (fgets(line, sizeof(line), f)) {
        char iface[64], dest[64], gw[64];
        if (sscanf(line, "%63s %63s %63s", iface, dest, gw) != 3)
            continue;
        if (strcmp(dest, "00000000") != 0)
            continue;
        unsigned int g = (unsigned int)strtoul(gw, NULL, 16);
        struct in_addr a;
        /* /proc/net/route prints the gateway little-endian. */
        a.s_addr = g;
        inet_ntop(AF_INET, &a, out, (socklen_t)cap);
        fclose(f);
        return 1;
    }
    fclose(f);
    return 0;
}

/* First nameserver from /etc/resolv.conf. */
static int first_nameserver(char *out, size_t cap)
{
    FILE *f = fopen("/etc/resolv.conf", "r");
    if (!f)
        return 0;
    char line[256];
    while (fgets(line, sizeof(line), f)) {
        char ns[128];
        if (sscanf(line, "nameserver %127s", ns) == 1) {
            snprintf(out, cap, "%s", ns);
            fclose(f);
            return 1;
        }
    }
    fclose(f);
    return 0;
}

/* The live wifi value from statusd (GET over the status socket). */
static int status_wifi(char *out, size_t cap)
{
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0)
        return 0;
    if (send_line(fd, "GET") != 0) {
        close(fd);
        return 0;
    }
    char line[512];
    int got = 0;
    for (;;) {
        int n = read_line(fd, line, sizeof(line));
        if (n <= 0)
            break;
        if (strncmp(line, "STATUS wifi ", 12) == 0) {
            size_t vlen = strlen(line + 12);
            if (vlen >= cap)
                vlen = cap - 1;
            memcpy(out, line + 12, vlen);
            out[vlen] = '\0';
            got = 1;
        }
        /* GET sends all three values, then keeps the socket open;
         * stop once wifi has arrived. */
        if (got)
            break;
    }
    close(fd);
    return got;
}

/* `sevyn net status --json` (W7 Wave D netinfo): the same facts
 * cmd_net_status prints, as one JSON line for the RN netinfo
 * shim. type is wifi when the live interface is wireless
 * (/sys/class/net/<iface>/wireless exists), ethernet otherwise,
 * none with no usable interface. isInternetReachable mirrors
 * isConnected + a default gateway — reachability beyond the
 * gateway is not probed here (no fake ping success). */
static int cmd_net_status_json(void)
{
    char name[IFNAMSIZ] = "";
    char addr[INET_ADDRSTRLEN] = "";
    char gw[INET_ADDRSTRLEN] = "";
    char dns[128] = "";
    char wifi[64] = "";
    int up = first_up_iface(name, sizeof(name), addr, sizeof(addr));
    default_gateway(gw, sizeof(gw));
    first_nameserver(dns, sizeof(dns));
    if (!status_wifi(wifi, sizeof(wifi)))
        snprintf(wifi, sizeof(wifi), "%s", up ? "on" : "off");
    const char *type = "none";
    if (up) {
        char wpath[256];
        snprintf(wpath, sizeof(wpath), "%s/%s/wireless",
                 env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"), name);
        struct stat st;
        type = stat(wpath, &st) == 0 ? "wifi" : "ethernet";
    }
    printf("{\"ok\":true,\"type\":\"%s\",\"isConnected\":%s,"
           "\"isInternetReachable\":%s,\"interface\":\"%s\","
           "\"address\":\"%s\",\"gateway\":\"%s\",\"dns\":\"%s\","
           "\"wifi\":\"%s\"}\n",
           type, up ? "true" : "false",
           (up && gw[0]) ? "true" : "false", up ? name : "",
           up ? addr : "", gw, dns, wifi);
    return 0;
}

static int cmd_net_status(void)
{
    char name[IFNAMSIZ] = "";
    char addr[INET_ADDRSTRLEN] = "";
    char gw[INET_ADDRSTRLEN] = "";
    char dns[128] = "";
    char wifi[64] = "";
    int up = first_up_iface(name, sizeof(name), addr, sizeof(addr));
    default_gateway(gw, sizeof(gw));
    first_nameserver(dns, sizeof(dns));
    if (!status_wifi(wifi, sizeof(wifi)))
        snprintf(wifi, sizeof(wifi), "%s", up ? "on" : "off");
    printf("interface: %s\n", up ? name : "none");
    printf("address: %s\n", up ? addr : "none");
    printf("gateway: %s\n", gw[0] ? gw : "none");
    printf("dns: %s\n", dns[0] ? dns : "none");
    printf("wifi: %s\n", wifi);
    /* E4: the wired link monitor is supervised by init and publishes
     * its pid; report liveness so a silently dead monitor (which
     * reverts cable-after-boot to pre-#616 behaviour) is visible. */
    {
        const char *pid_path =
            env_or("SEVYN_NET_MONITOR_PID", "/run/sevyn-net-monitor.pid");
        FILE *pf = fopen(pid_path, "r");
        long mpid = 0;
        if (pf) {
            if (fscanf(pf, "%ld", &mpid) != 1)
                mpid = 0;
            fclose(pf);
        }
        printf("net-monitor: %s\n",
               mpid > 1 && kill((pid_t)mpid, 0) == 0 ? "running"
                                                      : "not running");
    }
    return 0;
}

/* ------------------------------------------------------------------ */
/* net fetch / net download — the host fetch bridge (M6, TLS 2026-12-06). */
/*                                                                      */
/* `sevyn net fetch <method> <url> [body]` performs one HTTP/1.1       */
/* request and prints:                                                  */
/*   <status>\n<headers-json>\n<body>                                  */
/* The JS shim (v2/tokrah/shim/env.js) calls this through Sevyn.exec   */
/* whenever Tokrah code uses fetch/XHR, so Tokrah's real axios and     */
/* socket.io-client run against an in-guest server (the M6 mock API)   */
/* with no WebSocket in the host.                                       */
/*                                                                      */
/* http:// and https://: TLS is OpenSSL with the staged CA bundle +   */
/* hostname verification (SSL_set1_host), fail-closed — the same model */
/* as sevyn_id_post and the update daemon's fetch (see the transport  */
/* header below). Redirects are followed (<= 5, no https->http        */
/* downgrade), chunked bodies are decoded, and a body over the 64 KB  */
/* exec-bridge cap fails loudly (exit 1) instead of truncating        */
/* silently. Exit 0 on any HTTP response (even 4xx/5xx — the caller   */
/* decides); exit 1 on transport errors.                               */
/*                                                                      */
/* `sevyn net download --method GET <url> --out <path>` streams a     */
/* body to a file (temp + rename, unlink on failure) and prints only  */
/* a small receipt: ok bytes=<n> sha256=<hex> path=<path>. A binary   */
/* bundle can never pass through the 64 KB exec bridge, so downloads */
/* go to a file; `sevyn app verify` stays the artifact check.         */
/* ------------------------------------------------------------------ */

static void json_escape_into(char *dst, size_t dstsz, const char *src)
{
    size_t o = 0;
    for (const char *p = src; *p && o + 2 < dstsz; p++) {
        if (*p == '"' || *p == '\\') {
            dst[o++] = '\\';
            dst[o++] = *p;
        } else if (*p == '\n') {
            dst[o++] = '\\';
            dst[o++] = 'n';
        } else if (*p == '\r') {
            dst[o++] = '\\';
            dst[o++] = 'r';
        } else if (*p == '\t') {
            dst[o++] = '\\';
            dst[o++] = 't';
        } else if ((unsigned char)*p < 0x20) {
            if (o + 7 < dstsz)
                o += (size_t)snprintf(dst + o, dstsz - o, "\\u%04x",
                                      (unsigned char)*p);
        } else {
            dst[o++] = *p;
        }
    }
    dst[o] = '\0';
}

static void percent_decode(char *dst, size_t dstsz, const char *src)
{
    size_t o = 0;
    for (const char *p = src; *p && o + 1 < dstsz; p++) {
        if (*p == '%' && p[1] && p[2]) {
            char hex[3] = { p[1], p[2], '\0' };
            char *end = NULL;
            long v = strtol(hex, &end, 16);
            if (end && *end == '\0' && v >= 0 && v <= 255) {
                dst[o++] = (char)v;
                p += 2;
                continue;
            }
        }
        dst[o++] = *p;
    }
    dst[o] = '\0';
}

/* TLS transport for `sevyn net fetch` / `sevyn net download`.
 *
 * Ported from the update daemon's in-daemon fetch
 * (v2/update/sevyn-updated.c: fetch core — URL parse,
 * connect_with_timeout, tls_wrap, buffered stream, chunked decode,
 * redirect loop, stream-to-file) and the Sevyn ID TLS pattern in
 * this file (sevyn_id_post: explicit CA bundle + SSL_set1_host).
 * Do NOT copy the muse-ai pattern (SNI without SSL_set1_host).
 *
 * Verification model (the existing model, applied consistently):
 * SSL_VERIFY_PEER + SSL_CTX_load_verify_locations with the explicit
 * staged bundle /etc/ssl/certs/ca-certificates.crt (OpenSSL's
 * compiled-in default paths do not exist in the image) + SNI +
 * SSL_set1_host, fail-closed, no insecure mode, no pinning.
 * SEVYN_NET_CA_BUNDLE overrides the bundle path (test hook, same
 * precedent as SEVYN_ID_CA_BUNDLE / SEVYN_UPDATE_CA_BUNDLE).
 * TLS authenticates the transport; artifact trust stays with the
 * loader (`sevyn app verify`), never with this verb.
 *
 * Redirects: followed up to NET_MAX_REDIRECTS (5, the daemon
 * precedent); an https->http downgrade is refused fail-closed;
 * 301/302/303 drop the body and switch to GET (browser behavior),
 * 307/308 keep the method and body.
 *
 * Over-cap: a fetch body over 64 KB fails loudly (exit 1,
 * "response over 64 KB (use sevyn net download)") instead of
 * truncating silently into a half-parsed JSON — the
 * sevyn_id_post fail-rather-than-truncate rule. This is a
 * behavior change from the old silent truncation; see the PR. */

#define NET_CA_BUNDLE_DEFAULT "/etc/ssl/certs/ca-certificates.crt"
#define NET_MAX_REDIRECTS 5
#define NET_FETCH_CAP 65536
#define NET_TIMEOUT_S 8

static char net_detail[512];

static void net_set_detail(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(net_detail, sizeof(net_detail), fmt, ap);
    va_end(ap);
}

static const char *net_ca_bundle(void)
{
    return env_or("SEVYN_NET_CA_BUNDLE", NET_CA_BUNDLE_DEFAULT);
}

struct net_url {
    int tls; /* 1 = https, 0 = http */
    char host[256];
    char port[8];
    char path[2048];
};

/* Forward declaration: the exchange calls the redirect resolver,
 * defined below it (same pattern as the lock section's
 * ai_relay_sha256 forward declaration). */
static int net_resolve_redirect(const struct net_url *u, const char *loc,
                                char *out, size_t cap);

/* Split scheme://host[:port][/path...]. IPv6 literals are refused
 * (the daemon precedent; fetch URLs never use them). */
static int net_parse_url(const char *url, struct net_url *out)
{
    const char *scheme_end = strstr(url, "://");
    if (!scheme_end) {
        net_set_detail("invalid URL (no scheme): %.200s", url);
        return -1;
    }
    size_t scheme_len = (size_t)(scheme_end - url);
    if (scheme_len == 5 && strncmp(url, "https", 5) == 0)
        out->tls = 1;
    else if (scheme_len == 4 && strncmp(url, "http", 4) == 0)
        out->tls = 0;
    else {
        net_set_detail("unsupported URL scheme: %.200s", url);
        return -1;
    }
    const char *rest = scheme_end + 3;
    if (rest[0] == '[') {
        net_set_detail("IPv6 URL literals are not supported: %.200s",
                       url);
        return -1;
    }
    const char *slash = strchr(rest, '/');
    const char *host_end = slash ? slash : rest + strlen(rest);
    const char *colon = memchr(rest, ':', (size_t)(host_end - rest));
    const char *host_start = rest;
    const char *host_stop = colon ? colon : host_end;
    if (host_stop - host_start < 1 ||
        host_stop - host_start >= (ptrdiff_t)sizeof(out->host)) {
        net_set_detail("invalid URL host: %.200s", url);
        return -1;
    }
    memcpy(out->host, host_start, (size_t)(host_stop - host_start));
    out->host[host_stop - host_start] = '\0';
    if (colon) {
        const char *port_start = colon + 1;
        if (port_start >= host_end ||
            (size_t)(host_end - port_start) >= sizeof(out->port)) {
            net_set_detail("invalid URL port: %.200s", url);
            return -1;
        }
        memcpy(out->port, port_start, (size_t)(host_end - port_start));
        out->port[host_end - port_start] = '\0';
        for (const char *p = out->port; *p; p++)
            if (*p < '0' || *p > '9') {
                net_set_detail("invalid URL port: %.200s", url);
                return -1;
            }
    } else {
        snprintf(out->port, sizeof(out->port), "%d",
                 out->tls ? 443 : 80);
    }
    if (slash) {
        if (strlen(slash) >= sizeof(out->path)) {
            net_set_detail("URL path too long: %.200s", url);
            return -1;
        }
        snprintf(out->path, sizeof(out->path), "%s", slash);
    } else {
        snprintf(out->path, sizeof(out->path), "/");
    }
    return 0;
}

static int net_is_default_port(const struct net_url *u)
{
    return (u->tls && strcmp(u->port, "443") == 0) ||
           (!u->tls && strcmp(u->port, "80") == 0);
}

/* "host[:port]" for the Host header (port omitted when default). */
static void net_hostport(const struct net_url *u, char *out, size_t cap)
{
    snprintf(out, cap, "%s%s%s", u->host,
             net_is_default_port(u) ? "" : ":",
             net_is_default_port(u) ? "" : u->port);
}

/* "scheme://host[:port]" for building redirect targets. */
static void net_origin(const struct net_url *u, char *out, size_t cap)
{
    snprintf(out, cap, "%s://%s%s%s", u->tls ? "https" : "http",
             u->host, net_is_default_port(u) ? "" : ":",
             net_is_default_port(u) ? "" : u->port);
}

static int net_connect_with_timeout(const char *host, const char *port,
                                    int timeout_s)
{
    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    struct addrinfo *res = NULL;
    int gai = getaddrinfo(host, port, &hints, &res);
    if (gai != 0) {
        net_set_detail("cannot resolve host %s: %s", host,
                       gai_strerror(gai));
        return -1;
    }
    int fd = -1;
    int last_err = ECONNREFUSED;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd < 0)
            continue;
        int flags = fcntl(fd, F_GETFL, 0);
        if (flags < 0) {
            close(fd);
            fd = -1;
            continue;
        }
        fcntl(fd, F_SETFL, flags | O_NONBLOCK);
        int rc = connect(fd, ai->ai_addr, ai->ai_addrlen);
        if (rc != 0 && errno == EINPROGRESS) {
            struct pollfd pfd = { .fd = fd, .events = POLLOUT };
            int pr = poll(&pfd, 1, timeout_s * 1000);
            if (pr > 0) {
                int soerr = 0;
                socklen_t sl = sizeof(soerr);
                if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &soerr, &sl) == 0 &&
                    soerr == 0)
                    rc = 0;
                else {
                    last_err = soerr ? soerr : ECONNREFUSED;
                    close(fd);
                    fd = -1;
                    continue;
                }
            } else {
                last_err = (pr == 0) ? ETIMEDOUT : errno;
                close(fd);
                fd = -1;
                continue;
            }
        }
        if (rc != 0) {
            last_err = errno;
            close(fd);
            fd = -1;
            continue;
        }
        /* Connected: blocking again, with per-operation timeouts. */
        fcntl(fd, F_SETFL, flags);
        struct timeval tv;
        tv.tv_sec = timeout_s;
        tv.tv_usec = 0;
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
        break;
    }
    freeaddrinfo(res);
    if (fd < 0) {
        if (last_err == ETIMEDOUT)
            net_set_detail("connect to %s:%s timed out", host, port);
        else
            net_set_detail("connect to %s:%s failed: %s", host, port,
                           strerror(last_err));
    }
    return fd;
}

static int net_is_ip_literal(const char *host)
{
    struct in_addr a4;
    struct in6_addr a6;
    return inet_pton(AF_INET, host, &a4) == 1 ||
           inet_pton(AF_INET6, host, &a6) == 1;
}

/* Wrap a connected socket in TLS, verifying the peer against the
 * staged CA bundle and failing closed on any error. On success
 * *ctx_out owns the context (free it after SSL_free). */
static SSL *net_tls_wrap(int fd, const struct net_url *u, SSL_CTX **ctx_out)
{
    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (!ctx) {
        net_set_detail("TLS setup failed");
        return NULL;
    }
    SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
    if (SSL_CTX_load_verify_locations(ctx, net_ca_bundle(), NULL) != 1) {
        net_set_detail("cannot load CA bundle %s", net_ca_bundle());
        SSL_CTX_free(ctx);
        return NULL;
    }
    SSL *ssl = SSL_new(ctx);
    if (!ssl) {
        net_set_detail("TLS setup failed");
        SSL_CTX_free(ctx);
        return NULL;
    }
    SSL_set_fd(ssl, fd);
    /* Hostname verification, fail closed: the handshake fails
     * unless the certificate is valid for this host. No SNI for
     * IP literals (the name is an address, not a hostname). */
    if (SSL_set1_host(ssl, u->host) != 1) {
        net_set_detail("TLS setup failed: hostname check");
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return NULL;
    }
    if (!net_is_ip_literal(u->host) &&
        SSL_set_tlsext_host_name(ssl, u->host) != 1) {
        net_set_detail("TLS setup failed: SNI");
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return NULL;
    }
    if (SSL_connect(ssl) != 1) {
        /* A failed handshake can BE a verification failure: the
         * verify result is set even when the handshake aborts on
         * the cert, so report that precisely instead of the
         * generic handshake error. */
        long verify = SSL_get_verify_result(ssl);
        if (verify != X509_V_OK) {
            net_set_detail("TLS certificate verification failed: %s",
                           X509_verify_cert_error_string(verify));
        } else {
            net_set_detail("TLS handshake failed");
        }
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return NULL;
    }
    long verify = SSL_get_verify_result(ssl);
    if (verify != X509_V_OK) {
        net_set_detail("TLS certificate verification failed: %s",
                       X509_verify_cert_error_string(verify));
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return NULL;
    }
    *ctx_out = ctx;
    return ssl;
}

struct net_stream {
    int fd;
    SSL *ssl; /* NULL for plain HTTP */
    unsigned char buf[8192];
    size_t len;
    size_t pos;
};

/* Fill the buffer; returns bytes available (>0), 0 on clean EOF,
 * -1 on error. */
static int net_stream_fill(struct net_stream *s)
{
    if (s->pos < s->len)
        return (int)(s->len - s->pos);
    ssize_t n;
    if (s->ssl)
        n = SSL_read(s->ssl, s->buf, (int)sizeof(s->buf));
    else
        n = recv(s->fd, s->buf, sizeof(s->buf), 0);
    if (n <= 0)
        return (int)n; /* 0 = EOF, <0 = error */
    s->len = (size_t)n;
    s->pos = 0;
    return (int)n;
}

/* Read exactly n bytes into out (buffered). 0 = ok, -1 = EOF/error. */
static int net_stream_read_exact(struct net_stream *s, void *out, size_t n)
{
    unsigned char *dst = out;
    while (n > 0) {
        if (s->pos >= s->len) {
            if (net_stream_fill(s) <= 0)
                return -1;
        }
        size_t avail = s->len - s->pos;
        size_t take = avail < n ? avail : n;
        memcpy(dst, s->buf + s->pos, take);
        s->pos += take;
        dst += take;
        n -= take;
    }
    return 0;
}

/* Read one CRLF-terminated line (without the terminator).
 * Returns 0 = ok, -1 = EOF/error, -2 = line too long. A too-long
 * line is consumed through its newline (out holds its first cap-1
 * bytes), so the stream is positioned at the next line and the
 * caller can skip it instead of failing. */
static int net_stream_read_line(struct net_stream *s, char *out, size_t cap)
{
    size_t n = 0;
    int too_long = 0;
    for (;;) {
        if (s->pos >= s->len) {
            if (net_stream_fill(s) <= 0)
                return -1;
        }
        unsigned char c = s->buf[s->pos++];
        if (c == '\n')
            break;
        if (c == '\r')
            continue;
        if (too_long)
            continue;
        if (n + 1 >= cap) {
            too_long = 1;
            continue;
        }
        out[n++] = (char)c;
    }
    out[n] = '\0';
    return too_long ? -2 : 0;
}

/* Write all bytes (plain or TLS). 0 = ok, -1 = error. */
static int net_stream_write_all(struct net_stream *s, const void *buf,
                                size_t n)
{
    const unsigned char *p = buf;
    while (n > 0) {
        int w;
        if (s->ssl)
            w = SSL_write(s->ssl, p, (int)n);
        else
            w = (int)send(s->fd, p, n, 0);
        if (w <= 0)
            return -1;
        p += (size_t)w;
        n -= (size_t)w;
    }
    return 0;
}

/* Body sink: fetch accumulates into memory (capped), download
 * streams to a file (hashing as it goes). A write returns -1 on
 * failure and sets net_detail. */
struct net_sink {
    int (*write)(void *ctx, const void *buf, size_t n);
    void *ctx;
};

struct net_mem_sink {
    char *buf;
    size_t len;
    size_t cap;
};

static int net_mem_write(void *ctx, const void *buf, size_t n)
{
    struct net_mem_sink *m = ctx;
    if (m->len + n > m->cap) {
        net_set_detail("response over 64 KB (use sevyn net download)");
        return -1;
    }
    memcpy(m->buf + m->len, buf, n);
    m->len += n;
    return 0;
}

struct net_file_sink {
    FILE *f;
    EVP_MD_CTX *md;
    unsigned long long bytes;
};

static int net_file_write(void *ctx, const void *buf, size_t n)
{
    struct net_file_sink *s = ctx;
    if (n > 0 && fwrite(buf, 1, n, s->f) != n) {
        net_set_detail("write failed: %s", strerror(errno));
        return -1;
    }
    if (EVP_DigestUpdate(s->md, buf, n) != 1) {
        net_set_detail("sha256 failed");
        return -1;
    }
    s->bytes += n;
    return 0;
}

static int net_body_length(struct net_stream *st, struct net_sink *sink,
                           unsigned long long remaining)
{
    unsigned char buf[8192];
    while (remaining > 0) {
        size_t want =
            remaining < sizeof(buf) ? (size_t)remaining : sizeof(buf);
        if (net_stream_read_exact(st, buf, want) != 0) {
            net_set_detail("response truncated");
            return -1;
        }
        if (sink->write(sink->ctx, buf, want) != 0)
            return -1;
        remaining -= want;
    }
    return 0;
}

static int net_body_eof(struct net_stream *st, struct net_sink *sink)
{
    for (;;) {
        int n = net_stream_fill(st);
        if (n < 0) {
            net_set_detail("response truncated");
            return -1;
        }
        if (n == 0)
            return 0;
        if (sink->write(sink->ctx, st->buf + st->pos, (size_t)n) != 0)
            return -1;
        st->pos += (size_t)n;
    }
}

static int net_body_chunked(struct net_stream *st, struct net_sink *sink)
{
    char line[256];
    for (;;) {
        if (net_stream_read_line(st, line, sizeof(line)) != 0) {
            net_set_detail("truncated chunked body");
            return -1;
        }
        char *semi = strchr(line, ';');
        if (semi)
            *semi = '\0';
        char *end = NULL;
        unsigned long chunk = strtoul(line, &end, 16);
        if (end == line) {
            net_set_detail("bad chunk size: %.64s", line);
            return -1;
        }
        if (chunk == 0) {
            /* Trailers until an empty line. */
            for (;;) {
                if (net_stream_read_line(st, line, sizeof(line)) != 0) {
                    net_set_detail("truncated chunked trailer");
                    return -1;
                }
                if (line[0] == '\0')
                    return 0;
            }
        }
        if (net_body_length(st, sink, (unsigned long long)chunk) != 0)
            return -1;
        /* Chunk terminator CRLF. */
        if (net_stream_read_line(st, line, sizeof(line)) != 0) {
            net_set_detail("truncated chunked body");
            return -1;
        }
    }
}

/* Case-insensitive header-name match ("Content-Length:" form). */
static int net_header_is(const char *line, const char *name)
{
    while (*name) {
        char a = *line++;
        char b = *name++;
        if (a >= 'A' && a <= 'Z')
            a = (char)(a + 32);
        if (b >= 'A' && b <= 'Z')
            b = (char)(b + 32);
        if (a != b)
            return 0;
    }
    return 1;
}

/* Does value contain "chunked" (case-insensitive)? */
static int net_value_has_chunked(const char *v)
{
    char lower[64];
    size_t i = 0;
    while (v[i] && i + 1 < sizeof(lower)) {
        char c = v[i];
        lower[i] = (c >= 'A' && c <= 'Z') ? (char)(c + 32) : c;
        i++;
    }
    lower[i] = '\0';
    return strstr(lower, "chunked") != NULL;
}

struct net_result {
    int status;
    char headers_json[8192];
};

/* One request/response exchange on an already-connected stream.
 * Returns 0 = body delivered to sink (res->status set),
 * 1 = redirect (next_url filled, res->status set, body unread —
 * the connection is closed after), -1 = failed (net_detail set).
 * A redirect without Location is a failure only when require_200
 * (download); fetch returns it as a bare status, the caller
 * decides — the old fetch contract. */
static int net_exchange(struct net_stream *st, const struct net_url *u,
                        const char *method, const char *req_headers,
                        const char *req_body, struct net_sink *sink,
                        int require_200, int want_headers_json,
                        char *next_url, size_t next_cap,
                        struct net_result *res)
{
    char hostport[264]; /* host(255) + ':' + port(7) + NUL */
    net_hostport(u, hostport, sizeof(hostport));
    char head[8192];
    int n = snprintf(
        head, sizeof(head),
        "%s %s HTTP/1.1\r\nHost: %s\r\n"
        "%s%s"
        "Content-Length: %zu\r\nConnection: close\r\n\r\n",
        method, u->path, hostport,
        req_headers[0] ? req_headers : "",
        req_headers[0] ? "\r\n" : "", strlen(req_body));
    if (n < 0 || (size_t)n >= sizeof(head)) {
        net_set_detail("request too long");
        return -1;
    }
    if (net_stream_write_all(st, head, (size_t)n) != 0 ||
        net_stream_write_all(st, req_body, strlen(req_body)) != 0) {
        net_set_detail("request failed: %s",
                       errno ? strerror(errno) : "connection closed");
        return -1;
    }
    /* 16 KiB: GitHub's Content-Security-Policy header on a 302 is
     * ~4.2 KiB, over a 4 KiB cap (the daemon's old failure). */
    char line[16384];
    int sr = net_stream_read_line(st, line, sizeof(line));
    if (sr == -2) {
        net_set_detail("HTTP response line too long");
        return -1;
    }
    if (sr != 0) {
        net_set_detail("no response from %s", u->host);
        return -1;
    }
    int status = 0;
    if (sscanf(line, "HTTP/%*d.%*d %d", &status) != 1 &&
        sscanf(line, "HTTP %d", &status) != 1) {
        net_set_detail("bad HTTP response: %.120s", line);
        return -1;
    }
    res->status = status;
    /* Headers. */
    long content_length = -1;
    int chunked = 0;
    char location[2048] = "";
    size_t header_bytes = 0;
    size_t hj = 0;
    if (want_headers_json)
        hj += (size_t)snprintf(res->headers_json + hj,
                               sizeof(res->headers_json) - hj, "{");
    int first_hdr = 1;
    for (;;) {
        int hr = net_stream_read_line(st, line, sizeof(line));
        if (hr == -1) {
            net_set_detail("truncated HTTP headers");
            return -1;
        }
        if (hr == -2) {
            /* Overlong header line. Only Content-Length,
             * Transfer-Encoding and Location matter here, so skip
             * it and keep parsing. Count a full buffer against
             * the total-headers cap so a flood of giant lines
             * still trips it. */
            header_bytes += sizeof(line);
            if (header_bytes > 65536) {
                net_set_detail("HTTP headers too large");
                return -1;
            }
            continue;
        }
        header_bytes += strlen(line) + 2;
        if (header_bytes > 65536) {
            net_set_detail("HTTP headers too large");
            return -1;
        }
        if (line[0] == '\0')
            break;
        char *colon = strchr(line, ':');
        if (!colon)
            continue;
        if (net_header_is(line, "Content-Length:")) {
            content_length = strtol(colon + 1, NULL, 10);
            if (content_length < 0)
                content_length = -1;
        } else if (net_header_is(line, "Transfer-Encoding:")) {
            if (net_value_has_chunked(colon + 1))
                chunked = 1;
        } else if (net_header_is(line, "Location:")) {
            const char *v = colon + 1;
            while (*v == ' ' || *v == '\t')
                v++;
            snprintf(location, sizeof(location), "%.2047s", v);
        }
        if (want_headers_json) {
            size_t nlen = (size_t)(colon - line);
            const char *v = colon + 1;
            while (*v == ' ' || *v == '\t')
                v++;
            size_t vlen = strlen(v);
            if (nlen < 128 && vlen < 1024 &&
                hj + 2048 < sizeof(res->headers_json)) {
                char name[128], val[1024], esc[2048];
                memcpy(name, line, nlen);
                name[nlen] = '\0';
                for (size_t i = 0; name[i]; i++)
                    if (name[i] >= 'A' && name[i] <= 'Z')
                        name[i] = (char)(name[i] + 32);
                memcpy(val, v, vlen);
                val[vlen] = '\0';
                json_escape_into(esc, sizeof(esc), val);
                hj += (size_t)snprintf(
                    res->headers_json + hj,
                    sizeof(res->headers_json) - hj, "%s\"%s\":\"%s\"",
                    first_hdr ? "" : ",", name, esc);
                first_hdr = 0;
            }
        }
    }
    if (want_headers_json)
        snprintf(res->headers_json + hj,
                 sizeof(res->headers_json) - hj, "}");
    if ((status == 301 || status == 302 || status == 303 ||
         status == 307 || status == 308) &&
        location[0]) {
        if (net_resolve_redirect(u, location, next_url, next_cap) != 0)
            return -1;
        return 1;
    }
    if ((status == 301 || status == 302 || status == 303 ||
         status == 307 || status == 308) &&
        require_200) {
        net_set_detail("redirect without Location (HTTP %d)", status);
        return -1;
    }
    if (require_200 && status != 200) {
        net_set_detail("HTTP %d", status);
        return -1;
    }
    if (chunked)
        return net_body_chunked(st, sink);
    if (content_length >= 0)
        return net_body_length(st, sink,
                               (unsigned long long)content_length);
    return net_body_eof(st, sink);
}

/* Resolve a Location value against the fetched URL (absolute URL,
 * absolute path, or relative path). */
static int net_resolve_redirect(const struct net_url *u, const char *loc,
                                char *out, size_t cap)
{
    if (strncmp(loc, "http://", 7) == 0 ||
        strncmp(loc, "https://", 8) == 0) {
        if (snprintf(out, cap, "%s", loc) >= (int)cap) {
            net_set_detail("redirect URL too long");
            return -1;
        }
        return 0;
    }
    char origin[512];
    net_origin(u, origin, sizeof(origin));
    if (loc[0] == '/') {
        if (snprintf(out, cap, "%s%s", origin, loc) >= (int)cap) {
            net_set_detail("redirect URL too long");
            return -1;
        }
        return 0;
    }
    /* Relative to the current path's directory. */
    const char *last_slash = strrchr(u->path, '/');
    size_t dir_len = last_slash ? (size_t)(last_slash - u->path) + 1 : 1;
    if (snprintf(out, cap, "%s%.*s%s", origin, (int)dir_len, u->path,
                 loc) >= (int)cap) {
        net_set_detail("redirect URL too long");
        return -1;
    }
    return 0;
}

/* One HTTP(S) request with redirect following (<= NET_MAX_REDIRECTS).
 * Returns 0 with res filled (and the body delivered to sink), -1 on
 * failure (net_detail set). */
static int net_do_request(const char *method, const char *url,
                          const char *req_headers, const char *req_body,
                          struct net_sink *sink, int require_200,
                          int want_headers_json, struct net_result *res)
{
    char cur[4096];
    if (snprintf(cur, sizeof(cur), "%s", url) >= (int)sizeof(cur)) {
        net_set_detail("URL too long: %.200s", url);
        return -1;
    }
    const char *cur_method = method;
    const char *cur_body = req_body;
    res->status = 0;
    for (int hop = 0; hop <= NET_MAX_REDIRECTS; hop++) {
        struct net_url u;
        if (net_parse_url(cur, &u) != 0)
            return -1;
        int fd = net_connect_with_timeout(u.host, u.port, NET_TIMEOUT_S);
        if (fd < 0)
            return -1;
        SSL_CTX *ctx = NULL;
        SSL *ssl = NULL;
        if (u.tls) {
            ssl = net_tls_wrap(fd, &u, &ctx);
            if (!ssl) {
                close(fd);
                return -1;
            }
        }
        struct net_stream st = { .fd = fd, .ssl = ssl, .len = 0,
                                 .pos = 0 };
        char next[4096] = "";
        int rc = net_exchange(&st, &u, cur_method, req_headers, cur_body,
                              sink, require_200, want_headers_json, next,
                              sizeof(next), res);
        int status = res->status;
        if (ssl) {
            SSL_free(ssl);
            SSL_CTX_free(ctx);
        }
        close(fd);
        if (rc == 0)
            return 0;
        if (rc == 1) {
            /* Refuse an https->http downgrade, fail-closed. */
            struct net_url nu;
            if (net_parse_url(next, &nu) != 0)
                return -1;
            if (u.tls && !nu.tls) {
                net_set_detail(
                    "refusing https-to-http redirect to %.200s", next);
                return -1;
            }
            if (status == 301 || status == 302 || status == 303) {
                cur_method = "GET";
                cur_body = "";
            }
            if (snprintf(cur, sizeof(cur), "%s", next) >=
                (int)sizeof(cur)) {
                net_set_detail("redirect URL too long");
                return -1;
            }
            continue;
        }
        return -1;
    }
    net_set_detail("too many redirects (over %d)", NET_MAX_REDIRECTS);
    return -1;
}

/* Shared argv parsing for the net fetch/download verbs.
 *   sevyn net <verb> --method <m> <url> [--header <N:V>]...
 *     [--data <body>] [--out <path>]
 * The host exec bridge splits the command line on whitespace with
 * no quoting, so callers percent-encode header values and the body
 * (encodeURIComponent) before passing them; this decodes %XX
 * sequences in --header values and --data. A plain body with no
 * %XX sequences passes through unchanged, so the verbs stay usable
 * by hand. --method defaults to GET for download (fetch requires
 * it, as before); --out is required only for download. Returns 0
 * or 1 (usage error already printed). */
struct net_args {
    const char *method;
    const char *url;
    const char *out;
    char headers[4096];
    char body_dec[65536];
    const char *body;
};

static int net_parse_args(int argc, char **argv, const char *verb,
                          int need_out, int require_method,
                          struct net_args *a)
{
    a->method = NULL;
    a->url = NULL;
    a->out = NULL;
    a->headers[0] = '\0';
    a->body = "";
    const char *data = NULL;
    size_t hlen = 0;
    for (int i = 3; i < argc; i++) {
        if (strcmp(argv[i], "--method") == 0 && i + 1 < argc) {
            a->method = argv[++i];
        } else if (strcmp(argv[i], "--header") == 0 && i + 1 < argc) {
            const char *hv = argv[++i];
            /* "Name:encoded-value" — decode the value after the colon. */
            const char *colon = strchr(hv, ':');
            if (!colon) {
                fprintf(stderr, "error: net %s: bad --header %s\n", verb,
                        hv);
                return 1;
            }
            char dec[1024];
            percent_decode(dec, sizeof(dec), colon + 1);
            size_t nlen = (size_t)(colon - hv);
            if (nlen >= 128 ||
                hlen + nlen + strlen(dec) + 4 >= sizeof(a->headers)) {
                fprintf(stderr, "error: net %s: header too long\n", verb);
                return 1;
            }
            if (hlen > 0) {
                /* CRLF, not bare LF: Node's HTTP parser 400s a
                 * request whose headers are LF-separated. */
                a->headers[hlen++] = '\r';
                a->headers[hlen++] = '\n';
            }
            memcpy(a->headers + hlen, hv, nlen);
            hlen += nlen;
            a->headers[hlen++] = ':';
            a->headers[hlen++] = ' ';
            strcpy(a->headers + hlen, dec);
            hlen += strlen(dec);
            a->headers[hlen] = '\0';
        } else if (strcmp(argv[i], "--data") == 0 && i + 1 < argc) {
            data = argv[++i];
        } else if (strcmp(argv[i], "--out") == 0 && i + 1 < argc) {
            if (!need_out)
                return usage();
            a->out = argv[++i];
        } else if (argv[i][0] != '-' && !a->url) {
            a->url = argv[i];
        } else {
            return usage();
        }
    }
    if (!a->url || (need_out && !a->out) ||
        (require_method && !a->method)) {
        fprintf(stderr,
                "error: usage: sevyn net %s --method <m> <url> "
                "[--header <Name:value>]... [--data <body>]%s\n",
                verb, need_out ? " --out <path>" : "");
        return 1;
    }
    if (!a->method)
        a->method = "GET";
    if (data) {
        percent_decode(a->body_dec, sizeof(a->body_dec), data);
        a->body = a->body_dec;
    }
    return 0;
}


static int cmd_net_fetch(int argc, char **argv)
{
    /* sevyn net fetch --method <m> <url> [--header <Name:value>]...
     *   [--data <body>]
     * See net_parse_args for the argv contract. The reply shape is
     * unchanged: "<status>\n<headers-json>\n<body>", exit 0 on any
     * HTTP response (even 4xx/5xx — the caller decides), exit 1 on
     * transport errors. */
    struct net_args a;
    if (net_parse_args(argc, argv, "fetch", 0, 1, &a) != 0)
        return 1;
    /* 64 KB body cap, matching the exec bridge. A body over the cap
     * fails loudly instead of truncating silently into a
     * half-parsed JSON (see the transport header comment). */
    static char body_buf[NET_FETCH_CAP + 1];
    struct net_mem_sink mem = { .buf = body_buf, .len = 0,
                                .cap = NET_FETCH_CAP };
    struct net_sink sink = { .write = net_mem_write, .ctx = &mem };
    struct net_result res;
    res.headers_json[0] = '\0';
    if (net_do_request(a.method, a.url, a.headers, a.body, &sink, 0, 1,
                       &res) != 0) {
        fprintf(stderr, "error: net fetch: %s\n", net_detail);
        return 1;
    }
    body_buf[mem.len] = '\0';
    printf("%d\n%s\n%s", res.status, res.headers_json, body_buf);
    return 0;
}

/* `sevyn net download --method GET <url> --out <path>` streams a
 * response body to a file instead of stdout: a binary bundle can
 * never pass through the 64 KB exec bridge. The file is written to
 * a temp name in the same directory and renamed into place only
 * on success; a failed fetch unlinks the partial. stdout carries
 * only a small receipt ("ok bytes=<n> sha256=<hex> path=<path>"),
 * exit 0; on failure exit 1 with the full reason on stderr.
 * Verification stays with its owners: TLS in this verb (CA +
 * hostname, fail-closed), the artifact with the existing
 * `sevyn app verify` -> loader check before install. The sha256
 * in the receipt is diagnostic (lets a caller compare against a
 * catalog hash), not the trust anchor. */
static int cmd_net_download(int argc, char **argv)
{
    struct net_args a;
    if (net_parse_args(argc, argv, "download", 1, 0, &a) != 0)
        return 1;
    /* Parent directory: create it when missing (the Store's
     * /data/store-downloads may not exist on first use). */
    char out_copy[4096];
    if (snprintf(out_copy, sizeof(out_copy), "%s", a.out) >=
        (int)sizeof(out_copy)) {
        fprintf(stderr, "error: net download: path too long\n");
        return 1;
    }
    char *slash = strrchr(out_copy, '/');
    if (slash && slash != out_copy) {
        *slash = '\0';
        if (ai_mkdir_p(out_copy) != 0) {
            fprintf(stderr,
                    "error: net download: cannot create %s: %s\n",
                    out_copy, strerror(errno));
            return 1;
        }
    }
    char tmp_path[4096];
    if (snprintf(tmp_path, sizeof(tmp_path), "%s.tmp-%d", a.out,
                 (int)getpid()) >= (int)sizeof(tmp_path)) {
        fprintf(stderr, "error: net download: path too long\n");
        return 1;
    }
    FILE *f = fopen(tmp_path, "wb");
    if (!f) {
        fprintf(stderr, "error: net download: cannot write %s: %s\n",
                tmp_path, strerror(errno));
        return 1;
    }
    EVP_MD_CTX *md = EVP_MD_CTX_new();
    if (!md) {
        fclose(f);
        unlink(tmp_path);
        fprintf(stderr, "error: net download: sha256 setup failed\n");
        return 1;
    }
    if (EVP_DigestInit_ex(md, EVP_sha256(), NULL) != 1) {
        EVP_MD_CTX_free(md);
        fclose(f);
        unlink(tmp_path);
        fprintf(stderr, "error: net download: sha256 setup failed\n");
        return 1;
    }
    struct net_file_sink fsink = { .f = f, .md = md, .bytes = 0 };
    struct net_sink sink = { .write = net_file_write, .ctx = &fsink };
    struct net_result res;
    int rc = net_do_request(a.method, a.url, a.headers, a.body, &sink,
                            1, 0, &res);
    unsigned char digest[32];
    unsigned int digest_len = 0;
    if (rc == 0 &&
        EVP_DigestFinal_ex(md, digest, &digest_len) != 1)
        rc = -1;
    EVP_MD_CTX_free(md);
    if (fclose(f) != 0)
        rc = -1;
    if (rc != 0) {
        unlink(tmp_path);
        fprintf(stderr, "error: net download: %s\n", net_detail);
        return 1;
    }
    if (rename(tmp_path, a.out) != 0) {
        unlink(tmp_path);
        fprintf(stderr, "error: net download: cannot rename %s: %s\n",
                tmp_path, strerror(errno));
        return 1;
    }
    char hex[65];
    ai_relay_hex(digest, digest_len, hex);
    printf("ok bytes=%llu sha256=%s path=%s\n", fsink.bytes, hex, a.out);
    /* Store downloads: when a download lands in the Store's
     * directory, tell the overlay via `store.downloadComplete` so
     * it can post the "ready to play" banner. Only this directory
     * — never any other download target. Best-effort: a failed SET
     * must not fail a download that already succeeded. The value
     * is the app id (the basename without the .sevyn suffix). */
    const char *store_dir = "/data/store-downloads/";
    size_t store_len = strlen(store_dir);
    if (strncmp(a.out, store_dir, store_len) == 0) {
        const char *base = a.out + store_len;
        size_t blen = strlen(base);
        if (blen > 6 && strcmp(base + blen - 6, ".sevyn") == 0 &&
            strchr(base, '/') == NULL) {
            char app_id[256];
            if (blen - 6 < sizeof(app_id)) {
                memcpy(app_id, base, blen - 6);
                app_id[blen - 6] = '\0';
                statusd_set_key("store.downloadComplete", app_id);
            }
        }
    }
    return 0;
}

static int cmd_net_dns(const char *host)
{
    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    struct addrinfo *res = NULL;
    int rc = getaddrinfo(host, NULL, &hints, &res);
    if (rc != 0 || !res) {
        fprintf(stderr, "error: cannot resolve %s: %s\n", host,
                gai_strerror(rc));
        return 1;
    }
    char ip[INET_ADDRSTRLEN];
    struct sockaddr_in *sin = (struct sockaddr_in *)res->ai_addr;
    inet_ntop(AF_INET, &sin->sin_addr, ip, sizeof(ip));
    printf("%s %s\n", host, ip);
    freeaddrinfo(res);
    return 0;
}

/* Defined with the wifi DHCP watcher below (after the DHCP lease
 * round it drives): init's boot `net announce` is what starts it. */
static void wifi_dhcp_watcher_ensure(void);

/* Read the link state and announce it to statusd (wifi on/off).
 * Init calls this once the interface is up; the value is what the
 * shell tray shows. */
static int net_announce_link(void)
{
    char name[IFNAMSIZ] = "";
    char addr[INET_ADDRSTRLEN] = "";
    int up = first_up_iface(name, sizeof(name), addr, sizeof(addr));
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: cannot reach the status daemon\n");
        return 1;
    }
    char cmd[64];
    snprintf(cmd, sizeof(cmd), "SET wifi %s", up ? "on" : "off");
    if (send_line(fd, cmd) != 0) {
        fprintf(stderr, "error: cannot talk to the status daemon\n");
        close(fd);
        return 1;
    }
    close(fd);
    printf("wifi: %s\n", up ? "on" : "off");
    return 0;
}

static int cmd_net_announce(void)
{
    /* Boot auto-connect DHCP (2026-12-17, Jamaica on the GF65):
     * init calls `net announce` once at boot, before the saved
     * network has associated — that call is the watcher's start
     * signal. The watcher then DHCPs whenever association lands
     * with no address, which the boot pass (DHCP before
     * association) and the wired-only link monitor never did:
     * Jamaica auto-connected with address (none) until a manual
     * disconnect/reconnect forced the connect path's DHCP. */
    wifi_dhcp_watcher_ensure();
    return net_announce_link();
}

/* ------------------------------------------------------------------ */
/* net wifi (M9) — wireless scan / connect via wpa_supplicant.        */
/*                                                                      */
/* The Settings wifi section drives these verbs. Credentials live     */
/* only in /data/wifi/wpa_supplicant.conf (0600, root-only, on the    */
/* data partition — never in the repo, never logged). The PSK travels  */
/* to wpa_cli as an argv element (visible in ps for the milliseconds  */
/* that call runs — the same exposure every wpa_cli-based tool has;    */
/* the CLI never echoes it). QEMU has no wlan device, so scan/status  */
/* there print the clean no-hardware state and exit 1.                  */

#define WIFI_CONF_PATH "/data/wifi/wpa_supplicant.conf"
#define WIFI_CTRL_DIR "/run/wpa_supplicant"
#define WIFI_LOG_PATH "/data/wifi/wpa_supplicant.log"
#define WIFI_SCAN_MAX 32

/* WiFi paths, with test-hook env overrides (the SEVYN_SYS_CLASS_NET
 * pattern from first_up_iface): unset in the image, where the
 * defaults below apply. The harness drives the real `sevyn net wifi`
 * verbs against a mock wpa_cli in a user namespace by pointing these
 * at a fake tree — see v2/update/test-wifi.py. */
static const char *wifi_conf_path(void)
{
    return env_or("SEVYN_WIFI_CONF", WIFI_CONF_PATH);
}
static const char *wifi_ctrl_dir(void)
{
    return env_or("SEVYN_WIFI_CTRL_DIR", WIFI_CTRL_DIR);
}
static const char *wifi_log_path(void)
{
    return env_or("SEVYN_WIFI_LOG", WIFI_LOG_PATH);
}
static const char *wpa_cli_path(void)
{
    return env_or("SEVYN_WPA_CLI", "/usr/sbin/wpa_cli");
}
static const char *wpa_supplicant_path(void)
{
    return env_or("SEVYN_WPA_SUPPLICANT", "/usr/sbin/wpa_supplicant");
}
static const char *iw_path(void)
{
    return env_or("SEVYN_IW", "/usr/sbin/iw");
}

/* Run argv (NULL-terminated, no shell) and capture stdout. Returns
 * the exit code, or -1 when the spawn failed; *out gets a malloc'd
 * NUL-terminated stdout ("" when nothing was printed). Capped at
 * 64 KiB — wpa_cli output is small.
 *
 * timeout_ms > 0 bounds the whole call: poll the pipe and the
 * child, SIGKILL on expiry, return 124 (the timeout(1) code).
 * Jamaica ladder hang, 2026-12-16: run_capture had NO timeout, so
 * one wedged wpa_cli control call inside rung 2 ate the host's
 * whole 90 s exec deadline; the host SIGKILLed the CLI before
 * rung 3 or any final error printed, and the UI showed the
 * step-2 retry note as if the attempt were still running. A
 * wedged call must fail its rung, not the attempt. */
static int run_capture_timed(char *const argv[], char **out,
                             int timeout_ms, int quiet)
{
    *out = calloc(1, 1);
    if (!*out)
        return -1;
    int pipefd[2];
    if (pipe(pipefd) != 0)
        return -1;
    pid_t pid = fork();
    if (pid < 0) {
        close(pipefd[0]);
        close(pipefd[1]);
        return -1;
    }
    if (pid == 0) {
        close(pipefd[0]);
        dup2(pipefd[1], STDOUT_FILENO);
        if (quiet) {
            int dn = open("/dev/null", O_WRONLY);
            if (dn >= 0)
                dup2(dn, STDERR_FILENO);
        }
        /* stderr otherwise goes to the console (wpa_cli errors
         * are one-liners the user should see); stdout is the
         * captured channel. */
        close(pipefd[1]);
        execvp(argv[0], argv);
        _exit(127);
    }
    close(pipefd[1]);
    size_t cap = 65536, len = 0;
    char *buf = malloc(cap);
    if (!buf) {
        close(pipefd[0]);
        kill(pid, SIGKILL);
        while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {
        }
        return -1;
    }
    int flags = fcntl(pipefd[0], F_GETFL, 0);
    if (flags >= 0)
        fcntl(pipefd[0], F_SETFL, flags | O_NONBLOCK);
    struct timespec deadline = {0, 0};
    if (timeout_ms > 0) {
        clock_gettime(CLOCK_MONOTONIC, &deadline);
        deadline.tv_sec += timeout_ms / 1000;
        deadline.tv_nsec += (long)(timeout_ms % 1000) * 1000000L;
        if (deadline.tv_nsec >= 1000000000L) {
            deadline.tv_sec++;
            deadline.tv_nsec -= 1000000000L;
        }
    }
    int status = 0, exited = 0, eof = 0, timed_out = 0;
    while (!eof || !exited) {
        if (timeout_ms > 0 && !exited) {
            struct timespec now;
            clock_gettime(CLOCK_MONOTONIC, &now);
            if (now.tv_sec > deadline.tv_sec ||
                (now.tv_sec == deadline.tv_sec &&
                 now.tv_nsec >= deadline.tv_nsec)) {
                timed_out = 1;
                kill(pid, SIGKILL);
                while (waitpid(pid, &status, 0) < 0 &&
                       errno == EINTR) {
                }
                exited = 1;
                break;
            }
        }
        struct pollfd pfd = {pipefd[0], POLLIN, 0};
        int pr = eof ? 0 : poll(&pfd, 1, 50);
        if (pr > 0 && (pfd.revents & (POLLIN | POLLHUP | POLLERR))) {
            for (;;) {
                if (len + 4096 >= cap) {
                    eof = 1;
                    break;
                }
                ssize_t n = read(pipefd[0], buf + len, 4096);
                if (n > 0) {
                    len += (size_t)n;
                    continue;
                }
                if (n == 0)
                    eof = 1;
                break; /* EAGAIN: wait for more / child exit */
            }
        } else if (pr == 0 && eof) {
            /* Pipe drained but child still running (it closed
             * stdout): fall through to the waitpid poll. */
        }
        if (!exited) {
            pid_t w = waitpid(pid, &status, WNOHANG);
            if (w == pid)
                exited = 1;
            else if (w < 0 && errno != EINTR)
                exited = 1;
        }
        if (exited && !eof) {
            /* Child gone: one last drain, then EOF either way —
             * a grandchild holding the pipe must not hang us. */
            for (;;) {
                if (len + 4096 >= cap)
                    break;
                ssize_t n = read(pipefd[0], buf + len, 4096);
                if (n > 0) {
                    len += (size_t)n;
                    continue;
                }
                break;
            }
            eof = 1;
        }
    }
    close(pipefd[0]);
    buf[len] = '\0';
    free(*out);
    *out = buf;
    if (timed_out)
        return 124;
    if (WIFEXITED(status))
        return WEXITSTATUS(status);
    return -1;
}

static int run_capture(char *const argv[], char **out)
{
    return run_capture_timed(argv, out, 0, 0);
}

/* Like run_capture, but the child's stderr goes to /dev/null:
 * for probes where "not found" is an expected answer (mtools
 * looking for a bootloader file that simply isn't there). */
static int run_capture_quiet(char *const argv[], char **out)
{
    return run_capture_timed(argv, out, 0, 1);
}

/* First wireless interface (wlan* / wlp*) in /sys/class/net, or 0. */
static int wifi_iface(char *name, size_t cap)
{
    DIR *d = opendir(env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"));
    if (!d)
        return 0;
    struct dirent *e;
    int found = 0;
    while ((e = readdir(d)) != NULL) {
        if (strncmp(e->d_name, "wlan", 4) == 0 ||
            strncmp(e->d_name, "wlp", 3) == 0) {
            /* Interface names are at most IFNAMSIZ-1 chars; a
             * truncation here means a bogus entry — skip it. */
            if (snprintf(name, cap, "%s", e->d_name) >= (int)cap)
                continue;
            found = 1;
            break;
        }
    }
    closedir(d);
    return found;
}

/* Escape a value for wpa_cli's quoted-string syntax: \ and " only. */
static void wifi_escape(const char *in, char *out, size_t cap)
{
    size_t o = 0;
    for (size_t i = 0; in[i] && o + 2 < cap; i++) {
        if (in[i] == '\\' || in[i] == '"')
            out[o++] = '\\';
        out[o++] = in[i];
    }
    out[o] = '\0';
}

/* `wpa_cli -p /run/wpa_supplicant -i <iface> <args...>` with stdout
 * captured. args is a NULL-terminated list of at most 5 extra
 * arguments.
 * GF65 wifi fix: absolute path — the daemon runs under init's PATH,
 * which has no /usr/sbin, so a bare name fails ENOENT in execvp.
 * GF65 wifi fix 2: `-p /run/wpa_supplicant` — wpa_cli's compiled-in
 * default ctrl path is /var/run/wpa_supplicant, but the daemon
 * creates its socket at /run/wpa_supplicant (ctrl_interface in
 * /data/wifi/wpa_supplicant.conf) and /var/run does not exist in
 * the image, so every wpa_cli call failed to connect (ENOENT) even
 * though the daemon was healthy. Point at the real socket.
 * Paths come from the env overrides above (test hooks). */
static int wpa_cli(const char *iface, char **out, const char **args)
{
    char *argv[11];
    argv[0] = (char *)wpa_cli_path();
    argv[1] = "-p";
    argv[2] = (char *)wifi_ctrl_dir();
    argv[3] = "-i";
    argv[4] = (char *)iface;
    int n = 5;
    for (int i = 0; args[i] && n < 10; i++)
        argv[n++] = (char *)args[i];
    argv[n] = NULL;
    /* Every control call is bounded (~5 s): a wedged supplicant
     * ctrl socket must fail the rung/step that issued the call,
     * not eat the whole connect attempt (Jamaica ladder hang,
     * 2026-12-16). SEVYN_WPA_CLI_TIMEOUT_MS is a test hook. */
    int timeout_ms = 5000;
    const char *tmo = getenv("SEVYN_WPA_CLI_TIMEOUT_MS");
    if (tmo && atoi(tmo) > 0) {
        timeout_ms = atoi(tmo);
        if (timeout_ms < 100)
            timeout_ms = 100;
        if (timeout_ms > 30000)
            timeout_ms = 30000;
    }
    int rc = run_capture_timed(argv, out, timeout_ms, 0);
    if (rc == 124) {
        if (timeout_ms % 1000 == 0)
            fprintf(stderr,
                    "error: wpa_cli %s timed out after %ds — "
                    "supplicant control call wedged\n",
                    args[0] ? args[0] : "?", timeout_ms / 1000);
        else
            fprintf(stderr,
                    "error: wpa_cli %s timed out after %dms — "
                    "supplicant control call wedged\n",
                    args[0] ? args[0] : "?", timeout_ms);
    }
    return rc;
}

/* `wpa_cli` for a mutating command (set_network, enable_network,
 * select_network, save_config, remove_network, disconnect, scan,
 * terminate): success is exit 0 AND a reply starting with "OK".
 *
 * wpa_cli's exit code alone cannot be trusted — wpa_supplicant 2.10
 * returns 0 whenever the ctrl request succeeds, even when the
 * supplicant replies FAIL (the FAIL -> -1 mapping lives only in the
 * specialized STA/P2P/BSS helpers, not the generic command path that
 * set_network etc. use). Checking only the exit code let a failed
 * set_network pass silently and the connect flow report only the
 * generic "association timed out" 30 s later. Returns 0 on OK, 1
 * otherwise, and prints "<what>: <reply>" on failure so the UI can
 * show which step failed. */
static int wpa_cli_ok(const char *iface, const char *what,
                      const char **args)
{
    char *out = NULL;
    int rc = wpa_cli(iface, &out, args);
    int ok = rc == 0 && out && strncmp(out, "OK", 2) == 0;
    if (!ok && rc != 124) /* timeout already named by wpa_cli */
        fprintf(stderr, "error: %s failed: %s\n", what,
                out && out[0] ? out : "no reply");
    free(out);
    /* 2 = wedged control call (timeout): the ladder treats it
     * as a failed rung and moves on instead of aborting. */
    return ok ? 0 : rc == 124 ? 2 : 1;
}

/* Ensure /data/wifi/wpa_supplicant.conf carries `country=US`.
 * v1's config set it; the v2 rewrite dropped it, and without a
 * regulatory domain the kernel may refuse to TRANSMIT on 5 GHz
 * channels — scan (receive-only) sees the AP while association
 * fails. A fresh file gets all three lines; an existing file
 * without a country= line gets the line appended (an explicit
 * country= setting is left alone). The running supplicant reads
 * the file at (re)start; the M9 init does the same ensure at boot
 * before starting it. */
static void wifi_ensure_country(void)
{
    const char *path = wifi_conf_path();
    /* mkdir the config's parent (the default /data/wifi; the test
     * hook points the conf at a fake tree, whose parent is made the
     * same way) and the ctrl dir. */
    char conf_parent[512];
    snprintf(conf_parent, sizeof(conf_parent), "%s", path);
    char *slash = strrchr(conf_parent, '/');
    if (slash)
        *slash = '\0';
    if (conf_parent[0])
        mkdir(conf_parent, 0755);
    mkdir(wifi_ctrl_dir(), 0755);
    /* Does the file already carry a country= line? */
    int has_country = 0;
    long size = 0;
    FILE *f = fopen(path, "r");
    if (f) {
        char line[256];
        while (fgets(line, sizeof(line), f)) {
            if (strncmp(line, "country=", 8) == 0) {
                has_country = 1;
                break;
            }
        }
        if (!has_country) {
            fseek(f, 0, SEEK_END);
            size = ftell(f);
        }
        fclose(f);
    }
    if (has_country)
        return;
    f = fopen(path, "a");
    if (!f)
        return;
    if (size == 0)
        fprintf(f, "ctrl_interface=%s\nupdate_config=1\ncountry=US\n",
                wifi_ctrl_dir());
    else
        fprintf(f, "country=US\n");
    fclose(f);
    chmod(path, 0600);
}

/* Make sure wpa_supplicant is running for this interface: start the
 * daemon when a ping fails. The config is ensured first (see
 * wifi_ensure_country) so an existing install's file is repaired
 * even while the daemon is alive. Returns 0 when a ping answers,
 * 1 otherwise. */
static int wifi_ensure_supplicant(const char *iface)
{
    wifi_ensure_country();
    char *out = NULL;
    if (wpa_cli(iface, &out, (const char *[]){"ping", NULL}) == 0 &&
        out && strncmp(out, "PONG", 4) == 0) {
        free(out);
        return 0;
    }
    free(out);
    out = NULL;
    /* GF65 wifi fix: absolute path (see wpa_cli above) — init's
     * PATH has no /usr/sbin. */
    /* Debug logging (Jamaica diagnosis): the supplicant's own
     * log is the only thing that distinguishes "no PSK stored"
     * from "no suitable BSS" from "driver never sent the
     * frame", and the daemon used to discard its stderr, so
     * every failure was a black box. Run it with -dd -f <log>
     * -t (timestamps; no -K, so keys and passwords are never
     * written to the log) and truncate the log on each fresh
     * start so one boot's worth is bounded. The file lives on
     * the data partition next to the conf (0600, root-only)
     * and survives reboots; `sevyn net wifi log` prints it.
     * If the log cannot be opened, warn and start without
     * logging rather than breaking wifi. */
    int log_ok = 0;
    {
        FILE *lf = fopen(wifi_log_path(), "w");
        if (lf) {
            fclose(lf);
            log_ok = chmod(wifi_log_path(), 0600) == 0;
        }
    }
    if (!log_ok)
        fprintf(stderr, "warning: cannot open %s for supplicant logging — continuing without it\n",
                wifi_log_path());
    char *sargv[16];
    int n = 0;
    sargv[n++] = (char *)wpa_supplicant_path();
    sargv[n++] = "-B";
    sargv[n++] = "-i";
    sargv[n++] = (char *)iface;
    sargv[n++] = "-c";
    sargv[n++] = (char *)wifi_conf_path();
    sargv[n++] = "-Dnl80211";
    if (log_ok) {
        sargv[n++] = "-dd";
        sargv[n++] = "-f";
        sargv[n++] = (char *)wifi_log_path();
        sargv[n++] = "-t";
    }
    sargv[n] = NULL;
    char *discard = NULL;
    if (run_capture(sargv, &discard) != 0) {
        free(discard);
        fprintf(stderr, "error: cannot start wpa_supplicant\n");
        return 1;
    }
    free(discard);
    for (int i = 0; i < 10; i++) {
        sleep(1);
        if (wpa_cli(iface, &out, (const char *[]){"ping", NULL}) == 0 &&
            out && strncmp(out, "PONG", 4) == 0) {
            free(out);
            return 0;
        }
        free(out);
        out = NULL;
    }
    fprintf(stderr, "error: wpa_supplicant did not answer\n");
    return 1;
}

/* One scan hit, for the sort. */
struct wifi_hit {
    char ssid[64];
    int signal;
    int secured;
    char akm[16];
};

/* The AKM a scan's flags string implies: "wpa2" (WPA/WPA2-PSK),
 * "wpa3" (SAE only), "transitional" (PSK + SAE), "wep", "open".
 * The flags are the supplicant's scan_results field, e.g.
 * "[WPA2-PSK-CCMP][ESS]", "[RSN-SAE-CCMP][ESS]",
 * "[WPA2-PSK-CCMP][WPA3-SAE-CCMP][ESS]". */
static void wifi_flags_akm(const char *flags, char *akm, size_t cap)
{
    /* PSK is the marker — not "WPA"/"RSN" (the RSN family string
     * also appears in RSN-SAE-CCMP, which is WPA3-only, not PSK). */
    int psk = strstr(flags, "PSK") != NULL;
    int sae = strstr(flags, "SAE") != NULL;
    const char *v;
    if (sae && psk)
        v = "transitional";
    else if (sae)
        v = "wpa3";
    else if (psk)
        v = "wpa2";
    else if (strstr(flags, "WEP") != NULL)
        v = "wep";
    else
        v = "open";
    snprintf(akm, cap, "%s", v);
}

/* The group_mgmt (PMF/IGTK) ciphers to offer, capped to what the
 * driver actually claims to support.
 *
 * Jamaica, 2026-12-15: the profile offered every BIP variant
 * (AES-128-CMAC BIP-GMAC-128 BIP-GMAC-256 BIP-CMAC-256), the
 * handshake reached Message 3, then stalled installing the group
 * key — offering a 256-bit BIP cipher the driver/firmware cannot
 * install turns a negotiable association into an M3 stall.
 * wpa_cli get_capability has no group_mgmt feature, so the driver
 * list comes from `iw phy <phy> info` ("Supported Ciphers:",
 * iw is staged in the image); BIP-CMAC-128 there is
 * AES-128-CMAC in supplicant spelling. Hardware that claims the
 * 256-bit variants keeps them (a pure-WPA3 AP indicating
 * BIP-GMAC-256 must stay joinable); when iw or the phy name is
 * unavailable, or no BIP cipher is listed, fall back to the
 * 128-bit pair every PMF AP must accept — never offer a cipher
 * on spec. */
static void wifi_group_mgmt_ciphers(const char *iface, char *out,
                                    size_t cap)
{
    snprintf(out, cap, "AES-128-CMAC BIP-GMAC-128");
    char phy_path[512];
    if (snprintf(phy_path, sizeof(phy_path), "%s/%s/phy80211/name",
                 env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"),
                 iface) >= (int)sizeof(phy_path))
        return;
    FILE *f = fopen(phy_path, "r");
    if (!f)
        return;
    char phy[64] = "";
    if (!fgets(phy, sizeof(phy), f)) {
        fclose(f);
        return;
    }
    fclose(f);
    phy[strcspn(phy, " \t\r\n")] = '\0';
    if (!phy[0])
        return;
    char *info = NULL;
    char *argv[] = {(char *)iw_path(), "phy", phy, "info", NULL};
    if (run_capture_quiet(argv, &info) != 0 || !info) {
        free(info);
        return;
    }
    /* Canonical supplicant order, with the iw spelling beside it. */
    static const struct {
        const char *supplicant;
        const char *iw;
    } bip[] = {
        {"AES-128-CMAC", "BIP-CMAC-128"},
        {"BIP-GMAC-128", "BIP-GMAC-128"},
        {"BIP-GMAC-256", "BIP-GMAC-256"},
        {"BIP-CMAC-256", "BIP-CMAC-256"},
    };
    int supported[4] = {0, 0, 0, 0};
    int in_ciphers = 0;
    char *save = NULL;
    for (char *line = strtok_r(info, "\n", &save); line;
         line = strtok_r(NULL, "\n", &save)) {
        if (strstr(line, "Supported Ciphers:")) {
            in_ciphers = 1;
            continue;
        }
        if (!in_ciphers)
            continue;
        char *star = strchr(line, '*');
        if (!star)
            break; /* next section heading ends the cipher list */
        char token[64] = "";
        if (sscanf(star + 1, "%63s", token) != 1)
            continue;
        for (size_t i = 0; i < sizeof(bip) / sizeof(bip[0]); i++)
            if (strcmp(token, bip[i].iw) == 0 ||
                strcmp(token, bip[i].supplicant) == 0)
                supported[i] = 1;
    }
    free(info);
    if (!supported[0] && !supported[1] && !supported[2] &&
        !supported[3])
        return; /* no BIP claimed: keep the 128-bit fallback */
    size_t len = 0;
    out[0] = '\0';
    for (size_t i = 0; i < sizeof(bip) / sizeof(bip[0]); i++) {
        if (!supported[i])
            continue;
        int n = snprintf(out + len, cap - len, "%s%s",
                         len ? " " : "", bip[i].supplicant);
        if (n < 0 || (size_t)n >= cap - len) {
            snprintf(out, cap, "AES-128-CMAC BIP-GMAC-128");
            return;
        }
        len += (size_t)n;
    }
}

/* The AKM for one SSID, from a fresh scan (the connect path's
 * authority — it does not trust the UI's possibly-stale scan).
 * Returns 1 and fills akm when the SSID is in range, 0 otherwise.
 *
 * v1's rule (linux-wireless-network-service.ts): scan() waited
 * 1.5 s + 4 s (5.5 s total — "Real hardware needs time to scan
 * across all channels") and parseScanResults deduped by SSID
 * keeping the STRONGEST-signal BSSID, whose flags drove the AKM
 * decision. The v2 rewrite shortened the wait to 3 s and took the
 * first matching row, so a short scan can miss the SSID (AKM
 * "unknown") or read the weaker BSSID's flags. */
static int wifi_scan_akm(const char *iface, const char *ssid, char *akm,
                         size_t cap)
{
    char *out = NULL;
    /* The scan reply matters, not just the exit code (wpa_cli
     * exits 0 on a FAIL reply — see wpa_cli_ok). A supplicant
     * stuck retrying a failed network answers FAIL-BUSY; reading
     * scan_results anyway would classify the target from stale
     * results. Retry briefly — the connect path disconnects a
     * stuck attempt before scanning, so busy should clear. */
    int scan_ok = 0;
    for (int i = 0; i < 5; i++) {
        if (wpa_cli(iface, &out, (const char *[]){"scan", NULL}) == 0 &&
            out && strncmp(out, "OK", 2) == 0) {
            scan_ok = 1;
            break;
        }
        free(out);
        out = NULL;
        sleep(1);
    }
    if (!scan_ok) {
        free(out);
        return 0;
    }
    free(out);
    out = NULL;
    sleep(5);
    usleep(500000);
    if (wpa_cli(iface, &out, (const char *[]){"scan_results", NULL}) != 0) {
        free(out);
        return 0;
    }
    /* Strongest matching BSSID wins — not the first row. Signal is
     * dBm (negative; closer to 0 is stronger). A row whose signal
     * doesn't parse counts as weakest, so it can only win when it
     * is the only match. */
    int found = 0;
    long best_signal = -10000;
    char best_flags[256] = "";
    char *save = NULL;
    char *line = strtok_r(out, "\n", &save);
    while (line) {
        if (strncmp(line, "bssid", 5) != 0) {
            char *f1 = strchr(line, '\t');
            char *f2 = f1 ? strchr(f1 + 1, '\t') : NULL;
            char *f3 = f2 ? strchr(f2 + 1, '\t') : NULL;
            char *f4 = f3 ? strchr(f3 + 1, '\t') : NULL;
            if (f1 && f2 && f3 && f4 && f4[1] &&
                strlen(f4 + 1) == strlen(ssid) &&
                strncmp(f4 + 1, ssid, strlen(ssid)) == 0) {
                char flags[256];
                size_t flen = (size_t)(f4 - (f3 + 1));
                if (flen >= sizeof(flags))
                    flen = sizeof(flags) - 1;
                memcpy(flags, f3 + 1, flen);
                flags[flen] = '\0';
                char sig[16];
                size_t slen = (size_t)(f3 - (f2 + 1));
                if (slen >= sizeof(sig))
                    slen = sizeof(sig) - 1;
                memcpy(sig, f2 + 1, slen);
                sig[slen] = '\0';
                char *end = NULL;
                long signal = strtol(sig, &end, 10);
                if (end == sig || *end != '\0')
                    signal = -10000;
                if (!found || signal > best_signal) {
                    best_signal = signal;
                    snprintf(best_flags, sizeof(best_flags), "%s", flags);
                    found = 1;
                }
            }
        }
        line = strtok_r(NULL, "\n", &save);
    }
    free(out);
    if (found)
        wifi_flags_akm(best_flags, akm, cap);
    return found;
}

/* The interface's IFF_UP flag, via ioctl. Returns 1 when up, 0 when
 * down, -1 on error (no such interface). The radio toggle (on/off)
 * is the flag: off = supplicant terminated + iface down; on = iface
 * up + supplicant ensured. The flag lives in the kernel, so no
 * marker file is needed and a reboot starts with the iface up. */
static int wifi_iface_up(const char *iface)
{
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0)
        return -1;
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    snprintf(ifr.ifr_name, sizeof(ifr.ifr_name), "%s", iface);
    int rc = ioctl(fd, SIOCGIFFLAGS, &ifr);
    close(fd);
    if (rc != 0)
        return -1;
    return (ifr.ifr_flags & IFF_UP) != 0;
}

static int wifi_iface_set_up(const char *iface, int up)
{
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0)
        return -1;
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    snprintf(ifr.ifr_name, sizeof(ifr.ifr_name), "%s", iface);
    if (ioctl(fd, SIOCGIFFLAGS, &ifr) != 0) {
        close(fd);
        return -1;
    }
    if (up)
        ifr.ifr_flags |= IFF_UP;
    else
        ifr.ifr_flags &= (short)~IFF_UP;
    int rc = ioctl(fd, SIOCSIFFLAGS, &ifr);
    close(fd);
    return rc;
}

/* The saved network id for an SSID, from `list_networks` output.
 * The supplicant prints normal SSIDs BARE ("<id>\t<ssid>\t<bssid>\t
 * <flags>") — printf_encode escapes " / \ / control chars inline
 * and never adds surrounding quotes — so the matcher compares the
 * bare SSID, with an escaped-form fallback for SSIDs containing "
 * or \. The old forget matcher required a leading quote and could
 * never match a normal SSID. Returns 1 and fills id when found. */
static int wifi_find_network_id(const char *iface, const char *ssid,
                                char *id, size_t cap)
{
    char *out = NULL;
    if (wpa_cli(iface, &out, (const char *[]){"list_networks", NULL}) != 0) {
        free(out);
        return 0;
    }
    char esc[128];
    wifi_escape(ssid, esc, sizeof(esc));
    int found = 0;
    char *save = NULL;
    char *line = strtok_r(out, "\n", &save);
    while (line) {
        char *tab = strchr(line, '\t');
        if (tab) {
            char *end = strchr(tab + 1, '\t');
            size_t slen = end ? (size_t)(end - (tab + 1))
                              : strlen(tab + 1);
            if ((slen == strlen(ssid) &&
                 strncmp(tab + 1, ssid, slen) == 0) ||
                (slen == strlen(esc) &&
                 strncmp(tab + 1, esc, slen) == 0)) {
                size_t idlen = (size_t)(tab - line);
                if (idlen < cap) {
                    memcpy(id, line, idlen);
                    id[idlen] = '\0';
                    found = 1;
                }
                break;
            }
        }
        line = strtok_r(NULL, "\n", &save);
    }
    free(out);
    return found;
}

/* Defined with cmd_net_wifi_status below; the scan gate reads
 * wpa_state through it. */
static int wpa_status_field_into(const char *out, const char *key,
                                 char *buf, size_t cap);

/* wpa_state values that mean a connect attempt is in flight.
 * Automatic scanning (Kevon 2026-12-15: a network in range must
 * appear in the list without a manual scan) must never scan in
 * one of these — a scan mid-handshake fights the association,
 * and a saved network retrying on its own (Jamaica's M3 stall)
 * is exactly the state that made the next connect fail. The UI
 * surfaces check the same list first so they can stay silent;
 * this CLI gate is the authority for every caller. */
static int wifi_state_is_connecting(const char *state)
{
    return strcmp(state, "AUTHENTICATING") == 0 ||
           strcmp(state, "ASSOCIATING") == 0 ||
           strcmp(state, "ASSOCIATED") == 0 ||
           strcmp(state, "4WAY_HANDSHAKE") == 0 ||
           strcmp(state, "GROUP_HANDSHAKE") == 0;
}

/* One scan at a time, across every surface: Settings, the tray
 * menu and onboarding all auto-refresh now, and two overlapping
 * `sevyn net wifi scan` processes would issue concurrent wpa_cli
 * scans (the second earns FAIL-BUSY and, before this gate, read
 * stale scan_results as if fresh). Nonblocking flock on
 * /run/sevyn-wifi-scan.lock (SEVYN_NET_LOCK_DIR is the DHCP
 * lock's test hook, reused): the loser fails fast with a busy
 * error its caller treats as "keep the list, retry on the
 * backoff" — it never queues a second scan behind the first.
 * The fd is deliberately kept open until process exit (the
 * kernel releases the flock then, crash included) and is
 * O_CLOEXEC so the wpa_cli child cannot inherit and outlive it.
 * Best effort: if the lock file cannot be opened, the scan
 * proceeds — the connect-state and FAIL-BUSY gates below still
 * protect the supplicant, and a scan must not break because
 * /run is odd. Returns 1 to proceed, 0 when another scan holds
 * the lock (reason printed). */
static int wifi_scan_lock_try(void)
{
    char path[512];
    if (snprintf(path, sizeof(path), "%s/sevyn-wifi-scan.lock",
                 env_or("SEVYN_NET_LOCK_DIR", "/run")) >=
        (int)sizeof(path))
        return 1;
    int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0644);
    if (fd < 0)
        return 1;
    if (flock(fd, LOCK_EX | LOCK_NB) == 0)
        return 1; /* fd stays open: exit releases the lock */
    if (errno == EWOULDBLOCK) {
        fprintf(stderr,
                "error: wifi scan already in progress — keeping "
                "the current list; try again in a moment\n");
        close(fd);
        return 0;
    }
    close(fd);
    return 1;
}

/* One connect at a time, across every surface, and no scan
 * while one runs (Jamaica, 2026-12-16 round 2): the scan gate
 * above defers only in AUTHENTICATING/ASSOCIATING/ASSOCIATED/
 * 4WAY/GROUP, but a just-selected attempt sits in SCANNING and
 * each UI surface guards only its own connecting flag — an
 * autoscan from Settings/tray/onboarding could issue wpa_cli
 * scan mid-attempt and reset it (M4 sent, then SCANNING).
 * The connect path holds this flock for the whole attempt
 * (scan-for-AKM through DHCP); the scan verb defers while it
 * is held. Same lock-dir test hook and fd-kept-open pattern
 * as the scan lock. Best effort on open failure, like the
 * scan lock; a held lock fails the second connect fast. */
static int wifi_connect_lock_try(void)
{
    char path[512];
    if (snprintf(path, sizeof(path), "%s/sevyn-wifi-connect.lock",
                 env_or("SEVYN_NET_LOCK_DIR", "/run")) >=
        (int)sizeof(path))
        return 1;
    int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0644);
    if (fd < 0)
        return 1;
    if (flock(fd, LOCK_EX | LOCK_NB) == 0)
        return 1; /* fd stays open: exit releases the lock */
    if (errno == EWOULDBLOCK) {
        fprintf(stderr,
                "error: wifi connect already in progress — "
                "wait for it to finish, then try again\n");
        close(fd);
        return 0;
    }
    close(fd);
    return 1;
}

static int wifi_connect_lock_held(void)
{
    char path[512];
    if (snprintf(path, sizeof(path), "%s/sevyn-wifi-connect.lock",
                 env_or("SEVYN_NET_LOCK_DIR", "/run")) >=
        (int)sizeof(path))
        return 0;
    int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0644);
    if (fd < 0)
        return 0;
    if (flock(fd, LOCK_EX | LOCK_NB) == 0) {
        flock(fd, LOCK_UN);
        close(fd);
        return 0;
    }
    int held = errno == EWOULDBLOCK;
    close(fd);
    return held;
}

static int cmd_net_wifi_scan(void)
{
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface))) {
        printf("wifi: unavailable (no wireless interface)\n");
        return 1;
    }
    if (wifi_iface_up(iface) == 0) {
        fprintf(stderr, "error: wifi is off — run `sevyn net wifi on` first\n");
        return 1;
    }
    if (wifi_ensure_supplicant(iface) != 0)
        return 1;
    if (wifi_connect_lock_held()) {
        fprintf(stderr,
                "error: wifi scan deferred — a connection is "
                "in progress; keeping the current list\n");
        return 1;
    }
    if (!wifi_scan_lock_try())
        return 1;
    /* Never scan during an active connect (see
     * wifi_state_is_connecting). Deferring is silent in the UI:
     * the list already shown stays, and the next automatic
     * refresh lands after the attempt settles. Nothing here
     * disconnects or otherwise disturbs the attempt — a scan
     * must never quiesce a retrying saved network. */
    char *out = NULL;
    if (wpa_cli(iface, &out, (const char *[]){"status", NULL}) == 0 &&
        out) {
        char state[64] = "";
        wpa_status_field_into(out, "wpa_state", state, sizeof(state));
        if (wifi_state_is_connecting(state)) {
            fprintf(stderr,
                    "error: wifi scan deferred — a connection is "
                    "in progress (%s); keeping the current list\n",
                    state);
            free(out);
            return 1;
        }
    }
    free(out);
    out = NULL;
    /* The reply matters, not just the exit code (wpa_cli exits 0
     * on a FAIL reply — see wpa_cli_ok). FAIL-BUSY means the
     * supplicant is busy (scanning already, or retrying a failed
     * network): reading scan_results anyway would present stale
     * results as a fresh list — the xfinitywifi-after-Jamaica
     * trap — so fail honestly and let the caller back off. */
    if (wpa_cli(iface, &out, (const char *[]){"scan", NULL}) != 0 ||
        !out || strncmp(out, "OK", 2) != 0) {
        if (out && strncmp(out, "FAIL-BUSY", 9) == 0)
            fprintf(stderr,
                    "error: wifi scan busy — the supplicant is "
                    "busy (FAIL-BUSY); keeping the current list, "
                    "try again in a moment\n");
        else
            fprintf(stderr, "error: scan failed: %s\n",
                    out && out[0] ? out : "no reply");
        free(out);
        return 1;
    }
    free(out);
    out = NULL;
    /* SEVYN_WIFI_SCAN_WAIT_S is a test hook (the
     * SEVYN_WIFI_CONNECT_WAIT_S pattern); unset in the image,
     * where the scan needs its ~3 s across all channels. */
    int scan_wait_s = 3;
    const char *wait_env = getenv("SEVYN_WIFI_SCAN_WAIT_S");
    if (wait_env && wait_env[0]) {
        scan_wait_s = atoi(wait_env);
        if (scan_wait_s < 0)
            scan_wait_s = 0;
        if (scan_wait_s > 10)
            scan_wait_s = 10;
    }
    if (scan_wait_s > 0)
        sleep((unsigned)scan_wait_s);
    if (wpa_cli(iface, &out, (const char *[]){"scan_results", NULL}) != 0 ||
        !out || strncmp(out, "FAIL", 4) == 0) {
        free(out);
        fprintf(stderr, "error: scan_results failed\n");
        return 1;
    }
    struct wifi_hit hits[WIFI_SCAN_MAX];
    int n = 0;
    char *save = NULL;
    char *line = strtok_r(out, "\n", &save);
    while (line) {
        if (strncmp(line, "bssid", 5) != 0) {
            /* bssid<TAB>frequency<TAB>signal<TAB>flags<TAB>ssid */
            char *f1 = strchr(line, '\t');
            char *f2 = f1 ? strchr(f1 + 1, '\t') : NULL;
            char *f3 = f2 ? strchr(f2 + 1, '\t') : NULL;
            char *f4 = f3 ? strchr(f3 + 1, '\t') : NULL;
            if (f1 && f2 && f3 && f4 && f4[1]) {
                struct wifi_hit hit;
                /* Hidden SSIDs arrive as literal \x00 escapes
                 * (wpa_cli escapes the NUL padding) — the scan
                 * list showed a row of \x00\x00\x00... on the
                 * GF65 (2026-12-16). An SSID that is only \x00
                 * escapes (or other non-printables) is a hidden
                 * network: name it that, never the raw escapes.
                 * Dedup below collapses several hidden BSSs
                 * into the one strongest "Hidden network" row. */
                {
                    const char *raw = f4 + 1;
                    int hidden = 1;
                    for (size_t i = 0; raw[i]; i++) {
                        if (raw[i] == '\\' && raw[i + 1] == 'x' &&
                            raw[i + 2] && raw[i + 3]) {
                            i += 3;
                            continue;
                        }
                        if ((unsigned char)raw[i] > ' ') {
                            hidden = 0;
                            break;
                        }
                    }
                    snprintf(hit.ssid, sizeof(hit.ssid), "%s",
                             hidden ? "Hidden network" : raw);
                }
                hit.signal = atoi(f2 + 1);
                /* [WPA2-PSK-CCMP] / [WPA-PSK-...] / [RSN-...] mean
                 * secured; bare [ESS] is an open network. WEP is
                 * secured too (it has a key) — it just isn't a
                 * PSK/SAE network, and connect refuses it by name. */
                char flags[256];
                size_t flen = (size_t)(f4 - (f3 + 1));
                if (flen >= sizeof(flags))
                    flen = sizeof(flags) - 1;
                memcpy(flags, f3 + 1, flen);
                flags[flen] = '\0';
                hit.secured = strstr(flags, "WPA") != NULL ||
                              strstr(flags, "RSN") != NULL ||
                              strstr(flags, "WEP") != NULL;
                wifi_flags_akm(flags, hit.akm, sizeof(hit.akm));
                /* scan_results is one row per BSSID, so one SSID
                 * on several radios/extenders (or a repeated row)
                 * arrived as duplicate networks in every list this
                 * feeds (Settings, tray menu). Connect is by SSID,
                 * so collapse to one row per SSID keeping the
                 * strongest BSS — its signal and security/AKM are
                 * the row's, the same strongest-BSSID rule
                 * wifi_scan_akm applies on the connect path (and
                 * v1's parseScanResults rule). Deduping during the
                 * parse also means WIFI_SCAN_MAX caps unique
                 * networks, not raw rows duplicates can crowd out. */
                int existing = -1;
                for (int i = 0; i < n; i++) {
                    if (strcmp(hits[i].ssid, hit.ssid) == 0) {
                        existing = i;
                        break;
                    }
                }
                if (existing >= 0) {
                    if (hit.signal > hits[existing].signal)
                        hits[existing] = hit;
                } else if (n < WIFI_SCAN_MAX) {
                    hits[n++] = hit;
                }
            }
        }
        line = strtok_r(NULL, "\n", &save);
    }
    free(out);
    /* Strongest first — the list the Settings UI shows. */
    for (int i = 0; i < n; i++)
        for (int j = i + 1; j < n; j++)
            if (hits[j].signal > hits[i].signal) {
                struct wifi_hit t = hits[i];
                hits[i] = hits[j];
                hits[j] = t;
            }
    for (int i = 0; i < n; i++)
        printf("%s\t%d\t%s\t%s\n", hits[i].ssid, hits[i].signal,
               hits[i].secured ? "secured" : "open", hits[i].akm);
    return 0;
}

/* `wpa_cli status` field, into a caller-provided buffer. Returns 1
 * when found, 0 otherwise. The old form returned a single static
 * buffer shared by all three fields, so `sevyn net wifi status`
 * printed the ip_address for state, ssid, AND address (the three
 * returned pointers all aliased the same buffer after the third
 * call). Callers pass a distinct buffer per field. */
static int wpa_status_field_into(const char *out, const char *key,
                                 char *buf, size_t cap)
{
    size_t klen = strlen(key);
    for (const char *p = out; *p; p++) {
        if (strncmp(p, key, klen) == 0 && p[klen] == '=') {
            const char *e = strchr(p + klen + 1, '\n');
            size_t len = e ? (size_t)(e - (p + klen + 1))
                           : strlen(p + klen + 1);
            if (len >= cap)
                len = cap - 1;
            memcpy(buf, p + klen + 1, len);
            buf[len] = '\0';
            return 1;
        }
        p = strchr(p, '\n');
        if (!p)
            break;
    }
    return 0;
}

static int cmd_net_wifi_status(void)
{
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface))) {
        printf("wifi: unavailable (no wireless interface)\n");
        return 1;
    }
    /* Radio off: report it as a state, WITHOUT starting the
     * supplicant — wifi_ensure_supplicant below would restart the
     * daemon the user just turned off. */
    if (wifi_iface_up(iface) == 0) {
        printf("state: off\nssid: none\naddress: none\n");
        return 0;
    }
    if (wifi_ensure_supplicant(iface) != 0)
        return 1;
    char *out = NULL;
    if (wpa_cli(iface, &out, (const char *[]){"status", NULL}) != 0) {
        free(out);
        fprintf(stderr, "error: status failed\n");
        return 1;
    }
    char state[64] = "", ssid[64] = "", addr[64] = "";
    wpa_status_field_into(out, "wpa_state", state, sizeof(state));
    wpa_status_field_into(out, "ssid", ssid, sizeof(ssid));
    wpa_status_field_into(out, "ip_address", addr, sizeof(addr));
    printf("state: %s\n", state[0] ? state : "unknown");
    printf("ssid: %s\n", ssid[0] ? ssid : "none");
    printf("address: %s\n", addr[0] ? addr : "none");
    free(out);
    /* Associated with no address is the auto-connect DHCP gap:
     * make sure the watcher is running to close it (it DHCPs on
     * its first pass; the next status poll shows the address).
     * Also the recovery path if the boot announce ran before the
     * wireless interface appeared. */
    if (strcmp(state, "COMPLETED") == 0 && !addr[0])
        wifi_dhcp_watcher_ensure();
    return 0;
}

/* Does the saved network <id> already hold <field>? `get_network
 * <id> <field>` prints the stored (quoted) value, or FAIL when
 * none is set. */
static int wifi_network_has_field(const char *iface, const char *id,
                                  const char *field)
{
    char *out = NULL;
    int rc = wpa_cli(iface, &out,
                     (const char *[]){"get_network", id, field, NULL});
    int has = rc == 0 && out && out[0] != '\0' &&
              strncmp(out, "FAIL", 4) != 0;
    free(out);
    return has;
}

static int wifi_network_has_psk(const char *iface, const char *id)
{
    return wifi_network_has_field(iface, id, "psk");
}

/* One connect attempt's evidence, gathered while waiting.
 *
 * Jamaica, 2026-12-13: even a deliberately WRONG password produced
 * the same "association timed out" as the right one. That is the
 * tell that the old wait loop could not distinguish anything: it
 * polled only `wpa_state` once a second, so a handshake the AP
 * killed for a bad MIC (deauth between polls, supplicant already
 * retrying) and a handshake that never started (association done,
 * the AP's EAPOL-Key Message 1 never arriving — Jamaica's actual
 * signature) both fell out of the loop as the same generic
 * timeout. The reason lives in the supplicant's event stream,
 * which init and wifi_ensure_supplicant already log with -dd to
 * wifi_log_path() (no -K, so no keys in it). Track the furthest
 * stage reached plus the definitive events, and name the stage in
 * the error: whether Message 1 arrived is exactly the line
 * between "the password was never tested" and "the password was
 * tested and refused". */
struct wifi_attempt {
    long log_offset; /* bytes of the supplicant log already read */
    int saw_authenticating;
    int saw_associating;
    int saw_4way;      /* ASSOCIATED / 4WAY / GROUP state seen */
    int saw_m1;        /* EAPOL-Key Message 1 received */
    int saw_m3;        /* EAPOL-Key Message 3 received */
    int saw_m4_sent;   /* EAPOL-Key Message 4 sent */
    int igtk_failed;   /* IGTK (PMF group key) install failed */
    int gtk_failed;    /* GTK (group key) install failed */
    int ptk_failed;    /* PTK (pairwise key) install failed */
    int ptk_alg;       /* alg= from the PTK failure line, -1 none */
    int ptk_keylen;    /* keylen= from the PTK failure line */
    int psk_failed;    /* "4-Way Handshake failed" log line */
    int disconnect_reason; /* last CTRL-EVENT-DISCONNECTED reason= */
    int m4_disconnect_reason; /* disconnect AFTER Message 4 sent */
    int auth_reject_status;  /* CTRL-EVENT-AUTH-REJECT status_code= */
    int assoc_reject_status; /* CTRL-EVENT-ASSOC-REJECT status_code= */
    int disconnect_cycles;   /* attempted -> DISCONNECTED edges */
    int ctrl_wedged;         /* a wpa_cli call timed out (124) */
    char last_state[64];
    char bssid[32];
};

static long wifi_log_size(void)
{
    struct stat st;
    if (stat(wifi_log_path(), &st) != 0)
        return 0;
    return (long)st.st_size;
}

/* Integer after "<key>" in a log line, or -1 when absent. */
static int wifi_log_int_after(const char *line, const char *key)
{
    const char *p = strstr(line, key);
    if (!p)
        return -1;
    return atoi(p + strlen(key));
}

/* Fold every supplicant log line written since the last call into
 * the attempt. The log is truncated only when the daemon (re)starts,
 * which cannot happen mid-connect (this CLI is the only starter and
 * it already ran); a size shrink is treated as a fresh log anyway. */
static void wifi_attempt_scan_log(struct wifi_attempt *a)
{
    FILE *f = fopen(wifi_log_path(), "r");
    if (!f)
        return;
    if (fseek(f, 0, SEEK_END) != 0) {
        fclose(f);
        return;
    }
    long size = ftell(f);
    if (size < a->log_offset)
        a->log_offset = 0;
    if (fseek(f, a->log_offset, SEEK_SET) != 0) {
        fclose(f);
        return;
    }
    char line[1024];
    while (fgets(line, sizeof(line), f)) {
        /* IGTK before GTK: "IGTK" contains "GTK". Jamaica
         * 2026-12-13 reached Message 3 then stalled: with
         * ieee80211w=1 written explicitly, wpa_supplicant skips
         * its driver-BIP-support check, so PMF can negotiate a
         * group-management cipher the driver/firmware then
         * refuses to install — M3 arrives, IGTK configure
         * fails, deauth. That line is the verdict; name it. */
        if (strstr(line, "IGTK") &&
            (strstr(line, "Failed") || strstr(line, "failed")))
            a->igtk_failed = 1;
        /* PTK install failure (Jamaica 2026-12-16 log photo):
         * M3 verified, M4 sent, then the driver/firmware refuses
         * the pairwise key, the supplicant deauthenticates
         * locally (reason=1 locally_generated=1) while still in
         * 4WAY state, and its could_be_psk_mismatch heuristic
         * mislabels the drop WRONG_KEY / "pre-shared key may be
         * incorrect" — that heuristic fires on ANY disconnect in
         * 4WAY state with a PSK-family AKM and never checks that
         * Message 3's MIC already proved the password. The
         * "Failed to set PTK to the driver (alg=.. keylen=..)"
         * line is the verdict; without parsing it the report
         * fell through to a generic group-key/PMF stall. */
        else if (strstr(line, "Failed to set PTK to the driver")) {
            /* Exact line only: a broad PTK+Failed match also
             * fires on unrelated supplicant chatter. Capture
             * alg/keylen — they name the refused cipher
             * (CCMP keylen 16, GCMP-256/TKIP keylen 32), the
             * settler the Jamaica photos could not show. */
            a->ptk_failed = 1;
            a->ptk_alg = wifi_log_int_after(line, "alg=");
            a->ptk_keylen = wifi_log_int_after(line, "keylen=");
        }
        else if (strstr(line, "GTK") &&
                 (strstr(line, "Failed") || strstr(line, "failed")))
            a->gtk_failed = 1;
        else if (strstr(line, "RX message 1 of 4-Way Handshake"))
            a->saw_m1 = 1;
        else if (strstr(line, "RX message 3 of 4-Way Handshake"))
            a->saw_m3 = 1;
        else if (strstr(line, "Sending EAPOL-Key 4/4") ||
                 strstr(line, "TX message 4 of 4-Way Handshake"))
            a->saw_m4_sent = 1;
        else if (strstr(line, "4-Way Handshake failed"))
            a->psk_failed = 1;
        else if (strstr(line, "CTRL-EVENT-DISCONNECTED")) {
            int reason = wifi_log_int_after(line, "reason=");
            if (reason >= 0) {
                a->disconnect_reason = reason;
                /* Jamaica 2026-12-16: M4 was sent (password
                 * accepted, group keys installed) and then the
                 * association dropped back to SCANNING. That
                 * disconnect is definitive for this profile —
                 * record it separately so the wait fails fast
                 * into the retry ladder instead of burning the
                 * full timeout, and so the report can name the
                 * reason instead of a generic M3 stall. */
                if (a->saw_m4_sent)
                    a->m4_disconnect_reason = reason;
            }
        } else if (strstr(line, "CTRL-EVENT-AUTH-REJECT")) {
            int status = wifi_log_int_after(line, "status_code=");
            if (status >= 0)
                a->auth_reject_status = status;
        } else if (strstr(line, "CTRL-EVENT-ASSOC-REJECT")) {
            int status = wifi_log_int_after(line, "status_code=");
            if (status >= 0)
                a->assoc_reject_status = status;
        }
    }
    a->log_offset = ftell(f);
    fclose(f);
}

/* The stage-aware failure line for a connect that did not complete.
 * Printed to stderr, like the retry note: stdout is block-buffered
 * when piped, so a printf verdict flushes after the note and the
 * UI can end up showing the note instead of the final error
 * (Jamaica, 2026-12-15).
 * Every branch says what was actually observed and what it rules
 * in or out — in particular whether the password was ever tested,
 * which is the question a wrong-password probe is asking. */
static void wifi_attempt_report(const struct wifi_attempt *a,
                                const char *ssid)
{
    if (a->auth_reject_status >= 0) {
        fprintf(stderr, "error: %s refused authentication (status %d) — the access point rejected the client before association; the password was not tested\n",
               ssid, a->auth_reject_status);
        return;
    }
    if (a->assoc_reject_status >= 0) {
        fprintf(stderr, "error: %s refused association (status %d) — the access point rejected the association request; the password was not tested\n",
               ssid, a->assoc_reject_status);
        return;
    }
    if (a->ctrl_wedged && !a->ptk_failed && !a->igtk_failed &&
        !a->gtk_failed) {
        fprintf(stderr, "error: %s connect stalled — a wpa_cli control call timed out (supplicant wedged), so the attempt was cut short%s; see `sevyn net wifi log`\n",
               ssid,
               a->saw_m3 ? " after message 3 (the password was accepted)"
                         : "");
        return;
    }
    if (a->ptk_failed) {
        /* Message 3's MIC verified and Message 4 was sent, so
         * the password is CORRECT — the supplicant's WRONG_KEY
         * temp-disable label for this drop is its
         * could_be_psk_mismatch heuristic, not evidence. The
         * failure is the driver/firmware refusing the pairwise
         * key it was handed (cipher/keylen it cannot program). */
        if (a->ptk_alg >= 0 && a->ptk_keylen >= 0)
            fprintf(stderr, "error: %s handshake reached message 3, then the pairwise key (PTK) could not be installed (driver/firmware refused it, alg=%d keylen=%d) — the password was accepted, not wrong, despite the supplicant's WRONG_KEY label; see `sevyn net wifi log`\n",
                    ssid, a->ptk_alg, a->ptk_keylen);
        else
            fprintf(stderr, "error: %s handshake reached message 3, then the pairwise key (PTK) could not be installed (driver/firmware refused it) — the password was accepted, not wrong, despite the supplicant's WRONG_KEY label; see `sevyn net wifi log`\n",
                    ssid);
        return;
    }
    if (a->igtk_failed || a->gtk_failed) {
        /* Message 3 received means the AP verified Message 2's
         * MIC and we verified Message 3's — the password is
         * CORRECT. The failure is installing the group key
         * the driver was handed, not authentication. */
        fprintf(stderr, "error: %s handshake reached message 3, then the %s group key could not be installed (driver/firmware refused it) — the password was accepted; see `sevyn net wifi log`\n",
               ssid, a->igtk_failed ? "IGTK (PMF)" : "GTK");
        return;
    }
    if ((a->psk_failed && !a->saw_m3) ||
        (a->saw_m1 && !a->saw_m3 && a->disconnect_reason == 15)) {
        fprintf(stderr, "error: authentication failed for %s — the access point sent the handshake, then ended it (wrong password is the usual cause)\n",
               ssid);
        return;
    }
    if (a->saw_4way && !a->saw_m1) {
        fprintf(stderr, "error: association timed out (%s) — associated, but the access point never sent EAPOL-Key message 1, so the password was never tested (AP or driver dropping the handshake start; see `sevyn net wifi log`)\n",
               ssid);
        return;
    }
    if (a->saw_m1 && !a->saw_m3) {
        fprintf(stderr, "error: association timed out (%s) — the handshake stalled waiting for message 3 after message 1 arrived (wrong password is the usual cause)\n",
               ssid);
        return;
    }
    if (a->saw_m4_sent && a->m4_disconnect_reason >= 0) {
        fprintf(stderr, "error: %s disconnected after message 4 was sent (disconnect reason %d, last state %s) — the password was accepted (message 3 verified), then the association dropped locally; not a wrong password, whatever the supplicant's WRONG_KEY label says; see `sevyn net wifi log`\n",
               ssid, a->m4_disconnect_reason,
               a->last_state[0] ? a->last_state : "unknown");
        return;
    }
    if (a->saw_m3) {
        fprintf(stderr, "error: association timed out (%s) — the handshake stalled after message 3%s (last state %s%s%d%s); the password was accepted, so this is a group-key/PMF stall, not a wrong password\n",
               ssid,
               a->saw_m4_sent ? " (message 4 was sent)" : "",
               a->last_state[0] ? a->last_state : "unknown",
               a->disconnect_reason >= 0 ? ", disconnect reason " : "",
               a->disconnect_reason >= 0 ? a->disconnect_reason : 0,
               a->disconnect_reason >= 0 ? "" : "");
        return;
    }
    if (a->saw_associating || a->saw_authenticating) {
        fprintf(stderr, "error: association timed out (%s) — authentication/association never completed (last state %s%s%d%s)\n",
               ssid, a->last_state[0] ? a->last_state : "unknown",
               a->disconnect_reason >= 0 ? ", disconnect reason " : "",
               a->disconnect_reason >= 0 ? a->disconnect_reason : 0,
               a->disconnect_reason >= 0 ? "" : "");
        return;
    }
    fprintf(stderr, "error: association timed out (%s) — the access point never answered (last state %s; out of range, or not accepting clients)\n",
           ssid, a->last_state[0] ? a->last_state : "unknown");
}

/* Current wpa_state + ssid, best effort (empty on failure). */
static void wifi_current(const char *iface, char *state, size_t state_cap,
                         char *ssid, size_t ssid_cap)
{
    state[0] = '\0';
    ssid[0] = '\0';
    char *out = NULL;
    if (wpa_cli(iface, &out, (const char *[]){"status", NULL}) == 0 &&
        out) {
        wpa_status_field_into(out, "wpa_state", state, state_cap);
        wpa_status_field_into(out, "ssid", ssid, ssid_cap);
    }
    free(out);
}

/* Best-effort disconnect: quiesce the supplicant so it stops
 * retrying whatever it was stuck on. A manual disconnect is not
 * auto-retried (unlike a failed select, which the supplicant
 * retries indefinitely in the background). */
static void wifi_disconnect_quiet(const char *iface)
{
    char *out = NULL;
    wpa_cli(iface, &out, (const char *[]){"disconnect", NULL});
    free(out);
}

/* Per-interface DHCP lock (E1): connect, wired renew, resume and
 * init's link monitor can all start a lease round on the same
 * interface at once, and two udhcpc rounds race on the address /
 * resolv.conf the script writes. Serialize rounds per interface
 * with flock() on /run/sevyn-net-<iface>.lock — the kernel
 * releases it when the holder dies, so a crashed round never
 * wedges the interface. Bounded wait: nonblocking retries for
 * ~10 s (a round is two udhcpc tries at -t 5), then an honest
 * error instead of queueing forever behind a stuck holder.
 * SEVYN_NET_LOCK_DIR / SEVYN_NET_LOCK_WAIT_S are test hooks;
 * unset in the image. The fd is O_CLOEXEC so the udhcpc child
 * does not inherit (and outlive) the lock. Returns 0 with the
 * lock fd in *fd_out, -1 with the reason printed. */
static int dhcp_lock_acquire(const char *iface, int *fd_out)
{
    char safe[IFNAMSIZ];
    size_t n = strlen(iface);
    if (n == 0 || n >= sizeof(safe)) {
        fprintf(stderr, "error: bad interface name %s\n", iface);
        return -1;
    }
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)iface[i];
        safe[i] = (isalnum(c) || c == '_' || c == '-') ? (char)c : '_';
    }
    safe[n] = '\0';
    char path[512];
    if (snprintf(path, sizeof(path), "%s/sevyn-net-%s.lock",
                 env_or("SEVYN_NET_LOCK_DIR", "/run"), safe) >=
        (int)sizeof(path)) {
        fprintf(stderr, "error: DHCP lock path too long for %s\n",
                iface);
        return -1;
    }
    int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0644);
    if (fd < 0) {
        fprintf(stderr,
                "error: cannot open DHCP lock %s (%s) — not "
                "starting an unserialized lease round on %s\n",
                path, strerror(errno), iface);
        return -1;
    }
    int wait_s = 10;
    const char *override = getenv("SEVYN_NET_LOCK_WAIT_S");
    if (override && override[0]) {
        wait_s = atoi(override);
        if (wait_s < 0)
            wait_s = 0;
        if (wait_s > 60)
            wait_s = 60;
    }
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += wait_s;
    for (;;) {
        if (flock(fd, LOCK_EX | LOCK_NB) == 0) {
            *fd_out = fd;
            return 0;
        }
        if (errno != EWOULDBLOCK && errno != EINTR) {
            fprintf(stderr,
                    "error: cannot lock %s (%s) — not starting an "
                    "unserialized lease round on %s\n",
                    path, strerror(errno), iface);
            close(fd);
            return -1;
        }
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        if (now.tv_sec > deadline.tv_sec ||
            (now.tv_sec == deadline.tv_sec &&
             now.tv_nsec >= deadline.tv_nsec)) {
            fprintf(stderr,
                    "error: another DHCP round on %s is still "
                    "running after %d s — not starting a second "
                    "one; retry in a moment\n",
                    iface, wait_s);
            close(fd);
            return -1;
        }
        struct timespec pause_ts = {0, 100000000};
        nanosleep(&pause_ts, NULL);
    }
}

/* One DHCP lease attempt round on <iface> (udhcpc, retried once):
 * association alone gives no address, and a no-lease udhcpc used
 * to be reported as "connected / address: none" success
 * (xfinitywifi, 2026-12-13 photo). udhcpc -n exits nonzero when
 * no lease is obtained, so its exit code is the verdict: retry
 * once (a single discover round can lose to a slow AP), then
 * report the failure honestly. SEVYN_UDHCPC is a test hook (the
 * SEVYN_WPA_CLI pattern); unset in the image. Returns 0 on a
 * lease, the udhcpc exit code otherwise, -1 when the per-iface
 * lock could not be taken (reason already printed). Shared by
 * the connect path, wired renew and `sevyn net resume`
 * (post-suspend lease renewal) — every caller gets the lock. */
static int dhcp_renew_iface(const char *iface)
{
    int lock_fd = -1;
    if (dhcp_lock_acquire(iface, &lock_fd) != 0)
        return -1;
    int dhcp_rc = -1;
    for (int attempt_dhcp = 0; attempt_dhcp < 2 && dhcp_rc != 0;
         attempt_dhcp++) {
        char *dhcp_out = NULL;
        const char *udhcpc_override = getenv("SEVYN_UDHCPC");
        if (udhcpc_override && udhcpc_override[0]) {
            char *dhcp_argv[] = {(char *)udhcpc_override, "-i",
                                 (char *)iface, "-s",
                                 "/etc/udhcpc.script", "-q", "-t", "5",
                                 "-n", NULL};
            dhcp_rc = run_capture(dhcp_argv, &dhcp_out);
        } else {
            char *dhcp_argv[] = {"/bin/busybox", "udhcpc", "-i",
                                 (char *)iface, "-s",
                                 "/etc/udhcpc.script", "-q", "-t", "5",
                                 "-n", NULL};
            dhcp_rc = run_capture(dhcp_argv, &dhcp_out);
            if (dhcp_rc == 127) {
                /* BusyBox multi-call binary not at /bin/busybox
                 * (dev host): try a standalone udhcpc. Only 127
                 * (spawn/missing) falls through — a real no-lease
                 * exit must not be masked by a second client. */
                free(dhcp_out);
                dhcp_out = NULL;
                char *dhcp_argv2[] = {"udhcpc", "-i", (char *)iface,
                                      "-s", "/etc/udhcpc.script", "-q",
                                      "-t", "5", "-n", NULL};
                dhcp_rc = run_capture(dhcp_argv2, &dhcp_out);
            }
        }
        free(dhcp_out);
    }
    close(lock_fd); /* releases the flock */
    return dhcp_rc;
}

/* ------------------------------------------------------------------ */
/* net wired — ethernet DHCP by hand (2026-12-15, Mac ethernet).      */
/*                                                                    */
/* Init's link monitor DHCPs on wired carrier-up automatically;      */
/* this verb is the manual path (and the diagnostic): it names the   */
/* wired interface and its carrier state plainly, waits bounded for  */
/* negotiation, and runs the shared lease round. Before this there   */
/* was no wired verb at all — a cable plugged in after boot had no   */
/* recovery short of rebooting with it already in.                   */
/* ------------------------------------------------------------------ */

static int wired_name(const char *name)
{
    return strncmp(name, "eth", 3) == 0 ||
           strncmp(name, "enp", 3) == 0 ||
           strncmp(name, "eno", 3) == 0 ||
           strncmp(name, "ens", 3) == 0 ||
           strncmp(name, "enx", 3) == 0;
}

/* Carrier on <iface>: 1 up, 0 down, -1 unknown/no such interface.
 * Trust the carrier file when the driver reports it (tg3: 0 with
 * no cable, 1 once negotiated); drivers that do not report it
 * fall back to operstate, where "unknown" counts as up (virtual
 * devices) — the same rule as init's iface_carrier_up and
 * first_up_iface. SEVYN_SYS_CLASS_NET is the test hook. */
static int iface_carrier(const char *iface)
{
    char path[256];
    snprintf(path, sizeof(path), "%s/%s/carrier",
             env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"), iface);
    char *carrier = read_file_cap(path, 32);
    if (carrier) {
        int up = strcmp(carrier, "1") == 0;
        free(carrier);
        return up;
    }
    snprintf(path, sizeof(path), "%s/%s/operstate",
             env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"), iface);
    char *state = read_file_cap(path, 32);
    if (!state)
        return -1;
    int up = strcmp(state, "up") == 0 ||
             strcmp(state, "unknown") == 0;
    free(state);
    return up;
}

/* First wired interface in /sys/class/net, preferring one with
 * carrier, alphabetical within each class so the choice is
 * deterministic. Wireless entries are excluded even when their
 * name looks wired (USB wifi can enumerate as enx*). */
static int wired_iface(char *name, size_t cap)
{
    DIR *d = opendir(env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"));
    if (!d)
        return 0;
    char best[IFNAMSIZ] = "";
    int best_carrier = -1;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (!wired_name(e->d_name))
            continue;
        char wpath[512];
        snprintf(wpath, sizeof(wpath), "%s/%s/wireless",
                 env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"),
                 e->d_name);
        struct stat st;
        if (stat(wpath, &st) == 0)
            continue;
        int carrier = iface_carrier(e->d_name);
        if (best[0] == '\0' || carrier > best_carrier ||
            (carrier == best_carrier &&
             strcmp(e->d_name, best) < 0)) {
            if (snprintf(best, sizeof(best), "%s", e->d_name) >=
                (int)sizeof(best))
                continue;
            best_carrier = carrier;
        }
    }
    closedir(d);
    if (best[0] == '\0')
        return 0;
    snprintf(name, cap, "%s", best);
    return 1;
}

/* The IPv4 address on <iface>, or 0 when it has none. */
static int iface_ipv4(const char *iface, char *addr, size_t cap)
{
    struct ifaddrs *ifa = NULL;
    if (getifaddrs(&ifa) != 0)
        return 0;
    int found = 0;
    for (struct ifaddrs *p = ifa; p; p = p->ifa_next) {
        if (!p->ifa_name || !p->ifa_addr)
            continue;
        if (strcmp(p->ifa_name, iface) != 0)
            continue;
        if (p->ifa_addr->sa_family != AF_INET)
            continue;
        struct sockaddr_in *sin = (struct sockaddr_in *)p->ifa_addr;
        inet_ntop(AF_INET, &sin->sin_addr, addr, (socklen_t)cap);
        found = 1;
        break;
    }
    freeifaddrs(ifa);
    return found;
}

/* Wait bounded for carrier on <iface> (gigabit negotiation takes
 * seconds after the cable lands). SEVYN_WIRED_CARRIER_WAIT_S is a
 * test hook; the image default is 10 s. Returns the final carrier
 * state (iface_carrier's 1/0/-1). */
static int wired_wait_carrier(const char *iface)
{
    int wait_s = 10;
    const char *override = getenv("SEVYN_WIRED_CARRIER_WAIT_S");
    if (override && override[0]) {
        wait_s = atoi(override);
        if (wait_s < 0)
            wait_s = 0;
        if (wait_s > 60)
            wait_s = 60;
    }
    int carrier = iface_carrier(iface);
    for (int i = 0; carrier == 0 && i < wait_s; i++) {
        sleep(1);
        carrier = iface_carrier(iface);
    }
    return carrier;
}

/* Is <iface> really a wired interface (E5)? An explicit
 * `net wired renew wlan0` (or lo) used to run DHCP on it anyway
 * and report a "wired" lease. Loopback and anything with a
 * wireless/ sysfs dir are refused by name; when the ARPHRD type
 * is readable it must be ethernet (1). An unreadable type does
 * not refuse — some drivers/virtual devices do not publish it,
 * and the name+wireless checks already passed. Returns 0 when
 * wired, -1 with the reason printed. SEVYN_SYS_CLASS_NET is the
 * test hook, same as iface_carrier/wired_iface. */
static int iface_require_wired(const char *iface)
{
    if (strcmp(iface, "lo") == 0) {
        fprintf(stderr,
                "error: %s is the loopback interface, not a wired "
                "interface — `sevyn net wired renew` needs an "
                "ethernet interface\n",
                iface);
        return -1;
    }
    char path[512];
    snprintf(path, sizeof(path), "%s/%s/wireless",
             env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"), iface);
    struct stat st;
    if (stat(path, &st) == 0) {
        fprintf(stderr,
                "error: %s is a wireless interface, not wired — "
                "use `sevyn net wifi connect` for it\n",
                iface);
        return -1;
    }
    snprintf(path, sizeof(path), "%s/%s/type",
             env_or("SEVYN_SYS_CLASS_NET", "/sys/class/net"), iface);
    char *type = read_file_cap(path, 32);
    if (type) {
        size_t n = strlen(type);
        while (n > 0 && (type[n - 1] == '\r' || type[n - 1] == '\t'))
            type[--n] = '\0';
        int ethernet = strcmp(type, "1") == 0;
        if (!ethernet)
            fprintf(stderr,
                    "error: %s is not an ethernet interface "
                    "(sysfs type %s) — `sevyn net wired renew` "
                    "needs a wired interface\n",
                    iface, type[0] ? type : "?");
        free(type);
        if (!ethernet)
            return -1;
    }
    return 0;
}

/* `sevyn net wired renew [iface]` — DHCP on the wired interface
 * now. Plain verdicts: no wired hardware, no carrier (cable /
 * router LAN port), no lease, or the leased address. */
static int cmd_net_wired_renew(const char *want)
{
    char iface[IFNAMSIZ] = "";
    if (want) {
        if (strlen(want) >= sizeof(iface) || strchr(want, '/') ||
            iface_carrier(want) < 0) {
            fprintf(stderr, "error: no such interface %s\n", want);
            return 1;
        }
        if (iface_require_wired(want) != 0)
            return 1;
        snprintf(iface, sizeof(iface), "%s", want);
    } else if (!wired_iface(iface, sizeof(iface))) {
        printf("wired: unavailable (no wired interface)\n");
        return 1;
    }
    printf("wired: interface %s\n", iface);
    fflush(stdout);
    /* Administratively up first: a down interface never
     * negotiates carrier. Best-effort (the ioctl helper is
     * generic despite its wifi name). */
    wifi_iface_set_up(iface, 1);
    int carrier = wired_wait_carrier(iface);
    if (carrier == 0) {
        fprintf(stderr,
                "error: no carrier on %s — check the cable is in "
                "the laptop and a router LAN port (not WAN), "
                "then retry `sevyn net wired renew`\n",
                iface);
        return 1;
    }
    printf("wired: carrier %s on %s, requesting DHCP lease\n",
           carrier > 0 ? "up" : "unknown", iface);
    fflush(stdout);
    int dhcp_rc = dhcp_renew_iface(iface);
    if (dhcp_rc != 0) {
        fprintf(stderr,
                "error: DHCP on %s got no lease (DHCP exit %d "
                "after retry) — carrier is up, so check the "
                "router/DHCP server on that port\n",
                iface, dhcp_rc);
        return 1;
    }
    char addr[INET_ADDRSTRLEN] = "";
    int have_addr = iface_ipv4(iface, addr, sizeof(addr));
    printf("wired: DHCP lease renewed on %s address %s\n", iface,
           have_addr && addr[0] ? addr : "unknown");
    /* Tray agrees with reality; a down statusd is logged by
     * cmd_net_announce and does not fail the renewal. */
    cmd_net_announce();
    return 0;
}

static int cmd_net_wired(int argc, char **argv)
{
    if (argc < 4)
        return usage();
    if (strcmp(argv[3], "renew") == 0) {
        if (argc > 5)
            return usage();
        return cmd_net_wired_renew(argc == 5 ? argv[4] : NULL);
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* Wifi auto-connect DHCP watcher (2026-12-17, Jamaica GF65).         */
/*                                                                    */
/* Manual connect DHCPs after association; boot auto-connect does    */
/* not: init's boot DHCP pass runs before the saved network has      */
/* associated (no lease possible), the link monitor watches wired    */
/* carrier only, and nothing re-asks once wpa_supplicant reaches     */
/* COMPLETED — Jamaica showed "Connected to Jamaica (none)" until    */
/* a manual disconnect/reconnect. This watcher closes that gap: a    */
/* singleton detached loop (flock-held, pid in the lock file)        */
/* started by `net announce` (init's boot call) and by `net wifi     */
/* status` when it sees COMPLETED with no address. Each pass:        */
/* COMPLETED + no IPv4 -> DHCP round; COMPLETED + lease past         */
/* half-life (udhcpc.script records /run/udhcpc-<iface>.lease) ->    */
/* renewal round. A manual connect in flight owns DHCP itself, so    */
/* the pass defers while the connect lock is held; the per-iface     */
/* DHCP lock serializes against every other round regardless.        */
/* Failures back off 5s doubling to 60s; idle polls every 5s so a    */
/* roam/reassociation without an address is caught too.              */
/* SEVYN_WIFI_DHCP_WATCH=0 disables (test harness), =once runs one    */
/* synchronous pass instead of forking (deterministic tests);        */
/* SEVYN_NET_LOCK_DIR / SEVYN_UDHCPC_LEASE_DIR are the lock/lease    */
/* test hooks. Unset in the image.                                   */

/* Lease renewal due? udhcpc.script writes "<expiry-epoch>
 * <lease-seconds>"; renew at half-life, same rule as init's wired
 * monitor. No recorded lease -> not due (the no-address rule
 * above is what covers a missing lease). */
static int wifi_lease_renewal_due(const char *iface)
{
    char path[512];
    if (snprintf(path, sizeof(path), "%s/udhcpc-%s.lease",
                 env_or("SEVYN_UDHCPC_LEASE_DIR", "/run"), iface) >=
        (int)sizeof(path))
        return 0;
    FILE *f = fopen(path, "r");
    if (!f)
        return 0;
    long expiry = 0, lease = 0;
    int got = fscanf(f, "%ld %ld", &expiry, &lease);
    fclose(f);
    if (got != 2 || expiry <= 0 || lease <= 0)
        return 0;
    return (long)time(NULL) >= expiry - lease / 2;
}

/* One watcher pass. Returns 0 idle/leased, 1 DHCP round failed
 * (caller backs off), 2 not associated / no interface / manual
 * connect owns DHCP (caller polls again shortly). */
static int wifi_dhcp_pass(void)
{
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface)))
        return 2;
    if (wifi_iface_up(iface) == 0)
        return 2; /* radio off: never DHCP, never restart wpa */
    if (wifi_connect_lock_held())
        return 2; /* manual connect DHCPs itself */
    char *out = NULL;
    if (wpa_cli(iface, &out, (const char *[]){"status", NULL}) != 0) {
        free(out);
        return 2;
    }
    char state[64] = "", ssid[64] = "";
    wpa_status_field_into(out, "wpa_state", state, sizeof(state));
    wpa_status_field_into(out, "ssid", ssid, sizeof(ssid));
    free(out);
    if (strcmp(state, "COMPLETED") != 0)
        return 2;
    char addr[INET_ADDRSTRLEN] = "";
    int have_addr = iface_ipv4(iface, addr, sizeof(addr));
    const char *reason = NULL;
    if (!have_addr)
        reason = "auto-connect, no address";
    else if (wifi_lease_renewal_due(iface))
        reason = "lease renewal";
    if (!reason)
        return 0;
    printf("wifi-dhcp: %s associated with %s (%s) — requesting "
           "DHCP lease\n",
           iface, ssid[0] ? ssid : "?", reason);
    fflush(stdout);
    int dhcp_rc = dhcp_renew_iface(iface);
    if (dhcp_rc != 0) {
        printf("wifi-dhcp: DHCP on %s got no lease (exit %d) — "
               "retrying with backoff\n",
               iface, dhcp_rc);
        fflush(stdout);
        return 1;
    }
    addr[0] = '\0';
    have_addr = iface_ipv4(iface, addr, sizeof(addr));
    printf("wifi-dhcp: DHCP lease on %s address %s (%s)\n", iface,
           have_addr && addr[0] ? addr : "unknown", reason);
    fflush(stdout);
    /* Tray agrees with reality; a down statusd does not fail
     * the lease. Link-only announce: the watcher must not
     * re-enter watcher-ensure. */
    net_announce_link();
    return 0;
}

static void wifi_dhcp_watcher_ensure(void)
{
    const char *mode = getenv("SEVYN_WIFI_DHCP_WATCH");
    if (mode && strcmp(mode, "0") == 0)
        return;
    if (mode && strcmp(mode, "once") == 0) {
        wifi_dhcp_pass();
        return;
    }
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface)))
        return; /* no wireless hardware: nothing to watch */
    char path[512];
    if (snprintf(path, sizeof(path), "%s/sevyn-wifi-dhcp-watch.lock",
                 env_or("SEVYN_NET_LOCK_DIR", "/run")) >=
        (int)sizeof(path))
        return;
    int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0644);
    if (fd < 0)
        return;
    if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
        close(fd); /* a watcher already holds it */
        return;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(fd);
        return;
    }
    if (pid > 0) {
        close(fd); /* child holds the flock via the shared fd */
        return;
    }
    /* Watcher child: detached, stdio to the net log, lock held
     * for life (kernel releases it if the watcher dies, and the
     * next announce/status starts a fresh one). */
    setsid();
    signal(SIGHUP, SIG_IGN);
    if (ftruncate(fd, 0) == 0) {
        char pid_line[32];
        int n = snprintf(pid_line, sizeof(pid_line), "%ld\n",
                         (long)getpid());
        if (n > 0 && write(fd, pid_line, (size_t)n) < 0) {
            /* pid record is diagnostic only */
        }
    }
    int log_fd = open(env_or("SEVYN_NET_LOG", "/data/logs/sevyn-net.log"),
                      O_CREAT | O_WRONLY | O_APPEND, 0644);
    if (log_fd < 0)
        log_fd = open("/tmp/sevyn-net.log",
                      O_CREAT | O_WRONLY | O_APPEND, 0644);
    int null_fd = open("/dev/null", O_RDONLY);
    if (null_fd >= 0) {
        dup2(null_fd, STDIN_FILENO);
        if (null_fd > STDERR_FILENO)
            close(null_fd);
    }
    if (log_fd >= 0) {
        dup2(log_fd, STDOUT_FILENO);
        dup2(log_fd, STDERR_FILENO);
        if (log_fd > STDERR_FILENO)
            close(log_fd);
    }
    printf("wifi-dhcp: watcher started (pid %ld)\n", (long)getpid());
    fflush(stdout);
    int fails = 0;
    for (;;) {
        int rc = wifi_dhcp_pass();
        int delay;
        if (rc == 1) {
            fails++;
            delay = 5;
            for (int i = 1; i < fails && delay < 60; i++)
                delay *= 2;
            if (delay > 60)
                delay = 60;
        } else {
            fails = 0;
            delay = 5;
        }
        sleep((unsigned)delay);
    }
}

/* One rung of the M3-stall retry ladder (Jamaica round 2,
 * 2026-12-16). A transitional/unknown network that stalls at
 * or after Message 3 is retried with progressively plainer
 * profiles, each saved before it is selected so the saved
 * profile is whichever one actually connected:
 *   1. SAE/PMF, group_mgmt hard-capped to the 128-bit BIP
 *      pair, pairwise/group CCMP-only
 *   2. plain WPA-PSK, PMF off, CCMP-only
 *   3. WPA-PSK with PMF on (ieee80211w=1, 128-bit BIP) for
 *      PMF-required transitional gateways that refuse rung 2
 * Pure WPA3 never enters the ladder (plain PSK cannot
 * associate there and offering it would be a downgrade). */
struct wifi_profile {
    const char *key_mgmt;
    const char *ieee80211w;
    const char *group_mgmt;
    const char *pairwise;
    const char *group;
};

static int wifi_profile_apply(const char *iface, const char *id,
                              const struct wifi_profile *p)
{
    const struct {
        const char *var;
        const char *val;
        const char *what;
    } fields[] = {
        {"key_mgmt", p->key_mgmt, "set key_mgmt"},
        {"ieee80211w", p->ieee80211w, "set pmf"},
        {"group_mgmt", p->group_mgmt, "set group_mgmt"},
        {"pairwise", p->pairwise, "set pairwise"},
        {"group", p->group, "set group"},
    };
    for (size_t i = 0; i < sizeof(fields) / sizeof(fields[0]); i++) {
        int rc = wpa_cli_ok(iface, fields[i].what,
                            (const char *[]){"set_network", id,
                                             fields[i].var,
                                             fields[i].val, NULL});
        if (rc != 0)
            return rc; /* 2 = wedged call: rung fails, ladder moves */
    }
    return wpa_cli_ok(iface, "save_config",
                      (const char *[]){"save_config", NULL});
}

static int cmd_net_wifi_connect(int argc, char **argv)
{
    if (argc < 5 || argc > 6)
        return usage();
    const char *ssid = argv[4];
    const char *psk = argc == 6 ? argv[5] : NULL;
    if (strlen(ssid) == 0 || strlen(ssid) > 32) {
        fprintf(stderr, "error: ssid must be 1-32 characters\n");
        return 1;
    }
    if (psk && (strlen(psk) < 8 || strlen(psk) > 63)) {
        fprintf(stderr, "error: password must be 8-63 characters\n");
        return 1;
    }
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface))) {
        printf("wifi: unavailable (no wireless interface)\n");
        return 1;
    }
    if (wifi_iface_up(iface) == 0) {
        fprintf(stderr, "error: wifi is off — run `sevyn net wifi on` first\n");
        return 1;
    }
    if (wifi_ensure_supplicant(iface) != 0)
        return 1;
    /* Hold the connect flock for the whole attempt (quiesce,
     * AKM scan, ladder, DHCP): scans from other surfaces defer
     * while it is held, and a second connect fails fast. */
    if (!wifi_connect_lock_try())
        return 1;
    /* Quiesce a stuck attempt before doing anything else.
     *
     * xfinity, 2026-12-13: after the failed Jamaica attempts, the
     * open xfinitywifi network — which had always connected —
     * started failing with the same "association timed out". A
     * failed select leaves that network selected and enabled, so
     * the supplicant retries it indefinitely: the next connect's
     * scan is answered FAIL-BUSY and its association competes
     * with the retry loop. If the supplicant is mid-attempt
     * (authenticating/associating/handshaking) on anything, it is
     * by definition not connected — disconnect it and let it
     * settle before scanning. A COMPLETED connection to another
     * network is left alone (background scan + select switches
     * cleanly), and COMPLETED on the target is already done. */
    {
        char cur_state[64] = "", cur_ssid[64] = "";
        wifi_current(iface, cur_state, sizeof(cur_state), cur_ssid,
                     sizeof(cur_ssid));
        if (strcmp(cur_state, "COMPLETED") == 0 &&
            strcmp(cur_ssid, ssid) == 0) {
            char name[IFNAMSIZ] = "";
            char addr[INET_ADDRSTRLEN] = "";
            first_up_iface(name, sizeof(name), addr, sizeof(addr));
            printf("connected: %s\n", ssid);
            printf("address: %s\n", addr[0] ? addr : "none");
            return 0;
        }
        if (strcmp(cur_state, "AUTHENTICATING") == 0 ||
            strcmp(cur_state, "ASSOCIATING") == 0 ||
            strcmp(cur_state, "ASSOCIATED") == 0 ||
            strcmp(cur_state, "4WAY_HANDSHAKE") == 0 ||
            strcmp(cur_state, "GROUP_HANDSHAKE") == 0) {
            wifi_disconnect_quiet(iface);
            for (int i = 0; i < 3; i++) {
                sleep(1);
                wifi_current(iface, cur_state, sizeof(cur_state),
                             cur_ssid, sizeof(cur_ssid));
                if (strcmp(cur_state, "DISCONNECTED") == 0 ||
                    strcmp(cur_state, "INACTIVE") == 0 ||
                    strcmp(cur_state, "SCANNING") == 0)
                    break;
            }
        }
    }
    /* The AKM, from a fresh scan (the authority — not the UI's
     * possibly-stale scan). "unknown" when the SSID is not in range
     * (hidden network, or out of range). */
    char akm[16] = "";
    int akm_known = wifi_scan_akm(iface, ssid, akm, sizeof(akm));
    if (!akm_known)
        snprintf(akm, sizeof(akm), "unknown");
    int secured = strcmp(akm, "wpa2") == 0 ||
                  strcmp(akm, "wpa3") == 0 ||
                  strcmp(akm, "transitional") == 0 ||
                  strcmp(akm, "wep") == 0 ||
                  /* "unknown" counts as secured: the scan missed the
                   * SSID, so the AKM is unproven. A password-less
                   * connect must be refused unless the AKM is
                   * positively "open" — otherwise a scan miss on a
                   * secured SSID reopens the open-entry trap (the
                   * connect saves an OPEN entry for it). The cost
                   * is a hidden open network can no longer connect
                   * password-less; hidden open networks are rare,
                   * and the trap is the worse failure. */
                  strcmp(akm, "unknown") == 0;
    if (strcmp(akm, "wep") == 0) {
        fprintf(stderr, "error: WEP networks are not supported (%s)\n", ssid);
        return 1;
    }
    char id[16] = "";
    int saved = wifi_find_network_id(iface, ssid, id, sizeof(id));
    /* No password given: a saved entry with a stored PSK reconnects
     * on its own credentials (the dropdown's known-network tap);
     * without one, a secured network needs a password — refusing
     * here is what closes the open-entry trap (the old code took
     * the no-psk branch, set key_mgmt NONE, saved an OPEN entry for
     * the secured SSID, and every later correct-password attempt
     * reused that entry and timed out). */
    int stored_psk = saved && wifi_network_has_psk(iface, id);
    if (!psk && !stored_psk && secured) {
        fprintf(stderr, "error: password required for %s\n", ssid);
        return 1;
    }
    if (!saved) {
        char *out = NULL;
        if (wpa_cli(iface, &out, (const char *[]){"add_network", NULL}) != 0) {
            free(out);
            fprintf(stderr, "error: add_network failed\n");
            return 1;
        }
        /* add_network prints the new id alone ("0"). */
        char *nl = strchr(out, '\n');
        size_t idlen = nl ? (size_t)(nl - out) : strlen(out);
        if (idlen == 0 || idlen >= sizeof(id)) {
            free(out);
            fprintf(stderr, "error: add_network returned no id\n");
            return 1;
        }
        memcpy(id, out, idlen);
        id[idlen] = '\0';
        free(out);
    }
    char esc[128], val[256];
    wifi_escape(ssid, esc, sizeof(esc));
    /* wpa_cli's set_network needs three arguments (id, variable,
     * value). Passing "ssid \"...\"" as one element makes wpa_cli
     * reject the command before it ever reaches the supplicant. */
    snprintf(val, sizeof(val), "\"%s\"", esc);
    if (wpa_cli_ok(iface, "set ssid",
                    (const char *[]){"set_network", id, "ssid", val,
                                     NULL}) != 0)
        return 1;
    /* key_mgmt is set EXPLICITLY on every connect — never inherited
     * from the saved entry. That is the fix for the open-entry trap:
     * a saved entry with key_mgmt=NONE (created by any password-less
     * connect) used to make the supplicant ignore the PSK and do an
     * open association the WPA2 AP rejects.
     *
     * Jamaica test (2026-12-11, Kevon-approved) forced a complete
     * pure WPA2-PSK profile for EVERY secured connect to test
     * whether offering SAE was why EAPOL-Key Message 1 never
     * arrived. That test has run its course: on 2026-12-13 the
     * stage-aware error (see the wait loop) showed Message 1 DOES
     * arrive and the AP then ends the handshake — consistent with
     * a transitional WPA2/WPA3 gateway refusing a PMF-off,
     * PSK-only client, with the refusal masquerading as a wrong
     * password. So the profile is AKM-aware again, from the fresh
     * scan: transitional / WPA3 / unknown offer "WPA-PSK SAE" with
     * ieee80211w=1 (PMF optional — required for SAE, tolerated by
     * PSK) and sae_password alongside psk; positively-WPA2 keeps
     * plain WPA-PSK with PMF off. "unknown" (scan missed the SSID)
     * offers both: the supplicant picks the AKM the AP actually
     * advertises, and a WPA2-only AP simply never selects SAE.
     * proto/pairwise/group/auth_alg are still written explicitly
     * so no stale saved-entry values ride along. Open networks
     * are unchanged (key_mgmt NONE, no profile fields written).
     */
    /* A positively-open AKM wins over any stored PSK: a saved
     * entry that somehow holds a password (typed at a prompt for
     * an open SSID, or left by an older entry) must not force
     * WPA-PSK onto an open AP — that association can only time
     * out. The stored PSK is simply not used for open networks. */
    int open_network = strcmp(akm, "open") == 0;
    int use_psk = !open_network && (psk || stored_psk);
    /* W4: only offer SAE when a sae_password will actually be in
     * place — set below from a password argument, or already
     * stamped on the saved entry. A stored-PSK reconnect whose
     * entry predates sae_password stamping used to offer an SAE
     * half with nothing to authenticate with; fall back to plain
     * WPA-PSK (the AKM a transitional AP also advertises)
     * instead. Re-entering the password stamps sae_password and
     * restores the SAE offer. */
    int stored_sae = saved && !psk && use_psk &&
                     strcmp(akm, "wpa2") != 0 &&
                     wifi_network_has_field(iface, id,
                                            "sae_password");
    int offer_sae = use_psk && strcmp(akm, "wpa2") != 0 &&
                    (psk || stored_sae);
    const char *key_mgmt =
        offer_sae ? "WPA-PSK SAE" : use_psk ? "WPA-PSK" : "NONE";
    if (wpa_cli_ok(iface, "set key_mgmt",
                    (const char *[]){"set_network", id, "key_mgmt",
                                     key_mgmt, NULL}) != 0)
        return 1;
    /* Never inherit a pinned BSSID from the saved entry: the AP
     * it names may be gone (extender replaced, band steering),
     * and a pinned-but-absent BSSID associates with nothing. */
    if (wpa_cli_ok(iface, "set bssid",
                    (const char *[]){"set_network", id, "bssid", "any",
                                     NULL}) != 0)
        return 1;
    /* Ladder eligibility: transitional/unknown secured only.
     * Rung 1 is hard-capped (128-bit BIP, CCMP-only) even when
     * iw claims 256-bit BIP / GCMP — Jamaica 2026-12-16 still
     * stalled after M4 with the exotic offers on the table, and
     * a transitional AP must accept the plain offers. Pure
     * WPA3 keeps the driver-capped list (a BIP-256-only AP
     * must stay joinable); pairwise is CCMP-only for all
     * secured profiles below. */
    int ladder_eligible = use_psk &&
                          (strcmp(akm, "transitional") == 0 ||
                           strcmp(akm, "unknown") == 0);
    char group_mgmt_buf[96] = "AES-128-CMAC BIP-GMAC-128";
    if (use_psk && !ladder_eligible)
        wifi_group_mgmt_ciphers(iface, group_mgmt_buf,
                                sizeof(group_mgmt_buf));
    /* Pairwise CCMP-only on EVERY secured profile, not just
     * the ladder (Jamaica PTK round, 2026-12-17: secured
     * Wi-Fi fails on both the GF65 and the MacBook, open
     * networks work — never hand any driver a GCMP/TKIP
     * pairwise key it may refuse to install; CCMP is the
     * mandatory RSN pairwise cipher, a GCMP-only AP is the
     * accepted loss). Group keeps TKIP acceptable: the AP
     * picks the group cipher, an older extender may run a
     * TKIP group cipher, and refusing it at profile level
     * fails the GTK install on every rung identically
     * (Jamaica round 3 audit). */
    struct wifi_profile initial_profile = {
        key_mgmt, offer_sae ? "1" : "0", group_mgmt_buf,
        "CCMP", "CCMP TKIP",
    };
    if (use_psk) {
        const struct {
            const char *var;
            const char *val;
            const char *what;
        } profile[] = {
            {"ieee80211w", initial_profile.ieee80211w, "set pmf"},
            {"proto", "RSN", "set proto"},
            {"pairwise", initial_profile.pairwise, "set pairwise"},
            {"group", initial_profile.group, "set group"},
            {"group_mgmt", initial_profile.group_mgmt,
             "set group_mgmt"},
            {"auth_alg", "OPEN", "set auth_alg"},
        };
        for (size_t i = 0; i < sizeof(profile) / sizeof(profile[0]);
             i++) {
            if (wpa_cli_ok(iface, profile[i].what,
                            (const char *[]){"set_network", id,
                                             profile[i].var,
                                             profile[i].val,
                                             NULL}) != 0)
                return 1;
        }
    }
    if (!use_psk) {
        /* Clear the secured-profile fields a reused entry may
         * carry (PMF on, non-open auth) so the open association
         * is exactly open. */
        static const struct {
            const char *var;
            const char *val;
            const char *what;
        } open_profile[] = {
            {"ieee80211w", "0", "set pmf"},
            {"auth_alg", "OPEN", "set auth_alg"},
        };
        for (size_t i = 0;
             i < sizeof(open_profile) / sizeof(open_profile[0]);
             i++) {
            if (wpa_cli_ok(iface, open_profile[i].what,
                            (const char *[]){"set_network", id,
                                             open_profile[i].var,
                                             open_profile[i].val,
                                             NULL}) != 0)
                return 1;
        }
    }
    /* Same three-argument shape as the ssid call above. Only when a
     * password was given — a stored PSK is left in place. */
    if (psk && !open_network) {
        wifi_escape(psk, esc, sizeof(esc));
        snprintf(val, sizeof(val), "\"%s\"", esc);
        if (wpa_cli_ok(iface, "set key",
                        (const char *[]){"set_network", id, "psk", val,
                                         NULL}) != 0)
            return 1;
        /* SAE derives its own keys from the passphrase; without
         * sae_password the SAE half of a transitional offer has
         * nothing to authenticate with. A stored-PSK reconnect
         * (no password argument) leaves any previously stamped
         * sae_password in place, and the PSK AKM remains offered
         * either way. */
        if (offer_sae &&
            wpa_cli_ok(iface, "set sae_password",
                        (const char *[]){"set_network", id,
                                         "sae_password", val,
                                         NULL}) != 0)
            return 1;
    }
    /* Every mutating step is checked (wpa_cli_ok: exit 0 AND an "OK"
     * reply) and named on failure — the old code ignored the return
     * of enable/save/select entirely and checked only the exit code
     * of the set calls, so a failed step surfaced only as the
     * generic "association timed out" 30 s later. */
    if (wpa_cli_ok(iface, "enable_network",
                    (const char *[]){"enable_network", id, NULL}) != 0)
        return 1;
    if (wpa_cli_ok(iface, "save_config",
                    (const char *[]){"save_config", NULL}) != 0)
        return 1;
    /* Wait for association (up to ~30 s per attempt — the host
     * gives connect a 150 s exec deadline: scan + ladder rungs
     * + DHCP + margin), then DHCP on the wifi interface — association
     * alone gives no address.
     *
     * The wait reads two sources: `wpa_cli status` for the state
     * machine's furthest stage, and the supplicant log delta for
     * the events status cannot express (EAPOL-Key messages 1/3/4,
     * IGTK/GTK install failure, AUTH/ASSOC-REJECT status codes,
     * DISCONNECTED reason).
     *
     * Fail fast only on definitive evidence: an AUTH/ASSOC-REJECT,
     * an IGTK/GTK install failure, the supplicant's own
     * handshake-failed line before Message 3, a disconnect
     * reason 15 after Message 1 but before Message 3, a
     * disconnect after Message 4 was sent, or two full
     * handshake->SCANNING/DISCONNECTED cycles.
     *
     * M3-stall ladder (Jamaica, 2026-12-13/15/16): Message 3
     * received proves the password correct. On a transitional
     * or unknown-AKM network, walk the ladder in
     * wifi_profile: SAE/PMF capped -> plain PSK PMF-off ->
     * PSK PMF-on. A stored-PSK entry without sae_password
     * starts at the plain rung, so its ladder is plain ->
     * PMF-on. Never on a pure-WPA3 network, and never when
     * the password was actually refused (no Message 3). */
    int wait_s = ladder_eligible ? 20 : 30;
    const char *wait_env = getenv("SEVYN_WIFI_CONNECT_WAIT_S");
    if (wait_env && atoi(wait_env) > 0)
        wait_s = atoi(wait_env);
    static const struct wifi_profile plain_profile = {
        "WPA-PSK", "0", "AES-128-CMAC BIP-GMAC-128", "CCMP",
        "CCMP TKIP",
    };
    static const struct wifi_profile pmf_psk_profile = {
        "WPA-PSK", "1", "AES-128-CMAC BIP-GMAC-128", "CCMP",
        "CCMP TKIP",
    };
    /* Rungs after the initial profile, in order. */
    const struct wifi_profile *ladder[2];
    int ladder_len = 0;
    if (ladder_eligible && offer_sae) {
        ladder[ladder_len++] = &plain_profile;
        ladder[ladder_len++] = &pmf_psk_profile;
    } else if (ladder_eligible) {
        ladder[ladder_len++] = &pmf_psk_profile;
    }
    int associated = 0;
    struct wifi_attempt attempt;
    /* Evidence aggregated across ladder rungs for the final
     * report: rung 3 stalling differently must not erase rung
     * 1's PTK-install verdict (Jamaica round 3 audit — the
     * report read only the last rung, so the definitive line
     * could vanish from the verdict the user sees). */
    struct wifi_attempt total;
    memset(&total, 0, sizeof(total));
    total.disconnect_reason = -1;
    total.m4_disconnect_reason = -1;
    total.auth_reject_status = -1;
    total.assoc_reject_status = -1;
    total.ptk_alg = -1;
    total.ptk_keylen = -1;
    for (int pass = 0; pass < 1 + ladder_len && !associated;
         pass++) {
        /* Evidence starts here: log lines from before this
         * attempt must not be read as its verdict. */
        memset(&attempt, 0, sizeof(attempt));
        attempt.log_offset = wifi_log_size();
        attempt.disconnect_reason = -1;
        attempt.m4_disconnect_reason = -1;
        attempt.auth_reject_status = -1;
        attempt.assoc_reject_status = -1;
        attempt.ptk_alg = -1;
        attempt.ptk_keylen = -1;
        /* Apply this rung's profile before selecting it (saved
         * before select: the saved profile is whichever rung
         * actually connects). A wedged control call here fails
         * THIS rung and the ladder moves to the next profile
         * instead of aborting the attempt (2026-12-16). */
        if (pass > 0) {
            int arc = wifi_profile_apply(iface, id, ladder[pass - 1]);
            if (arc == 2 && pass < ladder_len) {
                const struct wifi_profile *next = ladder[pass];
                fprintf(stderr,
                        "note: %s profile step wedged (wpa_cli "
                        "timeout); retrying with %s, PMF %s "
                        "(ladder step %d of %d)\n",
                        ssid, next->key_mgmt,
                        strcmp(next->ieee80211w, "1") == 0 ? "on"
                                                           : "off",
                        pass + 2, ladder_len + 1);
                continue;
            }
            if (arc != 0) {
                if (arc == 2)
                    attempt.ctrl_wedged = 1;
                wifi_profile_apply(iface, id, &initial_profile);
                wifi_attempt_report(&attempt, ssid);
                return 1;
            }
        }
        /* Clear the BSSID ignore list before selecting — at
         * connect start and between ladder rungs. A failed
         * attempt temp-disables the network (WRONG_KEY, 30-60 s)
         * and ignores the BSSID (60 s at count 3, Jamaica
         * 2026-12-16 photo). select_network clears the
         * temp-disable itself, but nothing clears the ignore
         * list: the next rung would skip the very BSSID that
         * just proved the password at Message 3 and either
         * wander to another BSSID/band or stall out its wait
         * behind the ignore timeout and the consecutive-failure
         * scan backoff. Best effort: an old supplicant without
         * the command must not fail the connect. */
        {
            char *ignored = NULL;
            wpa_cli(iface, &ignored,
                    (const char *[]){"blacklist", "clear", NULL});
            free(ignored);
        }
        {
            int src = wpa_cli_ok(iface, "select_network",
                                 (const char *[]){"select_network",
                                                  id, NULL});
            if (src == 2) {
                /* Wedged select: fail this rung, not the
                 * attempt — walk to the next profile. */
                attempt.ctrl_wedged = 1;
                if (pass < ladder_len) {
                    const struct wifi_profile *next = ladder[pass];
                    fprintf(stderr,
                            "note: %s select wedged (wpa_cli "
                            "timeout); retrying with %s, PMF %s "
                            "(ladder step %d of %d)\n",
                            ssid, next->key_mgmt,
                            strcmp(next->ieee80211w, "1") == 0
                                ? "on"
                                : "off",
                            pass + 2, ladder_len + 1);
                    continue;
                }
                if (pass > 0)
                    wifi_profile_apply(iface, id, &initial_profile);
                wifi_attempt_report(&attempt, ssid);
                return 1;
            }
            if (src != 0)
                return 1;
        }
        int was_attempting = 0;
        int definitive = 0;
        char prev_state[64] = "";
        for (int i = 0; i < wait_s && !associated && !definitive;
             i++) {
            sleep(1);
            wifi_attempt_scan_log(&attempt);
            char *out = NULL;
            int status_rc = wpa_cli(iface, &out,
                                    (const char *[]){"status",
                                                     NULL});
            if (status_rc == 124)
                attempt.ctrl_wedged = 1;
            if (status_rc == 0) {
                char state[64] = "";
                wpa_status_field_into(out, "wpa_state", state,
                                      sizeof(state));
                if (state[0])
                    snprintf(attempt.last_state,
                             sizeof(attempt.last_state), "%s",
                             state);
                wpa_status_field_into(out, "bssid", attempt.bssid,
                                      sizeof(attempt.bssid));
                /* COMPLETED only counts on the target SSID. */
                char cur_ssid[64] = "";
                wpa_status_field_into(out, "ssid", cur_ssid,
                                      sizeof(cur_ssid));
                if (strcmp(state, "COMPLETED") == 0 &&
                    (cur_ssid[0] == '\0' ||
                     strcmp(cur_ssid, ssid) == 0))
                    associated = 1;
                else if (strcmp(state, "AUTHENTICATING") == 0)
                    attempt.saw_authenticating = 1;
                else if (strcmp(state, "ASSOCIATING") == 0)
                    attempt.saw_associating = 1;
                else if (strcmp(state, "ASSOCIATED") == 0 ||
                         strcmp(state, "4WAY_HANDSHAKE") == 0 ||
                         strcmp(state, "GROUP_HANDSHAKE") == 0)
                    attempt.saw_4way = 1;
                int attempting = attempt.saw_authenticating ||
                                 attempt.saw_associating ||
                                 attempt.saw_4way;
                /* A deauth straight to rescan never shows
                 * DISCONNECTED at a 1 s poll (Jamaica
                 * 2026-12-16: M4 sent, last state SCANNING) —
                 * count 4WAY/GROUP -> SCANNING/DISCONNECTED
                 * as a failed cycle too, once per drop. */
                int prev_handshake =
                    strcmp(prev_state, "4WAY_HANDSHAKE") == 0 ||
                    strcmp(prev_state, "GROUP_HANDSHAKE") == 0;
                int dropped =
                    strcmp(state, "SCANNING") == 0 ||
                    strcmp(state, "DISCONNECTED") == 0;
                if (prev_handshake && dropped) {
                    attempt.disconnect_cycles++;
                    was_attempting = 0;
                } else if (was_attempting &&
                           strcmp(state, "DISCONNECTED") == 0) {
                    attempt.disconnect_cycles++;
                    was_attempting = 0;
                } else if (attempting && !dropped) {
                    was_attempting = 1;
                }
                if (state[0])
                    snprintf(prev_state, sizeof(prev_state), "%s",
                             state);
            }
            free(out);
            if (associated)
                break;
            wifi_attempt_scan_log(&attempt);
            if (attempt.ctrl_wedged ||
                attempt.auth_reject_status >= 0 ||
                attempt.assoc_reject_status >= 0 ||
                attempt.igtk_failed || attempt.gtk_failed ||
                attempt.ptk_failed ||
                (attempt.psk_failed && !attempt.saw_m3) ||
                (attempt.saw_m1 && !attempt.saw_m3 &&
                 attempt.disconnect_reason == 15) ||
                attempt.m4_disconnect_reason >= 0 ||
                attempt.disconnect_cycles >= 2)
                definitive = 1;
        }
        if (associated)
            break;
        wifi_attempt_scan_log(&attempt);
        /* Fold this rung into the aggregate verdict evidence. */
        total.saw_authenticating |= attempt.saw_authenticating;
        total.saw_associating |= attempt.saw_associating;
        total.saw_4way |= attempt.saw_4way;
        total.saw_m1 |= attempt.saw_m1;
        total.saw_m3 |= attempt.saw_m3;
        total.saw_m4_sent |= attempt.saw_m4_sent;
        total.igtk_failed |= attempt.igtk_failed;
        total.gtk_failed |= attempt.gtk_failed;
        total.ptk_failed |= attempt.ptk_failed;
        if (attempt.ptk_alg >= 0) {
            total.ptk_alg = attempt.ptk_alg;
            total.ptk_keylen = attempt.ptk_keylen;
        }
        total.psk_failed |= attempt.psk_failed;
        total.ctrl_wedged |= attempt.ctrl_wedged;
        if (attempt.disconnect_reason >= 0)
            total.disconnect_reason = attempt.disconnect_reason;
        if (attempt.m4_disconnect_reason >= 0)
            total.m4_disconnect_reason =
                attempt.m4_disconnect_reason;
        if (attempt.auth_reject_status >= 0)
            total.auth_reject_status = attempt.auth_reject_status;
        if (attempt.assoc_reject_status >= 0)
            total.assoc_reject_status =
                attempt.assoc_reject_status;
        if (attempt.last_state[0])
            snprintf(total.last_state, sizeof(total.last_state),
                     "%s", attempt.last_state);
        /* Quiesce: a failed select left selected is retried
         * indefinitely and poisons the next connect. */
        wifi_disconnect_quiet(iface);
        int m3_stall = attempt.saw_m3 || attempt.igtk_failed ||
                       attempt.gtk_failed || attempt.ptk_failed ||
                       attempt.ctrl_wedged;
        if (!m3_stall || pass >= ladder_len) {
            /* Ladder exhausted (or never eligible): restore
             * the initial profile so the saved entry is not
             * left on a rung that never connected. Best
             * effort — the report below is the verdict. */
            if (pass > 0)
                wifi_profile_apply(iface, id, &initial_profile);
            wifi_attempt_report(&total, ssid);
            return 1;
        }
        const struct wifi_profile *next = ladder[pass];
        if (attempt.ctrl_wedged && !attempt.saw_m3)
            fprintf(stderr,
                    "note: %s control call wedged (wpa_cli "
                    "timeout); retrying with %s, PMF %s "
                    "(ladder step %d of %d)\n",
                    ssid, next->key_mgmt,
                    strcmp(next->ieee80211w, "1") == 0 ? "on" : "off",
                    pass + 2, ladder_len + 1);
        else if (attempt.ptk_failed && attempt.ptk_alg >= 0 &&
                 attempt.ptk_keylen >= 0)
            fprintf(stderr,
                    "note: %s reached message 3 (password "
                    "accepted) then the pairwise key (PTK) "
                    "install was refused (alg=%d keylen=%d); "
                    "retrying with %s, PMF %s "
                    "(ladder step %d of %d)\n",
                    ssid, attempt.ptk_alg, attempt.ptk_keylen,
                    next->key_mgmt,
                    strcmp(next->ieee80211w, "1") == 0 ? "on" : "off",
                    pass + 2, ladder_len + 1);
        else
            /* Name what this rung actually proved — the old
             * note said "group-key/PMF" even when the PTK
             * install was refused, sending diagnosis down the
             * wrong path (Jamaica round 3). */
            fprintf(stderr,
                    "note: %s reached message 3 (password "
                    "accepted) then %s; retrying with %s, PMF %s "
                    "(ladder step %d of %d)\n",
                    ssid,
                    attempt.ptk_failed
                        ? "the pairwise key (PTK) install was refused"
                    : attempt.igtk_failed
                        ? "the IGTK (PMF group key) install was refused"
                    : attempt.gtk_failed
                        ? "the group key (GTK) install was refused"
                    : attempt.m4_disconnect_reason >= 0
                        ? "disconnected after message 4 was sent"
                        : "stalled",
                    next->key_mgmt,
                    strcmp(next->ieee80211w, "1") == 0 ? "on" : "off",
                    pass + 2, ladder_len + 1);
        /* The next rung's profile is applied at the top of
         * the next pass, before its select. */
    }
    if (!associated) {
        wifi_attempt_report(&total, ssid);
        return 1;
    }
    /* DHCP: the shared lease round (dhcp_renew_iface above). */
    int dhcp_rc = dhcp_renew_iface(iface);
    if (dhcp_rc != 0) {
        cmd_net_announce();
        fprintf(stderr,
                "error: associated with %s but DHCP got no lease "
                "(DHCP exit %d after retry) — no address, not "
                "connected\n",
                ssid, dhcp_rc);
        return 1;
    }
    cmd_net_announce();
    char name[IFNAMSIZ] = "";
    char addr[INET_ADDRSTRLEN] = "";
    first_up_iface(name, sizeof(name), addr, sizeof(addr));
    printf("connected: %s\n", ssid);
    printf("address: %s\n", addr[0] ? addr : "none");
    return 0;
}

static int cmd_net_wifi_disconnect(void)
{
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface))) {
        printf("wifi: unavailable (no wireless interface)\n");
        return 1;
    }
    if (wifi_iface_up(iface) == 0) {
        printf("disconnected\n");
        return 0;
    }
    if (wifi_ensure_supplicant(iface) != 0)
        return 1;
    if (wpa_cli_ok(iface, "disconnect",
                    (const char *[]){"disconnect", NULL}) != 0)
        return 1;
    cmd_net_announce();
    printf("disconnected\n");
    return 0;
}

static int cmd_net_wifi_forget(const char *ssid)
{
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface))) {
        printf("wifi: unavailable (no wireless interface)\n");
        return 1;
    }
    if (wifi_iface_up(iface) == 0) {
        fprintf(stderr, "error: wifi is off — run `sevyn net wifi on` first\n");
        return 1;
    }
    if (wifi_ensure_supplicant(iface) != 0)
        return 1;
    /* The shared matcher (the old one required a leading quote in
     * list_networks output and could never match a normal SSID —
     * the supplicant prints SSIDs bare). */
    char id[16] = "";
    if (!wifi_find_network_id(iface, ssid, id, sizeof(id))) {
        printf("error: no saved network %s\n", ssid);
        return 1;
    }
    if (wpa_cli_ok(iface, "remove_network",
                    (const char *[]){"remove_network", id, NULL}) != 0)
        return 1;
    if (wpa_cli_ok(iface, "save_config",
                    (const char *[]){"save_config", NULL}) != 0)
        return 1;
    printf("forgotten: %s\n", ssid);
    return 0;
}

/* `sevyn net wifi saved` — one saved SSID per line, from
 * list_networks (the header line is skipped). The dropdown's
 * "Known Networks" section and Settings' known marking read this. */
static int cmd_net_wifi_saved(void)
{
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface))) {
        printf("wifi: unavailable (no wireless interface)\n");
        return 1;
    }
    if (wifi_iface_up(iface) == 0) {
        fprintf(stderr, "error: wifi is off — run `sevyn net wifi on` first\n");
        return 1;
    }
    if (wifi_ensure_supplicant(iface) != 0)
        return 1;
    char *out = NULL;
    if (wpa_cli(iface, &out,
                (const char *[]){"list_networks", NULL}) != 0) {
        free(out);
        fprintf(stderr, "error: list_networks failed\n");
        return 1;
    }
    char *save = NULL;
    char *line = strtok_r(out, "\n", &save);
    while (line) {
        if (strncmp(line, "network id", 10) != 0) {
            char *tab = strchr(line, '\t');
            if (tab) {
                char *end = strchr(tab + 1, '\t');
                size_t slen = end ? (size_t)(end - (tab + 1))
                                  : strlen(tab + 1);
                if (slen > 0)
                    printf("%.*s\n", (int)slen, tab + 1);
            }
        }
        line = strtok_r(NULL, "\n", &save);
    }
    free(out);
    return 0;
}

/* `sevyn net wifi off` — terminate the supplicant and bring the
 * interface down. `on` reverses it. The IFF_UP flag is the radio
 * state (no marker file); status reports "off" while it is down and
 * does not restart the supplicant. */
static int cmd_net_wifi_off(void)
{
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface))) {
        printf("wifi: unavailable (no wireless interface)\n");
        return 1;
    }
    if (wifi_iface_up(iface) == 0) {
        printf("wifi: off\n");
        return 0;
    }
    /* terminate: the daemon replies OK, then exits — a lost reply
     * is fine here, so the plain call (not wpa_cli_ok). The ping
     * afterwards proves the daemon is gone. */
    char *out = NULL;
    wpa_cli(iface, &out, (const char *[]){"terminate", NULL});
    free(out);
    out = NULL;
    if (wpa_cli(iface, &out, (const char *[]){"ping", NULL}) == 0 &&
        out && strncmp(out, "PONG", 4) == 0) {
        free(out);
        fprintf(stderr, "error: wpa_supplicant did not stop\n");
        return 1;
    }
    free(out);
    if (wifi_iface_set_up(iface, 0) != 0) {
        fprintf(stderr, "error: could not bring %s down\n", iface);
        return 1;
    }
    cmd_net_announce();
    printf("wifi: off\n");
    return 0;
}

static int cmd_net_wifi_on(void)
{
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface))) {
        printf("wifi: unavailable (no wireless interface)\n");
        return 1;
    }
    if (wifi_iface_up(iface) == 1) {
        printf("wifi: on\n");
        return 0;
    }
    if (wifi_iface_set_up(iface, 1) != 0) {
        fprintf(stderr, "error: could not bring %s up\n", iface);
        return 1;
    }
    if (wifi_ensure_supplicant(iface) != 0)
        return 1;
    cmd_net_announce();
    printf("wifi: on\n");
    return 0;
}

/* `sevyn net wifi log [n]` / `log raw [n]` / `log grep <pat> [n]`
 * — the supplicant debug log, readable.
 *
 * The daemon runs -dd (the EAPOL-Key stage lines the connect
 * verdict reads only exist at that level), so the raw tail is
 * drowned in scan bookkeeping: BSS flush_by_age / add / remove,
 * nl80211 survey dumps, P2P noise, EAPOL Session-Id polls
 * (Jamaica, 2026-12-17: a 200-line tail photo was ALL
 * flush_by_age — the PTK/Key-negotiation/DISCONNECTED lines
 * that settle the failure were pages above it, and the
 * Terminal has no shell, so there was no grep to reach them).
 * Default `log` therefore prints the last n SIGNAL lines
 * (association/handshake/key/disconnect events); `log raw`
 * keeps the old unfiltered tail; `log grep <pat>` is the
 * missing grep — substring, case-insensitive, `|` separates
 * alternatives, e.g.
 *   sevyn net wifi log grep "PTK|Key negotiation|DISCONNECTED"
 * Read-only; no -K, so no keys or passwords in the log.
 * Exit 1 when there is no log file yet. */
static int wifi_log_line_is_signal(const char *line)
{
    static const char *const keep[] = {
        "CTRL-EVENT-", "EAPOL", "WPA:", "Trying to associate",
        "Associated with", "Authentication with",
        "CTRL-IFACE", "deauth", "Deauth", "TEMP-DISABLED",
        "CONN_FAILED", "Key negotiation", "PTK", "GTK",
        "IGTK", "SAE", "assoc", "Assoc", "auth", "Auth",
        "DISCONNECTED", "CONNECTED", "SCAN-RESULTS",
        "selected network", "Select network", "bssid=",
        NULL,
    };
    static const char *const drop[] = {
        "BSS:", "flush_by_age", "nl80211:", "P2P:",
        "EAPOL: EAP Session-Id", "scan results",
        "Scan results", "CTRL-IFACE monitor",
        "CTRL-IFACE global", "wpa_driver_nl80211",
        "nl80211: survey", "Off-channel", "off-channel",
        NULL,
    };
    for (int i = 0; drop[i]; i++)
        if (strstr(line, drop[i]))
            return 0;
    for (int i = 0; keep[i]; i++)
        if (strstr(line, keep[i]))
            return 1;
    return 0;
}

/* Case-insensitive substring; `|` in pat = alternatives. */
static int wifi_log_line_matches(const char *line, const char *pat)
{
    char buf[256];
    snprintf(buf, sizeof(buf), "%s", pat);
    for (char *alt = strtok(buf, "|"); alt;
         alt = strtok(NULL, "|")) {
        size_t alen = strlen(alt);
        if (alen == 0)
            continue;
        for (const char *p = line; *p; p++) {
            size_t i = 0;
            while (i < alen && p[i] &&
                   tolower((unsigned char)p[i]) ==
                       tolower((unsigned char)alt[i]))
                i++;
            if (i == alen)
                return 1;
        }
    }
    return 0;
}

static int cmd_net_wifi_log(int argc, char **argv)
{
    long n = 200;
    int raw = 0;
    const char *grep_pat = NULL;
    int argi = 4;
    if (argi < argc && strcmp(argv[argi], "raw") == 0) {
        raw = 1;
        argi++;
    } else if (argi < argc && strcmp(argv[argi], "grep") == 0) {
        argi++;
        if (argi >= argc) {
            fprintf(stderr,
                    "error: log grep needs a pattern, e.g. "
                    "sevyn net wifi log grep \"PTK|DISCONNECTED\"\n");
            return 1;
        }
        grep_pat = argv[argi++];
    }
    if (argi < argc) {
        char *end = NULL;
        n = strtol(argv[argi], &end, 10);
        if (!end || *end || n < 1 || n > 1000) {
            fprintf(stderr, "error: log lines must be 1-1000\n");
            return 1;
        }
        argi++;
    }
    if (argi != argc)
        return usage();
    FILE *f = fopen(wifi_log_path(), "r");
    if (!f) {
        fprintf(stderr, "error: no supplicant log at %s yet — run a wifi verb once, then retry\n",
                wifi_log_path());
        return 1;
    }
    /* Ring of the last n kept lines; each line capped so one
     * pathological line cannot grow memory without bound. */
    char **ring = calloc((size_t)n, sizeof *ring);
    if (!ring) {
        fclose(f);
        fprintf(stderr, "error: out of memory\n");
        return 1;
    }
    char buf[2048];
    long idx = 0, count = 0;
    while (fgets(buf, sizeof(buf), f)) {
        int keep_line = grep_pat
                            ? wifi_log_line_matches(buf, grep_pat)
                            : raw || wifi_log_line_is_signal(buf);
        if (!keep_line)
            continue;
        free(ring[idx]);
        ring[idx] = strdup(buf);
        if (!ring[idx])
            break;
        idx = (idx + 1) % n;
        count++;
    }
    fclose(f);
    long total = count < n ? count : n;
    long start = count < n ? 0 : idx;
    for (long i = 0; i < total; i++) {
        const char *line = ring[(start + i) % n];
        if (line)
            fputs(line, stdout);
    }
    if (count == 0)
        printf("wifi log: no %s lines yet (try `sevyn net wifi log raw`)\n",
               grep_pat ? "matching" : "signal");
    for (long i = 0; i < n; i++)
        free(ring[i]);
    free(ring);
    return 0;
}

/* ---- BCM4331 firmware assistant (2026-12-14) ------------------ */
/* The 2012 MacBook Pro's BCM4331 (14e4:4331) is driven by the
 * open in-kernel b43 driver, but its firmware is Broadcom-
 * proprietary: not in linux-firmware and not redistributable,
 * so SevynOS may not ship it in the image. Like Debian's
 * firmware-b43-installer, the user's own machine downloads the
 * Broadcom package (pinned SHA512, mirrors + USB import), the
 * shipped b43-fwcutter extracts it to /data/firmware/b43
 * (persistent, never in the image), and the chip is reprobed.
 * Honest limit: b43 on this chip is 2.4 GHz only, 54 Mbps
 * g-class, no 802.11n rates. */
#define B43_FW_SHA512 \
    "0144894fbbb5e8ebab6c423d9bd0f3249be94f2f468a50b8bf721a3b17f1f" \
    "6e57467c79e87abc8d136bfc92e701ed046885fead892e9a73efa5217d710311ae9"
static const char *const B43_FW_URLS[] = {
    "https://github.com/minios-linux/b43-firmware/releases/download/"
    "b43-firmware/broadcom-wl-6.30.163.46.tar.bz2",
    "https://www.lwfinger.com/b43-firmware/"
    "broadcom-wl-6.30.163.46.tar.bz2",
    NULL,
};
static const char *b43_fw_dir(void)
{
    return env_or("SEVYN_B43_FIRMWARE_DIR", "/data/firmware/b43");
}
/* PCI slot of a 14e4:4331 device, or 0. Test hook:
 * SEVYN_SYS_BUS_PCI points at a fake tree. */
static int b43_chip_slot(char *slot, size_t cap)
{
    DIR *d = opendir(env_or("SEVYN_SYS_BUS_PCI", "/sys/bus/pci/devices"));
    if (!d)
        return 0;
    struct dirent *e;
    int found = 0;
    while ((e = readdir(d)) != NULL) {
        if (e->d_name[0] == '.')
            continue;
        char path[1024], buf[64];
        int ok = 1;
        const char *want[2] = { "0x14e4", "0x4331" };
        const char *leaf[2] = { "vendor", "device" };
        for (int i = 0; i < 2 && ok; i++) {
            snprintf(path, sizeof(path), "%s/%s/%s",
                     env_or("SEVYN_SYS_BUS_PCI", "/sys/bus/pci/devices"),
                     e->d_name, leaf[i]);
            FILE *f = fopen(path, "r");
            if (!f || !fgets(buf, sizeof(buf), f))
                ok = 0;
            else {
                buf[strcspn(buf, " \t\r\n")] = '\0';
                if (strcasecmp(buf, want[i]) != 0)
                    ok = 0;
            }
            if (f)
                fclose(f);
        }
        if (ok && snprintf(slot, cap, "%s", e->d_name) < (int)cap) {
            found = 1;
            break;
        }
    }
    closedir(d);
    return found;
}
/* W1: "installed" means a COMPLETE extraction, not any stray
 * .fw file. A cutter run interrupted halfway (power loss, kill)
 * used to leave one .fw behind and every later status/install
 * reported firmware installed while b43 still could not load.
 * The sentinel is written only after extraction succeeds and
 * the required file(s) are present in the staging dir, and the
 * staging dir is renamed into place whole — so the live dir is
 * either the old complete set or the new complete set, never a
 * partial one. Required set: ucode29_mimo.fw is the file the
 * BCM4331 (core rev 29) load is known to need (the test
 * fixture's cutter output); the sentinel additionally proves
 * the cutter ran to completion over the whole package. */
#define B43_SENTINEL ".sevyn-b43-installed"
static const char *const B43_REQUIRED_FW[] = {"ucode29_mimo.fw", NULL};

static int b43_file_nonempty(const char *path)
{
    struct stat st;
    return stat(path, &st) == 0 && S_ISREG(st.st_mode) &&
           st.st_size > 0;
}

static int b43_dir_complete(const char *dir)
{
    char path[1200];
    snprintf(path, sizeof(path), "%s/%s", dir, B43_SENTINEL);
    if (!b43_file_nonempty(path))
        return 0;
    for (int i = 0; B43_REQUIRED_FW[i]; i++) {
        snprintf(path, sizeof(path), "%s/%s", dir,
                 B43_REQUIRED_FW[i]);
        if (!b43_file_nonempty(path))
            return 0;
    }
    return 1;
}

static int b43_firmware_installed(void)
{
    return b43_dir_complete(b43_fw_dir());
}

/* Recursive remove for the staging/old firmware dirs (never
 * follows symlinks). Best-effort: returns -1 if anything
 * survived. */
static int b43_remove_tree(const char *path)
{
    struct stat st;
    if (lstat(path, &st) != 0)
        return errno == ENOENT ? 0 : -1;
    if (!S_ISDIR(st.st_mode))
        return unlink(path) == 0 ? 0 : -1;
    DIR *d = opendir(path);
    if (!d)
        return -1;
    int rc = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") == 0 ||
            strcmp(e->d_name, "..") == 0)
            continue;
        char child[1200];
        if (snprintf(child, sizeof(child), "%s/%s", path,
                     e->d_name) >= (int)sizeof(child) ||
            b43_remove_tree(child) != 0)
            rc = -1;
    }
    closedir(d);
    if (rmdir(path) != 0)
        rc = -1;
    return rc;
}
static int cmd_net_wifi_firmware_status(void)
{
    char slot[64] = "";
    int chip = b43_chip_slot(slot, sizeof(slot));
    int fw = b43_firmware_installed();
    char iface[IFNAMSIZ] = "";
    int has_iface = wifi_iface(iface, sizeof(iface));
    printf("chip=%s slot=%s firmware=%s iface=%s needs_download=%s\n",
           chip ? "bcm4331" : "none", chip ? slot : "none",
           fw ? "installed" : "missing", has_iface ? iface : "none",
           (chip && !fw) ? "yes" : "no");
    if (chip && !fw)
        printf("Wi-Fi needs a Broadcom firmware download (2.4 GHz "
               "only on this chip). Run: sevyn net wifi firmware "
               "install\n");
    return 0;
}
static int b43_sha512_file(const char *path, char hex[129])
{
    FILE *f = fopen(path, "rb");
    if (!f)
        return -1;
    EVP_MD_CTX *md = EVP_MD_CTX_new();
    if (!md || EVP_DigestInit_ex(md, EVP_sha512(), NULL) != 1) {
        if (md)
            EVP_MD_CTX_free(md);
        fclose(f);
        return -1;
    }
    unsigned char buf[65536];
    size_t n;
    int rc = 0;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0)
        if (EVP_DigestUpdate(md, buf, n) != 1)
            rc = -1;
    if (ferror(f))
        rc = -1;
    unsigned char digest[64];
    unsigned int dlen = 0;
    if (rc == 0 && EVP_DigestFinal_ex(md, digest, &dlen) != 1)
        rc = -1;
    EVP_MD_CTX_free(md);
    fclose(f);
    if (rc != 0)
        return -1;
    ai_relay_hex(digest, dlen, hex);
    return 0;
}
/* Point the kernel firmware loader at /data/firmware and reprobe
 * the chip so b43 retries with firmware present. Best-effort:
 * on the test harness these sysfs writes simply fail. */
static void b43_reprobe(const char *slot)
{
    const char *fwroot = env_or("SEVYN_FIRMWARE_ROOT", "/data/firmware");
    FILE *f = fopen(env_or("SEVYN_FW_CLASS_PATH",
                           "/sys/module/firmware_class/parameters/path"),
                    "w");
    if (f) {
        fprintf(f, "%s", fwroot);
        fclose(f);
    }
    char path[1024];
    snprintf(path, sizeof(path), "%s/%s/driver/unbind",
             env_or("SEVYN_SYS_BUS_PCI", "/sys/bus/pci/devices"), slot);
    f = fopen(path, "w");
    if (f) {
        fprintf(f, "%s", slot);
        fclose(f);
    }
    f = fopen(env_or("SEVYN_PCI_DRIVERS_PROBE",
                     "/sys/bus/pci/drivers_probe"), "w");
    if (f) {
        fprintf(f, "%s", slot);
        fclose(f);
    }
}
static int cmd_net_wifi_firmware_install(int argc, char **argv)
{
    const char *file = NULL;
    for (int i = 5; i < argc; i++) {
        if (strcmp(argv[i], "--file") == 0 && i + 1 < argc)
            file = argv[++i];
        else
            return usage();
    }
    char slot[64] = "";
    if (!b43_chip_slot(slot, sizeof(slot))) {
        fprintf(stderr, "error: no BCM4331 Wi-Fi chip on this "
                        "device; nothing to install\n");
        return 1;
    }
    if (b43_firmware_installed()) {
        printf("firmware already installed in %s\n", b43_fw_dir());
        b43_reprobe(slot);
        return 0;
    }
    char tarball[1024];
    int downloaded = 0;
    if (file) {
        snprintf(tarball, sizeof(tarball), "%s", file);
    } else {
        snprintf(tarball, sizeof(tarball),
                 "%s/broadcom-wl-6.30.163.46.tar.bz2",
                 env_or("SEVYN_FIRMWARE_ROOT", "/data/firmware"));
        if (ai_mkdir_p(env_or("SEVYN_FIRMWARE_ROOT",
                              "/data/firmware")) != 0) {
            fprintf(stderr, "error: cannot create firmware dir\n");
            return 1;
        }
        const char *override = getenv("SEVYN_B43_FIRMWARE_URL");
        for (int i = 0; !downloaded; i++) {
            const char *url = override ? override : B43_FW_URLS[i];
            if (!url)
                break;
            printf("downloading Broadcom firmware package...\n");
            fflush(stdout);
            char *dl_argv[] = { "sevyn", "net", "download",
                                "--method", "GET", (char *)url,
                                "--out", tarball, NULL };
            if (cmd_net_download(9, dl_argv) == 0)
                downloaded = 1;
            if (override)
                break;
        }
        if (!downloaded) {
            fprintf(stderr,
                    "error: firmware download failed (ethernet "
                    "connected?). Or copy "
                    "broadcom-wl-6.30.163.46.tar.bz2 to the device "
                    "and run: sevyn net wifi firmware install "
                    "--file <path>\n");
            return 1;
        }
    }
    char hex[129] = "";
    const char *want = env_or("SEVYN_B43_FIRMWARE_SHA512",
                              B43_FW_SHA512);
    if (b43_sha512_file(tarball, hex) != 0 ||
        strcasecmp(hex, want) != 0) {
        fprintf(stderr,
                "error: firmware package checksum mismatch; "
                "refusing to extract\n");
        if (downloaded)
            unlink(tarball);
        return 1;
    }
    printf("checksum verified; extracting firmware...\n");
    char work[1024];
    snprintf(work, sizeof(work), "%s/.b43-extract-%d",
             env_or("SEVYN_FIRMWARE_ROOT", "/data/firmware"),
             (int)getpid());
    /* Staging + old dirs are siblings of the live firmware dir
     * (same filesystem, so the final rename is atomic). A
     * partial live dir from an interrupted earlier run is only
     * replaced once the new set is complete + sentinel-stamped. */
    char fwdir[1024], staging[1100], olddir[1100], parent[1024];
    snprintf(fwdir, sizeof(fwdir), "%s", b43_fw_dir());
    size_t fwlen = strlen(fwdir);
    while (fwlen > 1 && fwdir[fwlen - 1] == '/')
        fwdir[--fwlen] = '\0';
    snprintf(staging, sizeof(staging), "%s.extract-%d", fwdir,
             (int)getpid());
    snprintf(olddir, sizeof(olddir), "%s.old-%d", fwdir,
             (int)getpid());
    if (ai_dirname(fwdir, parent, sizeof(parent)) != 0 ||
        ai_mkdir_p(work) != 0 || ai_mkdir_p(parent) != 0 ||
        b43_remove_tree(staging) != 0 ||
        b43_remove_tree(olddir) != 0 || mkdir(staging, 0755) != 0) {
        fprintf(stderr, "error: cannot create firmware dirs\n");
        return 1;
    }
    char *tar_argv[] = { (char *)env_or("SEVYN_BUSYBOX", "/bin/busybox"),
                         "tar", "-xjf", tarball, "-C", work, NULL };
    char *out = NULL;
    int rc = run_capture(tar_argv, &out);
    free(out);
    if (rc != 0) {
        fprintf(stderr, "error: could not unpack firmware package\n");
        b43_remove_tree(staging);
        b43_remove_tree(work);
        return 1;
    }
    char wl[1200];
    snprintf(wl, sizeof(wl), "%s/broadcom-wl-6.30.163.46/linux/"
                             "wl_apsta.o", work);
    char *cut_argv[] = {
        (char *)env_or("SEVYN_B43_FWCUTTER", "/usr/bin/b43-fwcutter"),
        "-w", staging, wl, NULL
    };
    rc = run_capture(cut_argv, &out);
    free(out);
    b43_remove_tree(work);
    /* Required files must be in the STAGING dir before the
     * sentinel is written; a cutter that exits 0 without them
     * (package layout changed) is a failure, not an install. */
    int required_ok = rc == 0;
    for (int i = 0; required_ok && B43_REQUIRED_FW[i]; i++) {
        char req[1300];
        snprintf(req, sizeof(req), "%s/%s", staging,
                 B43_REQUIRED_FW[i]);
        required_ok = b43_file_nonempty(req);
    }
    if (!required_ok) {
        fprintf(stderr,
                "error: firmware extraction failed (b43-fwcutter "
                "missing or package layout changed)\n");
        b43_remove_tree(staging);
        return 1;
    }
    /* Sentinel last, fsync'd, still inside staging: it only
     * becomes visible in the live dir via the rename below. */
    {
        char sentinel[1300];
        snprintf(sentinel, sizeof(sentinel), "%s/%s", staging,
                 B43_SENTINEL);
        int sfd = open(sentinel, O_WRONLY | O_CREAT | O_TRUNC,
                       0644);
        int sok = sfd >= 0;
        if (sok) {
            const char *body = "ucode29_mimo.fw\n";
            sok = write(sfd, body, strlen(body)) ==
                      (ssize_t)strlen(body) &&
                  fsync(sfd) == 0;
            if (close(sfd) != 0)
                sok = 0;
        }
        if (!sok || !b43_dir_complete(staging)) {
            fprintf(stderr,
                    "error: firmware extraction incomplete; "
                    "not installing a partial set\n");
            b43_remove_tree(staging);
            return 1;
        }
    }
    /* Swap into place: live -> old, staging -> live, drop old.
     * On a failed second rename, put the old dir back. */
    struct stat st;
    int have_old = lstat(fwdir, &st) == 0;
    if ((have_old && rename(fwdir, olddir) != 0) ||
        rename(staging, fwdir) != 0) {
        fprintf(stderr,
                "error: cannot move extracted firmware into %s "
                "(%s)\n",
                fwdir, strerror(errno));
        if (have_old)
            rename(olddir, fwdir);
        b43_remove_tree(staging);
        return 1;
    }
    b43_remove_tree(olddir);
    if (!b43_firmware_installed()) {
        fprintf(stderr,
                "error: firmware install did not verify in %s\n",
                fwdir);
        return 1;
    }
    if (downloaded)
        unlink(tarball);
    b43_reprobe(slot);
    char iface[IFNAMSIZ] = "";
    for (int i = 0; i < 50 && !wifi_iface(iface, sizeof(iface)); i++) {
        struct timespec ts = { 0, 100000000 };
        nanosleep(&ts, NULL);
    }
    if (iface[0])
        printf("Wi-Fi firmware installed; interface %s is up. "
               "Scan in Settings > Wi-Fi (2.4 GHz only).\n", iface);
    else
        printf("Wi-Fi firmware installed in %s. If no interface "
               "appears, restart and check Settings > Wi-Fi.\n",
               b43_fw_dir());
    return 0;
}
static int cmd_net_wifi_firmware(int argc, char **argv)
{
    if (argc >= 5 && strcmp(argv[4], "status") == 0 && argc == 5)
        return cmd_net_wifi_firmware_status();
    if (argc >= 5 && strcmp(argv[4], "install") == 0)
        return cmd_net_wifi_firmware_install(argc, argv);
    return usage();
}

static int cmd_net_wifi(int argc, char **argv)
{
    if (argc < 4)
        return usage();
    if (strcmp(argv[3], "scan") == 0) {
        if (argc != 4)
            return usage();
        return cmd_net_wifi_scan();
    }
    if (strcmp(argv[3], "status") == 0) {
        if (argc != 4)
            return usage();
        return cmd_net_wifi_status();
    }
    if (strcmp(argv[3], "connect") == 0)
        return cmd_net_wifi_connect(argc, argv);
    if (strcmp(argv[3], "disconnect") == 0) {
        if (argc != 4)
            return usage();
        return cmd_net_wifi_disconnect();
    }
    if (strcmp(argv[3], "forget") == 0) {
        if (argc != 5)
            return usage();
        return cmd_net_wifi_forget(argv[4]);
    }
    if (strcmp(argv[3], "saved") == 0) {
        if (argc != 4)
            return usage();
        return cmd_net_wifi_saved();
    }
    if (strcmp(argv[3], "on") == 0) {
        if (argc != 4)
            return usage();
        return cmd_net_wifi_on();
    }
    if (strcmp(argv[3], "off") == 0) {
        if (argc != 4)
            return usage();
        return cmd_net_wifi_off();
    }
    if (strcmp(argv[3], "log") == 0)
        return cmd_net_wifi_log(argc, argv);
    if (strcmp(argv[3], "firmware") == 0)
        return cmd_net_wifi_firmware(argc, argv);
    return usage();
}


/* `sevyn net resume` — post-suspend network recovery. The shell
 * calls this when it detects a resume (its clock-jump detector):
 * the radio may have dropped its association while the machine
 * slept, and the DHCP lease may have expired or been invalidated
 * by a network change. Best-effort throughout: every step logs a
 * plain line and the verb exits 0 even when there is no wifi, the
 * radio is off, or no network answers — a resume with no network
 * is a normal state, not a CLI failure the shell should surface.
 *
 * Order: if wifi hardware exists and the radio is on, make sure
 * the supplicant is alive (it may have died across the suspend),
 * reassociate when not already COMPLETED (reconnect as the
 * fallback verb), wait bounded for association, then renew DHCP
 * on the wifi interface. Then always renew DHCP on the wired
 * interface when it has carrier, regardless of the wifi result
 * (E2: a wifi lease does not mean the wired lease survived the
 * suspend — the cable may be the route that matters, and its
 * lease may have expired while asleep) — including one with
 * carrier but no address yet (the old fallback required an
 * existing address, so a cable plugged in before suspend, or a
 * lease lost while asleep, was silently skipped). Finally
 * announce the link
 * state to statusd so the
 * tray agrees with reality. Reuses the connect path's helpers
 * (wifi_current / dhcp_renew_iface / cmd_net_announce) — no
 * parallel wifi logic. */
static int cmd_net_resume(void)
{
    printf("net resume: recovering network after resume\n");
    fflush(stdout);
    int dhcp_done = 0;
    char iface[IFNAMSIZ] = "";
    if (!wifi_iface(iface, sizeof(iface))) {
        printf("net resume: no wireless interface\n");
    } else if (wifi_iface_up(iface) == 0) {
        /* Radio off is the user's choice — never turn it back on
         * from a resume hook (the wifi status rule). */
        printf("net resume: wifi is off, leaving it off\n");
    } else if (wifi_ensure_supplicant(iface) != 0) {
        printf("net resume: wpa_supplicant unreachable on %s\n", iface);
    } else {
        char state[64] = "", ssid[64] = "";
        wifi_current(iface, state, sizeof(state), ssid, sizeof(ssid));
        if (strcmp(state, "COMPLETED") == 0) {
            printf("net resume: already associated with %s\n",
                   ssid[0] ? ssid : "(unknown ssid)");
        } else {
            printf("net resume: wifi state %s, reassociating\n",
                   state[0] ? state : "unknown");
            fflush(stdout);
            char *out = NULL;
            int rc = wpa_cli(iface, &out,
                             (const char *[]){"reassociate", NULL});
            int ok = rc == 0 && out && strncmp(out, "OK", 2) == 0;
            free(out);
            out = NULL;
            if (!ok) {
                rc = wpa_cli(iface, &out,
                             (const char *[]){"reconnect", NULL});
                ok = rc == 0 && out && strncmp(out, "OK", 2) == 0;
                free(out);
                out = NULL;
            }
            if (!ok)
                printf("net resume: reassociate/reconnect refused\n");
            /* Bounded wait for the association to complete; the
             * supplicant retries saved networks on its own, this
             * only decides whether DHCP runs now. */
            for (int i = 0; i < 12; i++) {
                wifi_current(iface, state, sizeof(state), ssid,
                             sizeof(ssid));
                if (strcmp(state, "COMPLETED") == 0)
                    break;
                sleep(1);
            }
            wifi_current(iface, state, sizeof(state), ssid,
                         sizeof(ssid));
            if (strcmp(state, "COMPLETED") == 0)
                printf("net resume: associated with %s\n",
                       ssid[0] ? ssid : "(unknown ssid)");
            else
                printf("net resume: not associated (state %s)\n",
                       state[0] ? state : "unknown");
        }
        if (strcmp(state, "COMPLETED") == 0) {
            int dhcp_rc = dhcp_renew_iface(iface);
            if (dhcp_rc == 0) {
                printf("net resume: DHCP lease renewed on %s\n", iface);
                dhcp_done = 1;
            } else {
                printf("net resume: DHCP on %s got no lease "
                       "(DHCP exit %d)\n",
                       iface, dhcp_rc);
            }
        }
    }
    {
        /* Wired renew (E2): always attempted when carrier is
         * present, even when wifi already renewed — each
         * interface's lease expires on its own clock. Carrier
         * is the gate, not an existing lease/address. When wifi
         * already succeeded, only an already-up carrier counts
         * (no 10 s negotiation wait delaying a working resume
         * for an unplugged cable); when wifi yielded nothing,
         * wait bounded for negotiation as before. Every outcome
         * is logged; nothing is silently skipped. The lease
         * round itself takes the per-interface flock (E1). */
        char name[IFNAMSIZ] = "";
        if (!wired_iface(name, sizeof(name))) {
            if (!dhcp_done)
                printf("net resume: no wired interface\n");
        } else {
            wifi_iface_set_up(name, 1);
            int carrier = iface_carrier(name);
            if (carrier == 0 && !dhcp_done)
                carrier = wired_wait_carrier(name);
            if (carrier == 0) {
                printf("net resume: wired %s has no carrier "
                       "(cable?), skipping DHCP\n",
                       name);
            } else {
                int dhcp_rc = dhcp_renew_iface(name);
                if (dhcp_rc == 0) {
                    printf("net resume: DHCP lease renewed on %s\n",
                           name);
                    dhcp_done = 1;
                } else {
                    printf("net resume: DHCP on %s got no lease "
                           "(DHCP exit %d)\n",
                           name, dhcp_rc);
                }
            }
        }
    }
    /* Announce whatever the link state now is; a down statusd is
     * logged by cmd_net_announce and never fails the resume. */
    cmd_net_announce();
    char name[IFNAMSIZ] = "";
    char addr[INET_ADDRSTRLEN] = "";
    int up = first_up_iface(name, sizeof(name), addr, sizeof(addr));
    printf("net resume: interface %s address %s\n",
           up ? name : "none", up && addr[0] ? addr : "none");
    return 0;
}

/* ------------------------------------------------------------------ */
/* bt — Bluetooth via BlueZ (bluetoothd + bluetoothctl).               */
/*                                                                      */
/* The Settings Bluetooth pane and the Control Center toggle drive    */
/* these verbs, exactly as Settings drives `sevyn net wifi`: the CLI  */
/* shells out to the staged bluetoothctl (argv, never a shell — the   */
/* run_capture helper) and prints key: value lines the UI parses.     */
/* bluetoothd owns the adapter over the system D-Bus (init starts     */
/* dbus-daemon, bluetoothd, bluealsad and `sevyn bt agent`); bonds    */
/* persist in /var/lib/bluetooth, bind-mounted from                  */
/* /data/bluetooth so pairings survive a reboot.                      */
/*                                                                      */
/* Pairing needs an agent: `pair` runs bluetoothctl interactively     */
/* with a KeyboardDisplay agent and auto-confirms the passkey — the   */
/* user just tapped Pair in Settings, that tap IS the consent, and    */
/* the passkey is printed so it can be compared with the device.      */
/* Incoming (unsolicited) pairing requests land on the long-running   */
/* `sevyn bt agent` init starts: it confirms ONLY while the           */
/* /data/bluetooth/allow-pairing marker exists (Settings creates it   */
/* while its Bluetooth pane is open), and rejects otherwise — a       */
/* device cannot pair itself to a SevynOS box nobody is looking at.   */
/*                                                                      */
/* Audio: connecting an A2DP sink (Audio Sink UUID in `info`) routes  */
/* audiod's output to it (`ROUTE bluetooth <addr>` — audiod opens     */
/* the bluealsa ALSA device); disconnecting routes back to default.   */
/* QEMU has no Bluetooth adapter, so status there prints the clean    */
/* no-hardware state and exits 1, like wifi.                          */
/*                                                                      */
/* Test hooks (the SEVYN_WPA_CLI pattern): SEVYN_BLUETOOTHCTL points  */
/* at a mock bluetoothctl, SEVYN_BT_ALLOW_PAIRING at a temp marker,   */
/* SEVYN_BT_TIMEOUT_MS shrinks the interactive waits — see            */
/* v2/update/test-bluetooth.py.                                       */

#define BT_ALLOW_PAIRING_PATH "/data/bluetooth/allow-pairing"
#define BT_AUDIO_SINK_UUID "0000110b"

static const char *bluetoothctl_path(void)
{
    return env_or("SEVYN_BLUETOOTHCTL", "/usr/bin/bluetoothctl");
}

static int bt_timeout_ms(int dflt)
{
    const char *v = getenv("SEVYN_BT_TIMEOUT_MS");
    if (v && *v) {
        int n = atoi(v);
        if (n > 0)
            return n;
    }
    return dflt;
}

/* A Bluetooth address: six hex octets, colon-separated. */
static int bt_valid_addr(const char *s)
{
    if (!s || strlen(s) != 17)
        return 0;
    for (int i = 0; i < 17; i++) {
        if (i % 3 == 2) {
            if (s[i] != ':')
                return 0;
        } else if (!isxdigit((unsigned char)s[i])) {
            return 0;
        }
    }
    return 1;
}

/* Strip ANSI escape sequences + carriage returns in place:
 * bluetoothctl decorates its interactive output, and the parsers
 * below want plain lines. */
static void bt_strip_ansi(char *s)
{
    char *r = s, *w = s;
    while (*r) {
        if (*r == '\x1b' && r[1] == '[') {
            r += 2;
            while (*r && !isalpha((unsigned char)*r))
                r++;
            if (*r)
                r++;
            continue;
        }
        if (*r == '\r') {
            r++;
            continue;
        }
        *w++ = *r++;
    }
    *w = '\0';
}

/* `bluetoothctl <args...>` with stdout captured + ANSI stripped.
 * args is a NULL-terminated list of at most 4 extra arguments.
 * Returns the exit code (-1 spawn failure); *out is malloc'd. */
static int bt_ctl(char **out, const char **args)
{
    char *argv[8];
    argv[0] = (char *)bluetoothctl_path();
    int n = 1;
    for (int i = 0; args[i] && n < 7; i++)
        argv[n++] = (char *)args[i];
    argv[n] = NULL;
    int rc = run_capture_quiet(argv, out);
    if (*out)
        bt_strip_ansi(*out);
    return rc;
}

/* One `Key: value` field from bluetoothctl show/info output.
 * Copies the value into out, returns 1 when found. */
static int bt_field(const char *text, const char *key, char *out, size_t cap)
{
    size_t klen = strlen(key);
    const char *p = text;
    while (p && *p) {
        const char *eol = strchr(p, '\n');
        size_t llen = eol ? (size_t)(eol - p) : strlen(p);
        const char *s = p;
        while (llen > 0 && (*s == ' ' || *s == '\t')) {
            s++;
            llen--;
        }
        if (llen > klen + 1 && strncmp(s, key, klen) == 0 &&
            s[klen] == ':' && s[klen + 1] == ' ') {
            size_t vlen = llen - klen - 2;
            if (vlen >= cap)
                vlen = cap - 1;
            memcpy(out, s + klen + 2, vlen);
            out[vlen] = '\0';
            return 1;
        }
        p = eol ? eol + 1 : NULL;
    }
    return 0;
}

/* Is there a controller at all? `bluetoothctl show` exits non-zero
 * (or prints "No default controller available") without one. On
 * success *show_out gets the show text (malloc'd, caller frees). */
static int bt_controller(char **show_out)
{
    char *out = NULL;
    int rc = bt_ctl(&out, (const char *[]){"show", NULL});
    if (rc != 0 || !out || !strstr(out, "Controller")) {
        free(out);
        *show_out = NULL;
        return 0;
    }
    *show_out = out;
    return 1;
}

static int bt_no_hardware(void)
{
    printf("available: no\npower: off\n");
    fprintf(stderr, "error: no Bluetooth controller on this device\n");
    return 1;
}

/* Tell statusd the power state (the Control Center toggle reads the
 * `bluetooth` key from the status store — the volume/wifi pattern).
 * Best-effort: no statusd (host tests) is not an error. */
static void bt_announce_power(int on)
{
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0)
        return;
    char cmd[64];
    snprintf(cmd, sizeof(cmd), "SET bluetooth %s", on ? "on" : "off");
    send_line(fd, cmd);
    close(fd);
}

/* Route audiod's output: addr != NULL -> that A2DP sink, NULL ->
 * the default (built-in) device. Best-effort — a connect that
 * cannot route audio still connected; the caller reports which. */
static int bt_audio_route(const char *addr)
{
    int fd = connect_audio();
    if (fd < 0)
        return -1;
    char cmd[96];
    if (addr)
        snprintf(cmd, sizeof(cmd), "ROUTE bluetooth %s", addr);
    else
        snprintf(cmd, sizeof(cmd), "ROUTE default");
    int rc = -1;
    if (send_line(fd, cmd) == 0) {
        char reply[1024];
        if (read_line(fd, reply, sizeof(reply)) > 0 &&
            strncmp(reply, "{\"ok\":true", 10) == 0)
            rc = 0;
    }
    close(fd);
    return rc;
}

/* Does this device offer an A2DP sink? (`info` lists service
 * UUIDs; Audio Sink is 0000110b-0000-1000-8000-00805f9b34fb.) */
static int bt_is_audio_sink(const char *addr)
{
    char *out = NULL;
    int rc = bt_ctl(&out, (const char *[]){"info", addr, NULL});
    int sink = rc == 0 && out && strstr(out, BT_AUDIO_SINK_UUID) != NULL;
    free(out);
    return sink;
}

/* ---- interactive bluetoothctl session (pairing + agent) ---------- */
/* bluetoothctl only registers a pairing agent in interactive mode,   */
/* so pair/agent drive it over pipes: commands in, output watched     */
/* for passkey prompts ("(yes/no)") and result markers.               */

typedef struct {
    pid_t pid;
    int to_child;
    int from_child;
    char *buf;      /* everything read so far (ANSI-stripped) */
    size_t len, cap;
    size_t answered; /* prompts before this offset already answered */
} bt_session;

static int bt_session_start(bt_session *s)
{
    int in_pipe[2], out_pipe[2];
    if (pipe(in_pipe) != 0 || pipe(out_pipe) != 0)
        return -1;
    pid_t pid = fork();
    if (pid < 0)
        return -1;
    if (pid == 0) {
        dup2(in_pipe[0], STDIN_FILENO);
        dup2(out_pipe[1], STDOUT_FILENO);
        dup2(out_pipe[1], STDERR_FILENO);
        close(in_pipe[0]);
        close(in_pipe[1]);
        close(out_pipe[0]);
        close(out_pipe[1]);
        execlp(bluetoothctl_path(), bluetoothctl_path(),
               "--agent=KeyboardDisplay", (char *)NULL);
        _exit(127);
    }
    close(in_pipe[0]);
    close(out_pipe[1]);
    s->pid = pid;
    s->to_child = in_pipe[1];
    s->from_child = out_pipe[0];
    s->cap = 65536;
    s->len = 0;
    s->answered = 0;
    s->buf = malloc(s->cap);
    if (!s->buf)
        return -1;
    s->buf[0] = '\0';
    return 0;
}

static void bt_session_send(bt_session *s, const char *cmd)
{
    (void)!write(s->to_child, cmd, strlen(cmd));
    (void)!write(s->to_child, "\n", 1);
}

/* Read whatever is available for up to timeout_ms, appending to the
 * session buffer. Returns 1 when new data arrived, 0 on timeout,
 * -1 when the child closed its output. */
static int bt_session_pump(bt_session *s, int timeout_ms)
{
    struct pollfd pfd = {.fd = s->from_child, .events = POLLIN};
    int rc = poll(&pfd, 1, timeout_ms);
    if (rc <= 0)
        return 0;
    if (s->len + 4096 >= s->cap) {
        /* Keep the tail: markers we watch for are recent. */
        size_t keep = s->cap / 2;
        memmove(s->buf, s->buf + (s->len - keep), keep);
        s->len = keep;
        s->answered = s->answered > keep ? s->answered - keep : 0;
    }
    ssize_t n = read(s->from_child, s->buf + s->len, 4096);
    if (n <= 0)
        return -1;
    s->len += (size_t)n;
    s->buf[s->len] = '\0';
    bt_strip_ansi(s->buf);
    s->len = strlen(s->buf);
    return 1;
}

/* Answer any unanswered "(yes/no)" passkey prompt: yes when
 * confirm != 0, no otherwise. Returns the number answered. The
 * prompt text (with the passkey) is echoed to stdout first, so the
 * user can compare it with the device's display. */
static int bt_session_answer_prompts(bt_session *s, int confirm)
{
    int answered = 0;
    const char *p;
    while ((p = strstr(s->buf + s->answered, "(yes/no)")) != NULL) {
        /* Echo the prompt line. */
        const char *line = p;
        while (line > s->buf && line[-1] != '\n')
            line--;
        printf("pairing request: %.*s\n", (int)(p + 8 - line), line);
        fflush(stdout);
        bt_session_send(s, confirm ? "yes" : "no");
        s->answered = (size_t)(p + 8 - s->buf);
        answered++;
    }
    return answered;
}

static void bt_session_end(bt_session *s)
{
    bt_session_send(s, "quit");
    close(s->to_child);
    close(s->from_child);
    int status = 0;
    while (waitpid(s->pid, &status, 0) < 0 && errno == EINTR) {
    }
    free(s->buf);
}

/* Wait until one of the markers appears in the session output (or
 * the timeout / child exit). Passkey prompts are auto-confirmed —
 * pair is user-initiated. Returns the marker index, or -1. */
static int bt_session_wait(bt_session *s, const char **markers, int n_markers,
                           int timeout_ms)
{
    int waited = 0;
    for (;;) {
        for (int i = 0; i < n_markers; i++)
            if (strstr(s->buf, markers[i]))
                return i;
        if (waited >= timeout_ms)
            return -1;
        int step = timeout_ms - waited < 200 ? timeout_ms - waited : 200;
        int rc = bt_session_pump(s, step);
        waited += step;
        if (rc < 0) {
            for (int i = 0; i < n_markers; i++)
                if (strstr(s->buf, markers[i]))
                    return i;
            return -1;
        }
        bt_session_answer_prompts(s, 1);
    }
}

/* ---- verbs -------------------------------------------------------- */

static int cmd_bt_status(void)
{
    char *show = NULL;
    if (!bt_controller(&show))
        return bt_no_hardware();
    char powered[32] = "", name[128] = "", addr[32] = "", disc[32] = "";
    bt_field(show, "Powered", powered, sizeof(powered));
    bt_field(show, "Name", name, sizeof(name));
    bt_field(show, "Discoverable", disc, sizeof(disc));
    const char *ctrl = strstr(show, "Controller ");
    if (ctrl)
        sscanf(ctrl + 11, "%31s", addr);
    int on = strcmp(powered, "yes") == 0;
    /* Connected device count (best-effort). */
    int connected = 0;
    char *out = NULL;
    if (bt_ctl(&out, (const char *[]){"devices", "Connected", NULL}) == 0 && out) {
        const char *p = out;
        while ((p = strstr(p, "Device ")) != NULL) {
            connected++;
            p += 7;
        }
    }
    free(out);
    printf("available: yes\n");
    printf("power: %s\n", on ? "on" : "off");
    printf("address: %s\n", addr[0] ? addr : "unknown");
    printf("name: %s\n", name[0] ? name : "SevynOS");
    printf("discoverable: %s\n", strcmp(disc, "yes") == 0 ? "yes" : "no");
    printf("connected: %d\n", connected);
    free(show);
    bt_announce_power(on);
    return 0;
}

/* Parse `devices` output lines ("Device AA:BB:.. Name...") into
 * addr/name pairs. Returns the count (capped). */
#define BT_MAX_DEVICES 64
typedef struct {
    char addr[18];
    char name[128];
} bt_device;

static int bt_parse_devices(const char *text, bt_device *devs, int cap)
{
    int n = 0;
    const char *p = text;
    while (p && *p && n < cap) {
        const char *eol = strchr(p, '\n');
        size_t llen = eol ? (size_t)(eol - p) : strlen(p);
        if (llen > 24 && strncmp(p, "Device ", 7) == 0) {
            char addr[18];
            memcpy(addr, p + 7, 17);
            addr[17] = '\0';
            if (bt_valid_addr(addr) && p[24] == ' ') {
                snprintf(devs[n].addr, sizeof(devs[n].addr), "%s", addr);
                size_t nlen = llen - 25;
                if (nlen >= sizeof(devs[n].name))
                    nlen = sizeof(devs[n].name) - 1;
                memcpy(devs[n].name, p + 25, nlen);
                devs[n].name[nlen] = '\0';
                n++;
            }
        }
        p = eol ? eol + 1 : NULL;
    }
    return n;
}

static int bt_addr_in(const bt_device *devs, int n, const char *addr)
{
    for (int i = 0; i < n; i++)
        if (strcasecmp(devs[i].addr, addr) == 0)
            return 1;
    return 0;
}

/* The device list Settings renders: every known device with its
 * paired/connected flags, one `device` line each. */
static int cmd_bt_list(void)
{
    char *show = NULL;
    if (!bt_controller(&show))
        return bt_no_hardware();
    free(show);
    bt_device all[BT_MAX_DEVICES], paired[BT_MAX_DEVICES],
        connected[BT_MAX_DEVICES];
    char *out = NULL;
    int n_all = 0, n_paired = 0, n_connected = 0;
    if (bt_ctl(&out, (const char *[]){"devices", NULL}) == 0 && out)
        n_all = bt_parse_devices(out, all, BT_MAX_DEVICES);
    free(out);
    out = NULL;
    if (bt_ctl(&out, (const char *[]){"devices", "Paired", NULL}) == 0 && out)
        n_paired = bt_parse_devices(out, paired, BT_MAX_DEVICES);
    free(out);
    out = NULL;
    if (bt_ctl(&out, (const char *[]){"devices", "Connected", NULL}) == 0 && out)
        n_connected = bt_parse_devices(out, connected, BT_MAX_DEVICES);
    free(out);
    for (int i = 0; i < n_all; i++) {
        printf("device %s paired=%s connected=%s name=%s\n", all[i].addr,
               bt_addr_in(paired, n_paired, all[i].addr) ? "yes" : "no",
               bt_addr_in(connected, n_connected, all[i].addr) ? "yes" : "no",
               all[i].name);
    }
    printf("count: %d\n", n_all);
    return 0;
}

static int cmd_bt_scan(int argc, char **argv)
{
    int seconds = 8;
    if (argc == 4) {
        seconds = atoi(argv[3]);
        if (seconds < 2)
            seconds = 2;
        if (seconds > 30)
            seconds = 30;
    } else if (argc != 3) {
        return usage();
    }
    char *show = NULL;
    if (!bt_controller(&show))
        return bt_no_hardware();
    char powered[32] = "";
    bt_field(show, "Powered", powered, sizeof(powered));
    free(show);
    if (strcmp(powered, "yes") != 0) {
        fprintf(stderr, "error: Bluetooth is off (sevyn bt power on)\n");
        return 1;
    }
    /* --timeout bounds the discovery; bluetoothctl exits after it,
     * and the found devices stay in BlueZ's cache for `list`. */
    char timeout_arg[16];
    snprintf(timeout_arg, sizeof(timeout_arg), "%d", seconds);
    char *out = NULL;
    int rc = bt_ctl(&out, (const char *[]){"--timeout", timeout_arg, "scan",
                                           "on", NULL});
    free(out);
    if (rc != 0) {
        fprintf(stderr, "error: Bluetooth scan failed\n");
        return 1;
    }
    return cmd_bt_list();
}

static int cmd_bt_power(const char *what)
{
    if (strcmp(what, "on") != 0 && strcmp(what, "off") != 0)
        return usage();
    char *show = NULL;
    if (!bt_controller(&show))
        return bt_no_hardware();
    free(show);
    char *out = NULL;
    int rc = bt_ctl(&out, (const char *[]){"power", what, NULL});
    free(out);
    if (rc != 0) {
        fprintf(stderr, "error: Bluetooth power %s failed\n", what);
        return 1;
    }
    /* Verify against the controller, not the exit code (the
     * wpa_cli_ok lesson: the tool can exit 0 on a refused set). */
    if (!bt_controller(&show))
        return bt_no_hardware();
    char powered[32] = "";
    bt_field(show, "Powered", powered, sizeof(powered));
    free(show);
    int on = strcmp(powered, "yes") == 0;
    if (on != (strcmp(what, "on") == 0)) {
        fprintf(stderr, "error: Bluetooth power %s did not take\n", what);
        return 1;
    }
    if (!on)
        bt_audio_route(NULL); /* speakers back to built-in */
    bt_announce_power(on);
    printf("power: %s\n", on ? "on" : "off");
    return 0;
}

static int cmd_bt_pair(const char *addr)
{
    if (!bt_valid_addr(addr)) {
        fprintf(stderr, "error: not a Bluetooth address: %s\n", addr);
        return 1;
    }
    char *show = NULL;
    if (!bt_controller(&show))
        return bt_no_hardware();
    free(show);
    bt_session s;
    if (bt_session_start(&s) != 0) {
        fprintf(stderr, "error: cannot start bluetoothctl\n");
        return 1;
    }
    bt_session_send(&s, "agent KeyboardDisplay");
    bt_session_send(&s, "default-agent");
    bt_session_send(&s, "pairable on");
    char cmd[64];
    snprintf(cmd, sizeof(cmd), "pair %s", addr);
    bt_session_send(&s, cmd);
    const char *markers[] = {"Pairing successful", "Failed to pair",
                             "AlreadyExists", "AuthenticationFailed",
                             "AuthenticationCanceled", "AuthenticationTimeout"};
    int hit = bt_session_wait(&s, markers, 6, bt_timeout_ms(60000));
    if (hit < 0) {
        fprintf(stderr, "error: pairing with %s timed out\n", addr);
        bt_session_end(&s);
        return 1;
    }
    if (hit != 0 && hit != 2) { /* failures; AlreadyExists = already paired */
        fprintf(stderr, "error: pairing with %s failed (%s)\n", addr,
                markers[hit]);
        bt_session_end(&s);
        return 1;
    }
    /* Trust (auto-reconnect) + connect in the same session. */
    snprintf(cmd, sizeof(cmd), "trust %s", addr);
    bt_session_send(&s, cmd);
    snprintf(cmd, sizeof(cmd), "connect %s", addr);
    bt_session_send(&s, cmd);
    const char *cmarkers[] = {"Connection successful", "Failed to connect"};
    int chit = bt_session_wait(&s, cmarkers, 2, bt_timeout_ms(30000));
    bt_session_end(&s);
    printf("paired: %s\n", addr);
    if (chit == 0) {
        printf("connected: %s\n", addr);
        if (bt_is_audio_sink(addr) && bt_audio_route(addr) == 0)
            printf("audio: bluetooth\n");
        else
            printf("audio: default\n");
    } else {
        printf("connected: no\n");
    }
    return 0;
}

static int cmd_bt_connect(const char *addr)
{
    if (!bt_valid_addr(addr)) {
        fprintf(stderr, "error: not a Bluetooth address: %s\n", addr);
        return 1;
    }
    char *show = NULL;
    if (!bt_controller(&show))
        return bt_no_hardware();
    free(show);
    char *out = NULL;
    int rc = bt_ctl(&out, (const char *[]){"connect", addr, NULL});
    int ok = rc == 0 && out && strstr(out, "Connection successful") != NULL;
    if (!ok)
        fprintf(stderr, "error: could not connect to %s%s%s\n", addr,
                out && out[0] ? ": " : "", out ? out : "");
    free(out);
    if (!ok)
        return 1;
    printf("connected: %s\n", addr);
    if (bt_is_audio_sink(addr) && bt_audio_route(addr) == 0)
        printf("audio: bluetooth\n");
    else
        printf("audio: default\n");
    return 0;
}

static int cmd_bt_disconnect(int argc, char **argv)
{
    char *show = NULL;
    if (!bt_controller(&show))
        return bt_no_hardware();
    free(show);
    if (argc == 4) {
        if (!bt_valid_addr(argv[3])) {
            fprintf(stderr, "error: not a Bluetooth address: %s\n", argv[3]);
            return 1;
        }
        char *out = NULL;
        int rc = bt_ctl(&out, (const char *[]){"disconnect", argv[3], NULL});
        int ok = rc == 0 && out &&
                 strstr(out, "Successful disconnected") != NULL;
        free(out);
        if (!ok) {
            fprintf(stderr, "error: could not disconnect %s\n", argv[3]);
            return 1;
        }
        printf("disconnected: %s\n", argv[3]);
    } else if (argc == 3) {
        char *out = NULL;
        int rc = bt_ctl(&out, (const char *[]){"disconnect", NULL});
        free(out);
        if (rc != 0) {
            fprintf(stderr, "error: disconnect failed\n");
            return 1;
        }
        printf("disconnected: all\n");
    } else {
        return usage();
    }
    bt_audio_route(NULL);
    printf("audio: default\n");
    return 0;
}

static int cmd_bt_forget(const char *addr)
{
    if (!bt_valid_addr(addr)) {
        fprintf(stderr, "error: not a Bluetooth address: %s\n", addr);
        return 1;
    }
    char *show = NULL;
    if (!bt_controller(&show))
        return bt_no_hardware();
    free(show);
    char *out = NULL;
    int rc = bt_ctl(&out, (const char *[]){"remove", addr, NULL});
    int ok = rc == 0 && out && strstr(out, "Device has been removed") != NULL;
    free(out);
    if (!ok) {
        fprintf(stderr, "error: could not forget %s\n", addr);
        return 1;
    }
    bt_audio_route(NULL);
    printf("forgot: %s\n", addr);
    return 0;
}

/* The pairing agent init runs for the session: registers the
 * KeyboardDisplay agent, makes the adapter pairable, and answers
 * incoming pairing requests. A request is confirmed ONLY while the
 * allow-pairing marker exists (Settings creates it while its
 * Bluetooth pane is open — the user is looking at the screen and
 * can compare the passkey this process logs); otherwise it is
 * rejected. Runs until killed; logs to stdout (init redirects to
 * /data/logs/bluetooth-agent.log). */
static int cmd_bt_agent(void)
{
    const char *marker =
        env_or("SEVYN_BT_ALLOW_PAIRING", BT_ALLOW_PAIRING_PATH);
    bt_session s;
    if (bt_session_start(&s) != 0) {
        fprintf(stderr, "error: cannot start bluetoothctl\n");
        return 1;
    }
    bt_session_send(&s, "agent KeyboardDisplay");
    bt_session_send(&s, "default-agent");
    bt_session_send(&s, "pairable on");
    printf("bluetooth agent ready (confirming only while %s exists)\n", marker);
    fflush(stdout);
    for (;;) {
        int rc = bt_session_pump(&s, 1000);
        if (rc < 0)
            break; /* bluetoothctl died — init's log shows why */
        if (rc > 0) {
            int allow = access(marker, F_OK) == 0;
            int n = bt_session_answer_prompts(&s, allow);
            if (n > 0)
                printf("bluetooth agent: %s %d pairing request(s)\n",
                       allow ? "confirmed" : "rejected", n);
            fflush(stdout);
        }
    }
    fprintf(stderr, "error: bluetooth agent session ended\n");
    bt_session_end(&s);
    return 1;
}

static int cmd_bt(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "status") == 0 && argc == 3)
        return cmd_bt_status();
    if (strcmp(argv[2], "list") == 0 && argc == 3)
        return cmd_bt_list();
    if (strcmp(argv[2], "scan") == 0)
        return cmd_bt_scan(argc, argv);
    if (strcmp(argv[2], "pair") == 0 && argc == 4)
        return cmd_bt_pair(argv[3]);
    if (strcmp(argv[2], "connect") == 0 && argc == 4)
        return cmd_bt_connect(argv[3]);
    if (strcmp(argv[2], "disconnect") == 0)
        return cmd_bt_disconnect(argc, argv);
    if (strcmp(argv[2], "forget") == 0 && argc == 4)
        return cmd_bt_forget(argv[3]);
    if (strcmp(argv[2], "power") == 0 && argc == 4)
        return cmd_bt_power(argv[3]);
    if (strcmp(argv[2], "agent") == 0 && argc == 3)
        return cmd_bt_agent();
    return usage();
}


/* ------------------------------------------------------------------ */
/* tailscale status — read-only (AI relay 1a).                         */
/*                                                                      */
/* `sevyn tailscale status` shells out to the staged `tailscale`       */
/* binary (argv, never a shell — the run_capture helper) and reports   */
/* what the daemon says:                                                */
/*   status: not logged in   — daemon alive, no tailnet joined yet      */
/*   status: stopped         — daemon present but stopped               */
/*   status: running                                                    */
/*   relay: enabled|disabled — the R6 marker (1b): the user joined and  */
/*                           wants to stay joined across reboots        */
/*   login_server: <url>     — from the marker, when joined (1b)        */
/*   auth_url: <url>         — pending interactive login, while `up`    */
/*                           waits for approval (1b)                    */
/*   tailnet: <100.x>        — this device's tailnet address            */
/*   hostname: <name>                                                   */
/*   peers: <n>              — other tailnet nodes, one `peer:` line    */
/*                           each                                      */
/*   dns: <first NS>         — first nameserver from /etc/resolv.conf  */
/*                           (100.100.100.100 = MagicDNS in effect)    */
/* Exit 0 whenever the CLI ran and produced a readable report —        */
/* "not logged in" is a state, not an error. Exit 1 when the binary    */
/* is missing, the daemon is unreachable, or the output is in no       */
/* shape this parser knows. The parser is written against the          */
/* documented text format — one peer per line, `<IP> <host> <owner>    */
/* <os> <state>`, the local node first; `#` and `Warning:` lines       */
/* skipped. The GF65 on-device proof must confirm the real binary's    */
/* output matches (see the 1a PR body). `up` / `down` / `revoke` are   */
/* 1b (below): the join, the kill switch, and the full forget.         */
/* ------------------------------------------------------------------ */

/* One `tailscale status` peer line: first two whitespace-separated
 * fields are the tailnet IPv4 address and the hostname. Returns 1
 * when the line is a peer line, 0 otherwise. */
static int tailscale_parse_peer(const char *line, char *ip, size_t ip_cap,
                                char *host, size_t host_cap)
{
    char a[64], b[64];
    if (sscanf(line, "%63s %63s", a, b) != 2)
        return 0;
    struct in_addr v4;
    if (inet_pton(AF_INET, a, &v4) != 1)
        return 0;
    snprintf(ip, ip_cap, "%s", a);
    snprintf(host, host_cap, "%s", b);
    return 1;
}

/* The relay intent (R6): the /data/ai/relay.json marker exists when
 * the user has joined a tailnet and wants to stay on it across
 * reboots. Printed by every `tailscale status` path — the marker
 * can exist while the daemon is stopped or logged out (mid-reboot,
 * before the re-join lands, or after the daemon died). */
static void print_relay_intent(void)
{
    printf("relay: %s\n",
           access(ai_relay_marker_path(), F_OK) == 0 ? "enabled"
                                                      : "disabled");
}

/* Read the login server out of the relay marker (the JSON the `up`
 * verb wrote). Returns 1 and copies it to out, 0 when the marker
 * is absent or has no login_server. Settings uses it to prefill
 * the login-server field on a re-join. */
static int ai_relay_marker_login_server(char *out, size_t cap)
{
    FILE *f = fopen(ai_relay_marker_path(), "r");
    if (!f)
        return 0;
    char buf[1024];
    size_t n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[n] = '\0';
    const char *p = strstr(buf, "\"login_server\"");
    if (!p)
        return 0;
    p = strchr(p, ':');
    if (!p)
        return 0;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p != '"')
        return 0;
    p++;
    size_t i = 0;
    while (p[i] && p[i] != '"' && i + 1 < cap) {
        out[i] = p[i];
        i++;
    }
    out[i] = '\0';
    return i > 0;
}

/* The pending interactive-login URL (written by `up` while it
 * waits for approval). Returns 1 and copies it to out, 0 when
 * there is none pending. */
static int ai_relay_auth_url(char *out, size_t cap)
{
    FILE *f = fopen(ai_relay_auth_url_path(), "r");
    if (!f)
        return 0;
    size_t n = fread(out, 1, cap - 1, f);
    fclose(f);
    out[n] = '\0';
    /* Strip trailing whitespace (the writer adds a newline). */
    while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == '\r' ||
                     out[n - 1] == ' ' || out[n - 1] == '\t'))
        out[--n] = '\0';
    return n > 0;
}

/* The relay's stored state lines for `tailscale status`: the login
 * server (from the marker, when joined) and the pending auth URL
 * (while an interactive login waits). Both are absent when there
 * is nothing to show. */
static void print_relay_state(void)
{
    char server[512];
    if (ai_relay_marker_login_server(server, sizeof(server)))
        printf("login_server: %s\n", server);
    char url[1024];
    if (ai_relay_auth_url(url, sizeof(url)))
        printf("auth_url: %s\n", url);
}

/* What joining a tailnet exposes, in plain language (the two-step
 * confirm: the CLI prints this when a bare `tailscale up` refuses;
 * the Settings dialog lists it). */
static void print_relay_powers(FILE *f)
{
    fprintf(f,
            "Joining a tailnet makes this device reachable from it:\n"
            "  - any node the tailnet ACL allows can reach this device\n"
            "  - this device can reach the tailnet's nodes (per the ACL)\n"
            "  - the tailnet's control plane (the login server) sees\n"
            "    this device's tailnet address and connection state\n"
            "The device stays joined across reboots until you leave\n"
            "(`sevyn tailscale down`).\n");
}

/* Write the relay marker atomically (tmp + rename, like the god
 * marker). The marker is the persisted R6 intent: this device stays
 * on the tailnet across reboots; init re-joins from it. The marker
 * is state, not a secret (the tray shows it), so 0644 is fine. The
 * login server is stored so the boot re-join needs no auth key —
 * the node key in /data/tailscale re-authenticates. Returns 0 on
 * success, -1 on failure. */
static int ai_relay_write_marker(const char *login_server,
                                 const char *via)
{
    const char *marker = ai_relay_marker_path();
    char dir[4000];
    if (ai_dirname(marker, dir, sizeof(dir)) != 0 ||
        ai_mkdir_p(dir) != 0)
        return -1;
    char now[32];
    ai_iso_now(now, sizeof(now));
    char json[1024];
    snprintf(json, sizeof(json),
             "{\"relay\": true, \"login_server\": \"%s\", "
             "\"joined_at\": \"%s\", \"enabled_by\": \"%s\"}\n",
             login_server, now, via);
    if (strlen(marker) + 16 > 4096)
        return -1;
    char mtmp[4096];
    snprintf(mtmp, sizeof(mtmp), "%s.tmp.%d", marker, getpid());
    FILE *f = fopen(mtmp, "w");
    if (!f)
        return -1;
    int wrc = 0;
    if (fputs(json, f) == EOF)
        wrc = -1;
    if (fclose(f) != 0)
        wrc = -1;
    if (wrc != 0) {
        unlink(mtmp);
        return -1;
    }
    if (rename(mtmp, marker) != 0) {
        unlink(mtmp);
        return -1;
    }
    return 0;
}

/* SET ai.relay on|off on statusd (the tray pill's source). Best
 * effort — the disable/revoke itself already happened; a failed SET
 * only means the tray pill is stale, so callers warn instead of
 * failing the verb. Returns 0 on success, -1 when statusd could
 * not be reached.
 *
 * OWNERSHIP (Phase 2): ai.relay means the relay SESSION state
 * (off/idle/on), owned by the daemon (on/idle, on SESSION
 * start/end) and the `ai relay` CLI (off, on disable/revoke). The
 * 1b tailscale up/down/revoke paths used to SET it on join/leave;
 * they no longer do — joining a tailnet is transport, not a
 * session. The tray pill (ai.relay === "on") now means a live
 * remote session, which is the more important fact. */
static int statusd_set_relay(const char *value)
{
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0)
        return -1;
    char cmd[64];
    snprintf(cmd, sizeof(cmd), "SET ai.relay %s", value);
    int rc = send_line(fd, cmd) == 0 ? 0 : -1;
    close(fd);
    return rc;
}

/* `SET ai.screen <value>` (relay frames, R8/S2): the kill switch
 * (`off`/`revoke`) clears the SCREEN mark directly — a SIGTERM'd
 * agent never runs its session-end teardown, so without this the
 * pill would stick after the agent is gone. Best-effort, like the
 * relay SET above. */
static int statusd_set_screen(const char *value)
{
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0)
        return -1;
    char cmd[64];
    snprintf(cmd, sizeof(cmd), "SET ai.screen %s", value);
    int rc = send_line(fd, cmd) == 0 ? 0 : -1;
    close(fd);
    return rc;
}

/* `SET volume <n>` (Control Center, surface (i)): the volume slider's
 * statusd half. statusd owns the `volume` key (default 50) and the
 * tray reads it from the statusd snapshot, so the slider writes the
 * key here AND the audio level via `Sevyn.audioVolume` (audiod) —
 * the two halves are separate daemons and neither updates the other.
 * Best-effort like the relay/screen SETs above, but this verb reports
 * a dead statusd (exit 1) instead of swallowing it: the shell's
 * fire-and-forget call logs the failure. */
static int statusd_set_volume(int value)
{
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0)
        return -1;
    char cmd[64];
    snprintf(cmd, sizeof(cmd), "SET volume %d", value);
    int rc = send_line(fd, cmd) == 0 ? 0 : -1;
    close(fd);
    return rc;
}

/* Generic `SET <key> <value>` (notifications): the same connect +
 * send_line pattern as the relay/screen/volume SETs above, for keys
 * whose value is a short single token. statusd values are 64 chars
 * and its broadcast truncates at a 128-char line — never put JSON
 * here; keys carry only short ids/counts/flags and the payload
 * lives in a file. Best-effort: -1 when statusd cannot be reached
 * or the line does not fit. */
static int statusd_set_key(const char *key, const char *value)
{
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0)
        return -1;
    char cmd[128];
    if (snprintf(cmd, sizeof(cmd), "SET %s %s", key, value) >=
        (int)sizeof(cmd)) {
        close(fd);
        return -1;
    }
    int rc = send_line(fd, cmd) == 0 ? 0 : -1;
    close(fd);
    return rc;
}

/* `sevyn volume set <n>` — Control Center (surface (i)): write the
 * statusd `volume` key (0..100). Prints `volume=<n>`. */
static int cmd_volume(int argc, char **argv)
{
    if (argc != 4 || strcmp(argv[2], "set") != 0)
        return usage();
    char *end = NULL;
    long v = strtol(argv[3], &end, 10);
    if (end == argv[3] || *end != '\0' || v < 0 || v > 100) {
        fprintf(stderr, "error: volume must be an integer 0..100\n");
        return 1;
    }
    if (statusd_set_volume((int)v) != 0) {
        fprintf(stderr, "error: statusd unreachable\n");
        return 1;
    }
    printf("volume=%ld\n", v);
    return 0;
}

/* `sevyn brightness get|set <n>` — gap unit 26: the panel
 * backlight. statusd owns the hardware (it runs as root; sysfs
 * backlight writes need it) and the `brightness` key. `get` reads
 * the key through the statusd GET snapshot and prints
 * `brightness=<pct|unknown>`; `set` sends the privileged
 * SET_BRIGHTNESS verb and prints the applied percent statusd
 * replies with (the 5% floor clamps there, so `set 0` prints
 * `brightness=5`). No backlight on this hardware (QEMU) is an
 * honest error on set, never a silent no-op. */
static int cmd_brightness(int argc, char **argv)
{
    if (argc == 3 && strcmp(argv[2], "get") == 0) {
        int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
        if (fd < 0) {
            fprintf(stderr, "error: statusd unreachable\n");
            return 1;
        }
        if (send_line(fd, "GET") != 0) {
            close(fd);
            fprintf(stderr, "error: statusd unreachable\n");
            return 1;
        }
        char line[512];
        int got = 0;
        while (read_line(fd, line, sizeof(line)) > 0) {
            if (strncmp(line, "STATUS brightness ", 18) == 0) {
                printf("brightness=%s\n", line + 18);
                got = 1;
                break;
            }
        }
        close(fd);
        if (!got) {
            fprintf(stderr, "error: statusd did not report brightness\n");
            return 1;
        }
        return 0;
    }
    if (argc != 4 || strcmp(argv[2], "set") != 0)
        return usage();
    char *end = NULL;
    long v = strtol(argv[3], &end, 10);
    if (end == argv[3] || *end != '\0' || v < 0 || v > 100) {
        fprintf(stderr, "error: brightness must be an integer 0..100\n");
        return 1;
    }
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: statusd unreachable\n");
        return 1;
    }
    char cmd[64];
    snprintf(cmd, sizeof(cmd), "SET_BRIGHTNESS %ld", v);
    if (send_line(fd, cmd) != 0) {
        close(fd);
        fprintf(stderr, "error: statusd unreachable\n");
        return 1;
    }
    char reply[256];
    int n = read_line(fd, reply, sizeof(reply));
    close(fd);
    if (n <= 0) {
        fprintf(stderr, "error: statusd did not reply\n");
        return 1;
    }
    if (strncmp(reply, "OK ", 3) == 0) {
        printf("brightness=%s\n", reply + 3);
        return 0;
    }
    if (strncmp(reply, "ERR ", 4) == 0) {
        fprintf(stderr, "error: %s\n", reply + 4);
        return 1;
    }
    fprintf(stderr, "error: unexpected statusd reply: %s\n", reply);
    return 1;
}

/* `sevyn battery [status]` — the battery keys statusd publishes
 * (percent, state, AC, time remaining minutes, health percent),
 * read through the GET snapshot like `brightness get`. Missing keys
 * (an older daemon) read "unknown" — the receive timeout bounds the
 * wait, since GET has no end marker and the daemon keeps the
 * connection open. */
static int cmd_battery(int argc, char **argv)
{
    if (argc != 2 && !(argc == 3 && strcmp(argv[2], "status") == 0))
        return usage();
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: statusd unreachable\n");
        return 1;
    }
    struct timeval tv = { .tv_sec = 2, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    if (send_line(fd, "GET") != 0) {
        close(fd);
        fprintf(stderr, "error: statusd unreachable\n");
        return 1;
    }
    static const char *keys[] = {
        "battery", "battery.state", "battery.ac",
        "battery.time_remaining", "battery.health",
    };
    char vals[5][64];
    int found[5] = { 0, 0, 0, 0, 0 };
    for (int i = 0; i < 5; i++)
        snprintf(vals[i], sizeof(vals[i]), "unknown");
    char line[512];
    int nfound = 0;
    while (nfound < 5 && read_line(fd, line, sizeof(line)) > 0) {
        if (strncmp(line, "STATUS ", 7) != 0)
            continue;
        for (int i = 0; i < 5; i++) {
            size_t klen = strlen(keys[i]);
            if (!found[i] && strncmp(line + 7, keys[i], klen) == 0 &&
                line[7 + klen] == ' ') {
                snprintf(vals[i], sizeof(vals[i]), "%.63s",
                         line + 7 + klen + 1);
                found[i] = 1;
                nfound++;
            }
        }
    }
    close(fd);
    if (!found[0]) {
        fprintf(stderr, "error: statusd did not report battery\n");
        return 1;
    }
    printf("battery=%s\n", vals[0]);
    printf("battery.state=%s\n", vals[1]);
    printf("battery.ac=%s\n", vals[2]);
    printf("battery.time_remaining_minutes=%s\n", vals[3]);
    printf("battery.health=%s\n", vals[4]);
    return 0;
}

/* `sevyn storage status` — gap unit 47: disk usage for the data
 * volume (/data: user files, apps) and the system volume (/),
 * statvfs bytes as key=value lines Settings parses. Paths are
 * overridable for tests (SEVYN_STORAGE_DATA_PATH /
 * SEVYN_STORAGE_SYSTEM_PATH); a volume that cannot be stat'ed
 * reports unknown, never a fabricated zero. */
static void storage_volume(const char *name, const char *env,
                           const char *dflt)
{
    const char *path = getenv(env);
    if (!path || !*path)
        path = dflt;
    struct statvfs sv;
    printf("%s.path=%s\n", name, path);
    if (statvfs(path, &sv) != 0) {
        printf("%s.totalBytes=unknown\n", name);
        printf("%s.usedBytes=unknown\n", name);
        printf("%s.freeBytes=unknown\n", name);
        return;
    }
    unsigned long long total =
        (unsigned long long)sv.f_blocks * sv.f_frsize;
    unsigned long long freeb =
        (unsigned long long)sv.f_bavail * sv.f_frsize;
    printf("%s.totalBytes=%llu\n", name, total);
    printf("%s.usedBytes=%llu\n", name,
           total > freeb ? total - freeb : 0);
    printf("%s.freeBytes=%llu\n", name, freeb);
}

static int cmd_storage(int argc, char **argv)
{
    if (argc != 3 || strcmp(argv[2], "status") != 0)
        return usage();
    storage_volume("data", "SEVYN_STORAGE_DATA_PATH", "/data");
    storage_volume("system", "SEVYN_STORAGE_SYSTEM_PATH", "/");
    return 0;
}

/* Find the first https:// URL in `tailscale up` output (the
 * interactive-login URL). Returns 1 and copies it to out, 0 when
 * there is none. */
static int tailscale_find_auth_url(const char *out, char *url, size_t cap)
{
    const char *p = strstr(out, "https://");
    if (!p)
        return 0;
    size_t n = 0;
    while (p[n] && p[n] != ' ' && p[n] != '\t' && p[n] != '\n' &&
           p[n] != '\r' && n + 1 < cap) {
        url[n] = p[n];
        n++;
    }
    url[n] = '\0';
    return n > 0;
}

/* Run `tailscale up` in the foreground, streaming the child's
 * stdout to our stdout as it arrives. The interactive login path
 * (no --authkey) blocks until the user approves the auth URL on
 * another device, and the URL must reach Settings (via the
 * auth-URL file) while the command is still waiting — not after
 * it returns — so a plain run_capture (which only returns at
 * exit) cannot carry it. The moment the auth URL appears in the
 * output it is written to the auth-URL file (0600: a single-use
 * login link) so Settings can show it too; the Terminal user sees
 * the same URL in the streamed output. Returns the child's exit
 * code, or -1 when the spawn failed; *out gets a malloc'd
 * NUL-terminated stdout. */
static int tailscale_up_stream(char *const argv[], char **out)
{
    *out = calloc(1, 1);
    if (!*out)
        return -1;
    int pipefd[2];
    if (pipe(pipefd) != 0)
        return -1;
    pid_t pid = fork();
    if (pid < 0) {
        close(pipefd[0]);
        close(pipefd[1]);
        return -1;
    }
    if (pid == 0) {
        close(pipefd[0]);
        dup2(pipefd[1], STDOUT_FILENO);
        /* stderr stays on the console (the child's errors are
         * one-liners the user should see). */
        close(pipefd[1]);
        execvp(argv[0], argv);
        _exit(127);
    }
    close(pipefd[1]);
    size_t cap = 65536, len = 0;
    char *buf = malloc(cap);
    if (!buf) {
        close(pipefd[0]);
        return -1;
    }
    int url_written = 0;
    for (;;) {
        if (len + 4096 >= cap)
            break;
        ssize_t n = read(pipefd[0], buf + len, 4096);
        if (n <= 0)
            break;
        /* Echo the chunk to the Terminal as it arrives (the user
         * needs the auth URL while the command waits for
         * approval). The whole accumulated buffer is scanned each
         * chunk, so a URL split across two reads is still found
         * once it is complete. */
        fwrite(buf + len, 1, (size_t)n, stdout);
        fflush(stdout);
        len += (size_t)n;
        buf[len] = '\0';
        if (!url_written) {
            char url[1024];
            if (tailscale_find_auth_url(buf, url, sizeof(url))) {
                const char *upath = ai_relay_auth_url_path();
                FILE *uf = fopen(upath, "w");
                if (uf) {
                    fputs(url, uf);
                    fputc('\n', uf);
                    fclose(uf);
                    chmod(upath, 0600);
                    url_written = 1;
                }
            }
        }
    }
    close(pipefd[0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
    }
    buf[len] = '\0';
    free(*out);
    *out = buf;
    if (WIFEXITED(status))
        return WEXITSTATUS(status);
    return -1;
}

static int cmd_tailscale_status(void)
{
    char *const targv[] = { (char *)"tailscale", (char *)"status", NULL };
    char *out = NULL;
    int rc = run_capture(targv, &out);
    if (!out) {
        fprintf(stderr, "error: cannot run tailscale\n");
        return 1;
    }
    /* The two not-running states are plain sentences in the CLI's
     * output — check them before the exit code, because the
     * stopped state exits non-zero. */
    if (strstr(out, "Logged out.") != NULL) {
        printf("status: not logged in\n");
        print_relay_intent();
        print_relay_state();
        free(out);
        return 0;
    }
    if (strstr(out, "Tailscale is stopped.") != NULL) {
        printf("status: stopped\n");
        print_relay_intent();
        print_relay_state();
        free(out);
        return 0;
    }
    if (rc == 127) {
        /* execvp failed: no `tailscale` on PATH (the image stages
         * it at /usr/local/bin/tailscale; the host test fakes it). */
        fprintf(stderr, "error: tailscale not installed\n");
        free(out);
        return 1;
    }
    if (rc != 0) {
        fprintf(stderr, "error: tailscale daemon not reachable\n");
        free(out);
        return 1;
    }
    /* Running: one peer per line, the local node first. Peer lines
     * are listed (capped at 64 — tailnets in scope are tiny); the
     * count is exact even past the cap. */
    char self_ip[64] = "", self_host[64] = "";
    char peer_ip[64][64], peer_host[64][64];
    int npeers = 0, listed = 0;
    char *save = NULL;
    char *line = strtok_r(out, "\n", &save);
    while (line) {
        while (*line == ' ' || *line == '\t')
            line++;
        if (*line && *line != '#' &&
            strncmp(line, "Warning:", 8) != 0) {
            char ip[64], host[64];
            if (tailscale_parse_peer(line, ip, sizeof(ip), host,
                                     sizeof(host))) {
                if (!self_ip[0]) {
                    snprintf(self_ip, sizeof(self_ip), "%s", ip);
                    snprintf(self_host, sizeof(self_host), "%s", host);
                } else {
                    npeers++;
                    if (listed < 64) {
                        snprintf(peer_ip[listed],
                                 sizeof(peer_ip[listed]), "%s", ip);
                        snprintf(peer_host[listed],
                                 sizeof(peer_host[listed]), "%s", host);
                        listed++;
                    }
                }
            }
        }
        line = strtok_r(NULL, "\n", &save);
    }
    if (!self_ip[0]) {
        fprintf(stderr, "error: unexpected tailscale status output\n");
        free(out);
        return 1;
    }
    char dns[128] = "";
    first_nameserver(dns, sizeof(dns));
    printf("status: running\n");
    print_relay_intent();
    print_relay_state();
    printf("tailnet: %s\n", self_ip);
    printf("hostname: %s\n", self_host);
    printf("peers: %d\n", npeers);
    for (int i = 0; i < listed; i++)
        printf("peer: %s %s\n", peer_ip[i], peer_host[i]);
    printf("dns: %s\n", dns[0] ? dns : "none");
    free(out);
    return 0;
}

/* Sanitized one-line reason from `tailscale up` output for the
 * join failure message: last non-empty line, auth key and any
 * hskey-/tskey- token redacted, capped. The generic rc-only error
 * left Settings (and the user) with nothing to act on. */
static void tailscale_failure_reason(const char *out, const char *authkey,
                                     char *dst, size_t dstsz)
{
    dst[0] = '\0';
    if (!out)
        return;
    const char *line = out, *best = NULL;
    size_t bestlen = 0;
    for (const char *c = out;; c++) {
        if (*c == '\n' || *c == '\0') {
            const char *b = line;
            while (b < c && (*b == ' ' || *b == '\t' || *b == '\r'))
                b++;
            if (c > b) { best = b; bestlen = (size_t)(c - b); }
            if (*c == '\0')
                break;
            line = c + 1;
        }
    }
    if (!best)
        return;
    if (bestlen >= dstsz)
        bestlen = dstsz - 1;
    memcpy(dst, best, bestlen);
    dst[bestlen] = '\0';
    /* Redact the exact key, then any key-shaped token. */
    if (authkey && authkey[0]) {
        char *hit;
        while ((hit = strstr(dst, authkey)) != NULL)
            memset(hit, '*', strlen(authkey) < dstsz - (size_t)(hit - dst)
                                   ? strlen(authkey)
                                   : dstsz - (size_t)(hit - dst) - 1);
    }
    for (char *c = dst; *c; c++) {
        if (strncmp(c, "hskey-", 6) == 0 || strncmp(c, "tskey-", 6) == 0)
            while (*c && *c != ' ' && *c != '\t')
                *c++ = '*';
    }
}

/* `sevyn tailscale up --login-server <url> [--authkey <key> |
 * --file <path>] [--confirm] [--via <source>]` (relay 1b): join a
 * tailnet. The pre-provisioned auth key is the first path (no
 * browser needed — the key comes from the tailnet admin); without
 * one, `tailscale up` prints an interactive auth URL and waits
 * for approval on another device (the on-device browser is not a
 * reliable approval surface, so the URL is shown in the Terminal
 * and in Settings). --accept-dns=false is the default, not a
 * troubleshooting step: tailscaled with DNS acceptance on would
 * rewrite /etc/resolv.conf and fight udhcpc's rewrites on every
 * DHCP renewal (investigation §4.1); the device is addressed by
 * its 100.x tailnet IP and MagicDNS names are given up. The
 * login server has no default — it is the user's infrastructure,
 * not a shipped constant; the marker stores it so the boot
 * re-join needs no auth key (the node key in /data/tailscale
 * re-authenticates). A bare `up` (no --confirm) refuses after
 * printing what joining exposes, like `god on` (D1). */
static int cmd_tailscale_up(int argc, char **argv)
{
    const char *login_server = NULL;
    const char *authkey = NULL;
    const char *authkey_file = NULL;
    int confirm = 0;
    const char *via = "cli";
    for (int i = 3; i < argc; i++) {
        if (strcmp(argv[i], "--login-server") == 0 && i + 1 < argc) {
            login_server = argv[++i];
        } else if (strcmp(argv[i], "--authkey") == 0 && i + 1 < argc) {
            authkey = argv[++i];
        } else if (strcmp(argv[i], "--file") == 0 && i + 1 < argc) {
            authkey_file = argv[++i];
        } else if (strcmp(argv[i], "--confirm") == 0) {
            confirm = 1;
        } else if (strcmp(argv[i], "--via") == 0 && i + 1 < argc &&
                   (strcmp(argv[i + 1], "cli") == 0 ||
                    strcmp(argv[i + 1], "settings") == 0)) {
            via = argv[++i];
        } else {
            return usage();
        }
    }
    if (!login_server)
        return usage();
    if (authkey && authkey_file)
        return usage();
    if (strncmp(login_server, "http://", 7) != 0 &&
        strncmp(login_server, "https://", 8) != 0) {
        fprintf(stderr, "error: --login-server must be an http(s) URL\n");
        return 1;
    }
    if (!confirm) {
        /* Step one of the two-step confirm: show the exposure and
         * refuse. A bare non-interactive join never puts the
         * device on a tailnet. */
        print_relay_powers(stderr);
        fprintf(stderr,
                "To join the tailnet at %s, run:\n"
                "  sevyn tailscale up --login-server %s%s --confirm\n",
                login_server, login_server,
                authkey || authkey_file ? " --authkey <key>" : "");
        return 1;
    }
    char keybuf[512];
    if (authkey_file) {
        /* The file is read + unlinked at once (the comms-password
         * pattern): a single-use key must not linger. */
        if (read_password_file(authkey_file, keybuf, sizeof(keybuf)) !=
            0) {
            fprintf(stderr, "error: cannot read the auth key file\n");
            return 1;
        }
        authkey = keybuf;
    }
    char *targv[16];
    int ti = 0;
    targv[ti++] = (char *)"tailscale";
    targv[ti++] = (char *)"up";
    targv[ti++] = (char *)"--login-server";
    targv[ti++] = (char *)login_server;
    targv[ti++] = (char *)"--accept-dns=false";
    if (authkey) {
        /* A supplied key means (re)register with it: without
         * --force-reauth a stale local identity (node deleted
         * server-side) loops registering against the dead node
         * and never consumes the key. */
        targv[ti++] = (char *)"--force-reauth";
        targv[ti++] = (char *)"--authkey";
        targv[ti++] = (char *)authkey;
    }
    targv[ti++] = NULL;
    char *out = NULL;
    int rc;
    if (authkey) {
        /* Pre-provisioned key: completes immediately, no login
         * wait. */
        rc = run_capture(targv, &out);
    } else {
        /* Interactive login: streams the auth URL to the Terminal
         * and the auth-URL file while it waits for approval. */
        rc = tailscale_up_stream(targv, &out);
    }
    if (rc == 127) {
        fprintf(stderr, "error: tailscale not installed\n");
        free(out);
        return 1;
    }
    if (rc != 0) {
        /* The auth-URL file is stale on failure — remove it so
         * Settings stops showing a dead URL. */
        unlink(ai_relay_auth_url_path());
        char reason[320];
        tailscale_failure_reason(out, authkey, reason, sizeof(reason));
        if (reason[0])
            fprintf(stderr, "error: tailscale up failed (rc=%d): %s\n",
                    rc, reason);
        else
            fprintf(stderr, "error: tailscale up failed (rc=%d)\n", rc);
        free(out);
        return 1;
    }
    /* Success: the pending auth URL (if any) is spent — remove it
     * and write the R6 marker. ai.relay is NOT set here (Phase 2
     * ownership change — see statusd_set_relay): it now means the
     * relay session state, owned by the daemon + the `ai relay`
     * CLI. Joining the tailnet only makes the transport available;
     * the tray pill lights when a remote session is live. */
    unlink(ai_relay_auth_url_path());
    if (ai_relay_write_marker(login_server, via) != 0) {
        fprintf(stderr,
                "warning: joined the tailnet, but the relay marker "
                "could not be written — the device will not re-join "
                "after a reboot\n");
    }
    printf("Joined the tailnet.\n");
    free(out);
    return 0;
}

/* `sevyn tailscale down` (relay 1b): the kill switch. `tailscale
 * down` disconnects now and keeps the node registered (a later
 * `up` re-connects without re-auth); removing the marker is what
 * stops the boot re-join (R6). Leaving is always safe, so it needs
 * no confirm. If the disconnect itself fails (the daemon is not
 * running) the device is already off the tailnet, so the marker
 * is still removed — the kill switch must work even when the
 * daemon is broken — and the failure is only a warning. */
static int cmd_tailscale_down(void)
{
    char *const targv[] = { (char *)"tailscale", (char *)"down", NULL };
    char *out = NULL;
    int rc = run_capture(targv, &out);
    free(out);
    if (rc == 127) {
        fprintf(stderr, "error: tailscale not installed\n");
        return 1;
    }
    if (rc != 0) {
        fprintf(stderr,
                "warning: tailscale down failed (rc=%d) — the daemon "
                "was not reachable, so the device was already off "
                "the tailnet; removing the marker anyway so it does "
                "not re-join at boot\n",
                rc);
    }
    const char *marker = ai_relay_marker_path();
    if (unlink(marker) != 0 && errno != ENOENT) {
        fprintf(stderr, "error: cannot remove the relay marker: %s\n",
                strerror(errno));
        return 1;
    }
    /* ai.relay is NOT set here (Phase 2 ownership change — see
     * statusd_set_relay): leaving the tailnet ends the transport,
     * and the session state is the daemon's + the `ai relay` CLI's
     * to own. The agent, when enabled, is stopped by
     * `sevyn ai relay off`, not by leaving the tailnet. */
    printf("Left the tailnet.\n");
    return 0;
}

/* `sevyn tailscale revoke [--confirm]` (relay 1b): forget the
 * tailnet entirely. `tailscale logout` clears the node key — the
 * node is unregistered, and re-joining needs a fresh auth key.
 * The destructive one, so it needs --confirm like `god on`. Unlike
 * `down` (the kill switch, which must work when broken), revoke is
 * strict: a failed logout returns 1 without removing the marker,
 * so a half-forgotten node cannot silently linger. */
static int cmd_tailscale_revoke(int argc, char **argv)
{
    int confirm = 0;
    for (int i = 3; i < argc; i++) {
        if (strcmp(argv[i], "--confirm") == 0) {
            confirm = 1;
        } else {
            return usage();
        }
    }
    if (!confirm) {
        fprintf(stderr,
                "Revoke forgets this tailnet: the node is "
                "unregistered and re-joining needs a fresh auth key.\n"
                "To revoke, run: sevyn tailscale revoke --confirm\n");
        return 1;
    }
    char *const targv[] = { (char *)"tailscale", (char *)"logout", NULL };
    char *out = NULL;
    int rc = run_capture(targv, &out);
    free(out);
    if (rc == 127) {
        fprintf(stderr, "error: tailscale not installed\n");
        return 1;
    }
    if (rc != 0) {
        fprintf(stderr, "error: tailscale logout failed (rc=%d)\n", rc);
        return 1;
    }
    const char *marker = ai_relay_marker_path();
    if (unlink(marker) != 0 && errno != ENOENT) {
        fprintf(stderr, "error: cannot remove the relay marker: %s\n",
                strerror(errno));
        return 1;
    }
    unlink(ai_relay_auth_url_path());
    /* ai.relay is NOT set here (Phase 2 ownership change — see
     * statusd_set_relay): the session state belongs to the daemon
     * + the `ai relay` CLI, not the tailnet join state. */
    printf("Tailnet revoked.\n");
    return 0;
}

static int cmd_tailscale(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "status") == 0) {
        if (argc != 3)
            return usage();
        return cmd_tailscale_status();
    }
    if (strcmp(argv[2], "up") == 0)
        return cmd_tailscale_up(argc, argv);
    if (strcmp(argv[2], "down") == 0) {
        if (argc != 3)
            return usage();
        return cmd_tailscale_down();
    }
    if (strcmp(argv[2], "revoke") == 0)
        return cmd_tailscale_revoke(argc, argv);
    return usage();
}

static int cmd_net(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "status") == 0) {
        if (argc == 4 && strcmp(argv[3], "--json") == 0)
            return cmd_net_status_json();
        if (argc != 3)
            return usage();
        return cmd_net_status();
    }
    if (strcmp(argv[2], "dns") == 0) {
        if (argc != 4)
            return usage();
        return cmd_net_dns(argv[3]);
    }
    if (strcmp(argv[2], "announce") == 0) {
        if (argc != 3)
            return usage();
        return cmd_net_announce();
    }
    if (strcmp(argv[2], "resume") == 0) {
        if (argc != 3)
            return usage();
        return cmd_net_resume();
    }
    if (strcmp(argv[2], "wifi") == 0) {
        return cmd_net_wifi(argc, argv);
    }
    if (strcmp(argv[2], "wired") == 0) {
        return cmd_net_wired(argc, argv);
    }
    if (strcmp(argv[2], "fetch") == 0) {
        return cmd_net_fetch(argc, argv);
    }
    if (strcmp(argv[2], "download") == 0) {
        return cmd_net_download(argc, argv);
    }
    if (strcmp(argv[2], "tcp") == 0) {
        /* net tcp <host> <port>: is anything listening? A plain TCP
         * connect (no HTTP) — separates "nothing listening" from
         * "listening but the HTTP exchange fails" when debugging
         * a service (e.g. Chromium's CDP on 9222). */
        if (argc != 5)
            return usage();
        struct addrinfo hints;
        memset(&hints, 0, sizeof(hints));
        hints.ai_family = AF_UNSPEC;
        hints.ai_socktype = SOCK_STREAM;
        struct addrinfo *res = NULL;
        if (getaddrinfo(argv[3], argv[4], &hints, &res) != 0) {
            printf("tcp: %s:%s resolve failed\n", argv[3], argv[4]);
            return 1;
        }
        int fd = socket(res->ai_family, SOCK_STREAM, 0);
        if (fd < 0) {
            freeaddrinfo(res);
            return 1;
        }
        struct timeval tv = { .tv_sec = 5, .tv_usec = 0 };
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
        int ok = connect(fd, res->ai_addr, res->ai_addrlen) == 0;
        close(fd);
        freeaddrinfo(res);
        printf("tcp: %s:%s %s\n", argv[3], argv[4],
               ok ? "open" : "closed");
        return ok ? 0 : 1;
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* tokrah — the M6 third-party bring-up.                                */
/*                                                                      */
/* `sevyn app run <appId> [--seconds N] [--width W] [--height H]
 * [--input <path>] [--out <path>] [--name <n>] [--color <#hex>]
 * [--glyph <g>] [--permissions <csv>] [--open <path>]` launches any installed
 * system app headless in the RN host (M9): no window, the bundle
 * still mounts and presents, ops go to --out as JSON and to the
 * console as compact ops lines, input arrives from --input. The
 * check drives the M9 app screens through it (Settings wifi UI,
 * calculator arithmetic, calendar, store list, notes) — the same
 * pattern as `sevyn tokrah run` (M6), generalised. The bundle
 * resolves from the installed registry
 * (/var/lib/sevyn/apps/<id>/app.hbc, seeded from pristine on first
 * boot); the identity flags default to the app id itself (the
 * template apps switch on Sevyn.appId, so name/color/glyph only
 * matter for the header). --open <path> forwards to the host, which
 * exposes it as Sevyn.openFile (the open-with delivery). The host runs DETACHED, as in cmd_tokrah:
 * a headless run outlasts the exec bridge's 10 s synchronous window.
 * ------------------------------------------------------------------ */

#define APPS_DIR "/var/lib/sevyn/apps"

/* `sevyn app build <src-dir> [--out <bundle>] [--bundler <esbuild|metro>]`
 * builds an app source dir into a .sevyn bundle: manifest.json +
 * index.tsx (or .ts/.js) + assets/. The real work lives in
 * v2/app-build/build-user-app.mjs (bundler -> hermesc -> zip); this
 * verb just runs it under the staged node (code-server's bundled node,
 * SEVYN_NODE override) and propagates its exit code. --bundler is
 * passed through verbatim (esbuild is the script's default); an
 * unknown bundler fails loudly in the script, not here. The toolchain
 * is staged in the image at /usr/share/sevyn/app-build/; on an image
 * without it the verb says so instead of failing obscurely. */
#define APP_BUILD_NODE "/usr/share/sevyn/code-server/lib/node"
#define APP_BUILD_SCRIPT "/usr/share/sevyn/app-build/build-user-app.mjs"

/* The .sevyn bundle loader (same resolution as appd: SEVYN_LOADER env,
 * default /usr/local/bin/sevyn-loader). `sevyn app verify` runs it
 * directly — verify is read-only and needs no daemon. */
#define LOADER_BIN "/usr/local/bin/sevyn-loader"

static int cmd_app_build(int argc, char **argv)
{
    if (argc < 4)
        return usage();
    const char *src = argv[3];
    const char *out = NULL;
    const char *bundler = NULL;
    for (int i = 4; i < argc; i++) {
        if (strcmp(argv[i], "--out") == 0 && i + 1 < argc) {
            out = argv[++i];
        } else if (strcmp(argv[i], "--bundler") == 0 && i + 1 < argc) {
            bundler = argv[++i];
        } else {
            return usage();
        }
    }
    const char *node = getenv("SEVYN_NODE");
    if (!node || !*node)
        node = APP_BUILD_NODE;
    const char *script = getenv("SEVYN_APP_BUILD_SCRIPT");
    if (!script || !*script)
        script = APP_BUILD_SCRIPT;
    struct stat st;
    if (stat(node, &st) != 0) {
        fprintf(stderr,
                "error: app build toolchain is not installed (no %s — "
                "update to a newer image)\n",
                node);
        return 1;
    }
    if (stat(script, &st) != 0) {
        fprintf(stderr,
                "error: app build script is not installed (no %s — "
                "update to a newer image)\n",
                script);
        return 1;
    }
    const char *args[10];
    int n = 0;
    args[n++] = node;
    args[n++] = script;
    args[n++] = "--src";
    args[n++] = src;
    if (out) {
        args[n++] = "--out";
        args[n++] = out;
    }
    if (bundler) {
        args[n++] = "--bundler";
        args[n++] = bundler;
    }
    args[n] = NULL;
    pid_t pid = fork();
    if (pid < 0) {
        fprintf(stderr, "error: cannot fork for the app build\n");
        return 1;
    }
    if (pid == 0) {
        execv(node, (char *const *)args);
        fprintf(stderr, "error: cannot exec %s\n", node);
        _exit(1);
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR)
            return 1;
    }
    if (WIFEXITED(status))
        return WEXITSTATUS(status);
    return 1;
}

/* `sevyn app install <bundle>` hands the bundle to appd's INSTALL
 * verb over /run/sevyn-apps.sock (SEVYN_APPS_SOCK override) and
 * prints the daemon's reply. The loader does the real work — the
 * manifest check, the bundleHash check, the signature policy — so a
 * user bundle can never replace a system or protected app. */
#define DEFAULT_APPS_SOCK "/run/sevyn-apps.sock"

/* `sevyn app close <id>` stops every running instance of the app via
 * appd's CLOSE verb over /run/sevyn-apps.sock (SEVYN_APPS_SOCK
 * override) and prints the daemon's reply. appd matches the id against
 * running apps only — an id that is not running is an error
 * ("not-running"), never a silent success. The id validation is the
 * same as `run`'s (registry directory names: alnum, `-`, `_`) even
 * though CLOSE never touches a path, so a mistyped id fails here with
 * usage instead of reaching the daemon. */
static int cmd_app_close(int argc, char **argv)
{
    if (argc != 4)
        return usage();
    const char *app_id = argv[3];
    for (const char *p = app_id; *p; p++) {
        if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '_'))
            return usage();
    }
    int fd = connect_sock("SEVYN_APPS_SOCK", DEFAULT_APPS_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: cannot connect to appd (%s)\n",
                DEFAULT_APPS_SOCK);
        return 1;
    }
    char line[16384];
    if (snprintf(line, sizeof(line), "CLOSE %s", app_id) >=
        (int)sizeof(line)) {
        fprintf(stderr, "error: app id too long\n");
        close(fd);
        return 1;
    }
    if (send_line(fd, line) != 0) {
        fprintf(stderr, "error: cannot send CLOSE to appd\n");
        close(fd);
        return 1;
    }
    if (read_line(fd, line, sizeof(line)) <= 0) {
        fprintf(stderr, "error: no reply from appd\n");
        close(fd);
        return 1;
    }
    close(fd);
    return print_reply(line);
}

static int cmd_app_install(int argc, char **argv)
{
    if (argc != 4)
        return usage();
    int fd = connect_sock("SEVYN_APPS_SOCK", DEFAULT_APPS_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: cannot connect to appd (%s)\n",
                DEFAULT_APPS_SOCK);
        return 1;
    }
    char line[16384];
    if (snprintf(line, sizeof(line), "INSTALL %s", argv[3]) >=
        (int)sizeof(line)) {
        fprintf(stderr, "error: bundle path too long\n");
        close(fd);
        return 1;
    }
    if (send_line(fd, line) != 0) {
        fprintf(stderr, "error: cannot send INSTALL to appd\n");
        close(fd);
        return 1;
    }
    if (read_line(fd, line, sizeof(line)) <= 0) {
        fprintf(stderr, "error: no reply from appd\n");
        close(fd);
        return 1;
    }
    close(fd);
    return print_reply(line);
}

/* `sevyn app uninstall <id>` hands the id to appd's UNINSTALL
 * (the mirror of cmd_app_install above — the Store's Uninstall
 * button runs this through its cli.exec permission; appd already
 * speaks UNINSTALL, only the CLI forwarder was missing). The
 * loader refuses protected apps and running apps. */
static int cmd_app_uninstall(int argc, char **argv)
{
    if (argc != 4)
        return usage();
    int fd = connect_sock("SEVYN_APPS_SOCK", DEFAULT_APPS_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: cannot connect to appd (%s)\n",
                DEFAULT_APPS_SOCK);
        return 1;
    }
    char line[16384];
    if (snprintf(line, sizeof(line), "UNINSTALL %s", argv[3]) >=
        (int)sizeof(line)) {
        fprintf(stderr, "error: app id too long\n");
        close(fd);
        return 1;
    }
    if (send_line(fd, line) != 0) {
        fprintf(stderr, "error: cannot send UNINSTALL to appd\n");
        close(fd);
        return 1;
    }
    if (read_line(fd, line, sizeof(line)) <= 0) {
        fprintf(stderr, "error: no reply from appd\n");
        close(fd);
        return 1;
    }
    close(fd);
    return print_reply(line);
}

/* ------------------------------------------------------------------ */
/* `sevyn notify` — developer push notifications (notification      */
/* system). A local caller posts a notification as an installed app:  */
/*                                                                    */
/*   sevyn notify --title <t> --body <b> --app <id>                  */
/*       [--action open-app:<id>|open-url:<url>|open-room:<room>]    */
/*       [--icon <path>]                                             */
/*                                                                    */
/* --app is REQUIRED: attribution must be explicit, a script cannot  */
/* post anonymously. The app must exist in the registry AND its      */
/* manifest (/var/lib/sevyn/apps/<id>/manifest.json) must declare    */
/* "notifications" in its permissions array — otherwise the verb     */
/* refuses with a clear error, no banner, exit non-zero. A manifest  */
/* that cannot be read is a refusal, never an allow. On allow the    */
/* post JSON goes to the inbox file                                  */
/* /data/.sevyn/notifications-inbox/<postId>.json (postId            */
/* `n_<epochMs>_<4 hex>`, title truncated to 48 chars, body to 120)  */
/* and `notifications.post` is SET to the post id via statusd — the  */
/* same inbox + key the overlay drains for Sevyn.notify posts. Only  */
/* the short post id goes in the status value (statusd values are 64 */
/* chars; never JSON). If the SET fails the inbox file is removed    */
/* again: the overlay only drains on the key change, so a file with  */
/* no key would be a post that can never arrive. Spoofing note: a    */
/* local CLI caller names its own --app, so nothing here can prove   */
/* the caller IS that app — the overlay re-validates the app id +    */
/* manifest permission on intake, and a spoofed post from an app     */
/* without the permission is dropped + logged there.                 */
/* ------------------------------------------------------------------ */

#define NOTIFY_INBOX_DIR "/data/.sevyn/notifications-inbox"

/* Does the installed app's manifest declare the "notifications"
 * permission? The manifest is a JSON object whose "permissions" is
 * an array of strings (build-user-app.mjs validates the same shape
 * at build time). This is deliberately a small string check, not a
 * JSON parser (this file has none): it finds the "permissions" key,
 * then looks for the exact quoted string "\"notifications\""
 * inside the array that follows it. Returns 1 when the permission
 * is present, 0 when the app/manifest is missing, unreadable, or
 * the permission is absent. */
static int manifest_has_notifications(const char *app_id)
{
    char path[512];
    if (snprintf(path, sizeof(path), "%s/%s/manifest.json", APPS_DIR,
                 app_id) >= (int)sizeof(path))
        return 0;
    char *text = read_file_cap(path, 8192);
    if (!text)
        return 0;
    int ok = 0;
    const char *perms = strstr(text, "\"permissions\"");
    if (perms) {
        const char *open = strchr(perms, '[');
        const char *close = open ? strchr(open, ']') : NULL;
        if (open && close) {
            const char *hit = strstr(open, "\"notifications\"");
            ok = hit != NULL && hit < close;
        }
    }
    free(text);
    return ok;
}

/* Truncate a UTF-8 string to at most max bytes without splitting a
 * multi-byte sequence (same rule as the host's truncateUtf8):
 * when the byte at the cut is a continuation byte, the character
 * starting before the cut runs past it, so back off to that
 * character's lead byte and drop it. dst holds cap bytes incl. NUL. */
static void notify_truncate_utf8(const char *src, char *dst, size_t cap,
                                 size_t max)
{
    size_t n = strlen(src);
    if (n > max)
        n = max;
    if (n >= cap)
        n = cap - 1;
    while (n > 0 && ((unsigned char)src[n] & 0xC0) == 0x80)
        n--;
    memcpy(dst, src, n);
    dst[n] = '\0';
}

/* Build a post id `n_<epochMs>_<4 lowercase hex>` and return the
 * epoch ms for the post's "ts" field. The hex tag mixes the low
 * bits of the timestamp with the pid and a per-process counter so
 * two posts in the same millisecond still differ. */
static long long notify_post_id(char *out, size_t cap)
{
    struct timespec ts;
    long long ms = 0;
    if (clock_gettime(CLOCK_REALTIME, &ts) == 0)
        ms = (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
    static unsigned counter = 0;
    unsigned tag = (unsigned)((ms & 0xffff) ^ ((unsigned)getpid() << 4) ^
                              counter++);
    snprintf(out, cap, "n_%lld_%04x", ms, tag & 0xffff);
    return ms;
}

struct notify_action {
    char type[16];
    char target[1024];
};

/* Post one notification through the inbox + statusd mechanism:
 * write /data/.sevyn/notifications-inbox/<postId>.json (title
 * truncated to 48 chars, body to 120 — the overlay's caps), then
 * SET notifications.post to the post id. If the SET fails the inbox
 * file is removed again: the overlay only drains on the key change,
 * so a file with no key would be a post that can never arrive.
 * Returns 0 on success (post_id_out receives the id), 1 when the
 * inbox dir cannot be created, 2 when the inbox path is too long,
 * 3 when the inbox file cannot be written/finished, 4 when statusd
 * is unreachable. errno is preserved for the caller's message on
 * 1/3. The inbox dir is overridable (SEVYN_NOTIFY_INBOX_DIR) for
 * host-side tests, the SEVYN_FILES_CLIPBOARD idiom. Callers own
 * attribution policy: `sevyn notify` checks the app manifest first;
 * `sevyn screenshot` posts as the reserved system id (the overlay
 * accepts that id without a manifest — see notifications.ts). */
static int notify_post_inbox(const char *app, const char *title,
                             const char *body, const char *icon,
                             const struct notify_action *actions,
                             int n_actions, char *post_id_out,
                             size_t post_id_cap)
{
    char title_t[49];
    char body_t[121];
    notify_truncate_utf8(title, title_t, sizeof(title_t), 48);
    notify_truncate_utf8(body, body_t, sizeof(body_t), 120);
    char post_id[64];
    long long epoch_ms = notify_post_id(post_id, sizeof(post_id));
    const char *inbox_dir =
        env_or("SEVYN_NOTIFY_INBOX_DIR", NOTIFY_INBOX_DIR);
    if (ai_mkdir_p(inbox_dir) != 0)
        return 1;
    char path[512];
    if (snprintf(path, sizeof(path), "%s/%s.json", inbox_dir,
                 post_id) >= (int)sizeof(path))
        return 2;
    FILE *f = fopen(path, "w");
    if (!f)
        return 3;
    fputs("{\"v\":1,\"id\":\"", f);
    fprint_json_escaped(f, post_id);
    fputs("\",\"appId\":\"", f);
    fprint_json_escaped(f, app);
    fputs("\",\"title\":\"", f);
    fprint_json_escaped(f, title_t);
    fputs("\",\"body\":\"", f);
    fprint_json_escaped(f, body_t);
    fprintf(f, "\",\"ts\":%lld", epoch_ms);
    if (icon && *icon) {
        fputs(",\"icon\":\"", f);
        fprint_json_escaped(f, icon);
        fputc('"', f);
    }
    if (n_actions > 0) {
        fputs(",\"actions\":[", f);
        for (int i = 0; i < n_actions; i++) {
            const char *key =
                strcmp(actions[i].type, "open-app") == 0
                    ? "appId"
                    : (strcmp(actions[i].type, "open-url") == 0
                           ? "url"
                           : "roomId");
            if (i)
                fputc(',', f);
            fputs("{\"type\":\"", f);
            fprint_json_escaped(f, actions[i].type);
            fputs("\",\"", f);
            fprint_json_escaped(f, key);
            fputs("\":\"", f);
            fprint_json_escaped(f, actions[i].target);
            fputs("\"}", f);
        }
        fputc(']', f);
    }
    fputs("}\n", f);
    if (fclose(f) != 0) {
        int saved_errno = errno;
        unlink(path);
        errno = saved_errno;
        return 3;
    }
    if (statusd_set_key("notifications.post", post_id) != 0) {
        unlink(path);
        return 4;
    }
    if (post_id_out && post_id_cap > 0)
        snprintf(post_id_out, post_id_cap, "%s", post_id);
    return 0;
}

static int cmd_notify(int argc, char **argv)
{
    const char *title = NULL;
    const char *body = NULL;
    const char *app = NULL;
    const char *icon = NULL;
    struct notify_action actions[4];
    int n_actions = 0;
    for (int i = 2; i < argc; i++) {
        if (strcmp(argv[i], "--title") == 0 && i + 1 < argc) {
            title = argv[++i];
        } else if (strcmp(argv[i], "--body") == 0 && i + 1 < argc) {
            body = argv[++i];
        } else if (strcmp(argv[i], "--app") == 0 && i + 1 < argc) {
            app = argv[++i];
        } else if (strcmp(argv[i], "--icon") == 0 && i + 1 < argc) {
            icon = argv[++i];
        } else if (strcmp(argv[i], "--action") == 0 && i + 1 < argc) {
            const char *a = argv[++i];
            const char *colon = strchr(a, ':');
            if (!colon || colon == a || !colon[1])
                return usage();
            size_t tlen = (size_t)(colon - a);
            if (tlen >= sizeof(actions[0].type))
                return usage();
            if (!((tlen == 8 && strncmp(a, "open-app", 8) == 0) ||
                  (tlen == 8 && strncmp(a, "open-url", 8) == 0) ||
                  (tlen == 9 && strncmp(a, "open-room", 9) == 0)))
                return usage();
            if (n_actions >= 4) {
                fprintf(stderr, "error: notify: at most 4 --action flags\n");
                return 1;
            }
            memcpy(actions[n_actions].type, a, tlen);
            actions[n_actions].type[tlen] = '\0';
            if (snprintf(actions[n_actions].target,
                         sizeof(actions[0].target), "%s",
                         colon + 1) >= (int)sizeof(actions[0].target)) {
                fprintf(stderr, "error: notify: action target too long\n");
                return 1;
            }
            n_actions++;
        } else {
            return usage();
        }
    }
    if (!title || !*title || !body || !*body || !app || !*app)
        return usage();
    /* --app must be a registry directory name: anything else could
     * walk out of APPS_DIR (the same validation as `app run` /
     * `app close`). */
    for (const char *p = app; *p; p++) {
        if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '_'))
            return usage();
    }
    char app_dir[512];
    struct stat st;
    if (snprintf(app_dir, sizeof(app_dir), "%s/%s", APPS_DIR, app) >=
        (int)sizeof(app_dir))
        return usage();
    if (stat(app_dir, &st) != 0 || !S_ISDIR(st.st_mode)) {
        fprintf(stderr, "error: notify: app '%s' is not installed\n", app);
        return 1;
    }
    if (!manifest_has_notifications(app)) {
        fprintf(stderr,
                "error: notify: app '%s' does not declare the "
                "\"notifications\" permission in its manifest "
                "(%s/%s/manifest.json) — no notification posted\n",
                app, APPS_DIR, app);
        return 1;
    }
    char post_id[64];
    int post_rc = notify_post_inbox(app, title, body, icon, actions,
                                    n_actions, post_id, sizeof(post_id));
    if (post_rc == 1) {
        fprintf(stderr, "error: notify: cannot create %s: %s\n",
                env_or("SEVYN_NOTIFY_INBOX_DIR", NOTIFY_INBOX_DIR),
                strerror(errno));
        return 1;
    }
    if (post_rc == 2) {
        fprintf(stderr, "error: notify: inbox path too long\n");
        return 1;
    }
    if (post_rc == 3) {
        fprintf(stderr, "error: notify: cannot write inbox file: %s\n",
                strerror(errno));
        return 1;
    }
    if (post_rc != 0) {
        fprintf(stderr,
                "error: notify: statusd unreachable — no notification "
                "posted\n");
        return 1;
    }
    printf("ok id=%s app=%s\n", post_id, app);
    return 0;
}

/* ------------------------------------------------------------------ */
/* `sevyn screenshot` — gap unit 23 (audit row 49): the user         */
/* screenshot verb. The compositor already captures (Genesis bridge  */
/* `capture` op, with a path override); this verb is the last mile:  */
/* pick a kept filename in Pictures, ask the bridge for the frame,   */
/* print path=<...>, and post a system notification.                 */
/*                                                                    */
/*   sevyn screenshot                                                  */
/*                                                                    */
/* Landing spot: /data/Pictures — the Files sidebar's Pictures       */
/* folder (Files.tsx FAVORITE_DIRS). Photos scans /data/Pictures as  */
/* a library root too (photos-lib.ts PICTURES_DIR), so the shot      */
/* lands in the Screenshots smart album (matched by filename) with   */
/* the macOS name shape Photos already parses:                        */
/* "Screenshot YYYY-MM-DD at H.MM.SS.png" (local time). A name that  */
/* already exists gets a " 2", " 3", ... suffix — a kept screenshot */
/* is never overwritten (the one-file rule is the relay capture's,   */
/* not the user's).                                                   */
/*                                                                    */
/* Bridge protocol (Genesis capture.rs; the relay client in           */
/* v2/rn/host-rs/sevyn-relay/src/capture.rs is the other consumer):  */
/* one JSON line {"v":1,"op":"capture","path":"<abs path>"} over     */
/* $XDG_RUNTIME_DIR/sevyn-compositor.sock (fallback                   */
/* /run/sevyn-compositor.sock), reply lines read until the capture   */
/* reply arrives (deferred one loop iteration). The sensitive-       */
/* surface refusal is inherited: with a lock/password surface        */
/* visible the compositor refuses, writes nothing, and this verb     */
/* prints the error and exits non-zero — no file, no notification.   */
/* Full-screen only in v1 (region/window capture needs selection     */
/* UI); no clipboard copy (image clipboard does not exist yet).      */
/*                                                                    */
/* Notification: posted as the reserved system id through the same   */
/* inbox + statusd mechanism as `sevyn notify`, without an app       */
/* manifest (the overlay accepts the system id — notifications.ts    */
/* SYSTEM_NOTIFICATION_APP_ID; `sevyn notify --app system` still     */
/* refuses, system is not an installed app). Tapping it opens        */
/* Photos. Best-effort: if the post fails the screenshot is still    */
/* saved, so the verb warns on stderr and still exits 0 with the     */
/* path — failing would invite a retry and a duplicate file.         */
/*                                                                    */
/* Test overrides (the SEVYN_FILES_CLIPBOARD idiom):                  */
/* SEVYN_SCREENSHOT_DIR, SEVYN_COMPOSITOR_SOCK.                       */
/* ------------------------------------------------------------------ */

#define SCREENSHOT_DIR_DEFAULT "/data/Pictures"
#define SCREENSHOT_SYSTEM_APP "system"
#define SCREENSHOT_REPLY_TIMEOUT_S 30

/* The compositor bridge socket: explicit override, else
 * $XDG_RUNTIME_DIR/sevyn-compositor.sock, else /run/... — the same
 * resolution as the relay's default_capture_sock. */
static int screenshot_sock_path(char *out, size_t cap)
{
    const char *explicit = getenv("SEVYN_COMPOSITOR_SOCK");
    if (explicit && *explicit)
        return snprintf(out, cap, "%s", explicit) < (int)cap ? 0 : -1;
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    if (runtime && *runtime)
        return snprintf(out, cap, "%s/sevyn-compositor.sock",
                        runtime) < (int)cap
                   ? 0
                   : -1;
    return snprintf(out, cap, "/run/sevyn-compositor.sock") < (int)cap
               ? 0
               : -1;
}

/* Escape src as JSON string content into dst. Returns 0, or -1 when
 * it does not fit. */
static int screenshot_json_escape(char *dst, size_t cap, const char *src)
{
    size_t n = 0;
    for (const char *p = src; *p; p++) {
        unsigned char c = (unsigned char)*p;
        char enc[8];
        const char *rep;
        if (c == '"') {
            rep = "\\\"";
        } else if (c == '\\') {
            rep = "\\\\";
        } else if (c < 0x20) {
            snprintf(enc, sizeof(enc), "\\u%04x", c);
            rep = enc;
        } else {
            enc[0] = (char)c;
            enc[1] = '\0';
            rep = enc;
        }
        size_t rlen = strlen(rep);
        if (n + rlen + 1 > cap)
            return -1;
        memcpy(dst + n, rep, rlen);
        n += rlen;
    }
    if (n + 1 > cap)
        return -1;
    dst[n] = '\0';
    return 0;
}

/* The "ok" boolean in a bridge reply line: 1 true, 0 false, -1
 * absent/malformed. */
static int bridge_reply_ok(const char *line)
{
    const char *p = strstr(line, "\"ok\"");
    if (!p)
        return -1;
    p = strchr(p + 4, ':');
    if (!p)
        return -1;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    if (strncmp(p, "true", 4) == 0)
        return 1;
    if (strncmp(p, "false", 5) == 0)
        return 0;
    return -1;
}

static int cmd_screenshot(int argc, char **argv)
{
    (void)argv;
    if (argc != 2)
        return usage();
    const char *dir =
        env_or("SEVYN_SCREENSHOT_DIR", SCREENSHOT_DIR_DEFAULT);
    if (ai_mkdir_p(dir) != 0) {
        fprintf(stderr, "error: screenshot: cannot create %s: %s\n",
                dir, strerror(errno));
        return 1;
    }
    time_t now = time(NULL);
    struct tm tmv;
    if (!localtime_r(&now, &tmv)) {
        fprintf(stderr, "error: screenshot: cannot read local time\n");
        return 1;
    }
    char base[128];
    snprintf(base, sizeof(base),
             "Screenshot %04d-%02d-%02d at %d.%02d.%02d",
             tmv.tm_year + 1900, tmv.tm_mon + 1, tmv.tm_mday,
             tmv.tm_hour, tmv.tm_min, tmv.tm_sec);
    /* First free name wins; never overwrite a kept screenshot. */
    char path[1024];
    int chosen = 0;
    for (int i = 1; i <= 1000 && !chosen; i++) {
        int len = i == 1
                      ? snprintf(path, sizeof(path), "%s/%s.png", dir,
                                 base)
                      : snprintf(path, sizeof(path), "%s/%s %d.png",
                                 dir, base, i);
        if (len >= (int)sizeof(path)) {
            fprintf(stderr, "error: screenshot: path too long\n");
            return 1;
        }
        struct stat st;
        if (stat(path, &st) != 0 && errno == ENOENT)
            chosen = 1;
    }
    if (!chosen) {
        fprintf(stderr,
                "error: screenshot: no free filename in %s\n", dir);
        return 1;
    }
    char sock[512];
    if (screenshot_sock_path(sock, sizeof(sock)) != 0) {
        fprintf(stderr,
                "error: screenshot: compositor socket path too long\n");
        return 1;
    }
    int fd = connect_unix_path(sock);
    if (fd < 0) {
        fprintf(stderr,
                "error: screenshot: cannot connect to compositor "
                "socket %s: %s\n",
                sock, strerror(errno));
        return 1;
    }
    struct timeval tv = { .tv_sec = SCREENSHOT_REPLY_TIMEOUT_S,
                          .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    char escaped[2048];
    char request[2304];
    if (screenshot_json_escape(escaped, sizeof(escaped), path) != 0 ||
        snprintf(request, sizeof(request),
                 "{\"v\":1,\"op\":\"capture\",\"path\":\"%s\"}",
                 escaped) >= (int)sizeof(request)) {
        close(fd);
        fprintf(stderr, "error: screenshot: path too long\n");
        return 1;
    }
    if (send_line(fd, request) != 0) {
        close(fd);
        fprintf(stderr,
                "error: screenshot: cannot send capture request\n");
        return 1;
    }
    /* Read reply lines until the capture reply (deferred one loop
     * iteration; other lines are not capture replies and are
     * skipped, the relay client's rule). Bounded so a peer spewing
     * junk cannot wedge the verb past the read timeout. */
    char line[4096];
    int ok = -1;
    char *err_text = NULL;
    for (int i = 0; i < 64; i++) {
        int n = read_line(fd, line, sizeof(line));
        if (n <= 0)
            break;
        char *op = json_string_after(line, NULL, "\"op\"");
        int is_capture = op && strcmp(op, "capture") == 0;
        free(op);
        if (!is_capture)
            continue;
        ok = bridge_reply_ok(line);
        if (ok == 0)
            err_text = json_string_after(line, NULL, "\"error\"");
        break;
    }
    close(fd);
    if (ok < 0) {
        fprintf(stderr,
                "error: screenshot: no capture reply from compositor\n");
        return 1;
    }
    if (ok == 0) {
        /* Refusal (e.g. sensitive surface): the compositor wrote
         * nothing; claim no file and post no notification. */
        fprintf(stderr, "error: screenshot: %s\n",
                err_text ? err_text : "capture failed");
        free(err_text);
        return 1;
    }
    struct stat st;
    if (stat(path, &st) != 0 || st.st_size <= 0) {
        fprintf(stderr,
                "error: screenshot: compositor reported success but "
                "no file at %s\n",
                path);
        return 1;
    }
    const char *name = strrchr(path, '/');
    name = name ? name + 1 : path;
    char body[256];
    snprintf(body, sizeof(body), "Saved to Pictures: %.100s", name);
    struct notify_action action;
    memset(&action, 0, sizeof(action));
    snprintf(action.type, sizeof(action.type), "open-app");
    snprintf(action.target, sizeof(action.target), "photos");
    if (notify_post_inbox(SCREENSHOT_SYSTEM_APP, "Screenshot saved",
                          body, NULL, &action, 1, NULL, 0) != 0)
        fprintf(stderr,
                "warning: screenshot saved but the notification "
                "could not be posted\n");
    printf("path=%s\n", path);
    return 0;
}

/* `sevyn app verify <bundle>`: fork/exec the loader (`sevyn-loader
 * verify <bundle>`), forward its stdout verbatim to our own stdout,
 * and return the loader's exit code (0 valid, 2 bad bundle, 3 policy
 * refusal; 1 usage / loader cannot run). The loader's own log lines go
 * to its stderr, which is inherited, so stdout stays machine-readable
 * (id=/name=/version=/system=/signature=/permissions=, or error=). */
static int cmd_app_verify(int argc, char **argv)
{
    if (argc != 4)
        return usage();
    const char *loader = env_or("SEVYN_LOADER", LOADER_BIN);
    int pipefd[2];
    if (pipe(pipefd) != 0) {
        fprintf(stderr, "error: cannot create pipe: %s\n", strerror(errno));
        return 1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        fprintf(stderr, "error: fork failed: %s\n", strerror(errno));
        close(pipefd[0]);
        close(pipefd[1]);
        return 1;
    }
    if (pid == 0) {
        close(pipefd[0]);
        dup2(pipefd[1], STDOUT_FILENO);
        close(pipefd[1]);
        execl(loader, loader, "verify", argv[3], (char *)NULL);
        _exit(1); /* loader cannot run */
    }
    close(pipefd[1]);
    char buf[4096];
    ssize_t r;
    while ((r = read(pipefd[0], buf, sizeof(buf))) > 0) {
        size_t off = 0;
        while (off < (size_t)r) {
            ssize_t w = write(STDOUT_FILENO, buf + off, (size_t)r - off);
            if (w < 0) {
                if (errno == EINTR)
                    continue;
                break;
            }
            off += (size_t)w;
        }
    }
    close(pipefd[0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR)
            return 1;
    }
    if (WIFEXITED(status))
        return WEXITSTATUS(status);
    return 1;
}

/* ------------------------------------------------------------------ */
/* Developer verbs (Sevyn Code full IDE, Slice A): create / list /   */
/* launch / stop / logs / dev. build/install/uninstall/verify/close  */
/* already existed; these close the on-device dev loop so a          */
/* developer never needs the dock or a manual catalog edit:          */
/*   sevyn app create ~/Projects/my-app                              */
/*   sevyn app dev    ~/Projects/my-app   (watch + relaunch)         */
/*   sevyn app logs   my-app --follow                                */
/* ------------------------------------------------------------------ */

static int valid_app_id(const char *id)
{
    size_t n = strlen(id);
    if (n < 1 || n > 64 || strcmp(id, "shell") == 0)
        return 0;
    if (!((id[0] >= 'a' && id[0] <= 'z') ||
          (id[0] >= '0' && id[0] <= '9')))
        return 0;
    for (size_t i = 1; i < n; i++) {
        char c = id[i];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
              c == '-' || c == '_'))
            return 0;
    }
    return 1;
}

/* One appd round-trip: send "<verb> <arg>", print the reply. */
static int appd_verb(const char *verb, const char *arg)
{
    int fd = connect_sock("SEVYN_APPS_SOCK", DEFAULT_APPS_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: cannot connect to appd (%s)\n",
                DEFAULT_APPS_SOCK);
        return 1;
    }
    char line[16384];
    if (snprintf(line, sizeof(line), "%s %s", verb, arg) >=
        (int)sizeof(line)) {
        fprintf(stderr, "error: argument too long\n");
        close(fd);
        return 1;
    }
    if (send_line(fd, line) != 0) {
        fprintf(stderr, "error: cannot send %s to appd\n", verb);
        close(fd);
        return 1;
    }
    if (read_line(fd, line, sizeof(line)) <= 0) {
        fprintf(stderr, "error: no reply from appd\n");
        close(fd);
        return 1;
    }
    close(fd);
    return print_reply(line);
}

static int cmd_app_launch(int argc, char **argv)
{
    if (argc < 4 || argc > 5)
        return usage();
    if (!valid_app_id(argv[3]))
        return usage();
    if (argc == 4)
        return appd_verb("LAUNCH", argv[3]);
    char arg[16384];
    if (snprintf(arg, sizeof(arg), "%s %s", argv[3], argv[4]) >=
        (int)sizeof(arg)) {
        fprintf(stderr, "error: path too long\n");
        return 1;
    }
    return appd_verb("LAUNCH", arg);
}

/* `sevyn app list [--raw]`: appd LIST replies with one
 * "APP <id>|<name>|<version>|<color>|<glyph>|system=..|..." line
 * per installed app, then "OK list". Default output is a readable
 * id/name/version table; --raw passes the loader lines through. */
static int cmd_app_list(int argc, char **argv)
{
    int raw = 0;
    if (argc == 4 && strcmp(argv[3], "--raw") == 0)
        raw = 1;
    else if (argc != 3)
        return usage();
    int fd = connect_sock("SEVYN_APPS_SOCK", DEFAULT_APPS_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: cannot connect to appd (%s)\n",
                DEFAULT_APPS_SOCK);
        return 1;
    }
    if (send_line(fd, "LIST") != 0) {
        fprintf(stderr, "error: cannot send LIST to appd\n");
        close(fd);
        return 1;
    }
    char line[16384];
    int count = 0;
    for (;;) {
        if (read_line(fd, line, sizeof(line)) <= 0) {
            fprintf(stderr, "error: no reply from appd\n");
            close(fd);
            return 1;
        }
        if (strncmp(line, "OK ", 3) == 0)
            break;
        if (strncmp(line, "ERR ", 4) == 0) {
            fprintf(stderr, "error: %s\n", line + 4);
            close(fd);
            return 1;
        }
        if (strncmp(line, "APP ", 4) != 0)
            continue;
        const char *l = line + 4;
        count++;
        if (raw) {
            printf("%s\n", l);
            continue;
        }
        /* id|name|version|... — copy the first three fields. */
        char id[65] = "", name[65] = "", version[32] = "";
        const char *f[3] = { id, name, version };
        size_t caps[3] = { sizeof(id), sizeof(name), sizeof(version) };
        const char *p = l;
        for (int i = 0; i < 3 && p; i++) {
            const char *bar = strchr(p, '|');
            size_t n = bar ? (size_t)(bar - p) : strlen(p);
            if (n >= caps[i])
                n = caps[i] - 1;
            memcpy((char *)f[i], p, n);
            ((char *)f[i])[n] = '\0';
            p = bar ? bar + 1 : NULL;
        }
        printf("%-28s %-36s %s\n", id, name, version);
    }
    close(fd);
    if (count == 0)
        printf("no apps installed\n");
    return 0;
}

/* `sevyn app logs <id> [--follow] [--lines <n>]`: appd tees every
 * launched app's stdout/stderr to /data/logs/<id>.log
 * (SEVYN_APP_LOG_DIR override, same env appd honours). Default
 * prints the last 200 lines; --follow keeps printing new output
 * until Ctrl-C (survives the app restarting: a truncated/rotated
 * file is reopened from the top). */
static int cmd_app_logs(int argc, char **argv)
{
    if (argc < 4)
        return usage();
    const char *app_id = argv[3];
    if (!valid_app_id(app_id))
        return usage();
    int follow = 0;
    long lines = 200;
    for (int i = 4; i < argc; i++) {
        if (strcmp(argv[i], "--follow") == 0 ||
            strcmp(argv[i], "-f") == 0) {
            follow = 1;
        } else if (strcmp(argv[i], "--lines") == 0 && i + 1 < argc) {
            lines = atol(argv[++i]);
            if (lines < 0)
                return usage();
        } else {
            return usage();
        }
    }
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/%s.log",
                 env_or("SEVYN_APP_LOG_DIR", "/data/logs"), app_id) >=
        (int)sizeof(path)) {
        fprintf(stderr, "error: log path too long\n");
        return 1;
    }
    FILE *f = fopen(path, "r");
    if (!f) {
        fprintf(stderr,
                "error: no log for %s yet (%s) — launch the app "
                "first; appd writes the log from launch\n",
                app_id, path);
        return 1;
    }
    /* Tail: scan once, remembering the offset where the last
     * `lines` lines begin (ring of line-start offsets). */
    long *starts = NULL;
    if (lines > 0) {
        starts = malloc(sizeof(long) * (size_t)lines);
        if (!starts) {
            fclose(f);
            return 1;
        }
    }
    long pos = 0, ring = 0, total = 0;
    int c;
    int at_start = 1;
    while ((c = fgetc(f)) != EOF) {
        if (at_start && lines > 0) {
            starts[ring] = pos;
            ring = (ring + 1) % lines;
            total++;
        }
        at_start = (c == '\n');
        pos++;
    }
    long begin = 0;
    if (lines > 0 && total > lines)
        begin = starts[ring];
    free(starts);
    fseek(f, begin, SEEK_SET);
    char buf[8192];
    size_t r;
    while ((r = fread(buf, 1, sizeof(buf), f)) > 0)
        fwrite(buf, 1, r, stdout);
    fflush(stdout);
    if (!follow) {
        fclose(f);
        return 0;
    }
    long offset = ftell(f);
    for (;;) {
        usleep(250 * 1000);
        struct stat st;
        if (stat(path, &st) != 0)
            continue; /* rotated away; wait for it to reappear */
        if (st.st_size < offset) {
            /* Truncated/rotated under us: reopen from the top. */
            fclose(f);
            f = fopen(path, "r");
            if (!f) {
                offset = 0;
                continue;
            }
            offset = 0;
        }
        clearerr(f);
        fseek(f, offset, SEEK_SET);
        while ((r = fread(buf, 1, sizeof(buf), f)) > 0)
            fwrite(buf, 1, r, stdout);
        fflush(stdout);
        offset = ftell(f);
    }
}

static int write_text_file(const char *path, const char *text)
{
    FILE *f = fopen(path, "wx"); /* never clobber */
    if (!f)
        return -1;
    int ok = fputs(text, f) >= 0;
    if (fclose(f) != 0)
        ok = 0;
    return ok ? 0 : -1;
}

/* `sevyn app create <dir> [--id <id>] [--name <name>]`: scaffold a
 * buildable .sevyn app source tree. The template is the same shape
 * as v2/apps/test/rn-tictactoe (the source the image build proves):
 * manifest.json validated by build-user-app.mjs, index.tsx entered
 * through AppRegistry + runApplication, assets/ for bundle assets.
 * Refuses to write into a non-empty directory. */
static int cmd_app_create(int argc, char **argv)
{
    if (argc < 4)
        return usage();
    const char *dir = argv[3];
    const char *id = NULL;
    const char *name = NULL;
    for (int i = 4; i < argc; i++) {
        if (strcmp(argv[i], "--id") == 0 && i + 1 < argc)
            id = argv[++i];
        else if (strcmp(argv[i], "--name") == 0 && i + 1 < argc)
            name = argv[++i];
        else
            return usage();
    }
    /* Default id/name from the directory basename. */
    char base[128];
    const char *slash = strrchr(dir, '/');
    const char *bn = slash ? slash + 1 : dir;
    if (!*bn && slash) { /* trailing slash: use the previous part */
        const char *end = slash;
        while (end > dir && end[-1] == '/')
            end--;
        const char *start = end;
        while (start > dir && start[-1] != '/')
            start--;
        size_t n = (size_t)(end - start);
        if (n >= sizeof(base))
            n = sizeof(base) - 1;
        memcpy(base, start, n);
        base[n] = '\0';
    } else {
        snprintf(base, sizeof(base), "%s", bn);
    }
    char id_buf[65];
    if (!id) {
        size_t n = 0;
        for (const char *p = base; *p && n + 1 < sizeof(id_buf); p++) {
            char ch = (char)tolower((unsigned char)*p);
            if ((ch >= 'a' && ch <= 'z') ||
                (ch >= '0' && ch <= '9') || ch == '-' || ch == '_')
                id_buf[n++] = ch;
            else if (n > 0 && id_buf[n - 1] != '-')
                id_buf[n++] = '-';
        }
        while (n > 0 && id_buf[n - 1] == '-')
            n--;
        id_buf[n] = '\0';
        id = id_buf;
    }
    if (!valid_app_id(id)) {
        fprintf(stderr,
                "error: invalid app id '%s' (lowercase letters, "
                "digits, - and _, starting with a letter or digit; "
                "pass --id)\n",
                id);
        return 1;
    }
    char name_buf[65];
    if (!name) {
        snprintf(name_buf, sizeof(name_buf), "%s", base);
        name = name_buf;
    }
    if (strlen(name) < 1 || strlen(name) > 64 || strchr(name, '"') ||
        strchr(name, '\\') || strchr(name, '/') || strchr(name, '\n')) {
        fprintf(stderr, "error: invalid app name '%s'\n", name);
        return 1;
    }
    struct stat st;
    if (stat(dir, &st) == 0) {
        if (!S_ISDIR(st.st_mode)) {
            fprintf(stderr, "error: %s exists and is not a directory\n",
                    dir);
            return 1;
        }
        DIR *d = opendir(dir);
        struct dirent *de;
        int empty = 1;
        while (d && (de = readdir(d)) != NULL) {
            if (strcmp(de->d_name, ".") != 0 &&
                strcmp(de->d_name, "..") != 0)
                empty = 0;
        }
        if (d)
            closedir(d);
        if (!empty) {
            fprintf(stderr,
                    "error: %s is not empty — create refuses to "
                    "write into an existing tree\n",
                    dir);
            return 1;
        }
    } else if (ai_mkdir_p(dir) != 0) {
        fprintf(stderr, "error: cannot create %s: %s\n", dir,
                strerror(errno));
        return 1;
    }
    char path[PATH_MAX];
    char glyph[2] = { (char)toupper((unsigned char)name[0]), '\0' };
    char manifest[1024];
    snprintf(manifest, sizeof(manifest),
             "{\n"
             "  \"id\": \"%s\",\n"
             "  \"name\": \"%s\",\n"
             "  \"version\": \"0.1.0\",\n"
             "  \"color\": \"#5B5BD6\",\n"
             "  \"glyph\": \"%s\",\n"
             "  \"permissions\": []\n"
             "}\n",
             id, name, glyph);
    snprintf(path, sizeof(path), "%s/manifest.json", dir);
    if (write_text_file(path, manifest) != 0) {
        fprintf(stderr, "error: cannot write %s: %s\n", path,
                strerror(errno));
        return 1;
    }
    char index_tsx[4096];
    snprintf(index_tsx, sizeof(index_tsx),
             "// %s — a SevynOS app. Plain React Native: View/Text\n"
             "// from 'react-native', entered through AppRegistry.\n"
             "//\n"
             "//   sevyn app dev .     build, install, launch, watch\n"
             "//   sevyn app logs %s --follow\n"
             "import * as React from \"react\";\n"
             "import { AppRegistry, View, Text, Pressable } from "
             "\"react-native\";\n"
             "\n"
             "function App(): React.ReactElement {\n"
             "  const [count, setCount] = React.useState(0);\n"
             "  return (\n"
             "    <View style={{ flex: 1, padding: 24,\n"
             "                   backgroundColor: \"#f9fafb\" }}>\n"
             "      <Text style={{ fontSize: 28, fontWeight: \"bold\" "
             "}}>\n"
             "        %s\n"
             "      </Text>\n"
             "      <Text style={{ fontSize: 16, marginTop: 8 }}>\n"
             "        Edit index.tsx and save — sevyn app dev "
             "rebuilds\n"
             "        and relaunches automatically.\n"
             "      </Text>\n"
             "      <Pressable\n"
             "        onPress={() => setCount(count + 1)}\n"
             "        style={{ marginTop: 24, padding: 16,\n"
             "                 backgroundColor: \"#5B5BD6\",\n"
             "                 borderRadius: 12, alignItems: \"center\" "
             "}}>\n"
             "        <Text style={{ color: \"#ffffff\", fontSize: 16 "
             "}}>\n"
             "          {\"Tapped \" + count + \" times\"}\n"
             "        </Text>\n"
             "      </Pressable>\n"
             "    </View>\n"
             "  );\n"
             "}\n"
             "\n"
             "AppRegistry.registerComponent(\"%s\", () => App);\n"
             "// No native side calls runApplication on SevynOS, so\n"
             "// the entry calls it itself (rootTag 1 is the host's\n"
             "// single root surface).\n"
             "AppRegistry.runApplication(\"%s\", { rootTag: 1 });\n",
             name, id, name, id, id);
    snprintf(path, sizeof(path), "%s/index.tsx", dir);
    if (write_text_file(path, index_tsx) != 0) {
        fprintf(stderr, "error: cannot write %s: %s\n", path,
                strerror(errno));
        return 1;
    }
    snprintf(path, sizeof(path), "%s/assets", dir);
    ai_mkdir_p(path);
    snprintf(path, sizeof(path), "%s/assets/.gitkeep", dir);
    write_text_file(path, "");
    char readme[2048];
    snprintf(readme, sizeof(readme),
             "# %s\n"
             "\n"
             "A SevynOS `.sevyn` app (id `%s`).\n"
             "\n"
             "## Develop\n"
             "\n"
             "```\n"
             "sevyn app dev .                 # build, install, "
             "launch, watch for saves\n"
             "sevyn app logs %s --follow    # app stdout/stderr\n"
             "```\n"
             "\n"
             "## Ship a bundle\n"
             "\n"
             "```\n"
             "sevyn app build . --out %s.sevyn\n"
             "sevyn app verify %s.sevyn\n"
             "sevyn app install %s.sevyn\n"
             "```\n"
             "\n"
             "`manifest.json` declares id/name/version/color/glyph "
             "and the\n"
             "permissions the app needs (status.read, cli.exec, "
             "camera,\n"
             "microphone, browser, notifications). Entry point is "
             "`index.tsx`;\n"
             "files under `assets/` ship inside the bundle.\n",
             name, id, id, id, id, id);
    snprintf(path, sizeof(path), "%s/README.md", dir);
    write_text_file(path, readme);
    snprintf(path, sizeof(path), "%s/tsconfig.json", dir);
    write_text_file(path,
                    "{\n"
                    "  \"compilerOptions\": {\n"
                    "    \"target\": \"ES2022\",\n"
                    "    \"module\": \"ESNext\",\n"
                    "    \"jsx\": \"react\",\n"
                    "    \"moduleResolution\": \"bundler\",\n"
                    "    \"strict\": true,\n"
                    "    \"skipLibCheck\": true,\n"
                    "    \"noEmit\": true\n"
                    "  },\n"
                    "  \"include\": [\"index.tsx\"]\n"
                    "}\n");
    printf("created %s (id %s)\n", dir, id);
    printf("next: sevyn app dev %s\n", dir);
    return 0;
}

/* --- sevyn app dev: build -> install -> launch, then watch --- */

/* Newest mtime (ns) anywhere under dir, skipping build output and
 * VCS/dependency trees. Returns 0 when nothing readable. */
static long long tree_newest_mtime(const char *dir, int depth)
{
    if (depth > 8)
        return 0;
    DIR *d = opendir(dir);
    if (!d)
        return 0;
    long long newest = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.')
            continue;
        if (strcmp(de->d_name, "node_modules") == 0 ||
            strcmp(de->d_name, "dist") == 0)
            continue;
        char path[PATH_MAX];
        if (snprintf(path, sizeof(path), "%s/%s", dir, de->d_name) >=
            (int)sizeof(path))
            continue;
        struct stat st;
        if (stat(path, &st) != 0)
            continue;
        if (S_ISDIR(st.st_mode)) {
            long long sub = tree_newest_mtime(path, depth + 1);
            if (sub > newest)
                newest = sub;
        } else {
            size_t l = strlen(de->d_name);
            if (l > 6 && strcmp(de->d_name + l - 6, ".sevyn") == 0)
                continue; /* our own build output */
            long long mt = (long long)st.st_mtim.tv_sec * 1000000000LL +
                           st.st_mtim.tv_nsec;
            if (mt > newest)
                newest = mt;
        }
    }
    closedir(d);
    return newest;
}

/* Read "id" out of <src>/manifest.json (json_string_after above). */
static char *manifest_id(const char *src)
{
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/manifest.json", src) >=
        (int)sizeof(path))
        return NULL;
    char *text = read_file_cap(path, 65536);
    if (!text)
        return NULL;
    char *id = json_string_after(text, NULL, "\"id\"");
    free(text);
    return id;
}

static volatile sig_atomic_t g_dev_stop = 0;
static void dev_on_signal(int sig)
{
    (void)sig;
    g_dev_stop = 1;
}

/* One dev cycle: build to a temp bundle, install it, relaunch.
 * A failed build/install keeps the running app untouched and
 * returns non-zero; the watcher keeps watching so the next save
 * retries. Relaunch is close+launch: state resets per cycle (the
 * host has no JS-bundle reload path — this is the honest
 * substitute for Fast Refresh, not a claim of it). */
static int dev_cycle(const char *src, const char *id,
                     const char *bundler)
{
    char bundle[PATH_MAX];
    snprintf(bundle, sizeof(bundle), "/tmp/sevyn-dev-%s.sevyn", id);
    char *build_argv[9];
    int n = 0;
    build_argv[n++] = (char *)"sevyn";
    build_argv[n++] = (char *)"app";
    build_argv[n++] = (char *)"build";
    build_argv[n++] = (char *)src;
    build_argv[n++] = (char *)"--out";
    build_argv[n++] = bundle;
    if (bundler) {
        build_argv[n++] = (char *)"--bundler";
        build_argv[n++] = (char *)bundler;
    }
    build_argv[n] = NULL;
    if (cmd_app_build(n, build_argv) != 0) {
        fprintf(stderr, "dev: build failed — fix and save to retry\n");
        return 1;
    }
    char *install_argv[5] = { (char *)"sevyn", (char *)"app",
                              (char *)"install", bundle, NULL };
    if (cmd_app_install(4, install_argv) != 0) {
        fprintf(stderr,
                "dev: install failed — fix and save to retry\n");
        return 1;
    }
    /* Close any running instance (not-running is fine), then
     * launch fresh so the new bundle is what runs. */
    appd_verb("CLOSE", id);
    if (appd_verb("LAUNCH", id) != 0) {
        fprintf(stderr, "dev: launch failed\n");
        return 1;
    }
    printf("dev: %s running — logs: sevyn app logs %s --follow\n", id,
           id);
    fflush(stdout);
    return 0;
}

static int cmd_app_dev(int argc, char **argv)
{
    if (argc < 4)
        return usage();
    const char *src = argv[3];
    const char *bundler = NULL;
    for (int i = 4; i < argc; i++) {
        if (strcmp(argv[i], "--bundler") == 0 && i + 1 < argc)
            bundler = argv[++i];
        else
            return usage();
    }
    char *id = manifest_id(src);
    if (!id || !valid_app_id(id)) {
        fprintf(stderr,
                "error: no valid manifest.json id in %s "
                "(scaffold one with: sevyn app create <dir>)\n",
                src);
        free(id);
        return 1;
    }
    signal(SIGINT, dev_on_signal);
    signal(SIGTERM, dev_on_signal);
    printf("dev: building %s (%s) — Ctrl-C stops watching\n", id, src);
    fflush(stdout);
    dev_cycle(src, id, bundler);
    long long seen = tree_newest_mtime(src, 0);
    while (!g_dev_stop) {
        usleep(500 * 1000);
        long long now = tree_newest_mtime(src, 0);
        if (now > seen) {
            /* Debounce: wait for the save burst to settle so a
             * multi-file save builds once, on complete files. */
            long long settle;
            do {
                settle = now;
                usleep(300 * 1000);
                now = tree_newest_mtime(src, 0);
            } while (now > settle && !g_dev_stop);
            seen = now;
            if (g_dev_stop)
                break;
            printf("dev: change detected, rebuilding %s\n", id);
            fflush(stdout);
            /* The id can change in manifest.json; re-read it. */
            char *new_id = manifest_id(src);
            if (new_id && valid_app_id(new_id)) {
                free(id);
                id = new_id;
            } else {
                free(new_id);
            }
            dev_cycle(src, id, bundler);
            seen = tree_newest_mtime(src, 0);
        }
    }
    printf("dev: stopped watching (app keeps running; "
           "sevyn app stop %s to close it)\n",
           id);
    free(id);
    return 0;
}

static int cmd_app(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "build") == 0)
        return cmd_app_build(argc, argv);
    if (strcmp(argv[2], "install") == 0)
        return cmd_app_install(argc, argv);
    if (strcmp(argv[2], "uninstall") == 0)
        return cmd_app_uninstall(argc, argv);
    if (strcmp(argv[2], "verify") == 0)
        return cmd_app_verify(argc, argv);
    if (strcmp(argv[2], "close") == 0 ||
        strcmp(argv[2], "stop") == 0)
        return cmd_app_close(argc, argv);
    if (strcmp(argv[2], "create") == 0)
        return cmd_app_create(argc, argv);
    if (strcmp(argv[2], "list") == 0)
        return cmd_app_list(argc, argv);
    if (strcmp(argv[2], "launch") == 0)
        return cmd_app_launch(argc, argv);
    if (strcmp(argv[2], "logs") == 0)
        return cmd_app_logs(argc, argv);
    if (strcmp(argv[2], "dev") == 0)
        return cmd_app_dev(argc, argv);
    if (argc < 4 || strcmp(argv[2], "run") != 0)
        return usage();
    const char *app_id = argv[3];
    /* App ids are registry directory names: reject anything that
     * could escape /var/lib/sevyn/apps (no slashes, no dots). */
    for (const char *p = app_id; *p; p++) {
        if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '_'))
            return usage();
    }
    int seconds = 30;
    int width = 800;
    int height = 500;
    const char *input = NULL;
    const char *out = NULL;
    const char *name = app_id;
    const char *color = "#6b7280";
    const char *glyph = "?";
    const char *permissions = NULL;
    const char *open_path = NULL;
    for (int i = 4; i < argc; i++) {
        if (strcmp(argv[i], "--seconds") == 0 && i + 1 < argc) {
            seconds = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--width") == 0 && i + 1 < argc) {
            width = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc) {
            height = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--input") == 0 && i + 1 < argc) {
            input = argv[++i];
        } else if (strcmp(argv[i], "--out") == 0 && i + 1 < argc) {
            out = argv[++i];
        } else if (strcmp(argv[i], "--name") == 0 && i + 1 < argc) {
            name = argv[++i];
        } else if (strcmp(argv[i], "--color") == 0 && i + 1 < argc) {
            color = argv[++i];
        } else if (strcmp(argv[i], "--glyph") == 0 && i + 1 < argc) {
            glyph = argv[++i];
        } else if (strcmp(argv[i], "--permissions") == 0 && i + 1 < argc) {
            permissions = argv[++i];
        } else if (strcmp(argv[i], "--open") == 0 && i + 1 < argc) {
            open_path = argv[++i];
        } else {
            return usage();
        }
    }
    char bundle[PATH_MAX];
    if (snprintf(bundle, sizeof(bundle), "%s/%s/app.hbc", APPS_DIR,
                 app_id) >= (int)sizeof(bundle)) {
        fprintf(stderr, "error: app id too long\n");
        return 1;
    }
    struct stat st;
    if (stat(bundle, &st) != 0) {
        fprintf(stderr, "error: %s is not installed (no %s)\n", app_id,
                bundle);
        return 1;
    }
    char secs[16], wbuf[16], hbuf[16];
    snprintf(secs, sizeof(secs), "%d", seconds);
    snprintf(wbuf, sizeof(wbuf), "%d", width);
    snprintf(hbuf, sizeof(hbuf), "%d", height);
    const char *args[40];
    int n = 0;
    args[n++] = SHELL_BIN;
    args[n++] = "--bundle";
    args[n++] = bundle;
    args[n++] = "--width";
    args[n++] = wbuf;
    args[n++] = "--height";
    args[n++] = hbuf;
    args[n++] = "--app";
    args[n++] = app_id;
    args[n++] = "--name";
    args[n++] = name;
    args[n++] = "--color";
    args[n++] = color;
    args[n++] = "--glyph";
    args[n++] = glyph;
    if (permissions) {
        args[n++] = "--permissions";
        args[n++] = permissions;
    }
    if (open_path) {
        args[n++] = "--open";
        args[n++] = open_path;
    }
    args[n++] = "--headless";
    args[n++] = "--headless-seconds";
    args[n++] = secs;
    if (input) {
        args[n++] = "--headless-input";
        args[n++] = input;
    }
    if (out) {
        args[n++] = "--headless-out";
        args[n++] = out;
    }
    args[n] = NULL;
    pid_t pid = fork();
    if (pid < 0) {
        fprintf(stderr, "error: cannot fork for the headless host\n");
        return 1;
    }
    if (pid == 0) {
        setsid();
        int nullfd = open("/dev/null", O_RDONLY);
        if (nullfd >= 0)
            dup2(nullfd, STDIN_FILENO);
        int consolefd = open("/dev/console", O_WRONLY);
        if (consolefd >= 0) {
            dup2(consolefd, STDOUT_FILENO);
            dup2(consolefd, STDERR_FILENO);
        }
        execv(SHELL_BIN, (char *const *)args);
        fprintf(stderr, "error: cannot exec %s\n", SHELL_BIN);
        _exit(1);
    }
    printf("app run started (pid %d, %ds, detached)\n", (int)pid,
           seconds);
    return 0;
}

/* `sevyn tokrah run [--seconds N] [--input <path>] [--out <path>]`    */
/* launches Tokrah headless in the RN host: no window, the bundle       */
/* still mounts and presents, ops go to --out as JSON, input arrives    */
/* from --input. The M6 check drives a full live session through it.    */
/* The host runs DETACHED: a headless run outlasts the exec bridge's    */
/* 10 s synchronous window, so the CLI forks, the parent returns at    */
/* once, and the child logs to the console until the run ends.          */
/*                                                                      */
/* Bundle lookup: the installed registry copy first, then the image's   */
/* staged copy, then the pristine bundle (which the loader would        */
/* install — here we just point at the staged hbc the image build      */
/* leaves next to it). A missing bundle is a plain error, not a        */
/* silent no-op: Tokrah is a third-party app, not part of the image.   */
/* ------------------------------------------------------------------ */

#define TOKRAH_REGISTRY_HBC "/var/lib/sevyn/apps/tokrah/app.hbc"
#define TOKRAH_STAGED_HBC "/usr/share/sevyn/tokrah/tokrah.hbc"

static int cmd_tokrah(int argc, char **argv)
{
    if (argc < 3 || strcmp(argv[2], "run") != 0)
        return usage();
    int seconds = 30;
    int width = 800;
    int height = 500;
    const char *input = NULL;
    const char *out = NULL;
    for (int i = 3; i < argc; i++) {
        if (strcmp(argv[i], "--seconds") == 0 && i + 1 < argc) {
            seconds = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--width") == 0 && i + 1 < argc) {
            width = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc) {
            height = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--input") == 0 && i + 1 < argc) {
            input = argv[++i];
        } else if (strcmp(argv[i], "--out") == 0 && i + 1 < argc) {
            out = argv[++i];
        } else {
            return usage();
        }
    }
    const char *bundle = NULL;
    struct stat st;
    if (stat(TOKRAH_REGISTRY_HBC, &st) == 0)
        bundle = TOKRAH_REGISTRY_HBC;
    else if (stat(TOKRAH_STAGED_HBC, &st) == 0)
        bundle = TOKRAH_STAGED_HBC;
    if (!bundle) {
        fprintf(stderr,
                "error: Tokrah is not installed (no %s and no %s); "
                "install the .sevyn bundle first\n",
                TOKRAH_REGISTRY_HBC, TOKRAH_STAGED_HBC);
        return 1;
    }
    char secs[16], wbuf[16], hbuf[16];
    snprintf(secs, sizeof(secs), "%d", seconds);
    snprintf(wbuf, sizeof(wbuf), "%d", width);
    snprintf(hbuf, sizeof(hbuf), "%d", height);
    const char *args[] = {
        SHELL_BIN,      "--bundle",   bundle,
        "--width",      wbuf,         "--height",
        hbuf,           "--app",      "tokrah",
        "--name",       "Tokrah",     "--color",
        "#E52B42",      "--glyph",    "T",
        "--permissions", "cli.exec",  "--headless",
        "--headless-seconds", secs,  NULL,
        NULL,           NULL,         NULL,
        NULL,           NULL,         NULL,
    };
    /* The host runs detached: a headless run lasts longer than the
     * exec bridge's 10 s synchronous window, so the CLI forks and
     * the parent returns at once. The child takes a new session,
     * points stdin at /dev/null and stdout/stderr at the console
     * (so its HOST lines still reach the serial log and it no
     * longer holds the bridge's pipe), then execs the host. The
     * ops JSON lands in --out when the run finishes. */
    int n = 0;
    while (args[n])
        n++;
    if (input) {
        args[n++] = "--headless-input";
        args[n++] = input;
    }
    if (out) {
        args[n++] = "--headless-out";
        args[n++] = out;
    }
    args[n] = NULL;
    pid_t pid = fork();
    if (pid < 0) {
        fprintf(stderr, "error: cannot fork for the headless host\n");
        return 1;
    }
    if (pid == 0) {
        setsid();
        int nullfd = open("/dev/null", O_RDONLY);
        if (nullfd >= 0)
            dup2(nullfd, STDIN_FILENO);
        int consolefd = open("/dev/console", O_WRONLY);
        if (consolefd >= 0) {
            dup2(consolefd, STDOUT_FILENO);
            dup2(consolefd, STDERR_FILENO);
        }
        execv(SHELL_BIN, (char *const *)args);
        fprintf(stderr, "error: cannot exec %s\n", SHELL_BIN);
        _exit(1);
    }
    printf("tokrah run started (pid %d, %ds, detached)\n", (int)pid,
           seconds);
    return 0;
}

/* ------------------------------------------------------------------ */
/* install (M11 + installer v2): install SevynOS onto any disk  */
/*                                                                    */
/* The live image boots from USB; the installer puts SevynOS onto    */
/* an internal disk ALONGSIDE any detected OS (Windows, Linux,       */
/* macOS), onto a whole disk (explicitly confirmed — it erases       */
/* everything on that disk), or portably onto a USB stick (boot      */
/* it on any machine, no NVRAM entry). It never touches another      */
/* OS partition's bytes, never installs onto the boot disk, and      */
/* never writes without an explicit confirmation (the RN Confirm    */
/* button, or --yes on the CLI).                                      */
/*                                                                    */
/* Why its own ESP: a Windows 11 ESP is typically 100-260 MiB,       */
/* while the SevynOS kernel + initramfs is ~450 MiB (and the M9 ESP  */
/* sync peaks near 1000 MiB) — SevynOS cannot live on the Windows    */
/* ESP. The installer creates a SevynOS ESP in free space, and GRUB  */
/* on it chainloads the Windows Boot Manager from the Windows ESP.   */
/*                                                                    */
/* ESP size (permanent update fix, 2026-12-12): fresh installs get   */
/* a 2048 MiB ESP. The old 1152 MiB ESP stranded the GF65 when the   */
/* gzip initramfs reached 559 MiB (updater peak 1164 > 1152, apply   */
/* refused forever). 2048 leaves real headroom for boot-set growth;  */
/* the formula guard (v2/image/check-esp-budget.py) still caps every */
/* nightly against the LEGACY 1152 MiB ESP so existing installs can  */
/* always apply it. Replace mode falls back to the legacy sizes     */
/* when the existing run cannot hold 2048 + data-min, so no          */
/* existing install loses replace-in-place.                          */
/*                                                                    */
/* All disk work goes through the staged tools (sgdisk, mkfs.vfat,   */
/* mkfs.ext4, mtools, debugfs, blkid, efibootmgr) via run_capture.   */
/* The verbs accept a disk IMAGE file as well as a device, so the    */
/* host tests drive the same code against fixture images.            */
/* ------------------------------------------------------------------ */

#define INST_ESP_TYPE "C12A7328-F81F-11D2-BA4B-00A0C93EC93B"
#define INST_LINUX_TYPE "0FC63DAF-8483-4772-8E79-3D69D8477DE4"
#define INST_MS_BASIC_TYPE "EBD0A0A2-B9E5-4433-87C0-68B6B72699C7"
#define INST_APFS_TYPE "7C3457EF-0000-11AA-AA11-00306543ECAC"
#define INST_HFS_TYPE "48465300-0000-11AA-AA11-00306543ECAC"
/* CoreStorage (pre-APFS macOS logical volumes, e.g. Fusion
 * drives) and Apple Boot (the HFS+ Recovery HD partition) are
 * macOS too — a disk carrying only those must still read as a
 * Mac disk, never as empty/other. */
#define INST_CORESTORAGE_TYPE "53746F72-6167-11AA-AA11-00306543ECAC"
#define INST_APPLE_BOOT_TYPE "426F6F74-0000-11AA-AA11-00306543ECAC"
#define INST_ESP_MB 2048
#define INST_DATA_MIN_MB 1536
#define INST_DATA_MAX_MB 8192
#define INST_MIN_FREE_MB (INST_ESP_MB + INST_DATA_MIN_MB)
/* Legacy sizes: replace mode falls back to these when the existing
 * SevynOS run is too small for the fresh-install sizes above. */
#define INST_LEGACY_ESP_MB 1152
#define INST_LEGACY_DATA_MIN_MB 864
#define INST_LEGACY_MIN_MB (INST_LEGACY_ESP_MB + INST_LEGACY_DATA_MIN_MB)
#define INST_SECTOR 512
/* Defined below (with the live-ESP scan); declared here so every
 * disk-identity comparison uses it instead of strcmp — a disk
 * reached via a symlink (/dev/disk/by-id/...) is the same disk
 * (I3). */
static int inst_same_disk(const char *a, const char *b);
/* Wipe-any-format (2026-12-15): a GPT holds 128 entries by
 * default, so the probe/plan arrays hold 128 partitions. The old
 * 32 cap silently dropped partitions 33+ — a free-space plan
 * could then overlap them, and a wipe plan named only 1-32 of
 * the partitions it destroyed. */
#define INST_MAX_PARTS 128
#define INST_LUKS_TYPE "CA7D7CCB-63ED-4C53-861C-174253605A84"
#define INST_FILES_DIR "/usr/share/sevyn/install"
#define INST_OS_VERSION_FILE "/usr/share/sevyn/os-version"
/* ESP-root version marker: written beside /vmlinuz +
 * /initramfs.cpio.gz by every producer of that pair (the stick
 * image builder, the installer, and the updater's ESP sync).
 * Hash-bound (version + sha256 of both files) so a stale or
 * truncated pair under a fresh marker cannot lie. The
 * installer only installs a pair whose marker matches the
 * running session's version, from the boot disk — never a
 * best-scoring ESP scan, which could silently clean-install an
 * old system from a duplicate-label internal ESP. */
#define INST_ESP_VERSION_FILE "sevyn-version.txt"

typedef struct {
    int num;
    char partuuid[64];
    char type[64]; /* type GUID, upper case */
    char name[64];
    unsigned long long start; /* sectors */
    unsigned long long end;   /* sectors */
    char fs[32];              /* blkid TYPE, or "" */
    char fs_uuid[64];         /* blkid UUID, or "" */
    char label[64];           /* blkid LABEL, or "" */
    int is_esp;
    int is_windows_esp; /* ESP + /EFI/Microsoft/Boot/bootmgfw.efi */
    int is_sevyn_esp;   /* ESP + /EFI/ubuntu/grub.cfg mentioning SevynOS */
    int is_windows_data; /* MS basic data + ntfs */
    int is_sevyn_data;   /* label == SEVYN_DATA */
    /* Installer v2: generic OS detection — the installer is no
     * longer Windows-only. A Linux ESP is an ESP whose grub.cfg
     * lives under a distro directory and is not SevynOS; a Linux
     * data partition is a Linux-type (or MS-basic) partition with
     * a Linux filesystem and no SEVYN_DATA label. macOS is an
     * APFS, HFS+, CoreStorage, or Apple Boot (Recovery HD)
     * partition. Anything else with a readable
     * filesystem is "other" — reported honestly, never claimed
     * to be an OS it is not. */
    int is_linux_esp;
    int is_linux_data;
    int is_macos_data;
    int is_other;
    char linux_distro[32]; /* distro dir, e.g. "ubuntu" */
    char linux_boot[128];  /* guest path of its bootloader */
} inst_part;

typedef struct {
    char disk[256]; /* /dev/nvme0n1, or an image file path */
    char devname[64];
    int is_file; /* a regular file, not a block device */
    unsigned long long size_sectors;
    unsigned long long first_usable;
    unsigned long long last_usable;
    inst_part parts[INST_MAX_PARTS];
    int nparts;
    int total_parts; /* partitions known, incl. any beyond the cap */
    int incomplete;  /* table could not be fully read/validated:
                      * only an explicit whole-disk erase may write */
    int sector_size; /* logical sector bytes (512 unless 4Kn) */
    /* What is on the disk, in the user's terms, for the picker
     * and the erase confirmation: format is gpt | gpt-damaged |
     * corrupt-gpt | hybrid-mbr-gpt | mbr | apm | filesystem |
     * blank | unknown; contents names what an erase destroys
     * even when there is no GPT to list partitions from. */
    char format[32];
    char contents[192];
    /* Largest aligned free gap anywhere on the disk (1 MiB
     * aligned start), sectors; 0/0 when none. Not trailing-only:
     * an HFS+ Mac keeps Recovery HD after the free space a
     * Disk Utility shrink leaves, so the usable gap is mid-disk. */
    unsigned long long free_start;
    unsigned long long free_end;
    int is_boot_disk;
    int has_windows;
    int has_sevyn;
    int has_linux;
    int has_macos;
    int has_other;
    int gpt; /* sgdisk read the table */
    /* Installer v2: what the disk is, for the disk picker. */
    char model[64];     /* /sys/block/<dev>/device/model, or "-" */
    char transport[16]; /* usb | nvme | sata | virtio | mmc | file */
    int removable;      /* /sys/block/<dev>/removable == 1 */
    char os_list[128];  /* "Windows 11, Linux" — detected OSes */
} inst_disk;

typedef struct {
    char disk[256];
    /* 0 = free space, 1 = replace old SevynOS, 2 = whole-disk
     * format, 3 = portable USB install. */
    int mode;
    int wipe;     /* mode 2, or mode 3 when the stick is wiped */
    int portable; /* mode 3: no NVRAM entry, fallback bootloader */
    unsigned long long esp_start, esp_end;   /* sectors */
    unsigned long long data_start, data_end; /* sectors */
    int esp_mb; /* chosen ESP size: INST_ESP_MB, or the legacy
                 * INST_LEGACY_ESP_MB on a small replace run */
    int esp_num, data_num; /* new partition numbers */
    int replaced[INST_MAX_PARTS];
    int nreplaced;
    /* Whole-disk / wipe-portable: every existing partition is
     * destroyed (named in the plan; the UI confirms separately). */
    int destroyed[INST_MAX_PARTS];
    int ndestroyed;
    int destroyed_unknown; /* table unreadable: erase is whole-disk
                            * even though partitions cannot be named */
    int sector_size;
    char format[32];
    char contents[192];
    /* Protected partitions (everything not being replaced or
     * destroyed), with edge hashes taken at plan time so install
     * can prove they are untouched afterwards. */
    int prot[INST_MAX_PARTS];
    int nprot;
    char prot_hash[INST_MAX_PARTS][2][65];
    char win_esp_uuid[64];
    char win_esp_partuuid[64];
    int has_windows;
    /* Installer v2: the first detected Linux ESP, for the GRUB
     * chainload entry, and the other detected OSes. */
    char linux_esp_uuid[64];
    char linux_boot[128];
    char linux_label[32];
    int has_linux;
    int has_macos;
    char os_list[128];
} inst_plan;

static const char *inst_files_dir(void)
{
    return env_or("SEVYN_INSTALL_FILES_DIR", INST_FILES_DIR);
}

static const char *inst_live_esp_dir(void)
{
    return env_or("SEVYN_INSTALL_LIVE_ESP_DIR", "");
}

static const char *inst_version(void)
{
    const char *v = env_or("SEVYN_INSTALL_VERSION", "");
    if (*v)
        return v;
    static char buf[128];
    char *f = read_file_cap(INST_OS_VERSION_FILE, sizeof(buf) - 1);
    if (f) {
        snprintf(buf, sizeof(buf), "%s", f);
        free(f);
        return buf;
    }
    return "unknown";
}

/* Run a command, discarding stdout/stderr. Returns the exit code. */
static int inst_run_quiet(char **argv)
{
    pid_t pid = fork();
    if (pid < 0)
        return -1;
    if (pid == 0) {
        int nullfd = open("/dev/null", O_WRONLY);
        if (nullfd >= 0) {
            dup2(nullfd, STDOUT_FILENO);
            dup2(nullfd, STDERR_FILENO);
        }
        execvp(argv[0], argv);
        _exit(127);
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
    }
    if (WIFEXITED(status))
        return WEXITSTATUS(status);
    return -1;
}

/* Run a command capturing stdout+stderr merged (mount/mdir error
 * text is the evidence a rejection log needs; inst_run_quiet
 * discards it). Returns the exit code, or -1 on spawn failure;
 * *out gets a malloc'd NUL-terminated capture capped at 64 KiB. */
static int inst_run_capture_all(char **argv, char **out)
{
    *out = calloc(1, 1);
    if (!*out)
        return -1;
    int pipefd[2];
    if (pipe(pipefd) != 0)
        return -1;
    pid_t pid = fork();
    if (pid < 0) {
        close(pipefd[0]);
        close(pipefd[1]);
        return -1;
    }
    if (pid == 0) {
        close(pipefd[0]);
        dup2(pipefd[1], STDOUT_FILENO);
        dup2(pipefd[1], STDERR_FILENO);
        close(pipefd[1]);
        execvp(argv[0], argv);
        _exit(127);
    }
    close(pipefd[1]);
    size_t cap = 65536, len = 0;
    char *buf = malloc(cap);
    if (!buf) {
        close(pipefd[0]);
        return -1;
    }
    for (;;) {
        if (len + 4096 >= cap)
            break;
        ssize_t n = read(pipefd[0], buf + len, 4096);
        if (n <= 0)
            break;
        len += (size_t)n;
    }
    close(pipefd[0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
    }
    buf[len] = '\0';
    free(*out);
    *out = buf;
    if (WIFEXITED(status))
        return WEXITSTATUS(status);
    return -1;
}

/* Flatten captured command output to one log line: whitespace
 * runs become single spaces, ends trimmed. A rejection is read
 * off a photo of the installer screen, so one line per device. */
static void inst_flatten(char *dst, size_t cap, const char *src)
{
    size_t n = 0;
    int pending_space = 0;
    if (cap == 0)
        return;
    for (const char *p = src ? src : ""; *p; p++) {
        if (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') {
            pending_space = n > 0;
            continue;
        }
        if (pending_space && n + 1 < cap)
            dst[n++] = ' ';
        pending_space = 0;
        if (n + 1 < cap)
            dst[n++] = *p;
    }
    dst[n] = '\0';
}

/* Trim leading/trailing whitespace in place. */
static void inst_trim(char *s)
{
    size_t n = strlen(s);
    while (n > 0 && (s[n - 1] == ' ' || s[n - 1] == '\t' ||
                     s[n - 1] == '\n' || s[n - 1] == '\r'))
        s[--n] = '\0';
    size_t i = 0;
    while (s[i] == ' ' || s[i] == '\t')
        i++;
    if (i > 0)
        memmove(s, s + i, strlen(s + i) + 1);
}

static int inst_is_file(const char *path)
{
    struct stat st;
    return stat(path, &st) == 0 && S_ISREG(st.st_mode);
}

/* Device path of a partition on a real disk: sd-style (sda2) vs
 * p-style (nvme0n1p2). Same rule as the updater's ESP derivation. */
static void inst_part_path(const char *disk, int num, char *out, size_t cap)
{
    const char *base = strrchr(disk, '/');
    base = base ? base + 1 : disk;
    size_t blen = strlen(base);
    if (blen > 0 && isdigit((unsigned char)base[blen - 1]))
        snprintf(out, cap, "%sp%d", disk, num);
    else
        snprintf(out, cap, "%s%d", disk, num);
}


/* Logical sector size: 512 for image files and 512e disks, 4096
 * for 4Kn disks (sysfs queue/logical_block_size). All install
 * sector math goes through this — assuming 512 on a 4Kn disk
 * would size the ESP 8x too large and misplace every offset. */
static int inst_sector_size_of(const inst_disk *d)
{
    if (d->is_file)
        return INST_SECTOR;
    char path[512];
    snprintf(path, sizeof(path), "/sys/block/%s/queue/logical_block_size",
             d->devname);
    FILE *f = fopen(path, "r");
    if (!f)
        return INST_SECTOR;
    char buf[32] = "";
    char *got = fgets(buf, sizeof(buf), f);
    fclose(f);
    if (!got)
        return INST_SECTOR;
    long n = strtol(buf, NULL, 10);
    if (n == 512 || n == 1024 || n == 2048 || n == 4096)
        return (int)n;
    return INST_SECTOR;
}

static unsigned long long inst_align_sectors(const inst_disk *d)
{
    int ss = d->sector_size ? d->sector_size : INST_SECTOR;
    return (unsigned long long)(1024 * 1024 / ss);
}

static unsigned long long inst_mb_sectors(const inst_disk *d,
                                          unsigned long long mb)
{
    return mb * inst_align_sectors(d);
}

static unsigned long long inst_sectors_mb(const inst_disk *d,
                                          unsigned long long sectors)
{
    int ss = d->sector_size ? d->sector_size : INST_SECTOR;
    return sectors * (unsigned long long)ss / (1024 * 1024);
}

/* Read exactly len bytes at a byte offset. Returns 0 on success. */
static int inst_read_at(const char *path, unsigned long long offset,
                        void *buf, size_t len)
{
    int fd = open(path, O_RDONLY);
    if (fd < 0)
        return -1;
    size_t done = 0;
    while (done < len) {
        ssize_t n = pread(fd, (char *)buf + done, len - done,
                          (off_t)(offset + done));
        if (n <= 0) {
            close(fd);
            return -1;
        }
        done += (size_t)n;
    }
    close(fd);
    return 0;
}

static unsigned int inst_le32(const unsigned char *p)
{
    return (unsigned int)p[0] | ((unsigned int)p[1] << 8) |
           ((unsigned int)p[2] << 16) | ((unsigned int)p[3] << 24);
}

static unsigned long long inst_le64(const unsigned char *p)
{
    return (unsigned long long)inst_le32(p) |
           ((unsigned long long)inst_le32(p + 4) << 32);
}

/* blkid of the whole disk (not a partition): TYPE/LABEL/PTTYPE.
 * This is how a superfloppy filesystem (ext4/NTFS/LUKS written
 * straight onto the disk), an MBR, or an Apple partition map is
 * named in the probe instead of reading as an empty disk. */
static void inst_blkid_whole(const inst_disk *d, char *type, size_t tcap,
                             char *label, size_t lcap, char *pttype,
                             size_t pcap)
{
    type[0] = label[0] = pttype[0] = '\0';
    char *out = NULL;
    char *argv[] = {"blkid", "-p", "-o", "export", (char *)d->disk, NULL};
    if (run_capture(argv, &out) != 0 || !out) {
        free(out);
        return;
    }
    char *save = NULL;
    char *line = strtok_r(out, "\n", &save);
    while (line) {
        if (strncmp(line, "TYPE=", 5) == 0)
            snprintf(type, tcap, "%s", line + 5);
        else if (strncmp(line, "LABEL=", 6) == 0)
            snprintf(label, lcap, "%s", line + 6);
        else if (strncmp(line, "PTTYPE=", 7) == 0)
            snprintf(pttype, pcap, "%s", line + 7);
        line = strtok_r(NULL, "\n", &save);
    }
    free(out);
}

/* mtools -i argument for an ESP partition: the device, or
 * <image>@@<byte-offset> for a partition inside an image file. */
static void inst_esp_arg(const inst_disk *d, const inst_part *p, char *out,
                         size_t cap)
{
    if (d->is_file)
        snprintf(out, cap, "%s@@%llu", d->disk,
                 p->start * (unsigned long long)(d->sector_size ? d->sector_size : INST_SECTOR));
    else
        inst_part_path(d->disk, p->num, out, cap);
}

/* blkid TYPE/UUID/LABEL of a partition (device, or -O offset into
 * an image file). Returns 0 on success (a filesystem was found). */
static int inst_blkid(const inst_disk *d, const inst_part *p)
{
    char *out = NULL;
    char off[32];
    char *argv[12];
    int n = 0;
    argv[n++] = "blkid";
    argv[n++] = "-p";
    argv[n++] = "-o";
    argv[n++] = "export";
    if (d->is_file) {
        snprintf(off, sizeof(off), "%llu",
                 p->start * (unsigned long long)(d->sector_size ? d->sector_size : INST_SECTOR));
        argv[n++] = "-O";
        argv[n++] = off;
        argv[n++] = (char *)d->disk;
    } else {
        char dev[256];
        inst_part_path(d->disk, p->num, dev, sizeof(dev));
        argv[n++] = dev;
    }
    argv[n] = NULL;
    int rc = run_capture(argv, &out);
    if (rc != 0 || !out) {
        free(out);
        return -1;
    }
    int found = 0;
    char *save = NULL;
    char *line = strtok_r(out, "\n", &save);
    while (line) {
        if (strncmp(line, "TYPE=", 5) == 0) {
            snprintf((char *)p->fs, sizeof(p->fs), "%s", line + 5);
            found = 1;
        } else if (strncmp(line, "UUID=", 5) == 0) {
            snprintf((char *)p->fs_uuid, sizeof(p->fs_uuid), "%s", line + 5);
        } else if (strncmp(line, "LABEL=", 6) == 0) {
            snprintf((char *)p->label, sizeof(p->label), "%s", line + 6);
        }
        line = strtok_r(NULL, "\n", &save);
    }
    free(out);
    return found ? 0 : -1;
}

/* --- FAT access on real disks: mount, don't use mtools ---
 * mtools cannot open a partition device whose CHS geometry
 * disagrees with the FAT hidden-sector field: NVMe reports a
 * synthetic geometry (heads=255, sectors/track=63) and the check
 * fails with "Hidden (2048) does not match sectors (63)" — even
 * with MTOOLS_SKIP_CHECK=1, which only skips the partition-table
 * consistency check, not the geometry validation. (Proven in-guest
 * 2026-11-11: mdir on the live ESP failed exactly this way, and
 * the same failure silently hid every Windows ESP from the probe —
 * win_esp_uuid was always empty.) The kernel's vfat driver has no
 * such check, so on real disks the installer mounts the FAT
 * partition and uses plain file calls. Image files keep mtools
 * (no geometry there, and the host tests cannot mount). */
/* Mount a vfat partition, capturing WHY it failed. A mount
 * failure is not evidence any file is missing — the live-ESP
 * scan (2026-12-14 MacBook installer failure) reported a boot
 * stick whose ESP root holds the kernel pair as "/vmlinuz
 * /initramfs.cpio.gz missing at ESP root" because this error
 * was swallowed and collapsed into the same 0 as a genuinely
 * absent file. On failure err (when given) carries the mount
 * command, its exit code, and its stderr on one line. */
static int inst_mount_vfat_diag(const char *dev, const char *mnt, int ro,
                                char *err, size_t errcap)
{
    if (err && errcap > 0)
        err[0] = '\0';
    if (mkdir(mnt, 0755) != 0 && errno != EEXIST) {
        if (err)
            snprintf(err, errcap, "mkdir %s failed: %s (errno %d)",
                     mnt, strerror(errno), errno);
        return -1;
    }
    char *m_ro[] = {"/bin/busybox", "mount", "-t", "vfat", "-o", "ro",
                    (char *)dev, (char *)mnt, NULL};
    char *m_rw[] = {"/bin/busybox", "mount", "-t", "vfat",
                    (char *)dev, (char *)mnt, NULL};
    char *out = NULL;
    int rc = inst_run_capture_all(ro ? m_ro : m_rw, &out);
    if (rc != 0) {
        if (err) {
            char flat[512];
            inst_flatten(flat, sizeof(flat), out);
            snprintf(err, errcap,
                     "busybox mount -t vfat%s %s on %s failed "
                     "rc=%d%s%s",
                     ro ? " -o ro" : "", dev, mnt, rc,
                     flat[0] ? ": " : "", flat);
        }
        free(out);
        rmdir(mnt);
        return -1;
    }
    free(out);
    return 0;
}

static int inst_mount_vfat(const char *dev, const char *mnt, int ro)
{
    return inst_mount_vfat_diag(dev, mnt, ro, NULL, 0);
}

static void inst_umount(const char *mnt)
{
    char *u[] = {"/bin/busybox", "umount", (char *)mnt, NULL};
    inst_run_quiet(u);
    rmdir(mnt);
}

/* Existing mount of `dev`, from /proc/mounts (the
 * SEVYN_INSTALL_PROC_MOUNTS override is the host-test seam).
 * Returns 0 and fills `out` with the mount point when the device
 * is already mounted as vfat on a readable directory.
 *
 * Why (2026-12-15 ESP-busy): sevyn-mountd used to automount the
 * boot stick's ESP read-write under /media/SEVYNESP, and the
 * installer's fresh read-only mount of the same vfat device then
 * failed "Device or resource busy" on every retry — the
 * verified-source check refused before writing anything, so no
 * install was possible at all. Mountd no longer automounts
 * system partitions, but a stick mounted by an older daemon (or
 * by hand) must not block the install either: reuse that mount
 * for read-only access, and never unmount a mount we did not
 * create. The version-marker + hash verification downstream is
 * unchanged, so reuse cannot smuggle an unverified pair in. */
static int inst_existing_mount_for(const char *dev, char *out,
                                   size_t cap)
{
    const char *mounts =
        env_or("SEVYN_INSTALL_PROC_MOUNTS", "/proc/mounts");
    FILE *f = fopen(mounts, "r");
    if (!f)
        return -1;
    char line[8192];
    int rc = -1;
    while (fgets(line, sizeof(line), f)) {
        char source[4096], mount[4096], fstype[64];
        if (sscanf(line, "%4095s %4095s %63s", source, mount,
                   fstype) != 3)
            continue;
        if (strcmp(fstype, "vfat") != 0)
            continue;
        int match = inst_same_disk(source, dev);
        if (!match)
            continue;
        unescape_mount(mount);
        struct stat st;
        if (stat(mount, &st) != 0 || !S_ISDIR(st.st_mode))
            continue;
        if (strlen(mount) >= cap)
            continue;
        snprintf(out, cap, "%s", mount);
        rc = 0;
        break;
    }
    fclose(f);
    return rc;
}

/* Read-only access to a vfat partition: reuse an existing mount
 * when there is one (*owned = 0, release is a no-op — that mount
 * is not ours to unmount), else mount fresh at tmp_mnt
 * (*owned = 1). `root` receives the directory to read from.
 * Write access never reuses: the new ESP is mounted fresh by
 * inst_mount_vfat_diag directly. */
static int inst_acquire_vfat_ro(const char *dev, const char *tmp_mnt,
                                char *root, size_t root_cap,
                                int *owned, char *err, size_t errcap)
{
    if (inst_existing_mount_for(dev, root, root_cap) == 0) {
        *owned = 0;
        return 0;
    }
    if (inst_mount_vfat_diag(dev, tmp_mnt, 1, err, errcap) != 0)
        return -1;
    snprintf(root, root_cap, "%s", tmp_mnt);
    *owned = 1;
    return 0;
}

static void inst_release_vfat_ro(const char *root, int owned)
{
    if (owned)
        inst_umount(root);
}

/* "::/EFI/foo/bar" (mtools guest path) -> "<mnt>/EFI/foo/bar". */
static void inst_guest_path(const char *mnt, const char *guest,
                            char *out, size_t cap)
{
    const char *p = guest;
    if (p[0] == ':' && p[1] == ':')
        p += 2;
    snprintf(out, cap, "%s%s", mnt, p);
}

/* Does a FAT (ESP) partition contain this guest path? Read-only
 * access reuses an existing mount when there is one (ESP-busy:
 * a fresh mount of an already-mounted vfat device fails EBUSY);
 * on a real disk otherwise mount read-only and test the file;
 * in an image file, mdir exits 0 when the file exists. */
static int inst_fat_has(const inst_disk *d, const inst_part *p,
                        const char *guest_path)
{
    char dev[512];
    inst_part_path(d->disk, p->num, dev, sizeof(dev));
    char existing[PATH_MAX];
    if (inst_existing_mount_for(dev, existing, sizeof(existing)) == 0) {
        char host[PATH_MAX];
        inst_guest_path(existing, guest_path, host, sizeof(host));
        return inst_is_file(host);
    }
    if (!d->is_file) {
        char mnt[256];
        snprintf(mnt, sizeof(mnt), "/tmp/sevyn-inst-mnt-%d",
                 (int)getpid());
        char root[PATH_MAX];
        int owned = 0;
        if (inst_acquire_vfat_ro(dev, mnt, root, sizeof(root),
                                 &owned, NULL, 0) != 0)
            return 0;
        char host[PATH_MAX];
        inst_guest_path(root, guest_path, host, sizeof(host));
        int ok = inst_is_file(host);
        inst_release_vfat_ro(root, owned);
        return ok;
    }
    char esp[512];
    inst_esp_arg(d, p, esp, sizeof(esp));
    char *argv[] = {"mdir", "-i", esp, (char *)guest_path, NULL};
    char *out = NULL;
    int rc = run_capture_quiet(argv, &out);
    free(out);
    return rc == 0;
}

/* Read a file off a FAT (ESP) partition into a malloc'd buffer.
 * Existing mounts are reused read-only (see inst_fat_has); on a
 * real disk otherwise mount read-only and read it; in an image
 * file, mcopy to stdout. Returns NULL when the file is missing. */
static char *inst_fat_read(const inst_disk *d, const inst_part *p,
                           const char *guest_path)
{
    char dev[512];
    inst_part_path(d->disk, p->num, dev, sizeof(dev));
    char existing[PATH_MAX];
    if (inst_existing_mount_for(dev, existing, sizeof(existing)) == 0) {
        char host[PATH_MAX];
        inst_guest_path(existing, guest_path, host, sizeof(host));
        return read_file_cap(host, 65536);
    }
    if (!d->is_file) {
        char mnt[256];
        snprintf(mnt, sizeof(mnt), "/tmp/sevyn-inst-mnt-%d",
                 (int)getpid());
        char root[PATH_MAX];
        int owned = 0;
        if (inst_acquire_vfat_ro(dev, mnt, root, sizeof(root),
                                 &owned, NULL, 0) != 0)
            return NULL;
        char host[PATH_MAX];
        inst_guest_path(root, guest_path, host, sizeof(host));
        char *text = read_file_cap(host, 65536);
        inst_release_vfat_ro(root, owned);
        return text;
    }
    char esp[512];
    inst_esp_arg(d, p, esp, sizeof(esp));
    char *argv[] = {"mcopy", "-i", esp, (char *)guest_path, "-", NULL};
    char *out = NULL;
    if (run_capture_quiet(argv, &out) != 0) {
        free(out);
        return NULL;
    }
    return out;
}

/* Parse one `sgdisk -i <n> <disk>` block into the partition slot.
 * Returns 0 on success. */
static int inst_sgdisk_info(const inst_disk *d, int num, inst_part *p)
{
    char numbuf[16];
    snprintf(numbuf, sizeof(numbuf), "%d", num);
    char *argv[] = {"sgdisk", "-i", numbuf, (char *)d->disk, NULL};
    char *out = NULL;
    if (run_capture(argv, &out) != 0) {
        free(out);
        return -1;
    }
    memset(p, 0, sizeof(*p));
    p->num = num;
    char *save = NULL;
    char *line = strtok_r(out, "\n", &save);
    while (line) {
        if (strncmp(line, "Partition GUID code: ", 21) == 0) {
            char *sp = strchr(line + 21, ' ');
            size_t len = sp ? (size_t)(sp - (line + 21))
                            : strlen(line + 21);
            if (len >= sizeof(p->type))
                len = sizeof(p->type) - 1;
            memcpy(p->type, line + 21, len);
            p->type[len] = '\0';
        } else if (strncmp(line, "Partition unique GUID: ", 23) == 0) {
            snprintf(p->partuuid, sizeof(p->partuuid), "%s", line + 23);
            inst_trim(p->partuuid);
        } else if (strncmp(line, "First sector: ", 14) == 0) {
            p->start = strtoull(line + 14, NULL, 10);
        } else if (strncmp(line, "Last sector: ", 13) == 0) {
            p->end = strtoull(line + 13, NULL, 10);
        } else if (strncmp(line, "Partition name: ", 16) == 0) {
            const char *nm = line + 16;
            if (*nm == '\'')
                nm++;
            snprintf(p->name, sizeof(p->name), "%s", nm);
            size_t nl = strlen(p->name);
            if (nl > 0 && p->name[nl - 1] == '\'')
                p->name[nl - 1] = '\0';
        }
        line = strtok_r(NULL, "\n", &save);
    }
    free(out);
    if (p->start == 0 && p->end == 0)
        return -1;
    p->is_esp = strcmp(p->type, INST_ESP_TYPE) == 0;
    return 0;
}

/* Installer v2: display name for a distro directory on the ESP. */
static void inst_distro_label(const char *dir, char *out, size_t cap)
{
    static const struct {
        const char *dir;
        const char *label;
    } map[] = {
        {"ubuntu", "Ubuntu"}, {"fedora", "Fedora"},
        {"debian", "Debian"}, {"arch", "Arch Linux"},
        {"opensuse", "openSUSE"}, {"gentoo", "Gentoo"},
        {"pop", "Pop!_OS"}, {"manjaro", "Manjaro"},
        {"linuxmint", "Linux Mint"}, {"kali", "Kali"},
        {"zorin", "Zorin OS"}, {"elementary", "elementary OS"},
        {"centos", "CentOS"}, {"rhel", "RHEL"},
        {"suse", "SUSE"}, {"slackware", "Slackware"},
        {"void", "Void Linux"}, {"nixos", "NixOS"},
        {"endeavouros", "EndeavourOS"}, {"garuda", "Garuda"},
        {"clearlinux", "Clear Linux"},
    };
    for (size_t i = 0; i < sizeof(map) / sizeof(map[0]); i++)
        if (strcmp(dir, map[i].dir) == 0) {
            snprintf(out, cap, "%s", map[i].label);
            return;
        }
    if (strcmp(dir, "grub") == 0) {
        snprintf(out, cap, "Linux");
        return;
    }
    /* Unknown dir: capitalise it ("zorin" -> "Zorin"). */
    snprintf(out, cap, "%s", dir);
    if (out[0] >= 'a' && out[0] <= 'z')
        out[0] = (char)(out[0] - 'a' + 'A');
}

/* ESP directories a Linux distro's GRUB lives under. */
static const char *INST_LINUX_DIRS[] = {
    "ubuntu", "fedora", "debian", "arch", "opensuse", "gentoo", "pop",
    "manjaro", "linuxmint", "kali", "endeavouros", "garuda", "zorin",
    "elementary", "centos", "rhel", "suse", "slackware", "void", "nixos",
    "clearlinux", "grub", NULL,
};

/* Detect a Linux ESP: a grub.cfg under a distro directory that is
 * not SevynOS (the SevynOS check runs first and wins). Fills the
 * distro dir and the bootloader's guest path for the GRUB
 * chainload entry. Returns 1 on a hit. */
static int inst_detect_linux_esp(const inst_disk *d, const inst_part *p,
                                 char *distro, size_t dcap,
                                 char *boot, size_t bcap)
{
    for (int i = 0; INST_LINUX_DIRS[i]; i++) {
        const char *dir = INST_LINUX_DIRS[i];
        char guest[128];
        snprintf(guest, sizeof(guest), "::/EFI/%s/grub.cfg", dir);
        char *cfg = inst_fat_read(d, p, guest);
        if (!cfg)
            continue;
        int is_linux = strstr(cfg, "menuentry") != NULL ||
                       strstr(cfg, "linux /") != NULL ||
                       strstr(cfg, "linuxefi /") != NULL;
        int is_sevyn = strstr(cfg, "SevynOS") != NULL;
        free(cfg);
        if (!is_linux || is_sevyn)
            continue;
        snprintf(distro, dcap, "%s", dir);
        snprintf(guest, sizeof(guest), "::/EFI/%s/grubx64.efi", dir);
        if (inst_fat_has(d, p, guest)) {
            snprintf(boot, bcap, "/EFI/%s/grubx64.efi", dir);
            return 1;
        }
        snprintf(guest, sizeof(guest), "::/EFI/%s/shimx64.efi", dir);
        if (inst_fat_has(d, p, guest)) {
            snprintf(boot, bcap, "/EFI/%s/shimx64.efi", dir);
            return 1;
        }
        snprintf(boot, bcap, "/EFI/%s/grubx64.efi", dir);
        return 1;
    }
    return 0;
}

/* Read a small sysfs file into buf (trimmed). Returns 0 on success. */
static int inst_read_sysfs(const char *path, char *buf, size_t cap)
{
    FILE *f = fopen(path, "r");
    if (!f)
        return -1;
    if (!fgets(buf, (int)cap, f)) {
        fclose(f);
        return -1;
    }
    fclose(f);
    inst_trim(buf);
    return 0;
}

/* Installer v2: model / transport / removable for a real disk.
 * Image files report transport "file" and are never removable
 * (the host tests force removable with
 * SEVYN_INSTALL_FORCE_REMOVABLE=1). */
static void inst_disk_attrs(inst_disk *d)
{
    snprintf(d->model, sizeof(d->model), "-");
    snprintf(d->transport, sizeof(d->transport), "unknown");
    d->removable = 0;
    if (d->is_file) {
        snprintf(d->transport, sizeof(d->transport), "file");
        const char *force = getenv("SEVYN_INSTALL_FORCE_REMOVABLE");
        if (force && strcmp(force, "1") == 0)
            d->removable = 1;
        return;
    }
    char path[512];
    snprintf(path, sizeof(path), "/sys/block/%s/device/model",
             d->devname);
    char model[64];
    if (inst_read_sysfs(path, model, sizeof(model)) == 0) {
        size_t n = strlen(model);
        while (n > 0 && model[n - 1] == ' ')
            model[--n] = '\0';
        if (n > 0)
            snprintf(d->model, sizeof(d->model), "%s", model);
    }
    snprintf(path, sizeof(path), "/sys/block/%s/removable", d->devname);
    char rem[16];
    if (inst_read_sysfs(path, rem, sizeof(rem)) == 0 &&
        strcmp(rem, "1") == 0)
        d->removable = 1;
    if (strncmp(d->devname, "nvme", 4) == 0)
        snprintf(d->transport, sizeof(d->transport), "nvme");
    else if (strncmp(d->devname, "vd", 2) == 0)
        snprintf(d->transport, sizeof(d->transport), "virtio");
    else if (strncmp(d->devname, "mmcblk", 6) == 0)
        snprintf(d->transport, sizeof(d->transport), "mmc");
    else {
        /* sd/hd/xvd: USB when the sysfs path runs through a USB
         * controller, SATA otherwise. */
        char link[512];
        snprintf(path, sizeof(path), "/sys/block/%s", d->devname);
        ssize_t n = readlink(path, link, sizeof(link) - 1);
        if (n > 0) {
            link[n] = '\0';
            if (strstr(link, "/usb") != NULL)
                snprintf(d->transport, sizeof(d->transport), "usb");
            else
                snprintf(d->transport, sizeof(d->transport), "sata");
        } else {
            snprintf(d->transport, sizeof(d->transport), "sata");
        }
    }
}

/* Size of a disk in logical sectors, without a partition table:
 * the file size for an image; for a device, /sys/block/<dev>/size
 * (always present — no tool needed in the live image), falling
 * back to blockdev --getsz. Sysfs and blockdev both report
 * 512-byte units even on 4Kn disks, so convert. Returns 0 when
 * the size cannot be learned (a missing path). */
static unsigned long long inst_disk_size_sectors(const inst_disk *d)
{
    int ss = d->sector_size ? d->sector_size : INST_SECTOR;
    if (d->is_file) {
        struct stat st;
        if (stat(d->disk, &st) == 0 && S_ISREG(st.st_mode))
            return (unsigned long long)st.st_size / (unsigned long long)ss;
        return 0;
    }
    char path[512];
    snprintf(path, sizeof(path), "/sys/block/%s/size", d->devname);
    char size[32];
    if (inst_read_sysfs(path, size, sizeof(size)) == 0) {
        unsigned long long n = strtoull(size, NULL, 10);
        if (n > 0)
            return n * INST_SECTOR / (unsigned long long)ss;
    }
    char *out = NULL;
    char *argv[] = {"blockdev", "--getsz", (char *)d->disk, NULL};
    if (run_capture(argv, &out) != 0 || !out) {
        free(out);
        return 0;
    }
    unsigned long long n = strtoull(out, NULL, 10);
    free(out);
    return n * INST_SECTOR / (unsigned long long)ss;
}

/* Validate one GPT header (main at LBA1, backup at the last LBA)
 * ourselves: signature, header CRC, and the partition-entry
 * array CRC. sgdisk alone cannot tell a corrupt GPT from an
 * empty one — it invents an empty table in memory for both and
 * exits 0, which used to make a disk whose GPT was damaged read
 * as a blank disk with the whole disk free (an auto plan would
 * then install over the hidden partitions). Returns 1 when the
 * header and its entry array are intact, 0 otherwise;
 * *has_sig reports the "EFI PART" signature alone. */
static int inst_gpt_header_valid(const inst_disk *d,
                                 unsigned long long lba, int *has_sig)
{
    int ss = d->sector_size ? d->sector_size : INST_SECTOR;
    *has_sig = 0;
    unsigned char *hdr = malloc((size_t)ss);
    if (!hdr)
        return 0;
    int ok = 0;
    if (inst_read_at(d->disk, lba * (unsigned long long)ss, hdr,
                     (size_t)ss) != 0)
        goto out;
    if (memcmp(hdr, "EFI PART", 8) != 0)
        goto out;
    *has_sig = 1;
    unsigned int header_size = inst_le32(hdr + 12);
    if (header_size < 92 || header_size > (unsigned int)ss)
        goto out;
    unsigned int stored_crc = inst_le32(hdr + 16);
    memset(hdr + 16, 0, 4);
    unsigned int crc = (unsigned int)crc32(0L, hdr, header_size);
    if (crc != stored_crc)
        goto out;
    if (inst_le64(hdr + 24) != lba)
        goto out;
    unsigned long long entry_lba = inst_le64(hdr + 72);
    unsigned int entry_count = inst_le32(hdr + 80);
    unsigned int entry_size = inst_le32(hdr + 84);
    unsigned int entries_crc = inst_le32(hdr + 88);
    if (entry_count == 0 || entry_count > 4096 || entry_size < 128 ||
        entry_size > 4096 || (entry_size & (entry_size - 1)) != 0)
        goto out;
    unsigned long long entries_bytes =
        (unsigned long long)entry_count * entry_size;
    if (entries_bytes > 4ULL * 1024 * 1024)
        goto out;
    if (entry_lba >= d->size_sectors ||
        entry_lba + entries_bytes / (unsigned long long)ss >
            d->size_sectors)
        goto out;
    unsigned char *entries = malloc((size_t)entries_bytes);
    if (!entries)
        goto out;
    if (inst_read_at(d->disk, entry_lba * (unsigned long long)ss,
                     entries, (size_t)entries_bytes) == 0 &&
        (unsigned int)crc32(0L, entries, (uInt)entries_bytes) ==
            entries_crc)
        ok = 1;
    free(entries);
out:
    free(hdr);
    return ok;
}

/* GPT state: 0 = no GPT signature, 1 = main header intact,
 * 2 = main damaged but backup intact (sgdisk recovers the
 * partitions from the backup), 3 = signature present but
 * neither header validates (corrupt GPT — partitions exist
 * but cannot be listed; only a whole-disk erase may write). */
static int inst_gpt_state(const inst_disk *d)
{
    int sig_main = 0, sig_backup = 0;
    int main_ok = inst_gpt_header_valid(d, 1, &sig_main);
    if (main_ok)
        return 1;
    int backup_ok = 0;
    if (d->size_sectors > 2)
        backup_ok = inst_gpt_header_valid(d, d->size_sectors - 1,
                                          &sig_backup);
    if (backup_ok)
        return 2;
    if (sig_main || sig_backup)
        return 3;
    return 0;
}

/* Classify probed partitions (filesystem + OS detection) and
 * build the detected-OS summary. Shared by the GPT, MBR, and
 * APM probe paths so every format names its contents the same
 * way in the picker and the erase confirmation. */
static void inst_classify_parts(inst_disk *d)
{
    for (int i = 0; i < d->nparts; i++) {
        inst_part *p = &d->parts[i];
        inst_blkid(d, p);
        if (p->is_esp && strcmp(p->fs, "vfat") == 0) {
            if (inst_fat_has(d, p, "::/EFI/Microsoft/Boot/bootmgfw.efi"))
                p->is_windows_esp = 1;
            char *cfg = inst_fat_read(d, p, "::/EFI/ubuntu/grub.cfg");
            if (cfg) {
                if (strstr(cfg, "SevynOS") != NULL)
                    p->is_sevyn_esp = 1;
                free(cfg);
            }
            if (!p->is_sevyn_esp && !p->is_windows_esp) {
                char distro[32] = "", boot[128] = "";
                if (inst_detect_linux_esp(d, p, distro, sizeof(distro),
                                          boot, sizeof(boot))) {
                    p->is_linux_esp = 1;
                    snprintf(p->linux_distro, sizeof(p->linux_distro),
                             "%s", distro);
                    snprintf(p->linux_boot, sizeof(p->linux_boot),
                             "%s", boot);
                }
            }
        }
        if (strcmp(p->fs, "ntfs") == 0 &&
            (strcmp(p->type, INST_MS_BASIC_TYPE) == 0 || !p->type[0] ||
             strncmp(p->type, "MBR", 3) == 0))
            p->is_windows_data = 1;
        if (strcmp(p->label, "SEVYN_DATA") == 0)
            p->is_sevyn_data = 1;
        if (!p->is_sevyn_data &&
            (strcmp(p->fs, "ext4") == 0 || strcmp(p->fs, "btrfs") == 0 ||
             strcmp(p->fs, "xfs") == 0) &&
            strcmp(p->type, INST_APFS_TYPE) != 0 &&
            strcmp(p->type, INST_HFS_TYPE) != 0)
            p->is_linux_data = 1;
        if (strcmp(p->type, INST_APFS_TYPE) == 0 ||
            strcmp(p->type, INST_HFS_TYPE) == 0 ||
            strcmp(p->type, INST_CORESTORAGE_TYPE) == 0 ||
            strcmp(p->type, INST_APPLE_BOOT_TYPE) == 0 ||
            strncmp(p->type, "Apple_", 6) == 0 ||
            strcmp(p->fs, "apfs") == 0 ||
            strcmp(p->fs, "hfsplus") == 0)
            p->is_macos_data = 1;
        /* Anything not recognised as a known OS is "other" —
         * including an unknown GPT type GUID or a LUKS volume
         * with no readable filesystem. An erase destroys it
         * either way, so the confirmation must not read as if
         * the disk were empty. */
        if (!p->is_windows_esp && !p->is_windows_data &&
            !p->is_sevyn_esp && !p->is_sevyn_data && !p->is_linux_esp &&
            !p->is_linux_data && !p->is_macos_data && !p->is_esp &&
            (p->fs[0] || p->type[0] || p->name[0]))
            p->is_other = 1;
        if (p->is_windows_esp || p->is_windows_data)
            d->has_windows = 1;
        if (p->is_sevyn_esp || p->is_sevyn_data)
            d->has_sevyn = 1;
        if (p->is_linux_esp || p->is_linux_data)
            d->has_linux = 1;
        if (p->is_macos_data)
            d->has_macos = 1;
        if (p->is_other)
            d->has_other = 1;
    }
    d->os_list[0] = '\0';
    const char *os_names[] = {"Windows 11", "Linux", "macOS", "Other"};
    int os_flags[] = {d->has_windows, d->has_linux, d->has_macos,
                      d->has_other};
    for (int i = 0; i < 4; i++) {
        if (!os_flags[i])
            continue;
        if (d->os_list[0])
            strncat(d->os_list, ", ",
                    sizeof(d->os_list) - strlen(d->os_list) - 1);
        strncat(d->os_list, os_names[i],
                sizeof(d->os_list) - strlen(d->os_list) - 1);
    }
}

/* Parse an MBR (DOS) partition table, including the extended /
 * logical chain, into d->parts. Returns the partition count, or
 * 0 when there is no MBR signature / only a protective entry.
 * The partitions are listed so a wipe plan names what it
 * destroys; auto/free modes still refuse non-GPT disks. */
static int inst_parse_mbr(inst_disk *d)
{
    int ss = d->sector_size ? d->sector_size : INST_SECTOR;
    unsigned char *mbr = malloc((size_t)ss);
    if (!mbr)
        return 0;
    int count = 0;
    if (inst_read_at(d->disk, 0, mbr, (size_t)ss) != 0 ||
        mbr[510] != 0x55 || mbr[511] != 0xaa)
        goto out;
    unsigned long long ext_start = 0;
    for (int i = 0; i < 4; i++) {
        const unsigned char *e = mbr + 446 + i * 16;
        unsigned int type = e[4];
        unsigned long long start = inst_le32(e + 8);
        unsigned long long sectors = inst_le32(e + 12);
        if (type == 0 || sectors == 0 || type == 0xee)
            continue;
        if (type == 0x05 || type == 0x0f || type == 0x85) {
            ext_start = start;
            continue;
        }
        if (d->nparts >= INST_MAX_PARTS) {
            d->incomplete = 1;
            continue;
        }
        inst_part *p = &d->parts[d->nparts++];
        memset(p, 0, sizeof(*p));
        p->num = i + 1;
        p->start = start;
        p->end = start + sectors - 1;
        snprintf(p->type, sizeof(p->type), "MBR 0x%02x", type);
        snprintf(p->name, sizeof(p->name), "MBR partition %d", i + 1);
        p->is_esp = type == 0xef;
        count++;
    }
    /* Logical partitions: EBR chain inside the extended
     * partition, bounded so a corrupt chain cannot loop. */
    unsigned long long ebr = ext_start;
    int logical = 5;
    for (int hop = 0; ebr && hop < 64; hop++) {
        unsigned char *eb = malloc((size_t)ss);
        if (!eb)
            break;
        if (inst_read_at(d->disk, ebr * (unsigned long long)ss, eb,
                         (size_t)ss) != 0 ||
            eb[510] != 0x55 || eb[511] != 0xaa) {
            free(eb);
            d->incomplete = 1;
            break;
        }
        unsigned long long next = 0;
        for (int i = 0; i < 2; i++) {
            const unsigned char *e = eb + 446 + i * 16;
            unsigned int type = e[4];
            unsigned long long start = inst_le32(e + 8);
            unsigned long long sectors = inst_le32(e + 12);
            if (type == 0 || sectors == 0)
                continue;
            if (type == 0x05 || type == 0x0f || type == 0x85) {
                next = ext_start + start;
                continue;
            }
            if (d->nparts >= INST_MAX_PARTS) {
                d->incomplete = 1;
                continue;
            }
            inst_part *p = &d->parts[d->nparts++];
            memset(p, 0, sizeof(*p));
            p->num = logical++;
            p->start = ebr + start;
            p->end = p->start + sectors - 1;
            snprintf(p->type, sizeof(p->type), "MBR 0x%02x", type);
            snprintf(p->name, sizeof(p->name), "MBR logical %d",
                     p->num);
            p->is_esp = type == 0xef;
            count++;
        }
        free(eb);
        if (next == ebr)
            break;
        ebr = next;
    }
out:
    free(mbr);
    d->total_parts = d->nparts;
    return count;
}

/* Parse an Apple Partition Map (pre-Intel / early Intel Macs)
 * into d->parts. Returns the partition count, or 0 when the
 * disk does not carry an APM. */
static int inst_parse_apm(inst_disk *d)
{
    unsigned char head[512];
    if (inst_read_at(d->disk, 0, head, sizeof(head)) != 0 ||
        head[0] != 'E' || head[1] != 'R')
        return 0;
    unsigned int block_size = ((unsigned int)head[2] << 8) | head[3];
    if (block_size < 512 || block_size > 4096 ||
        (block_size & (block_size - 1)) != 0)
        return 0;
    int ss = d->sector_size ? d->sector_size : INST_SECTOR;
    int count = 0;
    for (unsigned int blk = 1; blk < 256; blk++) {
        unsigned char e[512];
        if (inst_read_at(d->disk,
                         (unsigned long long)blk * block_size, e,
                         sizeof(e)) != 0 ||
            e[0] != 'P' || e[1] != 'M')
            break;
        unsigned int map_count =
            ((unsigned int)e[4] << 24) | ((unsigned int)e[5] << 16) |
            ((unsigned int)e[6] << 8) | e[7];
        unsigned long long start_blk =
            ((unsigned long long)e[8] << 24) |
            ((unsigned long long)e[9] << 16) |
            ((unsigned long long)e[10] << 8) | e[11];
        unsigned long long blk_count =
            ((unsigned long long)e[12] << 24) |
            ((unsigned long long)e[13] << 16) |
            ((unsigned long long)e[14] << 8) | e[15];
        char name[33], type[33];
        memcpy(name, e + 16, 32);
        name[32] = '\0';
        memcpy(type, e + 48, 32);
        type[32] = '\0';
        int type_ok = type[0] != '\0';
        for (int i = 0; type[i]; i++)
            if (!isprint((unsigned char)type[i]))
                type_ok = 0;
        unsigned long long disk_bytes =
            d->size_sectors * (unsigned long long)ss;
        if (blk_count > 0 && type_ok &&
            start_blk * block_size < disk_bytes &&
            blk_count * block_size <=
                disk_bytes - start_blk * block_size &&
            strcmp(type, "Apple_partition_map") != 0) {
            if (d->nparts >= INST_MAX_PARTS) {
                d->incomplete = 1;
            } else {
                inst_part *p = &d->parts[d->nparts++];
                memset(p, 0, sizeof(*p));
                p->num = count + 1;
                p->start = start_blk * block_size / (unsigned int)ss;
                unsigned long long sectors =
                    blk_count * block_size / (unsigned int)ss;
                p->end = sectors ? p->start + sectors - 1 : p->start;
                snprintf(p->type, sizeof(p->type), "%s", type);
                snprintf(p->name, sizeof(p->name), "%s",
                         name[0] ? name : type);
                count++;
            }
        }
        if (map_count && blk >= map_count)
            break;
    }
    d->total_parts = d->nparts;
    return count;
}

/* Does the MBR carry real (non-protective) entries? Beside a
 * GPT that is a hybrid MBR: the two tables can disagree, and
 * sgdisk may refuse the disk outright ("Invalid partition
 * data!"). Either way it is erase-only, never installed beside. */
static int inst_mbr_has_real_entries(const inst_disk *d)
{
    int ss = d->sector_size ? d->sector_size : INST_SECTOR;
    unsigned char *mbr = malloc((size_t)ss);
    if (!mbr)
        return 0;
    int real = 0;
    if (inst_read_at(d->disk, 0, mbr, (size_t)ss) == 0 &&
        mbr[510] == 0x55 && mbr[511] == 0xaa) {
        for (int i = 0; i < 4; i++) {
            unsigned int type = mbr[446 + i * 16 + 4];
            if (type != 0 && type != 0xee)
                real = 1;
        }
    }
    free(mbr);
    return real;
}

/* Read a disk into d: GPT (validated), or — for the erase path
 * — MBR, APM, a whole-disk filesystem, a corrupt/hybrid table,
 * a blank disk, or unrecognized data. Every format reports its
 * size, format, and contents so the explicit-confirm erase can
 * name what it destroys; only a valid, fully-read GPT may be
 * installed beside (free/replace modes). Returns 0 when the
 * disk exists and has a size. */
static int inst_probe_disk(const char *path, inst_disk *d)
{
    memset(d, 0, sizeof(*d));
    snprintf(d->disk, sizeof(d->disk), "%s", path);
    const char *base = strrchr(path, '/');
    snprintf(d->devname, sizeof(d->devname), "%s", base ? base + 1 : path);
    d->is_file = inst_is_file(path);
    d->sector_size = inst_sector_size_of(d);
    d->size_sectors = inst_disk_size_sectors(d);
    if (d->size_sectors * (unsigned long long)d->sector_size <
        2ULL * 1024 * 1024)
        return -1;
    d->first_usable = inst_align_sectors(d);
    d->last_usable =
        d->size_sectors > 34 ? d->size_sectors - 34 : d->size_sectors - 1;
    int gpt_state = inst_gpt_state(d);
    if (gpt_state == 1 || gpt_state == 2) {
        d->gpt = 1;
        int hybrid = inst_mbr_has_real_entries(d);
        snprintf(d->format, sizeof(d->format), "%s",
                 hybrid ? "hybrid-mbr-gpt"
                        : gpt_state == 2 ? "gpt-damaged" : "gpt");
        if (gpt_state == 2 || hybrid)
            d->incomplete = 1;
        char *out = NULL;
        char *argv[] = {"sgdisk", "-p", (char *)path, NULL};
        if (run_capture(argv, &out) != 0 || !out) {
            free(out);
            d->incomplete = 1;
            if (hybrid && inst_parse_mbr(d) > 0) {
                inst_classify_parts(d);
                snprintf(d->contents, sizeof(d->contents),
                         "hybrid MBR/GPT disk, %d MBR "
                         "partition(s)%s%s",
                         d->nparts, d->os_list[0] ? ", " : "",
                         d->os_list);
            } else {
                snprintf(d->contents, sizeof(d->contents),
                         "GPT disk whose partition table could "
                         "not be read");
            }
            inst_disk_attrs(d);
            return 0;
        }
        char *save = NULL;
        char *line = strtok_r(out, "\n", &save);
        int nums[INST_MAX_PARTS];
        int nnums = 0;
        while (line) {
            if (strncmp(line, "Disk ", 5) == 0) {
                char *sectors = strstr(line, " sectors");
                char *colon = strchr(line, ':');
                if (sectors && colon && colon < sectors) {
                    unsigned long long n =
                        strtoull(colon + 1, NULL, 10);
                    if (n > 0)
                        d->size_sectors = n;
                }
            } else if (strstr(line, "First usable sector is ") != NULL) {
                char *a = strstr(line, "is ");
                if (a)
                    d->first_usable = strtoull(a + 3, NULL, 10);
                char *comma = strchr(line, ',');
                if (comma) {
                    char *b = strstr(comma, "is ");
                    if (b)
                        d->last_usable = strtoull(b + 3, NULL, 10);
                }
            } else if (line[0] == ' ' ||
                       isdigit((unsigned char)line[0])) {
                int num = 0;
                unsigned long long start = 0, end = 0;
                char szn[16] = "", szu[8] = "", code[8] = "";
                char name[64] = "";
                int got = sscanf(line,
                                 " %d %llu %llu %15s %7s %7s %63[^\n]",
                                 &num, &start, &end, szn, szu, code,
                                 name);
                if (got >= 6 && num > 0) {
                    d->total_parts++;
                    if (nnums < INST_MAX_PARTS)
                        nums[nnums++] = num;
                    else
                        d->incomplete = 1;
                    (void)szn;
                    (void)szu;
                    (void)code;
                }
            }
            line = strtok_r(NULL, "\n", &save);
        }
        free(out);
        for (int i = 0; i < nnums; i++) {
            inst_part *p = &d->parts[d->nparts];
            if (inst_sgdisk_info(d, nums[i], p) != 0) {
                d->incomplete = 1;
                continue;
            }
            d->nparts++;
        }
        /* Validate the layout before trusting free space:
         * overlapping or out-of-bounds partitions (foreign or
         * damaged tables) must never be installed beside. */
        int order[INST_MAX_PARTS];
        for (int i = 0; i < d->nparts; i++)
            order[i] = i;
        for (int i = 0; i < d->nparts; i++)
            for (int j = i + 1; j < d->nparts; j++)
                if (d->parts[order[j]].start <
                    d->parts[order[i]].start) {
                    int t = order[i];
                    order[i] = order[j];
                    order[j] = t;
                }
        unsigned long long prev_end = 0;
        for (int i = 0; i < d->nparts; i++) {
            const inst_part *p = &d->parts[order[i]];
            if (p->start > p->end || p->end >= d->size_sectors ||
                (i > 0 && p->start <= prev_end))
                d->incomplete = 1;
            if (p->end > prev_end)
                prev_end = p->end;
        }
        inst_classify_parts(d);
        if (d->os_list[0] && d->total_parts > 0)
            snprintf(d->contents, sizeof(d->contents),
                     "%s, %d partition(s)", d->os_list,
                     d->total_parts);
        else if (d->total_parts > 0)
            snprintf(d->contents, sizeof(d->contents),
                     "GPT disk, %d partition(s)", d->total_parts);
        else
            snprintf(d->contents, sizeof(d->contents),
                     "empty GPT disk");
        if (!d->incomplete) {
            /* Largest aligned free gap anywhere on the disk —
             * before, between, or after the existing partitions
             * (2026-12-14 Mac fix: Recovery HD sits after the
             * space a Disk Utility shrink frees). */
            unsigned long long align = inst_align_sectors(d);
            unsigned long long cursor = d->first_usable;
            unsigned long long best_size = 0;
            for (int i = 0; i <= d->nparts; i++) {
                unsigned long long gap_end;
                if (i < d->nparts) {
                    const inst_part *p = &d->parts[order[i]];
                    gap_end = p->start > 0 ? p->start - 1 : 0;
                } else {
                    gap_end = d->last_usable;
                }
                if (gap_end > d->last_usable)
                    gap_end = d->last_usable;
                if (gap_end >= cursor) {
                    unsigned long long aligned =
                        (cursor + align - 1) / align * align;
                    if (aligned <= gap_end &&
                        gap_end - aligned + 1 > best_size) {
                        best_size = gap_end - aligned + 1;
                        d->free_start = aligned;
                        d->free_end = gap_end;
                    }
                }
                if (i < d->nparts) {
                    const inst_part *p = &d->parts[order[i]];
                    if (p->end + 1 > cursor)
                        cursor = p->end + 1;
                }
            }
        }
        inst_disk_attrs(d);
        return 0;
    }
    /* No usable GPT. Name what is actually there so the erase
     * confirmation is informed, and keep free space at zero:
     * only the explicit whole-disk erase may write. */
    d->gpt = 0;
    if (gpt_state == 3) {
        /* Signature present, neither header validates. A hybrid
         * MBR (real MBR entries beside the GPT) also lands here
         * when sgdisk refuses it — parse the MBR side so its
         * partitions are at least named. */
        int mbr_parts = inst_parse_mbr(d);
        if (mbr_parts > 0) {
            snprintf(d->format, sizeof(d->format), "hybrid-mbr-gpt");
            d->incomplete = 1;
            inst_classify_parts(d);
            snprintf(d->contents, sizeof(d->contents),
                     "hybrid MBR/GPT disk, %d MBR partition(s)%s%s",
                     mbr_parts, d->os_list[0] ? ", " : "",
                     d->os_list);
        } else {
            snprintf(d->format, sizeof(d->format), "corrupt-gpt");
            d->incomplete = 1;
            snprintf(d->contents, sizeof(d->contents),
                     "damaged GPT partition table (partitions "
                     "cannot be listed)");
        }
        inst_disk_attrs(d);
        return 0;
    }
    if (inst_parse_apm(d) > 0) {
        snprintf(d->format, sizeof(d->format), "apm");
        inst_classify_parts(d);
        snprintf(d->contents, sizeof(d->contents),
                 "Apple partition map, %d partition(s)%s%s",
                 d->nparts, d->os_list[0] ? ", " : "", d->os_list);
        inst_disk_attrs(d);
        return 0;
    }
    d->nparts = 0;
    d->total_parts = 0;
    if (inst_parse_mbr(d) > 0) {
        snprintf(d->format, sizeof(d->format), "mbr");
        inst_classify_parts(d);
        snprintf(d->contents, sizeof(d->contents),
                 "MBR partition table, %d partition(s)%s%s",
                 d->nparts, d->os_list[0] ? ", " : "", d->os_list);
        inst_disk_attrs(d);
        return 0;
    }
    d->nparts = 0;
    d->total_parts = 0;
    char fstype[64], fslabel[128], pttype[64];
    inst_blkid_whole(d, fstype, sizeof(fstype), fslabel,
                     sizeof(fslabel), pttype, sizeof(pttype));
    if (fstype[0]) {
        snprintf(d->format, sizeof(d->format), "filesystem");
        d->has_other = 1;
        snprintf(d->os_list, sizeof(d->os_list), "Other");
        if (fslabel[0])
            snprintf(d->contents, sizeof(d->contents),
                     "%s filesystem \"%s\" (no partition table)",
                     fstype, fslabel);
        else
            snprintf(d->contents, sizeof(d->contents),
                     "%s filesystem (no partition table)", fstype);
    } else if (strcmp(pttype, "mac") == 0) {
        snprintf(d->format, sizeof(d->format), "apm");
        d->incomplete = 1;
        snprintf(d->contents, sizeof(d->contents),
                 "Apple partition map (partitions cannot be listed)");
    } else if (strcmp(pttype, "dos") == 0) {
        snprintf(d->format, sizeof(d->format), "mbr");
        snprintf(d->contents, sizeof(d->contents),
                 "MBR partition table, no partitions");
    } else {
        /* Blank vs unrecognized foreign data: check the head. */
        unsigned char head[4096];
        int blank = 1;
        if (inst_read_at(d->disk, 0, head, sizeof(head)) == 0) {
            for (size_t i = 0; i < sizeof(head); i++)
                if (head[i] != 0)
                    blank = 0;
        } else {
            blank = 0;
        }
        if (blank) {
            snprintf(d->format, sizeof(d->format), "blank");
            snprintf(d->contents, sizeof(d->contents),
                     "blank disk (no partition table)");
        } else {
            snprintf(d->format, sizeof(d->format), "unknown");
            d->incomplete = 1;
            snprintf(d->contents, sizeof(d->contents),
                     "unrecognized data (no partition table)");
        }
    }
    inst_disk_attrs(d);
    return 0;
}

/* The disk this session booted from (the live USB's disk, or the
 * installed system's disk) — never an install target. Returns 0
 * and fills disk_out.
 *
 * Two sources, in order:
 * 1. Init's /run/sevyn-boot-mode marker (SEVYN_BOOT_MARKER
 *    overrides it for host tests): its data_dev= line names the
 *    pinned data partition. This is the ONLY source that works in
 *    a live (Try / Install) session, where /data is tmpfs and the
 *    mount table cannot name the stick at all — without it the
 *    stick itself could be offered as an install target.
 * 2. The device mounted on /data in /proc/mounts (persistent
 *    boots; also the pre-marker fallback). A tmpfs/ramfs /data is
 *    NOT a disk: it returns -1 rather than naming "tmpfs" as the
 *    boot disk (which would protect nothing). */
/* Strip a partition suffix (/dev/sda2, /dev/nvme0n1p2) to the
 * parent disk. A name with no trailing digits is already a whole
 * disk (image files in tests). */
static int inst_parent_disk(const char *device, char *disk_out,
                            size_t cap)
{
    const char *base = strrchr(device, '/');
    base = base ? base + 1 : device;
    size_t blen = strlen(base);
    size_t i = blen;
    while (i > 0 && isdigit((unsigned char)base[i - 1]))
        i--;
    if (i == blen) {
        if (strlen(device) >= cap)
            return -1;
        snprintf(disk_out, cap, "%s", device);
        return 0;
    }
    size_t parent_len = i;
    if (i > 1 && base[i - 1] == 'p' &&
        isdigit((unsigned char)base[i - 2]))
        parent_len = i - 1;
    size_t dev_len = (size_t)(base - device);
    if (dev_len + parent_len >= cap)
        return -1;
    memcpy(disk_out, device, dev_len);
    memcpy(disk_out + dev_len, base, parent_len);
    disk_out[dev_len + parent_len] = '\0';
    return 0;
}

static int inst_boot_disk_from_marker(char *disk_out, size_t cap)
{
    const char *marker =
        env_or("SEVYN_BOOT_MARKER", "/run/sevyn-boot-mode");
    char *text = read_file_cap(marker, 4096);
    if (!text)
        return -1;
    int rc = -1;
    char *save = NULL;
    for (char *line = strtok_r(text, "\n", &save); line;
         line = strtok_r(NULL, "\n", &save)) {
        if (strncmp(line, "data_dev=", 9) != 0 || !line[9])
            continue;
        char device[256];
        snprintf(device, sizeof(device), "%s", line + 9);
        char resolved[PATH_MAX];
        if (realpath(device, resolved) != NULL &&
            strlen(resolved) < sizeof(device))
            snprintf(device, sizeof(device), "%s", resolved);
        rc = inst_parent_disk(device, disk_out, cap);
        break;
    }
    free(text);
    return rc;
}

static int inst_boot_disk(char *disk_out, size_t cap)
{
    if (inst_boot_disk_from_marker(disk_out, cap) == 0)
        return 0;
    const char *mounts =
        env_or("SEVYN_INSTALL_PROC_MOUNTS", "/proc/mounts");
    FILE *f = fopen(mounts, "r");
    if (!f)
        return -1;
    char line[1024];
    char device[256] = "";
    while (fgets(line, sizeof(line), f)) {
        char *sp1 = strchr(line, ' ');
        if (!sp1)
            continue;
        char *sp2 = strchr(sp1 + 1, ' ');
        if (!sp2)
            continue;
        if ((size_t)(sp2 - (sp1 + 1)) != 5)
            continue;
        if (strncmp(sp1 + 1, "/data", 5) != 0)
            continue;
        size_t dl = (size_t)(sp1 - line);
        if (dl >= sizeof(device))
            dl = sizeof(device) - 1;
        memcpy(device, line, dl);
        device[dl] = '\0';
        break;
    }
    fclose(f);
    if (!device[0])
        return -1;
    /* Live sessions mount tmpfs on /data: that names no disk.
     * (Init's marker above is how the stick is identified then;
     * reaching here with tmpfs means no marker — protect nothing
     * rather than pretend "tmpfs" is the boot disk.) */
    if (strcmp(device, "tmpfs") == 0 ||
        strcmp(device, "ramfs") == 0 ||
        strcmp(device, "none") == 0)
        return -1;
    char resolved[PATH_MAX];
    if (realpath(device, resolved) != NULL &&
        strlen(resolved) < sizeof(device))
        snprintf(device, sizeof(device), "%s", resolved);
    return inst_parent_disk(device, disk_out, cap);
}

/* sha256 of the first and last 1 MiB of a partition (busybox dd +
 * sha256sum; the partition is never fully read). For an image file
 * the offsets are computed from the partition's start sector. */
static int inst_hash_edges(const inst_disk *d, const inst_part *p,
                           char out_first[65], char out_last[65])
{
    unsigned long long size_mb =
        inst_sectors_mb(d, p->end - p->start + 1);
    if (size_mb < 2)
        return -1;
    /* Next to the image, not /tmp, for image files: a full tmpfs
     * must not break the install. Real disks hash 1 MiB into /tmp. */
    char hdir[200] = "/tmp";
    if (d->is_file) {
        snprintf(hdir, sizeof(hdir), "%.199s", d->disk);
        char *slash = strrchr(hdir, '/');
        if (slash)
            *slash = '\0';
        else
            snprintf(hdir, sizeof(hdir), ".");
    }
    for (int edge = 0; edge < 2; edge++) {
        char tmpfile[256];
        snprintf(tmpfile, sizeof(tmpfile), "%s/sevyn-inst-hash-%d-%d",
                 hdir, (int)getpid(), edge);
        /* Devices are addressed at the partition start already;
         * image files need the absolute offset. */
        unsigned long long start_mb =
            d->is_file ? p->start / inst_align_sectors(d) : 0;
        unsigned long long skip_mb =
            edge == 0 ? start_mb : start_mb + size_mb - 1;
        char skip[32], infile[512];
        snprintf(skip, sizeof(skip), "%llu", skip_mb);
        if (d->is_file)
            snprintf(infile, sizeof(infile), "%s", d->disk);
        else
            inst_part_path(d->disk, p->num, infile, sizeof(infile));
        char ifarg[600], ofarg[300], skiparg[48];
        snprintf(ifarg, sizeof(ifarg), "if=%s", infile);
        snprintf(ofarg, sizeof(ofarg), "of=%s", tmpfile);
        snprintf(skiparg, sizeof(skiparg), "skip=%s", skip);
        char *ddv[] = {"/bin/busybox", "dd", "status=none", "bs=1M",
                       "count=1", ifarg, ofarg, skiparg, NULL};
        char *discard = NULL;
        if (run_capture(ddv, &discard) != 0) {
            free(discard);
            unlink(tmpfile);
            return -1;
        }
        free(discard);
        char *sum = NULL;
        char *argv[] = {"/bin/busybox", "sha256sum", tmpfile, NULL};
        if (run_capture(argv, &sum) != 0 || !sum) {
            free(sum);
            unlink(tmpfile);
            return -1;
        }
        char *dst = edge == 0 ? out_first : out_last;
        size_t k = 0;
        while (sum[k] && k < 64 &&
               ((sum[k] >= '0' && sum[k] <= '9') ||
                (sum[k] >= 'a' && sum[k] <= 'f')))
            k++;
        if (k != 64) {
            free(sum);
            unlink(tmpfile);
            return -1;
        }
        memcpy(dst, sum, 64);
        dst[64] = '\0';
        free(sum);
        unlink(tmpfile);
    }
    return 0;
}

/* List disks from /sys/block (sd, nvme, vd, mmcblk, hd, xvd).
 * Returns the count, or -1. */
static int inst_list_disks(char disks[][256], int max)
{
    DIR *d = opendir("/sys/block");
    if (!d)
        return -1;
    int n = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL && n < max) {
        if (e->d_name[0] == '.')
            continue;
        if (strncmp(e->d_name, "loop", 4) == 0 ||
            strncmp(e->d_name, "ram", 3) == 0)
            continue;
        if (strncmp(e->d_name, "sd", 2) != 0 &&
            strncmp(e->d_name, "nvme", 4) != 0 &&
            strncmp(e->d_name, "vd", 2) != 0 &&
            strncmp(e->d_name, "mmcblk", 6) != 0 &&
            strncmp(e->d_name, "hd", 2) != 0 &&
            strncmp(e->d_name, "xvd", 3) != 0)
            continue;
        snprintf(disks[n], 256, "/dev/%.250s", e->d_name);
        n++;
    }
    closedir(d);
    return n;
}

static void inst_print_disk(const inst_disk *d)
{
    printf("disk: %s\n", d->disk);
    printf("disk-size-mb: %llu\n",
           inst_sectors_mb(d, d->size_sectors));
    printf("disk-gpt: %s\n", d->gpt ? "yes" : "no");
    printf("disk-format: %s\n", d->format[0] ? d->format : "unknown");
    printf("disk-contents: %s\n",
           d->contents[0] ? d->contents : "-");
    printf("disk-sector-size: %d\n",
           d->sector_size ? d->sector_size : INST_SECTOR);
    printf("disk-partitions: %d\n", d->total_parts);
    printf("disk-incomplete: %s\n", d->incomplete ? "yes" : "no");
    printf("disk-boot-disk: %s\n", d->is_boot_disk ? "yes" : "no");
    printf("disk-model: %s\n", d->model[0] ? d->model : "-");
    printf("disk-transport: %s\n", d->transport);
    printf("disk-removable: %s\n", d->removable ? "yes" : "no");
    printf("disk-windows: %s\n", d->has_windows ? "yes" : "no");
    printf("disk-sevyn: %s\n", d->has_sevyn ? "yes" : "no");
    printf("disk-linux: %s\n", d->has_linux ? "yes" : "no");
    printf("disk-macos: %s\n", d->has_macos ? "yes" : "no");
    printf("disk-other: %s\n", d->has_other ? "yes" : "no");
    printf("disk-os-list: %s\n", d->os_list[0] ? d->os_list : "-");
    printf("disk-free-mb: %llu\n",
           d->free_start && d->free_end >= d->free_start
               ? inst_sectors_mb(d, d->free_end - d->free_start + 1)
               : 0);
    for (int i = 0; i < d->nparts; i++) {
        const inst_part *p = &d->parts[i];
        const char *os = "";
        if (p->is_windows_esp)
            os = "windows-esp";
        else if (p->is_windows_data)
            os = "windows";
        else if (p->is_sevyn_esp)
            os = "sevyn-esp";
        else if (p->is_sevyn_data)
            os = "sevyn-data";
        else if (p->is_linux_esp)
            os = "linux-esp";
        else if (p->is_linux_data)
            os = "linux";
        else if (p->is_macos_data)
            os = "macos";
        else if (p->is_other)
            os = "other";
        else if (p->is_esp)
            os = "esp";
        printf("part: %d type: %s start: %llu end: %llu fs: %s "
               "label: %s uuid: %s partuuid: %s os: %s\n",
               p->num, p->type, p->start, p->end,
               p->fs[0] ? p->fs : "-",
               p->label[0] ? p->label : "-",
               p->fs_uuid[0] ? p->fs_uuid : "-",
               p->partuuid[0] ? p->partuuid : "-", os);
    }
}

static int cmd_install_probe(const char *disk_arg)
{
    char boot[256] = "";
    inst_boot_disk(boot, sizeof(boot));
    if (disk_arg) {
        inst_disk d;
        if (inst_probe_disk(disk_arg, &d) != 0) {
            fprintf(stderr, "error: cannot read disk %s\n", disk_arg);
            return 1;
        }
        if (boot[0] && inst_same_disk(boot, disk_arg))
            d.is_boot_disk = 1;
        inst_print_disk(&d);
        return 0;
    }
    char disks[16][256];
    int n = inst_list_disks(disks, 16);
    if (n < 0) {
        fprintf(stderr, "error: cannot list disks\n");
        return 1;
    }
    if (n == 0) {
        printf("disk: none\n");
        return 0;
    }
    for (int i = 0; i < n; i++) {
        inst_disk d;
        if (inst_probe_disk(disks[i], &d) != 0) {
            printf("disk: %s\n", disks[i]);
            printf("disk-gpt: no\n");
            continue;
        }
        if (boot[0] && inst_same_disk(boot, disks[i]))
            d.is_boot_disk = 1;
        inst_print_disk(&d);
        if (i + 1 < n)
            printf("\n");
    }
    return 0;
}

/* Compute the install plan for a probed disk. target: "auto"
 * (free space, else replace an old SevynOS install, else refuse
 * with the fix), "free", "replace", "whole" (erase the whole
 * disk), "portable" (a removable USB stick: free space if it
 * fits, else erase the stick), or a partition number (replace
 * that SevynOS install). Returns 0 on success, 1 with err set
 * on refusal. */
static int inst_compute_plan(inst_disk *d, const char *target,
                             inst_plan *plan, char *err, size_t errcap)
{
    memset(plan, 0, sizeof(*plan));
    plan->esp_mb = INST_ESP_MB;
    snprintf(plan->disk, sizeof(plan->disk), "%s", d->disk);
    plan->has_windows = d->has_windows;
    plan->has_linux = d->has_linux;
    plan->has_macos = d->has_macos;
    snprintf(plan->os_list, sizeof(plan->os_list), "%s", d->os_list);
    plan->sector_size = d->sector_size;
    snprintf(plan->format, sizeof(plan->format), "%s", d->format);
    snprintf(plan->contents, sizeof(plan->contents), "%s",
             d->contents);
    for (int i = 0; i < d->nparts; i++)
        if (d->parts[i].is_windows_esp) {
            snprintf(plan->win_esp_uuid, sizeof(plan->win_esp_uuid),
                     "%s", d->parts[i].fs_uuid);
            snprintf(plan->win_esp_partuuid,
                     sizeof(plan->win_esp_partuuid), "%s",
                     d->parts[i].partuuid);
            break;
        }
    for (int i = 0; i < d->nparts; i++)
        if (d->parts[i].is_linux_esp) {
            snprintf(plan->linux_esp_uuid,
                     sizeof(plan->linux_esp_uuid), "%s",
                     d->parts[i].fs_uuid);
            snprintf(plan->linux_boot, sizeof(plan->linux_boot), "%s",
                     d->parts[i].linux_boot);
            inst_distro_label(d->parts[i].linux_distro,
                              plan->linux_label,
                              sizeof(plan->linux_label));
            break;
        }
    if (d->is_boot_disk) {
        snprintf(err, errcap,
                 "refusing to install onto the boot disk %s — boot "
                 "SevynOS from one USB stick and install to a "
                 "different disk",
                 d->disk);
        return 1;
    }
    /* The OS in the way, for the shrink hint: the GF65 case — a
     * full Windows disk with 1 MiB free — must tell the user to
     * shrink Windows, not just say "impossible". */
    const char *blocking_os = "another OS";
    if (d->has_windows)
        blocking_os = "Windows 11";
    else if (d->has_linux)
        blocking_os = "Linux";
    else if (d->has_macos)
        blocking_os = "macOS";
    /* The "not enough free space" tail: name the fix. An OS using
     * the disk means shrink it; a small empty disk is just small
     * (never blame an OS that is not there). APFS gets its own
     * text (2026-12-14 Mac fix): Linux cannot shrink an APFS
     * container, so the only shrink path is Disk Utility inside
     * macOS, freeing 16-32 GB and leaving it unallocated (the
     * install itself uses ~10 GB: 2048 MiB ESP + up to 8192 MiB
     * data). */
    int has_apfs = 0;
    for (int i = 0; i < d->nparts; i++)
        if (strcmp(d->parts[i].type, INST_APFS_TYPE) == 0)
            has_apfs = 1;
    char nospace_tail[512];
    if (has_apfs) {
        snprintf(nospace_tail, sizeof(nospace_tail),
                 " — macOS (APFS) is using the disk, and SevynOS "
                 "cannot shrink APFS from here. Boot macOS, open "
                 "Disk Utility, shrink the APFS container to free "
                 "16-32 GB, leave that space unallocated (do not "
                 "create a partition in it), then run the "
                 "installer again");
    } else if (d->has_macos) {
        snprintf(nospace_tail, sizeof(nospace_tail),
                 " — macOS is using the disk. Shrink macOS by "
                 "~10 GB in Disk Utility from inside macOS, leave "
                 "that space unallocated, then run the installer "
                 "again");
    } else if (d->has_windows || d->has_linux) {
        snprintf(nospace_tail, sizeof(nospace_tail),
                 " — %s is using the disk. Shrink %s by ~10 GB from "
                 "inside %s, then run the installer again",
                 blocking_os, blocking_os, blocking_os);
    } else {
        snprintf(nospace_tail, sizeof(nospace_tail),
                 " — the disk is too small for SevynOS");
    }
    unsigned long long free_mb =
        d->free_start && d->free_end >= d->free_start
            ? inst_sectors_mb(d, d->free_end - d->free_start + 1)
            : 0;
    int want_free = 0, want_whole = 0, want_portable = 0,
        replace_num = 0;
    if (!target || strcmp(target, "auto") == 0) {
        if (!d->gpt || d->incomplete) {
            /* Refused by the format gate below: a non-GPT or
             * incompletely-read table is never installed beside,
             * however much "free" space it appears to have. */
        } else if (free_mb >= INST_MIN_FREE_MB)
            want_free = 1;
        else if (!d->has_sevyn) {
            unsigned long long disk_mb =
                inst_sectors_mb(d, d->size_sectors);
            snprintf(err, errcap,
                     "not enough free space on %s: %llu MiB free, "
                     "%d MiB needed%s%s",
                     d->disk, free_mb, INST_MIN_FREE_MB, nospace_tail,
                     disk_mb >= INST_MIN_FREE_MB + 4
                         ? " (or erase the disk with --target whole, "
                           "which deletes everything on it)"
                         : "");
            return 1;
        }
        /* else: an old SevynOS install exists — replace mode below. */
    } else if (strcmp(target, "free") == 0) {
        want_free = 1;
    } else if (strcmp(target, "replace") == 0) {
        /* replace mode below */
    } else if (strcmp(target, "whole") == 0) {
        want_whole = 1;
    } else if (strcmp(target, "portable") == 0) {
        want_portable = 1;
    } else {
        replace_num = atoi(target);
        if (replace_num <= 0) {
            snprintf(err, errcap, "bad --target %s", target);
            return 1;
        }
        /* replace mode below */
    }
    /* A disk with no GPT — MBR, APM, a whole-disk filesystem,
     * blank, or foreign data — and a GPT that could not be
     * fully read/validated can only be whole-disk formatted
     * (or wiped as a portable stick). The erase path
     * re-partitions explicitly, whatever format was there;
     * free/replace modes must never silently convert or
     * install over a table they cannot fully see. */
    if ((!d->gpt || d->incomplete) && !want_whole && !want_portable) {
        if (!d->gpt)
            snprintf(err, errcap,
                     "disk %s has no GPT partition table (%s) — "
                     "use --target whole to erase it and install "
                     "SevynOS (this deletes everything on the disk)",
                     d->disk,
                     d->contents[0] ? d->contents : d->format);
        else
            snprintf(err, errcap,
                     "disk %s partition table could not be fully "
                     "read (%s) — installing beside it is not "
                     "safe; use --target whole to erase it and "
                     "install SevynOS (this deletes everything on "
                     "the disk)",
                     d->disk,
                     d->contents[0] ? d->contents : d->format);
        return 1;
    }
    if (want_portable) {
        if (!d->removable) {
            snprintf(err, errcap,
                     "disk %s is not a removable USB drive — a "
                     "portable install needs a USB stick",
                     d->disk);
            return 1;
        }
        plan->portable = 1;
        if (d->gpt && !d->incomplete && free_mb >= INST_MIN_FREE_MB)
            want_free = 1;
        else
            want_whole = 1; /* wipe the stick; named in the plan.
                             * A non-GPT stick is always wiped —
                             * free-space mode on it used to create
                             * GPT partitions over the MBR data. */
    }
    if (want_whole) {
        /* Whole-disk format: fresh GPT, ESP + data at the start.
         * The disk must hold the install plus the GPT head/tail. */
        unsigned long long disk_mb =
            inst_sectors_mb(d, d->size_sectors);
        if (disk_mb < INST_MIN_FREE_MB + 4) {
            snprintf(err, errcap,
                     "disk %s is too small to install onto: %llu "
                     "MiB, %d MiB needed",
                     d->disk, disk_mb, INST_MIN_FREE_MB);
            return 1;
        }
        plan->mode = plan->portable ? 3 : 2;
        plan->wipe = 1;
        plan->esp_num = 1;
        plan->data_num = 2;
        plan->esp_start = inst_align_sectors(d);
        plan->esp_end = plan->esp_start + inst_mb_sectors(d, INST_ESP_MB) - 1;
        plan->data_start = plan->esp_end + 1;
        unsigned long long data_max_end =
            plan->data_start + inst_mb_sectors(d, INST_DATA_MAX_MB) - 1;
        plan->data_end = data_max_end < d->last_usable ? data_max_end
                                                       : d->last_usable;
        if (inst_sectors_mb(d, plan->data_end - plan->data_start + 1) <
            INST_DATA_MIN_MB) {
            snprintf(err, errcap,
                     "not enough room on %s for the data partition",
                     d->disk);
            return 1;
        }
        for (int i = 0; i < d->nparts; i++)
            plan->destroyed[plan->ndestroyed++] = d->parts[i].num;
        plan->destroyed_unknown =
            d->incomplete || d->total_parts > plan->ndestroyed;
    } else if (want_free) {
        if (free_mb < INST_MIN_FREE_MB) {
            unsigned long long disk_mb =
                inst_sectors_mb(d, d->size_sectors);
            snprintf(err, errcap,
                     "not enough free space on %s: %llu MiB free, "
                     "%d MiB needed%s%s",
                     d->disk, free_mb, INST_MIN_FREE_MB, nospace_tail,
                     d->has_sevyn
                         ? " (or replace the existing SevynOS install "
                           "with --target replace)"
                         : disk_mb >= INST_MIN_FREE_MB + 4
                             ? " (or erase the disk with --target "
                               "whole, which deletes everything on it)"
                             : "");
            return 1;
        }
        plan->mode = plan->portable ? 3 : 0;
        plan->esp_start = d->free_start;
        plan->esp_end = plan->esp_start + inst_mb_sectors(d, INST_ESP_MB) - 1;
        plan->data_start = plan->esp_end + 1;
        unsigned long long data_max_end =
            plan->data_start + inst_mb_sectors(d, INST_DATA_MAX_MB) - 1;
        plan->data_end = data_max_end < d->free_end ? data_max_end
                                                    : d->free_end;
        if (inst_sectors_mb(d, plan->data_end - plan->data_start + 1) <
            INST_DATA_MIN_MB) {
            snprintf(err, errcap,
                     "not enough free space on %s for the data "
                     "partition",
                     d->disk);
            return 1;
        }
        /* New partition numbers: first free numbers above the max. */
        int maxn = 0;
        for (int i = 0; i < d->nparts; i++)
            if (d->parts[i].num > maxn)
                maxn = d->parts[i].num;
        if (maxn + 2 > 128) {
            snprintf(err, errcap, "no free partition numbers on %s",
                     d->disk);
            return 1;
        }
        plan->esp_num = maxn + 1;
        plan->data_num = maxn + 2;
    } else {
        /* Replace mode: every old SevynOS partition on the disk is
         * removed, and the new ESP + data go into the freed run —
         * which must be one contiguous run of at least the minimum. */
        int old[INST_MAX_PARTS];
        int nold = 0;
        for (int i = 0; i < d->nparts; i++)
            if (d->parts[i].is_sevyn_esp || d->parts[i].is_sevyn_data)
                old[nold++] = i;
        if (nold == 0) {
            snprintf(err, errcap,
                     "no existing SevynOS install to replace on %s "
                     "(and only %llu MiB free)",
                     d->disk, free_mb);
            return 1;
        }
        if (replace_num > 0) {
            int found = 0;
            for (int i = 0; i < nold; i++)
                if (d->parts[old[i]].num == replace_num)
                    found = 1;
            if (!found) {
                snprintf(err, errcap,
                         "partition %d on %s is not part of an "
                         "existing SevynOS install",
                         replace_num, d->disk);
                return 1;
            }
        }
        /* Sort the old partitions by start and require adjacency. */
        for (int i = 0; i < nold; i++)
            for (int j = i + 1; j < nold; j++)
                if (d->parts[old[j]].start < d->parts[old[i]].start) {
                    int t = old[i];
                    old[i] = old[j];
                    old[j] = t;
                }
        unsigned long long run_start = d->parts[old[0]].start;
        unsigned long long run_end = d->parts[old[0]].end;
        for (int i = 1; i < nold; i++) {
            if (d->parts[old[i]].start != run_end + 1) {
                snprintf(err, errcap,
                         "existing SevynOS partitions on %s are not "
                         "contiguous — cannot replace in place",
                         d->disk);
                return 1;
            }
            run_end = d->parts[old[i]].end;
        }
        unsigned long long run_mb =
            inst_sectors_mb(d, run_end - run_start + 1);
        /* Fresh-install sizes when the run holds them; legacy
         * sizes otherwise, so an existing install (1152 MiB ESP
         * era, run ~2016-2176 MiB) never loses replace-in-place
         * to the bigger ESP. The ESP budget guard still caps
         * every nightly against the legacy ESP, so a legacy-size
         * replace stays updateable. */
        int esp_mb = INST_ESP_MB;
        int data_min_mb = INST_DATA_MIN_MB;
        if (run_mb < INST_MIN_FREE_MB) {
            esp_mb = INST_LEGACY_ESP_MB;
            data_min_mb = INST_LEGACY_DATA_MIN_MB;
        }
        if (run_mb < INST_LEGACY_MIN_MB) {
            snprintf(err, errcap,
                     "existing SevynOS install on %s is only %llu "
                     "MiB — too small to replace in place",
                     d->disk, run_mb);
            return 1;
        }
        plan->mode = 1;
        plan->esp_mb = esp_mb;
        plan->esp_start = run_start;
        plan->esp_end = plan->esp_start + inst_mb_sectors(d, (unsigned long long)esp_mb) - 1;
        plan->data_start = plan->esp_end + 1;
        plan->data_end = run_end;
        if (inst_sectors_mb(d, plan->data_end - plan->data_start + 1) <
            (unsigned long long)data_min_mb) {
            snprintf(err, errcap,
                     "existing SevynOS install on %s leaves too "
                     "little room for the data partition",
                     d->disk);
            return 1;
        }
        /* Reuse the old partition numbers, in start order. With a
         * single old partition the data partition takes the lowest
         * free number (esp_num + 1 may already be taken). */
        plan->esp_num = d->parts[old[0]].num;
        if (nold > 1) {
            plan->data_num = d->parts[old[1]].num;
        } else {
            int cand = 1;
            for (;;) {
                int taken = 0;
                for (int i = 0; i < d->nparts; i++)
                    if (d->parts[i].num == cand ||
                        cand == plan->esp_num)
                        taken = 1;
                if (!taken)
                    break;
                cand++;
                if (cand > 128) {
                    snprintf(err, errcap,
                             "no free partition numbers on %s", d->disk);
                    return 1;
                }
            }
            plan->data_num = cand;
        }
        for (int i = 0; i < nold; i++)
            plan->replaced[plan->nreplaced++] =
                d->parts[old[i]].num;
    }
    /* Protected partitions: everything not being replaced or
     * destroyed. Their edge hashes are the proof they stay
     * untouched. A wiped disk has nothing protected — every
     * partition on it is named in "destroyed" instead. */
    for (int i = 0; i < d->nparts && !plan->wipe; i++) {
        int is_repl = 0;
        for (int j = 0; j < plan->nreplaced; j++)
            if (d->parts[i].num == plan->replaced[j])
                is_repl = 1;
        if (is_repl)
            continue;
        plan->prot[plan->nprot] = d->parts[i].num;
        unsigned long long size_mb =
            inst_sectors_mb(d, d->parts[i].end - d->parts[i].start + 1);
        if (size_mb >= 2) {
            char h0[65] = "", h1[65] = "";
            if (inst_hash_edges(d, &d->parts[i], h0, h1) == 0) {
                snprintf(plan->prot_hash[plan->nprot][0], 65, "%s", h0);
                snprintf(plan->prot_hash[plan->nprot][1], 65, "%s", h1);
            }
        }
        plan->nprot++;
    }
    return 0;
}

static const char *inst_mode_name(int mode)
{
    switch (mode) {
    case 0:
        return "free-space";
    case 1:
        return "replace";
    case 2:
        return "whole-disk";
    case 3:
        return "portable";
    default:
        return "unknown";
    }
}

static void inst_print_plan(const inst_disk *d, const inst_plan *plan)
{
    printf("plan: ok\n");
    printf("disk: %s\n", plan->disk);
    printf("mode: %s\n", inst_mode_name(plan->mode));
    printf("wipe: %s\n", plan->wipe ? "yes" : "no");
    printf("portable: %s\n", plan->portable ? "yes" : "no");
    printf("new-esp: %d start: %llu end: %llu size-mb: %d\n",
           plan->esp_num, plan->esp_start, plan->esp_end, plan->esp_mb);
    printf("new-data: %d start: %llu end: %llu size-mb: %llu\n",
           plan->data_num, plan->data_start, plan->data_end,
           inst_sectors_mb(d, plan->data_end - plan->data_start + 1));
    printf("os-list: %s\n", plan->os_list[0] ? plan->os_list : "-");
    printf("format: %s\n", plan->format[0] ? plan->format : "unknown");
    printf("contents: %s\n",
           plan->contents[0] ? plan->contents : "-");
    printf("windows: %s\n", plan->has_windows ? "yes" : "no");
    printf("linux: %s\n", plan->has_linux ? "yes" : "no");
    printf("macos: %s\n", plan->has_macos ? "yes" : "no");
    printf("windows-esp-uuid: %s\n",
           plan->win_esp_uuid[0] ? plan->win_esp_uuid : "-");
    printf("linux-esp-uuid: %s\n",
           plan->linux_esp_uuid[0] ? plan->linux_esp_uuid : "-");
    if (plan->nreplaced > 0) {
        printf("replaced:");
        for (int i = 0; i < plan->nreplaced; i++)
            printf(" %d", plan->replaced[i]);
        printf("\n");
    }
    if (plan->wipe) {
        printf("destroyed:");
        if (plan->ndestroyed == 0)
            printf(" none (%s — the whole disk is "
                   "re-partitioned)",
                   plan->contents[0] ? plan->contents : plan->format);
        for (int i = 0; i < plan->ndestroyed; i++)
            printf(" %d", plan->destroyed[i]);
        if (plan->destroyed_unknown)
            printf(" (and anything else on the disk — its table "
                   "could not be fully read)");
        printf("\n");
        /* Name every destroyed partition in the user's terms:
         * the erase confirmation shows these lines, so an
         * unknown-GUID or LUKS partition is never a bare
         * number. */
        for (int i = 0; i < plan->ndestroyed; i++) {
            const inst_part *p = NULL;
            for (int j = 0; j < d->nparts; j++)
                if (d->parts[j].num == plan->destroyed[i])
                    p = &d->parts[j];
            if (!p)
                continue;
            printf("destroyed-detail: %d %s type: %s fs: %s "
                   "label: %s size-mb: %llu\n",
                   p->num, p->name[0] ? p->name : "(unnamed)",
                   p->type[0] ? p->type : "-",
                   p->fs[0] ? p->fs : "-",
                   p->label[0] ? p->label : "-",
                   p->end >= p->start
                       ? inst_sectors_mb(d, p->end - p->start + 1)
                       : 0);
        }
        if (plan->ndestroyed == 0)
            printf("destroyed-detail: %s\n",
                   plan->contents[0] ? plan->contents : plan->format);
    }
    printf("protected:");
    if (plan->nprot == 0)
        printf(" none");
    for (int i = 0; i < plan->nprot; i++)
        printf(" %d", plan->prot[i]);
    printf("\n");
    if (plan->portable)
        printf("boot-entry: none (portable — boots from the fallback "
               "BOOTX64.EFI)\n");
    else
        printf("boot-entry: SevynOS (first in BootOrder)\n");
    /* The GRUB menu: SevynOS plus a chainload entry for every
     * other OS found on the disk. */
    printf("grub: SevynOS");
    /* A wipe destroyed the other OSes, not kept them: no
     * chainload entries in the plan or the written grub.cfg. */
    if (!plan->wipe && plan->has_windows)
        printf(" + Windows 11");
    if (!plan->wipe && plan->has_linux && plan->linux_label[0])
        printf(" + %s", plan->linux_label);
    else if (!plan->wipe && plan->has_linux)
        printf(" + Linux");
    if (!plan->wipe && plan->has_macos)
        printf(" + macOS (firmware boot menu)");
    if (plan->portable)
        printf(" (portable)");
    printf("\n");
    (void)d;
}

static int inst_plan_equal(const inst_plan *a, const inst_plan *b)
{
    if (!inst_same_disk(a->disk, b->disk) || a->mode != b->mode ||
        a->wipe != b->wipe || a->portable != b->portable ||
        a->esp_start != b->esp_start || a->esp_end != b->esp_end ||
        a->data_start != b->data_start || a->data_end != b->data_end ||
        a->esp_mb != b->esp_mb ||
        a->esp_num != b->esp_num || a->data_num != b->data_num ||
        a->nreplaced != b->nreplaced || a->ndestroyed != b->ndestroyed ||
        a->destroyed_unknown != b->destroyed_unknown ||
        a->sector_size != b->sector_size ||
        strcmp(a->format, b->format) != 0 || a->nprot != b->nprot)
        return 0;
    for (int i = 0; i < a->nreplaced; i++)
        if (a->replaced[i] != b->replaced[i])
            return 0;
    for (int i = 0; i < a->ndestroyed; i++)
        if (a->destroyed[i] != b->destroyed[i])
            return 0;
    for (int i = 0; i < a->nprot; i++) {
        if (a->prot[i] != b->prot[i])
            return 0;
        /* A protected partition whose edge hash could not be read
         * in one of the two plans is not evidence the disk changed
         * — it is evidence the read failed (the busybox dd re-read
         * of a live partition device can fail transiently, and a
         * failed read leaves the hash empty while the other plan
         * holds a real one). Compare hashes only when both plans
         * managed to read them; the structural comparison above
         * still guards the partition layout, and the end-of-install
         * verification re-hashes the protected partitions and
         * aborts if one changed during the install. */
        if (a->prot_hash[i][0][0] && a->prot_hash[i][1][0] &&
            b->prot_hash[i][0][0] && b->prot_hash[i][1][0] &&
            (strcmp(a->prot_hash[i][0], b->prot_hash[i][0]) != 0 ||
             strcmp(a->prot_hash[i][1], b->prot_hash[i][1]) != 0))
            return 0;
    }
    return 1;
}

static int cmd_install_plan(const char *disk_arg, const char *target)
{
    if (!disk_arg) {
        fprintf(stderr, "error: install plan needs --disk <disk>\n");
        return 1;
    }
    inst_disk d;
    if (inst_probe_disk(disk_arg, &d) != 0) {
        fprintf(stderr, "error: cannot read disk %s\n", disk_arg);
        return 1;
    }
    char boot[256] = "";
    if (inst_boot_disk(boot, sizeof(boot)) == 0 &&
        inst_same_disk(boot, disk_arg))
        d.is_boot_disk = 1;
    inst_plan plan;
    char err[1024];
    if (inst_compute_plan(&d, target, &plan, err, sizeof(err)) != 0) {
        printf("plan: impossible\n");
        fprintf(stderr, "error: %s\n", err);
        return 1;
    }
    inst_print_plan(&d, &plan);
    return 0;
}

/* Partition I/O: on a real disk, operations run against the device
 * directly; inside an image file, they run against a temp file of
 * the partition's size, which is dd'd into place at the end. */
typedef struct {
    int is_file;
    char dev[256]; /* device path (real disk) */
    char tmp[256]; /* temp file (image-file case) */
    char img[256]; /* image path (image-file case) */
    char mnt[256]; /* mountpoint (real-disk ESP staging) */
    unsigned long long offset; /* bytes into the image */
    unsigned long long size;   /* bytes */
} inst_part_io;

static int inst_io_init(const inst_disk *d, const inst_part *p,
                        inst_part_io *io)
{
    memset(io, 0, sizeof(*io));
    io->is_file = d->is_file;
    io->offset = p->start * (unsigned long long)(d->sector_size ? d->sector_size : INST_SECTOR);
    io->size = (p->end - p->start + 1) * (unsigned long long)(d->sector_size ? d->sector_size : INST_SECTOR);
    if (d->is_file) {
        snprintf(io->img, sizeof(io->img), "%s", d->disk);
        /* Next to the image, not /tmp: the staging file is as big
         * as the partition (2048 MiB ESP) and /tmp is a small tmpfs
         * in the sandbox and RAM-backed in the live image. */
        char dir[200];
        snprintf(dir, sizeof(dir), "%.199s", d->disk);
        char *slash = strrchr(dir, '/');
        if (slash)
            *slash = '\0';
        else
            snprintf(dir, sizeof(dir), ".");
        snprintf(io->tmp, sizeof(io->tmp),
                 "%s/sevyn-inst-part-%d-%d", dir, (int)getpid(),
                 p->num);
        int fd = open(io->tmp, O_WRONLY | O_CREAT | O_TRUNC, 0600);
        if (fd < 0)
            return -1;
        if (ftruncate(fd, (off_t)io->size) != 0) {
            close(fd);
            unlink(io->tmp);
            return -1;
        }
        close(fd);
    } else {
        inst_part_path(d->disk, p->num, io->dev, sizeof(io->dev));
    }
    return 0;
}

static const char *inst_io_target(const inst_part_io *io)
{
    return io->is_file ? io->tmp : io->dev;
}

/* dd the staged temp file into the image at the partition offset. */
static int inst_io_dd_in(const inst_part_io *io)
{
    if (!io->is_file)
        return 0;
    char seek[32];
    snprintf(seek, sizeof(seek), "%llu", io->offset / (1024 * 1024));
    char ifarg[300], ofarg[300], seekarg[48];
    snprintf(ifarg, sizeof(ifarg), "if=%s", io->tmp);
    snprintf(ofarg, sizeof(ofarg), "of=%s", io->img);
    snprintf(seekarg, sizeof(seekarg), "seek=%s", seek);
    char *argv[] = {"/bin/busybox", "dd", "status=none", "bs=1M",
                    "conv=notrunc", ifarg, ofarg, seekarg, NULL};
    char *out = NULL;
    int rc = run_capture(argv, &out);
    free(out);
    return rc == 0 ? 0 : -1;
}

static void inst_io_cleanup(inst_part_io *io)
{
    if (io->is_file && io->tmp[0])
        unlink(io->tmp);
}

static int inst_io_mkfs_vfat(inst_part_io *io)
{
    char *argv[] = {"mkfs.vfat", "-F", "32", "-n", "SEVYNESP",
                    (char *)inst_io_target(io), NULL};
    char *out = NULL;
    int rc = run_capture(argv, &out);
    free(out);
    return rc == 0 ? 0 : -1;
}

static int inst_io_mkfs_ext4(inst_part_io *io)
{
    char *argv[] = {"mkfs.ext4", "-q", "-F", "-L", "SEVYN_DATA",
                    (char *)inst_io_target(io), NULL};
    char *out = NULL;
    int rc = run_capture(argv, &out);
    free(out);
    return rc == 0 ? 0 : -1;
}

/* Mount a real-disk ESP for staging (mtools cannot write to it:
 * same CHS geometry validation as the reads). No-op for image
 * files, which keep mtools on the temp slice. */
static int inst_esp_mount(inst_part_io *io)
{
    if (io->is_file || io->mnt[0])
        return 0;
    snprintf(io->mnt, sizeof(io->mnt), "/tmp/sevyn-inst-esp-%d",
             (int)getpid());
    if (inst_mount_vfat(io->dev, io->mnt, 0) != 0) {
        io->mnt[0] = '\0';
        return -1;
    }
    return 0;
}

static void inst_esp_umount(inst_part_io *io)
{
    if (io->mnt[0]) {
        inst_umount(io->mnt);
        io->mnt[0] = '\0';
    }
}

/* mmd on the ESP (ignores "already exists"). On a real disk, the
 * ESP is mounted (see inst_esp_mount) and the directory is made
 * with mkdir; in an image file, mmd on the temp slice. */
static void inst_esp_mkdir(inst_part_io *io, const char *dir)
{
    if (!io->is_file && io->mnt[0]) {
        char host[PATH_MAX];
        inst_guest_path(io->mnt, dir, host, sizeof(host));
        mkdir(host, 0755); /* parent created by the earlier call */
        return;
    }
    char *argv[] = {"mmd", "-i", (char *)inst_io_target(io),
                    (char *)dir, NULL};
    char *out = NULL;
    run_capture(argv, &out);
    free(out);
}

/* Copy one or more host files into an ESP directory. On a real
 * disk, the ESP is mounted and the files are cp'd in; in an image
 * file, mcopy onto the temp slice. */
static int inst_esp_copy(inst_part_io *io, char **srcs, int nsrcs,
                         const char *dest)
{
    if (!io->is_file && io->mnt[0]) {
        char host[PATH_MAX];
        inst_guest_path(io->mnt, dest, host, sizeof(host));
        for (int i = 0; i < nsrcs; i++) {
            char *argv[] = {"/bin/busybox", "cp", srcs[i], host, NULL};
            char *out = NULL;
            int rc = run_capture(argv, &out);
            free(out);
            if (rc != 0)
                return -1;
        }
        return 0;
    }
    char **argv = malloc(sizeof(char *) * (size_t)(nsrcs + 5));
    if (!argv)
        return -1;
    int n = 0;
    argv[n++] = "mcopy";
    argv[n++] = "-i";
    argv[n++] = (char *)inst_io_target(io);
    for (int i = 0; i < nsrcs; i++)
        argv[n++] = srcs[i];
    argv[n++] = (char *)dest;
    argv[n] = NULL;
    char *out = NULL;
    int rc = run_capture(argv, &out);
    free(out);
    free(argv);
    return rc == 0 ? 0 : -1;
}

/* Verified install source (2026-12-15, Mac clean-install
 * failure): the installer used to scan every disk and copy the
 * /vmlinuz + /initramfs.cpio.gz pair from the best-scoring
 * SEVYNESP/ESP partition, with existence as the only check,
 * then stamp slot-state with the RUNNING session's version.
 * With duplicate SEVYNESP/SEVYN_DATA labels (boot stick +
 * internal install) that could faithfully clean-install the
 * OLD system while claiming the new version — exactly what
 * Kevon saw: erase + fresh install, old version booted.
 *
 * Now the pair must come from the BOOT disk (init's boot-mode
 * marker in a live session, else the disk backing /data) and
 * carry an ESP-root sevyn-version.txt marker matching the
 * running session's version. Missing marker, mismatched
 * marker, unknown boot disk, or a pair only on some other
 * disk all refuse BEFORE anything writes, naming what was
 * seen. The copied pair's marker version is what slot-state
 * and the done screen report. Every producer of the pair
 * writes the marker: make-disk-image.py (stick image), this
 * installer (new ESP), and sevyn-updated's ESP sync.
 * SEVYN_INSTALL_LIVE_ESP_DIR (host tests) is a plain directory
 * holding the pair + marker, verified the same way. */

typedef struct {
    char version[128];
    char kern_sha256[65];
    char initrd_sha256[65];
} inst_esp_marker;

typedef struct {
    char dir[PATH_MAX];     /* dir holding the copied pair+marker */
    char version[128];      /* marker version of the copied pair */
    char kern_sha256[65];
    char initrd_sha256[65];
    char source[512];       /* one token: device or directory */
    char source_label[64];  /* ESP label, or "-" */
} inst_live_source;

/* Strict marker parse:
 *   version=<token>
 *   vmlinuz_sha256=<64 hex>
 *   initramfs_sha256=<64 hex>
 * The version charset also keeps the slot-state JSON
 * interpolation safe. Returns 0 on success. */
static int inst_parse_esp_marker(const char *text, inst_esp_marker *out)
{
    memset(out, 0, sizeof(*out));
    if (!text)
        return -1;
    char buf[1024];
    snprintf(buf, sizeof(buf), "%s", text);
    char *save = NULL;
    for (char *line = strtok_r(buf, "\n", &save); line;
         line = strtok_r(NULL, "\n", &save)) {
        inst_trim(line);
        if (!line[0])
            continue;
        char *eq = strchr(line, '=');
        if (!eq)
            return -1;
        *eq = '\0';
        const char *value = eq + 1;
        if (strcmp(line, "version") == 0)
            snprintf(out->version, sizeof(out->version), "%s", value);
        else if (strcmp(line, "vmlinuz_sha256") == 0)
            snprintf(out->kern_sha256, sizeof(out->kern_sha256),
                     "%s", value);
        else if (strcmp(line, "initramfs_sha256") == 0)
            snprintf(out->initrd_sha256, sizeof(out->initrd_sha256),
                     "%s", value);
        else
            return -1;
    }
    size_t vlen = strlen(out->version);
    if (vlen == 0 || vlen > 127)
        return -1;
    for (size_t i = 0; i < vlen; i++) {
        char c = out->version[i];
        if (!isalnum((unsigned char)c) && c != '.' && c != '_' &&
            c != '+' && c != '-')
            return -1;
    }
    const char *hashes[2] = {out->kern_sha256, out->initrd_sha256};
    for (int h = 0; h < 2; h++) {
        if (strlen(hashes[h]) != 64)
            return -1;
        for (int i = 0; i < 64; i++)
            if (!isxdigit((unsigned char)hashes[h][i]))
                return -1;
    }
    return 0;
}

static int inst_file_sha256_hex(const char *path, char out[65])
{
    FILE *f = fopen(path, "rb");
    if (!f)
        return -1;
    EVP_MD_CTX *md = EVP_MD_CTX_new();
    if (!md || EVP_DigestInit_ex(md, EVP_sha256(), NULL) != 1) {
        if (md)
            EVP_MD_CTX_free(md);
        fclose(f);
        return -1;
    }
    unsigned char chunk[65536];
    size_t n;
    int ok = 1;
    while ((n = fread(chunk, 1, sizeof(chunk), f)) > 0) {
        if (EVP_DigestUpdate(md, chunk, n) != 1) {
            ok = 0;
            break;
        }
    }
    if (ferror(f))
        ok = 0;
    fclose(f);
    unsigned char digest[32];
    unsigned int dlen = 0;
    if (ok && EVP_DigestFinal_ex(md, digest, &dlen) != 1)
        ok = 0;
    EVP_MD_CTX_free(md);
    if (!ok || dlen != 32)
        return -1;
    for (int i = 0; i < 32; i++)
        snprintf(out + i * 2, 3, "%02x", digest[i]);
    out[64] = '\0';
    return 0;
}

/* Verify the pair in `dir` against its marker hashes. */
static int inst_verify_pair_hashes(const char *dir,
                                   const inst_esp_marker *marker)
{
    char path[PATH_MAX], hex[65];
    snprintf(path, sizeof(path), "%s/vmlinuz", dir);
    if (inst_file_sha256_hex(path, hex) != 0 ||
        strcasecmp(hex, marker->kern_sha256) != 0)
        return -1;
    snprintf(path, sizeof(path), "%s/initramfs.cpio.gz", dir);
    if (inst_file_sha256_hex(path, hex) != 0 ||
        strcasecmp(hex, marker->initrd_sha256) != 0)
        return -1;
    return 0;
}

static int inst_same_disk(const char *a, const char *b)
{
    if (!a || !b || !a[0] || !b[0])
        return 0;
    if (strcmp(a, b) == 0)
        return 1;
    char ra[PATH_MAX], rb[PATH_MAX];
    if (realpath(a, ra) != NULL && realpath(b, rb) != NULL)
        return strcmp(ra, rb) == 0;
    return 0;
}

/* Is `value` in the colon-separated env list `name`? Returns 1/0,
 * or -1 when the variable is unset/empty (caller falls back to
 * the real sysfs answer). */
static int inst_env_list_has(const char *name, const char *value)
{
    const char *list = getenv(name);
    if (!list || !list[0])
        return -1;
    char buf[4096];
    snprintf(buf, sizeof(buf), "%s", list);
    char *save = NULL;
    char *tok = strtok_r(buf, ":", &save);
    while (tok) {
        if (inst_same_disk(tok, value))
            return 1;
        tok = strtok_r(NULL, ":", &save);
    }
    return 0;
}

static int inst_cmp_name(const void *a, const void *b)
{
    return strcasecmp((const char *)a, (const char *)b);
}

/* "EFI/, marker.txt, vmlinuz" — sorted, one line, truncated
 * with ", ..." rather than overflowing the log line. */
static void inst_format_root_list(char names[][256], int n, char *out,
                                  size_t cap)
{
    if (cap == 0)
        return;
    if (n == 0) {
        snprintf(out, cap, "(empty)");
        return;
    }
    qsort(names, (size_t)n, sizeof(names[0]), inst_cmp_name);
    size_t len = 0;
    out[0] = '\0';
    for (int i = 0; i < n; i++) {
        size_t need = strlen(names[i]) + (i > 0 ? 2 : 0);
        if (len + need + 6 >= cap) {
            snprintf(out + len, cap - len, ", ...");
            return;
        }
        if (i > 0) {
            memcpy(out + len, ", ", 2);
            len += 2;
        }
        memcpy(out + len, names[i], strlen(names[i]) + 1);
        len += strlen(names[i]);
    }
}

/* Probe one ESP candidate for the kernel pair + version marker
 * WITHOUT collapsing "could not read the ESP" into "files
 * missing" (inst_fat_has returns 0 for both, which is how a
 * mount failure on the boot stick read as missing files).
 *
 * Returns 0 when the ESP was read: has_k/has_i say whether
 * /vmlinuz and /initramfs.cpio.gz are at the root, marker_state
 * is 0 (no sevyn-version.txt), 1 (parsed marker in *marker),
 * or 2 (present but invalid), and detail lists the root
 * contents so a rejection photo shows what IS there. Returns
 * -1 when the ESP could not be read at all: detail carries the
 * mount (real disk) or mdir (image file) failure, and the
 * has_* flags are meaningless. */
static int inst_live_esp_probe(const inst_disk *d, const inst_part *p,
                               int *has_k, int *has_i,
                               inst_esp_marker *marker,
                               int *marker_state,
                               char *detail, size_t cap)
{
    char names[64][256];
    int n = 0;
    *has_k = 0;
    *has_i = 0;
    memset(marker, 0, sizeof(*marker));
    *marker_state = 0;
    if (cap > 0)
        detail[0] = '\0';
    /* Read-only access: an existing mount of this partition is
     * reused (ESP-busy — a fresh mount would fail EBUSY) and
     * never unmounted; a real disk with no existing mount is
     * mounted fresh; an image file with no existing mount keeps
     * the mtools path below. The existing-mount check also runs
     * for image files so host tests can drive the reuse path
     * through the SEVYN_INSTALL_PROC_MOUNTS seam. */
    char dev[512];
    inst_part_path(d->disk, p->num, dev, sizeof(dev));
    char root[1024];
    int owned = 0;
    int have_root =
        inst_existing_mount_for(dev, root, sizeof(root)) == 0;
    if (have_root)
        fprintf(stderr,
                "live-esp scan: %s already mounted at %s; reusing "
                "existing mount read-only (not unmounting it)\n",
                dev, root);
    if (!have_root && !d->is_file) {
        char mnt[256];
        snprintf(mnt, sizeof(mnt), "/tmp/sevyn-live-esp-mnt-%d",
                 (int)getpid());
        char err[768];
        if (inst_acquire_vfat_ro(dev, mnt, root, sizeof(root),
                                 &owned, err, sizeof(err)) != 0) {
            snprintf(detail, cap, "%s", err);
            return -1;
        }
        have_root = 1;
    }
    if (have_root) {
        DIR *dir = opendir(root);
        if (!dir) {
            snprintf(detail, cap,
                     "mounted %s but reading its ESP root %s "
                     "failed: %s (errno %d)",
                     dev, root, strerror(errno), errno);
            inst_release_vfat_ro(root, owned);
            return -1;
        }
        struct dirent *e;
        while ((e = readdir(dir)) != NULL && n < 64) {
            if (strcmp(e->d_name, ".") == 0 ||
                strcmp(e->d_name, "..") == 0)
                continue;
            char host[PATH_MAX];
            snprintf(host, sizeof(host), "%s/%.240s", root, e->d_name);
            struct stat st;
            int is_dir = stat(host, &st) == 0 && S_ISDIR(st.st_mode);
            snprintf(names[n], sizeof(names[0]), "%.240s%s", e->d_name,
                     is_dir ? "/" : "");
            n++;
        }
        closedir(dir);
        char host[PATH_MAX];
        snprintf(host, sizeof(host), "%s/vmlinuz", root);
        *has_k = inst_is_file(host);
        snprintf(host, sizeof(host), "%s/initramfs.cpio.gz", root);
        *has_i = inst_is_file(host);
        snprintf(host, sizeof(host), "%s/%s", root,
                 INST_ESP_VERSION_FILE);
        char *marker_text = read_file_cap(host, 1023);
        if (marker_text) {
            *marker_state =
                inst_parse_esp_marker(marker_text, marker) == 0
                    ? 1
                    : 2;
            free(marker_text);
        }
        inst_release_vfat_ro(root, owned);
        inst_format_root_list(names, n, detail, cap);
        return 0;
    }
    /* Image file (host tests): list the root first. If mdir
     * cannot read the filesystem at all that is a read failure,
     * not missing files; only once the listing succeeds does a
     * failed per-file mdir mean the file is genuinely absent. */
    char esp[512];
    inst_esp_arg(d, p, esp, sizeof(esp));
    char *argv[] = {"mdir", "-b", "-i", esp, "::/", NULL};
    char *out = NULL;
    int rc = inst_run_capture_all(argv, &out);
    if (rc != 0) {
        char flat[512];
        inst_flatten(flat, sizeof(flat), out);
        snprintf(detail, cap, "mdir -b -i %s ::/ failed rc=%d%s%s",
                 esp, rc, flat[0] ? ": " : "", flat);
        free(out);
        return -1;
    }
    char *save = NULL;
    char *line = strtok_r(out, "\n", &save);
    while (line && n < 64) {
        inst_trim(line);
        const char *name = line;
        if (name[0] == ':' && name[1] == ':')
            name += 2;
        if (name[0] == '/')
            name++;
        if (name[0]) {
            snprintf(names[n], sizeof(names[0]), "%.240s", name);
            n++;
        }
        line = strtok_r(NULL, "\n", &save);
    }
    free(out);
    *has_k = inst_fat_has(d, p, "::/vmlinuz");
    *has_i = inst_fat_has(d, p, "::/initramfs.cpio.gz");
    char guest[64];
    snprintf(guest, sizeof(guest), "::/%s", INST_ESP_VERSION_FILE);
    char *marker_text = inst_fat_read(d, p, guest);
    if (marker_text) {
        *marker_state =
            inst_parse_esp_marker(marker_text, marker) == 0 ? 1 : 2;
        free(marker_text);
    }
    inst_format_root_list(names, n, detail, cap);
    return 0;
}

/* Copy /vmlinuz + /initramfs.cpio.gz + the version marker off a
 * candidate ESP into a fresh temp dir. An existing mount is
 * reused read-only and never unmounted (ESP-busy); a real disk
 * with no existing mount is mounted vfat read-only (mtools
 * cannot open NVMe partition devices — see inst_mount_vfat);
 * an image file with no existing mount uses mcopy out of the
 * partition slice (host tests). */
static int inst_live_copy_pair(const inst_disk *d, const inst_part *p,
                               char *tmpdir, size_t cap)
{
    char td[256];
    snprintf(td, sizeof(td), "/tmp/sevyn-live-kern-%d", (int)getpid());
    if (mkdir(td, 0755) != 0 && errno != EEXIST)
        return -1;
    char k2[PATH_MAX], i2[PATH_MAX], m2[PATH_MAX];
    snprintf(k2, sizeof(k2), "%s/vmlinuz", td);
    snprintf(i2, sizeof(i2), "%s/initramfs.cpio.gz", td);
    snprintf(m2, sizeof(m2), "%s/%s", td, INST_ESP_VERSION_FILE);
    int ok = 0;
    char dev[512];
    inst_part_path(d->disk, p->num, dev, sizeof(dev));
    char root[1024];
    int owned = 0;
    int have_root =
        inst_existing_mount_for(dev, root, sizeof(root)) == 0;
    if (have_root)
        fprintf(stderr,
                "live-esp: %s already mounted at %s; copying the "
                "pair from the existing mount read-only (not "
                "unmounting it)\n",
                dev, root);
    if (!have_root && !d->is_file) {
        char mnt[256];
        snprintf(mnt, sizeof(mnt), "/tmp/sevyn-live-esp-%d",
                 (int)getpid());
        char err[768];
        if (inst_acquire_vfat_ro(dev, mnt, root, sizeof(root),
                                 &owned, err, sizeof(err)) != 0) {
            fprintf(stderr,
                    "live-esp: ESP mount failed copying the kernel "
                    "+ initramfs from %s (not missing files): %s\n",
                    dev, err);
        } else {
            have_root = 1;
        }
    }
    if (have_root) {
        char k[PATH_MAX], i[PATH_MAX], m[PATH_MAX];
        snprintf(k, sizeof(k), "%s/vmlinuz", root);
        snprintf(i, sizeof(i), "%s/initramfs.cpio.gz", root);
        snprintf(m, sizeof(m), "%s/%s", root, INST_ESP_VERSION_FILE);
        ok = copy_file_contents(k, k2, 0644) == 0 &&
             copy_file_contents(i, i2, 0644) == 0 &&
             copy_file_contents(m, m2, 0644) == 0;
        inst_release_vfat_ro(root, owned);
    } else if (d->is_file) {
        char esp[512];
        inst_esp_arg(d, p, esp, sizeof(esp));
        char guest[64];
        snprintf(guest, sizeof(guest), "::/%s", INST_ESP_VERSION_FILE);
        char *cp1[] = {"mcopy", "-i", esp, "-o", "::/vmlinuz", k2, NULL};
        char *cp2[] = {"mcopy", "-i", esp, "-o",
                       "::/initramfs.cpio.gz", i2, NULL};
        char *cp3[] = {"mcopy", "-i", esp, "-o", guest, m2, NULL};
        ok = inst_run_quiet(cp1) == 0 && inst_run_quiet(cp2) == 0 &&
             inst_run_quiet(cp3) == 0;
    }
    if (!ok || !inst_is_file(k2) || !inst_is_file(i2) ||
        !inst_is_file(m2))
        return -1;
    snprintf(tmpdir, cap, "%s", td);
    return 0;
}

/* One verified-source scan. Only the boot disk's ESP may supply
 * the pair; every other disk is logged as rejected (never
 * silently used), so a duplicate-label internal ESP can no
 * longer win by score. Host tests list candidate image files
 * via SEVYN_INSTALL_LIVE_ESP_DISKS and name the boot disk via
 * the boot-mode marker / mounts hooks, exactly as in-guest. */
static int inst_live_scan_once(const char *exclude_disk,
                               inst_live_source *src)
{
    char boot[256] = "";
    if (inst_boot_disk(boot, sizeof(boot)) != 0 || !boot[0]) {
        fprintf(stderr,
                "live-esp scan: boot disk unknown (no boot-mode "
                "marker, /data is not on a disk) — refusing to "
                "guess an install source\n");
        return -1;
    }
    if (exclude_disk && inst_same_disk(boot, exclude_disk)) {
        fprintf(stderr,
                "live-esp scan: boot disk %s is the install "
                "target — refusing\n",
                boot);
        return -1;
    }
    const char *running = inst_version();
    if (!running[0] || strcmp(running, "unknown") == 0) {
        fprintf(stderr,
                "live-esp scan: running system version is "
                "unknown — refusing an unverifiable install "
                "source\n");
        return -1;
    }
    /* Disk list for the rejection log: the test override, else
     * every whole disk in /sys/block. Sorted, deterministic. */
    char disks[64][256];
    int ndisks = 0;
    const char *override = getenv("SEVYN_INSTALL_LIVE_ESP_DISKS");
    if (override && override[0]) {
        char buf[4096];
        snprintf(buf, sizeof(buf), "%s", override);
        char *save = NULL;
        char *tok = strtok_r(buf, ":", &save);
        while (tok && ndisks < 64) {
            snprintf(disks[ndisks], sizeof(disks[0]), "%s", tok);
            ndisks++;
            tok = strtok_r(NULL, ":", &save);
        }
    } else {
        DIR *dir = opendir("/sys/block");
        if (dir) {
            struct dirent *e;
            while ((e = readdir(dir)) != NULL && ndisks < 64) {
                const char *n = e->d_name;
                if (strncmp(n, "sd", 2) != 0 &&
                    strncmp(n, "nvme", 4) != 0 &&
                    strncmp(n, "vd", 2) != 0 &&
                    strncmp(n, "mmcblk", 6) != 0 &&
                    strncmp(n, "xvd", 3) != 0 &&
                    strncmp(n, "hd", 2) != 0)
                    continue;
                snprintf(disks[ndisks], sizeof(disks[0]), "/dev/%.240s", n);
                ndisks++;
            }
            closedir(dir);
        }
        for (int a = 0; a < ndisks; a++)
            for (int b = a + 1; b < ndisks; b++)
                if (strcmp(disks[a], disks[b]) > 0) {
                    char swap[256];
                    snprintf(swap, sizeof(swap), "%s", disks[a]);
                    snprintf(disks[a], sizeof(disks[0]), "%s", disks[b]);
                    snprintf(disks[b], sizeof(disks[0]), "%s", swap);
                }
    }
    /* The boot disk must be scanned even if enumeration has not
     * listed it yet (slow USB): add it when missing. */
    int boot_listed = 0;
    for (int i = 0; i < ndisks; i++)
        if (inst_same_disk(disks[i], boot))
            boot_listed = 1;
    if (!boot_listed && ndisks < 64)
        snprintf(disks[ndisks++], sizeof(disks[0]), "%s", boot);

    inst_disk best_disk;
    int best_part = -1;
    int verified = 0;
    inst_esp_marker best_marker;
    memset(&best_disk, 0, sizeof(best_disk));
    memset(&best_marker, 0, sizeof(best_marker));
    for (int di = 0; di < ndisks; di++) {
        const char *disk = disks[di];
        int is_boot = inst_same_disk(disk, boot);
        if (exclude_disk && inst_same_disk(disk, exclude_disk)) {
            fprintf(stderr,
                    "live-esp scan: %s skipped (install target)\n",
                    disk);
            continue;
        }
        if (!is_boot) {
            fprintf(stderr,
                    "live-esp scan: %s rejected: not the boot "
                    "disk (%s) — only the boot disk may supply "
                    "the install source\n",
                    disk, boot);
            continue;
        }
        inst_disk d;
        if (inst_probe_disk(disk, &d) != 0) {
            fprintf(stderr,
                    "live-esp scan: %s unreadable (no GPT/size)\n",
                    disk);
            continue;
        }
        int rem_override =
            inst_env_list_has("SEVYN_INSTALL_REMOVABLE_DISKS", disk);
        if (rem_override >= 0)
            d.removable = rem_override;
        int considered = 0;
        for (int pi = 0; pi < d.nparts; pi++) {
            const inst_part *p = &d.parts[pi];
            int labelled = strcmp(p->label, "SEVYNESP") == 0;
            if (!labelled &&
                !(p->is_esp && strcmp(p->fs, "vfat") == 0))
                continue;
            considered++;
            char dev[256];
            if (d.is_file)
                snprintf(dev, sizeof(dev), "%.240s partition %d", disk,
                         p->num);
            else
                inst_part_path(disk, p->num, dev, sizeof(dev));
            int has_k = 0, has_i = 0;
            inst_esp_marker marker;
            int marker_state = 0;
            char detail[2048];
            if (inst_live_esp_probe(&d, p, &has_k, &has_i, &marker,
                                    &marker_state, detail,
                                    sizeof(detail)) != 0) {
                fprintf(stderr,
                        "live-esp scan: %s label=%s boot-disk=yes "
                        "rejected: ESP mount/read failed (not "
                        "missing files): %s; ESP root contents "
                        "unavailable\n",
                        dev, p->label[0] ? p->label : "(none)",
                        detail);
                continue;
            }
            if (!has_k || !has_i) {
                char missing[64];
                snprintf(missing, sizeof(missing), "%s%s%s",
                         has_k ? "" : "/vmlinuz",
                         (!has_k && !has_i) ? " " : "",
                         has_i ? "" : "/initramfs.cpio.gz");
                fprintf(stderr,
                        "live-esp scan: %s label=%s boot-disk=yes "
                        "rejected: %s missing at ESP root; ESP "
                        "root contents: %s\n",
                        dev, p->label[0] ? p->label : "(none)",
                        missing, detail);
                continue;
            }
            if (marker_state == 0) {
                fprintf(stderr,
                        "live-esp scan: %s label=%s boot-disk=yes "
                        "rejected: no %s version marker — cannot "
                        "verify this pair is %s; reflash the "
                        "stick with a current image or apply an "
                        "update so the ESP sync writes the "
                        "marker; ESP root contents: %s\n",
                        dev, p->label[0] ? p->label : "(none)",
                        INST_ESP_VERSION_FILE, running, detail);
                continue;
            }
            if (marker_state != 1) {
                fprintf(stderr,
                        "live-esp scan: %s label=%s boot-disk=yes "
                        "rejected: %s version marker is invalid "
                        "(expected version + sha256 lines) — "
                        "refusing an unverified pair; ESP root "
                        "contents: %s\n",
                        dev, p->label[0] ? p->label : "(none)",
                        INST_ESP_VERSION_FILE, detail);
                continue;
            }
            if (strcmp(marker.version, running) != 0) {
                fprintf(stderr,
                        "live-esp scan: %s label=%s boot-disk=yes "
                        "rejected: version marker %s does not "
                        "match the running system %s — refusing "
                        "to install a different version than the "
                        "one booted\n",
                        dev, p->label[0] ? p->label : "(none)",
                        marker.version, running);
                continue;
            }
            /* Verified candidate. Exactly one may exist on the
             * boot disk: two verified ESPs is ambiguity, not a
             * choice to make by score. */
            (void)labelled;
            verified++;
            fprintf(stderr,
                    "live-esp scan: %s label=%s boot-disk=yes "
                    "verified version %s\n",
                    dev, p->label[0] ? p->label : "(none)",
                    marker.version);
            if (verified == 1) {
                best_disk = d;
                best_part = pi;
                best_marker = marker;
            }
        }
        if (!considered)
            fprintf(stderr,
                    "live-esp scan: %s boot-disk=yes rejected: no "
                    "SEVYNESP-labelled or vfat ESP partition\n",
                    disk);
    }
    if (verified > 1) {
        fprintf(stderr,
                "live-esp scan: %d verified ESPs on the boot "
                "disk %s — refusing to guess which pair booted\n",
                verified, boot);
        return -1;
    }
    if (best_part < 0)
        return -1;
    const inst_part *p = &best_disk.parts[best_part];
    char dev[256];
    if (best_disk.is_file)
        snprintf(dev, sizeof(dev), "%.240s partition %d",
                 best_disk.disk, p->num);
    else
        inst_part_path(best_disk.disk, p->num, dev, sizeof(dev));
    if (inst_live_copy_pair(&best_disk, p, src->dir,
                            sizeof(src->dir)) != 0) {
        fprintf(stderr,
                "live-esp scan: %s chosen but copying the kernel "
                "+ initramfs out failed\n",
                dev);
        return -1;
    }
    /* Re-read the copied marker and hash the copied pair: what
     * we stamp is what we actually copied, byte for byte, not
     * what the scan hoped was there. */
    char mpath[PATH_MAX];
    snprintf(mpath, sizeof(mpath), "%s/%s", src->dir,
             INST_ESP_VERSION_FILE);
    char *copied_text = read_file_cap(mpath, 1023);
    inst_esp_marker copied;
    int copied_ok = copied_text &&
                    inst_parse_esp_marker(copied_text, &copied) == 0;
    free(copied_text);
    if (!copied_ok || strcmp(copied.version, running) != 0 ||
        strcmp(copied.kern_sha256, best_marker.kern_sha256) != 0 ||
        strcmp(copied.initrd_sha256, best_marker.initrd_sha256) != 0) {
        fprintf(stderr,
                "live-esp scan: copied marker does not match "
                "the verified marker / running system %s — "
                "refusing\n",
                running);
        return -1;
    }
    if (inst_verify_pair_hashes(src->dir, &copied) != 0) {
        fprintf(stderr,
                "live-esp scan: copied pair hash mismatch "
                "against %s — the ESP pair is stale, truncated, "
                "or corrupt; refusing\n",
                INST_ESP_VERSION_FILE);
        return -1;
    }
    snprintf(src->version, sizeof(src->version), "%s", copied.version);
    snprintf(src->kern_sha256, sizeof(src->kern_sha256), "%s",
             copied.kern_sha256);
    snprintf(src->initrd_sha256, sizeof(src->initrd_sha256), "%s",
             copied.initrd_sha256);
    if (best_disk.is_file)
        snprintf(src->source, sizeof(src->source), "%s",
                 best_disk.disk);
    else
        snprintf(src->source, sizeof(src->source), "%s", dev);
    snprintf(src->source_label, sizeof(src->source_label), "%s",
             p->label[0] ? p->label : "-");
    printf("live-esp: using %s (label %s, removable %s, "
           "version %s)\n",
           dev, p->label[0] ? p->label : "(none)",
           best_disk.removable ? "yes" : "no", src->version);
    return 0;
}

static int inst_live_kernel(inst_live_source *src,
                            const char *exclude_disk)
{
    memset(src, 0, sizeof(*src));
    const char *dir = inst_live_esp_dir();
    if (dir[0]) {
        char k[PATH_MAX], i[PATH_MAX], m[PATH_MAX];
        snprintf(k, sizeof(k), "%s/vmlinuz", dir);
        snprintf(i, sizeof(i), "%s/initramfs.cpio.gz", dir);
        snprintf(m, sizeof(m), "%s/%s", dir, INST_ESP_VERSION_FILE);
        if (!inst_is_file(k) || !inst_is_file(i)) {
            fprintf(stderr,
                    "live-esp: %s lacks /vmlinuz or "
                    "/initramfs.cpio.gz — refusing\n",
                    dir);
            return -1;
        }
        if (!inst_version()[0] ||
            strcmp(inst_version(), "unknown") == 0) {
            fprintf(stderr,
                    "live-esp: running system version is "
                    "unknown — refusing an unverifiable "
                    "install source\n");
            return -1;
        }
        char *marker_text = read_file_cap(m, 1023);
        inst_esp_marker marker;
        if (!marker_text ||
            inst_parse_esp_marker(marker_text, &marker) != 0) {
            fprintf(stderr,
                    "live-esp: %s has no valid %s version "
                    "marker — refusing an unverified install "
                    "source\n",
                    dir, INST_ESP_VERSION_FILE);
            free(marker_text);
            return -1;
        }
        free(marker_text);
        if (strcmp(marker.version, inst_version()) != 0) {
            fprintf(stderr,
                    "live-esp: %s version marker %s does not "
                    "match the running system %s — refusing\n",
                    dir, marker.version, inst_version());
            return -1;
        }
        if (inst_verify_pair_hashes(dir, &marker) != 0) {
            fprintf(stderr,
                    "live-esp: %s pair hash mismatch against "
                    "%s — refusing a stale or corrupt pair\n",
                    dir, INST_ESP_VERSION_FILE);
            return -1;
        }
        snprintf(src->dir, sizeof(src->dir), "%s", dir);
        snprintf(src->version, sizeof(src->version), "%s",
                 marker.version);
        snprintf(src->kern_sha256, sizeof(src->kern_sha256), "%s",
                 marker.kern_sha256);
        snprintf(src->initrd_sha256, sizeof(src->initrd_sha256),
                 "%s", marker.initrd_sha256);
        snprintf(src->source, sizeof(src->source), "%s", dir);
        snprintf(src->source_label, sizeof(src->source_label), "-");
        printf("live-esp: using %s (version %s)\n", dir,
               src->version);
        return 0;
    }
    /* Slow USB enumeration can leave the stick absent from
     * /sys/block for a moment; rescan a few times before giving
     * up (tests set SEVYN_INSTALL_LIVE_ESP_RETRIES=1). */
    int retries = 3;
    const char *r = getenv("SEVYN_INSTALL_LIVE_ESP_RETRIES");
    if (r && r[0]) {
        retries = atoi(r);
        if (retries < 1)
            retries = 1;
        if (retries > 10)
            retries = 10;
    }
    for (int attempt = 0; attempt < retries; attempt++) {
        if (attempt > 0) {
            struct timespec nap = {1, 0};
            nanosleep(&nap, NULL);
            fprintf(stderr, "live-esp scan: retry %d/%d\n",
                    attempt + 1, retries);
        }
        if (inst_live_scan_once(exclude_disk, src) == 0)
            return 0;
    }
    return -1;
}

/* Installer v2: the boot menu carries a chainload entry for every
 * OS detected on the disk — Windows via its Boot Manager, Linux
 * via its distro GRUB. macOS has no chainloadable EFI binary the
 * installer can name, so it is noted as a firmware-boot-menu
 * entry instead of a menuentry that would not boot. */
static int inst_write_grub_cfg(const char *path, const char *data_partuuid,
                               const char *win_esp_uuid,
                               const char *linux_esp_uuid,
                               const char *linux_boot,
                               const char *linux_label, int has_macos,
                               int portable)
{
    FILE *f = fopen(path, "w");
    if (!f)
        return -1;
    if (portable) {
        /* A portable stick gets the same menu as the stick image
         * (make-disk-image.py build_grub_cfg): Try (default,
         * clean/live), Install (live + Installer auto-open),
         * Portable (persistent, pinned to this stick's data).
         * The live entries carry the pin as identity only. No
         * chainload entries: a portable stick boots SevynOS, the
         * host disk's own menu handles its OSes. */
        fprintf(f,
                "# SevynOS boot menu (GRUB, loaded by shim under Secure Boot).\n"
                "# Written by the SevynOS installer (portable).\n"
                "# Try = clean live session (nothing is saved). Install = live\n"
                "# session with the Installer opened. Portable = this stick's\n"
                "# own saved data, pinned by PARTUUID.\n"
                "set timeout=10\n"
                "set default=0\n"
                "menuentry \"Try SevynOS\" {\n"
                "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A "
                "sevyn.live=1 sevyn.onboarding=0 sevyn.data=PARTUUID=%s\n"
                "    initrd /initramfs.cpio.gz\n"
                "}\n"
                "menuentry \"Install SevynOS\" {\n"
                "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A "
                "sevyn.live=1 sevyn.install=1 sevyn.onboarding=0 "
                "sevyn.data=PARTUUID=%s\n"
                "    initrd /initramfs.cpio.gz\n"
                "}\n"
                "menuentry \"SevynOS (Portable)\" {\n"
                "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A "
                "sevyn.data=PARTUUID=%s\n"
                "    initrd /initramfs.cpio.gz\n"
                "}\n",
                data_partuuid, data_partuuid, data_partuuid);
        fclose(f);
        return 0;
    }
    fprintf(f,
            "# SevynOS boot menu (GRUB, loaded by shim under Secure Boot).\n"
            "# Written by the SevynOS installer.\n"
            "set timeout=5\n"
            "set default=0\n"
            "menuentry \"SevynOS\" {\n"
            "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=A "
            "sevyn.data=PARTUUID=%s\n"
            "    initrd /initramfs.cpio.gz\n"
            "}\n",
            data_partuuid);
    if (win_esp_uuid && win_esp_uuid[0])
        fprintf(f,
                "menuentry \"Windows 11\" {\n"
                "    search --fs-uuid %s --set=root\n"
                "    chainloader /EFI/Microsoft/Boot/bootmgfw.efi\n"
                "}\n",
                win_esp_uuid);
    if (linux_esp_uuid && linux_esp_uuid[0] && linux_boot &&
        linux_boot[0])
        fprintf(f,
                "menuentry \"%s\" {\n"
                "    search --fs-uuid %s --set=root\n"
                "    chainloader %s\n"
                "}\n",
                linux_label && linux_label[0] ? linux_label : "Linux",
                linux_esp_uuid, linux_boot);
    if (has_macos)
        fprintf(f,
                "# macOS was detected on this disk — boot it from "
                "your firmware boot menu.\n");
    fclose(f);
    return 0;
}

/* Write the A/B slot layout into a fresh ext4 data partition
 * (mirrors make-data-disk.py): /slots/A with the live kernel +
 * initramfs, empty /slots/B, /slot-state.json. */
static int inst_write_slots(inst_part_io *io, const char *kern_dir,
                            const char *version)
{
    char cmds[PATH_MAX];
    snprintf(cmds, sizeof(cmds), "/tmp/sevyn-inst-debugfs-%d",
             (int)getpid());
    char state[PATH_MAX];
    snprintf(state, sizeof(state), "/tmp/sevyn-inst-state-%d",
             (int)getpid());
    FILE *f = fopen(state, "w");
    if (!f)
        return -1;
    fprintf(f,
            "{\n  \"active\": \"A\",\n  \"good\": \"A\",\n  \"attempts\": 0,\n"
            "  \"version\": \"%s\"\n}\n",
            version);
    fclose(f);
    f = fopen(cmds, "w");
    if (!f) {
        unlink(state);
        return -1;
    }
    fprintf(f,
            "mkdir /slots\n"
            "mkdir /slots/A\n"
            "mkdir /slots/B\n"
            "write %s/vmlinuz /slots/A/vmlinuz\n"
            "write %s/initramfs.cpio.gz /slots/A/initramfs.cpio.gz\n"
            "write %s /slot-state.json\n",
            kern_dir, kern_dir, state);
    fclose(f);
    char *argv[] = {"debugfs", "-w", "-f", cmds,
                    (char *)inst_io_target(io), NULL};
    char *out = NULL;
    int rc = run_capture(argv, &out);
    free(out);
    unlink(cmds);
    unlink(state);
    return rc == 0 ? 0 : -1;
}

/* Collect *.mod / *.lst / moddep.lst basenames from the install
 * files dir (the GRUB modules staged by the image build). */
static int inst_grub_mods(char ***out_names, int *out_n)
{
    const char *dir = inst_files_dir();
    DIR *d = opendir(dir);
    if (!d)
        return -1;
    char **names = NULL;
    int n = 0, cap = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        size_t len = strlen(e->d_name);
        int is_mod = (len > 4 && strcmp(e->d_name + len - 4, ".mod") == 0) ||
                     (len > 4 && strcmp(e->d_name + len - 4, ".lst") == 0) ||
                     strcmp(e->d_name, "moddep.lst") == 0;
        if (!is_mod)
            continue;
        if (n >= cap) {
            cap = cap ? cap * 2 : 32;
            char **nn = realloc(names, sizeof(char *) * (size_t)cap);
            if (!nn) {
                closedir(d);
                return -1;
            }
            names = nn;
        }
        names[n] = malloc(strlen(dir) + len + 2);
        if (!names[n]) {
            closedir(d);
            return -1;
        }
        sprintf(names[n], "%s/%s", dir, e->d_name);
        n++;
    }
    closedir(d);
    *out_names = names;
    *out_n = n;
    return 0;
}

static int inst_require_file(const char *dir, const char *name)
{
    char p[PATH_MAX];
    snprintf(p, sizeof(p), "%s/%s", dir, name);
    return inst_is_file(p) ? 0 : -1;
}

/* --- UEFI boot entry registration (I1/I2) ---
 * The old code created the entry, then promoted the FIRST
 * SevynOS-labelled entry in `efibootmgr -v` — on a reinstall
 * that is the pre-existing (stale) entry, so the new ESP was
 * never actually first and the install still claimed ok.
 * Now: snapshot the Boot#### set before --create, diff after to
 * identify exactly the new entry, put that one first in
 * BootOrder preserving the rest, and propagate every failure:
 * a non-portable install whose boot entry could not be
 * registered is NOT a successful install (the caller still
 * verifies the ESP, fallback BOOTX64.EFI included, then exits
 * nonzero without claiming ok). The fallback copy itself is
 * unconditional in the ESP staging above and verified below —
 * it is the portable/manual-boot path, not a silent substitute
 * for a failed registration.
 *
 * Test hooks (unset in the image): SEVYN_EFIBOOTMGR points at a
 * stub efibootmgr, SEVYN_EFIVARS_DIR at a fake efivars dir, and
 * SEVYN_INSTALL_FORCE_BOOT_ENTRY=1 runs registration even for
 * an image-file target so host tests can drive the stub. */

#define INST_MAX_BOOT_ENTRIES 128

/* Parse one efibootmgr listing: collect the Boot#### entry ids
 * (normalized uppercase hex, 4 chars) and, when order_out is
 * given, the BootOrder value. Robust to the format variants:
 * "Boot0001* SevynOS\tHD(...)", inactive "Boot0002  Windows",
 * "BootCurrent: 0001" / "Timeout: 1 seconds" (not entries),
 * "BootOrder: 0001,0000" with optional spaces, CRLF endings,
 * and a missing BootOrder line (order_out stays empty). */
static int inst_parse_efibootmgr(const char *text,
                                 char ids[][8], int max_ids,
                                 char *order_out, size_t order_cap)
{
    if (order_out && order_cap)
        order_out[0] = '\0';
    int n = 0;
    const char *p = text;
    while (*p) {
        const char *eol = strchr(p, '\n');
        size_t len = eol ? (size_t)(eol - p) : strlen(p);
        while (len > 0 && (p[len - 1] == '\r' || p[len - 1] == ' ' ||
                           p[len - 1] == '\t'))
            len--;
        if (len >= 8 && strncmp(p, "Boot", 4) == 0 &&
            isxdigit((unsigned char)p[4]) &&
            isxdigit((unsigned char)p[5]) &&
            isxdigit((unsigned char)p[6]) &&
            isxdigit((unsigned char)p[7]) &&
            (len == 8 || p[8] == '*' || p[8] == ' ' ||
             p[8] == '\t')) {
            if (n < max_ids) {
                for (int i = 0; i < 4; i++)
                    ids[n][i] =
                        (char)toupper((unsigned char)p[4 + i]);
                ids[n][4] = '\0';
                n++;
            }
        } else if (order_out && order_cap &&
                   len > 10 && strncmp(p, "BootOrder:", 10) == 0) {
            const char *v = p + 10;
            size_t vlen = len - 10;
            while (vlen > 0 && (*v == ' ' || *v == '\t')) {
                v++;
                vlen--;
            }
            /* Keep only hex digits and commas (drop spaces). */
            size_t o = 0;
            for (size_t i = 0; i < vlen && o + 1 < order_cap; i++)
                if (isxdigit((unsigned char)v[i]) || v[i] == ',')
                    order_out[o++] =
                        (char)toupper((unsigned char)v[i]);
            order_out[o] = '\0';
        }
        if (!eol)
            break;
        p = eol + 1;
    }
    return n;
}

static int inst_boot_id_in(char ids[][8], int n, const char *id)
{
    for (int i = 0; i < n; i++)
        if (strcmp(ids[i], id) == 0)
            return 1;
    return 0;
}

/* Run efibootmgr with the given args (NULL-terminated, without
 * argv[0]); returns its exit code, stdout in *out. */
static int inst_efibootmgr(char **args, char **out)
{
    char *argv[16];
    argv[0] = (char *)env_or("SEVYN_EFIBOOTMGR", "efibootmgr");
    int n = 1;
    for (int i = 0; args[i] && n < 15; i++)
        argv[n++] = args[i];
    argv[n] = NULL;
    return run_capture(argv, out);
}

/* Register the UEFI boot entry and put it first in BootOrder.
 * Returns 0 on success (including the image-file no-op), -1 on
 * any failure with the reason printed to stderr. */
static int inst_register_boot_entry(const inst_disk *d, int esp_num)
{
    const char *force = getenv("SEVYN_INSTALL_FORCE_BOOT_ENTRY");
    if (d->is_file && !(force && strcmp(force, "1") == 0))
        return 0; /* image files have no firmware to register with */
    struct stat st;
    const char *efivars =
        env_or("SEVYN_EFIVARS_DIR", "/sys/firmware/efi/efivars");
    if (stat(efivars, &st) != 0 || !S_ISDIR(st.st_mode)) {
        fprintf(stderr,
                "error: no UEFI variables at %s — this session "
                "was not booted via UEFI (or efivarfs is not "
                "mounted), so no SevynOS boot entry can be "
                "registered; the fallback BOOTX64.EFI is on the "
                "new ESP for a manual firmware boot\n",
                efivars);
        return -1;
    }
    /* Snapshot the existing entries BEFORE --create (I1). */
    char before_ids[INST_MAX_BOOT_ENTRIES][8];
    char *out = NULL;
    char *list_args[] = {NULL};
    int rc = inst_efibootmgr(list_args, &out);
    if (rc != 0 || !out) {
        fprintf(stderr,
                "error: efibootmgr failed (exit %d%s) — boot "
                "entry not registered\n",
                rc, rc == 127 ? ", not found" : "");
        free(out);
        return -1;
    }
    int n_before = inst_parse_efibootmgr(out, before_ids,
                                         INST_MAX_BOOT_ENTRIES,
                                         NULL, 0);
    free(out);
    out = NULL;
    char partnum[16];
    snprintf(partnum, sizeof(partnum), "%d", esp_num);
    char *create_args[] = {"--create", "--disk", (char *)d->disk,
                           "--part", partnum, "--label", "SevynOS",
                           "--loader", "/EFI/ubuntu/shimx64.efi",
                           NULL};
    rc = inst_efibootmgr(create_args, &out);
    free(out);
    out = NULL;
    if (rc != 0) {
        fprintf(stderr,
                "error: efibootmgr --create failed (exit %d%s) — "
                "boot entry not registered; the fallback "
                "BOOTX64.EFI is on the new ESP for a manual "
                "firmware boot\n",
                rc, rc == 127 ? ", not found" : "");
        return -1;
    }
    /* Diff: exactly the entries that were not in the snapshot.
     * A pre-existing SevynOS entry is in the snapshot and can
     * never be picked here. */
    rc = inst_efibootmgr(list_args, &out);
    if (rc != 0 || !out) {
        fprintf(stderr,
                "error: efibootmgr failed after --create (exit "
                "%d) — cannot confirm the new boot entry\n",
                rc);
        free(out);
        return -1;
    }
    char after_ids[INST_MAX_BOOT_ENTRIES][8];
    char order[1024] = "";
    int n_after = inst_parse_efibootmgr(out, after_ids,
                                        INST_MAX_BOOT_ENTRIES,
                                        order, sizeof(order));
    free(out);
    char newnum[8] = "";
    int n_new = 0;
    for (int i = 0; i < n_after; i++) {
        if (!inst_boot_id_in(before_ids, n_before, after_ids[i])) {
            snprintf(newnum, sizeof(newnum), "%s", after_ids[i]);
            n_new++;
        }
    }
    if (n_new != 1) {
        fprintf(stderr,
                "error: efibootmgr --create did not produce "
                "exactly one new boot entry (%d new) — BootOrder "
                "left unchanged\n",
                n_new);
        return -1;
    }
    /* Put the new entry first, preserving the rest of BootOrder
     * (minus the new entry itself, wherever --create put it).
     * No BootOrder line at all: the new entry alone. */
    char rebuilt[1200];
    snprintf(rebuilt, sizeof(rebuilt), "%s", newnum);
    char *tok_save = NULL;
    char *tok = strtok_r(order, ",", &tok_save);
    while (tok) {
        if (strlen(tok) == 4 && strcmp(tok, newnum) != 0) {
            size_t used = strlen(rebuilt);
            snprintf(rebuilt + used, sizeof(rebuilt) - used,
                     ",%s", tok);
        }
        tok = strtok_r(NULL, ",", &tok_save);
    }
    char *order_args[] = {"-o", rebuilt, NULL};
    out = NULL;
    rc = inst_efibootmgr(order_args, &out);
    free(out);
    if (rc != 0) {
        fprintf(stderr,
                "error: efibootmgr -o %s failed (exit %d) — "
                "BootOrder unchanged, new SevynOS entry %s is "
                "registered but not first\n",
                rebuilt, rc, newnum);
        return -1;
    }
    printf("boot-entry: SevynOS (%s) first in BootOrder\n", newnum);
    return 0;
}

/* --- Wipe-any-format execution (2026-12-15) ---
 * Erasing a disk in any format fails in practice not at the
 * partition table — sgdisk --zap-all clears GPT and MBR alike —
 * but around it: partitions still mounted (or swap still
 * active) make the kernel refuse the new table, so the new
 * partition devices never appear and mkfs runs against a stale
 * node or fails; and old filesystem signatures (LUKS, APFS,
 * NTFS backup, RAID/LVM metadata) survive a table zap and can
 * be rediscovered. The helpers below unmount/deactivate the
 * target first, zero the signature regions, surface sgdisk's
 * own error text, and wait for the kernel to publish the new
 * partition devices at the planned sizes before any mkfs. */

static int inst_source_is_target(const inst_disk *d, const char *source)
{
    char resolved[PATH_MAX];
    const char *src = source;
    if (realpath(source, resolved) != NULL)
        src = resolved;
    if (inst_same_disk(src, d->disk))
        return 1;
    /* Partition-of-target: compare against the resolved disk
     * path too, so a target named via /dev/disk/by-id/... still
     * matches its /dev/sda1 partition mount source (I3). */
    char disk_resolved[PATH_MAX];
    const char *disk = d->disk;
    if (realpath(d->disk, disk_resolved) != NULL)
        disk = disk_resolved;
    size_t dl = strlen(disk);
    if (strncmp(src, disk, dl) != 0)
        return 0;
    const char *rest = src + dl;
    if (*rest == 'p')
        rest++;
    if (!*rest)
        return 0;
    for (const char *c = rest; *c; c++)
        if (!isdigit((unsigned char)*c))
            return 0;
    return 1;
}

/* Unmount every filesystem mounted from the target disk.
 * Refuses (before anything writes) when the target carries /
 * or /data, or when a mount cannot be released. */
static int inst_unmount_target(const inst_disk *d)
{
    if (d->is_file)
        return 0;
    const char *mounts =
        env_or("SEVYN_INSTALL_PROC_MOUNTS", "/proc/mounts");
    FILE *f = fopen(mounts, "r");
    if (!f)
        return 0;
    char points[32][512];
    char sources[32][256];
    int n = 0;
    char line[2048];
    while (fgets(line, sizeof(line), f)) {
        char source[256] = "", mount[512] = "";
        if (sscanf(line, "%255s %511s", source, mount) != 2)
            continue;
        if (!inst_source_is_target(d, source))
            continue;
        unescape_mount(mount);
        if (strcmp(mount, "/") == 0 || strcmp(mount, "/data") == 0) {
            fprintf(stderr,
                    "error: %s is mounted at %s — refusing to "
                    "install onto the running system disk\n",
                    source, mount);
            fclose(f);
            return -1;
        }
        if (n < 32) {
            snprintf(sources[n], sizeof(sources[n]), "%s", source);
            snprintf(points[n], sizeof(points[n]), "%s", mount);
            n++;
        }
    }
    fclose(f);
    for (int i = n - 1; i >= 0; i--) {
        char *argv[] = {"/bin/busybox", "umount", points[i], NULL};
        char *out = NULL;
        int rc = inst_run_capture_all(argv, &out);
        if (rc != 0) {
            char flat[512];
            inst_flatten(flat, sizeof(flat), out);
            fprintf(stderr,
                    "error: cannot unmount %s (%s) before "
                    "installing: %s — close anything using it "
                    "and retry\n",
                    sources[i], points[i], flat[0] ? flat : "busy");
            free(out);
            return -1;
        }
        free(out);
        printf("install: unmounted %s (%s)\n", sources[i], points[i]);
    }
    return 0;
}

/* Deactivate swap on the target disk; active swap pins the old
 * partition table exactly like a mount does. */
static int inst_swapoff_target(const inst_disk *d)
{
    if (d->is_file)
        return 0;
    const char *swaps = env_or("SEVYN_INSTALL_PROC_SWAPS", "/proc/swaps");
    FILE *f = fopen(swaps, "r");
    if (!f)
        return 0;
    char line[1024];
    int rc = 0;
    while (fgets(line, sizeof(line), f)) {
        char source[256] = "";
        if (sscanf(line, "%255s", source) != 1)
            continue;
        if (!inst_source_is_target(d, source))
            continue;
        char *argv[] = {"swapoff", source, NULL};
        char *out = NULL;
        if (inst_run_capture_all(argv, &out) != 0) {
            char flat[512];
            inst_flatten(flat, sizeof(flat), out);
            fprintf(stderr,
                    "error: cannot deactivate swap on %s before "
                    "installing: %s\n",
                    source, flat[0] ? flat : "swapoff failed");
            rc = -1;
        } else {
            printf("install: swap deactivated on %s\n", source);
        }
        free(out);
        if (rc != 0)
            break;
    }
    fclose(f);
    return rc;
}

static int inst_zero_range(int fd, unsigned long long offset,
                           unsigned long long len)
{
    static const char zeros[65536] = {0};
    while (len > 0) {
        size_t chunk = len > sizeof(zeros) ? sizeof(zeros)
                                           : (size_t)len;
        ssize_t n = pwrite(fd, zeros, chunk, (off_t)offset);
        if (n <= 0)
            return -1;
        offset += (unsigned long long)n;
        len -= (unsigned long long)n;
    }
    return 0;
}

/* Zero the regions where foreign signatures live before the
 * table is zapped: the disk head and tail (MBR/GPT + backup,
 * superfloppy filesystem primary/backup headers, APM) and the
 * head/tail of every destroyed partition (LUKS primary and
 * secondary headers, APFS container superblock, NTFS backup
 * boot sector, HFS+ alternate volume header, RAID/LVM/ZFS
 * labels). This is signature removal, not a secure erase —
 * the bulk of the old data is overwritten by the install or
 * left in now-unallocated space. */
static int inst_wipe_signatures(const inst_disk *d,
                                const inst_plan *plan)
{
    int fd = open(d->disk, O_RDWR);
    if (fd < 0) {
        fprintf(stderr, "error: cannot open %s for erase: %s\n",
                d->disk, strerror(errno));
        return -1;
    }
    unsigned long long disk_bytes =
        d->size_sectors *
        (unsigned long long)(d->sector_size ? d->sector_size
                                            : INST_SECTOR);
    unsigned long long head = 8ULL * 1024 * 1024;
    if (head > disk_bytes)
        head = disk_bytes;
    int ok = inst_zero_range(fd, 0, head) == 0;
    if (ok && disk_bytes > head)
        ok = inst_zero_range(fd, disk_bytes - head, head) == 0;
    for (int i = 0; ok && i < d->nparts; i++) {
        const inst_part *p = &d->parts[i];
        int destroyed = 0;
        for (int j = 0; j < plan->ndestroyed; j++)
            if (plan->destroyed[j] == p->num)
                destroyed = 1;
        if (!destroyed || p->end < p->start)
            continue;
        unsigned long long ss =
            (unsigned long long)(d->sector_size ? d->sector_size
                                                : INST_SECTOR);
        unsigned long long start = p->start * ss;
        unsigned long long bytes = (p->end - p->start + 1) * ss;
        if (start >= disk_bytes)
            continue;
        if (bytes > disk_bytes - start)
            bytes = disk_bytes - start;
        unsigned long long edge = 4ULL * 1024 * 1024;
        if (edge > bytes)
            edge = bytes;
        ok = inst_zero_range(fd, start, edge) == 0;
        if (ok && bytes > edge)
            ok = inst_zero_range(fd, start + bytes - edge, edge) == 0;
    }
    if (ok && fsync(fd) != 0)
        ok = 0;
    int saved = errno;
    close(fd);
    if (!ok) {
        fprintf(stderr,
                "error: clearing old signatures on %s failed: %s "
                "— nothing was re-partitioned\n",
                d->disk, strerror(saved));
        return -1;
    }
    printf("erase: cleared old %s signatures on %s\n",
           plan->format[0] ? plan->format : "disk", d->disk);
    return 0;
}

/* Run sgdisk, surfacing its own error text on failure instead
 * of a bare "failed" — on a foreign table sgdisk's message is
 * the diagnosis. */
static int inst_sgdisk_or_err(char **argv, const char *what)
{
    char *out = NULL;
    int rc = inst_run_capture_all(argv, &out);
    if (rc != 0) {
        char flat[1024];
        inst_flatten(flat, sizeof(flat), out);
        fprintf(stderr, "error: %s failed%s%s\n", what,
                flat[0] ? ": " : "", flat);
        free(out);
        return -1;
    }
    free(out);
    return 0;
}

/* After creating partitions on a real disk, wait for the kernel
 * to publish the new partition devices at the planned sizes.
 * When the kernel still holds the old table (a partition was
 * mounted/open), the device nodes are stale — formatting one
 * would write the wrong region — so time out with that exact
 * diagnosis before any mkfs runs. */
static int inst_wait_part_devices(const inst_disk *d,
                                  const inst_plan *plan)
{
    if (d->is_file)
        return 0;
    struct {
        int num;
        unsigned long long sectors;
    } want[2] = {{plan->esp_num, plan->esp_end - plan->esp_start + 1},
                 {plan->data_num,
                  plan->data_end - plan->data_start + 1}};
    for (int attempt = 0; attempt < 50; attempt++) {
        int ready = 1;
        for (int i = 0; i < 2; i++) {
            char dev[256];
            inst_part_path(d->disk, want[i].num, dev, sizeof(dev));
            const char *partbase = strrchr(dev, '/');
            partbase = partbase ? partbase + 1 : dev;
            char path[512];
            snprintf(path, sizeof(path), "/sys/block/%s/%s/size",
                     d->devname, partbase);
            char size[32];
            struct stat st;
            unsigned long long expect512 =
                want[i].sectors *
                (unsigned long long)(d->sector_size
                                         ? d->sector_size
                                         : INST_SECTOR) /
                INST_SECTOR;
            if (stat(dev, &st) != 0 ||
                inst_read_sysfs(path, size, sizeof(size)) != 0 ||
                strtoull(size, NULL, 10) != expect512)
                ready = 0;
        }
        if (ready)
            return 0;
        usleep(100000);
    }
    fprintf(stderr,
            "error: the kernel is still using the old partition "
            "table on %s (a partition is mounted or in use) — "
            "the new partitions were written but their devices "
            "did not appear; unmount everything on the disk, "
            "reboot, and run the installer again\n",
            d->disk);
    return -1;
}

/* Zero a new partition's head/tail on a real disk before mkfs,
 * so a foreign signature that sat inside the new partition's
 * range (not at an old partition boundary) cannot outlive the
 * format. Image files stage through a temp file that is dd'd
 * over the whole partition, so they need no help. */
static int inst_io_zero_edges(inst_part_io *io)
{
    if (io->is_file)
        return 0;
    int fd = open(io->dev, O_RDWR);
    if (fd < 0)
        return -1;
    unsigned long long edge = 4ULL * 1024 * 1024;
    if (edge > io->size)
        edge = io->size;
    int ok = inst_zero_range(fd, 0, edge) == 0;
    if (ok && io->size > edge)
        ok = inst_zero_range(fd, io->size - edge, edge) == 0;
    if (ok && fsync(fd) != 0)
        ok = 0;
    close(fd);
    return ok ? 0 : -1;
}

static int cmd_install_install(const char *disk_arg, const char *target,
                               int yes)
{
    if (!disk_arg) {
        fprintf(stderr, "error: install needs --disk <disk>\n");
        return 1;
    }
    if (!yes) {
        fprintf(stderr,
                "error: refusing to install without --yes — run "
                "`sevyn install plan --disk %s` first, review it, "
                "then re-run with --yes\n",
                disk_arg);
        return 1;
    }
    inst_disk d;
    if (inst_probe_disk(disk_arg, &d) != 0) {
        fprintf(stderr, "error: cannot read disk %s\n", disk_arg);
        return 1;
    }
    char boot[256] = "";
    if (inst_boot_disk(boot, sizeof(boot)) == 0 &&
        inst_same_disk(boot, disk_arg))
        d.is_boot_disk = 1;
    inst_plan plan;
    char err[1024];
    if (inst_compute_plan(&d, target, &plan, err, sizeof(err)) != 0) {
        fprintf(stderr, "error: %s\n", err);
        return 1;
    }
    /* Re-probe: the plan must be identical to the confirmed one —
     * a disk that changed under us aborts the install. Live-device
     * reads (blkid, the mount-based FAT probe, the dd edge hash,
     * sysfs) can fail transiently on a real device — #389 already
     * tolerates a one-sided hash-read failure, but the replace and
     * portable plans also depend on those reads for their mode
     * decision (the old-SevynOS classification, the removable
     * flag), so a transient failure in the re-probe makes the
     * re-computed plan disagree and aborts the install before
     * anything writes. Retry the re-probe a few times; a disk that
     * genuinely changed still fails every attempt. */
    inst_plan plan2;
    int verified = 0;
    int fail_kind = 0; /* 1 = re-probe, 2 = re-plan, 3 = mismatch */
    char fail_err[1024] = "";
    for (int attempt = 0; attempt < 3 && !verified; attempt++) {
        inst_disk d2;
        if (inst_probe_disk(disk_arg, &d2) != 0) {
            fail_kind = 1;
            continue;
        }
        if (inst_boot_disk(boot, sizeof(boot)) == 0 &&
            inst_same_disk(boot, disk_arg))
            d2.is_boot_disk = 1;
        char err2[1024];
        if (inst_compute_plan(&d2, target, &plan2, err2,
                              sizeof(err2)) != 0) {
            fail_kind = 2;
            snprintf(fail_err, sizeof(fail_err), "%s", err2);
            continue;
        }
        if (inst_plan_equal(&plan, &plan2)) {
            verified = 1;
        } else {
            fail_kind = 3;
        }
    }
    if (!verified) {
        if (fail_kind == 1) {
            fprintf(stderr, "error: cannot re-read disk %s\n", disk_arg);
        } else if (fail_kind == 2) {
            fprintf(stderr, "error: disk changed: %s\n", fail_err);
        } else {
            fprintf(stderr,
                    "error: disk changed since the plan was computed — "
                    "re-run `sevyn install plan` and confirm again\n");
        }
        return 1;
    }
    /* Pre-flight: bootloader files + live kernel must exist before
     * anything writes. */
    const char *files = inst_files_dir();
    const char *need[] = {"shimx64.efi", "grubx64.efi", "mmx64.efi",
                          "fbx64.efi", "BOOTX64.CSV", "unicode.pf2"};
    for (size_t i = 0; i < sizeof(need) / sizeof(need[0]); i++)
        if (inst_require_file(files, need[i]) != 0) {
            fprintf(stderr, "error: install files missing %s/%s\n",
                    files, need[i]);
            return 1;
        }
    inst_live_source live_src;
    if (inst_live_kernel(&live_src, disk_arg) != 0) {
        fprintf(stderr,
                "error: no verified install source — the boot "
                "disk must carry /vmlinuz + /initramfs.cpio.gz "
                "with a %s marker matching the running system "
                "%s (see the live-esp scan lines above for every "
                "device checked and why it was rejected). "
                "Nothing was written.\n",
                INST_ESP_VERSION_FILE, inst_version());
        return 1;
    }
    const char *kern_dir = live_src.dir;
    char **mods = NULL;
    int nmods = 0;
    if (inst_grub_mods(&mods, &nmods) != 0) {
        fprintf(stderr, "error: cannot list GRUB modules in %s\n", files);
        return 1;
    }
    printf("install: %s mode=%s esp=%d data=%d\n", plan.disk,
           inst_mode_name(plan.mode), plan.esp_num, plan.data_num);
    /* Release the target before touching its table: mounted
     * partitions / active swap pin the old table in the kernel
     * and the new partition devices never appear. */
    if (inst_unmount_target(&d) != 0 ||
        inst_swapoff_target(&d) != 0)
        return 1;
    /* Whole-disk format (or wiping a portable stick): clear the
     * old signatures, then remove the old table — whatever
     * format it was — so the new partitions start clean. */
    if (plan.wipe) {
        if (inst_wipe_signatures(&d, &plan) != 0)
            return 1;
        char *argv[] = {"sgdisk", "--zap-all", (char *)disk_arg, NULL};
        if (inst_sgdisk_or_err(argv, "sgdisk --zap-all") != 0)
            return 1;
    }
    /* Replace mode: delete the old SevynOS partitions first. */
    if (plan.nreplaced > 0) {
        char *argv[8 + INST_MAX_PARTS];
        int n = 0;
        argv[n++] = "sgdisk";
        for (int i = 0; i < plan.nreplaced; i++) {
            char *a = malloc(32);
            snprintf(a, 32, "--delete=%d", plan.replaced[i]);
            argv[n++] = a;
        }
        argv[n++] = (char *)disk_arg;
        argv[n] = NULL;
        int rc = inst_sgdisk_or_err(argv, "sgdisk delete");
        for (int i = 1; i < n - 1; i++)
            free(argv[i]);
        if (rc != 0)
            return 1;
    }
    /* Create the new partitions. */
    char newesp[64], newdata[64], typeesp[64], typedata[64],
        nameesp[48], namedata[48];
    snprintf(newesp, sizeof(newesp), "--new=%d:%llu:%llu", plan.esp_num,
             plan.esp_start, plan.esp_end);
    snprintf(newdata, sizeof(newdata), "--new=%d:%llu:%llu",
             plan.data_num, plan.data_start, plan.data_end);
    snprintf(typeesp, sizeof(typeesp), "--typecode=%d:%s", plan.esp_num,
             INST_ESP_TYPE);
    snprintf(typedata, sizeof(typedata), "--typecode=%d:%s",
             plan.data_num, INST_LINUX_TYPE);
    snprintf(nameesp, sizeof(nameesp), "--change-name=%d:SevynOS ESP",
             plan.esp_num);
    snprintf(namedata, sizeof(namedata),
             "--change-name=%d:SevynOS data", plan.data_num);
    char *argv[] = {"sgdisk", newesp, newdata, typeesp, typedata,
                    nameesp, namedata, (char *)disk_arg, NULL};
    if (inst_sgdisk_or_err(argv, "sgdisk create") != 0)
        return 1;
    if (inst_wait_part_devices(&d, &plan) != 0)
        return 1;
    /* Re-probe: confirm the new partitions + read their PARTUUIDs. */
    inst_disk d3;
    if (inst_probe_disk(disk_arg, &d3) != 0) {
        fprintf(stderr, "error: cannot re-read disk after create\n");
        return 1;
    }
    inst_part *esp_part = NULL, *data_part = NULL;
    for (int i = 0; i < d3.nparts; i++) {
        if (d3.parts[i].num == plan.esp_num)
            esp_part = &d3.parts[i];
        if (d3.parts[i].num == plan.data_num)
            data_part = &d3.parts[i];
    }
    if (!esp_part || !data_part || !esp_part->is_esp ||
        strcmp(data_part->type, INST_LINUX_TYPE) != 0) {
        fprintf(stderr,
                "error: new partitions not found after create\n");
        return 1;
    }
    /* Stage the ESP. */
    inst_part_io esp_io, data_io;
    if (inst_io_init(&d3, esp_part, &esp_io) != 0) {
        fprintf(stderr, "error: cannot stage the new ESP\n");
        return 1;
    }
    if (inst_io_zero_edges(&esp_io) != 0) {
        fprintf(stderr, "error: clearing the new ESP failed\n");
        inst_io_cleanup(&esp_io);
        return 1;
    }
    if (inst_io_mkfs_vfat(&esp_io) != 0) {
        fprintf(stderr, "error: mkfs.vfat failed on the new ESP\n");
        inst_io_cleanup(&esp_io);
        return 1;
    }
    if (inst_esp_mount(&esp_io) != 0) {
        fprintf(stderr, "error: cannot mount the new ESP\n");
        inst_io_cleanup(&esp_io);
        return 1;
    }
    inst_esp_mkdir(&esp_io, "::/EFI");
    inst_esp_mkdir(&esp_io, "::/EFI/BOOT");
    inst_esp_mkdir(&esp_io, "::/EFI/ubuntu");
    char shim[PATH_MAX], grub[PATH_MAX], mmx[PATH_MAX], fbx[PATH_MAX],
        csv[PATH_MAX], pf2[PATH_MAX], kern[PATH_MAX], initrd[PATH_MAX],
        vermark[PATH_MAX];
    snprintf(shim, sizeof(shim), "%s/shimx64.efi", files);
    snprintf(grub, sizeof(grub), "%s/grubx64.efi", files);
    snprintf(mmx, sizeof(mmx), "%s/mmx64.efi", files);
    snprintf(fbx, sizeof(fbx), "%s/fbx64.efi", files);
    snprintf(csv, sizeof(csv), "%s/BOOTX64.CSV", files);
    snprintf(pf2, sizeof(pf2), "%s/unicode.pf2", files);
    snprintf(kern, sizeof(kern), "%s/vmlinuz", kern_dir);
    snprintf(initrd, sizeof(initrd), "%s/initramfs.cpio.gz", kern_dir);
    snprintf(vermark, sizeof(vermark), "%s/%s", kern_dir,
             INST_ESP_VERSION_FILE);
    char *boot_srcs[] = {shim, grub, mmx, fbx};
    char *ubuntu_srcs[] = {shim, grub, mmx, csv, pf2};
    int ok = 1;
    if (inst_esp_copy(&esp_io, boot_srcs, 1, "::/EFI/BOOT/BOOTX64.EFI") != 0)
        ok = 0;
    if (ok && inst_esp_copy(&esp_io, boot_srcs + 1, 1,
                            "::/EFI/BOOT/grubx64.efi") != 0)
        ok = 0;
    if (ok && inst_esp_copy(&esp_io, boot_srcs + 2, 1,
                            "::/EFI/BOOT/MokManager.efi") != 0)
        ok = 0;
    if (ok && inst_esp_copy(&esp_io, boot_srcs + 3, 1,
                            "::/EFI/BOOT/fbx64.efi") != 0)
        ok = 0;
    if (ok && inst_esp_copy(&esp_io, ubuntu_srcs, 5,
                            "::/EFI/ubuntu/") != 0)
        ok = 0;
    if (ok && nmods > 0 &&
        inst_esp_copy(&esp_io, mods, nmods, "::/EFI/ubuntu/") != 0)
        ok = 0;
    if (ok && inst_esp_copy(&esp_io, (char *[]){kern}, 1,
                            "::/vmlinuz") != 0)
        ok = 0;
    if (ok && inst_esp_copy(&esp_io, (char *[]){initrd}, 1,
                            "::/initramfs.cpio.gz") != 0)
        ok = 0;
    /* The new ESP carries the copied pair's version marker, so
     * a later install from this disk can verify it. */
    if (ok) {
        char guest[64];
        snprintf(guest, sizeof(guest), "::/%s", INST_ESP_VERSION_FILE);
        if (inst_esp_copy(&esp_io, (char *[]){vermark}, 1, guest) != 0)
            ok = 0;
    }
    char grubcfg[PATH_MAX];
    snprintf(grubcfg, sizeof(grubcfg), "/tmp/sevyn-inst-grub-%d",
             (int)getpid());
    /* A wipe destroyed the other OSes: no chainload entries
     * for partitions that no longer exist. */
    if (ok && inst_write_grub_cfg(grubcfg, data_part->partuuid,
                                  plan.wipe ? "" : plan.win_esp_uuid,
                                  plan.wipe ? ""
                                            : plan.linux_esp_uuid,
                                  plan.linux_boot, plan.linux_label,
                                  plan.wipe ? 0 : plan.has_macos,
                                  plan.portable) != 0)
        ok = 0;
    if (ok && inst_esp_copy(&esp_io, (char *[]){grubcfg}, 1,
                            "::/EFI/ubuntu/grub.cfg") != 0)
        ok = 0;
    unlink(grubcfg);
    inst_esp_umount(&esp_io);
    if (ok && inst_io_dd_in(&esp_io) != 0)
        ok = 0;
    if (!ok) {
        fprintf(stderr, "error: staging the new ESP failed\n");
        inst_esp_umount(&esp_io);
        inst_io_cleanup(&esp_io);
        return 1;
    }
    inst_io_cleanup(&esp_io);
    /* Stage the data partition: slots + slot-state. */
    if (inst_io_init(&d3, data_part, &data_io) != 0) {
        fprintf(stderr, "error: cannot stage the new data partition\n");
        return 1;
    }
    if (inst_io_zero_edges(&data_io) != 0) {
        fprintf(stderr,
                "error: clearing the new data partition failed\n");
        inst_io_cleanup(&data_io);
        return 1;
    }
    if (inst_io_mkfs_ext4(&data_io) != 0) {
        fprintf(stderr, "error: mkfs.ext4 failed on the new data "
                        "partition\n");
        inst_io_cleanup(&data_io);
        return 1;
    }
    /* Slot-state stamps the COPIED pair's marker version, not
     * merely the running session's. */
    if (inst_write_slots(&data_io, kern_dir, live_src.version) != 0) {
        fprintf(stderr, "error: writing the slot layout failed\n");
        inst_io_cleanup(&data_io);
        return 1;
    }
    if (inst_io_dd_in(&data_io) != 0) {
        fprintf(stderr, "error: writing the data partition failed\n");
        inst_io_cleanup(&data_io);
        return 1;
    }
    inst_io_cleanup(&data_io);
    /* UEFI boot entry (I2: failure propagates). A portable
     * install deliberately registers nothing: its boot entries
     * must not depend on NVRAM, which does not travel between
     * machines — the fallback BOOTX64.EFI is the boot path.
     * A non-portable install whose registration fails still
     * runs the verification below (so the fallback + marker on
     * the new ESP are proven present), then exits nonzero
     * without claiming "install: ok" — the files are on disk
     * and manually bootable, but the machine will not boot
     * SevynOS by default, and saying ok would be a lie. The
     * version marker is already committed with the ESP at this
     * point; that is honest (the pair it names is verified
     * below) and lets a retry/reinstall verify this ESP as a
     * source. */
    int boot_entry_rc = 0;
    if (!plan.portable)
        boot_entry_rc = inst_register_boot_entry(&d3, plan.esp_num);
    else
        printf("boot-entry: none (portable — fallback BOOTX64.EFI)\n");
    /* Verify: re-probe, ESP contents, protected partitions. */
    inst_disk d4;
    if (inst_probe_disk(disk_arg, &d4) != 0) {
        fprintf(stderr, "error: cannot re-read disk after install\n");
        return 1;
    }
    inst_part *vesp = NULL, *vdata = NULL;
    for (int i = 0; i < d4.nparts; i++) {
        if (d4.parts[i].num == plan.esp_num)
            vesp = &d4.parts[i];
        if (d4.parts[i].num == plan.data_num)
            vdata = &d4.parts[i];
    }
    if (!vesp || !vdata || !vesp->is_esp ||
        strcmp(vdata->label, "SEVYN_DATA") != 0) {
        fprintf(stderr, "error: verification failed — new partitions "
                        "not found\n");
        return 1;
    }
    char vermark_guest[64];
    snprintf(vermark_guest, sizeof(vermark_guest), "::/%s",
             INST_ESP_VERSION_FILE);
    if (!inst_fat_has(&d4, vesp, "::/EFI/ubuntu/grub.cfg") ||
        !inst_fat_has(&d4, vesp, "::/vmlinuz") ||
        !inst_fat_has(&d4, vesp, "::/initramfs.cpio.gz") ||
        !inst_fat_has(&d4, vesp, vermark_guest) ||
        !inst_fat_has(&d4, vesp, "::/EFI/BOOT/BOOTX64.EFI")) {
        fprintf(stderr, "error: verification failed — ESP files "
                        "missing\n");
        return 1;
    }
    /* The new ESP's marker must be the verified source marker,
     * not merely present. */
    {
        char *marker_text = inst_fat_read(&d4, vesp, vermark_guest);
        inst_esp_marker written;
        int marker_ok =
            marker_text &&
            inst_parse_esp_marker(marker_text, &written) == 0 &&
            strcmp(written.version, live_src.version) == 0 &&
            strcmp(written.kern_sha256, live_src.kern_sha256) == 0 &&
            strcmp(written.initrd_sha256,
                   live_src.initrd_sha256) == 0;
        free(marker_text);
        if (!marker_ok) {
            fprintf(stderr,
                    "error: verification failed — new ESP %s "
                    "does not match the verified install "
                    "source\n",
                    INST_ESP_VERSION_FILE);
            return 1;
        }
    }
    char *cfg = inst_fat_read(&d4, vesp, "::/EFI/ubuntu/grub.cfg");
    if (!cfg || !strstr(cfg, "SevynOS") ||
        (!plan.wipe && plan.has_windows &&
         !strstr(cfg, "Windows 11")) ||
        (!plan.wipe && plan.has_linux && plan.linux_label[0] &&
         !strstr(cfg, plan.linux_label))) {
        free(cfg);
        fprintf(stderr, "error: verification failed — grub.cfg "
                        "incomplete\n");
        return 1;
    }
    free(cfg);
    for (int i = 0; i < plan.nprot; i++) {
        inst_part *p = NULL;
        for (int j = 0; j < d4.nparts; j++)
            if (d4.parts[j].num == plan.prot[i])
                p = &d4.parts[j];
        if (!p) {
            fprintf(stderr,
                    "error: verification failed — protected "
                    "partition %d vanished\n",
                    plan.prot[i]);
            return 1;
        }
        if (plan.prot_hash[i][0][0]) {
            char h0[65] = "", h1[65] = "";
            if (inst_hash_edges(&d4, p, h0, h1) != 0 ||
                strcmp(h0, plan.prot_hash[i][0]) != 0 ||
                strcmp(h1, plan.prot_hash[i][1]) != 0) {
                fprintf(stderr,
                        "error: verification failed — protected "
                        "partition %d changed during install\n",
                        plan.prot[i]);
                return 1;
            }
        }
    }
    if (boot_entry_rc != 0) {
        /* ESP + data verified above (fallback BOOTX64.EFI
         * included), but no registered first boot entry: not
         * ok, and the exit code must say so (I2). */
        printf("install: incomplete (boot entry not registered; "
               "fallback BOOTX64.EFI verified on the new ESP)\n");
        printf("disk: %s\n", plan.disk);
        printf("esp: %d\n", plan.esp_num);
        printf("data: %d\n", plan.data_num);
        fprintf(stderr,
                "error: install incomplete — SevynOS is on %s "
                "but its UEFI boot entry could not be "
                "registered (see above); boot the fallback "
                "BOOTX64.EFI from the firmware menu, or re-run "
                "the install from a UEFI session\n",
                plan.disk);
        return 1;
    }
    printf("install: ok\n");
    printf("disk: %s\n", plan.disk);
    printf("mode: %s\n", inst_mode_name(plan.mode));
    printf("installed-version: %s\n", live_src.version);
    printf("install-source: %s\n", live_src.source);
    printf("install-source-label: %s\n", live_src.source_label);
    printf("esp: %d\n", plan.esp_num);
    printf("data: %d\n", plan.data_num);
    printf("protected: untouched\n");
    if (!plan.wipe && plan.has_windows)
        printf("windows: untouched\n");
    return 0;
}

/* Standalone wipe/format (2026-12-15): erase a disk WITHOUT
 * installing, leaving a blank GPT ready for a fresh install.
 * Before this, erase existed only inside the install flow, and
 * when the Installer auto-planned there was no way to reach it
 * at all — Kevon had no way to wipe the Mac's drive before
 * starting. Same safety shape as whole-disk install: explicit
 * --yes, boot disk refused, disk identity re-probed before
 * writing, partitions unmounted, swap deactivated, foreign
 * signatures zeroed, table zapped. Unlike install, a disk too
 * small for SevynOS may still be wiped. Fail-closed beyond
 * install: an unidentifiable boot disk refuses the wipe
 * outright (standalone destruction, no install benefit to
 * weigh), and a partition device is never a wipe target.
 * Signature removal is not a secure erase — bulk data remains
 * in now-unallocated space, and the output says so. */
static int cmd_install_wipe(const char *disk_arg, int yes)
{
    if (!disk_arg) {
        fprintf(stderr, "error: wipe needs --disk <disk>\n");
        return 1;
    }
    /* A partition is not a disk: /sys/class/block/<dev>/partition
     * exists only for partitions. Image files (host tests) are
     * regular files and skip this. */
    {
        struct stat st;
        if (stat(disk_arg, &st) == 0 && S_ISBLK(st.st_mode)) {
            const char *base = strrchr(disk_arg, '/');
            base = base ? base + 1 : disk_arg;
            char syspath[512];
            snprintf(syspath, sizeof(syspath),
                     "/sys/class/block/%s/partition", base);
            if (access(syspath, F_OK) == 0) {
                fprintf(stderr,
                        "error: %s is a partition, not a whole "
                        "disk — refusing to wipe\n",
                        disk_arg);
                return 1;
            }
        }
    }
    inst_disk d;
    if (inst_probe_disk(disk_arg, &d) != 0) {
        fprintf(stderr, "error: cannot read disk %s\n", disk_arg);
        return 1;
    }
    char boot[256] = "";
    if (inst_boot_disk(boot, sizeof(boot)) != 0 || !boot[0]) {
        fprintf(stderr,
                "error: cannot identify the boot disk — "
                "refusing to wipe %s\n",
                disk_arg);
        return 1;
    }
    if (inst_same_disk(boot, disk_arg)) {
        fprintf(stderr,
                "error: %s is the boot disk — refusing to wipe "
                "the running system\n",
                disk_arg);
        return 1;
    }
    if (!yes) {
        /* Preview only: name what would be destroyed, write
         * nothing. */
        printf("wipe: preview\n");
        printf("disk: %s\n", disk_arg);
        printf("format: %s\n", d.format);
        printf("contents: %s\n", d.contents[0] ? d.contents : "-");
        printf("destroyed:");
        if (d.nparts == 0)
            printf(" none (%s — the whole disk would be erased)",
                   d.contents[0] ? d.contents : d.format);
        for (int i = 0; i < d.nparts; i++)
            printf(" %d", d.parts[i].num);
        printf("\n");
        for (int i = 0; i < d.nparts; i++) {
            const inst_part *part = &d.parts[i];
            printf("destroyed-detail: %d %s type: %s fs: %s "
                   "label: %s size-mb: %llu\n",
                   part->num,
                   part->name[0] ? part->name : "(unnamed)",
                   part->type[0] ? part->type : "-",
                   part->fs[0] ? part->fs : "-",
                   part->label[0] ? part->label : "-",
                   part->end >= part->start
                       ? inst_sectors_mb(&d,
                                         part->end - part->start + 1)
                       : 0);
        }
        fprintf(stderr,
                "error: refusing to wipe %s without --yes — "
                "wiping deletes EVERYTHING on the disk and "
                "leaves a blank GPT; it does not install "
                "SevynOS, and it is not a secure erase\n",
                disk_arg);
        return 1;
    }
    /* Re-probe: the disk must be the one that was confirmed —
     * same size, format, and partition layout. */
    inst_disk d2;
    if (inst_probe_disk(disk_arg, &d2) != 0) {
        fprintf(stderr, "error: cannot re-read disk %s\n", disk_arg);
        return 1;
    }
    int same = d.size_sectors == d2.size_sectors &&
               d.nparts == d2.nparts &&
               d.total_parts == d2.total_parts &&
               strcmp(d.format, d2.format) == 0;
    for (int i = 0; same && i < d.nparts; i++)
        same = d.parts[i].num == d2.parts[i].num &&
               d.parts[i].start == d2.parts[i].start &&
               d.parts[i].end == d2.parts[i].end &&
               strcmp(d.parts[i].label, d2.parts[i].label) == 0;
    if (!same) {
        fprintf(stderr,
                "error: disk %s changed since it was read — "
                "re-check it and confirm the wipe again\n",
                disk_arg);
        return 1;
    }
    /* Everything on the disk is destroyed: name it for the
     * result (the UI confirmation already named it from the
     * whole-disk plan). */
    inst_plan plan;
    memset(&plan, 0, sizeof(plan));
    plan.wipe = 1;
    snprintf(plan.format, sizeof(plan.format), "%s", d.format);
    snprintf(plan.contents, sizeof(plan.contents), "%s", d.contents);
    for (int i = 0; i < d.nparts; i++)
        plan.destroyed[plan.ndestroyed++] = d.parts[i].num;
    plan.destroyed_unknown = d.incomplete || d.total_parts > d.nparts;
    printf("wipe: erasing %s (%s)\n", disk_arg,
           d.contents[0] ? d.contents : d.format);
    fflush(stdout);
    if (inst_unmount_target(&d) != 0 ||
        inst_swapoff_target(&d) != 0)
        return 1;
    if (inst_wipe_signatures(&d, &plan) != 0)
        return 1;
    char *zap[] = {"sgdisk", "--zap-all", (char *)disk_arg, NULL};
    if (inst_sgdisk_or_err(zap, "sgdisk --zap-all") != 0)
        return 1;
    /* Leave a blank GPT (not no table at all): the next
     * installer run sees a clean, empty disk and auto-plans a
     * fresh install on it. */
    char *clear[] = {"sgdisk", "--clear", (char *)disk_arg, NULL};
    if (inst_sgdisk_or_err(clear, "sgdisk --clear") != 0)
        return 1;
    inst_disk d3;
    if (inst_probe_disk(disk_arg, &d3) != 0 || d3.nparts != 0 ||
        strcmp(d3.format, "gpt") != 0) {
        fprintf(stderr,
                "error: wipe verification failed — %s does not "
                "read back as a blank GPT (format %s, %d "
                "partitions)\n",
                disk_arg, d3.format, d3.nparts);
        return 1;
    }
    printf("wipe: ok\n");
    printf("disk: %s\n", disk_arg);
    printf("previous-format: %s\n", d.format);
    printf("previous-contents: %s\n",
           d.contents[0] ? d.contents : "-");
    printf("destroyed:");
    if (plan.ndestroyed == 0)
        printf(" none (%s — the whole disk was erased)",
               d.contents[0] ? d.contents : d.format);
    for (int i = 0; i < plan.ndestroyed; i++)
        printf(" %d", plan.destroyed[i]);
    if (plan.destroyed_unknown)
        printf(" (and anything else on the disk — its table "
               "could not be fully read)");
    printf("\n");
    for (int i = 0; i < plan.ndestroyed; i++) {
        const inst_part *part = NULL;
        for (int j = 0; j < d.nparts; j++)
            if (d.parts[j].num == plan.destroyed[i])
                part = &d.parts[j];
        if (!part)
            continue;
        printf("destroyed-detail: %d %s type: %s fs: %s "
               "label: %s size-mb: %llu\n",
               part->num, part->name[0] ? part->name : "(unnamed)",
               part->type[0] ? part->type : "-",
               part->fs[0] ? part->fs : "-",
               part->label[0] ? part->label : "-",
               part->end >= part->start
                   ? inst_sectors_mb(&d, part->end - part->start + 1)
                   : 0);
    }
    if (plan.ndestroyed == 0)
        printf("destroyed-detail: %s\n",
               d.contents[0] ? d.contents : d.format);
    printf("result: blank-gpt\n");
    printf("partitions: 0\n");
    printf("note: signature removal, not a secure erase — old "
           "data remains in unallocated space until "
           "overwritten\n");
    return 0;
}

static int cmd_install_status(void)
{
    char boot[256] = "";
    if (inst_boot_disk(boot, sizeof(boot)) != 0) {
        printf("installed: no (live image, no data disk)\n");
        printf("dual-boot: no\n");
        return 0;
    }
    inst_disk d;
    if (inst_probe_disk(boot, &d) != 0) {
        printf("installed: unknown (cannot read %s)\n", boot);
        printf("dual-boot: no\n");
        return 0;
    }
    d.is_boot_disk = 1;
    int installed = d.has_sevyn;
    int dual = 0;
    for (int i = 0; i < d.nparts; i++) {
        if (d.parts[i].is_sevyn_esp) {
            char *cfg = inst_fat_read(&d, &d.parts[i],
                                      "::/EFI/ubuntu/grub.cfg");
            if (cfg) {
                if (strstr(cfg, "Windows 11") != NULL ||
                    strstr(cfg, "chainloader") != NULL)
                    dual = 1;
                free(cfg);
            }
        }
    }
    if (!dual)
        dual = d.has_sevyn &&
               (d.has_windows || d.has_linux || d.has_macos);
    printf("installed: %s\n", installed ? "yes" : "no");
    printf("dual-boot: %s\n", dual ? "yes" : "no");
    printf("os-list: %s\n", d.os_list[0] ? d.os_list : "-");
    printf("disk: %s\n", boot);
    printf("version: %s\n", inst_version());
    return 0;
}

static int cmd_install(int argc, char **argv)
{
    /* mtools reads the drive-letter config unless told to skip it
     * (the image builders set the same variable). */
    setenv("MTOOLS_SKIP_CHECK", "1", 1);
    if (argc < 3) {
        fprintf(stderr,
                "usage: sevyn install "
                "probe|plan|install|wipe|status [...]\n");
        return 1;
    }
    const char *disk = NULL, *target = NULL;
    int yes = 0;
    for (int i = 3; i < argc; i++) {
        if (strcmp(argv[i], "--disk") == 0 && i + 1 < argc)
            disk = argv[++i];
        else if (strcmp(argv[i], "--target") == 0 && i + 1 < argc)
            target = argv[++i];
        else if (strcmp(argv[i], "--yes") == 0)
            yes = 1;
        else {
            fprintf(stderr, "error: unknown install argument %s\n",
                    argv[i]);
            return 1;
        }
    }
    /* Resolve the disk to its canonical device: a /dev/disk/by-id/
     * symlink (stable across NVMe enumeration swaps) must become
     * the real /dev/nvmeNn1, or the partition-path derivation and
     * the boot-disk comparison below would use the symlink text.
     * A path that does not exist is left as-is; the probe then
     * fails with "cannot read GPT" as before. */
    char disk_canon[PATH_MAX] = "";
    if (disk && realpath(disk, disk_canon) != NULL)
        disk = disk_canon;
    if (strcmp(argv[2], "probe") == 0)
        return cmd_install_probe(disk);
    if (strcmp(argv[2], "plan") == 0)
        return cmd_install_plan(disk, target);
    if (strcmp(argv[2], "install") == 0)
        return cmd_install_install(disk, target, yes);
    if (strcmp(argv[2], "wipe") == 0) {
        if (target) {
            fprintf(stderr,
                    "error: wipe takes no --target — it erases "
                    "the whole disk\n");
            return 1;
        }
        return cmd_install_wipe(disk, yes);
    }
    if (strcmp(argv[2], "status") == 0)
        return cmd_install_status();
    fprintf(stderr, "error: unknown install verb %s\n", argv[2]);
    return 1;
}

/* --- M11 installer, part 3b ends here --- */

/* --- M11 installer, part 3a ends here --- */

/* --- M11 installer, part 2 ends here --- */

/* --- M11 installer, part 1 ends here --- */

/* ------------------------------------------------------------------ */
/* time — the system clock (GF65: CMOS RTC reads 2010-01-03).          */
/*                                                                      */
/* The v1 time service (ac06e00, hosts/linux/src/linux-time-service.ts)
 * did NTP in-process and set the clock with `date -s` — which only
 * worked while Genesis ran as root. Phase 2 (cc1639c) dropped the
 * session to an unprivileged user and never gave time a privileged
 * path, so every sync has failed EPERM since. This CLI does NOT
 * reimplement that service: LinuxTimeService keeps its NTP client,
 * offset math, hooks and UI, and only its clock-writing call now
 * goes through the status daemon. What lives here is the half the
 * service cannot do from the session:
 *   - `sevyn time sync`: a minimal NTP client for init (no Node at
 *     boot) and the Terminal, using the same four-timestamp offset
 *     math as LinuxTimeService. The daemon only ever SETs the time
 *     it is told — the privileged verb stays narrow and auditable.
 *   - `sevyn time set/timezone/status`: the manual + inspection
 *     surface over the same daemon verbs.
 * The daemon (statusd) owns clock_settime, the RTC write
 * (RTC_SET_TIME on /dev/rtc0), the last-known-time file, and the
 * sync state; this CLI only asks, over /run/sevyn-status.sock.
 * ------------------------------------------------------------------ */

#define TIME_NTP_PACKET_SIZE 48
#define TIME_NTP_EPOCH_OFFSET 2208988800u
#define TIME_NTP_PORT "123"
#define TIME_NTP_TIMEOUT_MS 5000
#define TIME_MIN_MS 1577836800000LL /* 2020-01-01T00:00:00Z */
#define TIME_MAX_MS 4102444800000LL /* 2100-01-01T00:00:00Z */

static const char *TIME_NTP_HOSTS[] = { "pool.ntp.org", "time.google.com", NULL };

static long long time_now_ms(void)
{
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0)
        return 0;
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* NTP timestamp (seconds, fraction) to Unix epoch-ms. Integer math —
 * the sub-millisecond rounding LinuxTimeService does is noise here. */
static long long ntp_stamp_to_ms(uint32_t seconds, uint32_t fraction)
{
    return ((long long)seconds - (long long)TIME_NTP_EPOCH_OFFSET) * 1000 +
           (long long)(((uint64_t)fraction * 1000) >> 32);
}

/* Validate one NTP reply and compute the four-timestamp offset
 * ((t2 - t1) + (t3 - t4)) / 2 — the same math as
 * LinuxTimeService.parseNtpOffsetMs. Returns 0 on success. */
static int ntp_parse_offset(const unsigned char *packet, size_t len,
                            long long t1, long long t4, long long *offset_out)
{
    if (len < TIME_NTP_PACKET_SIZE)
        return -1;
    /* Byte 0: LI(2) | VN(3) | Mode(3). Mode 4 = server, VN 3 or 4. */
    unsigned mode = packet[0] & 0x07;
    unsigned version = (packet[0] >> 3) & 0x07;
    if (mode != 4 || (version != 3 && version != 4))
        return -1;
    /* Stratum 1..15 (0 = kiss-o'-death, 16 = unsynchronised). */
    if (packet[1] < 1 || packet[1] > 15)
        return -1;
    uint32_t w;
    memcpy(&w, packet + 32, 4);
    uint32_t t2s = ntohl(w);
    memcpy(&w, packet + 36, 4);
    uint32_t t2f = ntohl(w);
    memcpy(&w, packet + 40, 4);
    uint32_t t3s = ntohl(w);
    memcpy(&w, packet + 44, 4);
    uint32_t t3f = ntohl(w);
    if (t3s == 0 && t3f == 0)
        return -1;
    long long t2 = ntp_stamp_to_ms(t2s, t2f);
    long long t3 = ntp_stamp_to_ms(t3s, t3f);
    *offset_out = ((t2 - t1) + (t3 - t4)) / 2;
    return 0;
}

/* One NTP exchange with a host. Returns 0 + offset on success,
 * -1 on any failure (DNS, send, timeout, malformed reply). The port
 * is a parameter (default 123) so a local test server on a high
 * port can prove the client without root (see
 * v2/services/test-statusd-time.py). */
static int ntp_query(const char *host, const char *port, long long *offset_out)
{
    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_DGRAM;
    struct addrinfo *res = NULL;
    if (getaddrinfo(host, port, &hints, &res) != 0 || !res)
        return -1;
    int fd = socket(res->ai_family, SOCK_DGRAM, 0);
    if (fd < 0) {
        freeaddrinfo(res);
        return -1;
    }
    struct timeval tv = { .tv_sec = TIME_NTP_TIMEOUT_MS / 1000,
                          .tv_usec = (TIME_NTP_TIMEOUT_MS % 1000) * 1000 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    unsigned char req[TIME_NTP_PACKET_SIZE];
    memset(req, 0, sizeof(req));
    req[0] = 0x1b; /* LI 0, VN 3, Mode 3 (client) */
    long long t1 = time_now_ms();
    int rc = -1;
    if (sendto(fd, req, sizeof(req), 0, res->ai_addr, res->ai_addrlen) >= 0) {
        unsigned char reply[TIME_NTP_PACKET_SIZE];
        ssize_t n = recv(fd, reply, sizeof(reply), 0);
        long long t4 = time_now_ms();
        if (n >= 0)
            rc = ntp_parse_offset(reply, (size_t)n, t1, t4, offset_out);
    }
    close(fd);
    freeaddrinfo(res);
    return rc;
}

/* Ask statusd one time question; read the single-line reply.
 * Returns 0 + reply on success, -1 when the daemon cannot be
 * reached or stays silent (5 s cap, so a wedged daemon cannot hang
 * the CLI — or init, which calls `time sync` at boot). */
static int statusd_time_call(const char *line, char *reply, size_t cap)
{
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0)
        return -1;
    struct timeval tv = { .tv_sec = 5, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    int rc = -1;
    if (send_line(fd, line) == 0) {
        int n = read_line(fd, reply, cap);
        if (n > 0)
            rc = 0;
    }
    close(fd);
    return rc;
}

/* Parse <epoch-ms> or an ISO-8601 UTC timestamp ("2026-11-18T21:00:00Z"
 * or "2026-11-18 21:00:00"). Range-checked — the daemon checks
 * again, but a typo'd year should fail here with a readable error,
 * not a bare ERR line. Returns 0 on success. */
static int parse_epoch_arg(const char *arg, long long *out)
{
    char *end = NULL;
    long long v = strtoll(arg, &end, 10);
    if (end != arg && *end == '\0') {
        if (v < TIME_MIN_MS || v > TIME_MAX_MS)
            return -1;
        *out = v;
        return 0;
    }
    static const char *fmts[] = { "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%d %H:%M:%S", NULL };
    for (int i = 0; fmts[i]; i++) {
        struct tm tmv;
        memset(&tmv, 0, sizeof(tmv));
        char *rest = strptime(arg, fmts[i], &tmv);
        if (rest && *rest == '\0') {
            time_t s = timegm(&tmv);
            if (s == (time_t)-1)
                return -1;
            v = (long long)s * 1000;
            if (v < TIME_MIN_MS || v > TIME_MAX_MS)
                return -1;
            *out = v;
            return 0;
        }
    }
    return -1;
}

static void format_utc_iso(long long epoch_ms, char *buf, size_t cap)
{
    time_t s = (time_t)(epoch_ms / 1000);
    struct tm tmv;
    if (gmtime_r(&s, &tmv) == NULL) {
        snprintf(buf, cap, "unknown");
        return;
    }
    snprintf(buf, cap, "%04d-%02d-%02dT%02d:%02d:%02dZ",
             tmv.tm_year + 1900, tmv.tm_mon + 1, tmv.tm_mday,
             tmv.tm_hour, tmv.tm_min, tmv.tm_sec);
}

/* Value after "key=" in a space-separated key=value reply line, or
 * NULL when the key is absent. The match must start a field, so
 * "now_ms=" never matches inside "last_sync_ms=". */
static const char *reply_field(const char *line, const char *key, char *buf,
                               size_t cap)
{
    size_t klen = strlen(key);
    const char *p = line;
    while ((p = strstr(p, key)) != NULL) {
        if ((p == line || p[-1] == ' ') && p[klen] != '\0') {
            const char *v = p + klen;
            size_t n = strcspn(v, " ");
            if (n >= cap)
                n = cap - 1;
            memcpy(buf, v, n);
            buf[n] = '\0';
            return buf;
        }
        p += klen;
    }
    return NULL;
}

static long long reply_field_ll(const char *line, const char *key,
                                long long dflt)
{
    char buf[32];
    if (!reply_field(line, key, buf, sizeof(buf)))
        return dflt;
    char *end = NULL;
    long long v = strtoll(buf, &end, 10);
    return (end == buf || *end != '\0') ? dflt : v;
}

static int cmd_time_status(void)
{
    char reply[512];
    if (statusd_time_call("GET_TIME", reply, sizeof(reply)) != 0) {
        fprintf(stderr, "error: cannot reach the status daemon\n");
        return 1;
    }
    char now_s[64], last_s[64], restored_s[64], tz[128];
    char field[64];
    long long now = reply_field_ll(reply, "now_ms=", 0);
    long long last_sync = reply_field_ll(reply, "last_sync_ms=", 0);
    long long offset = reply_field_ll(reply, "offset_ms=", 0);
    long long restored = reply_field_ll(reply, "restored_ms=", 0);
    const char *source = reply_field(reply, "source=", field, sizeof(field));
    char rtc[32];
    if (!reply_field(reply, "rtc=", rtc, sizeof(rtc)))
        snprintf(rtc, sizeof(rtc), "unknown");
    format_utc_iso(now, now_s, sizeof(now_s));
    printf("now: %s\n", now_s);
    printf("now_ms: %lld\n", now);
    char *tz_file = read_file_cap("/etc/timezone", 128);
    if (tz_file) {
        snprintf(tz, sizeof(tz), "%s", tz_file);
        free(tz_file);
    } else {
        snprintf(tz, sizeof(tz), "UTC");
    }
    printf("timezone: %s\n", tz);
    if (last_sync > 0) {
        format_utc_iso(last_sync, last_s, sizeof(last_s));
        printf("last_sync: %s\n", last_s);
    } else {
        printf("last_sync: never\n");
    }
    printf("last_sync_ms: %lld\n", last_sync);
    printf("offset_ms: %lld\n", offset);
    printf("source: %s\n", source ? source : "none");
    printf("rtc: %s\n", rtc);
    if (restored > 0) {
        format_utc_iso(restored, restored_s, sizeof(restored_s));
        printf("restored: %s\n", restored_s);
    } else {
        printf("restored: none\n");
    }
    printf("restored_ms: %lld\n", restored);
    return 0;
}

static int cmd_time_sync(const char *host_override, const char *port)
{
    const char *hosts[3];
    int nhosts = 0;
    if (host_override) {
        hosts[nhosts++] = host_override;
    } else {
        for (int i = 0; TIME_NTP_HOSTS[i]; i++)
            hosts[nhosts++] = TIME_NTP_HOSTS[i];
    }
    long long offset_ms = 0;
    const char *used = NULL;
    for (int i = 0; i < nhosts; i++) {
        if (ntp_query(hosts[i], port, &offset_ms) == 0) {
            used = hosts[i];
            break;
        }
    }
    if (!used) {
        fprintf(stderr, "error: all NTP servers failed\n");
        return 1;
    }
    long long corrected = time_now_ms() + offset_ms;
    char line[128];
    snprintf(line, sizeof(line), "SET_TIME %lld %lld ntp:%s", corrected,
             offset_ms, used);
    char reply[256];
    if (statusd_time_call(line, reply, sizeof(reply)) != 0) {
        fprintf(stderr, "error: cannot reach the status daemon\n");
        return 1;
    }
    if (strncmp(reply, "ERR ", 4) == 0) {
        fprintf(stderr, "error: %s\n", reply + 4);
        return 1;
    }
    char when[64];
    format_utc_iso(corrected, when, sizeof(when));
    printf("synced: %s offset_ms=%lld source=ntp:%s\n", when, offset_ms, used);
    return 0;
}

static int cmd_time_set(const char *arg)
{
    long long epoch_ms = 0;
    if (parse_epoch_arg(arg, &epoch_ms) != 0) {
        fprintf(stderr,
                "error: invalid time (epoch-ms or YYYY-MM-DDTHH:MM:SSZ)\n");
        return 1;
    }
    char line[96];
    snprintf(line, sizeof(line), "SET_TIME %lld 0 manual", epoch_ms);
    char reply[256];
    if (statusd_time_call(line, reply, sizeof(reply)) != 0) {
        fprintf(stderr, "error: cannot reach the status daemon\n");
        return 1;
    }
    if (strncmp(reply, "ERR ", 4) == 0) {
        fprintf(stderr, "error: %s\n", reply + 4);
        return 1;
    }
    char when[64];
    format_utc_iso(epoch_ms, when, sizeof(when));
    printf("set: %s\n", when);
    return 0;
}

static int cmd_time_timezone(const char *tz)
{
    if (!tz) {
        char *tz_file = read_file_cap("/etc/timezone", 128);
        printf("timezone: %s\n", tz_file ? tz_file : "UTC");
        free(tz_file);
        return 0;
    }
    char line[128];
    snprintf(line, sizeof(line), "SET_TIMEZONE %s", tz);
    char reply[256];
    if (statusd_time_call(line, reply, sizeof(reply)) != 0) {
        fprintf(stderr, "error: cannot reach the status daemon\n");
        return 1;
    }
    if (strncmp(reply, "OK", 2) == 0)
        settings_set_value("timezone", tz); /* keep settings.json in sync */
    return print_reply(reply);
}

static int cmd_time(int argc, char **argv)
{
    if (argc < 3)
        return usage();
    if (strcmp(argv[2], "status") == 0) {
        if (argc != 3)
            return usage();
        return cmd_time_status();
    }
    if (strcmp(argv[2], "sync") == 0) {
        const char *host = NULL;
        const char *port = TIME_NTP_PORT;
        for (int i = 3; i + 1 < argc; i += 2) {
            if (strcmp(argv[i], "--host") == 0)
                host = argv[i + 1];
            else if (strcmp(argv[i], "--port") == 0)
                port = argv[i + 1];
            else
                return usage();
        }
        if (argc != 3 && (argc - 3) % 2 != 0)
            return usage();
        return cmd_time_sync(host, port);
    }
    if (strcmp(argv[2], "set") == 0) {
        if (argc != 4)
            return usage();
        return cmd_time_set(argv[3]);
    }
    if (strcmp(argv[2], "timezone") == 0) {
        if (argc == 3)
            return cmd_time_timezone(NULL);
        if (argc == 4)
            return cmd_time_timezone(argv[3]);
        return usage();
    }
    return usage();
}

/* ------------------------------------------------------------------ */
/* dispatch + REPL                                                     */
/* `sevyn poweroff` / `sevyn reboot`: ask statusd to power the
 * system off or reboot it (statusd signals init, which does the
 * clean teardown). Prints "<action> requested" and exits 0 once the
 * request is sent — the guest goes down a second later, so callers
 * must not expect anything after it. */
static int cmd_power(const char *action, const char *verb)
{
    int fd = connect_sock("SEVYN_STATUS_SOCK", STATUS_SOCK);
    if (fd < 0) {
        fprintf(stderr, "error: cannot reach the status daemon\n");
        return 1;
    }
    if (send_line(fd, verb) != 0) {
        fprintf(stderr, "error: cannot talk to the status daemon\n");
        close(fd);
        return 1;
    }
    close(fd);
    printf("%s requested\n", action);
    return 0;
}

/* ------------------------------------------------------------------ */
/* suspend — `sevyn suspend` + `sevyn suspend-policy apply`           */
/* (2026-12-14). The compositor (Genesis) owns suspend end to end:    */
/* lock grace, DPMS off, /sys/power/state, resume relock. The CLI     */
/* only asks over the bridge socket (the lock-status / screenshot     */
/* envelope: one JSON line {"v":1,"op":...}, answered with            */
/* {"ok":...,"op":...}). It NEVER writes /sys/power/state itself —    */
/* that would bypass the lock grace and the relock.                   */
/* ------------------------------------------------------------------ */

/* Send one bridge op and wait bounded for its reply. Returns 1
 * when the compositor answered ok:true for <expect_op>, 0 when it
 * answered ok:false (the error text, when present, is copied to
 * err), -1 when the bridge is unreachable / the send failed, -2
 * when no matching reply arrived within wait_ms (other lines —
 * broadcast events — are skipped, the screenshot rule). The wait
 * is a monotonic deadline, not per-read. */
static int bridge_send_op(const char *request, const char *expect_op,
                          int wait_ms, char *err, size_t err_cap)
{
    if (err && err_cap)
        err[0] = '\0';
    const char *path = lock_bridge_sock_path();
    int fd = connect_unix_path(path);
    if (fd < 0)
        return -1;
    if (send_line(fd, request) != 0) {
        close(fd);
        return -1;
    }
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += wait_ms / 1000;
    deadline.tv_nsec += (long)(wait_ms % 1000) * 1000000L;
    if (deadline.tv_nsec >= 1000000000L) {
        deadline.tv_sec++;
        deadline.tv_nsec -= 1000000000L;
    }
    char buf[4096];
    size_t len = 0;
    for (;;) {
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        long remain_ms =
            (long)(deadline.tv_sec - now.tv_sec) * 1000 +
            (long)(deadline.tv_nsec - now.tv_nsec) / 1000000;
        if (remain_ms <= 0) {
            close(fd);
            return -2;
        }
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int pr = poll(&pfd, 1, (int)remain_ms);
        if (pr < 0 && errno == EINTR)
            continue;
        if (pr <= 0) {
            close(fd);
            return -2;
        }
        if (len >= sizeof(buf) - 1) {
            close(fd);
            return -2;
        }
        ssize_t n = read(fd, buf + len, sizeof(buf) - 1 - len);
        if (n <= 0) {
            close(fd);
            return -2;
        }
        len += (size_t)n;
        buf[len] = '\0';
        char *nl;
        while ((nl = strchr(buf, '\n')) != NULL) {
            *nl = '\0';
            char *op = json_string_after(buf, NULL, "\"op\"");
            int is_reply = op && strcmp(op, expect_op) == 0;
            free(op);
            if (is_reply) {
                int ok = bridge_reply_ok(buf);
                if (ok == 0 && err && err_cap) {
                    char *e = json_string_after(buf, NULL, "\"error\"");
                    if (e) {
                        snprintf(err, err_cap, "%s", e);
                        free(e);
                    }
                }
                close(fd);
                return ok == 1 ? 1 : ok == 0 ? 0 : -2;
            }
            size_t rest = len - (size_t)(nl - buf) - 1;
            memmove(buf, nl + 1, rest);
            len = rest;
            buf[len] = '\0';
        }
    }
}

/* `sevyn suspend`: ask the compositor to sleep now. A short wait
 * catches an immediate refusal; no reply within it still means
 * "requested" — the lock grace may outlast the wait, and once the
 * machine actually suspends this process is frozen with it, so a
 * longer wait would only print after the wake. Unreachable bridge
 * is an honest error (no compositor, no suspend). */
static int cmd_suspend(void)
{
    char err[256];
    int rc = bridge_send_op(
        "{\"v\":1,\"op\":\"power-suspend\",\"reason\":\"cli\"}",
        "power-suspend", 2000, err, sizeof(err));
    if (rc == -1) {
        fprintf(stderr,
                "error: suspend: cannot reach the compositor socket %s\n",
                lock_bridge_sock_path());
        return 1;
    }
    if (rc == 0) {
        fprintf(stderr, "error: suspend: %s\n",
                err[0] ? err : "compositor refused to suspend");
        return 1;
    }
    printf("suspend requested\n");
    return 0;
}

/* `sevyn suspend-policy apply`: push the idle-suspend / lid
 * settings to the compositor (power-policy-set; minutes in
 * settings, seconds on the wire, 0 = never). A compositor build
 * without the op (the pin predating idle/lid policy) refuses or
 * never answers: that is reported honestly and exits nonzero —
 * callers (shell boot, Settings) treat it as non-fatal, the
 * settings stay saved for the compositor that understands them. */
static int cmd_suspend_policy_apply(void)
{
    settings_t s;
    read_settings(&s);
    long battery_mins =
        strtol(settings_get_value(&s, "idleSuspendBatteryMins"), NULL, 10);
    long ac_mins =
        strtol(settings_get_value(&s, "idleSuspendAcMins"), NULL, 10);
    const char *lid = settings_get_value(&s, "lidAction");
    char request[512];
    snprintf(request, sizeof(request),
             "{\"v\":1,\"op\":\"power-policy-set\","
             "\"idle_suspend_battery_secs\":%ld,"
             "\"idle_suspend_ac_secs\":%ld,"
             "\"lid_action\":\"%s\"}",
             battery_mins * 60, ac_mins * 60, lid);
    char lid_copy[32];
    snprintf(lid_copy, sizeof(lid_copy), "%s", lid);
    free_settings(&s);
    char err[256];
    int rc = bridge_send_op(request, "power-policy-set", 3000, err,
                            sizeof(err));
    if (rc == 1) {
        printf("suspend policy applied: battery=%ldm ac=%ldm lid=%s\n",
               battery_mins, ac_mins, lid_copy);
        return 0;
    }
    if (rc == -1)
        fprintf(stderr,
                "error: suspend-policy: cannot reach the compositor "
                "socket %s\n",
                lock_bridge_sock_path());
    else
        fprintf(stderr,
                "error: suspend-policy: compositor does not support "
                "power policy yet%s%s\n",
                err[0] ? ": " : "", err);
    return 1;
}

static int cmd_suspend_policy(int argc, char **argv)
{
    if (argc != 3 || strcmp(argv[2], "apply") != 0)
        return usage();
    return cmd_suspend_policy_apply();
}

/* ------------------------------------------------------------------ */

static int cmd_web(int argc, char **argv);
static int dispatch(int argc, char **argv)
{
    if (argc < 2)
        return usage();
    if (strcmp(argv[1], "help") == 0) {
        print_usage(stdout);
        return 0;
    }
    if (strcmp(argv[1], "poweroff") == 0) {
        if (argc != 2)
            return usage();
        return cmd_power("poweroff", "POWEROFF");
    }
    if (strcmp(argv[1], "reboot") == 0) {
        if (argc != 2)
            return usage();
        return cmd_power("reboot", "REBOOT");
    }
    if (strcmp(argv[1], "suspend") == 0) {
        if (argc != 2)
            return usage();
        return cmd_suspend();
    }
    if (strcmp(argv[1], "suspend-policy") == 0)
        return cmd_suspend_policy(argc, argv);
    if (strcmp(argv[1], "update") == 0)
        return cmd_update(argc, argv);
    if (strcmp(argv[1], "ai") == 0)
        return cmd_ai(argc, argv);
    if (strcmp(argv[1], "shell") == 0)
        return cmd_shell(argc, argv);
    if (strcmp(argv[1], "files") == 0)
        return cmd_files(argc, argv);
    if (strcmp(argv[1], "settings") == 0)
        return cmd_settings(argc, argv);
    if (strcmp(argv[1], "perm") == 0)
        return cmd_perm(argc, argv);
    if (strcmp(argv[1], "volume") == 0)
        return cmd_volume(argc, argv);
    if (strcmp(argv[1], "brightness") == 0)
        return cmd_brightness(argc, argv);
    if (strcmp(argv[1], "battery") == 0)
        return cmd_battery(argc, argv);
    if (strcmp(argv[1], "storage") == 0)
        return cmd_storage(argc, argv);
    if (strcmp(argv[1], "lock") == 0)
        return cmd_lock(argc, argv);
    if (strcmp(argv[1], "dialog") == 0)
        return cmd_dialog(argc, argv);
    if (strcmp(argv[1], "id") == 0)
        return cmd_id(argc, argv);
    if (strcmp(argv[1], "onboarding") == 0)
        return cmd_onboarding(argc, argv);
    if (strcmp(argv[1], "boot-mode") == 0)
        return cmd_boot_mode(argc, argv);
    if (strcmp(argv[1], "code") == 0)
        return cmd_code(argc, argv);
    if (strcmp(argv[1], "web") == 0)
        return cmd_web(argc - 2, argv + 2);
    if (strcmp(argv[1], "browser") == 0)
        return cmd_browser(argc, argv);
    if (strcmp(argv[1], "comms") == 0)
        return cmd_comms(argc, argv);
    if (strcmp(argv[1], "camera") == 0)
        return cmd_camera(argc, argv);
    if (strcmp(argv[1], "music") == 0)
        return cmd_music(argc, argv);
    if (strcmp(argv[1], "cast") == 0)
        return cmd_cast(argc, argv);
    if (strcmp(argv[1], "net") == 0)
        return cmd_net(argc, argv);
    if (strcmp(argv[1], "bt") == 0)
        return cmd_bt(argc, argv);
    if (strcmp(argv[1], "notify") == 0)
        return cmd_notify(argc, argv);
    if (strcmp(argv[1], "screenshot") == 0)
        return cmd_screenshot(argc, argv);
    if (strcmp(argv[1], "tailscale") == 0)
        return cmd_tailscale(argc, argv);
    if (strcmp(argv[1], "time") == 0)
        return cmd_time(argc, argv);
    if (strcmp(argv[1], "tokrah") == 0)
        return cmd_tokrah(argc, argv);
    if (strcmp(argv[1], "app") == 0)
        return cmd_app(argc, argv);
    if (strcmp(argv[1], "install") == 0)
        return cmd_install(argc, argv);
    return usage();
}

/* No-args mode: the REPL. code-server spawns `sevyn` with no args
 * as its integrated terminal shell, so this must work standalone. */
static int repl(void)
{
    printf("SevynOS sevyn shell — type 'help' for commands, "
           "'exit' to quit.\n");
    char line[4096];
    for (;;) {
        printf("sevyn> ");
        fflush(stdout);
        if (!fgets(line, sizeof(line), stdin))
            break;
        /* Tokenize on whitespace (no quoting — same rule as the
         * exec bridge). */
        char *save = NULL;
        char *tok = strtok_r(line, " \t\r\n", &save);
        if (!tok)
            continue;
        if (strcmp(tok, "exit") == 0 || strcmp(tok, "quit") == 0)
            break;
        char *args[34];
        int argc = 0;
        args[argc++] = (char *)"sevyn";
        args[argc++] = tok;
        while (argc < 33 &&
               (tok = strtok_r(NULL, " \t\r\n", &save)) != NULL)
            args[argc++] = tok;
        args[argc] = NULL;
        dispatch(argc, args);
    }
    printf("\n");
    return 0;
}


/* sevyn web ... — Sevyn Browser control plane. Thin forwarder to the
 * sevyn-web CLI shim (v2/browser-webd), which owns the SEQPACKET
 * protocol to sevyn-webd. Absent shim/daemon => exit 3 + JSON, so the
 * shell falls back to its mock ("Engine preview"). */
static int cmd_web(int argc, char **argv)
{
    if (argc < 1) {
        fprintf(stderr, "usage: sevyn web <verb> [args...] (see sevyn help)\n");
        return 2;
    }
    const char *bin = env_or("SEVYN_WEB_BIN", "/usr/local/bin/sevyn-web");
    if (!getenv("SEVYN_WEBD_SOCKET"))
        setenv("SEVYN_WEBD_SOCKET", "/run/sevyn-webd.sock", 1);
    char **child = malloc(sizeof(char *) * (size_t)(argc + 2));
    if (!child) return 1;
    child[0] = (char *)bin;
    for (int i = 0; i < argc; i++) child[i + 1] = argv[i];
    child[argc + 1] = NULL;
    execv(bin, child);
    printf("{\"error\":\"daemon-not-running\"}\n");
    return 3;
}

int main(int argc, char **argv)
{
    if (argc == 1)
        return repl();
    return dispatch(argc, argv);
}
