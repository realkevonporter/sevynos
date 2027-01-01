/* SevynOS — location daemon (sevyn-locationd), 2027-01-01.
 *
 * The real location service. Before this, `sevyn location get` was an
 * inline IP-geolocation lookup inside the CLI: no daemon, no GPS, no
 * watchers, no geofencing, and the Settings "Location Services"
 * privacy toggle had no consumer at all. Maps said so honestly
 * ("SevynOS has no location service yet").
 *
 * Providers, best first:
 *   1. GPS — an NMEA 0183 serial receiver. Device selection is
 *      conservative so we never steal a modem/phone serial port:
 *      $SEVYN_LOCATION_GPS_DEV, else /dev/gps0, else a ttyACM/ttyUSB
 *      whose USB vendor is u-blox (1546). GGA + RMC sentences are
 *      checksum-verified and merged (altitude/satellites/HDOP from
 *      GGA, speed/heading from RMC). Accuracy is HDOP-derived,
 *      never invented precision.
 *   2. Manual — a fix the user explicitly set (`sevyn location
 *      set-manual`), labelled source "manual". Used only when no
 *      fresh GPS fix exists.
 *   3. IP geolocation — HTTPS lookup (ipapi.co, $SEVYN_LOCATION_URL
 *      override), city-level, accuracy reported as 25000 m, cached
 *      10 minutes. Offline/refused = an error, never a coordinate.
 *
 * Privacy: the daemon reads privacyLocationServices from
 * /data/settings.json on every request. Off (the default) means no
 * fix is served and no provider runs — STATUS reports enabled:false
 * so apps can say why. Per-app permission (manifest "location",
 * Settings-revocable) is enforced by the `sevyn location` CLI verbs
 * in front of this socket, the same split as statusd/appd.
 *
 * Protocol (line-based, JSON replies, Unix socket
 * /run/sevyn-location.sock, $SEVYN_LOCATION_SOCK override):
 *   PING                     -> {"ok":true,"service":...}
 *   STATUS                   -> enabled/privacy/provider/fix age
 *   GET [FRESH]              -> current fix (refreshes IP if stale)
 *   LAST                     -> {"ok":true,"fix":<fix|null>}
 *   REFRESH                  -> force a provider refresh, then fix
 *   WATCH [distance-m]       -> immediate fix if any, then a pushed
 *                               fix line on every change >= distance
 *   SET_MANUAL lat lon       -> set the manual fix
 *   CLEAR_MANUAL             -> drop it
 *   GEOFENCE_ADD app id lat lon radius-m
 *   GEOFENCE_LIST app
 *   GEOFENCE_REMOVE app id
 *   GEOFENCE_EVENTS app      -> drain enter/exit events for the app
 * Errors are {"ok":false,"error":"..."} — honest, never a fake fix.
 *
 * State (all overridable for tests): last fix cache
 * /data/.sevyn/location-cache.json, manual fix
 * /data/.sevyn/location-manual.json, geofence regions/events
 * /data/.sevyn/geofences.txt + geofence-events.jsonl.
 *
 * Build: gcc, libc + OpenSSL (IP provider TLS). Run as root from
 * the guest init script, like statusd.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <netdb.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#include <openssl/err.h>
#include <openssl/ssl.h>

#define MAX_CLIENTS 32
#define MAX_REGIONS 64
#define LOC_LINE_MAX 1024
#define IP_CACHE_MS (10LL * 60 * 1000)
#define GPS_FRESH_MS 30000LL

static const char *env_or(const char *name, const char *dflt)
{
    const char *v = getenv(name);
    return v && *v ? v : dflt;
}

static long long now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* --- fix ------------------------------------------------------------ */

struct fix {
    bool valid;
    double lat, lon;
    double accuracy;      /* metres */
    double altitude;      /* metres, NAN when unknown */
    double speed;         /* m/s, NAN when unknown */
    double heading;       /* degrees, NAN when unknown */
    int satellites;       /* -1 unknown */
    char source[16];      /* gps | manual | ip */
    char city[96], region[96], country[96];
    long long ts;
};

static struct fix g_fix;        /* best current fix */
static struct fix g_manual;
static long long g_ip_last_try = 0;
static char g_gps_dev[128] = "";
static int g_gps_fd = -1;
static long long g_gps_last_scan = 0;
static long long g_gps_last_fix = 0;
static int g_gps_sats = -1;

static void json_escape(const char *s, char *out, size_t cap)
{
    size_t n = 0;
    for (const unsigned char *p = (const unsigned char *)s; *p && n + 7 < cap; p++) {
        if (*p == '"' || *p == '\\') {
            out[n++] = '\\';
            out[n++] = (char)*p;
        } else if (*p < 0x20) {
            n += (size_t)snprintf(out + n, cap - n, "\\u%04x", *p);
        } else {
            out[n++] = (char)*p;
        }
    }
    out[n] = '\0';
}

static void num_or_null(double v, const char *fmt, char *out, size_t cap)
{
    if (isnan(v) || isinf(v))
        snprintf(out, cap, "null");
    else
        snprintf(out, cap, fmt, v);
}

