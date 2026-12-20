/* SevynOS v2 M1 — status daemon (sevyn-statusd).
 *
 * The live system-status service. It owns seven values — battery, wifi,
 * volume, brightness (gap unit 26), ai.god_mode (P2), ai.relay
 * (relay 1b), ai.screen (relay
 * frames, R8/S2) — and pushes every
 * change to all subscribers over a Unix socket.
 * Nothing in the system polls for status: changes arrive by event.
 *
 * Event sources (all watched with poll()/inotify):
 *   - /sys/class/power_supply (battery + AC, enumerated by the `type`
 *     file — never by BAT0/BAT1 name) and /sys/class/net/<if>/operstate
 *     via inotify, plus a 30 s battery re-read: sysfs inotify generally
 *     does NOT fire on kernel power-supply updates, so without the
 *     re-read the percentage froze at its boot value. The battery keys
 *     are `battery` (percent), `battery.state`
 *     (charging|discharging|full|not-charging|unknown), `battery.ac`
 *     (on|off|unknown), `battery.time_remaining` (minutes to empty, or
 *     to full while charging; "unknown" when the hardware gives no
 *     rate) and `battery.health` (full/design percent, or "unknown").
 *     Absent in QEMU, where the values stay "unknown".
 *   - SET commands on the Unix socket /run/sevyn-status.sock (local
 *     control: volume has no sysfs source, so it is set this way).
 *   - SET commands on /dev/ttyS1 (the host control serial in QEMU; this
 *     is how the M1 harness injects a change from outside the guest).
 *
 * Protocol (line-based, \n-terminated):
 *   client -> SUBSCRIBE   : register + receive current values immediately
 *   client -> SET k v     : set a value, broadcast STATUS k v to subscribers
 *   client -> GET         : receive current values (this client only)
 *   client -> POWEROFF    : clean guest poweroff (M1 harness end-of-test)
 *   client -> REBOOT      : clean guest reboot (same teardown, then reboot)
 *   daemon -> STATUS k v  : a value changed
 *
 * Time (system-clock fix — the GF65's CMOS RTC reads 2010-01-03 and
 * nothing corrects it: the v1 time service (ac06e00) set the clock
 * with `date -s`, which only worked while Genesis ran as root; the
 * Phase 2 non-root session user (cc1639c) silently broke it — every
 * sync fails EPERM and no privileged path was ever added. The daemon
 * runs as root, so it owns the privileged half; the unprivileged
 * side (LinuxTimeService, `sevyn time`) only asks):
 *   client -> SET_TIME <epoch-ms> [offset-ms] [source]
 *                         : set CLOCK_REALTIME + the RTC, persist the
 *                           last-known time, record the sync state.
 *                           Replies OK <epoch-ms> or ERR <reason>
 *                           (to the requesting client only).
 *   client -> GET_TIME    : reply TIME now_ms=.. last_sync_ms=..
 *                           offset_ms=.. source=.. rtc=.. restored_ms=..
 *                           (requesting client only; last_sync_ms 0 =
 *                           no sync yet this boot).
 *   client -> SET_TIMEZONE <tz>
 *                         : validate an IANA name against
 *                           /usr/share/zoneinfo, write /etc/timezone,
 *                           re-link /etc/localtime, and persist the
 *                           choice to /data/sevynos/timezone (the
 *                           rootfs is initramfs, so /etc alone
 *                           reverts to UTC on reboot). Replies
 *                           OK/ERR.
 *   client -> SET_BRIGHTNESS <0..100>
 *                         : set the internal panel backlight
 *                           (/sys/class/backlight, gap unit 26).
 *                           The applied value clamps to a 5% floor
 *                           (0% is a black screen with no TTY
 *                           recovery path). Replies OK <pct> (the
 *                           applied percent) or ERR no-backlight.
 *                           The `brightness` key publishes the
 *                           percent, or "unknown" when the machine
 *                           has no backlight (QEMU).
 *   daemon -> TIME ...    : the GET_TIME reply (see above).
 * At startup the daemon restores the last-known good time when it is
 * newer than the current clock — the dead-RTC-battery mask: a reboot
 * with a dead battery no longer comes up in 2010. The file is
 * written on every successful SET_TIME; the newest of the two paths
 * wins (installed systems persist /var/lib/sevynos on the rootfs,
 * .img systems persist /data on the data disk). It likewise
 * reapplies the persisted timezone (/data/sevynos/timezone) at
 * startup — statusd starts after the /data mount, so the choice
 * survives the initramfs rootfs being rebuilt every boot.
 *
 * Trust model (unchanged): the socket is world-accessible, exactly
 * like the existing SET/POWEROFF verbs — any local user can already
 * power the machine off through it, so a time verb grants nothing
 * new. No passwordless-sudo rule for `date` was added on purpose:
 * a narrow daemon verb beats a broad sudo hole.
 *
 * Build: gcc, libc only. Run as root from the guest init script.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/rtc.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <sys/reboot.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define SOCK_PATH_ENV "SEVYN_STATUS_SOCK"
#define SOCK_PATH "/run/sevyn-status.sock"
#define CTL_TTY "/dev/ttyS1"
#define MAX_CLIENTS 16
#define LINE_MAX 256

static int console_fd = -1;

/* Retrying console writer: loops a write until complete, waiting for
 * POLLOUT on EAGAIN. The guest console is opened O_NONBLOCK, so a
 * single write can fail outright when the serial buffer is momentarily
 * full — the line would silently vanish. Retrying keeps every logged
 * line in the serial stream. Capped at ~5s so a wedged console cannot
 * stall the process forever. */
static void write_all_console(const char *buf, size_t n)
{
    size_t off = 0;
    int tries = 0;
    while (off < n && tries < 50) {
        ssize_t w = write(console_fd, buf + off, n - off);
        if (w > 0) {
            off += (size_t)w;
            continue;
        }
        if (w < 0 && errno != EAGAIN && errno != EINTR)
            break;
        struct pollfd pfd = { .fd = console_fd, .events = POLLOUT };
        (void)!poll(&pfd, 1, 100);
        tries++;
    }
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
    if (buf[n - 1] != '\n')
        buf[n++] = '\n';
    if (console_fd >= 0)
        write_all_console(buf, (size_t)n);
}

struct value {
    const char *key;
    char current[64];
};

/* The keys this daemon owns. Every other key is ignored on SET
 * (log + drop) — a writer that asks for a key it does not own is a
 * bug, not a crash. `ai.god_mode` is the God Mode mark (P2): the AI
 * daemon SETs it on/off as the mode changes, and the shell tray
 * reads it from the snapshot to show the GOD pill. `ai.relay` is
 * the relay mark (1b): `sevyn tailscale up/down/revoke` SETs it
 * on/off as the tailnet join changes, and the tray reads it to
 * show the RELAY pill. `ai.screen` is the screen-observation
 * mark (relay frames, R8/S2): the relay agent — not the daemon —
 * SETs it on when the first frame of a session is delivered and
 * off when the session ends, and the tray reads it to show the
 * red SCREEN pill. The agent talks to statusd directly over the
 * socket (the same fire-and-forget SET the daemon uses); the
 * daemon itself never touches this key. `ai.overlay` is the AI
 * sidebar mark (P9a): the shell's AI button SETs it "open" and the
 * overlay process SETs it "closed" when the sidebar closes; the
 * overlay reads it to know when to render, and the shell reads it
 * to hide the AI button while the sidebar is open. Both writers
 * talk to statusd directly over the socket (the host's
 * Sevyn.setStatus); the daemon itself never touches this key.
 * `notifications.*` is the notification system (overlay-owned store):
 * `unread` is the total unread count the shell reads for the dock
 * badge + bell dot; `center` is "open"/"closed" for the Notification
 * Center; `focus` is "on"/"off" for Focus mode; `post` carries a
 * developer-post id (the payload lives in the inbox file, never in
 * the value — values are 64 chars); `newestUnread` is the room id
 * of the newest unread message; `banner`/`bannerEngaged` are the
 * banner-visible / banner-engaged flags the shell's focus-restore
 * reads. `messages.openRoom` is the room the overlay asks Messages
 * to open; `shell.focusedApp` is the focused app id the shell
 * publishes (the overlay suppresses message banners while Messages
 * is focused); `store.downloadComplete` is the app id of a finished
 * Store download; `calls.activeCall` is the active call id for the
 * in-call dialog. `update.available` is the version sevyn-updated's
 * background check found (empty when none/unknown — the overlay
 * posts the tray notification once per version); `update.phase` is
 * its apply phase (idle|checking|downloading|verifying|installing|
 * esp-sync|restart-pending|failed). Both are SET by sevyn-updated
 * only. `volume.osd` / `brightness.osd` are the OSD
 * triggers (gap unit 30): the shell SETs "<pct>:<nonce>" on a
 * hardware-key step (never on a Control Center drag — the slider
 * already shows the value) and the overlay renders the pill. The
 * nonce makes a repeat step to the same value a fresh broadcast.
 * S4: `notifications.dismiss` is an item id (or "all:<appId>") the
 * CLI asks the overlay to remove; `notifications.badge` is
 * "<appId>:<count>" for the Dock per-app badge; `deeplink.pending`
 * is the app id a deep link was just queued for. */
