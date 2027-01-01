/* sevyn-webd supervisor: control plane + tab process management.
 *
 * The supervisor never touches WPE. It owns the unix socket, the
 * persistent store, the tab table and frame forwarding; each tab is
 * a child process (tab_wpe.c, or tab_stub.c in the test build) that
 * owns one WebKitWebView. See README.md for the frame path and
 * CONTRACT.md for the verb shapes returned here.
 */
#define _GNU_SOURCE
#include "json.h"
#include "pwa.h"
#include "pwa_catalog.h"
#include "proto.h"
#include "store.h"
#include "tab.h"
#include "util.h"

#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <pwd.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef SEVYN_WEBD_ENGINE
#define SEVYN_WEBD_ENGINE "wpe-webkit"
#endif
#ifndef SEVYN_WEBD_VERSION
#define SEVYN_WEBD_VERSION "2.58.0"
#endif

#define MAX_TABS 64
#define MAX_CLIENTS 64
#define MAX_FRAME_OWNERS 4

typedef struct {
    char *id;
    char *owner;              /* app id owning this tab: "browser" or pwa-* */
    bool active;              /* active within its owner only */
    Json *state;              /* TabState, contract shape */
    pid_t pid;                /* -1 when crashed/closed */
    int fd;                   /* child socketpair, -1 when crashed */
    bool is_private;
    bool closing;             /* intentional close: reap silently */
    int width, height;
    double scale;
    int err_fd;               /* tab/helper stderr pipe, -1 none */
    char *err_buf;            /* partial stderr line */
    size_t err_len, err_cap;
    long frames_dropped;      /* no host subscribed: released at once */
    int respawns_without_ready; /* capped auto-respawn (navigate) */
} Tab;

typedef struct {
    int fd;
    bool subscriber;          /* frame/event channel (host) */
    char *tab_filter;         /* NULL = all tabs */
} Client;

typedef struct {
    Tab *tab;
    long seq;
    int owners[MAX_FRAME_OWNERS];   /* subscriber fds owing a release */
    int n_owners;
    int acks_left;
} FrameRecord;

typedef struct {
    int fd;
    char *text;
} QueuedPacket;

/* Pending file-chooser (upload) request held by a tab process.
 * The tab owns the WebKitFileChooserRequest; the supervisor tracks
 * it so the shell can list/resolve it (`file-chooser` /
 * `file-chooser-resolve` verbs) and so tab close/crash clears it. */
typedef struct {
    char *id;                 /* fc-<tab pid>-<seq> (stub: fc-stub-1) */
    Tab *tab;                 /* owning tab (cleared before free) */
    char *host;
    bool multiple;
    Json *accept;             /* [mime|".ext", …] */
} PendingChooser;

static Store *g_store;
static char *g_state_dir;
static Tab *g_tabs[MAX_TABS];
static int g_n_tabs;
static Client g_clients[MAX_CLIENTS];
static int g_n_clients;
static FrameRecord *g_frames;
static int g_n_frames, g_cap_frames;
static Json *g_downloads;                 /* runtime only */
static unsigned long g_tab_seq;
static long g_req_seq;
static int g_wake_r = -1, g_wake_w = -1;
static volatile sig_atomic_t g_shutdown;
static volatile sig_atomic_t g_shutdown_sig;

/* Pending synchronous reply from a tab (find/reader/pwa-manifest). */
static struct {
    Tab *tab;
    long req;
    Json *result;             /* result object, or NULL */
    char *error;
    bool done;
} g_wait;

static QueuedPacket g_queue[64];
static int g_n_queue;
static PendingChooser *g_choosers;
static int g_n_choosers, g_cap_choosers;

/* Pending passkey (WebAuthn) ceremony parked by a tab process.
 * The tab's injected navigator.credentials bridge posts the
 * ceremony request; the supervisor parks it here so the Browser
 * app can show the consent prompt, run `sevyn passkey create|get`
 * (keys live in the CLI's store, never in the tab or here), and
 * resolve with the finished credential JSON. Mirrors the
 * file-chooser parking above. */
typedef struct {
    char *id;                 /* pk-<tab pid>-<seq> */
    Tab *tab;                 /* owning tab (cleared before free) */
    char *kind;               /* "create" | "get" */
    Json *request;            /* {origin,rpId,challenge,...} */
} PendingPasskey;

static PendingPasskey *g_passkeys;
static int g_n_passkeys, g_cap_passkeys;


/* Drop root to the dedicated browser user before owning any socket,
 * state, tab, or WebKit helper process. WebKit's Bubblewrap sandbox
 * is built for an unprivileged session user with a runtime dir and
 * session bus; running webd as root made the web process abort
 * before its first frame on the GF65 (both HTTP and HTTPS blank).
 * The sandbox stays ON — this only gives it the environment it
 * expects. Supplementary groups come from /etc/group (render/video
 * for the DRM render node). */
static int drop_to_user(const char *name)
{
    struct passwd *pw = getpwnam(name);
    if (!pw) {
        fprintf(stderr, "sevyn-webd: user %s not found in passwd\n", name);
        return -1;
    }
    if (getuid() == pw->pw_uid && getgid() == pw->pw_gid)
        return 0;
    if (getuid() != 0) {
        fprintf(stderr, "sevyn-webd: cannot drop to %s (not root, uid=%d)\n",
                name, (int)getuid());
        return -1;
    }
    if (initgroups(name, pw->pw_gid) != 0 || setgid(pw->pw_gid) != 0 ||
        setuid(pw->pw_uid) != 0) {
        perror("sevyn-webd: privilege drop");
        return -1;
    }
    if (getuid() != pw->pw_uid || geteuid() != pw->pw_uid ||
        getgid() != pw->pw_gid || getegid() != pw->pw_gid) {
        fprintf(stderr, "sevyn-webd: privilege drop to %s did not stick\n",
                name);
        return -1;
    }
    setenv("USER", name, 1);
    setenv("LOGNAME", name, 1);
    if (pw->pw_dir && *pw->pw_dir && !getenv("HOME"))
        setenv("HOME", pw->pw_dir, 1);
    return 0;
}

static void log_msg(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "sevyn-webd: ");
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    va_end(ap);
}

static void set_nonblock(int fd)
{
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0)
        fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    int buf = 4 * 1024 * 1024;
    setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &buf, sizeof(buf));
    setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &buf, sizeof(buf));
}

/* Send, waiting briefly if the peer's buffer is full. Control and
 * frame-header packets are small; a stuck peer must not wedge the
 * supervisor for long. */
static int send_packet_retry(int fd, const Json *msg, const int *fds, int n_fds)
{
    for (int attempt = 0; attempt < 20; attempt++) {
        if (webd_send_packet(fd, msg, fds, n_fds) == 0)
            return 0;
        if (errno != EAGAIN && errno != EWOULDBLOCK)
            return -1;
        struct pollfd pfd = { .fd = fd, .events = POLLOUT };
        poll(&pfd, 1, 50);
    }
    return -1;
}

static Tab *find_tab(const char *id)
{
    if (!id)
        return NULL;
    for (int i = 0; i < g_n_tabs; i++)
        if (strcmp(g_tabs[i]->id, id) == 0)
            return g_tabs[i];
    return NULL;
}

/* Per-app tab ownership (GF65 2026-12-29): Browser and every
 * PWA window share this daemon, but never each other's tabs.
 * A tab belongs to exactly one owner app id ("browser" or a
 * pwa-* id); listing, active-tab selection and file choosers
 * are scoped to the owner. Each owner also gets its own
 * persistent WebKit profile (Falcon keeps the legacy profile/,
 * PWAs get profiles/<app-id>/), so PWA logins persist across
 * restarts without sharing cookies/storage between apps.
 * Navigation state must never leak between windows: opening
 * Facebook used to repoint the YouTube and Office windows at
 * facebook.com because every window adopted the one global
 * active tab. */
static bool owner_valid(const char *owner)
{
    if (!owner || !*owner || strlen(owner) > 128)
        return false;
    for (const char *q = owner; *q; q++)
        if (!((*q >= 'a' && *q <= 'z') || (*q >= '0' && *q <= '9') ||
              *q == '-' || *q == '.'))
            return false;
    return true;
}

static Tab *active_tab_for(const char *owner)
{
    Tab *last = NULL;
    for (int i = 0; i < g_n_tabs; i++) {
        if (owner && strcmp(g_tabs[i]->owner, owner) != 0)
            continue;
        last = g_tabs[i];
        if (g_tabs[i]->active)
            return g_tabs[i];
    }
    return last;
}

static void set_active_tab(Tab *tab)
{
    for (int i = 0; i < g_n_tabs; i++)
        if (strcmp(g_tabs[i]->owner, tab->owner) == 0)
            g_tabs[i]->active = g_tabs[i] == tab;
}

static bool tab_send(Tab *tab, Json *cmd)   /* takes ownership */
{
    bool ok = false;
    if (tab->fd >= 0) {
        ok = send_packet_retry(tab->fd, cmd, NULL, 0) == 0;
        if (!ok)
            log_msg("tab %s send failed cmd=%s: %s", tab->id,
                    json_obj_get_str(cmd, "cmd", "?"), strerror(errno));
    } else {
        log_msg("tab %s send dropped cmd=%s (no process)", tab->id,
                json_obj_get_str(cmd, "cmd", "?"));
    }
    json_free(cmd);
    return ok;
}

static Json *tab_state_clone(Tab *tab) { return json_clone(tab->state); }

static void broadcast(Json *msg, const char *tab_id, const int *fds, int n_fds,
                      int *owners_out, int *n_owners_out)
{
    if (n_owners_out)
        *n_owners_out = 0;
    for (int i = 0; i < g_n_clients; i++) {
        Client *c = &g_clients[i];
        if (!c->subscriber)
            continue;
        if (c->tab_filter && tab_id && strcmp(c->tab_filter, tab_id) != 0)
            continue;
        if (send_packet_retry(c->fd, msg, fds, n_fds) == 0 &&
            owners_out && n_owners_out && *n_owners_out < MAX_FRAME_OWNERS)
            owners_out[(*n_owners_out)++] = c->fd;
    }
}

static void broadcast_tab_state(Tab *tab)
{
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("tab-state"));
    json_obj_set(msg, "tab", tab_state_clone(tab));
    broadcast(msg, tab->id, NULL, 0, NULL, NULL);
    json_free(msg);
}

/* --- pending file choosers ------------------------------------------ */

static Json *chooser_request_json(const PendingChooser *chooser)
{
    Json *r = json_new_obj();
    json_obj_set(r, "id", json_new_str(chooser->id));
    json_obj_set(r, "tabId", json_new_str(chooser->tab->id));
    json_obj_set(r, "host", json_new_str(chooser->host));
    json_obj_set(r, "multiple", json_new_bool(chooser->multiple));
    json_obj_set(r, "accept", json_clone(chooser->accept));
    return r;
}

static Json *chooser_requests_json(const char *owner)
{
    Json *requests = json_new_arr();
    for (int i = 0; i < g_n_choosers; i++) {
        if (owner && strcmp(g_choosers[i].tab->owner, owner) != 0)
            continue;
        json_arr_push(requests, chooser_request_json(&g_choosers[i]));
    }
    return requests;
}

static const char *arg_str(Json *args, int i);

/* Parse an optional trailing --owner <app-id> pair. Returns the
 * owner (default "browser" when absent and defaulted), or NULL
 * on a malformed/invalid pair. */
static const char *parse_owner_arg(Json *args, bool default_browser)
{
    for (size_t i = 0; args && i < args->len; i++) {
        const char *a = arg_str(args, (int)i);
        if (a && strcmp(a, "--owner") == 0) {
            const char *owner = arg_str(args, (int)i + 1);
            return owner_valid(owner) ? owner : NULL;
        }
    }
    return default_browser ? "browser" : NULL;
}

