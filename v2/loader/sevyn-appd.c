/* SevynOS v2 M3 — app daemon (sevyn-appd).
 *
 * Owns the app lifecycle after boot:
 *   - seeds the registry from pristine on first boot (registry.json
 *     missing => fresh image; a registry that exists — even an empty
 *     one — is never re-seeded, so a deleted stock app stays deleted
 *     until the user reinstalls it from pristine). On later boots it
 *     runs the loader's refresh-pristine: installed stock apps whose
 *     pristine bundle is newer (version,build) — e.g. after an OS
 *     update — are refreshed in place; never a downgrade, never a
 *     resurrection, user data under /data untouched. This is what
 *     lets a newer image Store replace an installed Store that
 *     could not update itself (the bootstrap trap),
 *   - serves the app socket /run/sevyn-apps.sock for the shell host
 *     (LIST / LAUNCH / CLOSE / FOCUS / INSTALL / UNINSTALL /
 *     REINSTALL / RESTORE / SUBSCRIBE for EVENT lines),
 *   - reads the harness control serial /dev/ttyS2 for the same verbs
 *     (replies go to the console as APPD log lines),
 *   - spawns one sevyn-rn-host process per running app (windowed,
 *     sandboxed: a crashing app never takes down the shell), reaps
 *     children, writes/removes pid files under /run/sevyn/apps, and
 *     broadcasts EVENT LAUNCHED / STOPPED / CRASHED / FOCUS /
 *     INSTALLED / UNINSTALLED to subscribers. The host is launched
 *     with --app <id> --name <name> --color <#rrggbb> --glyph <letter>
 *     [--permissions <csv>] from the registry entry. A native app
 *     (registry native=true, PR 2) is exec'd directly as its stock
 *     binary instead — argv is just the binary plus the open path,
 *     when one was given. When the native binary is missing at
 *     launch time, appd falls back to the RN host with the bundle's
 *     app.hbc, so an image without the binary still launches the
 *     app the old way.
 *   - shell components (manifest kind=shell-component + a valid
 *     slot): the host argv gains --slot <slot> --dock-position
 *     <pos>, so the bundle renders on the slot's layer-shell TOP
 *     surface instead of a window. pos is settings dockPosition
 *     (SEVYN_SETTINGS_PATH, default /data/settings.json) when
 *     valid, else the manifest dockPosition when valid, else
 *     bottom. The child's SEVYN_SLOT_READY_FILE points at
 *     /run/sevyn-shell/<slot>.ready (SEVYN_SHELL_RUN_DIR overrides
 *     the directory for tests); appd creates the directory and
 *     unlinks any stale ready file before launch, and unlinks it
 *     again when that component is reaped or appd stops, so the
 *     file's presence always means "this slot component has
 *     painted its first frame and is still the live one".
 *     Native apps never take the slot path (the loader refuses a
 *     native shell component at install).
 *   - window header opt-out (manifest "window": {"header": false}):
 *     the RN host argv gains --no-window-header, so the host asks
 *     the compositor for client-side decorations and draws none —
 *     the app owns its whole window. Absent/true keeps the
 *     compositor-drawn header. Native apps do NOT get the flag
 *     (a stock binary's argv is just binary + open path; an
 *     unknown flag could break it), so a native app declaring
 *     header:false launches with its header and appd logs that
 *     the opt-out was ignored. A native binary missing at launch
 *     falls back to the RN host and DOES get the flag. Shell
 *     components are layer surfaces (no header to opt out of), so
 *     the flag is not passed with --slot either.
 *
 * Single-instance is a per-app property (manifest/registry
 * singleInstance, default true): a single-instance app refuses a
 * second launch ("already-running"); a multi-instance app may run
 * several windows at once (Files, Terminal, Notes, Browser). The
 * first instance writes <id>.pid; later instances write
 * <id>-<pid>.pid. CLOSE closes every instance of the id; FOCUS
 * targets the most recently launched instance.
 *
 * The loader does the registry + signature work; appd forks it for
 * INSTALL / UNINSTALL / REINSTALL / RESTORE / LIST and parses the
 * list output. The host binary is forked directly for LAUNCH.
 *
 * Single-threaded poll loop; no threads. The loader runs are
 * synchronous, so the reaper (waitpid WNOHANG in the poll loop) can
 * never steal a loader child's status — but every loader run has a
 * hard deadline (LIST 10 s; install/refresh/restore/seed 30 s;
 * SEVYN_LOADER_TIMEOUT_MS overrides all of them, for tests). A
 * loader that outlives its deadline is killed (SIGTERM to its
 * process group, then SIGKILL) and the verb replies ERR loader
 * timeout: a hung loader must never hang appd or swallow a reply
 * (GF65: relay LIST got no reply at all). Captured stdout is read
 * with poll against the same deadline, never a blocking read, so a
 * loader (or a grandchild holding the pipe) cannot stall the loop
 * by keeping the pipe open.
 *
 * Socket protocol (newline-terminated ASCII, one reply per command):
 *   SUBSCRIBE            -> OK subscribed (this connection then also
 *                           receives EVENT lines)
 *   LIST                 -> APP <loader list line> ... then OK list
 *   LAUNCH <id> [path]  -> OK launched <id> / OK opened <id> /
 *                           ERR <reason> (a path is the file to open:
 *                           a fresh host starts with --open <path>;
 *                           a single-instance app that is already
 *                           running gets EVENT OPEN instead)
 *   CLOSE <id>           -> OK closed <id> / ERR not-running
 *                           (closes EVERY instance of the id)
 *   FOCUS <id>           -> OK focused <id> / ERR not-running
 *                           (broadcasts EVENT FOCUS to the most
 *                           recently launched instance)
 *   INSTALL <path>       -> OK installed <id> / ERR <reason>
 *   UNINSTALL <id>       -> OK uninstalled <id> / ERR <reason>
 *   REINSTALL <id>       -> OK reinstalled <id> / ERR <reason>
 *   RESTORE              -> OK restored / ERR <reason>
 *                           (loader refresh-pristine on demand:
 *                           refreshes newer stock and self-heals
 *                           missing stock apps)
 * Every line gets exactly one reply — unknown verbs and empty
 * lines included (ERR unknown command / ERR empty command); a
 * CRLF pair is one terminator, not a command plus an empty one.
 * Events (subscribers only):
 *   EVENT LAUNCHED <id>
 *   EVENT OPEN <id> <path>       (a file delivered to a running
 *           single-instance app — LAUNCH <id> <path> while it is
 *           already running; the target host forwards it to JS)
 *   EVENT FOCUS <id> <pid>          (the target instance's pid)
 *   EVENT STOPPED <id> <exit-code> <remaining>  (clean exit, or
 *           SIGTERM after a CLOSE request; remaining = instances of
 *           the id still running after this one exited)
 *   EVENT CRASHED <id> <exit-code|signal N> <remaining>
 *   EVENT INSTALLED <id>
 *   EVENT UNINSTALLED <id>
 *
 * Control serial (ttyS2): same verbs, one per line. Replies are
 * APPD log lines on the console (the harness reads the serial log):
 *   APPD INSTALL OK <id> / APPD INSTALL FAIL <reason>
 *   APPD UNINSTALL OK <id> / APPD UNINSTALL FAIL <reason>
 *   APPD REINSTALL OK <id> / APPD REINSTALL FAIL <reason>
 *   APPD RESTORE OK / APPD RESTORE FAIL <reason>
 *   APPD LAUNCH OK <id> / APPD LAUNCH FAIL <reason>
 *   APPD CLOSE OK <id> / APPD CLOSE FAIL <reason>
 *   APPD FOCUS OK <id> / APPD FOCUS FAIL <reason>
 *   APPD LIST <loader list line> (one per app), then APPD LIST OK
 *     (or APPD LIST FAIL <reason>)
 *   APPD SUBSCRIBE FAIL socket-only (events need a socket client)
 *   APPD PONG
 *   APPD unknown command: <verb> / APPD EMPTY FAIL empty command
 * Every control line logs exactly one reply — silence is a bug.
 *
 * Per-app logs (Sevyn Code dev loop): every launched app's
 * stdout/stderr is teed by appd to /data/logs/<id>.log
 * (SEVYN_APP_LOG_DIR override) AND to the console, so the serial
 * log keeps the host's READY lines while `sevyn app logs <id>`
 * reads the file. Logs rotate at launch past 4 MiB (<id>.log.1).
 *
 * Paths come from the environment for the host-side unit tests:
 *   SEVYN_APPS_DIR, SEVYN_PRISTINE_DIR, SEVYN_RUN_DIR,
 *   SEVYN_APP_LOG_DIR,
 *   SEVYN_LOADER (default /usr/local/bin/sevyn-loader),
 *   SEVYN_HOST (default /usr/local/bin/sevyn-rn-host),
 *   SEVYN_APPS_SOCK (default /run/sevyn-apps.sock),
 *   SEVYN_APP_CTL (default /dev/ttyS2),
 *   SEVYN_SESSION_PATH (default /data/session.json),
 *   SEVYN_SETTINGS_PATH (default /data/settings.json),
 *   SEVYN_LOADER_TIMEOUT_MS (loader deadline override, tests),
 *   SEVYN_SHELL_RUN_DIR (default /run/sevyn-shell; slot ready
 *   files live there).
 *
 * Session restore (gap unit 35): the open-app list (id + launch
 * window size, one entry per instance) is persisted atomically to
 * /data/session.json on every launch and reap. On startup, unless
 * settings sessionRestore is "0" (default ON, macOS-style reopen),
 * the saved apps are relaunched. The saved list is consumed before
 * relaunching (rewritten from the live list as each app starts), so
 * a crash during restore cannot loop. No lock/auth state is stored
 * or restored — only app ids and window sizes.
 *
 * Build: gcc, libc only. Unzip/signature work lives in the loader.
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "json.h"

#define DEFAULT_APPS_DIR "/var/lib/sevyn/apps"
#define DEFAULT_PRISTINE_DIR "/usr/share/sevyn/pristine"
#define DEFAULT_RUN_DIR "/run/sevyn/apps"
#define DEFAULT_LOADER "/usr/local/bin/sevyn-loader"
#define DEFAULT_HOST "/usr/local/bin/sevyn-rn-host"
#define DEFAULT_SOCK "/run/sevyn-apps.sock"
#define DEFAULT_CTL "/dev/ttyS2"
#define DEFAULT_LOG_DIR "/data/logs"
#define APP_LOG_ROTATE_BYTES (4 * 1024 * 1024)
#define DEFAULT_SESSION "/data/session.json"
#define DEFAULT_SETTINGS "/data/settings.json"
#define DEFAULT_SHELL_RUN_DIR "/run/sevyn-shell"
#define MAX_APPS 32
/* 64, not 16: shell verbs are one-shot connections, and on the GF65
 * ~15 launches of alive-but-black hosts exhausted 16 slots because
 * each host inherited a dup of its LAUNCH connection (no CLOEXEC,
 * no fd close in the child), so appd never saw HUP and every later
 * verb got accept-then-close with no reply. The fd hygiene below
 * (accept4 SOCK_CLOEXEC + close_range in every child) is the real
 * fix; the larger cap + idle reaping are belt and braces so a
 * burst of one-shot verbs can never wedge the daemon again. */
#define MAX_CLIENTS 64
/* A non-subscribed client idle this long is a leaked one-shot
 * connection (shell died mid-verb); reap it. Subscribers are the
 * shell's persistent EVENT connection and are exempt. */
#define CLIENT_IDLE_REAP_MS 120000
#define LINE_CAP 2048

/* Written by init when the apps dir could not be bound to the
 * persistent data disk (see sevyn-loader.c): installs there are lost
 * on the next reboot. The seed bypasses the loader's refusal with
 * SEVYN_ALLOW_VOLATILE_INSTALL; user installs stay refused. The
 * marker path is overridable for the host-side unit tests. */
#define VOLATILE_MARKER_DEFAULT "/run/sevyn-apps-volatile"

static const char *volatile_marker(void)
{
    const char *m = getenv("SEVYN_VOLATILE_MARKER");
    return (m && *m) ? m : VOLATILE_MARKER_DEFAULT;
}

