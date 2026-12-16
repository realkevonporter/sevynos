/* SevynOS v2 — USB mount daemon (sevyn-mountd).
 *
 * The missing half of USB support. PR #147 ported the listing + eject
 * half (Files' Devices sidebar, `sevyn files volumes`, `sevyn files
 * eject`), but nothing ever mounts a stick on insert: the kernel sees
 * it and udev creates /dev/sdX1, and then nothing happens, because
 * `sevyn files volumes` only reports what is ALREADY mounted. This
 * daemon closes that gap:
 *
 *   - polls /sys/block every 2 s (plus an initial scan, so a stick
 *     inserted before boot is mounted) for partitions of devices
 *     whose /sys/block/<dev>/removable == 1,
 *   - mounts each one under /media/<sanitized-label> (unlabeled ->
 *     "usb"; collisions -> -2, -3, ...), so it shows up in
 *     `sevyn files volumes` and in Files' Devices sidebar,
 *   - reads the label + fstype from /usr/sbin/blkid (already in the
 *     image; the init uses it for the data disk). Supported fstypes:
 *     vfat, exfat, ntfs3, ext4. An unknown/missing type is probed in
 *     that order; an unsupported type is logged once and never retried
 *     until the device is re-inserted.
 *
 * System partitions are NEVER automounted (2026-12-15 ESP-busy
 * fix): every partition of the boot disk (named by init's
 * /run/sevyn-boot-mode data_dev= pin, or by the device mounted on
 * /data), and any partition labelled SEVYNESP / SEVYN_DATA on any
 * disk. Automounting the boot stick's ESP read-write under /media
 * made the installer's read-only mount of the same vfat device fail
 * EBUSY ("Device or resource busy"), so the verified-source check
 * refused every install; automounting SEVYN_DATA read-write also
 * broke Try mode's "writes nothing" promise. The installer also
 * reuses an existing mount read-only as a fallback, so a stick
 * mounted by an older daemon no longer blocks the install either.
 *
 * Mount flags are MS_NODEV|MS_NOSUID|MS_RELATIME, data
 * "iocharset=utf8" for vfat/exfat/ntfs3. A mount is tried read-write
 * first, then read-only, so a dirty NTFS or a write-protected stick is
 * still readable.
 *
 * Eject memory: a partition that was mounted and then disappears from
 * /proc/mounts (the user ran `sevyn files eject`) is NOT re-mounted
 * until the device is removed (its /sys/block entry vanishes) and
 * re-inserted. The table is in-memory; a daemon restart re-mounts a
 * still-inserted stick, which is the correct post-reboot behaviour.
 * Stale empty dirs under /media (left after an eject) are removed.
 *
 * Polling, not a libudev monitor: the loader binaries are compiled
 * with host gcc and no --sysroot, so a -ludev link would need host
 * libudev-dev, which is not in the image build's required-tools list.
 * Polling /sys/block is pure libc and 2 s is imperceptible for a
 * human plugging in a stick. Single-threaded poll loop, no threads
 * (same shape as sevyn-appd).
 *
 * If the daemon dies, mounted sticks stay mounted (mounts are kernel
 * state); on restart it re-discovers them as already-mounted.
 *
 * Modes: default daemon; --once (single scan, then exit); --dry-run
 * (log what would be mounted, without mounting); --selftest (internal
 * unit checks, built with -DMOUNTD_SELFTEST). Paths are overridable
 * by env for testing: SEVYN_MOUNTD_SYSFS, SEVYN_MOUNTD_MOUNTS,
 * SEVYN_MOUNTD_MEDIA, SEVYN_MOUNTD_BLKID, SEVYN_MOUNTD_POLL_MS,
 * SEVYN_BOOT_MARKER (init's boot-mode marker, same override the
 * installer uses).
 * Logs "MOUNTD ..." lines to stderr; the init redirects to
 * /data/logs/mountd.log.
 */

#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#define POLL_MS_DEFAULT 2000
#define FAILED_RETRY_S 30
#define MAX_LABEL 64
#define MAX_ENTRIES 64
#define MAX_MOUNTS 128
#define MAX_CANDIDATES 64

static const char *env_or(const char *name, const char *def)
{
    const char *v = getenv(name);
    return v && *v ? v : def;
}

static const char *sysfs_root(void)
{
    return env_or("SEVYN_MOUNTD_SYSFS", "/sys");
}

static const char *mounts_path(void)
{
    return env_or("SEVYN_MOUNTD_MOUNTS", "/proc/mounts");
}

static const char *media_root(void)
{
    return env_or("SEVYN_MOUNTD_MEDIA", "/media");
}

static const char *blkid_path(void)
{
    return env_or("SEVYN_MOUNTD_BLKID", "/usr/sbin/blkid");
}

static long poll_ms(void)
{
    const char *v = getenv("SEVYN_MOUNTD_POLL_MS");
    if (!v || !*v)
        return POLL_MS_DEFAULT;
    long ms = strtol(v, NULL, 10);
    return ms > 0 ? ms : POLL_MS_DEFAULT;
}

static void log_line(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    fputs("MOUNTD ", stderr);
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    fflush(stderr);
    va_end(ap);
}

