/* Stub tab engine — TEST BUILD ONLY (sevyn-webd-test).
 *
 * Implements the tab-process protocol (tab.h) with an in-memory
 * navigation stack so the control plane can be unit/integration
 * tested without WPE libraries. It renders nothing: frames are a
 * 64x64 SHM memfd so the frame/release path is exercised end to end.
 * status reports engine "stub-test" — this binary must never be
 * packaged as the real daemon (Makefile keeps the names separate).
 */
#define _GNU_SOURCE
#include "json.h"
#include "proto.h"
#include "tab.h"
#include "util.h"

#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define SUPERVISOR_FD 3
#define MAX_STACK 128

static char *g_id;
static bool g_private;
static char *g_owner;
static char *g_state_dir;
static char *g_stack[MAX_STACK];
static int g_stack_len, g_index = -1;
static double g_zoom = 1;
static int g_width = 1280, g_height = 800;
static long g_frame_seq;
static int g_trackers;

static void send_msg(Json *msg)   /* takes ownership */
{
    webd_send_packet(SUPERVISOR_FD, msg, NULL, 0);
    json_free(msg);
}

static const char *current_url(void)
{
    return g_index >= 0 ? g_stack[g_index] : "";
}

static void send_state(void)
{
    const char *url = current_url();
    char *host = webd_host_of(url);
    Json *s = json_new_obj();
    json_obj_set(s, "id", json_new_str(g_id));
    json_obj_set(s, "url", json_new_str(url));
    json_obj_set(s, "title", json_new_str(
        webd_is_blank_url(url) ? (g_private ? "Private" : "Start Page")
                               : (*host ? host : url)));
    free(host);
    json_obj_set(s, "private", json_new_bool(g_private));
    json_obj_set(s, "loading", json_new_bool(false));
    json_obj_set(s, "progress", json_new_num(1));
    json_obj_set(s, "canGoBack", json_new_bool(g_index > 0));
    json_obj_set(s, "canGoForward",
                 json_new_bool(g_index >= 0 && g_index < g_stack_len - 1));
    json_obj_set(s, "zoom", json_new_num(g_zoom));
    json_obj_set(s, "readerAvailable",
                 json_new_bool(strstr(url, "article") != NULL));
    json_obj_set(s, "pwaInstallable",
                 json_new_bool(strstr(url, "pwa") != NULL));
    json_obj_set(s, "trackersBlocked", json_new_num(g_trackers));
    json_obj_set(s, "fullscreen", json_new_bool(false));
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("state"));
    json_obj_set(msg, "state", s);
    send_msg(msg);
}

static void send_frame(void)
{
    int w = 64, h = 64, stride = w * 4;
    int fd = memfd_create("sevyn-webd-stub-frame", 0);
    if (fd < 0)
        return;
    if (ftruncate(fd, stride * h) != 0) {
        close(fd);
        return;
    }
    unsigned char *px = mmap(NULL, (size_t)stride * h, PROT_READ | PROT_WRITE,
                             MAP_SHARED, fd, 0);
    if (px != MAP_FAILED) {
        memset(px, 0x5B, (size_t)stride * h);
        munmap(px, (size_t)stride * h);
    }
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("frame"));
    json_obj_set(msg, "seq", json_new_num((double)++g_frame_seq));
    json_obj_set(msg, "kind", json_new_str("shm"));
    json_obj_set(msg, "width", json_new_num(w));
    json_obj_set(msg, "height", json_new_num(h));
    json_obj_set(msg, "stride", json_new_num(stride));
    json_obj_set(msg, "format", json_new_str("argb8888"));
    webd_send_packet(SUPERVISOR_FD, msg, &fd, 1);
    json_free(msg);
    close(fd);
}