static const char *g_apps_dir;
static const char *g_pristine_dir;
static const char *g_run_dir;
static const char *g_loader;
static const char *g_host;
static const char *g_sock_path;
static const char *g_ctl_path;
static const char *g_log_dir;
static int g_console_fd = -1;
static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig)
{
    (void)sig;
    g_stop = 1;
}

/* Retrying console writer (same pattern as statusd / the loader). */
static void write_all_console(const char *buf, size_t n)
{
    size_t off = 0;
    int tries = 0;
    while (off < n && tries < 50) {
        ssize_t w = write(g_console_fd, buf + off, n - off);
        if (w > 0) {
            off += (size_t)w;
            continue;
        }
        if (w < 0 && errno != EAGAIN && errno != EINTR)
            break;
        struct pollfd pfd = { .fd = g_console_fd, .events = POLLOUT };
        (void)!poll(&pfd, 1, 100);
        tries++;
    }
}

static void log_line(const char *fmt, ...)
{
    char buf[2048];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n < 0)
        return;
    if ((size_t)n >= sizeof(buf))
        n = (int)sizeof(buf) - 1;
    if (buf[n - 1] != '\n')
        buf[n++] = '\n';
    if (g_console_fd >= 0)
        write_all_console(buf, (size_t)n);
    (void)!fwrite(buf, 1, (size_t)n, stderr);
}

static char *path_join(const char *a, const char *b)
{
    size_t la = strlen(a), lb = strlen(b);
    char *out = (char *)malloc(la + lb + 2);
    if (!out)
        return NULL;
    memcpy(out, a, la);
    if (la > 0 && out[la - 1] != '/')
        out[la++] = '/';
    memcpy(out + la, b, lb + 1);
    return out;
}

static int file_exists(const char *path)
{
    struct stat st;
    return stat(path, &st) == 0;
}

static int mkdir_p(const char *path)
{
    if (path[0] == '\0')
        return 0;
    char tmp[PATH_MAX];
    size_t n = strlen(path);
    if (n >= sizeof(tmp))
        return -1;
    memcpy(tmp, path, n + 1);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0755) < 0 && errno != EEXIST)
                return -1;
            *p = '/';
        }
    }
    if (mkdir(tmp, 0755) < 0 && errno != EEXIST)
        return -1;
    return 0;
}

static int write_file(const char *path, const char *data)
{
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0)
        return -1;
    size_t len = strlen(data), off = 0;
    while (off < len) {
        ssize_t w = write(fd, data + off, len - off);
        if (w < 0) {
            if (errno == EINTR)
                continue;
            close(fd);
            return -1;
        }
        off += (size_t)w;
    }
    if (close(fd) < 0)
        return -1;
    return 0;
}

/* --- running apps --- */

struct app_proc {
    char id[65];
    pid_t pid;
    int closing; /* set when CLOSE asked for SIGTERM: a SIGTERM death
                  * after a close request is STOPPED, not CRASHED */
    /* This instance's pid file: <id>.pid for the first instance,
     * <id>-<pid>.pid for later instances of a multi-instance app.
     * Reap unlinks exactly this path. */
    char pidfile[PATH_MAX];
    int winw, winh; /* launch window size (session restore) */
    /* Shell-component slot this instance owns ("" for a normal
     * app): reap/stop unlinks <shell-run-dir>/<slot>.ready, but
     * only while no other live instance owns the same slot. */
    char slot[24];
    int log_pipe;   /* read end of the child's stdout/stderr tee,
                       -1 when the child closed its output */
    int log_fd;     /* /data/logs/<id>.log append fd, -1 on failure */
};

static struct app_proc g_apps[MAX_APPS];
static size_t g_napps = 0;

static struct app_proc *find_app(const char *id)
{
    for (size_t i = 0; i < g_napps; i++)
        if (strcmp(g_apps[i].id, id) == 0)
            return &g_apps[i];
    return NULL;
}

/* Most recently launched instance of the id (the FOCUS target). */
static struct app_proc *find_app_last(const char *id)
{
    struct app_proc *found = NULL;
    for (size_t i = 0; i < g_napps; i++)
        if (strcmp(g_apps[i].id, id) == 0)
            found = &g_apps[i];
    return found;
}

/* Instances of the id still running. */
static size_t count_app(const char *id)
{
    size_t n = 0;
    for (size_t i = 0; i < g_napps; i++)
        if (strcmp(g_apps[i].id, id) == 0)
            n++;
    return n;
}

static struct app_proc *find_app_by_pid(pid_t pid)
{
    for (size_t i = 0; i < g_napps; i++)
        if (g_apps[i].pid == pid)
            return &g_apps[i];
    return NULL;
}

static void remove_app(struct app_proc *a)
{
    size_t idx = (size_t)(a - g_apps);
    memmove(&g_apps[idx], &g_apps[idx + 1],
            (g_napps - idx - 1) * sizeof(*a));
    g_napps--;
}

/* Tee one app's output: drain its pipe (bounded per call so a
 * chatty app cannot starve the poll loop) to its log file and to
 * the console/stderr exactly as inherited stdio used to. EOF (the
 * app closed stdout/stderr but may still run) retires the pipe. */
static void drain_app_log(struct app_proc *a)
{
    if (a->log_pipe < 0)
        return;
    char buf[8192];
    size_t budget = 65536;
    while (budget > 0) {
        ssize_t n = read(a->log_pipe, buf,
                         budget < sizeof(buf) ? budget : sizeof(buf));
        if (n > 0) {
            budget -= (size_t)n;
            if (a->log_fd >= 0) {
                size_t off = 0;
                while (off < (size_t)n) {
                    ssize_t w = write(a->log_fd, buf + off,
                                      (size_t)n - off);
                    if (w < 0 && errno == EINTR)
                        continue;
                    if (w <= 0)
                        break;
                    off += (size_t)w;
                }
            }
            if (g_console_fd >= 0)
                write_all_console(buf, (size_t)n);
            (void)!fwrite(buf, 1, (size_t)n, stderr);
            continue;
        }
        if (n == 0) {
            close(a->log_pipe);
            a->log_pipe = -1;
        }
        break; /* EAGAIN: drained for now */
    }
}

static void drain_all_app_logs(void)
{
    for (size_t i = 0; i < g_napps; i++)
        drain_app_log(&g_apps[i]);
}


/* --- session restore (gap unit 35) --- */

static void session_restore(void);

static const char *session_path(void)
{
    const char *p = getenv("SEVYN_SESSION_PATH");
    return (p && *p) ? p : DEFAULT_SESSION;
}

static const char *settings_path(void)
{
    const char *p = getenv("SEVYN_SETTINGS_PATH");
    return (p && *p) ? p : DEFAULT_SETTINGS;
}

/* Persist the open-app list atomically: write a temp file in the
 * same directory, fsync, rename over the target, fsync the dir.
 * A crash mid-write leaves either the old or the new list, never a
 * torn one. Best-effort: failure is logged, never fatal. */
static void session_persist(void)
{
    const char *path = session_path();
    char tmp[PATH_MAX];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp%ld", path, (long)getpid()) >=
        (int)sizeof(tmp))
        return;
    /* Ensure the parent directory exists (fresh /data in tests). */
    char dir[PATH_MAX];
    snprintf(dir, sizeof(dir), "%s", path);
    char *slash = strrchr(dir, '/');
    if (slash && slash != dir) {
        *slash = '\0';
        mkdir_p(dir);
    }
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        log_line("APPD session persist failed: %s", strerror(errno));
        return;
    }
    FILE *f = fdopen(fd, "w");
    if (!f) {
        close(fd);
        unlink(tmp);
        return;
    }
    fprintf(f, "{\"version\":1,\"apps\":[");
    for (size_t i = 0; i < g_napps; i++) {
        char *esc = json_escape(g_apps[i].id);
        fprintf(f, "%s{\"id\":\"%s\",\"width\":%d,\"height\":%d}",
                i ? "," : "", esc ? esc : g_apps[i].id, g_apps[i].winw,
                g_apps[i].winh);
        free(esc);
    }
    fprintf(f, "]}\n");
    int ok = fflush(f) == 0 && fsync(fileno(f)) == 0;
    if (fclose(f) != 0)
        ok = 0;
    if (!ok || rename(tmp, path) != 0) {
        log_line("APPD session persist failed: %s", strerror(errno));
        unlink(tmp);
        return;
    }
    if (slash && slash != dir) {
        int dfd = open(dir, O_RDONLY | O_DIRECTORY);
        if (dfd >= 0) {
            (void)!fsync(dfd);
            close(dfd);
        }
    }
}

/* sessionRestore setting: default ON; only an explicit "0" in
 * /data/settings.json disables reopen-on-boot. */
static int session_restore_enabled(void)
{
    FILE *f = fopen(settings_path(), "r");
    if (!f)
        return 1;
    char text[65536];
    size_t len = fread(text, 1, sizeof(text) - 1, f);
    fclose(f);
    text[len] = '\0';
    char err[128];
    jval_t *root = json_parse(text, err, sizeof(err));
    if (!root)
        return 1;
    int enabled = 1;
    const char *v = json_str(json_obj_get(root, "sessionRestore"));
    if (v && strcmp(v, "0") == 0)
        enabled = 0;
    json_free(root);
    return enabled;
}

static char *pid_path(const char *id)
{
    char *dir = path_join(g_run_dir, "");
    if (!dir)
        return NULL;
    size_t n = strlen(dir) + strlen(id) + 5;
    char *full = (char *)malloc(n + 1);
    if (!full) {
        free(dir);
        return NULL;
    }
    snprintf(full, n + 1, "%s%s.pid", dir, id);
    free(dir);
    return full;
}

/* Pid file for one instance: <id>.pid for the first instance,
 * <id>-<pid>.pid for later instances of a multi-instance app. */
static char *pid_path_instance(const char *id, pid_t pid, int first)
{
    if (first)
        return pid_path(id);
    char *dir = path_join(g_run_dir, "");
    if (!dir)
        return NULL;
    size_t n = strlen(dir) + strlen(id) + 32;
    char *full = (char *)malloc(n + 1);
    if (!full) {
        free(dir);
        return NULL;
    }
    snprintf(full, n + 1, "%s%s-%ld.pid", dir, id, (long)pid);
    free(dir);
    return full;
}

/* --- clients (socket) --- */

struct client {
    int fd;
    int subscribed;
    char in[LINE_CAP];
    size_t in_len;
    int crlf_pending; /* last byte was a CR terminator: a following
                       * LF is the same CRLF line ending, not an
                       * extra empty command */
    char *out; /* pending output bytes */
    size_t out_len, out_off;
    int dead;
    long long last_activity_ms; /* accept/read time, for idle reap */
};

static struct client g_clients[MAX_CLIENTS];
static size_t g_nclients = 0;

/* Close every fd above stdio in a forked child, before exec.
 * THE appd wedge (GF65, 2026-12-28): launch/loader children used to
 * inherit the listen socket, the control serial, every client
 * connection and every app log fd. A launched host therefore held
 * a dup of the very LAUNCH connection that spawned it — the shell
 * closed its end, but appd never saw HUP while the host lived, so
 * the client slot leaked. ~15 launches of alive-but-black hosts
 * exhausted MAX_CLIENTS and every later verb (LIST included) was
 * accept-then-closed with no reply, on every build, because the
 * leaked slots were a runtime state, not a code-version state.
 * CLOEXEC on the daemon's own fds (below) plus this sweep in the
 * child make inheritance impossible regardless of which fd a
 * future change forgets to flag. Call AFTER dup2-ing the stdio
 * the child should keep (capture pipe / log tee). */
static void close_inherited_fds(void)
{
#ifdef SYS_close_range
    if (syscall(SYS_close_range, 3u, ~0u, 0) == 0)
        return;
#endif
    long maxfd = sysconf(_SC_OPEN_MAX);
    if (maxfd < 0 || maxfd > 65536)
        maxfd = 65536;
    for (long fd = 3; fd < maxfd; fd++)
        close((int)fd);
}

