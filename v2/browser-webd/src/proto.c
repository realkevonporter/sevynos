#define _GNU_SOURCE
#include "proto.h"

#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

int webd_send_text(int fd, const char *text, const int *fds, int n_fds)
{
    struct iovec iov = { .iov_base = (void *)text, .iov_len = strlen(text) };
    char control[CMSG_SPACE(sizeof(int) * WEBD_MAX_FDS)];
    struct msghdr msg = { 0 };
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    if (fds && n_fds > 0) {
        if (n_fds > WEBD_MAX_FDS)
            n_fds = WEBD_MAX_FDS;
        msg.msg_control = control;
        msg.msg_controllen = CMSG_SPACE(sizeof(int) * (size_t)n_fds);
        struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
        cmsg->cmsg_level = SOL_SOCKET;
        cmsg->cmsg_type = SCM_RIGHTS;
        cmsg->cmsg_len = CMSG_LEN(sizeof(int) * (size_t)n_fds);
        memcpy(CMSG_DATA(cmsg), fds, sizeof(int) * (size_t)n_fds);
    }
    ssize_t n;
    do {
        n = sendmsg(fd, &msg, MSG_NOSIGNAL);
    } while (n < 0 && errno == EINTR);
    return n < 0 ? -1 : 0;
}

int webd_send_packet(int fd, const Json *msg, const int *fds, int n_fds)
{
    char *text = json_stringify(msg);
    int rc = webd_send_text(fd, text, fds, n_fds);
    free(text);
    return rc;
}

char *webd_recv_packet(int fd, int *fds_out, int *n_fds_out)
{
    if (n_fds_out)
        *n_fds_out = 0;
    char *buf = malloc(WEBD_MAX_PACKET + 1);
    if (!buf)
        return NULL;
    struct iovec iov = { .iov_base = buf, .iov_len = WEBD_MAX_PACKET };
    char control[CMSG_SPACE(sizeof(int) * WEBD_MAX_FDS)];
    struct msghdr msg = { 0 };
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control;
    msg.msg_controllen = sizeof(control);
    ssize_t n;
    do {
        n = recvmsg(fd, &msg, 0);
    } while (n < 0 && errno == EINTR);
    if (n <= 0) {
        free(buf);
        if (n == 0)
            errno = 0;                    /* clean EOF */
        return NULL;
    }
    buf[n] = '\0';
    if (fds_out && n_fds_out) {
        for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg); cmsg;
             cmsg = CMSG_NXTHDR(&msg, cmsg)) {
            if (cmsg->cmsg_level == SOL_SOCKET &&
                cmsg->cmsg_type == SCM_RIGHTS) {
                int count = (int)((cmsg->cmsg_len - CMSG_LEN(0)) / sizeof(int));
                if (count > WEBD_MAX_FDS)
                    count = WEBD_MAX_FDS;
                memcpy(fds_out, CMSG_DATA(cmsg), sizeof(int) * (size_t)count);
                *n_fds_out = count;
            }
        }
    } else {
        /* Caller did not want fds: close any that arrived. */
        for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg); cmsg;
             cmsg = CMSG_NXTHDR(&msg, cmsg)) {
            if (cmsg->cmsg_level == SOL_SOCKET &&
                cmsg->cmsg_type == SCM_RIGHTS) {
                int count = (int)((cmsg->cmsg_len - CMSG_LEN(0)) / sizeof(int));
                int *got = (int *)CMSG_DATA(cmsg);
                for (int i = 0; i < count; i++)
                    close(got[i]);
            }
        }
    }
    return buf;
}
