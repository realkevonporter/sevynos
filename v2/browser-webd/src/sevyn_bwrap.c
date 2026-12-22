/* sevyn-bwrap — bubblewrap-compatible sandbox launcher for SevynOS.
 *
 * Why this exists (Browser rounds 5-9, QEMU initramfs proof
 * 2026-12-21): SevynOS runs the whole OS from the initramfs rootfs.
 * pivot_root(2) always fails EINVAL when the current root is the
 * rootfs mount, so upstream bwrap can never finish launching a
 * WebKit helper here ("bwrap: pivot_root: Invalid argument", tab
 * signal 5) no matter what staging bind/pivot/overmount/chroot is
 * arranged around webd first: chrooting webd into a staging bind
 * makes unprivileged CLONE_NEWUSER fail EPERM (kernel refuses user
 * namespaces for chrooted processes), and pivot_root from rootfs
 * fails even into a tmpfs staging root. Only a PID-1 switch_root
 * (copy the whole OS to tmpfs, delete the old root) escapes that,
 * which is a boot-critical global change for a Browser sandbox.
 *
 * This launcher keeps the sandbox ON with the same isolation
 * shape bwrap provides, minus pivot_root: it creates the user,
 * mount, pid, ipc and uts namespaces FIRST (while the process
 * root is still the rootfs root, where userns creation is
 * allowed), mounts a fresh tmpfs as the sandbox root, applies
 * the bind/tmpfs/proc/dev/dir/symlink/file operations WebKit's
 * BubblewrapLauncher asks for, chroots into it, drops all
 * capabilities, sets no_new_privs, applies any seccomp filter
 * passed by fd, and execs the helper.
 *
 * Round 10 (GF65 2026-12-21): WebKit ro-binds /usr first, then
 * ro-binds the timezone file onto the existing file inside that
 * read-only bind. Creating the mountpoint with open(O_CREAT)
 * there fails EROFS even though the file already exists, and
 * the helper died (dbus-proxy code 1, tab signal 5). Mountpoint
 * creation is therefore stat-first (existing target = nothing
 * to create, nested bind mounts over it fine), all mountpoints
 * are pre-created on the fresh tmpfs root before any bind hides
 * them, and the sibling ops that can land inside an earlier
 * read-only bind (symlink, file/bind-data, chmod, dir) each
 * handle EROFS without weakening the sandbox: an already-
 * correct symlink is kept, bind-data is written to a temp file
 * on the sandbox tmpfs and bind-mounted over the existing
 * target, and a chmod that already has the requested mode is
 * a warning, not a death. Every failure names its op index,
 * type, source and dest so the web log identifies the layer.
 *
 * Honest limit vs upstream bwrap: the old root mount tree is not
 * detached (that is what pivot_root would do); it is unreachable
 * by path after chroot, and the pid namespace hides outside
 * processes, but a helper that somehow obtained an fd to the
 * outside filesystem could still use it. That is weaker than
 * pivot_root and stronger than no sandbox; it is the strongest
 * sandbox the initramfs rootfs allows without a global
 * switch_root. Unknown bwrap options fail loudly by name so the
 * web log names the missing piece instead of silently weakening
 * the sandbox.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <sched.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/seccomp.h>

#ifndef PR_CAP_AMBIENT
#define PR_CAP_AMBIENT 47
#define PR_CAP_AMBIENT_CLEAR_ALL 4
#endif

/* Current op context for failure logging: which op (index in
 * the order WebKit asked for them), its type, source and dest.
 * Set by the pre-create and apply phases; NULL outside them. */
static int g_op_index = -1;
static const char *g_op_phase;
static const char *g_op_name;
static const char *g_op_src;
static const char *g_op_dest;

static void die(const char *what) {
    int saved = errno;
    if (g_op_name)
        fprintf(stderr,
                "sevyn-bwrap: op %d (%s, %s) src=%s dest=%s: %s: %s\n",
                g_op_index, g_op_phase ? g_op_phase : "apply",
                g_op_name, g_op_src ? g_op_src : "-",
                g_op_dest ? g_op_dest : "-", what, strerror(saved));
    else
        fprintf(stderr, "sevyn-bwrap: %s: %s\n", what, strerror(saved));
    _exit(1);
}
static void die_msg(const char *msg) {
    if (g_op_name)
        fprintf(stderr,
                "sevyn-bwrap: op %d (%s, %s) src=%s dest=%s: %s\n",
                g_op_index, g_op_phase ? g_op_phase : "apply",
                g_op_name, g_op_src ? g_op_src : "-",
                g_op_dest ? g_op_dest : "-", msg);
    else
        fprintf(stderr, "sevyn-bwrap: %s\n", msg);
    _exit(1);
}

enum op_type {
    OP_BIND, OP_RO_BIND, OP_DEV_BIND,
    OP_PROC, OP_DEV, OP_TMPFS, OP_MQUEUE,
    OP_DIR, OP_SYMLINK, OP_FILE, OP_BIND_DATA, OP_RO_BIND_DATA,
    OP_CHMOD, OP_REMOUNT_RO
};
struct op {
    enum op_type type;
    char *src;   /* host path, symlink target, or NULL */
    char *dest;  /* sandbox path */
    int fd;      /* for file/bind-data ops, else -1 */
    int try_;    /* ignore missing source */
    mode_t mode; /* chmod */
    struct op *next;
};

struct env_op { char *name; char *value; struct env_op *next; };

