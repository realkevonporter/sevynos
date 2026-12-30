/* Unit tests for the WPE-free control-plane logic: JSON, util,
 * store. Run via `make test`. Exits non-zero on first failure
 * count > 0; prints one line per check group. */
#define _GNU_SOURCE
#include "gamepad_client.h"
#include "json.h"
#include "pwa.h"
#include "pwa_catalog.h"
#include "store.h"
#include "util.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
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

    /* Honest UA identity: Sevyn Browser on SevynOS up front, no
     * Safari/Linux/X11 claim for parsers (Facebook alert) to pick;
     * WebKit compat tokens stay. Quirk UA stays Safari/macOS and
     * is reachable only via the Microsoft-mail host check. */
    const char *ua = webd_default_user_agent();
    CHECK(strstr(ua, "(SevynOS;") != NULL, "ua platform SevynOS");
    CHECK(strstr(ua, "SevynBrowser/") != NULL, "ua product SevynBrowser");
    CHECK(strstr(ua, "AppleWebKit/") != NULL, "ua webkit compat");
    CHECK(strstr(ua, "Safari") == NULL, "ua no Safari claim");
    CHECK(strstr(ua, "Linux") == NULL, "ua no Linux claim");
    CHECK(strstr(ua, "X11") == NULL, "ua no X11 claim");
    CHECK(strstr(ua, "SevynOS") < strstr(ua, "SevynBrowser"),
          "ua platform before product");
    const char *msua = webd_microsoft_mail_user_agent();
    CHECK(strstr(msua, "Safari/") != NULL, "ms quirk ua safari");
    CHECK(strcmp(ua, msua) != 0, "ua distinct from quirk");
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
    /* Add to Dock bundle write: reads the installed browser hbc
     * and emits a dock app bundle (the GF65 failure was reading a
     * 0600 browser/app.hbc as sevyn-web; loader/appd mode gates
     * cover readability, this covers the write itself). */
    Json *yt = json_parse("{\"name\":\"YouTube\","
        "\"startUrl\":\"https://www.youtube.com/?feature=ytca\","
        "\"scope\":\"https://www.youtube.com/\","
        "\"display\":\"standalone\"}");
    CHECK(pwa_validate_manifest(yt, &app, err, sizeof(err)) == 0,
          "pwa youtube validate");
    char hbc_path[] = "/tmp/sevyn-pwa-test-hbc-XXXXXX";
    int hfd = mkstemp(hbc_path);
    CHECK(hfd >= 0, "pwa test hbc created");
    if (hfd >= 0) {
        const char *fake = "fake-browser-hbc";
        CHECK(write(hfd, fake, strlen(fake)) == (ssize_t)strlen(fake),
              "pwa test hbc written");
        close(hfd);
        char out_path[128];
        snprintf(out_path, sizeof(out_path), "%s.sevyn", hbc_path);
        CHECK(pwa_write_bundle(&app, hbc_path, out_path, 1,
                               err, sizeof(err)) == 0,
              "pwa dock bundle written");
        FILE *bf = fopen(out_path, "rb");
        CHECK(bf != NULL, "pwa dock bundle exists");
        if (bf) {
            char buf[8192];
            size_t n = fread(buf, 1, sizeof(buf) - 1, bf);
            buf[n] = '\0';
            fclose(bf);
            CHECK(memmem(buf, n, "manifest.json", 13) != NULL &&
                  memmem(buf, n, "app.hbc", 7) != NULL &&
                  memmem(buf, n, "YouTube", 7) != NULL,
                  "pwa dock bundle carries manifest + hbc");
        }
        unlink(out_path);
        unlink(hbc_path);
    }
    pwa_app_free(&app);
    json_free(yt);
    printf("pwa: done\n");
}