static struct value values[] = {
    { "battery", "unknown" },
    { "battery.state", "unknown" },
    { "battery.ac", "unknown" },
    { "battery.time_remaining", "unknown" },
    { "battery.health", "unknown" },
    { "wifi", "unknown" },
    { "bluetooth", "unknown" },
    { "volume", "100" },
    { "brightness", "unknown" },
    { "ai.god_mode", "off" },
    { "ai.relay", "off" },
    { "ai.screen", "off" },
    { "ai.overlay", "closed" },
    { "notifications.unread", "0" },
    { "notifications.center", "closed" },
    { "notifications.focus", "off" },
    { "notifications.post", "" },
    { "notifications.newestUnread", "" },
    { "notifications.banner", "0" },
    { "notifications.bannerEngaged", "0" },
    { "notifications.dismiss", "" },
    { "notifications.badge", "" },
    { "deeplink.pending", "" },
    { "messages.openRoom", "" },
    { "shell.focusedApp", "" },
    { "store.downloadComplete", "" },
    { "calls.activeCall", "" },
    { "settings.section", "" },
    { "settings.changed", "" },
    { "music.miniplayer", "closed" },
    { "music.open", "closed" },
    { "update.available", "" },
    { "update.phase", "idle" },
    { "volume.osd", "" },
    { "brightness.osd", "" },
    { "time.timezone", "" },
    { "time.offset_minutes", "0" },
};
#define NVALUES (sizeof(values) / sizeof(values[0]))

struct client {
    int fd;
    bool subscribed;
    char buf[LINE_MAX];
    size_t len;
};

static struct client clients[MAX_CLIENTS];
static int nclients;

static struct value *find_value(const char *key)
{
    for (size_t i = 0; i < NVALUES; i++)
        if (strcmp(values[i].key, key) == 0)
            return &values[i];
    return NULL;
}

static void send_all_values(int fd)
{
    for (size_t i = 0; i < NVALUES; i++) {
        char line[128];
        int n = snprintf(line, sizeof(line), "STATUS %s %s\n", values[i].key, values[i].current);
        (void)!write(fd, line, (size_t)n);
    }
}

static void broadcast(const char *key, const char *val)
{
    char line[128];
    int n = snprintf(line, sizeof(line), "STATUS %s %s\n", key, val);
    for (int i = 0; i < nclients; i++) {
        if (clients[i].subscribed)
            (void)!write(clients[i].fd, line, (size_t)n);
    }
    log_line("STATUSD broadcast %s %s", key, val);
}

static void set_value(const char *key, const char *val)
{
    struct value *v = find_value(key);
    if (!v) {
        log_line("STATUSD ignoring unknown key %s", key);
        return;
    }
    if (strcmp(v->current, val) == 0)
        return;
    snprintf(v->current, sizeof(v->current), "%s", val);
    broadcast(key, val);
}

/* Read a small sysfs file into buf (no trailing newline). Returns false if
 * the file cannot be read. */
static bool read_sysfs(const char *path, char *buf, size_t cap)
{
    int fd = open(path, O_RDONLY);
    if (fd < 0)
        return false;
    ssize_t n = read(fd, buf, cap - 1);
    close(fd);
    if (n <= 0)
        return false;
    while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == ' '))
        n--;
    buf[n] = '\0';
    return true;
}

/* --- battery / AC (power_supply, enumerated by type) --- */

#define POWER_SUPPLY_DIR "/sys/class/power_supply"
#define POWER_SUPPLY_DIR_ENV "SEVYN_POWER_SUPPLY_DIR"
#define BATTERY_POLL_MS_ENV "SEVYN_BATTERY_POLL_MS"
#define BATTERY_POLL_MS_DEFAULT 30000

/* inotify state lives here because publish_battery() arms watches;
 * the watch table itself is defined with the sysfs watchers below. */
static int inotify_fd = -1;
static void add_watch(const char *path, const char *key);

static bool read_sysfs_ll(const char *path, long long *out)
{
    char buf[64];
    if (!read_sysfs(path, buf, sizeof(buf)))
        return false;
    char *end = NULL;
    long long v = strtoll(buf, &end, 10);
    if (end == buf)
        return false;
    *out = v;
    return true;
}

/* Re-read every power_supply entry and publish the battery keys.
 * Batteries are found by `type` == "Battery" (names vary: BAT0,
 * BATT, CMB0, ...), AC adapters by `type` == "Mains" (USB chargers
 * count as AC too). Multiple batteries aggregate: percent/health/
 * time come from the summed energy (or charge) counters when the
 * hardware exposes them, else the mean of `capacity`. Called at
 * startup, on inotify, and every BATTERY_POLL_MS_DEFAULT — the poll
 * is the fix for the frozen percentage (sysfs inotify does not fire
 * on kernel updates), and re-enumerating each time also picks up a
 * battery/adapter that appears after boot. The class dir and poll
 * interval are env-overridable for checks (fake tree precedent:
 * SEVYN_BACKLIGHT_DIR); production always uses the defaults. */
