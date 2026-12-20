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
    "status", "tabs", "open-tab", "close-tab", "activate", "navigate",
    "back", "forward", "reload", "stop", "zoom", "find", "history",
    "clear-history", "bookmarks", "bookmark", "reading-list", "reading",
    "reader", "privacy-report", "downloads", "download", "extensions",
    "extension", "pwa-manifest", "pwa-install", "permission", "share",
    "resize", "input", NULL
};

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

    char *socket_path = webd_socket_path();
    int fd = socket(AF_UNIX, SOCK_SEQPACKET, 0);
    struct sockaddr_un addr = { 0 };
    addr.sun_family = AF_UNIX;
    if (fd < 0 || strlen(socket_path) >= sizeof(addr.sun_path)) {
        printf("{\"error\":\"daemon-not-running\"}\n");
        free(socket_path);
        return 3;
    }
    strcpy(addr.sun_path, socket_path);
    free(socket_path);
    /* Bounded wait: a wedged daemon reads as daemon-not-running,
     * never a hung CLI (2026-12-20). */
    struct timeval tv = { .tv_sec = 5, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        /* Pre-spike images have no daemon: exit 3 and the shell
         * falls back to the mock, labelled "Engine preview". */
        printf("{\"error\":\"daemon-not-running\"}\n");
        close(fd);
        return 3;
    }

    Json *request = json_new_obj();
    json_obj_set(request, "verb", json_new_str(verb));
    Json *args = json_new_arr();
    for (int i = 2; i < argc; i++)
        json_arr_push(args, json_new_str(argv[i]));
    json_obj_set(request, "args", args);
    if (webd_send_packet(fd, request, NULL, 0) != 0) {
        printf("{\"error\":\"daemon-not-running\"}\n");
        return 3;
    }
    json_free(request);

    char *text = webd_recv_packet(fd, NULL, NULL);
    close(fd);
    if (!text) {
        printf("{\"error\":\"daemon-not-running\"}\n");
        return 3;
    }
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
