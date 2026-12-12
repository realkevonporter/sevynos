#define _GNU_SOURCE
#include "store.h"
#include "util.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define HISTORY_CAP 2000
#define PRIVACY_WINDOW_MS (7LL * 24 * 3600 * 1000)

struct Store {
    char *dir;
    char *path;
    Json *root;          /* {history,bookmarks,reading,permissions,privacy} */
    unsigned long seq;   /* id counter, seeded from existing ids */
};

Json *json_clone(const Json *j)
{
    if (!j)
        return json_new_null();
    char *text = json_stringify(j);
    Json *copy = json_parse(text);
    free(text);
    return copy ? copy : json_new_null();
}

static Json *ensure_arr(Json *root, const char *key)
{
    Json *v = json_obj_get(root, key);
    if (!v || v->type != JSON_ARR) {
        v = json_new_arr();
        json_obj_set(root, key, v);
    }
    return v;
}

Store *store_open(const char *state_dir)
{
    Store *s = calloc(1, sizeof(*s));
    s->dir = strdup(state_dir);
    webd_mkdir_p(state_dir);
    if (asprintf(&s->path, "%s/state.json", state_dir) < 0) s->path = NULL;
    s->root = json_new_obj();

    FILE *f = fopen(s->path, "r");
    if (f) {
        fseek(f, 0, SEEK_END);
        long n = ftell(f);
        fseek(f, 0, SEEK_SET);
        if (n > 0 && n < 64 * 1024 * 1024) {
            char *buf = malloc((size_t)n + 1);
            if (buf && fread(buf, 1, (size_t)n, f) == (size_t)n) {
                buf[n] = '\0';
                Json *parsed = json_parse(buf);
                if (parsed && parsed->type == JSON_OBJ) {
                    json_free(s->root);
                    s->root = parsed;
                } else {
                    /* Corrupt state must not take the browser down.
                     * Keep the file for forensics, start empty. */
                    char *bak = NULL;
                    if (asprintf(&bak, "%s.corrupt-%lld", s->path,
                             (long long)webd_wall_ms()) < 0) bak = NULL;
                    rename(s->path, bak);
                    free(bak);
                    json_free(parsed);
                }
            }
            free(buf);
        }
        fclose(f);
    }
    ensure_arr(s->root, "history");
    ensure_arr(s->root, "bookmarks");
    ensure_arr(s->root, "reading");
    ensure_arr(s->root, "permissions");
    ensure_arr(s->root, "privacy");
    /* Seed the id sequence past anything already stored. */
    const char *lists[] = { "bookmarks", "reading", NULL };
    for (int i = 0; lists[i]; i++) {
        Json *arr = json_obj_get(s->root, lists[i]);
        for (size_t k = 0; k < arr->len; k++) {
            const char *id = json_obj_get_str(arr->items[k], "id", "");
            const char *dash = strrchr(id, '-');
            if (dash) {
                unsigned long v = strtoul(dash + 1, NULL, 10);
                if (v > s->seq)
                    s->seq = v;
            }
        }
    }
    return s;
}

void store_close(Store *s)
{
    if (!s)
        return;
    json_free(s->root);
    free(s->dir);
    free(s->path);
    free(s);
}

bool store_save(Store *s)
{
    char *text = json_stringify(s->root);
    char *tmp = NULL;
    if (asprintf(&tmp, "%s.tmp-%d", s->path, (int)getpid()) < 0) tmp = NULL;
    FILE *f = fopen(tmp, "w");
    if (!f) {
        free(text);
        free(tmp);
        return false;
    }
    fputs(text, f);
    fputc('\n', f);
    bool ok = fclose(f) == 0 && rename(tmp, s->path) == 0;
    if (!ok)
        unlink(tmp);
    free(text);
    free(tmp);
    return ok;
}

Json *store_history(Store *s) { return json_obj_get(s->root, "history"); }
Json *store_bookmarks(Store *s) { return json_obj_get(s->root, "bookmarks"); }
Json *store_reading(Store *s) { return json_obj_get(s->root, "reading"); }