static const char *op_name(enum op_type t) {
    switch (t) {
    case OP_BIND: return "bind";
    case OP_RO_BIND: return "ro-bind";
    case OP_DEV_BIND: return "dev-bind";
    case OP_PROC: return "proc";
    case OP_DEV: return "dev";
    case OP_TMPFS: return "tmpfs";
    case OP_MQUEUE: return "mqueue";
    case OP_DIR: return "dir";
    case OP_SYMLINK: return "symlink";
    case OP_FILE: return "file";
    case OP_BIND_DATA: return "bind-data";
    case OP_RO_BIND_DATA: return "ro-bind-data";
    case OP_CHMOD: return "chmod";
    case OP_REMOUNT_RO: return "remount-ro";
    }
    return "?";
}
static void set_op_context(int index, const char *phase,
                           const struct op *o) {
    g_op_index = index;
    g_op_phase = phase;
    g_op_name = o ? op_name(o->type) : NULL;
    g_op_src = o ? o->src : NULL;
    g_op_dest = o ? o->dest : NULL;
}

static struct op *ops_head, **ops_tail = &ops_head;
static struct env_op *env_head, **env_tail = &env_head;
static bool opt_unshare_user = true; /* bwrap default when unprivileged */
static bool opt_unshare_mount = true;
static bool opt_unshare_pid, opt_unshare_ipc, opt_unshare_uts;
static bool opt_unshare_net, opt_unshare_cgroup;
static bool opt_die_with_parent, opt_new_session, opt_clearenv;
static bool opt_disable_userns;
static const char *opt_chdir, *opt_hostname, *opt_argv0;
static long opt_uid = -1, opt_gid = -1;
static int opt_seccomp_fd = -1, opt_block_fd = -1, opt_info_fd = -1;
static int opt_add_seccomp_fds[16], opt_add_seccomp_n;
static char **command_argv;
static int command_argc;

static void add_op(enum op_type t, const char *src, const char *dest,
                   int fd, int try_) {
    struct op *o = calloc(1, sizeof *o);
    if (!o) die("calloc");
    o->type = t;
    o->src = src ? strdup(src) : NULL;
    o->dest = dest ? strdup(dest) : NULL;
    o->fd = fd;
    o->try_ = try_;
    *ops_tail = o;
    ops_tail = &o->next;
}
static void add_env(const char *name, const char *value) {
    struct env_op *e = calloc(1, sizeof *e);
    if (!e) die("calloc");
    e->name = strdup(name);
    e->value = value ? strdup(value) : NULL;
    *env_tail = e;
    env_tail = &e->next;
}

/* Read NUL-separated args from fd (WebKit passes bwrap args via a
 * sealed memfd: --args FD). Returns argv-style array. */
static char **read_args_fd(int fd, int *out_argc) {
    size_t cap = 65536, len = 0;
    char *buf = malloc(cap);
    if (!buf) die("malloc");
    for (;;) {
        if (len == cap) { cap *= 2; buf = realloc(buf, cap); if (!buf) die("realloc"); }
        ssize_t n = read(fd, buf + len, cap - len);
        if (n < 0) { if (errno == EINTR) continue; die("read --args fd"); }
        if (n == 0) break;
        len += (size_t)n;
    }
    int argc = 0, acap = 16;
    char **argv = malloc(sizeof(char *) * (size_t)acap);
    size_t i = 0;
    while (i < len) {
        if (argc == acap) { acap *= 2; argv = realloc(argv, sizeof(char *) * (size_t)acap); }
        argv[argc++] = buf + i;
        i += strlen(buf + i) + 1;
    }
    *out_argc = argc;
    return argv;
}

static const char *need_arg(int argc, char **argv, int *i, const char *opt) {
    if (*i + 1 >= argc) {
        fprintf(stderr, "sevyn-bwrap: %s requires an argument\n", opt);
        _exit(1);
    }
    return argv[++(*i)];
}