static int find_chooser(const char *id)
{
    if (!id)
        return -1;
    for (int i = 0; i < g_n_choosers; i++)
        if (strcmp(g_choosers[i].id, id) == 0)
            return i;
    return -1;
}

static void remove_chooser_at(int index)
{
    free(g_choosers[index].id);
    free(g_choosers[index].host);
    json_free(g_choosers[index].accept);
    memmove(&g_choosers[index], &g_choosers[index + 1],
            sizeof(PendingChooser) * (size_t)(g_n_choosers - index - 1));
    g_n_choosers--;
}

/* Tab close/crash: its held chooser requests die with the process.
 * Broadcast a resolved-empty event per request so a shell picker
 * for that tab dismisses instead of resolving into the void. */
static void clear_choosers_for_tab(Tab *tab)
{
    for (int i = 0; i < g_n_choosers;) {
        if (g_choosers[i].tab != tab) {
            i++;
            continue;
        }
        Json *ev = json_new_obj();
        json_obj_set(ev, "type", json_new_str("event"));
        json_obj_set(ev, "event",
                     json_new_str("file-chooser-resolved"));
        json_obj_set(ev, "id", json_new_str(g_choosers[i].id));
        json_obj_set(ev, "tabId", json_new_str(tab->id));
        json_obj_set(ev, "files", json_new_arr());
        broadcast(ev, tab->id, NULL, 0, NULL, NULL);
        json_free(ev);
        remove_chooser_at(i);
    }
}

/* --- pending passkey ceremonies ------------------------------------- */

static int find_passkey(const char *id)
{
    if (!id)
        return -1;
    for (int i = 0; i < g_n_passkeys; i++)
        if (strcmp(g_passkeys[i].id, id) == 0)
            return i;
    return -1;
}

static void remove_passkey_at(int index)
{
    free(g_passkeys[index].id);
    free(g_passkeys[index].kind);
    json_free(g_passkeys[index].request);
    memmove(&g_passkeys[index], &g_passkeys[index + 1],
            sizeof(PendingPasskey) * (size_t)(g_n_passkeys - index - 1));
    g_n_passkeys--;
}

/* Tab close/crash: its parked ceremonies die with the process.
 * Broadcast a resolved event per request so a consent sheet for
 * that tab dismisses instead of resolving into the void. */
static void clear_passkeys_for_tab(Tab *tab)
{
    for (int i = 0; i < g_n_passkeys;) {
        if (g_passkeys[i].tab != tab) {
            i++;
            continue;
        }
        Json *ev = json_new_obj();
        json_obj_set(ev, "type", json_new_str("event"));
        json_obj_set(ev, "event", json_new_str("passkey-resolved"));
        json_obj_set(ev, "id", json_new_str(g_passkeys[i].id));
        json_obj_set(ev, "tabId", json_new_str(tab->id));
        broadcast(ev, tab->id, NULL, 0, NULL, NULL);
        json_free(ev);
        remove_passkey_at(i);
    }
}

static Json *passkey_request_json(const PendingPasskey *pending)
{
    Json *r = json_new_obj();
    json_obj_set(r, "id", json_new_str(pending->id));
    json_obj_set(r, "tabId", json_new_str(pending->tab->id));
    json_obj_set(r, "kind", json_new_str(pending->kind));
    json_obj_set(r, "request", json_clone(pending->request));
    return r;
}

static Json *passkey_requests_json(const char *owner)
{
    Json *requests = json_new_arr();
    for (int i = 0; i < g_n_passkeys; i++) {
        if (owner && strcmp(g_passkeys[i].tab->owner, owner) != 0)
            continue;
        json_arr_push(requests, passkey_request_json(&g_passkeys[i]));
    }
    return requests;
}

/* Answer a parked ceremony in its tab: result is the credential
 * JSON from `sevyn passkey create|get`, or {error,name} on
 * cancel/failure. The tab rehydrates it into the page promise. */
static void passkey_resolve_tab(Tab *tab, const char *id, Json *result)
{
    Json *cmd = json_new_obj();
    json_obj_set(cmd, "cmd", json_new_str("passkey-resolve"));
    json_obj_set(cmd, "id", json_new_str(id));
    json_obj_set(cmd, "result", result);   /* takes ownership */
    tab_send(tab, cmd);
}

static Json *default_tab_state(const char *id, const char *url, bool is_private,
                               const char *owner)
{
    Json *s = json_new_obj();
    json_obj_set(s, "id", json_new_str(id));
    json_obj_set(s, "owner", json_new_str(owner));
    json_obj_set(s, "url", json_new_str(url));
    char *host = webd_host_of(url);
    const char *title = webd_is_blank_url(url)
                            ? (is_private ? "Private" : "Start Page")
                            : (*host ? host : url);
    json_obj_set(s, "title", json_new_str(title));
    free(host);
    json_obj_set(s, "private", json_new_bool(is_private));
    json_obj_set(s, "loading", json_new_bool(!webd_is_blank_url(url)));
    json_obj_set(s, "progress", json_new_num(webd_is_blank_url(url) ? 1 : 0));
    json_obj_set(s, "canGoBack", json_new_bool(false));
    json_obj_set(s, "canGoForward", json_new_bool(false));
    json_obj_set(s, "zoom", json_new_num(1));
    json_obj_set(s, "readerAvailable", json_new_bool(false));
    json_obj_set(s, "pwaInstallable", json_new_bool(false));
    json_obj_set(s, "trackersBlocked", json_new_num(0));
    json_obj_set(s, "fullscreen", json_new_bool(false));
    return s;
}

/* --- tab process lifecycle ---------------------------------------- */

/* Tab/helper stderr capture (round 4, GF65 2026-12-20): the tab
 * died silent exit 127 with no loader line and no "tab starting"
 * line in sevyn web log, even though stderr was inherited. Never
 * again rely on inheritance: each tab gets a stderr pipe, the
 * supervisor drains it in the poll loop and re-emits every line
 * verbatim, prefixed, into its own stderr (the web log). Helper
 * processes inherit the tab's fd 2, so their loader/sandbox lines
 * land here too. Drained again on crash/reap so the final lines
 * precede the crash line in the log. */
static void emit_tab_stderr_line(Tab *tab, const char *line, size_t len)
{
    while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r'))
        len--;
    fprintf(stderr, "sevyn-webd: tab %s stderr: %.*s\n",
            tab->id, (int)len, line);
    fflush(stderr);
}

static void drain_tab_stderr(Tab *tab, bool close_after)
{
    if (tab->err_fd < 0)
        return;
    char chunk[4096];
    for (;;) {
        ssize_t n = read(tab->err_fd, chunk, sizeof(chunk));
        if (n > 0) {
            if (tab->err_len + (size_t)n + 1 > tab->err_cap) {
                size_t cap = tab->err_cap ? tab->err_cap * 2 : 8192;
                while (cap < tab->err_len + (size_t)n + 1)
                    cap *= 2;
                tab->err_buf = realloc(tab->err_buf, cap);
                tab->err_cap = cap;
            }
            memcpy(tab->err_buf + tab->err_len, chunk, (size_t)n);
            tab->err_len += (size_t)n;
            size_t start = 0;
            for (size_t i = 0; i < tab->err_len; i++) {
                if (tab->err_buf[i] == '\n') {
                    emit_tab_stderr_line(tab, tab->err_buf + start,
                                         i - start + 1);
                    start = i + 1;
                }
            }
            if (start > 0) {
                memmove(tab->err_buf, tab->err_buf + start,
                        tab->err_len - start);
                tab->err_len -= start;
            }
            /* A helper spewing without newlines must not grow
             * this buffer without bound. */
            if (tab->err_len > 16384) {
                emit_tab_stderr_line(tab, tab->err_buf, tab->err_len);
                tab->err_len = 0;
            }
            continue;
        }
        if (n == 0) {
            close_after = true;       /* EOF: writer side gone */
        } else if (errno != EAGAIN && errno != EWOULDBLOCK &&
                   errno != EINTR) {
            log_msg("tab %s stderr read failed errno=%d (%s)",
                    tab->id, errno, strerror(errno));
            close_after = true;
        }
        break;
    }
    if (close_after) {
        if (tab->err_len > 0) {
            emit_tab_stderr_line(tab, tab->err_buf, tab->err_len);
            tab->err_len = 0;
        }
        close(tab->err_fd);
        tab->err_fd = -1;
    }
}

static bool spawn_tab_process(Tab *tab)
{
    int pair[2];
    int errpipe[2];
    if (pipe2(errpipe, O_CLOEXEC) != 0) {
        log_msg("tab %s spawn pipe failed errno=%d (%s)", tab->id,
                errno, strerror(errno));
        return false;
    }
    if (socketpair(AF_UNIX, SOCK_SEQPACKET, 0, pair) != 0) {
        log_msg("tab %s spawn socketpair failed errno=%d (%s)",
                tab->id, errno, strerror(errno));
        close(errpipe[0]);
        close(errpipe[1]);
        return false;
    }
    pid_t pid = fork();
    if (pid < 0) {
        log_msg("tab %s spawn fork failed errno=%d (%s)", tab->id,
                errno, strerror(errno));
        close(pair[0]);
        close(pair[1]);
        close(errpipe[0]);
        close(errpipe[1]);
        return false;
    }
    if (pid == 0) {
        /* fd 2 is the stderr capture pipe from here on: every
         * pre-exec failure below is written there with errno and
         * a distinct exit code, never a silent 127 (round 4:
         * 124 = orphaned before exec, 125 = execv failed,
         * 127 = loader failure after a successful exec). */
        if (errpipe[1] != 2)
            dup2(errpipe[1], 2);
        /* Die with the supervisor: an orphaned tab holds the
         * WebKit profile lock and the next supervisor's tabs fail
         * with permission/lock errors (crash-loop amplifier). */
        prctl(PR_SET_PDEATHSIG, SIGTERM);
        if (getppid() == 1) {
            dprintf(2, "sevyn-webd tab %s: orphaned before exec "
                    "(getppid=1, pid %d uid %d gid %d), exiting 124\n",
                    tab->id, (int)getpid(), (int)getuid(),
                    (int)getgid());
            _exit(124);
        }
        /* Child: fd 3 is the supervisor channel. Close everything
         * else we inherited so a tab cannot hold the listen socket
         * or another tab's channel open. */
        if (pair[1] != 3) {
            dup2(pair[1], 3);
        }
        for (int fd = 4; fd < 1024; fd++)
            close(fd);
        char w[16], h[16];
        snprintf(w, sizeof(w), "%d", tab->width);
        snprintf(h, sizeof(h), "%d", tab->height);
        const char *exe = "/proc/self/exe";
#ifdef SEVYN_WEBD_ALLOW_TAB_EXE_OVERRIDE
        /* Test build only: lets run-tests.sh prove the execv
         * failure path (errno line + exit 125) end to end. The
         * shipped binary always re-execs itself. */
        const char *override = getenv("SEVYN_WEBD_TAB_EXE");
        if (override && *override)
            exe = override;
#endif
        char *argv[] = {
            (char *)exe, "--tab-process", tab->id,
            tab->is_private ? "--private" : "--shared",
            "--width", w, "--height", h,
            "--state-dir", g_state_dir,
            "--owner", tab->owner, NULL
        };
        dprintf(2, "sevyn-webd tab %s: exec %s --tab-process "
                "pid %d ppid %d uid %d gid %d "
                "LD_LIBRARY_PATH=%s\n",
                tab->id, exe, (int)getpid(), (int)getppid(),
                (int)getuid(), (int)getgid(),
                getenv("LD_LIBRARY_PATH") ?: "(unset)");
        execv(exe, argv);
        int e = errno;
        dprintf(2, "sevyn-webd tab %s: execv %s failed "
                "errno=%d (%s), exiting 125\n",
                tab->id, exe, e, strerror(e));
        _exit(125);
    }
    close(pair[1]);
    close(errpipe[1]);
    if (tab->err_fd >= 0)
        drain_tab_stderr(tab, true);
    tab->err_fd = errpipe[0];
    set_nonblock(tab->err_fd);
    log_msg("tab %s spawned pid %d uid %d gid %d "
            "LD_LIBRARY_PATH=%s", tab->id, (int)pid,
            (int)getuid(), (int)getgid(),
            getenv("LD_LIBRARY_PATH") ?: "(unset)");
    tab->pid = pid;
    tab->fd = pair[0];
    tab->closing = false;
    set_nonblock(tab->fd);
    /* Permissions table + current size, before any navigation. */
    Json *init = json_new_obj();
    json_obj_set(init, "cmd", json_new_str("init"));
    json_obj_set(init, "permissions", store_permissions_json(g_store));
    json_obj_set(init, "width", json_new_num(tab->width));
    json_obj_set(init, "height", json_new_num(tab->height));
    json_obj_set(init, "scale", json_new_num(tab->scale));
    json_obj_set(init, "zoom",
                 json_new_num(json_obj_get_num(tab->state, "zoom", 1)));
    tab_send(tab, init);
    return true;
}

