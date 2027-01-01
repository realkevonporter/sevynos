/* PWA Add to Dock bundle builder — see pwa.h. No crypto/zip
 * library in webd's link line, so SHA-256, CRC-32 and a stored
 * (uncompressed) zip writer live here; all three are small,
 * standard and unit-tested against known vectors. */
#define _GNU_SOURCE
#include "pwa.h"

#include <ctype.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

/* --- SHA-256 (FIPS 180-4) --------------------------------------- */

static const uint32_t k_sha_k[64] = {
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,
    0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,
    0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,
    0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,
    0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,
    0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,
    0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,
    0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,
    0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
};
#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

void pwa_sha256_hex(const unsigned char *data, size_t len, char out[65])
{
    uint32_t h[8] = { 0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
                      0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19 };
    size_t padded = ((len + 9 + 63) / 64) * 64;
    unsigned char *msg = calloc(padded, 1);
    if (!msg) { out[0] = '\0'; return; }
    memcpy(msg, data, len);
    msg[len] = 0x80;
    uint64_t bits = (uint64_t)len * 8;
    for (int i = 0; i < 8; i++)
        msg[padded - 1 - i] = (unsigned char)(bits >> (8 * i));
    for (size_t off = 0; off < padded; off += 64) {
        uint32_t w[64];
        for (int i = 0; i < 16; i++)
            w[i] = ((uint32_t)msg[off + 4*i] << 24) |
                   ((uint32_t)msg[off + 4*i + 1] << 16) |
                   ((uint32_t)msg[off + 4*i + 2] << 8) |
                   (uint32_t)msg[off + 4*i + 3];
        for (int i = 16; i < 64; i++) {
            uint32_t s0 = ROR(w[i-15],7) ^ ROR(w[i-15],18) ^ (w[i-15] >> 3);
            uint32_t s1 = ROR(w[i-2],17) ^ ROR(w[i-2],19) ^ (w[i-2] >> 10);
            w[i] = w[i-16] + s0 + w[i-7] + s1;
        }
        uint32_t a=h[0],b=h[1],c=h[2],d=h[3],e=h[4],f=h[5],g=h[6],hh=h[7];
        for (int i = 0; i < 64; i++) {
            uint32_t s1 = ROR(e,6) ^ ROR(e,11) ^ ROR(e,25);
            uint32_t ch = (e & f) ^ (~e & g);
            uint32_t t1 = hh + s1 + ch + k_sha_k[i] + w[i];
            uint32_t s0 = ROR(a,2) ^ ROR(a,13) ^ ROR(a,22);
            uint32_t mj = (a & b) ^ (a & c) ^ (b & c);
            uint32_t t2 = s0 + mj;
            hh=g; g=f; f=e; e=d+t1; d=c; c=b; b=a; a=t1+t2;
        }
        h[0]+=a;h[1]+=b;h[2]+=c;h[3]+=d;h[4]+=e;h[5]+=f;h[6]+=g;h[7]+=hh;
    }
    free(msg);
    static const char hexd[] = "0123456789abcdef";
    for (int i = 0; i < 8; i++)
        for (int j = 0; j < 8; j++)
            out[i*8+j] = hexd[(h[i] >> (28 - 4*j)) & 0xf];
    out[64] = '\0';
}

/* --- CRC-32 (zip) ------------------------------------------------ */

static uint32_t crc32_of(const unsigned char *data, size_t len)
{
    uint32_t crc = 0xffffffffu;
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int k = 0; k < 8; k++)
            crc = (crc >> 1) ^ (0xedb88320u & (uint32_t)-(int)(crc & 1));
    }
    return crc ^ 0xffffffffu;
}

/* --- manifest validation ----------------------------------------- */

static int fail(char *err, size_t errcap, const char *reason)
{
    snprintf(err, errcap, "bad-manifest: %s", reason);
    return -1;
}

/* https URL split: origin ("https://host[:port]") + path ("/…",
 * query/fragment excluded from the path for scope checks).
 * Rejects userinfo, whitespace/control/quote/backslash, non-https. */
