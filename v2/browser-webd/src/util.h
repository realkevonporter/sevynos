/* Pure helpers shared by supervisor, tab processes and tests.
 * Mirrors app/browser/browser-lib.ts where the contract overlaps
 * (blank URLs, host extraction, zoom clamp) so shell and daemon
 * agree; daemon-side checks never trust the shell to have clamped. */
#ifndef SEVYN_WEBD_UTIL_H
#define SEVYN_WEBD_UTIL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

bool webd_is_blank_url(const char *url);
/* Lowercased host of scheme://host[:port]/... or "" . Caller frees. */
char *webd_host_of(const char *url);
/* Contract clamp: 0.5..3, snapped to 0.05 steps (browser-lib clampZoom). */
double webd_clamp_zoom(double z);
/* True for Microsoft mail/auth hosts that reject our Linux+Safari
 * hybrid UA as unsupported (Outlook OwaBasicUnsupportedException,
 * GF65 2026-12-21): exact host or subdomain of the listed domains.
 * Those navigations get a coherent macOS Safari UA per-navigation;
 * every other site keeps the default SevynBrowser UA. */
bool webd_is_microsoft_mail_host(const char *host);
/* True when `host` equals a tracker domain or is a subdomain of one. */
bool webd_is_tracker_host(const char *host);
/* NULL-terminated seed tracker domain table (content filter rules). */
const char *const *webd_tracker_domains(void);
/* Monotonic milliseconds (input timestamps) / wall-clock ms (history). */
uint32_t webd_now_ms(void);
int64_t webd_wall_ms(void);
/* mkdir -p for a directory path. Returns 0 on success. */
int webd_mkdir_p(const char *path);
/* Socket path: $SEVYN_WEBD_SOCKET, else $XDG_RUNTIME_DIR/sevyn-webd.sock,
 * else /tmp/sevyn-webd-<uid>.sock. Caller frees. */
char *webd_socket_path(void);
/* State dir: $SEVYN_WEBD_STATE_DIR, else $XDG_DATA_HOME/sevyn-webd,
 * else ~/.local/share/sevyn-webd. Caller frees. */
char *webd_state_dir(void);

#endif