static void test_pwa_catalog(void)
{
    static const unsigned char png_magic[8] =
        { 0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a };
    static const char *const keys[] = {
        "office", "youtube", "facebook", "instagram", "whatsapp", "x"
    };
    CHECK(pwa_catalog_count() == 6, "catalog has 6 entries");
    char err[256];
    for (int i = 0; i < pwa_catalog_count(); i++) {
        const PwaCatalogEntry *entry = pwa_catalog_entry(i);
        CHECK(entry && strcmp(entry->key, keys[i]) == 0,
              "catalog key order");
        CHECK(pwa_catalog_find(keys[i]) == entry, "catalog find by key");
        PwaApp app;
        CHECK(pwa_catalog_validate(entry, &app, err, sizeof(err)) == 0,
              "catalog entry validates");
        CHECK(app.icon && app.icon_len > 8 &&
              memcmp(app.icon, png_magic, 8) == 0,
              "catalog icon is a real PNG");
        CHECK(strncmp(app.id, "pwa-", 4) == 0, "catalog id shape");
        CHECK(strcmp(app.start_url, entry->start_url) == 0 &&
              strcmp(app.scope, entry->scope) == 0 &&
              strcmp(app.color, entry->theme_color) == 0 &&
              strcmp(app.display, entry->display) == 0,
              "catalog fields survive validation");
        pwa_app_free(&app);
    }
    CHECK(pwa_catalog_entry(-1) == NULL &&
          pwa_catalog_entry(6) == NULL, "catalog index bounds");
    CHECK(pwa_catalog_find("nope") == NULL &&
          pwa_catalog_find(NULL) == NULL, "catalog unknown key");

    Json *apps = pwa_catalog_list_json();
    CHECK(apps && apps->len == 6, "catalog list has 6 apps");
    for (size_t i = 0; apps && i < apps->len; i++) {
        Json *item = apps->items[i];
        CHECK(json_obj_get_bool(item, "webApp", false),
              "catalog list webApp true");
        CHECK(*json_obj_get_str(item, "id", "") &&
              *json_obj_get_str(item, "host", "") &&
              *json_obj_get_str(item, "glyph", "") &&
              *json_obj_get_str(item, "category", "") &&
              *json_obj_get_str(item, "description", ""),
              "catalog list fields present");
    }
    Json *yt = apps && apps->len > 1 ? apps->items[1] : NULL;
    CHECK(yt && strcmp(json_obj_get_str(yt, "key", ""), "youtube") == 0 &&
          strcmp(json_obj_get_str(yt, "host", ""),
                 "www.youtube.com") == 0 &&
          strcmp(json_obj_get_str(yt, "display", ""),
                 "minimal-ui") == 0,
          "catalog youtube entry");
    json_free(apps);
    printf("pwa catalog: done\n");
}

/* --- gamepad client: parse, diff, socket ------------------------- */

static int gp_added, gp_removed, gp_buttons, gp_axes;
static int gp_last_button;
static bool gp_last_pressed;
static double gp_last_axis;
static void gp_on_added(void *u, const SevynGamepadState *pad)
{ (void)u; (void)pad; gp_added++; }
static void gp_on_removed(void *u, const SevynGamepadState *pad)
{ (void)u; (void)pad; gp_removed++; }
static void gp_on_button(void *u, const SevynGamepadState *pad, int b,
                         bool pressed, double value)
{ (void)u; (void)pad; (void)value; gp_buttons++; gp_last_button = b;
  gp_last_pressed = pressed; }
static void gp_on_axis(void *u, const SevynGamepadState *pad, int a,
                       double value)
{ (void)u; (void)pad; gp_axes++; gp_last_axis = value; (void)a; }
static const SevynGamepadEvents GP_EVENTS = {
    gp_on_added, gp_on_removed, gp_on_button, gp_on_axis
};

