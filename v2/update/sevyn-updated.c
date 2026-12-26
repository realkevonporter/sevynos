/* SevynOS v2 M8 — system update daemon (sevyn-updated).
 *
 * Owns in-place OS updates (no USB re-flash):
 *   - checks the update feed (the nightly release's updates-v2.json;
 *     the old tree's updates.json describes the old tree's kernel and
 *     initramfs, not the v2 image, so the v2 image has its own feed
 *     file — same protocol, same signing tooling),
 *   - verifies the feed signature BEFORE trusting any artifact URL or
 *     hash, downloads the new kernel + initramfs into the IDLE A/B
 *     slot, marks it active, and reboots,
 *   - owns the slot state on the persistent data disk
 *     (/data/slot-state.json): on startup it increments the boot
 *     attempt counter for the booted slot; when the shell reaches
 *     READY it marks the booted slot good (attempts reset). A slot
 *     that fails to boot twice is never booted again — the daemon
 *     restores the ESP from the good slot and reboots into it (see
 *     the M9 ESP sync below); GRUB's "previous" entry is the manual
 *     half, for a kernel that will not boot at all.
 *
 * M9 — ESP sync (bare metal): on hardware GRUB boots the kernel +
 * initramfs from the EFI System Partition, NOT from the data-disk
 * slots, so a slot update alone never boots. After the slot install
 * the apply child mounts the ESP (found by its SEVYNESP label, not
 * by partition number — M11 dual-boot), and syncs the new slot's
 * kernel + initramfs into place (temp + fsync + sha256 re-read +
 * rename), then rewrites /EFI/ubuntu/grub.cfg atomically with a
 * default entry (the new active slot) and, when the previous kernel
 * could be preserved, a "previous" entry booting the good slot
 * from /vmlinuz.prev. Any sync failure aborts the apply WITHOUT
 * flipping the state — the running system keeps booting the old
 * kernel. With no ESP at all (the QEMU -kernel path: the data
 * device is a whole disk, no partition table) the sync is skipped
 * and the slot flip still works, because the harness boots -kernel
 * from the active slot. That whole-disk case is the ONLY slot-only
 * success: on a partitioned data disk (every bare-metal install) a
 * missing ESP fails the apply BEFORE the slot flip — treating "no
 * ESP found" as success flipped active/restartPending while GRUB
 * kept booting the old kernel forever, attempts stuck at 0 because
 * the new slot never booted (2026-12-14 GF65). Every ESP choice
 * (device + source, or why none was found) is appended to
 * /data/update-esp.log, readable on-device with
 * `sevyn files cat /data/update-esp.log`; console log lines alone
 * are unreachable after the fact.
 *   On startup, when the booted slot has already failed two trial
 * boots (attempts >= 2 recorded by earlier boots, checked BEFORE
 * this boot is counted) and is not the good slot, the daemon
 * restores the ESP from the good slot, flips active back to good,
 * and reboots. Only trial boots count (booted == active != good):
 * a manual GRUB "previous" boot or a good-slot boot must never
 * inflate the counter, and the new slot always gets two full
 * boots to reach READY — counting-then-checking used to restore
 * on the second boot before health could mark it good, so a
 * reboot at the lock screen rolled the update back (2026-12-13).
 *   ESP sync rework, 2026-11-15 (the M12 Genesis nightly exposed
 * the flaw — see esp_sync_files): the old order preserved the
 * running kernel as .prev FIRST and then wrote the new files, so
 * at the peak the 1152 MiB ESP held old + .prev + temp-new —
 * three copies of the boot set. Once the initramfs grew past
 * ~366 MiB (Genesis: 437 MiB) that peak passed the ESP size and
 * the update died mid-copy with ENOSPC. The new order deletes the
 * stale .prev first, writes the new files, and re-creates .prev
 * afterwards from the GOOD SLOT's copy on the data partition
 * (the slot holds the same running kernel the ESP had) — peak is
 * two copies, never three — and a free-space pre-check refuses
 * the update loudly BEFORE copying anything when even that would
 * not fit. When the good slot's files are gone, .prev degrades:
 * the update still lands, the GRUB "previous" entry is omitted,
 * and the degradation is logged loudly; the slot copy
 * (esp_sync_restore) remains the real fallback.
 *
 * Feed protocol (established in the repo — tools/update-signing/ and
 * services/update/src/feed-signing.ts; this daemon re-implements it
 * in C, it does NOT reuse the old tree's code):
 *   feed: {version, channel, publishedAt, releaseNotes,
 *          artifacts: [{kind, url, sha256, sizeBytes}],
 *          signatures: {"<keyId>": "<base64 Ed25519 signature>"}}
 *   The signature covers the canonical body: the manifest with
 *   "signatures" removed, keys sorted recursively, compact JSON
 *   (canonical.c — byte-identical to canonical.mjs). Verification
 *   succeeds when at least one signature from a trusted keyId
 *   verifies. Unknown keyIds never confer trust; a feed with no
 *   trusted signature is refused. The trust anchor is
 *   /usr/share/sevyn/trusted-update-keys.json:
 *   {"keys": [{"keyId", "publicKeyJwk": {"kty": "OKP",
 *   "crv": "Ed25519", "x": "<base64url>"}}]} — baked into the image
 *   (a committed file, or a test keypair generated at build time).
 *   The daemon re-reads the anchor on every check, and fails closed
 *   when it is missing or empty.
 *   The update channel (nightly vs stable) is a user choice, kept in
 *   /data/update-config.json; the feed's channel must match it.
 *
 * A/B slots (persistent data disk, ext4, mounted at /data):
 *   /data/slots/A/{vmlinuz, initramfs.cpio.gz[, rootfs.cpio.zst]}
 *   /data/slots/B/{vmlinuz, initramfs.cpio.gz[, rootfs.cpio.zst]}
 *
 * ESP slice 2 (2026-12-26): the ESP carries only kernel + boot-only
 * initramfs; the system rootfs lives in the slot as rootfs.cpio.zst
 * and the boot init unpacks it. Feed kinds: vmlinuz +
 * boot-initramfs + rootfs + initramfs, where the initramfs kind is
 * the retained FULL transition image for pre-slice-2 updaters
 * (they download only vmlinuz+initramfs, boot the transition
 * system, and its updater then applies boot+rootfs). This updater
 * prefers boot-initramfs+rootfs and NEVER downloads the transition
 * artifact when boot kinds are present (including on the
 * transition feed, which carries all four kinds; the full image
 * there is for old updaters only). A feed with no boot kind
 * installs the full initramfs and pre-stages rootfs if present. The slot's
 * initramfs.cpio.gz is therefore either the full image or the
 * boot-only image; the ESP sync copies it opaquely either way, and
 * the good slot's rootfs is never touched, so the GRUB "previous"
 * entry (good slot pair + good slot rootfs) always boots.
 *   /data/slot-state.json  {"active": "A", "good": "A",
 *                            "attempts": 0, "version": "..."}
 *   /data/update-config.json {"channel": "nightly", "url": "..."}
 * The daemon degrades gracefully with no data disk (logs, socket
 * still serves STATUS; CHECK/APPLY refuse with "no-data-disk").
 *
 * Socket protocol (newline-terminated ASCII, one reply per command):
 *   PING              -> OK pong
 *   STATUS            -> OK version=<v> channel=<c> active=<slot>
 *                        good=<slot> attempts=<n> applying=<yes|no>
 *                        available=<unknown|none|<version>> url=<url>
 *                        phase=<phase> bytes_done=<n> bytes_total=<n>
 *                        percent=<0-100> speed_bps=<n>
 *                        last_movement=<epoch> last_checked=<epoch>
 *                        restart_pending=<yes|no>
 *                        booted=<slot|?> esp_device=<dev|none|unknown>
 *                        restart_reason=<none|awaiting-restart|
 *                          booted-old-slot>
 *                        [download_bytes=<n> published_at=<iso>
 *                         changes_version=<v>
 *                         changes=<US-joined changelog>
 *                         notes=<release notes>]
 *                        failure=<reason|none>
 *                        (failure is last: its value may contain
 *                        spaces, as may notes just before it;
 *                        last_checked/last_movement are 0 when
 *                        never; the bracketed feed metadata rides
 *                        only once a check has seen a signed feed,
 *                        so Settings can show size/date/notes)
 *   CHECK             -> OK none <version> / OK available <version>
 *                        / ERR <reason>
 *   APPLY [--restart] -> OK applying <version> (the download runs in
 *                        a child; progress and the outcome arrive as
 *                        UPDATE log lines + EVENT lines to subscribers.
 *                        On success the daemon does NOT reboot: it
 *                        enters restart-pending (persisted in the
 *                        slot state) until RESTART. --restart keeps
 *                        the old one-shot apply-then-reboot for
 *                        scripts and the harness.)
 *   CANCEL            -> OK cancelling / ERR <reason> (refused once
 *                        installing: past that point the slot flip
 *                        and ESP sync must finish)
 *   RESTART           -> OK restarting <version> / ERR <reason>
 *                        (only valid while restart-pending; re-syncs
 *                        the ESP from the pending slot first and
 *                        refuses to reboot when that sync fails, so
 *                        Restart Now can never silently boot the
 *                        old kernel again)
 *   REPAIR            -> OK repaired <version> esp=<dev> / ERR
 *                        <reason> (only valid while restart-pending:
 *                        re-sync the ESP from the pending slot
 *                        without rebooting — the recovery path for
 *                        a restart-pending update whose ESP sync
 *                        was missed)
 *   CHANNEL <c>       -> OK channel <c> / ERR <reason>
 *   URL <url>         -> OK url <url> / ERR <reason>
 *                        Sets the feed URL (persisted in
 *                        /data/update-config.json alongside the
 *                        channel). The feed at that URL must still
 *                        be signed by a trusted key — the URL only
 *                        chooses where the signed feed comes from,
 *                        so a local/dev feed (a build just made on
 *                        another machine, served over plain HTTP on
 *                        the LAN) is testable without waiting for
 *                        the nightly release pipeline. The URL is
 *                        sticky across channel changes; STATUS shows
 *                        it, so a dev override is never silent.
 *   SUBSCRIBE         -> OK subscribed (then receives EVENT lines)
 * Events (subscribers only):
 *   EVENT APPLY STARTED <version>
 *   EVENT APPLY PROGRESS <version> phase=<phase> bytes_done=<n>
 *     bytes_total=<n> percent=<0-100> speed_bps=<n>
 *     last_movement=<epoch> (on every phase change and ~1x/s while
 *     an apply is in flight; SEVYN_UPDATE_PROGRESS_SECS caps the
 *     quiet heartbeat when nothing moves)
 *   EVENT APPLIED <version> <slot>
 *   EVENT RESTART PENDING <version>
 *   EVENT APPLY FAILED <reason>
 *   EVENT APPLY CANCELLED <version>
 *   EVENT CHECK AVAILABLE <version> / EVENT CHECK NONE <version>
 *   EVENT SLOT GOOD <slot>
 *
 * Update UI (2026-12-11): the daemon tracks apply progress (phase,
 * bytes done/total overall, speed EMA, last byte movement, failure
 * reason), checks the signed feed in the background shortly after
 * boot and then every 6 h (manifest only — never downloads on its
 * own), publishes the statusd keys update.available (version or
 * empty) and update.phase for the shell overlay, and defers the
 * reboot until the user asks (RESTART).
 *
 * Control serial (ttyS3): same verbs, one per line. Replies are
 * UPDATE log lines on the console (the harness reads the serial log):
 *   UPDATE PONG / UPDATE STATUS ... / UPDATE CHECK NONE|AVAILABLE|FAIL
 *   UPDATE APPLY STARTED|FAIL / UPDATE APPLIED <version> slot=<slot>
 *   UPDATE SLOT GOOD <slot> / UPDATE ready ...
 *
 * The daemon fetches with an in-daemon OpenSSL client (plain HTTP, or
 * HTTPS verified against the staged CA bundle, failing closed);
 * downloads are verified by sha256 + size before anything is written
 * to a slot. Artifact downloads are RESUMABLE: bytes land in
 * /data/update-downloads/<sha256>.part (keyed by the signed
 * manifest's hash, on the persistent disk — not /tmp), a dropped
 * connection / cancel / reboot keeps the partial, and the next
 * attempt sends Range: bytes=<have>- and appends on a 206 (a server
 * that ignores Range and answers 200 restarts that file cleanly).
 * The sha256 check at the end is what makes a resumed splice safe:
 * a poisoned partial fails verification, is deleted, and the retry
 * starts fresh. A verified-complete download is kept until the
 * slot flip succeeds, so an ESP-sync failure does not re-download
 * ~467 MiB either. Stale partials for other hashes are pruned at
 * apply start, and a data-disk free-space pre-check refuses before
 * downloading when downloads + slot copies would not fit.
 * The apply child writes to temp names and renames, fsyncs files and
 * the slot dir, flips the state atomically (restartPending set),
 * syncs, then exits 0; the parent's reaper broadcasts EVENT APPLIED
 * + EVENT RESTART PENDING and waits for RESTART (or reboots at once
 * for APPLY --restart). The child must NOT
 * reboot itself: the reboot kills the daemon before its reaper can
 * broadcast, so the CLI never sees EVENT APPLIED and `update apply`
 * prints nothing (the harness reboot stub exits 0, which masked
 * this on-device silence).
 *
 * Paths come from the environment for the host-side unit tests:
 *   SEVYN_UPDATE_SOCK (default /run/sevyn-update.sock),
 *   SEVYN_UPDATE_CTL (default /dev/ttyS3),
 *   SEVYN_UPDATE_DATA (default /data),
 *   SEVYN_UPDATE_TRUSTED_KEYS (default
 *     /usr/share/sevyn/trusted-update-keys.json),
 *   SEVYN_UPDATE_VERSION_FILE (default /usr/share/sevyn/os-version),
 *   SEVYN_UPDATE_TMP (default /tmp/sevyn-update),
 *   SEVYN_UPDATE_HEALTH_FILE (default /tmp/sevyn-host.log),
 *   SEVYN_UPDATE_CA_BUNDLE (default
 *     /etc/ssl/certs/ca-certificates.crt),
 *   SEVYN_UPDATE_PROGRESS_SECS (default 30: longest quiet gap
 *     between EVENT APPLY PROGRESS heartbeats while an apply is in
 *     flight; moving bytes broadcast ~1x/s regardless),
 *   SEVYN_UPDATE_CHECK_INTERVAL_SECS (default 21600 = 6 h: cadence
 *     of the background manifest-only check; 0 disables it — the
 *     host tests set 0 except the periodic-check section),
 *   SEVYN_UPDATE_CHECK_INITIAL_SECS (default 90: first background
 *     check this long after daemon start; a failed check before the
 *     first success retries every 5 min, network may still be
 *     coming up),
 *   SEVYN_STATUS_SOCK (default /run/sevyn-status.sock: statusd
 *     socket for the update.available / update.phase keys),
 *   SEVYN_UPDATE_SLOT (host-test hook: the booted slot when the
 *     kernel cmdline carries no sevyn.slot=),
 *   SEVYN_UPDATE_ESP_DIR (host-test hook: use this directory as the
 *     ESP, skipping device discovery + mount),
 *   SEVYN_UPDATE_DATA_FREE_BYTES (host-test hook: pretend the data
 *     disk has exactly this many free bytes for the apply
 *     free-space pre-check),
 *   SEVYN_UPDATE_ESP_SIZE_BYTES (host-test hook: pretend the ESP is
 *     exactly this many bytes, measuring used space by walking the
 *     ESP dir — so the host tests can prove the space logic on a
 *     small fixture ESP instead of the host filesystem),
 *   SEVYN_UPDATE_PROC_MOUNTS (host-test hook: mounts table to read
 *     for ESP discovery; default /proc/mounts),
 *   SEVYN_UPDATE_BY_PARTUUID_DIR (host-test hook: /dev/disk/by-partuuid
 *     stand-in; default /dev/disk/by-partuuid).
 *
 * M11 — dual-boot: the ESP is found by its filesystem label
 * (SEVYNESP), not by assuming it is partition 1 — on a dual-boot
 * disk the Windows ESP is partition 1. The ESP sync preserves
 * every non-SevynOS `menuentry` block in grub.cfg verbatim (the
 * Windows 11 / Linux chainload entries the installer writes),
 * and the
 * SevynOS entries carry sevyn.data=PARTUUID=<uuid> for the data
 * partition the system booted from (so init finds the right data
 * partition when another SevynOS install's SEVYN_DATA label is
 * also present). Without a PARTUUID (single-disk systems) the
 * entries are unchanged.
 *
 * Build: gcc, libc + libssl + libcrypto. Links json.c + verify.c +
 *   canonical.c.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <openssl/err.h>
#include <openssl/ssl.h>

#include "../loader/json.h"
#include "../loader/verify.h"
#include "canonical.h"

#define DEFAULT_SOCK "/run/sevyn-update.sock"
#define DEFAULT_CTL "/dev/ttyS3"
#define DEFAULT_DATA "/data"
#define DEFAULT_TRUSTED_KEYS "/usr/share/sevyn/trusted-update-keys.json"
#define DEFAULT_VERSION_FILE "/usr/share/sevyn/os-version"
#define DEFAULT_TMP "/tmp/sevyn-update"
#define DEFAULT_HEALTH_FILE "/tmp/sevyn-host.log"
#define DEFAULT_HEALTH_MARKER "SEVYNOS_M2_READY"
#define DEFAULT_FEED_URL \
    "https://github.com/realkevonporter/sevynos/releases/download/" \
    "nightly/updates-v2.json"
#define DEFAULT_CA_BUNDLE "/etc/ssl/certs/ca-certificates.crt"
#define MAX_CLIENTS 16
#define MAX_KEYS 8
#define MAX_ARTIFACTS 8 /* ESP slice 2: vmlinuz+boot+rootfs+transition = 4 today */
#define LINE_CAP 2048
#define FETCH_MANIFEST_TIMEOUT 30
#define FETCH_ARTIFACT_TIMEOUT 300

static const char *g_sock_path;
static const char *g_ctl_path;
static const char *g_data_dir;
static const char *g_trusted_keys_path;
static const char *g_version_file;
static const char *g_tmp_dir;
static const char *g_health_file;
static const char *g_ca_bundle; /* SEVYN_UPDATE_CA_BUNDLE, or NULL */
static const char *g_esp_dir;    /* SEVYN_UPDATE_ESP_DIR, or NULL */
static const char *g_esp_size;   /* SEVYN_UPDATE_ESP_SIZE_BYTES, or NULL */
static const char *g_proc_mounts; /* SEVYN_UPDATE_PROC_MOUNTS, or NULL */
static const char *g_data_free;   /* SEVYN_UPDATE_DATA_FREE_BYTES */
static const char *g_status_sock_path; /* SEVYN_STATUS_SOCK */

#define ESP_MOUNT_POINT "/esp"
#define ESP_GRUB_CFG_REL "EFI/ubuntu/grub.cfg"
/* ESP-root version marker beside /vmlinuz + /initramfs.cpio.gz:
 * hash-bound (version + sha256 of both files); the installer
 * only installs a pair whose marker matches the running
 * system, from the boot disk. Every sync that lands a new pair
 * rewrites it; a restore (good slot's version is not recorded)
 * removes it rather than stamp a wrong version. */
#define ESP_VERSION_FILE "sevyn-version.txt"
static int g_console_fd = -1;
static volatile sig_atomic_t g_stop = 0;

static char g_channel[32] = "nightly";
static char g_url[1024] = "";
static char g_version[128] = "unknown";
static char g_boot_slot = 0; /* 'A' / 'B' from sevyn.slot=, or 0 */
static int g_live = 0; /* sevyn.live=1: Try / Install session, tmpfs
                          /data — APPLY refuses (nothing persistent
                          to update, and a live session must write
                          nothing to the stick's ESP) */
static int g_applying = 0;
static pid_t g_apply_pid = -1;
static char g_available[128] = ""; /* "" = unknown; "none" = up to date */
/* Seconds between EVENT APPLY PROGRESS heartbeats while an apply is
 * in flight (SEVYN_UPDATE_PROGRESS_SECS, default 30). */
static int g_progress_secs = 30;
static int g_apply_progress_s = 0;
static int g_marked_good = 0;

/* --- update progress state (parent-owned; the apply child reports
 * over a pipe, the parent is the only writer of these globals) --- */
enum update_phase {
    PHASE_IDLE,
    PHASE_CHECKING,
    PHASE_DOWNLOADING,
    PHASE_VERIFYING,
    PHASE_INSTALLING,
    PHASE_ESP_SYNC,
    PHASE_RESTART_PENDING,
    PHASE_FAILED
};
static enum update_phase g_phase = PHASE_IDLE;
static unsigned long long g_bytes_done = 0;
static unsigned long long g_bytes_total = 0;
static double g_speed_bps = 0;         /* EMA of the download rate */
static long long g_last_movement = 0;  /* epoch of last byte growth */
static long long g_last_checked = 0;   /* epoch of last good CHECK */
static char g_failure[512] = "";       /* last failure reason */
static int g_restart_pending = 0;
/* Restart-pending was already persisted when this daemon started
 * and we booted the old slot: a restart happened and the pending
 * slot never ran. Distinct from an apply that just finished in
 * this boot (booted != active there too, but that is the normal
 * awaiting-restart state). Cleared when an apply completes. */
static int g_pending_booted_old = 0;
static int g_apply_restart = 0;  /* APPLY --restart: reboot on done */
static int g_cancel_pending = 0; /* CANCEL sent, reaper confirms */
static int g_progress_pipe = -1; /* parent read end (apply child) */
static int g_ack_pipe = -1;      /* parent write end (install ack) */
static pid_t g_check_pid = -1;   /* background check child */
static int g_check_pipe = -1;    /* parent read end (check child) */
static int g_check_interval_s = 21600; /* 6 h; 0 disables */
static int g_check_initial_s = 90;
static long long g_next_check_at = 0; /* epoch; 0 = not scheduled */
/* Signed-feed metadata from the last successful check, for STATUS
 * (Settings shows download size / published date / release notes;
 * empty/0 until a check has seen a feed). */
static unsigned long long g_feed_download_bytes = 0;
static char g_feed_published_at[64] = "";
static char g_feed_notes[512] = "";
/* Changelog from the signed feed: unit-separator-joined items +
 * the version they describe. Persisted to /data/update-changes.txt
 * so Settings still shows the list after apply + reboot. */
static char g_feed_changes[3072] = "";
static char g_feed_changes_version[128] = "";
/* The ESP device the last discovery chose (or "none" /
 * "none-whole-disk" / "unknown" before any discovery ran), for
 * STATUS + Settings. Set by esp_resolve / the restart-pending
 * probe; the apply child inherits the parent's pre-check value. */
static char g_esp_device[512] = "unknown";

static const char *phase_name(enum update_phase ph)
{
    switch (ph) {
    case PHASE_CHECKING: return "checking";
    case PHASE_DOWNLOADING: return "downloading";
    case PHASE_VERIFYING: return "verifying";
    case PHASE_INSTALLING: return "installing";
    case PHASE_ESP_SYNC: return "esp-sync";
    case PHASE_RESTART_PENDING: return "restart-pending";
    case PHASE_FAILED: return "failed";
    case PHASE_IDLE: default: return "idle";
    }
}

static int phase_from_name(const char *name, enum update_phase *out)
{
    static const enum update_phase all[] = {
        PHASE_IDLE, PHASE_CHECKING, PHASE_DOWNLOADING, PHASE_VERIFYING,
        PHASE_INSTALLING, PHASE_ESP_SYNC, PHASE_RESTART_PENDING,
        PHASE_FAILED
    };
    for (size_t i = 0; i < sizeof(all) / sizeof(all[0]); i++) {
        if (strcmp(name, phase_name(all[i])) == 0) {
            *out = all[i];
            return 0;
        }
    }
    return -1;
}

static long long now_epoch(void)
{
    return (long long)time(NULL);
}

static long long now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void set_failure(const char *reason)
{
    snprintf(g_failure, sizeof(g_failure), "%s",
             reason && *reason ? reason : "unknown error");
    for (char *p = g_failure; *p; p++)
        if (*p == '\n' || *p == '\r')
            *p = ' ';
}

static void on_signal(int sig)
{
    (void)sig;
    g_stop = 1;
}

/* Retrying console writer (same pattern as statusd / appd / loader). */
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
    char buf[4096];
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

/* ESP decision log: log_line plus an append to
 * /data/update-esp.log (best-effort, size-capped), so the chosen
 * ESP device — or why none was found — is readable on-device long
 * after the console line scrolled away (2026-12-14 GF65: the
 * slot-only success left no readable trace at all). Defined below
 * with the file helpers. */
static void esp_log(const char *fmt, ...);

/* --- statusd publishing (update.available / update.phase) ---
 * Same fire-and-forget SET the AI daemon and the CLI use
 * (sevyn-aid.c status_set): connect to /run/sevyn-status.sock, send
 * one SET line, close; statusd broadcasts to subscribers (the shell
 * overlay watches update.available for the tray notification).
 * Values are short (statusd's value buffer is 64 chars): the phase
 * name, and the available version truncated to 63 chars, empty when
 * none/unknown. Best-effort: statusd may not be up yet at daemon
 * start, so the main loop republishes periodically. */
static void statusd_set(const char *key, const char *val)
{
    if (!g_status_sock_path)
        return;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0)
        return;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(g_status_sock_path) >= sizeof(addr.sun_path)) {
        close(fd);
        return;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s",
             g_status_sock_path);
    struct timeval tv = { .tv_sec = 1, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
        char line[192];
        int n;
        if (val && *val)
            n = snprintf(line, sizeof(line), "SET %s %.63s\n", key, val);
        else
            n = snprintf(line, sizeof(line), "SET %s\n", key);
        if (n > 0) {
            ssize_t w = write(fd, line, (size_t)n);
            (void)w;
        }
    }
    close(fd);
}

