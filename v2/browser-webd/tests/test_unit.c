/* Unit tests for the WPE-free control-plane logic: JSON, util,
 * store. Run via `make test`. Exits non-zero on first failure
 * count > 0; prints one line per check group. */
#define _GNU_SOURCE
#include "json.h"
#include "pwa.h"
#include "store.h"
#include "util.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int failures;
#define CHECK(cond, name) do { \
    if (!(cond)) { printf("FAIL %s (line %d)\n", name, __LINE__); failures++; } \
} while (0)

static void test_json(void)
{
    Json *doc = json_parse(
        "{\"a\":[1,2.5,true,null,\"x\\n\\u00e9\\ud83d\\ude00\"],\"b\":{\"c\":\"d\"}}");
    CHECK(doc != NULL, "json parse");
    Json *a = json_obj_get(doc, "a");
    CHECK(a && a->len == 5, "json array len");
    CHECK(a && a->items[1]->num == 2.5, "json number");
    CHECK(a && strstr(a->items[4]->str, "\xc3\xa9") != NULL, "json \\u escape utf8");
    CHECK(a && strstr(a->items[4]->str, "\xf0\x9f\x98\x80") != NULL,
          "json surrogate pair");
    char *text = json_stringify(doc);
    Json *again = json_parse(text);
    CHECK(again != NULL, "json round-trip parse");
    char *text2 = json_stringify(again);
    CHECK(strcmp(text, text2) == 0, "json round-trip stable");
    free(text);
    free(text2);
    json_free(doc);
    json_free(again);

    CHECK(json_parse("{bad") == NULL, "json rejects garbage");
    CHECK(json_parse("[1,2] trailing") == NULL, "json rejects trailing");
    CHECK(json_parse("\"unterminated") == NULL, "json rejects unterminated");
    /* Deep nesting must fail, not stack-overflow. */
    char deep[512];
    memset(deep, '[', 200);
    deep[200] = '\0';
    CHECK(json_parse(deep) == NULL, "json depth cap");

    Json *obj = json_new_obj();
    json_obj_set(obj, "visitedAt", json_new_num(1765584000000.0));
    json_obj_set(obj, "zoom", json_new_num(1.25));
    json_obj_set(obj, "quote", json_new_str("a\"b\\c"));
    char *out = json_stringify(obj);
    CHECK(strstr(out, "1765584000000") != NULL, "json integral formatting");
    CHECK(strstr(out, "1.25") != NULL, "json fractional formatting");
    CHECK(strstr(out, "a\\\"b\\\\c") != NULL, "json string escaping");
    free(out);
    json_free(obj);
    printf("json: done\n");
}

static void test_util(void)
{
    CHECK(webd_is_blank_url(""), "blank empty");
    CHECK(webd_is_blank_url("about:blank"), "blank about");
    CHECK(webd_is_blank_url("sevyn://start"), "blank start");
    CHECK(!webd_is_blank_url("https://tokrah.app"), "blank negative");

    char *host = webd_host_of("https://User@Tokrah.App:8443/path?q=1");
    CHECK(strcmp(host, "tokrah.app") == 0, "host strips userinfo/port/case");
    free(host);
    host = webd_host_of("about:blank");
    CHECK(strcmp(host, "") == 0, "host of about:blank");
    free(host);

    CHECK(webd_clamp_zoom(0.1) == 0.5, "zoom clamp low");
    CHECK(webd_clamp_zoom(99) == 3.0, "zoom clamp high");
    CHECK(webd_clamp_zoom(1.13) == 1.15, "zoom snap 0.05");
    CHECK(webd_clamp_zoom(-2) == 1.0, "zoom invalid -> 1");

    CHECK(webd_is_tracker_host("doubleclick.net"), "tracker exact");
    CHECK(webd_is_tracker_host("ads.doubleclick.net"), "tracker subdomain");
    CHECK(!webd_is_tracker_host("notdoubleclick.net"), "tracker suffix trap");
    CHECK(!webd_is_tracker_host("tokrah.app"), "tracker negative");

    CHECK(webd_is_microsoft_mail_host("outlook.live.com"), "ms mail outlook live");
    CHECK(webd_is_microsoft_mail_host("outlook.office.com"), "ms mail office");
    CHECK(webd_is_microsoft_mail_host("login.microsoftonline.com"), "ms mail login");
    CHECK(webd_is_microsoft_mail_host("foo.outlook.com"), "ms mail subdomain");
    CHECK(!webd_is_microsoft_mail_host("notoutlook.com"), "ms mail suffix trap");
    CHECK(!webd_is_microsoft_mail_host("outlook.com.evil.example"), "ms mail prefix trap");
    CHECK(!webd_is_microsoft_mail_host("tokrah.app"), "ms mail negative");
    CHECK(!webd_is_microsoft_mail_host(""), "ms mail empty");
    CHECK(!webd_is_microsoft_mail_host(NULL), "ms mail null");
    printf("util: done\n");
}

