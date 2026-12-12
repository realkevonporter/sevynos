/* Test host for the frame channel: subscribes, waits for one frame
 * packet with fds, verifies the SHM payload size, sends the release
 * and an input event, exits 0. Usage: test-frame-client <tab-id> */
#define _GNU_SOURCE
#include "json.h"
#include "proto.h"
#include "util.h"

#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    const char *tab_id = argc > 1 ? argv[1] : NULL;
    char *socket_path = webd_socket_path();
    int fd = socket(AF_UNIX, SOCK_SEQPACKET, 0);
    struct sockaddr_un addr = { 0 };
    addr.sun_family = AF_UNIX;
    strcpy(addr.sun_path, socket_path);
    free(socket_path);
    if (fd < 0 || connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        fprintf(stderr, "frame-client: cannot connect\n");
        return 1;
    }
    Json *sub = json_new_obj();
    json_obj_set(sub, "verb", json_new_str("frame-subscribe"));
    Json *args = json_new_arr();
    if (tab_id)
        json_arr_push(args, json_new_str(tab_id));
    json_obj_set(sub, "args", args);
    webd_send_packet(fd, sub, NULL, 0);
    json_free(sub);

    int got_frame = 0;
    for (int i = 0; i < 50 && !got_frame; i++) {
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        if (poll(&pfd, 1, 200) <= 0)
            continue;
        int fds[WEBD_MAX_FDS];
        int n_fds = 0;
        char *text = webd_recv_packet(fd, fds, &n_fds);
        if (!text)
            break;
        Json *msg = json_parse(text);
        const char *type = msg ? json_obj_get_str(msg, "type", "") : "";
        if (msg && strcmp(type, "frame") == 0) {
            long seq = (long)json_obj_get_num(msg, "seq", -1);
            int width = (int)json_obj_get_num(msg, "width", 0);
            int stride = (int)json_obj_get_num(msg, "stride", 0);
            int height = (int)json_obj_get_num(msg, "height", 0);
            struct stat st;
            if (n_fds < 1 || fstat(fds[0], &st) != 0 ||
                st.st_size < (off_t)stride * height || width <= 0) {
                fprintf(stderr, "frame-client: bad frame fds=%d size=%lld\n",
                        n_fds, (long long)(n_fds ? st.st_size : -1));
                return 1;
            }
            printf("frame-client: frame seq=%ld %dx%d stride=%d fd=%d\n",
                   seq, width, height, stride, fds[0]);
            /* Release + one input event, like the real host. */
            Json *rel = json_new_obj();
            json_obj_set(rel, "type", json_new_str("release"));
            json_obj_set(rel, "tabId", json_new_str(
                             json_obj_get_str(msg, "tabId", "")));
            json_obj_set(rel, "seq", json_new_num((double)seq));
            webd_send_packet(fd, rel, NULL, 0);
            json_free(rel);
            Json *input = json_new_obj();
            json_obj_set(input, "type", json_new_str("input"));
            json_obj_set(input, "tabId", json_new_str(
                             json_obj_get_str(msg, "tabId", "")));
            Json *event = json_new_obj();
            json_obj_set(event, "kind", json_new_str("pointer-down"));
            json_obj_set(event, "x", json_new_num(10));
            json_obj_set(event, "y", json_new_num(10));
            json_obj_set(event, "button", json_new_num(1));
            json_obj_set(event, "pressCount", json_new_num(1));
            json_obj_set(input, "event", event);
            webd_send_packet(fd, input, NULL, 0);
            json_free(input);
            got_frame = 1;
        }
        for (int k = 0; k < n_fds; k++)
            close(fds[k]);
        json_free(msg);
        free(text);
    }
    close(fd);
    if (!got_frame) {
        fprintf(stderr, "frame-client: no frame received\n");
        return 1;
    }
    printf("frame-client: ok\n");
    return 0;
}