/* Mark a client dead (fd closed, output freed). The slot is compacted
 * out at the end of the poll iteration so the pollfd array stays
 * aligned with g_clients while the loop runs. */
static void client_close(struct client *c)
{
    if (c->fd >= 0)
        close(c->fd);
    c->fd = -1;
    free(c->out);
    c->out = NULL;
    c->out_len = c->out_off = 0;
    c->dead = 1;
}

static void compact_clients(void)
{
    size_t w = 0;
    for (size_t r = 0; r < g_nclients; r++) {
        if (!g_clients[r].dead) {
            if (w != r)
                g_clients[w] = g_clients[r];
            w++;
        }
    }
    g_nclients = w;
}

static int client_send(struct client *c, const char *data, size_t len)
{
    if (c->dead)
        return -1;
    char *nb = (char *)realloc(c->out, c->out_len + len);
    if (!nb) {
        c->dead = 1;
        return -1;
    }
    c->out = nb;
    memcpy(c->out + c->out_len, data, len);
    c->out_len += len;
    return 0;
}

static int client_send_str(struct client *c, const char *s)
{
    return client_send(c, s, strlen(s));
}

/* Broadcast an event line to subscribed clients only. */
static void broadcast_event(const char *fmt, ...)
{
    char buf[LINE_CAP];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n < 0)
        return;
    if ((size_t)n >= sizeof(buf))
        n = (int)sizeof(buf) - 1;
    for (size_t i = 0; i < g_nclients; i++) {
        if (g_clients[i].subscribed)
            client_send(&g_clients[i], buf, (size_t)n);
    }
}

/* Flush pending output for clients whose socket is writable.
 * Dead clients are skipped; compact_clients() removes them. */
static void flush_clients(void)
{
    for (size_t i = 0; i < g_nclients; i++) {
        struct client *c = &g_clients[i];
        if (c->dead)
            continue;
        if (c->out_off < c->out_len) {
            ssize_t w = write(c->fd, c->out + c->out_off,
                              c->out_len - c->out_off);
            if (w > 0) {
                c->out_off += (size_t)w;
                if (c->out_off == c->out_len) {
                    free(c->out);
                    c->out = NULL;
                    c->out_len = c->out_off = 0;
                }
            } else if (w < 0 && errno != EAGAIN && errno != EINTR) {
                client_close(c);
            }
        }
    }
}

/* --- loader invocations --- */

/* Loader deadlines. LIST is a registry read (LAUNCH goes through it
 * too), so it gets the short bound; installs and pristine refresh
 * unzip + verify bundles, so they get the long one.
 * SEVYN_LOADER_TIMEOUT_MS overrides every deadline (the host tests
 * set it small so a hung fake loader fails fast). */
#define LOADER_LIST_TIMEOUT_MS 10000
#define LOADER_LONG_TIMEOUT_MS 30000
/* run_loader return when the deadline fired and the loader was
 * killed. Distinct from -1 (could not run / died by signal) so
 * verbs can reply "loader timeout" instead of a bare rc. */
#define LOADER_RC_TIMEOUT (-2)
/* Captured stdout cap: a list line per app is a few hundred bytes;
 * a spewing loader must not grow the daemon's heap without bound.
 * Output past the cap is drained and discarded. */
#define LOADER_CAPTURE_CAP (1024 * 1024)

static long long monotonic_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int loader_timeout_ms(int default_ms)
{
    const char *env = getenv("SEVYN_LOADER_TIMEOUT_MS");
    if (env && *env) {
        char *end = NULL;
        errno = 0;
        long v = strtol(env, &end, 10);
        if (errno == 0 && end != env && *end == '\0' && v >= 1 &&
            v <= 600000)
            return (int)v;
    }
    return default_ms;
}

/* Kill a hung loader: SIGTERM its whole process group (the loader
 * runs in its own group, so grandchildren it spawned — e.g. a
 * helper holding the capture pipe — die with it), give it a short
 * grace to exit, then SIGKILL the group. Reaping is bounded too:
 * even a loader stuck in uninterruptible sleep must not hang appd
 * forever (the poll loop's reaper collects it later if it ever
 * exits). Returns 1 when the child was reaped (*status set). */
static int kill_loader(pid_t pid, int *status)
{
    kill(-pid, SIGTERM);
    kill(pid, SIGTERM);
    long long grace_end = monotonic_ms() + 250;
    for (;;) {
        pid_t r = waitpid(pid, status, WNOHANG);
        if (r == pid)
            return 1;
        if (r < 0 && errno != EINTR)
            return 0;
        if (monotonic_ms() >= grace_end)
            break;
        struct pollfd none = { .fd = -1, .events = 0 };
        (void)!poll(&none, 1, 10);
    }
    kill(-pid, SIGKILL);
    kill(pid, SIGKILL);
    long long kill_end = monotonic_ms() + 2000;
    for (;;) {
        pid_t r = waitpid(pid, status, WNOHANG);
        if (r == pid)
            return 1;
        if (r < 0 && errno != EINTR)
            return 0;
        if (monotonic_ms() >= kill_end)
            return 0;
        struct pollfd none = { .fd = -1, .events = 0 };
        (void)!poll(&none, 1, 10);
    }
}

/* Run the loader with argv (NULL-terminated, argv[0] = loader path)
 * under a hard deadline of timeout_ms (SEVYN_LOADER_TIMEOUT_MS
 * overrides). If capture is non-NULL, the loader's stdout is
 * captured into a malloc'd buffer (caller frees; NULL on failure).
 * Returns the loader's exit code, LOADER_RC_TIMEOUT when the
 * deadline fired and the loader was killed, or -1 if it could not
 * be run / died by signal / appd itself is shutting down. The
 * loader's own console logging still reaches the serial log (its
 * stderr is inherited).
 *
 * Nothing here blocks past the deadline: the capture pipe is
 * non-blocking and read via poll in short slices (so child exit is
 * noticed even while a grandchild holds the pipe open), and the
 * child is waited on with WNOHANG against the same deadline. The
 * old blocking read + waitpid let one hung loader wedge the whole
 * daemon — every later verb, LIST included, got no reply at all. */
