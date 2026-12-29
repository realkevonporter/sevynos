/* Curated PWA catalog: the major apps SevynOS ships as web apps
 * (Office / YouTube / Facebook / Instagram / WhatsApp / X). Each
 * entry is a hand-verified manifest — startUrl/scope/theme/display
 * taken from the site's real web app manifest where it publishes
 * one — plus the site's real icon embedded as a data URL
 * (pwa_catalog_icons.h, generated from the catalog-icons PNGs).
 * Installing an entry goes through the exact same validation and
 * bundle writer as Add to Dock (pwa_validate_manifest +
 * pwa_write_bundle), so a catalog app and the same site added from
 * the Browser dedupe to the same app id. */
#ifndef SEVYN_WEBD_PWA_CATALOG_H
#define SEVYN_WEBD_PWA_CATALOG_H

#include "json.h"
#include "pwa.h"
#include <stddef.h>

typedef struct {
    const char *key;         /* stable catalog key, e.g. "youtube" */
    const char *name;
    const char *description;
    const char *category;
    const char *start_url;
    const char *scope;
    const char *theme_color; /* #rrggbb */
    const char *display;     /* standalone | minimal-ui */
    const char *icon_data_url; /* data:image/png;base64,… */
} PwaCatalogEntry;

int pwa_catalog_count(void);
const PwaCatalogEntry *pwa_catalog_entry(int index);
const PwaCatalogEntry *pwa_catalog_find(const char *key);

/* Validate a catalog entry into a PwaApp (icon decoded) through
 * pwa_validate_manifest. Returns 0 / -1 with reason in err. */
int pwa_catalog_validate(const PwaCatalogEntry *entry, PwaApp *out,
                         char *err, size_t errcap);

/* The `pwa-catalog` verb payload array:
 * [{key,id,name,description,category,startUrl,host,color,glyph,
 *   display,webApp:true}] — id is the validated PWA app id, so the
 * Store can match an entry against installed apps. Caller frees. */
Json *pwa_catalog_list_json(void);

#endif