/* Serialize a fix as one JSON object (no trailing newline). */
static void fix_json(const struct fix *f, bool stale, char *out, size_t cap)
{
    char alt[32], spd[32], hdg[32], city[200], region[200], country[200];
    num_or_null(f->altitude, "%.1f", alt, sizeof(alt));
    num_or_null(f->speed, "%.2f", spd, sizeof(spd));
    num_or_null(f->heading, "%.1f", hdg, sizeof(hdg));
    json_escape(f->city, city, sizeof(city));
    json_escape(f->region, region, sizeof(region));
    json_escape(f->country, country, sizeof(country));
    char sats[16];
    if (f->satellites >= 0)
        snprintf(sats, sizeof(sats), "%d", f->satellites);
    else
        snprintf(sats, sizeof(sats), "null");
    snprintf(out, cap,
             "{\"ok\":true,\"latitude\":%.6f,\"longitude\":%.6f,"
             "\"accuracy\":%.0f,\"altitude\":%s,\"speed\":%s,"
             "\"heading\":%s,\"satellites\":%s,\"source\":\"%s\","
             "\"city\":\"%s\",\"region\":\"%s\",\"country\":\"%s\","
             "\"ts\":%lld,\"stale\":%s}",
             f->lat, f->lon, f->accuracy, alt, spd, hdg, sats,
             f->source, city, region, country, f->ts,
             stale ? "true" : "false");
}

/* --- small file helpers --------------------------------------------- */

static char *read_file(const char *path)
{
    FILE *fp = fopen(path, "r");
    if (!fp)
        return NULL;
    size_t cap = 65536, len = 0;
    char *buf = malloc(cap);
    if (!buf) { fclose(fp); return NULL; }
    size_t r;
    while ((r = fread(buf + len, 1, cap - len - 1, fp)) > 0) {
        len += r;
        if (len + 1 >= cap)
            break;
    }
    fclose(fp);
    buf[len] = '\0';
    return buf;
}

static void mkdir_parent(const char *path)
{
    char dir[512];
    snprintf(dir, sizeof(dir), "%s", path);
    char *slash = strrchr(dir, '/');
    if (!slash || slash == dir)
        return;
    *slash = '\0';
    /* mkdir -p, best effort */
    for (char *p = dir + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            mkdir(dir, 0755);
            *p = '/';
        }
    }
    mkdir(dir, 0755);
}

static int write_file_atomic(const char *path, const char *text)
{
    mkdir_parent(path);
    char tmp[560];
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    FILE *fp = fopen(tmp, "w");
    if (!fp)
        return -1;
    fputs(text, fp);
    fputc('\n', fp);
    if (fclose(fp) != 0)
        return -1;
    return rename(tmp, path);
}

static const char *cache_path(void)
{
    return env_or("SEVYN_LOCATION_CACHE_PATH",
                  "/data/.sevyn/location-cache.json");
}
static const char *manual_path(void)
{
    return env_or("SEVYN_LOCATION_MANUAL_PATH",
                  "/data/.sevyn/location-manual.json");
}
static const char *regions_path(void)
{
    return env_or("SEVYN_LOCATION_REGIONS_PATH",
                  "/data/.sevyn/geofences.txt");
}
static const char *events_path(void)
{
    return env_or("SEVYN_LOCATION_EVENTS_PATH",
                  "/data/.sevyn/geofence-events.jsonl");
}
static const char *settings_path(void)
{
    return env_or("SEVYN_SETTINGS_PATH", "/data/settings.json");
}

/* Minimal JSON field readers (flat objects, our own + ipapi shape). */
static bool json_double(const char *text, const char *key, double *out)
{
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(text, pat);
    if (!p)
        return false;
    p = strchr(p + strlen(pat), ':');
    if (!p)
        return false;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p == '"')
        p++; /* Nominatim-style quoted numbers */
    char *end = NULL;
    double v = strtod(p, &end);
    if (end == p)
        return false;
    *out = v;
    return true;
}

static bool json_str(const char *text, const char *key, char *out, size_t cap)
{
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(text, pat);
    if (!p)
        return false;
    p = strchr(p + strlen(pat), ':');
    if (!p)
        return false;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p != '"')
        return false;
    p++;
    size_t n = 0;
    while (*p && *p != '"' && n + 1 < cap) {
        if (*p == '\\' && p[1]) {
            p++;
            if (*p == 'n') out[n++] = '\n';
            else if (*p == 't') out[n++] = '\t';
            else if (*p == 'u') {
                /* keep it simple: skip \uXXXX, emit '?' for non-ASCII */
                unsigned cp = 0;
                for (int i = 1; i <= 4 && isxdigit((unsigned char)p[i]); i++) {
                    cp <<= 4;
                    cp |= isdigit((unsigned char)p[i])
                              ? (unsigned)(p[i] - '0')
                              : (unsigned)(tolower((unsigned char)p[i]) - 'a' + 10);
                }
                out[n++] = cp < 0x80 && cp > 0 ? (char)cp : '?';
                p += 4;
            } else
                out[n++] = *p;
            p++;
        } else {
            out[n++] = *p++;
        }
    }
    out[n] = '\0';
    return true;
}

static bool parse_fix_json(const char *text, struct fix *f)
{
    memset(f, 0, sizeof(*f));
    f->altitude = f->speed = f->heading = NAN;
    f->satellites = -1;
    double ts = 0, sats = 0;
    if (!json_double(text, "latitude", &f->lat) ||
        !json_double(text, "longitude", &f->lon))
        return false;
    if (!json_double(text, "accuracy", &f->accuracy))
        f->accuracy = 25000;
    json_double(text, "altitude", &f->altitude);
    json_double(text, "speed", &f->speed);
    json_double(text, "heading", &f->heading);
    if (json_double(text, "satellites", &sats))
        f->satellites = (int)sats;
    if (json_double(text, "ts", &ts))
        f->ts = (long long)ts;
    if (!json_str(text, "source", f->source, sizeof(f->source)))
        snprintf(f->source, sizeof(f->source), "ip");
    json_str(text, "city", f->city, sizeof(f->city));
    json_str(text, "region", f->region, sizeof(f->region));
    json_str(text, "country", f->country, sizeof(f->country));
    f->valid = true;
    return true;
}

static void persist_fix(void)
{
    if (!g_fix.valid)
        return;
    char buf[2048];
    fix_json(&g_fix, false, buf, sizeof(buf));
    write_file_atomic(cache_path(), buf);
}

