/* SevynOS — game controller daemon (sevyn-gamepadd).
 *
 * Owns every gamepad-class evdev node (/dev/input/event*) so apps,
 * the shell and the Browser never open input devices themselves:
 * classification + W3C standard mapping live in gamepad-map.h, this
 * file is the I/O around it — hotplug scan, event reading, force
 * feedback rumble, battery lookup, and the client socket.
 *
 * Drivers are the kernel's (staged by the image build): xpad +
 * hid-microsoft (Xbox), hid-playstation + hid-sony (DualSense /
 * DualShock), hid-nintendo (Switch Pro / Joy-Con), hid-generic for
 * the rest, uhid for Bluetooth HID. This daemon only speaks evdev,
 * so any pad the kernel exposes as a gamepad works, wired or
 * Bluetooth, with no per-vendor code here.
 *
 * The daemon does NOT EVIOCGRAB the pads: it observes and plays
 * rumble, it does not take input away from the compositor (Genesis
 * still sees pad events for shell navigation).
 *
 * Protocol (Unix socket /run/sevyn-gamepad.sock, line-based, every
 * reply one line of JSON):
 *   LIST                      -> {"ok":true,"pads":[<pad>,...]}
 *   STATE <index>             -> {"ok":true,"pad":<pad+state>}
 *   WATCH                     -> {"ok":true,"type":"watch","pads":[...]}
 *                                then a stream of event lines:
 *                                {"type":"connected","pad":<pad>}
 *                                {"type":"disconnected","index":N}
 *                                {"type":"state","index":N,
 *                                 "timestamp_ms":M,"buttons":[17
 *                                 values 0..1],"pressed":[17 bools],
 *                                 "axes":[4 values -1..1]}
 *   RUMBLE <index> <strong> <weak> <ms>
 *                             -> {"ok":true,...} / {"ok":false,
 *                                "error":"..."}; strong/weak are
 *                                0..1 (values >1 up to 65535 are
 *                                taken as raw FF magnitudes)
 *   PING                      -> {"ok":true,"type":"pong"}
 * A <pad> is {"index":N,"id":"vvvv:pppp name","name":...,
 * "path":"/dev/input/eventN","vendor":V,"product":P,"bustype":B,
 * "connected":true,"mapping":"standard","buttons":17,"axes":4,
 * "rumble":bool,"battery":{"level":0..1,"charging":bool|null,
 * "status":...}|null}; STATE/WATCH add "button_values",
 * "button_pressed" and "axis_values" (named so the counts above
 * stay numbers), plus "timestamp_ms" (CLOCK_MONOTONIC, the W3C
 * Gamepad.timestamp shape).
 *
 * Indexes are stable while a pad stays connected (lowest free slot)
 * and freed on disconnect, matching the W3C index contract.
 *
 * Env overrides (tests): SEVYN_GAMEPAD_SOCK, SEVYN_INPUT_DIR,
 * SEVYN_POWER_SUPPLY_DIR, SEVYN_GAMEPAD_SCAN_MS.
 *
 * Build: gcc, libc only. Run as root from the guest init script
 * (evdev nodes + FF upload need it; the socket is world-accessible
 * like statusd's — rumble is the worst a local client can do).
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/input.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include "gamepad-map.h"

#define SOCK_PATH "/run/sevyn-gamepad.sock"
#define INPUT_DIR "/dev/input"
#define POWER_SUPPLY_DIR "/sys/class/power_supply"
#define MAX_PADS 16
#define MAX_CLIENTS 32
#define MAX_REJECTED 64
#define GP_LINE_MAX 512
#define ABS_TRACKED (ABS_HAT0Y + 1)

static const char *sock_path;
static const char *input_dir;
static const char *power_supply_dir;
static int scan_ms = 500;
static volatile sig_atomic_t stop_requested;

static void on_signal(int sig)
{
    (void)sig;
    stop_requested = 1;
}

static long long now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void log_line(const char *fmt, ...)
{
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n < 0)
        return;
    if ((size_t)n >= sizeof(buf))
        n = (int)sizeof(buf) - 1;
    if (n == 0 || buf[n - 1] != '\n')
        buf[n++] = '\n';
    ssize_t w = write(STDERR_FILENO, buf, (size_t)n);
    (void)w;
}

/* --- growable string buffer for JSON -------------------------------- */

struct sbuf {
    char *data;
    size_t len;
    size_t cap;
    int oom;
};

static void sb_putn(struct sbuf *sb, const char *s, size_t n)
{
    if (sb->oom)
        return;
    if (sb->len + n + 1 > sb->cap) {
        size_t cap = sb->cap ? sb->cap : 512;
        while (cap < sb->len + n + 1)
            cap *= 2;
        char *data = realloc(sb->data, cap);
        if (!data) {
            sb->oom = 1;
            return;
        }
        sb->data = data;
        sb->cap = cap;
    }
    memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
}

static void sb_puts(struct sbuf *sb, const char *s)
{
    sb_putn(sb, s, strlen(s));
}