static void drop_frame_records_for_tab(Tab *tab)
{
    for (int i = 0; i < g_n_frames;) {
        if (g_frames[i].tab == tab) {
            g_frames[i] = g_frames[--g_n_frames];
        } else {
            i++;
        }
    }
}

static void mark_tab_crashed(Tab *tab, const char *reason)
{
    drain_tab_stderr(tab, true);
    if (tab->fd >= 0)
        close(tab->fd);
    tab->fd = -1;
    tab->pid = -1;
    json_obj_set(tab->state, "loading", json_new_bool(false));
    json_obj_set(tab->state, "crashed", json_new_str(reason));
    drop_frame_records_for_tab(tab);
    clear_choosers_for_tab(tab);
    clear_passkeys_for_tab(tab);
    log_msg("tab %s crashed: %s", tab->id, reason);
    broadcast_tab_state(tab);
    if (g_wait.tab == tab && !g_wait.done) {
        g_wait.error = strdup("tab-crashed");
        g_wait.done = true;
    }
}


#define MAX_RESPAWNS_WITHOUT_READY 3
/* Respawn a crashed tab and navigate it to url. Auto-respawn is
 * capped: a tab that dies before "ready" three times in a row is
 * not respawned again by navigate — the crashed state (with the
 * death reason) stays visible instead of looping silently.
 * Explicit reload resets the cap (user intent). */
static bool respawn_tab(Tab *tab, const char *url, bool explicit_reload)
{
    if (explicit_reload)
        tab->respawns_without_ready = 0;
    if (tab->respawns_without_ready >= MAX_RESPAWNS_WITHOUT_READY) {
        log_msg("tab %s respawn cap reached (%d without ready); "
                "not respawning for %s", tab->id,
                tab->respawns_without_ready, url);
        return false;
    }
    tab->respawns_without_ready++;
    json_obj_set(tab->state, "crashed", json_new_null());
    if (!spawn_tab_process(tab)) {
        mark_tab_crashed(tab, "could not restart tab process");
        return false;
    }
    log_msg("tab %s respawned (attempt %d) navigate %s", tab->id,
            tab->respawns_without_ready, url);
    if (!webd_is_blank_url(url)) {
        Json *cmd = json_new_obj();
        json_obj_set(cmd, "cmd", json_new_str("navigate"));
        json_obj_set(cmd, "url", json_new_str(url));
        tab_send(tab, cmd);
    }
    json_obj_set(tab->state, "url", json_new_str(url));
    json_obj_set(tab->state, "loading",
                 json_new_bool(!webd_is_blank_url(url)));
    json_obj_set(tab->state, "progress", json_new_num(0));
    broadcast_tab_state(tab);
    return true;
}

static void reap_children(void)
{
    int status;
    pid_t pid;
    while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
        for (int i = 0; i < g_n_tabs; i++) {
            Tab *tab = g_tabs[i];
            if (tab->pid != pid)
                continue;
            if (tab->closing) {
                drain_tab_stderr(tab, true);
                tab->pid = -1;
                if (tab->fd >= 0) {
                    close(tab->fd);
                    tab->fd = -1;
                }
            } else {
                char reason[128];
                if (WIFSIGNALED(status))
                    snprintf(reason, sizeof(reason),
                             "tab process killed by signal %d",
                             WTERMSIG(status));
                else
                    snprintf(reason, sizeof(reason),
                             "tab process exited (%d)",
                             WIFEXITED(status) ? WEXITSTATUS(status) : -1);
                mark_tab_crashed(tab, reason);
            }
            break;
        }
    }
}

/* --- tab events ----------------------------------------------------- */

static void handle_frame(Tab *tab, Json *msg, int *fds, int n_fds)
{
    long seq = (long)json_obj_get_num(msg, "seq", 0);
    Json *out = json_clone(msg);
    json_obj_set(out, "tabId", json_new_str(tab->id));
    int owners[MAX_FRAME_OWNERS];
    int n_owners = 0;
    broadcast(out, tab->id, fds, n_fds, owners, &n_owners);
    json_free(out);
    for (int i = 0; i < n_fds; i++)
        close(fds[i]);
    if (n_owners == 0) {
        /* Nobody is compositing this tab (CLI-only use, shell not
         * showing it): release immediately so the page keeps
         * rendering instead of stalling on an unreleased buffer. */
        tab->frames_dropped++;
        Json *rel = json_new_obj();
        json_obj_set(rel, "cmd", json_new_str("release"));
        json_obj_set(rel, "seq", json_new_num((double)seq));
        tab_send(tab, rel);
        return;
    }
    if (g_n_frames == g_cap_frames) {
        g_cap_frames = g_cap_frames ? g_cap_frames * 2 : 16;
        g_frames = realloc(g_frames, sizeof(FrameRecord) * (size_t)g_cap_frames);
    }
    FrameRecord *rec = &g_frames[g_n_frames++];
    rec->tab = tab;
    rec->seq = seq;
    rec->n_owners = n_owners;
    rec->acks_left = n_owners;
    memcpy(rec->owners, owners, sizeof(int) * (size_t)n_owners);
    if (g_n_frames > 8)
        log_msg("warning: %d frames awaiting host release", g_n_frames);
}

static void release_frame(Tab *tab, long seq, int owner_fd)
{
    for (int i = 0; i < g_n_frames; i++) {
        FrameRecord *rec = &g_frames[i];
        if (rec->tab != tab || rec->seq != seq)
            continue;
        bool known = owner_fd < 0;    /* owner_fd<0: force (disconnect) */
        for (int k = 0; k < rec->n_owners; k++)
            if (rec->owners[k] == owner_fd)
                known = true;
        if (!known)
            return;
        if (--rec->acks_left > 0 && owner_fd >= 0)
            return;
        Json *rel = json_new_obj();
        json_obj_set(rel, "cmd", json_new_str("release"));
        json_obj_set(rel, "seq", json_new_num((double)seq));
        tab_send(tab, rel);
        g_frames[i] = g_frames[--g_n_frames];
        return;
    }
}

static bool url_acceptable(const char *url);

/* Create + spawn a tab and make it active. Shared by the
 * open-tab verb and popup requests (window.open / target=_blank
 * from a page — OAuth popups must land somewhere real). Returns
 * NULL at the tab cap. Caller validates the URL. */
static Tab *create_tab(const char *url, bool is_private, int width, int height,
                       const char *owner)
{
    if (g_n_tabs >= MAX_TABS)
        return NULL;
    Tab *tab = calloc(1, sizeof(*tab));
    char id[32];
    snprintf(id, sizeof(id), "tab-%lu", ++g_tab_seq);
    tab->id = strdup(id);
    tab->owner = strdup(owner ? owner : "browser");
    tab->is_private = is_private;
    tab->width = width > 0 ? width : 1280;
    tab->height = height > 0 ? height : 800;
    tab->scale = 1;
    tab->fd = -1;
    tab->err_fd = -1;
    tab->pid = -1;
    tab->state = default_tab_state(id, url, is_private, tab->owner);
    g_tabs[g_n_tabs++] = tab;
    set_active_tab(tab);
    if (!spawn_tab_process(tab)) {
        mark_tab_crashed(tab, "could not start tab process");
    } else if (!webd_is_blank_url(url)) {
        Json *cmd = json_new_obj();
        json_obj_set(cmd, "cmd", json_new_str("navigate"));
        json_obj_set(cmd, "url", json_new_str(url));
        tab_send(tab, cmd);
    }
    broadcast_tab_state(tab);
    return tab;
}