/* --- privacy ---------------------------------------------------------- */

/* Location Services master switch. Absent file/key = off (the
 * Settings default is "0"); the user turns it on in Settings >
 * Privacy > Location Services. Read fresh on every request so the
 * toggle takes effect immediately, no daemon restart. */
static bool location_enabled(void)
{
    char *text = read_file(settings_path());
    if (!text)
        return false;
    char val[8] = "";
    bool found = json_str(text, "privacyLocationServices", val, sizeof(val));
    free(text);
    return found && strcmp(val, "1") == 0;
}

/* --- geofences -------------------------------------------------------- */

struct region {
    char app[64];
    char id[64];
    double lat, lon, radius;
    int inside; /* -1 unknown, 0 out, 1 in */
};
static struct region g_regions[MAX_REGIONS];
static int g_nregions = 0;

static double haversine_m(double lat1, double lon1, double lat2, double lon2)
{
    const double R = 6371000.0;
    double dlat = (lat2 - lat1) * M_PI / 180.0;
    double dlon = (lon2 - lon1) * M_PI / 180.0;
    double a = sin(dlat / 2) * sin(dlat / 2) +
               cos(lat1 * M_PI / 180.0) * cos(lat2 * M_PI / 180.0) *
                   sin(dlon / 2) * sin(dlon / 2);
    return 2 * R * asin(sqrt(a));
}

static void regions_save(void)
{
    char buf[MAX_REGIONS * 192];
    size_t n = 0;
    buf[0] = '\0';
    for (int i = 0; i < g_nregions; i++) {
        n += (size_t)snprintf(buf + n, sizeof(buf) - n,
                              "%s|%s|%.6f|%.6f|%.0f|%d\n",
                              g_regions[i].app, g_regions[i].id,
                              g_regions[i].lat, g_regions[i].lon,
                              g_regions[i].radius, g_regions[i].inside);
        if (n >= sizeof(buf) - 200)
            break;
    }
    write_file_atomic(regions_path(), buf);
}

static void regions_load(void)
{
    char *text = read_file(regions_path());
    if (!text)
        return;
    char *save = NULL;
    for (char *line = strtok_r(text, "\n", &save); line && g_nregions < MAX_REGIONS;
         line = strtok_r(NULL, "\n", &save)) {
        struct region *r = &g_regions[g_nregions];
        char extra;
        if (sscanf(line, "%63[^|]|%63[^|]|%lf|%lf|%lf|%d%c",
                   r->app, r->id, &r->lat, &r->lon, &r->radius,
                   &r->inside, &extra) >= 6)
            g_nregions++;
    }
    free(text);
}

static void geofence_eval(const struct fix *f)
{
    bool changed = false;
    for (int i = 0; i < g_nregions; i++) {
        struct region *r = &g_regions[i];
        double d = haversine_m(f->lat, f->lon, r->lat, r->lon);
        int inside = d <= r->radius ? 1 : 0;
        if (r->inside == inside)
            continue;
        int was = r->inside;
        r->inside = inside;
        changed = true;
        if (was == -1)
            continue; /* first fix establishes state, no event */
        char line[512];
        snprintf(line, sizeof(line),
                 "{\"app\":\"%.63s\",\"id\":\"%.63s\",\"event\":\"%s\","
                 "\"latitude\":%.6f,\"longitude\":%.6f,\"ts\":%lld}",
                 r->app, r->id, inside ? "enter" : "exit",
                 f->lat, f->lon, f->ts);
        mkdir_parent(events_path());
        FILE *fp = fopen(events_path(), "a");
        if (fp) {
            fputs(line, fp);
            fputc('\n', fp);
            fclose(fp);
        }
    }
    if (changed)
        regions_save();
}

/* --- clients / watchers ----------------------------------------------- */

struct client {
    int fd;
    bool watching;
    double watch_distance;
    double last_lat, last_lon;
    bool has_sent;
    char buf[LOC_LINE_MAX];
    size_t len;
};
static struct client g_clients[MAX_CLIENTS];

static void client_send(struct client *c, const char *line)
{
    size_t len = strlen(line);
    const char *p = line;
    while (len > 0) {
        ssize_t w = send(c->fd, p, len, MSG_NOSIGNAL);
        if (w <= 0)
            return;
        p += w;
        len -= (size_t)w;
    }
    send(c->fd, "\n", 1, MSG_NOSIGNAL);
}

static void broadcast_fix(void)
{
    if (!g_fix.valid)
        return;
    char buf[2048];
    fix_json(&g_fix, false, buf, sizeof(buf));
    for (int i = 0; i < MAX_CLIENTS; i++) {
        struct client *c = &g_clients[i];
        if (c->fd < 0 || !c->watching)
            continue;
        if (c->has_sent && c->watch_distance > 0 &&
            haversine_m(c->last_lat, c->last_lon, g_fix.lat, g_fix.lon) <
                c->watch_distance)
            continue;
        client_send(c, buf);
        c->last_lat = g_fix.lat;
        c->last_lon = g_fix.lon;
        c->has_sent = true;
    }
}

/* A new fix from any provider: keep the best, persist, push, fence. */
static void accept_fix(const struct fix *f)
{
    bool moved = !g_fix.valid ||
                 haversine_m(g_fix.lat, g_fix.lon, f->lat, f->lon) > 1.0 ||
                 strcmp(g_fix.source, f->source) != 0;
    g_fix = *f;
    persist_fix();
    geofence_eval(f);
    if (moved)
        broadcast_fix();
}

/* --- IP provider (HTTPS) ---------------------------------------------- */

