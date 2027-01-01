/* SevynOS v2 M3 — .sevyn bundle loader (sevyn-loader).
 *
 * Installs, verifies, lists, uninstalls and reinstalls .sevyn app
 * bundles (zip: manifest.json + app.hbc + assets/). Owns the system
 * registry at /var/lib/sevyn/apps/ (registry.json + per-app dirs).
 *
 * Usage:
 *   sevyn-loader install <bundle.sevyn>   install (or replace) an app
 *   sevyn-loader uninstall <id>          remove an installed app
 *   sevyn-loader reinstall <id>          reinstall from pristine
 *   sevyn-loader refresh-pristine        install pristine bundles that
 *                                        are newer (version,build) than
 *                                        the installed app (OS-update
 *                                        stock refresh; never downgrades
 *                                        a healthy app), and self-heal
 *                                        stock apps missing from the
 *                                        registry or with a damaged
 *                                        entry (app dir/manifest gone)
 *                                        by reinstalling pristine —
 *                                        unless the user uninstalled
 *                                        that stock app, which leaves a
 *                                        tombstone in removed-stock.json
 *                                        next to registry.json (written
 *                                        on uninstall of an app with a
 *                                        pristine bundle, cleared on
 *                                        install/reinstall of that id),
 *                                        so a deliberate deletion stays
 *                                        deleted across refreshes
 *   sevyn-loader list                    print installed apps
 *   sevyn-loader verify <bundle.sevyn>   verify only, do not install
 *                 On success prints a machine-readable summary to
 *                 stdout (one key=value per line): id, name, version,
 *                 system (0|1), signature (none|self-signed|trusted),
 *                 permissions (comma-separated, empty if none). On
 *                 failure prints `error=<reason>` to stdout and exits
 *                 2 (bad bundle) or 3 (policy refusal).
 *
 * Exit codes: 0 ok; 1 usage error; 2 operation failed (bad bundle,
 * missing file, I/O); 3 policy refusal (protected app, system-app
 * signature rule, app is running, volatile apps dir).
 *
 * Manifest (all fields are validated; unknown top-level fields are
 * ignored for forward compatibility):
 *   id            "files" — ^[a-z][a-z0-9_-]{0,63}$; "shell" is reserved
 *   name          display name, 1-64 chars, no control chars
 *   version       "1.2.3"
 *   build         optional non-negative int, default 0 — monotonic
 *                 republish counter within a version; update checks
 *                 compare (version, build) lexicographically
 *   entry         must be "app.hbc" — or "native" for a native app
 *                 (see below)
 *   native        bool, default false — a native app is launched by
 *                 appd as a stock system binary instead of through
 *                 the RN host. Its manifest carries "binary", the
 *                 absolute path of that binary, and its bundle still
 *                 carries app.hbc (the RN fallback, verified by
 *                 bundleHash as usual). Native exec is privileged:
 *                 a native bundle must carry a valid trusted
 *                 signature (enforced at install/verify), and the
 *                 binary must be a bare filename directly under the
 *                 stock system-binary dir (SEVYN_NATIVE_BIN_DIR,
 *                 default /usr/local/bin) and exist + be executable
 *                 at install time.
 *   color         "#rrggbb" tile colour; glyph: 1-4 byte tile letter
 *   system        bool, default false
 *   protected     bool, default false — honoured ONLY for system apps
 *                 with a trusted signature (a regular app cannot make
 *                 itself undeletable by claiming protected)
 *   singleInstance bool, default true — a single-instance app can
 *                 have only one window open at a time (appd refuses
 *                 a second launch); false opts the app into
 *                 multi-instance (Files, Terminal, Notes, Browser)
 *   permissions   array of strings, each from the known set
 *                 {"status.read"} — unknown permissions refuse install
 *   window        optional {width, height, header} — launch window.
 *                 width/height: optional integers 100-4096 (appd
 *                 applies the size only when both are present,
 *                 else 800x500). header: optional bool, default
 *                 true — false opts out of the compositor-drawn
 *                 window header (title bar): appd passes
 *                 --no-window-header to the RN host, which asks
 *                 the compositor for client-side decorations
 *                 (zxdg_decoration_manager_v1) and draws none, so
 *                 the app owns its whole window (and its own
 *                 close affordance). Native apps do not take the
 *                 flag (appd logs and keeps the header); shell
 *                 components are layer surfaces and never had one.
 *                 A present-but-invalid window block (non-object,
 *                 non-bool header, non-integer or out-of-range
 *                 width/height) refuses install.
 *   pwa           optional {startUrl, scope, display} — a web app
 *                 added to the Dock (Browser Add to Dock). The
 *                 bundle carries the Browser app.hbc; appd opens
 *                 startUrl in its own window at launch. Validated:
 *                 https startUrl inside an https same-origin scope,
 *                 display standalone|minimal-ui|browser, and a PWA
 *                 is always a user app (system/protected/native/
 *                 shell-component claims refuse install).
 *                 (kKnownPermissions below) — unknown permissions
 *                 refuse install
 *   bundleHash    sha256 hex of app.hbc; the loader verifies it
 *   signature     optional {algorithm:"ed25519", version:2, keyId,
 *                 publicKey, value, files:{<relpath>:<sha256hex>}}.
 *                 files covers EVERY file in the bundle except
 *                 manifest.json. Signed data is the byte string
 *                 "sevyn-bundle-v2\n" + canonicalJSON(manifest
 *                 without signature) + "\n" + for each file sorted
 *                 by path: "<path>\n<sha256hex>\n" (canonical JSON:
 *                 recursive key sort, compact, JSON.stringify
 *                 string escaping, numbers verbatim — see
 *                 v2/app-build/SIGNING.md). So permissions, system,
 *                 kind/slot, native/binary and every asset byte are
 *                 covered; the extracted tree's file set and hashes
 *                 must exactly equal signature.files, and symlinks
 *                 or special files in a signed bundle refuse it.
 *                 keyId must be the first 16 hex chars of
 *                 sha256(publicKey). A present-but-invalid signature
 *                 refuses install; a valid self-signed (untrusted key)
 *                 installs as a normal app with a LOADER note.
 *                 Signature version 1 (which covered only
 *                 id/version/bundleHash) is REJECTED: re-sign.
 *
 * Signature policy (the locked rule): a signature is required to
 * replace or become a system app. Concretely:
 *   - installing a bundle with system:true requires a valid signature
 *     whose public key is in the trusted-keys dir.
 *   - replacing an installed system app requires the new bundle to
 *     carry a valid trusted signature (even if it claims system:false).
 *   - claiming native:true requires a valid trusted signature
 *     (native exec runs a stock binary outside the RN sandbox, so
 *     only bundles the image build signed may claim it).
 *   - reinstalling a protected app from pristine is allowed (it is the
 *     recovery path); the pristine bundle goes through the same checks.
 * Key continuity: when the installed app has a signatureKeyId, a
 * replacement must be signed by the same key — an unsigned or
 * differently-signed bundle cannot take over a signed app's id. The
 * one exception is a valid TRUSTED signature (official takeover /
 * image-key rotation: stock bundles are re-signed with a fresh image
 * key each build, so a newer trusted key must be able to replace an
 * older one). Replacing an unsigned app with a signed bundle is
 * allowed and binds the id to that key from then on.
 * Uninstall refuses protected apps and running apps (a live pid file
 * under the run dir).
 *
 * Paths come from the environment for the host-side unit tests:
 *   SEVYN_APPS_DIR (default /var/lib/sevyn/apps)
 *   SEVYN_PRISTINE_DIR (default /usr/share/sevyn/pristine)
 *   SEVYN_TRUSTED_KEYS_DIR (default /usr/share/sevyn/trusted-keys)
 *   SEVYN_RUN_DIR (default /run/sevyn/apps)
 *   SEVYN_NATIVE_BIN_DIR (default /usr/local/bin — the stock
 *     system-binary dir a native manifest's `binary` must live under)
 *
 * Build: gcc, libc + libcrypto (SHA-256 + Ed25519 verify).
 * Unzip is done by forking busybox unzip (fallback: unzip on PATH).
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#include "json.h"
#include "verify.h" /* sha256, base64, Ed25519 (shared with the M8 updater) */

#define DEFAULT_APPS_DIR "/var/lib/sevyn/apps"
#define DEFAULT_PRISTINE_DIR "/usr/share/sevyn/pristine"
#define DEFAULT_TRUSTED_KEYS_DIR "/usr/share/sevyn/trusted-keys"
#define DEFAULT_RUN_DIR "/run/sevyn/apps"
#define DEFAULT_NATIVE_BIN_DIR "/usr/local/bin"
#define REGISTRY_NAME "registry.json"
/* Previous registry bytes, written before every registry_save
 * replace. registry_load falls back to it when registry.json is
 * missing, so a lost registry heals instead of seeding empty. */
#define REGISTRY_BAK_NAME "registry.json.bak"
#define REMOVED_STOCK_NAME "removed-stock.json"

/* Written by init when the apps dir could not be bound to the
 * persistent data disk: installs there are lost on the next reboot,
 * so the loader refuses them instead of silently losing them.
 * appd's pristine seed bypasses the refusal with
 * SEVYN_ALLOW_VOLATILE_INSTALL (stock apps re-seed every boot
 * anyway); user installs stay refused. The marker path is
 * overridable for the host-side unit tests. */
#define VOLATILE_MARKER_DEFAULT "/run/sevyn-apps-volatile"

static const char *volatile_marker(void)
{
    const char *m = getenv("SEVYN_VOLATILE_MARKER");
    return (m && *m) ? m : VOLATILE_MARKER_DEFAULT;
}

static const char *g_apps_dir;
static const char *g_pristine_dir;
static const char *g_trusted_dir;
static const char *g_run_dir;
static const char *g_native_bin_dir;
static int g_console_fd = -1;

/* Retrying console writer (same pattern as statusd): the guest console
 * is O_NONBLOCK, so a single write can fail when the serial buffer is
 * momentarily full. Capped so a wedged console cannot stall the loader. */
static void write_all_console(const char *buf, size_t n)
{
    size_t off = 0;
    int tries = 0;
    while (off < n && tries < 50) {
        ssize_t w = write(g_console_fd, buf + off, n - off);
        if (w > 0) {
            off += (size_t)w;
            continue;
        }
        if (w < 0 && errno != EAGAIN && errno != EINTR)
            break;
        struct pollfd pfd = { .fd = g_console_fd, .events = POLLOUT };
        (void)!poll(&pfd, 1, 100);
        tries++;
    }
}

static void log_line(const char *fmt, ...)
{
    char buf[1024];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n < 0)
        return;
    if ((size_t)n >= sizeof(buf))
        n = (int)sizeof(buf) - 1;
    if (buf[n - 1] != '\n')
        buf[n++] = '\n';
    if (g_console_fd >= 0)
        write_all_console(buf, (size_t)n);
    (void)!fwrite(buf, 1, (size_t)n, stderr);
}

/* --- small file helpers --- */

static char *path_join(const char *a, const char *b)
{
    size_t la = strlen(a), lb = strlen(b);
    char *out = (char *)malloc(la + lb + 2);
    if (!out)
        return NULL;
    memcpy(out, a, la);
    if (la > 0 && out[la - 1] != '/')
        out[la++] = '/';
    memcpy(out + la, b, lb + 1);
    return out;
}

static int file_exists(const char *path)
{
    struct stat st;
    return stat(path, &st) == 0;
}

static int mkdir_p(const char *path)
{
    if (path[0] == '\0')
        return 0;
    char tmp[PATH_MAX];
    size_t n = strlen(path);
    if (n >= sizeof(tmp))
        return -1;
    memcpy(tmp, path, n + 1);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0755) < 0 && errno != EEXIST)
                return -1;
            *p = '/';
        }
    }
    if (mkdir(tmp, 0755) < 0 && errno != EEXIST)
        return -1;
    return 0;
}

/* Recursively delete a file or directory tree. Returns 0 on success. */
static int rm_rf(const char *path)
{
    struct stat st;
    if (lstat(path, &st) < 0)
        return errno == ENOENT ? 0 : -1;
    if (!S_ISDIR(st.st_mode))
        return unlink(path);
    DIR *d = opendir(path);
    if (!d)
        return -1;
    struct dirent *de;
    int rc = 0;
    while ((de = readdir(d)) != NULL) {
        if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0)
            continue;
        char *child = path_join(path, de->d_name);
        if (!child) {
            rc = -1;
            break;
        }
        if (rm_rf(child) != 0)
            rc = -1;
        free(child);
    }
    closedir(d);
    if (rc == 0 && rmdir(path) < 0)
        rc = -1;
    return rc;
}

/* Bundle zips carry whatever modes the builder wrote — Python's
 * zipfile writestr defaults entries to 0600, and unzip preserves
 * them, so installed app.hbc/manifest/assets landed 0600 root and
 * unprivileged daemons (webd/sevyn-web reading browser/app.hbc for
 * PWA Add to Dock) got Permission denied even though the app dir
 * itself was 0755. Bundle content is signed public code: normalize
 * the extracted tree before it becomes the installed app — dirs
 * 0755, files 0644 (0755 when the bundle marked them executable).
 * Symlinks are left alone (lstat; never chmod through a link). */
static int normalize_bundle_modes(const char *path)
{
    struct stat st;
    if (lstat(path, &st) < 0)
        return -1;
    if (S_ISDIR(st.st_mode)) {
        if (chmod(path, 0755) != 0)
            return -1;
        DIR *d = opendir(path);
        if (!d)
            return -1;
        struct dirent *de;
        int rc = 0;
        while ((de = readdir(d)) != NULL) {
            if (strcmp(de->d_name, ".") == 0 ||
                strcmp(de->d_name, "..") == 0)
                continue;
            char *child = path_join(path, de->d_name);
            if (!child || normalize_bundle_modes(child) != 0)
                rc = -1;
            free(child);
        }
        closedir(d);
        return rc;
    }
    if (S_ISREG(st.st_mode))
        return chmod(path, (st.st_mode & 0111) ? 0755 : 0644);
    return 0;
}

/* read_file with the failure errno preserved. Callers that must
 * distinguish "missing" (ENOENT, a legitimate empty state) from
 * "unreadable" (anything else — treating it as empty and saving
 * over it is how the GF65 registry lost its stock apps) use this. */