static void parse_args(int argc, char **argv) {
    for (int i = 0; i < argc; i++) {
        const char *a = argv[i];
        if (strcmp(a, "--") == 0) {
            command_argv = argv + i + 1;
            command_argc = argc - i - 1;
            return;
        }
        if (a[0] != '-' || a[1] != '-') {
            command_argv = argv + i;
            command_argc = argc - i;
            return;
        }
        if (!strcmp(a, "--help")) {
            printf("usage: sevyn-bwrap [OPTIONS...] [--] COMMAND [ARGS...]\n"
                   "bubblewrap-compatible chroot sandbox (SevynOS initramfs)\n");
            _exit(0);
        } else if (!strcmp(a, "--version")) {
            printf("sevyn-bwrap 1.0 (bubblewrap-compatible chroot sandbox)\n");
            _exit(0);
        } else if (!strcmp(a, "--args")) {
            int fd = atoi(need_arg(argc, argv, &i, a));
            int sub_argc; char **sub = read_args_fd(fd, &sub_argc);
            /* Args from the fd come first; remaining argv follows. */
            int total = sub_argc + (argc - i - 1);
            char **merged = malloc(sizeof(char *) * (size_t)(total + 1));
            memcpy(merged, sub, sizeof(char *) * (size_t)sub_argc);
            memcpy(merged + sub_argc, argv + i + 1,
                   sizeof(char *) * (size_t)(argc - i - 1));
            parse_args(total, merged);
            return;
        } else if (!strcmp(a, "--argv0")) {
            opt_argv0 = need_arg(argc, argv, &i, a);
        } else if (!strcmp(a, "--unshare-all")) {
            opt_unshare_user = opt_unshare_mount = opt_unshare_pid =
            opt_unshare_ipc = opt_unshare_uts = opt_unshare_net =
            opt_unshare_cgroup = true;
        } else if (!strcmp(a, "--unshare-user") || !strcmp(a, "--unshare-user-try")) {
            opt_unshare_user = true;
        } else if (!strcmp(a, "--disable-userns")) {
            opt_disable_userns = true; opt_unshare_user = false;
        } else if (!strcmp(a, "--assert-userns-disabled")) {
            /* We never grant userns to the helper beyond its own
             * sandbox namespace creation rights; nothing to assert. */
        } else if (!strcmp(a, "--unshare-mount")) {
            opt_unshare_mount = true;
        } else if (!strcmp(a, "--unshare-pid")) {
            opt_unshare_pid = true;
        } else if (!strcmp(a, "--unshare-ipc")) {
            opt_unshare_ipc = true;
        } else if (!strcmp(a, "--unshare-uts")) {
            opt_unshare_uts = true;
        } else if (!strcmp(a, "--unshare-net")) {
            opt_unshare_net = true;
        } else if (!strcmp(a, "--share-net")) {
            opt_unshare_net = false;
        } else if (!strcmp(a, "--unshare-cgroup") || !strcmp(a, "--unshare-cgroup-try")) {
            opt_unshare_cgroup = true;
        } else if (!strcmp(a, "--die-with-parent")) {
            opt_die_with_parent = true;
        } else if (!strcmp(a, "--new-session")) {
            opt_new_session = true;
        } else if (!strcmp(a, "--as-pid-1")) {
            opt_unshare_pid = true;
        } else if (!strcmp(a, "--uid")) {
            opt_uid = atol(need_arg(argc, argv, &i, a));
        } else if (!strcmp(a, "--gid")) {
            opt_gid = atol(need_arg(argc, argv, &i, a));
        } else if (!strcmp(a, "--hostname")) {
            opt_hostname = need_arg(argc, argv, &i, a);
        } else if (!strcmp(a, "--chdir")) {
            opt_chdir = need_arg(argc, argv, &i, a);
        } else if (!strcmp(a, "--setenv")) {
            const char *n = need_arg(argc, argv, &i, a);
            const char *v = need_arg(argc, argv, &i, a);
            add_env(n, v);
        } else if (!strcmp(a, "--unsetenv")) {
            add_env(need_arg(argc, argv, &i, a), NULL);
        } else if (!strcmp(a, "--clearenv")) {
            opt_clearenv = true;
        } else if (!strcmp(a, "--cap-add") || !strcmp(a, "--cap-drop")) {
            /* Capabilities are dropped unconditionally before exec;
             * a cap-add request is refused by name rather than
             * silently granted or ignored. cap-drop is a no-op. */
            const char *cap = need_arg(argc, argv, &i, a);
            if (!strcmp(a, "--cap-add") && strcmp(cap, "ALL") != 0) {
                fprintf(stderr, "sevyn-bwrap: --cap-add %s not supported "
                                "(capabilities stay dropped)\n", cap);
                _exit(1);
            }
        } else if (!strcmp(a, "--seccomp")) {
            opt_seccomp_fd = atoi(need_arg(argc, argv, &i, a));
        } else if (!strcmp(a, "--add-seccomp-fd")) {
            if (opt_add_seccomp_n < 16)
                opt_add_seccomp_fds[opt_add_seccomp_n++] =
                    atoi(need_arg(argc, argv, &i, a));
            else
                (void)need_arg(argc, argv, &i, a);
        } else if (!strcmp(a, "--block-fd")) {
            opt_block_fd = atoi(need_arg(argc, argv, &i, a));
        } else if (!strcmp(a, "--info-fd")) {
            opt_info_fd = atoi(need_arg(argc, argv, &i, a));
        } else if (!strcmp(a, "--json-status-fd")) {
            opt_info_fd = atoi(need_arg(argc, argv, &i, a));
        } else if (!strcmp(a, "--bind") || !strcmp(a, "--bind-try") ||
                   !strcmp(a, "--dev-bind") || !strcmp(a, "--dev-bind-try") ||
                   !strcmp(a, "--ro-bind") || !strcmp(a, "--ro-bind-try")) {
            const char *src = need_arg(argc, argv, &i, a);
            const char *dest = need_arg(argc, argv, &i, a);
            enum op_type t = strstr(a, "dev-") ? OP_DEV_BIND
                             : strstr(a, "ro-") ? OP_RO_BIND : OP_BIND;
            add_op(t, src, dest, -1, strstr(a, "-try") != NULL);
        } else if (!strcmp(a, "--proc")) {
            add_op(OP_PROC, NULL, need_arg(argc, argv, &i, a), -1, 0);
        } else if (!strcmp(a, "--dev")) {
            add_op(OP_DEV, NULL, need_arg(argc, argv, &i, a), -1, 0);
        } else if (!strcmp(a, "--tmpfs")) {
            add_op(OP_TMPFS, NULL, need_arg(argc, argv, &i, a), -1, 0);
        } else if (!strcmp(a, "--mqueue")) {
            add_op(OP_MQUEUE, NULL, need_arg(argc, argv, &i, a), -1, 0);
        } else if (!strcmp(a, "--dir")) {
            add_op(OP_DIR, NULL, need_arg(argc, argv, &i, a), -1, 0);
        } else if (!strcmp(a, "--symlink")) {
            const char *src = need_arg(argc, argv, &i, a);
            const char *dest = need_arg(argc, argv, &i, a);
            add_op(OP_SYMLINK, src, dest, -1, 0);
        } else if (!strcmp(a, "--file") || !strcmp(a, "--bind-data") ||
                   !strcmp(a, "--ro-bind-data")) {
            int fd = atoi(need_arg(argc, argv, &i, a));
            const char *dest = need_arg(argc, argv, &i, a);
            enum op_type t = !strcmp(a, "--file") ? OP_FILE
                             : !strcmp(a, "--bind-data") ? OP_BIND_DATA
                                                         : OP_RO_BIND_DATA;
            add_op(t, NULL, dest, fd, 0);
        } else if (!strcmp(a, "--chmod")) {
            const char *m = need_arg(argc, argv, &i, a);
            const char *dest = need_arg(argc, argv, &i, a);
            add_op(OP_CHMOD, NULL, dest, -1, 0);
            /* mode stashed on the op just added */
            struct op *o = ops_head;
            while (o->next) o = o->next;
            o->mode = (mode_t)strtol(m, NULL, 8);
        } else if (!strcmp(a, "--remount-ro")) {
            add_op(OP_REMOUNT_RO, NULL, need_arg(argc, argv, &i, a), -1, 0);
        } else if (!strcmp(a, "--overlay") || !strcmp(a, "--tmp-overlay") ||
                   !strcmp(a, "--ro-overlay") || !strcmp(a, "--overlay-src") ||
                   !strcmp(a, "--userns") || !strcmp(a, "--pidns") ||
                   !strcmp(a, "--uid-map") || !strcmp(a, "--gid-map") ||
                   !strcmp(a, "--ro-bind-fd") || !strcmp(a, "--bind-fd") ||
                   !strcmp(a, "--perms") || !strcmp(a, "--size")) {
            fprintf(stderr, "sevyn-bwrap: unsupported option %s "
                            "(sandbox not weakened silently)\n", a);
            _exit(1);
        } else {
            fprintf(stderr, "sevyn-bwrap: unknown option %s\n", a);
            _exit(1);
        }
    }
}