static int run_loader(char *const argv[], char **capture, int timeout_ms)
{
    if (capture)
        *capture = NULL;
    int deadline_ms = loader_timeout_ms(timeout_ms);
    int pipefd[2] = { -1, -1 };
    if (capture) {
        if (pipe2(pipefd, O_CLOEXEC) != 0)
            return -1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        if (capture) {
            close(pipefd[0]);
            close(pipefd[1]);
        }
        return -1;
    }
    if (pid == 0) {
        /* Own session/group so a timeout kill reaches the whole
         * tree, and default signal dispositions: the inherited
         * on_signal handler would swallow the SIGTERM that is
         * supposed to stop a hung loader. */
        signal(SIGTERM, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        setsid();
        if (capture) {
            close(pipefd[0]);
            dup2(pipefd[1], STDOUT_FILENO);
            close(pipefd[1]);
        }
        close_inherited_fds();
        execv(g_loader, argv);
        _exit(127);
    }
    /* Establish the group from the parent side too: whichever of
     * setpgid/setsid wins, the group id is the child's pid, so
     * kill(-pid) works even if the deadline fires before the
     * child gets scheduled. Losing the race is fine. */
    (void)!setpgid(pid, pid);
    int pipe_open = 0;
    if (capture) {
        close(pipefd[1]);
        fcntl(pipefd[0], F_SETFL, O_NONBLOCK);
        pipe_open = 1;
    }
    char *buf = NULL;
    size_t len = 0, cap = 0;
    int discard = 0; /* capture cap hit or OOM: drain, don't store */
    int status = 0;
    int reaped = 0;
    int timed_out = 0;
    int aborted = 0; /* appd shutting down: don't wait out the loader */
    long long deadline = monotonic_ms() + deadline_ms;
    while (!reaped) {
        if (g_stop) {
            aborted = 1;
            break;
        }
        long long remaining = deadline - monotonic_ms();
        if (remaining <= 0) {
            timed_out = 1;
            break;
        }
        /* Short poll slices: wake for pipe data, but re-check the
         * child and the deadline at least every 50 ms. */
        int slice = remaining < 50 ? (int)remaining : 50;
        if (pipe_open) {
            struct pollfd pfd = { .fd = pipefd[0], .events = POLLIN };
            int pr = poll(&pfd, 1, slice);
            if (pr > 0 && (pfd.revents & (POLLIN | POLLHUP | POLLERR))) {
                /* Bounded drain per slice so a spewing loader
                 * cannot starve the deadline check. */
                size_t budget = 262144;
                while (budget > 0) {
                    char tmp[4096];
                    size_t want = budget < sizeof(tmp) ? budget
                                                       : sizeof(tmp);
                    ssize_t r = read(pipefd[0], tmp, want);
                    if (r > 0) {
                        budget -= (size_t)r;
                        if (discard)
                            continue;
                        if (len + (size_t)r > LOADER_CAPTURE_CAP) {
                            discard = 1;
                            continue;
                        }
                        if (len + (size_t)r + 1 > cap) {
                            size_t ncap = (len + (size_t)r + 1) * 2;
                            char *nb = (char *)realloc(buf, ncap);
                            if (!nb) {
                                discard = 1;
                                continue;
                            }
                            buf = nb;
                            cap = ncap;
                        }
                        memcpy(buf + len, tmp, (size_t)r);
                        len += (size_t)r;
                        continue;
                    }
                    if (r == 0) {
                        close(pipefd[0]);
                        pipe_open = 0;
                    }
                    break; /* EAGAIN: drained for now */
                }
            }
        } else {
            struct pollfd none = { .fd = -1, .events = 0 };
            (void)!poll(&none, 1, slice);
        }
        pid_t r = waitpid(pid, &status, WNOHANG);
        if (r == pid)
            reaped = 1;
        else if (r < 0 && errno != EINTR)
            break; /* already reaped elsewhere: treat as failure */
    }
    if (timed_out || aborted) {
        log_line("APPD loader %s %s after %d ms (pid %ld), killing it",
                 argv[1] ? argv[1] : "?",
                 timed_out ? "timed out" : "aborted for shutdown",
                 deadline_ms, (long)pid);
        (void)kill_loader(pid, &status);
        if (pipe_open)
            close(pipefd[0]);
        free(buf);
        return timed_out ? LOADER_RC_TIMEOUT : -1;
    }
    if (pipe_open) {
        /* Child exited: take whatever is already in the pipe, but
         * never wait for EOF — a grandchild may hold the write end
         * open long after the loader itself is done. */
        for (;;) {
            char tmp[4096];
            ssize_t r = read(pipefd[0], tmp, sizeof(tmp));
            if (r <= 0)
                break;
            if (discard || len + (size_t)r > LOADER_CAPTURE_CAP) {
                discard = 1;
                continue;
            }
            if (len + (size_t)r + 1 > cap) {
                size_t ncap = (len + (size_t)r + 1) * 2;
                char *nb = (char *)realloc(buf, ncap);
                if (!nb) {
                    discard = 1;
                    continue;
                }
                buf = nb;
                cap = ncap;
            }
            memcpy(buf + len, tmp, (size_t)r);
            len += (size_t)r;
        }
        close(pipefd[0]);
    }
    if (!reaped) {
        free(buf);
        return -1;
    }
    if (capture) {
        if (discard) {
            /* Truncated capture (cap or OOM): never present a
             * partial list as complete — that reads as "apps
             * missing from the registry". Fail the run instead. */
            free(buf);
            *capture = NULL;
            return -1;
        } else {
            if (!buf)
                buf = strdup("");
            if (buf)
                buf[len] = '\0';
            *capture = buf;
        }
    }
    if (WIFEXITED(status))
        return WEXITSTATUS(status);
    return -1;
}

/* List installed apps via the loader. Returns a malloc'd buffer of
 * "id|name|version|color|glyph|system=..|protected=..|perms=..|key=.."
 * lines (caller frees), or NULL on failure (*rc_out, when given,
 * carries the loader rc — LOADER_RC_TIMEOUT included — so callers
 * can tell "loader hung" from "app not installed"). */
static char *loader_list(int *rc_out)
{
    char *argv[] = { (char *)g_loader, "list", NULL };
    char *out = NULL;
    int rc = run_loader(argv, &out, LOADER_LIST_TIMEOUT_MS);
    if (rc_out)
        *rc_out = rc;
    if (rc != 0) {
        free(out);
        return NULL;
    }
    return out ? out : strdup("");
}

/* Find one app's list line by id. Returns a malloc'd copy of the line
 * (without the newline), or NULL when not installed / the loader
 * failed (*rc_out distinguishes the two). */
static char *loader_list_one(const char *id, int *rc_out)
{
    char *list = loader_list(rc_out);
    if (!list)
        return NULL;
    char *found = NULL;
    char *save = NULL;
    for (char *line = strtok_r(list, "\n", &save); line;
         line = strtok_r(NULL, "\n", &save)) {
        size_t idlen = strlen(id);
        if (strncmp(line, id, idlen) == 0 && line[idlen] == '|') {
            found = strdup(line);
            break;
        }
    }
    free(list);
    return found;
}

/* Extract one |-separated field (0-based) from a list line. */
static void list_line_field(const char *line, int want, char *out,
                            size_t outcap)
{
    out[0] = '\0';
    int field = 0;
    const char *p = line;
    for (;;) {
        const char *bar = strchr(p, '|');
        size_t n = bar ? (size_t)(bar - p) : strlen(p);
        if (field == want) {
            if (n >= outcap)
                n = outcap - 1;
            memcpy(out, p, n);
            out[n] = '\0';
            return;
        }
        if (!bar)
            return;
        p = bar + 1;
        field++;
    }
}

/* Extract the perms= field (csv) from a list line. Empty string when
 * the app has no permissions. */
static void list_line_perms(const char *line, char *out, size_t outcap)
{
    out[0] = '\0';
    const char *p = strstr(line, "|perms=");
    if (!p)
        return;
    p += 7;
    const char *e = strchr(p, '|');
    size_t n = e ? (size_t)(e - p) : strlen(p);
    if (n >= outcap)
        n = outcap - 1;
    memcpy(out, p, n);
    out[n] = '\0';
}

/* The single= field from a list line: 1 = single-instance (default
 * when the field is absent — old registry entries), 0 =
 * multi-instance. */
static int list_line_single(const char *line)
{
    const char *p = strstr(line, "|single=");
    if (!p)
        return 1;
    return p[8] != '0';
}

/* The native= field (stock binary path) from a list line. Empty
 * string when the app is not native — the field is absent on old
 * lines and on every non-native entry. */
static void list_line_native(const char *line, char *out, size_t outcap)
{
    out[0] = '\0';
    const char *p = strstr(line, "|native=");
    if (!p)
        return;
    p += 8;
    const char *e = strchr(p, '|');
    size_t n = e ? (size_t)(e - p) : strlen(p);
    if (n >= outcap)
        n = outcap - 1;
    memcpy(out, p, n);
    out[n] = '\0';
}

/* --- app lifecycle --- */

/* Read + parse an installed app's manifest.json. NULL on any
 * failure (missing file, bad JSON); the caller json_free()s.
 * Manifests are a few KB; cap the read so a bloated file cannot
 * grow the daemon's heap. A truncated read fails the parse and
 * the caller falls back to its default. */
static jval_t *read_manifest(const char *id)
{
    char *dir = path_join(g_apps_dir, id);
    if (!dir)
        return NULL;
    size_t n = strlen(dir) + 16;
    char *path = (char *)malloc(n + 1);
    if (!path) {
        free(dir);
        return NULL;
    }
    snprintf(path, n + 1, "%s/manifest.json", dir);
    free(dir);
    FILE *f = fopen(path, "r");
    free(path);
    if (!f)
        return NULL;
    char text[65536];
    size_t len = fread(text, 1, sizeof(text) - 1, f);
    fclose(f);
    text[len] = '\0';
    char err[128];
    return json_parse(text, err, sizeof(err));
}

/* Shell-component slots + dock positions (the loader's manifest
 * validation carries the same slot list; the lock slot is never
 * replaceable and so never appears here). appd re-validates on
 * its own: the manifest on disk was validated at install, but a
 * hand-edited one must never launch a bogus surface. */
static int valid_slot(const char *slot)
{
    static const char *slots[] = {
        "dock", "top-bar", "launcher", "control-center",
        "notification-center", "desktop-widget", NULL
    };
    if (!slot)
        return 0;
    for (int i = 0; slots[i]; i++)
        if (strcmp(slot, slots[i]) == 0)
            return 1;
    return 0;
}

static int valid_dock_position(const char *pos)
{
    return pos && (strcmp(pos, "bottom") == 0 ||
                   strcmp(pos, "left") == 0 ||
                   strcmp(pos, "right") == 0);
}

static const char *shell_run_dir(void)
{
    const char *p = getenv("SEVYN_SHELL_RUN_DIR");
    return (p && *p) ? p : DEFAULT_SHELL_RUN_DIR;
}

/* <shell-run-dir>/<slot>.ready into buf; 0 on overflow. */
static int slot_ready_path(const char *slot, char *buf, size_t cap)
{
    int n = snprintf(buf, cap, "%s/%s.ready", shell_run_dir(), slot);
    return n >= 0 && (size_t)n < cap;
}

/* Another live instance already owns this slot (a duplicate
 * slot launch: the ready file belongs to the live owner, so a
 * launch/reap of the other instance must not unlink it). */
static int slot_has_live_owner(const char *slot,
                               const struct app_proc *except)
{
    for (size_t i = 0; i < g_napps; i++) {
        if (&g_apps[i] == except)
            continue;
        if (strcmp(g_apps[i].slot, slot) == 0)
            return 1;
    }
    return 0;
}

/* Unlink a slot's ready file when its owner goes away (reap /
 * appd stop): the file must never outlive the component that
 * painted, or the shell would trust a dead dock's proof. */
static void unlink_slot_ready(const char *slot)
{
    char path[PATH_MAX];
    if (slot[0] && slot_ready_path(slot, path, sizeof(path)))
        unlink(path);
}

/* Shell-component launch facts from the manifest: kind + slot +
 * dock position. Returns 1 (filling slot_out/pos_out) only for
 * kind=shell-component with a valid slot; anything else is a
 * normal app launch. The position resolves settings-first:
 * settings dockPosition (the user's live choice) when valid,
 * else the manifest dockPosition when valid, else bottom. */
static int manifest_slot(const char *id, char *slot_out,
                         size_t slot_cap, char *pos_out,
                         size_t pos_cap)
{
    jval_t *root = read_manifest(id);
    if (!root)
        return 0;
    const char *kind = json_str(json_obj_get(root, "kind"));
    const char *slot = json_str(json_obj_get(root, "slot"));
    if (!kind || strcmp(kind, "shell-component") != 0 ||
        !valid_slot(slot)) {
        json_free(root);
        return 0;
    }
    snprintf(slot_out, slot_cap, "%s", slot);
    const char *manifest_pos =
        json_str(json_obj_get(root, "dockPosition"));
    snprintf(pos_out, pos_cap, "%s",
             valid_dock_position(manifest_pos) ? manifest_pos
                                               : "bottom");
    json_free(root);
    /* Settings override: the user's dockPosition choice wins
     * over the component's declared default. */
    FILE *f = fopen(settings_path(), "r");
    if (f) {
        char text[65536];
        size_t len = fread(text, 1, sizeof(text) - 1, f);
        fclose(f);
        text[len] = '\0';
        char err[128];
        jval_t *settings = json_parse(text, err, sizeof(err));
        if (settings) {
            const char *settings_pos =
                json_str(json_obj_get(settings, "dockPosition"));
            if (valid_dock_position(settings_pos))
                snprintf(pos_out, pos_cap, "%s", settings_pos);
            json_free(settings);
        }
    }
    return 1;
}

/* Optional per-app launch window from the bundle manifest ("window":
 * {"width": <n>, "height": <n>}). Returns 1 and fills *w and *h when the
 * manifest carries a usable window; 0 otherwise, leaving the 800x500
 * default in place. The manifest on disk is the one the loader
 * validated at install, but the range check here stands on its own so
 * a hand-edited manifest can never launch a 0px or absurd window.
 * Missing file, bad JSON, missing/non-object window, or an
 * out-of-range dimension all fall back silently to the default. */
static int manifest_window(const char *id, int *w, int *h)
{
    jval_t *root = read_manifest(id);
    if (!root)
        return 0;
    int ok = 0;
    const jval_t *win = json_obj_get(root, "window");
    if (win && win->type == J_OBJ) {
        const jval_t *jw = json_obj_get(win, "width");
        const jval_t *jh = json_obj_get(win, "height");
        if (jw && jw->type == J_NUM && jh && jh->type == J_NUM) {
            int width = (int)jw->number;
            int height = (int)jh->number;
            if (width >= 100 && width <= 4096 && height >= 100 &&
                height <= 4096) {
                *w = width;
                *h = height;
                ok = 1;
            }
        }
    }
    json_free(root);
    return ok;
}

/* Window-header opt-out from the bundle manifest ("window":
 * {"header": false}). Returns 1 only when header is explicitly
 * false; absent window/header, header:true, a non-object window,
 * or a non-bool header all keep the compositor-drawn header (the
 * loader refuses a malformed window block at install, but the
 * check here stands on its own for a hand-edited manifest: only
 * an explicit false removes the header). */
static int manifest_no_window_header(const char *id)
{
    jval_t *root = read_manifest(id);
    if (!root)
        return 0;
    int no_header = 0;
    const jval_t *win = json_obj_get(root, "window");
    if (win && win->type == J_OBJ) {
        const jval_t *header = json_obj_get(win, "header");
        if (header && header->type == J_BOOL && !header->boolean)
            no_header = 1;
    }
    json_free(root);
    return no_header;
}

/* PWA start URL from the bundle manifest ("pwa": {"startUrl": …},
 * Add to Dock). The loader validated https + scope at install;
 * appd re-validates the https shape here so a hand-edited manifest
 * can never make a launch open an arbitrary scheme. Returns 1 and
 * fills out when usable. */
static int manifest_pwa_start_url(const char *id, char *out, size_t cap)
{
    jval_t *root = read_manifest(id);
    if (!root)
        return 0;
    int ok = 0;
    const jval_t *pwa = json_obj_get(root, "pwa");
    if (pwa && pwa->type == J_OBJ) {
        const char *start = json_str(json_obj_get(pwa, "startUrl"));
        if (start && strncmp(start, "https://", 8) == 0 &&
            strlen(start) > 8 && strlen(start) < cap) {
            ok = 1;
            for (const char *q = start; *q; q++)
                if ((unsigned char)*q <= ' ' || *q == '"' ||
                    *q == '\\' || *q == 0x7f)
                    ok = 0;
            if (ok)
                snprintf(out, cap, "%s", start);
        }
    }
    json_free(root);
    return ok;
}

/* Launch an app. On success returns 0 and the pid is recorded; on
 * failure returns -1 with err set. A single-instance app refuses a
 * second launch; a multi-instance app may launch again. With a
 * non-empty path, the fresh host starts with --open <path> so it
 * opens that file; a single-instance app that is already running
 * instead gets the file as EVENT OPEN, and *opened is set to 1. */
static int launch_app(const char *id, const char *path, int *opened,
                      char *err, size_t errcap)
{
    int list_rc = 0;
    char *line = loader_list_one(id, &list_rc);
    if (!line) {
        /* A hung/failed loader is not "not installed": say which,
         * or a wedged registry reads as every app deleted. */
        snprintf(err, errcap, "%s",
                 list_rc == LOADER_RC_TIMEOUT ? "loader timeout"
                 : list_rc != 0               ? "loader error"
                                              : "not-installed");
        return -1;
    }
    int single = list_line_single(line);
    if (single && find_app(id)) {
        free(line);
        if (path && path[0]) {
            broadcast_event("EVENT OPEN %s %s\n", id, path);
            log_line("APPD opened %s in %s (already running)", path, id);
            if (opened)
                *opened = 1;
            return 0;
        }
        snprintf(err, errcap, "already-running");
        return -1;
    }
    /* PWA (Add to Dock): a fresh launch with no explicit path
     * opens the manifest startUrl in its own Browser window. An
     * already-running PWA keeps the already-running reply above
     * (the shell focuses it; no navigation reset). */
    char pwa_url[2048] = "";
    if ((!path || !path[0]) &&
        manifest_pwa_start_url(id, pwa_url, sizeof(pwa_url)))
        path = pwa_url;
    int first = find_app(id) == NULL;
    char perms[512];
    list_line_perms(line, perms, sizeof(perms));
    char native_bin[1024];
    list_line_native(line, native_bin, sizeof(native_bin));
    char app_name[65], app_color[16], app_glyph[8];
    list_line_field(line, 1, app_name, sizeof(app_name));
    list_line_field(line, 3, app_color, sizeof(app_color));
    list_line_field(line, 4, app_glyph, sizeof(app_glyph));
    free(line);
    if (g_napps >= MAX_APPS) {
        snprintf(err, errcap, "too-many-apps");
        return -1;
    }
    /* Native app (PR 2): exec the stock binary directly. When it is
     * missing at launch time, fall back to the RN host with the
     * bundle's app.hbc, so an image without the binary still launches
     * the app the old way. */
    int use_native = native_bin[0] != '\0';
    if (use_native && !file_exists(native_bin)) {
        log_line("APPD native binary missing for %s (%s), falling back "
                 "to RN host",
                 id, native_bin);
        use_native = 0;
    }
    char *hbc = NULL;
    if (!use_native) {
        char *bundle = path_join(g_apps_dir, id);
        if (!bundle) {
            snprintf(err, errcap, "out of memory");
            return -1;
        }
        size_t n = strlen(bundle) + 9;
        hbc = (char *)malloc(n + 1);
        if (!hbc) {
            free(bundle);
            snprintf(err, errcap, "out of memory");
            return -1;
        }
        snprintf(hbc, n + 1, "%s/app.hbc", bundle);
        free(bundle);
        if (!file_exists(hbc)) {
            free(hbc);
            snprintf(err, errcap, "no app.hbc");
            return -1;
        }
    }
    /* Per-app launch window (manifest "window", else 800x500):
     * Tokrah declares 480x800 (portrait); every other app keeps the
     * default. Read here, before fork, so the child only formats. */
    int winw = 800, winh = 500;
    char winw_buf[16], winh_buf[16];
    if (!use_native)
        manifest_window(id, &winw, &winh);
    /* Phone guest (GF65 2026-12-27): SEVYN_APP_WINDOW_WIDTH/
     * HEIGHT overrides every launch size so the same bundles
     * open fullscreen-responsive at 384x832 instead of an
     * 800x500 desktop window that does not fit the phone
     * display. Unset on desktop: manifest/default unchanged. */
    {
        const char *ew = getenv("SEVYN_APP_WINDOW_WIDTH");
        const char *eh = getenv("SEVYN_APP_WINDOW_HEIGHT");
        int pw = ew ? atoi(ew) : 0;
        int ph = eh ? atoi(eh) : 0;
        if (pw >= 100 && pw <= 4096 && ph >= 100 && ph <= 4096) {
            winw = pw;
            winh = ph;
        }
    }
    snprintf(winw_buf, sizeof(winw_buf), "%d", winw);
    snprintf(winh_buf, sizeof(winh_buf), "%d", winh);
    /* Shell component (kind=shell-component + valid slot): the
     * host renders on the slot's layer surface instead of a
     * window. Read before fork, like the window size. Native
     * apps never take this path (the loader refuses a native
     * shell component); a native binary missing at launch falls
     * back to the RN host above and DOES take it, so the
     * component still gets its slot surface. The ready file is
     * prepared here too: directory created, stale proof from a
     * previous instance unlinked (unless another live instance
     * owns the slot — then the file is that owner's live proof,
     * and the duplicate launch is logged for the shell to
     * resolve). */
    char slot[24] = "";
    char dock_pos[16] = "bottom";
    char ready_path[PATH_MAX] = "";
    int is_slot = 0;
    if (!use_native &&
        manifest_slot(id, slot, sizeof(slot), dock_pos,
                      sizeof(dock_pos))) {
        is_slot = 1;
        if (!slot_ready_path(slot, ready_path, sizeof(ready_path)))
            ready_path[0] = '\0';
        mkdir_p(shell_run_dir());
        if (slot_has_live_owner(slot, NULL))
            log_line("APPD slot %s already owned by a live instance "
                     "(launching %s anyway)",
                     slot, id);
        else if (ready_path[0])
            unlink(ready_path);
    }
    /* Window-header opt-out (manifest window.header=false): the
     * RN host argv gains --no-window-header. Read before fork,
     * like the window size. Native launches never get the flag
     * (the stock binary's argv is binary + open path; an unknown
     * flag could break it) and slot components are layer
     * surfaces with no header to remove — both log the ignored
     * opt-out instead of silently dropping it. A native binary
     * missing at launch already fell back to the RN host above,
     * so that launch DOES get the flag. */
    int no_window_header = manifest_no_window_header(id);
    if (no_window_header && use_native)
        log_line("APPD %s declares window.header=false but is "
                 "native; keeping its window header (native "
                 "binaries do not take --no-window-header)",
                 id);
    else if (no_window_header && is_slot)
        log_line("APPD %s declares window.header=false but is a "
                 "shell component (layer surface, no window "
                 "header); flag not passed",
                 id);
    /* Per-app log tee: pipe the child's stdout/stderr through
     * appd to /data/logs/<id>.log + console (drain_app_log).
     * Best-effort: if the log dir/file or pipe cannot be created
     * the child keeps inherited stdio — logging never blocks a
     * launch. Rotate a grown log at launch (<id>.log.1). */
    int log_pipe[2] = { -1, -1 };
    int log_fd = -1;
    {
        mkdir_p(g_log_dir);
        char log_path[PATH_MAX];
        if (snprintf(log_path, sizeof(log_path), "%s/%s.log",
                     g_log_dir, id) < (int)sizeof(log_path)) {
            struct stat lst;
            if (stat(log_path, &lst) == 0 &&
                lst.st_size > APP_LOG_ROTATE_BYTES) {
                char old_path[PATH_MAX];
                if (snprintf(old_path, sizeof(old_path), "%s.1",
                             log_path) < (int)sizeof(old_path))
                    rename(log_path, old_path);
            }
            log_fd = open(log_path,
                          O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC,
                          0644);
        }
        if (log_fd >= 0 && pipe(log_pipe) == 0) {
            fcntl(log_pipe[0], F_SETFL, O_NONBLOCK);
            fcntl(log_pipe[0], F_SETFD, FD_CLOEXEC);
            fcntl(log_pipe[1], F_SETFD, FD_CLOEXEC);
        } else {
            if (log_pipe[0] >= 0)
                close(log_pipe[0]);
            if (log_pipe[1] >= 0)
                close(log_pipe[1]);
            log_pipe[0] = log_pipe[1] = -1;
            if (log_fd >= 0) {
                close(log_fd);
                log_fd = -1;
            }
        }
    }
    /* Block the daemon's shutdown signals around fork: the child
     * inherits the parent's SIGTERM/SIGINT handler (on_signal, which
     * only sets g_stop) until it resets them below, so a CLOSE
     * landing between fork and execv has its SIGTERM swallowed by
     * the handler and the host runs on with no STOPPED ever — the
     * section-9 flake (LAUNCH files then CLOSE with no READY wait;
     * m11/m13: "files stopped after close saw []"). Blocking here
     * makes the signal stay pending until the child has reset its
     * dispositions to default, so it is fatal wherever it lands. */
    sigset_t block, oldmask;
    sigemptyset(&block);
    sigaddset(&block, SIGTERM);
    sigaddset(&block, SIGINT);
    if (sigprocmask(SIG_BLOCK, &block, &oldmask) != 0) {
        if (log_pipe[0] >= 0)
            close(log_pipe[0]);
        if (log_pipe[1] >= 0)
            close(log_pipe[1]);
        if (log_fd >= 0)
            close(log_fd);
        free(hbc);
        snprintf(err, errcap, "sigprocmask failed: %s", strerror(errno));
        return -1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        sigprocmask(SIG_SETMASK, &oldmask, NULL);
        if (log_pipe[0] >= 0)
            close(log_pipe[0]);
        if (log_pipe[1] >= 0)
            close(log_pipe[1]);
        if (log_fd >= 0)
            close(log_fd);
        free(hbc);
        snprintf(err, errcap, "fork failed: %s", strerror(errno));
        return -1;
    }
    if (pid == 0) {
        /* Child: default dispositions, then restore the mask — a
         * SIGTERM pending from the blocked window is now fatal,
         * before or after execv. Its own session; stdio goes
         * through the log tee pipe, so the host's logLine output
         * reaches both the serial log and /data/logs/<id>.log. The argument list is built, not
         * hard-coded per branch, so the optional --open <path>
         * (open-with) appends in one place. The order matches the
         * old execl calls exactly. */
        signal(SIGTERM, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        sigprocmask(SIG_SETMASK, &oldmask, NULL);
        setsid();
        if (log_pipe[1] >= 0) {
            /* stdout+stderr into the tee pipe; line-buffered
             * consumers see output as appd drains it. */
            dup2(log_pipe[1], STDOUT_FILENO);
            dup2(log_pipe[1], STDERR_FILENO);
            close(log_pipe[0]);
            close(log_pipe[1]);
            if (log_fd >= 0)
                close(log_fd);
        }
        /* Never inherit appd's sockets/clients/log fds (see
         * close_inherited_fds): a host holding its own LAUNCH
         * connection leaks the client slot for its whole life. */
        close_inherited_fds();
        const char *argv[32];
        int ai = 0;
        if (use_native) {
            /* Native app: just the binary plus the open path as its
             * single positional argument (sevyn-browser treats it as
             * a URL). No RN-host flags: the binary does not take
             * them. */
            argv[ai++] = native_bin;
            if (path && path[0])
                argv[ai++] = path;
            argv[ai] = NULL;
            unsetenv("SEVYN_SLOT_READY_FILE");
            execv(native_bin, (char *const *)argv);
        } else {
            argv[ai++] = g_host;
            argv[ai++] = "--bundle";
            argv[ai++] = hbc;
            argv[ai++] = "--width";
            argv[ai++] = winw_buf;
            argv[ai++] = "--height";
            argv[ai++] = winh_buf;
            argv[ai++] = "--app";
            argv[ai++] = id;
            argv[ai++] = "--name";
            argv[ai++] = app_name;
            argv[ai++] = "--color";
            argv[ai++] = app_color;
            argv[ai++] = "--glyph";
            argv[ai++] = app_glyph;
            if (perms[0]) {
                argv[ai++] = "--permissions";
                argv[ai++] = perms;
            }
            if (no_window_header && !is_slot)
                argv[ai++] = "--no-window-header";
            if (is_slot) {
                argv[ai++] = "--slot";
                argv[ai++] = slot;
                argv[ai++] = "--dock-position";
                argv[ai++] = dock_pos;
                /* First-frame proof target (the host writes it
                 * after its first commit). Set only for the slot
                 * child; cleared below for every other launch so
                 * a stale inherited value can never leak into a
                 * normal app. */
                if (ready_path[0])
                    setenv("SEVYN_SLOT_READY_FILE", ready_path, 1);
                else
                    unsetenv("SEVYN_SLOT_READY_FILE");
            } else {
                unsetenv("SEVYN_SLOT_READY_FILE");
            }
            if (path && path[0]) {
                argv[ai++] = "--open";
                argv[ai++] = path;
            }
            argv[ai] = NULL;
            execv(g_host, (char *const *)argv);
        }
        _exit(127);
    }
    /* Parent: restore the mask at once — the block spans fork only,
     * so a shutdown SIGTERM is never delayed past this point. */
    sigprocmask(SIG_SETMASK, &oldmask, NULL);
    free(hbc);
    if (log_pipe[1] >= 0)
        close(log_pipe[1]); /* parent keeps the read end only */
    struct app_proc *a = &g_apps[g_napps++];
    snprintf(a->id, sizeof(a->id), "%s", id);
    a->pid = pid;
    a->closing = 0;
    a->winw = winw;
    a->winh = winh;
    snprintf(a->slot, sizeof(a->slot), "%s", is_slot ? slot : "");
    a->log_pipe = log_pipe[0];
    a->log_fd = log_fd;
    if (log_fd >= 0) {
        char hdr[160];
        int hn = snprintf(hdr, sizeof(hdr),
                          "--- %s launched (pid %ld) ---\n", id,
                          (long)pid);
        if (hn > 0)
            (void)!write(log_fd, hdr, (size_t)hn);
    }
    char *pp = pid_path_instance(id, pid, first);
    if (pp) {
        snprintf(a->pidfile, sizeof(a->pidfile), "%s", pp);
        char pidbuf[32];
        snprintf(pidbuf, sizeof(pidbuf), "%ld\n", (long)pid);
        write_file(pp, pidbuf);
        free(pp);
    } else {
        a->pidfile[0] = '\0';
    }
    if (use_native)
        log_line("APPD launched %s (native %s, pid %ld)", id, native_bin,
                 (long)pid);
    else if (is_slot)
        log_line("APPD launched %s slot=%s position=%s (pid %ld)", id,
                 slot, dock_pos, (long)pid);
    else
        log_line("APPD launched %s (pid %ld)", id, (long)pid);
    broadcast_event("EVENT LAUNCHED %s\n", id);
    session_persist();
    return 0;
}

/* Stop Chromium when the Browser app closes (M13): the `sevyn
 * browser` CLI writes "pid=<n>" + "gpu=..." to /data/chromium.state
 * at launch, and the Browser app is Chromium's only owner — so any
 * close path other than the in-app X (which calls `browser quit`
 * itself) left Chromium running with no window. Same effect as
 * `sevyn browser quit`, best-effort: a missing state file, a dead
 * pid, or a parse failure is silently ignored. The path honours
 * SEVYN_CHROMIUM_STATE, as the CLI does. */
#define CHROMIUM_STATE "/data/chromium.state"

static void browser_quit_best_effort(void)
{
    const char *path = getenv("SEVYN_CHROMIUM_STATE");
    if (!path || !*path)
        path = CHROMIUM_STATE;
    FILE *f = fopen(path, "r");
    if (!f)
        return;
    char line[128];
    pid_t pid = -1;
    while (fgets(line, sizeof(line), f)) {
        if (strncmp(line, "pid=", 4) == 0) {
            pid = (pid_t)atoi(line + 4);
            break;
        }
    }
    fclose(f);
    if (pid > 0)
        kill(pid, SIGTERM); /* dead pid: ESRCH, ignored */
}

/* Close an app: SIGTERM every running instance of the id (a
 * multi-instance app closes all its windows). Returns 0 when at
 * least one instance was signalled. */
static int close_app(const char *id, char *err, size_t errcap)
{
    size_t n = 0;
    for (size_t i = 0; i < g_napps; i++) {
        if (strcmp(g_apps[i].id, id) != 0)
            continue;
        if (kill(g_apps[i].pid, SIGTERM) != 0) {
            snprintf(err, errcap, "kill failed: %s", strerror(errno));
            return -1;
        }
        g_apps[i].closing = 1;
        log_line("APPD closing %s (pid %ld)", id, (long)g_apps[i].pid);
        n++;
    }
    if (n == 0) {
        snprintf(err, errcap, "not-running");
        return -1;
    }
    if (strcmp(id, "browser") == 0)
        browser_quit_best_effort();
    return 0;
}

/* Focus an app: broadcast EVENT FOCUS to the most recently launched
 * instance so its host raises its window. Returns 0 on success. */
static int focus_app(const char *id, char *err, size_t errcap)
{
    struct app_proc *a = find_app_last(id);
    if (!a) {
        snprintf(err, errcap, "not-running");
        return -1;
    }
    broadcast_event("EVENT FOCUS %s %ld\n", id, (long)a->pid);
    log_line("APPD focusing %s (pid %ld)", id, (long)a->pid);
    return 0;
}

/* Reap exited children. Called from the poll loop. */
static void reap_children(void)
{
    int status = 0;
    pid_t pid;
    while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
        struct app_proc *a = find_app_by_pid(pid);
        if (!a)
            continue; /* a loader child reaped elsewhere: not ours */
        char id[65];
        snprintf(id, sizeof(id), "%s", a->id);
        int was_closing = a->closing;
        char pidfile[PATH_MAX];
        snprintf(pidfile, sizeof(pidfile), "%s", a->pidfile);
        char slot[24];
        snprintf(slot, sizeof(slot), "%s", a->slot);
        /* Final drain: the child's last output (crash reason,
         * goodbye line) must land in the log before we close it. */
        drain_app_log(a);
        if (a->log_pipe >= 0)
            close(a->log_pipe);
        if (a->log_fd >= 0)
            close(a->log_fd);
        remove_app(a);
        if (pidfile[0])
            unlink(pidfile);
        /* The slot's first-frame proof dies with its owner
         * (unless a duplicate instance still owns the slot). */
        if (slot[0] && !slot_has_live_owner(slot, NULL))
            unlink_slot_ready(slot);
        /* Remaining instances of this id after this one exited. */
        size_t remaining = count_app(id);
        session_persist();
        if (WIFEXITED(status)) {
            int code = WEXITSTATUS(status);
            if (code == 0) {
                log_line("APP STOPPED %s %d", id, code);
                broadcast_event("EVENT STOPPED %s %d %zu\n", id, code,
                                remaining);
            } else {
                log_line("APP CRASHED %s %d", id, code);
                broadcast_event("EVENT CRASHED %s %d %zu\n", id, code,
                                remaining);
            }
        } else if (WIFSIGNALED(status)) {
            int sig = WTERMSIG(status);
            if (was_closing && sig == SIGTERM) {
                /* Asked to close: a SIGTERM death is a clean stop. */
                log_line("APP STOPPED %s signal %d", id, sig);
                broadcast_event("EVENT STOPPED %s signal %d %zu\n", id,
                                sig, remaining);
            } else {
                log_line("APP CRASHED %s signal %d", id, sig);
                broadcast_event("EVENT CRASHED %s signal %d %zu\n", id,
                                sig, remaining);
            }
        }
    }
}

/* --- command handling --- */

/* Run one verb. `reply` is called with the reply line for socket
 * clients (NULL for control-serial callers, whose replies go to the
 * console instead). Returns nothing; the verb's outcome is in the
 * reply. */
typedef void (*reply_fn)(void *ctx, const char *line);

static void run_verb(const char *verb_line, reply_fn reply, void *ctx,
                     int from_ctl)
{
    char line[LINE_CAP];
    /* Leading blanks are not part of the verb. An empty or
     * all-blank line still gets a reply: a caller waiting on one
     * must never hang on silence (the relay LIST failure mode). */
    while (*verb_line == ' ' || *verb_line == '\t')
        verb_line++;
    snprintf(line, sizeof(line), "%s", verb_line);
    char err[256];
    char out[LINE_CAP];
    if (line[0] == '\0') {
        if (from_ctl)
            log_line("APPD EMPTY FAIL empty command");
        else if (reply)
            reply(ctx, "ERR empty command\n");
        return;
    }
    /* Split verb + arg (space or tab separated). */
    char *sp = line;
    while (*sp && *sp != ' ' && *sp != '\t')
        sp++;
    char *arg = NULL;
    if (*sp) {
        *sp = '\0';
        arg = sp + 1;
        while (*arg == ' ' || *arg == '\t')
            arg++;
        if (!*arg)
            arg = NULL;
    }

    if (strcmp(line, "PING") == 0) {
        if (from_ctl)
            log_line("APPD PONG");
        else if (reply)
            reply(ctx, "OK pong\n");
        return;
    }
    if (strcmp(line, "SUBSCRIBE") == 0) {
        if (from_ctl) {
            /* Events go to socket subscribers; the control serial
             * has no event stream. Say so — this used to be the
             * one verb that answered with silence. */
            log_line("APPD SUBSCRIBE FAIL socket-only");
        } else if (reply) {
            /* Mark the calling client subscribed. The ctx is the
             * client pointer; see handle_client_line. */
            struct client *c = (struct client *)ctx;
            c->subscribed = 1;
            reply(ctx, "OK subscribed\n");
            /* First subscriber is the shell at login: reopen the
             * saved session now that the desktop is up (once). */
            session_restore();
        }
        return;
    }
    if (strcmp(line, "LIST") == 0) {
        int list_rc = 0;
        char *list = loader_list(&list_rc);
        if (!list) {
            const char *why = list_rc == LOADER_RC_TIMEOUT
                                  ? "loader timeout"
                                  : "loader error";
            if (from_ctl)
                log_line("APPD LIST FAIL %s", why);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR %s\n", why);
                reply(ctx, out);
            }
            return;
        }
        if (from_ctl) {
            char *save = NULL;
            for (char *l = strtok_r(list, "\n", &save); l;
                 l = strtok_r(NULL, "\n", &save))
                log_line("APPD LIST %s", l);
            log_line("APPD LIST OK");
        } else if (reply) {
            char *save = NULL;
            for (char *l = strtok_r(list, "\n", &save); l;
                 l = strtok_r(NULL, "\n", &save)) {
                int n = snprintf(out, sizeof(out), "APP %s\n", l);
                if (n >= (int)sizeof(out)) {
                    /* Truncated: force a newline terminator so the
                     * next APP line cannot be concatenated onto this
                     * one (a missing terminator once swallowed the
                     * messages line whole). */
                    out[sizeof(out) - 2] = '\n';
                    out[sizeof(out) - 1] = '\0';
                }
                reply(ctx, out);
            }
            reply(ctx, "OK list\n");
        }
        free(list);
        return;
    }
    if (strcmp(line, "LAUNCH") == 0) {
        if (!arg) {
            if (from_ctl)
                log_line("APPD LAUNCH FAIL usage");
            else if (reply)
                reply(ctx, "ERR usage: LAUNCH <id> [path]\n");
            return;
        }
        /* LAUNCH <id> [path]: the id is the first word; the rest is
         * the file to open. A path may contain spaces, so it is the
         * whole remainder, not one word. */
        char id[65];
        const char *path = NULL;
        char *sp = strchr(arg, ' ');
        if (sp) {
            size_t idlen = (size_t)(sp - arg);
            if (idlen >= sizeof(id)) {
                if (from_ctl)
                    log_line("APPD LAUNCH FAIL id too long");
                else if (reply)
                    reply(ctx, "ERR id too long\n");
                return;
            }
            memcpy(id, arg, idlen);
            id[idlen] = '\0';
            path = sp + 1;
            while (*path == ' ')
                path++;
            if (!*path)
                path = NULL;
        } else {
            snprintf(id, sizeof(id), "%s", arg);
        }
        /* The path is a file to open (absolute) or an http(s) URL
         * to open (a captive-portal sign-in page launchApp hands
         * to the Browser). Either way: no newline (the protocol
         * is newline-terminated, and EVENT OPEN carries it
         * verbatim), a URL carries no whitespace at all, and it
         * must leave room in the event line ("EVENT OPEN <id>
         * <path>\n" fits in LINE_CAP). */
        int is_url = path && (strncmp(path, "http://", 7) == 0 ||
                              strncmp(path, "https://", 8) == 0);
        if (path &&
            ((!is_url && path[0] != '/') ||
             (is_url && (strchr(path, ' ') || strchr(path, '\t'))) ||
             strchr(path, '\n') || strchr(path, '\r') ||
             strlen(path) > (size_t)(LINE_CAP - 80))) {
            if (from_ctl)
                log_line("APPD LAUNCH FAIL bad path");
            else if (reply)
                reply(ctx, "ERR bad path\n");
            return;
        }
        int opened = 0;
        if (launch_app(id, path, &opened, err, sizeof(err)) == 0) {
            if (from_ctl)
                log_line("APPD LAUNCH OK %s", id);
            else if (reply) {
                snprintf(out, sizeof(out), "OK %s %s\n",
                         opened ? "opened" : "launched", id);
                reply(ctx, out);
            }
        } else {
            if (from_ctl)
                log_line("APPD LAUNCH FAIL %s %s", id, err);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR %s\n", err);
                reply(ctx, out);
            }
        }
        return;
    }
    if (strcmp(line, "CLOSE") == 0) {
        if (!arg) {
            if (from_ctl)
                log_line("APPD CLOSE FAIL usage");
            else if (reply)
                reply(ctx, "ERR usage: CLOSE <id>\n");
            return;
        }
        if (close_app(arg, err, sizeof(err)) == 0) {
            if (from_ctl)
                log_line("APPD CLOSE OK %s", arg);
            else if (reply) {
                snprintf(out, sizeof(out), "OK closed %s\n", arg);
                reply(ctx, out);
            }
        } else {
            if (from_ctl)
                log_line("APPD CLOSE FAIL %s %s", arg, err);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR %s\n", err);
                reply(ctx, out);
            }
        }
        return;
    }
    if (strcmp(line, "FOCUS") == 0) {
        if (!arg) {
            if (from_ctl)
                log_line("APPD FOCUS FAIL usage");
            else if (reply)
                reply(ctx, "ERR usage: FOCUS <id>\n");
            return;
        }
        if (focus_app(arg, err, sizeof(err)) == 0) {
            if (from_ctl)
                log_line("APPD FOCUS OK %s", arg);
            else if (reply) {
                snprintf(out, sizeof(out), "OK focused %s\n", arg);
                reply(ctx, out);
            }
        } else {
            if (from_ctl)
                log_line("APPD FOCUS FAIL %s %s", arg, err);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR %s\n", err);
                reply(ctx, out);
            }
        }
        return;
    }
    if (strcmp(line, "INSTALL") == 0 || strcmp(line, "UNINSTALL") == 0 ||
        strcmp(line, "REINSTALL") == 0) {
        if (!arg) {
            if (from_ctl)
                log_line("APPD %s FAIL usage", line);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR usage: %.16s <arg>\n", line);
                reply(ctx, out);
            }
            return;
        }
        const char *what = line;
        char *argv[4];
        argv[0] = (char *)g_loader;
        if (strcmp(line, "INSTALL") == 0) {
            argv[1] = "install";
            argv[2] = arg;
        } else if (strcmp(line, "UNINSTALL") == 0) {
            argv[1] = "uninstall";
            argv[2] = arg;
        } else {
            argv[1] = "reinstall";
            argv[2] = arg;
        }
        argv[3] = NULL;
        int rc = run_loader(argv, NULL, LOADER_LONG_TIMEOUT_MS);
        const char *id_for_event = arg;
        char idbuf[65];
        if (strcmp(line, "INSTALL") == 0) {
            /* The id is inside the bundle; read it back from the
             * registry listing by bundle name is unreliable, so the
             * event carries the bundle path's basename instead. The
             * shell re-LISTs after an install anyway. */
            const char *base = strrchr(arg, '/');
            base = base ? base + 1 : arg;
            snprintf(idbuf, sizeof(idbuf), "%s", base);
            size_t bl = strlen(idbuf);
            if (bl > 6 && strcmp(idbuf + bl - 6, ".sevyn") == 0)
                idbuf[bl - 6] = '\0';
            id_for_event = idbuf;
        }
        if (rc == 0) {
            if (from_ctl)
                log_line("APPD %s OK %s", what, arg);
            else if (reply) {
                snprintf(out, sizeof(out), "OK %s %s\n",
                         strcmp(what, "INSTALL") == 0
                             ? "installed"
                             : strcmp(what, "UNINSTALL") == 0
                                   ? "uninstalled"
                                   : "reinstalled",
                         arg);
                reply(ctx, out);
            }
            if (strcmp(what, "INSTALL") == 0)
                broadcast_event("EVENT INSTALLED %s\n", id_for_event);
            else if (strcmp(what, "UNINSTALL") == 0)
                broadcast_event("EVENT UNINSTALLED %s\n", id_for_event);
            else
                broadcast_event("EVENT INSTALLED %s\n", id_for_event);
        } else {
            if (from_ctl)
                log_line("APPD %s FAIL %s %s rc=%d", what, arg,
                         rc == LOADER_RC_TIMEOUT ? "loader timeout"
                                                 : "loader error",
                         rc);
            else if (reply) {
                if (rc == LOADER_RC_TIMEOUT)
                    snprintf(out, sizeof(out), "ERR loader timeout\n");
                else
                    snprintf(out, sizeof(out), "ERR loader rc=%d\n", rc);
                reply(ctx, out);
            }
        }
        return;
    }
    if (strcmp(line, "RESTORE") == 0) {
        /* On-demand pristine refresh: the loader's
         * refresh-pristine refreshes newer stock and self-heals
         * stock apps missing from the registry. This is the
         * recovery verb for a registry that lost its stock apps
         * without a reboot (boot already runs the same refresh).
         * Like the boot refresh, the volatile-install refusal is
         * bypassed: restoring stock into a volatile apps dir is
         * harmless (it re-seeds next boot), and refusing would
         * leave the user with no apps at all. */
        if (arg) {
            if (from_ctl)
                log_line("APPD RESTORE FAIL usage");
            else if (reply)
                reply(ctx, "ERR usage: RESTORE\n");
            return;
        }
        char *argv[] = { (char *)g_loader, "refresh-pristine", NULL };
        setenv("SEVYN_ALLOW_VOLATILE_INSTALL", "1", 1);
        int rc = run_loader(argv, NULL, LOADER_LONG_TIMEOUT_MS);
        unsetenv("SEVYN_ALLOW_VOLATILE_INSTALL");
        if (rc == 0) {
            if (from_ctl)
                log_line("APPD RESTORE OK");
            else if (reply)
                reply(ctx, "OK restored\n");
        } else {
            if (from_ctl)
                log_line("APPD RESTORE FAIL %s rc=%d",
                         rc == LOADER_RC_TIMEOUT ? "loader timeout"
                                                 : "loader error",
                         rc);
            else if (reply) {
                if (rc == LOADER_RC_TIMEOUT)
                    snprintf(out, sizeof(out), "ERR loader timeout\n");
                else
                    snprintf(out, sizeof(out), "ERR loader rc=%d\n", rc);
                reply(ctx, out);
            }
        }
        return;
    }
    if (from_ctl)
        log_line("APPD unknown command: %s", line);
    else if (reply)
        reply(ctx, "ERR unknown command\n");
}