static void sb_printf(struct sbuf *sb, const char *fmt, ...)
{
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n < 0)
        return;
    if ((size_t)n >= sizeof(buf))
        n = (int)sizeof(buf) - 1;
    sb_putn(sb, buf, (size_t)n);
}

static void sb_json_string(struct sbuf *sb, const char *s)
{
    sb_puts(sb, "\"");
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p == '"' || *p == '\\') {
            char esc[2] = { '\\', (char)*p };
            sb_putn(sb, esc, 2);
        } else if (*p < 0x20) {
            sb_printf(sb, "\\u%04x", *p);
        } else {
            sb_putn(sb, (const char *)p, 1);
        }
    }
    sb_puts(sb, "\"");
}

static void sb_free(struct sbuf *sb)
{
    free(sb->data);
    memset(sb, 0, sizeof(*sb));
}

/* --- pads ------------------------------------------------------------ */

struct pad {
    int used;
    int fd;
    int index;
    char path[PATH_MAX];
    char name[128];
    struct input_id id;
    int has_rumble;
    struct gp_state state;
    struct input_absinfo absinfo[ABS_TRACKED];
    long long updated_ms;
    int dirty;
    int ff_effect_id;       /* -1 when no rumble effect is loaded */
    long long rumble_stop_ms; /* 0 when not rumbling */
};

static struct pad pads[MAX_PADS];

/* Nodes we classified as not-a-gamepad (keyboards, mice, touchpads,
 * the motion/touch nodes composite pads expose). Remembered by
 * path+inode so the 500 ms hotplug scan does not reopen every
 * keyboard on the system twice a second; a replugged device gets a
 * new inode and is classified fresh. */
struct rejected {
    char path[PATH_MAX];
    ino_t ino;
    dev_t dev;
};
static struct rejected rejected[MAX_REJECTED];
static int n_rejected;

static int pad_count(void)
{
    int n = 0;
    for (int i = 0; i < MAX_PADS; i++)
        if (pads[i].used)
            n++;
    return n;
}

static struct pad *pad_by_index(int index)
{
    for (int i = 0; i < MAX_PADS; i++)
        if (pads[i].used && pads[i].index == index)
            return &pads[i];
    return NULL;
}

static struct pad *pad_by_path(const char *path)
{
    for (int i = 0; i < MAX_PADS; i++)
        if (pads[i].used && strcmp(pads[i].path, path) == 0)
            return &pads[i];
    return NULL;
}

/* --- clients --------------------------------------------------------- */

struct client {
    int fd; /* -1 free */
    int watching;
    char buf[GP_LINE_MAX];
    size_t len;
};

static struct client clients[MAX_CLIENTS];

static int client_send(struct client *c, const char *line)
{
    size_t n = strlen(line);
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(c->fd, line + off, n - off);
        if (w < 0 && errno == EINTR)
            continue;
        if (w <= 0)
            return -1;
        off += (size_t)w;
    }
    if (n == 0 || line[n - 1] != '\n') {
        ssize_t w;
        do {
            w = write(c->fd, "\n", 1);
        } while (w < 0 && errno == EINTR);
        if (w != 1)
            return -1;
    }
    return 0;
}

static void client_close(struct client *c)
{
    if (c->fd >= 0)
        close(c->fd);
    c->fd = -1;
    c->watching = 0;
    c->len = 0;
}

static void broadcast_watchers(const char *line)
{
    for (int i = 0; i < MAX_CLIENTS; i++) {
        if (clients[i].fd >= 0 && clients[i].watching) {
            if (client_send(&clients[i], line) != 0)
                client_close(&clients[i]);
        }
    }
}

/* --- battery --------------------------------------------------------- */

static int read_small_file(const char *path, char *out, size_t cap)
{
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return -1;
    ssize_t n = read(fd, out, cap - 1);
    close(fd);
    if (n < 0)
        return -1;
    while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == ' ' ||
                     out[n - 1] == '\r' || out[n - 1] == '\t'))
        n--;
    out[n] = '\0';
    return 0;
}

static int contains_ci(const char *haystack, const char *needle)
{
    size_t hn = strlen(haystack), nn = strlen(needle);
    if (nn == 0 || nn > hn)
        return 0;
    for (size_t i = 0; i + nn <= hn; i++) {
        size_t j = 0;
        while (j < nn &&
               tolower((unsigned char)haystack[i + j]) ==
                   tolower((unsigned char)needle[j]))
            j++;
        if (j == nn)
            return 1;
    }
    return 0;
}

/* Best-effort battery for a pad from /sys/class/power_supply.
 * Bluetooth pads (DualSense, Xbox, Switch Pro) register a
 * device-scope supply with capacity/status; wired pads usually have
 * none, and then the honest answer is null, not a guess. Matching:
 * a supply whose model_name overlaps the pad name wins; failing
 * that, a lone device-scope supply is attributed when there is a
 * lone pad. The laptop's own battery (scope System / absent) is
 * never attributed to a pad. */