static void test_gamepad_parse_and_diff(void)
{
    SevynGamepadState states[SEVYN_GAMEPAD_MAX_PADS];
    int n = -1;
    bool snapshot = false;
    /* Exact sevyn-gamepadd WATCH shape (v2/services/gamepadd.c). */
    const char *line =
        "{\"ok\":true,\"type\":\"watch\",\"pads\":[{"
        "\"index\":0,\"id\":\"045e:0b13 Xbox Wireless Controller\","
        "\"name\":\"Xbox Wireless Controller\","
        "\"path\":\"/dev/input/event5\",\"connected\":true,"
        "\"mapping\":\"standard\",\"buttons\":17,\"axes\":4,"
        "\"rumble\":true,\"battery\":null,"
        "\"button_values\":[1,0,0.25],"
        "\"button_pressed\":[true,false,false],"
        "\"axis_values\":[0.5,-2,0,0.125]}]}";
    CHECK(sevyn_gamepad_parse_message(line, states,
                                      SEVYN_GAMEPAD_MAX_PADS, &n,
                                      &snapshot),
          "gamepad snapshot parses");
    CHECK(n == 1 && snapshot, "gamepad snapshot shape");
    CHECK(strcmp(states[0].id, "045e:0b13 Xbox Wireless Controller") == 0 &&
          strcmp(states[0].name, "Xbox Wireless Controller") == 0 &&
          states[0].has_rumble, "gamepad identity/rumble");
    CHECK(states[0].button_pressed[0] && !states[0].button_pressed[2] &&
          states[0].button_value[2] == 0.25, "gamepad buttons");
    CHECK(states[0].axes[0] == 0.5 && states[0].axes[1] == -1,
          "gamepad axes clamped");

    SevynGamepadStore store = {0};
    gp_added = gp_removed = gp_buttons = gp_axes = 0;
    sevyn_gamepad_store_apply(&store, states, n, snapshot,
                              &GP_EVENTS, NULL);
    CHECK(gp_added == 1 && store.count == 1, "gamepad added once");
    CHECK(gp_buttons == 1 && gp_last_button == 0 && gp_last_pressed,
          "gamepad initial pressed button emitted");
    CHECK(gp_axes == 3, "gamepad initial nonzero axes emitted");

    /* Same snapshot again: no churn. */
    sevyn_gamepad_store_apply(&store, states, n, snapshot,
                              &GP_EVENTS, NULL);
    CHECK(gp_added == 1 && gp_buttons == 1 && gp_axes == 3,
          "gamepad identical snapshot is quiet");

    /* Button release + axis move in a single-pad update. */
    const char *update =
        "{\"type\":\"state\",\"index\":0,\"timestamp_ms\":123,"
        "\"buttons\":[0,0,0],\"pressed\":[false,false,false],"
        "\"axes\":[0,0,0,0]}";
    CHECK(sevyn_gamepad_parse_message(update, states,
                                      SEVYN_GAMEPAD_MAX_PADS, &n,
                                      &snapshot) &&
          n == 1 && !snapshot, "gamepad single update parses");
    sevyn_gamepad_store_apply(&store, states, n, snapshot,
                              &GP_EVENTS, NULL);
    /* button 0 release + button 2 analog value returning to 0 */
    CHECK(gp_buttons == 3 && !gp_last_pressed, "gamepad release emitted");
    CHECK(gp_last_axis == 0, "gamepad axis return-to-zero emitted");

    /* Empty snapshot removes; acks and garbage are not pad data. */
    CHECK(sevyn_gamepad_parse_message("{\"type\":\"disconnected\",\"index\":0}",
                                      states, SEVYN_GAMEPAD_MAX_PADS,
                                      &n, &snapshot) &&
          n == 1 && !snapshot && !states[0].connected,
          "gamepad disconnected event parses");
    sevyn_gamepad_store_apply(&store, states, n, snapshot,
                              &GP_EVENTS, NULL);
    CHECK(gp_removed == 1 && store.count == 0,
          "gamepad removed by index event");
    CHECK(sevyn_gamepad_parse_message("{\"ok\":true,\"type\":\"watch\",\"pads\":[]}",
                                      states, SEVYN_GAMEPAD_MAX_PADS,
                                      &n, &snapshot) &&
          n == 0 && snapshot, "gamepad empty snapshot parses");
    sevyn_gamepad_store_apply(&store, states, n, snapshot,
                              &GP_EVENTS, NULL);
    CHECK(gp_removed == 1 && store.count == 0,
          "gamepad empty snapshot is quiet");
    CHECK(!sevyn_gamepad_parse_message("{\"ok\":true}", states,
                                       SEVYN_GAMEPAD_MAX_PADS, &n,
                                       &snapshot),
          "gamepad ack ignored");
    CHECK(!sevyn_gamepad_parse_message("not json", states,
                                       SEVYN_GAMEPAD_MAX_PADS, &n,
                                       &snapshot),
          "gamepad garbage ignored");
    printf("gamepad parse/diff: done\n");
}