static void handle_tab_packet(Tab *tab, char *text, int *fds, int n_fds)
{
    Json *msg = json_parse(text);
    if (!msg) {
        for (int i = 0; i < n_fds; i++)
            close(fds[i]);
        return;
    }
    const char *type = json_obj_get_str(msg, "type", "");
    if (strcmp(type, "frame") == 0) {
        handle_frame(tab, msg, fds, n_fds);
        json_free(msg);
        return;
    }
    for (int i = 0; i < n_fds; i++)
        close(fds[i]);

    if (strcmp(type, "ready") == 0) {
        tab->respawns_without_ready = 0;
        log_msg("tab %s ready", tab->id);
    }
    if (strcmp(type, "ready") == 0 || strcmp(type, "state") == 0) {
        Json *state = json_obj_get(msg, "state");
        if (state && state->type == JSON_OBJ) {
            /* Trust the child's page fields, never its identity. */
            json_obj_set(state, "id", json_new_str(tab->id));
            json_obj_set(state, "owner", json_new_str(tab->owner));
            json_obj_set(state, "private", json_new_bool(tab->is_private));
            Json *old = tab->state;
            tab->state = json_clone(state);
            json_free(old);
            broadcast_tab_state(tab);
        }
    } else if (strcmp(type, "history") == 0) {
        /* Double-gate: even if a child sent it, private tabs and
         * blank pages never enter history. */
        if (!tab->is_private)
            store_record_history(g_store, json_obj_get_str(msg, "url", ""),
                                 json_obj_get_str(msg, "title", ""));
    } else if (strcmp(type, "tracker") == 0) {
        if (!tab->is_private)
            store_record_trackers(g_store, json_obj_get_str(msg, "host", ""),
                                  (int)json_obj_get_num(msg, "blocked", 0));
    } else if (strcmp(type, "download") == 0) {
        Json *dl = json_obj_get(msg, "download");
        if (dl && dl->type == JSON_OBJ) {
            const char *id = json_obj_get_str(dl, "id", "");
            bool replaced = false;
            for (size_t i = 0; i < g_downloads->len; i++) {
                if (strcmp(json_obj_get_str(g_downloads->items[i], "id", ""), id) == 0) {
                    Json *old = g_downloads->items[i];
                    g_downloads->items[i] = json_clone(dl);
                    json_free(old);
                    replaced = true;
                    break;
                }
            }
            if (!replaced)
                json_arr_push(g_downloads, json_clone(dl));
            Json *ev = json_new_obj();
            json_obj_set(ev, "type", json_new_str("event"));
            json_obj_set(ev, "event", json_new_str("download"));
            json_obj_set(ev, "tabId", json_new_str(tab->id));
            Json *clean = json_clone(dl);
            /* strip internal _tab before it reaches the host */
            Json *stripped = json_new_obj();
            for (size_t i = 0; i < clean->len; i++)
                if (strcmp(clean->keys[i], "_tab") != 0)
                    json_obj_set(stripped, clean->keys[i],
                                 json_clone(clean->items[i]));
            json_free(clean);
            json_obj_set(ev, "download", stripped);
            broadcast(ev, tab->id, NULL, 0, NULL, NULL);
            json_free(ev);
        }
    } else if (strcmp(type, "file-chooser-request") == 0) {
        /* Upload picker ask from the tab (held WebKit request
         * there). Track it for the file-chooser verbs and
         * broadcast it in the host event shape, like
         * permission-request. A re-ask with the same id replaces
         * the stale entry (stub re-navigation). */
        const char *id = json_obj_get_str(msg, "id", "");
        if (*id) {
            int existing = find_chooser(id);
            if (existing >= 0)
                remove_chooser_at(existing);
            if (g_n_choosers == g_cap_choosers) {
                g_cap_choosers = g_cap_choosers ? g_cap_choosers * 2 : 8;
                g_choosers = realloc(g_choosers, sizeof(PendingChooser) *
                                     (size_t)g_cap_choosers);
            }
            Json *accept = json_obj_get(msg, "accept");
            PendingChooser *chooser = &g_choosers[g_n_choosers++];
            chooser->id = strdup(id);
            chooser->tab = tab;
            chooser->host = strdup(json_obj_get_str(msg, "host", ""));
            chooser->multiple = json_obj_get_bool(msg, "multiple", false);
            chooser->accept = accept && accept->type == JSON_ARR
                                  ? json_clone(accept)
                                  : json_new_arr();
            Json *ev = json_new_obj();
            json_obj_set(ev, "type", json_new_str("event"));
            json_obj_set(ev, "event",
                         json_new_str("file-chooser-request"));
            json_obj_set(ev, "id", json_new_str(chooser->id));
            json_obj_set(ev, "tabId", json_new_str(tab->id));
            json_obj_set(ev, "host", json_new_str(chooser->host));
            json_obj_set(ev, "multiple",
                         json_new_bool(chooser->multiple));
            json_obj_set(ev, "accept", json_clone(chooser->accept));
            broadcast(ev, tab->id, NULL, 0, NULL, NULL);
            json_free(ev);
            log_msg("tab %s file chooser %s host=%s multiple=%d",
                    tab->id, chooser->id, chooser->host,
                    chooser->multiple);
        }
    } else if (strcmp(type, "passkey-request") == 0) {
        /* WebAuthn ceremony from the tab's injected
         * navigator.credentials bridge. The page is untrusted and
         * can post to the script-message handler directly, so the
         * claimed origin is checked against the tab's real URL
         * here (and again, with rpId binding, in `sevyn passkey`).
         * A mismatch is answered with SecurityError at once and
         * never reaches the consent prompt. Private tabs refuse:
         * a passkey ceremony identifies the device to the site,
         * which is the opposite of what a private tab promises. */
        const char *id = json_obj_get_str(msg, "id", "");
        const char *kind = json_obj_get_str(msg, "kind", "");
        Json *request = json_obj_get(msg, "request");
        const char *origin = request
                                 ? json_obj_get_str(request, "origin", "")
                                 : "";
        char *origin_host = webd_host_of(origin);
        char *tab_host = webd_host_of(
            json_obj_get_str(tab->state, "url", ""));
        bool kind_ok = strcmp(kind, "create") == 0 ||
                       strcmp(kind, "get") == 0;
        if (!*id || !kind_ok || !request || request->type != JSON_OBJ) {
            log_msg("tab %s passkey request malformed", tab->id);
        } else if (tab->is_private) {
            Json *err = json_new_obj();
            json_obj_set(err, "error",
                         json_new_str("passkeys are unavailable in "
                                      "private tabs"));
            json_obj_set(err, "name", json_new_str("NotAllowedError"));
            passkey_resolve_tab(tab, id, err);
        } else if (!*origin_host || strcmp(origin_host, tab_host) != 0) {
            Json *err = json_new_obj();
            json_obj_set(err, "error",
                         json_new_str("passkey origin does not match "
                                      "the page"));
            json_obj_set(err, "name", json_new_str("SecurityError"));
            passkey_resolve_tab(tab, id, err);
            log_msg("tab %s passkey origin mismatch origin=%s tab=%s",
                    tab->id, origin, tab_host);
        } else {
            int existing = find_passkey(id);
            if (existing >= 0)
                remove_passkey_at(existing);
            if (g_n_passkeys == g_cap_passkeys) {
                g_cap_passkeys = g_cap_passkeys ? g_cap_passkeys * 2 : 8;
                g_passkeys = realloc(g_passkeys, sizeof(PendingPasskey) *
                                     (size_t)g_cap_passkeys);
            }
            PendingPasskey *pending = &g_passkeys[g_n_passkeys++];
            pending->id = strdup(id);
            pending->tab = tab;
            pending->kind = strdup(kind);
            pending->request = json_clone(request);
            Json *ev = json_new_obj();
            json_obj_set(ev, "type", json_new_str("event"));
            json_obj_set(ev, "event", json_new_str("passkey-request"));
            json_obj_set(ev, "id", json_new_str(pending->id));
            json_obj_set(ev, "tabId", json_new_str(tab->id));
            json_obj_set(ev, "kind", json_new_str(pending->kind));
            json_obj_set(ev, "request", json_clone(pending->request));
            broadcast(ev, tab->id, NULL, 0, NULL, NULL);
            json_free(ev);
            log_msg("tab %s passkey %s %s origin=%s", tab->id,
                    pending->id, kind, origin);
        }
        free(origin_host);
        free(tab_host);
    } else if (strcmp(type, "passkey-cancel") == 0) {
        /* Page-side ceremony timeout: drop the parked request so
         * the consent sheet dismisses. Only the owning tab may
         * cancel its own ceremony. */
        int index = find_passkey(json_obj_get_str(msg, "id", ""));
        if (index >= 0 && g_passkeys[index].tab == tab) {
            Json *ev = json_new_obj();
            json_obj_set(ev, "type", json_new_str("event"));
            json_obj_set(ev, "event", json_new_str("passkey-resolved"));
            json_obj_set(ev, "id", json_new_str(g_passkeys[index].id));
            json_obj_set(ev, "tabId", json_new_str(tab->id));
            broadcast(ev, tab->id, NULL, 0, NULL, NULL);
            json_free(ev);
            remove_passkey_at(index);
        }
    } else if (strcmp(type, "permission-request") == 0 ||
               strcmp(type, "event") == 0) {
        /* A tab-side resolution (shell resolve landing, or the
         * tab's 5-minute auto-cancel) clears the pending entry;
         * the verb path already removed it in the common case. */
        if (strcmp(type, "event") == 0 &&
            strcmp(json_obj_get_str(msg, "event", ""),
                   "file-chooser-resolved") == 0) {
            int index = find_chooser(json_obj_get_str(msg, "id", ""));
            if (index >= 0)
                remove_chooser_at(index);
        }
        Json *ev = json_clone(msg);
        json_obj_set(ev, "type", json_new_str("event"));
        json_obj_set(ev, "tabId", json_new_str(tab->id));
        if (strcmp(type, "permission-request") == 0)
            json_obj_set(ev, "event", json_new_str("permission-request"));
        broadcast(ev, tab->id, NULL, 0, NULL, NULL);
        json_free(ev);
    } else if (strcmp(type, "open-popup") == 0) {
        /* window.open / target=_blank (OAuth popups): open a real
         * new tab inheriting the opener's privacy and size, and
         * make it active so the shell surfaces it. The tab sends
         * this from BOTH the create signal and the new-window
         * policy decision when WebKit fires both — dedupe the
         * same opener+URL inside 1.5 s. */
        const char *url = json_obj_get_str(msg, "url", "");
        static char *last_opener;
        static char *last_url;
        static long long last_ms;
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        long long now_ms = (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
        bool dupe = last_opener && last_url &&
                    strcmp(last_opener, tab->id) == 0 &&
                    strcmp(last_url, url) == 0 && now_ms - last_ms < 1500;
        if (!dupe && url_acceptable(url) && !webd_is_blank_url(url)) {
            Tab *popup = create_tab(url, tab->is_private, tab->width, tab->height,
                                    tab->owner);
            if (popup)
                log_msg("tab %s popup -> %s private=%d", tab->id, popup->id,
                        tab->is_private);
            else
                log_msg("tab %s popup refused (tab cap)", tab->id);
        }
        free(last_opener);
        free(last_url);
        last_opener = strdup(tab->id);
        last_url = strdup(url);
        last_ms = now_ms;
    } else if (strcmp(type, "response") == 0) {
        long req = (long)json_obj_get_num(msg, "req", -1);
        if (g_wait.tab == tab && g_wait.req == req && !g_wait.done) {
            Json *result = json_obj_get(msg, "result");
            const char *error = json_obj_get_str(msg, "error", NULL);
            if (result)
                g_wait.result = json_clone(result);
            else
                g_wait.error = strdup(error ? error : "tab-error");
            g_wait.done = true;
        }
    } else if (strcmp(type, "log") == 0) {
        log_msg("tab %s: %s", tab->id, json_obj_get_str(msg, "message", ""));
    }
    json_free(msg);
}

/* --- verb dispatch -------------------------------------------------- */

typedef struct {
    int code;                 /* 0 ok, 1 daemon error, 2 usage */
    Json *result;             /* when code == 0 */
    char *error;              /* when code != 0 */
} Reply;

static Reply reply_ok(Json *result)
{
    Reply r = { 0, result, NULL };
    return r;
}
static Reply reply_err(int code, const char *error)
{
    Reply r = { code, NULL, strdup(error) };
    return r;
}

static const char *arg_str(Json *args, int i)
{
    if (!args || args->type != JSON_ARR || i < 0 || (size_t)i >= args->len)
        return NULL;
    Json *v = args->items[i];
    return v->type == JSON_STR ? v->str : NULL;
}

static Json *downloads_public(void)
{
    Json *out = json_new_arr();
    for (size_t i = 0; i < g_downloads->len; i++) {
        Json *dl = g_downloads->items[i];
        Json *clean = json_new_obj();
        for (size_t k = 0; k < dl->len; k++)
            if (strcmp(dl->keys[k], "_tab") != 0)
                json_obj_set(clean, dl->keys[k], json_clone(dl->items[k]));
        json_arr_push(out, clean);
    }
    return out;
}

static bool url_acceptable(const char *url)
{
    if (!url)
        return false;
    if (webd_is_blank_url(url))
        return true;
    /* The shell sends normalized URLs. javascript: from the CLI
     * would be script injection into the current page; refuse it.
     * Whitespace/control chars are never valid here. */
    if (strncasecmp(url, "javascript:", 11) == 0)
        return false;
    for (const char *p = url; *p; p++)
        if ((unsigned char)*p <= ' ' || (unsigned char)*p == 0x7f)
            return false;
    return strstr(url, "://") != NULL || strncmp(url, "file:", 5) == 0 ||
           strncmp(url, "data:", 5) == 0 || strncmp(url, "about:", 6) == 0;
}

/* Forward declarations for the wait loop. */
static void pump_once(int timeout_ms);
static void process_client_packet(int fd, char *text);
static void remove_client(int fd);

static Reply tab_request(Tab *tab, const char *cmd, Json *extra, int timeout_ms)
{
    if (tab->fd < 0)
        return reply_err(1, "tab-crashed");
    long req = ++g_req_seq;
    Json *msg = json_new_obj();
    json_obj_set(msg, "cmd", json_new_str(cmd));
    json_obj_set(msg, "req", json_new_num((double)req));
    if (extra) {
        for (size_t i = 0; i < extra->len; i++)
            json_obj_set(msg, extra->keys[i], json_clone(extra->items[i]));
        json_free(extra);
    }
    g_wait.tab = tab;
    g_wait.req = req;
    g_wait.result = NULL;
    g_wait.error = NULL;
    g_wait.done = false;
    tab_send(tab, msg);
    int waited = 0;
    while (!g_wait.done && waited < timeout_ms && !g_shutdown) {
        pump_once(50);
        waited += 50;
    }
    Reply r;
    if (!g_wait.done)
        r = reply_err(1, "tab-timeout");
    else if (g_wait.error)
        r = reply_err(1, g_wait.error);
    else
        r = reply_ok(g_wait.result ? g_wait.result : json_new_obj());
    free(g_wait.error);
    g_wait.tab = NULL;
    g_wait.result = NULL;
    g_wait.error = NULL;
    g_wait.done = false;
    return r;
}

/* Package a validated PWA as a .sevyn bundle under <state>/pwa/
 * and build the {bundle:{id,name,path,startUrl}} reply. Shared by
 * pwa-install (Add to Dock, manifest fetched from the tab) and
 * pwa-catalog-install (curated entry). The Browser app / Store
 * then installs it through appd (`sevyn app install`), which owns
 * the registry, the signature policy and EVENT INSTALLED — webd
 * runs as the unprivileged browser user and must never write the
 * registry itself. Caller keeps ownership of app. */
static Reply write_pwa_bundle_reply(PwaApp *app)
{
    const char *hbc = getenv("SEVYN_PWA_BROWSER_HBC");
    char hbc_buf[4096];
    if (!hbc || !*hbc) {
        const char *apps = getenv("SEVYN_APPS_DIR");
        snprintf(hbc_buf, sizeof(hbc_buf), "%s/browser/app.hbc",
                 apps && *apps ? apps : "/var/lib/sevyn/apps");
        hbc = hbc_buf;
    }
    char dir[2048], out_path[4096], perr[256];
    snprintf(dir, sizeof(dir), "%s/pwa", g_state_dir);
    if (webd_mkdir_p(dir) != 0)
        return reply_err(1, "cannot write bundle");
    snprintf(out_path, sizeof(out_path), "%s/%s.sevyn", dir, app->id);
    long build = (long)(time(NULL) / 60);
    if (pwa_write_bundle(app, hbc, out_path, build, perr,
                         sizeof(perr)) != 0)
        return reply_err(1, perr);
    Json *r = json_new_obj();
    Json *bundle = json_new_obj();
    json_obj_set(bundle, "id", json_new_str(app->id));
    json_obj_set(bundle, "name", json_new_str(app->name));
    json_obj_set(bundle, "path", json_new_str(out_path));
    json_obj_set(bundle, "startUrl", json_new_str(app->start_url));
    json_obj_set(r, "bundle", bundle);
    log_msg("pwa bundle %s (%s) -> %s", app->id, app->start_url,
            out_path);
    return reply_ok(r);
}

static Reply dispatch(const char *verb, Json *args)
{
    /* status / tabs */
    if (strcmp(verb, "status") == 0) {
        Json *r = json_new_obj();
        json_obj_set(r, "running", json_new_bool(true));
        json_obj_set(r, "engine", json_new_str(SEVYN_WEBD_ENGINE));
        json_obj_set(r, "version", json_new_str(SEVYN_WEBD_VERSION));
        json_obj_set(r, "drm", json_new_str("unavailable"));
        /* Capability handshake: a daemon started before an update
         * keeps running the old binary and silently ignores
         * --owner, mirroring every PWA/Browser window (GF65
         * 2026-12-29 round 2). Clients check this and restart us
         * via `sevyn web restart-daemon` when it is absent. */
        Json *caps = json_new_arr();
        json_arr_push(caps, json_new_str("owner-tabs"));
        json_arr_push(caps, json_new_str("falcon-ua"));
        json_arr_push(caps, json_new_str("persistent-cookies"));
        json_arr_push(caps, json_new_str("passkey-webauthn"));
        json_obj_set(r, "capabilities", caps);
        return reply_ok(r);
    }
    if (strcmp(verb, "tabs") == 0) {
        /* --owner scopes the list + activeId to one app window;
         * without it, every tab (CLI/diagnostics back-compat). */
        bool scoped = false;
        for (size_t i = 0; args && i < args->len; i++) {
            const char *a = arg_str(args, (int)i);
            if (a && strcmp(a, "--owner") == 0)
                scoped = true;
        }
        const char *owner = parse_owner_arg(args, false);
        if (scoped && !owner)
            return reply_err(2, "usage: tabs [--owner <app-id>]");
        Json *r = json_new_obj();
        Json *tabs = json_new_arr();
        for (int i = 0; i < g_n_tabs; i++) {
            if (scoped && strcmp(g_tabs[i]->owner, owner) != 0)
                continue;
            json_arr_push(tabs, tab_state_clone(g_tabs[i]));
        }
        json_obj_set(r, "tabs", tabs);
        Tab *active = active_tab_for(scoped ? owner : NULL);
        json_obj_set(r, "activeId",
                     active ? json_new_str(active->id) : json_new_null());
        return reply_ok(r);
    }
    if (strcmp(verb, "open-tab") == 0) {
        bool is_private = false;
        const char *url = "";
        for (size_t i = 0; args && i < args->len; i++) {
            const char *a = arg_str(args, (int)i);
            if (!a)
                return reply_err(2, "usage: open-tab [--private] "
                                    "[--owner <app-id>] <url>");
            if (strcmp(a, "--private") == 0)
                is_private = true;
            else if (strcmp(a, "--owner") == 0)
                i++;            /* value consumed by parse below */
            else
                url = a;
        }
        const char *owner = parse_owner_arg(args, true);
        if (!owner)
            return reply_err(2, "usage: open-tab [--private] "
                                "[--owner <app-id>] <url>");
        if (!url_acceptable(url))
            return reply_err(1, "bad-url");
        Tab *tab = create_tab(url, is_private, 1280, 800, owner);
        if (!tab)
            return reply_err(1, "too-many-tabs");
        Json *r = json_new_obj();
        json_obj_set(r, "tab", tab_state_clone(tab));
        return reply_ok(r);
    }

    /* Curated PWA catalog (Store major apps as web apps). */
    if (strcmp(verb, "pwa-catalog") == 0) {
        Json *r = json_new_obj();
        json_obj_set(r, "apps", pwa_catalog_list_json());
        return reply_ok(r);
    }
    if (strcmp(verb, "pwa-catalog-install") == 0) {
        const char *key = arg_str(args, 0);
        if (!key)
            return reply_err(2, "usage: pwa-catalog-install <key>");
        const PwaCatalogEntry *entry = pwa_catalog_find(key);
        if (!entry)
            return reply_err(1, "unknown-catalog-key");
        PwaApp app;
        char perr[256];
        if (pwa_catalog_validate(entry, &app, perr, sizeof(perr)) != 0)
            return reply_err(1, perr);
        Reply reply = write_pwa_bundle_reply(&app);
        pwa_app_free(&app);
        return reply;
    }

    /* File chooser (upload picker): list pending asks, resolve
     * one with a JSON array of paths (empty = cancel). Path
     * validation (absolute, existing regular file, cap 32) happens
     * in the tab process that hands them to WebKit. */
    if (strcmp(verb, "file-chooser") == 0) {
        const char *owner = parse_owner_arg(args, false);
        Json *r = json_new_obj();
        json_obj_set(r, "requests", chooser_requests_json(owner));
        return reply_ok(r);
    }
    if (strcmp(verb, "file-chooser-resolve") == 0) {
        const char *id = arg_str(args, 0);
        const char *files_json = arg_str(args, 1);
        if (!id || !files_json)
            return reply_err(2, "usage: file-chooser-resolve <id> "
                                "<json-array>");
        Json *files = json_parse(files_json);
        bool files_ok = files && files->type == JSON_ARR;
        if (files_ok)
            for (size_t i = 0; i < files->len; i++)
                if (files->items[i]->type != JSON_STR)
                    files_ok = false;
        if (!files_ok) {
            json_free(files);
            return reply_err(2, "usage: file-chooser-resolve <id> "
                                "<json-array of paths>");
        }
        int index = find_chooser(id);
        if (index < 0) {
            json_free(files);
            return reply_err(1, "no-such-file-chooser");
        }
        Tab *owner = g_choosers[index].tab;
        remove_chooser_at(index);
        Json *cmd = json_new_obj();
        json_obj_set(cmd, "cmd", json_new_str("file-chooser-resolve"));
        json_obj_set(cmd, "id", json_new_str(id));
        json_obj_set(cmd, "files", files);   /* takes ownership */
        tab_send(owner, cmd);
        Json *r = json_new_obj();
        json_obj_set(r, "requests",
                     chooser_requests_json(owner->owner));
        return reply_ok(r);
    }

    /* Passkey ceremonies: list parked asks, resolve one with the
     * credential JSON from `sevyn passkey create|get` (or an
     * {error,name} object on cancel). The supervisor never sees a
     * private key — only the finished assertion/attestation. */
    if (strcmp(verb, "passkey-requests") == 0) {
        const char *owner = parse_owner_arg(args, false);
        Json *r = json_new_obj();
        json_obj_set(r, "requests", passkey_requests_json(owner));
        return reply_ok(r);
    }
    if (strcmp(verb, "passkey-resolve") == 0) {
        const char *id = arg_str(args, 0);
        const char *result_json = arg_str(args, 1);
        if (!id || !result_json)
            return reply_err(2, "usage: passkey-resolve <id> "
                                "<result-json>");
        Json *result = json_parse(result_json);
        if (!result || result->type != JSON_OBJ) {
            json_free(result);
            return reply_err(2, "usage: passkey-resolve <id> "
                                "<result-json object>");
        }
        int index = find_passkey(id);
        if (index < 0) {
            json_free(result);
            return reply_err(1, "no-such-passkey-request");
        }
        Tab *owner = g_passkeys[index].tab;
        remove_passkey_at(index);
        passkey_resolve_tab(owner, id, result);
        Json *r = json_new_obj();
        json_obj_set(r, "requests",
                     passkey_requests_json(owner->owner));
        return reply_ok(r);
    }

    /* Verbs taking a tab id first. */
    static const char *const tab_verbs[] = {
        "close-tab", "activate", "navigate", "back", "forward", "reload",
        "stop", "zoom", "find", "reader", "pwa-manifest", "pwa-install",
        "share", "resize", "input", "exit-fullscreen", NULL
    };
    bool is_tab_verb = false;
    for (int i = 0; tab_verbs[i]; i++)
        if (strcmp(verb, tab_verbs[i]) == 0)
            is_tab_verb = true;
    if (is_tab_verb) {
        const char *id = arg_str(args, 0);
        if (!id)
            return reply_err(2, "usage: verb <tab-id> …");
        Tab *tab = find_tab(id);
        if (!tab)
            return reply_err(1, "no-such-tab");

        if (strcmp(verb, "close-tab") == 0) {
            /* Private storage dies with the process; nothing was
             * recorded supervisor-side either. */
            tab->closing = true;
            drain_tab_stderr(tab, true);
            if (tab->fd >= 0) {
                Json *cmd = json_new_obj();
                json_obj_set(cmd, "cmd", json_new_str("close"));
                tab_send(tab, cmd);
                close(tab->fd);
                tab->fd = -1;
            }
            /* No SIGTERM here: the tab got "close" above and
             * exits its main loop cleanly, letting WebKit flush
             * persistent cookies/storage. Killing it immediately
             * raced that flush and lost logins. reap_children
             * collects it; PDEATHSIG still covers daemon death. */
            drop_frame_records_for_tab(tab);
            clear_choosers_for_tab(tab);
            clear_passkeys_for_tab(tab);
            for (int i = 0; i < g_n_tabs; i++)
                if (g_tabs[i] == tab) {
                    memmove(&g_tabs[i], &g_tabs[i + 1],
                            sizeof(Tab *) * (size_t)(g_n_tabs - i - 1));
                    g_n_tabs--;
                    break;
                }
            if (tab->active) {
                Tab *next = active_tab_for(tab->owner);
                if (next)
                    set_active_tab(next);
            }
            Json *r = json_new_obj();
            json_obj_set(r, "closed", json_new_str(id));
            json_free(tab->state);
            free(tab->err_buf);
            free(tab->owner);
            free(tab->id);
            free(tab);
            return reply_ok(r);
        }
        if (strcmp(verb, "activate") == 0) {
            Tab *old = active_tab_for(tab->owner);
            if (old && old != tab) {
                Json *cmd = json_new_obj();
                json_obj_set(cmd, "cmd", json_new_str("focus"));
                json_obj_set(cmd, "focused", json_new_bool(false));
                tab_send(old, cmd);
            }
            set_active_tab(tab);
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str("focus"));
            json_obj_set(cmd, "focused", json_new_bool(true));
            tab_send(tab, cmd);
            Json *r = json_new_obj();
            json_obj_set(r, "activeId", json_new_str(id));
            return reply_ok(r);
        }
        if (strcmp(verb, "share") == 0) {
            Json *r = json_new_obj();
            json_obj_set(r, "url", json_new_str(
                             json_obj_get_str(tab->state, "url", "")));
            return reply_ok(r);
        }
        if (strcmp(verb, "reload") == 0 && tab->fd < 0) {
            /* Reload on a crashed tab respawns at the same URL. */
            const char *url = json_obj_get_str(tab->state, "url", "");
            char *url_copy = strdup(url);
            respawn_tab(tab, url_copy, true);
            free(url_copy);
            Json *r = json_new_obj();
            json_obj_set(r, "tab", tab_state_clone(tab));
            return reply_ok(r);
        }
        if (strcmp(verb, "navigate") == 0 && tab->fd < 0) {
            /* Navigate on a crashed tab respawns it at the new URL
             * (capped). Before this, navigate returned tab-crashed
             * and the shell silently reset the address pill to
             * Start Page (GF65 2026-12-20). */
            const char *url = arg_str(args, 1);
            if (!url)
                return reply_err(2, "usage: navigate <id> <url>");
            if (!url_acceptable(url))
                return reply_err(1, "bad-url");
            log_msg("tab %s navigate %s while crashed; respawning",
                    tab->id, url);
            if (!respawn_tab(tab, url, false)) {
                /* Cap reached or spawn failed: honest error, and
                 * record the attempted URL so the crash overlay
                 * names what failed instead of Start Page. */
                json_obj_set(tab->state, "url", json_new_str(url));
                json_obj_set(tab->state, "loading", json_new_bool(false));
                broadcast_tab_state(tab);
                return reply_err(1, "tab-crashed");
            }
            Json *r = json_new_obj();
            json_obj_set(r, "tab", tab_state_clone(tab));
            return reply_ok(r);
        }
        if (tab->fd < 0)
            return reply_err(1, "tab-crashed");

        if (strcmp(verb, "navigate") == 0) {
            const char *url = arg_str(args, 1);
            if (!url)
                return reply_err(2, "usage: navigate <id> <url>");
            if (!url_acceptable(url))
                return reply_err(1, "bad-url");
            json_obj_set(tab->state, "url", json_new_str(url));
            json_obj_set(tab->state, "loading",
                         json_new_bool(!webd_is_blank_url(url)));
            json_obj_set(tab->state, "progress", json_new_num(0));
            json_obj_set(tab->state, "trackersBlocked", json_new_num(0));
            log_msg("tab %s navigate %s", tab->id, url);
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str("navigate"));
            json_obj_set(cmd, "url", json_new_str(url));
            tab_send(tab, cmd);
        } else if (strcmp(verb, "exit-fullscreen") == 0) {
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str(verb));
            tab_send(tab, cmd);
            json_obj_set(tab->state, "fullscreen", json_new_bool(false));
        } else if (strcmp(verb, "back") == 0 || strcmp(verb, "forward") == 0 ||
                   strcmp(verb, "reload") == 0 || strcmp(verb, "stop") == 0) {
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str(verb));
            tab_send(tab, cmd);
            json_obj_set(tab->state, "loading",
                         json_new_bool(strcmp(verb, "stop") != 0));
        } else if (strcmp(verb, "zoom") == 0) {
            const char *factor = arg_str(args, 1);
            if (!factor)
                return reply_err(2, "usage: zoom <id> <factor>");
            double zoom = webd_clamp_zoom(strtod(factor, NULL));
            json_obj_set(tab->state, "zoom", json_new_num(zoom));
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str("zoom"));
            json_obj_set(cmd, "zoom", json_new_num(zoom));
            tab_send(tab, cmd);
        } else if (strcmp(verb, "resize") == 0) {
            const char *w = arg_str(args, 1);
            const char *h = arg_str(args, 2);
            const char *scale = arg_str(args, 3);
            if (!w || !h)
                return reply_err(2, "usage: resize <id> <width> <height> [scale]");
            tab->width = atoi(w);
            tab->height = atoi(h);
            if (tab->width < 1) tab->width = 1;
            if (tab->height < 1) tab->height = 1;
            if (scale)
                tab->scale = strtod(scale, NULL);
            if (tab->scale <= 0)
                tab->scale = 1;
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str("resize"));
            json_obj_set(cmd, "width", json_new_num(tab->width));
            json_obj_set(cmd, "height", json_new_num(tab->height));
            json_obj_set(cmd, "scale", json_new_num(tab->scale));
            tab_send(tab, cmd);
        } else if (strcmp(verb, "input") == 0) {
            const char *event_json = arg_str(args, 1);
            if (!event_json)
                return reply_err(2, "usage: input <id> <event-json>");
            Json *event = json_parse(event_json);
            if (!event || event->type != JSON_OBJ) {
                json_free(event);
                return reply_err(2, "input event must be a JSON object");
            }
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str("input"));
            json_obj_set(cmd, "event", event);
            tab_send(tab, cmd);
        } else if (strcmp(verb, "find") == 0) {
            const char *text = arg_str(args, 1);
            if (!text)
                return reply_err(2, "usage: find <id> <text>");
            Json *extra = json_new_obj();
            json_obj_set(extra, "text", json_new_str(text));
            return tab_request(tab, "find", extra, 3000);
        } else if (strcmp(verb, "reader") == 0) {
            return tab_request(tab, "reader", NULL, 5000);
        } else if (strcmp(verb, "pwa-manifest") == 0) {
            return tab_request(tab, "pwa-manifest", NULL, 5000);
        } else if (strcmp(verb, "pwa-install") == 0) {
            /* Add to Dock: fetch the tab's real manifest (with the
             * icon bytes), validate it, and package a real unsigned
             * .sevyn user bundle under the state dir. The Browser
             * app then installs it through appd (`sevyn app
             * install`), which owns the registry, the signature
             * policy and EVENT INSTALLED — webd runs as the
             * unprivileged browser user and must never write the
             * registry itself. Reply: {bundle:{id,name,path}}. */
            if (tab->is_private)
                return reply_err(1, "private-tab: open the site in a "
                                    "normal tab to add it to the Dock");
            Json *extra = json_new_obj();
            json_obj_set(extra, "icon", json_new_bool(true));
            Reply mr = tab_request(tab, "pwa-manifest", extra, 8000);
            if (mr.code != 0)
                return mr;
            Json *manifest = json_obj_get(mr.result, "manifest");
            PwaApp app;
            char perr[256];
            if (pwa_validate_manifest(manifest, &app, perr,
                                      sizeof(perr)) != 0) {
                json_free(mr.result);
                return reply_err(1, perr);
            }
            json_free(mr.result);
            Reply reply = write_pwa_bundle_reply(&app);
            pwa_app_free(&app);
            return reply;
        }
        Json *r = json_new_obj();
        json_obj_set(r, "tab", tab_state_clone(tab));
        return reply_ok(r);
    }

    /* history / bookmarks / reading / privacy */
    if (strcmp(verb, "history") == 0) {
        int limit = 200;
        for (size_t i = 0; args && i < args->len; i++) {
            const char *a = arg_str(args, (int)i);
            if (a && strcmp(a, "--limit") == 0 && arg_str(args, (int)i + 1))
                limit = atoi(arg_str(args, (int)i + 1));
        }
        Json *hist = store_history(g_store);
        Json *entries = json_new_arr();
        for (size_t i = 0; i < hist->len && (int)i < limit; i++)
            json_arr_push(entries, json_clone(hist->items[i]));
        Json *r = json_new_obj();
        json_obj_set(r, "entries", entries);
        return reply_ok(r);
    }
    if (strcmp(verb, "clear-history") == 0) {
        Json *r = json_new_obj();
        json_obj_set(r, "cleared", json_new_num(store_clear_history(g_store)));
        return reply_ok(r);
    }
    if (strcmp(verb, "bookmarks") == 0 ||
        (strcmp(verb, "bookmark") == 0 && arg_str(args, 0) &&
         (strcmp(arg_str(args, 0), "add") == 0 ||
          strcmp(arg_str(args, 0), "remove") == 0))) {
        if (strcmp(verb, "bookmark") == 0 &&
            strcmp(arg_str(args, 0), "add") == 0) {
            const char *url = arg_str(args, 1);
            const char *title = arg_str(args, 2);
            if (!url)
                return reply_err(2, "usage: bookmark add <url> <title>");
            store_add_bookmark(g_store, url, title ? title : "");
        } else if (strcmp(verb, "bookmark") == 0) {
            const char *id = arg_str(args, 1);
            if (!id)
                return reply_err(2, "usage: bookmark remove <id>");
            store_remove_bookmark(g_store, id);
        }
        Json *r = json_new_obj();
        json_obj_set(r, "bookmarks", json_clone(store_bookmarks(g_store)));
        return reply_ok(r);
    }
    if (strcmp(verb, "reading-list") == 0 ||
        (strcmp(verb, "reading") == 0 && arg_str(args, 0) &&
         (strcmp(arg_str(args, 0), "add") == 0 ||
          strcmp(arg_str(args, 0), "remove") == 0))) {
        if (strcmp(verb, "reading") == 0 &&
            strcmp(arg_str(args, 0), "add") == 0) {
            const char *url = arg_str(args, 1);
            if (!url)
                return reply_err(2, "usage: reading add <url>");
            const char *title = "";
            for (int i = 0; i < g_n_tabs; i++)
                if (strcmp(json_obj_get_str(g_tabs[i]->state, "url", ""), url) == 0)
                    title = json_obj_get_str(g_tabs[i]->state, "title", "");
            store_add_reading(g_store, url, title, 0);
        } else if (strcmp(verb, "reading") == 0) {
            const char *id = arg_str(args, 1);
            if (!id)
                return reply_err(2, "usage: reading remove <id>");
            store_remove_reading(g_store, id);
        }
        Json *r = json_new_obj();
        json_obj_set(r, "items", json_clone(store_reading(g_store)));
        return reply_ok(r);
    }
    if (strcmp(verb, "privacy-report") == 0) {
        Json *r = json_new_obj();
        json_obj_set(r, "report", store_privacy_report(g_store));
        return reply_ok(r);
    }

    /* downloads */
    if (strcmp(verb, "downloads") == 0 ||
        (strcmp(verb, "download") == 0 && arg_str(args, 0) &&
         (strcmp(arg_str(args, 0), "cancel") == 0 ||
          strcmp(arg_str(args, 0), "reveal") == 0))) {
        if (strcmp(verb, "download") == 0) {
            const char *action = arg_str(args, 0);
            const char *id = arg_str(args, 1);
            if (!id)
                return reply_err(2, "usage: download cancel|reveal <id>");
            Json *found = NULL;
            for (size_t i = 0; i < g_downloads->len; i++)
                if (strcmp(json_obj_get_str(g_downloads->items[i], "id", ""), id) == 0)
                    found = g_downloads->items[i];
            if (!found)
                return reply_err(1, "no-such-download");
            if (strcmp(action, "cancel") == 0) {
                Tab *owner = find_tab(json_obj_get_str(found, "_tab", ""));
                if (owner && owner->fd >= 0) {
                    Json *cmd = json_new_obj();
                    json_obj_set(cmd, "cmd", json_new_str("download-cancel"));
                    json_obj_set(cmd, "id", json_new_str(id));
                    tab_send(owner, cmd);
                }
                json_obj_set(found, "state", json_new_str("cancelled"));
            } else if (strcmp(json_obj_get_str(found, "state", ""), "done") != 0) {
                return reply_err(1, "download-not-done");
            }
            /* reveal: the shell/system opens `path`; the daemon
             * never execs a downloaded file. scanned stays false
             * until a scanner hook exists (README) — not claimed. */
        }
        Json *r = json_new_obj();
        json_obj_set(r, "downloads", downloads_public());
        return reply_ok(r);
    }

    /* extensions: no WebExtensions engine in WPE's GLib API. The
     * list is honestly empty; mutating an unknown id errors. */
    if (strcmp(verb, "extensions") == 0) {
        Json *r = json_new_obj();
        json_obj_set(r, "extensions", json_new_arr());
        return reply_ok(r);
    }
    if (strcmp(verb, "extension") == 0) {
        return reply_err(1, "no-such-extension");
    }

    if (strcmp(verb, "permission") == 0) {
        const char *host = arg_str(args, 0);
        const char *perm = arg_str(args, 1);
        const char *decision = arg_str(args, 2);
        static const char *const perms[] = {
            "camera", "microphone", "location", "notifications",
            "clipboard", NULL
        };
        bool perm_ok = false;
        for (int i = 0; perms[i]; i++)
            if (perm && strcmp(perm, perms[i]) == 0)
                perm_ok = true;
        if (!host || !perm_ok || !decision ||
            (strcmp(decision, "grant") != 0 && strcmp(decision, "deny") != 0))
            return reply_err(2, "usage: permission <host> "
                                "<camera|microphone|location|notifications|clipboard> "
                                "grant|deny");
        bool granted = strcmp(decision, "grant") == 0;
        store_set_permission(g_store, host, perm, granted);
        /* Push to every tab: resolves any pending request and
         * governs future ones without a restart. */
        for (int i = 0; i < g_n_tabs; i++) {
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str("permission"));
            json_obj_set(cmd, "host", json_new_str(host));
            json_obj_set(cmd, "permission", json_new_str(perm));
            json_obj_set(cmd, "granted", json_new_bool(granted));
            tab_send(g_tabs[i], cmd);
        }
        Json *d = json_new_obj();
        json_obj_set(d, "host", json_new_str(host));
        json_obj_set(d, "permission", json_new_str(perm));
        json_obj_set(d, "granted", json_new_bool(granted));
        Json *r = json_new_obj();
        json_obj_set(r, "decision", d);
        return reply_ok(r);
    }

    return reply_err(2, "unknown-verb");
}