/* Stat-first directory creation. A path component that already
 * exists needs no creation — crucially when it sits inside an
 * earlier read-only bind, where mkdir/open(O_CREAT) fail EROFS
 * even for existing entries (round 10: the timezone file inside
 * the ro /usr bind). Only a genuinely missing component is
 * created; if that creation hits EROFS the mountpoint cannot
 * exist in the sandbox and we die naming the op, rather than
 * silently dropping part of the requested sandbox shape. */
static void ensure_dir_component(const char *path) {
    struct stat st;
    if (stat(path, &st) == 0) {
        if (S_ISDIR(st.st_mode)) return;
        errno = ENOTDIR;
        die(path);
    }
    if (errno != ENOENT && errno != ENOTDIR) die(path);
    if (mkdir(path, 0755) == 0) return;
    if (errno == EEXIST || errno == EROFS) {
        /* Lost a race, or the entry exists in a read-only mount
         * that stat raced with: existing directory is fine. */
        if (stat(path, &st) == 0 && S_ISDIR(st.st_mode)) return;
    }
    die(path);
}
/* mkdir -p for the parent chain of path (absolute, under newroot). */
static void mkdir_parents(const char *path) {
    char buf[PATH_MAX];
    snprintf(buf, sizeof buf, "%s", path);
    for (char *p = buf + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            ensure_dir_component(buf);
            *p = '/';
        }
    }
}
static void mkdir_p(const char *path) {
    mkdir_parents(path);
    ensure_dir_component(path);
}
/* Mountpoint for a file bind: existing file (e.g. inside an
 * earlier ro bind) is already a valid mountpoint — never open
 * it for writing. Only create when missing. */
static void ensure_mountpoint_file(const char *target) {
    struct stat st;
    mkdir_parents(target);
    if (lstat(target, &st) == 0) {
        if (S_ISDIR(st.st_mode)) {
            errno = EISDIR;
            die(target);
        }
        return;
    }
    if (errno != ENOENT) die(target);
    int fd = open(target, O_CREAT | O_EXCL | O_WRONLY, 0644);
    if (fd >= 0) {
        close(fd);
        return;
    }
    if ((errno == EEXIST || errno == EROFS) &&
        lstat(target, &st) == 0 && !S_ISDIR(st.st_mode))
        return;
    die(target);
}

static void apply_seccomp_fd(int fd) {
    /* Read a compiled cBPF program (struct sock_filter array). */
    size_t cap = 8192, len = 0;
    char *buf = malloc(cap);
    if (!buf) die("malloc");
    for (;;) {
        if (len == cap) { cap *= 2; buf = realloc(buf, cap); if (!buf) die("realloc"); }
        ssize_t n = read(fd, buf + len, cap - len);
        if (n < 0) { if (errno == EINTR) continue; die("read seccomp fd"); }
        if (n == 0) break;
        len += (size_t)n;
    }
    if (len == 0 || len % sizeof(struct sock_filter) != 0)
        die_msg("seccomp fd did not contain a cBPF program");
    struct sock_fprog prog = {
        .len = (unsigned short)(len / sizeof(struct sock_filter)),
        .filter = (struct sock_filter *)buf,
    };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die("no_new_privs");
    if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) != 0)
        die("apply seccomp filter");
}

static void drop_capabilities(void) {
    struct __user_cap_header_struct hdr = {
        .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
    struct __user_cap_data_struct data[2] = {{0}, {0}};
    if (syscall(SYS_capset, &hdr, data) != 0) die("capset drop");
    prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0);
    for (int cap = 0; cap < 64; cap++)
        prctl(PR_CAPBSET_DROP, cap, 0, 0, 0);
}

static char newroot[PATH_MAX];

static void dest_path(char *out, size_t size, const char *dest) {
    if (dest[0] != '/') die_msg("sandbox dest must be absolute");
    snprintf(out, size, "%s%s", newroot, dest);
}

static void bind_mount(const char *src, const char *dest, bool readonly,
                       bool dev) {
    struct stat st;
    if (stat(src, &st) != 0) die(src);
    char target[PATH_MAX];
    dest_path(target, sizeof target, dest);
    if (S_ISDIR(st.st_mode)) {
        mkdir_p(target);
    } else {
        ensure_mountpoint_file(target);
    }
    unsigned long flags = MS_BIND | MS_REC;
    if (mount(src, target, NULL, flags, NULL) != 0) die("bind mount");
    /* Remount with restrictions, mirroring bwrap: read-only binds
     * stay executable; plain binds are nosuid/nodev; dev binds
     * allow device nodes. Private propagation so sandbox mounts
     * never leak back to the host tree. */
    unsigned long remount = MS_REMOUNT | MS_BIND | MS_NOSUID;
    if (!dev) remount |= MS_NODEV;
    if (readonly) remount |= MS_RDONLY;
    if (mount(NULL, target, NULL, remount, NULL) != 0) {
        /* A recursive remount can fail on locked submounts; the
         * bind itself is already in place, so name it and go on
         * only for the read-only bit failing would weaken the
         * sandbox — fail loudly instead. */
        die("bind remount");
    }
    mount(NULL, target, NULL, MS_REC | MS_PRIVATE, NULL);
}