static void publish_update_keys(void)
{
    const char *avail = "";
    if (g_available[0] && strcmp(g_available, "none") != 0)
        avail = g_available;
    statusd_set("update.available", avail);
    statusd_set("update.phase", phase_name(g_phase));
}

/* Parent-only phase transition: records + publishes to statusd. */
static void set_phase(enum update_phase ph)
{
    if (g_phase == ph)
        return;
    g_phase = ph;
    publish_update_keys();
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

static int mkdir_p(const char *path)
{
    if (!path || path[0] == '\0')
        return 0;
    char tmp[PATH_MAX];
    size_t n = strlen(path);
    if (n >= sizeof(tmp))
        return -1;
    memcpy(tmp, path, n + 1);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0755) != 0 && errno != EEXIST)
                return -1;
            *p = '/';
        }
    }
    if (mkdir(tmp, 0755) != 0 && errno != EEXIST)
        return -1;
    return 0;
}

/* Read a whole file into a malloc'd NUL-terminated buffer (NULL on
 * error). */
static char *read_file(const char *path)
{
    FILE *f = fopen(path, "rb");
    if (!f)
        return NULL;
    if (fseek(f, 0, SEEK_END) != 0) {
        fclose(f);
        return NULL;
    }
    long n = ftell(f);
    if (n < 0) {
        fclose(f);
        return NULL;
    }
    if (fseek(f, 0, SEEK_SET) != 0) {
        fclose(f);
        return NULL;
    }
    char *buf = (char *)malloc((size_t)n + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    if (n > 0 && fread(buf, 1, (size_t)n, f) != (size_t)n) {
        free(buf);
        fclose(f);
        return NULL;
    }
    buf[n] = '\0';
    fclose(f);
    return buf;
}

static int sync_dir(const char *path)
{
    int fd = open(path, O_RDONLY | O_DIRECTORY);
    if (fd < 0)
        return -1;
    int rc = fsync(fd);
    close(fd);
    return rc;
}

/* Write text to path atomically (temp + rename) and fsync the file
 * and its directory. Returns 0 on success. */
static int write_file_atomic(const char *path, const char *text)
{
    char tmp[PATH_MAX];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp.%ld", path, (long)getpid()) >=
        (int)sizeof(tmp))
        return -1;
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0)
        return -1;
    size_t n = strlen(text);
    ssize_t w = write(fd, text, n);
    if (w < 0 || (size_t)w != n || fsync(fd) != 0) {
        close(fd);
        unlink(tmp);
        return -1;
    }
    if (close(fd) != 0) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, path) != 0) {
        unlink(tmp);
        return -1;
    }
    char dir[PATH_MAX];
    snprintf(dir, sizeof(dir), "%s", path);
    char *slash = strrchr(dir, '/');
    if (slash)
        *slash = '\0';
    else
        snprintf(dir, sizeof(dir), ".");
    (void)sync_dir(dir);
    return 0;
}

static void esp_log(const char *fmt, ...)
{
    char buf[2048];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n < 0)
        return;
    if ((size_t)n >= sizeof(buf))
        n = (int)sizeof(buf) - 1;
    log_line("%s", buf);
    if (!g_data_dir || !*g_data_dir)
        return;
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/update-esp.log",
                 g_data_dir) >= (int)sizeof(path))
        return;
    /* Cap the append log: a fresh start past 256 KiB (the recent
     * decisions are the diagnostic; old ones are noise). */
    struct stat st;
    const char *mode = "a";
    if (stat(path, &st) == 0 && st.st_size > 256 * 1024)
        mode = "w";
    FILE *f = fopen(path, mode);
    if (!f)
        return;
    fprintf(f, "%lld %s\n", now_epoch(), buf);
    fflush(f);
    (void)fsync(fileno(f));
    fclose(f);
}

/* --- slot state + config (persistent data disk) --- */

struct slot_state {
    char active;   /* 'A' or 'B' */
    char good;     /* 'A' or 'B' */
    int attempts;  /* consecutive failed boots of the active slot */
    char version[128];
    /* An update installed into `active` is waiting for the user to
     * restart into it (deferred reboot). Persisted so ignoring the
     * prompt — or the daemon restarting — never loses it; cleared
     * once the new slot actually boots. */
    int restart_pending;
};

static char *slot_state_path(void)
{
    return path_join(g_data_dir, "slot-state.json");
}

static char *config_path(void)
{
    return path_join(g_data_dir, "update-config.json");
}

/* Parse slot state from text. Missing fields fall back to the
 * booted slot / 0 attempts / current version. Returns 0 on success,
 * -1 when the text is not a JSON object at all. */
static int parse_slot_state(const char *text, struct slot_state *st)
{
    char err[256];
    jval_t *v = json_parse(text, err, sizeof(err));
    if (!v || v->type != J_OBJ) {
        json_free(v);
        return -1;
    }
    st->active = g_boot_slot ? g_boot_slot : 'A';
    st->good = st->active;
    st->attempts = 0;
    st->restart_pending = 0;
    snprintf(st->version, sizeof(st->version), "%s", g_version);
    const jval_t *a = json_obj_get(v, "active");
    const char *s = json_str(a);
    if (s && (s[0] == 'A' || s[0] == 'B') && s[1] == '\0')
        st->active = s[0];
    const jval_t *gd = json_obj_get(v, "good");
    s = json_str(gd);
    if (s && (s[0] == 'A' || s[0] == 'B') && s[1] == '\0')
        st->good = s[0];
    const jval_t *at = json_obj_get(v, "attempts");
    if (at && at->type == J_NUM && at->number >= 0 && at->number < 1000)
        st->attempts = (int)at->number;
    const jval_t *ver = json_obj_get(v, "version");
    s = json_str(ver);
    if (s && *s)
        snprintf(st->version, sizeof(st->version), "%s", s);
    st->restart_pending =
        json_bool(json_obj_get(v, "restartPending"), 0) ? 1 : 0;
    json_free(v);
    return 0;
}

static int read_slot_state(struct slot_state *st)
{
    char *path = slot_state_path();
    if (!path)
        return -1;
    char *text = read_file(path);
    free(path);
    if (!text)
        return -1;
    int rc = parse_slot_state(text, st);
    free(text);
    return rc;
}

static int write_slot_state(const struct slot_state *st)
{
    char *path = slot_state_path();
    if (!path)
        return -1;
    char text[640];
    snprintf(text, sizeof(text),
             "{\n  \"active\": \"%c\",\n  \"good\": \"%c\",\n"
             "  \"attempts\": %d,\n  \"version\": \"%s\",\n"
             "  \"restartPending\": %s\n}\n",
             st->active, st->good, st->attempts, st->version,
             st->restart_pending ? "true" : "false");
    int rc = write_file_atomic(path, text);
    free(path);
    return rc;
}

static int data_disk_present(void)
{
    struct stat st;
    return stat(g_data_dir, &st) == 0 && S_ISDIR(st.st_mode);
}

/* Load the update config (channel + optional URL override). Missing
 * file or bad values keep the defaults. */
static void load_config(void)
{
    char *path = config_path();
    if (!path)
        return;
    char *text = read_file(path);
    free(path);
    if (!text)
        return;
    char err[256];
    jval_t *v = json_parse(text, err, sizeof(err));
    free(text);
    if (!v || v->type != J_OBJ) {
        json_free(v);
        return;
    }
    const char *s = json_str(json_obj_get(v, "channel"));
    if (s && (strcmp(s, "nightly") == 0 || strcmp(s, "stable") == 0))
        snprintf(g_channel, sizeof(g_channel), "%s", s);
    s = json_str(json_obj_get(v, "url"));
    if (s && *s)
        snprintf(g_url, sizeof(g_url), "%s", s);
    json_free(v);
}

static int save_config(void)
{
    char *path = config_path();
    if (!path)
        return -1;
    char *esc = json_escape(g_url);
    if (!esc) {
        free(path);
        return -1;
    }
    char text[1400];
    snprintf(text, sizeof(text),
             "{\n  \"channel\": \"%s\",\n  \"url\": \"%s\"\n}\n",
             g_channel, esc);
    free(esc);
    int rc = write_file_atomic(path, text);
    free(path);
    return rc;
}

/* Kernel cmdline: sevyn.slot=A|B, sevyn.live=1 and
 * sevyn.update_url=<url>. The cmdline URL wins over the config
 * file (the harness sets it). SEVYN_UPDATE_SLOT (A|B) and
 * SEVYN_UPDATE_LIVE (1) are host-test hooks: they apply only when
 * the cmdline carries no sevyn.slot= / sevyn.live= (the host's
 * own cmdline never does). */
static void parse_cmdline(void)
{
    char *text = read_file("/proc/cmdline");
    if (text) {
        char *save = NULL;
        for (char *tok = strtok_r(text, " \t\n", &save); tok;
             tok = strtok_r(NULL, " \t\n", &save)) {
            if (strncmp(tok, "sevyn.slot=", 11) == 0 && tok[11] != '\0' &&
                (tok[11] == 'A' || tok[11] == 'B') && tok[12] == '\0')
                g_boot_slot = tok[11];
            else if (strcmp(tok, "sevyn.live=1") == 0)
                g_live = 1;
            else if (strncmp(tok, "sevyn.update_url=", 17) == 0 &&
                     tok[17] != '\0')
                snprintf(g_url, sizeof(g_url), "%s", tok + 17);
        }
        free(text);
    }
    if (!g_boot_slot) {
        const char *slot = getenv("SEVYN_UPDATE_SLOT");
        if (slot && (slot[0] == 'A' || slot[0] == 'B') &&
            slot[1] == '\0')
            g_boot_slot = slot[0];
    }
    if (!g_live) {
        const char *live = getenv("SEVYN_UPDATE_LIVE");
        if (live && strcmp(live, "1") == 0)
            g_live = 1;
    }
}

static void load_version(void)
{
    char *text = read_file(g_version_file);
    if (!text)
        return;
    /* First line, trimmed of surrounding whitespace. */
    char *nl = strchr(text, '\n');
    if (nl)
        *nl = '\0';
    char *s = text;
    while (*s == ' ' || *s == '\t')
        s++;
    size_t n = strlen(s);
    while (n > 0 && (s[n - 1] == ' ' || s[n - 1] == '\t' ||
                     s[n - 1] == '\r'))
        s[--n] = '\0';
    if (*s)
        snprintf(g_version, sizeof(g_version), "%s", s);
    free(text);
}

/* --- trusted keys + feed verification --- */

struct trusted_key {
    char key_id[128];
    unsigned char pub[32];
};

struct feed_artifact {
    char kind[32];
    char url[1024];
    char sha256[65];
    unsigned long long size_bytes;
};

struct feed {
    char version[128];
    char channel[32];
    /* Optional display metadata from the signed body ("" absent). */
    char published_at[64];
    char notes[512];
    char changes[3072];
    struct feed_artifact artifacts[MAX_ARTIFACTS];
    size_t nartifacts;
};

/* Copy display text into a STATUS-safe single line: whitespace runs
 * collapse to one space, and a literal "failure=" token is defanged
 * (notes ride just before failure=, whose value may contain spaces;
 * a notes string containing " failure=" must not spoof the field
 * for the Settings parser). */
static void sanitize_display_text(const char *in, char *out, size_t cap)
{
    size_t n = 0;
    int pending_space = 0;
    if (!in)
        in = "";
    for (const char *p = in; *p && n + 1 < cap; p++) {
        unsigned char c = (unsigned char)*p;
        if (c < 0x20 || c == 0x7f) {
            pending_space = n > 0;
            continue;
        }
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
            pending_space = n > 0;
            continue;
        }
        if (pending_space && n + 1 < cap)
            out[n++] = ' ';
        pending_space = 0;
        if (n + 1 < cap)
            out[n++] = (char)c;
    }
    out[n] = '\0';
    for (char *p = out; (p = strstr(p, "failure=")) != NULL; p++)
        p[7] = ':';
    for (char *p = out; (p = strstr(p, "notes=")) != NULL; p++)
        p[5] = ':';
    for (char *p = out; (p = strstr(p, "changes=")) != NULL; p++)
        p[7] = ':';
}

/* Load the trust anchor. Returns the number of keys, or -1 on
 * unreadable/malformed input (fail closed: zero trusted keys). */
static int load_trusted_keys(struct trusted_key *keys, size_t cap)
{
    char *text = read_file(g_trusted_keys_path);
    if (!text)
        return -1;
    char err[256];
    jval_t *v = json_parse(text, err, sizeof(err));
    free(text);
    if (!v || v->type != J_OBJ) {
        json_free(v);
        return -1;
    }
    const jval_t *arr = json_obj_get(v, "keys");
    if (!arr || arr->type != J_ARR) {
        json_free(v);
        return -1;
    }
    int n = 0;
    for (size_t i = 0; i < json_arr_len(arr) && (size_t)n < cap; i++) {
        const jval_t *e = json_arr_get(arr, i);
        if (!e || e->type != J_OBJ)
            continue;
        const char *kid = json_str(json_obj_get(e, "keyId"));
        const jval_t *jwk = json_obj_get(e, "publicKeyJwk");
        if (!kid || !*kid || !jwk || jwk->type != J_OBJ)
            continue;
        const char *kty = json_str(json_obj_get(jwk, "kty"));
        const char *crv = json_str(json_obj_get(jwk, "crv"));
        const char *x = json_str(json_obj_get(jwk, "x"));
        if (!kty || strcmp(kty, "OKP") != 0 || !crv ||
            strcmp(crv, "Ed25519") != 0 || !x || !*x)
            continue;
        size_t plen = 0;
        unsigned char *pub = b64url_decode(x, &plen);
        if (!pub || plen != 32) {
            free(pub);
            continue;
        }
        snprintf(keys[n].key_id, sizeof(keys[n].key_id), "%s", kid);
        memcpy(keys[n].pub, pub, 32);
        free(pub);
        n++;
    }
    json_free(v);
    return n;
}

/* Last fetch failure, for the error strings: the whole reason the
 * download died (e.g. "TLS certificate verification failed:
 * self-signed certificate", "HTTP 404", "connect to
 * example.com:443 failed: Connection refused"). The old wget path
 * kept only the first line of wget's stderr, which hid the real
 * cause — the GF65's TLS failure showed only the benign "TLS
 * certificate validation not implemented" note while the handshake
 * error sat on the discarded lines. This buffer always carries
 * the full reason. */
static char g_fetch_detail[512] = "";

static void set_fetch_detail(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(g_fetch_detail, sizeof(g_fetch_detail), fmt, ap);
    va_end(ap);
}

/* --- in-daemon HTTP(S) fetch (replaces the wget subprocess) ---
 *
 * BusyBox wget can never fetch HTTPS on SevynOS: the image ships
 * Ubuntu's busybox-static verbatim, wget first tries `openssl
 * s_client` (absent from the image) and falls back to BusyBox's
 * built-in TLS, which cannot handshake against a modern server.
 * So the daemon fetches with OpenSSL directly: plain HTTP over a
 * socket, HTTPS over TLS with the peer verified against the staged
 * CA bundle, failing closed on any verification error. Follows up
 * to 5 redirects (the GitHub releases/download feed URL 302s to
 * the asset host). Streams the body to out_path. Artifact fetches
 * are resumable (Range + append, partial kept on failure — see the
 * file header); manifest fetches are not (small, must be fresh, a
 * failed one unlinks its partial). */

#define FETCH_MAX_REDIRECTS 5

struct fetch_url {
    int tls; /* 1 = https, 0 = http */
    char host[256];
    char port[8];
    char path[1024];
};

/* Split scheme://host[:port][/path...]. IPv6 literals are refused
 * (the feed and test URLs never use them); the host may be a name
 * or an IPv4 address. */
static int parse_fetch_url(const char *url, struct fetch_url *out)
{
    const char *scheme_end = strstr(url, "://");
    if (!scheme_end) {
        set_fetch_detail("invalid URL (no scheme): %.200s", url);
        return -1;
    }
    size_t scheme_len = (size_t)(scheme_end - url);
    if (scheme_len == 5 && strncmp(url, "https", 5) == 0)
        out->tls = 1;
    else if (scheme_len == 4 && strncmp(url, "http", 4) == 0)
        out->tls = 0;
    else {
        set_fetch_detail("unsupported URL scheme: %.200s", url);
        return -1;
    }
    const char *rest = scheme_end + 3;
    if (rest[0] == '[') {
        set_fetch_detail("IPv6 URL literals are not supported: %.200s",
                         url);
        return -1;
    }
    const char *slash = strchr(rest, '/');
    const char *host_end = slash ? slash : rest + strlen(rest);
    const char *colon = memchr(rest, ':', (size_t)(host_end - rest));
    const char *host_start = rest;
    const char *host_stop = colon ? colon : host_end;
    if (host_stop - host_start < 1 ||
        host_stop - host_start >= (ptrdiff_t)sizeof(out->host)) {
        set_fetch_detail("invalid URL host: %.200s", url);
        return -1;
    }
    memcpy(out->host, host_start, (size_t)(host_stop - host_start));
    out->host[host_stop - host_start] = '\0';
    if (colon) {
        const char *port_start = colon + 1;
        if (port_start >= host_end ||
            (size_t)(host_end - port_start) >= sizeof(out->port)) {
            set_fetch_detail("invalid URL port: %.200s", url);
            return -1;
        }
        memcpy(out->port, port_start, (size_t)(host_end - port_start));
        out->port[host_end - port_start] = '\0';
        for (const char *p = out->port; *p; p++)
            if (*p < '0' || *p > '9') {
                set_fetch_detail("invalid URL port: %.200s", url);
                return -1;
            }
    } else {
        snprintf(out->port, sizeof(out->port), "%d",
                 out->tls ? 443 : 80);
    }
    if (slash) {
        if (strlen(slash) >= sizeof(out->path)) {
            set_fetch_detail("URL path too long: %.200s", url);
            return -1;
        }
        snprintf(out->path, sizeof(out->path), "%s", slash);
    } else {
        snprintf(out->path, sizeof(out->path), "/");
    }
    return 0;
}

static int is_default_port(const struct fetch_url *u)
{
    return (u->tls && strcmp(u->port, "443") == 0) ||
           (!u->tls && strcmp(u->port, "80") == 0);
}

/* "scheme://host[:port]" for the request line's Host header and for
 * building redirect targets. */
static void url_origin(const struct fetch_url *u, char *out, size_t cap)
{
    snprintf(out, cap, "%s://%s%s%s", u->tls ? "https" : "http",
             u->host, is_default_port(u) ? "" : ":",
             is_default_port(u) ? "" : u->port);
}

static int connect_with_timeout(const char *host, const char *port,
                                int timeout_s)
{
    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    struct addrinfo *res = NULL;
    int gai = getaddrinfo(host, port, &hints, &res);
    if (gai != 0) {
        set_fetch_detail("cannot resolve host %s: %s", host,
                         gai_strerror(gai));
        return -1;
    }
    int fd = -1;
    int last_err = ECONNREFUSED;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd < 0)
            continue;
        int flags = fcntl(fd, F_GETFL, 0);
        if (flags < 0) {
            close(fd);
            fd = -1;
            continue;
        }
        fcntl(fd, F_SETFL, flags | O_NONBLOCK);
        int rc = connect(fd, ai->ai_addr, ai->ai_addrlen);
        if (rc != 0 && errno == EINPROGRESS) {
            struct pollfd pfd = { .fd = fd, .events = POLLOUT };
            int pr = poll(&pfd, 1, timeout_s * 1000);
            if (pr > 0) {
                int soerr = 0;
                socklen_t sl = sizeof(soerr);
                if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &soerr, &sl) == 0 &&
                    soerr == 0)
                    rc = 0;
                else {
                    last_err = soerr ? soerr : ECONNREFUSED;
                    close(fd);
                    fd = -1;
                    continue;
                }
            } else {
                last_err = (pr == 0) ? ETIMEDOUT : errno;
                close(fd);
                fd = -1;
                continue;
            }
        }
        if (rc != 0) {
            last_err = errno;
            close(fd);
            fd = -1;
            continue;
        }
        /* Connected: blocking again, with per-operation timeouts. */
        fcntl(fd, F_SETFL, flags);
        struct timeval tv;
        tv.tv_sec = timeout_s;
        tv.tv_usec = 0;
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
        break;
    }
    freeaddrinfo(res);
    if (fd < 0) {
        if (last_err == ETIMEDOUT)
            set_fetch_detail("connect to %s:%s timed out", host, port);
        else
            set_fetch_detail("connect to %s:%s failed: %s", host, port,
                             strerror(last_err));
    }
    return fd;
}

static int is_ip_literal(const char *host)
{
    struct in_addr a4;
    struct in6_addr a6;
    return inet_pton(AF_INET, host, &a4) == 1 ||
           inet_pton(AF_INET6, host, &a6) == 1;
}

/* Wrap a connected socket in TLS, verifying the peer against the
 * staged CA bundle and failing closed on any error. On success
 * *ctx_out owns the context (free it after SSL_free). */
static SSL *tls_wrap(int fd, const struct fetch_url *u, SSL_CTX **ctx_out)
{
    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (!ctx) {
        set_fetch_detail("TLS setup failed: %s",
                         ERR_error_string(ERR_get_error(), NULL));
        return NULL;
    }
    SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
    if (SSL_CTX_load_verify_locations(ctx, g_ca_bundle, NULL) != 1) {
        set_fetch_detail("cannot load CA bundle %s", g_ca_bundle);
        SSL_CTX_free(ctx);
        return NULL;
    }
    SSL *ssl = SSL_new(ctx);
    if (!ssl) {
        set_fetch_detail("TLS setup failed: %s",
                         ERR_error_string(ERR_get_error(), NULL));
        SSL_CTX_free(ctx);
        return NULL;
    }
    SSL_set_fd(ssl, fd);
    /* Hostname verification, fail closed: the handshake fails
     * unless the certificate is valid for this host. No SNI for
     * IP literals (the name is an address, not a hostname). */
    if (SSL_set1_host(ssl, u->host) != 1) {
        set_fetch_detail("TLS setup failed: hostname check");
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return NULL;
    }
    if (!is_ip_literal(u->host) &&
        SSL_set_tlsext_host_name(ssl, u->host) != 1) {
        set_fetch_detail("TLS setup failed: SNI");
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return NULL;
    }
    if (SSL_connect(ssl) != 1) {
        /* A failed handshake can BE a verification failure: the
         * verify result is set even when the handshake aborts on
         * the cert, so report that precisely instead of the
         * generic handshake error — "verification failed" tells
         * the operator the cert was refused, not the network. */
        long verify = SSL_get_verify_result(ssl);
        if (verify != X509_V_OK) {
            set_fetch_detail("TLS certificate verification failed: %s",
                             X509_verify_cert_error_string(verify));
        } else {
            unsigned long e = ERR_get_error();
            set_fetch_detail("TLS handshake failed: %s",
                             e ? ERR_error_string(e, NULL) : "unknown error");
        }
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return NULL;
    }
    long verify = SSL_get_verify_result(ssl);
    if (verify != X509_V_OK) {
        set_fetch_detail("TLS certificate verification failed: %s",
                         X509_verify_cert_error_string(verify));
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return NULL;
    }
    *ctx_out = ctx;
    return ssl;
}

/* Byte-progress callback for artifact downloads (the apply child
 * installs it; manifest fetches leave it NULL). Called with the
 * cumulative bytes written for the current file, reset to 0 when a
 * (re)attempt starts writing the body. */
static void (*g_fetch_progress_cb)(unsigned long long file_done);
static unsigned long long g_fetch_file_done = 0;

struct fetch_stream {
    int fd;
    SSL *ssl; /* NULL for plain HTTP */
    unsigned char buf[8192];
    size_t len;
    size_t pos;
};

/* Fill the buffer; returns bytes available (>0), 0 on clean EOF,
 * -1 on error. */
static int stream_fill(struct fetch_stream *s)
{
    if (s->pos < s->len)
        return (int)(s->len - s->pos);
    ssize_t n;
    if (s->ssl)
        n = SSL_read(s->ssl, s->buf, (int)sizeof(s->buf));
    else
        n = recv(s->fd, s->buf, sizeof(s->buf), 0);
    if (n <= 0)
        return (int)n; /* 0 = EOF, <0 = error */
    s->len = (size_t)n;
    s->pos = 0;
    return (int)n;
}

/* Read exactly n bytes into out (buffered). 0 = ok, -1 = EOF/error. */
static int stream_read_exact(struct fetch_stream *s, void *out, size_t n)
{
    unsigned char *dst = out;
    while (n > 0) {
        if (s->pos >= s->len) {
            if (stream_fill(s) <= 0)
                return -1;
        }
        size_t avail = s->len - s->pos;
        size_t take = avail < n ? avail : n;
        memcpy(dst, s->buf + s->pos, take);
        s->pos += take;
        dst += take;
        n -= take;
    }
    return 0;
}

/* Read one CRLF-terminated line (without the terminator).
 * Returns 0 = ok, -1 = EOF/error, -2 = line too long. A too-long
 * line is consumed through its newline (out holds its first cap-1
 * bytes), so the stream is positioned at the next line and the
 * caller can skip it instead of failing: the fetch only needs
 * Content-Length, Transfer-Encoding and Location, and real servers
 * send headers this parser must not choke on — GitHub's
 * Content-Security-Policy on the releases/download 302 is ~4.2 KiB. */
static int stream_read_line(struct fetch_stream *s, char *out, size_t cap)
{
    size_t n = 0;
    int too_long = 0;
    for (;;) {
        if (s->pos >= s->len) {
            if (stream_fill(s) <= 0)
                return -1;
        }
        unsigned char c = s->buf[s->pos++];
        if (c == '\n')
            break;
        if (c == '\r')
            continue;
        if (too_long)
            continue;
        if (n + 1 >= cap) {
            too_long = 1;
            continue;
        }
        out[n++] = (char)c;
    }
    out[n] = '\0';
    return too_long ? -2 : 0;
}