static void commit_navigation(void)
{
    const char *url = current_url();
    g_trackers = strstr(url, "trackers") ? 3 : 0;
    send_state();
    if (!g_private && !webd_is_blank_url(url)) {
        char *host = webd_host_of(url);
        Json *hist = json_new_obj();
        json_obj_set(hist, "type", json_new_str("history"));
        json_obj_set(hist, "url", json_new_str(url));
        json_obj_set(hist, "title", json_new_str(host));
        send_msg(hist);
        if (g_trackers > 0) {
            Json *tr = json_new_obj();
            json_obj_set(tr, "type", json_new_str("tracker"));
            json_obj_set(tr, "host", json_new_str(host));
            json_obj_set(tr, "blocked", json_new_num(g_trackers));
            send_msg(tr);
        }
        free(host);
    }
    send_frame();
    /* Popup proof (test build only): a page that window.opens —
     * sent twice, the way tab_wpe's create + new-window policy
     * both fire; the supervisor must open exactly one new tab
     * inheriting this tab's privacy. */
    if (strstr(url, "popup-test")) {
        for (int i = 0; i < 2; i++) {
            Json *pop = json_new_obj();
            json_obj_set(pop, "type", json_new_str("open-popup"));
            json_obj_set(pop, "url",
                         json_new_str("https://popup.example/oauth"));
            send_msg(pop);
        }
    }
    /* File-chooser proof (test build only): a page whose upload
     * control was tapped — one ask per navigation to a URL
     * containing "file-chooser", same shape tab_wpe sends. */
    if (strstr(url, "file-chooser")) {
        char *host = webd_host_of(url);
        Json *accept = json_new_arr();
        json_arr_push(accept, json_new_str("image/*"));
        json_arr_push(accept, json_new_str(".pdf"));
        Json *ask = json_new_obj();
        json_obj_set(ask, "type", json_new_str("file-chooser-request"));
        json_obj_set(ask, "id", json_new_str("fc-stub-1"));
        json_obj_set(ask, "host", json_new_str(host));
        json_obj_set(ask, "multiple", json_new_bool(true));
        json_obj_set(ask, "accept", accept);
        send_msg(ask);
        free(host);
    }
    /* Passkey proof (test build only): a page calling
     * navigator.credentials.get — one ask per navigation to a URL
     * containing "passkey-test", same shape tab_wpe's bridge
     * forwards. "passkey-spoof" claims a foreign origin; the
     * supervisor must refuse to park it. */
    if (strstr(url, "passkey-test") || strstr(url, "passkey-spoof")) {
        char *host = webd_host_of(url);
        char origin[300];
        snprintf(origin, sizeof(origin), "https://%s",
                 strstr(url, "passkey-spoof") ? "evil.example" : host);
        Json *request = json_new_obj();
        json_obj_set(request, "origin", json_new_str(origin));
        json_obj_set(request, "rpId", json_new_str(host));
        json_obj_set(request, "challenge",
                     json_new_str("AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"));
        json_obj_set(request, "allowCredentials", json_new_arr());
        Json *ask = json_new_obj();
        json_obj_set(ask, "type", json_new_str("passkey-request"));
        json_obj_set(ask, "id", json_new_str("pk-stub-1"));
        json_obj_set(ask, "kind", json_new_str("get"));
        json_obj_set(ask, "request", request);
        send_msg(ask);
        free(host);
    }
}

static void navigate(const char *url)
{
    while (g_stack_len > g_index + 1)
        free(g_stack[--g_stack_len]);
    if (g_stack_len < MAX_STACK) {
        g_stack[g_stack_len++] = strdup(url);
        g_index = g_stack_len - 1;
    }
    commit_navigation();
}

static void respond(long req, Json *result, const char *error)
{
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("response"));
    json_obj_set(msg, "req", json_new_num((double)req));
    if (error)
        json_obj_set(msg, "error", json_new_str(error));
    else
        json_obj_set(msg, "result", result);
    send_msg(msg);
}