static char *read_file_ex(const char *path, size_t *out_len, int *out_errno)
{
    if (out_errno)
        *out_errno = 0;
    FILE *f = fopen(path, "rb");
    if (!f) {
        if (out_errno)
            *out_errno = errno;
        return NULL;
    }
    if (fseek(f, 0, SEEK_END) != 0) {
        if (out_errno)
            *out_errno = errno;
        fclose(f);
        return NULL;
    }
    long size = ftell(f);
    if (size < 0) {
        if (out_errno)
            *out_errno = errno;
        fclose(f);
        return NULL;
    }
    rewind(f);
    char *buf = (char *)malloc((size_t)size + 1);
    if (!buf) {
        if (out_errno)
            *out_errno = ENOMEM;
        fclose(f);
        return NULL;
    }
    if (size > 0 && fread(buf, 1, (size_t)size, f) != (size_t)size) {
        if (out_errno)
            *out_errno = errno ? errno : EIO;
        free(buf);
        fclose(f);
        return NULL;
    }
    fclose(f);
    buf[size] = '\0';
    if (out_len)
        *out_len = (size_t)size;
    return buf;
}

static char *read_file(const char *path, size_t *out_len)
{
    return read_file_ex(path, out_len, NULL);
}

static int write_file_atomic(const char *path, const char *data, size_t len)
{
    char tmp[PATH_MAX];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp.%ld", path, (long)getpid()) >=
        (int)sizeof(tmp))
        return -1;
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0)
        return -1;
    size_t off = 0;
    while (off < len) {
        ssize_t w = write(fd, data + off, len - off);
        if (w < 0) {
            if (errno == EINTR)
                continue;
            close(fd);
            unlink(tmp);
            return -1;
        }
        off += (size_t)w;
    }
    if (fsync(fd) < 0) {
        close(fd);
        unlink(tmp);
        return -1;
    }
    if (close(fd) < 0) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, path) < 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

/* --- crypto helpers --- */

/* --- manifest --- */

/* Known permissions (M3: status.read; M4: cli.exec — run the `sevyn`
 * CLI via the host's Sevyn.exec bridge. The host enforces the same
 * set; an app without cli.exec gets an ERR from Sevyn.exec. Camera:
 * "camera" — capture via camd; the Camera app gates on it with
 * Sevyn.hasPermission("camera") plus its own first-use consent.
 * Microphone: "microphone" — capture via audiod; same grant shape
 * (manifest declares it, Settings Privacy can revoke per app).
 * Browser: "browser" — embed web pages via the WebView component
 * (v2/rn/renderer/webview.js); the component gates on
 * Sevyn.hasPermission("browser") the same way, and also needs
 * cli.exec (it drives `sevyn browser ...` through Sevyn.exec).
 * Notifications: "notifications" — post via Sevyn.notify / `sevyn
 * notify`; the host gates notify on it, and the overlay only
 * delivers posts from apps whose manifest declares it.
 * Location: "location" — `sevyn location get` (S4); permission-gated
 * IP-based fix, Settings Privacy can revoke per app.
 * Gamepad: "gamepad" — controller state/events via sevyn-gamepadd;
 * the host gates Sevyn.gamepads/getGamepadState/subscribeGamepad/
 * gamepadRumble on it (the shell is exempt, as with every
 * permission). Game: "game" — the wgpu game surface via
 * sevyn-gamed; the host gates Sevyn.gameRender/gameSurfaceStatus
 * on it. */
static const char *kKnownPermissions[] = { "status.read", "cli.exec",
                                           "camera", "microphone",
                                           "browser", "notifications",
                                           "location", "gamepad", "game",
                                           NULL };

static int permission_known(const char *p)
{
    for (int i = 0; kKnownPermissions[i]; i++)
        if (strcmp(p, kKnownPermissions[i]) == 0)
            return 1;
    return 0;
}

struct manifest {
    char *id;
    char *name;
    char *version;
    long build; /* optional, default 0 */
    char *entry;
    /* Native app (PR 2): entry is "native" and `binary` names the
     * stock system binary appd execs. NULL when not native. */
    int native_;
    char *binary;
    char *color;
    char *glyph;
    char *icon; /* optional bundle-relative PNG */
    char *icon_light;
    char *icon_dark;
    int system;
    int protected_;
    int single_instance; /* default true; false = multi-instance */
    char **permissions;
    size_t npermissions;
    char *bundle_hash;
    /* Renderer (optional, B1b): "reconciler" (default) or "fabric".
     * NULL = absent = reconciler. The host reads it at launch; the
     * loader validates it here so a built bundle always installs. */
    char *renderer;
    char *pwa_start_url; /* optional PWA block; NULL when absent */
    char *pwa_scope;
    char *pwa_display;
    char *kind; /* app (default) | shell-component */
    char *slot; /* dock|top-bar|launcher|control-center|notification-center|desktop-widget; never lock */
    /* Signature (optional). */
    int has_signature;
    char *sig_key_id;
    unsigned char sig_pubkey[32];
    unsigned char sig_value[64];
};

static void manifest_free(struct manifest *m)
{
    if (!m)
        return;
    free(m->id);
    free(m->name);
    free(m->version);
    free(m->entry);
    free(m->binary);
    free(m->color);
    free(m->glyph);
    free(m->icon);
    free(m->icon_light);
    free(m->icon_dark);
    for (size_t i = 0; i < m->npermissions; i++)
        free(m->permissions[i]);
    free(m->permissions);
    free(m->bundle_hash);
    free(m->renderer);
    free(m->pwa_start_url);
    free(m->pwa_scope);
    free(m->pwa_display);
    free(m->kind);
    free(m->slot);
    free(m->sig_key_id);
    memset(m, 0, sizeof(*m));
}

static int valid_id(const char *id)
{
    if (!id)
        return 0;
    size_t n = strlen(id);
    if (n < 1 || n > 64)
        return 0;
    if (strcmp(id, "shell") == 0)
        return 0; /* reserved: the shell is not a registry app */
    if (!islower((unsigned char)id[0]) && !isdigit((unsigned char)id[0]))
        return 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)id[i];
        if (!(islower(c) || isdigit(c) || c == '-' || c == '_'))
            return 0;
    }
    return 1;
}

static int valid_version(const char *v)
{
    if (!v)
        return 0;
    /* X.Y.Z, each 1-5 digits. */
    int dots = 0;
    size_t n = strlen(v);
    if (n < 5 || n > 17)
        return 0;
    int digits = 0;
    for (size_t i = 0; i < n; i++) {
        if (isdigit((unsigned char)v[i])) {
            digits++;
            if (digits > 5)
                return 0;
        } else if (v[i] == '.') {
            if (digits == 0)
                return 0;
            digits = 0;
            dots++;
        } else {
            return 0;
        }
    }
    return dots == 2 && digits > 0;
}

static int valid_color(const char *c)
{
    if (!c || strlen(c) != 7 || c[0] != '#')
        return 0;
    for (int i = 1; i < 7; i++)
        if (!isxdigit((unsigned char)c[i]))
            return 0;
    return 1;
}

static const char *req_str(const jval_t *obj, const char *key, char *err,
                           size_t errcap)
{
    const jval_t *v = json_obj_get(obj, key);
    if (!v) {
        snprintf(err, errcap, "manifest: missing field '%s'", key);
        return NULL;
    }
    const char *s = json_str(v);
    if (!s) {
        snprintf(err, errcap, "manifest: field '%s' must be a string", key);
        return NULL;
    }
    return s;
}

/* A native binary path must name a bare filename directly under the
 * stock system-binary dir (default /usr/local/bin; SEVYN_NATIVE_BIN_DIR
 * redirects it for the host-side tests). A trailing slash on the dir
 * is tolerated. This keeps a bundle from pointing native exec at an
 * arbitrary path: only binaries the image installed can be a native
 * app's entry point. */
static int native_binary_path_ok(const char *p)
{
    size_t dlen = strlen(g_native_bin_dir);
    while (dlen > 1 && g_native_bin_dir[dlen - 1] == '/')
        dlen--;
    if (strncmp(p, g_native_bin_dir, dlen) != 0)
        return 0;
    if (p[dlen] != '/')
        return 0;
    const char *name = p + dlen + 1;
    if (!*name)
        return 0;
    if (strchr(name, '/') != NULL)
        return 0;
    if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0)
        return 0;
    return 1;
}


/* --- signature v2: bundle file inventory --- */

/* One regular file in the extracted bundle tree (path relative to the
 * bundle root, '/'-separated) and its sha256. */
struct bundle_file {
    char *path;
    char hash[65];
};

struct bundle_files {
    struct bundle_file *v;
    size_t n, cap;
};

static void bundle_files_free(struct bundle_files *bf)
{
    for (size_t i = 0; i < bf->n; i++)
        free(bf->v[i].path);
    free(bf->v);
    memset(bf, 0, sizeof(*bf));
}

static int bundle_files_push(struct bundle_files *bf, const char *path,
                             const char *hash)
{
    if (bf->n == bf->cap) {
        size_t ncap = bf->cap ? bf->cap * 2 : 16;
        struct bundle_file *nb = (struct bundle_file *)realloc(
            bf->v, ncap * sizeof(*nb));
        if (!nb)
            return -1;
        bf->v = nb;
        bf->cap = ncap;
    }
    bf->v[bf->n].path = strdup(path);
    if (!bf->v[bf->n].path)
        return -1;
    memcpy(bf->v[bf->n].hash, hash, 65);
    bf->n++;
    return 0;
}

/* A path that may appear in signature.files: relative, '/'-separated,
 * no empty / "." / ".." components, no backslash, no control chars
 * (a newline in a path would make the signed input ambiguous), and
 * never the manifest itself (it carries the signature). */
static int valid_bundle_relpath(const char *path)
{
    if (!path || !*path || path[0] == '/')
        return 0;
    if (strcmp(path, "manifest.json") == 0)
        return 0;
    size_t n = strlen(path);
    if (n > 512 || path[n - 1] == '/')
        return 0;
    const char *comp = path;
    for (size_t i = 0; i <= n; i++) {
        unsigned char c = (unsigned char)path[i];
        if (c == '/' || c == '\0') {
            size_t clen = (size_t)(path + i - comp);
            if (clen == 0)
                return 0;
            if ((clen == 1 && comp[0] == '.') ||
                (clen == 2 && comp[0] == '.' && comp[1] == '.'))
                return 0;
            comp = path + i + 1;
        } else if (c < 0x20 || c == 0x7f || c == '\\') {
            return 0;
        }
    }
    return 1;
}

#define MAX_BUNDLE_FILES 20000
#define MAX_BUNDLE_DEPTH 32

/* Walk the extracted bundle tree collecting every regular file except
 * the top-level manifest.json, hashing each. A signed bundle may not
 * contain symlinks or special files (fifo/device/socket): their
 * contents are not covered by the file hashes, so they refuse the
 * bundle. Returns 0 on success, -1 with err set. */
static int collect_bundle_files(const char *dir, const char *prefix,
                                int depth, struct bundle_files *out,
                                char *err, size_t errcap)
{
    if (depth > MAX_BUNDLE_DEPTH) {
        snprintf(err, errcap, "manifest: signed bundle nested too deep");
        return -1;
    }
    DIR *d = opendir(dir);
    if (!d) {
        snprintf(err, errcap, "manifest: cannot read bundle contents");
        return -1;
    }
    struct dirent *de;
    int rc = 0;
    while (rc == 0 && (de = readdir(d)) != NULL) {
        if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0)
            continue;
        char *full = path_join(dir, de->d_name);
        char *rel = prefix[0] ? path_join(prefix, de->d_name)
                              : strdup(de->d_name);
        if (!full || !rel) {
            snprintf(err, errcap, "out of memory");
            free(full);
            free(rel);
            rc = -1;
            break;
        }
        struct stat st;
        if (lstat(full, &st) != 0) {
            snprintf(err, errcap, "manifest: cannot stat bundle file %s",
                     rel);
            rc = -1;
        } else if (S_ISDIR(st.st_mode)) {
            rc = collect_bundle_files(full, rel, depth + 1, out, err,
                                      errcap);
        } else if (S_ISREG(st.st_mode)) {
            if (strcmp(rel, "manifest.json") != 0) {
                if (!valid_bundle_relpath(rel)) {
                    snprintf(err, errcap,
                             "manifest: signed bundle contains a file "
                             "with an invalid name: %s",
                             rel);
                    rc = -1;
                } else if (out->n >= MAX_BUNDLE_FILES) {
                    snprintf(err, errcap,
                             "manifest: signed bundle has too many files");
                    rc = -1;
                } else {
                    char hash[65];
                    if (sha256_file_hex(full, hash) != 0) {
                        snprintf(err, errcap,
                                 "manifest: cannot hash bundle file %s",
                                 rel);
                        rc = -1;
                    } else if (bundle_files_push(out, rel, hash) != 0) {
                        snprintf(err, errcap, "out of memory");
                        rc = -1;
                    }
                }
            }
        } else {
            snprintf(err, errcap,
                     "manifest: signed bundle contains a symlink or "
                     "special file: %s",
                     rel);
            rc = -1;
        }
        free(full);
        free(rel);
    }
    closedir(d);
    return rc;
}

static int cmp_bundle_files(const void *a, const void *b)
{
    return strcmp(((const struct bundle_file *)a)->path,
                  ((const struct bundle_file *)b)->path);
}

static int cmp_str_ptrs(const void *a, const void *b)
{
    return strcmp(*(char *const *)a, *(char *const *)b);
}

/* Parse + validate a manifest object. On error returns -1 with err set.
 * `sig_ok` is set to 1 when a signature is present AND valid, 0 when
 * absent; a present-but-invalid signature is an error (-1).
 * `bundle_dir` is the extracted bundle tree: signature v2 covers
 * every file in it, so verification walks it. It may be NULL only
 * for an unsigned manifest. */