/* Read a small file, strip trailing whitespace. Returns 0 or -1. */
static int read_file_trim(const char *path, char *out, size_t out_size)
{
    FILE *f = fopen(path, "r");
    if (!f)
        return -1;
    size_t n = fread(out, 1, out_size - 1, f);
    fclose(f);
    out[n] = '\0';
    while (n > 0 &&
           (out[n - 1] == '\n' || out[n - 1] == '\r' || out[n - 1] == ' ' ||
            out[n - 1] == '\t'))
        out[--n] = '\0';
    return 0;
}

/* Decode the \040-style escapes /proc/mounts uses in mount points
 * (same helper as sevyn.c). */
static void unescape_mount(char *s)
{
    char *r = s, *w = s;
    while (*r) {
        if (r[0] == '\\' && r[1] >= '0' && r[1] <= '7' && r[2] >= '0' &&
            r[2] <= '7' && r[3] >= '0' && r[3] <= '7') {
            *w++ = (char)((r[1] - '0') * 64 + (r[2] - '0') * 8 + (r[3] - '0'));
            r += 4;
        } else {
            *w++ = *r++;
        }
    }
    *w = '\0';
}

/* A path is a mount point when its device differs from its parent's. */
static int is_mountpoint(const char *path)
{
    struct stat st, parent;
    if (stat(path, &st) != 0)
        return 0;
    const char *slash = strrchr(path, '/');
    if (!slash || slash == path)
        return 1; /* "/" itself */
    size_t len = (size_t)(slash - path);
    char parent_path[PATH_MAX];
    if (len >= sizeof(parent_path))
        return 0;
    memcpy(parent_path, path, len);
    parent_path[len] = '\0';
    if (stat(parent_path, &parent) != 0)
        return 0;
    return st.st_dev != parent.st_dev;
}

/* Sanitize a volume label into a mount-point name. Files builds
 * `sevyn files eject <mountPoint>` by string concatenation, so the
 * name must not contain spaces (or anything the shell would split on):
 * only [A-Za-z0-9._-] survives, everything else becomes '_'. Leading
 * and trailing '_' / '.' are trimmed so the name is never "." / "..",
 * and an empty result falls back to "usb". */