/* Write all bytes (plain or TLS). 0 = ok, -1 = error. */
static int stream_write_all(struct fetch_stream *s, const void *buf, size_t n)
{
    const unsigned char *p = buf;
    while (n > 0) {
        int w;
        if (s->ssl)
            w = SSL_write(s->ssl, p, (int)n);
        else
            w = (int)send(s->fd, p, n, 0);
        if (w <= 0)
            return -1;
        p += (size_t)w;
        n -= (size_t)w;
    }
    return 0;
}

static int stream_body_length(struct fetch_stream *st, FILE *out,
                              unsigned long long remaining)
{
    unsigned char buf[65536];
    while (remaining > 0) {
        size_t want = remaining < sizeof(buf) ? (size_t)remaining : sizeof(buf);
        if (stream_read_exact(st, buf, want) != 0) {
            set_fetch_detail("download truncated");
            return -1;
        }
        if (fwrite(buf, 1, want, out) != want) {
            set_fetch_detail("write failed: %s", strerror(errno));
            return -1;
        }
        g_fetch_file_done += want;
        if (g_fetch_progress_cb)
            g_fetch_progress_cb(g_fetch_file_done);
        remaining -= want;
    }
    return 0;
}

static int stream_body_eof(struct fetch_stream *st, FILE *out)
{
    for (;;) {
        int n = stream_fill(st);
        if (n < 0) {
            set_fetch_detail("download failed: %s",
                             errno ? strerror(errno) : "connection closed");
            return -1;
        }
        if (n == 0)
            return 0;
        if (fwrite(st->buf + st->pos, 1, (size_t)n, out) != (size_t)n) {
            set_fetch_detail("write failed: %s", strerror(errno));
            return -1;
        }
        g_fetch_file_done += (unsigned long long)n;
        if (g_fetch_progress_cb)
            g_fetch_progress_cb(g_fetch_file_done);
        st->pos += (size_t)n;
    }
}

static int stream_body_chunked(struct fetch_stream *st, FILE *out)
{
    char line[256];
    for (;;) {
        if (stream_read_line(st, line, sizeof(line)) != 0) {
            set_fetch_detail("truncated chunked body");
            return -1;
        }
        char *semi = strchr(line, ';');
        if (semi)
            *semi = '\0';
        unsigned long chunk = strtoul(line, NULL, 16);
        if (chunk == 0) {
            /* Trailers until an empty line. */
            for (;;) {
                if (stream_read_line(st, line, sizeof(line)) != 0) {
                    set_fetch_detail("truncated chunked trailer");
                    return -1;
                }
                if (line[0] == '\0')
                    return 0;
            }
        }
        if (stream_body_length(st, out, (unsigned long long)chunk) != 0)
            return -1;
        /* Chunk terminator CRLF. */
        if (stream_read_line(st, line, sizeof(line)) != 0) {
            set_fetch_detail("truncated chunked body");
            return -1;
        }
    }
}

/* Resolve a Location value against the fetched URL (absolute URL,
 * absolute path, or relative path). */
static int resolve_redirect(const struct fetch_url *u, const char *loc,
                            char *out, size_t cap)
{
    if (strncmp(loc, "http://", 7) == 0 || strncmp(loc, "https://", 8) == 0) {
        if (snprintf(out, cap, "%s", loc) >= (int)cap) {
            set_fetch_detail("redirect URL too long");
            return -1;
        }
        return 0;
    }
    char origin[512];
    url_origin(u, origin, sizeof(origin));
    if (loc[0] == '/') {
        if (snprintf(out, cap, "%s%s", origin, loc) >= (int)cap) {
            set_fetch_detail("redirect URL too long");
            return -1;
        }
        return 0;
    }
    /* Relative to the current path's directory. */
    const char *last_slash = strrchr(u->path, '/');
    size_t dir_len = last_slash ? (size_t)(last_slash - u->path) + 1 : 1;
    if (snprintf(out, cap, "%s%.*s%s", origin, (int)dir_len, u->path, loc) >=
        (int)cap) {
        set_fetch_detail("redirect URL too long");
        return -1;
    }
    return 0;
}

/* One request/response exchange on an already-connected stream.
 * Returns 0 = body written to out_path, 1 = redirect (next URL in
 * next_url), -1 = failed (detail set). resume_from > 0 asks for
 * Range: bytes=<resume_from>- (sent on every redirect hop: the
 * GitHub 302 target is the host that must honor it); expected is
 * the signed size (0 = unknown, manifest). */
static int fetch_exchange(struct fetch_stream *st, const struct fetch_url *u,
                          const char *out_path,
                          char *next_url, size_t next_cap,
                          unsigned long long resume_from,
                          unsigned long long expected)
{
    char range_hdr[64] = "";
    if (resume_from > 0)
        snprintf(range_hdr, sizeof(range_hdr),
                 "Range: bytes=%llu-\r\n", resume_from);
    char req[2048];
    int n = snprintf(req, sizeof(req),
                     "GET %s HTTP/1.1\r\n"
                     "Host: %s%s%s\r\n"
                     "User-Agent: sevyn-updated\r\n"
                     "Accept: */*\r\n"
                     "%s"
                     "Connection: close\r\n\r\n",
                     u->path, u->host,
                     is_default_port(u) ? "" : ":",
                     is_default_port(u) ? "" : u->port, range_hdr);
    if (n < 0 || n >= (int)sizeof(req)) {
        set_fetch_detail("request too long");
        return -1;
    }
    if (stream_write_all(st, req, (size_t)n) != 0) {
        set_fetch_detail("request failed: %s",
                         errno ? strerror(errno) : "connection closed");
        return -1;
    }
    /* 16 KiB: GitHub's Content-Security-Policy header on the
     * releases/download 302 is ~4.2 KiB, over the old 4 KiB cap. */
    char line[16384];
    int sr = stream_read_line(st, line, sizeof(line));
    if (sr == -2) {
        set_fetch_detail("HTTP response line too long");
        return -1;
    }
    if (sr != 0) {
        set_fetch_detail("no response from %s", u->host);
        return -1;
    }
    int status = 0;
    if (sscanf(line, "HTTP/%*d.%*d %d", &status) != 1) {
        set_fetch_detail("bad HTTP response: %.120s", line);
        return -1;
    }
    /* Headers. */
    long content_length = -1;
    long long range_start = -1;
    int chunked = 0;
    char location[2048] = "";
    size_t header_bytes = 0;
    for (;;) {
        int hr = stream_read_line(st, line, sizeof(line));
        if (hr == -1) {
            set_fetch_detail("truncated HTTP headers");
            return -1;
        }
        if (hr == -2) {
            /* Overlong header line (GitHub's Content-Security-Policy
             * on the 302 is ~4.2 KiB). Only Content-Length,
             * Transfer-Encoding and Location matter here, so skip it
             * and keep parsing. Count a full buffer against the
             * total-headers cap so a flood of giant lines still
             * trips it. */
            header_bytes += sizeof(line);
            if (header_bytes > 65536) {
                set_fetch_detail("HTTP headers too large");
                return -1;
            }
            continue;
        }
        header_bytes += strlen(line) + 2;
        if (header_bytes > 65536) {
            set_fetch_detail("HTTP headers too large");
            return -1;
        }
        if (line[0] == '\0')
            break;
        /* Header names are case-insensitive. */
        if (strncasecmp(line, "Content-Length:", 15) == 0) {
            content_length = strtol(line + 15, NULL, 10);
            if (content_length < 0)
                content_length = -1;
        } else if (strncasecmp(line, "Transfer-Encoding:", 18) == 0) {
            if (strcasestr(line + 18, "chunked") != NULL)
                chunked = 1;
        } else if (strncasecmp(line, "Content-Range:", 14) == 0) {
            /* "bytes <start>-<end>/<total|*>" */
            const char *v = line + 14;
            while (*v == ' ' || *v == '\t')
                v++;
            long long rs = -1;
            if (sscanf(v, "bytes %lld-", &rs) == 1)
                range_start = rs;
        } else if (strncasecmp(line, "Location:", 9) == 0) {
            const char *v = line + 9;
            while (*v == ' ' || *v == '\t')
                v++;
            snprintf(location, sizeof(location), "%.2047s", v);
        }
    }
    if ((status == 301 || status == 302 || status == 303 ||
         status == 307 || status == 308) && location[0]) {
        if (resolve_redirect(u, location, next_url, next_cap) != 0)
            return -1;
        return 1;
    }
    if (status == 301 || status == 302 || status == 303 ||
        status == 307 || status == 308) {
        set_fetch_detail("redirect without Location (HTTP %d)", status);
        return -1;
    }
    if (status == 416 && resume_from > 0) {
        /* Range not satisfiable: the partial already holds the
         * whole file (expected size reached) or is stale garbage
         * past the end. Complete = success (sha256 still gates);
         * stale = drop it so the retry starts fresh. */
        if (expected > 0 && resume_from >= expected)
            return 0;
        unlink(out_path);
        set_fetch_detail("HTTP 416 (stale partial discarded)");
        return -1;
    }
    if (status != 200 && status != 206) {
        set_fetch_detail("HTTP %d", status);
        return -1;
    }
    int append = 0;
    if (status == 206) {
        if (resume_from == 0 || range_start != (long long)resume_from) {
            /* A 206 that does not start exactly where the partial
             * ends would splice wrong bytes; discard and retry
             * from zero rather than trust it. */
            unlink(out_path);
            set_fetch_detail(
                "range mismatch (server resumed at %lld, partial "
                "holds %llu bytes; partial discarded)",
                range_start, resume_from);
            return -1;
        }
        append = 1;
    }
    /* 200 to a Range request = server ignored it: truncate and
     * take the whole body (correct, just not resumed). */
    FILE *out = fopen(out_path, append ? "ab" : "wb");
    if (!out) {
        set_fetch_detail("cannot write %s: %s", out_path, strerror(errno));
        return -1;
    }
    g_fetch_file_done = append ? resume_from : 0;
    if (g_fetch_progress_cb)
        g_fetch_progress_cb(g_fetch_file_done);
    int ok = 0;
    if (chunked)
        ok = stream_body_chunked(st, out);
    else if (content_length >= 0)
        ok = stream_body_length(st, out, (unsigned long long)content_length);
    else
        ok = stream_body_eof(st, out);
    /* Flush to the disk even on failure: the partial is the resume
     * point, and a power cut right after a dropped connection must
     * not roll it back to zero. */
    if (fflush(out) != 0)
        ok = -1;
    else if (fsync(fileno(out)) != 0 && ok == 0)
        ok = -1;
    if (fclose(out) != 0)
        ok = -1;
    if (ok != 0) {
        /* Keep the partial: the next attempt resumes from it. The
         * manifest caller unlinks its own partial (never resumed);
         * artifact partials are sha256-gated before install. */
        if (g_fetch_detail[0] == '\0')
            set_fetch_detail("write failed: %s", strerror(errno));
        return -1;
    }
    return 0;
}

static int fetch_once(const char *url, const char *out_path, int timeout_s,
                      unsigned long long resume_from,
                      unsigned long long expected)
{
    char cur[2048];
    if (snprintf(cur, sizeof(cur), "%s", url) >= (int)sizeof(cur)) {
        set_fetch_detail("URL too long: %.200s", url);
        return -1;
    }
    for (int hop = 0; hop <= FETCH_MAX_REDIRECTS; hop++) {
        struct fetch_url u;
        if (parse_fetch_url(cur, &u) != 0)
            return -1;
        int fd = connect_with_timeout(u.host, u.port, timeout_s);
        if (fd < 0)
            return -1;
        SSL_CTX *ctx = NULL;
        SSL *ssl = NULL;
        if (u.tls) {
            ssl = tls_wrap(fd, &u, &ctx);
            if (!ssl) {
                close(fd);
                return -1;
            }
        }
        struct fetch_stream st = { .fd = fd, .ssl = ssl, .len = 0, .pos = 0 };
        int rc = fetch_exchange(&st, &u, out_path, cur, sizeof(cur),
                                resume_from, expected);
        /* fetch_exchange returns: 0 done, 1 redirect (cur updated),
         * -1 failed. */
        if (ssl) {
            SSL_free(ssl);
            SSL_CTX_free(ctx);
        }
        close(fd);
        if (rc == 0)
            return 0;
        if (rc == 1)
            continue;
        return -1;
    }
    set_fetch_detail("too many redirects (over %d)", FETCH_MAX_REDIRECTS);
    return -1;
}

/* Retry a download: one transient failure (flaky wifi, a dropped
 * connection, a server blip) must not strand the device on a stale
 * build. Each attempt logs its reason; the caller keeps the whole
 * reason text, so a future failure shows its real cause. A
 * resumable fetch (artifacts) re-stats the partial before every
 * attempt and resumes where the last one stopped — across attempts,
 * applies, cancels and reboots; a complete partial needs no fetch
 * at all (sha256 verification still gates the install). */
#define FETCH_ATTEMPTS 3
static int run_fetch(const char *url, const char *out_path, int timeout_s,
                     int resumable, unsigned long long expected)
{
    for (int attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
        unsigned long long resume_from = 0;
        if (resumable) {
            struct stat st;
            if (stat(out_path, &st) == 0 && st.st_size > 0) {
                resume_from = (unsigned long long)st.st_size;
                if (expected > 0 && resume_from == expected)
                    return 0; /* already whole; verify next */
                if (expected > 0 && resume_from > expected) {
                    unlink(out_path); /* oversize: cannot be ours */
                    resume_from = 0;
                }
            }
            if (resume_from > 0)
                log_line("UPDATE resuming download at %llu of %llu "
                         "bytes (%s)",
                         resume_from, expected, url);
        }
        if (fetch_once(url, out_path, timeout_s, resume_from,
                       expected) == 0)
            return 0;
        log_line("UPDATE download attempt %d/%d failed: %s (%s)", attempt,
                 FETCH_ATTEMPTS, url, g_fetch_detail);
        if (!resumable)
            unlink(out_path);
        if (attempt < FETCH_ATTEMPTS)
            sleep(1);
    }
    return -1;
}

/* Fetch + verify the feed. On success fills `feed` and returns 0.
 * On failure returns -1 and writes a one-line reason into err. */
static int fetch_feed(struct feed *feed, char *err, size_t errcap)
{
    if (!data_disk_present()) {
        snprintf(err, errcap, "no-data-disk");
        return -1;
    }
    if (mkdir_p(g_tmp_dir) != 0) {
        snprintf(err, errcap, "cannot create tmp dir");
        return -1;
    }
    char manifest_path[PATH_MAX];
    snprintf(manifest_path, sizeof(manifest_path), "%s/manifest.%ld.json",
             g_tmp_dir, (long)getpid());
    if (run_fetch(g_url, manifest_path, FETCH_MANIFEST_TIMEOUT, 0, 0) != 0) {
        snprintf(err, errcap, "download failed: %.400s (%.400s)", g_url,
                 g_fetch_detail);
        unlink(manifest_path);
        return -1;
    }
    char *text = read_file(manifest_path);
    unlink(manifest_path);
    if (!text) {
        snprintf(err, errcap, "cannot read downloaded manifest");
        return -1;
    }
    char jerr[256];
    jval_t *v = json_parse(text, jerr, sizeof(jerr));
    if (!v || v->type != J_OBJ) {
        snprintf(err, errcap, "manifest is not valid JSON: %s", jerr);
        json_free(v);
        free(text);
        return -1;
    }
    /* Field validation (before any trust decision the shape must be
     * sane). */
    const char *version = json_str(json_obj_get(v, "version"));
    const char *channel = json_str(json_obj_get(v, "channel"));
    const jval_t *arts = json_obj_get(v, "artifacts");
    if (!version || !*version) {
        snprintf(err, errcap, "manifest has no version");
        json_free(v);
        free(text);
        return -1;
    }
    if (!channel || !*channel) {
        snprintf(err, errcap, "manifest has no channel");
        json_free(v);
        free(text);
        return -1;
    }
    /* ARM A4: arch-mismatch refusal. Feed "arch" must match this
     * device's build arch; legacy feeds without arch are x86-only,
     * so an aarch64 device refuses them and vice versa. */
    {
        const char *arch = json_str(json_obj_get(v, "arch"));
        const char *device_arch =
#if defined(__aarch64__)
            "aarch64";
#else
            "x86" "_64";
#endif
        if (!arch || !*arch) arch = "x86" "_64";
        if (strcmp(arch, device_arch) != 0) {
            snprintf(err, errcap,
                     "arch mismatch: feed is %s, device is %s", arch,
                     device_arch);
            json_free(v);
            free(text);
            return -1;
        }
    }
    if (strcmp(channel, g_channel) != 0) {
        snprintf(err, errcap,
                 "channel mismatch: feed is %s, device is %s", channel,
                 g_channel);
        json_free(v);
        free(text);
        return -1;
    }
    if (!arts || arts->type != J_ARR) {
        snprintf(err, errcap, "manifest has no artifacts array");
        json_free(v);
        free(text);
        return -1;
    }
    memset(feed, 0, sizeof(*feed));
    snprintf(feed->version, sizeof(feed->version), "%s", version);
    snprintf(feed->channel, sizeof(feed->channel), "%s", channel);
    /* Display metadata (optional; inside the signed body, so as
     * trustworthy as the version). Sanitized for the STATUS line. */
    sanitize_display_text(json_str(json_obj_get(v, "publishedAt")),
                          feed->published_at,
                          sizeof(feed->published_at));
    sanitize_display_text(json_str(json_obj_get(v, "releaseNotes")),
                          feed->notes, sizeof(feed->notes));
    {
        const jval_t *ch = json_obj_get(v, "changes");
        size_t used = 0;
        if (ch && ch->type == J_ARR) {
            for (size_t i = 0; i < json_arr_len(ch) && i < 21; i++) {
                char item[201];
                sanitize_display_text(json_str(json_arr_get(ch, i)),
                                      item, sizeof(item));
                if (!item[0])
                    continue;
                size_t need = strlen(item) + (used ? 1 : 0);
                if (used + need + 1 > sizeof(feed->changes))
                    break;
                if (used)
                    feed->changes[used++] = '\x1f';
                memcpy(feed->changes + used, item, strlen(item) + 1);
                used += strlen(item);
            }
        }
    }
    for (size_t i = 0; i < json_arr_len(arts); i++) {
        const jval_t *a = json_arr_get(arts, i);
        if (!a || a->type != J_OBJ)
            continue;
        const char *kind = json_str(json_obj_get(a, "kind"));
        const char *url = json_str(json_obj_get(a, "url"));
        const char *sha = json_str(json_obj_get(a, "sha256"));
        const jval_t *sz = json_obj_get(a, "sizeBytes");
        if (!kind || !url || !sha || !sz || sz->type != J_NUM ||
            !sz->numraw)
            continue;
        if (strncmp(url, "http://", 7) != 0 &&
            strncmp(url, "https://", 8) != 0)
            continue;
        if (!is_hex(sha, 64))
            continue;
        /* sizeBytes must be a plain non-negative integer lexeme. */
        int ok = sz->numraw[0] != '\0';
        for (const char *p = sz->numraw; *p; p++)
            if (!isdigit((unsigned char)*p))
                ok = 0;
        if (!ok)
            continue;
        if (feed->nartifacts >= MAX_ARTIFACTS)
            continue;
        struct feed_artifact *fa = &feed->artifacts[feed->nartifacts++];
        snprintf(fa->kind, sizeof(fa->kind), "%s", kind);
        snprintf(fa->url, sizeof(fa->url), "%s", url);
        snprintf(fa->sha256, sizeof(fa->sha256), "%s", sha);
        fa->size_bytes = strtoull(sz->numraw, NULL, 10);
    }
    /* The feed must carry a complete installable set (ESP slice
     * 2): vmlinuz + (boot-initramfs + rootfs) for the boot-only
     * layout, or vmlinuz + initramfs (full/transition image,
     * rootfs optionally pre-staged). A boot-initramfs WITHOUT
     * rootfs is refused outright — falling back to the transition
     * artifact would loop forever installing the transition
     * system, and booting boot-only without a rootfs is the loud
     * recovery shell. Fail closed. */
    const struct feed_artifact *kern = NULL;
    const struct feed_artifact *initrd = NULL;
    const struct feed_artifact *boot = NULL;
    const struct feed_artifact *rootfs = NULL;
    for (size_t i = 0; i < feed->nartifacts; i++) {
        if (strcmp(feed->artifacts[i].kind, "vmlinuz") == 0)
            kern = &feed->artifacts[i];
        else if (strcmp(feed->artifacts[i].kind, "initramfs") == 0)
            initrd = &feed->artifacts[i];
        else if (strcmp(feed->artifacts[i].kind,
                        "boot-initramfs") == 0)
            boot = &feed->artifacts[i];
        else if (strcmp(feed->artifacts[i].kind, "rootfs") == 0)
            rootfs = &feed->artifacts[i];
    }
    if (!kern || (boot && !rootfs) || (!boot && !initrd)) {
        snprintf(err, errcap,
                 "manifest lacks a complete artifact set "
                 "(need vmlinuz + boot-initramfs + rootfs, or "
                 "vmlinuz + initramfs)");
        json_free(v);
        free(text);
        return -1;
    }
    /* Signature verification (the established rule): at least one
     * signature from a trusted keyId must verify over the canonical
     * body. */
    struct trusted_key keys[MAX_KEYS];
    int nkeys = load_trusted_keys(keys, MAX_KEYS);
    if (nkeys <= 0) {
        snprintf(err, errcap,
                 "no trusted update keys are configured on this "
                 "device — refusing to trust the feed");
        json_free(v);
        free(text);
        return -1;
    }
    const jval_t *sigs = json_obj_get(v, "signatures");
    if (!sigs || sigs->type != J_OBJ || sigs->len == 0) {
        snprintf(err, errcap,
                 "the feed is not signed (missing \"signatures\") — "
                 "refusing to trust it");
        json_free(v);
        free(text);
        return -1;
    }
    char *body = canonical_feed_body(v);
    if (!body) {
        snprintf(err, errcap, "cannot canonicalize manifest");
        json_free(v);
        free(text);
        return -1;
    }
    int saw_trusted = 0;
    int verified = 0;
    char verified_kid[128] = "";
    for (int i = 0; i < nkeys; i++) {
        const jval_t *sigv = json_obj_get(sigs, keys[i].key_id);
        const char *enc = json_str(sigv);
        if (!enc)
            continue;
        saw_trusted = 1;
        size_t siglen = 0;
        unsigned char *sig = b64_decode(enc, &siglen);
        if (!sig || siglen != 64) {
            free(sig);
            continue;
        }
        if (ed25519_verify(keys[i].pub, sig, (const unsigned char *)body,
                           strlen(body))) {
            verified = 1;
            /* Key ids are short in practice, but the JSON string
             * is unbounded — bound the copy to the buffer. */
            snprintf(verified_kid, sizeof(verified_kid), "%.120s",
                     keys[i].key_id);
            free(sig);
            break;
        }
        free(sig);
    }
    free(body);
    if (!verified) {
        if (!saw_trusted)
            snprintf(err, errcap,
                     "the feed carries no signature from a trusted "
                     "key");
        else
            snprintf(err, errcap,
                     "a trusted signature is present but does not "
                     "verify — the feed may have been tampered with");
        json_free(v);
        free(text);
        return -1;
    }
    log_line("UPDATE feed verified version=%s channel=%s key=%s",
             feed->version, feed->channel, verified_kid);
    json_free(v);
    free(text);
    return 0;
}

/* --- apply (runs in a forked child) --- */

static const struct feed_artifact *feed_find(const struct feed *feed,
                                             const char *kind)
{
    for (size_t i = 0; i < feed->nartifacts; i++)
        if (strcmp(feed->artifacts[i].kind, kind) == 0)
            return &feed->artifacts[i];
    return NULL;
}

/* ESP slice 2 artifact selection: what this updater downloads and
 * installs from a feed. Boot kinds present -> boot-initramfs +
 * rootfs, and the transition "initramfs" artifact is never
 * downloaded. No boot kind -> the full initramfs, with rootfs
 * pre-staged into the slot when the feed carries one (transition
 * publish). initrd is what lands as slots/<slot>/initramfs.cpio.gz
 * (and on the ESP); rootfs lands as slots/<slot>/rootfs.cpio.zst
 * or is NULL. Feed validation guarantees kern + initrd exist. */
struct feed_selection {
    const struct feed_artifact *kern;
    const struct feed_artifact *initrd;
    const struct feed_artifact *rootfs;
    int boot_only;
};

static struct feed_selection feed_select(const struct feed *feed)
{
    struct feed_selection sel;
    sel.kern = feed_find(feed, "vmlinuz");
    const struct feed_artifact *boot =
        feed_find(feed, "boot-initramfs");
    sel.rootfs = feed_find(feed, "rootfs");
    sel.boot_only = boot != NULL;
    sel.initrd = boot ? boot : feed_find(feed, "initramfs");
    return sel;
}

static unsigned long long selection_bytes(
    const struct feed_selection *sel)
{
    unsigned long long total =
        (sel->kern ? sel->kern->size_bytes : 0) +
        (sel->initrd ? sel->initrd->size_bytes : 0);
    /* Transition publish: the full initramfs and the rootfs are
     * the same bytes (one stage, packed once) — one download
     * installs both, so count it once. */
    if (sel->rootfs &&
        !(sel->initrd &&
          strcmp(sel->rootfs->sha256, sel->initrd->sha256) == 0))
        total += sel->rootfs->size_bytes;
    return total;
}