static int parse_manifest(const jval_t *obj, const char *bundle_dir,
                          struct manifest *m, char *err, size_t errcap,
                          int *sig_ok)
{
    memset(m, 0, sizeof(*m));
    *sig_ok = 0;
    if (!obj || obj->type != J_OBJ) {
        snprintf(err, errcap, "manifest: top level must be an object");
        return -1;
    }
    const char *s;
    const jval_t *v;
    if (!(s = req_str(obj, "id", err, errcap)))
        return -1;
    if (!valid_id(s)) {
        snprintf(err, errcap, "manifest: invalid id '%s'", s);
        return -1;
    }
    m->id = strdup(s);
    if (!(s = req_str(obj, "name", err, errcap)))
        goto fail;
    if (strlen(s) < 1 || strlen(s) > 64 || strchr(s, '\n') ||
        strchr(s, '/')) {
        snprintf(err, errcap, "manifest: invalid name");
        goto fail;
    }
    m->name = strdup(s);
    if (!(s = req_str(obj, "version", err, errcap)))
        goto fail;
    if (!valid_version(s)) {
        snprintf(err, errcap, "manifest: invalid version '%s'", s);
        goto fail;
    }
    m->version = strdup(s);
    v = json_obj_get(obj, "build");
    if (v) {
        if (v->type != J_NUM || v->number < 0 || v->number > 1000000000 ||
            v->number != (double)(long)v->number) {
            snprintf(err, errcap, "manifest: build must be a non-negative integer");
            goto fail;
        }
        m->build = (long)v->number;
    }
    /* Native app (PR 2): read first, the entry rule depends on it. */
    v = json_obj_get(obj, "native");
    m->native_ = v ? json_bool(v, 0) : 0;
    if (!(s = req_str(obj, "entry", err, errcap)))
        goto fail;
    if (m->native_) {
        if (strcmp(s, "native") != 0) {
            snprintf(err, errcap, "manifest: native entry must be 'native'");
            goto fail;
        }
    } else if (strcmp(s, "app.hbc") != 0) {
        snprintf(err, errcap, "manifest: entry must be 'app.hbc'");
        goto fail;
    }
    m->entry = strdup(s);
    if (m->native_) {
        if (!(s = req_str(obj, "binary", err, errcap)))
            goto fail;
        if (!native_binary_path_ok(s)) {
            snprintf(err, errcap,
                     "manifest: binary must be a file under %s",
                     g_native_bin_dir);
            goto fail;
        }
        m->binary = strdup(s);
    }
    if (!(s = req_str(obj, "color", err, errcap)))
        goto fail;
    if (!valid_color(s)) {
        snprintf(err, errcap, "manifest: invalid color '%s'", s);
        goto fail;
    }
    m->color = strdup(s);
    if (!(s = req_str(obj, "glyph", err, errcap)))
        goto fail;
    if (strlen(s) < 1 || strlen(s) > 4) {
        snprintf(err, errcap, "manifest: invalid glyph");
        goto fail;
    }
    m->glyph = strdup(s);
    /* Optional bundle icons: relative PNG paths inside the bundle.
     * iconLight/iconDark win by theme in the shell; icon is the
     * single-icon fallback. A leading slash (catalog-style
     * "/icons/<id>.png") is not a bundle path and is ignored for
     * `icon` only, since published manifests carry that form. */
    {
        const char *fields[3] = {"icon", "iconLight", "iconDark"};
        char **slots[3] = {&m->icon, &m->icon_light, &m->icon_dark};
        for (int i = 0; i < 3; i++) {
            v = json_obj_get(obj, fields[i]);
            if (!v) continue;
            s = json_str(v);
            if (!s) {
                snprintf(err, errcap, "manifest: %s must be a string", fields[i]);
                goto fail;
            }
            if (i == 0 && s[0] == '/') continue;
            size_t ilen = strlen(s);
            if (!valid_bundle_relpath(s) || ilen < 4 ||
                strcmp(s + ilen - 4, ".png") != 0 || strchr(s, '|')) {
                snprintf(err, errcap,
                         "manifest: %s must be a bundle-relative .png path",
                         fields[i]);
                goto fail;
            }
            *slots[i] = strdup(s);
        }
    }
    v = json_obj_get(obj, "system");
    m->system = v ? json_bool(v, 0) : 0;
    v = json_obj_get(obj, "protected");
    m->protected_ = v ? json_bool(v, 0) : 0;
    v = json_obj_get(obj, "singleInstance");
    m->single_instance = v ? json_bool(v, 1) : 1;
    v = json_obj_get(obj, "permissions");
    if (v) {
        if (v->type != J_ARR) {
            snprintf(err, errcap, "manifest: permissions must be an array");
            goto fail;
        }
        size_t n = json_arr_len(v);
        m->permissions = (char **)calloc(n ? n : 1, sizeof(char *));
        if (!m->permissions) {
            snprintf(err, errcap, "out of memory");
            goto fail;
        }
        for (size_t i = 0; i < n; i++) {
            const char *p = json_str(json_arr_get(v, i));
            if (!p) {
                snprintf(err, errcap,
                         "manifest: permissions must be strings");
                goto fail;
            }
            if (!permission_known(p)) {
                snprintf(err, errcap,
                         "manifest: unknown permission '%s'", p);
                goto fail;
            }
            m->permissions[m->npermissions++] = strdup(p);
        }
    }
    /* Optional deep-link schemes (S4): "schemes": ["tokrah"] — URL
     * schemes `sevyn open` routes to this app. Each must be a valid
     * scheme token and not a reserved one (http/https/file/about/
     * sevyn/mailto/tel belong to the system). The registry scan in
     * sevyn.c reads this array from the installed manifest. */
    v = json_obj_get(obj, "schemes");
    if (v) {
        if (v->type != J_ARR) {
            snprintf(err, errcap, "manifest: schemes must be an array");
            goto fail;
        }
        size_t n = json_arr_len(v);
        if (n > 8) {
            snprintf(err, errcap, "manifest: at most 8 schemes");
            goto fail;
        }
        static const char *reserved[] = { "http", "https", "file",
                                          "about", "sevyn", "mailto",
                                          "tel", NULL };
        for (size_t i = 0; i < n; i++) {
            const char *sc = json_str(json_arr_get(v, i));
            if (!sc || !islower((unsigned char)sc[0]) ||
                strlen(sc) > 32) {
                snprintf(err, errcap, "manifest: invalid scheme '%s'",
                         sc ? sc : "?");
                goto fail;
            }
            int bad = 0;
            for (const char *c = sc; *c; c++) {
                unsigned char ch = (unsigned char)*c;
                if (!(islower(ch) || isdigit(ch) || ch == '+' ||
                      ch == '-' || ch == '.'))
                    bad = 1;
            }
            for (int r = 0; reserved[r]; r++)
                if (strcmp(sc, reserved[r]) == 0)
                    bad = 1;
            if (bad) {
                snprintf(err, errcap,
                         "manifest: scheme '%s' is invalid or reserved",
                         sc);
                goto fail;
            }
        }
    }
    /* Optional renderer (B1b): reconciler (default) or fabric. */
    v = json_obj_get(obj, "renderer");
    if (v) {
        s = json_str(v);
        if (!s || (strcmp(s, "reconciler") != 0 && strcmp(s, "fabric") != 0)) {
            snprintf(err, errcap,
                     "manifest: renderer must be 'reconciler' or 'fabric'");
            goto fail;
        }
        m->renderer = strdup(s);
    }
    v = json_obj_get(obj, "kind");
    if (v) {
        s = json_str(v);
        if (!s || (strcmp(s, "app") != 0 && strcmp(s, "shell-component") != 0)) {
            snprintf(err, errcap, "manifest: kind must be 'app' or 'shell-component'");
            goto fail;
        }
        m->kind = strdup(s);
    }
    v = json_obj_get(obj, "slot");
    if (m->kind && strcmp(m->kind, "shell-component") == 0) {
        static const char *slots[] = {"dock","top-bar","launcher","control-center","notification-center","desktop-widget",NULL};
        s = v ? json_str(v) : NULL;
        int ok = 0;
        for (int i = 0; slots[i]; i++) if (s && strcmp(s, slots[i]) == 0) ok = 1;
        if (!ok) { snprintf(err, errcap, "manifest: shell-component slot invalid (lock is never replaceable)"); goto fail; }
        m->slot = strdup(s);
        if (m->native_) { snprintf(err, errcap, "manifest: shell-component cannot be native"); goto fail; }
    } else if (v) {
        snprintf(err, errcap, "manifest: slot requires kind 'shell-component'");
        goto fail;
    }
    /* Optional window block: {width, height, header}. appd reads
     * it at launch (size + the header opt-out); validate the shape
     * here so a malformed block refuses install instead of being
     * silently half-applied at launch. Unknown keys inside the
     * block are ignored, like unknown top-level fields. */
    v = json_obj_get(obj, "window");
    if (v) {
        if (v->type != J_OBJ) {
            snprintf(err, errcap, "manifest: window must be an object");
            goto fail;
        }
        const jval_t *header = json_obj_get(v, "header");
        if (header && header->type != J_BOOL) {
            snprintf(err, errcap,
                     "manifest: window.header must be a boolean");
            goto fail;
        }
        const char *dims[2] = { "width", "height" };
        for (int i = 0; i < 2; i++) {
            const jval_t *dim = json_obj_get(v, dims[i]);
            if (!dim)
                continue;
            if (dim->type != J_NUM || dim->number < 100 ||
                dim->number > 4096 ||
                dim->number != (double)(long)dim->number) {
                snprintf(err, errcap,
                         "manifest: window.%s must be an integer "
                         "100-4096",
                         dims[i]);
                goto fail;
            }
        }
    }
    /* Optional PWA block (Add to Dock). A PWA bundle is a user app
     * wrapping the Browser hbc; it may never claim system,
     * protected, native or shell-component status, and its
     * startUrl must be https inside an https same-origin scope —
     * appd re-validates the https shape at launch. */
    v = json_obj_get(obj, "pwa");
    if (v) {
        if (v->type != J_OBJ) {
            snprintf(err, errcap, "manifest: pwa must be an object");
            goto fail;
        }
        const char *start = json_str(json_obj_get(v, "startUrl"));
        const char *scope = json_str(json_obj_get(v, "scope"));
        const char *display = json_str(json_obj_get(v, "display"));
        if (!start || !scope || !display) {
            snprintf(err, errcap,
                     "manifest: pwa needs startUrl, scope, display");
            goto fail;
        }
        if (strcmp(display, "standalone") != 0 &&
            strcmp(display, "minimal-ui") != 0 &&
            strcmp(display, "browser") != 0) {
            snprintf(err, errcap, "manifest: pwa display invalid");
            goto fail;
        }
        /* https://host[:port]/path split, no userinfo/space/quote */
        const char *urls[2] = { start, scope };
        char origins[2][512];
        const char *paths[2];
        size_t path_lens[2];
        int url_ok = 1;
        for (int i = 0; i < 2 && url_ok; i++) {
            const char *u = urls[i];
            if (strncmp(u, "https://", 8) != 0)
                url_ok = 0;
            for (const char *q = u; *q && url_ok; q++)
                if ((unsigned char)*q <= ' ' || *q == '"' ||
                    *q == '\\' || *q == 0x7f)
                    url_ok = 0;
            const char *slash = url_ok ? strchr(u + 8, '/') : NULL;
            size_t olen = slash ? (size_t)(slash - u) : strlen(u);
            if (olen <= 8 || olen >= sizeof(origins[i]))
                url_ok = 0;
            else {
                for (size_t k = 8; k < olen; k++)
                    if (u[k] == '@')
                        url_ok = 0;
                memcpy(origins[i], u, olen);
                origins[i][olen] = '\0';
                paths[i] = slash ? slash : "/";
                path_lens[i] = strcspn(paths[i], "?#");
                if (path_lens[i] == 0)
                    path_lens[i] = 1;
            }
        }
        if (!url_ok || strcasecmp(origins[0], origins[1]) != 0) {
            snprintf(err, errcap,
                     "manifest: pwa startUrl/scope must be https "
                     "same-origin");
            goto fail;
        }
        size_t clen = path_lens[1];
        int in_scope = path_lens[0] >= clen &&
            strncmp(paths[0], paths[1], clen) == 0 &&
            (paths[1][clen - 1] == '/' || paths[0][clen] == '\0' ||
             paths[0][clen] == '/' || paths[0][clen] == '?' ||
             paths[0][clen] == '#');
        if (!in_scope) {
            snprintf(err, errcap,
                     "manifest: pwa startUrl outside scope");
            goto fail;
        }
        if (m->system || m->protected_ || m->native_ ||
            (m->kind && strcmp(m->kind, "app") != 0)) {
            snprintf(err, errcap,
                     "manifest: pwa must be a plain user app");
            goto fail;
        }
        m->pwa_start_url = strdup(start);
        m->pwa_scope = strdup(scope);
        m->pwa_display = strdup(display);
    }
    if (!(s = req_str(obj, "bundleHash", err, errcap)))
        goto fail;
    if (!is_hex(s, 64)) {
        snprintf(err, errcap, "manifest: bundleHash must be 64 hex chars");
        goto fail;
    }
    m->bundle_hash = strdup(s);
    /* Optional signature (v2; v1 is rejected, fail closed). */
    v = json_obj_get(obj, "signature");
    if (v) {
        if (v->type != J_OBJ) {
            snprintf(err, errcap, "manifest: signature must be an object");
            goto fail;
        }
        const char *alg = req_str(v, "algorithm", err, errcap);
        if (!alg)
            goto fail;
        if (strcmp(alg, "ed25519") != 0) {
            snprintf(err, errcap,
                     "manifest: unsupported signature algorithm '%s'", alg);
            goto fail;
        }
        /* Version gate first, so a v1 bundle gets the re-sign error
         * rather than a confusing files/encoding error. v1 carried
         * no version field at all. */
        const jval_t *ver = json_obj_get(v, "version");
        if (!ver || (ver->type == J_NUM && ver->number == 1)) {
            snprintf(err, errcap,
                     "manifest: signature version 1 no longer accepted, "
                     "re-sign the bundle (sevyn app sign)");
            goto fail;
        }
        if (ver->type != J_NUM || ver->number != 2) {
            snprintf(err, errcap,
                     "manifest: unsupported signature version");
            goto fail;
        }
        const char *key_id = req_str(v, "keyId", err, errcap);
        if (!key_id)
            goto fail;
        if (!is_hex(key_id, 16)) {
            snprintf(err, errcap, "manifest: keyId must be 16 hex chars");
            goto fail;
        }
        m->sig_key_id = strdup(key_id);
        const char *pub = req_str(v, "publicKey", err, errcap);
        if (!pub)
            goto fail;
        const char *val = req_str(v, "value", err, errcap);
        if (!val)
            goto fail;
        size_t pub_len = 0, sig_len = 0;
        unsigned char *pub_bytes = b64_decode(pub, &pub_len);
        unsigned char *sig_bytes = b64_decode(val, &sig_len);
        if (!pub_bytes || pub_len != 32 || !sig_bytes || sig_len != 64) {
            free(pub_bytes);
            free(sig_bytes);
            snprintf(err, errcap, "manifest: bad signature encoding");
            goto fail;
        }
        memcpy(m->sig_pubkey, pub_bytes, 32);
        memcpy(m->sig_value, sig_bytes, 64);
        free(pub_bytes);
        free(sig_bytes);
        m->has_signature = 1;
        /* keyId must be the first 16 hex chars of sha256(publicKey). */
        char kid[17];
        if (key_id_for_pubkey(m->sig_pubkey, kid) != 0) {
            snprintf(err, errcap, "manifest: cannot hash public key");
            goto fail;
        }
        if (strncmp(kid, key_id, 16) != 0) {
            snprintf(err, errcap,
                     "manifest: keyId does not match publicKey");
            goto fail;
        }
        /* signature.files must name every bundle file (except
         * manifest.json) with its sha256. Validate its shape, then
         * require the extracted tree to match it exactly: an added,
         * removed or swapped file refuses the bundle. */
        const jval_t *files = json_obj_get(v, "files");
        if (!files || files->type != J_OBJ) {
            snprintf(err, errcap,
                     "manifest: signature.files must be an object "
                     "covering every bundle file");
            goto fail;
        }
        for (size_t i = 0; i < files->len; i++) {
            const char *fh = json_str(files->items[i]);
            if (!valid_bundle_relpath(files->keys[i])) {
                snprintf(err, errcap,
                         "manifest: signature.files has invalid path "
                         "'%s'",
                         files->keys[i]);
                goto fail;
            }
            if (!fh || !is_hex(fh, 64)) {
                snprintf(err, errcap,
                         "manifest: signature.files['%s'] must be a "
                         "sha256 hex string",
                         files->keys[i]);
                goto fail;
            }
        }
        if (!bundle_dir) {
            snprintf(err, errcap,
                     "manifest: cannot verify signature without the "
                     "bundle contents");
            goto fail;
        }
        struct bundle_files actual;
        memset(&actual, 0, sizeof(actual));
        if (collect_bundle_files(bundle_dir, "", 0, &actual, err,
                                 errcap) != 0) {
            bundle_files_free(&actual);
            goto fail;
        }
        qsort(actual.v, actual.n, sizeof(*actual.v), cmp_bundle_files);
        /* Sorted signature.files keys, for the pairwise compare and
         * the signed input (paths sorted by UTF-8 byte order). */
        const char **sig_paths = (const char **)calloc(
            files->len ? files->len : 1, sizeof(*sig_paths));
        if (!sig_paths) {
            bundle_files_free(&actual);
            snprintf(err, errcap, "out of memory");
            goto fail;
        }
        for (size_t i = 0; i < files->len; i++)
            sig_paths[i] = files->keys[i];
        qsort(sig_paths, files->len, sizeof(*sig_paths), cmp_str_ptrs);
        int files_match = (actual.n == files->len);
        const char *mismatch = NULL;
        if (files_match) {
            for (size_t i = 0; i < actual.n; i++) {
                const char *fh =
                    json_str(json_obj_get(files, sig_paths[i]));
                if (strcmp(actual.v[i].path, sig_paths[i]) != 0 ||
                    strcmp(actual.v[i].hash, fh) != 0) {
                    files_match = 0;
                    mismatch = sig_paths[i];
                    break;
                }
            }
        }
        if (!files_match) {
            if (mismatch)
                snprintf(err, errcap,
                         "manifest: signature file list does not match "
                         "bundle contents (%s)",
                         mismatch);
            else
                snprintf(err, errcap,
                         "manifest: signature file list does not match "
                         "bundle contents (%zu signed, %zu present)",
                         files->len, actual.n);
            free(sig_paths);
            bundle_files_free(&actual);
            goto fail;
        }
        /* Signed input: "sevyn-bundle-v2\n" + canonical manifest
         * (without signature) + "\n" + "<path>\n<sha256hex>\n" per
         * file, paths sorted. The canonical manifest covers every
         * manifest field — permissions, system, kind/slot,
         * native/binary, bundleHash, and any future field. */
        char *canon = json_canonical_excluding(obj, "signature");
        if (!canon) {
            free(sig_paths);
            bundle_files_free(&actual);
            snprintf(err, errcap, "manifest: cannot canonicalize");
            goto fail;
        }
        size_t input_len = strlen("sevyn-bundle-v2\n") + strlen(canon) + 1;
        for (size_t i = 0; i < actual.n; i++)
            input_len += strlen(actual.v[i].path) + 1 + 64 + 1;
        char *input = (char *)malloc(input_len + 1);
        if (!input) {
            free(canon);
            free(sig_paths);
            bundle_files_free(&actual);
            snprintf(err, errcap, "out of memory");
            goto fail;
        }
        char *w = input;
        w += sprintf(w, "sevyn-bundle-v2\n%s\n", canon);
        for (size_t i = 0; i < actual.n; i++)
            w += sprintf(w, "%s\n%s\n", actual.v[i].path,
                         actual.v[i].hash);
        free(canon);
        free(sig_paths);
        bundle_files_free(&actual);
        int sig_valid = ed25519_verify(m->sig_pubkey, m->sig_value,
                                       (const unsigned char *)input,
                                       (size_t)(w - input));
        free(input);
        if (!sig_valid) {
            snprintf(err, errcap,
                     "manifest: signature verification failed");
            goto fail;
        }
        *sig_ok = 1;
    }
    if (!m->id || !m->name || !m->version || !m->entry || !m->color ||
        !m->glyph || !m->bundle_hash) {
        snprintf(err, errcap, "out of memory");
        goto fail;
    }
    return 0;

fail:
    manifest_free(m);
    return -1;
}