static int split_https(const char *url, char *origin, size_t ocap,
                       char *path, size_t pcap)
{
    if (!url || strncasecmp(url, "https://", 8) != 0)
        return -1;
    for (const char *p = url; *p; p++)
        if ((unsigned char)*p <= ' ' || *p == '"' || *p == '\\' ||
            *p == 0x7f)
            return -1;
    const char *host = url + 8;
    const char *slash = strchr(host, '/');
    size_t olen = slash ? (size_t)(slash - url) : strlen(url);
    if (olen <= 8 || olen >= ocap)
        return -1;
    /* host[:port]: no userinfo, port numeric when present */
    for (size_t i = 8; i < olen; i++)
        if (url[i] == '@')
            return -1;
    const char *colon = strchr(host, ':');
    if (colon && (!slash || colon < slash)) {
        if (colon == host)
            return -1;
        for (const char *p = colon + 1; p < url + olen; p++)
            if (!isdigit((unsigned char)*p))
                return -1;
    }
    memcpy(origin, url, olen);
    origin[olen] = '\0';
    const char *p = slash ? slash : "/";
    size_t plen = strcspn(p, "?#");
    if (plen == 0)
        plen = 1;
    if (plen >= pcap)
        return -1;
    memcpy(path, p, plen);
    path[plen] = '\0';
    return 0;
}

static char *sanitize_name(const char *raw)
{
    if (!raw)
        return NULL;
    char *out = malloc(65);
    if (!out)
        return NULL;
    size_t n = 0;
    int pending_space = 0;
    for (const unsigned char *p = (const unsigned char *)raw; *p; p++) {
        if (*p <= ' ' || *p == 0x7f || *p == '/') {
            pending_space = n > 0;
            continue;
        }
        if (pending_space && n < 64)
            out[n++] = ' ';
        pending_space = 0;
        if (n >= 64)
            break;
        out[n++] = (char)*p;
    }
    /* Don't split a UTF-8 sequence at the 64-byte cap. */
    while (n > 0 && (out[n-1] & 0xc0) == 0x80)
        n--;
    if (n > 0 && (out[n-1] & 0xc0) == 0xc0)
        n--;
    out[n] = '\0';
    if (n == 0) {
        free(out);
        return NULL;
    }
    return out;
}

static int parse_color(const char *raw, char out[8])
{
    strcpy(out, "#2563eb");
    if (!raw || raw[0] != '#')
        return 0;
    size_t n = strlen(raw);
    if (n == 4 && isxdigit((unsigned char)raw[1]) &&
        isxdigit((unsigned char)raw[2]) && isxdigit((unsigned char)raw[3])) {
        snprintf(out, 8, "#%c%c%c%c%c%c", tolower((unsigned char)raw[1]),
                 tolower((unsigned char)raw[1]),
                 tolower((unsigned char)raw[2]),
                 tolower((unsigned char)raw[2]),
                 tolower((unsigned char)raw[3]),
                 tolower((unsigned char)raw[3]));
    } else if (n == 7) {
        for (int i = 1; i < 7; i++)
            if (!isxdigit((unsigned char)raw[i]))
                return 0;
        for (int i = 0; i < 7; i++)
            out[i] = (char)tolower((unsigned char)raw[i]);
        out[7] = '\0';
    }
    return 0;
}