static void sanitize_label(const char *label, char *out, size_t out_size)
{
    size_t j = 0;
    for (size_t i = 0; label[i] && j + 1 < out_size && j < MAX_LABEL; i++) {
        unsigned char c = (unsigned char)label[i];
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
            (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_')
            out[j++] = (char)c;
        else
            out[j++] = '_';
    }
    out[j] = '\0';
    while (j > 0 && (out[j - 1] == '_' || out[j - 1] == '.'))
        out[--j] = '\0';
    size_t start = 0;
    while (out[start] == '_' || out[start] == '.')
        start++;
    if (start > 0)
        memmove(out, out + start, strlen(out + start) + 1);
    if (out[0] == '\0')
        snprintf(out, out_size, "usb");
}

/* Run blkid -o value -s <tag> <dev>; fills out, returns 0, or -1 when
 * blkid fails or prints nothing. <dev> comes from /sys/block dir
 * names (kernel-controlled, validated to [A-Za-z0-9] by the caller),
 * so interpolating it into the command is safe. */
static int blkid_tag(const char *dev, const char *tag, char *out, size_t out_size)
{
    char cmd[512];
    int n = snprintf(cmd, sizeof(cmd), "%s -o value -s %s %s", blkid_path(), tag, dev);
    if (n < 0 || (size_t)n >= sizeof(cmd))
        return -1;
    FILE *p = popen(cmd, "r");
    if (!p)
        return -1;
    if (!fgets(out, (int)out_size, p)) {
        pclose(p);
        return -1;
    }
    pclose(p);
    size_t len = strlen(out);
    while (len > 0 && (out[len - 1] == '\n' || out[len - 1] == '\r'))
        out[--len] = '\0';
    return len > 0 ? 0 : -1;
}

struct mount_info {
    char source[4096];
    char mountpoint[4096];
};

static int read_mounts(struct mount_info *list, size_t cap, size_t *out_n)
{
    FILE *f = fopen(mounts_path(), "r");
    if (!f)
        return -1;
    size_t n = 0;
    char line[8192];
    while (fgets(line, sizeof(line), f)) {
        if (n >= cap)
            break;
        char source[4096], mount[4096], fstype[64];
        if (sscanf(line, "%4095s %4095s %63s", source, mount, fstype) != 3)
            continue;
        unescape_mount(mount);
        snprintf(list[n].source, sizeof(list[n].source), "%s", source);
        snprintf(list[n].mountpoint, sizeof(list[n].mountpoint), "%s", mount);
        n++;
    }
    fclose(f);
    *out_n = n;
    return 0;
}

static const char *mounted_at(const struct mount_info *list, size_t n, const char *source)
{
    for (size_t i = 0; i < n; i++)
        if (strcmp(list[i].source, source) == 0)
            return list[i].mountpoint;
    return NULL;
}

static int mountpoint_in_use(const struct mount_info *list, size_t n, const char *mountpoint)
{
    for (size_t i = 0; i < n; i++)
        if (strcmp(list[i].mountpoint, mountpoint) == 0)
            return 1;
    return 0;
}

static int valid_dev_name(const char *name)
{
    if (!name || !*name)
        return 0;
    for (const char *p = name; *p; p++)
        if (!((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') ||
              (*p >= '0' && *p <= '9')))
            return 0;
    return 1;
}

/* Is <part> a partition of <dev>? <dev>[0-9]+ or <dev>p[0-9]+. */
static int is_partition_of(const char *part, const char *dev)
{
    size_t dl = strlen(dev);
    if (strncmp(part, dev, dl) != 0)
        return 0;
    const char *rest = part + dl;
    if (!*rest)
        return 0;
    if (*rest == 'p')
        rest++;
    if (!*rest)
        return 0;
    for (const char *p = rest; *p; p++)
        if (*p < '0' || *p > '9')
            return 0;
    return 1;
}

/* Parent disk name of a device path: /dev/sda2 -> sda,
 * /dev/nvme0n1p2 -> nvme0n1, /dev/mmcblk0p1 -> mmcblk0, a whole
 * disk (/dev/sda) -> itself. Returns 0, or -1 when the result is
 * not a plain device name. */
static int parent_disk_name(const char *device, char *out, size_t out_size)
{
    const char *base = strrchr(device, '/');
    base = base ? base + 1 : device;
    size_t len = strlen(base);
    size_t i = len;
    while (i > 0 && base[i - 1] >= '0' && base[i - 1] <= '9')
        i--;
    if (i < len && i > 1 && base[i - 1] == 'p' &&
        base[i - 2] >= '0' && base[i - 2] <= '9')
        i--;
    if (i == 0 || i >= out_size)
        return -1;
    memcpy(out, base, i);
    out[i] = '\0';
    return valid_dev_name(out) ? 0 : -1;
}

/* SevynOS system partition labels: never automount, on any disk.
 * SEVYNESP is the boot ESP the installer must mount read-only
 * itself (an automounted RW copy makes that mount fail EBUSY);
 * SEVYN_DATA is the persistent data partition (automounting it RW
 * in a Try session breaks "writes nothing"). */
static int is_system_label(const char *label)
{
    return label && (strcasecmp(label, "SEVYNESP") == 0 ||
                     strcasecmp(label, "SEVYN_DATA") == 0);
}

/* Boot disk parent name from init's boot-mode marker: its
 * data_dev= line names the pinned data partition (the identity
 * pin in live Try/Install sessions, where /data is tmpfs and the
 * mount table cannot name the stick). Returns 0 when found. */
static int boot_parent_from_marker(char *out, size_t out_size)
{
    const char *marker = env_or("SEVYN_BOOT_MARKER", "/run/sevyn-boot-mode");
    FILE *f = fopen(marker, "r");
    if (!f)
        return -1;
    char line[512];
    int rc = -1;
    while (fgets(line, sizeof(line), f)) {
        if (strncmp(line, "data_dev=", 9) != 0 || !line[9])
            continue;
        char device[256];
        snprintf(device, sizeof(device), "%.240s", line + 9);
        size_t len = strlen(device);
        while (len > 0 && (device[len - 1] == '\n' ||
                           device[len - 1] == '\r' ||
                           device[len - 1] == ' ' ||
                           device[len - 1] == '\t'))
            device[--len] = '\0';
        if (!device[0])
            break;
        char resolved[PATH_MAX];
        if (realpath(device, resolved) != NULL)
            rc = parent_disk_name(resolved, out, out_size);
        if (rc != 0)
            rc = parent_disk_name(device, out, out_size);
        break;
    }
    fclose(f);
    return rc;
}

/* Boot disk parent name from the device mounted on /data
 * (persistent boots; the pre-marker fallback). A tmpfs /data
 * (live session) names no disk. Returns 0 when found. */
static int boot_parent_from_data_mount(const struct mount_info *mounts,
                                       size_t n_mounts, char *out,
                                       size_t out_size)
{
    for (size_t i = 0; i < n_mounts; i++) {
        if (strcmp(mounts[i].mountpoint, "/data") != 0)
            continue;
        if (strncmp(mounts[i].source, "/dev/", 5) != 0)
            return -1;
        char resolved[PATH_MAX];
        if (realpath(mounts[i].source, resolved) != NULL &&
            parent_disk_name(resolved, out, out_size) == 0)
            return 0;
        return parent_disk_name(mounts[i].source, out, out_size);
    }
    return -1;
}

struct candidate {
    char dev[64];      /* "sda1" */
    char devpath[128]; /* "/dev/sda1" */
    char parent[64];   /* "sda" — the whole disk it belongs to */
};

/* Removable partitions to consider mounting: for each block device
 * with removable == 1, its partitions (a subdir whose name matches
 * the partition pattern and which has a "dev" attribute file). A
 * device with no partitions is a candidate itself when blkid finds a
 * filesystem on it (superfloppy). */
static int collect_candidates(struct candidate *cands, size_t cap, size_t *out_n)
{
    char block_root[PATH_MAX];
    snprintf(block_root, sizeof(block_root), "%s/block", sysfs_root());
    if (strlen(block_root) >= 1024)
        return -1; /* a sysfs root that long cannot hold real device paths */
    DIR *d = opendir(block_root);
    if (!d)
        return -1;
    size_t n = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.')
            continue;
        if (!valid_dev_name(de->d_name))
            continue;
        if (strlen(de->d_name) > 32)
            continue; /* real block device names are far shorter */
        char rem_path[PATH_MAX];
        snprintf(rem_path, sizeof(rem_path), "%s/%s/removable", block_root, de->d_name);
        char rem[16];
        if (read_file_trim(rem_path, rem, sizeof(rem)) != 0 || strcmp(rem, "1") != 0)
            continue;
        char dev_dir[PATH_MAX];
        snprintf(dev_dir, sizeof(dev_dir), "%s/%s", block_root, de->d_name);
        DIR *dd = opendir(dev_dir);
        if (!dd)
            continue;
        size_t parts = 0;
        struct dirent *pe;
        while ((pe = readdir(dd)) != NULL) {
            if (strlen(pe->d_name) > 32)
                continue;
            if (!is_partition_of(pe->d_name, de->d_name))
                continue;
            char dev_attr[PATH_MAX];
            /* Built from the components (not from dev_dir) so the
             * length is provably bounded: block_root < 1024, both
             * names <= 32. */
            snprintf(dev_attr, sizeof(dev_attr), "%s/%s/%s/dev", block_root, de->d_name,
                     pe->d_name);
            struct stat st;
            if (stat(dev_attr, &st) != 0)
                continue;
            if (n < cap) {
                snprintf(cands[n].dev, sizeof(cands[n].dev), "%s", pe->d_name);
                snprintf(cands[n].devpath, sizeof(cands[n].devpath), "/dev/%s", pe->d_name);
                snprintf(cands[n].parent, sizeof(cands[n].parent), "%s", de->d_name);
                n++;
            }
            parts++;
        }
        closedir(dd);
        if (parts == 0 && n < cap) {
            char devpath[128];
            snprintf(devpath, sizeof(devpath), "/dev/%s", de->d_name);
            char type[64];
            if (blkid_tag(devpath, "TYPE", type, sizeof(type)) == 0) {
                snprintf(cands[n].dev, sizeof(cands[n].dev), "%s", de->d_name);
                snprintf(cands[n].devpath, sizeof(cands[n].devpath), "%s", devpath);
                snprintf(cands[n].parent, sizeof(cands[n].parent), "%s", de->d_name);
                n++;
            }
        }
    }
    closedir(d);
    *out_n = n;
    return 0;
}

enum entry_state {
    ST_NEW,         /* seen, not yet attempted */
    ST_MOUNTED,     /* mounted (by us, or found mounted) */
    ST_EJECTED,     /* was mounted, then unmounted: do not re-mount */
    ST_FAILED,      /* mount failed: retry after FAILED_RETRY_S */
    ST_UNSUPPORTED, /* unsupported filesystem: never retry until re-insert */
    ST_EXCLUDED,    /* system partition (boot disk / SEVYNESP /
                     * SEVYN_DATA): never automount */
};

struct entry {
    char dev[64];
    char devpath[128];
    char mountpoint[4096];
    char fstype[32];
    enum entry_state state;
    time_t last_try;
};

static struct entry entries[MAX_ENTRIES];
static size_t n_entries;

static struct entry *find_entry(const char *devpath)
{
    for (size_t i = 0; i < n_entries; i++)
        if (strcmp(entries[i].devpath, devpath) == 0)
            return &entries[i];
    return NULL;
}

static struct entry *add_entry(const char *dev, const char *devpath)
{
    if (n_entries >= MAX_ENTRIES)
        return NULL;
    struct entry *e = &entries[n_entries++];
    memset(e, 0, sizeof(*e));
    snprintf(e->dev, sizeof(e->dev), "%s", dev);
    snprintf(e->devpath, sizeof(e->devpath), "%s", devpath);
    e->state = ST_NEW;
    return e;
}

static const char *const SUPPORTED_FS[] = {"vfat", "exfat", "ntfs3", "ext4", NULL};

static int fs_supported(const char *fstype)
{
    for (size_t i = 0; SUPPORTED_FS[i]; i++)
        if (strcmp(fstype, SUPPORTED_FS[i]) == 0)
            return 1;
    return 0;
}

static const char *mount_data_for(const char *fstype)
{
    if (strcmp(fstype, "vfat") == 0 || strcmp(fstype, "exfat") == 0 ||
        strcmp(fstype, "ntfs3") == 0)
        return "iocharset=utf8";
    return NULL;
}

/* Pick /media/<base> (or <base>-2, <base>-3, ...) for a new mount.
 * A name is taken when it is a mount point already, when a non-empty
 * dir sits there, or when a file sits there. An existing EMPTY dir
 * that is not a mount point is a stale mount dir: reuse it. */
static int pick_mount_name(const char *base, const struct mount_info *mounts,
                           size_t n_mounts, char *out, size_t out_size)
{
    if (strlen(base) > MAX_LABEL)
        return -1;
    for (int suffix = 0; suffix < 100; suffix++) {
        char name[128];
        if (suffix == 0)
            snprintf(name, sizeof(name), "%s", base);
        else
            snprintf(name, sizeof(name), "%s-%d", base, suffix + 1);
        char mp[PATH_MAX];
        snprintf(mp, sizeof(mp), "%s/%s", media_root(), name);
        if (mountpoint_in_use(mounts, n_mounts, mp))
            continue;
        struct stat st;
        if (stat(mp, &st) == 0) {
            if (!S_ISDIR(st.st_mode))
                continue;
            if (is_mountpoint(mp))
                continue;
            DIR *dd = opendir(mp);
            if (!dd)
                continue;
            int empty = 1;
            struct dirent *de;
            while ((de = readdir(dd)) != NULL) {
                if (strcmp(de->d_name, ".") != 0 && strcmp(de->d_name, "..") != 0) {
                    empty = 0;
                    break;
                }
            }
            closedir(dd);
            if (!empty)
                continue;
        }
        snprintf(out, out_size, "%s", mp);
        return 0;
    }
    return -1;
}

static int do_mount(const char *devpath, const char *fstype, const char *mountpoint,
                    int readonly)
{
    unsigned long flags = MS_NODEV | MS_NOSUID | MS_RELATIME;
    if (readonly)
        flags |= MS_RDONLY;
    return mount(devpath, mountpoint, fstype, flags, mount_data_for(fstype));
}

static void attempt_mount(struct entry *e, const struct mount_info *mounts, size_t n_mounts,
                          int dry_run)
{
    char type[64] = "";
    char label[256] = "";
    int have_type = blkid_tag(e->devpath, "TYPE", type, sizeof(type)) == 0;
    blkid_tag(e->devpath, "LABEL", label, sizeof(label)); /* a label may be absent */
    /* System partitions are never automounted, whichever disk
     * they are on (see the header: ESP-busy + Try writes-nothing). */
    if (is_system_label(label)) {
        log_line("excluding system partition %s (label '%s'); "
                 "will not automount",
                 e->devpath, label);
        e->state = ST_EXCLUDED;
        return;
    }
    /* A known unsupported filesystem is skipped before any mount-name
     * is picked (in dry-run too, so dry-run never claims a mount that
     * would not happen). */
    if (have_type && !fs_supported(type)) {
        log_line("%s has unsupported filesystem '%s'; skipping", e->devpath, type);
        e->state = ST_UNSUPPORTED;
        return;
    }
    char base[128];
    if (label[0])
        sanitize_label(label, base, sizeof(base));
    else
        snprintf(base, sizeof(base), "usb");
    char what[512];
    if (!have_type)
        snprintf(what, sizeof(what), "unknown fs");
    else if (label[0])
        snprintf(what, sizeof(what), "%s, label '%s'", type, label);
    else
        snprintf(what, sizeof(what), "%s", type);
    char mountpoint[PATH_MAX];
    if (pick_mount_name(base, mounts, n_mounts, mountpoint, sizeof(mountpoint)) != 0) {
        log_line("no free mount name for %s (label '%s')", e->devpath, label);
        e->state = ST_FAILED;
        e->last_try = time(NULL);
        return;
    }
    if (dry_run) {
        log_line("would mount %s (%s) at %s", e->devpath, what, mountpoint);
        /* Pretend it mounted, so a later scan sees the eject path. */
        snprintf(e->mountpoint, sizeof(e->mountpoint), "%s", mountpoint);
        if (have_type)
            snprintf(e->fstype, sizeof(e->fstype), "%s", type);
        e->state = ST_MOUNTED;
        return;
    }
    if (mkdir(mountpoint, 0755) != 0 && errno != EEXIST) {
        log_line("cannot create %s: %s", mountpoint, strerror(errno));
        e->state = ST_FAILED;
        e->last_try = time(NULL);
        return;
    }
    int rc = -1;
    int saved_errno = 0;
    if (have_type) {
        rc = do_mount(e->devpath, type, mountpoint, 0);
        if (rc != 0)
            saved_errno = errno;
        if (rc != 0) {
            rc = do_mount(e->devpath, type, mountpoint, 1); /* read-only retry */
            if (rc != 0)
                saved_errno = errno;
        }
    } else {
        /* No type from blkid: probe the supported list in order. */
        for (size_t i = 0; SUPPORTED_FS[i]; i++) {
            rc = do_mount(e->devpath, SUPPORTED_FS[i], mountpoint, 0);
            if (rc == 0) {
                snprintf(type, sizeof(type), "%s", SUPPORTED_FS[i]);
                break;
            }
            saved_errno = errno;
            rc = do_mount(e->devpath, SUPPORTED_FS[i], mountpoint, 1);
            if (rc == 0) {
                snprintf(type, sizeof(type), "%s", SUPPORTED_FS[i]);
                break;
            }
            saved_errno = errno;
        }
    }
    if (rc != 0) {
        log_line("cannot mount %s at %s: %s", e->devpath, mountpoint,
                 strerror(saved_errno));
        rmdir(mountpoint);
        e->state = ST_FAILED;
        e->last_try = time(NULL);
        return;
    }
    log_line("mounted %s (%s) at %s", e->devpath, what, mountpoint);
    snprintf(e->mountpoint, sizeof(e->mountpoint), "%s", mountpoint);
    snprintf(e->fstype, sizeof(e->fstype), "%s", type);
    e->state = ST_MOUNTED;
}

static void scan_once(int dry_run)
{
    struct mount_info mounts[MAX_MOUNTS];
    size_t n_mounts = 0;
    if (read_mounts(mounts, MAX_MOUNTS, &n_mounts) != 0) {
        log_line("cannot read %s: %s", mounts_path(), strerror(errno));
        return;
    }
    struct candidate cands[MAX_CANDIDATES];
    size_t n_cands = 0;
    if (collect_candidates(cands, MAX_CANDIDATES, &n_cands) != 0) {
        log_line("cannot list %s/block: %s", sysfs_root(), strerror(errno));
        return;
    }
    /* Prune entries whose device is gone: removal clears eject memory,
     * so a re-inserted stick mounts again. */
    for (size_t i = 0; i < n_entries;) {
        int present = 0;
        for (size_t j = 0; j < n_cands; j++)
            if (strcmp(entries[i].devpath, cands[j].devpath) == 0) {
                present = 1;
                break;
            }
        if (!present) {
            memmove(&entries[i], &entries[i + 1], (n_entries - i - 1) * sizeof(*entries));
            n_entries--;
        } else {
            i++;
        }
    }
    /* Boot disk identity, re-read every scan: init's marker pin
     * (live sessions) and/or the /data mount (persistent). Every
     * partition of that disk is excluded from automount — the
     * boot stick is a system disk, not a user volume, and its ESP
     * must stay free for the installer's read-only mount. */
    char boot_parent_marker[64] = "";
    char boot_parent_data[64] = "";
    int have_boot_marker =
        boot_parent_from_marker(boot_parent_marker,
                                sizeof(boot_parent_marker)) == 0;
    int have_boot_data =
        boot_parent_from_data_mount(mounts, n_mounts, boot_parent_data,
                                    sizeof(boot_parent_data)) == 0;
    time_t now = time(NULL);
    for (size_t i = 0; i < n_cands; i++) {
        const char *at = mounted_at(mounts, n_mounts, cands[i].devpath);
        struct entry *e = find_entry(cands[i].devpath);
        if ((have_boot_marker &&
             strcmp(cands[i].parent, boot_parent_marker) == 0) ||
            (have_boot_data &&
             strcmp(cands[i].parent, boot_parent_data) == 0)) {
            /* Excluded even when already mounted (an older daemon
             * may have automounted it): leave that mount alone —
             * the installer reuses it read-only — but never
             * (re)mount it ourselves, so an eject sticks. */
            if (!e) {
                e = add_entry(cands[i].dev, cands[i].devpath);
                if (!e)
                    continue;
            }
            if (e->state != ST_EXCLUDED)
                log_line("excluding boot-disk partition %s (boot "
                         "disk %s); will not automount",
                         cands[i].devpath, cands[i].parent);
            e->state = ST_EXCLUDED;
            continue;
        }
        if (at) {
            /* Mounted (by us, or by something else): leave it alone. */
            if (!e) {
                e = add_entry(cands[i].dev, cands[i].devpath);
                if (!e)
                    continue;
            }
            snprintf(e->mountpoint, sizeof(e->mountpoint), "%s", at);
            e->state = ST_MOUNTED;
            continue;
        }
        if (e && e->state == ST_MOUNTED) {
            /* It was mounted and now is not: the user ejected it (or
             * it was unmounted some other way). Do not re-mount until
             * the device is removed and re-inserted. */
            log_line("ejected %s (was at %s); will not re-mount until re-inserted",
                     e->devpath, e->mountpoint);
            e->state = ST_EJECTED;
            e->mountpoint[0] = '\0';
            continue;
        }
        if (e && e->state == ST_EJECTED)
            continue;
        if (e && e->state == ST_UNSUPPORTED)
            continue;
        if (e && e->state == ST_EXCLUDED)
            continue;
        if (e && e->state == ST_FAILED && now - e->last_try < FAILED_RETRY_S)
            continue;
        if (!e) {
            e = add_entry(cands[i].dev, cands[i].devpath);
            if (!e) {
                log_line("too many volumes; ignoring %s", cands[i].devpath);
                continue;
            }
        }
        attempt_mount(e, mounts, n_mounts, dry_run);
    }
    /* Clean up stale empty dirs under /media (left after an eject).
     * rmdir only succeeds when the dir is empty, so a dir with files
     * in it is never touched. */
    DIR *md = opendir(media_root());
    if (md) {
        struct dirent *de;
        while ((de = readdir(md)) != NULL) {
            if (de->d_name[0] == '.')
                continue;
            char mp[PATH_MAX];
            snprintf(mp, sizeof(mp), "%s/%s", media_root(), de->d_name);
            if (mountpoint_in_use(mounts, n_mounts, mp))
                continue;
            if (is_mountpoint(mp))
                continue;
            if (rmdir(mp) == 0)
                log_line("removed stale mount dir %s", mp);
        }
        closedir(md);
    }
}

#ifdef MOUNTD_SELFTEST
static int selftest_failures;

static void st_check(const char *name, int cond)
{
    if (cond)
        printf("  ok: %s\n", name);
    else {
        printf("FAIL: %s\n", name);
        selftest_failures++;
    }
}

static int run_selftest(void)
{
    char out[128];
    sanitize_label("My Stick", out, sizeof(out));
    st_check("label: space -> underscore", strcmp(out, "My_Stick") == 0);
    sanitize_label("Photos!", out, sizeof(out));
    st_check("label: trailing '!' trimmed with the underscore", strcmp(out, "Photos") == 0);
    sanitize_label("   ", out, sizeof(out));
    st_check("label: all spaces -> usb", strcmp(out, "usb") == 0);
    sanitize_label("a/b\\c:d", out, sizeof(out));
    st_check("label: separators -> underscore", strcmp(out, "a_b_c_d") == 0);
    sanitize_label("..hidden..", out, sizeof(out));
    st_check("label: leading/trailing dots trimmed", strcmp(out, "hidden") == 0);
    sanitize_label("USB-3.0_drive", out, sizeof(out));
    st_check("label: safe chars kept", strcmp(out, "USB-3.0_drive") == 0);

    st_check("partition: sda1 of sda", is_partition_of("sda1", "sda"));
    st_check("partition: nvme0n1p2 of nvme0n1", is_partition_of("nvme0n1p2", "nvme0n1"));
    st_check("partition: sda is not a partition of sda", !is_partition_of("sda", "sda"));
    st_check("partition: sdb1 is not a partition of sda", !is_partition_of("sdb1", "sda"));
    st_check("partition: device is not a partition of sda",
             !is_partition_of("device", "sda"));
    st_check("dev name: sda1 valid", valid_dev_name("sda1"));
    st_check("dev name: '..' invalid", !valid_dev_name(".."));
    st_check("dev name: 'sda;rm' invalid", !valid_dev_name("sda;rm"));

    char parent[64];
    st_check("parent: sda2 -> sda",
             parent_disk_name("/dev/sda2", parent, sizeof(parent)) == 0 &&
                 strcmp(parent, "sda") == 0);
    st_check("parent: nvme0n1p2 -> nvme0n1",
             parent_disk_name("/dev/nvme0n1p2", parent, sizeof(parent)) == 0 &&
                 strcmp(parent, "nvme0n1") == 0);
    st_check("parent: mmcblk0p1 -> mmcblk0",
             parent_disk_name("/dev/mmcblk0p1", parent, sizeof(parent)) == 0 &&
                 strcmp(parent, "mmcblk0") == 0);
    st_check("parent: whole disk stays itself",
             parent_disk_name("/dev/sda", parent, sizeof(parent)) == 0 &&
                 strcmp(parent, "sda") == 0);
    st_check("system label: SEVYNESP", is_system_label("SEVYNESP"));
    st_check("system label: SEVYN_DATA", is_system_label("SEVYN_DATA"));
    st_check("system label: case-insensitive", is_system_label("sevynesp"));
    st_check("system label: user label is not system",
             !is_system_label("My Stick"));

    /* pick_mount_name against a scratch media dir. */
    char tmp[] = "/tmp/mountd-selftest-XXXXXX";
    if (!mkdtemp(tmp)) {
        printf("FAIL: mkdtemp\n");
        return 1;
    }
    setenv("SEVYN_MOUNTD_MEDIA", tmp, 1);
    struct mount_info mounts[4];
    size_t n_mounts = 0;
    char mp[PATH_MAX];
    st_check("pick: free name",
             pick_mount_name("My_Stick", mounts, n_mounts, mp, sizeof(mp)) == 0);
    /* A non-empty dir blocks the name: the next pick is suffixed. */
    char taken[PATH_MAX];
    snprintf(taken, sizeof(taken), "%s/My_Stick", tmp);
    mkdir(taken, 0755);
    FILE *f = fopen("/tmp/mountd-selftest-marker", "w");
    (void)f;
    char taken_file[PATH_MAX];
    snprintf(taken_file, sizeof(taken_file), "%s/My_Stick/keep.txt", tmp);
    FILE *kf = fopen(taken_file, "w");
    if (kf) {
        fputs("x", kf);
        fclose(kf);
    }
    st_check("pick: non-empty dir -> suffixed name",
             pick_mount_name("My_Stick", mounts, n_mounts, mp, sizeof(mp)) == 0 &&
                 strstr(mp, "My_Stick-2") != NULL);
    /* An empty dir is reused. */
    char empty_dir[PATH_MAX];
    snprintf(empty_dir, sizeof(empty_dir), "%s/Empty", tmp);
    mkdir(empty_dir, 0755);
    st_check("pick: empty dir reused",
             pick_mount_name("Empty", mounts, n_mounts, mp, sizeof(mp)) == 0 &&
                 strstr(mp, "Empty") != NULL && strstr(mp, "Empty-2") == NULL);
    /* A mount point in use is skipped. */
    snprintf(mounts[0].source, sizeof(mounts[0].source), "/dev/sda1");
    snprintf(mounts[0].mountpoint, sizeof(mounts[0].mountpoint), "%s/My_Stick-2", tmp);
    n_mounts = 1;
    st_check("pick: in-use mount point skipped",
             pick_mount_name("My_Stick", mounts, n_mounts, mp, sizeof(mp)) == 0 &&
                 strstr(mp, "My_Stick-3") != NULL);

    /* read_mounts parses a mounts file, unescaping \040. */
    char mounts_file[PATH_MAX];
    snprintf(mounts_file, sizeof(mounts_file), "%s/mounts", tmp);
    FILE *mf = fopen(mounts_file, "w");
    if (!mf) {
        printf("FAIL: cannot write mounts fixture\n");
        return 1;
    }
    fputs("/dev/sda1 /media/My\\040Stick vfat rw,relatime 0 0\n", mf);
    fputs("/dev/nvme0n1p2 / ext4 rw,relatime 0 0\n", mf);
    fputs("tmpfs /run tmpfs rw 0 0\n", mf);
    fclose(mf);
    setenv("SEVYN_MOUNTD_MOUNTS", mounts_file, 1);
    struct mount_info parsed[8];
    size_t n_parsed = 0;
    st_check("mounts: parses the file",
             read_mounts(parsed, 8, &n_parsed) == 0 && n_parsed == 3);
    st_check("mounts: unescapes \\040",
             n_parsed == 3 && strcmp(parsed[0].mountpoint, "/media/My Stick") == 0);
    st_check("mounts: mounted_at finds a device",
             mounted_at(parsed, n_parsed, "/dev/sda1") != NULL &&
                 strcmp(mounted_at(parsed, n_parsed, "/dev/sda1"),
                        "/media/My Stick") == 0);
    st_check("mounts: mounted_at misses an unmounted device",
             mounted_at(parsed, n_parsed, "/dev/sdb1") == NULL);

    /* Boot-disk identity: marker data_dev pin (live) and the
     * /data mount (persistent). */
    char marker_file[PATH_MAX];
    snprintf(marker_file, sizeof(marker_file), "%s/boot-mode", tmp);
    FILE *bf = fopen(marker_file, "w");
    if (!bf) {
        printf("FAIL: cannot write boot marker fixture\n");
        return 1;
    }
    fputs("mode=install\nlive=1\ninstall=1\ndata_dev=/dev/sdf2\n", bf);
    fclose(bf);
    setenv("SEVYN_BOOT_MARKER", marker_file, 1);
    st_check("boot marker: data_dev=/dev/sdf2 -> sdf",
             boot_parent_from_marker(parent, sizeof(parent)) == 0 &&
                 strcmp(parent, "sdf") == 0);
    struct mount_info data_mounts[2];
    snprintf(data_mounts[0].source, sizeof(data_mounts[0].source),
             "/dev/nvme0n1p3");
    snprintf(data_mounts[0].mountpoint, sizeof(data_mounts[0].mountpoint),
             "/data");
    snprintf(data_mounts[1].source, sizeof(data_mounts[1].source), "tmpfs");
    snprintf(data_mounts[1].mountpoint, sizeof(data_mounts[1].mountpoint),
             "/run");
    st_check("boot /data mount: nvme0n1p3 -> nvme0n1",
             boot_parent_from_data_mount(data_mounts, 2, parent,
                                         sizeof(parent)) == 0 &&
                 strcmp(parent, "nvme0n1") == 0);
    snprintf(data_mounts[0].source, sizeof(data_mounts[0].source), "tmpfs");
    st_check("boot /data mount: tmpfs names no disk",
             boot_parent_from_data_mount(data_mounts, 2, parent,
                                         sizeof(parent)) != 0);

    printf(selftest_failures ? "MOUNTD SELFTEST: %d failure(s)\n" : "MOUNTD SELFTEST: all pass\n",
           selftest_failures);
    return selftest_failures ? 1 : 0;
}
#endif /* MOUNTD_SELFTEST */

static void usage(void)
{
    fprintf(stderr,
            "usage: sevyn-mountd [--once] [--dry-run] [--selftest] [--help]\n"
            "  --once      run a single scan, then exit\n"
            "  --dry-run   log what would be mounted, without mounting\n"
            "  --selftest  run the internal unit checks and exit\n");
}

int main(int argc, char **argv)
{
    int once = 0, dry_run = 0, selftest = 0;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--once") == 0)
            once = 1;
        else if (strcmp(argv[i], "--dry-run") == 0)
            dry_run = 1;
        else if (strcmp(argv[i], "--selftest") == 0)
            selftest = 1;
        else if (strcmp(argv[i], "--help") == 0) {
            usage();
            return 0;
        } else {
            fprintf(stderr, "sevyn-mountd: unknown argument '%s'\n", argv[i]);
            usage();
            return 2;
        }
    }
#ifdef MOUNTD_SELFTEST
    if (selftest)
        return run_selftest();
#else
    if (selftest) {
        fprintf(stderr,
                "sevyn-mountd: selftest not compiled in (rebuild with -DMOUNTD_SELFTEST)\n");
        return 2;
    }
#endif
    (void)selftest;
    /* Make sure /media exists (the init also creates it). */
    mkdir(media_root(), 0755);
    log_line("starting (media %s, poll %ld ms%s%s)", media_root(), poll_ms(),
             once ? ", once" : "", dry_run ? ", dry-run" : "");
    do {
        scan_once(dry_run);
        if (once)
            break;
        struct timespec ts;
        ts.tv_sec = poll_ms() / 1000;
        ts.tv_nsec = (poll_ms() % 1000) * 1000000L;
        nanosleep(&ts, NULL);
    } while (1);
    return 0;
}