/* Is this public key trusted? The trusted-keys dir holds one file per
 * key: <keyId>.pub, 32 raw bytes. */
static int key_trusted(const char *key_id, const unsigned char *pubkey)
{
    char *path = path_join(g_trusted_dir, "");
    if (!path)
        return 0;
    /* path_join(dir, "") gives dir + "/"; append keyId + ".pub". */
    size_t n = strlen(path) + strlen(key_id) + 5;
    char *full = (char *)malloc(n + 1);
    if (!full) {
        free(path);
        return 0;
    }
    snprintf(full, n + 1, "%s%s.pub", path, key_id);
    free(path);
    size_t len = 0;
    char *data = read_file(full, &len);
    free(full);
    if (!data)
        return 0;
    int ok = (len == 32 && memcmp(data, pubkey, 32) == 0);
    free(data);
    return ok;
}

/* --- registry --- */

struct reg_entry {
    char *id;
    char *name;
    char *version;
    long build; /* 0 when absent (old registry) */
    char *path;
    char *color; /* "#rrggbb" tile colour (default #6b7280) */
    char *glyph; /* 1-4 byte tile letter (default "?") */
    int native_; /* appd execs `binary` instead of the RN host */
    char *binary; /* stock binary path; NULL when not native */
    int system;
    int protected_;
    int single_instance; /* default true when the field is absent */
    char **permissions;
    size_t npermissions;
    char *sig_key_id; /* NULL when unsigned */
    char *kind;
    char *slot;
    char *icon_light; /* bundle-relative, NULL when absent */
    char *icon_dark;
};

struct registry {
    struct reg_entry *entries;
    size_t n, cap;
    /* Entries present in the file but malformed (not an object, or
     * missing id/name/version/path). Load keeps the good ones so
     * LIST still works, but registry_save refuses while skipped > 0:
     * saving would silently truncate the malformed entries away —
     * the same loss class as the read-error wipe. */
    size_t skipped;
};

static void registry_free(struct registry *r)
{
    for (size_t i = 0; i < r->n; i++) {
        struct reg_entry *e = &r->entries[i];
        free(e->id);
        free(e->name);
        free(e->version);
        free(e->path);
        free(e->color);
        free(e->glyph);
        free(e->binary);
        for (size_t j = 0; j < e->npermissions; j++)
            free(e->permissions[j]);
        free(e->permissions);
        free(e->sig_key_id);
        free(e->kind);
        free(e->slot);
        free(e->icon_light);
        free(e->icon_dark);
    }
    free(r->entries);
    memset(r, 0, sizeof(*r));
}

static struct reg_entry *registry_find(struct registry *r, const char *id)
{
    for (size_t i = 0; i < r->n; i++)
        if (strcmp(r->entries[i].id, id) == 0)
            return &r->entries[i];
    return NULL;
}

/* Key continuity: a signed installed app may only be replaced by a
 * bundle signed with the same key, so nobody can take over a signed
 * app's id (and its data/permissions) with a differently-signed or
 * unsigned bundle. The one exception is a valid trusted signature:
 * official takeover, and image-key rotation for stock apps (each
 * image build signs with a fresh key). An unsigned installed app may
 * be replaced by anything the other rules allow; a signed
 * replacement then binds the id to its key. Returns 1 when the
 * replacement may proceed. */
static int key_continuity_ok(const struct reg_entry *existing,
                             const struct manifest *m, int trusted)
{
    if (!existing || !existing->sig_key_id)
        return 1;
    if (trusted)
        return 1;
    if (!m->has_signature)
        return 0;
    return strcmp(existing->sig_key_id, m->sig_key_id) == 0;
}

static int registry_remove(struct registry *r, const char *id)
{
    for (size_t i = 0; i < r->n; i++) {
        if (strcmp(r->entries[i].id, id) == 0) {
            struct reg_entry *e = &r->entries[i];
            free(e->id);
            free(e->name);
            free(e->version);
            free(e->path);
            free(e->color);
            free(e->glyph);
            free(e->binary);
            for (size_t j = 0; j < e->npermissions; j++)
                free(e->permissions[j]);
            free(e->permissions);
            free(e->sig_key_id);
            free(e->kind);
            free(e->slot);
            free(e->icon_light);
            free(e->icon_dark);
            memmove(&r->entries[i], &r->entries[i + 1],
                    (r->n - i - 1) * sizeof(*e));
            r->n--;
            return 0;
        }
    }
    return -1;
}

static char *registry_path(void)
{
    return path_join(g_apps_dir, REGISTRY_NAME);
}

static int registry_load(struct registry *r, char *err, size_t errcap)
{
    memset(r, 0, sizeof(*r));
    char *path = registry_path();
    if (!path) {
        snprintf(err, errcap, "out of memory");
        return -1;
    }
    size_t len = 0;
    int rerr = 0;
    char *data = read_file_ex(path, &len, &rerr);
    free(path);
    if (!data && rerr == ENOENT) {
        /* Missing registry: heal from the backup if one exists
         * (a deleted/lost registry.json must not seed empty over
         * a device full of installed apps). Only a missing backup
         * too means a genuinely fresh, empty registry. */
        char *bak = path_join(g_apps_dir, REGISTRY_BAK_NAME);
        if (bak) {
            int berr = 0;
            data = read_file_ex(bak, &len, &berr);
            free(bak);
            if (data)
                log_line("LOADER registry.json missing, healed from "
                         "%s", REGISTRY_BAK_NAME);
            else if (berr != ENOENT) {
                snprintf(err, errcap,
                         "registry: cannot read backup: %s",
                         strerror(berr));
                return -1;
            }
        }
        if (!data)
            return 0; /* fresh install: empty registry */
    } else if (!data) {
        /* Unreadable is NOT empty. The old code returned success
         * with 0 entries for ANY read failure, and the next
         * install saved that shrunken registry over the real one
         * (GF65: 6 apps left, permanent across builds). Fail
         * closed: every caller aborts its mutation on -1. */
        snprintf(err, errcap,
                 "registry: cannot read: %s (refusing to treat as "
                 "empty)", strerror(rerr));
        return -1;
    }
    char jerr[256];
    jval_t *root = json_parse(data, jerr, sizeof(jerr));
    free(data);
    if (!root) {
        snprintf(err, errcap, "registry: parse error: %s", jerr);
        return -1;
    }
    const jval_t *apps = json_obj_get(root, "apps");
    if (!apps || apps->type != J_ARR) {
        json_free(root);
        snprintf(err, errcap, "registry: missing 'apps' array");
        return -1;
    }
    size_t n = json_arr_len(apps);
    for (size_t i = 0; i < n; i++) {
        const jval_t *o = json_arr_get(apps, i);
        if (!o || o->type != J_OBJ) {
            r->skipped++;
            continue;
        }
        const char *id = json_str(json_obj_get(o, "id"));
        const char *name = json_str(json_obj_get(o, "name"));
        const char *version = json_str(json_obj_get(o, "version"));
        const char *appath = json_str(json_obj_get(o, "path"));
        if (!id || !name || !version || !appath) {
            r->skipped++;
            continue;
        }
        if (r->n == r->cap) {
            size_t ncap = r->cap ? r->cap * 2 : 8;
            struct reg_entry *nb = (struct reg_entry *)realloc(
                r->entries, ncap * sizeof(*nb));
            if (!nb) {
                json_free(root);
                snprintf(err, errcap, "out of memory");
                return -1;
            }
            r->entries = nb;
            r->cap = ncap;
        }
        struct reg_entry *e = &r->entries[r->n++];
        memset(e, 0, sizeof(*e));
        e->id = strdup(id);
        e->name = strdup(name);
        e->version = strdup(version);
        {
            const jval_t *bv = json_obj_get(o, "build");
            e->build = (bv && bv->type == J_NUM && bv->number >= 0)
                           ? (long)bv->number : 0;
        }
        e->path = strdup(appath);
        const char *color = json_str(json_obj_get(o, "color"));
        e->color = strdup(color ? color : "#6b7280");
        const char *glyph = json_str(json_obj_get(o, "glyph"));
        e->glyph = strdup(glyph ? glyph : "?");
        e->native_ = json_bool(json_obj_get(o, "native"), 0);
        const char *binary = json_str(json_obj_get(o, "binary"));
        e->binary = binary ? strdup(binary) : NULL;
        e->system = json_bool(json_obj_get(o, "system"), 0);
        e->protected_ = json_bool(json_obj_get(o, "protected"), 0);
        e->single_instance = json_bool(json_obj_get(o, "singleInstance"), 1);
        const jval_t *perms = json_obj_get(o, "permissions");
        if (perms && perms->type == J_ARR) {
            size_t pn = json_arr_len(perms);
            e->permissions = (char **)calloc(pn ? pn : 1, sizeof(char *));
            for (size_t j = 0; j < pn; j++) {
                const char *p = json_str(json_arr_get(perms, j));
                if (p)
                    e->permissions[e->npermissions++] = strdup(p);
            }
        }
        const char *kind = json_str(json_obj_get(o, "kind"));
        e->kind = strdup(kind ? kind : "app");
        const char *slot = json_str(json_obj_get(o, "slot"));
        e->slot = slot ? strdup(slot) : NULL;
        const char *il = json_str(json_obj_get(o, "iconLight"));
        if (il && valid_bundle_relpath(il)) e->icon_light = strdup(il);
        const char *idk = json_str(json_obj_get(o, "iconDark"));
        if (idk && valid_bundle_relpath(idk)) e->icon_dark = strdup(idk);
        const char *kid = json_str(json_obj_get(o, "signatureKeyId"));
        if (kid)
            e->sig_key_id = strdup(kid);
    }
    json_free(root);
    if (r->skipped)
        log_line("LOADER registry: %zu malformed entries skipped "
                 "(save will refuse until repaired)", r->skipped);
    return 0;
}