/* One HTTP(S) GET into a malloc'd body; NULL on any failure. */
static char *http_get(const char *url)
{
    bool tls = strncmp(url, "https://", 8) == 0;
    const char *p = url + (tls ? 8 : 7);
    if (!tls && strncmp(url, "http://", 7) != 0)
        return NULL;
    char host[256];
    const char *slash = strchr(p, '/');
    const char *path = slash ? slash : "/";
    size_t hlen = slash ? (size_t)(slash - p) : strlen(p);
    if (hlen == 0 || hlen >= sizeof(host))
        return NULL;
    memcpy(host, p, hlen);
    host[hlen] = '\0';
    char *colon = strrchr(host, ':');
    const char *port = tls ? "443" : "80";
    char portbuf[8];
    if (colon) {
        snprintf(portbuf, sizeof(portbuf), "%s", colon + 1);
        port = portbuf;
        *colon = '\0';
    }
    struct addrinfo hints = { .ai_socktype = SOCK_STREAM };
    struct addrinfo *res = NULL;
    if (getaddrinfo(host, port, &hints, &res) != 0 || !res)
        return NULL;
    int fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd < 0) { freeaddrinfo(res); return NULL; }
    struct timeval tv = { .tv_sec = 8 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(fd, res->ai_addr, res->ai_addrlen) != 0) {
        close(fd);
        freeaddrinfo(res);
        return NULL;
    }
    freeaddrinfo(res);

    SSL_CTX *ctx = NULL;
    SSL *ssl = NULL;
    if (tls) {
        ctx = SSL_CTX_new(TLS_client_method());
        if (!ctx) { close(fd); return NULL; }
        const char *ca = getenv("SEVYN_LOCATION_CA_BUNDLE");
        if (ca && *ca)
            SSL_CTX_load_verify_locations(ctx, ca, NULL);
        else
            SSL_CTX_set_default_verify_paths(ctx);
        SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
        ssl = SSL_new(ctx);
        if (!ssl) { SSL_CTX_free(ctx); close(fd); return NULL; }
        SSL_set_fd(ssl, fd);
        SSL_set_tlsext_host_name(ssl, host);
        if (SSL_connect(ssl) != 1 ||
            SSL_get_verify_result(ssl) != X509_V_OK) {
            SSL_free(ssl);
            SSL_CTX_free(ctx);
            close(fd);
            return NULL;
        }
    }
    char req[1024];
    int reqlen = snprintf(req, sizeof(req),
                          "GET %s HTTP/1.1\r\nHost: %s\r\n"
                          "User-Agent: SevynOS/1.0 (location service)\r\n"
                          "Accept: application/json\r\n"
                          "Connection: close\r\n\r\n",
                          path, host);
    int wrote = tls ? SSL_write(ssl, req, reqlen)
                    : (int)send(fd, req, (size_t)reqlen, MSG_NOSIGNAL);
    char *body = NULL;
    if (wrote == reqlen) {
        size_t cap = 65536, len = 0;
        char *raw = malloc(cap);
        if (raw) {
            for (;;) {
                if (len + 4096 >= cap) {
                    cap *= 2;
                    char *grown = realloc(raw, cap);
                    if (!grown) { free(raw); raw = NULL; break; }
                    raw = grown;
                }
                int r = tls ? SSL_read(ssl, raw + len, 4096)
                            : (int)recv(fd, raw + len, 4096, 0);
                if (r <= 0)
                    break;
                len += (size_t)r;
                if (len > 262144)
                    break;
            }
            if (raw) {
                raw[len] = '\0';
                int status = 0;
                sscanf(raw, "HTTP/%*s %d", &status);
                char *split = strstr(raw, "\r\n\r\n");
                if (status == 200 && split) {
                    char *b = split + 4;
                    if (strcasestr(raw, "transfer-encoding: chunked") &&
                        strcasestr(raw, "transfer-encoding: chunked") < split) {
                        /* dechunk in place */
                        char *rd = b, *wr = b;
                        for (;;) {
                            char *eol = strstr(rd, "\r\n");
                            if (!eol)
                                break;
                            long chunk = strtol(rd, NULL, 16);
                            if (chunk <= 0)
                                break;
                            rd = eol + 2;
                            memmove(wr, rd, (size_t)chunk);
                            wr += chunk;
                            rd += chunk + 2;
                        }
                        *wr = '\0';
                    }
                    body = strdup(b);
                }
                free(raw);
            }
        }
    }
    if (ssl) {
        SSL_shutdown(ssl);
        SSL_free(ssl);
        SSL_CTX_free(ctx);
    }
    close(fd);
    return body;
}

static bool ip_refresh(void)
{
    g_ip_last_try = now_ms();
    const char *url = env_or("SEVYN_LOCATION_URL", "https://ipapi.co/json/");
    char *body = http_get(url);
    if (!body)
        return false;
    struct fix f;
    memset(&f, 0, sizeof(f));
    f.altitude = f.speed = f.heading = NAN;
    f.satellites = -1;
    bool ok = json_double(body, "latitude", &f.lat) &&
              json_double(body, "longitude", &f.lon);
    if (ok) {
        f.valid = true;
        f.accuracy = 25000;
        snprintf(f.source, sizeof(f.source), "ip");
        json_str(body, "city", f.city, sizeof(f.city));
        json_str(body, "region", f.region, sizeof(f.region));
        json_str(body, "country_name", f.country, sizeof(f.country));
        f.ts = now_ms();
        accept_fix(&f);
    }
    free(body);
    return ok;
}

/* --- GPS provider (NMEA serial) --------------------------------------- */

static bool usb_vendor_is_ublox(const char *tty)
{
    /* /sys/class/tty/<tty>/device/../../idVendor for USB serial */
    char path[256], buf[16] = "";
    const char *sysroot = env_or("SEVYN_LOCATION_SYSROOT", "");
    snprintf(path, sizeof(path),
             "%s/sys/class/tty/%s/device/../../idVendor", sysroot, tty);
    FILE *fp = fopen(path, "r");
    if (!fp) {
        snprintf(path, sizeof(path),
                 "%s/sys/class/tty/%s/device/../idVendor", sysroot, tty);
        fp = fopen(path, "r");
    }
    if (!fp)
        return false;
    if (!fgets(buf, sizeof(buf), fp))
        buf[0] = '\0';
    fclose(fp);
    return strncmp(buf, "1546", 4) == 0;
}