/* --- apply-child progress reporting ---
 * The child reports over a pipe to the parent (the only writer of
 * the progress globals): "P <phase> <done> <total>" lines and one
 * terminal "F <reason>" on failure. The parent turns these into
 * STATUS fields, EVENT APPLY PROGRESS broadcasts, and statusd keys.
 * Installing is ack-gated: the child reports phase=installing and
 * waits for the parent's go-ahead byte before touching the slot, so
 * a CANCEL can never race the flip — if CANCEL lands first the
 * parent kills the child while it still waits (nothing installed);
 * once the parent acks, its phase is installing and CANCEL is
 * refused. */
static int g_child_progress_fd = -1; /* pipe write end */
static int g_child_ack_fd = -1;      /* pipe read end */
static unsigned long long g_child_base = 0;  /* bytes before this file */
static unsigned long long g_child_total = 0; /* overall total */
static unsigned long long g_child_reported = 0;
static long long g_child_reported_ms = 0;

static void child_report(enum update_phase ph, unsigned long long done)
{
    if (g_child_progress_fd < 0)
        return;
    char line[128];
    int n = snprintf(line, sizeof(line), "P %s %llu %llu\n",
                     phase_name(ph), done, g_child_total);
    if (n > 0) {
        ssize_t w = write(g_child_progress_fd, line, (size_t)n);
        (void)w;
    }
    g_child_reported = done;
    g_child_reported_ms = now_ms();
}

/* Fetch byte callback: throttle pipe traffic to ~4/s or 256 KiB. */
static void child_fetch_progress(unsigned long long file_done)
{
    unsigned long long done = g_child_base + file_done;
    if (done >= g_child_reported &&
        done - g_child_reported < 256 * 1024 &&
        now_ms() - g_child_reported_ms < 250)
        return;
    child_report(PHASE_DOWNLOADING, done);
}

static void persist_apply_failure(const char *reason);

/* Terminal failure: log (the harness sync point), persist the
 * reason to /data/update-last-failure, report it to the parent
 * for EVENT APPLY FAILED <reason>, exit 1. */
static void child_fail(const char *reason)
{
    log_line("UPDATE APPLY FAIL %s", reason);
    persist_apply_failure(reason);
    if (g_child_progress_fd >= 0) {
        char line[640];
        int n = snprintf(line, sizeof(line), "F %.600s\n", reason);
        if (n > 0) {
            ssize_t w = write(g_child_progress_fd, line, (size_t)n);
            (void)w;
        }
    }
    _exit(1);
}

/* Resumable-download store: /data/update-downloads/<sha256>.part.
 * Keyed by the signed hash, so a partial can only ever resume the
 * exact artifact it belongs to, and the end sha256 check gates the
 * splice. On the data disk (persistent), never /tmp. */
static int download_path(const char *sha256, char *out, size_t cap)
{
    return snprintf(out, cap, "%s/update-downloads/%s.part",
                    g_data_dir, sha256) < (int)cap
               ? 0
               : -1;
}

static unsigned long long partial_bytes(const char *sha256)
{
    char path[PATH_MAX];
    struct stat st;
    if (download_path(sha256, path, sizeof(path)) != 0)
        return 0;
    if (stat(path, &st) != 0 || st.st_size < 0)
        return 0;
    return (unsigned long long)st.st_size;
}

/* Drop partials that are not the two artifacts about to download
 * (an abandoned nightly's ~467 MiB must not squat on the data disk
 * forever). Best-effort. */
static void prune_stale_downloads(const char *keep_a, const char *keep_b,
                                  const char *keep_c)
{
    char dir[PATH_MAX];
    if (snprintf(dir, sizeof(dir), "%s/update-downloads", g_data_dir) >=
        (int)sizeof(dir))
        return;
    DIR *d = opendir(dir);
    if (!d)
        return;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        size_t n = strlen(e->d_name);
        if (n <= 5 || strcmp(e->d_name + n - 5, ".part") != 0)
            continue;
        char sha[128];
        if (n - 5 >= sizeof(sha))
            continue;
        memcpy(sha, e->d_name, n - 5);
        sha[n - 5] = '\0';
        if ((keep_a && strcmp(sha, keep_a) == 0) ||
            (keep_b && strcmp(sha, keep_b) == 0) ||
            (keep_c && strcmp(sha, keep_c) == 0))
            continue;
        char path[PATH_MAX];
        if (snprintf(path, sizeof(path), "%s/%s", dir, e->d_name) <
            (int)sizeof(path)) {
            log_line("UPDATE pruning stale partial download %s",
                     e->d_name);
            unlink(path);
        }
    }
    closedir(d);
}

/* Download one artifact (resuming any partial) and verify sha256 +
 * size. The verified file lands at out_path and is KEPT there until
 * the slot flip succeeds. `base` is the bytes already done (earlier
 * artifacts) so progress is overall, not per-file. Returns 0 on
 * success. */
static int download_verified(const struct feed_artifact *fa,
                             const char *out_path, char *err, size_t errcap,
                             unsigned long long base)
{
    g_child_base = base;
    unsigned long long have = partial_bytes(fa->sha256);
    if (have > fa->size_bytes)
        have = 0; /* oversize partial is discarded by run_fetch */
    child_report(PHASE_DOWNLOADING, base + have);
    g_fetch_progress_cb = child_fetch_progress;
    int fetch_rc = run_fetch(fa->url, out_path, FETCH_ARTIFACT_TIMEOUT,
                             1, fa->size_bytes);
    g_fetch_progress_cb = NULL;
    if (fetch_rc != 0) {
        snprintf(err, errcap, "download failed: %.400s (%.400s)", fa->url,
                 g_fetch_detail);
        /* Keep the partial: Try Again / the next apply resumes. */
        return -1;
    }
    child_report(PHASE_VERIFYING, base + fa->size_bytes);
    struct stat st;
    if (stat(out_path, &st) != 0) {
        snprintf(err, errcap, "downloaded file vanished: %s", fa->kind);
        return -1;
    }
    if ((unsigned long long)st.st_size != fa->size_bytes) {
        snprintf(err, errcap,
                 "%s size mismatch: got %lld, manifest says %llu",
                 fa->kind, (long long)st.st_size, fa->size_bytes);
        /* A short file would resume; a fetch that reported success
         * at the wrong size is a server lie — discard so the retry
         * is not stuck resuming into the same wall. */
        unlink(out_path);
        return -1;
    }
    char hash[65];
    if (sha256_file_hex(out_path, hash) != 0) {
        snprintf(err, errcap, "cannot hash downloaded %s", fa->kind);
        unlink(out_path);
        return -1;
    }
    if (strcmp(hash, fa->sha256) != 0) {
        snprintf(err, errcap,
                 "%s sha256 mismatch: downloaded file does not match "
                 "the signed manifest",
                 fa->kind);
        unlink(out_path);
        return -1;
    }
    return 0;
}

/* Copy a file and fsync the destination. Used by the slot install
 * and the ESP sync (both copy across filesystems, so rename alone
 * cannot do it). Returns 0 on success. */
static int copy_file_fsync(const char *src_path, const char *dst_path)
{
    int in = open(src_path, O_RDONLY);
    if (in < 0)
        return -1;
    int out = open(dst_path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (out < 0) {
        close(in);
        return -1;
    }
    char buf[65536];
    ssize_t n;
    int ok = 1;
    while ((n = read(in, buf, sizeof(buf))) > 0) {
        ssize_t off = 0;
        while (off < n) {
            ssize_t w = write(out, buf + off, (size_t)(n - off));
            if (w <= 0) {
                ok = 0;
                break;
            }
            off += w;
        }
        if (!ok)
            break;
    }
    if (n < 0)
        ok = 0;
    if (ok && fsync(out) != 0)
        ok = 0;
    if (close(out) != 0)
        ok = 0;
    close(in);
    if (!ok) {
        unlink(dst_path);
        return -1;
    }
    return 0;
}

/* Write a verified file into the slot dir under a temp name, then
 * rename into place and fsync. Returns 0 on success. */
static int install_into_slot(const char *slot_dir, const char *name,
                             const char *src_path)
{
    char tmp[PATH_MAX];
    char dst[PATH_MAX];
    if (snprintf(tmp, sizeof(tmp), "%s/%s.tmp.%ld", slot_dir, name,
                 (long)getpid()) >= (int)sizeof(tmp))
        return -1;
    if (snprintf(dst, sizeof(dst), "%s/%s", slot_dir, name) >=
        (int)sizeof(dst))
        return -1;
    /* Downloads live on the data disk now, same filesystem as the
     * slot: hardlink into place instead of copying, so the peak is
     * one copy of the boot set on the data disk, not two — and the
     * download name survives until the flip, so an ESP-sync
     * failure still retries without re-downloading. Copy fallback
     * for any filesystem that refuses the link. */
    unlink(tmp);
    if (link(src_path, tmp) != 0 && copy_file_fsync(src_path, tmp) != 0)
        return -1;
    if (rename(tmp, dst) != 0) {
        unlink(tmp);
        return -1;
    }
    return sync_dir(slot_dir);
}

/* --- ESP sync (M9) --- */

/* 1 when both files exist and are byte-identical (sha256). */
static int file_identical(const char *a, const char *b)
{
    char ha[65], hb[65];
    return sha256_file_hex(a, ha) == 0 &&
           sha256_file_hex(b, hb) == 0 && strcmp(ha, hb) == 0;
}

/* Copy src to dst via a temp name, verifying the copy's sha256
 * matches the source's. Returns 0 on success. */
static int esp_copy_verified(const char *src, const char *dst)
{
    char hash_src[65];
    if (sha256_file_hex(src, hash_src) != 0)
        return -1;
    /* Already identical on the ESP: skip the copy. RESTART/REPAIR
     * re-sync the pending slot on every restart-pending reboot, and
     * rewriting ~650 MiB that is already byte-identical only wears
     * the ESP and delays the restart. */
    char hash_dst[65];
    if (sha256_file_hex(dst, hash_dst) == 0 &&
        strcmp(hash_src, hash_dst) == 0)
        return 0;
    char tmp[PATH_MAX];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp.%ld", dst, (long)getpid()) >=
        (int)sizeof(tmp))
        return -1;
    if (copy_file_fsync(src, tmp) != 0)
        return -1;
    char hash_tmp[65];
    if (sha256_file_hex(tmp, hash_tmp) != 0) {
        unlink(tmp);
        return -1;
    }
    if (strcmp(hash_src, hash_tmp) != 0) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, dst) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

/* Pull every `menuentry "..." { ... }` block that is NOT a SevynOS
 * entry out of an existing grub.cfg, verbatim (the installer
 * writes the Windows / Linux chainload entries; the updater must
 * never drop them when it rewrites the menu). Returns a malloc'd
 * concatenation of the blocks, or NULL when there are none. */
static char *extract_other_entries(const char *cfg_path)
{
    FILE *f = fopen(cfg_path, "r");
    if (!f)
        return NULL;
    if (fseek(f, 0, SEEK_END) != 0) {
        fclose(f);
        return NULL;
    }
    long size = ftell(f);
    if (size <= 0 || size > 65536) {
        fclose(f);
        return NULL;
    }
    rewind(f);
    char *text = malloc((size_t)size + 1);
    if (!text) {
        fclose(f);
        return NULL;
    }
    if (fread(text, 1, (size_t)size, f) != (size_t)size) {
        free(text);
        fclose(f);
        return NULL;
    }
    text[size] = '\0';
    fclose(f);
    /* Walk the menuentry blocks; keep every block whose title is
     * not "SevynOS" or "SevynOS (previous)". */
    char *kept = NULL;
    size_t kept_len = 0;
    char *scan = text;
    for (;;) {
        char *start = strstr(scan, "menuentry \"");
        if (!start)
            break;
        char *title_end = strchr(start + 11, '"');
        if (!title_end)
            break;
        size_t title_len = (size_t)(title_end - (start + 11));
        int is_sevyn =
            (title_len == 7 && strncmp(start + 11, "SevynOS", 7) == 0) ||
            (title_len == 18 &&
             strncmp(start + 11, "SevynOS (previous)", 18) == 0);
        /* The block ends at the line that is exactly "}". */
        char *end = strstr(title_end, "\n}\n");
        if (!end)
            break;
        size_t len = (size_t)(end - start) + 3; /* include "}\n" */
        if (!is_sevyn) {
            char *nkept = realloc(kept, kept_len + len + 1);
            if (!nkept) {
                free(kept);
                free(text);
                return NULL;
            }
            kept = nkept;
            memcpy(kept + kept_len, start, len);
            kept_len += len;
            kept[kept_len] = '\0';
        }
        scan = end + 3;
    }
    free(text);
    return kept;
}

/* --- ESP sync (M9, reworked 2026-11-15) --- */

/* Size of a regular file. Missing files report size 0, exists 0;
 * any other stat failure is an error. */
static int file_size_or_missing(const char *path,
                                unsigned long long *size_out,
                                int *exists_out)
{
    struct stat st;
    if (stat(path, &st) != 0) {
        if (errno == ENOENT) {
            *size_out = 0;
            *exists_out = 0;
            return 0;
        }
        return -1;
    }
    if (!S_ISREG(st.st_mode)) {
        *size_out = 0;
        *exists_out = 0;
        return 0;
    }
    *size_out = (unsigned long long)st.st_size;
    *exists_out = 1;
    return 0;
}

/* Recursive size of the regular files under dir. Used only for the
 * SEVYN_UPDATE_ESP_SIZE_BYTES host-test hook, where statvfs would
 * report the host filesystem instead of the fixture ESP. */
static int dir_usage(const char *dir, unsigned long long *used_out)
{
    DIR *d = opendir(dir);
    if (!d)
        return -1;
    unsigned long long used = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0)
            continue;
        char *child = path_join(dir, e->d_name);
        if (!child) {
            closedir(d);
            return -1;
        }
        struct stat st;
        if (lstat(child, &st) != 0) {
            free(child);
            continue;
        }
        if (S_ISDIR(st.st_mode)) {
            unsigned long long sub = 0;
            if (dir_usage(child, &sub) != 0) {
                free(child);
                closedir(d);
                return -1;
            }
            used += sub;
        } else if (S_ISREG(st.st_mode)) {
            used += (unsigned long long)st.st_size;
        }
        free(child);
    }
    closedir(d);
    *used_out = used;
    return 0;
}

/* ESP capacity + free space. Normally from statvfs; the
 * SEVYN_UPDATE_ESP_SIZE_BYTES host-test hook caps the capacity at
 * that many bytes (used measured by walking the ESP dir). */
static int esp_usage(const char *esp_dir, unsigned long long *total_out,
                     unsigned long long *avail_out, char *err, size_t errcap)
{
    if (g_esp_size && *g_esp_size) {
        char *end = NULL;
        unsigned long long total = strtoull(g_esp_size, &end, 10);
        if (end == g_esp_size || *end != '\0' || total == 0) {
            snprintf(err, errcap, "bad SEVYN_UPDATE_ESP_SIZE_BYTES: %s",
                     g_esp_size);
            return -1;
        }
        unsigned long long used = 0;
        if (dir_usage(esp_dir, &used) != 0) {
            snprintf(err, errcap, "cannot measure ESP dir %s: %s",
                     esp_dir, strerror(errno));
            return -1;
        }
        *total_out = total;
        *avail_out = used >= total ? 0 : total - used;
        return 0;
    }
    struct statvfs sv;
    if (statvfs(esp_dir, &sv) != 0) {
        snprintf(err, errcap, "cannot statfs ESP %s: %s",
                 esp_dir, strerror(errno));
        return -1;
    }
    *total_out = (unsigned long long)sv.f_blocks *
        (unsigned long long)sv.f_frsize;
    *avail_out = (unsigned long long)sv.f_bavail *
        (unsigned long long)sv.f_frsize;
    return 0;
}

static unsigned long long sat_sub(unsigned long long a,
                                  unsigned long long b)
{
    return a >= b ? a - b : 0;
}

/* A temp name is "<dst>.tmp.<pid>" — match names whose ".tmp."
 * suffix is followed only by digits, so a real file that merely
 * contains ".tmp." is never removed. */
static int is_tmp_name(const char *name)
{
    const char *t = strstr(name, ".tmp.");
    if (!t)
        return 0;
    t += 5;
    if (*t == '\0')
        return 0;
    for (const char *p = t; *p; p++) {
        if (*p < '0' || *p > '9')
            return 0;
    }
    return 1;
}

/* Remove stale temp files (<name>.tmp.<pid>) left by an interrupted
 * sync, at the ESP top level and under EFI/ubuntu (where grub.cfg's
 * temp lives). Best-effort: a leftover temp only costs space until
 * the next sync, and the space pre-check accounts for whatever is
 * still there. Returns the number removed. */
static int esp_cleanup_stale_tmps(const char *esp_dir)
{
    int removed = 0;
    char efi_ubuntu[PATH_MAX];
    const char *dirs[2];
    dirs[0] = esp_dir;
    if (snprintf(efi_ubuntu, sizeof(efi_ubuntu), "%s/EFI/ubuntu",
                 esp_dir) >= (int)sizeof(efi_ubuntu))
        dirs[1] = NULL;
    else
        dirs[1] = efi_ubuntu;
    for (int i = 0; i < 2; i++) {
        if (!dirs[i])
            continue;
        DIR *d = opendir(dirs[i]);
        if (!d)
            continue;
        struct dirent *e;
        while ((e = readdir(d)) != NULL) {
            if (!is_tmp_name(e->d_name))
                continue;
            char *child = path_join(dirs[i], e->d_name);
            if (!child)
                continue;
            struct stat st;
            if (lstat(child, &st) == 0 && S_ISREG(st.st_mode) &&
                unlink(child) == 0)
                removed++;
            free(child);
        }
        closedir(d);
    }
    return removed;
}

/* Free-space headroom the sync keeps in reserve on top of the
 * computed peak: FAT metadata + the grub.cfg rewrite + slack for
 * the next kernel growing a little. */
#define ESP_SYNC_FREE_MARGIN_BYTES (32ULL * 1024 * 1024)

/* The ESP sync core: operates on a plain directory (the mounted ESP
 * or the SEVYN_UPDATE_ESP_DIR hook), so the host unit tests
 * exercise it directly. new_* are the slot files to boot; good_*
 * are the good slot's files to preserve as /vmlinuz.prev (the
 * running kernel on apply, the good slot itself on restore).
 * Rewrites grub.cfg with the default entry, plus the "previous"
 * entry when .prev exists on disk. Returns 0 on success, -1 on
 * failure with err filled; on any failure before the grub.cfg
 * rewrite the old menu still boots — copies go through temp names
 * + rename, and the slot state is only flipped by the caller
 * after a successful sync. partuuid (M11, NULL when unknown) pins
 * sevyn.data=PARTUUID=... on the SevynOS entries; the other OS
 * entries (Windows 11, Linux, ...) in the existing grub.cfg are
 * preserved verbatim.
 *
 * Order (reworked 2026-11-15 — see the M9 header note): the stale
 * .prev is deleted BEFORE the new files land, and re-created
 * afterwards from the good slot's copy on the data partition.
 * The peak is two copies of the boot set, never three: on a
 * 1152 MiB ESP with a 437 MiB initramfs the peak is ~842 MiB. */