static int registry_save(struct registry *r, char *err, size_t errcap)
{
    if (r->skipped) {
        snprintf(err, errcap,
                 "registry: refusing to save over %zu malformed "
                 "entries (would truncate them)", r->skipped);
        return -1;
    }
    /* Build the JSON by hand; all values go through json_escape. */
    size_t cap = 4096, len = 0;
    char *buf = (char *)malloc(cap);
    if (!buf) {
        snprintf(err, errcap, "out of memory");
        return -1;
    }
    buf[0] = '\0';
#define REG_APPEND(fmt, ...)                                                  \
    do {                                                                      \
        int need = snprintf(NULL, 0, fmt, ##__VA_ARGS__);                    \
        if (need < 0) {                                                     \
            free(buf);                                                      \
            snprintf(err, errcap, "out of memory");                         \
            return -1;                                                      \
        }                                                                   \
        while (len + (size_t)need + 1 > cap) {                              \
            cap *= 2;                                                       \
            char *nb = (char *)realloc(buf, cap);                           \
            if (!nb) {                                                      \
                free(buf);                                                  \
                snprintf(err, errcap, "out of memory");                     \
                return -1;                                                  \
            }                                                               \
            buf = nb;                                                       \
        }                                                                   \
        len += (size_t)snprintf(buf + len, cap - len, fmt, ##__VA_ARGS__);  \
    } while (0)
    REG_APPEND("{\"version\":1,\"apps\":[");
    for (size_t i = 0; i < r->n; i++) {
        struct reg_entry *e = &r->entries[i];
        char *eid = json_escape(e->id);
        char *ename = json_escape(e->name);
        char *ever = json_escape(e->version);
        char *epath = json_escape(e->path);
        char *ecolor = json_escape(e->color);
        char *eglyph = json_escape(e->glyph);
        char *ebin = e->binary ? json_escape(e->binary) : NULL;
        if (!eid || !ename || !ever || !epath || !ecolor || !eglyph ||
            (e->binary && !ebin)) {
            free(eid);
            free(ename);
            free(ever);
            free(epath);
            free(ecolor);
            free(eglyph);
            free(ebin);
            free(buf);
            snprintf(err, errcap, "out of memory");
            return -1;
        }
        REG_APPEND("%s{\"id\":\"%s\",\"name\":\"%s\",\"version\":\"%s\","
                   "\"build\":%ld,"
                   "\"path\":\"%s\",\"color\":\"%s\",\"glyph\":\"%s\","
                   "\"native\":%s,",
                   i ? "," : "", eid, ename, ever, e->build, epath, ecolor,
                   eglyph, e->native_ ? "true" : "false");
        if (ebin)
            REG_APPEND("\"binary\":\"%s\",", ebin);
        else
            REG_APPEND("\"binary\":null,");
        REG_APPEND("\"system\":%s,\"protected\":%s,"
                   "\"singleInstance\":%s,"
                   "\"permissions\":[",
                   e->system ? "true" : "false",
                   e->protected_ ? "true" : "false",
                   e->single_instance ? "true" : "false");
        free(eid);
        free(ename);
        free(ever);
        free(epath);
        free(ecolor);
        free(eglyph);
        free(ebin);
        for (size_t j = 0; j < e->npermissions; j++) {
            char *ep = json_escape(e->permissions[j]);
            if (!ep) {
                free(buf);
                snprintf(err, errcap, "out of memory");
                return -1;
            }
            REG_APPEND("%s\"%s\"", j ? "," : "", ep);
            free(ep);
        }
        {
            char *ekind = json_escape(e->kind ? e->kind : "app");
            char *eslot = e->slot ? json_escape(e->slot) : NULL;
            if (!ekind || (e->slot && !eslot)) { free(ekind); free(eslot); free(buf); snprintf(err, errcap, "out of memory"); return -1; }
            if (eslot) REG_APPEND("],\"kind\":\"%s\",\"slot\":\"%s\"", ekind, eslot);
            else REG_APPEND("],\"kind\":\"%s\",\"slot\":null", ekind);
            free(ekind); free(eslot);
        }
        {
            char *eil = e->icon_light ? json_escape(e->icon_light) : NULL;
            char *eidk = e->icon_dark ? json_escape(e->icon_dark) : NULL;
            if ((e->icon_light && !eil) || (e->icon_dark && !eidk)) {
                free(eil); free(eidk); free(buf);
                snprintf(err, errcap, "out of memory");
                return -1;
            }
            if (eil) REG_APPEND(",\"iconLight\":\"%s\"", eil);
            else REG_APPEND(",\"iconLight\":null");
            if (eidk) REG_APPEND(",\"iconDark\":\"%s\"", eidk);
            else REG_APPEND(",\"iconDark\":null");
            free(eil); free(eidk);
        }
        if (e->sig_key_id) {
            char *ek = json_escape(e->sig_key_id);
            if (!ek) {
                free(buf);
                snprintf(err, errcap, "out of memory");
                return -1;
            }
            REG_APPEND(",\"signatureKeyId\":\"%s\"}", ek);
            free(ek);
        } else {
            REG_APPEND(",\"signatureKeyId\":null}");
        }
    }
    REG_APPEND("]}\n");
#undef REG_APPEND
    char *path = registry_path();
    if (!path) {
        free(buf);
        snprintf(err, errcap, "out of memory");
        return -1;
    }
    /* Shrink guard + backup, against the bytes actually on disk.
     * No legitimate save shrinks the registry by more than one
     * entry (a single uninstall); install/refresh only grow or
     * replace. A bigger shrink means the load that produced this
     * state lost entries (the GF65 wipe) — refuse, preserving the
     * on-disk registry. SEVYN_REGISTRY_ALLOW_SHRINK=1 is the
     * deliberate-repair escape hatch. Before any replace, the
     * previous bytes go to registry.json.bak so a lost/corrupt
     * registry.json heals on next load. */
    {
        size_t old_len = 0;
        int oerr = 0;
        char *old = read_file_ex(path, &old_len, &oerr);
        if (!old && oerr != ENOENT) {
            snprintf(err, errcap,
                     "registry: cannot read current registry: %s "
                     "(refusing to overwrite)", strerror(oerr));
            free(buf);
            free(path);
            return -1;
        }
        if (old) {
            char jerr[256];
            jval_t *root = json_parse(old, jerr, sizeof(jerr));
            const jval_t *apps =
                root ? json_obj_get(root, "apps") : NULL;
            if (!apps || apps->type != J_ARR) {
                snprintf(err, errcap,
                         "registry: current registry unparseable "
                         "(refusing to overwrite; repair or remove "
                         "it deliberately)");
                if (root)
                    json_free(root);
                free(old);
                free(buf);
                free(path);
                return -1;
            }
            size_t disk_n = json_arr_len(apps);
            json_free(root);
            const char *allow = getenv("SEVYN_REGISTRY_ALLOW_SHRINK");
            if (disk_n > r->n + 1 &&
                !(allow && strcmp(allow, "1") == 0)) {
                snprintf(err, errcap,
                         "registry: refusing shrink %zu -> %zu "
                         "entries (load lost entries?)",
                         disk_n, r->n);
                free(old);
                free(buf);
                free(path);
                return -1;
            }
            char *bak = path_join(g_apps_dir, REGISTRY_BAK_NAME);
            if (!bak ||
                write_file_atomic(bak, old, old_len) != 0) {
                snprintf(err, errcap,
                         "registry: cannot write backup: %s",
                         strerror(errno));
                free(bak);
                free(old);
                free(buf);
                free(path);
                return -1;
            }
            free(bak);
            free(old);
        }
    }
    int rc = write_file_atomic(path, buf, len);
    free(buf);
    free(path);
    if (rc != 0) {
        snprintf(err, errcap, "registry: cannot write: %s",
                 strerror(errno));
        return -1;
    }
    return 0;
}

/* --- removed-stock tombstones (registry self-heal) ---
 *
 * refresh-pristine reinstalls pristine stock apps that are missing
 * from the registry (a registry that lost entries — GF65 carried
 * only 6 apps and never recovered, because refresh skipped
 * not-installed apps). The one missing app it must NOT resurrect is
 * one the user deliberately uninstalled, so uninstalling an app
 * that has a pristine bundle records a tombstone here, and
 * installing/reinstalling that id clears it.
 *
 * File: <apps dir>/removed-stock.json,
 * {"version":1,"removed":["<id>",...]}. A missing file is an empty
 * list. A corrupt file is an ERROR, never an empty list: treating
 * it as empty would resurrect every stock app the user deleted, so
 * callers fail closed (uninstall aborts before removing anything,
 * refresh skips the missing-app heal but still refreshes/heals
 * installed entries, which never consult the tombstone). */
struct removed_stock {
    char **ids;
    size_t n, cap;
};

static void removed_stock_free(struct removed_stock *rs)
{
    for (size_t i = 0; i < rs->n; i++)
        free(rs->ids[i]);
    free(rs->ids);
    memset(rs, 0, sizeof(*rs));
}

static int removed_stock_contains(const struct removed_stock *rs,
                                  const char *id)
{
    for (size_t i = 0; i < rs->n; i++)
        if (strcmp(rs->ids[i], id) == 0)
            return 1;
    return 0;
}

static int removed_stock_append(struct removed_stock *rs, const char *id)
{
    if (rs->n == rs->cap) {
        size_t ncap = rs->cap ? rs->cap * 2 : 8;
        char **nb = (char **)realloc(rs->ids, ncap * sizeof(*nb));
        if (!nb)
            return -1;
        rs->ids = nb;
        rs->cap = ncap;
    }
    rs->ids[rs->n] = strdup(id);
    if (!rs->ids[rs->n])
        return -1;
    rs->n++;
    return 0;
}

static char *removed_stock_path(void)
{
    return path_join(g_apps_dir, REMOVED_STOCK_NAME);
}

static int removed_stock_load(struct removed_stock *rs, char *err,
                              size_t errcap)
{
    memset(rs, 0, sizeof(*rs));
    char *path = removed_stock_path();
    if (!path) {
        snprintf(err, errcap, "out of memory");
        return -1;
    }
    size_t len = 0;
    char *data = read_file(path, &len);
    if (!data) {
        /* Missing tombstone file = nothing removed; a file that
         * exists but cannot be read is an error (fail closed). */
        int exists = file_exists(path);
        free(path);
        if (!exists)
            return 0;
        snprintf(err, errcap, "%s: cannot read", REMOVED_STOCK_NAME);
        return -1;
    }
    free(path);
    char jerr[256];
    jval_t *root = json_parse(data, jerr, sizeof(jerr));
    free(data);
    if (!root) {
        snprintf(err, errcap, "%s: parse error: %s", REMOVED_STOCK_NAME,
                 jerr);
        return -1;
    }
    const jval_t *removed = json_obj_get(root, "removed");
    if (!removed || removed->type != J_ARR) {
        json_free(root);
        snprintf(err, errcap, "%s: missing 'removed' array",
                 REMOVED_STOCK_NAME);
        return -1;
    }
    size_t n = json_arr_len(removed);
    for (size_t i = 0; i < n; i++) {
        const char *id = json_str(json_arr_get(removed, i));
        /* Entries that are not valid ids can never match a pristine
         * manifest id (those are validated), so skip them rather
         * than failing the whole list over one bad entry. */
        if (!id || !valid_id(id) || removed_stock_contains(rs, id))
            continue;
        if (removed_stock_append(rs, id) != 0) {
            json_free(root);
            removed_stock_free(rs);
            snprintf(err, errcap, "out of memory");
            return -1;
        }
    }
    json_free(root);
    return 0;
}

static int removed_stock_save(struct removed_stock *rs, char *err,
                              size_t errcap)
{
    size_t cap = 256, len = 0;
    char *buf = (char *)malloc(cap);
    if (!buf) {
        snprintf(err, errcap, "out of memory");
        return -1;
    }
    buf[0] = '\0';
#define RS_APPEND(fmt, ...)                                                   \
    do {                                                                      \
        int need = snprintf(NULL, 0, fmt, ##__VA_ARGS__);                    \
        if (need < 0) {                                                     \
            free(buf);                                                      \
            snprintf(err, errcap, "out of memory");                         \
            return -1;                                                      \
        }                                                                   \
        while (len + (size_t)need + 1 > cap) {                              \
            cap *= 2;                                                       \
            char *nb = (char *)realloc(buf, cap);                           \
            if (!nb) {                                                      \
                free(buf);                                                  \
                snprintf(err, errcap, "out of memory");                     \
                return -1;                                                  \
            }                                                               \
            buf = nb;                                                       \
        }                                                                   \
        len += (size_t)snprintf(buf + len, cap - len, fmt, ##__VA_ARGS__);  \
    } while (0)
    RS_APPEND("{\"version\":1,\"removed\":[");
    for (size_t i = 0; i < rs->n; i++) {
        char *eid = json_escape(rs->ids[i]);
        if (!eid) {
            free(buf);
            snprintf(err, errcap, "out of memory");
            return -1;
        }
        RS_APPEND("%s\"%s\"", i ? "," : "", eid);
        free(eid);
    }
    RS_APPEND("]}\n");
#undef RS_APPEND
    char *path = removed_stock_path();
    if (!path) {
        free(buf);
        snprintf(err, errcap, "out of memory");
        return -1;
    }
    int rc = write_file_atomic(path, buf, len);
    free(buf);
    free(path);
    if (rc != 0) {
        snprintf(err, errcap, "%s: cannot write: %s", REMOVED_STOCK_NAME,
                 strerror(errno));
        return -1;
    }
    return 0;
}

/* Record that the user deliberately uninstalled stock app `id`.
 * No-op when already tombstoned. */
static int removed_stock_add(const char *id, char *err, size_t errcap)
{
    struct removed_stock rs;
    if (removed_stock_load(&rs, err, errcap) != 0)
        return -1;
    int rc = 0;
    if (!removed_stock_contains(&rs, id)) {
        if (removed_stock_append(&rs, id) != 0) {
            snprintf(err, errcap, "out of memory");
            rc = -1;
        } else if (removed_stock_save(&rs, err, errcap) != 0) {
            rc = -1;
        }
    }
    removed_stock_free(&rs);
    return rc;
}

/* Drop `id`'s tombstone (it was installed/reinstalled). No-op —
 * and no file written — when there is no tombstone for it. */
static int removed_stock_clear(const char *id, char *err, size_t errcap)
{
    struct removed_stock rs;
    if (removed_stock_load(&rs, err, errcap) != 0)
        return -1;
    int rc = 0;
    if (removed_stock_contains(&rs, id)) {
        struct removed_stock kept;
        memset(&kept, 0, sizeof(kept));
        for (size_t i = 0; i < rs.n && rc == 0; i++) {
            if (strcmp(rs.ids[i], id) != 0 &&
                removed_stock_append(&kept, rs.ids[i]) != 0) {
                snprintf(err, errcap, "out of memory");
                rc = -1;
            }
        }
        if (rc == 0)
            rc = removed_stock_save(&kept, err, errcap);
        removed_stock_free(&kept);
    }
    removed_stock_free(&rs);
    return rc;
}

/* Pristine bundles are named <id>.sevyn (make-bundles.py; the same
 * convention cmd_reinstall relies on). */
static int pristine_bundle_exists(const char *id)
{
    char *dir = path_join(g_pristine_dir, "");
    if (!dir)
        return 0;
    size_t n = strlen(dir) + strlen(id) + 8;
    char *full = (char *)malloc(n + 1);
    if (!full) {
        free(dir);
        return 0;
    }
    snprintf(full, n + 1, "%s%s.sevyn", dir, id);
    free(dir);
    int exists = file_exists(full);
    free(full);
    return exists;
}

/* --- running check (pid file written by appd) --- */

/* True when a pid file names a live process: the first instance's
 * <id>.pid, or a later instance's <id>-<pid>.pid (multi-instance
 * apps). A stale file (dead pid) does not count. */
static int pid_file_live(const char *full)
{
    size_t len = 0;
    char *data = read_file(full, &len);
    if (!data)
        return 0;
    long pid = strtol(data, NULL, 10);
    free(data);
    if (pid <= 0)
        return 0;
    if (kill((pid_t)pid, 0) == 0)
        return 1;
    return errno != ESRCH && errno != EPERM ? 1 : 0;
}

static int app_running(const char *id)
{
    char *path = path_join(g_run_dir, "");
    if (!path)
        return 0;
    size_t n = strlen(path) + strlen(id) + 5;
    char *full = (char *)malloc(n + 1);
    if (!full) {
        free(path);
        return 0;
    }
    snprintf(full, n + 1, "%s%s.pid", path, id);
    int live = pid_file_live(full);
    free(full);
    if (live) {
        free(path);
        return 1;
    }
    /* Multi-instance: scan for <id>-<pid>.pid files. */
    DIR *d = opendir(path);
    if (!d) {
        free(path);
        return 0;
    }
    size_t idlen = strlen(id);
    struct dirent *de;
    while ((de = readdir(d)) != NULL && !live) {
        const char *name = de->d_name;
        if (strncmp(name, id, idlen) != 0 || name[idlen] != '-')
            continue;
        size_t l = strlen(name);
        if (l < idlen + 6 || strcmp(name + l - 4, ".pid") != 0)
            continue;
        int digits = 1;
        for (size_t i = idlen + 1; i < l - 4; i++)
            if (!isdigit((unsigned char)name[i]))
                digits = 0;
        if (!digits)
            continue;
        char *pf = path_join(path, name);
        if (pf) {
            live = pid_file_live(pf);
            free(pf);
        }
    }
    closedir(d);
    free(path);
    return live;
}

/* --- unzip --- */

/* Extract a .sevyn zip into dest (must exist). Forks busybox unzip,
 * falling back to unzip on PATH. Returns 0 on success. */
static int unzip_bundle(const char *bundle, const char *dest)
{
    pid_t pid = fork();
    if (pid < 0)
        return -1;
    if (pid == 0) {
        /* Child: silence stdout, keep stderr for diagnostics. */
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDOUT_FILENO);
            if (devnull > 2)
                close(devnull);
        }
        execl("/bin/busybox", "busybox", "unzip", "-o", "-q", bundle, "-d",
              dest, (char *)NULL);
        execlp("unzip", "unzip", "-o", "-q", bundle, "-d", dest,
               (char *)NULL);
        _exit(127);
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR)
            return -1;
    }
    return (WIFEXITED(status) && WEXITSTATUS(status) == 0) ? 0 : -1;
}

/* --- install --- */

/* Install the bundle at bundle_path. Returns 0 on success, 2 on
 * failure, 3 on policy refusal. */
static int cmd_install(const char *bundle_path)
{
    char err[512];
    if (!file_exists(bundle_path)) {
        log_line("LOADER install failed: bundle not found: %s", bundle_path);
        return 2;
    }
    if (file_exists(volatile_marker()) &&
        !getenv("SEVYN_ALLOW_VOLATILE_INSTALL")) {
        log_line("LOADER install refused: apps dir is volatile (data disk "
                 "not mounted) - installed apps would not survive a reboot");
        return 3;
    }
    if (mkdir_p(g_apps_dir) != 0) {
        log_line("LOADER install failed: cannot create %s: %s", g_apps_dir,
                 strerror(errno));
        return 2;
    }
    /* Extract to a temp dir inside the apps dir (same filesystem, so
     * the final rename is atomic). */
    char tmp_tmpl[PATH_MAX];
    if (snprintf(tmp_tmpl, sizeof(tmp_tmpl), "%s/.install-XXXXXX",
                 g_apps_dir) >= (int)sizeof(tmp_tmpl)) {
        log_line("LOADER install failed: path too long");
        return 2;
    }
    char *tmp_dir = mkdtemp(tmp_tmpl);
    if (!tmp_dir) {
        log_line("LOADER install failed: mkdtemp: %s", strerror(errno));
        return 2;
    }
    int rc = 2;
    struct manifest m;
    memset(&m, 0, sizeof(m));
    char *manifest_path = path_join(tmp_dir, "manifest.json");
    char *hbc_path = path_join(tmp_dir, "app.hbc");
    if (!manifest_path || !hbc_path) {
        log_line("LOADER install failed: out of memory");
        goto out;
    }
    if (unzip_bundle(bundle_path, tmp_dir) != 0) {
        log_line("LOADER install failed: cannot unzip %s", bundle_path);
        goto out;
    }
    if (normalize_bundle_modes(tmp_dir) != 0)
        log_line("LOADER install warning: could not normalize bundle "
                 "modes in %s: %s", tmp_dir, strerror(errno));
    {
        size_t mlen = 0;
        char *mdata = read_file(manifest_path, &mlen);
        if (!mdata) {
            log_line("LOADER install failed: bundle has no manifest.json");
            goto out;
        }
        char jerr[256];
        jval_t *root = json_parse(mdata, jerr, sizeof(jerr));
        free(mdata);
        if (!root) {
            log_line("LOADER install failed: manifest parse error: %s",
                     jerr);
            goto out;
        }
        int sig_ok = 0;
        if (parse_manifest(root, tmp_dir, &m, err, sizeof(err),
                           &sig_ok) != 0) {
            json_free(root);
            log_line("LOADER install failed: %s", err);
            goto out;
        }
        json_free(root);
        if (!file_exists(hbc_path)) {
            log_line("LOADER install failed: bundle has no app.hbc");
            goto out;
        }
        /* Verify the bytecode hash. */
        char hash[65];
        if (sha256_file_hex(hbc_path, hash) != 0) {
            log_line("LOADER install failed: cannot hash app.hbc");
            goto out;
        }
        if (strcmp(hash, m.bundle_hash) != 0) {
            log_line("LOADER install failed: bundleHash mismatch for %s "
                     "(manifest %s, actual %s)",
                     m.id, m.bundle_hash, hash);
            goto out;
        }
        /* Signature policy. */
        int trusted = (m.has_signature &&
                       key_trusted(m.sig_key_id, m.sig_pubkey));
        if (m.kind && strcmp(m.kind, "shell-component") == 0 && !m.has_signature) {
            log_line("LOADER install refused: %s is a shell-component and requires a valid signature (self-signed allowed)", m.id);
            rc = 3; goto out;
        }
        if (m.system && !trusted) {
            log_line("LOADER install refused: %s claims system but has "
                     "no valid trusted signature",
                     m.id);
            rc = 3;
            goto out;
        }
        /* Native apps (PR 2): native exec runs a stock binary outside
         * the RN sandbox, so only a bundle signed with a trusted key
         * may claim it — and the binary it names must exist and be
         * executable at install time. The bundle still carries
         * app.hbc (the RN fallback, hash-verified above). */
        if (m.native_) {
            if (!trusted) {
                log_line("LOADER install refused: %s claims native "
                         "without a valid trusted signature",
                         m.id);
                rc = 3;
                goto out;
            }
            if (access(m.binary, X_OK) != 0) {
                log_line("LOADER install failed: native binary missing "
                         "or not executable: %s",
                         m.binary);
                goto out;
            }
        }
        struct registry reg;
        if (registry_load(&reg, err, sizeof(err)) != 0) {
            log_line("LOADER install failed: %s", err);
            goto out;
        }
        struct reg_entry *existing = registry_find(&reg, m.id);
        if (existing && existing->system && !trusted) {
            log_line("LOADER install refused: replacing system app %s "
                     "requires a trusted signature",
                     m.id);
            registry_free(&reg);
            rc = 3;
            goto out;
        }
        if (!key_continuity_ok(existing, &m, trusted)) {
            log_line("LOADER install refused: key continuity: %s is "
                     "signed with key %s; a replacement must be signed "
                     "with the same key (or a trusted key)",
                     m.id, existing->sig_key_id);
            registry_free(&reg);
            rc = 3;
            goto out;
        }
        if (!m.system && m.has_signature && !trusted)
            log_line("LOADER note: %s is self-signed (key %s)", m.id,
                     m.sig_key_id);
        /* Move the extracted tree into place. If an app with this id
         * already exists, move it aside first, then restore on error. */
        char *dest = path_join(g_apps_dir, m.id);
        char *backup = NULL;
        if (!dest) {
            log_line("LOADER install failed: out of memory");
            registry_free(&reg);
            goto out;
        }
        if (file_exists(dest)) {
            char bak_tmpl[PATH_MAX];
            if (snprintf(bak_tmpl, sizeof(bak_tmpl),
                         "%s/.backup-XXXXXX", g_apps_dir) >=
                (int)sizeof(bak_tmpl)) {
                free(dest);
                registry_free(&reg);
                log_line("LOADER install failed: path too long");
                goto out;
            }
            backup = mkdtemp(bak_tmpl);
            if (!backup) {
                free(dest);
                registry_free(&reg);
                log_line("LOADER install failed: mkdtemp: %s",
                         strerror(errno));
                goto out;
            }
            /* mkdtemp created the dir; replace it with the old app dir. */
            rmdir(backup);
            if (rename(dest, backup) != 0) {
                log_line("LOADER install failed: cannot move aside %s: %s",
                         dest, strerror(errno));
                free(dest);
                registry_free(&reg);
                goto out;
            }
        }
        if (rename(tmp_dir, dest) != 0) {
            log_line("LOADER install failed: cannot install %s: %s", dest,
                     strerror(errno));
            if (backup)
                rename(backup, dest);
            free(dest);
            registry_free(&reg);
            goto out;
        }
        /* tmp_dir is now the app dir; do not delete it in cleanup. */
        tmp_dir[0] = '\0';
        /* mkdtemp made tmp_dir 0700; the installed app dir must be
         * traversable by unprivileged daemons (webd as sevyn-web
         * reads browser/app.hbc for PWA Add to Dock). */
        if (chmod(dest, 0755) != 0)
            log_line("LOADER install warning: chmod %s: %s", dest,
                     strerror(errno));
        if (backup)
            rm_rf(backup); /* backup is the stack bak_tmpl buffer: no free */
        /* Update the registry. */
        if (existing)
            registry_remove(&reg, m.id);
        if (reg.n == reg.cap) {
            size_t ncap = reg.cap ? reg.cap * 2 : 8;
            struct reg_entry *nb = (struct reg_entry *)realloc(
                reg.entries, ncap * sizeof(*nb));
            if (!nb) {
                registry_free(&reg);
                free(dest);
                log_line("LOADER install failed: out of memory");
                goto out;
            }
            reg.entries = nb;
            reg.cap = ncap;
        }
        struct reg_entry *e = &reg.entries[reg.n++];
        memset(e, 0, sizeof(*e));
        e->id = strdup(m.id);
        e->name = strdup(m.name);
        e->version = strdup(m.version);
        e->build = m.build;
        e->path = strdup(dest);
        e->color = strdup(m.color);
        e->glyph = strdup(m.glyph);
        e->system = m.system;
        /* protected is honoured only for trusted system apps. */
        e->protected_ = (m.protected_ && m.system && trusted) ? 1 : 0;
        e->native_ = m.native_;
        if (m.binary)
            e->binary = strdup(m.binary);
        e->single_instance = m.single_instance;
        e->npermissions = m.npermissions;
        e->permissions = (char **)calloc(m.npermissions ? m.npermissions : 1,
                                         sizeof(char *));
        for (size_t i = 0; i < m.npermissions; i++)
            e->permissions[i] = strdup(m.permissions[i]);
        e->kind = strdup(m.kind ? m.kind : "app");
        if (m.slot) e->slot = strdup(m.slot);
        {
            const char *il = m.icon_light ? m.icon_light : m.icon;
            const char *idk = m.icon_dark ? m.icon_dark : m.icon;
            if (il) e->icon_light = strdup(il);
            if (idk) e->icon_dark = strdup(idk);
        }
        if (m.has_signature)
            e->sig_key_id = strdup(m.sig_key_id);
        free(dest);
        if (registry_save(&reg, err, sizeof(err)) != 0) {
            registry_free(&reg);
            log_line("LOADER install failed: %s", err);
            goto out;
        }
        registry_free(&reg);
        /* Installing (or reinstalling from pristine, which lands
         * here) is the user wanting this stock app back: drop any
         * removed-stock tombstone so a later registry loss heals
         * instead of treating it as deliberately deleted. The app
         * is already installed and registered, so a failure here is
         * a warning, not a failed install; refresh-pristine also
         * clears tombstones for apps it finds installed. */
        if (removed_stock_clear(m.id, err, sizeof(err)) != 0)
            log_line("LOADER install warning: could not clear "
                     "removed-stock tombstone for %s: %s", m.id, err);
        log_line("LOADER installed %s %s", m.id, m.version);
        rc = 0;
    }
out:
    if (tmp_dir[0] != '\0')
        rm_rf(tmp_dir);
    free(manifest_path);
    free(hbc_path);
    manifest_free(&m);
    return rc;
}

static int cmd_uninstall(const char *id)
{
    char err[512];
    if (!valid_id(id)) {
        log_line("LOADER uninstall failed: invalid id '%s'", id);
        return 2;
    }
    struct registry reg;
    if (registry_load(&reg, err, sizeof(err)) != 0) {
        log_line("LOADER uninstall failed: %s", err);
        return 2;
    }
    struct reg_entry *e = registry_find(&reg, id);
    if (!e) {
        log_line("LOADER uninstall failed: %s is not installed", id);
        registry_free(&reg);
        return 2;
    }
    if (e->protected_) {
        log_line("LOADER uninstall refused: %s is protected", id);
        registry_free(&reg);
        return 3;
    }
    if (app_running(id)) {
        log_line("LOADER uninstall refused: %s is running", id);
        registry_free(&reg);
        return 3;
    }
    /* A stock app (one with a pristine bundle) the user uninstalls
     * must stay uninstalled: record the tombstone BEFORE removing
     * anything, so a failure here aborts the uninstall with the app
     * untouched instead of leaving a deletion refresh-pristine
     * would heal back. If the registry save below then fails, the
     * app is still installed and refresh ignores (and clears) the
     * tombstone for installed apps. Non-stock apps need no
     * tombstone — refresh only ever installs pristine bundles. */
    if (pristine_bundle_exists(id) &&
        removed_stock_add(id, err, sizeof(err)) != 0) {
        log_line("LOADER uninstall failed: cannot record removed "
                 "stock app %s: %s", id, err);
        registry_free(&reg);
        return 2;
    }
    char *dir = strdup(e->path);
    registry_remove(&reg, id);
    if (registry_save(&reg, err, sizeof(err)) != 0) {
        free(dir);
        registry_free(&reg);
        log_line("LOADER uninstall failed: %s", err);
        return 2;
    }
    registry_free(&reg);
    if (rm_rf(dir) != 0) {
        log_line("LOADER uninstall warning: could not remove %s: %s", dir,
                 strerror(errno));
    }
    free(dir);
    log_line("LOADER uninstalled %s", id);
    return 0;
}

static int cmd_reinstall(const char *id)
{
    char err[512];
    if (!valid_id(id)) {
        log_line("LOADER reinstall failed: invalid id '%s'", id);
        return 2;
    }
    /* The pristine bundle must exist; reinstall is the same verified
     * install path, so a damaged pristine bundle is refused like any
     * other bad bundle. */
    char *bundle = path_join(g_pristine_dir, "");
    if (!bundle) {
        log_line("LOADER reinstall failed: out of memory");
        return 2;
    }
    size_t n = strlen(bundle) + strlen(id) + 8;
    char *full = (char *)malloc(n + 1);
    if (!full) {
        free(bundle);
        log_line("LOADER reinstall failed: out of memory");
        return 2;
    }
    snprintf(full, n + 1, "%s%s.sevyn", bundle, id);
    free(bundle);
    if (!file_exists(full)) {
        log_line("LOADER reinstall failed: %s is not in pristine", id);
        free(full);
        return 2;
    }
    int rc = cmd_install(full);
    free(full);
    if (rc == 0) {
        /* cmd_install already logged "installed"; add the reinstall
         * marker the harness waits for. */
        log_line("LOADER reinstalled %s from pristine", id);
        (void)err;
    }
    return rc;
}


/* (version, build) compare: >0 when a is newer. Versions are
 * validated X.Y.Z on both sides (manifest + registry written by us). */
static int cmp_version_build(const char *av, long ab, const char *bv, long bb)
{
    for (int i = 0; i < 3; i++) {
        long x = strtol(av, (char **)&av, 10);
        long y = strtol(bv, (char **)&bv, 10);
        if (*av == '.') av++;
        if (*bv == '.') bv++;
        if (x != y) return x > y ? 1 : -1;
    }
    if (ab != bb) return ab > bb ? 1 : -1;
    return 0;
}

/* Peek a bundle's manifest (id/version/build/bundleHash/trusted)
 * without installing. Returns 0 on success; caller frees *id_out
 * and *hash_out. */
static int peek_bundle(const char *bundle, char **id_out, char *ver,
                       size_t vercap, long *build_out, char **hash_out,
                       int *trusted_out)
{
    char tmpl[PATH_MAX];
    if (snprintf(tmpl, sizeof(tmpl), "/tmp/.sevyn-peek-XXXXXX") >=
        (int)sizeof(tmpl))
        return -1;
    char *tmp = mkdtemp(tmpl);
    if (!tmp || unzip_bundle(bundle, tmp) != 0) {
        if (tmp) rm_rf(tmp);
        return -1;
    }
    char *mp = path_join(tmp, "manifest.json");
    size_t len = 0;
    char *data = mp ? read_file(mp, &len) : NULL;
    free(mp);
    if (!data) {
        rm_rf(tmp);
        return -1;
    }
    char jerr[128];
    jval_t *root = json_parse(data, jerr, sizeof(jerr));
    free(data);
    if (!root) {
        rm_rf(tmp);
        return -1;
    }
    char err[256];
    struct manifest m;
    int sig_ok = 0;
    /* Signature v2 verification walks the extracted tree, so tmp
     * stays alive until the manifest is parsed. */
    int rc = parse_manifest(root, tmp, &m, err, sizeof(err), &sig_ok);
    json_free(root);
    rm_rf(tmp);
    if (rc != 0)
        return -1;
    *id_out = strdup(m.id);
    snprintf(ver, vercap, "%s", m.version);
    *build_out = m.build;
    *hash_out = strdup(m.bundle_hash);
    *trusted_out = (m.has_signature &&
                    key_trusted(m.sig_key_id, m.sig_pubkey));
    manifest_free(&m);
    if (!*id_out || !*hash_out) {
        free(*id_out);
        free(*hash_out);
        *id_out = NULL;
        *hash_out = NULL;
        return -1;
    }
    return 0;
}

static int cmp_names(const void *a, const void *b)
{
    return strcmp(*(char *const *)a, *(char *const *)b);
}

/* bundleHash from an installed app's manifest, or NULL. */
static char *installed_bundle_hash(const char *app_path)
{
    char *mp = path_join(app_path, "manifest.json");
    size_t len = 0;
    char *data = mp ? read_file(mp, &len) : NULL;
    free(mp);
    if (!data)
        return NULL;
    char jerr[128];
    jval_t *root = json_parse(data, jerr, sizeof(jerr));
    free(data);
    if (!root)
        return NULL;
    const char *h = json_str(json_obj_get(root, "bundleHash"));
    char *out = h ? strdup(h) : NULL;
    json_free(root);
    return out;
}

/* Are the installed bundle CONTENTS damaged? The manifest alone
 * proves nothing about the files beside it: a truncated/corrupt
 * app.hbc (or a missing signed asset/font) with an intact
 * manifest and equal/newer stamps used to survive every
 * refresh-pristine, so the app launched black forever and no
 * stamp bump could heal it (GF65 black stock apps, Dec 28-29:
 * registry loss + appd wedge, previous build also black, /data
 * persistent). Verify what install verified: app.hbc against
 * manifest bundleHash, and every signature.files entry against
 * its sha256. Extra files are ignored (runtime caches must not
 * cause a reinstall loop); a missing/unreadable/mismatched
 * listed file, an unparseable manifest, or a missing bundleHash
 * is damage. Returns 1 damaged, 0 contents verified. */
static int installed_contents_damaged(const char *app_path)
{
    char *mp = path_join(app_path, "manifest.json");
    size_t len = 0;
    char *data = mp ? read_file(mp, &len) : NULL;
    free(mp);
    if (!data)
        return 1;
    char jerr[128];
    jval_t *root = json_parse(data, jerr, sizeof(jerr));
    free(data);
    if (!root)
        return 1;
    int damaged = 0;
    const char *bundle_hash = json_str(json_obj_get(root, "bundleHash"));
    char *hbc = path_join(app_path, "app.hbc");
    char hash[65];
    if (!bundle_hash || !hbc ||
        sha256_file_hex(hbc, hash) != 0 ||
        strcmp(hash, bundle_hash) != 0)
        damaged = 1;
    free(hbc);
    const jval_t *sig = json_obj_get(root, "signature");
    const jval_t *files = sig ? json_obj_get(sig, "files") : NULL;
    if (!damaged && files) {
        if (files->type != J_OBJ) {
            damaged = 1;
        } else {
            for (size_t i = 0; i < files->len && !damaged; i++) {
                const char *want = json_str(files->items[i]);
                if (!want || !valid_bundle_relpath(files->keys[i])) {
                    damaged = 1;
                    break;
                }
                char *full = path_join(app_path, files->keys[i]);
                if (!full || sha256_file_hex(full, hash) != 0 ||
                    strcmp(hash, want) != 0)
                    damaged = 1;
                free(full);
            }
        }
    }
    json_free(root);
    return damaged;
}

/* OS-update stock refresh + registry self-heal. For every pristine
 * bundle, through the normal verified install path:
 *   - INSTALLED and healthy: install when (version, build) is
 *     strictly newer than the installed entry. Same (version,
 *     build) with a different bundleHash also refreshes when the
 *     pristine bundle is trusted-signed: the image is the stock
 *     authority at equal stamps, and a same-stamp Store bundle
 *     built from older source must not shadow nightly stock fixes
 *     (GF65 Browser fixture, 2026-12-20). Never downgrades a
 *     healthy app (a Store-updated app newer than the image stays).
 *   - MISSING from the registry: install it (heal) — a registry
 *     that lost stock entries must recover on its own (GF65 sat at
 *     6 apps across builds because not-installed was skipped) —
 *     UNLESS removed-stock.json carries a tombstone for the id,
 *     meaning the user deliberately uninstalled it; that stays
 *     deleted. A corrupt tombstone file blocks the heal (fail
 *     closed) rather than resurrecting deleted apps.
 *   - INSTALLED but damaged (app dir/manifest.json missing, or
 *     installed contents failing their manifest hashes — see
 *     installed_contents_damaged): reinstall pristine regardless
 *     of the version compare — the
 *     installed copy cannot run, so pristine is the recovery path
 *     even when it is older than the registry stamp (the heal log
 *     line shows both stamps). Signature policy still applies via
 *     cmd_install, so an untrusted pristine bundle cannot replace
 *     a system entry.
 * Touches only the app bundle dir — user data lives under /data
 * and is preserved. This also breaks the Store bootstrap trap: an
 * OS update carrying a newer pristine Store refreshes the
 * installed Store even though the old Store could not update
 * itself. */
static int cmd_refresh_pristine(void)
{
    DIR *d = opendir(g_pristine_dir);
    if (!d) {
        log_line("LOADER refresh-pristine: no pristine dir %s",
                 g_pristine_dir);
        return 0;
    }
    char *names[256];
    size_t n = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL && n < 256) {
        size_t l = strlen(de->d_name);
        if (l > 6 && strcmp(de->d_name + l - 6, ".sevyn") == 0)
            names[n++] = strdup(de->d_name);
    }
    closedir(d);
    qsort(names, n, sizeof(char *), cmp_names);
    /* Tombstones decide missing-app heals only; installed entries
     * refresh/heal either way. Load once; on error, missing apps
     * are skipped as failures (fail closed, see removed_stock). */
    struct removed_stock removed;
    char rerr[256];
    int tombstones_ok =
        removed_stock_load(&removed, rerr, sizeof(rerr)) == 0;
    if (!tombstones_ok)
        log_line("LOADER refresh-pristine: %s (missing stock apps "
                 "will not be healed)", rerr);
    int refreshed = 0, healed = 0, failures = 0;
    for (size_t i = 0; i < n; i++) {
        char *bundle = path_join(g_pristine_dir, names[i]);
        char *id = NULL, *hash = NULL, ver[32];
        long build = 0;
        int trusted = 0;
        if (!bundle ||
            peek_bundle(bundle, &id, ver, sizeof(ver), &build, &hash,
                        &trusted) != 0) {
            log_line("LOADER refresh-pristine: cannot read %s", names[i]);
            failures++;
            free(bundle);
            free(names[i]);
            continue;
        }
        char err[256];
        struct registry reg;
        if (registry_load(&reg, err, sizeof(err)) != 0) {
            log_line("LOADER refresh-pristine: %s", err);
            free(id); free(hash); free(bundle); free(names[i]);
            registry_free(&reg);
            failures++;
            continue;
        }
        struct reg_entry *e = registry_find(&reg, id);
        int cmp = e ? cmp_version_build(ver, build, e->version,
                                        e->build) : -1;
        int newer = e && cmp > 0;
        if (e && cmp == 0 && trusted) {
            char *installed_hash = installed_bundle_hash(e->path);
            if (installed_hash && strcmp(installed_hash, hash) != 0)
                newer = 1;
            free(installed_hash);
        }
        /* Damaged entry: the registry claims the app but its dir
         * or manifest is gone, or its contents no longer match
         * the manifest hashes, so it cannot launch/paint. */
        int damaged = 0;
        if (e) {
            struct stat st;
            char *mp = path_join(e->path, "manifest.json");
            damaged = stat(e->path, &st) != 0 || !S_ISDIR(st.st_mode) ||
                      !mp || !file_exists(mp) ||
                      installed_contents_damaged(e->path);
            free(mp);
        }
        int installed = e != NULL;
        char oldver[32];
        long oldbuild = e ? e->build : 0;
        snprintf(oldver, sizeof(oldver), "%s", e ? e->version : "-");
        registry_free(&reg);
        if (!installed) {
            /* Self-heal a missing stock app, unless the user
             * deliberately uninstalled it (tombstone). */
            if (!tombstones_ok) {
                log_line("LOADER refresh-pristine: cannot heal "
                         "missing stock app %s (tombstones "
                         "unreadable)", id);
                failures++;
            } else if (removed_stock_contains(&removed, id)) {
                log_line("LOADER refresh-pristine: %s stays removed "
                         "(user uninstalled it)", id);
            } else if (cmd_install(bundle) == 0) {
                log_line("LOADER healed missing stock app %s %s/%ld "
                         "from pristine", id, ver, build);
                healed++;
            } else {
                log_line("LOADER refresh-pristine failed to heal "
                         "missing stock app %s", id);
                failures++;
            }
        } else {
            /* Installed wins over a stale tombstone (e.g. an
             * uninstall that recorded one then failed, or a clear
             * that failed at install): drop it so a later registry
             * loss heals. */
            if (tombstones_ok && removed_stock_contains(&removed, id)) {
                if (removed_stock_clear(id, err, sizeof(err)) != 0)
                    log_line("LOADER refresh-pristine warning: could "
                             "not clear removed-stock tombstone "
                             "for %s: %s", id, err);
                for (size_t k = 0; k < removed.n; k++) {
                    if (strcmp(removed.ids[k], id) == 0) {
                        free(removed.ids[k]);
                        memmove(&removed.ids[k], &removed.ids[k + 1],
                                (removed.n - k - 1) *
                                    sizeof(*removed.ids));
                        removed.n--;
                        break;
                    }
                }
            }
            if (damaged) {
                if (cmd_install(bundle) == 0) {
                    log_line("LOADER healed damaged stock app %s "
                             "%s/%ld -> %s/%ld from pristine (app "
                             "dir/manifest missing or contents "
                             "hash mismatch)", id, oldver,
                             oldbuild, ver, build);
                    healed++;
                } else {
                    log_line("LOADER refresh-pristine failed to heal "
                             "damaged stock app %s", id);
                    failures++;
                }
            } else if (newer) {
                if (cmd_install(bundle) == 0) {
                    log_line("LOADER refreshed %s %s/%ld -> %s/%ld "
                             "from pristine", id, oldver, oldbuild,
                             ver, build);
                    refreshed++;
                } else {
                    log_line("LOADER refresh-pristine failed %s", id);
                    failures++;
                }
            }
        }
        free(id);
        free(hash);
        free(bundle);
        free(names[i]);
    }
    removed_stock_free(&removed);
    log_line("LOADER refresh-pristine complete (%d refreshed, %d "
             "healed, %d failures)", refreshed, healed, failures);
    return failures ? 2 : 0;
}