static int gps_open(const char *dev)
{
    int fd = open(dev, O_RDWR | O_NOCTTY | O_NONBLOCK);
    if (fd < 0)
        return -1;
    struct termios tio;
    if (tcgetattr(fd, &tio) == 0) {
        cfsetispeed(&tio, B9600);
        cfsetospeed(&tio, B9600);
        tio.c_cflag = (tio.c_cflag & ~PARENB & ~CSTOPB & ~CSIZE) | CS8 |
                      CREAD | CLOCAL;
        tio.c_iflag = IGNPAR;
        tio.c_oflag = 0;
        tio.c_lflag = 0;
        tio.c_cc[VMIN] = 0;
        tio.c_cc[VTIME] = 0;
        tcsetattr(fd, TCSANOW, &tio);
    }
    snprintf(g_gps_dev, sizeof(g_gps_dev), "%s", dev);
    return fd;
}

static void gps_scan(void)
{
    if (g_gps_fd >= 0)
        return;
    long long now = now_ms();
    if (now - g_gps_last_scan < 5000)
        return;
    g_gps_last_scan = now;
    const char *env = getenv("SEVYN_LOCATION_GPS_DEV");
    if (env && *env) {
        if (strcmp(env, "none") != 0)
            g_gps_fd = gps_open(env);
        return;
    }
    if (access("/dev/gps0", R_OK) == 0) {
        g_gps_fd = gps_open("/dev/gps0");
        if (g_gps_fd >= 0)
            return;
    }
    const char *prefixes[] = { "ttyACM", "ttyUSB", NULL };
    for (int p = 0; prefixes[p] && g_gps_fd < 0; p++) {
        for (int i = 0; i < 4 && g_gps_fd < 0; i++) {
            char tty[32], dev[64];
            snprintf(tty, sizeof(tty), "%s%d", prefixes[p], i);
            if (!usb_vendor_is_ublox(tty))
                continue;
            snprintf(dev, sizeof(dev), "/dev/%s", tty);
            g_gps_fd = gps_open(dev);
        }
    }
}

static bool nmea_checksum_ok(const char *line)
{
    if (line[0] != '$')
        return false;
    const char *star = strchr(line, '*');
    if (!star || !isxdigit((unsigned char)star[1]) ||
        !isxdigit((unsigned char)star[2]))
        return false;
    unsigned want = (unsigned)strtol(star + 1, NULL, 16);
    unsigned sum = 0;
    for (const char *p = line + 1; p < star; p++)
        sum ^= (unsigned char)*p;
    return sum == want;
}

/* ddmm.mmmm + hemisphere -> decimal degrees */
static bool nmea_coord(const char *v, const char *hemi, double *out)
{
    if (!*v || !*hemi)
        return false;
    double raw = strtod(v, NULL);
    int deg = (int)(raw / 100);
    double minutes = raw - deg * 100;
    double dec = deg + minutes / 60.0;
    if (hemi[0] == 'S' || hemi[0] == 'W')
        dec = -dec;
    else if (hemi[0] != 'N' && hemi[0] != 'E')
        return false;
    *out = dec;
    return true;
}

static struct fix g_gps_partial;
static char g_gps_line[256];
static size_t g_gps_line_len = 0;

static void gps_sentence(char *line)
{
    if (!nmea_checksum_ok(line))
        return;
    /* split fields */
    char *fields[24];
    int nf = 0;
    char *save = NULL;
    for (char *tok = strtok_r(line, ",*", &save); tok && nf < 24;
         tok = strtok_r(NULL, ",*", &save))
        fields[nf++] = tok;
    if (nf < 1)
        return;
    const char *type = fields[0]; /* e.g. $GPGGA / $GNRMC */
    size_t tl = strlen(type);
    if (tl < 3)
        return;
    type += tl - 3;
    struct fix f = g_gps_partial;
    bool have = false;
    if (strcmp(type, "GGA") == 0 && nf >= 10) {
        int quality = atoi(fields[6]);
        double lat, lon;
        if (quality > 0 && nmea_coord(fields[2], fields[3], &lat) &&
            nmea_coord(fields[4], fields[5], &lon)) {
            f.lat = lat;
            f.lon = lon;
            f.satellites = atoi(fields[7]);
            g_gps_sats = f.satellites;
            double hdop = strtod(fields[8], NULL);
            f.accuracy = hdop > 0 ? hdop * 5.0 : 10.0;
            if (f.accuracy < 3) f.accuracy = 3;
            if (f.accuracy > 100) f.accuracy = 100;
            if (*fields[9])
                f.altitude = strtod(fields[9], NULL);
            have = true;
        }
    } else if (strcmp(type, "RMC") == 0 && nf >= 9) {
        double lat, lon;
        if (fields[2][0] == 'A' && nmea_coord(fields[3], fields[4], &lat) &&
            nmea_coord(fields[5], fields[6], &lon)) {
            f.lat = lat;
            f.lon = lon;
            if (*fields[7])
                f.speed = strtod(fields[7], NULL) * 0.514444; /* knots */
            if (*fields[8])
                f.heading = strtod(fields[8], NULL);
            if (isnan(f.accuracy) || f.accuracy <= 0)
                f.accuracy = 10.0;
            have = true;
        }
    }
    if (!have)
        return;
    f.valid = true;
    snprintf(f.source, sizeof(f.source), "gps");
    f.city[0] = f.region[0] = f.country[0] = '\0';
    f.ts = now_ms();
    g_gps_partial = f;
    g_gps_last_fix = f.ts;
    if (location_enabled())
        accept_fix(&f);
}