static int esp_sync_files(const char *esp_dir,
                          const char *new_kern, const char *new_initrd,
                          const char *new_rootfs,
                          const char *good_kern, const char *good_initrd,
                          char active_slot, char good_slot,
                          const char *partuuid, const char *new_version,
                          char *err, size_t errcap)
{
    /* Stale temps from an interrupted sync first: they inflate the
     * usage measurement and eat the space the pre-check needs. */
    int cleaned = esp_cleanup_stale_tmps(esp_dir);
    if (cleaned > 0)
        log_line("UPDATE ESP sync: removed %d stale temp file(s)", cleaned);

    /* Measure everything before touching anything. */
    unsigned long long new_kern_size, new_initrd_size;
    unsigned long long good_kern_size = 0, good_initrd_size = 0;
    unsigned long long old_kern_size, old_initrd_size;
    unsigned long long prev_kern_size, prev_initrd_size;
    int exists = 0;
    if (file_size_or_missing(new_kern, &new_kern_size, &exists) != 0 ||
        !exists) {
        snprintf(err, errcap, "ESP sync: new slot kernel missing: %s",
                 new_kern);
        log_line("UPDATE ESP SYNC FAIL %s", err);
        return -1;
    }
    if (file_size_or_missing(new_initrd, &new_initrd_size, &exists) != 0 ||
        !exists) {
        snprintf(err, errcap, "ESP sync: new slot initramfs missing: %s",
                 new_initrd);
        log_line("UPDATE ESP SYNC FAIL %s", err);
        return -1;
    }
    /* .prev is re-created from the good slot: when its files are
     * gone the update still lands, but degraded (see below). */
    int prev_available = 1;
    if (file_size_or_missing(good_kern, &good_kern_size, &exists) != 0 ||
        !exists)
        prev_available = 0;
    if (prev_available &&
        (file_size_or_missing(good_initrd, &good_initrd_size,
                              &exists) != 0 || !exists))
        prev_available = 0;
    if (!prev_available) {
        log_line("UPDATE ESP sync: good slot files missing — the GRUB "
                 "'previous' entry will be omitted; the slot restore "
                 "remains the fallback");
    }
    char old_kern[PATH_MAX], old_initrd[PATH_MAX];
    char prev_kern[PATH_MAX], prev_initrd[PATH_MAX];
    if (snprintf(old_kern, sizeof(old_kern), "%s/vmlinuz", esp_dir) >=
            (int)sizeof(old_kern) ||
        snprintf(old_initrd, sizeof(old_initrd),
                 "%s/initramfs.cpio.gz", esp_dir) >=
            (int)sizeof(old_initrd) ||
        snprintf(prev_kern, sizeof(prev_kern), "%s/vmlinuz.prev",
                 esp_dir) >= (int)sizeof(prev_kern) ||
        snprintf(prev_initrd, sizeof(prev_initrd),
                 "%s/initramfs.prev.cpio.gz", esp_dir) >=
            (int)sizeof(prev_initrd)) {
        snprintf(err, errcap, "ESP sync: ESP path too long");
        return -1;
    }
    if (file_size_or_missing(old_kern, &old_kern_size, &exists) != 0 ||
        file_size_or_missing(old_initrd, &old_initrd_size, &exists) != 0 ||
        file_size_or_missing(prev_kern, &prev_kern_size, &exists) != 0 ||
        file_size_or_missing(prev_initrd, &prev_initrd_size,
                             &exists) != 0) {
        snprintf(err, errcap, "ESP sync: cannot stat ESP files: %s",
                 strerror(errno));
        return -1;
    }
    unsigned long long total = 0, avail = 0;
    if (esp_usage(esp_dir, &total, &avail, err, errcap) != 0) {
        log_line("UPDATE ESP SYNC FAIL %s", err);
        return -1;
    }
    unsigned long long used_now = total >= avail ? total - avail : 0;
    unsigned long long prev_total = prev_kern_size + prev_initrd_size;
    /* Files already byte-identical on the ESP need no temp copy
     * (esp_copy_verified hash-skips them), so they add nothing to
     * the peak. Without this, a RESTART/REPAIR re-sync of an
     * already-correct ESP on a tight partition refused on phantom
     * temp space and the restart never happened. An identical
     * .prev is also kept, not deleted-and-recreated. */
    int same_new_kern = file_identical(new_kern, old_kern);
    int same_new_initrd = file_identical(new_initrd, old_initrd);
    int same_prev = prev_available &&
                    file_identical(good_kern, prev_kern) &&
                    file_identical(good_initrd, prev_initrd);
    unsigned long long used_after_prev_delete =
        same_prev ? used_now : sat_sub(used_now, prev_total);
    unsigned long long used_after_new =
        sat_sub(used_after_prev_delete, old_kern_size + old_initrd_size) +
        new_kern_size + new_initrd_size;
    /* Peak simultaneous usage: the new-initramfs temp (initramfs is
     * written first), the new-kernel temp, and the .prev re-creation
     * temp — whichever is largest. */
    unsigned long long peak = used_after_prev_delete +
        (same_new_initrd ? 0 : new_initrd_size);
    unsigned long long peak_kern =
        sat_sub(used_after_prev_delete,
                same_new_initrd ? 0 : old_initrd_size) +
        (same_new_initrd ? 0 : new_initrd_size) +
        (same_new_kern ? 0 : new_kern_size);
    if (peak_kern > peak)
        peak = peak_kern;
    if (prev_available && !same_prev) {
        unsigned long long peak_prev =
            used_after_new + good_kern_size + good_initrd_size;
        if (peak_prev > peak &&
            peak_prev + ESP_SYNC_FREE_MARGIN_BYTES > total &&
            peak + ESP_SYNC_FREE_MARGIN_BYTES <= total) {
            /* Degrade instead of refusing (2026-12-11 GF65: a
             * 620 MiB initramfs made peak_prev exceed the 1152 MiB
             * ESP and every apply refused silently). The new boot
             * set fits; only the .prev re-creation does not. Omit
             * the GRUB 'previous' entry — the slot restore remains
             * the fallback — and land the update. */
            log_line("UPDATE ESP sync: .prev re-creation needs %llu "
                     "MiB at peak (ESP is %llu MiB) — omitting the "
                     "'previous' entry; the slot restore remains "
                     "the fallback",
                     (peak_prev + ESP_SYNC_FREE_MARGIN_BYTES) /
                         (1024 * 1024),
                     total / (1024 * 1024));
            prev_available = 0;
        } else if (peak_prev > peak) {
            peak = peak_prev;
        }
    }
    if (peak + ESP_SYNC_FREE_MARGIN_BYTES > total) {
        snprintf(err, errcap,
                 "ESP sync needs %llu MiB at peak (ESP is %llu MiB, "
                 "%llu MiB free) — refusing before copying so the "
                 "running system keeps booting",
                 (peak + ESP_SYNC_FREE_MARGIN_BYTES) / (1024 * 1024),
                 total / (1024 * 1024), avail / (1024 * 1024));
        log_line("UPDATE ESP SYNC FAIL %s", err);
        return -1;
    }

    /* Delete the stale .prev first: the space it frees is what the
     * new temp writes need. An identical .prev stays put. */
    if (prev_total > 0 && !same_prev) {
        log_line("UPDATE ESP sync: removing stale .prev (frees %llu MiB)",
                 prev_total / (1024 * 1024));
        (void)unlink(prev_kern);
        (void)unlink(prev_initrd);
    }
    /* New initramfs first, then the new kernel: a failure here
     * leaves the old kernel in place. */
    if (esp_copy_verified(new_initrd, old_initrd) != 0) {
        snprintf(err, errcap, "ESP sync failed copying new initramfs");
        log_line("UPDATE ESP SYNC FAIL %s", err);
        return -1;
    }
    if (esp_copy_verified(new_kern, old_kern) != 0) {
        snprintf(err, errcap, "ESP sync failed copying new kernel");
        log_line("UPDATE ESP SYNC FAIL %s", err);
        return -1;
    }
    /* Re-create .prev from the good slot's copy: the same running
     * kernel the ESP had, now sourced from the data partition
     * instead of the ESP's own (deleted) copy. */
    int prev_on_disk = same_prev ? 1 : 0;
    if (prev_available && !same_prev) {
        if (esp_copy_verified(good_kern, prev_kern) != 0 ||
            esp_copy_verified(good_initrd, prev_initrd) != 0) {
            (void)unlink(prev_kern);
            (void)unlink(prev_initrd);
            log_line("UPDATE ESP sync: WARNING — could not preserve "
                     ".prev from the good slot; the GRUB 'previous' "
                     "entry will be omitted; the slot restore "
                     "remains the fallback");
            prev_available = 0;
        } else {
            prev_on_disk = 1;
        }
    }
    /* Version marker for the pair just landed (see
     * ESP_VERSION_FILE). Written after the pair, before
     * grub.cfg: a sync that cannot stamp the pair fails rather
     * than leave a falsely verified ESP. NULL version (restore:
     * the good slot's version is not recorded) removes the
     * marker — installer verification then fails closed until a
     * later verified sync or reflash. */
    {
        char marker_path[PATH_MAX];
        if (snprintf(marker_path, sizeof(marker_path), "%s/%s",
                     esp_dir, ESP_VERSION_FILE) >=
            (int)sizeof(marker_path)) {
            snprintf(err, errcap, "ESP sync: marker path too long");
            return -1;
        }
        if (new_version && new_version[0]) {
            char kern_hash[65], initrd_hash[65], rootfs_hash[65] = "";
            if (sha256_file_hex(new_kern, kern_hash) != 0 ||
                sha256_file_hex(new_initrd, initrd_hash) != 0 ||
                (new_rootfs &&
                 sha256_file_hex(new_rootfs, rootfs_hash) != 0)) {
                snprintf(err, errcap,
                         "ESP sync: cannot hash new pair for %s "
                         "marker",
                         ESP_VERSION_FILE);
                log_line("UPDATE ESP SYNC FAIL %s", err);
                return -1;
            }
            /* ESP slice 2: rootfs_sha256 binds the slot rootfs
             * the boot-only initramfs unpacks, so the installer
             * can verify the rootfs it copies. Optional line:
             * a full-initramfs pair without a slot rootfs has
             * none. */
            char marker_text[512];
            if (new_rootfs)
                snprintf(marker_text, sizeof(marker_text),
                         "version=%s\n"
                         "vmlinuz_sha256=%s\n"
                         "initramfs_sha256=%s\n"
                         "rootfs_sha256=%s\n",
                         new_version, kern_hash, initrd_hash,
                         rootfs_hash);
            else
                snprintf(marker_text, sizeof(marker_text),
                         "version=%s\n"
                         "vmlinuz_sha256=%s\n"
                         "initramfs_sha256=%s\n",
                         new_version, kern_hash, initrd_hash);
            if (write_file_atomic(marker_path, marker_text) != 0) {
                snprintf(err, errcap,
                         "ESP sync: cannot write %s marker",
                         ESP_VERSION_FILE);
                log_line("UPDATE ESP SYNC FAIL %s", err);
                return -1;
            }
        } else if (unlink(marker_path) != 0 && errno != ENOENT) {
            snprintf(err, errcap,
                     "ESP sync: cannot clear stale %s marker",
                     ESP_VERSION_FILE);
            log_line("UPDATE ESP SYNC FAIL %s", err);
            return -1;
        }
    }
    if (sync_dir(esp_dir) != 0) {
        snprintf(err, errcap, "ESP sync failed syncing ESP dir");
        return -1;
    }
    /* grub.cfg: default boots the active slot from /vmlinuz; the
     * previous entry boots the good slot from /vmlinuz.prev, when
     * .prev exists on disk. M11: preserve the other OS entries
     * verbatim, and pin the data partition by PARTUUID when known. */
    char cfg_path[PATH_MAX];
    if (snprintf(cfg_path, sizeof(cfg_path), "%s/%s", esp_dir,
                 ESP_GRUB_CFG_REL) >= (int)sizeof(cfg_path)) {
        snprintf(err, errcap, "ESP sync: grub.cfg path too long");
        return -1;
    }
    char *other = extract_other_entries(cfg_path);
    char data_arg[128] = "";
    if (partuuid)
        snprintf(data_arg, sizeof(data_arg),
                 " sevyn.data=PARTUUID=%s", partuuid);
    /* The menu is built on the heap, sized to what it actually
     * holds: the preserved other-OS entries are unbounded input
     * (a hand-edited menu, several detected OSes), and the old
     * fixed 2048-byte buffer refused the whole update ("grub.cfg
     * too long") once they passed ~1.4 KiB — the update never
     * landed, for a menu the updater itself did not write. */
    size_t other_len = other ? strlen(other) : 0;
    int sevyn_len;
    if (prev_on_disk) {
        sevyn_len = snprintf(NULL, 0,
             "# SevynOS boot menu (GRUB, loaded by shim under Secure Boot).\n"
             "# Written by sevyn-updated (ESP sync): the default entry boots\n"
             "# the active slot from /vmlinuz; the previous entry boots the\n"
             "# good slot from the preserved /vmlinuz.prev.\n"
             "set timeout=3\n"
             "set default=0\n"
             "menuentry \"SevynOS\" {\n"
             "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=%c%s\n"
             "    initrd /initramfs.cpio.gz\n"
             "}\n"
             "menuentry \"SevynOS (previous)\" {\n"
             "    linux /vmlinuz.prev console=tty0 console=ttyS0 sevyn.slot=%c%s\n"
             "    initrd /initramfs.prev.cpio.gz\n"
             "}\n",
             active_slot, data_arg, good_slot, data_arg);
    } else {
        log_line("UPDATE ESP sync: WARNING — no .prev on disk; the "
                 "GRUB 'previous' entry is omitted for this update; "
                 "the slot restore remains the fallback");
        sevyn_len = snprintf(NULL, 0,
             "# SevynOS boot menu (GRUB, loaded by shim under Secure Boot).\n"
             "# Written by sevyn-updated (ESP sync): the default entry boots\n"
             "# the active slot from /vmlinuz. No 'previous' entry: the\n"
             "# previous kernel could not be preserved on this ESP\n"
             "# (see the update log); the slot restore is the fallback.\n"
             "set timeout=3\n"
             "set default=0\n"
             "menuentry \"SevynOS\" {\n"
             "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=%c%s\n"
             "    initrd /initramfs.cpio.gz\n"
             "}\n",
             active_slot, data_arg);
    }
    if (sevyn_len < 0) {
        free(other);
        snprintf(err, errcap, "ESP sync: cannot build grub.cfg");
        return -1;
    }
    char *cfg_text = malloc((size_t)sevyn_len + other_len + 1);
    if (!cfg_text) {
        free(other);
        snprintf(err, errcap, "ESP sync: out of memory for grub.cfg");
        return -1;
    }
    if (prev_on_disk) {
        snprintf(cfg_text, (size_t)sevyn_len + 1,
             "# SevynOS boot menu (GRUB, loaded by shim under Secure Boot).\n"
             "# Written by sevyn-updated (ESP sync): the default entry boots\n"
             "# the active slot from /vmlinuz; the previous entry boots the\n"
             "# good slot from the preserved /vmlinuz.prev.\n"
             "set timeout=3\n"
             "set default=0\n"
             "menuentry \"SevynOS\" {\n"
             "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=%c%s\n"
             "    initrd /initramfs.cpio.gz\n"
             "}\n"
             "menuentry \"SevynOS (previous)\" {\n"
             "    linux /vmlinuz.prev console=tty0 console=ttyS0 sevyn.slot=%c%s\n"
             "    initrd /initramfs.prev.cpio.gz\n"
             "}\n",
             active_slot, data_arg, good_slot, data_arg);
    } else {
        snprintf(cfg_text, (size_t)sevyn_len + 1,
             "# SevynOS boot menu (GRUB, loaded by shim under Secure Boot).\n"
             "# Written by sevyn-updated (ESP sync): the default entry boots\n"
             "# the active slot from /vmlinuz. No 'previous' entry: the\n"
             "# previous kernel could not be preserved on this ESP\n"
             "# (see the update log); the slot restore is the fallback.\n"
             "set timeout=3\n"
             "set default=0\n"
             "menuentry \"SevynOS\" {\n"
             "    linux /vmlinuz console=tty0 console=ttyS0 sevyn.slot=%c%s\n"
             "    initrd /initramfs.cpio.gz\n"
             "}\n",
             active_slot, data_arg);
    }
    if (other) {
        strcat(cfg_text, other);
        free(other);
    }
    char efi_dir[PATH_MAX];
    if (snprintf(efi_dir, sizeof(efi_dir), "%s/EFI/ubuntu", esp_dir) >=
        (int)sizeof(efi_dir)) {
        free(cfg_text);
        snprintf(err, errcap, "ESP sync: EFI dir path too long");
        return -1;
    }
    /* The EFI/ubuntu dir exists on every image (GRUB lives there);
     * create it if a test ESP is bare. */
    if (mkdir_p(efi_dir) != 0) {
        free(cfg_text);
        snprintf(err, errcap, "ESP sync: cannot create EFI dir");
        return -1;
    }
    if (write_file_atomic(cfg_path, cfg_text) != 0) {
        free(cfg_text);
        snprintf(err, errcap, "ESP sync: cannot write grub.cfg");
        return -1;
    }
    free(cfg_text);
    return 0;
}

/* The device carrying the data partition (from the mounts table),
 * realpath-resolved. Returns a malloc'd "/dev/..." or NULL. */
static char *data_device(void)
{
    const char *mounts_path =
        g_proc_mounts ? g_proc_mounts : "/proc/mounts";
    FILE *f = fopen(mounts_path, "r");
    if (!f)
        return NULL;
    char line[1024];
    char *device = NULL;
    size_t data_len = strlen(g_data_dir);
    while (fgets(line, sizeof(line), f)) {
        /* fields: device mountpoint fstype options ... */
        char *sp1 = strchr(line, ' ');
        if (!sp1)
            continue;
        char *sp2 = strchr(sp1 + 1, ' ');
        if (!sp2)
            continue;
        if ((size_t)(sp2 - (sp1 + 1)) != data_len)
            continue;
        if (strncmp(sp1 + 1, g_data_dir, data_len) != 0)
            continue;
        size_t dev_len = (size_t)(sp1 - line);
        device = malloc(dev_len + 1);
        if (!device)
            break;
        memcpy(device, line, dev_len);
        device[dev_len] = '\0';
        break;
    }
    fclose(f);
    if (!device)
        return NULL;
    /* Resolve /dev/disk/by-label/... symlinks. */
    char resolved[PATH_MAX];
    if (realpath(device, resolved) != NULL) {
        free(device);
        device = strdup(resolved);
        if (!device)
            return NULL;
    }
    return device;
}

/* M11: the SevynOS ESP by its filesystem label. Returns a malloc'd
 * device path or NULL when the label is absent. */
static char *esp_find_by_label(void)
{
    const char *label_path = "/dev/disk/by-label/SEVYNESP";
    struct stat st;
    if (stat(label_path, &st) != 0 || !S_ISBLK(st.st_mode))
        return NULL;
    char resolved[PATH_MAX];
    if (realpath(label_path, resolved) == NULL)
        return NULL;
    return strdup(resolved);
}

/* M11: the PARTUUID of the data partition the system booted from
 * (so the updater's grub.cfg can pin sevyn.data=PARTUUID=...).
 * Returns a malloc'd UUID or NULL when it cannot be resolved. */
static char *data_partuuid(void)
{
    char *device = data_device();
    if (!device)
        return NULL;
    const char *dir = getenv("SEVYN_UPDATE_BY_PARTUUID_DIR");
    if (!dir || !*dir)
        dir = "/dev/disk/by-partuuid";
    DIR *d = opendir(dir);
    if (!d) {
        free(device);
        return NULL;
    }
    char *uuid = NULL;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (e->d_name[0] == '.')
            continue;
        char link[PATH_MAX];
        if (snprintf(link, sizeof(link), "%s/%s", dir, e->d_name) >=
            (int)sizeof(link))
            continue;
        char resolved[PATH_MAX];
        if (realpath(link, resolved) == NULL)
            continue;
        if (strcmp(resolved, device) == 0) {
            uuid = strdup(e->d_name);
            break;
        }
    }
    closedir(d);
    free(device);
    return uuid;
}

/* The filesystem label of a device, via blkid (in the image at
 * /usr/sbin/blkid; the init uses it for the same job). Returns 1
 * when the label matches, 0 otherwise — including when blkid is
 * absent or fails. A missing answer is never a yes. */
static int esp_label_is(const char *dev, const char *label)
{
    if (strncmp(dev, "/dev/", 5) != 0)
        return 0;
    char cmd[PATH_MAX + 64];
    if (snprintf(cmd, sizeof(cmd), "blkid -s LABEL -o value %s "
                 "2>/dev/null", dev) >= (int)sizeof(cmd))
        return 0;
    FILE *f = popen(cmd, "r");
    if (!f)
        return 0;
    char got[128] = "";
    if (!fgets(got, sizeof(got), f)) {
        pclose(f);
        return 0;
    }
    pclose(f);
    got[strcspn(got, "\r\n")] = '\0';
    return strcmp(got, label) == 0;
}

/* Partition 1 of the disk carrying the data partition, trusted
 * only when its label is SEVYNESP. This is tried BEFORE the
 * by-label symlink: a plugged-in SevynOS USB stick carries the
 * identical SEVYNESP label, and /dev/disk/by-label resolves to
 * whichever device udev processed last — syncing the update to
 * the stick's ESP leaves the internal ESP booting the previous
 * slot forever (2026-12-13). The ESP that boots this system is
 * on the same disk as its /data. */
static char *esp_on_data_disk(void)
{
    char *device = data_device();
    if (!device)
        return NULL;
    /* Derive the parent disk + partition 1. Two layouts:
     *   sd-style: sda2 / vda2 -> parent sda / vda, ESP sda1 / vda1
     *     (the part before the trailing digits has no digits);
     *   p-style: nvme0n1p2 / mmcblk0p2 -> parent nvme0n1, ESP p1.
     * Anything else (whole disk, e.g. /dev/vda or /dev/nvme0n1) has
     * no ESP partition. */
    const char *base = strrchr(device, '/');
    base = base ? base + 1 : device;
    size_t blen = strlen(base);
    size_t i = blen;
    while (i > 0 && isdigit((unsigned char)base[i - 1]))
        i--;
    if (i == blen) { /* no trailing digits: whole disk */
        free(device);
        return NULL;
    }
    int pstyle = 0;
    size_t parent_len;
    if (i > 1 && base[i - 1] == 'p' &&
        isdigit((unsigned char)base[i - 2])) {
        pstyle = 1;
        parent_len = i - 1;
    } else {
        /* sd-style only when the disk name has no digits of its
         * own (nvme0n1 without its p2 is a whole disk, not a
         * partition). */
        int has_digit = 0;
        for (size_t j = 0; j < i; j++)
            if (isdigit((unsigned char)base[j]))
                has_digit = 1;
        if (has_digit) {
            free(device);
            return NULL;
        }
        parent_len = i;
    }
    char *esp = malloc(strlen(device) - blen + parent_len + 3);
    if (!esp) {
        free(device);
        return NULL;
    }
    size_t dev_prefix = (size_t)(base - device);
    memcpy(esp, device, dev_prefix);
    memcpy(esp + dev_prefix, base, parent_len);
    esp[dev_prefix + parent_len] = '\0';
    if (pstyle)
        strcat(esp, "p1");
    else
        strcat(esp, "1");
    struct stat st;
    if (stat(esp, &st) != 0 || !S_ISBLK(st.st_mode)) {
        free(esp);
        free(device);
        return NULL;
    }
    /* The partition-1 fallback predates dual-boot: on a disk with
     * another OS, partition 1 is that OS's ESP, not SevynOS's.
     * Writing there corrupts it (observed in the v2 harness: the
     * fallback restore copied vmlinuz.prev onto the Windows ESP,
     * then the 374 MB initramfs copy failed for space and the
     * restore aborted). Only trust partition 1 when its
     * filesystem label is SEVYNESP; otherwise refuse (no ESP)
     * rather than guess. */
    if (!esp_label_is(esp, "SEVYNESP")) {
        esp_log("UPDATE refusing to use %s as the ESP: its label "
                "is not SEVYNESP (dual-boot disk?)",
                esp);
        free(esp);
        free(device);
        return NULL;
    }
    free(device);
    return esp;
}

/* Classify the data device: 2 = a partition of a partitioned
 * disk (bare metal: an ESP must exist), 1 = a whole disk with no
 * partition table (the QEMU -kernel harness: no ESP exists and
 * the slot flip is the boot mechanism), 0 = cannot tell (no
 * mounts entry, an unresolved by-label path, a name shape we do
 * not recognise). Mirrors esp_on_data_disk's name parsing. */
static int data_device_kind(const char *device)
{
    if (!device || strncmp(device, "/dev/", 5) != 0)
        return 0;
    const char *base = strrchr(device, '/');
    base = base ? base + 1 : device;
    size_t blen = strlen(base);
    if (blen == 0 || isdigit((unsigned char)base[0]))
        return 0;
    for (size_t j = 0; j < blen; j++)
        if (!isalnum((unsigned char)base[j]))
            return 0; /* e.g. an unresolved SEVYN_DATA label */
    size_t i = blen;
    while (i > 0 && isdigit((unsigned char)base[i - 1]))
        i--;
    if (i == blen)
        return 1; /* no trailing digits: vda, sda */
    if (i > 1 && base[i - 1] == 'p' &&
        isdigit((unsigned char)base[i - 2]))
        return 2; /* nvme0n1p2, mmcblk0p2 */
    int has_digit = 0;
    for (size_t j = 0; j < i; j++)
        if (isdigit((unsigned char)base[j]))
            has_digit = 1;
    /* sda2/vda2 (digit-free parent) is a partition; nvme0n1 /
     * mmcblk0 (digits in the parent, no pN suffix) is a whole
     * disk. */
    return has_digit ? 1 : 2;
}

/* Find the ESP device: partition 1 of the data disk when it is
 * the SEVYNESP (the common layout, immune to duplicate labels),
 * else the SevynOS ESP by label (M11 dual-boot, ESP not on
 * partition 1). Returns a malloc'd "/dev/..." or NULL; *source_out
 * (when given) names how it was found, for the ESP log. */
static char *esp_find_device(const char **source_out, int wait_label)
{
    char *on_data = esp_on_data_disk();
    if (on_data) {
        if (source_out)
            *source_out = "data-disk partition 1";
        return on_data;
    }
    char *by_label = esp_find_by_label();
    if (by_label) {
        if (source_out)
            *source_out = "by-label SEVYNESP";
        return by_label;
    }
    if (!wait_label)
        return NULL;
    /* udev's trigger is async (the init says so twice): the
     * by-label symlink may not exist yet when the daemon starts
     * at boot and runs the fallback restore. Poll up to 5s for
     * it — the init already waited for the data disk's symlink
     * from the same trigger batch, so the ESP's event is
     * imminent, not minutes away. (Kept short deliberately: the
     * host test's apply wait loop is 10s.) */
    for (int i = 0; i < 50; i++) {
        (void)poll(NULL, 0, 100);
        by_label = esp_find_by_label();
        if (by_label) {
            if (source_out)
                *source_out = "by-label SEVYNESP (after wait)";
            return by_label;
        }
    }
    return NULL;
}

/* Resolve the ESP directory for a sync: the SEVYN_UPDATE_ESP_DIR
 * hook wins (no mount); otherwise discover the ESP device and mount
 * it at /esp. Returns 0 with *esp_out set and *mounted_out (1 =
 * caller must esp_release); 1 when there is legitimately no ESP
 * (whole-disk data device / host-test data dir: slot-only); -1 on
 * error with err filled — including a partitioned data disk with
 * no ESP found, which must FAIL the apply instead of reporting a
 * slot-only success GRUB can never boot (2026-12-14 GF65). */
static int esp_resolve(const char **esp_out, int *mounted_out,
                       char *err, size_t errcap)
{
    *mounted_out = 0;
    if (g_esp_dir && *g_esp_dir) {
        *esp_out = g_esp_dir;
        snprintf(g_esp_device, sizeof(g_esp_device), "%s", g_esp_dir);
        esp_log("UPDATE ESP chosen: %s (SEVYN_UPDATE_ESP_DIR hook)",
                g_esp_dir);
        return 0;
    }
    const char *source = "unknown";
    char *dev = esp_find_device(&source, 1);
    if (!dev) {
        char *data_dev = data_device();
        int kind = data_device_kind(data_dev);
        if (kind == 1) {
            snprintf(g_esp_device, sizeof(g_esp_device),
                     "none-whole-disk");
            esp_log("UPDATE no ESP found and none expected: data "
                    "device %s is a whole disk (QEMU -kernel path); "
                    "slot-only update",
                    data_dev ? data_dev : "?");
            free(data_dev);
            return 1;
        }
        if (kind == 0 && strcmp(g_data_dir, DEFAULT_DATA) != 0) {
            /* A custom data dir is the host-test rig: there is no
             * ESP concept and no GRUB to boot the slot. Production
             * always runs on /data and never takes this branch. */
            snprintf(g_esp_device, sizeof(g_esp_device),
                     "none-whole-disk");
            esp_log("UPDATE no ESP found; data dir %s is not %s "
                    "(host-test rig); slot-only update",
                    g_data_dir, DEFAULT_DATA);
            free(data_dev);
            return 1;
        }
        snprintf(g_esp_device, sizeof(g_esp_device), "none");
        if (kind == 2)
            snprintf(err, errcap,
                     "no ESP found: the data disk is partitioned "
                     "(%s) but no SEVYNESP boot partition could be "
                     "found, so this update could never boot — "
                     "refusing to install it (see "
                     "/data/update-esp.log)",
                     data_dev ? data_dev : "?");
        else
            snprintf(err, errcap,
                     "no ESP found and the data device could not "
                     "be identified, so this update could never "
                     "boot — refusing to install it (see "
                     "/data/update-esp.log)");
        esp_log("UPDATE ESP FAIL %s", err);
        free(data_dev);
        return -1;
    }
    snprintf(g_esp_device, sizeof(g_esp_device), "%s", dev);
    esp_log("UPDATE ESP chosen: %s (%s)", dev, source);
    if (mkdir_p(ESP_MOUNT_POINT) != 0) {
        snprintf(err, errcap, "cannot create %s", ESP_MOUNT_POINT);
        esp_log("UPDATE ESP FAIL %s", err);
        free(dev);
        return -1;
    }
    if (mount(dev, ESP_MOUNT_POINT, "vfat", 0, NULL) != 0) {
        snprintf(err, errcap, "cannot mount ESP %s: %s", dev,
                 strerror(errno));
        esp_log("UPDATE ESP FAIL %s", err);
        free(dev);
        return -1;
    }
    free(dev);
    *esp_out = ESP_MOUNT_POINT;
    *mounted_out = 1;
    return 0;
}

static void esp_release(int mounted)
{
    if (mounted)
        (void)umount(ESP_MOUNT_POINT);
}

/* ESP sync for an apply: the new slot's files become /vmlinuz, and
 * the running kernel is preserved as /vmlinuz.prev — re-created
 * from the good slot's copy after the new files land (see
 * esp_sync_files). Returns 0 when synced (or legitimately
 * slot-only: whole-disk/host-test, see esp_resolve), -1 on failure
 * with err filled. */
static int esp_sync_apply(const char *slot_dir, char idle, char good,
                          const char *new_version,
                          char *err, size_t errcap)
{
    err[0] = '\0';
    char new_kern[PATH_MAX], new_initrd[PATH_MAX];
    if (snprintf(new_kern, sizeof(new_kern), "%s/vmlinuz",
                 slot_dir) >= (int)sizeof(new_kern))
        return -1;
    if (snprintf(new_initrd, sizeof(new_initrd), "%s/initramfs.cpio.gz",
                 slot_dir) >= (int)sizeof(new_initrd))
        return -1;
    const char *esp = NULL;
    int mounted = 0;
    int rc = esp_resolve(&esp, &mounted, err, errcap);
    if (rc != 0)
        return rc == 1 ? 0 : -1;
    /* The good slot's files are the running kernel: .prev is
     * re-created from them after the new files land. */
    char good_kern[PATH_MAX], good_initrd[PATH_MAX];
    if (snprintf(good_kern, sizeof(good_kern), "%s/slots/%c/vmlinuz",
                 g_data_dir, good) >= (int)sizeof(good_kern)) {
        esp_release(mounted);
        return -1;
    }
    if (snprintf(good_initrd, sizeof(good_initrd),
                 "%s/slots/%c/initramfs.cpio.gz",
                 g_data_dir, good) >= (int)sizeof(good_initrd)) {
        esp_release(mounted);
        return -1;
    }
    /* ESP slice 2: the new slot's rootfs (when present) is bound
     * into the ESP version marker for the installer. */
    char new_rootfs[PATH_MAX];
    const char *rootfs_arg = NULL;
    if (snprintf(new_rootfs, sizeof(new_rootfs),
                 "%s/rootfs.cpio.zst", slot_dir) <
            (int)sizeof(new_rootfs) &&
        access(new_rootfs, F_OK) == 0)
        rootfs_arg = new_rootfs;
    char *partuuid = data_partuuid();
    int r = esp_sync_files(esp, new_kern, new_initrd, rootfs_arg,
                           good_kern, good_initrd, idle, good,
                           partuuid, new_version, err, errcap);
    free(partuuid);
    esp_release(mounted);
    if (r != 0 && err[0] == '\0')
        snprintf(err, errcap, "ESP sync failed");
    if (r == 0)
        esp_log("UPDATE ESP synced: slot %c boots from %s "
                "(previous slot %c preserved)",
                idle, g_esp_device, good);
    else
        esp_log("UPDATE ESP sync FAIL (slot %c, esp %s): %s", idle,
                g_esp_device, err);
    return r;
}