static void test_gamepad_socket(void)
{
    char dir[] = "/tmp/sevyn-webd-test-gamepad-XXXXXX";
    CHECK(mkdtemp(dir) != NULL, "gamepad tmpdir");
    char path[100], rumble_path[256];
    snprintf(path, sizeof(path), "%s/gamepad.sock", dir);
    snprintf(rumble_path, sizeof(rumble_path), "%s/rumble.txt", dir);

    int listener = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un addr = {0};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path);
    CHECK(listener >= 0 &&
          bind(listener, (struct sockaddr *)&addr, sizeof(addr)) == 0 &&
          listen(listener, 4) == 0, "gamepad fake daemon listens");

    pid_t child = fork();
    if (child == 0) {
        /* Fake sevyn-gamepadd: WATCH -> snapshot, then a RUMBLE
         * connection whose command line is recorded. */
        int conn = accept(listener, NULL, NULL);
        char buf[256] = {0};
        ssize_t got = conn >= 0 ? read(conn, buf, sizeof(buf) - 1) : -1;
        if (got <= 0 || strncmp(buf, "WATCH\n", 6) != 0)
            _exit(2);
        const char *snap =
            "{\"ok\":true,\"type\":\"watch\",\"pads\":[{\"index\":2,"
            "\"id\":\"1234:5678 Fake Pad\",\"name\":\"Fake Pad\","
            "\"connected\":true,\"buttons\":17,\"axes\":4,"
            "\"rumble\":true,\"button_values\":[1],"
            "\"button_pressed\":[true],\"axis_values\":[0,0,0,0]}]}\n";
        if (write(conn, snap, strlen(snap)) < 0)
            _exit(3);
        int rumble = accept(listener, NULL, NULL);
        memset(buf, 0, sizeof(buf));
        got = rumble >= 0 ? read(rumble, buf, sizeof(buf) - 1) : -1;
        FILE *f = fopen(rumble_path, "w");
        if (f && got > 0)
            fwrite(buf, 1, (size_t)got, f);
        if (f)
            fclose(f);
        _exit(got > 0 ? 0 : 4);
    }
    close(listener);

    SevynGamepadClient *client = sevyn_gamepad_client_new(path);
    gp_added = gp_removed = gp_buttons = gp_axes = 0;
    CHECK(client && sevyn_gamepad_client_try_connect(client),
          "gamepad client connects + WATCH");
    for (int i = 0; i < 200 && gp_added == 0; i++) {
        sevyn_gamepad_client_readable(client, &GP_EVENTS, NULL);
        usleep(5000);
    }
    CHECK(gp_added == 1 && gp_buttons == 1 && gp_last_pressed,
          "gamepad snapshot over socket");
    CHECK(sevyn_gamepad_client_rumble(client, 2, 0.5, 0.25, 120),
          "gamepad rumble sent");
    CHECK(!sevyn_gamepad_client_rumble(client, -1, 1, 1, 1),
          "gamepad rumble bad index refused");
    int status = 0;
    waitpid(child, &status, 0);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0,
          "gamepad fake daemon saw WATCH + RUMBLE");
    FILE *f = fopen(rumble_path, "r");
    char recorded[256] = {0};
    if (f) {
        size_t got = fread(recorded, 1, sizeof(recorded) - 1, f);
        recorded[got] = '\0';
        fclose(f);
    }
    CHECK(strcmp(recorded, "RUMBLE 2 0.500 0.250 120\n") == 0,
          "gamepad rumble wire format");
    sevyn_gamepad_client_free(client);

    /* No daemon: connect fails cleanly, never fatal. */
    client = sevyn_gamepad_client_new("/tmp/sevyn-no-such-gamepadd.sock");
    CHECK(client && !sevyn_gamepad_client_try_connect(client) &&
          sevyn_gamepad_client_fd(client) == -1,
          "gamepad absent daemon is clean");
    sevyn_gamepad_client_free(client);
    printf("gamepad socket: done\n");
}

int main(void)
{
    test_json();
    test_util();
    test_store();
    test_pwa();
    test_pwa_catalog();
    test_gamepad_parse_and_diff();
    test_gamepad_socket();
    if (failures) {
        printf("test-unit: %d FAILURES\n", failures);
        return 1;
    }
    printf("test-unit: all passed\n");
    return 0;
}