/* --- clients -------------------------------------------------------- */

static Client *find_client(int fd)
{
    for (int i = 0; i < g_n_clients; i++)
        if (g_clients[i].fd == fd)
            return &g_clients[i];
    return NULL;
}

static void remove_client(int fd)
{
    for (int i = 0; i < g_n_clients; i++) {
        if (g_clients[i].fd != fd)
            continue;
        /* A departing host releases every frame it still holds,
         * or the tab would stall on unreleased buffers. */
        for (int k = 0; k < g_n_frames;) {
            FrameRecord *rec = &g_frames[k];
            bool owned = false;
            for (int o = 0; o < rec->n_owners; o++)
                if (rec->owners[o] == fd)
                    owned = true;
            if (owned) {
                Tab *tab = rec->tab;
                long seq = rec->seq;
                /* force-release regardless of other owners: they
                 * get the next frame; holding for a dead peer is
                 * the stall we must avoid. Other owners' later
                 * releases become no-ops. */
                g_frames[k] = g_frames[--g_n_frames];
                Json *rel = json_new_obj();
                json_obj_set(rel, "cmd", json_new_str("release"));
                json_obj_set(rel, "seq", json_new_num((double)seq));
                tab_send(tab, rel);
            } else {
                k++;
            }
        }
        free(g_clients[i].tab_filter);
        close(fd);
        g_clients[i] = g_clients[--g_n_clients];
        return;
    }
}

