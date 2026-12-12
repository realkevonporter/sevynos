/* Persistent daemon state: history, bookmarks, reading list,
 * per-site permission decisions, privacy counters.
 *
 * One JSON file (<state-dir>/state.json), rewritten atomically
 * (tmp + rename) on every mutation. Private tabs never reach this
 * layer: the supervisor refuses to record them, and tab processes
 * use ephemeral network sessions, so closing a private tab discards
 * its storage with the process (contract invariant 3).
 */
#ifndef SEVYN_WEBD_STORE_H
#define SEVYN_WEBD_STORE_H

#include "json.h"
#include <stdbool.h>

typedef struct Store Store;

Store *store_open(const char *state_dir);   /* loads or starts empty */
void store_close(Store *s);
bool store_save(Store *s);

/* Borrowed arrays in contract shape (HistoryEntry[], Bookmark[], ...). */
Json *store_history(Store *s);
Json *store_bookmarks(Store *s);
Json *store_reading(Store *s);

void store_record_history(Store *s, const char *url, const char *title);
int store_clear_history(Store *s);                       /* entries removed */
bool store_add_bookmark(Store *s, const char *url, const char *title);
bool store_remove_bookmark(Store *s, const char *id);
bool store_add_reading(Store *s, const char *url, const char *title, int minutes);
bool store_remove_reading(Store *s, const char *id);

/* permission: "camera"|"microphone"|"location"|"notifications"|"clipboard" */
void store_set_permission(Store *s, const char *host, const char *permission, bool granted);
/* -1 unknown, 0 denied, 1 granted */
int store_get_permission(Store *s, const char *host, const char *permission);
Json *store_permissions_json(Store *s);   /* [{host,permission,granted}] new */

/* Privacy: one event per navigation that blocked >=1 tracker.
 * thirdPartyCookiesBlocked is reported 0: the cookie policy is
 * enforced in the tab process but WebKit exposes no blocked-cookie
 * count, and the daemon does not invent numbers (CONTRACT.md). */
void store_record_trackers(Store *s, const char *host, int blocked);
Json *store_privacy_report(Store *s);     /* PrivacyReport, new */

#endif