/* ESP restore for a twice-failed boot: the good slot's files become
 * both /vmlinuz and /vmlinuz.prev, grub.cfg points both entries at
 * the good slot. Returns 0 on success (or legitimately slot-only),
 * -1 on failure with err filled. */
static int esp_sync_restore(const char *slot_dir, char good,
                            char *err, size_t errcap)
{
    err[0] = '\0';
    char kern[PATH_MAX], initrd[PATH_MAX];
    if (snprintf(kern, sizeof(kern), "%s/vmlinuz",
                 slot_dir) >= (int)sizeof(kern))
        return -1;
    if (snprintf(initrd, sizeof(initrd), "%s/initramfs.cpio.gz",
                 slot_dir) >= (int)sizeof(initrd))
        return -1;
    const char *esp = NULL;
    int mounted = 0;
    int rc = esp_resolve(&esp, &mounted, err, errcap);
    if (rc != 0)
        return rc == 1 ? 0 : -1;
    char *partuuid = data_partuuid();
    /* Restore: the good slot's version is not recorded in
     * slot-state, so the marker is cleared, never guessed. */
    char rootfs_path[PATH_MAX];
    const char *rootfs_arg = NULL;
    if (snprintf(rootfs_path, sizeof(rootfs_path),
                 "%s/rootfs.cpio.zst", slot_dir) <
            (int)sizeof(rootfs_path) &&
        access(rootfs_path, F_OK) == 0)
        rootfs_arg = rootfs_path;
    int r = esp_sync_files(esp, kern, initrd, rootfs_arg, kern,
                           initrd, good, good, partuuid, NULL, err,
                           errcap);
    free(partuuid);
    esp_release(mounted);
    if (r != 0 && err[0] == '\0')
        snprintf(err, errcap, "ESP restore failed");
    if (r == 0)
        esp_log("UPDATE ESP restored: slot %c boots from %s", good,
                g_esp_device);
    else
        esp_log("UPDATE ESP restore FAIL (slot %c, esp %s): %s",
                good, g_esp_device, err);
    return r;
}

/* ESP space pre-check for APPLY, run synchronously before the
 * download fork: refuse up front (with the reason in the reply)
 * when the new boot set cannot fit the ESP peak, instead of
 * downloading ~665 MB and refusing silently at sync time
 * (2026-12-11 GF65). Mirrors esp_sync_files' peak math with the
 * feed's artifact sizes; .prev degrade is accounted for (only the
 * new-set peak must fit). Returns 0 when it fits or the update is
 * legitimately slot-only, -1 with err filled when it cannot fit —
 * or when a partitioned data disk has no ESP at all, refused here
 * before the download instead of after it. */
static int esp_precheck_apply(const struct feed *feed,
                              char *err, size_t errcap)
{
    struct feed_selection sel = feed_select(feed);
    const struct feed_artifact *kern = sel.kern;
    const struct feed_artifact *initrd = sel.initrd;
    if (!kern || !initrd)
        return 0;
    const char *esp = NULL;
    int mounted = 0;
    int rc = esp_resolve(&esp, &mounted, err, errcap);
    if (rc != 0)
        return rc == 1 ? 0 : -1;
    unsigned long long total = 0, avail = 0;
    int r = esp_usage(esp, &total, &avail, err, errcap);
    if (r != 0) {
        esp_release(mounted);
        return -1;
    }
    char path[PATH_MAX];
    unsigned long long old_initrd = 0, prev_total = 0, sz = 0;
    int exists = 0;
    if (snprintf(path, sizeof(path), "%s/initramfs.cpio.gz", esp) <
            (int)sizeof(path) &&
        file_size_or_missing(path, &old_initrd, &exists) != 0)
        old_initrd = 0;
    if (snprintf(path, sizeof(path), "%s/vmlinuz.prev", esp) <
            (int)sizeof(path) &&
        file_size_or_missing(path, &sz, &exists) == 0)
        prev_total += sz;
    if (snprintf(path, sizeof(path), "%s/initramfs.prev.cpio.gz",
                 esp) < (int)sizeof(path) &&
        file_size_or_missing(path, &sz, &exists) == 0)
        prev_total += sz;
    esp_release(mounted);
    unsigned long long used = total >= avail ? total - avail : 0;
    unsigned long long used_after_prev_delete =
        sat_sub(used, prev_total);
    unsigned long long peak =
        used_after_prev_delete + initrd->size_bytes;
    unsigned long long peak_kern =
        sat_sub(used_after_prev_delete, old_initrd) +
        initrd->size_bytes + kern->size_bytes;
    if (peak_kern > peak)
        peak = peak_kern;
    if (peak + ESP_SYNC_FREE_MARGIN_BYTES > total) {
        snprintf(err, errcap,
                 "ESP sync needs %llu MiB at peak (ESP is %llu MiB, "
                 "%llu MiB free) — refusing before downloading so "
                 "the running system keeps booting",
                 (peak + ESP_SYNC_FREE_MARGIN_BYTES) / (1024 * 1024),
                 total / (1024 * 1024), avail / (1024 * 1024));
        return -1;
    }
    return 0;
}

/* Data-disk free-space pre-check for APPLY, alongside the ESP one:
 * the peak is the remaining download bytes (install hardlinks the
 * verified downloads into the slot — same filesystem, no second
 * copy; the downloads are kept until the flip). Refuse
 * before downloading instead of dying mid-download with a bare
 * "write failed: No space left on device". Existing partials
 * count in the user's favor. Returns 0 when it fits (or free
 * space is unknowable), -1 with err filled when it cannot. */
static int data_precheck_apply(const struct feed *feed,
                               char *err, size_t errcap)
{
    struct feed_selection sel = feed_select(feed);
    const struct feed_artifact *kern = sel.kern;
    const struct feed_artifact *initrd = sel.initrd;
    const struct feed_artifact *rootfs = sel.rootfs;
    if (!kern || !initrd)
        return 0;
    unsigned long long free_bytes;
    if (g_data_free && *g_data_free) {
        free_bytes = strtoull(g_data_free, NULL, 10);
    } else {
        struct statvfs vfs;
        if (statvfs(g_data_dir, &vfs) != 0)
            return 0;
        free_bytes = (unsigned long long)vfs.f_bavail * vfs.f_frsize;
    }
    unsigned long long total = selection_bytes(&sel);
    unsigned long long have_k = partial_bytes(kern->sha256);
    unsigned long long have_i = partial_bytes(initrd->sha256);
    unsigned long long have_r =
        (rootfs && strcmp(rootfs->sha256, initrd->sha256) != 0)
            ? partial_bytes(rootfs->sha256)
            : 0; /* same bytes as initrd: already counted */
    if (have_k > kern->size_bytes)
        have_k = 0;
    if (have_i > initrd->size_bytes)
        have_i = 0;
    if (rootfs && have_r > rootfs->size_bytes)
        have_r = 0;
    unsigned long long need = total - have_k - have_i - have_r;
    /* Headroom for slot-state/config writes and filesystem slack. */
    need += 16ULL * 1024 * 1024;
    if (free_bytes < need) {
        snprintf(err, errcap,
                 "no space on the data disk: the update needs %llu "
                 "MiB free to download and only %llu MiB is free "
                 "— free up space and try again",
                 need / (1024 * 1024), free_bytes / (1024 * 1024));
        return -1;
    }
    return 0;
}

/* Persist the last apply failure reason to the data disk so it is
 * readable after the fact (`files cat /data/update-last-failure`)
 * — log_line alone goes to the init console and is unreachable
 * on-device (2026-12-11 GF65 silent ESP refusal). Best-effort. */
static void persist_apply_failure(const char *reason)
{
    if (!g_data_dir || !*g_data_dir)
        return;
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/update-last-failure",
                 g_data_dir) >= (int)sizeof(path))
        return;
    char text[1200];
    snprintf(text, sizeof(text), "%s\n", reason);
    (void)write_file_atomic(path, text);
}

/* The apply child: fetch + verify the feed, download + verify both
 * artifacts, write them to the idle slot, sync the ESP, flip the
 * state (restartPending set), and exit 0 — the parent's reaper
 * broadcasts EVENT APPLIED + EVENT RESTART PENDING and the reboot
 * waits for the user's RESTART (APPLY --restart reboots at once).
 * On any failure it logs UPDATE APPLY FAIL, reports the reason to
 * the parent, and exits 1 without flipping the state — the running
 * system is untouched. Never returns. */
static void apply_child(int listen_fd, int ctl_fd, int progress_w,
                        int ack_r)
{
    /* CANCEL kills this child with SIGTERM: restore the default
     * disposition (the parent's handler only sets g_stop, which
     * the child never checks — the cancel would be ignored). */
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);
    /* Drop the parent's fds (the child installs or exits). */
    if (listen_fd >= 0)
        close(listen_fd);
    if (ctl_fd >= 0)
        close(ctl_fd);
    g_child_progress_fd = progress_w;
    g_child_ack_fd = ack_r;
    char err[1024];
    child_report(PHASE_CHECKING, 0);
    struct feed feed;
    if (fetch_feed(&feed, err, sizeof(err)) != 0)
        child_fail(err);
    if (strcmp(feed.version, g_version) == 0) {
        snprintf(err, sizeof(err), "already on %s", feed.version);
        child_fail(err);
    }
    struct slot_state st;
    if (read_slot_state(&st) != 0)
        child_fail("cannot read slot state");
    /* Install into the slot that is NOT the good fallback — not
     * merely "not active". When the user booted GRUB "previous"
     * (booted == good) while a failed/pending update sits in
     * active, opposite-of-active is the running good slot:
     * installing there destroys the fallback and makes .prev a
     * copy of the new kernel. Opposite-of-good overwrites the
     * failed/pending slot and preserves the way back. In the
     * normal case (active == good) the two are the same slot. */
    char idle = (st.good == 'A') ? 'B' : 'A';
    char slot_dir[PATH_MAX];
    snprintf(slot_dir, sizeof(slot_dir), "%s/slots/%c", g_data_dir, idle);
    if (mkdir_p(slot_dir) != 0)
        child_fail("cannot create slot dir");
    /* ESP slice 2 selection: boot+rootfs when the feed carries
     * boot kinds (the transition artifact is never downloaded),
     * else the full initramfs with rootfs pre-staged. */
    struct feed_selection sel = feed_select(&feed);
    const struct feed_artifact *kern = sel.kern;
    const struct feed_artifact *initrd = sel.initrd;
    const struct feed_artifact *rootfs = sel.rootfs;
    log_line("UPDATE apply selection: %s (initrd kind=%s, "
             "rootfs=%s)",
             sel.boot_only ? "boot-only" : "full/transition",
             initrd->kind, rootfs ? "yes" : "no");
    g_child_total = selection_bytes(&sel);
    /* Downloads live on the data disk keyed by sha256 so an
     * interrupted apply resumes instead of restarting ~467 MiB. */
    char dl_dir[PATH_MAX];
    snprintf(dl_dir, sizeof(dl_dir), "%s/update-downloads", g_data_dir);
    if (mkdir_p(dl_dir) != 0)
        child_fail("cannot create update-downloads dir");
    prune_stale_downloads(kern->sha256, initrd->sha256,
                          rootfs ? rootfs->sha256 : NULL);
    char dl_kern[PATH_MAX], dl_initrd[PATH_MAX], dl_rootfs[PATH_MAX];
    if (download_path(kern->sha256, dl_kern, sizeof(dl_kern)) != 0 ||
        download_path(initrd->sha256, dl_initrd, sizeof(dl_initrd)) != 0 ||
        (rootfs &&
         download_path(rootfs->sha256, dl_rootfs,
                       sizeof(dl_rootfs)) != 0))
        child_fail("download path too long");
    if (download_verified(kern, dl_kern, err, sizeof(err), 0) != 0)
        child_fail(err);
    if (download_verified(initrd, dl_initrd, err, sizeof(err),
                          kern->size_bytes) != 0)
        child_fail(err); /* partials kept for resume */
    if (rootfs &&
        download_verified(rootfs, dl_rootfs, err, sizeof(err),
                          kern->size_bytes + initrd->size_bytes) != 0)
        child_fail(err);
    /* Point of no return: ack-gated (see child_report). Past here
     * CANCEL is refused; the install + ESP sync + flip finish. */
    child_report(PHASE_INSTALLING, g_child_total);
    if (g_child_ack_fd >= 0) {
        char ack = 0;
        ssize_t r = read(g_child_ack_fd, &ack, 1);
        (void)r; /* EOF (parent gone): proceed — the flip is safe */
    }
    if (install_into_slot(slot_dir, "vmlinuz", dl_kern) != 0 ||
        install_into_slot(slot_dir, "initramfs.cpio.gz", dl_initrd) != 0 ||
        (rootfs &&
         install_into_slot(slot_dir, "rootfs.cpio.zst",
                           dl_rootfs) != 0)) {
        snprintf(err, sizeof(err), "cannot write slot %c", idle);
        child_fail(err); /* verified downloads kept for the retry */
    }
    if (!rootfs) {
        /* No rootfs in this feed: a stale rootfs from the slot's
         * previous occupant must not pair with the new full
         * initramfs (the boot init would unpack a mismatched
         * system if this slot is ever booted boot-only). The
         * idle slot is not the fallback, so removing it here —
         * past the ack gate, before the flip — is safe. */
        char stale[PATH_MAX];
        if (snprintf(stale, sizeof(stale), "%s/rootfs.cpio.zst",
                     slot_dir) < (int)sizeof(stale))
            (void)unlink(stale);
    }
    /* M9: sync the ESP before flipping the state — on bare metal
     * GRUB boots from the ESP, so without this the new slot would
     * never boot. A sync failure aborts the apply WITHOUT flipping
     * the state; the running system keeps booting the old kernel. */
    child_report(PHASE_ESP_SYNC, g_child_total);
    if (esp_sync_apply(slot_dir, idle, st.good, feed.version, err,
                       sizeof(err)) != 0)
        child_fail(err);
    /* Flip the state: the idle slot becomes active; the good slot is
     * untouched until the new slot proves itself healthy. The reboot
     * is deferred (restartPending) until the user asks. */
    st.active = idle;
    st.attempts = 0;
    st.restart_pending = 1;
    snprintf(st.version, sizeof(st.version), "%s", feed.version);
    if (write_slot_state(&st) != 0)
        child_fail("cannot write slot state");
    /* Flip landed: the downloads have done their job. */
    unlink(dl_kern);
    unlink(dl_initrd);
    if (rootfs)
        unlink(dl_rootfs);
    sync();
    {
        char path[PATH_MAX];
        if (snprintf(path, sizeof(path), "%s/update-last-failure",
                     g_data_dir) < (int)sizeof(path))
            (void)unlink(path);
    }
    log_line("UPDATE APPLIED %s slot=%c", feed.version, idle);
    /* Exit 0 instead of rebooting: the parent's reaper broadcasts
     * EVENT APPLIED + EVENT RESTART PENDING and flushes them to
     * subscribers. If this child rebooted itself, the reboot would
     * kill the daemon before the reaper ever runs, so the CLI would
     * never see EVENT APPLIED — the on-device silence. The harness
     * reboot stub exits 0, so the old shape passed the tests while
     * the device stayed silent. */
    _exit(0);
}

/* --- clients (socket) --- */

struct client {
    int fd;
    int subscribed;
    char in[LINE_CAP];
    size_t in_len;
    char *out;
    size_t out_len, out_off;
    int dead;
};

static struct client g_clients[MAX_CLIENTS];
static size_t g_nclients = 0;

static void client_close(struct client *c)
{
    if (c->fd >= 0)
        close(c->fd);
    c->fd = -1;
    free(c->out);
    c->out = NULL;
    c->out_len = c->out_off = 0;
    c->dead = 1;
}

static void compact_clients(void)
{
    size_t w = 0;
    for (size_t r = 0; r < g_nclients; r++) {
        if (!g_clients[r].dead) {
            if (w != r)
                g_clients[w] = g_clients[r];
            w++;
        }
    }
    g_nclients = w;
}

static int client_send(struct client *c, const char *data, size_t len)
{
    if (c->dead)
        return -1;
    char *nb = (char *)realloc(c->out, c->out_len + len);
    if (!nb) {
        c->dead = 1;
        return -1;
    }
    c->out = nb;
    memcpy(c->out + c->out_len, data, len);
    c->out_len += len;
    return 0;
}

static int client_send_str(struct client *c, const char *s)
{
    return client_send(c, s, strlen(s));
}

static void broadcast_event(const char *fmt, ...)
{
    char buf[LINE_CAP];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n < 0)
        return;
    if ((size_t)n >= sizeof(buf))
        n = (int)sizeof(buf) - 1;
    for (size_t i = 0; i < g_nclients; i++) {
        if (g_clients[i].subscribed)
            client_send(&g_clients[i], buf, (size_t)n);
    }
}

static void flush_clients(void)
{
    for (size_t i = 0; i < g_nclients; i++) {
        struct client *c = &g_clients[i];
        if (c->dead)
            continue;
        if (c->out_off < c->out_len) {
            ssize_t w = write(c->fd, c->out + c->out_off,
                              c->out_len - c->out_off);
            if (w > 0) {
                c->out_off += (size_t)w;
                if (c->out_off == c->out_len) {
                    free(c->out);
                    c->out = NULL;
                    c->out_len = c->out_off = 0;
                }
            } else if (w < 0 && errno != EAGAIN && errno != EINTR) {
                client_close(c);
            }
        }
    }
}

/* --- verbs --- */

typedef void (*reply_fn)(void *ctx, const char *line);

static int g_listen_fd = -1;
static int g_ctl_fd = -1;

static int progress_percent(void)
{
    if (g_bytes_total == 0)
        return 0;
    unsigned long long pct = g_bytes_done * 100 / g_bytes_total;
    return pct > 100 ? 100 : (int)pct;
}

static long long g_last_progress_bcast_ms = 0;

static void broadcast_progress(void)
{
    g_last_progress_bcast_ms = now_ms();
    broadcast_event(
        "EVENT APPLY PROGRESS %s phase=%s bytes_done=%llu "
        "bytes_total=%llu percent=%d speed_bps=%lld "
        "last_movement=%lld\n",
        g_available, phase_name(g_phase), g_bytes_done, g_bytes_total,
        progress_percent(), (long long)g_speed_bps, g_last_movement);
    g_apply_progress_s = 0;
}

/* One "P <phase> <done> <total>" / "F <reason>" line from the
 * apply child. Updates the progress globals, the speed EMA and
 * last-movement stamp, acks the installing transition, and
 * broadcasts progress (phase changes at once, byte movement ~1x/s). */
static unsigned long long g_speed_prev_done = 0;
static long long g_speed_prev_ms = 0;

static void handle_progress_line(char *line)
{
    if (line[0] == 'F' && line[1] == ' ') {
        set_failure(line + 2);
        return;
    }
    char phname[32];
    unsigned long long done = 0, total = 0;
    if (sscanf(line, "P %31s %llu %llu", phname, &done, &total) != 3)
        return;
    enum update_phase ph;
    if (phase_from_name(phname, &ph) != 0)
        return;
    long long ms = now_ms();
    if (done < g_bytes_done) {
        /* Progress went backwards (server ignored Range and the
         * file restarted): reset the speed baseline so the EMA
         * does not report nonsense until bytes pass the old mark. */
        g_speed_bps = 0;
        g_speed_prev_done = done;
        g_speed_prev_ms = ms;
    }
    if (done > g_bytes_done) {
        g_last_movement = now_epoch();
        if (g_speed_prev_ms > 0 && ms > g_speed_prev_ms &&
            done > g_speed_prev_done) {
            double inst = (double)(done - g_speed_prev_done) * 1000.0 /
                          (double)(ms - g_speed_prev_ms);
            g_speed_bps = g_speed_bps > 0
                              ? 0.7 * g_speed_bps + 0.3 * inst
                              : inst;
        }
        g_speed_prev_done = done;
        g_speed_prev_ms = ms;
    }
    g_bytes_done = done;
    if (total > 0)
        g_bytes_total = total;
    int changed = ph != g_phase;
    set_phase(ph);
    if (ph == PHASE_INSTALLING && g_ack_pipe >= 0) {
        /* Go-ahead: from here CANCEL is refused (phase installing). */
        ssize_t w = write(g_ack_pipe, "G", 1);
        (void)w;
        close(g_ack_pipe);
        g_ack_pipe = -1;
    }
    if (changed || ms - g_last_progress_bcast_ms >= 1000) {
        g_last_progress_bcast_ms = ms;
        broadcast_progress();
    }
}

/* Drain whatever the apply child has reported (non-blocking).
 * Called every main-loop tick and before STATUS/CANCEL so those
 * verbs answer with fresh phase/bytes — in particular CANCEL sees
 * a just-reported installing transition and refuses. */
static char g_progress_buf[4096];
static size_t g_progress_buf_len = 0;

static void drain_progress_pipe(void)
{
    if (g_progress_pipe < 0)
        return;
    for (;;) {
        ssize_t n = read(g_progress_pipe,
                         g_progress_buf + g_progress_buf_len,
                         sizeof(g_progress_buf) - g_progress_buf_len);
        if (n > 0) {
            g_progress_buf_len += (size_t)n;
            size_t start = 0;
            for (size_t i = 0; i < g_progress_buf_len; i++) {
                if (g_progress_buf[i] == '\n') {
                    g_progress_buf[i] = '\0';
                    handle_progress_line(g_progress_buf + start);
                    start = i + 1;
                }
            }
            if (start > 0) {
                memmove(g_progress_buf, g_progress_buf + start,
                        g_progress_buf_len - start);
                g_progress_buf_len -= start;
            }
            if (g_progress_buf_len == sizeof(g_progress_buf))
                g_progress_buf_len = 0; /* overlong: drop, resync */
            continue;
        }
        if (n == 0) { /* child closed its end */
            close(g_progress_pipe);
            g_progress_pipe = -1;
            g_progress_buf_len = 0;
        }
        break; /* EAGAIN: drained */
    }
}

/* Fork the rebooter child. Flush first: the reboot kills the
 * daemon, so EVENT lines must already be in subscribers' socket
 * buffers. -f: no init dance, the kernel reboots now; QEMU
 * -no-reboot turns this into a clean exit the harness treats as an
 * expected reboot. The reboot runs in a forked child so the daemon
 * itself survives in the harness (the reboot stub exits 0 without
 * rebooting); on the device the reboot takes the machine down,
 * daemon included. */
static void reboot_now(void)
{
    flush_clients();
    log_line("UPDATE APPLY REBOOTING");
    pid_t rpid = fork();
    if (rpid == 0) {
        if (g_listen_fd >= 0)
            close(g_listen_fd);
        if (g_ctl_fd >= 0)
            close(g_ctl_fd);
        execlp("reboot", "reboot", "-f", (char *)NULL);
        log_line("UPDATE APPLY FAIL cannot reboot: %s",
                 strerror(errno));
        _exit(1);
    } else if (rpid < 0) {
        log_line("UPDATE APPLY FAIL cannot fork reboot: %s",
                 strerror(errno));
    }
}

/* Record a completed check (manual, periodic, or APPLY's pre-fetch):
 * available version, last-checked stamp, failure cleared, statusd
 * keys, EVENT for subscribers, next background check pushed out. */
/* Persist the changelog (version line, then one item per line) so
 * it survives apply + reboot; load it back at startup. */
static void persist_changes(void)
{
    if (!g_data_dir || !*g_data_dir || !g_feed_changes[0])
        return;
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/update-changes.txt",
                 g_data_dir) >= (int)sizeof(path))
        return;
    char text[3400];
    size_t n = (size_t)snprintf(text, sizeof(text), "%s\n",
                                g_feed_changes_version);
    for (const char *p = g_feed_changes; *p && n + 2 < sizeof(text); p++)
        text[n++] = (*p == '\x1f') ? '\n' : *p;
    text[n++] = '\n';
    text[n] = '\0';
    (void)write_file_atomic(path, text);
}

static void load_changes(void)
{
    if (!g_data_dir || !*g_data_dir)
        return;
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/update-changes.txt",
                 g_data_dir) >= (int)sizeof(path))
        return;
    char *text = read_file(path);
    if (!text)
        return;
    char *nl = strchr(text, '\n');
    if (nl && nl > text) {
        *nl = '\0';
        snprintf(g_feed_changes_version,
                 sizeof(g_feed_changes_version), "%s", text);
        size_t used = 0;
        for (char *p = nl + 1; *p && used + 1 < sizeof(g_feed_changes);
             p++) {
            if (*p == '\r')
                continue;
            g_feed_changes[used++] = (*p == '\n') ? '\x1f' : *p;
        }
        while (used && g_feed_changes[used - 1] == '\x1f')
            used--;
        g_feed_changes[used] = '\0';
        if (!g_feed_changes[0])
            g_feed_changes_version[0] = '\0';
    }
    free(text);
}