static void socket_reply(void *ctx, const char *line)
{
    client_send_str((struct client *)ctx, line);
}

/* Relaunch the apps saved in the session file (gap unit 35).
 * Called once at startup after the pristine seed. The saved list
 * is consumed first (persist rewrites it from the live list as
 * each app launches), so a crash mid-restore cannot relaunch the
 * same set forever; an app that crashes on restore is reaped and
 * dropped from the list. Unknown/uninstalled ids are skipped. */
static void session_restore(void)
{
    static int done = 0;
    if (done)
        return;
    done = 1;
    if (!session_restore_enabled()) {
        log_line("APPD session restore disabled by setting");
        return;
    }
    FILE *f = fopen(session_path(), "r");
    if (!f)
        return;
    char text[65536];
    size_t len = fread(text, 1, sizeof(text) - 1, f);
    fclose(f);
    text[len] = '\0';
    char err[128];
    jval_t *root = json_parse(text, err, sizeof(err));
    if (!root) {
        log_line("APPD session file unreadable, skipping restore");
        return;
    }
    const jval_t *apps = json_obj_get(root, "apps");
    char ids[MAX_APPS][65];
    size_t n = 0;
    if (apps && apps->type == J_ARR) {
        for (size_t i = 0; i < apps->len && n < MAX_APPS; i++) {
            const char *id =
                json_str(json_obj_get(apps->items[i], "id"));
            if (id && *id && strlen(id) < sizeof(ids[0]))
                snprintf(ids[n++], sizeof(ids[0]), "%s", id);
        }
    }
    json_free(root);
    if (n == 0)
        return;
    log_line("APPD restoring session (%zu apps)", n);
    session_persist(); /* consume: live list is empty right now */
    for (size_t i = 0; i < n; i++) {
        char lerr[256];
        int opened = 0;
        if (launch_app(ids[i], NULL, &opened, lerr, sizeof(lerr)) != 0)
            log_line("APPD session restore skipped %s: %s", ids[i], lerr);
    }
}