static void gps_readable(void)
{
    char buf[512];
    ssize_t r = read(g_gps_fd, buf, sizeof(buf));
    if (r <= 0) {
        close(g_gps_fd);
        g_gps_fd = -1;
        g_gps_dev[0] = '\0';
        return;
    }
    for (ssize_t i = 0; i < r; i++) {
        char c = buf[i];
        if (c == '\n' || c == '\r') {
            if (g_gps_line_len > 0) {
                g_gps_line[g_gps_line_len] = '\0';
                gps_sentence(g_gps_line);
                g_gps_line_len = 0;
            }
        } else if (g_gps_line_len + 1 < sizeof(g_gps_line)) {
            g_gps_line[g_gps_line_len++] = c;
        } else {
            g_gps_line_len = 0; /* overlong: resync */
        }
    }
}

/* --- request handling --------------------------------------------------- */

static void send_error(struct client *c, const char *msg)
{
    char esc[512], buf[640];
    json_escape(msg, esc, sizeof(esc));
    snprintf(buf, sizeof(buf), "{\"ok\":false,\"error\":\"%s\"}", esc);
    client_send(c, buf);
}

static bool fix_fresh_enough(bool fresh)
{
    if (!g_fix.valid)
        return false;
    long long age = now_ms() - g_fix.ts;
    if (strcmp(g_fix.source, "gps") == 0)
        return age < GPS_FRESH_MS;
    if (strcmp(g_fix.source, "manual") == 0)
        return true;
    return !fresh && age < IP_CACHE_MS;
}

/* Serve GET/REFRESH: privacy gate, provider refresh, honest stale. */
static void serve_get(struct client *c, bool fresh)
{
    if (!location_enabled()) {
        send_error(c, "location services are off (Settings > Privacy > "
                      "Location Services)");
        return;
    }
    gps_scan();
    bool gps_fresh = g_fix.valid && strcmp(g_fix.source, "gps") == 0 &&
                     now_ms() - g_fix.ts < GPS_FRESH_MS;
    if (!gps_fresh && g_manual.valid &&
        (!g_fix.valid || strcmp(g_fix.source, "ip") == 0)) {
        accept_fix(&g_manual);
    } else if (!fix_fresh_enough(fresh)) {
        /* IP is the fallback whenever GPS has no fresh fix —
         * a present-but-unfixed receiver must not block it. */
        if (g_gps_fd < 0 || fresh ||
            now_ms() - g_gps_last_fix >= GPS_FRESH_MS)
            ip_refresh();
    }
    if (!g_fix.valid) {
        send_error(c, "location unavailable: no GPS fix and the IP "
                      "geolocation lookup failed (no network, or the "
                      "service refused) — no fix, nothing fabricated");
        return;
    }
    char buf[2048];
    bool stale = !fix_fresh_enough(false);
    fix_json(&g_fix, stale, buf, sizeof(buf));
    client_send(c, buf);
}

static bool valid_token(const char *s)
{
    if (!*s || strlen(s) > 63)
        return false;
    for (const char *p = s; *p; p++)
        if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '_' ||
              *p == '.'))
            return false;
    return true;
}