static void note_check_result(const struct feed *feed)
{
    g_last_checked = now_epoch();
    g_failure[0] = '\0';
    /* Feed display metadata for STATUS (size/date/notes). The
     * background-check path rebuilds a feed from its pipe line, so
     * this is the one place all three check paths record it. */
    g_feed_download_bytes = 0;
    for (size_t i = 0; i < feed->nartifacts; i++)
        g_feed_download_bytes += feed->artifacts[i].size_bytes;
    /* (The pipe-rebuilt background feed carries the total as
     * artifacts[0].size_bytes, so the sum above covers it.) */
    snprintf(g_feed_published_at, sizeof(g_feed_published_at), "%s",
             feed->published_at);
    snprintf(g_feed_notes, sizeof(g_feed_notes), "%s", feed->notes);
    if (feed->changes[0]) {
        snprintf(g_feed_changes, sizeof(g_feed_changes), "%s",
                 feed->changes);
        snprintf(g_feed_changes_version,
                 sizeof(g_feed_changes_version), "%s", feed->version);
        persist_changes();
    }
    if (!g_applying) {
        g_bytes_done = 0;
        g_bytes_total = 0;
        g_speed_bps = 0;
    }
    if (strcmp(feed->version, g_version) == 0)
        snprintf(g_available, sizeof(g_available), "none");
    else
        snprintf(g_available, sizeof(g_available), "%s", feed->version);
    if (g_check_interval_s > 0)
        g_next_check_at = now_epoch() + g_check_interval_s;
    publish_update_keys();
}

/* Background check child result: "OK <version>" / "ERR <reason>".
 * The child only fetched+verified the signed manifest (never
 * downloads artifacts); the parent records the outcome exactly
 * like a manual CHECK. */
static char g_check_result[8192];
static size_t g_check_result_len = 0;

static void drain_check_pipe(void)
{
    if (g_check_pipe < 0)
        return;
    for (;;) {
        ssize_t n = read(g_check_pipe, g_check_result + g_check_result_len,
                         sizeof(g_check_result) - 1 - g_check_result_len);
        if (n > 0) {
            g_check_result_len += (size_t)n;
            if (g_check_result_len >= sizeof(g_check_result) - 1)
                break;
            continue;
        }
        if (n == 0) {
            close(g_check_pipe);
            g_check_pipe = -1;
        }
        break;
    }
}

/* Fork the background manifest check. Runs in a child so a slow or
 * dead network never blocks STATUS/CANCEL for the fetch timeout;
 * the result arrives over a pipe and the reaper records it. */
static void start_periodic_check(void)
{
    int pipefd[2];
    if (pipe(pipefd) != 0)
        return;
    pid_t pid = fork();
    if (pid < 0) {
        close(pipefd[0]);
        close(pipefd[1]);
        return;
    }
    if (pid == 0) {
        signal(SIGTERM, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        close(pipefd[0]);
        if (g_listen_fd >= 0)
            close(g_listen_fd);
        if (g_ctl_fd >= 0)
            close(g_ctl_fd);
        for (size_t i = 0; i < g_nclients; i++)
            if (g_clients[i].fd >= 0)
                close(g_clients[i].fd);
        struct feed feed;
        char err[512];
        char line[8192];
        int n;
        if (fetch_feed(&feed, err, sizeof(err)) == 0) {
            unsigned long long total = 0;
            for (size_t i = 0; i < feed.nartifacts; i++)
                total += feed.artifacts[i].size_bytes;
            /* OK <version> <bytes> <published_at|-> <notes> RS <changes> */
            n = snprintf(line, sizeof(line), "OK %s %llu %s %s\x1e%s\n",
                         feed.version, total,
                         feed.published_at[0] ? feed.published_at : "-",
                         feed.notes, feed.changes);
        } else
            n = snprintf(line, sizeof(line), "ERR %.500s\n", err);
        if (n > 0) {
            ssize_t w = write(pipefd[1], line, (size_t)n);
            (void)w;
        }
        _exit(0);
    }
    close(pipefd[1]);
    fcntl(pipefd[0], F_SETFL, O_NONBLOCK);
    g_check_pid = pid;
    g_check_pipe = pipefd[0];
    g_check_result_len = 0;
    g_check_result[0] = '\0';
}

static void status_line(char *out, size_t outcap)
{
    drain_progress_pipe();
    /* New fields ride after the historic ones (old parsers keep
     * working); failure= is last because its value may contain
     * spaces. */
    /* Feed metadata rides only once a check has seen a signed
     * feed; notes (spaces allowed) sits just before failure=. */
    char meta[4096] = "";
    if (g_feed_download_bytes > 0 || g_feed_published_at[0] ||
        g_feed_notes[0] || g_feed_changes[0]) {
        char *m = meta;
        size_t left = sizeof(meta);
        int w;
        if (g_feed_download_bytes > 0 &&
            (w = snprintf(m, left, "download_bytes=%llu ",
                          g_feed_download_bytes)) > 0 &&
            (size_t)w < left) {
            m += w;
            left -= (size_t)w;
        }
        if (g_feed_published_at[0] &&
            (w = snprintf(m, left, "published_at=%s ",
                          g_feed_published_at)) > 0 &&
            (size_t)w < left) {
            m += w;
            left -= (size_t)w;
        }
        if (g_feed_changes[0] &&
            (w = snprintf(m, left, "changes_version=%s changes=%s ",
                          g_feed_changes_version, g_feed_changes)) > 0 &&
            (size_t)w < left) {
            m += w;
            left -= (size_t)w;
        }
        if (g_feed_notes[0])
            snprintf(m, left, "notes=%s ", g_feed_notes);
    }
    /* Restart-pending reason for Settings: awaiting-restart is the
     * normal deferred reboot; booted-old-slot means a restart
     * already happened and the machine came back on the old slot —
     * the pending slot never booted (ESP not synced / wrong ESP),
     * which is exactly the stuck state that used to look identical
     * to "just restart" (2026-12-14 GF65). */
    struct slot_state st;
    int have_st = data_disk_present() && read_slot_state(&st) == 0;
    const char *restart_reason = "none";
    if (g_restart_pending)
        restart_reason =
            (g_pending_booted_old && have_st && g_boot_slot &&
             g_boot_slot != st.active)
                ? "booted-old-slot"
                : "awaiting-restart";
    char tail[6144];
    snprintf(tail, sizeof(tail),
             "phase=%s bytes_done=%llu bytes_total=%llu percent=%d "
             "speed_bps=%lld last_movement=%lld last_checked=%lld "
             "restart_pending=%s booted=%c esp_device=%s "
             "restart_reason=%s %sfailure=%s",
             phase_name(g_phase), g_bytes_done, g_bytes_total,
             progress_percent(), (long long)g_speed_bps,
             g_last_movement, g_last_checked,
             g_restart_pending ? "yes" : "no",
             g_boot_slot ? g_boot_slot : '?', g_esp_device,
             restart_reason, meta,
             g_failure[0] ? g_failure : "none");
    if (!data_disk_present()) {
        snprintf(out, outcap,
                 "version=%s channel=%s active=? good=? attempts=? "
                 "applying=%s available=%s no-data-disk %s",
                 g_version, g_channel, g_applying ? "yes" : "no",
                 g_available[0] ? g_available : "unknown", tail);
        return;
    }
    if (!have_st) {
        snprintf(out, outcap,
                 "version=%s channel=%s active=? good=? attempts=? "
                 "applying=%s available=%s no-state %s",
                 g_version, g_channel, g_applying ? "yes" : "no",
                 g_available[0] ? g_available : "unknown", tail);
        return;
    }
    snprintf(out, outcap,
             "version=%s channel=%s active=%c good=%c attempts=%d "
             "applying=%s available=%s url=%s %s",
             g_version, g_channel, st.active, st.good, st.attempts,
             g_applying ? "yes" : "no",
             g_available[0] ? g_available : "unknown",
             g_url[0] ? g_url : "(default)", tail);
}

/* Re-sync the ESP from the restart-pending slot (REPAIR, and the
 * gate in front of RESTART's reboot). Idempotent: identical ESP
 * files are hash-skipped, so the common case costs reads, not a
 * ~650 MiB rewrite. Returns 0 when the ESP now boots the pending
 * slot (or the update is legitimately slot-only), -1 with err
 * filled. This is the recovery path for a pending update whose
 * original ESP sync was missed — rebooting without it just boots
 * the old kernel again (2026-12-14 GF65). */
static int repair_pending_esp(char *err, size_t errcap)
{
    struct slot_state st;
    if (read_slot_state(&st) != 0) {
        snprintf(err, errcap, "cannot read slot state");
        return -1;
    }
    char slot_dir[PATH_MAX];
    if (snprintf(slot_dir, sizeof(slot_dir), "%s/slots/%c",
                 g_data_dir, st.active) >= (int)sizeof(slot_dir)) {
        snprintf(err, errcap, "slot path too long");
        return -1;
    }
    esp_log("UPDATE ESP repair: re-syncing pending slot %c "
            "(version %s, good slot %c, attempts %d)",
            st.active, st.version, st.good, st.attempts);
    return esp_sync_apply(slot_dir, st.active, st.good, st.version,
                          err, errcap);
}

static void run_verb(const char *verb_line, reply_fn reply, void *ctx,
                     int from_ctl)
{
    char line[LINE_CAP];
    snprintf(line, sizeof(line), "%s", verb_line);
    char *sp = strchr(line, ' ');
    char *arg = NULL;
    if (sp) {
        *sp = '\0';
        arg = sp + 1;
        while (*arg == ' ')
            arg++;
        if (!*arg)
            arg = NULL;
    }
    char out[LINE_CAP];

    if (strcmp(line, "PING") == 0) {
        if (from_ctl)
            log_line("UPDATE PONG");
        else if (reply)
            reply(ctx, "OK pong\n");
        return;
    }
    if (strcmp(line, "SUBSCRIBE") == 0) {
        if (!from_ctl && reply) {
            struct client *c = (struct client *)ctx;
            c->subscribed = 1;
            reply(ctx, "OK subscribed\n");
        }
        return;
    }
    if (strcmp(line, "STATUS") == 0) {
        char st[8192]; /* URL + changes + failure ride in the line */
        status_line(st, sizeof(st));
        if (from_ctl)
            log_line("UPDATE STATUS %s", st);
        else if (reply) {
            /* The reply buffer is LINE_CAP (2048); the status line
             * alone can fill it. Build the reply in its own buffer
             * so a long URL is never truncated mid-value. */
            char full[16384];
            snprintf(full, sizeof(full), "OK %s\n", st);
            reply(ctx, full);
        }
        return;
    }
    if (strcmp(line, "CHECK") == 0) {
        struct feed feed;
        char err[1024];
        if (g_applying) {
            /* A synchronous check here would block STATUS/CANCEL
             * for the fetch and clobber the apply's available/
             * phase; the apply already knows its version. */
            if (from_ctl)
                log_line("UPDATE CHECK FAIL already-running");
            else if (reply)
                reply(ctx, "ERR already-running\n");
            return;
        }
        if (!g_restart_pending)
            set_phase(PHASE_CHECKING);
        if (fetch_feed(&feed, err, sizeof(err)) != 0) {
            /* Keep the last known available/metadata: one dropped
             * check must not erase a known update from the pane. */
            set_failure(err);
            if (!g_applying && !g_restart_pending)
                set_phase(PHASE_IDLE);
            publish_update_keys();
            if (from_ctl)
                log_line("UPDATE CHECK FAIL %s", err);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR %s\n", err);
                reply(ctx, out);
            }
            return;
        }
        note_check_result(&feed);
        if (!g_applying && !g_restart_pending)
            set_phase(PHASE_IDLE);
        publish_update_keys();
        if (strcmp(feed.version, g_version) == 0) {
            broadcast_event("EVENT CHECK NONE %s\n", feed.version);
            if (from_ctl)
                log_line("UPDATE CHECK NONE %s", feed.version);
            else if (reply) {
                snprintf(out, sizeof(out), "OK none %s\n", feed.version);
                reply(ctx, out);
            }
        } else {
            broadcast_event("EVENT CHECK AVAILABLE %s\n", feed.version);
            if (from_ctl)
                log_line("UPDATE CHECK AVAILABLE %s", feed.version);
            else if (reply) {
                snprintf(out, sizeof(out), "OK available %s\n",
                         feed.version);
                reply(ctx, out);
            }
        }
        return;
    }
    if (strcmp(line, "APPLY") == 0) {
        int want_restart = 0;
        if (arg) {
            if (strcmp(arg, "--restart") == 0 ||
                strcmp(arg, "restart") == 0)
                want_restart = 1;
            else {
                if (from_ctl)
                    log_line("UPDATE APPLY FAIL usage");
                else if (reply)
                    reply(ctx, "ERR usage: APPLY [--restart]\n");
                return;
            }
        }
        if (g_applying) {
            if (from_ctl)
                log_line("UPDATE APPLY FAIL already-running");
            else if (reply)
                reply(ctx, "ERR already-running\n");
            return;
        }
        /* Live (Try / Install): /data is tmpfs, there is no slot
         * layout to update and the session must write nothing to
         * any disk — refuse before the data-disk check (tmpfs
         * /data would pass it) and before any feed fetch. CHECK
         * stays allowed: knowing an update exists is harmless. */
        if (g_live) {
            if (from_ctl)
                log_line("UPDATE APPLY FAIL live-mode");
            else if (reply)
                reply(ctx, "ERR live-mode: updates apply to an "
                           "installed or Portable system, not a "
                           "live Try / Install session\n");
            return;
        }
        /* Restart-pending is NOT a refusal by itself: the pending
         * slot may be the bad nightly the user escaped via GRUB
         * "previous", and a newer nightly must be able to
         * supersede it without booting it first. The install
         * target is opposite-of-good (see apply_child), so
         * superseding overwrites the pending slot, never the
         * fallback. The same-version case is refused after the
         * feed fetch below, once the offered version is known. */
        if (!data_disk_present()) {
            if (from_ctl)
                log_line("UPDATE APPLY FAIL no-data-disk");
            else if (reply)
                reply(ctx, "ERR no-data-disk\n");
            return;
        }
        /* Fetch + verify synchronously first, so a bad feed or an
         * up-to-date system is refused with a clear error before
         * anything is forked. The child re-fetches and re-verifies. */
        struct feed feed;
        char err[1024];
        set_phase(PHASE_CHECKING);
        if (fetch_feed(&feed, err, sizeof(err)) != 0) {
            set_failure(err);
            set_phase(PHASE_FAILED);
            if (from_ctl)
                log_line("UPDATE APPLY FAIL %s", err);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR %s\n", err);
                reply(ctx, out);
            }
            return;
        }
        note_check_result(&feed);
        if (g_restart_pending) {
            struct slot_state st;
            if (read_slot_state(&st) == 0) {
                if (strcmp(feed.version, st.version) == 0) {
                    /* Already installed and waiting: reboot,
                     * don't reinstall the same nightly over
                     * itself. */
                    set_phase(PHASE_RESTART_PENDING);
                    if (from_ctl)
                        log_line("UPDATE APPLY FAIL "
                                 "restart-pending %s",
                                 feed.version);
                    else if (reply)
                        reply(ctx, "ERR restart-pending\n");
                    return;
                }
                log_line("UPDATE APPLY supersedes "
                         "restart-pending %s with %s",
                         st.version, feed.version);
            }
        }
        if (strcmp(feed.version, g_version) == 0) {
            set_phase(g_restart_pending ? PHASE_RESTART_PENDING
                                        : PHASE_IDLE);
            if (from_ctl)
                log_line("UPDATE APPLY FAIL already on %s",
                         feed.version);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR already on %s\n",
                         feed.version);
                reply(ctx, out);
            }
            return;
        }
        if (esp_precheck_apply(&feed, err, sizeof(err)) != 0 ||
            data_precheck_apply(&feed, err, sizeof(err)) != 0) {
            persist_apply_failure(err);
            set_failure(err);
            set_phase(PHASE_FAILED);
            if (from_ctl)
                log_line("UPDATE APPLY FAIL %s", err);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR %s\n", err);
                reply(ctx, out);
            }
            return;
        }
        int progress_pipe[2], ack_pipe[2];
        if (pipe(progress_pipe) != 0 || pipe(ack_pipe) != 0) {
            set_failure("cannot create progress pipe");
            set_phase(PHASE_FAILED);
            if (from_ctl)
                log_line("UPDATE APPLY FAIL pipe: %s", strerror(errno));
            else if (reply)
                reply(ctx, "ERR pipe failed\n");
            return;
        }
        pid_t pid = fork();
        if (pid < 0) {
            close(progress_pipe[0]);
            close(progress_pipe[1]);
            close(ack_pipe[0]);
            close(ack_pipe[1]);
            set_failure("cannot fork apply child");
            set_phase(PHASE_FAILED);
            if (from_ctl)
                log_line("UPDATE APPLY FAIL fork: %s",
                         strerror(errno));
            else if (reply)
                reply(ctx, "ERR fork failed\n");
            return;
        }
        if (pid == 0) {
            close(progress_pipe[0]);
            close(ack_pipe[1]);
            for (size_t i = 0; i < g_nclients; i++)
                if (g_clients[i].fd >= 0)
                    close(g_clients[i].fd);
            apply_child(g_listen_fd, g_ctl_fd, progress_pipe[1],
                        ack_pipe[0]);
        }
        close(progress_pipe[1]);
        close(ack_pipe[0]);
        fcntl(progress_pipe[0], F_SETFL, O_NONBLOCK);
        g_progress_pipe = progress_pipe[0];
        g_progress_buf_len = 0;
        g_ack_pipe = ack_pipe[1];
        g_applying = 1;
        g_apply_pid = pid;
        g_apply_progress_s = 0;
        g_apply_restart = want_restart;
        g_cancel_pending = 0;
        g_failure[0] = '\0';
        g_bytes_done = 0;
        g_speed_bps = 0;
        g_speed_prev_done = 0;
        g_speed_prev_ms = 0;
        g_last_movement = 0;
        struct feed_selection sel = feed_select(&feed);
        g_bytes_total = selection_bytes(&sel);
        snprintf(g_available, sizeof(g_available), "%s", feed.version);
        publish_update_keys();
        broadcast_event("EVENT APPLY STARTED %s\n", feed.version);
        broadcast_progress();
        if (from_ctl)
            log_line("UPDATE APPLY STARTED %s", feed.version);
        else if (reply) {
            snprintf(out, sizeof(out), "OK applying %s\n", feed.version);
            reply(ctx, out);
        }
        return;
    }
    if (strcmp(line, "CANCEL") == 0) {
        drain_progress_pipe(); /* fresh phase before deciding */
        if (!g_applying) {
            if (from_ctl)
                log_line("UPDATE CANCEL FAIL not-applying");
            else if (reply)
                reply(ctx, "ERR not-applying\n");
            return;
        }
        if (g_phase == PHASE_INSTALLING || g_phase == PHASE_ESP_SYNC ||
            g_restart_pending) {
            /* Past the point of no return: the slot install / ESP
             * sync / flip must finish. */
            if (from_ctl)
                log_line("UPDATE CANCEL FAIL too-late");
            else if (reply)
                reply(ctx, "ERR too-late: already installing\n");
            return;
        }
        g_cancel_pending = 1;
        if (g_apply_pid > 0)
            kill(g_apply_pid, SIGTERM);
        if (from_ctl)
            log_line("UPDATE CANCEL OK %s", g_available);
        else if (reply)
            reply(ctx, "OK cancelling\n");
        return;
    }
    if (strcmp(line, "RESTART") == 0) {
        if (g_applying) {
            /* Superseding a restart-pending slot: rebooting now
             * would kill the download and boot the pending slot
             * the user is trying to replace. */
            if (from_ctl)
                log_line("UPDATE RESTART FAIL already-running");
            else if (reply)
                reply(ctx, "ERR already-running\n");
            return;
        }
        if (!g_restart_pending) {
            if (from_ctl)
                log_line("UPDATE RESTART FAIL no-restart-pending");
            else if (reply)
                reply(ctx, "ERR no-restart-pending\n");
            return;
        }
        /* Re-sync the ESP from the pending slot before rebooting,
         * and refuse the reboot when that fails: Restart Now must
         * never silently boot the old kernel again while claiming
         * the update is installed. The failure is persisted +
         * surfaced in STATUS/Settings; the user stays on the
         * working slot and can retry, supersede with a newer
         * nightly, or pick GRUB "previous" by hand. */
        {
            char err[1024];
            if (repair_pending_esp(err, sizeof(err)) != 0) {
                persist_apply_failure(err);
                set_failure(err);
                set_phase(PHASE_RESTART_PENDING);
                if (from_ctl)
                    log_line("UPDATE RESTART FAIL %s", err);
                else if (reply) {
                    snprintf(out, sizeof(out), "ERR %s\n", err);
                    reply(ctx, out);
                }
                return;
            }
            g_failure[0] = '\0';
        }
        if (from_ctl)
            log_line("UPDATE RESTART %s", g_available);
        else if (reply) {
            snprintf(out, sizeof(out), "OK restarting %s\n",
                     g_available);
            reply(ctx, out);
        }
        reboot_now();
        return;
    }
    if (strcmp(line, "REPAIR") == 0) {
        if (g_applying) {
            if (from_ctl)
                log_line("UPDATE REPAIR FAIL already-running");
            else if (reply)
                reply(ctx, "ERR already-running\n");
            return;
        }
        if (!g_restart_pending) {
            if (from_ctl)
                log_line("UPDATE REPAIR FAIL no-restart-pending");
            else if (reply)
                reply(ctx, "ERR no-restart-pending\n");
            return;
        }
        char err[1024];
        if (repair_pending_esp(err, sizeof(err)) != 0) {
            persist_apply_failure(err);
            set_failure(err);
            set_phase(PHASE_RESTART_PENDING);
            if (from_ctl)
                log_line("UPDATE REPAIR FAIL %s", err);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR %s\n", err);
                reply(ctx, out);
            }
            return;
        }
        g_failure[0] = '\0';
        broadcast_event("EVENT ESP REPAIRED %s\n", g_available);
        if (from_ctl)
            log_line("UPDATE ESP REPAIRED %s esp=%s", g_available,
                     g_esp_device);
        else if (reply) {
            snprintf(out, sizeof(out), "OK repaired %s esp=%s\n",
                     g_available, g_esp_device);
            reply(ctx, out);
        }
        return;
    }
    if (strcmp(line, "CHANNEL") == 0) {
        if (g_applying) {
            if (from_ctl)
                log_line("UPDATE CHANNEL FAIL already-running");
            else if (reply)
                reply(ctx, "ERR already-running\n");
            return;
        }
        if (!arg || (strcmp(arg, "nightly") != 0 &&
                     strcmp(arg, "stable") != 0)) {
            if (from_ctl)
                log_line("UPDATE CHANNEL FAIL usage");
            else if (reply)
                reply(ctx, "ERR usage: CHANNEL <nightly|stable>\n");
            return;
        }
        if (!data_disk_present()) {
            if (from_ctl)
                log_line("UPDATE CHANNEL FAIL no-data-disk");
            else if (reply)
                reply(ctx, "ERR no-data-disk\n");
            return;
        }
        snprintf(g_channel, sizeof(g_channel), "%s", arg);
        if (save_config() != 0) {
            if (from_ctl)
                log_line("UPDATE CHANNEL FAIL cannot save config");
            else if (reply)
                reply(ctx, "ERR cannot save config\n");
            return;
        }
        snprintf(g_available, sizeof(g_available), "%s", "");
        g_feed_download_bytes = 0;
        g_feed_published_at[0] = '\0';
        g_feed_notes[0] = '\0';
        g_feed_changes[0] = '\0';
        g_feed_changes_version[0] = '\0';
        publish_update_keys();
        if (from_ctl)
            log_line("UPDATE CHANNEL OK %s", arg);
        else if (reply) {
            snprintf(out, sizeof(out), "OK channel %s\n", arg);
            reply(ctx, out);
        }
        return;
    }
    if (strcmp(line, "URL") == 0) {
        if (g_applying) {
            if (from_ctl)
                log_line("UPDATE URL FAIL already-running");
            else if (reply)
                reply(ctx, "ERR already-running\n");
            return;
        }
        /* Set the feed URL (persisted with the channel). The URL
         * only chooses where the signed feed comes from: CHECK and
         * APPLY still verify the feed signature against the trusted
         * keys, so pointing at a local/dev feed cannot install
         * unsigned code. http/https only, no whitespace — the verb
         * line is space-split, and a URL with a space in it is
         * never a real feed URL. Sticky across channel changes;
         * STATUS shows the current URL so a dev override is never
         * silent. */
        if (!arg || strlen(arg) >= sizeof(g_url) ||
            (strncmp(arg, "http://", 7) != 0 &&
             strncmp(arg, "https://", 8) != 0) ||
            strchr(arg, ' ') != NULL || strchr(arg, '\t') != NULL ||
            strchr(arg, '\r') != NULL || strchr(arg, '\n') != NULL) {
            if (from_ctl)
                log_line("UPDATE URL FAIL usage");
            else if (reply)
                reply(ctx, "ERR usage: URL <http://...|https://...>\n");
            return;
        }
        if (!data_disk_present()) {
            if (from_ctl)
                log_line("UPDATE URL FAIL no-data-disk");
            else if (reply)
                reply(ctx, "ERR no-data-disk\n");
            return;
        }
        snprintf(g_url, sizeof(g_url), "%s", arg);
        if (save_config() != 0) {
            if (from_ctl)
                log_line("UPDATE URL FAIL cannot save config");
            else if (reply)
                reply(ctx, "ERR cannot save config\n");
            return;
        }
        snprintf(g_available, sizeof(g_available), "%s", "");
        g_feed_download_bytes = 0;
        g_feed_published_at[0] = '\0';
        g_feed_notes[0] = '\0';
        g_feed_changes[0] = '\0';
        g_feed_changes_version[0] = '\0';
        publish_update_keys();
        if (from_ctl)
            log_line("UPDATE URL OK %s", arg);
        else if (reply) {
            snprintf(out, sizeof(out), "OK url %s\n", arg);
            reply(ctx, out);
        }
        return;
    }
    if (from_ctl)
        log_line("UPDATE unknown verb: %s", line);
    else if (reply)
        reply(ctx, "ERR unknown verb\n");
}