static void publish_battery(void)
{
    const char *class_dir = getenv(POWER_SUPPLY_DIR_ENV);
    if (!class_dir || !*class_dir)
        class_dir = POWER_SUPPLY_DIR;
    DIR *d = opendir(class_dir);
    if (!d)
        return; /* no power_supply class (QEMU): keys stay unknown */
    char names[32][256];
    int nnames = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL && nnames < 32) {
        if (ent->d_name[0] == '.')
            continue;
        snprintf(names[nnames], sizeof(names[nnames]), "%s", ent->d_name);
        nnames++;
    }
    closedir(d);
    /* Deterministic order (readdir order is not). */
    for (int i = 0; i < nnames; i++)
        for (int j = i + 1; j < nnames; j++)
            if (strcmp(names[j], names[i]) < 0) {
                char tmp[256];
                snprintf(tmp, sizeof(tmp), "%s", names[i]);
                snprintf(names[i], sizeof(names[i]), "%s", names[j]);
                snprintf(names[j], sizeof(names[j]), "%s", tmp);
            }

    int nbatt = 0, cap_sum = 0, cap_n = 0;
    long long energy_now = 0, energy_full = 0, energy_design = 0;
    long long charge_now = 0, charge_full = 0, charge_design = 0;
    long long power_uw = 0;    /* summed draw/charge rate, uW */
    long long current_ua = 0;  /* summed current, uA (charge path) */
    bool any_charging = false, any_discharging = false, all_full = true;
    bool any_not_charging = false;
    bool ac_seen = false, ac_on = false;

    for (int i = 0; i < nnames; i++) {
        char base[512], path[640], type[64];
        snprintf(base, sizeof(base), "%.200s/%.255s", class_dir, names[i]);
        snprintf(path, sizeof(path), "%s/type", base);
        if (!read_sysfs(path, type, sizeof(type)))
            continue;
        if (strcmp(type, "Mains") == 0 || strcmp(type, "USB") == 0) {
            long long online = 0;
            snprintf(path, sizeof(path), "%s/online", base);
            if (read_sysfs_ll(path, &online)) {
                ac_seen = true;
                if (online != 0)
                    ac_on = true;
                if (inotify_fd >= 0)
                    add_watch(path, "battery");
            }
            continue;
        }
        if (strcmp(type, "Battery") != 0)
            continue;
        long long present = 1;
        snprintf(path, sizeof(path), "%s/present", base);
        if (read_sysfs_ll(path, &present) && present == 0)
            continue; /* empty bay */
        nbatt++;
        long long v;
        snprintf(path, sizeof(path), "%s/capacity", base);
        if (read_sysfs_ll(path, &v)) {
            if (v < 0)
                v = 0;
            if (v > 100)
                v = 100;
            cap_sum += (int)v;
            cap_n++;
            if (inotify_fd >= 0)
                add_watch(path, "battery");
        }
        char status[64] = "";
        snprintf(path, sizeof(path), "%s/status", base);
        if (read_sysfs(path, status, sizeof(status)) && inotify_fd >= 0)
            add_watch(path, "battery");
        if (strcmp(status, "Charging") == 0) {
            any_charging = true;
            all_full = false;
        } else if (strcmp(status, "Discharging") == 0) {
            any_discharging = true;
            all_full = false;
        } else if (strcmp(status, "Full") == 0) {
            /* all_full stands */
        } else if (strcmp(status, "Not charging") == 0) {
            any_not_charging = true;
            all_full = false;
        } else {
            all_full = false;
        }
        snprintf(path, sizeof(path), "%s/energy_now", base);
        if (read_sysfs_ll(path, &v) && v >= 0)
            energy_now += v;
        snprintf(path, sizeof(path), "%s/energy_full", base);
        if (read_sysfs_ll(path, &v) && v > 0)
            energy_full += v;
        snprintf(path, sizeof(path), "%s/energy_full_design", base);
        if (read_sysfs_ll(path, &v) && v > 0)
            energy_design += v;
        snprintf(path, sizeof(path), "%s/charge_now", base);
        if (read_sysfs_ll(path, &v) && v >= 0)
            charge_now += v;
        snprintf(path, sizeof(path), "%s/charge_full", base);
        if (read_sysfs_ll(path, &v) && v > 0)
            charge_full += v;
        snprintf(path, sizeof(path), "%s/charge_full_design", base);
        if (read_sysfs_ll(path, &v) && v > 0)
            charge_design += v;
        long long rate = 0;
        snprintf(path, sizeof(path), "%s/power_now", base);
        if (read_sysfs_ll(path, &rate) && rate != 0) {
            power_uw += rate < 0 ? -rate : rate;
        } else {
            long long cur = 0, volt = 0;
            snprintf(path, sizeof(path), "%s/current_now", base);
            bool have_cur = read_sysfs_ll(path, &cur) && cur != 0;
            if (have_cur) {
                current_ua += cur < 0 ? -cur : cur;
                snprintf(path, sizeof(path), "%s/voltage_now", base);
                if (read_sysfs_ll(path, &volt) && volt > 0)
                    power_uw += (cur < 0 ? -cur : cur) * volt / 1000000;
            }
        }
    }

    if (nbatt == 0) {
        set_value("battery", "unknown");
        set_value("battery.state", "unknown");
        set_value("battery.time_remaining", "unknown");
        set_value("battery.health", "unknown");
        set_value("battery.ac", ac_seen ? (ac_on ? "on" : "off") : "unknown");
        return;
    }

    const char *state = any_charging ? "charging"
                        : any_discharging ? "discharging"
                        : all_full ? "full"
                        : any_not_charging ? "not-charging"
                                           : "unknown";
    set_value("battery.state", state);
    /* A charging/full battery implies AC even when the adapter has
     * no power_supply entry of its own. */
    if (!ac_seen && (any_charging || all_full || any_not_charging)) {
        ac_seen = true;
        ac_on = true;
    }
    set_value("battery.ac", ac_seen ? (ac_on ? "on" : "off") : "unknown");

    char out[32];
    long long pct = -1;
    if (energy_full > 0)
        pct = (energy_now * 100 + energy_full / 2) / energy_full;
    else if (charge_full > 0)
        pct = (charge_now * 100 + charge_full / 2) / charge_full;
    else if (cap_n > 0)
        pct = (cap_sum + cap_n / 2) / cap_n;
    if (pct >= 0) {
        if (pct > 100)
            pct = 100;
        snprintf(out, sizeof(out), "%lld", pct);
        set_value("battery", out);
    } else {
        set_value("battery", "unknown");
    }

    long long health = -1;
    if (energy_design > 0 && energy_full > 0)
        health = (energy_full * 100 + energy_design / 2) / energy_design;
    else if (charge_design > 0 && charge_full > 0)
        health = (charge_full * 100 + charge_design / 2) / charge_design;
    if (health >= 0) {
        if (health > 100)
            health = 100;
        snprintf(out, sizeof(out), "%lld", health);
        set_value("battery.health", out);
    } else {
        set_value("battery.health", "unknown");
    }

    /* Minutes to empty (discharging) or to full (charging). Energy
     * path: uWh / uW = hours. Charge path: uAh / uA = hours. No
     * rate from the hardware (or full/not-charging) is "unknown",
     * never a fabricated estimate. */
    long long minutes = -1;
    if (any_charging || any_discharging) {
        if (energy_full > 0 && power_uw > 0) {
            long long delta = any_charging ? energy_full - energy_now
                                           : energy_now;
            if (delta < 0)
                delta = 0;
            minutes = delta * 60 / power_uw;
        } else if (charge_full > 0 && current_ua > 0) {
            long long delta = any_charging ? charge_full - charge_now
                                           : charge_now;
            if (delta < 0)
                delta = 0;
            minutes = delta * 60 / current_ua;
        }
    }
    if (minutes >= 0 && minutes <= 10080) {
        snprintf(out, sizeof(out), "%lld", minutes);
        set_value("battery.time_remaining", out);
    } else {
        set_value("battery.time_remaining", "unknown");
    }
}

static int battery_poll_ms(void)
{
    const char *v = getenv(BATTERY_POLL_MS_ENV);
    if (v && *v) {
        long ms = strtol(v, NULL, 10);
        if (ms >= 50 && ms <= 3600000)
            return (int)ms;
    }
    return BATTERY_POLL_MS_DEFAULT;
}

/* --- brightness (gap unit 26) --- */

/* The internal panel backlight, owned here because statusd runs as
 * root and sysfs backlight writes need it (the SET_TIME trust
 * model). Scope is the internal panel only: external monitors keep
 * their own controls (DDC/CI is a follow-up unit if wanted), so on
 * a mirrored TV the brightness moves the laptop panel only.
 *
 * Defaults flagged in the PR (Kevon had not answered when this was
 * built): a 5% floor (0% is a black screen and SevynOS has no TTY
 * fallback to recover from it), and statusd persists the applied
 * percent and reapplies it at startup (sysfs resets on boot; the
 * shell reapplying would race shell start and flash). */
#define BRIGHTNESS_FLOOR_PCT 5
#define BACKLIGHT_CLASS_DIR "/sys/class/backlight"
#define BACKLIGHT_DIR_ENV "SEVYN_BACKLIGHT_DIR"
#define BRIGHTNESS_STATE_ENV "SEVYN_BRIGHTNESS_STATE"

static const char *BRIGHTNESS_STATE_PATHS[] = {
    "/var/lib/sevynos/brightness",
    "/data/sevynos/brightness",
    NULL,
};

static char backlight_brightness_path[512] = "";
static long backlight_max = 0;