/* --- first-boot seed --- */

static int cmp_str(const void *a, const void *b)
{
    /* qsort hands us pointers to the array elements (char *), so
     * dereference once to get the strings. */
    return strcmp(*(char *const *)a, *(char *const *)b);
}

static void seed_from_pristine(void)
{
    char *reg = path_join(g_apps_dir, "registry.json");
    if (reg && file_exists(reg)) {
        free(reg);
        /* Not a fresh image: never re-seed (deleted stays deleted),
         * but refresh installed stock apps the image now carries
         * newer — the OS-update path, Store included. */
        setenv("SEVYN_ALLOW_VOLATILE_INSTALL", "1", 1);
        char *argv[] = { (char *)g_loader, "refresh-pristine", NULL };
        int rc = run_loader(argv, NULL, LOADER_LONG_TIMEOUT_MS);
        unsetenv("SEVYN_ALLOW_VOLATILE_INSTALL");
        log_line("APPD pristine refresh rc=%d", rc);
        return;
    }
    free(reg);
    if (mkdir_p(g_apps_dir) != 0) {
        log_line("APPD seed failed: cannot create %s", g_apps_dir);
        return;
    }
    DIR *d = opendir(g_pristine_dir);
    if (!d) {
        log_line("APPD seed: no pristine dir %s", g_pristine_dir);
        return;
    }
    /* Collect *.sevyn names, sorted for a deterministic boot order. */
    char *names[256];
    size_t n = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL && n < 256) {
        size_t l = strlen(de->d_name);
        if (l > 6 && strcmp(de->d_name + l - 6, ".sevyn") == 0)
            names[n++] = strdup(de->d_name);
    }
    closedir(d);
    qsort(names, n, sizeof(char *), cmp_str);
    /* The seed runs the loader's install, which refuses while the
     * apps dir is volatile - but seeding pristine stock apps into a
     * volatile dir is harmless (they re-seed every boot anyway), so
     * allow it for the seed only. User installs stay refused. */
    setenv("SEVYN_ALLOW_VOLATILE_INSTALL", "1", 1);
    size_t seeded = 0;
    for (size_t i = 0; i < n; i++) {
        char *bundle = path_join(g_pristine_dir, names[i]);
        char *argv[] = { (char *)g_loader, "install", bundle, NULL };
        int rc = bundle ? run_loader(argv, NULL, LOADER_LONG_TIMEOUT_MS)
                        : -1;
        if (rc == 0) {
            log_line("APPD seeded %s", names[i]);
            seeded++;
        } else {
            log_line("APPD seed failed %s rc=%d", names[i], rc);
        }
        free(bundle);
        if (rc == LOADER_RC_TIMEOUT || g_stop) {
            /* A loader that hangs on one bundle will hang on the
             * rest: stop seeding instead of stalling boot for
             * deadline x bundles. appd still comes up and answers
             * verbs (RESTORE retries the refresh on demand). */
            log_line("APPD seed aborted after %s (%zu/%zu seeded)",
                     names[i], seeded, n);
            break;
        }
    }
    for (size_t i = 0; i < n; i++)
        free(names[i]);
    unsetenv("SEVYN_ALLOW_VOLATILE_INSTALL");
    log_line("APPD seed complete (%zu bundles)", n);
}