void store_record_history(Store *s, const char *url, const char *title)
{
    if (webd_is_blank_url(url))
        return;
    Json *hist = store_history(s);
    /* Collapse a reload/revisit of the newest entry into a refresh. */
    if (hist->len > 0 &&
        strcmp(json_obj_get_str(hist->items[0], "url", ""), url) == 0) {
        json_obj_set(hist->items[0], "title", json_new_str(title));
        json_obj_set(hist->items[0], "visitedAt",
                     json_new_num((double)webd_wall_ms()));
        store_save(s);
        return;
    }
    Json *entry = json_new_obj();
    json_obj_set(entry, "url", json_new_str(url));
    json_obj_set(entry, "title", json_new_str(title));
    json_obj_set(entry, "visitedAt", json_new_num((double)webd_wall_ms()));
    /* Newest first, like the mock and Safari. */
    Json *grown = json_new_arr();
    json_arr_push(grown, entry);
    for (size_t i = 0; i < hist->len && grown->len < HISTORY_CAP; i++)
        json_arr_push(grown, json_clone(hist->items[i]));
    json_obj_set(s->root, "history", grown);
    store_save(s);
}

int store_clear_history(Store *s)
{
    int n = (int)store_history(s)->len;
    json_obj_set(s->root, "history", json_new_arr());
    store_save(s);
    return n;
}

static char *next_id(Store *s, const char *prefix)
{
    char *id = NULL;
    if (asprintf(&id, "%s-%lu", prefix, ++s->seq) < 0) id = NULL;
    return id;
}

bool store_add_bookmark(Store *s, const char *url, const char *title)
{
    Json *list = store_bookmarks(s);
    for (size_t i = 0; i < list->len; i++)
        if (strcmp(json_obj_get_str(list->items[i], "url", ""), url) == 0)
            return false;                    /* already bookmarked */
    Json *bm = json_new_obj();
    char *id = next_id(s, "bm");
    json_obj_set(bm, "id", json_new_str(id));
    free(id);
    char *host = webd_host_of(url);
    json_obj_set(bm, "title",
                 json_new_str(title && *title ? title : host));
    free(host);
    json_obj_set(bm, "url", json_new_str(url));
    json_arr_push(list, bm);
    store_save(s);
    return true;
}

static bool remove_by_id(Store *s, const char *list_key, const char *id)
{
    Json *list = json_obj_get(s->root, list_key);
    for (size_t i = 0; i < list->len; i++) {
        if (strcmp(json_obj_get_str(list->items[i], "id", ""), id) == 0) {
            Json *kept = json_new_arr();
            for (size_t k = 0; k < list->len; k++)
                if (k != i)
                    json_arr_push(kept, json_clone(list->items[k]));
            json_obj_set(s->root, list_key, kept);
            store_save(s);
            return true;
        }
    }
    return false;
}

bool store_remove_bookmark(Store *s, const char *id)
{
    return remove_by_id(s, "bookmarks", id);
}
bool store_remove_reading(Store *s, const char *id)
{
    return remove_by_id(s, "reading", id);
}

bool store_add_reading(Store *s, const char *url, const char *title, int minutes)
{
    Json *list = store_reading(s);
    for (size_t i = 0; i < list->len; i++)
        if (strcmp(json_obj_get_str(list->items[i], "url", ""), url) == 0)
            return false;
    Json *item = json_new_obj();
    char *id = next_id(s, "rl");
    json_obj_set(item, "id", json_new_str(id));
    free(id);
    char *host = webd_host_of(url);
    json_obj_set(item, "title",
                 json_new_str(title && *title ? title : host));
    free(host);
    json_obj_set(item, "url", json_new_str(url));
    /* minutes=0 means "unknown until Reader extraction runs on it";
     * the daemon does not fabricate a reading time. */
    json_obj_set(item, "minutes", json_new_num(minutes));
    json_obj_set(item, "read", json_new_bool(false));
    Json *grown = json_new_arr();
    json_arr_push(grown, item);
    for (size_t i = 0; i < list->len; i++)
        json_arr_push(grown, json_clone(list->items[i]));
    json_obj_set(s->root, "reading", grown);
    store_save(s);
    return true;
}