static int brightness_pct_from_raw(long raw)
{
    if (backlight_max <= 0)
        return -1;
    long pct = (raw * 100 + backlight_max / 2) / backlight_max;
    if (pct < 0)
        pct = 0;
    if (pct > 100)
        pct = 100;
    return (int)pct;
}

/* Publish the percent the sysfs file currently reads. */
static void publish_brightness(void)
{
    char val[64];
    if (!backlight_brightness_path[0] ||
        !read_sysfs(backlight_brightness_path, val, sizeof(val)))
        return;
    int pct = brightness_pct_from_raw(strtol(val, NULL, 10));
    if (pct < 0)
        return;
    char out[16];
    snprintf(out, sizeof(out), "%d", pct);
    set_value("brightness", out);
}

static void persist_brightness(int pct)
{
    const char *override = getenv(BRIGHTNESS_STATE_ENV);
    if (override && *override) {
        FILE *f = fopen(override, "w");
        if (f) {
            fprintf(f, "%d\n", pct);
            (void)fclose(f);
        }
        return;
    }
    for (int i = 0; BRIGHTNESS_STATE_PATHS[i]; i++) {
        char dir[256];
        snprintf(dir, sizeof(dir), "%s", BRIGHTNESS_STATE_PATHS[i]);
        char *slash = strrchr(dir, '/');
        if (slash) {
            *slash = '\0';
            mkdir(dir, 0755);
        }
        FILE *f = fopen(BRIGHTNESS_STATE_PATHS[i], "w");
        if (f) {
            fprintf(f, "%d\n", pct);
            (void)fclose(f);
        }
    }
}

/* The persisted percent, or -1. The state env override (checks)
 * names one file; production reads the two persistence paths and
 * takes the first that parses (both are written together, so they
 * agree when both persist). */
static int read_persisted_brightness(void)
{
    const char *override = getenv(BRIGHTNESS_STATE_ENV);
    const char *paths[3] = { override, NULL, NULL };
    if (!override || !*override) {
        paths[0] = BRIGHTNESS_STATE_PATHS[0];
        paths[1] = BRIGHTNESS_STATE_PATHS[1];
    }
    for (int i = 0; paths[i]; i++) {
        FILE *f = fopen(paths[i], "r");
        if (!f)
            continue;
        char buf[64];
        bool ok = fgets(buf, sizeof(buf), f) != NULL;
        fclose(f);
        if (!ok)
            continue;
        char *end = NULL;
        long v = strtol(buf, &end, 10);
        if (end != buf && v >= 0 && v <= 100)
            return (int)v;
    }
    return -1;
}

/* Apply a percent (clamped to the floor..100) to the sysfs file,
 * publish + persist the percent actually applied. Returns the
 * applied percent, or -1 when there is no backlight / the write
 * failed. */
static int apply_brightness(int pct)
{
    if (!backlight_brightness_path[0] || backlight_max <= 0)
        return -1;
    if (pct < BRIGHTNESS_FLOOR_PCT)
        pct = BRIGHTNESS_FLOOR_PCT;
    if (pct > 100)
        pct = 100;
    long raw = (pct * backlight_max + 50) / 100;
    if (raw < 1)
        raw = 1;
    if (raw > backlight_max)
        raw = backlight_max;
    int fd = open(backlight_brightness_path, O_WRONLY);
    if (fd < 0) {
        log_line("STATUSD brightness write failed %s: %s",
                 backlight_brightness_path, strerror(errno));
        return -1;
    }
    char buf[32];
    int n = snprintf(buf, sizeof(buf), "%ld\n", raw);
    ssize_t w = write(fd, buf, (size_t)n);
    close(fd);
    if (w != n) {
        log_line("STATUSD brightness write failed %s: %s",
                 backlight_brightness_path, strerror(errno));
        return -1;
    }
    int applied = brightness_pct_from_raw(raw);
    publish_brightness();
    persist_brightness(applied);
    log_line("STATUSD brightness set %d%% (raw %ld/%ld)", applied, raw,
             backlight_max);
    return applied;
}

/* Probe the backlight class dir for the first device with a usable
 * max_brightness + brightness pair. The class dir is env-overridable
 * for checks (a fake backlight tree); production always probes
 * /sys/class/backlight. No device (QEMU) leaves the key "unknown". */
static void probe_backlight(void)
{
    const char *class_dir = getenv(BACKLIGHT_DIR_ENV);
    if (!class_dir || !*class_dir)
        class_dir = BACKLIGHT_CLASS_DIR;
    DIR *d = opendir(class_dir);
    if (!d) {
        log_line("STATUSD no backlight dir %s (%s); brightness unknown",
                 class_dir, strerror(errno));
        return;
    }
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.')
            continue;
        char max_path[512], bright_path[512], val[64];
        snprintf(max_path, sizeof(max_path), "%s/%s/max_brightness",
                 class_dir, ent->d_name);
        snprintf(bright_path, sizeof(bright_path), "%s/%s/brightness",
                 class_dir, ent->d_name);
        if (!read_sysfs(max_path, val, sizeof(val)))
            continue;
        long max = strtol(val, NULL, 10);
        if (max <= 0 || !read_sysfs(bright_path, val, sizeof(val)))
            continue;
        snprintf(backlight_brightness_path,
                 sizeof(backlight_brightness_path), "%s", bright_path);
        backlight_max = max;
        log_line("STATUSD backlight %s max=%ld", bright_path, max);
        break;
    }
    closedir(d);
    if (!backlight_brightness_path[0])
        log_line("STATUSD no usable backlight in %s; brightness unknown",
                 class_dir);
}

/* Startup: reapply the persisted percent (sysfs resets on boot),
 * else publish whatever the panel came up at. */
static void restore_brightness(void)
{
    if (!backlight_brightness_path[0])
        return;
    int persisted = read_persisted_brightness();
    if (persisted >= 0) {
        if (apply_brightness(persisted) >= 0)
            return;
    }
    publish_brightness();
}

/* --- sysfs watchers (inotify) --- */

struct watch {
    int wd;
    const char *key;      /* value this watch feeds */
    char path[512];       /* file being watched */
    const char *map_up;   /* sysfs text -> published value, or NULL (raw) */
};

static struct watch watches[32];
static int nwatches;

static void add_watch(const char *path, const char *key)
{
    if (nwatches >= (int)(sizeof(watches) / sizeof(watches[0])))
        return;
    /* publish_battery() re-arms on every re-read; one watch per path. */
    for (int i = 0; i < nwatches; i++)
        if (strcmp(watches[i].path, path) == 0)
            return;
    int wd = inotify_add_watch(inotify_fd, path, IN_MODIFY | IN_ATTRIB);
    if (wd < 0) {
        log_line("STATUSD watch failed %s: %s", path, strerror(errno));
        return;
    }
    watches[nwatches].wd = wd;
    watches[nwatches].key = key;
    snprintf(watches[nwatches].path, sizeof(watches[nwatches].path), "%s", path);
    nwatches++;
    log_line("STATUSD watching %s -> %s", path, key);
}

static void setup_sysfs_watches(void)
{
    inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (inotify_fd < 0)
        log_line("STATUSD inotify unavailable: %s (battery poll still runs)",
                 strerror(errno));
    /* Battery + AC: enumerated by type, published in full; the
     * 30 s re-read in main() is the reliable path (see header). */
    publish_battery();
    /* Brightness (gap unit 26): probe the backlight, publish the
     * current percent, and watch the sysfs file so an external
     * change (firmware keys, another writer) broadcasts too. The
     * persisted percent is reapplied after this (restore_brightness
     * in main) so the watch is already armed for our own write. */
    probe_backlight();
    if (backlight_brightness_path[0]) {
        publish_brightness();
        add_watch(backlight_brightness_path, "brightness");
    }
    /* Wifi: first wireless interface's operstate. The tray shows
     * "Wi-Fi" only for "on" (see StatusTray.tsx), so the raw
     * operstate is mapped onto the tray contract — "up" means
     * connected, anything else means off (same mapping as the
     * inotify handler below). */
    const char *ifs[] = { "wlan0", "wlp0s0", "wlp2s0", "wlan1", NULL };
    for (int i = 0; ifs[i]; i++) {
        char path[256];
        snprintf(path, sizeof(path), "/sys/class/net/%s/operstate", ifs[i]);
        struct stat st;
        if (stat(path, &st) == 0) {
            char val[64];
            if (read_sysfs(path, val, sizeof(val)))
                set_value("wifi", strcmp(val, "up") == 0 ? "on" : "off");
            add_watch(path, "wifi");
            break;
        }
    }
}