static void send_reply(int fd, Reply *reply)
{
    Json *msg = json_new_obj();
    json_obj_set(msg, "code", json_new_num(reply->code));
    if (reply->code == 0)
        json_obj_set(msg, "result", reply->result ? reply->result : json_new_obj());
    else
        json_obj_set(msg, "error", json_new_str(reply->error ? reply->error : "error"));
    send_packet_retry(fd, msg, NULL, 0);
    json_free(msg);
    free(reply->error);
    reply->result = NULL;
    reply->error = NULL;
}

/* Host-channel messages on a subscriber connection. */
static void handle_host_message(Client *client, Json *msg)
{
    const char *type = json_obj_get_str(msg, "type", "");
    const char *tab_id = json_obj_get_str(msg, "tabId", NULL);
    Tab *tab = find_tab(tab_id);
    if (strcmp(type, "release") == 0) {
        if (tab)
            release_frame(tab, (long)json_obj_get_num(msg, "seq", -1), client->fd);
    } else if (strcmp(type, "input") == 0 && tab && tab->fd >= 0) {
        Json *event = json_obj_get(msg, "event");
        if (event && event->type == JSON_OBJ) {
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str("input"));
            json_obj_set(cmd, "event", json_clone(event));
            tab_send(tab, cmd);
        }
    } else if (strcmp(type, "resize") == 0 && tab) {
        tab->width = (int)json_obj_get_num(msg, "width", tab->width);
        tab->height = (int)json_obj_get_num(msg, "height", tab->height);
        tab->scale = json_obj_get_num(msg, "scale", tab->scale);
        if (tab->width < 1) tab->width = 1;
        if (tab->height < 1) tab->height = 1;
        if (tab->scale <= 0) tab->scale = 1;
        Json *cmd = json_new_obj();
        json_obj_set(cmd, "cmd", json_new_str("resize"));
        json_obj_set(cmd, "width", json_new_num(tab->width));
        json_obj_set(cmd, "height", json_new_num(tab->height));
        json_obj_set(cmd, "scale", json_new_num(tab->scale));
        tab_send(tab, cmd);
    } else if (strcmp(type, "focus") == 0 && tab) {
        Json *cmd = json_new_obj();
        json_obj_set(cmd, "cmd", json_new_str("focus"));
        json_obj_set(cmd, "focused",
                     json_new_bool(json_obj_get_bool(msg, "focused", true)));
        tab_send(tab, cmd);
    }
}