static int b64_val(int c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

/* Decode a data:image/png;base64,… icon (<= 1 MiB, PNG magic).
 * Any problem = no icon, never an install failure: the dock tile
 * falls back to the glyph on the theme colour. */
static void decode_icon(const char *data_url, PwaApp *app)
{
    static const char prefix[] = "data:image/png;base64,";
    if (!data_url || strncmp(data_url, prefix, sizeof(prefix) - 1) != 0)
        return;
    const char *b64 = data_url + sizeof(prefix) - 1;
    size_t blen = strlen(b64);
    if (blen == 0 || blen > 1400000)
        return;
    unsigned char *buf = malloc(blen * 3 / 4 + 3);
    if (!buf)
        return;
    size_t n = 0;
    unsigned int acc = 0;
    int nbits = 0;
    for (size_t i = 0; i < blen; i++) {
        if (b64[i] == '=')
            break;
        int v = b64_val((unsigned char)b64[i]);
        if (v < 0) {
            free(buf);
            return;
        }
        acc = (acc << 6) | (unsigned int)v;
        nbits += 6;
        if (nbits >= 8) {
            nbits -= 8;
            buf[n++] = (unsigned char)(acc >> nbits);
            /* Keep only the un-emitted low bits: acc must not
             * grow across a long icon (signed-overflow UB). */
            acc &= nbits ? ((1u << nbits) - 1) : 0;
        }
    }
    static const unsigned char png_magic[8] =
        { 0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a };
    if (n < 8 || n > 1024 * 1024 || memcmp(buf, png_magic, 8) != 0) {
        free(buf);
        return;
    }
    app->icon = buf;
    app->icon_len = n;
}

void pwa_app_free(PwaApp *app)
{
    if (!app)
        return;
    free(app->id);
    free(app->name);
    free(app->start_url);
    free(app->scope);
    free(app->display);
    free(app->color);
    free(app->glyph);
    free(app->icon);
    memset(app, 0, sizeof(*app));
}

int pwa_validate_manifest(const Json *manifest, PwaApp *out,
                          char *err, size_t errcap)
{
    memset(out, 0, sizeof(*out));
    if (!manifest || manifest->type != JSON_OBJ)
        return fail(err, errcap, "not an object");
    const char *name = json_obj_get_str(manifest, "name", NULL);
    const char *short_name = json_obj_get_str(manifest, "shortName", NULL);
    out->name = sanitize_name(name && *name ? name : short_name);
    if (!out->name)
        return fail(err, errcap, "missing name");
    const char *start = json_obj_get_str(manifest, "startUrl", NULL);
    const char *scope = json_obj_get_str(manifest, "scope", NULL);
    char s_origin[512], s_path[1024], c_origin[512], c_path[1024];
    if (split_https(start, s_origin, sizeof(s_origin),
                    s_path, sizeof(s_path)) != 0) {
        pwa_app_free(out);
        return fail(err, errcap, "start_url must be https");
    }
    if (!scope || !*scope)
        scope = start;
    if (split_https(scope, c_origin, sizeof(c_origin),
                    c_path, sizeof(c_path)) != 0) {
        pwa_app_free(out);
        return fail(err, errcap, "scope must be https");
    }
    if (strcasecmp(s_origin, c_origin) != 0) {
        pwa_app_free(out);
        return fail(err, errcap, "scope is a different origin");
    }
    /* start_url must be inside scope (path prefix; a scope path
     * not ending in '/' matches itself or a '/' boundary). */
    size_t clen = strlen(c_path);
    int in_scope = strncmp(s_path, c_path, clen) == 0 &&
                   (c_path[clen - 1] == '/' || s_path[clen] == '\0' ||
                    s_path[clen] == '/');
    if (!in_scope) {
        pwa_app_free(out);
        return fail(err, errcap, "start_url outside scope");
    }
    out->start_url = strdup(start);
    out->scope = strdup(scope);
    const char *display = json_obj_get_str(manifest, "display", "browser");
    if (strcmp(display, "standalone") != 0 &&
        strcmp(display, "minimal-ui") != 0 &&
        strcmp(display, "fullscreen") != 0)
        display = "browser";
    out->display = strdup(strcmp(display, "fullscreen") == 0
                              ? "standalone" : display);
    char color[8];
    parse_color(json_obj_get_str(manifest, "themeColor", NULL), color);
    out->color = strdup(color);
    char glyph[2] = { 'W', '\0' };
    for (const unsigned char *p = (const unsigned char *)out->name; *p; p++)
        if (isalnum(*p)) {
            glyph[0] = (char)toupper(*p);
            break;
        }
    out->glyph = strdup(glyph);
    /* Stable id from scope: re-adding the same PWA replaces the
     * same registry entry instead of duplicating the dock tile. */
    char hash[65];
    pwa_sha256_hex((const unsigned char *)out->scope,
                   strlen(out->scope), hash);
    char slug[32];
    size_t sn = 0;
    for (const char *p = c_origin + 8; *p && sn < sizeof(slug) - 1; p++) {
        unsigned char c = (unsigned char)*p;
        if (isalnum(c))
            slug[sn++] = (char)tolower(c);
        else if (sn > 0 && slug[sn - 1] != '-')
            slug[sn++] = '-';
    }
    while (sn > 0 && slug[sn - 1] == '-')
        sn--;
    slug[sn] = '\0';
    char id[64];
    snprintf(id, sizeof(id), "pwa-%s-%.10s", sn ? slug : "web", hash);
    out->id = strdup(id);
    decode_icon(json_obj_get_str(manifest, "iconDataUrl", NULL), out);
    if (!out->start_url || !out->scope || !out->display ||
        !out->color || !out->glyph || !out->id) {
        pwa_app_free(out);
        return fail(err, errcap, "out of memory");
    }
    return 0;
}

/* --- bundle writer (stored zip) ---------------------------------- */

static unsigned char *read_file_cap(const char *path, size_t cap,
                                    size_t *len_out, int *errno_out)
{
    FILE *f = fopen(path, "rb");
    if (!f) {
        *errno_out = errno;
        return NULL;
    }
    *errno_out = 0;
    unsigned char *buf = malloc(cap + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    size_t n = fread(buf, 1, cap + 1, f);
    fclose(f);
    if (n == 0 || n > cap) {
        free(buf);
        return NULL;
    }
    *len_out = n;
    return buf;
}

static void put16(FILE *f, uint32_t v)
{
    fputc((int)(v & 0xff), f);
    fputc((int)((v >> 8) & 0xff), f);
}
static void put32(FILE *f, uint32_t v)
{
    put16(f, v & 0xffff);
    put16(f, (v >> 16) & 0xffff);
}

typedef struct {
    const char *name;
    const unsigned char *data;
    size_t len;
    uint32_t crc;
    uint32_t offset;
} ZipEntry;

int pwa_write_bundle(const PwaApp *app, const char *browser_hbc_path,
                     const char *out_path, long build,
                     char *err, size_t errcap)
{
    size_t hbc_len = 0;
    int read_errno = 0;
    unsigned char *hbc = read_file_cap(browser_hbc_path,
                                       64u * 1024 * 1024, &hbc_len,
                                       &read_errno);
    if (!hbc) {
        if (read_errno)
            snprintf(err, errcap, "browser bundle unavailable (%s: %s)",
                     browser_hbc_path, strerror(read_errno));
        else
            snprintf(err, errcap, "browser bundle unavailable (%s)",
                     browser_hbc_path);
        return -1;
    }
    char bundle_hash[65];
    pwa_sha256_hex(hbc, hbc_len, bundle_hash);

    Json *m = json_new_obj();
    json_obj_set(m, "id", json_new_str(app->id));
    json_obj_set(m, "name", json_new_str(app->name));
    json_obj_set(m, "version", json_new_str("1.0.0"));
    json_obj_set(m, "build", json_new_num((double)build));
    json_obj_set(m, "entry", json_new_str("app.hbc"));
    json_obj_set(m, "color", json_new_str(app->color));
    json_obj_set(m, "glyph", json_new_str(app->glyph));
    if (app->icon) {
        json_obj_set(m, "icon", json_new_str("assets/icon.png"));
        json_obj_set(m, "iconLight", json_new_str("assets/icon.png"));
        json_obj_set(m, "iconDark", json_new_str("assets/icon.png"));
    }
    json_obj_set(m, "system", json_new_bool(false));
    json_obj_set(m, "singleInstance", json_new_bool(true));
    json_obj_set(m, "renderer", json_new_str("fabric"));
    /* Headerless like Falcon: the PWA window's slim title bar
     * carries the traffic lights (Browser.tsx isPwaWindow), so
     * the compositor header opts out the same way. */
    Json *window = json_new_obj();
    json_obj_set(window, "header", json_new_bool(false));
    json_obj_set(m, "window", window);
    Json *perms = json_new_arr();
    json_arr_push(perms, json_new_str("cli.exec"));
    json_obj_set(m, "permissions", perms);
    Json *pwa = json_new_obj();
    json_obj_set(pwa, "startUrl", json_new_str(app->start_url));
    json_obj_set(pwa, "scope", json_new_str(app->scope));
    json_obj_set(pwa, "display", json_new_str(app->display));
    json_obj_set(m, "pwa", pwa);
    json_obj_set(m, "bundleHash", json_new_str(bundle_hash));
    char *manifest_json = json_stringify(m);
    json_free(m);
    if (!manifest_json) {
        free(hbc);
        snprintf(err, errcap, "out of memory");
        return -1;
    }

    ZipEntry entries[3];
    int n_entries = 0;
    entries[n_entries++] = (ZipEntry){ "manifest.json",
        (const unsigned char *)manifest_json, strlen(manifest_json), 0, 0 };
    entries[n_entries++] = (ZipEntry){ "app.hbc", hbc, hbc_len, 0, 0 };
    if (app->icon)
        entries[n_entries++] = (ZipEntry){ "assets/icon.png",
            app->icon, app->icon_len, 0, 0 };

    char tmp_path[4096];
    snprintf(tmp_path, sizeof(tmp_path), "%s.tmp%ld", out_path,
             (long)getpid());
    FILE *f = fopen(tmp_path, "wb");
    if (!f) {
        free(manifest_json);
        free(hbc);
        snprintf(err, errcap, "cannot write bundle");
        return -1;
    }
    for (int i = 0; i < n_entries; i++) {
        ZipEntry *e = &entries[i];
        e->crc = crc32_of(e->data, e->len);
        e->offset = (uint32_t)ftell(f);
        put32(f, 0x04034b50);      /* local file header */
        put16(f, 20);              /* version needed */
        put16(f, 0x0800);          /* UTF-8 names */
        put16(f, 0);               /* stored */
        put16(f, 0); put16(f, 0x21); /* time, date 1980-01-01 */
        put32(f, e->crc);
        put32(f, (uint32_t)e->len);
        put32(f, (uint32_t)e->len);
        put16(f, (uint32_t)strlen(e->name));
        put16(f, 0);               /* extra */
        fwrite(e->name, 1, strlen(e->name), f);
        fwrite(e->data, 1, e->len, f);
    }
    uint32_t cd_start = (uint32_t)ftell(f);
    for (int i = 0; i < n_entries; i++) {
        ZipEntry *e = &entries[i];
        put32(f, 0x02014b50);      /* central directory */
        put16(f, 20); put16(f, 20);
        put16(f, 0x0800);
        put16(f, 0);
        put16(f, 0); put16(f, 0x21);
        put32(f, e->crc);
        put32(f, (uint32_t)e->len);
        put32(f, (uint32_t)e->len);
        put16(f, (uint32_t)strlen(e->name));
        put16(f, 0); put16(f, 0); put16(f, 0); /* extra/comment/disk */
        put16(f, 0);               /* internal attrs */
        put32(f, 0x81a40000u);     /* external attrs: 0644 regular */
        put32(f, e->offset);
        fwrite(e->name, 1, strlen(e->name), f);
    }
    uint32_t cd_size = (uint32_t)ftell(f) - cd_start;
    put32(f, 0x06054b50);          /* end of central directory */
    put16(f, 0); put16(f, 0);
    put16(f, (uint32_t)n_entries);
    put16(f, (uint32_t)n_entries);
    put32(f, cd_size);
    put32(f, cd_start);
    put16(f, 0);
    int ok = !ferror(f) && fclose(f) == 0;
    free(manifest_json);
    free(hbc);
    if (!ok || rename(tmp_path, out_path) != 0) {
        unlink(tmp_path);
        snprintf(err, errcap, "cannot write bundle");
        return -1;
    }
    return 0;
}