static void handle_line(struct client *c, char *line)
{
    char *save = NULL;
    char *cmd = strtok_r(line, " \t", &save);
    if (!cmd)
        return;
    if (strcmp(cmd, "PING") == 0) {
        client_send(c, "{\"ok\":true,\"service\":\"sevyn-locationd\","
                       "\"version\":1}");
    } else if (strcmp(cmd, "STATUS") == 0) {
        bool enabled = location_enabled();
        gps_scan();
        char buf[1024];
        long long age = g_fix.valid ? now_ms() - g_fix.ts : -1;
        int watchers = 0;
        for (int i = 0; i < MAX_CLIENTS; i++)
            if (g_clients[i].fd >= 0 && g_clients[i].watching)
                watchers++;
        snprintf(buf, sizeof(buf),
                 "{\"ok\":true,\"enabled\":%s,\"source\":\"%s\","
                 "\"accuracy\":%.0f,\"hasFix\":%s,\"fixAgeMs\":%lld,"
                 "\"gps\":{\"present\":%s,\"device\":\"%s\","
                 "\"fix\":%s,\"satellites\":%d},\"manual\":%s,"
                 "\"watchers\":%d,\"geofences\":%d}",
                 enabled ? "true" : "false",
                 g_fix.valid ? g_fix.source : "none",
                 g_fix.valid ? g_fix.accuracy : 0.0,
                 g_fix.valid ? "true" : "false", age,
                 g_gps_fd >= 0 ? "true" : "false", g_gps_dev,
                 (g_gps_last_fix && now_ms() - g_gps_last_fix < GPS_FRESH_MS)
                     ? "true" : "false",
                 g_gps_sats, g_manual.valid ? "true" : "false",
                 watchers, g_nregions);
        client_send(c, buf);
    } else if (strcmp(cmd, "GET") == 0) {
        char *arg = strtok_r(NULL, " \t", &save);
        serve_get(c, arg && strcmp(arg, "FRESH") == 0);
    } else if (strcmp(cmd, "REFRESH") == 0) {
        serve_get(c, true);
    } else if (strcmp(cmd, "LAST") == 0) {
        if (!location_enabled()) {
            send_error(c, "location services are off (Settings > Privacy > "
                          "Location Services)");
            return;
        }
        if (!g_fix.valid) {
            client_send(c, "{\"ok\":true,\"fix\":null}");
        } else {
            char inner[2048], buf[2200];
            fix_json(&g_fix, !fix_fresh_enough(false), inner, sizeof(inner));
            snprintf(buf, sizeof(buf), "{\"ok\":true,\"fix\":%s}", inner);
            client_send(c, buf);
        }
    } else if (strcmp(cmd, "WATCH") == 0) {
        if (!location_enabled()) {
            send_error(c, "location services are off (Settings > Privacy > "
                          "Location Services)");
            return;
        }
        char *arg = strtok_r(NULL, " \t", &save);
        c->watching = true;
        c->watch_distance = arg ? strtod(arg, NULL) : 0;
        c->has_sent = false;
        if (!g_fix.valid || !fix_fresh_enough(false))
            serve_get(c, false); /* also sends the first fix */
        else {
            char buf[2048];
            fix_json(&g_fix, false, buf, sizeof(buf));
            client_send(c, buf);
            c->last_lat = g_fix.lat;
            c->last_lon = g_fix.lon;
            c->has_sent = true;
        }
    } else if (strcmp(cmd, "SET_MANUAL") == 0) {
        char *slat = strtok_r(NULL, " \t", &save);
        char *slon = strtok_r(NULL, " \t", &save);
        if (!slat || !slon) {
            send_error(c, "SET_MANUAL needs lat lon");
            return;
        }
        memset(&g_manual, 0, sizeof(g_manual));
        g_manual.lat = strtod(slat, NULL);
        g_manual.lon = strtod(slon, NULL);
        if (g_manual.lat < -90 || g_manual.lat > 90 ||
            g_manual.lon < -180 || g_manual.lon > 180) {
            g_manual.valid = false;
            send_error(c, "manual coordinates out of range");
            return;
        }
        g_manual.valid = true;
        g_manual.accuracy = 100;
        g_manual.altitude = g_manual.speed = g_manual.heading = NAN;
        g_manual.satellites = -1;
        snprintf(g_manual.source, sizeof(g_manual.source), "manual");
        g_manual.ts = now_ms();
        char buf[2048];
        fix_json(&g_manual, false, buf, sizeof(buf));
        write_file_atomic(manual_path(), buf);
        if (location_enabled())
            accept_fix(&g_manual);
        client_send(c, buf);
    } else if (strcmp(cmd, "CLEAR_MANUAL") == 0) {
        g_manual.valid = false;
        unlink(manual_path());
        client_send(c, "{\"ok\":true}");
    } else if (strcmp(cmd, "GEOFENCE_ADD") == 0) {
        char *app = strtok_r(NULL, " \t", &save);
        char *id = strtok_r(NULL, " \t", &save);
        char *slat = strtok_r(NULL, " \t", &save);
        char *slon = strtok_r(NULL, " \t", &save);
        char *srad = strtok_r(NULL, " \t", &save);
        if (!app || !id || !slat || !slon || !srad ||
            !valid_token(app) || !valid_token(id)) {
            send_error(c, "GEOFENCE_ADD needs app id lat lon radius-m");
            return;
        }
        int slot = -1;
        for (int i = 0; i < g_nregions; i++)
            if (strcmp(g_regions[i].app, app) == 0 &&
                strcmp(g_regions[i].id, id) == 0)
                slot = i;
        if (slot < 0) {
            if (g_nregions >= MAX_REGIONS) {
                send_error(c, "too many geofences");
                return;
            }
            slot = g_nregions++;
        }
        struct region *r = &g_regions[slot];
        snprintf(r->app, sizeof(r->app), "%s", app);
        snprintf(r->id, sizeof(r->id), "%s", id);
        r->lat = strtod(slat, NULL);
        r->lon = strtod(slon, NULL);
        r->radius = strtod(srad, NULL);
        if (r->radius < 10)
            r->radius = 10;
        r->inside = -1;
        regions_save();
        if (g_fix.valid)
            geofence_eval(&g_fix);
        client_send(c, "{\"ok\":true}");
    } else if (strcmp(cmd, "GEOFENCE_LIST") == 0) {
        char *app = strtok_r(NULL, " \t", &save);
        if (!app || !valid_token(app)) {
            send_error(c, "GEOFENCE_LIST needs app");
            return;
        }
        char buf[8192];
        size_t n = (size_t)snprintf(buf, sizeof(buf),
                                    "{\"ok\":true,\"regions\":[");
        bool first = true;
        for (int i = 0; i < g_nregions; i++) {
            if (strcmp(g_regions[i].app, app) != 0)
                continue;
            n += (size_t)snprintf(
                buf + n, sizeof(buf) - n,
                "%s{\"id\":\"%s\",\"latitude\":%.6f,\"longitude\":%.6f,"
                "\"radius\":%.0f,\"inside\":%s}",
                first ? "" : ",", g_regions[i].id, g_regions[i].lat,
                g_regions[i].lon, g_regions[i].radius,
                g_regions[i].inside == 1 ? "true" : "false");
            first = false;
            if (n > sizeof(buf) - 256)
                break;
        }
        snprintf(buf + n, sizeof(buf) - n, "]}");
        client_send(c, buf);
    } else if (strcmp(cmd, "GEOFENCE_REMOVE") == 0) {
        char *app = strtok_r(NULL, " \t", &save);
        char *id = strtok_r(NULL, " \t", &save);
        if (!app || !id) {
            send_error(c, "GEOFENCE_REMOVE needs app id");
            return;
        }
        for (int i = 0; i < g_nregions; i++) {
            if (strcmp(g_regions[i].app, app) == 0 &&
                strcmp(g_regions[i].id, id) == 0) {
                g_regions[i] = g_regions[--g_nregions];
                break;
            }
        }
        regions_save();
        client_send(c, "{\"ok\":true}");
    } else if (strcmp(cmd, "GEOFENCE_EVENTS") == 0) {
        char *app = strtok_r(NULL, " \t", &save);
        if (!app || !valid_token(app)) {
            send_error(c, "GEOFENCE_EVENTS needs app");
            return;
        }
        char *text = read_file(events_path());
        char buf[16384];
        size_t n = (size_t)snprintf(buf, sizeof(buf),
                                    "{\"ok\":true,\"events\":[");
        bool first = true;
        char keep[16384] = "";
        size_t kn = 0;
        if (text) {
            char *lsave = NULL;
            for (char *line = strtok_r(text, "\n", &lsave); line;
                 line = strtok_r(NULL, "\n", &lsave)) {
                char ev_app[64] = "";
                json_str(line, "app", ev_app, sizeof(ev_app));
                if (strcmp(ev_app, app) == 0) {
                    n += (size_t)snprintf(buf + n, sizeof(buf) - n, "%s%s",
                                          first ? "" : ",", line);
                    first = false;
                    if (n > sizeof(buf) - 1024)
                        break;
                } else {
                    kn += (size_t)snprintf(keep + kn, sizeof(keep) - kn,
                                           "%s\n", line);
                    if (kn > sizeof(keep) - 1024)
                        break;
                }
            }
            free(text);
            write_file_atomic(events_path(), keep);
        }
        snprintf(buf + n, sizeof(buf) - n, "]}");
        client_send(c, buf);
    } else {
        send_error(c, "unknown location verb");
    }
}