static void battery_json(struct sbuf *sb, const struct pad *pad)
{
    DIR *dir = opendir(power_supply_dir);
    if (!dir) {
        sb_puts(sb, "null");
        return;
    }
    char best_status[64] = "";
    int best_capacity = -1;
    int best_score = 0;
    int candidates = 0;
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        if (ent->d_name[0] == '.')
            continue;
        char path[PATH_MAX];
        char capacity_s[32], scope[32] = "", model[128] = "",
             status[64] = "";
        snprintf(path, sizeof(path), "%s/%s/capacity",
                 power_supply_dir, ent->d_name);
        if (read_small_file(path, capacity_s, sizeof(capacity_s)) != 0)
            continue;
        char *end = NULL;
        long capacity = strtol(capacity_s, &end, 10);
        if (end == capacity_s || capacity < 0 || capacity > 100)
            continue;
        snprintf(path, sizeof(path), "%s/%s/scope",
                 power_supply_dir, ent->d_name);
        (void)read_small_file(path, scope, sizeof(scope));
        snprintf(path, sizeof(path), "%s/%s/model_name",
                 power_supply_dir, ent->d_name);
        (void)read_small_file(path, model, sizeof(model));
        snprintf(path, sizeof(path), "%s/%s/status",
                 power_supply_dir, ent->d_name);
        (void)read_small_file(path, status, sizeof(status));

        int score = 0;
        if (model[0] && (contains_ci(model, pad->name) ||
                         contains_ci(pad->name, model)))
            score = 3;
        else if (contains_ci(ent->d_name, "controller") ||
                 contains_ci(model, "controller"))
            score = 2;
        else if (strcmp(scope, "Device") == 0)
            score = 1;
        else
            continue; /* system battery / unknown scope: not a pad's */
        candidates++;
        if (score > best_score) {
            best_score = score;
            best_capacity = (int)capacity;
            snprintf(best_status, sizeof(best_status), "%s", status);
        }
    }
    closedir(dir);

    if (best_capacity < 0 ||
        (best_score == 1 && (candidates != 1 || pad_count() != 1))) {
        sb_puts(sb, "null");
        return;
    }
    sb_printf(sb, "{\"level\":%.2f,\"charging\":",
              best_capacity / 100.0);
    if (strcmp(best_status, "Charging") == 0)
        sb_puts(sb, "true");
    else if (strcmp(best_status, "Discharging") == 0 ||
             strcmp(best_status, "Full") == 0 ||
             strcmp(best_status, "Not charging") == 0)
        sb_puts(sb, "false");
    else
        sb_puts(sb, "null");
    sb_puts(sb, ",\"status\":");
    sb_json_string(sb, best_status[0] ? best_status : "Unknown");
    sb_puts(sb, "}");
}

/* --- pad JSON -------------------------------------------------------- */

static void pad_json(struct sbuf *sb, const struct pad *pad, int with_state)
{
    char id[192];
    snprintf(id, sizeof(id), "%04x:%04x %s", pad->id.vendor,
             pad->id.product, pad->name);
    sb_printf(sb, "{\"index\":%d,\"id\":", pad->index);
    sb_json_string(sb, id);
    sb_puts(sb, ",\"name\":");
    sb_json_string(sb, pad->name);
    sb_puts(sb, ",\"path\":");
    sb_json_string(sb, pad->path);
    sb_printf(sb,
              ",\"vendor\":%u,\"product\":%u,\"bustype\":%u,"
              "\"connected\":true,\"mapping\":\"standard\","
              "\"buttons\":%d,\"axes\":%d,\"rumble\":%s,\"battery\":",
              pad->id.vendor, pad->id.product, pad->id.bustype,
              GP_BUTTONS, GP_AXES, pad->has_rumble ? "true" : "false");
    battery_json(sb, pad);
    if (with_state) {
        sb_printf(sb, ",\"timestamp_ms\":%lld,\"button_values\":[",
                  pad->updated_ms);
        for (int i = 0; i < GP_BUTTONS; i++)
            sb_printf(sb, "%s%.3f", i ? "," : "", pad->state.buttons[i]);
        sb_puts(sb, "],\"button_pressed\":[");
        for (int i = 0; i < GP_BUTTONS; i++)
            sb_printf(sb, "%s%s", i ? "," : "",
                      pad->state.pressed[i] ? "true" : "false");
        sb_puts(sb, "],\"axis_values\":[");
        for (int i = 0; i < GP_AXES; i++)
            sb_printf(sb, "%s%.3f", i ? "," : "", pad->state.axes[i]);
        sb_puts(sb, "]");
    }
    sb_puts(sb, "}");
}

static void pads_json(struct sbuf *sb, int with_state)
{
    sb_puts(sb, "[");
    int first = 1;
    /* Index order, not slot order (they coincide today, but the
     * wire order is part of the contract). */
    for (int index = 0; index < MAX_PADS; index++) {
        struct pad *pad = pad_by_index(index);
        if (!pad)
            continue;
        if (!first)
            sb_puts(sb, ",");
        first = 0;
        pad_json(sb, pad, with_state);
    }
    sb_puts(sb, "]");
}

static void send_error(struct client *c, const char *message)
{
    struct sbuf sb = { 0 };
    sb_puts(&sb, "{\"ok\":false,\"error\":");
    sb_json_string(&sb, message);
    sb_puts(&sb, "}");
    if (!sb.oom)
        (void)client_send(c, sb.data);
    sb_free(&sb);
}