static int cmd_list(void)
{
    char err[512];
    struct registry reg;
    if (registry_load(&reg, err, sizeof(err)) != 0) {
        log_line("LOADER list failed: %s", err);
        return 2;
    }
    for (size_t i = 0; i < reg.n; i++) {
        struct reg_entry *e = &reg.entries[i];
        printf("%s|%s|%s|%s|%s|system=%d|protected=%d|single=%d|perms=",
               e->id, e->name, e->version, e->color, e->glyph, e->system,
               e->protected_, e->single_instance);
        for (size_t j = 0; j < e->npermissions; j++)
            printf("%s%s", j ? "," : "", e->permissions[j]);
        printf("|build=%ld|key=%s", e->build,
               e->sig_key_id ? e->sig_key_id : "-");
        printf("|kind=%s|slot=%s", e->kind?e->kind:"app", e->slot?e->slot:"-");
        if (e->native_)
            printf("|native=%s", e->binary);
        {
            /* Bundle icons: registry fields, falling back to the
             * installed manifest so apps installed before the
             * registry carried icons still surface theirs. Paths
             * are resolved absolute under the app dir. */
            char *il = e->icon_light ? strdup(e->icon_light) : NULL;
            char *idk = e->icon_dark ? strdup(e->icon_dark) : NULL;
            if (!il || !idk) {
                char *mp = path_join(e->path, "manifest.json");
                size_t mlen = 0;
                char *mdata = mp ? read_file(mp, &mlen) : NULL;
                free(mp);
                if (mdata) {
                    char jerr[128];
                    jval_t *mroot = json_parse(mdata, jerr, sizeof(jerr));
                    if (mroot) {
                        const char *base = json_str(json_obj_get(mroot, "icon"));
                        if (base && base[0] == '/') base = NULL;
                        const char *ml = json_str(json_obj_get(mroot, "iconLight"));
                        const char *md = json_str(json_obj_get(mroot, "iconDark"));
                        if (!il) { const char *v2 = ml ? ml : base; if (v2 && valid_bundle_relpath(v2)) il = strdup(v2); }
                        if (!idk) { const char *v2 = md ? md : base; if (v2 && valid_bundle_relpath(v2)) idk = strdup(v2); }
                        json_free(mroot);
                    }
                    free(mdata);
                }
            }
            if (il) printf("|iconLight=%s/%s", e->path, il);
            if (idk) printf("|iconDark=%s/%s", e->path, idk);
            free(il); free(idk);
        }
        printf("\n");
    }
    registry_free(&reg);
    return 0;
}