int main(void)
{
    signal(SIGPIPE, SIG_IGN);
    for (int i = 0; i < MAX_CLIENTS; i++)
        g_clients[i].fd = -1;
    memset(&g_gps_partial, 0, sizeof(g_gps_partial));
    g_gps_partial.altitude = g_gps_partial.speed = g_gps_partial.heading = NAN;
    g_gps_partial.satellites = -1;
    g_gps_partial.accuracy = 10;

    /* Restore last known fix + manual + regions (stale is labelled
     * by ts; LAST serves it, GET refreshes). */
    char *cached = read_file(cache_path());
    if (cached) {
        parse_fix_json(cached, &g_fix);
        free(cached);
    }
    char *manual = read_file(manual_path());
    if (manual) {
        if (parse_fix_json(manual, &g_manual))
            snprintf(g_manual.source, sizeof(g_manual.source), "manual");
        free(manual);
    }
    regions_load();

    const char *sock_path = env_or("SEVYN_LOCATION_SOCK",
                                   "/run/sevyn-location.sock");
    int listen_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (listen_fd < 0) {
        perror("sevyn-locationd: socket");
        return 1;
    }
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    if (strlen(sock_path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "sevyn-locationd: socket path too long\n");
        return 1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", sock_path);
    unlink(sock_path);
    if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0 ||
        listen(listen_fd, 16) != 0) {
        perror("sevyn-locationd: bind/listen");
        return 1;
    }
    chmod(sock_path, 0666);
    fprintf(stderr, "sevyn-locationd: listening on %s\n", sock_path);

    for (;;) {
        struct pollfd pfds[MAX_CLIENTS + 2];
        int map[MAX_CLIENTS + 2];
        int np = 0;
        pfds[np] = (struct pollfd){ .fd = listen_fd, .events = POLLIN };
        map[np++] = -1;
        int gps_idx = -1;
        if (g_gps_fd >= 0) {
            gps_idx = np;
            pfds[np] = (struct pollfd){ .fd = g_gps_fd, .events = POLLIN };
            map[np++] = -2;
        }
        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (g_clients[i].fd < 0)
                continue;
            pfds[np] = (struct pollfd){ .fd = g_clients[i].fd,
                                        .events = POLLIN };
            map[np++] = i;
        }
        int ready = poll(pfds, (nfds_t)np, 1000);
        if (ready < 0 && errno != EINTR)
            continue;
        /* Periodic work: GPS hotplug scan; IP refresh while watched
         * (background updates: the daemon keeps the fix fresh for
         * watchers/geofences even with no app in the foreground). */
        gps_scan();
        bool any_watcher = g_nregions > 0;
        for (int i = 0; i < MAX_CLIENTS; i++)
            if (g_clients[i].fd >= 0 && g_clients[i].watching)
                any_watcher = true;
        if (any_watcher && location_enabled() && g_gps_fd < 0 &&
            !g_manual.valid && now_ms() - g_ip_last_try >= IP_CACHE_MS &&
            (!g_fix.valid || now_ms() - g_fix.ts >= IP_CACHE_MS))
            ip_refresh();

        if (ready <= 0)
            continue;
        for (int k = 0; k < np; k++) {
            if (!(pfds[k].revents & (POLLIN | POLLHUP | POLLERR)))
                continue;
            if (map[k] == -1) {
                int fd = accept(listen_fd, NULL, NULL);
                if (fd < 0)
                    continue;
                int slot = -1;
                for (int i = 0; i < MAX_CLIENTS; i++)
                    if (g_clients[i].fd < 0) { slot = i; break; }
                if (slot < 0) {
                    close(fd);
                    continue;
                }
                g_clients[slot] = (struct client){ .fd = fd };
            } else if (k == gps_idx) {
                gps_readable();
            } else {
                struct client *c = &g_clients[map[k]];
                char buf[1024];
                ssize_t r = recv(c->fd, buf, sizeof(buf), 0);
                if (r <= 0) {
                    close(c->fd);
                    c->fd = -1;
                    c->watching = false;
                    continue;
                }
                for (ssize_t i = 0; i < r; i++) {
                    if (buf[i] == '\n') {
                        c->buf[c->len] = '\0';
                        handle_line(c, c->buf);
                        c->len = 0;
                        if (c->fd < 0)
                            break;
                    } else if (c->len + 1 < sizeof(c->buf)) {
                        c->buf[c->len++] = buf[i];
                    } else {
                        c->len = 0;
                    }
                }
            }
        }
    }
    return 0;
}