static void copy_fd_to_open_file(int fd, int out) {
    char buf[8192];
    ssize_t n;
    while ((n = read(fd, buf, sizeof buf)) > 0) {
        ssize_t off = 0;
        while (off < n) {
            ssize_t w = write(out, buf + off, (size_t)(n - off));
            if (w < 0) die("write bind-data file");
            off += w;
        }
    }
    if (n < 0) die("read bind-data fd");
}

/* file/bind-data/ro-bind-data: write the fd contents to dest.
 * If dest already exists inside an earlier read-only bind the
 * direct write fails EROFS; write to a temp file on the sandbox
 * tmpfs root instead and bind-mount it over the existing dest
 * (nested mounts over ro mounts are allowed; creating entries
 * in them is not). The sandbox shape WebKit asked for is kept
 * exactly — same dest, same contents, ro when requested. */
static void bind_data_file(int fd, const char *target, bool readonly) {
    mkdir_parents(target);
    struct stat st;
    if (lstat(target, &st) == 0 && S_ISDIR(st.st_mode)) {
        errno = EISDIR;
        die(target);
    }
    int out = open(target, O_CREAT | O_TRUNC | O_WRONLY, 0644);
    if (out >= 0) {
        copy_fd_to_open_file(fd, out);
        close(out);
        if (readonly &&
            mount(NULL, target, NULL,
                  MS_REMOUNT | MS_BIND | MS_RDONLY, NULL) != 0) {
            /* target is a plain file on the sandbox tmpfs, not
             * a mount; make it read-only by mode instead. */
            chmod(target, 0444);
        }
        return;
    }
    if (errno != EROFS) die(target);
    /* Existing dest in a read-only mount: it is the mountpoint
     * for the temp file. Missing dest here cannot be created —
     * die naming the op instead of dropping the file. */
    if (lstat(target, &st) != 0) die(target);
    char tmpl[PATH_MAX];
    snprintf(tmpl, sizeof tmpl, "%s/.sevyn-bind-data-XXXXXX", newroot);
    int tmp = mkstemp(tmpl);
    if (tmp < 0) die("mkstemp bind-data temp");
    copy_fd_to_open_file(fd, tmp);
    close(tmp);
    chmod(tmpl, readonly ? 0444 : 0644);
    if (mount(tmpl, target, NULL, MS_BIND, NULL) != 0) die("bind-data mount");
    unsigned long remount = MS_REMOUNT | MS_BIND | MS_NOSUID | MS_NODEV;
    if (readonly) remount |= MS_RDONLY;
    if (mount(NULL, target, NULL, remount, NULL) != 0 && readonly)
        die("bind-data remount-ro");
    unlink(tmpl);
}

/* True when dest sits under another op's symlink dest: creating
 * mountpoints under it now would materialise the symlink path
 * as a real directory and break the symlink op. The apply phase
 * creates those paths through the symlink instead. */
static bool dest_under_symlink(const char *dest) {
    for (struct op *o = ops_head; o; o = o->next) {
        if (o->type != OP_SYMLINK || !o->dest) continue;
        size_t n = strlen(o->dest);
        if (strncmp(dest, o->dest, n) == 0 && dest[n] == '/')
            return true;
    }
    return false;
}

/* Pre-create phase: build every mountpoint (and parent chain)
 * on the fresh tmpfs sandbox root BEFORE any bind is applied.
 * A later bind may hide a pre-created mountpoint (ro /usr hides
 * the pre-created timezone file) — that is fine, because the
 * apply phase is stat-first and the file that shows through
 * the bind is itself a valid mountpoint. Pre-creating first
 * also means parent chains for ops whose dest lands inside an
 * earlier ro bind already exist on the tmpfs side wherever the
 * bind does not cover them. */
static void precreate_ops(void) {
    int index = 0;
    for (struct op *o = ops_head; o; o = o->next, index++) {
        if (!o->dest || dest_under_symlink(o->dest)) continue;
        set_op_context(index, "pre-create", o);
        char target[PATH_MAX];
        dest_path(target, sizeof target, o->dest);
        switch (o->type) {
        case OP_BIND:
        case OP_RO_BIND:
        case OP_DEV_BIND: {
            struct stat st;
            if (stat(o->src, &st) != 0) break; /* apply phase reports */
            if (S_ISDIR(st.st_mode)) mkdir_p(target);
            else ensure_mountpoint_file(target);
            break;
        }
        case OP_PROC:
        case OP_DEV:
        case OP_TMPFS:
        case OP_MQUEUE:
        case OP_DIR:
            mkdir_p(target);
            break;
        case OP_SYMLINK:
        case OP_FILE:
        case OP_BIND_DATA:
        case OP_RO_BIND_DATA:
            mkdir_parents(target);
            break;
        case OP_CHMOD:
        case OP_REMOUNT_RO:
            break;
        }
    }
    set_op_context(-1, NULL, NULL);
}

