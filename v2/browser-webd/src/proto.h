/* Wire protocol: one JSON object per SOCK_SEQPACKET packet.
 *
 * SEQPACKET (not stream) is deliberate: a frame packet carries its
 * DMA-BUF fds in the same sendmsg as its JSON header, and packet
 * boundaries keep header and fds glued together with no framing
 * parser and no partial-message state. Same shape on all three
 * channels:
 *   shell/host  <-> supervisor   (unix socket, webd_socket_path())
 *   supervisor  <-> tab process  (socketpair, fd 3 in the child)
 *   host frames <-> supervisor   (same unix socket; first packet is
 *                                 {"verb":"frame-subscribe",...})
 *
 * Control request:  {"verb":"navigate","args":["tab-1","https://…"]}
 * Control response: {"code":0,"result":{…contract object…}}
 *                   {"code":1,"error":"no-such-tab"}
 * Exit codes mirror CONTRACT.md: 0 ok, 1 daemon error, 2 usage,
 * 3 daemon not running (produced by the CLI shim, never the daemon).
 */
#ifndef SEVYN_WEBD_PROTO_H
#define SEVYN_WEBD_PROTO_H

#include "json.h"
#include <stddef.h>

#define WEBD_MAX_PACKET (1024 * 1024)
#define WEBD_MAX_FDS 8

/* Send one JSON packet, optionally with fds (SCM_RIGHTS). The fds
 * stay owned by the caller. Returns 0 on success. */
int webd_send_packet(int fd, const Json *msg, const int *fds, int n_fds);
int webd_send_text(int fd, const char *text, const int *fds, int n_fds);

/* Receive one packet. On success returns malloc'd text (NUL-added)
 * and fills fds_out (caller closes); *n_fds_out may be 0.
 * Returns NULL on EOF/error; check errno (EAGAIN = would block). */
char *webd_recv_packet(int fd, int *fds_out, int *n_fds_out);

#endif
