/* sevyn-web — the `sevyn web …` CLI shim (CONTRACT.md control plane).
 *
 * Shape: `sevyn web <verb> [args…]` prints exactly one JSON object
 * on stdout and exits 0 ok / 1 daemon error / 2 usage / 3 daemon not
 * running. The SevynOS `sevyn` CLI integrates this as its `web`
 * subcommand by exec'ing this binary with the remaining argv and
 * preserving the exit code (README: integration steps). The shell
 * (app/browser/webd.ts) shell-quotes every argument, so URLs and
 * find text arrive as single argv entries.
 *
 * Host-only extras (not shell verbs): resize, input, frame-subscribe
 * is socket-only (long-lived; see README frame path).
 */
#define _GNU_SOURCE
#include "json.h"
#include "proto.h"
#include "util.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

static const char *const VERBS[] = {
    "status", "log", "tabs", "open-tab", "close-tab", "activate", "navigate",
    "back", "forward", "reload", "stop", "zoom", "find", "history",
    "clear-history", "bookmarks", "bookmark", "reading-list", "reading",
    "reader", "privacy-report", "downloads", "download", "extensions",
    "extension", "pwa-manifest", "pwa-install", "pwa-catalog",
    "pwa-catalog-install", "file-chooser", "file-chooser-resolve",
    "passkey-requests", "passkey-resolve",
    "permission", "share",
    "resize", "input", "exit-fullscreen", NULL
};


/* Last lines of the daemon log, read locally: `sevyn web log` and
 * a failed `sevyn web status` must name why webd is down even when
 * webd itself cannot answer (GF65 2026-12-20: counts-only relay
 * could see "Permission denied" existed but never the line). */
static Json *log_tail(int max_lines)
{
    Json *lines = json_new_arr();
    const char *path = getenv("SEVYN_WEBD_LOG");
    if (!path || !*path)
        path = "/data/logs/sevyn-webd.log";
    FILE *f = fopen(path, "r");
    if (!f)
        return lines;
    char **ring = calloc((size_t)max_lines, sizeof(char *));
    if (!ring) {
        fclose(f);
        return lines;
    }
    char buf[1024];
    int n = 0;
    while (fgets(buf, sizeof(buf), f)) {
        size_t len = strlen(buf);
        while (len && (buf[len - 1] == '\n' || buf[len - 1] == '\r'))
            buf[--len] = '\0';
        free(ring[n % max_lines]);
        ring[n % max_lines] = strdup(buf);
        n++;
    }
    fclose(f);
    int start = n > max_lines ? n - max_lines : 0;
    for (int i = start; i < n; i++)
        json_arr_push(lines, json_new_str(ring[i % max_lines]));
    for (int i = 0; i < max_lines; i++)
        free(ring[i]);
    free(ring);
    return lines;
}

static int print_down(const char *socket_path, int connect_errno)
{
    Json *err = json_new_obj();
    json_obj_set(err, "error", json_new_str("daemon-not-running"));
    if (socket_path)
        json_obj_set(err, "socket", json_new_str(socket_path));
    if (connect_errno)
        json_obj_set(err, "connectError",
                     json_new_str(strerror(connect_errno)));
    json_obj_set(err, "logTail", log_tail(30));
    char *out = json_stringify(err);
    printf("%s\n", out);
    free(out);
    json_free(err);
    return 3;
}

int main(int argc, char **argv)
{
    if (argc < 2) {
        printf("{\"error\":\"usage: sevyn web <verb> [args]\"}\n");
        return 2;
    }
    const char *verb = argv[1];
    bool known = false;
    for (int i = 0; VERBS[i]; i++)
        if (strcmp(verb, VERBS[i]) == 0)
            known = true;
    if (!known) {
        printf("{\"error\":\"unknown-verb\"}\n");
        return 2;
    }

    if (strcmp(verb, "log") == 0) {
        int lines = argc > 2 ? atoi(argv[2]) : 30;
        if (lines < 1) lines = 1;
        if (lines > 200) lines = 200;
        Json *r = json_new_obj();
        const char *path = getenv("SEVYN_WEBD_LOG");
        json_obj_set(r, "log", json_new_str(
            path && *path ? path : "/data/logs/sevyn-webd.log"));
        json_obj_set(r, "lines", log_tail(lines));
        char *out = json_stringify(r);
        printf("%s\n", out);
        free(out);
        json_free(r);
        return 0;
    }

    char *socket_path = webd_socket_path();
    int fd = socket(AF_UNIX, SOCK_SEQPACKET, 0);
    struct sockaddr_un addr = { 0 };
    addr.sun_family = AF_UNIX;
    if (fd < 0 || strlen(socket_path) >= sizeof(addr.sun_path)) {
        int rc = print_down(socket_path, errno);
        free(socket_path);
        return rc;
    }
    strcpy(addr.sun_path, socket_path);
    /* Bounded wait: a wedged daemon reads as daemon-not-running,
     * never a hung CLI (2026-12-20). */
    struct timeval tv = { .tv_sec = 5, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        /* Exit 3, but name the connect error + log tail so a
         * permission failure is never mistaken for a dead daemon. */
        int rc = print_down(socket_path, errno);
        free(socket_path);
        close(fd);
        return rc;
    }
    free(socket_path);

    Json *request = json_new_obj();
    json_obj_set(request, "verb", json_new_str(verb));
    Json *args = json_new_arr();
    for (int i = 2; i < argc; i++)
        json_arr_push(args, json_new_str(argv[i]));
    json_obj_set(request, "args", args);
    if (webd_send_packet(fd, request, NULL, 0) != 0)
        return print_down(NULL, errno);
    json_free(request);

    char *text = webd_recv_packet(fd, NULL, NULL);
    close(fd);
    if (!text)
        return print_down(NULL, errno);
    Json *response = json_parse(text);
    free(text);
    if (!response) {
        printf("{\"error\":\"bad-daemon-response\"}\n");
        return 1;
    }
    int code = (int)json_obj_get_num(response, "code", 1);
    Json *result = json_obj_get(response, "result");
    if (code == 0 && result) {
        char *out = json_stringify(result);
        printf("%s\n", out);
        free(out);
    } else {
        Json *err = json_new_obj();
        json_obj_set(err, "error",
                     json_new_str(json_obj_get_str(response, "error", "error")));
        char *out = json_stringify(err);
        printf("%s\n", out);
        free(out);
        json_free(err);
        if (code == 0)
            code = 1;
    }
    json_free(response);
    return code;
}