/* --- rumble ---------------------------------------------------------- */

static void rumble_stop(struct pad *pad)
{
    if (pad->ff_effect_id >= 0 && pad->fd >= 0) {
        struct input_event ev;
        memset(&ev, 0, sizeof(ev));
        ev.type = EV_FF;
        ev.code = (unsigned short)pad->ff_effect_id;
        ev.value = 0;
        ssize_t w = write(pad->fd, &ev, sizeof(ev));
        (void)w;
        (void)ioctl(pad->fd, EVIOCRMFF, pad->ff_effect_id);
    }
    pad->ff_effect_id = -1;
    pad->rumble_stop_ms = 0;
}

static int magnitude(double v, unsigned short *out)
{
    if (v < 0.0)
        return -1;
    if (v <= 1.0)
        *out = (unsigned short)(v * 65535.0 + 0.5);
    else if (v <= 65535.0)
        *out = (unsigned short)(v + 0.5);
    else
        return -1;
    return 0;
}

/* Returns 0 on success; on failure fills err and returns -1. */
static int rumble_start(struct pad *pad, double strong, double weak,
                        long ms, char *err, size_t err_cap)
{
    unsigned short strong_mag, weak_mag;
    if (magnitude(strong, &strong_mag) != 0 ||
        magnitude(weak, &weak_mag) != 0) {
        snprintf(err, err_cap,
                 "rumble strength out of range (0..1)");
        return -1;
    }
    if (ms <= 0 || ms > 30000) {
        snprintf(err, err_cap, "rumble duration out of range (1..30000 ms)");
        return -1;
    }
    if (!pad->has_rumble) {
        snprintf(err, err_cap,
                 "gamepad %d (%s) has no force-feedback rumble",
                 pad->index, pad->name);
        return -1;
    }
    rumble_stop(pad);
    struct ff_effect effect;
    memset(&effect, 0, sizeof(effect));
    effect.type = FF_RUMBLE;
    effect.id = -1;
    effect.u.rumble.strong_magnitude = strong_mag;
    effect.u.rumble.weak_magnitude = weak_mag;
    effect.replay.length = (unsigned short)ms;
    effect.replay.delay = 0;
    if (ioctl(pad->fd, EVIOCSFF, &effect) != 0) {
        snprintf(err, err_cap, "cannot upload rumble effect: %s",
                 strerror(errno));
        return -1;
    }
    pad->ff_effect_id = effect.id;
    struct input_event ev;
    memset(&ev, 0, sizeof(ev));
    ev.type = EV_FF;
    ev.code = (unsigned short)effect.id;
    ev.value = 1;
    if (write(pad->fd, &ev, sizeof(ev)) != (ssize_t)sizeof(ev)) {
        snprintf(err, err_cap, "cannot start rumble: %s",
                 strerror(errno));
        rumble_stop(pad);
        return -1;
    }
    /* The kernel stops the effect after replay.length; the deadline
     * here is for removing it so effects do not accumulate. */
    pad->rumble_stop_ms = now_ms() + ms + 50;
    return 0;
}

/* --- device open / scan ---------------------------------------------- */

static void pad_remove(struct pad *pad, int announce)
{
    int index = pad->index;
    rumble_stop(pad);
    if (pad->fd >= 0)
        close(pad->fd);
    log_line("GAMEPADD disconnected index=%d path=%s name=%s",
             index, pad->path, pad->name);
    memset(pad, 0, sizeof(*pad));
    pad->fd = -1;
    pad->ff_effect_id = -1;
    if (announce) {
        char line[96];
        snprintf(line, sizeof(line),
                 "{\"type\":\"disconnected\",\"index\":%d}", index);
        broadcast_watchers(line);
    }
}

static void remember_rejected(const char *path, const struct stat *st)
{
    for (int i = 0; i < n_rejected; i++) {
        if (strcmp(rejected[i].path, path) == 0) {
            rejected[i].ino = st->st_ino;
            rejected[i].dev = st->st_dev;
            return;
        }
    }
    if (n_rejected >= MAX_REJECTED)
        return;
    snprintf(rejected[n_rejected].path, PATH_MAX, "%s", path);
    rejected[n_rejected].ino = st->st_ino;
    rejected[n_rejected].dev = st->st_dev;
    n_rejected++;
}

static int is_rejected(const char *path, const struct stat *st)
{
    for (int i = 0; i < n_rejected; i++)
        if (strcmp(rejected[i].path, path) == 0 &&
            rejected[i].ino == st->st_ino &&
            rejected[i].dev == st->st_dev)
            return 1;
    return 0;
}

/* Try to adopt one event node. Silently skips non-gamepads (and
 * remembers them); logs real pads. */