int tab_process_main(int argc, char **argv)
{
    g_id = strdup(argc > 2 ? argv[2] : "tab-?");
    for (int i = 3; i < argc; i++) {
        if (strcmp(argv[i], "--private") == 0)
            g_private = true;
        else if (strcmp(argv[i], "--width") == 0 && i + 1 < argc)
            g_width = atoi(argv[++i]);
        else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc)
            g_height = atoi(argv[++i]);
        else if (strcmp(argv[i], "--owner") == 0 && i + 1 < argc)
            g_owner = strdup(argv[++i]);
        else if (strcmp(argv[i], "--state-dir") == 0 && i + 1 < argc)
            g_state_dir = strdup(argv[++i]);
    }
    if (!g_owner)
        g_owner = strdup("browser");
    if (!g_state_dir)
        g_state_dir = strdup("/tmp/sevyn-webd-state");
    /* Round 4: prove tab stderr is captured + prefixed by the
     * supervisor into the web log (silent-127 diagnosis). */
    fprintf(stderr, "sevyn-webd tab %s: stub starting pid %d\n",
            g_id, (int)getpid());
    /* Mirror tab_wpe's per-owner persistent profile layout so
     * integration tests can assert the supervisor passes
     * --owner and each PWA lands in its own profile dir. */
    if (g_private)
        fprintf(stderr,
                "sevyn-webd tab %s: ephemeral profile owner=%s\n",
                g_id, g_owner);
    else if (strcmp(g_owner, "browser") == 0)
        fprintf(stderr,
                "sevyn-webd tab %s: persistent profile owner=%s "
                "data=%s/profile cookies=%s/profile/cookies.sqlite\n",
                g_id, g_owner, g_state_dir, g_state_dir);
    else
        fprintf(stderr,
                "sevyn-webd tab %s: persistent profile owner=%s "
                "data=%s/profiles/%s/profile "
                "cookies=%s/profiles/%s/profile/cookies.sqlite\n",
                g_id, g_owner, g_state_dir, g_owner, g_state_dir,
                g_owner);
    fflush(stderr);
    Json *ready = json_new_obj();
    json_obj_set(ready, "type", json_new_str("ready"));
    /* state filled by send_state shape: reuse via a state packet */
    json_free(ready);
    send_state();

    for (;;) {
        struct pollfd pfd = { .fd = SUPERVISOR_FD, .events = POLLIN };
        if (poll(&pfd, 1, -1) <= 0)
            continue;
        char *text = webd_recv_packet(SUPERVISOR_FD, NULL, NULL);
        if (!text)
            return 0;                    /* supervisor gone: exit */
        Json *cmd = json_parse(text);
        free(text);
        if (!cmd)
            continue;
        const char *name = json_obj_get_str(cmd, "cmd", "");
        long req = (long)json_obj_get_num(cmd, "req", -1);
        if (strcmp(name, "close") == 0) {
            json_free(cmd);
            return 0;
        } else if (strcmp(name, "init") == 0) {
            g_width = (int)json_obj_get_num(cmd, "width", g_width);
            g_height = (int)json_obj_get_num(cmd, "height", g_height);
            g_zoom = webd_clamp_zoom(json_obj_get_num(cmd, "zoom", 1));
        } else if (strcmp(name, "navigate") == 0) {
            navigate(json_obj_get_str(cmd, "url", ""));
        } else if (strcmp(name, "back") == 0) {
            if (g_index > 0)
                g_index--;
            commit_navigation();
        } else if (strcmp(name, "forward") == 0) {
            if (g_index < g_stack_len - 1)
                g_index++;
            commit_navigation();
        } else if (strcmp(name, "reload") == 0) {
            commit_navigation();
        } else if (strcmp(name, "stop") == 0) {
            send_state();
        } else if (strcmp(name, "zoom") == 0) {
            g_zoom = webd_clamp_zoom(json_obj_get_num(cmd, "zoom", 1));
            send_state();
        } else if (strcmp(name, "resize") == 0) {
            g_width = (int)json_obj_get_num(cmd, "width", g_width);
            g_height = (int)json_obj_get_num(cmd, "height", g_height);
            send_frame();
        } else if (strcmp(name, "repaint") == 0) {
            send_frame();
        } else if (strcmp(name, "find") == 0) {
            const char *needle = json_obj_get_str(cmd, "text", "");
            const char *hay = current_url();
            int matches = 0;
            if (*needle) {
                const char *p = hay;
                while ((p = strstr(p, needle)) != NULL) {
                    matches++;
                    p += strlen(needle);
                }
            }
            Json *r = json_new_obj();
            json_obj_set(r, "matches", json_new_num(matches));
            json_obj_set(r, "active", json_new_num(matches ? 1 : 0));
            respond(req, r, NULL);
        } else if (strcmp(name, "reader") == 0) {
            if (!strstr(current_url(), "article")) {
                respond(req, NULL, "no-article");
            } else {
                Json *article = json_new_obj();
                json_obj_set(article, "title", json_new_str("Stub Article"));
                json_obj_set(article, "byline", json_new_str("Stub"));
                json_obj_set(article, "siteName", json_new_str("Stub"));
                json_obj_set(article, "minutes", json_new_num(1));
                Json *paras = json_new_arr();
                json_arr_push(paras, json_new_str("Stub paragraph."));
                json_obj_set(article, "paragraphs", paras);
                Json *r = json_new_obj();
                json_obj_set(r, "article", article);
                respond(req, r, NULL);
            }
        } else if (strcmp(name, "pwa-manifest") == 0) {
            if (!strstr(current_url(), "pwa")) {
                respond(req, NULL, "not-installable");
            } else {
                Json *m = json_new_obj();
                json_obj_set(m, "name", json_new_str("Stub PWA"));
                json_obj_set(m, "startUrl", json_new_str(current_url()));
                /* Scope is the origin root, like a real manifest
                 * scope "." resolved against the manifest URL. */
                char scope[512];
                const char *u = current_url();
                const char *slash = strstr(u, "://");
                slash = slash ? strchr(slash + 3, '/') : NULL;
                if (slash)
                    snprintf(scope, sizeof(scope), "%.*s/",
                             (int)(slash - u), u);
                else
                    snprintf(scope, sizeof(scope), "%s/", u);
                json_obj_set(m, "scope", json_new_str(scope));
                json_obj_set(m, "themeColor", json_new_str("#123456"));
                json_obj_set(m, "display", json_new_str("standalone"));
                if (json_obj_get_bool(cmd, "icon", false))
                    /* 1x1 transparent PNG */
                    json_obj_set(m, "iconDataUrl", json_new_str(
                        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg"
                        "AAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1s"
                        "AAAAASUVORK5CYII="));
                Json *r = json_new_obj();
                json_obj_set(r, "manifest", m);
                respond(req, r, NULL);
            }
        } else if (strcmp(name, "file-chooser-resolve") == 0) {
            /* Record + report the resolution the way tab_wpe does
             * after select_files/cancel. */
            Json *files = json_obj_get(cmd, "files");
            Json *ev = json_new_obj();
            json_obj_set(ev, "type", json_new_str("event"));
            json_obj_set(ev, "event",
                         json_new_str("file-chooser-resolved"));
            json_obj_set(ev, "id",
                         json_new_str(json_obj_get_str(cmd, "id", "")));
            json_obj_set(ev, "files",
                         files && files->type == JSON_ARR
                             ? json_clone(files)
                             : json_new_arr());
            send_msg(ev);
        } else if (strcmp(name, "passkey-resolve") == 0) {
            /* Record + report the resolution the way tab_wpe does
             * after handing the credential to the page promise. */
            Json *ev = json_new_obj();
            json_obj_set(ev, "type", json_new_str("event"));
            json_obj_set(ev, "event",
                         json_new_str("passkey-resolved"));
            json_obj_set(ev, "id",
                         json_new_str(json_obj_get_str(cmd, "id", "")));
            send_msg(ev);
        }
        /* input/focus/release/permission/download-cancel: accepted,
         * no visible effect in the stub. */
        json_free(cmd);
    }
}