void store_set_permission(Store *s, const char *host, const char *permission,
                          bool granted)
{
    Json *list = json_obj_get(s->root, "permissions");
    for (size_t i = 0; i < list->len; i++) {
        Json *d = list->items[i];
        if (strcmp(json_obj_get_str(d, "host", ""), host) == 0 &&
            strcmp(json_obj_get_str(d, "permission", ""), permission) == 0) {
            json_obj_set(d, "granted", json_new_bool(granted));
            store_save(s);
            return;
        }
    }
    Json *d = json_new_obj();
    json_obj_set(d, "host", json_new_str(host));
    json_obj_set(d, "permission", json_new_str(permission));
    json_obj_set(d, "granted", json_new_bool(granted));
    json_arr_push(list, d);
    store_save(s);
}

int store_get_permission(Store *s, const char *host, const char *permission)
{
    Json *list = json_obj_get(s->root, "permissions");
    for (size_t i = 0; i < list->len; i++) {
        Json *d = list->items[i];
        if (strcmp(json_obj_get_str(d, "host", ""), host) == 0 &&
            strcmp(json_obj_get_str(d, "permission", ""), permission) == 0)
            return json_obj_get_bool(d, "granted", false) ? 1 : 0;
    }
    return -1;
}

Json *store_permissions_json(Store *s)
{
    return json_clone(json_obj_get(s->root, "permissions"));
}

void store_record_trackers(Store *s, const char *host, int blocked)
{
    if (blocked <= 0 || !host || !*host)
        return;
    Json *list = json_obj_get(s->root, "privacy");
    Json *ev = json_new_obj();
    json_obj_set(ev, "host", json_new_str(host));
    json_obj_set(ev, "blocked", json_new_num(blocked));
    json_obj_set(ev, "at", json_new_num((double)webd_wall_ms()));
    json_arr_push(list, ev);
    /* Prune outside the 7-day report window while we are here. */
    int64_t cutoff = webd_wall_ms() - PRIVACY_WINDOW_MS;
    Json *kept = json_new_arr();
    for (size_t i = 0; i < list->len; i++)
        if ((int64_t)json_obj_get_num(list->items[i], "at", 0) >= cutoff)
            json_arr_push(kept, json_clone(list->items[i]));
    json_obj_set(s->root, "privacy", kept);
    store_save(s);
}

Json *store_privacy_report(Store *s)
{
    Json *list = json_obj_get(s->root, "privacy");
    int64_t cutoff = webd_wall_ms() - PRIVACY_WINDOW_MS;
    /* Aggregate per host (browser-lib aggregatePrivacy semantics). */
    Json *per = json_new_arr();
    long total = 0;
    for (size_t i = 0; i < list->len; i++) {
        Json *ev = list->items[i];
        if ((int64_t)json_obj_get_num(ev, "at", 0) < cutoff)
            continue;
        const char *host = json_obj_get_str(ev, "host", "");
        long blocked = (long)json_obj_get_num(ev, "blocked", 0);
        if (blocked <= 0)
            continue;
        total += blocked;
        bool found = false;
        for (size_t k = 0; k < per->len; k++) {
            if (strcmp(json_obj_get_str(per->items[k], "host", ""), host) == 0) {
                double cur = json_obj_get_num(per->items[k], "blocked", 0);
                json_obj_set(per->items[k], "blocked",
                             json_new_num(cur + (double)blocked));
                found = true;
                break;
            }
        }
        if (!found) {
            Json *row = json_new_obj();
            json_obj_set(row, "host", json_new_str(host));
            json_obj_set(row, "blocked", json_new_num((double)blocked));
            json_arr_push(per, row);
        }
    }
    /* Sort perSite by blocked desc (insertion sort; list is small). */
    for (size_t i = 1; i < per->len; i++) {
        Json *row = per->items[i];
        double v = json_obj_get_num(row, "blocked", 0);
        size_t k = i;
        while (k > 0 && json_obj_get_num(per->items[k - 1], "blocked", 0) < v) {
            per->items[k] = per->items[k - 1];
            k--;
        }
        per->items[k] = row;
    }
    Json *report = json_new_obj();
    json_obj_set(report, "windowDays", json_new_num(7));
    json_obj_set(report, "trackersBlocked", json_new_num((double)total));
    json_obj_set(report, "sitesPrevented", json_new_num((double)per->len));
    /* Enforced by cookie policy in tab processes; not countable via
     * the WebKit API, so reported as 0 rather than invented. */
    json_obj_set(report, "thirdPartyCookiesBlocked", json_new_num(0));
    json_obj_set(report, "perSite", per);
    return report;
}