static void try_open_pad(const char *path)
{
    struct stat st;
    if (stat(path, &st) != 0)
        return;
    if (is_rejected(path, &st))
        return;

    /* O_RDWR: force-feedback upload/play needs write access.
     * Fall back to read-only (state still works, rumble then
     * fails honestly at EVIOCSFF) rather than dropping the pad. */
    int fd = open(path, O_RDWR | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0)
        fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) {
        remember_rejected(path, &st);
        return;
    }

    unsigned long key_bits[(KEY_MAX + 8 * sizeof(long)) /
                           (8 * sizeof(long))];
    unsigned long abs_bits[(ABS_MAX + 8 * sizeof(long)) /
                           (8 * sizeof(long))];
    unsigned long ff_bits[(FF_MAX + 8 * sizeof(long)) /
                          (8 * sizeof(long))];
    memset(key_bits, 0, sizeof(key_bits));
    memset(abs_bits, 0, sizeof(abs_bits));
    memset(ff_bits, 0, sizeof(ff_bits));
    if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(key_bits)), key_bits) < 0 ||
        ioctl(fd, EVIOCGBIT(EV_ABS, sizeof(abs_bits)), abs_bits) < 0 ||
        !gp_is_gamepad(key_bits, abs_bits)) {
        close(fd);
        remember_rejected(path, &st);
        return;
    }

    struct pad *pad = NULL;
    for (int i = 0; i < MAX_PADS; i++) {
        if (!pads[i].used) {
            pad = &pads[i];
            break;
        }
    }
    if (!pad) {
        log_line("GAMEPADD too many gamepads, ignoring %s", path);
        close(fd);
        remember_rejected(path, &st);
        return;
    }
    memset(pad, 0, sizeof(*pad));
    pad->fd = fd;
    pad->ff_effect_id = -1;
    /* Lowest free W3C index (computed before marking used, so this
     * pad does not match itself). */
    pad->index = 0;
    while (pad_by_index(pad->index) != NULL)
        pad->index++;
    pad->used = 1;
    snprintf(pad->path, sizeof(pad->path), "%s", path);
    if (ioctl(fd, EVIOCGNAME(sizeof(pad->name)), pad->name) < 0)
        snprintf(pad->name, sizeof(pad->name), "Gamepad");
    pad->name[sizeof(pad->name) - 1] = '\0';
    (void)ioctl(fd, EVIOCGID, &pad->id);
    if (ioctl(fd, EVIOCGBIT(EV_FF, sizeof(ff_bits)), ff_bits) >= 0)
        pad->has_rumble = gp_bit(ff_bits, FF_RUMBLE);

    gp_state_init(&pad->state);
    for (int code = 0; code < ABS_TRACKED; code++) {
        if (gp_bit(abs_bits, code))
            (void)ioctl(fd, EVIOCGABS(code), &pad->absinfo[code]);
    }
    /* Seed the current state so STATE is right before the first
     * event (a stick held off-center at connect reads held). */
    unsigned long key_state[(KEY_MAX + 8 * sizeof(long)) /
                            (8 * sizeof(long))];
    memset(key_state, 0, sizeof(key_state));
    if (ioctl(fd, EVIOCGKEY(sizeof(key_state)), key_state) >= 0) {
        for (int code = 0; code <= KEY_MAX; code++)
            if (gp_bit(key_state, code))
                (void)gp_apply_key(&pad->state, code, 1);
    }
    for (int code = 0; code < ABS_TRACKED; code++) {
        if (gp_bit(abs_bits, code)) {
            const struct input_absinfo *ai = &pad->absinfo[code];
            (void)gp_apply_abs(&pad->state, code, ai->value,
                               ai->minimum, ai->maximum, ai->flat);
        }
    }
    pad->updated_ms = now_ms();
    log_line("GAMEPADD connected index=%d path=%s name=%s "
             "vendor=%04x product=%04x rumble=%s",
             pad->index, pad->path, pad->name, pad->id.vendor,
             pad->id.product, pad->has_rumble ? "yes" : "no");

    struct sbuf sb = { 0 };
    sb_puts(&sb, "{\"type\":\"connected\",\"pad\":");
    pad_json(&sb, pad, 1);
    sb_puts(&sb, "}");
    if (!sb.oom)
        broadcast_watchers(sb.data);
    sb_free(&sb);
}

static int event_number(const char *name)
{
    if (strncmp(name, "event", 5) != 0 || name[5] == '\0')
        return -1;
    char *end = NULL;
    long n = strtol(name + 5, &end, 10);
    if (!end || *end != '\0' || n < 0 || n > 4096)
        return -1;
    return (int)n;
}

/* Hotplug scan: adopt new event nodes, drop vanished pads, forget
 * rejected nodes that disappeared. Runs on a timer (scan_ms) —
 * inotify on /dev/input is unreliable across udev/devtmpfs setups,
 * and a directory listing twice a second is cheap. */