static void handle_inotify(void)
{
    char buf[4096];
    ssize_t n;
    while ((n = read(inotify_fd, buf, sizeof(buf))) > 0) {
        char *p = buf;
        while (p < buf + n) {
            struct inotify_event *ev = (struct inotify_event *)p;
            for (int i = 0; i < nwatches; i++) {
                if (watches[i].wd == ev->wd) {
                    char val[64];
                    if (!read_sysfs(watches[i].path, val, sizeof(val)))
                        break;
                    /* Wifi: the tray shows "Wi-Fi" only for the
                     * value "on" (see StatusTray.tsx), so the
                     * sysfs operstate is mapped onto the tray
                     * contract here — "up" means connected, anything
                     * else means off. The SET path stays raw (the
                     * M1 harness SETs "up" and asserts the
                     * broadcast verbatim). */
                    if (strcmp(watches[i].key, "battery") == 0)
                        publish_battery();
                    else if (strcmp(watches[i].key, "wifi") == 0)
                        set_value("wifi",
                                  strcmp(val, "up") == 0 ? "on" : "off");
                    else if (strcmp(watches[i].key, "brightness") == 0) {
                        /* The sysfs file holds raw units; the key
                         * publishes percent. Persist too, so a
                         * firmware-key change survives reboot the
                         * same way a SET_BRIGHTNESS does. */
                        int pct =
                            brightness_pct_from_raw(strtol(val, NULL, 10));
                        if (pct >= 0) {
                            char out[16];
                            snprintf(out, sizeof(out), "%d", pct);
                            set_value("brightness", out);
                            persist_brightness(pct);
                        }
                    } else
                        set_value(watches[i].key, val);
                }
            }
            p += sizeof(struct inotify_event) + ev->len;
        }
    }
}

/* --- system clock (SET_TIME / GET_TIME / SET_TIMEZONE) --- */

#define TIME_MIN_MS 1577836800000LL /* 2020-01-01T00:00:00Z */
#define TIME_MAX_MS 4102444800000LL /* 2100-01-01T00:00:00Z */
#define TIMEZONE_DIR "/usr/share/zoneinfo"
#define TIMEZONE_FILE "/etc/timezone"
#define LOCALTIME_PATH "/etc/localtime"
/* The persisted choice. /etc lives in the initramfs rootfs and is
 * rebuilt every boot, so a SET_TIMEZONE that only wrote /etc
 * reverted to UTC on reboot; /data is the persistent data disk
 * (statusd starts after its mount). The env overrides are for
 * checks only (the brightness-state precedent — a scratch tree
 * proves persist + startup reapply without touching the host's
 * /etc); production always uses the defaults. */
#define TIMEZONE_STATE_PATH "/data/sevynos/timezone"
#define TIMEZONE_DIR_ENV "SEVYN_TIMEZONE_DIR"
#define TIMEZONE_FILE_ENV "SEVYN_TIMEZONE_FILE"
#define LOCALTIME_PATH_ENV "SEVYN_LOCALTIME_PATH"
#define TIMEZONE_STATE_ENV "SEVYN_TIMEZONE_STATE"

static const char *env_or_default(const char *name, const char *fallback)
{
    const char *v = getenv(name);
    return (v && *v) ? v : fallback;
}

/* Last-known-time persistence. Installed systems persist
 * /var/lib/sevynos on the rootfs; .img systems run the rootfs from
 * initramfs, so /data (the persistent data disk) is the path that
 * survives a reboot there. Both are written, newest wins on read. */
static const char *LAST_KNOWN_TIME_PATHS[] = {
    "/var/lib/sevynos/last-known-time",
    "/data/sevynos/last-known-time",
    NULL,
};

static struct {
    long long last_sync_ms; /* 0 = no sync yet this boot */
    long long offset_ms;
    char source[32];
    char rtc[16]; /* "unknown" | "ok" | "unavailable" | "failed" */
    long long restored_ms; /* 0 = no restore this boot */
} time_state = { 0, 0, "none", "unknown", 0 };