static void process_client_packet(int fd, char *text)
{
    Client *client = find_client(fd);
    if (!client)
        return;
    Json *msg = json_parse(text);
    if (!msg) {
        Reply r = reply_err(2, "bad-json");
        send_reply(fd, &r);
        return;
    }
    if (client->subscriber) {
        handle_host_message(client, msg);
        json_free(msg);
        return;
    }
    const char *verb = json_obj_get_str(msg, "verb", "");
    if (strcmp(verb, "frame-subscribe") == 0) {
        Json *args = json_obj_get(msg, "args");
        const char *filter = arg_str(args, 0);
        client->subscriber = true;
        client->tab_filter = filter ? strdup(filter) : NULL;
        Json *r = json_new_obj();
        json_obj_set(r, "subscribed", json_new_bool(true));
        if (filter)
            json_obj_set(r, "tabId", json_new_str(filter));
        Reply reply = reply_ok(r);
        send_reply(fd, &reply);
        /* Current state for every matching tab + a repaint request
         * so the host gets a frame without waiting for page damage. */
        for (int i = 0; i < g_n_tabs; i++) {
            Tab *tab = g_tabs[i];
            if (filter && strcmp(filter, tab->id) != 0)
                continue;
            Json *state_msg = json_new_obj();
            json_obj_set(state_msg, "type", json_new_str("tab-state"));
            json_obj_set(state_msg, "tab", tab_state_clone(tab));
            send_packet_retry(fd, state_msg, NULL, 0);
            json_free(state_msg);
            Json *cmd = json_new_obj();
            json_obj_set(cmd, "cmd", json_new_str("repaint"));
            tab_send(tab, cmd);
        }
        json_free(msg);
        return;
    }
    /* While a tab_request is waiting, queue ordinary verbs so the
     * single-threaded loop stays re-entrancy-safe; host/input
     * traffic above is never queued. */
    if (g_wait.tab && strcmp(verb, "input") != 0 && strcmp(verb, "resize") != 0) {
        if (g_n_queue < (int)(sizeof(g_queue) / sizeof(g_queue[0]))) {
            g_queue[g_n_queue].fd = fd;
            g_queue[g_n_queue].text = strdup(text);
            g_n_queue++;
        } else {
            Reply r = reply_err(1, "daemon-busy");
            send_reply(fd, &r);
        }
        json_free(msg);
        return;
    }
    Json *args = json_obj_get(msg, "args");
    Reply reply = dispatch(verb, args);
    send_reply(fd, &reply);
    json_free(msg);
}

/* --- main loop -------------------------------------------------------- */

static int g_listen_fd = -1;

static void on_signal(int sig)
{
    g_shutdown_sig = sig;
    g_shutdown = 1;
    if (g_wake_w >= 0) {
        char b = 'x';
        ssize_t ignored = write(g_wake_w, &b, 1);
        (void)ignored;
    }
}
static void on_sigchld(int sig)
{
    (void)sig;
    if (g_wake_w >= 0) {
        char b = 'c';
        ssize_t ignored = write(g_wake_w, &b, 1);
        (void)ignored;
    }
}