/* Heal installed bundle modes from before the loader normalized
 * them: mkdtemp left app dirs 0700 root and bundle zips written by
 * Python zipfile carry 0600 entries unzip preserves, so
 * manifest.json/app.hbc/assets landed 0600 root and unprivileged
 * daemons (webd/sevyn-web reading browser/app.hbc for PWA Add to
 * Dock) got Permission denied. Bundle content is signed public
 * code; heal only the bundle surface of each installed app — the
 * app dir, manifest.json, app.hbc, and assets/** — never anything
 * else an app may have written. Dirs 0755, files gain read (0644,
 * or 0755 when already executable). Symlinks untouched. */
static void normalize_bundle_path(const char *path, const char *app)
{
    struct stat st;
    if (!path || lstat(path, &st) != 0)
        return;
    if (S_ISDIR(st.st_mode)) {
        if ((st.st_mode & 0777) != 0755 && chmod(path, 0755) == 0)
            log_line("APPD normalized bundle dir mode %s", app);
        DIR *d = opendir(path);
        if (!d)
            return;
        struct dirent *de;
        while ((de = readdir(d)) != NULL) {
            if (de->d_name[0] == '.')
                continue;
            char *child = path_join(path, de->d_name);
            normalize_bundle_path(child, app);
            free(child);
        }
        closedir(d);
    } else if (S_ISREG(st.st_mode)) {
        mode_t want = (st.st_mode & 0111) ? 0755 : 0644;
        if ((st.st_mode & 0777) != want && chmod(path, want) == 0)
            log_line("APPD normalized bundle file mode %s", app);
    }
}