static long long now_ms(void)
{
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0)
        return 0;
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* RTC_SET_TIME on /dev/rtc0 (UTC — the kernel's convention).
 * Returns 0 on success, 1 when there is no RTC device, -1 on any
 * other failure. Never fatal: a missing RTC just means the hardware
 * clock keeps its (possibly wrong) value until NTP corrects the
 * system clock again. */
static int write_rtc(long long epoch_ms)
{
    int fd = open("/dev/rtc0", O_RDWR);
    if (fd < 0)
        return 1;
    time_t s = (time_t)(epoch_ms / 1000);
    struct tm tmv;
    if (gmtime_r(&s, &tmv) == NULL) {
        close(fd);
        return -1;
    }
    struct rtc_time rt;
    memset(&rt, 0, sizeof(rt));
    rt.tm_sec = tmv.tm_sec;
    rt.tm_min = tmv.tm_min;
    rt.tm_hour = tmv.tm_hour;
    rt.tm_mday = tmv.tm_mday;
    rt.tm_mon = tmv.tm_mon;
    rt.tm_year = tmv.tm_year;
    rt.tm_wday = tmv.tm_wday;
    rt.tm_yday = tmv.tm_yday;
    rt.tm_isdst = 0;
    int rc = ioctl(fd, RTC_SET_TIME, &rt);
    close(fd);
    return rc == 0 ? 0 : -1;
}

/* Set the system clock + RTC from an in-range epoch-ms value.
 * Returns 0 on success, -1 when clock_settime itself failed (an
 * RTC failure does not fail it — the system clock is what matters). */
static int apply_system_time(long long epoch_ms)
{
    struct timespec ts;
    ts.tv_sec = (time_t)(epoch_ms / 1000);
    ts.tv_nsec = (long)(epoch_ms % 1000) * 1000000L;
    if (clock_settime(CLOCK_REALTIME, &ts) != 0)
        return -1;
    int rtc = write_rtc(epoch_ms);
    snprintf(time_state.rtc, sizeof(time_state.rtc), "%s",
             rtc == 0 ? "ok" : rtc == 1 ? "unavailable" : "failed");
    return 0;
}

/* Write one last-known-time file (best effort). A missing or
 * unwritable path is not an error — the other path may persist. */
static void write_last_known_time_one(const char *path, long long epoch_ms)
{
    char dir[256];
    snprintf(dir, sizeof(dir), "%s", path);
    char *slash = strrchr(dir, '/');
    if (slash) {
        *slash = '\0';
        mkdir(dir, 0755);
    }
    FILE *f = fopen(path, "w");
    if (!f)
        return;
    fprintf(f, "%lld\n", epoch_ms);
    (void)fclose(f);
}

static void persist_last_known_time(long long epoch_ms)
{
    for (int i = 0; LAST_KNOWN_TIME_PATHS[i]; i++)
        write_last_known_time_one(LAST_KNOWN_TIME_PATHS[i], epoch_ms);
}

static bool read_last_known_time_one(const char *path, long long *out)
{
    FILE *f = fopen(path, "r");
    if (!f)
        return false;
    char buf[64];
    if (!fgets(buf, sizeof(buf), f)) {
        fclose(f);
        return false;
    }
    fclose(f);
    char *end = NULL;
    long long v = strtoll(buf, &end, 10);
    if (end == buf || v < TIME_MIN_MS || v > TIME_MAX_MS)
        return false;
    *out = v;
    return true;
}

/* Newest persisted last-known time across the paths, or 0. */
static long long read_last_known_time(void)
{
    long long best = 0;
    for (int i = 0; LAST_KNOWN_TIME_PATHS[i]; i++) {
        long long v = 0;
        if (read_last_known_time_one(LAST_KNOWN_TIME_PATHS[i], &v) && v > best)
            best = v;
    }
    return best;
}

/* Dead-RTC-battery mask: at startup, when the persisted last-known
 * time is newer than the current clock (a CMOS RTC that reads 2010
 * after a dead battery, say), adopt it. The clock is still wrong by
 * the powered-off interval, but it is years closer than 2010 — and
 * NTP on network-up corrects the rest. Never moves the clock
 * backwards. */
static void restore_last_known_time(void)
{
    long long known = read_last_known_time();
    if (known == 0)
        return;
    long long cur = now_ms();
    if (known <= cur) {
        log_line("STATUSD last-known time %lld not newer than clock %lld; keeping clock",
                 known, cur);
        return;
    }
    if (apply_system_time(known) != 0) {
        log_line("STATUSD last-known time restore failed: %s", strerror(errno));
        return;
    }
    time_state.restored_ms = known;
    log_line("STATUSD clock restored from last-known time %lld (was %lld)",
             known, cur);
}

/* Reply one line to a single client (time verbs only — the old
 * SET/GET/POWEROFF/REBOOT verbs stay fire-and-forget). A negative fd
 * means "no reply channel" (the host control serial is read-only),
 * so the verb still applies, silently. */
static void send_reply(int fd, const char *fmt, ...)
{
    if (fd < 0)
        return;
    char buf[512];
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
    (void)!write(fd, buf, (size_t)n);
}

static void handle_set_time(const char *line, int reply_fd)
{
    char epoch_s[64] = "", offset_s[64] = "", source[32] = "";
    int n = sscanf(line, "%*s %63s %63s %31s", epoch_s, offset_s, source);
    if (n < 1) {
        send_reply(reply_fd, "ERR usage: SET_TIME <epoch-ms> [offset-ms] [source]");
        return;
    }
    char *end = NULL;
    long long epoch_ms = strtoll(epoch_s, &end, 10);
    if (end == epoch_s || *end != '\0' || epoch_ms < TIME_MIN_MS ||
        epoch_ms > TIME_MAX_MS) {
        send_reply(reply_fd, "ERR invalid epoch-ms");
        return;
    }
    long long offset_ms = 0;
    if (n >= 2) {
        offset_ms = strtoll(offset_s, &end, 10);
        if (end == offset_s || *end != '\0' || offset_ms < -86400000LL ||
            offset_ms > 86400000LL) {
            send_reply(reply_fd, "ERR invalid offset-ms");
            return;
        }
    }
    const char *src = "manual";
    if (n >= 3) {
        /* The token is single-word by construction; restrict the
         * charset so the recorded source can never carry
         * log-breaking bytes. */
        bool ok = source[0] != '\0';
        for (const char *p = source; *p; p++) {
            char c = *p;
            if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                  (c >= '0' && c <= '9') || c == '_' || c == '-' ||
                  c == '.' || c == ':'))
                ok = false;
        }
        if (!ok) {
            send_reply(reply_fd, "ERR invalid source");
            return;
        }
        src = source;
    }
    if (apply_system_time(epoch_ms) != 0) {
        send_reply(reply_fd, "ERR clock_settime failed: %s", strerror(errno));
        log_line("STATUSD SET_TIME %lld failed: %s", epoch_ms, strerror(errno));
        return;
    }
    time_state.last_sync_ms = now_ms();
    time_state.offset_ms = offset_ms;
    snprintf(time_state.source, sizeof(time_state.source), "%s", src);
    persist_last_known_time(epoch_ms);
    log_line("STATUSD time set to %lld (offset %lld ms, source %s, rtc %s)",
             epoch_ms, offset_ms, src, time_state.rtc);
    send_reply(reply_fd, "OK %lld", epoch_ms);
}

static void handle_get_time(int reply_fd)
{
    send_reply(reply_fd,
               "TIME now_ms=%lld last_sync_ms=%lld offset_ms=%lld source=%s rtc=%s restored_ms=%lld",
               now_ms(), time_state.last_sync_ms, time_state.offset_ms,
               time_state.source, time_state.rtc, time_state.restored_ms);
}

/* IANA name: two or three '/'-separated components of [A-Za-z0-9_+-].
 * Same shape LinuxTimeService.setTimezone enforces (the ".."
 * rejection there is subsumed here — '.' is not in the charset).
 * Single-component names ("UTC") are invalid, matching the service. */
static bool valid_timezone(const char *tz)
{
    if (!tz || !*tz || strlen(tz) > 64)
        return false;
    if (tz[0] == '/' || tz[strlen(tz) - 1] == '/')
        return false;
    int components = 1;
    bool last_slash = false;
    for (const char *p = tz; *p; p++) {
        char c = *p;
        if (c == '/') {
            if (last_slash)
                return false;
            last_slash = true;
            if (++components > 3)
                return false;
            continue;
        }
        last_slash = false;
        bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                  (c >= '0' && c <= '9') || c == '_' || c == '+' || c == '-';
        if (!ok)
            return false;
    }
    return components >= 2;
}

/* Persist the applied choice to /data/sevynos/timezone so it
 * survives reboot (best effort, like the last-known-time and
 * brightness state: the zone is already applied for this boot, so
 * a missing/unwritable /data is logged, not an ERR — but it is
 * logged loudly, never silently dropped). */
static void persist_timezone(const char *tz)
{
    const char *path = env_or_default(TIMEZONE_STATE_ENV, TIMEZONE_STATE_PATH);
    char dir[256];
    snprintf(dir, sizeof(dir), "%s", path);
    char *slash = strrchr(dir, '/');
    if (slash && slash != dir) {
        *slash = '\0';
        mkdir(dir, 0755);
    }
    FILE *f = fopen(path, "w");
    if (!f) {
        log_line("STATUSD timezone persist failed %s: %s (choice will not survive reboot)",
                 path, strerror(errno));
        return;
    }
    fprintf(f, "%s\n", tz);
    if (fclose(f) != 0)
        log_line("STATUSD timezone persist failed %s (choice will not survive reboot)",
                 path);
}

static char current_timezone[64] = "";
static void publish_timezone(void)
{
    if (!*current_timezone)
        return;
    /* Offset for the shell clock: JS Date in the shell process
     * caches the launch-time zone (UTC), so /etc/localtime changes
     * never repainted the top bar. statusd owns the zone and
     * publishes name + current UTC offset; the shell renders
     * now+offset with UTC getters and repaints on this broadcast. */
    char tzbuf[320];
    snprintf(tzbuf, sizeof(tzbuf), ":%s/%s",
             env_or_default(TIMEZONE_DIR_ENV, TIMEZONE_DIR),
             current_timezone);
    setenv("TZ", tzbuf, 1);
    tzset();
    time_t now = time(NULL);
    struct tm tmv;
    localtime_r(&now, &tmv);
    char off[16];
    snprintf(off, sizeof(off), "%ld", (long)(tmv.tm_gmtoff / 60));
    set_value("time.timezone", current_timezone);
    set_value("time.offset_minutes", off);
}

