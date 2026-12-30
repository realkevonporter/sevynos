#define _GNU_SOURCE
#include "util.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

bool webd_is_blank_url(const char *url)
{
    return !url || url[0] == '\0' || strcmp(url, "about:blank") == 0 ||
           strcmp(url, "sevyn://start") == 0;
}

char *webd_host_of(const char *url)
{
    if (!url)
        return strdup("");
    const char *sep = strstr(url, "://");
    if (!sep)
        return strdup("");
    const char *start = sep + 3;
    const char *at = strchr(start, '@');
    const char *slash = strpbrk(start, "/?#");
    if (at && (!slash || at < slash))
        start = at + 1;                       /* strip userinfo */
    const char *end = start;
    while (*end && *end != '/' && *end != '?' && *end != '#' && *end != ':')
        end++;
    char *host = strndup(start, (size_t)(end - start));
    for (char *p = host; *p; p++)
        *p = (char)tolower((unsigned char)*p);
    return host;
}

double webd_clamp_zoom(double z)
{
    if (!isfinite(z) || z <= 0)
        return 1.0;
    double snapped = round(z * 20.0) / 20.0;
    if (snapped < 0.5)
        return 0.5;
    if (snapped > 3.0)
        return 3.0;
    return snapped;
}

/* Seed tracker domain list. This is intentionally small and honest:
 * it drives the content filter + the privacy counters, and it is NOT
 * a substitute for a maintained list. Integration step (README):
 * generate this table from a pinned EasyPrivacy/Disconnect list at
 * image build time. Matching is exact-domain or subdomain. */
static const char *const TRACKER_DOMAINS[] = {
    "doubleclick.net", "googlesyndication.com", "google-analytics.com",
    "googletagmanager.com", "facebook.net", "connect.facebook.net",
    "analytics.twitter.com", "ads-twitter.com", "amazon-adsystem.com",
    "scorecardresearch.com", "quantserve.com", "hotjar.com",
    "mixpanel.com", "segment.io", "amplitude.com", "fullstory.com",
    "mouseflow.com", "criteo.com", "taboola.com", "outbrain.com",
    "adsrvr.org", "adnxs.com", "rubiconproject.com", "pubmatic.com",
    "openx.net", "smartadserver.com", "moatads.com", "adsafeprotected.com",
    "branch.io", "appsflyer.com", "adjust.com", "kochava.com",
    "sentry.io", "bugsnag.com", "newrelic.com", "nr-data.net",
    NULL
};

const char *const *webd_tracker_domains(void) { return TRACKER_DOMAINS; }

static const char *const MICROSOFT_MAIL_DOMAINS[] = {
    "outlook.live.com", "outlook.office.com", "outlook.office365.com",
    "outlook.com", "outlook.cloud.microsoft",
    "login.live.com", "login.microsoftonline.com", "login.microsoft.com",
    NULL
};

const char *webd_default_user_agent(void)
{
    return "Mozilla/5.0 (SevynOS; x86_64) AppleWebKit/605.1.15 "
           "(KHTML, like Gecko) SevynBrowser/2.1.0";
}

const char *webd_microsoft_mail_user_agent(void)
{
    return "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
           "AppleWebKit/605.1.15 (KHTML, like Gecko) "
           "Version/18.3 Safari/605.1.15";
}

bool webd_is_microsoft_mail_host(const char *host)
{
    if (!host || !*host)
        return false;
    size_t hlen = strlen(host);
    for (int i = 0; MICROSOFT_MAIL_DOMAINS[i]; i++) {
        size_t dlen = strlen(MICROSOFT_MAIL_DOMAINS[i]);
        if (hlen == dlen && strcmp(host, MICROSOFT_MAIL_DOMAINS[i]) == 0)
            return true;
        if (hlen > dlen && host[hlen - dlen - 1] == '.' &&
            strcmp(host + hlen - dlen, MICROSOFT_MAIL_DOMAINS[i]) == 0)
            return true;
    }
    return false;
}

bool webd_is_tracker_host(const char *host)
{
    if (!host || !*host)
        return false;
    size_t hlen = strlen(host);
    for (int i = 0; TRACKER_DOMAINS[i]; i++) {
        size_t dlen = strlen(TRACKER_DOMAINS[i]);
        if (hlen == dlen && strcmp(host, TRACKER_DOMAINS[i]) == 0)
            return true;
        if (hlen > dlen && host[hlen - dlen - 1] == '.' &&
            strcmp(host + hlen - dlen, TRACKER_DOMAINS[i]) == 0)
            return true;
    }
    return false;
}

uint32_t webd_now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)(ts.tv_sec * 1000 + ts.tv_nsec / 1000000);
}

int64_t webd_wall_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int webd_mkdir_p(const char *path)
{
    if (!path || !*path)
        return -1;
    char *copy = strdup(path);
    for (char *p = copy + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            mkdir(copy, 0700);
            *p = '/';
        }
    }
    int rc = mkdir(copy, 0700);
    free(copy);
    return (rc == 0) ? 0 : 0;   /* EEXIST is fine; callers check by use */
}

char *webd_socket_path(void)
{
    const char *env = getenv("SEVYN_WEBD_SOCKET");
    if (env && *env)
        return strdup(env);
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    char *path = NULL;
    if (runtime && *runtime) {
        if (asprintf(&path, "%s/sevyn-webd.sock", runtime) < 0) path = NULL;
    } else {
        if (asprintf(&path, "/tmp/sevyn-webd-%d.sock", (int)getuid()) < 0) path = NULL;
    }
    return path;
}

char *webd_state_dir(void)
{
    const char *env = getenv("SEVYN_WEBD_STATE_DIR");
    if (env && *env)
        return strdup(env);
    const char *data = getenv("XDG_DATA_HOME");
    const char *home = getenv("HOME");
    char *path = NULL;
    if (data && *data) {
        if (asprintf(&path, "%s/sevyn-webd", data) < 0) path = NULL;
    } else if (home && *home) {
        if (asprintf(&path, "%s/.local/share/sevyn-webd", home) < 0) path = NULL;
    } else {
        path = strdup("/tmp/sevyn-webd-state");
    }
    return path;
}