static void scan_input_dir(void)
{
    DIR *dir = opendir(input_dir);
    if (!dir)
        return;
    char (*seen)[PATH_MAX] = NULL;
    size_t n_seen = 0, cap_seen = 0;
    struct dirent *ent;
    /* Collect first, sort by event number, then adopt in order so
     * indexes are deterministic at boot. */
    int numbers[256];
    int n_numbers = 0;
    while ((ent = readdir(dir)) != NULL) {
        int n = event_number(ent->d_name);
        if (n >= 0 && n_numbers < 256)
            numbers[n_numbers++] = n;
    }
    closedir(dir);
    for (int i = 0; i < n_numbers; i++)
        for (int j = i + 1; j < n_numbers; j++)
            if (numbers[j] < numbers[i]) {
                int tmp = numbers[i];
                numbers[i] = numbers[j];
                numbers[j] = tmp;
            }
    for (int i = 0; i < n_numbers; i++) {
        char path[PATH_MAX];
        snprintf(path, sizeof(path), "%s/event%d", input_dir, numbers[i]);
        if (n_seen == cap_seen) {
            cap_seen = cap_seen ? cap_seen * 2 : 32;
            seen = realloc(seen, cap_seen * sizeof(*seen));
            if (!seen)
                return;
        }
        snprintf(seen[n_seen], PATH_MAX, "%s", path);
        n_seen++;
        if (!pad_by_path(path))
            try_open_pad(path);
    }
    /* Vanished pads (unplug usually also errors the fd, but a scan
     * is the backstop) and stale rejected entries. */
    for (int i = 0; i < MAX_PADS; i++) {
        if (!pads[i].used)
            continue;
        int found = 0;
        for (size_t j = 0; j < n_seen; j++)
            if (strcmp(seen[j], pads[i].path) == 0)
                found = 1;
        if (!found)
            pad_remove(&pads[i], 1);
    }
    for (int i = n_rejected - 1; i >= 0; i--) {
        int found = 0;
        for (size_t j = 0; j < n_seen; j++)
            if (strcmp(seen[j], rejected[i].path) == 0)
                found = 1;
        if (!found) {
            rejected[i] = rejected[n_rejected - 1];
            n_rejected--;
        }
    }
    free(seen);
}

/* --- pad events ------------------------------------------------------ */

static void pad_flush_state(struct pad *pad)
{
    if (!pad->dirty)
        return;
    pad->dirty = 0;
    pad->updated_ms = now_ms();
    struct sbuf sb = { 0 };
    sb_printf(&sb,
              "{\"type\":\"state\",\"index\":%d,\"timestamp_ms\":%lld,"
              "\"buttons\":[",
              pad->index, pad->updated_ms);
    for (int i = 0; i < GP_BUTTONS; i++)
        sb_printf(&sb, "%s%.3f", i ? "," : "", pad->state.buttons[i]);
    sb_puts(&sb, "],\"pressed\":[");
    for (int i = 0; i < GP_BUTTONS; i++)
        sb_printf(&sb, "%s%s", i ? "," : "",
                  pad->state.pressed[i] ? "true" : "false");
    sb_puts(&sb, "],\"axes\":[");
    for (int i = 0; i < GP_AXES; i++)
        sb_printf(&sb, "%s%.3f", i ? "," : "", pad->state.axes[i]);
    sb_puts(&sb, "]}");
    if (!sb.oom)
        broadcast_watchers(sb.data);
    sb_free(&sb);
}

/* Drain one pad fd. Returns -1 when the device is gone. */
static int pad_read(struct pad *pad)
{
    struct input_event events[64];
    for (;;) {
        ssize_t n = read(pad->fd, events, sizeof(events));
        if (n < 0) {
            if (errno == EINTR)
                continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK)
                break;
            return -1; /* ENODEV and friends: unplugged */
        }
        if (n == 0)
            return -1;
        size_t count = (size_t)n / sizeof(struct input_event);
        for (size_t i = 0; i < count; i++) {
            const struct input_event *ev = &events[i];
            if (ev->type == EV_KEY) {
                if (gp_apply_key(&pad->state, ev->code, ev->value) >= 0)
                    pad->dirty = 1;
            } else if (ev->type == EV_ABS && ev->code < ABS_TRACKED) {
                const struct input_absinfo *ai = &pad->absinfo[ev->code];
                if (gp_apply_abs(&pad->state, ev->code, ev->value,
                                 ai->minimum, ai->maximum, ai->flat))
                    pad->dirty = 1;
            } else if (ev->type == EV_SYN && ev->code == SYN_DROPPED) {
                /* Kernel dropped events: resync from the device
                 * rather than publishing a stale state forever. */
                unsigned long key_state[(KEY_MAX + 8 * sizeof(long)) /
                                        (8 * sizeof(long))];
                memset(key_state, 0, sizeof(key_state));
                gp_state_init(&pad->state);
                if (ioctl(pad->fd, EVIOCGKEY(sizeof(key_state)),
                          key_state) >= 0) {
                    for (int code = 0; code <= KEY_MAX; code++)
                        if (gp_bit(key_state, code))
                            (void)gp_apply_key(&pad->state, code, 1);
                }
                for (int code = 0; code < ABS_TRACKED; code++) {
                    struct input_absinfo ai;
                    if (ioctl(pad->fd, EVIOCGABS(code), &ai) == 0) {
                        pad->absinfo[code] = ai;
                        (void)gp_apply_abs(&pad->state, code, ai.value,
                                           ai.minimum, ai.maximum,
                                           ai.flat);
                    }
                }
                pad->dirty = 1;
            }
        }
        if ((size_t)n < sizeof(events))
            break;
    }
    /* One state line per drain: a frame's worth of axis/button
     * changes coalesce instead of streaming per-event. */
    pad_flush_state(pad);
    return 0;
}