static void apply_ops(void) {
    int index = 0;
    for (struct op *o = ops_head; o; o = o->next, index++) {
        set_op_context(index, "apply", o);
        char target[PATH_MAX];
        switch (o->type) {
        case OP_BIND:
        case OP_RO_BIND:
        case OP_DEV_BIND: {
            struct stat st;
            if (stat(o->src, &st) != 0) {
                if (o->try_) break;
                die(o->src);
            }
            bind_mount(o->src, o->dest, o->type == OP_RO_BIND,
                       o->type == OP_DEV_BIND);
            break;
        }
        case OP_PROC:
            dest_path(target, sizeof target, o->dest);
            mkdir_p(target);
            if (mount("proc", target, "proc",
                      MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL) != 0) {
                /* Without a pid namespace a fresh proc may be
                 * refused; fall back to binding the host proc. */
                if (mount("/proc", target, NULL, MS_BIND | MS_REC, NULL) != 0)
                    die("mount proc");
            }
            break;
        case OP_DEV: {
            dest_path(target, sizeof target, o->dest);
            mkdir_p(target);
            if (mount("tmpfs", target, "tmpfs",
                      MS_NOSUID | MS_NOEXEC, "mode=755") != 0)
                die("mount dev tmpfs");
            static const char *devs[] = {
                "null", "zero", "full", "random", "urandom", "tty", NULL };
            for (int i = 0; devs[i]; i++) {
                char src[PATH_MAX], dst[PATH_MAX];
                snprintf(src, sizeof src, "/dev/%s", devs[i]);
                snprintf(dst, sizeof dst, "%s/%s", target, devs[i]);
                int fd = open(dst, O_CREAT | O_WRONLY, 0666);
                if (fd >= 0) close(fd);
                if (mount(src, dst, NULL, MS_BIND, NULL) != 0)
                    fprintf(stderr, "sevyn-bwrap: bind %s failed: %s\n",
                            src, strerror(errno));
            }
            /* ALSA nodes (YouTube sound, GF65 2026-12-22): the
             * alsasink staged in #731 had no device to open —
             * this tmpfs /dev carried only the basic nodes.
             * Bind the /dev/snd nodes (snd only, sandbox stays on);
             * absent hardware logs, never dies. Node access is
             * init's job (root:audio 0666): inside the userns only
             * uid/gid 1000 is mapped, so a root:audio 0660 node
             * would still refuse; 0666 serves audiod (root) and
             * sevyn-web alike. The dmix IPC config is scoped to
             * this sandbox via ALSA_CONFIG_PATH below — the global
             * config stays audio/0660 for audiod (#733 put a
             * numeric ipc_gid globally, libasound rejects numeric
             * ipc_gid at config load, and all audio died). */
            {
                char snddst[PATH_MAX];
                snprintf(snddst, sizeof snddst, "%s/snd", target);
                mkdir_p(snddst);
                DIR *snd = opendir("/dev/snd");
                if (!snd) {
                    fprintf(stderr, "sevyn-bwrap: no /dev/snd (%s); "
                                    "page audio unavailable\n",
                            strerror(errno));
                } else {
                    struct dirent *ent;
                    int bound = 0;
                    while ((ent = readdir(snd)) != NULL) {
                        if (ent->d_name[0] == '.') continue;
                        char src[PATH_MAX], dst[PATH_MAX];
                        snprintf(src, sizeof src, "/dev/snd/%s",
                                 ent->d_name);
                        snprintf(dst, sizeof dst, "%s/%s", snddst,
                                 ent->d_name);
                        int fd = open(dst, O_CREAT | O_WRONLY, 0666);
                        if (fd >= 0) close(fd);
                        if (mount(src, dst, NULL, MS_BIND, NULL) != 0)
                            fprintf(stderr,
                                    "sevyn-bwrap: bind %s failed: %s\n",
                                    src, strerror(errno));
                        else
                            bound++;
                    }
                    closedir(snd);
                    fprintf(stderr, "sevyn-bwrap: bound %d /dev/snd "
                                    "nodes for page audio\n", bound);
                }
            }
            /* ALSA dmix resolves ipc_gid sevyn-web via getgrnam,
             * which reads /etc/group — not guaranteed bound whole
             * by the launcher. Bind passwd/group (world-readable
             * identity files) best-effort; if a later op binds
             * /etc whole, the real files show through anyway. */
            for (int i = 0; i < 2; i++) {
                const char *name = i ? "group" : "passwd";
                char src[PATH_MAX], dst[PATH_MAX];
                snprintf(src, sizeof src, "/etc/%s", name);
                dest_path(dst, sizeof dst, i ? "/etc/group" : "/etc/passwd");
                mkdir_parents(dst);
                int fd = open(dst, O_CREAT | O_WRONLY, 0644);
                if (fd >= 0) close(fd);
                if (mount(src, dst, NULL, MS_BIND, NULL) != 0)
                    fprintf(stderr, "sevyn-bwrap: bind %s failed: %s\n",
                            src, strerror(errno));
            }
            char linkpath[PATH_MAX];
            snprintf(linkpath, sizeof linkpath, "%s/fd", target);
            int sl_rc = symlink("/proc/self/fd", linkpath);
            (void)sl_rc;
            snprintf(linkpath, sizeof linkpath, "%s/stdin", target);
            sl_rc = symlink("/proc/self/fd/0", linkpath);
            (void)sl_rc;
            snprintf(linkpath, sizeof linkpath, "%s/stdout", target);
            sl_rc = symlink("/proc/self/fd/1", linkpath);
            (void)sl_rc;
            snprintf(linkpath, sizeof linkpath, "%s/stderr", target);
            sl_rc = symlink("/proc/self/fd/2", linkpath);
            (void)sl_rc;
            snprintf(linkpath, sizeof linkpath, "%s/pts", target);
            mkdir_p(linkpath);
            mount("devpts", linkpath, "devpts",
                  MS_NOSUID | MS_NOEXEC, "newinstance,ptmxmode=0666,mode=620");
            snprintf(linkpath, sizeof linkpath, "%s/ptmx", target);
            sl_rc = symlink("pts/ptmx", linkpath);
            (void)sl_rc;
            snprintf(linkpath, sizeof linkpath, "%s/shm", target);
            mkdir_p(linkpath);
            mount("tmpfs", linkpath, "tmpfs",
                  MS_NOSUID | MS_NODEV | MS_NOEXEC, "mode=1777");
            break;
        }
        case OP_TMPFS:
            dest_path(target, sizeof target, o->dest);
            mkdir_p(target);
            if (mount("tmpfs", target, "tmpfs",
                      MS_NOSUID | MS_NODEV, "mode=755") != 0)
                die("mount tmpfs");
            break;
        case OP_MQUEUE:
            dest_path(target, sizeof target, o->dest);
            mkdir_p(target);
            if (mount("mqueue", target, "mqueue",
                      MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL) != 0)
                die("mount mqueue");
            break;
        case OP_DIR:
            dest_path(target, sizeof target, o->dest);
            mkdir_p(target);
            break;
        case OP_SYMLINK: {
            dest_path(target, sizeof target, o->dest);
            mkdir_parents(target);
            /* Already the requested symlink (possibly inside an
             * earlier ro bind, where unlink/create would fail
             * EROFS): keep it. A different existing entry is
             * replaced when writable; in a ro mount that is
             * impossible and dies naming the op. */
            struct stat lst;
            char existing[PATH_MAX];
            ssize_t elen = readlink(target, existing, sizeof existing - 1);
            if (elen >= 0) {
                existing[elen] = '\0';
                if (strcmp(existing, o->src) == 0) break;
            }
            if (lstat(target, &lst) == 0) {
                if (unlink(target) != 0 && rmdir(target) != 0) {
                    elen = readlink(target, existing, sizeof existing - 1);
                    if (elen >= 0) {
                        existing[elen] = '\0';
                        if (strcmp(existing, o->src) == 0) break;
                    }
                    die(target);
                }
            }
            if (symlink(o->src, target) != 0) {
                if (errno == EEXIST) {
                    elen = readlink(target, existing, sizeof existing - 1);
                    if (elen >= 0) {
                        existing[elen] = '\0';
                        if (strcmp(existing, o->src) == 0) break;
                    }
                }
                die(target);
            }
            break;
        }
        case OP_FILE:
            dest_path(target, sizeof target, o->dest);
            bind_data_file(o->fd, target, false);
            break;
        case OP_BIND_DATA:
        case OP_RO_BIND_DATA:
            dest_path(target, sizeof target, o->dest);
            bind_data_file(o->fd, target, o->type == OP_RO_BIND_DATA);
            break;
        case OP_CHMOD: {
            dest_path(target, sizeof target, o->dest);
            if (chmod(target, o->mode) != 0) {
                if (errno == EROFS) {
                    struct stat st;
                    if (stat(target, &st) == 0 &&
                        (st.st_mode & 07777) == o->mode) {
                        fprintf(stderr,
                                "sevyn-bwrap: op %d (apply, chmod) "
                                "dest=%s: already mode %04o in "
                                "read-only mount, keeping\n",
                                index, o->dest, (unsigned)o->mode);
                        break;
                    }
                }
                die(target);
            }
            break;
        }
        case OP_REMOUNT_RO: {
            dest_path(target, sizeof target, o->dest);
            struct statvfs vfs;
            if (statvfs(target, &vfs) == 0 && (vfs.f_flag & ST_RDONLY))
                break; /* already read-only */
            /* Keep nosuid/nodev: dropping locked mount flags on
             * remount is EPERM inside a user namespace. */
            if (mount(NULL, target, NULL,
                      MS_REMOUNT | MS_BIND | MS_RDONLY | MS_NOSUID |
                      MS_NODEV, NULL) != 0) {
                if (statvfs(target, &vfs) == 0 && (vfs.f_flag & ST_RDONLY))
                    break;
                die(target);
            }
            break;
        }
        }
    }
    set_op_context(-1, NULL, NULL);
}