static int apply_timezone_persist(const char *tz, bool persist,
                                  char *err, size_t errcap)
{
    if (!valid_timezone(tz)) {
        snprintf(err, errcap, "invalid timezone");
        return -1;
    }
    const char *tzdir = env_or_default(TIMEZONE_DIR_ENV, TIMEZONE_DIR);
    const char *tzfile = env_or_default(TIMEZONE_FILE_ENV, TIMEZONE_FILE);
    const char *localtime = env_or_default(LOCALTIME_PATH_ENV, LOCALTIME_PATH);
    char zoneinfo[256];
    snprintf(zoneinfo, sizeof(zoneinfo), "%s/%s", tzdir, tz);
    struct stat st;
    if (stat(zoneinfo, &st) != 0 || !S_ISREG(st.st_mode)) {
        snprintf(err, errcap, "unknown timezone");
        return -1;
    }
    FILE *f = fopen(tzfile, "w");
    if (!f) {
        snprintf(err, errcap, "cannot write %s: %s", tzfile, strerror(errno));
        return -1;
    }
    fprintf(f, "%s\n", tz);
    if (fclose(f) != 0) {
        snprintf(err, errcap, "cannot write %s", tzfile);
        return -1;
    }
    unlink(localtime);
    if (symlink(zoneinfo, localtime) != 0) {
        snprintf(err, errcap, "cannot link %s: %s", localtime, strerror(errno));
        return -1;
    }
    if (persist)
        persist_timezone(tz);
    snprintf(current_timezone, sizeof(current_timezone), "%s", tz);
    publish_timezone();
    return 0;
}

static int apply_timezone(const char *tz, char *err, size_t errcap)
{
    return apply_timezone_persist(tz, true, err, errcap);
}

/* Startup: reapply the persisted timezone. /etc/timezone +
 * /etc/localtime live in the initramfs rootfs and reset every
 * boot; the choice on /data is the durable one. No persisted
 * choice (first boot) leaves the image default alone; an
 * unreadable/invalid persisted value is logged and ignored, never
 * fatal. */
static bool read_trimmed_file(const char *path, char *out, size_t cap)
{
    FILE *f = fopen(path, "r");
    if (!f)
        return false;
    bool ok = fgets(out, (int)cap, f) != NULL;
    fclose(f);
    if (!ok)
        return false;
    size_t len = strlen(out);
    while (len > 0 && (out[len - 1] == '\n' || out[len - 1] == '\r' ||
                       out[len - 1] == ' ' || out[len - 1] == '\t'))
        out[--len] = '\0';
    return *out != '\0';
}

/* settings.json is flat "key":"value" pairs written by the sevyn
 * CLI; extract one string value without a JSON parser. */
static bool settings_json_string(const char *path, const char *key,
                                 char *out, size_t cap)
{
    FILE *f = fopen(path, "r");
    if (!f)
        return false;
    static char buf[16384];
    size_t n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[n] = '\0';
    char needle[80];
    snprintf(needle, sizeof(needle), "\"%s\"", key);
    const char *p = strstr(buf, needle);
    if (!p)
        return false;
    p = strchr(p + strlen(needle), ':');
    if (!p)
        return false;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p != '"')
        return false;
    p++;
    size_t i = 0;
    while (p[i] && p[i] != '"' && i + 1 < cap) {
        out[i] = p[i];
        i++;
    }
    out[i] = '\0';
    return p[i] == '"' && i > 0;
}

static const char *region_provisional_timezone(const char *region)
{
    static const struct { const char *region, *tz; } map[] = {
        { "US", "America/New_York" }, { "CA", "America/Toronto" },
        { "JM", "America/Jamaica" },  { "GB", "Europe/London" },
        { "IE", "Europe/Dublin" },    { "DE", "Europe/Berlin" },
        { "FR", "Europe/Paris" },     { "AU", "Australia/Sydney" },
        { "NZ", "Pacific/Auckland" }, { "JP", "Asia/Tokyo" },
        { "IN", "Asia/Kolkata" },     { "BR", "America/Sao_Paulo" },
        { "MX", "America/Mexico_City" },
    };
    for (size_t i = 0; i < sizeof(map) / sizeof(map[0]); i++)
        if (strcmp(region, map[i].region) == 0)
            return map[i].tz;
    return NULL;
}

/* Startup fallback chain: persisted choice -> settings.json
 * timezone (non-UTC) -> region-derived provisional (applied, NOT
 * persisted as a user choice). Before this, no persisted choice
 * left the clock on UTC forever even after Settings was set. */
static void restore_timezone(void)
{
    char tz[64] = "";
    char err[128];
    const char *path = env_or_default(TIMEZONE_STATE_ENV, TIMEZONE_STATE_PATH);
    if (read_trimmed_file(path, tz, sizeof(tz)) &&
        apply_timezone(tz, err, sizeof(err)) == 0) {
        log_line("STATUSD timezone restored from %s: %s", path, tz);
        return;
    }
    const char *settings = env_or_default("SEVYN_SETTINGS_PATH",
                                          "/data/settings.json");
    if (settings_json_string(settings, "timezone", tz, sizeof(tz)) &&
        strcmp(tz, "UTC") != 0 &&
        apply_timezone(tz, err, sizeof(err)) == 0) {
        log_line("STATUSD timezone restored from settings.json: %s", tz);
        return;
    }
    char region[16] = "";
    if (settings_json_string(settings, "region", region, sizeof(region))) {
        const char *prov = region_provisional_timezone(region);
        if (prov && apply_timezone_persist(prov, false, err, sizeof(err)) == 0) {
            log_line("STATUSD timezone provisional from region %s: %s "
                     "(not persisted)", region, prov);
            return;
        }
    }
    log_line("STATUSD no timezone choice found; clock stays UTC");
}

static void handle_set_timezone(const char *line, int reply_fd)
{
    char tz[64] = "";
    if (sscanf(line, "%*s %63s", tz) != 1) {
        send_reply(reply_fd, "ERR usage: SET_TIMEZONE <tz>");
        return;
    }
    char err[128];
    if (apply_timezone(tz, err, sizeof(err)) != 0) {
        send_reply(reply_fd, "ERR %s", err);
        return;
    }
    log_line("STATUSD timezone set to %s", tz);
    send_reply(reply_fd, "OK %s", tz);
}

/* SET_BRIGHTNESS <0..100> (gap unit 26): the privileged backlight
 * write. Replies OK <applied-pct> / ERR <reason> to the requesting
 * client only, like the time verbs. */
static void handle_set_brightness(const char *line, int reply_fd)
{
    char pct_s[64] = "";
    if (sscanf(line, "%*s %63s", pct_s) != 1) {
        send_reply(reply_fd, "ERR usage: SET_BRIGHTNESS <0..100>");
        return;
    }
    char *end = NULL;
    long pct = strtol(pct_s, &end, 10);
    if (end == pct_s || *end != '\0' || pct < 0 || pct > 100) {
        send_reply(reply_fd, "ERR invalid brightness");
        return;
    }
    if (!backlight_brightness_path[0]) {
        send_reply(reply_fd, "ERR no-backlight");
        return;
    }
    int applied = apply_brightness((int)pct);
    if (applied < 0) {
        send_reply(reply_fd, "ERR brightness write failed");
        return;
    }
    send_reply(reply_fd, "OK %d", applied);
}

/* --- command handling --- */

/* Poweroff / reboot: ask init (PID 1) to do the clean teardown, and
 * fall back to the legacy direct reboot when this image's init has
 * no trap. The init trap (M9 image) stops the daemons, syncs,
 * unmounts /data, then powers off or reboots for real; it writes
 * /run/sevyn-power-teardown first, so this wait (up to ~5 s) tells
 * the two apart. Older images ignore the signal (PID 1 only
 * delivers signals it has a handler for), so without the fallback
 * their harness POWEROFF would hang instead of powering off. */
static void request_power(const char *action)
{
    FILE *f = fopen("/run/sevyn-power-action", "w");
    if (f) {
        fprintf(f, "%s\n", action);
        fclose(f);
    }
    log_line("STATUSD power %s requested (init trap)", action);
    kill(1, SIGTERM);
    for (int i = 0; i < 50; i++) {
        struct stat st;
        if (stat("/run/sevyn-power-teardown", &st) == 0) {
            log_line("STATUSD init teardown in progress; exiting");
            _exit(0);
        }
        struct timespec ts = { 0, 100 * 1000 * 1000 };
        nanosleep(&ts, NULL);
    }
    log_line("STATUSD no init trap answered; direct %s", action);
    sync();
    reboot(strcmp(action, "reboot") == 0 ? RB_AUTOBOOT : RB_POWER_OFF);
    _exit(0);
}