static void pump_once(int timeout_ms)
{
    struct pollfd pfds[2 + 2 * MAX_TABS + MAX_CLIENTS];
    int kinds[2 + 2 * MAX_TABS + MAX_CLIENTS]; /* 0 listen 1 wake 2 tab 3 client 4 tab-stderr */
    void *owners[2 + 2 * MAX_TABS + MAX_CLIENTS];
    int n = 0;
    pfds[n] = (struct pollfd){ .fd = g_listen_fd, .events = POLLIN };
    kinds[n] = 0; owners[n] = NULL; n++;
    pfds[n] = (struct pollfd){ .fd = g_wake_r, .events = POLLIN };
    kinds[n] = 1; owners[n] = NULL; n++;
    for (int i = 0; i < g_n_tabs; i++) {
        if (g_tabs[i]->fd < 0)
            continue;
        pfds[n] = (struct pollfd){ .fd = g_tabs[i]->fd, .events = POLLIN };
        kinds[n] = 2; owners[n] = g_tabs[i]; n++;
    }
    for (int i = 0; i < g_n_tabs; i++) {
        if (g_tabs[i]->err_fd < 0)
            continue;
        pfds[n] = (struct pollfd){ .fd = g_tabs[i]->err_fd, .events = POLLIN };
        kinds[n] = 4; owners[n] = g_tabs[i]; n++;
    }
    for (int i = 0; i < g_n_clients; i++) {
        pfds[n] = (struct pollfd){ .fd = g_clients[i].fd, .events = POLLIN };
        kinds[n] = 3; owners[n] = &g_clients[i]; n++;
    }
    int rc = poll(pfds, (nfds_t)n, timeout_ms);
    if (rc <= 0)
        return;
    /* Snapshot fds: handlers may add/remove clients and tabs. */
    for (int i = 0; i < n; i++) {
        if (!(pfds[i].revents & (POLLIN | POLLHUP | POLLERR)))
            continue;
        if (kinds[i] == 0) {
            int fd = accept(g_listen_fd, NULL, NULL);
            if (fd >= 0) {
                if (g_n_clients < MAX_CLIENTS) {
                    set_nonblock(fd);
                    g_clients[g_n_clients].fd = fd;
                    g_clients[g_n_clients].subscriber = false;
                    g_clients[g_n_clients].tab_filter = NULL;
                    g_n_clients++;
                } else {
                    close(fd);
                }
            }
        } else if (kinds[i] == 1) {
            char buf[64];
            ssize_t ignored = read(g_wake_r, buf, sizeof(buf));
            (void)ignored;
            reap_children();
        } else if (kinds[i] == 2) {
            Tab *tab = owners[i];
            /* Tab may have been closed by an earlier handler. */
            bool alive = false;
            for (int k = 0; k < g_n_tabs; k++)
                if (g_tabs[k] == tab)
                    alive = true;
            if (!alive || tab->fd != pfds[i].fd)
                continue;
            for (;;) {
                int fds[WEBD_MAX_FDS];
                int n_fds = 0;
                errno = 0;
                char *text = webd_recv_packet(tab->fd, fds, &n_fds);
                if (!text) {
                    if (errno == EAGAIN || errno == EWOULDBLOCK)
                        break;
                    if (!tab->closing) {
                        /* Get the signal/exit code: the channel
                         * HUP can land a beat before the child is
                         * a zombie, and marking the generic reason
                         * first loses the real exit code forever
                         * (mark_tab_crashed clears the pid reap
                         * matches on). Give reap a short window;
                         * only a still-running tab that closed
                         * its channel gets the generic reason. */
                        for (int attempt = 0;
                             attempt < 50 && tab->fd >= 0; attempt++) {
                            reap_children();
                            if (tab->fd >= 0)
                                usleep(10000);
                        }
                        if (tab->fd >= 0)
                            mark_tab_crashed(tab,
                                             "tab process closed its channel");
                    }
                    break;
                }
                handle_tab_packet(tab, text, fds, n_fds);
                free(text);
                if (tab->fd < 0)
                    break;
            }
        } else if (kinds[i] == 4) {
            Tab *tab = owners[i];
            bool alive = false;
            for (int k = 0; k < g_n_tabs; k++)
                if (g_tabs[k] == tab)
                    alive = true;
            if (alive && tab->err_fd == pfds[i].fd)
                drain_tab_stderr(tab, false);
        } else if (kinds[i] == 3) {
            int fd = pfds[i].fd;
            if (!find_client(fd))
                continue;
            for (;;) {
                errno = 0;
                char *text = webd_recv_packet(fd, NULL, NULL);
                if (!text) {
                    if (errno != EAGAIN && errno != EWOULDBLOCK)
                        remove_client(fd);
                    break;
                }
                process_client_packet(fd, text);
                free(text);
                if (!find_client(fd))
                    break;
            }
        }
    }
    reap_children();
}

/* Ensure the socket's parent dir exists and is owned by the user
 * webd will drop to. Init also creates it, but unchecked: a silent
 * init failure left dropped webd unable to bind, dead all session
 * (GF65 2026-12-20). Runs as root before the drop; a no-op when
 * the dir already exists with the right owner. */
static void ensure_socket_dir(const char *socket_path,
                              const char *user)
{
    char *copy = strdup(socket_path);
    if (!copy)
        return;
    char *slash = strrchr(copy, '/');
    if (!slash || slash == copy) {
        free(copy);
        return;
    }
    *slash = '\0';
    /* mkdir -p for the parent chain (best effort). */
    for (char *q = copy + 1; *q; q++) {
        if (*q == '/') {
            *q = '\0';
            mkdir(copy, 0755);
            *q = '/';
        }
    }
    mkdir(copy, 0755);
    /* Clients (root host/CLI today, any sevyn-web-group client
     * tomorrow) must traverse the dir; a pre-existing 0700 dir
     * would read as daemon-not-running to them. */
    chmod(copy, 0755);
    if (user && getuid() == 0) {
        struct passwd *pw = getpwnam(user);
        if (pw && chown(copy, pw->pw_uid, pw->pw_gid) != 0)
            fprintf(stderr,
                    "sevyn-webd: chown %s to %s: %s\n",
                    copy, user, strerror(errno));
    }
    free(copy);
}

int main(int argc, char **argv)
{
    if (argc > 1 && strcmp(argv[1], "--tab-process") == 0)
        return tab_process_main(argc, argv);
    if (argc > 1 && strcmp(argv[1], "--version") == 0) {
        printf("sevyn-webd %s (%s)\n", SEVYN_WEBD_VERSION, SEVYN_WEBD_ENGINE);
        return 0;
    }
    /* Init helper: drop to the browser user, then exec a session
     * service (the session D-Bus daemon) as that user, so its
     * socket is owned by the same uid webd connects as. */
    if (argc > 4 && strcmp(argv[1], "--exec-as-user") == 0 &&
        strcmp(argv[3], "--") == 0) {
        if (drop_to_user(argv[2]) != 0) {
            fprintf(stderr, "sevyn-webd: exec-as-user %s drop "
                    "failed, exiting 124\n", argv[2]);
            return 124;
        }
        fprintf(stderr, "sevyn-webd: exec-as-user %s uid %d gid %d "
                "exec %s\n", argv[2], (int)getuid(), (int)getgid(),
                argv[4]);
        fflush(stderr);
        execvp(argv[4], &argv[4]);
        fprintf(stderr, "sevyn-webd: exec-as-user %s exec %s "
                "failed errno=%d (%s), exiting 126\n",
                argv[2], argv[4], errno, strerror(errno));
        return 126;
    }

    char *socket_path = webd_socket_path();
    g_state_dir = webd_state_dir();
    const char *drop_user = NULL;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc) {
            free(socket_path);
            socket_path = strdup(argv[++i]);
        } else if (strcmp(argv[i], "--state-dir") == 0 && i + 1 < argc) {
            free(g_state_dir);
            g_state_dir = strdup(argv[++i]);
        } else if (strcmp(argv[i], "--user") == 0 && i + 1 < argc) {
            drop_user = argv[++i];
        } else if (strcmp(argv[i], "--foreground") == 0) {
            /* Always foreground; the service manager supervises. */
        } else {
            fprintf(stderr, "usage: sevyn-webd [--socket PATH] "
                            "[--state-dir DIR] [--user NAME] "
                            "[--foreground]\n");
            return 2;
        }
    }

    /* Socket dir first (as root). Bind also happens as root,
     * below, then ownership passes to the browser user and only
     * then do we drop — before listen/accept/tab spawn. Binding
     * after the drop failed EACCES on the GF65 every restart
     * (2026-12-20 log: "listen bind /run/sevyn-webd/webd.sock
     * uid 1000: Permission denied") despite init + ensure_socket_dir
     * chown/chmod re-asserts, so the dropped bind is not a
     * reliable primitive in this image's /run layout. */
    ensure_socket_dir(socket_path, drop_user);
    {
        struct stat st;
        char *copy = strdup(socket_path);
        char *slash = copy ? strrchr(copy, '/') : NULL;
        if (slash && slash != copy) {
            *slash = '\0';
            if (stat(copy, &st) == 0)
                log_msg("socket dir %s uid %d gid %d mode %o",
                        copy, (int)st.st_uid, (int)st.st_gid,
                        (unsigned)(st.st_mode & 07777));
        }
        free(copy);
        if (stat(socket_path, &st) == 0)
            log_msg("stale socket %s uid %d gid %d mode %o",
                    socket_path, (int)st.st_uid, (int)st.st_gid,
                    (unsigned)(st.st_mode & 07777));
    }

    signal(SIGPIPE, SIG_IGN);
    int wake[2];
    if (pipe(wake) != 0) {
        perror("pipe");
        return 1;
    }
    g_wake_r = wake[0];
    g_wake_w = wake[1];
    set_nonblock(g_wake_r);
    set_nonblock(g_wake_w);
    struct sigaction sa = { 0 };
    sa.sa_handler = on_signal;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sa.sa_handler = on_sigchld;
    sigaction(SIGCHLD, &sa, NULL);

    /* Refuse to steal a live daemon's socket; clear a stale one. */
    struct sockaddr_un addr = { 0 };
    addr.sun_family = AF_UNIX;
    if (strlen(socket_path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "sevyn-webd: socket path too long\n");
        return 1;
    }
    strcpy(addr.sun_path, socket_path);
    int probe = socket(AF_UNIX, SOCK_SEQPACKET, 0);
    if (probe >= 0) {
        if (connect(probe, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
            fprintf(stderr, "sevyn-webd: already running on %s\n", socket_path);
            return 1;
        }
        close(probe);
        unlink(socket_path);
    }
    /* Socket must be connectable the instant it exists: bind
     * under umask 0, then tighten to 0660 (owner+group) before
     * listen returns control to clients. */
    umask(0);
    g_listen_fd = socket(AF_UNIX, SOCK_SEQPACKET, 0);
    if (g_listen_fd < 0 || bind(g_listen_fd, (struct sockaddr *)&addr,
                                sizeof(addr)) != 0) {
        /* Name path + uid: a bare perror left the GF65 bind failure
         * undiagnosable from the log (2026-12-20). */
        fprintf(stderr, "sevyn-webd: listen bind %s uid %d: %s\n",
                socket_path, (int)getuid(), strerror(errno));
        return 1;
    }
    if (drop_user && getuid() == 0) {
        struct passwd *pw = getpwnam(drop_user);
        if (!pw || chown(socket_path, pw->pw_uid, pw->pw_gid) != 0) {
            fprintf(stderr, "sevyn-webd: chown socket %s to %s: %s\n",
                    socket_path, drop_user, strerror(errno));
            unlink(socket_path);
            return 1;
        }
    }
    chmod(socket_path, 0660);
    /* Drop before listen/accept: no client or tab ever runs
     * against a root-owned supervisor. */
    if (drop_user && drop_to_user(drop_user) != 0) {
        unlink(socket_path);
        return 1;
    }
    if (listen(g_listen_fd, 16) != 0) {
        fprintf(stderr, "sevyn-webd: listen %s uid %d: %s\n",
                socket_path, (int)getuid(), strerror(errno));
        unlink(socket_path);
        return 1;
    }
    set_nonblock(g_listen_fd);
    /* Log before store_open: absence of this line must prove bind
     * failed, not that state loading wedged after a good bind. */
    {
        gid_t groups[32];
        int ng = getgroups(32, groups);
        char gbuf[256] = "";
        size_t off = 0;
        for (int i = 0; i < ng && off < sizeof(gbuf) - 16; i++)
            off += (size_t)snprintf(gbuf + off, sizeof(gbuf) - off,
                                    "%s%d", i ? "," : "", (int)groups[i]);
        /* Groups in the log settle render/video membership from
         * the log alone (GF65 2026-12-20 permission crash loop). */
        log_msg("listening on %s (engine %s %s, state %s, uid %d "
                "gid %d groups %s)",
                socket_path, SEVYN_WEBD_ENGINE, SEVYN_WEBD_VERSION,
                g_state_dir, (int)getuid(), (int)getgid(), gbuf);
    }

    g_store = store_open(g_state_dir);
    g_downloads = json_new_arr();

    while (!g_shutdown) {
        pump_once(1000);
        while (g_n_queue > 0 && !g_wait.tab) {
            QueuedPacket q = g_queue[0];
            memmove(&g_queue[0], &g_queue[1],
                    sizeof(QueuedPacket) * (size_t)(g_n_queue - 1));
            g_n_queue--;
            if (find_client(q.fd))
                process_client_packet(q.fd, q.text);
            free(q.text);
        }
    }

    log_msg("shutting down (signal %d)", (int)g_shutdown_sig);
    for (int i = 0; i < g_n_tabs; i++) {
        g_tabs[i]->closing = true;
        if (g_tabs[i]->pid > 0)
            kill(g_tabs[i]->pid, SIGTERM);
    }
    unlink(socket_path);
    return 0;
}
