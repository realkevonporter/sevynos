/* PWA Add to Dock: validate a web app manifest (as normalized by
 * the tab's PWA_JS) and package it as a real unsigned .sevyn user
 * bundle. The bundle carries the Browser app's app.hbc (the PWA
 * window IS a Browser window, single-instance, named/iconed for
 * the site) plus a manifest "pwa" block {startUrl, scope, display}
 * that appd reads at launch to open startUrl. Installation itself
 * goes through appd (the Browser app runs `sevyn app install`),
 * so the loader's signature policy and EVENT INSTALLED apply
 * unchanged; webd never writes the registry. */
#ifndef SEVYN_WEBD_PWA_H
#define SEVYN_WEBD_PWA_H

#include "json.h"
#include <stddef.h>

typedef struct {
    char *id;        /* pwa-<host-slug>-<hash10 of scope> */
    char *name;      /* sanitized display name, 1..64 bytes */
    char *start_url; /* https, inside scope */
    char *scope;     /* https, same origin as start_url */
    char *display;   /* standalone | minimal-ui | browser */
    char *color;     /* #rrggbb */
    char *glyph;     /* 1 byte tile letter */
    unsigned char *icon; /* PNG bytes or NULL (honest fallback) */
    size_t icon_len;
} PwaApp;

void pwa_app_free(PwaApp *app);

/* Validate + normalize a manifest object {name, shortName,
 * startUrl, scope, themeColor, iconUrl, iconDataUrl, display}.
 * Returns 0 and fills *out (caller pwa_app_free), or -1 with a
 * short machine-readable reason in err ("bad-manifest: …"). */
int pwa_validate_manifest(const Json *manifest, PwaApp *out,
                          char *err, size_t errcap);

/* Write the .sevyn bundle (stored zip: manifest.json + app.hbc
 * copied from browser_hbc_path + assets/icon.png when present)
 * to out_path atomically (tmp + rename). build is the manifest
 * build counter (dedupe: same id replaces in place). */
int pwa_write_bundle(const PwaApp *app, const char *browser_hbc_path,
                     const char *out_path, long build,
                     char *err, size_t errcap);

/* sha256 hex of a buffer (bundleHash + id hash). out is 65 bytes. */
void pwa_sha256_hex(const unsigned char *data, size_t len, char out[65]);

#endif