static void handle_command(const char *line, int reply_fd)
{
    char cmd[32], key[64], val[64];
    if (sscanf(line, "%31s %63s %63s", cmd, key, val) < 1)
        return;
    if (strcmp(cmd, "SET") == 0) {
        /* SET <key> with no value clears the key (update.available
         * is empty when no update is waiting). Brightness is
         * daemon-owned hardware state (gap unit 26): a plain SET
         * would desync the key from the panel, so it is refused —
         * SET_BRIGHTNESS is the only write. */
        int fields = sscanf(line, "%*s %63s %63s", key, val);
        if (strcmp(key, "brightness") == 0) {
            log_line("STATUSD ignoring SET brightness (use SET_BRIGHTNESS)");
        } else if (strcmp(key, "battery") == 0 ||
                   strncmp(key, "battery.", 8) == 0 ||
                   strncmp(key, "time.", 5) == 0) {
            /* Daemon-owned hardware state, like brightness: the
             * 30 s re-read would overwrite a SET anyway. */
            log_line("STATUSD ignoring SET %s (daemon-owned)", key);
        } else if (fields == 2) {
            log_line("STATUSD SET %s %s", key, val);
            set_value(key, val);
        } else if (fields == 1) {
            log_line("STATUSD SET %s", key);
            set_value(key, "");
        }
    } else if (strcmp(cmd, "SET_BRIGHTNESS") == 0) {
        handle_set_brightness(line, reply_fd);
    } else if (strcmp(cmd, "SET_TIME") == 0) {
        handle_set_time(line, reply_fd);
    } else if (strcmp(cmd, "GET_TIME") == 0) {
        handle_get_time(reply_fd);
    } else if (strcmp(cmd, "SET_TIMEZONE") == 0) {
        handle_set_timezone(line, reply_fd);
    } else if (strcmp(cmd, "POWEROFF") == 0) {
        request_power("poweroff");
    } else if (strcmp(cmd, "REBOOT") == 0) {
        request_power("reboot");
    }
}

static void handle_client_line(struct client *c, const char *line)
{
    if (strncmp(line, "SUBSCRIBE", 9) == 0) {
        c->subscribed = true;
        send_all_values(c->fd);
        log_line("STATUSD subscriber added");
    } else if (strcmp(line, "GET") == 0) {
        /* Exact match: the prefix form would swallow GET_TIME. */
        send_all_values(c->fd);
    } else {
        handle_command(line, c->fd);
    }
}

/* Feed bytes into a client's line buffer; complete lines are handled. */
static bool feed_client(struct client *c, const char *data, ssize_t n)
{
    for (ssize_t i = 0; i < n; i++) {
        char ch = data[i];
        if (ch == '\n') {
            c->buf[c->len] = '\0';
            handle_client_line(c, c->buf);
            c->len = 0;
        } else if (c->len < sizeof(c->buf) - 1) {
            c->buf[c->len++] = ch;
        }
    }
    return true;
}

static void remove_client(int idx)
{
    close(clients[idx].fd);
    clients[idx] = clients[--nclients];
}

int main(void)
{
    console_fd = open("/dev/console", O_WRONLY | O_NONBLOCK);
    signal(SIGPIPE, SIG_IGN);

    int listen_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (listen_fd < 0) {
        log_line("STATUSD error: socket: %s", strerror(errno));
        return 1;
    }
    /* Socket path override for checks: the M10 `sevyn comms
     * [--socket <path>]` precedent — a second daemon on a scratch
     * socket lets the host-side harness (test-statusd-time.py)
     * drive the real daemon without root. Production always uses
     * the default. */
    const char *sock_path = getenv(SOCK_PATH_ENV);
    if (!sock_path || !*sock_path)
        sock_path = SOCK_PATH;
    unlink(sock_path);
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", sock_path);
    if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        log_line("STATUSD error: bind: %s", strerror(errno));
        return 1;
    }
    if (listen(listen_fd, 8) < 0) {
        log_line("STATUSD error: listen: %s", strerror(errno));
        return 1;
    }

    /* Host control serial (QEMU second serial port). Optional. */
    int ctl_fd = open(CTL_TTY, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (ctl_fd < 0)
        log_line("STATUSD no control tty %s (%s) — host injection unavailable",
                 CTL_TTY, strerror(errno));
    else
        log_line("STATUSD control tty %s open", CTL_TTY);

    setup_sysfs_watches();
    restore_last_known_time();
    restore_timezone();
    restore_brightness();
    log_line("STATUSD READY socket=%s battery=%s battery.state=%s wifi=%s volume=%s brightness=%s",
             sock_path, find_value("battery")->current,
             find_value("battery.state")->current, find_value("wifi")->current,
             find_value("volume")->current, find_value("brightness")->current);

    char ctl_buf[LINE_MAX];
    size_t ctl_len = 0;

    for (;;) {
        struct pollfd fds[2 + MAX_CLIENTS];
        int nfds = 0;
        fds[nfds].fd = listen_fd;
        fds[nfds].events = POLLIN;
        nfds++;
        if (ctl_fd >= 0) {
            fds[nfds].fd = ctl_fd;
            fds[nfds].events = POLLIN;
            nfds++;
        }
        int base = nfds;
        for (int i = 0; i < nclients; i++) {
            fds[nfds].fd = clients[i].fd;
            fds[nfds].events = POLLIN;
            nfds++;
        }
        int inotify_slot = -1;
        if (inotify_fd >= 0) {
            inotify_slot = nfds;
            fds[nfds].fd = inotify_fd;
            fds[nfds].events = POLLIN;
            nfds++;
        }
        int r = poll(fds, (nfds_t)nfds, battery_poll_ms());
        if (r < 0) {
            if (errno == EINTR)
                continue;
            log_line("STATUSD poll error: %s", strerror(errno));
            return 1;
        }
        if (r == 0) {
            /* Battery re-read (30 s): sysfs inotify does not fire
             * on kernel power-supply updates, so this poll is what
             * keeps the percentage/state/time live. set_value()
             * broadcasts only on change. */
            publish_battery();
            publish_timezone();
            continue;
        }
        if (fds[0].revents & POLLIN) {
            for (;;) {
                int fd = accept4(listen_fd, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
                if (fd < 0)
                    break;
                if (nclients >= MAX_CLIENTS) {
                    close(fd);
                    continue;
                }
                clients[nclients].fd = fd;
                clients[nclients].subscribed = false;
                clients[nclients].len = 0;
                nclients++;
            }
        }
        if (ctl_fd >= 0 && nfds > 1 && (fds[1].revents & (POLLIN | POLLHUP))) {
            char tmp[256];
            ssize_t n = read(ctl_fd, tmp, sizeof(tmp));
            if (n == 0) {
                /* Host closed the control serial; stop watching it. */
                close(ctl_fd);
                ctl_fd = -1;
            } else if (n > 0) {
                for (ssize_t i = 0; i < n; i++) {
                    char ch = tmp[i];
                    if (ch == '\n') {
                        ctl_buf[ctl_len] = '\0';
                        handle_command(ctl_buf, -1);
                        ctl_len = 0;
                    } else if (ctl_len < sizeof(ctl_buf) - 1) {
                        ctl_buf[ctl_len++] = ch;
                    }
                }
            }
        }
        if (inotify_slot >= 0 && (fds[inotify_slot].revents & POLLIN))
            handle_inotify();
        for (int i = 0; i < nclients; i++) {
            short rev = fds[base + i].revents;
            if (rev & (POLLIN | POLLHUP | POLLERR)) {
                char tmp[256];
                ssize_t n = read(clients[i].fd, tmp, sizeof(tmp));
                if (n <= 0) {
                    remove_client(i);
                    i--;
                } else {
                    feed_client(&clients[i], tmp, n);
                }
            }
        }
    }
}