/* --- client commands ------------------------------------------------- */

static void handle_command(struct client *c, char *line)
{
    /* Trim trailing whitespace/CR. */
    size_t n = strlen(line);
    while (n > 0 && (line[n - 1] == ' ' || line[n - 1] == '\t' ||
                     line[n - 1] == '\r'))
        line[--n] = '\0';
    while (*line == ' ' || *line == '\t')
        line++;

    if (strcmp(line, "LIST") == 0) {
        struct sbuf sb = { 0 };
        sb_puts(&sb, "{\"ok\":true,\"pads\":");
        pads_json(&sb, 0);
        sb_puts(&sb, "}");
        if (!sb.oom && client_send(c, sb.data) != 0)
            client_close(c);
        sb_free(&sb);
        return;
    }
    if (strcmp(line, "PING") == 0) {
        if (client_send(c, "{\"ok\":true,\"type\":\"pong\"}") != 0)
            client_close(c);
        return;
    }
    if (strcmp(line, "WATCH") == 0) {
        c->watching = 1;
        struct sbuf sb = { 0 };
        sb_puts(&sb, "{\"ok\":true,\"type\":\"watch\",\"pads\":");
        pads_json(&sb, 1);
        sb_puts(&sb, "}");
        if (!sb.oom && client_send(c, sb.data) != 0)
            client_close(c);
        sb_free(&sb);
        return;
    }
    if (strncmp(line, "STATE", 5) == 0) {
        char *end = NULL;
        long index = strtol(line + 5, &end, 10);
        if (end == line + 5 || *end != '\0') {
            send_error(c, "usage: STATE <index>");
            return;
        }
        struct pad *pad = pad_by_index((int)index);
        if (!pad) {
            char err[96];
            snprintf(err, sizeof(err), "no gamepad at index %ld", index);
            send_error(c, err);
            return;
        }
        struct sbuf sb = { 0 };
        sb_puts(&sb, "{\"ok\":true,\"pad\":");
        pad_json(&sb, pad, 1);
        sb_puts(&sb, "}");
        if (!sb.oom && client_send(c, sb.data) != 0)
            client_close(c);
        sb_free(&sb);
        return;
    }
    if (strncmp(line, "RUMBLE", 6) == 0) {
        char *p = line + 6;
        char *end = NULL;
        long index = strtol(p, &end, 10);
        if (end == p) {
            send_error(c, "usage: RUMBLE <index> <strong> <weak> <ms>");
            return;
        }
        p = end;
        double strong = strtod(p, &end);
        if (end == p) {
            send_error(c, "usage: RUMBLE <index> <strong> <weak> <ms>");
            return;
        }
        p = end;
        double weak = strtod(p, &end);
        if (end == p) {
            send_error(c, "usage: RUMBLE <index> <strong> <weak> <ms>");
            return;
        }
        p = end;
        long ms = strtol(p, &end, 10);
        if (end == p || *end != '\0') {
            send_error(c, "usage: RUMBLE <index> <strong> <weak> <ms>");
            return;
        }
        struct pad *pad = pad_by_index((int)index);
        if (!pad) {
            char err[96];
            snprintf(err, sizeof(err), "no gamepad at index %ld", index);
            send_error(c, err);
            return;
        }
        char err[256];
        if (rumble_start(pad, strong, weak, ms, err, sizeof(err)) != 0) {
            send_error(c, err);
            return;
        }
        char reply[160];
        snprintf(reply, sizeof(reply),
                 "{\"ok\":true,\"index\":%d,\"duration_ms\":%ld}",
                 pad->index, ms);
        if (client_send(c, reply) != 0)
            client_close(c);
        return;
    }
    send_error(c, "unknown command (LIST, STATE <index>, WATCH, "
                  "RUMBLE <index> <strong> <weak> <ms>)");
}

static void client_read(struct client *c)
{
    char chunk[512];
    ssize_t n = read(c->fd, chunk, sizeof(chunk));
    if (n <= 0) {
        if (n < 0 && (errno == EINTR || errno == EAGAIN ||
                      errno == EWOULDBLOCK))
            return;
        client_close(c);
        return;
    }
    for (ssize_t i = 0; i < n; i++) {
        if (chunk[i] == '\n') {
            c->buf[c->len] = '\0';
            handle_command(c, c->buf);
            c->len = 0;
            if (c->fd < 0)
                return;
        } else if (c->len + 1 < sizeof(c->buf)) {
            c->buf[c->len++] = chunk[i];
        } else {
            send_error(c, "command line too long");
            client_close(c);
            return;
        }
    }
}

/* --- main ------------------------------------------------------------ */