static void test_store(void)
{
    char dir[] = "/tmp/sevyn-webd-test-store-XXXXXX";
    CHECK(mkdtemp(dir) != NULL, "store tmpdir");
    Store *s = store_open(dir);

    store_record_history(s, "https://tokrah.app/", "Tokrah");
    store_record_history(s, "https://journal.sevyn.app/", "Journal");
    store_record_history(s, "https://journal.sevyn.app/", "Journal v2");
    Json *hist = store_history(s);
    CHECK(hist->len == 2, "history collapse revisit");
    CHECK(strcmp(json_obj_get_str(hist->items[0], "title", ""), "Journal v2") == 0,
          "history newest first + title refresh");
    store_record_history(s, "about:blank", "Start Page");
    CHECK(store_history(s)->len == 2, "history skips blank");

    CHECK(store_add_bookmark(s, "https://tokrah.app", "Tokrah"), "bookmark add");
    CHECK(!store_add_bookmark(s, "https://tokrah.app", "Tokrah again"),
          "bookmark dedupe");
    const char *bm_id = json_obj_get_str(store_bookmarks(s)->items[0], "id", "");
    char *bm_copy = strdup(bm_id);
    CHECK(store_remove_bookmark(s, bm_copy), "bookmark remove");
    CHECK(store_bookmarks(s)->len == 0, "bookmark gone");
    free(bm_copy);

    CHECK(store_add_reading(s, "https://journal.sevyn.app/article", "A", 0),
          "reading add");
    CHECK(!store_add_reading(s, "https://journal.sevyn.app/article", "A", 0),
          "reading dedupe");

    CHECK(store_get_permission(s, "tokrah.app", "camera") == -1,
          "permission unknown");
    store_set_permission(s, "tokrah.app", "camera", true);
    CHECK(store_get_permission(s, "tokrah.app", "camera") == 1,
          "permission grant");
    store_set_permission(s, "tokrah.app", "camera", false);
    CHECK(store_get_permission(s, "tokrah.app", "camera") == 0,
          "permission deny overrides");

    store_record_trackers(s, "journal.sevyn.app", 3);
    store_record_trackers(s, "journal.sevyn.app", 2);
    store_record_trackers(s, "tokrah.app", 1);
    Json *report = store_privacy_report(s);
    CHECK(json_obj_get_num(report, "trackersBlocked", -1) == 6,
          "privacy total");
    CHECK(json_obj_get_num(report, "sitesPrevented", -1) == 2,
          "privacy sites");
    CHECK(json_obj_get_num(report, "thirdPartyCookiesBlocked", -1) == 0,
          "privacy cookies honest zero");
    Json *per = json_obj_get(report, "perSite");
    CHECK(per && per->len == 2 &&
          strcmp(json_obj_get_str(per->items[0], "host", ""),
                 "journal.sevyn.app") == 0,
          "privacy perSite sorted desc");
    json_free(report);

    /* Persistence: reopen and see the same state. */
    store_close(s);
    s = store_open(dir);
    CHECK(store_history(s)->len == 2, "store persists history");
    CHECK(store_get_permission(s, "tokrah.app", "camera") == 0,
          "store persists permissions");
    CHECK(store_clear_history(s) == 2, "clear history count");
    CHECK(store_history(s)->len == 0, "history cleared");
    store_close(s);
    printf("store: done\n");
}

static void test_pwa(void)
{
    char hash[65];
    pwa_sha256_hex((const unsigned char *)"abc", 3, hash);
    CHECK(strcmp(hash,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        == 0, "pwa sha256 vector");
    pwa_sha256_hex((const unsigned char *)"", 0, hash);
    CHECK(strcmp(hash,
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        == 0, "pwa sha256 empty");

    char err[256];
    PwaApp app;
    Json *m = json_parse("{\"name\":\"Tokrah / Social\","
        "\"startUrl\":\"https://tokrah.app/app/home\","
        "\"scope\":\"https://tokrah.app/app/\","
        "\"themeColor\":\"#abc\",\"display\":\"standalone\"}");
    CHECK(pwa_validate_manifest(m, &app, err, sizeof(err)) == 0,
          "pwa validate ok");
    CHECK(strncmp(app.id, "pwa-tokrah-app-", 15) == 0, "pwa id slug");
    CHECK(strcmp(app.name, "Tokrah Social") == 0, "pwa name sanitized");
    CHECK(strcmp(app.color, "#aabbcc") == 0, "pwa color expanded");
    CHECK(strcmp(app.glyph, "T") == 0, "pwa glyph");
    CHECK(app.icon == NULL, "pwa no icon fallback");
    char *id1 = strdup(app.id);
    pwa_app_free(&app);
    /* Same scope -> same id (dedupe). */
    CHECK(pwa_validate_manifest(m, &app, err, sizeof(err)) == 0,
          "pwa revalidate");
    CHECK(strcmp(app.id, id1) == 0, "pwa id stable");
    free(id1);
    pwa_app_free(&app);
    json_free(m);

    const char *bad[] = {
        "{\"name\":\"X\",\"startUrl\":\"http://x.app/\",\"scope\":\"http://x.app/\"}",
        "{\"name\":\"X\",\"startUrl\":\"https://x.app/\",\"scope\":\"https://y.app/\"}",
        "{\"name\":\"X\",\"startUrl\":\"https://x.app/other\",\"scope\":\"https://x.app/app/\"}",
        "{\"name\":\"X\",\"startUrl\":\"https://user@x.app/\",\"scope\":\"https://x.app/\"}",
        "{\"startUrl\":\"https://x.app/\",\"scope\":\"https://x.app/\"}",
        NULL
    };
    for (int i = 0; bad[i]; i++) {
        Json *b = json_parse(bad[i]);
        CHECK(pwa_validate_manifest(b, &app, err, sizeof(err)) != 0,
              "pwa rejects bad manifest");
        json_free(b);
    }
    printf("pwa: done\n");
}

int main(void)
{
    test_json();
    test_util();
    test_store();
    test_pwa();
    if (failures) {
        printf("test-unit: %d FAILURES\n", failures);
        return 1;
    }
    printf("test-unit: all passed\n");
    return 0;
}