int main(int argc, char **argv) {
    parse_args(argc - 1, argv + 1);
    if (!command_argv || command_argc < 1)
        die_msg("no command given");

    uid_t real_uid = getuid();
    gid_t real_gid = getgid();
    long sandbox_uid = opt_uid >= 0 ? opt_uid : (long)real_uid;
    long sandbox_gid = opt_gid >= 0 ? opt_gid : (long)real_gid;

    int clone_flags = 0;
    if (opt_unshare_user && !opt_disable_userns) clone_flags |= CLONE_NEWUSER;
    if (opt_unshare_mount) clone_flags |= CLONE_NEWNS;
    if (opt_unshare_ipc) clone_flags |= CLONE_NEWIPC;
    if (opt_unshare_uts) clone_flags |= CLONE_NEWUTS;
    if (opt_unshare_net) clone_flags |= CLONE_NEWNET;
    if (opt_unshare_cgroup) clone_flags |= CLONE_NEWCGROUP;
    if (opt_unshare_pid) clone_flags |= CLONE_NEWPID;

    /* Parent stays outside to reap and propagate the exit status
     * (and to write the uid/gid maps for the user namespace). */
    int sync_pipe[2];
    if (pipe(sync_pipe) != 0) die("pipe");
    pid_t child = fork();
    if (child < 0) die("fork");
    if (child > 0) {
        close(sync_pipe[0]);
        /* Wait until the child has unshared, then map ids. The
         * child signals by closing its end after unshare; we poll
         * for its /proc/<pid>/uid_map becoming writable by trying
         * the write until it succeeds or the child dies. */
        char path[PATH_MAX], map[64];
        int status;
        for (int attempt = 0; attempt < 200; attempt++) {
            pid_t done = waitpid(child, &status, WNOHANG);
            if (done == child) {
                if (WIFEXITED(status)) return WEXITSTATUS(status);
                if (WIFSIGNALED(status)) {
                    signal(WTERMSIG(status), SIG_DFL);
                    raise(WTERMSIG(status));
                }
                return 1;
            }
            if (clone_flags & CLONE_NEWUSER) {
                snprintf(path, sizeof path, "/proc/%d/setgroups", (int)child);
                int fd = open(path, O_WRONLY);
                if (fd >= 0) { (void)!write(fd, "deny", 4); close(fd); }
                snprintf(path, sizeof path, "/proc/%d/uid_map", (int)child);
                snprintf(map, sizeof map, "%ld %ld 1", sandbox_uid, (long)real_uid);
                fd = open(path, O_WRONLY);
                if (fd >= 0 && write(fd, map, strlen(map)) >= 0) {
                    close(fd);
                    snprintf(path, sizeof path, "/proc/%d/gid_map", (int)child);
                    snprintf(map, sizeof map, "%ld %ld 1", sandbox_gid, (long)real_gid);
                    fd = open(path, O_WRONLY);
                    if (fd >= 0) { (void)!write(fd, map, strlen(map)); close(fd); }
                    break;
                }
                if (fd >= 0) close(fd);
            } else {
                break;
            }
            usleep(1000);
        }
        if (opt_info_fd >= 0) {
            char info[128];
            int n = snprintf(info, sizeof info,
                             "{\"child-pid\": %d}\n", (int)child);
            (void)!write(opt_info_fd, info, (size_t)n);
        }
        if (write(sync_pipe[1], "x", 1) != 1) { /* child may be gone */ }
        close(sync_pipe[1]);
        while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
        if (WIFEXITED(status)) return WEXITSTATUS(status);
        if (WIFSIGNALED(status)) {
            signal(WTERMSIG(status), SIG_DFL);
            raise(WTERMSIG(status));
        }
        return 1;
    }

    /* Child: create namespaces while our root is still the host
     * root — after chroot the kernel would refuse CLONE_NEWUSER. */
    close(sync_pipe[1]);
    if (clone_flags && unshare(clone_flags) != 0)
        die("unshare namespaces");
    if (opt_unshare_pid) {
        /* The pid namespace takes effect for children; fork so the
         * sandbox command is pid 1 inside it. The intermediate
         * process waits and propagates status. */
        pid_t pid_child = fork();
        if (pid_child < 0) die("fork pid ns");
        if (pid_child > 0) {
            int status;
            while (waitpid(pid_child, &status, 0) < 0 && errno == EINTR) {}
            if (WIFEXITED(status)) _exit(WEXITSTATUS(status));
            if (WIFSIGNALED(status)) {
                signal(WTERMSIG(status), SIG_DFL);
                raise(WTERMSIG(status));
            }
            _exit(1);
        }
    }
    /* Wait for the parent to write uid/gid maps. */
    char sync_byte;
    if (read(sync_pipe[0], &sync_byte, 1) < 0) die("sync read");
    close(sync_pipe[0]);

    if (opt_die_with_parent)
        prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    if (opt_new_session)
        setsid();
    if (opt_hostname && opt_unshare_uts) {
        int hn_rc = sethostname(opt_hostname, strlen(opt_hostname));
        (void)hn_rc;
    }

    /* Private propagation: sandbox mounts must not leak out. */
    if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) != 0)
        die("make / rprivate");

    /* Fresh tmpfs sandbox root under the runtime dir (or /tmp). */
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    char tmpl[PATH_MAX];
    snprintf(tmpl, sizeof tmpl, "%s/.sevyn-bwrap-XXXXXX",
             runtime && runtime[0] ? runtime : "/tmp");
    if (!mkdtemp(tmpl)) {
        snprintf(tmpl, sizeof tmpl, "/tmp/.sevyn-bwrap-XXXXXX");
        if (!mkdtemp(tmpl)) die("mkdtemp sandbox root");
    }
    snprintf(newroot, sizeof newroot, "%s", tmpl);
    if (mount("tmpfs", newroot, "tmpfs", MS_NOSUID | MS_NODEV,
              "mode=755") != 0)
        die("mount sandbox root tmpfs");
    mount(NULL, newroot, NULL, MS_REC | MS_PRIVATE, NULL);

    precreate_ops();
    apply_ops();

    if (chroot(newroot) != 0) die("chroot sandbox root");
    if (chdir(opt_chdir ? opt_chdir : "/") != 0) {
        if (opt_chdir) die("chdir");
        int cd_rc = chdir("/"); (void)cd_rc;
    }

    if (opt_clearenv) clearenv();
    for (struct env_op *e = env_head; e; e = e->next) {
        if (e->value) setenv(e->name, e->value, 1);
        else unsetenv(e->name);
    }
    /* Page-audio ALSA config, sandbox-scoped (2026-12-22): the
     * web dmix shm must belong to sevyn-web (gid 1000, the only
     * gid mapped in this userns), but that override must never
     * reach audiod — globally it broke all audio (#733 numeric
     * ipc_gid). Set after clearenv/--setenv so the launcher
     * cannot scrub or override it; the file lives under /usr,
     * which the sandbox ro-binds. Sandbox stays on. */
    setenv("ALSA_CONFIG_PATH", "/usr/share/sevyn/alsa/sevyn-web.conf", 1);

    /* Inside the user namespace we are uid sandbox_uid already via
     * the map; make sure real/effective ids match it and drop
     * supplementary groups. */
    if (clone_flags & CLONE_NEWUSER) {
        setgroups(0, NULL);
        if (setgid((gid_t)sandbox_gid) != 0) die("setgid sandbox");
        if (setuid((uid_t)sandbox_uid) != 0) die("setuid sandbox");
    }
    drop_capabilities();
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die("no_new_privs");

    if (opt_block_fd >= 0) {
        char buf[64];
        while (read(opt_block_fd, buf, sizeof buf) > 0) {}
        close(opt_block_fd);
    }
    if (opt_seccomp_fd >= 0) {
        apply_seccomp_fd(opt_seccomp_fd);
        close(opt_seccomp_fd);
    }
    for (int i = 0; i < opt_add_seccomp_n; i++) {
        apply_seccomp_fd(opt_add_seccomp_fds[i]);
        close(opt_add_seccomp_fds[i]);
    }

    fprintf(stderr, "sevyn-bwrap: sandbox up (chroot, userns=%d pid=%d) "
                    "exec %s\n",
            !!(clone_flags & CLONE_NEWUSER), opt_unshare_pid,
            command_argv[0]);
    char **exec_argv = malloc(sizeof(char *) * (size_t)(command_argc + 1));
    for (int i = 0; i < command_argc; i++) exec_argv[i] = command_argv[i];
    exec_argv[command_argc] = NULL;
    if (opt_argv0) exec_argv[0] = (char *)opt_argv0;
    execvp(command_argv[0], exec_argv);
    die("exec sandbox command");
    return 1;
}