/* Print a machine-readable failure to stdout: a single `error=<reason>`
 * line. Newlines in the reason are folded to spaces so the line stays
 * one line (the UI parses stdout as key=value lines). The log_line
 * calls at each failure site are kept — this is in addition to them. */
static void verify_error(const char *fmt, ...)
{
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    for (char *p = buf; *p; p++)
        if (*p == '\n' || *p == '\r')
            *p = ' ';
    printf("error=%s\n", buf);
    fflush(stdout);
}

/* Verify one bundle extracted into tmp_dir. Prints the machine-readable
 * summary to stdout on success, `error=<reason>` on failure. */
static int verify_bundle(const char *bundle_path, const char *tmp_dir)
{
    char err[512];
    if (unzip_bundle(bundle_path, tmp_dir) != 0) {
        log_line("LOADER verify failed: cannot unzip %s", bundle_path);
        verify_error("cannot unzip %s", bundle_path);
        return 2;
    }
    char *manifest_path = path_join(tmp_dir, "manifest.json");
    char *hbc_path = path_join(tmp_dir, "app.hbc");
    size_t mlen = 0;
    char *mdata = manifest_path ? read_file(manifest_path, &mlen) : NULL;
    if (!mdata) {
        log_line("LOADER verify failed: bundle has no manifest.json");
        verify_error("bundle has no manifest.json");
        free(manifest_path);
        free(hbc_path);
        return 2;
    }
    char jerr[256];
    jval_t *root = json_parse(mdata, jerr, sizeof(jerr));
    free(mdata);
    if (!root) {
        log_line("LOADER verify failed: manifest parse error: %s", jerr);
        verify_error("manifest parse error: %s", jerr);
        free(manifest_path);
        free(hbc_path);
        return 2;
    }
    struct manifest m;
    int sig_ok = 0;
    if (parse_manifest(root, tmp_dir, &m, err, sizeof(err), &sig_ok) != 0) {
        json_free(root);
        log_line("LOADER verify failed: %s", err);
        verify_error("%s", err);
        free(manifest_path);
        free(hbc_path);
        return 2;
    }
    json_free(root);
    if (!hbc_path || !file_exists(hbc_path)) {
        log_line("LOADER verify failed: bundle has no app.hbc");
        verify_error("bundle has no app.hbc");
        manifest_free(&m);
        free(manifest_path);
        free(hbc_path);
        return 2;
    }
    char hash[65];
    if (sha256_file_hex(hbc_path, hash) != 0 ||
        strcmp(hash, m.bundle_hash) != 0) {
        log_line("LOADER verify failed: bundleHash mismatch for %s", m.id);
        verify_error("bundleHash mismatch for %s", m.id);
        manifest_free(&m);
        free(manifest_path);
        free(hbc_path);
        return 2;
    }
    int trusted = (m.has_signature &&
                   key_trusted(m.sig_key_id, m.sig_pubkey));
    if (m.kind && strcmp(m.kind, "shell-component") == 0 &&
        !m.has_signature) {
        log_line("LOADER verify refused: %s is a shell-component and "
                 "requires a valid signature (self-signed allowed)",
                 m.id);
        verify_error("%s is a shell-component and requires a valid "
                     "signature (self-signed allowed)",
                     m.id);
        manifest_free(&m);
        free(manifest_path);
        free(hbc_path);
        return 3;
    }
    if (m.system && !trusted) {
        log_line("LOADER verify failed: %s claims system without a "
                 "trusted signature",
                 m.id);
        verify_error("%s claims system without a trusted signature", m.id);
        manifest_free(&m);
        free(manifest_path);
        free(hbc_path);
        return 3;
    }
    /* Native (PR 2): same rules as install — a trusted signature and
     * an existing, executable binary. */
    if (m.native_) {
        if (!trusted) {
            log_line("LOADER verify failed: %s claims native without a "
                     "valid trusted signature",
                     m.id);
            verify_error("%s claims native without a valid trusted "
                         "signature",
                         m.id);
            manifest_free(&m);
            free(manifest_path);
            free(hbc_path);
            return 3;
        }
        if (access(m.binary, X_OK) != 0) {
            log_line("LOADER verify failed: native binary missing or "
                     "not executable: %s",
                     m.binary);
            verify_error("native binary missing or not executable: %s",
                         m.binary);
            manifest_free(&m);
            free(manifest_path);
            free(hbc_path);
            return 2;
        }
    }
    /* Mirror the install's replace-system policy so verify is truthful:
     * replacing an installed system app needs a valid trusted signature,
     * otherwise the dialog would offer Install and install would refuse. */
    struct registry reg;
    if (registry_load(&reg, err, sizeof(err)) != 0) {
        log_line("LOADER verify failed: %s", err);
        verify_error("%s", err);
        manifest_free(&m);
        free(manifest_path);
        free(hbc_path);
        return 2;
    }
    struct reg_entry *existing = registry_find(&reg, m.id);
    if (existing && existing->system && !trusted) {
        log_line("LOADER verify refused: replacing system app %s requires "
                 "a trusted signature",
                 m.id);
        verify_error("replacing system app %s requires a trusted signature",
                     m.id);
        registry_free(&reg);
        manifest_free(&m);
        free(manifest_path);
        free(hbc_path);
        return 3;
    }
    /* Mirror install's key-continuity rule for the same reason. */
    if (!key_continuity_ok(existing, &m, trusted)) {
        log_line("LOADER verify refused: key continuity: %s is signed "
                 "with key %s; a replacement must be signed with the "
                 "same key (or a trusted key)",
                 m.id, existing->sig_key_id);
        verify_error("key continuity: %s is signed with key %s; a "
                     "replacement must be signed with the same key "
                     "(or a trusted key)",
                     m.id, existing->sig_key_id);
        registry_free(&reg);
        manifest_free(&m);
        free(manifest_path);
        free(hbc_path);
        return 3;
    }
    registry_free(&reg);
    log_line("LOADER verified %s %s (system=%d signature=%s trusted=%d)",
             m.id, m.version, m.system,
             m.has_signature ? "yes" : "no", trusted);
    /* Machine-readable summary on stdout (one key=value per line; the
     * value is the rest of the line after the first '=' — names may
     * contain spaces and '='; newlines are excluded by manifest
     * validation). */
    const char *sig =
        !m.has_signature ? "none" : (trusted ? "trusted" : "self-signed");
    printf("id=%s\n", m.id);
    printf("name=%s\n", m.name);
    printf("version=%s\n", m.version);
    printf("build=%ld\n", m.build);
    printf("system=%d\n", m.system);
    printf("signature=%s\n", sig);
    printf("kind=%s\n", m.kind?m.kind:"app");
    printf("slot=%s\n", m.slot?m.slot:"");
    printf("native=%d\n", m.native_);
    printf("binary=%s\n", m.native_ ? m.binary : "");
    printf("permissions=");
    for (size_t i = 0; i < m.npermissions; i++)
        printf("%s%s", i ? "," : "", m.permissions[i]);
    printf("\n");
    fflush(stdout);
    manifest_free(&m);
    free(manifest_path);
    free(hbc_path);
    return 0;
}