int main(void)
{
    const char *env;
    sock_path = (env = getenv("SEVYN_GAMEPAD_SOCK")) && *env
                    ? env : SOCK_PATH;
    input_dir = (env = getenv("SEVYN_INPUT_DIR")) && *env
                    ? env : INPUT_DIR;
    power_supply_dir = (env = getenv("SEVYN_POWER_SUPPLY_DIR")) && *env
                           ? env : POWER_SUPPLY_DIR;
    if ((env = getenv("SEVYN_GAMEPAD_SCAN_MS")) && *env) {
        long v = strtol(env, NULL, 10);
        if (v >= 10 && v <= 60000)
            scan_ms = (int)v;
    }

    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);

    for (int i = 0; i < MAX_PADS; i++) {
        pads[i].fd = -1;
        pads[i].ff_effect_id = -1;
    }
    for (int i = 0; i < MAX_CLIENTS; i++)
        clients[i].fd = -1;

    int listen_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK |
                                       SOCK_CLOEXEC, 0);
    if (listen_fd < 0) {
        log_line("GAMEPADD error: socket: %s", strerror(errno));
        return 1;
    }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(sock_path) >= sizeof(addr.sun_path)) {
        log_line("GAMEPADD error: socket path too long: %s", sock_path);
        return 1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", sock_path);
    unlink(sock_path);
    if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        log_line("GAMEPADD error: bind %s: %s", sock_path,
                 strerror(errno));
        return 1;
    }
    chmod(sock_path, 0666);
    if (listen(listen_fd, 8) != 0) {
        log_line("GAMEPADD error: listen: %s", strerror(errno));
        return 1;
    }
    log_line("GAMEPADD listening on %s, scanning %s", sock_path,
             input_dir);
    scan_input_dir();
    long long next_scan = now_ms() + scan_ms;

    while (!stop_requested) {
        struct pollfd fds[1 + MAX_CLIENTS + MAX_PADS];
        int kinds[1 + MAX_CLIENTS + MAX_PADS]; /* 0 listen 1 client 2 pad */
        int slots[1 + MAX_CLIENTS + MAX_PADS];
        int nfds = 0;
        fds[nfds].fd = listen_fd;
        fds[nfds].events = POLLIN;
        fds[nfds].revents = 0;
        kinds[nfds] = 0;
        slots[nfds] = -1;
        nfds++;
        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (clients[i].fd < 0)
                continue;
            fds[nfds].fd = clients[i].fd;
            fds[nfds].events = POLLIN;
            fds[nfds].revents = 0;
            kinds[nfds] = 1;
            slots[nfds] = i;
            nfds++;
        }
        for (int i = 0; i < MAX_PADS; i++) {
            if (!pads[i].used)
                continue;
            fds[nfds].fd = pads[i].fd;
            fds[nfds].events = POLLIN;
            fds[nfds].revents = 0;
            kinds[nfds] = 2;
            slots[nfds] = i;
            nfds++;
        }

        long long now = now_ms();
        long timeout = (long)(next_scan - now);
        if (timeout < 0)
            timeout = 0;
        for (int i = 0; i < MAX_PADS; i++) {
            if (pads[i].used && pads[i].rumble_stop_ms > 0) {
                long until = (long)(pads[i].rumble_stop_ms - now);
                if (until < timeout)
                    timeout = until < 0 ? 0 : until;
            }
        }
        int ready = poll(fds, nfds, (int)timeout);
        if (ready < 0 && errno != EINTR) {
            log_line("GAMEPADD error: poll: %s", strerror(errno));
            break;
        }
        if (ready > 0) {
            for (int i = 0; i < nfds; i++) {
                if (fds[i].revents == 0)
                    continue;
                if (kinds[i] == 0) {
                    int fd = accept4(listen_fd, NULL, NULL,
                                     SOCK_NONBLOCK | SOCK_CLOEXEC);
                    if (fd < 0)
                        continue;
                    int placed = 0;
                    for (int j = 0; j < MAX_CLIENTS; j++) {
                        if (clients[j].fd < 0) {
                            clients[j].fd = fd;
                            clients[j].watching = 0;
                            clients[j].len = 0;
                            placed = 1;
                            break;
                        }
                    }
                    if (!placed)
                        close(fd);
                } else if (kinds[i] == 1) {
                    struct client *c = &clients[slots[i]];
                    if (c->fd == fds[i].fd)
                        client_read(c);
                } else {
                    struct pad *pad = &pads[slots[i]];
                    if (pad->used && pad->fd == fds[i].fd) {
                        if (fds[i].revents & (POLLERR | POLLHUP)) {
                            if (pad_read(pad) != 0)
                                pad_remove(pad, 1);
                        } else if (pad_read(pad) != 0) {
                            pad_remove(pad, 1);
                        }
                    }
                }
            }
        }
        now = now_ms();
        for (int i = 0; i < MAX_PADS; i++) {
            if (pads[i].used && pads[i].rumble_stop_ms > 0 &&
                now >= pads[i].rumble_stop_ms)
                rumble_stop(&pads[i]);
        }
        if (now >= next_scan) {
            scan_input_dir();
            next_scan = now_ms() + scan_ms;
        }
    }

    for (int i = 0; i < MAX_PADS; i++)
        if (pads[i].used)
            pad_remove(&pads[i], 0);
    for (int i = 0; i < MAX_CLIENTS; i++)
        client_close(&clients[i]);
    close(listen_fd);
    unlink(sock_path);
    log_line("GAMEPADD stopped");
    return 0;
}