static void normalize_app_dir_modes(void)
{
    DIR *d = opendir(g_apps_dir);
    if (!d)
        return;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.')
            continue;
        char *dir = path_join(g_apps_dir, de->d_name);
        struct stat st;
        if (dir && stat(dir, &st) == 0 && S_ISDIR(st.st_mode)) {
            if ((st.st_mode & 0777) != 0755) {
                if (chmod(dir, 0755) == 0)
                    log_line("APPD normalized app dir mode %s",
                             de->d_name);
                else
                    log_line("APPD chmod %s failed: %s", dir,
                             strerror(errno));
            }
            const char *bundle_files[] = { "manifest.json", "app.hbc",
                                           "assets" };
            for (size_t i = 0; i < 3; i++) {
                char *child = path_join(dir, bundle_files[i]);
                normalize_bundle_path(child, de->d_name);
                free(child);
            }
        }
        free(dir);
    }
    closedir(d);
}

/* --- main loop --- */

int main(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    g_apps_dir = getenv("SEVYN_APPS_DIR");
    if (!g_apps_dir || !*g_apps_dir)
        g_apps_dir = DEFAULT_APPS_DIR;
    g_pristine_dir = getenv("SEVYN_PRISTINE_DIR");
    if (!g_pristine_dir || !*g_pristine_dir)
        g_pristine_dir = DEFAULT_PRISTINE_DIR;
    g_run_dir = getenv("SEVYN_RUN_DIR");
    if (!g_run_dir || !*g_run_dir)
        g_run_dir = DEFAULT_RUN_DIR;
    g_loader = getenv("SEVYN_LOADER");
    if (!g_loader || !*g_loader)
        g_loader = DEFAULT_LOADER;
    g_host = getenv("SEVYN_HOST");
    if (!g_host || !*g_host)
        g_host = DEFAULT_HOST;
    g_sock_path = getenv("SEVYN_APPS_SOCK");
    if (!g_sock_path || !*g_sock_path)
        g_sock_path = DEFAULT_SOCK;
    g_ctl_path = getenv("SEVYN_APP_CTL");
    if (!g_ctl_path || !*g_ctl_path)
        g_ctl_path = DEFAULT_CTL;
    g_log_dir = getenv("SEVYN_APP_LOG_DIR");
    if (!g_log_dir || !*g_log_dir)
        g_log_dir = DEFAULT_LOG_DIR;

    g_console_fd = open("/dev/console", O_WRONLY | O_NONBLOCK | O_CLOEXEC);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);

    if (mkdir_p(g_apps_dir) != 0 || mkdir_p(g_run_dir) != 0) {
        log_line("APPD cannot create dirs: %s", strerror(errno));
        return 1;
    }

    if (file_exists(volatile_marker()))
        log_line("APPD WARNING: apps dir is volatile (data disk not "
                 "mounted) - installed apps will NOT survive a reboot");

    seed_from_pristine();
    normalize_app_dir_modes();

    /* Listen socket. */
    unlink(g_sock_path);
    int listen_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (listen_fd < 0) {
        log_line("APPD socket failed: %s", strerror(errno));
        return 1;
    }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(g_sock_path) >= sizeof(addr.sun_path)) {
        log_line("APPD socket path too long");
        return 1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", g_sock_path);
    if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        log_line("APPD bind failed: %s", strerror(errno));
        return 1;
    }
    if (listen(listen_fd, MAX_CLIENTS) != 0) {
        log_line("APPD listen failed: %s", strerror(errno));
        return 1;
    }
    fcntl(listen_fd, F_SETFL, O_NONBLOCK);

    /* Control serial (read-only). Missing on the host test rig until
     * the harness creates it — retry for a while, then run without
     * it (the socket still serves the shell). */
    int ctl_fd = -1;
    for (int i = 0; i < 50 && ctl_fd < 0 && !g_stop; i++) {
        ctl_fd = open(g_ctl_path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
        if (ctl_fd < 0)
            usleep(100 * 1000);
    }
    if (ctl_fd < 0)
        log_line("APPD no control serial %s: %s (socket only)",
                 g_ctl_path, strerror(errno));

    log_line("APPD ready sock=%s ctl=%s", g_sock_path,
             ctl_fd >= 0 ? g_ctl_path : "(none)");

    char ctl_buf[LINE_CAP];
    size_t ctl_len = 0;
    int ctl_crlf_pending = 0; /* CR seen: a following LF is the
                               * same CRLF terminator, not an
                               * extra empty command */

    while (!g_stop) {
        struct pollfd pfds[2 + MAX_CLIENTS + MAX_APPS];
        int nfds = 0;
        pfds[nfds].fd = listen_fd;
        pfds[nfds].events = POLLIN;
        nfds++;
        if (ctl_fd >= 0) {
            pfds[nfds].fd = ctl_fd;
            pfds[nfds].events = POLLIN;
            nfds++;
        }
        for (size_t i = 0; i < g_nclients; i++) {
            pfds[nfds].fd = g_clients[i].fd;
            pfds[nfds].events = POLLIN;
            if (g_clients[i].out_off < g_clients[i].out_len)
                pfds[nfds].events |= POLLOUT;
            nfds++;
        }
        size_t napps_polled = g_napps;
        for (size_t i = 0; i < g_napps; i++) {
            pfds[nfds].fd = g_apps[i].log_pipe;
            pfds[nfds].events = POLLIN;
            nfds++;
        }
        int r = poll(pfds, (nfds_t)nfds, 100);
        if (r < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        /* Clients accepted below were NOT in this poll() set: their
         * pfds slots (idx + i for i >= nclients_polled) were never
         * written by poll(), so reading revents there is uninitialized
         * stack — stale POLLHUP bits can spuriously close a fresh
         * connection before it is ever read (this killed the shell's
         * socket LAUNCH in v2-m3 CI run 42362154681 while the control
         * serial path worked). Only service the clients that were
         * polled; new ones are read on the next iteration (<=100ms). */
        size_t nclients_polled = g_nclients;
        int idx = 0;
        /* Listener. */
        if (pfds[idx].revents & POLLIN) {
            for (;;) {
                /* SOCK_CLOEXEC: a client fd must never leak into a
                 * launched host (the slot-leak wedge). The child
                 * sweep is the second line of defence. */
                int cfd = accept4(listen_fd, NULL, NULL,
                                  SOCK_CLOEXEC | SOCK_NONBLOCK);
                if (cfd < 0)
                    break;
                if (g_nclients >= MAX_CLIENTS) {
                    log_line("APPD client table full (%d), refusing",
                             MAX_CLIENTS);
                    close(cfd);
                    continue;
                }
                struct client *c = &g_clients[g_nclients++];
                memset(c, 0, sizeof(*c));
                c->fd = cfd;
                c->last_activity_ms = monotonic_ms();
            }
        }
        idx++;
        /* Control serial. */
        if (ctl_fd >= 0 && idx < nfds && (pfds[idx].revents & POLLIN)) {
            char tmp[1024];
            ssize_t nread = read(ctl_fd, tmp, sizeof(tmp));
            if (nread > 0) {
                for (ssize_t i = 0; i < nread; i++) {
                    char ch = tmp[i];
                    if (ch == '\n' && ctl_crlf_pending) {
                        ctl_crlf_pending = 0;
                        continue; /* second half of a CRLF */
                    }
                    ctl_crlf_pending = (ch == '\r');
                    if (ch == '\n' || ch == '\r') {
                        /* Dispatch even when empty: every line
                         * logs a reply, empty ones included. */
                        ctl_buf[ctl_len] = '\0';
                        run_verb(ctl_buf, NULL, NULL, 1);
                        ctl_len = 0;
                    } else if (ctl_len + 1 < sizeof(ctl_buf)) {
                        ctl_buf[ctl_len++] = ch;
                    }
                }
            }
        }
        if (ctl_fd >= 0)
            idx++;
        /* Clients. The pollfd array was built from g_clients in the
         * same order, and closing only marks a slot dead (no shifting),
         * so pfds[idx + i] stays aligned with g_clients[i] — but only
         * for the clients that were polled (i < nclients_polled).
         * Clients accepted this iteration are skipped here and read
         * next iteration; their pfds slots hold stale revents. */
        for (size_t i = 0; i < nclients_polled; i++) {
            struct client *c = &g_clients[i];
            if (c->dead)
                continue;
            short revents = pfds[idx + (int)i].revents;
            if (revents & (POLLERR | POLLHUP | POLLNVAL)) {
                client_close(c);
                continue;
            }
            if (revents & POLLIN) {
                char tmp[1024];
                ssize_t nread = read(c->fd, tmp, sizeof(tmp));
                if (nread <= 0) {
                    if (nread < 0 && (errno == EAGAIN || errno == EINTR)) {
                        /* try again next loop */
                    } else {
                        client_close(c);
                        continue;
                    }
                } else {
                    c->last_activity_ms = monotonic_ms();
                    for (ssize_t j = 0; j < nread; j++) {
                        char ch = tmp[j];
                        if (ch == '\n' && c->crlf_pending) {
                            c->crlf_pending = 0;
                            continue; /* second half of a CRLF */
                        }
                        c->crlf_pending = (ch == '\r');
                        if (ch == '\n' || ch == '\r') {
                            /* Dispatch even when empty: every
                             * line gets exactly one reply. */
                            c->in[c->in_len] = '\0';
                            /* SUBSCRIBE needs the client pointer
                             * as ctx; other verbs ignore ctx. */
                            run_verb(c->in, socket_reply, c, 0);
                            c->in_len = 0;
                        } else if (c->in_len + 1 < sizeof(c->in)) {
                            c->in[c->in_len++] = ch;
                        }
                    }
                }
            }
        }
        /* App log pipes: only the instances polled above (a launch
         * during client service shifts g_apps; its pipe is drained
         * next iteration, <=100ms later). drain is non-blocking
         * and bounded, and revents only gate the wakeup — draining
         * unconditionally also covers POLLHUP-with-data. */
        (void)napps_polled;
        drain_all_app_logs();
        flush_clients();
        /* Reap leaked one-shot clients (connected, never finished,
         * peer gone without HUP reaching us). Subscribers exempt;
         * a client with a partial line or pending reply gets the
         * full idle window from its last read either way. */
        {
            long long now = monotonic_ms();
            for (size_t i = 0; i < g_nclients; i++) {
                struct client *c = &g_clients[i];
                if (!c->dead && !c->subscribed &&
                    now - c->last_activity_ms > CLIENT_IDLE_REAP_MS) {
                    log_line("APPD reaping idle client fd=%d", c->fd);
                    client_close(c);
                }
            }
        }
        compact_clients();
        reap_children();
    }

    log_line("APPD stopping");
    for (size_t i = 0; i < g_napps; i++) {
        kill(g_apps[i].pid, SIGTERM);
        /* No reap follows a stop: drop each slot's ready proof
         * here so it cannot outlive the component. */
        unlink_slot_ready(g_apps[i].slot);
    }
    close(listen_fd);
    unlink(g_sock_path);
    if (ctl_fd >= 0)
        close(ctl_fd);
    return 0;
}