static int cmd_verify(const char *bundle_path)
{
    if (!file_exists(bundle_path)) {
        log_line("LOADER verify failed: bundle not found: %s", bundle_path);
        verify_error("bundle not found: %s", bundle_path);
        return 2;
    }
    char tmp_tmpl[PATH_MAX];
    if (snprintf(tmp_tmpl, sizeof(tmp_tmpl), "/tmp/.sevyn-verify-XXXXXX") >=
        (int)sizeof(tmp_tmpl)) {
        log_line("LOADER verify failed: path too long");
        verify_error("path too long");
        return 2;
    }
    char *tmp_dir = mkdtemp(tmp_tmpl);
    if (!tmp_dir) {
        log_line("LOADER verify failed: mkdtemp: %s", strerror(errno));
        verify_error("cannot create temp dir: %s", strerror(errno));
        return 2;
    }
    int rc = verify_bundle(bundle_path, tmp_dir);
    rm_rf(tmp_dir);
    return rc;
}

int main(int argc, char **argv)
{
    g_apps_dir = getenv("SEVYN_APPS_DIR");
    if (!g_apps_dir || !*g_apps_dir)
        g_apps_dir = DEFAULT_APPS_DIR;
    g_pristine_dir = getenv("SEVYN_PRISTINE_DIR");
    if (!g_pristine_dir || !*g_pristine_dir)
        g_pristine_dir = DEFAULT_PRISTINE_DIR;
    g_trusted_dir = getenv("SEVYN_TRUSTED_KEYS_DIR");
    if (!g_trusted_dir || !*g_trusted_dir)
        g_trusted_dir = DEFAULT_TRUSTED_KEYS_DIR;
    g_run_dir = getenv("SEVYN_RUN_DIR");
    if (!g_run_dir || !*g_run_dir)
        g_run_dir = DEFAULT_RUN_DIR;
    g_native_bin_dir = getenv("SEVYN_NATIVE_BIN_DIR");
    if (!g_native_bin_dir || !*g_native_bin_dir)
        g_native_bin_dir = DEFAULT_NATIVE_BIN_DIR;

    g_console_fd = open("/dev/console", O_WRONLY | O_NONBLOCK);
    signal(SIGPIPE, SIG_IGN);

    if (argc < 2) {
        fprintf(stderr,
                "usage: sevyn-loader <install|uninstall|reinstall|list|"
                "verify|refresh-pristine> [arg]\n");
        return 1;
    }
    const char *cmd = argv[1];
    if (strcmp(cmd, "install") == 0) {
        if (argc != 3) {
            fprintf(stderr, "usage: sevyn-loader install <bundle.sevyn>\n");
            return 1;
        }
        return cmd_install(argv[2]);
    }
    if (strcmp(cmd, "uninstall") == 0) {
        if (argc != 3) {
            fprintf(stderr, "usage: sevyn-loader uninstall <id>\n");
            return 1;
        }
        return cmd_uninstall(argv[2]);
    }
    if (strcmp(cmd, "reinstall") == 0) {
        if (argc != 3) {
            fprintf(stderr, "usage: sevyn-loader reinstall <id>\n");
            return 1;
        }
        return cmd_reinstall(argv[2]);
    }
    if (strcmp(cmd, "refresh-pristine") == 0) {
        if (argc != 2) {
            fprintf(stderr, "usage: sevyn-loader refresh-pristine\n");
            return 1;
        }
        return cmd_refresh_pristine();
    }
    if (strcmp(cmd, "list") == 0) {
        if (argc != 2) {
            fprintf(stderr, "usage: sevyn-loader list\n");
            return 1;
        }
        return cmd_list();
    }
    if (strcmp(cmd, "verify") == 0) {
        if (argc != 3) {
            fprintf(stderr, "usage: sevyn-loader verify <bundle.sevyn>\n");
            return 1;
        }
        return cmd_verify(argv[2]);
    }
    fprintf(stderr, "sevyn-loader: unknown command '%s'\n", cmd);
    return 1;
}