static void socket_reply(void *ctx, const char *line)
{
    struct client *c = (struct client *)ctx;
    client_send_str(c, line);
}

static void handle_client_line(struct client *c, const char *line)
{
    run_verb(line, socket_reply, c, 0);
}

/* --- slot lifecycle: attempts on boot, good on READY --- */

/* M9 fallback restore: when the booted slot has failed twice and is
 * not the good slot, restore the ESP from the good slot, flip active
 * back to good, and reboot. Runs once at startup, before the socket
 * is up. A restore failure logs loudly and leaves the system up
 * (rebooting would only retry the failed slot). Never returns on a
 * successful restore (reboot replaces the process). */
static void maybe_restore_esp(void)
{
    if (!data_disk_present() || !g_boot_slot)
        return;
    struct slot_state st;
    if (read_slot_state(&st) != 0)
        return;
    if (st.attempts < 2 || g_boot_slot != st.active ||
        g_boot_slot == st.good)
        return;
    log_line("UPDATE slot %c failed twice; restoring ESP from good "
             "slot %c",
             g_boot_slot, st.good);
    char slot_dir[PATH_MAX];
    snprintf(slot_dir, sizeof(slot_dir), "%s/slots/%c", g_data_dir,
             st.good);
    char err[512];
    if (esp_sync_restore(slot_dir, st.good, err, sizeof(err)) != 0) {
        esp_log("UPDATE ESP restore FAILED: %s; staying up", err);
        return;
    }
    st.active = st.good;
    st.attempts = 0;
    st.restart_pending = 0;
    if (write_slot_state(&st) != 0) {
        log_line("UPDATE ESP restore cannot write slot state; "
                 "staying up");
        return;
    }
    sync();
    log_line("UPDATE ESP restored from slot %c; rebooting", st.good);
    execlp("reboot", "reboot", "-f", (char *)NULL);
    log_line("UPDATE ESP restore cannot reboot: %s", strerror(errno));
}

/* Deferred-reboot state at daemon start. restartPending persisted
 * in the slot state means an update is installed into the active
 * slot but the user has not restarted yet: if we are still running
 * the old slot, restore phase=restart-pending (the prompt/badge
 * survive a daemon restart); if we booted INTO the new slot, the
 * pending restart happened — clear the flag and boot normally. */
static void detect_restart_pending(void)
{
    if (!data_disk_present())
        return;
    struct slot_state st;
    if (read_slot_state(&st) != 0 || !st.restart_pending)
        return;
    int booted_new = (g_boot_slot && g_boot_slot == st.active) ||
                     (!g_boot_slot &&
                      strcmp(st.version, g_version) == 0);
    if (booted_new) {
        st.restart_pending = 0;
        if (write_slot_state(&st) != 0)
            log_line("UPDATE cannot clear restartPending");
        return;
    }
    g_restart_pending = 1;
    g_phase = PHASE_RESTART_PENDING;
    snprintf(g_available, sizeof(g_available), "%s", st.version);
    log_line("UPDATE RESTART PENDING %s slot=%c", st.version,
             st.active);
    if (g_boot_slot && g_boot_slot != st.active) {
        g_pending_booted_old = 1;
        /* A restart already happened and the old slot booted
         * again: the pending slot never ran (attempts stays 0).
         * Probe the ESP (discovery only, no mount, no label wait —
         * REPAIR/RESTART do the full resolve) so STATUS/Settings
         * can name the boot partition, and leave the diagnosis in
         * the readable ESP log. */
        if (g_esp_dir && *g_esp_dir) {
            snprintf(g_esp_device, sizeof(g_esp_device), "%s",
                     g_esp_dir);
            esp_log("UPDATE restart-pending %s but booted old "
                    "slot %c (active %c, good %c, attempts %d): "
                    "the pending slot never booted; ESP is %s "
                    "(hook); REPAIR/RESTART will re-sync it",
                    st.version, g_boot_slot, st.active, st.good,
                    st.attempts, g_esp_dir);
        } else {
            const char *source = "unknown";
            char *dev = esp_find_device(&source, 0);
            if (dev) {
                snprintf(g_esp_device, sizeof(g_esp_device), "%s",
                         dev);
                esp_log("UPDATE restart-pending %s but booted "
                        "old slot %c (active %c, good %c, attempts "
                        "%d): the pending slot never booted; ESP "
                        "probe found %s (%s); REPAIR/RESTART will "
                        "re-sync it",
                        st.version, g_boot_slot, st.active, st.good,
                        st.attempts, dev, source);
                free(dev);
            } else {
                snprintf(g_esp_device, sizeof(g_esp_device),
                         "none");
                esp_log("UPDATE restart-pending %s but booted "
                        "old slot %c (active %c, good %c, attempts "
                        "%d): the pending slot never booted and no "
                        "ESP was found at daemon start; REPAIR/"
                        "RESTART will retry discovery and fail "
                        "loudly if it is still missing",
                        st.version, g_boot_slot, st.active, st.good,
                        st.attempts);
            }
        }
    }
}

/* Surface the last apply failure after a reboot/daemon restart:
 * persist_apply_failure wrote it to the data disk, but STATUS used
 * to start clean, so Settings showed "up to date" over a failure
 * the user never saw. A successful check/apply clears it; the
 * background check self-heals the phase within its first run when
 * the feed is reachable. Restart-pending wins (its success path
 * already unlinked the file). */
static void load_last_failure(void)
{
    if (!data_disk_present() || g_restart_pending)
        return;
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/update-last-failure",
                 g_data_dir) >= (int)sizeof(path))
        return;
    char *text = read_file(path);
    if (!text)
        return;
    /* First line, trimmed. */
    char *nl = strchr(text, '\n');
    if (nl)
        *nl = '\0';
    if (text[0]) {
        set_failure(text);
        g_phase = PHASE_FAILED;
        log_line("UPDATE last failure restored: %s", g_failure);
    }
    free(text);
}

static void note_boot_attempt(void)
{
    if (!data_disk_present() || !g_boot_slot)
        return;
    /* Restart-pending on the OLD slot is not a trial boot of the
     * new slot: counting it could reach attempts=2 and trigger a
     * false ESP restore of an update that never got to boot. */
    if (g_restart_pending)
        return;
    struct slot_state st;
    if (read_slot_state(&st) != 0) {
        st.active = g_boot_slot;
        st.good = g_boot_slot;
        st.attempts = 0;
        st.restart_pending = 0;
        snprintf(st.version, sizeof(st.version), "%s", g_version);
        if (write_slot_state(&st) != 0)
            log_line("UPDATE cannot record boot attempt");
        return;
    }
    /* Only a trial boot counts: booted the active slot and it is
     * not yet the good slot. A good-slot boot, or a manual GRUB
     * "previous" boot while a trial is pending, is not a failed
     * trial — counting those inflated attempts until the restore
     * fired and every reboot landed back on the previous slot. */
    if (g_boot_slot != st.active || g_boot_slot == st.good)
        return;
    st.attempts++;
    if (write_slot_state(&st) != 0) {
        log_line("UPDATE cannot record boot attempt");
        return;
    }
    log_line("UPDATE boot slot=%c attempts=%d", g_boot_slot,
             st.attempts);
}

static void check_health(void)
{
    if (g_marked_good || !data_disk_present() || !g_boot_slot)
        return;
    /* While restart-pending the running (old) slot reaching READY
     * must not mark itself active/good — that would undo the flip
     * the apply just made. */
    if (g_restart_pending)
        return;
    char *text = read_file(g_health_file);
    if (!text)
        return;
    int ready = strstr(text, DEFAULT_HEALTH_MARKER) != NULL;
    free(text);
    if (!ready)
        return;
    struct slot_state st;
    if (read_slot_state(&st) != 0) {
        st.active = g_boot_slot;
        st.good = g_boot_slot;
        st.attempts = 0;
    }
    /* The booted slot proved itself healthy: it becomes both the
     * good slot AND the active slot. The active flip matters on a
     * fallback boot (booted=good, active=failed): without it the next
     * boot would retry the failed slot and the system would
     * ping-pong between the broken and the working slot. */
    st.active = g_boot_slot;
    st.good = g_boot_slot;
    st.attempts = 0;
    st.restart_pending = 0;
    snprintf(st.version, sizeof(st.version), "%s", g_version);
    if (write_slot_state(&st) != 0) {
        log_line("UPDATE cannot mark slot good");
        return;
    }
    g_marked_good = 1;
    log_line("UPDATE SLOT GOOD %c", g_boot_slot);
    broadcast_event("EVENT SLOT GOOD %c\n", g_boot_slot);
}

/* --- main loop --- */

int main(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    g_sock_path = getenv("SEVYN_UPDATE_SOCK");
    if (!g_sock_path || !*g_sock_path)
        g_sock_path = DEFAULT_SOCK;
    g_ctl_path = getenv("SEVYN_UPDATE_CTL");
    if (!g_ctl_path || !*g_ctl_path)
        g_ctl_path = DEFAULT_CTL;
    g_data_dir = getenv("SEVYN_UPDATE_DATA");
    if (!g_data_dir || !*g_data_dir)
        g_data_dir = DEFAULT_DATA;
    g_trusted_keys_path = getenv("SEVYN_UPDATE_TRUSTED_KEYS");
    if (!g_trusted_keys_path || !*g_trusted_keys_path)
        g_trusted_keys_path = DEFAULT_TRUSTED_KEYS;
    g_version_file = getenv("SEVYN_UPDATE_VERSION_FILE");
    if (!g_version_file || !*g_version_file)
        g_version_file = DEFAULT_VERSION_FILE;
    g_tmp_dir = getenv("SEVYN_UPDATE_TMP");
    if (!g_tmp_dir || !*g_tmp_dir)
        g_tmp_dir = DEFAULT_TMP;
    g_health_file = getenv("SEVYN_UPDATE_HEALTH_FILE");
    if (!g_health_file || !*g_health_file)
        g_health_file = DEFAULT_HEALTH_FILE;
    g_ca_bundle = getenv("SEVYN_UPDATE_CA_BUNDLE");
    if (!g_ca_bundle || !*g_ca_bundle)
        g_ca_bundle = DEFAULT_CA_BUNDLE;
    g_status_sock_path = getenv("SEVYN_STATUS_SOCK");
    if (!g_status_sock_path || !*g_status_sock_path)
        g_status_sock_path = "/run/sevyn-status.sock";
    g_esp_dir = getenv("SEVYN_UPDATE_ESP_DIR");
    g_esp_size = getenv("SEVYN_UPDATE_ESP_SIZE_BYTES");
    g_proc_mounts = getenv("SEVYN_UPDATE_PROC_MOUNTS");
    g_data_free = getenv("SEVYN_UPDATE_DATA_FREE_BYTES");
    {
        const char *ps = getenv("SEVYN_UPDATE_PROGRESS_SECS");
        if (ps && *ps) {
            long v = strtol(ps, NULL, 10);
            if (v >= 1 && v <= 3600)
                g_progress_secs = (int)v;
        }
        const char *ci = getenv("SEVYN_UPDATE_CHECK_INTERVAL_SECS");
        if (ci && *ci) {
            long v = strtol(ci, NULL, 10);
            if (v >= 0 && v <= 7 * 24 * 3600)
                g_check_interval_s = (int)v;
        }
        const char *cs = getenv("SEVYN_UPDATE_CHECK_INITIAL_SECS");
        if (cs && *cs) {
            long v = strtol(cs, NULL, 10);
            if (v >= 0 && v <= 3600)
                g_check_initial_s = (int)v;
        }
    }

    g_console_fd = open("/dev/console", O_WRONLY | O_NONBLOCK);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);

    load_version();
    load_config();
    parse_cmdline(); /* cmdline URL wins over the config file */
    if (!g_url[0])
        snprintf(g_url, sizeof(g_url), "%s", DEFAULT_FEED_URL);

    if (!data_disk_present())
        log_line("UPDATE no data disk at %s (degraded: STATUS only)",
                 g_data_dir);
    detect_restart_pending();
    load_last_failure();
    load_changes();
    /* Restore verdict BEFORE counting this boot: attempts is the
     * number of earlier trial boots that never reached READY.
     * Counting first made the second boot restore at daemon
     * start, before health had any chance to mark it good. */
    maybe_restore_esp();
    note_boot_attempt();
    if (g_check_interval_s > 0)
        g_next_check_at = now_epoch() + g_check_initial_s;

    /* Listen socket. */
    unlink(g_sock_path);
    int listen_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (listen_fd < 0) {
        log_line("UPDATE socket failed: %s", strerror(errno));
        return 1;
    }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(g_sock_path) >= sizeof(addr.sun_path)) {
        log_line("UPDATE socket path too long");
        return 1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", g_sock_path);
    if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        log_line("UPDATE bind failed: %s", strerror(errno));
        return 1;
    }
    if (listen(listen_fd, 8) != 0) {
        log_line("UPDATE listen failed: %s", strerror(errno));
        return 1;
    }
    fcntl(listen_fd, F_SETFL, O_NONBLOCK);
    g_listen_fd = listen_fd;

    /* Control serial (read-only). Missing on the host test rig until
     * the harness creates it — retry for a while, then run without
     * it (the socket still serves the shell). */
    int ctl_fd = -1;
    for (int i = 0; i < 50 && ctl_fd < 0 && !g_stop; i++) {
        ctl_fd = open(g_ctl_path, O_RDONLY | O_NONBLOCK);
        if (ctl_fd < 0)
            usleep(100 * 1000);
    }
    if (ctl_fd < 0)
        log_line("UPDATE no control serial %s: %s (socket only)",
                 g_ctl_path, strerror(errno));
    g_ctl_fd = ctl_fd;

    log_line("UPDATE ready version=%s channel=%s sock=%s ctl=%s",
             g_version, g_channel, g_sock_path,
             ctl_fd >= 0 ? g_ctl_path : "(none)");
    publish_update_keys();

    char ctl_buf[LINE_CAP];
    size_t ctl_len = 0;
    int health_tick = 0;

    while (!g_stop) {
        struct pollfd pfds[2 + MAX_CLIENTS];
        int nfds = 0;
        pfds[nfds].fd = listen_fd;
        pfds[nfds].events = POLLIN;
        nfds++;
        if (ctl_fd >= 0) {
            pfds[nfds].fd = ctl_fd;
            pfds[nfds].events = POLLIN;
            nfds++;
        }
        for (size_t i = 0; i < g_nclients; i++) {
            pfds[nfds].fd = g_clients[i].fd;
            pfds[nfds].events = POLLIN;
            if (g_clients[i].out_off < g_clients[i].out_len)
                pfds[nfds].events |= POLLOUT;
            nfds++;
        }
        int r = poll(pfds, (nfds_t)nfds, 100);
        if (r < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        /* See appd: only service the clients that were polled;
         * clients accepted this iteration are read next time. */
        size_t nclients_polled = g_nclients;
        int idx = 0;
        /* Listener. */
        if (pfds[idx].revents & POLLIN) {
            for (;;) {
                int cfd = accept(listen_fd, NULL, NULL);
                if (cfd < 0)
                    break;
                if (g_nclients >= MAX_CLIENTS) {
                    close(cfd);
                    continue;
                }
                fcntl(cfd, F_SETFL, O_NONBLOCK);
                struct client *c = &g_clients[g_nclients++];
                memset(c, 0, sizeof(*c));
                c->fd = cfd;
            }
        }
        idx++;
        /* Control serial. */
        if (ctl_fd >= 0 && idx < nfds && (pfds[idx].revents & POLLIN)) {
            char tmp[1024];
            ssize_t nread = read(ctl_fd, tmp, sizeof(tmp));
            if (nread > 0) {
                for (ssize_t i = 0; i < nread; i++) {
                    char ch = tmp[i];
                    if (ch == '\n' || ch == '\r') {
                        if (ctl_len > 0) {
                            ctl_buf[ctl_len] = '\0';
                            run_verb(ctl_buf, NULL, NULL, 1);
                            ctl_len = 0;
                        }
                    } else if (ctl_len + 1 < sizeof(ctl_buf)) {
                        ctl_buf[ctl_len++] = ch;
                    }
                }
            }
        }
        if (ctl_fd >= 0)
            idx++;
        /* Clients. */
        for (size_t i = 0; i < nclients_polled; i++) {
            struct client *c = &g_clients[i];
            if (c->dead)
                continue;
            short revents = pfds[idx + (int)i].revents;
            if (revents & (POLLERR | POLLHUP | POLLNVAL)) {
                client_close(c);
                continue;
            }
            if (revents & POLLIN) {
                char tmp[1024];
                ssize_t nread = read(c->fd, tmp, sizeof(tmp));
                if (nread <= 0) {
                    if (nread < 0 && errno == EAGAIN)
                        continue;
                    client_close(c);
                    continue;
                }
                for (ssize_t j = 0; j < nread; j++) {
                    char ch = tmp[j];
                    if (ch == '\n' || ch == '\r') {
                        if (c->in_len > 0) {
                            c->in[c->in_len] = '\0';
                            handle_client_line(c, c->in);
                            c->in_len = 0;
                        }
                    } else if (c->in_len + 1 < sizeof(c->in)) {
                        c->in[c->in_len++] = ch;
                    }
                }
            }
        }
        flush_clients();
        compact_clients();
        drain_progress_pipe();
        drain_check_pipe();
        /* Reap the apply child (fetches are synchronous, so the
         * reaper can never steal one's status). */
        if (g_apply_pid > 0) {
            int status = 0;
            pid_t done = waitpid(g_apply_pid, &status, WNOHANG);
            if (done == g_apply_pid) {
                pid_t child_pid = g_apply_pid;
                g_apply_pid = -1;
                g_applying = 0;
                g_apply_progress_s = 0;
                drain_progress_pipe(); /* final P/F lines */
                if (g_progress_pipe >= 0) {
                    close(g_progress_pipe);
                    g_progress_pipe = -1;
                }
                if (g_ack_pipe >= 0) {
                    close(g_ack_pipe);
                    g_ack_pipe = -1;
                }
                if (WIFEXITED(status) && WEXITSTATUS(status) == 0) {
                    struct slot_state st;
                    char ver[128];
                    char slot = '?';
                    snprintf(ver, sizeof(ver), "%s", g_available);
                    if (read_slot_state(&st) == 0) {
                        snprintf(ver, sizeof(ver), "%s", st.version);
                        slot = st.active;
                    }
                    snprintf(g_available, sizeof(g_available), "%s",
                             ver);
                    g_bytes_done = g_bytes_total;
                    g_speed_bps = 0;
                    g_restart_pending = 1;
                    g_pending_booted_old = 0;
                    set_phase(PHASE_RESTART_PENDING);
                    publish_update_keys();
                    broadcast_event("EVENT APPLIED %s %c\n", ver, slot);
                    broadcast_event("EVENT RESTART PENDING %s\n", ver);
                    log_line("UPDATE RESTART PENDING %s slot=%c", ver,
                             slot);
                    flush_clients();
                    /* Deferred reboot: only APPLY --restart reboots
                     * here; otherwise the user picks Restart Now /
                     * Later and RESTART does it. Any later reboot
                     * boots the new slot anyway (state + ESP already
                     * flipped), so deferring is safe. */
                    if (g_apply_restart)
                        reboot_now();
                } else {
                    /* The child's downloads stay in
                     * /data/update-downloads as resume partials
                     * (cancel and failure alike); only its
                     * manifest temp is cleaned. */
                    char tmp_path[PATH_MAX];
                    snprintf(tmp_path, sizeof(tmp_path),
                             "%s/manifest.%ld.json", g_tmp_dir,
                             (long)child_pid);
                    unlink(tmp_path);
                    g_speed_bps = 0;
                    if (g_cancel_pending) {
                        g_cancel_pending = 0;
                        g_failure[0] = '\0';
                        g_bytes_done = 0;
                        set_phase(PHASE_IDLE);
                        publish_update_keys();
                        broadcast_event("EVENT APPLY CANCELLED %s\n",
                                        g_available);
                        log_line("UPDATE APPLY CANCELLED %s",
                                 g_available);
                    } else {
                        if (!g_failure[0])
                            set_failure(
                                "apply child exited unexpectedly");
                        set_phase(PHASE_FAILED);
                        publish_update_keys();
                        broadcast_event("EVENT APPLY FAILED %s\n",
                                        g_failure);
                    }
                }
                g_apply_restart = 0;
                g_cancel_pending = 0;
            }
        }
        /* Reap the background check child and record its result
         * exactly like a manual CHECK. */
        if (g_check_pid > 0) {
            int status = 0;
            pid_t done = waitpid(g_check_pid, &status, WNOHANG);
            if (done == g_check_pid) {
                g_check_pid = -1;
                drain_check_pipe();
                if (g_check_pipe >= 0) {
                    close(g_check_pipe);
                    g_check_pipe = -1;
                }
                g_check_result[g_check_result_len] = '\0';
                char *nl = strchr(g_check_result, '\n');
                if (nl)
                    *nl = '\0';
                if (g_applying || g_restart_pending) {
                    /* Stale by the time it landed: the apply owns
                     * available/phase now. */
                } else if (strncmp(g_check_result, "OK ", 3) == 0) {
                    struct feed feed;
                    memset(&feed, 0, sizeof(feed));
                    /* OK <version> <bytes> <published_at|-> <notes...> */
                    char ver[128] = "";
                    unsigned long long total = 0;
                    char pub[64] = "-";
                    int consumed = 0;
                    if (sscanf(g_check_result + 3, "%127s %llu %63s %n",
                               ver, &total, pub, &consumed) >= 1) {
                        snprintf(feed.version, sizeof(feed.version),
                                 "%s", ver);
                        if (total > 0) {
                            feed.nartifacts = 1;
                            feed.artifacts[0].size_bytes = total;
                        }
                        if (strcmp(pub, "-") != 0)
                            snprintf(feed.published_at,
                                     sizeof(feed.published_at), "%s",
                                     pub);
                        if (consumed > 0) {
                            char *rest = g_check_result + 3 + consumed;
                            char *rs = strchr(rest, '\x1e');
                            if (rs) {
                                *rs = '\0';
                                snprintf(feed.changes,
                                         sizeof(feed.changes), "%s",
                                         rs + 1);
                            }
                            snprintf(feed.notes, sizeof(feed.notes),
                                     "%s", rest);
                        }
                    } else {
                        snprintf(feed.version, sizeof(feed.version),
                                 "%.120s", g_check_result + 3);
                    }
                    note_check_result(&feed);
                    set_phase(PHASE_IDLE);
                    publish_update_keys();
                    if (strcmp(feed.version, g_version) == 0) {
                        broadcast_event("EVENT CHECK NONE %s\n",
                                        feed.version);
                        log_line("UPDATE CHECK NONE %s", feed.version);
                    } else {
                        broadcast_event("EVENT CHECK AVAILABLE %s\n",
                                        feed.version);
                        log_line("UPDATE CHECK AVAILABLE %s",
                                 feed.version);
                    }
                } else {
                    const char *err =
                        strncmp(g_check_result, "ERR ", 4) == 0
                            ? g_check_result + 4
                            : "background check failed";
                    set_failure(err);
                    log_line("UPDATE CHECK FAIL %s", err);
                    /* Never succeeded yet (network still coming
                     * up): retry in 5 min instead of waiting the
                     * full interval. */
                    if (g_check_interval_s > 0) {
                        long long retry = g_last_checked == 0
                                              ? 300
                                              : g_check_interval_s;
                        if (retry > g_check_interval_s)
                            retry = g_check_interval_s;
                        g_next_check_at = now_epoch() + retry;
                    }
                }
            }
        }
        /* Reap stray children (e.g. the rebooter forked above):
         * the harness reboot stub exits 0, so without this the
         * rebooter would linger as a zombie until the daemon exits.
         * Runs after the apply reaper above, so it can never steal
         * the apply child's status. */
        for (;;) {
            int st2 = 0;
            pid_t done = waitpid(-1, &st2, WNOHANG);
            if (done <= 0)
                break;
        }
        /* Health watch (~once a second). */
        if (++health_tick >= 10) {
            health_tick = 0;
            check_health();
            /* Background manifest check (boot + 6 h): never while
             * applying or restart-pending, never overlapping. */
            if (g_check_interval_s > 0 && g_next_check_at > 0 &&
                now_epoch() >= g_next_check_at && !g_applying &&
                !g_restart_pending && g_check_pid < 0 &&
                data_disk_present())
                start_periodic_check();
            /* Republish statusd keys ~1x/min: statusd may have
             * started after us (or restarted and lost the keys). */
            static int republish_tick = 0;
            if (++republish_tick >= 60) {
                republish_tick = 0;
                publish_update_keys();
            }
            /* Apply heartbeat: moving bytes already broadcast ~1x/s
             * from the progress pipe; this caps the quiet gap at
             * g_progress_secs when nothing moves (a stalled
             * download still reports, with its last_movement stamp,
             * so the UI can say "stalled" out loud). */
            if (g_applying && g_available[0] != '\0' &&
                ++g_apply_progress_s >= g_progress_secs)
                broadcast_progress();
        }
    }

    log_line("UPDATE stopping");
    close(listen_fd);
    if (ctl_fd >= 0)
        close(ctl_fd);
    unlink(g_sock_path);
    return 0;
}
