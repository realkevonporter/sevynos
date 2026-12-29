/* Curated PWA catalog — see pwa_catalog.h. */
#define _GNU_SOURCE
#include "pwa_catalog.h"

#include "pwa_catalog_icons.h"
#include "util.h"

#include <stdlib.h>
#include <string.h>

static const PwaCatalogEntry k_catalog[] = {
    { "office", "Microsoft Office",
      "Word, Excel and PowerPoint web apps", "Productivity",
      "https://www.office.com/", "https://www.office.com/",
      "#d83b01", "standalone", k_catalog_icon_office },
    { "youtube", "YouTube",
      "Videos, subscriptions and live streams", "Entertainment",
      "https://www.youtube.com/?feature=ytca",
      "https://www.youtube.com/",
      "#ff0000", "minimal-ui", k_catalog_icon_youtube },
    { "facebook", "Facebook",
      "News Feed, groups, Marketplace and Messenger on the web",
      "Social",
      "https://www.facebook.com/", "https://www.facebook.com/",
      "#1877f2", "standalone", k_catalog_icon_facebook },
    { "instagram", "Instagram",
      "Photos, reels and direct messages", "Social",
      "https://www.instagram.com/?utm_source=pwa_homescreen&__pwa=1",
      "https://www.instagram.com/",
      "#e1306c", "standalone", k_catalog_icon_instagram },
    { "whatsapp", "WhatsApp",
      "Chats, calls and communities linked to your phone",
      "Communication",
      "https://web.whatsapp.com/", "https://web.whatsapp.com/",
      "#128c7e", "standalone", k_catalog_icon_whatsapp },
    { "x", "X",
      "Posts, following and trending topics", "Social",
      "https://x.com/", "https://x.com/",
      "#000000", "standalone", k_catalog_icon_x },
};

int pwa_catalog_count(void)
{
    return (int)(sizeof(k_catalog) / sizeof(k_catalog[0]));
}

const PwaCatalogEntry *pwa_catalog_entry(int index)
{
    if (index < 0 || index >= pwa_catalog_count())
        return NULL;
    return &k_catalog[index];
}

const PwaCatalogEntry *pwa_catalog_find(const char *key)
{
    if (!key)
        return NULL;
    for (int i = 0; i < pwa_catalog_count(); i++)
        if (strcmp(k_catalog[i].key, key) == 0)
            return &k_catalog[i];
    return NULL;
}

int pwa_catalog_validate(const PwaCatalogEntry *entry, PwaApp *out,
                         char *err, size_t errcap)
{
    Json *manifest = json_new_obj();
    json_obj_set(manifest, "name", json_new_str(entry->name));
    json_obj_set(manifest, "startUrl", json_new_str(entry->start_url));
    json_obj_set(manifest, "scope", json_new_str(entry->scope));
    json_obj_set(manifest, "themeColor",
                 json_new_str(entry->theme_color));
    json_obj_set(manifest, "display", json_new_str(entry->display));
    json_obj_set(manifest, "iconDataUrl",
                 json_new_str(entry->icon_data_url));
    int rc = pwa_validate_manifest(manifest, out, err, errcap);
    json_free(manifest);
    return rc;
}

Json *pwa_catalog_list_json(void)
{
    Json *apps = json_new_arr();
    for (int i = 0; i < pwa_catalog_count(); i++) {
        const PwaCatalogEntry *entry = &k_catalog[i];
        /* Validate to surface the real app id / glyph / colour the
         * bundle will carry; a catalog entry that fails validation
         * is a build bug and is skipped loudly via the unit tests,
         * never listed with a made-up id. */
        PwaApp app;
        char err[128];
        if (pwa_catalog_validate(entry, &app, err, sizeof(err)) != 0)
            continue;
        char *host = webd_host_of(entry->start_url);
        Json *item = json_new_obj();
        json_obj_set(item, "key", json_new_str(entry->key));
        json_obj_set(item, "id", json_new_str(app.id));
        json_obj_set(item, "name", json_new_str(entry->name));
        json_obj_set(item, "description",
                     json_new_str(entry->description));
        json_obj_set(item, "category", json_new_str(entry->category));
        json_obj_set(item, "startUrl", json_new_str(entry->start_url));
        json_obj_set(item, "host", json_new_str(host));
        json_obj_set(item, "color", json_new_str(app.color));
        json_obj_set(item, "glyph", json_new_str(app.glyph));
        json_obj_set(item, "display", json_new_str(app.display));
        json_obj_set(item, "webApp", json_new_bool(true));
        json_arr_push(apps, item);
        free(host);
        pwa_app_free(&app);
    }
    return apps;
}
